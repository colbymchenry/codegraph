//! Swift's `preParse` (languages/swift.ts): `joinSwiftCompositionContinuations`,
//! with `COMPOSITION_HEAD` and `COMPOSITION_CONTINUATION`.
//!
//! A protocol composition's line-leading `&` in an indented `typealias`,
//! `let` or `var` moves to the end of the line above it. The `&` changes
//! line, nothing else: the text keeps its length in units and in bytes and
//! its line count, and only the continuation line's tokens sit one column
//! left.

use super::{skip_spaces, units_of, Seq};
use crate::jstext::{is_space, is_word, starts_with_ascii};

const LF: u16 = b'\n' as u16;
const CR: u16 = b'\r' as u16;
const AMP: u16 = b'&' as u16;

/// `[a-z]`.
#[inline]
fn is_lower(u: u16) -> bool {
    (0x61..=0x7A).contains(&u)
}

#[inline]
fn is_indent(u: u16) -> bool {
    u == 0x20 || u == 0x09
}

/// `/\n[ \t]*&[ \t]/.test(source)`, on units or on the bytes (the pattern
/// reads ASCII only, one byte and one unit each, so the two read the same
/// matches). At each line feed in order, `[ \t]*` is greedy and gives
/// nothing back (a `&` is no space or tab), then `&` and one space or tab.
pub fn first_test<S: Seq + ?Sized>(s: &S) -> bool {
    let mut from = 0;
    while let Some(lf) = s.find_ascii(b'\n', from) {
        let mut k = lf + 1;
        while matches!(s.ascii_at(k), Some(b' ' | b'\t')) {
            k += 1;
        }
        if s.ascii_at(k) == Some(b'&') && matches!(s.ascii_at(k + 1), Some(b' ' | b'\t')) {
            return true;
        }
        from = lf + 1;
    }
    false
}

/// The cheap test: the reference's own first test, read on the bytes
/// ([`first_test`], exact).
pub fn may_change(text: &str) -> bool {
    first_test(text.as_bytes())
}

/// The hook on a whole file's text: the units it writes, or `None` for the
/// text as it is.
pub fn pre_parse(text: &str) -> Option<Vec<u16>> {
    if !may_change(text) {
        return None;
    }
    join_swift_composition_continuations(&units_of(text))
}

/// `COMPOSITION_CONTINUATION.exec(line)`, `/^([ \t]*)&([ \t]+)(?=\S)/` (no
/// `m`: `^` is the line's start): the offsets of its `&` and of the end of
/// the match (`cont[0].length`), or `None`.
///
/// `[ \t]*` is greedy and gives nothing back (the `&` is neither). `[ \t]+`
/// is greedy; were it to give a unit back, the lookahead would read a space
/// or a tab, which `\S` refuses. So the match is: the indent, `&`, a run of
/// at least one space or tab, and after it a unit that is not JavaScript's
/// `\s` (a `\r`, a no-break space, U+2028 or a BOM there is no match, nor is
/// the line's end).
pub fn composition_continuation(l: &[u16]) -> Option<(usize, usize)> {
    let mut p = 0;
    while p < l.len() && is_indent(l[p]) {
        p += 1;
    }
    if l.get(p) != Some(&AMP) {
        return None;
    }
    let mut g = p + 1;
    while g < l.len() && is_indent(l[g]) {
        g += 1;
    }
    if g == p + 1 || l.get(g).is_none_or(|&u| is_space(u)) {
        return None;
    }
    Some((p, g))
}

