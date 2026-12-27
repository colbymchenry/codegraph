//! Pascal's `preParse`: `preParsePascal` (languages/pascal-preparse.ts), one
//! scanner on char codes with its helpers, the edits it finds applied at the
//! end (`applyEdits`). Each function here is a port of the TypeScript
//! function of the same name in snake case, statement for statement; the file
//! comment of the reference says what each fix is for.
//!
//! **The text.** The reference reads `charCodeAt`, so UTF-16 code units. A
//! text that is all ASCII is read on its bytes (a byte is a unit there, and a
//! position the same number), any other on its units, converted once: every
//! function is generic over [`Unit`], which both satisfy, so the two paths are
//! the same code.
//!
//! **Reads past an end.** `s.charCodeAt(k)` is NaN for `k` past the end and
//! for `k = -1`; every comparison with NaN is false, `NaN >= 128` too, and
//! `NaN | 32` is 32. [`cc`] answers -1 there (and [`cb`] for the unit before
//! a position 0): -1 equals no char code, is no identifier unit and no space,
//! and `-1 | 32` is -1, which `conditionalKind` stops at as it stops at 32.
//! `s[i]` past the end is never read. `lastIndexOf` with a start before 0
//! looks at position 0 only ([`last_index_of`]); `indexOf` returns -1
//! (`None`).
//!
//! **Words.** A word is compared after JavaScript's `toLowerCase()` with
//! sets of ASCII keywords. Over all 65,536 units and every code point above
//! them (computed in Node), the only units from U+0080 up whose lowercase
//! holds an ASCII unit are U+212A (the Kelvin sign), which lowercases to `k`,
//! and U+0130, which lowercases to `i` followed by U+0307. So a word's
//! lowercase is an ASCII keyword exactly when each of its units is an ASCII
//! unit (an ASCII letter taken to its lowercase) or U+212A standing for `k`:
//! [`Kw::of`]. `pacKed` IS `packed`, `iochecK` IS `iocheck`, and a
//! word holding U+0130 is no keyword (U+0307 stays).
//!
//! **Edits.** As in the reference, the scan only records `[from, to)` ranges
//! to blank and words to write, and [`apply_edits`] writes them at the end,
//! sorted by start with a stable sort (the words first at an equal start).

use super::{find_first, Seq};

/// What the scanner reads: a byte of an ASCII text or a UTF-16 code unit.
pub trait Unit: Copy {
    /// The char code, as `charCodeAt` gives it.
    fn code(self) -> i32;
    /// An ASCII unit.
    fn ascii(b: u8) -> Self;
}

impl Unit for u8 {
    #[inline(always)]
    fn code(self) -> i32 {
        i32::from(self)
    }
    #[inline(always)]
    fn ascii(b: u8) -> Self {
        b
    }
}

impl Unit for u16 {
    #[inline(always)]
    fn code(self) -> i32 {
        i32::from(self)
    }
    #[inline(always)]
    fn ascii(b: u8) -> Self {
        u16::from(b)
    }
}

/// `MODIFIERS`.
fn is_modifier(w: &[u8]) -> bool {
    matches!(w, b"const" | b"var" | b"out" | b"constref")
}
/// `ROUTINE_KEYWORDS`.
fn is_routine_keyword(w: &[u8]) -> bool {
    matches!(w, b"procedure" | b"function" | b"constructor" | b"destructor" | b"operator")
}
/// An attribute group longer than this is not one (and keeps the scan linear).
pub const MAX_ATTRIBUTE_LENGTH: usize = 2000;
/// A for-in loop variable's type longer than this is not one.
pub const MAX_LOOP_TYPE_LENGTH: usize = 500;
/// `NOT_A_FOR_IN`: words that end a for-in variable's type without an `in`.
fn is_not_a_for_in(w: &[u8]) -> bool {
    matches!(w, b"do" | b"to" | b"downto" | b"begin" | b"end")
}
/// A property override longer than this, up to its `;`, is not one.
pub const MAX_OVERRIDE_LENGTH: usize = 500;
/// A routine header's rest after its parameters, or a hint after it, longer than this is not one.
pub const MAX_HEADER_PART_LENGTH: usize = 500;
/// An anonymous record longer than this, `record` to `end`, is left alone.
pub const MAX_RECORD_LENGTH: usize = 20000;
/// `ROUTINE_HINTS`.
fn is_routine_hint(w: &[u8]) -> bool {
    matches!(
        w,
        b"static"
            | b"virtual"
            | b"dynamic"
            | b"abstract"
            | b"override"
            | b"overload"
            | b"reintroduce"
            | b"inline"
            | b"stdcall"
            | b"cdecl"
            | b"pascal"
            | b"register"
            | b"safecall"
            | b"assembler"
            | b"noreturn"
            | b"local"
            | b"far"
            | b"near"
            | b"default"
            | b"nodefault"
            | b"deprecated"
            | b"experimental"
            | b"message"
            | b"platform"
            | b"unimplemented"
            | b"cppdecl"
            | b"cvar"
            | b"mwpascal"
            | b"nostackframe"
            | b"interrupt"
            | b"iocheck"
            | b"hardfloat"
            | b"softfloat"
            | b"ms_abi_default"
            | b"ms_abi_cdecl"
            | b"saveregisters"
            | b"sysv_abi_default"
            | b"sysv_abi_cdecl"
            | b"vectorcall"
            | b"varargs"
            | b"winapi"
            | b"public"
            | b"export"
            | b"alias"
            | b"dispid"
    )
}
/// `LABEL_ENDS`.
fn is_label_end(w: &[u8]) -> bool {
    matches!(w, b"end" | b"until" | b"except" | b"finally")
}
/// `BLOCK_OPENERS`.
fn is_block_opener(w: &[u8]) -> bool {
    matches!(w, b"begin" | b"asm" | b"try" | b"case" | b"record")
}
/// `NOT_IN_RECORD_FIELDS`.
fn is_not_in_record_fields(w: &[u8]) -> bool {
    matches!(
        w,
        b"begin"
            | b"class"
            | b"object"
            | b"interface"
            | b"implementation"
            | b"procedure"
            | b"function"
            | b"constructor"
            | b"destructor"
            | b"property"
            | b"type"
            | b"var"
            | b"const"
            | b"private"
            | b"protected"
            | b"public"
            | b"published"
            | b"strict"
    )
}
/// `STATEMENT_KEYWORDS`.
fn is_statement_keyword(w: &[u8]) -> bool {
    matches!(w, b"begin" | b"if" | b"while" | b"for" | b"repeat" | b"case" | b"try" | b"with" | b"raise" | b"inherited" | b"goto" | b"asm")
}
/// `TYPE_KEYWORDS`.
fn is_type_keyword(w: &[u8]) -> bool {
    matches!(
        w,
        b"procedure"
            | b"function"
            | b"reference"
            | b"class"
            | b"record"
            | b"object"
            | b"interface"
            | b"array"
            | b"set"
            | b"file"
            | b"packed"
            | b"string"
            | b"type"
            | b"const"
            | b"var"
            | b"out"
    )
}
/// `STATEMENT_CONTINUES`.
fn is_statement_continues(w: &[u8]) -> bool {
    matches!(
        w,
        b"then"
            | b"do"
            | b"else"
            | b"of"
            | b"and"
            | b"or"
            | b"xor"
            | b"not"
            | b"div"
            | b"mod"
            | b"shl"
            | b"shr"
            | b"in"
            | b"is"
            | b"as"
            | b"to"
            | b"downto"
            | b"until"
            | b"goto"
            | b"on"
    )
}

const CH_TAB: i32 = 9;
const CH_LF: i32 = 10;
const CH_CR: i32 = 13;
const CH_SPACE: i32 = 32;
const CH_DOLLAR: i32 = 36;
const CH_AMP: i32 = 38;
const CH_QUOTE: i32 = 39;
const CH_LPAREN: i32 = 40;
const CH_RPAREN: i32 = 41;
const CH_STAR: i32 = 42;
const CH_COMMA: i32 = 44;
const CH_DOT: i32 = 46;
const CH_SLASH: i32 = 47;
const CH_COLON: i32 = 58;
const CH_SEMI: i32 = 59;
const CH_LT: i32 = 60;
const CH_EQ: i32 = 61;
const CH_GT: i32 = 62;
const CH_AT: i32 = 64;
const CH_LBRACKET: i32 = 91;
const CH_RBRACKET: i32 = 93;
const CH_CARET: i32 = 94;
const CH_LBRACE: i32 = 123;
const CH_RBRACE: i32 = 125;

/// `s.charCodeAt(i)`: -1 for NaN (past the end).
#[inline(always)]
fn cc<T: Unit>(s: &[T], i: usize) -> i32 {
    match s.get(i) {
        Some(&u) => u.code(),
        None => -1,
    }
}

/// `s.charCodeAt(i - 1)`: -1 for NaN (at 0, or past the end).
#[inline(always)]
fn cb<T: Unit>(s: &[T], i: usize) -> i32 {
    if i == 0 {
        -1
    } else {
        cc(s, i - 1)
    }
}

/// Identifier characters, `&` (Delphi's keyword escape) and any non-ASCII
/// letter (`isIdentStart`). -1 (NaN) is none: `NaN >= 128` is false.
#[inline(always)]
fn is_ident_start(c: i32) -> bool {
    (65..=90).contains(&c) || (97..=122).contains(&c) || c == 95 || c == CH_AMP || c >= 128
}
/// `isIdentPart`.
#[inline(always)]
fn is_ident_part(c: i32) -> bool {
    (65..=90).contains(&c) || (97..=122).contains(&c) || c == 95 || (48..=57).contains(&c) || c >= 128
}
/// `isSpace`: the four ASCII spaces Pascal knows (not JavaScript's `\s`).
#[inline(always)]
fn is_space(c: i32) -> bool {
    c == CH_SPACE || c == CH_TAB || c == CH_LF || c == CH_CR
}

/// A word lowercased as `toLowerCase()` writes it, read as ASCII when it is
/// ASCII and at most 16 units (the longest keyword is 16): see the module
/// comment. Any other word, and the word of more than 16 units, is
/// [`Kw::OTHER`], which equals no keyword (and is not `''`); no word is
/// [`Kw::EMPTY`] (`lowerWordAt`'s `''`).
#[derive(Clone, Copy)]
struct Kw {
    len: u8,
    b: [u8; 16],
}

impl Kw {
    const EMPTY: Kw = Kw { len: 0, b: [0; 16] };
    /// A word that is no keyword: its slice is `[0xFF]`, no keyword's.
    const OTHER: Kw = Kw { len: 0xFF, b: [0xFF; 16] };

    /// `s.slice(from, to).toLowerCase()`, for comparing with ASCII keywords.
    #[inline]
    fn of<T: Unit>(s: &[T], from: usize, to: usize) -> Kw {
        // `slice` clamps to the text and reads `''` for an end before the start.
        let to = to.min(s.len());
        let from = from.min(to);
        let n = to - from;
        if n > 16 {
            return Kw::OTHER;
        }
        let mut k = Kw { len: n as u8, b: [0; 16] };
        for (x, &u) in s[from..to].iter().enumerate() {
            let c = u.code();
            k.b[x] = if (65..=90).contains(&c) {
                (c + 32) as u8
            } else if c < 128 {
                c as u8
            } else if c == 0x212A {
                b'k'
            } else {
                return Kw::OTHER;
            };
        }
        k
    }

