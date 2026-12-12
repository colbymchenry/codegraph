//! `resolveViaImport(ref, context)` (src/resolution/import-resolver.ts),
//! statement for statement: a reference resolved through the imports of the
//! file it is written in, in every language that imports. Each language's
//! branch is beside the reference's: the JS/TS module and barrel paths, C and
//! C++ includes, COBOL copybooks, PHP includes, Nix path imports, Go's
//! cross-package references, Rust paths, Lua `require`, and the generic
//! binding loop are here; what a module exports is `via_import_exports.rs`,
//! Python's branch `via_import_python.rs`, Java's and Kotlin's
//! `via_import_jvm.rs`, the repository's `declare module` blocks
//! `ambient_modules.rs`, Dart's directive URIs `dart_libraries.rs`.
//!
//! **Already in the kernel, called here**: `import_path::resolve_import_path_in`
//! (one `Run` for the whole call: its effects reach the context only if the
//! call answers), `import_lookup` (`importsReadBy`, `importsBoundTo`,
//! `importsFrom`, `pythonMemberImports`), `nodes_around::nodes_named`,
//! `synth_utils::make_line_at`, `strip` (`stripCommentsForRegex`,
//! `templateLiteralTextAt`), `module_config::workspace_import_targets`,
//! `jspath`, `jsjson`. The context's `getImportMappings` and `getReExports`
//! are asked as the reference asks them (their caches key by the file alone;
//! the context's member applies its own).
//!
//! **The name matcher** (not ported yet): `reExportSource`,
//! `normalizeInferredTypeName` and `isPythonFromImportModule` are ported
//! (name_matcher.rs); the other thirteen this closure calls are host helpers
//! (`Context::helper`, `Helper`): the reference's own function, run for the
//! run's reference through the same context view, its answer as JSON. None of
//! them writes to the reference object.
//!
//! **Memos** ([`ViaMemos`], one per context object as the reference keeps
//! one per object): `exportedSymbolMemos`, `fileExportIndexes`,
//! `luaFileBasenameIndexes`, `pythonStarExportMemos` (dropped in the reference
//! by `clearImportResolverMemos`), ambient-modules' `MEMO`
//! (`clearAmbientModuleMemos`) and dart-libraries' `memos`
//! (`clearDartLibraryMemos`). The resolver's `clearCaches` calls the three on
//! the same context in one block, and lets go of every view there; so they
//! live inside the import resolver's memos of the view
//! (`import_path::ImportMemos::via`), kept per session and view, dropped
//! with them (`dropKernelImportMemos`, `releaseKernelViews`), never by the
//! epoch. A run that defers drops the view's `ViaMemos` (a callback that
//! failed may have left answers computed from nothing in them) and its
//! `importPathMemos` entries (lib.rs, the journal).
//!
//! **Quirks kept** (each beside its statement): a JS/TS module reference
//! names its file before any other branch; a C/C++ include tries the sibling
//! path normalized as `path.posix` writes it; a PHP include anchored with
//! `./` or `../` takes no extension; Go's bare name looks at the qualifier
//! written before it; `ref.referenceName.replace(imp.localName + '.', '')`
//! replaces the first occurrence wherever it is; `isBareModuleSpecifier` is
//! true for any ESM specifier that does not start with `.` or `/` (a `@/`
//! alias too); a namespace export found but not read through a member is
//! skipped (`continue`) for anything but an `imports` reference.

use super::ambient_modules::{self, Want};
use super::context::{Context, Helper, ImportMapping, Mappings, Member, ReExport};
use super::import_lookup::{imports_bound_to, imports_from, imports_read_by};
use super::import_path::{resolve_import_path_in, Run, ESM_IMPORT_LANGUAGES};
use super::json::Json;
use super::node::Node;
use super::outcome::{Outcome, Ref, Resolved};
use super::via_import_exports::{self as exports, find_exported_symbol, is_js_family_file, MemberAnswers};
use crate::jspath::{bare, posix, PathEnv};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

/// `Err`: the call is not exact here (the route defers it to the reference).
pub type X<T> = Result<T, String>;

/// The memos of one context object (see the module comment).
#[derive(Default)]
pub struct ViaMemos {
    /// `exportedSymbolMemos`: the walk's key → the node, or none.
    pub exported: RefCell<HashMap<String, Option<Rc<Node>>>>,
    /// `fileExportIndexes`.
    pub indexes: RefCell<HashMap<String, Rc<exports::FileExportIndex>>>,
    /// `luaFileBasenameIndexes`: a basename → the files with it, in `getAllFiles` order.
    pub lua: RefCell<Option<Rc<HashMap<String, Vec<String>>>>>,
    /// `pythonStarExportMemos`: a module → the names `import *` binds (`None`: every public name).
    pub python_star: RefCell<HashMap<String, Option<Rc<HashSet<String>>>>>,
    /// ambient-modules.ts' `MEMO`.
    pub ambient: ambient_modules::Memo,
    /// dart-libraries.ts' `memos` (what `dartDirectiveFile` reads of it).
    pub dart: super::dart_libraries::Memo,
    /// `PROJECT_FOLDER_SUFFIXES` (the rest of the import resolver, `importBindingTail`): every trailing run
    /// of folder names of the project's files.
    pub folders: RefCell<Option<Rc<HashSet<String>>>>,
}

impl ViaMemos {
    /// Every entry of every memo (test support: what a view holds).
    pub fn entries(&self) -> usize {
        self.exported.borrow().len()
            + self.indexes.borrow().len()
            + self.lua.borrow().as_ref().map_or(0, |m| m.len())
            + self.python_star.borrow().len()
            + self.ambient.entries()
            + self.dart.entries()
            + self.folders.borrow().as_ref().map_or(0, |f| f.len())
    }
    pub fn clear(&self) {
        self.exported.borrow_mut().clear();
        self.indexes.borrow_mut().clear();
        *self.lua.borrow_mut() = None;
        self.python_star.borrow_mut().clear();
        *self.ambient.scanned.borrow_mut() = None;
        self.ambient.members.borrow_mut().clear();
        self.ambient.declarations.borrow_mut().clear();
        self.ambient.namespaces.borrow_mut().clear();
        self.ambient.manifests.borrow_mut().clear();
        self.ambient.other_blocks.borrow_mut().clear();
        *self.folders.borrow_mut() = None;
        self.dart.package_of_dir.borrow_mut().clear();
        *self.dart.packages.borrow_mut() = None;
        self.dart.path_dependencies.borrow_mut().clear();
    }
}

/// One call of the port: the context, the import-path run (its memos and
/// effects), this view's memos and the reference.
pub struct Cx<'a> {
    pub ctx: &'a dyn Context,
    pub run: &'a Run<'a>,
    pub via: &'a ViaMemos,
    pub r: &'a Ref,
}

