//! Find the names a cell binds and the names it needs from elsewhere.
//!
//! Consider `def scale(x=factor): return x * unit`. The definition binds
//! `scale` in the cell and `x` in the function. Python reads `factor` when
//! it defines the function, but only reads `unit` when someone calls it.
//! This distinction determines whether a later cell can supply the name.

use ruff_python_ast::{
    self as ast, Expr, ExprContext, Pattern, Stmt,
    visitor::{self, Visitor},
};
use ruff_text_size::{Ranged, TextRange, TextSize};
use std::collections::BTreeSet;

/// Returns true for names like `_x` and `__` that marimo keeps private to a cell.
///
/// A longer name with two leading underscores, like `__version__`, is shared.
pub(crate) fn is_cell_local(name: &str) -> bool {
    name == "__" || name.starts_with('_') && !name.starts_with("__")
}

type Occurrence = (String, TextRange);

/// Source occurrences before the analyzer separates local and shared names.
#[derive(Default)]
pub(crate) struct CellNames {
    pub(crate) bindings: Vec<Occurrence>,
    pub(crate) reads: Vec<Occurrence>,
    /// Reads in the cell itself, including decorators and parameter defaults.
    pub(crate) eager_reads: BTreeSet<String>,
    pub(crate) is_async: bool,
    /// Used to decide whether to leave a blank line before the final return.
    pub(crate) last_definition_end: Option<TextSize>,
    pub(crate) star_import: Option<TextRange>,
    pub(crate) error: Option<(String, TextRange)>,
}

#[derive(Default, PartialEq, Eq)]
enum ScopeKind {
    #[default]
    Cell,
    Function,
    Class,
    Comprehension,
    Generator,
    TypeParams,
}

#[derive(Default)]
struct Scope {
    kind: ScopeKind,
    bound: BTreeSet<String>,
    declared_globals: BTreeSet<String>,
    reads: Vec<Occurrence>,
    nested_reads: Vec<Occurrence>,
}

impl Scope {
    fn into_free_reads(self) -> impl Iterator<Item = Occurrence> {
        // A later assignment can satisfy a closure. Reads in this scope
        // still depend on the names available at the point of use.
        self.reads
            .into_iter()
            .chain(self.nested_reads.into_iter().filter(move |(name, _)| {
                !self.bound.contains(name) || (self.kind == ScopeKind::Cell && is_cell_local(name))
            }))
    }
}

struct ScopeVisitor {
    is_setup: bool,
    in_try: bool,
    cell: CellNames,
    scopes: Vec<Scope>,
    exception_aliases: Vec<String>,
}

/// Collects bindings and reads in a cell, keeping the byte range of each use.
///
/// We keep uses of cell-local names even when we know where they are
/// bound. The editor highlights every occurrence of those names.
pub(crate) fn collect_names(body: &[Stmt], is_setup: bool) -> CellNames {
    let mut visitor = ScopeVisitor {
        is_setup,
        in_try: false,
        cell: CellNames::default(),
        scopes: vec![Scope::default()],
        exception_aliases: vec![],
    };
    visitor.visit_body(body);
    let scope = visitor.scopes.pop().unwrap();
    visitor.cell.eager_reads = scope.reads.iter().map(|(name, _)| name.clone()).collect();
    visitor.cell.reads.extend(scope.into_free_reads());
    visitor.cell
}

impl ScopeVisitor {
    fn current(&mut self) -> &mut Scope {
        self.scopes.last_mut().unwrap()
    }

    fn with_scope(&mut self, kind: ScopeKind, visit: impl FnOnce(&mut Self)) {
        self.scopes.push(Scope {
            kind,
            ..Default::default()
        });
        visit(self);
        let mut scope = self.scopes.pop().unwrap();
        // A class body and a list, set or dict comprehension run immediately.
        // Only their nested functions and generators defer reads.
        if matches!(scope.kind, ScopeKind::Class | ScopeKind::Comprehension) {
            for (name, span) in scope.reads.drain(..) {
                if self.current().kind == ScopeKind::Class {
                    // An inner scope cannot capture the class namespace.
                    self.current().reads.push((name, span));
                } else {
                    self.read(&name, span);
                }
            }
        }
        if scope.kind == ScopeKind::Class {
            self.current().nested_reads.extend(scope.nested_reads);
        } else {
            self.current().nested_reads.extend(scope.into_free_reads());
        }
    }

    fn require_async(&mut self) {
        self.cell.is_async |= self
            .scopes
            .iter()
            .all(|scope| matches!(scope.kind, ScopeKind::Cell | ScopeKind::Comprehension));
    }

    fn with_comprehension(
        &mut self,
        kind: ScopeKind,
        generators: &[ast::Comprehension],
        body: impl FnOnce(&mut Self),
    ) {
        // Even a generator expression evaluates its first iterable right
        // away, in the enclosing scope. Each later clause sees prior targets.
        let Some((first, rest)) = generators.split_first() else {
            return;
        };
        self.visit_expr(&first.iter);
        self.with_scope(kind, |visitor| {
            if generators.iter().any(|clause| clause.is_async) {
                visitor.require_async();
            }
            visitor.visit_expr(&first.target);
            for condition in &first.ifs {
                visitor.visit_expr(condition);
            }
            for clause in rest {
                visitor.visit_comprehension(clause);
            }
            body(visitor);
        });
    }