/// `COMPOSITION_HEAD.test(line)`, on one line (no `m`: `^` is the line's
/// start, and a `\r` or U+2028 the line holds is `\s` like any space):
///
/// `^[ \t]+(?:@[\w.]+(?:\([^)]*\))?\s*)*(?:[a-z]+(?:\([a-z]+\))?\s+)*(?:typealias|let|var)\s`
///
/// A test, so the question is whether any way through the pattern matches;
/// the order the engine tries them in decides which match, not whether. The
/// ways, piece by piece:
///
/// - `[ \t]+` gives nothing back: every piece after it starts with `@`, a
///   lowercase letter or a keyword, none of which is a space or a tab.
/// - An attribute, `@[\w.]+(?:\([^)]*\))?\s*`. Its name `[\w.]+` can give
///   units back, and does: `@Alet x` matches as the attribute `@A` and the
///   keyword `let`. A name cut at `k` leaves a `[\w.]` unit at `k`, so the
///   parentheses (a `(`) and the `\s*` take nothing there, and no further
///   attribute (a `@`) can follow: the attributes end at `k`, and the rest
///   is tried there ([`modifiers`]). At the name's whole length `e`: with
///   `(` at `e`, `[^)]*` runs to the first `)` and gives nothing back (a
///   shorter run would leave a unit that is not `)` before `\)`), and the
///   parentheses are taken; given back instead, the `\s*` and the rest would
///   start at the `(`, where nothing does. Without `(` at `e` they are not
///   there. Either way the `\s*` that follows gives nothing back (a space
///   left over starts nothing), so one way goes on: from that point, another
///   attribute or the end of the attributes. An unclosed `(` ends every way
///   through this attribute at its whole length.
/// - The modifiers and the keyword, from wherever the attributes end
///   ([`modifiers`]).
///
/// The attributes are a loop with one way on at each, the cut names going to
/// [`modifiers`] directly, so the port is iterative (a line of many
/// attributes cannot run the stack out), and the cut names of one attribute
/// share their tail (see [`modifiers`]), so a line costs time in proportion
/// to its length, where the engine's backtracking can take its square.
pub fn composition_head(l: &[u16]) -> bool {
    let at = |k: usize| l.get(k).copied();
    let mut p = 0;
    while at(p).is_some_and(is_indent) {
        p += 1;
    }
    if p == 0 {
        return false;
    }
    loop {
        // The attributes end at `p`.
        if modifiers(l, p) {
            return true;
        }
        if at(p) != Some(u16::from(b'@')) {
            return false;
        }
        let s = p + 1;
        let mut e = s;
        while at(e).is_some_and(|u| is_word(u) || u == u16::from(b'.')) {
            e += 1;
        }
        if e == s {
            return false;
        }
        // The name cut at `k` (from `e - 1` down to one unit): the rest is
        // tried at `k` ([`modifiers`]), which needs `l[k..e]` all lowercase
        // (see there); those cuts share the tail after `e`, tried once.
        let mut low = e;
        while low > s + 1 && at(low - 1).is_some_and(is_lower) {
            low -= 1;
        }
        let mut tail: Option<bool> = None;
        for k in low..e {
            if !is_lower(l[k]) {
                continue;
            }
            if keyword_at(l, k) {
                return true;
            }
            if *tail.get_or_insert_with(|| modifier_rest(l, e).is_some_and(|q| modifiers(l, q))) {
                return true;
            }
        }
        // The name at its whole length.
        let after = if at(e) == Some(u16::from(b'(')) {
            match l[e + 1..].iter().position(|&u| u == u16::from(b')')) {
                Some(r) => e + 1 + r + 1,
                None => return false,
            }
        } else {
            e
        };
        p = skip_spaces(l, after);
    }
}

/// `(?:typealias|let|var)\s` at `q`. The three start with different letters,
/// so at most one is spelled at a place; `\s` is one unit of JavaScript's.
fn keyword_at(l: &[u16], q: usize) -> bool {
    [&b"typealias"[..], &b"let"[..], &b"var"[..]]
        .into_iter()
        .find(|w| starts_with_ascii(l, q, w))
        .is_some_and(|w| l.get(q + w.len()).is_some_and(|&u| is_space(u)))
}