impl Cx<'_> {
    /// `resolveImportPath(s, from, language, context)`: the port, in this run.
    pub fn rip(&self, s: &str, from: &str, language: &str) -> X<Option<String>> {
        resolve_import_path_in(self.run, s, from, language)
    }
    /// The same, read as the reference's truthiness reads it (`''` is none).
    pub fn rip_t(&self, s: &str, from: &str, language: &str) -> X<Option<String>> {
        Ok(truthy(self.rip(s, from, language)?))
    }
    pub fn env(&self) -> PathEnv<'_> {
        self.run.env()
    }
    /// A host helper's JSON answer (`None`: `undefined`); not answered: not exact.
    pub fn helper(&self, h: Helper, arg: &str) -> X<Option<Json>> {
        self.ctx.helper(h, arg).ok_or_else(|| format!("host helper {} was not answered", h.name()))
    }
}

/// A node as a helper's argument: the very object on the route's side.
pub fn node_arg(n: &Node) -> Json {
    Json::Obj(vec![
        ("$node".into(), Json::Arr(vec![Json::Num(n.origin.handle as f64), Json::Num(n.origin.index as f64)])),
        ("id".into(), Json::Str(n.id.clone())),
    ])
}

fn hit(id: &str, confidence: f64) -> Resolved {
    Resolved::new(id, confidence, "import")
}

