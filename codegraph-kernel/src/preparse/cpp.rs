//! C++'s `preParse` (languages/c-cpp.ts, `preParseCppSource`) and the passes
//! only C++ runs, with the Metal and CUDA dialects (a `.metal`, `.cu` or
//! `.cuh` file, or CUDA by content, is read with the C++ grammar). What C++
//! shares with C and Objective-C is in [`super::ccpp`], with the text model
//! ([`Unit`]: a text that is all ASCII is rewritten as its bytes, any other
//! as its UTF-16 units; every write is ASCII, so the two write the same
//! units).
//!
//! The composition is the reference's, each pass given the last one's
//! output: the raw strings masked; `blankCppAliasLinkage`, `rewriteFoundationEnumMacros`,
//! `rewriteCppAccessMacros`, `flattenMidStatementConditionals` (that text is
//! `source` from here on); then `normalizeCppComInterfaces`,
//! `blankCppExportMacros`, `blankCppInlineMacros`, `blankCppApiPrefixMacros`,
//! `blankCppInlineAnnotationMacros`, `blankCppPointerAnnotationMacros`,
//! `blankCppTrailingAttributeMacros`, `blankCppDeclaratorAttributeMacros`,
//! `blankCppAnnotationMacroCalls` (C return types not kept),
//! `blankCLeadingAttrMacros`, `blankCppLeadingAttributeMacros`,
//! `blankLoneMacroLines` (C's rules); then by the path, lowercased: `.metal`
//! gets `blankMetalAttributes`, else `.cu`, `.cuh` or `looksLikeCudaSource`
//! of `source` gets `blankCudaConstructs`; `restoreDirectiveLines` against
//! `source`; the raw strings restored.
//!
//! **The mask is carried.** `maskCppCode` keeps a one-entry memo, and
//! `blankCppSpans` replaces it with the blanked text and the mask blanked the
//! same way. Six passes here take their mask from the memo and hand it on
//! (the alias linkage, export, pointer, trailing, declarator and leading
//! passes); a pass that changes the text another way leaves a memo of a text
//! that is no longer the buffer's, and the next `maskCppCode` masks afresh.
//! The port carries a [`CodeMask`] the same way: a span pass takes the mask
//! (the memo's, or a fresh one) and keeps the mask it blanked; every other
//! pass that changes the text's content drops it. Each such pass says
//! "changed" only when the content changed (it wrote a space or a keyword
//! over a unit that was another), which is when the reference's `===` fails.
//!
//! Metal and CUDA blanks preserve CR and LF. `restoreDirectiveLines` pairs
//! lines by index, and raw strings are restored at their original offsets.

use std::collections::HashMap;

use super::ccpp::*;
use crate::jstext::{is_line_terminator, is_space, is_word};

// --- small readers ---------------------------------------------------------------

/// `[A-Z0-9]` (no `_`).
#[inline]
fn upper_digit(c: u16) -> bool {
    matches!(c, 0x41..=0x5A | 0x30..=0x39)
}

/// `[A-Z0-9_]`.
#[inline]
fn caps(c: u16) -> bool {
    matches!(c, 0x41..=0x5A | 0x30..=0x39 | 0x5F)
}

/// The units of `[a, b)` are the ASCII `w`.
#[inline]
fn eq_ascii<T: Unit>(v: &[T], a: usize, b: usize, w: &[u8]) -> bool {
    b - a == w.len() && has(v, a, w)
}

/// The word run starting at `i` (maximal `\w*`) is one of `words`: what
/// `(?:a|b|…)\b` at `i` matches when every word is made of word units (the
/// word must be followed by a unit that is no word unit, so it is the whole
/// run).
#[inline]
fn word_run_is<T: Unit>(v: &[T], i: usize, words: &[&[u8]]) -> bool {
    let e = skip_word(v, i);
    e > i && words.iter().any(|w| eq_ascii(v, i, e, w))
}

/// `[A-Z][A-Z0-9]*_[A-Z0-9_]*` at `q` with every run read whole (the
/// `[A-Z0-9]*` run must be followed by `_`, or a shorter one leaves a unit
/// of its class there; `[A-Z0-9_]*` is greedy): where the shape ends (the
/// end of the maximal `[A-Z0-9_]` run), or `None`.
#[inline]
fn underscore_macro_at<T: Unit>(v: &[T], q: usize) -> Option<usize> {
    if !upper_at(v, q) {
        return None;
    }
    let e1 = run(v, q + 1, upper_digit);
    if !is(v, e1, b'_') {
        return None;
    }
    Some(skip_caps(v, e1 + 1))
}

/// `(?:[^()]|\((?:[^()]|\([^()]*\))*\))*` from `k`: where the greedy run
/// stops (a `)`, a `(` that opens no group nested at most two deep, or the
/// end). Each unit has one reading: a `(` must open a group, and when the
/// group does not close, nothing shorter helps (the next element needs `)`).
pub fn deep_parens_body<T: Unit>(v: &[T], mut k: usize) -> usize {
    let n = v.len();
    loop {
        if k >= n {
            return k;
        }
        match v[k].u() {
            0x29 => return k,
            0x28 => {
                let e = flat_parens_body(v, k + 1);
                if is(v, e, b')') {
                    k = e + 1;
                } else {
                    return k;
                }
            }
            _ => k += 1,
        }
    }
}

/// `(?:\s*\(BODY\))?` after a macro's name at `te`, BODY nested `deep` (three
/// levels) or flat (two): the end of the arguments when they close, else
/// `te` (the group is skipped).
#[inline]
fn macro_args_end<T: Unit>(v: &[T], te: usize, deep: bool) -> usize {
    let o = skip_space(v, te);
    if is(v, o, b'(') {
        let b = if deep { deep_parens_body(v, o + 1) } else { flat_parens_body(v, o + 1) };
        if is(v, b, b')') {
            return b + 1;
        }
    }
    te
}

/// The path's dialect: `filePath.toLowerCase()` ends with `.metal`, else with
/// `.cu` or `.cuh`. JavaScript's `toLowerCase()` writes an ASCII unit for a
/// character outside ASCII only for U+0130 (`i` and U+0307) and U+212A (`k`),
/// neither of which ends in a letter of these suffixes (checked over every
/// code point in the parity test), so comparing the path's last characters
/// as ASCII without case is the same test.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dialect {
    Metal,
    Cuda,
    None,
}

/// The dialect of a path.
pub fn dialect_of(file_path: &str) -> Dialect {
    let p = file_path.as_bytes();
    let ends = |s: &[u8]| p.len() >= s.len() && p[p.len() - s.len()..].eq_ignore_ascii_case(s);
    if ends(b".metal") {
        Dialect::Metal
    } else if ends(b".cu") || ends(b".cuh") {
        Dialect::Cuda
    } else {
        Dialect::None
    }
}

// --- the cheap test -----------------------------------------------------------------

/// The cheap test: whether the hook may change `text` at `file_path`, on its
/// bytes. Masking the raw strings alone changes nothing (the restore gives
/// them back). Every other pass needs, in the text it is given, one of: `_`
/// (the enum macros, the access macros, the API and pointer, declarator and
/// leading macros, a lone macro line, the CUDA specifiers and
/// `looksLikeCudaSource`), `(` (the annotations, the annotation calls, C's
/// leading macros, `__launch_bounds__`), `)` (the trailing macros), `#` (the
/// mid-statement conditionals), `extern` (alias linkage), `interface` (the COM interfaces), `class` or
/// `struct` (the export macros), an inline macro without an underscore (each
/// holds `INLINE`, `WINAPI`, `APIENTRY` or `STDMETHODCALLTYPE`), `[[` in a
/// `.metal` file, `<<<` in a `.cu` or `.cuh` file (elsewhere CUDA needs a
/// marker with `_`). No pass writes any of them where there was none (a pass
/// writes spaces, NUL, `enum`, `struct`, an access keyword and `:`). So a
/// text with none is given back as it is: wider than "the hook changes the
/// text", never narrower.
pub fn may_change(file_path: &str, text: &str) -> bool {
    let b = text.as_bytes();
    if super::find_first(b, |c| matches!(c, b'_' | b'(' | b')' | b'#')).is_some() {
        return true;
    }
    for w in [&b"extern"[..], b"interface", b"class", b"struct", b"INLINE", b"WINAPI", b"APIENTRY", b"STDMETHODCALLTYPE"] {
        if find_ascii(b, 0, w).is_some() {
            return true;
        }
    }
    match dialect_of(file_path) {
        Dialect::Metal => find_ascii(b, 0, b"[[").is_some(),
        Dialect::Cuda => find_ascii(b, 0, b"<<<").is_some(),
        Dialect::None => false,
    }
}

/// The hook on a whole file's text: `Ok(None)` for the text as it is, the
/// text it writes, or the `defer:` of [`super::ILL_FORMED`] for units a Rust
/// string cannot hold.
pub fn pre_parse(file_path: &str, text: &str) -> Result<Option<String>, String> {
    if !may_change(file_path, text) {
        return Ok(None);
    }
    let dialect = dialect_of(file_path);
    if text.is_ascii() {
        let out = pre_parse_cpp_source(text.as_bytes().to_vec(), dialect, true);
        if out == text.as_bytes() {
            return Ok(None);
        }
        // ASCII in, ASCII out: every write is ASCII, and a restored line is
        // a line of the text.
        return String::from_utf8(out).map(Some).map_err(|_| super::ILL_FORMED.to_string());
    }
    let units: Vec<u16> = text.encode_utf16().collect();
    let out = pre_parse_cpp_source(units.clone(), dialect, true);
    if out == units {
        return Ok(None);
    }
    super::units_to_string(&out).map(Some)
}

/// `preParseCppSource(source, filePath)` on `v` (the path's [`Dialect`]):
/// the units it writes. `reuse_masks`: carry `maskCppCode`'s mask as the
/// reference's memo does (false masks afresh at every call, which is NOT
/// always the reference's mask: for the tests that find where they differ).
pub fn pre_parse_cpp_source<T: Unit>(mut v: Vec<T>, dialect: Dialect, reuse_masks: bool) -> Vec<T> {
    let spans = raw_string_spans(&v);
    let raw = if spans.is_empty() {
        None
    } else {
        let source = v.clone();
        mask_raw_strings_in_place(&mut v);
        Some((source, v.clone()))
    };
    let mut cm = CodeMask::<T>::new(reuse_masks);
    blank_cpp_alias_linkage(&mut v, &mut cm);
    // `source = flattenMidStatementConditionals(rewriteCppAccessMacros(rewriteFoundationEnumMacros(masked)))`.
    rewrite_foundation_enum_macros(&mut v, &mut cm);
    if rewrite_cpp_access_macros(&mut v) {
        cm.forget();
    }
    if flatten_mid_statement_conditionals(&mut v) {
        cm.forget();
    }
    // `source`: restoreDirectiveLines' original, and what looksLikeCudaSource reads.
    let s0 = find(&v, 0, |c| c == 0x23).is_some().then(|| v.clone());
    let cuda = match dialect {
        Dialect::Metal => false,
        Dialect::Cuda => true,
        Dialect::None => looks_like_cuda_source(&v),
    };
    if normalize_cpp_com_interfaces(&mut v) {
        cm.forget();
    }
    blank_cpp_export_macros(&mut v, &mut cm);
    if blank_cpp_inline_macros(&mut v) {
        cm.forget();
    }
    if blank_cpp_api_prefix_macros(&mut v) {
        cm.forget();
    }
    if blank_cpp_inline_annotation_macros(&mut v) {
        cm.forget();
    }
    blank_cpp_pointer_annotation_macros(&mut v, &mut cm);
    blank_cpp_trailing_attribute_macros(&mut v, &mut cm);
    blank_cpp_declarator_attribute_macros(&mut v, &mut cm);
    if blank_cpp_annotation_macro_calls(&mut v, false) {
        cm.forget();
    }
    if blank_c_leading_attr_macros(&mut v) {
        cm.forget();
    }
    blank_cpp_leading_attribute_macros(&mut v, &mut cm);
    blank_lone_macro_lines(&mut v, C_LONE_MACROS);
    if dialect == Dialect::Metal {
        blank_metal_attributes(&mut v);
    } else if cuda {
        blank_cuda_constructs(&mut v);
    }
    if let Some(s0) = &s0 {
        if let Some(r) = restore_directive_lines(s0, &v) {
            v = r;
        }
    }
    match raw {
        Some((source, masked)) => restore_raw_strings(&source, &masked, &spans, v),
        None => v,
    }
}

/// A using-directive or a plain alias. Leave qualified using-declarations
/// and their comma-separated lists under the linkage.
fn linkage_using_head<T: Unit>(code: &[T], kw: usize) -> bool {
    if !has(code, kw, b"using") || !space_at(code, kw + 5) {
        return false;
    }
    let name = skip_space(code, kw + 5);
    if has(code, name, b"namespace") && (space_at(code, name + 9) || has(code, name + 9, b"::")) {
        return true;
    }
    let non_ascii = |c: u16| c >= 0x80 && !is_space(c);
    if !ident_start_at(code, name) && !code.get(name).is_some_and(|c| non_ascii(c.u())) {
        return false;
    }
    let end = run(code, name + 1, |c| is_word(c) || non_ascii(c));
    let eq = skip_space(code, end);
    is(code, eq, b'=') && !is(code, eq + 1, b'=')
}

fn linkage_identifier<T: Unit>(w: &[T]) -> bool {
    !w.is_empty()
        && (ident_start_at(w, 0) || w[0].u() >= 0x80)
        && w.iter().all(|c| is_word(c.u()) || (c.u() >= 0x80 && !is_space(c.u())))
}

fn linkage_specifier<T: Unit>(w: &[T]) -> bool {
    CPP_TYPE_KEYWORDS.iter().any(|t| eq_ascii(w, 0, w.len(), t))
        || eq_ascii(w, 0, w.len(), b"const")
        || eq_ascii(w, 0, w.len(), b"volatile")
}

/// The typedef reader handles a single declarator. Require a plain name
/// after a single type name or a sequence of built-in type specifiers.
fn plain_linkage_typedef<T: Unit>(body: &[T]) -> bool {
    let mut words = body.split(|c| is_space(c.u())).filter(|w| !w.is_empty());
    let Some(name) = words.next_back() else { return false };
    if !linkage_identifier(name) || is_cpp_keyword(name, 0, name.len()) {
        return false;
    }
    let Some(first) = words.next() else { return false };
    if !linkage_specifier(first) {
        return linkage_identifier(first) && words.next().is_none();
    }
    words.all(linkage_specifier)
}

/// A plain name, built-in type, or (*) with built-in return and parameter
/// types. Even flat parentheses can hide a cast or an annotation macro.
fn plain_linkage_using<T: Unit>(body: &[T]) -> bool {
    let Some(eq) = find(body, 0, |c| c == 0x3D) else {
        // using namespace
        return find(body, 0, |c| matches!(c, 0x5B | 0x28 | 0x29)).is_none();
    };
    let (a, b) = trim_range(body, eq + 1, body.len());
    let ty = &body[a..b];
    let builtin = |part: &[T]| {
        let mut words = part.split(|c| is_space(c.u())).filter(|w| !w.is_empty());
        words.next().is_some_and(linkage_specifier) && words.all(linkage_specifier)
    };
    let Some(open) = find(ty, 0, |c| c == 0x28) else {
        if builtin(ty) {
            return true;
        }
        let mut start = if has(ty, 0, b"::") { 2 } else { 0 };
        loop {
            let end = find_ascii(ty, start, b"::").unwrap_or(ty.len());
            let (a, b) = trim_range(ty, start, end);
            if !linkage_identifier(&ty[a..b]) {
                return false;
            }
            if end == ty.len() {
                return true;
            }
            start = end + 2;
        }
    };
    if !builtin(&ty[..open]) {
        return false;
    }
    let star = skip_space(ty, open + 1);
    let close = skip_space(ty, star + 1);
    let args = skip_space(ty, close + 1);
    if !is(ty, star, b'*') || !is(ty, close, b')') || !is(ty, args, b'(') || !is(ty, ty.len() - 1, b')') {
        return false;
    }
    let params = &ty[args + 1..ty.len() - 1];
    skip_space(params, 0) == params.len() || params.split(|c| c.u() == 0x2C).all(builtin)
}

/// blankCppAliasLinkage: hide just the two linkage tokens before a single
/// typedef or using declaration. Read the language literal on the source,
/// the declaration boundary and keywords on the mask. Keep directives intact.
fn blank_cpp_alias_linkage<T: Unit>(v: &mut [T], cm: &mut CodeMask<T>) {
    if find_ascii(v, 0, b"extern").is_none() || find_ascii(v, 0, b"\"C").is_none() {
        return;
    }
    let mut code = cm.take(v);
    let mut spans = Vec::new();
    let mut i = 0;
    let mut cursor = 0;
    let mut parens = 0usize;
    'candidates: while let Some(p) = find_ascii(&code, i, b"extern") {
        i = p + 6;
        let mut before = p;
        while before > 0 && space_at(&code, before - 1) {
            before -= 1;
        }
        if before > 0 && !matches!(code[before - 1].u(), 0x3B | 0x7B | 0x7D) {
            continue;
        }
        let start = skip_space(&code, i);
        let end = if has(v, start, b"\"C\"") {
            start + 3
        } else if has(v, start, b"\"C++\"") {
            start + 5
        } else {
            continue;
        };
        let kw = skip_space(&code, end);
        if kw == end || find(&v[..kw], p, |c| c == 0x23).is_some() {
            continue;
        }
        let typedef = has(&code, kw, b"typedef") && space_at(&code, kw + 7);
        if !typedef && !linkage_using_head(&code, kw) {
            continue;
        }
        // Carry the depth across candidates so a macro argument cannot
        // introduce a declaration, even following a semicolon or brace.
        for k in cursor..p {
            // A splice can change comment boundaries. A directive in an
            // argument can hide a closing parenthesis. Stop at either risk.
            if is(v, k, b'\\') {
                let e = skip_blank(v, k + 1);
                let delimiter = k > 0 && matches!(v[k - 1].u(), 0x2A | 0x2F);
                if (delimiter || e > k + 1) && (is(v, e, b'\n') || has(v, e, b"\r\n")) {
                    break 'candidates;
                }
            }
            if parens != 0 && is(v, k, b'#') && is(&code, k, b' ') {
                break 'candidates;
            }
            match code[k].u() {
                0x28 => parens += 1,
                0x29 => parens = parens.saturating_sub(1),
                _ => {}
            }
        }
        cursor = p;
        if parens != 0 {
            continue;
        }
        // Embedded bodies can expose lambda locals. Stop at the first
        // boundary, at or before the next possible candidate.
        let Some(stop) = find(&code, kw, |c| matches!(c, 0x3B | 0x7B | 0x7D)) else { break };
        if !is(&code, stop, b';') || find(&v[..stop], kw, |c| c == 0x23).is_some() {
            continue;
        }
        if typedef {
            if !plain_linkage_typedef(&code[kw + 7..stop]) {
                continue;
            }
        } else if !plain_linkage_using(&code[kw..stop]) {
            continue;
        }
        spans.push((p, i));
        spans.push((start, end));
    }
    blank_cpp_spans(v, &spans, Some(&mut code));
    cm.keep(code);
}

