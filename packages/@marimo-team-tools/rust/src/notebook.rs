//! Convert between Python source and the cells an editor displays.
//!
//! For example, a cell containing `y = x + 1` might appear inside
//! `def _(x):` with a trailing `return (y,)`. [`decode`] strips the
//! wrapper and copies the body from the source to preserve comments.
//! [`encode`] computes a new wrapper because other cells may have
//! changed which names the cell needs to accept or return.

use super::analysis::{self, CellFacts, ModuleBindings};
use super::generated::{CellConfig, CodecError, Notebook, NotebookCell};
use ruff_python_ast::{
    Arguments, Decorator, Expr, PySourceType, Stmt,
    token::{TokenKind, Tokens},
};
use ruff_python_parser::{parse_module, parse_unchecked_source};
use ruff_text_size::{Ranged, TextSize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

/// Notebook format targeted by the writer and its compatibility tests.
const MARIMO_VERSION: &str = "0.26.1";

fn codec_error(message: impl Into<String>) -> CodecError {
    CodecError {
        message: message.into(),
    }
}

// Emit options in marimo's order, regardless of the order in the input.
const APP_KEYS: [&str; 7] = [
    "width",
    "app_title",
    "layout_file",
    "css_file",
    "html_head_file",
    "auto_download",
    "sql_output",
];

fn is_app_override(key: &str, value: &Value) -> bool {
    !value.is_null()
        && match key {
            "width" => value != "compact",
            "sql_output" => value != "auto",
            "auto_download" => !value.as_array().is_some_and(Vec::is_empty),
            _ => APP_KEYS.contains(&key),
        }
}

/// Reads a literal app or cell option without evaluating Python expressions.
fn parse_option(source: &str, expr: &Expr) -> Result<Value, CodecError> {
    match expr {
        Expr::StringLiteral(s) => Ok(s.value.to_str().into()),
        Expr::BooleanLiteral(b) => Ok(b.value.into()),
        Expr::NoneLiteral(_) => Ok(Value::Null),
        Expr::NumberLiteral(n) => {
            serde_json::from_str(&source[n.range()]).map_err(|_| codec_error("Expected a number"))
        }
        Expr::List(list) => list
            .elts
            .iter()
            .map(|e| parse_option(source, e))
            .collect::<Result<_, _>>()
            .map(Value::Array),
        _ => Err(codec_error("Expected a literal option")),
    }
}

fn parse_keywords(source: &str, args: &Arguments) -> Result<BTreeMap<String, Value>, CodecError> {
    args.keywords
        .iter()
        .map(|keyword| {
            let key = keyword
                .arg
                .as_ref()
                .ok_or_else(|| codec_error("Unsupported keyword expansion"))?;
            Ok((key.to_string(), parse_option(source, &keyword.value)?))
        })
        .collect()
}

/// Reads cell options from a decorator or an `app.setup` context manager.
fn parse_cell_config(source: &str, expr: &Expr, expected: &str) -> Result<CellConfig, CodecError> {
    let (func, options) = match expr {
        Expr::Call(call) if call.arguments.args.is_empty() => {
            (&*call.func, parse_keywords(source, &call.arguments)?)
        }
        _ => (expr, BTreeMap::new()),
    };
    if &source[func.range()] != expected {
        return Err(codec_error(format!("Expected {expected}")));
    }
    cell_config(options)
}

fn cell_config(mut options: BTreeMap<String, Value>) -> Result<CellConfig, CodecError> {
    for flag in ["disabled", "hide_code", "expand_output"] {
        options.entry(flag.into()).or_insert(Value::Bool(false));
    }
    serde_json::from_value(Value::Object(options.into_iter().collect()))
        .map_err(|e| codec_error(e.to_string()))
}

/// Extracts code after the signature's colon and before marimo's final return.
/// A statement on the same line as the colon starts the cell body.
fn cell_body(
    source: &str,
    tokens: &Tokens,
    signature_end: TextSize,
    end: usize,
    statements: &[Stmt],
) -> Result<String, CodecError> {
    let start = tokens
        .after(signature_end)
        .iter()
        .find(|t| t.kind() == TokenKind::Colon)
        .ok_or_else(|| codec_error("Missing cell signature colon"))?
        .end()
        .to_usize();
    let raw = source
        .get(start..end)
        .ok_or_else(|| codec_error("Invalid cell body"))?;
    let trailing_return = match statements.last() {
        Some(Stmt::Return(ret)) => Some(ret.start().to_usize()),
        // With a broken dedent Ruff can nest the last return in an invalid suite.
        // Recover only a bare return aligned with the first body statement.
        _ if raw.trim_end().ends_with("return") => {
            let first = raw
                .lines()
                .skip(1)
                .find(|s| !s.trim().is_empty())
                .unwrap_or("");
            let margin = &first[..first.len() - first.trim_start().len()];
            let pos = start + raw.trim_end().len() - "return".len();
            let aligned = !margin.is_empty() && source[..pos].rsplit('\n').next() == Some(margin);
            let token = tokens
                .after(signature_end)
                .iter()
                .take_while(|t| t.start().to_usize() <= pos)
                .last();
            (aligned && token.is_some_and(|t| t.kind() == TokenKind::Return)).then_some(pos)
        }
        _ => None,
    };
    let stop = trailing_return.unwrap_or(end);
    let raw = source
        .get(start..stop)
        .ok_or_else(|| codec_error("Invalid cell body"))?;
    let (first, lines) = raw.split_once('\n').unwrap_or((raw, ""));
    if !first.trim().is_empty() && !first.trim_start().starts_with('#') {
        return Ok(raw
            .trim_start_matches([' ', '\t'])
            .trim_end_matches('\n')
            .to_owned());
    }
    let offset = stop - lines.len();
    let lines = if trailing_return.is_some() {
        // Drop the return's indentation and the blank line separating it
        // from imports and definitions. Earlier blank lines are user code.
        let code = lines.trim_end_matches([' ', '\t']);
        let code = code.strip_suffix('\n').unwrap_or(code);
        code.strip_suffix('\n').unwrap_or(code)
    } else {
        lines.trim_end()
    };
    Ok(dedent_cell(lines, tokens, offset))
}

/// Removes wrapper indentation while preserving relative whitespace in
/// multiline strings. `offset` locates the first line in the token stream.
fn dedent_cell(lines: &str, tokens: &Tokens, offset: usize) -> String {
    let indent = lines
        .lines()
        .find(|line| !line.trim().is_empty())
        .map_or("", |line| {
            &line[..line.len() - line.trim_start_matches([' ', '\t']).len()]
        });
    if indent.is_empty() {
        return lines.to_owned();
    }

    // If any interior line is shallower than the wrapper, keep the entire
    // literal interior aligned, including lines deeper than the wrapper.
    let mut protected_lines = BTreeSet::new();
    let mut fstring_starts = Vec::new();
    for token in tokens.after(TextSize::try_from(offset).unwrap()) {
        if token.start().to_usize() >= offset + lines.len() {
            break;
        }
        let start = match token.kind() {
            TokenKind::String => token.start().to_usize(),
            TokenKind::FStringStart => {
                fstring_starts.push(token.start().to_usize());
                continue;
            }
            TokenKind::FStringEnd => {
                let Some(start) = fstring_starts.pop() else {
                    continue;
                };
                start
            }
            _ => continue,
        };
        let end = token.end().to_usize() - offset;
        let Some(literal) = lines.get(start - offset..end) else {
            continue;
        };
        if let Some((_, interior)) = literal.split_once('\n')
            && interior
                .lines()
                .any(|s| !s.trim().is_empty() && !s.starts_with(indent))
        {
            protected_lines.extend(
                literal
                    .match_indices('\n')
                    .map(|(i, _)| start - offset + i + 1),
            );
        }
    }
    let mut pos = 0;
    let mut result = String::with_capacity(lines.len());
    for line in lines.split_inclusive('\n') {
        let original = protected_lines.contains(&pos);
        result.push_str(if original {
            line
        } else {
            line.strip_prefix(indent).unwrap_or(line)
        });
        pos += line.len();
    }
    result
}

fn app_decorator(list: &[Decorator]) -> Result<&Decorator, CodecError> {
    list.iter()
        .find(|d| {
            let Expr::Attribute(attr) = ruff_python_ast::helpers::map_callable(&d.expression)
            else {
                return false;
            };
            matches!(&*attr.value, Expr::Name(name) if name.id.as_str() == "app")
        })
        .ok_or_else(|| codec_error("Expected marimo decorator"))
}

/// Reads a Python notebook without importing marimo or executing any cell.
///
/// The header holds leading comments and module docstrings before the
/// marimo import. Without that import, the whole script becomes the
/// header. A notebook with no cells opens with one empty cell.
///
/// # Errors
///
/// Returns a [`CodecError`] for unsupported notebook statements, malformed
/// wrappers, or options that cannot be read as literals.
pub(crate) fn decode(source: &str) -> Result<Notebook, CodecError> {
    let source = source.replace("\r\n", "\n");
    let source = source.as_str();
    // A syntax error in one cell need not prevent us from opening the rest.
    let tree = parse_unchecked_source(source, PySourceType::Python);
    let statements = &tree.syntax().body;
    let mut cells = vec![];
    let import = statements.iter().enumerate().find_map(|(i, s)| {
        if let Stmt::Import(stmt) = s
            && let [alias] = stmt.names.as_slice()
            && alias.name.as_str() == "marimo"
        {
            Some((i, alias.asname.as_ref().map_or("marimo", |n| n.as_str())))
        } else {
            None
        }
    });
    let (import_index, marimo_name) = import.unwrap_or((statements.len(), "marimo"));
    let preamble = if import.is_none() {
        source.trim_end()
    } else {
        let stop = statements[..import_index]
            .iter()
            .take_while(|stmt| {
                matches!(stmt, Stmt::Expr(expr) if matches!(&*expr.value, Expr::StringLiteral(_)))
            })
            .count();
        &source[..statements[stop].start().to_usize()]
    };
    let header = (!preamble.trim().is_empty()).then(|| preamble.to_owned());
    let mut app = None;
    for (i, stmt) in statements.iter().enumerate().skip(import_index + 1) {
        let mut end = statements
            .get(i + 1)
            .map_or(source.len(), |s| s.start().to_usize());
        // Leave file-level comments between wrappers out of the cell.
        if let Some((_, tail)) = source[stmt.end().to_usize()..end].split_once('\n') {
            let cell_tail_len = tail
                .split_inclusive('\n')
                .take_while(|line| line.trim().is_empty() || line.starts_with([' ', '\t']))
                .map(str::len)
                .sum::<usize>();
            end -= tail.len() - cell_tail_len;
        }
        let (name, code, config) = match stmt {
            Stmt::Assign(assignment)
                if assignment.targets.len() == 1
                    && &source[assignment.targets[0].range()] == "__generated_with"
                    && matches!(&*assignment.value, Expr::StringLiteral(_)) =>
            {
                continue;
            }
            Stmt::Assign(assignment)
                if app.is_none()
                    && assignment.targets.len() == 1
                    && &source[assignment.targets[0].range()] == "app" =>
            {
                let Expr::Call(call) = &*assignment.value else {
                    return Err(codec_error("Expected marimo.App()"));
                };
                if !call.arguments.args.is_empty()
                    || source[call.func.range()] != format!("{marimo_name}.App")
                {
                    return Err(codec_error("Expected marimo.App()"));
                }
                let mut options = parse_keywords(source, &call.arguments)?;
                options.retain(|k, v| is_app_override(k, v));
                app = Some(options);
                continue;
            }
            _ if app.is_none() => return Err(codec_error("`marimo.App` definition expected.")),
            Stmt::With(with_stmt) if cells.is_empty() && with_stmt.items.len() == 1 => {
                let expr = &with_stmt.items[0].context_expr;
                let mut code = cell_body(source, tree.tokens(), expr.end(), end, &with_stmt.body)?;
                if matches!(with_stmt.body.as_slice(), [Stmt::Pass(_)]) {
                    code = code
                        .strip_suffix("pass")
                        .unwrap_or(&code)
                        .trim_end()
                        .to_owned();
                }
                (
                    "setup".into(),
                    code,
                    parse_cell_config(source, expr, "app.setup")?,
                )
            }
            Stmt::FunctionDef(function) => {
                let decorator = app_decorator(&function.decorator_list)?;
                // A leading '*' marks a reusable definition in the editor.
                // Its source includes the definition itself.
                if source[decorator.range()].starts_with("@app.function") {
                    (
                        format!("*{}", function.name),
                        source[decorator.end().to_usize()..end].trim().into(),
                        parse_cell_config(source, &decorator.expression, "app.function")?,
                    )
                } else {
                    (
                        function.name.to_string(),
                        cell_body(
                            source,
                            tree.tokens(),
                            function
                                .returns
                                .as_ref()
                                .map_or(function.parameters.end(), |r| r.end()),
                            end,
                            &function.body,
                        )?,
                        parse_cell_config(source, &decorator.expression, "app.cell")?,
                    )
                }
            }
            Stmt::ClassDef(class) => {
                let decorator = app_decorator(&class.decorator_list)?;
                (
                    format!("*{}", class.name),
                    source[decorator.end().to_usize()..end].trim().into(),
                    parse_cell_config(source, &decorator.expression, "app.class_definition")?,
                )
            }
            Stmt::Expr(expr) => {
                let call = expr
                    .value
                    .as_call_expr()
                    .filter(|c| &source[c.func.range()] == "app._unparsable_cell")
                    .ok_or_else(|| codec_error("Expected a notebook cell"))?;
                let [arg] = call.arguments.args.as_slice() else {
                    return Err(codec_error("Expected one cell source argument"));
                };
                // marimo treats a malformed placeholder as an empty cell.
                let text = arg
                    .as_string_literal_expr()
                    .map_or("", |s| s.value.to_str());
                let parsed = parse_unchecked_source(text, PySourceType::Python);
                let code = dedent_cell(text, parsed.tokens(), 0).trim().to_owned();
                let mut options = parse_keywords(source, &call.arguments)?;
                let name = match options.remove("name") {
                    Some(Value::String(name)) => name,
                    None => "_".into(),
                    _ => return Err(codec_error("Expected a cell name")),
                };
                (name, code, cell_config(options)?)
            }
            Stmt::If(branch)
                if &source[branch.test.range()] == "__name__ == \"__main__\""
                    && matches!(branch.body.as_slice(), [s] if &source[s.range()] == "app.run()")
                    && branch.elif_else_clauses.is_empty() =>
            {
                continue;
            }
            _ => return Err(codec_error("Unsupported marimo notebook statement")),
        };
        cells.push(NotebookCell {
            name: Some(name),
            code,
            config: Some(config),
        });
    }
    if app.is_none() && import.is_some() {
        return Err(codec_error("`marimo.App` definition expected."));
    }
    if cells.is_empty() {
        cells.push(NotebookCell {
            name: Some("_".into()),
            code: String::new(),
            config: Some(cell_config(BTreeMap::new())?),
        });
    }
    Ok(Notebook {
        cells,
        app_config: app.unwrap_or_default(),
        header,
    })
}

fn indent(code: &str) -> String {
    // Python textwrap.indent uses str.splitlines, including form feeds.
    let mut result = String::new();
    for line in code.split_inclusive([
        '\n', '\r', '\x0b', '\x0c', '\x1c', '\x1d', '\x1e', '\u{85}', '\u{2028}', '\u{2029}',
    ]) {
        if !line.trim().is_empty() {
            result.push_str("    ");
        }
        result.push_str(line);
    }
    result
}

/// Formats cell options as Python keyword arguments. For a non-default
/// configuration, invalid cells also include flags set to their defaults.
fn format_cell_options(cell: &NotebookCell, include_defaults: bool) -> Vec<String> {
    let Some(config) = &cell.config else {
        return vec![];
    };
    let flags = [
        ("disabled", config.disabled),
        ("hide_code", config.hide_code),
        ("expand_output", config.expand_output),
    ];
    if config.column.is_none() && !flags.iter().any(|(_, v)| *v == Some(true)) {
        return vec![];
    }
    let mut args = vec![];
    if let Some(column) = config.column {
        args.push(format!("column={column}"));
    } else if include_defaults {
        args.push("column=None".into());
    }
    for (key, value) in flags {
        if value == Some(true) {
            args.push(format!("{key}=True"));
        } else if include_defaults {
            args.push(format!("{key}=False"));
        }
    }
    args
}

/// Stores unfinished edits as a string in `app._unparsable_cell`.
fn format_unparsable_cell(cell: &NotebookCell, name: &str) -> String {
    let code = if cell.code.contains("\"\"\"") {
        format!(
            "\"\"\"\n{}\n\"\"\",",
            cell.code.replace('\\', "\\\\").replace('"', "\\\"")
        )
    } else {
        format!("r\"\"\"\n{}\n\"\"\",", cell.code)
    };
    let mut lines = vec!["app._unparsable_cell(".to_string(), indent(&code)];
    for arg in format_cell_options(cell, true) {
        lines.push(format!("    {arg},"));
    }
    lines.push(format!("    name={},", Value::String(name.into())));
    lines.push(")".into());
    lines.join("\n")
}

/// Wraps long signatures and app constructor calls at 80 characters.
fn format_arguments(prefix: &str, items: &[String], suffix: &str) -> String {
    let short = format!("{prefix}({}){suffix}", items.join(", "));
    if items.is_empty() || short.chars().count() < 80 {
        return short;
    }
    format!("{prefix}(\n{},\n){suffix}", indent(&items.join(",\n")))
}

/// Writes a reusable definition at module scope or wraps the cell in a function.
///
/// A wrapper accepts names unavailable at module scope and returns only
/// definitions read by the notebook.
fn format_cell(
    cell: &NotebookCell,
    facts: &CellFacts,
    module: &ModuleBindings,
    annotations: &BTreeMap<&str, String>,
) -> String {
    let name = match cell.name.as_deref() {
        None | Some("" | "__") => "_",
        Some(name) => name,
    };
    if facts.error.is_some() {
        return format_unparsable_cell(cell, name);
    }
    let args = format_cell_options(cell, false);
    let config = if args.is_empty() {
        String::new()
    } else {
        format!("({})", args.join(", "))
    };
    let async_prefix = if facts.is_async { "async " } else { "" };
    if let Some(kind) = facts.definition_kind
        && let Some(defined_name) = facts.definitions.keys().next()
        && module.globals.contains(defined_name.as_str())
    {
        let code = cell.code.trim();
        if code.ends_with('\\') {
            return format_unparsable_cell(cell, defined_name);
        }
        return format!("@app.{kind}{config}\n{code}");
    }
    let parameters: Vec<_> = facts
        .reads
        .iter()
        .map(String::as_str)
        .filter(|n| !facts.definitions.contains_key(*n) && !module.globals.contains(n))
        .map(|n| match annotations.get(n) {
            Some(annotation) => format!("{n}: {annotation}"),
            None => n.to_owned(),
        })
        .collect();
    // If a definition lost its reusable status, drop the editor's '*' marker
    // and use the anonymous wrapper name.
    let name = if name.starts_with('*') { "_" } else { name };
    let mut lines = vec![
        format!("@app.cell{config}"),
        format_arguments(&format!("{async_prefix}def {name}"), &parameters, ":"),
    ];
    if !cell.code.is_empty() {
        let code = super::markdown::format_call(&cell.code);
        lines.push(indent(code.as_deref().unwrap_or(&cell.code)));
    }
    let returns: Vec<_> = facts
        .definitions
        .keys()
        .map(String::as_str)
        .filter(|n| module.reads.contains(n))
        .collect();
    if !returns.is_empty() || facts.needs_bare_return {
        if facts.blank_line_before_return {
            lines.push(String::new());
        }
        lines.push(match returns.as_slice() {
            [] => "    return".into(),
            [one] => format!("    return ({one},)"),
            _ => {
                let short = format!("    return {}", returns.join(", "));
                if short.chars().count() < 80 {
                    short
                } else {
                    indent(&format!("return (\n{},\n)", indent(&returns.join(",\n"))))
                }
            }
        });
    }
    lines.join("\n")
}

/// Quotes a type annotation if a name in it is unavailable at module scope.
fn format_annotation(annotation: &str, globals: &BTreeSet<&str>) -> String {
    let Ok(parsed) = parse_module(annotation) else {
        return annotation.to_owned();
    };
    let [Stmt::Expr(stmt)] = parsed.syntax().body.as_slice() else {
        return annotation.to_owned();
    };
    let mut literals = vec![];
    let mut needs_quotes = false;
    ruff_python_ast::helpers::any_over_expr(&stmt.value, |expr| {
        match expr {
            Expr::Name(n)
                if !analysis::is_builtin(n.id.as_str()) && !globals.contains(n.id.as_str()) =>
            {
                needs_quotes = true
            }
            Expr::StringLiteral(s) => literals.push((s.range(), s.value.to_str().to_owned())),
            _ => {}
        }
        false
    });
    let mut text = annotation.to_owned();
    literals.sort_by_key(|(range, _)| range.start());
    for (literal, s) in literals.into_iter().rev() {
        let value = Value::String(s);
        text.replace_range(
            literal.start().to_usize()..literal.end().to_usize(),
            &format_option(&value).unwrap(),
        );
    }
    if needs_quotes {
        Value::String(text).to_string()
    } else {
        text
    }
}

fn format_option(value: &Value) -> Result<String, CodecError> {
    Ok(match value {
        Value::Bool(true) => "True".into(),
        Value::Bool(false) => "False".into(),
        Value::Null => "None".into(),
        Value::String(s) if s.contains('"') => {
            let quoted = s
                .replace('\\', "\\\\")
                .replace('\'', "\\'")
                .replace('\n', "\\n")
                .replace('\r', "\\r")
                .replace('\t', "\\t");
            format!("'{quoted}'")
        }
        Value::Number(_) | Value::String(_) => value.to_string(),
        Value::Array(items) => {
            let values = items
                .iter()
                .map(format_option)
                .collect::<Result<Vec<_>, _>>()?;
            format!("[{}]", values.join(", "))
        }
        Value::Object(_) => return Err(codec_error("Unsupported app option")),
    })
}

/// Writes a Python script from the current cells in notebook order.
///
/// The setup block precedes all other cells. Cells with syntax errors are
/// stored as strings so the notebook can be reopened and edited.
///
/// # Errors
///
/// Returns a [`CodecError`] if an app option cannot be written as a Python
/// literal or Ruff cannot parse the generated script after the header.
pub(crate) fn encode(notebook: &Notebook) -> Result<String, CodecError> {
    let mut args = vec![];
    for key in APP_KEYS {
        if let Some(value) = notebook
            .app_config
            .get(key)
            .filter(|v| is_app_override(key, v))
        {
            args.push(format!("{key}={}", format_option(value)?));
        }
    }
    let header = notebook
        .header
        .as_ref()
        .map(|s| format!("{}\n\n", s.trim_end()))
        .unwrap_or_default();
    let mut source = format!(
        "{header}import marimo\n\n__generated_with = \"{MARIMO_VERSION}\"\n{}",
        format_arguments("app = marimo.App", &args, "")
    );
    let cells: Vec<_> = notebook
        .cells
        .iter()
        .map(|cell| (cell, analysis::analyze_cell(&cell.code)))
        .collect();
    let module = ModuleBindings::resolve(
        cells
            .iter()
            .map(|(cell, facts)| (cell.name.as_deref() == Some("setup"), facts)),
    );
    let annotations = cells
        .iter()
        .flat_map(|(_, facts)| &facts.annotations)
        .map(|(n, annotation)| (n.as_str(), format_annotation(annotation, &module.globals)))
        .collect();
    source.push_str("\n\n");
    let mut blocks = Vec::new();
    for (cell, facts) in &cells {
        if cell.name.as_deref() != Some("setup") || facts.error.is_some() {
            blocks.push(format_cell(cell, facts, &module, &annotations));
        } else if !cell.code.trim().is_empty() {
            if facts.is_async {
                source.push_str("async ");
            }
            source.push_str("with app.setup");
            if cell.config.as_ref().and_then(|c| c.hide_code) == Some(true) {
                source.push_str("(hide_code=True)");
            }
            source.push_str(":\n");
            source.push_str(&indent(&cell.code));
            if cell
                .code
                .lines()
                .all(|l| l.trim().is_empty() || l.trim_start().starts_with('#'))
            {
                source.push_str("\n    pass");
            }
            source.push_str("\n\n");
        }
    }
    source.push('\n');
    source.push_str(&blocks.join("\n\n\n"));
    source.push_str("\n\n\nif __name__ == \"__main__\":\n    app.run()\n");
    // The header belongs to the user. Only validate code emitted by the writer.
    parse_module(&source[header.len()..]).map_err(|e| codec_error(e.to_string()))?;
    Ok(source)
}
