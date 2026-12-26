//! Python's branch of `resolveViaImport` (src/resolution/import-resolver.ts),
//! statement for statement: `pythonImportsInScope`, `pythonBareImportsInScope`,
//! `resolvePythonModuleMember`, `pythonPackageBinds`,
//! `resolvePythonAbsoluteModule` and `pythonModuleFileNode`.
//!
//! The name matcher's `pythonReceiverBinding`, `pythonModuleImportKeys`,
//! `pythonFunctionImportKeys` and `pythonFunctionModuleAlias` are host helpers
//! (their answers cross as JSON: a binding as `"module"`, `"local"`,
//! `{"module":…}` or `{"source":…,"exportedName":…}`; a key set as its list
//! in the set's order; an alias as a string or `null`);
//! `isPythonFromImportModule` is ported (name_matcher.rs).
//!
//! Patterns, by hand: `/^[A-Za-z_]\w*$/` and `/(?:^|\/)__init__\.py$/`.

use super::ambient_modules::Want;
use super::context::{Helper, ImportMapping, Mappings};
use super::import_lookup::{python_member_imports, ImportList};
use super::json::Json;
use super::outcome::{Ref, Resolved};
use super::via_import::{truthy, Cx, X};
use super::via_import_exports::{find_exported_symbol, MemberAnswers};
use std::collections::HashSet;
use std::rc::Rc;

fn hit(id: &str, confidence: f64) -> Resolved {
    Resolved::new(id, confidence, "import")
}

fn is_ident(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && (b[0].is_ascii_alphabetic() || b[0] == b'_') && b[1..].iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_')
}

/// `pythonReceiverBinding`'s answer.
enum Binding {
    Module,
    Local,
    Of { source: String, exported_name: String },
    ModuleNamed(String),
}

fn receiver_binding(cx: &Cx, name: &str) -> X<Binding> {
    let v = cx.helper(Helper::PythonReceiverBinding, &Json::Str(name.into()).to_text())?.ok_or("pythonReceiverBinding answered undefined")?;
    Ok(match &v {
        Json::Str(s) if s == "module" => Binding::Module,
        Json::Str(s) if s == "local" => Binding::Local,
        Json::Obj(_) => match (v.get("module"), v.get("source"), v.get("exportedName")) {
            (Some(Json::Str(m)), _, _) => Binding::ModuleNamed(m.clone()),
            (None, Some(Json::Str(s)), Some(Json::Str(e))) => Binding::Of { source: s.clone(), exported_name: e.clone() },
            _ => return Err("pythonReceiverBinding answered an unknown shape".into()),
        },
        _ => return Err("pythonReceiverBinding answered an unknown shape".into()),
    })
}

fn key_set(cx: &Cx, h: Helper, name: &str, file_path: &str) -> X<HashSet<String>> {
    let arg = Json::Arr(vec![Json::Str(name.into()), Json::Str(file_path.into())]).to_text();
    let v = cx.helper(h, &arg)?.ok_or_else(|| format!("{} answered undefined", h.name()))?;
    v.strings().map(|l| l.into_iter().collect()).ok_or_else(|| format!("{} answered no list of strings", h.name()))
}

fn key_of(m: &ImportMapping) -> String {
    if m.is_namespace {
        format!("{}:*", m.source)
    } else {
        format!("{}:{}", m.source, m.exported_name)
    }
}

fn filtered(imports: &Mappings, keep: impl Fn(&ImportMapping) -> bool) -> Mappings {
    Rc::new(ImportList::new(imports.iter().filter(|m| keep(m)).cloned().collect()))
}