    fn with_type_params(
        &mut self,
        params: Option<&ast::TypeParams>,
        visit: impl FnOnce(&mut Self),
    ) {
        if let Some(params) = params {
            self.with_scope(ScopeKind::TypeParams, |visitor| {
                for param in &params.type_params {
                    visitor.visit_type_param(param);
                    visitor.current().bound.insert(param.name().to_string());
                }
                visit(visitor);
            });
        } else {
            visit(self);
        }
    }

    fn with_function_scope(
        &mut self,
        params: Option<&ast::Parameters>,
        visit: impl FnOnce(&mut Self),
    ) {
        // Defaults and annotations are evaluated in the enclosing scope.
        if let Some(params) = params {
            self.visit_parameters(params);
        }
        self.with_scope(ScopeKind::Function, |visitor| {
            if let Some(params) = params {
                visitor
                    .current()
                    .bound
                    .extend(params.iter().map(|p| p.name().to_string()));
            }
            visit(visitor);
        });
    }

    fn bind(&mut self, name: &str, range: TextRange, is_named_expr: bool) {
        if self.exception_aliases.iter().any(|alias| alias == name) {
            return;
        }
        let mut index = self.scopes.len() - 1;
        // PEP 572 binds a named expression outside all enclosing comprehensions.
        while is_named_expr
            && matches!(
                self.scopes[index].kind,
                ScopeKind::Comprehension | ScopeKind::Generator
            )
        {
            if self.scopes[index].bound.contains(name) {
                self.report_error(
                    format!("assignment expression cannot rebind comprehension iteration variable '{name}'"),
                    range,
                );
            }
            index -= 1;
        }
        if self.scopes[index].declared_globals.contains(name) {
            index = 0;
        }
        self.scopes[index].bound.insert(name.into());
        if index == 0 {
            self.cell.bindings.push((name.into(), range));
        }
    }

    fn read(&mut self, name: &str, range: TextRange) {
        if self.exception_aliases.iter().any(|alias| alias == name) {
            return;
        }
        if self.current().declared_globals.contains(name) {
            if is_cell_local(name) || !self.scopes[0].bound.contains(name) {
                self.cell.reads.push((name.into(), range));
            }
        } else if !self.current().bound.contains(name)
            || (self.scopes.len() == 1 && is_cell_local(name))
        {
            self.current().reads.push((name.into(), range));
        }
    }

    fn report_error(&mut self, message: impl Into<String>, range: TextRange) {
        self.cell.error.get_or_insert((message.into(), range));
    }
}

impl<'a> Visitor<'a> for ScopeVisitor {
    fn visit_stmt(&mut self, stmt: &'a Stmt) {
        if matches!(stmt, Stmt::FunctionDef(_) | Stmt::ClassDef(_)) {
            self.cell.last_definition_end = self.cell.last_definition_end.max(Some(stmt.end()));
        }
        match stmt {
            Stmt::FunctionDef(function) => {
                for decorator in &function.decorator_list {
                    self.visit_decorator(decorator);
                }
                self.bind(&function.name, function.name.range(), false);
                self.with_type_params(function.type_params.as_deref(), |visitor| {
                    if let Some(ret) = &function.returns {
                        visitor.visit_annotation(ret);
                    }
                    visitor.with_function_scope(Some(&function.parameters), |visitor| {
                        visitor.visit_body(&function.body)
                    });
                });
            }
            Stmt::ClassDef(class) => {
                for decorator in &class.decorator_list {
                    self.visit_decorator(decorator);
                }
                self.bind(&class.name, class.name.range(), false);
                self.with_type_params(class.type_params.as_deref(), |visitor| {
                    if let Some(args) = &class.arguments {
                        visitor.visit_arguments(args);
                    }
                    visitor.with_scope(ScopeKind::Class, |visitor| visitor.visit_body(&class.body));
                });
            }
            Stmt::TypeAlias(alias) => {
                self.visit_expr(&alias.name);
                self.with_type_params(alias.type_params.as_deref(), |visitor| {
                    visitor.visit_expr(&alias.value)
                });
            }
            Stmt::Global(global) => {
                for name in &global.names {
                    if self.current().bound.contains(name.as_str()) {
                        self.report_error(
                            format!("name '{name}' is assigned to before global declaration"),
                            global.range(),
                        );
                    }
                    self.current().declared_globals.insert(name.to_string());
                    if is_cell_local(name) {
                        self.cell.reads.push((name.to_string(), name.range()));
                    } else {
                        self.scopes[0]
                            .nested_reads
                            .push((name.to_string(), name.range()));
                    }
                }
            }
            Stmt::Try(_) => {
                let in_try = self.in_try;
                self.in_try = true;
                visitor::walk_stmt(self, stmt);
                self.in_try = in_try;
            }
            // Python 3.15 permits lazy imports at module scope. Only setup
            // stays at module scope when marimo wraps cells in functions.
            Stmt::Import(ast::StmtImport { is_lazy: true, .. })
            | Stmt::ImportFrom(ast::StmtImportFrom { is_lazy: true, .. }) => {
                if let Stmt::ImportFrom(import) = stmt
                    && import.level == 0
                    && import.module.as_deref() == Some("__future__")
                {
                    self.report_error("lazy from __future__ import is not allowed", stmt.range());
                } else if !self.is_setup {
                    self.report_error(
                        "`lazy import` is only allowed in the setup cell.",
                        stmt.range(),
                    );
                } else {
                    let context = match self.scopes.last().unwrap().kind {
                        ScopeKind::Function => "functions",
                        ScopeKind::Class => "classes",
                        _ if self.in_try => "try/except blocks",
                        _ => return visitor::walk_stmt(self, stmt),
                    };
                    let kind = if matches!(stmt, Stmt::Import(_)) {
                        "lazy import"
                    } else {
                        "lazy from ... import"
                    };
                    self.report_error(format!("{kind} not allowed inside {context}"), stmt.range());
                }
            }
            Stmt::Return(ret) if self.current().kind != ScopeKind::Function => {
                self.report_error("'return' outside function", ret.range());
                visitor::walk_stmt(self, stmt);
            }
            Stmt::Match(match_stmt) => {
                for pair in match_stmt.cases.windows(2) {
                    if pair[0].guard.is_none()
                        && let Pattern::MatchAs(pattern) = &pair[0].pattern
                        && pattern.pattern.is_none()
                    {
                        let capture = pattern.name.as_ref().map_or_else(
                            || "wildcard".into(),
                            |name| format!("name capture '{name}'"),
                        );
                        self.report_error(
                            format!("{capture} makes remaining patterns unreachable"),
                            pattern.range,
                        );
                    }
                }
                visitor::walk_stmt(self, stmt);
            }
            _ => {
                if self.scopes.len() == 1 {
                    self.cell.is_async |= matches!(stmt, Stmt::For(loop_stmt) if loop_stmt.is_async)
                        || matches!(stmt, Stmt::With(with_stmt) if with_stmt.is_async);
                }
                visitor::walk_stmt(self, stmt);
            }
        }
    }

