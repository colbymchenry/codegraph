//! Rust's module system in the kernel, part one: the leaves. The functions of
//! `name-matcher.ts` and `frameworks/cargo-workspace.ts` that call nothing not yet ported, each
//! ported statement for statement: the Cargo manifest readers (`getSection`, `extractQuotedValues`,
//! `getArrayValue`, `parseTargetPaths`, `addCrateAlias`, `cleanPath`, and the crate directory a
//! file is in, `rustCrateDirOf`); the manifest's dependencies (`rustManifestDependencies`); the
//! scanners of a Rust text (`rustUseTreeBindings`, `rustCodeBraces`, `isRustMacroBrace`,
//! `rustBlockAt`, `rustBraceDepth`, `rustHasInlineModules`, `rustAttributesBefore`); the module
//! names and keys (`rustModuleDir`, `rustModuleName`, `rustWalkKey`, `rustCfgChoice`, `rustJoin`,
//! `rustParentDir`); the readers of one line (`rustWrittenBare`, `isRustAssocBinding`,
//! `rustQualifiedSelf`, `parseRustImplHeader`, `rustImplLineAt`); the context readers
//! (`rustEnumVariants`, `declaresRustVariant`); and the constants and memos of the module
//! (docs/design/kernel-resolution.md, "Rust's module system, part one").
//!
//! **Text.** Every string is UTF-16 code units (`U`), as the reference's strings are; a lone
//! surrogate is a unit like any other, and every offset is a unit. Nothing converts a text to a
//! Rust `String` to work on it.
//!
//! **Patterns.** Each regular expression is the reference's own, run by the JavaScript regex
//! layer (`crate::jsre`, which picks the translated, regress or hand tier and is exact on units);
//! its source is beside its use in a comment. Where the reference reads a character or a
//! fixed run of them the port reads it by hand (each such loop says which pattern it stands for).
//!
//! **Memos.** The reference keeps `WeakMap<ResolutionContext, …>` constants and the module's
//! last-read slot. Here they are [`Memo`]s: a value is kept under (session, key) and dropped the
//! moment the epoch changes, as `clearCaches()` drops the reference's. Their value types are
//! defined where the function that fills them is ported; the ones this part can state are, and
//! the rest are named in [`RustMemos`].
//!
//! **Reused.** `jstext` (white space, trim, word and boundary tests, line terminators), `jspath`
//! (Node's `path.posix` basename, dirname, join), `jsre` (every regular expression), `strip`
//! (the debug step's input and output: JSON text of units, the `json:` and `time:` forms), `node`
//! and `data_context` (the context functions read a `DataContext` built from JSON), and the
//! context trait (`context::Context`).
//!
//! Quirks kept, each the reference's: `getSection` splits on `\n` only and keeps every `\r`;
//! `parseTargetPaths` and the manifest readers split on `\r?\n`; `#.*$` removes a comment only
//! when no line terminator follows its `#`; `extractQuotedValues` drops an empty value after a
//! trim; `getArrayValue` answers the first `key =` even when the value after it is not an array
//! (then null); `rustCodeBraces` reads a `"` string to its unescaped closer and a raw string to
//! its quote and hashes; `rustAttributesBefore` stops at the first `#[` that is not an attribute.

use crate::jsre::{JsRegex, JsText, Match};
use crate::jspath::posix;
use crate::jstext::{is_boundary, is_space, is_word, trim};
use crate::resolve::context::{Context, Lines};
use crate::resolve::data_context::DataContext;
use crate::resolve::json;
use crate::resolve::node::Node;
use crate::preparse::ccpp::find_units;
use crate::resolve::strip::{json_ints, json_units, steps, In};
use std::cell::RefCell;
use std::collections::HashMap;
use std::hash::Hash;
use std::rc::Rc;

/// A JavaScript string: UTF-16 code units.
pub type U = Vec<u16>;

/// The ASCII literal `s` as units.
pub fn w(s: &str) -> U {
    s.encode_utf16().collect()
}

/// Whether `a` is the ASCII literal `lit` (the reference's `a === 'lit'`).
pub fn eq(a: &[u16], lit: &str) -> bool {
    a.len() == lit.len() && a.iter().zip(lit.bytes()).all(|(x, y)| *x == y as u16)
}

/// `s[i]` with JavaScript's `undefined` (None) past either end.
fn at(s: &[u16], i: i64) -> Option<u16> {
    if i >= 0 && (i as usize) < s.len() {
        Some(s[i as usize])
    } else {
        None
    }
}

/// `s.slice(a, b)` on units, for offsets that may be out of range (clamped as JavaScript clamps).
fn sl(s: &[u16], a: i64, b: i64) -> &[u16] {
    let n = s.len() as i64;
    let a = a.clamp(0, n);
    let b = b.clamp(0, n);
    if a >= b {
        &s[0..0]
    } else {
        &s[a as usize..b as usize]
    }
}

fn starts_with_units(s: &[u16], prefix: &[u16]) -> bool {
    s.len() >= prefix.len() && s[..prefix.len()] == *prefix
}

fn ends_with_unit(s: &[u16], c: char) -> bool {
    s.last().is_some_and(|&u| u == c as u16)
}

/// `s.split('\n')`.
fn split_lf(s: &[u16]) -> Vec<&[u16]> {
    s.split(|&c| c == 10).collect()
}

/// `s.split(/\r?\n/)`: a `\r` before a line feed goes with it.
pub fn split_crlf(s: &[u16]) -> Vec<&[u16]> {
    let pieces = split_lf(s);
    let last = pieces.len().saturating_sub(1);
    pieces
        .into_iter()
        .enumerate()
        .map(|(k, p)| if k < last && p.last() == Some(&13) { &p[..p.len() - 1] } else { p })
        .collect()
}

/// `s.replace(/\\/g, '/')`.
fn slash(s: &[u16]) -> U {
    s.iter().map(|&c| if c == 92 { 47 } else { c }).collect()
}

// ---------------------------------------------------------------------------
// Regular expressions: the reference's own patterns, run by the JavaScript layer.

thread_local! {
    static PATTERNS: RefCell<HashMap<(&'static str, &'static str), Rc<JsRegex>>> = RefCell::new(HashMap::new());
}

/// The compiled pattern `source` with `flags`, kept for the thread.
fn rx(source: &'static str, flags: &'static str) -> Rc<JsRegex> {
    PATTERNS.with(|p| {
        if let Some(hit) = p.borrow().get(&(source, flags)) {
            return hit.clone();
        }
        let re = Rc::new(JsRegex::new(source, flags).expect("a pattern the port writes compiles"));
        p.borrow_mut().insert((source, flags), re.clone());
        re
    })
}

/// The leftmost match of `re` in `t` at or after `from`. It builds a JsText of `t` on each call, so its cost is `t`'s length:
/// a caller that searches one long text many times builds the JsText once (`rust_mod_decls` does).
fn find(re: &JsRegex, t: &[u16], from: usize) -> Option<Match> {
    if from > t.len() {
        return None;
    }
    let text = JsText::from_units(t);
    re.find_at(&text, from, false)
}

/// Group `i` of `m` in `t`, as units (None: the group took no part).
fn group(t: &[u16], m: &Match, i: usize) -> Option<U> {
    m.get(i).map(|(a, b)| t[a..b].to_vec())
}

/// `re.test(t)` for a pattern anchored to the text (or that must match somewhere in it); the cost is `find`'s.
fn test(re: &JsRegex, t: &[u16]) -> bool {
    find(re, t, 0).is_some()
}

/// `t.replace(re, '')` for a pattern that matches at most once from its first match on: the
/// text with its leftmost match taken out, which is what `replace` with a non-global pattern does.
fn replace_first_empty(t: &[u16], re: &JsRegex) -> U {
    match find(re, t, 0) {
        Some(m) => {
            let (a, b) = m.get(0).unwrap();
            let mut out = t[..a].to_vec();
            out.extend_from_slice(&t[b..]);
            out
        }
        None => t.to_vec(),
    }
}

/// `t.replace(/#.*$/, '')`: the comment is taken out only when no line terminator follows its `#`.
fn strip_comment(t: &[u16]) -> &[u16] {
    // /#.*$/ (name-matcher.ts)
    match find(&rx(r"#.*$", ""), t, 0) {
        Some(m) => &t[..m.start()],
        None => t,
    }
}

/// `/^\[([^\]]+)\]$/` on a line: the inside of a `[…]` header, when the line is one.
fn section_header(t: &[u16]) -> bool {
    // `^\[[^\]]+\]$`: a `[`, one or more units but no `]`, a `]` that ends the text.
    t.len() >= 3 && t[0] == 91 && t[t.len() - 1] == 93 && !t[1..t.len() - 1].contains(&93)
}

// ---------------------------------------------------------------------------
// The insertion-ordered map (a JavaScript `Map` with string keys).

/// A `Map` of strings: keys kept in the order they were first set, a set on an existing key
/// keeping its place.
#[derive(Clone, Debug, Default)]
pub struct InsMap<V> {
    keys: Vec<U>,
    vals: Vec<V>,
    index: HashMap<U, usize>,
}

impl<V> InsMap<V> {
    pub fn new() -> InsMap<V> {
        InsMap { keys: Vec::new(), vals: Vec::new(), index: HashMap::new() }
    }

    /// `map.set(k, v)`.
    pub fn set(&mut self, k: &[u16], v: V) {
        match self.index.get(k) {
            Some(&i) => self.vals[i] = v,
            None => {
                self.index.insert(k.to_vec(), self.keys.len());
                self.keys.push(k.to_vec());
                self.vals.push(v);
            }
        }
    }

    pub fn get(&self, k: &[u16]) -> Option<&V> {
        self.index.get(k).map(|&i| &self.vals[i])
    }

    pub fn has(&self, k: &[u16]) -> bool {
        self.index.contains_key(k)
    }

    /// Entries in insertion order.
    pub fn entries(&self) -> impl Iterator<Item = (&U, &V)> {
        self.keys.iter().zip(self.vals.iter())
    }

    pub fn len(&self) -> usize {
        self.keys.len()
    }

    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }
}

// ---------------------------------------------------------------------------
// cargo-workspace.ts

/// `GLOB_CHARS = /[*?[\]{}!]/`.
pub fn glob_chars_test(s: &[u16]) -> bool {
    s.iter().any(|&c| c < 128 && b"*?[]{}!".contains(&(c as u8)))
}

/// `SKIP_DIRS`: the directories a glob walk does not enter.
pub fn skip_dir(name: &[u16]) -> bool {
    ["target", "node_modules", ".git", "dist", "build"].iter().any(|d| eq(name, d))
}

