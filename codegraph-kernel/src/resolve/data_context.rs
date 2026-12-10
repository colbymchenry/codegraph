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
//!   "answers": { "member\u0001arg…": v } } answers recorded from a real context, first
//! ```
//! A recorded answer is used before the model above (the fixtures record what
//! a resolver's own context answered the reference); members the data says
//! nothing of answer empty.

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
    pub answers: HashMap<String, Json>,
    /// What ports keep per file (`Context::file_memo`), as one context object keeps it.
    pub memos: std::cell::RefCell<HashMap<(&'static str, String), Rc<dyn std::any::Any>>>,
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
        if let Some(n) = self.recorded_nodes(Member::GetNodesInFile, &[file_path]) {
            return n;
        }
        self.filter(|n| n.file_path == file_path)
    }
    fn file_has_exported_node(&self, file_path: &str) -> Option<bool> {
        self.present(Member::FileHasExportedNode, || self.nodes.iter().any(|n| n.file_path == file_path && n.is_exported == Some(true)))
    }
    fn get_exported_nodes_in_file(&self, file_path: &str) -> Option<Nodes> {
        self.present(Member::GetExportedNodesInFile, || self.filter(|n| n.file_path == file_path && n.is_exported == Some(true)))
    }
    fn get_nodes_in_file_named(&self, file_path: &str, name: &str) -> Option<Nodes> {
        self.present(Member::GetNodesInFileNamed, || self.filter(|n| n.file_path == file_path && n.name == name))
    }
    fn get_nodes_by_name(&self, name: &str) -> Nodes {
        if let Some(n) = self.recorded_nodes(Member::GetNodesByName, &[name]) {
            return n;
        }
        self.filter(|n| n.name == name)
    }
    fn is_absent_name(&self, name: &str) -> Option<bool> {
        self.present(Member::IsAbsentName, || !self.nodes.iter().any(|n| n.name == name))
    }
    fn get_nodes_by_qualified_name(&self, qualified_name: &str) -> Nodes {
        if let Some(n) = self.recorded_nodes(Member::GetNodesByQualifiedName, &[qualified_name]) {
            return n;
        }
        self.filter(|n| n.qualified_name == qualified_name)
    }
    fn get_nodes_by_kind(&self, kind: &str) -> Nodes {
        self.filter(|n| n.kind == kind)
    }
    fn iterate_nodes_by_kind<'s>(&'s self, kind: &str) -> Option<Box<dyn Iterator<Item = Rc<Node>> + 's>> {
        let kind = kind.to_string();
        self.present(Member::IterateNodesByKind, move || {
            Box::new(self.nodes.iter().filter(move |n| n.kind == kind).cloned()) as Box<dyn Iterator<Item = Rc<Node>>>
        })
    }
    fn file_exists(&self, file_path: &str) -> bool {
        if let Some(b) = self.recorded(Member::FileExists, &[file_path]).and_then(Json::as_bool) {
            return b;
        }
        self.exists.contains(file_path) || self.files.contains_key(file_path)
    }
    fn read_file(&self, file_path: &str) -> Option<Text> {
        if let Some(v) = self.recorded(Member::ReadFile, &[file_path]) {
            return v.as_str().map(|t| Rc::new(super::synth_utils::SourceText::from_str(t)));
        }
        self.files.get(file_path).map(|t| Rc::new(super::synth_utils::SourceText::from_str(t)))
    }
    fn note_module_config_file(&self, _file_path: &str) -> Option<()> {
        self.present(Member::NoteModuleConfigFile, || ())
    }
    fn file_contains(&self, file_path: &str, needle: &str) -> Option<bool> {
        self.present(Member::FileContains, || self.files.get(file_path).is_some_and(|t| t.contains(needle)))
    }
    fn scan_file(&self, file_path: &str) -> Option<Option<Text>> {
        self.present(Member::ScanFile, || self.read_file(file_path))
    }
    fn get_file_lines(&self, file_path: &str) -> Option<Option<Lines>> {
        if let (true, Some(v)) = (self.has(Member::GetFileLines), self.recorded(Member::GetFileLines, &[file_path])) {
            return Some(v.strings().map(|l| Rc::new(l.iter().map(|s| s.encode_utf16().collect()).collect())));
        }
        self.present(Member::GetFileLines, || self.read_file(file_path).map(|t| Rc::new(split_lines(&t))))
    }
    fn get_method_matches(&self, type_name: &str, method_name: &str, _language: &str) -> Option<Nodes> {
        let want = format!("{type_name}::{method_name}");
        self.present(Member::GetMethodMatches, || {
            self.filter(|n| n.kind == "method" && n.name == method_name && (n.qualified_name == want || n.qualified_name.ends_with(&format!("::{want}"))))
        })
    }
    fn get_project_root(&self) -> String {
        "/project".into()
    }
    fn get_all_files(&self) -> Strings {
        let mut files: Vec<String> = self.files.keys().cloned().collect();
        files.sort();
        Rc::new(files)
    }
    fn get_nodes_by_lower_name(&self, lower_name: &str) -> Nodes {
        let l = lower_name.to_ascii_lowercase();
        self.filter(|n| n.name.to_ascii_lowercase() == l)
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
        self.present(Member::GetNodeById, || self.nodes.iter().find(|n| n.id == id).cloned())
    }
    fn get_import_mappings(&self, _file_path: &str, _language: &str) -> Mappings {
        Rc::new(super::import_lookup::ImportList::new(Vec::new()))
    }
    fn resolve_import(&self, _r: &Ref) -> Option<Option<Resolved>> {
        self.present(Member::ResolveImport, || None)
    }
    fn is_out_of_repo_import(&self, _source: &str, _from_file: &str, _language: &str) -> Option<bool> {
        self.present(Member::IsOutOfRepoImport, || false)
    }
    fn resolve_module_file(&self, _source: &str, _from_file: &str, _language: &str) -> Option<Option<String>> {
        self.present(Member::ResolveModuleFile, || None)
    }
    fn is_declared_package(&self, _source: &str, _from_file: &str) -> Option<bool> {
        self.present(Member::IsDeclaredPackage, || false)
    }
    fn is_indexed_file(&self, file_path: &str) -> Option<bool> {
        self.present(Member::IsIndexedFile, || self.files.contains_key(file_path))
    }
    fn get_project_aliases(&self) -> Option<Option<JsonText>> {
        self.present(Member::GetProjectAliases, || None)
    }
    fn get_nearest_aliases(&self, _from_file: &str) -> Option<Option<JsonText>> {
        self.present(Member::GetNearestAliases, || None)
    }
    fn get_php_web_root(&self, _from_file: &str) -> Option<Option<String>> {
        self.present(Member::GetPhpWebRoot, || None)
    }
    fn get_go_package_dir(&self, _import_path: &str, _from_file: Option<&str>) -> Option<Option<String>> {
        self.present(Member::GetGoPackageDir, || None)
    }
    fn get_workspace_packages(&self) -> Option<Option<JsonText>> {
        self.present(Member::GetWorkspacePackages, || None)
    }
    fn get_re_exports(&self, _file_path: &str, _language: &str) -> Option<Rc<Vec<ReExport>>> {
        self.present(Member::GetReExports, || Rc::new(Vec::new()))
    }
    fn list_directories(&self, _relative_path: &str) -> Option<Strings> {
        self.present(Member::ListDirectories, || Rc::new(Vec::new()))
    }
    fn get_cpp_include_dirs(&self) -> Option<Strings> {
        self.present(Member::GetCppIncludeDirs, || Rc::new(Vec::new()))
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
}
