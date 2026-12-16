//! Convert between Python source and the cells an editor displays.
//!
//! For example, a cell containing `y = x + 1` might appear inside
//! `def _(x):` with a trailing `return (y,)`. [`decode`] strips the
//! wrapper and copies the body from the source to preserve comments.
//! [`encode`] computes a new wrapper because other cells may have
//! changed which names the cell needs to accept or return.

use super::analysis::{self, CellFacts, CellRole, ModuleBindings};
use super::generated::{
    CellConfig, DecodeReason, EncodeReason, Notebook, NotebookCell, Range, Setup,
};
use ruff_python_ast::{
    Arguments, CmpOp, Decorator, Expr, Number, PySourceType, Stmt, StmtIf,
    helpers::{is_docstring_stmt, map_callable},
    name::UnqualifiedName,
    token::{TokenKind, Tokens},
};
use ruff_python_parser::{parse_expression, parse_module, parse_unchecked_source};
use ruff_source_file::LineIndex;
use ruff_text_size::{Ranged, TextRange, TextSize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

/// Notebook format targeted by the writer and its compatibility tests.
const MARIMO_VERSION: &str = "0.26.1";

// Successful reads need no line index for the entire file.
fn source_range(source: &str, span: TextRange) -> Range {
    Range::from_span(source, &LineIndex::from_source_text(source), span)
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
fn parse_option(expr: &Expr) -> Result<Value, String> {
    match expr {
        Expr::StringLiteral(s) => Ok(s.value.to_str().into()),
        Expr::BooleanLiteral(b) => Ok(b.value.into()),
        Expr::NoneLiteral(_) => Ok(Value::Null),
        Expr::NumberLiteral(n) => match &n.value {
            Number::Int(i) => i.as_u64().map(Value::from),
            Number::Float(f) => serde_json::Number::from_f64(*f).map(Value::Number),
            Number::Complex { .. } => None,
        }
        .ok_or_else(|| "Expected a number".into()),
        Expr::List(list) => list
            .elts
            .iter()
            .map(parse_option)
            .collect::<Result<_, _>>()
            .map(Value::Array),
        _ => Err("Expected a literal option".into()),
    }
}

fn parse_keywords(args: &Arguments) -> Result<BTreeMap<String, Value>, String> {
    args.keywords
        .iter()
        .map(|keyword| {
            let key = keyword
                .arg
                .as_ref()
                .ok_or("Unsupported keyword expansion")?;
            Ok((key.to_string(), parse_option(&keyword.value)?))
        })
        .collect()
}

/// Reads cell options from a decorator or an `app.setup` context manager.
fn parse_cell_config(expr: &Expr) -> Result<CellConfig, String> {
    match expr {
        Expr::Call(call) if call.arguments.args.is_empty() => {
            cell_config(parse_keywords(&call.arguments)?)
        }
        Expr::Call(_) => Err("Expected keyword arguments".into()),
        _ => cell_config(BTreeMap::new()),
    }
}

fn cell_config(mut options: BTreeMap<String, Value>) -> Result<CellConfig, String> {
    for flag in ["disabled", "hide_code", "expand_output"] {
        options.entry(flag.into()).or_insert(Value::Bool(false));
    }
    serde_json::from_value(Value::Object(options.into_iter().collect())).map_err(|e| e.to_string())
}

/// Extracts code after the signature's colon and before marimo's final return.
/// A statement on the same line as the colon starts the cell body.
fn cell_body(
    source: &str,
    tokens: &Tokens,
    signature_end: TextSize,
    end: usize,
    statements: &[Stmt],
) -> Result<String, String> {
    let start = tokens
        .after(signature_end)
        .iter()
        .find(|t| t.kind() == TokenKind::Colon)
        .ok_or("Missing cell signature colon")?
        .end()
        .to_usize();
    let raw = source.get(start..end).ok_or("Invalid cell body")?;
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
    let raw = source.get(start..stop).ok_or("Invalid cell body")?;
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
    let mut line_start = 0;
    let mut result = String::with_capacity(lines.len());
    for line in lines.split_inclusive('\n') {
        result.push_str(if protected_lines.contains(&line_start) {
            line
        } else {
            line.strip_prefix(indent).unwrap_or(line)
        });
        line_start += line.len();
    }
    result
}

fn member<'a>(expr: &'a Expr, owner: &str) -> Option<&'a str> {
    match UnqualifiedName::from_expr(expr)?.segments() {
        [base, name] if *base == owner => Some(*name),
        _ => None,
    }
}

