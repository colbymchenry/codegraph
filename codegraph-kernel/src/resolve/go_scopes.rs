//! The Go source functions of `name-matcher.ts` (src/resolution/): `blankGoCode`, which blanks
//! a Go text's comments and the contents of its strings and runes so that a pattern run over
//! the text sees only code; `goClosing`, which finds the bracket that closes the one at an
//! offset; and `goParamNames` and `goSignature`, which read a parameter list's names and a
//! `func`'s parameter lists and body; and the scope index `readGoScopes` builds of a text: its
//! braces, its `:=` declarations, its `var` and `const` declarations and its `func` parameters;
//! the reading of a block and a statement (`goBlockAt`, `goStatementEnd`, `goContinuesAfterDot`,
//! `goHeaderBlocks`); the scopes of a name with the questions asked of the index (`goScopesOf`,
//! `goLocalDeclAt`, `goRedeclared`, `goLocalDeclarationAt`, and the offset `goLocalDecl` computes);
//! and the qualifier a reference is written through, the text part of `goRefQualification`
//! (`go_written_qualifier`). Ported function for function.
//!
//! A text is a slice of UTF-16 code units and every offset and length is a unit, as the
//! reference counts them; a lone surrogate is a unit like any other. Nothing here converts a
//! text to a Rust string to work on it, and no function panics on an offset past the end.
//!
//! Quirks kept, each one the reference's: a single quote inside a word starts a rune; a string
//! or a rune ends at a line feed; a `/` that starts no comment is skipped by one unit only; a
//! raw string runs to the next backtick with no escape; an unclosed comment or string runs to
//! the end of the text; a closing bracket with no opener drives the depth below zero and the
//! scan goes on; `goClosing` from an offset at or past the end answers the length.

use crate::jstext::{is_ascii_letter, is_space, is_word, trim};
use std::time::Instant;

/// `s.slice(a, b)` of a text: both ends clamped to its length, and empty when `a >= b`.
fn sl(code: &[u16], a: usize, b: usize) -> &[u16] {
    let n = code.len();
    let (a, b) = (a.min(n), b.min(n));
    if a >= b {
        &code[0..0]
    } else {
        &code[a..b]
    }
}

/// `blankGoCode(src)`: the text with its comments and the contents of its strings, raw strings
/// and runes turned into spaces. A line feed stays, and so does every offset.
///
/// The reference finds each `/`, `"`, `'` or backtick with a global regex and blanks the span
/// the match opens; this walks the same units in the same order, so it answers the same text
/// and does no work twice (the reference looks for the next line feed from every span it blanks,
/// which is quadratic on one long line of many strings).
pub fn blank_go_code(src: &[u16]) -> Vec<u16> {
    const SLASH: u16 = 47;
    const DQUOTE: u16 = 34;
    const SQUOTE: u16 = 39;
    const BACKTICK: u16 = 96;
    const STAR: u16 = 42;
    const NEWLINE: u16 = 10;
    const BACKSLASH: u16 = 92;
    const SPACE: u16 = 32;

    let len = src.len();
    let mut out = src.to_vec();
    // Blank `[from, to)`: every unit that is not a line feed becomes a space. `from <= to <= len`
    // at every call below.
    let blank = |out: &mut Vec<u16>, from: usize, to: usize| {
        for u in &mut out[from..to] {
            if *u != NEWLINE {
                *u = SPACE;
            }
        }
    };
    let is_special = |u: u16| u == SLASH || u == DQUOTE || u == SQUOTE || u == BACKTICK;

    let mut i = 0usize;
    while i < len {
        // The next special unit at or after `i`.
        let Some(k) = (i..len).find(|&k| is_special(src[k])) else {
            break;
        };
        let c = src[k];
        if c == SLASH {
            let d = src.get(k + 1).copied();
            if d == Some(SLASH) {
                // `//`: to the next line feed, or the end.
                let end = (k..len).find(|&j| src[j] == NEWLINE).unwrap_or(len);
                blank(&mut out, k, end);
                i = end;
            } else if d == Some(STAR) {
                // `/*`: to the next `*/` after the opener, or the end.
                let end = (k + 2..len.saturating_sub(1))
                    .find(|&j| src[j] == STAR && src[j + 1] == SLASH)
                    .map_or(len, |e| e + 2);
                blank(&mut out, k, end);
                i = end;
            } else {
                i = k + 1;
            }
        } else if c == BACKTICK {
            // A raw string: its contents, to the next backtick, or the end.
            let end = (k + 1..len).find(|&j| src[j] == BACKTICK).unwrap_or(len);
            blank(&mut out, k + 1, end);
            i = end + 1;
        } else {
            // A string or a rune: its contents to the closing quote, a line feed or the end; a
            // backslash skips the unit after it.
            let mut j = k + 1;
            while j < len {
                let d = src[j];
                if d == BACKSLASH {
                    j += 2;
                    continue;
                }
                if d == c || d == NEWLINE {
                    break;
                }
                j += 1;
            }
            let end = j.min(len);
            blank(&mut out, k + 1, end);
            i = end + 1;
        }
    }
    out
}

/// `goClosing(code, at)`: the offset of the bracket that closes the one at `at`, or the length
/// of `code` when none does. An opener adds one to the depth, a closer takes one away, and the
/// closer that brings the depth to zero answers. A closer met first takes the depth below zero
/// and the scan goes on (the reference does the same).
pub fn go_closing(code: &[u16], at: usize) -> usize {
    let mut depth: i64 = 0;
    for i in at..code.len() {
        match code[i] {
            40 | 91 | 123 => depth += 1, // ( [ {
            41 | 93 | 125 => {
                // ) ] }
                depth -= 1;
                if depth == 0 {
                    return i;
                }
            }
            _ => {}
        }
    }
    code.len()
}

/// The Go type keywords (the reference's `GO_TYPE_KEYWORDS`).
const GO_TYPE_KEYWORDS: [&str; 5] = ["chan", "func", "interface", "map", "struct"];

/// Whether a text is one of `GO_TYPE_KEYWORDS`: its units are compared with the ASCII bytes.
fn is_type_keyword(name: &[u16]) -> bool {
    GO_TYPE_KEYWORDS.iter().any(|k| {
        k.len() == name.len() && k.bytes().zip(name.iter()).all(|(b, &u)| u == u16::from(b))
    })
}

/// Whether `text` ends with the ASCII word `word`.
fn ends_with_ascii(text: &[u16], word: &str) -> bool {
    let w = word.as_bytes();
    text.len() >= w.len()
        && text[text.len() - w.len()..].iter().zip(w).all(|(&u, &b)| u == u16::from(b))
}

/// `[A-Za-z_]`.
fn is_ident_start(u: u16) -> bool {
    is_ascii_letter(u) || u == 95
}

/// The first index at or after `k` whose unit `pred` rejects (the length when none does).
fn skip_while(units: &[u16], mut k: usize, pred: impl Fn(u16) -> bool) -> usize {
    while k < units.len() && pred(units[k]) {
        k += 1;
    }
    k
}

/// The first index at or after `k` that is not a space or a tab.
fn skip_blanks(units: &[u16], k: usize) -> usize {
    skip_while(units, k, |u| u == 32 || u == 9)
}

/// One name a Go parameter list declares: the name, its offset, and the type it is declared as.
pub struct GoParam {
    pub name: Vec<u16>,
    pub at: usize,
    pub type_text: Vec<u16>,
}

/// `goParamNames(code, from, to)`: the names a Go parameter list between `from` and `to`
/// declares, each with the type it is declared as, in the reference's order. `(a, b int, c
/// string)` declares a and b as `int` and c as `string`; `(int, pkg.T)` and `(*T, ...U)` declare
/// none.
pub fn go_param_names(code: &[u16], from: usize, to: usize) -> Vec<GoParam> {
    // The parts: the span cut at each comma that sits at depth zero.
    let mut parts: Vec<(usize, usize)> = Vec::new();
    let mut depth: i64 = 0;
    let mut start = from;
    for i in from..to {
        match code.get(i).copied() {
            Some(40) | Some(91) | Some(123) => depth += 1,
            Some(41) | Some(93) | Some(125) => depth -= 1,
            Some(44) if depth == 0 => {
                parts.push((start, i));
                start = i + 1;
            }
            _ => {}
        }
    }
    parts.push((start, to));

    let mut names: Vec<GoParam> = Vec::new();
    // Names seen with no type yet: they share the type of the next typed name.
    let mut grouped: Vec<(Vec<u16>, usize)> = Vec::new();
    for (s, e) in parts {
        let text = sl(code, s, e);
        // `/^\s*([A-Za-z_]\w*)/`
        let lead = skip_while(text, 0, is_space);
        if lead >= text.len() || !is_ident_start(text[lead]) {
            continue;
        }
        let name_end = skip_while(text, lead + 1, is_word);
        let name = &text[lead..name_end];
        if is_type_keyword(name) {
            continue;
        }
        let rest = &text[name_end..];
        // `/^\s*\.(?!\.\.)/`: `pkg.T` is a type; a variadic `args ...T` is a name.
        let dot = skip_while(rest, 0, is_space);
        if dot < rest.len()
            && rest[dot] == 46
            && !(rest.get(dot + 1) == Some(&46) && rest.get(dot + 2) == Some(&46))
        {
            continue;
        }
        let at = s + lead;
        // `/^\s*$/`: a name with nothing after it waits for its type.
        if skip_while(rest, 0, is_space) == rest.len() {
            grouped.push((name.to_vec(), at));
            continue;
        }
        let type_text = trim(rest).to_vec();
        for (n, a) in grouped.drain(..) {
            names.push(GoParam { name: n, at: a, type_text: type_text.clone() });
        }
        names.push(GoParam { name: name.to_vec(), at, type_text });
    }
    // Whatever is still waiting for a type is dropped: a list with no typed name names nothing.
    names
}

