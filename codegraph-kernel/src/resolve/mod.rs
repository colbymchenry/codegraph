//! Resolution in the kernel: the functions of `src/resolution/` ported one by
//! one, each answering for its TypeScript reference through the route
//! (`src/resolution/kernel-route.ts`). See docs/design/kernel-resolution.md.
//!
//! - `context.rs`: the seam, `trait Context` (the 42 members of
//!   `ResolutionContext`), and its two backends: `js_context.rs` (callbacks
//!   into the resolver's own context, answers kept per resolver, epoch,
//!   generation and view) and `data_context.rs` (data, for tests).
//! - `outcome.rs`: the reference handed over (`Ref`) and the answer's record.
//! - `node.rs`: the packed node list.
//! - The ported functions, one module per reference module, registered in
//!   `RESOLVE` by the reference's name.

// The seam is the whole of `ResolutionContext`; the functions ported so far
// read a few of its members. What no port reads yet is kept, not trimmed.
#![allow(dead_code)]

pub mod context;
pub mod cpp_constructor;
pub mod cpp_raw_strings;
pub mod data_context;
pub mod js;
pub mod js_context;
pub mod js_super_calls;
pub mod json;
pub mod jsx_code;
pub mod node;
pub mod outcome;
pub mod probe;
pub mod shopify_themes;
pub mod strip;

// The lookup leaves (nodes-around.ts, synth-utils.ts, import-lookup.ts,
// object-members.ts, js-builtins.ts): what almost every function asks of a file.
pub mod import_lookup;
pub mod js_builtins;
pub mod nodes_around;
pub mod object_members;
pub mod synth_utils;

// resolveImportPath (RES-3): the import resolver's path resolution, Node's
// `path` (`crate::jspath`), the module configuration and Python's module index.
pub mod import_path;
pub mod jsonc;
pub mod module_config;
pub mod python_modules;

// Import mappings and re-exports (import-resolver.ts: extractImportMappings,
// extractReExports): leaves a later port reaches through the context.
pub mod import_mappings;

// Rust's module system, part one: the leaves of name-matcher.ts and cargo-workspace.ts.
pub mod rust_modules;

// Rust scopes (rust-scopes.ts, RES-7): a Rust file read into its scopes and bindings, the leaf
// the name matcher's Rust rules read; a later port calls it from Rust.
pub mod rust_scopes;

// The name matcher's shared predicates, second half (name-matcher.ts: the predicates and small matchers of its second half).
pub mod nm_core_b;

// resolveViaImport (RES-5): a reference through the imports of its file, with
// what a module exports, Python's and the JVM's branches, the repository's own
// `declare module` blocks, Dart's directive URIs, `isTestFile` and the three
// small functions of the name matcher it calls.
pub mod ambient_modules;
pub mod dart_libraries;
pub mod name_matcher;
pub mod test_paths;
pub mod via_import;
pub mod via_import_exports;
pub mod via_import_jvm;
pub mod via_import_python;
pub mod via_import_steps;

// Dart's local scopes (dart-local-scope.ts: readScopes, gateDartLocal's decision,
// isDartLocallyBound, nameColumn): leaves a later port calls with a file's text and lines.
pub mod dart_local_scope;
pub mod go_scopes;
// goTypePositionTarget (name-matcher.ts): the Go type position gate, with the closure it calls.
pub mod go_type_positions;
pub mod head_supertypes;
pub mod named_supertypes;

// The seam gates: type-parameters.ts, override-parameters.ts,
// python-overloads.ts and swift-type-visibility.ts, with the gate form of the
// route (`seam_gates.rs`: a function of a resolved result).
pub mod override_parameters;
pub mod python_overloads;
pub mod seam_gates;
pub mod swift_type_visibility;
pub mod type_parameters;
// Pascal's scope rules (pascal-scope.ts): the paren-less names, the
// System unit's names, `inherited`, nested routines, helpers, `with` subjects
// and the result gate; its readers of a text and its patterns by hand.
pub mod pascal_fast;
pub mod pascal_scope;
pub mod pascal_steps;
pub mod pascal_text;
pub mod pascal_with;
// The rest of import-resolver.ts the resolver calls: the matchers `resolveJvmImport`,
// `resolvePhpImportedStaticCall`, `resolvePhpQualifiedClassRef`, `resolveTsQualifiedTypeRef`; the
// JSON form's functions; Python's sync scopes.
pub mod import_rest;
pub mod import_rest_python;
pub mod bare_calls;