fn app_decorator(list: &[Decorator]) -> Result<(&Decorator, &str), String> {
    list.iter()
        .find_map(|d| {
            let func = map_callable(&d.expression);
            Some((d, member(func, "app")?))
        })
        .ok_or_else(|| "Expected marimo decorator".into())
}

// Saving regenerates this block, so only accept a bare app.run() under the main guard.
fn is_main_guard(branch: &StmtIf) -> bool {
    let Expr::Compare(test) = &*branch.test else {
        return false;
    };
    let [Expr::Name(name), Expr::StringLiteral(value)] = &*test.operands else {
        return false;
    };
    let [Stmt::Expr(body)] = branch.body.as_slice() else {
        return false;
    };
    let Expr::Call(call) = &*body.value else {
        return false;
    };
    name.id.as_str() == "__name__"
        && matches!(&*test.ops, [CmpOp::Eq])
        && value.value.to_str() == "__main__"
        && branch.elif_else_clauses.is_empty()
        && call.arguments.is_empty()
        && member(&call.func, "app") == Some("run")
}

// Parse the header separately so recovery from an unfinished cell cannot
// hide invalid syntax in the part of the file marimo copies verbatim.
fn validate_header(header: &str) -> Result<(), (Range, String)> {
    if header.is_empty() {
        return Ok(());
    }
    let parsed = parse_module(header).map_err(|e| {
        (
            source_range(header, e.location),
            format!("Invalid notebook header: {}", e.error),
        )
    })?;
    for stmt in &parsed.syntax().body {
        if !is_docstring_stmt(stmt) {
            return Err((
                source_range(header, stmt.range()),
                "Notebook headers may contain only comments and standalone string literals".into(),
            ));
        }
    }
    Ok(())
}