/// `GoSignature`: the parenthesised parameter lists of a `func` (as the offsets inside their
/// parentheses, in order) and the offset of its body's `{`.
pub struct GoSignature {
    pub groups: Vec<(usize, usize)>,
    pub body: usize,
}

/// `goSignature(code, at)`: the parameter lists of the `func` whose keyword ends at `at` (the
/// receiver, the parameters, the results), and the offset of its body's `{`. None for a function
/// type, which has no body.
pub fn go_signature(code: &[u16], at: usize) -> Option<GoSignature> {
    let mut groups: Vec<(usize, usize)> = Vec::new();
    let mut p = skip_blanks(code, at);
    // `func Name[T any](…)`, `func (r T) Name(…)`, or a literal / type `func(…)`.
    if code.get(p).copied() != Some(40) {
        if !go_sig_name(code, &mut p) || !go_sig_group(code, &mut p, &mut groups) {
            return None;
        }
    } else {
        go_sig_group(code, &mut p, &mut groups);
        if go_sig_name(code, &mut p) && !go_sig_group(code, &mut p, &mut groups) {
            return None;
        }
    }
    if code.get(p).copied() == Some(40) {
        go_sig_group(code, &mut p, &mut groups);
    }
    // A result type up to the body; a function type ends at a `,`, `)`, `}`, `=`, `;` or the
    // line's end instead.
    let len = code.len();
    let mut depth: i64 = 0;
    while p < len {
        let c = code[p];
        match c {
            40 | 91 => depth += 1, // ( [
            41 | 93 => {
                // ) ]
                depth -= 1;
                if depth < 0 {
                    return None;
                }
            }
            123 => {
                // {
                if depth == 0 {
                    // `struct{…}` / `interface{…}` is the result type's own brace: the window of the
                    // twelve units before it, its line ends and spaces removed from its end.
                    let w = sl(code, p.saturating_sub(12), p);
                    let end = w.iter().rposition(|&u| !is_space(u)).map_or(0, |k| k + 1);
                    let t = &w[..end];
                    if ends_with_ascii(t, "struct") || ends_with_ascii(t, "interface") {
                        p = go_closing(code, p);
                    } else {
                        return Some(GoSignature { groups, body: p });
                    }
                }
            }
            10 | 44 | 59 | 61 | 125 => {
                // \n , ; = }
                if depth == 0 {
                    return None;
                }
            }
            _ => {}
        }
        p += 1;
    }
    None
}

/// The `group` of `go_signature`: a parenthesised list at `p`, its inside pushed on `groups`, and
/// `p` moved past it and the blanks after it. False when no `(` is at `p`.
fn go_sig_group(code: &[u16], p: &mut usize, groups: &mut Vec<(usize, usize)>) -> bool {
    if code.get(*p).copied() != Some(40) {
        return false;
    }
    let end = go_closing(code, *p);
    groups.push((*p + 1, end));
    *p = skip_blanks(code, end + 1);
    true
}

/// The `name` of `go_signature`: an identifier at `p`, read from a window of 128 units, that is
/// followed (after blanks, and an optional `[…]`) by a `(`. Moves `p` to that `(` and answers true;
/// answers false, and leaves `p`, when there is no such name.
fn go_sig_name(code: &[u16], p: &mut usize) -> bool {
    let window = sl(code, *p, p.saturating_add(128));
    if window.is_empty() || !is_ident_start(window[0]) {
        return false;
    }
    let n = skip_while(window, 1, is_word);
    if is_type_keyword(&window[..n]) {
        return false;
    }
    let mut q = skip_blanks(code, *p + n);
    if code.get(q).copied() == Some(91) {
        q = go_closing(code, q) + 1;
        q = skip_blanks(code, q);
    }
    if code.get(q).copied() != Some(40) {
        return false;
    }
    *p = q;
    true
}

// ---------------------------------------------------------------- the scope index

use crate::jsstring::JsMap;
use crate::jstext::is_boundary;
use std::collections::HashMap;

/// The Go predeclared calls (the reference's `GO_PREDECLARED_CALLS`: its type keywords, the
/// builtins and the predeclared types): what a `:=` calls that no function of the package is.
const GO_PREDECLARED_CALLS: [&str; 44] = [
    "chan", "func", "interface", "map", "struct", "append", "cap", "clear", "close", "complex", "copy",
    "delete", "imag", "len", "make", "max", "min", "new", "panic", "print", "println", "real", "recover",
    "any", "bool", "byte", "complex64", "complex128", "error", "float32", "float64", "int", "int8",
    "int16", "int32", "int64", "rune", "string", "uint", "uint8", "uint16", "uint32", "uint64", "uintptr",
];

/// Whether a text is one of `GO_PREDECLARED_CALLS`.
fn is_predeclared_call(name: &[u16]) -> bool {
    GO_PREDECLARED_CALLS.iter().any(|k| word_at(name, 0, k).is_some_and(|end| end == name.len()))
}

/// What a Go declaration declares, as the reference's `kind`: a `:=` in a block, in the header of an
/// `if`, `for` or `switch`, in a `case` clause, or a parameter.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GoDeclKind {
    Local,
    Header,
    Case,
    Param,
}

impl GoDeclKind {
    /// The reference's spelling of the kind.
    pub fn as_str(self) -> &'static str {
        match self {
            GoDeclKind::Local => "local",
            GoDeclKind::Header => "header",
            GoDeclKind::Case => "case",
            GoDeclKind::Param => "param",
        }
    }
}

/// Where a `:=`'s values start (the offset past the `:=`), and this name's place `k` among the `n`
/// names it declares.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GoValue {
    pub at: usize,
    pub k: usize,
    pub n: usize,
}

/// One declaration of a Go name: where the name is, what kind of declaration it is, the body it
/// belongs to (for a parameter), the type it is written with, the package or the function its value
/// comes from, and the value's place.
#[derive(Clone, Debug)]
pub struct GoDecl {
    pub at: usize,
    pub kind: GoDeclKind,
    pub body: Option<usize>,
    pub type_text: Option<Vec<u16>>,
    pub from: Option<Vec<u16>>,
    pub callee: Option<Vec<u16>>,
    pub value: Option<GoValue>,
}

/// One range where a declaration of a name holds: from `from` to `to` (units), and the position of the
/// declaration in the name's list.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GoScope {
    pub from: usize,
    pub to: usize,
    pub decl: usize,
}

/// The index `readGoScopes` builds of a Go text: its line starts, every brace as an event with the
/// innermost open brace at it (-1 for none), the pairs of braces in the order they close, the same pairs
/// as a map from the opening brace to its closing one, and the declarations of each name in the order
/// they were added. `scopes` is the memo of `goScopesOf`: a name's scopes, kept once they are computed.
/// The other memos are read on demand and kept too: `clauses` (the clause lines of each block, None until
/// a name's scopes are first computed), `finders` (a name's scopes sorted for `goLocalDeclAt`) and
/// `redeclared` (a name's scopes grouped by the block they belong to, for `goRedeclared`).
#[derive(Debug)]
pub struct GoScopeIndex {
    pub code: Vec<u16>,
    pub line_starts: Vec<usize>,
    pub events: Vec<usize>,
    pub open: Vec<i64>,
    pub close_order: Vec<(usize, usize)>,
    pub close: HashMap<usize, usize>,
    pub decls: JsMap<Vec<u16>, Vec<GoDecl>>,
    pub scopes: HashMap<Vec<u16>, Vec<GoScope>>,
    pub clauses: Option<HashMap<usize, Vec<usize>>>,
    pub finders: HashMap<Vec<u16>, GoFinder>,
    pub redeclared: HashMap<Vec<u16>, HashMap<usize, Vec<GoScope>>>,
}

/// A name's scopes as `goLocalDeclAt` asks them: sorted by `from` ascending, and of two with the same
/// `from`, the one later in the name's list first (so the earliest in list order is last of its group).
/// `ends` is a tree of maxima over the `to`s of `sorted`: `ends[size + k]` is `sorted[k]`'s `to` (minus
/// infinity past the last scope), and `ends[i]` is the larger of its two children, for `size` the least
/// power of two that is at least the count (1 for none).
#[derive(Debug)]
pub struct GoFinder {
    sorted: Vec<GoScope>,
    size: usize,
    ends: Vec<f64>,
}

/// The first `:=` at or after `from` (`code.indexOf(':=', from)`), as its offset.
fn find_short_decl(code: &[u16], from: usize) -> Option<usize> {
    let last = code.len().checked_sub(1)?;
    (from..last).find(|&k| code[k] == 58 && code[k + 1] == 61)
}

/// `[ \t]`: a space or a tab.
fn is_blank(u: u16) -> bool {
    u == 32 || u == 9
}

/// The text without its spaces and tabs at the end (`t.replace(/[ \t]+$/, '')`).
fn strip_blanks_end(t: &[u16]) -> &[u16] {
    let end = t.iter().rposition(|&u| !is_blank(u)).map_or(0, |k| k + 1);
    &t[..end]
}

/// `\d`: an ASCII digit.
fn is_digit(u: u16) -> bool {
    (48..=57).contains(&u)
}

