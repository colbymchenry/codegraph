//! The module configuration `resolveImportPath` reads through the context,
//! and the functions of `path-aliases.ts` and `workspace-packages.ts` it calls:
//!
//! - `AliasMap` (`getProjectAliases`, `getNearestAliases`), with
//!   `applyAliases`, `aliasAndBaseUrlCandidates` and `escapesRoot` (utils.ts);
//! - `WorkspacePackages` (`getWorkspacePackages`), with
//!   `resolveWorkspaceImport`, `workspaceImportTargets` and what they call
//!   (`matchPackage`, `workspaceRootOf`, `leavesWorkspaceRoot`,
//!   `scopedPackage`, `longestName`, `declaredEntries`, `exportedTargets`).
//!
//! Each value crosses as the JSON the route writes for it (`Map`s as
//! `{"$map": [[key, value], …]}`, in the map's order) with the identity of the
//! object it was written from (`id`): the reference compares two alias maps by
//! identity (`nearest !== rootMap`), so the port compares `id`s, never
//! contents. A context parses each object once per epoch (`JsContext` keeps the
//! parsed value by its identity).
//!
//! Quirks kept: `target.replace('*', captured)` reads `$` patterns in the
//! captured text (`$&` is the `*`, `` $` `` and `$'` the target around it, `$$`
//! a `$`); a `resolveWorkspaceImport` answer of `''` is falsy to
//! `isExternalImport`; `exportedTargets` answers an exact key's list even when
//! it is empty; `longestName` keeps the first of two names of one length.

use super::json::Json;
use crate::jspath::{bare, PathEnv};
use std::collections::HashMap;

/// One pattern of `compilerOptions.paths` (`AliasPattern`).
#[derive(Clone, Debug, PartialEq)]
pub struct AliasPattern {
    pub prefix: String,
    pub suffix: String,
    pub has_wildcard: bool,
    pub replacements: Vec<String>,
}

/// `AliasMap`, with the identity of the object it was read from.
#[derive(Clone, Debug, PartialEq)]
pub struct AliasMap {
    /// The object's identity (the route's id of it); equal ids are one object.
    pub id: u64,
    pub base_url: String,
    pub declares_base_url: bool,
    pub patterns: Vec<AliasPattern>,
}

/// `PackageEntries`.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct PackageEntries {
    pub exports: Option<Vec<(String, Vec<String>)>>,
    pub browser: Option<Vec<(String, Vec<String>)>>,
    pub main: Option<Vec<String>>,
}

/// `WorkspacePackages`, with the identity of the object it was read from and
/// the maps' lookups.
#[derive(Clone, Debug, Default)]
pub struct WorkspacePackages {
    pub id: u64,
    /// `byName` in its order (its keys are walked by `longestName`).
    pub by_name: Vec<(String, String)>,
    by_name_index: HashMap<String, usize>,
    pub entry_by_name: Option<HashMap<String, String>>,
    pub entries_by_dir: Option<HashMap<String, PackageEntries>>,
    /// `scopedByName`: a directory's path dependencies in their order.
    pub scoped_by_name: Option<HashMap<String, Vec<(String, String)>>>,
    /// `ownNames`: a manifest's directory → the name its package's files import it by.
    pub own_names: Option<HashMap<String, String>>,
    pub nested_roots: Option<Vec<String>>,
}

fn str_of(j: &Json) -> Result<String, String> {
    j.as_str().map(str::to_string).ok_or_else(|| "a value that is not a string".to_string())
}

fn strings_of(j: &Json) -> Result<Vec<String>, String> {
    j.as_arr().ok_or("a list that is not a list")?.iter().map(str_of).collect()
}

/// `{"$map": [[k, v], …]}` → pairs.
fn map_pairs(j: &Json) -> Result<Vec<(String, &Json)>, String> {
    j.get("$map")
        .and_then(Json::as_arr)
        .ok_or("a map that is not a map")?
        .iter()
        .map(|p| {
            let p = p.as_arr().ok_or("a map entry that is not a pair")?;
            if p.len() != 2 {
                return Err("a map entry that is not a pair".to_string());
            }
            Ok((str_of(&p[0])?, &p[1]))
        })
        .collect()
}

