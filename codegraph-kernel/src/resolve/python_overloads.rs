//! `src/resolution/python-overloads.ts`, statement for statement:
//! `preferPythonImplementation(resolved, ref, context)` (at `resolveOne`'s seam):
//! a resolved reference whose target is a `typing.overload` stub moves to the
//! first `def` of its scope and name below it that is no stub.
//!
//! **Patterns**, by hand: `/\)/g` and `/\(/g` counted (`match(...).length`);
//! `/^@\s*((?:\w+\s*\.\s*)*)(\w+)/` (`decorator`): each iteration of the loop is
//! its whole word, blanks, a dot and blanks (a unit given back is a word unit
//! or a blank where a dot or a word is wanted), and when no word follows the
//! last iteration the engine gives that iteration back and takes its word as
//! the name (`@a.b.` names `b` via `a.`; `@a. .b` names `a`, via nothing);
//! `/\s/g` and `/\.$/` on the qualifier; `trim()`, `startsWith`. None is built
//! at run time, none reads Unicode data or the V8 version (`\s` and `trim()`
//! are JavaScript's fixed set, `\w` ASCII).
//!
//! **Its memo** (`RUNS_INSTEAD`, a def's id → the def a call runs, per
//! context object, dropped by `clearPythonOverloadMemos` from the resolver's
//! `clearCaches`) lives in `SeamMemos::python` per session and view, dropped
//! the same way. Beside it the port keeps, under the same memo and so for
//! exactly as long, one table per scope of overloads (file, name, kind and
//! qualified name): the scope sorted as the reference sorts it, whether each
//! member is a stub, and from each place the first that is not. It is made
//! from what the reference reads for any def of that scope (the nodes of the
//! file of that name, its lines, its imports), which do not change before the
//! memo is dropped, so it answers every def of the scope as the reference
//! would when asked.
//!
//! **Where the reference reads more than the text**: for each stub asked, it
//! filters the file's nodes of the name, sorts those below and tests each
//! until one is no stub: a name with N stubs costs N² (the growth table). The
//! port builds the scope's table once.
//!
//! **Quirks kept**: the memo keys by the target's id even when the target is
//! not found (`null`, kept); a `)` read going up opens a decorator's argument
//! span that its `(` closes, and a line where the count stays above zero is
//! skipped whatever it holds; a blank line and a `#` line are skipped, the
//! first other line that is no decorator ends the search, a decorator the
//! pattern cannot read is skipped; at most 24 lines are read above the `def`;
//! a bare name the file imports under another name from typing is typing's,
//! and `overload` itself is bare unless some import binds that local name;
//! `import typing as t` lets `@t.overload` count, `@t .overload` and
//! `@ t . overload` too (blanks are taken out of the qualifier).

use super::context::Context;
use super::js;
use super::node::Node;
use super::nodes_around::nodes_named;
use super::seam_gates::{branch, lines_of, memos_of, GateInput, GateOutcome, SeamMemos};
use crate::jstext::{is_space, is_word, trim};
use std::collections::HashSet;
use std::rc::Rc;

/// The modules whose `overload` marks a stub.
const TYPING: [&str; 2] = ["typing", "typing_extensions"];
/// How many lines above a `def` its decorators may reach.
const DECORATOR_REACH: i64 = 24;

/// One scope of overloads (see the module comment).
#[derive(Debug, Default)]
pub struct ScopeTable {
    /// Fewer than two defs in the scope: the reference answers `null` without reading the file.
    single: bool,
    /// The scope sorted stably by start line: (start line, id).
    sorted: Vec<(u32, String)>,
    /// For each place of `sorted`, the first place at or after it that is no stub.
    next_impl: Vec<Option<usize>>,
    lines: Option<Rc<Vec<Vec<u16>>>>,
    spellings: Spellings,
}

/// `overloadSpellings`: the bare names and the module names typing's `overload` goes by.
#[derive(Debug, Default, Clone)]
pub struct Spellings {
    pub bare: HashSet<String>,
    pub modules: HashSet<String>,
}