// --- rewriteCppAccessMacros -----------------------------------------------------------

/// `/_[A-Z0-9_]*[ \t]*:(?!:)/.test(source)`: from a `_`, the greedy runs are
/// followed by units outside their classes, so each is read whole, and every
/// `_` of one `[A-Z0-9_]` run reaches the same end: the run then blanks and a
/// `:` that no `:` follows.
pub fn access_macro_hint<T: Unit>(v: &[T]) -> bool {
    let mut i = 0;
    while let Some(k) = find(v, i, |c| c == 0x5F) {
        let e = skip_caps(v, k + 1);
        let c = skip_blank(v, e);
        if is(v, c, b':') && !is(v, c + 1, b':') {
            return true;
        }
        i = e.max(k + 1);
    }
    false
}

/// ACCESS_MACRO_LINE at the line start `p`:
/// `^([ \t]*)([A-Z][A-Z0-9]*_[A-Z0-9_]*)([ \t]*):(?!:)(?=[ \t]*(?:\/\/[^\n]*)?\r?$)`
/// under `m`. Every run is greedy and followed by a unit outside its class.
/// The lookahead: after the blanks, a `//` always satisfies it (`[^\n]*` can
/// stop before any `\r`, U+2028 or U+2029, or at the line feed or the end,
/// where `$` holds); without it, `\r?$` holds where a line terminator or the
/// end stands (a `\r` is one). The name's `[start, end)` and the `:`.
fn access_macro_at<T: Unit>(v: &[T], p: usize) -> Option<(usize, usize, usize)> {
    let s = skip_blank(v, p);
    let e = underscore_macro_at(v, s)?;
    let g = skip_blank(v, e);
    if !is(v, g, b':') || is(v, g + 1, b':') {
        return None;
    }
    let w = skip_blank(v, g + 1);
    (has(v, w, b"//") || w == v.len() || lt_at(v, w)).then_some((s, e, g))
}

/// `rewriteCppAccessMacros(source)` on the buffer: whether it changed it.
/// The keyword is `private` when the name holds `PRIVATE`, else `protected`
/// for `PROTECTED`, else `public` for `PUBLIC`, `Q_SIGNALS` or `Q_SLOTS`; it
/// is written over the name and the gap, padded with spaces up to the `:`,
/// when it fits. A match is looked for at each line start; it ends at its
/// `:`, before the line's terminator, so the next line start is after the
/// next terminator, and no write touches what a later match reads.
pub fn rewrite_cpp_access_macros<T: Unit>(v: &mut [T]) -> bool {
    if !access_macro_hint(v) {
        return false;
    }
    let mut changed = false;
    let mut p = 0;
    loop {
        if let Some((s, e, g)) = access_macro_at(v, p) {
            let name = &v[s..e];
            let holds = |w: &[u8]| name.windows(w.len()).any(|x| x.iter().zip(w).all(|(c, &b)| c.u() == u16::from(b)));
            let keyword: Option<&[u8]> = if holds(b"PRIVATE") {
                Some(b"private")
            } else if holds(b"PROTECTED") {
                Some(b"protected")
            } else if holds(b"PUBLIC") || eq_ascii(v, s, e, b"Q_SIGNALS") || eq_ascii(v, s, e, b"Q_SLOTS") {
                Some(b"public")
            } else {
                None
            };
            if let Some(k) = keyword {
                if k.len() <= g - s {
                    for (j, &b) in k.iter().enumerate() {
                        v[s + j] = T::of(b);
                    }
                    blank_all(v, s + k.len(), g);
                    changed = true;
                }
            }
        }
        match find(v, p, is_line_terminator) {
            Some(t) => p = t + 1,
            None => return changed,
        }
    }
}

// --- flattenMidStatementConditionals ---------------------------------------------------

/// `/\\\s*$/.test(line)`: the last unit of the line that is no space (`\s`,
/// a `\r` included) is a `\`.
fn js_ends_with_backslash<T: Unit>(v: &[T], a: usize, b: usize) -> bool {
    let mut e = b;
    while e > a && space_at(v, e - 1) {
        e -= 1;
    }
    e > a && is(v, e - 1, b'\\')
}

/// `/^[ \t]*#[ \t]*(\w+)/.exec(line)?.[1]`: the directive's word.
fn directive_word<T: Unit>(v: &[T], a: usize, b: usize) -> Option<(usize, usize)> {
    let s = skip_blank(&v[..b], a);
    if !is(v, s, b'#') {
        return None;
    }
    let t = skip_blank(&v[..b], s + 1);
    let e = skip_word(&v[..b], t);
    (e > t).then_some((t, e))
}

/// From a `/*` at `q`: the end of `\/\*.*?\*\/` (the first `*/` from
/// `q + 2` with no line terminator before it), or `None` (a terminator or
/// the end of `[.., b)` first).
fn block_comment_end<T: Unit>(v: &[T], q: usize, b: usize) -> Option<usize> {
    let mut k = q + 2;
    while k + 1 < b {
        if is(v, k, b'*') && is(v, k + 1, b'/') {
            return Some(k + 2);
        }
        if lt_at(v, k) {
            return None;
        }
        k += 1;
    }
    None
}

/// `code(i)` of `flattenMidStatementConditionals`: the line `[a, b)` with its
/// line comment cut (`line_comment_cut`), every `/*…*/` with no line
/// terminator inside removed (`replace(/\/\*.*?\*\//g, '')`: a match is
/// looked for from each `/*`, and the scan resumes after it), trimmed.
fn line_code<T: Unit>(v: &[T], a: usize, b: usize, out: &mut Vec<T>) {
    out.clear();
    let cut = line_comment_cut(v, a, b);
    let mut p = a;
    while p < cut {
        if is(v, p, b'/') && p + 1 < cut && is(v, p + 1, b'*') {
            if let Some(e) = block_comment_end(v, p, cut) {
                p = e;
                continue;
            }
        }
        out.push(v[p]);
        p += 1;
    }
    let (x, y) = trim_range(out, 0, out.len());
    out.truncate(y);
    out.drain(..x);
}

/// `/\/\*(?!.*\*\/)/.test(text.replace(LINE_COMMENT_RE, ''))`: a `/*` in the line
/// (its line comment cut) whose `.*\*\/` finds no `*/` before a line
/// terminator or the end.
fn opens_block_comment<T: Unit>(v: &[T], a: usize, b: usize) -> bool {
    let cut = line_comment_cut(v, a, b);
    let mut i = a;
    while let Some(q) = find_ascii(&v[..cut], i, b"/*") {
        if block_comment_end(v, q, cut).is_none() {
            return true;
        }
        i = q + 1;
    }
    false
}

/// `lastCode` ends a statement or a declaration, or is a label, or ends a
/// comment: `/[;{}]$|^[\w\s]*:$|\*\/$/`.
fn ends_statement<T: Unit>(s: &[T]) -> bool {
    let n = s.len();
    let Some(last) = s.last().map(|c| c.u()) else { return false };
    matches!(last, 0x3B | 0x7B | 0x7D)
        || (last == 0x3A && s[..n - 1].iter().all(|c| is_word(c.u()) || is_space(c.u())))
        || (n >= 2 && last == 0x2F && s[n - 2].u() == 0x2A)
}

/// `/^(?:public|private|protected)\s*:$/`.
fn access_label<T: Unit>(s: &[T]) -> bool {
    [&b"public"[..], b"private", b"protected"].iter().any(|w| {
        has(s, 0, w) && {
            let k = skip_space(s, w.len());
            k + 1 == s.len() && is(s, k, b':')
        }
    })
}

/// `/^[A-Z][A-Z0-9_]*(?:\s*\(.*\))?$/`: a capitalised name, then nothing, or
/// spaces, `(`, units that are no line terminator (`.`), and a `)` that is
/// the last unit (`$` without `m`; `.*` gives back to reach it).
fn statement_macro<T: Unit>(s: &[T]) -> bool {
    if !upper_at(s, 0) {
        return false;
    }
    let e = skip_caps(s, 1);
    if e == s.len() {
        return true;
    }
    let o = skip_space(s, e);
    if !is(s, o, b'(') {
        return false;
    }
    let n = s.len();
    n >= o + 2 && s[n - 1].u() == 0x29 && !s[o + 1..n - 1].iter().any(|c| is_line_terminator(c.u()))
}

/// `flattenMidStatementConditionals(source)` on the buffer, line by line in
/// place, as the reference edits its array of lines (it reads only the line
/// it is at, which it may blank afterwards; `lastCode` is a line it left as
/// it was): whether it changed it. A blanked line keeps its `\r` and nothing
/// else (`replace(/[^\r]/g, ' ')`).
pub fn flatten_mid_statement_conditionals<T: Unit>(v: &mut [T]) -> bool {
    if find(v, 0, |c| c == 0x23).is_none() {
        return false;
    }
    let lines = line_ranges(v);
    let mut changed = false;
    // `lastCode`: a range of the buffer when the line had no `/` (its code is
    // the line trimmed; a line is never written after it is passed), else a
    // copy. Empty: `''`.
    let mut last_range: Option<(usize, usize)> = None;
    let mut last_code: Vec<T> = Vec::new();
    let mut scratch: Vec<T> = Vec::new();
    let mut in_block = false;
    let mut region: i64 = 0;
    let mut skip_from: i64 = 0;
    let mut continued = false;
    for &(a, b) in &lines {
        if continued {
            continued = js_ends_with_backslash(v, a, b);
            continue;
        }
        if let Some((ds, de)) = directive_word(v, a, b) {
            if !in_block {
                if js_ends_with_backslash(v, a, b) {
                    continued = true;
                    if region == 0 {
                        continue;
                    }
                }
                let opens = has(&v[..de], ds, b"if");
                if region == 0 {
                    let lc: &[T] = match last_range {
                        Some((x, y)) => &v[x..y],
                        None => &last_code,
                    };
                    let mid = opens && !lc.is_empty() && !ends_statement(lc) && !access_label(lc) && !statement_macro(lc);
                    if !mid {
                        continue;
                    }
                    region = 1;
                    blank_keep_cr(v, a, b);
                    changed = true;
                    continue;
                }
                let d = |w: &[u8]| eq_ascii(v, ds, de, w);
                if opens {
                    region += 1;
                } else if (d(b"else") || d(b"elif")) && skip_from == 0 {
                    skip_from = region;
                } else if d(b"endif") {
                    if skip_from == region {
                        skip_from = 0;
                    }
                    region -= 1;
                }
                let blank = [&b"if"[..], b"ifdef", b"ifndef", b"else", b"elif", b"elifdef", b"elifndef", b"endif"]
                    .iter()
                    .any(|w| d(w));
                if blank {
                    blank_keep_cr(v, a, b);
                    changed = true;
                }
                continue;
            }
        }
        if region > 0 && skip_from > 0 {
            let (x, y) = trim_range(v, a, b);
            if x < y {
                blank_keep_cr(v, a, b);
                changed = true;
            }
            continue;
        }
        if in_block {
            if find_ascii(&v[..b], a, b"*/").is_some() {
                in_block = false;
            }
            continue;
        }
        if find(&v[..b], a, |c| c == 0x2F).is_none() {
            // No `/`: no comment to strip or open; `code(i)` is the line trimmed.
            let (x, y) = trim_range(v, a, b);
            if x < y {
                last_range = Some((x, y));
            }
            continue;
        }
        if opens_block_comment(v, a, b) {
            in_block = true;
            line_code(v, a, b, &mut scratch);
            // `trimmed.split('/*')[0].trim()`.
            let cut = find_ascii(&scratch, 0, b"/*").unwrap_or(scratch.len());
            let (x, y) = trim_range(&scratch, 0, cut);
            if x < y {
                last_code.clear();
                last_code.extend_from_slice(&scratch[x..y]);
                last_range = None;
            }
            continue;
        }
        line_code(v, a, b, &mut scratch);
        if !scratch.is_empty() {
            std::mem::swap(&mut last_code, &mut scratch);
            last_range = None;
        }
    }
    changed
}

// --- normalizeCppComInterfaces ---------------------------------------------------------

/// `/^[ \t]*#[ \t]*define[ \t]+interface[ \t]+struct\b/m.test(code)`.
fn has_interface_alias<T: Unit>(code: &[T]) -> bool {
    let mut p = 0;
    loop {
        let s = skip_blank(code, p);
        if is(code, s, b'#') {
            let d = skip_blank(code, s + 1);
            if has(code, d, b"define") {
                let i = skip_blank(code, d + 6);
                if i > d + 6 && has(code, i, b"interface") {
                    let t = skip_blank(code, i + 9);
                    if t > i + 9 && has(code, t, b"struct") && !word_at(code, t + 6) {
                        return true;
                    }
                }
            }
        }
        match find(code, p, is_line_terminator) {
            Some(t) => p = t + 1,
            None => return false,
        }
    }
}

/// `code.replace(/^[ \t]*#(?:\\\r?\n|[^\r\n])*/gm, (m) => m.replace(/[^\r\n]/g, '\0'))`:
/// as `maskCppCode`'s directive step, writing NUL.
fn mask_directives_nul<T: Unit>(code: &mut [T]) {
    let n = code.len();
    let mut p = 0;
    loop {
        let h = skip_blank(code, p);
        let mut next_from = p;
        if is(code, h, b'#') {
            let mut k = h + 1;
            loop {
                if is(code, k, b'\\') {
                    if is(code, k + 1, b'\r') && is(code, k + 2, b'\n') {
                        k += 3;
                        continue;
                    }
                    if is(code, k + 1, b'\n') {
                        k += 2;
                        continue;
                    }
                }
                if k < n && !is(code, k, b'\r') && !is(code, k, b'\n') {
                    k += 1;
                    continue;
                }
                break;
            }
            for c in &mut code[p..k] {
                if c.u() != 0x0A && c.u() != 0x0D {
                    *c = T::of(0);
                }
            }
            next_from = k;
        }
        match find(code, next_from, is_line_terminator) {
            Some(t) => p = t + 1,
            None => break,
        }
    }
}

/// The rest of the declaration pattern after `interface` at `k`:
/// `\s+[A-Za-z_]\w*\s*(:[^;{}]+)?\{` (every run greedy and followed by a
/// unit outside it; the base group, when its run does not stop at `{`, gives
/// nothing back that helps, and skipping it leaves the `:` where `{` must
/// be): the match's end and whether it has a base.
fn interface_rest<T: Unit>(code: &[T], k: usize) -> Option<(usize, bool)> {
    let e = k + 9;
    let s = skip_space(code, e);
    if s == e || !ident_start_at(code, s) {
        return None;
    }
    let ne = skip_word(code, s + 1);
    let b = skip_space(code, ne);
    if is(code, b, b':') {
        let r = run(code, b + 1, |c| !matches!(c, 0x3B | 0x7B | 0x7D));
        return (r > b + 1 && is(code, r, b'{')).then_some((r + 1, true));
    }
    is(code, b, b'{').then_some((b + 1, false))
}

/// The next match of `/(^|[;{}])\s*\binterface\s+[A-Za-z_]\w*\s*(:[^;{}]+)?\{/gm`
/// at or after `from`: (its keyword's place, its end, whether it has a base).
/// A match's `\s*` before the keyword is the whole run of spaces before it
/// (a shorter one leaves a space where `i` must be), and `\b` holds there (a
/// space, one of `;{}`, a line start). So for a keyword at `k` whose spaces
/// start at `s`, the match starts at `s - 1` when that unit is one of `;{}`,
/// else at the first line start in `[s, k]`; the earliest start at or after
/// `from` is the one the scan finds, and a later keyword's match starts
/// later.
fn next_interface<T: Unit>(code: &[T], from: usize) -> Option<(usize, usize, bool)> {
    let mut i = from;
    loop {
        let k = find_ascii(code, i, b"interface")?;
        i = k + 1;
        let mut s = k;
        while s > 0 && space_at(code, s - 1) {
            s -= 1;
        }
        let line_start = |p: usize| p == 0 || lt_at(code, p - 1);
        let start = if s > 0 && matches!(at(code, s - 1), 0x3B | 0x7B | 0x7D) && s > from {
            Some(s - 1)
        } else {
            (s.max(from)..=k).find(|&p| line_start(p))
        };
        if start.is_none() {
            continue;
        }
        if let Some((end, base)) = interface_rest(code, k) {
            return Some((k, end, base));
        }
    }
}

/// `\bvirtual\b` in `code.slice(a, b)` (the slice's ends read as non-word).
fn holds_virtual<T: Unit>(code: &[T], a: usize, b: usize) -> bool {
    let s = &code[a..b];
    let mut i = 0;
    while let Some(k) = find_ascii(s, i, b"virtual") {
        if !word_before(s, k) && !word_at(s, k + 7) {
            return true;
        }
        i = k + 1;
    }
    false
}

/// `normalizeCppComInterfaces(source)` on the buffer: whether it changed it.
/// Matched on the source with comments and literals masked
/// (`maskCppCommentsAndLiterals`) and then directives written as NUL; the
/// alias test reads the mask before the directives are. After a match that
/// is kept the scan resumes at its `{` (`lastIndex--`), which may open a
/// nested declaration; after one that is not, at its end. Each keyword kept
/// becomes `struct` and three spaces.
pub fn normalize_cpp_com_interfaces<T: Unit>(v: &mut [T]) -> bool {
    if find_ascii(v, 0, b"interface").is_none() {
        return false;
    }
    let mut code = mask_cpp_comments_and_literals(v);
    let has_alias = has_interface_alias(&code);
    mask_directives_nul(&mut code);
    let n = code.len();
    let mut offsets = Vec::new();
    let mut li = 0;
    while let Some((k, end, base)) = next_interface(&code, li) {
        li = end;
        let body_end = find(&code, end, |c| c == 0x7D).unwrap_or(n);
        if !has_alias && !base && !holds_virtual(&code, end, body_end) {
            continue;
        }
        offsets.push(k);
        li = end - 1;
    }
    for &k in &offsets {
        for (j, &b) in b"struct   ".iter().enumerate() {
            v[k + j] = T::of(b);
        }
    }
    !offsets.is_empty()
}

// --- blankCppExportMacros ----------------------------------------------------------------

