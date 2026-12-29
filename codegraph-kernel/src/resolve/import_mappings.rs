//! `extractImportMappings` and `extractReExports` (src/resolution/import-resolver.ts): a file's
//! text read into the list of what it imports and the list of what it re-exports, as
//! `getImportMappings` and `getReExports` hand them out (docs/design/kernel-resolution.md,
//! "Import mappings and re-exports").
//!
//! Ported statement for statement, with the closure of the two entry points:
//! `extractImportMappings` (the dispatcher by language), `extractJSImports` with
//! `splitSpecifierList`, `cleanSpecifierList`, `withoutJsDocPrefixes`, `unquoteSpecifier`,
//! `parseSpecifier` and `SIMPLE_ESCAPES`; `pythonFromImports`, `extractPythonImports`;
//! `extractGoImports`, `goImportsEnd`, `goAssumedPackageName`; `extractJavaImports`;
//! `extractPHPImports`; `extractCppImports`; `stripJsComments`; `extractReExports`,
//! `extractPythonReExports`; and the patterns built at run time from `JS_IDENT`, `JS_STRING`,
//! `SPECIFIER_NAME`, `TYPE_MODIFIER` and `SPECIFIER_LIST`: `SPECIFIER_ALIAS`, `SPECIFIER_PLAIN`,
//! `ES_IMPORT_RE`, `WILDCARD_REEXPORT_RE`, `NAMED_REEXPORT_RE`. Python's text goes through the
//! kernel's own `strip::strip_comments_for_regex(…, "python")` (twice for the imports, as the
//! reference strips in the dispatcher and again in `extractPythonImports`), Go's through
//! `strip_comments_for_regex(…, "go")`.
//!
//! **Every pattern is written out by hand**, beside its JavaScript source, as a plain function
//! of the text: the leftmost start, and at that start the first path the backtracking engine
//! takes, with the same captures. Each says why that is the specification's reading. None goes
//! through the regex layer: the five patterns built at run time hold a lookbehind and
//! lookaheads (`ES_IMPORT_RE` a positive lookahead inside an optional group, which the layer
//! refuses), and the literals anchored per line (`^…$` under `m`) run over a whole file, where
//! the layer hands a text holding `\r` to its tier 2, whose backtracking is quadratic on a blank
//! run (`^\s*import` from every line start of the run). So nothing here depends on the V8
//! version (no profile is read), and every pass is linear in the text: the scans for the next
//! quote and the next brace keep where they found it ([`NextOf`]), and a line start whose blank
//! run ends where an earlier one's did is not tried again.
//!
//! **Unicode.** `\p{ID_Start}` and `\p{ID_Continue}` (the JavaScript patterns, under `u`) and
//! `\p{L}`, `\p{Nd}` (`goAssumedPackageName`) are read from the kernel's tables of the running
//! Node's Unicode version (`jsunicode::runtime()`), or of a version a test names; ASCII needs no
//! table. A property asked of a code point outside ASCII when no table is held makes the
//! answer "not exact" (`None`), as does a field the kernel cannot hold (a lone surrogate in a
//! name or a source: `ImportMapping` and `ReExport` hold Rust strings); the caller then defers
//! to the reference. Properties are asked lazily, in the order the engine's backtracking asks
//! them, so a text whose answer does not turn on a non-ASCII property is exact without tables.
//!
//! Quirks kept (each is the reference's; none is fixed here):
//! - Python's text is stripped twice (`extractImportMappings` and `extractPythonImports` both
//!   strip); its re-exports once.
//! - `import from 'x'` matches with nothing bound (a default named `from` is tried first and
//!   fails at its clause), and the match moves the scan past it.
//! - `* as nsfrom 'x'` binds `ns` (the identifier gives back the `from` it ends with), for
//!   imports and wildcard re-exports alike; the named list's `[^{}]+` ends at the first brace
//!   of any kind, so a brace in a string name or a comment ends the list.
//! - The source is everything to the next quote of EITHER kind (`from 'a"b'` reads `a`).
//! - `export * as "" from 'x'` is a wildcard (the empty name is falsy), and a string-named
//!   namespace keeps its escapes (`slice(1, -1)`, no decoding), where a string-named specifier
//!   is decoded (`unquoteSpecifier`): `\u{…}` above U+10FFFF and a `\u` or `\x` without its
//!   digits read as the letter, every other escape as `SIMPLE_ESCAPES` says or as itself.
//! - `stripJsComments` reads `'`, `"` and `` ` `` strings across lines (a JSX `Don't` opens one),
//!   blanks an unclosed block comment to the end with one space, and knows no regex literal.
//! - The `@import` list of a JSDoc tag loses a `*` at each line's start (after `\n`, `\r`,
//!   U+2028 or U+2029), unless a `/` follows it.
//! - `require`: a call on a relative module's result (`require('./x')(…)`, a `(` within the 40
//!   units after the match) binds nothing; a destructured item that is no `a: b` is bound as its
//!   trimmed text, whatever it holds.
//! - Python: `from  import x` (two blanks) reads an empty module and is skipped; a list of a
//!   line that ends in blanks before `;` or a line end gives back one blank; `import a.` binds
//!   the empty name; `^` holds after `\r` too.
//! - Go: the imports end at the first line opening `func`, `type`, `var` or `const` where
//!   `lastIndexOf('/*')` is not after `lastIndexOf('*/')` (`/*/` counts as closed); a quote of
//!   either kind ends a path; an identifier in a block's line may start inside a word
//!   (`9abc "x"` names `abc`); the assumed name is cut at the first code point outside
//!   `[\p{L}\p{Nd}_]` of the running Unicode version.
//! - Java/Kotlin: block comments go first (an unclosed one stays), then line comments to `\n`;
//!   `^\s*` crosses lines; `import static;` is a class named `static`; a line that ends in an
//!   unfinished `import static` reads `static` as the class when the next line is no name.
//! - PHP: `use` matches inside a word (`because Foo;`).
//! - C/C++: the name loses one of nine extensions only at its very end.

use super::context::{ImportMapping, Mappings, ReExport};
use super::import_lookup::ImportList;
use super::strip::strip_comments_for_regex;
use crate::jstext::{index_of, is_space, is_word, starts_with_ascii};
use crate::jsunicode::{self, Tables};
use std::rc::Rc;

/// The answer cannot be given exactly: the caller defers to the reference.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NotExact;
type R<T> = Result<T, NotExact>;

// ---------------------------------------------------------------------------
// The entry points

/// `extractImportMappings(filePath, content, language)` with the running Node's Unicode tables.
/// `None`: not exact (see the module comment). The list is the reference's, in its order.
pub fn extract_import_mappings(file_path: &str, content: &[u16], language: &str) -> Option<Mappings> {
    extract_import_mappings_with(file_path, content, language, jsunicode::runtime())
}

/// The same with the tables of a version a test names (`None`: no tables held).
pub fn extract_import_mappings_with(_file_path: &str, content: &[u16], language: &str, tables: Option<&'static Tables>) -> Option<Mappings> {
    import_mappings_list(content, language, &Props::of(tables)).ok().map(|list| Rc::new(ImportList::new(list)))
}

/// `extractReExports(content, language)` with the running Node's Unicode tables.
pub fn extract_re_exports(content: &[u16], language: &str) -> Option<Rc<Vec<ReExport>>> {
    extract_re_exports_with(content, language, jsunicode::runtime())
}

/// The same with the tables of a version a test names.
pub fn extract_re_exports_with(content: &[u16], language: &str, tables: Option<&'static Tables>) -> Option<Rc<Vec<ReExport>>> {
    re_exports_list(content, language, &Props::of(tables)).ok().map(Rc::new)
}

fn import_mappings_list(content: &[u16], language: &str, p: &Props) -> R<Vec<ImportMapping>> {
    match language {
        "typescript" | "javascript" | "tsx" | "jsx" | "arkts" => extract_js_imports(content, p),
        // Svelte/Vue (`<script>`) and Astro (the `---` frontmatter) import with plain ES6.
        "svelte" | "vue" | "mpx" | "astro" => extract_js_imports(content, p),
        "python" => extract_python_imports(&strip_comments_for_regex(content, "python")),
        "go" => extract_go_imports(content, p),
        "java" | "kotlin" => extract_java_imports(content),
        "php" => extract_php_imports(content),
        "c" | "cpp" => extract_cpp_imports(content),
        _ => Ok(Vec::new()),
    }
}

fn re_exports_list(content: &[u16], language: &str, p: &Props) -> R<Vec<ReExport>> {
    if language == "python" {
        return extract_python_re_exports(content);
    }
    if !matches!(language, "typescript" | "javascript" | "tsx" | "jsx" | "arkts") {
        return Ok(Vec::new());
    }
    extract_js_re_exports(content, p)
}

// ---------------------------------------------------------------------------
// Unicode properties and code points

/// The four properties the closure asks, from one version's tables (or none held).
pub struct Props {
    id_start: Option<&'static [(u32, u32)]>,
    id_continue: Option<&'static [(u32, u32)]>,
    letter: Option<&'static [(u32, u32)]>,
    digit: Option<&'static [(u32, u32)]>,
}

#[inline]
fn in_ranges(r: &[(u32, u32)], c: u32) -> bool {
    let k = r.partition_point(|&(_, hi)| hi < c);
    r.get(k).is_some_and(|&(lo, _)| lo <= c)
}

#[inline]
fn ascii_letter(c: u32) -> bool {
    matches!(c, 0x41..=0x5A | 0x61..=0x7A)
}

#[inline]
fn ascii_digit(c: u32) -> bool {
    matches!(c, 0x30..=0x39)
}

impl Props {
    pub fn of(tables: Option<&'static Tables>) -> Props {
        let p = |name: &str| tables.and_then(|t| t.property(name));
        Props { id_start: p("ID_Start"), id_continue: p("ID_Continue"), letter: p("L"), digit: p("Nd") }
    }

    /// A property of `c`: ASCII from its definition (held equal to every version's table by a
    /// test), anything else from the table, or not exact.
    #[inline]
    fn ask(table: Option<&[(u32, u32)]>, c: u32, ascii: impl Fn(u32) -> bool) -> R<bool> {
        if c < 0x80 {
            return Ok(ascii(c));
        }
        table.map(|r| in_ranges(r, c)).ok_or(NotExact)
    }
    #[inline]
    fn id_start(&self, c: u32) -> R<bool> {
        Self::ask(self.id_start, c, ascii_letter)
    }
    #[inline]
    fn id_continue(&self, c: u32) -> R<bool> {
        Self::ask(self.id_continue, c, |c| ascii_letter(c) || ascii_digit(c) || c == 0x5F)
    }
    #[inline]
    fn letter(&self, c: u32) -> R<bool> {
        Self::ask(self.letter, c, ascii_letter)
    }
    #[inline]
    fn digit(&self, c: u32) -> R<bool> {
        Self::ask(self.digit, c, ascii_digit)
    }

