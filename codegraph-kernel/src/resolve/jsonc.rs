//! `parse(text, [], { allowTrailingComma: true })` of the `jsonc-parser`
//! package (3.3.1, `lib/umd/impl/scanner.js` and `parser.js`), written
//! statement for statement on UTF-16 code units, for the one value
//! import-resolver.ts reads from it: `pyrightconfig.json`'s `extraPaths`
//! (`pyrightExtraPaths`).
//!
//! The parser is fault tolerant: an error is recorded and parsing goes on,
//! skipping to a `}`, `]` or `,` as the reference skips, so a text that is not
//! JSON still gives a value. What the reference does with the visitor's
//! answers is kept too:
//!
//! - a property is set with `currentParent[name] = value` on a plain object, so
//!   a key written twice keeps its last value, and the key `__proto__` sets the
//!   object's prototype when the value is an object or an array (and is
//!   ignored for any other value): `config.extraPaths` is then read through
//!   that prototype when the object has no own `extraPaths`;
//! - the top value is `currentParent[0]` of the list the visitor starts with.
//!
//! The reference recurses once per level of nesting and would throw a
//! `RangeError` past the engine's stack; the port answers `None` (not exact)
//! past [`MAX_DEPTH`] levels, far below any stack the reference runs on.

/// Levels of nesting the port reads; past them it answers `None`.
pub const MAX_DEPTH: usize = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Tok {
    OpenBrace = 1,
    CloseBrace = 2,
    OpenBracket = 3,
    CloseBracket = 4,
    Comma = 5,
    Colon = 6,
    Null = 7,
    True = 8,
    False = 9,
    Str = 10,
    Num = 11,
    LineComment = 12,
    BlockComment = 13,
    LineBreak = 14,
    Trivia = 15,
    Unknown = 16,
    Eof = 17,
}

/// The scanner's error after a token (`ScanError`).
#[derive(Clone, Copy, PartialEq, Eq)]
enum ScanError {
    None,
    UnexpectedEndOfComment,
    UnexpectedEndOfString,
    UnexpectedEndOfNumber,
    InvalidUnicode,
    InvalidEscapeCharacter,
    InvalidCharacter,
}

struct Scanner<'t> {
    text: &'t [u16],
    pos: usize,
    value: Vec<u16>,
    token: Tok,
    scan_error: ScanError,
}

fn is_white_space(ch: i32) -> bool {
    ch == 32 || ch == 9
}
fn is_line_break(ch: i32) -> bool {
    ch == 10 || ch == 13
}
fn is_digit(ch: i32) -> bool {
    (48..=57).contains(&ch)
}

impl<'t> Scanner<'t> {
    fn at(&self, i: usize) -> i32 {
        self.text.get(i).map_or(-1, |&c| c as i32)
    }

    fn scan_hex_digits(&mut self, count: usize) -> i32 {
        let mut digits = 0;
        let mut value: i32 = 0;
        while digits < count {
            let ch = self.at(self.pos);
            if (48..=57).contains(&ch) {
                value = value * 16 + ch - 48;
            } else if (65..=70).contains(&ch) {
                value = value * 16 + ch - 65 + 10;
            } else if (97..=102).contains(&ch) {
                value = value * 16 + ch - 97 + 10;
            } else {
                break;
            }
            self.pos += 1;
            digits += 1;
        }
        if digits < count {
            value = -1;
        }
        value
    }

    fn scan_number(&mut self) {
        let len = self.text.len();
        if self.at(self.pos) == 48 {
            self.pos += 1;
        } else {
            self.pos += 1;
            while self.pos < len && is_digit(self.at(self.pos)) {
                self.pos += 1;
            }
        }
        if self.pos < len && self.at(self.pos) == 46 {
            self.pos += 1;
            if self.pos < len && is_digit(self.at(self.pos)) {
                self.pos += 1;
                while self.pos < len && is_digit(self.at(self.pos)) {
                    self.pos += 1;
                }
            } else {
                self.scan_error = ScanError::UnexpectedEndOfNumber;
                return;
            }
        }
        if self.pos < len && (self.at(self.pos) == 69 || self.at(self.pos) == 101) {
            self.pos += 1;
            // `pos < len && ch === '+' || ch === '-'`, as written.
            if (self.pos < len && self.at(self.pos) == 43) || self.at(self.pos) == 45 {
                self.pos += 1;
            }
            if self.pos < len && is_digit(self.at(self.pos)) {
                self.pos += 1;
                while self.pos < len && is_digit(self.at(self.pos)) {
                    self.pos += 1;
                }
            } else {
                self.scan_error = ScanError::UnexpectedEndOfNumber;
            }
        }
    }