/// Whether `units` holds the ASCII word `word` at `k`: the offset past its end when it does.
fn word_at(units: &[u16], k: usize, word: &str) -> Option<usize> {
    let end = k.checked_add(word.len())?;
    let same = end <= units.len() && word.bytes().zip(&units[k..end]).all(|(b, &u)| u == u16::from(b));
    same.then_some(end)
}

/// `[A-Za-z_]\w*` at `k`: the offset past the identifier when one starts there.
fn ident_end(units: &[u16], k: usize) -> Option<usize> {
    match units.get(k) {
        Some(&u) if is_ident_start(u) => Some(skip_while(units, k + 1, is_word)),
        _ => None,
    }
}

/// `(?:[A-Za-z_]\w*\.)?[A-Za-z_]\w*` at `k`: the offset past a name, `pkg.T` or `T`. A `.` with no
/// identifier after it is no name (the reference's pattern does not match that text either).
fn qualified_end(units: &[u16], k: usize) -> Option<usize> {
    let end = ident_end(units, k)?;
    if units.get(end) == Some(&46) {
        ident_end(units, end + 1)
    } else {
        Some(end)
    }
}

/// `/^\s*(?:\}\s*else\s+)?(?:if|for|switch)\b/` on a statement's lead (the text from its line's start
/// to its first name): the header of an `if`, `for` or `switch`, possibly after `} else `.
fn is_header_lead(lead: &[u16]) -> bool {
    let mut k = skip_while(lead, 0, is_space);
    if lead.get(k) == Some(&125) {
        k = skip_while(lead, k + 1, is_space);
        let Some(end) = word_at(lead, k, "else") else {
            return false;
        };
        if !lead.get(end).is_some_and(|&u| is_space(u)) {
            return false;
        }
        k = skip_while(lead, end, is_space);
    }
    ["if", "for", "switch"].iter().any(|w| word_at(lead, k, w).is_some_and(|end| is_boundary(lead, end)))
}

/// `/^\s*case\b/` on a statement's lead.
fn is_case_lead(lead: &[u16]) -> bool {
    let k = skip_while(lead, 0, is_space);
    word_at(lead, k, "case").is_some_and(|end| is_boundary(lead, end))
}

/// W1, `/^[ \t]*&?[ \t]*((?:[A-Za-z_]\w*\.)?[A-Za-z_]\w*)[ \t]*\{/`, on the right side of a `:=`: a
/// composite literal's type (`T{`, `pkg.T{`, `&T{`). The capture and the match's length, through its `{`.
fn match_w1(rhs: &[u16]) -> Option<(&[u16], usize)> {
    let mut k = skip_blanks(rhs, 0);
    if rhs.get(k) == Some(&38) {
        k = skip_blanks(rhs, k + 1);
    }
    let end = qualified_end(rhs, k)?;
    let brace = skip_blanks(rhs, end);
    (rhs.get(brace) == Some(&123)).then(|| (&rhs[k..end], brace + 1))
}

/// W2, `/^[ \t]*new\([ \t]*((?:[A-Za-z_]\w*\.)?[A-Za-z_]\w*)[ \t]*\)/`, on the right side of a `:=`:
/// `new(T)` or `new(pkg.T)`. The capture and the match's length, through its `)`.
fn match_w2(rhs: &[u16]) -> Option<(&[u16], usize)> {
    let at = skip_blanks(rhs, 0);
    let after_new = word_at(rhs, at, "new")?;
    if rhs.get(after_new) != Some(&40) {
        return None;
    }
    let k = skip_blanks(rhs, after_new + 1);
    let end = qualified_end(rhs, k)?;
    let paren = skip_blanks(rhs, end);
    (rhs.get(paren) == Some(&41)).then(|| (&rhs[k..end], paren + 1))
}

/// F, `/^[ \t]*&?[ \t]*([A-Za-z_]\w*)\.[A-Za-z_]\w*[ \t]*[({]/`, on the right side of a `:=`: a call
/// or a literal of a member of a value (`x.M(`, `&x.F{`). The capture is `x`.
fn match_f(rhs: &[u16]) -> Option<&[u16]> {
    let mut k = skip_blanks(rhs, 0);
    if rhs.get(k) == Some(&38) {
        k = skip_blanks(rhs, k + 1);
    }
    let end = ident_end(rhs, k)?;
    if rhs.get(end) != Some(&46) {
        return None;
    }
    let member = ident_end(rhs, end + 1)?;
    let open = skip_blanks(rhs, member);
    matches!(rhs.get(open), Some(&40) | Some(&123)).then(|| &rhs[k..end])
}

/// C, `/^[ \t]*([A-Za-z_]\w*)[ \t]*(?:\[(?:[^[\]\n]|\[[^[\]\n]*\])*\][ \t]*)?\(/`, on the right side of
/// a `:=`: a call (`f(`, `f[T](`). The capture is `f`.
fn match_c(rhs: &[u16]) -> Option<&[u16]> {
    let k = skip_blanks(rhs, 0);
    let end = ident_end(rhs, k)?;
    let mut p = skip_blanks(rhs, end);
    if rhs.get(p) == Some(&91) {
        p = c_bracket_group_end(rhs, p)?;
        p = skip_blanks(rhs, p);
    }
    (rhs.get(p) == Some(&40)).then(|| &rhs[k..end])
}

/// The bracket group of C, `\[(?:[^[\]\n]|\[[^[\]\n]*\])*\]`, at `open`: the offset past its `]`. One
/// level of nesting is allowed; a line end, or the end of the text, before the closing `]` is no match.
fn c_bracket_group_end(rhs: &[u16], open: usize) -> Option<usize> {
    let mut j = open + 1;
    loop {
        match rhs.get(j).copied()? {
            10 => return None,
            93 => return Some(j + 1),
            91 => {
                // A nested `[`: units that are none of `[`, `]` or a line end, then its `]`.
                let mut m = j + 1;
                loop {
                    match rhs.get(m).copied()? {
                        93 => break,
                        91 | 10 => return None,
                        _ => m += 1,
                    }
                }
                j = m + 1;
            }
            _ => j += 1,
        }
    }
}

/// `/\.\s*\S/y` at `at`: a `.` there, and after the line ends and blanks one more unit that is not a
/// space (the reference's `onward`: the statement goes on past its name, `x := T{}.M()`).
fn is_onward(code: &[u16], at: usize) -> bool {
    if code.get(at) != Some(&46) {
        return false;
    }
    skip_while(code, at + 1, is_space) < code.len()
}

/// `add(name, decl)`: the name `_` is dropped; any other is appended to the name's list, and a new
/// name is inserted at the end of the map.
fn add_decl(decls: &mut JsMap<Vec<u16>, Vec<GoDecl>>, name: Vec<u16>, decl: GoDecl) {
    if name == [95u16] {
        return;
    }
    if let Some(list) = decls.get_mut(&name) {
        list.push(decl);
    } else {
        decls.set(name, vec![decl]);
    }
}

/// The brace pass of `readGoScopes`: the line starts; every `{` and `}` in order, with a stack of the
/// open ones (`events` gets each brace's offset, `open` the innermost open brace after it, -1 for
/// none); and each pair as it closes, in order and as a map from the opening brace to its close.
fn scan_braces(code: &[u16]) -> (Vec<usize>, Vec<usize>, Vec<i64>, Vec<(usize, usize)>, HashMap<usize, usize>) {
    let mut line_starts = vec![0usize];
    for (i, &u) in code.iter().enumerate() {
        if u == 10 {
            line_starts.push(i + 1);
        }
    }
    let mut events = Vec::new();
    let mut open = Vec::new();
    let mut close_order = Vec::new();
    let mut close = HashMap::new();
    let mut stack: Vec<usize> = Vec::new();
    for (i, &u) in code.iter().enumerate() {
        match u {
            123 => stack.push(i),
            125 => {
                if let Some(at) = stack.pop() {
                    close_order.push((at, i));
                    close.insert(at, i);
                }
            }
            _ => continue,
        }
        events.push(i);
        open.push(stack.last().map_or(-1, |&at| at as i64));
    }
    (line_starts, events, open, close_order, close)
}

