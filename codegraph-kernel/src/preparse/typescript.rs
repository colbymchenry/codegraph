//! TypeScript's (and TSX's) `preParse` (languages/typescript.ts):
//! `blankVarianceAnnotations(blankExportTypeStar(blankFlowSyntax(source,
//! filePath)))`, with `hasFlowPragma` (grammars.ts), and
//! `blanksExportTypeStar`, which decides `reExportAsWritten`.
//!
//! Every rewrite replaces units with as many spaces, so the text keeps its
//! length in UTF-16 units. `blankFlowSyntax`'s `import\s+typeof` blanks the
//! spaces between the two words, which may be a line feed or a space outside
//! ASCII: the rows and the UTF-8 length can change, never the units.

use super::{skip_spaces, units_of, Seq};
use crate::jstext::{is_boundary, is_line_terminator, is_space, is_word, starts_with_ascii, Occurrences};

/// The units `hasFlowPragma` reads: `source.slice(0, 4096)`.
const FLOW_HEAD: usize = 4096;
/// `MAX_TYPE_PARAMETERS_SPAN`: most units read for one type parameter list.
const MAX_TYPE_PARAMETERS_SPAN: usize = 8000;

const SPACE: u16 = b' ' as u16;

/// `/\.(?:jsx?|mjs|cjs)$/.test(filePath)`, case-sensitive, `$` the end of the
/// path (no `m` flag): `blankFlowSyntax`'s path test. An empty path is no
/// path (`!filePath`).
pub fn flow_path(file_path: &str) -> bool {
    [".js", ".jsx", ".mjs", ".cjs"].iter().any(|ext| file_path.ends_with(ext))
}

/// The first [`FLOW_HEAD`] units of `text` (a pair cut at the limit keeps its
/// high half, as `slice` does), converted alone.
fn head_units(text: &str) -> Vec<u16> {
    let mut v = Vec::with_capacity(FLOW_HEAD.min(text.len()) + 1);
    let mut buf = [0u16; 2];
    for c in text.chars() {
        if v.len() >= FLOW_HEAD {
            break;
        }
        v.extend_from_slice(c.encode_utf16(&mut buf));
    }
    v.truncate(FLOW_HEAD);
    v
}

/// The cheap test of the hook, on the text as written: `blankFlowSyntax`'s
/// own first test (the path, then the pragma on the first 4,096 units,
/// exact), or the hint of `blankExportTypeStar` or of
/// `blankVarianceAnnotations` read on the bytes (exact: [`Seq`]). When it is
/// false the hook leaves the text as it is: `blankFlowSyntax` returns its
/// input, so each of the other two is given the text as written, and returns
/// it when its own hint (the first thing it tests) fails. It is wider than
/// "the hook changes the text" (a hint can match where nothing is blanked)
/// and never narrower.
pub fn may_change(file_path: &str, text: &str) -> bool {
    (flow_path(file_path) && has_flow_pragma(&head_units(text)))
        || export_type_star_hint(text.as_bytes())
        || variance_hint(text.as_bytes())
}

/// The hook on a whole file's text: the units it writes, or `None` for the
/// text as it is.
pub fn pre_parse(file_path: &str, text: &str) -> Option<Vec<u16>> {
    let flow = flow_path(file_path) && has_flow_pragma(&head_units(text));
    if !flow && !export_type_star_hint(text.as_bytes()) && !variance_hint(text.as_bytes()) {
        return None;
    }
    compose_owned(units_of(text), (!file_path.is_empty()).then_some(file_path))
}

/// `blankVarianceAnnotations(blankExportTypeStar(blankFlowSyntax(u, path)))`,
/// each step given the last one's output: the units it writes, or `None`
/// when no step changed `u`.
#[cfg(test)]
pub fn compose(u: &[u16], file_path: Option<&str>) -> Option<Vec<u16>> {
    compose_owned(u.to_vec(), file_path)
}

/// [`compose`] in one buffer: each step reads the last one's output and
/// writes its blanks in place (each finds its matches on the text it is
/// given before writing them: see [`export_type_star_types`] and
/// [`variance_spans`]).
fn compose_owned(mut v: Vec<u16>, file_path: Option<&str>) -> Option<Vec<u16>> {
    let mut changed = file_path.is_some_and(flow_path) && has_flow_pragma(&v) && flow_passes(&mut v);
    let types = export_type_star_types(&v);
    for &t in &types {
        v[t..t + 4].fill(SPACE);
    }
    changed |= !types.is_empty();
    let spans = variance_spans(&v);
    for &(start, end) in &spans {
        v[start..end].fill(SPACE);
    }
    changed |= !spans.is_empty();
    changed.then_some(v)
}

// --- hasFlowPragma ------------------------------------------------------------

