//! The seam: `ResolutionContext` (src/resolution/types.ts), the one interface
//! every resolution strategy reads the graph through, as a Rust trait.
//!
//! A ported function takes what its TypeScript reference takes: the
//! reference and a context. Its first backend is `JsContext` (`js_context.rs`),
//! every member answered by the resolver's own context object through a
//! callback, so a Rust function sees exactly what the reference would have
//! seen (the same caches, the same row order, the same view). `DataContext`
//! (`data_context.rs`) answers from data, for tests. A native backend over
//! the database comes later, behind this same trait.
//!
//! Members are the reference's, in snake case, in `MEMBERS` order (the
//! contract the route checks). A member the reference marks optional (`?`)
//! returns `Option`: `None` when the context has no such member, which the
//! reference tests (`context.getFileLines?.(…)`) and a port must test the
//! same way. A member whose answer can be `null` returns an inner `Option`.
//! Node lists keep the reference's order (the SQL `ORDER BY` of the query
//! behind each, noted per member): a port's tie-breaks depend on it.

use super::json::Json;
use super::node::{Node, Nodes};
use super::outcome::{Ref, Resolved};
use std::rc::Rc;

/// The members of `ResolutionContext`, in the order the route numbers them
/// (`RESOLVE_MEMBERS` in kernel-route.ts; checked equal at load).
pub const MEMBERS: [&str; 42] = [
    "getNodesInFile",
    "fileHasExportedNode",
    "getExportedNodesInFile",
    "getNodesInFileNamed",
    "getNodesByName",
    "isAbsentName",
    "getNodesByQualifiedName",
    "getNodesByKind",
    "iterateNodesByKind",
    "fileExists",
    "readFile",
    "noteModuleConfigFile",
    "fileContains",
    "scanFile",
    "getFileLines",
    "getMethodMatches",
    "getProjectRoot",
    "getAllFiles",
    "getNodesByLowerName",
    "getNodeNamesOfKinds",
    "getNodeNamesOfLanguageKinds",
    "rememberNode",
    "getSupertypes",
    "getSupertypeNodes",
    "getSuperclassNodes",
    "getNodeById",
    "getImportMappings",
    "resolveImport",
    "isOutOfRepoImport",
    "resolveModuleFile",
    "isDeclaredPackage",
    "isIndexedFile",
    "getProjectAliases",
    "getNearestAliases",
    "getPhpWebRoot",
    "getGoPackageDir",
    "getWorkspacePackages",
    "getReExports",
    "listDirectories",
    "getCppIncludeDirs",
    "getCargoCrates",
    "getCppIncludeNodes",
];

/// A member by its index in [`MEMBERS`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum Member {
    GetNodesInFile = 0,
    FileHasExportedNode,
    GetExportedNodesInFile,
    GetNodesInFileNamed,
    GetNodesByName,
    IsAbsentName,
    GetNodesByQualifiedName,
    GetNodesByKind,
    IterateNodesByKind,
    FileExists,
    ReadFile,
    NoteModuleConfigFile,
    FileContains,
    ScanFile,
    GetFileLines,
    GetMethodMatches,
    GetProjectRoot,
    GetAllFiles,
    GetNodesByLowerName,
    GetNodeNamesOfKinds,
    GetNodeNamesOfLanguageKinds,
    RememberNode,
    GetSupertypes,
    GetSupertypeNodes,
    GetSuperclassNodes,
    GetNodeById,
    GetImportMappings,
    ResolveImport,
    IsOutOfRepoImport,
    ResolveModuleFile,
    IsDeclaredPackage,
    IsIndexedFile,
    GetProjectAliases,
    GetNearestAliases,
    GetPhpWebRoot,
    GetGoPackageDir,
    GetWorkspacePackages,
    GetReExports,
    ListDirectories,
    GetCppIncludeDirs,
    GetCargoCrates,
    GetCppIncludeNodes,
}

