//! The pre-parse hooks: a language's `preParse` (`LanguageExtractor`,
//! `src/extraction/tree-sitter-types.ts`), a rewrite of a file's text just
//! before the grammar parses it, to get past a gap in the grammar, applied by
//! the kernel itself (`docs/design/kernel-preparse.md`).
//!
//! One file per language, each function a port of one TypeScript function
//! with its name in snake case, on UTF-16 code units (`crate::jstext`): the
//! reference's patterns are JavaScript's without the `u` flag, so they match
//! code units, and every pattern is written out by hand as the JavaScript
//! engine matches it (no regex crate: its classes, `\b` and backtracking are
//! not JavaScript's). Each port says why it matches the same texts and writes
//! the same text.
//!
//! [`apply`] is the hook as the route asks for it: `None` for the text as it
//! is, which most files are, found by a cheap test on the UTF-8 bytes that is
//! exact or wider than the hook's own first test, so such a file costs one
//! scan of its bytes and no conversion. The languages whose hook this binary
//! applies are [`PRE_PARSE`] (`contractInfo().preParse`).

pub mod c;
pub mod ccpp;
pub mod cpp;
pub mod cpp_macro_methods;
pub mod csharp;
pub mod kotlin;
pub mod pascal;
pub mod javascript;
pub mod objc;
pub mod objcpp;
pub mod typescript;
pub mod php;
pub mod swift;
pub mod vbnet;
pub mod cobol;

use crate::jstext::{is_space, starts_with_ascii};

/// The language ids whose `preParse` this binary applies itself
/// (`contract_info().pre_parse`). `tsx` is TypeScript's extractor
/// (`languages/index.ts`), and its hook TypeScript's. `jsx` is JavaScript's
/// extractor, and its hook JavaScript's.
/// `arkts` is TypeScript's extractor spread (`languages/arkts.ts`): the same
/// `preParse` and `reExportAsWritten`, under its own id.
pub const PRE_PARSE: [&str; 15] = ["csharp", "typescript", "tsx", "kotlin", "pascal", "php", "swift", "vbnet", "cobol", "c", "javascript", "jsx", "cpp", "objc", "arkts"];

/// Whether the walker reads every text of `language`'s file from the text as
/// written, the tree from the text the hook wrote (`readAsWritten`:
/// JavaScript's, whose stand-ins no stored text may hold). The hook keeps
/// every byte offset (a stand-in is an ASCII word of its word's length), so
/// the walker reads the text as written at the tree's offsets.
pub fn reads_as_written(language: &str) -> bool {
    matches!(language, "javascript" | "jsx")
}

/// What the grammar is to parse for a file of `language` at `file_path`
/// whose text as written is `text`.
pub struct Prepared {
    /// The text the hook wrote, or `None` for the text as it is.
    pub text: Option<String>,
    /// The text as written, for the walker to read a re-export's statement
    /// from (TypeScript's `reExportAsWritten`): set when the hook changed the
    /// text and `blanksExportTypeStar(text as written)`, as
    /// `TreeSitterExtractor.importSource` decides it.
    pub re_exports_as_written: bool,
}

/// The `defer:` a hook's output that is not well-formed UTF-16 gives (half of
/// a surrogate pair, which a Rust string cannot hold). C's and C++'s hooks
/// can write one, where a fault of the reference changes the text's length
/// (`docs/design/kernel-preparse.md`); no other hook this binary applies
/// can. The reference reads such a file.
pub const ILL_FORMED: &str = "defer: preparse-ill-formed: the text a pre-parse hook wrote is not well-formed UTF-16";