/// `hasFlowPragma(source)` (grammars.ts) on the text's units:
///
/// ```js
/// const head = source.slice(0, 4096).replace(/^#![^\n]*\n/, '');
/// const lead = /^(?:\s*(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/))*/.exec(head)?.[0] ?? '';
/// return /@flow\b/.test(lead) && !/@noflow\b/.test(lead);
/// ```
///
/// The head is the first 4,096 units, a pair cut at the limit left with its
/// high half (which no pattern here reads as anything but a unit that is no
/// space and no word). The `#!` line goes only when a line feed ends it inside
/// the head (`^` is the start alone: no `m` flag). The lead is a run of
/// comments, each after any spaces: an iteration's `\s*` is greedy and gives
/// back nothing useful (a `/` is no space), `//` runs to the line feed or the
/// head's end, `/*` to the first `*/` after it; an iteration that matches
/// nothing (no comment after the spaces, or a block comment that never closes
/// in the head) ends the run, its spaces given back, and nothing after the
/// star can fail, so no other path is tried. `@flow\b` is looked for in the
/// lead alone: at the lead's end `\b` holds, so `// @flowx` cut by the head
/// after `@flow` is a pragma. `@noflow` holds no `@flow`.
pub fn has_flow_pragma(u: &[u16]) -> bool {
    let head = &u[..u.len().min(FLOW_HEAD)];
    let n = head.len();
    let mut start = 0;
    if starts_with_ascii(head, 0, b"#!") {
        if let Some(k) = head.iter().position(|&c| c == 0x0A) {
            start = k + 1;
        }
    }
    let mut p = start;
    let mut lead_end = start;
    loop {
        let mut q = p;
        while q < n && is_space(head[q]) {
            q += 1;
        }
        if starts_with_ascii(head, q, b"//") {
            let mut r = q + 2;
            while r < n && head[r] != 0x0A {
                r += 1;
            }
            p = r;
            lead_end = r;
            continue;
        }
        if starts_with_ascii(head, q, b"/*") {
            if let Some(c) = crate::jstext::index_of(head, b"*/", q + 2) {
                p = c + 2;
                lead_end = p;
                continue;
            }
        }
        break;
    }
    let lead = &head[start..lead_end];
    let tagged = |tag: &[u8]| -> bool {
        let mut from = 0;
        while let Some(at) = crate::jstext::index_of(lead, tag, from) {
            if is_boundary(lead, at + tag.len()) {
                return true;
            }
            from = at + 1;
        }
        false
    };
    tagged(b"@flow") && !tagged(b"@noflow")
}

// --- blankFlowSyntax ----------------------------------------------------------

/// `[\w$({[]`, the lookahead of the maybe type's `?`.
fn flow_follow(c: u16) -> bool {
    is_word(c) || matches!(c, 0x24 | 0x28 | 0x7B | 0x5B)
}

/// `blankFlowSyntax(source, filePath)`: for a path of `/\.(?:jsx?|mjs|cjs)$/`
/// and a text with the Flow pragma, six `replace` calls in a row, each with
/// the `g` flag over the last one's output. `None` when the path or the
/// pragma test fails, or nothing was blanked.
///
/// Each pass is run over one buffer in place, which is the same as over a
/// copy: a pass scans left to right, writes only inside its own matches, and
/// reads behind a match start only for `\b` (passes 4 and 5), where the unit
/// read cannot have been written by the pass (a pass-4 match ends with a
/// `typeof` that `\b` leaves a non-word unit after, so the next match, which
/// starts with `i`, cannot start there; a pass-5 match is followed by a
/// space). Each pass resumes after its match, as `replace` does: it never
/// rescans what it wrote.
pub fn blank_flow_syntax(u: &[u16], file_path: Option<&str>) -> Option<Vec<u16>> {
    if !file_path.is_some_and(flow_path) || !has_flow_pragma(u) {
        return None;
    }
    let mut v = u.to_vec();
    flow_passes(&mut v).then_some(v)
}

