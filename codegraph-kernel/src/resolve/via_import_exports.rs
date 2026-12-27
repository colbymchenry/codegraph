//! What a module exports, as `resolveViaImport` reads it
//! (src/resolution/import-resolver.ts), statement for statement: the per-file
//! export index (`getFileExportIndex`), the default-export readers
//! (`readDefaultExport`, `statedDefaultExport`, `commonJsDefaultExport`,
//! `esmDefaultExport`, `hasEsmDefaultExport`, `isStatedDefaultExport`),
//! `exportedByName` with `extractLocalExportAliases` (alias-binding.ts), the
//! re-export chase (`findExportedSymbol`, `findExportedSymbolWalk`,
//! `exportedMember`, `REEXPORT_MAX_DEPTH`) and Python's star imports
//! (`pythonStarExports`, `pythonStarAllows`).
//!
//! Memos: `fileExportIndexes` and `exportedSymbolMemos` (per context object,
//! dropped by `clearImportResolverMemos`) are `ViaMemos::indexes` and
//! `ViaMemos::exported`; `pythonStarExportMemos` is `ViaMemos::python_star`
//! (via_import.rs says where they live and when they go). An index's lazily
//! read answers (`statedDefault`, `commonJsDefault`, `clauseAliases`) are
//! cells of the index, set once as the reference sets the fields.
//!
//! Patterns:
//! - by hand (each function's comment gives its reading): `JS_FAMILY_FILE`,
//!   `PYTHON_MODULE_FILE`, `EXPORT_DEFAULT_HEAD`, `DEFAULT_DECLARATION_RE`,
//!   `DEFAULT_ARROW_RE`, `DEFAULT_BINDING_RE`, `/^\s*(?:=>|:)/`,
//!   `/\bexport\s+default\b/`, `ESM_DEFAULT_EXPORT_RE`, Python's `__all__`
//!   statement and its string literals, and alias-binding's clause pattern
//!   (`/export\s*\{([^}]*)\}\s*(?!\s*from)[;\n]/g`, a lookahead the layer's
//!   translator refuses), `/^type\s/`, the renamed and plain specifier;
//! - through the layer (`jsre_try!`, literals, so nothing built from a
//!   project's data): `COMMONJS_DEFAULT_EXPORT` and alias-binding's member,
//!   object and entry patterns.
//!
//! Quirks kept: a default read from 2,048 units after `export default` (so
//! `DEFAULT_BINDING_RE`'s `$` holds at that cut); `function$x` names `$x` (`$`
//! is no `\w`, so `\b` holds after `function`); `export default class extends
//! B` is anonymous, `class extendsFoo` names `extendsFoo`; `async(x) => …` is
//! no arrow and names nothing; the clause pattern has no `\b` before `export`
//! (`reexport { a }` is a clause); a memo key writes a null member and an
//! empty one alike; the `__all__` reader takes its opening at the match's
//! last unit, whatever that is.

use super::ambient_modules::Want;
use super::context::Member;
use super::node::Node;
use super::strip::{strip_comments_for_regex, template_literal_text_at};
use super::synth_utils::{make_line_at, SourceText};
use super::via_import::{Cx, X};
use crate::jsre::JsText;
use crate::jstext::{is_line_terminator, is_space, is_word, starts_with_ascii, trim};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

/// `REEXPORT_MAX_DEPTH`.
pub const REEXPORT_MAX_DEPTH: usize = 8;

const DEFAULT_BINDING_KINDS: [&str; 5] = ["function", "class", "component", "constant", "variable"];
const DEFAULT_DECLARATION_KINDS: [&str; 3] = ["function", "class", "component"];
const PYTHON_MODULE_LEVEL_KINDS: [&str; 4] = ["function", "class", "variable", "constant"];

/// `JS_FAMILY_FILE.test(f)`: `/\.(?:[cm]?[jt]sx?)$/`.
pub fn is_js_family_file(f: &str) -> bool {
    let b = f.as_bytes();
    let mut e = b.len();
    if e > 0 && b[e - 1] == b'x' {
        e -= 1;
    }
    if e < 3 || b[e - 1] != b's' || !matches!(b[e - 2], b'j' | b't') {
        return false;
    }
    let mut d = e - 2;
    if d >= 1 && matches!(b[d - 1], b'c' | b'm') && d >= 2 && b[d - 2] == b'.' {
        return true;
    }
    d -= 1;
    b[d] == b'.'
}

/// `PYTHON_MODULE_FILE.test(f)`: `/\.py$/`.
pub fn is_python_module_file(f: &str) -> bool {
    f.ends_with(".py")
}

fn is_python_module_level_def(n: &Node) -> bool {
    PYTHON_MODULE_LEVEL_KINDS.contains(&n.kind) && !n.qualified_name.contains("::")
}

/// What a file's own `export default` statement exports.
#[derive(Clone, Debug)]
pub enum StatedDefault {
    Node(Rc<Node>),
    Anonymous,
    Unstated,
}

/// What `module.exports =` says: the module it forwards, or the name it binds.
#[derive(Clone, Debug)]
pub struct CommonJs {
    pub source: Option<String>,
    pub name: Option<String>,
}

/// `FileExportIndex`.
pub struct FileExportIndex {
    pub by_name: HashMap<String, Rc<Node>>,
    pub default_component: Option<Rc<Node>>,
    pub default_fn_class: Option<Rc<Node>>,
    pub stated_default: RefCell<Option<StatedDefault>>,
    pub common_js_default: RefCell<Option<Option<CommonJs>>>,
    pub clause_aliases: RefCell<Option<HashMap<String, Rc<Node>>>>,
    pub members: HashMap<String, Rc<Node>>,
}

fn st(u: &[u16]) -> X<String> {
    String::from_utf16(u).map_err(|_| "a name with a lone surrogate".to_string())
}

fn ident_start(c: u16) -> bool {
    crate::jstext::is_ascii_letter(c) || c == b'_' as u16 || c == b'$' as u16
}

fn ident_part(c: u16) -> bool {
    is_word(c) || c == b'$' as u16
}

/// The end of `[A-Za-z_$][\w$]*` at `i`, if one starts there.
fn ident_end(t: &[u16], i: usize) -> Option<usize> {
    if i < t.len() && ident_start(t[i]) {
        let mut j = i + 1;
        while j < t.len() && ident_part(t[j]) {
            j += 1;
        }
        Some(j)
    } else {
        None
    }
}

fn skip_ws(t: &[u16], mut i: usize) -> usize {
    while i < t.len() && is_space(t[i]) {
        i += 1;
    }
    i
}

fn skip_blank(t: &[u16], mut i: usize) -> usize {
    while i < t.len() && (t[i] == b' ' as u16 || t[i] == b'\t' as u16) {
        i += 1;
    }
    i
}

/// `\b` after an ASCII word that ends at `i`: the next unit is no `\w`.
fn word_ends(t: &[u16], i: usize) -> bool {
    i >= t.len() || !is_word(t[i])
}

/// `readDefaultExport`'s answer.
pub enum DefaultValue {
    Named { name: String, name_at: usize, declared: bool, object: bool },
    Anonymous,
}

/// `DEFAULT_DECLARATION_RE.exec(rest)`: `Some(None)` for a declaration with no
/// name (anonymous), `Some(Some((name start, name end)))` for one with a name.
/// `^` without `m`: at 0 only. Each optional part is greedy and every run is
/// followed by a unit it cannot hold, so the first reading that succeeds is
/// the one below.
fn default_declaration(rest: &[u16]) -> Option<Option<(usize, usize)>> {
    // Alternative 1: (?:async\s+)?function\b\s*(?:\*\s*)?([A-Za-z_$][\w$]*)?
    let after_async = |t: &[u16]| -> Option<usize> {
        if starts_with_ascii(t, 0, b"async") {
            let j = skip_ws(t, 5);
            if j > 5 && starts_with_ascii(t, j, b"function") {
                return Some(j);
            }
        }
        None
    };
    let fstart = after_async(rest).or_else(|| starts_with_ascii(rest, 0, b"function").then_some(0));
    if let Some(f) = fstart {
        let e = f + 8;
        if word_ends(rest, e) {
            let mut i = skip_ws(rest, e);
            if rest.get(i) == Some(&(b'*' as u16)) {
                i = skip_ws(rest, i + 1);
            }
            return Some(ident_end(rest, i).map(|end| (i, end)));
        }
    }
    // Alternative 2: (?:abstract\s+)?class\b(?:\s+(?!extends\b|implements\b)([A-Za-z_$][\w$]*))?
    let cstart = {
        let mut c = None;
        if starts_with_ascii(rest, 0, b"abstract") {
            let j = skip_ws(rest, 8);
            if j > 8 && starts_with_ascii(rest, j, b"class") {
                c = Some(j);
            }
        }
        c.or_else(|| starts_with_ascii(rest, 0, b"class").then_some(0))
    };
    let c = cstart?;
    let e = c + 5;
    if !word_ends(rest, e) {
        return None;
    }
    let i = skip_ws(rest, e);
    if i > e {
        let blocked = (starts_with_ascii(rest, i, b"extends") && word_ends(rest, i + 7)) || (starts_with_ascii(rest, i, b"implements") && word_ends(rest, i + 10));
        if !blocked {
            if let Some(end) = ident_end(rest, i) {
                return Some(Some((i, end)));
            }
        }
    }
    Some(None)
}

