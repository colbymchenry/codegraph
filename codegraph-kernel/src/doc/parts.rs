//! A part of a document: an embedded text read with its language's walker,
//! as the reference reads it with `new TreeSitterExtractor(filePath, text,
//! language).extract()`.
//!
//! The walker is the one `extract_file` runs for a whole file, under the
//! document's own guards (one deadline, the stack guard, the arena budget).
//! What `TreeSitterExtractor.extract` does around its walk and the kernel's
//! route does in TypeScript around a whole file is owned here:
//!
//! - the language's `preParse` hook, with the document's path: TypeScript's
//!   (and TSX's), C#'s and JavaScript's are applied (`crate::preparse`); a
//!   TypeScript or C# part is read from the text its hook writes, a
//!   JavaScript part from its text as written on the tree of the text the
//!   hook writes (`readAsWritten`), so no part defers for its hook;
//! - `commonJsRequireRefs`, ported with the comment stripper it reads through
//!   (`crate::commonjs`, which a whole file's read shares).
//!
//! A part's walker that defers or runs past the deadline defers the document:
//! the reference would read that part with the wasm parser. The rows come back
//! as values through `values::read`; no walker is changed for documents.

use super::text::Text;
use super::values::{self, VError};
pub use crate::commonjs::common_js_require_refs;

/// The languages a part is read with today. tsx (Vue's `lang="tsx"`) runs
/// TypeScript's `preParse` (`EXTRACTORS.tsx` is the TypeScript extractor),
/// applied as TypeScript's, none of JavaScript's JSX hooks (`readAsWritten`,
/// `standInStored`), and its walker's one error writer is the parse warning,
/// as for TypeScript.
/// cfscript and cfquery (a CFML file's parts, `cfml.rs`): no `preParse` hook,
/// no CommonJS references, and their walker's one error writer is
/// `tree::no_symbols_warning`, as TypeScript's and JavaScript's.
/// csharp is Razor's: its `preParse` hook is applied
/// (`preparse::csharp::blank_csharp_preprocessor_directives`), and its walker
/// writes one error, the warning for a tree with no symbol.
pub const PART_LANGUAGES: [&str; 6] = ["typescript", "javascript", "tsx", "cfscript", "cfquery", "csharp"];

/// A part as values: what the reference's `extract()` returns for it.
pub struct Part {
    pub result: values::Result,
}

/// What a document does with its parts' errors: reads them as values (a
/// Svelte component folds them in), or drops them (a Razor view keeps only a
/// part's references, so an error it cannot read is no reason to defer).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum PartErrors {
    Read,
    Drop,
}

/// Read one part: `text` with `language`'s walker, as `new
/// TreeSitterExtractor(file_path, text, language).extract()` returns it. `Err`
/// is the document's: a `defer:` (the document is the reference's) or a
/// kernel failure.
pub fn read_part(file_path: &str, text: &str, language: &str) -> Result<Part, String> {
    read_part_with(file_path, text, language, PartErrors::Read)
}