fn units(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

fn st(u: &[u16]) -> X<String> {
    String::from_utf16(u).map_err(|_| "a path with a lone surrogate".to_string())
}

/// `resolveViaImport` as the route runs it: the answer, or a deferral.
pub fn resolve_via_import(r: &Ref, ctx: &dyn Context) -> Outcome {
    let Some(memos) = ctx.import_memos() else {
        return Outcome::Defer("a context that keeps no import memos".into());
    };
    let run = Run::new(ctx, memos.clone());
    let cx = Cx { ctx, run: &run, via: &memos.via, r };
    match via_import(&cx) {
        Ok(answer) => {
            run.flush_effects();
            match answer {
                Some(res) => Outcome::Resolved(res),
                None => Outcome::Stop,
            }
        }
        Err(why) => Outcome::Defer(why),
    }
}

/// `resolveViaImport(ref, context)`.
pub fn via_import(cx: &Cx) -> X<Option<Resolved>> {
    let r = cx.r;
    let ctx = cx.ctx;
    // A JS/TS module specifier names a FILE.
    if let Some(module_file) = js_module_file(cx)? {
        if let Some(file_node) = ctx.get_nodes_in_file(&module_file).iter().find(|n| n.kind == "file") {
            return Ok(Some(hit(&file_node.id, 0.9)));
        }
    }
    // A Dart `import` / `export` / `part` URI.
    if is_dart_import_ref(r) {
        let file = super::dart_libraries::dart_directive_file(&cx.via.dart, ctx, &r.file_path, &r.reference_name)?;
        let file_node = match truthy(file) {
            Some(f) if f != r.file_path => ctx.get_nodes_in_file(&f).iter().find(|n| n.kind == "file").cloned(),
            _ => None,
        };
        return Ok(file_node.map(|n| hit(&n.id, 0.9)));
    }
    // C/C++ #include.
    if (r.language == "c" || r.language == "cpp") && r.reference_kind == "imports" {
        let from_dir = match r.file_path.rfind('/') {
            Some(k) => &r.file_path[..k],
            None => "",
        };
        let written = if from_dir.is_empty() { r.reference_name.clone() } else { format!("{}/{}", from_dir, r.reference_name) };
        let sibling_path = st(&posix::normalize(&units(&written)))?;
        let sibling_base = sibling_path.rsplit('/').next().unwrap();
        if let Some(sibling) = ctx.get_nodes_by_name(sibling_base).iter().find(|n| n.kind == "file" && n.file_path == sibling_path) {
            return Ok(Some(hit(&sibling.id, 0.92)));
        }
        let Some(resolved_path) = truthy(cx.rip(&r.reference_name, &r.file_path, &r.language)?) else { return Ok(None) };
        let basename = resolved_path.rsplit('/').next().unwrap();
        let file_nodes: Vec<Rc<Node>> = ctx.get_nodes_by_name(basename).iter().filter(|n| n.kind == "file").cloned().collect();
        return Ok(file_nodes.iter().find(|n| n.file_path == resolved_path).map(|n| hit(&n.id, 0.9)));
    }
    // COBOL COPY / EXEC SQL INCLUDE.
    if is_cobol_copybook_ref(r) {
        let Some(resolved_path) = truthy(cx.rip(&r.reference_name, &r.file_path, &r.language)?) else { return Ok(None) };
        let basename = resolved_path.rsplit('/').next().unwrap();
        return Ok(ctx.get_nodes_by_name(basename).iter().find(|n| n.kind == "file" && n.file_path == resolved_path).map(|n| hit(&n.id, 0.9)));
    }
    // PHP include/require: a path-shaped include resolves to a file or to nothing.
    if is_php_include_path_ref(r) {
        if let Some(resolved_path) = truthy(resolve_php_include_path(cx, &r.reference_name, &r.file_path)?) {
            let basename = resolved_path.rsplit('/').next().unwrap();
            if let Some(n) = ctx.get_nodes_by_name(basename).iter().find(|n| n.kind == "file" && n.file_path == resolved_path) {
                return Ok(Some(hit(&n.id, 0.9)));
            }
        }
        return Ok(None);
    }
    // Nix static project-path imports.
    if is_nix_path_import_ref(r) {
        let Some(resolved_path) = truthy(cx.rip(&r.reference_name, &r.file_path, &r.language)?) else { return Ok(None) };
        let basename = resolved_path.rsplit('/').next().unwrap();
        return Ok(ctx.get_nodes_by_name(basename).iter().find(|n| n.kind == "file" && n.file_path == resolved_path).map(|n| hit(&n.id, 0.9)));
    }

    let mut imports: Mappings = ctx.get_import_mappings(&r.file_path, &r.language);
    if imports.is_empty() && ctx.read_file(&r.file_path).is_none_or(|t| t.is_empty()) {
        return Ok(None);
    }

    if r.language == "go" {
        if let Some(res) = resolve_go_cross_package_reference(cx, &imports)? {
            return Ok(Some(res));
        }
    }
    if r.language == "java" || r.language == "kotlin" {
        if let Some(res) = super::via_import_jvm::resolve_java_imported_reference(cx, &imports)? {
            return Ok(Some(res));
        }
    }
    if r.language == "python" {
        imports = super::via_import_python::python_imports_in_scope(cx, r, imports)?;
        if let Some(res) = super::via_import_python::resolve_python_module_member(cx, &imports)? {
            return Ok(Some(res));
        }
        if let Some(res) = super::via_import_python::resolve_python_absolute_module(cx)? {
            return Ok(Some(res));
        }
    }
    if r.language == "rust" && r.reference_name.contains("::") {
        // `rustPathTarget(ref, context)`: a host helper; its node crosses as its id.
        if let Some(Json::Str(id)) = cx.helper(Helper::RustPathTarget, "null")? {
            return Ok(Some(hit(&id, 0.9)));
        }
    }
    if (r.language == "lua" || r.language == "luau") && r.reference_kind == "imports" {
        if let Some(res) = resolve_lua_require(cx)? {
            return Ok(Some(res));
        }
    }
    if matches!(r.language.as_str(), "python" | "typescript" | "tsx" | "javascript" | "jsx" | "arkts") {
        if let Some(res) = resolve_module_import_to_file(cx, &imports)? {
            return Ok(Some(res));
        }
    }
    if r.language == "kotlin" && r.reference_kind != "imports" {
        if let Some(res) = super::via_import_jvm::resolve_jvm_alias(cx, &imports)? {
            return Ok(Some(res));
        }
    }

    let esm = ESM_IMPORT_LANGUAGES.contains(&r.language.as_str());
    let name = &r.reference_name;
    for imp in imports_read_by(&imports, name).iter() {
        let dotted = format!("{}.", imp.local_name);
        if !(imp.local_name == *name || name.starts_with(&dotted)) {
            continue;
        }
        // The path as the reference holds it (`''` and null kept apart: `findImportedExport` asks `file === null`).
        let resolved_path = cx.rip(&imp.source, &r.file_path, &r.language)?;
        if !(resolved_path.as_deref().is_some_and(|p| !p.is_empty()) || is_bare_module_specifier(&imp.source, &r.language)) {
            continue;
        }
        let exported_name = if imp.is_default { "default".to_string() } else { imp.exported_name.clone() };
        // `ref.referenceName.replace(imp.localName + '.', '')`: the first occurrence, wherever it is.
        let member_name = if imp.is_namespace { Some(name.replacen(&dotted, "", 1)) } else { None };
        let want = Want { is_default: imp.is_default, is_namespace: imp.is_namespace, exported_name: exported_name.clone(), member_name };

        let target_node = find_imported_export(cx, &imp.source, resolved_path.as_deref(), &want)?;
        let member_read = !imp.is_namespace && name.starts_with(&dotted);
        let after_local = &name[dotted.len().min(name.len())..];

        let namespace = if target_node.is_none() && !imp.is_namespace && !imp.is_default && esm {
            match resolved_path.as_deref().filter(|p| !p.is_empty()) {
                Some(p) => truthy(namespace_export_module(cx, p, &exported_name, &r.language, 0, &mut HashSet::new())?),
                None => None,
            }
        } else {
            None
        };
        if let Some(namespace) = namespace {
            if member_read {
                let member = after_local;
                let found = find_exported_symbol(
                    cx,
                    &namespace,
                    &Want { is_default: false, is_namespace: true, exported_name: member.split('.').next().unwrap().to_string(), member_name: Some(member.to_string()) },
                    &r.language,
                    &mut HashSet::new(),
                    0,
                    MemberAnswers::After,
                )?;
                if let Some(f) = found {
                    return Ok(Some(hit(&f.id, 0.9)));
                }
            } else if r.reference_kind == "imports" {
                if let Some(f) = ctx.get_nodes_in_file(&namespace).iter().find(|n| n.kind == "file") {
                    return Ok(Some(hit(&f.id, 0.9)));
                }
            }
            continue;
        }

        let through_default = member_read && imp.is_default && esm;
        let exported = if through_default {
            find_imported_export(
                cx,
                &imp.source,
                resolved_path.as_deref(),
                &Want { is_default: false, is_namespace: true, exported_name: want.exported_name.clone(), member_name: Some(after_local.to_string()) },
            )?
        } else {
            None
        };
        let guessed = through_default
            && !match &target_node {
                Some(t) => exports::is_stated_default_export(cx, t)?,
                None => false,
            };
        if guessed {
            if let Some(e) = &exported {
                return Ok(Some(hit(&e.id, 0.9)));
            }
        }

        let Some(target_node) = target_node else { continue };
        if member_read {
            if let Some(member_node) = resolve_static_member(cx, &target_node, r, &imp.local_name)? {
                return Ok(Some(hit(&member_node.id, 0.9)));
            }
            if target_node.kind == "constant" || target_node.kind == "variable" {
                let member = after_local.split('.').next().unwrap();
                if !member.is_empty() {
                    // resolveObjectLiteralMember(targetNode, member, ref, context, 0.9, 'import'): a host helper.
                    let arg = Json::Arr(vec![node_arg(&target_node), Json::Str(member.into()), Json::Num(0.9), Json::Str("import".into())]).to_text();
                    if let Some(res) = resolved_answer(cx.helper(Helper::ResolveObjectLiteralMember, &arg)?)? {
                        return Ok(Some(res));
                    }
                    if let Some(res) = resolve_object_literal_alias(cx, &target_node, member)? {
                        return Ok(Some(res));
                    }
                }
            }
            if let Some(res) = resolve_imported_instance_member(cx, &target_node, &imp.local_name)? {
                return Ok(Some(res));
            }
            if let Some(e) = &exported {
                return Ok(Some(hit(&e.id, 0.9)));
            }
            if r.language == "python" {
                return Ok(None);
            }
            if guessed {
                continue;
            }
            let member = after_local;
            if target_node.kind == "function" && !imp.is_default && esm && !matches!(member, "call" | "apply" | "bind") {
                let merged = if has_namespace(cx, &target_node.file_path, &units(&target_node.name)) {
                    let path: Vec<&str> = member.split('.').collect();
                    type_member_in(cx, &target_node.file_path, &[units(&target_node.name)], &path)?
                } else {
                    None
                };
                if let Some(m) = merged {
                    return Ok(Some(hit(&m.id, 0.9)));
                }
                continue;
            }
        }
        return Ok(Some(hit(&target_node.id, 0.9)));
    }

    // A barrel's own `export { A, B as C } from './x'`.
    if r.reference_kind == "imports" && esm {
        let source = super::name_matcher::re_export_source(ctx, &r.reference_name, r);
        let resolved_path = match &source {
            None => None,
            Some(s) => cx.rip(s, &r.file_path, &r.language)?,
        };
        if let Some(p) = resolved_path {
            let target = find_exported_symbol(
                cx,
                &p,
                &Want { is_default: false, is_namespace: false, exported_name: r.reference_name.clone(), member_name: None },
                &r.language,
                &mut HashSet::new(),
                0,
                MemberAnswers::After,
            )?;
            if let Some(t) = target {
                return Ok(Some(hit(&t.id, 0.9)));
            }
        }
    }
    Ok(None)
}

/// A string as JavaScript's truthiness reads it: `''` is no answer.
pub fn truthy(o: Option<String>) -> Option<String> {
    o.filter(|s| !s.is_empty())
}

/// A helper's `ResolvedRef | null` (written without `original`, which is the run's reference).
pub fn resolved_answer(v: Option<Json>) -> X<Option<Resolved>> {
    match v {
        None | Some(Json::Null) => Ok(None),
        Some(j) => super::js_context::resolved_from_json(&j).map(Some),
    }
}

// ---------------------------------------------------------------------------
// The predicates

/// `isNixPathImportRef(ref)`.
pub fn is_nix_path_import_ref(r: &Ref) -> bool {
    r.language == "nix"
        && r.reference_kind == "imports"
        && (r.reference_name.starts_with("./") || r.reference_name.starts_with("../"))
        // /[\s{}()[\];"'<>$]/
        && !r.reference_name.encode_utf16().any(|c| crate::jstext::is_space(c) || (c < 0x80 && b"{}()[];\"'<>$".contains(&(c as u8))))
}

/// `isPhpIncludePathRef(ref)`.
pub fn is_php_include_path_ref(r: &Ref) -> bool {
    r.language == "php" && r.reference_kind == "imports" && (r.reference_name.contains('/') || r.reference_name.contains('.'))
}

/// `isCobolCopybookRef(ref)`.
pub fn is_cobol_copybook_ref(r: &Ref) -> bool {
    r.language == "cobol" && r.reference_kind == "imports"
}

/// `isDartImportRef(ref)`.
pub fn is_dart_import_ref(r: &Ref) -> bool {
    r.language == "dart" && r.reference_kind == "imports"
}

/// `isJsPathSpecifier(name)`.
fn is_js_path_specifier(name: &str) -> bool {
    name.starts_with("./") || name.starts_with("../") || name == "." || name == ".." || (name.contains('/') && !name.encode_utf16().any(crate::jstext::is_space))
}

/// `isJsPathImportRef(ref)`.
pub fn is_js_path_import_ref(r: &Ref) -> bool {
    r.reference_kind == "imports" && ESM_IMPORT_LANGUAGES.contains(&r.language.as_str()) && is_js_path_specifier(&r.reference_name)
}

/// `isJsBareModuleRef(ref, context)`.
fn is_js_bare_module_ref(cx: &Cx) -> bool {
    let r = cx.r;
    if r.reference_kind != "imports" || !ESM_IMPORT_LANGUAGES.contains(&r.language.as_str()) || is_js_path_specifier(&r.reference_name) {
        return false;
    }
    let imports = cx.ctx.get_import_mappings(&r.file_path, &r.language);
    !imports_from(&imports, &r.reference_name).is_empty() && imports_bound_to(&imports, &r.reference_name).is_empty()
}

/// `jsModuleFile(ref, context)`.
fn js_module_file(cx: &Cx) -> X<Option<String>> {
    let r = cx.r;
    if !is_js_path_import_ref(r) && !is_js_bare_module_ref(cx) {
        return Ok(None);
    }
    if let Some(declaring) = declared_module_file(cx, &r.reference_name)? {
        return Ok(Some(declaring.file_path.clone()));
    }
    let file = cx.rip(&r.reference_name, &r.file_path, &r.language)?;
    Ok(truthy(file).filter(|f| *f != r.file_path))
}

/// `isBareModuleSpecifier(source, language)`.
fn is_bare_module_specifier(source: &str, language: &str) -> bool {
    ESM_IMPORT_LANGUAGES.contains(&language) && !source.starts_with('.') && !source.starts_with('/')
}

/// `isRepositoryModule(specifier, file, ref, context)`.
fn is_repository_module(cx: &Cx, specifier: &str, file: Option<&str>) -> X<bool> {
    let Some(file) = file else { return Ok(false) };
    if ambient_modules::is_declaration_file(file) {
        return Ok(false);
    }
    match cx.ctx.workspace_packages() {
        None | Some(None) => Ok(false),
        Some(Some(Err(why))) => Err(why),
        Some(Some(Ok(ws))) => Ok(super::module_config::workspace_import_targets(specifier, &ws, Some(&cx.r.file_path)).is_some()),
    }
}

/// `findImportedExport(source, file, want, ref, context)`.
pub fn find_imported_export(cx: &Cx, source: &str, file: Option<&str>, want: &Want) -> X<Option<Rc<Node>>> {
    let r = cx.r;
    let in_file = |cx: &Cx| -> X<Option<Rc<Node>>> {
        match file.filter(|f| !f.is_empty()) {
            Some(f) => find_exported_symbol(cx, f, want, &r.language, &mut HashSet::new(), 0, MemberAnswers::After),
            None => Ok(None),
        }
    };
    let declared = if is_bare_module_specifier(source, &r.language) {
        let env = cx.env();
        ambient_modules::find_ambient_module_export(&cx.via.ambient, cx.ctx, &env, source, want, r)?
    } else {
        None
    };
    let Some(declared) = declared else { return in_file(cx) };
    let repo = if is_repository_module(cx, source, file)? { in_file(cx)? } else { None };
    Ok(Some(repo.unwrap_or(declared)))
}

/// `declaredModuleFile(specifier, ref, context)`.
fn declared_module_file(cx: &Cx, specifier: &str) -> X<Option<Rc<Node>>> {
    let r = cx.r;
    if !is_bare_module_specifier(specifier, &r.language) {
        return Ok(None);
    }
    let env = cx.env();
    let Some(declaring) = ambient_modules::find_ambient_module_file(&cx.via.ambient, cx.ctx, &env, specifier, &r.file_path)? else {
        return Ok(None);
    };
    let resolved = cx.rip(specifier, &r.file_path, &r.language)?;
    Ok(if is_repository_module(cx, specifier, resolved.as_deref())? { None } else { Some(declaring) })
}

// ---------------------------------------------------------------------------
// Namespaces and type members (TS)

/// `hasNamespace(file, path, context)`.
pub fn has_namespace(cx: &Cx, file: &str, path: &[u16]) -> bool {
    ambient_modules::namespace_blocks(&cx.via.ambient, cx.ctx, file).iter().any(|b| {
        b.path == path || (b.path.len() > path.len() && b.path.starts_with(path) && b.path[path.len()] == b'.' as u16)
    })
}

pub(crate) fn join_dots(parts: &[Vec<u16>]) -> Vec<u16> {
    let mut out = Vec::new();
    for (i, p) in parts.iter().enumerate() {
        if i > 0 {
            out.push(b'.' as u16);
        }
        out.extend_from_slice(p);
    }
    out
}

pub(crate) const STATIC_MEMBER_CONTAINERS: [&str; 7] = ["class", "struct", "union", "interface", "enum", "trait", "protocol"];
pub(crate) const MEMBER_DECLARATION_KINDS: [&str; 9] = ["class", "interface", "type_alias", "enum", "struct", "function", "component", "constant", "variable"];
const TYPE_DECLARATION_KINDS: [&str; 6] = ["class", "interface", "type_alias", "enum", "enum_member", "struct"];

/// `typesFirst`: a stable sort, types before values.
pub(crate) fn types_first(v: &mut [Rc<Node>]) {
    v.sort_by_key(|n| !TYPE_DECLARATION_KINDS.contains(&n.kind) as u8);
}

/// `innermostBlock(node, blocks)`.
pub(crate) fn innermost_block<'b>(n: &Node, blocks: &'b [ambient_modules::NamespaceBlock]) -> Option<&'b ambient_modules::NamespaceBlock> {
    let mut inner: Option<&ambient_modules::NamespaceBlock> = None;
    for b in blocks {
        if !ambient_modules::node_in_namespace(n, b) {
            continue;
        }
        if inner.is_none_or(|i| b.start_line > i.start_line || (b.start_line == i.start_line && b.start_column > i.start_column)) {
            inner = Some(b);
        }
    }
    inner
}