    #[inline]
    fn w(&self) -> &[u8] {
        if self.len == 0xFF {
            &self.b[..1]
        } else {
            &self.b[..self.len as usize]
        }
    }

    #[inline]
    fn is(&self, word: &[u8]) -> bool {
        self.w() == word
    }

    #[inline]
    fn is_empty(&self) -> bool {
        self.len == 0
    }
}

/// `wordEnd`.
#[inline]
fn word_end<T: Unit>(s: &[T], mut i: usize) -> usize {
    while i < s.len() && is_ident_part(s[i].code()) {
        i += 1;
    }
    i
}

/// `s.indexOf(ascii, from)`.
#[inline]
fn index_of<T: Unit>(s: &[T], ascii: &[u8], from: usize) -> Option<usize> {
    let first = i32::from(ascii[0]);
    let mut i = from;
    loop {
        let rest = s.get(i..)?;
        i += find_first(rest, |u: T| u.code() == first)?;
        if ascii[1..].iter().enumerate().all(|(x, &b)| cc(s, i + 1 + x) == i32::from(b)) {
            return Some(i);
        }
        i += 1;
    }
}

/// `s.lastIndexOf(ascii, from)`: the last match starting at or before `from`,
/// a start before 0 taken as 0 and one past the last possible start as that
/// start, as JavaScript clamps it.
fn last_index_of<T: Unit>(s: &[T], ascii: &[u8], from: isize) -> Option<usize> {
    let last = s.len().checked_sub(ascii.len())?;
    let mut k = (from.max(0) as usize).min(last);
    loop {
        if ascii.iter().enumerate().all(|(x, &b)| s[k + x].code() == i32::from(b)) {
            return Some(k);
        }
        if k == 0 {
            return None;
        }
        k -= 1;
    }
}

/// `commentOrStringEnd`: the index after the comment or string that starts
/// at `i`, or `None` (-1) when none does. `{…}` (directives included), `(*…*)`
/// and `//…` (to its line feed, not past it); a string `'…'` with `''` for a
/// quote ends at its line feed when unterminated, at the end of the text when
/// there is none. Each `indexOf` is the first occurrence from its start.
pub fn comment_or_string_end<T: Unit>(s: &[T], i: usize) -> Option<usize> {
    let c = cc(s, i);
    if c == CH_LBRACE {
        return Some(index_of(s, b"}", i + 1).map_or(s.len(), |e| e + 1));
    }
    if c == CH_LPAREN && cc(s, i + 1) == CH_STAR {
        return Some(index_of(s, b"*)", i + 2).map_or(s.len(), |e| e + 2));
    }
    if c == CH_SLASH && cc(s, i + 1) == CH_SLASH {
        return Some(index_of(s, b"\n", i + 2).unwrap_or(s.len()));
    }
    if c == CH_QUOTE {
        let mut j = i + 1;
        while j < s.len() {
            let d = s[j].code();
            if d == CH_QUOTE {
                if cc(s, j + 1) != CH_QUOTE {
                    return Some(j + 1);
                }
                j += 2;
                continue;
            }
            if d == CH_LF {
                return Some(j);
            }
            j += 1;
        }
        return Some(j);
    }
    None
}

/// `isCommentStart`.
#[inline]
fn is_comment_start<T: Unit>(s: &[T], i: usize) -> bool {
    let c = cc(s, i);
    c == CH_LBRACE || (c == CH_LPAREN && cc(s, i + 1) == CH_STAR) || (c == CH_SLASH && cc(s, i + 1) == CH_SLASH)
}

/// `skipTrivia`: the index of the first character from `i` that is neither
/// whitespace nor in a comment.
fn skip_trivia<T: Unit>(s: &[T], mut i: usize) -> usize {
    while i < s.len() {
        if is_space(s[i].code()) {
            i += 1;
        } else if is_comment_start(s, i) {
            // A comment start is a comment's: never `None`.
            i = comment_or_string_end(s, i).unwrap_or(s.len());
        } else {
            break;
        }
    }
    i
}

/// `tokenEndBefore`: the index after the last character before `i` that is
/// neither whitespace nor in a `{…}` or `(*…*)` comment. `lastIndexOf('{', i
/// - 2)` at `i = 1` looks at position 0, which is the `}` itself there, so
///   finds none, as in the reference; `lastIndexOf('(*', i - 3)` at `i = 2`
///   looks at position 0 too.
pub fn token_end_before<T: Unit>(s: &[T], mut i: usize) -> usize {
    loop {
        while i > 0 && is_space(s[i - 1].code()) {
            i -= 1;
        }
        if i > 0 && cb(s, i) == CH_RBRACE {
            match last_index_of(s, b"{", i as isize - 2) {
                None => return i,
                Some(open) => i = open,
            }
        } else if i > 1 && cb(s, i) == CH_RPAREN && cc(s, i - 2) == CH_STAR {
            match last_index_of(s, b"(*", i as isize - 3) {
                None => return i,
                Some(open) => i = open,
            }
        } else {
            return i;
        }
    }
}

/// `wordStartBefore`: the start of the identifier that ends at `i`, or
/// `None` when none does.
pub fn word_start_before<T: Unit>(s: &[T], i: usize) -> Option<usize> {
    let mut k = i;
    while k > 0 && is_ident_part(s[k - 1].code()) {
        k -= 1;
    }
    if k == i {
        return None;
    }
    if k > 0 && s[k - 1].code() == CH_AMP {
        k -= 1;
    }
    is_ident_start(cc(s, k)).then_some(k)
}

/// `semicolonEnd`: the index after the first `;` from `i` outside
/// parentheses and brackets, or `None` when none comes within `max`
/// characters. A comment or string is skipped whole, past the limit too
/// (the loop then ends).
pub fn semicolon_end<T: Unit>(s: &[T], mut i: usize, max: usize) -> Option<usize> {
    let limit = s.len().min(i + max);
    let mut depth: i64 = 0;
    while i < limit {
        if let Some(k) = comment_or_string_end(s, i) {
            i = k;
            continue;
        }
        let c = s[i].code();
        if c == CH_LPAREN || c == CH_LBRACKET {
            depth += 1;
        } else if c == CH_RPAREN || c == CH_RBRACKET {
            depth -= 1;
        } else if c == CH_SEMI && depth <= 0 {
            return Some(i + 1);
        }
        i += 1;
    }
    None
}

/// `attributeEnd`: the index after the `]` closing the attribute group whose
/// `[` is at `i`, or `None` when it doesn't close the way an attribute does.
pub fn attribute_end<T: Unit>(s: &[T], i: usize) -> Option<usize> {
    let limit = s.len().min(i + MAX_ATTRIBUTE_LENGTH);
    let mut depth: i64 = 0;
    let mut j = i;
    while j < limit {
        if let Some(k) = comment_or_string_end(s, j) {
            j = k;
            continue;
        }
        let c = s[j].code();
        if c == CH_LBRACKET || c == CH_LPAREN {
            depth += 1;
        } else if c == CH_RBRACKET || c == CH_RPAREN {
            depth -= 1;
            if depth == 0 {
                return (c == CH_RBRACKET).then_some(j + 1);
            }
        } else if c == CH_SEMI {
            return None;
        }
        j += 1;
    }
    None
}

/// `routineNameEnd`: the index after a routine's name (`Name`, `TFoo.Bar`,
/// `TFoo<T>.Bar<U>`) read from `i`, or `i` itself (trivia skipped) when no
/// name starts there. The generic list's scan reads no comment or string and
/// stops at `;`, `(`, `)` and a line feed; run off the end, it leaves `i` at
/// the end of the text.
pub fn routine_name_end<T: Unit>(s: &[T], mut i: usize) -> usize {
    loop {
        i = skip_trivia(s, i);
        if !is_ident_start(cc(s, i)) {
            return i;
        }
        i = word_end(s, i + 1);
        let mut j = skip_trivia(s, i);
        if cc(s, j) == CH_LT {
            let mut depth: i64 = 0;
            while j < s.len() {
                let c = s[j].code();
                if c == CH_LT {
                    depth += 1;
                } else if c == CH_GT {
                    depth -= 1;
                    if depth == 0 {
                        j += 1;
                        break;
                    }
                } else if c == CH_SEMI || c == CH_LPAREN || c == CH_RPAREN || c == CH_LF {
                    return i; // not a generic parameter list
                }
                j += 1;
            }
            i = j;
            j = skip_trivia(s, i);
        }
        if cc(s, j) != CH_DOT {
            return i;
        }
        i = j + 1;
    }
}

/// `scanParameterList`: walk the parameter list whose `(` is at `open`,
/// pushing the range of each attribute group a parameter starts with (before
/// or after its modifier). Returns the index after the list's `)`.
pub fn scan_parameter_list<T: Unit>(s: &[T], open: usize, ranges: &mut Vec<(usize, usize)>) -> usize {
    let mut depth: i64 = 0;
    let mut i = open;
    let mut at_parameter_start = false;
    while i < s.len() {
        if at_parameter_start {
            at_parameter_start = false;
            loop {
                i = skip_trivia(s, i);
                let c = cc(s, i);
                if c == CH_LBRACKET {
                    let Some(end) = attribute_end(s, i) else { break };
                    ranges.push((i, end));
                    i = end;
                } else if is_ident_start(c) {
                    let e = word_end(s, i + 1);
                    if !is_modifier(Kw::of(s, i, e).w()) {
                        break;
                    }
                    i = e;
                } else {
                    break;
                }
            }
            continue;
        }
        if let Some(k) = comment_or_string_end(s, i) {
            i = k;
            continue;
        }
        let c = s[i].code();
        if c == CH_LPAREN || c == CH_LBRACKET {
            depth += 1;
            if depth == 1 {
                at_parameter_start = true;
            }
        } else if c == CH_RPAREN || c == CH_RBRACKET {
            depth -= 1;
            if depth <= 0 {
                return i + 1;
            }
        } else if c == CH_SEMI && depth == 1 {
            at_parameter_start = true;
        }
        i += 1;
    }
    i
}

/// `lowerWordAt`: the word starting at `i`, lowercased ([`Kw`]), or `''`
/// ([`Kw::EMPTY`]) when no word starts there.
#[inline]
fn lower_word_at<T: Unit>(s: &[T], i: usize) -> Kw {
    if is_ident_start(cc(s, i)) {
        Kw::of(s, i, word_end(s, i + 1))
    } else {
        Kw::EMPTY
    }
}

