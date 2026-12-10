//! A small JSON reader and writer for what crosses as JSON text: the values of
//! context members that are not node lists (import mappings, re-exports, the
//! module configuration), a host helper's answer, a result's metadata values,
//! and the fixtures the tests share with the TypeScript suite.
//!
//! Objects keep their keys in order (`JSON.parse` does, for the keys
//! resolution writes: none is an integer index). A string holding a lone
//! surrogate (`"\ud800"`, which `JSON.stringify` writes for one) is refused:
//! the kernel's strings are Rust strings, and a call that would read one is
//! answered by the reference instead.

#[derive(Clone, Debug, PartialEq)]
pub enum Json {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Json>),
    Obj(Vec<(String, Json)>),
}

impl Json {
    pub fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Obj(pairs) => pairs.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Json::Str(s) => Some(s),
            _ => None,
        }
    }
    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Json::Num(n) => Some(*n),
            _ => None,
        }
    }
    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Json::Bool(b) => Some(*b),
            _ => None,
        }
    }
    pub fn as_arr(&self) -> Option<&[Json]> {
        match self {
            Json::Arr(a) => Some(a),
            _ => None,
        }
    }
    pub fn as_obj(&self) -> Option<&[(String, Json)]> {
        match self {
            Json::Obj(o) => Some(o),
            _ => None,
        }
    }
    /// A list of strings (`["a", "b"]`).
    pub fn strings(&self) -> Option<Vec<String>> {
        self.as_arr()?.iter().map(|v| v.as_str().map(str::to_string)).collect()
    }

    /// The value as JSON text, as `JSON.stringify` writes it apart from the
    /// spelling of a number and of a control character's escape, which
    /// `JSON.parse` reads back to the same value.
    pub fn write(&self, out: &mut String) {
        match self {
            Json::Null => out.push_str("null"),
            Json::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Json::Num(n) => out.push_str(&number_text(*n)),
            Json::Str(s) => write_str(out, s),
            Json::Arr(items) => {
                out.push('[');
                for (i, v) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    v.write(out);
                }
                out.push(']');
            }
            Json::Obj(pairs) => {
                out.push('{');
                for (i, (k, v)) in pairs.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    write_str(out, k);
                    out.push(':');
                    v.write(out);
                }
                out.push('}');
            }
        }
    }

    pub fn to_text(&self) -> String {
        let mut s = String::new();
        self.write(&mut s);
        s
    }
}

/// A finite number as JSON text (`JSON.stringify` writes a non-finite one as `null`).
pub fn number_text(n: f64) -> String {
    if !n.is_finite() {
        return "null".into();
    }
    if n == n.trunc() && n.abs() < 1e21 {
        return format!("{}", n as i128);
    }
    format!("{n:?}")
}

pub fn write_str(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

pub fn parse(text: &str) -> Result<Json, String> {
    let mut p = Parser { b: text.as_bytes(), i: 0, depth: 0 };
    p.ws();
    let v = p.value()?;
    p.ws();
    if p.i != p.b.len() {
        return Err(format!("JSON: text after the value at {}", p.i));
    }
    Ok(v)
}

struct Parser<'a> {
    b: &'a [u8],
    i: usize,
    depth: u32,
}