    fn scan_string(&mut self) -> Vec<u16> {
        let len = self.text.len();
        let mut result: Vec<u16> = Vec::new();
        let mut start = self.pos;
        loop {
            if self.pos >= len {
                result.extend_from_slice(&self.text[start..self.pos]);
                self.scan_error = ScanError::UnexpectedEndOfString;
                break;
            }
            let ch = self.at(self.pos);
            if ch == 34 {
                result.extend_from_slice(&self.text[start..self.pos]);
                self.pos += 1;
                break;
            }
            if ch == 92 {
                result.extend_from_slice(&self.text[start..self.pos]);
                self.pos += 1;
                if self.pos >= len {
                    self.scan_error = ScanError::UnexpectedEndOfString;
                    break;
                }
                let ch2 = self.at(self.pos);
                self.pos += 1;
                match ch2 {
                    34 => result.push(34),
                    92 => result.push(92),
                    47 => result.push(47),
                    98 => result.push(8),
                    102 => result.push(12),
                    110 => result.push(10),
                    114 => result.push(13),
                    116 => result.push(9),
                    117 => {
                        let ch3 = self.scan_hex_digits(4);
                        if ch3 >= 0 {
                            result.push(ch3 as u16);
                        } else {
                            self.scan_error = ScanError::InvalidUnicode;
                        }
                    }
                    _ => self.scan_error = ScanError::InvalidEscapeCharacter,
                }
                start = self.pos;
                continue;
            }
            if (0..=0x1f).contains(&ch) {
                if is_line_break(ch) {
                    result.extend_from_slice(&self.text[start..self.pos]);
                    self.scan_error = ScanError::UnexpectedEndOfString;
                    break;
                } else {
                    self.scan_error = ScanError::InvalidCharacter;
                }
            }
            self.pos += 1;
        }
        result
    }

    fn is_unknown_content_character(code: i32) -> bool {
        if is_white_space(code) || is_line_break(code) {
            return false;
        }
        !matches!(code, 125 | 93 | 123 | 91 | 34 | 58 | 44 | 47)
    }