pub mod ruby_ancestry;

use context::Context;
use outcome::{Outcome, Ref};

/// The functions this binary answers, by the reference's name, in the order
/// `resolveRun` numbers them (`contractInfo().resolve`). Append only within
/// one binary's life; the route numbers them by this list, not by its own.
pub const RESOLVE: [&str; 33] = [
    "isCppConstructorRef",
    "matchCppConstructor",
    "matchShopifyThemeFile",
    "isJsSuperCallSite",
    "matchJsSuperCall",
    "resolveImportPath",
    "resolveViaImport",
    // The seam gates (the gate form) and a call through a Swift type path.
    "gateTypeParameter",
    "preferPythonImplementation",
    "gateSwiftTypeTarget",
    "resolveSwiftTypePathCall",
    // pascal-scope.ts
    "isPascalParenlessRef",
    "matchPascalParenlessRef",
    "isPascalSystemCall",
    "matchPascalSystemCall",
    "isPascalInheritedCall",
    "matchPascalInheritedCall",
    "matchPascalNestedCall",
    "matchPascalHelperCall",
    // pascal-scope.ts: the result gate (the gate form).
    "gatePascalCall",
    // The rest of the import resolver (import_rest.rs, import_rest_python.rs).
    "resolveJvmImport",
    "resolvePhpImportedStaticCall",
    "resolvePhpQualifiedClassRef",
    "resolveTsQualifiedTypeRef",
    "reachesAmbientModule",
    "isBoundToOutOfRepoImport",
    "importBindingTail",
    "moduleDefaultExport",
    "pythonRootFingerprint",
    "pythonReopenScope",
    "pythonScriptModuleScope",
    "pythonPackageImporters",
    // name-matcher.ts: the Go type position gate (the gate form).
    "goTypePositionTarget",
];

/// The functions of `RESOLVE` that take strings, not a reference
/// (`routedStrings` in kernel-route.ts; `resolveRunStrings`): a function of up
/// to three strings and a context that answers a string or null.
pub const STRING_FORM: [&str; 1] = ["resolveImportPath"];

/// The functions of `RESOLVE` that take a resolved result too (`routedGate` in
/// kernel-route.ts; `resolveRunGate`): a gate of the result another step
/// resolved, answering a `seam_gates::GateOutcome`.
pub const GATE_FORM: [&str; 5] = ["gateTypeParameter", "preferPythonImplementation", "gateSwiftTypeTarget", "gatePascalCall", "goTypePositionTarget"];

/// Run the gate `RESOLVE[id]` on the result `input` for reference `r`. Each
/// gate refuses as its reference does first (a result that is not null reaches
/// it: the route keeps a null back).
pub fn run_gate(id: u32, input: &seam_gates::GateInput, r: &Ref, context: &dyn Context) -> seam_gates::GateOutcome {
    use seam_gates::GateOutcome;
    match RESOLVE.get(id as usize).copied() {
        Some("gateTypeParameter") => type_parameters::gate_type_parameter(input, r, context),
        Some("preferPythonImplementation") => {
            if r.language != "python" {
                return GateOutcome::Keep;
            }
            python_overloads::prefer_python_implementation(input, context)
        }
        Some("gateSwiftTypeTarget") => {
            if r.language != "swift" || r.reference_kind == "imports" {
                return GateOutcome::Keep;
            }
            swift_type_visibility::gate_swift_type_target(input, r, context)
        }
        // pascal-scope.ts
        Some("gatePascalCall") => pascal_steps::gate_outcome(input, r, context),
        // name-matcher.ts: the Go type position gate.
        Some("goTypePositionTarget") => go_type_positions::gate_go_type_position(input, r, context),
        _ => GateOutcome::Defer(format!("no gate {id}")),
    }
}

