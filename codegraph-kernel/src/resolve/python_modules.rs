//! Python's module resolution (import-resolver.ts): `resolvePythonModule` and
//! what it reaches: the per-context module index (`pythonModuleIndex`,
//! `buildPythonModuleIndex`), the roots a build config or a tool config
//! declares (`declaredPythonRoots`, `declaredPythonImportPaths`,
//! `pytestPythonPath`, `pyrightExtraPaths`, `tomlPathList`, `iniPathList`,
//! `iniTables`, `tableBodies`, `pythonImportRootAt`), the walk of a dotted
//! path (`pythonModuleAt`, `pythonModuleUnder`, `pythonHeadKind`,
//! `pythonRootHeads`) and a script's own folder (`pythonModuleOfScript`).
//!
//! The index is the reference's `pythonModuleIndexes` entry of the context
//! (`ImportMemos::python`), built once and kept with its `headsByName`. Every
//! set and map the reference iterates keeps its insertion order here
//! (`Ordered`), because the order decides which claim on a local root wins
//! (`addLocal`: the later claim when the earlier reach lies within it).
//!
//! Texts (`pyproject.toml`, `setup.cfg`, `pytest.ini`, …) are read as UTF-16
//! units; the TOML and INI patterns run through the regular-expression layer
//! (`jsre_try!`, the JavaScript literal beside each), which answers `None`
//! under a V8 or Unicode version it does not hold: the call then defers.
//! `pyrightconfig.json` is read by `jsonc.rs`, the port of `jsonc-parser`.
//!
//! Quirks kept: `isWithin(dir, undefined)` (a root `reaches` finds in no set)
//! compares with the text `undefined/`; `iniPathList` drops what follows ` #`
//! or ` ;` on a line; `tomlPathList` keeps what it read before an item that is
//! no string; `declaredPythonRoots` reads `path.isAbsolute` of the platform
//! (a bare `path.`), `pythonImportRootAt` `path.posix.normalize`; the stdlib
//! names refuse a script folder's module only by their first segment.

use super::import_path::{Run, X};
use super::import_lookup::imports_from;
use super::module_config::units;
use crate::jspath::{bare, posix};
use crate::jsre::{JsRegex, JsText};
use crate::jstext;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

/// `PYTHON_NON_PROJECT_DIRS`.
pub const PYTHON_NON_PROJECT_DIRS: [&str; 10] = ["tests", "test", "testing", "fixtures", "testdata", "examples", "example", "samples", "vendor", "third_party"];

/// `PYTHON_STDLIB_MODULES`.
pub const PYTHON_STDLIB_MODULES: &[&str] = &[
    "__future__", "abc", "annotationlib", "antigravity", "argparse", "array", "ast", "asyncio", "atexit", "base64", "bdb", "binascii", "bisect",
    "builtins", "bz2", "cProfile", "calendar", "cmath", "cmd", "code", "codecs", "codeop", "collections", "colorsys", "compileall", "compression",
    "concurrent", "configparser", "contextlib", "contextvars", "copy", "copyreg", "csv", "ctypes", "curses", "dataclasses", "datetime", "dbm",
    "decimal", "difflib", "dis", "doctest", "email", "encodings", "ensurepip", "enum", "errno", "faulthandler", "fcntl", "filecmp", "fileinput",
    "fnmatch", "fractions", "ftplib", "functools", "gc", "genericpath", "getopt", "getpass", "gettext", "glob", "graphlib", "grp", "gzip",
    "hashlib", "heapq", "hmac", "html", "http", "idlelib", "imaplib", "importlib", "inspect", "io", "ipaddress", "itertools", "json", "keyword",
    "linecache", "locale", "logging", "lzma", "mailbox", "marshal", "math", "mimetypes", "mmap", "modulefinder", "msvcrt", "multiprocessing",
    "netrc", "nt", "ntpath", "nturl2path", "numbers", "opcode", "operator", "optparse", "os", "pathlib", "pdb", "pickle", "pickletools",
    "pkgutil", "platform", "plistlib", "poplib", "posix", "posixpath", "pprint", "profile", "profiling", "pstats", "pty", "pwd", "py_compile",
    "pyclbr", "pydoc", "pydoc_data", "pyexpat", "queue", "quopri", "random", "re", "readline", "reprlib", "resource", "rlcompleter", "runpy",
    "sched", "secrets", "select", "selectors", "shelve", "shlex", "shutil", "signal", "site", "smtplib", "socket", "socketserver", "sqlite3",
    "ssl", "stat", "statistics", "string", "stringprep", "struct", "subprocess", "symtable", "sys", "sysconfig", "syslog", "tabnanny", "tarfile",
    "tempfile", "termios", "textwrap", "this", "threading", "time", "timeit", "tkinter", "token", "tokenize", "tomllib", "trace", "traceback",
    "tracemalloc", "tty", "turtle", "turtledemo", "types", "typing", "unicodedata", "unittest", "urllib", "uuid", "venv", "warnings", "wave",
    "weakref", "webbrowser", "winreg", "winsound", "wsgiref", "xml", "xmlrpc", "zipapp", "zipfile", "zipimport", "zlib", "zoneinfo",
];

/// `PYTHON_MODULE_LEVEL_KINDS`.
pub const PYTHON_MODULE_LEVEL_KINDS: [&str; 4] = ["function", "class", "variable", "constant"];

/// An insertion-ordered set (a JavaScript `Set` of strings).
#[derive(Default, Clone, Debug)]
pub struct Ordered {
    items: Vec<String>,
    index: HashSet<String>,
}

impl Ordered {
    pub fn has(&self, s: &str) -> bool {
        self.index.contains(s)
    }
    pub fn add(&mut self, s: String) {
        if self.index.insert(s.clone()) {
            self.items.push(s);
        }
    }
    pub fn iter(&self) -> impl Iterator<Item = &String> {
        self.items.iter()
    }
}

/// An insertion-ordered map (a JavaScript `Map`): setting a held key keeps its place.
#[derive(Default, Clone, Debug)]
pub struct OrderedMap {
    items: Vec<(String, String)>,
    index: HashMap<String, usize>,
}

