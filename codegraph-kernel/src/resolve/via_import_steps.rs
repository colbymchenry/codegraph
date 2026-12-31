//! Test support: `resolveViaImport`'s readers of a text alone, each on its
//! own, for the differential proof against the reference's own functions
//! (scripts/resolve-via-import-readers-proof.mjs) and the test file's
//! enumerations. The forms of `strip::steps`: `name` on a text, `json:name`
//! on a list of inputs, `time:name` for the milliseconds of one (the growth
//! script's port-alone rows).
//!
//! Every answer is JSON, written as the proof writes the reference's:
//! - `viaExportAliases`: `[[exported, local], …]` (`extractLocalExportAliases`);
//! - `viaDefaultHeads`: `[[index, value], …]`, each head of
//!   `statedDefaultExport`'s loop with `readDefaultExport`'s value: `null`,
//!   `"anonymous"`, or `[name, nameAt, declared, object]`;
//! - `viaSaysExportDefault`, `viaEsmDefaultExport`: booleans
//!   (`/\bexport\s+default\b/`, `ESM_DEFAULT_EXPORT_RE`);
//! - `viaCommonJsDefault`: `null`, `["source", s]` or `["name", s]`;
//! - `viaAllNames`: `null` ("every public name") or the names, sorted;
//! - `viaAmbientModules`: `{"script":…,"blocks":[…]}` (`scanAmbientModules`);
//! - `viaNamespaceBlocks`: the blocks of `scanNamespaceBlocks`, `arg` `"true"`
//!   or `"false"` for `declarationFile`;
//! - `viaPubspecName`: the name or `null`; `viaYamlPathDependencies`: the
//!   paths, `arg` the dependency's name;
//! - `viaIsTestFile`: a boolean, `arg` `"posix"` or `"win32"` for the bare
//!   `path` (`null`: not exact);
//! - `viaNormalizeInferredTypeName`: the name or `null`;
//! - `viaIsPythonFromImportModule`: a boolean, the text the file and `arg`
//!   `[line, column, referenceName]`.
//!
//! A reader that is not exact on its input (a name with a lone surrogate)
//! answers an error, which the proof counts apart.

use super::ambient_modules::{scan_ambient_modules, scan_namespace_blocks};
use super::json::Json;
use super::strip::{json_units, steps, In};
use super::via_import_exports::{self as ex, DefaultValue};

fn j_units(u: &[u16]) -> String {
    json_units(u)
}

fn j_bool(b: bool) -> String {
    if b { "true".into() } else { "false".into() }
}

fn j_opt(u: Option<&[u16]>) -> String {
    u.map_or("null".into(), j_units)
}

fn arr(items: impl IntoIterator<Item = String>) -> String {
    let v: Vec<String> = items.into_iter().collect();
    format!("[{}]", v.join(","))
}

fn num(j: &Json) -> Option<f64> {
    match j {
        Json::Num(x) => Some(*x),
        _ => None,
    }
}

