//! A JavaScript regular expression's source, read as V8 reads it: the
//! grammar of ECMAScript's `Pattern` with Annex B's web extensions when the
//! pattern has no `u` (or `v`) flag, the strict grammar with it.
//!
//! Without `u` the pattern is a sequence of UTF-16 code units (an astral
//! character written as itself is two units, and a quantifier after it
//! applies to the second); with `u` it is a sequence of code points.
//!
//! The parser answers a tree, a syntax error (where V8 throws), or
//! "unsupported" for what it does not read (a `\p{…}`, a group name outside
//! ASCII, the `v` flag): the caller then hands the pattern to the ECMAScript
//! engine, which decides.

/// A set of characters (code units without `u`, code points with it) as
/// sorted, disjoint, non-adjacent inclusive ranges.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct Ranges(pub Vec<(u32, u32)>);

impl Ranges {
    pub fn from(mut v: Vec<(u32, u32)>) -> Ranges {
        v.sort_unstable();
        let mut out: Vec<(u32, u32)> = Vec::with_capacity(v.len());
        for (lo, hi) in v {
            if let Some(last) = out.last_mut() {
                if lo <= last.1.saturating_add(1) {
                    last.1 = last.1.max(hi);
                    continue;
                }
            }
            out.push((lo, hi));
        }
        Ranges(out)
    }

    pub fn single(c: u32) -> Ranges {
        Ranges(vec![(c, c)])
    }

    /// The complement within `[0, max]`.
    pub fn complement(&self, max: u32) -> Ranges {
        let mut out = Vec::new();
        let mut next = 0u32;
        for &(lo, hi) in &self.0 {
            if lo > next {
                out.push((next, lo - 1));
            }
            next = hi.saturating_add(1);
        }
        if next <= max {
            out.push((next, max));
        }
        Ranges(out)
    }

    pub fn union(&self, other: &Ranges) -> Ranges {
        let mut v = self.0.clone();
        v.extend_from_slice(&other.0);
        Ranges::from(v)
    }

    pub fn intersect(&self, lo: u32, hi: u32) -> Ranges {
        Ranges(self.0.iter().filter_map(|&(a, b)| if b < lo || a > hi { None } else { Some((a.max(lo), b.min(hi))) }).collect())
    }

