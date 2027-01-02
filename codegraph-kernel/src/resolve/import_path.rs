//! `resolveImportPath` (src/resolution/import-resolver.ts): what an import
//! statement names, as the project file it means. Ported statement for
//! statement with everything it reaches in import-resolver.ts (the dispatcher
//! and its memo, relative and aliased imports with the extension tables, a
//! folder's `package.json` `main`, emitted `.js` specifiers, the app's own
//! config, `isExternalImport`, COBOL copybooks, the C and C++ include-directory
//! search), path-aliases.ts and workspace-packages.ts (`module_config.rs`), and
//! Python's module index (`python_modules.rs`).
//!
//! **Node's `path`.** Every `path.x` of the reference is `jspath::bare::x` here
//! (the platform's flavour) and every `path.posix.x` is `jspath::posix::x`:
//! `fromDir`, `resolveRelativeImport`, `applyAliases` and
//! `aliasAndBaseUrlCandidates` use the platform's, `relativeDirectoryMain`,
//! `indexedSpelling` and Python's import paths the posix one.
//!
//! **The memos** (`ImportMemos`) are the reference's per-context ones, kept
//! per context object (view) of the session: `importPathMemos` (key
//! `language\0fromFile\0importPath`), `cppIncludeSearches` (key
//! `language\0importPath`), `cobolCopybookIndexes`, `pythonModuleIndexes` (with
//! its `headsByName`). The reference drops them in `clearImportResolverMemos`,
//! which the resolver calls from `clearCaches` only; the route tells the kernel
//! there (`resolveDropImportMemos`), so they live exactly as long as the
//! reference's, and NOT for the session's epoch, which also moves at
//! `warmCaches`, `adoptProjectScans` and `getModuleConfigSnapshot`, where the
//! reference keeps them. A run that defers stores nothing.
//!
//! **Effects.** `relativeDirectoryMain` calls `noteModuleConfigFile` for each
//! manifest it reads. The port does not call it: it returns each as an effect
//! (`Context::push_effect`), which the route performs when the route is on and
//! compares with the reference's when checking. A memo hit has none, as in the
//! reference.
//!
//! **Quirks kept** (each also in docs/design/kernel-resolution.md):
//! - `resolveRelativeImport` accepts a path that leaves the project root
//!   (`../x` relative to it is asked of `fileExists`); `relativeDirectoryMain`
//!   and `applyAliases` refuse one.
//! - `resolveCobolCopybook` reads the extension of a file with no `.` as its
//!   last character (`slice(lastIndexOf('.'))` of -1).
//! - `isExternalImport` treats a workspace import resolving to `''` as no
//!   workspace import.
//! - `resolveAliasedImport` asks the nearest alias map only for a non-empty
//!   `fromFile`, and tries the root map after it only when the two are
//!   different objects.
//! - `resolveFromOwnConfig` reads a context without `isIndexedFile` or
//!   `isDeclaredPackage` as indexing every file and declaring every package.
//! - `findSourceForEmittedSpecifier` stops at the first emitted extension the
//!   path ends with, found or not.
//! - `builtSourcesOf` reads only the first folder of a target.
//!
//! **Patterns**, all written by hand beside their JavaScript source (each is a
//! literal test, a suffix or a single class): `/\\/g`, `/\.h$/`, `/^﻿/`,
//! `/\.js$/` and its three siblings, `/\/\/|(?:^|\/)\.\.?(?:\/|$)/`,
//! `/(?<![\w$.])(?:document|window)\s*[.[]/`, `BUILD_ROOT`, `BUILD_FORMAT`,
//! `EMITTED_EXTENSION`, `/^[A-Za-z][\w+.-]*:/`, `/\/{2,}/g`.

use super::context::{Context, Member};
use super::module_config::{self as mc, len16, slashes, string_of, units, AliasMap, WorkspaceImportTargets};
use super::python_modules;
use super::strip;
use crate::jspath::{bare, posix, PathEnv, U16};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

/// A result of the port, or why it is not exact (the route defers).
pub type X<T> = Result<T, String>;

/// The import resolver's memos of one context object (see the module comment).
#[derive(Default)]
pub struct ImportMemos {
    /// `importPathMemos`: `language\0fromFile\0importPath` → the answer.
    pub paths: RefCell<HashMap<String, Option<String>>>,
    /// `cppIncludeSearches`: `language\0importPath` → the answer.
    pub cpp: RefCell<HashMap<String, Option<String>>>,
    /// `cobolCopybookIndexes`.
    pub cobol: RefCell<Option<Rc<CobolIndex>>>,
    /// `pythonModuleIndexes`.
    pub python: RefCell<Option<Rc<python_modules::PythonModuleIndex>>>,
    /// How many indexes were built (test support: an index is built once per memo).
    pub builds: std::cell::Cell<u32>,
    /// `resolveViaImport`'s memos of the same context object (via_import.rs):
    /// the reference drops them in the same `clearCaches` block, on the same
    /// object, so they live and go with these.
    pub via: super::via_import::ViaMemos,
    /// The view these memos are of, and the session's journal of `paths`
    /// inserts (`Journal`): set by the context that keeps them.
    pub journal: RefCell<Option<(u32, Rc<RefCell<Journal>>)>>,
}

/// A session's journal of the `importPathMemos` entries made since a mark,
/// the only memo whose miss has an effect (`noteModuleConfigFile`). Frames
/// nest: a run of a ported caller marks one (lib.rs: its entries go when the
/// run defers, so a deferred run stores nothing and the reference, asked
/// next, notes what it reads), and check mode marks one around the
/// reference's run (kernel-route.ts: the kernel's run then sees the memo as it
/// was before the reference ran, and its own effects are compared with the
/// reference's; the reference's entries come back if the kernel defers).
#[derive(Default)]
pub struct Journal {
    /// Open frames, innermost last: each entry's view and key.
    pub frames: Vec<Vec<(u32, String)>>,
    /// Entries a check frame took out (`swap`), innermost last, with their answers.
    pub stashed: Vec<Vec<(u32, String, Option<String>)>>,
}

