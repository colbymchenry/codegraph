//! Objective-C's `preParse` (languages/objc.ts):
//! `blankLoneMacroLines(rewriteFoundationEnumMacros(rewriteRctExternShims(source)), OBJC_LONE_MACROS)`.
//!
//! `rewriteRctExternShims` (languages/objc-rn-extern.ts) is ported here,
//! function by function: a React Native extern shim
//! (`@interface RCT_EXTERN_MODULE(Name, Super)` … `@end`) is written as the
//! implementation its macros expand to, at the same length. The other two
//! rewrites are C's, shared ([`super::ccpp`]): `rewriteFoundationEnumMacros`
//! (no raw-string mask is made around this hook, unlike C's and C++'s) and
//! `blankLoneMacroLines` with Objective-C's rules ([`OBJC_LONE_MACROS`]: the
//! code after the macro may start with `@`, and a macro that is a body's only
//! statement stays).
//!
//! Every function works on a text of [`Unit`]s, as C's do: a text all ASCII
//! is rewritten as its bytes, any other as its UTF-16 code units. Every write
//! is ASCII (a space, `@implementation`, `enum`), and the hook keeps the
//! text's length: nothing here changes it.
//!
//! The scanner reads char codes as the reference does. `charCodeAt` past the
//! end is NaN and `source[k]` undefined, which equal nothing: [`at`] gives
//! [`END`] there, which no test accepts.

use super::ccpp::*;
use crate::jstext::is_word;

/// The cheap test: whether the hook may change `text`, on its bytes. Every
/// rewrite needs a `_` in the text it is given (`RCT_EXTERN_`, `NS_` or
/// `CF_`, a lone macro with a `_`), and none writes one (they write spaces,
/// `@implementation` and `enum`), so a text without one is as it is. A text
/// all ASCII is its own units, and the three first tests are read on its
/// bytes exactly: `source.includes('RCT_EXTERN_')` (when it fails the shims'
/// rewrite gives its input back, so the other two are given the text as
/// written), `rewriteFoundationEnumMacros`' hint (when it fails that rewrite
/// gives its input back too), `blankLoneMacroLines`' hint. A text with a unit
/// outside ASCII passes when it holds a `_` (its spaces and line terminators
/// outside ASCII are not read on bytes). Exact on an ASCII text with respect
/// to the three first tests, wider on any other; never narrower.
pub fn may_change(text: &str) -> bool {
    let b = text.as_bytes();
    if super::find_first(b, |c| c == b'_').is_none() {
        return false;
    }
    if !text.is_ascii() {
        return true;
    }
    find_ascii(b, 0, b"RCT_EXTERN_").is_some() || foundation_enum_hint(b) || lone_macro_hint(b)
}

/// The hook on a whole file's text: `Ok(None)` for the text as it is, the
/// text it writes, or the `defer:` of [`super::ILL_FORMED`], which this hook
/// cannot reach: every unit it writes over is blanked with its whole span,
/// and every span starts at an ASCII unit and ends after one (a shim's head,
/// a macro's name to its `)` or `;`, the first argument of a remapped head
/// up to the `,` and the spaces before the name), so a surrogate pair is
/// blanked whole or not at all.
pub fn pre_parse(text: &str) -> Result<Option<String>, String> {
    if !may_change(text) {
        return Ok(None);
    }
    if text.is_ascii() {
        let mut v = text.as_bytes().to_vec();
        if !pre_parse_objc(&mut v) || v == text.as_bytes() {
            return Ok(None);
        }
        // ASCII in, ASCII out: every write is ASCII.
        return String::from_utf8(v).map(Some).map_err(|_| super::ILL_FORMED.to_string());
    }
    let mut v: Vec<u16> = text.encode_utf16().collect();
    if !pre_parse_objc(&mut v) || v.iter().copied().eq(text.encode_utf16()) {
        return Ok(None);
    }
    super::units_to_string(&v).map(Some)
}

/// The composition, in place: the shims, then the Foundation enum macros
/// (matched on `maskCppCode` of the text the shims' rewrite wrote, a mask of
/// its own: the reference's memo only ever spares a second masking of an
/// equal text), then the lone macro lines with Objective-C's rules. Whether
/// any of them wrote.
pub fn pre_parse_objc<T: Unit>(v: &mut [T]) -> bool {
    let shims = rewrite_rct_extern_shims(v);
    let mut mask = CodeMask::<T>::new(true);
    let enums = rewrite_foundation_enum_macros(v, &mut mask);
    let lone = blank_lone_macro_lines(v, OBJC_LONE_MACROS);
    shims || enums || lone
}

const SLASH: u32 = 47;
const STAR: u32 = 42;
const QUOTE: u32 = 34;
const APOSTROPHE: u32 = 39;
const BACKSLASH: u32 = 92;
const NEWLINE: u32 = 10;
const OPEN: u32 = 40;
const CLOSE: u32 = 41;
const AT: u32 = 64;
const OPEN_BRACE: u32 = 123;
const CLOSE_BRACE: u32 = 125;