/// `DEFAULT_ARROW_RE.exec(rest)`: the match's end, and whether it ends with `(`.
fn default_arrow(rest: &[u16]) -> Option<(usize, bool)> {
    // `[A-Za-z_$][\w$]*\s*=>` or `\(` at `i`.
    let tail = |i: usize| -> Option<(usize, bool)> {
        if let Some(e) = ident_end(rest, i) {
            let j = skip_ws(rest, e);
            if starts_with_ascii(rest, j, b"=>") {
                return Some((j + 2, false));
            }
            return None;
        }
        (rest.get(i) == Some(&(b'(' as u16))).then_some((i + 1, true))
    };
    if starts_with_ascii(rest, 0, b"async") {
        let j = skip_ws(rest, 5);
        if j > 5 {
            if let Some(m) = tail(j) {
                return Some(m);
            }
        }
    }
    tail(0)
}

/// `DEFAULT_BINDING_RE.exec(rest)?.[1]`: `^([A-Za-z_$][\w$]*)\s*;?[ \t]*(?:\r?\n|$)`
/// (`$` the end of `rest`, no `m`). `\s*` may give back units: the match holds
/// when, for some cut of the white space after the name, an optional `;`,
/// blanks and tabs, then a line feed (after an optional `\r`) or the end follow.
fn default_binding(rest: &[u16]) -> Option<(usize, usize)> {
    let e = ident_end(rest, 0)?;
    let at_end = |t: &[u16], k: usize| k >= t.len() || t[k] == b'\n' as u16 || (t[k] == b'\r' as u16 && t.get(k + 1) == Some(&(b'\n' as u16)));
    trailing_line_end(rest, e, at_end).map(|_| (0, e))
}

/// `readDefaultExport(code, at)`; `None` for the reference's `null`.
pub fn read_default_export(code: &[u16], at: usize) -> X<Option<DefaultValue>> {
    let end = (at + 2048).min(code.len());
    let rest: &[u16] = if at <= code.len() { &code[at..end] } else { &[] };
    if rest.first() == Some(&(b'{' as u16)) {
        return Ok(Some(DefaultValue::Named { name: "default".into(), name_at: at, declared: true, object: true }));
    }
    if let Some(decl) = default_declaration(rest) {
        return Ok(Some(match decl {
            Some((a, b)) => DefaultValue::Named { name: st(&rest[a..b])?, name_at: at + a, declared: true, object: false },
            None => DefaultValue::Anonymous,
        }));
    }
    if let Some((m_end, paren)) = default_arrow(rest) {
        if !paren {
            return Ok(Some(DefaultValue::Anonymous));
        }
        let mut depth: i64 = 0;
        let mut i = m_end - 1;
        while i < rest.len() {
            if rest[i] == b'(' as u16 {
                depth += 1;
            } else if rest[i] == b')' as u16 {
                depth -= 1;
                if depth == 0 {
                    // /^\s*(?:=>|:)/.test(rest.slice(i + 1))
                    let j = skip_ws(rest, i + 1);
                    let arrow = starts_with_ascii(rest, j, b"=>") || rest.get(j) == Some(&(b':' as u16));
                    return Ok(if arrow { Some(DefaultValue::Anonymous) } else { None });
                }
            }
            i += 1;
        }
        return Ok(None);
    }
    Ok(match default_binding(rest) {
        Some((a, b)) => Some(DefaultValue::Named { name: st(&rest[a..b])?, name_at: at, declared: false, object: false }),
        None => None,
    })
}

/// A line start under `m`: the text's start or after a line terminator.
fn line_start(t: &[u16], p: usize) -> bool {
    p == 0 || is_line_terminator(t[p - 1])
}

/// `EXPORT_DEFAULT_HEAD` (`/^[ \t]*export\s+default\s+/gm`) at line start `p`: the match's end.
///
/// In time proportional to what it reads: the line's blanks and two runs of
/// white space, each to its first other unit. The heads' loop
/// (`stated_default_export`) tries it at each line start at or after the last
/// head's end; a run that crosses lines holds only white space, where a later
/// try fails at once. After each head `read_default_export` reads at most
/// 2,048 units (each of its runs once, the binding's cuts in one pass), and a
/// head is at least 15 units long, so the heads cost at most a fixed multiple
/// of the text (the reference reads the same window, but tries the binding's
/// cuts one by one: the square of the window, per head).
fn export_default_head_at(t: &[u16], p: usize) -> Option<usize> {
    let i = skip_blank(t, p);
    if !starts_with_ascii(t, i, b"export") {
        return None;
    }
    let j = skip_ws(t, i + 6);
    if j == i + 6 || !starts_with_ascii(t, j, b"default") {
        return None;
    }
    let k = skip_ws(t, j + 7);
    (k > j + 7).then_some(k)
}

/// `/\bexport\s+default\b/.test(source)`.
///
/// In time proportional to the text: `index_of` moves forward only, and the
/// white space after each `export` is read by that occurrence alone.
pub fn says_export_default(t: &[u16]) -> bool {
    let w: Vec<u16> = "export".encode_utf16().collect();
    let mut from = 0;
    while let Some(k) = crate::jsstring::index_of(t, &w, from as f64) {
        if k == 0 || !is_word(t[k - 1]) {
            let j = skip_ws(t, k + 6);
            if j > k + 6 && starts_with_ascii(t, j, b"default") && word_ends(t, j + 7) {
                return true;
            }
        }
        from = k + 1;
    }
    false
}

/// `ESM_DEFAULT_EXPORT_RE.test(source)`: `/^[ \t]*export\s+default\b/m`.
///
/// In time proportional to the text: each line start reads its blanks and,
/// after `export`, one run of white space (a run that crosses lines holds only
/// white space, where a later line start fails at once).
pub fn esm_default_export_re(t: &[u16]) -> bool {
    for p in 0..t.len() {
        if !line_start(t, p) {
            continue;
        }
        let i = skip_blank(t, p);
        if !starts_with_ascii(t, i, b"export") {
            continue;
        }
        let j = skip_ws(t, i + 6);
        if j > i + 6 && starts_with_ascii(t, j, b"default") && word_ends(t, j + 7) {
            return true;
        }
    }
    false
}

/// `getFileExportIndex(filePath, context)`.
pub fn get_file_export_index(cx: &Cx, file_path: &str) -> Rc<FileExportIndex> {
    if let Some(hit) = cx.via.indexes.borrow().get(file_path) {
        return hit.clone();
    }
    let exported: Vec<Rc<Node>> = if is_python_module_file(file_path) {
        cx.ctx.get_nodes_in_file(file_path).iter().filter(|n| n.is_exported == Some(true) || is_python_module_level_def(n)).cloned().collect()
    } else {
        match cx.ctx.get_exported_nodes_in_file(file_path) {
            Some(list) => list.to_vec(),
            None => cx.ctx.get_nodes_in_file(file_path).iter().filter(|n| n.is_exported == Some(true)).cloned().collect(),
        }
    };
    let js_family = is_js_family_file(file_path);
    let mut idx = FileExportIndex {
        by_name: HashMap::new(),
        default_component: None,
        default_fn_class: None,
        stated_default: RefCell::new(None),
        common_js_default: RefCell::new(None),
        clause_aliases: RefCell::new(None),
        members: HashMap::new(),
    };
    for n in exported {
        if js_family && n.qualified_name != n.name {
            idx.members.entry(n.name.clone()).or_insert(n);
            continue;
        }
        idx.by_name.entry(n.name.clone()).or_insert_with(|| n.clone());
        if idx.default_component.is_none() && n.kind == "component" {
            idx.default_component = Some(n.clone());
        }
        if idx.default_fn_class.is_none() && (n.kind == "function" || n.kind == "class") {
            idx.default_fn_class = Some(n.clone());
        }
    }
    let idx = Rc::new(idx);
    cx.via.indexes.borrow_mut().insert(file_path.to_string(), idx.clone());
    idx
}