/// A field the reference reads as truthy-or-absent boolean.
fn opt_bool(j: &Json, key: &str) -> Result<bool, String> {
    match j.get(key) {
        None => Ok(false),
        Some(Json::Bool(b)) => Ok(*b),
        Some(_) => Err(format!("{key} that is not a boolean")),
    }
}

impl AliasMap {
    /// Read from the route's JSON. An unexpected shape is an error (the call
    /// defers, and the reference meets the shape itself).
    pub fn from_json(id: u64, j: &Json) -> Result<AliasMap, String> {
        let base_url = str_of(j.get("baseUrl").ok_or("an alias map without baseUrl")?)?;
        let declares_base_url = opt_bool(j, "declaresBaseUrl")?;
        let patterns = j
            .get("patterns")
            .and_then(Json::as_arr)
            .ok_or("an alias map without patterns")?
            .iter()
            .map(|p| {
                Ok(AliasPattern {
                    prefix: str_of(p.get("prefix").ok_or("a pattern without prefix")?)?,
                    suffix: str_of(p.get("suffix").ok_or("a pattern without suffix")?)?,
                    has_wildcard: match p.get("hasWildcard") {
                        Some(Json::Bool(b)) => *b,
                        _ => return Err("a pattern without hasWildcard".to_string()),
                    },
                    replacements: strings_of(p.get("replacements").ok_or("a pattern without replacements")?)?,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        Ok(AliasMap { id, base_url, declares_base_url, patterns })
    }
}

impl WorkspacePackages {
    pub fn from_json(id: u64, j: &Json) -> Result<WorkspacePackages, String> {
        let by_name: Vec<(String, String)> =
            map_pairs(j.get("byName").ok_or("workspace packages without byName")?)?.into_iter().map(|(k, v)| Ok((k, str_of(v)?))).collect::<Result<_, String>>()?;
        let by_name_index = by_name.iter().enumerate().map(|(i, (k, _))| (k.clone(), i)).collect();
        let entry_by_name = match j.get("entryByName") {
            None => None,
            Some(m) => Some(map_pairs(m)?.into_iter().map(|(k, v)| Ok((k, str_of(v)?))).collect::<Result<HashMap<_, _>, String>>()?),
        };
        let lists = |m: &Json| -> Result<Vec<(String, Vec<String>)>, String> { map_pairs(m)?.into_iter().map(|(k, v)| Ok((k, strings_of(v)?))).collect() };
        let entries_by_dir = match j.get("entriesByDir") {
            None => None,
            Some(m) => Some(
                map_pairs(m)?
                    .into_iter()
                    .map(|(k, e)| {
                        Ok((
                            k,
                            PackageEntries {
                                exports: e.get("exports").map(lists).transpose()?,
                                browser: e.get("browser").map(lists).transpose()?,
                                main: e.get("main").map(strings_of).transpose()?,
                            },
                        ))
                    })
                    .collect::<Result<HashMap<_, _>, String>>()?,
            ),
        };
        let scoped_by_name = match j.get("scopedByName") {
            None => None,
            Some(m) => Some(
                map_pairs(m)?
                    .into_iter()
                    .map(|(k, names)| Ok((k, map_pairs(names)?.into_iter().map(|(n, d)| Ok((n, str_of(d)?))).collect::<Result<Vec<_>, String>>()?)))
                    .collect::<Result<HashMap<_, _>, String>>()?,
            ),
        };
        let own_names = match j.get("ownNames") {
            None => None,
            Some(m) => Some(map_pairs(m)?.into_iter().map(|(k, v)| Ok((k, str_of(v)?))).collect::<Result<HashMap<_, _>, String>>()?),
        };
        let nested_roots = j.get("nestedRoots").map(strings_of).transpose()?;
        Ok(WorkspacePackages { id, by_name, by_name_index, entry_by_name, entries_by_dir, scoped_by_name, own_names, nested_roots })
    }

    fn by_name_get(&self, name: &str) -> Option<&str> {
        self.by_name_index.get(name).map(|&i| self.by_name[i].1.as_str())
    }
}

/// UTF-16 length, as `.length` reads it.
pub fn len16(s: &str) -> usize {
    s.encode_utf16().count()
}

pub fn units(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

/// A path the port computed, as a Rust string; `Err` (defer) for one holding a lone surrogate.
pub fn string_of(u: &[u16]) -> Result<String, String> {
    String::from_utf16(u).map_err(|_| "a path with a lone surrogate".to_string())
}

/// `s.replace(/\\/g, '/')`.
pub fn slashes(s: &str) -> String {
    s.replace('\\', "/")
}

/// `escapesRoot(rel)` (utils.ts): `..`, a path starting `../` or `..\`, or an
/// absolute one (bare `path.isAbsolute`: the platform's).
pub fn escapes_root(env: &PathEnv, rel: &str) -> bool {
    rel == ".." || rel.starts_with("../") || rel.starts_with("..\\") || bare::is_absolute(env, &units(rel))
}

/// `target.replace('*', captured)`: the first `*` replaced by `captured`
/// read as a replacement template (GetSubstitution with no captures).
pub fn replace_star(target: &str, captured: &str) -> String {
    let Some(p) = target.find('*') else { return target.to_string() };
    let (before, after) = (&target[..p], &target[p + 1..]);
    let mut out = String::with_capacity(target.len() + captured.len());
    out.push_str(before);
    let r = captured.as_bytes();
    let mut i = 0;
    while i < r.len() {
        if r[i] == b'$' && i + 1 < r.len() {
            match r[i + 1] {
                b'$' => {
                    out.push('$');
                    i += 2;
                    continue;
                }
                b'&' => {
                    out.push('*');
                    i += 2;
                    continue;
                }
                b'`' => {
                    out.push_str(before);
                    i += 2;
                    continue;
                }
                b'\'' => {
                    out.push_str(after);
                    i += 2;
                    continue;
                }
                _ => {}
            }
        }
        // Not a pattern (`$1` and `$<` stay as written with no captures):
        // copy the next character whole.
        let ch = captured[i..].chars().next().expect("a char boundary");
        out.push(ch);
        i += ch.len_utf8();
    }
    out.push_str(after);
    out
}

/// `applyAliases(importPath, aliases, projectRoot)`. `Err`: not exact (a
/// working directory or a case mapping the port cannot answer, a path with a
/// lone surrogate).
pub fn apply_aliases(env: &PathEnv, import_path: &str, aliases: &AliasMap, project_root: &str) -> Result<Vec<String>, String> {
    let root = units(project_root);
    let base = units(&aliases.base_url);
    for pat in &aliases.patterns {
        if !import_path.starts_with(pat.prefix.as_str()) {
            continue;
        }
        if !pat.suffix.is_empty() && !import_path.ends_with(pat.suffix.as_str()) {
            continue;
        }
        let mut captured = "";
        if pat.has_wildcard {
            if len16(import_path) < len16(&pat.prefix) + len16(&pat.suffix) {
                continue;
            }
            captured = &import_path[pat.prefix.len()..import_path.len() - pat.suffix.len()];
        } else if import_path != pat.prefix {
            continue;
        }
        let mut out = Vec::new();
        for target in &pat.replacements {
            let filled = if pat.has_wildcard { replace_star(target, captured) } else { target.clone() };
            let absolute = bare::resolve(env, &[&base, &units(&filled)]).ok_or("path.resolve is not exact here")?;
            let relative = bare::relative(env, &root, &absolute).ok_or("path.relative is not exact here")?;
            let relative = string_of(&relative)?;
            if escapes_root(env, &relative) {
                continue;
            }
            out.push(slashes(&relative));
        }
        return Ok(out);
    }
    Ok(Vec::new())
}

/// `aliasAndBaseUrlCandidates(importPath, aliases, projectRoot)`.
pub fn alias_and_base_url_candidates(env: &PathEnv, import_path: &str, aliases: &AliasMap, project_root: &str) -> Result<Vec<String>, String> {
    let mut out = apply_aliases(env, import_path, aliases, project_root)?;
    if aliases.declares_base_url {
        let absolute = bare::resolve(env, &[&units(&aliases.base_url), &units(import_path)]).ok_or("path.resolve is not exact here")?;
        let relative = string_of(&bare::relative(env, &units(project_root), &absolute).ok_or("path.relative is not exact here")?)?;
        if !relative.is_empty() && !escapes_root(env, &relative) {
            out.push(slashes(&relative));
        }
    }
    Ok(out)
}

/// `WorkspaceImportTargets`.
#[derive(Clone, Debug, PartialEq)]
pub struct WorkspaceImportTargets {
    pub declared: Vec<String>,
    pub browser: Vec<String>,
    pub directory: String,
    pub package_dir: String,
}

/// `x.replace(/\/{2,}/g, '/')`.
fn collapse_slashes(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_slash = false;
    for c in s.chars() {
        if c == '/' {
            if !prev_slash {
                out.push('/');
            }
            prev_slash = true;
        } else {
            out.push(c);
            prev_slash = false;
        }
    }
    out
}

/// `resolveWorkspaceImport(importPath, ws, fromFile)`.
pub fn resolve_workspace_import(import_path: &str, ws: &WorkspacePackages, from_file: Option<&str>) -> Option<String> {
    let (name, dir) = match_package(import_path, ws, from_file)?;
    let subpath = &import_path[name.len()..];
    let ohpm = if subpath.is_empty() { ws.entry_by_name.as_ref().and_then(|m| m.get(&name)).cloned() } else { None };
    Some(ohpm.unwrap_or_else(|| directory_of(&dir, subpath)))
}

/// `directoryOf(dir, subpath)`.
fn directory_of(dir: &str, subpath: &str) -> String {
    if !dir.is_empty() {
        return collapse_slashes(&format!("{dir}{subpath}"));
    }
    match subpath.trim_start_matches('/') {
        "" => ".".to_string(),
        rest => rest.to_string(),
    }
}

/// `workspaceImportTargets(importPath, ws, fromFile)`.
pub fn workspace_import_targets(import_path: &str, ws: &WorkspacePackages, from_file: Option<&str>) -> Option<WorkspaceImportTargets> {
    let (name, dir) = match_package(import_path, ws, from_file)?;
    let subpath = &import_path[name.len()..];
    let directory = directory_of(&dir, subpath);
    let ohpm = if subpath.is_empty() { ws.entry_by_name.as_ref().and_then(|m| m.get(&name)).cloned() } else { None };
    let entries = ws.entries_by_dir.as_ref().and_then(|m| m.get(&dir));
    let declared = match ohpm {
        Some(o) => vec![o],
        None => declared_entries(entries, subpath),
    };
    let key = format!(".{subpath}");
    let browser = match entries.and_then(|e| e.browser.as_ref()) {
        Some(b) => exported_targets(b, &key),
        None => Vec::new(),
    };
    Some(WorkspaceImportTargets { declared, browser, directory, package_dir: dir })
}

/// `matchPackage`: (name, dir).
fn match_package(import_path: &str, ws: &WorkspacePackages, from_file: Option<&str>) -> Option<(String, String)> {
    if let Some((name, dir)) = own_package(ws, from_file) {
        if longest_name(import_path, std::iter::once(name.as_str())).is_some() {
            return Some((name, dir));
        }
    }
    if let Some(scoped) = scoped_package(import_path, ws, from_file) {
        return Some(scoped);
    }
    let name = longest_name(import_path, ws.by_name.iter().map(|(k, _)| k.as_str()))?;
    let dir = ws.by_name_get(name)?.to_string();
    if from_file.is_some_and(|f| leaves_workspace_root(f, &dir, Some(ws))) {
        return None;
    }
    Some((name.to_string(), dir))
}

/// `workspaceRootOf(file, roots)`.
fn workspace_root_of<'r>(file: &str, roots: &'r [String]) -> &'r str {
    let mut root: &str = "";
    for dir in roots {
        if len16(dir) > len16(root) && file.starts_with(&format!("{dir}/")) {
            root = dir;
        }
    }
    root
}

/// `leavesWorkspaceRoot(file, target, ws)`.
pub fn leaves_workspace_root(file: &str, target: &str, ws: Option<&WorkspacePackages>) -> bool {
    let Some(roots) = ws.and_then(|w| w.nested_roots.as_ref()) else { return false };
    let root = workspace_root_of(&slashes(file), roots);
    !root.is_empty() && !slashes(target).starts_with(&format!("{root}/"))
}

/// `nearestOwnName(fromFile, ws.ownNames)`: (name, dir).
fn own_package(ws: &WorkspacePackages, from_file: Option<&str>) -> Option<(String, String)> {
    let own = ws.own_names.as_ref()?;
    let file = slashes(from_file?);
    let mut dir = file.as_str();
    while !dir.is_empty() {
        dir = dir.rfind('/').map_or("", |slash| &dir[..slash]);
        if let Some(name) = own.get(dir) {
            return (!name.is_empty()).then(|| (name.clone(), dir.to_string()));
        }
    }
    None
}

/// `scopedPackage(importPath, ws, fromFile)`.
fn scoped_package(import_path: &str, ws: &WorkspacePackages, from_file: Option<&str>) -> Option<(String, String)> {
    let from_file = from_file.filter(|f| !f.is_empty())?;
    let scoped = ws.scoped_by_name.as_ref()?;
    let mut dir = slashes(from_file);
    while !dir.is_empty() {
        dir = match dir.rfind('/') {
            None => String::new(),
            Some(slash) => dir[..slash].to_string(),
        };
        let Some(names) = scoped.get(&dir) else { continue };
        if let Some(name) = longest_name(import_path, names.iter().map(|(k, _)| k.as_str())) {
            let target = names.iter().find(|(k, _)| k == name).map(|(_, d)| d.clone())?;
            return Some((name.to_string(), target));
        }
    }
    None
}

/// `longestName(importPath, names)`: the longest name the import is or
/// starts with (and a `/`); the first of two of one length.
fn longest_name<'n>(import_path: &str, names: impl Iterator<Item = &'n str>) -> Option<&'n str> {
    let mut best: Option<&str> = None;
    for name in names {
        let matches = import_path == name || (import_path.starts_with(name) && import_path[name.len()..].starts_with('/'));
        if matches && best.is_none_or(|b| len16(name) > len16(b)) {
            best = Some(name);
        }
    }
    best
}

/// `declaredEntries(entries, subpath)`.
fn declared_entries(entries: Option<&PackageEntries>, subpath: &str) -> Vec<String> {
    let Some(entries) = entries else { return Vec::new() };
    let exported = match &entries.exports {
        Some(e) => exported_targets(e, &format!(".{subpath}")),
        None => Vec::new(),
    };
    if !subpath.is_empty() {
        return exported;
    }
    let mut out: Vec<String> = Vec::new();
    for t in exported.into_iter().chain(entries.main.iter().flatten().cloned()) {
        if !out.contains(&t) {
            out.push(t);
        }
    }
    out
}

/// `exportedTargets(exports, key)`.
fn exported_targets(exports: &[(String, Vec<String>)], key: &str) -> Vec<String> {
    // `exports.get(key)`: a Map keeps the last value of a key, and a list (even empty) is truthy.
    if let Some((_, exact)) = exports.iter().rev().find(|(k, _)| k == key) {
        return exact.clone();
    }
    let mut best: Option<(usize, &str, &Vec<String>)> = None;
    for (pattern, targets) in exports {
        let Some(star) = pattern.find('*') else { continue };
        if pattern[star + 1..].contains('*') {
            continue;
        }
        let prefix = &pattern[..star];
        let suffix = &pattern[star + 1..];
        if len16(key) < len16(prefix) + len16(suffix) || !key.starts_with(prefix) || !key.ends_with(suffix) {
            continue;
        }
        if best.is_some_and(|(p, _, _)| len16(prefix) <= p) {
            continue;
        }
        best = Some((len16(prefix), &key[prefix.len()..key.len() - suffix.len()], targets));
    }
    match best {
        Some((_, m, targets)) => targets.iter().map(|t| t.split('*').collect::<Vec<_>>().join(m)).collect(),
        None => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn replace_star_reads_dollar_patterns() {
        assert_eq!(replace_star("src/*", "a"), "src/a");
        assert_eq!(replace_star("src/*/x", "a$&b"), "src/a*b/x");
        assert_eq!(replace_star("p*q", "$`|$'|$$|$1|$<n>|$"), "pp|q|$|$1|$<n>|$q");
        assert_eq!(replace_star("none", "x"), "none");
    }
    #[test]
    fn exported_targets_patterns() {
        let e = vec![("./*".to_string(), vec!["./src/*.ts".to_string()]), ("./a/*".to_string(), vec!["./a/*/*.js".to_string()])];
        assert_eq!(exported_targets(&e, "./a/b"), vec!["./a/b/b.js".to_string()]);
        assert_eq!(exported_targets(&e, "./x"), vec!["./src/x.ts".to_string()]);
    }
}