    /// `[$_\p{ID_Start}]`, JS_IDENT's first character.
    #[inline]
    fn ident_start(&self, c: u32) -> R<bool> {
        Ok(c == 0x24 || c == 0x5F || self.id_start(c)?)
    }
    /// `[$\u200c\u200d\p{ID_Continue}]`, JS_IDENT's other characters.
    #[inline]
    fn ident_part(&self, c: u32) -> R<bool> {
        Ok(c == 0x24 || c == 0x200C || c == 0x200D || self.id_continue(c)?)
    }
    /// `[$\p{ID_Continue}]`, the class after `export`, `type` and `from`.
    #[inline]
    fn word_on(&self, c: u32) -> R<bool> {
        Ok(c == 0x24 || self.id_continue(c)?)
    }
}

/// The code point at `i` as the `u` flag reads it (a pair as one; a lone surrogate alone), and
/// its length in units.
#[inline]
fn cp_at(t: &[u16], i: usize) -> Option<(u32, usize)> {
    let u = u32::from(*t.get(i)?);
    if (0xD800..0xDC00).contains(&u) {
        if let Some(&v) = t.get(i + 1) {
            let v = u32::from(v);
            if (0xDC00..0xE000).contains(&v) {
                return Some((0x10000 + ((u - 0xD800) << 10) + (v - 0xDC00), 2));
            }
        }
    }
    Some((u, 1))
}

/// The code point that ends at `i`, as a lookbehind under `u` reads it.
#[inline]
fn cp_before(t: &[u16], i: usize) -> Option<u32> {
    if i == 0 {
        return None;
    }
    let v = u32::from(t[i - 1]);
    if (0xDC00..0xE000).contains(&v) && i >= 2 {
        let u = u32::from(t[i - 2]);
        if (0xD800..0xDC00).contains(&u) {
            return Some(0x10000 + ((u - 0xD800) << 10) + (v - 0xDC00));
        }
    }
    Some(v)
}

/// The end of the run of `\s` from `i`.
#[inline]
fn ws_end(t: &[u16], mut i: usize) -> usize {
    while i < t.len() && is_space(t[i]) {
        i += 1;
    }
    i
}

/// The end of the run of `[ \t]` from `i`.
#[inline]
fn blank_end(t: &[u16], mut i: usize) -> usize {
    while i < t.len() && (t[i] == 0x20 || t[i] == 0x09) {
        i += 1;
    }
    i
}

/// The end of the run of `\w` (no `u`) from `i`.
#[inline]
fn word_end(t: &[u16], mut i: usize) -> usize {
    while i < t.len() && is_word(t[i]) {
        i += 1;
    }
    i
}

#[inline]
fn is(t: &[u16], i: usize, c: u8) -> bool {
    t.get(i) == Some(&u16::from(c))
}

#[inline]
fn is_quote(t: &[u16], i: usize) -> bool {
    matches!(t.get(i), Some(&0x22) | Some(&0x27))
}

/// A line terminator (`^`/`$` under `m`; what `.` does not match).
#[inline]
fn lt(u: u16) -> bool {
    crate::jstext::is_line_terminator(u)
}

/// `^` under `m` at `i`.
#[inline]
fn line_start(t: &[u16], i: usize) -> bool {
    i == 0 || lt(t[i - 1])
}

fn text(u: &[u16]) -> R<String> {
    String::from_utf16(u).map_err(|_| NotExact)
}

/// The first unit at or after `x` that `want` takes, remembering the last answer: a query from
/// a place between where it last looked and what it found has the same answer, so a scan
/// that asks from places in order reads the text once ("a cursor that looks for something
/// rare", docs/design/large-file-performance.md).
struct NextOf {
    want: fn(u16) -> bool,
    from: usize,
    found: Option<usize>,
    valid: bool,
}

impl NextOf {
    fn new(want: fn(u16) -> bool) -> NextOf {
        NextOf { want, from: 0, found: None, valid: false }
    }
    fn next(&mut self, t: &[u16], x: usize) -> Option<usize> {
        if self.valid && x >= self.from && self.found.is_none_or(|f| x <= f) {
            return self.found;
        }
        let r = t.get(x..).and_then(|rest| rest.iter().position(|&u| (self.want)(u))).map(|k| x + k);
        self.from = x;
        self.found = r;
        self.valid = true;
        r
    }
}

fn quote_unit(u: u16) -> bool {
    u == 0x22 || u == 0x27
}
fn brace_unit(u: u16) -> bool {
    u == 0x7B || u == 0x7D
}

// ---------------------------------------------------------------------------
// JavaScript: the patterns built at run time

/// JS_IDENT, `[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*`, from `i`: its greedy end, or
/// `None` when `i` starts none. The engine takes the longest run first; each caller says what
/// a shorter run would meet.
fn ident_end(p: &Props, t: &[u16], i: usize) -> R<Option<usize>> {
    match cp_at(t, i) {
        Some((c, l)) if p.ident_start(c)? => {
            let mut j = i + l;
            while let Some((c, l)) = cp_at(t, j) {
                if !p.ident_part(c)? {
                    break;
                }
                j += l;
            }
            Ok(Some(j))
        }
        _ => Ok(None),
    }
}

/// JS_STRING, `"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'` under `u`, from `i`: its end. The two
/// alternatives of the loop start with different units, and a shorter loop leaves the scan at
/// a unit of the loop (never at the closing quote, which only `\\.` can hold), so the first
/// unescaped quote of its kind closes it; `\n`, or a backslash before a line terminator or the
/// end, fails it. `.` takes one code point (a pair whole), which spans the same units.
fn js_string_end(t: &[u16], i: usize) -> Option<usize> {
    let q = *t.get(i)?;
    if q != 0x22 && q != 0x27 {
        return None;
    }
    let mut j = i + 1;
    loop {
        let c = *t.get(j)?;
        if c == q {
            return Some(j + 1);
        }
        if c == 0x5C {
            match cp_at(t, j + 1) {
                Some((c2, l)) if !matches!(c2, 0x0A | 0x0D | 0x2028 | 0x2029) => j += 1 + l,
                _ => return None,
            }
        } else if c == 0x0A {
            return None;
        } else {
            j += 1;
        }
    }
}

/// SPECIFIER_NAME, `(?:JS_IDENT|JS_STRING)`, from `i` (an identifier and a string start with
/// different units).
fn spec_name_end(p: &Props, t: &[u16], i: usize) -> R<Option<usize>> {
    if is_quote(t, i) {
        return Ok(js_string_end(t, i));
    }
    ident_end(p, t, i)
}

/// Where a name may start after TYPE_MODIFIER, `(?:type(?:of)?\s+)?`, in the order the greedy
/// group tries them: `typeof` and blanks, `type` and blanks, nothing. Giving a blank back would
/// leave the name at a blank, which starts none.
fn modifier_choices(t: &[u16]) -> [Option<usize>; 3] {
    let after = |k: usize| {
        let e = ws_end(t, k);
        (e > k).then_some(e)
    };
    [
        if starts_with_ascii(t, 0, b"typeof") { after(6) } else { None },
        if starts_with_ascii(t, 0, b"type") { after(4) } else { None },
        Some(0),
    ]
}

/// `parseSpecifier(raw)`: `SPECIFIER_ALIAS`
/// (`/^(?:type(?:of)?\s+)?(SPECIFIER_NAME)\s+as\s+(SPECIFIER_NAME)$/u`), else `SPECIFIER_PLAIN`
/// (`/^(?:type(?:of)?\s+)?(SPECIFIER_NAME)$/u`), on the trimmed item; (imported, local).
/// For each modifier choice: the first name is greedy and must meet `\s+` (a shorter one meets
/// a unit of the name), `as`, `\s+`, and the second name must reach the end (`$`, no `m`).
fn parse_specifier(p: &Props, raw: &[u16]) -> R<Option<(String, String)>> {
    let item = crate::jstext::trim(raw);
    let n = item.len();
    let choices = modifier_choices(item);
    for m in choices.iter().flatten().copied() {
        let Some(e1) = spec_name_end(p, item, m)? else { continue };
        let g = ws_end(item, e1);
        if g == e1 || !starts_with_ascii(item, g, b"as") {
            continue;
        }
        let k = ws_end(item, g + 2);
        if k == g + 2 {
            continue;
        }
        if spec_name_end(p, item, k)? == Some(n) {
            return Ok(Some((text(&unquote_specifier(&item[m..e1]))?, text(&unquote_specifier(&item[k..n]))?)));
        }
    }
    for m in choices.iter().flatten().copied() {
        if spec_name_end(p, item, m)? == Some(n) {
            let name = text(&unquote_specifier(&item[m..n]))?;
            return Ok(Some((name.clone(), name)));
        }
    }
    Ok(None)
}

/// `unquoteSpecifier(name)`: `/^["']/` then `name.slice(1, -1)` with each
/// `/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g` replaced. No `u`: the last
/// alternative takes one unit. At each backslash the alternatives are tried in order; the
/// first's hex run is greedy and must meet `}` (a shorter run meets a hex digit). A global
/// replace goes on after each match, so a backslash a match took is not read again.
fn unquote_specifier(name: &[u16]) -> Vec<u16> {
    if !(is(name, 0, b'"') || is(name, 0, b'\'')) {
        return name.to_vec();
    }
    let (s, e) = super::js::slice_range(name.len(), 1.0, Some(-1.0));
    let inner = &name[s..e];
    let hex = |u: u16| matches!(u, 0x30..=0x39 | 0x41..=0x46 | 0x61..=0x66);
    let hex_value = |d: &[u16]| -> u64 {
        // parseInt(hex, 16), saturated: only whether it passes 0x10FFFF matters above it.
        d.iter().fold(0u64, |v, &u| {
            let x = (u as u8 as char).to_digit(16).unwrap() as u64;
            v.saturating_mul(16).saturating_add(x).min(1 << 40)
        })
    };
    let mut out = Vec::with_capacity(inner.len());
    let mut i = 0;
    while i < inner.len() {
        if inner[i] != 0x5C || i + 1 >= inner.len() {
            out.push(inner[i]);
            i += 1;
            continue;
        }
        let j = i + 1;
        let push_cp = |out: &mut Vec<u16>, code: u64| {
            let c = code as u32;
            if c >= 0x10000 {
                let c = c - 0x10000;
                out.push(0xD800 + (c >> 10) as u16);
                out.push(0xDC00 + (c & 0x3FF) as u16);
            } else {
                out.push(c as u16);
            }
        };
        // u{hex+}
        if inner[j] == u16::from(b'u') && is(inner, j + 1, b'{') {
            let mut k = j + 2;
            while k < inner.len() && hex(inner[k]) {
                k += 1;
            }
            if k > j + 2 && is(inner, k, b'}') {
                let code = hex_value(&inner[j + 2..k]);
                if code <= 0x10FFFF {
                    push_cp(&mut out, code);
                } else {
                    out.extend_from_slice(&inner[j..=k]);
                }
                i = k + 1;
                continue;
            }
        }
        // u + four hex
        if inner[j] == u16::from(b'u') && inner.len() >= j + 5 && inner[j + 1..j + 5].iter().all(|&u| hex(u)) {
            push_cp(&mut out, hex_value(&inner[j + 1..j + 5]));
            i = j + 5;
            continue;
        }
        // x + two hex
        if inner[j] == u16::from(b'x') && inner.len() >= j + 3 && inner[j + 1..j + 3].iter().all(|&u| hex(u)) {
            push_cp(&mut out, hex_value(&inner[j + 1..j + 3]));
            i = j + 3;
            continue;
        }
        // [\s\S]: one unit. `u` or `x` alone: parseInt('', 16) is NaN, so the letter itself.
        let esc = inner[j];
        out.push(match esc {
            0x6E => 0x0A, // n
            0x74 => 0x09, // t
            0x72 => 0x0D, // r
            0x62 => 0x08, // b
            0x66 => 0x0C, // f
            0x76 => 0x0B, // v
            0x30 => 0x00, // 0
            other => other,
        });
        i = j + 1;
    }
    out
}