/// The pattern's tail from `q`, `(?:[a-z]+(?:\([a-z]+\))?\s+)*(?:typealias|let|var)\s`,
/// matches there.
///
/// A modifier's `[a-z]+` gives nothing back (a shorter run leaves a letter
/// where `(` or `\s` must be); `\([a-z]+\)` is one way or none (`[a-z]+`
/// stops at the first unit that is no lowercase letter, which must be `)`),
/// and when it is taken and no `\s` follows, giving it back leaves `\s+` at
/// the `(`, which fails; `\s+` gives nothing back (a space left over starts
/// neither a modifier nor a keyword). So the modifiers are one chain of
/// places, and the tail matches when the keyword and one `\s` stand at one
/// of them: `letter = 1` is no head (`let` then `t`), `var\r` is one
/// (`\r` is `\s`), `private(set) var x` and `lazy var x` are.
fn modifiers(l: &[u16], mut q: usize) -> bool {
    loop {
        if keyword_at(l, q) {
            return true;
        }
        let mut m = q;
        while l.get(m).is_some_and(|&u| is_lower(u)) {
            m += 1;
        }
        if m == q {
            return false;
        }
        match modifier_rest(l, m) {
            Some(next) => q = next,
            None => return false,
        }
    }
}

/// The rest of one modifier after its word, which ends at `m`:
/// `(?:\([a-z]+\))?\s+`. Where the next starts, or `None`.
fn modifier_rest(l: &[u16], m: usize) -> Option<usize> {
    let mut k = m;
    if l.get(k) == Some(&u16::from(b'(')) {
        let mut r = k + 1;
        while l.get(r).is_some_and(|&u| is_lower(u)) {
            r += 1;
        }
        if r > k + 1 && l.get(r) == Some(&u16::from(b')')) {
            k = r + 1;
        } else {
            return None;
        }
    }
    let next = skip_spaces(l, k);
    (next > k).then_some(next)
}

