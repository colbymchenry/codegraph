//! Tier 1: a JavaScript pattern rewritten for the `regex` crate, matching
//! the same texts at the same places with the same captures, or refused
//! with its reason.
//!
//! The text the `regex` crate reads is a VIEW of the JavaScript text in
//! which one character of the view is one character of the pattern's mode:
//!
//! - without `u`, one code unit: a unit outside the surrogate block is the
//!   character of the same value; a surrogate unit `D800+k` is the private
//!   character `U+100000+k` (so `.` and `[^…]` take half of a pair, as
//!   JavaScript's do, and a lone surrogate is held without loss);
//! - with `u`, one code point: the text's own characters (a text with a lone
//!   surrogate has no such view and is read by tier 2).
//!
//! A text that is all ASCII is its own view in both modes.
//!
//! What is rewritten (JavaScript → the view's `regex` pattern):
//!
//! - a character → that character (`\x{…}`), a surrogate unit → its private
//!   character; under `i` (without `u`) an ASCII letter → `[aA]`;
//! - `\d` `\w` → their ASCII sets, `\s` → JavaScript's white space and line
//!   terminators (U+FEFF in, U+0085 out), `\D` `\W` `\S` → complements;
//! - `.` → every view character but `\n`, `\r`, U+2028, U+2029; under `s`
//!   → any character;
//! - `[…]`, `[^…]` → the set as a positive class of view characters, a
//!   negated set as its complement within the view's alphabet (it matches
//!   one character of the view: one unit without `u`, exactly as
//!   JavaScript); never a negated class of the `regex` crate, which negates
//!   a class holding both U+D7FF and U+E000 wrongly;
//! - `^` `$` → `\A` `\z`; under `m` → `(?m:^)` `(?m:$)` with a GUARD: the
//!   `regex` crate's line anchors know `\n` only, so a text holding `\r`,
//!   U+2028 or U+2029 is read by tier 2 for such a pattern;
//! - `\b` `\B` → `(?-u:\b)` `(?-u:\B)` (ASCII word characters, as JS);
//! - groups, alternation (leftmost-first in both), greedy and lazy
//!   quantifiers → the same.
//!
//! What is refused, and why:
//!
//! - lookahead, lookbehind, back references (the `regex` crate has none);
//! - a quantified body that can match the empty string, unless the count is
//!   fixed (`{n}`): JavaScript rejects an iteration past the minimum that
//!   matched empty (`/(?:|a)*/` takes `aa` where a leftmost-first automaton
//!   takes ``), which changes the match and the captures;
//! - a capturing group inside a quantifier that can iterate more than once,
//!   unless the group takes part in every iteration: JavaScript resets the
//!   body's captures at each iteration (`/(?:(a)|b)+/` on `ab` leaves group
//!   1 undefined), an automaton keeps the last value;
//! - under `i` without `u`, a back reference to a group whose text holds a
//!   culprit (see `subst_gate`, below the rewrite): a set or literal that
//!   names a culprit without every unit, part of the private-use block the
//!   substitutes come from, or the block without every culprit. The other
//!   sets under `i` are not refused: each is closed by the Canonicalize table
//!   of the running Unicode version (`ignore_case_closure`: every unit whose
//!   Canonicalize is one the set holds, which is V8's CharacterSetMatcher; a
//!   negated set is complemented after the closure). An ASCII set needs no
//!   table, and a non-ASCII one is refused only for a version with no table;
//! - `i` with `u` (case folding, where `\w` and `\b` grow U+017F and U+212A),
//!   `\B` with `u` (V8 matches it empty inside a surrogate pair), `\p{…}`,
//!   the `v` flag;
//! - a counted repetition above 1,000 (the `regex` crate's limits).

use super::parse::{Flags, Node, Parsed, Ranges};
use std::fmt::Write;

/// The translated pattern and its guard.
#[derive(Clone, Debug)]
pub struct Translated {
    /// The `regex` crate's pattern for the view.
    pub pattern: String,
    /// A text holding `\r`, U+2028 or U+2029 must be read by tier 2.
    pub line_guard: bool,
}