/// `scanForInVariable`: after a `for` ending at `forEnd`, `var Name in` or
/// `var Name: Type in`, its `var` and `: Type` ranges pushed; returns the
/// index to resume scanning from. `lowerWordAt(…) === 'var'` holds for a word
/// of three units, so `varStart + 3` is its end.
pub fn scan_for_in_variable<T: Unit>(s: &[T], for_end: usize, ranges: &mut Vec<(usize, usize)>) -> usize {
    let var_start = skip_trivia(s, for_end);
    if !lower_word_at(s, var_start).is(b"var") {
        return for_end;
    }
    let var_end = var_start + 3;
    let name_start = skip_trivia(s, var_end);
    if !is_ident_start(cc(s, name_start)) {
        return for_end;
    }
    let mut i = skip_trivia(s, word_end(s, name_start + 1));
    let mut type_start = None;
    if cc(s, i) == CH_COLON && cc(s, i + 1) != CH_EQ {
        type_start = Some(i);
        let limit = s.len().min(i + MAX_LOOP_TYPE_LENGTH);
        let mut depth: i64 = 0;
        i += 1;
        loop {
            if i >= limit {
                return for_end;
            }
            if let Some(k) = comment_or_string_end(s, i) {
                i = k;
                continue;
            }
            let c = s[i].code();
            if c == CH_LT || c == CH_LPAREN || c == CH_LBRACKET {
                depth += 1;
            } else if c == CH_GT || c == CH_RPAREN || c == CH_RBRACKET {
                depth -= 1;
                if depth < 0 {
                    return for_end;
                }
            } else if c == CH_SEMI || c == CH_EQ {
                return for_end; // `for var i: Integer := 0 to …`, or no loop at all
            } else if is_ident_start(c) {
                let word = lower_word_at(s, i);
                if depth == 0 && word.is(b"in") {
                    break;
                }
                if is_not_a_for_in(word.w()) {
                    return for_end;
                }
                i = word_end(s, i + 1);
                continue;
            }
            i += 1;
        }
    }
    if !lower_word_at(s, i).is(b"in") {
        return for_end;
    }
    ranges.push((var_start, var_end));
    if let Some(t) = type_start {
        ranges.push((t, i));
    }
    i
}

/// `scanPropertyOverride`: after a `property` running from `start` to
/// `propertyEnd`, a property override's range (the keyword, or the `class`
/// before it, to its `;`) pushed; returns the index to resume from.
pub fn scan_property_override<T: Unit>(s: &[T], start: usize, property_end: usize, ranges: &mut Vec<(usize, usize)>) -> usize {
    let name_start = skip_trivia(s, property_end);
    if !is_ident_start(cc(s, name_start)) {
        return property_end;
    }
    let i = skip_trivia(s, word_end(s, name_start + 1));
    let next = cc(s, i);
    if next == CH_COLON || next == CH_LBRACKET {
        return property_end;
    }
    let Some(end) = semicolon_end(s, i, MAX_OVERRIDE_LENGTH) else { return property_end };
    let class_start = class_before(s, start);
    ranges.push((class_start.unwrap_or(start), end));
    end
}

/// `ConditionalGroup`: the `[start, end)` offsets of a group's own
/// directives in order (`bounds`), and whether another group sits in each
/// branch (`nested`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConditionalGroup {
    pub bounds: Vec<usize>,
    pub nested: Vec<bool>,
}

const COND_NONE: u8 = 0;
const COND_OPEN: u8 = 1;
const COND_ELSE: u8 = 2;
const COND_CLOSE: u8 = 3;

/// `conditionalKind`: what the `{$…}` directive at `i` does to a
/// conditional. `c | 32` lands in `a`–`z` for an ASCII letter and for no
/// other unit (computed over all 65,536; NaN's 32 and -1's -1 stop the run
/// too), so the slice is ASCII letters, whose `toLowerCase()` is the ASCII
/// one.
pub fn conditional_kind<T: Unit>(s: &[T], i: usize) -> u8 {
    let mut j = i + 2;
    while j < s.len() {
        let c = s[j].code() | 32;
        if !(97..=122).contains(&c) {
            break;
        }
        j += 1;
    }
    match Kw::of(s, i + 2, j).w() {
        b"if" | b"ifdef" | b"ifndef" | b"ifopt" => COND_OPEN,
        b"else" | b"elseif" => COND_ELSE,
        b"endif" | b"ifend" => COND_CLOSE,
        _ => COND_NONE,
    }
}

/// `conditionalGroups`: every closed conditional group, innermost first
/// (in the order they close). A group left open at the end is dropped; an
/// `{$ELSE}` or `{$ENDIF}` with none open is not counted.
pub fn conditional_groups<T: Unit>(s: &[T]) -> Vec<ConditionalGroup> {
    let mut groups = Vec::new();
    let mut open: Vec<ConditionalGroup> = Vec::new();
    let n = s.len();
    let mut i = 0;
    while i < n {
        let c = s[i].code();
        let k = if c == CH_LBRACE || c == CH_QUOTE || c == CH_LPAREN || c == CH_SLASH { comment_or_string_end(s, i) } else { None };
        let Some(k) = k else {
            i += 1;
            continue;
        };
        if c == CH_LBRACE && cc(s, i + 1) == CH_DOLLAR {
            let kind = conditional_kind(s, i);
            if kind == COND_OPEN {
                if let Some(top) = open.last_mut() {
                    *top.nested.last_mut().expect("a group has a branch") = true;
                }
                open.push(ConditionalGroup { bounds: vec![i, k], nested: vec![false] });
            } else if kind == COND_ELSE {
                if let Some(top) = open.last_mut() {
                    top.bounds.push(i);
                    top.bounds.push(k);
                    top.nested.push(false);
                }
            } else if kind == COND_CLOSE {
                if let Some(mut top) = open.pop() {
                    top.bounds.push(i);
                    top.bounds.push(k);
                    groups.push(top);
                }
            }
        }
        i = k;
    }
    groups
}

/// The kind of the last token `holdsBody` read: `''`, `;`, `end`, or any other.
#[derive(Clone, Copy, PartialEq, Eq)]
enum BodyTok {
    Empty,
    Semi,
    End,
    Other,
}

/// A block `holdsBody` keeps open: `begin`, `asm`, `try`, `record`, `case`
/// (only whether it is a `record` is read back).
#[derive(Clone, Copy, PartialEq, Eq)]
enum Blk {
    Record,
    Other,
}

/// `holdsBody`: whether `[from, to)` is a routine's locals and body. A word
/// of more than 11 units is `'word'` there, which is in no set and none of
/// the words compared, as the word itself would be (every word compared has
/// at most 11 units); `last` is only compared with `''`, `';'` and (as
/// `beforeLast`) `'end'`. A comment or string is skipped whole, past `to`
/// too.
pub fn holds_body<T: Unit>(s: &[T], from: usize, to: usize) -> bool {
    let mut blocks: Vec<Blk> = Vec::new();
    let mut pending: i64 = 0;
    let mut own = false;
    let mut last = BodyTok::Empty;
    let mut before_last = BodyTok::Empty;
    let mut i = from;
    while i < to {
        if let Some(k) = comment_or_string_end(s, i) {
            if s[i].code() == CH_QUOTE {
                before_last = last;
                last = BodyTok::Other;
            }
            i = k;
            continue;
        }
        let c = s[i].code();
        if is_ident_start(c) {
            let e = word_end(s, i + 1);
            let kw = Kw::of(s, i, e);
            let word = kw.w();
            if blocks.is_empty() {
                if is_routine_keyword(word) && (last == BodyTok::Empty || last == BodyTok::Semi) {
                    pending += 1;
                } else if (word == b"forward" || word == b"external") && pending > 0 {
                    pending -= 1;
                }
            }
            if word == b"end" {
                if blocks.pop().is_none() {
                    return true;
                }
            } else if word == b"begin" || word == b"asm" {
                if blocks.is_empty() {
                    own = pending == 0;
                    if !own {
                        pending -= 1;
                    }
                }
                blocks.push(Blk::Other);
            } else if word == b"record" {
                blocks.push(Blk::Record);
            } else if word == b"try" || (word == b"case" && blocks.last() != Some(&Blk::Record)) {
                blocks.push(Blk::Other);
            }
            before_last = last;
            last = if word == b"end" { BodyTok::End } else { BodyTok::Other };
            i = e;
            continue;
        }
        if !is_space(c) {
            before_last = last;
            last = if c == CH_SEMI { BodyTok::Semi } else { BodyTok::Other };
        }
        i += 1;
    }
    blocks.is_empty() && own && before_last == BodyTok::End && last == BodyTok::Semi
}

/// `holdsBlock`: whether `[from, to)` holds a `begin` or an `asm`.
pub fn holds_block<T: Unit>(s: &[T], from: usize, to: usize) -> bool {
    let mut i = from;
    while i < to {
        if let Some(k) = comment_or_string_end(s, i) {
            i = k;
            continue;
        }
        if is_ident_start(s[i].code()) {
            let e = word_end(s, i + 1);
            if e - i == 3 || e - i == 5 {
                let word = Kw::of(s, i, e);
                if word.is(b"begin") || word.is(b"asm") {
                    return true;
                }
            }
            i = e;
            continue;
        }
        i += 1;
    }
    false
}

/// A sorted index of the groups' opening directives: `groupAt`.
struct GroupAt {
    /// `(bounds[0], index in groups)`, sorted by the first.
    starts: Vec<(usize, usize)>,
}

impl GroupAt {
    fn new(groups: &[ConditionalGroup]) -> GroupAt {
        let mut starts: Vec<(usize, usize)> = groups.iter().enumerate().map(|(g, group)| (group.bounds[0], g)).collect();
        starts.sort_unstable();
        // Every group opens at a directive of its own: no two share a start.
        GroupAt { starts }
    }
    #[inline]
    fn get(&self, i: usize) -> Option<usize> {
        self.starts.binary_search_by_key(&i, |&(at, _)| at).ok().map(|k| self.starts[k].1)
    }
    #[inline]
    fn has(&self, i: usize) -> bool {
        self.get(i).is_some()
    }
}

/// `skipTriviaToGroup`.
fn skip_trivia_to_group<T: Unit>(s: &[T], mut i: usize, group_at: &GroupAt) -> usize {
    while i < s.len() {
        if is_space(s[i].code()) {
            i += 1;
        } else if is_comment_start(s, i) && !group_at.has(i) {
            i = comment_or_string_end(s, i).unwrap_or(s.len());
        } else {
            break;
        }
    }
    i
}

/// `blankConditionalsAfterHeader`.
fn blank_conditionals_after_header<T: Unit>(
    s: &[T],
    mut i: usize,
    groups: &[ConditionalGroup],
    group_at: &GroupAt,
    ranges: &mut Vec<(usize, usize)>,
) {
    loop {
        i = skip_trivia_to_group(s, i, group_at);
        if let Some(g) = group_at.get(i) {
            let bounds = &groups[g].bounds;
            let mut bodies = true;
            let mut b = 1;
            while b < bounds.len() - 1 && bodies {
                bodies = holds_body(s, bounds[b], bounds[b + 1]);
                b += 2;
            }
            if bodies {
                return; // the grammar reads these
            }
            push_bounds(ranges, bounds);
            i = if holds_block(s, bounds[1], bounds[bounds.len() - 2]) { bounds[bounds.len() - 1] } else { bounds[1] };
            continue;
        }
        if !is_routine_hint(lower_word_at(s, i).w()) {
            return;
        }
        match semicolon_end(s, i, MAX_HEADER_PART_LENGTH) {
            Some(k) => i = k,
            None => return,
        }
    }
}

/// `ranges.push(...bounds)`: a group's directives, each a range.
#[inline]
fn push_bounds(ranges: &mut Vec<(usize, usize)>, bounds: &[usize]) {
    for &[from, to] in bounds.as_chunks::<2>().0 {
        ranges.push((from, to));
    }
}