/// `splitSpecifierList(list)`: the commas outside a quoted name; a backslash in a quoted name
/// skips the next unit.
fn split_specifier_list(list: &[u16]) -> Vec<&[u16]> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut quote: Option<u16> = None;
    let mut i = 0;
    while i < list.len() {
        let ch = list[i];
        if let Some(q) = quote {
            if ch == 0x5C {
                i += 1;
            } else if ch == q {
                quote = None;
            }
        } else if ch == 0x22 || ch == 0x27 {
            quote = Some(ch);
        } else if ch == 0x2C {
            out.push(&list[start..i]);
            start = i + 1;
        }
        i += 1;
    }
    out.push(&list[start.min(list.len())..]);
    out
}

/// `cleanSpecifierList(list)`: stripped of comments only when it holds a `/`.
fn clean_specifier_list(list: &[u16]) -> std::borrow::Cow<'_, [u16]> {
    if list.contains(&0x2F) {
        std::borrow::Cow::Owned(strip_js_comments(list))
    } else {
        std::borrow::Cow::Borrowed(list)
    }
}

/// `withoutJsDocPrefixes(list)`: `list.replace(/^[ \t]*\*(?!\/)/gm, '')`. A match starts at a
/// line start (the text's start, or after `\n`, `\r`, U+2028, U+2029); `[ \t]*` given back
/// would leave a blank where `*` is wanted, so the run is whole; the `*` must not be followed by
/// `/`. After a match the scan goes on at its end, a `*`'s place, which is no line start.
fn without_jsdoc_prefixes(list: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(list.len());
    let mut i = 0;
    while i < list.len() {
        if line_start(list, i) {
            let j = blank_end(list, i);
            if is(list, j, b'*') && !is(list, j + 1, b'/') {
                i = j + 1;
                continue;
            }
        }
        out.push(list[i]);
        i += 1;
    }
    out
}

/// `stripJsComments(content)`, as it is written: three kinds of string, none ended by a line
/// end, an escape copied with the unit after it; `//` to the next `\n` (kept); `/* … */` as one
/// space, an unclosed one to the end.
pub fn strip_js_comments(content: &[u16]) -> Vec<u16> {
    let n = content.len();
    let mut out = Vec::with_capacity(n);
    let mut i = 0;
    let mut str: Option<u16> = None;
    while i < n {
        let ch = content[i];
        if let Some(q) = str {
            out.push(ch);
            if ch == 0x5C && i + 1 < n {
                out.push(content[i + 1]);
                i += 2;
                continue;
            }
            if ch == q {
                str = None;
            }
            i += 1;
            continue;
        }
        if ch == 0x22 || ch == 0x27 || ch == 0x60 {
            str = Some(ch);
            out.push(ch);
            i += 1;
            continue;
        }
        if ch == 0x2F && is(content, i + 1, b'/') {
            while i < n && content[i] != 0x0A {
                i += 1;
            }
            continue;
        }
        if ch == 0x2F && is(content, i + 1, b'*') {
            i += 2;
            while i < n && !(content[i] == 0x2A && is(content, i + 1, b'/')) {
                i += 1;
            }
            i += 2;
            out.push(0x20);
            continue;
        }
        out.push(ch);
        i += 1;
    }
    out
}

/// The scans one pass over a text shares: where the next quote and the next brace are.
struct Scan<'a> {
    t: &'a [u16],
    p: &'a Props,
    quotes: NextOf,
    braces: NextOf,
}

/// `from\s*['"]([^'"]+)['"]` at `x`: (source start, source end, match end). `\s*` given back
/// would leave a blank where a quote is wanted; `[^'"]+` runs to the first quote of either
/// kind, and a shorter run meets a unit that is no quote.
impl<'a> Scan<'a> {
    fn new(t: &'a [u16], p: &'a Props) -> Scan<'a> {
        Scan { t, p, quotes: NextOf::new(quote_unit), braces: NextOf::new(brace_unit) }
    }

    fn from_clause(&mut self, x: usize) -> Option<(usize, usize, usize)> {
        let t = self.t;
        if !starts_with_ascii(t, x, b"from") {
            return None;
        }
        let y = ws_end(t, x + 4);
        if !is_quote(t, y) {
            return None;
        }
        let z = self.quotes.next(t, y + 1)?;
        (z > y + 1).then_some((y + 1, z, z + 1))
    }

    /// `\{([^{}]+)\}` at `x` (a `{`): the list's span. `[^{}]+` stops at the first brace of
    /// either kind; it must be a `}`, after one unit or more.
    fn brace_list(&mut self, x: usize) -> Option<(usize, usize)> {
        let k = self.braces.next(self.t, x + 1)?;
        (self.t[k] == 0x7D && k > x + 1).then_some((x + 1, k))
    }

    /// `(?<![$.\p{ID_Continue}])` before `i`, read as a lookbehind under `u` reads (a pair whole).
    fn not_after_word(&self, i: usize) -> R<bool> {
        Ok(match cp_before(self.t, i) {
            None => true,
            Some(c) => !(c == 0x24 || c == 0x2E || self.p.id_continue(c)?),
        })
    }
}

/// One match of ES_IMPORT_RE: the captures (spans of the content) and the match's end.
struct EsImport {
    default: Option<(usize, usize)>,
    named: Option<(usize, usize)>,
    namespace: Option<(usize, usize)>,
    source: (usize, usize),
    end: usize,
}

/// ES_IMPORT_RE (`gu`), from import-resolver.ts:
///
/// ```text
/// (?<![$.\p{ID_Continue}])import(?:\s+|(?=[{*]))
/// (?:(?:type(?:of)?|defer)(?:\s*(?=[{*])|\s+(?!from(?![$\p{ID_Continue}]))(?=[$_\p{ID_Start}])))?
/// (?:(JS_IDENT)(?![$\u200c\u200d\p{ID_Continue}{])\s*(?:,\s*)?)?
/// (?:\{([^{}]+)\}\s*)?
/// (?:(\*)\s*as\s+(JS_IDENT)\s*)?
/// from\s*['"]([^'"]+)['"]
/// ```
///
/// Why this is the engine's answer: after `import` the blank run is taken whole (every later
/// element starts with a unit that is no blank, so giving one back fails), or `{`/`*` follows
/// directly. The modifier group is tried as `typeof`, `type`, `defer`, then skipped, each with
/// the first tail that holds (`\s*` then `{`/`*`, else at least one blank then a start of a
/// name that is not the word `from`); the rest of the pattern is tried after each in that
/// order, and the first that matches is the match. The default binding is greedy and its
/// lookahead refuses any shorter identifier (a shorter one is followed by an identifier unit),
/// so it is the whole identifier unless a `{` follows; its blanks and comma are whole for the
/// same reason as above; if the rest fails after it, the binding is skipped and the rest tried
/// at the identifier itself (`import from 'x'`). A `{` must open a list and a `*` a namespace
/// clause (skipping either leaves a unit `from` cannot start with). The namespace's identifier
/// is the one place a shorter run helps: `from` may end it (`* as nsfrom 'x'`), and only a run
/// that ends just before a `from` at the identifier's end can be followed by the clause.
fn es_import_at(s: &mut Scan<'_>, p0: usize) -> R<Option<EsImport>> {
    let t = s.t;
    let a = p0 + 6;
    let b = match t.get(a) {
        Some(&u) if is_space(u) => ws_end(t, a),
        Some(&u) if u == 0x7B || u == 0x2A => a,
        _ => return Ok(None),
    };
    for (word, len) in [(&b"typeof"[..], 6), (&b"type"[..], 4), (&b"defer"[..], 5)] {
        if starts_with_ascii(t, b, word) {
            if let Some(q) = modifier_tail(s, b + len)? {
                if let Some(m) = import_rest(s, q)? {
                    return Ok(Some(m));
                }
            }
        }
    }
    import_rest(s, b)
}

/// The modifier's tail at `x`: `\s*(?=[{*])`, else `\s+(?!from(?![$\p{ID_Continue}]))(?=[$_\p{ID_Start}])`.
fn modifier_tail(s: &Scan<'_>, x: usize) -> R<Option<usize>> {
    let t = s.t;
    let y = ws_end(t, x);
    if is(t, y, b'{') || is(t, y, b'*') {
        return Ok(Some(y));
    }
    if y == x {
        return Ok(None);
    }
    if starts_with_ascii(t, y, b"from") {
        let on = match cp_at(t, y + 4) {
            None => false,
            Some((c, _)) => s.p.word_on(c)?,
        };
        if !on {
            return Ok(None);
        }
    }
    match cp_at(t, y) {
        Some((c, _)) if s.p.ident_start(c)? => Ok(Some(y)),
        _ => Ok(None),
    }
}

/// The default binding, then the rest, from `q`.
fn import_rest(s: &mut Scan<'_>, q: usize) -> R<Option<EsImport>> {
    let t = s.t;
    if let Some(e) = ident_end(s.p, t, q)? {
        // The lookahead `(?![$\u200c\u200d\p{ID_Continue}{])`: the run is maximal, so only `{`.
        if !is(t, e, b'{') {
            let mut q2 = ws_end(t, e);
            if is(t, q2, b',') {
                q2 = ws_end(t, q2 + 1);
            }
            if let Some(mut m) = import_lists(s, q2)? {
                m.default = Some((q, e));
                return Ok(Some(m));
            }
        }
    }
    import_lists(s, q)
}