/// `skipCppSpace(code, i)`: past JavaScript's `\s`.
#[inline]
pub fn skip_cpp_space<T: Unit>(code: &[T], i: usize) -> usize {
    skip_space(code, i)
}

/// `skipCppAngleArgs(code, open)`: the index past the template argument list
/// opening at `open`, or `None` (-1) when a `;`, `{`, `}` or an unmatched `)`
/// comes first or 4,000 units pass. Angle brackets inside parentheses do not
/// count; a `>` after `-` is an arrow (the unit before is always inside the
/// scan: `open` holds the `<`).
pub fn skip_cpp_angle_args<T: Unit>(code: &[T], open: usize) -> Option<usize> {
    let mut angles = 0i64;
    let mut parens = 0i64;
    let limit = code.len().min(open + 4000);
    for i in open..limit {
        match code[i].u() {
            0x28 => parens += 1,
            0x29 => {
                parens -= 1;
                if parens < 0 {
                    return None;
                }
            }
            0x3B | 0x7B | 0x7D => return None,
            0x3C if parens == 0 => angles += 1,
            0x3E if parens == 0 && !(i > 0 && is(code, i - 1, b'-')) => {
                angles -= 1;
                if angles == 0 {
                    return Some(i + 1);
                }
            }
            _ => {}
        }
    }
    None
}

/// `/\b(?:class|struct)\s+[A-Z][A-Z0-9_]/.test(source)` (after the
/// reference's `indexOf` tests): a keyword with a boundary before it, spaces,
/// a capital and a unit of `[A-Z0-9_]`.
fn export_hint<T: Unit>(v: &[T]) -> bool {
    [&b"class"[..], b"struct"].iter().any(|w| {
        let mut i = 0;
        while let Some(k) = find_ascii(v, i, w) {
            i = k + 1;
            let e = k + w.len();
            let s = skip_space(v, e);
            if !word_before(v, k) && s > e && upper_at(v, s) && v.get(s + 1).is_some_and(|c| caps(c.u())) {
                return true;
            }
        }
        false
    })
}

/// One macro of a run: its `[start, end)` (name and arguments) and where
/// the next element starts.
#[derive(Clone, Copy, Debug)]
struct Tok {
    start: usize,
    end: usize,
    next: usize,
}

/// CPP_CLASS_HEAD_MACROS_RE at the keyword `p` (`kw` its length):
/// `\b(?:class|struct)\s+((?:[A-Z][A-Z0-9_]+(?:\s*\((?:[^()]|\([^()]*\))*\))?\s+)+)(?!final\b)[A-Za-z_]\w*(?:\s*::\s*[A-Za-z_]\w*)*`.
/// The macros of the run and the match's end.
///
/// The run is read greedily, macro after macro: a name of two or more units
/// (read whole: a shorter one leaves a unit of its class where spaces or `(`
/// must be), its arguments when they close (two deep), and spaces, which an
/// iteration needs (with arguments that do not close, the spaces before
/// their `(` are taken and the next iteration fails there). Then the class's
/// name: when it does not follow the last macro (`{`, `:`, `final`, a `(`),
/// the engine gives that macro back (its other choices lead to the same `(`
/// or fail) and the name is the macro's own, which always matches: so the
/// run is the macros but the last, when there are two or more, and no match
/// with one. The name and its `::` chain are read greedily (nothing follows
/// them).
fn export_match_at<T: Unit>(code: &[T], p: usize, kw: usize) -> Option<(Vec<Tok>, usize)> {
    if word_before(code, p) {
        return None;
    }
    let s = skip_space(code, p + kw);
    if s == p + kw {
        return None;
    }
    let mut toks: Vec<Tok> = Vec::new();
    let mut q = s;
    loop {
        if !upper_at(code, q) {
            break;
        }
        let te = skip_caps(code, q + 1);
        if te - q < 2 {
            break;
        }
        let with_args = macro_args_end(code, te, false);
        let mut ns = skip_space(code, with_args);
        let mut end = with_args;
        if ns == with_args {
            // The arguments taken, no space after them: the iteration without
            // them needs spaces right after the name.
            if with_args == te {
                break;
            }
            ns = skip_space(code, te);
            if ns == te {
                break;
            }
            end = te;
        }
        toks.push(Tok { start: q, end, next: ns });
        q = ns;
    }
    let name_at = |pos: usize| -> Option<usize> {
        if has(code, pos, b"final") && !word_at(code, pos + 5) {
            return None;
        }
        if !ident_start_at(code, pos) {
            return None;
        }
        let mut e = skip_word(code, pos + 1);
        loop {
            let c = skip_space(code, e);
            if has(code, c, b"::") {
                let t = skip_space(code, c + 2);
                if ident_start_at(code, t) {
                    e = skip_word(code, t + 1);
                    continue;
                }
            }
            return Some(e);
        }
    };
    let n = toks.len();
    if n == 0 {
        return None;
    }
    if let Some(e) = name_at(toks[n - 1].next) {
        return Some((toks, e));
    }
    if n < 2 {
        return None;
    }
    let e = name_at(toks[n - 1].start)?;
    toks.pop();
    Some((toks, e))
}

/// The spans `blankCppExportMacros` blanks on the mask `code`: for each
/// match (at each `class` or `struct` from where the last one ended), after
/// the name: spaces, template arguments (`skipCppAngleArgs`; a list that does
/// not close keeps the macros), spaces, `final` and spaces, and then `{` or
/// a `:` that is no `::`: each macro of the run with its arguments.
fn export_spans<T: Unit>(code: &[T]) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    let mut li = 0;
    let mut next_class = find_ascii(code, 0, b"class");
    let mut next_struct = find_ascii(code, 0, b"struct");
    loop {
        while next_class.is_some_and(|k| k < li) {
            next_class = find_ascii(code, li, b"class");
        }
        while next_struct.is_some_and(|k| k < li) {
            next_struct = find_ascii(code, li, b"struct");
        }
        let (p, kw) = match (next_class, next_struct) {
            (Some(c), Some(s)) if c < s => (c, 5),
            (Some(c), None) => (c, 5),
            (_, Some(s)) => (s, 6),
            (None, None) => return spans,
        };
        let Some((toks, end)) = export_match_at(code, p, kw) else {
            li = p + 1;
            continue;
        };
        li = end;
        let mut i = skip_space(code, end);
        if is(code, i, b'<') {
            match skip_cpp_angle_args(code, i) {
                Some(e) => i = skip_space(code, e),
                None => continue,
            }
        }
        if has(code, i, b"final") && !word_at(code, i + 5) {
            i = skip_space(code, i + 5);
        }
        if !(is(code, i, b'{') || (is(code, i, b':') && !is(code, i + 1, b':'))) {
            continue;
        }
        spans.extend(toks.iter().map(|t| (t.start, t.end)));
    }
}

/// A span pass: the mask of the buffer (the memo's, or a fresh one), the
/// spans found on it, the buffer and the mask blanked the same way, the mask
/// kept as the memo (`blankCppSpans(source, spans, code)`; with no span the
/// memo is the mask of the unchanged text). Whether it changed the text
/// (every span starts with a capital).
fn span_pass<T: Unit>(v: &mut [T], cm: &mut CodeMask<T>, find_spans: impl FnOnce(&[T]) -> Vec<(usize, usize)>) -> bool {
    let mut code = cm.take(v);
    let spans = find_spans(&code);
    blank_cpp_spans(v, &spans, Some(&mut code));
    cm.keep(code);
    !spans.is_empty()
}

/// `blankCppExportMacros(source)` on the buffer: whether it changed it.
pub fn blank_cpp_export_macros<T: Unit>(v: &mut [T], cm: &mut CodeMask<T>) -> bool {
    if !export_hint(v) {
        return false;
    }
    span_pass(v, cm, export_spans)
}

// --- blankCppInlineMacros ----------------------------------------------------------------

/// CPP_INLINE_MACROS.
pub const CPP_INLINE_MACROS: &[&[u8]] = &[
    b"FORCEINLINE_DEBUGGABLE", b"FORCENOINLINE", b"FORCEINLINE",
    b"PUGI__FN_NO_INLINE", b"PUGI__FN", b"PUGIXML_FUNCTION",
    b"_ALWAYS_INLINE_", b"_FORCE_INLINE_",
    b"BOOST_FORCEINLINE", b"BOOST_NOINLINE",
    b"Q_INVOKABLE", b"Q_SCRIPTABLE", b"Q_ALWAYS_INLINE", b"Q_SLOT", b"Q_SIGNAL",
    b"FOLLY_ALWAYS_INLINE", b"FOLLY_NOINLINE",
    b"ABSL_ATTRIBUTE_ALWAYS_INLINE", b"ABSL_ATTRIBUTE_NOINLINE",
    b"LLVM_ATTRIBUTE_ALWAYS_INLINE", b"LLVM_ATTRIBUTE_NOINLINE",
    b"V8_INLINE", b"V8_NOINLINE",
    b"EIGEN_STRONG_INLINE", b"EIGEN_ALWAYS_INLINE", b"EIGEN_DEVICE_FUNC",
    b"RAPIDJSON_FORCEINLINE",
    b"MOZ_ALWAYS_INLINE", b"MOZ_NEVER_INLINE",
    b"PROTOBUF_ALWAYS_INLINE", b"PROTOBUF_NOINLINE",
    b"FMT_CONSTEXPR20", b"FMT_CONSTEXPR", b"FMT_INLINE",
    b"JSON_HEDLEY_ALWAYS_INLINE", b"JSON_HEDLEY_NEVER_INLINE",
    b"HEDLEY_ALWAYS_INLINE", b"HEDLEY_NEVER_INLINE",
    b"GLM_FUNC_QUALIFIER", b"GLM_FUNC_DECL", b"GLM_CONSTEXPR", b"GLM_INLINE",
    b"SIMD_FORCE_INLINE",
    b"SK_ALWAYS_INLINE",
    b"CV_ALWAYS_INLINE", b"CV_INLINE",
    b"EA_FORCE_INLINE", b"EA_NOINLINE",
    b"CC_INLINE",
    b"NEVER_INLINE",
    b"G_INLINE_FUNC", b"SQLITE_PRIVATE", b"SQLITE_API",
    b"STDMETHODCALLTYPE", b"WINAPIV", b"WINAPI", b"APIENTRY",
    b"ALWAYS_INLINE", b"FORCE_INLINE", b"NOINLINE",
];

/// `\s+[A-Za-z_]` at `e`.
#[inline]
fn space_then_ident<T: Unit>(v: &[T], e: usize) -> bool {
    let s = skip_space(v, e);
    s > e && ident_start_at(v, s)
}

/// `blankCppInlineMacros(source)` on the buffer: whether it changed it.
/// CPP_INLINE_MACRO_RE is `\b(NAME|…)\b(?=\s+[A-Za-z_])`, the names longest
/// first; every name is made of word units, so with `\b` on both sides a
/// match is a whole run of word units equal to one of the names (a shorter
/// name tried after a longer one is followed by a word unit). The
/// reference's first test (`indexOf` of each name) only gates this scan,
/// which is exact. A write turns a name into spaces; the next match starts
/// after it and reads none of it (its `\b` reads the unit before a word
/// run's start, which is past the spaces of the lookahead).
pub fn blank_cpp_inline_macros<T: Unit>(v: &mut [T]) -> bool {
    let n = v.len();
    let mut changed = false;
    let mut i = 0;
    while let Some(s) = find(v, i, |c| matches!(c, 0x41..=0x5A | 0x5F)) {
        if word_before(v, s) {
            i = skip_word(v, s);
            continue;
        }
        let e = skip_word(v, s);
        i = e.max(s + 1);
        if (5..=28).contains(&(e - s))
            && CPP_INLINE_MACROS.iter().any(|w| eq_ascii(v, s, e, w))
            && space_then_ident(v, e)
        {
            blank_all(v, s, e);
            changed = true;
        }
        if i >= n {
            break;
        }
    }
    changed
}

// --- blankCppApiPrefixMacros ---------------------------------------------------------------

const API_SUFFIXES: [&[u8]; 3] = [b"_API", b"_EXPORT", b"_ABI"];

/// `/_(?:API|EXPORT|ABI)\b/.test(source)`: each suffix looked for by its
/// first two units together (`_A`, `_E`: [`find_ascii`]), then whole and
/// followed by no word unit.
fn api_hint<T: Unit>(v: &[T]) -> bool {
    API_SUFFIXES.iter().any(|w| {
        let mut i = 0;
        while let Some(k) = find_ascii(v, i, w) {
            if !word_at(v, k + w.len()) {
                return true;
            }
            i = k + 1;
        }
        false
    })
}

/// `blankCppApiPrefixMacros(source)` on the buffer: whether it changed it.
/// CPP_API_PREFIX_RE is `\b[A-Z][A-Z0-9_]*(?:_API|_EXPORT|_ABI)\b(?=\s+[A-Za-z_])`:
/// with `\b` after the suffix, a match ends where its word run ends, and
/// with `\b` before the capital it starts where one starts; `[A-Z0-9_]*`
/// gives back to let a suffix end the run. So a match is a whole word run of
/// `[A-Z0-9_]` that starts with a capital and ends with a suffix (after at
/// least the capital), with spaces and a name start after it. Written in
/// place as the inline macros are.
pub fn blank_cpp_api_prefix_macros<T: Unit>(v: &mut [T]) -> bool {
    if !api_hint(v) {
        return false;
    }
    let mut changed = false;
    let mut i = 0;
    while let Some(s) = find(v, i, |c| matches!(c, 0x41..=0x5A)) {
        if word_before(v, s) {
            i = skip_word(v, s).max(s + 1);
            continue;
        }
        let e = skip_word(v, s);
        i = e.max(s + 1);
        if skip_caps(v, s + 1) == e
            && API_SUFFIXES.iter().any(|w| e - s > w.len() && has(v, e - w.len(), w))
            && space_then_ident(v, e)
        {
            blank_all(v, s, e);
            changed = true;
        }
    }
    changed
}

// --- blankCppInlineAnnotationMacros ------------------------------------------------------------

/// `UMETA`, `UPARAM` or `UE_DEPRECATED` with a boundary before it, at `p`:
/// the name's end as CPP_INLINE_ANNOTATION_RE reads it (`UE_DEPRECATED\w*`
/// whole: a shorter run leaves a word unit where `\s*\(` must be), or `None`.
/// `prefix_only`: the first test's `\b(?:UMETA|UPARAM|UE_DEPRECATED)`.
fn annotation_name_at<T: Unit>(v: &[T], p: usize, prefix_only: bool) -> Option<usize> {
    if word_before(v, p) {
        return None;
    }
    if has(v, p, b"UMETA") {
        return Some(p + 5);
    }
    if has(v, p, b"UPARAM") {
        return Some(p + 6);
    }
    if has(v, p, b"UE_DEPRECATED") {
        return Some(if prefix_only { p + 13 } else { skip_word(v, p + 13) });
    }
    None
}

/// The next annotation name's start and end. All three names start with
/// `U`, so a single forward search can find candidates for any of them.
fn next_annotation_name<T: Unit>(v: &[T], mut from: usize, prefix_only: bool) -> Option<(usize, usize)> {
    while let Some(p) = find(v, from, |c| c == 0x55) {
        if let Some(end) = annotation_name_at(v, p, prefix_only) {
            return Some((p, end));
        }
        from = p + 1;
    }
    None
}

/// `blankCppInlineAnnotationMacros(source)` on the buffer: whether it changed
/// it. Masks raw strings itself. Each match of
/// `\b(?:UMETA|UPARAM|UE_DEPRECATED\w*)\s*\(` (the three names cannot stand
/// at one place, so one reading each) whose argument list closes (the scan
/// of `blankCppAnnotationMacroCalls`) is blanked from its name to its `)`,
/// line ends kept, and the next is looked for from there; one whose list
/// does not close leaves the next to be looked for after its `(`. Matches
/// are found before any write (the reference writes into a copy).
pub fn blank_cpp_inline_annotation_macros<T: Unit>(v: &mut Vec<T>) -> bool {
    if next_annotation_name(v, 0, true).is_none() {
        return false;
    }
    with_raw_strings_masked(v, |v, _| {
        let mut spans = Vec::new();
        let mut ends = MacroCallEnds::<true>::new(v.len());
        let mut li = 0;
        while let Some((p, e)) = next_annotation_name(v, li, false) {
            let o = skip_space(v, e);
            if !is(v, o, b'(') {
                li = p + 1;
                continue;
            }
            match ends.after(v, o) {
                Some(end) => {
                    spans.push((p, end));
                    li = end;
                }
                None => li = o + 1,
            }
        }
        for &(a, b) in &spans {
            blank_keep_crlf(v, a, b);
        }
        !spans.is_empty()
    })
}

// --- blankCppPointerAnnotationMacros -----------------------------------------------------------

/// `/[*&]\s*[A-Z][A-Z0-9]*_/.test(source)`.
fn pointer_hint<T: Unit>(v: &[T]) -> bool {
    let mut i = 0;
    while let Some(k) = find(v, i, |c| c == 0x2A || c == 0x26) {
        i = k + 1;
        let s = skip_space(v, k + 1);
        if upper_at(v, s) && is(v, run(v, s + 1, upper_digit), b'_') {
            return true;
        }
    }
    false
}

/// The operator words a declared name never is.
const OPERATOR_WORDS: &[&[u8]] =
    &[b"and", b"and_eq", b"bitand", b"bitor", b"compl", b"not", b"not_eq", b"or", b"or_eq", b"xor", b"xor_eq"];

/// CPP_POINTER_ANNOTATION_RE's lookahead at `q`:
/// `(?=\*|::|(?!(?:and|…|xor_eq)\b)[A-Za-z_~])`. The negative lookahead
/// fails where the word run at `q` is one of the words.
fn pointer_follow<T: Unit>(v: &[T], q: usize) -> bool {
    is(v, q, b'*')
        || has(v, q, b"::")
        || ((ident_start_at(v, q) || is(v, q, b'~')) && !word_run_is(v, q, OPERATOR_WORDS))
}