/// `pythonImportsInScope(ref, imports, context)` (the very list when nothing changes).
pub fn python_imports_in_scope(cx: &Cx, r: &Ref, imports: Mappings) -> X<Mappings> {
    if r.language != "python" || r.reference_kind == "imports" {
        return Ok(imports);
    }
    let name = &r.reference_name;
    let dot = name.find('.');
    if dot.is_none() && is_ident(name) {
        return python_bare_imports_in_scope(cx, r, imports);
    }
    let Some(dot) = dot.filter(|&d| d > 0) else { return Ok(imports) };
    let receiver = &name[..dot];
    let binds = |m: &ImportMapping| -> bool {
        m.local_name == receiver
            || (m.is_namespace && m.source.split('.').next() == Some(receiver) && Some(m.local_name.as_str()) == m.source.split('.').next_back())
    };
    if !imports.iter().any(binds) {
        return Ok(imports);
    }
    let binding = receiver_binding(cx, receiver)?;
    match binding {
        Binding::Module => {
            let keys: HashSet<String> = imports.iter().filter(|m| binds(m)).map(key_of).collect();
            if keys.len() < 2 {
                return Ok(imports);
            }
            let module_level = key_set(cx, Helper::PythonModuleImportKeys, receiver, &r.file_path)?;
            let kept = filtered(&imports, |m| !binds(m) || m.is_namespace || module_level.contains(&key_of(m)));
            Ok(if kept.iter().any(binds) { kept } else { imports })
        }
        Binding::Local => Ok(filtered(&imports, |m| !binds(m))),
        Binding::ModuleNamed(module) => Ok(filtered(&imports, |m| {
            if !binds(m) {
                return true;
            }
            m.is_namespace && (if m.local_name == receiver { m.source.as_str() } else { receiver }) == module
        })),
        Binding::Of { source, exported_name } => Ok(filtered(&imports, |m| {
            if !binds(m) {
                return true;
            }
            !m.is_namespace && m.source == source && m.exported_name == exported_name
        })),
    }
}

/// `pythonBareImportsInScope(ref, imports, context)`.
fn python_bare_imports_in_scope(cx: &Cx, r: &Ref, imports: Mappings) -> X<Mappings> {
    let name = r.reference_name.as_str();
    let binds = |m: &ImportMapping| m.local_name == name;
    if !imports.iter().any(binds) {
        return Ok(imports);
    }
    let local = key_set(cx, Helper::PythonFunctionImportKeys, name, &r.file_path)?;
    if local.is_empty() {
        return Ok(imports);
    }
    match receiver_binding(cx, name)? {
        Binding::Module => {
            let module_level = key_set(cx, Helper::PythonModuleImportKeys, name, &r.file_path)?;
            Ok(filtered(&imports, |m| !binds(m) || module_level.contains(&key_of(m)) || !local.contains(&key_of(m))))
        }
        Binding::Local | Binding::ModuleNamed(_) => Ok(imports),
        Binding::Of { source, exported_name } => {
            Ok(filtered(&imports, |m| !binds(m) || (!m.is_namespace && m.source == source && m.exported_name == exported_name)))
        }
    }
}

fn plain(name: &str) -> Want {
    Want { is_default: false, is_namespace: false, exported_name: name.into(), member_name: None }
}

