//! C's `preParse` (languages/c-cpp.ts, `preParseCSource`) and the passes
//! only C runs. What C shares with C++ and Objective-C is in [`super::ccpp`],
//! with the text model ([`Unit`]: a text that is all ASCII is rewritten as
//! its bytes, any other as its UTF-16 units; the two write the same units).
//!
//! The composition is the reference's, each pass given the last one's
//! output: the raw strings masked; `rewriteFoundationEnumMacros`; then
//! `blankCCplusplusGuardBodies`, `blankCKernelAnnotations`,
//! `blankCDesignatedMacroArgs`, `blankCSandwichedAnnotations`,
//! `blankCAutoInference`, `blankCParameterizedAnnotationMacros`,
//! `blankCTypeKeywordArgs`, `blankCVaArgQualifiedTypeArgs`,
//! `blankCFileScopePrefixedDeclMacros`,
//! `rewriteCPrefixedDeclMacroInitializers`,
//! `blankCppAnnotationMacroCalls(…, { keepCReturnTypes: true })`,
//! `blankCTrailingParamAttrMacros`, `blankCStatementMacroCalls`,
//! `blankLoneMacroLines`, `blankCLeadingAttrMacros`; CUDA when
//! `looksLikeCudaSource` of that text; `restoreDirectiveLines` against the
//! text `rewriteFoundationEnumMacros` wrote; `blankCNamedVariadicDefineDots`,
//! `blankCUnbalancedConditionalBranches`; the raw strings restored.
//!
//! The hook is NOT length-preserving, by two faults of the reference kept as
//! they are: `blankCTypeKeywordArgs` splits its buffer by code points
//! (`[...source]`) and writes at code-unit offsets, so with a character
//! outside the BMP before a match its blanks land to the right, one that
//! lands on such a character makes the text shorter, one past the end makes
//! it longer; and `blankCVaArgQualifiedTypeArgs` writes `va_arg (` back as
//! `va_arg(`. When the length changed and the file holds a raw string, the
//! raw strings' restore gives back the text as written. Nothing here assumes
//! a length; the caller computes budgets from the text this writes.

use super::ccpp::*;
use crate::jstext::{is_line_terminator, is_space, is_word};

/// The cheap test: whether the hook may change `text`, on its bytes. Every
/// pass needs, in the text it is given, one of: `(` (the enum macros, the
/// designated arguments, the parameterized annotations, the type keyword and
/// `va_arg` arguments, the prefixed declaration macros, the annotation and
/// statement macro calls, the leading attribute macros, `__launch_bounds__`),
/// `)` or `,` (a trailing parameter macro), `#` (the guard bodies, the
/// variadic `#define`s, the conditional groups), `_` (the kernel
/// annotations, a lone macro line, which needs one, the CUDA specifiers and
/// `looksLikeCudaSource`), `auto`, or a word starting `no` (the sandwiched
/// annotations); a `<<<` launch is blanked only after `looksLikeCudaSource`,
/// which needs `_`. A pass only ever writes spaces, NUL, `enum`, a `;`, a
/// name it read, or removes spaces: it creates none of these. So a text
/// holding none of them is given back as it is: wider than "the hook
/// changes the text", never narrower.
pub fn may_change(text: &str) -> bool {
    let b = text.as_bytes();
    super::find_first(b, |c| matches!(c, b'(' | b')' | b',' | b'#' | b'_')).is_some()
        || find_ascii(b, 0, b"auto").is_some()
        || find_ascii(b, 0, b"no").is_some()
}

/// The hook on a whole file's text: `Ok(None)` for the text as it is, the
/// text it writes, or the `defer:` of [`super::ILL_FORMED`] for units a Rust
/// string cannot hold (the reference's `blankCTypeKeywordArgs` can leave
/// half of a surrogate pair: its blank lands on one NUL of a masked pair,
/// and the restore gives back the other).
pub fn pre_parse(text: &str) -> Result<Option<String>, String> {
    if !may_change(text) {
        return Ok(None);
    }
    if text.is_ascii() {
        let out = pre_parse_c_source(text.as_bytes().to_vec(), true);
        if out == text.as_bytes() {
            return Ok(None);
        }
        // ASCII in, ASCII out: every write is ASCII.
        return String::from_utf8(out).map(Some).map_err(|_| super::ILL_FORMED.to_string());
    }
    let units: Vec<u16> = text.encode_utf16().collect();
    let out = pre_parse_c_source(units.clone(), true);
    if out == units {
        return Ok(None);
    }
    super::units_to_string(&out).map(Some)
}

/// `preParseCSource(source)` on `v`: the units it writes. `reuse_masks`:
/// keep `maskCppCode`'s mask while the text is unchanged (the reference's
/// memo; false masks afresh at each call, for the test that the two agree).
pub fn pre_parse_c_source<T: Unit>(mut v: Vec<T>, reuse_masks: bool) -> Vec<T> {
    let spans = raw_string_spans(&v);
    let raw = if spans.is_empty() {
        None
    } else {
        let source = v.clone();
        mask_raw_strings_in_place(&mut v);
        Some((source, v.clone()))
    };
    let mut cm = CodeMask::<T>::new(reuse_masks);
    rewrite_foundation_enum_macros(&mut v, &mut cm);
    // `source` of the reference from here on: restoreDirectiveLines' original.
    let s0 = v.contains(&T::of(b'#')).then(|| v.clone());
    // A pass that wrote leaves the mask of the text it was given behind.
    let step = |cm: &mut CodeMask<T>, wrote: bool| {
        if wrote {
            cm.forget();
        }
    };
    let w = blank_c_cplusplus_guard_bodies(&mut v);
    step(&mut cm, w);
    let w = blank_c_kernel_annotations(&mut v);
    step(&mut cm, w);
    let w = blank_c_designated_macro_args(&mut v);
    step(&mut cm, w);
    let w = blank_c_sandwiched_annotations(&mut v);
    step(&mut cm, w);
    let w = blank_c_auto_inference(&mut v);
    step(&mut cm, w);
    let w = blank_c_parameterized_annotation_macros(&mut v);
    step(&mut cm, w);
    let w = blank_c_type_keyword_args(&mut v);
    step(&mut cm, w);
    let w = blank_c_va_arg_qualified_type_args(&mut v);
    step(&mut cm, w);
    let w = blank_c_file_scope_prefixed_decl_macros(&mut v);
    step(&mut cm, w);
    let w = rewrite_c_prefixed_decl_macro_initializers(&mut v);
    step(&mut cm, w);
    let w = blank_cpp_annotation_macro_calls(&mut v, true);
    step(&mut cm, w);
    let w = blank_c_trailing_param_attr_macros(&mut v);
    step(&mut cm, w);
    let w = blank_c_statement_macro_calls(&mut v, &mut cm);
    step(&mut cm, w);
    let w = blank_lone_macro_lines(&mut v, C_LONE_MACROS);
    step(&mut cm, w);
    let w = blank_c_leading_attr_macros(&mut v);
    step(&mut cm, w);
    if looks_like_cuda_source(&v) {
        blank_cuda_constructs(&mut v);
    }
    if let Some(s0) = &s0 {
        if let Some(r) = restore_directive_lines(s0, &v) {
            v = r;
        }
    }
    blank_c_named_variadic_define_dots(&mut v);
    blank_c_unbalanced_conditional_branches(&mut v);
    match raw {
        Some((source, masked)) => restore_raw_strings(&source, &masked, &spans, v),
        None => v,
    }
}

/// Every unit of `[a, b)` but `\n` becomes a space (a `\r` too).
#[inline]
fn blank_keep_lf<T: Unit>(v: &mut [T], a: usize, b: usize) {
    for c in &mut v[a..b] {
        if c.u() != 0x0A {
            *c = T::of(b' ');
        }
    }
}

/// The word run starting at `s` when `s` starts one (a word unit with no
/// word unit before it): its end.
#[inline]
fn word_start<T: Unit>(v: &[T], s: usize) -> Option<usize> {
    (word_at(v, s) && !word_before(v, s)).then(|| skip_word(v, s))
}

/// Each run of word units, in order: `(start, end)`. A pattern that starts
/// with `\b` and a word unit can start only where such a run does.
fn words<T: Unit>(v: &[T]) -> impl Iterator<Item = (usize, usize)> + '_ {
    let mut i = 0;
    std::iter::from_fn(move || {
        let s = find(v, i, is_word)?;
        let e = skip_word(v, s);
        i = e;
        Some((s, e))
    })
}

// --- blankCCplusplusGuardBodies ------------------------------------------------

/// C_CPLUSPLUS_GUARD_OPEN_RE on a line without its `\r`:
/// `^[ \t]*#[ \t]*(?:ifdef[ \t]+__cplusplus\b|if[ \t]+defined[ \t]*\(?[ \t]*__cplusplus[ \t]*\)?)`.
/// The first alternative needs `\b` after `__cplusplus`; the second nothing
/// after it (its tail is optional). `ifdef` fails the second (`if` then a
/// space). The optional `(` is taken when written: without it a `(` stands
/// where `__cplusplus` must.
fn guard_opens<T: Unit>(v: &[T], a: usize, b: usize) -> bool {
    let l = &v[..b];
    let s = skip_blank(l, a);
    if !is(l, s, b'#') {
        return false;
    }
    let k = skip_blank(l, s + 1);
    if has(l, k, b"ifdef") {
        let w = skip_blank(l, k + 5);
        if w > k + 5 && has(l, w, b"__cplusplus") && !word_at(l, w + 11) {
            return true;
        }
    }
    if has(l, k, b"if") {
        let w = skip_blank(l, k + 2);
        if w > k + 2 && has(l, w, b"defined") {
            let mut p = skip_blank(l, w + 7);
            if is(l, p, b'(') {
                p += 1;
            }
            p = skip_blank(l, p);
            return has(l, p, b"__cplusplus");
        }
    }
    false
}

/// `^[ \t]*#[ \t]*<word>\b` on a line: the directive's word is `word`.
fn directive_is<T: Unit>(v: &[T], a: usize, b: usize, word: &[u8]) -> bool {
    let l = &v[..b];
    let s = skip_blank(l, a);
    if !is(l, s, b'#') {
        return false;
    }
    let k = skip_blank(l, s + 1);
    has(l, k, word) && !word_at(l, k + word.len())
}

/// `blankCCplusplusGuardBodies(source)` on the buffer: whether it wrote.
/// Line by line, as the reference edits its array: an opening line, then a
/// closing `#endif` within 41 lines and no other directive before it, blanks
/// the lines between (`\r` kept), and the scan goes on after the `#endif`.
pub fn blank_c_cplusplus_guard_bodies<T: Unit>(v: &mut [T]) -> bool {
    if find_ascii(v, 0, b"__cplusplus").is_none() {
        return false;
    }
    let lines = line_ranges(v);
    let mut changed = false;
    let mut i = 0;
    while i < lines.len() {
        let (a, b) = lines[i];
        if !guard_opens(v, a, strip_cr(v, a, b)) {
            i += 1;
            continue;
        }
        let mut end = None;
        let mut j = i + 1;
        while j < lines.len() && j - i - 1 <= 40 {
            let (x, y) = lines[j];
            let y = strip_cr(v, x, y);
            if directive_is(v, x, y, b"endif") {
                end = Some(j);
                break;
            }
            if directive_line(v, x, y) {
                break;
            }
            j += 1;
        }
        let Some(end) = end else {
            i += 1;
            continue;
        };
        for &(x, y) in &lines[i + 1..end] {
            blank_keep_cr(v, x, y);
        }
        changed = true;
        i = end + 1;
    }
    changed
}

// --- blankCKernelAnnotations ---------------------------------------------------