impl ImportMemos {
    /// Record a `paths` entry just made in the innermost open frame.
    pub fn journaled(&self, key: &str) {
        if let Some((view, j)) = self.journal.borrow().as_ref() {
            if let Some(top) = j.borrow_mut().frames.last_mut() {
                top.push((*view, key.to_string()));
            }
        }
    }
    /// The entries of the two answer memos, and about the bytes every memo
    /// holds (strings by their length and a few words each; the indexes by
    /// their strings).
    pub fn size(&self) -> (usize, usize) {
        const ENTRY: usize = 3 * std::mem::size_of::<String>() + 16;
        let mut keys = 0;
        let mut bytes = 0;
        for m in [&self.paths, &self.cpp] {
            let m = m.borrow();
            keys += m.len();
            bytes += m.iter().map(|(k, v)| ENTRY + k.len() + v.as_ref().map_or(0, String::len)).sum::<usize>();
        }
        if let Some(c) = self.cobol.borrow().as_ref() {
            bytes += c.by_stem.iter().map(|(k, v)| ENTRY + k.len() * 2 + v.iter().map(|p| p.len() + 24).sum::<usize>()).sum::<usize>();
        }
        if let Some(p) = self.python.borrow().as_ref() {
            bytes += p.bytes();
        }
        (keys, bytes)
    }
}

/// `cobolCopybookIndexes`' value: a lower-cased stem → the file paths with it, in `getNodesByKind('file')` order.
pub struct CobolIndex {
    by_stem: HashMap<Vec<u16>, Vec<String>>,
}

/// `EXTENSION_RESOLUTION[language] || []`.
pub fn extensions(language: &str) -> &'static [&'static str] {
    match language {
        "typescript" => &[".ts", ".tsx", ".d.ts", ".js", ".jsx", "/index.ts", "/index.tsx", "/index.js", "/index.jsx"],
        "arkts" => &[".ets", ".ts", ".d.ts", ".js", "/Index.ets", "/index.ets", "/index.ts", "/index.js"],
        "javascript" => &[".js", ".jsx", ".mjs", ".cjs", ".xsjs", ".xsjslib", ".ts", ".tsx", "/index.js", "/index.jsx", "/index.ts", "/index.tsx"],
        "tsx" => &[".tsx", ".ts", ".d.ts", ".js", ".jsx", "/index.tsx", "/index.ts", "/index.js", "/index.jsx"],
        "jsx" => &[".jsx", ".js", ".tsx", ".ts", "/index.jsx", "/index.js", "/index.tsx", "/index.ts"],
        "svelte" => &[".ts", ".js", ".svelte", ".tsx", ".jsx", "/index.ts", "/index.js", "/index.svelte"],
        "vue" => &[".ts", ".js", ".vue", ".tsx", ".jsx", "/index.ts", "/index.js", "/index.vue"],
        "astro" => &[".ts", ".js", ".astro", ".tsx", ".jsx", "/index.ts", "/index.js", "/index.astro"],
        "python" => &[".py", "/__init__.py"],
        "go" => &[".go"],
        "rust" => &[".rs", "/mod.rs"],
        "java" => &[".java"],
        "c" => &[".h", ".c"],
        "cpp" => &[".h", ".hpp", ".hxx", ".cpp", ".cc", ".cxx"],
        "csharp" => &[".cs"],
        "php" => &[".php"],
        "ruby" => &[".rb"],
        "crystal" => &[".cr"],
        "objc" => &[".h", ".m", ".mm"],
        "nix" => &[".nix", "/default.nix"],
        _ => &[],
    }
}

/// The languages `EXTENSION_RESOLUTION` has a list for, in its order (the test holds it to the TypeScript table).
pub const EXTENSION_LANGUAGES: [&str; 20] =
    ["typescript", "arkts", "javascript", "tsx", "jsx", "svelte", "vue", "astro", "python", "go", "rust", "java", "c", "cpp", "csharp", "php", "ruby", "crystal", "objc", "nix"];

/// `ESM_IMPORT_LANGUAGES`.
pub const ESM_IMPORT_LANGUAGES: [&str; 8] = ["typescript", "tsx", "javascript", "jsx", "arkts", "svelte", "vue", "astro"];
/// `FOLDER_MAIN_LANGUAGES`.
pub const FOLDER_MAIN_LANGUAGES: [&str; 4] = ["javascript", "typescript", "tsx", "jsx"];
/// `EMITTED_SPECIFIER_LANGUAGES`.
pub const EMITTED_SPECIFIER_LANGUAGES: [&str; 8] = ["typescript", "tsx", "javascript", "jsx", "vue", "svelte", "astro", "arkts"];
/// `EMITTED_TO_SOURCE_EXTENSIONS`: the emitted extension (`/\.js$/` …) and its sources, in order.
pub const EMITTED_TO_SOURCE_EXTENSIONS: [(&str, &[&str]); 4] =
    [(".js", &[".ts", ".tsx", ".d.ts"]), (".jsx", &[".tsx"]), (".mjs", &[".mts", ".d.mts"]), (".cjs", &[".cts", ".d.cts"])];
/// The Node built-ins `isExternalImport` lists for the ES-module languages.
pub const NODE_BUILTINS: [&str; 12] = ["fs", "path", "os", "crypto", "http", "https", "url", "util", "events", "stream", "child_process", "buffer"];
/// The Python standard library modules `isExternalImport` lists.
pub const PYTHON_EXTERNAL_STDLIB: [&str; 10] = ["os", "sys", "json", "re", "math", "datetime", "collections", "typing", "pathlib", "logging"];
/// `fallbackAliases` of `resolveAliasedImport`, in order.
pub const FALLBACK_ALIASES: [(&str, &str); 6] = [("@/", "src/"), ("~/", "src/"), ("@src/", "src/"), ("src/", "src/"), ("@app/", "app/"), ("app/", "app/")];

