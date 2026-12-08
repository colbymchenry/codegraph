//! The two JSON readers the Liquid extractor calls, on UTF-16 code units:
//!
//! - `parseTree(text, errors, { allowTrailingComma: true })` and
//!   `findNodeAtLocation` of the `jsonc-parser` package (3.3.1, its
//!   `impl/scanner.js` and `impl/parser.js`), for a Shopify theme's JSON
//!   template or section group: [`theme_section_types`];
//! - `JSON.parse` (ECMAScript's grammar), for the body of a `{% schema %}`
//!   block, and the name the extractor reads from its value:
//!   [`schema_name`].
//!
//! The extractor links nothing from a theme file that has ANY parse error, so
//! the scanner and the parser are ported for exactly what decides that: every
//! token the scanner reads, every error it or the parser reports, and every
//! token `handleError` skips. The tree is built as `parseTree` builds it; it is
//! read only when there is no error, where it is plain.
//!
//! Both readers in the reference are recursive (the parser's `parseValue`,
//! `parseObject`, `parseProperty`, `parseArray`), so a text nested deeply
//! enough throws a `RangeError` the extractor's `try` turns into an error of
//! the result. Neither reader here goes past [`MAX_DEPTH`] containers: a text
//! that does is `Deep`, and the document defers (`json-depth`).

/// How many containers (objects and arrays) one reader opens inside one
/// another before the document defers. Far below where the reference's
/// recursion overflows a thread's stack (thousands of levels, measured), and
/// far above any real theme file or schema (under ten).
pub const MAX_DEPTH: usize = 256;

const TAB: u16 = 9;
const LF: u16 = 10;
const CR: u16 = 13;
const SPACE: u16 = 32;
const QUOTE: u16 = 34;
const STAR: u16 = 42;
const PLUS: u16 = 43;
const COMMA: u16 = 44;
const MINUS: u16 = 45;
const DOT: u16 = 46;
const SLASH: u16 = 47;
const COLON: u16 = 58;
const OPEN_BRACKET: u16 = 91;
const BACKSLASH: u16 = 92;
const CLOSE_BRACKET: u16 = 93;
const OPEN_BRACE: u16 = 123;
const CLOSE_BRACE: u16 = 125;

fn is_digit(c: u16) -> bool {
    (48..=57).contains(&c)
}

/// `isWhiteSpace` of the scanner: a space or a tab, nothing else.
fn is_white_space(c: u16) -> bool {
    c == SPACE || c == TAB
}

/// `isLineBreak` of the scanner.
fn is_line_break(c: u16) -> bool {
    c == LF || c == CR
}

/// `isUnknownContentCharacter` of the scanner.
fn is_unknown_content(c: u16) -> bool {
    !(is_white_space(c)
        || is_line_break(c)
        || matches!(c, CLOSE_BRACE | CLOSE_BRACKET | OPEN_BRACE | OPEN_BRACKET | QUOTE | COLON | COMMA | SLASH))
}

/// `SyntaxKind` of the scanner, the kinds the parser tells apart.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Tok {
    OpenBrace,
    CloseBrace,
    OpenBracket,
    CloseBracket,
    Comma,
    Colon,
    Null,
    True,
    False,
    Str,
    Num,
    LineComment,
    BlockComment,
    LineBreak,
    Trivia,
    Unknown,
    Eof,
}

/// `createScanner(text, false)`: the position, the token's offset and value
/// (a string literal's value, escapes read), and whether the token had an
/// error (`ScanError`, any kind: the parser reports each as an error).
struct Scanner<'a> {
    u: &'a [u16],
    pos: usize,
    token: Tok,
    offset: usize,
    value: Vec<u16>,
    error: bool,
}

impl<'a> Scanner<'a> {
    /// `scanHexDigits(4, true)`: up to four hex digits, consumed; `None` when fewer.
    fn scan_hex4(&mut self) -> Option<u16> {
        let mut digits = 0;
        let mut value: u32 = 0;
        while digits < 4 {
            let Some(&c) = self.u.get(self.pos) else { break };
            let d = match c {
                48..=57 => c - 48,
                65..=70 => c - 65 + 10,
                97..=102 => c - 97 + 10,
                _ => break,
            };
            value = value * 16 + u32::from(d);
            self.pos += 1;
            digits += 1;
        }
        (digits == 4).then_some(value as u16)
    }

