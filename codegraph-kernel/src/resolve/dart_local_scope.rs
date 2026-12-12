//! `dart-local-scope.ts` (src/resolution/): the names a Dart file's functions, closures and
//! blocks bind (parameters, `for` and `catch` variables, locals, pattern variables, local
//! functions), each with the span it is bound in, read from the file's text; and the two
//! questions asked of them: `gateDartLocal` (the resolver drops a receiver-less Dart call, or a
//! function passed by name, whose name a parameter or local around it binds) and
//! `isDartLocallyBound` (the name matcher asks whether a name is bound at an offset).
//! docs/design/kernel-resolution.md, "Dart's local scopes".
//!
//! Ported statement for statement: `readScopes` ([`read_scopes`]) and everything it reaches
//! (`blankDartLiterals`, `blankTypeArguments`, `typeArgumentsEnd`, `matchBrackets` and the
//! bracket lookups, `bindParameters`, `isCallArguments`, `isConstructorHead`,
//! `endOfConstructor`, `parameterNames`, `splitParameters`, `forHeadNames`, `patternBinders`,
//! `bindLocals`, `isDeclarationType`, `isTypeBody` with `TYPE_BODY_HEAD`, `enclosingBlock`,
//! `blockEnd`, `endOfStatement`, `tokenBefore`, `skipSpace`, the keyword tables), `nameColumn`
//! ([`name_column`]), and the two questions as functions of what the reference reads:
//! [`is_dart_locally_bound`] on (the scopes, a name, an offset) and [`gate_keeps`] on (the
//! scopes, the lines as the reference got them, the reference's language, kind, name, line and
//! column). Nothing here holds a context or a memo of a file: the reference keeps one
//! `DartFileScopes` per (context, file) in a `WeakMap`, dropped by `clearDartLocalScopeMemos`;
//! the caller that routes these keeps [`DartFileScopes`] (and [`DartLines`]) where it keeps the
//! file's text, and drops them with it.
//!
//! **Units.** The text is UTF-16 code units and every offset and length is a unit, as the
//! reference counts them; a lone surrogate is a unit like any other. Every name the reader binds
//! is ASCII (`[\w$]` runs), so names are Rust strings.
//!
//! **Patterns.** All 31 are written out by hand beside their JavaScript source (none through the
//! regex layer, so nothing here depends on the V8 version and nothing waits on the layer's gate):
//! the six with lookarounds have no tier-1 form, the rest run once per bracket, per parameter
//! list or over the whole file, and three of the reference's are quadratic on a blank run (the
//! `\s*\??\s+` of a declared type: V8 tries every split of the run). Each function's comment says
//! why its reading is the specification's: in every pattern here a greedy run is followed by a
//! unit the run cannot hold, so only the whole run can be followed by what comes next, and the
//! few real choices (an identifier giving back to a `when`, an annotation's name giving back to
//! `class`) are tried in the engine's order. `\s` and `trim()` are JavaScript's (`jstext`), `\w`
//! and `\b` ASCII. No pattern has the `u` or `i` flag and nothing reads a case mapping or a
//! Unicode property, so no answer depends on the Unicode version and nothing answers "not exact"
//! for Unicode.
//!
//! **Not exact.** [`read_scopes`] answers `None` where the reference throws `RangeError`
//! (V8's stack), far below where it does: `splitParameters` recurses once per optional group
//! (`{` / `[`) opened at the start of a parameter list's item (the reference throws at about
//! 4,600 to 7,900 levels with Node's default stack, 1,046 at `--stack-size=200`), and spreads an
//! inner group's items into the outer list with `push(...items)` (throws at about 110,000 items,
//! 25,000 at `--stack-size=200`). Past [`MAX_GROUP_DEPTH`] levels or [`MAX_SPREAD`] items spread
//! at one level, the scopes are not exact. Nothing else in the module recurses or spreads.
//!
//! **Where the reference reads more than the text** (each kept equal in output and made linear
//! here; the reference is not fixed): `isTypeBody` re-reads a block's head for each declaration
//! in the block (kept by brace); `endOfStatement` and `endOfConstructor` read to the end of the
//! text from each call, `endOfConstructor` with an `indexOf(';')` per bracket (the continuation
//! from each bracket kept, the next `;` and `,` found by binary search); `matchBrackets` searches
//! the whole stack for a close's partner (a stack per kind); a pattern variable walks to the
//! nearest `{` for each name (kept by bracket); `splitParameters` reads `lastIndexOf` from the end
//! of each level and `trim()`s the item at each bracket (positions found by binary search, the
//! item's blankness kept as it grows); the declared-type patterns try every split of a blank run;
//! `nameColumn` reads the whole line for each question whose column is not at the name, and the
//! gate tests every scope of the name for each question (an index per line and per name, built
//! on the first question that needs it); `typeArgumentsEnd` reads up to 400 units from each `<`
//! (the port jumps between the units that can end the scan).
//!
//! Quirks kept (each is the reference's; none is fixed here):
//! - A string's quotes stay in the code (only its text is blanked); an escape skips the next unit,
//!   a line feed too, so a single-quoted string does not end at an escaped line end; a raw
//!   string's `r` counts only when no `[\w$]` stands before it (`r` at the text's start counts);
//!   an interpolation's `{` and `}` are kept, the `${` and its closing `}` blanked; a `\r` is
//!   never blanked.
//! - A `<` is a type-argument list only within 400 units, with no `[`, `]`, `=>`, `;` or other
//!   unit outside `[\w$\s.,?<>(){}]`, and blanks with its `>`; a list after a space opens only
//!   before `(`, `[`, `{` or `.`.
//! - An unmatched close bracket is left unpaired and so are the opens it skips past; a function
//!   whose body `{` never closes binds no parameter.
//! - `async` and `sync*` are read in the 8 units after the `)` (`async   *` with three spaces
//!   leaves the `*`); `asyncX` counts as `async`.
//! - A `for` variable is bound from the `(`, every other parameter from the body's start; a `for`
//!   head without a body binds to the end of its statement.
//! - `splitParameters` reads an optional group from its bracket to the LAST `}` or `]` of the
//!   whole list (or to the list's end when that is not after the bracket) and drops the rest.
//! - A parameter's name is the last name of the item after `=` is cut, annotations blanked and a
//!   trailing `(…)` dropped; leading digits of the last word are skipped (`9abc` is `abc`).
//! - `in` is found as a whole word before any `;` (`$in` counts); `var` and `final` need no word
//!   boundary in a `for` head (`variable (a)` reads as `var`).
//! - A pattern variable's name gives back to a `$` before a whole `when` when what follows the
//!   whole name ends no pattern and no type reading binds (`final x$when ;` binds `x$`).
//! - A destructuring declaration needs `=` within the 3 units after its close (`)  =>` with two
//!   spaces reads as `=`); `varFoo(…) =` counts.
//! - A declaration's type can be any word but a keyword (`return x;` is no declaration,
//!   `foo x;` is).
//! - `TYPE_BODY_HEAD` lets an annotation's name give back to a type keyword (`@fooclass {` and
//!   `@a.mixin {` open a type body).
//! - The gate: the line before is stripped of a `//` comment only when no line terminator follows
//!   it, so with `split('\n')` on a CRLF file the comment stays (`a. // c\r` does not end in a
//!   dot); a `//` in a string counts. A column that is not whole reads the name at its integer
//!   part with no neighbour (`line[1.5]` is undefined); a NaN, infinite or far column finds the
//!   first whole-word occurrence; on a tie the earlier occurrence wins. A `ref.line` that is no
//!   index of the lines keeps the result.

use crate::jstext::{is_ascii_letter, is_line_terminator, is_space, is_word, starts_with_ascii};
use std::cell::OnceCell;
use std::collections::HashMap;

/// The deepest nesting of optional groups `splitParameters` is followed into (the reference
/// recurses once per level and throws at about 4,600 with Node's default stack).
pub const MAX_GROUP_DEPTH: usize = 256;
/// The most items one level's `push(...items)` may spread (the reference throws at about
/// 110,000 with Node's default stack).
pub const MAX_SPREAD: usize = 16_384;

/// Below this many scopes a name is answered by a pass over them, as the reference does.
const FEW_SCOPES: usize = 16;

const LF: u16 = b'\n' as u16;
const CR: u16 = b'\r' as u16;
const SP: u16 = b' ' as u16;

#[inline]
fn u(c: u8) -> u16 {
    c as u16
}

/// `[\w$]`.
#[inline]
fn wd(c: u16) -> bool {
    is_word(c) || c == u(b'$')
}

/// `[\w$.]`.
#[inline]
fn wdd(c: u16) -> bool {
    wd(c) || c == u(b'.')
}

/// `[A-Za-z_$]`.
#[inline]
fn name_start(c: u16) -> bool {
    is_ascii_letter(c) || c == u(b'_') || c == u(b'$')
}

fn at(code: &[u16], i: isize) -> Option<u16> {
    if i < 0 { None } else { code.get(i as usize).copied() }
}

fn ascii_string(s: &[u16]) -> String {
    s.iter().map(|&c| c as u8 as char).collect()
}

fn units_eq(s: &[u16], ascii: &str) -> bool {
    s.len() == ascii.len() && s.iter().zip(ascii.bytes()).all(|(&a, b)| a == u16::from(b))
}

// ---------------------------------------------------------------- the answer

/// Where a name is bound: offsets into the file's source, inclusive.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Scope {
    pub start: usize,
    pub end: usize,
    /// A local function's name, which a call can reach.
    pub fn_: bool,
}

/// A name and the scopes it is bound in, in the order bound.
pub struct BoundName {
    pub name: String,
    pub scopes: Vec<Scope>,
    index: OnceCell<ScopeIndex>,
}

/// `DartFileScopes`: the offset of every line's start, and the names (in the order first bound,
/// as the reference's `Map` iterates them) with their scopes.
pub struct DartFileScopes {
    pub line_starts: Vec<usize>,
    pub names: Vec<BoundName>,
    by_name: HashMap<String, usize>,
}

impl DartFileScopes {
    /// `names.get(name)`.
    pub fn get(&self, name: &str) -> Option<&BoundName> {
        self.by_name.get(name).map(|&k| &self.names[k])
    }

    /// `names.get(name)` for a name in units (a name outside ASCII is bound nowhere).
    pub fn get_units(&self, name: &[u16]) -> Option<&BoundName> {
        if name.iter().all(|&c| c < 0x80) {
            self.get(&ascii_string(name))
        } else {
            None
        }
    }

    fn bind(&mut self, name: &str, start: usize, end: usize, fn_: bool) {
        // `if (name === '_' || DART_RESERVED.has(name)) return;`
        if name == "_" || DART_RESERVED.contains(&name) {
            return;
        }
        let scope = Scope { start, end, fn_ };
        match self.by_name.get(name) {
            Some(&k) => self.names[k].scopes.push(scope),
            None => {
                self.by_name.insert(name.to_string(), self.names.len());
                self.names.push(BoundName { name: name.to_string(), scopes: vec![scope], index: OnceCell::new() });
            }
        }
    }

    /// The scopes as JSON in the reference's field order: `lineStarts`, then the names as entries
    /// in insertion order, each scope `[start, end, fn]`.
    pub fn to_json(&self) -> String {
        let mut out = String::from("{\"lineStarts\":[");
        for (i, s) in self.line_starts.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(&s.to_string());
        }
        out.push_str("],\"names\":[");
        for (i, n) in self.names.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str("[\"");
            out.push_str(&n.name);
            out.push_str("\",[");
            for (j, s) in n.scopes.iter().enumerate() {
                if j > 0 {
                    out.push(',');
                }
                out.push_str(&format!("[{},{},{}]", s.start, s.end, if s.fn_ { 1 } else { 0 }));
            }
            out.push_str("]]");
        }
        out.push_str("]}");
        out
    }
}

