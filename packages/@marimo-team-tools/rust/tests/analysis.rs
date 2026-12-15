//! Exercise dependency tracking through the JSON interface used by JavaScript.

use marimo_wasm::Library;
use serde_json::{Value, json};

fn analyze(library: &mut Library, cells: Value) -> Value {
    let request = json!({"tag": "Analyze", "payload": {"key": "test", "cells": cells}});
    let response: Value =
        serde_json::from_str(&library.call(&request.to_string()).unwrap()).unwrap();
    assert_eq!(response["_tag"], "Success");
    response["value"].clone()
}

#[test]
fn tracks_dependencies_when_cells_move_change_or_disappear() {
    let mut library = Library::new();
    let reader = json!({"id": "reader", "code": "y = x + 1"});
    let writer = json!({"id": "writer", "code": "x = 1"});
    let first = analyze(&mut library, json!([reader, writer]));
    assert_eq!(first["reader"]["parents"], json!(["writer"]));
    assert_eq!(analyze(&mut library, json!([writer, reader])), first);

    let cycle = analyze(
        &mut library,
        json!([reader, {"id":"writer", "code":"x = y"}]),
    );
    for id in ["reader", "writer"] {
        assert_eq!(cycle[id]["diagnostics"][0]["kind"], "cycle-dependencies");
    }
    assert_eq!(analyze(&mut library, json!([reader, writer])), first);
    let removed = analyze(&mut library, json!([reader]));
    assert!(removed.get("writer").is_none());
    assert_eq!(removed["reader"]["parents"], json!([]));
}

#[test]
fn distinguishes_function_parameters_from_free_names() {
    let result = analyze(
        &mut Library::new(),
        json!([
            {"id":"values", "code":"x = 1\ny = 2"},
            {"id":"function", "code":"def scale(x):\n    return x * y"},
        ]),
    );
    assert_eq!(result["function"]["defs"], json!(["scale"]));
    assert_eq!(result["function"]["refs"], json!(["y"]));
}

#[test]
fn reports_cell_local_names_in_utf16_offsets() {
    let result = analyze(
        &mut Library::new(),
        json!([
            {"id":"a", "code":"_x = 1\ny = '🦀' + str(_x)"},
            {"id":"b", "code":"_x = 2"},
        ]),
    );
    let ranges = &result["a"]["local_name_ranges"];
    assert_eq!(ranges[1]["start"], json!({"line":1, "character":15}));
    assert_eq!(ranges[1]["end"], json!({"line":1, "character":17}));
    assert_eq!(result["a"]["diagnostics"], json!([]));
}

#[test]
fn only_the_first_iterable_can_see_class_attributes() {
    let code = "class C:
    n = 3
    scale = 4
    values = [i * scale for i in range(n)]";
    let result = analyze(
        &mut Library::new(),
        json!([
            {"id": "outer", "code": "n = 10\nscale = 2"},
            {"id": "class", "code": code},
        ]),
    );
    assert_eq!(result["class"]["refs"], json!(["scale"]));
}
