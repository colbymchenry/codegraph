//! `Context` answered from data, without JavaScript: what a Rust unit test,
//! and `debugResolveRunOnData`, run a ported function on.
//!
//! The data is the JSON the shared fixtures hold
//! (`__tests__/fixtures/kernel-resolve/cases.json`), read the same way by the
//! TypeScript suite into a `ResolutionContext` for the reference:
//!
//! ```text
//! { "nodes": [Node…]                      every node, in the order the lists keep
//!   "files": { path: text }               readFile (getFileLines splits it on /\r?\n/)
//!   "exists": [path…]                     fileExists, beside every path of `files`
//!   "superclasses": { id: [id…] }         getSuperclassNodes (getSupertypeNodes too)
//!   "aliased": { rawType: null | {…} }    resolveCppAliasedType's answers (absent: undefined)
//!   "lacks": [member…]                    members the context does not have
//!   "outOfRepo": [source…]                the import sources `isOutOfRepoImport` answers true for
//!   "answers": { "member\u0001arg…": v } } answers recorded from a real context, first
//! ```
//! A recorded answer is used before the model above (the fixtures record what
//! a resolver's own context answered the reference); members the data says
//! nothing of answer empty.
//!
//! What `resolveImportPath` reads (resolve/import_path.rs), each optional:
//!
//! ```text
//! { "projectRoot": "/p"                    getProjectRoot (else "/project")
//!   "allFiles": [path…]                    getAllFiles, in this order (else `files`' paths, sorted)
//!   "indexed": [path…]                     isIndexedFile (else `files`' paths)
//!   "aliasMaps": [AliasMap…]               the alias map objects; an index is an object's identity
//!   "projectAliases": index | null         getProjectAliases
//!   "nearestAliases": { fromFile: index }  getNearestAliases (null for a file not listed)
//!   "workspace": WorkspacePackages | null  getWorkspacePackages, Maps as {"$map": [[k, v], …]}
//!   "cppIncludeDirs": [dir…]               getCppIncludeDirs
//!   "goPackages": { importPath: dir }      getGoPackageDir
//!   "declaredPackages": [specifier…]       isDeclaredPackage
//!   "importMappings": { file: [mapping…] } getImportMappings
//!   "cwd": "/w", "drives": { "C:": "C:\x" }, "windows": false   what `path` reads
//!                                      (`windows` absent: the platform the kernel runs on)
//!   "moduleFileSelf": true }               resolveModuleFile is resolveImportPath on this context
//! ```
//! The context keeps the import resolver's memos as one context object does
//! (`import_memos`), and records the effects a port returns (`effects`).

use super::context::*;
use super::js_super_calls::split_lines;
use super::json::Json;
use super::node::{static_kind, Node, Nodes, Origin, Visibility};
use super::outcome::{Ref, Resolved};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

