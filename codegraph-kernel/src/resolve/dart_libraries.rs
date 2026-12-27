//! `src/resolution/dart-libraries.ts`, the part `resolveViaImport` reaches
//! (`dartDirectiveFile` and its closure: `resolveDartUri`, `packagesNamed`,
//! `packageOfDir`, `pathDependencies`, `yamlPathDependencies`, `parentDir`,
//! `PUBSPEC_NAME`), statement for statement. The rest of the module (the
//! library scopes the name matcher reads) is not reached and not ported.
//!
//! The memo (`memos`, a `WeakMap` by the context object, dropped by
//! `clearDartLibraryMemos` in the resolver's `clearCaches`) is [`Memo`] (its
//! three fields this closure reads), kept beside the import resolver's memos of
//! the same view (`via_import::ViaMemos`) and dropped with them.
//!
//! `path.posix` here (the reference's line names it), so nothing differs on Windows.
//!
//! Patterns, by hand (each function's comment says how it reads):
//! `PUBSPEC_NAME` (`/^name[ \t]*:[ \t]*['"]?([A-Za-z_]\w*)/m`), the key, value,
//! flow, blank-line, indent and `path:` patterns of `yamlPathDependencies`,
//! `/(?:^|[ \t])#.*$/`, `/\\/g`, `/^[A-Za-z]:/`, `/\/+$/`, `/^[A-Za-z][\w+.-]*:/`.
//!
//! Quirks kept: a pubspec's `name` is read from the first line that starts
//! with `name` (a `\r`, U+2028 or U+2029 ends a line too, as `^` under `m`
//! reads them), quoted or not, the quote never required to close; a `path:`
//! dependency is read from a key line by line, where `split(/\r?\n/)` leaves a
//! lone `\r` inside a line and `.` stops at it (a key line holding one after
//! its colon is no key line at all); a `path:` that leaves the project, or is
//! absolute or a drive path, is skipped.

use super::context::Context;
use crate::jspath::posix;
use crate::jstext::{is_line_terminator, is_space, is_word, trim};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