/// A name's scopes sorted by start (and, among equal starts, latest bound first), with the
/// largest end of every prefix and a tree of ends: the questions find the scopes around an
/// offset by binary search, never by a pass over every scope of the name.
struct ScopeIndex {
    starts: Vec<usize>,
    ends: Vec<usize>,
    fns: Vec<bool>,
    prefix_max_end: Vec<usize>,
    /// A segment tree of the largest end, leaves from `leaf`.
    tree: Vec<usize>,
    leaf: usize,
}

impl ScopeIndex {
    fn new(scopes: &[Scope]) -> ScopeIndex {
        let mut order: Vec<usize> = (0..scopes.len()).collect();
        order.sort_by(|&a, &b| scopes[a].start.cmp(&scopes[b].start).then(b.cmp(&a)));
        let starts: Vec<usize> = order.iter().map(|&k| scopes[k].start).collect();
        let ends: Vec<usize> = order.iter().map(|&k| scopes[k].end).collect();
        let fns: Vec<bool> = order.iter().map(|&k| scopes[k].fn_).collect();
        let mut prefix_max_end = Vec::with_capacity(ends.len());
        let mut m = 0usize;
        for (i, &e) in ends.iter().enumerate() {
            m = if i == 0 { e } else { m.max(e) };
            prefix_max_end.push(m);
        }
        let leaf = ends.len().next_power_of_two().max(1);
        let mut tree = vec![0usize; 2 * leaf];
        for (i, &e) in ends.iter().enumerate() {
            tree[leaf + i] = e;
        }
        for k in (1..leaf).rev() {
            tree[k] = tree[2 * k].max(tree[2 * k + 1]);
        }
        ScopeIndex { starts, ends, fns, prefix_max_end, tree, leaf }
    }

    /// How many scopes start at or before `at` (`at >= start`; none for NaN).
    fn count_starting_by(&self, at: f64) -> usize {
        self.starts.partition_point(|&s| at >= s as f64)
    }

    /// The last of the first `p` (sorted) scopes whose end is at or after `at`.
    fn rightmost_ending_after(&self, node: usize, lo: usize, hi: usize, p: usize, at: f64) -> Option<usize> {
        if lo >= p || lo >= self.ends.len() || !(self.tree[node] as f64 >= at) {
            return None;
        }
        if hi - lo == 1 {
            return Some(lo);
        }
        let mid = (lo + hi) / 2;
        self.rightmost_ending_after(2 * node + 1, mid, hi, p, at).or_else(|| self.rightmost_ending_after(2 * node, lo, mid, p, at))
    }
}

impl BoundName {
    fn index(&self) -> &ScopeIndex {
        self.index.get_or_init(|| ScopeIndex::new(&self.scopes))
    }

    /// `bound.some((scope) => at >= scope.start && at <= scope.end)`.
    pub fn any_around(&self, at: f64) -> bool {
        if self.scopes.len() < FEW_SCOPES {
            return self.scopes.iter().any(|s| at >= s.start as f64 && at <= s.end as f64);
        }
        let ix = self.index();
        let p = ix.count_starting_by(at);
        p > 0 && ix.prefix_max_end[p - 1] as f64 >= at
    }

    /// The gate's nearest scope around `at`: of those around it, the one that starts last, the
    /// first bound on a tie (`scope.start > nearest.start`). `Some(fn)` when there is one.
    pub fn nearest_around(&self, at: f64) -> Option<bool> {
        if self.scopes.len() < FEW_SCOPES {
            let mut nearest: Option<&Scope> = None;
            for scope in &self.scopes {
                if at >= scope.start as f64 && at <= scope.end as f64 && nearest.is_none_or(|n| scope.start > n.start) {
                    nearest = Some(scope);
                }
            }
            return nearest.map(|s| s.fn_);
        }
        let ix = self.index();
        let p = ix.count_starting_by(at);
        ix.rightmost_ending_after(1, 0, ix.leaf, p, at).map(|j| ix.fns[j])
    }
}

// ---------------------------------------------------------------- the questions

/// `isDartLocallyBound(filePath, name, at, context)` once the file's scopes are read: whether a
/// parameter, local or local function `name` is bound at offset `at` (any number).
pub fn is_dart_locally_bound(scopes: &DartFileScopes, name: &[u16], at: f64) -> bool {
    scopes.get_units(name).is_some_and(|b| b.any_around(at))
}

/// The lines `gateDartLocal` reads: `context.getFileLines?.(f) ?? context.readFile(f)?.split('\n')`
/// as the reference got them, with what the questions ask of each line kept once it is asked.
pub struct DartLines {
    text: Vec<u16>,
    spans: Vec<(usize, usize)>,
    facts: Vec<OnceCell<LineFacts>>,
}

struct LineFacts {
    /// The first unit that is not `\s` (the line's length when there is none).
    first_non_space: usize,
    /// `/\.\s*$/.test(line.replace(/\/\/.*$/, ''))`.
    ends_in_dot_after_comment: bool,
    /// The start of every maximal `[\w$]` run, by its text: the whole-word occurrences.
    words: OnceCell<HashMap<String, Vec<usize>>>,
}

impl DartLines {
    /// `text.split('\n')`.
    pub fn split_lf(text: Vec<u16>) -> DartLines {
        let mut spans = Vec::new();
        let mut s = 0;
        for (i, &c) in text.iter().enumerate() {
            if c == LF {
                spans.push((s, i));
                s = i + 1;
            }
        }
        spans.push((s, text.len()));
        DartLines::new(text, spans)
    }

    /// `text.split(/\r?\n/)` (the resolver's `getFileLines`).
    pub fn split_crlf(text: Vec<u16>) -> DartLines {
        let mut spans = Vec::new();
        let mut s = 0;
        for (i, &c) in text.iter().enumerate() {
            if c == LF {
                let end = if i > s && text[i - 1] == CR { i - 1 } else { i };
                spans.push((s, end));
                s = i + 1;
            }
        }
        spans.push((s, text.len()));
        DartLines::new(text, spans)
    }

    /// Lines as given.
    pub fn from_lines(lines: &[Vec<u16>]) -> DartLines {
        let mut text = Vec::new();
        let mut spans = Vec::new();
        for l in lines {
            spans.push((text.len(), text.len() + l.len()));
            text.extend_from_slice(l);
        }
        DartLines::new(text, spans)
    }

    fn new(text: Vec<u16>, spans: Vec<(usize, usize)>) -> DartLines {
        let facts = (0..spans.len()).map(|_| OnceCell::new()).collect();
        DartLines { text, spans, facts }
    }

    pub fn len(&self) -> usize {
        self.spans.len()
    }

    pub fn is_empty(&self) -> bool {
        self.spans.is_empty()
    }

    pub fn line(&self, k: usize) -> &[u16] {
        let (a, b) = self.spans[k];
        &self.text[a..b]
    }

    fn facts(&self, k: usize) -> &LineFacts {
        self.facts[k].get_or_init(|| {
            let line = self.line(k);
            let first_non_space = line.iter().position(|&c| !is_space(c)).unwrap_or(line.len());
            LineFacts { first_non_space, ends_in_dot_after_comment: ends_in_dot(strip_line_comment(line)), words: OnceCell::new() }
        })
    }

    fn words(&self, k: usize) -> &HashMap<String, Vec<usize>> {
        self.facts(k).words.get_or_init(|| {
            let line = self.line(k);
            let mut map: HashMap<String, Vec<usize>> = HashMap::new();
            let mut i = 0;
            while i < line.len() {
                if wd(line[i]) {
                    let s = i;
                    while i < line.len() && wd(line[i]) {
                        i += 1;
                    }
                    map.entry(ascii_string(&line[s..i])).or_default().push(s);
                } else {
                    i += 1;
                }
            }
            map
        })
    }
}

/// `line.replace(/\/\/.*$/, '')`: the first `//` with no line terminator after it (`.` takes
/// none of the four, `$` is the end only), and everything from it, cut.
fn strip_line_comment(line: &[u16]) -> &[u16] {
    let from = line.iter().rposition(|&c| is_line_terminator(c)).map_or(0, |l| l + 1);
    let mut i = from;
    while i + 1 < line.len() {
        if line[i] == u(b'/') && line[i + 1] == u(b'/') {
            return &line[..i];
        }
        i += 1;
    }
    line
}

/// `/\.\s*$/.test(s)`: the last unit that is not `\s` is a `.` (`\s*` gives back only to `\s`).
fn ends_in_dot(s: &[u16]) -> bool {
    s.iter().rposition(|&c| !is_space(c)).is_some_and(|k| s[k] == u(b'.'))
}

/// `line[x]` for any number: the unit at an integral index in range, else nothing.
fn unit_at(line: &[u16], x: f64) -> Option<u16> {
    super::js::index(line.len(), x).map(|k| line[k])
}

/// `isWord(at)` of `nameColumn`: `line.startsWith(name, at)` with no `[\w$]` on either side
/// (`line[at - 1]`, `line[at + name.length]`: nothing at an index that is no whole number).
fn is_whole_word(line: &[u16], name: &[u16], x: f64) -> bool {
    super::js::starts_with_at(line, name, x)
        && !unit_at(line, x - 1.0).is_some_and(wd)
        && !unit_at(line, x + name.len() as f64).is_some_and(wd)
}

/// `nameColumn(line, name, column)`: where on its line a reference's name starts. A column at
/// the name or just past it is taken as it is (whatever number it is); otherwise the whole-word
/// occurrence nearest the column, the earlier on a tie, or -1. `name` is a name the gate accepts
/// (`/^[A-Za-z_$][\w$]*$/`): an empty one would never end the reference's loop.
pub fn name_column(line: &[u16], name: &[u16], column: f64) -> f64 {
    if let Some(c) = name_column_fast(line, name, column) {
        return c;
    }
    let mut best: f64 = -1.0;
    let mut from = 0usize;
    while let Some(p) = index_of_units(line, name, from) {
        let at = p as f64;
        if is_whole_word(line, name, at) && (best < 0.0 || (at - column).abs() < (best - column).abs()) {
            best = at;
        }
        from = p + 1;
    }
    best
}

fn name_column_fast(line: &[u16], name: &[u16], column: f64) -> Option<f64> {
    if column >= 0.0 && is_whole_word(line, name, column) {
        return Some(column);
    }
    let len = name.len() as f64;
    if column >= len && is_whole_word(line, name, column - len) {
        return Some(column - len);
    }
    None
}

fn index_of_units(s: &[u16], n: &[u16], from: usize) -> Option<usize> {
    if n.is_empty() || n.len() > s.len() {
        return None;
    }
    (from..=s.len() - n.len()).find(|&i| s[i..i + n.len()] == *n)
}

/// `nameColumn` on line `k` of `lines`: the same answer, the fallback found among the line's
/// words by binary search. The reference keeps the first occurrence whose distance
/// `Math.abs(at - column)` is smallest; that distance (in doubles) falls and then rises along
/// the occurrences, so the smallest is beside where `at - column` turns non-negative, and the
/// first occurrence with it is found by a second binary search.
fn name_column_in(lines: &DartLines, k: usize, name: &[u16], column: f64) -> f64 {
    let line = lines.line(k);
    if let Some(c) = name_column_fast(line, name, column) {
        return c;
    }
    let Some(ps) = lines.words(k).get(&ascii_string(name)) else { return -1.0 };
    if column.is_nan() {
        return ps[0] as f64;
    }
    let d = |p: usize| (p as f64 - column).abs();
    let j = ps.partition_point(|&p| p as f64 - column < 0.0);
    let left = if j > 0 {
        let m = d(ps[j - 1]);
        // the first i < j with d(ps[i]) <= m (d does not rise before j)
        let i = ps[..j].partition_point(|&p| d(p) > m);
        Some((i, m))
    } else {
        None
    };
    let right = ps.get(j).map(|&p| d(p));
    match (left, right) {
        (Some((i, m)), Some(r)) => {
            if m <= r {
                ps[i] as f64
            } else {
                ps[j] as f64
            }
        }
        (Some((i, _)), None) => ps[i] as f64,
        (None, Some(_)) => ps[j] as f64,
        (None, None) => -1.0,
    }
}