/// `EXTRACTORS[language].preParse(text, filePath)`, for a language of
/// [`PRE_PARSE`]. `Err` for any other language (the kernel cannot know what
/// that language's hook would have written), and the `defer:` of
/// [`ILL_FORMED`].
pub fn apply(language: &str, file_path: &str, text: &str) -> Result<Prepared, String> {
    // C's hook rewrites a text all ASCII as its bytes and writes a string
    // itself (`c::pre_parse`), which may differ in length from the text.
    if language == "c" {
        return c::pre_parse(text).map(|text| Prepared { text, re_exports_as_written: false });
    }
    // C++'s the same way (`cpp::pre_parse`, the path naming the dialect).
    if language == "cpp" {
        return cpp::pre_parse(file_path, text).map(|text| Prepared { text, re_exports_as_written: false });
    }
    // Objective-C's the same way (`objc::pre_parse`): a text all ASCII as its
    // bytes; it keeps the text's length, and nothing is read as written.
    if language == "objc" {
        return objc::pre_parse(text).map(|text| Prepared { text, re_exports_as_written: false });
    }
    let units = match language {
        "csharp" => csharp::pre_parse(text),
        "typescript" | "tsx" => typescript::pre_parse(file_path, text),
        // Kotlin reads nothing from the text as written.
        "kotlin" => return Ok(Prepared { text: kotlin::prepare(text)?, re_exports_as_written: false }),
        // Pascal's hook reads an ASCII text on its bytes and writes its text itself.
        "pascal" => return pascal::pre_parse(text).map(|text| Prepared { text, re_exports_as_written: false }),
        "php" => php::pre_parse(text),
        "swift" => swift::pre_parse(text),
        // A line feed appended to the string: nothing to convert.
        "vbnet" => return Ok(Prepared { text: vbnet::ensure_trailing_newline(text), re_exports_as_written: false }),
        "cobol" => cobol::pre_parse(text),
        // A stand-in is ASCII over ASCII: the text it writes is a Rust string.
        "javascript" | "jsx" => return Ok(Prepared { text: javascript::pre_parse(text), re_exports_as_written: false }),
        // ArkTS: TypeScript's hook, with the file's path (Flow's path test included).
        "arkts" => typescript::pre_parse(file_path, text),
        _ => return Err(format!("the kernel applies no pre-parse hook for {language}")),
    };
    let Some(units) = units else {
        return Ok(Prepared { text: None, re_exports_as_written: false });
    };
    let rewritten = units_to_string(&units)?;
    // A hook returns units only when it wrote a space over a unit that was
    // none (a `#`, a `|`, a `?`, `typeof`, `opaque`, `...`, `type`, `in`,
    // `out`), so the text differs from the one written. PHP writes a bracket
    // over a brace, Swift moves a `&` to another line, COBOL adds units.
    debug_assert!(rewritten != text);
    // TypeScript's `reExportAsWritten`, and ArkTS's, which spreads TypeScript's extractor: no other language reads as written.
    let re_exports_as_written = matches!(language, "typescript" | "tsx" | "arkts") && typescript::blanks_export_type_star_str(text);
    Ok(Prepared { text: Some(rewritten), re_exports_as_written })
}

/// `parseBudgetMs`'s steps (`resolveParseBudgetMs`, src/extraction/parse-budget.ts):
/// the budget grows by `BUDGET_STEP_MS` for every `BUDGET_STEP_UNITS` units
/// of the text parsed, up to `max(base, BUDGET_SCALED_MAX_MS)`.
const BUDGET_STEP_UNITS: usize = 100_000;
const BUDGET_STEP_MS: u32 = 10_000;
const BUDGET_SCALED_MAX_MS: u32 = 20_000;

/// The parse budget for the text a hook wrote, from the budget the route
/// computed for the text as written (`indexParseBudgetMs(source.length)`):
/// the reference computes it from the text it parses
/// (`indexParseBudgetMs(parsed.length)`), and a hook that changes the text's
/// length (VB.NET, COBOL) can move it across a step. Every hook that does
/// only makes the text longer.
///
/// With `base` the route's base budget and `k` a text's number of whole
/// steps, the budget is `min(base + k * STEP, max(base, MAX))`. A budget `b`
/// at or past `MAX` is the cap (when `base >= MAX`, `b = base` whatever the
/// length; else `b = MAX`, and a longer text is capped too), and stays. A
/// budget under `MAX` is `base + k_written * STEP`, uncapped, so the text the
/// hook wrote gets `min(b + (k_rewritten - k_written) * STEP, MAX)`. The same
/// budget when the length did not change, and `None` (no budget) stays.
pub fn rewritten_budget(route_ms: Option<u32>, written: &str, rewritten: Option<&str>) -> Option<u32> {
    let (Some(b), Some(rewritten)) = (route_ms, rewritten) else { return route_ms };
    if rewritten.len() == written.len() || b >= BUDGET_SCALED_MAX_MS {
        return route_ms;
    }
    let units = |t: &str| t.chars().map(char::len_utf16).sum::<usize>();
    let (kw, kr) = (units(written) / BUDGET_STEP_UNITS, units(rewritten) / BUDGET_STEP_UNITS);
    let steps = u32::try_from(kr.saturating_sub(kw)).unwrap_or(u32::MAX);
    Some(b.saturating_add(steps.saturating_mul(BUDGET_STEP_MS)).min(BUDGET_SCALED_MAX_MS))
}