/// `declarationsIn(file, scope, name, context)`.
pub(crate) fn declarations_in(cx: &Cx, file: &str, scope: &[Vec<u16>], name: &str) -> Vec<Rc<Node>> {
    let blocks = ambient_modules::namespace_blocks(&cx.via.ambient, cx.ctx, file);
    let want = join_dots(scope);
    let mut out: Vec<Rc<Node>> = exports::nodes_in_file_named(cx, file, name)
        .into_iter()
        .filter(|n| n.qualified_name == name && MEMBER_DECLARATION_KINDS.contains(&n.kind) && innermost_block(n, &blocks).map_or(&[][..], |b| &b.path[..]) == &want[..])
        .collect();
    types_first(&mut out);
    out
}

/// `containerMember(container, path, context)`.
pub(crate) fn container_member(cx: &Cx, container: &Node, path: &[&str]) -> Option<Rc<Node>> {
    if path.is_empty() {
        return None;
    }
    let mut v: Vec<Rc<Node>> = cx.ctx.get_nodes_by_qualified_name(&format!("{}::{}", container.qualified_name, path.join("::"))).iter().filter(|n| n.file_path == container.file_path).cloned().collect();
    types_first(&mut v);
    v.into_iter().next()
}

/// `typeMemberIn(file, scope, path, context)`.
pub(crate) fn type_member_in(cx: &Cx, file: &str, scope: &[Vec<u16>], path: &[&str]) -> X<Option<Rc<Node>>> {
    let Some((name, rest)) = path.split_first() else { return Ok(None) };
    let mut inner: Vec<Vec<u16>> = scope.to_vec();
    inner.push(units(name));
    if !rest.is_empty() && has_namespace(cx, file, &join_dots(&inner)) {
        return type_member_in(cx, file, &inner, rest);
    }
    let declared = declarations_in(cx, file, scope, name);
    if rest.is_empty() {
        return Ok(declared.into_iter().next());
    }
    Ok(match declared.iter().find(|n| STATIC_MEMBER_CONTAINERS.contains(&n.kind)) {
        Some(c) => container_member(cx, c, rest),
        None => None,
    })
}

