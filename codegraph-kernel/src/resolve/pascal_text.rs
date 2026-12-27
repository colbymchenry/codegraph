//! The readers of a text and the patterns of `src/resolution/pascal-scope.ts`,
//! by hand, each beside its JavaScript source. Everything here is a pure
//! function of UTF-16 code units (offsets are units, as the reference's);
//! `pascal_scope.rs` calls them with a file's lines, a signature, a name.
//!
//! **Why by hand.** The module's patterns run once per line of a file, once
//! per reference, or once per name built from the project's own data
//! (`\b${name}\b`, a declaration's tail after a name); several hold a
//! lookbehind or a lookahead (no tier-1 form), two run under `m` on texts
//! that may hold `\r` (the layer's backup tier, which has no step budget),
//! and many read more than their text in V8 (a run of blanks before `:` is
//! tried at every split, a `{` with no `}` reads to the end from each `{`).
//! Each function below gives the specification's reading of its pattern and
//! says why: the argument is the same throughout, as in the other ports:
//!
//! - **A greedy run followed by a unit the run cannot hold**: only the whole
//!   run can be followed, so giving units back never finds another match.
//! - **The real choices** (an optional group, an alternation, a lazy run,
//!   which comma of a list) are tried in the engine's order, and where one
//!   choice can never succeed after another failed, the comment says so.
//! - **Leftmost start**: a `test`, an `exec` or a global loop tries the
//!   places a match can start in order.
//!
//! **Case.** `i` without `u`: an ASCII letter matches its two ASCII cases and
//! no other unit, no unit from U+0080 matches an ASCII unit, every class here
//! is ASCII. A name built into a pattern (`escapeRegExp(name)`) is a literal
//! ([`Lit`]); one outside ASCII would be compared through V8's
//! canonicalization (each unit's upper case by the running Node's tables),
//! which nothing here reads: such a literal is not exact and the call defers.
//! `\s` is JavaScript's set (`jstext::is_space`), `\w` and `\b` are ASCII.
//!
//! Nothing here depends on the V8 version: no pattern runs through the layer.

use crate::jstext::{is_line_terminator as is_lt, is_space as sp, is_word as is_w};

/// `[A-Za-z_]`.
#[inline]
pub fn is_word_start(u: u16) -> bool {
    matches!(u, 0x41..=0x5A | 0x61..=0x7A | 0x5F)
}

/// `\b` at `i` of `t` (ASCII word units; the ends of the text count as none).
#[inline]
pub fn bnd(t: &[u16], i: usize) -> bool {
    let a = i > 0 && is_w(t[i - 1]);
    let b = i < t.len() && is_w(t[i]);
    a != b
}

/// The end of the run of `\s` from `i`.
#[inline]
pub fn skip_sp(t: &[u16], mut i: usize) -> usize {
    while i < t.len() && sp(t[i]) {
        i += 1;
    }
    i
}

/// The start of the run of `\s` that ends at `i`.
#[inline]
pub fn back_sp(t: &[u16], mut i: usize) -> usize {
    while i > 0 && sp(t[i - 1]) {
        i -= 1;
    }
    i
}

/// Whether `t[i..]` starts with the ASCII word `w` (written lower case) under
/// `i` without `u`: an ASCII letter in either case, any other unit as itself.
#[inline]
pub fn ci_at(t: &[u16], i: usize, w: &[u8]) -> bool {
    if i + w.len() > t.len() {
        return false;
    }
    w.iter().enumerate().all(|(k, &c)| {
        let u = t[i + k];
        u < 0x80 && (u as u8).to_ascii_lowercase() == c
    })
}

/// Whether `t[i..]` starts with `w` exactly.
#[inline]
pub fn at(t: &[u16], i: usize, w: &[u8]) -> bool {
    i + w.len() <= t.len() && w.iter().enumerate().all(|(k, &c)| t[i + k] == c as u16)
}

/// The end of the maximal run of units `f` holds, from `i`.
#[inline]
pub fn run(t: &[u16], mut i: usize, f: impl Fn(u16) -> bool) -> usize {
    while i < t.len() && f(t[i]) {
        i += 1;
    }
    i
}

/// `[\w.]`.
#[inline]
pub fn is_w_dot(u: u16) -> bool {
    is_w(u) || u == b'.' as u16
}

/// An ASCII identifier `[A-Za-z_]\w*` at `i`: its end.
#[inline]
pub fn ident_at(t: &[u16], i: usize) -> Option<usize> {
    (i < t.len() && is_word_start(t[i])).then(|| run(t, i + 1, is_w))
}

/// `[A-Za-z_][\w.]*` at `i`: its end.
#[inline]
pub fn dotted_at(t: &[u16], i: usize) -> Option<usize> {
    (i < t.len() && is_word_start(t[i])).then(|| run(t, i + 1, is_w_dot))
}

/// `/^[A-Za-z_]\w*$/.test(s)`.
pub fn is_ident(s: &[u16]) -> bool {
    ident_at(s, 0) == Some(s.len())
}

/// `/^[A-Za-z_][\w.]*$/.test(s)`.
pub fn is_dotted(s: &[u16]) -> bool {
    dotted_at(s, 0) == Some(s.len())
}

/// `s.toLowerCase()` of an ASCII-only text (the callers' texts are made of
/// ASCII classes); any other unit kept.
pub fn ascii_lower(s: &[u16]) -> Vec<u16> {
    s.iter().map(|&u| if (0x41..=0x5A).contains(&u) { u + 32 } else { u }).collect()
}

/// A literal (an escaped name built into a pattern) compared under `i`
/// without `u`. Only an ASCII literal is read: each of its letters matches
/// its two ASCII cases, any other unit itself, and no text unit from U+0080
/// matches an ASCII unit. A literal outside ASCII would need V8's
/// canonicalization (a unit's upper case, by the running Node's tables), so
/// it is not exact here and the caller defers (`Lit::new` answers `None`).
pub struct Lit {
    units: Vec<u16>,
}

impl Lit {
    /// `None`: not exact (a unit outside ASCII).
    pub fn new(units: &[u16]) -> Option<Lit> {
        units.iter().all(|&u| u < 0x80).then(|| Lit { units: units.iter().map(|&u| if (0x41..=0x5A).contains(&u) { u + 32 } else { u }).collect() })
    }
    pub fn len(&self) -> usize {
        self.units.len()
    }
    pub fn is_empty(&self) -> bool {
        self.units.is_empty()
    }
    pub fn first(&self) -> Option<u16> {
        self.units.first().copied()
    }
    /// The blanks it starts with (a name whose leading blanks a `\s+` before it gives back).
    pub fn leading_blanks(&self) -> usize {
        self.units.iter().take_while(|&&u| sp(u)).count()
    }
    /// Whether the literal matches at `i` of `t` (ASCII alone: always exact).
    pub fn at(&self, t: &[u16], i: usize) -> bool {
        if i + self.units.len() > t.len() {
            return false;
        }
        self.units.iter().enumerate().all(|(k, &c)| {
            let u = t[i + k];
            u < 0x80 && (if (0x41..=0x5A).contains(&u) { u + 32 } else { u }) == c
        })
    }
}

/// `\b<lit>\b`: whether the literal at `i` has a boundary before and after it
/// (the units at its edges read from the text, as V8 reads them).
fn lit_bounded(t: &[u16], i: usize, n: usize) -> bool {
    bnd(t, i) && bnd(t, i + n)
}

/// `new RegExp(`\\b${escapeRegExp(name)}\\b`, 'i').test(t)` (a `mentions`
/// test), and with `g` its matches from `from` (`exec` in a loop).
pub fn word_matches(t: &[u16], lit: &Lit, from: usize) -> Option<usize> {
    let n = lit.len();
    if n == 0 {
        // `\b\b`: a boundary anywhere from `from`.
        return (from..=t.len()).find(|&i| bnd(t, i));
    }
    let mut i = from;
    while i + n <= t.len() {
        if lit.at(t, i) && lit_bounded(t, i, n) {
            return Some(i);
        }
        i += 1;
    }
    None
}