/// How long the kernel may keep a member's answer (`JsContext`'s cache).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Keep {
    /// The same within an epoch: the route moves the epoch wherever the
    /// resolver's own caches could start answering differently
    /// (`clearCaches`, `warmCaches`, `adoptProjectScans`).
    Epoch,
    /// Also not past a supertype generation: the member reads the
    /// `implements` / `extends` edges resolution stores between batches.
    Generation,
    /// Only a value found (`getNodeById`: `rememberNode` can add a node the
    /// index lacks, so an absence may end within an epoch).
    EpochHitsOnly,
    /// Never: an effect (`rememberNode`, `noteModuleConfigFile`), a stream,
    /// a member the reference asks the database or the disk again on every
    /// call, or one that reads through the import resolver's own memos.
    Never,
}

impl Member {
    pub fn from_index(i: u8) -> Option<Member> {
        if (i as usize) < MEMBERS.len() {
            // SAFETY: repr(u8), contiguous from 0, and `i` is in range.
            Some(unsafe { std::mem::transmute::<u8, Member>(i) })
        } else {
            None
        }
    }
    pub fn name(self) -> &'static str {
        MEMBERS[self as usize]
    }
    /// The cache rule of each member: the table of `docs/design/kernel-resolution.md`.
    pub fn keep(self) -> Keep {
        use Member::*;
        match self {
            GetSupertypes | GetSupertypeNodes | GetSuperclassNodes => Keep::Generation,
            GetNodeById => Keep::EpochHitsOnly,
            IterateNodesByKind | NoteModuleConfigFile | ScanFile | GetAllFiles | ListDirectories | GetNodeNamesOfKinds
            | GetNodeNamesOfLanguageKinds | RememberNode | ResolveImport | IsOutOfRepoImport | ResolveModuleFile
            | IsDeclaredPackage | GetCppIncludeNodes => Keep::Never,
            _ => Keep::Epoch,
        }
    }
}

/// A text as JavaScript holds it: UTF-16 code units (offsets and columns are
/// in units), with its newline index (`synth_utils::SourceText`, which derefs
/// to the units).
pub type Text = Rc<super::synth_utils::SourceText>;
/// Lines of a text, each as code units.
pub type Lines = Rc<Vec<Vec<u16>>>;
pub type Strings = Rc<Vec<String>>;

/// A value the kernel does not read yet, kept as the JSON text the route
/// wrote for it (`Map`s as `{"$map": [[key, value], …]}`); the package that
/// first reads it gives it a type.
#[derive(Clone, Debug, PartialEq)]
pub struct JsonText(pub Rc<str>);

impl JsonText {
    pub fn parse(&self) -> Result<Json, String> {
        super::json::parse(&self.0)
    }
}

/// `ImportMapping` (types.ts).
#[derive(Clone, Debug, PartialEq)]
pub struct ImportMapping {
    pub local_name: String,
    pub exported_name: String,
    pub source: String,
    pub is_default: bool,
    pub is_namespace: bool,
    pub resolved_path: Option<String>,
}

/// A file's import mappings as the context hands them out, with the indexes of
/// `import_lookup.rs` (`ImportList` derefs to `[ImportMapping]`).
pub type Mappings = Rc<super::import_lookup::ImportList>;

/// `ReExport` (types.ts).
#[derive(Clone, Debug, PartialEq)]
pub enum ReExport {
    Named { exported_name: String, original_name: String, source: String },
    Wildcard { source: String },
    Namespace { exported_name: String, source: String },
}

/// What `getCppIncludeNodes` returns of a node.
#[derive(Clone, Debug, PartialEq)]
pub struct CppIncludeNode {
    pub id: String,
    pub name: String,
    pub file_path: String,
    pub language: String,
    pub start_line: f64,
    pub start_column: f64,
}

/// `CppAliasedType` (cpp-type-aliases.ts).
#[derive(Clone, Debug, PartialEq)]
pub struct CppAliasedType {
    pub target: Vec<String>,
    pub rest: Vec<String>,
    pub scope: String,
    pub pointer: bool,
    pub class_template: bool,
}

/// `ResolutionContext`. The doc of each member is what the reference's
/// member returns (createContext, src/resolution/index.ts).
pub trait Context {
    /// Whether the context has `member` at all (`typeof context.m === 'function'`).
    fn has(&self, member: Member) -> bool;