/// `moduleBindingsFirst(filePath, nodes)`.
pub fn module_bindings_first(file_path: &str, nodes: Vec<Rc<Node>>) -> Vec<Rc<Node>> {
    if !is_js_family_file(file_path) {
        return nodes;
    }
    let own: Vec<Rc<Node>> = nodes.iter().filter(|n| n.qualified_name == n.name).cloned().collect();
    if own.len() == nodes.len() {
        return nodes;
    }
    let mut out = own;
    out.extend(nodes.into_iter().filter(|n| n.qualified_name != n.name));
    out
}

/// `nodesInFileNamed(filePath, name, context)`.
pub fn nodes_in_file_named(cx: &Cx, file_path: &str, name: &str) -> Vec<Rc<Node>> {
    match cx.ctx.get_nodes_in_file_named(file_path, name) {
        Some(list) => list.to_vec(),
        None => super::nodes_around::nodes_named(cx.ctx, file_path, Some(name)).iter().filter(|n| n.name == name).cloned().collect(),
    }
}

fn by_position(mut v: Vec<Rc<Node>>) -> Vec<Rc<Node>> {
    v.sort_by(|a, b| a.start_line.cmp(&b.start_line).then(a.start_column.cmp(&b.start_column)));
    v
}

/// `statedDefaultExport(filePath, idx, context)`.
pub fn stated_default_export(cx: &Cx, file_path: &str, idx: &FileExportIndex) -> X<StatedDefault> {
    if let Some(s) = idx.stated_default.borrow().as_ref() {
        return Ok(s.clone());
    }
    let mut stated: Option<StatedDefault> = None;
    let source = if is_js_family_file(file_path) { cx.ctx.read_file(file_path) } else { None };
    if let Some(source) = source.filter(|s| !s.is_empty() && says_export_default(s)) {
        each_default_head(&source, &mut |index, value, line_at| {
            let value = match value {
                Some(DefaultValue::Anonymous) => {
                    if stated.is_none() {
                        stated = Some(StatedDefault::Anonymous);
                    }
                    return Ok(false);
                }
                v => v,
            };
            if stated.is_none() {
                stated = Some(StatedDefault::Unstated);
            }
            let Some(DefaultValue::Named { name, name_at, declared, object }) = value else { return Ok(false) };
            let named = nodes_in_file_named(cx, file_path, &name);
            let from = line_at.at(index as f64);
            let to = line_at.at(name_at as f64);
            let node = if object {
                named.iter().find(|n| n.kind == "constant" && n.start_line as f64 == from).cloned()
            } else if declared {
                named.iter().find(|n| DEFAULT_DECLARATION_KINDS.contains(&n.kind) && n.start_line as f64 >= from && n.start_line as f64 <= to).cloned()
            } else {
                module_bindings_first(file_path, by_position(named.iter().filter(|n| DEFAULT_BINDING_KINDS.contains(&n.kind)).cloned().collect()))
                    .into_iter()
                    .next()
            };
            Ok(match node {
                Some(node) => {
                    stated = Some(StatedDefault::Node(node));
                    true
                }
                None => false,
            })
        })?;
    }
    let s = stated.unwrap_or(StatedDefault::Unstated);
    *idx.stated_default.borrow_mut() = Some(s.clone());
    Ok(s)
}

/// The heads of `statedDefaultExport`'s loop, in order, lazily: for each
/// `EXPORT_DEFAULT_HEAD` match on the text with comments blanked that no
/// template's text holds, its index and `readDefaultExport` at its end;
/// `visit` answers whether to stop (the reference's `break`).
pub fn each_default_head(source: &[u16], visit: &mut dyn FnMut(usize, Option<DefaultValue>, &super::synth_utils::LineAt) -> X<bool>) -> X<()> {
    let code = strip_comments_for_regex(source, "typescript");
    let code_text: super::context::Text = Rc::new(SourceText::new(code));
    let line_at = make_line_at(&code_text, 1.0);
    let in_template_text = template_literal_text_at(source);
    let code: &[u16] = &code_text;
    let mut last = 0usize;
    let mut p = 0usize;
    while p < code.len() {
        if p < last || !line_start(code, p) {
            p += 1;
            continue;
        }
        let Some(end) = export_default_head_at(code, p) else {
            p += 1;
            continue;
        };
        last = end;
        let index = p;
        p = end;
        if in_template_text.as_ref().is_some_and(|t| t.at(index as f64)) {
            continue;
        }
        if visit(index, read_default_export(code, end)?, &line_at)? {
            break;
        }
    }
    Ok(())
}

/// `commonJsDefaultExport(filePath, context)`.
pub fn common_js_default_export(cx: &Cx, file_path: &str) -> X<Option<CommonJs>> {
    if !is_js_family_file(file_path) {
        return Ok(None);
    }
    if cx.ctx.has(Member::FileContains) && cx.ctx.file_contains(file_path, "module.exports") == Some(false) {
        return Ok(None);
    }
    let idx = get_file_export_index(cx, file_path);
    if let Some(c) = idx.common_js_default.borrow().as_ref() {
        return Ok(c.clone());
    }
    let source = cx.ctx.read_file(file_path);
    let found = match source {
        Some(s) if !s.is_empty() && crate::jsstring::includes(&s, &"module.exports".encode_utf16().collect::<Vec<u16>>(), 0.0) => {
            // COMMONJS_DEFAULT_EXPORT, by hand (`common_js_export`)
            common_js_answer(&s)?
        }
        _ => None,
    };
    *idx.common_js_default.borrow_mut() = Some(found.clone());
    Ok(found)
}

/// `!m ? null : m[1] ? { source: m[1] } : { name: m[2] ?? m[3] ?? m[4] }` of `COMMONJS_DEFAULT_EXPORT.exec(s)`.
pub fn common_js_answer(s: &[u16]) -> X<Option<CommonJs>> {
    Ok(match common_js_export(s) {
        None => None,
        // Group 1 is never empty (`[^'"]+`).
        Some((Some((a, b)), _)) => Some(CommonJs { source: Some(st(&s[a..b])?), name: None }),
        Some((None, name)) => Some(CommonJs { source: None, name: name.map(|(a, b)| st(&s[a..b])).transpose()? }),
    })
}

/// `esmDefaultExport(filePath, idx, context)`.
pub fn esm_default_export(cx: &Cx, file_path: &str, idx: &FileExportIndex) -> X<Option<Rc<Node>>> {
    Ok(match stated_default_export(cx, file_path, idx)? {
        StatedDefault::Anonymous => None,
        StatedDefault::Node(n) => Some(n),
        StatedDefault::Unstated => idx.default_component.clone().or_else(|| idx.default_fn_class.clone()),
    })
}

/// `hasEsmDefaultExport(filePath, idx, context)`.
fn has_esm_default_export(cx: &Cx, file_path: &str, idx: &FileExportIndex) -> bool {
    if idx.default_component.is_some() {
        return true;
    }
    if !is_js_family_file(file_path) {
        return false;
    }
    match cx.ctx.read_file(file_path) {
        Some(s) => !s.is_empty() && crate::jsstring::includes(&s, &"default".encode_utf16().collect::<Vec<u16>>(), 0.0) && esm_default_export_re(&s),
        None => false,
    }
}