const C_KERNEL_ANNOTATIONS: &[&[u8]] = &[
    b"__init",
    b"__exit",
    b"__initdata",
    b"__initconst",
    b"__exitdata",
    b"__devinit",
    b"__devexit",
    b"__cpuinit",
    b"__meminit",
    b"__meminitdata",
    b"__net_init",
    b"__net_exit",
    b"__net_initdata",
    b"__init_or_module",
    b"__user",
    b"__kernel",
    b"__iomem",
    b"__percpu",
    b"__rcu",
    b"__force",
    b"__nocast",
    b"__must_check",
    b"__maybe_unused",
    b"__always_unused",
    b"__used",
    b"__cold",
    b"__hot",
    b"__weak",
    b"__pure",
    b"__sched",
    b"__malloc",
    b"__visible",
    b"__deprecated",
    b"__ro_after_init",
    b"__read_mostly",
    b"__refdata",
    b"__latent_entropy",
    b"__randomize_layout",
    b"__no_randomize_layout",
    b"__bpf_kfunc",
    b"__function_aligned",
    b"__always_inline",
    b"__noreturn",
    b"__cacheline_aligned_in_smp",
    b"__cacheline_aligned",
    b"__cacheline_internodealigned_in_smp",
    b"____cacheline_aligned_in_smp",
    b"____cacheline_aligned",
    b"____cacheline_internodealigned_in_smp",
    b"__noclone",
    b"__lockfunc",
    b"__ref",
    b"__private",
    b"__bitwise",
    b"__nosavedata",
    b"__no_kcsan",
    b"__cpuidle",
    b"__ksym",
    b"__initdata_memblock",
    b"__initdata_or_meminfo",
];

/// The word run `[s, e)` is one of `names`.
#[inline]
fn word_in<T: Unit>(v: &[T], s: usize, e: usize, names: &[&[u8]]) -> bool {
    names.iter().any(|w| w.len() == e - s && has(v, s, w))
}

/// `blankCKernelAnnotations(source)` on the buffer: whether it wrote.
///
/// `\b(<names, longest first>)\b(?!\s*\()`, each match written as spaces.
/// Every name is word units and `\b` ends it, so a match is a whole run of
/// word units that is one of the names (a shorter name is followed by a
/// word unit); the sort only decides which of the names is tried first, and
/// one run equals at most one. The lookahead: past every space, no `(`.
/// Matches are whole runs, so in place equals a copy: the unit before a run
/// is no word unit and no write touches it.
///
/// Then, on that output, when it holds `container_of`:
/// `(\bcontainer_of\s*\([^;()]*?,\s*)(struct|union)(\s+)`, the keyword
/// written as spaces: the lazy run is tried at each comma in order (a comma
/// that fails is a unit of the run), and ends at `;`, `(`, `)` or the end;
/// the next match is looked for after the last one's spaces.
pub fn blank_c_kernel_annotations<T: Unit>(v: &mut [T]) -> bool {
    // `indexOf('__')` and the pattern's `test` are this loop's own scan: a
    // text with no `__` finds no candidate.
    let mut spans = Vec::new();
    let mut i = 0;
    while let Some(k) = find_ascii(v, i, b"__") {
        let s = if word_before(v, k) { None } else { Some(k) };
        let e = skip_word(v, k);
        i = e.max(k + 1);
        let Some(s) = s else { continue };
        if word_in(v, s, e, C_KERNEL_ANNOTATIONS) && !is(v, skip_space(v, e), b'(') {
            spans.push((s, e));
        }
    }
    if spans.is_empty() {
        // `test` failed: the reference returns before container_of.
        return false;
    }
    for &(s, e) in &spans {
        blank_all(v, s, e);
    }
    let mut i = 0;
    while let Some(k) = find_ascii(v, i, b"container_of") {
        i = k + 1;
        if word_before(v, k) {
            continue;
        }
        let o = skip_space(v, k + 12);
        if !is(v, o, b'(') {
            continue;
        }
        let mut x = o + 1;
        while x < v.len() && !matches!(v[x].u(), 0x3B | 0x28 | 0x29) {
            if v[x].u() == 0x2C {
                let kw = skip_space(v, x + 1);
                let len = if has(v, kw, b"struct") {
                    6
                } else if has(v, kw, b"union") {
                    5
                } else {
                    0
                };
                if len > 0 {
                    let e = skip_space(v, kw + len);
                    if e > kw + len {
                        blank_all(v, kw, kw + len);
                        i = e;
                        break;
                    }
                }
            }
            x += 1;
        }
    }
    true
}

// --- blankCDesignatedMacroArgs ---------------------------------------------------

/// `/(^|[,{(\s])(\.[A-Za-z_]\w*|\[[^\]]+\])\s*=[^=]/.test(args)` on
/// `[a, b)`: a designator at the start or after one of `,{(` or a space,
/// spaces, `=`, and a unit that is no `=`. Each run is greedy and followed
/// by a unit outside it (`\[[^\]]+\]` is the first `]` after the `[`, with
/// at least one unit between).
fn holds_designator<T: Unit>(v: &[T], a: usize, b: usize) -> bool {
    let s = &v[..b];
    let mut bracket_search_from = a;
    for d in a..b {
        if d > a && !matches!(s[d - 1].u(), 0x2C | 0x7B | 0x28) && !is_space(s[d - 1].u()) {
            continue;
        }
        let end = if is(s, d, b'.') && ident_start_at(s, d + 1) {
            skip_word(s, d + 2)
        } else if d >= bracket_search_from && is(s, d, b'[') {
            // Other '[' candidates before this ']' have the same suffix,
            // or have empty brackets. Keep checking '.' candidates.
            let r = run(s, d + 1, |c| c != 0x5D);
            bracket_search_from = r + 1;
            if r == d + 1 || r == b {
                continue;
            }
            r + 1
        } else {
            continue;
        };
        let q = skip_space(s, end);
        if is(s, q, b'=') && q + 1 < b && !is(s, q + 1, b'=') {
            return true;
        }
    }
    false
}

/// `blankCDesignatedMacroArgs(source)` on the buffer: whether it changed it.
/// Masks raw strings itself. Each match of
/// `/^[ \t]*([A-Z_][A-Z0-9_]*)\s*\(/gm` (greedy runs, at a line start)
/// whose parentheses close (counted with no regard to literals), whose
/// arguments hold a designator and that `\s*;` follows, has its arguments
/// written as spaces but its line feeds (a `\r` too); the next match is
/// looked for from its `)`, or from after its `(` when it is not blanked.
/// Found on the unmodified text, then written, as the reference writes into
/// a copy.
pub fn blank_c_designated_macro_args<T: Unit>(v: &mut Vec<T>) -> bool {
    if !v.contains(&T::of(b'=')) {
        return false;
    }
    with_raw_strings_masked(v, |v, _| {
        let mut ends = MacroCallEnds::<false>::new(v.len());
        let mut spans = Vec::new();
        let mut designator_miss_end = 0;
        let mut p = 0;
        loop {
            let mut next_from = p;
            let s = skip_blank(v, p);
            if matches!(at(v, s), 0x41..=0x5A | 0x5F) {
                let o = skip_space(v, skip_caps(v, s + 1));
                if is(v, o, b'(') {
                    next_from = o + 1;
                    if let Some(end) = ends.after(v, o) {
                        let close = end - 1;
                        // A nested call starts after '(' (an allowed designator
                        // boundary) and closes earlier, so the parent's miss covers it.
                        if close > designator_miss_end && is(v, skip_space(v, end), b';') {
                            if holds_designator(v, o + 1, close) {
                                spans.push((o + 1, close));
                                next_from = close;
                            } else {
                                designator_miss_end = close;
                            }
                        }
                    }
                }
            }
            match find(v, next_from, is_line_terminator) {
                Some(t) => p = t + 1,
                None => break,
            }
        }
        for &(a, b) in &spans {
            blank_keep_lf(v, a, b);
        }
        !spans.is_empty()
    })
}

// --- blankCSandwichedAnnotations --------------------------------------------------

const C_SANDWICHED_ANNOTATIONS: &[&[u8]] = & [b"noinline_for_stack", b"nokprobe_inline", b"noinline", b"notrace", b"noinstr"];

/// `blankCSandwichedAnnotations(source)` on the buffer: whether it wrote.
/// `\b(static|extern|inline)([ \t]+)(<names>)\b(?=[ \t]+[A-Za-z_])`, the name
/// written as spaces. The name ends at `\b`, so it is a whole run of word
/// units; it is found from each such run that is a name (with `[ \t]+` after
/// it and a letter or `_`), looking back over `[ \t]+` to a storage word
/// that ends there and has `\b` before it. No storage word is a name, so the
/// matches cannot overlap, and the set is the one the left-to-right scan
/// finds.
pub fn blank_c_sandwiched_annotations<T: Unit>(v: &mut [T]) -> bool {
    let mut spans = Vec::new();
    let mut i = 0;
    while let Some(k) = find_ascii(v, i, b"no") {
        i = k + 1;
        let Some(e) = word_start(v, k) else { continue };
        i = e;
        if !word_in(v, k, e, C_SANDWICHED_ANNOTATIONS) {
            continue;
        }
        let f = skip_blank(v, e);
        if f == e || !ident_start_at(v, f) {
            continue;
        }
        let mut w = k;
        while w > 0 && blank_at(v, w - 1) {
            w -= 1;
        }
        if w == k || w < 6 {
            continue;
        }
        let st = w - 6;
        if (has(v, st, b"static") || has(v, st, b"extern") || has(v, st, b"inline")) && !word_before(v, st) {
            spans.push((k, e));
        }
    }
    for &(a, b) in &spans {
        blank_all(v, a, b);
    }
    !spans.is_empty()
}

// --- blankCAutoInference -----------------------------------------------------------

/// `blankCAutoInference(source)` on the buffer: whether it wrote.
/// `\bauto(?=[ \t]+[A-Za-z_]\w*[ \t]*=)` written as four spaces: greedy runs
/// followed by units outside them. A match needs a space after `auto`, so
/// the next one starts after it, and the unit before it is unwritten.
pub fn blank_c_auto_inference<T: Unit>(v: &mut [T]) -> bool {
    let mut changed = false;
    let mut i = 0;
    while let Some(k) = find_ascii(v, i, b"auto") {
        i = k + 1;
        if word_before(v, k) {
            continue;
        }
        let s = skip_blank(v, k + 4);
        if s == k + 4 || !ident_start_at(v, s) {
            continue;
        }
        let e = skip_blank(v, skip_word(v, s + 1));
        if is(v, e, b'=') {
            blank_all(v, k, k + 4);
            changed = true;
            i = k + 4;
        }
    }
    changed
}

// --- blankCParameterizedAnnotationMacros -----------------------------------------

const C_PARAMETERIZED_ANNOTATIONS: &[&[u8]] = &[
    b"__free",
    b"__printf",
    b"__scanf",
    b"__counted_by",
    b"__counted_by_le",
    b"__counted_by_be",
    b"__guarded_by",
    b"__pt_guarded_by",
    b"__acquires",
    b"__releases",
    b"__must_hold",
    b"__cleanup",
    b"__aligned",
    b"__section",
    b"__bpf_md_ptr",
    b"__assume_aligned",
];

/// `blankCParameterizedAnnotationMacros(source)` on the buffer: whether it
/// changed it. Masks raw strings itself.
/// `\b(<names, longest first>)[ \t]*\((?:[^()]|\([^()]*\))*\)`: the name is
/// followed by a space, a tab or `(`, none a word unit, so it is a whole run
/// of word units; the arguments are read greedily ([`flat_parens_body`]) and
/// must stop at `)`. A match that is the first thing on its line (only
/// spaces and tabs since the last `\n`, read on the text as given) takes a
/// `[ \t]*;` after it too. Each match is written as spaces (`\r`, `\n` kept).
/// Found on the unmodified text and written afterwards: the line test reads
/// back over earlier matches on the line, as the reference reads its source.
pub fn blank_c_parameterized_annotation_macros<T: Unit>(v: &mut Vec<T>) -> bool {
    if find_ascii(v, 0, b"__").is_none() {
        return false;
    }
    with_raw_strings_masked(v, |v, _| {
        let mut spans = Vec::new();
        let mut i = 0;
        while let Some(k) = find_ascii(v, i, b"__") {
            let s = if word_before(v, k) { None } else { Some(k) };
            let e = skip_word(v, k);
            i = e.max(k + 1);
            let Some(start) = s else { continue };
            if !word_in(v, start, e, C_PARAMETERIZED_ANNOTATIONS) {
                continue;
            }
            let o = skip_blank(v, e);
            if !is(v, o, b'(') {
                continue;
            }
            let c = flat_parens_body(v, o + 1);
            if !is(v, c, b')') {
                continue;
            }
            let regex_end = c + 1;
            let mut end = regex_end;
            let line_start = if start == 0 { 0 } else { last_newline_at_or_before(v, start - 1).map_or(0, |n| n + 1) };
            if v[line_start..start].iter().all(|c| c.u() == 0x20 || c.u() == 0x09) {
                let t = skip_blank(v, end);
                if is(v, t, b';') {
                    end = t + 1;
                }
            }
            spans.push((start, end));
            i = regex_end;
        }
        for &(a, b) in &spans {
            blank_keep_crlf(v, a, b);
        }
        !spans.is_empty()
    })
}