fn u(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

fn st(u: &[u16]) -> Result<String, String> {
    String::from_utf16(u).map_err(|_| "a lone surrogate".to_string())
}

/// A pub package of the project: its pubspec.yaml's `name`, and the directory holding it.
#[derive(Debug, PartialEq)]
pub struct PubPackage {
    pub name: String,
    pub root: String,
}

#[derive(Default)]
pub struct Memo {
    /// `packageOfDir`: a directory → the package (shared by every directory a walk passed).
    pub package_of_dir: RefCell<HashMap<String, Option<Rc<PubPackage>>>>,
    /// `packages`: by name, every package holding an indexed `.dart` file.
    pub packages: RefCell<Option<Rc<HashMap<String, Vec<Rc<PubPackage>>>>>>,
    /// `pathDependencies`: by `root\0name`.
    pub path_dependencies: RefCell<HashMap<String, Rc<Vec<String>>>>,
}

impl Memo {
    pub fn entries(&self) -> usize {
        self.package_of_dir.borrow().len() + self.packages.borrow().as_ref().map_or(0, |p| p.len()) + self.path_dependencies.borrow().len()
    }
}

fn parent_dir(file: &str) -> &str {
    match file.rfind('/') {
        Some(k) => &file[..k],
        None => "",
    }
}

/// `PUBSPEC_NAME.exec(text)?.[1]`: the first line start (`^` under `m`: the
/// text's start or after any line terminator) followed by `name`, blanks and
/// tabs, `:`, blanks and tabs, an optional quote and an identifier. Each run is
/// greedy and followed by a unit it cannot hold, so the first reading that
/// reaches an identifier is the match.
///
/// In time proportional to the text: each line start reads `name`, two runs
/// of blanks and tabs (which end at the line's end) and the identifier, and
/// the first identifier ends the search.
pub fn pubspec_name(t: &[u16]) -> Option<Vec<u16>> {
    let blank = |c: u16| c == b' ' as u16 || c == b'\t' as u16;
    for start in 0..t.len() {
        if start > 0 && !is_line_terminator(t[start - 1]) {
            continue;
        }
        if !crate::jstext::starts_with_ascii(t, start, b"name") {
            continue;
        }
        let mut i = start + 4;
        while i < t.len() && blank(t[i]) {
            i += 1;
        }
        if t.get(i) != Some(&(b':' as u16)) {
            continue;
        }
        i += 1;
        while i < t.len() && blank(t[i]) {
            i += 1;
        }
        if matches!(t.get(i), Some(&q) if q == b'\'' as u16 || q == b'"' as u16) {
            i += 1;
        }
        if i < t.len() && (crate::jstext::is_ascii_letter(t[i]) || t[i] == b'_' as u16) {
            let mut j = i + 1;
            while j < t.len() && is_word(t[j]) {
                j += 1;
            }
            return Some(t[i..j].to_vec());
        }
    }
    None
}

/// `packageOfDir(dir, context, memo)`.
fn package_of_dir(memo: &Memo, ctx: &dyn Context, dir: &str) -> Result<Option<Rc<PubPackage>>, String> {
    let mut walked: Vec<String> = Vec::new();
    let found: Option<Rc<PubPackage>>;
    let mut d = dir.to_string();
    loop {
        if let Some(hit) = memo.package_of_dir.borrow().get(&d) {
            found = hit.clone();
            break;
        }
        walked.push(d.clone());
        let pubspec = if d.is_empty() { "pubspec.yaml".to_string() } else { format!("{d}/pubspec.yaml") };
        let name = if ctx.file_exists(&pubspec) {
            let text = ctx.read_file(&pubspec);
            let t: &[u16] = text.as_deref().map_or(&[], |t| &t[..]);
            pubspec_name(t)
        } else {
            None
        };
        if let Some(name) = name {
            // `name` is non-empty (`[A-Za-z_]` first).
            found = Some(Rc::new(PubPackage { name: st(&name)?, root: d.clone() }));
            break;
        }
        if d.is_empty() {
            found = None;
            break;
        }
        d = parent_dir(&d).to_string();
    }
    let mut m = memo.package_of_dir.borrow_mut();
    for w in walked {
        m.insert(w, found.clone());
    }
    Ok(found)
}

/// `packagesNamed(name, context, memo)`.
fn packages_named(memo: &Memo, ctx: &dyn Context, name: &str) -> Result<Vec<Rc<PubPackage>>, String> {
    let have = memo.packages.borrow().clone();
    let packages = match have {
        Some(p) => p,
        None => {
            let mut by_name: HashMap<String, Vec<Rc<PubPackage>>> = HashMap::new();
            let mut seen: Vec<*const PubPackage> = Vec::new();
            for file in ctx.get_all_files().iter() {
                if !file.ends_with(".dart") {
                    continue;
                }
                let Some(pkg) = package_of_dir(memo, ctx, parent_dir(file))? else { continue };
                // `seen` is a Set of objects: one package object per pubspec found.
                if seen.contains(&Rc::as_ptr(&pkg)) {
                    continue;
                }
                seen.push(Rc::as_ptr(&pkg));
                by_name.entry(pkg.name.clone()).or_default().push(pkg);
            }
            let p = Rc::new(by_name);
            *memo.packages.borrow_mut() = Some(p.clone());
            p
        }
    };
    Ok(packages.get(name).cloned().unwrap_or_default())
}

fn blank(c: u16) -> bool {
    c == b' ' as u16 || c == b'\t' as u16
}

/// `.replace(/(?:^|[ \t])#.*$/, '')`: the leftmost `#` at the start or after a
/// blank or tab, from which no line terminator follows (`.` holds none and `$`
/// is the end: no `m`); the match starts at that blank.
///
/// In time proportional to the value: whether a line terminator follows a
/// `#` is whether the `#` stands after the value's last one, found once.
fn strip_comment(v: &[u16]) -> Vec<u16> {
    let after_last_terminator = v.iter().rposition(|&c| is_line_terminator(c)).map_or(0, |k| k + 1);
    for p in 0..v.len() {
        let hash_at = if p == 0 && v[0] == b'#' as u16 {
            Some(0)
        } else if blank(v[p]) && v.get(p + 1) == Some(&(b'#' as u16)) {
            Some(p + 1)
        } else {
            None
        };
        if let Some(h) = hash_at {
            if h + 1 >= after_last_terminator {
                return v[..p].to_vec();
            }
            // At p = 0 the second alternative is tried too (`[ \t]#` at 0), which the `#` at 0 rules out.
        }
    }
    v.to_vec()
}

/// A `path:` value: `"([^"]*)"|'([^']*)'|(<run>)`, the run of units `rest` accepts (at least one).
fn path_value(v: &[u16], i: usize, rest: impl Fn(u16) -> bool) -> Option<Vec<u16>> {
    let q = *v.get(i)?;
    if q == b'"' as u16 || q == b'\'' as u16 {
        if let Some(close) = v[i + 1..].iter().position(|&c| c == q) {
            return Some(v[i + 1..i + 1 + close].to_vec());
        }
    }
    let mut j = i;
    while j < v.len() && rest(v[j]) {
        j += 1;
    }
    (j > i).then(|| v[i..j].to_vec())
}

/// `/[{,][ \t]*path[ \t]*:[ \t]*(?:"([^"]*)"|'([^']*)'|([^,}\s]+))/.exec(value)`.
///
/// In time proportional to the value: each `{` or `,` reads its blanks,
/// `path` and the blanks around `:` (none of which hold another `{` or `,`);
/// a quoted value found closed ends the search, and one not closed reads to the
/// value's end only for the last quote of its kind (any later one would close
/// it); an unquoted value stops at the next `,`, which the next try starts from.
pub fn flow_path(v: &[u16]) -> Option<Vec<u16>> {
    for p in 0..v.len() {
        if v[p] != b'{' as u16 && v[p] != b',' as u16 {
            continue;
        }
        let mut i = p + 1;
        while i < v.len() && blank(v[i]) {
            i += 1;
        }
        if !crate::jstext::starts_with_ascii(v, i, b"path") {
            continue;
        }
        i += 4;
        while i < v.len() && blank(v[i]) {
            i += 1;
        }
        if v.get(i) != Some(&(b':' as u16)) {
            continue;
        }
        i += 1;
        while i < v.len() && blank(v[i]) {
            i += 1;
        }
        if let Some(x) = path_value(v, i, |c| c != b',' as u16 && c != b'}' as u16 && !is_space(c)) {
            return Some(x);
        }
    }
    None
}

/// `yamlPathDependencies(text, name)`.
///
/// In time proportional to the text: the lines are split once, and each
/// line's indent, whether it is blank or a comment, and the `path:` it gives
/// are read once. A key with no value then walks the lines under it one step
/// each; the keys whose walks pass a line have indents that differ from each
/// other (a key ends the walk of every earlier key at its indent or deeper)
/// and are each shallower than the line, so a line is passed at most as many
/// times as its indent is long, and all the walks together cost at most the
/// text. (The reference reads every line again for every walk that passes it:
/// on a staircase of keys, the text to the power 1.5.)
pub fn yaml_path_dependencies(text: &[u16], name: &str) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    // `text.split(/\r?\n/)`
    let mut lines: Vec<&[u16]> = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < text.len() {
        if text[i] == b'\n' as u16 {
            let end = if i > start && text[i - 1] == b'\r' as u16 { i - 1 } else { i };
            lines.push(&text[start..end]);
            start = i + 1;
        }
        i += 1;
    }
    lines.push(&text[start..]);
    let name_u = u(name);
    // Each line's indent (`/^[ \t]*/`), and whether it is blank or a comment
    // (`/^[ \t]*(?:#.*)?$/`: nothing after the indent, or `#` with no line
    // terminator after it), read once: a key's children are then walked a line
    // at a time without reading a line again, so the whole reading is in time
    // proportional to the text and the lines the keys walk (the reference reads
    // each line again for every key it walks under, n^1.5 on a staircase of keys).
    let indents: Vec<usize> = lines.iter().map(|l| l.iter().take_while(|&&c| blank(c)).count()).collect();
    let skippable: Vec<bool> = lines
        .iter()
        .zip(&indents)
        .map(|(l, &b)| {
            let rest = &l[b..];
            rest.is_empty() || (rest[0] == b'#' as u16 && !rest.iter().any(|&c| is_line_terminator(c)))
        })
        .collect();
    let mut path_lines: Vec<Option<Option<Vec<u16>>>> = vec![None; lines.len()];
    for i in 0..lines.len() {
        let line = lines[i];
        // /^([ \t]+)(['"]?)([A-Za-z_]\w*)\2[ \t]*:(?:[ \t]+(.*))?$/
        let mut k = 0;
        while k < line.len() && blank(line[k]) {
            k += 1;
        }
        let indent = k;
        if indent == 0 {
            continue;
        }
        let quote = match line.get(k) {
            Some(&q) if q == b'\'' as u16 || q == b'"' as u16 => {
                k += 1;
                Some(q)
            }
            _ => None,
        };
        if !(k < line.len() && (crate::jstext::is_ascii_letter(line[k]) || line[k] == b'_' as u16)) {
            continue;
        }
        let key_start = k;
        k += 1;
        while k < line.len() && is_word(line[k]) {
            k += 1;
        }
        let key = &line[key_start..k];
        if let Some(q) = quote {
            if line.get(k) != Some(&q) {
                continue;
            }
            k += 1;
        }
        while k < line.len() && blank(line[k]) {
            k += 1;
        }
        if line.get(k) != Some(&(b':' as u16)) {
            continue;
        }
        k += 1;
        let rest = &line[k..];
        // `(?:[ \t]+(.*))?$`: nothing after the colon, or a blank first and no line terminator anywhere after.
        let value_group: Option<&[u16]> = if rest.is_empty() {
            None
        } else if blank(rest[0]) && !rest.iter().any(|&c| is_line_terminator(c)) {
            let mut b = 0;
            while b < rest.len() && blank(rest[b]) {
                b += 1;
            }
            Some(&rest[b..])
        } else {
            continue;
        };
        if key != &name_u[..] {
            continue;
        }
        let value = trim(&strip_comment(value_group.unwrap_or(&[]))).to_vec();
        if !value.is_empty() {
            // /^\{[^{}]*\}$/
            let is_flow = value.len() >= 2
                && value[0] == b'{' as u16
                && value[value.len() - 1] == b'}' as u16
                && !value[1..value.len() - 1].iter().any(|&c| c == b'{' as u16 || c == b'}' as u16);
            if is_flow {
                if let Some(p) = flow_path(&value) {
                    out.push(st(&p)?);
                }
            }
            continue;
        }
        let mut child_indent: isize = -1;
        for (n, line) in lines.iter().enumerate().skip(i + 1) {
            let line: &[u16] = line;
            // /^[ \t]*(?:#.*)?$/
            let b = indents[n];
            if skippable[n] {
                continue;
            }
            let indent_here = b as isize;
            if indent_here <= indent as isize {
                break;
            }
            if child_indent < 0 {
                child_indent = indent_here;
            }
            if indent_here == child_indent {
                // A line is read for its `path:` once, whatever key walks it.
                let found = path_lines[n].get_or_insert_with(|| {
                    // /^[ \t]*path[ \t]*:[ \t]*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/
                    let mut j = b;
                    if !crate::jstext::starts_with_ascii(line, j, b"path") {
                        return None;
                    }
                    j += 4;
                    while j < line.len() && blank(line[j]) {
                        j += 1;
                    }
                    if line.get(j) != Some(&(b':' as u16)) {
                        return None;
                    }
                    j += 1;
                    while j < line.len() && blank(line[j]) {
                        j += 1;
                    }
                    path_value(line, j, |c| c != b'#' as u16 && !is_space(c))
                });
                if let Some(p) = found {
                    out.push(st(p)?);
                }
            }
        }
    }
    Ok(out)
}