/// `canon`: Canonicalize of every unit for this Unicode version (`jsunicode::Tables::canon_table`),
/// needed for a set with a non-ASCII unit under `i`.
pub fn translate(p: &Parsed, flags: &Flags, canon: Option<&[u16]>) -> Result<Translated, String> {
    if flags.unicode_sets {
        return Err("the v flag".into());
    }
    if flags.ignore_case && flags.unicode {
        return Err("the i flag with u (Unicode case folding)".into());
    }
    let mut t = Tr { flags, out: String::new(), line_guard: false, canon };
    t.node(&p.root)?;
    Ok(Translated { pattern: t.out, line_guard: t.line_guard })
}

struct Tr<'a> {
    flags: &'a Flags,
    out: String,
    line_guard: bool,
    canon: Option<&'a [u16]>,
}

/// The first private character standing for a surrogate unit.
pub const SURROGATE_BASE: u32 = 0x10_0000;

/// Every character a view can hold: without `u` the units outside the
/// surrogate block and the private characters standing for the surrogates;
/// with `u` every scalar value.
fn view_alphabet(unicode: bool) -> Ranges {
    if unicode {
        Ranges(vec![(0, 0xD7FF), (0xE000, 0x10FFFF)])
    } else {
        Ranges(vec![(0, 0xD7FF), (0xE000, 0xFFFF), (SURROGATE_BASE, SURROGATE_BASE + 0x7FF)])
    }
}

/// `alphabet` less `set`.
fn complement_in(set: &Ranges, alphabet: &Ranges) -> Ranges {
    Ranges::from(alphabet.0.iter().flat_map(|&r| split_out(r, set)).collect())
}

/// The view's character for a unit (no `u`).
#[inline]
pub fn view_char_of_unit(u: u32) -> u32 {
    if (0xD800..=0xDFFF).contains(&u) {
        SURROGATE_BASE + (u - 0xD800)
    } else {
        u
    }
}

fn push_char(out: &mut String, c: u32) {
    let _ = write!(out, "\\x{{{c:X}}}");
}

/// Whether capture `index` takes part in every match of `n`.
fn always_captures(n: &Node, index: u32) -> bool {
    match n {
        Node::Group(b, i) => *i == Some(index) || always_captures(b, index),
        Node::Concat(v) => v.iter().any(|c| always_captures(c, index)),
        Node::Alt(v) => v.iter().all(|c| always_captures(c, index)),
        Node::Repeat { body, min, .. } => *min >= 1 && always_captures(body, index),
        _ => false,
    }
}

fn captures_in(n: &Node, out: &mut Vec<u32>) {
    match n {
        Node::Group(b, i) => {
            if let Some(i) = i {
                out.push(*i);
            }
            captures_in(b, out);
        }
        Node::Alt(v) | Node::Concat(v) => v.iter().for_each(|c| captures_in(c, out)),
        Node::Repeat { body, .. } | Node::Look { body, .. } => captures_in(body, out),
        _ => {}
    }
}