/// [`read_part`], with what the document does with the part's errors: under
/// [`PartErrors::Drop`] the part's errors are not read (and no error of one
/// defers the document); the result carries none.
pub fn read_part_with(file_path: &str, text: &str, language: &str, errors_mode: PartErrors) -> Result<Part, String> {
    let units = Text::new(text);
    if !PART_LANGUAGES.contains(&language) {
        return Err(format!("a document part has no walker for {language}"));
    }
    // The language's `preParse`, applied with the document's path, as `new
    // TreeSitterExtractor(documentPath, text, language)` applies it: the
    // walker reads what the reference parses, and a re-export's statement
    // from the part as written where TypeScript's hook says so. JavaScript's
    // (`readAsWritten`): the tree of the text the hook wrote, every text read
    // from the part as written.
    let (hooked, written) = if crate::preparse::PRE_PARSE.contains(&language) {
        let prepared = crate::preparse::apply(language, file_path, text)?;
        let written = prepared.re_exports_as_written.then_some(text);
        (prepared.text, written)
    } else {
        (None, None)
    };
    let parsed = hooked.as_deref().unwrap_or(text);
    let out = match language {
        "cfscript" | "cfquery" => crate::cfscript::extract(file_path, text, language),
        "csharp" => crate::csharp::extract(file_path, parsed),
        _ if crate::preparse::reads_as_written(language) => crate::tsjs::extract_as_written(file_path, parsed, text, language),
        _ => crate::tsjs::extract_with(file_path, parsed, language, written),
    };
    let out = match out {
        Ok(out) => out,
        Err(e) if e.contains("defer:") => {
            let reason = e.trim_start_matches("defer:").trim();
            return Err(format!("defer: part-deferred: a {language} part's walker deferred ({reason})"));
        }
        Err(e) if e.starts_with("timeout:") => {
            return Err(format!("defer: part-timeout: a {language} part ran past the document's parse budget ({e})"));
        }
        Err(e) => return Err(e),
    };
    let (mut result, errors) = values::read(&out);
    if let (Some(json), PartErrors::Read) = (errors, errors_mode) {
        result.errors = part_errors(&json, file_path, language)?;
    }
    // Read beside the tables, as `TreeSitterExtractor.extract` does, from
    // `this.source`: the text the hook wrote, or the text as written for a
    // language that reads as written (JavaScript's). C# reads none.
    let as_written = crate::preparse::reads_as_written(language);
    let source = if as_written { text } else { parsed };
    if language != "csharp" && source.contains("require") {
        let source_units = if hooked.is_some() && !as_written { Text::new(source) } else { units };
        result.refs.extend(common_js_require_refs(file_path, &source_units, language));
    }
    Ok(Part { result })
}

