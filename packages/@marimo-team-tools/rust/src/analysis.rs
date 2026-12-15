//! Resolve dependencies between cells without running them.
//!
//! Suppose one cell defines `x` and another reads it. Renaming `x` in the
//! first cell changes the parents of the second, even though its source
//! hasn't changed. So [`NotebookAnalyzer`] caches only what [`analyze_cell`]
//! can tell us about a cell in isolation. It resolves names on each edit.

use super::{
    generated::{AnalysisCell, CellAnalysis, CellDiagnostic, CellId, Position, Range, Related},
    scope,
};
use indexmap::IndexMap;
use petgraph::{algo::astar, graphmap::DiGraphMap};
use ruff_python_ast::{Expr, PySourceType, Stmt, token::TokenKind};
use ruff_python_parser::{LexicalErrorType, ParseErrorType, parse_unchecked_source};
use ruff_source_file::{LineIndex, PositionEncoding};
use ruff_text_size::{Ranged, TextRange};
use std::collections::{BTreeMap, BTreeSet};

/// Names, diagnostics, and formatting decisions derived from one cell.
#[derive(Default)]
pub(crate) struct CellFacts {
    pub(crate) definitions: BTreeMap<String, Range>,
    /// Names to resolve against the notebook, including possible builtins.
    pub(crate) reads: BTreeSet<String>,
    /// Source text of type annotations to carry into other cells' signatures.
    pub(crate) annotations: BTreeMap<String, String>,
    /// Why the definition cannot be reused, independent of its dependencies.
    reuse_blocker: Option<&'static str>,
    pub(crate) is_async: bool,
    pub(crate) blank_line_before_return: bool,
    pub(crate) needs_bare_return: bool,
    /// The marimo decorator to use if this function or class can be reused.
    pub(crate) definition_kind: Option<&'static str>,
    pub(crate) error: Option<CellDiagnostic>,
    local_name_ranges: Vec<Range>,
    /// Names needed while evaluating the definition itself.
    eager_reads: BTreeSet<String>,
}

fn error_diagnostic(
    kind: &str,
    message: String,
    range: Option<Range>,
    related: Vec<Related>,
) -> CellDiagnostic {
    CellDiagnostic {
        kind: kind.into(),
        message,
        range,
        related,
        source: "marimo".into(),
        severity: "error".into(),
    }
}

impl Range {
    /// Converts Ruff byte offsets to zero-based UTF-16 positions in the given source.
    pub(crate) fn from_span(code: &str, lines: &LineIndex, span: TextRange) -> Self {
        let position = |offset| {
            let location = lines.source_location(offset, code, PositionEncoding::Utf16);
            Position {
                line: location.line.to_zero_indexed() as i64,
                character: location.character_offset.to_zero_indexed() as i64,
            }
        };
        Self {
            start: position(span.start()),
            end: position(span.end()),
        }
    }
}