/// `isNameCode(c)`: `[A-Za-z0-9_]`, false for NaN (past the end).
#[inline]
fn name_code(c: u32) -> bool {
    c < 0x80 && is_word(c as u16)
}

/// `skipCommentOrLiteral(source, at)`: where the comment, string or
/// character literal that starts at `at` ends (the index after it), or `at`
/// when none starts there.
///
/// - `//`: `source.indexOf('\n', at)`, the line feed itself (the comment ends
///   BEFORE it), or the text's length.
/// - `/*`: `source.indexOf('*/', at + 2) + 2`, or the length.
/// - `"` or `'`: from `at + 1`, a `\` takes the unit after it (whatever it
///   is, a line feed or a quote included); the same quote closes it (the
///   index after it); a line feed ends it unclosed (the index OF the line
///   feed); the end of the text ends it (the length). A `\` as the last unit
///   steps past the end, and the loop stops there: the length.
/// - anything else, a lone `/` included, and a place past the end: `at`.
pub fn skip_comment_or_literal<T: Unit>(v: &[T], at_: usize) -> usize {
    let c = at(v, at_);
    if c == SLASH {
        let next = at(v, at_ + 1);
        if next == SLASH {
            return find(v, at_, |u| u == 0x0A).unwrap_or(v.len());
        }
        if next == STAR {
            return find_ascii(v, at_ + 2, b"*/").map_or(v.len(), |e| e + 2);
        }
        return at_;
    }
    if c == QUOTE || c == APOSTROPHE {
        let mut i = at_ + 1;
        while i < v.len() {
            let d = u32::from(v[i].u());
            if d == BACKSLASH {
                i += 1;
            } else if d == c {
                return i + 1;
            } else if d == NEWLINE {
                return i;
            }
            i += 1;
        }
        return v.len();
    }
    at_
}