/// `C_CPP_STDLIB_HEADERS`.
pub const C_CPP_STDLIB_HEADERS: &[&str] = &[
    "assert.h", "complex.h", "ctype.h", "errno.h", "fenv.h", "float.h", "inttypes.h", "iso646.h", "limits.h", "locale.h", "math.h", "setjmp.h",
    "signal.h", "stdalign.h", "stdarg.h", "stdatomic.h", "stdbool.h", "stddef.h", "stdint.h", "stdio.h", "stdlib.h", "stdnoreturn.h", "string.h",
    "tgmath.h", "threads.h", "time.h", "uchar.h", "wchar.h", "wctype.h", "cassert", "ccomplex", "cctype", "cerrno", "cfenv", "cfloat",
    "cinttypes", "ciso646", "climits", "clocale", "cmath", "csetjmp", "csignal", "cstdalign", "cstdarg", "cstdbool", "cstddef", "cstdint",
    "cstdio", "cstdlib", "cstring", "ctgmath", "ctime", "cuchar", "cwchar", "cwctype", "algorithm", "any", "array", "atomic", "barrier", "bit",
    "bitset", "charconv", "chrono", "codecvt", "compare", "complex", "concepts", "condition_variable", "coroutine", "deque", "exception",
    "execution", "expected", "filesystem", "format", "forward_list", "fstream", "functional", "future", "generator", "initializer_list",
    "iomanip", "ios", "iosfwd", "iostream", "istream", "iterator", "latch", "limits", "list", "locale", "map", "mdspan", "memory",
    "memory_resource", "mutex", "new", "numbers", "numeric", "optional", "ostream", "print", "queue", "random", "ranges", "ratio", "regex",
    "scoped_allocator", "semaphore", "set", "shared_mutex", "source_location", "span", "spanstream", "sstream", "stack", "stacktrace",
    "stdexcept", "stdfloat", "stop_token", "streambuf", "string", "string_view", "strstream", "syncstream", "system_error", "thread", "tuple",
    "type_traits", "typeindex", "typeinfo", "unordered_map", "unordered_set", "utility", "valarray", "variant", "vector", "version",
];

/// One call of the port: the context, the memos of its view, the effects it
/// would make, and what `path` reads of the process.
pub struct Run<'c> {
    pub ctx: &'c dyn Context,
    pub memos: Rc<ImportMemos>,
    /// `noteModuleConfigFile` calls, in order, made only if the call answers.
    effects: RefCell<Vec<String>>,
    cwd: Box<dyn Fn() -> Option<U16> + 'c>,
    drive: Box<dyn Fn(&[u16]) -> Option<Option<U16>> + 'c>,
    is_windows: bool,
}

impl<'c> Run<'c> {
    pub fn new(ctx: &'c dyn Context, memos: Rc<ImportMemos>) -> Run<'c> {
        Run {
            ctx,
            memos,
            effects: RefCell::new(Vec::new()),
            cwd: Box::new(move || ctx.process_cwd()),
            drive: Box::new(move |d| ctx.drive_cwd(d)),
            is_windows: ctx.path_platform_is_windows(),
        }
    }

    /// Read bare `path.x` as the other platform's flavour (test support).
    pub fn set_platform(&mut self, is_windows: bool) {
        self.is_windows = is_windows;
    }

    /// What `path` reads: the platform, the working directories, the case tables.
    pub fn env(&self) -> PathEnv<'_> {
        PathEnv { is_windows: self.is_windows, cwd: &*self.cwd, drive_cwd: &*self.drive, tables: crate::jsunicode::runtime() }
    }

    /// The effects of a call that answered, handed to the context.
    pub fn flush_effects(&self) {
        for f in self.effects.borrow_mut().drain(..) {
            self.ctx.push_effect(Member::NoteModuleConfigFile, &f);
        }
    }
}

fn is_esm(language: &str) -> bool {
    ESM_IMPORT_LANGUAGES.contains(&language)
}

/// `resolveImportPath(importPath, fromFile, language, context)` on a context
/// that keeps memos (`Context::import_memos`); the effects go to the context
/// when the call answers. `Err`: not exact (the caller defers).
pub fn resolve_import_path(ctx: &dyn Context, import_path: &str, from_file: &str, language: &str) -> X<Option<String>> {
    let memos = ctx.import_memos().ok_or("a context that keeps no import memos")?;
    let run = Run::new(ctx, memos);
    let answer = resolve_import_path_in(&run, import_path, from_file, language)?;
    run.flush_effects();
    Ok(answer)
}

/// The same, in a run.
pub fn resolve_import_path_in(run: &Run, import_path: &str, from_file: &str, language: &str) -> X<Option<String>> {
    let key = format!("{language}\0{from_file}\0{import_path}");
    if let Some(hit) = run.memos.paths.borrow().get(&key) {
        return Ok(hit.clone());
    }
    let resolved = resolve_import_path_uncached(run, import_path, from_file, language)?;
    run.memos.paths.borrow_mut().insert(key.clone(), resolved.clone());
    run.memos.journaled(&key);
    Ok(resolved)
}