    /// The nodes of a file, `ORDER BY start_line, id`, without TS/JS object data fields.
    fn get_nodes_in_file(&self, file_path: &str) -> Nodes;
    /// Whether any node of the file is exported.
    fn file_has_exported_node(&self, file_path: &str) -> Option<bool>;
    /// The exported nodes of a file, `ORDER BY start_line, id`.
    fn get_exported_nodes_in_file(&self, file_path: &str) -> Option<Nodes>;
    /// The nodes of a file with this exact name, in the file's order (a copy).
    fn get_nodes_in_file_named(&self, file_path: &str, name: &str) -> Option<Nodes>;
    /// The nodes with this exact name, `ORDER BY file_path, start_line, id`.
    fn get_nodes_by_name(&self, name: &str) -> Nodes;
    /// Whether no node has this name, answered from the warmed name set; false when not warmed.
    fn is_absent_name(&self, name: &str) -> Option<bool>;
    /// The nodes with this exact qualified name, `ORDER BY file_path, start_line, id`.
    fn get_nodes_by_qualified_name(&self, qualified_name: &str) -> Nodes;
    /// Every node of a kind, `ORDER BY file_path, start_line, id`.
    fn get_nodes_by_kind(&self, kind: &str) -> Nodes;
    /// The same nodes one at a time, never kept (`iterateNodesByKind`).
    fn iterate_nodes_by_kind<'s>(&'s self, kind: &str) -> Option<Box<dyn Iterator<Item = Rc<Node>> + 's>>;
    /// Whether a project-relative path is an indexed file, or exists on disk inside the root.
    fn file_exists(&self, file_path: &str) -> bool;
    /// A file's text (`readSourceText` + `withoutLongRuns`), null when it can't be read.
    fn read_file(&self, file_path: &str) -> Option<Text>;
    /// Records a file resolution read, for sync to watch. An effect.
    fn note_module_config_file(&self, file_path: &str) -> Option<()>;
    /// `readFile(f)?.includes(needle) ?? false` for an ASCII needle.
    fn file_contains(&self, file_path: &str, needle: &str) -> Option<bool>;
    /// A file's bytes as Latin-1 characters for a walk over every file; null when unreadable.
    fn scan_file(&self, file_path: &str) -> Option<Option<Text>>;
    /// `readFile(f)` split on `/\r?\n/`; null when the file can't be read.
    fn get_file_lines(&self, file_path: &str) -> Option<Option<Lines>>;
    /// The methods `typeName::methodName` of the language family, in `getNodesByName(methodName)` order.
    fn get_method_matches(&self, type_name: &str, method_name: &str, language: &str) -> Option<Nodes>;
    /// The project root (absolute).
    fn get_project_root(&self) -> String;
    /// Every indexed file path, `ORDER BY path`.
    fn get_all_files(&self) -> Strings;
    /// The nodes whose `lower(name)` is `lower(l)` (SQLite's ASCII fold), in rowid order (no ORDER BY).
    fn get_nodes_by_lower_name(&self, lower_name: &str) -> Nodes;
    /// The names of a language's nodes of these kinds (no ORDER BY).
    fn get_node_names_of_kinds(&self, language: &str, kinds: &[&str]) -> Option<Strings>;
    /// The same names, read through the language index.
    fn get_node_names_of_language_kinds(&self, language: &str, kinds: &[&str]) -> Option<Strings>;
    /// Hands the resolver a node found by other means (the very object, by its origin). An effect.
    fn remember_node(&self, node: &Node) -> Option<()>;
    /// The names of the direct supertypes of every same-named, same-language
    /// type (`getOutgoingEdges` order: `kind, target, line, col`), deduplicated, not the type itself.
    fn get_supertypes(&self, type_name: &str, language: &str) -> Option<Strings>;
    /// The nodes one type's own `implements` / `extends` edges reach, in edge order.
    fn get_supertype_nodes(&self, id: &str) -> Option<Nodes>;
    /// The nodes one class's own `extends` edges reach, in edge order.
    fn get_superclass_nodes(&self, id: &str) -> Option<Nodes>;
    /// A node by id (an object literal's listed member too), null when none.
    fn get_node_by_id(&self, id: &str) -> Option<Option<Rc<Node>>>;
    /// A file's import mappings (cached by file only: the first caller's language decides).
    fn get_import_mappings(&self, file_path: &str, language: &str) -> Mappings;
    /// The import resolver's answer for a reference (`original` is that reference), null when none.
    fn resolve_import(&self, r: &Ref) -> Option<Option<Resolved>>;
    /// Whether an import specifier names a module outside the repository.
    fn is_out_of_repo_import(&self, source: &str, from_file: &str, language: &str) -> Option<bool>;
    /// The project file a module specifier names, null when none.
    fn resolve_module_file(&self, source: &str, from_file: &str, language: &str) -> Option<Option<String>>;
    /// Whether `source`, imported from `fromFile`, is a declared package, a built-in or a virtual module.
    fn is_declared_package(&self, source: &str, from_file: &str) -> Option<bool>;
    /// Whether a project-relative path is one of the indexed files.
    fn is_indexed_file(&self, file_path: &str) -> Option<bool>;
    /// The project's tsconfig/jsconfig aliases (`AliasMap`), null when none.
    fn get_project_aliases(&self) -> Option<Option<JsonText>>;
    /// The aliases of the tsconfig/jsconfig nearest `fromFile` below the root, null when none.
    fn get_nearest_aliases(&self, from_file: &str) -> Option<Option<JsonText>>;
    /// The folder `$_SERVER['DOCUMENT_ROOT']` names for a PHP include in `fromFile`, null when unknown.
    fn get_php_web_root(&self, from_file: &str) -> Option<Option<String>>;
    /// The directory of the project's Go package an import path names, null when not the project's.
    fn get_go_package_dir(&self, import_path: &str, from_file: Option<&str>) -> Option<Option<String>>;
    /// The workspace's member packages (`WorkspacePackages`), null for a single package.
    fn get_workspace_packages(&self) -> Option<Option<JsonText>>;
    /// A file's re-exports (cached by file only).
    fn get_re_exports(&self, file_path: &str, language: &str) -> Option<Rc<Vec<ReExport>>>;
    /// The immediate subdirectories of a project-relative directory (disk order).
    fn list_directories(&self, relative_path: &str) -> Option<Strings>;
    /// C/C++ include directories (compile database, else a heuristic).
    fn get_cpp_include_dirs(&self) -> Option<Strings>;
    /// The Cargo workspace's crates: each spelling of a name and its directory, in the map's order.
    fn get_cargo_crates(&self) -> Option<Rc<Vec<(String, String)>>>;
    /// The import node of every C / C++ `#include` (no ORDER BY).
    fn get_cpp_include_nodes(&self) -> Option<Rc<Vec<CppIncludeNode>>>;

    // ---- Functions the ported code calls that are not ported yet ----
    // Each is answered by the TypeScript function itself, for the current
    // reference and through the same context view, until its package lands;
    // then the port calls the Rust function instead and this goes.

    /// `resolveCppAliasedType(rawType, ref, context)` (cpp-type-aliases.ts) for
    /// the current reference: `None` for `undefined` (not an alias), `Some(None)`
    /// for `null` (an alias that names no particular class).
    fn resolve_cpp_aliased_type(&self, raw_type: &str) -> Option<Option<CppAliasedType>>;

    /// A value a port derives from one file's text where the reference keeps
    /// it per context object (`WeakMap<ResolutionContext, Map<file, …>>`,
    /// dropped by the resolver's `clearCaches`), by the port's `kind`: kept as
    /// `readFile`'s own answer is (`JsContext`: the session, its text view, the
    /// epoch, the byte budget). `None` when nothing is kept. Not a member of
    /// `ResolutionContext`: no host call.
    fn file_memo(&self, _kind: &'static str, _file: &str) -> Option<Rc<dyn std::any::Any>> {
        None
    }
    /// Keep `value` (about `bytes` bytes) for `file_memo`; a context that keeps nothing drops it.
    fn keep_file_memo(&self, _kind: &'static str, _file: &str, _value: Rc<dyn std::any::Any>, _bytes: usize) {}

    // ---- resolveImportPath (RES-3; resolve/import_path.rs) ----

    /// `getProjectAliases()` parsed, with the identity of the object
    /// (`AliasMap::id`): `None` without the member, `Some(None)` for null,
    /// `Some(Some(Err))` where the value cannot be read (the call defers).
    fn project_aliases(&self) -> Option<Option<Result<Rc<super::module_config::AliasMap>, String>>> {
        self.get_project_aliases().map(|o| o.map(|j| j.parse().and_then(|v| super::module_config::AliasMap::from_json(0, &v)).map(Rc::new)))
    }
    /// `getNearestAliases(fromFile)` parsed, as [`Context::project_aliases`].
    fn nearest_aliases(&self, from_file: &str) -> Option<Option<Result<Rc<super::module_config::AliasMap>, String>>> {
        self.get_nearest_aliases(from_file).map(|o| o.map(|j| j.parse().and_then(|v| super::module_config::AliasMap::from_json(1, &v)).map(Rc::new)))
    }
    /// `getWorkspacePackages()` parsed, as [`Context::project_aliases`].
    fn workspace_packages(&self) -> Option<Option<Result<Rc<super::module_config::WorkspacePackages>, String>>> {
        self.get_workspace_packages().map(|o| o.map(|j| j.parse().and_then(|v| super::module_config::WorkspacePackages::from_json(0, &v)).map(Rc::new)))
    }
    /// `process.cwd()` as UTF-16 units, asked only by a `path` function that
    /// needs it; `None` where it is not answered (the call defers).
    fn process_cwd(&self) -> Option<Vec<u16>> {
        None
    }
    /// `process.env['=' + device]` (a drive's own working directory, read by
    /// `path.win32.resolve`): `Some(None)` for `undefined`; `None`: not answered.
    fn drive_cwd(&self, _device: &[u16]) -> Option<Option<Vec<u16>>> {
        None
    }
    /// Whether a bare `path.x` of the reference is `path.win32` here
    /// (`process.platform === 'win32'`): the platform the kernel runs on.
    fn path_platform_is_windows(&self) -> bool {
        cfg!(windows)
    }
    /// The import resolver's memos of this context object (`ImportMemos`),
    /// kept as long as the reference keeps its own (until
    /// `clearImportResolverMemos`); `None` for a context that keeps nothing.
    fn import_memos(&self) -> Option<Rc<super::import_path::ImportMemos>> {
        None
    }
    /// An effect the port would make on the context (`noteModuleConfigFile`):
    /// the route performs it when the route is on, and compares it with the
    /// reference's when checking. A context that carries no effects drops it.
    fn push_effect(&self, _member: Member, _arg: &str) {}
    /// Whether this context's `resolveModuleFile` member is `resolveImportPath`
    /// on the context itself (the resolver's own context), so that a ported
    /// caller may run the port in its place.
    fn module_file_is_self(&self) -> bool {
        false
    }

    // ---- resolveViaImport (RES-5; resolve/via_import.rs) ----

    /// A host helper of the name matcher (`Helper`, numbered after the first
    /// three of [`HELPERS`]): the TypeScript function itself, for the run's
    /// reference and through the same context view. `arg` is the JSON the
    /// helper's wrapper in kernel-route.ts reads (a node as
    /// `{"$node":[handle,index],"id":…}`, the very object on the route's side).
    /// The answer: `None` where it is not answered (no host, a callback that
    /// threw: the run defers), `Some(None)` for `undefined`, else the JSON
    /// value (`null` as `Json::Null`).
    fn helper(&self, _h: Helper, _arg: &str) -> Option<Option<Json>> {
        None
    }
    /// Whether a host call of this run failed (the run will defer whatever it
    /// computes): a port stores nothing in a memo after it.
    fn failed(&self) -> bool {
        false
    }

    // ---- The seam gates (resolve/seam_gates.rs) ----

    /// The memos of type-parameters.ts, python-overloads.ts and
    /// swift-type-visibility.ts for this context object, kept as long as the
    /// reference keeps its own (until the module's clear function, or the
    /// resolver lets go of the view); `None` for a context that keeps none
    /// (each call then starts from empty memos).
    fn seam_memos(&self) -> Option<Rc<super::seam_gates::SeamMemos>> {
        None
    }

    // ---- pascal-scope.ts (resolve/pascal_scope.rs) ----

    /// The Pascal scope's memos of this context object (`PascalMemos`), kept
    /// as long as the reference keeps its own (until `clearPascalScopeMemos`,
    /// or the view goes); `None` for a context that keeps nothing.
    fn pascal_memos(&self) -> Option<Rc<super::pascal_scope::PascalMemos>> {
        None
    }
}

