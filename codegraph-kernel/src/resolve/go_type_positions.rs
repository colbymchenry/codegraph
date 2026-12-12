//! `goTypePositionTarget` in `src/resolution/name-matcher.ts`, statement for statement: the gate the
//! resolver applies at its seam (`gateTargetKind` in `src/resolution/index.ts`, the branch "A Go type
//! position"). A Go type position (a parameter or result type, a composite literal's type) names a type
//! of the package Go reads the name from: the result is moved to that type, dropped when the package has
//! none, or kept when it is one already.
//!
//! The closure the reference calls, each ported here unless the kernel already had it:
//! `goImportPackageDir`, `goPackageDir`, `goBareTypeDir`, `goDotImports` (with its memo `GO_DOT_IMPORTS`),
//! `goPackageTypes`, `preferCallSiteFile`, `GO_TYPE_KINDS`, and `goRefQualification` with its memo
//! `GO_QUALIFIERS`. Reused from `go_scopes.rs` (the Go scopes module, go_scopes.rs): the text part of
//! `goRefQualification` (`go_written_qualifier`'s work is done inline here by the same by-hand readers,
//! and `goLocalDecl` is `go_local_decl_at` over the index `go_scope_index_of_text` builds), and
//! `goOffset`, `goDeclarationPlace` through `go_offset`. The import lookup is `imports_bound_to`
//! (import_lookup.rs). The result's gate is `routedGate` (kernel-route.ts).
//!
//! Every memo the reference keeps per resolver (`WeakMap<ResolutionContext, …>`, dropped by
//! `clearNameMatcherMemos`) lives in the kernel as a file memo (`Context::file_memo`), which the session
//! drops with its epoch: a memo never outlives the epoch it was made in. The reference's
//! `GO_SCOPE_INDEXES` cap of 64 files is not mirrored: it bounds memory, not an answer.
//!
//! Offsets and lengths are UTF-16 code units, as the reference counts them. A position that is not a
//! whole number, or a string a JavaScript text holds and Rust cannot (a lone surrogate), is a defer: the
//! route then answers with the reference.
//!
//! Patterns, each by hand beside its source (none through the regex layer): see each function's comment.

use super::context::{Context, ImportMapping};
use super::go_scopes::{go_local_decl_at, go_offset, go_scope_index_of_text, GoDecl, GoScopeIndex};
use super::import_lookup::imports_bound_to;
use super::js;
use super::node::Node;
use super::outcome::Ref;
use super::seam_gates::{branch, lines_of, GateInput, GateOutcome};
use crate::jstext::{is_space, is_word};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

/// `GO_TYPE_KINDS` (name-matcher.ts): the kinds a Go `type` declaration produces.
const GO_TYPE_KINDS: [&str; 3] = ["struct", "interface", "type_alias"];

const DOT: u16 = b'.' as u16;
const QUOTE: u16 = b'"' as u16;
const SLASH: u16 = b'/' as u16;

/// Why a gate answer is left to the reference (`GateOutcome::Defer`).
type Res<T> = Result<T, String>;

/// `pkgDir`: `undefined` (no import, or a qualifier that is none of the file's imports), `null` (a
/// package outside the project), or the package's directory.
#[derive(Clone, Debug, PartialEq)]
enum PkgDir {
    Undefined,
    Null,
    Dir(String),
}

/// `goRefQualification`'s answer.
#[derive(Clone, Debug, Default)]
struct GoQual {
    written: Option<String>,
    imported: Option<ImportMapping>,
    type_package: Option<ImportMapping>,
}

/// `GO_DOT_IMPORTS`' entry for a file (`GoDotImports`).
#[derive(Debug)]
struct DotImports {
    /// The project's packages it dot-imports, by directory.
    dirs: Vec<String>,
    /// Whether one is a package from outside the project's modules.
    outside: bool,
    /// The type names the file's text declares, read when first needed.
    types: RefCell<Option<HashSet<String>>>,
}

/// `GO_SCOPE_INDEXES`' entry for a file: the scope index of its text, or none when it has no lines.
#[derive(Debug)]
struct ScopeMemo {
    index: Option<RefCell<GoScopeIndex>>,
}

/// `GO_QUALIFIERS`' entries for a file, by `line NUL column NUL referenceName`.
type QualMemo = HashMap<String, GoQual>;

const KIND_SCOPE: &str = "goScopeIndex";
const KIND_DOTS: &str = "goDotImports";
const KIND_QUALIFIERS: &str = "goQualifiers";

