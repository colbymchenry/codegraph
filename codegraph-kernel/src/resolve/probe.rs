//! Test support: every member of a context called by name, each answer as
//! JSON, so a test can hold `JsContext`'s answers (decoded from the callbacks)
//! to the very answers of the TypeScript context it called back into, member
//! by member, for all 42.

use super::context::{Context, Member, MEMBERS};
use super::data_context::ref_from_json;
use super::json::{self, Json};
use super::node::Node;
use super::outcome::{Metadata, Resolved};
use std::rc::Rc;

/// A text of code units as JSON (each unit outside ASCII escaped, a lone surrogate included).
fn units_json(u: &[u16]) -> String {
    let mut s = String::from("\"");
    for &c in u {
        match c {
            0x22 => s.push_str("\\\""),
            0x5C => s.push_str("\\\\"),
            0x20..=0x7E => s.push(c as u8 as char),
            _ => s.push_str(&format!("\\u{c:04x}")),
        }
    }
    s.push('"');
    s
}

fn str_json(s: &str) -> Json {
    Json::Str(s.to_string())
}

pub fn node_json(n: &Node) -> Json {
    let mut o: Vec<(String, Json)> = vec![
        ("id".into(), str_json(&n.id)),
        ("kind".into(), str_json(n.kind)),
        ("name".into(), str_json(&n.name)),
        ("qualifiedName".into(), str_json(&n.qualified_name)),
        ("filePath".into(), str_json(&n.file_path)),
        ("language".into(), str_json(&n.language)),
        ("startLine".into(), Json::Num(n.start_line.into())),
        ("endLine".into(), Json::Num(n.end_line.into())),
        ("startColumn".into(), Json::Num(n.start_column.into())),
        ("endColumn".into(), Json::Num(n.end_column.into())),
    ];
    let mut opt = |k: &str, v: Option<Json>| {
        if let Some(v) = v {
            o.push((k.into(), v));
        }
    };
    opt("docstring", n.docstring.as_deref().map(str_json));
    opt("signature", n.signature.as_deref().map(str_json));
    use super::node::Visibility::*;
    opt(
        "visibility",
        match n.visibility {
            Absent => None,
            Public => Some(str_json("public")),
            Private => Some(str_json("private")),
            Protected => Some(str_json("protected")),
            Internal => Some(str_json("internal")),
            Null => Some(Json::Null),
        },
    );
    opt("isExported", n.is_exported.map(Json::Bool));
    opt("isAsync", n.is_async.map(Json::Bool));
    opt("isStatic", n.is_static.map(Json::Bool));
    opt("isAbstract", n.is_abstract.map(Json::Bool));
    opt("decorators", n.decorators.as_ref().map(|d| Json::Arr(d.iter().map(|s| str_json(s)).collect())));
    opt("typeParameters", n.type_parameters.as_ref().map(|d| Json::Arr(d.iter().map(|s| str_json(s)).collect())));
    opt("returnType", n.return_type.as_deref().map(str_json));
    opt("updatedAt", n.updated_at.map(Json::Num));
    if let Some(extra) = n.extra_json.as_deref().and_then(|e| json::parse(e).ok()) {
        if let Some(pairs) = extra.as_obj() {
            for (k, v) in pairs {
                o.push((k.clone(), v.clone()));
            }
        }
    }
    Json::Obj(o)
}

fn nodes_json(list: &[Rc<Node>]) -> Json {
    Json::Arr(list.iter().map(|n| node_json(n)).collect())
}

fn strings_json(list: &[String]) -> Json {
    Json::Arr(list.iter().map(|s| str_json(s)).collect())
}

fn metadata_json(m: &Option<Metadata>) -> Option<Json> {
    m.as_ref().map(|pairs| Json::Obj(pairs.iter().filter_map(|(k, v)| v.clone().map(|v| (k.clone(), v))).collect()))
}

fn resolved_json(r: &Resolved) -> Json {
    let mut o = vec![
        ("targetNodeId".to_string(), str_json(&r.target_node_id)),
        ("confidence".to_string(), Json::Num(r.confidence)),
        ("resolvedBy".to_string(), str_json(r.resolved_by)),
    ];
    if let Some(k) = r.edge_kind {
        o.push(("edgeKind".into(), str_json(k)));
    }
    if let Some(m) = metadata_json(&r.metadata) {
        o.push(("metadata".into(), m));
    }
    if let Some(b) = r.by_name {
        o.push(("byName".into(), Json::Bool(b)));
    }
    if let Some(list) = &r.also_targets {
        o.push((
            "alsoTargets".into(),
            Json::Arr(
                list.iter()
                    .map(|t| {
                        let mut e = vec![("targetNodeId".to_string(), str_json(&t.target_node_id))];
                        if let Some(m) = metadata_json(&t.metadata) {
                            e.push(("metadata".into(), m));
                        }
                        Json::Obj(e)
                    })
                    .collect(),
            ),
        ));
    }
    Json::Obj(o)
}