/// `pathDependencies(pkg, name, context, memo)`.
fn path_dependencies(memo: &Memo, ctx: &dyn Context, pkg: &PubPackage, name: &str) -> Result<Rc<Vec<String>>, String> {
    let key = format!("{}\0{}", pkg.root, name);
    if let Some(hit) = memo.path_dependencies.borrow().get(&key) {
        return Ok(hit.clone());
    }
    let mut dirs: Vec<String> = Vec::new();
    for file in ["pubspec_overrides.yaml", "pubspec.yaml"] {
        let pubspec = if pkg.root.is_empty() { file.to_string() } else { format!("{}/{}", pkg.root, file) };
        let text = if ctx.file_exists(&pubspec) { ctx.read_file(&pubspec) } else { None };
        let written = match &text {
            Some(t) if !t.is_empty() => yaml_path_dependencies(t, name)?,
            _ => Vec::new(),
        };
        for w in written {
            let dep = w.replace('\\', "/");
            let db = dep.as_bytes();
            if dep.starts_with('/') || (db.len() >= 2 && db[0].is_ascii_alphabetic() && db[1] == b':') {
                continue;
            }
            let root: &str = if pkg.root.is_empty() { "." } else { &pkg.root };
            let joined = posix::normalize(&posix::join(&[&u(root), &u(&dep)]));
            let mut dir = st(&joined)?;
            while dir.ends_with('/') {
                dir.pop();
            }
            if dir == ".." || dir.starts_with("../") {
                continue;
            }
            let root = if dir == "." { String::new() } else { dir };
            if !dirs.contains(&root) {
                dirs.push(root);
            }
        }
    }
    let dirs = Rc::new(dirs);
    memo.path_dependencies.borrow_mut().insert(key, dirs.clone());
    Ok(dirs)
}

