//! `commonJsRequireRefs` (`src/extraction/commonjs-requires.ts`): a CommonJS
//! `require('./x')` as the file's `imports` reference to the module, read from
//! the text after the walk with the comment stripper it reads through
//! (`stripCommentsForRegex`, `src/resolution/strip-comments.ts`).
//!
//! One port, two callers: a document's part (`doc/parts.rs`, as values) and a
//! whole file read by `extract_file_as_written` (as rows appended to the
//! walker's, [`append_file_requires`]), both reading the text
//! `TreeSitterExtractor.extract` reads them from, `this.source`: the text the
//! hook wrote, or the text as written for a language that reads as written
//! (JavaScript's). The reference's patterns have no `u` flag, so they match
//! code units: the scan is on UTF-16 code units, every pattern written out by
//! hand as the JavaScript engine matches it, each with the reason it matches
//! the same texts.

use crate::buffers::{edge_kind_index, EmitOut, NONE, REF_FLAG_FILE_PATH, REF_LANG_FILE, REF_ROW_SIZE};
use crate::doc::values::{End, VRef};
use crate::jstext::{is_space, is_word, starts_with_ascii, trim, Occurrences, Text};

/// `COMMONJS_LANGUAGES`: the languages `commonJsRequireRefs` reads, and the
/// languages whose whole file's references `extract_file_as_written` writes
/// itself (`contract_info().common_js_requires`).
pub const COMMON_JS: [&str; 4] = ["javascript", "jsx", "typescript", "tsx"];

/// `source.includes('require')`, the reference's first test, on the UTF-8
/// bytes: exact, since `require` is ASCII, one byte and one unit a letter, and
/// a UTF-8 text holds those seven bytes in a row exactly where its units do
/// (no byte of a character outside ASCII is below 0x80). Read as the
/// hooks' hints are read: each `q` (the word's rarest letter, its third) is
/// found sixteen bytes at a time (`preparse::find_first`) and the seven bytes
/// around it compared, so a file with no `require` costs one vector scan.
pub fn may_require(text: &str) -> bool {
    let b = text.as_bytes();
    let mut from = 2;
    while from < b.len() {
        let Some(k) = crate::preparse::find_first(&b[from..], |x| x == b'q') else { return false };
        let q = from + k;
        if b.get(q - 2..q + 5) == Some(b"require".as_slice()) {
            return true;
        }
        from = q + 1;
    }
    false
}

/// `stripCommentsForRegex(src, 'javascript' | 'typescript')`: `stripCStyle`
/// with single-quoted strings. Comments are blanked to spaces, newlines kept
/// (`BlankedText.blank` keeps every `\n` and nothing else: a `\r` is blanked);
/// strings are stepped over and kept. A block comment that never closes runs
/// to the end; a string other than a template ends unclosed at its line's
/// `\n`, which is then read as code; `\` steps over the next unit (a pair's
/// second half, a `\n`) unless it is the last.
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

/// `LOCAL_SPECIFIER`: `/^(?:\.{1,2}(?:\/|$)|\/|[@~]\/|#)/`, on the trimmed
/// specifier. The alternatives are tried in order at offset 0 only (`^`
/// without `m`): `\.{1,2}` is greedy and gives one dot back when the second
/// is not followed by `/` or the end, so `.` then `/` or the end is tried
/// too; `$` without `m` is the end of the string only.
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
/// read backwards from the end of `line`. `$` without `m` holds at the end
/// only, so a match ends there, and every part is fixed from the end: `\s*`
/// takes every space before the end (`=` is none), the `=`, the spaces before
/// it, then the name, a whole run of `[\w$]` (a space stands before it, and
/// `\s*` before the `=` gives back nothing a name could use); before the
/// name `\s+`, a whole run of spaces, ends right after `import` or after
/// `type`, which in turn has `\s+` and `import` before it; `\b` before
/// `import` (a word unit) holds where the unit before it is no `\w` (`$` is
/// none) or there is none.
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

/// One reference `commonJsRequireRefs` writes: the trimmed specifier, and
/// its 1-based line and 0-based column (UTF-16 units) on the stripped text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RequireRef {
    pub name: String,
    pub line: u32,
    pub column: u32,
}

