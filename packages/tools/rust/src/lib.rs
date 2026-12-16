//! Read, write, and analyze marimo notebooks without running Python.
//!
//! [`Library`] accepts JSON requests. To edit a notebook, decode its Python
//! source, change a cell, then encode the updated notebook.
//!
//! ```
//! use marimo_wasm::Library;
//! use serde_json::{json, Value};
//!
//! let mut library = Library::new();
//! let source = r#"import marimo
//! app = marimo.App()
//!
//! @app.cell
//! def _():
//!     x = 1
//! "#;
//! let request = json!({"tag": "Decode", "payload": source});
//! let mut reply: Value = serde_json::from_str(&library.call(&request.to_string())?)?;
//! let notebook = &mut reply["value"];
//! assert_eq!(notebook["cells"][0]["code"], "x = 1");
//! notebook["cells"][0]["code"] = json!("x = 2");
//! let request = json!({"tag": "Encode", "payload": {
//!     "notebook": notebook, "generated_with": "0.26.1"
//! }});
//! let reply: Value = serde_json::from_str(&library.call(&request.to_string())?)?;
//! assert!(reply["value"].as_str().unwrap().contains("x = 2"));
//!
//! # Ok::<(), Box<dyn std::error::Error>>(())
//! ```
//!
//! Encoding rebuilds cell signatures and can change formatting or omit
//! unsupported options. See [`Library::call`] for dependency analysis.
#![warn(missing_docs)]

mod analysis;
mod generated;
mod markdown;
mod notebook;
mod scope;

use analysis::NotebookAnalyzer;
use generated::{
    AnalysisRequest, CellAnalysis, CellId, DecodeError, DuplicateCellId, EncodeError,
    EncodeRequest, Notebook, RpcHandler,
};
use serde::Serialize;
use std::collections::BTreeMap;
#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;

/// A marimo notebook reader, writer, and incremental analyzer.
///
/// Share one library across notebooks. For analysis, give each open notebook
/// its own key and send its full contents after every edit. Keep cell IDs
/// stable across edits and moves. Call `ReleaseAnalysis` when the notebook
/// closes. Reading and writing need neither a key nor cell IDs.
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

    /// Runs one request and returns its response as JSON.
    ///
    /// Pass a JSON object with a `tag` and a `payload`.
    ///
    /// | Tag | Payload | Result |
    /// | --- | --- | --- |
    /// | `Decode` | Python source | A notebook with `header`, `app_config`, optional `setup`, and `cells` |
    /// | `Encode` | A `notebook` and `generated_with` version string | Python source |
    /// | `Analyze` | A notebook `key`, optional `setup`, and `cells` | Analysis by cell ID |
    /// | `ReleaseAnalysis` | A notebook key | `null` |
    ///
    /// On success, `_tag` is `Success` and `value` holds the result. A rejected
    /// notebook or duplicate ID produces a `Failure` with the error in
    /// `cause[0].error`. Syntax errors during analysis appear in the cell's
    /// diagnostics. Ranges use zero-based lines and UTF-16 columns.
    ///
    /// # Errors
    ///
    /// Returns `Err` for a malformed request or a response that cannot be
    /// serialized. The JavaScript bindings throw in these cases.
    ///
    /// # Example
    ///
    /// Here, the second cell reads `x` from the first. The result tells us
    /// both the name it reads and the ID of the cell that defines it.
    ///
    /// ```
    /// use marimo_wasm::Library;
    /// use serde_json::{json, Value};
    ///
    /// let mut library = Library::new();
    /// let request = json!({
    ///     "tag": "Analyze",
    ///     "payload": {"key": "example", "cells": [
    ///         {"id": "first", "code": "x = 1"},
    ///         {"id": "second", "code": "y = x + 1"},
    ///     ]},
    /// });
    /// let reply: Value = serde_json::from_str(&library.call(&request.to_string())?)?;
    /// let second = &reply["value"]["second"];
    /// assert_eq!(second["refs"], json!(["x"]));
    /// assert_eq!(second["parents"], json!(["first"]));
    ///
    /// library.call(r#"{"tag":"ReleaseAnalysis","payload":"example"}"#)?;
    /// # Ok::<(), Box<dyn std::error::Error>>(())
    /// ```
    pub fn call(&mut self, request: &str) -> Result<String, String> {
        self.dispatch(request).map_err(|error| error.to_string())
    }
}

impl RpcHandler for Library {
    fn decode(&mut self, source: String) -> Result<Notebook, DecodeError> {
        notebook::decode(&source).map_err(|reason| DecodeError { reason })
    }

    fn encode(&mut self, request: EncodeRequest) -> Result<String, EncodeError> {
        notebook::encode(&request.notebook, &request.generated_with)
            .map_err(|reason| EncodeError { reason })
    }

    fn analyze(
        &mut self,
        request: AnalysisRequest,
    ) -> Result<BTreeMap<CellId, CellAnalysis>, DuplicateCellId> {
        self.analyzers
            .entry(request.key)
            .or_default()
            .update(request.setup, request.cells)
    }

    fn release_analysis(&mut self, key: String) {
        self.analyzers.remove(&key);
    }
}

// Effect's RPC client expects an Exit. A typed failure is a valid response,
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
    use serde_json::{Value, json};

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

    #[test]
    fn distinguishes_request_errors_from_codec_failures() {
        let mut library = Library::new();
        assert!(library.call(r#"{"tag":"Missing","payload":null}"#).is_err());
        let request = json!({
            "tag": "Decode",
            "payload": "import marimo\napp = marimo.App()\nunknown()",
        });
        let exit: Value =
            serde_json::from_str(&library.call(&request.to_string()).unwrap()).unwrap();
        assert_eq!(exit["cause"][0]["error"]["_tag"], "MarimoTools.DecodeError");
    }
}