/// `MAX_GLOB_WALK_DEPTH`.
pub const MAX_GLOB_WALK_DEPTH: u32 = 5;

/// `getSection(content, sectionName)`: the lines after `[sectionName]` up to the next header,
/// joined with `\n`; null when the section is not there.
pub fn get_section(content: &[u16], section_name: &[u16]) -> Option<U> {
    let mut in_section = false;
    let mut section_lines: Vec<&[u16]> = Vec::new();
    let mut header = vec![91u16];
    header.extend_from_slice(section_name);
    header.push(93);
    for line in split_lf(content) {
        let trimmed = trim(line);
        if !in_section {
            if trimmed == header.as_slice() {
                in_section = true;
            }
            continue;
        }
        if section_header(trimmed) {
            break;
        }
        section_lines.push(line);
    }
    if !in_section {
        return None;
    }
    let mut out = U::new();
    for (k, l) in section_lines.iter().enumerate() {
        if k > 0 {
            out.push(10);
        }
        out.extend_from_slice(l);
    }
    Some(out)
}

/// `extractQuotedValues(valueList)`: the trimmed text of each quoted value, empty ones dropped.
/// The reference walks code points; the units of a pair are never a quote or a backslash, so
/// the walk over units answers the same.
pub fn extract_quoted_values(list: &[u16]) -> Vec<U> {
    let mut values: Vec<U> = Vec::new();
    let mut quote: Option<u16> = None;
    let mut escaped = false;
    let mut current = U::new();
    for &ch in list {
        match quote {
            None => {
                if ch == 34 || ch == 39 {
                    quote = Some(ch);
                    current.clear();
                }
            }
            Some(q) => {
                if escaped {
                    current.push(ch);
                    escaped = false;
                } else if ch == 92 {
                    escaped = true;
                } else if ch == q {
                    values.push(trim(&current).to_vec());
                    quote = None;
                    current.clear();
                } else {
                    current.push(ch);
                }
            }
        }
    }
    values.retain(|v| !v.is_empty());
    values
}

/// `getArrayValue(section, key)`: the text inside the `[…]` that `key =` opens, or null. The
/// reference's pattern is `\b<key>\b\s*=` (multiline, the key escaped), so the first place the key
/// is a whole word followed by `=` is taken, even when no array follows it (then null).
pub fn get_array_value(section: &[u16], key: &[u16]) -> Option<U> {
    let n = section.len();
    let k = key.len();
    let mut after_eq: Option<usize> = None;
    let mut p = 0usize;
    while p + k <= n {
        if section[p..p + k] == *key && is_boundary(section, p) && is_boundary(section, p + k) {
            let mut j = p + k;
            while j < n && is_space(section[j]) {
                j += 1;
            }
            if j < n && section[j] == 61 {
                after_eq = Some(j + 1);
                break;
            }
        }
        p += 1;
    }
    let mut i = after_eq?;
    while i < n && is_space(section[i]) {
        i += 1;
    }
    if i >= n || section[i] != 91 {
        return None;
    }
    i += 1;
    let start = i;
    let mut in_quote: Option<u16> = None;
    let mut escaped = false;
    let mut depth: i64 = 1;
    while i < n {
        let ch = section[i];
        if let Some(q) = in_quote {
            if escaped {
                escaped = false;
            } else if ch == 92 {
                escaped = true;
            } else if ch == q {
                in_quote = None;
            }
            i += 1;
            continue;
        }
        if ch == 34 || ch == 39 {
            in_quote = Some(ch);
            i += 1;
            continue;
        }
        if ch == 91 {
            depth += 1;
            i += 1;
            continue;
        }
        if ch == 93 {
            depth -= 1;
            if depth == 0 {
                return Some(section[start..i].to_vec());
            }
            i += 1;
            continue;
        }
        i += 1;
    }
    None
}

/// The targets a manifest names with a `path` of their own, as `parseTargetPaths` answers them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TargetPaths {
    pub lib: Option<U>,
    pub bins: Vec<U>,
    pub others: Vec<U>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Table {
    Lib,
    Bin,
    Other,
}

/// `parseTargetPaths(cargoToml)`.
pub fn parse_target_paths(cargo_toml: &[u16]) -> TargetPaths {
    // `/^path\s*=\s*["']([^"'\n]+)["']/` on a trimmed line.
    let path_line = rx(r#"^path\s*=\s*["']([^"'\n]+)["']"#, "");
    // /^\[\[(?:example|test|bench)\]\]$/ (cargo-workspace.ts)
    let other_table = rx(r"^\[\[(?:example|test|bench)\]\]$", "");
    let mut out = TargetPaths { lib: None, bins: Vec::new(), others: Vec::new() };
    let mut table: Option<Table> = None;
    for raw in split_crlf(cargo_toml) {
        let line = trim(strip_comment(raw));
        if line.first() == Some(&91) {
            table = if eq(line, "[lib]") {
                Some(Table::Lib)
            } else if eq(line, "[[bin]]") {
                Some(Table::Bin)
            } else if test(&other_table, line) {
                Some(Table::Other)
            } else {
                None
            };
            continue;
        }
        let at = match table {
            None => None,
            Some(_) => find(&path_line, line, 0).and_then(|m| group(line, &m, 1)).map(|g| slash(&g)),
        };
        let Some(at) = at else { continue };
        if at.is_empty() {
            continue;
        }
        match table {
            Some(Table::Lib) => out.lib = Some(at),
            Some(Table::Bin) => out.bins.push(at),
            Some(Table::Other) => out.others.push(at),
            None => {}
        }
    }
    out
}

/// `addCrateAlias(map, crateName, memberPath)`: the name, and its `-` as `_` when that differs.
pub fn add_crate_alias(map: &mut InsMap<U>, crate_name: &[u16], member_path: &[u16]) {
    let normalized: U = crate_name.iter().map(|&c| if c == 45 { 95 } else { c }).collect();
    map.set(crate_name, member_path.to_vec());
    if normalized != crate_name {
        map.set(&normalized, member_path.to_vec());
    }
}

/// `cleanPath(memberPath)`: backslashes as slashes, one trailing slash dropped.
pub fn clean_path(member_path: &[u16]) -> U {
    let mut out = slash(member_path);
    if ends_with_unit(&out, '/') {
        out.pop();
    }
    out
}

// ---------------------------------------------------------------------------
// Manifest dependencies (name-matcher.ts: rustManifestDependencies)

/// A Cargo manifest's dependency: the name code writes for it, the package it is, its `path`,
/// whether `workspace = true` sets it, and which table it is in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ManifestDependency {
    pub key: U,
    pub pkg: U,
    pub path: Option<U>,
    pub workspace: bool,
    pub kind: &'static str,
}

struct DepTable {
    deps: Vec<ManifestDependency>,
    index: HashMap<(&'static str, U), usize>,
}

impl DepTable {
    /// `entry(kind, name)`: the dependency for `kind` and `name`, made the first time.
    fn entry(&mut self, kind: &'static str, name: &[u16]) -> usize {
        let key: U = name.iter().map(|&c| if c == 45 { 95 } else { c }).collect();
        if let Some(&i) = self.index.get(&(kind, key.clone())) {
            return i;
        }
        self.deps.push(ManifestDependency { key: key.clone(), pkg: key.clone(), path: None, workspace: false, kind });
        let i = self.deps.len() - 1;
        self.index.insert((kind, key), i);
        i
    }