    fn visit_except_handler(&mut self, handler: &'a ast::ExceptHandler) {
        let ast::ExceptHandler::ExceptHandler(handler) = handler;
        if let Some(exception_type) = &handler.type_ {
            self.visit_expr(exception_type);
        }
        // Python clears an exception alias at the end of its handler.
        if let Some(name) = &handler.name {
            self.exception_aliases.push(name.to_string());
        }
        self.visit_body(&handler.body);
        if handler.name.is_some() {
            self.exception_aliases.pop();
        }
    }

    fn visit_expr(&mut self, expr: &'a Expr) {
        match expr {
            Expr::Name(name) if name.ctx == ExprContext::Store => {
                self.bind(&name.id, name.range, false)
            }
            Expr::Name(name) => self.read(&name.id, name.range),
            Expr::Named(named) => {
                self.visit_expr(&named.value);
                if let Expr::Name(name) = &*named.target {
                    self.bind(&name.id, name.range, true);
                }
            }
            Expr::Lambda(lambda) => self
                .with_function_scope(lambda.parameters.as_deref(), |visitor| {
                    visitor.visit_expr(&lambda.body)
                }),
            Expr::ListComp(ast::ExprListComp {
                generators, elt, ..
            })
            | Expr::SetComp(ast::ExprSetComp {
                generators, elt, ..
            }) => {
                self.with_comprehension(ScopeKind::Comprehension, generators, |visitor| {
                    visitor.visit_expr(elt)
                });
            }
            Expr::DictComp(dict) => {
                self.with_comprehension(ScopeKind::Comprehension, &dict.generators, |visitor| {
                    if let Some(key) = &dict.key {
                        visitor.visit_expr(key);
                    }
                    visitor.visit_expr(&dict.value);
                });
            }
            Expr::Generator(expr) => {
                self.with_comprehension(ScopeKind::Generator, &expr.generators, |visitor| {
                    visitor.visit_expr(&expr.elt)
                });
            }
            _ => {
                if matches!(expr, Expr::Await(_)) {
                    self.require_async();
                }
                visitor::walk_expr(self, expr);
            }
        }
    }

    fn visit_alias(&mut self, alias: &'a ast::Alias) {
        let name = alias.asname.as_ref().unwrap_or(&alias.name);
        if name.as_str() == "*" {
            self.cell.star_import = Some(name.range());
        } else {
            self.bind(
                name.as_str().split('.').next().unwrap(),
                name.range(),
                false,
            );
        }
    }

    fn visit_pattern(&mut self, pattern: &'a Pattern) {
        let name = match pattern {
            Pattern::MatchAs(pattern) => pattern.name.as_ref(),
            Pattern::MatchStar(pattern) => pattern.name.as_ref(),
            Pattern::MatchMapping(pattern) => pattern.rest.as_ref(),
            _ => None,
        };
        if let Some(name) = name {
            self.bind(name, name.range(), false);
        }
        visitor::walk_pattern(self, pattern);
    }
}