/// What a ported function calls for `context.resolveModuleFile?.(source,
/// fromFile, language)`: `None` where the context has no such member; else
/// the port's answer, directly, when the context's member is
/// `resolveImportPath` on the context itself (`module_file_is_self`, the
/// resolver's own context) and it keeps memos, and the host's member
/// otherwise (or where the port is not exact). A direct answer's effects
/// join the run's.
pub fn resolve_module_file(ctx: &dyn Context, source: &str, from_file: &str, language: &str) -> Option<Option<String>> {
    if !ctx.has(Member::ResolveModuleFile) {
        return None;
    }
    if ctx.module_file_is_self() && super::KNOWN_LANGUAGES.contains(&language) {
        if let Ok(answer) = resolve_import_path(ctx, source, from_file, language) {
            return Some(answer);
        }
    }
    ctx.resolve_module_file(source, from_file, language)
}

fn resolve_import_path_uncached(run: &Run, import_path: &str, from_file: &str, language: &str) -> X<Option<String>> {
    let ctx = run.ctx;
    if language == "cobol" {
        return resolve_cobol_copybook(run, import_path, from_file);
    }
    if is_external_import(run, import_path, language, true, Some(from_file))? {
        return resolve_from_own_config(run, import_path, from_file, language);
    }
    if language == "python" {
        return python_modules::resolve_python_module(run, import_path, from_file);
    }
    let project_root = ctx.get_project_root();
    let env = run.env();
    let joined = bare::join(&env, &[&units(&project_root), &units(from_file)]).ok_or("path.join is not exact here")?;
    let from_dir = bare::dirname(&env, &joined);
    if import_path.starts_with('.') {
        return resolve_relative_import(run, import_path, &from_dir, language);
    }
    if let Some(aliased) = resolve_aliased_import(run, import_path, &project_root, language, Some(from_file))? {
        if !aliased.is_empty() {
            return Ok(Some(aliased));
        }
    }
    if language == "c" || language == "cpp" {
        return resolve_cpp_include_path(run, import_path, language);
    }
    Ok(None)
}

/// `str.toLowerCase()` (`None`: not exact).
fn lower(u: &[u16]) -> X<Vec<u16>> {
    crate::jsstring::to_lower_case(u).ok_or_else(|| "toLowerCase outside ASCII with no case tables".to_string())
}

/// `resolveCobolCopybook(member, fromFile, context)`.
fn resolve_cobol_copybook(run: &Run, member: &str, from_file: &str) -> X<Option<String>> {
    let index = {
        let cached = run.memos.cobol.borrow().clone();
        match cached {
            Some(i) => i,
            None => {
                let mut by_stem: HashMap<Vec<u16>, Vec<String>> = HashMap::new();
                for file_node in run.ctx.get_nodes_by_kind("file").iter() {
                    let normalized = units(&slashes(&file_node.file_path));
                    // `normalized.split('/').pop() ?? ''`
                    let base = match normalized.iter().rposition(|&c| c == b'/' as u16) {
                        Some(s) => &normalized[s + 1..],
                        None => &normalized[..],
                    };
                    let dot = base.iter().rposition(|&c| c == b'.' as u16);
                    let stem_raw = match dot {
                        Some(d) if d > 0 => &base[..d],
                        _ => base,
                    };
                    let stem = lower(stem_raw)?;
                    by_stem.entry(stem).or_default().push(file_node.file_path.clone());
                }
                let i = Rc::new(CobolIndex { by_stem });
                run.memos.builds.set(run.memos.builds.get() + 1);
                *run.memos.cobol.borrow_mut() = Some(i.clone());
                i
            }
        }
    };
    let Some(candidates) = index.by_stem.get(&lower(&units(member))?) else { return Ok(None) };
    if candidates.is_empty() {
        return Ok(None);
    }
    // `fromFile.replace(/\\/g, '/').split('/').slice(0, -1).join('/')`
    let parent = |p: &str| -> String {
        match p.rfind('/') {
            Some(s) => p[..s].to_string(),
            None => String::new(),
        }
    };
    let from_dir = parent(&slashes(from_file));
    let mut best: Option<&String> = None;
    let mut best_score = -1;
    for candidate in candidates {
        let normalized = slashes(candidate);
        let nu = units(&normalized);
        // `normalized.slice(normalized.lastIndexOf('.'))`: -1 reads the last unit.
        let ext_start = match nu.iter().rposition(|&c| c == b'.' as u16) {
            Some(d) => d,
            None => nu.len().saturating_sub(1),
        };
        let ext = lower(&nu[ext_start..])?;
        let is = |s: &str| ext.iter().copied().eq(s.encode_utf16());
        let mut score = 0;
        if is(".cpy") {
            score += 4;
        } else if is(".cbl") || is(".cob") || is(".cobol") {
            score += 2;
        }
        if parent(&normalized) == from_dir {
            score += 1;
        }
        if score > best_score {
            best_score = score;
            best = Some(candidate);
        }
    }
    Ok(best.cloned())
}