/// Parses one cell and resolves locations relative to its source.
pub(crate) fn analyze_cell(code: &str) -> CellFacts {
    let parsed = parse_unchecked_source(code, PySourceType::Python);
    let body = &parsed.syntax().body;
    let lines = LineIndex::from_source_text(code);
    let range = |span| Range::from_span(code, &lines, span);
    let cell = scope::collect_names(body);
    let mut facts = CellFacts::default();
    let syntax_error = |message, offset| {
        Some(error_diagnostic(
            "invalid-syntax",
            message,
            Some(range(TextRange::empty(offset))),
            vec![],
        ))
    };
    let parse_error = parsed.errors().first();
    if let Some(error) = parse_error {
        let mut offset = error.location.start();
        // CPython points at the start of a comment after a trailing dot.
        let before = &code[..offset.to_usize()];
        if let Some((prefix, comment)) = before.rsplit_once('#')
            && !comment.contains(['\n', '\r'])
            && prefix.trim_end().ends_with('.')
        {
            offset = ruff_text_size::TextSize::try_from(prefix.len()).unwrap();
        }
        // An invalid escape can put the error inside a string token.
        let previous = parsed.tokens().iter().rfind(|token| token.end() <= offset);
        let message = match (&error.error, previous) {
            (ParseErrorType::Lexical(LexicalErrorType::UnclosedStringError), _) => {
                let text = &code[offset.to_usize()..];
                let triple = text.starts_with("\"\"\"") || text.starts_with("'''");
                let kind = if triple { "triple-quoted " } else { "" };
                let line = if triple {
                    code.lines().count()
                } else {
                    lines.line_index(offset).get()
                };
                format!("unterminated {kind}string literal (detected at line {line})")
            }
            (
                ParseErrorType::ExpectedToken {
                    expected: TokenKind::Comma,
                    ..
                },
                Some(token),
            ) if token.kind() == TokenKind::String => {
                offset = token.start();
                "invalid syntax. Perhaps you forgot a comma?".into()
            }
            _ => "invalid syntax".into(),
        };
        facts.error = syntax_error(message, offset);
    }
    // The bundled Python runtime predates lazy imports.
    if let Some(stmt) = body.iter().find(|stmt| match stmt {
        Stmt::Import(i) => i.is_lazy,
        Stmt::ImportFrom(i) => i.is_lazy,
        _ => false,
    }) {
        facts.error = syntax_error(
            "invalid syntax".into(),
            stmt.start() + ruff_text_size::TextSize::from(5),
        );
        return facts;
    }
    if let Some(star) = cell.star_import {
        facts.error = Some(error_diagnostic(
            "invalid-syntax",
            format!(
                "line {} SyntaxError: Importing symbols with `import *` is not allowed in marimo.",
                lines.line_index(star.start()).get()
            ),
            None,
            vec![],
        ));
        return facts;
    }
    if facts.error.is_none()
        && let Some((message, location)) = cell.error
    {
        facts.error = syntax_error(message, location.start());
    }
    // While the user is typing `x.` or `x =`, Ruff can still tell us
    // which local names to highlight. Other errors may change the scope.
    if let Some(error) = parse_error {
        let prefix = &code[..error.location.start().to_usize()];
        let previous = prefix
            .lines()
            .last()
            .unwrap_or_default()
            .split('#')
            .next()
            .unwrap_or_default()
            .trim_end();
        if !previous.ends_with(['.', '=']) {
            return facts;
        }
    }
    // Only the first binding supplies the annotation for dependent cells.
    for stmt in body {
        if let Stmt::AnnAssign(assignment) = stmt
            && let Expr::Name(name) = &*assignment.target
            && cell
                .bindings
                .iter()
                .find(|(n, _)| n == name.id.as_str())
                .is_some_and(|(_, span)| *span == name.range())
        {
            facts.annotations.insert(
                name.id.to_string(),
                code[assignment.annotation.range()].into(),
            );
        }
    }
    // Keep local highlights during incomplete edits, but exclude invalid
    // cells from the dependency graph.
    let mut local_spans = vec![];
    for (name, span) in cell.bindings {
        if scope::is_cell_local(&name) {
            local_spans.push(span);
        } else if facts.error.is_none() {
            facts.definitions.insert(name, range(span));
        }
    }
    for (name, span) in cell.reads {
        if scope::is_cell_local(&name) {
            local_spans.push(span);
        } else if facts.error.is_none() {
            facts.reads.insert(name);
        }
    }
    local_spans.sort_by_key(|r| r.start());
    facts.local_name_ranges = local_spans.into_iter().map(range).collect();
    facts.eager_reads = cell.eager_reads;
    facts.is_async = cell.is_async;
    facts.definition_kind = match body.as_slice() {
        [Stmt::FunctionDef(_)] => Some("function"),
        [Stmt::ClassDef(_)] => Some("class_definition"),
        _ => None,
    };
    if facts.definitions.len() > 1 {
        facts.definition_kind = None;
    }
    let trailing_comment = code
        .trim_end()
        .lines()
        .last()
        .is_some_and(|line| line.starts_with('#'));
    if facts.definition_kind.is_some() {
        facts.reuse_blocker = match facts.definitions.keys().next().map(String::as_str) {
            None => Some("Definitions starting with `_` are local to a cell."),
            Some("app" | "__name__" | "__generated_with") => {
                Some("Reusable definitions cannot be named 'app', '__name__' or '__generated_with'")
            }
            _ if trailing_comment => Some("Cell cannot contain non-indented trailing comments."),
            _ => None,
        };
    }
    facts.needs_bare_return = body.is_empty()
        || facts.definition_kind.is_some()
        || code.trim_end_matches([' ', '\t']).ends_with('\n');
    facts.blank_line_before_return = !trailing_comment
        && body.last().is_some_and(|last| {
            matches!(last, Stmt::Import(_) | Stmt::ImportFrom(_))
                || cell.last_definition_end == Some(last.end())
        });
    facts
}

/// Checks the names supplied by the bundled Python runtime and marimo.
pub(crate) fn is_builtin(name: &str) -> bool {
    ruff_python_stdlib::builtins::is_python_builtin(name, 13, false)
        || matches!(
            name,
            "__file__" | "__builtins__" | "__builtin__" | "__class__"
        )
}

/// Names a cell can use without receiving them as arguments.
///
/// A function that only reads these names can usually be written at
/// module scope. The writer uses this decision to choose a decorator.
/// The editor uses it to explain why a definition can or cannot be
/// imported from another Python module.
#[derive(Default)]
pub(crate) struct ModuleBindings<'a> {
    pub(crate) globals: BTreeSet<&'a str>,
    /// Names read anywhere in the notebook, used to choose cell return values.
    pub(crate) reads: BTreeSet<&'a str>,
    reuse_blockers: BTreeMap<&'a str, String>,
}