// --- blankCTypeKeywordArgs ---------------------------------------------------------

const C_TYPE_ARG_HEAD_EXCLUSIONS: &[&[u8]] = &[
    b"sizeof",
    b"alignof",
    b"_Alignof",
    b"typeof",
    b"__typeof__",
    b"__typeof",
    b"offsetof",
    b"_Generic",
    b"va_arg",
    b"if",
    b"while",
    b"for",
    b"switch",
    b"case",
];

/// An opener C_TYPE_ARG_OPENER_RE matched: the keyword's length, the match's
/// end, and its stars' `[start, end)`.
type Opener = (usize, usize, Option<(usize, usize)>);

/// `[ \t\r\n]`.
#[inline]
fn ws4(c: u16) -> bool {
    matches!(c, 0x20 | 0x09 | 0x0D | 0x0A)
}

/// `/\b(?:struct|union|enum)[ \t\r\n]/.test(source)`.
fn type_keyword_hint<T: Unit>(v: &[T]) -> bool {
    for w in [&b"struct"[..], b"union", b"enum"] {
        let mut i = 0;
        while let Some(k) = find_ascii(v, i, w) {
            i = k + 1;
            if !word_before(v, k) && v.get(k + w.len()).is_some_and(|c| ws4(c.u())) {
                return true;
            }
        }
    }
    false
}

/// C_TYPE_ARG_OPENER_RE on `source.slice(k, k + 160)`:
/// `^(struct|union|enum)([ \t\r\n]+)([A-Za-z_]\w*)([ \t\r\n]*\*+)?(?=[ \t\r\n]*[,)])`.
/// The keyword's length, the match's end, and the stars' `[start, end)`.
/// Every read stops at the slice's end. The runs are greedy and followed by
/// units outside them; the optional group is tried first and, when it
/// matches, its stars must be followed by `[ \t\r\n]*[,)]` (fewer stars or
/// spaces leave a `*` or a space where the lookahead needs `,` or `)`, and
/// without the group a `*` follows the name); when no `*` follows the name's
/// spaces the group fails and the lookahead is read after the name.
fn type_arg_opener<T: Unit>(v: &[T], k: usize) -> Option<Opener> {
    let l = &v[..(k + 160).min(v.len())];
    let kw = if has(l, k, b"struct") {
        6
    } else if has(l, k, b"union") {
        5
    } else if has(l, k, b"enum") {
        4
    } else {
        return None;
    };
    let w = run(l, k + kw, ws4);
    if w == k + kw || !ident_start_at(l, w) {
        return None;
    }
    let e = skip_word(l, w + 1);
    let s = run(l, e, ws4);
    if is(l, s, b'*') {
        let t = run(l, s, |c| c == 0x2A);
        let f = run(l, t, ws4);
        return (is(l, f, b',') || is(l, f, b')')).then_some((kw, t, Some((s, t))));
    }
    (is(l, s, b',') || is(l, s, b')')).then_some((kw, e, None))
}

/// `blankCTypeKeywordArgs(source)` on the buffer: whether it changed it.
/// Masks raw strings itself. For each call head `\b([A-Za-z_]\w*)[ \t]*\(`
/// (a whole run of word units that starts with a letter or `_`: no `\b`
/// inside a run), not an excluded word, not after a type (a word or `*`
/// before it, spaces and tabs between, unless the word is `return`), its
/// arguments are read for 600 units (literals stepped over, parentheses
/// counted, stopping at `;`, `{`, `}` or its `)`), and a `struct`, `union`
/// or `enum` that opens an argument at depth 1 and is a whole `struct T` or
/// `struct T *` argument is blanked, with its stars. A head inside another's
/// arguments is a head too: the next is looked for after its `(`.
///
/// The writes go into `[...source]`, an array of CODE POINTS, at offsets
/// counted in code units (the reference's fault, kept): with a character
/// outside the BMP before it a write lands that many places to the right, a
/// write on such a character replaces its two units with one space, and a
/// write past the array's end leaves holes, which `join` reads as nothing.
pub fn blank_c_type_keyword_args<T: Unit>(v: &mut Vec<T>) -> bool {
    if !type_keyword_hint(v) {
        return false;
    }
    with_raw_strings_masked(v, |v, _| {
        let writes = type_keyword_writes(v);
        if writes.is_empty() {
            return false;
        }
        write_at_code_points(v, &writes);
        true
    })
}

fn type_keyword_writes<T: Unit>(v: &[T]) -> Vec<usize> {
    let n = v.len();
    let mut writes = Vec::new();
    for (s, e) in words(v) {
        if !ident_start_at(v, s) {
            continue;
        }
        let o = skip_blank(v, e);
        if !is(v, o, b'(') {
            continue;
        }
        if word_in(v, s, e, C_TYPE_ARG_HEAD_EXCLUSIONS) {
            continue;
        }
        // A word or `*` before the head (past spaces and tabs) is a type,
        // unless that word is `return`.
        let mut j = s;
        while j > 0 && blank_at(v, j - 1) {
            j -= 1;
        }
        if j > 0 && (word_at(v, j - 1) || is(v, j - 1, b'*')) {
            let mut w = j;
            while w > 0 && word_at(v, w - 1) {
                w -= 1;
            }
            if !(j - w == 6 && has(v, w, b"return")) {
                continue;
            }
        }
        let open = o;
        let mut depth = 1i64;
        let mut at_arg_start = true;
        let mut k = open + 1;
        while k < n && k - open <= 600 {
            let ch = v[k].u();
            if ch == 0x22 || ch == 0x27 {
                k += 1;
                while k < n && v[k].u() != ch {
                    if v[k].u() == 0x5C {
                        k += 1;
                    }
                    k += 1;
                }
                at_arg_start = false;
                k += 1;
                continue;
            }
            if ws4(ch) {
                k += 1;
                continue;
            }
            if ch == 0x28 {
                depth += 1;
                at_arg_start = false;
                k += 1;
                continue;
            }
            if ch == 0x29 {
                depth -= 1;
                if depth == 0 {
                    break;
                }
                at_arg_start = false;
                k += 1;
                continue;
            }
            if matches!(ch, 0x3B | 0x7B | 0x7D) {
                break;
            }
            if ch == 0x2C {
                if depth == 1 {
                    at_arg_start = true;
                }
                k += 1;
                continue;
            }
            if depth == 1 && at_arg_start {
                if let Some((kw, end, stars)) = type_arg_opener(v, k) {
                    writes.extend(k..k + kw);
                    if let Some((a, b)) = stars {
                        writes.extend(a..b);
                    }
                    k = end - 1;
                }
            }
            at_arg_start = false;
            k += 1;
        }
    }
    writes
}

/// `chars = [...source]; chars[b] = ' ' for each b; chars.join('')`, on the
/// buffer. On a text with no surrogate unit, code points are units.
fn write_at_code_points<T: Unit>(v: &mut Vec<T>, writes: &[usize]) {
    let wide = v.iter().any(|c| (0xD800..0xE000).contains(&c.u()));
    if !wide {
        for &b in writes {
            v[b] = T::of(b' ');
        }
        return;
    }
    // Each element: the units of one code point (a pair, or one unit, a lone
    // surrogate included), a space, or a hole.
    enum Slot {
        Units(usize, usize),
        Space,
        Hole,
    }
    let mut slots: Vec<Slot> = Vec::with_capacity(v.len());
    let mut i = 0;
    while i < v.len() {
        let c = v[i].u();
        let len = if (0xD800..0xDC00).contains(&c) && v.get(i + 1).is_some_and(|d| (0xDC00..0xE000).contains(&d.u())) { 2 } else { 1 };
        slots.push(Slot::Units(i, i + len));
        i += len;
    }
    for &b in writes {
        if b < slots.len() {
            slots[b] = Slot::Space;
        } else {
            while slots.len() < b {
                slots.push(Slot::Hole);
            }
            slots.push(Slot::Space);
        }
    }
    let mut out: Vec<T> = Vec::with_capacity(v.len() + 8);
    for s in &slots {
        match *s {
            Slot::Units(a, b) => out.extend_from_slice(&v[a..b]),
            Slot::Space => out.push(T::of(b' ')),
            Slot::Hole => {}
        }
    }
    *v = out;
}

// --- blankCVaArgQualifiedTypeArgs ---------------------------------------------------

/// `blankCVaArgQualifiedTypeArgs(source)` on the buffer: whether it wrote.
/// `\bva_arg[ \t]*\(([^(),]+)(,[^()]*)\)`: the first argument is the run to
/// the first `(`, `)` or `,`, which must be a `,` with at least one unit
/// before it; the rest is the run to the first `(` or `)`, which must be a
/// `)`. A match whose rest is one token (`/^,[ \t]*[A-Za-z_]\w*[ \t]*$/`) is
/// written back as it is; any other as `va_arg(`, its first argument, its
/// rest with every unit but `\r` and `\n` a space, and `)`: the spaces and
/// tabs before its `(` are dropped (the reference's fault, kept: the text
/// gets shorter). The next match is looked for after the last one's end.
pub fn blank_c_va_arg_qualified_type_args<T: Unit>(v: &mut Vec<T>) -> bool {
    // `indexOf('va_arg')` is this loop's own first search.
    // (start of `va_arg`, its `(`, the comma, the `)`) of each match rewritten.
    let mut found: Vec<(usize, usize, usize, usize)> = Vec::new();
    let mut i = 0;
    while let Some(k) = find_ascii(v, i, b"va_arg") {
        i = k + 1;
        if word_before(v, k) {
            continue;
        }
        let o = skip_blank(v, k + 6);
        if !is(v, o, b'(') {
            continue;
        }
        let c = run(v, o + 1, |c| !matches!(c, 0x28 | 0x29 | 0x2C));
        if c == o + 1 || !is(v, c, b',') {
            continue;
        }
        let close = run(v, c + 1, |c| c != 0x28 && c != 0x29);
        if !is(v, close, b')') {
            continue;
        }
        i = close + 1;
        // `/^,[ \t]*[A-Za-z_]\w*[ \t]*$/` on the rest `[c, close)`.
        let t = skip_blank(v, c + 1);
        let single = ident_start_at(v, t) && skip_blank(v, skip_word(v, t + 1)) == close;
        if !single {
            found.push((k, o, c, close));
        }
    }
    if found.is_empty() {
        return false;
    }
    if found.iter().all(|&(k, o, _, _)| o == k + 6) {
        for &(_, _, c, close) in &found {
            blank_keep_crlf(v, c, close);
        }
        return true;
    }
    let mut out: Vec<T> = Vec::with_capacity(v.len());
    let mut last = 0;
    for &(k, o, c, close) in &found {
        out.extend_from_slice(&v[last..k + 6]);
        out.extend_from_slice(&v[o..c]);
        let from = out.len();
        out.extend_from_slice(&v[c..close]);
        let to = out.len();
        blank_keep_crlf(&mut out, from, to);
        last = close;
    }
    out.extend_from_slice(&v[last..]);
    *v = out;
    true
}

// --- blankCFileScopePrefixedDeclMacros ---------------------------------------------

/// `/^[ \t]*(?:static|extern)[ \t]+[A-Z]/m.test(source)`: at each line start
/// under `m`.
fn prefixed_decl_hint<T: Unit>(v: &[T], words: &[&[u8]]) -> bool {
    let mut p = 0;
    loop {
        let s = skip_blank(v, p);
        for w in words {
            if has(v, s, w) {
                let t = skip_blank(v, s + w.len());
                if t > s + w.len() && upper_at(v, t) {
                    return true;
                }
            }
        }
        match find(v, p, is_line_terminator) {
            Some(t) => p = t + 1,
            None => return false,
        }
    }
}