/// The short declarations of `readGoScopes` (the reference's `:=` loop): for each `:=`, the names before
/// it, read backwards, are declared with the kind of their statement, the type and the callee their
/// right side writes, and their place among the names the `:=` declares.
fn scan_short_declarations(
    code: &[u16],
    line_starts: &[usize],
    close: &HashMap<usize, usize>,
    decls: &mut JsMap<Vec<u16>, Vec<GoDecl>>,
) {
    let len = code.len();
    let mut search_from = 0usize;
    while let Some(i) = find_short_decl(code, search_from) {
        search_from = i + 2;
        // The names, read backwards from the `:=`: the rightmost first, each with its offset.
        let mut names: Vec<(Vec<u16>, usize)> = Vec::new();
        let mut p = i;
        loop {
            while p > 0 && code.get(p - 1).is_some_and(|&u| is_blank(u)) {
                p -= 1;
            }
            let mut s = p;
            while s > 0 && code.get(s - 1).is_some_and(|&u| is_word(u)) {
                s -= 1;
            }
            if s == p || code.get(s).is_some_and(|&u| is_digit(u)) || (s > 0 && code.get(s - 1) == Some(&46)) {
                break;
            }
            names.push((sl(code, s, p).to_vec(), s));
            p = s;
            while p > 0 && code.get(p - 1).is_some_and(|&u| is_blank(u)) {
                p -= 1;
            }
            if p == 0 || code.get(p - 1) != Some(&44) {
                break;
            }
            p -= 1;
        }
        if names.is_empty() {
            continue;
        }
        // The leftmost name's line, from its start to the name: the statement's lead.
        let first = names[names.len() - 1].1;
        let line_index = line_starts.partition_point(|&s| s <= first).saturating_sub(1);
        let line_start = line_starts.get(line_index).copied().unwrap_or(0);
        let lead = sl(code, line_start, first);
        let kind = if is_header_lead(lead) {
            GoDeclKind::Header
        } else if is_case_lead(lead) {
            GoDeclKind::Case
        } else {
            GoDeclKind::Local
        };
        // The right side, a window of 158 units after the `:=`.
        let rhs = sl(code, i + 2, i + 160);
        let written = match_w1(rhs).or_else(|| match_w2(rhs));
        let from_name = match_f(rhs);
        let callee = match from_name {
            Some(_) => None,
            None => match_c(rhs).filter(|c| !is_predeclared_call(c)),
        };
        // Where the statement goes on from: past a literal's brace (its close) when it writes one.
        let mut after = match written {
            Some((_, l)) => i + 1 + l,
            None => i + 1,
        };
        if written.is_some() && code.get(after) == Some(&123) {
            after = close.get(&after).copied().unwrap_or(len);
        }
        after += 1;
        after = skip_blanks(code, after);
        let literal = if is_onward(code, after) { None } else { written.map(|(c, _)| c) };
        let type_text = if names.len() == 1 {
            literal.filter(|l| !is_type_keyword(l)).map(|l| l.to_vec())
        } else {
            None
        };
        let from_text = from_name.map(|c| c.to_vec());
        let callee_text = callee.map(|c| c.to_vec());
        // The names in the order read (rightmost first): each one's place among the `n` the `:=` declares.
        let n = names.len();
        for (r, (name, at)) in names.into_iter().enumerate() {
            let decl = GoDecl {
                at,
                kind,
                body: None,
                type_text: type_text.clone(),
                from: from_text.clone(),
                callee: callee_text.clone(),
                value: Some(GoValue { at: i + 2, k: n - 1 - r, n }),
            };
            add_decl(decls, name, decl);
        }
    }
}

// ---------------------------------------------------------------- var, const and func

/// `(?<![\w.])` at `i`: the unit before `i` (if any) is neither a word unit nor a `.`.
fn free_before(code: &[u16], i: usize) -> bool {
    match i.checked_sub(1).and_then(|k| code.get(k)) {
        Some(&u) => !(is_word(u) || u == 46),
        None => true,
    }
}

/// `/(?<![\w.])(?:var|const)\b[ \t]*/g`: the next match at or after `from`, as the offset it ends at (the
/// keyword and the spaces and tabs after it). The search goes on from there.
fn find_var_const(code: &[u16], from: usize) -> Option<usize> {
    (from..code.len()).find_map(|i| {
        if !free_before(code, i) {
            return None;
        }
        ["var", "const"].iter().find_map(|&word| {
            let end = word_at(code, i, word)?;
            is_boundary(code, end).then(|| skip_blanks(code, end))
        })
    })
}

/// The lookahead of `spec_names`, at `end` (the end of the last name): after blanks, a line end, the end
/// of the text, or an `=` that is not `==`; or at least one blank and then `*`, `[`, `(`, a letter, `_` or
/// `<-`. (`[ \t]*(?:\n|$|=(?!=))|[ \t]+(?:[*[A-Za-z_(]|<-)`)
fn names_follow(code: &[u16], end: usize) -> bool {
    let c = skip_blanks(code, end);
    match code.get(c).copied() {
        None | Some(10) => return true,
        Some(61) if code.get(c + 1) != Some(&61) => return true,
        _ => {}
    }
    if c == end {
        return false;
    }
    match code.get(c).copied() {
        Some(u) => u == 42 || u == 91 || u == 40 || is_ident_start(u) || (u == 60 && code.get(c + 1) == Some(&45)),
        None => false,
    }
}

/// `/[ \t]*([A-Za-z_]\w*(?:[ \t]*,[ \t]*[A-Za-z_]\w*)*)(?=…)/y` at `at`: the names of a spec, as the offset
/// of the first and the end of the last, when the lookahead holds after them. The repetition takes each
/// `, name` it can read whole; a comma with no name after it is left out, and the lookahead then fails at it.
fn spec_names(code: &[u16], at: usize) -> Option<(usize, usize)> {
    let start = skip_blanks(code, at);
    let mut end = ident_end(code, start)?;
    loop {
        let comma = skip_blanks(code, end);
        if code.get(comma) != Some(&44) {
            break;
        }
        match ident_end(code, skip_blanks(code, comma + 1)) {
            Some(next) => end = next,
            None => break,
        }
    }
    names_follow(code, end).then_some((start, end))
}

/// `/^[ \t]+([^\s=;][^=;\n]*?)[ \t]*(?:[=;\n]|$)/` on the text after a spec's names: at least one space or
/// tab, then the type, which runs to the first `=`, `;` or line feed (or the end of the text) with its spaces
/// and tabs at the end removed. Answers the type's units.
fn spec_type(tail: &[u16]) -> Option<&[u16]> {
    let c0 = skip_blanks(tail, 0);
    if c0 == 0 {
        return None;
    }
    let first = *tail.get(c0)?;
    if is_space(first) || first == 61 || first == 59 {
        return None;
    }
    let stop = skip_while(tail, c0 + 1, |u| u != 61 && u != 59 && u != 10);
    Some(strip_blanks_end(&tail[c0..stop]))
}

/// `/^[ \t]*=(?!=)/` on the window after a spec's names (a spec with no type): the length of its blanks
/// and its `=`. The window's end counts as "not followed by `=`".
fn spec_eq(window: &[u16]) -> Option<usize> {
    let e = skip_blanks(window, 0);
    (window.get(e) == Some(&61) && window.get(e + 1) != Some(&61)).then_some(e + 1)
}

/// `add_spec(at)`: the names of the `var` or `const` spec at `at`, each declared with the
/// spec's type and, when the spec has no type and an `=` follows its names, the place of its values.
fn add_spec(code: &[u16], at: usize, decls: &mut JsMap<Vec<u16>, Vec<GoDecl>>) {
    let Some((names_start, names_end)) = spec_names(code, at) else {
        return;
    };
    let type_text = spec_type(sl(code, names_end, names_end + 160)).map(|t| t.to_vec());
    let value_at = match type_text {
        Some(_) => None,
        None => spec_eq(sl(code, names_end, names_end + 40)).map(|l| names_end + l),
    };
    // The names text split at its commas: each part's name is the part without its blanks, at the
    // offset past the blanks before it.
    let parts: Vec<&[u16]> = sl(code, names_start, names_end).split(|&u| u == 44).collect();
    let n = parts.len();
    let mut p = names_start;
    for (k, &part) in parts.iter().enumerate() {
        let lead = skip_blanks(part, 0);
        let name = strip_blanks_end(&part[lead..]);
        let decl = GoDecl {
            at: p + lead,
            kind: GoDeclKind::Local,
            body: None,
            type_text: type_text.clone(),
            from: None,
            callee: None,
            value: value_at.map(|v| GoValue { at: v, k, n }),
        };
        add_decl(decls, name.to_vec(), decl);
        p += part.len() + 1;
    }
}

/// The `var` and `const` declarations: each keyword's spec, and for a group `( … )` a spec at
/// the start of each of its lines that sit outside the brackets of a value.
fn scan_var_const(code: &[u16], decls: &mut JsMap<Vec<u16>, Vec<GoDecl>>) {
    let mut from = 0usize;
    while let Some(end) = find_var_const(code, from) {
        from = end;
        if code.get(end) != Some(&40) {
            add_spec(code, end, decls);
            continue;
        }
        let close = go_closing(code, end);
        add_spec(code, end + 1, decls);
        let mut depth: i64 = 0;
        for i in end + 1..close {
            match code[i] {
                40 | 91 | 123 => depth += 1,
                41 | 93 | 125 => depth -= 1,
                10 if depth == 0 => add_spec(code, i + 1, decls),
                _ => {}
            }
        }
    }
}

/// `/(?<![\w.])func\b/g`: the next `func` at or after `from`, as its offset.
fn find_func(code: &[u16], from: usize) -> Option<usize> {
    (from..code.len()).find(|&i| free_before(code, i) && word_at(code, i, "func").is_some_and(|end| is_boundary(code, end)))
}

/// `/\bchan/` at the end of `t` (the `[ \t]*<-` after it is left to the caller): the word `chan` ends the
/// text, and no word unit is before it.
fn ends_with_chan(t: &[u16]) -> bool {
    ends_with_ascii(t, "chan") && (t.len() == 4 || !is_word(t[t.len() - 5]))
}

/// `/(?:[\]*)]|\bchan(?:[ \t]*<-)?)[ \t]*$/` on the eight units before a `func` (`w`): the text ends in a
/// type's `]`, `*` or `)`, or in `chan` or `chan <-`. A `func` after one of these is a type, not a literal
/// or a declaration, so the scan of `func` parameters skips it.
fn ends_as_type(w: &[u16]) -> bool {
    let t = strip_blanks_end(w);
    if matches!(t.last(), Some(&u) if u == 93 || u == 42 || u == 41) {
        return true;
    }
    if ends_with_chan(t) {
        return true;
    }
    if t.len() >= 2 && t[t.len() - 2] == 60 && t[t.len() - 1] == 45 {
        return ends_with_chan(strip_blanks_end(&t[..t.len() - 2]));
    }
    false
}