impl<'a> ModuleBindings<'a> {
    /// Resolves each `(is_setup, facts)` pair in notebook order.
    ///
    /// Setup bindings and unshadowed builtins are available to every cell.
    /// Other definitions must satisfy both signature and body dependencies.
    pub(crate) fn resolve(cells: impl Iterator<Item = (bool, &'a CellFacts)>) -> Self {
        let mut module = Self::default();
        let mut defined = BTreeSet::new();
        let mut candidates = IndexMap::new();
        for (is_setup, facts) in cells {
            defined.extend(facts.definitions.keys().map(String::as_str));
            module.reads.extend(facts.reads.iter().map(String::as_str));
            if is_setup {
                module
                    .globals
                    .extend(facts.definitions.keys().map(String::as_str));
            } else if facts.definition_kind.is_some()
                && let Some(name) = facts.definitions.keys().next()
            {
                candidates.insert(name.as_str(), facts);
            }
        }
        module.globals.extend(
            module
                .reads
                .difference(&defined)
                .copied()
                .filter(|n| is_builtin(n)),
        );

        // Signatures and decorators run in file order. A function body can
        // refer to a later definition, including a mutually recursive one.
        let mut pending = BTreeMap::new();
        for (&name, &facts) in &candidates {
            if facts.reuse_blocker.is_some() {
                continue;
            }
            let missing = |refs: &'a BTreeSet<String>| {
                refs.iter()
                    .map(String::as_str)
                    .filter(|&n| n != name && !module.globals.contains(n))
            };
            let mut dependencies: Vec<_> = missing(&facts.eager_reads).collect();
            let out_of_order = !dependencies.is_empty()
                && dependencies
                    .iter()
                    .all(|n| candidates.get(n).is_some_and(|f| !f.reads.is_empty()));
            if dependencies.is_empty() {
                dependencies.extend(missing(&facts.reads).filter(|n| !candidates.contains_key(n)));
            }
            if dependencies.is_empty() {
                module.globals.insert(name);
                pending.insert(name, facts);
            } else {
                let dependencies = format!("{{'{}'}}", dependencies.join("', '"));
                let reason = if out_of_order {
                    format!(
                        "Signature and decorators depend on {dependencies} defined out of correct cell order"
                    )
                } else {
                    format!(
                        "This function depends on variables defined by other cells:\n\n{dependencies}\n\nTo make this function importable from other Python modules,\nmove these variables to the setup cell."
                    )
                };
                module.reuse_blockers.insert(name, reason);
            }
        }
        for name in candidates.into_keys() {
            module.resolve_body(name, &mut pending);
        }
        module
    }

    fn resolve_body(
        &mut self,
        name: &'a str,
        pending: &mut BTreeMap<&'a str, &'a CellFacts>,
    ) -> bool {
        // Remove before descending, so a recursive reference sees the
        // provisional module binding, just as in marimo's TopLevelExtraction.
        if let Some(facts) = pending.remove(name) {
            let missing: Vec<_> = facts
                .reads
                .iter()
                .map(String::as_str)
                .filter(|n| !self.resolve_body(n, pending))
                .collect();
            if !missing.is_empty() {
                self.globals.remove(name);
                let dependencies = missing.join("', '");
                let reason = format!(
                    "Function contains references to variables {{'{dependencies}'}} which were unable to become reusable."
                );
                self.reuse_blockers.insert(name, reason);
            }
        }
        self.globals.contains(name)
    }

    fn reuse_hint(&self, facts: &CellFacts) -> Option<CellDiagnostic> {
        facts.definition_kind?;
        let reason = facts.reuse_blocker.or_else(|| {
            self.reuse_blockers
                .get(facts.definitions.keys().next()?.as_str())
                .map(String::as_str)
        });
        let (kind, severity, message) = match reason {
            Some(reason) => ("non-reusable-definition", "hint", reason),
            None => (
                "reusable-definition",
                "information",
                "This definition is importable when the notebook is saved as Python.",
            ),
        };
        Some(CellDiagnostic {
            kind: kind.into(),
            severity: severity.into(),
            message: message.into(),
            range: facts.definitions.values().next().cloned(),
            source: "marimo".into(),
            related: vec![],
        })
    }
}

/// Caches the last source and analysis for each cell in one notebook.
#[derive(Default)]
pub(crate) struct NotebookAnalyzer {
    cache: IndexMap<CellId, (String, CellFacts)>,
}