impl OrderedMap {
    pub fn get(&self, k: &str) -> Option<&str> {
        self.index.get(k).map(|&i| self.items[i].1.as_str())
    }
    pub fn has(&self, k: &str) -> bool {
        self.index.contains_key(k)
    }
    pub fn set(&mut self, k: String, v: String) {
        match self.index.get(&k) {
            Some(&i) => self.items[i].1 = v,
            None => {
                self.index.insert(k.clone(), self.items.len());
                self.items.push((k, v));
            }
        }
    }
    pub fn delete(&mut self, k: &str) {
        if let Some(i) = self.index.remove(k) {
            self.items.remove(i);
            for v in self.index.values_mut() {
                if *v > i {
                    *v -= 1;
                }
            }
        }
    }
    pub fn keys(&self) -> impl Iterator<Item = &String> {
        self.items.iter().map(|(k, _)| k)
    }
}

/// `PythonModuleIndex`.
pub struct PythonModuleIndex {
    pub files: HashSet<String>,
    /// `files` in the `Set`'s order (first insertion), which `pythonReopenScope` walks, in the rest of the import resolver.
    pub file_order: Vec<String>,
    pub package_dirs: Ordered,
    pub dirs: Ordered,
    pub project_roots: Ordered,
    pub local_roots: OrderedMap,
    /// setuptools package-dir, by service and slash-separated import prefix.
    pub named_packages: HashMap<String, HashMap<String, String>>,
    /// `headsByName`: per top-level name, the roots providing it (concrete, namespace).
    pub heads_by_name: RefCell<HashMap<String, Rc<(Vec<String>, Vec<String>)>>>,
}

impl PythonModuleIndex {
    /// About the bytes the index holds (its strings and a few words each).
    pub fn bytes(&self) -> usize {
        let s = |x: &String| x.len() + 32;
        self.files.iter().map(s).sum::<usize>()
            + self.package_dirs.iter().map(s).sum::<usize>()
            + self.dirs.iter().map(s).sum::<usize>()
            + self.project_roots.iter().map(s).sum::<usize>()
            + self.local_roots.keys().map(|k| 2 * s(k)).sum::<usize>()
            + self.named_packages.iter().map(|(root, pkgs)| s(root) + pkgs.iter().map(|(k, v)| s(k) + s(v)).sum::<usize>()).sum::<usize>()
            + self.heads_by_name.borrow().iter().map(|(k, v)| s(k) + v.0.iter().chain(v.1.iter()).map(s).sum::<usize>()).sum::<usize>()
    }
}

fn parent_dir(dir: &str) -> &str {
    match dir.rfind('/') {
        None => "",
        Some(s) => &dir[..s],
    }
}

fn join_rel(dir: &str, rel: &str) -> String {
    if dir.is_empty() { rel.to_string() } else { format!("{dir}/{rel}") }
}

/// `isWithin(dir, scope)`; `scope` `None` is `undefined` (compared as the text `undefined`).
fn is_within(dir: &str, scope: Option<&str>) -> bool {
    match scope {
        Some(scope) => scope.is_empty() || dir == scope || dir.starts_with(&format!("{scope}/")),
        None => dir.starts_with("undefined/"),
    }
}

/// `pythonModuleIndex(context)`.
pub(crate) fn python_module_index(run: &Run) -> X<Rc<PythonModuleIndex>> {
    if let Some(i) = run.memos.python.borrow().clone() {
        return Ok(i);
    }
    let i = Rc::new(build_python_module_index(run)?);
    run.memos.builds.set(run.memos.builds.get() + 1);
    *run.memos.python.borrow_mut() = Some(i.clone());
    Ok(i)
}

fn is_non_project(name: &str) -> bool {
    PYTHON_NON_PROJECT_DIRS.contains(&name)
}