// ---------------------------------------------------------------------------
// The comment and string strips (`.replace(/…/g, ' ')`)
// ---------------------------------------------------------------------------

/// What a strip pattern's alternatives are. The alternatives of each pattern
/// start with distinct units (`/`, `{`, `(`, `'`), so the order they are
/// written in never decides a match.
#[derive(Clone, Copy, Debug)]
pub struct Strip {
    /// `\/\/.*$` without `m` (`ToEnd`: only where no line terminator follows),
    /// with `m` (`ToLineEnd`), or `\/\/[^\n]*` (`ToLf`).
    pub line: Line,
    /// `\{[^}]*\}`.
    pub brace: bool,
    /// `\(\*.*?\*\)` (`SameLine`) or `\(\*[\s\S]*?\*\)` (`Any`).
    pub paren: Paren,
    /// `'[^']*'` (`Simple`) or `'(?:[^']|'')*'` (`Doubled`).
    pub quote: Quote,
    /// The replacement: `' '`, or `''` (`None`).
    pub with: Option<u16>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Line {
    No,
    ToEnd,
    ToLineEnd,
    ToLf,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Paren {
    No,
    SameLine,
    Any,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Quote {
    No,
    Simple,
    Doubled,
}

/// `/\/\/.*$|\{[^}]*\}|\(\*.*?\*\)|'(?:[^']|'')*'/g` → `' '` (declaredAsLocal, localTypeText).
pub const S_LOCALS: Strip = Strip { line: Line::ToEnd, brace: true, paren: Paren::SameLine, quote: Quote::Doubled, with: Some(32) };
/// `/\/\/.*$|\{[^}]*\}|'[^']*'/g` → `' '` (declaredInRoutine).
pub const S_ROUTINE: Strip = Strip { line: Line::ToEnd, brace: true, paren: Paren::No, quote: Quote::Simple, with: Some(32) };
/// `/\/\/.*$|\{[^}]*\}|\(\*.*?\*\)/g` → `' '` (declaredForward, declaredTypeText, aliasedTypeText).
pub const S_COMMENTS: Strip = Strip { line: Line::ToEnd, brace: true, paren: Paren::SameLine, quote: Quote::No, with: Some(32) };
/// `/\/\/.*$|\{[^}]*\}/gm` → `' '` (defaultPropertyType).
pub const S_PROPERTY: Strip = Strip { line: Line::ToLineEnd, brace: true, paren: Paren::No, quote: Quote::No, with: Some(32) };
/// `/\/\/.*$|\{[^}]*\}/g` → `' '` (resultTypeText).
pub const S_RESULT: Strip = Strip { line: Line::ToEnd, brace: true, paren: Paren::No, quote: Quote::No, with: Some(32) };
/// `/\{[^}]*\}|\/\/.*$/gm` → `' '` (hierarchyInProject).
pub const S_HEAD: Strip = Strip { line: Line::ToLineEnd, brace: true, paren: Paren::No, quote: Quote::No, with: Some(32) };
/// `/\/\/.*$|\{[^}]*\}/g` → `''` (classThroughAliases).
pub const S_ALIAS: Strip = Strip { line: Line::ToEnd, brace: true, paren: Paren::No, quote: Quote::No, with: None };
/// `/\{[^}]*\}|\(\*[\s\S]*?\*\)|\/\/[^\n]*/g` → `' '` (withSubjectsAt's clean, unitsIncludedInUses).
pub const S_CLEAN: Strip = Strip { line: Line::ToLf, brace: true, paren: Paren::Any, quote: Quote::No, with: Some(32) };

/// The next place of a unit from a position, looked up in increasing
/// positions (a cursor: a search from `p` that found `a` answers every later
/// `p'` up to `a`, and one that found none answers none for every later `p'`).
pub struct NextOf {
    unit: u16,
    from: usize,
    searched: bool,
    at: Option<usize>,
}

impl NextOf {
    pub fn new(unit: u16) -> NextOf {
        NextOf { unit, from: 0, searched: false, at: None }
    }
    /// The first place at or after `p` that holds the unit.
    pub fn get(&mut self, t: &[u16], p: usize) -> Option<usize> {
        if self.searched && p >= self.from {
            match self.at {
                Some(a) if a >= p => return Some(a),
                None => return None,
                _ => {}
            }
        }
        let found = t[p.min(t.len())..].iter().position(|&u| u == self.unit).map(|k| p + k);
        self.from = p;
        self.searched = true;
        self.at = found;
        found
    }
}

/// The next place of a two-unit token, as [`NextOf`].
struct NextPair {
    a: u16,
    b: u16,
    from: usize,
    searched: bool,
    at: Option<usize>,
}

impl NextPair {
    fn new(a: u16, b: u16) -> NextPair {
        NextPair { a, b, from: 0, searched: false, at: None }
    }
    fn get(&mut self, t: &[u16], p: usize) -> Option<usize> {
        if self.searched && p >= self.from {
            match self.at {
                Some(a) if a >= p => return Some(a),
                None => return None,
                _ => {}
            }
        }
        let mut found = None;
        let mut k = p;
        while k + 1 < t.len() {
            if t[k] == self.a && t[k + 1] == self.b {
                found = Some(k);
                break;
            }
            k += 1;
        }
        self.from = p;
        self.searched = true;
        self.at = found;
        found
    }
}

/// The next line terminator, as [`NextOf`].
pub struct NextLt {
    from: usize,
    searched: bool,
    at: Option<usize>,
    lf_only: bool,
}

impl NextLt {
    pub fn new(lf_only: bool) -> NextLt {
        NextLt { from: 0, searched: false, at: None, lf_only }
    }
    pub fn get(&mut self, t: &[u16], p: usize) -> Option<usize> {
        if self.searched && p >= self.from {
            match self.at {
                Some(a) if a >= p => return Some(a),
                None => return None,
                _ => {}
            }
        }
        let lf = self.lf_only;
        let found = t[p.min(t.len())..].iter().position(|&u| if lf { u == 10 } else { is_lt(u) }).map(|k| p + k);
        self.from = p;
        self.searched = true;
        self.at = found;
        found
    }
}

impl Strip {
    /// `text.replace(pattern, with)` (global): each match replaced, the scan
    /// going on after it. Every query of the cursors is at a later place
    /// than the one before, so the text is read a bounded number of times.
    pub fn apply(&self, t: &[u16]) -> Vec<u16> {
        let mut out = Vec::with_capacity(t.len());
        let mut close_brace = NextOf::new(b'}' as u16);
        let mut quote = NextOf::new(b'\'' as u16);
        let mut star_paren = NextPair::new(b'*' as u16, b')' as u16);
        let mut lt = NextLt::new(self.line == Line::ToLf);
        let mut lt_paren = NextLt::new(false);
        // The last line terminator of the text (`.*$` without `m` holds only after it).
        let last_lt = t.iter().rposition(|&u| is_lt(u));
        let mut i = 0;
        while i < t.len() {
            let c = t[i];
            let end: Option<usize> = if c == b'/' as u16 && self.line != Line::No && t.get(i + 1) == Some(&(b'/' as u16)) {
                match self.line {
                    // `.*` stops at the first line terminator; `$` (no `m`) is the end alone.
                    Line::ToEnd => (last_lt.is_none_or(|l| l < i + 2)).then_some(t.len()),
                    // `$` under `m` holds before any line terminator; `[^\n]*` stops at `\n`.
                    Line::ToLineEnd | Line::ToLf => Some(lt.get(t, i + 2).unwrap_or(t.len())),
                    Line::No => None,
                }
            } else if c == b'{' as u16 && self.brace {
                close_brace.get(t, i + 1).map(|e| e + 1)
            } else if c == b'(' as u16 && self.paren != Paren::No && t.get(i + 1) == Some(&(b'*' as u16)) {
                // The lazy run tries `*)` at each place from `i + 2`; `.` stops at a line terminator.
                match star_paren.get(t, i + 2) {
                    Some(j) if self.paren == Paren::Any || lt_paren.get(t, i + 2).is_none_or(|l| l >= j) => Some(j + 2),
                    _ => None,
                }
            } else if c == b'\'' as u16 && self.quote != Quote::No {
                match self.quote {
                    Quote::Simple => quote.get(t, i + 1).map(|e| e + 1),
                    Quote::Doubled => doubled_quote_end(t, i),
                    Quote::No => None,
                }
            } else {
                None
            };
            match end {
                Some(e) => {
                    if let Some(w) = self.with {
                        out.push(w);
                    }
                    i = e;
                }
                None => {
                    out.push(c);
                    i += 1;
                }
            }
        }
        out
    }
}

/// `'(?:[^']|'')*'` from the quote at `i`: the greedy loop takes every unit
/// that is no quote and every `''`; it ends at a single quote (the match ends
/// after it) or at the end of the text, where giving back iterations finds the
/// first quote of the last `''` taken (none: no match at `i`). From the end,
/// no later quote follows a failed start, so a failed scan is not repeated.
pub fn doubled_quote_end(t: &[u16], i: usize) -> Option<usize> {
    let q = b'\'' as u16;
    let mut k = i + 1;
    let mut last_pair = None;
    while k < t.len() {
        if t[k] != q {
            k += 1;
        } else if t.get(k + 1) == Some(&q) {
            last_pair = Some(k);
            k += 2;
        } else {
            return Some(k + 1);
        }
    }
    last_pair.map(|p| p + 1)
}

// ---------------------------------------------------------------------------
// The reference's own small readers
// ---------------------------------------------------------------------------

/// `PARENLESS`: `/^\{(call|read|ref|recv|args)(?:=([^@}]+))?(?:@([^}]+))?\}\.(.+)$/`.
/// The mode is the one word of the five followed by `=`, `@` or `}` (no two
/// share a prefix that one of those follows); `[^@}]+` and `[^}]+` are
/// maximal (a unit given back is one the next item cannot take); `.+$`
/// holds when the rest is not empty and has no line terminator.
pub struct Parenless {
    pub mode: &'static str,
    pub target: Option<(usize, usize)>,
    pub class: Option<(usize, usize)>,
    pub rest: (usize, usize),
}

pub fn parenless(t: &[u16]) -> Option<Parenless> {
    if t.first() != Some(&(b'{' as u16)) {
        return None;
    }
    let mode = ["call", "read", "ref", "recv", "args"].into_iter().find(|w| {
        at(t, 1, w.as_bytes()) && matches!(t.get(1 + w.len()).copied(), Some(0x3D) | Some(0x40) | Some(0x7D))
    })?;
    let mut p = 1 + mode.len();
    let mut target = None;
    if t[p] == b'=' as u16 {
        let q = run(t, p + 1, |u| u != b'@' as u16 && u != b'}' as u16);
        if q == p + 1 {
            return None;
        }
        target = Some((p + 1, q));
        p = q;
    }
    let mut class = None;
    if t.get(p) == Some(&(b'@' as u16)) {
        let q = run(t, p + 1, |u| u != b'}' as u16);
        if q == p + 1 {
            return None;
        }
        class = Some((p + 1, q));
        p = q;
    }
    if !(t.get(p) == Some(&(b'}' as u16)) && t.get(p + 1) == Some(&(b'.' as u16))) {
        return None;
    }
    let rest = (p + 2, t.len());
    if rest.0 >= rest.1 || t[rest.0..].iter().any(|&u| is_lt(u)) {
        return None;
    }
    Some(Parenless { mode, target, class, rest })
}

/// `INHERITED`: `/^\{inherited(?:\/(\d+))?@([^}]+)\}\.([A-Za-z_]\w*)$/`; the
/// digits are maximal (a `@` must follow), the class runs to the first `}`.
pub struct Inherited {
    pub digits: Option<(usize, usize)>,
    pub class: (usize, usize),
    pub name: (usize, usize),
}

pub fn inherited(t: &[u16]) -> Option<Inherited> {
    if !at(t, 0, b"{inherited") {
        return None;
    }
    let mut p = 10;
    let mut digits = None;
    if t.get(p) == Some(&(b'/' as u16)) {
        let q = run(t, p + 1, |u| (0x30..=0x39).contains(&u));
        if q == p + 1 {
            return None;
        }
        digits = Some((p + 1, q));
        p = q;
    }
    if t.get(p) != Some(&(b'@' as u16)) {
        return None;
    }
    let q = run(t, p + 1, |u| u != b'}' as u16);
    if q == p + 1 || !(t.get(q) == Some(&(b'}' as u16)) && t.get(q + 1) == Some(&(b'.' as u16))) {
        return None;
    }
    let name = (q + 2, t.len());
    if !is_ident(&t[name.0..]) {
        return None;
    }
    Some(Inherited { digits, class: (p + 1, q), name })
}

/// `/^\s*(?:\^\s*)?\./.test(s)`: blanks, perhaps `^` and blanks, then `.`
/// (a shorter blank run leaves a blank where `^` or `.` is wanted).
pub fn dot_follows(s: &[u16]) -> bool {
    let i = skip_sp(s, 0);
    if s.get(i) == Some(&(b'.' as u16)) {
        return true;
    }
    if s.get(i) == Some(&(b'^' as u16)) {
        let j = skip_sp(s, i + 1);
        return s.get(j) == Some(&(b'.' as u16));
    }
    false
}

/// `pascalParameterGroups(signature)`: the text between the parentheses
/// split at the `;`s outside brackets and strings (spans); `Some([])` with no
/// `(`, `None` when the list doesn't close. A string ends at a quote no quote
/// follows (`''` is one inside); the loop's own `i++` steps past it.
pub fn parameter_groups(t: &[u16]) -> Option<Vec<(usize, usize)>> {
    let q = b'\'' as u16;
    let Some(open) = t.iter().position(|&u| u == b'(' as u16) else {
        return Some(Vec::new());
    };
    let mut groups = Vec::new();
    let mut depth: i64 = 0;
    let mut start = open + 1;
    let mut i = open;
    while i < t.len() {
        let c = t[i];
        if c == q {
            i += 1;
            while i < t.len() && !(t[i] == q && t.get(i + 1) != Some(&q)) {
                i += if t[i] == q { 2 } else { 1 };
            }
        } else if c == b'(' as u16 || c == b'[' as u16 {
            depth += 1;
        } else if c == b')' as u16 || c == b']' as u16 {
            depth -= 1;
            if depth == 0 {
                groups.push((start, i));
                return Some(groups);
            }
        } else if c == b';' as u16 && depth == 1 {
            groups.push((start, i));
            start = i + 1;
        }
        i += 1;
    }
    None
}

/// `groupNames(group).length`: the names a parameter group declares. The
/// text before its `:`, with `/\[[^\]]*\]/g` and then
/// `/\b(?:const|constref|var|out)\b/gi` replaced by a blank, split at `,`,
/// the parts not blank counted.
pub fn group_name_count(g: &[u16]) -> usize {
    let colon = g.iter().position(|&u| u == b':' as u16);
    let head = match colon {
        Some(c) => &g[..c],
        None => g,
    };
    // `[` to the first `]` after it; one that never closes takes nothing (and no later `[` closes either).
    let mut a: Vec<u16> = Vec::with_capacity(head.len());
    let mut close = NextOf::new(b']' as u16);
    let mut i = 0;
    while i < head.len() {
        if head[i] == b'[' as u16 {
            if let Some(e) = close.get(head, i + 1) {
                a.push(32);
                i = e + 1;
                continue;
            }
        }
        a.push(head[i]);
        i += 1;
    }
    let b = replace_passing_words(&a);
    // `split(',')` then the parts whose `trim()` is not empty.
    b.split(|&u| u == b',' as u16).filter(|p| p.iter().any(|&u| !sp(u))).count()
}

/// `s.replace(/\b(?:const|constref|var|out)\b/gi, ' ')`: at each place with a
/// boundary before, the alternatives in order, each with a boundary after
/// (`const` fails where `constref` goes on).
pub fn replace_passing_words(s: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        if bnd(s, i) {
            if let Some(w) = [&b"const"[..], b"constref", b"var", b"out"].into_iter().find(|w| ci_at(s, i, w) && bnd(s, i + w.len())) {
                out.push(32);
                i += w.len();
                continue;
            }
        }
        out.push(s[i]);
        i += 1;
    }
    out
}

/// `pascalParameterRange(signature)`: the fewest and most arguments.
pub fn parameter_range(t: &[u16]) -> Option<(f64, f64)> {
    let groups = parameter_groups(t)?;
    let (mut min, mut max) = (0.0, 0.0);
    for (s, e) in groups {
        let g = &t[s..e];
        let names = group_name_count(g) as f64;
        max += names;
        let colon = g.iter().position(|&u| u == b':' as u16);
        if colon.is_none_or(|c| !g[c..].contains(&(b'=' as u16))) {
            min += names;
        }
    }
    Some((min, max))
}

/// `pascalParameterTypes(signature)`: each parameter's `"<passed> <type>"`,
/// lowercased; `Some(None)` when the list doesn't close (the reference's
/// null); `None` when a type holds a unit outside ASCII and no case tables
/// are held (the caller defers).
pub fn parameter_types(t: &[u16]) -> Option<Option<Vec<Vec<u16>>>> {
    let Some(groups) = parameter_groups(t) else { return Some(None) };
    let mut types = Vec::new();
    for (s, e) in groups {
        let g = &t[s..e];
        let colon = g.iter().position(|&u| u == b':' as u16);
        let passed = passed_keyword(g).map(|(a, b)| ascii_lower(&g[a..b])).unwrap_or_default();
        let ty: Vec<u16> = match colon {
            None => Vec::new(),
            Some(c) => {
                // `.replace(/=[\s\S]*$/, '')`: from the first `=` on.
                let rest = &g[c + 1..];
                let rest = match rest.iter().position(|&u| u == b'=' as u16) {
                    Some(k) => &rest[..k],
                    None => rest,
                };
                // `.replace(/\s+/g, ' ').trim().toLowerCase()`.
                let collapsed = collapse_blanks(rest);
                let trimmed = crate::jstext::trim(&collapsed);
                crate::jsstring::to_lower_case(trimmed)?
            }
        };
        let mut one = passed;
        one.push(32);
        one.extend_from_slice(&ty);
        for _ in 0..group_name_count(g) {
            types.push(one.clone());
        }
    }
    Some(Some(types))
}

/// `/^\s*(?:\[[^\]]*\]\s*)*(const|constref|var|out)\b/i.exec(group)?.[1]`:
/// the attribute groups are taken whole while they close (a group given
/// back leaves `[` where the keyword is wanted), then the keywords in order.
pub fn passed_keyword(g: &[u16]) -> Option<(usize, usize)> {
    let mut i = skip_sp(g, 0);
    while g.get(i) == Some(&(b'[' as u16)) {
        match g[i + 1..].iter().position(|&u| u == b']' as u16) {
            Some(k) => i = skip_sp(g, i + 1 + k + 1),
            None => break,
        }
    }
    [&b"const"[..], b"constref", b"var", b"out"].into_iter().find(|w| ci_at(g, i, w) && bnd(g, i + w.len())).map(|w| (i, i + w.len()))
}

/// `s.replace(/\s+/g, ' ')`.
pub fn collapse_blanks(s: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        if sp(s[i]) {
            out.push(32);
            i = skip_sp(s, i);
        } else {
            out.push(s[i]);
            i += 1;
        }
    }
    out
}

/// `needsArguments(routine)`: the signature trimmed starts with `(`; its
/// first parenthesis that brings the depth back to 0 ends the list (else the
/// end); a part between `;`s that is not blank and has no `=` needs an argument.
pub fn needs_arguments(signature: Option<&[u16]>) -> bool {
    let Some(sig) = signature else { return false };
    let s = crate::jstext::trim(sig);
    if s.first() != Some(&(b'(' as u16)) {
        return false;
    }
    let mut depth: i64 = 0;
    let mut end = s.len();
    for (i, &u) in s.iter().enumerate() {
        if u == b'(' as u16 {
            depth += 1;
        } else if u == b')' as u16 {
            depth -= 1;
            if depth == 0 {
                end = i;
                break;
            }
        }
    }
    s[1..end.max(1)].split(|&u| u == b';' as u16).any(|p| crate::jstext::trim(p).iter().next().is_some() && !p.contains(&(b'=' as u16)))
}

/// `conditionDepthAfter(text, depth)`: each `/\{\$(ifdef|ifndef|ifopt|ifend|endif|if)\b/gi`
/// in order (the alternatives in that order, each with a boundary after),
/// `endif` / `ifend` closing one (never below 0), the others opening one.
pub fn condition_depth_after(t: &[u16], mut depth: f64) -> f64 {
    let mut i = 0;
    while i + 1 < t.len() {
        if t[i] == b'{' as u16 && t[i + 1] == b'$' as u16 {
            let p = i + 2;
            if let Some(w) = [&b"ifdef"[..], b"ifndef", b"ifopt", b"ifend", b"endif", b"if"].into_iter().find(|w| ci_at(t, p, w) && bnd(t, p + w.len())) {
                depth = if w == b"endif" || w == b"ifend" { crate::resolve::js::max(0.0, depth - 1.0) } else { depth + 1.0 };
                i = p + w.len();
                continue;
            }
        }
        i += 1;
    }
    depth
}

/// One header of `headerClassAt`'s list.
#[derive(Clone, Debug, PartialEq)]
pub struct Header {
    pub line: f64,
    pub class_qn: Option<String>,
    pub routine: bool,
    pub qn: Option<String>,
}

/// `headerClassAt`'s list for a file's lines: each line that starts with one
/// of c, d, e, f, i, o, p, either case, and is an `end;`, `initialization`,
/// `finalization` line or a routine header.
pub fn header_list(lines: &[Vec<u16>]) -> Vec<Header> {
    let mut headers = Vec::new();
    for (i, text) in lines.iter().enumerate() {
        // `text.charCodeAt(0) | 0x20`: NaN for an empty line, which `| 0x20` makes 0x20.
        let first = text.first().map_or(0x20, |&u| u | 0x20);
        if !matches!(first, 0x63 | 0x64 | 0x65 | 0x66 | 0x69 | 0x6f | 0x70) {
            continue;
        }
        // `/^(?:end;|(?:initialization|finalization)\b)/i`.
        if ci_at(text, 0, b"end;") || (ci_at(text, 0, b"initialization") && bnd(text, 14)) || (ci_at(text, 0, b"finalization") && bnd(text, 12)) {
            headers.push(Header { line: (i + 1) as f64, class_qn: None, routine: false, qn: None });
            continue;
        }
        let Some((s, e)) = header_name(text) else { continue };
        // `.replace(/<[^>]*>/g, '').replace(/\s+/g, '').split('.')`.
        let name = strip_angles(&text[s..e]);
        let name: Vec<u16> = name.into_iter().filter(|&u| !sp(u)).collect();
        let parts: Vec<&[u16]> = name.split(|&u| u == b'.' as u16).collect();
        // The name holds ASCII units only (its class is ASCII).
        let join = |ps: &[&[u16]]| ps.iter().map(|p| String::from_utf16_lossy(p)).collect::<Vec<_>>().join("::");
        let class_qn = (parts.len() > 1).then(|| join(&parts[..parts.len() - 1]));
        headers.push(Header { line: (i + 1) as f64, class_qn, routine: true, qn: Some(join(&parts)) });
    }
    headers
}

/// `/<[^>]*>/g` → `''`: a `<` to the first `>` after it (one with none keeps the rest).
pub fn strip_angles(s: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(s.len());
    let mut close = NextOf::new(b'>' as u16);
    let mut i = 0;
    while i < s.len() {
        if s[i] == b'<' as u16 {
            if let Some(e) = close.get(s, i + 1) {
                i = e + 1;
                continue;
            }
        }
        out.push(s[i]);
        i += 1;
    }
    out
}

/// The routine keywords of `headerClassAt`'s pattern, in its order.
const HEADER_KEYWORDS: [&[u8]; 5] = [b"procedure", b"function", b"constructor", b"destructor", b"operator"];

/// `/^(?:class\s+)?(?:procedure|function|constructor|destructor|operator)\s+([A-Za-z_][\w.<>, ]*?)\s*[(:;]/i`:
/// group 1's span. `class\s+` is taken when it is there (skipping it leaves
/// `class` where a keyword is wanted), the keywords start with distinct
/// units, each `\s+` is the whole run; the lazy name grows one unit of its
/// class at a time until blanks and one of `(:;` follow. A run of blanks
/// inside the name is skipped once (each place in it reaches the same end).
pub fn header_name(t: &[u16]) -> Option<(usize, usize)> {
    let mut p = 0;
    if ci_at(t, 0, b"class") {
        let q = skip_sp(t, 5);
        if q > 5 {
            p = q;
        }
    }
    let kw = HEADER_KEYWORDS.iter().find(|w| ci_at(t, p, w))?;
    let q = skip_sp(t, p + kw.len());
    if q == p + kw.len() {
        return None;
    }
    if q >= t.len() || !is_word_start(t[q]) {
        return None;
    }
    let in_class = |u: u16| is_w(u) || matches!(u, 0x2E | 0x3C | 0x3E | 0x2C | 0x20);
    let mut k = q + 1;
    let mut blanks_end = 0usize;
    loop {
        // `\s*[(:;]` at k.
        let j = if k < blanks_end { blanks_end } else {
            let j = skip_sp(t, k);
            if j > k {
                blanks_end = j;
            }
            j
        };
        if j < t.len() && matches!(t[j], 0x28 | 0x3A | 0x3B) {
            return Some((q, k));
        }
        if k < t.len() && in_class(t[k]) {
            k += 1;
        } else {
            return None;
        }
    }
}

/// `headerAt(headers, line)`: the last header at or above a line.
pub fn header_at(headers: &[Header], line: f64) -> Option<&Header> {
    let (mut lo, mut hi) = (0i64, headers.len() as i64 - 1);
    let mut hit = None;
    while lo <= hi {
        let mid = (lo + hi) >> 1;
        if headers[mid as usize].line <= line {
            hit = Some(&headers[mid as usize]);
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    hit
}

/// `/^(\s*)(?:class\s+)?(?:procedure|function|constructor|destructor)\s+([A-Za-z_]\w*)/i`
/// (declaredForward): the indent's length and the name's span.
pub fn forward_header(t: &[u16]) -> Option<(usize, (usize, usize))> {
    let indent = skip_sp(t, 0);
    let mut p = indent;
    if ci_at(t, p, b"class") {
        let q = skip_sp(t, p + 5);
        if q > p + 5 {
            p = q;
        }
    }
    let kw = HEADER_KEYWORDS[..4].iter().find(|w| ci_at(t, p, w))?;
    let q = skip_sp(t, p + kw.len());
    if q == p + kw.len() {
        return None;
    }
    let e = ident_at(t, q)?;
    Some((indent, (q, e)))
}

/// `/\bforward\s*;/i.test(s)`.
pub fn says_forward(s: &[u16]) -> bool {
    let mut i = 0;
    while i + 7 <= s.len() {
        if ci_at(s, i, b"forward") && bnd(s, i) {
            let j = skip_sp(s, i + 7);
            if s.get(j) == Some(&(b';' as u16)) {
                return true;
            }
        }
        i += 1;
    }
    false
}

/// `s.split(c).length`: one more than the count of `c`.
pub fn split_count(s: &[u16], c: u16) -> usize {
    s.iter().filter(|&&u| u == c).count() + 1
}

/// `/;\s*$/.test(s)`.
pub fn ends_with_semicolon(s: &[u16]) -> bool {
    let e = back_sp(s, s.len());
    e > 0 && s[e - 1] == b';' as u16
}

/// `/,\s*$/.test(s)`.
pub fn ends_with_comma(s: &[u16]) -> bool {
    let e = back_sp(s, s.len());
    e > 0 && s[e - 1] == b',' as u16
}

/// The least place `T` from which the rest is `\s*;?\s*` to the end: any
/// place at or after it is one (the form keeps its suffixes).
fn tail_semicolon(t: &[u16]) -> usize {
    let e = back_sp(t, t.len());
    if e > 0 && t[e - 1] == b';' as u16 {
        back_sp(t, e - 1)
    } else {
        e
    }
}

/// `/:\s*([A-Za-z_][\w.]*)\s*;?\s*$/.exec(s)?.[1]` (typeOfMember,
/// returnsRoutineType): the leftmost `:` whose blanks and whole name are
/// followed by `\s*;?\s*` to the end (a name given back leaves one of its
/// units there).
pub fn colon_type_at_end(t: &[u16]) -> Option<(usize, usize)> {
    let tail = tail_semicolon(t);
    for (i, &u) in t.iter().enumerate() {
        if u != b':' as u16 {
            continue;
        }
        let s = skip_sp(t, i + 1);
        if let Some(e) = dotted_at(t, s) {
            if e >= tail {
                return Some((s, e));
            }
        }
    }
    None
}

/// `/(?:^|\))\s*:\s*([^;]+?)\s*;?\s*$/.exec(s)?.[1]` (valueTypeOf,
/// resultTypeText): the leftmost start (the text's start, else a `)`); the
/// blanks before `:` are the whole run; after `:`, the lazy group starts
/// where the greedy blanks end and, failing there, one blank earlier at a
/// time; it ends at the least place from which `\s*;?\s*` reaches the end,
/// and holds no `;`.
pub fn result_type(t: &[u16]) -> Option<(usize, usize)> {
    let tail = tail_semicolon(t);
    // The first `;` at or after each place, for the group's test.
    let mut next_semi = vec![t.len(); t.len() + 1];
    for i in (0..t.len()).rev() {
        next_semi[i] = if t[i] == b';' as u16 { i } else { next_semi[i + 1] };
    }
    let try_from = |p: usize| -> Option<(usize, usize)> {
        let q = skip_sp(t, p);
        if t.get(q) != Some(&(b':' as u16)) {
            return None;
        }
        let r = skip_sp(t, q + 1);
        let mut g0 = r;
        loop {
            if g0 < t.len() {
                let k = (g0 + 1).max(tail);
                if next_semi[g0] >= k {
                    return Some((g0, k));
                }
            }
            if g0 == q + 1 {
                return None;
            }
            g0 -= 1;
        }
    };
    if let Some(m) = try_from(0) {
        return Some(m);
    }
    for (i, &u) in t.iter().enumerate() {
        if u == b')' as u16 {
            if let Some(m) = try_from(i + 1) {
                return Some(m);
            }
        }
    }
    None
}

/// `text.replace(/^\s*(?:class\s+)?function\s+[\w.<>, ]*?(?=[(:])/i, '')`
/// (resultTypeText): the lazy run goes through units of its class until
/// `(` or `:` (neither is in the class).
pub fn strip_function_head(t: &[u16]) -> Vec<u16> {
    let p0 = skip_sp(t, 0);
    let mut p = p0;
    if ci_at(t, p, b"class") {
        let q = skip_sp(t, p + 5);
        if q > p + 5 {
            p = q;
        }
    }
    if ci_at(t, p, b"function") {
        let q = skip_sp(t, p + 8);
        if q > p + 8 {
            let in_class = |u: u16| is_w(u) || matches!(u, 0x2E | 0x3C | 0x3E | 0x2C | 0x20);
            let mut k = q;
            loop {
                if k < t.len() && matches!(t[k], 0x28 | 0x3A) {
                    return t[k..].to_vec();
                }
                if k < t.len() && in_class(t[k]) {
                    k += 1;
                } else {
                    break;
                }
            }
        }
    }
    t.to_vec()
}

/// `/^&?([A-Za-z_][\w.]*)(?![\w.]|\s*<)/.exec(t)?.[1]` (typeOfText): the
/// whole name, when blanks and `<` do not follow it (a name given back is
/// followed by one of its own units).
pub fn type_name(t: &[u16]) -> Option<(usize, usize)> {
    let s = if t.first() == Some(&(b'&' as u16)) { 1 } else { 0 };
    let e = dotted_at(t, s)?;
    let j = skip_sp(t, e);
    if t.get(j) == Some(&(b'<' as u16)) {
        return None;
    }
    Some((s, e))
}

/// `/^(?:packed\s+)?array\s*(?:\[[^\]]*\]\s*)?of\s+&?([A-Za-z_][\w.]*)/i.exec(t)?.[1]`.
pub fn array_element(t: &[u16]) -> Option<(usize, usize)> {
    let mut p = 0;
    if ci_at(t, 0, b"packed") {
        let q = skip_sp(t, 6);
        if q > 6 {
            p = q;
        }
    }
    if !ci_at(t, p, b"array") {
        return None;
    }
    let mut q = skip_sp(t, p + 5);
    if t.get(q) == Some(&(b'[' as u16)) {
        if let Some(k) = t[q + 1..].iter().position(|&u| u == b']' as u16) {
            q = skip_sp(t, q + 1 + k + 1);
        }
    }
    if !ci_at(t, q, b"of") {
        return None;
    }
    let r = skip_sp(t, q + 2);
    if r == q + 2 {
        return None;
    }
    let s = if t.get(r) == Some(&(b'&' as u16)) { r + 1 } else { r };
    dotted_at(t, s).map(|e| (s, e))
}

/// `/^[A-Za-z_][\w.]*\s*<\s*(?:[^<>]*,\s*)?&?([A-Za-z_][\w.]*)\s*>/.exec(t)?.[1]`:
/// a generic type's last argument. Of the optional group's commas only the
/// last before the first `<` or `>` can be followed by a name, blanks and
/// `>` (any other has a comma before the `>`); then the group skipped.
pub fn generic_element(t: &[u16]) -> Option<(usize, usize)> {
    let e = dotted_at(t, 0)?;
    let p = skip_sp(t, e);
    if t.get(p) != Some(&(b'<' as u16)) {
        return None;
    }
    let q = skip_sp(t, p + 1);
    let name_then_close = |s: usize| -> Option<(usize, usize)> {
        let s = if t.get(s) == Some(&(b'&' as u16)) { s + 1 } else { s };
        let e = dotted_at(t, s)?;
        let k = skip_sp(t, e);
        (t.get(k) == Some(&(b'>' as u16))).then_some((s, e))
    };
    let run_end = run(t, q, |u| u != b'<' as u16 && u != b'>' as u16);
    if let Some(c) = t[q..run_end].iter().rposition(|&u| u == b',' as u16) {
        if let Some(m) = name_then_close(skip_sp(t, q + c + 1)) {
            return Some(m);
        }
    }
    name_then_close(q)
}

/// `/^(?:.*\S)\s+as\s+&?([A-Za-z_][\w.]*)$/i.exec(text)?.[1]` (withSubjectType's
/// cast). The name runs to the end, so it is the trailing run of `[\w.]`
/// (its start must be a letter or `_`); before it perhaps `&`, the whole
/// blank run, `as`, the whole blank run, and some unit that is no blank
/// (`.*` holds no line terminator: the subject is cleaned of them).
pub fn cast_type(t: &[u16]) -> Option<(usize, usize)> {
    let e = t.len();
    let mut s = e;
    while s > 0 && is_w_dot(t[s - 1]) {
        s -= 1;
    }
    if s == e || !is_word_start(t[s]) {
        return None;
    }
    let mut q = s;
    if q > 0 && t[q - 1] == b'&' as u16 {
        q -= 1;
    }
    let p = back_sp(t, q);
    if p == q || p < 2 || !ci_at(t, p - 2, b"as") {
        return None;
    }
    let r = back_sp(t, p - 2);
    if r == p - 2 || r == 0 {
        return None;
    }
    // `.*` before the `\S` holds no line terminator.
    if t[..r].iter().any(|&u| is_lt(u)) {
        return None;
    }
    Some((s, e))
}

/// `/^(?:class|record)\s+helper\s*(?:\(\s*&?([A-Za-z_][\w.]*)\s*\))?\s*for\s+&?([A-Za-z_][\w.]*)/i`
/// (helperHead): the parent's span and the helped type's.
pub fn helper_head(t: &[u16]) -> Option<(Option<(usize, usize)>, (usize, usize))> {
    let k = if ci_at(t, 0, b"class") { 5 } else if ci_at(t, 0, b"record") { 6 } else { return None };
    let p = skip_sp(t, k);
    if p == k || !ci_at(t, p, b"helper") {
        return None;
    }
    let mut q = skip_sp(t, p + 6);
    let mut parent = None;
    if t.get(q) == Some(&(b'(' as u16)) {
        let r = skip_sp(t, q + 1);
        let s = if t.get(r) == Some(&(b'&' as u16)) { r + 1 } else { r };
        if let Some(e) = dotted_at(t, s) {
            let c = skip_sp(t, e);
            if t.get(c) == Some(&(b')' as u16)) {
                parent = Some((s, e));
                q = c + 1;
            }
        }
    }
    let f = skip_sp(t, q);
    if !ci_at(t, f, b"for") {
        return None;
    }
    let g = skip_sp(t, f + 3);
    if g == f + 3 {
        return None;
    }
    let s = if t.get(g) == Some(&(b'&' as u16)) { g + 1 } else { g };
    let e = dotted_at(t, s)?;
    Some((parent, (s, e)))
}

/// `/=\s*class\s*(?:sealed|abstract)?\s*\(([^)]*)\)/i.exec(head)?.[1]`
/// (declaredSupertypes, Pascal): the leftmost `=` it holds at.
pub fn class_parents(t: &[u16]) -> Option<(usize, usize)> {
    for (i, &u) in t.iter().enumerate() {
        if u != b'=' as u16 {
            continue;
        }
        let p = skip_sp(t, i + 1);
        if !ci_at(t, p, b"class") {
            continue;
        }
        let q = skip_sp(t, p + 5);
        let after_word = if ci_at(t, q, b"sealed") { Some(q + 6) } else if ci_at(t, q, b"abstract") { Some(q + 8) } else { None };
        // With the word taken, then without it (`(` where the word is fails).
        for r0 in after_word.into_iter().chain(std::iter::once(q)) {
            let r = skip_sp(t, r0);
            if t.get(r) == Some(&(b'(' as u16)) {
                match t[r + 1..].iter().position(|&u| u == b')' as u16) {
                    Some(k) => return Some((r + 1, r + 1 + k)),
                    // No `)` after this `(`: none after any later one either (one scan, not one a `=`).
                    None => return None,
                }
            }
        }
    }
    None
}

/// `[...text.matchAll(/([A-Za-z_][\w.:\\]*)/g)].map((m) => m[1].split(/::|\.|\\/).pop())`
/// with `metaclass` and `object` left out (declaredSupertypes' `names`).
pub fn supertype_names(t: &[u16]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < t.len() {
        if !is_word_start(t[i]) {
            i += 1;
            continue;
        }
        let e = run(t, i + 1, |u| is_w(u) || matches!(u, 0x2E | 0x3A | 0x5C));
        let m = &t[i..e];
        // `split(/::|\.|\\/)` left to right: the last piece.
        let mut last = 0;
        let mut k = 0;
        while k < m.len() {
            if m[k] == b':' as u16 && m.get(k + 1) == Some(&(b':' as u16)) {
                last = k + 2;
                k += 2;
            } else if m[k] == b'.' as u16 || m[k] == b'\\' as u16 {
                last = k + 1;
                k += 1;
            } else {
                k += 1;
            }
        }
        let piece = String::from_utf16_lossy(&m[last..]);
        if piece != "metaclass" && piece != "object" {
            out.push(piece);
        }
        i = e;
    }
    out
}

/// `/=\s*(?:disp)?interface\s*\(\s*&?([A-Za-z_][\w.]*)/i.exec(head)?.[1]` (hierarchyInProject).
pub fn interface_parent(t: &[u16]) -> Option<(usize, usize)> {
    for (i, &u) in t.iter().enumerate() {
        if u != b'=' as u16 {
            continue;
        }
        let p = skip_sp(t, i + 1);
        let p = if ci_at(t, p, b"disp") && ci_at(t, p + 4, b"interface") { p + 4 } else { p };
        if !ci_at(t, p, b"interface") {
            continue;
        }
        let q = skip_sp(t, p + 9);
        if t.get(q) != Some(&(b'(' as u16)) {
            continue;
        }
        let r = skip_sp(t, q + 1);
        let s = if t.get(r) == Some(&(b'&' as u16)) { r + 1 } else { r };
        if let Some(e) = dotted_at(t, s) {
            return Some((s, e));
        }
    }
    None
}

/// `/=\s*(?:packed\s+)?object\s*\(/i.test(head)`.
pub fn is_object_head(t: &[u16]) -> bool {
    for (i, &u) in t.iter().enumerate() {
        if u != b'=' as u16 {
            continue;
        }
        let p = skip_sp(t, i + 1);
        let mut q = p;
        if ci_at(t, p, b"packed") {
            let r = skip_sp(t, p + 6);
            if r > p + 6 && ci_at(t, r, b"object") {
                q = r;
            }
        }
        if ci_at(t, q, b"object") {
            let r = skip_sp(t, q + 6);
            if t.get(r) == Some(&(b'(' as u16)) {
                return true;
            }
        }
    }
    false
}

/// `/\bproperty\s+\w+\s*\[[^\]]*\][^;]*;\s*default\s*;/i.test(text)`
/// (defaultPropertyType). Every part is a whole run or a run to the first of
/// its stop unit, so each `property` has one reading; the next `]` and `;`
/// are cursors (the places asked only grow).
pub fn says_default_property(t: &[u16]) -> bool {
    let mut close = NextOf::new(b']' as u16);
    let mut semi = NextOf::new(b';' as u16);
    let mut i = 0;
    while i + 8 <= t.len() {
        if ci_at(t, i, b"property") && bnd(t, i) {
            let p = skip_sp(t, i + 8);
            if p > i + 8 {
                let q = run(t, p, is_w);
                if q > p {
                    let r = skip_sp(t, q);
                    if t.get(r) == Some(&(b'[' as u16)) {
                        if let Some(c) = close.get(t, r + 1) {
                            if let Some(s) = semi.get(t, c + 1) {
                                let d = skip_sp(t, s + 1);
                                if ci_at(t, d, b"default") {
                                    let e = skip_sp(t, d + 7);
                                    if t.get(e) == Some(&(b';' as u16)) {
                                        return true;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        i += 1;
    }
    false
}

/// `/\bproperty\s+${name}\s*\[/i.test(line)` (valueTypeOf's array property).
/// The blanks before the name are the whole run unless the name starts with
/// a blank (then each shorter run is tried, as the engine gives units back).
pub fn says_array_property(t: &[u16], name: &Lit) -> bool {
    let mut i = 0;
    while i + 8 <= t.len() {
        if ci_at(t, i, b"property") && bnd(t, i) {
            let b = skip_sp(t, i + 8);
            if b > i + 8 {
                let first_blank = name.first().is_some_and(sp);
                let mut e = b;
                loop {
                    if name.at(t, e) {
                        let k = skip_sp(t, e + name.len());
                        if t.get(k) == Some(&(b'[' as u16)) {
                            return true;
                        }
                    }
                    if !first_blank || e == i + 9 {
                        break;
                    }
                    e -= 1;
                }
            }
        }
        i += 1;
    }
    false
}

/// `/^(?:reference\s+to\s+)?(?:procedure|function)\b/i.test(t)` (PROCEDURAL_TYPE).
pub fn is_procedural_type(t: &[u16]) -> bool {
    let kw = |p: usize| (ci_at(t, p, b"procedure") && bnd(t, p + 9)) || (ci_at(t, p, b"function") && bnd(t, p + 8));
    if ci_at(t, 0, b"reference") {
        let p = skip_sp(t, 9);
        if p > 9 && ci_at(t, p, b"to") {
            let q = skip_sp(t, p + 2);
            if q > p + 2 && kw(q) {
                return true;
            }
        }
    }
    kw(0)
}

/// `/^(?:type\s+)?([A-Za-z_][\w.]*)/i.exec(t)?.[1]`: after `type` and blanks
/// when a name follows them; else from the start (`type` itself is a name).
pub fn verdict_type_name(t: &[u16]) -> Option<(usize, usize)> {
    if ci_at(t, 0, b"type") {
        let p = skip_sp(t, 4);
        if p > 4 {
            if let Some(e) = dotted_at(t, p) {
                return Some((p, e));
            }
        }
    }
    dotted_at(t, 0).map(|e| (0, e))
}

/// `/^t\w*(?:event|proc|method|callback)$/.test(s)` on a name of `\w` units.
pub fn rtl_routine_type_name(s: &[u16]) -> bool {
    if s.first() != Some(&(b't' as u16)) || !s.iter().all(|&u| is_w(u)) {
        return false;
    }
    [&b"event"[..], b"proc", b"method", b"callback"].into_iter().any(|w| s.len() > w.len() && at(s, s.len() - w.len(), w))
}

/// `/=\s*(?:\^|class\s+of\b)?\s*([A-Za-z_][\w.]*)\s*;/i.exec(line)?.[1]`
/// (classThroughAliases): at each `=`, with the group (`^`, or `class`,
/// blanks, `of` and a boundary) and then without it.
pub fn alias_target(t: &[u16]) -> Option<(usize, usize)> {
    for (i, &u) in t.iter().enumerate() {
        if u != b'=' as u16 {
            continue;
        }
        let p = skip_sp(t, i + 1);
        let mut starts = Vec::with_capacity(2);
        if t.get(p) == Some(&(b'^' as u16)) {
            starts.push(p + 1);
        } else if ci_at(t, p, b"class") {
            let q = skip_sp(t, p + 5);
            if q > p + 5 && ci_at(t, q, b"of") && bnd(t, q + 2) {
                starts.push(q + 2);
            }
        }
        starts.push(p);
        for s0 in starts {
            let s = skip_sp(t, s0);
            if let Some(e) = dotted_at(t, s) {
                let k = skip_sp(t, e);
                if t.get(k) == Some(&(b';' as u16)) {
                    return Some((s, e));
                }
            }
        }
    }
    None
}

/// `/\b(function|procedure|constructor|destructor|operator)\s/i.exec(line)?.[1]` (routineKeyword), lowercased.
pub fn routine_keyword(t: &[u16]) -> Option<&'static str> {
    let words = ["function", "procedure", "constructor", "destructor", "operator"];
    for i in 0..t.len() {
        if !bnd(t, i) {
            continue;
        }
        for w in words {
            if ci_at(t, i, w.as_bytes()) && t.get(i + w.len()).is_some_and(|&u| sp(u)) {
                return Some(w);
            }
        }
    }
    None
}

/// `/\{\$I(?:NCLUDE)?\s/i.test(t)` (with `i`, the same as `\{\$i(?:nclude)?\s`).
pub fn has_include(t: &[u16]) -> bool {
    let mut i = 0;
    while i + 3 < t.len() {
        if t[i] == b'{' as u16 && t[i + 1] == b'$' as u16 && ci_at(t, i + 2, b"i") {
            let p = i + 3;
            if ci_at(t, p, b"nclude") && t.get(p + 6).is_some_and(|&u| sp(u)) {
                return true;
            }
            if t.get(p).is_some_and(|&u| sp(u)) {
                return true;
            }
        }
        i += 1;
    }
    false
}

/// `/\{\$(?:I|INCLUDE)\s+['"]?([^'"}\s*]+)/i` at `i` (anchored, as with `^`
/// on a directive's text): the name's span. `I` is tried first (`\s+` after
/// it fails on `INCLUDE`'s `N`); a quote is taken when a name follows it.
pub fn include_at(t: &[u16], i: usize) -> Option<(usize, usize)> {
    if !(t.get(i) == Some(&(b'{' as u16)) && t.get(i + 1) == Some(&(b'$' as u16))) {
        return None;
    }
    let name_class = |u: u16| !(u == b'\'' as u16 || u == b'"' as u16 || u == b'}' as u16 || u == b'*' as u16 || sp(u));
    for w in [&b"i"[..], b"include"] {
        if !ci_at(t, i + 2, w) {
            continue;
        }
        let p = i + 2 + w.len();
        let q = skip_sp(t, p);
        if q == p {
            continue;
        }
        let s = if matches!(t.get(q).copied(), Some(0x27) | Some(0x22)) { q + 1 } else { q };
        let e = run(t, s, name_class);
        if e > s {
            return Some((s, e));
        }
        // The quote not taken: a quote is not of the name's class either.
    }
    None
}

/// `text.matchAll(/\{\$(?:I|INCLUDE)\s+['"]?([^'"}\s*]+)/gi)`: each name, in order.
pub fn includes_in(t: &[u16]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut i = 0;
    while i + 1 < t.len() {
        if t[i] == b'{' as u16 {
            if let Some((s, e)) = include_at(t, i) {
                out.push((s, e));
                i = e;
                continue;
            }
        }
        i += 1;
    }
    out
}

/// `text.matchAll(/\buses\b([^;]*);/gi)`: each clause's inside, in order. A
/// `uses` with no `;` after it has none, and neither has any later one.
pub fn uses_clauses(t: &[u16]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut semi = NextOf::new(b';' as u16);
    let mut i = 0;
    while i + 4 <= t.len() {
        if ci_at(t, i, b"uses") && bnd(t, i) && bnd(t, i + 4) {
            match semi.get(t, i + 4) {
                Some(s) => {
                    out.push((i + 4, s));
                    i = s + 1;
                    continue;
                }
                None => break,
            }
        }
        i += 1;
    }
    out
}

/// `/^\{\$(\w+)/.exec(directive)?.[1]`: the word after `{$`.
pub fn directive_word(t: &[u16]) -> Option<(usize, usize)> {
    if !(t.first() == Some(&(b'{' as u16)) && t.get(1) == Some(&(b'$' as u16))) {
        return None;
    }
    let e = run(t, 2, is_w);
    (e > 2).then_some((2, e))
}

/// `typeText.trim().replace(/^\^\s*/, '')` (typeOfText).
pub fn type_text_core(t: &[u16]) -> &[u16] {
    let t = crate::jstext::trim(t);
    if t.first() == Some(&(b'^' as u16)) {
        &t[skip_sp(t, 1)..]
    } else {
        t
    }
}

/// `triviaEnd(text, i)`: after the comment or string at `i`, or `i`.
pub fn trivia_end(t: &[u16], i: usize) -> usize {
    let Some(&c) = t.get(i) else { return i };
    if c == b'{' as u16 {
        return t[i + 1..].iter().position(|&u| u == b'}' as u16).map_or(t.len(), |e| i + 1 + e + 1);
    }
    if c == b'(' as u16 && t.get(i + 1) == Some(&(b'*' as u16)) {
        let mut k = i + 2;
        while k + 1 < t.len() {
            if t[k] == b'*' as u16 && t[k + 1] == b')' as u16 {
                return k + 2;
            }
            k += 1;
        }
        return t.len();
    }
    if c == b'/' as u16 && t.get(i + 1) == Some(&(b'/' as u16)) {
        return t[i + 2..].iter().position(|&u| u == 10).map_or(t.len(), |e| i + 2 + e);
    }
    if c == b'\'' as u16 {
        let mut j = i + 1;
        while j < t.len() {
            let d = t[j];
            if d == b'\'' as u16 {
                if t.get(j + 1) != Some(&(b'\'' as u16)) {
                    return j + 1;
                }
                j += 2;
            } else if d == 10 {
                return j;
            } else {
                j += 1;
            }
        }
        return j;
    }
    i
}

/// `triviaEnd` kept by place for one text: a scan that reaches a comment or
/// string another scan already passed (the `with` subjects of several
/// `with`s before one long comment) answers from the first.
#[derive(Default)]
pub struct Trivia {
    seen: std::collections::HashMap<usize, usize>,
}

impl Trivia {
    pub fn end(&mut self, t: &[u16], i: usize) -> usize {
        let Some(&c) = t.get(i) else { return i };
        if !(c == b'{' as u16 || c == b'(' as u16 || c == b'/' as u16 || c == b'\'' as u16) {
            return i;
        }
        if let Some(&e) = self.seen.get(&i) {
            return e;
        }
        let e = trivia_end(t, i);
        if e > i + 16 {
            self.seen.insert(i, e);
        }
        e
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::resolve::js::units;

    #[test]
    fn strips_as_the_patterns_do() {
        let s = |strip: Strip, t: &str| String::from_utf16(&strip.apply(&units(t))).unwrap();
        assert_eq!(s(S_LOCALS, "a // b"), "a  ");
        assert_eq!(s(S_LOCALS, "a // b\r c"), "a // b\r c");
        assert_eq!(s(S_PROPERTY, "a // b\r c"), "a  \r c");
        assert_eq!(s(S_LOCALS, "x{c}y(*d*)z'e''f'w"), "x y z w");
        assert_eq!(s(S_LOCALS, "x'a''b"), "x 'b");
        assert_eq!(s(S_LOCALS, "x'ab"), "x'ab");
        assert_eq!(s(S_ALIAS, "x{c}y//z"), "xy");
        assert_eq!(s(S_CLEAN, "a(*\n*)b//c\nd"), "a b \nd");
        assert_eq!(s(S_COMMENTS, "a(*\n*)b"), "a(*\n*)b");
        assert_eq!(s(S_ROUTINE, "a'b'c'd"), "a c'd");
    }

    #[test]
    fn reads_parameter_lists() {
        let r = |t: &str| parameter_range(&units(t));
        assert_eq!(r("(const A, B: Integer; C: string = ''): Boolean"), Some((2.0, 3.0)));
        assert_eq!(r("(A"), None);
        assert_eq!(r("Foo"), Some((0.0, 0.0)));
        assert_eq!(r("([Ref] const constref, var: X)"), Some((0.0, 0.0)));
        assert!(needs_arguments(Some(&units(" (A: Integer)"))));
        assert!(!needs_arguments(Some(&units("(A: Integer = 1)"))));
    }

    #[test]
    fn reads_headers() {
        let h = |t: &str| header_name(&units(t)).map(|(a, b)| String::from_utf16(&units(t)[a..b]).unwrap());
        assert_eq!(h("procedure TFoo.Bar;").as_deref(), Some("TFoo.Bar"));
        assert_eq!(h("Class Function TFoo<T>.Make (A: T): T;").as_deref(), Some("TFoo<T>.Make"));
        assert_eq!(h("procedure Foo"), None);
        assert_eq!(h("procedure  A  B  ;").as_deref(), Some("A  B"));
    }

    #[test]
    fn reads_casts_and_types() {
        let c = |t: &str| cast_type(&units(t)).map(|(a, b)| String::from_utf16(&units(t)[a..b]).unwrap());
        assert_eq!(c("Sender as TFoo").as_deref(), Some("TFoo"));
        assert_eq!(c("as as T").as_deref(), Some("T"));
        assert_eq!(c("x has T"), None);
        assert_eq!(c(" as T"), None);
        let g = |t: &str| generic_element(&units(t)).map(|(a, b)| String::from_utf16(&units(t)[a..b]).unwrap());
        assert_eq!(g("TDictionary<string, TFoo>").as_deref(), Some("TFoo"));
        assert_eq!(g("TList<TFoo>").as_deref(), Some("TFoo"));
        let r = |t: &str| result_type(&units(t)).map(|(a, b)| String::from_utf16(&units(t)[a..b]).unwrap());
        assert_eq!(r("(A: Integer): TFoo;").as_deref(), Some("TFoo"));
        assert_eq!(r("(a): ;").as_deref(), Some(" "));
        assert_eq!(r(": T ; ").as_deref(), Some("T"));
    }
}