/// `preferPythonImplementation(resolved, ref, context)` for a `resolved` that is not
/// null and a Python reference.
pub fn prefer_python_implementation(input: &GateInput, ctx: &dyn Context) -> GateOutcome {
    let memos = memos_of(ctx);
    let hit = memos.python.borrow().runs_instead.get(&input.target_node_id).cloned();
    let runs = match hit {
        Some(runs) => {
            branch("preferPythonImplementation:memo");
            runs
        }
        None => {
            let runs = match ctx.get_node_by_id(&input.target_node_id).flatten() {
                Some(target) => implementation_of(&target, ctx, &memos),
                None => {
                    branch("preferPythonImplementation:no target");
                    None
                }
            };
            memos.python.borrow_mut().runs_instead.insert(input.target_node_id.clone(), runs.clone());
            runs
        }
    };
    match runs {
        None => GateOutcome::Keep,
        Some(id) => GateOutcome::to(&id),
    }
}

/// `implementationOf(def, context)`.
fn implementation_of(def: &Node, ctx: &dyn Context, memos: &SeamMemos) -> Option<String> {
    if def.language != "python" || (def.kind != "function" && def.kind != "method") {
        branch("preferPythonImplementation:not a Python def");
        return None;
    }
    let key = (def.file_path.clone(), def.name.clone(), def.kind.to_string(), def.qualified_name.clone());
    let cached = memos.python.borrow().scopes.get(&key).cloned();
    let table = match cached {
        Some(t) => t,
        None => {
            let t = Rc::new(scope_table(def, ctx));
            memos.python.borrow_mut().scopes.insert(key, t.clone());
            t
        }
    };
    if table.single {
        branch("preferPythonImplementation:one def of the name");
        return None;
    }
    let lines: &[Vec<u16>] = table.lines.as_deref().map_or(&[], |l| l);
    if !is_overload_stub(def.start_line, lines, &table.spellings) {
        branch("preferPythonImplementation:no stub");
        return None;
    }
    let i = table.sorted.partition_point(|(line, _)| *line <= def.start_line);
    let found = table.next_impl.get(i).copied().flatten().map(|j| table.sorted[j].1.clone());
    branch(if found.is_some() { "preferPythonImplementation:stub, implementation below" } else { "preferPythonImplementation:stub, none below" });
    found
}

/// The table of `def`'s scope: what `implementationOf` reads for any def of it.
fn scope_table(def: &Node, ctx: &dyn Context) -> ScopeTable {
    let named: Vec<Rc<Node>> = match ctx.get_nodes_in_file_named(&def.file_path, &def.name) {
        Some(list) => list.iter().cloned().collect(),
        None => nodes_named(ctx, &def.file_path, Some(&def.name)).iter().filter(|n| n.name == def.name).cloned().collect(),
    };
    let scope: Vec<Rc<Node>> = named.into_iter().filter(|n| n.kind == def.kind && n.qualified_name == def.qualified_name).collect();
    if scope.len() < 2 {
        return ScopeTable { single: true, ..Default::default() };
    }
    let spellings = overload_spellings(&def.file_path, ctx);
    let lines = lines_of(ctx, &def.file_path);
    let mut sorted: Vec<(u32, String)> = scope.iter().map(|n| (n.start_line, n.id.clone())).collect();
    // Array.prototype.sort is stable: equal start lines keep the scope's order.
    sorted.sort_by_key(|(line, _)| *line);
    let l: &[Vec<u16>] = lines.as_deref().map_or(&[], |l| l);
    let mut next_impl = vec![None; sorted.len() + 1];
    for k in (0..sorted.len()).rev() {
        next_impl[k] = if is_overload_stub(sorted[k].0, l, &spellings) { next_impl[k + 1] } else { Some(k) };
    }
    ScopeTable { single: false, sorted, next_impl, lines, spellings }
}

/// `overloadSpellings(filePath, context)`.
pub fn overload_spellings(file: &str, ctx: &dyn Context) -> Spellings {
    let imports = ctx.get_import_mappings(file, "python");
    let mut s = Spellings { bare: HashSet::new(), modules: TYPING.iter().map(|m| m.to_string()).collect() };
    for m in imports.iter() {
        if m.is_namespace && TYPING.contains(&m.source.as_str()) {
            s.modules.insert(m.local_name.clone());
        } else if !m.is_namespace && m.exported_name == "overload" && TYPING.contains(&m.source.as_str()) {
            s.bare.insert(m.local_name.clone());
        }
    }
    if !imports.iter().any(|m| m.local_name == "overload") {
        s.bare.insert("overload".into());
    }
    s
}