/// The host functions (unported dependencies, and the process values a port
/// reads) by name, in the order the kernel numbers them after the members
/// (`contractInfo().resolveHelpers`). `processCwd` and `driveCwd` answer
/// `process.cwd()` and `process.env['=' + device]` for Node's `path` (jspath.rs).
/// The rest are the name matcher's functions `resolveViaImport` calls (RES-5),
/// until the name-matching packages port them.
pub const HELPERS: [&str; 21] = [
    "resolveCppAliasedType",
    "processCwd",
    "driveCwd",
    "goRefQualifier",
    "isKotlinExtensionInScope",
    "localReceiverTypePatterns",
    "pythonFunctionImportKeys",
    "pythonFunctionModuleAlias",
    "pythonModuleImportKeys",
    "pythonReceiverBinding",
    "resolveMethodOnType",
    "resolveObjectLiteralBinding",
    "resolveObjectLiteralMember",
    "retargetSelfOverload",
    "rustPathTarget",
    "tsImportedTypeFile",
    // The rest of the import resolver (import_rest.rs): what it calls of the name matcher.
    "tsGlobalScope",
    "isRustNameFromStd",
    "jsReceiverTypeFile",
    "inferLocalReceiverType",
    // Java's branch of resolveViaImport (via_import_jvm.rs): a qualified construction's qualifier (#3722).
    "javaNewOfProjectType",
];
pub const HELPER_BASE: u32 = 64;