    fn scan(&mut self) -> Tok {
        let len = self.text.len();
        self.value.clear();
        self.scan_error = ScanError::None;
        let token_offset = self.pos;
        if self.pos >= len {
            self.token = Tok::Eof;
            return self.token;
        }
        let mut code = self.at(self.pos);
        if is_white_space(code) {
            loop {
                self.pos += 1;
                code = self.at(self.pos);
                if !is_white_space(code) {
                    break;
                }
            }
            self.token = Tok::Trivia;
            return self.token;
        }
        if is_line_break(code) {
            self.pos += 1;
            if code == 13 && self.at(self.pos) == 10 {
                self.pos += 1;
            }
            self.token = Tok::LineBreak;
            return self.token;
        }
        self.token = match code {
            123 => {
                self.pos += 1;
                Tok::OpenBrace
            }
            125 => {
                self.pos += 1;
                Tok::CloseBrace
            }
            91 => {
                self.pos += 1;
                Tok::OpenBracket
            }
            93 => {
                self.pos += 1;
                Tok::CloseBracket
            }
            58 => {
                self.pos += 1;
                Tok::Colon
            }
            44 => {
                self.pos += 1;
                Tok::Comma
            }
            34 => {
                self.pos += 1;
                self.value = self.scan_string();
                Tok::Str
            }
            47 => {
                if self.at(self.pos + 1) == 47 {
                    self.pos += 2;
                    while self.pos < len {
                        if is_line_break(self.at(self.pos)) {
                            break;
                        }
                        self.pos += 1;
                    }
                    Tok::LineComment
                } else if self.at(self.pos + 1) == 42 {
                    self.pos += 2;
                    let safe_length = len - 1;
                    let mut closed = false;
                    while self.pos < safe_length {
                        let ch = self.at(self.pos);
                        if ch == 42 && self.at(self.pos + 1) == 47 {
                            self.pos += 2;
                            closed = true;
                            break;
                        }
                        self.pos += 1;
                        if is_line_break(ch) && ch == 13 && self.at(self.pos) == 10 {
                            self.pos += 1;
                        }
                    }
                    if !closed {
                        self.pos += 1;
                        self.scan_error = ScanError::UnexpectedEndOfComment;
                    }
                    Tok::BlockComment
                } else {
                    self.pos += 1;
                    Tok::Unknown
                }
            }
            45 | 48..=57 => {
                if code == 45 {
                    self.pos += 1;
                    if self.pos == len || !is_digit(self.at(self.pos)) {
                        self.token = Tok::Unknown;
                        return self.token;
                    }
                }
                self.scan_number();
                Tok::Num
            }
            _ => {
                while self.pos < len && Self::is_unknown_content_character(code) {
                    self.pos += 1;
                    code = self.at(self.pos);
                }
                if token_offset != self.pos {
                    let word = &self.text[token_offset..self.pos];
                    let is = |s: &str| s.encode_utf16().eq(word.iter().copied());
                    if is("true") {
                        Tok::True
                    } else if is("false") {
                        Tok::False
                    } else if is("null") {
                        Tok::Null
                    } else {
                        Tok::Unknown
                    }
                } else {
                    self.pos += 1;
                    Tok::Unknown
                }
            }
        };
        self.token
    }
}

/// A value the visitor builds. Objects and arrays are shared (`Rc`): a
/// `__proto__` assignment makes an object another's prototype, and the object
/// keeps being filled after it is assigned.
#[derive(Clone)]
enum V {
    Scalar,
    Null,
    Str(Vec<u16>),
    Arr(std::rc::Rc<std::cell::RefCell<Vec<V>>>),
    Obj(std::rc::Rc<std::cell::RefCell<Obj>>),
}

#[derive(Default)]
struct Obj {
    props: Vec<(Vec<u16>, V)>,
    /// `None`: `Object.prototype`. A prototype that is an array reads nothing a key can name here.
    proto: Option<V>,
}

struct Parser<'t> {
    s: Scanner<'t>,
    /// `currentParent`: the root list, an array, or an object.
    current_parent: V,
    current_property: Option<Vec<u16>>,
    previous_parents: Vec<V>,
    too_deep: bool,
    depth: usize,
}

fn is_proto(k: &[u16]) -> bool {
    "__proto__".encode_utf16().eq(k.iter().copied())
}

impl<'t> Parser<'t> {
    fn on_value(&mut self, value: V) {
        match &self.current_parent {
            V::Arr(a) => a.borrow_mut().push(value),
            V::Obj(o) => {
                if let Some(p) = &self.current_property {
                    let mut o = o.borrow_mut();
                    if is_proto(p) {
                        // The `__proto__` setter: an object (or array) becomes the
                        // prototype, `null` ends the chain (no `extraPaths` past it,
                        // as past `Object.prototype`); any other value is ignored.
                        match value {
                            V::Obj(_) | V::Arr(_) => o.proto = Some(value),
                            V::Null => o.proto = None,
                            _ => {}
                        }
                    } else if let Some(slot) = o.props.iter_mut().find(|(k, _)| k == p) {
                        slot.1 = value;
                    } else {
                        o.props.push((p.clone(), value));
                    }
                }
            }
            _ => {}
        }
    }

    fn scan_next(&mut self) -> Tok {
        loop {
            let token = self.s.scan();
            // Errors are recorded and dropped by the caller (`errors` is never read).
            match token {
                Tok::LineComment | Tok::BlockComment | Tok::Trivia | Tok::LineBreak | Tok::Unknown => {}
                _ => return token,
            }
        }
    }

