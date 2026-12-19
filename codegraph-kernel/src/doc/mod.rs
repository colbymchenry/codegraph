//! Documents: a file of a template format, read whole and returned as the
//! format's TypeScript extractor returns it, in the same five buffers as a
//! grammar language (docs/design/kernel-documents.md).
//!
//! A document is read by its KIND, which names an extractor (`svelte` is
//! `svelte-extractor.ts`) that scans the file's own text and hands each
//! embedded script to a language's walker as a part (`parts.rs`), folding
//! the part's result back (`fold.rs`). The kind is not the file's language:
//! `extract_document` takes both, the language being the tag the caller
//! decodes the result with (a Svelte component is kind `svelte` in a `svelte`
//! file; a Delphi form is kind `dfm` in a `pascal` file, a `.cfs` file
//! kind `cfml` in a `cfscript` file). `contract_info` lists the kinds apart
//! from the languages, so a binary that reads none leaves every template file
//! to the TypeScript extractor.
//!
//! A document the kernel cannot be sure to read as the reference does returns
//! `defer:<class>: …`, and the TypeScript extractor reads the file. The
//! classes (each counted by the parity sweep and pinned by a test):
//!
//! - `part-deferred`: a part's walker deferred (a tree with an error and a
//!   character outside ASCII, under the language's `Ascii` policy);
//! - `part-timeout`: a part's parse ran past the document's deadline;
//! - `part-preparse` (none now): the part's language's `preParse` hook might
//!   change it and the kernel did not apply that hook; it applies every part
//!   language's hook itself (TypeScript's, TSX's, C#'s and JavaScript's,
//!   `crate::preparse`), so no part defers for its hook;
//! - `part-errors`: a part's walker wrote an error the document cannot read
//!   as values (no walker writes one today);
//! - `scan-budget`: the markup scan passed its work budget (`sfc.rs`);
//! - `tag-timeout`, `tag-depth`, `tag-range`: a CFML file's own (`cfml.rs`);
//! - `preview-surrogate`: a MyBatis statement's 200-unit docstring cuts a
//!   character outside the BMP in half (`mybatis.rs`);
//! - Liquid's own: `json-depth`, `schema-name`, `lone-surrogate` (`liquid.rs`);
//! - `negative-column`: a Godot resource row whose column the reference
//!   would store as `-1` (`godot.rs`);
//! - the stack guard's and the arena budget's own messages, for the whole
//!   document, which runs under the same guards as a walker.
//!
//! A reference may carry any language id (`buffers::ref_language_code`), and
//! a node a language other than the file's through its `extra_json`
//! (`{"language":"cpp"}`), which decode applies after it stamps the file's.

pub mod astro;
pub mod cfml;
pub mod dfm;
pub mod fold;
pub mod godot;
pub mod liquid;
pub mod liquid_json;
pub mod mybatis;
pub mod objcpp;
pub mod parts;
pub mod razor;
pub mod razor_script;
pub mod sfc;
pub mod svelte;
/// The text as JavaScript sees it, shared with the pre-parse hooks
/// (`crate::preparse`): it lives in `crate::jstext`.
pub(crate) use crate::jstext as text;
pub mod values;
pub mod vue;
pub mod vue_options;
pub mod vue_template;

use crate::buffers::EmitOut;

/// The document kinds this binary reads (`contract_info().documents`).
/// `objcpp`: an Objective-C++ file (`.mm`), in an `objc` file (`objcpp.rs`).
/// `godot_resource`: a Godot scene, resource or project file (`godot.rs`).
pub const DOCUMENTS: [&str; 10] = ["svelte", "vue", "astro", "cfml", "mybatis", "liquid", "dfm", "razor", "objcpp", "godot_resource"];