impl<'a> Tr<'a> {
    fn node(&mut self, n: &Node) -> Result<(), String> {
        match n {
            Node::Empty => self.out.push_str("(?:)"),
            Node::Char(c) => self.set(&Ranges::single(*c), false)?,
            Node::Set { set, negated } => self.set(set, *negated)?,
            Node::Dot => {
                if self.flags.dot_all {
                    self.out.push_str("(?s:.)");
                } else {
                    // Every view character but the four line terminators.
                    self.set(&Ranges(vec![(0x0A, 0x0A), (0x0D, 0x0D), (0x2028, 0x2029)]), true)?;
                }
            }
            Node::Alt(v) => {
                self.out.push_str("(?:");
                for (k, c) in v.iter().enumerate() {
                    if k > 0 {
                        self.out.push('|');
                    }
                    self.node(c)?;
                }
                self.out.push(')');
            }
            Node::Concat(v) => {
                for c in v {
                    self.node(c)?;
                }
            }
            Node::Group(b, i) => {
                self.out.push_str(if i.is_some() { "(" } else { "(?:" });
                self.node(b)?;
                self.out.push(')');
            }
            Node::Repeat { body, min, max, greedy } => {
                if *min > 1000 || max.is_some_and(|m| m > 1000) {
                    return Err("a counted repetition above 1000".into());
                }
                if body.nullable() && Some(*min) != *max {
                    return Err("a quantified body that can match the empty string".into());
                }
                if max.is_none_or(|m| m > 1) {
                    let mut caps = Vec::new();
                    captures_in(body, &mut caps);
                    if caps.iter().any(|&c| !always_captures(body, c)) {
                        return Err("a capture that may not take part in every iteration of a quantifier".into());
                    }
                }
                self.out.push_str("(?:");
                self.node(body)?;
                self.out.push(')');
                match (min, max) {
                    (0, None) => self.out.push('*'),
                    (1, None) => self.out.push('+'),
                    (0, Some(1)) => self.out.push('?'),
                    (a, None) => {
                        let _ = write!(self.out, "{{{a},}}");
                    }
                    (a, Some(b)) if a == b => {
                        let _ = write!(self.out, "{{{a}}}");
                    }
                    (a, Some(b)) => {
                        let _ = write!(self.out, "{{{a},{b}}}");
                    }
                }
                if !greedy {
                    self.out.push('?');
                }
            }
            Node::Start => {
                if self.flags.multiline {
                    self.line_guard = true;
                    self.out.push_str("(?m:^)");
                } else {
                    self.out.push_str("\\A");
                }
            }
            Node::End => {
                if self.flags.multiline {
                    self.line_guard = true;
                    self.out.push_str("(?m:$)");
                } else {
                    self.out.push_str("\\z");
                }
            }
            Node::WordBoundary => self.out.push_str("(?-u:\\b)"),
            Node::NotWordBoundary => {
                if self.flags.unicode {
                    // V8 tries a start inside a surrogate pair, where `\B`
                    // holds (two non-word units) and nothing else can match:
                    // `"r\u{10400}.".split(/\B/u)` cuts the pair. A view of
                    // code points has no such position.
                    return Err("\\B with the u flag (V8 matches it empty inside a surrogate pair)".into());
                }
                self.out.push_str("(?-u:\\B)")
            }
            Node::Look { behind, .. } => return Err(if *behind { "a lookbehind".into() } else { "a lookahead".into() }),
            Node::BackRef(_) | Node::NamedBackRef(_) => return Err("a back reference".into()),
        }
        Ok(())
    }

    /// A set (`negated`: what it does not match), with `i` applied.
    fn set(&mut self, set: &Ranges, negated: bool) -> Result<(), String> {
        let u = self.flags.unicode;
        let mut set = set.clone();
        if self.flags.ignore_case {
            set = ignore_case_closure(&set, self.canon)?;
        }
        // The view's characters.
        let mut ranges: Vec<(u32, u32)> = Vec::new();
        for &(lo, hi) in &set.0 {
            if u {
                // A lone surrogate never stands in a text that has this view.
                for (a, b) in [(lo, hi.min(0xD7FF)), (lo.max(0xE000), hi)] {
                    if a <= b {
                        ranges.push((a, b));
                    }
                }
            } else {
                for (a, b) in [(lo, hi.min(0xD7FF)), (lo.max(0xD800), hi.min(0xDFFF)), (lo.max(0xE000), hi.min(0xFFFF))] {
                    if a <= b {
                        ranges.push((view_char_of_unit(a), view_char_of_unit(b)));
                    }
                }
            }
        }
        // Never `[^…]`: `regex-syntax` negates a class holding both
        // U+D7FF and U+E000 wrongly (`[^\x{3001}-\x{D7FF}\x{E000}-\x{FEFE}]`
        // matched U+D7FF). A negated set is written as the complement of
        // its view characters within the view's alphabet.
        let mut ranges = Ranges::from(ranges);
        if negated {
            ranges = complement_in(&ranges, &view_alphabet(u));
        }
        if ranges.is_empty() {
            // Matches nothing (`[]`, or `[^]` of an empty alphabet).
            self.out.push_str("[a&&b]");
            return Ok(());
        }
        if ranges.0.len() == 1 && ranges.0[0].0 == ranges.0[0].1 {
            push_char(&mut self.out, ranges.0[0].0);
            return Ok(());
        }
        self.out.push('[');
        for &(a, b) in &ranges.0 {
            push_char(&mut self.out, a);
            if b != a {
                self.out.push('-');
                push_char(&mut self.out, b);
            }
        }
        self.out.push(']');
        Ok(())
    }
}