/// The `{ … }` list, the namespace clause and `from …`, from `q`.
fn import_lists(s: &mut Scan<'_>, q: usize) -> R<Option<EsImport>> {
    let t = s.t;
    let (named, q3) = if is(t, q, b'{') {
        match s.brace_list(q) {
            Some((ls, le)) => (Some((ls, le)), ws_end(t, le + 1)),
            None => return Ok(None),
        }
    } else {
        (None, q)
    };
    if is(t, q3, b'*') {
        let g = ws_end(t, q3 + 1);
        if !starts_with_ascii(t, g, b"as") {
            return Ok(None);
        }
        let i0 = ws_end(t, g + 2);
        if i0 == g + 2 {
            return Ok(None);
        }
        let Some(e) = ident_end(s.p, t, i0)? else { return Ok(None) };
        if let Some((ss, se, end)) = s.from_clause(ws_end(t, e)) {
            return Ok(Some(EsImport { default: None, named, namespace: Some((i0, e)), source: (ss, se), end }));
        }
        if e >= i0 + 5 && starts_with_ascii(t, e - 4, b"from") {
            if let Some((ss, se, end)) = s.from_clause(e - 4) {
                return Ok(Some(EsImport { default: None, named, namespace: Some((i0, e - 4)), source: (ss, se), end }));
            }
        }
        return Ok(None);
    }
    Ok(s.from_clause(q3).map(|(ss, se, end)| EsImport { default: None, named, namespace: None, source: (ss, se), end }))
}

fn mapping(local_name: String, exported_name: String, source: String, is_default: bool, is_namespace: bool) -> ImportMapping {
    ImportMapping { local_name, exported_name, source, is_default, is_namespace, resolved_path: None }
}

/// `extractJSImports(content)`.
fn extract_js_imports(t: &[u16], p: &Props) -> R<Vec<ImportMapping>> {
    let mut mappings = Vec::new();
    let mut s = Scan::new(t, p);
    let mut from = 0;
    while let Some(p0) = index_of(t, b"import", from) {
        if s.not_after_word(p0)? {
            if let Some(m) = es_import_at(&mut s, p0)? {
                // The source is made a string only for a mapping pushed: `import from 'x'` binds
                // nothing, and its source may hold what a string cannot.
                let source = || text(&t[m.source.0..m.source.1]);
                if let Some((ds, de)) = m.default {
                    mappings.push(mapping(text(&t[ds..de])?, "default".into(), source()?, true, false));
                }
                if let Some((ls, le)) = m.named {
                    let named = &t[ls..le];
                    let list: std::borrow::Cow<'_, [u16]> = if p0 > 0 && t[p0 - 1] == 0x40 { std::borrow::Cow::Owned(without_jsdoc_prefixes(named)) } else { std::borrow::Cow::Borrowed(named) };
                    let cleaned = clean_specifier_list(&list);
                    for name in split_specifier_list(&cleaned) {
                        if let Some((imported, local)) = parse_specifier(p, name)? {
                            let is_default = imported == "default";
                            mappings.push(mapping(local, imported, source()?, is_default, false));
                        }
                    }
                }
                if let Some((ns, ne)) = m.namespace {
                    mappings.push(mapping(text(&t[ns..ne])?, "*".into(), source()?, false, true));
                }
                from = m.end;
                continue;
            }
        }
        from = p0 + 1;
    }
    require_imports(t, &mut mappings)?;
    Ok(mappings)
}

/// `[A-Za-z_$]`
#[inline]
fn dollar_start(u: u16) -> bool {
    crate::jstext::is_ascii_letter(u) || u == 0x5F || u == 0x24
}

/// The end of `[\w$]*` from `i`.
#[inline]
fn dollar_word_end(t: &[u16], mut i: usize) -> usize {
    while i < t.len() && (is_word(t[i]) || t[i] == 0x24) {
        i += 1;
    }
    i
}

/// The require loop of `extractJSImports`:
///
/// ```text
/// /(?:\b(?:const|let|var)\s+|,\s*)(?:([A-Za-z_$][\w$]*)|{([^}]+)})\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)(?:\s*\.\s*([A-Za-z_$][\w$]*))?/g
/// ```
///
/// No `u`: units, `\w` and `\b` ASCII. A match starts at a keyword after no word unit
/// (`\b`) or at a comma; the blanks after either are whole (a name or `{` is wanted next). The
/// binding is the whole `[\w$]` run (a shorter one meets a unit where `\s*=` is wanted) or
/// `{` to the first `}` (`[^}]+`, a `{` included); the rest has no choice but the optional
/// member, which is taken when it is there, its name whole.
fn require_imports(t: &[u16], mappings: &mut Vec<ImportMapping>) -> R<()> {
    let n = t.len();
    let mut quotes = NextOf::new(quote_unit);
    let mut closes = NextOf::new(|u| u == 0x7D);
    // The binding at `q` and the rest: (binding span, destructured?, source, member, end).
    let mut attempt = |q: usize| -> Option<((usize, usize), bool, (usize, usize), Option<(usize, usize)>, usize)> {
        let (bind, destructured, e) = if t.get(q).copied().is_some_and(dollar_start) {
            let e = dollar_word_end(t, q + 1);
            ((q, e), false, e)
        } else if is(t, q, b'{') {
            let k = closes.next(t, q + 1)?;
            if k == q + 1 {
                return None;
            }
            ((q + 1, k), true, k + 1)
        } else {
            return None;
        };
        let f = ws_end(t, e);
        if !is(t, f, b'=') {
            return None;
        }
        let g = ws_end(t, f + 1);
        if !starts_with_ascii(t, g, b"require(") {
            return None;
        }
        let h = ws_end(t, g + 8);
        if !is_quote(t, h) {
            return None;
        }
        let z = quotes.next(t, h + 1)?;
        if z == h + 1 {
            return None;
        }
        let w = ws_end(t, z + 1);
        if !is(t, w, b')') {
            return None;
        }
        let mut end = w + 1;
        let mut member = None;
        let m1 = ws_end(t, end);
        if is(t, m1, b'.') {
            let m2 = ws_end(t, m1 + 1);
            if t.get(m2).copied().is_some_and(dollar_start) {
                let me = dollar_word_end(t, m2 + 1);
                member = Some((m2, me));
                end = me;
            }
        }
        Some((bind, destructured, (h + 1, z), member, end))
    };
    let mut i = 0;
    while i < n {
        let c = t[i];
        let mut found = None;
        if c == 0x2C {
            found = attempt(ws_end(t, i + 1));
        } else if (c == 0x63 || c == 0x6C || c == 0x76) && (i == 0 || !is_word(t[i - 1])) {
            let kw = if starts_with_ascii(t, i, b"const") { 5 } else if starts_with_ascii(t, i, b"let") || starts_with_ascii(t, i, b"var") { 3 } else { 0 };
            if kw > 0 {
                let q = ws_end(t, i + kw);
                if q > i + kw {
                    found = attempt(q);
                }
            }
        }
        let Some(((bs, be), destructured, (ss, se), member, end)) = found else {
            i += 1;
            continue;
        };
        i = end;
        // `require('./x')(…)`: a call on a relative module's result binds nothing.
        if t[ss] == 0x2E {
            let w = &t[end..(end + 40).min(n)];
            let k = ws_end(w, 0);
            if is(w, k, b'(') {
                continue;
            }
        }
        let source = || text(&t[ss..se]);
        if !destructured {
            let (exported, is_default) = match member {
                Some((ms, me)) => (text(&t[ms..me])?, false),
                None => ("default".to_string(), true),
            };
            mappings.push(mapping(text(&t[bs..be])?, exported, source()?, is_default, false));
        } else {
            for piece in crate::jsstring::split(&t[bs..be], &[0x2C], u32::MAX) {
                let name = crate::jstext::trim(&t[bs + piece.0..bs + piece.1]);
                if let Some((a, b)) = destructured_alias(name) {
                    mappings.push(mapping(text(b)?, text(a)?, source()?, false, false));
                } else if !name.is_empty() {
                    let name = text(name)?;
                    mappings.push(mapping(name.clone(), name, source()?, false, false));
                }
            }
        }
    }
    Ok(())
}

/// `name.match(/([A-Za-z_$][\w$]*)\s*:\s*([A-Za-z_$][\w$]*)/)`: the leftmost start whose whole
/// `[\w$]` run meets `\s*:\s*` and a name (a shorter run meets a `[\w$]` unit, not `:` or a
/// blank). Every start inside one run reaches the same end, so a run that fails is passed.
fn destructured_alias(t: &[u16]) -> Option<(&[u16], &[u16])> {
    let mut i = 0;
    while i < t.len() {
        if !dollar_start(t[i]) {
            i += 1;
            continue;
        }
        let e = dollar_word_end(t, i + 1);
        let c = ws_end(t, e);
        if is(t, c, b':') {
            let d = ws_end(t, c + 1);
            if t.get(d).copied().is_some_and(dollar_start) {
                return Some((&t[i..e], &t[d..dollar_word_end(t, d + 1)]));
            }
        }
        i = e;
    }
    None
}

/// `extractReExports` for the JavaScript family: the wildcard pass, then the named pass, both
/// over `stripJsComments(content)`.
fn extract_js_re_exports(content: &[u16], p: &Props) -> R<Vec<ReExport>> {
    let t = strip_js_comments(content);
    let t = &t[..];
    let mut out = Vec::new();
    let mut s = Scan::new(t, p);
    let mut from = 0;
    while let Some(p0) = index_of(t, b"export", from) {
        if s.not_after_word(p0)? {
            if let Some(m) = wildcard_at(&mut s, p0)? {
                let source = text(&t[m.source.0..m.source.1])?;
                // `m[1] ?? (m[2] ? m[2].slice(1, -1) : undefined)`: the empty string name is falsy.
                let ns = match (m.ident, m.string) {
                    (Some((a, b)), _) => Some(text(&t[a..b])?),
                    (None, Some((a, b))) if b - a > 2 => Some(text(&t[a + 1..b - 1])?),
                    _ => None,
                };
                out.push(match ns {
                    Some(exported_name) => ReExport::Namespace { exported_name, source },
                    None => ReExport::Wildcard { source },
                });
                from = m.end;
                continue;
            }
        }
        from = p0 + 1;
    }
    let mut s = Scan::new(t, p);
    let mut from = 0;
    while let Some(p0) = index_of(t, b"export", from) {
        if s.not_after_word(p0)? {
            if let Some(((ls, le), (ss, se), end)) = named_at(&mut s, p0)? {
                let inner = &t[ls..le];
                for raw in split_specifier_list(&clean_specifier_list(inner)) {
                    let Some((imported, local)) = parse_specifier(p, raw)? else { continue };
                    out.push(ReExport::Named { exported_name: local, original_name: imported, source: text(&t[ss..se])? });
                }
                from = end;
                continue;
            }
        }
        from = p0 + 1;
    }
    Ok(out)
}