    /// `handleError(error, skipUntilAfter, skipUntil)`.
    fn handle_error(&mut self, skip_until_after: &[Tok], skip_until: &[Tok]) {
        if skip_until_after.len() + skip_until.len() > 0 {
            let mut token = self.s.token;
            while token != Tok::Eof {
                if skip_until_after.contains(&token) {
                    self.scan_next();
                    break;
                } else if skip_until.contains(&token) {
                    break;
                }
                token = self.scan_next();
            }
        }
    }

    fn parse_string(&mut self, is_value: bool) -> bool {
        let value = self.s.value.clone();
        if is_value {
            self.on_value(V::Str(value));
        } else {
            self.current_property = Some(value);
        }
        self.scan_next();
        true
    }

    fn parse_literal(&mut self) -> bool {
        match self.s.token {
            Tok::Null => self.on_value(V::Null),
            Tok::Num | Tok::True | Tok::False => self.on_value(V::Scalar),
            _ => return false,
        }
        self.scan_next();
        true
    }

    fn parse_property(&mut self) -> bool {
        if self.s.token != Tok::Str {
            self.handle_error(&[], &[Tok::CloseBrace, Tok::Comma]);
            return false;
        }
        self.parse_string(false);
        if self.s.token == Tok::Colon {
            self.scan_next();
            if !self.parse_value() {
                self.handle_error(&[], &[Tok::CloseBrace, Tok::Comma]);
            }
        } else {
            self.handle_error(&[], &[Tok::CloseBrace, Tok::Comma]);
        }
        true
    }

    fn parse_object(&mut self) -> bool {
        // onObjectBegin
        let object = V::Obj(Default::default());
        self.on_value(object.clone());
        self.previous_parents.push(std::mem::replace(&mut self.current_parent, object));
        self.current_property = None;
        self.scan_next();
        let mut needs_comma = false;
        while self.s.token != Tok::CloseBrace && self.s.token != Tok::Eof {
            if self.too_deep {
                return true;
            }
            if self.s.token == Tok::Comma {
                if !needs_comma {
                    self.handle_error(&[], &[]);
                }
                self.scan_next();
                if self.s.token == Tok::CloseBrace {
                    break;
                }
            } else if needs_comma {
                self.handle_error(&[], &[]);
            }
            if !self.parse_property() {
                self.handle_error(&[], &[Tok::CloseBrace, Tok::Comma]);
            }
            needs_comma = true;
        }
        // onObjectEnd
        self.current_parent = self.previous_parents.pop().expect("a parent");
        if self.s.token != Tok::CloseBrace {
            self.handle_error(&[Tok::CloseBrace], &[]);
        } else {
            self.scan_next();
        }
        true
    }

    fn parse_array(&mut self) -> bool {
        let array = V::Arr(Default::default());
        self.on_value(array.clone());
        self.previous_parents.push(std::mem::replace(&mut self.current_parent, array));
        self.current_property = None;
        self.scan_next();
        let mut needs_comma = false;
        while self.s.token != Tok::CloseBracket && self.s.token != Tok::Eof {
            if self.too_deep {
                return true;
            }
            if self.s.token == Tok::Comma {
                if !needs_comma {
                    self.handle_error(&[], &[]);
                }
                self.scan_next();
                if self.s.token == Tok::CloseBracket {
                    break;
                }
            } else if needs_comma {
                self.handle_error(&[], &[]);
            }
            if !self.parse_value() {
                self.handle_error(&[], &[Tok::CloseBracket, Tok::Comma]);
            }
            needs_comma = true;
        }
        self.current_parent = self.previous_parents.pop().expect("a parent");
        if self.s.token != Tok::CloseBracket {
            self.handle_error(&[Tok::CloseBracket], &[]);
        } else {
            self.scan_next();
        }
        true
    }