/// The loop of `commonJsRequireRefs` over `units`, the text it reads (the
/// caller checked the language and `includes('require')`).
///
/// `REQUIRE_CALL` is `/(?<![\w$.])require\s*\(\s*(?:'([^'\n]+)'|"([^"\n]+)"|`([^`$\n]+)`)\s*\)/g`
/// run with `exec` from `lastIndex` 0 on the stripped text. A match starts
/// with the literal `require`, so only its occurrences are tried, in order;
/// a failed try moves to the next occurrence (the engine's next start), a
/// match moves `lastIndex` past its `)` whether or not the reference keeps it
/// (the `continue`s come after `exec`). No part backtracks into another:
/// each `\s*` is followed by a unit no space is (`(`, a quote, `)`), so
/// giving a space back never lets the next part match; the three
/// alternatives start with three different quotes, so at most one is tried;
/// each body is a greedy run of units outside its class (`'` and `\n`; `"`
/// and `\n`; `` ` ``, `$` and `\n`) and must be followed by its own quote,
/// which the run stopped at or no shorter run can reach, and is at least one
/// unit (`+`). The look-behind reads the one unit before `require`.
pub fn require_refs(units: &[u16]) -> Vec<RequireRef> {
    let safe = strip_c_style(units);
    let n = safe.len();
    let occ = Occurrences::of(&safe, b"require");
    let newlines = Occurrences::of(&safe, b"\n");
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
        // `(m[1] ?? m[2] ?? m[3] ?? '').trim()`: JavaScript's `trim` takes
        // `\s` (the same set) from both ends, whole units, so a pair is never
        // cut (its halves are no space).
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
        // `lineAt(safe, at)`: `safe.slice(0, at).split('\n').length` (and
        // `makeLineAt`'s count of the `\n` before `at` for a long text, the
        // same number).
        let line = 1 + newlines.count_before(at);
        out.push(RequireRef {
            // The specifier lies between two ASCII quotes and is trimmed of
            // whole BMP units, so it holds no half of a pair the text had whole.
            name: String::from_utf16_lossy(specifier),
            line: line as u32,
            column: (at - line_start) as u32,
        });
    }
    out
}

/// `commonJsRequireRefs(filePath, text, language)` for a JavaScript or
/// TypeScript part (the caller checked `text.includes('require')`), as values:
/// from `file:<path>`, kind `imports`, the file's path and the part's own
/// language stamped (`filePath`, `language`).
pub fn common_js_require_refs(file_path: &str, text: &Text, language: &str) -> Vec<VRef> {
    // COMMONJS_LANGUAGES; the reference stamps the part's own language.
    if !COMMON_JS.contains(&language) {
        return Vec::new();
    }
    let lang = crate::buffers::ref_language_code(language).expect("a language id");
    let imports = edge_kind_index("imports").expect("imports is an edge kind");
    require_refs(text.units())
        .into_iter()
        .map(|r| VRef {
            from: End::Id(format!("file:{file_path}")),
            kind: imports,
            line: r.line,
            column: r.column,
            name: r.name,
            candidates: None,
            file_path: true,
            language: lang,
        })
        .collect()
}

/// The whole file's CommonJS references, appended to the rows its walker
/// wrote, as the route appended `commonJsRequireRefs(filePath, source,
/// language)` to the decoded result and `TreeSitterExtractor.extract` pushes
/// them after its walk: `text` is the reference's `this.source` (the text the
/// hook wrote for TypeScript and TSX, the text as written for JavaScript and
/// JSX). Each row is from the file node (row 0 of a tsjs walker's table, id
/// `file:<path>`), kind `imports`, and carries the decode call's own path and
/// language (`REF_FLAG_FILE_PATH`, `REF_LANG_FILE`), as the route's object
/// does. The specifiers go at the end of the arena, after every string the
/// walker wrote (its errors' JSON included), within the arena's budget: past
/// it the guard trips and the file defers, as a walker's own string would.
/// A language other than the four, or a text without `require`, appends
/// nothing and converts nothing.
pub fn append_file_requires(out: &mut EmitOut, text: &str, language: &str) {
    if !COMMON_JS.contains(&language) || !may_require(text) {
        return;
    }
    let refs = require_refs(&crate::preparse::units_of(text));
    if refs.is_empty() {
        return;
    }
    let bytes: usize = refs.iter().map(|r| r.name.len()).sum();
    if bytes > crate::stack::arena_limit().saturating_sub(out.arena.len()) {
        crate::stack::pass_arena_budget();
        return;
    }
    let imports = edge_kind_index("imports").expect("imports is an edge kind");
    for r in &refs {
        let off = out.arena.len() as u32;
        out.arena.extend_from_slice(r.name.as_bytes());
        // The ref row (buffers.rs): from row 0, kind, flags, language, pad,
        // line, column, name, candidates (none), fromIdStr (none).
        let row = &mut out.refs;
        row.extend_from_slice(&0u32.to_le_bytes());
        row.push(imports);
        row.push(REF_FLAG_FILE_PATH);
        row.push(REF_LANG_FILE);
        row.push(0);
        row.extend_from_slice(&r.line.to_le_bytes());
        row.extend_from_slice(&r.column.to_le_bytes());
        for (o, l) in [(off, r.name.len() as u32), (NONE, 0), (NONE, 0)] {
            row.extend_from_slice(&o.to_le_bytes());
            row.extend_from_slice(&l.to_le_bytes());
        }
    }
    debug_assert_eq!(out.refs.len() % REF_ROW_SIZE, 0);
    // The meta (buffers.rs): the ref count at 12, the arena's length at 16.
    let count = u32::from_le_bytes(out.meta[12..16].try_into().expect("a meta")) + refs.len() as u32;
    out.meta[12..16].copy_from_slice(&count.to_le_bytes());
    out.meta[16..20].copy_from_slice(&(out.arena.len() as u32).to_le_bytes());
}