impl Parser<'_> {
    fn ws(&mut self) {
        while self.i < self.b.len() && matches!(self.b[self.i], b' ' | b'\t' | b'\n' | b'\r') {
            self.i += 1;
        }
    }
    fn eat(&mut self, c: u8) -> Result<(), String> {
        if self.b.get(self.i) == Some(&c) {
            self.i += 1;
            Ok(())
        } else {
            Err(format!("JSON: expected '{}' at {}", c as char, self.i))
        }
    }
    fn lit(&mut self, word: &str, v: Json) -> Result<Json, String> {
        if self.b[self.i..].starts_with(word.as_bytes()) {
            self.i += word.len();
            Ok(v)
        } else {
            Err(format!("JSON: bad literal at {}", self.i))
        }
    }
    fn value(&mut self) -> Result<Json, String> {
        self.depth += 1;
        if self.depth > 512 {
            return Err("JSON: nested too deeply".into());
        }
        let v = match self.b.get(self.i) {
            Some(b'n') => self.lit("null", Json::Null),
            Some(b't') => self.lit("true", Json::Bool(true)),
            Some(b'f') => self.lit("false", Json::Bool(false)),
            Some(b'"') => self.string().map(Json::Str),
            Some(b'[') => {
                self.i += 1;
                let mut items = Vec::new();
                self.ws();
                if self.b.get(self.i) == Some(&b']') {
                    self.i += 1;
                } else {
                    loop {
                        self.ws();
                        items.push(self.value()?);
                        self.ws();
                        if self.b.get(self.i) == Some(&b',') {
                            self.i += 1;
                            continue;
                        }
                        self.eat(b']')?;
                        break;
                    }
                }
                Ok(Json::Arr(items))
            }
            Some(b'{') => {
                self.i += 1;
                let mut pairs: Vec<(String, Json)> = Vec::new();
                self.ws();
                if self.b.get(self.i) == Some(&b'}') {
                    self.i += 1;
                } else {
                    loop {
                        self.ws();
                        let k = self.string()?;
                        self.ws();
                        self.eat(b':')?;
                        self.ws();
                        let v = self.value()?;
                        // JSON.parse keeps the last value of a repeated key, at its first place.
                        match pairs.iter_mut().find(|(pk, _)| *pk == k) {
                            Some(p) => p.1 = v,
                            None => pairs.push((k, v)),
                        }
                        self.ws();
                        if self.b.get(self.i) == Some(&b',') {
                            self.i += 1;
                            continue;
                        }
                        self.eat(b'}')?;
                        break;
                    }
                }
                Ok(Json::Obj(pairs))
            }
            Some(c) if *c == b'-' || c.is_ascii_digit() => self.number(),
            _ => Err(format!("JSON: unexpected text at {}", self.i)),
        };
        self.depth -= 1;
        v
    }
    fn number(&mut self) -> Result<Json, String> {
        let start = self.i;
        while self.i < self.b.len() && matches!(self.b[self.i], b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9') {
            self.i += 1;
        }
        let text = std::str::from_utf8(&self.b[start..self.i]).unwrap();
        text.parse::<f64>().map(Json::Num).map_err(|_| format!("JSON: bad number at {start}"))
    }
    fn hex4(&mut self) -> Result<u16, String> {
        let h = self.b.get(self.i..self.i + 4).ok_or("JSON: short \\u escape")?;
        self.i += 4;
        u16::from_str_radix(std::str::from_utf8(h).map_err(|_| "JSON: bad \\u escape")?, 16).map_err(|_| "JSON: bad \\u escape".into())
    }
    fn string(&mut self) -> Result<String, String> {
        self.eat(b'"')?;
        let mut out = String::new();
        loop {
            let start = self.i;
            while self.i < self.b.len() && self.b[self.i] != b'"' && self.b[self.i] != b'\\' {
                self.i += 1;
            }
            out.push_str(std::str::from_utf8(&self.b[start..self.i]).map_err(|_| "JSON: not UTF-8")?);
            match self.b.get(self.i) {
                Some(b'"') => {
                    self.i += 1;
                    return Ok(out);
                }
                Some(b'\\') => {
                    self.i += 1;
                    let c = *self.b.get(self.i).ok_or("JSON: escape at the end")?;
                    self.i += 1;
                    match c {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{8}'),
                        b'f' => out.push('\u{c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let u = self.hex4()?;
                            if (0xD800..0xDC00).contains(&u) {
                                if self.b.get(self.i..self.i + 2) != Some(b"\\u") {
                                    return Err("JSON: a lone surrogate".into());
                                }
                                self.i += 2;
                                let lo = self.hex4()?;
                                if !(0xDC00..0xE000).contains(&lo) {
                                    return Err("JSON: a lone surrogate".into());
                                }
                                let c = 0x10000 + (((u as u32) - 0xD800) << 10) + ((lo as u32) - 0xDC00);
                                out.push(char::from_u32(c).unwrap());
                            } else if (0xDC00..0xE000).contains(&u) {
                                return Err("JSON: a lone surrogate".into());
                            } else {
                                out.push(char::from_u32(u as u32).unwrap());
                            }
                        }
                        _ => return Err("JSON: bad escape".into()),
                    }
                }
                _ => return Err("JSON: unterminated string".into()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_and_writes_in_order() {
        let v = parse(r#" {"b": [1, -2.5, 1e3, true, null], "a": "x\né😀\"", "b": {"z": {}}} "#).unwrap();
        assert_eq!(v.to_text(), "{\"b\":{\"z\":{}},\"a\":\"x\\né😀\\\"\"}");
        assert_eq!(parse("[1,2.5,1e3]").unwrap().to_text(), "[1,2.5,1000]");
        assert!(parse(r#""\ud800""#).is_err());
        assert!(parse(r#""\udc00x""#).is_err());
        assert!(parse("[1,]").is_err());
        assert!(parse("{} x").is_err());
        assert_eq!(number_text(0.9), "0.9");
        assert_eq!(number_text(f64::INFINITY), "null");
    }
}