/// `buildPythonModuleIndex(context)`.
pub(crate) fn build_python_module_index(run: &Run) -> X<PythonModuleIndex> {
    let ctx = run.ctx;
    let mut files = HashSet::new();
    let mut file_order = Vec::new();
    let mut package_dirs = Ordered::default();
    let mut dirs = Ordered::default();
    dirs.add(String::new());
    for f in ctx.get_all_files().iter() {
        let norm = f.replace('\\', "/");
        if !norm.ends_with(".py") {
            continue;
        }
        let dir = parent_dir(&norm).to_string();
        if norm == "__init__.py" || norm.ends_with("/__init__.py") {
            package_dirs.add(dir.clone());
        }
        let mut d = dir.as_str();
        while !d.is_empty() && !dirs.has(d) {
            dirs.add(d.to_string());
            d = parent_dir(d);
        }
        if files.insert(norm.clone()) {
            file_order.push(norm);
        }
    }

    let service_reach = |service: &str| -> Option<String> {
        if package_dirs.has(service) {
            return Some(service.to_string());
        }
        let mut a = parent_dir(service);
        while !a.is_empty() {
            if package_dirs.has(a) {
                return Some(service.to_string());
            }
            let last = &a[a.rfind('/').map_or(0, |s| s + 1)..];
            if is_non_project(last) {
                return Some(a.to_string());
            }
            a = parent_dir(a);
        }
        None
    };

    let mut project_roots = Ordered::default();
    let mut named_packages = HashMap::new();
    project_roots.add(String::new());
    let mut local_roots = OrderedMap::default();
    let add_local = |local_roots: &mut OrderedMap, root: String, reach: String| {
        let wider = match local_roots.get(&root) {
            None => true,
            Some(prior) => is_within(prior, Some(&reach)),
        };
        if wider {
            local_roots.set(root, reach);
        }
    };
    for dir in package_dirs.iter() {
        let mut top: &str = dir;
        while !top.is_empty() && package_dirs.has(parent_dir(top)) {
            top = parent_dir(top);
        }
        if !top.is_empty() {
            let p = parent_dir(top).to_string();
            add_local(&mut local_roots, p.clone(), p);
        }
    }
    let in_package = |dir: &str| -> bool {
        let mut d = dir;
        while !d.is_empty() {
            if package_dirs.has(d) {
                return true;
            }
            d = parent_dir(d);
        }
        false
    };
    let mut with_subdirs: HashSet<String> = HashSet::new();
    for dir in dirs.iter() {
        if !dir.is_empty() {
            with_subdirs.insert(parent_dir(dir).to_string());
        }
    }
    for service in dirs.iter() {
        let has_config = files.contains(&join_rel(service, "setup.py"))
            || ctx.file_exists(&join_rel(service, "pyproject.toml"))
            || ctx.file_exists(&join_rel(service, "setup.cfg"));
        let is_service = has_config || service.is_empty();
        if !is_service && (!with_subdirs.contains(service) || in_package(service)) {
            continue;
        }
        let texts: RefCell<HashMap<&'static str, Option<Rc<Vec<u16>>>>> = RefCell::new(HashMap::new());
        let read = |name: &'static str| -> Option<Rc<Vec<u16>>> {
            if let Some(t) = texts.borrow().get(name) {
                return t.clone();
            }
            let file = join_rel(service, name);
            let read_file = match name {
                "pyproject.toml" | "setup.cfg" => is_service,
                "setup.py" => files.contains(&file),
                _ => ctx.file_exists(&file),
            };
            let text = if read_file { ctx.read_file(&file).map(|t| Rc::new(t.to_vec())) } else { None };
            texts.borrow_mut().insert(name, text.clone());
            text
        };
        if is_service {
            let reach = if service.is_empty() { None } else { service_reach(service) };
            let mut roots = vec![service.clone()];
            let src = join_rel(service, "src");
            if dirs.has(&src) && !package_dirs.has(&src) {
                roots.push(src);
            }
            let mut packages = HashMap::new();
            for declared in declared_python_roots(run, &read, service, &mut packages)? {
                if let Ok(declared) = String::from_utf16(&declared) {
                    if dirs.has(&declared) {
                        roots.push(declared);
                    }
                }
            }
            packages.retain(|_, dir| dirs.has(dir));
            if !packages.is_empty() {
                named_packages.insert(service.clone(), packages);
            }
            for root in roots {
                match &reach {
                    None => project_roots.add(root),
                    Some(r) => add_local(&mut local_roots, root, r.clone()),
                }
            }
        }
        for written in declared_python_import_paths(&read)? {
            let Some((root, reach)) = python_import_root_at(service, &written)? else { continue };
            // A path with a lone surrogate names no folder of the index.
            let (Ok(root), Ok(reach)) = (String::from_utf16(&root), String::from_utf16(&reach)) else { continue };
            if !dirs.has(&root) {
                continue;
            }
            if reach.is_empty() {
                project_roots.add(root);
            } else {
                add_local(&mut local_roots, root, reach);
            }
        }
    }
    for root in project_roots.iter() {
        local_roots.delete(root);
    }
    Ok(PythonModuleIndex { files, file_order, package_dirs, dirs, project_roots, local_roots, named_packages, heads_by_name: RefCell::new(HashMap::new()) })
}