/// The reference `gateDartLocal` is handed (the fields it reads).
pub struct GateRef<'a> {
    pub language: &'a str,
    pub kind: &'a str,
    pub name: &'a [u16],
    pub line: f64,
    pub column: f64,
}

/// `gateDartLocal(resolved, ref, context)` for a `resolved` that is not null: whether it is kept
/// (`true`) or dropped (`false`, the reference's `null`). `scopes` is the file's (`None`: no
/// text), `lines` what `getFileLines?.(f) ?? readFile(f)?.split('\n')` answered (`None`: nothing).
pub fn gate_keeps(scopes: Option<&DartFileScopes>, lines: Option<&DartLines>, r: &GateRef) -> bool {
    if r.language != "dart" {
        return true;
    }
    if r.kind != "calls" && r.kind != "function_ref" {
        return true;
    }
    // `if (!/^[A-Za-z_$][\w$]*$/.test(name)) return resolved;`
    if r.name.is_empty() || !name_start(r.name[0]) || !r.name[1..].iter().all(|&c| wd(c)) {
        return true;
    }
    let Some(file) = scopes else { return true };
    let Some(bound) = file.get_units(r.name) else { return true };
    let Some(lines) = lines else { return true };
    // `lines?.[ref.line - 1]`
    let Some(k) = super::js::index(lines.len(), r.line - 1.0) else { return true };
    let line = lines.line(k);
    let column = name_column_in(lines, k, r.name, r.column);
    // `column < 0 || /\.\s*$/.test(before) || (before.trim() === '' && /\.\s*$/.test((lines[ref.line - 2] ?? '').replace(/\/\/.*$/, '')))`
    if column < 0.0 {
        return true;
    }
    let (_, cut) = super::js::slice_range(line.len(), 0.0, Some(column));
    if ends_in_dot(&line[..cut]) {
        return true;
    }
    if lines.facts(k).first_non_space >= cut {
        let prev = super::js::index(lines.len(), r.line - 2.0).is_some_and(|p| lines.facts(p).ends_in_dot_after_comment);
        if prev {
            return true;
        }
    }
    // `(file.lineStarts[ref.line - 1] ?? 0) + column`
    let start = super::js::index(file.line_starts.len(), r.line - 1.0).map_or(0.0, |s| file.line_starts[s] as f64);
    let at = start + column;
    // `!nearest || nearest.fn ? resolved : null`
    bound.nearest_around(at).is_none_or(|fn_| fn_)
}

// ---------------------------------------------------------------- reading the scopes

/// `readScopes(source)`: every parameter, loop variable and local the file binds, with its
/// scope. `None` where the reference throws (see [`MAX_GROUP_DEPTH`], [`MAX_SPREAD`]).
pub fn read_scopes(source: &[u16]) -> Option<DartFileScopes> {
    let mut line_starts = vec![0];
    for (i, &c) in source.iter().enumerate() {
        if c == LF {
            line_starts.push(i + 1);
        }
    }
    let code = blank_type_arguments(&blank_dart_literals(source));
    let b = match_brackets(&code);
    let mut r = Reader::new(&code, b);
    let mut scopes = DartFileScopes { line_starts, names: Vec::new(), by_name: HashMap::new() };
    r.bind_parameters(&mut scopes)?;
    r.bind_locals(&mut scopes);
    Some(scopes)
}

/// The keywords that head a parenthesised expression, not a parameter list.
const CONTROL_HEADS: [&str; 3] = ["if", "while", "switch"];

/// Keywords a declaration's name can follow.
const DECLARATION_KEYWORDS: [&str; 3] = ["final", "var", "const"];

/// Dart's reserved words: never a name a declaration binds.
pub const DART_RESERVED: [&str; 33] = [
    "assert", "break", "case", "catch", "class", "const", "continue", "default", "do", "else", "enum", "extends", "false",
    "final", "finally", "for", "if", "in", "is", "new", "null", "rethrow", "return", "super", "switch", "this", "throw",
    "true", "try", "var", "void", "while", "with",
];

/// The reserved words and the built-in and contextual ones that never name a declaration's
/// type or a function there (`DART_KEYWORDS` less `DART_RESERVED`).
const DART_BUILT_IN: [&str; 32] = [
    "abstract", "as", "async", "await", "base", "covariant", "deferred", "export", "extension", "external", "factory",
    "get", "hide", "implements", "import", "interface", "late", "library", "mixin", "of", "on", "operator", "part",
    "required", "sealed", "set", "show", "static", "sync", "typedef", "when", "yield",
];

fn word_in(w: &[u16], set: &[&str]) -> bool {
    set.iter().any(|s| units_eq(w, s))
}

fn is_keyword(w: &[u16]) -> bool {
    word_in(w, &DART_RESERVED) || word_in(w, &DART_BUILT_IN)
}

/// The word right before an offset (skipping blanks), or else the offset of the unit there.
#[derive(Clone, Copy)]
struct Token {
    /// The word's span, if a word stands there.
    word: Option<(usize, usize)>,
    /// The word's start, or the offset of the unit before the blanks (-1 at the start).
    at: isize,
}

impl Token {
    fn word<'a>(&self, code: &'a [u16]) -> Option<&'a [u16]> {
        self.word.map(|(a, b)| &code[a..b])
    }
    fn is(&self, code: &[u16], w: &str) -> bool {
        self.word(code).is_some_and(|x| units_eq(x, w))
    }
}

/// `tokenBefore(code, at)`.
fn token_before(code: &[u16], at_: isize) -> Token {
    let mut i = at_ - 1;
    while i >= 0 && is_space(code[i as usize]) {
        i -= 1;
    }
    let mut start = i;
    while start >= 0 && wd(code[start as usize]) {
        start -= 1;
    }
    if start == i {
        return Token { word: None, at: i };
    }
    Token { word: Some(((start + 1) as usize, (i + 1) as usize)), at: start + 1 }
}

/// `skipSpace(code, at)`.
fn skip_space(code: &[u16], mut i: usize) -> usize {
    while i < code.len() && is_space(code[i]) {
        i += 1;
    }
    i
}

// ---------------------------------------------------------------- brackets

/// `matchBrackets(code)`: every `(`, `[`, `{`, `)`, `]`, `}` in order, each with its partner's
/// index (-1: none) and the index of the open bracket around it (-1: none). A stray close is left
/// unpaired, and so are the opens a close skips past. The reference searches its stack for the
/// nearest open of the close's kind; here each kind keeps the stack places of its own opens.
pub struct Brackets {
    pub at: Vec<usize>,
    pub partner: Vec<isize>,
    pub parent: Vec<isize>,
}

fn bracket_kind(c: u16) -> Option<(usize, bool)> {
    match c {
        0x28 => Some((0, true)),
        0x29 => Some((0, false)),
        0x5B => Some((1, true)),
        0x5D => Some((1, false)),
        0x7B => Some((2, true)),
        0x7D => Some((2, false)),
        _ => None,
    }
}

pub fn match_brackets(code: &[u16]) -> Brackets {
    let mut at = Vec::new();
    let mut partner: Vec<isize> = Vec::new();
    let mut parent: Vec<isize> = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    // For each kind, the places in `stack` of its opens, in order.
    let mut kinds: [Vec<usize>; 3] = [Vec::new(), Vec::new(), Vec::new()];
    for (i, &c) in code.iter().enumerate() {
        let Some((kind, open)) = bracket_kind(c) else { continue };
        let top = stack.last().map_or(-1, |&t| t as isize);
        if open {
            at.push(i);
            partner.push(-1);
            parent.push(top);
            kinds[kind].push(stack.len());
            stack.push(at.len() - 1);
            continue;
        }
        at.push(i);
        partner.push(-1);
        let Some(&s) = kinds[kind].last() else {
            parent.push(top);
            continue;
        };
        let open_k = stack[s];
        stack.truncate(s);
        for ks in kinds.iter_mut() {
            while ks.last().is_some_and(|&p| p >= s) {
                ks.pop();
            }
        }
        let close_k = at.len() - 1;
        partner[open_k] = close_k as isize;
        partner[close_k] = open_k as isize;
        parent.push(parent[open_k]);
    }
    Brackets { at, partner, parent }
}

impl Brackets {
    /// `firstBracketFrom(b, from)`: the index of the first bracket at or after `from`.
    fn first_from(&self, from: usize) -> usize {
        self.at.partition_point(|&a| a < from)
    }

    /// `bracketIndexAt(b, at)`.
    fn index_at(&self, pos: usize) -> isize {
        let k = self.first_from(pos);
        if self.at.get(k) == Some(&pos) { k as isize } else { -1 }
    }

    /// `innermostBracket(code, b, at)`.
    fn innermost(&self, code: &[u16], pos: usize) -> isize {
        let k = self.first_from(pos) as isize - 1;
        if k < 0 {
            return -1;
        }
        let c = code[self.at[k as usize]];
        if c == u(b'(') || c == u(b'[') || c == u(b'{') { k } else { self.parent[k as usize] }
    }

    /// `blockEnd(code, b, k)`.
    fn block_end(&self, code: &[u16], k: usize) -> usize {
        if self.partner[k] >= 0 { self.at[self.partner[k] as usize] } else { code.len() }
    }
}

// ---------------------------------------------------------------- the reader

const UNSET: usize = usize::MAX;

/// What a walk to the block around a pattern variable found: a `{`, a parameter list (the
/// variable is the parameter), or nothing.
#[derive(Clone, Copy, PartialEq)]
enum Walk {
    Brace(usize),
    List,
    None,
}

struct Reader<'a> {
    code: &'a [u16],
    b: Brackets,
    /// `isTypeBody` by bracket index (0 not asked, 1 false, 2 true).
    type_body: Vec<u8>,
    /// The offsets of every `;`, and of every `;` or `,`, in order.
    semicolons: Vec<usize>,
    stops: Vec<usize>,
    /// The offsets of every `}` and every `]`, in order (`splitParameters`' `lastIndexOf`).
    close_braces: Vec<usize>,
    close_squares: Vec<usize>,
    /// The continuation after each bracket group: `endOfStatement` (statement, expression) and
    /// `endOfConstructor`, by the index of the group's close.
    cont: [Vec<usize>; 3],
    /// Whether the `(` at each bracket index was read as a parameter list.
    is_list: Vec<bool>,
    /// The walk to the block around each open bracket, once asked.
    walks: Vec<Option<Walk>>,
}

