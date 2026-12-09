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
//!   ([`common_js_require_refs`]).
//!
//! A part's walker that defers or runs past the deadline defers the document:
//! the reference would read that part with the wasm parser. The rows come back
//! as values through `values::read`; no walker is changed for documents.

use super::text::{is_space, is_word, starts_with_ascii, trim, Occurrences, Text};
use super::values::{self, End, VError, VRef};
use crate::buffers::edge_kind_index;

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

/// `stripCommentsForRegex(src, 'javascript' | 'typescript')`: `stripCStyle`
/// with single-quoted strings. Comments are blanked to spaces, newlines kept;
/// strings are stepped over and kept.
pub fn strip_c_style(u: &[u16]) -> Vec<u16> {
    let n = u.len();
    let mut out = u.to_vec();
    let blank = |out: &mut Vec<u16>, start: usize, end: usize| {
        for x in &mut out[start..end] {
            if *x != b'\n' as u16 {
                *x = b' ' as u16;
            }
        }
    };
    let (slash, star, nl, bs) = (b'/' as u16, b'*' as u16, b'\n' as u16, b'\\' as u16);
    let mut i = 0;
    while i < n {
        let c = u[i];
        let c2 = u.get(i + 1).copied();
        if c == slash && c2 == Some(star) {
            let start = i;
            i += 2;
            while i < n && !(u[i] == star && u.get(i + 1) == Some(&slash)) {
                i += 1;
            }
            if i < n {
                i += 2;
            }
            blank(&mut out, start, i);
            continue;
        }
        if c == slash && c2 == Some(slash) {
            let start = i;
            while i < n && u[i] != nl {
                i += 1;
            }
            blank(&mut out, start, i);
            continue;
        }
        if c == b'"' as u16 || c == b'\'' as u16 || c == b'`' as u16 {
            let quote = c;
            i += 1;
            while i < n && u[i] != quote {
                if u[i] == bs && i + 1 < n {
                    i += 2;
                    continue;
                }
                if quote != b'`' as u16 && u[i] == nl {
                    break;
                }
                i += 1;
            }
            if i < n && u[i] == quote {
                i += 1;
            }
            continue;
        }
        i += 1;
    }
    out
}

/// `LOCAL_SPECIFIER`: `/^(?:\.{1,2}(?:\/|$)|\/|[@~]\/|#)/`.
fn is_local_specifier(s: &[u16]) -> bool {
    let at = |i: usize| s.get(i).copied();
    let dot = Some(b'.' as u16);
    let slash = Some(b'/' as u16);
    if at(0) == dot {
        // `\.{1,2}` greedy, then `\/` or the end.
        if at(1) == dot && (at(2) == slash || s.len() == 2) {
            return true;
        }
        return at(1) == slash || s.len() == 1;
    }
    at(0) == slash || ((at(0) == Some(b'@' as u16) || at(0) == Some(b'~' as u16)) && at(1) == slash) || at(0) == Some(b'#' as u16)
}

/// `[\w$]`.
fn is_ident(c: u16) -> bool {
    is_word(c) || c == b'$' as u16
}

/// `IMPORT_EQUALS.test(line)`: `/\bimport\s+(?:type\s+)?[\w$]+\s*=\s*$/`,
/// read backwards from the end of `line`.
fn ends_with_import_equals(line: &[u16]) -> bool {
    let mut p = line.len();
    while p > 0 && is_space(line[p - 1]) {
        p -= 1;
    }
    if p == 0 || line[p - 1] != b'=' as u16 {
        return false;
    }
    p -= 1;
    while p > 0 && is_space(line[p - 1]) {
        p -= 1;
    }
    // The name: a whole run of `[\w$]`, since a space stands before it.
    let name_end = p;
    while p > 0 && is_ident(line[p - 1]) {
        p -= 1;
    }
    if p == name_end {
        return false;
    }
    // `import` + `\s+` right before `at`, with `\b` before `import`.
    let import_before = |at: usize| -> bool {
        let mut q = at;
        while q > 0 && is_space(line[q - 1]) {
            q -= 1;
        }
        if q == at || q < 6 || !starts_with_ascii(line, q - 6, b"import") {
            return false;
        }
        q -= 6;
        q == 0 || !is_word(line[q - 1])
    };
    if import_before(p) {
        return true;
    }
    // `import\s+type\s+` before the name.
    let mut q = p;
    while q > 0 && is_space(line[q - 1]) {
        q -= 1;
    }
    q != p && q >= 4 && starts_with_ascii(line, q - 4, b"type") && import_before(q - 4)
}

