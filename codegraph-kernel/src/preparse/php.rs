//! PHP's `preParse` (languages/php.ts): `phpBraceOffsetsAsBrackets`, with
//! `phpCodeOnly`.
//!
//! PHP before 8.0 wrote a string offset with braces (`$s{0}`,
//! `$this->name{0}`); the grammar knows only brackets. Outside strings,
//! comments and heredocs, such a `{` and the `}` that pairs with it become `[`
//! and `]`. Two units change per offset, each an ASCII brace written as an
//! ASCII bracket, so the text keeps its length in units and in bytes, its
//! rows and its columns.

use super::units_of;
use crate::jstext::{is_boundary, is_line_terminator, is_word, starts_with_ascii};

const SPACE: u16 = b' ' as u16;
const LF: u16 = b'\n' as u16;
const CR: u16 = b'\r' as u16;
const OPEN: u16 = b'{' as u16;
const CLOSE: u16 = b'}' as u16;

/// The units `/^<<<[ \t]*(["']?)([A-Za-z_]\w*)\1\r?\n/` reads: `source.slice(i,
/// i + 200)`.
const HEREDOC_HEAD_SPAN: usize = 200;

/// `[A-Za-z_]`.
#[inline]
fn is_name_start(u: u16) -> bool {
    matches!(u, 0x41..=0x5A | 0x61..=0x7A | 0x5F)
}

/// The first match of `/(?:\$|->)[A-Za-z_]\w*\{/` in `s` at or after `from`:
/// where it starts and the offset of its `{`. Generic over bytes and units:
/// the pattern reads ASCII only, and a non-ASCII unit (or a byte of a
/// character outside ASCII) is in none of its classes, so the two read the
/// same matches.
///
/// At a start the alternatives differ in their first unit (`$`, `-`), so at
/// most one applies. `[A-Za-z_]\w*` is greedy and gives nothing back: a
/// shorter name leaves a `\w` unit where `\{` must match, which is none. So a
/// start matches exactly when the name that follows it, at its longest, is
/// followed by `{`; the leftmost such start is the match. A start is a `$` or
/// the `-` of `->`, and the name after it is read once for that start: the
/// scan is linear.
fn offset_match<T: Copy + Into<u32>>(s: &[T], from: usize) -> Option<(usize, usize)> {
    let at = |k: usize| -> u32 { s.get(k).map_or(u32::MAX, |&c| c.into()) };
    let word = |c: u32| c < 0x80 && is_word(c as u16);
    let mut p = from;
    while p < s.len() {
        let c = at(p);
        let name = if c == u32::from(b'$') {
            p + 1
        } else if c == u32::from(b'-') && at(p + 1) == u32::from(b'>') {
            p + 2
        } else {
            p += 1;
            continue;
        };
        let first = at(name);
        if first < 0x80 && is_name_start(first as u16) {
            let mut k = name + 1;
            while word(at(k)) {
                k += 1;
            }
            if at(k) == u32::from(b'{') {
                return Some((p, k));
            }
        }
        p += 1;
    }
    None
}

/// The cheap test: the reference's own first test,
/// `/(?:\$|->)[A-Za-z_]\w*\{/.test(source)`, read on the bytes (exact, see
/// [`offset_match`]: every unit it reads is ASCII, one byte and one unit).
pub fn may_change(text: &str) -> bool {
    offset_match(text.as_bytes(), 0).is_some()
}

/// The hook on a whole file's text: the units it writes, or `None` for the
/// text as it is.
pub fn pre_parse(text: &str) -> Option<Vec<u16>> {
    if !may_change(text) {
        return None;
    }
    php_brace_offsets_as_brackets(&units_of(text))
}