/// The cheap test of [`apply`] alone: whether `language`'s hook might change
/// `text` at `file_path`, by its bytes (and, for TypeScript under a Flow path,
/// the first 4,096 units). `false` means the hook leaves the text as it is.
pub fn may_change(language: &str, file_path: &str, text: &str) -> bool {
    match language {
        "csharp" => csharp::may_change(text),
        "typescript" | "tsx" => typescript::may_change(file_path, text),
        "kotlin" => kotlin::may_change(text),
        "pascal" => pascal::may_change(text),
        "php" => php::may_change(text),
        "swift" => swift::may_change(text),
        "vbnet" => vbnet::may_change(text),
        "cobol" => cobol::may_change(text),
        "c" => c::may_change(text),
        "javascript" | "jsx" => javascript::may_change(text),
        "cpp" => cpp::may_change(file_path, text),
        "objc" => objc::may_change(text),
        "arkts" => typescript::may_change(file_path, text),
        _ => false,
    }
}

/// A text a pattern's hint reads, as UTF-16 code units (`&[u16]`) or as the
/// UTF-8 bytes of a Rust string (`&[u8]`), positions in its own units. Every
/// hint anchors on ASCII and reads only ASCII units and JavaScript's `\s`,
/// each of which is one code unit (every JavaScript space is in the BMP), so
/// the two read the same matches: a UTF-8 position is only ever asked at a
/// character boundary (after an ASCII unit or a whole space).
pub trait Seq {
    /// The unit at `i` when it is ASCII.
    fn ascii_at(&self, i: usize) -> Option<u8>;
    /// When a JavaScript space (`\s`) starts at `i`, its length in this
    /// sequence's positions; else 0.
    fn space_len(&self, i: usize) -> usize;
    /// `ascii` stands at `i`.
    fn has_ascii(&self, i: usize, ascii: &[u8]) -> bool;
    /// The first `i >= from` where the ASCII unit `b` stands.
    fn find_ascii(&self, b: u8, from: usize) -> Option<usize>;
    /// The first `i >= from` where the ASCII unit `a` or `b` stands.
    fn find_either(&self, a: u8, b: u8, from: usize) -> Option<usize>;
}

impl Seq for [u16] {
    fn ascii_at(&self, i: usize) -> Option<u8> {
        self.get(i).filter(|&&u| u < 0x80).map(|&u| u as u8)
    }
    fn space_len(&self, i: usize) -> usize {
        usize::from(self.get(i).is_some_and(|&u| is_space(u)))
    }
    fn has_ascii(&self, i: usize, ascii: &[u8]) -> bool {
        starts_with_ascii(self, i, ascii)
    }
    fn find_ascii(&self, b: u8, from: usize) -> Option<usize> {
        let b = u16::from(b);
        find_first(self.get(from..)?, |u| u == b).map(|k| from + k)
    }
    fn find_either(&self, a: u8, b: u8, from: usize) -> Option<usize> {
        let (a, b) = (u16::from(a), u16::from(b));
        find_first(self.get(from..)?, |u| u == a || u == b).map(|k| from + k)
    }
}

impl Seq for [u8] {
    fn ascii_at(&self, i: usize) -> Option<u8> {
        self.get(i).copied().filter(|&b| b < 0x80)
    }
    fn space_len(&self, i: usize) -> usize {
        let Some(&b) = self.get(i) else { return 0 };
        if b < 0x80 {
            return usize::from(matches!(b, 0x09..=0x0D | 0x20));
        }
        // A character of two or three bytes (every space outside ASCII is in
        // the BMP); a continuation byte or a four-byte lead is no space.
        let (cp, len) = match b {
            0xC2..=0xDF if i + 1 < self.len() => ((u32::from(b & 0x1F) << 6) | u32::from(self[i + 1] & 0x3F), 2),
            0xE0..=0xEF if i + 2 < self.len() => (
                (u32::from(b & 0x0F) << 12) | (u32::from(self[i + 1] & 0x3F) << 6) | u32::from(self[i + 2] & 0x3F),
                3,
            ),
            _ => return 0,
        };
        if is_space(cp as u16) {
            len
        } else {
            0
        }
    }
    fn has_ascii(&self, i: usize, ascii: &[u8]) -> bool {
        self.get(i..i + ascii.len()).is_some_and(|w| w == ascii)
    }
    fn find_ascii(&self, b: u8, from: usize) -> Option<usize> {
        find_first(self.get(from..)?, |x| x == b).map(|k| from + k)
    }
    fn find_either(&self, a: u8, b: u8, from: usize) -> Option<usize> {
        find_first(self.get(from..)?, |x| x == a || x == b).map(|k| from + k)
    }
}