impl NotebookAnalyzer {
    /// Analyzes a complete, ordered list of cells and replaces the cache.
    ///
    /// Each cell needs a distinct ID. A cell can move without being
    /// parsed again as long as its ID and source stay the same.
    pub(crate) fn analyze(&mut self, cells: Vec<AnalysisCell>) -> BTreeMap<CellId, CellAnalysis> {
        let mut next_cache = IndexMap::with_capacity(cells.len());
        let mut setup_id = None;
        for cell in cells {
            let facts = self
                .cache
                .swap_remove(&cell.id)
                .filter(|(code, _)| code == &cell.code)
                .map_or_else(|| analyze_cell(&cell.code), |(_, facts)| facts);
            if cell.name.as_deref() == Some("setup") {
                setup_id = Some(cell.id.clone());
            }
            next_cache.insert(cell.id, (cell.code, facts));
        }
        self.cache = next_cache;
        let mut defining_cells: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        for (id, (_, facts)) in &self.cache {
            for name in facts.definitions.keys() {
                defining_cells.entry(name).or_default().push(id);
            }
        }
        let module = ModuleBindings::resolve(
            self.cache
                .iter()
                .map(|(id, (_, facts))| (setup_id.as_ref() == Some(id), facts)),
        );
        let mut edges = vec![];
        let mut analyses = BTreeMap::new();
        for (child_index, (id, (_, facts))) in self.cache.iter().enumerate() {
            let mut diagnostics: Vec<_> = facts.error.iter().cloned().collect();
            let mut refs = BTreeSet::new();
            let mut names_by_parent = BTreeMap::<&str, Vec<&str>>::new();
            for name in &facts.reads {
                let Some(owners) = defining_cells.get(name.as_str()) else {
                    continue;
                };
                for &parent in owners {
                    if parent != id {
                        refs.insert(name);
                        names_by_parent.entry(parent).or_default().push(name);
                    }
                }
            }
            let parents = names_by_parent.keys().map(|id| id.to_string()).collect();
            for (parent, names) in names_by_parent {
                let parent_index = self.cache.get_index_of(parent).unwrap();
                // Match marimo's cycle diagnostics by replaying edges in
                // the order cells appear. When a cell arrives, connect
                // its inputs before its outputs.
                edges.push((
                    (parent_index.max(child_index), parent_index > child_index),
                    parent,
                    id.as_str(),
                    names,
                ));
            }
            for (name, span) in &facts.definitions {
                let owners = &defining_cells[name.as_str()];
                if owners.len() > 1 {
                    let related = owners
                        .iter()
                        .map(|&owner| Related {
                            cell_id: owner.to_owned(),
                            message: format!("Defines {name}"),
                            range: self.cache[owner].1.definitions.get(name).cloned(),
                        })
                        .collect();
                    diagnostics.push(error_diagnostic(
                        "multiple-definitions",
                        format!("Multiple cells define {name}"),
                        Some(span.clone()),
                        related,
                    ));
                }
            }
            if diagnostics.is_empty()
                && setup_id.as_ref() != Some(id)
                && let Some(hint) = module.reuse_hint(facts)
            {
                diagnostics.push(hint);
            }
            analyses.insert(
                id.clone(),
                CellAnalysis {
                    defs: facts.definitions.keys().cloned().collect(),
                    refs: refs.into_iter().cloned().collect(),
                    parents,
                    diagnostics,
                    local_name_ranges: facts.local_name_ranges.clone(),
                },
            );
        }
        // Each edge can close a distinct cycle. Find the shortest path back
        // through the edges already added in notebook order.
        edges.sort_by_key(|e| e.0);
        let mut graph = DiGraphMap::<&str, Vec<&str>>::new();
        let mut cycles = vec![];
        for (_, parent, child, names) in edges {
            graph.add_edge(parent, child, names);
            if let Some((_, mut path)) = astar(&graph, child, |n| n == parent, |_| 1, |_| 0) {
                // Start at the smallest cell ID for stable related locations.
                let start = path.iter().enumerate().min_by_key(|(_, id)| *id).unwrap().0;
                path.rotate_left(start);
                let mut from = *path.last().unwrap();
                let mut cycle = vec![];
                for to in path {
                    cycle.push((
                        to,
                        format!("Depends on {from} through {}", graph[(from, to)].join(", ")),
                    ));
                    from = to;
                }
                cycles.push(cycle);
            }
        }
        cycles.sort();
        for cycle in cycles.into_iter().rev() {
            let related = cycle
                .iter()
                .map(|(id, message)| Related {
                    cell_id: id.to_string(),
                    message: message.clone(),
                    range: None,
                })
                .collect();
            let finding = error_diagnostic(
                "cycle-dependencies",
                "This cell is in a cycle".into(),
                None,
                related,
            );
            for (id, _) in cycle {
                let diagnostics = &mut analyses.get_mut(id).unwrap().diagnostics;
                let at = diagnostics.partition_point(|d| d.kind == "multiple-definitions");
                diagnostics.insert(at, finding.clone());
            }
        }
        analyses
    }
}