/// The head both re-export patterns share, after the lookbehind:
/// `export(?![$\p{ID_Continue}])\s*(?:type(?![$\p{ID_Continue}])\s*)?`. Answers where the next
/// element is wanted with the `type` group taken (when it can be) and without it. The blank
/// runs are whole (the next element is `*` or `{`).
fn export_head(s: &Scan<'_>, p0: usize) -> R<Option<(Option<usize>, usize)>> {
    let t = s.t;
    let a = p0 + 6;
    if let Some((c, _)) = cp_at(t, a) {
        if s.p.word_on(c)? {
            return Ok(None);
        }
    }
    let b = ws_end(t, a);
    let mut typed = None;
    if starts_with_ascii(t, b, b"type") {
        let on = match cp_at(t, b + 4) {
            None => false,
            Some((c, _)) => s.p.word_on(c)?,
        };
        if !on {
            typed = Some(ws_end(t, b + 4));
        }
    }
    Ok(Some((typed, b)))
}

struct Wildcard {
    ident: Option<(usize, usize)>,
    string: Option<(usize, usize)>,
    source: (usize, usize),
    end: usize,
}

/// WILDCARD_REEXPORT_RE (`gu`):
///
/// ```text
/// (?<![$.\p{ID_Continue}])export(?![$\p{ID_Continue}])\s*(?:type(?![$\p{ID_Continue}])\s*)?\*
/// (?:\s*as(?:\s+(JS_IDENT)|\s*(JS_STRING)))?\s*from\s*['"]([^'"]+)['"]
/// ```
///
/// After the `*`, the `as` group is tried first: its identifier whole and then a shorter one
/// that ends just before a `from` at its end (the only shorter run the clause can follow), then
/// its string; then the group is skipped. Blank runs are whole (each is followed by a unit no
/// blank is).
fn wildcard_at(s: &mut Scan<'_>, p0: usize) -> R<Option<Wildcard>> {
    let t = s.t;
    let Some((typed, b)) = export_head(s, p0)? else { return Ok(None) };
    let x = match typed {
        Some(c) if is(t, c, b'*') => c + 1,
        _ if is(t, b, b'*') => b + 1,
        _ => return Ok(None),
    };
    let g = ws_end(t, x);
    if starts_with_ascii(t, g, b"as") {
        let h = g + 2;
        if t.get(h).copied().is_some_and(is_space) {
            let i0 = ws_end(t, h);
            if let Some(e) = ident_end(s.p, t, i0)? {
                if let Some((ss, se, end)) = s.from_clause(ws_end(t, e)) {
                    return Ok(Some(Wildcard { ident: Some((i0, e)), string: None, source: (ss, se), end }));
                }
                if e >= i0 + 5 && starts_with_ascii(t, e - 4, b"from") {
                    if let Some((ss, se, end)) = s.from_clause(e - 4) {
                        return Ok(Some(Wildcard { ident: Some((i0, e - 4)), string: None, source: (ss, se), end }));
                    }
                }
            }
        }
        let k = ws_end(t, h);
        if let Some(se) = js_string_end(t, k) {
            if let Some((ss, sse, end)) = s.from_clause(ws_end(t, se)) {
                return Ok(Some(Wildcard { ident: None, string: Some((k, se)), source: (ss, sse), end }));
            }
        }
    }
    Ok(s.from_clause(g).map(|(ss, se, end)| Wildcard { ident: None, string: None, source: (ss, se), end }))
}

/// NAMED_REEXPORT_RE (`gu`):
///
/// ```text
/// (?<![$.\p{ID_Continue}])export(?![$\p{ID_Continue}])\s*(?:type(?![$\p{ID_Continue}])\s*)?
/// \{([^{}]+)\}\s*from\s*['"]([^'"]+)['"]
/// ```
///
/// No choice is left once the head is read: the list runs to the first brace, which must be `}`.
#[allow(clippy::type_complexity)]
fn named_at(s: &mut Scan<'_>, p0: usize) -> R<Option<((usize, usize), (usize, usize), usize)>> {
    let t = s.t;
    let Some((typed, b)) = export_head(s, p0)? else { return Ok(None) };
    let x = match typed {
        Some(c) if is(t, c, b'{') => c,
        _ if is(t, b, b'{') => b,
        _ => return Ok(None),
    };
    let Some(list) = s.brace_list(x) else { return Ok(None) };
    let w = ws_end(t, list.1 + 1);
    Ok(s.from_clause(w).map(|(ss, se, end)| (list, (ss, se), end)))
}

// ---------------------------------------------------------------------------
// Python

struct PythonFromImport {
    source: String,
    names: Vec<(String, String)>,
    star: bool,
}

/// `(?:[^\n\\;]|\\\r?\n)+` from `j`: the end of its greedy run (`j` when it takes nothing). A
/// backslash is taken only with `\n` or `\r\n` after it.
fn logical_line_end(t: &[u16], mut j: usize) -> usize {
    while j < t.len() {
        match t[j] {
            0x0A | 0x3B => break,
            0x5C => {
                if is(t, j + 1, b'\n') {
                    j += 2;
                } else if is(t, j + 1, b'\r') && is(t, j + 2, b'\n') {
                    j += 3;
                } else {
                    break;
                }
            }
            _ => j += 1,
        }
    }
    j
}

/// `[ \t]*(alternatives)` where the alternatives cannot start with a blank unless the run is
/// given back: `j0` the run's start, `j` its end, `run(at)` the alternatives' end from `at`.
/// The greedy run is tried first; when nothing matches after it, one blank is given back and the
/// line run takes that blank alone (the unit after it stopped it before).
fn after_blanks(j0: usize, j: usize, mut at: impl FnMut(usize) -> Option<usize>) -> Option<(usize, usize)> {
    if let Some(e) = at(j) {
        return Some((j, e));
    }
    (j > j0).then_some((j - 1, j))
}

/// `/^[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]*(\([^)]*\)|(?:[^\n\\;]|\\\r?\n)+)/gm` at the
/// line start `l`: (module span, list span, end). No `u`. The module is the whole `[\w.]` run
/// after the blanks (`\.*[\w.]*` spans the same units however it splits; a shorter run meets a
/// `[\w.]` unit where a blank is wanted), unless that fails: then `from[ \t]+` gives back one
/// blank, the module is empty, and `import` must stand right after the blanks. After `import`
/// the blank run is greedy; the parenthesised list (to the first `)`) is tried before the
/// logical line; when neither takes a unit, one blank is given back to the line run.
fn python_from_at(t: &[u16], l: usize, closes: &mut NextOf) -> Option<((usize, usize), (usize, usize), usize)> {
    let a = blank_end(t, l);
    if !starts_with_ascii(t, a, b"from") {
        return None;
    }
    let b = a + 4;
    let c = blank_end(t, b);
    if c == b {
        return None;
    }
    let mut list_after = |i: usize| -> Option<(usize, usize)> {
        let j = blank_end(t, i);
        after_blanks(i, j, |at| {
            if is(t, at, b'(') {
                if let Some(k) = closes.next(t, at + 1) {
                    return Some(k + 1);
                }
            }
            let e = logical_line_end(t, at);
            (e > at).then_some(e)
        })
    };
    // The module as the whole run.
    let d = {
        let mut d = c;
        while d < t.len() && (is_word(t[d]) || t[d] == 0x2E) {
            d += 1;
        }
        d
    };
    let e = blank_end(t, d);
    if e > d && starts_with_ascii(t, e, b"import") {
        if let Some(list) = list_after(e + 6) {
            return Some(((c, d), list, list.1));
        }
    }
    // The module empty: one blank given back to it.
    if c - b >= 2 && starts_with_ascii(t, c, b"import") {
        if let Some(list) = list_after(c + 6) {
            return Some(((c, c), list, list.1));
        }
    }
    None
}

/// The line starts at or after `from`, in order.
fn next_line_start(t: &[u16], from: usize) -> Option<usize> {
    if from == 0 {
        return Some(0);
    }
    if from > t.len() {
        return None;
    }
    if lt(t[from - 1]) {
        return Some(from);
    }
    t[from..].iter().position(|&u| lt(u)).map(|k| from + k + 1)
}

/// `/^(\w+)(?:\s+as\s+(\w+))?$/` on a trimmed item: (name, alias). The name is the whole `\w`
/// run; the group is taken when it reaches the end.
fn python_name(item: &[u16]) -> Option<(&[u16], Option<&[u16]>)> {
    let n = item.len();
    let e = word_end(item, 0);
    if e == 0 {
        return None;
    }
    if e == n {
        return Some((&item[..e], None));
    }
    let g = ws_end(item, e);
    if g > e && starts_with_ascii(item, g, b"as") {
        let h = ws_end(item, g + 2);
        if h > g + 2 {
            let k = word_end(item, h);
            if k > h && k == n {
                return Some((&item[..e], Some(&item[h..k])));
            }
        }
    }
    None
}

/// `.replace(/\\\r?\n/g, ' ')`.
fn joined_lines(t: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(t.len());
    let mut i = 0;
    while i < t.len() {
        if t[i] == 0x5C {
            if is(t, i + 1, b'\n') {
                out.push(0x20);
                i += 2;
                continue;
            }
            if is(t, i + 1, b'\r') && is(t, i + 2, b'\n') {
                out.push(0x20);
                i += 3;
                continue;
            }
        }
        out.push(t[i]);
        i += 1;
    }
    out
}

/// `pythonFromImports(code)`.
fn python_from_imports(code: &[u16]) -> R<Vec<PythonFromImport>> {
    let mut out = Vec::new();
    let mut closes = NextOf::new(|u| u == 0x29);
    let mut from = 0;
    while let Some(l) = next_line_start(code, from) {
        let Some(((ms, me), (ls, le), end)) = python_from_at(code, l, &mut closes) else {
            if l >= code.len() {
                break;
            }
            from = l + 1;
            continue;
        };
        from = end;
        if ms == me {
            continue;
        }
        let source = text(&code[ms..me])?;
        // `m[2].replace(/^\(|\)$/g, '')`: a `(` at the start, a `)` at the end.
        let mut list = &code[ls..le];
        if list.first() == Some(&0x28) {
            list = &list[1..];
        }
        if list.last() == Some(&0x29) {
            list = &list[..list.len() - 1];
        }
        let list = joined_lines(list);
        let mut names = Vec::new();
        let mut star = false;
        for piece in crate::jsstring::split(&list, &[0x2C], u32::MAX) {
            let item = crate::jstext::trim(&list[piece.0..piece.1]);
            if item == [0x2A] {
                star = true;
                continue;
            }
            if let Some((name, alias)) = python_name(item) {
                let name = text(name)?;
                let alias = match alias {
                    Some(a) => text(a)?,
                    None => name.clone(),
                };
                names.push((name, alias));
            }
        }
        out.push(PythonFromImport { source, names, star });
    }
    Ok(out)
}