/// A part's errors as values, from the JSON its walker wrote. The TypeScript
/// and JavaScript walker's one error writer is `tree::no_symbols_warning`
/// (`TreeSitterExtractor.extract`'s warning for a tree with an error and no
/// symbol); an error it did not write is not guessed at but defers the
/// document (`part-errors`).
fn part_errors(json: &str, file_path: &str, language: &str) -> Result<Vec<VError>, String> {
    if json == crate::tree::no_symbols_warning(file_path) {
        return Ok(vec![VError::no_symbols(file_path)]);
    }
    Err(format!("defer: part-errors: a {language} part's walker wrote an error the document cannot read"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    /// The hints that decided TypeScript's `part-preparse` are the hook's own
    /// first tests now (`preparse::typescript`), and no part is deferred for
    /// its hook: JavaScript's `mayHoldJsx`, which deferred a part, is the
    /// first test of its hook in the kernel (`preparse::javascript`).
    #[test]
    fn the_hooks_first_tests_are_the_references() {
        use crate::preparse::typescript::{export_type_star_hint, flow_path, variance_hint};
        for (text, star, variance) in [
            ("export type * from './a'", true, false),
            ("export  type*", true, false),
            ("exporttype *", false, false),
            ("interface A<out T> {}", false, true),
            ("f(a, in b)", false, true),
            ("f(a, inb)", false, false),
            ("type B<const in T> = T", false, true),
            ("x < inner", false, false),
            ("[a, out $b]", false, true),
            ("<constin T>", false, false),
        ] {
            assert_eq!(export_type_star_hint(u(text).as_slice()), star, "{text}");
            assert_eq!(export_type_star_hint(text.as_bytes()), star, "{text}");
            assert_eq!(variance_hint(u(text).as_slice()), variance, "{text}");
            assert_eq!(variance_hint(text.as_bytes()), variance, "{text}");
            for language in ["typescript", "tsx", "csharp", "javascript"] {
                let part = read_part("src/A.svelte", text, language);
                assert!(!matches!(&part, Err(e) if e.starts_with("defer: part-preparse")), "{language} {text}");
            }
        }
        use crate::preparse::javascript::may_hold_jsx;
        assert!(may_hold_jsx(u("let s = '</b>'").as_slice()));
        assert!(!may_hold_jsx(u("a / > b").as_slice()));
        assert!(may_hold_jsx(u("let s = <b/>").as_slice()));
        for language in ["javascript", "typescript"] {
            assert!(read_part("src/A.svelte", "let s = '</b>'", language).is_ok(), "{language}");
        }
        // `blankFlowSyntax`'s path test, by the document's path.
        for p in ["src/x.js", "src/x.jsx", "src/x.mjs", "src/x.cjs"] {
            assert!(flow_path(p), "{p}");
            assert!(read_part(p, "const a = 1", "typescript").is_ok(), "{p}");
            assert!(read_part(p, "const a = 1", "javascript").is_ok(), "{p}");
        }
        for p in ["src/x.JS", "src/x.ts", "src/x.svelte", "src/x.js.svelte", "src/x.cjsx", ""] {
            assert!(!flow_path(p), "{p}");
        }
    }

    /// A TypeScript part is read from the text its hook writes, with the
    /// document's path: Flow under a `.js` document path, a variance
    /// annotation, `export type *` (its import node's statement as written).
    #[test]
    fn a_typescript_part_is_read_from_its_hooks_text() {
        let flow = "// @flow\nconst a: ?string = f();\ntype T = {| a: number |};\n";
        assert!(read_part("src/x.js", flow, "typescript").is_ok());
        assert!(read_part("src/x.svelte", flow, "typescript").is_ok());
        let star = read_part("src/x.svelte", "export type * from './t';\n", "typescript").unwrap();
        let sigs: Vec<_> = star.result.nodes.iter().filter_map(|n| n.signature.clone()).collect();
        assert_eq!(sigs, vec!["export type * from './t';".to_string()]);
        assert!(read_part("src/x.svelte", "class A<in T> {}\n", "tsx").is_ok());
        let js = read_part("src/x.svelte", "const a = '</b>';\n", "javascript");
        assert!(js.is_ok());
    }

    /// A JavaScript part is parsed under its stand-ins and read as written:
    /// the element's attribute names and a constant's value keep their words,
    /// and the CommonJS reference is read from the part as written.
    #[test]
    fn a_javascript_part_is_read_as_written() {
        let text = "const banner = <div class=\"b\" for=\"x\">hi</div>;\nconst m = require('./m');\nexport function f() { return <this.props.as default />; }\n";
        let part = read_part("src/x.svelte", text, "javascript").unwrap();
        let sigs: Vec<_> = part.result.nodes.iter().filter_map(|n| n.signature.clone()).collect();
        assert!(sigs.iter().any(|s| s == "= <div class=\"b\" for=\"x\">hi</div>"), "{sigs:?}");
        let names: Vec<_> = part.result.refs.iter().map(|r| r.name.clone()).collect();
        assert!(names.iter().any(|n| n == "./m"), "{names:?}");
        let all = format!("{sigs:?} {names:?}");
        assert!(!all.contains("_$"), "{all}");
    }

    /// The walker's warning is read as values; any other error defers the
    /// document (class `part-errors`: no walker writes one today).
    #[test]
    fn a_part_error_is_read_or_defers() {
        let warning = crate::tree::no_symbols_warning("a \"b\".svelte");
        let errors = part_errors(&warning, "a \"b\".svelte", "typescript").unwrap();
        assert_eq!(values::errors_json(&errors).unwrap(), warning);
        let other = r#"[{"message":"x","severity":"error","code":"parse_error","line":3}]"#;
        let err = part_errors(other, "a.svelte", "typescript").unwrap_err();
        assert!(err.starts_with("defer: part-errors: "), "{err}");
        // A part whose tree has an error and no symbol: the warning, as the reference writes it.
        let part = read_part("p.svelte", "(((", "typescript").unwrap();
        assert_eq!(values::errors_json(&part.result.errors).unwrap(), crate::tree::no_symbols_warning("p.svelte"));
    }
}