/// `namespaceExportModule(file, name, language, context, depth, seen)`.
fn namespace_export_module(cx: &Cx, file: &str, name: &str, language: &str, depth: usize, seen: &mut HashSet<String>) -> X<Option<String>> {
    if crate::stack::exhausted() {
        return Err("the stack guard tripped".into());
    }
    if depth > exports::REEXPORT_MAX_DEPTH || seen.contains(file) {
        return Ok(None);
    }
    seen.insert(file.to_string());
    let idx = exports::get_file_export_index(cx, file);
    if exports::exported_by_name(cx, file, &idx, name)?.is_some() {
        return Ok(None);
    }
    let re_exports = cx.ctx.get_re_exports(file, language).unwrap_or_default();
    let namespaced = re_exports.iter().find_map(|r| match r {
        ReExport::Namespace { exported_name, source } if exported_name == name => Some(source.clone()),
        _ => None,
    });
    if let Some(source) = namespaced {
        return cx.rip(&source, file, language);
    }
    let source = cx.ctx.read_file(file);
    if let Some(source) = source.filter(|s| !s.is_empty() && crate::jsstring::includes(s, &units("export"), 0.0)) {
        for (exported, local) in exports::extract_local_export_aliases(&source)? {
            if exported != name {
                continue;
            }
            let mappings = cx.ctx.get_import_mappings(file, language);
            if let Some(imported) = mappings.iter().find(|m| m.is_namespace && m.local_name == local) {
                return cx.rip(&imported.source, file, language);
            }
        }
    }
    for rex in re_exports.iter() {
        let (src, next_name) = match rex {
            ReExport::Wildcard { source } => (source, name.to_string()),
            ReExport::Named { exported_name, original_name, source } if exported_name == name => (source, original_name.clone()),
            _ => continue,
        };
        let Some(next) = truthy(cx.rip(src, file, language)?) else { continue };
        if let Some(found) = truthy(namespace_export_module(cx, &next, &next_name, language, depth + 1, seen)?) {
            return Ok(Some(found));
        }
    }
    Ok(None)
}

// ---------------------------------------------------------------------------
// Members through an import (JS/TS, Python)