/// The six passes of [`blank_flow_syntax`] on `v`, in place: whether any
/// wrote.
fn flow_passes(v: &mut [u16]) -> bool {
    let n = v.len();
    let mut changed = false;
    // Each pass jumps to the next unit its pattern can start with
    // ([`next_unit`]): the positions in between cannot start a match.
    // 1. `/\{\|/g` -> `{ `.
    let mut i = 0;
    while let Some(k) = next_unit(v, i, |c| c == b'{' as u16) {
        if v.get(k + 1) == Some(&(b'|' as u16)) {
            v[k + 1] = SPACE;
            changed = true;
            i = k + 2;
        } else {
            i = k + 1;
        }
    }
    // 2. `/\|\}/g` -> ` }`.
    let mut i = 0;
    while let Some(k) = next_unit(v, i, |c| c == b'|' as u16) {
        if v.get(k + 1) == Some(&(b'}' as u16)) {
            v[k] = SPACE;
            changed = true;
            i = k + 2;
        } else {
            i = k + 1;
        }
    }
    // 3. `/([:<,]\s*)\?(?=[\w$({[])/g` -> `$1 `: the `?` alone is blanked.
    // `\s*` is greedy and a `?` is no space, so fewer spaces never put the
    // `?` elsewhere: a match is `[:<,]`, the whole run of spaces after it, a
    // `?`, and a unit of the lookahead's class after that (not consumed).
    let mut i = 0;
    while let Some(k) = next_unit(v, i, |c| matches!(c, 0x3A | 0x3C | 0x2C)) {
        let j = skip_spaces(&*v, k + 1);
        if j + 1 < n && v[j] == b'?' as u16 && flow_follow(v[j + 1]) {
            v[j] = SPACE;
            changed = true;
            i = j + 1;
        } else {
            i = k + 1;
        }
    }
    // 4. `/\bimport\s+typeof\b/g` -> `import` and a space for each other unit.
    // `\s+` is greedy and `t` is no space: the run of spaces is all of it.
    // Found from its `m`, the one `m` of `import` (a match's start is one
    // unit before it).
    let mut i = 1;
    while let Some(m) = next_unit(v, i, |c| c == b'm' as u16) {
        let k = m - 1;
        i = m + 1;
        if starts_with_ascii(v, k, b"import") && is_boundary(v, k) {
            let j = skip_spaces(&*v, k + 6);
            if j > k + 6 && starts_with_ascii(v, j, b"typeof") && is_boundary(v, j + 6) {
                for x in &mut v[k + 6..j + 6] {
                    *x = SPACE;
                }
                changed = true;
                i = j + 7;
            }
        }
    }
    // 5. `/\bopaque(?=\s+type\b)/g` -> six spaces.
    // Found from its `q`, the one `q` of `opaque`, three units in.
    let mut i = 3;
    while let Some(q) = next_unit(v, i, |c| c == b'q' as u16) {
        let k = q - 3;
        i = q + 1;
        if starts_with_ascii(v, k, b"opaque") && is_boundary(v, k) {
            let j = skip_spaces(&*v, k + 6);
            if j > k + 6 && starts_with_ascii(v, j, b"type") && is_boundary(v, j + 4) {
                for x in &mut v[k..k + 6] {
                    *x = SPACE;
                }
                changed = true;
                i = k + 6 + 3;
            }
        }
    }
    // 6. `/\.\.\.(?=\s*[},])/g` -> three spaces. A `.` is no space, so the
    // lookahead's greedy `\s*` is the whole run; a failed start is retried
    // one unit on (`....}` blanks its last three dots).
    let mut i = 0;
    while let Some(k) = next_unit(v, i, |c| c == b'.' as u16) {
        i = k + 1;
        if starts_with_ascii(v, k, b"...") {
            let j = skip_spaces(&*v, k + 3);
            if j < n && (v[j] == b'}' as u16 || v[j] == b',' as u16) {
                for x in &mut v[k..k + 3] {
                    *x = SPACE;
                }
                changed = true;
                i = k + 3;
            }
        }
    }
    changed
}

/// The first `k >= from` whose unit `first` accepts: where a pass's pattern
/// may start next (each of `blankFlowSyntax`'s patterns starts with a fixed
/// unit or class, so no position before it can start a match).
#[inline]
fn next_unit(v: &[u16], from: usize, first: impl Fn(u16) -> bool) -> Option<usize> {
    super::find_first(v.get(from..)?, first).map(|k| from + k)
}

// --- blankExportTypeStar ------------------------------------------------------

/// `EXPORT_TYPE_STAR_HINT.test(source)`: `/export\s+type\s*\*/`, anywhere.
/// Both runs of spaces are greedy and are followed by a unit that is no
/// space (`t`, `*`), so each is the whole run; `export` holds one `x`, so a
/// match is found from each `x` that stands second in `export`. On units or
/// on bytes ([`Seq`]).
pub fn export_type_star_hint<S: Seq + ?Sized>(s: &S) -> bool {
    let mut from = 1;
    while let Some(x) = s.find_ascii(b'x', from) {
        from = x + 1;
        let at = x - 1;
        if !s.has_ascii(at, b"export") {
            continue;
        }
        let j = skip_spaces(s, at + 6);
        if j == at + 6 || !s.has_ascii(j, b"type") {
            continue;
        }
        let k = skip_spaces(s, j + 4);
        if s.ascii_at(k) == Some(b'*') {
            return true;
        }
    }
    false
}

/// `EXPORT_TYPE_STAR` from `g` on, past the statement start: `[ \t]*export
/// \s+type(?=\s*\*\s*(?:from|as)\b)`. Where `type` starts, or `None`. Each
/// run is greedy and followed by a unit outside its class, so it is the
/// whole run; `from\b` failing leaves `as`, which cannot start where `from`
/// does.
fn export_type_star_rest(u: &[u16], g: usize) -> Option<usize> {
    let n = u.len();
    let mut k = g;
    while k < n && (u[k] == b' ' as u16 || u[k] == b'\t' as u16) {
        k += 1;
    }
    if !starts_with_ascii(u, k, b"export") {
        return None;
    }
    let j = skip_spaces(u, k + 6);
    if j == k + 6 || !starts_with_ascii(u, j, b"type") {
        return None;
    }
    let a = skip_spaces(u, j + 4);
    if u.get(a) != Some(&(b'*' as u16)) {
        return None;
    }
    let b = skip_spaces(u, a + 1);
    let word = (starts_with_ascii(u, b, b"from") && is_boundary(u, b + 4)) || (starts_with_ascii(u, b, b"as") && is_boundary(u, b + 2));
    word.then_some(j)
}

/// The statement starts of `(^|[;{}]|\*\/)` at `i` under the `m` flag, in the
/// alternation's order: where the rest of the pattern is tried from. `^`
/// holds at the text's start and after a line terminator. At most one of the
/// three leads to a match: after `^` the rest must start with `export` or a
/// space or tab at `i`, which `;`, `{`, `}` and `*` are not.
fn statement_starts(u: &[u16], i: usize) -> impl Iterator<Item = usize> {
    debug_assert!(may_start_statement(u, i));
    let line_start = i == 0 || is_line_terminator(u[i - 1]);
    let punct = u.get(i).is_some_and(|&c| matches!(c, 0x3B | 0x7B | 0x7D));
    let comment_end = starts_with_ascii(u, i, b"*/");
    [line_start.then_some(i), punct.then_some(i + 1), comment_end.then_some(i + 2)].into_iter().flatten()
}

