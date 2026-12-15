//! Analyze marimo notebooks without running Python cells.
//!
//! [`Library::call`] accepts JSON requests with a `tag` and a `payload`.
//!
//! | Tag | Payload | Success value |
//! | --- | --- | --- |
//! | `Analyze` | An object with `key` and `cells` | A map from cell ID to analysis |
//! | `ReleaseAnalysis` | The notebook key | `null` |
//!
//! This build supports analysis only. `Decode` and `Encode` return a codec error.
//!
//! # Inspect dependencies
//!
//! Send all cells in editor order on every edit. Reuse the same key for the
//! lifetime of the notebook. Each cell needs a string `id` and its `code`.
//! The response includes definitions, references resolved to other cells,
//! direct parent IDs, diagnostics, and ranges of cell-local names.
//!
//! ```
//! use marimo_wasm::Library;
//! use serde_json::{json, Value};
//!
//! # fn main() -> Result<(), Box<dyn std::error::Error>> {
//! let mut library = Library::new();
//! let request = json!({
//!     "tag": "Analyze",
//!     "payload": {"key": "example", "cells": [
//!         {"id": "first", "code": "x = 1"},
//!         {"id": "second", "code": "y = x + 1"},
//!     ]},
//! });
//! let response: Value = serde_json::from_str(&library.call(&request.to_string())?)?;
//! assert_eq!(response["value"]["second"]["parents"], json!(["first"]));
//! assert_eq!(response["value"]["second"]["refs"], json!(["x"]));
//!
//! // Release the cached analysis when the notebook closes.
//! library.call(r#"{"tag":"ReleaseAnalysis","payload":"example"}"#)?;
//! # Ok(())
//! # }
//! ```
#![warn(missing_docs)]

mod analysis;
mod generated;
mod scope;

use analysis::NotebookAnalyzer;
use generated::{AnalysisRequest, CellAnalysis, CellId, CodecError, Notebook, RpcHandler};
use serde::Serialize;
use std::collections::BTreeMap;
#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;

/// Handles notebook requests for one library instance.
///
/// Each notebook key has its own analysis cache.
#[derive(Default)]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub struct Library {
    analyzers: BTreeMap<String, NotebookAnalyzer>,
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
impl Library {
    /// Creates a library with no cached notebooks.
    #[cfg_attr(target_arch = "wasm32", wasm_bindgen(constructor))]
    pub fn new() -> Self {
        Self::default()
    }

    /// Handles a JSON request with `tag` and `payload` fields.
    ///
    /// The JSON response has an `_tag` field. A `Success` carries the result
    /// in `value`. If a notebook cannot be read or written, the response is a
    /// `Failure` with the codec error in `cause[0].error`.
    ///
    /// # Errors
    ///
    /// Returns an error if the request cannot be decoded or the response
    /// cannot be serialized. JavaScript callers receive an exception.
    pub fn call(&mut self, request: &str) -> Result<String, String> {
        self.dispatch(request).map_err(|error| error.to_string())
    }
}

impl RpcHandler for Library {
    fn decode(&mut self, _source: String) -> Result<Notebook, CodecError> {
        Err(CodecError {
            message: "Reading notebooks is unavailable in the analysis worker.".into(),
        })
    }

    fn encode(&mut self, _notebook: Notebook) -> Result<String, CodecError> {
        Err(CodecError {
            message: "Writing notebooks is unavailable in the analysis worker.".into(),
        })
    }

    fn analyze(&mut self, request: AnalysisRequest) -> BTreeMap<CellId, CellAnalysis> {
        self.analyzers
            .entry(request.key)
            .or_default()
            .analyze(request.cells)
    }

    fn release_analysis(&mut self, key: String) {
        self.analyzers.remove(&key);
    }
}

// Effect's RPC client expects an Exit. A codec failure is a valid response,
// so it must reach the client separately from a malformed request.
fn encode_success(value: impl Serialize) -> serde_json::Result<String> {
    #[derive(Serialize)]
    #[serde(tag = "_tag", rename = "Success")]
    struct Success<T> {
        value: T,
    }
    serde_json::to_string(&Success { value })
}

fn encode_result(value: Result<impl Serialize, impl Serialize>) -> serde_json::Result<String> {
    match value {
        Ok(value) => encode_success(value),
        Err(error) => serde_json::to_string(&serde_json::json!({
            "_tag": "Failure", "cause": [{"_tag":"Fail","error":error}]
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::Library;
    use serde_json::json;

    #[test]
    fn release_only_evicts_its_own_notebook() {
        let mut library = Library::new();
        for key in ["one", "two"] {
            let request = json!({
                "tag": "Analyze",
                "payload": {"key": key, "cells": [{"id": "a", "code": "x=1"}]},
            });
            library.call(&request.to_string()).unwrap();
        }
        for _ in 0..2 {
            library
                .call(r#"{"tag":"ReleaseAnalysis","payload":"one"}"#)
                .unwrap();
        }
        assert_eq!(library.analyzers.len(), 1);
        assert!(library.analyzers.contains_key("two"));
    }
}