/// `isStatedDefaultExport(node, context)`.
pub fn is_stated_default_export(cx: &Cx, node: &Node) -> X<bool> {
    if !is_js_family_file(&node.file_path) {
        return Ok(node.kind == "component");
    }
    if super::ambient_modules::is_declaration_file(&node.file_path) {
        return Ok(true);
    }
    let idx = get_file_export_index(cx, &node.file_path);
    Ok(match stated_default_export(cx, &node.file_path, &idx)? {
        StatedDefault::Node(n) => n.id == node.id,
        _ => common_js_default_export(cx, &node.file_path)?.and_then(|c| c.name).as_deref() == Some(node.name.as_str()),
    })
}

/// `extractLocalExportAliases(content)` (alias-binding.ts): (exportedName, localName) pairs, in order.
pub fn extract_local_export_aliases(content: &[u16]) -> X<Vec<(String, String)>> {
    let mut out: Vec<(String, String)> = Vec::new();
    // /export\s*\{([^}]*)\}\s*(?!\s*from)[;\n]/g, by hand: from each `export`
    // (no `\b`), white space, `{`, the list to the first `}`; then the white
    // space after it. `[;\n]` takes a `;` right after that run (the lookahead
    // holds before a `;`), else a `\n` inside the run, the last one, unless the
    // run ends at `from` (the lookahead then fails at every `\n` of the run).
    //
    // In time proportional to the text: `index_of` moves forward only; the
    // white space after each `export` is read by that occurrence alone (the
    // next occurrence starts after it); the first `}` at or after a list's
    // start, and the answer that there is none, are kept for every later list
    // start up to that `}` (list starts only grow), so the text between is read
    // once; what follows a `}` (its white space and the `[;\n]` cut) is read
    // once per `}`, kept by the `}`; a list is split only when its clause
    // matches, and a match moves the search past its end.
    let export: Vec<u16> = "export".encode_utf16().collect();
    let mut last = 0usize;
    // The first `}` at or after `looked_from` (`None`: none in the rest of the text).
    let mut next_brace: Option<usize> = None;
    let mut looked_from: Option<usize> = None;
    // The `}` whose tail was read last, and its answer (the match's end, if any).
    let mut tail_of: Option<(usize, Option<usize>)> = None;
    let mut from = 0usize;
    while let Some(k) = crate::jsstring::index_of(content, &export, from as f64) {
        from = k + 1;
        if k < last {
            continue;
        }
        let b = skip_ws(content, k + 6);
        if content.get(b) != Some(&(b'{' as u16)) {
            continue;
        }
        let list_start = b + 1;
        // `[^}]*\}`: the first `}` after the `{`.
        let kept = match (looked_from, next_brace) {
            (Some(l), Some(c)) if l <= list_start && c >= list_start => true,
            (Some(l), None) if l <= list_start => true,
            _ => false,
        };
        if !kept {
            looked_from = Some(list_start);
            next_brace = content[list_start..].iter().position(|&c| c == b'}' as u16).map(|p| p + list_start);
        }
        let Some(close) = next_brace else { continue };
        let end = match tail_of {
            Some((c, end)) if c == close => end,
            _ => {
                let w = skip_ws(content, close + 1);
                let end = if content.get(w) == Some(&(b';' as u16)) {
                    Some(w + 1)
                } else if starts_with_ascii(content, w, b"from") {
                    None
                } else {
                    content[close + 1..w].iter().rposition(|&c| c == b'\n' as u16).map(|p| close + 1 + p + 1)
                };
                tail_of = Some((close, end));
                end
            }
        };
        let Some(end) = end else { continue };
        last = end;
        from = end;
        for raw in content[list_start..close].split(|&c| c == b',' as u16) {
            let spec = trim(raw);
            if spec.is_empty() {
                continue;
            }
            // /^type\s/
            if starts_with_ascii(spec, 0, b"type") && spec.get(4).is_some_and(|&c| is_space(c)) {
                continue;
            }
            // /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/
            if let Some(e1) = ident_end(spec, 0) {
                let a = skip_ws(spec, e1);
                if a > e1 && starts_with_ascii(spec, a, b"as") {
                    let b2 = skip_ws(spec, a + 2);
                    if b2 > a + 2 && ident_end(spec, b2) == Some(spec.len()) {
                        out.push((st(&spec[b2..])?, st(&spec[..e1])?));
                        continue;
                    }
                }
                if e1 == spec.len() {
                    let s = st(spec)?;
                    out.push((s.clone(), s));
                }
            }
        }
    }
    // CommonJS: `exports.setCharset = function setCharset(…)`, `module.exports.x = impl`, a named class expression.
    for (exported, local, _) in member_exports(content) {
        out.push((st(&content[exported.0..exported.1])?, st(&content[local.0..local.1])?));
    }
    // `module.exports = { parse, format: formatDate }`.
    // /^\s*([A-Za-z_$][\w$]*)\s*(?::\s*([A-Za-z_$][\w$]*)\s*)?$/ on each entry, through the layer: no
    // `m` and no `u`, so the translated tier reads every text, in time proportional to the entry.
    let entry_re = crate::jsre_try!(r#"^\s*([A-Za-z_$][\w$]*)\s*(?::\s*([A-Za-z_$][\w$]*)\s*)?$"#, "").ok_or("alias-binding's entry pattern has no exact tier here")?;
    for (a, b) in object_exports(content) {
        for raw in content[a..b].split(|&c| c == b',' as u16) {
            let rt = JsText::from_units(raw);
            let mut l0 = 0;
            if let Some(e) = entry_re.exec(&rt, &mut l0) {
                let g = |i: usize| e.get(i).map(|(x, y)| &raw[x..y]);
                let exported = st(g(1).unwrap())?;
                let local = match g(2) {
                    Some(l) => st(l)?,
                    None => exported.clone(),
                };
                out.push((exported, local));
            }
        }
    }
    Ok(out)
}

/// `$` under `m` at `i`: the text's end or a line terminator.
fn line_end(t: &[u16], i: usize) -> bool {
    i >= t.len() || is_line_terminator(t[i])
}

/// `\s*;?[ \t]*<end>` from `e`, where `\s*` may give back units: of every cut
/// of the white-space run from `e`, the longest that an optional `;` (tried
/// first), blanks and tabs, and then `at_end` can follow; the match's end.
///
/// In time proportional to the run: a cut inside the run has white space at
/// it, so no `;`, and the blanks from it end where the stretch of blanks
/// through it ends, which one pass from the run's end carries down.
fn trailing_line_end(t: &[u16], e: usize, at_end: impl Fn(&[u16], usize) -> bool) -> Option<usize> {
    let w = skip_ws(t, e);
    // The cut at `w`: no white space there.
    let ends = |c: usize| -> Option<usize> {
        let b = skip_blank(t, c);
        at_end(t, b).then_some(b)
    };
    let at_w = if t.get(w) == Some(&(b';' as u16)) { ends(w + 1).or_else(|| ends(w)) } else { ends(w) };
    if at_w.is_some() {
        return at_w;
    }
    // `blanks_to`: where the blanks from the current cut end.
    let mut blanks_to = w;
    for k in (e..w).rev() {
        if t[k] != b' ' as u16 && t[k] != b'\t' as u16 {
            blanks_to = k;
        }
        if at_end(t, blanks_to) {
            return Some(blanks_to);
        }
    }
    None
}

/// alias-binding's member pattern, by hand (the translator refuses its
/// lookahead, and the backup tier has no step budget for a whole file):
/// `/^[ \t]*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=\s*(?:(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(|class\s+(?!extends\b)([A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*)\s*;?[ \t]*$)/gm`,
/// every match in order (`exec` with `lastIndex`): the spans of group 1 and of
/// the name (group 2, 3 or 4).
///
/// How it reads: from each line start at or after the last match's end, the
/// blanks, `module.` taken when `module.exports.` follows (else `exports.` alone),
/// the name and the white space around `=` are greedy runs each followed by a
/// unit they cannot hold, so only their whole run can match. Of the three
/// alternatives, tried in order: the function (`async` and its white space
/// taken when `function` follows them; no `\b` after `function`, so
/// `functionfoo(` names `foo`; the name then white space then `(`); the class
/// (`\s+` whole, then the name unless `extends` stands there as a word); the
/// binding, whose `\s*` may give back units (it crosses lines): of every cut
/// of that run, the longest that `;`, blanks and tabs and then `$` can follow
/// ends the match (`;` tried before none).
///
/// In time proportional to the text: an attempt reads its line's blanks, the
/// names and the runs it names, each to the first unit it cannot hold; a run
/// of white space that crosses lines holds only white space, where every later
/// attempt fails at its first unit; the binding's cuts are tried in one pass
/// from the run's end (`trailing_line_end`, not once per cut, which is the
/// square of the run and what the reference's backtracking does).
fn member_exports(t: &[u16]) -> Vec<((usize, usize), (usize, usize), usize)> {
    let mut out = Vec::new();
    let mut last = 0usize;
    let mut p = 0usize;
    while p <= t.len() {
        if p < last || !line_start(t, p) || p == t.len() {
            p += 1;
            continue;
        }
        let i = skip_blank(t, p);
        let after_prefix = if starts_with_ascii(t, i, b"module.exports.") {
            Some(i + 15)
        } else if starts_with_ascii(t, i, b"exports.") {
            Some(i + 8)
        } else {
            None
        };
        let found = after_prefix.and_then(|g1| {
            let e1 = ident_end(t, g1)?;
            let eq = skip_ws(t, e1);
            if t.get(eq) != Some(&(b'=' as u16)) {
                return None;
            }
            let q = skip_ws(t, eq + 1);
            // Alternative 1: the function.
            let alt1 = (|| {
                let mut f = None;
                if starts_with_ascii(t, q, b"async") {
                    let j = skip_ws(t, q + 5);
                    if j > q + 5 && starts_with_ascii(t, j, b"function") {
                        f = Some(j);
                    }
                }
                let f = f.or_else(|| starts_with_ascii(t, q, b"function").then_some(q))?;
                let mut j = skip_ws(t, f + 8);
                if t.get(j) == Some(&(b'*' as u16)) {
                    j += 1;
                }
                j = skip_ws(t, j);
                let e = ident_end(t, j)?;
                let k = skip_ws(t, e);
                (t.get(k) == Some(&(b'(' as u16))).then_some(((j, e), k + 1))
            })();
            if let Some((name, end)) = alt1 {
                return Some(((g1, e1), name, end));
            }
            // Alternative 2: the class.
            if starts_with_ascii(t, q, b"class") {
                let j = skip_ws(t, q + 5);
                if j > q + 5 && !(starts_with_ascii(t, j, b"extends") && word_ends(t, j + 7)) {
                    if let Some(e) = ident_end(t, j) {
                        return Some(((g1, e1), (j, e), e));
                    }
                }
            }
            // Alternative 3: a binding alone on its line.
            let e = ident_end(t, q)?;
            let end = trailing_line_end(t, e, line_end)?;
            Some(((g1, e1), (q, e), end))
        });
        match found {
            Some((g1, name, end)) => {
                out.push((g1, name, end));
                last = end;
                p = end;
            }
            None => p += 1,
        }
    }
    out
}

/// `module.exports` (or `exports`) then white space and `=` and white space at
/// `i`: the end of that run, if it is there. `\s*` before `=` and after it are
/// greedy runs followed by a unit they cannot hold (`=`, and whatever follows,
/// which every caller then reads as no white space), so only their whole run matches.
fn assigned_at(t: &[u16], i: usize, word: &[u8]) -> Option<usize> {
    if !starts_with_ascii(t, i, word) {
        return None;
    }
    let eq = skip_ws(t, i + word.len());
    (t.get(eq) == Some(&(b'=' as u16))).then(|| skip_ws(t, eq + 1))
}

/// alias-binding's object pattern, by hand: `/^[ \t]*module\.exports\s*=\s*\{([^{}]*)\}/gm`,
/// every match in order (`exec` with `lastIndex`): the span of group 1.
///
/// How it reads: from each line start at or after the last match's end, the
/// blanks, `module.exports`, the white space around `=`, `{`, then `[^{}]*`
/// to the first brace, which must be `}`. Every run is greedy and followed by
/// a unit it cannot hold, so the first reading is the only one.
///
/// In time proportional to the text: an attempt reads its line's blanks, the
/// white space after `module.exports` and after `=` (a run that crosses lines
/// holds only white space, where every later attempt fails at once), and the
/// body to the next brace, which no other attempt reads (an attempt that
/// reaches a body starts at a `{` of its own, where the body before it ends).
fn object_exports(t: &[u16]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut last = 0usize;
    let mut p = 0usize;
    while p < t.len() {
        if p < last || !line_start(t, p) {
            p += 1;
            continue;
        }
        let found = (|| {
            let q = assigned_at(t, skip_blank(t, p), b"module.exports")?;
            if t.get(q) != Some(&(b'{' as u16)) {
                return None;
            }
            let body = q + 1;
            let brace = t[body..].iter().position(|&c| c == b'{' as u16 || c == b'}' as u16)? + body;
            (t[brace] == b'}' as u16).then_some((body, brace))
        })();
        match found {
            Some((a, b)) => {
                out.push((a, b));
                last = b + 1;
                p = b + 1;
            }
            None => p += 1,
        }
    }
    out
}

/// `COMMONJS_DEFAULT_EXPORT.exec(source)`, by hand:
/// `/^[ \t]*(?:exports\s*=\s*)?module\.exports\s*=\s*(?:exports\s*=\s*)?(?:require\(\s*['"]([^'"]+)['"]\s*\)\s*;?[ \t]*$|(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(|class\s+([A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*)\s*;?[ \t]*$)/m`,
/// the first match: group 1 (the module), else the name (group 2, 3 or 4).
///
/// How it reads, at each line start in order: the blanks; `exports = ` taken
/// when it is there (`module.exports` must then follow; untaken, the text
/// would start `exports` where `module` is wanted); `module.exports = `; then
/// the four alternatives in order, first after a second `exports = ` when it
/// is there, and, if none holds there, at the second `exports` itself (the
/// optional group given back, where only the binding can read `exports`).
/// The alternatives: `require(`, white space, a quote, the run of units that
/// are no quote (crossing lines) to the next quote, which ends it, white
/// space, `)`, then the line's end as the binding's; the function and the
/// class as alias-binding's member pattern reads them, but `class` takes any
/// name; the binding, whose `\s*` may give back units (`trailing_line_end`).
///
/// In time proportional to the text: an attempt reads its line's blanks, the
/// runs it names and the run after the module's name or the binding to the
/// first unit that is no white space; a run that crosses lines holds only
/// white space (where a later attempt fails at once) or, for `[^'"]+`, ends
/// at the next quote, before which no later attempt reaches `require(`.
fn common_js_export(t: &[u16]) -> Option<(Option<(usize, usize)>, Option<(usize, usize)>)> {
    for p in 0..t.len() {
        if !line_start(t, p) {
            continue;
        }
        let i = skip_blank(t, p);
        let start = if starts_with_ascii(t, i, b"exports") {
            match assigned_at(t, i, b"exports") {
                Some(j) => j,
                None => continue,
            }
        } else {
            i
        };
        let Some(q) = assigned_at(t, start, b"module.exports") else { continue };
        let alternatives = |s: usize| -> Option<(Option<(usize, usize)>, Option<(usize, usize)>)> {
            // require('…')
            if starts_with_ascii(t, s, b"require(") {
                let j = skip_ws(t, s + 8);
                if matches!(t.get(j), Some(&c) if c == b'\'' as u16 || c == b'"' as u16) {
                    let a = j + 1;
                    if let Some(off) = t[a..].iter().position(|&c| c == b'\'' as u16 || c == b'"' as u16) {
                        let b = a + off;
                        if b > a {
                            let k = skip_ws(t, b + 1);
                            if t.get(k) == Some(&(b')' as u16)) && trailing_line_end(t, k + 1, line_end).is_some() {
                                return Some((Some((a, b)), None));
                            }
                        }
                    }
                }
            }
            // (?:async\s+)?function\s*\*?\s*name\s*\(
            let mut f = None;
            if starts_with_ascii(t, s, b"async") {
                let j = skip_ws(t, s + 5);
                if j > s + 5 && starts_with_ascii(t, j, b"function") {
                    f = Some(j);
                }
            }
            if let Some(f) = f.or_else(|| starts_with_ascii(t, s, b"function").then_some(s)) {
                let mut j = skip_ws(t, f + 8);
                if t.get(j) == Some(&(b'*' as u16)) {
                    j += 1;
                }
                j = skip_ws(t, j);
                if let Some(e) = ident_end(t, j) {
                    if t.get(skip_ws(t, e)) == Some(&(b'(' as u16)) {
                        return Some((None, Some((j, e))));
                    }
                }
            }
            // class\s+name
            if starts_with_ascii(t, s, b"class") {
                let j = skip_ws(t, s + 5);
                if j > s + 5 {
                    if let Some(e) = ident_end(t, j) {
                        return Some((None, Some((j, e))));
                    }
                }
            }
            // name\s*;?[ \t]*$
            let e = ident_end(t, s)?;
            trailing_line_end(t, e, line_end).map(|_| (None, Some((s, e))))
        };
        if let Some(r) = assigned_at(t, q, b"exports").and_then(alternatives) {
            return Some(r);
        }
        if let Some(r) = alternatives(q) {
            return Some(r);
        }
    }
    None
}

/// `exportedByName(filePath, idx, name, context)`.
pub fn exported_by_name(cx: &Cx, file_path: &str, idx: &FileExportIndex, name: &str) -> X<Option<Rc<Node>>> {
    if let Some(d) = idx.by_name.get(name) {
        return Ok(Some(d.clone()));
    }
    if idx.clause_aliases.borrow().is_none() {
        let mut aliases: HashMap<String, Rc<Node>> = HashMap::new();
        let content = cx.ctx.read_file(file_path);
        if let Some(content) = content.filter(|c| !c.is_empty() && crate::jsstring::includes(c, &"export".encode_utf16().collect::<Vec<u16>>(), 0.0)) {
            for (exported, local) in extract_local_export_aliases(&content)? {
                if idx.by_name.contains_key(&exported) || aliases.contains_key(&exported) {
                    continue;
                }
                if let Some(decl) = module_bindings_first(file_path, nodes_in_file_named(cx, file_path, &local)).into_iter().next() {
                    aliases.insert(exported, decl);
                }
            }
        }
        *idx.clause_aliases.borrow_mut() = Some(aliases);
    }
    Ok(idx.clause_aliases.borrow().as_ref().unwrap().get(name).cloned())
}

/// When a member of something else in a file may answer (`MemberAnswers`).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum MemberAnswers {
    After,
    No,
    Yes,
}