    /// `scanNumber`, from a digit: the text is not kept, only its errors
    /// (`1.` and `1e` are `UnexpectedEndOfNumber`). The exponent's sign test
    /// reads `(pos < len && ch === '+') || ch === '-'`, the same answers.
    fn scan_number(&mut self) {
        let n = self.u.len();
        if self.u[self.pos] == 48 {
            self.pos += 1;
        } else {
            self.pos += 1;
            while self.pos < n && is_digit(self.u[self.pos]) {
                self.pos += 1;
            }
        }
        if self.pos < n && self.u[self.pos] == DOT {
            self.pos += 1;
            if self.pos < n && is_digit(self.u[self.pos]) {
                self.pos += 1;
                while self.pos < n && is_digit(self.u[self.pos]) {
                    self.pos += 1;
                }
            } else {
                self.error = true;
                return;
            }
        }
        if self.pos < n && (self.u[self.pos] == b'E' as u16 || self.u[self.pos] == b'e' as u16) {
            self.pos += 1;
            if self.pos < n && (self.u[self.pos] == PLUS || self.u[self.pos] == MINUS) {
                self.pos += 1;
            }
            if self.pos < n && is_digit(self.u[self.pos]) {
                self.pos += 1;
                while self.pos < n && is_digit(self.u[self.pos]) {
                    self.pos += 1;
                }
            } else {
                self.error = true;
            }
        }
    }

    /// `scanString`, after the opening quote: the value with its escapes read
    /// (`\u` gives one code unit, so a pair written as two escapes is a pair
    /// and one written alone is half of one).
    fn scan_string(&mut self) {
        let n = self.u.len();
        let mut start = self.pos;
        self.value.clear();
        loop {
            if self.pos >= n {
                self.value.extend_from_slice(&self.u[start..self.pos]);
                self.error = true;
                break;
            }
            let ch = self.u[self.pos];
            if ch == QUOTE {
                self.value.extend_from_slice(&self.u[start..self.pos]);
                self.pos += 1;
                break;
            }
            if ch == BACKSLASH {
                self.value.extend_from_slice(&self.u[start..self.pos]);
                self.pos += 1;
                if self.pos >= n {
                    self.error = true;
                    break;
                }
                let ch2 = self.u[self.pos];
                self.pos += 1;
                match ch2 {
                    34 => self.value.push(34),
                    92 => self.value.push(92),
                    47 => self.value.push(47),
                    98 => self.value.push(8),
                    102 => self.value.push(12),
                    110 => self.value.push(10),
                    114 => self.value.push(13),
                    116 => self.value.push(9),
                    117 => match self.scan_hex4() {
                        Some(unit) => self.value.push(unit),
                        None => self.error = true,
                    },
                    _ => self.error = true,
                }
                start = self.pos;
                continue;
            }
            if ch <= 0x1f {
                if is_line_break(ch) {
                    self.value.extend_from_slice(&self.u[start..self.pos]);
                    self.error = true;
                    break;
                }
                // Marked as an error, and the string goes on.
                self.error = true;
            }
            self.pos += 1;
        }
    }

    /// `scanNext`: one token, trivia included.
    fn scan(&mut self) -> Tok {
        let n = self.u.len();
        self.error = false;
        self.offset = self.pos;
        if self.pos >= n {
            self.offset = n;
            self.token = Tok::Eof;
            return self.token;
        }
        let code = self.u[self.pos];
        self.token = if is_white_space(code) {
            while self.pos < n && is_white_space(self.u[self.pos]) {
                self.pos += 1;
            }
            Tok::Trivia
        } else if is_line_break(code) {
            self.pos += 1;
            if code == CR && self.u.get(self.pos) == Some(&LF) {
                self.pos += 1;
            }
            Tok::LineBreak
        } else {
            match code {
                OPEN_BRACE => {
                    self.pos += 1;
                    Tok::OpenBrace
                }
                CLOSE_BRACE => {
                    self.pos += 1;
                    Tok::CloseBrace
                }
                OPEN_BRACKET => {
                    self.pos += 1;
                    Tok::OpenBracket
                }
                CLOSE_BRACKET => {
                    self.pos += 1;
                    Tok::CloseBracket
                }
                COLON => {
                    self.pos += 1;
                    Tok::Colon
                }
                COMMA => {
                    self.pos += 1;
                    Tok::Comma
                }
                QUOTE => {
                    self.pos += 1;
                    self.scan_string();
                    Tok::Str
                }
                SLASH => {
                    if self.u.get(self.pos + 1) == Some(&SLASH) {
                        self.pos += 2;
                        while self.pos < n && !is_line_break(self.u[self.pos]) {
                            self.pos += 1;
                        }
                        Tok::LineComment
                    } else if self.u.get(self.pos + 1) == Some(&STAR) {
                        self.pos += 2;
                        // `safeLength = len - 1`: the closing `*/` is looked for
                        // up to the last unit but one; a comment that does not
                        // close takes one unit more than the text (`pos++`).
                        let safe = n - 1;
                        let mut closed = false;
                        while self.pos < safe {
                            if self.u[self.pos] == STAR && self.u[self.pos + 1] == SLASH {
                                self.pos += 2;
                                closed = true;
                                break;
                            }
                            self.pos += 1;
                        }
                        if !closed {
                            self.pos += 1;
                            self.error = true;
                        }
                        Tok::BlockComment
                    } else {
                        self.pos += 1;
                        Tok::Unknown
                    }
                }
                MINUS => {
                    self.pos += 1;
                    if self.pos == n || !is_digit(self.u[self.pos]) {
                        Tok::Unknown
                    } else {
                        self.scan_number();
                        Tok::Num
                    }
                }
                48..=57 => {
                    self.scan_number();
                    Tok::Num
                }
                _ => {
                    // A word of unknown content: a keyword, or an unknown symbol.
                    while self.pos < n && is_unknown_content(self.u[self.pos]) {
                        self.pos += 1;
                    }
                    let word = &self.u[self.offset..self.pos];
                    if word == [116, 114, 117, 101] {
                        Tok::True
                    } else if word == [102, 97, 108, 115, 101] {
                        Tok::False
                    } else if word == [110, 117, 108, 108] {
                        Tok::Null
                    } else {
                        Tok::Unknown
                    }
                }
            }
        };
        self.token
    }
}