#[derive(Default)]
pub struct DataContext {
    pub nodes: Vec<Rc<Node>>,
    pub files: HashMap<String, String>,
    pub exists: HashSet<String>,
    pub superclasses: HashMap<String, Vec<String>>,
    pub aliased: HashMap<String, Option<CppAliasedType>>,
    pub lacks: HashSet<Member>,
    /// The import sources `isOutOfRepoImport` answers `true` for (`"outOfRepo"`; absent: none).
    pub out_of_repo: HashSet<String>,
    pub answers: HashMap<String, Json>,
    /// What ports keep per file (`Context::file_memo`), as one context object keeps it.
    pub memos: std::cell::RefCell<HashMap<(&'static str, String), Rc<dyn std::any::Any>>>,
    // What resolveImportPath reads (see the module comment).
    pub project_root: Option<String>,
    pub all_files: Option<Vec<String>>,
    pub indexed: Option<HashSet<String>>,
    pub alias_maps: Vec<Rc<super::module_config::AliasMap>>,
    pub project_alias: Option<usize>,
    pub nearest: HashMap<String, usize>,
    pub workspace: Option<Rc<super::module_config::WorkspacePackages>>,
    pub cpp_include_dirs: Vec<String>,
    pub go_packages: HashMap<String, String>,
    pub declared_packages: HashSet<String>,
    pub import_mappings: HashMap<String, Mappings>,
    pub cwd: Option<String>,
    pub drives: HashMap<String, String>,
    pub windows: bool,
    pub module_file_self: bool,
    // What resolveViaImport reads besides (see `from_json`).
    /// `getReExports`, by file (`"reExports": { file: [ReExport…] }`).
    pub re_exports: HashMap<String, Rc<Vec<ReExport>>>,
    /// The host helpers' answers, `"name\u0001arg\u0001run"` (a node in `arg` as its id; `run` the
    /// number of the reference they were asked for, `current_run`, since a helper reads the run's
    /// reference) → the answer's JSON (`{"$undefined": true}` for `undefined`): `"helpers": {…}`.
    /// A helper asked otherwise is not answered.
    pub helpers: HashMap<String, Json>,
    /// Each file's lines and text as answered (`getFileLines`, `readFile`), once per file, in the rest of the import resolver.
    pub lines_memo: std::cell::RefCell<HashMap<String, Option<Lines>>>,
    pub text_memo: std::cell::RefCell<HashMap<String, Option<Text>>>,
    pub nodes_memo: std::cell::RefCell<HashMap<String, Nodes>>,
    /// The number of the reference being run (`debugResolveViaImportOnData` sets it).
    pub current_run: std::cell::Cell<usize>,
    /// `getPhpWebRoot`'s answer for every file (`"phpWebRoot"`; absent: `null`).
    pub php_web_root: Option<String>,
    /// Indexes of `nodes` by file, name and qualified name (built on first use; the lists keep `nodes`' order).
    index: std::cell::OnceCell<NodeIndex>,
    /// The import resolver's memos of this context object.
    pub import_memo: std::cell::RefCell<Option<Rc<super::import_path::ImportMemos>>>,
    /// The seam gates' memos, as one context object keeps them.
    pub seam: Rc<super::seam_gates::SeamMemos>,
    /// The effects ports returned, in order.
    pub effects: std::cell::RefCell<Vec<(Member, String)>>,
    /// The Pascal scope's memos of this context object.
    pub pascal_memo: std::cell::RefCell<Option<Rc<super::pascal_scope::PascalMemos>>>,
    /// With `"trace": true`, every member the port asks, `name(args…)`, in order
    /// (the TypeScript harness records the reference's the same way).
    pub trace: std::cell::RefCell<Option<Vec<String>>>,
}

/// `nodes` by file, name and qualified name, each list in `nodes`' order.
#[derive(Default)]
struct NodeIndex {
    by_file: HashMap<String, Vec<Rc<Node>>>,
    by_name: HashMap<String, Vec<Rc<Node>>>,
    by_qualified: HashMap<String, Vec<Rc<Node>>>,
    // pascal-scope.ts: lowercased names and ids, so a generated project's growth is the port's, not this context's.
    by_lower: HashMap<String, Vec<Rc<Node>>>,
    by_id: HashMap<String, Rc<Node>>,
}

/// A helper's argument with every node (`{"$node":…,"id":…}`) written as its id.
pub fn canonical_helper_arg(arg: &str) -> String {
    fn walk(j: &Json) -> Json {
        match j {
            Json::Obj(pairs) if pairs.iter().any(|(k, _)| k == "$node") => pairs.iter().find(|(k, _)| k == "id").map(|(_, v)| v.clone()).unwrap_or(Json::Null),
            Json::Obj(pairs) => Json::Obj(pairs.iter().map(|(k, v)| (k.clone(), walk(v))).collect()),
            Json::Arr(items) => Json::Arr(items.iter().map(walk).collect()),
            other => other.clone(),
        }
    }
    match super::json::parse(arg) {
        Ok(j) => walk(&j).to_text(),
        Err(_) => arg.to_string(),
    }
}

impl DataContext {
    fn ix(&self) -> &NodeIndex {
        self.index.get_or_init(|| {
            let mut ix = NodeIndex::default();
            for n in &self.nodes {
                ix.by_file.entry(n.file_path.clone()).or_default().push(n.clone());
                ix.by_name.entry(n.name.clone()).or_default().push(n.clone());
                ix.by_qualified.entry(n.qualified_name.clone()).or_default().push(n.clone());
                ix.by_lower.entry(n.name.to_ascii_lowercase()).or_default().push(n.clone());
                ix.by_id.entry(n.id.clone()).or_insert_with(|| n.clone());
            }
            ix
        })
    }
    fn indexed_list(&self, list: Option<&Vec<Rc<Node>>>, keep: impl Fn(&Node) -> bool) -> Nodes {
        Rc::new(list.map(|l| l.iter().filter(|n| keep(n)).cloned().collect()).unwrap_or_else(|| super::node::NodeList::new(Vec::new())))
    }
    /// `getNodesInFile`'s list without a trace (a member's own reading).
    fn get_nodes_in_file_untraced(&self, file_path: &str) -> Nodes {
        if let Some(hit) = self.nodes_memo.borrow().get(file_path) {
            return hit.clone();
        }
        let list = self.indexed_list(self.ix().by_file.get(file_path), |_| true);
        self.nodes_memo.borrow_mut().insert(file_path.to_string(), list.clone());
        list
    }
    fn traced(&self, member: &str, args: &[&str]) {
        // A member the context lacks is never asked (`context.m?.(…)`).
        if MEMBERS.iter().position(|m| *m == member).and_then(|i| Member::from_index(i as u8)).is_some_and(|m| !self.has(m)) {
            return;
        }
        if let Some(t) = self.trace.borrow_mut().as_mut() {
            t.push(format!("{member}({})", args.join(",")));
        }
    }
}

fn opt_str(j: &Json, key: &str) -> Option<String> {
    j.get(key).and_then(Json::as_str).map(str::to_string)
}

/// A `Node` written as its JSON object.
pub fn node_from_json(j: &Json, index: u32) -> Result<Node, String> {
    let s = |k: &str| opt_str(j, k).ok_or_else(|| format!("a node without {k}"));
    let n = |k: &str| j.get(k).and_then(Json::as_f64).map(|v| v as u32);
    let b = |k: &str| j.get(k).and_then(Json::as_bool);
    Ok(Node {
        id: s("id")?,
        kind: static_kind(&s("kind")?).ok_or("an unknown kind")?,
        name: s("name")?,
        qualified_name: s("qualifiedName")?,
        file_path: s("filePath")?,
        language: s("language")?,
        start_line: n("startLine").unwrap_or(0),
        end_line: n("endLine").unwrap_or(0),
        start_column: n("startColumn").unwrap_or(0),
        end_column: n("endColumn").unwrap_or(0),
        docstring: opt_str(j, "docstring"),
        signature: opt_str(j, "signature"),
        visibility: match j.get("visibility") {
            None => Visibility::Absent,
            Some(Json::Null) => Visibility::Null,
            Some(v) => match v.as_str() {
                Some("public") => Visibility::Public,
                Some("private") => Visibility::Private,
                Some("protected") => Visibility::Protected,
                Some("internal") => Visibility::Internal,
                _ => return Err("an unknown visibility".into()),
            },
        },
        is_exported: b("isExported"),
        is_async: b("isAsync"),
        is_static: b("isStatic"),
        is_abstract: b("isAbstract"),
        decorators: j.get("decorators").and_then(Json::strings),
        type_parameters: j.get("typeParameters").and_then(Json::strings),
        return_type: opt_str(j, "returnType"),
        updated_at: j.get("updatedAt").and_then(Json::as_f64),
        extra_json: None,
        origin: Origin { handle: 0, index },
    })
}

/// A reference written as its JSON object.
pub fn ref_from_json(j: &Json) -> Result<Ref, String> {
    let s = |k: &str| opt_str(j, k).ok_or_else(|| format!("a reference without {k}"));
    let n = |k: &str| j.get(k).and_then(Json::as_f64).ok_or_else(|| format!("a reference without {k}"));
    Ok(Ref {
        from_node_id: s("fromNodeId")?,
        reference_name: s("referenceName")?,
        reference_kind: s("referenceKind")?,
        line: n("line")?,
        column: n("column")?,
        file_path: s("filePath")?,
        language: s("language")?,
        candidates: j.get("candidates").and_then(Json::strings),
        row_id: j.get("rowId").and_then(Json::as_f64),
        name_tail: opt_str(j, "nameTail"),
    })
}

impl DataContext {
    pub fn from_json(j: &Json) -> Result<DataContext, String> {
        let mut c = DataContext::default();
        if let Some(nodes) = j.get("nodes").and_then(Json::as_arr) {
            for (i, n) in nodes.iter().enumerate() {
                c.nodes.push(Rc::new(node_from_json(n, i as u32)?));
            }
        }
        if let Some(files) = j.get("files").and_then(Json::as_obj) {
            for (k, v) in files {
                c.files.insert(k.clone(), v.as_str().ok_or("a file that is not text")?.to_string());
            }
        }
        if let Some(list) = j.get("exists").and_then(Json::strings) {
            c.exists.extend(list);
        }
        if let Some(map) = j.get("superclasses").and_then(Json::as_obj) {
            for (k, v) in map {
                c.superclasses.insert(k.clone(), v.strings().ok_or("superclasses that are not ids")?);
            }
        }
        if let Some(map) = j.get("aliased").and_then(Json::as_obj) {
            for (k, v) in map {
                let t = match v {
                    Json::Null => None,
                    v => Some(CppAliasedType {
                        target: v.get("target").and_then(Json::strings).ok_or("no target")?,
                        rest: v.get("rest").and_then(Json::strings).ok_or("no rest")?,
                        scope: opt_str(v, "scope").ok_or("no scope")?,
                        pointer: v.get("pointer").and_then(Json::as_bool).unwrap_or(false),
                        class_template: v.get("classTemplate").and_then(Json::as_bool).unwrap_or(false),
                    }),
                };
                c.aliased.insert(k.clone(), t);
            }
        }
        if let Some(map) = j.get("answers").and_then(Json::as_obj) {
            for (k, v) in map {
                c.answers.insert(k.clone(), v.clone());
            }
        }
        if let Some(root) = j.get("projectRoot").and_then(Json::as_str) {
            c.project_root = Some(root.to_string());
        }
        if let Some(list) = j.get("allFiles").and_then(Json::strings) {
            c.all_files = Some(list);
        }
        if let Some(list) = j.get("indexed").and_then(Json::strings) {
            c.indexed = Some(list.into_iter().collect());
        }
        if let Some(maps) = j.get("aliasMaps").and_then(Json::as_arr) {
            for (i, m) in maps.iter().enumerate() {
                c.alias_maps.push(Rc::new(super::module_config::AliasMap::from_json(i as u64 + 1, m)?));
            }
        }
        c.project_alias = j.get("projectAliases").and_then(Json::as_f64).map(|i| i as usize);
        if let Some(map) = j.get("nearestAliases").and_then(Json::as_obj) {
            for (k, v) in map {
                if let Some(i) = v.as_f64() {
                    c.nearest.insert(k.clone(), i as usize);
                }
            }
        }
        if let Some(ws) = j.get("workspace").filter(|w| !matches!(w, Json::Null)) {
            c.workspace = Some(Rc::new(super::module_config::WorkspacePackages::from_json(1, ws)?));
        }
        if let Some(list) = j.get("cppIncludeDirs").and_then(Json::strings) {
            c.cpp_include_dirs = list;
        }
        if let Some(map) = j.get("goPackages").and_then(Json::as_obj) {
            for (k, v) in map {
                c.go_packages.insert(k.clone(), v.as_str().ok_or("a Go package dir that is not text")?.to_string());
            }
        }
        if let Some(list) = j.get("declaredPackages").and_then(Json::strings) {
            c.declared_packages = list.into_iter().collect();
        }
        if let Some(map) = j.get("importMappings").and_then(Json::as_obj) {
            for (file, list) in map {
                let list = list
                    .as_arr()
                    .ok_or("import mappings that are not a list")?
                    .iter()
                    .map(|m| {
                        Some(ImportMapping {
                            local_name: m.get("localName")?.as_str()?.into(),
                            exported_name: m.get("exportedName")?.as_str()?.into(),
                            source: m.get("source")?.as_str()?.into(),
                            is_default: m.get("isDefault").and_then(Json::as_bool).unwrap_or(false),
                            is_namespace: m.get("isNamespace").and_then(Json::as_bool).unwrap_or(false),
                            resolved_path: None,
                        })
                    })
                    .collect::<Option<Vec<_>>>()
                    .ok_or("an import mapping of an unexpected shape")?;
                c.import_mappings.insert(file.clone(), Rc::new(super::import_lookup::ImportList::new(list)));
            }
        }
        c.cwd = j.get("cwd").and_then(Json::as_str).map(str::to_string);
        if let Some(map) = j.get("drives").and_then(Json::as_obj) {
            for (k, v) in map {
                c.drives.insert(k.clone(), v.as_str().ok_or("a drive directory that is not text")?.to_string());
            }
        }
        if let Some(map) = j.get("reExports").and_then(Json::as_obj) {
            for (file, list) in map {
                let list = list
                    .as_arr()
                    .ok_or("re-exports that are not a list")?
                    .iter()
                    .map(|r| {
                        let source = r.get("source")?.as_str()?.to_string();
                        Some(match r.get("kind")?.as_str()? {
                            "named" => ReExport::Named { exported_name: r.get("exportedName")?.as_str()?.into(), original_name: r.get("originalName")?.as_str()?.into(), source },
                            "wildcard" => ReExport::Wildcard { source },
                            "namespace" => ReExport::Namespace { exported_name: r.get("exportedName")?.as_str()?.into(), source },
                            _ => return None,
                        })
                    })
                    .collect::<Option<Vec<_>>>()
                    .ok_or("a re-export of an unexpected shape")?;
                c.re_exports.insert(file.clone(), Rc::new(list));
            }
        }
        if let Some(map) = j.get("helpers").and_then(Json::as_obj) {
            // Keys written by JavaScript (`JSON.stringify`) are read back and
            // written as the kernel writes an argument, so both meet.
            for (k, v) in map {
                let parts: Vec<&str> = k.split('\u{1}').collect();
                let key = match parts.as_slice() {
                    [name, arg, run] => format!("{name}\u{1}{}\u{1}{run}", canonical_helper_arg(arg)),
                    _ => k.clone(),
                };
                c.helpers.insert(key, v.clone());
            }
        }
        c.php_web_root = j.get("phpWebRoot").and_then(Json::as_str).map(str::to_string);
        // Absent: the platform the kernel runs on, as a resolver's context reads it (bare `path.x` is win32 on Windows).
        c.windows = j.get("windows").and_then(Json::as_bool).unwrap_or(cfg!(windows));
        c.module_file_self = j.get("moduleFileSelf").and_then(Json::as_bool).unwrap_or(false);
        if j.get("trace").and_then(Json::as_bool) == Some(true) {
            *c.trace.borrow_mut() = Some(Vec::new());
        }
        if let Some(list) = j.get("outOfRepo").and_then(Json::strings) {
            c.out_of_repo = list.into_iter().map(|x| x.to_string()).collect();
        }
        if let Some(list) = j.get("lacks").and_then(Json::strings) {
            for name in list {
                let i = MEMBERS.iter().position(|m| *m == name).ok_or_else(|| format!("no member {name}"))?;
                c.lacks.insert(Member::from_index(i as u8).unwrap());
            }
        }
        Ok(c)
    }