/// Whether any statement start of [`statement_starts`] holds at `i`: the
/// test made at every unit before the alternatives are tried.
#[inline]
fn may_start_statement(u: &[u16], i: usize) -> bool {
    i == 0 || is_line_terminator(u[i - 1]) || matches!(u[i], 0x3B | 0x7B | 0x7D | 0x2A)
}

/// `blankExportTypeStar(source)`: when the hint holds,
/// `source.replace(EXPORT_TYPE_STAR, '$1$2    ')` with
/// `/(^|[;{}]|\*\/)([ \t]*export\s+)type(?=\s*\*\s*(?:from|as)\b)/gm`: the
/// `type` of each match blanked. Positions are tried left to right, each with
/// its statement starts ([`statement_starts`]); after a match the search goes
/// on after its `type`. `None` when the hint fails or nothing matched.
pub fn blank_export_type_star(u: &[u16]) -> Option<Vec<u16>> {
    let types = export_type_star_types(u);
    if types.is_empty() {
        return None;
    }
    let mut v = u.to_vec();
    for &t in &types {
        v[t..t + 4].fill(SPACE);
    }
    Some(v)
}

/// Where each `type` [`blank_export_type_star`] blanks starts, in order
/// (none when the hint fails). Found on the text as given, which is what
/// `replace` matches against; writing them as they are found would change
/// nothing a later match reads (a match ends with `type` and the search goes
/// on after it, a statement start reads the unit before it, which a blanked
/// `type`'s `e` and a space are alike no line terminator of).
fn export_type_star_types(u: &[u16]) -> Vec<usize> {
    let mut types = Vec::new();
    if !export_type_star_hint(u) {
        return types;
    }
    let n = u.len();
    let mut i = 0;
    while i < n {
        if !may_start_statement(u, i) {
            i += 1;
            continue;
        }
        if let Some(t) = statement_starts(u, i).find_map(|g| export_type_star_rest(u, g)) {
            types.push(t);
            i = t + 4;
        } else {
            i += 1;
        }
    }
    types
}

/// `blanksExportTypeStar(source)`: `EXPORT_TYPE_STAR_HINT.test(source) &&
/// blankExportTypeStar(source) !== source`. Every match blanks a `type`, so
/// the text changes exactly when something matched.
pub fn blanks_export_type_star(u: &[u16]) -> bool {
    blank_export_type_star(u).is_some()
}

/// [`blanks_export_type_star`] of a text as written, its hint read on the
/// bytes first.
pub fn blanks_export_type_star_str(text: &str) -> bool {
    export_type_star_hint(text.as_bytes()) && blanks_export_type_star(&units_of(text))
}

// --- blankVarianceAnnotations -------------------------------------------------

/// `[A-Za-z_$]`.
fn name_start(c: u16) -> bool {
    matches!(c, 0x41..=0x5A | 0x61..=0x7A | 0x5F | 0x24)
}

/// `[\w$]`.
fn name_part(c: u16) -> bool {
    is_word(c) || c == 0x24
}

/// `VARIANCE_HINT.test(source)`: `/[<,]\s*(?:const\s+)?(?:in|out)\s+[A-Za-z_$]/`.
/// From each `<` and `,`: the run of spaces is greedy and `c`, `i` and `o`
/// are no spaces, so it is the whole run; `(?:const\s+)?` is tried first and
/// then left out; `in` and `out` start differently; `\s+` is the whole run,
/// a name's first unit no space. On units or on bytes ([`Seq`]).
pub fn variance_hint<S: Seq + ?Sized>(s: &S) -> bool {
    let modifier_at = |j: usize| -> bool {
        for word in [&b"in"[..], &b"out"[..]] {
            if s.has_ascii(j, word) {
                let k = skip_spaces(s, j + word.len());
                if k > j + word.len() && s.ascii_at(k).is_some_and(|b| name_start(u16::from(b))) {
                    return true;
                }
            }
        }
        false
    };
    let mut from = 0;
    while let Some(i) = s.find_either(b'<', b',', from) {
        from = i + 1;
        let j = skip_spaces(s, i + 1);
        if s.has_ascii(j, b"const") {
            let k = skip_spaces(s, j + 5);
            if k > j + 5 && modifier_at(k) {
                return true;
            }
        }
        if modifier_at(j) {
            return true;
        }
    }
    false
}