/// Read a document of kind `kind` in a file of language `language` whole.
/// The caller (`extract_document`) runs it under the guards `extract_file`
/// runs a walker under.
pub fn extract(file_path: &str, content: &str, kind: &str, language: &str) -> Result<EmitOut, String> {
    let t0 = std::time::Instant::now();
    // An Objective-C++ file: its reads' own rows, merged (`objcpp.rs`), or
    // the Objective-C reading of the whole file where the reference gives null.
    if (kind, language) == ("objcpp", "objc") {
        return objcpp::extract(file_path, content);
    }
    let values = match (kind, language) {
        ("svelte", "svelte") => svelte::extract(file_path, content)?,
        ("vue", "vue") => vue::extract(file_path, content)?,
        ("astro", "astro") => astro::extract(file_path, content)?,
        // A `.cfc` / `.cfm` file is language `cfml`, a `.cfs` file `cfscript`.
        ("cfml", "cfml") | ("cfml", "cfscript") => cfml::extract(file_path, content)?,
        ("mybatis", "xml") => mybatis::extract(file_path, content)?,
        ("liquid", "liquid") => liquid::extract(file_path, content)?,
        ("dfm", "pascal") => dfm::extract(file_path, content)?,
        ("razor", "razor") => razor::extract(file_path, content)?,
        ("godot_resource", "godot_resource") => godot::extract(file_path, content)?,
        _ => return Err(format!("the kernel reads no document of kind {kind} in a {language} file")),
    };
    Ok(values::emit(&values, t0.elapsed().as_secs_f64() * 1000.0))
}

/// One part read alone, as `new TreeSitterExtractor(path, text, language)
/// .extract()` returns it (the `debug_part` export).
pub fn extract_part(file_path: &str, content: &str, language: &str) -> Result<EmitOut, String> {
    let part = parts::read_part(file_path, content, language)?;
    Ok(values::emit(&part.result, 0.0))
}

fn json_range(out: &mut String, t: &text::Text, range: Option<(usize, usize)>) {
    match range {
        Some((a, b)) => values::push_json_str(out, &t.string(a, b)),
        None => out.push_str("null"),
    }
}