/// `resolveStaticMember(container, ref, localName, context)` (the reference's
/// reference name and language as given: the Python recursion passes a copy).
fn resolve_static_member(cx: &Cx, container: &Node, r: &Ref, local_name: &str) -> X<Option<Rc<Node>>> {
    if crate::stack::exhausted() {
        return Err("the stack guard tripped".into());
    }
    let constructor_fn = container.kind == "function" && is_js_family_file(&container.file_path);
    if !STATIC_MEMBER_CONTAINERS.contains(&container.kind) && !constructor_fn {
        return Ok(None);
    }
    let tail = r.reference_name.get(local_name.len() + 1..).unwrap_or("");
    let mut parts = tail.split('.');
    let member = parts.next().unwrap_or("");
    let rest: Vec<&str> = parts.collect();
    if member.is_empty() {
        return Ok(None);
    }
    let candidates: Vec<Rc<Node>> = cx
        .ctx
        .get_nodes_by_qualified_name(&format!("{}::{}", container.qualified_name, member))
        .iter()
        .filter(|n| n.file_path == container.file_path && (!constructor_fn || (n.kind == "method" && n.is_static == Some(true))))
        .cloned()
        .collect();
    if candidates.is_empty() {
        return Ok(None);
    }
    if r.language == "python" && !rest.is_empty() {
        let Some(next) = candidates.iter().find(|n| STATIC_MEMBER_CONTAINERS.contains(&n.kind)) else { return Ok(None) };
        let mut inner = r.clone();
        inner.reference_name = format!("{}.{}", member, rest.join("."));
        return resolve_static_member(cx, next, &inner, member);
    }
    if r.reference_kind == "calls" {
        if let Some(c) = candidates.iter().find(|n| n.kind == "method" || n.kind == "function") {
            return Ok(Some(c.clone()));
        }
    }
    Ok(candidates.into_iter().next())
}

/// `resolveObjectLiteralAlias(container, member, ref, context)`.
fn resolve_object_literal_alias(cx: &Cx, container: &Node, member: &str) -> X<Option<Resolved>> {
    if container.kind != "constant" && container.kind != "variable" {
        return Ok(None);
    }
    if !is_js_family_file(&container.file_path) {
        return Ok(None);
    }
    let arg = Json::Arr(vec![node_arg(container), Json::Str(member.into())]).to_text();
    Ok(resolved_answer(cx.helper(Helper::ResolveObjectLiteralBinding, &arg)?)?.map(|mut res| {
        res.confidence = 0.9;
        res.resolved_by = "import";
        res
    }))
}