/// `/^[A-Za-z][\w+.-]*:/.test(uri)`.
fn has_scheme(uri: &str) -> bool {
    let b = uri.as_bytes();
    if b.is_empty() || !b[0].is_ascii_alphabetic() {
        return false;
    }
    let mut i = 1;
    while i < b.len() && (b[i].is_ascii_alphanumeric() || matches!(b[i], b'_' | b'+' | b'.' | b'-')) {
        i += 1;
    }
    b.get(i) == Some(&b':')
}

/// `resolveDartUri(from, uri, context, memo)`.
fn resolve_dart_uri(memo: &Memo, ctx: &dyn Context, from: &str, uri: &str) -> Result<Vec<String>, String> {
    if uri.starts_with("package:") {
        // The first `/` is past `package:`, which holds none.
        let Some(slash) = uri.find('/') else { return Ok(Vec::new()) };
        let name = &uri["package:".len()..slash];
        let rest = &uri[slash + 1..];
        let mut chosen = packages_named(memo, ctx, name)?;
        if chosen.len() > 1 {
            let own = package_of_dir(memo, ctx, parent_dir(from))?;
            let enclosing: Vec<Rc<PubPackage>> = chosen.iter().filter(|p| p.root.is_empty() || from.starts_with(&format!("{}/", p.root))).cloned().collect();
            if own.as_ref().is_some_and(|o| o.name == name) {
                chosen = vec![own.unwrap()];
            } else if !enclosing.is_empty() {
                // `reduce((a, b) => b.root.length > a.root.length ? b : a)`: the first of the longest.
                let mut best = enclosing[0].clone();
                for b in enclosing.iter().skip(1) {
                    if b.root.encode_utf16().count() > best.root.encode_utf16().count() {
                        best = b.clone();
                    }
                }
                chosen = vec![best];
            } else if let Some(own) = own {
                let dirs = path_dependencies(memo, ctx, &own, name)?;
                let declared: Vec<Rc<PubPackage>> = chosen.iter().filter(|p| dirs.contains(&p.root)).cloned().collect();
                if declared.len() == 1 {
                    chosen = declared;
                }
            }
        }
        return chosen
            .iter()
            .map(|p| {
                let joined = if p.root.is_empty() { format!("lib/{rest}") } else { format!("{}/lib/{}", p.root, rest) };
                st(&posix::normalize(&u(&joined)))
            })
            .collect();
    }
    if has_scheme(uri) {
        return Ok(Vec::new());
    }
    let dir = parent_dir(from);
    let dir = if dir.is_empty() { "." } else { dir };
    let joined = st(&posix::normalize(&posix::join(&[&u(dir), &u(uri)])))?;
    Ok(if joined == ".." || joined.starts_with("../") || joined.starts_with('/') { Vec::new() } else { vec![joined] })
}

