//! Java's and Kotlin's branch of `resolveViaImport`
//! (src/resolution/import-resolver.ts), statement for statement:
//! `resolveJavaImportedReference`, `jvmImportedDeclarations`,
//! `kotlinFileFacadeMembers`, `jvmImportedMember`, `resolveJvmAlias`,
//! `pickClosestJvmCandidate`, `pickJvmDeclaration` and the Kotlin
//! Multiplatform helpers (`kmpSourceSet`, `kmpBuildTarget`, `KMP_JVM_TARGET`).
//!
//! The name matcher's `retargetSelfOverload` (a result crosses as JSON without
//! `original`, which is the run's reference; its answer the same way) and
//! `isKotlinExtensionInScope` (the node by its handle) are host helpers.
//!
//! Patterns, by hand: `/^\w+Kt$/`, `/(?:^|\/)src\/([^/]+)\//`,
//! `/(?:Main|(?:Unit|Instrumented|Device|Host)?Test)$/` (removed where it
//! matches: the leftmost alternative that ends the name), `KMP_JVM_TARGET`
//! (`/^(?:android|jvm|desktop)/`), `/android/i` (no `u`: only ASCII folds to
//! these letters), `/\./g`, `/\\/g`. `path.posix.basename` (the line names it).
//!
//! Lengths and the shared prefix of paths are counted in UTF-16 units, as the
//! reference counts them.

use super::context::{Helper, Mappings};
use super::import_lookup::imports_read_by;
use super::json::Json;
use super::node::Node;
use super::outcome::{Ref, Resolved};
use super::via_import::{node_arg, resolved_answer, Cx, X};
use crate::jspath::posix;
use crate::jsre::{JsRegex, JsText};
use std::rc::Rc;

const JVM_IMPORT_LANGUAGES: [&str; 2] = ["java", "kotlin"];
const JVM_IMPORT_TYPE_KINDS: [&str; 6] = ["class", "interface", "enum", "struct", "trait", "type_alias"];

