//! The rest of `import-resolver.ts` the resolver calls, statement for
//! statement, beside the four functions of the import-path and via-import ports:
//!
//! - the matchers of the base's form: `resolveJvmImport`,
//!   `resolvePhpImportedStaticCall` (with `phpOwnMethods`),
//!   `resolvePhpQualifiedClassRef` (with `PHP_CLASS_NAME_REFS`),
//!   `resolveTsQualifiedTypeRef` (with `typeQualifier`, `importedTypeMember`,
//!   `ownTypeMember`, `globalTypeMember`, `namespaceDeclaringFile`, `TS_JS_FILE`);
//! - the questions with more than a reference: `reachesAmbientModule`,
//!   `isBoundToOutOfRepoImport`, `importBindingTail` (with
//!   `pythonImportBindingTail`, `localTypeBinding`, `isProjectPythonModule`,
//!   `projectFolderSuffixes`, `namesOwnConfigModule`, `MEMBER_RECEIVER`),
//!   `moduleDefaultExport`;
//! - the small pure ones: `isLuaRequireRef`, `isModuleBindingName`
//!   (`IDENTIFIER`), `pythonModulePath`, `LAST_NAME_KINDS`; `isJsFamilyFile` is
//!   `via_import_exports::is_js_family_file`;
//! - what they reach outside the module: ambient-modules.ts'
//!   `declaringFileAnswers`, `isInModuleBlock` and `ambientModuleDeclares`
//!   (`ambient_modules.rs`); db/reference-tail.ts' `moduleTail`,
//!   `moduleReferenceKeys`, `importPathKeys`, `pathStem`, `fileNameStem`; the name
//!   matcher's `isPythonNameFromOutside`, `isInPythonModulePath` and
//!   `arrayElementType`. Python's sync scopes are `import_rest_python.rs`.
//!
//! **Already in the kernel, called here**: `resolve_import_path_in` (one `Run` a
//! call, its `noteModuleConfigFile` effects reaching the context only if the
//! call answers), `is_external_import`, `find_exported_symbol`,
//! `find_imported_export`, the namespace blocks and the type members of
//! `via_import.rs`, `pick_jvm_declaration`, the ambient-module readers,
//! `is_test_file`, `import_lookup`, `jspath::posix`, `jsstring`.
//!
//! **The name matcher.** `isPythonNameFromOutside` (with
//! `isInPythonModulePath`) and `arrayElementType` are ported here: small, and
//! their closures reach nothing else of the name matcher. Four are host
//! helpers (`Helper`): `tsGlobalScope` (its answer's `importAliases`, as a list;
//! its closure is the global-scope scanner and the name matcher's own memo),
//! `isRustNameFromStd` (Rust's `use` reader and module tree),
//! `jsReceiverTypeFile` (the JS binding reader, asked of the SECOND context
//! `importBindingTail` is handed) and `inferLocalReceiverType` (the
//! per-language receiver patterns), each the reference's own function run for
//! the run's reference.
//!
//! **Memos**: the reference's per-context ones, through the view's
//! `ImportMemos` (`import_path.rs`) and `ViaMemos` (`via_import.rs`):
//! `importPathMemos`, `exportedSymbolMemos`, `fileExportIndexes`,
//! `pythonModuleIndexes`, `PROJECT_FOLDER_SUFFIXES` (`ViaMemos::folders`, new
//! here) and ambient-modules' `MEMO` (`otherBlocks` new here). They go with
//! `dropKernelImportMemos` and `releaseKernelViews`, as the reference's go
//! with its clear functions, and earlier too: a run of the view that defers or
//! fails drops the view's whole `ViaMemos` (`memo_rollback`, the via-import port's rule) and
//! the import-path entries it made, where the reference keeps its own. Every
//! one of them is a function of its key and of the window's state at its first
//! fill, never of the order of the calls, so the next call builds it again to
//! the same answer while the window's state holds (docs/design/
//! kernel-resolution.md, "Memos" of this package, has the table and the one
//! limit). PHP's lower-cased alias index is kept with the context's own
//! answers (`Context::file_memo`), beside the very list it indexes.
//!
//! **Patterns**, all by hand beside their JavaScript source (each says why it
//! is the specification's reading): `/^\w+Kt$/` (via_import_jvm),
//! `/^(\w+)\.(\w+)$/`, `/^\\/`, `/^\(\s*new\s/i`,
//! `/^(.*\\[^\\.:]+)(?:\.|::)(\w+)$/`, `TS_JS_FILE` (`/\.[cm]?[jt]sx?$/i`),
//! `/[\w$]/`, `/^[A-Za-z_$][\w$]*$/` (`IDENTIFIER`), `MEMBER_RECEIVER`,
//! `/\r?\n/` (a split), `/^(.+?)\s*\[\s*\]$/`, `/[.<[\s]/` (a split), `/\./g`,
//! `/^\.+/`, `/\/+$/`, `/^\.*$/`. None is built from a project's data.
//!
//! **Quirks kept** (each beside its statement): `resolvePhpImportedStaticCall`
//! reads a line from `readFile` split on `\n` alone (a CRLF line keeps its
//! `\r`) where `typeQualifier` splits on `\r?\n`; `typeQualifier` reads a
//! fractional column as the end of the qualifier walk; the PHP namespace
//! that applies is the last-starting one at or before the line, the first in
//! the file's order on a tie; `reachesAmbientModule` takes `''` from
//! `resolveImportPath` as a file (`!== null`); `importBindingTail` asks the
//! nearest alias map's patterns of the importing file even where the root map
//! answered; `pythonImportBindingTail` asks `isExternalImport` with no
//! importing file; `projectFolderSuffixes` stops walking up at the first
//! folder already seen; `moduleReferenceKeys` adds the folder above a
//! package's `__init__.py`; `pythonModulePath` of a source of dots alone (`..`) keeps the
//! slash `'../'.repeat(n)` leaves (`app/`, where its comment says `app`).

use super::ambient_modules::{self, Want};
use super::context::{Context, Helper, ImportMapping, Mappings, ReExport};
use super::import_lookup::imports_bound_to;
use super::import_path::{is_external_import, Run, ESM_IMPORT_LANGUAGES};
use super::js;
use super::json::Json;
use super::node::Node;
use super::outcome::{Outcome, Ref, Resolved};
use super::via_import::{self, truthy, Cx, X};
use super::via_import_exports::{find_exported_symbol, MemberAnswers};
use crate::jspath::posix;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