/// The `func` parameters: each `func` that is no type, its signature's parameter lists, and
/// each name they declare, with its type and the offset of the function's body.
fn scan_func(code: &[u16], decls: &mut JsMap<Vec<u16>, Vec<GoDecl>>) {
    let mut from = 0usize;
    while let Some(i) = find_func(code, from) {
        from = i + 4;
        if ends_as_type(sl(code, i.saturating_sub(8), i)) {
            continue;
        }
        let Some(sig) = go_signature(code, i + 4) else {
            continue;
        };
        for &(a, b) in &sig.groups {
            for param in go_param_names(code, a, b) {
                let decl = GoDecl {
                    at: param.at,
                    kind: GoDeclKind::Param,
                    body: Some(sig.body),
                    type_text: Some(param.type_text),
                    from: None,
                    callee: None,
                    value: None,
                };
                add_decl(decls, param.name, decl);
            }
        }
    }
}

/// `readGoScopes(code)`: the index of a Go text. Its braces, then its `:=` declarations, then its `var` and
/// `const` declarations, then its `func` parameters: the order the reference adds them in.
pub fn read_go_scopes(code: &[u16]) -> GoScopeIndex {
    let (line_starts, events, open, close_order, close) = scan_braces(code);
    let mut decls = JsMap::new();
    scan_short_declarations(code, &line_starts, &close, &mut decls);
    scan_var_const(code, &mut decls);
    scan_func(code, &mut decls);
    GoScopeIndex {
        code: code.to_vec(),
        line_starts,
        events,
        open,
        close_order,
        close,
        decls,
        scopes: HashMap::new(),
        clauses: None,
        finders: HashMap::new(),
        redeclared: HashMap::new(),
    }
}

impl GoScopeIndex {
    /// The index as JSON (for the proof): `{"lineStarts":[…],"events":[…],"open":[…],"close":[[open,
    /// close],…],"decls":[[name,[decl,…]],…]}`, with `close` in the order the pairs closed and `decls` in
    /// the order the names were added. A decl is `[at, kind, body, type, from, callee, value]`.
    pub fn to_json(&self) -> String {
        let join = |items: Vec<String>| items.join(",");
        let line_starts = join(self.line_starts.iter().map(|n| n.to_string()).collect());
        let events = join(self.events.iter().map(|n| n.to_string()).collect());
        let open = join(self.open.iter().map(|n| n.to_string()).collect());
        let close = join(self.close_order.iter().map(|&(a, b)| format!("[{a},{b}]")).collect());
        let decls = join(
            self.decls
                .iter()
                .map(|(name, list)| {
                    let items: Vec<String> = list.iter().map(decl_json).collect();
                    format!("[{},[{}]]", crate::jspath::json_units(name), items.join(","))
                })
                .collect(),
        );
        format!(
            "{{\"lineStarts\":[{line_starts}],\"events\":[{events}],\"open\":[{open}],\"close\":[{close}],\"decls\":[{decls}]}}"
        )
    }
}

/// One declaration as JSON: `[at, kind, body, type, from, callee, value]`, an absent field `null`.
fn decl_json(d: &GoDecl) -> String {
    let opt_num = |n: Option<usize>| n.map_or("null".to_string(), |n| n.to_string());
    let opt_text = |t: &Option<Vec<u16>>| t.as_ref().map_or("null".to_string(), |t| crate::jspath::json_units(t));
    let value = match d.value {
        Some(v) => format!("[{},{},{}]", v.at, v.k, v.n),
        None => "null".to_string(),
    };
    format!(
        "[{},\"{}\",{},{},{},{},{}]",
        d.at,
        d.kind.as_str(),
        opt_num(d.body),
        opt_text(&d.type_text),
        opt_text(&d.from),
        opt_text(&d.callee),
        value
    )
}

// ---------------------------------------------------------------- blocks, statements and scopes

/// The declarations of a name, in the order they were added (`decls.get(name)`).
fn decls_named<'a>(index: &'a GoScopeIndex, name: &[u16]) -> Option<&'a Vec<GoDecl>> {
    index.decls.get(&name.to_vec())
}

/// `close.get(open) ?? code.length`: the close of the brace at `open`, or the length when it has none.
fn close_of(index: &GoScopeIndex, open: usize) -> usize {
    index.close.get(&open).copied().unwrap_or(index.code.len())
}

/// `goBlockAt(index, offset)`: the last brace event before `offset`, and the block it opens with its
/// close. The events are sorted, so the last one before `offset` is where the sorted prefix of events
/// below it ends (the reference's binary search); a NaN offset comes after no event. None when no brace
/// is open there.
pub fn go_block_at(index: &GoScopeIndex, offset: f64) -> Option<(usize, usize)> {
    let k = index.events.partition_point(|&e| (e as f64) < offset);
    let open = match k.checked_sub(1).and_then(|k| index.open.get(k)) {
        Some(&open) if open >= 0 => open as usize,
        _ => return None,
    };
    Some((open, close_of(index, open)))
}

/// `goContinuesAfterDot(code, start, newline)`: the last unit before the line feed at `newline`, past its
/// spaces, tabs, carriage returns and line feeds, is a `.` at or after `start`.
pub fn go_continues_after_dot(code: &[u16], start: usize, newline: usize) -> bool {
    let start = start as i64;
    let mut i = newline as i64 - 1;
    while i >= start && matches!(code.get(i as usize), Some(&(32 | 9 | 13 | 10))) {
        i -= 1;
    }
    i >= start && code.get(i as usize) == Some(&46)
}

/// `goStatementEnd(code, at)`: where the statement that starts at `at` ends. It is the first `;`, or the
/// first line feed that does not continue after a `.`, outside brackets; a closing bracket with no opener
/// ends it too. The length when none of those comes.
pub fn go_statement_end(code: &[u16], at: usize) -> usize {
    let mut depth: i64 = 0;
    // The last unit since `at` that is not a space, a tab, a carriage return or a line feed.
    // `goContinuesAfterDot(code, at, i)` asks whether that unit is a `.`, and the reference walks
    // back to it from every line feed; kept as the walk goes forward it costs nothing a line.
    let mut last: Option<u16> = None;
    for i in at..code.len() {
        let c = code[i];
        match c {
            40 | 91 | 123 => depth += 1,
            41 | 93 | 125 => {
                depth -= 1;
                if depth < 0 {
                    return i;
                }
            }
            59 if depth == 0 => return i,
            10 if depth == 0 && last != Some(46) => return i,
            _ => {}
        }
        if !matches!(c, 32 | 9 | 13 | 10) {
            last = Some(c);
        }
    }
    code.len()
}

/// `/^[ \t]*(?:\n|$)/` on the window the reference cuts from `at` (`code.slice(at, at + 79)` for its
/// `code.slice(i + 1, i + 80)`): spaces and tabs, then a line feed or the end of the window.
fn ends_line_at(code: &[u16], at: usize) -> bool {
    let w = sl(code, at, at + 79);
    let k = skip_blanks(w, 0);
    k == w.len() || w.get(k) == Some(&10)
}

/// `/^[ \t]*else\b[ \t]*/` on the window the reference cuts from `at` (`code.slice(end + 1, end + 40)`):
/// the length of the match, or None. The window's end counts as "no word" after `else`.
fn else_chain_len(code: &[u16], at: usize) -> Option<usize> {
    let w = sl(code, at, at + 39);
    let k = skip_blanks(w, 0);
    let end = word_at(w, k, "else")?;
    if !is_boundary(w, end) {
        return None;
    }
    Some(skip_blanks(w, end))
}

/// `goHeaderBlocks(index, at)`: the blocks of the `if`, `for` or `switch` whose header declares at `at`.
/// gofmt ends a header's line with its block's `{`, so a `{` counts only when nothing but a line end
/// follows it on its line and no bracket is open; an `else` chain after such a block keeps the header's
/// names: an `else if` block is taken when its `{` ends a line, and a bare `else {` block is not taken
/// (the reference's goHeaderBlocks steps past the `else` and its brace).
pub fn go_header_blocks(index: &GoScopeIndex, at: usize) -> Vec<(usize, usize)> {
    let code = &index.code;
    let mut blocks = Vec::new();
    let mut depth: i64 = 0;
    let mut i = at;
    while i < code.len() {
        match code[i] {
            40 | 91 => depth += 1,
            41 | 93 => depth -= 1,
            125 => break,
            123 => {
                let end = close_of(index, i);
                if depth != 0 || !ends_line_at(code, i + 1) {
                    i = end;
                } else {
                    blocks.push((i, end));
                    let Some(len) = else_chain_len(code, end + 1) else {
                        break;
                    };
                    i = end + len;
                    depth = 0;
                }
            }
            _ => {}
        }
        i += 1;
    }
    blocks
}

/// The first clause line at or after `from` and before `limit`, as the reference's clause pattern
/// `/\n[ \t]*(?:case\b|default[ \t]*:)/g` matches it: the offset of its line feed and the match's end.
/// A match is taken when its line feed is before `limit`, the block's close: the search stops there,
/// and a clause past it would end nothing.
fn next_clause(code: &[u16], from: usize, limit: usize) -> Option<(usize, usize)> {
    (from..limit.min(code.len())).find_map(|m| {
        if code[m] != 10 {
            return None;
        }
        let k = skip_blanks(code, m + 1);
        if let Some(end) = word_at(code, k, "case") {
            if is_boundary(code, end) {
                return Some((m, end));
            }
        }
        let end = word_at(code, k, "default")?;
        let colon = skip_blanks(code, end);
        (code.get(colon) == Some(&58)).then_some((m, colon + 1))
    })
}