fn units(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

/// `retargetSelfOverload({ original: ref, targetNodeId, confidence: 0.9, resolvedBy: 'import' }, ref, context)`.
fn retarget(cx: &Cx, id: &str) -> X<Option<Resolved>> {
    let arg = Json::Obj(vec![
        ("targetNodeId".into(), Json::Str(id.into())),
        ("confidence".into(), Json::Num(0.9)),
        ("resolvedBy".into(), Json::Str("import".into())),
    ])
    .to_text();
    let got = resolved_answer(cx.helper(Helper::RetargetSelfOverload, &arg)?)?;
    got.map(Some).ok_or_else(|| "retargetSelfOverload answered no result".into())
}

/// `/^\w+Kt$/`: word units only, at least one before `Kt`.
pub(crate) fn is_facade(s: &str) -> bool {
    s.len() >= 3 && s.ends_with("Kt") && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

/// `jvmImportedDeclarations(fqn, context)`.
fn jvm_imported_declarations(cx: &Cx, fqn: &str) -> Vec<Rc<Node>> {
    let parts: Vec<&str> = fqn.split('.').collect();
    for i in (1..parts.len()).rev() {
        let q = format!("{}::{}", parts[..i].join("."), parts[i..].join("::"));
        let found: Vec<Rc<Node>> = cx.ctx.get_nodes_by_qualified_name(&q).iter().filter(|n| JVM_IMPORT_LANGUAGES.contains(&n.language.as_str())).cloned().collect();
        if !found.is_empty() {
            return found;
        }
    }
    Vec::new()
}

/// `kotlinFileFacadeMembers(fqn, member, context)`.
fn kotlin_file_facade_members(cx: &Cx, fqn: &str, member: &str) -> X<Vec<Rc<Node>>> {
    let dot = fqn.rfind('.');
    let facade = match dot {
        Some(d) => &fqn[d + 1..],
        None => fqn,
    };
    let Some(dot) = dot.filter(|&d| d > 0) else { return Ok(Vec::new()) };
    if !is_facade(facade) {
        return Ok(Vec::new());
    }
    let file_name = format!("{}.kt", &facade[..facade.len() - 2]);
    let file_units = units(&file_name);
    Ok(cx
        .ctx
        .get_nodes_by_qualified_name(&format!("{}::{}", &fqn[..dot], member))
        .iter()
        .filter(|n| {
            n.language == "kotlin"
                && (n.kind == "function" || n.kind == "variable" || n.kind == "constant")
                && posix::basename(&units(&n.file_path.replace('\\', "/")), None) == file_units
        })
        .cloned()
        .collect())
}

/// `jvmImportedMember(owner, steps, ref, context)`.
fn jvm_imported_member(cx: &Cx, owner: &Rc<Node>, steps: &[&str]) -> X<Option<Rc<Node>>> {
    let r = cx.r;
    let built = |ty: &Rc<Node>| -> Rc<Node> {
        if r.language == "kotlin" {
            if let Some(m) = cx.ctx.get_nodes_by_qualified_name(&format!("{}::{}", ty.qualified_name, ty.name)).iter().find(|n| n.kind == "method" && n.file_path == ty.file_path) {
                return m.clone();
            }
        }
        ty.clone()
    };
    let mut current = owner.clone();
    for (i, segment) in steps.iter().enumerate() {
        let last = i == steps.len() - 1;
        if !last && (*segment == "INSTANCE" || *segment == "Companion") && current.language == "kotlin" && JVM_IMPORT_TYPE_KINDS.contains(&current.kind) {
            continue;
        }
        let members: Vec<Rc<Node>> =
            cx.ctx.get_nodes_by_qualified_name(&format!("{}::{}", current.qualified_name, segment)).iter().filter(|n| n.file_path == current.file_path).cloned().collect();
        if !last {
            let Some(nested) = members.iter().find(|n| JVM_IMPORT_TYPE_KINDS.contains(&n.kind)) else { return Ok(None) };
            current = nested.clone();
            continue;
        }
        if r.reference_kind != "calls" {
            return Ok(members.first().cloned());
        }
        if let Some(m) = members.iter().find(|n| n.kind == "method" || n.kind == "function") {
            return Ok(Some(m.clone()));
        }
        if let Some(t) = members.iter().find(|n| JVM_IMPORT_TYPE_KINDS.contains(&n.kind)) {
            return Ok(Some(built(t)));
        }
        let holder = current.clone();
        let mut extension: Option<Rc<Node>> = None;
        if r.language == "kotlin" && holder.language == "kotlin" {
            for n in cx.ctx.get_nodes_by_qualified_name(&format!("{}::{}", holder.name, segment)).iter() {
                if !(n.kind == "method" && n.language == "kotlin" && n.file_path == holder.file_path) {
                    continue;
                }
                // isKotlinExtensionInScope(n, ref, context): a host helper.
                match cx.helper(Helper::IsKotlinExtensionInScope, &node_arg(n).to_text())? {
                    Some(Json::Bool(true)) => {
                        extension = Some(n.clone());
                        break;
                    }
                    Some(Json::Bool(false)) => {}
                    _ => return Err("isKotlinExtensionInScope answered no boolean".into()),
                }
            }
        }
        return Ok(extension.or_else(|| members.first().cloned()));
    }
    Ok(Some(if r.reference_kind == "calls" && JVM_IMPORT_TYPE_KINDS.contains(&current.kind) { built(&current) } else { current }))
}

/// `pickClosestJvmCandidate(candidates, fromPath)`.
fn pick_closest_jvm_candidate(candidates: &[Rc<Node>], from_path: &str) -> Rc<Node> {
    let dirs = |p: &str| -> Vec<String> {
        let mut v: Vec<String> = p.split('/').map(str::to_string).collect();
        v.pop();
        v
    };
    let from_dirs = dirs(from_path);
    let shared_prefix = |p: &str| -> usize {
        let d = dirs(p);
        let mut shared = 0;
        for i in 0..from_dirs.len().min(d.len()) {
            if from_dirs[i] == d[i] {
                shared += 1;
            } else {
                break;
            }
        }
        shared
    };
    let is_expect = |n: &Node| n.decorators.as_ref().is_some_and(|d| d.iter().any(|x| x == "expect"));
    let mut best = candidates[0].clone();
    let mut best_prox = shared_prefix(&best.file_path);
    for c in candidates.iter().skip(1) {
        let prox = shared_prefix(&c.file_path);
        if prox > best_prox || (prox == best_prox && is_expect(c) && !is_expect(&best)) {
            best = c.clone();
            best_prox = prox;
        }
    }
    best
}

/// `kmpSourceSet(filePath)`: `/(?:^|\/)src\/([^/]+)\//.exec(filePath)?.[1] ?? null`.
fn kmp_source_set(file_path: &str) -> Option<&str> {
    let b = file_path.as_bytes();
    let at = |p: usize| -> Option<&str> {
        // `src/` at p, then a run with no `/`, then a `/`.
        if !file_path[p..].starts_with("src/") {
            return None;
        }
        let rest = &file_path[p + 4..];
        let end = rest.find('/')?;
        (end > 0).then(|| &rest[..end])
    };
    for p in 0..b.len() {
        if p == 0 {
            if let Some(s) = at(0) {
                return Some(s);
            }
        }
        if b[p] == b'/' {
            if let Some(s) = at(p + 1) {
                return Some(s);
            }
        }
    }
    None
}

/// `kmpBuildTarget(set)`: the source set's name without its `Main` or `…Test` ending.
fn kmp_build_target(set: &str) -> String {
    if let Some(s) = set.strip_suffix("Main") {
        return s.to_string();
    }
    for t in ["UnitTest", "InstrumentedTest", "DeviceTest", "HostTest", "Test"] {
        if let Some(s) = set.strip_suffix(t) {
            return s.to_string();
        }
    }
    set.to_string()
}

fn kmp_jvm_target(t: &str) -> bool {
    t.starts_with("android") || t.starts_with("jvm") || t.starts_with("desktop")
}

/// `pickJvmDeclaration(declarations, ref)`.
pub(crate) fn pick_jvm_declaration(declarations: &[Rc<Node>], r: &Ref) -> Rc<Node> {
    let actuals: Vec<Rc<Node>> = declarations.iter().filter(|n| n.decorators.as_ref().is_some_and(|d| d.iter().any(|x| x == "actual"))).cloned().collect();
    if actuals.is_empty() || actuals.len() == declarations.len() {
        return pick_closest_jvm_candidate(declarations, &r.file_path);
    }
    let set = kmp_source_set(&r.file_path);
    let target = set.map(kmp_build_target);
    let target_of = |n: &Node| kmp_build_target(kmp_source_set(&n.file_path).unwrap_or(""));
    if target.as_ref().is_some_and(|t| t.starts_with("common")) || (target.is_none() && r.language != "java") {
        return pick_closest_jvm_candidate(declarations, &r.file_path);
    }
    let own: Vec<Rc<Node>> = actuals.iter().filter(|n| Some(target_of(n)) == target).cloned().collect();
    if !own.is_empty() {
        return pick_closest_jvm_candidate(&own, &r.file_path);
    }
    if r.language == "java" || target.as_deref() == Some("main") || target.as_deref() == Some("test") {
        let jvm: Vec<Rc<Node>> = actuals.iter().filter(|n| kmp_jvm_target(&target_of(n))).cloned().collect();
        let android = r.file_path.to_ascii_lowercase().contains("android");
        let named: Vec<Rc<Node>> = jvm.iter().filter(|n| target_of(n).starts_with("android") == android).cloned().collect();
        let pool = if !named.is_empty() {
            named
        } else if !jvm.is_empty() {
            jvm
        } else {
            actuals
        };
        return pick_closest_jvm_candidate(&pool, &r.file_path);
    }
    let target = target.unwrap();
    let above: Vec<Rc<Node>> = actuals.iter().filter(|n| {
        let t = target_of(n);
        !t.is_empty() && target.starts_with(&t)
    }).cloned().collect();
    pick_closest_jvm_candidate(if !above.is_empty() { &above } else { declarations }, &r.file_path)
}

/// `inFile(node, file)`: the node's path ends with `file` and `.java` or `.kt`, at a folder's start.
fn in_file(n: &Node, file: &[u16]) -> bool {
    let fp: Vec<u16> = units(&n.file_path.replace('\\', "/"));
    [".java", ".kt"].iter().any(|ext| {
        let mut want = file.to_vec();
        want.extend(units(ext));
        fp.ends_with(&want) && (fp.len() == want.len() || fp[fp.len() - want.len() - 1] == b'/' as u16)
    })
}

thread_local! {
    /// `JAVA_NEW_QUALIFIED` (name-matcher.ts), compiled once per thread.
    static JAVA_NEW_QUALIFIED: Rc<JsRegex> = Rc::new(
        JsRegex::new(
            r"^new\s+(?:@[\w.]+(?:\([^)]*\))?\s+)*((?:[A-Za-z_$][\w$]*\s*\.\s*(?:@[\w.]+(?:\([^)]*\))?\s+)*)+)([A-Za-z_$][\w$]*)",
            "",
        )
        .expect("a pattern the port writes compiles"),
    );
}

/// Whether a Java construction writes a qualifier before its type's name, `new
/// Eval.Attribute(key)`, read from its `new` on the reference's line: the first
/// half of `javaNewOfProjectType` (name-matcher.ts), whose second half defers (#3722).
fn java_construction_qualified(cx: &Cx) -> bool {
    let r = cx.r;
    if r.language != "java" || r.reference_kind != "instantiates" {
        return false;
    }
    let simple = {
        let b = r.reference_name.as_bytes();
        !b.is_empty()
            && (b[0].is_ascii_alphabetic() || b[0] == b'_' || b[0] == b'$')
            && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'$')
    };
    if !simple || !r.column.is_finite() || r.column < 0.0 {
        return false;
    }
    let line = super::nm_core_b::file_line_at(cx.ctx, &r.file_path, r.line).unwrap_or_default();
    // `line.slice(column, column + 400)`.
    let from = (r.column as usize).min(line.len());
    let to = (from + 400).min(line.len());
    let text = &line[from..to];
    let m = JAVA_NEW_QUALIFIED.with(|re| re.find_at(&JsText::from_units(text), 0, false));
    match m.and_then(|m| m.get(2)) {
        Some((a, b)) => text[a..b] == units(&r.reference_name)[..],
        None => false,
    }
}

/// `resolveJavaImportedReference(ref, imports, context)`.
pub fn resolve_java_imported_reference(cx: &Cx, imports: &Mappings) -> X<Option<Resolved>> {
    let r = cx.r;
    if imports.is_empty() {
        return Ok(None);
    }
    let name = &r.reference_name;
    let mut construction_qualified: Option<bool> = None;
    for imp in imports_read_by(imports, name).iter() {
        let matches_bare = imp.local_name == *name;
        let matches_qualified = name.starts_with(&format!("{}.", imp.local_name));
        if !matches_bare && !matches_qualified {
            continue;
        }
        // `new Eval.Tag(n)` under `import x.Tag`: whether `Eval` is a project type there, so
        // that it says which `Tag` (`javaNewOfProjectType`), takes the name matcher's scope
        // reading, which is not ported: the reference answers (#3722).
        if matches_bare && *construction_qualified.get_or_insert_with(|| java_construction_qualified(cx)) {
            return Err("a qualified Java construction beside an import of its bare name (javaNewOfProjectType)".into());
        }
        let member_path: Vec<&str> = if matches_bare { Vec::new() } else { name[imp.local_name.len() + 1..].split('.').collect() };
        let named = jvm_imported_declarations(cx, &imp.source);
        let declarations: Vec<Rc<Node>> = named.iter().filter(|n| JVM_IMPORT_TYPE_KINDS.contains(&n.kind)).cloned().collect();
        let call_of_function = matches_bare && r.reference_kind == "calls" && named.iter().any(|n| n.kind == "function" || n.kind == "method");
        if !declarations.is_empty() && !call_of_function {
            let owner = if declarations.len() == 1 { declarations[0].clone() } else { pick_jvm_declaration(&declarations, r) };
            if let Some(target) = jvm_imported_member(cx, &owner, &member_path)? {
                return retarget(cx, &target.id);
            }
            continue;
        }
        if r.language == "java" && member_path.len() == 1 {
            let facade_members = kotlin_file_facade_members(cx, &imp.source, member_path[0])?;
            if !facade_members.is_empty() {
                let target = if facade_members.len() == 1 { facade_members[0].clone() } else { pick_closest_jvm_candidate(&facade_members, &r.file_path) };
                return retarget(cx, &target.id);
            }
        }
        let member_name = if matches_bare { imp.local_name.clone() } else { member_path.join(".") };
        let fqn_path = units(&imp.source.replace('.', "/"));
        let owner_path: Vec<u16> = match imp.source.rfind('.') {
            Some(k) => units(&imp.source[..k].replace('.', "/")),
            None => Vec::new(),
        };
        let candidates: Vec<Rc<Node>> = cx.ctx.get_nodes_by_name(&member_name).iter().filter(|n| JVM_IMPORT_LANGUAGES.contains(&n.language.as_str())).cloned().collect();
        let by_path = candidates
            .iter()
            .find(|n| in_file(n, &fqn_path))
            .or_else(|| if matches_bare && !owner_path.is_empty() { candidates.iter().find(|n| in_file(n, &owner_path)) } else { None });
        if let Some(b) = by_path {
            return retarget(cx, &b.id);
        }
    }
    Ok(None)
}

/// `resolveJvmAlias(ref, imports, context)`.
pub fn resolve_jvm_alias(cx: &Cx, imports: &Mappings) -> X<Option<Resolved>> {
    let r = cx.r;
    let name = &r.reference_name;
    let dot = name.find('.');
    let root = match dot {
        Some(d) => &name[..d],
        None => name.as_str(),
    };
    let Some(imp) = imports.iter().find(|m| m.local_name == root && m.local_name != m.exported_name) else { return Ok(None) };
    let parts: Vec<&str> = imp.source.split('.').collect();
    for i in (1..parts.len()).rev() {
        let q = format!("{}::{}", parts[..i].join("."), parts[i..].join("::"));
        let Some(target) = cx.ctx.get_nodes_by_qualified_name(&q).first().cloned() else { continue };
        let Some(d) = dot else { return Ok(Some(Resolved::new(&target.id, 0.9, "import"))) };
        let member = &name[d + 1..];
        if member.contains('.') {
            return Ok(None);
        }
        let found = cx.ctx.get_nodes_by_qualified_name(&format!("{}::{}", target.qualified_name, member)).first().cloned();
        return Ok(found.map(|f| Resolved::new(&f.id, 0.9, "import")));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kmp_names() {
        assert_eq!(kmp_source_set("lib/src/androidMain/kotlin/a/Util.kt"), Some("androidMain"));
        assert_eq!(kmp_source_set("src/commonMain/x.kt"), Some("commonMain"));
        assert_eq!(kmp_source_set("lib/srcx/a/b.kt"), None);
        assert_eq!(kmp_source_set("a/src//b.kt"), None);
        assert_eq!(kmp_build_target("androidUnitTest"), "android");
        assert_eq!(kmp_build_target("commonTest"), "common");
        assert_eq!(kmp_build_target("iosArm64Main"), "iosArm64");
        assert_eq!(kmp_build_target("jvm"), "jvm");
        assert!(is_facade("UtilsKt") && !is_facade("Kt") && !is_facade("A-Kt"));
    }
}