fn units(s: &str) -> Vec<u16> {
    js::units(s)
}

/// `s.startsWith(ascii)` at unit `at` 0: the ASCII literal `lit` begins `text`.
fn begins_with_ascii(text: &[u16], lit: &str) -> bool {
    lit.len() <= text.len() && lit.bytes().enumerate().all(|(i, b)| text[i] == b as u16)
}

/// `text.slice(p).startsWith(name)` for a unit position `p`.
fn starts_with_units(text: &[u16], p: usize, name: &[u16]) -> bool {
    p.checked_add(name.len()).is_some_and(|end| end <= text.len() && text[p..end] == *name)
}

/// `[A-Za-z_]` on one unit.
fn is_ident_start(u: u16) -> bool {
    crate::jstext::is_ascii_letter(u) || u == b'_' as u16
}

/// `/^[A-Za-z_]\w*$/` on a name.
fn is_ident(name: &str) -> bool {
    let b = name.as_bytes();
    !b.is_empty() && (b[0].is_ascii_alphabetic() || b[0] == b'_') && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_')
}

/// `/^[A-Z]\w*$/` on a name.
fn is_upper_ident(name: &str) -> bool {
    let b = name.as_bytes();
    !b.is_empty() && b[0].is_ascii_uppercase() && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_')
}

/// A JavaScript number that is a whole number in the range the kernel holds exactly; else a defer.
fn whole(x: f64, what: &str) -> Res<i64> {
    if x.is_finite() && x.fract() == 0.0 && x.abs() < 9.0e15 {
        Ok(x as i64)
    } else {
        Err(format!("{what} is not a whole number"))
    }
}

/// A unit string as the Rust string the context holds, or a defer when it holds a lone surrogate.
fn text_of(units: &[u16]) -> Res<String> {
    String::from_utf16(units).map_err(|_| "a lone surrogate".to_string())
}

/// `path.posix.dirname(filePath.replace(/\\/g, '/'))` (`goPackageDir`): the directory of a Go file,
/// which is its package. Go keeps one package per directory.
fn go_package_dir(file: &str) -> String {
    let text: Vec<u16> = units(&file.replace('\\', "/"));
    String::from_utf16_lossy(&crate::jspath::posix::dirname(&text))
}

/// The lines of a file as the reference reads them: `getFileLines?.(f) ?? readFile(f)?.split(/\r?\n/) ?? []`.
fn lines_or_empty(ctx: &dyn Context, file: &str) -> Rc<Vec<Vec<u16>>> {
    lines_of(ctx, file).unwrap_or_else(|| Rc::new(Vec::new()))
}

// ---------------------------------------------------------------------------------------------------
// goImportPackageDir
// ---------------------------------------------------------------------------------------------------

/// `goImportPackageDir(qualifier, filePath, context)`: the project directory of the package the file
/// imports as `qualifier`. Undefined when the file has no such import; null when the import is not a
/// package of one of the project's modules (`getGoPackageDir` answers null, or is absent).
fn go_import_package_dir(qualifier: &str, file: &str, ctx: &dyn Context) -> PkgDir {
    let mappings = ctx.get_import_mappings(file, "go");
    let Some(imp) = imports_bound_to(&mappings, qualifier).iter().next().cloned() else {
        return PkgDir::Undefined;
    };
    match ctx.get_go_package_dir(&imp.source, Some(file)).flatten() {
        Some(dir) => PkgDir::Dir(dir),
        None => PkgDir::Null,
    }
}

// ---------------------------------------------------------------------------------------------------
// goPackageTypes
// ---------------------------------------------------------------------------------------------------

/// `goPackageTypes(typeName, pkgDir, context)`: the declarations of Go type `name` in the package at
/// directory `dir`, in `getNodesByName`'s order.
fn go_package_types(name: &str, dir: &str, ctx: &dyn Context) -> Vec<Rc<Node>> {
    ctx.get_nodes_by_name(name)
        .iter()
        .filter(|n| n.language == "go" && GO_TYPE_KINDS.contains(&n.kind) && go_package_dir(&n.file_path) == dir)
        .cloned()
        .collect()
}

// ---------------------------------------------------------------------------------------------------
// goDotImports and goBareTypeDir
// ---------------------------------------------------------------------------------------------------