/// The scopes of each declaration of `name` (the reference's `goScopesOf`), in the order of the name's list: a parameter's scope is its body; a header's are its blocks; a local's or case's runs from
/// its statement's end to its block's close, or to the next clause of its own block.
fn scopes_named(index: &GoScopeIndex, name: &[u16]) -> Vec<GoScope> {
    let mut scopes = Vec::new();
    let Some(list) = decls_named(index, name) else {
        return scopes;
    };
    let code = &index.code;
    for (decl, d) in list.iter().enumerate() {
        if d.kind == GoDeclKind::Param {
            if let Some(body) = d.body {
                scopes.push(GoScope { from: body, to: close_of(index, body), decl });
            }
            continue;
        }
        // Outside every block it is a package-level name, which no import shares.
        let Some(block) = go_block_at(index, d.at as f64) else {
            continue;
        };
        if d.kind == GoDeclKind::Header {
            for (from, to) in go_header_blocks(index, d.at) {
                scopes.push(GoScope { from, to, decl });
            }
            continue;
        }
        let from = go_statement_end(code, d.at);
        let mut to = block.1;
        // A `case` clause's names, header or body, end at the next clause of their own block: the first
        // clause line of the block at or after `from` (the block's list is in ascending order), when it
        // is before the block's close.
        let clauses: &[usize] = match index.clauses.as_ref().and_then(|map| map.get(&block.0)) {
            Some(list) => list.as_slice(),
            None => &[],
        };
        if let Some(&m) = clauses.get(clauses.partition_point(|&m| m < from)) {
            if m < to {
                to = m;
            }
        }
        if from < to {
            scopes.push(GoScope { from, to, decl });
        }
    }
    scopes
}

/// The clause lines of the index, read once (`index.clauses`): for each block, the offsets of the line
/// feeds of the clause lines that begin in it, in ascending order. One pass of the clause pattern over
/// the whole text, from offset 0, gives what a search from each declaration would: a match starts at a
/// line feed and holds no other line feed, so the matches do not overlap, and where a search begins does
/// not change which offsets start a match. A match is under the block that holds the unit after its line
/// feed (the reference's `goBlockAt(index, m.index + 1)`); a match outside every block is in no list.
fn fill_clauses(index: &mut GoScopeIndex) {
    if index.clauses.is_some() {
        return;
    }
    let mut map: HashMap<usize, Vec<usize>> = HashMap::new();
    let mut from = 0;
    while let Some((m, next)) = next_clause(&index.code, from, index.code.len()) {
        if let Some(block) = go_block_at(index, (m + 1) as f64) {
            map.entry(block.0).or_default().push(m);
        }
        from = next;
    }
    index.clauses = Some(map);
}

impl GoScopeIndex {
    /// `goScopesOf(index, name)`: the scopes of `name`'s declarations, computed once per name and kept in
    /// the index (the memo is looked up first; a name with no declaration has none).
    pub fn scopes_of(&mut self, name: &[u16]) -> &[GoScope] {
        if !self.scopes.contains_key(name) {
            fill_clauses(self);
            let computed = scopes_named(self, name);
            self.scopes.insert(name.to_vec(), computed);
        }
        match self.scopes.get(name) {
            Some(v) => v.as_slice(),
            None => &[],
        }
    }
}

impl GoFinder {
    /// The memo of `name`'s scopes, built from them: sorted by `from` (of equal `from`, the later in list
    /// order first), with the tree of maxima of their `to`s over the least power of two that is at least
    /// the count.
    fn new(scopes: &[GoScope]) -> GoFinder {
        let mut keyed: Vec<(usize, GoScope)> = scopes.iter().copied().enumerate().collect();
        keyed.sort_by(|a, b| a.1.from.cmp(&b.1.from).then(b.0.cmp(&a.0)));
        let sorted: Vec<GoScope> = keyed.into_iter().map(|(_, s)| s).collect();
        let size = sorted.len().next_power_of_two().max(1);
        let mut ends = vec![f64::NEG_INFINITY; 2 * size];
        for (k, s) in sorted.iter().enumerate() {
            ends[size + k] = s.to as f64;
        }
        for i in (1..size).rev() {
            ends[i] = ends[2 * i].max(ends[2 * i + 1]);
        }
        GoFinder { sorted, size, ends }
    }

    /// The position in `sorted` of the scope that holds `at` (`from < at < to`), or None: the greatest
    /// position `k` below the count of scopes with `from < at` whose `to` is past `at`. The scopes with
    /// `from < at` are the prefix `sorted[..p]`, found by a binary search; the last of them that holds `at`
    /// is found by a walk up from the leaf `p - 1` to the first left sibling whose maximum is past `at`,
    /// and down that sibling by taking, at each level, the right child when its maximum is past `at` and
    /// the left child otherwise: the rightmost scope that holds `at`. A NaN `at` is below no `from`, so
    /// `p` is 0 and none holds.
    fn holder(&self, at: f64) -> Option<usize> {
        let p = self.sorted.partition_point(|s| (s.from as f64) < at);
        if p == 0 {
            return None;
        }
        let (size, ends) = (self.size, &self.ends);
        let mut i = size + p - 1;
        if ends[i] > at {
            return Some(p - 1);
        }
        while i > 1 {
            if i % 2 == 1 && ends[i - 1] > at {
                i -= 1;
                while i < size {
                    i = if ends[2 * i + 1] > at { 2 * i + 1 } else { 2 * i };
                }
                return Some(i - size);
            }
            i >>= 1;
        }
        None
    }
}

/// `goLocalDeclAt(index, name, at)`: the position in `name`'s list of the declaration whose scope holds
/// `at`. Of the scopes that hold `at` (`from < at < to`), the one with the greatest `from` is kept; of
/// several with that same `from`, the first in list order. The name's scopes are sorted once into a
/// memo (`GoFinder`, kept in `index.finders`), so each question is a binary search and a walk of a tree
/// of maxima, not a scan of the name's scopes.
pub fn go_local_decl_at(index: &mut GoScopeIndex, name: &[u16], at: f64) -> Option<usize> {
    if !index.finders.contains_key(name) {
        let finder = GoFinder::new(index.scopes_of(name));
        index.finders.insert(name.to_vec(), finder);
    }
    let finder = index.finders.get(name)?;
    let k = finder.holder(at)?;
    Some(finder.sorted[k].decl)
}

/// `goRedeclared(index, name, local)` (the position of `local` in `name`'s list): the position of the
/// declaration a `:=` assigns to rather than declares, when `local` is a `:=` local. That is a parameter
/// of the same body, or a local of the same block, whose scope holds `local` and which comes last. None
/// when `local` is not a local, is outside every block, or has no such declaration.
pub fn go_redeclared(index: &mut GoScopeIndex, name: &[u16], local: usize) -> Option<usize> {
    let decl = decls_named(index, name)?.get(local)?;
    if decl.kind != GoDeclKind::Local || decl.value.is_none() {
        return None;
    }
    let local_at = decl.at;
    let block = go_block_at(index, local_at as f64)?;
    ensure_redeclared(index, name);
    let list = decls_named(index, name)?;
    let candidates = index.redeclared.get(name)?.get(&block.0)?;
    let mut found: Option<(usize, usize)> = None;
    for s in candidates {
        if s.decl == local || local_at <= s.from || local_at >= s.to {
            continue;
        }
        let Some(d) = list.get(s.decl) else {
            continue;
        };
        if found.map_or(true, |(_, at)| d.at > at) {
            found = Some((s.decl, d.at));
        }
    }
    found.map(|(pos, _)| pos)
}

/// Fills `index.redeclared` for `name`: the name's scopes grouped by the opening brace of the block their
/// declaration belongs to. A parameter belongs to its body; a local to the block that holds its `:=`
/// (`goBlockAt(index, d.at)`); a header or a case clause to none. Each group keeps the scopes' list order,
/// so `go_redeclared` reads one group instead of scanning the name's scopes and asking every declaration
/// which block it is in.
fn ensure_redeclared(index: &mut GoScopeIndex, name: &[u16]) {
    if index.redeclared.contains_key(name) {
        return;
    }
    index.scopes_of(name);
    let mut map: HashMap<usize, Vec<GoScope>> = HashMap::new();
    if let (Some(list), Some(scopes)) = (decls_named(index, name), index.scopes.get(name)) {
        for s in scopes {
            let Some(d) = list.get(s.decl) else {
                continue;
            };
            let block = match d.kind {
                GoDeclKind::Param => d.body,
                GoDeclKind::Local => go_block_at(index, d.at as f64).map(|b| b.0),
                _ => None,
            };
            if let Some(block) = block {
                map.entry(block).or_default().push(*s);
            }
        }
    }
    index.redeclared.insert(name.to_vec(), map);
}

/// `goLocalDecl`'s offset (`(lineStarts[line - 1] ?? length) + Math.max(0, column)`): the start of the
/// 1-based line, or the length when there is no such line (a line that is not a whole number, or one
/// outside the text), plus the column, which a negative column makes 0. A NaN column stays NaN.
pub fn go_offset(index: &GoScopeIndex, line: f64, column: f64) -> f64 {
    let x = line - 1.0;
    let start = index
        .line_starts
        .get(x as usize)
        .filter(|_| x.fract() == 0.0 && x >= 0.0)
        .map_or(index.code.len() as f64, |&s| s as f64);
    let col = if column.is_nan() {
        f64::NAN
    } else if column < 0.0 {
        0.0
    } else {
        column
    };
    start + col
}