/// `exportedMember(idx, want)`.
fn exported_member(idx: &FileExportIndex, want: &Want) -> Option<Rc<Node>> {
    let name: Option<&str> = if want.is_default {
        None
    } else if want.is_namespace {
        want.member_name.as_deref()
    } else {
        Some(want.exported_name.as_str())
    };
    match name {
        Some(n) if !n.is_empty() => idx.members.get(n).cloned(),
        _ => None,
    }
}

/// `findExportedSymbol(filePath, want, language, context, visited, depth, members)`.
pub fn find_exported_symbol(cx: &Cx, file_path: &str, want: &Want, language: &str, visited: &mut HashSet<String>, depth: usize, members: MemberAnswers) -> X<Option<Rc<Node>>> {
    if depth == 0 && visited.is_empty() && members == MemberAnswers::After {
        let key = format!(
            "{}\0{}{}\0{}\0{}\0{}",
            file_path,
            want.is_default as u8,
            want.is_namespace as u8,
            want.exported_name,
            want.member_name.as_deref().unwrap_or(""),
            language
        );
        if let Some(hit) = cx.via.exported.borrow().get(&key) {
            return Ok(hit.clone());
        }
        let result = find_exported_symbol_walk(cx, file_path, want, language, visited, depth, members)?;
        cx.via.exported.borrow_mut().insert(key, result.clone());
        return Ok(result);
    }
    find_exported_symbol_walk(cx, file_path, want, language, visited, depth, members)
}