/// `/^(?:func|type|var|const)\b/` on a line: the imports come before any such declaration.
fn starts_top_declaration(line: &[u16]) -> bool {
    ["func", "type", "var", "const"].iter().any(|w| begins_with_ascii(line, w) && line.get(w.len()).is_none_or(|&u| !is_word(u)))
}

/// `/^\s*(?:import\s+)?\.\s+"([^"]+)"/` on a line, the capture as units.
/// Each part is the greedy one and nothing after it can give back what it takes: a leading blank run,
/// then `import` with its blank run (only when a blank follows `import`), then `.`, a blank run (at
/// least one unit), `"`, one or more units that are not `"`, and `"`.
fn dot_import_path(line: &[u16]) -> Option<&[u16]> {
    let n = line.len();
    let mut i = 0;
    while i < n && is_space(line[i]) {
        i += 1;
    }
    if begins_with_ascii(&line[i..], "import") && line.get(i + 6).is_some_and(|&u| is_space(u)) {
        i += 6;
        while i < n && is_space(line[i]) {
            i += 1;
        }
    }
    if line.get(i) != Some(&DOT) {
        return None;
    }
    let mut k = i + 1;
    while k < n && is_space(line[k]) {
        k += 1;
    }
    if k == i + 1 || line.get(k) != Some(&QUOTE) {
        return None;
    }
    let start = k + 1;
    let end = start + line[start..].iter().position(|&u| u == QUOTE)?;
    if end == start {
        return None;
    }
    Some(&line[start..end])
}

/// `goDotImports(filePath, context)`, kept per file (`GO_DOT_IMPORTS`). A dot import whose path holds a
/// lone surrogate is a defer: the context cannot be asked for it.
fn go_dot_imports(file: &str, ctx: &dyn Context) -> Res<Rc<DotImports>> {
    if let Some(hit) = ctx.file_memo(KIND_DOTS, file).and_then(|v| v.downcast::<DotImports>().ok()) {
        return Ok(hit);
    }
    let mut found = DotImports { dirs: Vec::new(), outside: false, types: RefCell::new(None) };
    for line in lines_or_empty(ctx, file).iter() {
        // The imports come before any other declaration.
        if starts_top_declaration(line) {
            break;
        }
        let Some(path_units) = dot_import_path(line) else {
            continue;
        };
        let path = text_of(path_units)?;
        // The reference asks `getGoPackageDir(path, filePath)`; an absent member skips the line.
        let Some(answer) = ctx.get_go_package_dir(&path, Some(file)) else {
            continue;
        };
        match answer {
            Some(dir) if !dir.is_empty() => found.dirs.push(dir),
            // A relative or `/internal/` path is the project's own, mapped or not.
            _ => {
                if !path.starts_with('.') && !path.contains("/internal/") {
                    found.outside = true;
                }
            }
        }
    }
    let kept = Rc::new(found);
    if !ctx.failed() {
        ctx.keep_file_memo(KIND_DOTS, file, kept.clone(), 64 + kept.dirs.len() * 48);
    }
    Ok(kept)
}

/// `line.replace(/\/\/.*$/, '')`: the first `//` whose rest holds no line terminator (`.` matches none of
/// them, and `$` is the end of the text), else the line as it is. The leftmost such `//` is the first one
/// after the last terminator.
fn strip_line_comment(line: &[u16]) -> &[u16] {
    let n = line.len();
    let is_terminator = |u: u16| matches!(u, 0x0A | 0x0D | 0x2028 | 0x2029);
    let start = line.iter().rposition(|&u| is_terminator(u)).map_or(0, |t| t + 1);
    let mut i = start;
    while i + 1 < n {
        if line[i] == SLASH && line[i + 1] == SLASH {
            return &line[..i];
        }
        i += 1;
    }
    line
}

/// Whether `text` holds `type` at `p`.
fn type_word_at(text: &[u16], p: usize) -> bool {
    begins_with_ascii(&text[p.min(text.len())..], "type")
}

