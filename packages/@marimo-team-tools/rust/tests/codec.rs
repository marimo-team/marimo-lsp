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
    let source = call(
        "Encode",
        json!({
            "cells": [{"code":"x = 1"}, {"code":"y = x + 1"}],
            "app_config": {}, "header": null
        }),
    );
    let source = source.as_str().unwrap();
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
    let script = "print('keep this')";
    let notebook = call("Decode", json!(script));
    assert_eq!(notebook["header"], script);
    assert_eq!(notebook["cells"][0]["code"], "");
    assert!(
        call("Encode", notebook)
            .as_str()
            .unwrap()
            .starts_with(script)
    );
}