/// `findExportedSymbolWalk`.
fn find_exported_symbol_walk(cx: &Cx, file_path: &str, want: &Want, language: &str, visited: &mut HashSet<String>, depth: usize, members: MemberAnswers) -> X<Option<Rc<Node>>> {
    if crate::stack::exhausted() {
        return Err("the stack guard tripped".into());
    }
    if depth > REEXPORT_MAX_DEPTH {
        return Ok(None);
    }
    if visited.contains(file_path) {
        return Ok(None);
    }
    visited.insert(file_path.to_string());

    let export_index = get_file_export_index(cx, file_path);

    if want.is_default {
        let stated = stated_default_export(cx, file_path, &export_index)?;
        if matches!(stated, StatedDefault::Anonymous) {
            return Ok(None);
        }
        let common_js = if matches!(stated, StatedDefault::Node(_)) { None } else { common_js_default_export(cx, file_path)? };
        match &common_js {
            Some(CommonJs { source: Some(source), .. }) => {
                let next = cx.rip_t(source, file_path, language)?;
                if let Some(next) = next {
                    if let Some(f) = find_exported_symbol(cx, &next, want, language, visited, depth + 1, members)? {
                        return Ok(Some(f));
                    }
                }
            }
            Some(CommonJs { name: Some(name), .. }) if !name.is_empty() => {
                let bound = module_bindings_first(file_path, by_position(nodes_in_file_named(cx, file_path, name).into_iter().filter(|n| DEFAULT_BINDING_KINDS.contains(&n.kind)).collect()))
                    .into_iter()
                    .next();
                if bound.is_some() {
                    return Ok(bound);
                }
            }
            _ => {}
        }
        if let Some(direct) = esm_default_export(cx, file_path, &export_index)? {
            return Ok(Some(direct));
        }
    } else if want.is_namespace && want.member_name.as_ref().is_some_and(|m| !m.is_empty()) {
        if let Some(direct) = exported_by_name(cx, file_path, &export_index, want.member_name.as_ref().unwrap())? {
            return Ok(Some(direct));
        }
        let source = common_js_default_export(cx, file_path)?.and_then(|c| c.source).filter(|s| !s.is_empty());
        let next = match source {
            Some(s) => cx.rip_t(&s, file_path, language)?,
            None => None,
        };
        if let Some(next) = next {
            if let Some(f) = find_exported_symbol(cx, &next, want, language, visited, depth + 1, members)? {
                return Ok(Some(f));
            }
        }
    } else {
        if let Some(direct) = exported_by_name(cx, file_path, &export_index, &want.exported_name)? {
            return Ok(Some(direct));
        }
        if depth == 0
            && want.exported_name == "default"
            && super::import_path::ESM_IMPORT_LANGUAGES.contains(&language)
            && has_esm_default_export(cx, file_path, &export_index)
        {
            if let Some(d) = esm_default_export(cx, file_path, &export_index)? {
                return Ok(Some(d));
            }
        }
    }

    // 2. Re-exports.
    let re_exports = cx.ctx.get_re_exports(file_path, language).unwrap_or_default();
    if re_exports.is_empty() {
        return Ok(if members == MemberAnswers::No { None } else { exported_member(&export_index, want) });
    }
    let target_name: &str = if want.is_default {
        "default"
    } else if want.is_namespace && want.member_name.as_ref().is_some_and(|m| !m.is_empty()) {
        want.member_name.as_ref().unwrap()
    } else {
        &want.exported_name
    };
    for rex in re_exports.iter() {
        if let super::context::ReExport::Named { exported_name, original_name, source } = rex {
            if exported_name == target_name {
                let Some(next) = cx.rip_t(source, file_path, language)? else { continue };
                let chained = find_exported_symbol(
                    cx,
                    &next,
                    &Want { is_default: original_name == "default", is_namespace: false, exported_name: original_name.clone(), member_name: None },
                    language,
                    visited,
                    depth + 1,
                    members,
                )?;
                if chained.is_some() {
                    return Ok(chained);
                }
            }
        }
    }

    // `z.core.util.fn` through `export * as core from './core'`.
    if want.is_namespace {
        if let Some(member) = want.member_name.as_ref().filter(|m| !m.is_empty()) {
            if let Some(dot) = member.find('.') {
                let head = &member[..dot];
                let rex = re_exports.iter().find_map(|r| match r {
                    super::context::ReExport::Namespace { exported_name, source } if exported_name == head => Some(source.clone()),
                    _ => None,
                });
                if let Some(source) = rex {
                    let next = cx.rip_t(&source, file_path, language)?;
                    let rest = &member[dot + 1..];
                    return match next {
                        Some(next) => find_exported_symbol(
                            cx,
                            &next,
                            &Want { exported_name: rest.split('.').next().unwrap().to_string(), member_name: Some(rest.to_string()), ..want.clone() },
                            language,
                            visited,
                            depth + 1,
                            members,
                        ),
                        None => Ok(None),
                    };
                }
            }
        }
    }

    // 3. Wildcards: a source's own export before any source's member (#3233).
    let wildcards: Vec<&String> = re_exports
        .iter()
        .filter_map(|r| match r {
            super::context::ReExport::Wildcard { source } => Some(source),
            _ => None,
        })
        .collect();
    let passes: Vec<MemberAnswers> = if members == MemberAnswers::After && !wildcards.is_empty() { vec![MemberAnswers::No, MemberAnswers::Yes] } else { vec![members] };
    let before: Option<HashSet<String>> = (passes.len() > 1).then(|| visited.clone());
    for (i, pass) in passes.iter().enumerate() {
        let mut fresh: Option<HashSet<String>> = if i > 0 { Some(before.clone().unwrap()) } else { None };
        for source in &wildcards {
            let Some(next) = cx.rip_t(source, file_path, language)? else { continue };
            if is_python_module_file(&next) && !want.is_default && !python_star_allows(cx, &next, &want.exported_name)? {
                continue;
            }
            let seen: &mut HashSet<String> = match fresh.as_mut() {
                Some(s) => s,
                None => visited,
            };
            let chained = find_exported_symbol(cx, &next, want, language, seen, depth + 1, *pass)?;
            if chained.is_some() {
                return Ok(chained);
            }
        }
    }

    Ok(if members == MemberAnswers::No { None } else { exported_member(&export_index, want) })
}