/// `text.matchAll(/(?:^|[^\w.])type\s+([A-Za-z_]\w*)/g)`: each name a type declaration writes. A match is
/// the first of `^` (position 0) or one unit that is not a word unit and not a dot, then `type`, a blank
/// run of at least one unit, and the identifier, which is the longest run of word units. Matches do not
/// overlap: the next search starts where the last identifier ends.
fn declared_type_names(text: &[u16], out: &mut HashSet<String>) {
    let n = text.len();
    let mut s = 0usize;
    while s <= n {
        // The `type` this match starts with: at 0 for `^`, or after the unit before it.
        let at = if s == 0 && type_word_at(text, 0) {
            Some(0)
        } else if s < n && !is_word(text[s]) && text[s] != DOT && type_word_at(text, s + 1) {
            Some(s + 1)
        } else {
            None
        };
        let mut matched = None;
        if let Some(tp) = at {
            let mut j = tp + 4;
            while j < n && is_space(text[j]) {
                j += 1;
            }
            if j > tp + 4 && j < n && is_ident_start(text[j]) {
                let mut m = j;
                while m < n && is_word(text[m]) {
                    m += 1;
                }
                out.insert(String::from_utf16_lossy(&text[j..m]));
                matched = Some(m);
            }
        }
        s = matched.unwrap_or(s + 1);
    }
}

/// The names the file's text declares as types (`DotImports.types`), read when first needed.
fn declared_types(file: &str, ctx: &dyn Context) -> HashSet<String> {
    let mut out = HashSet::new();
    for line in lines_or_empty(ctx, file).iter() {
        declared_type_names(strip_line_comment(line), &mut out);
    }
    out
}

/// `goBareTypeDir(name, filePath, context)`: the directory of the package that declares a Go type written
/// bare in the file: the file's own package, or a package it dot-imports that declares the name. Null for
/// an exported name that only a package from outside the project the file dot-imports can give it.
fn go_bare_type_dir(name: &str, file: &str, ctx: &dyn Context) -> Res<Option<String>> {
    let own = go_package_dir(file);
    let dots = go_dot_imports(file, ctx)?;
    if (dots.dirs.is_empty() && !dots.outside) || !go_package_types(name, &own, ctx).is_empty() {
        return Ok(Some(own));
    }
    if let Some(dir) = dots.dirs.iter().find(|d| !go_package_types(name, d, ctx).is_empty()) {
        return Ok(Some(dir.clone()));
    }
    if !dots.outside || !is_upper_ident(name) {
        return Ok(Some(own));
    }
    if dots.types.borrow().is_none() {
        let types = declared_types(file, ctx);
        *dots.types.borrow_mut() = Some(types);
    }
    let known = dots.types.borrow().as_ref().is_some_and(|t| t.contains(name));
    Ok(if known { Some(own) } else { None })
}

// ---------------------------------------------------------------------------------------------------
// goRefQualification
// ---------------------------------------------------------------------------------------------------

/// The text of a line the reference reads for a bare name: `getFileLines?.(f)?.[line - 1] ??
/// readFile(f)?.split(/\r?\n/)[line - 1] ?? ''`.
fn line_text(ctx: &dyn Context, file: &str, line: i64) -> Vec<u16> {
    let idx = line - 1;
    if idx >= 0 {
        if let Some(Some(lines)) = ctx.get_file_lines(file) {
            if let Some(text) = lines.get(idx as usize) {
                return text.clone();
            }
        }
    }
    if let Some(text) = ctx.read_file(file) {
        if idx >= 0 {
            if let Some(line_units) = super::js_super_calls::split_lines(text.units()).get(idx as usize) {
                return line_units.clone();
            }
        }
    }
    Vec::new()
}

/// `/(?:^|[^\w.]|\.{3})/` before an identifier at `k` (the identifier's own unit is not `\w`-preceded):
/// `^` at 0, or the unit before is not a word unit and not a dot, or the three units before are `...`.
fn prefix_ok(text: &[u16], k: usize) -> bool {
    if k == 0 {
        return true;
    }
    let before = text[k - 1];
    if !is_word(before) && before != DOT {
        return true;
    }
    k >= 3 && text[k - 3] == DOT && text[k - 2] == DOT && text[k - 1] == DOT
}

/// The start of the run of word units that ends `text`.
fn word_run_start(text: &[u16]) -> usize {
    let mut k = text.len();
    while k > 0 && is_word(text[k - 1]) {
        k -= 1;
    }
    k
}

/// `/(?:^|[^\w.]|\.{3})([A-Za-z_]\w*)\.$/.exec(line.slice(0, at))?.[1]`: the qualifier written right
/// before the name at `at`. The identifier is the run of word units that ends just before the final dot
/// (the only identifier such a match can take), and the prefix rule of `prefix_ok` must hold before it.
fn qualifier_before(text: &[u16], at: usize) -> Option<String> {
    let s = &text[..at.min(text.len())];
    let (&last, t) = s.split_last()?;
    if last != DOT {
        return None;
    }
    let k = word_run_start(t);
    if k == t.len() || !is_ident_start(t[k]) || !prefix_ok(t, k) {
        return None;
    }
    Some(String::from_utf16_lossy(&t[k..]))
}