/// `run_gate` under the guards of `guarded_run`.
pub fn guarded_run_gate(id: u32, input: &seam_gates::GateInput, r: &Ref, context: &dyn Context) -> Result<seam_gates::GateOutcome, String> {
    crate::panic_guard::catch(|| crate::stack::run_guarded(0, || Ok(run_gate(id, input, r, context))))
}

/// The languages `resolveImportPath`'s gate passes (`LANGUAGES` of types.ts):
/// any other string would index `EXTENSION_RESOLUTION` with a name such as
/// `constructor`, which the reference reads from `Object.prototype`.
pub const KNOWN_LANGUAGES: [&str; 44] = [
    "typescript", "javascript", "tsx", "jsx", "arkts", "python", "go", "rust", "java", "c", "cpp", "csharp", "razor", "php", "ruby", "swift",
    "kotlin", "dart", "svelte", "vue", "astro", "liquid", "pascal", "scala", "lua", "luau", "objc", "r", "solidity", "nix", "yaml", "twig", "xml",
    "properties", "cfml", "cfscript", "cfquery", "cobol", "vbnet", "gdscript", "godot_resource", "erlang", "terraform", "unknown",
];

/// The functions of `RESOLVE` of the JSON form (the rest of the import resolver; `routedJson` in
/// kernel-route.ts, `resolveRunJson`): arguments past the reference and the
/// context as a JSON list, the answer as JSON (`undefined` apart). The first
/// four are handed the reference (`withRef`), the others none.
pub const JSON_FORM: [&str; 8] = [
    "reachesAmbientModule", "isBoundToOutOfRepoImport", "importBindingTail", "moduleDefaultExport",
    "pythonRootFingerprint", "pythonReopenScope", "pythonScriptModuleScope", "pythonPackageImporters",
];

/// What a JSON-form function answers.
pub enum JsonOutcome {
    /// The answer as JSON; `None` is `undefined`.
    Value(Option<json::Json>),
    Defer(String),
}

/// Run the JSON-form function `RESOLVE[id]` for reference `r` (a probe for a
/// function of no reference) with `args` on `context`.
pub fn run_json(id: u32, r: &Ref, args: &json::Json, context: &dyn Context) -> JsonOutcome {
    match RESOLVE.get(id as usize).copied() {
        Some(name) if JSON_FORM.contains(&name) => match import_rest::run_json(name, r, args, context) {
            Ok(v) => JsonOutcome::Value(v),
            Err(why) => JsonOutcome::Defer(why),
        },
        _ => JsonOutcome::Defer(format!("no JSON-form function {id}")),
    }
}

/// `run_json` under the guards of `guarded_run`.
pub fn guarded_run_json(id: u32, r: &Ref, args: &json::Json, context: &dyn Context) -> Result<JsonOutcome, String> {
    crate::panic_guard::catch(|| crate::stack::run_guarded(0, || Ok(run_json(id, r, args, context))))
}

/// The record of a JSON-form answer: a tag (0 a value, 1 `undefined`, 5
/// defer), the value's JSON or the reason (u32 length + UTF-8), then the
/// effects as `encode_strings` writes them.
pub fn encode_json(outcome: &JsonOutcome, effects: &[(context::Member, String)]) -> Vec<u8> {
    let mut out = Vec::new();
    let s = |out: &mut Vec<u8>, t: &str| {
        out.extend_from_slice(&(t.len() as u32).to_le_bytes());
        out.extend_from_slice(t.as_bytes());
    };
    let defer = matches!(outcome, JsonOutcome::Defer(_));
    match outcome {
        JsonOutcome::Value(Some(v)) => {
            out.push(0);
            s(&mut out, &v.to_text());
        }
        JsonOutcome::Value(None) => {
            out.push(1);
            s(&mut out, "");
        }
        JsonOutcome::Defer(why) => {
            out.push(5);
            s(&mut out, why);
        }
    }
    let effects: &[(context::Member, String)] = if defer { &[] } else { effects };
    out.extend_from_slice(&(effects.len() as u32).to_le_bytes());
    for (m, arg) in effects {
        out.push(*m as u8);
        s(&mut out, arg);
    }
    out
}