/// `value.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')`.
fn escape_reg_exp(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if ".*+?^${}()|[]\\".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

thread_local! {
    /// Patterns `localReceiverTypePatterns` built, compiled once by their
    /// source and flags (a pure function of the text; at most a few thousand kept).
    static RECEIVER_PATTERNS: RefCell<HashMap<(String, String), Option<Rc<crate::jsre::JsRegex>>>> = RefCell::new(HashMap::new());
}

fn compiled(source: &str, flags: &str) -> Option<Rc<crate::jsre::JsRegex>> {
    RECEIVER_PATTERNS.with(|m| {
        let mut m = m.borrow_mut();
        if let Some(hit) = m.get(&(source.to_string(), flags.to_string())) {
            return hit.clone();
        }
        if m.len() >= 4096 {
            m.clear();
        }
        let re = crate::jsre::JsRegex::new(source, flags).ok().filter(|re| re.tier() == crate::jsre::Tier::Translated).map(Rc::new);
        m.insert((source.to_string(), flags.to_string()), re.clone());
        re
    })
}

/// `source` with every lookaround group (`(?=…)`, `(?!…)`, `(?<=…)`,
/// `(?<!…)`) taken out, or `None` where it cannot be read so. A lookaround
/// only narrows where a match may be (it consumes nothing), so the pattern
/// without them matches wherever the pattern does: where the narrowed-free
/// pattern finds no match, the pattern has none either. This lets a pattern
/// the translator refuses for its lookarounds be passed over exactly when it
/// cannot match, and deferred otherwise.
fn without_lookarounds(source: &str) -> Option<String> {
    let s: Vec<char> = source.chars().collect();
    // A backreference would count groups the lookarounds held: not read so.
    if s.windows(2).any(|w| w[0] == '\\' && (w[1].is_ascii_digit() && w[1] != '0' || w[1] == 'k')) {
        return None;
    }
    let mut out = String::with_capacity(source.len());
    let mut i = 0;
    let mut in_class = false;
    while i < s.len() {
        let c = s[i];
        if c == '\\' {
            out.push(c);
            out.push(*s.get(i + 1)?);
            i += 2;
            continue;
        }
        if in_class {
            if c == ']' {
                in_class = false;
            }
            out.push(c);
            i += 1;
            continue;
        }
        if c == '[' {
            in_class = true;
            out.push(c);
            i += 1;
            continue;
        }
        let look = c == '(' && s.get(i + 1) == Some(&'?') && (matches!(s.get(i + 2), Some('=') | Some('!')) || (s.get(i + 2) == Some(&'<') && matches!(s.get(i + 3), Some('=') | Some('!'))));
        if look {
            // Skip to the group's own `)`.
            let mut depth = 0usize;
            let mut cls = false;
            let mut j = i;
            loop {
                let d = *s.get(j)?;
                if d == '\\' {
                    j += 2;
                    continue;
                }
                if cls {
                    if d == ']' {
                        cls = false;
                    }
                } else if d == '[' {
                    cls = true;
                } else if d == '(' {
                    depth += 1;
                } else if d == ')' {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                j += 1;
            }
            // A quantifier right after a lookaround would quantify what precedes it once taken out.
            if matches!(s.get(j + 1), Some('*') | Some('+') | Some('?') | Some('{')) {
                return None;
            }
            i = j + 1;
            continue;
        }
        out.push(c);
        i += 1;
    }
    Some(out)
}

/// `resolveImportedInstanceMember(value, ref, localName, context)`.
fn resolve_imported_instance_member(cx: &Cx, value: &Node, local_name: &str) -> X<Option<Resolved>> {
    let r = cx.r;
    if r.reference_kind != "calls" {
        return Ok(None);
    }
    if value.kind != "constant" && value.kind != "variable" {
        return Ok(None);
    }
    let member = r.reference_name.get(local_name.len() + 1..).unwrap_or("");
    if member.is_empty() || member.contains('.') {
        return Ok(None);
    }
    let Some(source) = cx.ctx.read_file(&value.file_path) else { return Ok(None) };
    if source.is_empty() {
        return Ok(None);
    }
    // `lines.slice(Math.max(0, value.startLine - 1), value.endLine).join('\n')`
    let lines: Vec<&[u16]> = source.split(|&c| c == b'\n' as u16).collect();
    let from = (value.start_line as i64 - 1).max(0) as usize;
    let to = (value.end_line as usize).min(lines.len());
    let mut decl: Vec<u16> = Vec::new();
    if from < to {
        for (k, l) in lines[from..to].iter().enumerate() {
            if k > 0 {
                decl.push(b'\n' as u16);
            }
            decl.extend_from_slice(l);
        }
    }
    let receiver = escape_reg_exp(&value.name);
    let arg = Json::Arr(vec![Json::Str(value.language.clone()), Json::Str(receiver)]).to_text();
    let patterns = cx.helper(Helper::LocalReceiverTypePatterns, &arg)?.ok_or("localReceiverTypePatterns answered undefined")?;
    let patterns = patterns.as_arr().ok_or("localReceiverTypePatterns answered no list")?.to_vec();
    let text = crate::jsre::JsText::from_units(&decl);
    for p in patterns {
        let pair = p.as_arr().ok_or("a pattern that is no pair")?;
        let (Some(src), Some(flags)) = (pair.first().and_then(Json::as_str), pair.get(1).and_then(Json::as_str)) else {
            return Err("a pattern that is no pair".into());
        };
        // A pattern built from a project's name: matched only in the translated
        // tier. One the translator refuses for its lookarounds is passed over
        // where the pattern without them finds no match (it then has none),
        // and deferred otherwise.
        let Some(re) = compiled(src, flags) else {
            let stripped = without_lookarounds(src).and_then(|s| compiled(&s, flags)).ok_or("a receiver pattern with no translated tier")?;
            if stripped.falls_back_on(&text) {
                return Err("a receiver pattern the backup tier would read".into());
            }
            let mut li = 0;
            if stripped.exec(&text, &mut li).is_some() {
                return Err("a receiver pattern with no translated tier that may match".into());
            }
            continue;
        };
        if re.falls_back_on(&text) {
            return Err("a receiver pattern the backup tier would read".into());
        }
        // `declSlice.match(pattern)`: `exec` without `g`; group 1.
        let mut li = 0;
        let m = if flags.contains('g') {
            // `match` with `g` answers every match's text, of which `m[1]` is the second match's.
            let all = re.str_match(&text, &mut li);
            match all {
                Some(ms) if ms.len() > 1 => Some((ms[1].start(), ms[1].end())),
                _ => None,
            }
        } else {
            re.exec(&text, &mut li).and_then(|m| m.get(1))
        };
        let Some((a, b)) = m else { continue };
        let raw = &decl[a..b];
        if raw.is_empty() {
            continue;
        }
        let Some(type_name) = super::name_matcher::normalize_inferred_type_name(raw) else { continue };
        let raw_s = st(raw)?;
        let type_name = st(&type_name)?;
        let declaring: Option<String> = if ESM_IMPORT_LANGUAGES.contains(&value.language.as_str()) {
            let arg = Json::Arr(vec![Json::Str(raw_s), Json::Str(value.file_path.clone()), Json::Str(value.language.clone())]).to_text();
            match cx.helper(Helper::TsImportedTypeFile, &arg)? {
                Some(Json::Str(f)) => Some(f),
                None => Some(value.file_path.clone()),
                Some(_) => return Err("tsImportedTypeFile answered neither a string nor undefined".into()),
            }
        } else {
            None
        };
        let arg = Json::Arr(vec![
            Json::Str(type_name),
            Json::Str(member.into()),
            Json::Num(0.85),
            Json::Str("instance-method".into()),
            declaring.map_or(Json::Null, Json::Str),
        ])
        .to_text();
        if let Some(res) = resolved_answer(cx.helper(Helper::ResolveMethodOnType, &arg)?)? {
            return Ok(Some(res));
        }
    }
    Ok(None)
}

/// `resolveModuleImportToFile(ref, imports, context)`.
fn resolve_module_import_to_file(cx: &Cx, imports: &Mappings) -> X<Option<Resolved>> {
    let r = cx.r;
    if r.reference_kind != "imports" || r.reference_name.contains('.') {
        return Ok(None);
    }
    for imp in imports_bound_to(imports, &r.reference_name).iter() {
        let module_path = if imp.is_namespace || imp.is_default {
            imp.source.clone()
        } else if r.language == "python" {
            if super::via_import_python::python_package_binds(cx, imp, &r.file_path)? {
                continue;
            }
            let module_name = if imp.exported_name == "*" { &imp.local_name } else { &imp.exported_name };
            if imp.source.ends_with('.') {
                format!("{}{}", imp.source, module_name)
            } else {
                format!("{}.{}", imp.source, module_name)
            }
        } else {
            continue;
        };
        if let Some(declaring) = declared_module_file(cx, &module_path)? {
            return Ok(Some(hit(&declaring.id, 0.9)));
        }
        if let Some(p) = truthy(cx.rip(&module_path, &r.file_path, &r.language)?) {
            if p != r.file_path {
                if let Some(f) = cx.ctx.get_nodes_in_file(&p).iter().find(|n| n.kind == "file") {
                    return Ok(Some(hit(&f.id, 0.9)));
                }
            }
        }
    }
    Ok(None)
}

// ---------------------------------------------------------------------------
// Go, Lua, PHP

/// `resolveGoCrossPackageReference(ref, imports, context)`.
fn resolve_go_cross_package_reference(cx: &Cx, imports: &Mappings) -> X<Option<Resolved>> {
    let r = cx.r;
    let dot = r.reference_name.find('.');
    let go_ref_qualifier = || -> X<Option<ImportMapping>> {
        match cx.helper(Helper::GoRefQualifier, "null")? {
            None => Ok(None),
            Some(j) => Ok(Some(mapping_from_json(&j)?)),
        }
    };
    match dot {
        None | Some(0) => {
            let Some(imp) = go_ref_qualifier()? else { return Ok(None) };
            find_go_package_member(cx, &r.reference_name, &imp)
        }
        Some(d) => {
            let receiver = &r.reference_name[..d];
            let member_name = &r.reference_name[d + 1..];
            if member_name.is_empty() {
                return Ok(None);
            }
            if go_ref_qualifier()?.is_none() {
                return Ok(None);
            }
            for imp in imports.iter() {
                if imp.local_name != receiver {
                    continue;
                }
                if let Some(found) = find_go_package_member(cx, member_name, imp)? {
                    return Ok(Some(found));
                }
            }
            Ok(None)
        }
    }
}

/// An `ImportMapping` written as JSON by a helper.
pub fn mapping_from_json(j: &Json) -> X<ImportMapping> {
    let s = |k: &str| j.get(k).and_then(Json::as_str).map(str::to_string).ok_or_else(|| format!("an import mapping without {k}"));
    let b = |k: &str| j.get(k).and_then(Json::as_bool).ok_or_else(|| format!("an import mapping without {k}"));
    Ok(ImportMapping {
        local_name: s("localName")?,
        exported_name: s("exportedName")?,
        source: s("source")?,
        is_default: b("isDefault")?,
        is_namespace: b("isNamespace")?,
        resolved_path: j.get("resolvedPath").and_then(Json::as_str).map(str::to_string),
    })
}

/// `findGoPackageMember(memberName, imp, ref, context)`.
fn find_go_package_member(cx: &Cx, member_name: &str, imp: &ImportMapping) -> X<Option<Resolved>> {
    let Some(Some(pkg_dir)) = cx.ctx.get_go_package_dir(&imp.source, Some(&cx.r.file_path)) else { return Ok(None) };
    for node in cx.ctx.get_nodes_by_name(member_name).iter() {
        if node.language != "go" {
            continue;
        }
        if node.is_exported != Some(true) || node.kind == "method" {
            continue;
        }
        // path.posix.dirname(node.filePath.replace(/\\/g, '/'))
        if st(&posix::dirname(&units(&node.file_path.replace('\\', "/"))))? == pkg_dir {
            return Ok(Some(hit(&node.id, 0.9)));
        }
    }
    Ok(None)
}

/// `luaBasenameIndex(context)`.
fn lua_basename_index(cx: &Cx) -> Rc<HashMap<String, Vec<String>>> {
    if let Some(hit) = cx.via.lua.borrow().as_ref() {
        return hit.clone();
    }
    let mut index: HashMap<String, Vec<String>> = HashMap::new();
    for f in cx.ctx.get_all_files().iter() {
        let base = f.rsplit('/').next().unwrap_or("");
        index.entry(base.to_string()).or_default().push(f.clone());
    }
    let index = Rc::new(index);
    *cx.via.lua.borrow_mut() = Some(index.clone());
    index
}

/// `resolveLuaRequire(ref, context)`.
fn resolve_lua_require(cx: &Cx) -> X<Option<Resolved>> {
    let r = cx.r;
    let name = &r.reference_name;
    if name.is_empty() {
        return Ok(None);
    }
    let base = if name.contains('.') { name.replace('.', "/") } else { name.clone() };
    let suffixes = [format!("{base}.lua"), format!("{base}.luau"), format!("{base}/init.lua"), format!("{base}/init.luau")];
    let by_basename = lua_basename_index(cx);
    let from: Vec<u16> = units(&r.file_path);
    // `shared(a, b)`: the common prefix, in UTF-16 units.
    let shared = |a: &str| -> usize {
        let a: Vec<u16> = units(a);
        let mut i = 0;
        while i < a.len() && i < from.len() && a[i] == from[i] {
            i += 1;
        }
        i
    };
    for suffix in &suffixes {
        let key = suffix.rsplit('/').next().unwrap_or("");
        let candidates = by_basename.get(key).cloned().unwrap_or_default();
        let slashed = format!("/{suffix}");
        let mut matches: Vec<String> = candidates.into_iter().filter(|f| f == suffix || f.ends_with(&slashed)).collect();
        if matches.is_empty() {
            continue;
        }
        // `matches.sort((x, y) => shared(y) - shared(x))`: stable, the longest shared prefix first.
        matches.sort_by(|x, y| shared(y).cmp(&shared(x)));
        let best = &matches[0];
        if *best == r.file_path {
            continue;
        }
        if let Some(f) = cx.ctx.get_nodes_in_file(best).iter().find(|n| n.kind == "file") {
            return Ok(Some(hit(&f.id, 0.9)));
        }
    }
    Ok(None)
}

/// `PHP_DOCUMENT_ROOT` (src/extraction/languages/php.ts).
const PHP_DOCUMENT_ROOT: &str = "$_SERVER['DOCUMENT_ROOT']";

/// `resolvePhpIncludePath(includePath, fromFile, context)`.
fn resolve_php_include_path(cx: &Cx, include_path: &str, from_file: &str) -> X<Option<String>> {
    let ctx = cx.ctx;
    let project_root = ctx.get_project_root();
    if let Some(written) = include_path.strip_prefix(&format!("{PHP_DOCUMENT_ROOT}/")) {
        // `context.getPhpWebRoot ? … : loadWebRoot(projectRoot)`: the loader reads the disk, which the kernel never does.
        let web_root = match ctx.get_php_web_root(from_file) {
            None => return Err("a context without getPhpWebRoot (loadWebRoot reads the disk)".into()),
            Some(w) => w,
        };
        let Some(web_root) = web_root else { return Ok(None) };
        // underWebRoot(webRoot, written): path.posix.normalize(path.posix.join(root || '.', written))
        let root = if web_root.is_empty() { "." } else { web_root.as_str() };
        let target = st(&posix::normalize(&posix::join(&[&units(root), &units(written)])))?;
        if target == ".." || target.starts_with("../") {
            return Ok(None);
        }
        return Ok(if ctx.file_exists(&target) { Some(target) } else { None });
    }
    let env = cx.env();
    let joined = bare::join(&env, &[&units(&project_root), &units(from_file)]).ok_or("path.join is not exact here")?;
    let from_dir = bare::dirname(&env, &joined);
    let base_path = bare::resolve(&env, &[&from_dir, &units(include_path)]).ok_or("path.resolve is not exact here")?;
    let relative = bare::relative(&env, &units(&project_root), &base_path).ok_or("path.relative is not exact here")?;
    let relative_path = st(&relative)?.replace('\\', "/");
    if ctx.file_exists(&relative_path) {
        return Ok(Some(relative_path));
    }
    if include_path.starts_with("./") || include_path.starts_with("../") {
        return Ok(None);
    }
    for ext in super::import_path::extensions("php") {
        let with = format!("{relative_path}{ext}");
        if ctx.file_exists(&with) {
            return Ok(Some(with));
        }
    }
    Ok(None)
}

/// Members the port reads (test support: the trace's vocabulary).
pub const READS: [Member; 3] = [Member::GetImportMappings, Member::GetReExports, Member::ReadFile];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn predicates() {
        let r = |name: &str, kind: &str, lang: &str| Ref::new("f", name, kind, 1.0, 0.0, "a/b.x", lang);
        assert!(is_nix_path_import_ref(&r("./x.nix", "imports", "nix")));
        assert!(!is_nix_path_import_ref(&r("./x y.nix", "imports", "nix")));
        assert!(!is_nix_path_import_ref(&r("<nixpkgs>", "imports", "nix")));
        assert!(!is_nix_path_import_ref(&r("./${x}", "imports", "nix")));
        assert!(is_php_include_path_ref(&r("inc/db.php", "imports", "php")));
        assert!(!is_php_include_path_ref(&r("App\\Foo", "imports", "php")));
        assert!(is_js_path_import_ref(&r("@scope/pkg", "imports", "typescript")));
        assert!(is_js_path_import_ref(&r("..", "imports", "vue")));
        assert!(!is_js_path_import_ref(&r("react", "imports", "typescript")));
        assert!(!is_js_path_import_ref(&r("a b/c", "imports", "typescript")));
        assert!(is_bare_module_specifier("@/x", "tsx"));
        assert!(!is_bare_module_specifier("./x", "tsx"));
        assert!(!is_bare_module_specifier("x", "python"));
        assert_eq!(escape_reg_exp("a.b$c"), "a\\.b\\$c");
    }
}