/// `phpCodeOnly(source)`: the text with inline HTML, comments, string
/// contents and heredoc bodies written as spaces, `\n` and `\r` kept (no
/// other line terminator is kept: `blank` tests those two), offsets
/// unchanged. A port of the reference's scanner, step for step:
///
/// - Outside PHP, `indexOf('<?', i)`: everything before it is blanked, and the
///   `<?` itself is kept (any `<?`, not only `<?php`). The `?>` that leaves
///   PHP is kept too.
/// - In PHP, in this order: `?>`; `//`, or a `#` not followed by `[` (a `#`
///   at the end of the text is one), to the next `\n` or `?>` (a `\r` is no
///   end); `/*` to past the next `*/` found from two units on (`/*/` does not
///   close), or to the end; a quote (`'`, `"`, a backtick) to the same quote,
///   a backslash skipping one unit, the quotes kept and what is between them
///   blanked (`blank(i + 1, min(j, n))`; an unclosed string runs to the end,
///   and a backslash at the last unit leaves `j` at `n + 1`); `<<<` that
///   opens a heredoc or nowdoc ([`heredoc_head`]) to the end of its closing
///   label's match ([`heredoc_close`]), blanked from the `<<<`, or else the
///   three units are stepped over; any other unit is code.
///
/// The output differs from the input in the units blanked, each written as a
/// space alone (a surrogate is blanked unit by unit, as `split('')` gives
/// it): it is a working text, never handed on, so it may hold half of a pair.
pub fn php_code_only(s: &[u16]) -> Vec<u16> {
    let n = s.len();
    let mut out = s.to_vec();
    let blank = |out: &mut [u16], from: usize, to: usize| {
        for x in &mut out[from.min(n)..to.min(n)] {
            if *x != LF && *x != CR {
                *x = SPACE;
            }
        }
    };
    let at = |k: usize| s.get(k).copied();
    let mut i = 0;
    let mut in_php = false;
    while i < n {
        if !in_php {
            let open = crate::jstext::index_of(s, b"<?", i);
            let end = open.unwrap_or(n);
            blank(&mut out, i, end);
            let Some(open) = open else { break };
            in_php = true;
            i = open + 2;
            continue;
        }
        let c = s[i];
        if c == u16::from(b'?') && at(i + 1) == Some(u16::from(b'>')) {
            in_php = false;
            i += 2;
        } else if (c == u16::from(b'/') && at(i + 1) == Some(u16::from(b'/')))
            || (c == u16::from(b'#') && at(i + 1) != Some(u16::from(b'[')))
        {
            let mut j = i;
            while j < n && s[j] != LF && !(s[j] == u16::from(b'?') && at(j + 1) == Some(u16::from(b'>'))) {
                j += 1;
            }
            blank(&mut out, i, j);
            i = j;
        } else if c == u16::from(b'/') && at(i + 1) == Some(u16::from(b'*')) {
            let j = crate::jstext::index_of(s, b"*/", i + 2).map_or(n, |close| close + 2);
            blank(&mut out, i, j);
            i = j;
        } else if c == u16::from(b'\'') || c == u16::from(b'"') || c == u16::from(b'`') {
            let mut j = i + 1;
            while j < n && s[j] != c {
                j += if s[j] == u16::from(b'\\') { 2 } else { 1 };
            }
            blank(&mut out, i + 1, j.min(n));
            i = j + 1;
        } else if c == u16::from(b'<') && starts_with_ascii(s, i, b"<<<") {
            let Some((head_len, label)) = heredoc_head(s, i) else {
                i += 3;
                continue;
            };
            let body_start = i + head_len;
            let j = heredoc_close(s, body_start, label).unwrap_or(n);
            blank(&mut out, i, j);
            i = j;
        } else {
            i += 1;
        }
    }
    out
}

/// `/^<<<[ \t]*(["']?)([A-Za-z_]\w*)\1\r?\n/.exec(source.slice(i, i + 200))`:
/// the match's length and the label's span (`head[2]`), or `None`.
///
/// Every unit past `i + 200` is outside the slice, so the whole match must
/// end there: a label that runs to the slice's end has no `\1` or line feed
/// after it. `[ \t]*` is greedy and gives nothing back (what follows is a
/// quote or a name start, neither of which is a space or a tab). The quote is
/// optional and greedy; the label `[A-Za-z_]\w*` is greedy and gives nothing
/// back (a shorter label leaves a `\w` unit where `\1`, a quote or nothing,
/// and then `\r?\n`, must match). With a quote taken, `\1` must be the same
/// quote; were it given back, the name would have to start at the quote,
/// which it cannot. `\r?\n` is a line feed, or a carriage return and a line
/// feed (a lone `\r` given back leaves `\n` to match the `\r`).
pub fn heredoc_head(s: &[u16], i: usize) -> Option<(usize, (usize, usize))> {
    let lim = s.len().min(i + HEREDOC_HEAD_SPAN);
    let at = |k: usize| if k < lim { Some(s[k]) } else { None };
    if !starts_with_ascii(&s[..lim], i, b"<<<") {
        return None;
    }
    let mut k = i + 3;
    while matches!(at(k), Some(0x20 | 0x09)) {
        k += 1;
    }
    let quote = match at(k) {
        Some(q @ (0x22 | 0x27)) => {
            k += 1;
            Some(q)
        }
        _ => None,
    };
    let start = k;
    if !at(k).is_some_and(is_name_start) {
        return None;
    }
    k += 1;
    while at(k).is_some_and(is_word) {
        k += 1;
    }
    let label = (start, k);
    if let Some(q) = quote {
        if at(k) != Some(q) {
            return None;
        }
        k += 1;
    }
    if at(k) == Some(CR) {
        k += 1;
    }
    if at(k) != Some(LF) {
        return None;
    }
    Some((k + 1 - i, label))
}