    pub fn contains(&self, c: u32) -> bool {
        let k = self.0.partition_point(|&(_, hi)| hi < c);
        self.0.get(k).is_some_and(|&(lo, _)| lo <= c)
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

/// `\d`, `\w`, `\s` as JavaScript defines them (without `u`+`i`, the only
/// case where `\w` grows).
pub fn digit_ranges() -> Ranges {
    Ranges(vec![(0x30, 0x39)])
}
pub fn word_ranges() -> Ranges {
    Ranges(vec![(0x30, 0x39), (0x41, 0x5A), (0x5F, 0x5F), (0x61, 0x7A)])
}
/// `\w` under `u` and `i`: the characters whose simple case folding is an
/// ASCII word character join it, U+017F and U+212A (computed in Node over
/// every code point: `__tests__/kernel-jsre.test.ts`).
pub fn word_ranges_unicode_ignore_case() -> Ranges {
    Ranges(vec![(0x30, 0x39), (0x41, 0x5A), (0x5F, 0x5F), (0x61, 0x7A), (0x17F, 0x17F), (0x212A, 0x212A)])
}
/// JavaScript's WhiteSpace and LineTerminator (`\s`): computed in Node over
/// every code point, `/\s/u` (the kernel test `space_set_is_javascripts`
/// holds it to `jstext::is_space`).
pub fn space_ranges() -> Ranges {
    Ranges(vec![
        (0x09, 0x0D),
        (0x20, 0x20),
        (0xA0, 0xA0),
        (0x1680, 0x1680),
        (0x2000, 0x200A),
        (0x2028, 0x2029),
        (0x202F, 0x202F),
        (0x205F, 0x205F),
        (0x3000, 0x3000),
        (0xFEFF, 0xFEFF),
    ])
}

#[derive(Clone, Debug, PartialEq)]
pub enum Node {
    Empty,
    /// One code unit (no `u`) or code point (`u`).
    Char(u32),
    /// A class, a class escape (`\d` …), as the set it matches; `negated`
    /// for `[^…]` and `\D` `\S` `\W` (the set is then what it does NOT match).
    Set { set: Ranges, negated: bool },
    /// `.`
    Dot,
    Alt(Vec<Node>),
    Concat(Vec<Node>),
    /// A group: `Some(index)` for a capturing one (1-based).
    Group(Box<Node>, Option<u32>),
    Repeat { body: Box<Node>, min: u32, max: Option<u32>, greedy: bool },
    /// `^`
    Start,
    /// `$`
    End,
    /// `\b`
    WordBoundary,
    /// `\B`
    NotWordBoundary,
    Look { behind: bool, negative: bool, body: Box<Node> },
    BackRef(u32),
    NamedBackRef(String),
}

#[derive(Clone, Debug, PartialEq)]
pub enum ParseError {
    /// V8 throws a SyntaxError on this source.
    Syntax(String),
    /// The parser does not read this (the ECMAScript engine decides).
    Unsupported(String),
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Flags {
    pub global: bool,
    pub ignore_case: bool,
    pub multiline: bool,
    pub dot_all: bool,
    pub unicode: bool,
    pub unicode_sets: bool,
    pub sticky: bool,
    pub has_indices: bool,
}

impl Flags {
    /// The flags string, as `new RegExp(source, flags)` reads it: an unknown
    /// or repeated flag, or `u` with `v`, is a SyntaxError.
    pub fn parse(s: &str) -> Result<Flags, ParseError> {
        let mut f = Flags::default();
        for c in s.chars() {
            let slot = match c {
                'g' => &mut f.global,
                'i' => &mut f.ignore_case,
                'm' => &mut f.multiline,
                's' => &mut f.dot_all,
                'u' => &mut f.unicode,
                'v' => &mut f.unicode_sets,
                'y' => &mut f.sticky,
                'd' => &mut f.has_indices,
                _ => return Err(ParseError::Syntax(format!("Invalid flags supplied to RegExp constructor '{s}'"))),
            };
            if *slot {
                return Err(ParseError::Syntax(format!("Invalid flags supplied to RegExp constructor '{s}'")));
            }
            *slot = true;
        }
        if f.unicode && f.unicode_sets {
            return Err(ParseError::Syntax(format!("Invalid flags supplied to RegExp constructor '{s}'")));
        }
        Ok(f)
    }

    /// `u` or `v`: the pattern and the text are read as code points.
    pub fn unicode_mode(&self) -> bool {
        self.unicode || self.unicode_sets
    }
}

#[derive(Clone, Debug)]
pub struct Parsed {
    pub root: Node,
    /// How many capturing groups.
    pub groups: u32,
    /// Each named group's name and index, in the source's order.
    pub names: Vec<(String, u32)>,
    /// Under `u`, a numeric reference to a group not opened yet directly
    /// before a raw astral character: V8 reads that character as its trail
    /// unit alone (measured: `/\1😀()/u` matches `\ude00`, not `a😀`).
    pub v8_reads_half_a_pair: bool,
}

/// The largest character of the mode.
pub fn max_char(unicode: bool) -> u32 {
    if unicode {
        0x10FFFF
    } else {
        0xFFFF
    }
}

/// The pattern read with the running Unicode version's property tables
/// (`jsunicode::runtime`): a `\p{…}` of a property they do not hold, or with
/// no version handed over, leaves the pattern unread (no exact tier).
pub fn parse(source: &str, flags: &Flags) -> Result<Parsed, ParseError> {
    let modern = super::engine::runtime_profile().is_some_and(|p| p.modifiers_and_duplicate_names);
    parse_with(source, flags, crate::jsunicode::runtime(), modern)
}

/// The pattern read with one version's tables (None: none held).
///
/// `modern`: the V8 reads modifier groups and a group name used in different
/// alternatives (13.6); the kernel then leaves such a pattern unread (no
/// exact tier) where V8 12.4 throws a SyntaxError.
pub fn parse_with(source: &str, flags: &Flags, tables: Option<&crate::jsunicode::Tables>, modern: bool) -> Result<Parsed, ParseError> {
    if flags.unicode_sets {
        return Err(ParseError::Unsupported("the v flag".into()));
    }
    let u = flags.unicode;
    let chars: Vec<u32> = if u { source.chars().map(u32::from).collect() } else { source.encode_utf16().map(u32::from).collect() };
    let (groups, has_names) = scan_captures(&chars);
    let mut p = Parser { s: &chars, i: 0, u, ignore_case: flags.ignore_case, groups, has_names, next_group: 0, names: Vec::new(), property: false, half_pair: false, tables, modern };
    let root = p.disjunction()?;
    if p.i < p.s.len() {
        // Only an unmatched `)` stops a disjunction before the end.
        return Err(ParseError::Syntax("Unmatched ')'".into()));
    }
    // V8 12.4: a name used twice is a SyntaxError. ES2025 allows it in
    // different alternatives and V8 13.6 reads that; under its profile every
    // pattern with a repeated name is refused, wherever the names stand.
    for (name, _) in &p.names {
        if p.names.iter().filter(|(n, _)| n == name).count() > 1 {
            if modern {
                return Err(ParseError::Unsupported("a group name used twice (read by this V8; not by the kernel)".into()));
            }
            return Err(ParseError::Syntax("Duplicate capture group name".into()));
        }
    }
    let names = p.names.clone();
    let v8_reads_half_a_pair = p.half_pair;
    // A `\k<name>` must name a group.
    check_named_refs(&root, &names)?;
    if p.property {
        return Err(ParseError::Unsupported("a Unicode property escape".into()));
    }
    Ok(Parsed { root, groups, names, v8_reads_half_a_pair })
}

fn check_named_refs(n: &Node, names: &[(String, u32)]) -> Result<(), ParseError> {
    match n {
        Node::NamedBackRef(name) => {
            if names.iter().any(|(k, _)| k == name) {
                Ok(())
            } else {
                Err(ParseError::Syntax("Invalid named capture referenced".into()))
            }
        }
        Node::Alt(v) | Node::Concat(v) => v.iter().try_for_each(|c| check_named_refs(c, names)),
        Node::Group(b, _) | Node::Repeat { body: b, .. } | Node::Look { body: b, .. } => check_named_refs(b, names),
        _ => Ok(()),
    }
}

/// V8's pre-scan: how many capturing groups, and whether any is named
/// (which makes `\k` a named reference in the whole pattern). Escapes and
/// classes are skipped.
fn scan_captures(s: &[u32]) -> (u32, bool) {
    let mut n = 0u32;
    let mut named = false;
    let mut i = 0;
    let mut in_class = false;
    while i < s.len() {
        let c = s[i];
        if c == '\\' as u32 {
            i += 2;
            continue;
        }
        if in_class {
            if c == ']' as u32 {
                in_class = false;
            }
        } else if c == '[' as u32 {
            in_class = true;
        } else if c == '(' as u32 {
            if s.get(i + 1) != Some(&('?' as u32)) {
                n += 1;
            } else if s.get(i + 2) == Some(&('<' as u32)) && !matches!(s.get(i + 3).copied(), Some(c) if c == '=' as u32 || c == '!' as u32) {
                n += 1;
                named = true;
            }
        }
        i += 1;
    }
    (n, named)
}

struct Parser<'a> {
    /// A `\p{…}` the tables do not hold was read.
    property: bool,
    /// A forward reference directly before a raw astral character (u).
    half_pair: bool,
    /// The running Unicode version's tables.
    tables: Option<&'a crate::jsunicode::Tables>,
    /// The V8 reads modifier groups and repeated group names (13.6).
    modern: bool,
    s: &'a [u32],
    i: usize,
    u: bool,
    ignore_case: bool,
    groups: u32,
    has_names: bool,
    next_group: u32,
    names: Vec<(String, u32)>,
}

fn is(c: Option<u32>, ch: char) -> bool {
    c == Some(ch as u32)
}

fn hex_val(c: u32) -> Option<u32> {
    char::from_u32(c).and_then(|c| c.to_digit(16))
}

fn syntax<T>(m: &str) -> Result<T, ParseError> {
    Err(ParseError::Syntax(m.into()))
}

/// What a class atom is: one character, or a set (a class escape).
enum ClassAtom {
    Char(u32),
    Set(Ranges),
}

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<u32> {
        self.s.get(self.i).copied()
    }
    fn peek_at(&self, k: usize) -> Option<u32> {
        self.s.get(self.i + k).copied()
    }
    fn eat(&mut self, ch: char) -> bool {
        if is(self.peek(), ch) {
            self.i += 1;
            true
        } else {
            false
        }
    }

    fn word(&self) -> Ranges {
        if self.u && self.ignore_case {
            word_ranges_unicode_ignore_case()
        } else {
            word_ranges()
        }
    }

    fn disjunction(&mut self) -> Result<Node, ParseError> {
        let mut alts = vec![self.alternative()?];
        while self.eat('|') {
            alts.push(self.alternative()?);
        }
        Ok(if alts.len() == 1 { alts.pop().unwrap() } else { Node::Alt(alts) })
    }

    fn alternative(&mut self) -> Result<Node, ParseError> {
        let mut terms = Vec::new();
        while let Some(c) = self.peek() {
            if c == '|' as u32 || c == ')' as u32 {
                break;
            }
            terms.push(self.term()?);
        }
        Ok(match terms.len() {
            0 => Node::Empty,
            1 => terms.pop().unwrap(),
            _ => Node::Concat(terms),
        })
    }

    /// A braced quantifier at `self.i` (`{n}`, `{n,}`, `{n,m}`): its bounds
    /// and length, or None when the text there is not one.
    fn braced(&self) -> Option<(u32, Option<u32>, usize)> {
        let s = self.s;
        let mut j = self.i;
        if !is(s.get(j).copied(), '{') {
            return None;
        }
        j += 1;
        let read = |j: &mut usize| -> Option<u32> {
            let start = *j;
            let mut v: u64 = 0;
            while let Some(&c) = s.get(*j) {
                if !(0x30..=0x39).contains(&c) {
                    break;
                }
                v = (v * 10 + u64::from(c - 0x30)).min(u64::from(u32::MAX));
                *j += 1;
            }
            if *j == start {
                None
            } else {
                Some(v as u32)
            }
        };
        let min = read(&mut j)?;
        let max;
        if is(s.get(j).copied(), ',') {
            j += 1;
            if is(s.get(j).copied(), '}') {
                max = None;
            } else {
                max = Some(read(&mut j)?);
            }
        } else {
            max = Some(min);
        }
        if !is(s.get(j).copied(), '}') {
            return None;
        }
        Some((min, max, j + 1 - self.i))
    }

    fn term(&mut self) -> Result<Node, ParseError> {
        let c = self.peek().unwrap();
        // Assertions.
        let (atom, quantifiable) = match char::from_u32(c).unwrap_or('\0') {
            '^' => {
                self.i += 1;
                (Node::Start, false)
            }
            '$' => {
                self.i += 1;
                (Node::End, false)
            }
            '\\' if is(self.peek_at(1), 'b') => {
                self.i += 2;
                (Node::WordBoundary, false)
            }
            '\\' if is(self.peek_at(1), 'B') => {
                self.i += 2;
                (Node::NotWordBoundary, false)
            }
            '(' => self.group()?,
            '.' => {
                self.i += 1;
                (Node::Dot, true)
            }
            '[' => (self.class()?, true),
            '\\' => (self.atom_escape()?, true),
            '*' | '+' | '?' => return syntax("Nothing to repeat"),
            '{' => {
                if self.u {
                    return syntax(if self.braced().is_some() { "Nothing to repeat" } else { "Lone quantifier brackets" });
                }
                if self.braced().is_some() {
                    return syntax("Nothing to repeat");
                }
                self.i += 1;
                (Node::Char(c), true)
            }
            '}' | ']' => {
                if self.u {
                    return syntax("Lone quantifier brackets");
                }
                self.i += 1;
                (Node::Char(c), true)
            }
            _ => {
                self.i += 1;
                (Node::Char(c), true)
            }
        };
        // A quantifier.
        let q = match self.peek().and_then(char::from_u32) {
            Some('*') => Some((0, None, 1)),
            Some('+') => Some((1, None, 1)),
            Some('?') => Some((0, Some(1), 1)),
            Some('{') => match self.braced() {
                Some(b) => Some(b),
                None => {
                    if self.u {
                        return syntax("Incomplete quantifier");
                    }
                    None
                }
            },
            _ => None,
        };
        let Some((min, max, len)) = q else { return Ok(atom) };
        if !quantifiable {
            return syntax(if matches!(atom, Node::Look { behind: true, .. }) { "Invalid quantifier" } else { "Nothing to repeat" });
        }
        if let Some(m) = max {
            if m < min {
                return syntax("numbers out of order in {} quantifier");
            }
        }
        self.i += len;
        let greedy = !self.eat('?');
        Ok(Node::Repeat { body: Box::new(atom), min, max, greedy })
    }

    fn group(&mut self) -> Result<(Node, bool), ParseError> {
        self.i += 1; // (
        if self.eat('?') {
            let c = self.peek().and_then(char::from_u32);
            match c {
                Some(':') => {
                    self.i += 1;
                    let body = self.disjunction()?;
                    self.close()?;
                    Ok((Node::Group(Box::new(body), None), true))
                }
                Some('=') | Some('!') => {
                    self.i += 1;
                    let body = self.disjunction()?;
                    self.close()?;
                    // Annex B: a lookahead is quantifiable without `u`.
                    Ok((Node::Look { behind: false, negative: c == Some('!'), body: Box::new(body) }, !self.u))
                }
                Some('<') if matches!(self.peek_at(1).and_then(char::from_u32), Some('=') | Some('!')) => {
                    let negative = is(self.peek_at(1), '!');
                    self.i += 2;
                    let body = self.disjunction()?;
                    self.close()?;
                    Ok((Node::Look { behind: true, negative, body: Box::new(body) }, false))
                }
                Some('<') => {
                    self.i += 1;
                    let name = self.group_name()?;
                    self.next_group += 1;
                    let index = self.next_group;
                    self.names.push((name, index));
                    let body = self.disjunction()?;
                    self.close()?;
                    Ok((Node::Group(Box::new(body), Some(index)), true))
                }
                Some('i') | Some('m') | Some('s') | Some('-') if self.modern => {
                    // A modifier group: V8 13.6 reads it (or throws on a
                    // repeated flag); the kernel does not read it.
                    Err(ParseError::Unsupported("a modifier group (read by this V8; not by the kernel)".into()))
                }
                _ => syntax("Invalid group"),
            }
        } else {
            self.next_group += 1;
            let index = self.next_group;
            let body = self.disjunction()?;
            self.close()?;
            Ok((Node::Group(Box::new(body), Some(index)), true))
        }
    }

    fn close(&mut self) -> Result<(), ParseError> {
        if self.eat(')') {
            Ok(())
        } else {
            syntax("Unterminated group")
        }
    }

    /// `name>` after `(?<` or `\k<`: ASCII identifier names only.
    fn group_name(&mut self) -> Result<String, ParseError> {
        let mut name = String::new();
        loop {
            match self.peek() {
                Some(c) if c == '>' as u32 => {
                    self.i += 1;
                    break;
                }
                Some(c) if (c as u8 as u32 == c) && ((c as u8).is_ascii_alphabetic() || c == '_' as u32 || c == '$' as u32 || (!name.is_empty() && (c as u8).is_ascii_digit())) => {
                    name.push(c as u8 as char);
                    self.i += 1;
                }
                Some(c) if c >= 0x80 || c == '\\' as u32 => return Err(ParseError::Unsupported("a group name outside ASCII or with an escape".into())),
                _ => return syntax("Invalid capture group name"),
            }
        }
        if name.is_empty() {
            return syntax("Invalid capture group name");
        }
        Ok(name)
    }

    /// After `\` outside a class.
    fn atom_escape(&mut self) -> Result<Node, ParseError> {
        self.i += 1; // backslash
        let Some(c) = self.peek() else { return syntax("\\ at end of pattern") };
        let ch = char::from_u32(c).unwrap_or('\0');
        match ch {
            '1'..='9' => {
                // A decimal escape: a back reference when it names a group.
                let start = self.i;
                let mut n: u64 = 0;
                while let Some(d) = self.peek().filter(|d| (0x30..=0x39).contains(d)) {
                    n = (n * 10 + u64::from(d - 0x30)).min(u64::from(u32::MAX));
                    self.i += 1;
                }
                if n <= u64::from(self.groups) {
                    // V8 (u, v): at a reference to a group not opened yet, its
                    // parser scans ahead to count the groups and resets to a
                    // position that, after a raw astral character, is that
                    // character's trail unit: `/\1😀()/u` is read as `\1` and a
                    // lone trail surrogate. Remembered; the pattern then has no
                    // exact tier (`Parsed::v8_reads_half_a_pair`).
                    if self.u && n > u64::from(self.next_group) && self.peek().is_some_and(|c| c > 0xFFFF) {
                        self.half_pair = true;
                    }
                    return Ok(Node::BackRef(n as u32));
                }
                if self.u {
                    return syntax("Invalid escape");
                }
                self.i = start;
                if ch == '8' || ch == '9' {
                    self.i += 1;
                    return Ok(Node::Char(c));
                }
                Ok(Node::Char(self.legacy_octal()))
            }
            '0' => {
                if self.peek_at(1).is_some_and(|d| (0x30..=0x39).contains(&d)) {
                    if self.u {
                        return syntax("Invalid decimal escape");
                    }
                    return Ok(Node::Char(self.legacy_octal()));
                }
                self.i += 1;
                Ok(Node::Char(0))
            }
            'k' => {
                if self.u || self.has_names {
                    self.i += 1;
                    if !self.eat('<') {
                        return syntax("Invalid named reference");
                    }
                    let name = self.group_name().map_err(|e| match e {
                        ParseError::Syntax(_) => ParseError::Syntax("Invalid named reference".into()),
                        other => other,
                    })?;
                    return Ok(Node::NamedBackRef(name));
                }
                self.i += 1;
                Ok(Node::Char(c))
            }
            'p' | 'P' if self.u => Ok(Node::Set { set: self.property()?, negated: false }),
            _ => match self.class_escape_common(false)? {
                ClassAtom::Char(v) => Ok(Node::Char(v)),
                ClassAtom::Set(set) => Ok(Node::Set { set, negated: false }),
            },
        }
    }

    /// `\p{…}` / `\P{…}` under `u`, at the `p`: the property's set in the
    /// running version's tables (`\P`: its complement over every code point,
    /// surrogates included), or, for a property they do not hold (or no
    /// tables), an empty set and the pattern marked unread, the rest still
    /// read for V8's syntax errors.
    fn property(&mut self) -> Result<Ranges, ParseError> {
        let negated = is(self.peek(), 'P');
        self.i += 1;
        if !self.eat('{') {
            return syntax("Invalid property name");
        }
        let start = self.i;
        while let Some(c) = self.peek() {
            if c == '}' as u32 {
                break;
            }
            if !(c < 0x80 && ((c as u8).is_ascii_alphanumeric() || c == '_' as u32 || c == '=' as u32)) {
                return syntax("Invalid property name");
            }
            self.i += 1;
        }
        let name: String = self.s[start..self.i].iter().map(|&c| c as u8 as char).collect();
        if self.i == start || !self.eat('}') {
            return syntax("Invalid property name");
        }
        match self.tables.and_then(|t| t.property(&name)) {
            Some(r) => {
                let set = Ranges(r.to_vec());
                Ok(if negated { set.complement(0x10FFFF) } else { set })
            }
            None => {
                self.property = true;
                Ok(Ranges::default())
            }
        }
    }

    /// Legacy octal (Annex B) at `self.i`, a digit 0-7: up to three digits,
    /// never past 0o377.
    fn legacy_octal(&mut self) -> u32 {
        let d1 = self.peek().unwrap() - 0x30;
        self.i += 1;
        let oct = |c: Option<u32>| c.filter(|c| (0x30..=0x37).contains(c)).map(|c| c - 0x30);
        let Some(d2) = oct(self.peek()) else { return d1 };
        self.i += 1;
        let v = d1 * 8 + d2;
        if d1 <= 3 {
            if let Some(d3) = oct(self.peek()) {
                self.i += 1;
                return v * 8 + d3;
            }
        }
        v
    }

    /// The escapes shared by atoms and classes, at the character after `\`
    /// (decimal escapes, `k`, `b`, `B`, `-` are the caller's).
    fn class_escape_common(&mut self, in_class: bool) -> Result<ClassAtom, ParseError> {
        let c = self.peek().unwrap();
        let ch = char::from_u32(c).unwrap_or('\0');
        self.i += 1;
        let v = match ch {
            'd' => return Ok(ClassAtom::Set(digit_ranges())),
            'D' => return Ok(ClassAtom::Set(digit_ranges().complement(max_char(self.u)))),
            'w' => return Ok(ClassAtom::Set(self.word())),
            'W' => return Ok(ClassAtom::Set(self.word().complement(max_char(self.u)))),
            's' => return Ok(ClassAtom::Set(space_ranges())),
            'S' => return Ok(ClassAtom::Set(space_ranges().complement(max_char(self.u)))),
            'f' => 0x0C,
            'n' => 0x0A,
            'r' => 0x0D,
            't' => 0x09,
            'v' => 0x0B,
            'c' => {
                let next = self.peek();
                match next {
                    Some(l) if (l < 0x80) && (l as u8).is_ascii_alphabetic() => {
                        self.i += 1;
                        l % 32
                    }
                    Some(l) if in_class && !self.u && ((0x30..=0x39).contains(&l) || l == '_' as u32) => {
                        self.i += 1;
                        l % 32
                    }
                    _ => {
                        if self.u {
                            return syntax("Invalid unicode escape");
                        }
                        // Annex B: the backslash is itself, `c` is read next.
                        self.i -= 1;
                        0x5C
                    }
                }
            }
            'x' => {
                match (self.peek().and_then(hex_val), self.peek_at(1).and_then(hex_val)) {
                    (Some(a), Some(b)) => {
                        self.i += 2;
                        a * 16 + b
                    }
                    _ => {
                        if self.u {
                            return syntax("Invalid escape");
                        }
                        c
                    }
                }
            }
            'u' => match self.unicode_escape_body()? {
                Some(v) => v,
                None => {
                    if self.u {
                        return syntax("Invalid Unicode escape");
                    }
                    c
                }
            },
            _ => {
                if self.u {
                    // Strict: only syntax characters and `/` escape themselves.
                    if !"^$\\.*+?()[]{}|/".contains(ch) {
                        return syntax("Invalid escape");
                    }
                }
                c
            }
        };
        Ok(ClassAtom::Char(v))
    }

    /// After `\u`: four hex digits (a surrogate pair of two escapes joins
    /// into one code point under `u`), or `{…}` under `u`. None when the
    /// text there is not one.
    fn unicode_escape_body(&mut self) -> Result<Option<u32>, ParseError> {
        let hex4 = |p: &Parser, at: usize| -> Option<u32> {
            let mut v = 0;
            for k in 0..4 {
                v = v * 16 + hex_val(p.s.get(at + k).copied()?)?;
            }
            Some(v)
        };
        if let Some(v) = hex4(self, self.i) {
            self.i += 4;
            if self.u && (0xD800..=0xDBFF).contains(&v) && is(self.peek(), '\\') && is(self.peek_at(1), 'u') {
                if let Some(t) = hex4(self, self.i + 2) {
                    if (0xDC00..=0xDFFF).contains(&t) {
                        self.i += 6;
                        return Ok(Some(0x10000 + ((v - 0xD800) << 10) + (t - 0xDC00)));
                    }
                }
            }
            return Ok(Some(v));
        }
        if self.u && is(self.peek(), '{') {
            let mut j = self.i + 1;
            let mut v: u64 = 0;
            let start = j;
            while let Some(h) = self.s.get(j).copied().and_then(hex_val) {
                v = (v * 16 + u64::from(h)).min(0x11_0000);
                j += 1;
            }
            if j > start && is(self.s.get(j).copied(), '}') && v <= 0x10FFFF {
                self.i = j + 1;
                return Ok(Some(v as u32));
            }
            return syntax("Invalid Unicode escape");
        }
        Ok(None)
    }

    fn class(&mut self) -> Result<Node, ParseError> {
        self.i += 1; // [
        let negated = self.eat('^');
        let mut items: Vec<(u32, u32)> = Vec::new();
        loop {
            let Some(c) = self.peek() else { return syntax("Unterminated character class") };
            if c == ']' as u32 {
                self.i += 1;
                break;
            }
            let a = self.class_atom()?;
            if is(self.peek(), '-') && !is(self.peek_at(1), ']') && self.peek_at(1).is_some() {
                self.i += 1; // -
                let b = self.class_atom()?;
                match (a, b) {
                    (ClassAtom::Char(x), ClassAtom::Char(y)) => {
                        if x > y {
                            return syntax("Range out of order in character class");
                        }
                        items.push((x, y));
                    }
                    (a, b) => {
                        if self.u {
                            return syntax("Invalid character class");
                        }
                        // Annex B: a class escape beside `-` makes it a `-`.
                        for atom in [a, b] {
                            match atom {
                                ClassAtom::Char(x) => items.push((x, x)),
                                ClassAtom::Set(s) => items.extend(s.0),
                            }
                        }
                        items.push((0x2D, 0x2D));
                    }
                }
            } else {
                match a {
                    ClassAtom::Char(x) => items.push((x, x)),
                    ClassAtom::Set(s) => items.extend(s.0),
                }
            }
        }
        Ok(Node::Set { set: Ranges::from(items), negated })
    }

    fn class_atom(&mut self) -> Result<ClassAtom, ParseError> {
        let c = self.peek().unwrap();
        if c != '\\' as u32 {
            self.i += 1;
            return Ok(ClassAtom::Char(c));
        }
        self.i += 1;
        let Some(e) = self.peek() else { return syntax("\\ at end of pattern") };
        let ch = char::from_u32(e).unwrap_or('\0');
        match ch {
            'b' => {
                self.i += 1;
                Ok(ClassAtom::Char(0x08))
            }
            '-' => {
                self.i += 1;
                Ok(ClassAtom::Char(0x2D))
            }
            '0' if !self.peek_at(1).is_some_and(|d| (0x30..=0x39).contains(&d)) => {
                self.i += 1;
                Ok(ClassAtom::Char(0))
            }
            '0'..='9' => {
                if self.u {
                    return syntax("Invalid class escape");
                }
                if ch == '8' || ch == '9' {
                    self.i += 1;
                    return Ok(ClassAtom::Char(e));
                }
                Ok(ClassAtom::Char(self.legacy_octal()))
            }
            'k' if self.u || self.has_names => syntax("Invalid escape"),
            'B' if self.u => syntax("Invalid class escape"),
            'p' | 'P' if self.u => Ok(ClassAtom::Set(self.property()?)),
            _ => self.class_escape_common(true),
        }
    }
}

impl Node {
    /// The node can match the empty string.
    pub fn nullable(&self) -> bool {
        match self {
            Node::Empty | Node::Start | Node::End | Node::WordBoundary | Node::NotWordBoundary | Node::Look { .. } => true,
            // A back reference matches empty when its group did not take part.
            Node::BackRef(_) | Node::NamedBackRef(_) => true,
            Node::Char(_) | Node::Set { .. } | Node::Dot => false,
            Node::Alt(v) => v.iter().any(Node::nullable),
            Node::Concat(v) => v.iter().all(Node::nullable),
            Node::Group(b, _) => b.nullable(),
            Node::Repeat { body, min, .. } => *min == 0 || body.nullable(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(s: &str, f: &str) -> Result<Parsed, ParseError> {
        parse(s, &Flags::parse(f).unwrap())
    }

    /// Under V8 13.6's profile, modifier groups and a repeated group name are
    /// refused (V8 reads them; the kernel does not), never a SyntaxError.
    #[test]
    fn modern_syntax_is_refused() {
        let m = |s: &str| parse_with(s, &Flags::parse("").unwrap(), None, true);
        for s in ["(?i:a)", "(?-i:a)", "(?i-m:a)", "(?<a>x)|(?<a>y)", "((?<a>x)|(?<a>y))", "(?<a>x)(?<a>y)"] {
            assert!(matches!(m(s), Err(ParseError::Unsupported(_))), "{s}");
            assert!(matches!(parse_with(s, &Flags::parse("").unwrap(), None, false), Err(ParseError::Syntax(_))), "{s}");
        }
    }

    #[test]
    fn annex_b_shapes() {
        assert!(matches!(p("{2}", ""), Err(ParseError::Syntax(_))));
        assert!(matches!(p("a{2,1}", ""), Err(ParseError::Syntax(_))));
        assert!(matches!(p("a**", ""), Err(ParseError::Syntax(_))));
        assert!(matches!(p("^*", ""), Err(ParseError::Syntax(_))));
        assert!(matches!(p("(?<=a)*", ""), Err(ParseError::Syntax(_))));
        // V8 12.4's syntax, not ES2025's: modifiers (`(?i:a)`) are a SyntaxError
        // there. V8 13.6 reads them; under its profile the kernel refuses them
        // (`modern_syntax_is_refused`).
        assert!(matches!(p("(?i:a)", ""), Err(ParseError::Syntax(_))));
        assert!(matches!(p("(?<n>a)\\k", ""), Err(ParseError::Syntax(_))));
        assert!(matches!(p("[z-a]", ""), Err(ParseError::Syntax(_))));
        assert!(p("(?=a)*", "").is_ok());
        assert_eq!(p("{", "").unwrap().root, Node::Char('{' as u32));
        assert_eq!(p("\\c", "").unwrap().root, Node::Concat(vec![Node::Char(0x5C), Node::Char('c' as u32)]));
        assert_eq!(p("(a)\\10", "").unwrap().root, Node::Concat(vec![Node::Group(Box::new(Node::Char('a' as u32)), Some(1)), Node::Char(8)]));
        assert_eq!(p("\\400", "").unwrap().root, Node::Concat(vec![Node::Char(32), Node::Char('0' as u32)]));
        assert_eq!(p("\\8", "").unwrap().root, Node::Char('8' as u32));
        let r = p("[\\d-z]", "").unwrap().root;
        let Node::Set { set, .. } = r else { panic!() };
        assert!(set.contains('-' as u32) && set.contains('5' as u32) && set.contains('z' as u32) && !set.contains('y' as u32));
    }
}