    fn parse_value(&mut self) -> bool {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            self.too_deep = true;
            self.depth -= 1;
            return true;
        }
        let r = match self.s.token {
            Tok::OpenBracket => self.parse_array(),
            Tok::OpenBrace => self.parse_object(),
            Tok::Str => self.parse_string(true),
            _ => self.parse_literal(),
        };
        self.depth -= 1;
        r
    }
}

/// The top value of `parse(text, [], { allowTrailingComma: true })`, or `None`
/// where the port is not exact (nesting past [`MAX_DEPTH`]).
fn parse_top(text: &[u16]) -> Option<Option<V>> {
    let root = V::Arr(Default::default());
    let mut p = Parser {
        s: Scanner { text, pos: 0, value: Vec::new(), token: Tok::Unknown, scan_error: ScanError::None },
        current_parent: root.clone(),
        current_property: None,
        previous_parents: Vec::new(),
        too_deep: false,
        depth: 0,
    };
    p.scan_next();
    if p.s.token != Tok::Eof && !p.parse_value() {
        // ValueExpected: recorded, nothing more.
    }
    if p.too_deep {
        return None;
    }
    let _ = p.s.scan_error;
    let V::Arr(items) = root else { unreachable!() };
    let first = items.borrow().first().cloned();
    Some(first)
}

/// `pyrightExtraPaths`' JSON branch: `config.extraPaths` filtered to strings,
/// `[]` where it is no array. `None`: not exact.
pub fn pyright_extra_paths(text: &[u16]) -> Option<Vec<Vec<u16>>> {
    let top = parse_top(text)?;
    // `config && typeof config === 'object' ? config.extraPaths : null`
    let extra = match top {
        Some(V::Obj(o)) => lookup(&V::Obj(o), "extraPaths"),
        Some(V::Arr(_)) => None,
        _ => None,
    };
    Some(match extra {
        Some(V::Arr(items)) => items.borrow().iter().filter_map(|v| if let V::Str(s) = v { Some(s.clone()) } else { None }).collect(),
        _ => Vec::new(),
    })
}

/// A property read through the prototype chain (`Object.prototype` and
/// `Array.prototype` hold no `extraPaths`).
fn lookup(v: &V, key: &str) -> Option<V> {
    let mut cur = v.clone();
    for _ in 0..=MAX_DEPTH * 2 {
        match cur {
            V::Obj(o) => {
                let next = {
                    let o = o.borrow();
                    if let Some((_, val)) = o.props.iter().find(|(k, _)| key.encode_utf16().eq(k.iter().copied())) {
                        return Some(val.clone());
                    }
                    o.proto.clone()
                };
                match next {
                    Some(p) => cur = p,
                    None => return None,
                }
            }
            _ => return None,
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    fn x(s: &str) -> Option<Vec<String>> {
        pyright_extra_paths(&s.encode_utf16().collect::<Vec<u16>>()).map(|v| v.iter().map(|s| String::from_utf16_lossy(s)).collect())
    }
    #[test]
    fn written_cases() {
        assert_eq!(x(r#"{ "extraPaths": ["a", 1, "b",], // c
        }"#), Some(vec!["a".to_string(), "b".to_string()]));
        assert_eq!(x(r#"{"__proto__": {"extraPaths": ["p"]}}"#), Some(vec!["p".to_string()]));
        assert_eq!(x(r#"{"__proto__": {"extraPaths": ["p"]}, "extraPaths": ["o"]}"#), Some(vec!["o".to_string()]));
        assert_eq!(x(r#"{"extraPaths": ["a"], "extraPaths": "x"}"#), Some(vec![]));
        assert_eq!(x(r#"{"extraPaths": ["a" "b"]}"#), Some(vec!["a".to_string(), "b".to_string()]));
        assert_eq!(x("[1]"), Some(vec![]));
        assert_eq!(x(r#"{"__proto__": {"extraPaths": ["a"]}, "__proto__": null}"#), Some(vec![]));
        assert_eq!(x(r#"{"__proto__": {"extraPaths": ["a"]}, "__proto__": 1}"#), Some(vec!["a".to_string()]));
        assert_eq!(x(&("[".repeat(300) + "]")), None);
    }
}