/// The paren scan of the line `[a, b)` from its `(` at `open`, literals
/// stepped over (a `\` takes the next unit, possibly past the line's end):
/// the `)` that closes it.
fn line_paren_close<T: Unit>(v: &[T], open: usize, b: usize) -> Option<usize> {
    let mut depth = 0i64;
    let mut k = open;
    while k < b {
        let ch = v[k].u();
        if ch == 0x22 || ch == 0x27 {
            k += 1;
            while k < b && v[k].u() != ch {
                if v[k].u() == 0x5C {
                    k += 1;
                }
                k += 1;
            }
            k += 1;
            continue;
        }
        if ch == 0x28 {
            depth += 1;
        } else if ch == 0x29 {
            depth -= 1;
            if depth == 0 {
                return Some(k);
            }
        }
        k += 1;
    }
    None
}

/// `blankCFileScopePrefixedDeclMacros(source)` on the buffer: whether it
/// changed it. Masks raw strings itself. A line
/// `^[ \t]*(?:static|extern)[ \t]+[A-Z][A-Z0-9_]{2,}[ \t]*\(` (greedy runs)
/// whose parentheses close on the line and are followed by nothing but `;`
/// (one `\r` at the end dropped, trimmed) is written as spaces (`\r` kept).
pub fn blank_c_file_scope_prefixed_decl_macros<T: Unit>(v: &mut Vec<T>) -> bool {
    if !prefixed_decl_hint(v, &[b"static", b"extern"]) {
        return false;
    }
    with_raw_strings_masked(v, |v, _| {
        let mut changed = false;
        for (a, b) in line_ranges(v) {
            let Some(open) = prefixed_macro_open(v, a, b, &[b"static", b"extern"]) else { continue };
            let Some(close) = line_paren_close(v, open, b) else { continue };
            let (x, y) = trim_range(v, close + 1, strip_cr(v, close + 1, b));
            if !(y == x + 1 && is(v, x, b';')) {
                continue;
            }
            blank_keep_crlf(v, a, b);
            changed = true;
        }
        changed
    })
}

/// `^[ \t]*(?:<words>)[ \t]+[A-Z][A-Z0-9_]{2,}[ \t]*\(` on the line `[a, b)`:
/// where its `(` is.
fn prefixed_macro_open<T: Unit>(v: &[T], a: usize, b: usize, words: &[&[u8]]) -> Option<usize> {
    let l = &v[..b];
    let s = skip_blank(l, a);
    let w = words.iter().find(|w| has(l, s, w))?;
    let t = skip_blank(l, s + w.len());
    if t == s + w.len() || !upper_at(l, t) {
        return None;
    }
    let e = skip_caps(l, t + 1);
    if e - t < 3 {
        return None;
    }
    let o = skip_blank(l, e);
    is(l, o, b'(').then_some(o)
}

// --- rewriteCPrefixedDeclMacroInitializers -------------------------------------------

/// `rewriteCPrefixedDeclMacroInitializers(source)` on the buffer: whether it
/// wrote. C_PREFIXED_DECL_MACRO_INIT_RE on each line (no `m`: `$` is the
/// line's end):
/// `^([ \t]*)static[ \t]+[A-Z][A-Z0-9_]{2,}[ \t]*\(([^();'"]*?),[ \t]*([A-Za-z_]\w*)[ \t]*\)([ \t]*=[ \t]*\{?[ \t]*\r?)$`.
/// The lazy first argument is tried at each comma in order (a comma that
/// fails is a unit of it) and cannot run past `(`, `)`, `;`, `'` or `"`;
/// after the comma every run is greedy and followed by a unit outside it,
/// and the `{` is taken when written (without it `{` stands where the end
/// must). The line is written as the indent, `static `, the first argument
/// trimmed with each run of spaces and tabs one space, spaces, the name in
/// its place, spaces, and the tail as it was: the same length.
pub fn rewrite_c_prefixed_decl_macro_initializers<T: Unit>(v: &mut [T]) -> bool {
    if !prefixed_decl_hint(v, &[b"static"]) {
        return false;
    }
    let mut changed = false;
    for (a, b) in line_ranges(v) {
        let Some(open) = prefixed_macro_open(v, a, b, &[b"static"]) else { continue };
        let l = &v[..b];
        let mut found = None;
        let mut x = open + 1;
        while x < b {
            let c = l[x].u();
            if c == 0x2C {
                let t = skip_blank(l, x + 1);
                if ident_start_at(l, t) {
                    let ie = skip_word(l, t + 1);
                    let u = skip_blank(l, ie);
                    if is(l, u, b')') {
                        let g = skip_blank(l, u + 1);
                        if is(l, g, b'=') {
                            let mut h = skip_blank(l, g + 1);
                            if is(l, h, b'{') {
                                h += 1;
                            }
                            h = skip_blank(l, h);
                            if is(l, h, b'\r') {
                                h += 1;
                            }
                            if h == b {
                                found = Some((x, t, ie, u + 1));
                                break;
                            }
                        }
                    }
                }
            }
            if matches!(c, 0x28 | 0x29 | 0x3B | 0x27 | 0x22) {
                break;
            }
            x += 1;
        }
        let Some((comma, name_start, name_end, tail_start)) = found else { continue };
        // arg1 = m[2].trim().replace(/[ \t]+/g, ' ')
        let (ta, tb) = trim_range(v, open + 1, comma);
        let mut arg1: Vec<T> = Vec::with_capacity(tb - ta);
        let mut k = ta;
        while k < tb {
            if blank_at(v, k) {
                k = skip_blank(&v[..tb], k);
                arg1.push(T::of(b' '));
            } else {
                arg1.push(v[k]);
                k += 1;
            }
        }
        // `/^[A-Za-z_][\w \t*]*$/`
        if !(ident_start_at(&arg1, 0) && arg1[1..].iter().all(|c| is_word(c.u()) || matches!(c.u(), 0x20 | 0x09 | 0x2A))) {
            continue;
        }
        let indent = skip_blank(v, a) - a;
        let prefix_len = indent + 7 + arg1.len();
        if prefix_len + 1 > name_start - a {
            continue;
        }
        let mut p = a + indent;
        for &ch in b"static " {
            v[p] = T::of(ch);
            p += 1;
        }
        for &ch in &arg1 {
            v[p] = ch;
            p += 1;
        }
        blank_all(v, p, name_start);
        blank_all(v, name_end, tail_start);
        changed = true;
    }
    changed
}

// --- blankCTrailingParamAttrMacros ------------------------------------------------

/// `blankCTrailingParamAttrMacros(source)` on the buffer: whether it wrote.
/// `\b([A-Za-z_]\w*)([ \t]+)([A-Z][A-Z0-9_]{2,})(?=[ \t]*[,)])`, the macro
/// written as spaces. The name is a whole run of word units (no `\b` inside
/// one) starting with a letter or `_`; every run is greedy and followed by a
/// unit outside it, so a shorter one never helps: the macro is a whole run
/// of `[A-Z0-9_]` of three or more, starting with a capital, followed by
/// `[ \t]*` and `,` or `)` (a lower-case letter after it fails the
/// lookahead). The next match is looked for after the macro, at the next
/// run of word units; a failed run moves to the next one.
pub fn blank_c_trailing_param_attr_macros<T: Unit>(v: &mut [T]) -> bool {
    let mut spans = Vec::new();
    let mut i = 0;
    while let Some(s) = find(v, i, is_word) {
        let e = skip_word(v, s);
        i = e;
        if !ident_start_at(v, s) {
            continue;
        }
        let m = skip_blank(v, e);
        if m == e || !upper_at(v, m) {
            continue;
        }
        let me = skip_caps(v, m + 1);
        if me - m < 3 {
            continue;
        }
        let f = skip_blank(v, me);
        if is(v, f, b',') || is(v, f, b')') {
            spans.push((m, me));
            i = me;
        }
    }
    for &(a, b) in &spans {
        blank_all(v, a, b);
    }
    !spans.is_empty()
}

// --- blankCStatementMacroCalls ------------------------------------------------------

const C_STMT_MACRO_KEYWORDS: &[&[u8]] = & [b"if", b"while", b"for", b"switch", b"return", b"do", b"else", b"sizeof"];

/// `cStatementFollows(ch)`: `;`, `{`, `}`, `:` or `)`; nothing before the
/// text (`code[-1]` is undefined).
#[inline]
fn statement_follows(c: u32) -> bool {
    matches!(c, 0x3B | 0x7B | 0x7D | 0x3A | 0x29)
}

const C_BLOCK: i64 = -1;
const C_OTHER_BRACES: i64 = -2;

/// `cStatementLines(code)`: for each line (counted by `\n`), whether its
/// first code unit starts a statement of a function body; `None` for a line
/// with no code (the reference's array has a hole there).
pub fn c_statement_lines<T: Unit>(code: &[T]) -> Vec<Option<bool>> {
    let mut statements: Vec<Option<bool>> = Vec::new();
    let mut open: Vec<i64> = Vec::new();
    let mut line = 0usize;
    let mut at_line_start = true;
    let mut prev: Option<usize> = None;
    let mut after_control_head = false;
    let unit_at = |p: Option<usize>| p.map_or(END, |p| at(code, p));
    for (i, c) in code.iter().enumerate() {
        let ch = c.u();
        if ch == 0x0A {
            line += 1;
            at_line_start = true;
            continue;
        }
        if ch == 0x20 || ch == 0x09 || ch == 0x0D {
            continue;
        }
        let top = open.last().copied();
        if at_line_start {
            at_line_start = false;
            if statements.len() <= line {
                statements.resize(line + 1, None);
            }
            statements[line] = Some(top == Some(C_BLOCK) && !after_control_head && statement_follows(unit_at(prev)));
        }
        after_control_head = false;
        if ch == 0x28 || ch == 0x5B {
            open.push(i as i64);
        } else if ch == 0x29 || ch == 0x5D {
            if let Some(t) = top.filter(|&t| t >= 0) {
                open.pop();
                after_control_head = ends_with_control_keyword(code, (t as usize).saturating_sub(10), t as usize);
            }
        } else if ch == 0x7B {
            let p = unit_at(prev);
            let opens_block = p == 0x28
                || (p == 0x29 && top.is_none())
                || (top == Some(C_BLOCK) && (statement_follows(p) || ends_with_else_or_do(code, prev)));
            open.push(if opens_block { C_BLOCK } else { C_OTHER_BRACES });
        } else if ch == 0x7D {
            while let Some(t) = open.pop() {
                if t < 0 {
                    break;
                }
            }
        }
        prev = Some(i);
    }
    statements
}

/// `/\b(?:if|for|while|switch)\s*$/.test(code.slice(a, b))`: the slice,
/// its trailing spaces dropped, ends with one of the words, with no word
/// unit before it inside the slice (the slice's start is a boundary).
fn ends_with_control_keyword<T: Unit>(code: &[T], a: usize, b: usize) -> bool {
    let mut e = b;
    while e > a && space_at(code, e - 1) {
        e -= 1;
    }
    [&b"if"[..], b"for", b"while", b"switch"]
        .iter()
        .any(|w| e >= a + w.len() && has(code, e - w.len(), w) && (e - w.len() == a || !word_at(code, e - w.len() - 1)))
}

/// `/(?:^|\W)(?:else|do)$/.test(code.slice(Math.max(0, prev - 4), prev + 1))`.
fn ends_with_else_or_do<T: Unit>(code: &[T], prev: Option<usize>) -> bool {
    let Some(prev) = prev else {
        // `code.slice(0, 0)`: empty.
        return false;
    };
    let a = prev.saturating_sub(4);
    let b = prev + 1;
    [&b"else"[..], b"do"]
        .iter()
        .any(|w| b >= a + w.len() && has(code, b - w.len(), w) && (b - w.len() == a || !word_at(code, b - w.len() - 1)))
}

/// `^[ \t]+([a-z_][a-z0-9_]*|[A-Z_][A-Z0-9_]*)[ \t]*\(` on the line `[a, b)`:
/// the name's `[start, end)` and the `(`. The indent is greedy (a name
/// starts with no space); the lower-case alternative is tried first, and
/// when its greedy run is not followed by `[ \t]*\(` (fewer units leave one
/// of its own class there) the upper-case one is tried at the same place.
fn statement_head<T: Unit>(v: &[T], a: usize, b: usize) -> Option<(usize, usize, usize)> {
    let l = &v[..b];
    let s = skip_blank(l, a);
    if s == a {
        return None;
    }
    let lower = |c: u16| matches!(c, 0x61..=0x7A | 0x30..=0x39 | 0x5F);
    if matches!(at(l, s), 0x61..=0x7A | 0x5F) {
        let e = run(l, s + 1, lower);
        let o = skip_blank(l, e);
        if is(l, o, b'(') {
            return Some((s, e, o));
        }
    }
    if matches!(at(l, s), 0x41..=0x5A | 0x5F) {
        let e = skip_caps(l, s + 1);
        let o = skip_blank(l, e);
        if is(l, o, b'(') {
            return Some((s, e, o));
        }
    }
    None
}