/// The `__all__` statements of `code` (`/^[ \t]*__all__\b[ \t]*(\.|\+=|=|:[^=\n]*=)?[ \t]*(.?)/gm`):
/// each match's end, its group 1 (`None`: no part) and group 2 (an empty or one-unit span).
///
/// In time proportional to the text: each line start reads its blanks, the
/// word, blanks, and for `:` the rest of its line to `=` or `\n`, and no unit
/// beyond its line; a match moves the search past its end.
pub fn all_statements(code: &[u16]) -> Vec<(usize, Option<(usize, usize)>, (usize, usize))> {
    let mut out = Vec::new();
    let mut p = 0;
    let mut last = 0;
    let word: Vec<u16> = "__all__".encode_utf16().collect();
    while p < code.len() {
        if p < last || !line_start(code, p) {
            p += 1;
            continue;
        }
        let i = skip_blank(code, p);
        if !(code.len() >= i + 7 && code[i..i + 7] == word[..] && word_ends(code, i + 7)) {
            p += 1;
            continue;
        }
        let mut j = skip_blank(code, i + 7);
        let g1 = match code.get(j) {
            Some(&c) if c == b'.' as u16 => Some((j, j + 1)),
            Some(&c) if c == b'+' as u16 && code.get(j + 1) == Some(&(b'=' as u16)) => Some((j, j + 2)),
            Some(&c) if c == b'=' as u16 => Some((j, j + 1)),
            Some(&c) if c == b':' as u16 => {
                let mut k = j + 1;
                while k < code.len() && code[k] != b'=' as u16 && code[k] != b'\n' as u16 {
                    k += 1;
                }
                (code.get(k) == Some(&(b'=' as u16))).then_some((j, k + 1))
            }
            _ => None,
        };
        if let Some((_, e)) = g1 {
            j = e;
        }
        j = skip_blank(code, j);
        let g2 = if j < code.len() && !is_line_terminator(code[j]) { (j, j + 1) } else { (j, j) };
        let end = g2.1;
        out.push((end, g1, g2));
        last = end;
        p = end.max(p + 1);
    }
    out
}

/// `pythonStarExports(filePath, context)`: `None` for "every public name".
fn python_star_exports(cx: &Cx, file_path: &str) -> X<Option<Rc<HashSet<String>>>> {
    if let Some(hit) = cx.via.python_star.borrow().get(file_path) {
        return Ok(hit.clone());
    }
    let mut names: Option<Rc<HashSet<String>>> = None;
    let content = cx.ctx.read_file(file_path);
    if let Some(content) = content.filter(|c| !c.is_empty() && crate::jsstring::includes(c, &"__all__".encode_utf16().collect::<Vec<u16>>(), 0.0)) {
        let code = strip_comments_for_regex(&content, "python");
        names = all_names(&content, &code)?.map(Rc::new);
    }
    cx.via.python_star.borrow_mut().insert(file_path.to_string(), names.clone());
    Ok(names)
}

/// The names `__all__` lists in `content` (`code` its comments and strings
/// blanked), as `pythonStarExports` collects them; `None` for "every public name".
///
/// In time proportional to the text, where the reference is not (it reads
/// from each statement's bracket to the next closing one, the rest of that
/// line, and the literals between, again for every statement that shares the
/// closing bracket): the next `]` and `)` at or after a position are kept for
/// every later position up to them (statements come in order), so each
/// stretch is searched once; a closing bracket's rest of line is read once and
/// kept by the bracket; and the literals' scan from a statement stops where an
/// earlier scan up to the same closing bracket stood (from there both read the
/// same units to the same end, so it would find nothing new). Scans up to
/// different closing brackets read apart: a statement after a closing bracket
/// finds a later one.
pub fn all_names(content: &[u16], code: &[u16]) -> X<Option<HashSet<String>>> {
    let mut literal = true;
    let mut collected: HashSet<String> = HashSet::new();
    // The first `]` (0) and `)` (1) at or after `.0`: `.1`.
    let mut next_close: [Option<(usize, Option<usize>)>; 2] = [None, None];
    // A closing bracket's rest of line: blank or not.
    let mut tails: HashMap<usize, bool> = HashMap::new();
    // Where a literals' scan stood, per closing kind.
    let mut stood: [Vec<bool>; 2] = [Vec::new(), Vec::new()];
    for (end, g1, g2) in all_statements(code) {
        // `m.index + m[0].length - 1`: the match's last unit.
        let open = end - 1;
        let bracket = &code[g2.0..g2.1];
        let kind = if bracket == [b'[' as u16] {
            Some(0)
        } else if bracket == [b'(' as u16] {
            Some(1)
        } else {
            None
        };
        let close: Option<usize> = kind.and_then(|k| {
            let want = if k == 0 { b']' as u16 } else { b')' as u16 };
            match next_close[k] {
                Some((from, c)) if from <= open && c.is_none_or(|c| c >= open) => c,
                _ => {
                    let c = code[open..].iter().position(|&x| x == want).map(|p| p + open);
                    next_close[k] = Some((open, c));
                    c
                }
            }
        });
        let assigns = g1.is_some_and(|(a, b)| !(b - a == 1 && code[a] == b'.' as u16));
        let tail_ok = match close {
            None => true,
            Some(c) => *tails.entry(c).or_insert_with(|| {
                // code.slice(close + 1, code.indexOf('\n', close) < 0 ? undefined : code.indexOf('\n', close))
                let nl = code[c..].iter().position(|&x| x == b'\n' as u16).map(|k| k + c);
                trim(&code[c + 1..nl.unwrap_or(code.len()).max(c + 1)]).is_empty()
            }),
        };
        if !assigns || close.is_none() || !tail_ok {
            literal = false;
            break;
        }
        let close = close.unwrap();
        let seen = &mut stood[kind.unwrap()];
        if seen.is_empty() {
            seen.resize(content.len() + 1, false);
        }
        // /["']([A-Za-z_]\w*)["']/g on content.slice(open, close)
        let s = &content[..close];
        let mut k = open;
        while k < close {
            if seen[k] {
                break;
            }
            seen[k] = true;
            if s[k] == b'"' as u16 || s[k] == b'\'' as u16 {
                let a = k + 1;
                if a < close && (crate::jstext::is_ascii_letter(s[a]) || s[a] == b'_' as u16) {
                    let mut b = a + 1;
                    while b < close && is_word(s[b]) {
                        b += 1;
                    }
                    if b < close && (s[b] == b'"' as u16 || s[b] == b'\'' as u16) {
                        collected.insert(st(&s[a..b])?);
                        k = b + 1;
                        continue;
                    }
                }
            }
            k += 1;
        }
    }
    Ok((literal && !collected.is_empty()).then_some(collected))
}