/// The first index of `v` whose element `hit` accepts. Read sixteen at a
/// time with a test of the whole block first (which the compiler turns into
/// vector compares), so a long run with no hit costs little; `position`
/// alone reads one element at a time.
#[inline]
pub fn find_first<T: Copy>(v: &[T], hit: impl Fn(T) -> bool) -> Option<usize> {
    let mut at = 0;
    for block in v.as_chunks::<16>().0 {
        if block.iter().fold(false, |any, &c| any | hit(c)) {
            return block.iter().position(|&c| hit(c)).map(|k| at + k);
        }
        at += 16;
    }
    v[at..].iter().position(|&c| hit(c)).map(|k| at + k)
}

/// `\s*` from `i`: where the run of spaces ends.
#[inline]
pub fn skip_spaces<S: Seq + ?Sized>(s: &S, mut i: usize) -> usize {
    loop {
        let n = s.space_len(i);
        if n == 0 {
            return i;
        }
        i += n;
    }
}

/// The text of `units`, or the `defer:` of [`ILL_FORMED`] for units a Rust
/// string cannot hold.
pub fn units_to_string(units: &[u16]) -> Result<String, String> {
    if units.iter().all(|&u| u < 0x80) {
        // An ASCII text: a unit is a byte.
        let bytes: Vec<u8> = units.iter().map(|&u| u as u8).collect();
        return String::from_utf8(bytes).map_err(|_| ILL_FORMED.to_string());
    }
    String::from_utf16(units).map_err(|_| ILL_FORMED.to_string())
}

/// The text's code units, converted once (an ASCII text unit for byte).
pub fn units_of(text: &str) -> Vec<u16> {
    if text.is_ascii() {
        text.bytes().map(u16::from).collect()
    } else {
        text.encode_utf16().collect()
    }
}