/// The units a set matches under `i` without `u`: every unit whose
/// Canonicalize is the Canonicalize of a unit of the set (ECMA-262's
/// CharacterSetMatcher, which canonicalizes the input and looks for a member
/// with the same canonical form). A set of ASCII units needs no table: no
/// unit at or above U+0080 canonicalizes to an ASCII unit, so its closure is
/// its ASCII case closure. A set with a non-ASCII unit reads `canon` (the
/// version's table); without one, a refusal.
pub fn ignore_case_closure(set: &Ranges, canon: Option<&[u16]>) -> Result<Ranges, String> {
    if set.intersect(0x80, 0xFFFF).is_empty() {
        let mut v = set.0.clone();
        for &(lo, hi) in &set.0 {
            for c in lo..=hi {
                if (0x41..=0x5A).contains(&c) {
                    v.push((c + 32, c + 32));
                } else if (0x61..=0x7A).contains(&c) {
                    v.push((c - 32, c - 32));
                }
            }
        }
        return Ok(Ranges::from(v));
    }
    let canon = canon.ok_or_else(|| "a non-ASCII character under the i flag (no Canonicalize table for this Unicode version)".to_owned())?;
    // The canonical forms the set holds, then every unit that has one of them.
    let mut held = vec![false; 0x1_0000];
    for &(lo, hi) in &set.intersect(0, 0xFFFF).0 {
        for c in lo..=hi {
            held[usize::from(canon[c as usize])] = true;
        }
    }
    let mut out: Vec<(u32, u32)> = Vec::new();
    for y in 0..=0xFFFF_u32 {
        if held[usize::from(canon[y as usize])] {
            match out.last_mut() {
                Some(r) if r.1 + 1 == y => r.1 = y,
                _ => out.push((y, y)),
            }
        }
    }
    Ok(Ranges::from(out))
}

/// `r` less the ranges of `cut`.
fn split_out(r: (u32, u32), cut: &Ranges) -> Vec<(u32, u32)> {
    let mut out = Vec::new();
    let mut lo = r.0;
    for &(a, b) in &cut.0 {
        if b < lo || a > r.1 {
            continue;
        }
        if a > lo {
            out.push((lo, a - 1));
        }
        lo = b + 1;
    }
    if lo <= r.1 {
        out.push((lo, r.1));
    }
    out
}

/// The pattern for tier 2 when it has `i` without `u`: `regress` folds a
/// unit by Unicode's upper case without JavaScript's rule that keeps a unit
/// at or above U+0080 from matching one below it (`/[^s]/i` would not match
/// U+017F, `/s/i` would), so the pattern is written out without `i` (an
/// ASCII letter `a` as `[aA]`, each set as its closure by the rule above)
/// and handed to it with the other flags. A set is written as its closure
/// under the Canonicalize table (`ignore_case_closure`; a negated set is
/// complemented after it), and a non-ASCII set is refused only when no table
/// is held for the version. A back reference is not written here: it keeps
/// its `i` (`mod.rs` sends it through `subst_gate` and the substituted text),
/// so this function never sees one under `i`; if it is asked, it refuses.
pub fn regress_source_without_i(p: &Parsed, flags: &Flags, canon: Option<&[u16]>) -> Result<String, String> {
    let mut out = String::new();
    print_js(&p.root, &Pr { fold: true, unicode: flags.unicode, canon }, &p.names, &mut out)?;
    Ok(out)
}