/// A node of `parseTree`'s tree, as far as the extractor reads it.
enum JNode {
    /// The properties, in order: the key's value (escapes read) and the
    /// value's node, `None` for a property with no value (an error).
    Object(Vec<(Vec<u16>, Option<usize>)>),
    Array,
    /// A string's offset (its opening quote) and value.
    Str(usize, Vec<u16>),
    Literal,
}

/// `visit` with `parseTree`'s visitor, `allowTrailingComma: true`.
struct Parser<'a> {
    s: Scanner<'a>,
    nodes: Vec<JNode>,
    errors: usize,
    depth: usize,
    deep: bool,
}

impl<'a> Parser<'a> {
    /// The parser's `scanNext`: the next token that is not trivia or a
    /// comment, each scan error and each unknown symbol an error.
    fn scan_next(&mut self) -> Tok {
        loop {
            let token = self.s.scan();
            if self.s.error {
                self.errors += 1;
            }
            match token {
                Tok::LineComment | Tok::BlockComment | Tok::Trivia | Tok::LineBreak => {}
                Tok::Unknown => self.errors += 1,
                _ => return token,
            }
        }
    }

    /// `handleError(error, skipUntilAfter, skipUntil)`.
    fn handle_error(&mut self, skip_until_after: &[Tok], skip_until: &[Tok]) {
        self.errors += 1;
        if skip_until_after.is_empty() && skip_until.is_empty() {
            return;
        }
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

    fn push(&mut self, node: JNode) -> usize {
        self.nodes.push(node);
        self.nodes.len() - 1
    }

    /// `parseValue`: the value's node, `None` where it returns false.
    fn parse_value(&mut self) -> Option<usize> {
        match self.s.token {
            Tok::OpenBracket => Some(self.parse_array()),
            Tok::OpenBrace => Some(self.parse_object()),
            Tok::Str => {
                let node = JNode::Str(self.s.offset, std::mem::take(&mut self.s.value));
                let at = self.push(node);
                self.scan_next();
                Some(at)
            }
            // `parseLiteral`: a number's `Number(text)` is never NaN for a
            // token the scanner reads as a number.
            Tok::Num | Tok::Null | Tok::True | Tok::False => {
                let at = self.push(JNode::Literal);
                self.scan_next();
                Some(at)
            }
            _ => None,
        }
    }

    /// `parseProperty` into the object `object`.
    fn parse_property(&mut self, object: usize) -> bool {
        if self.s.token != Tok::Str {
            self.handle_error(&[], &[Tok::CloseBrace, Tok::Comma]);
            return false;
        }
        let key = std::mem::take(&mut self.s.value);
        self.scan_next();
        let mut value = None;
        if self.s.token == Tok::Colon {
            self.scan_next();
            value = self.parse_value();
            if value.is_none() && !self.deep {
                self.handle_error(&[], &[Tok::CloseBrace, Tok::Comma]);
            }
        } else {
            self.handle_error(&[], &[Tok::CloseBrace, Tok::Comma]);
        }
        if let JNode::Object(props) = &mut self.nodes[object] {
            props.push((key, value));
        }
        true
    }

    /// One container more; false (and `deep`) past [`MAX_DEPTH`].
    fn enter(&mut self) -> bool {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            self.deep = true;
        }
        !self.deep
    }