/// `new RegExp(`^[ \t]*${label}\b`, 'm').exec(source.slice(bodyStart))`: the
/// end of the first match (`m.index + m[0].length`, in the source), or `None`.
///
/// The label is `[A-Za-z_]\w*`, so the pattern holds no character the
/// constructor reads as syntax, and it is case-sensitive. Under `m`, `^` holds
/// at the slice's start and after each of JavaScript's line terminators (`\n`,
/// `\r`, U+2028, U+2029); the slice runs to the source's end, so `\b` there
/// is the source's. At each such line start in order, `[ \t]*` is greedy and
/// gives nothing back (the label starts with a letter or `_`), then the label,
/// then `\b`: its last unit is a `\w`, so the next must be none (`LABEL;` and
/// `LABEL)` close, `LABELS` does not). The first line start that matches is
/// the match: a line of a heredoc nested in this one can be it.
pub fn heredoc_close(s: &[u16], body_start: usize, (from, to): (usize, usize)) -> Option<usize> {
    let label = &s[from..to];
    let n = s.len();
    let mut p = body_start;
    loop {
        let mut q = p;
        while q < n && (s[q] == 0x20 || s[q] == 0x09) {
            q += 1;
        }
        if s.get(q..q + label.len()) == Some(label) && is_boundary(s, q + label.len()) {
            return Some(q + label.len());
        }
        // The next line start: past the next line terminator, from `q` on (the
        // run of spaces and tabs holds none).
        p = q + s[q..].iter().position(|&u| is_line_terminator(u))? + 1;
    }
}

/// `phpBraceOffsetsAsBrackets(source)`: `None` for the text as it is (no
/// offset, or none whose `{` pairs).
///
/// Each match of the `g` pattern `/(?:\$|->)[A-Za-z_]\w*\{/` in the code-only
/// text ([`offset_match`]; the next is looked for from the end of the last,
/// past its `{`, so a `{` inside a pair already turned is looked at): its `{`
/// and the `}` that pairs with it by depth in the code-only text become `[`
/// and `]` in the source; a `{` with no pair is left. The code-only text is
/// never changed, so every later match and depth reads braces, whatever was
/// turned.
///
/// The pairing: the reference walks from the `{` counting `{` up and `}` down
/// until the depth is back to 0. That is the `}` a stack of the code-only
/// text's braces pops this `{` with (a `}` with nothing on the stack popping
/// nothing): the braces pushed after it are above it, so it is popped exactly
/// when the depth counted from it returns to 0, and a `}` met with an empty
/// stack comes before it or after its pair. Computed once, in one pass, so a
/// file of many unclosed offsets is not read once per offset.
pub fn php_brace_offsets_as_brackets(s: &[u16]) -> Option<Vec<u16>> {
    // The reference's first test, the same pattern on the source.
    offset_match(s, 0)?;
    let code = php_code_only(s);
    let mut out: Option<Vec<u16>> = None;
    let mut pairs: Option<Vec<u32>> = None;
    let mut from = 0;
    while let Some((_, open)) = offset_match(&code, from) {
        from = open + 1;
        let pairs = pairs.get_or_insert_with(|| brace_pairs(&code));
        let close = pairs[open];
        if close == u32::MAX {
            continue;
        }
        let o = out.get_or_insert_with(|| s.to_vec());
        o[open] = u16::from(b'[');
        o[close as usize] = u16::from(b']');
    }
    out
}