/// `blankedEnd`: the end of the furthest-reaching range that holds `i`, by
/// a pass over the ranges, as the reference finds it (for the tests: the
/// scan asks [`EndIndex::blanked_end`]).
#[cfg(test)]
fn blanked_end(ranges: &[(usize, usize)], i: usize) -> Option<usize> {
    let mut end = None;
    for &(from, to) in ranges {
        if from <= i && to > i && end.is_none_or(|e| to > e) {
            end = Some(to);
        }
    }
    end
}

/// Ranges by their start, each start with the furthest end of the ranges
/// that start at or before it, so the two questions the reference answers
/// with a pass over every range are a binary search (the passes made a text
/// of many conditionals quadratic, 30 s at 3.9 MB in the reference):
///
/// - `blankedEnd(ranges, i)`, the furthest end of a range `[a, b)` with
///   `a <= i < b`, is the furthest end `m` of the ranges with `a <= i` when
///   `m > i` (the range that ends there holds `i`, and every range that holds
///   `i` is among them), and none otherwise;
/// - `overlapsRange(ranges, from, to)`, a range with `a < to` and `b > from`,
///   holds when the furthest end of the ranges with `a < to` is past `from`.
///
/// Ranges are added as the scan adds them (`push`): a Fenwick tree of the
/// furthest end over the starts the ranges can have, fixed when it is made.
struct EndIndex {
    /// Every start a range can have, sorted, each once.
    starts: Vec<usize>,
    /// The Fenwick tree (1-based) of the furthest end; 0 is none (an end is
    /// past a start, so never 0 for a range that holds a position).
    tree: Vec<usize>,
}

impl EndIndex {
    /// An index of `ranges` that can take ranges starting at any of `more`.
    fn new(ranges: &[(usize, usize)], more: impl Iterator<Item = usize>) -> EndIndex {
        let mut starts: Vec<usize> = ranges.iter().map(|r| r.0).chain(more).collect();
        starts.sort_unstable();
        starts.dedup();
        let mut index = EndIndex { tree: vec![0; starts.len() + 1], starts };
        for &(from, to) in ranges {
            index.push(from, to);
        }
        index
    }

    fn push(&mut self, from: usize, to: usize) {
        let mut k = self.starts.binary_search(&from).expect("a start the index was made for") + 1;
        while k < self.tree.len() {
            if self.tree[k] < to {
                self.tree[k] = to;
            }
            k += k.isolate_lowest_one();
        }
    }

    /// The furthest end of the ranges whose start is among the first `count` starts.
    fn furthest(&self, count: usize) -> usize {
        let (mut k, mut m) = (count, 0);
        while k > 0 {
            m = m.max(self.tree[k]);
            k -= k.isolate_lowest_one();
        }
        m
    }

    /// `blankedEnd(ranges, i)`.
    fn blanked_end(&self, i: usize) -> Option<usize> {
        let m = self.furthest(self.starts.partition_point(|&a| a <= i));
        (m > i).then_some(m)
    }

    /// `overlapsRange(ranges, from, to)`.
    fn overlaps(&self, from: usize, to: usize) -> bool {
        self.furthest(self.starts.partition_point(|&a| a < to)) > from
    }
}

/// `blankConditionalsLeftAfterHeader`. `blanked` indexes `ranges`, and is
/// given every range pushed here too.
fn blank_conditionals_left_after_header<T: Unit>(
    s: &[T],
    i: usize,
    groups: &[ConditionalGroup],
    group_at: &GroupAt,
    resolved: &[bool],
    ranges: &mut Vec<(usize, usize)>,
    blanked: &mut EndIndex,
) {
    loop {
        let mut at = i;
        loop {
            at = skip_trivia_to_group(s, at, group_at);
            match blanked.blanked_end(at) {
                None => break,
                Some(end) => at = end,
            }
        }
        let Some(g) = group_at.get(at) else { return };
        if !resolved[g] {
            return;
        }
        for &[from, to] in groups[g].bounds.as_chunks::<2>().0 {
            ranges.push((from, to));
            blanked.push(from, to);
        }
    }
}

const OPEN_BEGIN: u8 = 0;
const OPEN_ASM: u8 = 1;
const OPEN_OTHER: u8 = 2;

/// `openBlocks`: the blocks `[from, to)` leaves open, each as its opener's
/// offset and kind, or `None` when it closes a block it didn't open. A word
/// starting in one of the `blanked` spans doesn't count.
pub fn open_blocks<T: Unit>(s: &[T], from: usize, to: usize, blanked: &[(usize, usize)]) -> Option<Vec<(usize, u8)>> {
    open_blocks_in(s, from, to, &EndIndex::new(blanked, std::iter::empty()), !blanked.is_empty())
}

/// [`open_blocks`] with `blanked` indexed ([`EndIndex`]): `overlapsRange(blanked,
/// i, i + 1)` for each word, a pass over every span in the reference.
fn open_blocks_in<T: Unit>(s: &[T], from: usize, to: usize, blanked: &EndIndex, any: bool) -> Option<Vec<(usize, u8)>> {
    let mut open = Vec::new();
    let mut i = from;
    while i < to {
        if let Some(k) = comment_or_string_end(s, i) {
            i = k;
            continue;
        }
        if is_ident_start(s[i].code()) {
            let e = word_end(s, i + 1);
            if e - i >= 3 && e - i <= 6 && !(any && blanked.overlaps(i, i + 1)) {
                let word = Kw::of(s, i, e);
                if word.is(b"end") {
                    open.pop()?;
                } else if is_block_opener(word.w()) {
                    let kind = if word.is(b"begin") {
                        OPEN_BEGIN
                    } else if word.is(b"asm") {
                        OPEN_ASM
                    } else {
                        OPEN_OTHER
                    };
                    open.push((i, kind));
                }
            }
            i = e;
            continue;
        }
        i += 1;
    }
    Some(open)
}

/// `blankDuplicateBegins`: returns, per group, whether it blanked something
/// in it (`resolved`).
fn blank_duplicate_begins<T: Unit>(s: &[T], groups: &[ConditionalGroup], ranges: &mut Vec<(usize, usize)>) -> Vec<bool> {
    let mut resolved = vec![false; groups.len()];
    // The spans blanked here, in the order blanked.
    let mut blanked: Vec<(usize, usize)> = Vec::new();
    for (g, group) in groups.iter().enumerate() {
        let (bounds, nested) = (&group.bounds, &group.nested);
        if nested.len() < 2 {
            continue;
        }
        // The spans blanked so far inside the group. Groups come in the order
        // they close, and a span lies in its own group's bounds, so a span of
        // a group closed before this one opened starts before it and comes
        // first in `blanked`, and every later span is of a group inside this
        // one: the spans inside are found from the first span that does not
        // start before the group (and tested as the reference tests them),
        // not by a pass over every span blanked.
        let mut inside: Vec<(usize, usize)> = Vec::new();
        if nested.contains(&true) {
            let first = blanked.partition_point(|&(from, _)| from < bounds[0]);
            for &(from, to) in &blanked[first..] {
                if from >= bounds[0] && to <= bounds[bounds.len() - 1] {
                    inside.push((from, to));
                }
            }
        }
        let inside_index = EndIndex::new(&inside, std::iter::empty());
        let mut open: Vec<Vec<(usize, u8)>> = Vec::new();
        for b in 0..nested.len() {
            match open_blocks_in(s, bounds[2 * b + 1], bounds[2 * b + 2], &inside_index, !inside.is_empty()) {
                Some(blocks) if !blocks.is_empty() => open.push(blocks),
                _ => break,
            }
        }
        if open.len() < nested.len() {
            continue;
        }
        let kinds = |kind: u8| open.iter().filter(|o| o.iter().all(|&(_, k)| k == kind)).count();
        let begins = kinds(OPEN_BEGIN);
        let asms = kinds(OPEN_ASM);
        let mut blank = |from: usize, to: usize| {
            blanked.push((from, to));
            ranges.push((from, to));
        };
        if begins + 1 >= open.len() && open.iter().all(|o| o.len() == open[0].len() && o.iter().all(|&(_, k)| k != OPEN_ASM)) {
            let kept = if begins == open.len() { Some(0) } else { open.iter().position(|o| o.iter().any(|&(_, k)| k != OPEN_BEGIN)) };
            for (b, o) in open.iter().enumerate() {
                if Some(b) != kept {
                    for &(at, _) in o {
                        blank(at, at + 5);
                    }
                }
            }
            resolved[g] = true;
        } else if open.iter().all(|o| o.len() == 1) && asms > 0 && begins > 0 && begins + asms == open.len() {
            let mut kept = false;
            for (b, o) in open.iter().enumerate() {
                let (at, kind) = o[0];
                if kind == OPEN_ASM {
                    blank(bounds[2 * b + 1], bounds[2 * b + 2]);
                } else if kept {
                    blank(at, at + 5);
                } else {
                    kept = true;
                }
            }
            resolved[g] = true;
        }
    }
    resolved
}

pub const SHAPE_NONE: i8 = -1;
pub const SHAPE_STATEMENTS: i8 = 0;
pub const SHAPE_STATEMENTS_SEMI: i8 = 1;
pub const SHAPE_EMPTY: i8 = 2;
const START_NONE: u8 = 0;
const START_STATEMENT: u8 = 1;
const START_CALL: u8 = 2;
const START_NAME: u8 = 3;

/// The last token `statementsShape` read, as far as its end test reads it:
/// `;`, `)`, `]`, `^`, `'`, `'0'`, a word (a lowercased word, or `'word'`,
/// whose first unit is always an identifier start: the lowercase of an
/// identifier start is one, computed over every unit) in `STATEMENT_CONTINUES`
/// or not, or any other (`:=` and the other characters, none an identifier
/// start).
#[derive(Clone, Copy, PartialEq, Eq)]
enum ShapeTok {
    None,
    Semi,
    Ends,
    WordEnds,
    WordContinues,
    Other,
}