/// `VARIANCE_HEAD` from `g` on, past the statement start:
/// `[ \t]*(?:(?:export|default|declare|abstract|async)\s+)*(?:interface|class|
/// type|function\*?)\s+[A-Za-z_$][\w$]*\s*<`. Where the match ends (after its
/// `<`), or `None`.
///
/// No backtracking finds another match: each run is greedy and followed by a
/// unit outside its class (a letter after spaces, a space or `<` after a
/// name); at a place at most one modifier word and one keyword is spelled
/// (they part at their first two letters); the star of modifiers stops at the
/// first word that is no modifier with spaces after it, and taking fewer
/// would ask a modifier to be the keyword, which none is. `function\*?`
/// takes the `*` first; without it `\s+` would meet the `*`.
fn variance_head_rest(u: &[u16], g: usize) -> Option<usize> {
    let n = u.len();
    let mut k = g;
    while k < n && (u[k] == b' ' as u16 || u[k] == b'\t' as u16) {
        k += 1;
    }
    'modifiers: loop {
        for word in [&b"export"[..], &b"default"[..], &b"declare"[..], &b"abstract"[..], &b"async"[..]] {
            if starts_with_ascii(u, k, word) {
                let j = skip_spaces(u, k + word.len());
                if j > k + word.len() {
                    k = j;
                    continue 'modifiers;
                }
                break 'modifiers;
            }
        }
        break;
    }
    let keyword_end = if starts_with_ascii(u, k, b"interface") {
        k + 9
    } else if starts_with_ascii(u, k, b"class") {
        k + 5
    } else if starts_with_ascii(u, k, b"type") {
        k + 4
    } else if starts_with_ascii(u, k, b"function") {
        if u.get(k + 8) == Some(&(b'*' as u16)) {
            k + 9
        } else {
            k + 8
        }
    } else {
        return None;
    };
    let j = skip_spaces(u, keyword_end);
    if j == keyword_end || !u.get(j).is_some_and(|&c| name_start(c)) {
        return None;
    }
    let mut m = j + 1;
    while m < n && name_part(u[m]) {
        m += 1;
    }
    let s = skip_spaces(u, m);
    (u.get(s) == Some(&(b'<' as u16))).then_some(s + 1)
}

/// What `collectVarianceWords` looks up again and again, found once: the line
/// feeds (`indexOf('\n', i)`) and the comment ends (`indexOf('*/', i)`). The
/// reference searches the whole text from each comment in a list, which on a
/// text with many heads and no line feed is a scan per head.
struct Ends {
    newlines: Occurrences,
    comment_ends: Occurrences,
}

/// `blankVarianceAnnotations(source)`: when `VARIANCE_HINT` holds, every
/// match of `VARIANCE_HEAD` (the `gm` pattern's `exec` loop: each search
/// starts where the last match ended, positions tried left to right with
/// their statement starts) has its type parameter list read from the match's
/// end (`collectVarianceWords`), and the `in` and `out` words it records are
/// blanked: sorted by start (a stable sort, as V8's), a span that starts
/// before the last one written ended skipped whole. `None` when the hint
/// fails or nothing was recorded.
pub fn blank_variance_annotations(u: &[u16]) -> Option<Vec<u16>> {
    let spans = variance_spans(u);
    if spans.is_empty() {
        return None;
    }
    let mut v = u.to_vec();
    for &(start, end) in &spans {
        v[start..end].fill(SPACE);
    }
    Some(v)
}

/// The spans [`blank_variance_annotations`] blanks, in order, none
/// overlapping (none when the hint fails): every span is collected from the
/// text as given before any is written, as the reference does.
fn variance_spans(u: &[u16]) -> Vec<(usize, usize)> {
    if !variance_hint(u) {
        return Vec::new();
    }
    let n = u.len();
    let mut ends: Option<Ends> = None;
    let mut blanks: Vec<(usize, usize)> = Vec::new();
    let mut i = 0;
    while i < n {
        if !may_start_statement(u, i) {
            i += 1;
            continue;
        }
        if let Some(end) = statement_starts(u, i).find_map(|g| variance_head_rest(u, g)) {
            let ends = ends.get_or_insert_with(|| Ends { newlines: Occurrences::of(u, b"\n"), comment_ends: Occurrences::of(u, b"*/") });
            collect_variance_words(u, end, &mut blanks, ends);
            i = end;
        } else {
            i += 1;
        }
    }
    blanks.sort_by_key(|b| b.0);
    let mut spans = Vec::with_capacity(blanks.len());
    let mut at = 0;
    for (start, end) in blanks {
        if start < at {
            continue;
        }
        spans.push((start, end));
        at = end;
    }
    spans
}