/// `blankCStatementMacroCalls(source)` on the buffer: whether it changed it.
/// Masks raw strings itself (with no first test: it always looks). Line by
/// line in place, as the reference edits its array of lines (a multi-line
/// call's last line is the next one looked at). Which lines start a
/// statement (`cStatementLines(maskCppCode(source))`) is read once, at the
/// first call blanked, before anything is written: of the text as given,
/// from `mask` unless raw strings were masked here.
pub fn blank_c_statement_macro_calls<T: Unit>(v: &mut Vec<T>, mask: &mut CodeMask<T>) -> bool {
    with_raw_strings_masked(v, |v, masked| {
        let lines = line_ranges(v);
        let mut changed = false;
        let mut statement_lines: Option<Vec<Option<bool>>> = None;
        let mut i = 0;
        while i < lines.len() {
            let (a, b) = lines[i];
            let cur = i;
            i += 1;
            let Some((ns, ne, open)) = statement_head(v, a, b) else { continue };
            if word_in(v, ns, ne, C_STMT_MACRO_KEYWORDS) {
                continue;
            }
            let mut end_line = cur;
            let mut close = line_paren_close(v, open, b);
            if close.is_none() {
                if v[a..b].iter().any(|c| c.u() == 0x3B) {
                    continue;
                }
                // The scan continues over up to five lines, its depth kept,
                // literals stepped over line by line; `;`, `{` or `}` bails.
                let mut depth = paren_depth_on_line(v, open, b);
                let mut j = cur + 1;
                while j <= cur + 5 && j < lines.len() && close.is_none() {
                    let (x, y) = lines[j];
                    let mut bail = false;
                    let mut k = x;
                    while k < y {
                        let ch = v[k].u();
                        if ch == 0x22 || ch == 0x27 {
                            k += 1;
                            while k < y && v[k].u() != ch {
                                if v[k].u() == 0x5C {
                                    k += 1;
                                }
                                k += 1;
                            }
                            k += 1;
                            continue;
                        }
                        if matches!(ch, 0x3B | 0x7B | 0x7D) {
                            bail = true;
                            break;
                        }
                        if ch == 0x28 {
                            depth += 1;
                        } else if ch == 0x29 {
                            depth -= 1;
                            if depth == 0 {
                                close = Some(k);
                                end_line = j;
                                break;
                            }
                        }
                        k += 1;
                    }
                    if bail {
                        break;
                    }
                    j += 1;
                }
            }
            let Some(close) = close else { continue };
            let (ea, eb) = lines[end_line];
            let (x, y) = trim_range(v, close + 1, strip_cr(v, close + 1, eb));
            if x == y {
                let mut next = end_line + 1;
                while next < lines.len() && {
                    let (p, q) = lines[next];
                    let (p, q) = trim_range(v, p, strip_cr(v, p, q));
                    p == q
                } {
                    next += 1;
                }
                if next >= lines.len() {
                    continue;
                }
                let (p, q) = lines[next];
                let (p, _) = trim_range(v, p, strip_cr(v, p, q));
                if !matches!(at(v, p), 0x41..=0x5A | 0x61..=0x7A | 0x5F | 0x7B) {
                    continue;
                }
            } else if !(y == x + 1 && is(v, x, b'{')) {
                continue;
            }
            if statement_lines.is_none() {
                statement_lines = Some(if masked { c_statement_lines(&mask_cpp_code(v)) } else { c_statement_lines(mask.of(v)) });
            }
            let kept = statement_lines.as_ref().unwrap().get(cur).copied().flatten() == Some(true);
            let name_len = ne - ns;
            if end_line == cur {
                // `kept.padEnd(close + 1 - identStart)` over the name to the
                // `)`: the name (when kept) stays, a `;` after it, spaces to
                // the `)` (a `\r` among them too).
                if kept {
                    v[ne] = T::of(b';');
                    blank_all(v, ne + 1, close + 1);
                } else {
                    blank_all(v, ns, close + 1);
                }
            } else {
                // The head line from the name on: `kept`, then every unit but
                // `\r` a space; the lines between likewise; the last line to
                // its `)` likewise.
                let from = if kept { ns + name_len + 1 } else { ns };
                if kept {
                    v[ne] = T::of(b';');
                }
                blank_keep_cr(v, from.min(b), b);
                for &(x, y) in &lines[cur + 1..end_line] {
                    blank_keep_cr(v, x, y);
                }
                blank_keep_cr(v, ea, close + 1);
                i = end_line + 1;
            }
            changed = true;
        }
        changed
    })
}

/// The depth of `(` left open on the line from `open` to `b` (literals
/// stepped over): what the head line's scan leaves when it does not close.
fn paren_depth_on_line<T: Unit>(v: &[T], open: usize, b: usize) -> i64 {
    let mut depth = 0i64;
    let mut k = open;
    while k < b {
        let ch = v[k].u();
        if ch == 0x22 || ch == 0x27 {
            k += 1;
            while k < b && v[k].u() != ch {
                if v[k].u() == 0x5C {
                    k += 1;
                }
                k += 1;
            }
            k += 1;
            continue;
        }
        if ch == 0x28 {
            depth += 1;
        } else if ch == 0x29 {
            depth -= 1;
        }
        k += 1;
    }
    depth
}

// --- blankCNamedVariadicDefineDots ---------------------------------------------------

/// `blankCNamedVariadicDefineDots(source)` on the buffer: whether it wrote.
/// C_NAMED_VARIADIC_DEFINE_RE on each line:
/// `^([ \t]*#[ \t]*define[ \t]+[A-Za-z_]\w*\([^()\n]*?\b\w+)\.\.\.`. The lazy
/// run is tried at each place in order, up to the first `(` or `)`: there
/// `\b\w+` is a whole run of word units that starts there (a `\b` before a
/// word unit), and `...` must follow it (a shorter run is followed by a word
/// unit). The three dots become spaces.
pub fn blank_c_named_variadic_define_dots<T: Unit>(v: &mut [T]) -> bool {
    if find_ascii(v, 0, b"...").is_none() {
        return false;
    }
    let mut changed = false;
    for (a, b) in line_ranges(v) {
        let l = &v[..b];
        let s = skip_blank(l, a);
        if !is(l, s, b'#') {
            continue;
        }
        let d = skip_blank(l, s + 1);
        if !has(l, d, b"define") {
            continue;
        }
        let n = skip_blank(l, d + 6);
        if n == d + 6 || !ident_start_at(l, n) {
            continue;
        }
        let ne = skip_word(l, n + 1);
        if !is(l, ne, b'(') {
            continue;
        }
        let mut x = ne + 1;
        let mut dots = None;
        while x < b {
            if word_at(l, x) && !word_before(l, x) {
                let e = skip_word(l, x);
                if has(l, e, b"...") {
                    dots = Some(e);
                    break;
                }
            }
            if matches!(l[x].u(), 0x28 | 0x29 | 0x0A) {
                break;
            }
            x += 1;
        }
        if let Some(e) = dots {
            blank_all(v, e, e + 3);
            changed = true;
        }
    }
    changed
}

// --- blankCUnbalancedConditionalBranches -------------------------------------------

/// The word right after `^[ \t]*#[ \t]*` on `[a, b)`: its `[start, end)`.
fn directive_word<T: Unit>(v: &[T], a: usize, b: usize) -> Option<(usize, usize)> {
    let l = &v[..b];
    let s = skip_blank(l, a);
    if !is(l, s, b'#') {
        return None;
    }
    let k = skip_blank(l, s + 1);
    Some((k, skip_word(l, k)))
}

struct Group {
    marks: Vec<usize>,
    dead: bool,
    literal: bool,
    positive: bool,
    else_at: i64,
}

/// `blankCUnbalancedConditionalBranches(source)` on the buffer: whether it
/// wrote. Line by line, as the reference: each line's directive state read
/// from the masked line (comments and literals spaces) without its `\r`,
/// the `\` continuation from the line as written; a group, when its
/// `#endif` is reached, judged on its branches' code (the masked lines,
/// trimmed, `\`-continued directive lines left out), and blanked in both
/// the text and the masked lines, so an outer group reads an inner one as
/// collapsed. `C_COND_OPEN_RE`'s `(.*)$` needs no line terminator after the
/// keyword (a lone `\r` or U+2028 inside fails it).
pub fn blank_c_unbalanced_conditional_branches<T: Unit>(v: &mut [T]) -> bool {
    if !v.contains(&T::of(b'#')) {
        return false;
    }
    let mut m = mask_cpp_comments_and_literals(v);
    let lines = line_ranges(v);
    let code = |m: &[T], k: usize| -> (usize, usize) {
        let (a, b) = lines[k];
        trim_range(m, a, strip_cr(m, a, b))
    };
    let mut stack: Vec<Group> = Vec::new();
    let mut directive = vec![false; lines.len()];
    let mut continued = vec![false; lines.len()];
    let mut changed = false;
    let mut continuation = false;
    for i in 0..lines.len() {
        let (a, b) = lines[i];
        let lb = strip_cr(&m, a, b);
        let is_directive = continuation || directive_line(&m, a, lb);
        directive[i] = is_directive;
        continued[i] = continuation;
        let was_continuation = continuation;
        {
            let rb = strip_cr(v, a, b);
            let (_, e) = trim_range(v, a, rb);
            continuation = is_directive && e > a && is(v, e - 1, b'\\');
        }
        if !is_directive || was_continuation {
            continue;
        }
        let word = directive_word(&m, a, lb);
        let wd = |w: &[u8]| word.is_some_and(|(s, e)| e - s == w.len() && has(&m, s, w));
        if wd(b"if") || wd(b"ifdef") || wd(b"ifndef") {
            let (_, we) = word.unwrap();
            let r = skip_blank(&m, we);
            if !(r..lb).any(|k| lt_at(&m, k)) {
                let (ca, cb) = trim_range(&m, r, lb);
                let cond = &m[ca..cb];
                let one_word = |d: u8| is(cond, 0, d) && !word_at(cond, 1);
                let kind_if = wd(b"if");
                let dead = kind_if && one_word(b'0');
                let live = kind_if && one_word(b'1');
                let positive = wd(b"ifdef") || (kind_if && !dead && !live && !is(cond, 0, b'!'));
                stack.push(Group { marks: vec![i], dead, literal: dead || live, positive, else_at: -1 });
                continue;
            }
        }
        if stack.is_empty() {
            continue;
        }
        if wd(b"elif") || wd(b"else") {
            let top = stack.last_mut().unwrap();
            if wd(b"else") {
                top.else_at = top.marks.len() as i64;
            }
            top.marks.push(i);
            continue;
        }
        if !wd(b"endif") {
            continue;
        }
        let mut top = stack.pop().unwrap();
        top.marks.push(i);
        let keep: usize = if top.dead {
            1
        } else if top.positive && top.else_at > 0 {
            top.else_at as usize
        } else {
            0
        };
        if keep >= top.marks.len() - 1 {
            continue;
        }
        let mut damaged = false;
        let mut balanced = true;
        for br in 0..top.marks.len() - 1 {
            let body: Vec<(usize, usize)> = (top.marks[br] + 1..top.marks[br + 1])
                .filter(|&k| !directive[k])
                .map(|k| code(&m, k))
                .filter(|&(x, y)| x < y)
                .collect();
            if body.is_empty() {
                continue;
            }
            let (fa, fb) = body[0];
            let (la, lb2) = body[body.len() - 1];
            let mut depth = 0i64;
            let mut parens = 0i64;
            let mut dips = false;
            for &(x, y) in &body {
                for c in &m[x..y] {
                    match c.u() {
                        0x7B => depth += 1,
                        0x7D => depth -= 1,
                        0x28 => parens += 1,
                        0x29 => parens -= 1,
                        _ => {}
                    }
                    if depth < 0 {
                        dips = true;
                    }
                }
            }
            if depth != 0 || parens != 0 {
                balanced = false;
            }
            let first = &m[fa..fb];
            let last = &m[la..lb2];
            damaged = damaged
                || depth != 0
                || dips
                || (has(first, 0, b"else") && !word_at(first, 4))
                || has(first, 0, b"||")
                || has(first, 0, b"&&")
                || matches!(at(first, 0), 0x2C | 0x29 | 0x3A | 0x3F)
                || ends_with_any(last, &[b"||", b"&&", b",", b"(", b"?", b":"])
                || (starts_if_head(last) && is(last, last.len() - 1, b')'));
        }
        if !damaged {
            continue;
        }
        let keep_all = balanced && !top.literal;
        for br in 0..top.marks.len() - 1 {
            let from = top.marks[br];
            let to = top.marks[br + 1];
            let mut k = from;
            while k < to && (k == from || continued[k]) {
                blank_line(v, &mut m, lines[k]);
                k += 1;
            }
            if br == keep || keep_all {
                continue;
            }
            for &line in &lines[from + 1..to] {
                blank_line(v, &mut m, line);
            }
        }
        blank_line(v, &mut m, lines[i]);
        changed = true;
    }
    changed
}