/// `!new RegExp('(?<![\\w.])' + name + '\\b').test(line)` is true when the name is bare on the line: some
/// position where the name starts (not after a word unit or a dot) and ends (not before a word unit).
fn name_is_bare_in(text: &[u16], name: &[u16]) -> bool {
    (0..text.len()).any(|p| {
        let before_ok = p == 0 || (!is_word(text[p - 1]) && text[p - 1] != DOT);
        before_ok && starts_with_units(text, p, name) && text.get(p + name.len()).is_none_or(|&u| !is_word(u))
    })
}

/// `new RegExp('(?:^|[^\\w.]|\\.{3})([A-Za-z_]\\w*)\\.' + name + '\\b').exec(line)?.[1]`, the leftmost
/// match. Each dot of the line where the name follows and ends (`\b`) gives its identifier (the word run
/// that ends at the dot) with the start of the match; the leftmost start wins.
fn dotted_qualifier(text: &[u16], name: &[u16]) -> Option<String> {
    let n = text.len();
    let mut best: Option<(usize, String)> = None;
    for d in 0..n {
        if text[d] != DOT || !starts_with_units(text, d + 1, name) {
            continue;
        }
        let end = d + 1 + name.len();
        if text.get(end).is_some_and(|&u| is_word(u)) {
            continue;
        }
        let k = word_run_start(&text[..d]);
        if k == d || !is_ident_start(text[k]) || !prefix_ok(text, k) {
            continue;
        }
        let start = if k == 0 {
            0
        } else if !is_word(text[k - 1]) && text[k - 1] != DOT {
            k - 1
        } else {
            k - 3
        };
        if best.as_ref().map_or(true, |(s, _)| start < *s) {
            best = Some((start, String::from_utf16_lossy(&text[k..d])));
        }
    }
    best.map(|(_, id)| id)
}

/// `/^[*&\s]*([A-Za-z_]\w*)\.[A-Za-z_]\w*$/.exec(type)?.[1]`: the package a declared type is written
/// through (`clock.PassiveClock`, `*atomic.Bool`). Each part is greedy and nothing can give back what it
/// takes, so the match is read straight through.
fn type_qualifier(ty: &[u16]) -> Option<String> {
    let mut i = 0;
    while i < ty.len() && (ty[i] == b'*' as u16 || ty[i] == b'&' as u16 || is_space(ty[i])) {
        i += 1;
    }
    let mut j = i;
    while j < ty.len() && is_word(ty[j]) {
        j += 1;
    }
    if j == i || !is_ident_start(ty[i]) || ty.get(j) != Some(&DOT) {
        return None;
    }
    let qualifier = String::from_utf16_lossy(&ty[i..j]);
    let rest = &ty[j + 1..];
    if rest.is_empty() || !is_ident_start(rest[0]) || !rest.iter().all(|&u| is_word(u)) {
        return None;
    }
    Some(qualifier)
}

/// `goLocalDecl(name, ref, context)`: the parameter or local of the Go function around the reference that
/// `name` is there, read from the file's scope index (kept per file, `GO_SCOPE_INDEXES`).
fn go_local_decl(name: &str, r: &Ref, ctx: &dyn Context) -> Res<Option<GoDecl>> {
    let Some(memo) = go_scope_index(&r.file_path, ctx) else {
        return Ok(None);
    };
    let Some(cell) = memo.index.as_ref() else {
        return Ok(None);
    };
    let name_units = units(name);
    let mut index = cell.borrow_mut();
    if index.decls.get(&name_units).is_none() {
        return Ok(None);
    }
    let at = go_offset(&index, r.line, r.column);
    let Some(pos) = go_local_decl_at(&mut index, &name_units, at) else {
        return Ok(None);
    };
    Ok(index.decls.get(&name_units).and_then(|list| list.get(pos)).cloned())
}