/// `resolvePythonModuleMember(ref, imports, context)`.
pub fn resolve_python_module_member(cx: &Cx, imports: &Mappings) -> X<Option<Resolved>> {
    let r = cx.r;
    let name = &r.reference_name;
    let Some(dot) = name.find('.').filter(|&d| d > 0) else { return Ok(None) };
    let receiver = &name[..dot];
    let member = name[dot + 1..].split('.').next().unwrap();
    if member.is_empty() {
        return Ok(None);
    }
    let local = match cx.helper(Helper::PythonFunctionModuleAlias, &Json::Str(receiver.into()).to_text())? {
        Some(Json::Str(s)) => Some(s),
        Some(Json::Null) => None,
        _ => return Err("pythonFunctionModuleAlias answered neither a string nor null".into()),
    };
    if let Some(local) = truthy(local) {
        // An undotted alias is a module on the file's own `sys.path`, whose
        // longer calls the reference follows (`pythonCalledThrough`).
        if !local.contains('.') && r.reference_kind == "calls" && name[dot + 1..].contains('.') {
            return Err("a call through a module on the file's own sys.path".into());
        }
        let local_path = truthy(cx.rip(&local, &r.file_path, &r.language)?);
        let target = match local_path {
            Some(p) if p != r.file_path => find_exported_symbol(cx, &p, &plain(member), "python", &mut HashSet::new(), 0, MemberAnswers::After)?,
            _ => None,
        };
        return Ok(target.map(|t| hit(&t.id, 0.85)));
    }
    for imp in python_member_imports(imports, receiver, name).iter() {
        let last = imp.source.split('.').next_back().unwrap_or("");
        let spelled_out = imp.is_namespace && imp.local_name == last && imp.source.contains('.') && name.starts_with(&format!("{}.", imp.source));
        if imp.local_name != receiver && !spelled_out {
            continue;
        }
        let module_name = if imp.exported_name == "*" { &imp.local_name } else { &imp.exported_name };
        let mut module_path = if imp.is_namespace {
            imp.source.clone()
        } else if imp.source.ends_with('.') {
            format!("{}{}", imp.source, module_name)
        } else {
            format!("{}.{}", imp.source, module_name)
        };
        // `ref.referenceName.substring(spelledOut ? imp.source.length + 1 : dotIdx + 1)`
        let from = if spelled_out { imp.source.len() + 1 } else { dot + 1 };
        let mut rest: Vec<String> = name.get(from..).unwrap_or("").split('.').map(str::to_string).collect();
        if !imp.is_namespace && python_package_binds(cx, imp, &r.file_path)? {
            continue;
        }
        let Some(mut resolved_path) = truthy(cx.rip(&module_path, &r.file_path, &r.language)?) else { continue };
        if resolved_path == r.file_path {
            continue;
        }
        if r.reference_kind == "calls" && rest.len() > 1 {
            while rest.len() > 1 {
                let Some(sub) = truthy(cx.rip(&format!("{}.{}", module_path, rest[0]), &r.file_path, &r.language)?) else { break };
                module_path = format!("{}.{}", module_path, rest.remove(0));
                resolved_path = sub;
            }
            let head = find_exported_symbol(cx, &resolved_path, &plain(&rest[0]), "python", &mut HashSet::new(), 0, MemberAnswers::After)?;
            let target = if rest.len() == 1 {
                head.filter(|h| h.kind == "function" || h.kind == "class")
            } else if rest.len() == 2 && head.as_ref().is_some_and(|h| h.kind == "class") {
                let head = head.unwrap();
                let want = format!("{}::{}", head.qualified_name, rest[1]);
                cx.ctx.get_nodes_in_file(&head.file_path).iter().find(|n| n.kind == "method" && n.name == rest[1] && n.qualified_name == want).cloned()
            } else {
                None
            };
            if let Some(t) = target {
                return Ok(Some(hit(&t.id, 0.85)));
            }
            continue;
        }
        if let Some(t) = find_exported_symbol(cx, &resolved_path, &plain(&rest[0]), "python", &mut HashSet::new(), 0, MemberAnswers::After)? {
            return Ok(Some(hit(&t.id, 0.85)));
        }
    }
    Ok(None)
}

/// `/(?:^|\/)__init__\.py$/.test(p)`.
fn is_package_init(p: &str) -> bool {
    p == "__init__.py" || p.ends_with("/__init__.py")
}

/// `pythonPackageBinds(imp, fromFile, context)`.
pub fn python_package_binds(cx: &Cx, imp: &ImportMapping, from_file: &str) -> X<bool> {
    if imp.is_namespace || imp.exported_name == "*" {
        return Ok(false);
    }
    let Some(package_file) = truthy(cx.rip(&imp.source, from_file, "python")?) else { return Ok(false) };
    if !is_package_init(&package_file) {
        return Ok(false);
    }
    Ok(find_exported_symbol(cx, &package_file, &plain(&imp.exported_name), "python", &mut HashSet::new(), 0, MemberAnswers::After)?.is_some())
}

/// `resolvePythonAbsoluteModule(ref, context)`.
pub fn resolve_python_absolute_module(cx: &Cx) -> X<Option<Resolved>> {
    let r = cx.r;
    if r.reference_kind != "imports" {
        return Ok(None);
    }
    if !r.reference_name.contains('.') && !super::name_matcher::is_python_from_import_module(cx.ctx, r) {
        return Ok(None);
    }
    // pythonModuleFileNode(ref.referenceName, ref.filePath, context)
    let Some(file) = truthy(cx.rip(&r.reference_name, &r.file_path, "python")?) else { return Ok(None) };
    if file == r.file_path {
        return Ok(None);
    }
    Ok(cx.ctx.get_nodes_in_file(&file).iter().find(|n| n.kind == "file").map(|n| hit(&n.id, 0.9)))
}