fn opt<T>(v: Option<T>, f: impl FnOnce(T) -> String) -> String {
    match v {
        None => "{\"absent\":true}".into(),
        Some(v) => format!("{{\"v\":{}}}", f(v)),
    }
}

fn val(j: Json) -> String {
    j.to_text()
}

/// Each call `{"m": member, "a": [args…]}` of `calls` (a JSON list) made on
/// `ctx`; the answers, as a JSON list of `{"v": value}` or `{"absent": true}`.
/// `rememberNode`'s argument is a node id, fetched with `getNodeById` first.
pub fn probe(ctx: &dyn Context, calls: &str) -> Result<String, String> {
    let calls = json::parse(calls)?;
    let mut out: Vec<String> = Vec::new();
    for call in calls.as_arr().ok_or("calls that are not a list")? {
        let m = call.get("m").and_then(Json::as_str).ok_or("a call without a member")?;
        let a: Vec<String> = call.get("a").and_then(Json::strings).unwrap_or_default();
        let arg = |i: usize| a.get(i).map(String::as_str).unwrap_or("");
        let index = MEMBERS.iter().position(|x| *x == m).ok_or_else(|| format!("no member {m}"))?;
        let member = Member::from_index(index as u8).unwrap();
        use Member::*;
        let answer = match member {
            GetNodesInFile => opt(Some(ctx.get_nodes_in_file(arg(0))), |n| val(nodes_json(&n))),
            FileHasExportedNode => opt(ctx.file_has_exported_node(arg(0)), |b| b.to_string()),
            GetExportedNodesInFile => opt(ctx.get_exported_nodes_in_file(arg(0)), |n| val(nodes_json(&n))),
            GetNodesInFileNamed => opt(ctx.get_nodes_in_file_named(arg(0), arg(1)), |n| val(nodes_json(&n))),
            GetNodesByName => opt(Some(ctx.get_nodes_by_name(arg(0))), |n| val(nodes_json(&n))),
            IsAbsentName => opt(ctx.is_absent_name(arg(0)), |b| b.to_string()),
            GetNodesByQualifiedName => opt(Some(ctx.get_nodes_by_qualified_name(arg(0))), |n| val(nodes_json(&n))),
            GetNodesByKind => opt(Some(ctx.get_nodes_by_kind(arg(0))), |n| val(nodes_json(&n))),
            IterateNodesByKind => {
                // `a[1]`, when given, is how many to take before dropping the stream.
                let take: Option<usize> = a.get(1).and_then(|t| t.parse().ok());
                opt(ctx.iterate_nodes_by_kind(arg(0)), |it| {
                    let nodes: Vec<Rc<Node>> = match take {
                        Some(k) => it.take(k).collect(),
                        None => it.collect(),
                    };
                    val(nodes_json(&nodes))
                })
            }
            FileExists => opt(Some(ctx.file_exists(arg(0))), |b| b.to_string()),
            ReadFile => opt(Some(ctx.read_file(arg(0))), |t| t.map_or("null".into(), |t| units_json(&t))),
            NoteModuleConfigFile => opt(ctx.note_module_config_file(arg(0)), |_| "null".into()),
            FileContains => opt(ctx.file_contains(arg(0), arg(1)), |b| b.to_string()),
            ScanFile => opt(ctx.scan_file(arg(0)), |t| t.map_or("null".into(), |t| units_json(&t))),
            GetFileLines => opt(ctx.get_file_lines(arg(0)), |l| {
                l.map_or("null".into(), |l| format!("[{}]", l.iter().map(|x| units_json(x)).collect::<Vec<_>>().join(",")))
            }),
            GetMethodMatches => opt(ctx.get_method_matches(arg(0), arg(1), arg(2)), |n| val(nodes_json(&n))),
            GetProjectRoot => opt(Some(ctx.get_project_root()), |s| val(str_json(&s))),
            GetAllFiles => opt(Some(ctx.get_all_files()), |s| val(strings_json(&s))),
            GetNodesByLowerName => opt(Some(ctx.get_nodes_by_lower_name(arg(0))), |n| val(nodes_json(&n))),
            GetNodeNamesOfKinds | GetNodeNamesOfLanguageKinds => {
                let kinds: Vec<&str> = a.iter().skip(1).map(String::as_str).collect();
                let v = if member == GetNodeNamesOfKinds {
                    ctx.get_node_names_of_kinds(arg(0), &kinds)
                } else {
                    ctx.get_node_names_of_language_kinds(arg(0), &kinds)
                };
                opt(v, |s| val(strings_json(&s)))
            }
            RememberNode => match ctx.get_node_by_id(arg(0)).flatten() {
                Some(n) => opt(ctx.remember_node(&n), |_| "null".into()),
                None => return Err(format!("rememberNode: no node {}", arg(0))),
            },
            GetSupertypes => opt(ctx.get_supertypes(arg(0), arg(1)), |s| val(strings_json(&s))),
            GetSupertypeNodes => opt(ctx.get_supertype_nodes(arg(0)), |n| val(nodes_json(&n))),
            GetSuperclassNodes => opt(ctx.get_superclass_nodes(arg(0)), |n| val(nodes_json(&n))),
            GetNodeById => opt(ctx.get_node_by_id(arg(0)), |n| n.map_or("null".into(), |n| val(node_json(&n)))),
            GetImportMappings => opt(Some(ctx.get_import_mappings(arg(0), arg(1))), |list| {
                val(Json::Arr(
                    list.iter()
                        .map(|m| {
                            let mut o = vec![
                                ("localName".to_string(), str_json(&m.local_name)),
                                ("exportedName".to_string(), str_json(&m.exported_name)),
                                ("source".to_string(), str_json(&m.source)),
                                ("isDefault".to_string(), Json::Bool(m.is_default)),
                                ("isNamespace".to_string(), Json::Bool(m.is_namespace)),
                            ];
                            if let Some(p) = &m.resolved_path {
                                o.push(("resolvedPath".into(), str_json(p)));
                            }
                            Json::Obj(o)
                        })
                        .collect(),
                ))
            }),
            ResolveImport => {
                let r = ref_from_json(&json::parse(arg(0))?)?;
                opt(ctx.resolve_import(&r), |v| v.map_or("null".into(), |r| val(resolved_json(&r))))
            }
            IsOutOfRepoImport => opt(ctx.is_out_of_repo_import(arg(0), arg(1), arg(2)), |b| b.to_string()),
            ResolveModuleFile => opt(ctx.resolve_module_file(arg(0), arg(1), arg(2)), |s| s.map_or("null".into(), |s| val(str_json(&s)))),
            IsDeclaredPackage => opt(ctx.is_declared_package(arg(0), arg(1)), |b| b.to_string()),
            IsIndexedFile => opt(ctx.is_indexed_file(arg(0)), |b| b.to_string()),
            GetProjectAliases => opt(ctx.get_project_aliases(), |j| j.map_or("null".into(), |j| j.0.to_string())),
            GetNearestAliases => opt(ctx.get_nearest_aliases(arg(0)), |j| j.map_or("null".into(), |j| j.0.to_string())),
            GetPhpWebRoot => opt(ctx.get_php_web_root(arg(0)), |s| s.map_or("null".into(), |s| val(str_json(&s)))),
            GetGoPackageDir => {
                let from = a.get(1).map(String::as_str);
                opt(ctx.get_go_package_dir(arg(0), from), |s| s.map_or("null".into(), |s| val(str_json(&s))))
            }
            GetWorkspacePackages => opt(ctx.get_workspace_packages(), |j| j.map_or("null".into(), |j| j.0.to_string())),
            GetReExports => opt(ctx.get_re_exports(arg(0), arg(1)), |list| {
                use super::context::ReExport::*;
                val(Json::Arr(
                    list.iter()
                        .map(|r| match r {
                            Named { exported_name, original_name, source } => Json::Obj(vec![
                                ("kind".into(), str_json("named")),
                                ("exportedName".into(), str_json(exported_name)),
                                ("originalName".into(), str_json(original_name)),
                                ("source".into(), str_json(source)),
                            ]),
                            Wildcard { source } => Json::Obj(vec![("kind".into(), str_json("wildcard")), ("source".into(), str_json(source))]),
                            Namespace { exported_name, source } => Json::Obj(vec![
                                ("kind".into(), str_json("namespace")),
                                ("exportedName".into(), str_json(exported_name)),
                                ("source".into(), str_json(source)),
                            ]),
                        })
                        .collect(),
                ))
            }),
            ListDirectories => opt(ctx.list_directories(arg(0)), |s| val(strings_json(&s))),
            GetCppIncludeDirs => opt(ctx.get_cpp_include_dirs(), |s| val(strings_json(&s))),
            GetCargoCrates => opt(ctx.get_cargo_crates(), |pairs| {
                val(Json::Arr(pairs.iter().map(|(k, v)| Json::Arr(vec![str_json(k), str_json(v)])).collect()))
            }),
            GetCppIncludeNodes => opt(ctx.get_cpp_include_nodes(), |list| {
                val(Json::Arr(
                    list.iter()
                        .map(|n| {
                            Json::Obj(vec![
                                ("id".into(), str_json(&n.id)),
                                ("name".into(), str_json(&n.name)),
                                ("filePath".into(), str_json(&n.file_path)),
                                ("language".into(), str_json(&n.language)),
                                ("startLine".into(), Json::Num(n.start_line)),
                                ("startColumn".into(), Json::Num(n.start_column)),
                            ])
                        })
                        .collect(),
                ))
            }),
        };
        out.push(answer);
    }
    Ok(format!("[{}]", out.join(",")))
}