/// A line of the text and of its mask, every unit but `\r` a space.
fn blank_line<T: Unit>(v: &mut [T], m: &mut [T], (a, b): (usize, usize)) {
    blank_keep_cr(v, a, b);
    blank_keep_cr(m, a, b);
}

fn ends_with_any<T: Unit>(s: &[T], words: &[&[u8]]) -> bool {
    words.iter().any(|w| s.len() >= w.len() && has(s, s.len() - w.len(), w))
}

/// `/^(else[ \t]+)?if[ \t]*\(/.test(last)`: the optional `else` and its
/// spaces are taken when written (without them `e` stands where `if` must).
fn starts_if_head<T: Unit>(s: &[T]) -> bool {
    let mut k = 0;
    if has(s, 0, b"else") {
        let w = skip_blank(s, 4);
        if w > 4 {
            k = w;
        }
    }
    has(s, k, b"if") && is(s, skip_blank(s, k + 2), b'(')
}

// --- test support ------------------------------------------------------------------

/// The names [`debug_step`] answers.
pub const STEPS: &[&str] = &[
    "mask_cpp_raw_strings",
    "mask_cpp_raw_strings_restore",
    "mask_cpp_code",
    "mask_cpp_comments_and_literals",
    "c_statement_lines",
    "rewrite_foundation_enum_macros",
    "blank_c_cplusplus_guard_bodies",
    "blank_c_kernel_annotations",
    "blank_c_designated_macro_args",
    "blank_c_sandwiched_annotations",
    "blank_c_auto_inference",
    "blank_c_parameterized_annotation_macros",
    "blank_c_type_keyword_args",
    "blank_c_va_arg_qualified_type_args",
    "blank_c_file_scope_prefixed_decl_macros",
    "rewrite_c_prefixed_decl_macro_initializers",
    "blank_cpp_annotation_macro_calls",
    "blank_c_trailing_param_attr_macros",
    "blank_c_statement_macro_calls",
    "blank_lone_macro_lines",
    "blank_c_leading_attr_macros",
    "looks_like_cuda_source",
    "blank_cuda_constructs",
    "restore_directive_lines",
    "blank_c_named_variadic_define_dots",
    "blank_c_unbalanced_conditional_branches",
    "pre_parse_c_source",
    "pre_parse_c_source_wide",
    "pre_parse_c_source_fresh_masks",
    "blank_cpp_spans",
];

/// One function of the hook alone on `text` (its UTF-16 units: the path a
/// text outside ASCII takes), as a JSON string; a test's answer as `true` /
/// `false`, `c_statement_lines` as a JSON array (`null` for a line the
/// reference leaves a hole at). `arg`: `blank_cpp_annotation_macro_calls`
/// keeps C return types when it is `keep`; `blank_lone_macro_lines` takes
/// Objective-C's rules when it is `objc`; `restore_directive_lines` and
/// `mask_cpp_raw_strings_restore` take it as their second text (the text
/// blanked). `pre_parse_c_source` is the hook as `apply` runs it (a text
/// all ASCII as its bytes), `pre_parse_c_source_wide` the same on units
/// whatever the text, `pre_parse_c_source_fresh_masks` with `maskCppCode`
/// masking afresh at every call.
pub fn debug_step(name: &str, text: &str, arg: &str) -> Result<String, String> {
    let s = match run_step(name, text, arg)? {
        StepOut::Answer(a) => return Ok(a),
        StepOut::Units(u) => super::units_to_string(&u)?,
        StepOut::Text(t) => t,
    };
    let mut out = String::new();
    crate::doc::values::push_json_str(&mut out, &s);
    Ok(out)
}

/// What one function of the hook gives: units, a text, or an answer already
/// in JSON (a test's `true` / `false`, `c_statement_lines`' array).
pub enum StepOut {
    Units(Vec<u16>),
    Text(String),
    Answer(String),
}

/// [`debug_step`] before its output is written as JSON.
pub fn run_step(name: &str, text: &str, arg: &str) -> Result<StepOut, String> {
    let mut v: Vec<u16> = text.encode_utf16().collect();
    let mut cm = CodeMask::<u16>::default();
    match name {
        "mask_cpp_raw_strings" => {
            mask_raw_strings_in_place(&mut v);
        }
        "mask_cpp_raw_strings_restore" => {
            let source = v.clone();
            let spans = mask_raw_strings_in_place(&mut v);
            let blanked: Vec<u16> = arg.encode_utf16().collect();
            v = restore_raw_strings(&source, &v, &spans, blanked);
        }
        "mask_cpp_code" => v = mask_cpp_code(&v),
        "mask_cpp_comments_and_literals" => v = mask_cpp_comments_and_literals(&v),
        "c_statement_lines" => {
            let lines = c_statement_lines(&v);
            let items: Vec<&str> = lines.iter().map(|l| l.map_or("null", |b| if b { "true" } else { "false" })).collect();
            return Ok(StepOut::Answer(format!("[{}]", items.join(","))));
        }
        "rewrite_foundation_enum_macros" => {
            rewrite_foundation_enum_macros(&mut v, &mut cm);
        }
        "blank_c_cplusplus_guard_bodies" => {
            blank_c_cplusplus_guard_bodies(&mut v);
        }
        "blank_c_kernel_annotations" => {
            blank_c_kernel_annotations(&mut v);
        }
        "blank_c_designated_macro_args" => {
            blank_c_designated_macro_args(&mut v);
        }
        "blank_c_sandwiched_annotations" => {
            blank_c_sandwiched_annotations(&mut v);
        }
        "blank_c_auto_inference" => {
            blank_c_auto_inference(&mut v);
        }
        "blank_c_parameterized_annotation_macros" => {
            blank_c_parameterized_annotation_macros(&mut v);
        }
        "blank_c_type_keyword_args" => {
            blank_c_type_keyword_args(&mut v);
        }
        "blank_c_va_arg_qualified_type_args" => {
            blank_c_va_arg_qualified_type_args(&mut v);
        }
        "blank_c_file_scope_prefixed_decl_macros" => {
            blank_c_file_scope_prefixed_decl_macros(&mut v);
        }
        "rewrite_c_prefixed_decl_macro_initializers" => {
            rewrite_c_prefixed_decl_macro_initializers(&mut v);
        }
        "blank_cpp_annotation_macro_calls" => {
            blank_cpp_annotation_macro_calls(&mut v, arg == "keep");
        }
        "blank_c_trailing_param_attr_macros" => {
            blank_c_trailing_param_attr_macros(&mut v);
        }
        "blank_c_statement_macro_calls" => {
            blank_c_statement_macro_calls(&mut v, &mut cm);
        }
        "blank_lone_macro_lines" => {
            blank_lone_macro_lines(&mut v, if arg == "objc" { OBJC_LONE_MACROS } else { C_LONE_MACROS });
        }
        "blank_c_leading_attr_macros" => {
            blank_c_leading_attr_macros(&mut v);
        }
        "looks_like_cuda_source" => return Ok(StepOut::Answer(looks_like_cuda_source(&v).to_string())),
        "blank_cuda_constructs" => {
            blank_cuda_constructs(&mut v);
        }
        "restore_directive_lines" => {
            let blanked: Vec<u16> = arg.encode_utf16().collect();
            v = restore_directive_lines(&v, &blanked).unwrap_or(blanked);
        }
        "blank_c_named_variadic_define_dots" => {
            blank_c_named_variadic_define_dots(&mut v);
        }
        "blank_c_unbalanced_conditional_branches" => {
            blank_c_unbalanced_conditional_branches(&mut v);
        }
        "pre_parse_c_source" => return Ok(StepOut::Text(pre_parse(text)?.unwrap_or_else(|| text.to_string()))),
        "pre_parse_c_source_wide" => v = pre_parse_c_source(v, true),
        "blank_cpp_spans" => {
            // `arg`: the spans as `start:end` pairs split by `,`. The text
            // blanked and the mask kept as the memo (`blankCppSpans(source,
            // spans, maskCppCode(source))`, then `maskCppCode` of its output),
            // as a JSON array of the two.
            let spans: Vec<(usize, usize)> = arg
                .split(',')
                .filter(|p| !p.is_empty())
                .filter_map(|p| {
                    let (a, b) = p.split_once(':')?;
                    Some((a.parse().ok()?, b.parse().ok()?))
                })
                .collect();
            let mut code = cm.of(&v).to_vec();
            blank_cpp_spans(&mut v, &spans, Some(&mut code));
            if !spans.is_empty() {
                cm.keep(code);
            }
            let held = cm.of(&v).to_vec();
            let mut out = String::from("[");
            crate::doc::values::push_json_str(&mut out, &super::units_to_string(&v)?);
            out.push(',');
            crate::doc::values::push_json_str(&mut out, &super::units_to_string(&held)?);
            out.push(']');
            return Ok(StepOut::Answer(out));
        }
        "pre_parse_c_source_fresh_masks" => v = pre_parse_c_source(v, false),
        other => return Err(format!("no pre-parse step {other}")),
    }
    Ok(StepOut::Units(v))
}

/// One pass of the composition on `v`, by its step name, as the composition
/// runs it (for timing a pass alone). `false` for a name that is no pass.
fn run_pass<T: Unit>(name: &str, v: &mut Vec<T>, arg: &str) -> Option<bool> {
    let mut cm = CodeMask::<T>::new(true);
    Some(match name {
        "mask_cpp_raw_strings" => !mask_raw_strings_in_place(v).is_empty(),
        "rewrite_foundation_enum_macros" => rewrite_foundation_enum_macros(v, &mut cm),
        "blank_c_cplusplus_guard_bodies" => blank_c_cplusplus_guard_bodies(v),
        "blank_c_kernel_annotations" => blank_c_kernel_annotations(v),
        "blank_c_designated_macro_args" => blank_c_designated_macro_args(v),
        "blank_c_sandwiched_annotations" => blank_c_sandwiched_annotations(v),
        "blank_c_auto_inference" => blank_c_auto_inference(v),
        "blank_c_parameterized_annotation_macros" => blank_c_parameterized_annotation_macros(v),
        "blank_c_type_keyword_args" => blank_c_type_keyword_args(v),
        "blank_c_va_arg_qualified_type_args" => blank_c_va_arg_qualified_type_args(v),
        "blank_c_file_scope_prefixed_decl_macros" => blank_c_file_scope_prefixed_decl_macros(v),
        "rewrite_c_prefixed_decl_macro_initializers" => rewrite_c_prefixed_decl_macro_initializers(v),
        "blank_cpp_annotation_macro_calls" => blank_cpp_annotation_macro_calls(v, arg == "keep"),
        "blank_c_trailing_param_attr_macros" => blank_c_trailing_param_attr_macros(v),
        "blank_c_statement_macro_calls" => blank_c_statement_macro_calls(v, &mut cm),
        "blank_lone_macro_lines" => blank_lone_macro_lines(v, C_LONE_MACROS),
        "blank_c_leading_attr_macros" => blank_c_leading_attr_macros(v),
        "looks_like_cuda_source" => looks_like_cuda_source(v),
        "blank_cuda_constructs" => blank_cuda_constructs(v),
        "blank_c_named_variadic_define_dots" => blank_c_named_variadic_define_dots(v),
        "blank_c_unbalanced_conditional_branches" => blank_c_unbalanced_conditional_branches(v),
        _ => return None,
    })
}