    /// `read(dep, fields)`: `package`, `path` and `workspace = true` among the fields.
    fn read(&mut self, dep: usize, fields: &[u16]) {
        // /\bpackage\s*=\s*"([^"]+)"/ (name-matcher.ts)
        if let Some(pkg) = find(&rx(r#"\bpackage\s*=\s*"([^"]+)""#, ""), fields, 0).and_then(|m| group(fields, &m, 1)) {
            self.deps[dep].pkg = pkg.iter().map(|&c| if c == 45 { 95 } else { c }).collect();
        }
        // /\bpath\s*=\s*"([^"]+)"/ (name-matcher.ts)
        if let Some(at) = find(&rx(r#"\bpath\s*=\s*"([^"]+)""#, ""), fields, 0).and_then(|m| group(fields, &m, 1)) {
            self.deps[dep].path = Some(slash(&at));
        }
        // /\bworkspace\s*=\s*true\b/ (name-matcher.ts)
        if test(&rx(r"\bworkspace\s*=\s*true\b", ""), fields) {
            self.deps[dep].workspace = true;
        }
    }
}

/// `rustManifestDependencies(text)`: a manifest's dependencies, however each is written.
pub fn rust_manifest_dependencies(text: &[u16]) -> Vec<ManifestDependency> {
    // /^\[([^\]]+)\]$/ (name-matcher.ts)
    let header = rx(r"^\[([^\]]+)\]$", "");
    // /^(?:(workspace)\.|target\..+\.)?(dev-|build-)?dependencies(?:\.([A-Za-z0-9_-]+))?$/ (name-matcher.ts)
    let table_re = rx(r"^(?:(workspace)\.|target\..+\.)?(dev-|build-)?dependencies(?:\.([A-Za-z0-9_-]+))?$", "");
    // /^"?([A-Za-z0-9_-]+)"?\s*(?:\.\s*([A-Za-z_-]+)\s*)?=\s*(.*)$/ (name-matcher.ts)
    let dep_line = rx(r#"^"?([A-Za-z0-9_-]+)"?\s*(?:\.\s*([A-Za-z_-]+)\s*)?=\s*(.*)$"#, "");
    let mut t = DepTable { deps: Vec::new(), index: HashMap::new() };
    let mut kind: Option<&'static str> = None;
    let mut table: Option<usize> = None;
    for raw in split_crlf(text) {
        let line = trim(strip_comment(raw));
        if let Some(h) = find(&header, line, 0).and_then(|m| group(line, &m, 1)) {
            let inner = trim(&h);
            let m = find(&table_re, inner, 0);
            let of: Option<&'static str> = match &m {
                None => None,
                Some(m) => {
                    if m.get(1).is_some() {
                        Some("workspace")
                    } else {
                        match m.get(2).map(|(a, b)| &inner[a..b]) {
                            Some(p) if eq(p, "dev-") => Some("dev"),
                            Some(p) if eq(p, "build-") => Some("build"),
                            _ => Some("normal"),
                        }
                    }
                }
            };
            let name = m.as_ref().and_then(|m| group(inner, m, 3));
            kind = if of.is_some() && name.is_none() { of } else { None };
            table = match (of, name) {
                (Some(of), Some(name)) => Some(t.entry(of, &name)),
                _ => None,
            };
            continue;
        }
        if let Some(dep) = table {
            t.read(dep, line);
            continue;
        }
        let Some(k) = kind else { continue };
        if let Some(m) = find(&dep_line, line, 0) {
            let name = group(line, &m, 1).unwrap_or_default();
            let fields: U = match group(line, &m, 2) {
                Some(f) => {
                    let mut v = f;
                    v.extend(w(" = "));
                    v.extend(group(line, &m, 3).unwrap_or_default());
                    v
                }
                None => group(line, &m, 3).unwrap_or_default(),
            };
            let dep = t.entry(k, &name);
            t.read(dep, &fields);
        }
    }
    t.deps
}

// ---------------------------------------------------------------------------
// Crate graph (name-matcher.ts: RustCrateGraph, rustCrateDirOf)

/// The crate graph of a project as far as `rustCrateDirOf` reads it: the directories of its crates
/// (the root package's is `''`), and the crate of each file asked about (kept, as `fileCrate`).
#[derive(Clone, Debug, Default)]
pub struct CrateGraph {
    pub crates: Vec<U>,
    pub file_crate: HashMap<U, Option<U>>,
}

/// `rustCrateDirOf(filePath, graph)`: the deepest crate directory that holds the file, the root
/// package's (`''`) when none does, or null when there is no root package.
pub fn rust_crate_dir_of(file: &[u16], graph: &mut CrateGraph) -> Option<U> {
    if let Some(hit) = graph.file_crate.get(file) {
        return hit.clone();
    }
    let mut best: Option<U> = if graph.crates.iter().any(|d| d.is_empty()) { Some(U::new()) } else { None };
    for dir in &graph.crates {
        if dir.is_empty() {
            continue;
        }
        let mut prefix = dir.clone();
        prefix.push(47);
        if starts_with_units(file, &prefix) && best.as_ref().is_none_or(|b| dir.len() > b.len()) {
            best = Some(dir.clone());
        }
    }
    graph.file_crate.insert(file.to_vec(), best.clone());
    best
}

// ---------------------------------------------------------------------------
// Module names and keys

/// `rustModuleDir(filePath)`: where a Rust file's private items are visible from.
pub fn rust_module_dir(file: &[u16]) -> U {
    let base = posix::basename(file, None);
    let dir = posix::dirname(file);
    if eq(&base, "mod.rs") || eq(&base, "lib.rs") || eq(&base, "main.rs") {
        return dir;
    }
    let stem = strip_rs(&base);
    posix::join(&[dir.as_slice(), stem.as_slice()])
}

/// `base.replace(/\.rs$/, '')`.
fn strip_rs(base: &[u16]) -> U {
    let dot_rs = w(".rs");
    if base.len() >= dot_rs.len() && base[base.len() - dot_rs.len()..] == dot_rs[..] {
        base[..base.len() - dot_rs.len()].to_vec()
    } else {
        base.to_vec()
    }
}

/// `rustModuleName(filePath)`: `src/glob.rs` is `glob`, `src/walk/mod.rs` is `walk`.
pub fn rust_module_name(file: &[u16]) -> U {
    let parts = split_slash(file);
    let last = parts[parts.len() - 1];
    let base = strip_rs(last);
    if eq(&base, "mod") || eq(&base, "lib") || eq(&base, "main") {
        if parts.len() >= 2 {
            return parts[parts.len() - 2].to_vec();
        }
    }
    base
}

fn split_slash(s: &[u16]) -> Vec<&[u16]> {
    s.split(|&c| c == 47).collect()
}

/// `rustJoin(dir, name)`: `name` under `dir`, or `name` alone at the top.
pub fn rust_join(dir: &[u16], name: &[u16]) -> U {
    if dir.is_empty() {
        return name.to_vec();
    }
    let mut out = dir.to_vec();
    out.push(47);
    out.extend_from_slice(name);
    out
}

/// `rustParentDir(p)`: `p` up to its last `/` (empty when it has none).
pub fn rust_parent_dir(p: &[u16]) -> U {
    match p.iter().rposition(|&c| c == 47) {
        Some(i) => p[..i].to_vec(),
        None => U::new(),
    }
}

/// `RUST_MODULE_ITEM_KINDS`.
pub fn is_module_item_kind(kind: &str) -> bool {
    matches!(kind, "function" | "struct" | "enum" | "union" | "type_alias" | "trait" | "constant" | "variable")
}

/// `RUST_ASSOCIATED_KINDS`.
pub fn is_associated_kind(kind: &str) -> bool {
    matches!(kind, "type_alias" | "variable" | "constant")
}

/// `RUST_STD_ROOTS`: the roots that name a crate of the standard library.
pub fn is_std_root(name: &[u16]) -> bool {
    ["std", "core", "alloc", "proc_macro"].iter().any(|r| eq(name, r))
}

/// `RUST_PRELUDE`: the names the Rust prelude puts in every module.
pub const RUST_PRELUDE: &[&str] = &[
    "Ok", "Err", "Some", "None", "Result", "Option", "Box", "Vec", "String", "Default", "Drop", "Iterator", "IntoIterator", "From", "Into", "Clone",
    "Copy", "Send", "Sync", "Sized", "ToString", "ToOwned", "PartialEq", "Eq", "PartialOrd", "Ord", "AsRef", "AsMut", "Fn", "FnMut", "FnOnce",
    "Extend", "drop",
];

/// `RUST_MOD_DECL`: `/(?:\bpub(?:\s*\([^()]*\))?\s+)?\bmod\s+(?:r#)?([A-Za-z_]\w*)\s*;/g`, the
/// matches of a text as (offset, name).
pub fn rust_mod_decls(text: &[u16]) -> Vec<(usize, U)> {
    // /(?:\bpub(?:\s*\([^()]*\))?\s+)?\bmod\s+(?:r#)?([A-Za-z_]\w*)\s*;/g (name-matcher.ts)
    let re = rx(r"(?:\bpub(?:\s*\([^()]*\))?\s+)?\bmod\s+(?:r#)?([A-Za-z_]\w*)\s*;", "g");
    let t = JsText::from_units(text);
    let mut out = Vec::new();
    let mut from = 0usize;
    while let Some(m) = re.find_at(&t, from, false) {
        let (a, b) = m.get(0).unwrap();
        out.push((a, group(text, &m, 1).unwrap_or_default()));
        from = if b > a { b } else { b + 1 };
        if from > text.len() {
            break;
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Scanners of a Rust text

/// `rustUseTreeBindings(tree)`: what one `use` tree binds, each binding as its path and its local
/// name (null for a glob). `crate::sync::{watch::{self, Receiver as Rx}, *}` binds `watch`,
/// `Rx` and globs `crate::sync`.
pub fn rust_use_tree_bindings(tree: &[u16]) -> Vec<(Vec<U>, Option<U>)> {
    // The tokens are ranges into the tree (`/(?:r#)?\$?[A-Za-z_]\w*|::|[{},*]/g`, read by hand):
    // a regex search and a copy per token cost more than the reader.
    let toks = use_tokens(tree);
    let mut r = UseReader { src: tree, toks: &toks, i: 0, out: Vec::new() };
    while r.i < toks.len() {
        let before = r.i;
        r.read(&[]);
        if r.i == before {
            r.i += 1;
        }
    }
    r.out
}

/// The tokens of a use tree as `[start, end)` ranges, the regex's matches in order.
fn use_tokens(t: &[u16]) -> Vec<(usize, usize)> {
    let n = t.len();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < n {
        let c = t[i];
        if c == 58 && i + 1 < n && t[i + 1] == 58 {
            // `::`
            out.push((i, i + 2));
            i += 2;
        } else if matches!(c, 123 | 125 | 44 | 42) {
            // `{`, `}`, `,`, `*`
            out.push((i, i + 1));
            i += 1;
        } else {
            // An identifier: `r#` first when it can be taken, then the rest; `r` alone otherwise.
            let end = if c == 114 && i + 1 < n && t[i + 1] == 35 { ident_end(t, i + 2).or_else(|| ident_end(t, i)) } else { ident_end(t, i) };
            match end {
                Some(e) => {
                    out.push((i, e));
                    i = e;
                }
                None => i += 1,
            }
        }
    }
    out
}

/// The end of `\$?[A-Za-z_]\w*` at `from`, when one starts there.
fn ident_end(t: &[u16], from: usize) -> Option<usize> {
    let n = t.len();
    let mut q = from;
    if q < n && t[q] == 36 {
        q += 1;
    }
    if q < n && (matches!(t[q], 65..=90 | 97..=122) || t[q] == 95) {
        q += 1;
        while q < n && is_word(t[q]) {
            q += 1;
        }
        Some(q)
    } else {
        None
    }
}

struct UseReader<'a> {
    src: &'a [u16],
    toks: &'a [(usize, usize)],
    i: usize,
    out: Vec<(Vec<U>, Option<U>)>,
}

impl<'a> UseReader<'a> {
    /// The text of token `i`.
    fn tok(&self, i: usize) -> Option<&'a [u16]> {
        let src: &'a [u16] = self.src;
        self.toks.get(i).map(|&(a, b)| &src[a..b])
    }

    fn is_tok(&self, i: usize, lit: &str) -> bool {
        self.tok(i).is_some_and(|t| eq(t, lit))
    }

    /// One tree under `prefix`: a path, then a `{ … }` group, a `*`, or an `as` alias.
    fn read(&mut self, prefix: &[U]) {
        let mut segs: Vec<U> = prefix.to_vec();
        while self.i < self.toks.len() {
            let Some(t) = self.tok(self.i) else { break };
            if eq(t, "::") {
                self.i += 1;
                continue;
            }
            if eq(t, "*") {
                self.i += 1;
                self.out.push((segs.clone(), None));
                return;
            }
            if eq(t, "{") {
                self.i += 1;
                while self.i < self.toks.len() && !self.is_tok(self.i, "}") {
                    let before = self.i;
                    self.read(&segs);
                    if self.is_tok(self.i, ",") || self.i == before {
                        self.i += 1;
                    }
                }
                self.i += 1;
                return;
            }
            if eq(t, ",") || eq(t, "}") || (eq(t, "as") && segs.len() > prefix.len()) {
                break;
            }
            let seg: U = if t.len() >= 2 && t[0] == 114 && t[1] == 35 { t[2..].to_vec() } else { t.to_vec() };
            segs.push(seg);
            self.i += 1;
            if !self.is_tok(self.i, "::") {
                break;
            }
        }
        if segs.len() == prefix.len() {
            return;
        }
        let mut local: Option<U> = None;
        if self.is_tok(self.i, "as") {
            local = self.tok(self.i + 1).map(|t| t.to_vec());
            self.i += 2;
        }
        // `watch::{self, …}` binds the module itself.
        if segs.last().is_some_and(|s| eq(s, "self")) {
            segs.pop();
        }
        if local.is_none() {
            local = segs.last().cloned();
        }
        if let Some(l) = local {
            if !segs.is_empty() && !eq(&l, "_") && is_ident(&l) {
                self.out.push((segs, Some(l)));
            }
        }
    }
}

/// `/^[A-Za-z_]\w*$/`.
fn is_ident(s: &[u16]) -> bool {
    match s.first() {
        Some(&c) if c < 128 && ((c as u8).is_ascii_alphabetic() || c == 95) => s[1..].iter().all(|&c| c < 128 && is_word(c)),
        _ => false,
    }
}

/// `rustCodeBraces(text)`: the offsets of the braces in code (a string's and a char's are left
/// out). The text's comments are already blanked.
pub fn rust_code_braces(text: &[u16]) -> Vec<usize> {
    // The scan `/[{}]|\b(?:b?r(#*)")|"|'/g`, read by hand: the alternatives start with different
    // units (`{`, `}`, `"`, `'`, and `b` or `r` under a word boundary), so the leftmost match is the
    // first unit that starts one. A regex search per match cost more than the scan itself.
    // `/^'(?:\\(?:u\{[0-9A-Fa-f]{1,6}\}|x[0-9A-Fa-f]{2}|.)|[^\\'\n])'/` still reads a char literal.
    let char_lit = rx(r#"^'(?:\\(?:u\{[0-9A-Fa-f]{1,6}\}|x[0-9A-Fa-f]{2}|.)|[^\\'\n])'"#, "");
    let n = text.len();
    let mut braces = Vec::new();
    let mut i = 0usize;
    while i < n {
        match text[i] {
            123 | 125 => {
                // `{` or `}`
                braces.push(i);
                i += 1;
            }
            39 => {
                // A char literal (`'{'`, `'\''`, `'\u{7f}'`); any other quote starts a lifetime or a label.
                let window = sl(text, i as i64, i as i64 + 12);
                i = match find(&char_lit, window, 0) {
                    Some(lit) => i + lit.get(0).unwrap().1,
                    None => i + 1,
                };
            }
            34 => {
                // A string: the next quote no odd run of backslashes escapes.
                let mut e: Option<usize> = find_units(text, i + 1, &[34]);
                loop {
                    let Some(end_q) = e else { break };
                    let mut slashes = 0usize;
                    while end_q > 0 && end_q >= 1 + slashes && text[end_q - 1 - slashes] == 92 {
                        slashes += 1;
                    }
                    if slashes % 2 == 0 {
                        break;
                    }
                    e = find_units(text, end_q + 1, &[34]);
                }
                i = match e {
                    Some(q) => q + 1,
                    None => n,
                };
            }
            114 | 98 => {
                // `b?r(#*)"`, under a word boundary before its first unit.
                let prev_word = i > 0 && is_word(text[i - 1]);
                let mut j = i;
                if text[j] == 98 {
                    j += 1;
                }
                let raw_start = j < n && text[j] == 114 && !prev_word;
                let hashes_from = j + 1;
                let mut k = hashes_from;
                while raw_start && k < n && text[k] == 35 {
                    k += 1;
                }
                if raw_start && k < n && text[k] == 34 {
                    // A raw string: `r#"…"#` closes only at a quote followed by as many `#`s.
                    let hashes = text[hashes_from..k].to_vec();
                    let mut close_pat = vec![34u16];
                    close_pat.extend_from_slice(&hashes);
                    let close = find_units(text, k + 1, &close_pat);
                    i = match close {
                        Some(q) => q + 1 + hashes.len(),
                        None => n,
                    };
                } else {
                    i += 1;
                }
            }
            _ => i += 1,
        }
    }
    braces
}

/// `isRustMacroBrace(text, at)`: whether the `{` at `at` opens a macro's input (`name! {`,
/// `path::name! {`, `macro_rules! name {`).
pub fn is_rust_macro_brace(text: &[u16], pos: i64) -> bool {
    let mut p = pos - 1;
    while p >= 0 && at_space(text, p) {
        p -= 1;
    }
    if at(text, p) == Some(33) {
        return true;
    }
    let mut q = p;
    while q >= 0 && at(text, q).is_some_and(is_word) {
        q -= 1;
    }
    if q == p {
        return false;
    }
    while q >= 0 && at_space(text, q) {
        q -= 1;
    }
    if at(text, q) != Some(33) {
        return false;
    }
    // `/\bmacro_rules\s*$/` on the 24 units before the `!`.
    let window = sl(text, q - 24, q);
    // /\bmacro_rules\s*$/ (name-matcher.ts)
    test(&rx(r"\bmacro_rules\s*$", ""), window)
}

fn at_space(text: &[u16], i: i64) -> bool {
    at(text, i).is_some_and(is_space)
}

/// A Rust module declared inline (`mod name { … }`), by the offsets of its braces; `parent` is
/// the index of the block it is declared in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModBlock {
    pub name: U,
    pub open: i64,
    pub close: i64,
    pub parent: Option<usize>,
}

/// `rustBlockAt(blocks, offset)`: the innermost inline module whose braces hold `offset` (its
/// index), or None for the file's top level.
pub fn rust_block_at(blocks: &[ModBlock], offset: i64) -> Option<usize> {
    let mut at_: Option<usize> = None;
    for (i, b) in blocks.iter().enumerate() {
        if b.open > offset {
            break;
        }
        if offset < b.close {
            at_ = Some(i);
        }
    }
    at_
}

/// `rustHasInlineModules(blocks, names)`: whether a file declares the inline modules `names`
/// (outermost first) nested in one another from its top level.
pub fn rust_has_inline_modules(blocks: &[ModBlock], names: &[U]) -> bool {
    (0..blocks.len()).any(|start| {
        let mut b: Option<usize> = Some(start);
        for i in (0..names.len()).rev() {
            let Some(cur) = b else { return false };
            if blocks[cur].name != names[i] {
                return false;
            }
            b = blocks[cur].parent;
        }
        b.is_none()
    })
}

/// `rustBraceDepth(code, at)`: how many braces are open at `at` in blanked code.
pub fn rust_brace_depth(code: &[u16], at: i64) -> i64 {
    let mut depth: i64 = 0;
    let upto = at.clamp(0, code.len() as i64) as usize;
    for &c in &code[..upto] {
        if c == 123 {
            depth += 1;
        } else if c == 125 && depth > 0 {
            depth -= 1;
        }
    }
    depth
}

/// `rustAttributesBefore(code, at)`: the spans of the outer attributes (`#[…]`) written right
/// before `at` in blanked code, nearest first, each as its start and end offsets.
pub fn rust_attributes_before(code: &[u16], pos: i64) -> Vec<(i64, i64)> {
    let mut spans = Vec::new();
    let mut p = pos;
    loop {
        let mut q = p - 1;
        while q >= 0 && at_space(code, q) {
            q -= 1;
        }
        if at(code, q) != Some(93) {
            break;
        }
        let mut depth: i64 = 0;
        let mut open: i64 = -1;
        let mut i = q;
        while i >= 0 {
            let c = code[i as usize];
            if c == 93 {
                depth += 1;
            } else if c == 91 {
                depth -= 1;
                if depth == 0 {
                    open = i;
                    break;
                }
            }
            i -= 1;
        }
        let mut hash = open - 1;
        while hash >= 0 && at_space(code, hash) {
            hash -= 1;
        }
        if open < 0 || at(code, hash) != Some(35) {
            break;
        }
        spans.push((hash, q + 1));
        p = hash;
    }
    spans
}

// ---------------------------------------------------------------------------
// Modules as the walk sees them

/// A Rust module, by where its items are written (`RustModule`): its file, the directory its
/// own modules live in, the open offset of its inline block (None: the file's own), whether it is
/// a crate's root, its other root, and the cfg alternatives a walk reads (`choices`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RustModule {
    pub file: U,
    pub dir: U,
    pub block: Option<i64>,
    pub root: bool,
    pub alt: Option<U>,
    pub choices: Option<Vec<RustModule>>,
}

/// `rustWalkKey(m)`: everything a lookup in a module reads of it, as a key of the walk's lookups.
pub fn rust_walk_key(m: &RustModule) -> U {
    let mut out = m.file.clone();
    out.push(0);
    out.extend_from_slice(&m.dir);
    out.push(0);
    out.extend(w(&m.block.unwrap_or(-1).to_string()));
    out.push(0);
    out.extend(w(if m.root { "1" } else { "0" }));
    out.push(0);
    out.extend(m.alt.clone().unwrap_or_default());
    out
}

/// `rustCfgChoice(mods)`: one module for the cfg alternatives `mods`, with them all as its
/// `choices` when there are several; null for none.
pub fn rust_cfg_choice(mods: Vec<RustModule>) -> Option<RustModule> {
    if mods.len() > 1 {
        let mut first = mods[0].clone();
        first.choices = Some(mods);
        Some(first)
    } else {
        mods.into_iter().next()
    }
}

// ---------------------------------------------------------------------------
// Context readers: `rustEnumVariants`, `declaresRustVariant`, `rustImplLineAt`.

/// `rustEnumVariants(e, name, context)`: the variant `name` of a Rust enum, the member written in
/// its braces (not a namesake's in the same file).
pub fn rust_enum_variants(e: &Node, name: &str, ctx: &dyn Context) -> Vec<Rc<Node>> {
    let qualified = format!("{}::{}", e.qualified_name, name);
    let named = ctx.get_nodes_in_file_named(&e.file_path, name).unwrap_or_else(|| ctx.get_nodes_in_file(&e.file_path));
    let end = if e.end_line == 0 { e.start_line } else { e.end_line };
    named
        .iter()
        .filter(|n| n.kind == "enum_member" && n.qualified_name == qualified && n.start_line >= e.start_line && n.start_line <= end)
        .cloned()
        .collect()
}

/// `declaresRustVariant(type, variant, context)`: whether `type` is a Rust enum that declares
/// `variant`.
pub fn declares_rust_variant(ty: &Node, variant: &str, ctx: &dyn Context) -> bool {
    if ty.kind != "enum" {
        return false;
    }
    let qualified = format!("{}::{}", ty.qualified_name, variant);
    let named = ctx.get_nodes_in_file_named(&ty.file_path, variant).unwrap_or_else(|| ctx.get_nodes_in_file(&ty.file_path));
    named.iter().any(|n| n.kind == "enum_member" && n.qualified_name == qualified)
}

/// The lines of a file as the reference reads them: `getFileLines` when the context gives them (shared, not
/// copied), else its text split on `/\r?\n/`, else nothing.
fn lines_of_file(file: &str, ctx: &dyn Context) -> Lines {
    match ctx.get_file_lines(file) {
        Some(Some(lines)) => lines,
        _ => std::rc::Rc::new(match ctx.read_file(file) {
            Some(text) => split_crlf(text.units()).into_iter().map(|l| l.to_vec()).collect(),
            None => Vec::new(),
        }),
    }
}

/// `rustImplLineAt(filePath, line, context)`: the line of the `impl` or `trait` header at or
/// above `line` (1-based), or 0 for none.
pub fn rust_impl_line_at(file: &str, line: i64, ctx: &dyn Context) -> i64 {
    let lines = lines_of_file(file, ctx);
    // /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(?:impl|trait)\b/ (name-matcher.ts)
    let header = rx(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(?:impl|trait)\b", "");
    // The reference's loop from `line - 1` down; a line past the file's end is empty, so it never matches.
    let mut i = (line - 1).min(lines.len() as i64 - 1);
    while i >= 0 {
        if test(&header, &lines[i as usize]) {
            return i + 1;
        }
        i -= 1;
    }
    0
}

// ---------------------------------------------------------------------------
// Readers of one line

/// `rustWrittenBare(line, name, ref)`: whether `line` writes `name` at or after `column` as a bare
/// name (not a method: no `.` right before it), `/(?<![\w$])NAME\b/` read from the column.
pub fn rust_written_bare(line: &[u16], name: &[u16], column: i64) -> bool {
    let start = column.max(0) as usize;
    let sub = if start >= line.len() { &line[line.len()..] } else { &line[start..] };
    let mut found: Option<usize> = None;
    let mut p = 0usize;
    while p + name.len() <= sub.len() {
        let before_ok = p == 0 || !(is_word(sub[p - 1]) || sub[p - 1] == 36);
        if before_ok && sub[p..p + name.len()] == *name && is_boundary(sub, p + name.len()) {
            found = Some(p);
            break;
        }
        p += 1;
    }
    let Some(p) = found else { return false };
    // `!/\.\s*$/.test(line.slice(0, column + at.index))`
    let prefix = &line[..(start + p).min(line.len())];
    let mut end = prefix.len();
    while end > 0 && is_space(prefix[end - 1]) {
        end -= 1;
    }
    !(end > 0 && prefix[end - 1] == 46)
}

/// `isRustAssocBinding(line, column, name)`: whether `name` at `column` is a trait's associated
/// type bound in that trait's arguments (`Iterator<Item = &str>`).
pub fn is_rust_assoc_binding(line: &[u16], column: i64, name: &[u16]) -> bool {
    let col = column.max(0) as usize;
    if col + name.len() > line.len() || line[col..col + name.len()] != *name {
        return false;
    }
    // `/^\s*(?:=(?![=>])|:(?!:))/` on the text after the name.
    let tail = sl(line, (col + name.len()) as i64, line.len() as i64);
    // /^\s*(?:=(?![=>])|:(?!:))/ (name-matcher.ts)
    if !test(&rx(r"^\s*(?:=(?![=>])|:(?!:))", ""), tail) {
        return false;
    }
    let mut angles: i64 = 0;
    let mut parens: i64 = 0;
    let mut i = column - 1;
    while i >= 0 {
        let c = line[i as usize];
        if c == 62 && at(line, i - 1) != Some(45) {
            angles += 1;
        } else if c == 60 {
            if angles == 0 {
                return parens == 0;
            }
            angles -= 1;
        } else if c == 41 {
            parens += 1;
        } else if c == 40 {
            if parens == 0 {
                return false;
            }
            parens -= 1;
        } else if c == 123 || c == 125 || c == 59 {
            return false;
        }
        i -= 1;
    }
    false
}

/// The qualified self a path ends in, `<T as Trait<A>>::X`: `self` and the trait (null for
/// `<T>::X`), each the last segment of its path without generics.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QualifiedSelf {
    pub self_: U,
    pub trait_: Option<U>,
}

/// `rustQualifiedSelf(before)`: the qualified self written right before `::X`, or None.
pub fn rust_qualified_self(before: &[u16]) -> Option<QualifiedSelf> {
    // `before.replace(/\s*::\s*$/, '')`
    let text = replace_first_empty(before, &rx(r"\s*::\s*$", ""));
    if !ends_with_unit(&text, '>') {
        return None;
    }
    let mut depth: i64 = 0;
    let mut open: i64 = -1;
    let mut i = text.len() as i64 - 1;
    while i >= 0 && open < 0 {
        let c = text[i as usize];
        if c == 62 && at(&text, i - 1) != Some(45) {
            depth += 1;
        } else if c == 60 {
            depth -= 1;
            if depth == 0 {
                open = i;
            }
        }
        i -= 1;
    }
    if open < 0 {
        return None;
    }
    let open = open as usize;
    // /::\s*$/ (name-matcher.ts)
    if test(&rx(r"::\s*$", ""), &text[..open]) {
        return None;
    }
    let inner = trim(&text[open + 1..text.len() - 1]).to_vec();
    let head = |part: &[u16]| -> U {
        let stripped = strip_head_prefix(part);
        let p = trim(&stripped).to_vec();
        // /((?:[A-Za-z_]\w*\s*::\s*)*)([A-Za-z_]\w*)\s*(?:<[\s\S]*)?$/ (name-matcher.ts)
        find(&rx(r"((?:[A-Za-z_]\w*\s*::\s*)*)([A-Za-z_]\w*)\s*(?:<[\s\S]*)?$", ""), &p, 0)
            .and_then(|m| group(&p, &m, 2))
            .unwrap_or_default()
    };
    // /\s+as\s+/ (name-matcher.ts)
    let as_kw = find(&rx(r"\s+as\s+", ""), &inner, 0);
    let self_ = match &as_kw {
        Some(m) => head(&inner[..m.start()]),
        None => head(&inner),
    };
    if self_.is_empty() {
        return None;
    }
    let trait_ = match &as_kw {
        Some(m) => {
            let t = head(&inner[m.get(0).unwrap().1..]);
            if t.is_empty() {
                None
            } else {
                Some(t)
            }
        }
        None => None,
    };
    Some(QualifiedSelf { self_, trait_ })
}

/// `part.replace(/^(?:&\s*(?:'\w+\s+)?(?:mut\s+)?|dyn\s+)+/, '')`: a reference or `dyn` written
/// before a type, taken off.
fn strip_head_prefix(part: &[u16]) -> U {
    // /^(?:&\s*(?:'\w+\s+)?(?:mut\s+)?|dyn\s+)+/ (name-matcher.ts)
    replace_first_empty(part, &rx(r"^(?:&\s*(?:'\w+\s+)?(?:mut\s+)?|dyn\s+)+", ""))
}

/// `RustImplHeader`: an `impl`'s trait and implementing type, as written.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RustImplHeader {
    /// The trait's name, the last segment of its path (`linked_list::Link` → `Link`).
    pub trait_: U,
    /// The type names its arguments write (`From<&'a Handle>` → `Handle`).
    pub trait_args: Vec<U>,
    /// The implementing type's name (`NonNull<Entry>` → `NonNull`).
    pub self_: U,
    /// The type names its arguments write (`Arc<Handle>` → `Handle`, `Pin<P>` → `P`).
    pub self_args: Vec<U>,
    /// The implementing type as written, path and arguments.
    pub self_text: U,
    /// The impl's own type parameters (`impl<'a, P: DerefMut>` → `P`).
    pub params: Vec<U>,
}

/// `parseRustImplHeader(text)`: `impl<'a, T> From<&'a Handle> for NonNull<Entry> where … {` as its
/// trait and type; null for an inherent impl.
pub fn parse_rust_impl_header(text: &[u16]) -> Option<RustImplHeader> {
    // `text.replace(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?impl\b/, '')`
    let mut rest: U = replace_first_empty(text, &rx(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?impl\b", ""));
    // `.replace(/\{[\s\S]*$/, '')`
    if let Some(i) = rest.iter().position(|&c| c == 123) {
        rest.truncate(i);
    }
    // `.replace(/\bwhere\b[\s\S]*$/, '')`
    if let Some(m) = find(&rx(r"\bwhere\b[\s\S]*$", ""), &rest, 0) {
        rest.truncate(m.start());
    }
    let mut rest: U = trim(&rest).to_vec();
    // The impl's own generics, `<'a, T: Into<U>>`.
    let mut params: Vec<U> = Vec::new();
    if rest.first() == Some(&60) {
        let mut depth: i64 = 0;
        let mut i: usize = 0;
        let mut from: usize = 1;
        loop {
            if i >= rest.len() {
                break;
            }
            let c = rest[i];
            if c == 60 {
                depth += 1;
            } else if c == 62 {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            } else if c == 44 && depth == 1 {
                params.push(rest[from..i].to_vec());
                from = i + 1;
            }
            i += 1;
        }
        params.push(rest[from.min(i)..i].to_vec());
        rest = trim(&rest[(i + 1).min(rest.len())..]).to_vec();
    }
    // ` for ` outside the angle brackets parts the trait from the type.
    // /^for\s/ (name-matcher.ts)
    let for_word = rx(r"^for\s", "");
    let mut depth: i64 = 0;
    let mut split: i64 = -1;
    let mut i = 0usize;
    while i < rest.len() && split < 0 {
        let c = rest[i];
        if c == 60 {
            depth += 1;
        } else if c == 62 {
            depth -= 1;
        } else if depth == 0 && is_space(c) && test(&for_word, &rest[i + 1..]) {
            split = i as i64;
        }
        i += 1;
    }
    if split < 0 {
        return None;
    }
    let split = split as usize;
    let mut trait_part: U = trim(&rest[..split]).to_vec();
    if trait_part.first() == Some(&33) {
        trait_part.remove(0);
    }
    let head = |part: &[u16]| -> U {
        let p = trim(&strip_head_prefix(part)).to_vec();
        // /([A-Za-z_]\w*)\s*(?:<|$)/ (name-matcher.ts)
        find(&rx(r"([A-Za-z_]\w*)\s*(?:<|$)", ""), &p, 0).and_then(|m| group(&p, &m, 1)).unwrap_or_default()
    };
    let args = |part: &[u16]| -> Vec<U> {
        match part.iter().position(|&c| c == 60) {
            None => Vec::new(),
            Some(open) => {
                // /(?<!['\w])([A-Za-z_]\w*)/g (name-matcher.ts)
                let re = rx(r"(?<!['\w])([A-Za-z_]\w*)", "g");
                let tail = &part[open + 1..];
                let t = JsText::from_units(tail);
                let mut out = Vec::new();
                let mut from = 0usize;
                while let Some(m) = re.find_at(&t, from, false) {
                    let (a, b) = m.get(0).unwrap();
                    let id = group(tail, &m, 1).unwrap_or_default();
                    if !eq(&id, "mut") && !eq(&id, "dyn") {
                        out.push(id);
                    }
                    from = if b > a { b } else { b + 1 };
                    if from > tail.len() {
                        break;
                    }
                }
                out
            }
        }
    };
    let open = trait_part.iter().position(|&c| c == 60);
    let self_part: U = if split + 5 <= rest.len() { rest[split + 5..].to_vec() } else { U::new() };
    let trait_head_src: U = match open {
        None => trait_part.clone(),
        Some(o) => trait_part[..o].to_vec(),
    };
    let self_args_src = strip_head_prefix(&trim(&self_part));
    let self_text: U = {
        let a = match self_part.iter().position(|&c| c == 123) {
            Some(i) => self_part[..i].to_vec(),
            None => self_part.clone(),
        };
        // /\bwhere\b[\s\S]*$/ (name-matcher.ts)
        let b = match find(&rx(r"\bwhere\b[\s\S]*$", ""), &a, 0) {
            Some(m) => a[..m.start()].to_vec(),
            None => a,
        };
        trim(&b).to_vec()
    };
    // /^\s*(?:const\s+)?([A-Za-z_]\w*)/ (name-matcher.ts)
    let param_re = rx(r"^\s*(?:const\s+)?([A-Za-z_]\w*)", "");
    let params: Vec<U> = params.iter().filter_map(|p| find(&param_re, p, 0).and_then(|m| group(p, &m, 1))).collect();
    Some(RustImplHeader {
        trait_: head(&trait_head_src),
        trait_args: args(&trait_part),
        self_: head(&self_part),
        self_args: args(&self_args_src),
        self_text,
        params,
    })
}

// ---------------------------------------------------------------------------
// The constants of the module's memos, and the memos

/// A memo the reference keeps per context (`WeakMap<ResolutionContext, …>`, dropped by
/// `clearCaches`): a value is kept under (session, key) and dropped when the epoch moves on. A
/// value kept under an earlier epoch is never given back.
#[derive(Debug, Default)]
pub struct Memo<K: Hash + Eq + Clone, V: Clone> {
    epoch: Option<u32>,
    entries: HashMap<(u32, K), V>,
}

impl<K: Hash + Eq + Clone, V: Clone> Memo<K, V> {
    pub fn new() -> Memo<K, V> {
        Memo { epoch: None, entries: HashMap::new() }
    }

    /// Move to `epoch`: what was kept under another epoch is gone.
    pub fn enter(&mut self, epoch: u32) {
        if self.epoch != Some(epoch) {
            self.entries.clear();
            self.epoch = Some(epoch);
        }
    }

    pub fn get(&mut self, session: u32, epoch: u32, key: &K) -> Option<V> {
        self.enter(epoch);
        self.entries.get(&(session, key.clone())).cloned()
    }

    pub fn put(&mut self, session: u32, epoch: u32, key: K, value: V) {
        self.enter(epoch);
        self.entries.insert((session, key), value);
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// The module's memos (the `WeakMap` constants of name-matcher.ts) held in the kernel. The value
/// types of the memos whose readers are not ported yet (RUST_USES, the last name read) are
/// defined with those readers, in parts two and three.
#[derive(Debug, Default)]
pub struct RustMemos {
    /// RUST_CRATES: the project's crates by name (a set: `Vec` in insertion order).
    pub crates: Memo<(), Vec<U>>,
    /// RUST_DEPENDENCIES: the dependency names the manifests give, less the project's own.
    pub dependencies: Memo<(), Vec<U>>,
    /// RUST_CRATE_GRAPHS.
    pub crate_graphs: Memo<(), CrateGraph>,
    /// RUST_IMPL_HEADERS: each method's `impl` header, by its text (null for an inherent impl).
    pub impl_headers: Memo<U, Option<RustImplHeader>>,
    /// RUST_SCOPED_REFS: the references matchRustUseBoundName answered from a scope, by their key.
    pub scoped_refs: Memo<U, ()>,
    /// RUST_FILES_BY_DIR: the Rust files of each directory.
    pub files_by_dir: Memo<U, Vec<U>>,
}

impl RustMemos {
    pub fn new() -> RustMemos {
        RustMemos::default()
    }
}

thread_local! {
    /// The module's memos for this thread (one kernel thread per resolver thread, as its statics).
    pub static MEMOS: RefCell<RustMemos> = RefCell::new(RustMemos::new());
}

// ---------------------------------------------------------------------------
// Debug steps (test support): one function alone, on its input, as JSON.

fn in_units(x: &In) -> Result<U, String> {
    x.units().map(|u| u.to_vec())
}

fn in_arr(x: &In) -> Result<&Vec<In>, String> {
    match x {
        In::Arr(v) => Ok(v),
        _ => Err("not a list".into()),
    }
}

fn in_num(x: &In) -> Result<i64, String> {
    match x {
        In::Num(n) => Ok(*n as i64),
        _ => Err("not a number".into()),
    }
}

fn in_str(x: &In) -> Result<String, String> {
    String::from_utf16(&in_units(x)?).map_err(|_| "a lone surrogate in a string the context reads".to_string())
}

fn json_opt_units(u: Option<&[u16]>) -> String {
    u.map_or("null".into(), json_units)
}

fn module_json(m: &RustModule) -> String {
    let mut s = format!(
        "{{\"file\":{},\"dir\":{},\"block\":{},\"root\":{}",
        json_units(&m.file),
        json_units(&m.dir),
        m.block.map_or("null".into(), |b| b.to_string()),
        m.root
    );
    if let Some(a) = &m.alt {
        s.push_str(&format!(",\"alt\":{}", json_units(a)));
    }
    if let Some(c) = &m.choices {
        s.push_str(&format!(",\"choices\":{}", json_ints(c.iter().map(module_json))));
    }
    s.push('}');
    s
}

/// The module in a step's input: `{file, dir, block (an open offset or null), root, alt?, choices?}`.
fn module_from_in(x: &In) -> Result<RustModule, String> {
    let items = in_arr(x)?;
    // The input is a list of its fields, in the canonical order: file, dir, block, root, alt, choices.
    let file = in_units(&items[0])?;
    let dir = in_units(&items[1])?;
    let block = match &items[2] {
        In::Null => None,
        other => Some(in_num(other)?),
    };
    let root = match &items[3] {
        In::Bool(b) => *b,
        _ => return Err("root is not a boolean".into()),
    };
    let alt = match items.get(4) {
        None | Some(In::Null) => None,
        Some(other) => Some(in_units(other)?),
    };
    let choices = match items.get(5) {
        None | Some(In::Null) => None,
        Some(other) => Some(in_arr(other)?.iter().map(module_from_in).collect::<Result<Vec<_>, _>>()?),
    };
    Ok(RustModule { file, dir, block, root, alt, choices })
}

/// `rustModules`: one function of the list alone, the function named by `arg`.
fn run_step(name: &str, input: &In, arg: &str) -> Option<Result<String, String>> {
    if name != "rustModules" {
        return None;
    }
    Some(run_function(arg, input))
}

fn run_function(arg: &str, input: &In) -> Result<String, String> {
    Ok(match arg {
        "GLOB_CHARS" => glob_chars_test(&in_units(input)?).to_string(),
        "SKIP_DIRS" => skip_dir(&in_units(input)?).to_string(),
        "MAX_GLOB_WALK_DEPTH" => MAX_GLOB_WALK_DEPTH.to_string(),
        "const:RUST_PRELUDE" => json_ints(RUST_PRELUDE.iter().map(|s| json_units(&w(s)))),
        "const:RUST_STD_ROOTS" => json_ints(["std", "core", "alloc", "proc_macro"].iter().map(|s| json_units(&w(s)))),
        "const:RUST_MODULE_ITEM_KINDS" => json_ints(
            ["function", "struct", "enum", "union", "type_alias", "trait", "constant", "variable"].iter().map(|s| json_units(&w(s))),
        ),
        "const:RUST_ASSOCIATED_KINDS" => json_ints(["type_alias", "variable", "constant"].iter().map(|s| json_units(&w(s)))),
        "RUST_MOD_DECL" => json_ints(
            rust_mod_decls(&in_units(input)?).into_iter().map(|(at, n)| format!("[{at},{}]", json_units(&n))),
        ),
        "getSection" => {
            let a = in_arr(input)?;
            json_opt_units(get_section(&in_units(&a[0])?, &in_units(&a[1])?).as_deref())
        }
        "extractQuotedValues" => json_ints(extract_quoted_values(&in_units(input)?).iter().map(|v| json_units(v))),
        "getArrayValue" => {
            let a = in_arr(input)?;
            json_opt_units(get_array_value(&in_units(&a[0])?, &in_units(&a[1])?).as_deref())
        }
        "parseTargetPaths" => {
            let t = parse_target_paths(&in_units(input)?);
            let mut s = format!(
                "{{\"bins\":{},\"others\":{}",
                json_ints(t.bins.iter().map(|v| json_units(v))),
                json_ints(t.others.iter().map(|v| json_units(v)))
            );
            if let Some(l) = &t.lib {
                s.push_str(&format!(",\"lib\":{}", json_units(l)));
            }
            s.push('}');
            s
        }
        "addCrateAlias" => {
            let a = in_arr(input)?;
            let mut map = InsMap::new();
            for pair in in_arr(&a[0])? {
                let kv = in_arr(pair)?;
                map.set(&in_units(&kv[0])?, in_units(&kv[1])?);
            }
            add_crate_alias(&mut map, &in_units(&a[1])?, &in_units(&a[2])?);
            json_ints(map.entries().map(|(k, v)| format!("[{},{}]", json_units(k), json_units(v))))
        }
        "cleanPath" => json_units(&clean_path(&in_units(input)?)),
        "rustModuleDir" => json_units(&rust_module_dir(&in_units(input)?)),
        "rustModuleName" => json_units(&rust_module_name(&in_units(input)?)),
        "rustManifestDependencies" => json_ints(rust_manifest_dependencies(&in_units(input)?).iter().map(|d| {
            let mut s = format!(
                "{{\"key\":{},\"pkg\":{},\"workspace\":{},\"kind\":{}",
                json_units(&d.key),
                json_units(&d.pkg),
                d.workspace,
                json_units(&w(d.kind))
            );
            if let Some(p) = &d.path {
                s.push_str(&format!(",\"path\":{}", json_units(p)));
            }
            s.push('}');
            s
        })),
        "rustCrateDirOf" => {
            let a = in_arr(input)?;
            let file = in_units(&a[0])?;
            let mut graph = CrateGraph { crates: in_arr(&a[1])?.iter().map(in_units).collect::<Result<Vec<_>, _>>()?, file_crate: HashMap::new() };
            json_opt_units(rust_crate_dir_of(&file, &mut graph).as_deref())
        }
        "rustUseTreeBindings" => json_ints(rust_use_tree_bindings(&in_units(input)?).iter().map(|(segs, local)| {
            format!("{{\"segs\":{},\"local\":{}}}", json_ints(segs.iter().map(|s| json_units(s))), json_opt_units(local.as_deref()))
        })),
        "rustCodeBraces" => json_ints(rust_code_braces(&in_units(input)?).into_iter().map(|b| b.to_string())),
        "isRustMacroBrace" => {
            let a = in_arr(input)?;
            is_rust_macro_brace(&in_units(&a[0])?, in_num(&a[1])?).to_string()
        }
        "rustBlockAt" => {
            let a = in_arr(input)?;
            let blocks = block_list(&a[0])?;
            rust_block_at(&blocks, in_num(&a[1])?).map_or("null".into(), |i| i.to_string())
        }
        "rustJoin" => {
            let a = in_arr(input)?;
            json_units(&rust_join(&in_units(&a[0])?, &in_units(&a[1])?))
        }
        "rustParentDir" => json_units(&rust_parent_dir(&in_units(input)?)),
        "rustBraceDepth" => {
            let a = in_arr(input)?;
            rust_brace_depth(&in_units(&a[0])?, in_num(&a[1])?).to_string()
        }
        "rustHasInlineModules" => {
            let a = in_arr(input)?;
            let blocks = block_list(&a[0])?;
            let names = in_arr(&a[1])?.iter().map(in_units).collect::<Result<Vec<_>, _>>()?;
            rust_has_inline_modules(&blocks, &names).to_string()
        }
        "rustAttributesBefore" => {
            let a = in_arr(input)?;
            json_ints(rust_attributes_before(&in_units(&a[0])?, in_num(&a[1])?).into_iter().map(|(x, y)| format!("[{x},{y}]")))
        }
        "rustWalkKey" => json_units(&rust_walk_key(&module_from_in(input)?)),
        "rustCfgChoice" => {
            let mods = in_arr(input)?.iter().map(module_from_in).collect::<Result<Vec<_>, _>>()?;
            rust_cfg_choice(mods).map_or("null".into(), |m| module_json(&m))
        }
        "rustWrittenBare" => {
            let a = in_arr(input)?;
            rust_written_bare(&in_units(&a[0])?, &in_units(&a[1])?, in_num(&a[2])?).to_string()
        }
        "isRustAssocBinding" => {
            let a = in_arr(input)?;
            is_rust_assoc_binding(&in_units(&a[0])?, in_num(&a[1])?, &in_units(&a[2])?).to_string()
        }
        "rustQualifiedSelf" => match rust_qualified_self(&in_units(input)?) {
            None => "null".into(),
            Some(q) => format!("{{\"self\":{},\"trait\":{}}}", json_units(&q.self_), json_opt_units(q.trait_.as_deref())),
        },
        "parseRustImplHeader" => match parse_rust_impl_header(&in_units(input)?) {
            None => "null".into(),
            Some(h) => format!(
                "{{\"trait\":{},\"traitArgs\":{},\"self\":{},\"selfArgs\":{},\"selfText\":{},\"params\":{}}}",
                json_units(&h.trait_),
                json_ints(h.trait_args.iter().map(|s| json_units(s))),
                json_units(&h.self_),
                json_ints(h.self_args.iter().map(|s| json_units(s))),
                json_units(&h.self_text),
                json_ints(h.params.iter().map(|s| json_units(s)))
            ),
        },
        "rustImplLineAt" | "declaresRustVariant" | "rustEnumVariants" => context_step(arg, input)?,
        other => return Err(format!("no rustModules step {other}")),
    })
}

/// A list of blocks as the step's input gives them: `[{name, open, close, parent}]`, `parent` the
/// index of the block it sits in (null at the top).
fn block_list(x: &In) -> Result<Vec<ModBlock>, String> {
    in_arr(x)?
        .iter()
        .map(|b| {
            let f = in_arr(b)?;
            Ok(ModBlock {
                name: in_units(&f[0])?,
                open: in_num(&f[1])?,
                close: in_num(&f[2])?,
                parent: match &f[3] {
                    In::Null => None,
                    other => Some(in_num(other)? as usize),
                },
            })
        })
        .collect()
}

/// The context readers: the first input is the context as JSON text (`DataContext`'s form:
/// `nodes` and `files`), the rest their arguments.
fn context_step(arg: &str, input: &In) -> Result<String, String> {
    let a = in_arr(input)?;
    let text = in_str(&a[0])?;
    let ctx = DataContext::from_json(&json::parse(&text)?)?;
    let node_by_id = |id: &str| -> Result<Rc<Node>, String> { ctx.nodes.iter().find(|n| n.id == id).cloned().ok_or_else(|| format!("no node {id}")) };
    Ok(match arg {
        "rustImplLineAt" => {
            let file = in_str(&a[1])?;
            rust_impl_line_at(&file, in_num(&a[2])?, &ctx).to_string()
        }
        "declaresRustVariant" => {
            let ty = node_by_id(&in_str(&a[1])?)?;
            declares_rust_variant(&ty, &in_str(&a[2])?, &ctx).to_string()
        }
        "rustEnumVariants" => {
            let e = node_by_id(&in_str(&a[1])?)?;
            json_ints(rust_enum_variants(&e, &in_str(&a[2])?, &ctx).iter().map(|n| json_units(&w(&n.id))))
        }
        other => return Err(format!("no context step {other}")),
    })
}

/// The step `rustModules` (name, `time:`- and `json:`-prefixed forms as `strip::steps` reads them):
/// `arg` names the function, `text` is its input as JSON. Answers as JSON.
pub fn debug_step(name: &str, text: &str, arg: &str) -> Option<Result<String, String>> {
    let base = name.strip_prefix("time:").unwrap_or(name);
    let base = base.strip_prefix("json:").unwrap_or(base);
    if base != "rustModules" {
        return None;
    }
    steps(name, text, arg, run_step)
}

// ---------------------------------------------------------------------------
// Tests: the memo's epoch rule, and the parsers on the answers the reference gave (each expectation
// is the reference's own answer to the same input, read off `scripts/resolve-rust-modules-lib.mjs`).

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> U {
        w(s)
    }

    fn dep(key: &str, pkg: &str, workspace: bool, kind: &'static str, path: Option<&str>) -> ManifestDependency {
        ManifestDependency { key: u(key), pkg: u(pkg), path: path.map(u), workspace, kind }
    }

    #[test]
    fn memo_drops_what_an_earlier_epoch_kept() {
        let mut m: Memo<U, u32> = Memo::new();
        m.put(1, 1, u("a"), 7);
        assert_eq!(m.get(1, 1, &u("a")), Some(7));
        // A new epoch: the entry kept under epoch 1 is gone, for any session.
        assert_eq!(m.get(1, 2, &u("a")), None);
        assert!(m.is_empty());
        m.put(2, 2, u("b"), 9);
        assert_eq!(m.get(2, 2, &u("b")), Some(9));
    }

    #[test]
    fn module_dir_and_name_match_the_reference() {
        assert_eq!(rust_module_dir(&u("src/net.rs")), u("src/net"));
        assert_eq!(rust_module_dir(&u("src/net/mod.rs")), u("src/net"));
        assert_eq!(rust_module_dir(&u("src/lib.rs")), u("src"));
        assert_eq!(rust_module_dir(&u("src/walk/mod.rs")), u("src/walk"));
        assert_eq!(rust_module_dir(&u("main.rs")), u("."));
        assert_eq!(rust_module_name(&u("src/walk/mod.rs")), u("walk"));
        assert_eq!(rust_module_name(&u("src/glob.rs")), u("glob"));
        assert_eq!(rust_module_name(&u("main.rs")), u("main"));
        assert_eq!(rust_module_name(&u("a/lib.rs")), u("a"));
    }

    #[test]
    fn cargo_readers_match_the_reference() {
        let toml = "[package]\nname = \"a-b\"\n\n[[bin]]\npath = \"src\\\\main.rs\" # main\n[lib]\npath = 'src/lib.rs'\n[[example]]\npath = \"ex/e.rs\"\n";
        let t = parse_target_paths(&u(toml));
        assert_eq!(t.lib, Some(u("src/lib.rs")));
        assert_eq!(t.bins, vec![u("src//main.rs")]);
        assert_eq!(t.others, vec![u("ex/e.rs")]);
        assert_eq!(get_section(&u("[a]\nx=1\n[workspace]\nmembers = [\"c/*\"]\n"), &u("workspace")), Some(u("members = [\"c/*\"]\n")));
        assert_eq!(extract_quoted_values(&u("\"a\", ' b ', \"\", \"x\\\"y\"")), vec![u("a"), u("b"), u("x\"y")]);
        assert_eq!(clean_path(&u("crates\\a\\b\\")), u("crates/a/b"));
        assert_eq!(get_array_value(&u("members = [ [\"nested\"], 'it\\'s' ]"), &u("members")), Some(u(" [\"nested\"], 'it\\'s' ")));
        assert_eq!(get_array_value(&u("members = \"not\"\nmembers = [\"later\"]\n"), &u("members")), None);
    }

    #[test]
    fn braces_match_the_reference() {
        assert_eq!(rust_code_braces(&u("{ \"}\" '{' r#\"{\"# }")), vec![0, 17]);
        assert_eq!(rust_code_braces(&u("mod m { fn f() { let s = \"}\\\"{\"; } }")), vec![6, 15, 33, 35]);
        assert_eq!(rust_code_braces(&u("r##\"{\"#}\"## { x }")), vec![12, 16]);
        assert_eq!(rust_code_braces(&u("")), Vec::<usize>::new());
    }

    #[test]
    fn use_trees_match_the_reference() {
        assert_eq!(
            rust_use_tree_bindings(&u("crate::sync::{watch::{self, Receiver as Rx}, *}")),
            vec![
                (vec![u("crate"), u("sync"), u("watch")], Some(u("watch"))),
                (vec![u("crate"), u("sync"), u("watch"), u("Receiver")], Some(u("Rx"))),
                (vec![u("crate"), u("sync")], None),
            ]
        );
        assert_eq!(rust_use_tree_bindings(&u("std::fs::{self as f, File as _}")), vec![(vec![u("std"), u("fs")], Some(u("f")))]);
    }

    #[test]
    fn manifest_dependencies_match_the_reference() {
        assert_eq!(
            rust_manifest_dependencies(&u("[dependencies]\nserde = \"1\"\nfutures-util = \"0.3\"\n[dev-dependencies]\ntokio-test = { path = \"../tokio-test\" }\n")),
            vec![dep("serde", "serde", false, "normal", None), dep("futures_util", "futures_util", false, "normal", None), dep("tokio_test", "tokio_test", false, "dev", Some("../tokio-test"))]
        );
        // A key the name pattern does not read (`r#raw`), and a line before any table, make no dependency.
        assert_eq!(rust_manifest_dependencies(&u("renamed = { package = \"real-pkg\", version = \"1\" }\nrenamed-two.workspace = true\n[dependencies]\nr#raw = \"x\"\n")), vec![]);
        assert_eq!(rust_manifest_dependencies(&u("[dependencies.log]\nversion = \"0.4\"\nworkspace = true\n")), vec![dep("log", "log", true, "normal", None)]);
        // A renamed dependency is read by its package, its name written in code by its key (`-` as `_`).
        assert_eq!(
            rust_manifest_dependencies(&u("[dependencies]\nrenamed = { package = \"real-pkg\", version = \"1\" }\nother.workspace = true\n")),
            vec![dep("renamed", "real_pkg", false, "normal", None), dep("other", "other", true, "normal", None)]
        );
    }

    #[test]
    fn impl_headers_match_the_reference() {
        assert_eq!(
            parse_rust_impl_header(&u("impl<'a, T> From<&'a Handle> for NonNull<Entry> where T: X {")),
            Some(RustImplHeader {
                trait_: u("From"),
                trait_args: vec![u("Handle")],
                self_: u("NonNull"),
                self_args: vec![u("Entry")],
                self_text: u("NonNull<Entry>"),
                params: vec![u("T")],
            })
        );
        assert_eq!(parse_rust_impl_header(&u("impl Bar {")), None);
        assert_eq!(
            parse_rust_impl_header(&u("pub(crate) unsafe impl<T: Into<U>, const N: usize> !Tr<T> for Arc<Vec<T>> {")),
            Some(RustImplHeader {
                trait_: u("Tr"),
                trait_args: vec![u("T")],
                self_: u("Arc"),
                self_args: vec![u("Vec"), u("T")],
                self_text: u("Arc<Vec<T>>"),
                params: vec![u("T"), u("N")],
            })
        );
        assert_eq!(
            parse_rust_impl_header(&u("impl Trait for é<ñ> {")),
            Some(RustImplHeader { trait_: u("Trait"), trait_args: vec![], self_: vec![], self_args: vec![], self_text: u("é<ñ>"), params: vec![] })
        );
    }

    #[test]
    fn qualified_selves_match_the_reference() {
        let q = |s: &str, t: Option<&str>| Some(QualifiedSelf { self_: u(s), trait_: t.map(u) });
        assert_eq!(rust_qualified_self(&u("<T as Trait<A>>")), q("T", Some("Trait")));
        assert_eq!(rust_qualified_self(&u("Vec::<T>")), None);
        assert_eq!(rust_qualified_self(&u("<Foo as a::b::Tr>")), q("Foo", Some("Tr")));
        assert_eq!(rust_qualified_self(&u("<&mut Foo>")), q("Foo", None));
        assert_eq!(rust_qualified_self(&u("<x as >")), q("as", None));
    }

    #[test]
    fn written_names_and_bindings_match_the_reference() {
        assert!(rust_written_bare(&u("use x::Result;"), &u("Result"), 6));
        assert!(!rust_written_bare(&u("x.Result"), &u("Result"), 2));
        assert!(!rust_written_bare(&u("let v = a.Result();"), &u("Result"), 4));
        assert!(rust_written_bare(&u("fn f() -> Result<T>"), &u("Result"), 0));
        assert!(is_rust_assoc_binding(&u("Iterator<Item = &str>"), 9, &u("Item")));
        assert!(!is_rust_assoc_binding(&u("f(Item = 1)"), 2, &u("Item")));
        assert!(!is_rust_assoc_binding(&u("if a == b"), 3, &u("a")));
        assert!(!is_rust_assoc_binding(&u("<X as Y>::Item = 2"), 12, &u("Item")));
    }

    #[test]
    fn blocks_attributes_and_walk_keys_match_the_reference() {
        let blocks = vec![
            ModBlock { name: u("a"), open: 0, close: 100, parent: None },
            ModBlock { name: u("b"), open: 10, close: 20, parent: Some(0) },
        ];
        assert_eq!(rust_block_at(&blocks, 15), Some(1));
        assert_eq!(rust_block_at(&blocks, 25), Some(0));
        let flat = vec![ModBlock { name: u("a"), open: 0, close: 50, parent: None }, ModBlock { name: u("b"), open: 1, close: 40, parent: None }];
        assert!(!rust_has_inline_modules(&flat, &[u("a"), u("b")]));
        assert_eq!(rust_attributes_before(&u("#[cfg(test)]\n#[path = \"x.rs\"]\nmod t;"), 30), vec![(13, 29), (0, 12)]);
        assert_eq!(rust_attributes_before(&u("#[a] #[b]\nfn f"), 11), Vec::<(i64, i64)>::new());
        let m = RustModule { file: u("src/a.rs"), dir: u("src"), block: Some(4), root: true, alt: None, choices: None };
        assert_eq!(rust_walk_key(&m), u("src/a.rs\u{0}src\u{0}4\u{0}1\u{0}"));
        let other = RustModule { file: u("src/b.rs"), dir: u("src"), block: None, root: false, alt: None, choices: None };
        let choice = rust_cfg_choice(vec![m.clone(), other.clone()]).expect("two alternatives");
        assert_eq!(choice.file, u("src/a.rs"));
        assert_eq!(choice.choices, Some(vec![m, other]));
        assert_eq!(rust_cfg_choice(vec![]), None);
    }
}

/// The two scanners that the growth check times, each alone, on the growth inputs (run with
/// `cargo test --release bench_bare -- --ignored --nocapture`; compared with the reference on the same texts
/// by `scripts/resolve-rust-modules-proof.mjs bare`). The inputs are the growth check's own.
#[cfg(test)]
mod bench_bare {
    use super::*;

    #[test]
    #[ignore]
    fn bench_bare() {
        let block = "mod m { fn f() { let x = \"}\"; } }\n#[cfg(test)]\nuse crate::a::{b::{c, d as e}, *};\nfn g() -> r#\"{\"# {}\n";
        for lines in [500usize, 2000, 8000, 32000] {
            let mut text = String::new();
            while text.split('\n').count() < lines {
                text.push_str(block);
            }
            let units: Vec<u16> = text.encode_utf16().collect();
            let mut best = f64::MAX;
            let mut count = 0usize;
            for _ in 0..3 {
                let t0 = std::time::Instant::now();
                let r = rust_code_braces(&units);
                best = best.min(t0.elapsed().as_secs_f64() * 1000.0);
                count = r.len();
            }
            println!("BENCH rustCodeBraces lines={lines} items={count} rust_ms={best:.2}");

            let mut trees: Vec<String> = Vec::new();
            for _ in 0..lines {
                trees.push("a::{b::{c, d as e}, *}".to_string());
            }
            let tree_units: Vec<u16> = trees.join(", ").encode_utf16().collect();
            let mut best = f64::MAX;
            let mut count = 0usize;
            for _ in 0..3 {
                let t0 = std::time::Instant::now();
                let r = rust_use_tree_bindings(&tree_units);
                best = best.min(t0.elapsed().as_secs_f64() * 1000.0);
                count = r.len();
            }
            println!("BENCH rustUseTreeBindings lines={lines} items={count} rust_ms={best:.2}");
        }
    }
}

/// The per-call cost of `rustImplLineAt` does not grow with the file: the file's lines are the context's own,
/// shared, and the header it finds is near the line asked about (a header every 16 lines). Each size is timed
/// as the least of three runs of 2,000 calls, and each step must cost under twice the last (with a 5 ms floor).
/// A reader that copies the file's lines on every call grows with the file and fails this.
#[cfg(test)]
mod growth_impl_line {
    use super::*;
    use crate::resolve::json;

    #[test]
    fn rust_impl_line_at_costs_the_same_on_a_longer_file() {
        let block_lines = 16;
        let mut times: Vec<f64> = Vec::new();
        for lines in [500usize, 2_000, 8_000, 32_000] {
            let mut text = String::new();
            for i in 0..lines {
                text.push_str(if i % block_lines == 0 { "impl X {\\n" } else { "fn f() {}\\n" });
            }
            let json_text = format!("{{\"nodes\":[],\"files\":{{\"src/f.rs\":\"{text}\"}}}}");
            let ctx = DataContext::from_json(&json::parse(&json_text).expect("json")).expect("context");
            // The end of the last complete block takes the same 16 line checks at each size.
            let asked = (lines / block_lines * block_lines) as i64;
            let want = asked - block_lines as i64 + 1;
            let mut best = f64::MAX;
            for _ in 0..3 {
                let t0 = std::time::Instant::now();
                for _ in 0..2_000 {
                    assert_eq!(rust_impl_line_at("src/f.rs", asked, &ctx), want);
                }
                best = best.min(t0.elapsed().as_secs_f64() * 1000.0);
            }
            let last_header = ((lines - 1) / block_lines * block_lines + 1) as i64;
            assert_eq!(rust_impl_line_at("src/f.rs", lines as i64, &ctx), last_header);
            println!("IMPL-LINE-GROWTH lines={lines} ms_per_2000_calls={best:.3}");
            times.push(best);
        }
        for k in 1..times.len() {
            let prev = times[k - 1].max(5.0);
            assert!(times[k] < 2.0 * prev, "each step under twice the last (ms per size: {times:?})");
        }
    }
}

/// `find` builds a JsText of its text on each call. Measured, not assumed: the same search on a text of each size,
/// 2,000 calls. Printed for the record (`cargo test --release find_per_call -- --nocapture`); no step passes `find`
/// a file: its texts are a line, a header, or a window of 24 units.
#[cfg(test)]
mod find_per_call {
    use super::*;

    #[test]
    fn find_per_call() {
        let re = rx(r"\bmod\b", "");
        for lines in [500usize, 2_000, 8_000, 32_000] {
            let text: Vec<u16> = "fn f() {}\n".repeat(lines).encode_utf16().collect();
            let t0 = std::time::Instant::now();
            for _ in 0..2_000 {
                assert!(find(&re, &text, 0).is_none());
            }
            println!("FIND-PER-CALL lines={lines} ms_per_2000_calls={:.3}", t0.elapsed().as_secs_f64() * 1000.0);
        }
    }
}