/// One named function of a hook alone, for the parity tests (the
/// `debugPreParseStep` export): `name` is the reference function's in snake
/// case, `arg` its second argument (a path) where it has one. Text out as a
/// JSON string, a test's answer as `true` / `false`.
pub fn debug_step(name: &str, text: &str, arg: &str) -> Result<String, String> {
    let units = units_of(text);
    // Pascal's functions, by their names (`pre_parse_pascal`, `may_need_fixes`, …).
    if let Some(out) = pascal::debug_step(name, &units, arg) {
        return out;
    }
    let text_out = |out: Option<Vec<u16>>| -> Result<String, String> {
        let s = match out {
            Some(u) => units_to_string(&u)?,
            None => text.to_string(),
        };
        let mut json = String::new();
        crate::doc::values::push_json_str(&mut json, &s);
        Ok(json)
    };
    let path = (!arg.is_empty()).then_some(arg);
    match name {
        "blank_csharp_preprocessor_directives" => text_out(csharp::blank_csharp_preprocessor_directives(&units)),
        "blank_flow_syntax" => text_out(typescript::blank_flow_syntax(&units, path)),
        "blank_export_type_star" => text_out(typescript::blank_export_type_star(&units)),
        "blank_variance_annotations" => text_out(typescript::blank_variance_annotations(&units)),
        "blanks_export_type_star" => Ok(typescript::blanks_export_type_star(&units).to_string()),
        "has_flow_pragma" => Ok(typescript::has_flow_pragma(&units).to_string()),
        "export_type_star_hint" => Ok(typescript::export_type_star_hint(units.as_slice()).to_string()),
        "variance_hint" => Ok(typescript::variance_hint(units.as_slice()).to_string()),
        // The same hints read on the UTF-8 bytes, as the cheap test reads them.
        "export_type_star_hint_bytes" => Ok(typescript::export_type_star_hint(text.as_bytes()).to_string()),
        "variance_hint_bytes" => Ok(typescript::variance_hint(text.as_bytes()).to_string()),
        // Kotlin's four functions, and the three rewrites of the last one alone.
        "blank_kotlin_fun_interface" => text_out(kotlin::blank_kotlin_fun_interface(&units)),
        "blank_kotlin_qualified_receivers" => text_out(kotlin::blank_kotlin_qualified_receivers(&units)),
        "join_kotlin_split_constructors" => text_out(kotlin::join_kotlin_split_constructors(&units)),
        "rewrite_newer_kotlin_syntax" => text_out(kotlin::rewrite_newer_kotlin_syntax(&units)),
        "rewrite_kotlin_when_guards" => text_out(kotlin::rewrite_kotlin_when_guards(&units)),
        "rewrite_kotlin_open_ranges" => text_out(kotlin::rewrite_kotlin_open_ranges(&units)),
        "rewrite_kotlin_nullable_receivers" => text_out(kotlin::rewrite_kotlin_nullable_receivers(&units)),
        // The whole hook read as UTF-16 units, the other reading of an all-ASCII text.
        "kotlin_units" => text_out(kotlin::pre_parse_units(text)),
        "php_code_only" => text_out(Some(php::php_code_only(&units))),
        "php_brace_offsets_as_brackets" => text_out(php::php_brace_offsets_as_brackets(&units)),
        "join_swift_composition_continuations" => text_out(swift::join_swift_composition_continuations(&units)),
        // `COMPOSITION_HEAD.test(line)` and `COMPOSITION_CONTINUATION.exec(line)` on one line.
        "composition_head" => Ok(swift::composition_head(&units).to_string()),
        "composition_continuation" => Ok(match swift::composition_continuation(&units) {
            Some((amp, end)) => format!("[{amp},{end}]"),
            None => "null".to_string(),
        }),
        "ensure_trailing_newline" => {
            let mut json = String::new();
            crate::doc::values::push_json_str(&mut json, vbnet::ensure_trailing_newline(text).as_deref().unwrap_or(text));
            Ok(json)
        }
        // COBOL's free-format test: the deciding line's index and its indent, on units and on bytes.
        "cobol_deciding_line" | "cobol_deciding_line_bytes" => {
            let found = if name == "cobol_deciding_line" {
                cobol::deciding_line(units.as_slice(), units.len())
            } else {
                cobol::deciding_line(text.as_bytes(), text.len())
            };
            Ok(found.map_or_else(|| "null".to_string(), |(line, indent)| format!("[{line},{indent}]")))
        }
        "terminate_sql_includes" => text_out(cobol::terminate_sql_includes(&units)),
        // JavaScript's (`jsx-reserved-names.ts`), on units; `_bytes` on the
        // bytes of an all-ASCII text, the path `pre_parse` takes for one.
        "rename_reserved_jsx_names" => text_out(javascript::rename_reserved_jsx_names(&units)),
        "rename_reserved_jsx_names_bytes" => {
            let out = javascript::rename_reserved_jsx_names(ascii_bytes(text)?);
            text_out(out.map(|b| b.into_iter().map(u16::from).collect()))
        }
        "reserved_jsx_name_spans" => Ok(spans_json(javascript::reserved_jsx_name_spans(&units))),
        "reserved_jsx_name_spans_bytes" => Ok(spans_json(javascript::reserved_jsx_name_spans(ascii_bytes(text)?))),
        "may_hold_jsx" => Ok(javascript::may_hold_jsx(&units).to_string()),
        // `arg`: `from to carried` (carried `true` / `false`).
        "ends_on_value" => {
            let mut parts = arg.split(' ');
            let mut num = || parts.next().and_then(|p| p.parse::<usize>().ok()).ok_or_else(|| format!("ends_on_value: bad arg {arg:?}"));
            let (from, to) = (num()?, num()?);
            let carried = arg.ends_with(" true");
            if from > to || to > units.len() {
                return Err(format!("ends_on_value: bad range {arg:?}"));
            }
            Ok(javascript::ends_on_value(&units, from, to, carried).to_string())
        }
        // `arg`: the offset; the end (`-1` for none) and the spans pushed.
        "read_jsx_name" => {
            let from = arg.parse::<usize>().map_err(|_| format!("read_jsx_name: bad arg {arg:?}"))?;
            let mut spans = Vec::new();
            let end = javascript::read_jsx_name(&units, from, &mut spans).map_or(-1, |e| e as i64);
            Ok(format!("{{\"end\":{end},\"spans\":{}}}", spans_json(Some(spans))))
        }
        // A whole file's CommonJS references (`commonJsRequireRefs`), `arg`
        // the language, a newline and the path, as JSON; and their first test.
        "common_js_require_refs" => {
            let (language, path) = arg.split_once('\n').unwrap_or((arg, ""));
            Ok(crate::commonjs::debug_refs_json(path, text, language))
        }
        "includes_require" => Ok(crate::commonjs::may_require(text).to_string()),
        // `arg` is the language, a newline and the path: the cheap test of `apply`.
        "may_change" => {
            let (language, path) = arg.split_once('\n').unwrap_or((arg, ""));
            Ok(may_change(language, path, text).to_string())
        }
        // C's functions, and what C shares with C++ and Objective-C.
        c_step if c::STEPS.contains(&c_step) => c::debug_step(c_step, text, arg),
        // C++'s own functions.
        cpp_step if cpp::STEPS.contains(&cpp_step) => cpp::debug_step(cpp_step, text, arg),
        // Objective-C's own functions (its other two are C's, above).
        objc_step if objc::STEPS.contains(&objc_step) => objc::debug_step(objc_step, text, arg),
        // Objective-C++'s split (`languages/objcpp.ts`), function by function.
        objcpp_step if objcpp::STEPS.contains(&objcpp_step) => objcpp::debug_step(objcpp_step, text, arg),
        // The C++ macro-method pass's functions (no hook: what runs after a C++ file's walk).
        pass_step if cpp_macro_methods::STEPS.contains(&pass_step) => cpp_macro_methods::debug_step(pass_step, text, arg),
        other => Err(format!("no pre-parse step {other}")),
    }
}