/// `isExternalImport(importPath, language, context, { aliasPrefixes, fromFile })`
/// with a context (`alias_prefixes`: false only for `{ aliasPrefixes: false }`).
pub fn is_external_import(run: &Run, import_path: &str, language: &str, alias_prefixes: bool, from_file: Option<&str>) -> X<bool> {
    let ctx = run.ctx;
    if import_path.starts_with('.') {
        return Ok(false);
    }
    if let Some(Some(ws)) = ctx.workspace_packages() {
        let ws = ws?;
        if mc::resolve_workspace_import(import_path, &ws, from_file).is_some_and(|s| !s.is_empty()) {
            return Ok(false);
        }
    }
    if is_esm(language) {
        if NODE_BUILTINS.contains(&import_path) {
            return Ok(true);
        }
        let aliases = if alias_prefixes { ctx.project_aliases() } else { None };
        if let Some(Some(aliases)) = aliases {
            let aliases = aliases?;
            for pat in &aliases.patterns {
                if !pat.prefix.is_empty() && import_path.starts_with(pat.prefix.as_str()) {
                    return Ok(false);
                }
            }
        }
        if !import_path.starts_with("@/") && !import_path.starts_with("~/") && !import_path.starts_with("src/") {
            return Ok(true);
        }
    }
    if language == "python" {
        let head = import_path.split('.').next().unwrap_or("");
        if PYTHON_EXTERNAL_STDLIB.contains(&head) {
            return Ok(true);
        }
    }
    if language == "go" {
        if import_path.starts_with('.') {
            return Ok(false);
        }
        if let Some(Some(_)) = ctx.get_go_package_dir(import_path, None) {
            return Ok(false);
        }
        if import_path.contains("/internal/") {
            return Ok(false);
        }
        return Ok(true);
    }
    if language == "c" || language == "cpp" {
        if C_CPP_STDLIB_HEADERS.contains(&import_path) {
            return Ok(true);
        }
        let without_ext = import_path.strip_suffix(".h").unwrap_or(import_path);
        if C_CPP_STDLIB_HEADERS.contains(&without_ext) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// `resolveRelativeImport(importPath, fromDir, language, context)`.
fn resolve_relative_import(run: &Run, import_path: &str, from_dir: &[u16], language: &str) -> X<Option<String>> {
    let ctx = run.ctx;
    let project_root = ctx.get_project_root();
    let exts = extensions(language);
    let env = run.env();
    let base_path = bare::resolve(&env, &[from_dir, &units(import_path)]).ok_or("path.resolve is not exact here")?;
    let relative = bare::relative(&env, &units(&project_root), &base_path).ok_or("path.relative is not exact here")?;
    let relative_path = slashes(&string_of(&relative)?);
    let mut main_tried = false;
    for ext in exts {
        if relative_path.is_empty() && !ext.starts_with('/') {
            continue;
        }
        if ext.starts_with('/') && !main_tried && FOLDER_MAIN_LANGUAGES.contains(&language) {
            main_tried = true;
            if let Some(main) = relative_directory_main(run, &relative_path, language)? {
                if !main.is_empty() {
                    return Ok(Some(main));
                }
            }
        }
        let candidate = if relative_path.is_empty() { ext[1..].to_string() } else { format!("{relative_path}{ext}") };
        if ctx.file_exists(&candidate) {
            return Ok(Some(candidate));
        }
    }
    // Crystal's second lookup: `require "./store"` is `store.cr`, else the
    // directory's own `store/store.cr`.
    if language == "crystal" && !relative_path.is_empty() {
        let base = relative_path.rsplit('/').next().unwrap_or(&relative_path);
        let candidate = format!("{relative_path}/{base}.cr");
        if ctx.file_exists(&candidate) {
            return Ok(Some(candidate));
        }
    }
    if ctx.file_exists(&relative_path) {
        return Ok(Some(relative_path));
    }
    find_source_for_emitted_specifier(run, &relative_path, language, None)
}

/// `packageJsonMain(text)`: `JSON.parse(text.replace(/^﻿/, ''))?.main`, a
/// non-blank string trimmed, else null. Units in, units out.
pub fn package_json_main(text: &[u16]) -> Option<Vec<u16>> {
    let text = if text.first() == Some(&0xFEFF) { &text[1..] } else { text };
    let value = crate::jsjson::parse(text).ok()?;
    let main = value.get("main")?;
    let crate::jsjson::Value::Str(s) = &main else { return None };
    let trimmed = crate::jstext::trim(s);
    if trimmed.is_empty() { None } else { Some(trimmed.to_vec()) }
}

/// `relativeDirectoryMain(dir, language, context)`.
fn relative_directory_main(run: &Run, dir: &str, language: &str) -> X<Option<String>> {
    let ctx = run.ctx;
    let manifest_path = if dir.is_empty() { "package.json".to_string() } else { format!("{dir}/package.json") };
    let Some(manifest) = ctx.read_file(&manifest_path) else { return Ok(None) };
    if manifest.is_empty() {
        return Ok(None);
    }
    if ctx.has(Member::NoteModuleConfigFile) {
        run.effects.borrow_mut().push(manifest_path.clone());
    }
    let Some(main) = package_json_main(&manifest) else { return Ok(None) };
    let entry = posix::normalize(&posix::join(&[&units(dir), &main]));
    if entry.starts_with(&[b'.' as u16, b'.' as u16]) || entry == [b'.' as u16] {
        return Ok(None);
    }
    indexed_target(run, &string_of(&entry)?, language)
}

/// `findSourceForEmittedSpecifier(relativePath, language, context, exists)`;
/// `indexed`: `exists` is `indexedTarget`'s, else `fileExists`.
fn find_source_for_emitted_specifier(run: &Run, relative_path: &str, language: &str, indexed: Option<&dyn Fn(&str) -> bool>) -> X<Option<String>> {
    if !EMITTED_SPECIFIER_LANGUAGES.contains(&language) {
        return Ok(None);
    }
    for (emitted, sources) in EMITTED_TO_SOURCE_EXTENSIONS {
        let Some(stem) = relative_path.strip_suffix(emitted) else { continue };
        for ext in sources {
            let candidate = format!("{stem}{ext}");
            let exists = match indexed {
                Some(f) => f(&candidate),
                None => run.ctx.file_exists(&candidate),
            };
            if exists {
                return Ok(Some(candidate));
            }
        }
        return Ok(None);
    }
    Ok(None)
}

/// `resolveAliasedImport(importPath, projectRoot, language, context, fromFile)`.
/// An answer of `''` is returned as such (the caller reads it as falsy).
fn resolve_aliased_import(run: &Run, import_path: &str, project_root: &str, language: &str, from_file: Option<&str>) -> X<Option<String>> {
    let ctx = run.ctx;
    let env = run.env();
    let try_with_ext = |base: &str| try_with_extensions(run, base, language);
    let truthy = |s: &Option<String>| s.as_ref().is_some_and(|s| !s.is_empty());

    // `fromFile ? context.getNearestAliases?.(fromFile) : null`
    let nearest: Option<Rc<AliasMap>> = match from_file {
        Some(f) if !f.is_empty() => match ctx.nearest_aliases(f) {
            Some(Some(m)) => Some(m?),
            _ => None,
        },
        _ => None,
    };
    let root_map: Option<Rc<AliasMap>> = match ctx.project_aliases() {
        Some(Some(m)) => Some(m?),
        _ => None,
    };
    let maps: Vec<Option<Rc<AliasMap>>> = match (&nearest, &root_map) {
        (Some(n), r) if r.as_ref().is_none_or(|r| r.id != n.id) => vec![nearest.clone(), root_map.clone()],
        _ => vec![root_map.clone()],
    };
    for alias_map in maps.iter().flatten() {
        for c in mc::apply_aliases(&env, import_path, alias_map, project_root)? {
            let hit = try_with_ext(&c)?;
            if truthy(&hit) {
                return Ok(hit);
            }
        }
    }

    let targets = match ctx.workspace_packages() {
        Some(Some(ws)) => {
            let ws = ws?;
            mc::workspace_import_targets(import_path, &ws, from_file)
        }
        _ => None,
    };
    if let Some(targets) = targets {
        let for_browser = if !targets.browser.is_empty() && from_file.is_some() && is_browser_code(run, from_file.unwrap())? {
            let t = WorkspaceImportTargets { declared: targets.browser.clone(), ..targets.clone() };
            declared_workspace_entry(run, &t, language)?
        } else {
            None
        };
        if truthy(&for_browser) {
            return Ok(for_browser);
        }
        let declared = declared_workspace_entry(run, &targets, language)?;
        if truthy(&declared) {
            return Ok(declared);
        }
        let direct = try_with_ext(&targets.directory)?;
        if let Some(d) = direct.as_ref().filter(|d| !d.is_empty()) {
            if ctx.is_indexed_file(d).unwrap_or(true) {
                return Ok(direct);
            }
        }
        let built = built_source_of(run, &targets.directory, &targets.package_dir, language)?;
        if truthy(&built) {
            return Ok(built);
        }
        if truthy(&direct) {
            return Ok(direct);
        }
    }

    for (alias, replacement) in FALLBACK_ALIASES {
        if let Some(rest) = import_path.strip_prefix(alias) {
            let hit = try_with_ext(&format!("{replacement}{rest}"))?;
            if truthy(&hit) {
                return Ok(hit);
            }
        }
    }
    try_with_ext(import_path)
}

/// `tryWithExtensions(basePath, language, context)`.
fn try_with_extensions(run: &Run, base_path: &str, language: &str) -> X<Option<String>> {
    let ctx = run.ctx;
    for ext in extensions(language) {
        let candidate = indexed_spelling(&format!("{base_path}{ext}"), language)?;
        if ctx.file_exists(&candidate) {
            return Ok(Some(candidate));
        }
    }
    let as_is = indexed_spelling(base_path, language)?;
    if ctx.file_exists(&as_is) {
        return Ok(Some(as_is));
    }
    find_source_for_emitted_specifier(run, &as_is, language, None)
}

/// `/\/\/|(?:^|\/)\.\.?(?:\/|$)/.test(p)`: `//`, or a `.` or `..` segment.
fn has_dot_or_empty_segment(p: &str) -> bool {
    if p.contains("//") {
        return true;
    }
    p.split('/').any(|seg| seg == "." || seg == "..")
}

/// `indexedSpelling(filePath, language)`.
fn indexed_spelling(file_path: &str, language: &str) -> X<String> {
    if is_esm(language) && has_dot_or_empty_segment(file_path) {
        return string_of(&posix::normalize(&units(file_path)));
    }
    Ok(file_path.to_string())
}

/// `declaredWorkspaceEntry(targets, language, context)`.
fn declared_workspace_entry(run: &Run, targets: &WorkspaceImportTargets, language: &str) -> X<Option<String>> {
    for target in &targets.declared {
        // `indexedTarget(…) ?? builtSourceOf(…)`, then `if (hit)`.
        let hit = match indexed_target(run, target, language)? {
            Some(h) => Some(h),
            None => built_source_of(run, target, &targets.package_dir, language)?,
        };
        if hit.as_ref().is_some_and(|h| !h.is_empty()) {
            return Ok(hit);
        }
    }
    Ok(None)
}

/// `BROWSER_GLOBAL_READ.test(text)`: `/(?<![\w$.])(?:document|window)\s*[.[]/`.
pub fn browser_global_read(t: &[u16]) -> bool {
    let word = |c: u16| crate::jstext::is_word(c) || c == b'$' as u16 || c == b'.' as u16;
    for (name, len) in [("document", 8usize), ("window", 6usize)] {
        let n: Vec<u16> = name.encode_utf16().collect();
        let mut i = 0;
        while i + len <= t.len() {
            if t[i..i + len] == n[..] && (i == 0 || !word(t[i - 1])) {
                let mut j = i + len;
                while j < t.len() && crate::jstext::is_space(t[j]) {
                    j += 1;
                }
                if j < t.len() && (t[j] == b'.' as u16 || t[j] == b'[' as u16) {
                    return true;
                }
            }
            i += 1;
        }
    }
    false
}

/// `isBrowserCode(file, context)`.
fn is_browser_code(run: &Run, file: &str) -> X<bool> {
    let Some(source) = run.ctx.read_file(file) else { return Ok(false) };
    if source.is_empty() {
        return Ok(false);
    }
    let stripped = strip::strip_comments_for_regex(&source, "typescript");
    Ok(browser_global_read(&strip::blank_string_contents(&stripped, None)))
}

/// `builtSourceOf(target, packageDir, language, context)`.
fn built_source_of(run: &Run, target: &str, package_dir: &str, language: &str) -> X<Option<String>> {
    for source in built_sources_of(target, package_dir) {
        let hit = indexed_target(run, &source, language)?;
        if hit.as_ref().is_some_and(|h| !h.is_empty()) {
            return Ok(hit);
        }
    }
    Ok(None)
}

/// `indexedTarget(target, language, context)`.
fn indexed_target(run: &Run, target: &str, language: &str) -> X<Option<String>> {
    let ctx = run.ctx;
    let indexed = |file: &str| -> bool { ctx.is_indexed_file(file).unwrap_or_else(|| ctx.file_exists(file)) };
    let as_is = indexed_spelling(target, language)?;
    if indexed(&as_is) {
        return Ok(Some(as_is));
    }
    for ext in extensions(language) {
        let candidate = indexed_spelling(&format!("{target}{ext}"), language)?;
        if indexed(&candidate) {
            return Ok(Some(candidate));
        }
    }
    find_source_for_emitted_specifier(run, &as_is, language, Some(&indexed))
}

const BUILD_ROOT: [&str; 9] = ["dist", "build", "lib", "out", "output", "es", "esm", "cjs", "umd"];
const BUILD_FORMAT: [&str; 13] = ["esm", "cjs", "es", "mjs", "module", "modules", "commonjs", "types", "typings", "umd", "node", "browser", "src"];

/// `^(?:a|b|…)\/` over literal alternatives: the first folder is one of them.
fn first_folder_in<'s>(s: &'s str, names: &[&str]) -> Option<&'s str> {
    let slash = s.find('/')?;
    names.contains(&&s[..slash]).then(|| &s[slash + 1..])
}