/// What a string-form function answers: a string, null, or why it defers.
pub enum StringOutcome {
    Str(String),
    Null,
    Defer(String),
}

/// Run the string-form function `RESOLVE[id]` on `(a, b, c)` and `context`.
pub fn run_strings(id: u32, a: &str, b: &str, c: &str, context: &dyn Context) -> StringOutcome {
    match RESOLVE.get(id as usize).copied() {
        Some("resolveImportPath") => match import_path::resolve_import_path(context, a, b, c) {
            Ok(Some(s)) => StringOutcome::Str(s),
            Ok(None) => StringOutcome::Null,
            Err(why) => StringOutcome::Defer(why),
        },
        _ => StringOutcome::Defer(format!("no string-form function {id}")),
    }
}

/// `run_strings` under the guards of `guarded_run`.
pub fn guarded_run_strings(id: u32, a: &str, b: &str, c: &str, context: &dyn Context) -> Result<StringOutcome, String> {
    crate::panic_guard::catch(|| crate::stack::run_guarded(0, || Ok(run_strings(id, a, b, c, context))))
}

/// The record of a string-form answer: a tag (0 null, 1 a string, 5 defer),
/// the string or the reason (u32 length + UTF-8), then the effects: a u32
/// count, each a member's index (u8) and its argument (u32 length + UTF-8).
pub fn encode_strings(outcome: &StringOutcome, effects: &[(context::Member, String)]) -> Vec<u8> {
    let mut out = Vec::new();
    let s = |out: &mut Vec<u8>, t: &str| {
        out.extend_from_slice(&(t.len() as u32).to_le_bytes());
        out.extend_from_slice(t.as_bytes());
    };
    match outcome {
        StringOutcome::Null => {
            out.push(0);
            s(&mut out, "");
        }
        StringOutcome::Str(v) => {
            out.push(1);
            s(&mut out, v);
        }
        StringOutcome::Defer(why) => {
            out.push(5);
            s(&mut out, why);
        }
    }
    let effects: &[(context::Member, String)] = if matches!(outcome, StringOutcome::Defer(_)) { &[] } else { effects };
    out.extend_from_slice(&(effects.len() as u32).to_le_bytes());
    for (m, arg) in effects {
        out.push(*m as u8);
        s(&mut out, arg);
    }
    out
}

/// Run the function `RESOLVE[id]` for reference `r` on `context`.
pub fn run(id: u32, r: &Ref, context: &dyn Context) -> Outcome {
    match RESOLVE.get(id as usize).copied() {
        Some("isCppConstructorRef") => Outcome::Bool(cpp_constructor::is_cpp_constructor_ref(r)),
        Some("matchCppConstructor") => cpp_constructor::match_cpp_constructor(r, context),
        Some("matchShopifyThemeFile") => shopify_themes::match_shopify_theme_file(r, context),
        Some("isJsSuperCallSite") => Outcome::Bool(js_super_calls::is_js_super_call_site(r, context)),
        Some("matchJsSuperCall") => js_super_calls::match_js_super_call(r, context),
        Some("resolveViaImport") => via_import::resolve_via_import(r, context),
        Some("resolveSwiftTypePathCall") => swift_type_visibility::resolve_swift_type_path_call(r, context),
        // A gate is run by `run_gate`, with the result it gates.
        Some(name) if GATE_FORM.contains(&name) => Outcome::Defer(format!("{name} is a gate")),
        // pascal-scope.ts
        Some(
            name @ ("isPascalParenlessRef" | "matchPascalParenlessRef" | "isPascalSystemCall" | "matchPascalSystemCall" | "isPascalInheritedCall"
            | "matchPascalInheritedCall" | "matchPascalNestedCall" | "matchPascalHelperCall"),
        ) => pascal_scope::run(name, r, context),
        // The rest of the import resolver: its matchers.
        Some(name @ ("resolveJvmImport" | "resolvePhpImportedStaticCall" | "resolvePhpQualifiedClassRef" | "resolveTsQualifiedTypeRef")) => {
            import_rest::run_matcher(name, r, context)
        }
        // A string-form function is run by `run_strings`, never on a reference.
        _ => Outcome::Defer(format!("no function {id}")),
    }
}

