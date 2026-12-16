//! Check that saving a notebook preserves editable source and metadata.

use marimo_wasm::Library;
use serde_json::{Value, json};

fn call(tag: &str, payload: Value) -> Value {
    let payload = match tag {
        "Encode" => json!({"notebook": payload, "generated_with": "1.2.3"}),
        _ => payload,
    };
    let request = json!({"tag": tag, "payload": payload});
    serde_json::from_str(&Library::new().call(&request.to_string()).unwrap()).unwrap()
}

fn call_ok(tag: &str, payload: Value) -> Value {
    let response = call(tag, payload);
    assert_eq!(response["_tag"], "Success", "{response}");
    response["value"].clone()
}

fn encode_cells(code: &[&str]) -> String {
    let cells: Vec<_> = code.iter().map(|body| json!({ "code": body })).collect();
    let source = call_ok(
        "Encode",
        json!({ "cells": cells, "app_config": {}, "header": null }),
    );
    source.as_str().unwrap().to_owned()
}

#[test]
fn preserves_header_setup_and_cell_options() {
    let source = r#"#!/usr/bin/env python
# /// script
# dependencies = ["marimo"]
# ///

"""Notebook documentation."""
# A second block
"Another standalone string"

import marimo
app = marimo.App(width="medium")

with app.setup(hide_code=True):
    import math

@app.cell(hide_code=True)
def area():
    # Keep this comment.
    value = math.pi
    return
"#;
    let notebook = call_ok("Decode", json!(source));
    assert_eq!(
        notebook["header"],
        source.split_once("import marimo").unwrap().0
    );
    assert_eq!(notebook["app_config"]["width"], "medium");
    assert_eq!(
        notebook["setup"],
        json!({"code":"import math", "hide_code":true})
    );
    let cell = &notebook["cells"][0];
    assert_eq!(cell["name"], "area");
    assert_eq!(cell["config"]["hide_code"], true);
    assert_eq!(cell["code"], "# Keep this comment.\nvalue = math.pi");
    let written = call_ok("Encode", notebook.clone());
    assert_eq!(call_ok("Decode", written), notebook);
}

#[test]
fn reads_notebook_wrappers_by_python_syntax() {
    let source = r#"import marimo as m
(__generated_with) = "0.26.1"
(app) = m .App()

with app .setup:
    import math

@ app.function
@staticmethod
def f():
    return 1

@app .cell(column=0x2)
def _():
    x = f()

app ._unparsable_cell("y =", column=1_000)
"#;
    let notebook = call_ok("Decode", json!(source));
    assert_eq!(notebook["setup"]["code"], "import math");
    let cells = &notebook["cells"];
    assert_eq!(cells[0]["name"], "*f");
    assert_eq!(cells[0]["code"], "@staticmethod\ndef f():\n    return 1");
    assert_eq!(cells[1]["config"]["column"], 2);
    assert_eq!(cells[2]["config"]["column"], 1000);
    assert_eq!(cells[2]["code"], "y =");
    let saved = call_ok("Encode", notebook.clone());
    let text = saved.as_str().unwrap();
    assert!(text.contains("@app.function\n@staticmethod\ndef f():"));
    assert!(text.contains("@app.cell(column=2)\ndef _():\n    x = f()"));
    assert!(text.contains("column=1000,"));
    assert_eq!(call_ok("Decode", saved), notebook);
}

#[test]
fn rejects_unsupported_cell_decorators_and_options() {
    for decorator in [
        "other.cell",
        "app.function_extra",
        "app.cell(True)",
        "app.cell()()",
        "app.cell(column=1j)",
        "app.cell(column=1e999)",
        "app.cell(column=2 + 3)",
    ] {
        let source =
            format!("import marimo\napp = marimo.App()\n@{decorator}\ndef _():\n    x = 1\n");
        assert_eq!(
            call("Decode", json!(source))["_tag"],
            "Failure",
            "{decorator}"
        );
    }
}

#[test]
fn markdown_preserves_prefixes_escapes_and_interpolation() {
    let source = encode_cells(&[
        r#"mo.md(Fr'α\n{{x}}')"#,
        r#"mo.md(f'{x}')"#,
        r#"mo.md('a' 'b')"#,
    ]);
    assert!(
        source.contains("mo.md(Fr\"\"\"\n    α\\n{{x}}\n    \"\"\")"),
        "{source}"
    );
    assert!(source.contains("mo.md(f'{x}')"));
    assert!(source.contains("mo.md('a' 'b')"));
}

#[test]
fn accepts_formatting_variations_in_the_main_guard() {
    for guard in [
        "if __name__ == '__main__':\n    app.run()",
        "if __name__==\"__main__\":\n    app.run()",
        "if (__name__ == '__main__'):\n    app.run( )",
    ] {
        let source = format!(
            "import marimo\napp = marimo.App()\n\n@app.cell\ndef _():\n    x = 1\n\n{guard}\n"
        );
        let notebook = call_ok("Decode", json!(source));
        assert_eq!(notebook["cells"][0]["code"], "x = 1");
        assert_eq!(
            call_ok("Decode", call_ok("Encode", notebook.clone())),
            notebook
        );
    }
}