    fn parse_object(&mut self) -> usize {
        let object = self.push(JNode::Object(Vec::new()));
        if !self.enter() {
            return object;
        }
        self.scan_next();
        let mut needs_comma = false;
        while !self.deep && self.s.token != Tok::CloseBrace && self.s.token != Tok::Eof {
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
            if !self.parse_property(object) && !self.deep {
                self.handle_error(&[], &[Tok::CloseBrace, Tok::Comma]);
            }
            needs_comma = true;
        }
        self.depth -= 1;
        if self.deep {
            return object;
        }
        if self.s.token != Tok::CloseBrace {
            self.handle_error(&[Tok::CloseBrace], &[]);
        } else {
            self.scan_next();
        }
        object
    }

    fn parse_array(&mut self) -> usize {
        let array = self.push(JNode::Array);
        if !self.enter() {
            return array;
        }
        self.scan_next();
        let mut needs_comma = false;
        while !self.deep && self.s.token != Tok::CloseBracket && self.s.token != Tok::Eof {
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
            if self.parse_value().is_none() && !self.deep {
                self.handle_error(&[], &[Tok::CloseBracket, Tok::Comma]);
            }
            needs_comma = true;
        }
        self.depth -= 1;
        if self.deep {
            return array;
        }
        if self.s.token != Tok::CloseBracket {
            self.handle_error(&[Tok::CloseBracket], &[]);
        } else {
            self.scan_next();
        }
        array
    }
}

/// What a theme file links.
#[derive(Debug, PartialEq, Eq)]
pub enum Theme {
    /// Each section's `type`, once: its value's offset (the opening quote)
    /// and its value, in order. Empty when the file has an error, its root is
    /// not an object, or `sections` is not an object.
    Types(Vec<(usize, Vec<u16>)>),
    /// Nested past [`MAX_DEPTH`].
    Deep,
}

/// `findNodeAtLocation(object, [key])`: the value of the first property
/// whose key is `key` (a key written twice is found where it is first written).
fn property<'n>(nodes: &'n [JNode], object: usize, key: &[u8]) -> Option<&'n JNode> {
    let JNode::Object(props) = &nodes[object] else { return None };
    let (_, value) = props.iter().find(|(k, value)| value.is_some() && k.len() == key.len() && k.iter().zip(key).all(|(&a, &b)| a == u16::from(b)))?;
    value.map(|v| &nodes[v])
}

/// `extractShopifyJsonSections`' reading of the text: `parseTree(source,
/// errors, { allowTrailingComma: true })`, nothing when `errors` is not
/// empty or the root is not an object, then `sections` and each section's
/// `type`, a string, each value once.
pub fn theme_section_types(u: &[u16]) -> Theme {
    let mut p = Parser {
        s: Scanner { u, pos: 0, token: Tok::Unknown, offset: 0, value: Vec::new(), error: false },
        nodes: Vec::new(),
        errors: 0,
        depth: 0,
        deep: false,
    };
    p.scan_next();
    let root = if p.s.token == Tok::Eof {
        // `allowEmptyContent` is not set: an empty text is an error.
        p.handle_error(&[], &[]);
        None
    } else {
        let root = p.parse_value();
        if p.deep {
            return Theme::Deep;
        }
        // `ValueExpected` with no value, `EndOfFileExpected` after one.
        if root.is_none() || p.s.token != Tok::Eof {
            p.handle_error(&[], &[]);
        }
        root
    };
    let mut out = Vec::new();
    let Some(root) = root else { return Theme::Types(out) };
    if p.errors > 0 || !matches!(p.nodes[root], JNode::Object(_)) {
        return Theme::Types(out);
    }
    let sections = match property(&p.nodes, root, b"sections") {
        Some(JNode::Object(props)) => props,
        _ => return Theme::Types(out),
    };
    let mut seen: std::collections::HashSet<&[u16]> = std::collections::HashSet::new();
    for (_, value) in sections {
        let Some(value) = *value else { continue };
        if !matches!(p.nodes[value], JNode::Object(_)) {
            continue;
        }
        let Some(JNode::Str(offset, ty)) = property(&p.nodes, value, b"type") else { continue };
        if !seen.insert(ty.as_slice()) {
            continue;
        }
        out.push((*offset, ty.clone()));
    }
    Theme::Types(out)
}

/// A value of `JSON.parse`, as far as the schema's name reads it.
enum Value {
    Object(Vec<(Vec<u16>, usize)>),
    Array(Vec<usize>),
    Str(Vec<u16>),
    Num,
    True,
    False,
    Null,
}

/// `JSON.parse` (ECMAScript's JSON grammar: whitespace is space, tab, line
/// feed and carriage return; no comment, no trailing comma; a string holds
/// no unit below U+0020 and only the escapes `\" \\ \/ \b \f \n \r \t \uXXXX`).
struct Strict<'a> {
    u: &'a [u16],
    pos: usize,
    values: Vec<Value>,
    depth: usize,
}