/// `statementsShape`: whether `[from, to)`, a conditional's branch, holds
/// whole statements. A word of more than 9 units is `'word'` there: in no set
/// and none of the words compared (every word compared has at most 9 units),
/// as the word itself would be.
pub fn statements_shape<T: Unit>(s: &[T], from: usize, to: usize, bare: bool) -> i8 {
    // An open block each: true for a `repeat`, which `until` closes.
    let mut blocks: Vec<bool> = Vec::new();
    let mut depth: i64 = 0;
    let mut heads: i64 = 0;
    let mut tokens: u64 = 0;
    let mut start = START_NONE;
    let mut name: u8 = 0;
    let mut last = ShapeTok::None;
    let mut i = from;
    while i < to {
        if let Some(k) = comment_or_string_end(s, i) {
            if s[i].code() == CH_QUOTE {
                tokens += 1;
                name = 0;
                last = ShapeTok::Ends;
            }
            i = k;
            continue;
        }
        let c = s[i].code();
        if is_space(c) {
            i += 1;
            continue;
        }
        tokens += 1;
        if is_ident_start(c) {
            let e = word_end(s, i + 1);
            let kw = Kw::of(s, i, e);
            let word = kw.w();
            if word == b"begin" || word == b"try" || word == b"case" || word == b"asm" {
                blocks.push(false);
            } else if word == b"repeat" {
                blocks.push(true);
            } else if (word == b"end" && blocks.pop() != Some(false)) || (word == b"until" && blocks.pop() != Some(true)) {
                // Two branches of the reference with one body: an `end` that
                // closes no `begin`-like block, an `until` no `repeat` (the
                // pop happens only for the word that is there).
                return SHAPE_NONE;
            } else if word == b"if" || word == b"while" || word == b"for" || word == b"with" || word == b"on" {
                heads += 1;
            } else if word == b"then" || word == b"do" {
                heads -= 1;
            }
            if tokens == 1 {
                if is_statement_keyword(word) {
                    start = START_STATEMENT;
                } else if !is_type_keyword(word) && !is_statement_continues(word) && word != b"end" {
                    name = 1;
                }
            } else {
                name = if name == 2 { 1 } else { 0 };
            }
            last = if is_statement_continues(word) { ShapeTok::WordContinues } else { ShapeTok::WordEnds };
            i = e;
            continue;
        }
        if (48..=57).contains(&c) {
            name = 0;
            last = ShapeTok::Ends;
            i = word_end(s, i + 1);
            continue;
        }
        if c == CH_COLON && cc(s, i + 1) == CH_EQ {
            if depth == 0 && start != START_CALL {
                start = START_STATEMENT;
            }
            name = 0;
            last = ShapeTok::Other;
            i += 2;
            continue;
        }
        if c == CH_LPAREN || c == CH_LBRACKET {
            if c == CH_LPAREN && name == 1 && start == START_NONE {
                start = START_CALL;
            }
            depth += 1;
        } else if c == CH_RPAREN || c == CH_RBRACKET {
            depth -= 1;
            if depth < 0 {
                return SHAPE_NONE;
            }
        } else if c == CH_SEMI && name == 1 && start == START_NONE {
            start = START_NAME;
        }
        name = if c == CH_DOT && name == 1 { 2 } else { 0 };
        last = match c {
            CH_SEMI => ShapeTok::Semi,
            CH_RPAREN | CH_RBRACKET | CH_CARET => ShapeTok::Ends,
            _ => ShapeTok::Other,
        };
        i += 1;
    }
    if tokens == 0 {
        return SHAPE_EMPTY;
    }
    if depth != 0 || !blocks.is_empty() || heads != 0 {
        return SHAPE_NONE;
    }
    if name == 1 && start == START_NONE {
        start = START_NAME;
    }
    if start == START_NONE || (start == START_NAME && !bare) {
        return SHAPE_NONE;
    }
    let ends = matches!(last, ShapeTok::Semi | ShapeTok::Ends | ShapeTok::WordEnds);
    if !ends {
        return SHAPE_NONE;
    }
    if last == ShapeTok::Semi {
        SHAPE_STATEMENTS_SEMI
    } else {
        SHAPE_STATEMENTS
    }
}

/// `overlapsRange`: whether a range overlaps `[from, to)`, by a pass over the
/// ranges, as the reference finds it (for the tests: the scan asks
/// [`EndIndex::overlaps`]).
#[cfg(test)]
fn overlaps_range(ranges: &[(usize, usize)], from: usize, to: usize) -> bool {
    ranges.iter().any(|&(a, b)| a < to && b > from)
}

/// `onOneLine`: `[at, at + length)` holds no `\n` or `\r` (a read past the
/// end is NaN, neither).
fn on_one_line<T: Unit>(s: &[T], at: usize, length: usize) -> bool {
    (at..at + length).all(|i| {
        let c = cc(s, i);
        c != CH_LF && c != CH_CR
    })
}