/// CPP_POINTER_ANNOTATION_RE at `p` (a `*` or `&`):
/// `([*&])\s*((?:[A-Z][A-Z0-9]*_[A-Z0-9_]*(?:\s+|(?=\*)))+)(?=…)`. The macros
/// of the run and the run's end. Each macro is read whole and needs spaces
/// after it, or a `*` (which ends the run); the run is greedy. When the
/// lookahead fails after the last macro, the engine gives that macro back
/// and the lookahead reads its capital, which it accepts: so the run is the
/// macros but the last, when there are two or more, and no match with one.
fn pointer_match_at<T: Unit>(code: &[T], p: usize) -> Option<(Vec<Tok>, usize)> {
    let s = skip_space(code, p + 1);
    let mut toks: Vec<Tok> = Vec::new();
    let mut q = s;
    while let Some(te) = underscore_macro_at(code, q) {
        let ns = skip_space(code, te);
        if ns > te {
            toks.push(Tok { start: q, end: te, next: ns });
            q = ns;
        } else if is(code, te, b'*') {
            toks.push(Tok { start: q, end: te, next: te });
            break;
        } else {
            break;
        }
    }
    let n = toks.len();
    if n == 0 {
        return None;
    }
    if pointer_follow(code, toks[n - 1].next) {
        let e = toks[n - 1].next;
        return Some((toks, e));
    }
    if n < 2 {
        return None;
    }
    let e = toks[n - 1].start;
    toks.pop();
    Some((toks, e))
}

/// `/(?:[)\]]|\b\d[\w.]*)\s*$/.test(code.slice(Math.max(0, p - 40), p))`: on
/// the slice (`$` its end; `\b` at its start holds before a word unit), the
/// last unit that is no space is `)` or `]`, or the run of `[\w.]` that ends
/// there holds a digit at its start or right after a `.` (where `\b` holds).
fn product_before<T: Unit>(code: &[T], p: usize) -> bool {
    let s = &code[p.saturating_sub(40)..p];
    let mut j = s.len();
    while j > 0 && is_space(s[j - 1].u()) {
        j -= 1;
    }
    if j == 0 {
        return false;
    }
    if matches!(s[j - 1].u(), 0x29 | 0x5D) {
        return true;
    }
    let mut r0 = j;
    while r0 > 0 && (is_word(s[r0 - 1].u()) || s[r0 - 1].u() == 0x2E) {
        r0 -= 1;
    }
    (r0..j).any(|d| matches!(s[d].u(), 0x30..=0x39) && (d == r0 || s[d - 1].u() == 0x2E))
}

/// The spans `blankCppPointerAnnotationMacros` blanks on the mask `code`.
/// After a match the scan resumes at its end (the run's end); a match after
/// `&` with a `*` after the run, or after a product, blanks nothing.
fn pointer_spans<T: Unit>(code: &[T]) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    let mut li = 0;
    while let Some(p) = find(code, li, |c| c == 0x2A || c == 0x26) {
        let Some((toks, end)) = pointer_match_at(code, p) else {
            li = p + 1;
            continue;
        };
        li = end;
        if is(code, p, b'&') && is(code, end, b'*') {
            continue;
        }
        if product_before(code, p) {
            continue;
        }
        spans.extend(toks.iter().map(|t| (t.start, t.end)));
    }
    spans
}

/// `blankCppPointerAnnotationMacros(source)` on the buffer: whether it
/// changed it.
pub fn blank_cpp_pointer_annotation_macros<T: Unit>(v: &mut [T], cm: &mut CodeMask<T>) -> bool {
    if !pointer_hint(v) {
        return false;
    }
    span_pass(v, cm, pointer_spans)
}

// --- blankCppTrailingAttributeMacros ----------------------------------------------------------

/// CPP_PAREN_KEYWORDS.
const CPP_PAREN_KEYWORDS: &[&[u8]] = &[
    b"if", b"while", b"for", b"switch", b"catch", b"return", b"sizeof", b"alignof", b"alignas", b"decltype",
    b"typeid", b"noexcept", b"throw", b"static_assert", b"new", b"delete", b"case", b"requires", b"co_await",
    b"co_yield", b"co_return", b"asm", b"__asm__", b"__attribute__", b"__attribute", b"__declspec", b"_Pragma",
    b"else", b"do", b"constexpr", b"consteval", b"explicit", b"typeof", b"__typeof__", b"__typeof", b"_Alignof",
    b"__alignof__", b"volatile", b"__volatile__",
];

/// `[A-Z][A-Z0-9_]{2,}\b` at `q`: the name's end (the whole `[A-Z0-9_]`
/// run, three units or more, followed by no word unit).
#[inline]
fn caps3_at<T: Unit>(v: &[T], q: usize) -> Option<usize> {
    if !upper_at(v, q) {
        return None;
    }
    let te = skip_caps(v, q + 1);
    (te - q >= 3 && !word_at(v, te)).then_some(te)
}

/// `/\)[\s\w&]*?\b[A-Z][A-Z0-9_]{2,}\b/.test(source)`: after a `)`, within
/// the run of `[\s\w&]` that follows it, a word run (a boundary before it)
/// that is a capitalised name of three or more `[A-Z0-9_]` units followed by
/// no word unit. The lazy run only decides where the search stops first.
fn trailing_hint<T: Unit>(v: &[T]) -> bool {
    let mut i = 0;
    while let Some(k) = find(v, i, |c| c == 0x29) {
        let r = run(v, k + 1, |c| is_space(c) || is_word(c) || c == 0x26);
        let mut q = k + 1;
        while q < r {
            if word_at(v, q) {
                if caps3_at(v, q).is_some() {
                    return true;
                }
                q = skip_word(v, q);
            } else {
                q += 1;
            }
        }
        i = r.max(k + 1);
    }
    false
}

/// CPP_TRAILING_ATTR_CANDIDATE_RE at the `)` at `p`:
/// `\)((?:\s*(?:const|volatile|noexcept|override|final|&&|&)(?![\w]))*)\s*(?=[A-Z][A-Z0-9_]{2,}\b)`:
/// where the macro starts. The qualifiers are read greedily in the order of
/// the alternation (`&&` before `&`: `&&x` takes one `&`); a parse that stops
/// earlier ends before a qualifier, a lowercase word or `&`, where no capital
/// stands, so only the greedy parse can reach the lookahead's capital.
fn trailing_candidate<T: Unit>(code: &[T], p: usize) -> Option<usize> {
    let mut q = p + 1;
    loop {
        let s = skip_space(code, q);
        let word = [&b"const"[..], b"volatile", b"noexcept", b"override", b"final"]
            .into_iter()
            .find(|w| has(code, s, w) && !word_at(code, s + w.len()));
        if let Some(w) = word {
            q = s + w.len();
        } else if has(code, s, b"&&") && !word_at(code, s + 2) {
            q = s + 2;
        } else if is(code, s, b'&') && !word_at(code, s + 1) {
            q = s + 1;
        } else {
            break;
        }
    }
    let ms = skip_space(code, q);
    caps3_at(code, ms).map(|_| ms)
}

/// `/\n[ \t]*\r?\n/.test(m[0])` on `[p, ms)`.
fn blank_line_within<T: Unit>(code: &[T], p: usize, ms: usize) -> bool {
    let mut i = p;
    while let Some(k) = find(&code[..ms], i, |c| c == 0x0A) {
        let mut j = skip_blank(&code[..ms], k + 1);
        if is(&code[..ms], j, b'\r') {
            j += 1;
        }
        if is(&code[..ms], j, b'\n') {
            return true;
        }
        i = k + 1;
    }
    false
}

/// CPP_TRAILING_ATTR_ITEM_RE, sticky at `q`:
/// `[A-Z][A-Z0-9_]{2,}\b(?:\s*\((…three deep…)\))?\s*`, read the one way
/// the run reads it: the name whole, its arguments when they close, the
/// spaces after. The macro's end and where the next may start.
fn trailing_item<T: Unit>(code: &[T], q: usize) -> Option<(usize, usize)> {
    let te = caps3_at(code, q)?;
    let end = macro_args_end(code, te, true);
    Some((end, skip_space(code, end)))
}

/// The run `(?:CPP_TRAILING_ATTR_ITEM_RE)+`, sticky at `ms`. Nothing follows
/// the loop, so the greedy reading is the match: the items one after
/// another. The macros and the end.
fn trailing_run<T: Unit>(code: &[T], ms: usize) -> (Vec<Tok>, usize) {
    let mut toks = Vec::new();
    let mut q = ms;
    while let Some((end, ns)) = trailing_item(code, q) {
        toks.push(Tok { start: q, end, next: ns });
        q = ns;
    }
    (toks, q)
}

/// `cppMacroRunEnd(code, start, item, ends)`: where the run of `item`s read
/// at `start` ends (`start` when no item starts there). Each item depends
/// only on where it starts, so a run read from an item of an earlier run is
/// the rest of that run: `ends` keeps the end for the start of every item
/// read, and a run that reaches one stops there with that end. Each item is
/// read once a pass, where reading every run whole read the rest of a file of
/// macro lines from each line.
fn macro_run_end<T: Unit>(
    code: &[T],
    start: usize,
    item: impl Fn(&[T], usize) -> Option<(usize, usize)>,
    ends: &mut HashMap<usize, usize>,
) -> usize {
    let mut read = Vec::new();
    let mut at = start;
    let end = loop {
        if let Some(&e) = ends.get(&at) {
            break e;
        }
        let Some((_, next)) = item(code, at) else { break at };
        read.push(at);
        at = next;
    };
    for s in read {
        ends.insert(s, end);
    }
    end
}

/// CPP_TRAILING_ATTR_FOLLOW_RE, sticky at `f`:
/// `(?:\{|;|=(?!=)|:(?!:)|->|(?:override|final|const|noexcept)\b)`.
fn trailing_follow<T: Unit>(code: &[T], f: usize) -> bool {
    match at(code, f) {
        0x7B | 0x3B => true,
        0x3D => !is(code, f + 1, b'='),
        0x3A => !is(code, f + 1, b':'),
        0x2D => is(code, f + 1, b'>'),
        _ => [&b"override"[..], b"final", b"const", b"noexcept"].iter().any(|w| has(code, f, w) && !word_at(code, f + w.len())),
    }
}

/// `closesParameterList(code, close)`: walking back from the `)` at `close`
/// (at most 4,000 units, through index 0), the `(` it matches, with no `;`,
/// `{` or `}` on the way; then, in the 200 units before that `(`: a name
/// that is no keyword taking a parenthesised operand and not all capitals,
/// or an `operator` form.
pub fn closes_parameter_list<T: Unit>(code: &[T], close: usize) -> bool {
    let mut depth = 0i64;
    let mut open = None;
    let lo = close.saturating_sub(3999);
    let mut i = close + 1;
    while i > lo {
        i -= 1;
        match code[i].u() {
            0x29 => depth += 1,
            0x28 => {
                depth -= 1;
                if depth == 0 {
                    open = Some(i);
                    break;
                }
            }
            0x3B | 0x7B | 0x7D => return false,
            _ => {}
        }
    }
    let Some(open) = open else { return false };
    let before = &code[open.saturating_sub(200)..open];
    if operator_before(before) {
        return true;
    }
    // `/([A-Za-z_]\w*)\s*$/.exec(before)`: the first place (no `\b`) where a
    // name starts and runs, as word units, to the spaces that end the slice.
    let mut j = before.len();
    while j > 0 && is_space(before[j - 1].u()) {
        j -= 1;
    }
    let mut w = j;
    while w > 0 && is_word(before[w - 1].u()) {
        w -= 1;
    }
    let Some(k) = (w..j).find(|&k| ident_start_at(before, k)) else { return false };
    let name = &before[k..j];
    let keyword = CPP_PAREN_KEYWORDS.iter().any(|kw| eq_ascii(name, 0, name.len(), kw));
    let all_caps = upper_at(name, 0) && name[1..].iter().all(|c| caps(c.u()));
    !keyword && !all_caps
}

/// `/\boperator\s*(?:\(\s*\)|\[\s*\]|[^\s\w()[\]]{1,3}|\s+[A-Za-z_][\w\s:<>*&]*)\s*$/.test(before)`
/// on the slice: at some `operator` with a boundary before it, after its
/// spaces `s`: `()` or `[]` (spaces inside) then spaces to the end; one to
/// three units that are no space, word unit or bracket, then spaces to the
/// end; or (when the spaces after `operator` are not empty, which the
/// engine finds by giving them back to `\s+`) a name start and then only
/// units of `[\w\s:<>*&]` to the end.
fn operator_before<T: Unit>(b: &[T]) -> bool {
    let n = b.len();
    let mut i = 0;
    while let Some(o) = find_ascii(b, i, b"operator") {
        i = o + 1;
        if word_before(b, o) {
            continue;
        }
        let a = o + 8;
        let s = skip_space(b, a);
        let ends_after = |k: usize| skip_space(b, k) == n;
        let pair = |l: u8, r: u8| is(b, s, l) && {
            let t = skip_space(b, s + 1);
            is(b, t, r) && ends_after(t + 1)
        };
        if pair(b'(', b')') || pair(b'[', b']') {
            return true;
        }
        let l = run(b, s, |c| !(is_space(c) || is_word(c) || matches!(c, 0x28 | 0x29 | 0x5B | 0x5D))) - s;
        if (1..=3).contains(&l) && ends_after(s + l) {
            return true;
        }
        if s > a
            && ident_start_at(b, s)
            && b[s + 1..].iter().all(|c| is_word(c.u()) || is_space(c.u()) || matches!(c.u(), 0x3A | 0x3C | 0x3E | 0x2A | 0x26))
        {
            return true;
        }
    }
    false
}

/// The spans `blankCppTrailingAttributeMacros` blanks on the mask `code`:
/// at each candidate (each `)` from where the scan is), when the qualifiers
/// hold no blank line, the run (its end from [`macro_run_end`]) is followed
/// by what may end a declarator, and the `)` closes a parameter list, the
/// run's macros; the scan then resumes after the run, and otherwise after
/// the candidate's match.
fn trailing_spans<T: Unit>(code: &[T]) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    let mut ends = HashMap::new();
    let mut li = 0;
    while let Some(p) = find(code, li, |c| c == 0x29) {
        let Some(ms) = trailing_candidate(code, p) else {
            li = p + 1;
            continue;
        };
        li = ms;
        if blank_line_within(code, p, ms) {
            continue;
        }
        let end = macro_run_end(code, ms, trailing_item, &mut ends);
        if end == ms || !trailing_follow(code, end) || !closes_parameter_list(code, p) {
            continue;
        }
        let (toks, _) = trailing_run(code, ms);
        spans.extend(toks.iter().map(|t| (t.start, t.end)));
        li = end;
    }
    spans
}

/// `blankCppTrailingAttributeMacros(source)` on the buffer: whether it
/// changed it.
pub fn blank_cpp_trailing_attribute_macros<T: Unit>(v: &mut [T], cm: &mut CodeMask<T>) -> bool {
    if !trailing_hint(v) {
        return false;
    }
    span_pass(v, cm, trailing_spans)
}

// --- blankCppDeclaratorAttributeMacros --------------------------------------------------------

/// CPP_TYPE_KEYWORDS.
const CPP_TYPE_KEYWORDS: &[&[u8]] = &[
    b"void", b"bool", b"char", b"char8_t", b"char16_t", b"char32_t", b"wchar_t", b"short", b"int", b"long", b"float",
    b"double", b"signed", b"unsigned", b"auto",
];

/// CPP_KEYWORDS beside CPP_TYPE_KEYWORDS and CPP_PAREN_KEYWORDS.
const CPP_OTHER_KEYWORDS: &[&[u8]] = &[
    b"const", b"volatile", b"static", b"extern", b"inline", b"virtual", b"explicit", b"constexpr", b"consteval",
    b"constinit", b"friend", b"mutable", b"thread_local", b"register", b"typedef", b"using", b"template",
    b"typename", b"class", b"struct", b"union", b"enum", b"namespace", b"operator", b"goto", b"break", b"continue",
    b"default", b"public", b"private", b"protected", b"this", b"true", b"false", b"nullptr", b"and", b"or", b"not",
    b"xor", b"bitand", b"bitor", b"compl", b"and_eq", b"or_eq", b"xor_eq", b"not_eq",
];

/// `CPP_KEYWORDS.has(name)` for the units `[a, b)`.
fn is_cpp_keyword<T: Unit>(v: &[T], a: usize, b: usize) -> bool {
    [CPP_TYPE_KEYWORDS, CPP_PAREN_KEYWORDS, CPP_OTHER_KEYWORDS].iter().any(|l| l.iter().any(|w| eq_ascii(v, a, b, w)))
}

/// `/[\w\]]\s+[A-Z][A-Z0-9]*_[A-Z0-9_]*\s*[(;=,)]/.test(source)`: a macro
/// shape (every run whole) right after spaces that follow a word unit or
/// `]`, then spaces and one of `(;=,)`. The shape starts after a space, so
/// at the start of its `[A-Z0-9_]` run: each run with a `_` is tried once.
fn declarator_hint<T: Unit>(v: &[T]) -> bool {
    let mut i = 0;
    while let Some(k) = find(v, i, |c| c == 0x5F) {
        let mut s = k;
        while s > 0 && caps(v[s - 1].u()) {
            s -= 1;
        }
        let te = skip_caps(v, k + 1);
        i = te.max(k + 1);
        if s == 0 || !space_at(v, s - 1) || underscore_macro_at(v, s) != Some(te) {
            continue;
        }
        let mut x = s - 1;
        while x > 0 && space_at(v, x - 1) {
            x -= 1;
        }
        if x == 0 || !(word_at(v, x - 1) || is(v, x - 1, b']')) {
            continue;
        }
        let f = skip_space(v, te);
        if matches!(at(v, f), 0x28 | 0x3B | 0x3D | 0x2C | 0x29) {
            return true;
        }
    }
    false
}

/// CPP_DECLARATOR_ATTR_ITEM_RE, sticky at `q`:
/// `[A-Z][A-Z0-9]*_[A-Z0-9_]*\b(?:\s*\((…three deep…)\))?\s*`: the macro's
/// end and where the next may start.
fn declarator_item<T: Unit>(code: &[T], q: usize) -> Option<(usize, usize)> {
    let te = underscore_macro_at(code, q).filter(|&te| !word_at(code, te))?;
    let end = macro_args_end(code, te, true);
    Some((end, skip_space(code, end)))
}

/// The run `(?:CPP_DECLARATOR_ATTR_ITEM_RE)+`, sticky at `ms`, read
/// greedily (nothing follows the loop): the items one after another.
fn declarator_run<T: Unit>(code: &[T], ms: usize) -> (Vec<Tok>, usize) {
    let mut toks = Vec::new();
    let mut q = ms;
    while let Some((end, ns)) = declarator_item(code, q) {
        toks.push(Tok { start: q, end, next: ns });
        q = ns;
    }
    (toks, q)
}