/// For each `{` of `code`, the offset of the `}` that pairs with it by depth
/// (see [`php_brace_offsets_as_brackets`]), `u32::MAX` for none and at every
/// other unit.
fn brace_pairs(code: &[u16]) -> Vec<u32> {
    let mut pairs = vec![u32::MAX; code.len()];
    let mut stack: Vec<u32> = Vec::new();
    for (k, &u) in code.iter().enumerate() {
        if u == OPEN {
            stack.push(k as u32);
        } else if u == CLOSE {
            if let Some(open) = stack.pop() {
                pairs[open as usize] = k as u32;
            }
        }
    }
    pairs
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }
    fn st(v: &[u16]) -> String {
        String::from_utf16_lossy(v)
    }
    fn code(s: &str) -> String {
        st(&php_code_only(&u(s)))
    }
    fn hook(s: &str) -> String {
        match php_brace_offsets_as_brackets(&u(s)) {
            Some(v) => st(&v),
            None => s.to_string(),
        }
    }

    /// The reference's depth walk, for the pairing's proof on every text.
    fn depth_walk(code: &[u16], open: usize) -> u32 {
        let mut depth = 0i64;
        for (k, &c) in code.iter().enumerate().skip(open) {
            if c == OPEN {
                depth += 1;
            } else if c == CLOSE {
                depth -= 1;
                if depth == 0 {
                    return k as u32;
                }
            }
        }
        u32::MAX
    }

    #[test]
    fn the_pairing_is_the_depth_walk() {
        // Every text of up to 9 units over `{`, `}`, `x`.
        let alphabet = [OPEN, CLOSE, b'x' as u16];
        for len in 0..=9u32 {
            for mut code_n in 0..3usize.pow(len) {
                let mut v = Vec::new();
                for _ in 0..len {
                    v.push(alphabet[code_n % 3]);
                    code_n /= 3;
                }
                let pairs = brace_pairs(&v);
                for (k, &c) in v.iter().enumerate() {
                    if c == OPEN {
                        assert_eq!(pairs[k], depth_walk(&v, k), "{:?} at {k}", st(&v));
                    }
                }
            }
        }
    }

    #[test]
    fn the_first_test_reads_bytes_and_units_alike() {
        for (text, want) in [
            ("$a{", true),
            ("$_{", true),
            ("$a1_b{", true),
            ("->b{", true),
            ("$1{", false),
            ("${x}", false),
            ("{$x}", false),
            ("$o->{$n}", false),
            ("$a {", false),
            ("- >a{", false),
            ("->->a{", true),
            ("$$a{", true),
            ("$é{", false),
            ("$aé{", false),
            ("$a\u{1F600}{", false),
            ("", false),
            ("$", false),
            ("->", false),
            ("$a", false),
        ] {
            assert_eq!(may_change(text), want, "{text:?} bytes");
            assert_eq!(offset_match(&u(text), 0).is_some(), want, "{text:?} units");
        }
        assert_eq!(offset_match(&u("x $abc{ $d{"), 0), Some((2, 6)));
        assert_eq!(offset_match(&u("x $abc{ $d{"), 7), Some((8, 10)));
        assert_eq!(offset_match(&u("a->b{"), 0), Some((1, 4)));
    }

    #[test]
    fn code_only_blanks_what_is_not_code() {
        // Each expectation is the reference's own output (phpCodeOnly, run in Node).
        for (text, want) in [
            ("<p>\r\n</p><?php $a; ?>x\n<?= $b ?>", "   \r\n    <?php $a; ?> \n<?= $b ?>"),
            ("<? // c ?> x", "<?      ?>  "),
            ("<?php # c\n#[A] // d\r\nx", "<?php    \n#[A]     \r\nx"),
            ("<?php #", "<?php  "),
            ("<?php /* a\n*/ b /*/ c", "<?php     \n   b      "),
            ("<?php 'a\\'b' \"c\\\\\" `d` 'e", "<?php '    ' \"   \" ` ` ' "),
            // A backslash at the last unit: `j` passes the end.
            ("<?php 'a\\", "<?php '  "),
            ("<?php $x = <<<EOT\n  {$a{0}}\n  EOT;\n$b{1};", "<?php $x =       \n         \n     ;\n$b{1};"),
            ("<?php <<<'N'\r\nx\nNN\nN)", "<?php       \r\n \n  \n )"),
            ("<?php <<< \"L\"\nx\nL", "<?php        \n \n "),
            // No heredoc: the three units are stepped over, and the quote opens a string.
            ("<?php <<<\"L'\nx", "<?php <<<\"  \n "),
            ("<?php <<<L x\n", "<?php <<<L x\n"),
            ("<?php <<<L\rx", "<?php <<<L\rx"),
            // Unclosed: to the end.
            ("<?php <<<L\nabc", "<?php     \n   "),
            // `^` after a CR and U+2028; a label as a part of a longer word is none.
            ("<?php <<<L\nLS\rL+1", "<?php     \n  \r +1"),
            ("<?php <<<L\n\u{2028}L;", "<?php     \n  ;"),
            ("", ""),
            ("<", " "),
            ("<?", "<?"),
        ] {
            assert_eq!(code(text), want, "{text:?}");
        }
        // Outside PHP a pair is blanked unit by unit, and only `\n`, `\r` stay.
        assert_eq!(php_code_only(&u("😀\u{2028}<?")), vec![SPACE, SPACE, SPACE, b'<' as u16, b'?' as u16]);
    }

    #[test]
    fn a_heredoc_head_fits_in_200_units() {
        let name = |k: usize| format!("L{}", "x".repeat(k - 1));
        // `<<<` + name + `\n`: 3 + k + 1 units.
        let fits = format!("<<<{}\n", name(196));
        assert_eq!(heredoc_head(&u(&fits), 0).map(|h| h.0), Some(200));
        let past = format!("<<<{}\n", name(197));
        assert_eq!(heredoc_head(&u(&past), 0), None);
        let crlf = format!("<<<{}\r\n", name(196));
        assert_eq!(heredoc_head(&u(&crlf), 0), None);
        assert_eq!(heredoc_head(&u("x<<<A\n"), 1), Some((5, (4, 5))));
        assert_eq!(heredoc_head(&u("<<<\t \"A_1\"\r\n"), 0), Some((12, (6, 9))));
        assert_eq!(heredoc_head(&u("<<<'A\"\n"), 0), None);
        assert_eq!(heredoc_head(&u("<<<1\n"), 0), None);
        assert_eq!(heredoc_head(&u("<<<A"), 0), None);
        assert_eq!(heredoc_head(&u("<<<A\r"), 0), None);
    }

    #[test]
    fn offsets_become_brackets_where_they_pair() {
        assert_eq!(hook("<?php $s{0}; $this->n{$i + 1}; ${x}; {$y}; $o->{$m};"), "<?php $s[0]; $this->n[$i + 1]; ${x}; {$y}; $o->{$m};");
        // Nested: the inner offset is looked at though the outer pair was turned.
        assert_eq!(hook("<?php $a{$b{0}};"), "<?php $a[$b[0]];");
        // No pair: left; a brace in a string does not count.
        assert_eq!(hook("<?php $a{0; $b{'}'};"), "<?php $a{0; $b['}'];");
        assert_eq!(hook("<?php $a{0;"), "<?php $a{0;");
        // In a string, a comment, a heredoc, outside PHP: no match there.
        assert_eq!(hook("$a{0} <?php '$b{0}' // $c{0}\n/* $d{0} */ <<<E\n$e{0}\nE;\n$f{0}"), "$a{0} <?php '$b{0}' // $c{0}\n/* $d{0} */ <<<E\n$e{0}\nE;\n$f[0]");
        // A pair outside the text's own braces: the `}` of a `}`-first text.
        assert_eq!(hook("<?php } $a{ } }"), "<?php } $a[ ] }");
        assert_eq!(php_brace_offsets_as_brackets(&u("<?php $a;")), None);
        assert_eq!(php_brace_offsets_as_brackets(&u("")), None);
        assert!(pre_parse("<?php echo 1;").is_none());
        assert!(pre_parse("<?php '$a{0}';").is_none());
        assert_eq!(pre_parse("<?php $a{0};").map(|v| st(&v)).as_deref(), Some("<?php $a[0];"));
    }

    /// No half of a pair is written: the hook writes `[` and `]` over `{` and
    /// `}`, which are ASCII units, and keeps every other unit.
    #[test]
    fn a_pair_stays_whole() {
        let t = "😀<?php $a😀{0}; $b{'😀'}😀;";
        let out = hook(t);
        assert_eq!(out, "😀<?php $a😀{0}; $b['😀']😀;");
    }
}