/// `run` under `extract_file`'s guards: a panic is an error, not the end of
/// the process; the stack guard is armed (a recursive port uses `stack_guard!`).
pub fn guarded_run(id: u32, r: &Ref, context: &dyn Context) -> Result<Outcome, String> {
    crate::panic_guard::catch(|| crate::stack::run_guarded(0, || Ok(run(id, r, context))))
}

/// Test support: one helper of a port alone, on a text, its answer as JSON,
/// for the differential tests against the TypeScript function.
pub fn debug_step(name: &str, text: &str, arg: &str) -> Result<String, String> {
    use json::Json;
    // A module's own steps, one line a module (`None`: not a name it knows).
    if let Some(out) = ruby_ancestry::debug_step(name, text, arg) { return out; }
    if let Some(out) = named_supertypes::debug_step(name, text, arg) { return out; }
    if let Some(out) = strip::debug_step(name, text, arg) { return out; }
    if let Some(out) = jsx_code::debug_step(name, text, arg) { return out; }
    if let Some(out) = cpp_raw_strings::debug_step(name, text, arg) { return out; }
    // Rust's module system, part one: its steps take `json:rustModules` before python_modules, which takes every `json:` name.
    if let Some(out) = rust_modules::debug_step(name, text, arg) { return out; }
    // The name matcher's shared core, part 1b (json:nmCoreB takes every case before python_modules).
    // The name matcher's shared predicates, second half (json:nmCoreB takes every case before python_modules).
    if let Some(out) = nm_core_b::debug_step(name, text, arg) { return out; }
    // The seam gates' readers (before python_modules, which takes every `json:` name it is handed).
    if let Some(out) = type_parameters::debug_step(name, text, arg) { return out; }
    if let Some(out) = override_parameters::debug_step(name, text, arg) { return out; }
    if let Some(out) = python_overloads::debug_step(name, text, arg) { return out; }
    if let Some(out) = swift_type_visibility::debug_step(name, text, arg) { return out; }
    if let Some(out) = python_modules::debug_step(name, &js::units(text), arg) { return out; }
    if let Some(out) = via_import_steps::debug_step(name, text, arg) { return out; }
    if let Some(out) = import_rest::debug_step(name, text, arg) { return out; }
    let units = js::units(text);
    match name {
        "splitLines" => {
            let lines: Result<Vec<Json>, String> =
                js_super_calls::split_lines(&units).iter().map(|l| String::from_utf16(l).map(Json::Str).map_err(|_| "a lone surrogate".into())).collect();
            Ok(Json::Arr(lines?).to_text())
        }
        "importPathTables" => Ok(import_path::debug_tables()),
        "shopifyThemeRoot" => {
            // `arg`: the paths that exist, NUL-joined.
            let exists: Vec<&str> = arg.split('\0').collect();
            Ok(match shopify_themes::shopify_theme_root(text, |p| exists.contains(&p)) {
                Some(root) => Json::Str(root).to_text(),
                None => "null".into(),
            })
        }
        "outcomeRecord" => {
            // `text`: a result as JSON (`metadata` as [[key, value], …], a value
            // `{"undefined": true}` for `undefined`); the record, in hex.
            let j = json::parse(text)?;
            let meta = |m: Option<&Json>| -> Option<outcome::Metadata> {
                m.and_then(Json::as_arr).map(|pairs| {
                    pairs
                        .iter()
                        .map(|p| {
                            let p = p.as_arr().unwrap();
                            let v = &p[1];
                            (p[0].as_str().unwrap().to_string(), if v.get("undefined").is_some() { None } else { Some(v.clone()) })
                        })
                        .collect()
                })
            };
            let mut r = outcome::Resolved::new(
                j.get("targetNodeId").and_then(Json::as_str).ok_or("no targetNodeId")?,
                j.get("confidence").and_then(Json::as_f64).ok_or("no confidence")?,
                outcome::RESOLVED_BY.iter().copied().find(|x| Some(*x) == j.get("resolvedBy").and_then(Json::as_str)).ok_or("no resolvedBy")?,
            );
            r.edge_kind = j.get("edgeKind").and_then(Json::as_str).and_then(|k| crate::buffers::EDGE_KINDS.iter().copied().find(|x| *x == k));
            r.by_name = j.get("byName").and_then(Json::as_bool);
            r.metadata = meta(j.get("metadata"));
            r.also_targets = j.get("alsoTargets").and_then(Json::as_arr).map(|list| {
                list.iter()
                    .map(|t| outcome::AlsoTarget { target_node_id: t.get("targetNodeId").and_then(Json::as_str).unwrap().to_string(), metadata: meta(t.get("metadata")) })
                    .collect()
            });
            let writes: Vec<(String, Json)> = match arg {
                "" => Vec::new(),
                w => vec![("nameTail".to_string(), Json::Str(w.to_string()))],
            };
            Ok(outcome::encode(&Outcome::Resolved(r), &writes).iter().map(|b| format!("{b:02x}")).collect())
        }
        _ => Err(format!("no step {name}")),
    }
}