/// `followsDeclaredName(code, last)`: the identifier ending at `last` (a
/// word unit) is a name with a lowercase letter and no keyword, and before
/// it (past spaces) stands `*`, `&`, a `>` that is no arrow's (an `>` at the
/// text's start counts: `code[-1]` is `undefined`), a type keyword, a name
/// that is no keyword, or `const` / `volatile` after a `*` or `&`. Nothing
/// before it (`code[-1]`) is no declaration.
pub fn follows_declared_name<T: Unit>(code: &[T], last: usize) -> bool {
    let mut start = last;
    while start > 0 && word_at(code, start - 1) {
        start -= 1;
    }
    let e = last + 1;
    if !ident_start_at(code, start)
        || !code[start..e].iter().all(|c| is_word(c.u()))
        || !code[start..e].iter().any(|c| matches!(c.u(), 0x61..=0x7A))
        || is_cpp_keyword(code, start, e)
    {
        return false;
    }
    // `i` may reach -1.
    let mut i = start as isize - 1;
    while i >= 0 && space_at(code, i as usize) {
        i -= 1;
    }
    if i < 0 {
        return false;
    }
    let iu = i as usize;
    match at(code, iu) {
        0x2A | 0x26 => return true,
        0x3E => return !(iu > 0 && is(code, iu - 1, b'-')),
        _ => {}
    }
    if !word_at(code, iu) {
        return false;
    }
    let mut j = iu;
    while j > 0 && word_at(code, j - 1) {
        j -= 1;
    }
    if eq_ascii(code, j, iu + 1, b"const") || eq_ascii(code, j, iu + 1, b"volatile") {
        let mut k = j as isize - 1;
        while k >= 0 && space_at(code, k as usize) {
            k -= 1;
        }
        return k >= 0 && matches!(at(code, k as usize), 0x2A | 0x26);
    }
    if CPP_TYPE_KEYWORDS.iter().any(|w| eq_ascii(code, j, iu + 1, w)) {
        return true;
    }
    ident_start_at(code, j) && !is_cpp_keyword(code, j, iu + 1)
}

/// The spans `blankCppDeclaratorAttributeMacros` blanks on the mask `code`.
/// CPP_DECLARATOR_ATTR_CANDIDATE_RE, `(?<![\w$])[A-Z][A-Z0-9]*_[A-Z0-9_]*\b`,
/// matches a whole `[A-Z0-9_]` run that holds a `_`, starts with a capital
/// after a unit that is no word unit and no `$`, and is followed by no word
/// unit (each `_` finds its run). Then: spaces and a name or `]` before it,
/// the run (its end from [`macro_run_end`]) followed by `;`, `,`, `)` or a
/// `=` that is no `==`, and a `]` or a declared name before. The scan
/// resumes after the run, and otherwise after the candidate.
fn declarator_spans<T: Unit>(code: &[T]) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    let mut ends = HashMap::new();
    let mut li = 0;
    while let Some(k) = find(code, li, |c| c == 0x5F) {
        let mut ms = k;
        while ms > 0 && caps(code[ms - 1].u()) {
            ms -= 1;
        }
        let te = skip_caps(code, k + 1);
        if ms < li
            || word_before(code, ms)
            || (ms > 0 && is(code, ms - 1, b'$'))
            || underscore_macro_at(code, ms) != Some(te)
            || word_at(code, te)
        {
            li = te.max(k + 1);
            continue;
        }
        li = te;
        // `last`, skipping back over spaces (it may reach -1).
        let mut last = ms as isize - 1;
        while last >= 0 && space_at(code, last as usize) {
            last -= 1;
        }
        if last == ms as isize - 1 || last < 0 {
            continue;
        }
        let lu = last as usize;
        if !(word_at(code, lu) || is(code, lu, b']')) {
            continue;
        }
        let end = macro_run_end(code, ms, declarator_item, &mut ends);
        let follows = matches!(at(code, end), 0x3B | 0x2C | 0x29) || (is(code, end, b'=') && !is(code, end + 1, b'='));
        if end == ms || !follows {
            continue;
        }
        if !is(code, lu, b']') && !follows_declared_name(code, lu) {
            continue;
        }
        let (toks, _) = declarator_run(code, ms);
        spans.extend(toks.iter().map(|t| (t.start, t.end)));
        li = end;
    }
    spans
}

/// `blankCppDeclaratorAttributeMacros(source)` on the buffer: whether it
/// changed it.
pub fn blank_cpp_declarator_attribute_macros<T: Unit>(v: &mut [T], cm: &mut CodeMask<T>) -> bool {
    if !declarator_hint(v) {
        return false;
    }
    span_pass(v, cm, declarator_spans)
}

// --- blankCppLeadingAttributeMacros -----------------------------------------------------------

/// The keywords CPP_LEADING_ATTR_RE's lookahead accepts first.
const LEADING_KEYWORDS: &[&[u8]] = &[
    b"static", b"inline", b"virtual", b"explicit", b"constexpr", b"consteval", b"constinit", b"friend", b"extern",
    b"thread_local", b"mutable", b"typedef", b"using", b"template", b"typename", b"class", b"struct", b"union",
    b"enum", b"void", b"bool", b"char", b"char8_t", b"char16_t", b"char32_t", b"wchar_t", b"short", b"int", b"long",
    b"float", b"double", b"signed", b"unsigned", b"auto", b"decltype", b"return",
];

/// `/(?:^|\]\])[ \t]*[A-Z][A-Z0-9]*_[A-Z0-9_]*\s/m.test(source)`: at a line
/// start or after `]]`, blanks, a macro shape (read whole) and a space.
fn leading_hint<T: Unit>(v: &[T]) -> bool {
    let shape_then_space = |p: usize| {
        let s = skip_blank(v, p);
        underscore_macro_at(v, s).is_some_and(|te| space_at(v, te))
    };
    let mut p = 0;
    loop {
        if shape_then_space(p) {
            return true;
        }
        match find(v, p, is_line_terminator) {
            Some(t) => p = t + 1,
            None => break,
        }
    }
    let mut i = 0;
    while let Some(k) = find_pair(v, i, b']', b']') {
        if shape_then_space(k + 2) {
            return true;
        }
        i = k + 1;
    }
    false
}

/// ARGS (`CPP_TYPE_ARGS`): `<(?:[^<>;{}]|<(?:[^<>;{}]|<[^<>;{}]*>)*>)*>` at
/// `a`, three levels: the end past its `>`, or `None`. Each unit has one
/// reading (a `<` opens a nested list; when that does not close, nothing
/// shorter helps, the next element needs `>`).
fn type_args<T: Unit>(v: &[T], a: usize, depth: u8) -> Option<usize> {
    if !is(v, a, b'<') {
        return None;
    }
    let mut k = a + 1;
    loop {
        match at(v, k) {
            0x3E => return Some(k + 1),
            0x3C => {
                if depth == 0 {
                    return None;
                }
                k = type_args(v, k, depth - 1)?;
            }
            0x3B | 0x7B | 0x7D | END => return None,
            _ => k += 1,
        }
    }
}

/// `(?:\s*ARGS)?` after a type's name at `ie`: the end of the arguments when
/// they match, else `ie` (skipping them never leads to a match: the `<` is
/// then where the declaration's separator or name must be).
fn type_args_end<T: Unit>(v: &[T], ie: usize) -> usize {
    let a = skip_space(v, ie);
    type_args(v, a, 2).unwrap_or(ie)
}

/// CPP_DECLARED_NAME at `q`:
/// `(?:(?:::\s*)?~?[A-Za-z_]\w*(?:\s*::\s*~?[A-Za-z_]\w*)*\s*[(;=[{]|operator\b)`.
/// The first alternative is read greedily (each optional part taken when
/// written, each name whole, the `::` chain as long as it goes: a shorter
/// reading leaves a unit where `[(;=[{]` must be).
fn declared_name<T: Unit>(v: &[T], q: usize) -> bool {
    let mut p = q;
    if has(v, p, b"::") {
        p = skip_space(v, p + 2);
    }
    if is(v, p, b'~') {
        p += 1;
    }
    if ident_start_at(v, p) {
        let mut e = skip_word(v, p + 1);
        loop {
            let s = skip_space(v, e);
            if has(v, s, b"::") {
                let mut t = skip_space(v, s + 2);
                if is(v, t, b'~') {
                    t += 1;
                }
                if ident_start_at(v, t) {
                    e = skip_word(v, t + 1);
                    continue;
                }
            }
            break;
        }
        let f = skip_space(v, e);
        if matches!(at(v, f), 0x28 | 0x3B | 0x3D | 0x5B | 0x7B) {
            return true;
        }
    }
    has(v, q, b"operator") && !word_at(v, q + 8)
}

/// After the type (and its `const` / `volatile`, when taken) at `z`:
/// `(?:\s*[*&]+\s*|\s+)(?:(?:const|volatile)\s+)?DECLARED_NAME`. The
/// separator is the pointer one when a `*` or `&` follows the spaces (the
/// other alternative then leaves the `*` where the name must be), else
/// spaces (one or more); the optional `const ` is tried and skipped (a
/// declared name may be `const (`).
fn declaration_after<T: Unit>(v: &[T], z: usize) -> bool {
    let s = skip_space(v, z);
    let y = if is(v, s, b'*') || is(v, s, b'&') {
        skip_space(v, run(v, s, |c| c == 0x2A || c == 0x26))
    } else if s > z {
        s
    } else {
        return false;
    };
    for w in [&b"const"[..], b"volatile"] {
        if has(v, y, w) {
            let t = skip_space(v, y + w.len());
            if t > y + w.len() && declared_name(v, t) {
                return true;
            }
        }
    }
    declared_name(v, y)
}

/// The fourth alternative of CPP_LEADING_ATTR_RE's lookahead at `q`:
/// `(?:(?:const|volatile)\s+)*TYPE_NAME(?:\s*(?:const|volatile)\b)?(?:\s*[*&]+\s*|\s+)(?:(?:const|volatile)\s+)?DECLARED_NAME`,
/// with TYPE_NAME `(?:::\s*)?(?!(?:const|volatile|operator|return)\b)[A-Za-z_]\w*(?:\s*ARGS)?(?:\s*::\s*[A-Za-z_]\w*(?:\s*ARGS)?)*`.
///
/// Whether it matches (a lookahead needs no more). Its readings: the
/// leading `const ` / `volatile ` all taken (one given back is a type the
/// negative lookahead refuses); the type ending after any of its parts
/// (the engine gives back `::` parts, which matters when a space stands
/// before a `::`: `Foo ::Bar::baz(` is the type `Foo` and the name
/// `::Bar::baz`); a part's name shortened to leave `const` or `volatile` at
/// its end as the qualifier after the type (`Fooconst *x`); the qualifier
/// after the type taken or not. Each name is otherwise whole and each
/// argument list is read one way.
fn typed_declaration<T: Unit>(v: &[T], q: usize) -> bool {
    let mut p = q;
    loop {
        let w = [&b"const"[..], b"volatile"].into_iter().find(|w| has(v, p, w));
        match w {
            Some(w) if space_at(v, p + w.len()) => p = skip_space(v, p + w.len()),
            _ => break,
        }
    }
    let mut t = p;
    if has(v, t, b"::") {
        t = skip_space(v, t + 2);
    }
    if !ident_start_at(v, t) || word_run_is(v, t, &[b"const", b"volatile", b"operator", b"return"]) {
        return false;
    }
    // Each part: its name's `[start, end)` and its end with the arguments.
    let mut parts: Vec<(usize, usize, usize)> = Vec::new();
    let ie = skip_word(v, t + 1);
    parts.push((t, ie, type_args_end(v, ie)));
    loop {
        let last = parts[parts.len() - 1].2;
        let s = skip_space(v, last);
        if has(v, s, b"::") {
            let u = skip_space(v, s + 2);
            if ident_start_at(v, u) {
                let ie = skip_word(v, u + 1);
                parts.push((u, ie, type_args_end(v, ie)));
                continue;
            }
        }
        break;
    }
    for &(ps, pe, end) in &parts {
        // The type ends after this part, the qualifier after it taken or not.
        let s = skip_space(v, end);
        for w in [&b"const"[..], b"volatile"] {
            if has(v, s, w) && !word_at(v, s + w.len()) && declaration_after(v, s + w.len()) {
                return true;
            }
        }
        if declaration_after(v, end) {
            return true;
        }
        // The part's name shortened by a `const` / `volatile` it ends with.
        for w in [&b"const"[..], b"volatile"] {
            if pe - ps > w.len() && has(v, pe - w.len(), w) && declaration_after(v, pe) {
                return true;
            }
        }
    }
    false
}

/// The third alternative of the lookahead at `q`, an out-of-line
/// constructor or destructor:
/// `(?:[A-Za-z_]\w*\s*::\s*)*([A-Za-z_]\w*)\s*::\s*~?\3\s*\(`. The names
/// joined by `::` are read whole (a shorter one leaves a word unit where
/// `::` must be); the back-reference `\3` must then be the next name itself
/// (a `(` or a space follows it). Over every number of leading names the
/// engine tries, a match is: the last two names equal and a `(` after the
/// last; or after the last, `::`, `~`, the last name again and a `(`.
fn out_of_line_structor<T: Unit>(v: &[T], q: usize) -> bool {
    if !ident_start_at(v, q) {
        return false;
    }
    let mut ids: Vec<(usize, usize)> = Vec::new();
    let mut k = q;
    loop {
        let e = skip_word(v, k + 1);
        ids.push((k, e));
        let s = skip_space(v, e);
        if has(v, s, b"::") {
            let t = skip_space(v, s + 2);
            if ident_start_at(v, t) {
                k = t;
                continue;
            }
        }
        break;
    }
    let same = |a: (usize, usize), b: (usize, usize)| a.1 - a.0 == b.1 - b.0 && v[a.0..a.1] == v[b.0..b.1];
    let (ls, le) = ids[ids.len() - 1];
    if ids.len() >= 2 && same(ids[ids.len() - 2], (ls, le)) && is(v, skip_space(v, le), b'(') {
        return true;
    }
    let s = skip_space(v, le);
    if !has(v, s, b"::") {
        return false;
    }
    let t = skip_space(v, s + 2);
    if !is(v, t, b'~') {
        return false;
    }
    let n = le - ls;
    v.get(t + 1..t + 1 + n).is_some_and(|w| w == &v[ls..le]) && is(v, skip_space(v, t + 1 + n), b'(')
}

/// CPP_LEADING_ATTR_RE's lookahead at `q`: a declaration keyword (the word
/// run at `q` is one), `[[`, an out-of-line constructor or destructor, or a
/// whole declaration of a type and a name.
fn leading_follow<T: Unit>(v: &[T], q: usize) -> bool {
    word_run_is(v, q, LEADING_KEYWORDS) || has(v, q, b"[[") || out_of_line_structor(v, q) || typed_declaration(v, q)
}

/// CPP_LEADING_ATTR_ITEM_RE at `q`, `[A-Z][A-Z0-9]*_[A-Z0-9_]*\s+`: a macro,
/// read whole, and all the spaces after it (it needs one). The macro's end
/// and where the next may start.
fn leading_item<T: Unit>(code: &[T], q: usize) -> Option<(usize, usize)> {
    let te = underscore_macro_at(code, q)?;
    let ns = skip_space(code, te);
    (ns != te).then_some((te, ns))
}

/// `cppLeadingRunEnd(code, s, item, follow, farthest)`: where the run of
/// CPP_LEADING_ATTR_RE from `s` (after the line start's or the `]]`'s
/// blanks), `((?:[A-Z][A-Z0-9]*_[A-Z0-9_]*\s+)+)(?=…)`, ends, or `None` for no
/// match. Each macro is read whole and needs spaces after it (all of them: a
/// shorter `\s+` leaves a space where the lookahead needs something else).
/// The run is greedy; when the lookahead fails after it, the engine gives
/// back macros from the end one at a time and tries the lookahead at each, so
/// the run is the longest whose lookahead holds: it ends at the farthest
/// place after its first macro where the lookahead holds. Each macro depends
/// only on where it starts, so a run from a later macro of an earlier run is
/// the rest of it: `farthest` keeps, for the start of every macro read, the
/// farthest place at or after it in its run where the lookahead holds, and a
/// run that reaches one stops there.
fn leading_run_end<T: Unit>(code: &[T], s: usize, farthest: &mut HashMap<usize, Option<usize>>) -> Option<usize> {
    let (_, first) = leading_item(code, s)?;
    let mut read = Vec::new();
    let mut at = first;
    let mut found = loop {
        if let Some(&f) = farthest.get(&at) {
            break f;
        }
        match leading_item(code, at) {
            Some((_, next)) => {
                read.push(at);
                at = next;
            }
            // The run's end, after its last macro.
            None => break leading_follow(code, at).then_some(at),
        }
    };
    for &r in read.iter().rev() {
        if found.is_none() && leading_follow(code, r) {
            found = Some(r);
        }
        farthest.insert(r, found);
    }
    found
}

/// The run of CPP_LEADING_ATTR_RE from `s` ([`leading_run_end`]): the macros
/// and the run's end.
fn leading_run<T: Unit>(code: &[T], s: usize, farthest: &mut HashMap<usize, Option<usize>>) -> Option<(Vec<Tok>, usize)> {
    let end = leading_run_end(code, s, farthest)?;
    let mut toks = Vec::new();
    let mut q = s;
    while q < end {
        let Some((te, ns)) = leading_item(code, q) else { break };
        toks.push(Tok { start: q, end: te, next: ns });
        q = ns;
    }
    Some((toks, end))
}

/// The spans `blankCppLeadingAttributeMacros` blanks on the mask `code`:
/// CPP_LEADING_ATTR_RE under `gm`, tried at each place from where the last
/// match ended that is a line start (`^[ \t]*`, tried first) or holds `]]`
/// (`\]\][ \t]*`); each match's macros.
fn leading_spans<T: Unit>(code: &[T]) -> Vec<(usize, usize)> {
    let n = code.len();
    let mut spans = Vec::new();
    let mut farthest = HashMap::new();
    let mut li = 0;
    loop {
        // The next place at or after `li` that is a line start or holds `]]`.
        let mut p = li;
        let found = loop {
            if p > n {
                break None;
            }
            if p == 0 || lt_at(code, p - 1) || has(code, p, b"]]") {
                break Some(p);
            }
            match find(code, p, |c| is_line_terminator(c) || c == 0x5D) {
                None => break None,
                Some(k) if lt_at(code, k) => p = k + 1,
                Some(k) => {
                    if has(code, k, b"]]") {
                        break Some(k);
                    }
                    p = k + 1;
                }
            }
        };
        let Some(p) = found else { return spans };
        let mut hit = None;
        if p == 0 || lt_at(code, p - 1) {
            hit = leading_run(code, skip_blank(code, p), &mut farthest);
        }
        if hit.is_none() && has(code, p, b"]]") {
            hit = leading_run(code, skip_blank(code, p + 2), &mut farthest);
        }
        match hit {
            Some((toks, end)) => {
                spans.extend(toks.iter().map(|t| (t.start, t.end)));
                li = end;
            }
            None => li = p + 1,
        }
    }
}