/// `goScopeIndex(filePath, context)`: the scope index of the file's text, `readGoScopes(blankGoCode(lines.join('\n')))`,
/// kept per file (`GO_SCOPE_INDEXES`). None when the file has no lines.
fn go_scope_index(file: &str, ctx: &dyn Context) -> Option<Rc<ScopeMemo>> {
    if let Some(hit) = ctx.file_memo(KIND_SCOPE, file).and_then(|v| v.downcast::<ScopeMemo>().ok()) {
        return Some(hit);
    }
    let lines = lines_of(ctx, file);
    let index = lines.map(|lines| {
        let mut joined: Vec<u16> = Vec::new();
        for (k, line) in lines.iter().enumerate() {
            if k > 0 {
                joined.push(b'\n' as u16);
            }
            joined.extend_from_slice(line);
        }
        RefCell::new(go_scope_index_of_text(&joined))
    });
    let memo = Rc::new(ScopeMemo { index });
    if !ctx.failed() {
        ctx.keep_file_memo(KIND_SCOPE, file, memo.clone(), 256 + memo.index.as_ref().map_or(0, |_| 64));
    }
    Some(memo)
}

/// The qualifier memo of a file (`GO_QUALIFIERS`), read from the context's file memo or made.
fn qualifier_memo(file: &str, ctx: &dyn Context) -> Rc<RefCell<QualMemo>> {
    if let Some(hit) = ctx.file_memo(KIND_QUALIFIERS, file).and_then(|v| v.downcast::<RefCell<QualMemo>>().ok()) {
        return hit;
    }
    let memo = Rc::new(RefCell::new(QualMemo::new()));
    if !ctx.failed() {
        ctx.keep_file_memo(KIND_QUALIFIERS, file, memo.clone(), 128);
    }
    memo
}

/// `goRefQualification(ref, context)`: the package a Go reference is written through (`written`, read from
/// the line when the index keeps only the name), its file import (`imported`), and for a call through a
/// parameter or local that takes an import's name, the import its declared type is written through
/// (`typePackage`). Memoized per file and reference, as `GO_QUALIFIERS` is.
fn go_ref_qualification(r: &Ref, ctx: &dyn Context) -> Res<GoQual> {
    if r.reference_kind == "imports" {
        return Ok(GoQual::default());
    }
    // `referenceName.split('.').pop()`
    let name = r.reference_name.rsplit('.').next().unwrap_or("");
    if !is_ident(name) {
        return Ok(GoQual::default());
    }
    let line = whole(r.line, "a line")?;
    let column = whole(r.column, "a column")?;
    let key = format!("{line}\u{0}{column}\u{0}{}", r.reference_name);
    let memo = qualifier_memo(&r.file_path, ctx);
    if let Some(hit) = memo.borrow().get(&key) {
        return Ok(hit.clone());
    }
    let dot = r.reference_name.find('.');
    let mut written: Option<String> = None;
    match dot {
        // `referenceName.slice(0, indexOf('.'))` when it is an identifier.
        Some(d) => {
            let head = &r.reference_name[..d];
            if is_ident(head) {
                written = Some(head.to_string());
            }
        }
        None => {
            let text = line_text(ctx, &r.file_path, line);
            let at = column.max(0) as usize;
            let name_units = units(name);
            written = if starts_with_units_at(&text, at, &name_units) {
                qualifier_before(&text, at)
            } else if !name_is_bare_in(&text, &name_units) {
                dotted_qualifier(&text, &name_units)
            } else {
                None
            };
        }
    }
    let mappings = ctx.get_import_mappings(&r.file_path, "go");
    let mut imported = written.as_deref().and_then(|w| imports_bound_to(&mappings, w).iter().next().cloned());
    let mut type_package = None;
    if let (Some(w), true, "calls") = (written.clone(), imported.is_some() && dot.is_some(), r.reference_kind.as_str()) {
        // A local that takes the import's name is a call on that variable: its type's package, or the package its value comes from.
        if let Some(local) = go_local_decl(&w, r, ctx)? {
            let ty_qualifier = match local.type_text.as_ref() {
                Some(ty) => type_qualifier(ty),
                None => None,
            };
            let qualifier = match ty_qualifier {
                Some(q) => Some(q),
                None => match local.from.as_ref() {
                    Some(f) => Some(text_of(f)?),
                    None => None,
                },
            };
            type_package = qualifier.filter(|q| !q.is_empty()).and_then(|q| imports_bound_to(&mappings, &q).iter().next().cloned());
            written = None;
            imported = None;
        }
    }
    let found = GoQual { written, imported, type_package };
    let mut map = memo.borrow_mut();
    if map.insert(key, found.clone()).is_none() && !ctx.failed() {
        let bytes = 96 + map.len() * 64;
        drop(map);
        ctx.keep_file_memo(KIND_QUALIFIERS, &r.file_path, memo.clone(), bytes);
    }
    Ok(found)
}