fn units(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

fn run(name: &str, input: &In, arg: &str) -> Option<Result<String, String>> {
    let text = || input.units();
    Some(match name {
        "viaExportAliases" => text().and_then(|t| {
            ex::extract_local_export_aliases(t).map(|v| arr(v.iter().map(|(a, b)| format!("[{},{}]", j_units(&units(a)), j_units(&units(b))))))
        }),
        "viaDefaultHeads" => text().and_then(|t| {
            let mut out = Vec::new();
            ex::each_default_head(t, &mut |index, value, _| {
                out.push(format!(
                    "[{index},{}]",
                    match value {
                        None => "null".into(),
                        Some(DefaultValue::Anonymous) => "\"anonymous\"".into(),
                        Some(DefaultValue::Named { name, name_at, declared, object }) =>
                            format!("[{},{name_at},{},{}]", j_units(&units(&name)), j_bool(declared), j_bool(object)),
                    }
                ));
                Ok(false)
            })?;
            Ok(arr(out))
        }),
        "viaSaysExportDefault" => text().map(|t| j_bool(ex::says_export_default(t))),
        "viaEsmDefaultExport" => text().map(|t| j_bool(ex::esm_default_export_re(t))),
        "viaCommonJsDefault" => text().and_then(|t| {
            Ok(match ex::common_js_answer(t)? {
                None => "null".into(),
                Some(c) => match (c.source, c.name) {
                    (Some(s), _) => format!("[\"source\",{}]", j_units(&units(&s))),
                    (None, Some(n)) => format!("[\"name\",{}]", j_units(&units(&n))),
                    (None, None) => "[\"name\",null]".into(),
                },
            })
        }),
        "viaAllNames" => text().and_then(|t| {
            if !crate::jsstring::includes(t, &units("__all__"), 0.0) {
                return Ok("null".into());
            }
            let code = super::strip::strip_comments_for_regex(t, "python");
            Ok(match ex::all_names(t, &code)? {
                None => "null".into(),
                Some(names) => {
                    // JavaScript's sort: by UTF-16 units.
                    let mut v: Vec<Vec<u16>> = names.iter().map(|n| units(n)).collect();
                    v.sort();
                    arr(v.iter().map(|n| j_units(n)))
                }
            })
        }),
        "viaAmbientModules" => text().map(|t| {
            let scan = scan_ambient_modules(t);
            let blocks = scan.blocks.iter().map(|b| {
                format!(
                    "{{\"specifier\":{},\"startLine\":{},\"startColumn\":{},\"endLine\":{},\"endColumn\":{},\"defaultName\":{},\"exportAliases\":{},\"pattern\":{}}}",
                    j_units(&b.specifier),
                    Json::Num(b.start_line).to_text(),
                    Json::Num(b.start_column).to_text(),
                    Json::Num(b.end_line).to_text(),
                    Json::Num(b.end_column).to_text(),
                    j_opt(b.default_name.as_deref()),
                    arr(b.export_aliases.iter().map(|(k, v)| format!("[{},{}]", j_units(k), j_units(v)))),
                    j_bool(b.pattern)
                )
            });
            format!("{{\"script\":{},\"blocks\":{}}}", j_bool(scan.script), arr(blocks))
        }),
        "viaNamespaceBlocks" => text().map(|t| {
            arr(scan_namespace_blocks(t, arg == "true").iter().map(|b| {
                format!(
                    "{{\"path\":{},\"startLine\":{},\"startColumn\":{},\"endLine\":{},\"endColumn\":{},\"global\":{}}}",
                    j_units(&b.path),
                    Json::Num(b.start_line).to_text(),
                    Json::Num(b.start_column).to_text(),
                    Json::Num(b.end_line).to_text(),
                    Json::Num(b.end_column).to_text(),
                    j_bool(b.global)
                )
            }))
        }),
        "viaPubspecName" => text().map(|t| j_opt(super::dart_libraries::pubspec_name(t).as_deref())),
        "viaYamlPathDependencies" => {
            text().and_then(|t| super::dart_libraries::yaml_path_dependencies(t, arg).map(|v| arr(v.iter().map(|p| j_units(&units(p))))))
        }
        "viaIsTestFile" => text().and_then(|t| {
            let path = String::from_utf16(t).map_err(|_| "a path with a lone surrogate".to_string())?;
            let cwd = || Some(units("/w"));
            let drive = |_: &[u16]| Some(None);
            let mut env = crate::jspath::PathEnv::platform(&cwd, &drive);
            env.is_windows = arg == "win32";
            Ok(super::test_paths::is_test_file(&env, &path).map_or("null".into(), j_bool))
        }),
        "viaNormalizeInferredTypeName" => text().map(|t| j_opt(super::name_matcher::normalize_inferred_type_name(t).as_deref())),
        "viaIsPythonFromImportModule" => text().and_then(|t| {
            let a = super::json::parse(arg)?;
            let a = a.as_arr().ok_or("arg: [line, column, referenceName]")?;
            let (line, column, name) = (
                a.first().and_then(num).ok_or("no line")?,
                a.get(1).and_then(num).ok_or("no column")?,
                a.get(2).and_then(Json::as_str).ok_or("no name")?,
            );
            let file = String::from_utf16(t).map_err(|_| "a text with a lone surrogate".to_string())?;
            let data = format!("{{\"files\":{{\"m.py\":{}}}}}", Json::Str(file).to_text());
            let ctx = super::data_context::DataContext::from_json(&super::json::parse(&data)?)?;
            let r = super::data_context::ref_from_json(&super::json::parse(&format!(
                "{{\"fromNodeId\":\"f\",\"referenceName\":{},\"referenceKind\":\"imports\",\"line\":{},\"column\":{},\"filePath\":\"m.py\",\"language\":\"python\"}}",
                Json::Str(name.to_string()).to_text(),
                Json::Num(line).to_text(),
                Json::Num(column).to_text()
            ))?)?;
            Ok(j_bool(super::name_matcher::is_python_from_import_module(&ctx, &r)))
        }),
        _ => return None,
    })
}

/// The steps above, in `strip::steps`'s three forms; `None` for a name not of this module.
pub fn debug_step(name: &str, text: &str, arg: &str) -> Option<Result<String, String>> {
    steps(name, text, arg, run)
}