/// Reads a Python notebook without importing marimo or executing any cell.
///
/// The header may contain comments and standalone string literals.
/// An empty file or a header on its own opens with one empty cell.
///
/// # Errors
///
/// Returns a [`DecodeReason`] for unsupported notebook statements, malformed
/// wrappers, or options that cannot be read as literals.
pub(crate) fn decode(source: &str) -> Result<Notebook, DecodeReason> {
    let source = source.replace("\r\n", "\n");
    let source = source.as_str();
    // A syntax error in one cell need not prevent us from opening the rest.
    let tree = parse_unchecked_source(source, PySourceType::Python);
    let statements = &tree.syntax().body;
    let import = statements.iter().enumerate().find_map(|(index, stmt)| {
        let [alias] = stmt.as_import_stmt()?.names.as_slice() else {
            return None;
        };
        (alias.name.as_str() == "marimo")
            .then(|| (index, alias.asname.as_ref().unwrap_or(&alias.name).as_str()))
    });
    let (import_index, marimo_name) = import.unwrap_or((statements.len(), "marimo"));
    let mut app_config = None;
    let mut setup = None;
    let mut cells = vec![];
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
        let invalid_cell = |detail| DecodeReason::InvalidCell {
            range: source_range(source, stmt.range()),
            detail,
        };
        let setup_block = |code, config: CellConfig| {
            if config.disabled == Some(true) {
                return Err(invalid_cell("A setup block cannot be disabled".into()));
            }
            Ok(Setup {
                code,
                hide_code: config.hide_code,
            })
        };
        let can_start_setup = setup.is_none() && cells.is_empty();
        let (name, code, config) = match stmt {
            Stmt::Assign(assignment)
                if assignment.targets.len() == 1
                    && &source[assignment.targets[0].range()] == "__generated_with"
                    && matches!(&*assignment.value, Expr::StringLiteral(_)) =>
            {
                continue;
            }
            Stmt::Assign(assignment)
                if app_config.is_none()
                    && assignment.targets.len() == 1
                    && &source[assignment.targets[0].range()] == "app" =>
            {
                let invalid_app = |detail| DecodeReason::InvalidApp {
                    range: source_range(source, assignment.value.range()),
                    detail,
                };
                let call = assignment
                    .value
                    .as_call_expr()
                    .filter(|call| {
                        call.arguments.args.is_empty()
                            && member(&call.func, marimo_name) == Some("App")
                    })
                    .ok_or_else(|| invalid_app("Expected marimo.App()".into()))?;
                let mut options = parse_keywords(&call.arguments).map_err(invalid_app)?;
                options.retain(|k, v| is_app_override(k, v));
                app_config = Some(options);
                continue;
            }
            _ if app_config.is_none() => return Err(DecodeReason::MissingApp),
            Stmt::With(with_stmt) if can_start_setup && with_stmt.items.len() == 1 => {
                let expr = &with_stmt.items[0].context_expr;
                if member(map_callable(expr), "app") != Some("setup") {
                    return Err(invalid_cell("Expected app.setup".into()));
                }
                let mut code = cell_body(source, tree.tokens(), expr.end(), end, &with_stmt.body)
                    .map_err(invalid_cell)?;
                if matches!(with_stmt.body.as_slice(), [Stmt::Pass(_)])
                    && let Some(comments) = code.strip_suffix("pass")
                {
                    code.truncate(comments.trim_end().len());
                }
                let config = parse_cell_config(expr).map_err(invalid_cell)?;
                setup = Some(setup_block(code, config)?);
                continue;
            }
            Stmt::FunctionDef(function) => {
                let (decorator, kind) =
                    app_decorator(&function.decorator_list).map_err(invalid_cell)?;
                let config = parse_cell_config(&decorator.expression).map_err(invalid_cell)?;
                // Reusable definitions include their own signature. A leading
                // '*' distinguishes them from a cell with the same name.
                match kind {
                    "function" => (
                        format!("*{}", function.name),
                        source[decorator.end().to_usize()..end].trim().into(),
                        config,
                    ),
                    "cell" => {
                        let signature_end = function
                            .returns
                            .as_ref()
                            .map_or(function.parameters.end(), |annotation| annotation.end());
                        let code =
                            cell_body(source, tree.tokens(), signature_end, end, &function.body)
                                .map_err(invalid_cell)?;
                        (function.name.to_string(), code, config)
                    }
                    _ => return Err(invalid_cell("Expected app.cell or app.function".into())),
                }
            }
            Stmt::ClassDef(class) => {
                let (decorator, "class_definition") =
                    app_decorator(&class.decorator_list).map_err(invalid_cell)?
                else {
                    return Err(invalid_cell("Expected app.class_definition".into()));
                };
                (
                    format!("*{}", class.name),
                    source[decorator.end().to_usize()..end].trim().into(),
                    parse_cell_config(&decorator.expression).map_err(invalid_cell)?,
                )
            }
            Stmt::Expr(expr) => {
                let call = expr
                    .value
                    .as_call_expr()
                    .filter(|c| member(&c.func, "app") == Some("_unparsable_cell"))
                    .ok_or_else(|| DecodeReason::UnsupportedStatement {
                        range: source_range(source, stmt.range()),
                    })?;
                let [arg] = call.arguments.args.as_slice() else {
                    return Err(invalid_cell("Expected one cell source argument".into()));
                };
                // marimo treats a malformed placeholder as an empty cell.
                let text = arg
                    .as_string_literal_expr()
                    .map_or("", |s| s.value.to_str());
                let parsed = parse_unchecked_source(text, PySourceType::Python);
                let code = dedent_cell(text, parsed.tokens(), 0).trim().to_owned();
                let mut options = parse_keywords(&call.arguments).map_err(invalid_cell)?;
                let name = match options.remove("name") {
                    Some(Value::String(name)) => name,
                    None => "_".into(),
                    _ => return Err(invalid_cell("Expected a cell name".into())),
                };
                let config = cell_config(options).map_err(invalid_cell)?;
                // Only a leading placeholder uses its name to identify unfinished setup.
                if can_start_setup && name == "setup" {
                    setup = Some(setup_block(code, config)?);
                    continue;
                }
                (name, code, config)
            }
            Stmt::If(branch) if is_main_guard(branch) => continue,
            _ => {
                return Err(DecodeReason::UnsupportedStatement {
                    range: source_range(source, stmt.range()),
                });
            }
        };
        cells.push(NotebookCell {
            name: Some(name),
            code,
            config: Some(config),
        });
    }
    if app_config.is_none() && import.is_some() {
        return Err(DecodeReason::MissingApp);
    }
    let preamble = statements
        .get(import_index)
        .map_or(source, |stmt| &source[..stmt.start().to_usize()]);
    validate_header(preamble)
        .map_err(|(range, detail)| DecodeReason::InvalidHeader { range, detail })?;
    let header = (!preamble.trim().is_empty()).then(|| preamble.to_owned());
    if setup.is_none() && cells.is_empty() {
        cells.push(NotebookCell {
            name: Some("_".into()),
            code: String::new(),
            config: Some(cell_config(BTreeMap::new()).expect("default cell options are valid")),
        });
    }
    Ok(Notebook {
        setup,
        cells,
        app_config: app_config.unwrap_or_default(),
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
fn format_unparsable_cell(code: &str, name: &str, options: Vec<String>) -> String {
    let code = if code.contains("\"\"\"") {
        format!(
            "\"\"\"\n{}\n\"\"\",",
            code.replace('\\', "\\\\").replace('"', "\\\"")
        )
    } else {
        format!("r\"\"\"\n{}\n\"\"\",", code)
    };
    let mut lines = vec!["app._unparsable_cell(".to_string(), indent(&code)];
    for arg in options {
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

/// Writes setup at module scope. Python requires a statement even when
/// the block is empty or contains only comments.
fn format_setup(setup: &Setup, facts: &CellFacts) -> String {
    let hidden = setup.hide_code == Some(true);
    if facts.error.is_some() {
        let options = if hidden {
            vec!["hide_code=True".into()]
        } else {
            vec![]
        };
        return format_unparsable_cell(&setup.code, "setup", options);
    }

    let prefix = if facts.is_async { "async " } else { "" };
    let options = if hidden { "(hide_code=True)" } else { "" };
    let mut lines = vec![format!("{prefix}with app.setup{options}:")];
    if !setup.code.trim().is_empty() {
        lines.push(indent(&setup.code));
    }
    if setup
        .code
        .lines()
        .all(|l| l.trim().is_empty() || l.trim_start().starts_with('#'))
    {
        lines.push("    pass".into());
    }
    lines.join("\n")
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
    let placeholder =
        |name| format_unparsable_cell(&cell.code, name, format_cell_options(cell, true));
    if facts.error.is_some() {
        return placeholder(name);
    }
    let args = format_cell_options(cell, false);
    let config = if args.is_empty() {
        String::new()
    } else {
        format!("({})", args.join(", "))
    };
    if let Some((kind, defined_name)) = module.reusable_definition(facts) {
        let code = cell.code.trim();
        if code.ends_with('\\') {
            return placeholder(defined_name);
        }
        return format!("@app.{kind}{config}\n{code}");
    }
    let parameters: Vec<_> = module
        .parameters(facts)
        .map(|name| match annotations.get(name) {
            Some(annotation) => format!("{name}: {annotation}"),
            None => name.to_owned(),
        })
        .collect();
    // If a definition lost its reusable status, drop the editor's '*' marker
    // and use the anonymous wrapper name.
    let name = if name.starts_with('*') { "_" } else { name };
    let async_prefix = if facts.is_async { "async " } else { "" };
    let mut lines = vec![
        format!("@app.cell{config}"),
        format_arguments(&format!("{async_prefix}def {name}"), &parameters, ":"),
    ];
    if !cell.code.is_empty() {
        let code = super::markdown::format_call(&cell.code);
        lines.push(indent(code.as_deref().unwrap_or(&cell.code)));
    }
    let returns: Vec<_> = module.returns(facts).collect();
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
fn format_annotation(annotation: &str, module: &ModuleBindings) -> String {
    let Ok(parsed) = parse_expression(annotation) else {
        return annotation.to_owned();
    };
    let mut literals = vec![];
    let mut needs_quotes = false;
    ruff_python_ast::helpers::any_over_expr(parsed.expr(), |expr| {
        match expr {
            Expr::Name(name) if !module.resolves_annotation_name(&name.id) => needs_quotes = true,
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

fn format_option(value: &Value) -> Option<String> {
    Some(match value {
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
                .collect::<Option<Vec<_>>>()?;
            format!("[{}]", values.join(", "))
        }
        Value::Object(_) => return None,
    })
}

/// Writes a Python script from the current cells in notebook order.
///
/// The setup block precedes all other cells. Cells with syntax errors are
/// stored as strings so the notebook can be reopened and edited.
///
/// # Errors
///
/// Returns an [`EncodeReason`] for an invalid header, an unsupported app option,
/// an ambiguous setup placeholder, or a syntax error in the generated script.
pub(crate) fn encode(notebook: &Notebook) -> Result<String, EncodeReason> {
    let mut args = vec![];
    for key in APP_KEYS {
        if let Some(value) = notebook
            .app_config
            .get(key)
            .filter(|v| is_app_override(key, v))
        {
            let formatted = format_option(value)
                .ok_or_else(|| EncodeReason::UnsupportedAppOption { name: key.into() })?;
            args.push(format!("{key}={formatted}"));
        }
    }
    let header = if let Some(header) = &notebook.header {
        validate_header(header)
            .map_err(|(range, detail)| EncodeReason::InvalidHeader { range, detail })?;
        format!("{}\n\n", header.trim_end())
    } else {
        String::new()
    };
    let mut source = format!(
        "{header}import marimo\n\n__generated_with = \"{MARIMO_VERSION}\"\n{}",
        format_arguments("app = marimo.App", &args, "")
    );
    let setup_facts = notebook
        .setup
        .as_ref()
        .map(|setup| analysis::analyze_cell(&setup.code, CellRole::Setup));
    let cell_facts: Vec<_> = notebook
        .cells
        .iter()
        .map(|cell| analysis::analyze_cell(&cell.code, CellRole::Regular))
        .collect();
    let facts = setup_facts.iter().chain(&cell_facts);
    let module = ModuleBindings::resolve(facts.clone());
    let annotations = facts
        .flat_map(|facts| &facts.annotations)
        .map(|(name, annotation)| (name.as_str(), format_annotation(annotation, &module)))
        .collect();

    source.push_str("\n\n");
    if let Some((setup, facts)) = notebook.setup.as_ref().zip(setup_facts.as_ref()) {
        source.push_str(&format_setup(setup, facts));
        source.push_str("\n\n");
    }

    source.push('\n');
    for (index, (cell, facts)) in notebook.cells.iter().zip(&cell_facts).enumerate() {
        // marimo would reopen this placeholder as the setup block.
        if notebook.setup.is_none()
            && index == 0
            && cell.name.as_deref() == Some("setup")
            && facts.error.is_some()
        {
            return Err(EncodeReason::AmbiguousSetup);
        }
        if index > 0 {
            source.push_str("\n\n\n");
        }
        source.push_str(&format_cell(cell, facts, &module, &annotations));
    }
    source.push_str("\n\n\nif __name__ == \"__main__\":\n    app.run()\n");
    parse_module(&source[header.len()..]).map_err(|e| EncodeReason::InvalidGeneratedSource {
        detail: e.to_string(),
    })?;
    Ok(source)
}