/// The pattern written out in ASCII for tier 2: every character as an
/// escape (`\uXXXX` for a unit without `u`, `\u{X}` with it), every
/// quantifier braced, every alternation grouped. `regress` reads a source
/// as code points and has no notion of a pattern of units: an astral
/// character written as itself in a pattern without `u` is two units to
/// JavaScript and one character to it, and a non-ASCII literal (U+FEFF,
/// U+03C2) was measured to be missed on an ASCII text; the escapes say the
/// same thing to both.
pub fn regress_source(p: &Parsed, flags: &Flags) -> String {
    let mut out = String::new();
    print_js(&p.root, &Pr { fold: false, unicode: flags.unicode, canon: None }, &p.names, &mut out).expect("printing without i cannot fail");
    out
}

struct Pr<'a> {
    fold: bool,
    unicode: bool,
    canon: Option<&'a [u16]>,
}

fn js_char(out: &mut String, c: u32, unicode: bool) {
    if unicode {
        let _ = write!(out, "\\u{{{c:X}}}");
    } else {
        let _ = write!(out, "\\u{c:04X}");
    }
}

fn print_js(n: &Node, flags: &Pr<'_>, names: &[(String, u32)], out: &mut String) -> Result<(), String> {
    match n {
        Node::Empty => out.push_str("(?:)"),
        Node::Char(c) => print_set(&Ranges::single(*c), false, flags, out)?,
        Node::Set { set, negated } => print_set(set, *negated, flags, out)?,
        Node::Dot => out.push('.'),
        Node::Alt(v) => {
            out.push_str("(?:");
            for (k, c) in v.iter().enumerate() {
                if k > 0 {
                    out.push('|');
                }
                print_js(c, flags, names, out)?;
            }
            out.push(')');
        }
        Node::Concat(v) => {
            for c in v {
                print_js(c, flags, names, out)?;
            }
        }
        Node::Group(b, i) => {
            match i.and_then(|i| names.iter().find(|(_, k)| *k == i)) {
                Some((name, _)) => {
                    let _ = write!(out, "(?<{name}>");
                }
                None if i.is_some() => out.push('('),
                None => out.push_str("(?:"),
            }
            print_js(b, flags, names, out)?;
            out.push(')');
        }
        Node::Repeat { body, min, max, greedy } => {
            out.push_str("(?:");
            print_js(body, flags, names, out)?;
            out.push(')');
            match max {
                None => {
                    let _ = write!(out, "{{{min},}}");
                }
                Some(m) => {
                    let _ = write!(out, "{{{min},{m}}}");
                }
            }
            if !greedy {
                out.push('?');
            }
        }
        Node::Start => out.push('^'),
        Node::End => out.push('$'),
        Node::WordBoundary => out.push_str("\\b"),
        Node::NotWordBoundary => out.push_str("\\B"),
        Node::Look { behind, negative, body } => {
            out.push_str(match (behind, negative) {
                (false, false) => "(?=",
                (false, true) => "(?!",
                (true, false) => "(?<=",
                (true, true) => "(?<!",
            });
            print_js(body, flags, names, out)?;
            out.push(')');
        }
        Node::BackRef(i) if !flags.fold => {
            let _ = write!(out, "\\{i}");
        }
        Node::NamedBackRef(name) if !flags.fold => {
            let _ = write!(out, "\\k<{name}>");
        }
        Node::BackRef(_) | Node::NamedBackRef(_) => return Err("a back reference under the i flag".into()),
    }
    Ok(())
}

fn print_set(set: &Ranges, negated: bool, flags: &Pr<'_>, out: &mut String) -> Result<(), String> {
    let set = if flags.fold { ignore_case_closure(set, flags.canon)? } else { set.clone() };
    if flags.unicode {
        print_class(&set.0, negated, true, out);
        return Ok(());
    }
    // `regress` reads a lead surrogate escape followed by `\u` as the start
    // of a pair even without `u`, and when the second is no trail it drops
    // the `\u` it read (`[\uD800\u005D-\u017F]` loses the range). So each
    // range of lead surrogates stands in a class of its own, where `]` or `-`
    // follows it, and the set is their alternation; a negated set is one
    // unit that none of them matches.
    let leads = set.intersect(0xD800, 0xDBFF);
    if leads.is_empty() {
        print_class(&set.0, negated, false, out);
        return Ok(());
    }
    let rest: Vec<(u32, u32)> = set.0.iter().flat_map(|&r| split_out(r, &Ranges(vec![(0xD800, 0xDBFF)]))).collect();
    out.push_str(if negated { "(?:(?!" } else { "(?:" });
    let mut first = true;
    if !rest.is_empty() {
        print_class(&rest, false, false, out);
        first = false;
    }
    for &l in &leads.0 {
        if !first {
            out.push('|');
        }
        first = false;
        print_class(&[l], false, false, out);
    }
    out.push_str(if negated { ")[^])" } else { ")" });
    Ok(())
}

