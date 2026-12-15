//! Check that saving a notebook preserves editable source and metadata.

use marimo_wasm::Library;
use serde_json::{Value, json};

fn call(tag: &str, payload: Value) -> Value {
    let request = json!({"tag": tag, "payload": payload});
    let response: Value =
        serde_json::from_str(&Library::new().call(&request.to_string()).unwrap()).unwrap();
    assert_eq!(response["_tag"], "Success", "{response}");
    response["value"].clone()
}

fn encode_cells(code: &[&str]) -> String {
    let cells: Vec<_> = code.iter().map(|body| json!({ "code": body })).collect();
    let source = call(
        "Encode",
        json!({ "cells": cells, "app_config": {}, "header": null }),
    );
    source.as_str().unwrap().to_owned()
}

#[test]
fn preserves_header_setup_and_cell_options() {
    let source = r#"# /// script
# dependencies = ["marimo"]
# ///

import marimo
app = marimo.App(width="medium")

with app.setup:
    import math

@app.cell(hide_code=True)
def area():
    # Keep this comment.
    value = math.pi
    return
"#;
    let notebook = call("Decode", json!(source));
    assert!(
        notebook["header"]
            .as_str()
            .unwrap()
            .starts_with("# /// script")
    );
    assert_eq!(notebook["app_config"]["width"], "medium");
    assert_eq!(notebook["cells"][0]["name"], "setup");
    let cell = &notebook["cells"][1];
    assert_eq!(cell["name"], "area");
    assert_eq!(cell["config"]["hide_code"], true);
    assert_eq!(cell["code"], "# Keep this comment.\nvalue = math.pi");
    let written = call("Encode", notebook.clone());
    assert_eq!(call("Decode", written), notebook);
}

#[test]
fn rebuilds_cell_arguments_and_returns_from_source() {
    let source = encode_cells(&["x = 1", "y = x + 1"]);
    assert!(source.contains("return (x,)"));
    assert!(source.contains("def _(x):"));
}

#[test]
fn preserves_incomplete_edits_and_cell_names() {
    for code in [
        "z =",
        "_x = 1\n_x.",
        "s = \"\"\"",
        r#"path = """C:\Users\test""""#,
    ] {
        let notebook = json!({
            "cells": [{"name":"draft", "code":code, "config":{"disabled":true}}],
            "app_config": {}, "header":null
        });
        let reopened = call("Decode", call("Encode", notebook));
        let cell = &reopened["cells"][0];
        assert_eq!(cell["code"], code);
        assert_eq!(cell["name"], "draft");
        assert_eq!(cell["config"]["disabled"], true);
    }
}

#[test]
fn preserves_plain_scripts_as_the_header() {
    let script = "from __future__ import annotations\n\nprint('keep this')";
    let notebook = call("Decode", json!(script));
    assert_eq!(notebook["header"], script);
    assert_eq!(notebook["cells"][0]["code"], "");
    let saved = call("Encode", notebook);
    assert!(saved.as_str().unwrap().starts_with(script));
    let reopened = call("Decode", saved.clone());
    assert_eq!(call("Encode", reopened), saved);
}

#[test]
fn respects_evaluation_order_in_default_arguments() {
    for (default, reusable) in [
        ("[later() for i in range(1)]", false),
        ("{i for i in range(1) if later()}", false),
        ("{later(): i for i in range(1)}", false),
        ("(i for i in later())", false),
        ("(later() for i in range(1))", true),
    ] {
        let source = encode_cells(&[
            &format!("def first(value={default}): return value"),
            "def later(): return [1]",
        ]);
        assert_eq!(
            source.contains("@app.function\ndef first"),
            reusable,
            "{source}"
        );
    }
}

#[test]
fn only_eager_async_comprehensions_need_an_async_cell() {
    for (expr, is_async) in [
        ("[x async for x in stream]", true),
        ("{x for s in streams async for x in s}", true),
        ("{x: x async for x in stream}", true),
        ("(x async for x in stream)", false),
        ("(await f(x) for x in stream)", false),
    ] {
        let source = encode_cells(&[&format!("values = {expr}")]);
        assert_eq!(source.contains("async def _"), is_async, "{source}");
    }
}