/// `collectVarianceWords(source, from, blanks)`: the list that opens just
/// before `from`, read to its closing `>` (a `>` after `=` is an arrow's), to
/// a stray closer or a `;` outside brackets, or to [`MAX_TYPE_PARAMETERS_SPAN`]
/// units past `from`. Spaces, tabs, CR and LF are stepped over (no other
/// space: a no-break space is a unit like any), a `//` comment to the next
/// line feed anywhere in the text, a `/*` comment past the next `*/` after
/// it; a parameter's words are read where one starts (the first unit that is
/// no space or comment, at the list's start and after a `,` at depth one);
/// a string is stepped over to its quote, a `\` taking the unit after it.
/// Every read the reference makes past the span (a comment's end, a string's
/// quote two units on, a word) is made the same.
fn collect_variance_words(u: &[u16], from: usize, blanks: &mut Vec<(usize, usize)>, ends: &Ends) {
    let n = u.len();
    let end = n.min(from + MAX_TYPE_PARAMETERS_SPAN);
    let mut angle = 1i64;
    let mut other = 0i64;
    let mut at_parameter = true;
    let mut i = from;
    while i < end && angle > 0 {
        let ch = u[i];
        if matches!(ch, 0x20 | 0x09 | 0x0A | 0x0D) {
            i += 1;
            continue;
        }
        if ch == b'/' as u16 && u.get(i + 1) == Some(&(b'/' as u16)) {
            i = ends.newlines.next(i).map_or(end, |eol| eol + 1);
            continue;
        }
        if ch == b'/' as u16 && u.get(i + 1) == Some(&(b'*' as u16)) {
            i = ends.comment_ends.next(i + 2).map_or(end, |close| close + 2);
            continue;
        }
        if at_parameter {
            at_parameter = false;
            i = variance_words_of_parameter(u, i, end, blanks);
            continue;
        }
        if matches!(ch, 0x22 | 0x27 | 0x60) {
            let mut j = i + 1;
            while j < end && u[j] != ch {
                j += if u[j] == b'\\' as u16 { 2 } else { 1 };
            }
            i = j + 1;
            continue;
        }
        match ch {
            0x28 | 0x5B | 0x7B => other += 1,
            0x29 | 0x5D | 0x7D => {
                if other == 0 {
                    return;
                }
                other -= 1;
            }
            _ if other == 0 => {
                if ch == b';' as u16 {
                    return;
                }
                if ch == b'<' as u16 {
                    angle += 1;
                } else if ch == b'>' as u16 && u[i - 1] != b'=' as u16 {
                    angle -= 1;
                } else if ch == b',' as u16 && angle == 1 {
                    at_parameter = true;
                }
            }
            _ => {}
        }
        i += 1;
    }
}