/// Test support: one step of a ported module on data that is not a text
/// (`debugResolveLookup`): a packed node list, import mappings as JSON, or a
/// text as UTF-16 units with its own framing. Each module answers its own
/// steps (`debug_step` in it, `None` for a name not its own); one line per module.
pub fn debug_step_on(name: &str, data: &[u8], arg: &str) -> Result<String, String> {
    if let Some(r) = nodes_around::debug_step(name, data, arg) {
        return r;
    }
    if let Some(r) = synth_utils::debug_step(name, data, arg) {
        return r;
    }
    if let Some(r) = import_lookup::debug_step(name, data, arg) {
        return r;
    }
    if let Some(r) = object_members::debug_step(name, data, arg) {
        return r;
    }
    if let Some(r) = js_builtins::debug_step(name, data, arg) {
        return r;
    }
    if let Some(r) = import_mappings::debug_step(name, data, arg) {
        return r;
    }
    // Rust scopes (RES-7).
    if let Some(r) = rust_scopes::debug_step(name, data, arg) {
        return r;
    }
    if let Some(r) = dart_local_scope::debug_step(name, data, arg) {
        return r;
    }
    if let Some(r) = head_supertypes::debug_step(name, data, arg) {
        return r;
    }
    if let Some(r) = named_supertypes::debug_step_on(name, data, arg) {
        return r;
    }
    if let Some(r) = pascal_steps::debug_step(name, data, arg) {
        return r;
    }
    if let Some(r) = go_scopes::debug_step(name, data, arg) {
        return r;
    }
    if let Some(r) = bare_calls::debug_step(name, data, arg) {
        return r;
    }
    if name == "indexBytes" {
        // The bytes of the indexes alive on the calling thread.
        return Ok(js_context::index_bytes().to_string());
    }
    Err(format!("no step {name}"))
}

#[cfg(test)]
mod tests {
    use super::data_context::{ref_from_json, DataContext};
    use super::json::{self, Json};
    use super::outcome::{Outcome, Resolved, RESOLVED_BY};
    use super::*;

    /// The cases the TypeScript suite shares (`__tests__/fixtures/kernel-resolve/cases.json`):
    /// each expectation was produced by running the reference function on the
    /// case, and the TypeScript suite checks it still is.
    const CASES: &str = include_str!("../../../__tests__/fixtures/kernel-resolve/cases.json");

