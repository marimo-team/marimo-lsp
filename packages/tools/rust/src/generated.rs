// Generated from @marimo-team/tools RPC schemas by `just codegen`. Do not edit.
//! Request and response types shared by the notebook reader, writer, and analyzer.
//!
//! Each RPC schema supplies the JSON field names. On write, Serde omits
//! absent optional fields and keeps nulls for nullable fields.
use super::{encode_result, encode_success};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct Setup {
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hide_code: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct CellConfig {
    pub column: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hide_code: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expand_output: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct NotebookCell {
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<CellConfig>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct Notebook {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setup: Option<Setup>,
    pub cells: Vec<NotebookCell>,
    pub app_config: BTreeMap<String, serde_json::Value>,
    pub header: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct Position {
    pub line: i64,
    pub character: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct Range {
    pub start: Position,
    pub end: Position,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub(crate) enum DecodeReason {
    InvalidHeader { range: Range, detail: String },
    MissingApp,
    InvalidApp { range: Range, detail: String },
    UnsupportedStatement { range: Range },
    InvalidCell { range: Range, detail: String },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "_tag", rename = "MarimoTools.DecodeError")]
pub(crate) struct DecodeError {
    pub reason: DecodeReason,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct EncodeRequest {
    pub notebook: Notebook,
    pub generated_with: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub(crate) enum EncodeReason {
    InvalidHeader { range: Range, detail: String },
    UnsupportedAppOption { name: String },
    AmbiguousSetup,
    InvalidGeneratedSource { detail: String },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "_tag", rename = "MarimoTools.EncodeError")]
pub(crate) struct EncodeError {
    pub reason: EncodeReason,
}

pub(crate) type CellId = String;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct AnalysisCell {
    pub id: CellId,
    pub code: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct AnalysisRequest {
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setup: Option<AnalysisCell>,
    pub cells: Vec<AnalysisCell>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct RelatedLocation {
    pub cell_id: CellId,
    pub range: Option<Range>,
    pub message: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct CellDiagnostic {
    pub source: String,
    pub kind: String,
    pub severity: String,
    pub message: String,
    pub range: Option<Range>,
    pub related: Vec<RelatedLocation>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct CellAnalysis {
    pub defs: Vec<String>,
    pub refs: Vec<String>,
    pub parents: Vec<CellId>,
    pub diagnostics: Vec<CellDiagnostic>,
    pub local_name_ranges: Vec<Range>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "_tag", rename = "MarimoTools.DuplicateCellId")]
pub(crate) struct DuplicateCellId {
    pub id: CellId,
}

#[derive(Deserialize)]
#[serde(tag = "tag", content = "payload")]
enum Request {
    Decode(String),
    Encode(EncodeRequest),
    Analyze(AnalysisRequest),
    ReleaseAnalysis(String),
}

/// Handles the notebook operations exposed by the library.
pub(crate) trait RpcHandler {
    fn decode(&mut self, payload: String) -> Result<Notebook, DecodeError>;
    fn encode(&mut self, payload: EncodeRequest) -> Result<String, EncodeError>;
    fn analyze(
        &mut self,
        payload: AnalysisRequest,
    ) -> Result<BTreeMap<CellId, CellAnalysis>, DuplicateCellId>;
    fn release_analysis(&mut self, payload: String);

    /// Decodes one request and serializes the handler's response as an Effect exit.
    fn dispatch(&mut self, request: &str) -> serde_json::Result<String> {
        match serde_json::from_str(request)? {
            Request::Decode(payload) => encode_result(self.decode(payload)),
            Request::Encode(payload) => encode_result(self.encode(payload)),
            Request::Analyze(payload) => encode_result(self.analyze(payload)),
            Request::ReleaseAnalysis(payload) => {
                self.release_analysis(payload);
                encode_success(())
            }
        }
    }
}