/// `rest.replace(EMITTED_EXTENSION, '')`: `/(?:\.d)?\.(?:[cm]?[jt]s|[jt]sx)$/`.
fn strip_emitted_extension(rest: &str) -> String {
    const EXTS: [&str; 8] = [".js", ".ts", ".cjs", ".mjs", ".cts", ".mts", ".jsx", ".tsx"];
    for e in EXTS {
        if let Some(stem) = rest.strip_suffix(e) {
            return stem.strip_suffix(".d").unwrap_or(stem).to_string();
        }
    }
    rest.to_string()
}

/// `builtSourcesOf(target, packageDir)`.
pub fn built_sources_of(target: &str, package_dir: &str) -> Vec<String> {
    let prefix = if package_dir.is_empty() { String::new() } else { format!("{package_dir}/") };
    let Some(in_package) = target.strip_prefix(prefix.as_str()) else { return Vec::new() };
    let Some(mirrored) = first_folder_in(in_package, &BUILD_ROOT) else { return Vec::new() };
    let mut rests = vec![mirrored];
    if let Some(rest) = first_folder_in(mirrored, &BUILD_FORMAT) {
        rests.push(rest);
    }
    let mut stems: Vec<String> = Vec::new();
    for rest in rests {
        let stem = strip_emitted_extension(rest);
        if stem.is_empty() || stem.starts_with("src/") || stems.contains(&stem) {
            continue;
        }
        stems.push(stem);
    }
    stems.into_iter().map(|stem| format!("{prefix}src/{stem}")).collect()
}