/// `dartDirectiveFile(from, uri, context)`.
pub fn dart_directive_file(memo: &Memo, ctx: &dyn Context, from: &str, uri: &str) -> Result<Option<String>, String> {
    let files = resolve_dart_uri(memo, ctx, from, uri)?;
    Ok(if files.len() == 1 { Some(files.into_iter().next().unwrap()) } else { None })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: Vec<String>) -> Vec<String> {
        v
    }

    #[test]
    fn pubspec_names() {
        assert_eq!(pubspec_name(&u("description: x\nname: app_1\n")), Some(u("app_1")));
        assert_eq!(pubspec_name(&u("name:'app'")), Some(u("app")));
        assert_eq!(pubspec_name(&u("x\rname :  \"a")), Some(u("a")));
        assert_eq!(pubspec_name(&u(" name: a")), None);
        assert_eq!(pubspec_name(&u("name: 1a")), None);
    }

    #[test]
    fn path_dependencies_read_as_written() {
        let yaml = "dependencies:\n  repo:\n    path: ../repo # here\n  other: {path: \"x/y\", version: 1}\n  git_one:\n    git:\n      path: no\n";
        assert_eq!(yaml_path_dependencies(&u(yaml), "repo").unwrap(), s(vec!["../repo".into()]));
        assert_eq!(yaml_path_dependencies(&u(yaml), "other").unwrap(), s(vec!["x/y".into()]));
        assert_eq!(yaml_path_dependencies(&u(yaml), "git_one").unwrap(), Vec::<String>::new());
        // A lone `\r` after the colon: no key line at all.
        assert_eq!(yaml_path_dependencies(&u("  repo: \r\n    path: a\n"), "repo").unwrap(), s(vec!["a".into()]));
        assert_eq!(yaml_path_dependencies(&u("  repo: x\ry\n"), "repo").unwrap(), Vec::<String>::new());
        assert_eq!(strip_comment(&u("a #b")), u("a"));
        assert_eq!(strip_comment(&u("#b")), u(""));
        assert_eq!(strip_comment(&u("a#b")), u("a#b"));
        assert_eq!(strip_comment(&u("a #b\r #c")), u("a #b\r"));
    }

    #[test]
    fn schemes() {
        assert!(has_scheme("dart:async"));
        assert!(has_scheme("a+b.c-d:x"));
        assert!(!has_scheme("./a.dart"));
        assert!(!has_scheme("1a:x"));
    }
}