    pub fn expected_outcome(j: &Json) -> Outcome {
        match j.get("outcome").and_then(Json::as_str).unwrap() {
            "undefined" => Outcome::NotMine,
            "null" => Outcome::Stop,
            "true" => Outcome::Bool(true),
            "false" => Outcome::Bool(false),
            "result" => {
                let r = j.get("result").unwrap();
                let by = r.get("resolvedBy").and_then(Json::as_str).unwrap();
                let mut out = Resolved::new(
                    r.get("targetNodeId").and_then(Json::as_str).unwrap(),
                    r.get("confidence").and_then(Json::as_f64).unwrap(),
                    RESOLVED_BY.iter().copied().find(|x| *x == by).unwrap(),
                );
                // `edgeKind` and `metadata` (pascal-scope.ts).
                out.edge_kind = r.get("edgeKind").and_then(Json::as_str).map(|k| crate::buffers::EDGE_KINDS.iter().copied().find(|x| *x == k).unwrap());
                out.metadata = match r.get("metadata") {
                    Some(Json::Obj(pairs)) => Some(pairs.iter().map(|(k, v)| (k.clone(), Some(v.clone()))).collect()),
                    _ => None,
                };
                Outcome::Resolved(out)
            }
            other => panic!("unknown outcome {other}"),
        }
    }

    #[test]
    fn every_shared_case_gives_the_reference_answer() {
        let cases = json::parse(CASES).unwrap();
        let cases = cases.get("cases").and_then(Json::as_arr).unwrap();
        assert!(cases.len() >= 40, "the shared cases are there");
        let mut by_function = std::collections::BTreeMap::<String, usize>::new();
        for case in cases {
            let name = case.get("fn").and_then(Json::as_str).unwrap();
            let id = RESOLVE.iter().position(|n| *n == name).unwrap() as u32;
            let r = ref_from_json(case.get("ref").unwrap()).unwrap();
            let ctx = DataContext::from_json(case.get("context").unwrap()).unwrap();
            let got = guarded_run(id, &r, &ctx).unwrap();
            let want = expected_outcome(case.get("expected").unwrap());
            assert_eq!(got, want, "{}: {}", name, case.get("title").and_then(Json::as_str).unwrap_or(""));
            *by_function.entry(name.to_string()).or_default() += 1;
        }
        // A gate takes a result as well as the reference: its cases are the seam gates' test file's.
        for name in RESOLVE.iter().filter(|n| !STRING_FORM.contains(n) && !GATE_FORM.contains(n) && !JSON_FORM.contains(n)) {
            assert!(by_function.get(*name).copied().unwrap_or(0) >= 5, "{name} has cases");
        }
    }