fn print_class(ranges: &[(u32, u32)], negated: bool, unicode: bool, out: &mut String) {
    out.push('[');
    if negated {
        out.push('^');
    }
    for &(a, b) in ranges {
        js_char(out, a, unicode);
        if b != a {
            out.push('-');
            js_char(out, b, unicode);
        }
    }
    out.push(']');
}

/// The pattern holds `\B` (outside a class).
pub fn has_not_word_boundary(n: &Node) -> bool {
    match n {
        Node::NotWordBoundary => true,
        Node::Alt(v) | Node::Concat(v) => v.iter().any(has_not_word_boundary),
        Node::Group(b, _) | Node::Repeat { body: b, .. } | Node::Look { body: b, .. } => has_not_word_boundary(b),
        _ => false,
    }
}

/// The shapes on which `regress` misses V8's match: a lazy quantifier inside
/// a quantifier inside a braced one (`{n}`, `{n,}`, `{n,m}`); and a braced
/// quantifier holding a choice (an alternation, a count that is not fixed)
/// inside a quantifier that repeats (`/(a((..|)\s{2}){1})*\B/` matches
/// `a␣␣` at 0 of `a␣␣␣␣a` in V8, the empty string at 2 in `regress`); a braced
/// quantifier holding a quantifier that holds one whose count is not fixed
/// (`/-((\s{2,3})+.){2}/` and `/-(?:(?:\s+)+.){2}/` on `-␣␣␣␣␣h`: V8 matches
/// it whole, `regress` not; found by the fuzz under Node 24 and the same
/// under 12.4); and a
/// lazy quantifier inside a quantifier inside a repeating one
/// (`/((({{É*?)?)*)\b/` on `{{É{{f`: group 2 is `{{É` in V8, `{{É{{` in
/// `regress`).
/// `/(?:(?:x??.){2}){2}a/` matches `yxbcda` at 0 in V8 and at 1 in
/// `regress`; the fuzz found it, and 33 of 336 combinations of such loops
/// (`??`, `*?`, `{0,1}?` in `{1}`, `{2}`, `{1,2}` in `{2}`, `{3}`, `{2,}`,
/// `{2,3}`, `{1,2}`) differ. The rule is wider than the combinations found.
pub fn regress_nested_lazy_hazard(n: &Node) -> bool {
    fn braced(min: u32, max: Option<u32>) -> bool {
        !matches!((min, max), (0, None) | (1, None) | (0, Some(1)))
    }
    fn has_lazy(n: &Node) -> bool {
        match n {
            Node::Repeat { body, greedy, .. } => !greedy || has_lazy(body),
            Node::Alt(v) | Node::Concat(v) => v.iter().any(has_lazy),
            Node::Group(b, _) | Node::Look { body: b, .. } => has_lazy(b),
            _ => false,
        }
    }
    /// A quantifier holding one whose count is not fixed, anywhere in `n`.
    fn loop_with_variable_loop(n: &Node) -> bool {
        fn has_variable(n: &Node) -> bool {
            match n {
                Node::Repeat { body, min, max, .. } => Some(*min) != *max || has_variable(body),
                Node::Alt(v) | Node::Concat(v) => v.iter().any(has_variable),
                Node::Group(b, _) | Node::Look { body: b, .. } => has_variable(b),
                _ => false,
            }
        }
        match n {
            Node::Repeat { body, .. } => has_variable(body) || loop_with_variable_loop(body),
            Node::Alt(v) | Node::Concat(v) => v.iter().any(loop_with_variable_loop),
            Node::Group(b, _) | Node::Look { body: b, .. } => loop_with_variable_loop(b),
            _ => false,
        }
    }
    /// A quantifier holding a lazy one, anywhere in `n`.
    fn loop_with_lazy(n: &Node) -> bool {
        match n {
            Node::Repeat { body, .. } => has_lazy(body) || loop_with_lazy(body),
            Node::Alt(v) | Node::Concat(v) => v.iter().any(loop_with_lazy),
            Node::Group(b, _) | Node::Look { body: b, .. } => loop_with_lazy(b),
            _ => false,
        }
    }
    /// A point backtracking can come back to: an alternation, or a
    /// quantifier whose count is not fixed.
    fn has_choice(n: &Node) -> bool {
        match n {
            Node::Alt(v) => v.len() > 1 || v.iter().any(has_choice),
            Node::Repeat { body, min, max, .. } => Some(*min) != *max || has_choice(body),
            Node::Concat(v) => v.iter().any(has_choice),
            Node::Group(b, _) | Node::Look { body: b, .. } => has_choice(b),
            _ => false,
        }
    }
    /// A braced quantifier with a choice inside, anywhere in `n`.
    fn braced_with_choice(n: &Node) -> bool {
        match n {
            Node::Repeat { body, min, max, .. } => (braced(*min, *max) && has_choice(body)) || braced_with_choice(body),
            Node::Alt(v) | Node::Concat(v) => v.iter().any(braced_with_choice),
            Node::Group(b, _) | Node::Look { body: b, .. } => braced_with_choice(b),
            _ => false,
        }
    }
    match n {
        Node::Repeat { body, min, max, .. } => {
            (braced(*min, *max) && (loop_with_lazy(body) || loop_with_variable_loop(body)))
                || (max.is_none_or(|m| m > 1) && (braced_with_choice(body) || loop_with_lazy(body)))
                || regress_nested_lazy_hazard(body)
        }
        Node::Alt(v) | Node::Concat(v) => v.iter().any(regress_nested_lazy_hazard),
        Node::Group(b, _) | Node::Look { body: b, .. } => regress_nested_lazy_hazard(b),
        _ => false,
    }
}