/// `pythonStarAllows(filePath, name, context)`.
fn python_star_allows(cx: &Cx, file_path: &str, name: &str) -> X<bool> {
    Ok(match python_star_exports(cx, file_path)? {
        Some(names) => names.contains(name),
        None => !name.starts_with('_'),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn named(code: &str) -> Option<(String, usize, bool, bool)> {
        match read_default_export(&u(code), 0).unwrap() {
            Some(DefaultValue::Named { name, name_at, declared, object }) => Some((name, name_at, declared, object)),
            Some(DefaultValue::Anonymous) => Some(("<anonymous>".into(), 0, false, false)),
            None => None,
        }
    }

    /// Every pair V8's `exec` loop gives for alias-binding's member pattern on these texts (recorded in Node).
    #[test]
    fn member_exports_as_v8_reads_them() {
        let cases: [(&str, &[(&str, &str)]); 8] = [
            ("exports.a = function b(x) {}\nmodule.exports.c = d;\nexports.e = class F {}\n", &[("a", "b"), ("c", "d"), ("e", "F")]),
            ("exports.a = async function* gen () {}\nexports.b = asyncfunction c() {}\nexports.x = functionfoo(\n", &[("a", "gen"), ("x", "foo")]),
            ("exports.k = class extends B {}\nexports.l = class extendsFoo {}\nexports.m = class\n  Named {}\n", &[("l", "extendsFoo"), ("m", "Named")]),
            ("exports.n = o\n\n;\nexports.p = q ;  \r\nexports.r = s t\nexports.u = v;;\n", &[("n", "o"), ("p", "q")]),
            ("  module.exports.w = x\u{2028}exports.y = z", &[("w", "x"), ("y", "z")]),
            ("xexports.a = b\nmodule.exportsx.c = d\nexports.e=\n\nf\n", &[("e", "f")]),
            ("exports.a = b; exports.c = d\nexports.e = function(x) {}\n", &[]),
            ("exports.$a = $b\t;\t\nexports._ = _\n", &[("$a", "$b"), ("_", "_")]),
        ];
        for (text, want) in cases {
            let t = u(text);
            let got: Vec<(String, String)> = member_exports(&t)
                .into_iter()
                .map(|(a, b, _)| (String::from_utf16(&t[a.0..a.1]).unwrap(), String::from_utf16(&t[b.0..b.1]).unwrap()))
                .collect();
            let want: Vec<(String, String)> = want.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect();
            assert_eq!(got, want, "{text:?}");
        }
        // Long runs (3,000 units): the pairs and match ends V8 gives (recorded in Node).
        let b = " ".repeat(3000);
        let long: [(String, &[(&str, &str, usize)]); 5] = [
            (format!("exports.a = a{b}x\nexports.b = b\n"), &[("b", "b", 3029)]),
            (format!("exports.a = a{b};{b}x\nexports.b = b;{b}\n"), &[("b", "b", 9030)]),
            (format!("exports.a = a{}x\nexports.c = c{}", " \n\t".repeat(1000), "\t \n".repeat(1000)), &[("a", "a", 3011), ("c", "c", 6028)]),
            (format!("exports.a = a{b}\r{b}x\nexports.b = b{b}\r"), &[("a", "a", 3013), ("b", "b", 9030)]),
            (format!("exports.a = a{b}"), &[("a", "a", 3013)]),
        ];
        for (text, want) in long.iter() {
            let t = u(text);
            let got: Vec<(String, String, usize)> = member_exports(&t)
                .into_iter()
                .map(|(a, b, e)| (String::from_utf16(&t[a.0..a.1]).unwrap(), String::from_utf16(&t[b.0..b.1]).unwrap(), e))
                .collect();
            let want: Vec<(String, String, usize)> = want.iter().map(|(a, b, e)| (a.to_string(), b.to_string(), *e)).collect();
            assert_eq!(got, want);
        }
        // In time proportional to the run: a million blanks after a binding, then `x`.
        let t = u(&format!("exports.a = a{}x\n", " ".repeat(1_000_000)));
        let t0 = std::time::Instant::now();
        assert!(member_exports(&t).is_empty());
        assert!(t0.elapsed().as_millis() < 2000, "a million blanks took {:?}", t0.elapsed());
    }

    #[test]
    fn default_export_values() {
        assert_eq!(named("function Vans() {}"), Some(("Vans".into(), 9, true, false)));
        assert_eq!(named("async  function* gen() {}"), Some(("gen".into(), 17, true, false)));
        assert_eq!(named("function () {}").unwrap().0, "<anonymous>");
        assert_eq!(named("function$x() {}"), Some(("$x".into(), 8, true, false)));
        assert_eq!(named("abstract class Store {}"), Some(("Store".into(), 15, true, false)));
        assert_eq!(named("class extends Base {}").unwrap().0, "<anonymous>");
        assert_eq!(named("class extendsFoo {}"), Some(("extendsFoo".into(), 6, true, false)));
        assert_eq!(named("() => 1").unwrap().0, "<anonymous>");
        assert_eq!(named("x => 1").unwrap().0, "<anonymous>");
        assert_eq!(named("async (a): JSX.Element => 1").unwrap().0, "<anonymous>");
        assert_eq!(named("(Foo)"), None);
        assert_eq!(named("async(x) => 1"), None);
        assert_eq!(named("Home;\n"), Some(("Home".into(), 0, false, false)));
        assert_eq!(named("Home\nfoo"), Some(("Home".into(), 0, false, false)));
        assert_eq!(named("Home  \r\n"), Some(("Home".into(), 0, false, false)));
        assert_eq!(named("Home x"), None);
        assert_eq!(named("memo(Card)"), None);
        assert_eq!(named("{ a() {} }"), Some(("default".into(), 0, true, true)));
    }

    #[test]
    fn heads_and_tests() {
        assert!(says_export_default(&u("x;export\n default;")));
        assert!(!says_export_default(&u("reexport default x")));
        assert!(!says_export_default(&u("export defaultx")));
        assert!(esm_default_export_re(&u("a\r  export default\tB")));
        assert!(!esm_default_export_re(&u("a; export default B")));
        assert_eq!(export_default_head_at(&u("export default\n  x"), 0), Some(17));
        assert!(is_js_family_file("a.ts") && is_js_family_file("a.mjs") && is_js_family_file("a.cjsx") && is_js_family_file("a.tsx") && is_js_family_file(".js"));
        assert!(!is_js_family_file("a.vue") && !is_js_family_file("a.json") && !is_js_family_file("a.mts.x") && !is_js_family_file("ts"));
    }

    #[test]
    fn local_export_clauses() {
        let got = extract_local_export_aliases(&u("const a = 1;\nexport { a as b, c, type D };\nexport { x } from './x';\nexport {\n e as f }\n  foo\n")).unwrap();
        assert_eq!(got, vec![("b".into(), "a".into()), ("c".into(), "c".into()), ("f".into(), "e".into())]);
        let got = extract_local_export_aliases(&u("exports.x = function y() {}\nmodule.exports = { parse, format: formatDate }\n")).unwrap();
        assert_eq!(got, vec![("x".into(), "y".into()), ("parse".into(), "parse".into()), ("format".into(), "formatDate".into())]);
        // No `\b`: `reexport { a }` is a clause.
        assert_eq!(extract_local_export_aliases(&u("reexport { a };")).unwrap(), vec![("a".into(), "a".into())]);
        // `}` then `from` on the next line: no clause.
        assert!(extract_local_export_aliases(&u("export { a }\nfrom './x';")).unwrap().is_empty());
    }

    #[test]
    fn all_statements_read_as_the_reference() {
        let code = u("__all__ = ['a', \"b\"]\n__all__ += ('c',)\n__all__.extend(x)\n  __all__: list[str] = [\n'd']\n__all__x = 1\n");
        let got = all_statements(&code);
        assert_eq!(got.len(), 4);
        assert_eq!(got[0].1.map(|(a, b)| String::from_utf16(&code[a..b]).unwrap()), Some("=".into()));
        assert_eq!(got[2].1.map(|(a, b)| String::from_utf16(&code[a..b]).unwrap()), Some(".".into()));
        assert_eq!(got[3].1.map(|(a, b)| String::from_utf16(&code[a..b]).unwrap()), Some(": list[str] =".into()));
    }
}