/// `/^import[ \t]+((?:[^\n\\;]|\\\r?\n)+)/gm` at the line start `l`: the list's span. When the
/// line run takes nothing after the blanks, one blank is given back to it (two blanks or more).
fn python_import_at(t: &[u16], l: usize) -> Option<(usize, usize)> {
    if !starts_with_ascii(t, l, b"import") {
        return None;
    }
    let b = l + 6;
    let j = blank_end(t, b);
    if j == b {
        return None;
    }
    after_blanks(b + 1, j, |at| {
        let e = logical_line_end(t, at);
        (e > at).then_some(e)
    })
}

/// `extractPythonImports(content)`: the text stripped (again), the `from` imports, then the
/// module-level `import`s.
fn extract_python_imports(content: &[u16]) -> R<Vec<ImportMapping>> {
    let code = strip_comments_for_regex(content, "python");
    let mut mappings = Vec::new();
    for f in python_from_imports(&code)? {
        for (name, alias) in f.names {
            mappings.push(mapping(alias, name, f.source.clone(), false, false));
        }
    }
    let mut from = 0;
    while let Some(l) = next_line_start(&code, from) {
        let Some((ls, le)) = python_import_at(&code, l) else {
            if l >= code.len() {
                break;
            }
            from = l + 1;
            continue;
        };
        from = le;
        let list = joined_lines(&code[ls..le]);
        for piece in crate::jsstring::split(&list, &[0x2C], u32::MAX) {
            let item = crate::jstext::trim(&list[piece.0..piece.1]);
            // `/^([\w.]+)(?:\s+as\s+(\w+))?$/`
            let mut e = 0;
            while e < item.len() && (is_word(item[e]) || item[e] == 0x2E) {
                e += 1;
            }
            if e == 0 {
                continue;
            }
            let alias: Option<&[u16]> = if e == item.len() {
                None
            } else {
                let g = ws_end(item, e);
                let mut alias = None;
                if g > e && starts_with_ascii(item, g, b"as") {
                    let h = ws_end(item, g + 2);
                    let k = word_end(item, h);
                    if h > g + 2 && k > h && k == item.len() {
                        alias = Some(&item[h..k]);
                    }
                }
                match alias {
                    Some(a) => Some(a),
                    None => continue,
                }
            };
            let module = &item[..e];
            // `im[2] || im[1].split('.').pop()`
            let local = match alias {
                Some(a) => a,
                None => &module[module.iter().rposition(|&u| u == 0x2E).map_or(0, |k| k + 1)..],
            };
            mappings.push(mapping(text(local)?, "*".into(), text(module)?, false, true));
        }
    }
    Ok(mappings)
}