/// The place of a declaration at offset `at` (`goLocalDeclarationAt`): the 1-based line of the last line
/// start at or before it, and the column of `at` in that line.
pub fn go_declaration_place(index: &GoScopeIndex, at: usize) -> (usize, usize) {
    let k = index.line_starts.partition_point(|&s| s <= at);
    let line = k.saturating_sub(1);
    let start = index.line_starts.get(line).copied().unwrap_or(0);
    (line + 1, at.saturating_sub(start))
}

/// The index `goScopeIndex` reads for a file whose lines are `joined` with line feeds:
/// `readGoScopes(blankGoCode(joined))`.
pub fn go_scope_index_of_text(joined: &[u16]) -> GoScopeIndex {
    read_go_scopes(&blank_go_code(joined))
}

/// `goLocalDecl(name, { line, column })` as the debug step answers it: `[decl, line, column, type]`, the
/// declaration's position in the name's list, its place, and its written type (`null` when none), or None.
fn local_decl_answer(index: &mut GoScopeIndex, name: &[u16], line: f64, column: f64) -> Option<String> {
    let at = go_offset(index, line, column);
    let pos = go_local_decl_at(index, name, at)?;
    let d = decls_named(index, name)?.get(pos)?;
    let (l, c) = go_declaration_place(index, d.at);
    let ty = d.type_text.as_ref().map_or("null".to_string(), |t| crate::jspath::json_units(t));
    Some(format!("[{pos},{l},{c},{ty}]"))
}

// ---------------------------------------------------------------- debug steps

fn read_frame_texts(data: &[u8]) -> Result<Vec<Vec<u16>>, String> {
    let mut texts = Vec::new();
    let mut r = FrameReader { data, k: 0 };
    while r.k < data.len() {
        texts.push(r.text()?);
    }
    Ok(texts)
}

struct FrameReader<'a> {
    data: &'a [u8],
    k: usize,
}

impl FrameReader<'_> {
    fn u32(&mut self) -> Result<u32, String> {
        let b = self.data.get(self.k..self.k + 4).ok_or("a short frame")?;
        self.k += 4;
        Ok(u32::from_le_bytes(b.try_into().unwrap()))
    }
    fn f64(&mut self) -> Result<f64, String> {
        let b = self.data.get(self.k..self.k + 8).ok_or("a short number")?;
        self.k += 8;
        Ok(f64::from_le_bytes(b.try_into().unwrap()))
    }
    fn text(&mut self) -> Result<Vec<u16>, String> {
        let len = self.u32()? as usize;
        let bytes = self.data.get(self.k..self.k + 2 * len).ok_or("a short text")?;
        self.k += 2 * len;
        Ok(bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect())
    }
}

/// The whole number a JavaScript position takes from `Math.max(0, x)`, for a text of `len` units:
/// NaN and a negative number are 0, a fraction is cut toward zero, and a number past the length is
/// the length (`startsWith` and `slice` clamp it so).
fn js_position(x: f64, len: usize) -> usize {
    if x.is_nan() || x <= 0.0 {
        return 0;
    }
    if x >= len as f64 {
        return len;
    }
    (x.trunc() as usize).min(len)
}

/// `name` is `[A-Za-z_]\w*` to its end (the whole text): the reference's identifier test.
fn is_go_ident(t: &[u16]) -> bool {
    !t.is_empty() && is_ident_start(t[0]) && t[1..].iter().all(|&u| is_word(u))
}

/// `/(?:^|[^\w.]|\.{3})([A-Za-z_]\w*)\.$/` on a text, its capture as the answer: the text ends with
/// `.`; the run of `\w` units before that dot is not empty, starts with a letter or `_`, and has
/// before it nothing, a unit that is not `.`, or three dots.
fn qualifier_before_dot(text: &[u16]) -> Option<Vec<u16>> {
    let n = text.len();
    if n == 0 || text[n - 1] != 46 {
        return None;
    }
    let dot = n - 1;
    let mut s = dot;
    while s > 0 && is_word(text[s - 1]) {
        s -= 1;
    }
    let run = sl(text, s, dot);
    if run.is_empty() || !is_ident_start(run[0]) {
        return None;
    }
    let before_ok = s == 0 || text[s - 1] != 46 || (s >= 3 && text[s - 3..s].iter().all(|&u| u == 46));
    if before_ok {
        Some(run.to_vec())
    } else {
        None
    }
}

/// `/(?<![\w.])name\b/` tested on a line: some index holds `name` with the unit before it neither a
/// word unit nor `.`, and the unit after it not a word unit (or the end).
fn has_bare_name(line: &[u16], name: &[u16]) -> bool {
    let n = name.len();
    if n == 0 || line.len() < n {
        return false;
    }
    (0..=line.len() - n).any(|i| {
        sl(line, i, i + n) == name
            && (i == 0 || (!is_word(line[i - 1]) && line[i - 1] != 46))
            && line.get(i + n).map_or(true, |&u| !is_word(u))
    })
}

/// `/(?:^|[^\w.]|\.{3})([A-Za-z_]\w*)\.name\b/` on a line, its capture as the answer: the first `\w`
/// run that starts with a letter or `_`, has before it nothing, a unit that is not `.`, or three
/// dots, and is followed by `.`, `name` and a unit that is not a word unit (or the end).
fn qualifier_right_of(line: &[u16], name: &[u16]) -> Option<Vec<u16>> {
    let n = line.len();
    let mut i = 0;
    while i < n {
        if !is_word(line[i]) || (i > 0 && is_word(line[i - 1])) {
            i += 1;
            continue;
        }
        let mut e = i;
        while e < n && is_word(line[e]) {
            e += 1;
        }
        let before_ok = i == 0 || line[i - 1] != 46 || (i >= 3 && line[i - 3..i].iter().all(|&u| u == 46));
        let tail = e + 1 + name.len();
        if is_ident_start(line[i])
            && before_ok
            && sl(line, e, e + 1) == [46]
            && sl(line, e + 1, tail) == name
            && line.get(tail).map_or(true, |&u| !is_word(u))
        {
            return Some(line[i..e].to_vec());
        }
        i = e;
    }
    None
}

/// The package a Go reference is written through, read from its text (the text part of
/// `goRefQualification`): `reference_name` is the reference's name as written, `line` the line
/// of the reference (none: the empty text) and `column` its column as a JavaScript number.
pub fn go_written_qualifier(
    reference_name: &[u16],
    is_imports_kind: bool,
    line: Option<&[u16]>,
    column: f64,
) -> Option<Vec<u16>> {
    if is_imports_kind {
        return None;
    }
    let name = match reference_name.iter().rposition(|&u| u == 46) {
        Some(d) => &reference_name[d + 1..],
        None => reference_name,
    };
    if !is_go_ident(name) {
        return None;
    }
    if let Some(dot) = reference_name.iter().position(|&u| u == 46) {
        let head = &reference_name[..dot];
        return if is_go_ident(head) { Some(head.to_vec()) } else { None };
    }
    let line = line.unwrap_or(&[]);
    let at = js_position(column, line.len());
    if sl(line, at, at + name.len()) == name {
        return qualifier_before_dot(sl(line, 0, at));
    }
    if has_bare_name(line, name) {
        return None;
    }
    qualifier_right_of(line, name)
}

impl FrameReader<'_> {
    fn byte(&mut self) -> Result<u8, String> {
        let b = *self.data.get(self.k).ok_or("a short byte")?;
        self.k += 1;
        Ok(b)
    }
}