/// `closingParen(source, open)`: the index of the `)` that closes the `(` at
/// `open` (depth counted from `open`, comments and literals stepped over),
/// or `None` for -1 (the text ends first). Depth never goes below zero: the
/// first `)` that brings it to zero is the answer, and a `)` before any `(`
/// (only when `open` is no `(`) takes it to -1, which nothing brings back to
/// zero but a `(` and a `)` after it.
pub fn closing_paren<T: Unit>(v: &[T], open: usize) -> Option<usize> {
    let mut depth: i64 = 0;
    let mut i = open;
    while i < v.len() {
        let past = skip_comment_or_literal(v, i);
        if past > i {
            i = past;
            continue;
        }
        let c = u32::from(v[i].u());
        if c == OPEN {
            depth += 1;
        } else if c == CLOSE {
            depth -= 1;
            if depth == 0 {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

/// `classNameSpan(source, from, to, remap)`: where the native class's name
/// is written among a shim head's arguments, `[from, to)`: the first of
/// `RCT_EXTERN_MODULE(Name, Super)`, the second of
/// `RCT_EXTERN_REMAP_MODULE(jsName, Name, Super)` (after the first `,` at or
/// after `from`, read with `indexOf`: one in a string or a comment counts,
/// and one at or past `to` is none). `\s` is JavaScript's, read on one unit
/// (`/\s/.test(source[k])`: a surrogate is no space); the name is a run of
/// `[A-Za-z0-9_]` up to `to`; none, or one that starts with a digit, is no
/// name; after it and its spaces, `to` itself or a `,`. `None` for null.
pub fn class_name_span<T: Unit>(v: &[T], from: usize, to: usize, remap: bool) -> Option<(usize, usize)> {
    let mut start = from;
    if remap {
        let comma = find(v, from, |u| u == u16::from(b','))?;
        if comma >= to {
            return None;
        }
        start = comma + 1;
    }
    while start < to && space_at(v, start) {
        start += 1;
    }
    let mut end = start;
    while end < to && name_code(at(v, end)) {
        end += 1;
    }
    if end == start || matches!(at(v, start), 48..=57) {
        return None;
    }
    let mut after = end;
    while after < to && space_at(v, after) {
        after += 1;
    }
    (after == to || is(v, after, b',')).then_some((start, end))
}

/// `RN_MACRO.test(word)`, `/^_?RCT_[A-Z0-9_]+$/`, on `[i, end)`, a run of
/// name units. `_?` is greedy: with a `_` first it is taken and `RCT_` must
/// follow; given back, `RCT_` would have to start at the `_`, which it does
/// not. Then one or more of `[A-Z0-9_]` to the end of the word (`$` without
/// `m` is the end of the string, the word's end): every unit after `RCT_`
/// in that class, and at least one.
fn rn_macro<T: Unit>(v: &[T], i: usize, end: usize) -> bool {
    let k = if is(v, i, b'_') { i + 1 } else { i };
    k + 4 < end && has(v, k, b"RCT_") && v[k + 4..end].iter().all(|c| matches!(c.u(), 0x41..=0x5A | 0x30..=0x39 | 0x5F))
}

/// `scanShimBody(source, from, spans)`: the spans to blank in a shim's body,
/// which starts at `from` (each bodiless macro of React Native's that stands
/// among the body's declarations, pushed in order), and where the body's
/// `@end` is; `None` for -1, when it has none or a macro's parentheses do not
/// close.
///
/// Comments and literals are stepped over. An `@` is the body's end when
/// `@end` stands there and no name unit follows it (NaN at the text's end
/// is none). `{` and `}` count the depth, never below zero. A word (a run of
/// name units, a digit-led one included, read whole) is a macro to blank only
/// at depth 0, when it starts with `_` or `R`, the units after it that are
/// spaces or tabs (`source[open] === ' ' || '\t'`, nothing else) end at a
/// `(`, and it is [`rn_macro`]. Its `)` ([`closing_paren`]; none: -1). Then
/// `\s*` after the `)`: a `{` there is a body, and the macro is left (the
/// scan goes on after its `)`); otherwise the span runs to the `)`, or to a
/// `;` after spaces and tabs (taken with it), and the scan goes on after it.
pub fn scan_shim_body<T: Unit>(v: &[T], from: usize, spans: &mut Vec<(usize, usize)>) -> Option<usize> {
    let n = v.len();
    let mut braces: u64 = 0;
    let mut i = from;
    while i < n {
        let past = skip_comment_or_literal(v, i);
        if past > i {
            i = past;
            continue;
        }
        let c = u32::from(v[i].u());
        if c == AT {
            if has(v, i, b"@end") && !name_code(at(v, i + 4)) {
                return Some(i);
            }
            i += 1;
            continue;
        }
        if c == OPEN_BRACE || c == CLOSE_BRACE {
            braces = if c == OPEN_BRACE { braces + 1 } else { braces.saturating_sub(1) };
            i += 1;
            continue;
        }
        if !name_code(c) {
            i += 1;
            continue;
        }
        let mut end = i + 1;
        while end < n && name_code(u32::from(v[end].u())) {
            end += 1;
        }
        if braces > 0 || (c != 95 && c != 82) {
            // Inside a method, or not `_…` or `R…`: no macro of React Native's to blank.
            i = end;
            continue;
        }
        let open = skip_blank(v, end);
        if at(v, open) != OPEN || !rn_macro(v, i, end) {
            i = end;
            continue;
        }
        let close = closing_paren(v, open)?;
        // What follows the invocation: a body (leave the macro), a `;` (its own), or the next thing.
        let after = skip_space(v, close + 1);
        if is(v, after, b'{') {
            i = close + 1;
            continue;
        }
        let s = skip_blank(v, close + 1);
        let stop = if is(v, s, b';') { s + 1 } else { close + 1 };
        spans.push((i, stop));
        i = stop;
    }
    None
}

/// `SHIM_HEAD` (`/@interface[ \t]+RCT_EXTERN_(REMAP_)?MODULE\s*\(/y`) at
/// `i`: the length of the match and whether `REMAP_` was taken, or `None`.
/// Sticky: it matches at `i` only. `[ \t]+` is greedy and followed by `R`,
/// outside its class, so it is read whole; the group is tried first, and
/// skipping it leaves `R` where `MODULE` must start, so it is taken whenever
/// `REMAP_MODULE` is written and the match fails when `REMAP_` is not
/// followed by `MODULE`. `\s*` is JavaScript's (U+00A0, U+FEFF, U+2028,
/// U+2029 among them, one unit each), greedy, and followed by `(`.
fn shim_head<T: Unit>(v: &[T], i: usize) -> Option<(usize, bool)> {
    if !has(v, i, b"@interface") {
        return None;
    }
    let k = skip_blank(v, i + 10);
    if k == i + 10 || !has(v, k, b"RCT_EXTERN_") {
        return None;
    }
    let mut k = k + 11;
    let remap = has(v, k, b"REMAP_");
    if remap {
        k += 6;
    }
    if !has(v, k, b"MODULE") {
        return None;
    }
    let k = skip_space(v, k + 6);
    is(v, k, b'(').then_some((k + 1 - i, remap))
}

/// `rewriteRctExternShims(source)` in place: whether it wrote. The first
/// test is the reference's, `source.includes('RCT_EXTERN_')`.
///
/// The reference scans `source` and writes the parts of its output from it.
/// The scan steps over comments and literals and tries the head only at an
/// `@` (any other unit moves one on: [`skip_comment_or_literal`] gives `at`
/// for anything but `/`, `"` and `'`, so the scan jumps to the next of those
/// four units). A head whose `(` does not close, whose arguments name no
/// class, or whose body has no `@end` (or a macro there that does not close)
/// is left as written, and the scan goes on right after the head's `(`.
/// Otherwise the shim is written: `@implementation` over the head's first 15
/// units, the rest of the head up to the name blanked (`[^\n\r]` becomes a
/// space: a line end is kept), the name kept, the rest up to the `)`
/// blanked, each span of the body blanked the same way; and the scan goes on
/// after the `@end`. Every write lies before that `@end` and every later read
/// after it, and each shim is read whole before it is written, so writing in
/// place is writing into a copy. `@implementation` is shorter than the least
/// a head has before its name (`@interface RCT_EXTERN_MODULE(`, 29 units).
pub fn rewrite_rct_extern_shims<T: Unit>(v: &mut [T]) -> bool {
    if find_ascii(v, 0, b"RCT_EXTERN_").is_none() {
        return false;
    }
    let n = v.len();
    let mut changed = false;
    let mut i = 0;
    while i < n {
        let past = skip_comment_or_literal(v, i);
        if past > i {
            i = past;
            continue;
        }
        if u32::from(v[i].u()) != AT {
            // The next unit at which either test can hold: `/`, `"`, `'` or `@`.
            i = find(v, i + 1, |u| matches!(u, 0x2F | 0x22 | 0x27 | 0x40)).unwrap_or(n);
            continue;
        }
        let Some((head, remap)) = shim_head(v, i) else {
            i += 1;
            continue;
        };
        let open = i + head - 1;
        let close = closing_paren(v, open);
        let name = close.and_then(|close| class_name_span(v, open + 1, close, remap));
        let mut spans = Vec::new();
        let end = match (name, close) {
            (Some(_), Some(close)) => scan_shim_body(v, close + 1, &mut spans),
            _ => None,
        };
        let (Some((name_start, name_end)), Some(close), Some(end)) = (name, close, end) else {
            i += head;
            continue;
        };
        for (k, &b) in b"@implementation".iter().enumerate() {
            v[i + k] = T::of(b);
        }
        blank_keep_crlf(v, i + 15, name_start);
        blank_keep_crlf(v, name_end, close + 1);
        for &(from, to) in &spans {
            blank_keep_crlf(v, from, to);
        }
        changed = true;
        i = end + 4;
    }
    changed
}

// --- test support ------------------------------------------------------------------

/// The names [`debug_step`] answers. `blank_lone_macro_lines` and
/// `rewrite_foundation_enum_macros` are C's steps (`blank_lone_macro_lines`
/// with `arg` `objc` takes Objective-C's rules).
pub const STEPS: &[&str] = &[
    "rewrite_rct_extern_shims",
    "skip_comment_or_literal",
    "closing_paren",
    "class_name_span",
    "scan_shim_body",
    "pre_parse_objc",
    "pre_parse_objc_wide",
];

/// One function of the hook alone, on `text`'s UTF-16 units (positions in
/// them, as the reference's), as JSON. `arg`: `skip_comment_or_literal` the
/// position `at`; `closing_paren` the position of the `(` (the answer, or
/// -1); `class_name_span` `from,to` and `,remap` for the remap form (the
/// pair, or `null`); `scan_shim_body` the position `from` (`{"end": n,
/// "spans": [[a, b], …]}`, `end` -1 for none: the spans pushed before it
/// gave up included). `pre_parse_objc` is the hook as `apply` runs it (a
/// text all ASCII as its bytes), `pre_parse_objc_wide` the same on units
/// whatever the text.
pub fn debug_step(name: &str, text: &str, arg: &str) -> Result<String, String> {
    let mut v: Vec<u16> = text.encode_utf16().collect();
    let num = |s: &str| s.trim().parse::<usize>().map_err(|_| format!("{name}: not a position: {s:?}"));
    let signed = |x: Option<usize>| x.map_or("-1".to_string(), |k| k.to_string());
    let json_text = |units: &[u16]| -> Result<String, String> {
        let mut out = String::new();
        crate::doc::values::push_json_str(&mut out, &super::units_to_string(units)?);
        Ok(out)
    };
    match name {
        "rewrite_rct_extern_shims" => {
            rewrite_rct_extern_shims(&mut v);
            json_text(&v)
        }
        "skip_comment_or_literal" => Ok(skip_comment_or_literal(&v, num(arg)?).to_string()),
        "closing_paren" => Ok(signed(closing_paren(&v, num(arg)?))),
        "class_name_span" => {
            let parts: Vec<&str> = arg.split(',').collect();
            if parts.len() < 2 {
                return Err(format!("{name}: arg is from,to[,remap]"));
            }
            let remap = parts.get(2).is_some_and(|p| p.trim() == "remap");
            Ok(match class_name_span(&v, num(parts[0])?, num(parts[1])?, remap) {
                Some((a, b)) => format!("[{a},{b}]"),
                None => "null".to_string(),
            })
        }
        "scan_shim_body" => {
            let mut spans = Vec::new();
            let end = scan_shim_body(&v, num(arg)?, &mut spans);
            let items: Vec<String> = spans.iter().map(|(a, b)| format!("[{a},{b}]")).collect();
            Ok(format!("{{\"end\":{},\"spans\":[{}]}}", signed(end), items.join(",")))
        }
        "pre_parse_objc" => {
            let out = pre_parse(text)?.unwrap_or_else(|| text.to_string());
            let mut json = String::new();
            crate::doc::values::push_json_str(&mut json, &out);
            Ok(json)
        }
        "pre_parse_objc_wide" => {
            pre_parse_objc(&mut v);
            json_text(&v)
        }
        other => Err(format!("no pre-parse step {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn units(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    /// The hook on `t`, the text itself for "as it is".
    fn hook(t: &str) -> String {
        pre_parse(t).unwrap().unwrap_or_else(|| t.to_string())
    }

    fn step(name: &str, t: &str, arg: &str) -> String {
        debug_step(name, t, arg).unwrap()
    }

    /// Every expectation below was computed by running the reference's
    /// function in Node (objc-rn-extern.ts transpiled as it is, its
    /// module-local functions exported), not written from a reading of it.
    const CASES: &[(&str, &str, &str, &str)] = &[
        ("skip_comment_or_literal", "// a\nb", "0", "4"),
        ("skip_comment_or_literal", "// a", "0", "4"),
        ("skip_comment_or_literal", "/* a */b", "0", "7"),
        ("skip_comment_or_literal", "/* a *", "0", "6"),
        ("skip_comment_or_literal", "/*/", "0", "3"),
        ("skip_comment_or_literal", "/ x", "0", "0"),
        ("skip_comment_or_literal", "/", "0", "0"),
        ("skip_comment_or_literal", "x", "0", "0"),
        ("skip_comment_or_literal", "x", "5", "5"),
        ("skip_comment_or_literal", "\"a'b\" c", "0", "5"),
        ("skip_comment_or_literal", "'a\"b' c", "0", "5"),
        ("skip_comment_or_literal", "\"ab\ncd\"", "0", "3"),
        ("skip_comment_or_literal", "\"a\\\nb\" c", "0", "6"),
        ("skip_comment_or_literal", "\"a\\\"b\" c", "0", "6"),
        ("skip_comment_or_literal", "\"ab\\", "0", "4"),
        ("skip_comment_or_literal", "\"ab", "0", "3"),
        ("skip_comment_or_literal", "\"a\rb\" c", "0", "5"),
        ("skip_comment_or_literal", "\"a\u{2028}b\" c", "0", "5"),
        ("skip_comment_or_literal", "\"a\\\r\nb\" c", "0", "4"),
        ("skip_comment_or_literal", "\"\u{1f600}\" c", "0", "4"),
        ("closing_paren", "(a(b)c)d", "0", "6"),
        ("closing_paren", "(a, \")\", ')', /* ) */ // )\n b)", "0", "29"),
        ("closing_paren", "(a(b)", "0", "-1"),
        ("closing_paren", "x)(a)", "0", "-1"),
        ("closing_paren", "x)(a))", "0", "-1"),
        ("closing_paren", "(", "3", "-1"),
        ("closing_paren", "(a // )", "0", "-1"),
        ("class_name_span", "( Name , Super)", "1,14", "[2,6]"),
        ("class_name_span", "(\u{a0}\u{feff}Name\u{2028},S)", "1,10", "[3,7]"),
        ("class_name_span", "(\u{85}Name, S)", "1,10", "null"),
        ("class_name_span", "(1Name, S)", "1,9", "null"),
        ("class_name_span", "(Na-me, S)", "1,9", "null"),
        ("class_name_span", "(Name)", "1,5", "[1,5]"),
        ("class_name_span", "()", "1,1", "null"),
        ("class_name_span", "(js, Name, S)", "1,12,remap", "[5,9]"),
        ("class_name_span", "(\"a,b\", Name, S)", "1,15,remap", "null"),
        ("class_name_span", "(js Name)", "1,8,remap", "null"),
        ("class_name_span", "(js,)", "1,4,remap", "null"),
        ("class_name_span", "(a, b) , c", "1,5,remap", "[4,5]"),
        ("class_name_span", "(Name, S)", "1,8", "[1,5]"),
        ("class_name_span", "(Name\u{e9}, S)", "1,9", "null"),
        ("class_name_span", "abc", "0,100", "null"),
        ("scan_shim_body", "\nRCT_EXTERN_METHOD(a:(T *)b)\nRCT_EXPORT_VIEW_PROPERTY(p, BOOL) ;\n@end", "0", "{\"end\":65,\"spans\":[[1,28],[29,64]]}"),
        ("scan_shim_body", "RCT_CUSTOM_VIEW_PROPERTY(p, T, V) {\n RCT_X(y);\n}\n@end", "0", "{\"end\":49,\"spans\":[]}"),
        ("scan_shim_body", "+ (BOOL)f { RCT_X(1); }\n_RCT_EXTERN_REMAP_METHOD(a, b, NO)\n@endx\n@end ", "0", "{\"end\":65,\"spans\":[[24,58]]}"),
        ("scan_shim_body", "RCT_X\t (a)\t;b RCT_ (c) RCT_extern(d) xRCT_Y(e) 9RCT_Z(f) RCT_W\n(g)\n@end", "0", "{\"end\":67,\"spans\":[[0,12]]}"),
        ("scan_shim_body", "} } RCT_A(1)\n@end", "0", "{\"end\":13,\"spans\":[[4,12]]}"),
        ("scan_shim_body", "RCT_A(1) RCT_B(2\n@end", "0", "{\"end\":-1,\"spans\":[[0,8]]}"),
        ("scan_shim_body", "RCT_A(1) \"@end\" // @end\n/* @end */ @end", "0", "{\"end\":35,\"spans\":[[0,8]]}"),
        ("scan_shim_body", "RCT_A(1)", "0", "{\"end\":-1,\"spans\":[[0,8]]}"),
        ("scan_shim_body", "@end", "0", "{\"end\":0,\"spans\":[]}"),
        ("scan_shim_body", "@en", "0", "{\"end\":-1,\"spans\":[]}"),
        ("scan_shim_body", "RCT_A(1)\n{\n}\n@end", "0", "{\"end\":13,\"spans\":[]}"),
        ("scan_shim_body", "RCT_A(1)\u{a0}\u{2028}{ }\n@end_\n@end1 @end@", "0", "{\"end\":26,\"spans\":[]}"),
        ("scan_shim_body", "__RCT_A(1) _RCT_(2) _RCT__(3) RCT_a(4) RCT_9(5)\n@end", "0", "{\"end\":48,\"spans\":[[20,29],[39,47]]}"),
        ("scan_shim_body", "RCT_A(1)", "9", "{\"end\":-1,\"spans\":[]}"),
        ("rewrite_rct_extern_shims", "@interface RCT_EXTERN_MODULE(CaptureView, RCTEventEmitter)\nRCT_EXTERN_METHOD(start:(NSString *)name resolver:(RCTPromiseResolveBlock)resolve)\nRCT_EXPORT_VIEW_PROPERTY(isActive, BOOL);\n+ (BOOL)requiresMainQueueSetup { return NO; }\n@end\n", "", "@implementation              CaptureView                  \n                                                                                  \n                                         \n+ (BOOL)requiresMainQueueSetup { return NO; }\n@end\n"),
        ("rewrite_rct_extern_shims", "@interface\tRCT_EXTERN_REMAP_MODULE (js,\r\n Name, Super)\r\nRCT_EXTERN_METHOD(x)\r\n@end", "", "@implementation                        \r\n Name        \r\n                    \r\n@end"),
        ("rewrite_rct_extern_shims", "@interface RCT_EXTERN_MODULE(A, B)\nRCT_EXTERN_METHOD(x)\n@interface RCT_EXTERN_MODULE(C, D)\nRCT_EXTERN_METHOD(y)\n@end", "", "@implementation              A    \n                    \n@interface                        \n                    \n@end"),
        ("rewrite_rct_extern_shims", "// @interface RCT_EXTERN_MODULE(A, B)\n\"@interface RCT_EXTERN_MODULE(C, D)\"\n@interface RCT_EXTERN_MODULE(1A, B)\nRCT_EXTERN_METHOD(x)\n@end", "", "// @interface RCT_EXTERN_MODULE(A, B)\n\"@interface RCT_EXTERN_MODULE(C, D)\"\n@interface RCT_EXTERN_MODULE(1A, B)\nRCT_EXTERN_METHOD(x)\n@end"),
        ("rewrite_rct_extern_shims", "@interface  RCT_EXTERN_REMAPX_MODULE(A, B)\n@end @interface RCT_EXTERN_MODULE(A, B @end", "", "@interface  RCT_EXTERN_REMAPX_MODULE(A, B)\n@end @interface RCT_EXTERN_MODULE(A, B @end"),
        ("rewrite_rct_extern_shims", "@interface RCT_EXTERN_MODULE(A, B)\n@end@interface RCT_EXTERN_MODULE(C, D)\n@end", "", "@implementation              A    \n@end@implementation              C    \n@end"),
        ("rewrite_rct_extern_shims", "", "", ""),
        ("rewrite_rct_extern_shims", "RCT_EXTERN_", "", "RCT_EXTERN_"),
        ("rewrite_rct_extern_shims", "@interface RCT_EXTERN_MODULE(A, B)", "", "@interface RCT_EXTERN_MODULE(A, B)"),
        ("rewrite_rct_extern_shims", "@interface RCT_EXTERN_MODULE(\u{1f600}, B)\nRCT_EXTERN_METHOD(\u{1f600})\n@end", "", "@interface RCT_EXTERN_MODULE(\u{1f600}, B)\nRCT_EXTERN_METHOD(\u{1f600})\n@end"),
        ("rewrite_rct_extern_shims", "@interface RCT_EXTERN_REMAP_MODULE(\u{1f600}, B, C)\nRCT_EXTERN_METHOD(\u{1f600})\n@end", "", "@implementation                        B    \n                     \n@end"),
        ("rewrite_rct_extern_shims", "@interface RCT_EXTERN_MODULE\u{a0}\u{2028}(A, B)\n@end", "", "@implementation                A    \n@end"),
        ("rewrite_rct_extern_shims", "@interface RCT_EXTERN_MODULE\u{85}(A, B)\n@end", "", "@interface RCT_EXTERN_MODULE\u{85}(A, B)\n@end"),
        ("rewrite_rct_extern_shims", "@interfaceRCT_EXTERN_MODULE(A, B)\n@end @interface \t RCT_EXTERN_MODULE(A)\n@end", "", "@interfaceRCT_EXTERN_MODULE(A, B)\n@end @implementation                A \n@end"),
        ("rewrite_rct_extern_shims", "@interface RCT_EXTERN_MODULE(A, B) RCT_X(1\n@end @interface RCT_EXTERN_MODULE(C, D)\n@end", "", "@interface RCT_EXTERN_MODULE(A, B) RCT_X(1\n@end @implementation              C    \n@end"),
        ("rewrite_rct_extern_shims", "@\"@interface RCT_EXTERN_MODULE(A, B)\" @interface RCT_EXTERN_MODULE(C, D)\n@end", "", "@\"@interface RCT_EXTERN_MODULE(A, B)\" @implementation              C    \n@end"),
        ("rewrite_rct_extern_shims", "@interface RCT_EXTERN_MODULE(A, B)\nRCT_EXTERN_METHOD(f:(id)x)'\n@end\n@end", "", "@implementation              A    \n                          '\n@end\n@end"),
        ("pre_parse_objc", "#import <Foundation/Foundation.h>\nNS_ASSUME_NONNULL_BEGIN\ntypedef NS_ENUM(NSInteger, Kind) {\n  KindA,\n};\n@interface X\n- (void)f { OF_UNRECOGNIZED_SELECTOR }\n- (void)g {\nOF_UNRECOGNIZED_SELECTOR\n}\n@end\nNS_ASSUME_NONNULL_END\n", "", "#import <Foundation/Foundation.h>\n                       \n        enum               Kind  {\n  KindA,\n};\n@interface X\n- (void)f { OF_UNRECOGNIZED_SELECTOR }\n- (void)g {\nOF_UNRECOGNIZED_SELECTOR\n}\n@end\n                     \n"),
        ("pre_parse_objc", "@interface RCT_EXTERN_MODULE(A, B)\nRCT_EXTERN_METHOD(x)\nFOO_BAR RCT_EXTERN_METHOD(y)\n@end\n", "", "@implementation              A    \n                    \n                            \n@end\n"),
        ("pre_parse_objc", "typedef NS_ENUM(NSInteger,\nMY_KIND) {\n  A\n};\n", "", "        enum              \nMY_KIND  {\n  A\n};\n"),
        ("pre_parse_objc", "x;\nAB_C\u{2028}@end", "", "x;\nAB_C\u{2028}@end"),
        ("pre_parse_objc", "{\nAB_C\n}\n{ // c\nAB_C // d\n}\n", "", "{\nAB_C\n}\n{ // c\nAB_C // d\n}\n"),
        ("pre_parse_objc", "@interface RCT_EXTERN_REMAP_MODULE(\u{1f600}\u{1f600}, Name, Super)\n\u{1f600}RCT_EXTERN_METHOD(\u{1f600})\u{1f600};\u{1f600}\n@end\u{1f600}", "", "@implementation                          Name        \n\u{1f600}                     \u{1f600};\u{1f600}\n@end\u{1f600}"),
        ("pre_parse_objc", "@interface RCT_EXTERN_REMAP_MODULE(\"\u{1f600},\", Name, Super)\nRCT_EXTERN_METHOD(a:(T *)\u{1f600} b)\n@end", "", "@interface RCT_EXTERN_REMAP_MODULE(\"\u{1f600},\", Name, Super)\nRCT_EXTERN_METHOD(a:(T *)\u{1f600} b)\n@end"),
        ("pre_parse_objc", "@interface RCT_EXTERN_REMAP_MODULE(\"\u{1f600}\", Name, Super)\nRCT_EXTERN_METHOD(a:(T *)\u{1f600} b)\n@end", "", "@implementation                          Name        \n                              \n@end"),
        ("pre_parse_objc", "\u{1f600}typedef NS_ENUM(\u{1f600}, K\u{1f600}) {};\nNS_ENUM(\u{1f600}x, K)\n\u{1f600}\nAB_C\n@end", "", "\u{1f600}typedef NS_ENUM(\u{1f600}, K\u{1f600}) {};\nenum         K \n\u{1f600}\n    \n@end"),
    ];

    #[test]
    fn each_function_writes_what_the_reference_writes() {
        for (name, text, arg, want) in CASES {
            // A rewrite's text is compared as text (its answer here unquoted), a
            // position, a span or a scan's answer as the JSON the step writes.
            let got = match *name {
                "rewrite_rct_extern_shims" => {
                    let mut v = units(text);
                    rewrite_rct_extern_shims(&mut v);
                    String::from_utf16(&v).unwrap()
                }
                "pre_parse_objc" => {
                    let mut v = units(text);
                    pre_parse_objc(&mut v);
                    assert_eq!(hook(text), String::from_utf16(&v).unwrap(), "{text:?}: the hook as apply runs it");
                    String::from_utf16(&v).unwrap()
                }
                _ => step(name, text, arg),
            };
            assert_eq!(got, *want, "{name} {text:?} {arg:?}");
        }
    }

    /// A small generator of shim-shaped texts (deterministic), all ASCII.
    fn ascii_texts() -> Vec<String> {
        const TOKENS: &[&str] = &[
            "@interface ", "@interface RCT_EXTERN_MODULE(", "@interface RCT_EXTERN_REMAP_MODULE(", "@implementation", "@end", "@endx", "\n@end\n",
            "RCT_EXTERN_MODULE(Name, Super)", "RCT_EXTERN_REMAP_MODULE(js, Name, Super)", "RCT_EXTERN_METHOD(a:(T *)b c:(U)d)",
            "RCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(x)", "_RCT_EXTERN_REMAP_METHOD(a, b, NO)", "RCT_EXPORT_VIEW_PROPERTY(p, BOOL);",
            "RCT_CUSTOM_VIEW_PROPERTY(p, T, V) {", "RCT_extern", "RCT_", "R", "_", "(", ")", "{", "}", ";", ",", " ", "\t", "\n", "\r\n", "\r",
            "//", "/*", "*/", "\"", "@\"s\"", "'c'", "\\", "+ (BOOL)requiresMainQueueSetup { return NO; }", "NS_ENUM(NSInteger, X)",
            "typedef NS_OPTIONS(NSUInteger, Y)", "NS_ASSUME_NONNULL_BEGIN", "\nNS_ASSUME_NONNULL_END\n", "OF_UNRECOGNIZED_SELECTOR", "#import <Foundation/Foundation.h>",
            "9Name", "Name", "x",
        ];
        let mut seed = 0x2545_F491u32;
        let mut next = move || {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed
        };
        (0..4000)
            .map(|_| {
                let n = 2 + next() as usize % 50;
                (0..n).map(|_| TOKENS[next() as usize % TOKENS.len()]).collect::<String>()
            })
            .collect()
    }

    /// The hook on a text's bytes and on its units writes the same units, and
    /// the cheap test passes every text the hook changes.
    #[test]
    fn bytes_and_units_write_the_same_text() {
        for t in ascii_texts() {
            let mut bytes = t.as_bytes().to_vec();
            let mut wide = units(&t);
            let wrote_bytes = pre_parse_objc(&mut bytes);
            let wrote_units = pre_parse_objc(&mut wide);
            assert_eq!(wrote_bytes, wrote_units, "{t:?}");
            let as_units: Vec<u16> = bytes.iter().map(|&b| u16::from(b)).collect();
            assert_eq!(as_units, wide, "{t:?}");
            assert_eq!(wide.len(), t.len(), "{t:?}: the length is kept");
            if wide != units(&t) {
                assert!(may_change(&t), "{t:?}");
            }
            assert_eq!(hook(&t), String::from_utf16(&wide).unwrap(), "{t:?}");
        }
    }

    #[test]
    fn the_cheap_test() {
        for t in ["int a;", "", "@interface A\n@end", "\u{e9} = \u{1F600};", "RCTEXTERN"] {
            assert!(!may_change(t), "{t:?}");
            assert_eq!(pre_parse(t), Ok(None));
        }
        // `_` with nothing a first test accepts, all ASCII: passed over; outside ASCII: tried.
        assert!(!may_change("int a_b;"));
        assert!(may_change("int a_b; \u{e9}"));
        for t in ["RCT_EXTERN_", "NS_ENUM (", "CF_OPTIONS(", "\n  AB_C  \r\n", "AB_C\u{2028}"] {
            assert!(may_change(t), "{t:?}");
        }
    }

    /// The hook keeps the length and cannot write half of a pair: a pair
    /// beside and inside every construct it rewrites stays whole or is
    /// blanked whole.
    #[test]
    fn no_half_pair_and_the_same_length() {
        let e = "\u{1F600}";
        let shapes = [
            format!("@interface RCT_EXTERN_REMAP_MODULE({e}{e}, Name, Super)\n{e}RCT_EXTERN_METHOD({e}){e};{e}\n@end{e}"),
            format!("@interface RCT_EXTERN_REMAP_MODULE(\"{e}\", Name, Super)\nRCT_EXTERN_METHOD(a:(T *){e} b)\n@end"),
            format!("{e}typedef NS_ENUM({e}, K{e}) {{}};\nNS_ENUM({e}x, K)\n{e}\nAB_C\n@end"),
        ];
        for t in &shapes {
            let out = hook(t);
            let (a, b) = (units(t), units(&out));
            assert_eq!(a.len(), b.len(), "{t:?}");
            for (k, (&x, &y)) in a.iter().zip(&b).enumerate() {
                if (0xD800..0xE000).contains(&y) {
                    assert_eq!(x, y, "{t:?} at {k}");
                }
                if (0xD800..0xE000).contains(&x) && y != x {
                    let mate = if x < 0xDC00 { k + 1 } else { k - 1 };
                    assert_eq!(b[mate], u16::from(b' '), "{t:?}: half a pair blanked at {k}");
                }
            }
            assert_ne!(out, *t, "{t:?}: the shape is rewritten");
        }
    }
}