/// `extractPythonReExports(content)`.
fn extract_python_re_exports(content: &[u16]) -> R<Vec<ReExport>> {
    let mut out = Vec::new();
    for f in python_from_imports(&strip_comments_for_regex(content, "python"))? {
        if f.star {
            out.push(ReExport::Wildcard { source: f.source.clone() });
        }
        for (name, alias) in f.names {
            out.push(ReExport::Named { exported_name: alias, original_name: name, source: f.source.clone() });
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Go

/// `goImportsEnd(content)`: `/^(?:func|type|var|const)\b/gm` (a line start, the word, no word
/// unit after it), the first whose `lastIndexOf('/*', i) <= lastIndexOf('*/', i)`. The two
/// `lastIndexOf`s are kept as the scan moves forward (the matches come in order).
fn go_imports_end(t: &[u16]) -> usize {
    let n = t.len();
    let (mut last_open, mut last_close): (isize, isize) = (-1, -1);
    let mut k = 0; // the next offset not yet read as a two-unit opener or closer
    let mut from = 0;
    while let Some(l) = next_line_start(t, from) {
        if l >= n {
            break;
        }
        let w = if starts_with_ascii(t, l, b"func") || starts_with_ascii(t, l, b"type") || starts_with_ascii(t, l, b"const") {
            if t[l] == u16::from(b'c') { 5 } else { 4 }
        } else if starts_with_ascii(t, l, b"var") {
            3
        } else {
            0
        };
        if w > 0 && !(l + w < n && is_word(t[l + w])) {
            // lastIndexOf(s, l): the last k <= l where s stands.
            while k <= l && k + 2 <= n {
                if t[k] == 0x2F && t[k + 1] == 0x2A {
                    last_open = k as isize;
                }
                if t[k] == 0x2A && t[k + 1] == 0x2F {
                    last_close = k as isize;
                }
                k += 1;
            }
            if last_open <= last_close {
                return l;
            }
        }
        from = l + 1;
    }
    n
}

/// `goAssumedPackageName(importPath)`.
fn go_assumed_package_name(p: &Props, path: &[u16]) -> R<Vec<u16>> {
    let elements: Vec<&[u16]> = path.split(|&u| u == 0x2F).collect();
    let mut base = elements[elements.len() - 1];
    // `/^v\d+$/`
    if elements.len() > 1 && base.len() >= 2 && base[0] == u16::from(b'v') && base[1..].iter().all(|&u| (0x30..=0x39).contains(&u)) {
        base = elements[elements.len() - 2];
    }
    if starts_with_ascii(base, 0, b"go-") {
        base = &base[3..];
    }
    // `/^[\p{L}\p{Nd}_]*/u.exec(base)[0]`
    let mut j = 0;
    while let Some((c, l)) = cp_at(base, j) {
        if !(c == 0x5F || p.letter(c)? || p.digit(c)?) {
            break;
        }
        j += l;
    }
    Ok(base[..j].to_vec())
}

/// `extractGoImports(content)`.
fn extract_go_imports(content: &[u16], p: &Props) -> R<Vec<ImportMapping>> {
    let code = strip_comments_for_regex(&content[..go_imports_end(content)], "go");
    let t = &code[..];
    let n = t.len();
    // (name, source) as spans; a name of `.` is (usize::MAX, usize::MAX).
    let mut specs: Vec<(Option<&[u16]>, &[u16])> = Vec::new();
    let mut quotes = NextOf::new(quote_unit);
    // `/\bimport\s+(?:([A-Za-z_]\w*)[ \t]*)?["']([^"']+)["']/g`: `\b` before (no word unit), the
    // blanks whole; the name whole with its blanks when a path follows them, else no name and
    // a path at once (a name's first unit is no quote, so the second fails where the first did).
    let mut from = 0;
    while let Some(i) = index_of(t, b"import", from) {
        from = i + 1;
        if i > 0 && is_word(t[i - 1]) {
            continue;
        }
        let j = ws_end(t, i + 6);
        if j == i + 6 {
            continue;
        }
        let mut path_at = |q: usize| -> Option<(usize, usize)> {
            if !is_quote(t, q) {
                return None;
            }
            let z = quotes.next(t, q + 1)?;
            (z > q + 1).then_some((q + 1, z))
        };
        let mut found = None;
        if t.get(j).copied().is_some_and(|u| crate::jstext::is_ascii_letter(u) || u == 0x5F) {
            let e = word_end(t, j + 1);
            if let Some(src) = path_at(blank_end(t, e)) {
                found = Some((Some(&t[j..e]), src));
            }
        }
        if found.is_none() {
            if let Some(src) = path_at(j) {
                found = Some((None, src));
            }
        }
        if let Some((name, (ss, se))) = found {
            specs.push((name, &t[ss..se]));
            from = se + 1;
        }
    }
    // `/\bimport\s*\(\s*([^)]+)\s*\)/g`: the blanks whole; `[^)]+` to the first `)` (`\s*`
    // after it takes nothing); when the blanks after `(` meet `)` at once, one is given back
    // to the list.
    let mut closes = NextOf::new(|u| u == 0x29);
    let mut from = 0;
    while let Some(i) = index_of(t, b"import", from) {
        from = i + 1;
        if i > 0 && is_word(t[i - 1]) {
            continue;
        }
        let j = ws_end(t, i + 6);
        if !is(t, j, b'(') {
            continue;
        }
        let k = ws_end(t, j + 1);
        let (gs, ge) = if k < n && t[k] != 0x29 {
            match closes.next(t, k) {
                Some(m) => (k, m),
                None => continue,
            }
        } else if k < n && k > j + 1 {
            (k - 1, k)
        } else {
            continue;
        };
        from = ge + 1;
        go_block_lines(&t[gs..ge], &mut specs);
    }
    let unaliased_name = |source: &[u16]| -> Vec<u16> { source[source.iter().rposition(|&u| u == 0x2F).map_or(0, |k| k + 1)..].to_vec() };
    let dot: &[u16] = &[0x2E];
    let underscore: &[u16] = &[0x5F];
    // `explicit`: a Set, only asked whether it holds a name.
    let explicit: std::collections::HashSet<&[u16]> =
        specs.iter().filter_map(|(name, _)| *name).filter(|nm| *nm != dot && *nm != underscore).collect();
    let mut mappings = Vec::new();
    let mut bound: std::collections::HashSet<Vec<u16>> = std::collections::HashSet::new();
    for (name, source) in &specs {
        let explicitly = matches!(name, Some(nm) if *nm != dot);
        let local: Vec<u16> = match name {
            Some(nm) if *nm != dot => nm.to_vec(),
            _ => unaliased_name(source),
        };
        if explicitly || !explicit.contains(&local[..]) {
            mappings.push((local.clone(), source.to_vec()));
            bound.insert(local);
        }
    }
    // `assumed`: a Map in insertion order, name → sources (a list in that order, found by name
    // through an index: a file of many imports asks it once per import).
    let mut assumed: Vec<(Vec<u16>, Vec<&[u16]>)> = Vec::new();
    let mut assumed_at: std::collections::HashMap<Vec<u16>, usize> = std::collections::HashMap::new();
    for (name, source) in &specs {
        if name.is_some() {
            continue;
        }
        let assumed_name = go_assumed_package_name(p, source)?;
        if !assumed_name.is_empty() && !bound.contains(&assumed_name) {
            match assumed_at.get(&assumed_name) {
                Some(&k) => assumed[k].1.push(source),
                None => {
                    assumed_at.insert(assumed_name.clone(), assumed.len());
                    assumed.push((assumed_name, vec![source]));
                }
            }
        }
    }
    for (local, sources) in assumed {
        if sources.len() == 1 {
            mappings.push((local, sources[0].to_vec()));
        }
    }
    mappings.into_iter().map(|(l, s)| Ok(mapping(text(&l)?, "*".into(), text(&s)?, false, true))).collect()
}

/// The block's lines: `/(?:([A-Za-z_]\w*|\.)[ \t]*)?["']([^"']+)["']/g` over the list. At each
/// start the name is tried first (an identifier whole, or `.`, then blanks and a path), then a
/// path at once. A start inside a `\w` run reaches the run's end as the run's first start did,
/// so a run whose first start failed is passed whole.
fn go_block_lines<'a>(t: &'a [u16], specs: &mut Vec<(Option<&'a [u16]>, &'a [u16])>) {
    let n = t.len();
    let mut quotes = NextOf::new(quote_unit);
    let mut path_at = |q: usize| -> Option<(usize, usize)> {
        if !is_quote(t, q) {
            return None;
        }
        let z = quotes.next(t, q + 1)?;
        (z > q + 1).then_some((q + 1, z))
    };
    let mut i = 0;
    while i < n {
        let u = t[i];
        if crate::jstext::is_ascii_letter(u) || u == 0x5F {
            let e = word_end(t, i + 1);
            if let Some((ss, se)) = path_at(blank_end(t, e)) {
                specs.push((Some(&t[i..e]), &t[ss..se]));
                i = se + 1;
            } else {
                i = e;
            }
            continue;
        }
        if u == 0x2E {
            if let Some((ss, se)) = path_at(blank_end(t, i + 1)) {
                specs.push((Some(&t[i..i + 1]), &t[ss..se]));
                i = se + 1;
                continue;
            }
        }
        if let Some((ss, se)) = path_at(i) {
            specs.push((None, &t[ss..se]));
            i = se + 1;
            continue;
        }
        i += 1;
    }
}

// ---------------------------------------------------------------------------
// Java and Kotlin, PHP, C and C++

/// `.replace(/\/\*[\s\S]*?\*\//g, '')` then `.replace(/\/\/[^\n]*/g, '')`. The lazy body ends
/// at the first `*/` after the opener's own two units; an opener with none after it is left,
/// and so is every later one (none has a closer either).
fn java_stripped(content: &[u16]) -> Vec<u16> {
    let n = content.len();
    let mut once = Vec::with_capacity(n);
    let mut i = 0;
    let mut closed = true;
    while i < n {
        if closed && content[i] == 0x2F && is(content, i + 1, b'*') {
            let mut k = i + 2;
            while k + 1 < n && !(content[k] == 0x2A && content[k + 1] == 0x2F) {
                k += 1;
            }
            if k + 1 < n {
                i = k + 2;
                continue;
            }
            closed = false;
        }
        once.push(content[i]);
        i += 1;
    }
    let mut out = Vec::with_capacity(once.len());
    let mut i = 0;
    while i < once.len() {
        if once[i] == 0x2F && is(&once, i + 1, b'/') {
            while i < once.len() && once[i] != 0x0A {
                i += 1;
            }
            continue;
        }
        out.push(once[i]);
        i += 1;
    }
    out
}

/// `\s*(?:;|$)` (under `m`) at `z`: the match's end. The blanks are greedy: their end first
/// (`;`, or the text's end), then each shorter run whose next unit is a line terminator
/// (`$`), the longest first.
fn java_line_end(t: &[u16], z: usize) -> Option<usize> {
    let w = ws_end(t, z);
    if is(t, w, b';') {
        return Some(w + 1);
    }
    if w == t.len() {
        return Some(w);
    }
    (z..w).rev().find(|&k| lt(t[k]))
}

/// `/^\s*import\s+(static\s+)?([\w.]+(?:\.\*)?)(?:\s+as\s+([\w]+))?\s*(?:;|$)/gm` at the line
/// start `l`: (static?, name span, alias span, end). `^\s*` and `\s+` are whole (a word is
/// wanted after each). Then, in the engine's order: with `static` and its blanks when they are
/// there, else without (the name is then `static…`); the name as the whole `[\w.]` run, then
/// one unit shorter with `.*` when it ends in `.` before a `*` (a run cut anywhere else meets a
/// `[\w.]` unit where `.*`, a blank, `;` or a line end is wanted); for each, the alias (its
/// word whole) then none, each followed by `\s*(?:;|$)`.
#[allow(clippy::type_complexity)]
fn java_import_at(t: &[u16], a: usize) -> Option<((usize, usize), Option<(usize, usize)>, usize)> {
    if !starts_with_ascii(t, a, b"import") {
        return None;
    }
    let b = a + 6;
    let c = ws_end(t, b);
    if c == b {
        return None;
    }
    let mut starts = Vec::with_capacity(2);
    if starts_with_ascii(t, c, b"static") {
        let d = ws_end(t, c + 6);
        if d > c + 6 {
            starts.push(d);
        }
    }
    starts.push(c);
    for x in starts {
        let mut y = x;
        while y < t.len() && (is_word(t[y]) || t[y] == 0x2E) {
            y += 1;
        }
        if y == x {
            continue;
        }
        let mut names = vec![y];
        if y >= x + 2 && t[y - 1] == 0x2E && is(t, y, b'*') {
            names.push(y + 1);
        }
        for fe in names {
            // `(?:\s+as\s+(\w+))?`
            let g = ws_end(t, fe);
            if g > fe && starts_with_ascii(t, g, b"as") {
                let h = ws_end(t, g + 2);
                let k = word_end(t, h);
                if h > g + 2 && k > h {
                    if let Some(end) = java_line_end(t, k) {
                        return Some(((x, fe), Some((h, k)), end));
                    }
                }
            }
            if let Some(end) = java_line_end(t, fe) {
                return Some(((x, fe), None, end));
            }
        }
    }
    None
}

/// `extractJavaImports(content)`. A line start inside a blank run reaches the same `import` as
/// the run's first line start, so once that has failed the run's other line starts are passed.
fn extract_java_imports(content: &[u16]) -> R<Vec<ImportMapping>> {
    let t = java_stripped(content);
    let t = &t[..];
    let mut mappings = Vec::new();
    let mut from = 0;
    while let Some(l) = next_line_start(t, from) {
        if l > t.len() {
            break;
        }
        let a = ws_end(t, l);
        let Some(((fs, fe), alias, end)) = java_import_at(t, a) else {
            if a >= t.len() {
                break;
            }
            from = a + 1;
            continue;
        };
        from = end;
        let fqn = &t[fs..fe];
        if fqn.ends_with(&[0x2E, 0x2A]) {
            continue;
        }
        let last = &fqn[fqn.iter().rposition(|&u| u == 0x2E).map_or(0, |k| k + 1)..];
        let local = match alias {
            Some((s, e)) => &t[s..e],
            None => last,
        };
        if local.is_empty() {
            continue;
        }
        mappings.push(mapping(text(local)?, text(last)?, text(fqn)?, false, false));
    }
    Ok(mappings)
}

/// `extractPHPImports(content)`: `/use\s+([\w\\]+)(?:\s+as\s+(\w+))?;/g`, no anchor and no `\b`.
/// The blanks whole, the path whole (a shorter one meets a path unit where a blank or `;` is
/// wanted), the alias group (its word whole) before none.
fn extract_php_imports(t: &[u16]) -> R<Vec<ImportMapping>> {
    let mut mappings = Vec::new();
    let mut from = 0;
    while let Some(i) = index_of(t, b"use", from) {
        from = i + 1;
        let b = ws_end(t, i + 3);
        if b == i + 3 {
            continue;
        }
        let mut c = b;
        while c < t.len() && (is_word(t[c]) || t[c] == 0x5C) {
            c += 1;
        }
        if c == b {
            continue;
        }
        let mut found = None;
        let d = ws_end(t, c);
        if d > c && starts_with_ascii(t, d, b"as") {
            let e = ws_end(t, d + 2);
            let f = word_end(t, e);
            if e > d + 2 && f > e && is(t, f, b';') {
                found = Some((Some((e, f)), f + 1));
            }
        }
        if found.is_none() && is(t, c, b';') {
            found = Some((None, c + 1));
        }
        let Some((alias, end)) = found else { continue };
        from = end;
        let full = &t[b..c];
        let class_name = &full[full.iter().rposition(|&u| u == 0x5C).map_or(0, |k| k + 1)..];
        let local = match alias {
            Some((s, e)) => &t[s..e],
            None => class_name,
        };
        mappings.push(mapping(text(local)?, text(class_name)?, text(full)?, false, false));
    }
    Ok(mappings)
}

/// `extractCppImports(content)`: `/^\s*#\s*include\s+[<"]([^>"]+)[>"]/gm`. Every blank run is
/// whole (each is followed by a unit no blank is); the path runs to the first `>` or `"`. A line
/// start inside a blank run reaches the same `#` as the run's first, so a failed run is passed.
fn extract_cpp_imports(t: &[u16]) -> R<Vec<ImportMapping>> {
    let mut mappings = Vec::new();
    let mut ends = NextOf::new(|u| u == 0x3E || u == 0x22);
    let mut from = 0;
    while let Some(l) = next_line_start(t, from) {
        if l > t.len() {
            break;
        }
        let a = ws_end(t, l);
        let found = (|| {
            if !is(t, a, b'#') {
                return None;
            }
            let b = ws_end(t, a + 1);
            if !starts_with_ascii(t, b, b"include") {
                return None;
            }
            let c = ws_end(t, b + 7);
            if c == b + 7 || !(is(t, c, b'<') || is(t, c, b'"')) {
                return None;
            }
            let k = ends.next(t, c + 1)?;
            (k > c + 1).then_some((c + 1, k))
        })();
        let Some((ps, pe)) = found else {
            if a >= t.len() {
                break;
            }
            from = a + 1;
            continue;
        };
        from = pe + 1;
        let module_path = &t[ps..pe];
        let mut basename = &module_path[module_path.iter().rposition(|&u| u == 0x2F).map_or(0, |k| k + 1)..];
        // `.replace(/\.(h|hpp|hxx|hh|inl|ipp|cxx|cc|cpp)$/, '')`: the suffix after the last dot.
        if let Some(dot) = basename.iter().rposition(|&u| u == 0x2E) {
            const EXTS: [&[u8]; 9] = [b"h", b"hpp", b"hxx", b"hh", b"inl", b"ipp", b"cxx", b"cc", b"cpp"];
            let ext = &basename[dot + 1..];
            if EXTS.iter().any(|e| e.len() == ext.len() && starts_with_ascii(ext, 0, e)) {
                basename = &basename[..dot];
            }
        }
        let local = if basename.is_empty() { module_path } else { basename };
        mappings.push(mapping(text(local)?, "*".into(), text(module_path)?, false, true));
    }
    Ok(mappings)
}

// ---------------------------------------------------------------------------
// Test support: the steps

fn json_str(s: &str) -> String {
    let u: Vec<u16> = s.encode_utf16().collect();
    super::strip::json_units(&u)
}

/// The import list as `JSON.stringify` writes the reference's (its keys in its order).
pub fn mappings_json(list: &[ImportMapping]) -> String {
    let mut out = String::from("[");
    for (k, m) in list.iter().enumerate() {
        if k > 0 {
            out.push(',');
        }
        out.push_str(&format!(
            "{{\"localName\":{},\"exportedName\":{},\"source\":{},\"isDefault\":{},\"isNamespace\":{}}}",
            json_str(&m.local_name),
            json_str(&m.exported_name),
            json_str(&m.source),
            m.is_default,
            m.is_namespace
        ));
    }
    out.push(']');
    out
}

/// The re-exports as `JSON.stringify` writes the reference's.
pub fn re_exports_json(list: &[ReExport]) -> String {
    let mut out = String::from("[");
    for (k, r) in list.iter().enumerate() {
        if k > 0 {
            out.push(',');
        }
        out.push_str(&match r {
            ReExport::Named { exported_name, original_name, source } => format!(
                "{{\"kind\":\"named\",\"exportedName\":{},\"originalName\":{},\"source\":{}}}",
                json_str(exported_name),
                json_str(original_name),
                json_str(source)
            ),
            ReExport::Wildcard { source } => format!("{{\"kind\":\"wildcard\",\"source\":{}}}", json_str(source)),
            ReExport::Namespace { exported_name, source } => {
                format!("{{\"kind\":\"namespace\",\"exportedName\":{},\"source\":{}}}", json_str(exported_name), json_str(source))
            }
        });
    }
    out.push(']');
    out
}

/// One function on one text: the answer as JSON, or `null` (not exact).
fn step_answer(name: &str, units: &[u16], language: &str, tables: Option<&'static Tables>) -> Option<String> {
    Some(match name {
        "extractImportMappings" => match extract_import_mappings_with("", units, language, tables) {
            Some(list) => mappings_json(&list),
            None => "null".into(),
        },
        "extractReExports" => match extract_re_exports_with(units, language, tables) {
            Some(list) => re_exports_json(&list),
            None => "null".into(),
        },
        _ => return None,
    })
}

/// The steps (`debugResolveLookup`): `extractImportMappings` and `extractReExports`, `data`
/// texts as UTF-16LE units, each framed by its length in units (a u32, little-endian), `arg`
/// the language, or `<language>@<version>` for the tables of that Unicode version (none held:
/// every property outside ASCII is not exact). The answer: a JSON list, per text, of the list as
/// the reference's `JSON.stringify` writes it, or `null` for not exact. `time:<name>`: the
/// milliseconds the port took over all the texts (answers written as JSON included).
pub fn debug_step(name: &str, data: &[u8], arg: &str) -> Option<Result<String, String>> {
    let (timed, fname) = match name.strip_prefix("time:") {
        Some(n) => (true, n),
        None => (false, name),
    };
    if fname != "extractImportMappings" && fname != "extractReExports" {
        return None;
    }
    let run = || -> Result<String, String> {
        let (language, tables) = match arg.split_once('@') {
            Some((l, v)) => (l, jsunicode::tables_for(v)),
            None => (arg, jsunicode::runtime()),
        };
        let mut texts = Vec::new();
        let mut k = 0;
        while k < data.len() {
            let len = u32::from_le_bytes(data.get(k..k + 4).ok_or("a short frame")?.try_into().unwrap()) as usize;
            k += 4;
            let bytes = data.get(k..k + 2 * len).ok_or("a short text")?;
            texts.push(bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect::<Vec<u16>>());
            k += 2 * len;
        }
        let t0 = std::time::Instant::now();
        let mut out = String::from("[");
        for (i, u) in texts.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(&step_answer(fname, u, language, tables).unwrap());
        }
        out.push(']');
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

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }
    fn imports(s: &str, lang: &str) -> String {
        match extract_import_mappings_with("", &u(s), lang, jsunicode::tables_for("16.0")) {
            Some(l) => mappings_json(&l),
            None => "null".into(),
        }
    }
    fn short(s: &str, lang: &str) -> Vec<String> {
        extract_import_mappings_with("", &u(s), lang, jsunicode::tables_for("16.0"))
            .unwrap()
            .iter()
            .map(|m| format!("{}<{}@{}{}{}", m.local_name, m.exported_name, m.source, if m.is_default { " d" } else { "" }, if m.is_namespace { " ns" } else { "" }))
            .collect()
    }

    #[test]
    fn ascii_properties_match_every_table() {
        for v in jsunicode::versions() {
            let p = Props::of(jsunicode::tables_for(v));
            let t = jsunicode::tables_for(v).unwrap();
            for c in 0u32..0x80 {
                assert_eq!(p.id_start(c).unwrap(), t.in_property("ID_Start", c), "ID_Start {c} in {v}");
                assert_eq!(p.id_continue(c).unwrap(), t.in_property("ID_Continue", c), "ID_Continue {c} in {v}");
                assert_eq!(p.letter(c).unwrap(), t.in_property("L", c), "L {c} in {v}");
                assert_eq!(p.digit(c).unwrap(), t.in_property("Nd", c), "Nd {c} in {v}");
            }
        }
    }

    #[test]
    fn es_imports() {
        assert_eq!(short("import a, { b as c, type d, \"e-f\" as g } from './x';", "typescript"), ["a<default@./x d", "c<b@./x", "d<d@./x", "g<e-f@./x"]);
        assert_eq!(short("import * as ns from 'y'", "javascript"), ["ns<*@y ns"]);
        assert_eq!(short("import * as nsfrom 'y'", "javascript"), ["ns<*@y ns"]);
        assert_eq!(short("import type from 'y'", "typescript"), ["type<default@y d"]);
        assert_eq!(short("import type T from 'y'", "typescript"), ["T<default@y d"]);
        assert_eq!(short("import from 'y'; import b from 'z'", "typescript"), ["b<default@z d"]);
        assert_eq!(short("x.import a from 'y'", "typescript"), Vec::<String>::new());
        assert_eq!(short("const a = require('a'), { b, c: d } = require('./e').f", "javascript"), ["a<default@a d", "b<b@./e", "d<c@./e"]);
    }

    #[test]
    fn re_exports() {
        let r = |s: &str| re_exports_json(&extract_re_exports_with(&u(s), "typescript", jsunicode::tables_for("16.0")).unwrap());
        assert_eq!(r("export * from './a'; export { b as c } from './d'; export * as e from './f'"), r#"[{"kind":"wildcard","source":"./a"},{"kind":"namespace","exportedName":"e","source":"./f"},{"kind":"named","exportedName":"c","originalName":"b","source":"./d"}]"#);
        assert_eq!(r("export * as \"\" from 'x'"), r#"[{"kind":"wildcard","source":"x"}]"#);
    }

    #[test]
    fn other_languages() {
        assert_eq!(short("from .a import (b,\n c as d)\nimport e.f, g as h\n", "python"), ["b<b@.a", "d<c@.a", "f<*@e.f ns", "h<*@g ns"]);
        assert_eq!(short("package x\nimport (\n  \"fmt\"\n  y \"go.yaml.in/yaml/v3\"\n  \"github.com/mattn/go-sqlite3\"\n)\nfunc f() {}", "go"), ["fmt<*@fmt ns", "y<*@go.yaml.in/yaml/v3 ns", "go-sqlite3<*@github.com/mattn/go-sqlite3 ns", "sqlite3<*@github.com/mattn/go-sqlite3 ns"]);
        assert_eq!(short("import a.b.C;\nimport static a.b.C.d;\nimport a.b.*;\nimport x.Y as Z", "kotlin"), ["C<C@a.b.C", "d<d@a.b.C.d", "Z<Y@x.Y"]);
        assert_eq!(short("use A\\B\\C; use D as E;", "php"), ["C<C@A\\B\\C", "E<D@D"]);
        assert_eq!(short("#include <a/b.h>\n  #  include \"c.hpp\"\n", "cpp"), ["b<*@a/b.h ns", "c<*@c.hpp ns"]);
        assert_eq!(imports("x", "ruby"), "[]");
        // A comma inside a string name; a continuation over CRLF; `$` before `\r`; the element
        // before a major version.
        assert_eq!(short("import { \"a,b\" as c } from 'm'", "typescript"), ["c<a,b@m"]);
        assert_eq!(short("from m import a, \\\r\n b\r\n", "python"), ["a<a@m", "b<b@m"]);
        assert_eq!(short("import static\rimport a.B;", "java"), ["static<static@static", "B<B@a.B"]);
        assert_eq!(
            short("import \"k8s.io/api/core/v1\"\nimport \"go.yaml.in/yaml/v3\"", "go"),
            ["v1<*@k8s.io/api/core/v1 ns", "v3<*@go.yaml.in/yaml/v3 ns", "core<*@k8s.io/api/core/v1 ns", "yaml<*@go.yaml.in/yaml/v3 ns"]
        );
    }

    #[test]
    fn reads_the_version_it_is_given() {
        // U+10940 is ID_Start (and L) in Unicode 17.0, not in 16.0.
        let t = u("import \u{10940} from 'm'");
        let at = |v: &str| extract_import_mappings_with("", &t, "typescript", jsunicode::tables_for(v)).map(|l| l.len());
        assert_eq!(at("16.0"), Some(0));
        assert_eq!(at("17.0"), Some(1));
        assert_eq!(at("15.1"), None);
        let go = u("import \"a/go-\u{10940}b\"");
        let at = |v: &str| extract_import_mappings_with("", &go, "go", jsunicode::tables_for(v)).map(|l| l.len());
        assert_eq!((at("16.0"), at("17.0"), at("15.1")), (Some(1), Some(2), None));
        // U+00B2 is numeric (Rust's `is_alphanumeric`) and no ID_Continue: the lookbehind holds.
        assert_eq!(short("\u{b2}import a from 'm'", "typescript"), ["a<default@m d"]);
        // U+00B7 is ID_Continue and no letter or number: the identifier runs on through it.
        assert_eq!(short("import a\u{b7}b from 'm'", "typescript"), ["a\u{b7}b<default@m d"]);
    }

    #[test]
    fn the_next_of_memo_answers_any_order() {
        let t = u("a'b\"c''d");
        let mut m = NextOf::new(quote_unit);
        for x in [0, 3, 1, 2, 7, 4, 8, 9, 0, 5, 6, 2] {
            let want = t.get(x..).and_then(|r| r.iter().position(|&c| quote_unit(c))).map(|k| x + k);
            assert_eq!(m.next(&t, x), want, "from {x}");
        }
    }

    #[test]
    fn not_exact_without_tables() {
        // An identifier outside ASCII, asked with no tables: not exact.
        assert!(extract_import_mappings_with("", &u("import \u{e9} from 'x'"), "typescript", None).is_none());
        // All ASCII: exact without tables.
        assert!(extract_import_mappings_with("", &u("import a from 'x' // \u{e9}"), "typescript", None).is_some());
        // A source with a lone surrogate: not exact, whatever the tables.
        let mut t = u("import a from '");
        t.push(0xD800);
        t.extend(u("'"));
        assert!(extract_import_mappings_with("", &t, "typescript", jsunicode::tables_for("16.0")).is_none());
    }
}