/// `isOverloadStub(def, lines, overload)`, for a `def` starting at `start_line`.
pub fn is_overload_stub(start_line: u32, lines: &[Vec<u16>], overload: &Spellings) -> bool {
    let start = start_line as i64;
    let mut open: i64 = 0;
    let mut i = start - 2;
    while i >= 0 && i >= start - 1 - DECORATOR_REACH {
        let line: &[u16] = lines.get(i as usize).map_or(&[], |l| l);
        let text = trim(line);
        open += text.iter().filter(|&&u| u == b')' as u16).count() as i64 - text.iter().filter(|&&u| u == b'(' as u16).count() as i64;
        i -= 1;
        if open > 0 {
            continue;
        }
        open = 0;
        if text.is_empty() || text[0] == b'#' as u16 {
            continue;
        }
        if text[0] != b'@' as u16 {
            return false;
        }
        let Some((via, name)) = decorator(text) else { continue };
        if !via.is_empty() {
            if name == "overload" && overload.modules.contains(&via) {
                return true;
            }
        } else if overload.bare.contains(&name) {
            return true;
        }
    }
    false
}

/// `/^@\s*((?:\w+\s*\.\s*)*)(\w+)/.exec(text)`, the qualifier already
/// `.replace(/\s/g, '').replace(/\.$/, '')`: `(via, name)`. Both are ASCII.
pub fn decorator(text: &[u16]) -> Option<(String, String)> {
    let n = text.len();
    if n == 0 || text[0] != b'@' as u16 {
        return None;
    }
    let ws = |mut p: usize| {
        while p < n && is_space(text[p]) {
            p += 1;
        }
        p
    };
    let word_end = |mut p: usize| {
        while p < n && is_word(text[p]) {
            p += 1;
        }
        p
    };
    let p0 = ws(1);
    let mut starts = vec![p0];
    let mut p = p0;
    while p < n && is_word(text[p]) {
        let r = ws(word_end(p));
        if r < n && text[r] == b'.' as u16 {
            p = ws(r + 1);
            starts.push(p);
        } else {
            break;
        }
    }
    for &s in starts.iter().rev() {
        if s < n && is_word(text[s]) {
            let name = String::from_utf16_lossy(&text[s..word_end(s)]);
            let mut via: Vec<u16> = text[p0..s].iter().copied().filter(|&u| !is_space(u)).collect();
            if via.last() == Some(&(b'.' as u16)) {
                via.pop();
            }
            return Some((String::from_utf16_lossy(&via), name));
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Test support
// ---------------------------------------------------------------------------

/// The readers alone (`debugResolveStep`, the forms of `strip::steps`):
/// - `pyDecorator`: a trimmed line → `[via, name]` or null;
/// - `pyStub`: `[lines, startLine, bare[], modules[]]` → `isOverloadStub`'s answer.
pub fn debug_step(name: &str, text: &str, arg: &str) -> Option<Result<String, String>> {
    use super::strip::{json_units, steps};
    if !matches!(name.trim_start_matches("json:").trim_start_matches("time:"), "pyDecorator" | "pyStub") {
        return None;
    }
    steps(name, text, arg, |name, input, _arg| {
        let run = || -> Result<String, String> {
            match name {
                "pyDecorator" => Ok(match decorator(input.units()?) {
                    None => "null".into(),
                    Some((v, n)) => format!("[{},{}]", json_units(&js::units(&v)), json_units(&js::units(&n))),
                }),
                "pyStub" => {
                    let a = input.arr()?;
                    let lines: Vec<Vec<u16>> = a[0].arr()?.iter().map(|l| l.units().map(<[u16]>::to_vec)).collect::<Result<_, _>>()?;
                    let set = |x: &super::strip::In| -> Result<HashSet<String>, String> {
                        x.arr()?.iter().map(|s| s.units().and_then(|u| String::from_utf16(u).map_err(|_| "a lone surrogate".to_string()))).collect()
                    };
                    let s = Spellings { bare: set(&a[2])?, modules: set(&a[3])? };
                    Ok(is_overload_stub(a[1].num()? as u32, &lines, &s).to_string())
                }
                _ => Err(format!("no step {name}")),
            }
        };
        Some(run())
    })
}