impl<'a> Reader<'a> {
    fn new(code: &'a [u16], b: Brackets) -> Reader<'a> {
        let n = b.at.len();
        let mut semicolons = Vec::new();
        let mut stops = Vec::new();
        let mut close_braces = Vec::new();
        let mut close_squares = Vec::new();
        for (i, &c) in code.iter().enumerate() {
            if c == u(b';') {
                semicolons.push(i);
                stops.push(i);
            } else if c == u(b',') {
                stops.push(i);
            } else if c == u(b'}') {
                close_braces.push(i);
            } else if c == u(b']') {
                close_squares.push(i);
            }
        }
        Reader {
            code,
            type_body: vec![0; n],
            semicolons,
            stops,
            close_braces,
            close_squares,
            cont: [Vec::new(), Vec::new(), Vec::new()],
            is_list: vec![false; n],
            walks: vec![None; n],
            b,
        }
    }

    // ------------------------------------------------------------ parameters

    /// `bindParameters(code, b, bind)`: each parameter list a body follows, the body being
    /// where its names are bound, and a `for` head's variables, for the loop; a function
    /// declared in a block binds its own name there. Marks the lists read (`is_list`).
    fn bind_parameters(&mut self, scopes: &mut DartFileScopes) -> Option<()> {
        let code = self.code;
        for k in 0..self.b.at.len() {
            let open = self.b.partner[k];
            if code[self.b.at[k]] != u(b')') || open < 0 {
                continue;
            }
            let open = open as usize;
            let from = self.b.at[open];
            let close = self.b.at[k];
            let head = token_before(code, from as isize);
            let mut i = skip_space(code, close + 1);
            if let Some(m) = async_modifier(&code[i..(i + 8).min(code.len())]) {
                i = skip_space(code, i + m);
            }
            let list = (from + 1, close);
            let block: isize = if code.get(i) == Some(&u(b'{')) && self.b.at.get(k + 1) == Some(&i) && self.b.partner[k + 1] >= 0 {
                self.b.at[self.b.partner[k + 1] as usize] as isize
            } else {
                -1
            };
            if head.is(code, "for") {
                let end = if block >= 0 { block as usize } else { self.end_of_statement(i, false) };
                for name in for_head_names(&code[list.0..list.1]) {
                    scopes.bind(&name, from, end, false);
                }
                self.is_list[open] = true;
                continue;
            }
            if head.word(code).is_some_and(|w| word_in(w, &CONTROL_HEADS)) {
                continue;
            }
            let scope: Option<(usize, usize)> = if block >= 0 {
                Some((i, block as usize))
            } else if starts_with_ascii(code, i, b"=>") {
                Some((i, self.end_of_statement(i + 2, true)))
            } else if code.get(i) == Some(&u(b':')) && is_constructor_head(code, head) {
                Some((i, self.end_of_constructor(i + 1)))
            } else {
                None
            };
            let Some((start, end)) = scope else { continue };
            if is_call_arguments(code, head) {
                continue;
            }
            self.is_list[open] = true;
            for name in parameter_names(code, list.0, list.1, &self.close_braces, &self.close_squares)? {
                scopes.bind(&name, start, end, false);
            }
            // `int make() => 2;` in a block: a local function, a node of its own.
            if let Some(w) = head.word(code) {
                if !is_keyword(w) {
                    let around = self.enclosing_block(head.at as usize);
                    if around >= 0 {
                        let end = self.b.block_end(code, around as usize);
                        scopes.bind(&ascii_string(w), head.at as usize, end, true);
                    }
                }
            }
        }
        Some(())
    }

    // ------------------------------------------------------------ ends

    /// `endOfStatement(code, b, from, expression)`: the first `;` (and, for an expression, `,`)
    /// outside the brackets it opens, or the close of the bracket around it.
    fn end_of_statement(&mut self, from: usize, expression: bool) -> usize {
        let rule = if expression { 1 } else { 0 };
        let k = self.b.first_from(from);
        match self.step(rule, from, k) {
            Ok(r) => r,
            Err(close) => self.continuation(rule, close),
        }
    }

    /// `endOfConstructor(code, b, from)`: the end of a constructor's initializer list and body,
    /// from just past its `:`.
    fn end_of_constructor(&mut self, from: usize) -> usize {
        let k = self.b.first_from(from);
        match self.step(2, from, k) {
            Ok(r) => r,
            Err(close) => self.continuation(2, close),
        }
    }

    /// One turn of the loop of `endOfStatement` (rule 0, 1) or `endOfConstructor` (rule 2) from
    /// `pos`, with `k` the first bracket at or after it: `Ok` an answer, `Err` the close of the
    /// group the loop goes past (it goes on from just after that close).
    fn step(&self, rule: usize, pos: usize, k: usize) -> Result<usize, usize> {
        let code = self.code;
        let next = self.b.at.get(k).copied().unwrap_or(code.len());
        // endOfStatement: `for (let i = pos; i < next; i++) if (code[i] === ';' || (expression && code[i] === ','))`;
        // endOfConstructor: `const semicolon = code.indexOf(';', pos); if (semicolon >= 0 && semicolon < next)`.
        let stops = if rule == 1 { &self.stops } else { &self.semicolons };
        let s = stops.partition_point(|&p| p < pos);
        if let Some(&p) = stops.get(s) {
            if p < next {
                return Ok(p);
            }
        }
        if k >= self.b.at.len() {
            return Ok(code.len());
        }
        let ch = code[next];
        if ch == u(b')') || ch == u(b']') || ch == u(b'}') {
            return Ok(next);
        }
        let close = self.b.partner[k];
        if close < 0 {
            return Ok(code.len());
        }
        let close = close as usize;
        if rule == 2 && ch == u(b'{') {
            let prior = token_before(code, next as isize);
            if prior.word.is_some() || at(code, prior.at).is_some_and(|c| c == u(b')') || c == u(b']') || c == u(b'\'') || c == u(b'"')) {
                return Ok(self.b.at[close]);
            }
        }
        Err(close)
    }

    /// The loop's answer from just past the close at index `c` (`pos = b.at[close] + 1; k =
    /// close + 1`), kept for every close the loop passes on the way: each is asked once.
    fn continuation(&mut self, rule: usize, c: usize) -> usize {
        if self.cont[rule].is_empty() {
            self.cont[rule] = vec![UNSET; self.b.at.len()];
        }
        let mut chain = Vec::new();
        let mut cur = c;
        let answer = loop {
            let kept = self.cont[rule][cur];
            if kept != UNSET {
                break kept;
            }
            chain.push(cur);
            match self.step(rule, self.b.at[cur] + 1, cur + 1) {
                Ok(r) => break r,
                Err(close) => cur = close,
            }
        };
        for c in chain {
            self.cont[rule][c] = answer;
        }
        answer
    }

    // ------------------------------------------------------------ blocks

    /// `isTypeBody(code, brace)` for the `{` at bracket index `k`, kept by brace.
    fn is_type_body(&mut self, k: usize) -> bool {
        match self.type_body[k] {
            1 => return false,
            2 => return true,
            _ => {}
        }
        let code = self.code;
        let brace = self.b.at[k];
        // `Math.max(code.lastIndexOf(';', brace - 1), code.lastIndexOf('{', brace - 1), code.lastIndexOf('}', brace - 1))`:
        // a fromIndex of -1 reads index 0.
        let from: isize = if brace == 0 {
            if code[0] == u(b';') || code[0] == u(b'{') || code[0] == u(b'}') { 0 } else { -1 }
        } else {
            let mut p = brace as isize - 1;
            while p >= 0 && !matches!(code[p as usize], 0x3B | 0x7B | 0x7D) {
                p -= 1;
            }
            p
        };
        let lo = (from + 1) as usize;
        let head: &[u16] = if lo <= brace { &code[lo..brace] } else { &[] };
        let answer = type_body_head(head);
        self.type_body[k] = if answer { 2 } else { 1 };
        answer
    }

    /// `enclosingBlock(code, b, at)`: the index of the `{` right around `at` when it holds
    /// statements, or -1.
    fn enclosing_block(&mut self, pos: usize) -> isize {
        let k = self.b.innermost(self.code, pos);
        if k >= 0 && self.code[self.b.at[k as usize]] == u(b'{') && !self.is_type_body(k as usize) { k } else { -1 }
    }

    /// The `while` of `bindInBlock` for a pattern variable, from open bracket `k`: up through `(`
    /// and `[` to the first `{`, stopping at a parameter list. Kept by bracket.
    fn walk(&mut self, k: isize) -> Walk {
        let code = self.code;
        let mut chain = Vec::new();
        let mut cur = k;
        let answer = loop {
            if cur < 0 {
                break Walk::None;
            }
            let c = cur as usize;
            if let Some(w) = self.walks[c] {
                break w;
            }
            if code[self.b.at[c]] == u(b'{') {
                break Walk::Brace(c);
            }
            chain.push(c);
            if self.is_list[c] {
                break Walk::List;
            }
            cur = self.b.parent[c];
        };
        for c in chain {
            self.walks[c] = Some(answer);
        }
        answer
    }

    /// `bindInBlock(name, at, direct)`.
    fn bind_in_block(&mut self, scopes: &mut DartFileScopes, name: &str, pos: usize, direct: bool) {
        let code = self.code;
        let mut k = self.b.innermost(code, pos);
        if !direct {
            match self.walk(k) {
                Walk::List => return,
                Walk::Brace(c) => k = c as isize,
                Walk::None => k = -1,
            }
        }
        if k >= 0 && code[self.b.at[k as usize]] == u(b'{') && !self.is_type_body(k as usize) {
            let end = self.b.block_end(code, k as usize);
            scopes.bind(name, pos, end, false);
        }
    }

    // ------------------------------------------------------------ locals

    /// `bindLocals(code, b, parameterLists, bind)`.
    fn bind_locals(&mut self, scopes: &mut DartFileScopes) {
        let code = self.code;
        // `/(?<![\w$.])([A-Za-z_$][\w$]*)(?=\s*(?:=(?![=>])|;))/g`
        for (s, e) in local_declarations(code) {
            let before = token_before(code, s as isize);
            if self.is_declaration_type(before) {
                self.bind_in_block(scopes, &ascii_string(&code[s..e]), s, true);
            }
        }
        // A pattern variable: `case Foo(:final value)`, `if (x case final y?)`.
        for (index, s, e) in pattern_variables(code) {
            self.bind_in_block(scopes, &ascii_string(&code[s..e]), index, false);
        }
        // A destructuring declaration: `final (a, b) = …`, `var Point(:x, :y) = …`.
        for (index, open) in destructurings(code) {
            let k = self.b.index_at(open);
            if k < 0 || self.b.partner[k as usize] < 0 {
                continue;
            }
            let close = self.b.at[self.b.partner[k as usize] as usize];
            if !assigned_after(&code[(close + 1).min(code.len())..(close + 4).min(code.len())]) {
                continue;
            }
            for (s, e) in pattern_binders(&code[open + 1..close]) {
                let name = ascii_string(&code[open + 1 + s..open + 1 + e]);
                self.bind_in_block(scopes, &name, index, true);
            }
        }
    }

    /// `isDeclarationType(code, b, before)`.
    fn is_declaration_type(&self, before: Token) -> bool {
        let code = self.code;
        if let Some(w) = before.word(code) {
            return word_in(w, &DECLARATION_KEYWORDS) || !is_keyword(w);
        }
        let ch = at(code, before.at);
        if ch == Some(u(b'?')) {
            // `/[\w$)]/.test(code[before.at - 1] ?? '')`
            return at(code, before.at - 1).is_some_and(|c| wd(c) || c == u(b')'));
        }
        if ch == Some(u(b')')) {
            let k = self.b.index_at(before.at as usize);
            let open = if k >= 0 { self.b.partner[k as usize] } else { -1 };
            return open >= 0 && token_before(code, self.b.at[open as usize] as isize).is(code, "Function");
        }
        false
    }
}

/// `/^(?:async\s*\*?|sync\s*\*)/.exec(code.slice(i, i + 8))`: the match's length. `async`
/// always matches (`\*?` may be empty, so `\s*` keeps its whole run); `sync` needs a `*` right
/// after its whole run (a shorter run leaves a blank where the `*` is wanted).
fn async_modifier(w: &[u16]) -> Option<usize> {
    if starts_with_ascii(w, 0, b"async") {
        let mut j = 5;
        while j < w.len() && is_space(w[j]) {
            j += 1;
        }
        if j < w.len() && w[j] == u(b'*') {
            j += 1;
        }
        return Some(j);
    }
    if starts_with_ascii(w, 0, b"sync") {
        let mut j = 4;
        while j < w.len() && is_space(w[j]) {
            j += 1;
        }
        if j < w.len() && w[j] == u(b'*') {
            return Some(j + 1);
        }
    }
    None
}

/// `isCallArguments(code, head)`: a call in a constructor's initializer list.
fn is_call_arguments(code: &[u16], head: Token) -> bool {
    let Some(w) = head.word(code) else { return false };
    if units_eq(w, "super") || units_eq(w, "this") || units_eq(w, "assert") {
        return true;
    }
    let before = token_before(code, head.at);
    // `/^[=:,]$/.test(code[before.at] ?? '')`
    if before.word.is_none() && at(code, before.at).is_some_and(|c| c == u(b'=') || c == u(b':') || c == u(b',')) {
        return true;
    }
    if before.word.is_none() && at(code, before.at) == Some(u(b'.')) {
        let owner = token_before(code, before.at);
        return owner.is(code, "super") || owner.is(code, "this");
    }
    false
}

/// `isConstructorHead(code, head)`.
fn is_constructor_head(code: &[u16], head: Token) -> bool {
    let Some(w) = head.word(code) else { return false };
    if is_keyword(w) {
        return false;
    }
    let mut ty = w;
    let mut before = token_before(code, head.at);
    if before.word.is_none() && at(code, before.at) == Some(u(b'.')) {
        let owner = token_before(code, before.at);
        let Some(o) = owner.word(code) else { return false };
        ty = o;
        before = token_before(code, owner.at);
    }
    // `/^_*[A-Z$]/.test(type)`: the underscores, then (none given back: each is no [A-Z$]) one of [A-Z$].
    let k = ty.iter().position(|&c| c != u(b'_')).unwrap_or(ty.len());
    if !ty.get(k).is_some_and(|&c| (u(b'A')..=u(b'Z')).contains(&c) || c == u(b'$')) {
        return false;
    }
    if let Some(bw) = before.word(code) {
        return units_eq(bw, "const") || units_eq(bw, "external");
    }
    before.at < 0 || at(code, before.at).is_some_and(|c| c == u(b';') || c == u(b'{') || c == u(b'}'))
}

// ---------------------------------------------------------------- parameter names

/// `parameterNames(list)` on `code[lo..hi]`: the names a parameter list declares. `None` where
/// the reference throws (`splitParameters`).
fn parameter_names(code: &[u16], lo: usize, hi: usize, braces: &[usize], squares: &[usize]) -> Option<Vec<String>> {
    let mut names = Vec::new();
    for (s, e) in split_parameters(code, lo, hi, braces, squares)? {
        let mut item = without_annotations(&code[s..e]);
        if let Some(eq) = item.iter().position(|&c| c == u(b'=')) {
            item.truncate(eq);
        }
        trim_end(&mut item);
        // `void cb(int x)`: the name is before its own parameter list.
        if item.last() == Some(&u(b')')) {
            let mut depth: i64 = 0;
            let mut k: isize = item.len() as isize - 1;
            while k >= 0 {
                let c = item[k as usize];
                if c == u(b')') {
                    depth += 1;
                } else if c == u(b'(') {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                k -= 1;
            }
            item.truncate(k.max(0) as usize);
            trim_end(&mut item);
        }
        if let Some(n) = last_name(&item) {
            names.push(ascii_string(n));
        }
    }
    Some(names)
}

fn trim_end(v: &mut Vec<u16>) {
    while v.last().is_some_and(|&c| is_space(c)) {
        v.pop();
    }
}

/// `/([A-Za-z_$][\w$]*)$/.exec(item)?.[1]`: the leftmost start from which a name runs to the
/// end, which is the first unit of the trailing `[\w$]` run that is no digit.
fn last_name(item: &[u16]) -> Option<&[u16]> {
    let mut r = item.len();
    while r > 0 && wd(item[r - 1]) {
        r -= 1;
    }
    (r..item.len()).find(|&p| name_start(item[p])).map(|p| &item[p..])
}

/// `item.replace(/@[\w$.]+(?:\s*\([^()]*\))?/g, ' ')`. At each `@` with a name, the name's
/// whole run (the group is optional, so the match never needs it to give back), then the group
/// when a `(` follows the blanks and a `)` the paren-free run after it; else the name alone.
fn without_annotations(item: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(item.len());
    let n = item.len();
    let mut i = 0;
    while i < n {
        if item[i] == u(b'@') && i + 1 < n && wdd(item[i + 1]) {
            let mut j = i + 1;
            while j < n && wdd(item[j]) {
                j += 1;
            }
            let mut g = j;
            while g < n && is_space(item[g]) {
                g += 1;
            }
            if g < n && item[g] == u(b'(') {
                let mut q = g + 1;
                while q < n && item[q] != u(b'(') && item[q] != u(b')') {
                    q += 1;
                }
                if q < n && item[q] == u(b')') {
                    j = q + 1;
                }
            }
            out.push(SP);
            i = j;
            continue;
        }
        out.push(item[i]);
        i += 1;
    }
    out
}

/// The last offset in `[lo, hi)` of a unit whose offsets are `pos` (sorted), or -1.
fn last_in(pos: &[usize], lo: usize, hi: usize) -> isize {
    let k = pos.partition_point(|&p| p < hi);
    if k > 0 && pos[k - 1] >= lo { pos[k - 1] as isize } else { -1 }
}

/// `splitParameters(list)` on `code[lo..hi]`: a parameter list's items (spans), the optional
/// group's (`{…}` / `[…]`, always last) included. The reference recurses into the group (from its
/// bracket to the list's last close of its kind) and spreads its items into the outer list;
/// `None` past [`MAX_GROUP_DEPTH`] levels or [`MAX_SPREAD`] items spread at one level.
fn split_parameters(code: &[u16], lo: usize, hi: usize, braces: &[usize], squares: &[usize]) -> Option<Vec<(usize, usize)>> {
    let mut items: Vec<(usize, usize)> = Vec::new();
    // How many items each level pushed itself, outermost first.
    let mut own: Vec<usize> = Vec::new();
    let (mut lo, mut hi) = (lo, hi);
    'level: loop {
        if own.len() > MAX_GROUP_DEPTH {
            return None;
        }
        let first = items.len();
        let mut depth: i64 = 0;
        let mut item_start = lo;
        // `item.trim() !== ''`, kept as the item grows.
        let mut filled = false;
        let mut i = lo;
        while i < hi {
            let ch = code[i];
            if depth == 0 && (ch == u(b'{') || ch == u(b'[')) && !filled {
                // `const close = list.lastIndexOf(ch === '{' ? '}' : ']');`
                let close = last_in(if ch == u(b'{') { braces } else { squares }, lo, hi);
                own.push(items.len() - first);
                let end = if close > i as isize { close as usize } else { hi };
                lo = i + 1;
                hi = end;
                continue 'level;
            }
            if ch == u(b'(') || ch == u(b'[') || ch == u(b'{') {
                depth += 1;
            } else if ch == u(b')') || ch == u(b']') || ch == u(b'}') {
                depth -= 1;
            }
            if ch == u(b',') && depth == 0 {
                if filled {
                    items.push((item_start, i));
                }
                item_start = i + 1;
                filled = false;
            } else if !is_space(ch) {
                filled = true;
            }
            i += 1;
        }
        if filled {
            items.push((item_start, hi));
        }
        own.push(items.len() - first);
        break;
    }
    // Level j spreads every item of the levels inside it.
    let mut inner = 0usize;
    for j in (0..own.len()).rev() {
        if j + 1 < own.len() && inner > MAX_SPREAD {
            return None;
        }
        inner += own[j];
    }
    Some(items)
}

// ---------------------------------------------------------------- for heads and patterns

/// `forHeadNames(head)`: the variables a `for` head declares.
fn for_head_names(head: &[u16]) -> Vec<String> {
    // `/^([^;]*?)\bin\b/.exec(head)`: the lazy run grows one unit at a time and cannot take a
    // `;`, so the first whole-word `in` before any `;`.
    if let Some(p) = first_in(head) {
        let (a, b) = crate::jsstring::trim(&head[..p]);
        let decl = &head[a..b];
        if let Some(q) = destructured_for(decl) {
            return pattern_binders(&decl[q..]).into_iter().map(|(s, e)| ascii_string(&decl[q + s..q + e])).collect();
        }
        return declared_for(decl).map(|n| vec![ascii_string(n)]).unwrap_or_default();
    }
    // `head.split(';')[0] ?? ''`
    let init = &head[..head.iter().position(|&c| c == u(b';')).unwrap_or(head.len())];
    if !init_declares(init) {
        return Vec::new();
    }
    init_names(init).into_iter().map(|(s, e)| ascii_string(&init[s..e])).collect()
}

fn first_in(head: &[u16]) -> Option<usize> {
    let mut p = 0;
    while p < head.len() {
        if head[p] == u(b';') {
            return None;
        }
        if starts_with_ascii(head, p, b"in")
            && (p == 0 || !is_word(head[p - 1]))
            && !head.get(p + 2).is_some_and(|&c| is_word(c))
        {
            return Some(p);
        }
        p += 1;
    }
    None
}

/// The length of `final` or `var` at the start, if either is there (no word boundary asked).
fn final_or_var(s: &[u16], p: usize) -> Option<usize> {
    if starts_with_ascii(s, p, b"final") {
        Some(5)
    } else if starts_with_ascii(s, p, b"var") {
        Some(3)
    } else {
        None
    }
}

fn run(s: &[u16], mut p: usize, f: impl Fn(u16) -> bool) -> usize {
    while p < s.len() && f(s[p]) {
        p += 1;
    }
    p
}

/// `/^(?:final|var)\s*(?:[\w$.]+\s*)?([([{][\s\S]*)$/.exec(decl)`: where group 1 starts. After
/// the keyword, the whole blank run (a bracket is no blank); then a bracket, or a `[\w$.]` run
/// and its blanks and a bracket (a shorter run or fewer blanks leave no bracket next).
fn destructured_for(decl: &[u16]) -> Option<usize> {
    let kw = final_or_var(decl, 0)?;
    let q = run(decl, kw, is_space);
    let opens = |c: u16| c == u(b'(') || c == u(b'[') || c == u(b'{');
    match decl.get(q) {
        Some(&c) if opens(c) => Some(q),
        Some(&c) if wdd(c) => {
            let r = run(decl, run(decl, q, wdd), is_space);
            decl.get(r).is_some_and(|&c| opens(c)).then_some(r)
        }
        _ => None,
    }
}

/// `[\w$.]+\s*\??\s+` exactly over `s[p..]`: a run, blanks, then either `?` and at least one
/// blank, or (no `?`) at least one blank, to the end.
fn type_then_blanks_to_end(s: &[u16], p: usize) -> bool {
    let r = run(s, p, wdd);
    if r == p {
        return false;
    }
    let w = run(s, r, is_space);
    if s.get(w) == Some(&u(b'?')) {
        let w2 = run(s, w + 1, is_space);
        return w2 > w + 1 && w2 == s.len();
    }
    w > r && w == s.len()
}

/// `/^(?:(?:final|var|const)\s+(?:[\w$.]+\s*\??\s+)?|[\w$.]+\s*\??\s+)([A-Za-z_$][\w$]*)$/`:
/// group 1. Both alternatives end in a blank and a name holds none, so the name is the text
/// after the last blank; what is before it must be one alternative whole.
fn declared_for(decl: &[u16]) -> Option<&[u16]> {
    let last_blank = decl.iter().rposition(|&c| is_space(c))?;
    let name = &decl[last_blank + 1..];
    if name.is_empty() || !name_start(name[0]) || !name[1..].iter().all(|&c| wd(c)) {
        return None;
    }
    let prefix = &decl[..last_blank + 1];
    let a = ["final", "var", "const"].iter().any(|kw| {
        if !starts_with_ascii(prefix, 0, kw.as_bytes()) {
            return false;
        }
        let w = run(prefix, kw.len(), is_space);
        w > kw.len() && (w == prefix.len() || type_then_blanks_to_end(&prefix[w..], 0))
    });
    (a || type_then_blanks_to_end(prefix, 0)).then_some(name)
}

/// `/^\s*(?:(?:final|var|const|late)\b|[\w$.]+\s*\??\s+[A-Za-z_$][\w$]*\s*=)/.test(init)`.
fn init_declares(init: &[u16]) -> bool {
    let p = run(init, 0, is_space);
    for kw in ["final", "var", "const", "late"] {
        if starts_with_ascii(init, p, kw.as_bytes()) && !init.get(p + kw.len()).is_some_and(|&c| is_word(c)) {
            return true;
        }
    }
    let r = run(init, p, wdd);
    if r == p {
        return false;
    }
    let w = run(init, r, is_space);
    let n0 = if init.get(w) == Some(&u(b'?')) {
        let w2 = run(init, w + 1, is_space);
        if w2 == w + 1 {
            return false;
        }
        w2
    } else {
        if w == r {
            return false;
        }
        w
    };
    if !init.get(n0).is_some_and(|&c| name_start(c)) {
        return false;
    }
    let e = run(init, n0 + 1, wd);
    let f = run(init, e, is_space);
    init.get(f) == Some(&u(b'='))
}

/// `[...init.matchAll(/(?:^|,|\s)([A-Za-z_$][\w$]*)\s*=(?![=>])/g)]`: group 1 of each match. At
/// each place the three alternatives in order (`^` at the start only); the name and its blanks
/// whole (a shorter name or fewer blanks leave no `=` next).
fn init_names(init: &[u16]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut p = 0;
    let try_name = |s: usize| -> Option<(usize, usize, usize)> {
        if !init.get(s).is_some_and(|&c| name_start(c)) {
            return None;
        }
        let e = run(init, s + 1, wd);
        let f = run(init, e, is_space);
        if init.get(f) == Some(&u(b'=')) && !init.get(f + 1).is_some_and(|&c| c == u(b'=') || c == u(b'>')) {
            Some((s, e, f + 1))
        } else {
            None
        }
    };
    while p < init.len() {
        let mut hit = None;
        if p == 0 {
            hit = try_name(0);
        }
        if hit.is_none() && (init[p] == u(b',') || is_space(init[p])) {
            hit = try_name(p + 1);
        }
        match hit {
            Some((s, e, end)) => {
                out.push((s, e));
                p = end;
            }
            None => p += 1,
        }
    }
    out
}

/// `patternBinders(pattern)` as spans of names (the caller drops `_` and the reserved words
/// when it binds; the reference drops them here, which is the same set of binds):
/// `/(?<![\w$.])([A-Za-z_$][\w$]*)(?![\w$])(?!\s*[:(])(?!\s+[A-Za-z_$(])/g`. A name is a whole
/// `[\w$]` run whose unit before is no `[\w$.]` (a shorter name meets `(?![\w$])`, a later start
/// the lookbehind); after its blank run, no `:` or `(`, and after a non-empty blank run no name
/// start or `(` (a shorter blank run leaves a blank next, which neither lookahead takes).
fn pattern_binders(text: &[u16]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut p = 0;
    while p < text.len() {
        if name_start(text[p]) && (p == 0 || !wdd(text[p - 1])) {
            let e = run(text, p + 1, wd);
            let f = run(text, e, is_space);
            let next = text.get(f).copied();
            let ok = !next.is_some_and(|c| c == u(b':') || c == u(b'('))
                && !(f > e && next.is_some_and(|c| name_start(c) || c == u(b'(')));
            if ok {
                let w = &text[p..e];
                if !(units_eq(w, "_") || word_in(w, &DART_RESERVED)) {
                    out.push((p, e));
                }
                p = e;
                continue;
            }
        }
        p += 1;
    }
    out
}

/// `/(?<![\w$.])([A-Za-z_$][\w$]*)(?=\s*(?:=(?![=>])|;))/g` over the code: each match's name.
/// The name is a whole `[\w$]` run (a shorter one has a `[\w$]` next, which the lookahead does
/// not take), then its whole blank run, then `=` not before `=` or `>`, or `;`.
fn local_declarations(code: &[u16]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut p = 0;
    while p < code.len() {
        if name_start(code[p]) && (p == 0 || !wdd(code[p - 1])) {
            let e = run(code, p + 1, wd);
            let f = run(code, e, is_space);
            let ok = match code.get(f) {
                Some(&c) if c == u(b'=') => !code.get(f + 1).is_some_and(|&d| d == u(b'=') || d == u(b'>')),
                Some(&c) => c == u(b';'),
                None => false,
            };
            if ok {
                out.push((p, e));
                p = e;
                continue;
            }
            // the positions inside the run fail the lookbehind
            p = e;
            continue;
        }
        p += 1;
    }
    out
}

/// The lookahead of the pattern-variable pattern at `e`, the end of a name whose maximal run
/// ends at `ne`: `(?=\s*(?:[)\]},:]|\?(?!\s*[\w$])|=>|\bwhen\b|&&|\|\|))`. Inside the run
/// (`e < ne`) the unit at `e` is no blank and only `\bwhen\b` can hold, after a `$`.
fn pattern_variable_ends(code: &[u16], e: usize, ne: usize) -> bool {
    let when_at = |f: usize| {
        starts_with_ascii(code, f, b"when")
            && (f == 0 || !is_word(code[f - 1]))
            && !code.get(f + 4).is_some_and(|&c| is_word(c))
    };
    if e < ne {
        return when_at(e);
    }
    let f = run(code, e, is_space);
    match code.get(f) {
        Some(&c) if matches!(c, 0x29 | 0x5D | 0x7D | 0x2C | 0x3A) => true,
        Some(&c) if c == u(b'?') => {
            let g = run(code, f + 1, is_space);
            !code.get(g).is_some_and(|&d| wd(d))
        }
        Some(_) => starts_with_ascii(code, f, b"=>") || when_at(f) || starts_with_ascii(code, f, b"&&") || starts_with_ascii(code, f, b"||"),
        None => false,
    }
}

/// A name starting at `n0` followed by the pattern variable's lookahead: the longest that is
/// (the name is greedy and gives back one unit at a time).
fn pattern_variable_name(code: &[u16], n0: usize) -> Option<usize> {
    if !code.get(n0).is_some_and(|&c| name_start(c)) {
        return None;
    }
    let ne = run(code, n0 + 1, wd);
    if pattern_variable_ends(code, ne, ne) {
        return Some(ne);
    }
    // Giving back: only an end right after a `$` before a whole `when` holds.
    let mut e = ne;
    while e > n0 + 1 {
        e -= 1;
        if code[e - 1] == u(b'$') && pattern_variable_ends(code, e, ne) {
            return Some(e);
        }
    }
    None
}

/// `/(?<![\w$.])(?:final|var)\s+(?:[\w$.]+\s*\??\s+)?([A-Za-z_$][\w$]*)(?=…)/g` over the code:
/// (the match's index, the name's span). With the optional type first: its whole run, then the
/// blanks and `?` as in a declared type, then a name; else the name right after the keyword's
/// blanks. Each name as [`pattern_variable_name`] reads it. A blank run is read once, where V8
/// tries each split of `\s*\??\s+` (quadratic in the run).
fn pattern_variables(code: &[u16]) -> Vec<(usize, usize, usize)> {
    let mut out = Vec::new();
    let mut p = 0;
    while p < code.len() {
        if p == 0 || !wdd(code[p - 1]) {
            if let Some(kw) = final_or_var(code, p) {
                let q = run(code, p + kw, is_space);
                if q > p + kw {
                    // (a) the type, then the name
                    let mut found = None;
                    let r = run(code, q, wdd);
                    if r > q {
                        let w = run(code, r, is_space);
                        let n0 = if code.get(w) == Some(&u(b'?')) {
                            let w2 = run(code, w + 1, is_space);
                            (w2 > w + 1).then_some(w2)
                        } else {
                            (w > r).then_some(w)
                        };
                        if let Some(n0) = n0 {
                            found = pattern_variable_name(code, n0).map(|e| (n0, e));
                        }
                    }
                    // (b) the name right after the keyword's blanks
                    if found.is_none() {
                        found = pattern_variable_name(code, q).map(|e| (q, e));
                    }
                    if let Some((s, e)) = found {
                        out.push((p, s, e));
                        p = e;
                        continue;
                    }
                }
            }
        }
        p += 1;
    }
    out
}

/// `/(?<![\w$.])(?:final|var)\s*(?:[A-Z][\w$]*\s*)?([([{])/g` over the code: (the match's
/// index, the bracket's offset). The keyword's whole blank run, then a bracket, or a capitalised
/// `[\w$]` run, its blanks and a bracket (each run whole: a shorter one leaves no bracket next).
fn destructurings(code: &[u16]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let opens = |c: u16| c == u(b'(') || c == u(b'[') || c == u(b'{');
    let mut p = 0;
    while p < code.len() {
        if p == 0 || !wdd(code[p - 1]) {
            if let Some(kw) = final_or_var(code, p) {
                let q = run(code, p + kw, is_space);
                let open = match code.get(q) {
                    Some(&c) if opens(c) => Some(q),
                    Some(&c) if (u(b'A')..=u(b'Z')).contains(&c) => {
                        let r = run(code, run(code, q + 1, wd), is_space);
                        code.get(r).is_some_and(|&c| opens(c)).then_some(r)
                    }
                    _ => None,
                };
                if let Some(o) = open {
                    out.push((p, o));
                    p = o + 1;
                    continue;
                }
            }
        }
        p += 1;
    }
    out
}

/// `/^\s*=(?![=>])/.test(window)` on the 3 units after a close: the window's blank run, an
/// `=`, and no `=` or `>` after it within the window.
fn assigned_after(w: &[u16]) -> bool {
    let j = run(w, 0, is_space);
    w.get(j) == Some(&u(b'=')) && !w.get(j + 1).is_some_and(|&c| c == u(b'=') || c == u(b'>'))
}

// ---------------------------------------------------------------- TYPE_BODY_HEAD

const MODIFIER_KEYWORDS: [&[u8]; 7] = [b"abstract", b"base", b"final", b"sealed", b"interface", b"mixin", b"augment"];
const TYPE_KEYWORDS: [&[u8]; 4] = [b"class", b"mixin", b"enum", b"extension"];

/// `TYPE_BODY_HEAD.test(head)`:
/// `/^\s*(?:@[\w$.]+(?:\s*\((?:[^()]|\([^()]*\))*\))?\s*)*(?:(?:abstract|base|final|sealed|interface|mixin|augment)\s+)*(?:class|mixin|enum|extension)\b/`.
/// Whether any path matches (a `test` asks no more). The blank runs are whole (a shorter one
/// leaves a blank where `@`, `(` or a keyword is wanted); an annotation's arguments read one way
/// (`[^()]` and a paren group start with different units, and only the first `)` at their level
/// can close them); the one real choice is an annotation's name giving back, after which only
/// the modifiers and a type keyword can follow, right there (`@fooclass`).
pub fn type_body_head(h: &[u16]) -> bool {
    let n = h.len();
    let ws = |p: usize| run(h, p, is_space);
    // `(?:(?:abstract|…)\s+)*(?:class|mixin|enum|extension)\b` from p.
    let modifiers_then_type = |mut p: usize| -> bool {
        loop {
            for kw in TYPE_KEYWORDS {
                if starts_with_ascii(h, p, kw) && !h.get(p + kw.len()).is_some_and(|&c| is_word(c)) {
                    return true;
                }
            }
            let mut next = None;
            for kw in MODIFIER_KEYWORDS {
                if starts_with_ascii(h, p, kw) {
                    let r = ws(p + kw.len());
                    if r > p + kw.len() {
                        next = Some(r);
                        break;
                    }
                }
            }
            match next {
                Some(r) => p = r,
                None => return false,
            }
        }
    };
    let mut p = ws(0);
    loop {
        if modifiers_then_type(p) {
            return true;
        }
        if p >= n || h[p] != u(b'@') {
            return false;
        }
        let q = p + 1;
        let r = run(h, q, wdd);
        if r == q {
            return false;
        }
        // The name given back to x (at least one unit kept).
        for x in q + 1..r {
            if modifiers_then_type(x) {
                return true;
            }
        }
        let y = ws(r);
        if y < n && h[y] == u(b'(') {
            // `\((?:[^()]|\([^()]*\))*\)`
            let mut i = y + 1;
            let end = loop {
                if i >= n {
                    break None;
                }
                let c = h[i];
                if c == u(b')') {
                    break Some(i + 1);
                }
                if c == u(b'(') {
                    let j = run(h, i + 1, |d| d != u(b'(') && d != u(b')'));
                    if j < n && h[j] == u(b')') {
                        i = j + 1;
                        continue;
                    }
                    break None;
                }
                i += 1;
            };
            match end {
                Some(z) => p = ws(z),
                None => return false,
            }
        } else {
            p = y;
        }
    }
}

// ---------------------------------------------------------------- lexing

/// `blankDartLiterals(source)`: comments and the text of string literals blanked to spaces
/// (offsets, `\n` and `\r` kept). Code inside a `${…}` interpolation stays, minus the braces
/// that delimit it; block comments nest; raw strings have no escapes or interpolation.
pub fn blank_dart_literals(source: &[u16]) -> Vec<u16> {
    let n = source.len();
    let mut out = source.to_vec();
    let blank = |out: &mut Vec<u16>, from: usize, to: usize| {
        for k in from..to.min(n) {
            if source[k] != LF && source[k] != CR {
                out[k] = SP;
            }
        }
    };
    // The strings an interpolation was opened from, innermost last: (quote unit, quote length, braces).
    let mut suspended: Vec<(u16, usize, usize)> = Vec::new();
    let mut quote: Option<(u16, usize)> = None;
    let mut raw = false;
    let mut i = 0;
    let quote_at = |i: usize, q: u16, len: usize| i + len <= n && source[i..i + len].iter().all(|&c| c == q);
    while i < n {
        if let Some((q, len)) = quote {
            if quote_at(i, q, len) {
                i += len;
                quote = None;
                continue;
            }
            let ch = source[i];
            if !raw && ch == u(b'\\') {
                blank(&mut out, i, i + 2);
                i += 2;
                continue;
            }
            if !raw && ch == u(b'$') && source.get(i + 1) == Some(&u(b'{')) {
                blank(&mut out, i, i + 2);
                suspended.push((q, len, 0));
                quote = None;
                i += 2;
                continue;
            }
            // A single-quoted string ends at the line's end however it was left.
            if len == 1 && ch == LF {
                quote = None;
                i += 1;
                continue;
            }
            blank(&mut out, i, i + 1);
            i += 1;
            continue;
        }
        let ch = source[i];
        if ch == u(b'/') && source.get(i + 1) == Some(&u(b'/')) {
            let end = (i..n).find(|&k| source[k] == LF).unwrap_or(n);
            blank(&mut out, i, end);
            i = end;
            continue;
        }
        if ch == u(b'/') && source.get(i + 1) == Some(&u(b'*')) {
            let mut depth = 1usize;
            let mut j = i + 2;
            while j < n && depth > 0 {
                if source[j] == u(b'/') && source.get(j + 1) == Some(&u(b'*')) {
                    depth += 1;
                    j += 2;
                } else if source[j] == u(b'*') && source.get(j + 1) == Some(&u(b'/')) {
                    depth -= 1;
                    j += 2;
                } else {
                    j += 1;
                }
            }
            blank(&mut out, i, j);
            i = j;
            continue;
        }
        if !suspended.is_empty() && (ch == u(b'{') || ch == u(b'}')) {
            let top = suspended.last_mut().unwrap();
            if ch == u(b'{') {
                top.2 += 1;
            } else if top.2 > 0 {
                top.2 -= 1;
            } else {
                let (q, len, _) = *top;
                blank(&mut out, i, i + 1);
                suspended.pop();
                quote = Some((q, len));
                raw = false;
            }
            i += 1;
            continue;
        }
        if ch == u(b'"') || ch == u(b'\'') {
            // `source[i - 1] === 'r' && !/[\w$]/.test(source[i - 2] ?? '')`
            raw = i >= 1 && source[i - 1] == u(b'r') && !(i >= 2 && wd(source[i - 2]));
            let len = if source.get(i + 1) == Some(&ch) && source.get(i + 2) == Some(&ch) { 3 } else { 1 };
            quote = Some((ch, len));
            i += len;
            continue;
        }
        i += 1;
    }
    out
}

/// `blankTypeArguments(code)`: type-argument lists blanked (`Map<String, int>`, `<T>(x) =>`,
/// `<int>[]`). A `<` opens one when it follows a `[\w$]` (no space), or when what it closes is
/// followed by `(`, `[`, `{` or `.`.
pub fn blank_type_arguments(code: &[u16]) -> Vec<u16> {
    let mut out = code.to_vec();
    let lt = u(b'<');
    let next_lt = |from: usize| (from..code.len()).find(|&k| code[k] == lt);
    let mut i = next_lt(0);
    let scan = if i.is_some() { Some(TypeArgumentScan::new(code)) } else { None };
    while let Some(ii) = i {
        if let Some(end) = scan.as_ref().unwrap().end(code, ii) {
            let glued = ii > 0 && wd(code[ii - 1]);
            let next = code.get(skip_space(code, end + 1)).copied();
            if glued || matches!(next, Some(0x28 | 0x5B | 0x7B | 0x2E)) {
                for k in ii..=end {
                    if out[k] != LF && out[k] != CR {
                        out[k] = SP;
                    }
                }
                i = next_lt(end + 1);
                continue;
            }
        }
        i = next_lt(ii + 1);
    }
    out
}

/// `typeArgumentsEnd(code, open)`: the offset of the `>` closing a type-argument list opened at
/// `open`, within 400 units, or none.
fn type_arguments_end(code: &[u16], open: usize) -> Option<usize> {
    let mut angles: i64 = 0;
    let mut parens: i64 = 0;
    let limit = code.len().min(open + 400);
    for i in open..limit {
        let ch = code[i];
        if ch == u(b'<') {
            angles += 1;
        } else if ch == u(b'>') {
            if i > 0 && code[i - 1] == u(b'=') {
                return None;
            }
            angles -= 1;
            if angles == 0 {
                return if parens == 0 { Some(i) } else { None };
            }
        } else if ch == u(b'(') || ch == u(b'{') {
            parens += 1;
        } else if ch == u(b')') || ch == u(b'}') {
            parens -= 1;
            if parens < 0 {
                return None;
            }
        } else if !(wd(ch) || is_space(ch) || ch == u(b'.') || ch == u(b',') || ch == u(b'?')) {
            return None;
        }
    }
    None
}

/// `typeArgumentsEnd` without reading the 400 units unit by unit: between two units that can
/// end the scan (`>`, `)`, `}`, or a unit outside `[\w$\s.,?<({]`) the scan only counts `<`
/// and `(` / `{`, so it jumps to the next such unit and adds the counts from prefix sums. The
/// same answer as [`type_arguments_end`] (a Rust test holds them equal); a run of `<` costs the
/// units that can end it, not 400 a `<`.
struct TypeArgumentScan {
    /// The first unit at or after each offset that can end the scan (the length when none).
    stop: Vec<u32>,
    /// `<` before each offset, and `(` or `{` before each offset.
    angles: Vec<u32>,
    opens: Vec<u32>,
}

impl TypeArgumentScan {
    fn new(code: &[u16]) -> TypeArgumentScan {
        let n = code.len();
        let mut stop = vec![n as u32; n + 1];
        let mut angles = vec![0u32; n + 1];
        let mut opens = vec![0u32; n + 1];
        for i in 0..n {
            let ch = code[i];
            angles[i + 1] = angles[i] + u32::from(ch == u(b'<'));
            opens[i + 1] = opens[i] + u32::from(ch == u(b'(') || ch == u(b'{'));
        }
        for i in (0..n).rev() {
            let ch = code[i];
            let counted = ch == u(b'<') || ch == u(b'(') || ch == u(b'{');
            let plain = wd(ch) || is_space(ch) || ch == u(b'.') || ch == u(b',') || ch == u(b'?');
            stop[i] = if counted || plain { stop[i + 1] } else { i as u32 };
        }
        TypeArgumentScan { stop, angles, opens }
    }