fn re(r: Option<&'static JsRegex>) -> X<&'static JsRegex> {
    r.ok_or_else(|| "a pattern with no exact tier under this V8 or Unicode version".to_string())
}

/// `str.match(re)` without `g`: group 1 of the first match.
fn group1(re: &JsRegex, text: &[u16]) -> Option<Vec<u16>> {
    let t = JsText::from_units(text);
    let mut last = 0;
    let m = re.exec(&t, &mut last)?;
    m.get(1).map(|(a, b)| text[a..b].to_vec())
}

fn is_quote(c: u16) -> bool {
    c == b'"' as u16 || c == b'\'' as u16
}

/// `s.replace(/^["']|["']$/g, '')`.
fn unquote(s: &[u16]) -> &[u16] {
    let start = usize::from(s.first().is_some_and(|&c| is_quote(c)));
    let end = if s.len() > start && s.last().is_some_and(|&c| is_quote(c)) { s.len() - 1 } else { s.len() };
    &s[start..end]
}

/// `s.split(sep)` on one unit.
fn split_on(s: &[u16], sep: u16) -> Vec<&[u16]> {
    s.split(|&c| c == sep).collect()
}

fn concat(a: &str, b: &[u16]) -> Vec<u16> {
    let mut v = units(a);
    v.extend_from_slice(b);
    v
}

/// `joinRel` on units.
fn join_rel_u(dir: &str, rel: &[u16]) -> Vec<u16> {
    if dir.is_empty() { rel.to_vec() } else { concat(&format!("{dir}/"), rel) }
}

/// `declaredPythonRoots(read, service, named)`.
fn declared_python_roots(
    run: &Run,
    read: &dyn Fn(&'static str) -> Option<Rc<Vec<u16>>>,
    service: &str,
    named: &mut HashMap<String, String>,
) -> X<Vec<Vec<u16>>> {
    let env = run.env();
    let mut out: Vec<Vec<u16>> = Vec::new();
    let mut add = |raw: &[u16]| {
        // `raw.trim().replace(/^["']|["']$/g, '').replace(/^\.(?:\/|$)/, '').replace(/\/+$/, '')`
        let mut dir: &[u16] = unquote(jstext::trim(raw));
        if dir == [b'.' as u16] {
            dir = &[];
        } else if dir.starts_with(&[b'.' as u16, b'/' as u16]) {
            dir = &dir[2..];
        }
        while dir.last() == Some(&(b'/' as u16)) {
            dir = &dir[..dir.len() - 1];
        }
        if dir.is_empty() || dir.starts_with(&[b'.' as u16, b'.' as u16]) || bare::is_absolute(&env, dir) {
            return;
        }
        out.push(join_rel_u(service, dir));
    };
    let mut packages = |body: &[u16], pattern: &JsRegex| -> X<()> {
        let text = JsText::from_units(body);
        for m in pattern.match_all(&text, 0).map_err(|e| e.0.to_string())? {
            let (Some((a, b)), Some((c, d))) = (m.get(1), m.get(2)) else { continue };
            let Some((dir, _)) = python_import_root_at(service, &body[c..d])? else { continue };
            if let (Ok(name), Ok(dir)) = (String::from_utf16(&body[a..b]), String::from_utf16(&dir)) {
                named.insert(name.replace('.', "/"), dir);
            }
        }
        Ok(())
    };
    if let Some(toml) = read("pyproject.toml").filter(|t| !t.is_empty()) {
        for (table, body) in ini_tables(&toml)? {
            let is = |s: &str| table.iter().copied().eq(s.encode_utf16());
            if is("tool.setuptools.packages.find") {
                // /^\s*where\s*=\s*\[([^\]]*)\]/m
                if let Some(m) = group1(re(crate::jsre_try!(r"^\s*where\s*=\s*\[([^\]]*)\]", "m"))?, &body) {
                    for item in split_on(&m, b',' as u16) {
                        add(item);
                    }
                }
            } else if is("tool.setuptools.package-dir") {
                // /^\s*["']{2}\s*=\s*["']([^"']+)["']/m
                if let Some(m) = group1(re(crate::jsre_try!(r#"^\s*["']{2}\s*=\s*["']([^"']+)["']"#, "m"))?, &body) {
                    add(&m);
                }
                packages(&body, re(crate::jsre_try!(r#"^[ \t]*["']?([\w.]+)["']?[ \t]*=[ \t]*["']([^"'\r\n]+)["']"#, "gm"))?)?;
            } else if is("tool.setuptools") {
                // /package-dir\s*=\s*\{[^}]*?["']{2}\s*=\s*["']([^"']+)["']/
                if let Some(m) = group1(re(crate::jsre_try!(r#"package-dir\s*=\s*\{[^}]*?["']{2}\s*=\s*["']([^"']+)["']"#, ""))?, &body) {
                    add(&m);
                }
                if let Some(inline) = group1(re(crate::jsre_try!(r"^[ \t]*package-dir\s*=\s*\{([^}]*)\}", "m"))?, &body) {
                    packages(&inline, re(crate::jsre_try!(r#"(?:^|,)\s*["']?([\w.]+)["']?[ \t]*=[ \t]*["']([^"'\r\n]+)["']"#, "g"))?)?;
                }
            } else if is("tool.poetry") {
                // /^\s*packages\s*=\s*\[([\s\S]*?)\]\s*$/m, then /\bfrom\s*=\s*["']([^"']+)["']/g
                if let Some(pkgs) = group1(re(crate::jsre_try!(r"^\s*packages\s*=\s*\[([\s\S]*?)\]\s*$", "m"))?, &body) {
                    let from = re(crate::jsre_try!(r#"\bfrom\s*=\s*["']([^"']+)["']"#, "g"))?;
                    let t = JsText::from_units(&pkgs);
                    for m in from.match_all(&t, 0).map_err(|e| e.0.to_string())? {
                        if let Some((a, b)) = m.get(1) {
                            add(&pkgs[a..b]);
                        }
                    }
                }
            } else if is("tool.hatch.build.targets.wheel") {
                // /^\s*packages\s*=\s*\[([^\]]*)\]/m
                if let Some(pkgs) = group1(re(crate::jsre_try!(r"^\s*packages\s*=\s*\[([^\]]*)\]", "m"))?, &body) {
                    for item in split_on(&pkgs, b',' as u16) {
                        let p = unquote(jstext::trim(item));
                        if let Some(last) = p.iter().rposition(|&c| c == b'/' as u16) {
                            add(&p[..last]);
                        }
                    }
                }
            }
        }
    }
    if let Some(cfg) = read("setup.cfg").filter(|t| !t.is_empty()) {
        for (table, body) in ini_tables(&cfg)? {
            let is = |s: &str| table.iter().copied().eq(s.encode_utf16());
            if is("options") {
                // /^\s*package_dir\s*=\s*(?:\n\s+)?=\s*(\S+)\s*$/m
                if let Some(m) = group1(re(crate::jsre_try!(r"^\s*package_dir\s*=\s*(?:\n\s+)?=\s*(\S+)\s*$", "m"))?, &body) {
                    add(&m);
                }
                if let Some(value) = group1(re(crate::jsre_try!(r"^package_dir[ \t]*=(.*(?:\r?\n[ \t]+.*)*)", "m"))?, &body) {
                    packages(&value, re(crate::jsre_try!(r"(?:^|,)[ \t]*([\w.]+)[ \t]*=[ \t]*([^\s,]+)", "gm"))?)?;
                }
            } else if is("options.packages.find") {
                // /^\s*where\s*=\s*(\S+)\s*$/m
                if let Some(m) = group1(re(crate::jsre_try!(r"^\s*where\s*=\s*(\S+)\s*$", "m"))?, &body) {
                    add(&m);
                }
            }
        }
    }
    if let Some(setup) = read("setup.py") {
        if let Some(value) = group1(re(crate::jsre_try!(r"^(?:[ \t]*(?:setuptools\.)?setup\([^\r\n#]*?\b|[ \t]+)package_dir\s*=\s*\{([^}]*)\}", "m"))?, &setup) {
            packages(&value, re(crate::jsre_try!(r#"(?:^|,)\s*["']([\w.]+)["']\s*:\s*["']([^"'\r\n]+)["']"#, "g"))?)?;
        }
    }
    Ok(out)
}

/// `declaredPythonImportPaths(read)`.
pub fn declared_python_import_paths(read: &dyn Fn(&'static str) -> Option<Rc<Vec<u16>>>) -> X<Vec<Vec<u16>>> {
    let mut out: Vec<Vec<u16>> = Vec::new();
    let mut all = pytest_python_path(read)?;
    all.extend(pyright_extra_paths(read)?);
    for written in all {
        if !written.is_empty() && !out.contains(&written) {
            out.push(written);
        }
    }
    Ok(out)
}

/// `tableBodies(content, names)`.
fn table_bodies(content: Option<Rc<Vec<u16>>>, names: &[&str]) -> X<Vec<Vec<u16>>> {
    let Some(content) = content.filter(|c| !c.is_empty()) else { return Ok(Vec::new()) };
    Ok(ini_tables(&content)?
        .into_iter()
        .filter(|(name, _)| names.iter().any(|n| name.iter().copied().eq(n.encode_utf16())))
        .map(|(_, body)| body)
        .collect())
}

/// `pytestPythonPath(file)`.
fn pytest_python_path(file: &dyn Fn(&'static str) -> Option<Rc<Vec<u16>>>) -> X<Vec<Vec<u16>>> {
    let toml = |bodies: Vec<Vec<u16>>| -> X<Vec<Vec<u16>>> {
        let mut out = Vec::new();
        for body in bodies {
            out.extend(toml_path_list(&body, "pythonpath", true)?);
        }
        Ok(out)
    };
    let ini = |bodies: Vec<Vec<u16>>| -> X<Vec<Vec<u16>>> {
        let mut out = Vec::new();
        for body in bodies {
            out.extend(ini_path_list(&body)?);
        }
        Ok(out)
    };
    for name in ["pytest.toml", ".pytest.toml"] {
        let text = file(name);
        if text.is_some() {
            return toml(table_bodies(text, &["pytest"])?);
        }
    }
    for name in ["pytest.ini", ".pytest.ini"] {
        let text = file(name);
        if text.is_some() {
            return ini(table_bodies(text, &["pytest"])?);
        }
    }
    let pyproject = table_bodies(file("pyproject.toml"), &["tool.pytest", "tool.pytest.ini_options"])?;
    if !pyproject.is_empty() {
        return toml(pyproject);
    }
    let tox = table_bodies(file("tox.ini"), &["pytest"])?;
    if !tox.is_empty() {
        return ini(tox);
    }
    ini(table_bodies(file("setup.cfg"), &["tool:pytest"])?)
}

/// `pyrightExtraPaths(file)`.
fn pyright_extra_paths(file: &dyn Fn(&'static str) -> Option<Rc<Vec<u16>>>) -> X<Vec<Vec<u16>>> {
    if let Some(json) = file("pyrightconfig.json") {
        return super::jsonc::pyright_extra_paths(&json).ok_or_else(|| "pyrightconfig.json nested past what the port reads".to_string());
    }
    let mut out = Vec::new();
    for body in table_bodies(file("pyproject.toml"), &["tool.pyright", "tool.basedpyright"])? {
        out.extend(toml_path_list(&body, "extraPaths", false)?);
    }
    Ok(out)
}

/// `tomlPathList(body, key, splitString)`.
pub fn toml_path_list(body: &[u16], key: &str, split_string: bool) -> X<Vec<Vec<u16>>> {
    let key_re = if key == "pythonpath" {
        // /^[ \t]*["']?pythonpath["']?[ \t]*=[ \t]*/m
        re(crate::jsre_try!(r#"^[ \t]*["']?pythonpath["']?[ \t]*=[ \t]*"#, "m"))?
    } else {
        // /^[ \t]*["']?extraPaths["']?[ \t]*=[ \t]*/m
        re(crate::jsre_try!(r#"^[ \t]*["']?extraPaths["']?[ \t]*=[ \t]*"#, "m"))?
    };
    let t = JsText::from_units(body);
    let mut last = 0;
    let Some(at) = key_re.exec(&t, &mut last) else { return Ok(Vec::new()) };
    let mut i = at.end();
    let at_ = |k: usize| body.get(k).copied();
    // The string that starts at `i`, leaving `i` past it; None where there is none on that line.
    let string = |i: &mut usize| -> Option<Vec<u16>> {
        let quote = at_(*i)?;
        if !is_quote(quote) || (at_(*i + 1) == Some(quote) && at_(*i + 2) == Some(quote)) {
            return None;
        }
        let mut value = Vec::new();
        *i += 1;
        while *i < body.len() {
            let ch = body[*i];
            if ch == quote {
                *i += 1;
                return Some(value);
            }
            if ch == b'\n' as u16 || ch == b'\r' as u16 {
                return None;
            }
            if ch == b'\\' as u16 && quote == b'"' as u16 {
                *i += 1;
                if let Some(&c) = body.get(*i) {
                    value.push(c);
                }
            } else {
                value.push(ch);
            }
            *i += 1;
        }
        None
    };
    if at_(i) != Some(b'[' as u16) {
        let one = if split_string { string(&mut i) } else { None };
        return Ok(match one {
            None => Vec::new(),
            Some(one) => one.split(|&c| jstext::is_space(c)).filter(|w| !w.is_empty()).map(<[u16]>::to_vec).collect(),
        });
    }
    let mut out = Vec::new();
    i += 1;
    while i < body.len() && body[i] != b']' as u16 {
        let ch = body[i];
        if ch == b'#' as u16 {
            while i < body.len() && body[i] != b'\n' as u16 {
                i += 1;
            }
        } else if ch == b',' as u16 || ch == b' ' as u16 || ch == b'\t' as u16 || ch == b'\n' as u16 || ch == b'\r' as u16 {
            i += 1;
        } else {
            match string(&mut i) {
                None => break,
                Some(item) => out.push(item),
            }
        }
    }
    Ok(out)
}

/// `iniPathList(body)`.
pub fn ini_path_list(body: &[u16]) -> X<Vec<Vec<u16>>> {
    // /^pythonpath[ \t]*[=:](.*(?:\r?\n[ \t]+.*)*)/m
    let Some(value) = group1(re(crate::jsre_try!(r"^pythonpath[ \t]*[=:](.*(?:\r?\n[ \t]+.*)*)", "m"))?, body) else { return Ok(Vec::new()) };
    // /\s[#;].*$/ and /"([^"]*)"|'([^']*)'|(\S+)/g
    let comment = re(crate::jsre_try!(r"\s[#;].*$", ""))?;
    let words = re(crate::jsre_try!(r#""([^"]*)"|'([^']*)'|(\S+)"#, "g"))?;
    let mut out = Vec::new();
    for line in split_lines_crlf(&value) {
        let text = jstext::trim(line);
        if text.first() == Some(&(b'#' as u16)) || text.first() == Some(&(b';' as u16)) {
            continue;
        }
        let t = JsText::from_units(text);
        let mut last = 0;
        let kept: Vec<u16> = match comment.exec(&t, &mut last) {
            Some(m) => text[..m.start()].iter().chain(text[m.end()..].iter()).copied().collect(),
            None => text.to_vec(),
        };
        let k = JsText::from_units(&kept);
        for m in words.match_all(&k, 0).map_err(|e| e.0.to_string())? {
            let g = m.get(1).or_else(|| m.get(2)).or_else(|| m.get(3)).expect("one group of three");
            out.push(kept[g.0..g.1].to_vec());
        }
    }
    Ok(out)
}

/// `s.split(/\r?\n/)`.
fn split_lines_crlf(s: &[u16]) -> Vec<&[u16]> {
    let mut out = Vec::new();
    let mut start = 0;
    for (i, &c) in s.iter().enumerate() {
        if c == b'\n' as u16 {
            let end = if i > start && s[i - 1] == b'\r' as u16 { i - 1 } else { i };
            out.push(&s[start..end]);
            start = i + 1;
        }
    }
    out.push(&s[start..]);
    out
}

/// `pythonImportRootAt(service, written)`: (root, reach) as units, or None.
pub fn python_import_root_at(service: &str, written: &[u16]) -> X<Option<(Vec<u16>, Vec<u16>)>> {
    let rel: Vec<u16> = jstext::trim(written).iter().map(|&c| if c == b'\\' as u16 { b'/' as u16 } else { c }).collect();
    let starts_drive = rel.len() >= 2 && jstext::is_ascii_letter(rel[0]) && rel[1] == b':' as u16;
    if rel.is_empty() || rel[0] == b'/' as u16 || rel[0] == b'~' as u16 || starts_drive || rel.contains(&(b'$' as u16)) {
        return Ok(None);
    }
    let mut joined = posix::normalize(&join_rel_u(service, &rel));
    while joined.last() == Some(&(b'/' as u16)) {
        joined.pop();
    }
    let dotdot = [b'.' as u16, b'.' as u16];
    if joined == dotdot || joined.starts_with(&[b'.' as u16, b'.' as u16, b'/' as u16]) {
        return Ok(None);
    }
    let root: Vec<u16> = if joined == [b'.' as u16] { Vec::new() } else { joined };
    let svc = units(service);
    let mut reach = svc.clone();
    // isWithin(root, service), on units.
    let within = svc.is_empty() || root == svc || (root.len() > svc.len() && root.starts_with(&svc) && root[svc.len()] == b'/' as u16);
    if within {
        let below: &[u16] = if svc.is_empty() { &root } else { root.get(svc.len() + 1..).unwrap_or(&[]) };
        let mut at = svc.clone();
        for segment in below.split(|&c| c == b'/' as u16) {
            if segment.is_empty() {
                break;
            }
            at = if at.is_empty() { segment.to_vec() } else { [&at[..], &[b'/' as u16], segment].concat() };
            if PYTHON_NON_PROJECT_DIRS.iter().any(|n| n.encode_utf16().eq(segment.iter().copied())) {
                reach = at.clone();
                break;
            }
        }
    }
    Ok(Some((root, reach)))
}

/// `iniTables(content)`: (name, body) of each `[table]`, units.
pub fn ini_tables(content: &[u16]) -> X<Vec<(Vec<u16>, Vec<u16>)>> {
    // /^[ \t]*(\[\[[^\[\]\n]+\]\]|\[[^\[\]\n]+\])[ \t]*(?:#.*)?$/gm
    let header = re(crate::jsre_try!(r"^[ \t]*(\[\[[^\[\]\n]+\]\]|\[[^\[\]\n]+\])[ \t]*(?:#.*)?$", "gm"))?;
    let t = JsText::from_units(content);
    let headers = header.match_all(&t, 0).map_err(|e| e.0.to_string())?;
    let mut out = Vec::with_capacity(headers.len());
    for (i, h) in headers.iter().enumerate() {
        let end = headers.get(i + 1).map_or(content.len(), |n| n.start());
        let (a, b) = h.get(1).expect("the header group");
        let raw = &content[a..b];
        // `header.replace(/^\[+|\]+$/g, '').trim().replace(/["']/g, '')`
        let mut s = 0;
        while s < raw.len() && raw[s] == b'[' as u16 {
            s += 1;
        }
        let mut e = raw.len();
        while e > s && raw[e - 1] == b']' as u16 {
            e -= 1;
        }
        let name: Vec<u16> = jstext::trim(&raw[s..e]).iter().copied().filter(|&c| !is_quote(c)).collect();
        let name = if raw.starts_with(&[b'[' as u16, b'[' as u16]) { [&units("[[")[..], &name, &units("]]")[..]].concat() } else { name };
        out.push((name, content[h.end()..end].to_vec()));
    }
    Ok(out)
}

/// `pythonModuleAt(base, index)`.
fn python_module_at(base: &str, index: &PythonModuleIndex) -> Option<String> {
    let init = join_rel(base, "__init__.py");
    if index.files.contains(&init) {
        return Some(init);
    }
    let py = format!("{base}.py");
    index.files.contains(&py).then_some(py)
}

/// `pythonModuleUnder(root, relPath, index)`.
fn python_module_under(root: &str, rel_path: &str, index: &PythonModuleIndex) -> Option<String> {
    let parts: Vec<&str> = rel_path.split('/').collect();
    let mut base = root.to_string();
    for part in &parts[..parts.len() - 1] {
        base = join_rel(&base, part);
        if index.files.contains(&join_rel(&base, "__init__.py")) {
            continue;
        }
        if index.files.contains(&format!("{base}.py")) || !index.dirs.has(&base) {
            return None;
        }
    }
    python_module_at(&join_rel(root, rel_path), index)
}

/// `pythonModuleFromRoot`: only absolute imports see a named package-dir.
fn python_module_from_root(root: &str, rel_path: &str, index: &PythonModuleIndex) -> Option<String> {
    if let Some(packages) = index.named_packages.get(root) {
        let mut name = rel_path;
        while !name.is_empty() {
            if let Some(dir) = packages.get(name) {
                if name != rel_path {
                    return python_module_under(dir, &rel_path[name.len() + 1..], index);
                }
                let init = join_rel(dir, "__init__.py");
                return index.files.contains(&init).then_some(init);
            }
            name = parent_dir(name);
        }
    }
    python_module_under(root, rel_path, index)
}

#[derive(PartialEq)]
enum HeadKind {
    Concrete,
    Namespace,
}

/// `pythonHeadKind(root, head, index)`.
fn python_head_kind(root: &str, head: &str, index: &PythonModuleIndex) -> Option<HeadKind> {
    let packages = index.named_packages.get(root);
    if let Some(dir) = packages.and_then(|p| p.get(head)) {
        return Some(if index.package_dirs.has(dir) { HeadKind::Concrete } else { HeadKind::Namespace });
    }
    let base = join_rel(root, head);
    if python_module_at(&base, index).is_some() {
        return Some(HeadKind::Concrete);
    }
    if packages.is_some_and(|p| p.keys().any(|name| name.split_once('/').is_some_and(|(h, _)| h == head))) {
        return Some(HeadKind::Namespace);
    }
    index.dirs.has(&base).then_some(HeadKind::Namespace)
}

/// `pythonRootHeads(head, index)`.
fn python_root_heads(head: &str, index: &PythonModuleIndex) -> Rc<(Vec<String>, Vec<String>)> {
    if let Some(h) = index.heads_by_name.borrow().get(head) {
        return h.clone();
    }
    let mut concrete = Vec::new();
    let mut namespace = Vec::new();
    for root in index.project_roots.iter().chain(index.local_roots.keys()) {
        match python_head_kind(root, head, index) {
            Some(HeadKind::Concrete) => concrete.push(root.clone()),
            Some(HeadKind::Namespace) => namespace.push(root.clone()),
            None => {}
        }
    }
    let h = Rc::new((concrete, namespace));
    index.heads_by_name.borrow_mut().insert(head.to_string(), h.clone());
    h
}

/// `resolvePythonModule(specifier, fromFile, context)`.
pub fn resolve_python_module(run: &Run, specifier: &str, from_file: &str) -> X<Option<String>> {
    // /^\.*[\w.]*$/ (every unit a word unit or a dot), and not empty.
    if specifier.is_empty() || !specifier.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'.') {
        return Ok(None);
    }
    let index = python_module_index(run)?;
    let from = from_file.replace('\\', "/");
    let importer_dir = parent_dir(&from).to_string();

    let dots = specifier.len() - specifier.trim_start_matches('.').len();
    if dots > 0 {
        let mut base = importer_dir.clone();
        for _level in 1..dots {
            if index.package_dirs.has(&base) && !index.package_dirs.has(parent_dir(&base)) {
                return Ok(None);
            }
            if base.is_empty() {
                return Ok(None);
            }
            base = parent_dir(&base).to_string();
        }
        let rest = &specifier[dots..];
        if !rest.is_empty() {
            return Ok(python_module_under(&base, &rest.replace('.', "/"), &index));
        }
        let init = join_rel(&base, "__init__.py");
        return Ok(index.files.contains(&init).then_some(init));
    }

    let rel_path = specifier.replace('.', "/");
    let head = specifier.split('.').next().unwrap_or("");

    let mut containing: Vec<String> = Vec::new();
    let head_under = |dir: &str| join_rel(dir, head);
    let mut dir: Option<String> = Some(importer_dir.clone());
    while let Some(d) = dir {
        let hu = head_under(&d);
        let is_root = index.project_roots.has(&d)
            || index.local_roots.has(&d)
            || (!index.package_dirs.has(&d) && (d == importer_dir || importer_dir == hu || importer_dir.starts_with(&format!("{hu}/"))));
        if is_root {
            containing.push(d.clone());
        }
        dir = if d.is_empty() { None } else { Some(parent_dir(&d).to_string()) };
    }

    let mut head_is_local = false;
    for root in &containing {
        if let Some(hit) = python_module_from_root(root, &rel_path, &index) {
            return Ok(Some(hit));
        }
        if python_head_kind(root, head, &index) == Some(HeadKind::Concrete) {
            head_is_local = true;
        }
    }
    if head_is_local {
        return Ok(None);
    }

    let heads = python_root_heads(head, &index);
    let reaches = |root: &str| -> bool {
        !containing.iter().any(|c| c == root) && (index.project_roots.has(root) || is_within(&importer_dir, index.local_roots.get(root)))
    };
    let concrete: Vec<&String> = heads.0.iter().filter(|r| reaches(r)).collect();
    if !concrete.is_empty() {
        return Ok(if concrete.len() == 1 { python_module_from_root(concrete[0], &rel_path, &index) } else { None });
    }
    let mut found: Option<String> = None;
    for root in &heads.1 {
        if !reaches(root) {
            continue;
        }
        let Some(hit) = python_module_from_root(root, &rel_path, &index) else { continue };
        if found.as_ref().is_some_and(|f| *f != hit) {
            return Ok(None);
        }
        found = Some(hit);
    }
    match found {
        Some(f) => Ok(Some(f)),
        None => python_module_of_script(run, specifier, &rel_path, from_file, &importer_dir, &index),
    }
}

/// `isPythonModuleLevelDef(n)`.
fn is_python_module_level_def(kind: &str, qualified_name: &str) -> bool {
    PYTHON_MODULE_LEVEL_KINDS.contains(&kind) && !qualified_name.contains("::")
}

/// `pythonModuleOfScript(specifier, relPath, fromFile, importerDir, index, context)`.
fn python_module_of_script(run: &Run, specifier: &str, rel_path: &str, from_file: &str, importer_dir: &str, index: &PythonModuleIndex) -> X<Option<String>> {
    let ctx = run.ctx;
    if PYTHON_STDLIB_MODULES.contains(&specifier.split('.').next().unwrap_or("")) {
        return Ok(None);
    }
    let mappings = ctx.get_import_mappings(from_file, "python");
    let taken: Vec<String> = imports_from(&mappings, specifier).iter().filter(|imp| !imp.is_namespace).map(|imp| imp.exported_name.clone()).collect();
    if taken.is_empty() {
        return Ok(None);
    }
    let mut dir = importer_dir.to_string();
    while !dir.is_empty() {
        let next = parent_dir(&dir).to_string();
        if dir != importer_dir && index.package_dirs.has(&dir) {
            dir = next;
            continue;
        }
        if let Some(file) = python_module_under(&dir, rel_path, index) {
            if imports_from(&ctx.get_import_mappings(&file, "python"), specifier).is_empty() {
                let nodes = ctx.get_nodes_in_file(&file);
                let defined: HashSet<&str> = nodes.iter().filter(|n| is_python_module_level_def(n.kind, &n.qualified_name)).map(|n| n.name.as_str()).collect();
                if taken.iter().all(|name| defined.contains(name.as_str())) {
                    return Ok(Some(file));
                }
            }
        }
        dir = next;
    }
    Ok(None)
}

/// Test support: one of the config readers on a text, its answer as JSON
/// (`null` where the port is not exact): `iniTables`, `tomlPathList` (`arg`:
/// `pythonpath`, `pythonpath!` to split a plain string, `extraPaths`),
/// `iniPathList`, `pythonImportRootAt` (`arg`: the service),
/// `pyrightExtraPaths`; `declaredPythonImportPaths` and `declaredPythonRoots`
/// take `text` as a JSON object of file name → text (`arg`: the service, then
/// NUL and `win32` or `posix`). `json:<name>`: `text` a JSON list of inputs
/// (each as `JSON.stringify` writes it, so a lone surrogate crosses), the
/// answers a JSON list.
pub fn debug_step(name: &str, text: &[u16], arg: &str) -> Option<Result<String, String>> {
    if let Some(inner) = name.strip_prefix("json:") {
        let Some(inputs) = crate::jsjson::parse(text).ok().and_then(crate::jsjson::Value::into_arr) else {
            return Some(Err("inputs that are not a JSON list".into()));
        };
        let mut answers = Vec::with_capacity(inputs.len());
        for input in inputs {
            let Some(units) = input.units() else { return Some(Err("an input that is not a string".into())) };
            match debug_one(inner, &units, arg)? {
                Ok(a) => answers.push(a),
                Err(e) => return Some(Err(e)),
            }
        }
        return Some(Ok(format!("[{}]", answers.join(","))));
    }
    debug_one(name, text, arg)
}

fn debug_one(name: &str, text: &[u16], arg: &str) -> Option<Result<String, String>> {
    let js = |u: &[u16]| crate::jspath::json_units(u);
    let list = |v: &[Vec<u16>]| format!("[{}]", v.iter().map(|s| js(s)).collect::<Vec<_>>().join(","));
    let out = |r: X<String>| Ok(r.unwrap_or_else(|_| "null".into()));
    Some(match name {
        "iniTables" => out(ini_tables(text).map(|t| format!("[{}]", t.iter().map(|(n, b)| format!("[{},{}]", js(n), js(b))).collect::<Vec<_>>().join(",")))),
        "tomlPathList" => {
            let (key, split) = match arg {
                "pythonpath" => ("pythonpath", false),
                "pythonpath!" => ("pythonpath", true),
                _ => ("extraPaths", false),
            };
            out(toml_path_list(text, key, split).map(|v| list(&v)))
        }
        "iniPathList" => out(ini_path_list(text).map(|v| list(&v))),
        "pythonImportRootAt" => out(python_import_root_at(arg, text).map(|r| match r {
            None => "null".into(),
            Some((root, reach)) => format!("{{\"root\":{},\"reach\":{}}}", js(&root), js(&reach)),
        })),
        "pyrightExtraPaths" => Ok(super::jsonc::pyright_extra_paths(text).map_or("null".into(), |v| list(&v))),
        "declaredPythonImportPaths" | "declaredPythonRoots" => {
            let files = match crate::jsjson::parse(text) {
                Ok(v) => v,
                Err(_) => return Some(Err("files that are not JSON".into())),
            };
            let read = |n: &'static str| files.get(n).and_then(|v| v.units()).map(Rc::new);
            if name == "declaredPythonImportPaths" {
                out(declared_python_import_paths(&read).map(|v| list(&v)))
            } else {
                let (service, flavour) = arg.split_once('\0').unwrap_or((arg, "posix"));
                let ctx = super::data_context::DataContext::default();
                let memos = Rc::new(super::import_path::ImportMemos::default());
                let mut run = Run::new(&ctx, memos);
                run.set_platform(flavour == "win32");
                out(declared_python_roots(&run, &read, service, &mut HashMap::new()).map(|v| list(&v)))
            }
        }
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn u(s: &str) -> Vec<u16> {
        units(s)
    }
    #[test]
    fn readers_written_cases() {
        // Needs the regex layer's V8 profile: set it as the loader would.
        crate::jsre::engine::set_runtime("12.4.254.21-node.33");
        crate::jsunicode::set_runtime("16.0");
        let t = ini_tables(&u("[tool.pytest.ini_options]\r\npythonpath = [\"src\", 'lib'] # c\r\n[[x.y]]\nz=1\n")).unwrap();
        assert_eq!(t.len(), 2);
        assert_eq!(String::from_utf16_lossy(&t[0].0), "tool.pytest.ini_options");
        assert_eq!(String::from_utf16_lossy(&t[1].0), "[[x.y]]");
        let l = toml_path_list(&t[0].1, "pythonpath", true).unwrap();
        assert_eq!(l, vec![u("src"), u("lib")]);
        assert_eq!(toml_path_list(&u("\npythonpath = \"a b\"\n"), "pythonpath", true).unwrap(), vec![u("a"), u("b")]);
        assert_eq!(ini_path_list(&u("\npythonpath = a \"b c\" #x\n  d ;e\n")).unwrap(), vec![u("a"), u("b c"), u("d")]);
        assert_eq!(python_import_root_at("svc", &u("tests/support")).unwrap(), Some((u("svc/tests/support"), u("svc/tests"))));
        assert_eq!(python_import_root_at("", &u("../x")).unwrap(), None);
        assert_eq!(python_import_root_at("a", &u("..")).unwrap(), Some((u(""), u("a"))));
    }
}