/// A back reference inside the group it names (`(\1*?.)`): it matches the
/// empty string in V8 (the group has not ended), and `regress` was measured
/// to read it otherwise when it is quantified (`/(\1*?.)É/` on ` xÉ`:
/// V8 matches `xÉ` at 1, `regress` ` xÉ` at 0).
pub fn self_reference(p: &Parsed) -> bool {
    fn walk(n: &Node, open: &mut Vec<u32>, names: &[(String, u32)]) -> bool {
        match n {
            Node::BackRef(i) => open.contains(i),
            Node::NamedBackRef(name) => names.iter().any(|(k, i)| k == name && open.contains(i)),
            Node::Group(b, Some(i)) => {
                open.push(*i);
                let r = walk(b, open, names);
                open.pop();
                r
            }
            Node::Group(b, None) | Node::Repeat { body: b, .. } | Node::Look { body: b, .. } => walk(b, open, names),
            Node::Alt(v) | Node::Concat(v) => v.iter().any(|c| walk(c, open, names)),
            _ => false,
        }
    }
    walk(&p.root, &mut Vec::new(), &p.names)
}

/// The pattern holds a lookahead or a lookbehind.
pub fn has_lookaround(n: &Node) -> bool {
    match n {
        Node::Look { .. } => true,
        Node::Alt(v) | Node::Concat(v) => v.iter().any(has_lookaround),
        Node::Group(b, _) | Node::Repeat { body: b, .. } => has_lookaround(b),
        _ => false,
    }
}

