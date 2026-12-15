//! Exercise dependency tracking through the JSON interface used by JavaScript.

use marimo_wasm::Library;
use serde_json::{Value, json};

fn analyze(library: &mut Library, mut payload: Value) -> Value {
    payload["key"] = json!("test");
    let request = json!({"tag": "Analyze", "payload": payload});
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
    let first = analyze(&mut library, json!({"cells": [reader, writer]}));
    assert_eq!(first["reader"]["parents"], json!(["writer"]));
    assert_eq!(
        analyze(&mut library, json!({"cells": [writer, reader]})),
        first
    );

    let cycle = analyze(
        &mut library,
        json!({"cells": [reader, {"id":"writer", "code":"x = y"}]}),
    );
    for id in ["reader", "writer"] {
        assert_eq!(cycle[id]["diagnostics"][0]["kind"], "cycle-dependencies");
    }
    assert_eq!(
        analyze(&mut library, json!({"cells": [reader, writer]})),
        first
    );
    let removed = analyze(&mut library, json!({"cells": [reader]}));
    assert!(removed.get("writer").is_none());
    assert_eq!(removed["reader"]["parents"], json!([]));
}

#[test]
fn distinguishes_function_parameters_from_free_names() {
    let result = analyze(
        &mut Library::new(),
        json!({"cells": [
            {"id":"values", "code":"x = 1\ny = 2"},
            {"id":"function", "code":"def scale(x):\n    return x * y"},
        ]}),
    );
    assert_eq!(result["function"]["defs"], json!(["scale"]));
    assert_eq!(result["function"]["refs"], json!(["y"]));
}

#[test]
fn reports_cell_local_names_in_utf16_offsets() {
    let result = analyze(
        &mut Library::new(),
        json!({"cells": [
            {"id":"a", "code":"_x = 1\ny = '🦀' + str(_x)"},
            {"id":"b", "code":"_x = 2"},
        ]}),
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
        json!({"cells": [
            {"id": "outer", "code": "n = 10\nscale = 2"},
            {"id": "class", "code": code},
        ]}),
    );
    assert_eq!(result["class"]["refs"], json!(["scale"]));
}

#[test]
fn lazy_imports_depend_on_the_cell_role() {
    let mut library = Library::new();
    let imports = json!({
        "id": "setup",
        "code": "if True:\n    lazy from json import dumps as serialize"
    });
    let reader = json!({"id": "b", "code": "s = serialize(1)"});
    let setup = analyze(&mut library, json!({"setup": imports, "cells": [reader]}));
    assert_eq!(setup["setup"]["defs"], json!(["serialize"]));
    assert_eq!(setup["b"]["parents"], json!(["setup"]));

    let regular = analyze(&mut library, json!({"cells": [imports, reader]}));
    assert_eq!(regular["b"]["parents"], json!([]));
    let error = &regular["setup"]["diagnostics"][0];
    assert_eq!(
        error["message"],
        "`lazy import` is only allowed in the setup cell."
    );
    assert_eq!(error["range"]["start"], json!({"line": 1, "character": 4}));
}

#[test]
fn setup_preserves_python_restrictions_on_lazy_imports() {
    for code in [
        "def f():\n    lazy import json",
        "class C:\n    lazy from json import dumps",
        "try:\n    lazy import json\nexcept ImportError:\n    pass",
        "lazy from __future__ import annotations",
    ] {
        let result = analyze(
            &mut Library::new(),
            json!({"setup": {"id": "a", "code": code}, "cells": []}),
        );
        assert_eq!(
            result["a"]["diagnostics"][0]["kind"], "invalid-syntax",
            "{code}"
        );
    }
}