/// The bytes of an all-ASCII text (its units), for a step's `_bytes` reading.
fn ascii_bytes(text: &str) -> Result<&[u8], String> {
    if text.is_ascii() {
        Ok(text.as_bytes())
    } else {
        Err("a _bytes step reads an all-ASCII text only".to_string())
    }
}

/// Spans as JSON: `[start,end,…]`, or `null` for a reading that stopped.
fn spans_json(spans: Option<Vec<usize>>) -> String {
    match spans {
        None => "null".to_string(),
        Some(v) => format!("[{}]", v.iter().map(|x| x.to_string()).collect::<Vec<_>>().join(",")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The two readings of a hint's text agree on every space of JavaScript,
    /// every character that is no space, and bytes that are no character's
    /// start.
    #[test]
    fn spaces_read_alike_on_units_and_bytes() {
        for cp in 0..=0xFFFFu32 {
            let Some(c) = char::from_u32(cp) else { continue };
            let s = c.to_string();
            let units: Vec<u16> = s.encode_utf16().collect();
            let bytes = s.as_bytes();
            let unit_len = units.as_slice().space_len(0);
            let byte_len = bytes.space_len(0);
            assert_eq!(unit_len > 0, byte_len > 0, "{cp:04X}");
            if byte_len > 0 {
                assert_eq!(byte_len, s.len(), "{cp:04X}");
            }
            for k in 1..bytes.len() {
                assert_eq!(bytes.space_len(k), 0, "{cp:04X} continuation byte {k}");
            }
        }
        let astral = "\u{1F600}";
        assert_eq!(astral.as_bytes().space_len(0), 0);
        assert_eq!(astral.encode_utf16().collect::<Vec<_>>().as_slice().space_len(0), 0);
        // A lead byte at the end of a cut slice reads no space.
        assert_eq!([0xE2u8, 0x80].as_slice().space_len(0), 0);
        assert_eq!(skip_spaces("  \u{A0}\u{2028}x".as_bytes(), 0), 7);
        assert_eq!(skip_spaces(units_of("  \u{A0}\u{2028}x").as_slice(), 0), 4);
    }

    /// `find_first` is `position`, at every length and place around its blocks.
    #[test]
    fn find_first_is_position() {
        for n in 0..70usize {
            for hit in 0..=n {
                let v: Vec<u16> = (0..n).map(|i| if i == hit { 7 } else { 1 }).collect();
                assert_eq!(find_first(&v, |c| c == 7), v.iter().position(|&c| c == 7), "{n} {hit}");
                let b: Vec<u8> = v.iter().map(|&c| c as u8).collect();
                assert_eq!(find_first(&b, |c| c == 7 || c == 9), b.iter().position(|&c| c == 7), "{n} {hit}");
            }
        }
    }

    #[test]
    fn apply_refuses_a_language_it_has_no_hook_for() {
        assert!(apply("java", "a.java", "x").is_err());
        assert!(apply("cpp", "a.cpp", "x").unwrap().text.is_none());
        assert!(apply("javascript", "a.js", "x").unwrap().text.is_none());
        assert_eq!(apply("jsx", "a.jsx", "<a class=\"b\"/>").unwrap().text.as_deref(), Some("<a $___$=\"b\"/>"));
        assert!(apply("typescript", "a.ts", "let a = 1;").unwrap().text.is_none());
        assert!(apply("csharp", "a.cs", "class A {}").unwrap().text.is_none());
        assert_eq!(apply("csharp", "a.cs", "#if X\nclass A {}\n#endif").unwrap().text.as_deref(), Some("     \nclass A {}\n      "));
    }

    /// No hook can write half of a surrogate pair: each blanks ASCII units
    /// and JavaScript's spaces (all in the BMP), or a whole line from a `#`
    /// to a line feed. A pair beside every construct each rewrites stays
    /// whole, and the empty text is as it is.
    #[test]
    fn no_hook_writes_half_a_pair() {
        let pair = "\u{1F600}";
        let shapes = [
            "#if X😀\n😀#else😀\n#endif😀",
            "export type * from 'x'😀;😀export type * as n from 'y';",
            "class A<😀in out T😀, in U> {}\ntype B<const out T> = T;😀",
            "// @flow\n😀const a: ?😀string = {|😀a: 1|}; import typeof😀 X from 'x'; opaque type T = 1; type O = {a: 1, ...};😀",
            "x = <a😀 class=\"😀\" for={😀}>😀<this.b😀 in />😀</a😀>;😀",
        ];
        for (language, path) in [("csharp", "a.cs"), ("typescript", "a.js"), ("tsx", "a.jsx"), ("typescript", "a.ts"), ("javascript", "a.js"), ("jsx", "a.jsx")] {
            for shape in shapes {
                for text in [shape.to_string(), shape.replace('😀', ""), format!("{pair}{shape}{pair}")] {
                    let out = apply(language, path, &text).expect("no deferral");
                    if let Some(t) = out.text {
                        // A pair is kept or blanked whole: every surrogate
                        // unit written is the one the text had there.
                        let (a, b) = (units_of(&text), units_of(&t));
                        assert_eq!(a.len(), b.len(), "{language} {text:?}");
                        for (k, (&x, &y)) in a.iter().zip(&b).enumerate() {
                            if (0xD800..0xE000).contains(&y) {
                                assert_eq!(x, y, "{language} {text:?} at {k}");
                            }
                            if (0xD800..0xE000).contains(&x) && y != x {
                                assert_eq!(y, b' ' as u16, "{language} {text:?} at {k}");
                                let mate = if x < 0xDC00 { k + 1 } else { k - 1 };
                                assert_eq!(b[mate], b' ' as u16, "{language} {text:?}: half a pair blanked at {k}");
                            }
                        }
                    }
                }
            }
            assert!(apply(language, path, "").unwrap().text.is_none());
        }
    }

    /// PHP, Swift, VB.NET and COBOL write no half of a pair either: PHP
    /// writes `[` and `]` over ASCII braces, Swift moves a `&` from between
    /// ASCII units to after one, VB.NET appends a line feed, COBOL puts ASCII
    /// at a line's start, after `END-EXEC`, or over the space or tab after it.
    /// A pair beside every construct each rewrites stays whole.
    #[test]
    fn no_hook_writes_half_a_pair_php_swift_vbnet_cobol() {
        for (language, shape) in [
            ("php", "😀<?php 😀$a😀{0}😀; $b->c{'😀'}; <<<E\n😀{$d{1}}\nE;\n😀"),
            ("swift", "😀\n  let a: A😀\n  & 😀B\n  typealias C = D\n  & 😀\n"),
            ("vbnet", "Module M😀"),
            ("cobol", "😀\nID DIVISION.😀\n😀 EXEC SQL INCLUDE A END-EXEC\n 😀\n EXEC SQL INCLUDE B END-EXEC 😀"),
            ("cobol", "       ID DIVISION.😀\n EXEC SQL INCLUDE A END-EXEC\t😀\n😀"),
        ] {
            for text in [shape.to_string(), shape.replace('😀', "")] {
                let out = apply(language, "a.x", &text).expect("no deferral");
                let t = out.text.expect("the hook changes the text");
                // Every pair of the text is in the output, and no surrogate stands alone.
                assert_eq!(t.matches('😀').count(), text.matches('😀').count(), "{language} {text:?}");
                assert!(String::from_utf16(&units_of(&t)).is_ok(), "{language} {text:?}");
            }
        }
    }

    /// The budget for the text a hook wrote, against `resolveParseBudgetMs`
    /// computed directly from each length, for bases under, at and over the
    /// cap and lengths on each side of a step.
    #[test]
    fn the_budget_follows_the_text_the_hook_wrote() {
        let resolve = |base: u32, len: usize| -> u32 {
            let scaled = base + (len / BUDGET_STEP_UNITS) as u32 * BUDGET_STEP_MS;
            scaled.min(base.max(BUDGET_SCALED_MAX_MS))
        };
        for base in [0u32, 1, 50, 5_000, 9_999, 10_000, 15_000, 19_999, 20_000, 25_000] {
            for (w, grow) in [(0usize, 1usize), (99_999, 1), (99_999, 2), (100_000, 1), (99_993, 7), (99_990, 20_000), (150_000, 60_000), (199_999, 1), (250_000, 1), (5, 0)] {
                let written = "a".repeat(w);
                let rewritten = "a".repeat(w + grow);
                let got = rewritten_budget(Some(resolve(base, w)), &written, Some(&rewritten));
                assert_eq!(got, Some(resolve(base, w + grow)), "base {base} written {w} rewritten {}", w + grow);
            }
        }
        // Units, not bytes: a text outside ASCII is counted in UTF-16 units.
        let written = "é".repeat(99_999);
        let rewritten = format!("{written}\n");
        assert_eq!(rewritten_budget(Some(10_000), &written, Some(&rewritten)), Some(20_000));
        let wide = "😀".repeat(50_000); // 100,000 units, 200,000 bytes
        assert_eq!(rewritten_budget(Some(20_000), &wide, Some(&format!("{wide}\n"))), Some(20_000));
        let short = "😀".repeat(49_999); // 99,998 units
        assert_eq!(rewritten_budget(Some(10), &short, Some(&format!("{short}\n"))), Some(10));
        assert_eq!(rewritten_budget(Some(10), &short, Some(&format!("{short}\n\n"))), Some(10_010));
        assert_eq!(rewritten_budget(None, "a", Some("a\n")), None);
        assert_eq!(rewritten_budget(Some(7), "a", None), Some(7));
    }

    /// ArkTS takes TypeScript's hook under its own id: the same text, the
    /// same re-export verdict and the same cheap test, by the file's path
    /// (Flow's path test included), and no half of a pair.
    #[test]
    fn arkts_is_typescripts_hook() {
        let texts = [
            "",
            "let a = 1;\n",
            "export type * from './t';\nexport { a } from './a';\n",
            "interface I<out A, in B> {}\n@Component struct S<in T> { build() {} }\n",
            "// @flow\nconst a: ?string = f();\ntype T = {| a: number |};\n",
            "\u{1F600}export type * as n from 'y';\u{1F600}class A<\u{1F600}in T> {}",
        ];
        for path in ["src/a.ets", "src/a.js", "src/a.ts", ""] {
            for text in texts {
                let (a, t) = (apply("arkts", path, text).unwrap(), apply("typescript", path, text).unwrap());
                assert_eq!(a.text, t.text, "{path} {text:?}");
                assert_eq!(a.re_exports_as_written, t.re_exports_as_written, "{path} {text:?}");
                assert_eq!(may_change("arkts", path, text), may_change("typescript", path, text), "{path} {text:?}");
                if let Some(out) = a.text {
                    assert_eq!(units_of(&out).len(), units_of(text).len());
                }
            }
        }
        assert!(apply("arkts", "src/a.ets", "export type * from './t';\n").unwrap().re_exports_as_written);
        assert!(PRE_PARSE.contains(&"arkts"));
    }
}