/// `varianceWordsOfParameter(source, at, end, blanks)`: the words a type
/// parameter starts with at `at` (`TYPE_PARAMETER_WORD`, `/[A-Za-z_$][\w$]*/y`,
/// matched at the position against the whole text, so a word may run past
/// `end`), each after a run of spaces (`\s`, one unit at a time, up to
/// `end`); `extends` after a word ends them. Every `in` and `out` but the
/// last word (the name) is recorded. Where the last word ends, or `at`.
fn variance_words_of_parameter(u: &[u16], at: usize, end: usize, blanks: &mut Vec<(usize, usize)>) -> usize {
    let n = u.len();
    let mut words: Vec<(usize, usize)> = Vec::new();
    let mut i = at;
    while i < end {
        if !(i < n && name_start(u[i])) {
            break;
        }
        let mut e = i + 1;
        while e < n && name_part(u[e]) {
            e += 1;
        }
        if !words.is_empty() && starts_with_ascii(u, i, b"extends") && e == i + 7 {
            break;
        }
        words.push((i, e));
        i = e;
        let mut next = i;
        while next < end && is_space(u[next]) {
            next += 1;
        }
        if next == i {
            break;
        }
        i = next;
    }
    let Some(&(_, last_end)) = words.last() else { return at };
    for &(s, e) in &words[..words.len() - 1] {
        let word = &u[s..e];
        if word == [0x69, 0x6E] || word == [0x6F, 0x75, 0x74] {
            blanks.push((s, e));
        }
    }
    last_end
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn s(units: Option<Vec<u16>>, input: &str) -> String {
        match units {
            Some(v) => String::from_utf16(&v).unwrap(),
            None => input.to_string(),
        }
    }

    fn flow(text: &str) -> String {
        s(blank_flow_syntax(&u(text), Some("a.js")), text)
    }
    fn star(text: &str) -> String {
        s(blank_export_type_star(&u(text)), text)
    }
    fn variance(text: &str) -> String {
        s(blank_variance_annotations(&u(text)), text)
    }

    #[test]
    fn the_flow_path_is_the_references() {
        for p in ["a.js", "a.jsx", "a.mjs", "a.cjs", "dir.ts/a.js"] {
            assert!(flow_path(p), "{p}");
        }
        for p in ["a.JS", "a.ts", "a.tsx", "a.cjsx", "a.js.map", "a.js\n", "", "js", ".js "] {
            assert!(!flow_path(p), "{p}");
        }
    }

    #[test]
    fn the_pragma_is_read_in_the_leading_comments_of_the_head() {
        let yes = [
            "// @flow\n",
            "/* @flow */",
            "/**\n * @flow strict\n */\nx",
            "\u{FEFF}// @flow",
            "  \n\t// a\n/* b */ // @flow",
            "#!/usr/bin/env node\n// @flow\n",
            "// @flow\n// @noflowx",
            "\u{2028}\u{A0}// @flow",
            "/*@flow*/",
            "// x @flow\u{85}",
        ];
        for t in yes {
            assert!(has_flow_pragma(&u(t)), "{t:?}");
        }
        let no = [
            "",
            "@flow",
            "x // @flow",
            "// @flowx",
            "// @flow_",
            "// @flow\n// @noflow",
            "/* @flow",
            "#!/usr/bin/env node // @flow",
            "\u{85}// @flow",
            "\u{200B}// @flow",
            "// @noflow @flow",
            "/* a */ x /* @flow */",
            "#! a\n#! b\n// @flow",
        ];
        for t in no {
            assert!(!has_flow_pragma(&u(t)), "{t:?}");
        }
        // A pragma past the head is not read; one cut by the head's end is.
        let pad = format!("/*{}*/", " ".repeat(FLOW_HEAD));
        assert!(!has_flow_pragma(&u(&format!("{pad}// @flow"))));
        let cut = format!("//{}@flowx", " ".repeat(FLOW_HEAD - 2 - 5));
        assert_eq!(u(&cut).len(), FLOW_HEAD + 1);
        assert!(has_flow_pragma(&u(&cut)));
        // A pair cut in half by the head is a unit that is no space.
        let pair_cut = format!("//{}@flow😀", " ".repeat(FLOW_HEAD - 2 - 5 - 1));
        assert!(has_flow_pragma(&u(&pair_cut)));
        // The shebang's line feed outside the head: the head is kept whole.
        let long_bang = format!("#!{}\n// @flow", "x".repeat(FLOW_HEAD));
        assert!(!has_flow_pragma(&u(&long_bang)));
        assert_eq!(head_units(&cut).len(), FLOW_HEAD);
        assert_eq!(head_units(&pair_cut), u(&pair_cut)[..FLOW_HEAD].to_vec());
    }

    #[test]
    fn flow_syntax_is_blanked_pass_by_pass() {
        let pragma = "// @flow\n";
        for (text, want) in [
            ("type T = {| a: ?string |};", "type T = {  a:  string  };"),
            ("{|}", "{ }"),
            ("|}{|", " }{ "),
            ("x: ?number, y: Array<?T>, z: (?string)", "x:  number, y: Array< T>, z: (?string)"),
            ("a: \n ?$x", "a: \n  $x"),
            ("a:?{}", "a: {}"),
            ("a:??x", "a:??x"),
            ("a:?", "a:?"),
            ("a:? x", "a:? x"),
            ("a:?é", "a:?é"),
            ("import typeof X from 'x'", "import        X from 'x'"),
            ("import\n\u{A0}typeof X", "import         X"),
            ("ximport typeof X", "ximport typeof X"),
            ("import typeofX", "import typeofX"),
            ("$import typeof X", "$import        X"),
            ("opaque type T = string;", "       type T = string;"),
            ("opaque  typeX", "opaque  typeX"),
            ("xopaque type", "xopaque type"),
            ("{a: T, ...}", "{a: T,    }"),
            ("{...rest}", "{...rest}"),
            ("[....]", "[....]"),
            ("{....}", "{.   }"),
            ("f(...a, ...\n,)", "f(...a,    \n,)"),
        ] {
            assert_eq!(flow(&format!("{pragma}{text}")), format!("{pragma}{want}"), "{text:?}");
        }
        // `\s` is JavaScript's in every pass: U+FEFF, U+2028 and a no-break space
        // are spaces, U+0085 and U+200B are not.
        for (text, want) in [
            ("a:\u{FEFF}\u{2028}?x", "a:\u{FEFF}\u{2028} x"),
            ("a:\u{85}?x", "a:\u{85}?x"),
            ("import\u{2029}typeof X", "import        X"),
            ("import\u{200B}typeof X", "import\u{200B}typeof X"),
            ("opaque\u{A0}type T", "      \u{A0}type T"),
            ("{a, ...\u{3000}}", "{a,    \u{3000}}"),
            ("{a, ...\u{85}}", "{a, ...\u{85}}"),
        ] {
            assert_eq!(flow(&format!("{pragma}{text}")), format!("{pragma}{want}"), "{text:?}");
        }
        assert_eq!(blank_flow_syntax(&[], Some("a.js")), None);
        assert!(!has_flow_pragma(&[]));
        assert_eq!(blank_export_type_star(&[]), None);
        assert_eq!(blank_variance_annotations(&[]), None);
        // Without the pragma, or under another path, nothing.
        assert_eq!(blank_flow_syntax(&u("type T = {| a: 1 |}"), Some("a.js")), None);
        assert_eq!(blank_flow_syntax(&u("// @flow\ntype T = {| a: 1 |}"), Some("a.ts")), None);
        assert_eq!(blank_flow_syntax(&u("// @flow\ntype T = {| a: 1 |}"), None), None);
        assert_eq!(blank_flow_syntax(&u("// @flow\nconst a = 1;"), Some("a.js")), None);
    }

    #[test]
    fn export_type_star_is_blanked_at_a_statement_start() {
        for (text, want) in [
            ("export type * from './a';", "export      * from './a';"),
            ("export type * as ns from './a';", "export      * as ns from './a';"),
            ("  export\ttype\n*\nfrom'./a'", "  export\t    \n*\nfrom'./a'"),
            ("a;export type*from'x'", "a;export     *from'x'"),
            ("{export type * from 'x'}", "{export      * from 'x'}"),
            ("}\t export type * from 'x'", "}\t export      * from 'x'"),
            ("/* c */export type * from 'x'", "/* c */export      * from 'x'"),
            ("x\rexport type * from 'x'", "x\rexport      * from 'x'"),
            ("x\u{2028}export type * from 'x'", "x\u{2028}export      * from 'x'"),
            ("x\u{2029}export type * from 'x'", "x\u{2029}export      * from 'x'"),
            ("x\u{85}export type * from 'x'", "x\u{85}export type * from 'x'"),
            ("x\u{A0}export type * from 'x'", "x\u{A0}export type * from 'x'"),
            ("x export type * from 'x'", "x export type * from 'x'"),
            ("// export type * from 'x'", "// export type * from 'x'"),
            ("'export type * from'", "'export type * from'"),
            ("export type * fromx 'x'", "export type * fromx 'x'"),
            ("export type * asx", "export type * asx"),
            ("export type * as", "export      * as"),
            ("export type *from", "export      *from"),
            ("export type T = 1;", "export type T = 1;"),
            ("exporttype * from 'x'", "exporttype * from 'x'"),
            ("export type * from 'a'; export type * from 'b'", "export      * from 'a'; export      * from 'b'"),
            ("export \u{FEFF}type \u{3000}* \u{2028}from 'x'", "export \u{FEFF}     \u{3000}* \u{2028}from 'x'"),
            ("", ""),
        ] {
            assert_eq!(star(text), want, "{text:?}");
            assert_eq!(blanks_export_type_star(&u(text)), text != want, "{text:?}");
        }
        assert!(export_type_star_hint(u("x export type * y").as_slice()));
        assert!(export_type_star_hint("x export type * y".as_bytes()));
        assert!(export_type_star_hint("export\u{A0}type\u{3000}*".as_bytes()));
        assert!(!export_type_star_hint("exporttype *".as_bytes()));
        assert!(!export_type_star_hint("export\u{200B}type *".as_bytes()));
    }

    #[test]
    fn variance_words_are_blanked_in_a_declarations_type_parameters() {
        for (text, want) in [
            ("interface E<out A, in B> {}", "interface E<    A,    B> {}"),
            ("class Box<in out T> {}", "class Box<       T> {}"),
            ("type S<const in T> = T;", "type S<const    T> = T;"),
            ("type S<in out> = 1;", "type S<   out> = 1;"),
            ("export declare abstract class C<in T> {}", "export declare abstract class C<   T> {}"),
            ("export default class C<out T> {}", "export default class C<    T> {}"),
            ("async function* g<in T>() {}", "async function* g<   T>() {}"),
            ("function f<out T>() {}", "function f<    T>() {}"),
            ("interface I<T extends Record<string, (x: [a, b]) => {}>, in U> {}", "interface I<T extends Record<string, (x: [a, b]) => {}>,    U> {}"),
            ("type F<T = \"a>,b\", in U> = 1", "type F<T = \"a>,b\",    U> = 1"),
            // No hint: `<in /` and `, // d\n out U` are no `[<,]\s*(in|out)\s+[A-Za-z_$]`.
            ("type F<in /* c */ T, // d\n out U> = 1", "type F<in /* c */ T, // d\n out U> = 1"),
            ("type F<in /* c */ T, out U> = 1", "type F<in /* c */ T,     U> = 1"),
            ("type F<in T, // d\n out U> = 1", "type F<   T, // d\n     U> = 1"),
            ("type F<in\u{A0}T> = 1", "type F<  \u{A0}T> = 1"),
            ("type F<in extends T> = 1", "type F<in extends T> = 1"),
            ("type F<out in extends T> = 1", "type F<    in extends T> = 1"),
            ("x = a < in b, c > d; // in out", "x = a < in b, c > d; // in out"),
            ("const s = 'class A<in T>';", "const s = 'class A<in T>';"),
            ("f(a, in b)", "f(a, in b)"),
            ("type X<A>=<in B>() => B", "type X<A>=<in B>() => B"),
            ("type X<T = () => 1, in U> = 1", "type X<T = () => 1,    U> = 1"),
            ("type X<T; in U> = 1", "type X<T; in U> = 1"),
            ("type X<T) in U> = 1", "type X<T) in U> = 1"),
            ("class A <in T>{}", "class A <   T>{}"),
            ("classA<in T>", "classA<in T>"),
            ("", ""),
        ] {
            assert_eq!(variance(text), want, "{text:?}");
        }
        // A list past the span: the words after 8,000 units are not read.
        let long = format!("type X<{} in T> = 1", "A, ".repeat(3000));
        assert_eq!(variance(&long), long);
        let near = format!("type X<{}in T, in U> = 1", "A,".repeat(3990));
        let got = variance(&near);
        assert_ne!(got, near);
        // A word that runs past the span is read whole.
        assert!(variance_hint(u("<in T").as_slice()));
        assert!(variance_hint("<const\u{A0}in\u{3000}$".as_bytes()));
        assert!(!variance_hint("<constin T".as_bytes()));
        assert!(!variance_hint("<in\u{200B}T".as_bytes()));
    }

    #[test]
    fn the_cheap_test_is_never_narrower_than_the_hook() {
        for (path, text) in [
            ("a.ts", "export type * from 'x'"),
            ("a.ts", "class A<in T> {}"),
            ("a.js", "// @flow\nconst a: ?string = 1;"),
            ("a.ts", "// @flow\nconst a: ?string = 1;"),
            ("a.ts", "f(a, in b)"),
            ("a.ts", "let a = 1;"),
        ] {
            let changes = compose(&u(text), Some(path)).is_some();
            assert!(!changes || may_change(path, text), "{path} {text:?}");
            assert_eq!(pre_parse(path, text).is_some(), changes, "{path} {text:?}");
        }
        assert!(!may_change("a.ts", "let a = 1; // in out <export type"));
    }
}