/// The name matcher's helpers (`HELPERS[3..]`), by their index in [`HELPERS`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u32)]
pub enum Helper {
    GoRefQualifier = 3,
    IsKotlinExtensionInScope,
    LocalReceiverTypePatterns,
    PythonFunctionImportKeys,
    PythonFunctionModuleAlias,
    PythonModuleImportKeys,
    PythonReceiverBinding,
    ResolveMethodOnType,
    ResolveObjectLiteralBinding,
    ResolveObjectLiteralMember,
    RetargetSelfOverload,
    RustPathTarget,
    TsImportedTypeFile,
    // The rest of the import resolver.
    TsGlobalScope,
    IsRustNameFromStd,
    JsReceiverTypeFile,
    InferLocalReceiverType,
    JavaNewOfProjectType,
}

impl Helper {
    pub fn name(self) -> &'static str {
        HELPERS[self as usize]
    }
    pub fn from_name(name: &str) -> Option<Helper> {
        use Helper::*;
        [
            GoRefQualifier,
            IsKotlinExtensionInScope,
            LocalReceiverTypePatterns,
            PythonFunctionImportKeys,
            PythonFunctionModuleAlias,
            PythonModuleImportKeys,
            PythonReceiverBinding,
            ResolveMethodOnType,
            ResolveObjectLiteralBinding,
            ResolveObjectLiteralMember,
            RetargetSelfOverload,
            RustPathTarget,
            TsImportedTypeFile,
            TsGlobalScope,
            IsRustNameFromStd,
            JsReceiverTypeFile,
            InferLocalReceiverType,
            JavaNewOfProjectType,
        ]
        .into_iter()
        .find(|h| h.name() == name)
    }
}