/// Test support: the least of `repeat` runs of one pass on `text`, in
/// milliseconds, on the units the hook uses for it (the bytes of a text all
/// ASCII), the copy of the input outside the clock; `restore_directive_lines`
/// takes `arg` as its blanked text. The speed of a pass alone.
pub fn time_step(name: &str, text: &str, arg: &str, repeat: u32) -> Result<f64, String> {
    fn timed<T: Unit>(name: &str, v: Vec<T>, arg: &str, blanked: Vec<T>, repeat: u32) -> Result<f64, String> {
        let mut best = f64::INFINITY;
        for _ in 0..repeat.max(1) {
            let mut b = v.clone();
            let t0 = std::time::Instant::now();
            if name == "restore_directive_lines" {
                std::hint::black_box(restore_directive_lines(&b, &blanked));
            } else if run_pass(name, &mut b, arg).is_none() {
                return Err(format!("no pre-parse pass {name}"));
            }
            best = best.min(t0.elapsed().as_secs_f64() * 1000.0);
            std::hint::black_box(&b);
        }
        Ok(best)
    }
    if text.is_ascii() && arg.is_ascii() {
        timed(name, text.as_bytes().to_vec(), arg, arg.as_bytes().to_vec(), repeat)
    } else {
        timed(name, text.encode_utf16().collect(), arg, arg.encode_utf16().collect(), repeat)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    enum Want {
        Text(&'static str),
        Answer(&'static str),
        IllFormed,
    }

    /// Each function on texts built for its quantifiers' edges, its anchors,
    /// its classes, the empty text and the end of the text; every expectation
    /// computed by running the reference's function in Node (the table is its
    /// output, not a reading of it).
    const CASES: &[(&str, &str, &str, Want)] = &[
    ("mask_cpp_raw_strings", "a R\"(x)\" u8R\"(y)\" LR\"d(z)d\" uR\"(w)\" UR\"(v)\" xR\"(no)\" _R\"(no)\" 8R\"(no)\"", "", Want::Text("a \u{0}\u{0}\u{0}\u{0}\u{0}\u{0} \u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0} \u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0} \u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0} \u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0} xR\"(no)\" _R\"(no)\" 8R\"(no)\"")),
    ("mask_cpp_raw_strings", "R\"0123456789abcdef(x)0123456789abcdef\" R\"0123456789abcdefg(x)\"", "", Want::Text("\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0} R\"0123456789abcdefg(x)\"")),
    ("mask_cpp_raw_strings", "R\"a b(x)a b\" R\"a\\b(x)\" R\"(x)y\" R\"(\r\n)\"", "", Want::Text("R\"a b(x)a b\" R\"a\\b(x)\" \u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\r\n\u{0}\u{0}")),
    ("mask_cpp_raw_strings", "// R\"(x)\"\nR\"(a)\" /* R\"(b)\" */ \"R\\\"(\" R\"(c)\"", "", Want::Text("// R\"(x)\"\n\u{0}\u{0}\u{0}\u{0}\u{0}\u{0} /* R\"(b)\" */ \"R\\\"(\" \u{0}\u{0}\u{0}\u{0}\u{0}\u{0}")),
    ("mask_cpp_raw_strings", "\"abc\\", "", Want::Text("\"abc\\")),
    ("mask_cpp_raw_strings", "\"abc\\\nR\"(x)\"", "", Want::Text("\"abc\\\nR\"(x)\"")),
    ("mask_cpp_raw_strings", "x'R\"(' 1'000 R\"(a)\" u8'a' L'b' R\"(z)\"", "", Want::Text("x'\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0} u8'a' L'b' \u{0}\u{0}\u{0}\u{0}\u{0}\u{0}")),
    ("mask_cpp_raw_strings", "R\"(never closed\nmore", "", Want::Text("\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\u{0}\n\u{0}\u{0}\u{0}\u{0}")),
    ("mask_cpp_raw_strings", "", "", Want::Text("")),
    ("mask_cpp_raw_strings", "/* unclosed R\"(x)\"", "", Want::Text("/* unclosed R\"(x)\"")),
    ("mask_cpp_raw_strings_restore", "R\"(a)\" x", "\u{0}\u{0}\u{0}\u{0}\u{0}\u{0} y", Want::Text("R\"(a)\" y")),
    ("mask_cpp_raw_strings_restore", "R\"(a)\" x", "      \u{0} x", Want::Text("R\"(a)\" x")),
    ("mask_cpp_raw_strings_restore", "R\"(a)\" x", "R\"(a)\" xx", Want::Text("R\"(a)\" x")),
    ("mask_cpp_raw_strings_restore", "no raw", "changed", Want::Text("changed")),
    ("mask_cpp_code", "// a \\\r\n b\nc // d \\\n e\nf // g \\\rh\n#define X \\\n  y\n  # if Z\u{2028}w\nint a; #x\n\"s\nt\" u'c' x'd'\r#pragma", "", Want::Text("      \r\n  \nc       \n  \nf       \rh\n           \n   \n          \nint a; #x\n\u{1}\u{1}\n\u{1}\u{1} \u{1}\u{1}\u{1}\u{1} x'd'\r       ")),
    ("mask_cpp_comments_and_literals", "/* a\n b */ \"c\\\"d\" 'e' 1'2'3 // f\r\ng", "", Want::Text("    \n                 1'2'3     \r\ng")),
    ("mask_cpp_code", "\"abc\\", "", Want::Text("\"abc\\")),
    ("c_statement_lines", "void f(void) {\n  a();\n  if (x)\n    b();\n  else {\n    c;\n  }\n  do {\n  } while (0);\n  int t[] = {\n    1\n  };\n  ({ x; });\n}\n", "", Want::Answer("[false,true,true,false,true,true,true,true,true,true,false,false,true,true]")),
    ("c_statement_lines", "f() {\n  g:\n  h)\n  switch (a) { case 1: k; }\n}\nx = {\n}\n", "", Want::Answer("[false,true,true,true,true,false,false]")),
    ("rewrite_foundation_enum_macros", "typedef NS_ENUM(NSInteger, A) {\r\n}; typedefNS_ENUM(int, B) NS_CLOSED_ENUM(a,b) CF_CLOSED_ENUM( x ,\r\n y ) NS_ENUMX(a,b) NS_ENUM(f(x), c) NS_ERROR_ENUM(\"d\", E)", "", Want::Text("        enum               A  {\r\n}; typedefNS_ENUM(int, B) enum             b  enum               \r\n y   NS_ENUMX(a,b) NS_ENUM(f(x), c) enum               E ")),
    ("rewrite_foundation_enum_macros", "xNS_ENUM(a, b) NS_ENUM (a,b) /* NS_ENUM(a, b) */ #define NS_ENUM(a, b) x\nNS_OPTIONS(a,b1)", "", Want::Text("xNS_ENUM(a, b) enum       b  /* NS_ENUM(a, b) */ #define enum       b  x\nenum         b1 ")),
    ("blank_c_cplusplus_guard_bodies", "#ifdef __cplusplus\r\nextern \"C\" {\r\n#endif\r\n#if  defined ( __cplusplus )\nx\n#  endif\n", "", Want::Text("#ifdef __cplusplus\r\n            \r\n#endif\r\n#if  defined ( __cplusplus )\n \n#  endif\n")),
    ("blank_c_cplusplus_guard_bodies", "#ifdef __cplusplus\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\na\n#endif\n#ifdef __cplusplus\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\n#endif\n", "", Want::Text("#ifdef __cplusplus\n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n \n#endif\n#ifdef __cplusplus\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\nb\n#endif\n")),
    ("blank_c_cplusplus_guard_bodies", "#ifdef __cplusplus\nx\n#else\ny\n#endif\n#ifdef __cplusplusx\nz\n#endif\n#if defined __cplusplusx\nq\n#endif", "", Want::Text("#ifdef __cplusplus\nx\n#else\ny\n#endif\n#ifdef __cplusplusx\nz\n#endif\n#if defined __cplusplusx\n \n#endif")),
    ("blank_c_kernel_annotations", "__init f; __init (x); x__init; __init_or_module __initx ____cacheline_aligned __user\n(\ncontainer_of(a, b, struct c) container_of(f(a), struct b) container_of (a,\n union\tu)", "", Want::Text("       f; __init (x); x__init;                  __initx                       __user\n(\ncontainer_of(a, b,        c) container_of(f(a), struct b) container_of (a,\n      \tu)")),
    ("blank_c_kernel_annotations", "container_of(a, struct b) no annotations", "", Want::Text("container_of(a, struct b) no annotations")),
    ("blank_c_designated_macro_args", "M(.a = 1);\r\n  N(x,\r\n .b = {2}\r\n) ;\nO(.c == 1);\nP([i] = 1) x;\nQ(a=.b = 1);\nR([] = 1);\n_S(\t.d=e);", "", Want::Text("M(      );\r\n  N(   \n          \n) ;\nO(.c == 1);\nP([i] = 1) x;\nQ(a=.b = 1);\nR([] = 1);\n_S(     );")),
    ("blank_c_sandwiched_annotations", "static notrace void f; extern\t noinline int g; inline noinstr x; static notrace = 1; static notrace\n int h; xstatic notrace int k; static noinline_for_stack_x int m;", "", Want::Text("static         void f; extern\t          int g; inline         x; static notrace = 1; static notrace\n int h; xstatic notrace int k; static noinline_for_stack_x int m;")),
    ("blank_c_auto_inference", "auto a = 1; auto\tb\t=2; auto c == 3; auto int d = 4; xauto e = 5; auto f\n= 6; auto9 g = 7;", "", Want::Text("     a = 1;     \tb\t=2;      c == 3; auto int d = 4; xauto e = 5; auto f\n= 6; auto9 g = 7;")),
    ("blank_c_parameterized_annotation_macros", "  __bpf_md_ptr(struct m *, meta) ;\nint a __aligned(sizeof(x)) = 1;\nint b __aligned(f(g(1)));\n__free(a) __free(b);\n__counted_by_le (n);\n\t__counted_by_lex(n);", "", Want::Text("                                  \nint a                      = 1;\nint b __aligned(f(g(1)));\n                   ;\n                    \n\t__counted_by_lex(n);")),
    ("blank_c_type_keyword_args", "f(struct a); g(x, union b * *); int h(struct c); return k(struct d); sizeof(struct e); m(\"(\", struct f); n((struct g)); o(struct h i); *p(struct q);", "", Want::Text("f(       a); g(x, union b * *); int h(struct c); return k(       d); sizeof(struct e); m(\"(\",        f); n((struct g)); o(struct h i); *p(struct q);")),
    ("blank_c_type_keyword_args", "f(x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x, struct a); g(struct bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb); h(struct cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc *)", "", Want::Text("f(x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x,x, struct a); g(struct bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb); h(       cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc  )")),
    ("blank_c_type_keyword_args", "/* \u{1f600} */ f(struct a); /*\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}*/f(struct a)", "", Want::Text("/* \u{1f600} */ f(s      a); /*\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}*/f(struct a)      ")),
    ("blank_c_va_arg_qualified_type_args", "va_arg(ap, int); va_arg(ap, const char *); va_arg (ap, unsigned\r\nlong); va_arg(ap, void (*)(int)); xva_arg(ap, a b); va_arg(, a b); va_arg(ap,int )", "", Want::Text("va_arg(ap, int); va_arg(ap              ); va_arg(ap          \r\n    ); va_arg(ap, void (*)(int)); xva_arg(ap, a b); va_arg(, a b); va_arg(ap,int )")),
    ("blank_c_file_scope_prefixed_decl_macros", "static DEFINE_X(a, b);\r\n  extern DECLARE_Y(\")\", c) ;\nstatic DEFINE_Z(a)\n;\nstatic DEFINE_W(a); x\nstatic AB(a);\n\u{2028}static DEFINE_V(a);", "", Want::Text("                      \r\n                            \nstatic DEFINE_Z(a)\n;\nstatic DEFINE_W(a); x\nstatic AB(a);\n\u{2028}static DEFINE_V(a);")),
    ("rewrite_c_prefixed_decl_macro_initializers", "static DEFINE_X(struct a b, name) = {\r\nstatic DEFINE_Y(int, a, b) = {\n  static DEFINE_Z( unsigned\t\tlong ,  v )={\nstatic DEFINE_W(x;y, z) = {\nstatic AB(a, b) = {\nstatic DEFINE_LONGER_NAME(x,y) = 1\nstatic M(abcdefghijklmnop, q) = {", "", Want::Text("static struct a b           name  = {\r\nstatic DEFINE_Y(int, a, b) = {\n  static unsigned long               v  ={\nstatic DEFINE_W(x;y, z) = {\nstatic AB(a, b) = {\nstatic DEFINE_LONGER_NAME(x,y) = 1\nstatic M(abcdefghijklmnop, q) = {")),
    ("blank_cpp_annotation_macro_calls", "API(int) f(void);\nATTR(x) void g(void);\nM(a)\n  int h;\nN(\"a)b\") x;\nP(1) + 2;\nQ(int) k(void) __attribute__((a(b))) R(1) S {", "keep", Want::Text("API(int) f(void);\n        void g(void);\nM(a)\n  int h;\nN(\"a)b\") x;\nP(1) + 2;\nQ(int) k(void) __attribute__((a(b))) R(1) S {")),
    ("blank_cpp_annotation_macro_calls", "API(int) f(void);\nATTR(x) void g(void);", "", Want::Text("         f(void);\n        void g(void);")),
    ("blank_cpp_annotation_macro_calls", "int x; // done\r\nAPI(int) k(void);\r\nint y; // done\u{2028}z\nAPI(int) j(void);\nint *\nAPI(int) m(void);\n#if A\nAPI(int) n(void);\n", "keep", Want::Text("int x; // done\r\nAPI(int) k(void);\r\nint y; // done\u{2028}z\n         j(void);\nint *\n         m(void);\n#if A\nAPI(int) n(void);\n")),
    ("blank_c_trailing_param_attr_macros", "f(int a UNUSED, int b MAYBE_UNUSED)\ng(a AB, b ABC , c ABCx, 1a ABC)", "", Want::Text("f(int a       , int b             )\ng(a AB, b     , c ABCx, 1a ABC)")),
    ("blank_c_statement_macro_calls", "void f(void) {\n  for_each(a) {\n  }\n  each(a)\n  {\n  }\n  m(a,\n    b) {\n  }\n  n(a;\n    b) {\n  }\n  FOO(x)\n  bar();\n  if (a) baz(b) {\n  }\n  Pascal(x) {\n  }\n}\n", "", Want::Text("void f(void) {\n  for_each;   {\n  }\n  each;  \n  {\n  }\n  m;  \n       {\n  }\n  n(a;\n    b) {\n  }\n  FOO;  \n  bar();\n  if (a) baz(b) {\n  }\n  Pascal(x) {\n  }\n}\n")),
    ("blank_c_statement_macro_calls", "int t[] = {\r\n  entry(a)\r\n  {1}\r\n};\r\nvoid g(void) {\r\n  x(\")\") {\r\n  }\r\n}\r\n", "", Want::Text("int t[] = {\r\n          \r\n  {1}\r\n};\r\nvoid g(void) {\r\n  x;     {\r\n  }\r\n}\r\n")),
    ("blank_lone_macro_lines", "A_B\nint x =\n  C_D\n  | E;\n#include <a.h>\nF_G // c\n/* x */ H_I\nJ_K /* y */ \r\nnext;\nABCD\nL_M\n\n\"s\"\nN_O\n", "", Want::Text("A_B\nint x =\n  C_D\n  | E;\n#include <a.h>\nF_G // c\n/* x */ H_I\nJ_K /* y */ \r\nnext;\nABCD\nL_M\n\n\"s\"\nN_O\n")),
    ("blank_lone_macro_lines", "{\nOF_UNRECOGNIZED_SELECTOR\n}\nNS_ASSUME_NONNULL_BEGIN\n@interface X\n", "objc", Want::Text("{\nOF_UNRECOGNIZED_SELECTOR\n}\n                       \n@interface X\n")),
    ("blank_lone_macro_lines", "x = a // b\u{2028}c ,\nP_Q\nint y;\nz /* a */ , /* b */\nR_S\nint w;\ntemplate<typename T,\nT_U\nint v;", "", Want::Text("x = a // b\u{2028}c ,\nP_Q\nint y;\nz /* a */ , /* b */\nR_S\nint w;\ntemplate<typename T,\nT_U\nint v;")),
    ("blank_c_leading_attr_macros", "ATTR int f(\n  SEC UINT32 g(void)\nAB int h(\nMACRO unsigned int i(\nMACRO name(\nATTR int **j (\r\nATTR\nint k(\nX\u{2028}ABC int l(", "", Want::Text("     int f(\n      UINT32 g(void)\nAB int h(\nMACRO unsigned int i(\nMACRO name(\n     int **j (\r\n    \nint k(\nX\u{2028}    int l(")),
    ("looks_like_cuda_source", "cudaStream_t s;", "", Want::Answer("true")),
    ("blank_cuda_constructs", "__launch_bounds__(1) __launch_bounds__ (f(x)) __launch_bounds__\n(2) __global__ x__global__ __device__x __host__ __grid_constant__ k<<<a, b>>>(); k<<<{1}, 2>>>(); m<<<a; b>>>(); n<<<}{>>>(); <<<<a>>>>", "", Want::Text("                                       (f(x))                  \n               x__global__ __device__x                            k          (); k            (); m<<<a; b>>>(); n<<<}{>>>();         >")),
    ("restore_directive_lines", "#define A \\\n  b\nc\n#x", "         \n   \nd\n  ", Want::Text("#define A \\\n  b\nd\n#x")),
    ("restore_directive_lines", "#define A \\ \r\n  b\nc", "\n\n", Want::Text("#define A \\ \r\n  b\n")),
    ("blank_c_named_variadic_define_dots", "#define A(a, b...) x\n  #  define B(...)\n#define C(x, y... z) w\n#define D(1...)\n#define E (a...)\n#define F(a)...", "", Want::Text("#define A(a, b   ) x\n  #  define B(...)\n#define C(x, y    z) w\n#define D(1   )\n#define E (a...)\n#define F(a)...")),
    ("blank_c_unbalanced_conditional_branches", "f() {\n#ifdef X\n} else {\n#endif\n#if 0\n  a(\n#else\n  b(\n#endif\n);\n#ifndef Y\n  c ||\n#elif Z\n  d &&\n#endif\n  e;\n#if 1\nint g(void) {\n#endif\n}\n#if !W\n  if (x)\n#else\n  else if (y)\n#endif\n  {}\n", "", Want::Text("f() {\n        \n} else {\n      \n     \n    \n     \n  b(\n      \n);\n         \n  c ||\n       \n  d &&\n      \n  e;\n     \nint g(void) {\n      \n}\n      \n  if (x)\n     \n  else if (y)\n      \n  {}\n")),
    ("blank_c_unbalanced_conditional_branches", "#if A \\\n && B\n  {\n#endif\n/* #if X */\n#if C\r\n  } else {\r\n#endif\r\n#if D\u{2028}x\n  {\n#endif\n", "", Want::Text("       \n     \n  {\n      \n/* #if X */\n     \r\n  } else {\r\n      \r\n#if D\u{2028}x\n  {\n#endif\n")),
    ("pre_parse_c_source_wide", "R\"(x)\" va_arg (ap, const char *)", "", Want::Text("R\"(x)\" va_arg (ap, const char *)")),
    ("pre_parse_c_source_wide", "int x; // done\r\nAPI(int) k(void);\r\n", "", Want::Text("int x; // done\r\nAPI(int) k(void);\r\n")),
    ("pre_parse_c_source_wide", "/*\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}*/ y = f(struct a); R\"(\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600}\u{1f600})\";\n", "", Want::IllFormed),

    ];

    #[test]
    fn each_function_writes_what_the_reference_writes() {
        for (name, text, arg, want) in CASES {
            let got = run_step(name, text, arg);
            match want {
                Want::Text(w) => match got {
                    Ok(StepOut::Units(u)) => assert_eq!(String::from_utf16(&u).unwrap(), *w, "{name} {text:?}"),
                    Ok(StepOut::Text(t)) => assert_eq!(t, *w, "{name} {text:?}"),
                    _ => panic!("{name} {text:?}: no text"),
                },
                Want::Answer(w) => match got {
                    Ok(StepOut::Answer(a)) => assert_eq!(a, *w, "{name} {text:?}"),
                    _ => panic!("{name} {text:?}: no answer"),
                },
                Want::IllFormed => match got {
                    Ok(StepOut::Units(u)) => assert!(String::from_utf16(&u).is_err(), "{name} {text:?}"),
                    other => panic!("{name} {text:?}: {}", matches!(other, Err(_))),
                },
            }
        }
    }

    /// A small generator of C-shaped texts (deterministic), all ASCII.
    fn ascii_texts() -> Vec<String> {
        const TOKENS: &[&str] = &[
            "FOO", "FOO_BAR", "(", ")", "{", "}", ";", ",", "*", "\n", "\r\n", "\r", " ", "\t", "#", "#if 0", "#else", "#endif",
            "#ifdef __cplusplus", "extern \"C\" {", "#define F(a...) x", "__init", "__user", "struct", "union", "enum", "a", "b",
            "va_arg (ap, const char *)", "auto", "static", "notrace", "void", "int", "R\"(", ")\"", "\"", "'", "//", "/*", "*/",
            "__free(x)", "container_of(p, struct t, m)", "NS_ENUM(a, b)", "for_each(a)", "  m(a)", "\n  ", "=", ".x = 1", "API(int) f(void);",
            "__global__", "<<<", ">>>", "\\", "else", "if (", "||",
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
                (0..n).map(|_| TOKENS[next() as usize % TOKENS.len()].replace("\\n", "\n")).collect::<String>()
            })
            .collect()
    }

    /// The hook on a text's bytes and on its units writes the same units; and
    /// the mask reused while the text is unchanged gives what fresh masks give.
    #[test]
    fn bytes_and_units_write_the_same_text() {
        for t in ascii_texts() {
            let bytes = pre_parse_c_source(t.as_bytes().to_vec(), true);
            let units = pre_parse_c_source(t.encode_utf16().collect(), true);
            let fresh = pre_parse_c_source(t.encode_utf16().collect(), false);
            let as_units: Vec<u16> = bytes.iter().map(|&b| u16::from(b)).collect();
            assert_eq!(as_units, units, "{t:?}");
            assert_eq!(fresh, units, "{t:?}");
            // The cheap test passes every text the hook changes.
            if units != t.encode_utf16().collect::<Vec<u16>>() {
                assert!(may_change(&t), "{t:?}");
            }
        }
    }

    #[test]
    fn the_cheap_test() {
        for t in ["int a;", "x = y + z;", "", "\u{e9} = \u{1F600};"] {
            assert!(!may_change(t), "{t:?}");
            assert_eq!(pre_parse(t), Ok(None));
        }
        for t in ["f(", "a)", "a, b", "#x", "a_b", "auto", "no"] {
            assert!(may_change(t), "{t:?}");
        }
    }

    /// The two faults of the reference that change the text's length, and the
    /// text the hook cannot hold.
    #[test]
    fn length_changes_and_half_a_pair() {
        let va = "void f(va_list ap) { a = va_arg (ap, const char *); b = va_arg\t(ap, unsigned long); }";
        let out = pre_parse(va).unwrap().unwrap();
        assert_eq!(out, "void f(va_list ap) { a = va_arg(ap              ); b = va_arg(ap               ); }");
        assert_eq!(out.len(), va.len() - 2);
        // A raw string in the file: the restore gives the text as written.
        assert_eq!(pre_parse(&format!("{va}\nconst char *r = R\"(x)\";")), Ok(None));
        let e = "\u{1F600}";
        assert_eq!(pre_parse(&format!("/* {e} */ x = kzalloc_obj(struct foo);")).unwrap().unwrap(), format!("/* {e} */ x = kzalloc_obj(s      foo);"));
        let shorter = format!("/*{}*/f(struct a) /* {} */", e.repeat(8), e.repeat(3));
        assert_eq!(pre_parse(&shorter).unwrap().unwrap().encode_utf16().count(), shorter.encode_utf16().count() - 1);
        let longer = format!("/*{}*/f(struct a)", e.repeat(10));
        assert_eq!(pre_parse(&longer).unwrap().unwrap(), format!("{longer}      "));
        let ill = format!("/*{}*/ y = f(struct a); R\"({})\";\n", e.repeat(9), e.repeat(20));
        assert_eq!(pre_parse(&ill), Err(super::super::ILL_FORMED.to_string()));
    }
}