/// `text.startsWith(name, at)` where `at` is a unit position (a column from `Math.max(0, column)`).
fn starts_with_units_at(text: &[u16], at: usize, name: &[u16]) -> bool {
    at <= text.len() && starts_with_units(text, at, name)
}

// ---------------------------------------------------------------------------------------------------
// goTypePositionTarget
// ---------------------------------------------------------------------------------------------------

/// `preferCallSiteFile(nodes, callSiteFile)[0]`: the first candidate declared in the call site's own
/// file when there are two or more and one is; else the first.
fn prefer_call_site_first<'a>(nodes: &'a [Rc<Node>], call_site_file: &str) -> Option<&'a Rc<Node>> {
    if nodes.len() < 2 {
        return nodes.first();
    }
    nodes.iter().find(|n| n.file_path == call_site_file).or_else(|| nodes.first())
}

/// The reference's answer, as the gate's outcome. The reference's returns: `return result` (Keep),
/// `return null` (Null), `return {...result, targetNodeId}` (Retarget).
fn decide(input: &GateInput, r: &Ref, ctx: &dyn Context) -> Res<GateOutcome> {
    // `context.getNodeById?.(result.targetNodeId)`: an absent member or no node keeps the result.
    let Some(target) = ctx.get_node_by_id(&input.target_node_id).flatten() else {
        branch("goTypePositionTarget:keep no target");
        return Ok(GateOutcome::Keep);
    };
    if target.language != "go" {
        branch("goTypePositionTarget:keep not go");
        return Ok(GateOutcome::Keep);
    }
    let is_type = GO_TYPE_KINDS.contains(&target.kind);
    // A composite literal keeps its package in the name (`config_util.URL`); a parameter type does not.
    let dot = r.reference_name.rfind('.');
    let name: &str = match dot {
        Some(d) => &r.reference_name[d + 1..],
        None => &r.reference_name,
    };
    let mut bare = false;
    let pkg: PkgDir = match dot {
        Some(d) => go_import_package_dir(&r.reference_name[..d], &r.file_path, ctx),
        None => {
            let qual = go_ref_qualification(r, ctx)?;
            bare = qual.written.is_none();
            if bare {
                match go_bare_type_dir(name, &r.file_path, ctx)? {
                    None => {
                        branch("goTypePositionTarget:null bare, no dot-import type");
                        return Ok(GateOutcome::Null);
                    }
                    Some(dir) => PkgDir::Dir(dir),
                }
            } else if let Some(imp) = qual.imported {
                match ctx.get_go_package_dir(&imp.source, Some(&r.file_path)).flatten() {
                    Some(dir) => PkgDir::Dir(dir),
                    None => PkgDir::Null,
                }
            } else {
                PkgDir::Undefined
            }
        }
    };
    let target_dir = go_package_dir(&target.file_path);
    let same_package = matches!(&pkg, PkgDir::Dir(d) if *d == target_dir);
    if is_type && (!bare || same_package) {
        branch("goTypePositionTarget:keep type");
        return Ok(GateOutcome::Keep);
    }
    let types = match &pkg {
        PkgDir::Dir(dir) if !dir.is_empty() => go_package_types(name, dir, ctx),
        _ => Vec::new(),
    };
    if let Some(first) = prefer_call_site_first(&types, &r.file_path) {
        branch("goTypePositionTarget:moved to the package's type");
        return Ok(GateOutcome::to(&first.id));
    }
    if is_type {
        branch("goTypePositionTarget:keep type, package has none");
        Ok(GateOutcome::Keep)
    } else {
        branch("goTypePositionTarget:dropped");
        Ok(GateOutcome::Null)
    }
}

/// `goTypePositionTarget(result, ref, context)` in the gate form (`routedGate`, kernel-route.ts). A
/// defer answers with the reference. The gate is always open: the reference's first refusal reads the
/// target's language, which the gate form cannot see, and the seam calls it for Go references only.
pub fn gate_go_type_position(input: &GateInput, r: &Ref, ctx: &dyn Context) -> GateOutcome {
    match decide(input, r, ctx) {
        Ok(outcome) => outcome,
        Err(why) => GateOutcome::Defer(why),
    }
}