/// `resolveFromOwnConfig(importPath, fromFile, language, context)`.
fn resolve_from_own_config(run: &Run, import_path: &str, from_file: &str, language: &str) -> X<Option<String>> {
    let ctx = run.ctx;
    let Some(candidates) = own_config_candidates(run, import_path, from_file, language)? else { return Ok(None) };
    let indexed = |file: &str| ctx.is_indexed_file(file) != Some(false);
    if ctx.is_declared_package(import_path, from_file) != Some(false) {
        if !extensions(language).contains(&".d.ts") {
            return Ok(None);
        }
        for candidate in &candidates {
            let declarations = format!("{candidate}.d.ts");
            if ctx.file_exists(&declarations) && indexed(&declarations) {
                return Ok(Some(declarations));
            }
        }
        return Ok(None);
    }
    for candidate in &candidates {
        let hit = try_with_extensions(run, candidate, language)?;
        if let Some(h) = hit.as_ref().filter(|h| !h.is_empty()) {
            if indexed(h) {
                return Ok(hit);
            }
        }
    }
    Ok(None)
}

/// `/^[A-Za-z][\w+.-]*:/`: a URL scheme.
fn has_scheme(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() || !b[0].is_ascii_alphabetic() {
        return false;
    }
    for &c in &b[1..] {
        if c == b':' {
            return true;
        }
        if !(c.is_ascii_alphanumeric() || c == b'_' || c == b'+' || c == b'.' || c == b'-') {
            return false;
        }
    }
    false
}

/// `ownConfigCandidates(importPath, fromFile, language, context)`.
fn own_config_candidates(run: &Run, import_path: &str, from_file: &str, language: &str) -> X<Option<Vec<String>>> {
    let ctx = run.ctx;
    if !is_esm(language) || import_path.is_empty() || import_path.starts_with("//") || has_scheme(import_path) {
        return Ok(None);
    }
    // `context.getNearestAliases?.(fromFile) ?? context.getProjectAliases?.()`
    let config = match ctx.nearest_aliases(from_file) {
        Some(Some(m)) => Some(m?),
        _ => match ctx.project_aliases() {
            Some(Some(m)) => Some(m?),
            _ => None,
        },
    };
    let Some(config) = config else { return Ok(None) };
    let env = run.env();
    let root = ctx.get_project_root();
    let candidates = if import_path.starts_with('/') {
        mc::apply_aliases(&env, import_path, &config, &root)?
    } else {
        mc::alias_and_base_url_candidates(&env, import_path, &config, &root)?
    };
    Ok(if candidates.is_empty() { None } else { Some(candidates) })
}

