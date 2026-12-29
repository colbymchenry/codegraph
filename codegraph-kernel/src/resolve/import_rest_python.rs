//! Python's sync scopes (import-resolver.ts, the rest of the import resolver), statement for statement:
//! `pythonRootFingerprint`, `pythonReopenScope`, `pythonScriptModuleScope`,
//! `pythonPackageImporters`, and SHA-1 (`crypto.createHash('sha1')`), written
//! out here (FIPS 180-4) rather than taken from a crate.
//!
//! `pythonRootFingerprint` and `pythonReopenScope` build the module index
//! afresh (`buildPythonModuleIndex`, never the memo), so they run on any
//! context, a context no resolver made among them (the resolver hands them a
//! new object every call, `diskContext`): the index is built in a run of its
//! own, on memos that go with the call. `pythonScriptModuleScope` and
//! `pythonPackageImporters` read the memo (`pythonModuleIndex`), the
//! import-path memo and the exported-symbol memo of the view: a context that
//! keeps none defers.
//!
//! Every `Set` and `Map` the reference iterates keeps its insertion order
//! here: the index's files (`PythonModuleIndex::file_order`), its roots
//! (`Ordered`, `OrderedMap`), the scopes' sets and the importers' maps
//! (`JsMap`, where setting a held key keeps its place). `[...set].sort()` is
//! the UTF-16 sort (`jsstring::sort_strings`).
//!
//! Patterns, by hand: `/\\/g`, `/\.py$/`, `/(?:^|\/)__init__\.py$/` (replaced:
//! the whole name `__init__.py`, or `/__init__.py` at its end), `/\//g`.
//!
//! Quirks kept: `pythonReopenScope` reads a changed file's module names under
//! every root, the empty root included, and an `__init__.py` at the top as a
//! source folder `''`; `pythonScriptModuleScope` passes a folder named by the
//! standard library's first segment over and goes on up; `pythonPackageImporters`
//! sees a package it adds to `packages` within the same pass (the files after
//! it in the pass read it as a package), and sets a namespace import's first
//! segment to `null` after the binding itself.

use super::context::Context;
use super::import_path::{ImportMemos, Run, X};
use super::json::Json;
use super::outcome::Ref;
use super::python_modules::{self, PythonModuleIndex, PYTHON_STDLIB_MODULES};
use super::via_import::{truthy, Cx};
use super::via_import_exports::{find_exported_symbol, MemberAnswers};
use super::import_rest::branch;
use crate::jsstring::{JsMap, JsSet};
use std::collections::HashSet;
use std::rc::Rc;

// ---------------------------------------------------------------------------
// SHA-1