/// The scanners of `sfc-script.ts` and the parts' hooks, one at a time, as
/// JSON (the `debug_document` export): `op` names the reference function.
pub fn debug(op: &str, content: &str, arg: &str) -> Result<String, String> {
    let t = text::Text::new(content);
    let host = || match arg {
        "astro" => Ok(sfc::Host::Astro),
        "svelte" => Ok(sfc::Host::Svelte),
        other => Err(format!("no markup host {other}")),
    };
    let mut out = String::new();
    match op {
        "markupElements" | "elementLineRanges" => {
            let elements = sfc::markup_elements(&t, host()?)?;
            if op == "elementLineRanges" {
                return Ok(ranges_json(&sfc::element_line_ranges(&t, &elements)));
            }
            out.push('[');
            for (i, e) in elements.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str("{\"tag\":\"");
                out.push_str(e.tag.name());
                out.push_str(&format!("\",\"index\":{},\"attrs\":", e.index));
                values::push_json_str(&mut out, &t.string(e.attrs.0, e.attrs.1));
                if let Some((a, b)) = e.content {
                    out.push_str(",\"content\":");
                    values::push_json_str(&mut out, &t.string(a, b));
                    out.push_str(&format!(",\"contentIndex\":{a}"));
                }
                out.push_str(&format!(",\"end\":{}}}", e.end));
            }
            out.push(']');
        }
        "scriptElements" | "scriptOrStyleElements" => {
            let tags: &[sfc::Tag] = if op == "scriptElements" { &[sfc::Tag::Script] } else { &[sfc::Tag::Script, sfc::Tag::Style] };
            out.push('[');
            for (i, m) in sfc::element_matches(t.units(), tags).iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&format!("{{\"index\":{},\"match\":", m.index));
                values::push_json_str(&mut out, &t.string(m.index, m.end));
                out.push_str(&format!(",\"tag\":\"{}\",\"attrs\":", m.tag.name()));
                json_range(&mut out, &t, m.attrs);
                out.push_str(",\"content\":");
                json_range(&mut out, &t, m.content);
                out.push('}');
            }
            out.push(']');
        }
        "blockLineRanges" => return Ok(ranges_json(&sfc::block_line_ranges(&t))),
        "isJavaScriptBlock" => return Ok(sfc::is_javascript_block(t.units()).to_string()),
        "scriptLanguage" => {
            let host = if arg == "vue" { sfc::ScriptHost::Vue } else { sfc::ScriptHost::Other };
            return Ok(format!("\"{}\"", sfc::script_language(t.units(), host).name()));
        }
        "astroFrontmatterEnd" => return Ok(sfc::astro_frontmatter_end(&t).to_string()),
        "basename" => {
            values::push_json_str(&mut out, sfc::basename(content));
        }
        // The hook that would defer a part (`part-preparse`), by the part's
        // language and the document's path (`arg`): none, now that the kernel
        // applies every part language's hook itself (`crate::preparse`).
        "preParseHook" => out.push_str("null"),
        "commonJsRequireRefs" => {
            out.push('[');
            for (i, r) in parts::common_js_require_refs("f", &t, arg).iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str("{\"referenceName\":");
                values::push_json_str(&mut out, &r.name);
                out.push_str(&format!(",\"line\":{},\"column\":{}}}", r.line, r.column));
            }
            out.push(']');
        }
        // Vue's scans: `vueOptionsMembers(content)` and `vueTemplateCalls(content)`.
        "vueOptionsMembers" => {
            let mut budget = vue_template::Budget::for_len(t.units().len());
            out.push('[');
            for (i, m) in vue_options::options_members(t.units(), &mut budget)?.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str("{\"name\":");
                values::push_json_str(&mut out, &m.name);
                out.push_str(&format!(",\"start\":{},\"end\":{}}}", m.start, m.end));
            }
            out.push(']');
        }
        "vueTemplateCalls" => {
            out.push('[');
            for (i, (name, offset)) in vue_template::template_calls(&t)?.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str("{\"name\":");
                values::push_json_str(&mut out, name);
                out.push_str(&format!(",\"offset\":{offset}}}"));
            }
            out.push(']');
        }
        // The texts an Objective-C++ file's reads are given, in order (`arg` the path).
        "objcppRuns" => return objcpp::debug_runs(arg, content),
        "isBareScriptCfml" => return Ok(cfml::is_bare_script(t.units()).to_string()),
        // Razor's scans (`razor-script.ts`, `razor-extractor.ts`) and C#'s `preParse`.
        "razorBlankComments" | "razorBlankScript" | "csharpPreParse" => {
            let mut scan = razor_script::Scan::new(t.units().len());
            let changed = match op {
                "razorBlankComments" => razor_script::blank_razor_comments(t.units()),
                "razorBlankScript" => razor_script::blank_razor_in_script(t.units(), &mut scan),
                _ => crate::preparse::csharp::blank_csharp_preprocessor_directives(t.units()),
            };
            scan.check()?;
            values::push_json_str(&mut out, &String::from_utf16_lossy(changed.as_deref().unwrap_or(t.units())));
        }
        "razorCodeBlocks" => {
            let mut scan = razor_script::Scan::new(t.units().len());
            out.push('[');
            for (i, b) in razor::code_blocks(&t, &mut scan)?.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str("{\"content\":");
                values::push_json_str(&mut out, &t.string(b.content.0, b.content.1));
                out.push_str(&format!(",\"lineOffset\":{}}}", b.line_offset));
            }
            out.push(']');
        }
        other => return Err(format!("no document scan {other}")),
    }
    Ok(out)
}

fn ranges_json(ranges: &[(usize, usize)]) -> String {
    let items: Vec<String> = ranges.iter().map(|(a, b)| format!("[{a},{b}]")).collect();
    format!("[{}]", items.join(","))
}