/// `joinSwiftCompositionContinuations(source)`: `None` for the text as it is.
///
/// Lines are `split('\n')`: a `\r` stays at its line's end. For each line
/// from the second on that is a continuation ([`composition_continuation`];
/// a line is still as written when the loop reaches it, since a step changes
/// only its own line and the one above), its head is found by walking up
/// over continuation lines of the ORIGINAL text, to line 0 at most, and must
/// be a [`composition_head`]. The line above, as it now is (an earlier step
/// may have taken its own `&` off it), less one final `\r`, must end in a
/// `\w`, `>`, `)`, `]`, `?` or `!` and hold no `//`. Then the `&` goes to the
/// end of that line, before its `\r`, and the continuation line loses it
/// (`cont[1] + cont[2] + rest`).
///
/// In one buffer: the move shifts the units between the line above's end and
/// the `&` (its `\r`, the line feed, the indent) one place on, so only those
/// two lines change and every later line stands where it stood. The walk up
/// is shared by a run of continuation lines (the head of line `i` is line
/// `i - 1`'s head when line `i - 1` is itself a continuation past line 0),
/// and the head's test is made once per head, so a run of continuations is
/// read once, where the reference reads it once per line of the run.
///
/// No half of a pair is written: a `&` moves from between ASCII units (an
/// indent and a space or tab) to after an ASCII unit (the class above).
pub fn join_swift_composition_continuations(s: &[u16]) -> Option<Vec<u16>> {
    if !first_test(s) {
        return None;
    }
    let n = s.len();
    let line_end = |from: usize| s[from..].iter().position(|&u| u == LF).map_or(n, |k| from + k);
    let mut out: Option<Vec<u16>> = None;
    // Line i - 1: its span in the original, where it now starts in the
    // buffer (one on when a `&` moved into the line above it), whether it is
    // a continuation, and its head's span.
    let mut prev = (0, line_end(0));
    let mut prev_now_start = 0;
    let mut prev_cont = false;
    let mut prev_head = prev;
    let mut head_test: Option<((usize, usize), bool)> = None;
    let mut i = 1usize;
    while prev.1 < n {
        let start = prev.1 + 1;
        let line = (start, line_end(start));
        let head = if i - 1 > 0 && prev_cont { prev_head } else { prev };
        let cont = composition_continuation(&s[line.0..line.1]);
        let mut moved = false;
        if let Some((amp, _)) = cont {
            let is_head = match head_test {
                Some((h, t)) if h == head => t,
                _ => {
                    let t = composition_head(&s[head.0..head.1]);
                    head_test = Some((head, t));
                    t
                }
            };
            if is_head {
                let now: &[u16] = out.as_deref().unwrap_or(s);
                let end = prev.1;
                let body_end = if end > prev_now_start && now[end - 1] == CR { end - 1 } else { end };
                let body = &now[prev_now_start..body_end];
                let ends_on_a_type = body
                    .last()
                    .is_some_and(|&u| is_word(u) || matches!(u, 0x3E | 0x29 | 0x5D | 0x3F | 0x21));
                if ends_on_a_type && crate::jstext::index_of(body, b"//", 0).is_none() {
                    let buf = out.get_or_insert_with(|| s.to_vec());
                    let at = line.0 + amp;
                    buf.copy_within(body_end..at, body_end + 1);
                    buf[body_end] = AMP;
                    moved = true;
                }
            }
        }
        prev_head = head;
        prev_cont = cont.is_some();
        prev = line;
        prev_now_start = if moved { line.0 + 1 } else { line.0 };
        i += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }
    fn join(s: &str) -> String {
        match join_swift_composition_continuations(&u(s)) {
            Some(v) => String::from_utf16(&v).unwrap(),
            None => s.to_string(),
        }
    }

    #[test]
    fn the_head_pattern() {
        for (line, want) in [
            ("  typealias X = A", true),
            ("  let x: any A", true),
            ("\tvar x", true),
            ("typealias X = A", false),
            ("  private(set) var x", true),
            ("  public private(set) var x", true),
            ("  private (set) var x", false),
            ("  private(Set) var x", false),
            ("  private() var x", false),
            ("  @A @B(c) let x", true),
            ("  @A.b(c d) @E\tvar x", true),
            ("  @A(c let x", false),
            ("  @Alet x", true),
            ("  @Avar\tx", true),
            ("  @A.let x", true),
            ("  @A_let x", true),
            ("  @A1let x", true),
            ("  @AxLet x", false),
            ("  @ let x", false),
            ("  @a lazy let x", true),
            ("  @a lazy\u{2028}let x", true),
            ("  @alazy let x", true),
            ("  @A(x)lazy let x", true),
            ("  @A(x)let x", true),
            ("  @A@B let x", true),
            ("  lazy var x", true),
            ("  letter = 1", false),
            ("  var\r", true),
            ("  var", false),
            ("  var\u{A0}", true),
            ("  var\u{85}", false),
            ("  let\u{FEFF}", true),
            ("  final class A", false),
            ("  static let x", true),
            ("  static  \u{3000} let x", true),
            ("  Static let x", false),
            ("  static(a)let x", false),
            ("  static(a) let x", true),
            ("  typealiasX", false),
            ("  typealias\u{2029}", true),
            (" \u{A0}let x", false),
            ("", false),
            ("  ", false),
            ("  @", false),
            ("  @a", false),
            ("  @let ", false),
            ("  @let", false),
            ("  @xlet ", true),
            ("  @x.let ", true),
            ("  @ab.cd(e)\r\r let x", true),
        ] {
            assert_eq!(composition_head(&u(line)), want, "{line:?}");
        }
    }

    /// The attributes are a loop, not a recursion: a line of very many of
    /// them is read without running the stack out, and its cut names share
    /// one tail.
    #[test]
    fn a_head_of_very_many_attributes() {
        let many = format!("  {}let x", "@A ".repeat(200_000));
        assert!(composition_head(&u(&many)));
        let none = format!("  {}lex x", "@Abc(d) ".repeat(200_000));
        assert!(!composition_head(&u(&none)));
        let long_name = format!("  @{}let x", "a".repeat(200_000));
        assert!(composition_head(&u(&long_name)));
    }

    #[test]
    fn the_continuation_pattern() {
        for (line, want) in [
            ("  & B", Some((2, 4))),
            ("&\tB", Some((0, 2))),
            ("  &  \t B", Some((2, 7))),
            ("  &B", None),
            ("  && B", None),
            ("  &+ B", None),
            ("  & ", None),
            ("  & \r", None),
            ("  & \u{A0}B", None),
            ("  & \u{2028}", None),
            ("  & \u{85}", Some((2, 4))),
            ("  & é", Some((2, 4))),
            ("  & 😀", Some((2, 4))),
            ("", None),
        ] {
            assert_eq!(composition_continuation(&u(line)), want, "{line:?}");
        }
    }

    #[test]
    fn continuations_move_up() {
        assert_eq!(join("struct S {\n  typealias C = A.Client\n    & B.Client\n    & C\n}\n"), "struct S {\n  typealias C = A.Client&\n     B.Client&\n     C\n}\n");
        // CRLF: the `&` before the `\r`.
        assert_eq!(join("s {\r\n  let c: any A\r\n    & B\r\n}"), "s {\r\n  let c: any A&\r\n     B\r\n}");
        // The line above ends on no type, or holds a comment.
        assert_eq!(join("s {\n  let c = a +\n    & B\n}"), "s {\n  let c = a +\n    & B\n}");
        assert_eq!(join("s {\n  let c: A // x\n    & B\n}"), "s {\n  let c: A // x\n    & B\n}");
        for end in ["A>", "A)", "A]", "A?", "A!", "a_1"] {
            assert_eq!(join(&format!("  var c: {end}\n  & B")), format!("  var c: {end}&\n   B"), "{end}");
        }
        // The head must be indented, and a declaration.
        assert_eq!(join("typealias C = A\n  & B"), "typealias C = A\n  & B");
        assert_eq!(join("  return A\n  & B"), "  return A\n  & B");
        // `&&`, `&+` and inout `&x` are no continuation.
        assert_eq!(join("  let a = b\n  && c\n  &+ d\n  &e"), "  let a = b\n  && c\n  &+ d\n  &e");
        // The walk up stops at line 0, even on a continuation.
        assert_eq!(join("  & A\n  & B"), "  & A\n  & B");
        assert_eq!(join("  let a: A\n  & B\n  & C"), "  let a: A&\n   B&\n   C");
        // A head found through a run whose lines above were changed.
        assert_eq!(join("x\n  let a: A\n  & B // c\n  & C"), "x\n  let a: A&\n   B // c\n  & C");
        assert_eq!(join(""), "");
        assert_eq!(join("\n& A"), "\n& A");
        assert!(pre_parse("let a = 1\n").is_none());
        assert!(may_change("a\n \t& b"));
        assert!(!may_change("a\n &b"));
        assert!(!may_change("a\r & b"));
    }

    /// `/\n[ \t]*&[ \t]/`: on units and on bytes alike, at the start, the end, after a CR.
    #[test]
    fn the_first_test() {
        for (text, want) in [
            ("\n& x", true),
            ("\n\t& x", true),
            ("a\n \t \t&\tb", true),
            ("\n& ", true),
            ("\n&", false),
            ("\n&x", false),
            ("\n&& x", false),
            ("\r& x", false),
            ("& x", false),
            ("\n\u{A0}& x", false),
            ("\n&\u{A0}x", false),
            ("😀\n & 😀", true),
            ("x\n\ny\n  & z", true),
            ("", false),
        ] {
            assert_eq!(first_test(text.as_bytes()), want, "{text:?} bytes");
            assert_eq!(first_test(u(text).as_slice()), want, "{text:?} units");
        }
    }

    #[test]
    fn a_pair_stays_whole() {
        assert_eq!(join("  let a: 😀A\n  & 😀"), "  let a: 😀A&\n   😀");
        assert_eq!(join("  let a: A😀\n  & B"), "  let a: A😀\n  & B");
    }
}