/// A positive lookahead anywhere inside the body of a quantifier (any
/// count, at any depth): V8 12.4's two engines can answer such a pattern
/// differently. Its bytecode interpreter runs a pattern's first executions
/// and its compiled code the later ones: `/(?:(?=a)ax)+\t /` on `axax\t `
/// matches at 0, then at 2; `/(?:(?=a)ax){0,5}\t /` at 0, then at 4;
/// `/((?=a)ax){0,5}\t /y` matches, then not at all. The reference's answer
/// then depends on how often the pattern has run, so no tier is exact.
/// Bounded counts and nesting changed too, so the rule takes every
/// quantifier rather than the cases measured; the layer has no positive
/// lookahead inside a quantifier, so it refuses none of the layer's patterns.
pub fn v8_engines_disagree(n: &Node) -> bool {
    fn has_positive_lookahead(n: &Node) -> bool {
        match n {
            Node::Look { behind: false, negative: false, .. } => true,
            Node::Look { body, .. } | Node::Group(body, _) | Node::Repeat { body, .. } => has_positive_lookahead(body),
            Node::Alt(v) | Node::Concat(v) => v.iter().any(has_positive_lookahead),
            _ => false,
        }
    }
    match n {
        Node::Repeat { body, .. } => has_positive_lookahead(body),
        Node::Alt(v) | Node::Concat(v) => v.iter().any(v8_engines_disagree),
        Node::Group(b, _) | Node::Look { body: b, .. } => v8_engines_disagree(b),
        _ => false,
    }
}

/// The private-use block the substitutes of the culprits come from
/// (`JsText::units16_subst`). A pattern under `i` with a back reference names
/// no unit of it (`subst_gate`): every unit of the block is alike to the
/// pattern and to `regress`, since each is its own match class in both.
pub const SUBST_BLOCK: (u32, u32) = (0xE000, 0xF8FF);

/// The pattern holds a back reference.
pub fn has_back_reference(n: &Node) -> bool {
    match n {
        Node::BackRef(_) | Node::NamedBackRef(_) => true,
        Node::Alt(v) | Node::Concat(v) => v.iter().any(has_back_reference),
        Node::Group(b, _) | Node::Repeat { body: b, .. } | Node::Look { body: b, .. } => has_back_reference(b),
        _ => false,
    }
}

/// Whether a pattern with a back reference under `i` (without `u`) is read by
/// `regress` with its `i` on the text with the culprits replaced (see
/// `JsText::units16_subst`). `culprits`: the version's culprits (`jsunicode`).
/// The gate is conservative. Every disagreeing pair of the measurement holds a
/// culprit, so a unit that is no culprit is read as V8 reads it; but how
/// `regress` closes a class over a culprit was not measured, so a set holding a
/// culprit is accepted only when it holds every unit (exact on every text, whatever
/// the closure). A set holding part of the block, or the block without every
/// culprit, is refused too. A literal is a set of one unit, so the same rules
/// cover it.
pub fn subst_gate(p: &Parsed, culprits: &[u16]) -> Result<(), String> {
    fn contains(set: &Ranges, x: u32) -> bool {
        set.0.iter().any(|&(a, b)| a <= x && x <= b)
    }
    fn check(set: &Ranges, culprits: &[u16]) -> Result<(), String> {
        let (lo, hi) = SUBST_BLOCK;
        let block = Ranges(vec![(lo, hi)]);
        let held = set.intersect(lo, hi);
        let holds_block = !held.is_empty();
        if holds_block && held != block {
            return Err("a set holding part of U+E000..U+F8FF (the substitutes of the culprits)".into());
        }
        let full = set.0 == [(0, 0xFFFF)];
        if culprits.iter().any(|&d| contains(set, u32::from(d))) && !full {
            return Err("a set holding a culprit (U+0131, U+017F, …) and not every unit".into());
        }
        if holds_block && !culprits.iter().all(|&d| contains(set, u32::from(d))) {
            return Err("a set holding the private-use block but not every culprit".into());
        }
        Ok(())
    }
    fn walk(n: &Node, culprits: &[u16]) -> Result<(), String> {
        match n {
            Node::Char(c) => check(&Ranges::single(*c), culprits),
            Node::Set { set, .. } => check(set, culprits),
            Node::Alt(v) | Node::Concat(v) => v.iter().try_for_each(|c| walk(c, culprits)),
            Node::Group(b, _) | Node::Repeat { body: b, .. } | Node::Look { body: b, .. } => walk(b, culprits),
            _ => Ok(()),
        }
    }
    walk(&p.root, culprits)
}