/// `blankCppLeadingAttributeMacros(source)` on the buffer: whether it
/// changed it.
pub fn blank_cpp_leading_attribute_macros<T: Unit>(v: &mut [T], cm: &mut CodeMask<T>) -> bool {
    if !leading_hint(v) {
        return false;
    }
    span_pass(v, cm, leading_spans)
}

// --- blankMetalAttributes -----------------------------------------------------------------------

/// METAL_ATTRIBUTE_RE at `p`:
/// `\[\[\s*[A-Za-z_]\w*(?:\s*\([^()\n]*\))?(?:\s*,\s*[A-Za-z_]\w*(?:\s*\([^()\n]*\))?)*\s*\]\]`:
/// the match's end. Each name is whole, an argument list is taken when it
/// closes (`[^()\n]*` stops at a parenthesis or a line feed; skipping it
/// leaves `(` where `,` or `]]` must be), the `,` items as many as follow
/// (one given back leaves `,` where `]]` must be).
fn metal_attribute_at<T: Unit>(v: &[T], p: usize) -> Option<usize> {
    let item = |k: usize| -> Option<usize> {
        if !ident_start_at(v, k) {
            return None;
        }
        let e = skip_word(v, k + 1);
        let o = skip_space(v, e);
        if is(v, o, b'(') {
            let c = run(v, o + 1, |c| !matches!(c, 0x28 | 0x29 | 0x0A));
            if is(v, c, b')') {
                return Some(c + 1);
            }
        }
        Some(e)
    };
    let mut e = item(skip_space(v, p + 2))?;
    loop {
        let c = skip_space(v, e);
        if is(v, c, b',') {
            if let Some(n) = item(skip_space(v, c + 1)) {
                e = n;
                continue;
            }
        }
        break;
    }
    let c = skip_space(v, e);
    has(v, c, b"]]").then_some(c + 2)
}

/// `blankMetalAttributes(source)` on the buffer: whether it changed it.
/// Every unit of a match except CR and LF becomes a space.
/// A failed start moves one unit on. The next match starts after a
/// match's end, and nothing reads behind a start.
pub fn blank_metal_attributes<T: Unit>(v: &mut [T]) -> bool {
    let mut changed = false;
    let mut i = 0;
    while let Some(p) = find_pair(v, i, b'[', b'[') {
        match metal_attribute_at(v, p) {
            Some(e) => {
                blank_keep_crlf(v, p, e);
                changed = true;
                i = e;
            }
            None => i = p + 1,
        }
    }
    changed
}

// --- test support ------------------------------------------------------------------------------

/// The names [`debug_step`] answers (C++'s own; what C++ shares with C is
/// answered by C's).
pub const STEPS: &[&str] = &[
    "rewrite_cpp_access_macros",
    "flatten_mid_statement_conditionals",
    "normalize_cpp_com_interfaces",
    "blank_cpp_export_macros",
    "blank_cpp_inline_macros",
    "blank_cpp_api_prefix_macros",
    "blank_cpp_inline_annotation_macros",
    "blank_cpp_pointer_annotation_macros",
    "blank_cpp_trailing_attribute_macros",
    "blank_cpp_declarator_attribute_macros",
    "blank_cpp_leading_attribute_macros",
    "blank_cpp_export_macros_memo",
    "blank_cpp_pointer_annotation_macros_memo",
    "blank_cpp_trailing_attribute_macros_memo",
    "blank_cpp_declarator_attribute_macros_memo",
    "blank_cpp_leading_attribute_macros_memo",
    "blank_metal_attributes",
    "skip_cpp_space",
    "skip_cpp_angle_args",
    "closes_parameter_list",
    "follows_declared_name",
    "pre_parse_cpp_source",
    "pre_parse_cpp_source_wide",
    "pre_parse_cpp_source_fresh_masks",
];

/// One of the five span passes by its step name.
fn span_pass_named<T: Unit>(name: &str, v: &mut [T], cm: &mut CodeMask<T>) -> Option<bool> {
    Some(match name {
        "blank_cpp_export_macros" => blank_cpp_export_macros(v, cm),
        "blank_cpp_pointer_annotation_macros" => blank_cpp_pointer_annotation_macros(v, cm),
        "blank_cpp_trailing_attribute_macros" => blank_cpp_trailing_attribute_macros(v, cm),
        "blank_cpp_declarator_attribute_macros" => blank_cpp_declarator_attribute_macros(v, cm),
        "blank_cpp_leading_attribute_macros" => blank_cpp_leading_attribute_macros(v, cm),
        _ => return None,
    })
}

/// A JSON string of units.
fn json_units(u: &[u16]) -> Result<String, String> {
    let mut out = String::new();
    crate::doc::values::push_json_str(&mut out, &super::units_to_string(u)?);
    Ok(out)
}

/// One function of the hook alone on `text` (its UTF-16 units), as JSON. A
/// span pass takes `arg` as the memo's mask of `text` (the mask the
/// reference's `maskCppCode` would return, `''` for none: masked afresh);
/// its `_memo` twin answers the mask the memo holds for the text it wrote
/// (`null` when it holds none). The helpers take `arg` as their index and
/// answer a number (`-1` for none) or `true` / `false`.
/// `pre_parse_cpp_source` takes the path as `arg` and is the hook as `apply`
/// runs it; `_wide` on units whatever the text; `_fresh_masks` with
/// `maskCppCode` masking afresh at every call.
pub fn debug_step(name: &str, text: &str, arg: &str) -> Result<String, String> {
    let mut v: Vec<u16> = text.encode_utf16().collect();
    let index = || arg.parse::<usize>().map_err(|_| format!("{name}: an index, not {arg:?}"));
    match name {
        "rewrite_cpp_access_macros" => {
            rewrite_cpp_access_macros(&mut v);
        }
        "flatten_mid_statement_conditionals" => {
            flatten_mid_statement_conditionals(&mut v);
        }
        "normalize_cpp_com_interfaces" => {
            normalize_cpp_com_interfaces(&mut v);
        }
        "blank_cpp_inline_macros" => {
            blank_cpp_inline_macros(&mut v);
        }
        "blank_cpp_api_prefix_macros" => {
            blank_cpp_api_prefix_macros(&mut v);
        }
        "blank_cpp_inline_annotation_macros" => {
            blank_cpp_inline_annotation_macros(&mut v);
        }
        "blank_metal_attributes" => {
            blank_metal_attributes(&mut v);
        }
        "skip_cpp_space" => return Ok(skip_cpp_space(&v, index()?).to_string()),
        "skip_cpp_angle_args" => {
            let i = index()?;
            if i >= v.len() {
                return Err(format!("{name}: {i} is past the text"));
            }
            return Ok(skip_cpp_angle_args(&v, i).map_or("-1".to_string(), |e| e.to_string()));
        }
        "closes_parameter_list" => {
            let i = index()?;
            if i >= v.len() {
                return Err(format!("{name}: {i} is past the text"));
            }
            return Ok(closes_parameter_list(&v, i).to_string());
        }
        "follows_declared_name" => {
            let i = index()?;
            if i >= v.len() || !word_at(&v, i) {
                return Err(format!("{name}: no word unit at {i}"));
            }
            return Ok(follows_declared_name(&v, i).to_string());
        }
        "pre_parse_cpp_source" => {
            let out = pre_parse(arg, text)?.unwrap_or_else(|| text.to_string());
            let mut json = String::new();
            crate::doc::values::push_json_str(&mut json, &out);
            return Ok(json);
        }
        "pre_parse_cpp_source_wide" => v = pre_parse_cpp_source(v, dialect_of(arg), true),
        "pre_parse_cpp_source_fresh_masks" => v = pre_parse_cpp_source(v, dialect_of(arg), false),
        other => {
            let (pass, memo) = match other.strip_suffix("_memo") {
                Some(p) => (p, true),
                None => (other, false),
            };
            let mut cm = CodeMask::<u16>::new(true);
            if !arg.is_empty() {
                let mask: Vec<u16> = arg.encode_utf16().collect();
                if mask.len() != v.len() {
                    return Err(format!("{name}: a mask of {} units for a text of {}", mask.len(), v.len()));
                }
                cm.keep(mask);
            }
            let before = v.clone();
            let held_before = !arg.is_empty();
            if span_pass_named(pass, &mut v, &mut cm).is_none() {
                return Err(format!("no pre-parse step {other}"));
            }
            if !memo {
                return json_units(&v);
            }
            // The memo after the pass: the pass masked (and holds a mask of
            // its output), or its first test failed and the memo is what it
            // was (a mask of the same text, or none).
            let held = cm.take_if_held();
            return match held {
                Some(code) => json_units(&code),
                None if held_before && v == before => json_units(&arg.encode_utf16().collect::<Vec<u16>>()),
                None => Ok("null".to_string()),
            };
        }
    }
    json_units(&v)
}

/// One pass of C++'s composition by its step name, as the composition runs
/// it, with a fresh memo (for timing a pass alone). `None` for a name that
/// is no C++ pass.
fn run_pass<T: Unit>(name: &str, v: &mut Vec<T>, arg: &str) -> Option<bool> {
    let mut cm = CodeMask::<T>::new(true);
    Some(match name {
        "rewrite_cpp_access_macros" => rewrite_cpp_access_macros(v),
        "flatten_mid_statement_conditionals" => flatten_mid_statement_conditionals(v),
        "normalize_cpp_com_interfaces" => normalize_cpp_com_interfaces(v),
        "blank_cpp_inline_macros" => blank_cpp_inline_macros(v),
        "blank_cpp_api_prefix_macros" => blank_cpp_api_prefix_macros(v),
        "blank_cpp_inline_annotation_macros" => blank_cpp_inline_annotation_macros(v),
        "blank_metal_attributes" => blank_metal_attributes(v),
        "pre_parse_cpp_source" => {
            let out = pre_parse_cpp_source(std::mem::take(v), dialect_of(arg), true);
            *v = out;
            true
        }
        other => span_pass_named(other, v, &mut cm)?,
    })
}