#[test]
fn rejects_main_guards_that_would_lose_code_on_save() {
    for guard in [
        "if __name__ != '__main__': app.run()",
        "if __name__ == '__main__': app.run(port=1234)",
        "if __name__ == '__main__': other.run()",
        "if __name__ == '__main__': app.run(); cleanup()",
        "if __name__ == '__main__': app.run()\nelse: cleanup()",
    ] {
        let source = format!("import marimo\napp = marimo.App()\n{guard}\n");
        assert_eq!(call("Decode", json!(source))["_tag"], "Failure", "{guard}");
    }
}

#[test]
fn quotes_annotations_that_depend_on_cell_bindings() {
    let source = encode_cells(&["a: list[int] = []\nb: list[Item] = []", "a, b"]);
    assert!(
        source.contains(r#"def _(a: list[int], b: "list[Item]"):"#),
        "{source}"
    );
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
        let reopened = call_ok("Decode", call_ok("Encode", notebook));
        let cell = &reopened["cells"][0];
        assert_eq!(cell["code"], code);
        assert_eq!(cell["name"], "draft");
        assert_eq!(cell["config"]["disabled"], true);
    }
}

#[test]
fn rejects_executable_or_malformed_headers() {
    for header in [
        "from __future__ import annotations",
        "print('keep this')",
        "f'{run()}'",
        "x =",
    ] {
        let notebook = format!("{header}\n\nimport marimo\napp = marimo.App()\n");
        for response in [
            call("Decode", json!(header)),
            call("Decode", json!(notebook)),
            call(
                "Encode",
                json!({"header": header, "cells": [], "app_config": {}}),
            ),
        ] {
            assert_eq!(
                response["cause"][0]["error"]["reason"]["_tag"], "InvalidHeader",
                "{header}: {response}"
            );
        }
    }
}

#[test]
fn reports_header_errors_in_the_original_text() {
    let header = "bad = (";
    let notebook = json!({"header": header, "cells": [], "app_config": {}});
    let eof = json!({"line": 0, "character": 7});
    for response in [call("Decode", json!(header)), call("Encode", notebook)] {
        let reason = &response["cause"][0]["error"]["reason"];
        assert_eq!(reason["_tag"], "InvalidHeader");
        assert_eq!(reason["range"], json!({"start": eof, "end": eof}));
    }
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

#[test]
fn preserves_lazy_imports_in_setup_and_keeps_invalid_cells_editable() {
    let setup = "lazy import json\nlazy from pathlib import Path";
    let notebook = json!({
        "setup": {"code": setup},
        "cells": [
            {"code": "data = json.loads(Path('data.json').read_text())"},
            {"code": "lazy import math"}
        ],
        "header": null,
        "app_config": {}
    });
    let source = call_ok("Encode", notebook);
    let source = source.as_str().unwrap();
    assert!(
        source.contains("with app.setup:\n    lazy import json\n    lazy from pathlib import Path"),
        "{source}"
    );
    assert_eq!(source.matches("app._unparsable_cell(").count(), 1);
    let reopened = call_ok("Decode", json!(source));
    assert_eq!(reopened["setup"]["code"], setup);
    assert_eq!(reopened["cells"][1]["code"], "lazy import math");
}

#[test]
fn a_disabled_cell_named_setup_stays_disabled() {
    for prefix in ["", "with app.setup:\n    import math\n\n"] {
        let source = format!(
            "import marimo\napp = marimo.App()\n\n{prefix}@app.cell(disabled=True)\ndef setup():\n    x = 1\n"
        );
        let notebook = call_ok("Decode", json!(source));
        assert_eq!(notebook.get("setup").is_some(), !prefix.is_empty());
        let written = call_ok("Encode", notebook.clone());
        assert!(
            written
                .as_str()
                .unwrap()
                .contains("@app.cell(disabled=True)\ndef setup():")
        );
        assert_eq!(call_ok("Decode", written), notebook);
    }
}

#[test]
fn preserves_empty_and_unfinished_setup_without_adding_a_cell() {
    for code in ["", "x ="] {
        let notebook = json!({
            "setup": {"code": code, "hide_code": true},
            "cells": [], "header": null, "app_config": {}
        });
        assert_eq!(
            call_ok("Decode", call_ok("Encode", notebook.clone())),
            notebook
        );
    }

    let ambiguous = json!({
        "cells": [{"name": "setup", "code": "x ="}],
        "header": null, "app_config": {}
    });
    let response = call("Encode", ambiguous);
    assert_eq!(
        response["cause"][0]["error"]["reason"]["_tag"],
        "AmbiguousSetup"
    );
}

#[test]
fn rejects_duplicate_or_disabled_setup() {
    for body in [
        "with app.setup:\n    pass\nwith app.setup:\n    pass",
        "with app.setup(disabled=True):\n    x = 1",
        "app._unparsable_cell('x = 1', name='setup', disabled=True)",
    ] {
        let source = format!("import marimo\napp = marimo.App()\n{body}\n");
        assert_eq!(call("Decode", json!(source))["_tag"], "Failure", "{body}");
    }
}