/// Why `JSON.parse` gave no value: a syntax error, or nested past [`MAX_DEPTH`].
enum Fail {
    Syntax,
    Deep,
}

impl<'a> Strict<'a> {
    fn ws(&mut self) {
        while self.pos < self.u.len() && matches!(self.u[self.pos], SPACE | TAB | LF | CR) {
            self.pos += 1;
        }
    }

    fn eat(&mut self, c: u16) -> bool {
        if self.u.get(self.pos) == Some(&c) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn word(&mut self, w: &[u8]) -> Result<(), Fail> {
        if super::text::starts_with_ascii(self.u, self.pos, w) {
            self.pos += w.len();
            Ok(())
        } else {
            Err(Fail::Syntax)
        }
    }

    fn push(&mut self, v: Value) -> usize {
        self.values.push(v);
        self.values.len() - 1
    }

    fn string(&mut self) -> Result<Vec<u16>, Fail> {
        // After the opening quote.
        let mut out = Vec::new();
        loop {
            let Some(&c) = self.u.get(self.pos) else { return Err(Fail::Syntax) };
            self.pos += 1;
            match c {
                QUOTE => return Ok(out),
                BACKSLASH => {
                    let Some(&e) = self.u.get(self.pos) else { return Err(Fail::Syntax) };
                    self.pos += 1;
                    match e {
                        34 | 92 | 47 => out.push(e),
                        98 => out.push(8),
                        102 => out.push(12),
                        110 => out.push(10),
                        114 => out.push(13),
                        116 => out.push(9),
                        117 => {
                            let mut v: u16 = 0;
                            for _ in 0..4 {
                                let Some(&h) = self.u.get(self.pos) else { return Err(Fail::Syntax) };
                                let d = match h {
                                    48..=57 => h - 48,
                                    65..=70 => h - 55,
                                    97..=102 => h - 87,
                                    _ => return Err(Fail::Syntax),
                                };
                                v = v * 16 + d;
                                self.pos += 1;
                            }
                            out.push(v);
                        }
                        _ => return Err(Fail::Syntax),
                    }
                }
                0..=0x1f => return Err(Fail::Syntax),
                _ => out.push(c),
            }
        }
    }

    /// `-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?`
    fn number(&mut self) -> Result<(), Fail> {
        self.eat(MINUS);
        let digits = |s: &mut Self| {
            let from = s.pos;
            while s.pos < s.u.len() && is_digit(s.u[s.pos]) {
                s.pos += 1;
            }
            s.pos - from
        };
        match self.u.get(self.pos) {
            Some(&48) => self.pos += 1,
            Some(&c) if is_digit(c) => {
                digits(self);
            }
            _ => return Err(Fail::Syntax),
        }
        if self.eat(DOT) && digits(self) == 0 {
            return Err(Fail::Syntax);
        }
        if self.eat(b'e' as u16) || self.eat(b'E' as u16) {
            if !self.eat(PLUS) {
                self.eat(MINUS);
            }
            if digits(self) == 0 {
                return Err(Fail::Syntax);
            }
        }
        Ok(())
    }

    fn value(&mut self) -> Result<usize, Fail> {
        self.ws();
        let Some(&c) = self.u.get(self.pos) else { return Err(Fail::Syntax) };
        match c {
            OPEN_BRACE => {
                self.pos += 1;
                self.depth += 1;
                if self.depth > MAX_DEPTH {
                    return Err(Fail::Deep);
                }
                let mut props = Vec::new();
                self.ws();
                if !self.eat(CLOSE_BRACE) {
                    loop {
                        self.ws();
                        if !self.eat(QUOTE) {
                            return Err(Fail::Syntax);
                        }
                        let key = self.string()?;
                        self.ws();
                        if !self.eat(COLON) {
                            return Err(Fail::Syntax);
                        }
                        let v = self.value()?;
                        props.push((key, v));
                        self.ws();
                        if self.eat(COMMA) {
                            continue;
                        }
                        if self.eat(CLOSE_BRACE) {
                            break;
                        }
                        return Err(Fail::Syntax);
                    }
                }
                self.depth -= 1;
                Ok(self.push(Value::Object(props)))
            }
            OPEN_BRACKET => {
                self.pos += 1;
                self.depth += 1;
                if self.depth > MAX_DEPTH {
                    return Err(Fail::Deep);
                }
                let mut items = Vec::new();
                self.ws();
                if !self.eat(CLOSE_BRACKET) {
                    loop {
                        items.push(self.value()?);
                        self.ws();
                        if self.eat(COMMA) {
                            continue;
                        }
                        if self.eat(CLOSE_BRACKET) {
                            break;
                        }
                        return Err(Fail::Syntax);
                    }
                }
                self.depth -= 1;
                Ok(self.push(Value::Array(items)))
            }
            QUOTE => {
                self.pos += 1;
                let s = self.string()?;
                Ok(self.push(Value::Str(s)))
            }
            116 => self.word(b"true").map(|_| self.push(Value::True)),
            102 => self.word(b"false").map(|_| self.push(Value::False)),
            110 => self.word(b"null").map(|_| self.push(Value::Null)),
            _ => self.number().map(|_| self.push(Value::Num)),
        }
    }
}

/// The schema's name as the extractor reads it.
#[derive(Debug, PartialEq, Eq)]
pub enum SchemaName {
    /// `'schema'`: the body is no JSON, or names nothing the code takes.
    Default,
    /// A string name, as code units.
    Name(Vec<u16>),
    /// A name the reference keeps as a value that is not a string (a number,
    /// `true`, an object, an array), or reads through a number: the document
    /// defers (`schema-name`).
    NotAString,
    /// Nested past [`MAX_DEPTH`]: the document defers (`json-depth`).
    Deep,
}

/// Whether `key` is an array index (`0`, or `[1-9][0-9]*` up to 2^32 - 2),
/// the keys `Object.values` lists first, by their number.
fn array_index(key: &[u16]) -> Option<u64> {
    if key.is_empty() || key.len() > 10 || !key.iter().all(|&c| is_digit(c)) || (key.len() > 1 && key[0] == 48) {
        return None;
    }
    let n = key.iter().fold(0u64, |n, &c| n * 10 + u64::from(c - 48));
    (n <= 4_294_967_294).then_some(n)
}

/// `name.en || Object.values(name)[0] || 'schema'`, and the shapes before it:
///
/// ```text
/// const schemaJson = JSON.parse(schemaContent);
/// if (schemaJson.name) schemaName = typeof schemaJson.name === 'string'
///   ? schemaJson.name : schemaJson.name.en || Object.values(schemaJson.name)[0] || 'schema';
/// ```
///
/// A syntax error, or `null.name`'s `TypeError`, is caught: `'schema'`. A
/// property written twice holds its last value where it was first written
/// (`JSON.parse` defines each in turn). A name that is a number or `true`
/// reads as `'schema'` (`Object.values(5)` is empty).
pub fn schema_name(u: &[u16]) -> SchemaName {
    let mut p = Strict { u, pos: 0, values: Vec::new(), depth: 0 };
    let root = match p.value() {
        Ok(root) => root,
        Err(Fail::Deep) => return SchemaName::Deep,
        Err(Fail::Syntax) => return SchemaName::Default,
    };
    p.ws();
    if p.pos != u.len() {
        return SchemaName::Default;
    }
    let values = &p.values;
    let is_key = |k: &[u16], key: &[u8]| k.len() == key.len() && k.iter().zip(key).all(|(&a, &b)| a == u16::from(b));
    let last = |props: &[(Vec<u16>, usize)], key: &[u8]| props.iter().rev().find(|(k, _)| is_key(k, key)).map(|&(_, v)| v);
    let Value::Object(props) = &values[root] else { return SchemaName::Default };
    let Some(name) = last(props, b"name") else { return SchemaName::Default };
    // `candidate || next`: a truthy string is the name; another truthy value
    // (or any number, whose truth this does not decide) is not a string.
    enum Step {
        Name(Vec<u16>),
        Falsy,
        NotAString,
    }
    let step = |v: Option<usize>| match v.map(|v| &values[v]) {
        None | Some(Value::False) | Some(Value::Null) => Step::Falsy,
        Some(Value::Str(s)) if s.is_empty() => Step::Falsy,
        Some(Value::Str(s)) => Step::Name(s.clone()),
        Some(_) => Step::NotAString,
    };
    let (en, first) = match &values[name] {
        Value::Str(s) if s.is_empty() => return SchemaName::Default,
        Value::Str(s) => return SchemaName::Name(s.clone()),
        Value::Num | Value::True | Value::False | Value::Null => return SchemaName::Default,
        Value::Array(items) => (None, items.first().copied()),
        Value::Object(props) => {
            // Object.values: the array-index keys by number, then the others
            // in the order they were first written, each with its last value.
            let first_key = match props.iter().filter_map(|(k, _)| array_index(k)).min() {
                Some(index) => props.iter().find(|(k, _)| array_index(k) == Some(index)).map(|(k, _)| k.as_slice()),
                None => props.first().map(|(k, _)| k.as_slice()),
            };
            let first = first_key.and_then(|key| props.iter().rev().find(|(k, _)| k.as_slice() == key).map(|&(_, v)| v));
            (last(props, b"en"), first)
        }
    };
    match step(en) {
        Step::Name(s) => SchemaName::Name(s),
        Step::NotAString => SchemaName::NotAString,
        Step::Falsy => match step(first) {
            Step::Name(s) => SchemaName::Name(s),
            Step::NotAString => SchemaName::NotAString,
            Step::Falsy => SchemaName::Default,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn types(s: &str) -> Theme {
        theme_section_types(&u(s))
    }

    fn linked(s: &str) -> Vec<(usize, String)> {
        match types(s) {
            Theme::Types(t) => t.into_iter().map(|(o, v)| (o, String::from_utf16(&v).unwrap())).collect(),
            Theme::Deep => panic!("deep: {s}"),
        }
    }

    #[test]
    fn a_theme_file_links_each_type_once_at_its_value() {
        let text = "/* auto */\n{\"sections\": {\"a\": {\"type\": \"main\"}, \"b\": {\"type\": \"main\"}, \"c\": {\"type\": \"x\",},},}";
        assert_eq!(linked(text), vec![(39, "main".to_string()), (85, "x".to_string())]);
        // Escapes are read, keys too.
        assert_eq!(linked(r#"{"sections": {"a": {"type": "a\"b\/é"}}}"#), vec![(28, "a\"b/é".to_string())]);
        // The first of a key written twice.
        assert_eq!(linked(r#"{"sections": 1, "sections": {"a": {"type": "t"}}}"#), vec![]);
        assert_eq!(linked(r#"{"sections": {"a": {"type": 1, "type": "t"}}}"#), vec![]);
        assert_eq!(linked(r#"{"sections": {"a": {"type": "t", "type": "u"}}}"#), vec![(28, "t".to_string())]);
        // Not an object, or not a string.
        assert_eq!(linked(r#"["sections"]"#), vec![]);
        assert_eq!(linked(r#"{"sections": []}"#), vec![]);
        assert_eq!(linked(r#"{"sections": {"a": "t", "b": {"type": ["t"]}}}"#), vec![]);
        // Comments anywhere, CRLF, a lone CR.
        assert_eq!(linked("// c\r\n{\r\"sections\"/*x*/:{\"a\":{\"type\":\"t\"}}}"), vec![(37, "t".to_string())]);
    }

    #[test]
    fn any_error_links_nothing() {
        for text in [
            "",
            " ",
            "/* open",
            "{\"sections\": {\"a\": {\"type\": \"t\"}}} x",
            "{\"sections\": {\"a\": {\"type\": \"t\"}}",
            "{\"sections\": {\"a\": {\"type\": \"t\" \"b\": 1}}}",
            "{\"sections\" {\"a\": {\"type\": \"t\"}}}",
            "{,\"sections\": {\"a\": {\"type\": \"t\"}}}",
            "{\"sections\": {\"a\": {\"type\": \"t\\q\"}}}",
            "{\"sections\": {\"a\": {\"type\": \"t\\u12\"}}}",
            "{\"sections\": {\"a\": {\"type\": \"t\u{1}\"}}}",
            "{\"sections\": {\"a\": {\"type\": \"t\n\"}}}",
            "{\"sections\": {\"a\": {\"type\": \"t\"}}, \"n\": 1.}",
            "{\"sections\": {\"a\": {\"type\": \"t\"}}, \"n\": 1e}",
            "{\"sections\": {\"a\": {\"type\": \"t\"}}, \"n\": -}",
            "{\"sections\": {\"a\": {\"type\": \"t\"}}, \"n\": tru}",
            "{\"sections\": {\"a\": {\"type\": \"t\"}}, \"n\": 01}",
            "{\"sections\": {\"a\": {\"type\": \"t\"}}, \"n\": [1,,2]}",
            "{\"sections\": {\"a\": {\"type\": \"t\"}}} /",
            "\u{feff}{\"sections\": {\"a\": {\"type\": \"t\"}}}",
            "{'sections': {}}",
        ] {
            assert_eq!(linked(text), vec![], "{text:?}");
        }
        // Numbers the scanner reads whole are no error.
        assert_eq!(linked("{\"n\": [-0, 0.5e+3, 1E-2, 10], \"sections\": {\"a\": {\"type\": \"t\"}}}"), vec![(57, "t".to_string())]);
    }

    #[test]
    fn nesting_past_the_limit_is_deep() {
        let deep = format!("{}{}", "[".repeat(MAX_DEPTH + 1), "]".repeat(MAX_DEPTH + 1));
        assert_eq!(types(&deep), Theme::Deep);
        let ok = format!("{{\"x\": {}{}, \"sections\": {{}}}}", "[".repeat(MAX_DEPTH - 1), "]".repeat(MAX_DEPTH - 1));
        assert_eq!(types(&ok), Theme::Types(vec![]));
        // Deep after an error is still deep: the reference goes on parsing
        // after the property it skips (to its `,`).
        let after = format!("{{\"x\" 1, \"b\": {}", "[".repeat(MAX_DEPTH + 1));
        assert_eq!(types(&after), Theme::Deep);
        // What an error skips is never nested into, here or in the reference.
        let skipped = format!("{{x {}", "{\"a\":".repeat(MAX_DEPTH + 1));
        assert_eq!(types(&skipped), Theme::Types(vec![]));
        assert_eq!(schema_name(&u(&format!("{{\"name\": \"n\", \"x\": {}1{}}}", "[".repeat(MAX_DEPTH + 1), "]".repeat(MAX_DEPTH + 1)))), SchemaName::Deep);
    }

    fn name(s: &str) -> SchemaName {
        schema_name(&u(s))
    }

    fn named(s: &str) -> SchemaName {
        SchemaName::Name(u(s))
    }

    #[test]
    fn schema_names() {
        assert_eq!(name(r#" {"name": "Hero"} "#), named("Hero"));
        assert_eq!(name(r#"{"name": {"en": "Hero", "fr": "Héros"}}"#), named("Hero"));
        assert_eq!(name(r#"{"name": {"fr": "Héros", "en": ""}}"#), named("Héros"));
        assert_eq!(name(r#"{"name": {"fr": "F", "1": "One", "0": ""}}"#), SchemaName::Default);
        assert_eq!(name(r#"{"name": {"fr": "F", "1": "One"}}"#), named("One"));
        assert_eq!(name(r#"{"name": {"fr": "F", "01": "One"}}"#), named("F"));
        assert_eq!(name(r#"{"name": {"fr": "F", "4294967295": "Big"}}"#), named("F"));
        assert_eq!(name(r#"{"name": {"fr": "F", "4294967294": "Idx"}}"#), named("Idx"));
        assert_eq!(name(r#"{"name": {"a": "1", "b": "2", "a": "3"}}"#), named("3"));
        assert_eq!(name(r#"{"name": "a", "name": "b"}"#), named("b"));
        assert_eq!(name(r#"{"name": ["x", "y"]}"#), named("x"));
        assert_eq!(name(r#"{"name": []}"#), SchemaName::Default);
        assert_eq!(name(r#"{"name": {}}"#), SchemaName::Default);
        assert_eq!(name(r#"{"name": ""}"#), SchemaName::Default);
        assert_eq!(name(r#"{"name": 5}"#), SchemaName::Default);
        assert_eq!(name(r#"{"name": true}"#), SchemaName::Default);
        assert_eq!(name(r#"{"name": null}"#), SchemaName::Default);
        assert_eq!(name(r#"{"title": "x"}"#), SchemaName::Default);
        assert_eq!(name(r#"["name"]"#), SchemaName::Default);
        assert_eq!(name("null"), SchemaName::Default);
        assert_eq!(name(r#""name""#), SchemaName::Default);
        assert_eq!(name(r#"{"name": {"en": 5}}"#), SchemaName::NotAString);
        assert_eq!(name(r#"{"name": {"en": 0, "x": "y"}}"#), SchemaName::NotAString);
        assert_eq!(name(r#"{"name": {"en": {"a": "b"}}}"#), SchemaName::NotAString);
        assert_eq!(name(r#"{"name": {"fr": true}}"#), SchemaName::NotAString);
        assert_eq!(name(r#"{"name": [["x"]]}"#), SchemaName::NotAString);
        // `en` is falsy and also the first value: `'schema'`.
        assert_eq!(name(r#"{"name": {"en": null, "fr": "F"}}"#), SchemaName::Default);
        assert_eq!(name(r#"{"name": {"fr": "F", "en": null}}"#), named("F"));
        // JSON.parse's grammar: no comment, no trailing comma, no other space.
        for bad in [
            r#"{"name": "a",}"#,
            "/* c */ {\"name\": \"a\"}",
            "\u{feff}{\"name\": \"a\"}",
            "\u{a0}{\"name\": \"a\"}",
            r#"{"name": "a\q"}"#,
            "{\"name\": \"a\u{1}\"}",
            r#"{"name": "a", "n": 01}"#,
            r#"{"name": "a", "n": 1.}"#,
            r#"{"name": "a", "n": -}"#,
            r#"{"name": "a", "n": .5}"#,
            r#"{"name": "a", "n": +1}"#,
            r#"{"name": 'a'}"#,
            r#"{"name": "a"} x"#,
            "",
        ] {
            assert_eq!(name(bad), SchemaName::Default, "{bad:?}");
        }
        assert_eq!(name("\t\r\n {\"name\" : \"a\\u0041\\ud83d\\ude00\" , \"n\": -0.5E+2}\n"), named("aA\u{1F600}"));
        assert_eq!(name(r#"{"name": "\ud83d"}"#), SchemaName::Name(vec![0xD83D]));
    }
}