    fn end(&self, code: &[u16], open: usize) -> Option<usize> {
        let limit = code.len().min(open + 400);
        let mut angles: i64 = 0;
        let mut parens: i64 = 0;
        let mut i = open;
        loop {
            let j = (self.stop[i] as usize).min(limit);
            angles += i64::from(self.angles[j] - self.angles[i]);
            parens += i64::from(self.opens[j] - self.opens[i]);
            if j >= limit {
                return None;
            }
            let ch = code[j];
            if ch == u(b'>') {
                if j > 0 && code[j - 1] == u(b'=') {
                    return None;
                }
                angles -= 1;
                if angles == 0 {
                    return if parens == 0 { Some(j) } else { None };
                }
            } else if ch == u(b')') || ch == u(b'}') {
                parens -= 1;
                if parens < 0 {
                    return None;
                }
            } else {
                return None;
            }
            i = j + 1;
        }
    }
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
    fn u8(&mut self) -> Result<u8, String> {
        let b = *self.data.get(self.k).ok_or("a short frame")?;
        self.k += 1;
        Ok(b)
    }
    fn text(&mut self) -> Result<Vec<u16>, String> {
        let len = self.u32()? as usize;
        let bytes = self.data.get(self.k..self.k + 2 * len).ok_or("a short text")?;
        self.k += 2 * len;
        Ok(bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect())
    }
}

/// A number as the reference's answer is compared: `String(x)`, and `-0` for negative zero.
fn number_json(x: f64) -> String {
    if x == 0.0 && x.is_sign_negative() {
        "\"-0\"".into()
    } else {
        format!("\"{}\"", crate::jsstring::number_to_string(x))
    }
}

/// The pattern steps (`dartPattern:<id>`): each hand-written matcher on a text, answered as
/// the proof's V8 side answers the pattern (see `scripts/resolve-dart-scopes-lib.mjs`).
fn pattern_answer(id: &str, t: &[u16]) -> Result<String, String> {
    let spans = |v: Vec<(usize, usize)>| -> String {
        let parts: Vec<String> = v.iter().map(|(a, b)| format!("[{a},{b}]")).collect();
        format!("[{}]", parts.join(","))
    };
    let b = |x: bool| if x { "1".to_string() } else { "0".to_string() };
    Ok(match id {
        "name" => b(!t.is_empty() && name_start(t[0]) && t[1..].iter().all(|&c| wd(c))),
        "dotEnd" => b(ends_in_dot(t)),
        "lineComment" => crate::jspath::json_units(strip_line_comment(t)),
        "async" => async_modifier(&t[..t.len().min(8)]).map_or("-1".into(), |m| m.to_string()),
        "annotations" => crate::jspath::json_units(&without_annotations(t)),
        "lastName" => last_name(t).map_or("null".into(), crate::jspath::json_units),
        "forIn" => first_in(t).map_or("-1".into(), |p| p.to_string()),
        "destructuredFor" => destructured_for(t).map_or("-1".into(), |p| p.to_string()),
        "declaredFor" => declared_for(t).map_or("null".into(), crate::jspath::json_units),
        "initDeclares" => b(init_declares(t)),
        "initNames" => spans(init_names(t)),
        "binders" => {
            // every match, the reserved words and `_` included, as the pattern finds them
            spans(binder_matches(t))
        }
        "locals" => spans(local_declarations(t)),
        "patternVariables" => {
            let parts: Vec<String> = pattern_variables(t).iter().map(|(i, s, e)| format!("[{i},{s},{e}]")).collect();
            format!("[{}]", parts.join(","))
        }
        "destructurings" => spans(destructurings(t)),
        "assigned" => b(assigned_after(&t[..t.len().min(3)])),
        "typeBodyHead" => b(type_body_head(t)),
        "constructorType" => {
            let k = t.iter().position(|&c| c != u(b'_')).unwrap_or(t.len());
            b(t.get(k).is_some_and(|&c| (u(b'A')..=u(b'Z')).contains(&c) || c == u(b'$')))
        }
        other => return Err(format!("no pattern {other}")),
    })
}

/// `patternBinders`' pattern alone (no word dropped).
fn binder_matches(text: &[u16]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut p = 0;
    while p < text.len() {
        if name_start(text[p]) && (p == 0 || !wdd(text[p - 1])) {
            let e = run(text, p + 1, wd);
            let f = run(text, e, is_space);
            let next = text.get(f).copied();
            if !next.is_some_and(|c| c == u(b':') || c == u(b'(')) && !(f > e && next.is_some_and(|c| name_start(c) || c == u(b'('))) {
                out.push((p, e));
                p = e;
                continue;
            }
        }
        p += 1;
    }
    out
}

/// Test support (`debugResolveLookup`): the module's steps on framed texts.
///
/// - `dartScopes`: per text, the scopes as JSON ([`DartFileScopes::to_json`]) or `null`.
/// - `dartLocallyBound`: one text, then a count and per query a name and a number (`at`):
///   a string of `1` and `0`; `null` when the scopes are not exact.
/// - `dartGate`: one text, a byte for the lines (0 `split('\n')`, 1 `split(/\r?\n/)`, 2 none,
///   3 the lines given: a count and each line), then a count and per query the language, the
///   kind, the name, the line and the column: a string of `k` (kept) and `d` (dropped).
/// - `dartNameColumn`: per query a line, a name and a column: a JSON list of numbers as strings.
/// - `dartBlankLiterals`, `dartBlankTypeArguments`: per text, the text blanked (JSON strings).
/// - `dartPattern` with the pattern's id as `arg`: per text, the matcher's answer.
/// - `time:<step>`: the milliseconds the port took (the answer built and dropped); `time:dartGate`
///   with `arg` `questions` times the questions alone, after the scopes and lines are read.
pub fn debug_step(name: &str, data: &[u8], arg: &str) -> Option<Result<String, String>> {
    let (timed, step) = match name.strip_prefix("time:") {
        Some(n) => (true, n),
        None => (false, name),
    };
    const STEPS: [&str; 7] = ["dartScopes", "dartLocallyBound", "dartGate", "dartNameColumn", "dartBlankLiterals", "dartBlankTypeArguments", "dartPattern"];
    if !STEPS.contains(&step) {
        return None;
    }
    let run = || -> Result<String, String> {
        let mut t0;
        let out: String;
        match step {
            "dartScopes" | "dartBlankLiterals" | "dartBlankTypeArguments" | "dartPattern" => {
                let texts = read_frame_texts(data)?;
                t0 = std::time::Instant::now();
                let parts: Vec<String> = texts
                    .iter()
                    .map(|t| match step {
                        "dartScopes" => Ok(read_scopes(t).map_or("null".into(), |s| s.to_json())),
                        "dartBlankLiterals" => Ok(crate::jspath::json_units(&blank_dart_literals(t))),
                        "dartBlankTypeArguments" => Ok(crate::jspath::json_units(&blank_type_arguments(t))),
                        _ => pattern_answer(arg, t),
                    })
                    .collect::<Result<_, String>>()?;
                out = format!("[{}]", parts.join(","));
            }
            "dartLocallyBound" => {
                let mut r = FrameReader { data, k: 0 };
                let text = r.text()?;
                let count = r.u32()?;
                let mut qs = Vec::with_capacity(count as usize);
                for _ in 0..count {
                    let n = r.text()?;
                    qs.push((n, r.f64()?));
                }
                t0 = std::time::Instant::now();
                out = match read_scopes(&text) {
                    None => "null".into(),
                    Some(s) => {
                        let mut a = String::with_capacity(qs.len() + 2);
                        a.push('"');
                        for (n, x) in &qs {
                            a.push(if is_dart_locally_bound(&s, n, *x) { '1' } else { '0' });
                        }
                        a.push('"');
                        a
                    }
                };
            }
            "dartGate" => {
                let mut r = FrameReader { data, k: 0 };
                let text = r.text()?;
                let mode = r.u8()?;
                let given = if mode == 3 {
                    let c = r.u32()?;
                    let mut v = Vec::new();
                    for _ in 0..c {
                        v.push(r.text()?);
                    }
                    Some(v)
                } else {
                    None
                };
                let count = r.u32()?;
                let mut qs = Vec::with_capacity(count as usize);
                for _ in 0..count {
                    let lang = String::from_utf16_lossy(&r.text()?);
                    let kind = String::from_utf16_lossy(&r.text()?);
                    let n = r.text()?;
                    let line = r.f64()?;
                    let column = r.f64()?;
                    qs.push((lang, kind, n, line, column));
                }
                t0 = std::time::Instant::now();
                let lines = match mode {
                    0 => Some(DartLines::split_lf(text.clone())),
                    1 => Some(DartLines::split_crlf(text.clone())),
                    3 => Some(DartLines::from_lines(given.as_deref().unwrap_or(&[]))),
                    _ => None,
                };
                let scopes = read_scopes(&text);
                if arg == "questions" {
                    // `time:dartGate` with `questions`: the questions alone, the text already read.
                    t0 = std::time::Instant::now();
                }
                out = match scopes {
                    None => "null".into(),
                    Some(s) => {
                        let mut a = String::with_capacity(qs.len() + 2);
                        a.push('"');
                        for (lang, kind, n, line, column) in &qs {
                            let g = GateRef { language: lang, kind, name: n, line: *line, column: *column };
                            a.push(if gate_keeps(Some(&s), lines.as_ref(), &g) { 'k' } else { 'd' });
                        }
                        a.push('"');
                        a
                    }
                };
            }
            "dartNameColumn" => {
                let mut r = FrameReader { data, k: 0 };
                let mut qs = Vec::new();
                while r.k < data.len() {
                    let line = r.text()?;
                    let n = r.text()?;
                    let c = r.f64()?;
                    if n.is_empty() || !name_start(n[0]) || !n[1..].iter().all(|&c| wd(c)) {
                        return Err("nameColumn takes a name the gate accepts".into());
                    }
                    qs.push((line, n, c));
                }
                t0 = std::time::Instant::now();
                let parts: Vec<String> = qs
                    .iter()
                    .map(|(line, n, c)| {
                        let plain = name_column(line, n, *c);
                        let lines = DartLines::from_lines(std::slice::from_ref(line));
                        let indexed = name_column_in(&lines, 0, n, *c);
                        if plain.to_bits() != indexed.to_bits() && !(plain.is_nan() && indexed.is_nan()) {
                            // the two forms must agree; a difference shows as an answer no number is
                            "\"indexed form differs\"".to_string()
                        } else {
                            number_json(plain)
                        }
                    })
                    .collect();
                out = format!("[{}]", parts.join(","));
            }
            other => return Err(format!("no step {other}")),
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

#[cfg(test)]
mod tests {
    use super::*;

    fn units(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn scopes(s: &str) -> String {
        read_scopes(&units(s)).map_or("null".into(), |x| x.to_json())
    }

    #[test]
    fn keyword_tables() {
        // DART_KEYWORDS is DART_RESERVED and 32 more words.
        let mut all: Vec<&str> = DART_RESERVED.iter().chain(DART_BUILT_IN.iter()).copied().collect();
        all.sort();
        all.dedup();
        assert_eq!(all.len(), 33 + 32);
    }

    /// The reference's answers (read from it with the proof's library).
    #[test]
    fn reference_cases() {
        let cases = [
            (
                "Override overrideWith(CreatedT Function(Ref ref, ArgT arg) create) {\n  return Override((ref) => create(ref, argument) as Object);\n}",
                r#"{"lineStarts":[0,69,130],"names":[["create",[[67,130,0]]],["ref",[[93,127,0]]]]}"#,
            ),
            (
                "void g() { for (final x in xs) x(); for (var i = 0, j = n; i < j; i++) { j(); } }",
                r#"{"lineStarts":[0],"names":[["x",[[15,34,0]]],["i",[[40,78,0]]],["j",[[40,78,0]]]]}"#,
            ),
            ("class C { C(this.a) : b = a, super(a) { a(); } int f = 1; }", r#"{"lineStarts":[0],"names":[["a",[[20,45,0]]]]}"#),
            (
                "void g() { switch (v) { case Foo(:final value): value(); } if (v case final y?) y(); final (a, b) = r; int make() => 2; }",
                r#"{"lineStarts":[0],"names":[["make",[[107,120,1]]],["value",[[34,57,0]]],["y",[[70,120,0]]],["a",[[85,120,0]]],["b",[[85,120,0]]]]}"#,
            ),
            ("void g() { try {} on E catch (e, s) { s(); } }", r#"{"lineStarts":[0],"names":[["e",[[36,43,0]]],["s",[[36,43,0]]]]}"#),
            ("void f(int a) { ", r#"{"lineStarts":[0],"names":[]}"#),
            ("@fooclass { int a = 1; }", r#"{"lineStarts":[0],"names":[]}"#),
            ("void g() { switch (v) { case final x$when)   : x$(); } }", r#"{"lineStarts":[0],"names":[["x$when",[[29,53,0]]]]}"#),
        ];
        for (t, want) in cases {
            assert_eq!(scopes(t), want, "{t}");
        }
    }

    #[test]
    fn not_exact_past_the_bounds() {
        let deep = |n: usize| format!("void f({}a{}) {{ a(); }}", "[".repeat(n), "]".repeat(n));
        assert!(read_scopes(&units(&deep(MAX_GROUP_DEPTH))).is_some());
        assert!(read_scopes(&units(&deep(MAX_GROUP_DEPTH + 1))).is_none());
        let wide = |n: usize| format!("void f({{{}}}) {{ a(); }}", "int a, ".repeat(n));
        assert!(read_scopes(&units(&wide(MAX_SPREAD))).is_some());
        assert!(read_scopes(&units(&wide(MAX_SPREAD + 1))).is_none());
    }

    #[test]
    fn questions_through_the_index_match_a_pass() {
        // Many scopes of one name: the index answers as the reference's pass does.
        let mut t = String::new();
        for i in 0..200 {
            t.push_str(&format!("void f{i}(a) {{ a(); {} }}\n", if i % 3 == 0 { "{ final a = 1; }" } else { "" }));
        }
        let s = read_scopes(&units(&t)).unwrap();
        let b = s.get("a").unwrap();
        assert!(b.scopes.len() >= FEW_SCOPES);
        for at in 0..t.len() + 2 {
            let at = at as f64;
            let pass_any = b.scopes.iter().any(|x| at >= x.start as f64 && at <= x.end as f64);
            assert_eq!(b.any_around(at), pass_any);
            let mut nearest: Option<&Scope> = None;
            for x in &b.scopes {
                if at >= x.start as f64 && at <= x.end as f64 && nearest.is_none_or(|n| x.start > n.start) {
                    nearest = Some(x);
                }
            }
            assert_eq!(b.nearest_around(at), nearest.map(|x| x.fn_));
        }
    }

    #[test]
    fn name_column_forms_agree() {
        let lines = ["a a a", "xa a ax a", "\u{e9} a", "ab", "", "aaaaa a", "$a a$ a"];
        for l in lines {
            let lu = units(l);
            let dl = DartLines::from_lines(std::slice::from_ref(&lu));
            for n in ["a", "ab", "a$"] {
                for c in [-2.0, -1.0, 0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 1.5, f64::NAN, f64::INFINITY, f64::NEG_INFINITY, 1e300, -0.0] {
                    let a = name_column(&lu, &units(n), c);
                    let b = name_column_in(&dl, 0, &units(n), c);
                    assert!(a.to_bits() == b.to_bits(), "{l:?} {n} {c}: {a} {b}");
                }
            }
        }
    }

    #[test]
    fn type_argument_scan_is_type_arguments_end() {
        let alphabet = ["<", ">", "=", "(", ")", "{", "}", "[", "a", " ", ",", ".", "?", "$", "\n", ";", "\u{e9}", "<<", ">>"];
        let mut seed = 7u64;
        let mut next = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (seed >> 33) as usize
        };
        for round in 0..20_000 {
            let len = next() % if round % 10 == 0 { 600 } else { 40 };
            let t: String = (0..len).map(|_| alphabet[next() % alphabet.len()]).collect();
            let c = units(&t);
            let scan = TypeArgumentScan::new(&c);
            for open in 0..c.len() {
                if c[open] == u(b'<') {
                    assert_eq!(scan.end(&c, open), type_arguments_end(&c, open), "{t:?} at {open}");
                }
            }
        }
    }

    #[test]
    fn blanks_literals() {
        let t = "a('x\\'y', \"\"\"q\n\"\"\", r'\\', '${b + '{'}') // c\n/* /* */ */d";
        let out = String::from_utf16(&blank_dart_literals(&units(t))).unwrap();
        // The reference's answer (`blankDartLiterals` on the same text).
        assert_eq!(out, "a('    ', \"\"\" \n\"\"\", r' ', '  b + ' ' ')     \n           d");
    }
}