/// SHA-1 of `data` (FIPS 180-4, 6.1.2), as lower-case hex: what
/// `crypto.createHash('sha1').update(...).digest('hex')` writes.
pub fn sha1_hex(data: &[u8]) -> String {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    // The message, a 1 bit, zeros to 56 mod 64 bytes, the bit length as 64 bits big-endian.
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut tail: Vec<u8> = Vec::with_capacity(128);
    let whole = data.len() - data.len() % 64;
    tail.extend_from_slice(&data[whole..]);
    tail.push(0x80);
    while tail.len() % 64 != 56 {
        tail.push(0);
    }
    tail.extend_from_slice(&bit_len.to_be_bytes());
    let mut w = [0u32; 80];
    let mut block = |chunk: &[u8]| {
        for (t, word) in w.iter_mut().take(16).enumerate() {
            *word = u32::from_be_bytes([chunk[4 * t], chunk[4 * t + 1], chunk[4 * t + 2], chunk[4 * t + 3]]);
        }
        for t in 16..80 {
            w[t] = (w[t - 3] ^ w[t - 8] ^ w[t - 14] ^ w[t - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (t, &wt) in w.iter().enumerate() {
            let (f, k) = match t {
                0..=19 => ((b & c) | (!b & d), 0x5A827999),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
                _ => (b ^ c ^ d, 0xCA62C1D6),
            };
            let temp = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(wt);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    };
    for chunk in data[..whole].chunks_exact(64) {
        block(chunk);
    }
    for chunk in tail.chunks_exact(64) {
        block(chunk);
    }
    h.iter().map(|x| format!("{x:08x}")).collect()
}

// ---------------------------------------------------------------------------
// The scopes

/// `parentDir(dir)`.
fn parent_dir(dir: &str) -> &str {
    match dir.rfind('/') {
        None => "",
        Some(s) => &dir[..s],
    }
}

/// `/\.py$/`.
fn is_py(f: &str) -> bool {
    f.ends_with(".py")
}

/// `file.replace(/(?:^|\/)__init__\.py$/, '').replace(/\.py$/, '')`.
fn module_of(file: &str) -> &str {
    let m = if file == "__init__.py" {
        ""
    } else if let Some(s) = file.strip_suffix("/__init__.py") {
        s
    } else {
        file
    };
    m.strip_suffix(".py").unwrap_or(m)
}

/// The index built afresh (`buildPythonModuleIndex(context)`), in a run of its own.
fn fresh_index(ctx: &dyn Context) -> X<PythonModuleIndex> {
    let run = Run::new(ctx, Rc::new(ImportMemos::default()));
    python_modules::build_python_module_index(&run)
}

/// `pythonRootFingerprint(context)`.
pub fn python_root_fingerprint(ctx: &dyn Context) -> X<String> {
    let index = fresh_index(ctx)?;
    Ok(fingerprint_of(&index))
}

/// The digest of an index's roots (`pythonRootFingerprint` after the build).
pub fn fingerprint_of(index: &PythonModuleIndex) -> String {
    if index.files.is_empty() {
        branch("fingerprint.noPython");
        return String::new();
    }
    branch(if index.local_roots.keys().next().is_some() { "fingerprint.localRoots" } else { "fingerprint.projectRoots" });
    let mut roots: Vec<String> = index.project_roots.iter().cloned().collect();
    crate::jsstring::sort_strings(&mut roots);
    let mut local: Vec<String> = index.local_roots.keys().map(|r| format!("{r}\t{}", index.local_roots.get(r).unwrap_or(""))).collect();
    for (root, packages) in &index.named_packages {
        local.extend(packages.iter().map(|(name, dir)| format!("{root}\t{name}\t{dir}")));
    }
    crate::jsstring::sort_strings(&mut local);
    // hash.update(a); hash.update('\0'); hash.update(b): one stream, as UTF-8.
    let mut bytes: Vec<u8> = roots.join("\n").into_bytes();
    bytes.push(0);
    bytes.extend_from_slice(local.join("\n").as_bytes());
    sha1_hex(&bytes)
}

/// What a scope answers: `{ targetFiles, sourceDirs, moduleLeaves }`.
pub struct Scope {
    pub target_files: Vec<String>,
    pub source_dirs: Vec<String>,
    pub module_leaves: Vec<String>,
}

impl Scope {
    pub fn to_json(&self) -> Json {
        let list = |v: &[String]| Json::Arr(v.iter().map(|s| Json::Str(s.clone())).collect());
        Json::Obj(vec![
            ("targetFiles".into(), list(&self.target_files)),
            ("sourceDirs".into(), list(&self.source_dirs)),
            ("moduleLeaves".into(), list(&self.module_leaves)),
        ])
    }
}

/// `pythonReopenScope(context, changedFiles)`.
pub fn python_reopen_scope(ctx: &dyn Context, changed_files: &[String]) -> X<Scope> {
    let index = fresh_index(ctx)?;
    Ok(reopen_scope_of(&index, changed_files))
}

/// `pythonReopenScope` after the build.
pub fn reopen_scope_of(index: &PythonModuleIndex, changed_files: &[String]) -> Scope {
    let roots: Vec<&String> = index.project_roots.iter().chain(index.local_roots.keys()).collect();
    let module_names = |file: &str| -> Vec<String> {
        let mut out = Vec::new();
        let m = module_of(file);
        for root in &roots {
            if !root.is_empty() && !(m.len() > root.len() && m.starts_with(root.as_str()) && m.as_bytes()[root.len()] == b'/') {
                continue;
            }
            let rel = if root.is_empty() { m } else { &m[root.len() + 1..] };
            if !rel.is_empty() {
                out.push(rel.replace('/', "."));
            }
        }
        out
    };
    let mut affected: JsSet<String> = JsSet::new();
    let mut source_dirs: JsSet<String> = JsSet::new();
    for raw in changed_files {
        let file = raw.replace('\\', "/");
        if !is_py(&file) {
            continue;
        }
        for m in module_names(&file) {
            affected.add(m);
        }
        if file == "__init__.py" || file.ends_with("/__init__.py") {
            branch("reopen.package");
            source_dirs.add(parent_dir(&file).to_string());
        } else {
            branch("reopen.module");
        }
    }
    let mut target_files: Vec<String> = Vec::new();
    for file in &index.file_order {
        let hit = module_names(file).iter().any(|m| {
            // for (let i = m.length; i > 0; i = m.lastIndexOf('.', i - 1)): every
            // dotted prefix, the whole name first (a `.` is one unit and one byte).
            let mut i = m.len();
            while i > 0 {
                if affected.has(&m[..i].to_string()) {
                    return true;
                }
                match m[..i].rfind('.') {
                    Some(d) => i = d,
                    None => break,
                }
            }
            false
        });
        if hit {
            branch("reopen.target");
            target_files.push(file.clone());
        }
    }
    let mut leaves: JsSet<String> = JsSet::new();
    for m in affected.iter() {
        leaves.add(m[m.rfind('.').map_or(0, |d| d + 1)..].to_string());
    }
    Scope { target_files, source_dirs: source_dirs.iter().cloned().collect(), module_leaves: leaves.iter().cloned().collect() }
}

/// A run on the view's memos for a function of no reference.
fn with_memos<T>(ctx: &dyn Context, f: impl FnOnce(&Cx) -> X<T>) -> X<T> {
    let probe = Ref::new("", "", "calls", 1.0, 0.0, "", "unknown");
    super::import_rest::with_cx(ctx, &probe, f)
}

/// `pythonScriptModuleScope(context, editedFiles)`.
pub fn python_script_module_scope(ctx: &dyn Context, edited_files: &[String]) -> X<Scope> {
    with_memos(ctx, |cx| {
        let index = python_modules::python_module_index(cx.run)?;
        let mut target_files = Vec::new();
        let mut module_leaves = Vec::new();
        for raw in edited_files {
            let file = raw.replace('\\', "/");
            if !is_py(&file) {
                continue;
            }
            let m = module_of(&file);
            let mut dir = parent_dir(m);
            while !dir.is_empty() {
                let specifier = m[dir.len() + 1..].replace('/', ".");
                let first = specifier.split('.').next().unwrap_or("");
                if PYTHON_STDLIB_MODULES.contains(&first) {
                    branch("script.stdlib");
                    dir = parent_dir(dir);
                    continue;
                }
                let importers: Vec<String> =
                    cx.ctx.get_nodes_by_name(&specifier).iter().filter(|n| n.kind == "import" && is_py(&n.file_path)).map(|n| parent_dir(&n.file_path).to_string()).collect();
                let reached = if index.package_dirs.has(dir) {
                    importers.iter().any(|d| d == dir)
                } else {
                    !index.project_roots.has(dir) && !index.local_roots.has(dir) && importers.iter().any(|d| d.len() > dir.len() && d.starts_with(dir) && d.as_bytes()[dir.len()] == b'/')
                };
                if !reached {
                    branch("script.notReached");
                    dir = parent_dir(dir);
                    continue;
                }
                branch(if index.package_dirs.has(dir) { "script.package" } else { "script.folder" });
                target_files.push(file.clone());
                module_leaves.push(m[m.rfind('/').map_or(0, |s| s + 1)..].to_string());
                break;
            }
        }
        Ok(Scope { target_files, source_dirs: Vec::new(), module_leaves })
    })
}

/// `pythonPackageImporters(context, initFiles)`: file → (name → `file\0name`,
/// `file\0`, `\0`, or `None` for `null`), in the reference's orders.
pub fn python_package_importers(ctx: &dyn Context, init_files: &[String]) -> X<JsMap<String, JsMap<String, Option<String>>>> {
    with_memos(ctx, |cx| {
        let index = python_modules::python_module_index(cx.run)?;
        let mut packages: HashSet<String> = init_files.iter().map(|f| f.replace('\\', "/")).collect();
        let mut out: JsMap<String, JsMap<String, Option<String>>> = JsMap::new();
        let binding_now = |imp: &super::context::ImportMapping, file: &str| -> X<Option<String>> {
            if imp.is_namespace || imp.exported_name == "*" {
                return Ok(None);
            }
            let Some(package_file) = truthy(cx.rip(&imp.source, file, "python")?) else { return Ok(None) };
            let want = super::ambient_modules::Want { is_default: false, is_namespace: false, exported_name: imp.exported_name.clone(), member_name: None };
            if let Some(symbol) = find_exported_symbol(cx, &package_file, &want, "python", &mut HashSet::new(), 0, MemberAnswers::After)? {
                branch("importers.symbol");
                return Ok(Some(format!("{}\0{}", symbol.file_path, symbol.name)));
            }
            branch("importers.submodule");
            let sub_name = if imp.source.ends_with('.') { format!("{}{}", imp.source, imp.exported_name) } else { format!("{}.{}", imp.source, imp.exported_name) };
            Ok(Some(match truthy(cx.rip(&sub_name, file, "python")?) {
                Some(sub) => format!("{sub}\0"),
                None => "\0".to_string(),
            }))
        };
        let import_nodes: Vec<Rc<super::node::Node>> = cx.ctx.get_nodes_by_kind("import").iter().filter(|n| is_py(&n.file_path)).cloned().collect();
        let mut grew = true;
        while grew {
            grew = false;
            let mut candidates: JsSet<String> = JsSet::new();
            for n in &import_nodes {
                if let Some(target) = truthy(cx.rip(&n.name, &n.file_path, "python")?) {
                    if packages.contains(&target) && index.files.contains(&n.file_path) {
                        candidates.add(n.file_path.clone());
                    }
                }
            }
            for file in candidates.iter() {
                let mappings = cx.ctx.get_import_mappings(file, "python");
                for imp in mappings.iter() {
                    let Some(target) = truthy(cx.rip(&imp.source, file, "python")?) else { continue };
                    if !packages.contains(&target) || &target == file {
                        continue;
                    }
                    if !out.has(file) {
                        out.set(file.clone(), JsMap::new());
                    }
                    let now = binding_now(imp, file)?;
                    let names = out.get_mut(file).unwrap();
                    names.set(imp.local_name.clone(), now);
                    // `import pkg.sub` is used as `pkg.sub.N`.
                    if imp.is_namespace {
                        names.set(imp.source.split('.').next().unwrap_or("").to_string(), None);
                    }
                    if (file == "__init__.py" || file.ends_with("/__init__.py")) && !packages.contains(file) {
                        branch("importers.grew");
                        packages.insert(file.clone());
                        grew = true;
                    }
                }
            }
        }
        Ok(out)
    })
}

/// The importers' map as the route writes it (`{"$map": [[file, {"$map": [[name, value], …]}], …]}`).
pub fn importers_json(m: &JsMap<String, JsMap<String, Option<String>>>) -> Json {
    let inner = |names: &JsMap<String, Option<String>>| {
        Json::Obj(vec![(
            "$map".into(),
            Json::Arr(names.iter().map(|(k, v)| Json::Arr(vec![Json::Str(k.clone()), v.clone().map_or(Json::Null, Json::Str)])).collect()),
        )])
    };
    Json::Obj(vec![("$map".into(), Json::Arr(m.iter().map(|(k, v)| Json::Arr(vec![Json::Str(k.clone()), inner(v)])).collect()))])
}

fn strings_arg(args: &Json, i: usize) -> X<Vec<String>> {
    args.as_arr().and_then(|a| a.get(i)).and_then(Json::strings).ok_or_else(|| format!("argument {i} is no list of strings"))
}

/// `import_rest::run_json` for the four of this module.
pub fn run_json(name: &str, args: &Json, ctx: &dyn Context) -> X<Option<Json>> {
    match name {
        "pythonRootFingerprint" => python_root_fingerprint(ctx).map(|s| Some(Json::Str(s))),
        "pythonReopenScope" => python_reopen_scope(ctx, &strings_arg(args, 0)?).map(|s| Some(s.to_json())),
        "pythonScriptModuleScope" => python_script_module_scope(ctx, &strings_arg(args, 0)?).map(|s| Some(s.to_json())),
        "pythonPackageImporters" => python_package_importers(ctx, &strings_arg(args, 0)?).map(|m| Some(importers_json(&m))),
        _ => Err(format!("no function {name} of the JSON form")),
    }
}

/// Test support (`debugResolveStep`): `restSha1Units` hashes the UTF-8 of the
/// text; `restModuleOf` the module a Python file names. `None`: not this module's.
pub fn debug_step(name: &str, text: &str, _arg: &str) -> Option<Result<String, String>> {
    let q = |s: &str| String::from_utf16_lossy(&crate::jsstring::json_stringify(&s.encode_utf16().collect::<Vec<u16>>()));
    Some(Ok(match name {
        "restModuleOf" => q(module_of(text)),
        "restSha1Hex" => {
            // `text`: hex bytes (a test hands over bytes a string cannot hold).
            let bytes: Result<Vec<u8>, _> = (0..text.len() / 2).map(|i| u8::from_str_radix(&text[2 * i..2 * i + 2], 16)).collect();
            match bytes {
                Ok(b) => sha1_hex(&b),
                Err(e) => return Some(Err(e.to_string())),
            }
        }
        _ => return None,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha1_known_answers() {
        assert_eq!(sha1_hex(b""), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(sha1_hex(b"abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(sha1_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"), "84983e441c3bd26ebaae4aa1f95129e5e54670f1");
        // 55, 56, 63, 64 and 65 bytes: the padding's edges.
        let a = |n: usize| sha1_hex(&vec![b'a'; n]);
        assert_eq!(a(55), "c1c8bbdc22796e28c0e15163d20899b65621d65a");
        assert_eq!(a(56), "c2db330f6083854c99d4b5bfb6e8f29f201be699");
        assert_eq!(a(64), "0098ba824b5c16427bd7a1122a5a442a25ec644d");
        assert_eq!(sha1_hex(&vec![b'a'; 1_000_000]), "34aa973cd4c4daa4f61eeb2bdbad27316534016f");
    }

    #[test]
    fn module_names() {
        assert_eq!(module_of("__init__.py"), "");
        assert_eq!(module_of("a/__init__.py"), "a");
        assert_eq!(module_of("a/b.py"), "a/b");
        assert_eq!(module_of("x__init__.py"), "x__init__");
    }
}