/// A word an edit writes.
pub type Word = (usize, usize, &'static [u8]);

/// `wrapAlternativeStatements`. `label` is per group: whether a case label's
/// `:` comes before its opening directive, for a group whose directive comes
/// where one statement goes (`label.get(bounds[0])`).
fn wrap_alternative_statements<T: Unit>(
    s: &[T],
    groups: &[ConditionalGroup],
    label: &[Option<bool>],
    ranges: &[(usize, usize)],
    words: &mut Vec<Word>,
) {
    // `overlapsRange(ranges, …)` for each directive: the ranges do not change here.
    let ranges_index = EndIndex::new(ranges, std::iter::empty());
    for (g, group) in groups.iter().enumerate() {
        let (bounds, nested) = (&group.bounds, &group.nested);
        let Some(after_label) = label[g] else { continue };
        if nested.len() < 2 || nested.contains(&true) {
            continue;
        }
        let mut filled = 0;
        let mut semi = false;
        let mut breaks = after_label;
        let mut ok = true;
        let mut b = 0;
        while b < nested.len() && ok {
            let shape = statements_shape(s, bounds[2 * b + 1], bounds[2 * b + 2], !after_label);
            b += 1;
            if shape == SHAPE_EMPTY {
                continue;
            }
            if shape == SHAPE_NONE {
                ok = false;
            }
            if filled > 0 && !semi {
                breaks = true;
            }
            filled += 1;
            semi = shape == SHAPE_STATEMENTS_SEMI;
        }
        if !ok || filled < 2 || !breaks || !on_one_line(s, bounds[0], 5) {
            continue;
        }
        let mut clear = true;
        let mut d = 0;
        while d < bounds.len() && clear {
            clear = !ranges_index.overlaps(bounds[d], bounds[d + 1]);
            d += 2;
        }
        if !clear {
            continue;
        }
        words.push((bounds[0], bounds[1], b"begin"));
        let mut d = 2;
        while d < bounds.len() - 2 {
            words.push((bounds[d], bounds[d + 1], b";"));
            d += 2;
        }
        words.push((bounds[bounds.len() - 2], bounds[bounds.len() - 1], if semi { b"end;" } else { b"end" }));
    }
}

/// `statementPosition`: 1 for a case label's `:`, 0 for `then`, `else` or
/// `do`, -1 for anything else. None of the three holds a `k`, so the
/// lowercase compare is ASCII's ([`Kw`]).
pub fn statement_position<T: Unit>(s: &[T], at: usize, end: usize) -> i8 {
    let length = end - at;
    if length == 1 {
        return if cc(s, at) == CH_COLON { 1 } else { -1 };
    }
    if !(2..=4).contains(&length) {
        return -1;
    }
    match Kw::of(s, at, end).w() {
        b"then" | b"else" | b"do" => 0,
        _ => -1,
    }
}

/// `anonymousRecordDeclStart`: the start of the declaration the `record` at
/// `i` gives an anonymous type to, or `None` (-1).
pub fn anonymous_record_decl_start<T: Unit>(s: &[T], i: usize) -> Option<usize> {
    let mut j = token_end_before(s, i);
    let mut w = word_start_before(s, j);
    if let Some(at) = w {
        if lower_word_at(s, at).is(b"packed") {
            j = token_end_before(s, at);
            w = word_start_before(s, j);
        }
    }
    let mut array = false;
    if let Some(at) = w.filter(|&at| lower_word_at(s, at).is(b"of")) {
        j = token_end_before(s, at);
        if cb(s, j) == CH_RBRACKET {
            let open = last_index_of(s, b"[", j as isize - 1)?;
            j = token_end_before(s, open);
        }
        let at = word_start_before(s, j)?;
        if !lower_word_at(s, at).is(b"array") {
            return None;
        }
        j = token_end_before(s, at);
        if let Some(p) = word_start_before(s, j) {
            if lower_word_at(s, p).is(b"packed") {
                j = token_end_before(s, p);
            }
        }
        array = true;
    }
    let c = cb(s, j);
    if c != CH_COLON && !(c == CH_EQ && array) {
        return None;
    }
    // `c` is a unit before `j`, so `j >= 1`.
    let mut start = word_start_before(s, token_end_before(s, j - 1))?;
    if c == CH_EQ {
        return Some(start);
    }
    loop {
        let k = token_end_before(s, start);
        if cb(s, k) != CH_COMMA {
            return Some(start);
        }
        start = word_start_before(s, token_end_before(s, k - 1))?;
    }
}

/// The token `recordEnd` read last, as far as it is compared: `:`, `of`,
/// `to`, or any other (`''` at the start among them).
#[derive(Clone, Copy, PartialEq, Eq)]
enum RecTok {
    Colon,
    Of,
    To,
    Other,
}

/// `recordEnd`: the index after the `end` closing a record whose fields
/// start at `i`, or `None` when they hold what a record's fields can't.
pub fn record_end<T: Unit>(s: &[T], mut i: usize) -> Option<usize> {
    let limit = s.len().min(i + MAX_RECORD_LENGTH);
    let mut depth: i64 = 1;
    let mut brackets: i64 = 0;
    let mut prev = RecTok::Other;
    while i < limit {
        if let Some(k) = comment_or_string_end(s, i) {
            if s[i].code() == CH_QUOTE {
                prev = RecTok::Other;
            }
            i = k;
            continue;
        }
        let c = s[i].code();
        if is_ident_start(c) {
            let e = word_end(s, i + 1);
            let kw = Kw::of(s, i, e);
            let word = kw.w();
            if brackets == 0 {
                if word == b"end" {
                    depth -= 1;
                    if depth == 0 {
                        return Some(e);
                    }
                } else if word == b"record" {
                    depth += 1;
                } else if is_not_in_record_fields(word) && prev != RecTok::Colon && prev != RecTok::Of && prev != RecTok::To {
                    return None;
                }
            }
            prev = match word {
                b"of" => RecTok::Of,
                b"to" => RecTok::To,
                _ => RecTok::Other,
            };
            i = e;
            continue;
        }
        if c == CH_LPAREN || c == CH_LBRACKET {
            brackets += 1;
        } else if c == CH_RPAREN || c == CH_RBRACKET {
            brackets -= 1;
        } else if c == CH_EQ && brackets == 0 {
            return None;
        }
        if !is_space(c) {
            prev = if c == CH_COLON { RecTok::Colon } else { RecTok::Other };
        }
        i += 1;
    }
    None
}

/// `scanAnonymousRecord`: at a `record` from `start` to `end`, the
/// declaration of an anonymous record type's field, variable or typed
/// constant; returns the index to resume from. `lowerWordAt(…) === 'packed'`
/// holds for a word of six units, as `record` is.
pub fn scan_anonymous_record<T: Unit>(s: &[T], start: usize, end: usize, ranges: &mut Vec<(usize, usize)>, words: &mut Vec<Word>) -> usize {
    if anonymous_record_decl_start(s, start).is_none() {
        return end;
    }
    let first = lower_word_at(s, skip_trivia(s, end));
    if first.is_empty() || is_not_in_record_fields(first.w()) {
        return end; // `<T: record>`, `R: record;`
    }
    let Some(close) = record_end(s, end) else { return end };
    let next = skip_trivia(s, close);
    let c = cc(s, next);
    let last = lower_word_at(s, next).is(b"end"); // a last field, whose `;` Pascal lets go but the grammar needs
    if c != CH_SEMI && c != CH_EQ && c != CH_RPAREN && !last {
        return end;
    }
    let packed = word_start_before(s, token_end_before(s, start));
    let at = match packed {
        Some(p) if lower_word_at(s, p).is(b"packed") => p,
        _ => start,
    };
    words.push((at, at + 6, b"string"));
    if last {
        ranges.push((at + 6, close - 3));
        words.push((close - 3, close, b";"));
    } else {
        ranges.push((at + 6, close));
    }
    close
}

/// `applyEdits`: `s` with every range blanked (each unit but `\r` and `\n`
/// a space: `/[^\r\n]/g` matches any other unit, half of a surrogate pair
/// and U+2028 included) and every word written over, padded with spaces.
/// The words first, then the ranges, sorted by start with a stable sort
/// (JavaScript's is: an equal start keeps that order, so a word before a
/// range); each edit clipped by the one before it (`from = max(start,
/// last)`), a word written only where its edit starts and it fits. `slice`'s
/// clamps are kept, so an edit past the end writes what the reference does.
/// `None` when there is no edit (`return s`).
pub fn apply_edits<T: Unit>(s: &[T], ranges: &[(usize, usize)], words: &[Word]) -> Option<Vec<T>> {
    if ranges.is_empty() && words.is_empty() {
        return None;
    }
    let mut edits: Vec<Word> = Vec::with_capacity(words.len() + ranges.len());
    edits.extend_from_slice(words);
    edits.extend(ranges.iter().map(|&(a, b)| (a, b, &b""[..])));
    edits.sort_by_key(|e| e.0);
    let n = s.len();
    let slice = |a: usize, b: usize| -> &[T] {
        let (a, b) = (a.min(n), b.min(n));
        if b > a {
            &s[a..b]
        } else {
            &[]
        }
    };
    let space = T::ascii(b' ');
    let mut out: Vec<T> = Vec::with_capacity(n);
    let mut last = 0;
    for &(start, to, word) in &edits {
        let from = start.max(last);
        if to <= from {
            continue;
        }
        let written: &[u8] = if from == start && word.len() <= to - from { word } else { b"" };
        out.extend_from_slice(slice(last, from));
        out.extend(written.iter().map(|&b| T::ascii(b)));
        out.extend(slice(from + written.len(), to).iter().map(|&u| {
            let c = u.code();
            if c == CH_CR || c == CH_LF {
                u
            } else {
                space
            }
        }));
        last = to;
    }
    out.extend_from_slice(slice(last, n));
    Some(out)
}

/// `classBefore`: the start of the `class` word before `i`, past
/// whitespace. `class` holds no `k`, so the compare is ASCII's ([`Kw`]).
pub fn class_before<T: Unit>(s: &[T], i: usize) -> Option<usize> {
    let mut j = i;
    while j > 0 && is_space(s[j - 1].code()) {
        j -= 1;
    }
    let w = j.checked_sub(5)?;
    (Kw::of(s, w, j).is(b"class") && (w == 0 || !is_ident_part(s[w - 1].code()))).then_some(w)
}

/// `MAY_NEED_FIXES`, `/\{\$|\[|\bfor\s+var\b|\bproperty\b|\brecord\b|\braise\b|\bgoto\b/i`,
/// on units or on the UTF-8 bytes ([`Seq`], `n` the sequence's length): the
/// reference's first test, exact. Without the `u` flag the `i` flag matches
/// an ASCII letter in its two ASCII cases and no unit from U+0080 up (`ſ`
/// and the Kelvin sign included); `\b` and `\w` are ASCII, so a byte of a
/// character outside ASCII is no word unit as its units are none; `\s+` is
/// JavaScript's, whose spaces are each one unit and one whole character of
/// the bytes. Any alternative matching anywhere is a match, so each is
/// looked for on its own: `[` and `{$` first, then a pass over the word
/// starts. `\s+` is greedy and `v` no space, so `for\s+var` has one way to
/// match from a `for`.
pub fn may_need_fixes<S: Seq + ?Sized>(s: &S, n: usize) -> bool {
    if s.find_ascii(b'[', 0).is_some() {
        return true;
    }
    let mut from = 0;
    while let Some(k) = s.find_ascii(b'{', from) {
        if s.ascii_at(k + 1) == Some(b'$') {
            return true;
        }
        from = k + 1;
    }
    let word = |i: usize| s.ascii_at(i).is_some_and(|b| crate::jstext::is_word(u16::from(b)));
    let ci = |i: usize, w: &[u8]| (0..w.len()).all(|x| s.ascii_at(i + x).is_some_and(|b| b.to_ascii_lowercase() == w[x]));
    let mut i = 0;
    let mut prev_word = false;
    while i < n {
        let here = word(i);
        if here && !prev_word {
            let bounded = |at: usize, w: &[u8]| ci(at, w) && !word(at + w.len());
            match s.ascii_at(i).map(|b| b.to_ascii_lowercase()) {
                Some(b'f') if ci(i, b"for") => {
                    let k = super::skip_spaces(s, i + 3);
                    if k > i + 3 && bounded(k, b"var") {
                        return true;
                    }
                }
                Some(b'p') if bounded(i, b"property") => return true,
                Some(b'r') if bounded(i, b"record") || bounded(i, b"raise") => return true,
                Some(b'g') if bounded(i, b"goto") => return true,
                _ => {}
            }
        }
        prev_word = here;
        i += 1;
    }
    false
}

/// [`may_need_fixes`] on the UTF-8 bytes, written for them. A match starts
/// at a `[`, at a `{` (the `$` after it is then tested), or at a word start
/// (a `\w` byte after none or at the text's start: `\b` holds before a word
/// unit there and only there) on `f`, `p`, `r` or `g` in either case, the
/// first letter of each keyword. Sixteen bytes at a time, each byte beside
/// the one before it, those places are found as a mask with no branch, and
/// only they are read whole. The tests read the three ([`may_need_fixes`] on
/// units and on bytes, and this) against each other and against the pattern.
pub fn may_need_fixes_bytes(b: &[u8]) -> bool {
    #[inline(always)]
    fn is_word(c: u8) -> bool {
        (c | 0x20).wrapping_sub(b'a') < 26 || c.wrapping_sub(b'0') < 10 || c == b'_'
    }
    #[inline(always)]
    fn may_start(c: u8, before: u8) -> bool {
        let l = c | 0x20;
        (c == b'[') | (c == b'{') | (((l == b'f') | (l == b'p') | (l == b'r') | (l == b'g')) & !is_word(before))
    }
    let n = b.len();
    let ci = |at: usize, w: &[u8]| b.get(at..at + w.len()).is_some_and(|x| x.eq_ignore_ascii_case(w));
    let bounded = |at: usize, w: &[u8]| ci(at, w) && !b.get(at + w.len()).is_some_and(|&c| is_word(c));
    // Whether a match starts at `i`, a place `may_start` found.
    let at = |i: usize| -> bool {
        match b[i] {
            b'[' => true,
            b'{' => b.get(i + 1) == Some(&b'$'),
            c => match c | 0x20 {
                b'f' => {
                    ci(i, b"for") && {
                        let k = super::skip_spaces(b, i + 3);
                        k > i + 3 && bounded(k, b"var")
                    }
                }
                b'p' => bounded(i, b"property"),
                b'r' => bounded(i, b"record") || bounded(i, b"raise"),
                _ => bounded(i, b"goto"),
            },
        }
    };
    if n == 0 {
        return false;
    }
    // The text's start: no byte before it, so no word.
    if may_start(b[0], b' ') && at(0) {
        return true;
    }
    let mut i = 1;
    while i + 16 <= n {
        let cur: &[u8; 16] = b[i..i + 16].try_into().expect("sixteen bytes");
        let before: &[u8; 16] = b[i - 1..i + 15].try_into().expect("sixteen bytes");
        let mut mask = 0u16;
        for k in 0..16 {
            mask |= u16::from(may_start(cur[k], before[k])) << k;
        }
        while mask != 0 {
            if at(i + mask.trailing_zeros() as usize) {
                return true;
            }
            mask &= mask - 1;
        }
        i += 16;
    }
    while i < n {
        if may_start(b[i], b[i - 1]) && at(i) {
            return true;
        }
        i += 1;
    }
    false
}

/// The cheap test of the hook: `MAY_NEED_FIXES` on the bytes (exact).
pub fn may_change(text: &str) -> bool {
    may_need_fixes_bytes(text.as_bytes())
}

/// The scanner's edits for a text: `preParsePascal` up to its `applyEdits`.
fn edits_of<T: Unit>(source: &[T]) -> Edits {
    let directives = index_of(source, b"{$", 0).is_some();
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    let mut words: Vec<Word> = Vec::new();
    let groups = if directives { conditional_groups(source) } else { Vec::new() };
    let group_at = GroupAt::new(&groups);
    // Per group: whether a case label is before its opening directive, for
    // one that comes where one statement goes (`label`).
    let mut label: Vec<Option<bool>> = vec![None; groups.len()];
    let mut labels = 0usize;
    // The end of each routine header whose conditional after it had its directives blanked.
    let mut blanked_after_header: Vec<usize> = Vec::new();
    // The last token read, start and end; `None` right after a declaration the scan read past.
    let mut last_at: Option<usize> = None;
    let mut last_end = 0usize;
    let n = source.len();
    let mut i = 0;
    while i < n {
        if let Some(k) = comment_or_string_end(source, i) {
            if source[i].code() == CH_QUOTE {
                last_at = Some(i);
                last_end = k;
            } else if let Some(at) = last_at {
                if cc(source, i + 1) == CH_DOLLAR {
                    if let Some(g) = group_at.get(i) {
                        let position = statement_position(source, at, last_end);
                        if position >= 0 {
                            if label[g].is_none() {
                                labels += 1;
                            }
                            label[g] = Some(position == 1);
                        }
                    }
                }
            }
            i = k;
            continue;
        }
        let c = source[i].code();
        if is_ident_start(c) {
            let e = word_end(source, i + 1);
            let len = e - i;
            let word = if (6..=11).contains(&len) { Kw::of(source, i, e) } else { Kw::EMPTY };
            // `operator` is no reserved word in Delphi (a call `Operator([1, 2])` is
            // code), so it starts a header only after `class`.
            if is_routine_keyword(word.w()) && (!word.is(b"operator") || class_before(source, i).is_some()) {
                let open = skip_trivia(source, routine_name_end(source, e));
                let next = if cc(source, open) == CH_LPAREN { scan_parameter_list(source, open, &mut ranges) } else { e };
                if !groups.is_empty() {
                    if let Some(header_end) = semicolon_end(source, next, MAX_HEADER_PART_LENGTH) {
                        let before = ranges.len();
                        blank_conditionals_after_header(source, header_end, &groups, &group_at, &mut ranges);
                        if ranges.len() > before {
                            blanked_after_header.push(header_end);
                        }
                    }
                }
                i = next;
                last_at = None;
                continue;
            } else if word.is(b"property") {
                i = scan_property_override(source, i, e, &mut ranges);
                last_at = None;
                continue;
            } else if word.is(b"record") {
                i = scan_anonymous_record(source, i, e, &mut ranges, &mut words);
                last_at = None;
                continue;
            } else if len == 3 && Kw::of(source, i, e).is(b"for") {
                i = scan_for_in_variable(source, e, &mut ranges);
                last_at = None;
                continue;
            } else if len == 5 && Kw::of(source, i, e).is(b"raise") {
                // A re-raise: blanked, or an empty statement where one must end a list (`else raise end`).
                let next = skip_trivia(source, e);
                let after = lower_word_at(source, next);
                if cc(source, next) == CH_SEMI || after.is(b"else") {
                    ranges.push((i, e));
                } else if is_label_end(after.w()) {
                    words.push((i, e, b";"));
                }
            } else {
                let mut colon = e;
                while cc(source, colon) == CH_SPACE || cc(source, colon) == CH_TAB {
                    colon += 1;
                }
                // A label ending its block (`quit: end;`), not an assembler one (`@z:`).
                if cc(source, colon) == CH_COLON
                    && cc(source, colon + 1) != CH_EQ
                    && cb(source, i) != CH_AT
                    && is_label_end(lower_word_at(source, skip_trivia(source, colon + 1)).w())
                {
                    ranges.push((i, colon + 1));
                }
            }
            last_at = Some(i);
            last_end = e;
            i = e;
        } else if (48..=57).contains(&c) {
            last_at = Some(i);
            i = word_end(source, i + 1); // a number
            last_end = i;
        } else if is_space(c) {
            i += 1;
        } else {
            last_at = Some(i);
            i += if c == CH_COLON && cc(source, i + 1) == CH_EQ { 2 } else { 1 };
            last_end = i;
        }
    }
    if !groups.is_empty() {
        let resolved = blank_duplicate_begins(source, &groups, &mut ranges);
        if resolved.contains(&true) && !blanked_after_header.is_empty() {
            // A range pushed here is a group's directive: the index takes their starts.
            let more = groups.iter().flat_map(|g| g.bounds.iter().step_by(2).copied());
            let mut blanked = EndIndex::new(&ranges, more);
            for &header_end in &blanked_after_header {
                blank_conditionals_left_after_header(source, header_end, &groups, &group_at, &resolved, &mut ranges, &mut blanked);
            }
        }
        if labels > 0 {
            wrap_alternative_statements(source, &groups, &label, &ranges, &mut words);
        }
    }
    (ranges, words)
}

/// `preParsePascal(source)` on a sequence of units, after its first test:
/// the units it writes, or `None` for no edit. An edit may write the units
/// that were there (a blank over spaces); the caller compares.
pub fn pre_parse_units<T: Unit>(source: &[T]) -> Option<Vec<T>> {
    let (ranges, words) = edits_of(source);
    apply_edits(source, &ranges, &words)
}

/// `preParsePascal(source)` on a whole file's text: the text it writes, or
/// `None` for the text as it is. An ASCII text is read on its bytes, any
/// other on its UTF-16 units; the first test is read on the bytes either
/// way. `Err` is the `defer:` of an output that is not well-formed UTF-16,
/// which this hook cannot write (`no_half_pair` tests): every edit starts
/// and ends beside an ASCII unit, at a word's start or end, or at an end of
/// the text, and a word runs over every unit from U+0080 up, so a pair is
/// blanked whole or not at all.
pub fn pre_parse(text: &str) -> Result<Option<String>, String> {
    if !may_change(text) {
        return Ok(None);
    }
    if text.is_ascii() {
        let bytes = text.as_bytes();
        return Ok(match pre_parse_units(bytes) {
            Some(out) if out.as_slice() != bytes => {
                // Every unit written is ASCII: a byte of the text or one of a word or a space.
                Some(String::from_utf8(out).map_err(|_| super::ILL_FORMED.to_string())?)
            }
            _ => None,
        });
    }
    let units = super::units_of(text);
    match pre_parse_units(units.as_slice()) {
        Some(out) if out != units => Ok(Some(super::units_to_string(&out)?)),
        _ => Ok(None),
    }
}

// --- test support: each function alone (`debugPreParseStep`) -----------------

/// The integer arguments of a step: `arg` as comma-separated numbers.
fn ints(arg: &str) -> Result<Vec<usize>, String> {
    arg.split(',')
        .filter(|a| !a.trim().is_empty())
        .map(|a| a.trim().parse::<usize>().map_err(|e| format!("bad argument {a:?}: {e}")))
        .collect()
}

fn json_index(i: Option<usize>) -> String {
    i.map_or("-1".to_string(), |i| i.to_string())
}

fn json_ranges(ranges: &[(usize, usize)]) -> String {
    let flat: Vec<String> = ranges.iter().flat_map(|&(a, b)| [a.to_string(), b.to_string()]).collect();
    format!("[{}]", flat.join(","))
}

fn json_words(words: &[Word]) -> String {
    let items: Vec<String> = words
        .iter()
        .map(|&(a, b, w)| {
            let mut s = String::new();
            crate::doc::values::push_json_str(&mut s, std::str::from_utf8(w).unwrap_or(""));
            format!("[{a},{b},{s}]")
        })
        .collect();
    format!("[{}]", items.join(","))
}

/// Units as a JSON string, every unit outside printable ASCII escaped, so
/// half of a surrogate pair (which `applyEdits` alone can write, given a
/// range that cuts a pair) reads back as the unit it is.
fn json_units(units: &[u16]) -> String {
    let mut s = String::with_capacity(units.len() + 2);
    s.push('"');
    for &u in units {
        match u {
            0x20..=0x7E if u != u16::from(b'"') && u != u16::from(b'\\') => s.push(u as u8 as char),
            _ => s.push_str(&format!("\\u{u:04x}")),
        }
    }
    s.push('"');
    s
}

/// The ranges and the words of an edit list.
type Edits = (Vec<(usize, usize)>, Vec<Word>);

/// `apply_edits`' argument: the ranges as comma-separated numbers on the
/// first line, then a line `from,to,word` for each word (the word is the
/// rest of its line). The words are leaked: test support only.
fn edits_arg(arg: &str) -> Result<Edits, String> {
    let mut lines = arg.split('\n');
    let flat = ints(lines.next().unwrap_or(""))?;
    if flat.len() % 2 != 0 {
        return Err("ranges come in pairs".to_string());
    }
    let ranges = flat.as_chunks::<2>().0.iter().map(|&[a, b]| (a, b)).collect();
    let mut words = Vec::new();
    for line in lines {
        let mut parts = line.splitn(3, ',');
        let a = parts.next().unwrap_or("").parse::<usize>().map_err(|e| e.to_string())?;
        let b = parts.next().unwrap_or("").parse::<usize>().map_err(|e| e.to_string())?;
        let w: &'static [u8] = Box::leak(parts.next().unwrap_or("").as_bytes().to_vec().into_boxed_slice());
        words.push((a, b, w));
    }
    Ok((ranges, words))
}

/// One function of the hook alone, on `units`, for `debugPreParseStep`:
/// `None` when `name` is none of Pascal's. The answer is JSON: an index (-1
/// for none), a boolean, a number, `{"next", "ranges", "words"}` for a scan
/// (ranges flat, as the reference pushes them), the groups for
/// `conditional_groups`, a text for `apply_edits` and `pre_parse_pascal`.
pub fn debug_step(name: &str, units: &[u16], arg: &str) -> Option<Result<String, String>> {
    let a = || ints(arg);
    let one = |f: &dyn Fn(&[usize]) -> String| -> Result<String, String> {
        let v = a()?;
        Ok(f(&v))
    };
    let scan = |next: usize, ranges: &[(usize, usize)], words: &[Word]| {
        format!("{{\"next\":{next},\"ranges\":{},\"words\":{}}}", json_ranges(ranges), json_words(words))
    };
    let text_json = |out: Option<Vec<u16>>| -> Result<String, String> {
        let t = match out {
            Some(o) => super::units_to_string(&o)?,
            None => super::units_to_string(units)?,
        };
        let mut s = String::new();
        crate::doc::values::push_json_str(&mut s, &t);
        Ok(s)
    };
    let arg_at = |v: &[usize], k: usize| v.get(k).copied().unwrap_or(0);
    Some(match name {
        "pre_parse_pascal" => {
            if !may_need_fixes(units, units.len()) {
                text_json(None)
            } else {
                text_json(pre_parse_units(units))
            }
        }
        "may_need_fixes" => Ok(may_need_fixes(units, units.len()).to_string()),
        "may_need_fixes_bytes" => {
            let t = match super::units_to_string(units) {
                Ok(t) => t,
                Err(e) => return Some(Err(e)),
            };
            let generic = may_need_fixes(t.as_bytes(), t.len());
            let bytes = may_need_fixes_bytes(t.as_bytes());
            if generic != bytes {
                return Some(Err(format!("the two readings of the bytes differ: {generic} {bytes}")));
            }
            Ok(bytes.to_string())
        }
        "comment_or_string_end" => one(&|v| json_index(comment_or_string_end(units, arg_at(v, 0)))),
        "token_end_before" => one(&|v| token_end_before(units, arg_at(v, 0)).to_string()),
        "word_start_before" => one(&|v| json_index(word_start_before(units, arg_at(v, 0)))),
        "semicolon_end" => one(&|v| json_index(semicolon_end(units, arg_at(v, 0), arg_at(v, 1)))),
        "attribute_end" => one(&|v| json_index(attribute_end(units, arg_at(v, 0)))),
        "routine_name_end" => one(&|v| routine_name_end(units, arg_at(v, 0)).to_string()),
        "scan_parameter_list" => one(&|v| {
            let mut ranges = Vec::new();
            let next = scan_parameter_list(units, arg_at(v, 0), &mut ranges);
            scan(next, &ranges, &[])
        }),
        "scan_for_in_variable" => one(&|v| {
            let mut ranges = Vec::new();
            let next = scan_for_in_variable(units, arg_at(v, 0), &mut ranges);
            scan(next, &ranges, &[])
        }),
        "scan_property_override" => one(&|v| {
            let mut ranges = Vec::new();
            let next = scan_property_override(units, arg_at(v, 0), arg_at(v, 1), &mut ranges);
            scan(next, &ranges, &[])
        }),
        "scan_anonymous_record" => one(&|v| {
            let (mut ranges, mut words) = (Vec::new(), Vec::new());
            let next = scan_anonymous_record(units, arg_at(v, 0), arg_at(v, 1), &mut ranges, &mut words);
            scan(next, &ranges, &words)
        }),
        "conditional_groups" => {
            let groups = conditional_groups(units);
            let items: Vec<String> = groups
                .iter()
                .map(|g| {
                    let b: Vec<String> = g.bounds.iter().map(|x| x.to_string()).collect();
                    let n: Vec<&str> = g.nested.iter().map(|&x| if x { "true" } else { "false" }).collect();
                    format!("{{\"bounds\":[{}],\"nested\":[{}]}}", b.join(","), n.join(","))
                })
                .collect();
            Ok(format!("[{}]", items.join(",")))
        }
        "conditional_kind" => one(&|v| conditional_kind(units, arg_at(v, 0)).to_string()),
        "holds_body" => one(&|v| holds_body(units, arg_at(v, 0), arg_at(v, 1)).to_string()),
        "holds_block" => one(&|v| holds_block(units, arg_at(v, 0), arg_at(v, 1)).to_string()),
        // `arg`: from, to, then the blanked spans' bounds.
        "open_blocks" => one(&|v| {
            let blanked: Vec<(usize, usize)> = v.get(2..).unwrap_or(&[]).as_chunks::<2>().0.iter().map(|&[a, b]| (a, b)).collect();
            match open_blocks(units, arg_at(v, 0), arg_at(v, 1), &blanked) {
                None => "null".to_string(),
                Some(open) => format!("[{}]", open.iter().map(|(a, k)| format!("[{a},{k}]")).collect::<Vec<_>>().join(",")),
            }
        }),
        "statements_shape" => one(&|v| statements_shape(units, arg_at(v, 0), arg_at(v, 1), arg_at(v, 2) != 0).to_string()),
        "statement_position" => one(&|v| statement_position(units, arg_at(v, 0), arg_at(v, 1)).to_string()),
        "record_end" => one(&|v| json_index(record_end(units, arg_at(v, 0)))),
        "anonymous_record_decl_start" => one(&|v| json_index(anonymous_record_decl_start(units, arg_at(v, 0)))),
        "class_before" => one(&|v| json_index(class_before(units, arg_at(v, 0)))),
        "apply_edits" => match edits_arg(arg) {
            Ok((ranges, words)) => Ok(json_units(&apply_edits(units, &ranges, &words).unwrap_or_else(|| units.to_vec()))),
            Err(e) => Err(e),
        },
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    /// The hook on a text, both paths where the text is ASCII.
    fn pp(s: &str) -> String {
        let units = u(s);
        let out16 = if may_need_fixes(units.as_slice(), units.len()) { pre_parse_units(units.as_slice()) } else { None };
        let s16 = out16.map_or_else(|| s.to_string(), |o| String::from_utf16(&o).unwrap());
        if s.is_ascii() {
            let out8 = if may_need_fixes(s.as_bytes(), s.len()) { pre_parse_units(s.as_bytes()) } else { None };
            let s8 = out8.map_or_else(|| s.to_string(), |o| String::from_utf8(o).unwrap());
            assert_eq!(s8, s16, "the byte path and the unit path differ on {s:?}");
        }
        let whole = pre_parse(s).unwrap().unwrap_or_else(|| s.to_string());
        assert_eq!(whole, s16, "{s:?}");
        s16
    }

    /// Expectations below were taken from `preParsePascal` run in Node.
    #[test]
    fn each_fix_on_its_shape() {
        // A parameter attribute, before and after a modifier.
        assert_eq!(pp("procedure P(const [ref] A: Integer; [X('a;b')] B: T);"), "procedure P(const       A: Integer;            B: T);");
        // for var … in, with a type.
        assert_eq!(pp("for var I: TPair<A, B> in L do"), "for     I              in L do");
        assert_eq!(pp("for var I := 0 to 3 do"), "for var I := 0 to 3 do");
        // A property override, with `class` before it.
        assert_eq!(pp("class property Cursor default crIBeam;"), "                                      ");
        assert_eq!(pp("property Items[I: Integer]: T;"), "property Items[I: Integer]: T;");
        // A re-raise, and a raise before `end`.
        assert_eq!(pp("except raise; end"), "except      ; end");
        assert_eq!(pp("else raise end"), "else ;     end");
        // A label before end.
        assert_eq!(pp("quit: end; goto quit;"), "      end; goto quit;");
        assert_eq!(pp("@quit: end; goto x;"), "@quit: end; goto x;");
        // An anonymous record.
        assert_eq!(pp("var R: packed record A: Integer; end;"), "var R: string                       ;");
        assert_eq!(pp("type T = class F: record A: Integer end end;"), "type T = class F: string            ;   end;");
    }

    /// `toLowerCase()` with the Kelvin sign and U+0130 (taken from Node).
    #[test]
    fn kelvin_is_k_and_dotted_i_is_no_letter() {
        assert!(Kw::of(&u("PAC\u{212A}ED"), 0, 6).is(b"packed"));
        assert!(Kw::of(&u("IOCHEC\u{212A}"), 0, 7).is(b"iocheck"));
        assert!(!Kw::of(&u("\u{130}F"), 0, 2).is(b"if"));
        assert!(Kw::of(&u("\u{130}F"), 0, 2).w() == [0xFF]);
        assert_eq!(pp("var R: pac\u{212A}ed record A: Integer; end;"), "var R: string                       ;");
        assert_eq!(
            pp("procedure P; {$IFDEF X} inline; {$ENDIF}\nprocedure Q; iochec\u{212A}; {$IFDEF Y} var a: b; {$ENDIF}"),
            "procedure P;            inline;         \nprocedure Q; iochec\u{212A};            var a: b;         "
        );
    }

    #[test]
    fn reads_past_the_ends() {
        let s = u("}");
        assert_eq!(token_end_before(&s, 1), 1);
        let s = u("(*)");
        // lastIndexOf('(*', 0) is 0 (the `*)` and the `(*` overlap).
        assert_eq!(token_end_before(&s, 3), 0);
        assert_eq!(last_index_of(&u("{ab"), b"{", -5), Some(0));
        assert_eq!(last_index_of(&u("x{"), b"{", -1), None);
        assert_eq!(last_index_of(&u("ab"), b"(*", 5), None);
        assert_eq!(comment_or_string_end(&u("'ab"), 0), Some(3));
        assert_eq!(comment_or_string_end(&u("'a''"), 0), Some(4));
        assert_eq!(comment_or_string_end(&u("{x"), 0), Some(2));
        assert_eq!(comment_or_string_end(&u("(*x*"), 0), Some(4));
        assert_eq!(comment_or_string_end(&u("//x\ny"), 0), Some(3));
        assert_eq!(comment_or_string_end(&u("("), 0), None);
        assert_eq!(conditional_kind(&u("{$"), 0), COND_NONE);
        assert_eq!(conditional_kind(&u("{$IF"), 0), COND_OPEN);
        assert_eq!(statement_position(&u("x:"), 1, 2), 1);
        assert_eq!(class_before(&u("class"), 5), Some(0));
        assert_eq!(class_before(&u("clas"), 4), None);
        assert_eq!(pp(""), "");
        assert_eq!(pp("["), "[");
    }

    #[test]
    fn the_first_test_is_the_pattern() {
        for (text, want) in [
            ("", false),
            ("[", true),
            ("{$", true),
            ("{ $", false),
            ("for var", true),
            ("FOR\u{A0}\u{2028}VAR x", true),
            ("forvar", false),
            ("for var1", false),
            ("xfor var", false),
            ("éfor var", true),
            ("for\u{85}var", false),
            ("_property", false),
            ("property_", false),
            ("Property", true),
            ("recorD.", true),
            ("raise;", true),
            ("goto1", false),
            ("a goto", true),
            ("pac\u{212A}ed", false),
            ("ſor var", false),
        ] {
            let units = u(text);
            assert_eq!(may_need_fixes(units.as_slice(), units.len()), want, "{text:?} units");
            assert_eq!(may_need_fixes(text.as_bytes(), text.len()), want, "{text:?} bytes");
            assert_eq!(may_need_fixes_bytes(text.as_bytes()), want, "{text:?} bytes, the byte reading");
        }
        // The byte reading's blocks: every place of a match about a block's edge, after a word or not.
        for core in ["{$", "[", "for var", "For\u{A0}vaR", "property", "record", "raise", "goto", "forvar", "gotox", "é", "{ $"] {
            for pad in 0..40 {
                for fill in [" ", "x", "é", "_"] {
                    for tail in ["", " ", "1", "é"] {
                        let text = format!("{}{core}{tail}", fill.repeat(pad));
                        let units = u(&text);
                        let want = may_need_fixes(units.as_slice(), units.len());
                        assert_eq!(may_need_fixes(text.as_bytes(), text.len()), want, "{text:?}");
                        assert_eq!(may_need_fixes_bytes(text.as_bytes()), want, "{text:?}");
                    }
                }
            }
        }
    }

    #[test]
    fn edits_sort_stably_words_first() {
        let s = u("abcdefghij");
        let t = |r: &[(usize, usize)], w: &[Word]| apply_edits(&s, r, w).map(|o| String::from_utf16(&o).unwrap());
        assert_eq!(t(&[], &[]), None);
        // A word and a range at one start: the word first.
        assert_eq!(t(&[(2, 6)], &[(2, 6, b"XY")]).as_deref(), Some("abXY  ghij"));
        // Overlapping, nested, empty and out-of-order ranges.
        assert_eq!(t(&[(5, 7), (1, 3), (2, 6), (4, 4), (8, 9), (8, 8)], &[]).as_deref(), Some("a      h j"));
        // A word clipped by a range before it is blanked; a word that does not fit too.
        assert_eq!(t(&[(1, 4)], &[(3, 6, b"QQ"), (7, 8, b"LONG")]).as_deref(), Some("a     g ij"));
        // An edit past the end, as slice clamps it.
        assert_eq!(t(&[(8, 20)], &[]).as_deref(), Some("abcdefgh  "));
        // \r and \n are kept, a pair blanked by units.
        let s2 = u("a\r\nb\u{1F600}c");
        assert_eq!(String::from_utf16(&apply_edits(&s2, &[(0, 7)], &[]).unwrap()).unwrap(), " \r\n    ");
    }

    /// No edit can split a surrogate pair: a pair beside every construct
    /// the hook rewrites stays whole.
    #[test]
    fn no_half_pair() {
        let shapes = [
            "procedure P(const [ref😀] A😀: T; [X('😀')] B: T);",
            "for var I😀: T😀 in L do",
            "property 😀X default 😀;",
            "😀raise; 😀raise end",
            "q😀: end;",
            "var R: packed record A😀: Integer end;",
            "procedure P; {$IFDEF X😀} var a: b; {$ENDIF😀}\nbegin end;",
            "case X of 1: {$IFDEF U} A😀 {$ELSE} B😀 {$ENDIF}; end;",
            "{$IFDEF A} asm 😀 end {$ELSE} begin 😀 {$ENDIF} end;",
        ];
        for shape in shapes {
            for text in [shape.to_string(), format!("😀{shape}😀")] {
                let out = pre_parse(&text).expect("no deferral");
                if let Some(t) = out {
                    let (a, b) = (u(&text), u(&t));
                    assert_eq!(a.len(), b.len(), "{text:?}");
                    for (k, (&x, &y)) in a.iter().zip(&b).enumerate() {
                        if (0xD800..0xE000).contains(&y) {
                            assert_eq!(x, y, "{text:?} at {k}");
                        }
                    }
                }
            }
        }
    }

    /// The index answers `blankedEnd` and `overlapsRange` as the passes over
    /// the ranges do, on ranges overlapping, nested, empty and repeated, as
    /// they are added.
    #[test]
    fn the_index_answers_as_the_passes() {
        let mut seed = 7u64;
        let mut next = |m: usize| {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((seed >> 33) as usize) % m
        };
        for _ in 0..300 {
            let n = 1 + next(40);
            let mut ranges: Vec<(usize, usize)> = (0..next(12))
                .map(|_| {
                    let a = next(n);
                    (a, a + next(8))
                })
                .collect();
            let more: Vec<usize> = (0..6).map(|_| next(n)).collect();
            let mut index = EndIndex::new(&ranges, more.iter().copied());
            for step in 0..8 {
                for i in 0..n + 10 {
                    assert_eq!(index.blanked_end(i), blanked_end(&ranges, i), "{ranges:?} {i}");
                    for to in i..n + 10 {
                        assert_eq!(index.overlaps(i, to), overlaps_range(&ranges, i, to), "{ranges:?} {i} {to}");
                    }
                }
                let a = more[step % more.len()];
                let r = (a, a + next(6));
                ranges.push(r);
                index.push(r.0, r.1);
            }
        }
    }

    #[test]
    fn limits() {
        // MAX_ATTRIBUTE_LENGTH: the group from `[` to after `]` within 2,000 units.
        let at = |n: usize| format!("procedure P([A('{}')] B: T);", "x".repeat(n));
        // The `]` of `[A('` + n + `')]` is at n + 6 from the `[`: read while n + 6 < 2,000 (from Node).
        let under = pp(&at(1993));
        let over = pp(&at(1994));
        assert!(!under.contains("[A("));
        assert!(over.contains("[A("));
    }
}