/// `commonJsRequireRefs(filePath, text, language)` for a JavaScript or
/// TypeScript part (the caller checked `text.includes('require')`).
pub fn common_js_require_refs(file_path: &str, text: &Text, language: &str) -> Vec<VRef> {
    let safe = strip_c_style(text.units());
    let n = safe.len();
    // COMMONJS_LANGUAGES; the reference stamps the part's own language.
    if !matches!(language, "javascript" | "jsx" | "typescript" | "tsx") {
        return Vec::new();
    }
    let lang = crate::buffers::ref_language_code(language).expect("a language id");
    let occ = Occurrences::of(&safe, b"require");
    let newlines = Occurrences::of(&safe, b"\n");
    let imports = edge_kind_index("imports").expect("imports is an edge kind");
    let mut out = Vec::new();
    let mut seen: std::collections::HashSet<Vec<u16>> = std::collections::HashSet::new();
    let mut from = 0;
    let skip_spaces = |mut j: usize| {
        while j < n && is_space(safe[j]) {
            j += 1;
        }
        j
    };
    while let Some(at) = occ.next(from) {
        from = at + 1;
        // `(?<![\w$.])`
        if at > 0 && (is_ident(safe[at - 1]) || safe[at - 1] == b'.' as u16) {
            continue;
        }
        let mut j = skip_spaces(at + 7);
        if safe.get(j) != Some(&(b'(' as u16)) {
            continue;
        }
        j = skip_spaces(j + 1);
        let Some(&quote) = safe.get(j) else { continue };
        let stops: &[u16] = match quote {
            0x27 => &[0x27, 0x0A],
            0x22 => &[0x22, 0x0A],
            0x60 => &[0x60, 0x24, 0x0A],
            _ => continue,
        };
        let start = j + 1;
        let mut k = start;
        while k < n && !stops.contains(&safe[k]) {
            k += 1;
        }
        if k == start || safe.get(k) != Some(&quote) {
            continue;
        }
        let close = skip_spaces(k + 1);
        if safe.get(close) != Some(&(b')' as u16)) {
            continue;
        }
        // A match: the next one is looked for after it.
        from = close + 1;
        let specifier = trim(&safe[start..k]);
        if !is_local_specifier(specifier) || seen.contains(specifier) {
            continue;
        }
        // `safe.lastIndexOf('\n', at - 1) + 1` (`at` 0 reads position 0, the `r`).
        let line_start = if at == 0 { 0 } else { newlines.last_at_or_before(at - 1).map_or(0, |p| p + 1) };
        if ends_with_import_equals(&safe[line_start..at]) {
            continue;
        }
        seen.insert(specifier.to_vec());
        // `lineAt(safe, at)`: `safe.slice(0, at).split('\n').length`.
        let line = 1 + newlines.count_before(at);
        out.push(VRef {
            from: End::Id(format!("file:{file_path}")),
            kind: imports,
            line: line as u32,
            column: (at - line_start) as u32,
            name: String::from_utf16_lossy(specifier),
            candidates: None,
            file_path: true,
            language: lang,
        });
    }
    out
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

    #[test]
    fn the_stripper_blanks_comments_and_keeps_strings() {
        let src = "a /* b\nc */ d // e\n'// f' \"/* g\" `h\n// i`";
        let out = String::from_utf16(&strip_c_style(&u(src))).unwrap();
        assert_eq!(out, "a     \n     d     \n'// f' \"/* g\" `h\n// i`");
        // An unclosed block comment runs to the end; an unclosed string ends at its line.
        assert_eq!(String::from_utf16(&strip_c_style(&u("x /* y"))).unwrap(), "x     ");
        assert_eq!(String::from_utf16(&strip_c_style(&u("'a\n// b"))).unwrap(), "'a\n    ");
    }

    #[test]
    fn import_equals_is_read_backwards() {
        for (line, want) in [
            ("import x = ", true),
            ("import type x =", true),
            ("  import  $a_1  =  ", true),
            ("ximport x = ", false),
            ("$import x = ", true),
            ("import = ", false),
            ("import type = ", true),
            ("const x = ", false),
            ("import x.y = ", false),
        ] {
            assert_eq!(ends_with_import_equals(&u(line)), want, "{line:?}");
        }
    }

    #[test]
    fn requires_are_the_references() {
        let t = Text::new("const a = require('./a');\n// require('./b')\nx.require('./c'); require(\"../d\") require(`#e`)\nrequire('pkg'); require('./a')\nimport f = require('./f')\nrequire(`./g${x}`)\n");
        let refs = common_js_require_refs("p.svelte", &t, "javascript");
        let got: Vec<(String, u32, u32)> = refs.iter().map(|r| (r.name.clone(), r.line, r.column)).collect();
        assert_eq!(got, vec![("./a".into(), 1, 10), ("../d".into(), 3, 18), ("#e".into(), 3, 34)]);
        assert!(refs.iter().all(|r| r.file_path && Some(r.language) == crate::buffers::ref_language_code("javascript")));
        assert!(matches!(&refs[0].from, End::Id(id) if id == "file:p.svelte"));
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

    #[test]
    fn local_specifiers() {
        for (s, want) in [(".", true), ("..", true), ("./x", true), ("../x", true), ("...", false), (".x", false), ("/x", true), ("@/x", true), ("~/x", true), ("@x/y", false), ("#x", true), ("x", false), ("", false)] {
            assert_eq!(is_local_specifier(&u(s)), want, "{s:?}");
        }
    }
}