/// `debugPreParseStep('common_js_require_refs', text, 'language\npath')`:
/// `JSON.stringify(commonJsRequireRefs(path, text, language))`, the gate and
/// the first test included.
pub fn debug_refs_json(file_path: &str, text: &str, language: &str) -> String {
    let mut json = String::from("[");
    if COMMON_JS.contains(&language) && may_require(text) {
        for (i, r) in require_refs(&crate::preparse::units_of(text)).iter().enumerate() {
            if i > 0 {
                json.push(',');
            }
            json.push_str("{\"fromNodeId\":");
            crate::doc::values::push_json_str(&mut json, &format!("file:{file_path}"));
            json.push_str(",\"referenceName\":");
            crate::doc::values::push_json_str(&mut json, &r.name);
            json.push_str(&format!(",\"referenceKind\":\"imports\",\"line\":{},\"column\":{},\"filePath\":", r.line, r.column));
            crate::doc::values::push_json_str(&mut json, file_path);
            json.push_str(",\"language\":");
            crate::doc::values::push_json_str(&mut json, language);
            json.push('}');
        }
    }
    json.push(']');
    json
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn refs(s: &str) -> Vec<(String, u32, u32)> {
        require_refs(&u(s)).into_iter().map(|r| (r.name, r.line, r.column)).collect()
    }

    #[test]
    fn the_stripper_blanks_comments_and_keeps_strings() {
        let src = "a /* b\nc */ d // e\n'// f' \"/* g\" `h\n// i`";
        let out = String::from_utf16(&strip_c_style(&u(src))).unwrap();
        assert_eq!(out, "a     \n     d     \n'// f' \"/* g\" `h\n// i`");
        // An unclosed block comment runs to the end; an unclosed string ends at its line.
        assert_eq!(String::from_utf16(&strip_c_style(&u("x /* y"))).unwrap(), "x     ");
        assert_eq!(String::from_utf16(&strip_c_style(&u("'a\n// b"))).unwrap(), "'a\n    ");
        // A `\r` in a comment is blanked, a `\n` kept; `*/` right after `/*` is no close (`/*/`).
        assert_eq!(String::from_utf16(&strip_c_style(&u("/*/ x\r\n*/y"))).unwrap(), "      \n  y");
        // A backslash steps over the quote and over a line feed; a last backslash steps over nothing.
        assert_eq!(String::from_utf16(&strip_c_style(&u("'a\\'b' // c"))).unwrap(), "'a\\'b'     ");
        assert_eq!(String::from_utf16(&strip_c_style(&u("'a\\\n// b' x"))).unwrap(), "'a\\\n// b' x");
        assert_eq!(String::from_utf16(&strip_c_style(&u("'\\"))).unwrap(), "'\\");
        assert_eq!(String::from_utf16(&strip_c_style(&u(""))).unwrap(), "");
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
            ("import type type = ", true),
            ("importx = ", false),
            ("import\u{a0}x\u{2028}=\u{feff}", true),
            ("import\u{85}x = ", false),
            ("const x = ", false),
            ("import x.y = ", false),
            ("import x = y", false),
            ("import x ==", false),
            ("=", false),
            ("", false),
            ("x import x = ", true),
            ("typeimport x = ", false),
            ("import typex = ", true),
            ("import  typ x = ", false),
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
        assert!(common_js_require_refs("p.svelte", &t, "arkts").is_empty());
    }

    /// Each part of `REQUIRE_CALL` at its edges (every expectation here and
    /// above is `commonJsRequireRefs`', `stripCommentsForRegex`' and the
    /// patterns' own answer, run in Node): the look-behind, each `\s*`,
    /// each body's class, its `+`, the closing `)`, the text's end, and where
    /// the next search starts after a match and after a failed try.
    #[test]
    fn the_pattern_at_its_edges() {
        let one = |s: &str| refs(s).into_iter().map(|r| r.0).collect::<Vec<_>>();
        assert_eq!(one("require('./a')"), ["./a"]);
        assert_eq!(one("require ( \u{a0}'./a'\u{2028})"), ["./a"]);
        assert_eq!(one("require\n('./a')"), ["./a"]);
        assert_eq!(one("require\u{85}('./a')"), Vec::<String>::new());
        for before in ["a", "_", "$", ".", "0"] {
            assert!(one(&format!("{before}require('./a')")).is_empty(), "{before}");
        }
        for before in ["-", " ", "(", "\u{e9}", "\n", "@"] {
            assert_eq!(one(&format!("{before}require('./a')")), ["./a"], "{before:?}");
        }
        assert!(one("require('')").is_empty());
        assert!(one("require('./a\n')").is_empty());
        assert!(one("require(`./${a}`)").is_empty());
        assert!(one("require(`./a$`)").is_empty());
        assert_eq!(one("require(`./a`)"), ["./a"]);
        assert_eq!(one("require(\"./a'b\")"), ["./a'b"]);
        assert_eq!(one("require('./a\"b')"), ["./a\"b"]);
        assert!(one("require('./a', b)").is_empty());
        assert!(one("require('./a'").is_empty());
        assert!(one("require('./a").is_empty());
        assert!(one("require(").is_empty());
        assert!(one("require").is_empty());
        assert!(one("").is_empty());
        // `\r` and the other line terminators are in the bodies' classes; trim takes them off.
        assert_eq!(one("require(' ./a\r')"), ["./a"]);
        assert_eq!(one("require('\u{2028}./a\u{feff}')"), ["./a"]);
        assert!(one("require(' ')").is_empty());
        // A match's `)` is where the next search starts: `require('./a')require('./b')`.
        assert_eq!(one("require('./a')require('./b')"), ["./a", "./b"]);
        // A failed try at one `require` moves on to the next occurrence, inside its text too.
        assert_eq!(one("require(require('./a'))"), ["./a"]);
        assert_eq!(one("requirerequire('./a')"), Vec::<String>::new());
        assert_eq!(one("require require('./a')"), ["./a"]);
        // A specifier kept by `exec` but skipped (a package) still moves the search past its `)`.
        assert_eq!(one("require('pkg')"), Vec::<String>::new());
        // A character outside the BMP before it: the column counts its two units.
        assert_eq!(refs("\u{1F600} require('./a')"), [("./a".into(), 1, 3)]);
        // A pair in a specifier is kept whole (a specifier lies between ASCII quotes and is
        // trimmed of whole BMP units): the pass writes no text, and no name holds half a pair.
        assert_eq!(refs("require('./\u{1F600}')\nrequire(' \u{1F600}\u{a0}')"), [("./\u{1F600}".into(), 1, 0)]);
        assert_eq!(refs("require(`./\u{1F600}\u{1F600}`)"), [("./\u{1F600}\u{1F600}".into(), 1, 0)]);
        assert_eq!(refs("x\r\ny require('./a')"), [("./a".into(), 2, 2)]);
        // A `\r` alone is no line for `lineAt` nor for the line's start.
        assert_eq!(refs("x\ry require('./a')"), [("./a".into(), 1, 4)]);
    }

    #[test]
    fn seen_and_import_equals() {
        assert_eq!(refs("require('./a'); require( './a' )"), [("./a".into(), 1, 0)]);
        // `import x = require` is skipped and NOT seen: a later plain require of it is kept.
        assert_eq!(refs("import x = require('./a')\nrequire('./a')"), [("./a".into(), 2, 0)]);
        assert_eq!(refs("import type x = require('./a')"), []);
        assert_eq!(refs("import x = /* c */ require('./a')"), []);
        assert_eq!(refs("import x =\nrequire('./a')"), [("./a".into(), 2, 0)]);
        assert_eq!(refs("const x = require('./a')"), [("./a".into(), 1, 10)]);
        // A require in a comment is blanked; one in a string is kept (strings are not blanked).
        assert_eq!(refs("// require('./a')\n/* require('./b') */"), []);
        assert_eq!(refs("'require(\"./a\")'"), [("./a".into(), 1, 1)]);
    }

    #[test]
    fn local_specifiers() {
        for (s, want) in [(".", true), ("..", true), ("./x", true), ("../x", true), ("...", false), (".x", false), ("/x", true), ("@/x", true), ("~/x", true), ("@x/y", false), ("#x", true), ("x", false), ("", false), ("..x", false), (".../", false), ("~", false), ("@", false), ("#", true), ("/", true)] {
            assert_eq!(is_local_specifier(&u(s)), want, "{s:?}");
        }
    }

    #[test]
    fn the_first_test_is_exact() {
        // `includes('require')` at every place around the sixteen-byte blocks, at both ends,
        // after a `q` that is no `require`'s, and beside characters outside ASCII.
        for n in 0..40usize {
            for at in 0..=n {
                for (word, want) in [("require", true), ("requir", false), ("equire", false), ("qrequire", true), ("rrequire", true)] {
                    let mut s = "q".repeat(at);
                    s.push_str(word);
                    s.push_str(&"\u{e9}".repeat(n - at));
                    assert_eq!(may_require(&s), want && s.contains("require"), "{s:?}");
                    assert_eq!(may_require(&s), s.contains("require"), "{s:?}");
                }
            }
        }
        assert!(may_require("require"));
        assert!(may_require("\u{e9}require"));
        assert!(!may_require("requir"));
        assert!(!may_require("Require"));
        assert!(!may_require(""));
    }

    /// The rows appended to a walker's buffers decode as the route's objects,
    /// after the walker's own, and move the meta's ref count and arena length.
    #[test]
    fn rows_are_appended_after_the_walkers() {
        let text = "const a = require('./a');\nconst b = require('./b');\n";
        let mut out = crate::tsjs::extract("src/a.js", text, "javascript").unwrap();
        let (before, _) = crate::doc::values::read(&out);
        append_file_requires(&mut out, text, "javascript");
        let (after, _) = crate::doc::values::read(&out);
        assert_eq!(after.refs.len(), before.refs.len() + 2);
        assert_eq!(&after.refs[..before.refs.len()], &before.refs[..]);
        let tail: Vec<_> = after.refs[before.refs.len()..].iter().map(|r| (r.name.clone(), r.line, r.column, r.from.clone(), r.file_path, r.language)).collect();
        assert_eq!(
            tail,
            vec![("./a".into(), 1, 10, End::Row(0), true, REF_LANG_FILE), ("./b".into(), 2, 10, End::Row(0), true, REF_LANG_FILE)]
        );
        // Nothing for another language or a text without `require`.
        let mut plain = crate::tsjs::extract("src/a.js", "let a = 1;\n", "javascript").unwrap();
        let (meta, refs, arena) = (plain.meta.clone(), plain.refs.clone(), plain.arena.clone());
        append_file_requires(&mut plain, "let a = 1;\n", "javascript");
        append_file_requires(&mut plain, text, "arkts");
        assert_eq!((plain.meta, plain.refs, plain.arena), (meta, refs, arena));
    }

    /// The specifiers count against the arena's budget: past it the guard
    /// defers the file, as a walker's own string would, and nothing is appended.
    #[test]
    fn the_rows_keep_to_the_arenas_budget() {
        let text = "const a = require('./a-long-specifier');\n";
        let walked = crate::tsjs::extract("src/a.js", text, "javascript").unwrap().arena.len();
        let run = |budget: usize| {
            crate::stack::run_guarded_with_arena_budget(budget, || {
                let mut out = crate::tsjs::extract("src/a.js", text, "javascript")?;
                append_file_requires(&mut out, text, "javascript");
                Ok(out)
            })
        };
        let fits = run(walked + "./a-long-specifier".len()).expect("within the budget");
        assert_eq!(fits.arena.len(), walked + "./a-long-specifier".len());
        let over = run(walked + "./a-long-specifier".len() - 1).err().expect("past the budget");
        assert!(over.starts_with("defer:"), "{over}");
    }

    #[test]
    fn the_debug_json_is_the_references() {
        assert_eq!(debug_refs_json("a.js", "require('./a')", "javascript"), "[{\"fromNodeId\":\"file:a.js\",\"referenceName\":\"./a\",\"referenceKind\":\"imports\",\"line\":1,\"column\":0,\"filePath\":\"a.js\",\"language\":\"javascript\"}]");
        assert_eq!(debug_refs_json("a.ets", "require('./a')", "arkts"), "[]");
        assert_eq!(debug_refs_json("a.js", "let a = 1", "javascript"), "[]");
    }
}