fn units(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

// ---------------------------------------------------------------------------
// Branch counts (test support): off unless `CODEGRAPH_KERNEL_RESOLVE_BRANCHES=1`
// when the first branch is met; off, a branch costs one read of a flag.

static COUNTING: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
static COUNTS: std::sync::Mutex<Vec<(&'static str, u64)>> = std::sync::Mutex::new(Vec::new());

/// Count one pass through the branch `name` (when counting is on).
#[inline]
pub fn branch(name: &'static str) {
    if *COUNTING.get_or_init(|| std::env::var("CODEGRAPH_KERNEL_RESOLVE_BRANCHES").is_ok_and(|v| v == "1")) {
        let mut c = COUNTS.lock().unwrap_or_else(|e| e.into_inner());
        match c.iter_mut().find(|(n, _)| *n == name) {
            Some(e) => e.1 += 1,
            None => c.push((name, 1)),
        }
    }
}

/// The counts since the last read, as a JSON object, and zero them.
pub fn take_branches() -> String {
    let mut c = COUNTS.lock().unwrap_or_else(|e| e.into_inner());
    let out = Json::Obj(c.iter().map(|(n, k)| (n.to_string(), Json::Num(*k as f64))).collect()).to_text();
    c.clear();
    out
}

fn st(u: &[u16]) -> X<String> {
    String::from_utf16(u).map_err(|_| "a string with a lone surrogate".to_string())
}

fn hit(id: &str, confidence: f64, by: &'static str) -> Resolved {
    Resolved::new(id, confidence, by)
}

fn is_esm(language: &str) -> bool {
    ESM_IMPORT_LANGUAGES.contains(&language)
}

/// A call of a function of this module: the context, a run of the import-path
/// port on the view's memos (its effects reach the context only if the call
/// answers), the view's `ViaMemos` and the reference.
pub fn with_cx<T>(ctx: &dyn Context, r: &Ref, f: impl FnOnce(&Cx) -> X<T>) -> X<T> {
    let memos = ctx.import_memos().ok_or("a context that keeps no import memos")?;
    let run = Run::new(ctx, memos.clone());
    let cx = Cx { ctx, run: &run, via: &memos.via, r };
    let answer = f(&cx)?;
    run.flush_effects();
    Ok(answer)
}

// ---------------------------------------------------------------------------
// The small pure ones

/// `IDENTIFIER` (`/^[A-Za-z_$][\w$]*$/`): an ASCII letter, `_` or `$`, then
/// word units or `$`, to the end (no `u`: `\w` is ASCII).
pub fn is_identifier(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && (b[0].is_ascii_alphabetic() || b[0] == b'_' || b[0] == b'$') && b[1..].iter().all(|&c| c.is_ascii_alphanumeric() || c == b'_' || c == b'$')
}

/// `isModuleBindingName(name)`.
pub fn is_module_binding_name(name: &str) -> bool {
    is_identifier(name)
}

/// `MEMBER_RECEIVER.exec(name)?.[1]` (`/^([A-Za-z_$][\w$]*)\.[A-Za-z_$][\w$]*$/`):
/// two identifiers joined by one `.`, the whole name. Neither holds a `.`, so
/// the `.` is the name's only one and the split is the only reading.
pub fn member_receiver(name: &str) -> Option<&str> {
    let dot = name.find('.')?;
    let (a, b) = (&name[..dot], &name[dot + 1..]);
    (is_identifier(a) && is_identifier(b)).then_some(a)
}

/// `isLuaRequireRef(ref)`.
pub fn is_lua_require_ref(r: &Ref) -> bool {
    (r.language == "lua" || r.language == "luau") && r.reference_kind == "imports"
}

/// `LAST_NAME_KINDS`.
pub const LAST_NAME_KINDS: [&str; 6] = ["references", "extends", "implements", "type_of", "returns", "instantiates"];

/// `PHP_CLASS_NAME_REFS`.
pub const PHP_CLASS_NAME_REFS: [&str; 4] = ["instantiates", "extends", "implements", "references"];

/// `TS_JS_FILE` (`/\.[cm]?[jt]sx?$/i`, no `u`: only ASCII folds to these letters).
/// Read from the end: an optional `x`, an `s`, a `j` or `t`, an optional `c` or
/// `m`, then a `.`. The optional letters are tried taken first, as the engine
/// tries them, and each alternative is a different unit, so at most one reading fits.
pub fn is_ts_js_file(path: &str) -> bool {
    let b = path.as_bytes();
    let low = |i: usize| b[i].to_ascii_lowercase();
    let mut n = b.len();
    if n > 0 && low(n - 1) == b'x' {
        // `sx?` with the `x` taken; the `x` given back can never end in `s` too.
        n -= 1;
    }
    if n < 3 || low(n - 1) != b's' || !matches!(low(n - 2), b'j' | b't') {
        return false;
    }
    let before = n - 2;
    b[before - 1] == b'.' || (before >= 2 && matches!(low(before - 1), b'c' | b'm') && b[before - 2] == b'.')
}

/// `pythonModulePath(source, fromFile)`.
pub fn python_module_path(source: &str, from_file: &str) -> Option<String> {
    // source.replace(/^\.+/, '')
    let name = source.trim_start_matches('.');
    let dots = source.len() - name.len();
    // name.replace(/\./g, '/')
    let name = name.replace('.', "/");
    if dots == 0 {
        return Some(name);
    }
    let dir = posix::dirname(&units(from_file));
    let up = units(&"../".repeat(dots - 1));
    let module_path = posix::join(&[&dir, &up, &units(&name)]);
    let module_path = String::from_utf16(&module_path).ok()?;
    if module_path == ".." || module_path.starts_with("../") { None } else { Some(module_path) }
}

/// `arrayElementType(type)` (`/^(.+?)\s*\[\s*\]$/`, no `u`): the text ends with
/// `]`, white space before it, a `[`, white space before that; the lazy group
/// is the shortest non-empty start (no line terminator in it, `.`) the rest
/// matches after: the start of that white-space run, or one unit when the run
/// starts the text. `None` is `undefined`.
pub fn array_element_type(t: &[u16]) -> Option<&[u16]> {
    let n = t.len();
    if n == 0 || t[n - 1] != b']' as u16 {
        return None;
    }
    let mut k = n - 1;
    while k > 0 && crate::jstext::is_space(t[k - 1]) {
        k -= 1;
    }
    // t[k - 1] must be the `[`.
    if k == 0 || t[k - 1] != b'[' as u16 {
        return None;
    }
    let open = k - 1;
    let mut w = open;
    while w > 0 && crate::jstext::is_space(t[w - 1]) {
        w -= 1;
    }
    let p = w.max(1);
    if p > open {
        return None;
    }
    let group = &t[..p];
    if group.iter().any(|&u| crate::jstext::is_line_terminator(u)) {
        return None;
    }
    Some(group)
}

// ---------------------------------------------------------------------------
// db/reference-tail.ts (what importBindingTail asks of it)

/// `fileNameStem(name)`: up to the first `.` after the first unit.
fn file_name_stem(name: &str) -> &str {
    // `indexOf('.', 1)`: a `.` is one byte and one unit, and the first unit's
    // bytes are never a `.` after it, so the byte search finds the same `.`.
    match name.bytes().enumerate().skip(1).find(|&(_, c)| c == b'.') {
        Some((dot, _)) => &name[..dot],
        None => name,
    }
}

/// `pathStem(path)`.
fn path_stem(path: &str) -> &str {
    // path.replace(/\/+$/, '')
    let trimmed = path.trim_end_matches('/');
    let stem = file_name_stem(&trimmed[trimmed.rfind('/').map_or(0, |k| k + 1)..]);
    // /^\.*$/
    if stem.bytes().all(|c| c == b'.') { "" } else { stem }
}

/// `moduleTail(modulePath)`.
pub fn module_tail(module_path: &str) -> String {
    let stem = path_stem(module_path);
    if stem.is_empty() { String::new() } else { format!("module:{stem}") }
}

/// `importPathKeys(filePath)`: a `Set`'s order.
fn import_path_keys(file_path: &str) -> Vec<String> {
    let parts: Vec<&str> = file_path.split('/').collect();
    let mut keys: Vec<String> = Vec::new();
    let mut add = |k: &str| {
        if !keys.iter().any(|x| x == k) {
            keys.push(k.to_string());
        }
    };
    for name in &parts[parts.len().saturating_sub(2)..] {
        add(name);
        add(file_name_stem(name));
    }
    keys
}

/// `moduleReferenceKeys(filePath)`.
pub fn module_reference_keys(file_path: &str) -> Vec<String> {
    let mut keys = import_path_keys(file_path);
    let parts: Vec<&str> = file_path.split('/').collect();
    let above = if parts.len() >= 3 && parts[parts.len() - 1] == "__init__.py" { parts[parts.len() - 3] } else { "" };
    if !above.is_empty() && !keys.iter().any(|k| k == above) {
        keys.push(above.to_string());
    }
    keys.into_iter().map(|k| format!("module:{k}")).collect()
}

// ---------------------------------------------------------------------------
// resolveJvmImport

/// `resolveJvmImport`'s first refusals (the route's gate): an `imports`
/// reference of Java or Kotlin whose name has a `.` after its first unit and
/// does not end in `.*`.
pub fn jvm_import_gate(r: &Ref) -> bool {
    if r.reference_kind != "imports" || (r.language != "java" && r.language != "kotlin") {
        return false;
    }
    match r.reference_name.rfind('.') {
        Some(d) if d > 0 => &r.reference_name[d + 1..] != "*",
        _ => false,
    }
}

/// `resolveJvmImport(ref, context)`: `None` is `null`.
pub fn resolve_jvm_import(ctx: &dyn Context, r: &Ref) -> X<Option<Resolved>> {
    if !jvm_import_gate(r) {
        return Ok(None);
    }
    let fqn = &r.reference_name;
    let last_dot = fqn.rfind('.').unwrap();
    let (pkg, sym) = (&fqn[..last_dot], &fqn[last_dot + 1..]);
    let candidates = ctx.get_nodes_by_qualified_name(&format!("{pkg}::{sym}"));
    if candidates.is_empty() {
        // `import p.UtilsKt;` in Java names the class Kotlin compiles `p/Utils.kt` into.
        if r.language != "java" || !super::via_import_jvm::is_facade(sym) {
            branch("jvm.noCandidate");
            return Ok(None);
        }
        let named = ctx.get_nodes_by_name(&format!("{}.kt", &sym[..sym.len() - 2]));
        let file = named.iter().find(|n| n.kind == "file" && ctx.get_nodes_in_file(&n.file_path).iter().any(|d| d.kind == "namespace" && d.qualified_name == pkg));
        branch(if file.is_some() { "jvm.facadeFile" } else { "jvm.facadeNone" });
        return Ok(file.map(|f| hit(&f.id, 0.9, "import")));
    }
    branch(if candidates.len() == 1 { "jvm.one" } else { "jvm.picked" });
    let best = if candidates.len() == 1 { candidates[0].clone() } else { super::via_import_jvm::pick_jvm_declaration(&candidates, r) };
    Ok(Some(hit(&best.id, 0.95, "import")))
}

// ---------------------------------------------------------------------------
// PHP

/// `/^(\w+)\.(\w+)$/` (no `u`): two runs of ASCII word units joined by the
/// name's one `.`; neither run holds a `.`, so the split is the only reading.
pub fn php_static_call(name: &str) -> Option<(&str, &str)> {
    let dot = name.find('.')?;
    let (a, b) = (&name[..dot], &name[dot + 1..]);
    let word = |s: &str| !s.is_empty() && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_');
    (word(a) && word(b)).then_some((a, b))
}

/// `resolvePhpImportedStaticCall`'s first refusals (the gate).
pub fn php_imported_static_call_gate(r: &Ref) -> bool {
    r.language == "php" && r.reference_kind == "calls" && php_static_call(&r.reference_name).is_some()
}

/// `s.replace(/^\\/, '')`.
fn without_leading_backslash(s: &str) -> &str {
    s.strip_prefix('\\').unwrap_or(s)
}

/// `fqn` with its last `\` as `::` (none: as it is).
fn php_qualified(fqn: &str) -> String {
    match fqn.rfind('\\') {
        None => fqn.to_string(),
        Some(k) => format!("{}::{}", &fqn[..k], &fqn[k + 1..]),
    }
}

use via_import::STATIC_MEMBER_CONTAINERS;

/// `phpOwnMethods(owner, member, context)`.
fn php_own_methods(ctx: &dyn Context, owner: &Node, member: &str) -> X<Vec<Rc<Node>>> {
    let q = format!("{}::{}", owner.qualified_name, member);
    let exact: Vec<Rc<Node>> =
        ctx.get_nodes_by_qualified_name(&q).iter().filter(|n| n.language == "php" && n.kind == "method" && n.file_path == owner.file_path).cloned().collect();
    if !exact.is_empty() {
        branch("phpOwnMethods.exact");
        return Ok(exact);
    }
    branch("phpOwnMethods.anyCase");
    let lower = |s: &str| crate::jsstring::to_lower_str(s).ok_or_else(|| "toLowerCase outside ASCII with no case tables for this Node".to_string());
    let want = lower(&q)?;
    let mut out = Vec::new();
    for n in ctx.get_nodes_in_file(&owner.file_path).iter() {
        if n.language == "php" && n.kind == "method" && lower(&n.qualified_name)? == want {
            out.push(n.clone());
        }
    }
    Ok(out)
}

/// `resolvePhpImportedStaticCall(ref, context)`: `NotMine` is `undefined`,
/// `Stop` `null`.
pub fn resolve_php_imported_static_call(ctx: &dyn Context, r: &Ref) -> X<Outcome> {
    if r.language != "php" || r.reference_kind != "calls" {
        return Ok(Outcome::NotMine);
    }
    let Some((receiver, member)) = php_static_call(&r.reference_name) else { return Ok(Outcome::NotMine) };
    let mappings = ctx.get_import_mappings(&r.file_path, &r.language);
    // `.find((i) => i.localName === receiver)`: the first bound to it (the lookup's index, in order).
    let picked = imports_bound_to(&mappings, receiver);
    let Some(imp) = picked.iter().next() else {
        branch("phpStatic.noImport");
        return Ok(Outcome::NotMine);
    };
    // `context.getFileLines?.(f) ?? context.readFile(f)?.split('\n')`: a member
    // that answers null falls through; the text is split on `\n` alone.
    let line: Option<Vec<u16>> = match ctx.get_file_lines(&r.file_path) {
        Some(Some(lines)) => js::index(lines.len(), r.line - 1.0).map(|i| lines[i].clone()),
        _ => ctx.read_file(&r.file_path).and_then(|t| {
            let pieces: Vec<&[u16]> = t.split(|&u| u == b'\n' as u16).collect();
            js::index(pieces.len(), r.line - 1.0).map(|i| pieces[i].to_vec())
        }),
    };
    if let Some(line) = line {
        if js::slice(&line, r.column, None).first() == Some(&(b'$' as u16)) {
            branch("phpStatic.variable");
            return Ok(Outcome::NotMine);
        }
    }
    let fqn = without_leading_backslash(&imp.source);
    let type_name = php_qualified(fqn);
    let owners: Vec<Rc<Node>> =
        ctx.get_nodes_by_qualified_name(&type_name).iter().filter(|n| n.language == "php" && STATIC_MEMBER_CONTAINERS.contains(&n.kind)).cloned().collect();
    if owners.len() != 1 {
        branch("phpStatic.owners");
        return Ok(Outcome::Stop);
    }
    let methods = php_own_methods(ctx, &owners[0], member)?;
    if methods.len() != 1 {
        branch("phpStatic.methods");
        return Ok(Outcome::Stop);
    }
    branch("phpStatic.result");
    Ok(Outcome::Resolved(hit(&methods[0].id, 0.95, "import")))
}

/// `/^\(\s*new\s/i` (no `u`): `(`, white space, `new` in any ASCII case, one
/// white-space unit. The run is greedy and `n` is no white space, so only the
/// whole run can be followed by `new`.
pub fn php_new_receiver(name: &[u16]) -> bool {
    if name.first() != Some(&(b'(' as u16)) {
        return false;
    }
    let mut i = 1;
    while i < name.len() && crate::jstext::is_space(name[i]) {
        i += 1;
    }
    let low = |k: usize| name.get(k).copied().filter(|&c| c < 0x80).map(|c| (c as u8).to_ascii_lowercase());
    low(i) == Some(b'n') && low(i + 1) == Some(b'e') && low(i + 2) == Some(b'w') && name.get(i + 3).is_some_and(|&c| crate::jstext::is_space(c))
}

/// `/^(.*\\[^\\.:]+)(?:\.|::)(\w+)$/.exec(name)` (no `u`): `(group1, group2)`
/// as unit ranges. `\w+$` is the name's whole trailing run of ASCII word
/// units (a separator is no word unit, so a shorter run cannot follow one);
/// the separator before it is a `.` or `::` (the `.` alternative first; one
/// unit decides); `[^\\.:]+` is the run back to the nearest `\`, `.` or `:`,
/// which must be a `\` (the run can hold none of the three, so the `\` is the
/// last one and `.*` its greedy longest prefix), and `.*` holds no line
/// terminator.
pub fn php_class_call(name: &[u16]) -> Option<((usize, usize), (usize, usize))> {
    let n = name.len();
    let word = |c: u16| c < 0x80 && ((c as u8).is_ascii_alphanumeric() || c == b'_' as u16);
    let mut p = n;
    while p > 0 && word(name[p - 1]) {
        p -= 1;
    }
    if p == n {
        return None;
    }
    let e = if p >= 1 && name[p - 1] == b'.' as u16 {
        p - 1
    } else if p >= 2 && name[p - 1] == b':' as u16 && name[p - 2] == b':' as u16 {
        p - 2
    } else {
        return None;
    };
    let stop = |c: u16| c == b'\\' as u16 || c == b'.' as u16 || c == b':' as u16;
    let mut k = e;
    while k > 0 && !stop(name[k - 1]) {
        k -= 1;
    }
    // name[k - 1] is the `\`; the run name[k..e] is not empty.
    if k == 0 || name[k - 1] != b'\\' as u16 || k == e {
        return None;
    }
    if name[..k - 1].iter().any(|&c| crate::jstext::is_line_terminator(c)) {
        return None;
    }
    Some(((0, e), (p, n)))
}

/// `resolvePhpQualifiedClassRef`'s first refusals (the gate): PHP, and either a
/// call written `Ns\Class.method` (not `(new …`) or a class-name kind whose
/// name holds a `\`.
pub fn php_qualified_class_gate(r: &Ref) -> bool {
    if r.language != "php" {
        return false;
    }
    if r.reference_kind == "calls" {
        let name = units(&r.reference_name);
        return !php_new_receiver(&name) && php_class_call(&name).is_some();
    }
    PHP_CLASS_NAME_REFS.contains(&r.reference_kind.as_str()) && r.reference_name.contains('\\')
}

/// A file's import mappings by their lower-cased local name, the first of each
/// (`find((i) => i.localName.toLowerCase() === head)` in constant time), kept as
/// a per-file memo of the context (`Context::file_memo`) beside the very list it
/// was built from: a list the context hands out anew is indexed anew. `None`
/// when a local name cannot be folded exactly here (outside ASCII with no case
/// tables): the caller loops as the reference does.
fn lower_alias_index(ctx: &dyn Context, file: &str, mappings: &Mappings) -> Option<Rc<HashMap<String, usize>>> {
    struct Kept {
        list: Mappings,
        index: Rc<HashMap<String, usize>>,
    }
    if let Some(kept) = ctx.file_memo("phpLowerAliases", file) {
        if let Some(k) = kept.downcast_ref::<Kept>() {
            if Rc::ptr_eq(&k.list, mappings) {
                return Some(k.index.clone());
            }
        }
    }
    let mut index: HashMap<String, usize> = HashMap::with_capacity(mappings.len());
    for (i, m) in mappings.iter().enumerate() {
        let lower = crate::jsstring::to_lower_str(&m.local_name)?;
        index.entry(lower).or_insert(i);
    }
    let index = Rc::new(index);
    let bytes = mappings.iter().map(|m| m.local_name.len() + 48).sum::<usize>();
    ctx.keep_file_memo("phpLowerAliases", file, Rc::new(Kept { list: mappings.clone(), index: index.clone() }), bytes);
    Some(index)
}

/// `resolvePhpQualifiedClassRef(ref, context)`.
pub fn resolve_php_qualified_class_ref(ctx: &dyn Context, r: &Ref) -> X<Outcome> {
    if r.language != "php" {
        return Ok(Outcome::NotMine);
    }
    let mut name: String = r.reference_name.clone();
    let mut member: Option<String> = None;
    if r.reference_kind == "calls" {
        let u = units(&name);
        if php_new_receiver(&u) {
            branch("phpQualified.newReceiver");
            return Ok(Outcome::NotMine);
        }
        let Some(((a, b), (c, d))) = php_class_call(&u) else { return Ok(Outcome::NotMine) };
        member = Some(st(&u[c..d])?);
        name = st(&u[a..b])?;
    } else if !PHP_CLASS_NAME_REFS.contains(&r.reference_kind.as_str()) {
        return Ok(Outcome::NotMine);
    }
    let Some(separator) = name.find('\\') else {
        branch("phpQualified.unqualified");
        return Ok(Outcome::NotMine);
    };
    let fqn: String = if separator == 0 {
        branch("phpQualified.absolute");
        name[1..].to_string()
    } else {
        // PHP matches a namespace alias without regard to case.
        let lower = |s: &str| crate::jsstring::to_lower_str(s).ok_or_else(|| "toLowerCase outside ASCII with no case tables for this Node".to_string());
        let head = lower(&name[..separator])?;
        let mappings = ctx.get_import_mappings(&r.file_path, &r.language);
        let imp: Option<&ImportMapping> = match lower_alias_index(ctx, &r.file_path, &mappings) {
            // The first mapping whose lower-cased local name is the head, by an index of the list.
            Some(index) => index.get(&head).map(|&i| &mappings[i]),
            // A local name the running Node's tables cannot fold: the reference's own loop, lazily.
            None => {
                let mut found = None;
                for i in mappings.iter() {
                    if lower(&i.local_name)? == head {
                        found = Some(i);
                        break;
                    }
                }
                found
            }
        };
        match imp {
            Some(imp) => {
                branch("phpQualified.alias");
                format!("{}{}", without_leading_backslash(&imp.source), &name[separator..])
            }
            None => {
                // `namespace App;` applies until the next namespace statement: the
                // last-starting one at or before the line, the first in the file on a tie.
                let nodes = ctx.get_nodes_in_file(&r.file_path);
                let mut best: Option<&Rc<Node>> = None;
                for n in nodes.iter() {
                    if n.kind == "namespace" && (n.start_line as f64) <= r.line && best.is_none_or(|b| n.start_line > b.start_line) {
                        best = Some(n);
                    }
                }
                match best {
                    Some(ns) => {
                        branch("phpQualified.namespace");
                        format!("{}\\{}", ns.qualified_name, name)
                    }
                    None => {
                        branch("phpQualified.global");
                        name.clone()
                    }
                }
            }
        }
    };
    let qualified_name = php_qualified(&fqn);
    let classes: Vec<Rc<Node>> =
        ctx.get_nodes_by_qualified_name(&qualified_name).iter().filter(|n| n.language == "php" && STATIC_MEMBER_CONTAINERS.contains(&n.kind)).cloned().collect();
    if classes.len() != 1 {
        branch(if r.reference_kind == "references" { "phpQualified.noClassReference" } else { "phpQualified.noClass" });
        return Ok(if r.reference_kind == "references" { Outcome::NotMine } else { Outcome::Stop });
    }
    let owner = &classes[0];
    let Some(member) = member else {
        branch("phpQualified.class");
        return Ok(Outcome::Resolved(hit(&owner.id, 0.95, "import")));
    };
    let methods = php_own_methods(ctx, owner, &member)?;
    if methods.len() != 1 {
        branch("phpQualified.inherited");
        return Ok(Outcome::NotMine);
    }
    branch("phpQualified.method");
    Ok(Outcome::Resolved(hit(&methods[0].id, 0.95, "import")))
}

// ---------------------------------------------------------------------------
// resolveTsQualifiedTypeRef

/// `resolveTsQualifiedTypeRef`'s first refusals (the gate).
pub fn ts_qualified_type_gate(r: &Ref) -> bool {
    r.reference_kind == "references" && is_esm(&r.language) && is_ts_js_file(&r.file_path)
}

/// `/[\w$]/` on one unit (no `u`).
fn word_or_dollar(c: u16) -> bool {
    c < 0x80 && ((c as u8).is_ascii_alphanumeric() || c == b'_' as u16 || c == b'$' as u16)
}

/// The reference's line: `context.getFileLines?.(f)?.[ref.line - 1] ??
/// context.readFile(f)?.split(/\r?\n/)[ref.line - 1]` (a line the first does not
/// give, absent or null, is asked of the second).
fn ref_line_crlf(ctx: &dyn Context, r: &Ref) -> Option<Vec<u16>> {
    if let Some(Some(lines)) = ctx.get_file_lines(&r.file_path) {
        if let Some(i) = js::index(lines.len(), r.line - 1.0) {
            return Some(lines[i].clone());
        }
    }
    let text = ctx.read_file(&r.file_path)?;
    let lines = super::js_super_calls::split_lines(&text);
    js::index(lines.len(), r.line - 1.0).map(|i| lines[i].clone())
}

/// `typeQualifier(ref, context)`: the names, first to last; `None` is `null`.
fn type_qualifier(ctx: &dyn Context, r: &Ref) -> X<Option<Vec<String>>> {
    let Some(line) = ref_line_crlf(ctx, r) else { return Ok(None) };
    Ok(qualifier_on_line(&line, &r.reference_name, r.column))
}

/// `typeQualifier`'s reading of its line (the step `restTypeQualifier`).
pub fn qualifier_on_line(line: &[u16], reference_name: &str, column: f64) -> Option<Vec<String>> {
    if !js::starts_with_at(line, &units(reference_name), column) {
        return None;
    }
    // `line[i]` for a number `i` (a fraction or a negative reads nothing).
    let at = |i: f64| js::index(line.len(), i).map(|k| line[k]);
    let is_blank = |i: f64| matches!(at(i), Some(c) if c == b' ' as u16 || c == b'\t' as u16);
    let mut names: Vec<String> = Vec::new();
    let mut i = column - 1.0;
    loop {
        while i >= 0.0 && is_blank(i) {
            i -= 1.0;
        }
        if at(i) != Some(b'.' as u16) {
            break;
        }
        i -= 1.0;
        while i >= 0.0 && is_blank(i) {
            i -= 1.0;
        }
        let end = i + 1.0;
        // `i` is a whole index here (it was one at the `.`).
        while i >= 0.0 && at(i).is_some_and(word_or_dollar) {
            i -= 1.0;
        }
        let name = js::slice(line, i + 1.0, Some(end));
        let name = String::from_utf16(name).ok().filter(|s| is_identifier(s));
        let Some(name) = name else { return None };
        // The reference `unshift`s each name; pushed here and turned once, so a line of n names costs n.
        names.push(name);
    }
    names.reverse();
    if names.is_empty() { None } else { Some(names) }
}

fn plain_want(is_default: bool, is_namespace: bool, exported: &str, member: Option<&str>) -> Want {
    Want { is_default, is_namespace, exported_name: exported.to_string(), member_name: member.map(str::to_string) }
}

/// `namespaceDeclaringFile(file, name, language, context, depth)`.
fn namespace_declaring_file(cx: &Cx, file: &str, name: &str, language: &str, depth: usize) -> X<Option<(String, String)>> {
    if crate::stack::exhausted() {
        return Err("the stack guard tripped".into());
    }
    if depth > super::via_import_exports::REEXPORT_MAX_DEPTH {
        return Ok(None);
    }
    let n = units(name);
    let blocks = ambient_modules::namespace_blocks(&cx.via.ambient, cx.ctx, file);
    if blocks.iter().any(|b| b.path == n || (b.path.len() > n.len() && b.path.starts_with(&n) && b.path[n.len()] == b'.' as u16)) {
        return Ok(Some((file.to_string(), name.to_string())));
    }
    let re_exports = cx.ctx.get_re_exports(file, language).unwrap_or_default();
    for rex in re_exports.iter() {
        let (source, next_name) = match rex {
            ReExport::Wildcard { source } => (source, name),
            ReExport::Named { exported_name, original_name, source } if exported_name == name => (source, original_name.as_str()),
            _ => continue,
        };
        let next = cx.rip(source, file, language)?;
        let found = match truthy(next) {
            Some(next) => namespace_declaring_file(cx, &next, next_name, language, depth + 1)?,
            None => None,
        };
        if found.is_some() {
            return Ok(found);
        }
    }
    Ok(None)
}

/// `T | null | undefined`.
enum Tri {
    Undefined,
    Null,
    Node(Rc<Node>),
}

/// `importedTypeMember(imp, path, ref, context)`.
fn imported_type_member(cx: &Cx, imp: &ImportMapping, path: &[String]) -> X<Tri> {
    let r = cx.r;
    let file = cx.rip(&imp.source, &r.file_path, &r.language)?;
    let found: Option<Rc<Node>>;
    let rest: Vec<&str>;
    if imp.is_namespace {
        let want = plain_want(false, true, &path[0], Some(&path[0]));
        found = via_import::find_imported_export(cx, &imp.source, file.as_deref(), &want)?;
        if found.is_some() && path.len() == 1 {
            branch("tsImported.namespaceExport");
            return Ok(Tri::Node(found.unwrap()));
        }
        rest = path[1..].iter().map(String::as_str).collect();
    } else {
        let want = plain_want(imp.is_default, false, if imp.is_default { "default" } else { &imp.exported_name }, None);
        found = via_import::find_imported_export(cx, &imp.source, file.as_deref(), &want)?;
        rest = path.iter().map(String::as_str).collect();
    }
    if let Some(found) = found {
        let member = if STATIC_MEMBER_CONTAINERS.contains(&found.kind) { via_import::container_member(cx, &found, &rest) } else { None };
        if let Some(m) = member {
            branch("tsImported.containerMember");
            return Ok(Tri::Node(m));
        }
        branch("tsImported.typeMemberIn");
        let mut whole: Vec<&str> = vec![found.name.as_str()];
        whole.extend(rest.iter());
        return Ok(match via_import::type_member_in(cx, &found.file_path, &[], &whole)? {
            Some(n) => Tri::Node(n),
            None => Tri::Null,
        });
    }
    // A namespace the module declares, for which the index holds no node.
    let namespace: Option<&str> = if imp.is_namespace { Some(&path[0]) } else if imp.is_default { None } else { Some(&imp.exported_name) };
    let declaring = match (truthy(file.clone()), namespace.filter(|n| !n.is_empty())) {
        (Some(f), Some(ns)) => namespace_declaring_file(cx, &f, ns, &r.language, 0)?,
        _ => None,
    };
    if let Some((dfile, dname)) = declaring {
        branch("tsImported.declaringFile");
        let mut whole: Vec<&str> = vec![dname.as_str()];
        whole.extend(rest.iter());
        return Ok(match via_import::type_member_in(cx, &dfile, &[], &whole)? {
            Some(n) => Tri::Node(n),
            None => Tri::Null,
        });
    }
    // A package from outside the repository, which it doesn't declare itself.
    let outside = truthy(file).is_none() && {
        let env = cx.env();
        ambient_modules::find_ambient_module_file(&cx.via.ambient, cx.ctx, &env, &imp.source, &r.file_path)?.is_none()
    } && cx.ctx.is_out_of_repo_import(&imp.source, &r.file_path, &r.language) == Some(true);
    branch(if outside { "tsImported.outside" } else { "tsImported.unfollowed" });
    Ok(if outside { Tri::Null } else { Tri::Undefined })
}

/// `ownTypeMember(head, path, ref, context)`.
fn own_type_member(cx: &Cx, head: &str, path: &[String]) -> X<Tri> {
    let r = cx.r;
    let blocks = ambient_modules::namespace_blocks(&cx.via.ambient, cx.ctx, &r.file_path);
    let mut scopes: Vec<Vec<Vec<u16>>> = blocks
        .iter()
        .filter(|b| ambient_modules::in_block(r.line, r.column, b.start_line, b.start_column, b.end_line, b.end_column))
        .map(|b| b.path.split(|&c| c == b'.' as u16).map(<[u16]>::to_vec).collect())
        .collect();
    // `.sort((a, b) => b.length - a.length)`: stable, longest first.
    scopes.sort_by(|a, b| b.len().cmp(&a.len()));
    scopes.push(Vec::new());
    let head_u = units(head);
    for scope in &scopes {
        let mut with_head = scope.clone();
        with_head.push(head_u.clone());
        if !via_import::has_namespace(cx, &r.file_path, &via_import::join_dots(&with_head)) && via_import::declarations_in(cx, &r.file_path, scope, head).is_empty() {
            continue;
        }
        let mut whole: Vec<&str> = vec![head];
        whole.extend(path.iter().map(String::as_str));
        return Ok(match via_import::type_member_in(cx, &r.file_path, scope, &whole)? {
            Some(n) => Tri::Node(n),
            None => Tri::Null,
        });
    }
    Ok(Tri::Undefined)
}

/// `globalTypeMember(namespace, ref, context)`.
fn global_type_member(cx: &Cx, namespace: &str) -> X<Option<Rc<Node>>> {
    let r = cx.r;
    let env = cx.env();
    let test = |f: &str| super::test_paths::is_test_file(&env, f).ok_or_else(|| "isTestFile is not exact here".to_string());
    let from_test = test(&r.file_path)?;
    let want = units(namespace);
    let mut kept: Vec<Rc<Node>> = Vec::new();
    for n in cx.ctx.get_nodes_by_name(&r.reference_name).iter() {
        if !is_ts_js_file(&n.file_path) || n.qualified_name != n.name || !via_import::MEMBER_DECLARATION_KINDS.contains(&n.kind) {
            continue;
        }
        if !from_test && test(&n.file_path)? {
            continue;
        }
        let blocks = ambient_modules::namespace_blocks(&cx.via.ambient, cx.ctx, &n.file_path);
        if via_import::innermost_block(n, &blocks).is_some_and(|b| b.global && b.path == want) {
            kept.push(n.clone());
        }
    }
    via_import::types_first(&mut kept);
    Ok(kept.into_iter().next())
}

/// `resolveTsQualifiedTypeRef(ref, context)`.
pub fn resolve_ts_qualified_type_ref(cx: &Cx) -> X<Outcome> {
    let r = cx.r;
    if !ts_qualified_type_gate(r) {
        return Ok(Outcome::NotMine);
    }
    let Some(qualifier) = type_qualifier(cx.ctx, r)? else {
        branch("tsQualified.noQualifier");
        return Ok(Outcome::NotMine);
    };
    let head = qualifier[0].clone();
    let mut path: Vec<String> = qualifier[1..].to_vec();
    path.push(r.reference_name.clone());
    let mappings = cx.ctx.get_import_mappings(&r.file_path, &r.language);
    let imp = imports_bound_to(&mappings, &head).iter().next().cloned();
    let target = match &imp {
        Some(imp) => imported_type_member(cx, imp, &path)?,
        None => {
            // `tsGlobalScope(ref.filePath, context)?.importAliases.has(head)`: the helper answers the
            // file's import aliases (null for an unreadable file), and the port asks the set.
            let aliases = cx.helper(Helper::TsGlobalScope, &Json::Str(r.file_path.clone()).to_text())?;
            let has = match aliases {
                None | Some(Json::Null) => false,
                Some(Json::Arr(names)) => names.iter().any(|n| n.as_str() == Some(head.as_str())),
                Some(_) => return Err("tsGlobalScope answered neither a list nor null".into()),
            };
            if has {
                branch("tsQualified.importAlias");
                return Ok(Outcome::NotMine);
            }
            match own_type_member(cx, &head, &path)? {
                Tri::Undefined => match global_type_member(cx, &qualifier.join("."))? {
                    Some(n) => {
                        branch("tsQualified.global");
                        Tri::Node(n)
                    }
                    None => {
                        branch("tsQualified.noGlobal");
                        Tri::Null
                    }
                },
                t => {
                    branch(if matches!(t, Tri::Node(_)) { "tsQualified.own" } else { "tsQualified.ownNone" });
                    t
                }
            }
        }
    };
    Ok(match target {
        Tri::Undefined => Outcome::NotMine,
        Tri::Null => Outcome::Stop,
        Tri::Node(n) => Outcome::Resolved(hit(&n.id, 0.9, if imp.is_some() { "import" } else { "qualified-name" })),
    })
}

// ---------------------------------------------------------------------------
// reachesAmbientModule

/// `reachesAmbientModule(ref, specifier, declaringFile, context)`.
pub fn reaches_ambient_module(cx: &Cx, specifier: &str, declaring_file: &str) -> X<bool> {
    let r = cx.r;
    let env = cx.env();
    let answers = ambient_modules::declaring_file_answers(&cx.via.ambient, cx.ctx, &env, declaring_file, &r.file_path)?;
    if answers && ambient_modules::is_in_module_block(&cx.via.ambient, cx.ctx, &env, &r.file_path, r.line, r.column, specifier)? {
        branch("reaches.inBlock");
        return Ok(true);
    }
    let mappings = cx.ctx.get_import_mappings(&r.file_path, &r.language);
    let relative = |s: &str| s.starts_with('.') || s.starts_with('/');
    // `leadsTo(source, through)`: `''` from resolveImportPath is a file (`!== null`).
    let leads_to = |source: &str, through: &dyn Fn(&str) -> bool| -> X<bool> {
        if source == specifier {
            branch("reaches.specifier");
            return Ok(answers);
        }
        if !relative(source) {
            branch("reaches.package");
            return Ok(false);
        }
        branch("reaches.relative");
        let file = cx.rip(source, &r.file_path, &r.language)?;
        Ok(match file {
            None => false,
            Some(f) => f == declaring_file || through(&f),
        })
    };
    let head = r.reference_name.split('.').next().unwrap_or("");
    let bound = imports_bound_to(&mappings, head);
    if let Some(binding) = bound.iter().next() {
        let through = |file: &str| cx.ctx.get_import_mappings(file, &r.language).iter().any(|m| m.source == specifier);
        branch("reaches.binding");
        return leads_to(&binding.source, &through);
    }
    if !LAST_NAME_KINDS.contains(&r.reference_kind.as_str()) {
        branch("reaches.notLastName");
        return Ok(false);
    }
    branch("reaches.lastName");
    for m in mappings.iter() {
        if leads_to(&m.source, &|_| false)? {
            return Ok(true);
        }
    }
    Ok(false)
}

// ---------------------------------------------------------------------------
// isBoundToOutOfRepoImport

/// `isBoundToOutOfRepoImport`'s first refusals (the gate): a name with no `::`
/// and no `.`, in Rust, Python or a language of ES modules.
pub fn bound_to_out_of_repo_gate(r: &Ref) -> bool {
    let name = &r.reference_name;
    !name.contains("::") && !name.contains('.') && (r.language == "rust" || r.language == "python" || is_esm(&r.language))
}

/// `isInPythonModulePath(file, dotted)`.
fn is_in_python_module_path(file: &str, dotted: &str) -> bool {
    let tail = format!("/{}", dotted.replace('.', "/"));
    let at = format!("/{file}");
    at.contains(&format!("{tail}/")) || at.ends_with(&format!("{tail}.py")) || at.ends_with(&format!("{tail}.pyi"))
}

/// `isPythonNameFromOutside(name, filePath, target, context)` (name-matcher.ts):
/// `target` is the target's file path, `None` for no target (`null` or `undefined`).
pub fn is_python_name_from_outside(ctx: &dyn Context, name: &str, file_path: &str, target: Option<&str>) -> X<bool> {
    if target == Some(file_path) {
        return Ok(false);
    }
    let mappings = ctx.get_import_mappings(file_path, "python");
    let bindings: Vec<&ImportMapping> =
        mappings.iter().filter(|imp| imp.local_name == name || (imp.is_namespace && imp.source.split('.').next() == Some(name))).collect();
    if bindings.is_empty() {
        branch("outOfRepo.pythonUnbound");
        return Ok(false);
    }
    branch("outOfRepo.pythonBound");
    for imp in bindings {
        if imp.source.starts_with('.') {
            return Ok(false);
        }
        // `context.resolveModuleFile?.(…) === null`: absent is `undefined`, never null.
        if super::import_path::resolve_module_file(ctx, &imp.source, file_path, "python") != Some(None) {
            return Ok(false);
        }
        if target.is_some_and(|t| is_in_python_module_path(t, &imp.source)) {
            return Ok(false);
        }
    }
    Ok(true)
}

/// `isBoundToOutOfRepoImport(ref, context, target?)`: `target` the target's file
/// path (`None`: no target).
pub fn is_bound_to_out_of_repo_import(cx: &Cx, target: Option<&str>) -> X<bool> {
    let r = cx.r;
    let name = &r.reference_name;
    if name.contains("::") || name.contains('.') {
        return Ok(false);
    }
    if r.language == "rust" {
        branch("outOfRepo.rust");
        return Ok(cx.helper(Helper::IsRustNameFromStd, "null")? == Some(Json::Bool(true)));
    }
    if r.language == "python" {
        return is_python_name_from_outside(cx.ctx, name, &r.file_path, target);
    }
    if !is_esm(&r.language) {
        return Ok(false);
    }
    let mappings = cx.ctx.get_import_mappings(&r.file_path, &r.language);
    // The loop's first mapping bound to the name decides: the lookup's index, in order.
    let picked = imports_bound_to(&mappings, name);
    if let Some(imp) = picked.iter().next() {
        if !is_external_import(cx.run, &imp.source, &r.language, true, Some(&r.file_path))? {
            branch("outOfRepo.esmInternal");
            return Ok(false);
        }
        if cx.rip(&imp.source, &r.file_path, &r.language)?.is_some() {
            branch("outOfRepo.esmResolves");
            return Ok(false);
        }
        branch("outOfRepo.esmAmbient");
        let env = cx.env();
        let want = plain_want(imp.is_default, false, &imp.exported_name, None);
        return Ok(ambient_modules::find_ambient_module_export(&cx.via.ambient, cx.ctx, &env, &imp.source, &want, r)?.is_none());
    }
    branch("outOfRepo.esmUnbound");
    Ok(false)
}

// ---------------------------------------------------------------------------
// importBindingTail

/// `importBindingTail`'s first refusals (the gate): Python with an identifier
/// for a name; a language of ES modules with an identifier, or (but for an
/// import) a direct member of one.
pub fn import_binding_tail_gate(r: &Ref) -> bool {
    if r.language == "python" {
        return is_identifier(&r.reference_name);
    }
    if !is_esm(&r.language) {
        return false;
    }
    (r.reference_kind != "imports" && member_receiver(&r.reference_name).is_some()) || is_identifier(&r.reference_name)
}

/// `projectFolderSuffixes(context)`, kept in the view's memos (`PROJECT_FOLDER_SUFFIXES`).
fn project_folder_suffixes(cx: &Cx) -> Rc<HashSet<String>> {
    if let Some(s) = cx.via.folders.borrow().as_ref() {
        return s.clone();
    }
    let mut folders: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for file in cx.ctx.get_all_files().iter() {
        // for (i = file.lastIndexOf('/'); i > 0; i = file.lastIndexOf('/', i - 1))
        let mut end = file.len();
        while let Some(i) = file[..end].rfind('/') {
            if i == 0 {
                break;
            }
            let folder = &file[..i];
            if seen.contains(folder) {
                break;
            }
            seen.insert(folder.to_string());
            folders.push(folder.to_string());
            end = i;
        }
    }
    let mut suffixes: HashSet<String> = HashSet::new();
    for folder in &folders {
        // every trailing run of folder names: from the start and after each `/`
        suffixes.insert(folder.clone());
        for (i, c) in folder.bytes().enumerate() {
            if c == b'/' {
                suffixes.insert(folder[i + 1..].to_string());
            }
        }
    }
    let s = Rc::new(suffixes);
    *cx.via.folders.borrow_mut() = Some(s.clone());
    s
}

/// `isProjectPythonModule(source, context)`.
fn is_project_python_module(cx: &Cx, source: &str) -> bool {
    if source.starts_with('.') {
        return true;
    }
    let folders = project_folder_suffixes(cx);
    let module_path = source.replace('.', "/");
    let slash = module_path.rfind('/');
    folders.contains(&module_path) || slash.is_some_and(|s| s > 0 && folders.contains(&module_path[..s]))
}

/// `pythonImportBindingTail(ref, context)`.
fn python_import_binding_tail(cx: &Cx) -> X<Option<String>> {
    let r = cx.r;
    if !is_identifier(&r.reference_name) {
        return Ok(None);
    }
    let mappings = cx.ctx.get_import_mappings(&r.file_path, "python");
    let Some(binding) = imports_bound_to(&mappings, &r.reference_name).iter().next().cloned() else {
        branch("tail.pythonUnbound");
        return Ok(None);
    };
    // isExternalImport(binding.source, 'python', context): no importing file.
    if is_external_import(cx.run, &binding.source, "python", true, None)? {
        branch("tail.pythonExternal");
        return Ok(None);
    }
    let declared: &str = if binding.is_namespace {
        &binding.source[binding.source.rfind('.').map_or(0, |k| k + 1)..]
    } else {
        &binding.exported_name
    };
    if declared == binding.local_name && (binding.is_namespace || !is_project_python_module(cx, &binding.source)) {
        branch("tail.pythonOwnName");
        return Ok(None);
    }
    branch("tail.pythonModule");
    Ok(python_module_path(&binding.source, &r.file_path).map(|p| module_tail(&p)).filter(|t| !t.is_empty()))
}

/// `localTypeBinding(receiver, ref, context, mappings)`.
fn local_type_binding(cx: &Cx, receiver: &str, mappings: &Mappings) -> X<Option<ImportMapping>> {
    if mappings.is_empty() {
        return Ok(None);
    }
    let arg = Json::Str(receiver.to_string()).to_text();
    let answer = cx.helper(Helper::InferLocalReceiverType, &arg)?.ok_or("inferLocalReceiverType answered undefined")?;
    let pair = answer.as_arr().filter(|a| a.len() == 2).ok_or("inferLocalReceiverType answered no pair")?;
    // `!type || !decl.raw`: null, undefined (crossing as null) and '' alike.
    let (Some(ty), Some(raw)) = (pair[0].as_str().filter(|s| !s.is_empty()), pair[1].as_str().filter(|s| !s.is_empty())) else { return Ok(None) };
    let name = &cx.r.reference_name;
    // `ref.referenceName.slice(receiver.length + 1)`: the receiver is ASCII.
    let after = name.get(receiver.len() + 1..).unwrap_or("");
    if array_element_type(&units(ty)).is_some() && super::js_builtins::is_js_array_method(after) {
        return Ok(None);
    }
    // decl.raw.split(/[.<[\s]/)[0]: the text before the first `.`, `<`, `[` or white space.
    let raw_u = units(raw);
    let cut = raw_u.iter().position(|&c| c == b'.' as u16 || c == b'<' as u16 || c == b'[' as u16 || crate::jstext::is_space(c)).unwrap_or(raw_u.len());
    let head = st(&raw_u[..cut])?;
    Ok(mappings.iter().find(|m| m.local_name == head).cloned())
}

/// `namesOwnConfigModule(importPath, fromFile, language, context)`.
fn names_own_config_module(cx: &Cx, import_path: &str, from_file: &str, language: &str) -> X<bool> {
    Ok(cx.ctx.is_declared_package(import_path, from_file) == Some(false) && cx.rip(import_path, from_file, language)?.is_some())
}

/// `importBindingTail(ref, context, readContext)`: `None` is `undefined`. The
/// second context is asked only through `jsReceiverTypeFile`, the host
/// helper, which the route answers through it.
pub fn import_binding_tail(cx: &Cx) -> X<Option<String>> {
    let r = cx.r;
    if r.language == "python" {
        return python_import_binding_tail(cx);
    }
    if !is_esm(&r.language) {
        return Ok(None);
    }
    let receiver = if r.reference_kind == "imports" { None } else { member_receiver(&r.reference_name) };
    let name = receiver.unwrap_or(&r.reference_name);
    if receiver.is_none() && !is_identifier(name) {
        return Ok(None);
    }
    let mappings = cx.ctx.get_import_mappings(&r.file_path, &r.language);
    let mut binding: Option<ImportMapping> = imports_bound_to(&mappings, name).iter().next().cloned();
    if binding.is_none() && receiver.is_some() && r.reference_kind == "calls" {
        let receiver = receiver.unwrap();
        let type_file = cx.helper(Helper::JsReceiverTypeFile, &Json::Str(receiver.to_string()).to_text())?;
        match type_file {
            None => {}
            Some(Json::Str(f)) if f.is_empty() => {}
            Some(Json::Str(f)) => {
                branch("tail.receiverTypeFile");
                let t = module_tail(&f);
                return Ok(if t.is_empty() { None } else { Some(t) });
            }
            Some(_) => return Err("jsReceiverTypeFile answered neither a string nor undefined".into()),
        }
        binding = local_type_binding(cx, receiver, &mappings)?;
        branch(if binding.is_some() { "tail.localType" } else { "tail.noLocalType" });
    }
    let Some(binding) = binding else {
        branch("tail.unbound");
        return Ok(None);
    };
    if is_external_import(cx.run, &binding.source, &r.language, true, Some(&r.file_path))? {
        // A monorepo app's own tsconfig alias (`#/views/…`): isExternalImport reads the root's only.
        let nearest_alias = match cx.ctx.nearest_aliases(&r.file_path) {
            None | Some(None) => false,
            Some(Some(Err(why))) => return Err(why),
            Some(Some(Ok(map))) => map.patterns.iter().any(|p| !p.prefix.is_empty() && binding.source.starts_with(&p.prefix)),
        };
        if !nearest_alias && !names_own_config_module(cx, &binding.source, &r.file_path, &r.language)? {
            branch("tail.package");
            return Ok(None);
        }
        branch(if nearest_alias { "tail.nearestAlias" } else { "tail.ownConfig" });
    }
    // `..` names a folder through the importing file's own location.
    let module_path = if binding.source.starts_with('.') {
        let dir = posix::dirname(&units(&r.file_path));
        st(&posix::join(&[&dir, &units(&binding.source)]))?
    } else {
        binding.source.clone()
    };
    let tail = module_tail(&module_path);
    if tail.is_empty() {
        branch("tail.noStem");
        return Ok(None);
    }
    if receiver.is_none() && !binding.is_default && !binding.is_namespace && binding.exported_name == binding.local_name {
        let module_file = cx.rip(&binding.source, &r.file_path, &r.language)?;
        let Some(module_file) = truthy(module_file) else {
            branch("tail.namedNoModule");
            return Ok(None);
        };
        if !cx.ctx.is_indexed_file(&module_file).unwrap_or(true) || !module_reference_keys(&module_file).contains(&tail) {
            branch("tail.namedNotKeyed");
            return Ok(None);
        }
        let want = plain_want(false, false, &binding.exported_name, None);
        if find_exported_symbol(cx, &module_file, &want, &r.language, &mut HashSet::new(), 0, MemberAnswers::After)?.is_some() {
            branch("tail.namedGiven");
            return Ok(None);
        }
        branch("tail.namedWaits");
    } else {
        branch("tail.binding");
    }
    Ok(Some(tail))
}

// ---------------------------------------------------------------------------
// moduleDefaultExport

/// `moduleDefaultExport(filePath, language, context)`.
pub fn module_default_export(cx: &Cx, file_path: &str, language: &str) -> X<Option<Rc<Node>>> {
    let want = plain_want(true, false, "default", None);
    find_exported_symbol(cx, file_path, &want, language, &mut HashSet::new(), 0, MemberAnswers::After)
}

// ---------------------------------------------------------------------------
// The routed answers

/// A function of `JSON_FORM`, by the reference's name: the JSON its route
/// form compares (`undefined` as `None`), or why it defers. `args` is the
/// JSON list the route wrote (the reference's arguments past the reference
/// and the context); `r` the hand-over (a probe for a function of no reference).
pub fn run_json(name: &str, r: &Ref, args: &Json, ctx: &dyn Context) -> X<Option<Json>> {
    let arg = |i: usize| -> X<&str> { args.as_arr().and_then(|a| a.get(i)).and_then(Json::as_str).ok_or_else(|| format!("{name}: argument {i} is no string")) };
    match name {
        "reachesAmbientModule" => {
            let (s, d) = (arg(0)?.to_string(), arg(1)?.to_string());
            with_cx(ctx, r, |cx| reaches_ambient_module(cx, &s, &d)).map(|b| Some(Json::Bool(b)))
        }
        "isBoundToOutOfRepoImport" => {
            let target = args.as_arr().and_then(|a| a.first()).and_then(|t| t.get("filePath")).and_then(Json::as_str).map(str::to_string);
            with_cx(ctx, r, |cx| is_bound_to_out_of_repo_import(cx, target.as_deref())).map(|b| Some(Json::Bool(b)))
        }
        "importBindingTail" => with_cx(ctx, r, import_binding_tail).map(|t| t.map(Json::Str)),
        "moduleDefaultExport" => {
            let (f, l) = (arg(0)?.to_string(), arg(1)?.to_string());
            with_cx(ctx, r, |cx| module_default_export(cx, &f, &l)).map(|n| {
                branch(if n.is_some() { "defaultExport.found" } else { "defaultExport.none" });
                n.map(|n| via_import::node_arg(&n))
            })
        }
        _ => super::import_rest_python::run_json(name, args, ctx),
    }
}

/// The matchers of the reference form, as `run` numbers them.
pub fn run_matcher(name: &str, r: &Ref, ctx: &dyn Context) -> Outcome {
    let answer: X<Outcome> = match name {
        "resolveJvmImport" => resolve_jvm_import(ctx, r).map(|o| o.map_or(Outcome::Stop, Outcome::Resolved)),
        "resolvePhpImportedStaticCall" => resolve_php_imported_static_call(ctx, r),
        "resolvePhpQualifiedClassRef" => resolve_php_qualified_class_ref(ctx, r),
        "resolveTsQualifiedTypeRef" => {
            if !ts_qualified_type_gate(r) {
                Ok(Outcome::NotMine)
            } else {
                with_cx(ctx, r, resolve_ts_qualified_type_ref)
            }
        }
        _ => Err(format!("no matcher {name}")),
    };
    answer.unwrap_or_else(Outcome::Defer)
}

/// Test support: the small pure ones and the hand-written readers alone
/// (`debugResolveStep`), each answer as JSON; `None` for a name not this module's.
pub fn debug_step(name: &str, text: &str, arg: &str) -> Option<Result<String, String>> {
    let q = |s: &str| String::from_utf16_lossy(&crate::jsstring::json_stringify(&units(s)));
    let qu = |u: &[u16]| String::from_utf16_lossy(&crate::jsstring::json_stringify(u));
    let b = |x: bool| if x { "true".to_string() } else { "false".to_string() };
    let u = units(text);
    Some(Ok(match name {
        "restIdentifier" => b(is_identifier(text)),
        "restModuleBindingName" => b(is_module_binding_name(text)),
        "restJsFamilyFile" => b(super::via_import_exports::is_js_family_file(text)),
        "restMemberReceiver" => member_receiver(text).map_or("null".into(), q),
        "restTsJsFile" => b(is_ts_js_file(text)),
        "restArrayElementType" => array_element_type(&u).map_or("null".into(), qu),
        "restPhpStaticCall" => php_static_call(text).map_or("null".into(), |(a, c)| format!("[{},{}]", q(a), q(c))),
        "restPhpNewReceiver" => b(php_new_receiver(&u)),
        "restPhpClassCall" => php_class_call(&u).map_or("null".into(), |((a, b2), (c, d))| format!("[{},{}]", qu(&u[a..b2]), qu(&u[c..d]))),
        "restModuleTail" => q(&module_tail(text)),
        "restModuleReferenceKeys" => format!("[{}]", module_reference_keys(text).iter().map(|k| q(k)).collect::<Vec<_>>().join(",")),
        "restPythonModulePath" => python_module_path(text, arg).map_or("null".into(), |p| q(&p)),
        "restInPythonModulePath" => b(is_in_python_module_path(text, arg)),
        "restLuaRequireRef" | "restJvmImportGate" | "restPhpStaticCallGate" | "restPhpQualifiedClassGate" | "restTsQualifiedTypeGate"
        | "restBoundToOutOfRepoGate" | "restImportBindingTailGate" => {
            // `text`: a reference as JSON.
            let r = match super::json::parse(text).and_then(|j| super::data_context::ref_from_json(&j)) {
                Ok(r) => r,
                Err(e) => return Some(Err(e)),
            };
            b(match name {
                "restLuaRequireRef" => is_lua_require_ref(&r),
                "restJvmImportGate" => jvm_import_gate(&r),
                "restPhpStaticCallGate" => php_imported_static_call_gate(&r),
                "restPhpQualifiedClassGate" => php_qualified_class_gate(&r),
                "restTsQualifiedTypeGate" => ts_qualified_type_gate(&r),
                "restBoundToOutOfRepoGate" => bound_to_out_of_repo_gate(&r),
                _ => import_binding_tail_gate(&r),
            })
        }
        "restSha1" => super::import_rest_python::sha1_hex(text.as_bytes()),
        "restTypeQualifier" => {
            // `text`: the line; `arg`: `[referenceName, column]` as JSON.
            let j = match super::json::parse(arg) {
                Ok(j) => j,
                Err(e) => return Some(Err(e)),
            };
            let name = j.as_arr().and_then(|a| a.first()).and_then(Json::as_str).unwrap_or("").to_string();
            let column = j.as_arr().and_then(|a| a.get(1)).and_then(Json::as_f64).unwrap_or(f64::NAN);
            match qualifier_on_line(&u, &name, column) {
                None => "null".into(),
                Some(names) => format!("[{}]", names.iter().map(|n| q(n)).collect::<Vec<_>>().join(",")),
            }
        }
        _ => return super::import_rest_python::debug_step(name, text, arg),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        units(s)
    }

    #[test]
    fn identifiers_and_receivers() {
        assert!(is_identifier("a$_1"));
        assert!(!is_identifier("1a"));
        assert!(!is_identifier(""));
        assert!(!is_identifier("é"));
        assert_eq!(member_receiver("store.get"), Some("store"));
        assert_eq!(member_receiver("a.b.c"), None);
        assert_eq!(member_receiver("a."), None);
        assert_eq!(member_receiver(".a"), None);
    }

    #[test]
    fn ts_js_files() {
        for yes in ["a.ts", "a.TSX", "a.mjs", "a.cJs", "a.jsx", ".ts", "x/a.Mts"] {
            assert!(is_ts_js_file(yes), "{yes}");
        }
        for no in ["a.d", "ats", "a.tsxx", "a.xts", "a.mmts", "a.s", "ts", "a.vue", "a.mts.x"] {
            assert!(!is_ts_js_file(no), "{no}");
        }
    }

    #[test]
    fn array_element_types() {
        let a = |s: &str| array_element_type(&u(s)).map(|g| String::from_utf16(g).unwrap());
        assert_eq!(a("Item[]").as_deref(), Some("Item"));
        assert_eq!(a("Item [ ]").as_deref(), Some("Item"));
        assert_eq!(a(" []").as_deref(), Some(" "));
        assert_eq!(a("[]"), None);
        assert_eq!(a("a\n[]").as_deref(), Some("a"));
        assert_eq!(a("a\nb[]"), None);
        assert_eq!(a("a[]x"), None);
        assert_eq!(a("[][]").as_deref(), Some("[]"));
    }

    #[test]
    fn php_patterns() {
        let c = |s: &str| php_class_call(&u(s)).map(|((a, b), (x, y))| (s[a..b].to_string(), s[x..y].to_string()));
        assert_eq!(c("Field\\FirstName.make"), Some(("Field\\FirstName".into(), "make".into())));
        assert_eq!(c("\\A\\B::make"), Some(("\\A\\B".into(), "make".into())));
        assert_eq!(c("A\\B.c.d"), None);
        assert_eq!(c("A\\.d"), None);
        assert_eq!(c("AB.d"), None);
        assert_eq!(c("a\nb\\C.d"), None);
        assert_eq!(c("a\\b\nc.d"), Some(("a\\b\nc".into(), "d".into())));
        assert_eq!(c("a\\b:c"), None);
        assert!(php_new_receiver(&u("( new X")));
        assert!(php_new_receiver(&u("(NEW\tX")));
        assert!(!php_new_receiver(&u("(newX")));
        assert_eq!(php_static_call("A.b"), Some(("A", "b")));
        assert_eq!(php_static_call("A.b.c"), None);
    }

    #[test]
    fn type_qualifiers() {
        let q = |line: &str, name: &str, col: f64| qualifier_on_line(&u(line), name, col);
        assert_eq!(q("  x: A.B.C;", "C", 9.0), Some(vec!["A".to_string(), "B".to_string()]));
        assert_eq!(q("x: A .\tC", "C", 7.0), Some(vec!["A".to_string()]));
        assert_eq!(q("x: A.C", "C", 5.5), None);
        assert_eq!(q("x: 1A.C", "C", 6.0), None);
        assert_eq!(q("x: $a.C", "C", 6.0), Some(vec!["$a".to_string()]));
        assert_eq!(q("C", "C", 0.0), None);
        // A lone surrogate before the qualifier is no part of a name.
        let mut line = u("x: ");
        line.push(0xD800);
        line.extend(u("A.C"));
        assert_eq!(qualifier_on_line(&line, "C", 6.0), Some(vec!["A".to_string()]));
        line[4] = 0xD800;
        assert_eq!(qualifier_on_line(&line, "C", 6.0), None);
    }

    #[test]
    fn tails_and_keys() {
        assert_eq!(module_tail("./pages/Team"), "module:Team");
        assert_eq!(module_tail("a/b.dart"), "module:b");
        assert_eq!(module_tail(".."), "");
        assert_eq!(module_tail("a/"), "module:a");
        assert_eq!(module_tail("a/.eslintrc.js"), "module:.eslintrc");
        assert_eq!(module_reference_keys("app/pkg/sub/__init__.py"), vec!["module:sub", "module:__init__.py", "module:__init__", "module:pkg"]);
        assert_eq!(module_reference_keys("a.ts"), vec!["module:a.ts", "module:a"]);
        assert_eq!(python_module_path("app.models", "x.py").as_deref(), Some("app/models"));
        assert_eq!(python_module_path(".models", "app/sub/views.py").as_deref(), Some("app/sub/models"));
        // The reference's comment says `..` → 'app'; `path.posix.join('app/sub', '../', '')` keeps the
        // slash `../` leaves: 'app/' (a quirk kept; moduleTail trims it).
        assert_eq!(python_module_path("..", "app/sub/views.py").as_deref(), Some("app/"));
        assert_eq!(python_module_path("..forms", "app/sub/views.py").as_deref(), Some("app/forms"));
        assert_eq!(python_module_path("...", "app/views.py"), None);
    }
}