/// Test support: the least of `repeat` runs of one C++ pass on `text`, in
/// milliseconds, on the units the hook uses for it (the bytes of a text all
/// ASCII), the copy of the input outside the clock.
pub fn time_step(name: &str, text: &str, arg: &str, repeat: u32) -> Result<f64, String> {
    fn timed<T: Unit>(name: &str, v: Vec<T>, arg: &str, repeat: u32) -> Result<f64, String> {
        let mut best = f64::INFINITY;
        for _ in 0..repeat.max(1) {
            let mut b = v.clone();
            let t0 = std::time::Instant::now();
            if run_pass(name, &mut b, arg).is_none() {
                return Err(format!("no pre-parse pass {name}"));
            }
            best = best.min(t0.elapsed().as_secs_f64() * 1000.0);
            std::hint::black_box(&b);
        }
        Ok(best)
    }
    if text.is_ascii() {
        timed(name, text.as_bytes().to_vec(), arg, repeat)
    } else {
        timed(name, text.encode_utf16().collect(), arg, repeat)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Generated by the reference (Node): 2026-12-08.
    const CASES: &[(&str, &str, &str, &str)] = &[
        ("rewrite_cpp_access_macros", "JSON_PRIVATE_UNLESS_TESTED:\n", "", "private                   :\n"),
        ("rewrite_cpp_access_macros", "Q_SIGNALS:", "", "public   :"),
        ("rewrite_cpp_access_macros", "  Q_SLOTS : // x\n", "", "  public  : // x\n"),
        ("rewrite_cpp_access_macros", "A_PUBLIC:\u{2028}x", "", "public  :\u{2028}x"),
        ("rewrite_cpp_access_macros", "A_B::c", "", "A_B::c"),
        ("rewrite_cpp_access_macros", "X_PROTECTED:  x", "", "X_PROTECTED:  x"),
        ("rewrite_cpp_access_macros", "AB_PUBLIC  :\r\n", "", "public     :\r\n"),
        ("rewrite_cpp_access_macros", "A_PUBLIC:", "", "public  :"),
        ("rewrite_cpp_access_macros", "Q_SIGNALSX:", "", "Q_SIGNALSX:"),
        ("rewrite_cpp_access_macros", "X_PRIVATE:\t\r", "", "private  :\t\r"),
        ("rewrite_cpp_access_macros", "A_PRIVATE_PUBLIC:\nB_PROTECTED :\r\n\tC_PUBLIC\t:\u{2029}", "", "private         :\nprotected   :\r\n\tpublic   :\u{2029}"),
        ("rewrite_cpp_access_macros", "A_PUBLIC:x", "", "A_PUBLIC:x"),
        ("rewrite_cpp_access_macros", "a_PUBLIC:", "", "a_PUBLIC:"),
        ("rewrite_cpp_access_macros", "AB:", "", "AB:"),
        ("rewrite_cpp_access_macros", "", "", ""),
        ("rewrite_cpp_access_macros", "_:", "", "_:"),
        ("rewrite_cpp_access_macros", "x A_PUBLIC:", "", "x A_PUBLIC:"),
        ("flatten_mid_statement_conditionals", "int a = 1; // done\n#ifdef X\n a\n#else\n b\n#endif\n", "", "int a = 1; // done\n#ifdef X\n a\n#else\n b\n#endif\n"),
        ("flatten_mid_statement_conditionals", "int a = 1; // done\r\n#ifdef X\r\n a\r\n#else\r\n b\r\n#endif\r\n", "", "int a = 1; // done\r\n#ifdef X\r\n a\r\n#else\r\n b\r\n#endif\r\n"),
        ("flatten_mid_statement_conditionals", "a; // b/*.c\r\nx\r\n#if A\r\ny\r\n#endif\r\n", "", "a; // b/*.c\r\nx\r\n     \r\ny\r\n      \r\n"),
        ("flatten_mid_statement_conditionals", "a; // b\r\r\n#if A\r\ny\r\n#endif\r\n", "", "a; // b\r\r\n     \r\ny\r\n      \r\n"),
        ("flatten_mid_statement_conditionals", "foo(a,\n#if A\n b,\n#else\n c,\n#endif\n d);\n", "", "foo(a,\n     \n b,\n     \n   \n      \n d);\n"),
        ("flatten_mid_statement_conditionals", "f()\n#if A \\\n && B\n x\n#elif C\n y\n#endif\n", "", "f()\n#if A \\\n && B\n x\n#elif C\n y\n#endif\n"),
        ("flatten_mid_statement_conditionals", "template <typename T>\n#if defined(X)\nconstexpr\n#endif\nauto get();\n", "", "template <typename T>\n              \nconstexpr\n      \nauto get();\n"),
        ("flatten_mid_statement_conditionals", "RAPIDJSON_DIAG_OFF(padded)\n#if A\nx\n#endif\n", "", "RAPIDJSON_DIAG_OFF(padded)\n#if A\nx\n#endif\n"),
        ("flatten_mid_statement_conditionals", "public:\n#if A\nx\n#endif\n", "", "public:\n#if A\nx\n#endif\n"),
        ("flatten_mid_statement_conditionals", "label :\n#if A\nx\n#endif\n", "", "label :\n#if A\nx\n#endif\n"),
        ("flatten_mid_statement_conditionals", "a /* x\n#if A\n b */\n#endif\n", "", "a /* x\n#if A\n b */\n#endif\n"),
        ("flatten_mid_statement_conditionals", "x /* c */\n#ifdef A\ny\n#endif\n", "", "x /* c */\n        \ny\n      \n"),
        ("flatten_mid_statement_conditionals", "x(\n#if A\n#if B\n1\n#else\n2\n#endif\n#else\n3\n#endif\n)", "", "x(\n     \n     \n1\n     \n \n      \n     \n \n      \n)"),
        ("flatten_mid_statement_conditionals", "a\n# iffy\nb\n#endif\n", "", "a\n      \nb\n      \n"),
        ("flatten_mid_statement_conditionals", "a\n#define M \\\n x\n#if A\nb\n#endif\n", "", "a\n#define M \\\n x\n     \nb\n      \n"),
        ("flatten_mid_statement_conditionals", "x // y\rz\n#if A\nb\n#endif", "", "x // y\rz\n     \nb\n      "),
        ("flatten_mid_statement_conditionals", "a\u{2028}#if A\nb\n#endif", "", "a\u{2028}#if A\nb\n#endif"),
        ("flatten_mid_statement_conditionals", "FOO(x) y\n#if A\nb\n#endif", "", "FOO(x) y\n     \nb\n      "),
        ("flatten_mid_statement_conditionals", "FOO(x)\n#if A\nb\n#endif", "", "FOO(x)\n#if A\nb\n#endif"),
        ("flatten_mid_statement_conditionals", "FOO (x\u{2028})\n#if A\nb\n#endif", "", "FOO (x\u{2028})\n     \nb\n      "),
        ("flatten_mid_statement_conditionals", "", "", ""),
        ("flatten_mid_statement_conditionals", "#", "", "#"),
        ("flatten_mid_statement_conditionals", "x\n#if", "", "x\n   "),
        ("flatten_mid_statement_conditionals", "x/*/\n#if A\nb\n#endif", "", "x/*/\n#if A\nb\n#endif"),
        ("normalize_cpp_com_interfaces", "interface IFoo : public IUnknown { virtual void f(); };", "", "struct    IFoo : public IUnknown { virtual void f(); };"),
        ("normalize_cpp_com_interfaces", "interface IFoo { void f(); };", "", "interface IFoo { void f(); };"),
        ("normalize_cpp_com_interfaces", "interface IFoo { virtual void f(); };", "", "struct    IFoo { virtual void f(); };"),
        ("normalize_cpp_com_interfaces", "#define interface struct\ninterface IFoo { void f(); };", "", "#define interface struct\nstruct    IFoo { void f(); };"),
        ("normalize_cpp_com_interfaces", "interface IFoo { interface IBar { virtual int g(); }; };", "", "struct    IFoo { struct    IBar { virtual int g(); }; };"),
        ("normalize_cpp_com_interfaces", "; interface I : a { }", "", "; struct    I : a { }"),
        ("normalize_cpp_com_interfaces", "{interface I : a { }", "", "{struct    I : a { }"),
        ("normalize_cpp_com_interfaces", "x interface I : a { }", "", "x interface I : a { }"),
        ("normalize_cpp_com_interfaces", "// interface I : a {\n", "", "// interface I : a {\n"),
        ("normalize_cpp_com_interfaces", "\"interface I : a {\"", "", "\"interface I : a {\""),
        ("normalize_cpp_com_interfaces", "#if interface I : a {\n", "", "#if interface I : a {\n"),
        ("normalize_cpp_com_interfaces", "interface I : a;b {", "", "interface I : a;b {"),
        ("normalize_cpp_com_interfaces", "interface 1 : a {", "", "interface 1 : a {"),
        ("normalize_cpp_com_interfaces", "interface I\n: a\n{", "", "struct    I\n: a\n{"),
        ("normalize_cpp_com_interfaces", "interface I { virtualx f; }", "", "interface I { virtualx f; }"),
        ("normalize_cpp_com_interfaces", "interface I {} virtual", "", "interface I {} virtual"),
        ("normalize_cpp_com_interfaces", "/* #define interface struct */\ninterface I { };", "", "/* #define interface struct */\ninterface I { };"),
        ("normalize_cpp_com_interfaces", "  #  define\tinterface\tstruct\ninterface I { };", "", "  #  define\tinterface\tstruct\nstruct    I { };"),
        ("normalize_cpp_com_interfaces", "#define interface structx\ninterface I { };", "", "#define interface structx\ninterface I { };"),
        ("normalize_cpp_com_interfaces", "interface", "", "interface"),
        ("normalize_cpp_com_interfaces", "", "", ""),
        ("blank_cpp_export_macros", "class FOO_API final : Base {};", "", "class FOO_API final : Base {};"),
        ("blank_cpp_export_macros", "class FOO_API BAR {};", "", "class         BAR {};"),
        ("blank_cpp_export_macros", "class FOO_API BAR final {};", "", "class         BAR final {};"),
        ("blank_cpp_export_macros", "class A_B C_D E_F : x {};", "", "class         E_F : x {};"),
        ("blank_cpp_export_macros", "struct ALIGN_AS(64U) HandleImpl : public ClockHandle {};", "", "struct               HandleImpl : public ClockHandle {};"),
        ("blank_cpp_export_macros", "class FOO (((x))) Bar {};", "", "class FOO (((x))) Bar {};"),
        ("blank_cpp_export_macros", "class FOO BAR ::Baz {};", "", "class     BAR ::Baz {};"),
        ("blank_cpp_export_macros", "class FOO_API Bar<T, U> {};", "", "class         Bar<T, U> {};"),
        ("blank_cpp_export_macros", "class FOO_API Bar<a < b> {};", "", "class FOO_API Bar<a < b> {};"),
        ("blank_cpp_export_macros", "class FOO_API Bar::Baz final {};", "", "class         Bar::Baz final {};"),
        ("blank_cpp_export_macros", "class X_Y Z :: W {};", "", "class     Z :: W {};"),
        ("blank_cpp_export_macros", "struct\nABC_EXPORT DEF Foo {", "", "struct\n               Foo {"),
        ("blank_cpp_export_macros", "class FOO (x)y Bar {", "", "class FOO (x)y Bar {"),
        ("blank_cpp_export_macros", "class FOO(x)Bar {", "", "class FOO(x)Bar {"),
        ("blank_cpp_export_macros", "subclass FOO Bar {", "", "subclass FOO Bar {"),
        ("blank_cpp_export_macros", "class FOO Bar<a->b> {", "", "class     Bar<a->b> {"),
        ("blank_cpp_export_macros", "class FOO finalx {", "", "class     finalx {"),
        ("blank_cpp_export_macros", "class F O {", "", "class F O {"),
        ("blank_cpp_export_macros", "class FOO \"x\" Bar {", "", "class FOO \"x\" Bar {"),
        ("blank_cpp_export_macros", "class FOO Bar", "", "class FOO Bar"),
        ("blank_cpp_export_macros", "", "", ""),
        ("blank_cpp_inline_macros", "FORCEINLINE FString GetName();", "", "            FString GetName();"),
        ("blank_cpp_inline_macros", "FORCEINLINE_DEBUGGABLE int f();", "", "                       int f();"),
        ("blank_cpp_inline_macros", "x = FORCEINLINE ? a : b;", "", "x = FORCEINLINE ? a : b;"),
        ("blank_cpp_inline_macros", "FORCEINLINE_X int y;", "", "FORCEINLINE_X int y;"),
        ("blank_cpp_inline_macros", "_FORCE_INLINE_ int z;", "", "               int z;"),
        ("blank_cpp_inline_macros", "xFORCEINLINE int a;", "", "xFORCEINLINE int a;"),
        ("blank_cpp_inline_macros", "FORCEINLINE\n_x;", "", "           \n_x;"),
        ("blank_cpp_inline_macros", "WINAPIV f();", "", "        f();"),
        ("blank_cpp_inline_macros", "WINAPI\u{a0}f();", "", "      \u{a0}f();"),
        ("blank_cpp_inline_macros", "WINAPI\u{85}f();", "", "WINAPI\u{85}f();"),
        ("blank_cpp_inline_macros", "NOINLINE", "", "NOINLINE"),
        ("blank_cpp_inline_macros", "", "", ""),
        ("blank_cpp_api_prefix_macros", "ENGINE_API virtual void Tick();", "", "           virtual void Tick();"),
        ("blank_cpp_api_prefix_macros", "int x = SOME_API;", "", "int x = SOME_API;"),
        ("blank_cpp_api_prefix_macros", "A_APIx int y;", "", "A_APIx int y;"),
        ("blank_cpp_api_prefix_macros", "FOO_EXPORT_API int z;", "", "               int z;"),
        ("blank_cpp_api_prefix_macros", "X_ABI\nint w;", "", "     \nint w;"),
        ("blank_cpp_api_prefix_macros", "_API int a;", "", "_API int a;"),
        ("blank_cpp_api_prefix_macros", "a_API int b;", "", "a_API int b;"),
        ("blank_cpp_api_prefix_macros", "A_API_ int c;", "", "A_API_ int c;"),
        ("blank_cpp_api_prefix_macros", "A__API int d;", "", "       int d;"),
        ("blank_cpp_api_prefix_macros", "A1_API int e;", "", "       int e;"),
        ("blank_cpp_api_prefix_macros", "1A_API int f;", "", "1A_API int f;"),
        ("blank_cpp_api_prefix_macros", "A_EXPORT\u{3000}g;", "", "        \u{3000}g;"),
        ("blank_cpp_api_prefix_macros", "", "", ""),
        ("blank_cpp_inline_annotation_macros", "enum E { A UMETA(DisplayName=\"a)\"), B };", "", "enum E { A                        , B };"),
        ("blank_cpp_inline_annotation_macros", "void f(UPARAM(ref) int& x);", "", "void f(            int& x);"),
        ("blank_cpp_inline_annotation_macros", "using F UE_DEPRECATED(5.5, \"x\") = T;", "", "using F                         = T;"),
        ("blank_cpp_inline_annotation_macros", "xUMETA(x) y", "", "xUMETA(x) y"),
        ("blank_cpp_inline_annotation_macros", "UMETAX(x)", "", "UMETAX(x)"),
        ("blank_cpp_inline_annotation_macros", "UMETA (x", "", "UMETA (x"),
        ("blank_cpp_inline_annotation_macros", "UMETA(R\"(x))\") y", "", "               y"),
        ("blank_cpp_inline_annotation_macros", "UMETA(')') y", "", "           y"),
        ("blank_cpp_inline_annotation_macros", "UE_DEPRECATEDX (a) b", "", "                   b"),
        ("blank_cpp_inline_annotation_macros", "UMETA((a)(b)) c", "", "              c"),
        ("blank_cpp_inline_annotation_macros", "UMETA(\"\\\") d", "", "UMETA(\"\\\") d"),
        ("blank_cpp_inline_annotation_macros", "UMETA(\r\n) e", "", "      \r\n  e"),
        ("blank_cpp_inline_annotation_macros", "", "", ""),
        ("blank_cpp_pointer_annotation_macros", "const Descriptor* PROTOBUF_NONNULL descriptor();", "", "const Descriptor*                  descriptor();"),
        ("blank_cpp_pointer_annotation_macros", "Any* PROTOBUF_RESTRICT PROTOBUF_NONNULL other;", "", "Any*                                    other;"),
        ("blank_cpp_pointer_annotation_macros", "const FieldDescriptor* PROTOBUF_NULLABLE* PROTOBUF_NONNULL field;", "", "const FieldDescriptor*                  *                  field;"),
        ("blank_cpp_pointer_annotation_macros", "x = a * MAX_LEN + 1;", "", "x = a * MAX_LEN + 1;"),
        ("blank_cpp_pointer_annotation_macros", "f(flags & FOO_BIT) && ok;", "", "f(flags & FOO_BIT) && ok;"),
        ("blank_cpp_pointer_annotation_macros", "sizeof(int) * CHAR_BIT * 3;", "", "sizeof(int) * CHAR_BIT * 3;"),
        ("blank_cpp_pointer_annotation_macros", "x = 1.5e3 * A_B c;", "", "x = 1.5e3 * A_B c;"),
        ("blank_cpp_pointer_annotation_macros", "y = abc1 * A_B c;", "", "y = abc1 *     c;"),
        ("blank_cpp_pointer_annotation_macros", "z = a.1 * A_B c;", "", "z = a.1 * A_B c;"),
        ("blank_cpp_pointer_annotation_macros", "Foo* A_B and c;", "", "Foo* A_B and c;"),
        ("blank_cpp_pointer_annotation_macros", "Foo* A_B C_D and;", "", "Foo*     C_D and;"),
        ("blank_cpp_pointer_annotation_macros", "Foo* A_B ::c;", "", "Foo*     ::c;"),
        ("blank_cpp_pointer_annotation_macros", "Foo& A_B *c;", "", "Foo& A_B *c;"),
        ("blank_cpp_pointer_annotation_macros", "Foo* A_B~c;", "", "Foo* A_B~c;"),
        ("blank_cpp_pointer_annotation_macros", "Foo *A_B", "", "Foo *A_B"),
        ("blank_cpp_pointer_annotation_macros", "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx1 * A_B c", "", "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx1 *     c"),
        ("blank_cpp_pointer_annotation_macros", "abxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx * A_B c", "", "abxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx *     c"),
        ("blank_cpp_pointer_annotation_macros", "]\n * A_B c", "", "]\n * A_B c"),
        ("blank_cpp_pointer_annotation_macros", "Foo* \"A_B\" c;", "", "Foo* \"A_B\" c;"),
        ("blank_cpp_pointer_annotation_macros", "Foo* A_B\u{2028}c;", "", "Foo*    \u{2028}c;"),
        ("blank_cpp_pointer_annotation_macros", "", "", ""),
        ("blank_cpp_trailing_attribute_macros", "void Wait() LOCKS_EXCLUDED(mu_) {}", "", "void Wait()                     {}"),
        ("blank_cpp_trailing_attribute_macros", "const T& unknown_fields() const\n ABSL_ATTRIBUTE_LIFETIME_BOUND {", "", "const T& unknown_fields() const\n                               {"),
        ("blank_cpp_trailing_attribute_macros", "~Any() PROTOBUF_FINAL;", "", "~Any()               ;"),
        ("blank_cpp_trailing_attribute_macros", "if (x) FOO;", "", "if (x) FOO;"),
        ("blank_cpp_trailing_attribute_macros", "int x = (int) MAX_VALUE;", "", "int x = (int) MAX_VALUE;"),
        ("blank_cpp_trailing_attribute_macros", "void f() &&x FOO {}", "", "void f() &&x FOO {}"),
        ("blank_cpp_trailing_attribute_macros", "void f() && FOO {}", "", "void f() &&     {}"),
        ("blank_cpp_trailing_attribute_macros", "void f()\n\n FOO {}", "", "void f()\n\n FOO {}"),
        ("blank_cpp_trailing_attribute_macros", "void f()\n \r\n FOO {}", "", "void f()\n \r\n FOO {}"),
        ("blank_cpp_trailing_attribute_macros", "bool operator==(const A&) const FOO_X;", "", "bool operator==(const A&) const      ;"),
        ("blank_cpp_trailing_attribute_macros", "auto operator()() FOO_X {}", "", "auto operator()()       {}"),
        ("blank_cpp_trailing_attribute_macros", "operator bool() FOO_X;", "", "operator bool()      ;"),
        ("blank_cpp_trailing_attribute_macros", "FMT_PRAGMA(x) TEST(a, b) {}", "", "FMT_PRAGMA(x) TEST(a, b) {}"),
        ("blank_cpp_trailing_attribute_macros", "void f() FOO_X(a(b(c))) BAR_Y = 0;", "", "void f()                      = 0;"),
        ("blank_cpp_trailing_attribute_macros", "void f() FOO_X(a(b(c(d)))) ;", "", "void f() FOO_X(a(b(c(d)))) ;"),
        ("blank_cpp_trailing_attribute_macros", "void f() FOO == 1;", "", "void f() FOO == 1;"),
        ("blank_cpp_trailing_attribute_macros", "void f() FOO ::x;", "", "void f() FOO ::x;"),
        ("blank_cpp_trailing_attribute_macros", "void f() FOO -> int;", "", "void f()     -> int;"),
        ("blank_cpp_trailing_attribute_macros", "void f() FOO constx;", "", "void f() FOO constx;"),
        ("blank_cpp_trailing_attribute_macros", "void f() FOO const;", "", "void f()     const;"),
        ("blank_cpp_trailing_attribute_macros", "operator <<=() FOO;", "", "operator <<=()    ;"),
        ("blank_cpp_trailing_attribute_macros", "operator ...() FOO;", "", "operator ...()    ;"),
        ("blank_cpp_trailing_attribute_macros", "(\u{e000}x\u{e001}3998\u{e002}) FOO {", "", "(\u{e000}x\u{e001}3998\u{e002}) FOO {"),
        ("blank_cpp_trailing_attribute_macros", "g(\u{e000}x\u{e001}198\u{e002}) FOO {", "", "g(\u{e000}x\u{e001}198\u{e002})     {"),
        ("blank_cpp_trailing_attribute_macros", "f(a; b) FOO {", "", "f(a; b) FOO {"),
        ("blank_cpp_trailing_attribute_macros", "f(a) &x FOO;", "", "f(a) &x FOO;"),
        ("blank_cpp_trailing_attribute_macros", "#if f(a)\nFOO {", "", "#if f(a)\nFOO {"),
        ("blank_cpp_trailing_attribute_macros", "", "", ""),
        ("blank_cpp_declarator_attribute_macros", "port::CondVar cv GUARDED_BY(mu);", "", "port::CondVar cv               ;"),
        ("blank_cpp_declarator_attribute_macros", "Foo DEFAULT_OPTIONS;", "", "Foo DEFAULT_OPTIONS;"),
        ("blank_cpp_declarator_attribute_macros", "const Foo kMAX_SIZE;", "", "const Foo kMAX_SIZE;"),
        ("blank_cpp_declarator_attribute_macros", "typedef Foo BAR_T;", "", "typedef Foo BAR_T;"),
        ("blank_cpp_declarator_attribute_macros", "return x FOO_X;", "", "return x FOO_X;"),
        ("blank_cpp_declarator_attribute_macros", "f(a, b FOO_X);", "", "f(a, b FOO_X);"),
        ("blank_cpp_declarator_attribute_macros", "int offsets[] ABSL_ATTRIBUTE_SECTION_VARIABLE(protodesc_cold) = {", "", "int offsets[]\u{e000} \u{e001}49\u{e002}= {"),
        ("blank_cpp_declarator_attribute_macros", "Foo* const name A_B;", "", "Foo* const name    ;"),
        ("blank_cpp_declarator_attribute_macros", "Foo<int> name A_B = 1;", "", "Foo<int> name     = 1;"),
        ("blank_cpp_declarator_attribute_macros", "a->b name A_B;", "", "a->b name    ;"),
        ("blank_cpp_declarator_attribute_macros", "x == y A_B == 2;", "", "x == y A_B == 2;"),
        ("blank_cpp_declarator_attribute_macros", "$x A_B;", "", "$x A_B;"),
        ("blank_cpp_declarator_attribute_macros", "int n A_B C_D;", "", "int n        ;"),
        ("blank_cpp_declarator_attribute_macros", "n A_B;", "", "n A_B;"),
        ("blank_cpp_declarator_attribute_macros", ">n A_B;", "", ">n    ;"),
        ("blank_cpp_declarator_attribute_macros", "int 9n A_B;", "", "int 9n A_B;"),
        ("blank_cpp_declarator_attribute_macros", "int N A_B;", "", "int N A_B;"),
        ("blank_cpp_declarator_attribute_macros", "x$A_B;", "", "x$A_B;"),
        ("blank_cpp_declarator_attribute_macros", "int n A_B(x(y(z(w)))) ;", "", "int n A_B(x(y(z(w)))) ;"),
        ("blank_cpp_declarator_attribute_macros", "int n A_Bx;", "", "int n A_Bx;"),
        ("blank_cpp_declarator_attribute_macros", "int n A_B=1;", "", "int n    =1;"),
        ("blank_cpp_declarator_attribute_macros", "int n A_B", "", "int n A_B"),
        ("blank_cpp_declarator_attribute_macros", "", "", ""),
        ("blank_cpp_leading_attribute_macros", "PROTOBUF_FUTURE_ADD_EARLY_NODISCARD absl::string_view name() const {", "", "                                    absl::string_view name() const {"),
        ("blank_cpp_leading_attribute_macros", "[[nodiscard]] PROTOBUF_NDEBUG_INLINE Ptr<T> Make(int);", "", "[[nodiscard]]                        Ptr<T> Make(int);"),
        ("blank_cpp_leading_attribute_macros", "GTEST_API_ std::string JoinAsTuple(int);", "", "           std::string JoinAsTuple(int);"),
        ("blank_cpp_leading_attribute_macros", "DWORD_PTR value = 0;", "", "DWORD_PTR value = 0;"),
        ("blank_cpp_leading_attribute_macros", "HANDLE_T Open(int);", "", "HANDLE_T Open(int);"),
        ("blank_cpp_leading_attribute_macros", "SIZE_T const n = 1;", "", "SIZE_T const n = 1;"),
        ("blank_cpp_leading_attribute_macros", "FOO_API BAR_T name;", "", "        BAR_T name;"),
        ("blank_cpp_leading_attribute_macros", "A_B Any::Impl_::Impl_(int);", "", "    Any::Impl_::Impl_(int);"),
        ("blank_cpp_leading_attribute_macros", "A_B Any::~Any();", "", "    Any::~Any();"),
        ("blank_cpp_leading_attribute_macros", "A_B Fooconst * x;", "", "    Fooconst * x;"),
        ("blank_cpp_leading_attribute_macros", "A_B Foo ::Bar::baz(", "", "    Foo ::Bar::baz("),
        ("blank_cpp_leading_attribute_macros", "A_B Foo const (x);", "", "    Foo const (x);"),
        ("blank_cpp_leading_attribute_macros", "A_B const Foo<A<B<C>>> * const name;", "", "    const Foo<A<B<C>>> * const name;"),
        ("blank_cpp_leading_attribute_macros", "A_B Foo<a<b<c<d>>>> name;", "", "A_B Foo<a<b<c<d>>>> name;"),
        ("blank_cpp_leading_attribute_macros", "A_B Foo operator==(x);", "", "    Foo operator==(x);"),
        ("blank_cpp_leading_attribute_macros", "A_B constconst x;", "", "    constconst x;"),
        ("blank_cpp_leading_attribute_macros", "A_B const x;", "", "A_B const x;"),
        ("blank_cpp_leading_attribute_macros", "A_B return x;", "", "    return x;"),
        ("blank_cpp_leading_attribute_macros", "A_B A::A::B(", "", "A_B A::A::B("),
        ("blank_cpp_leading_attribute_macros", "A_B A :: B :: ~ B (", "", "A_B A :: B :: ~ B ("),
        ("blank_cpp_leading_attribute_macros", "A_B A::AB(", "", "A_B A::AB("),
        ("blank_cpp_leading_attribute_macros", "A_B Foo<T> ::Bar n(", "", "    Foo<T> ::Bar n("),
        ("blank_cpp_leading_attribute_macros", "A_B Foo volatile* n;", "", "    Foo volatile* n;"),
        ("blank_cpp_leading_attribute_macros", "A_B\nC_D int x;", "", "   \n    int x;"),
        ("blank_cpp_leading_attribute_macros", "x; ]] A_B int y;", "", "x; ]]     int y;"),
        ("blank_cpp_leading_attribute_macros", "]]]] A_B static int y;", "", "]]]]     static int y;"),
        ("blank_cpp_leading_attribute_macros", "A_B\u{2028}int y;", "", "   \u{2028}int y;"),
        ("blank_cpp_leading_attribute_macros", "A_B char8_tx y;", "", "    char8_tx y;"),
        ("blank_cpp_leading_attribute_macros", "", "", ""),
        ("blank_metal_attributes", "float4 p [[position]];", "", "float4 p             ;"),
        ("blank_metal_attributes", "x [[buffer(0), raster_order_group(0)]]", "", "x                                     "),
        ("blank_metal_attributes", "a[[]{}()]", "", "a[[]{}()]"),
        ("blank_metal_attributes", "x [[\nbuffer(0) ]]", "", "x   \n            "),
        ("blank_metal_attributes", "x [[ a(\n) ]]", "", "x [[ a(\n) ]]"),
        ("blank_metal_attributes", "x [[a(b)(c)]]", "", "x [[a(b)(c)]]"),
        ("blank_metal_attributes", "x [[a , b ,]]", "", "x [[a , b ,]]"),
        ("blank_metal_attributes", "[[[a]]", "", "[     "),
        ("blank_metal_attributes", "x [[a(\r)]]", "", "x     \r   "),
        ("blank_metal_attributes", "", "", ""),
        ("pre_parse_cpp_source_wide", "__launch_bounds__\n(256) k();\n#define AB 1\nint y;\n#define LONGER 2\nint z;\n", "a.cu", "                 \n      k();\n#define AB 1\nint y;\n#define LONGER 2\nint z;\n"),
        ("pre_parse_cpp_source_wide", "__global__ void __launch_bounds__\n(256) k();\n#define AB 1\nint y;\n#define LONGER 2\nint z;\n", "a.h", "           void                  \n      k();\n#define AB 1\nint y;\n#define LONGER 2\nint z;\n"),
        ("pre_parse_cpp_source_wide", "struct V { float4 p [[\nposition]];\n#define AB 1\nint y;\n#define LONGER 2\n};\n", "a.metal", "struct V { float4 p   \n          ;\n#define AB 1\nint y;\n#define LONGER 2\n};\n"),
        ("pre_parse_cpp_source_wide", "struct V { float4 p [[\nposition]];\n#define AB 1\nint y;\n#define LONGER 2\n};\nauto r = R\"(x)\";\n", "a.metal", "struct V { float4 p   \n          ;\n#define AB 1\nint y;\n#define LONGER 2\n};\nauto r = R\"(x)\";\n"),
        ("pre_parse_cpp_source_wide", "class FOO_API X {};\nint x; // done\r\n#ifdef X\r\n a\r\n#else\r\n b\r\n#endif\r\n", "a.cpp", "class         X {};\nint x; // done\r\n#ifdef X\r\n a\r\n#else\r\n b\r\n#endif\r\n"),
        ("pre_parse_cpp_source_wide", "class FOO_API X {};\nint x; // done\n#ifdef X\n a\n#else\n b\n#endif\n", "a.cpp", "class         X {};\nint x; // done\n#ifdef X\n a\n#else\n b\n#endif\n"),
        ("pre_parse_cpp_source_wide", "x [[a]]", "A.METAL", "x      "),
        ("pre_parse_cpp_source_wide", "x [[a]]", "a.metalx", "x [[a]]"),
        ("pre_parse_cpp_source_wide", "k<<<a, b>>>(x);", "k/A.CUH", "k          (x);"),
        ("pre_parse_cpp_source_wide", "k<<<a, b>>>(x);", "k/a.cux", "k<<<a, b>>>(x);"),
        ("pre_parse_cpp_source_wide", "k<<<a, b>>>(x); __global__", "", "k          (x);           "),
        ("pre_parse_cpp_source_wide", "#define FMT_API FMT_VISIBILITY(\"default\")\nFMT_API void f();\n", "a.cpp", "#define FMT_API FMT_VISIBILITY(\"default\")\n        void f();\n"),
        ("pre_parse_cpp_source_wide", "class FOO_API X : B {\n  FOO_API virtual void f() const PROTOBUF_FINAL;\n  const Descriptor* PROTOBUF_NONNULL d() const ABSL_ATTRIBUTE_LIFETIME_BOUND;\n  int n_ GUARDED_BY(mu_);\n  PROTOBUF_NDEBUG_INLINE Ptr<T> Make();\n};\nQ_OBJECT\n", "a.cpp", "class         X : B {\n          virtual void f() const               ;\n  const Descriptor*                  d() const                              ;\n  int n_                ;\n                         Ptr<T> Make();\n};\n        \n"),
        ("pre_parse_cpp_source_wide", "auto s = R\"(class FOO_API X {})\"; class FOO_API Y {};", "a.cpp", "auto s = R\"(class FOO_API X {})\"; class         Y {};"),
        ("pre_parse_cpp_source_wide", "", "a.cpp", ""),
    ];
    const HELPERS: &[(&str, &str, &str, &str)] = &[
        ("skip_cpp_angle_args", "Foo<a<b>> x", "3", "9"),
        ("skip_cpp_angle_args", "Foo<a->b> x", "3", "9"),
        ("skip_cpp_angle_args", "Foo<sizeof(a) < 4> x", "3", "-1"),
        ("skip_cpp_angle_args", "Foo<a) x", "3", "-1"),
        ("skip_cpp_angle_args", "Foo<a; x", "3", "-1"),
        ("skip_cpp_angle_args", "Foo<a", "3", "-1"),
        ("skip_cpp_angle_args", "<\u{e000}x\u{e001}3998\u{e002}>", "0", "4000"),
        ("skip_cpp_angle_args", "<\u{e000}x\u{e001}3999\u{e002}>", "0", "-1"),
        ("skip_cpp_angle_args", "<>>", "0", "2"),
        ("closes_parameter_list", "void f(a)", "8", "true"),
        ("closes_parameter_list", "if (a)", "5", "false"),
        ("closes_parameter_list", "FOO(a)", "5", "false"),
        ("closes_parameter_list", "(a)", "2", "false"),
        ("closes_parameter_list", "f(a; b)", "6", "false"),
        ("closes_parameter_list", "operator()()", "11", "true"),
        ("closes_parameter_list", "operator ==(a)", "13", "true"),
        ("closes_parameter_list", "operator const char*()", "21", "true"),
        ("closes_parameter_list", "9abc(x)", "6", "true"),
        ("closes_parameter_list", "12(x)", "4", "false"),
        ("closes_parameter_list", "f\u{e000} \u{e001}199\u{e002}(x)", "202", "true"),
        ("closes_parameter_list", "\u{e000}x\u{e001}201\u{e002}(x)", "203", "true"),
        ("closes_parameter_list", "f(\u{e000}x\u{e001}3997\u{e002})", "3999", "true"),
        ("closes_parameter_list", "f(\u{e000}x\u{e001}3998\u{e002})", "4000", "true"),
        ("closes_parameter_list", "a)", "1", "false"),
        ("follows_declared_name", "Foo* name", "8", "true"),
        ("follows_declared_name", "name", "3", "false"),
        ("follows_declared_name", " name", "4", "false"),
        ("follows_declared_name", ">name", "4", "true"),
        ("follows_declared_name", "->name", "5", "false"),
        ("follows_declared_name", "int name", "7", "true"),
        ("follows_declared_name", "Foo* const name", "14", "true"),
        ("follows_declared_name", "const name", "9", "false"),
        ("follows_declared_name", "return name", "10", "false"),
        ("follows_declared_name", "Foo NAME", "7", "false"),
        ("follows_declared_name", "Foo 9name", "8", "false"),
        ("follows_declared_name", "Foo int", "6", "false"),
        ("follows_declared_name", "9Foo name", "8", "false"),
        ("follows_declared_name", "( name", "5", "false"),
        ("skip_cpp_space", " \u{a0}\u{feff}\u{2028}x", "0", "4"),
        ("skip_cpp_space", "\u{85}x", "0", "0"),
        ("skip_cpp_space", "ab", "2", "2"),
    ];

    /// A text of the tables: a run of one unit written
    /// `\u{e000}<unit>\u{e001}<count>\u{e002}` expanded.
    fn expand(s: &str) -> String {
        let mut out = String::new();
        let mut it = s.chars().peekable();
        while let Some(c) = it.next() {
            if c != '\u{e000}' {
                out.push(c);
                continue;
            }
            let unit = it.next().unwrap();
            assert_eq!(it.next(), Some('\u{e001}'));
            let mut n = String::new();
            for d in it.by_ref() {
                if d == '\u{e002}' {
                    break;
                }
                n.push(d);
            }
            out.extend(std::iter::repeat_n(unit, n.parse().unwrap()));
        }
        out
    }

    fn json(s: &str) -> String {
        let mut out = String::new();
        crate::doc::values::push_json_str(&mut out, s);
        out
    }

    /// Each function on texts built for its quantifiers' edges, anchors and
    /// classes, the empty text and the end of the text, and the hook by
    /// path; every expectation the reference's function run in Node.
    #[test]
    fn each_function_writes_what_the_reference_writes() {
        for (name, text, arg, want) in CASES {
            let (text, want) = (expand(text), expand(want));
            assert_eq!(debug_step(name, &text, arg), Ok(json(&want)), "{name} {text:?} {arg:?}");
        }
    }

    /// The scanners beside the patterns, at their places, each read before
    /// the text's start included.
    #[test]
    fn the_helpers_answer_what_the_reference_answers() {
        for (name, text, arg, want) in HELPERS {
            let text = expand(text);
            assert_eq!(debug_step(name, &text, arg).as_deref(), Ok(*want), "{name} {text:?} {arg}");
        }
    }

    /// A small generator of C++-shaped texts (deterministic), all ASCII.
    fn ascii_texts() -> Vec<String> {
        const TOKENS: &[&str] = &[
            "FOO", "FOO_BAR", "A_B", "X_API", "PROTOBUF_NONNULL", "GUARDED_BY(mu)", "LOCKS_EXCLUDED(a(b))", "ALIGN_AS(64U)", "(", ")",
            "{", "}", ";", ",", "*", "&", "&&", "::", "<", ">", "->", "=", ":", "\n", "\r\n", "\r", " ", "\t", "#", "#if 0", "#ifdef X",
            "#else", "#endif", "#define interface struct", "class", "struct", "interface", "virtual", "final", "const", "noexcept",
            "override", "name", "Foo", "x", "int", "void", "static", "operator==", "operator()", "~Foo", "R\"(", ")\"", "\"", "'", "//",
            "/*", "*/", "FORCEINLINE", "UMETA(x)", "UPARAM(ref)", "Q_SIGNALS:", "JSON_PRIVATE_UNLESS_TESTED:", "[[nodiscard]]", "[[",
            "]]", "__global__", "__launch_bounds__\n(1)", "<<<", ">>>", "\\", "template <typename T>", "1.5", "and", "[3]", "$",
        ];
        let mut seed = 0x9E37_79B9u32;
        let mut next = move || {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed
        };
        (0..3000)
            .map(|_| {
                let n = 2 + next() as usize % 60;
                (0..n).map(|_| TOKENS[next() as usize % TOKENS.len()]).collect::<String>()
            })
            .collect()
    }

    /// The hook on a text's bytes and on its units writes the same units;
    /// the cheap test passes every text the hook changes, and every
    /// dialect keeps the length.
    #[test]
    fn bytes_and_units_write_the_same_text() {
        for (k, t) in ascii_texts().into_iter().enumerate() {
            let path = ["a.cpp", "a.cu", "a.metal", "a.h"][k % 4];
            let d = dialect_of(path);
            let bytes = pre_parse_cpp_source(t.as_bytes().to_vec(), d, true);
            let units = pre_parse_cpp_source(t.encode_utf16().collect(), d, true);
            let as_units: Vec<u16> = bytes.iter().map(|&b| u16::from(b)).collect();
            assert_eq!(as_units, units, "{t:?}");
            let input: Vec<u16> = t.encode_utf16().collect();
            if units != input {
                assert!(may_change(path, &t), "{t:?}");
            }
            assert_eq!(units.len(), input.len(), "{t:?}");
        }
    }

    #[test]
    fn the_cheap_test() {
        for (p, t) in [("a.cpp", "int a;"), ("a.cpp", "x = y + z;"), ("a.cpp", ""), ("a.cpp", "\u{e9} = \u{1F600};"), ("a.cpp", "x [[a]] <<<"), ("a.cu", "x [[a]]"), ("a.metal", "k<<<a>>>")] {
            assert!(!may_change(p, t), "{t:?}");
            assert_eq!(pre_parse(p, t), Ok(None));
        }
        for (p, t) in [("a.cpp", "f("), ("a.cpp", "a)"), ("a.cpp", "#x"), ("a.cpp", "a_b"), ("a.cpp", "interface"), ("a.cpp", "class"), ("a.cpp", "struct"), ("a.cpp", "FORCEINLINE"), ("a.cpp", "WINAPIV"), ("a.cpp", "APIENTRY"), ("a.cpp", "STDMETHODCALLTYPE"), ("a.metal", "[["), ("A.CUH", "<<<")] {
            assert!(may_change(p, t), "{p} {t:?}");
        }
        assert_eq!(pre_parse("a.cpp", "FORCEINLINE int f();").unwrap().as_deref(), Some("            int f();"));
        assert_eq!(pre_parse("a.cu", "k<<<a, b>>>(x);").unwrap().as_deref(), Some("k          (x);"));
        assert_eq!(pre_parse("a.metal", "float4 p [[position]];").unwrap().as_deref(), Some("float4 p             ;"));
    }

    #[test]
    fn the_dialect_by_path() {
        for (p, d) in [("a.metal", Dialect::Metal), ("A.METAL", Dialect::Metal), ("a.Metal", Dialect::Metal), ("a.cu", Dialect::Cuda), ("a.CUH", Dialect::Cuda), ("a.cuh", Dialect::Cuda), ("a.metalx", Dialect::None), ("a.cux", Dialect::None), ("", Dialect::None), ("metal", Dialect::None), (".cu", Dialect::Cuda), ("\u{130}.cu", Dialect::Cuda), ("a.c\u{130}", Dialect::None)] {
            assert_eq!(dialect_of(p), d, "{p}");
        }
    }

    #[test]
    fn multiline_annotations_keep_directives_and_raw_strings_aligned() {
        let cu = "__launch_bounds__\n(256) k();\n#define AB 1\nint y;\n#define LONGER 2\nint z;\n";
        let metal = "struct V { float4 p [[\nposition]];\n#define AB 1\nint y;\n#define LONGER 2\n};\n";
        let pairs = "__launch_bounds__\n(1) void k();\n#define X R\"()\"\nR\"(bbbb\u{1F600}\u{1F600})\" +\nint z;\n";
        for eol in ["\n", "\r\n"] {
            let cu = cu.replace('\n', eol);
            let metal = metal.replace('\n', eol);
            let pairs = pairs.replace('\n', eol);
            let raw = format!("{metal}auto r = R\"(x)\";{eol}");
            let blanked = metal.replace("[[", "  ").replace("position]]", "          ");
            assert_eq!(pre_parse("a.cu", &cu), Ok(Some(cu.replace("__launch_bounds__", "                 ").replace("(256)", "     "))));
            assert_eq!(pre_parse("a.metal", &metal), Ok(Some(blanked.clone())));
            assert_eq!(pre_parse("a.metal", &raw), Ok(Some(format!("{blanked}auto r = R\"(x)\";{eol}"))));
            assert_eq!(pre_parse("a.cu", &pairs), Ok(Some(pairs.replace("__launch_bounds__", "                 ").replace("(1)", "   "))));
            assert_eq!(pre_parse("a.cpp", &pairs), Ok(None));
        }
    }

    /// A span pass takes the memo's mask when it holds one: a mask that
    /// hides a macro (as a carried mask can) keeps it, a fresh one blanks it.
    #[test]
    fn a_span_pass_reads_the_mask_it_is_given() {
        let t = "Foo* A_B c;";
        let hidden = "Foo*     c;";
        assert_eq!(debug_step("blank_cpp_pointer_annotation_macros", t, ""), Ok(json("Foo*     c;")));
        assert_eq!(debug_step("blank_cpp_pointer_annotation_macros", t, hidden), Ok(json(t)));
        assert_eq!(debug_step("blank_cpp_pointer_annotation_macros_memo", t, ""), Ok(json(hidden)));
        assert_eq!(debug_step("blank_cpp_pointer_annotation_macros_memo", t, hidden), Ok(json(hidden)));
        assert_eq!(debug_step("blank_cpp_export_macros_memo", "int x;", ""), Ok("null".to_string()));
        assert!(debug_step("blank_cpp_pointer_annotation_macros", t, "short").is_err());
    }

    /// Composed with fresh masks or carried ones, the same text (the
    /// composition never lets them differ: see the module's notes).
    #[test]
    fn carried_and_fresh_masks_compose_alike() {
        for (k, t) in ascii_texts().into_iter().enumerate().take(1500) {
            let d = [Dialect::None, Dialect::Cuda, Dialect::Metal][k % 3];
            let a = pre_parse_cpp_source(t.as_bytes().to_vec(), d, true);
            let b = pre_parse_cpp_source(t.as_bytes().to_vec(), d, false);
            assert_eq!(a, b, "{t:?}");
        }
    }
}