/// `resolveCppIncludePath(importPath, language, context)`.
fn resolve_cpp_include_path(run: &Run, import_path: &str, language: &str) -> X<Option<String>> {
    let key = format!("{language}\0{import_path}");
    if let Some(found) = run.memos.cpp.borrow().get(&key) {
        return Ok(found.clone());
    }
    let found = search_cpp_include_dirs(run, import_path, language);
    run.memos.cpp.borrow_mut().insert(key, found.clone());
    Ok(found)
}

/// `searchCppIncludeDirs(importPath, language, context)`.
fn search_cpp_include_dirs(run: &Run, import_path: &str, language: &str) -> Option<String> {
    let ctx = run.ctx;
    let include_dirs = ctx.get_cpp_include_dirs();
    let dirs: &[String] = include_dirs.as_ref().map_or(&[], |d| &d[..]);
    for dir in dirs {
        let normalized_dir = slashes(dir);
        for ext in extensions(language) {
            let candidate = format!("{normalized_dir}/{import_path}{ext}");
            if ctx.file_exists(&candidate) {
                return Some(candidate);
            }
        }
        let candidate = format!("{normalized_dir}/{import_path}");
        if ctx.file_exists(&candidate) {
            return Some(candidate);
        }
    }
    None
}

/// Test support: every table of the port as JSON (the test holds each equal
/// to the TypeScript one).
pub fn debug_tables() -> String {
    let q = |s: &str| String::from_utf16_lossy(&crate::jsstring::json_stringify(&s.encode_utf16().collect::<Vec<u16>>()));
    let list = |l: &[&str]| format!("[{}]", l.iter().map(|s| q(s)).collect::<Vec<_>>().join(","));
    let ext = EXTENSION_LANGUAGES.iter().map(|l| format!("{}:{}", q(l), list(extensions(l)))).collect::<Vec<_>>().join(",");
    let emitted = EMITTED_TO_SOURCE_EXTENSIONS.iter().map(|(e, s)| format!("[{},{}]", q(e), list(s))).collect::<Vec<_>>().join(",");
    let fallback = FALLBACK_ALIASES.iter().map(|(a, r)| format!("[{},{}]", q(a), q(r))).collect::<Vec<_>>().join(",");
    format!(
        "{{\"EXTENSION_RESOLUTION\":{{{ext}}},\"ESM_IMPORT_LANGUAGES\":{},\"FOLDER_MAIN_LANGUAGES\":{},\"EMITTED_SPECIFIER_LANGUAGES\":{},\"EMITTED_TO_SOURCE_EXTENSIONS\":[{emitted}],\"C_CPP_STDLIB_HEADERS\":{},\"NODE_BUILTINS\":{},\"PYTHON_EXTERNAL_STDLIB\":{},\"FALLBACK_ALIASES\":[{fallback}],\"PYTHON_STDLIB_MODULES\":{},\"PYTHON_NON_PROJECT_DIRS\":{},\"PYTHON_MODULE_LEVEL_KINDS\":{},\"KNOWN_LANGUAGES\":{},\"BUILD_ROOT\":{},\"BUILD_FORMAT\":{}}}",
        list(&ESM_IMPORT_LANGUAGES),
        list(&FOLDER_MAIN_LANGUAGES),
        list(&EMITTED_SPECIFIER_LANGUAGES),
        list(C_CPP_STDLIB_HEADERS),
        list(&NODE_BUILTINS),
        list(&PYTHON_EXTERNAL_STDLIB),
        list(python_modules::PYTHON_STDLIB_MODULES),
        list(&python_modules::PYTHON_NON_PROJECT_DIRS),
        list(&python_modules::PYTHON_MODULE_LEVEL_KINDS),
        list(&super::KNOWN_LANGUAGES),
        list(&BUILD_ROOT),
        list(&BUILD_FORMAT),
    )
}

/// `x.length` of a Rust string, for the callers that compare it.
pub fn length(s: &str) -> usize {
    len16(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hand_patterns() {
        assert!(has_dot_or_empty_segment("a//b"));
        assert!(has_dot_or_empty_segment("./a"));
        assert!(has_dot_or_empty_segment("a/.."));
        assert!(!has_dot_or_empty_segment("a/.b"));
        assert!(!has_dot_or_empty_segment("a..b/c"));
        assert!(has_scheme("node:fs"));
        assert!(has_scheme("a+b.c-d_e:x"));
        assert!(!has_scheme("1a:x"));
        assert!(!has_scheme("a/b:c"));
        assert_eq!(strip_emitted_extension("a.d.ts"), "a");
        assert_eq!(strip_emitted_extension("a.d.jsx"), "a");
        assert_eq!(strip_emitted_extension("a.d"), "a.d");
        assert_eq!(strip_emitted_extension("a.css"), "a.css");
        assert_eq!(built_sources_of("pkg/dist/esm/index.mjs", "pkg"), vec!["pkg/src/esm/index".to_string(), "pkg/src/index".to_string()]);
        assert_eq!(built_sources_of("dist/src/x.js", ""), vec!["src/x".to_string()]);
        assert!(browser_global_read(&units("if (window.x)")));
        assert!(browser_global_read(&units("document \n[0]")));
        assert!(!browser_global_read(&units("a.document.x")));
        assert!(!browser_global_read(&units("$window.x")));
    }
    #[test]
    fn package_json_main_reads_as_json_parse() {
        assert_eq!(package_json_main(&units("\u{feff}{\"main\": \" a.js \"}")), Some(units("a.js")));
        assert_eq!(package_json_main(&units("{\"main\": \"a\", \"main\": \"b\"}")), Some(units("b")));
        assert_eq!(package_json_main(&units("{\"main\": \"a\",}")), None);
        assert_eq!(package_json_main(&units("{\"main\": \"  \"}")), None);
        assert_eq!(package_json_main(&units("\"x\"")), None);
    }
}