/// Test support (`debugResolveLookup`): the Go source steps on framed texts.
///
/// - `goBlank`: the frame is texts; per text the blanked text as a JSON string.
/// - `goClosing`: the frame is one text, then a `u32` count and that many `u32` offsets; a JSON
///   list of the offsets' `go_closing` answers.
/// - `goParamNames`: the frame is one text, then a `u32` count and per query two `u32` (from,
///   to); a JSON list per query of `[name, at, type]`.
/// - `goSignature`: the frame is one text, then a `u32` count and that many `u32` offsets; a JSON
///   list per offset of `null` or `{"groups":[[from,to],…],"body":n}`.
/// - `goScopes`: the frame is texts; per text the index as JSON (`read_go_scopes(text).to_json()`),
///   a JSON list.
/// - `goBlockAt`: the frame is one text (read with `read_go_scopes` as it is), then a `u32` count and
///   that many `f64` offsets; per offset `null` or `[open,close]`.
/// - `goStatementEnd`: the frame is one text (no index), then a `u32` count and `u32` offsets; per
///   offset a number.
/// - `goContinuesAfterDot`: the frame is one text (no index), then a `u32` count and per query two
///   `u32` (start, newline); per query `1` or `0`.
/// - `goHeaderBlocks`: the frame is one text (`read_go_scopes`), then a `u32` count and `u32`
///   offsets; per offset a list of `[start,end]`.
/// - `goScopesOf`: the frame is one text (`read_go_scopes`), then a `u32` count and that many framed
///   names; per name a list of `[from,to,decl]`.
/// - `goLocalDecl`: the frame is one text (`go_scope_index_of_text`, the file's lines joined with line
///   feeds), then a `u32` count and per query a framed name and two `f64` (line, column); per query
///   `null` or `[decl,line,column,type]`.
/// - `goRedeclared`: the frame is one text (`read_go_scopes`), then a `u32` count and per query a
///   framed name and a `u32` position; per query `null` or the position.
/// - `goWrittenQualifier`: the frame is a `u32` count, then per query a framed reference name, a `u8`
///   (1 = the reference is of the `imports` kind), a `u8` (1 = a line follows), the line as a framed
///   text when that byte is 1, and an `f64` column; per query `null` or the qualifier as a JSON string.
/// - `time:<step>`: the milliseconds the port took on the step, the answer built and dropped
///   (the frame is read before the clock starts; the index a step builds is inside the clock).
pub fn debug_step(name: &str, data: &[u8], _arg: &str) -> Option<Result<String, String>> {
    let (timed, step) = match name.strip_prefix("time:") {
        Some(n) => (true, n),
        None => (false, name),
    };
    if !matches!(
        step,
        "goBlank"
            | "goClosing"
            | "goParamNames"
            | "goSignature"
            | "goScopes"
            | "goBlockAt"
            | "goStatementEnd"
            | "goContinuesAfterDot"
            | "goHeaderBlocks"
            | "goScopesOf"
            | "goLocalDecl"
            | "goRedeclared"
            | "goWrittenQualifier"
    ) {
        return None;
    }
    let run = || -> Result<String, String> {
        let t0;
        let out: String;
        match step {
            "goBlank" => {
                let texts = read_frame_texts(data)?;
                t0 = Instant::now();
                let parts: Vec<String> =
                    texts.iter().map(|t| crate::jspath::json_units(&blank_go_code(t))).collect();
                out = format!("[{}]", parts.join(","));
            }
            "goClosing" => {
                let mut r = FrameReader { data, k: 0 };
                let text = r.text()?;
                let count = r.u32()?;
                let mut offsets = Vec::new();
                for _ in 0..count {
                    offsets.push(r.u32()? as usize);
                }
                t0 = Instant::now();
                let parts: Vec<String> =
                    offsets.iter().map(|&at| go_closing(&text, at).to_string()).collect();
                out = format!("[{}]", parts.join(","));
            }
            "goParamNames" => {
                let mut r = FrameReader { data, k: 0 };
                let text = r.text()?;
                let count = r.u32()?;
                let mut queries = Vec::new();
                for _ in 0..count {
                    let from = r.u32()? as usize;
                    let to = r.u32()? as usize;
                    queries.push((from, to));
                }
                t0 = Instant::now();
                let parts: Vec<String> = queries
                    .iter()
                    .map(|&(from, to)| {
                        let items: Vec<String> = go_param_names(&text, from, to)
                            .iter()
                            .map(|p| {
                                format!(
                                    "[{},{},{}]",
                                    crate::jspath::json_units(&p.name),
                                    p.at,
                                    crate::jspath::json_units(&p.type_text)
                                )
                            })
                            .collect();
                        format!("[{}]", items.join(","))
                    })
                    .collect();
                out = format!("[{}]", parts.join(","));
            }
            "goScopes" => {
                let texts = read_frame_texts(data)?;
                t0 = Instant::now();
                let parts: Vec<String> = texts.iter().map(|t| read_go_scopes(t).to_json()).collect();
                out = format!("[{}]", parts.join(","));
            }
            "goSignature" => {
                let mut r = FrameReader { data, k: 0 };
                let text = r.text()?;
                let count = r.u32()?;
                let mut offsets = Vec::new();
                for _ in 0..count {
                    offsets.push(r.u32()? as usize);
                }
                t0 = Instant::now();
                let parts: Vec<String> = offsets
                    .iter()
                    .map(|&at| match go_signature(&text, at) {
                        None => "null".to_string(),
                        Some(sig) => {
                            let groups: Vec<String> =
                                sig.groups.iter().map(|&(a, b)| format!("[{a},{b}]")).collect();
                            format!("{{\"groups\":[{}],\"body\":{}}}", groups.join(","), sig.body)
                        }
                    })
                    .collect();
                out = format!("[{}]", parts.join(","));
            }
            "goBlockAt" => {
                let mut r = FrameReader { data, k: 0 };
                let text = r.text()?;
                let count = r.u32()?;
                let mut offsets = Vec::new();
                for _ in 0..count {
                    offsets.push(r.f64()?);
                }
                t0 = Instant::now();
                let index = read_go_scopes(&text);
                let parts: Vec<String> = offsets
                    .iter()
                    .map(|&at| match go_block_at(&index, at) {
                        None => "null".to_string(),
                        Some((a, b)) => format!("[{a},{b}]"),
                    })
                    .collect();
                out = format!("[{}]", parts.join(","));
            }
            "goStatementEnd" => {
                let mut r = FrameReader { data, k: 0 };
                let text = r.text()?;
                let count = r.u32()?;
                let mut offsets = Vec::new();
                for _ in 0..count {
                    offsets.push(r.u32()? as usize);
                }
                t0 = Instant::now();
                let parts: Vec<String> =
                    offsets.iter().map(|&at| go_statement_end(&text, at).to_string()).collect();
                out = format!("[{}]", parts.join(","));
            }
            "goContinuesAfterDot" => {
                let mut r = FrameReader { data, k: 0 };
                let text = r.text()?;
                let count = r.u32()?;
                let mut queries = Vec::new();
                for _ in 0..count {
                    let start = r.u32()? as usize;
                    let newline = r.u32()? as usize;
                    queries.push((start, newline));
                }
                t0 = Instant::now();
                let parts: Vec<String> = queries
                    .iter()
                    .map(|&(start, newline)| {
                        let answer = if go_continues_after_dot(&text, start, newline) { "1" } else { "0" };
                        answer.to_string()
                    })
                    .collect();
                out = format!("[{}]", parts.join(","));
            }
            "goHeaderBlocks" => {
                let mut r = FrameReader { data, k: 0 };
                let text = r.text()?;
                let count = r.u32()?;
                let mut offsets = Vec::new();
                for _ in 0..count {
                    offsets.push(r.u32()? as usize);
                }
                t0 = Instant::now();
                let index = read_go_scopes(&text);
                let parts: Vec<String> = offsets
                    .iter()
                    .map(|&at| {
                        let items: Vec<String> =
                            go_header_blocks(&index, at).iter().map(|&(a, b)| format!("[{a},{b}]")).collect();
                        format!("[{}]", items.join(","))
                    })
                    .collect();
                out = format!("[{}]", parts.join(","));
            }
            "goScopesOf" => {
                let mut r = FrameReader { data, k: 0 };
                let text = r.text()?;
                let count = r.u32()?;
                let mut names = Vec::new();
                for _ in 0..count {
                    names.push(r.text()?);
                }
                t0 = Instant::now();
                let mut index = read_go_scopes(&text);
                let parts: Vec<String> = names
                    .iter()
                    .map(|name| {
                        let items: Vec<String> = index
                            .scopes_of(name)
                            .iter()
                            .map(|s| format!("[{},{},{}]", s.from, s.to, s.decl))
                            .collect();
                        format!("[{}]", items.join(","))
                    })
                    .collect();
                out = format!("[{}]", parts.join(","));
            }
            "goLocalDecl" => {
                let mut r = FrameReader { data, k: 0 };
                let text = r.text()?;
                let count = r.u32()?;
                let mut queries = Vec::new();
                for _ in 0..count {
                    let name = r.text()?;
                    let line = r.f64()?;
                    let column = r.f64()?;
                    queries.push((name, line, column));
                }
                t0 = Instant::now();
                let mut index = go_scope_index_of_text(&text);
                let parts: Vec<String> = queries
                    .iter()
                    .map(|(name, line, column)| {
                        local_decl_answer(&mut index, name, *line, *column).unwrap_or_else(|| "null".to_string())
                    })
                    .collect();
                out = format!("[{}]", parts.join(","));
            }
            "goRedeclared" => {
                let mut r = FrameReader { data, k: 0 };
                let text = r.text()?;
                let count = r.u32()?;
                let mut queries = Vec::new();
                for _ in 0..count {
                    let name = r.text()?;
                    let pos = r.u32()? as usize;
                    queries.push((name, pos));
                }
                t0 = Instant::now();
                let mut index = read_go_scopes(&text);
                let parts: Vec<String> = queries
                    .iter()
                    .map(|(name, pos)| match go_redeclared(&mut index, name, *pos) {
                        None => "null".to_string(),
                        Some(p) => p.to_string(),
                    })
                    .collect();
                out = format!("[{}]", parts.join(","));
            }
            "goWrittenQualifier" => {
                let mut r = FrameReader { data, k: 0 };
                let count = r.u32()?;
                let mut queries = Vec::new();
                for _ in 0..count {
                    let name = r.text()?;
                    let imports = r.byte()? == 1;
                    let line = if r.byte()? == 1 { Some(r.text()?) } else { None };
                    let column = r.f64()?;
                    queries.push((name, imports, line, column));
                }
                t0 = Instant::now();
                let parts: Vec<String> = queries
                    .iter()
                    .map(|(name, imports, line, column)| {
                        match go_written_qualifier(name, *imports, line.as_deref(), *column) {
                            None => "null".to_string(),
                            Some(q) => crate::jspath::json_units(&q),
                        }
                    })
                    .collect();
                out = format!("[{}]", parts.join(","));
            }
            _ => return Err(format!("no debug step {step}")),
        }
        if timed {
            let ms = t0.elapsed().as_secs_f64() * 1000.0;
            std::hint::black_box(out);
            return Ok(format!("{ms}"));
        }
        Ok(out)
    };
    Some(run())
}
