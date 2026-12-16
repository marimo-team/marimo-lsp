//! Format a standalone `mo.md` call without evaluating Python.

use ruff_python_ast::{Expr, ExprCall, InterpolatedStringElement, Stmt};
use ruff_python_parser::parse_module;
use ruff_text_size::Ranged;

/// Accepts a single literal argument, including an f-string without substitutions.
fn markdown_literal(body: &[Stmt]) -> Option<(&ExprCall, &str)> {
    let [Stmt::Expr(stmt)] = body else {
        return None;
    };
    let call = stmt.value.as_call_expr()?;
    let attr = call.func.as_attribute_expr()?;
    if attr.attr.as_str() != "md"
        || attr.value.as_name_expr()?.id.as_str() != "mo"
        || !call.arguments.keywords.is_empty()
    {
        return None;
    }
    let text = match call.arguments.args.as_slice() {
        [Expr::StringLiteral(s)] if !s.value.is_implicit_concatenated() => s.value.to_str(),
        [Expr::FString(s)] if !s.value.is_implicit_concatenated() => {
            let mut parts = s.value.elements();
            let (Some(InterpolatedStringElement::Literal(literal)), None) =
                (parts.next(), parts.next())
            else {
                return None;
            };
            &literal.value
        }
        _ => return None,
    };
    Some((call, text))
}

// marimo dedents the first line separately. Two trailing spaces are a hard break.
fn dedent(text: &str) -> String {
    let mut lines = text.split('\n').map(|line| {
        if line.ends_with("  ") && !line.trim().is_empty() {
            line
        } else {
            line.trim_end()
        }
    });
    let mut result = lines.next().unwrap_or_default().trim_start().to_owned();
    let margin = lines
        .clone()
        .filter(|line| !line.is_empty())
        .map(|line| &line[..line.len() - line.trim_start_matches([' ', '\t']).len()])
        .reduce(|a, b| {
            let common = a.bytes().zip(b.bytes()).take_while(|(x, y)| x == y).count();
            &a[..common]
        })
        .unwrap_or("");
    for line in lines {
        result.push('\n');
        result.push_str(line.strip_prefix(margin).unwrap_or(line));
    }
    result.trim().to_owned()
}

/// Rewrites the call with a triple-quoted string if the Markdown stays the same.
///
/// Returns `None` when the caller should keep the original source, including
/// when the cell contains other statements or interpolated expressions.
pub(crate) fn format_call(code: &str) -> Option<String> {
    if !code.contains("mo.md") {
        return None;
    }
    let parsed = parse_module(code).ok()?;
    let (call, original) = markdown_literal(&parsed.syntax().body)?;
    let original = dedent(original);
    if original.is_empty() {
        return None;
    }
    let literal = &code[call.arguments.args[0].range()];
    let (prefix, quoted) = literal.split_at(literal.find(['"', '\''])?);
    let quote_len = if quoted.starts_with("\"\"\"") || quoted.starts_with("'''") {
        3
    } else {
        1
    };
    let body = dedent(&quoted[quote_len..quoted.len() - quote_len]);
    let quote = if body.contains("\"\"\"") && !quoted.starts_with("\"\"\"") {
        "'''"
    } else {
        "\"\"\""
    };
    let replacement = format!("mo.md({prefix}{quote}\n{body}\n{quote})");
    // Escaped newlines can make a source-level edit change the rendered text.
    let reparsed = parse_module(&replacement).ok()?;
    if dedent(markdown_literal(&reparsed.syntax().body)?.1) != original {
        return None;
    }
    let mut result = code.to_owned();
    result.replace_range(call.start().to_usize()..call.end().to_usize(), &replacement);
    Some(result)
}