    /// A panic inside a ported function is that call's error, and the thread goes on.
    #[test]
    fn a_panic_is_an_error() {
        struct Panics;
        impl super::context::Context for Panics {
            fn has(&self, _m: super::context::Member) -> bool {
                true
            }
            fn get_nodes_in_file(&self, _f: &str) -> super::node::Nodes {
                unreachable!()
            }
            fn file_has_exported_node(&self, _f: &str) -> Option<bool> {
                unreachable!()
            }
            fn get_exported_nodes_in_file(&self, _f: &str) -> Option<super::node::Nodes> {
                unreachable!()
            }
            fn get_nodes_in_file_named(&self, _f: &str, _n: &str) -> Option<super::node::Nodes> {
                unreachable!()
            }
            fn get_nodes_by_name(&self, _n: &str) -> super::node::Nodes {
                panic!("a context that panics")
            }
            fn is_absent_name(&self, _n: &str) -> Option<bool> {
                unreachable!()
            }
            fn get_nodes_by_qualified_name(&self, _q: &str) -> super::node::Nodes {
                unreachable!()
            }
            fn get_nodes_by_kind(&self, _k: &str) -> super::node::Nodes {
                unreachable!()
            }
            fn iterate_nodes_by_kind<'s>(&'s self, _k: &str) -> Option<Box<dyn Iterator<Item = std::rc::Rc<super::node::Node>> + 's>> {
                unreachable!()
            }
            fn file_exists(&self, _f: &str) -> bool {
                true
            }
            fn read_file(&self, _f: &str) -> Option<super::context::Text> {
                unreachable!()
            }
            fn note_module_config_file(&self, _f: &str) -> Option<()> {
                unreachable!()
            }
            fn file_contains(&self, _f: &str, _n: &str) -> Option<bool> {
                unreachable!()
            }
            fn scan_file(&self, _f: &str) -> Option<Option<super::context::Text>> {
                unreachable!()
            }
            fn get_file_lines(&self, _f: &str) -> Option<Option<super::context::Lines>> {
                unreachable!()
            }
            fn get_method_matches(&self, _t: &str, _m: &str, _l: &str) -> Option<super::node::Nodes> {
                unreachable!()
            }
            fn get_project_root(&self) -> String {
                unreachable!()
            }
            fn get_all_files(&self) -> super::context::Strings {
                unreachable!()
            }
            fn get_nodes_by_lower_name(&self, _l: &str) -> super::node::Nodes {
                unreachable!()
            }
            fn get_node_names_of_kinds(&self, _l: &str, _k: &[&str]) -> Option<super::context::Strings> {
                unreachable!()
            }
            fn get_node_names_of_language_kinds(&self, _l: &str, _k: &[&str]) -> Option<super::context::Strings> {
                unreachable!()
            }
            fn remember_node(&self, _n: &super::node::Node) -> Option<()> {
                unreachable!()
            }
            fn get_supertypes(&self, _t: &str, _l: &str) -> Option<super::context::Strings> {
                unreachable!()
            }
            fn get_supertype_nodes(&self, _i: &str) -> Option<super::node::Nodes> {
                unreachable!()
            }
            fn get_superclass_nodes(&self, _i: &str) -> Option<super::node::Nodes> {
                unreachable!()
            }
            fn get_node_by_id(&self, _i: &str) -> Option<Option<std::rc::Rc<super::node::Node>>> {
                unreachable!()
            }
            fn get_import_mappings(&self, _f: &str, _l: &str) -> super::context::Mappings {
                unreachable!()
            }
            fn resolve_import(&self, _r: &Ref) -> Option<Option<super::outcome::Resolved>> {
                unreachable!()
            }
            fn is_out_of_repo_import(&self, _s: &str, _f: &str, _l: &str) -> Option<bool> {
                unreachable!()
            }
            fn resolve_module_file(&self, _s: &str, _f: &str, _l: &str) -> Option<Option<String>> {
                unreachable!()
            }
            fn is_declared_package(&self, _s: &str, _f: &str) -> Option<bool> {
                unreachable!()
            }
            fn is_indexed_file(&self, _f: &str) -> Option<bool> {
                unreachable!()
            }
            fn get_project_aliases(&self) -> Option<Option<super::context::JsonText>> {
                unreachable!()
            }
            fn get_nearest_aliases(&self, _f: &str) -> Option<Option<super::context::JsonText>> {
                unreachable!()
            }
            fn get_php_web_root(&self, _f: &str) -> Option<Option<String>> {
                unreachable!()
            }
            fn get_go_package_dir(&self, _i: &str, _f: Option<&str>) -> Option<Option<String>> {
                unreachable!()
            }
            fn get_workspace_packages(&self) -> Option<Option<super::context::JsonText>> {
                unreachable!()
            }
            fn get_re_exports(&self, _f: &str, _l: &str) -> Option<std::rc::Rc<Vec<super::context::ReExport>>> {
                unreachable!()
            }
            fn list_directories(&self, _r: &str) -> Option<super::context::Strings> {
                unreachable!()
            }
            fn get_cpp_include_dirs(&self) -> Option<super::context::Strings> {
                unreachable!()
            }
            fn get_cargo_crates(&self) -> Option<std::rc::Rc<Vec<(String, String)>>> {
                unreachable!()
            }
            fn get_cpp_include_nodes(&self) -> Option<std::rc::Rc<Vec<super::context::CppIncludeNode>>> {
                unreachable!()
            }
            fn resolve_cpp_aliased_type(&self, _r: &str) -> Option<Option<super::context::CppAliasedType>> {
                unreachable!()
            }
        }
        let r = Ref::new("f", "snippets/a.liquid", "references", 1.0, 0.0, "snippets/b.liquid", "liquid");
        let err = guarded_run(2, &r, &Panics).unwrap_err();
        assert!(err.starts_with("kernel panic:"), "{err}");
        assert!(!err.contains("defer:"));
        // The next call on the thread runs.
        let ok = guarded_run(0, &r, &Panics).unwrap();
        assert_eq!(ok, Outcome::Bool(false));
    }
}