    /// The recorded answer of `member` for `args`, if the data holds one.
    fn recorded(&self, member: Member, args: &[&str]) -> Option<&Json> {
        let mut key = member.name().to_string();
        for a in args {
            key.push('\u{1}');
            key.push_str(a);
        }
        self.answers.get(&key)
    }

    fn recorded_nodes(&self, member: Member, args: &[&str]) -> Option<Nodes> {
        let list = self.recorded(member, args)?.as_arr()?;
        Some(Rc::new(list.iter().enumerate().map(|(i, n)| Rc::new(node_from_json(n, i as u32).expect("a recorded node"))).collect()))
    }

    fn filter(&self, keep: impl Fn(&Node) -> bool) -> Nodes {
        Rc::new(self.nodes.iter().filter(|n| keep(n)).cloned().collect())
    }

    fn present<T>(&self, m: Member, f: impl FnOnce() -> T) -> Option<T> {
        self.has(m).then(f)
    }

    fn superclass_list(&self, id: &str) -> Nodes {
        let ids = self.superclasses.get(id).cloned().unwrap_or_default();
        Rc::new(ids.iter().filter_map(|i| self.nodes.iter().find(|n| &n.id == i).cloned()).collect())
    }
}

impl Context for DataContext {
    fn has(&self, member: Member) -> bool {
        !self.lacks.contains(&member)
    }
    fn get_nodes_in_file(&self, file_path: &str) -> Nodes {
        self.traced("getNodesInFile", &[file_path]);
        if let Some(n) = self.recorded_nodes(Member::GetNodesInFile, &[file_path]) {
            return n;
        }
        // One list per file, as a resolver hands out its cached array (the rest of the import resolver: a file's every
        // reference asks for it; a list made anew each call would be read whole each call).
        if let Some(hit) = self.nodes_memo.borrow().get(file_path) {
            return hit.clone();
        }
        let list = self.indexed_list(self.ix().by_file.get(file_path), |_| true);
        self.nodes_memo.borrow_mut().insert(file_path.to_string(), list.clone());
        list
    }
    fn file_has_exported_node(&self, file_path: &str) -> Option<bool> {
        self.present(Member::FileHasExportedNode, || self.nodes.iter().any(|n| n.file_path == file_path && n.is_exported == Some(true)))
    }
    fn get_exported_nodes_in_file(&self, file_path: &str) -> Option<Nodes> {
        self.traced("getExportedNodesInFile", &[file_path]);
        self.present(Member::GetExportedNodesInFile, || self.indexed_list(self.ix().by_file.get(file_path), |n| n.is_exported == Some(true)))
    }
    fn get_nodes_in_file_named(&self, file_path: &str, name: &str) -> Option<Nodes> {
        self.traced("getNodesInFileNamed", &[file_path, name]);
        self.present(Member::GetNodesInFileNamed, || {
            // By the file's name index, in the file's order (as the database's index answers it).
            let list = self.get_nodes_in_file_untraced(file_path);
            let picked: Vec<Rc<Node>> = super::nodes_around::nodes_named_in(&list, Some(name)).iter().filter(|n| n.name == name).cloned().collect();
            Rc::new(super::node::NodeList::new(picked))
        })
    }
    fn get_nodes_by_name(&self, name: &str) -> Nodes {
        self.traced("getNodesByName", &[name]);
        if let Some(n) = self.recorded_nodes(Member::GetNodesByName, &[name]) {
            return n;
        }
        self.indexed_list(self.ix().by_name.get(name), |_| true)
    }
    fn is_absent_name(&self, name: &str) -> Option<bool> {
        self.present(Member::IsAbsentName, || !self.nodes.iter().any(|n| n.name == name))
    }
    fn get_nodes_by_qualified_name(&self, qualified_name: &str) -> Nodes {
        self.traced("getNodesByQualifiedName", &[qualified_name]);
        if let Some(n) = self.recorded_nodes(Member::GetNodesByQualifiedName, &[qualified_name]) {
            return n;
        }
        self.indexed_list(self.ix().by_qualified.get(qualified_name), |_| true)
    }
    fn get_nodes_by_kind(&self, kind: &str) -> Nodes {
        self.traced("getNodesByKind", &[kind]);
        self.filter(|n| n.kind == kind)
    }
    fn iterate_nodes_by_kind<'s>(&'s self, kind: &str) -> Option<Box<dyn Iterator<Item = Rc<Node>> + 's>> {
        let kind = kind.to_string();
        self.present(Member::IterateNodesByKind, move || {
            Box::new(self.nodes.iter().filter(move |n| n.kind == kind).cloned()) as Box<dyn Iterator<Item = Rc<Node>>>
        })
    }
    fn file_exists(&self, file_path: &str) -> bool {
        self.traced("fileExists", &[file_path]);
        if let Some(b) = self.recorded(Member::FileExists, &[file_path]).and_then(Json::as_bool) {
            return b;
        }
        self.exists.contains(file_path) || self.files.contains_key(file_path)
    }
    fn read_file(&self, file_path: &str) -> Option<Text> {
        self.traced("readFile", &[file_path]);
        if let Some(v) = self.recorded(Member::ReadFile, &[file_path]) {
            return v.as_str().map(|t| Rc::new(super::synth_utils::SourceText::from_str(t)));
        }
        // Read once per file, as a resolver keeps a file's text.
        if let Some(hit) = self.text_memo.borrow().get(file_path) {
            return hit.clone();
        }
        let text = self.files.get(file_path).map(|t| Rc::new(super::synth_utils::SourceText::from_str(t)));
        self.text_memo.borrow_mut().insert(file_path.to_string(), text.clone());
        text
    }
    fn note_module_config_file(&self, _file_path: &str) -> Option<()> {
        self.present(Member::NoteModuleConfigFile, || ())
    }
    fn file_contains(&self, file_path: &str, needle: &str) -> Option<bool> {
        self.traced("fileContains", &[file_path, needle]);
        self.present(Member::FileContains, || self.files.get(file_path).is_some_and(|t| t.contains(needle)))
    }
    fn scan_file(&self, file_path: &str) -> Option<Option<Text>> {
        self.present(Member::ScanFile, || self.read_file(file_path))
    }
    fn get_file_lines(&self, file_path: &str) -> Option<Option<Lines>> {
        self.traced("getFileLines", &[file_path]);
        if let (true, Some(v)) = (self.has(Member::GetFileLines), self.recorded(Member::GetFileLines, &[file_path])) {
            return Some(v.strings().map(|l| Rc::new(l.iter().map(|s| s.encode_utf16().collect()).collect())));
        }
        self.present(Member::GetFileLines, || {
            if let Some(l) = self.lines_memo.borrow().get(file_path) {
                return l.clone();
            }
            let text = match self.recorded(Member::ReadFile, &[file_path]) {
                Some(v) => v.as_str().map(str::to_string),
                None => self.files.get(file_path).cloned(),
            };
            let l = text.map(|t| Rc::new(split_lines(&t.encode_utf16().collect::<Vec<u16>>())));
            self.lines_memo.borrow_mut().insert(file_path.to_string(), l.clone());
            l
        })
    }
    fn get_method_matches(&self, type_name: &str, method_name: &str, _language: &str) -> Option<Nodes> {
        let want = format!("{type_name}::{method_name}");
        self.present(Member::GetMethodMatches, || {
            self.filter(|n| n.kind == "method" && n.name == method_name && (n.qualified_name == want || n.qualified_name.ends_with(&format!("::{want}"))))
        })
    }
    fn get_project_root(&self) -> String {
        self.traced("getProjectRoot", &[]);
        self.project_root.clone().unwrap_or_else(|| "/project".into())
    }
    fn get_all_files(&self) -> Strings {
        self.traced("getAllFiles", &[]);
        if let Some(all) = &self.all_files {
            return Rc::new(all.clone());
        }
        let mut files: Vec<String> = self.files.keys().cloned().collect();
        files.sort();
        Rc::new(files)
    }
    fn get_nodes_by_lower_name(&self, lower_name: &str) -> Nodes {
        self.indexed_list(self.ix().by_lower.get(&lower_name.to_ascii_lowercase()), |_| true)
    }
    fn get_node_names_of_kinds(&self, language: &str, kinds: &[&str]) -> Option<Strings> {
        self.present(Member::GetNodeNamesOfKinds, || {
            Rc::new(self.nodes.iter().filter(|n| n.language == language && kinds.contains(&n.kind)).map(|n| n.name.clone()).collect())
        })
    }
    fn get_node_names_of_language_kinds(&self, language: &str, kinds: &[&str]) -> Option<Strings> {
        self.get_node_names_of_kinds(language, kinds).filter(|_| self.has(Member::GetNodeNamesOfLanguageKinds))
    }
    fn remember_node(&self, _node: &Node) -> Option<()> {
        self.present(Member::RememberNode, || ())
    }
    fn get_supertypes(&self, type_name: &str, language: &str) -> Option<Strings> {
        self.present(Member::GetSupertypes, || {
            let mut names: Vec<String> = Vec::new();
            for n in self.nodes.iter().filter(|n| n.name == type_name && n.language == language) {
                for s in self.superclass_list(&n.id).iter() {
                    if s.name != type_name && !names.contains(&s.name) {
                        names.push(s.name.clone());
                    }
                }
            }
            Rc::new(names)
        })
    }
    fn get_supertype_nodes(&self, id: &str) -> Option<Nodes> {
        self.present(Member::GetSupertypeNodes, || self.superclass_list(id))
    }
    fn get_superclass_nodes(&self, id: &str) -> Option<Nodes> {
        if let (true, Some(n)) = (self.has(Member::GetSuperclassNodes), self.recorded_nodes(Member::GetSuperclassNodes, &[id])) {
            return Some(n);
        }
        self.present(Member::GetSuperclassNodes, || self.superclass_list(id))
    }
    fn get_node_by_id(&self, id: &str) -> Option<Option<Rc<Node>>> {
        if let (true, Some(v)) = (self.has(Member::GetNodeById), self.recorded(Member::GetNodeById, &[id])) {
            return Some(match v {
                Json::Null => None,
                n => Some(Rc::new(node_from_json(n, 0).expect("a recorded node"))),
            });
        }
        self.present(Member::GetNodeById, || self.ix().by_id.get(id).cloned())
    }
    fn get_import_mappings(&self, file_path: &str, language: &str) -> Mappings {
        self.traced("getImportMappings", &[file_path, language]);
        // One list per file, as a context hands out its cached array (its indexes built once).
        self.import_mappings.get(file_path).cloned().unwrap_or_else(|| Rc::new(super::import_lookup::ImportList::new(Vec::new())))
    }
    fn resolve_import(&self, _r: &Ref) -> Option<Option<Resolved>> {
        self.present(Member::ResolveImport, || None)
    }
    fn is_out_of_repo_import(&self, source: &str, from_file: &str, language: &str) -> Option<bool> {
        self.traced("isOutOfRepoImport", &[source, from_file, language]);
        self.present(Member::IsOutOfRepoImport, || self.out_of_repo.contains(source))
    }
    fn resolve_module_file(&self, source: &str, from_file: &str, language: &str) -> Option<Option<String>> {
        self.traced("resolveModuleFile", &[source, from_file, language]);
        self.present(Member::ResolveModuleFile, || None)
    }
    fn is_declared_package(&self, source: &str, from_file: &str) -> Option<bool> {
        self.traced("isDeclaredPackage", &[source, from_file]);
        self.present(Member::IsDeclaredPackage, || self.declared_packages.contains(source))
    }
    fn is_indexed_file(&self, file_path: &str) -> Option<bool> {
        self.traced("isIndexedFile", &[file_path]);
        self.present(Member::IsIndexedFile, || match &self.indexed {
            Some(set) => set.contains(file_path),
            None => self.files.contains_key(file_path),
        })
    }
    fn get_project_aliases(&self) -> Option<Option<JsonText>> {
        self.present(Member::GetProjectAliases, || None)
    }
    fn get_nearest_aliases(&self, _from_file: &str) -> Option<Option<JsonText>> {
        self.present(Member::GetNearestAliases, || None)
    }
    fn get_php_web_root(&self, from_file: &str) -> Option<Option<String>> {
        self.traced("getPhpWebRoot", &[from_file]);
        self.present(Member::GetPhpWebRoot, || self.php_web_root.clone())
    }
    fn get_go_package_dir(&self, import_path: &str, from_file: Option<&str>) -> Option<Option<String>> {
        // As the reference writes the call: `(importPath)` from resolveImportPath, `(importPath, fromFile)` from findGoPackageMember.
        match from_file {
            Some(f) => self.traced("getGoPackageDir", &[import_path, f]),
            None => self.traced("getGoPackageDir", &[import_path]),
        }
        self.present(Member::GetGoPackageDir, || self.go_packages.get(import_path).cloned())
    }
    fn get_workspace_packages(&self) -> Option<Option<JsonText>> {
        self.present(Member::GetWorkspacePackages, || None)
    }
    fn get_re_exports(&self, file_path: &str, language: &str) -> Option<Rc<Vec<ReExport>>> {
        self.traced("getReExports", &[file_path, language]);
        self.present(Member::GetReExports, || self.re_exports.get(file_path).cloned().unwrap_or_default())
    }
    fn list_directories(&self, _relative_path: &str) -> Option<Strings> {
        self.present(Member::ListDirectories, || Rc::new(Vec::new()))
    }
    fn get_cpp_include_dirs(&self) -> Option<Strings> {
        self.traced("getCppIncludeDirs", &[]);
        self.present(Member::GetCppIncludeDirs, || Rc::new(self.cpp_include_dirs.clone()))
    }
    fn get_cargo_crates(&self) -> Option<Rc<Vec<(String, String)>>> {
        self.present(Member::GetCargoCrates, || Rc::new(Vec::new()))
    }
    fn get_cpp_include_nodes(&self) -> Option<Rc<Vec<CppIncludeNode>>> {
        self.present(Member::GetCppIncludeNodes, || Rc::new(Vec::new()))
    }
    fn resolve_cpp_aliased_type(&self, raw_type: &str) -> Option<Option<CppAliasedType>> {
        self.aliased.get(raw_type).cloned()
    }
    fn file_memo(&self, kind: &'static str, file: &str) -> Option<Rc<dyn std::any::Any>> {
        self.memos.borrow().get(&(kind, file.to_string())).cloned()
    }
    fn keep_file_memo(&self, kind: &'static str, file: &str, value: Rc<dyn std::any::Any>, _bytes: usize) {
        self.memos.borrow_mut().insert((kind, file.to_string()), value);
    }

    fn project_aliases(&self) -> Option<Option<Result<Rc<super::module_config::AliasMap>, String>>> {
        self.traced("getProjectAliases", &[]);
        self.present(Member::GetProjectAliases, || self.project_alias.and_then(|i| self.alias_maps.get(i).cloned()).map(Ok))
    }
    fn nearest_aliases(&self, from_file: &str) -> Option<Option<Result<Rc<super::module_config::AliasMap>, String>>> {
        self.traced("getNearestAliases", &[from_file]);
        self.present(Member::GetNearestAliases, || self.nearest.get(from_file).and_then(|&i| self.alias_maps.get(i).cloned()).map(Ok))
    }
    fn workspace_packages(&self) -> Option<Option<Result<Rc<super::module_config::WorkspacePackages>, String>>> {
        self.traced("getWorkspacePackages", &[]);
        self.present(Member::GetWorkspacePackages, || self.workspace.clone().map(Ok))
    }
    fn process_cwd(&self) -> Option<Vec<u16>> {
        Some(self.cwd.as_deref().unwrap_or("/project").encode_utf16().collect())
    }
    fn drive_cwd(&self, device: &[u16]) -> Option<Option<Vec<u16>>> {
        let device = String::from_utf16(device).ok()?;
        Some(self.drives.get(&device).map(|d| d.encode_utf16().collect()))
    }
    fn path_platform_is_windows(&self) -> bool {
        self.windows
    }
    fn import_memos(&self) -> Option<Rc<super::import_path::ImportMemos>> {
        Some(self.import_memo.borrow_mut().get_or_insert_with(Default::default).clone())
    }
    fn seam_memos(&self) -> Option<Rc<super::seam_gates::SeamMemos>> {
        Some(self.seam.clone())
    }
    fn pascal_memos(&self) -> Option<Rc<super::pascal_scope::PascalMemos>> {
        Some(self.pascal_memo.borrow_mut().get_or_insert_with(Default::default).clone())
    }
    fn push_effect(&self, member: Member, arg: &str) {
        self.effects.borrow_mut().push((member, arg.to_string()));
    }
    fn module_file_is_self(&self) -> bool {
        self.module_file_self
    }
    fn helper(&self, h: Helper, arg: &str) -> Option<Option<Json>> {
        let canonical = canonical_helper_arg(arg);
        // The helper by name (its argument is held to the reference's by the lookup itself).
        if let Some(t) = self.trace.borrow_mut().as_mut() {
            t.push(format!("helper:{}", h.name()));
        }
        let v = self.helpers.get(&format!("{}\u{1}{}\u{1}{}", h.name(), canonical, self.current_run.get()))?;
        Some(if v.get("$undefined").is_some() { None } else { Some(v.clone()) })
    }
}
