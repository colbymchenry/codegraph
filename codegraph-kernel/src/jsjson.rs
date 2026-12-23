//! `JSON.parse` on UTF-16 code units: the grammar V8 accepts (ECMA-404: white
//! space is tab, line feed, carriage return and space only; no comment, no
//! trailing comma, no leading `+` or `.5`, no control character in a string),
//! strings kept as units (a lone surrogate, raw or written `\ud800`, stays as
//! it is), and a key written twice answering its last value, as
//! `CreateDataProperty` leaves it. Iterative: a text nested a million deep is
//! read without recursion (V8's `JSON.parse` is iterative too).
//!
//! Used where the reference calls `JSON.parse` on a file's text
//! (`packageJsonMain`) and by test entries that take arguments with lone
//! surrogates.

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Num(f64),
    Str(Vec<u16>),
    Arr(Vec<Value>),
    /// Every pair as written, in order; [`Value::get`] answers the last of a key.
    Obj(Vec<(Vec<u16>, Value)>),
}

/// A value nested a million deep is dropped without recursion.
impl Drop for Value {
    fn drop(&mut self) {
        let mut stack: Vec<Value> = match self {
            Value::Arr(a) => std::mem::take(a),
            Value::Obj(o) => std::mem::take(o).into_iter().map(|(_, v)| v).collect(),
            _ => return,
        };
        while let Some(mut v) = stack.pop() {
            match &mut v {
                Value::Arr(a) => stack.append(a),
                Value::Obj(o) => stack.extend(std::mem::take(o).into_iter().map(|(_, v)| v)),
                _ => {}
            }
        }
    }
}

impl Value {
    /// The items of a list, taken out of it.
    pub fn into_arr(mut self) -> Option<Vec<Value>> {
        match &mut self {
            Value::Arr(a) => Some(std::mem::take(a)),
            _ => None,
        }
    }
    /// The value of own property `key` (the last pair of that key), for an object.
    pub fn get(&self, key: &str) -> Option<&Value> {
        match self {
            Value::Obj(pairs) => pairs.iter().rev().find(|(k, _)| k.iter().copied().eq(key.encode_utf16())).map(|(_, v)| v),
            _ => None,
        }
    }
    pub fn units(&self) -> Option<Vec<u16>> {
        match self {
            Value::Str(s) => Some(s.clone()),
            _ => None,
        }
    }
}

fn is_ws(c: u16) -> bool {
    c == 0x09 || c == 0x0A || c == 0x0D || c == 0x20
}

enum Frame {
    Arr(Vec<Value>),
    Obj(Vec<(Vec<u16>, Value)>, Vec<u16>),
}

/// `JSON.parse(text)`; `Err` where it throws a `SyntaxError`.
pub fn parse(t: &[u16]) -> Result<Value, ()> {
    let mut i = 0usize;
    let n = t.len();
    let skip = |i: &mut usize| {
        while *i < n && is_ws(t[*i]) {
            *i += 1;
        }
    };
    let mut stack: Vec<Frame> = Vec::new();
    loop {
        // A value.
        skip(&mut i);
        if i >= n {
            return Err(());
        }
        let c = t[i];
        let value: Value;
        if c == b'[' as u16 {
            i += 1;
            skip(&mut i);
            if i < n && t[i] == b']' as u16 {
                i += 1;
                value = Value::Arr(Vec::new());
            } else {
                stack.push(Frame::Arr(Vec::new()));
                continue;
            }
        } else if c == b'{' as u16 {
            i += 1;
            skip(&mut i);
            if i < n && t[i] == b'}' as u16 {
                i += 1;
                value = Value::Obj(Vec::new());
            } else {
                let key = string(t, &mut i)?;
                skip(&mut i);
                if i >= n || t[i] != b':' as u16 {
                    return Err(());
                }
                i += 1;
                stack.push(Frame::Obj(Vec::new(), key));
                continue;
            }
        } else if c == b'"' as u16 {
            value = Value::Str(string(t, &mut i)?);
        } else if starts(t, i, "true") {
            i += 4;
            value = Value::Bool(true);
        } else if starts(t, i, "false") {
            i += 5;
            value = Value::Bool(false);
        } else if starts(t, i, "null") {
            i += 4;
            value = Value::Null;
        } else {
            value = Value::Num(number(t, &mut i)?);
        }
        // Close what the value completes.
        let mut v = value;
        loop {
            skip(&mut i);
            match stack.last_mut() {
                None => {
                    return if i == n { Ok(v) } else { Err(()) };
                }
                Some(Frame::Arr(items)) => {
                    items.push(v);
                    if i < n && t[i] == b',' as u16 {
                        i += 1;
                        break;
                    }
                    if i < n && t[i] == b']' as u16 {
                        i += 1;
                        let Some(Frame::Arr(items)) = stack.pop() else { unreachable!() };
                        v = Value::Arr(items);
                        continue;
                    }
                    return Err(());
                }
                Some(Frame::Obj(pairs, key)) => {
                    pairs.push((std::mem::take(key), v));
                    if i < n && t[i] == b',' as u16 {
                        i += 1;
                        skip(&mut i);
                        let k = string(t, &mut i)?;
                        skip(&mut i);
                        if i >= n || t[i] != b':' as u16 {
                            return Err(());
                        }
                        i += 1;
                        *key = k;
                        break;
                    }
                    if i < n && t[i] == b'}' as u16 {
                        i += 1;
                        let Some(Frame::Obj(pairs, _)) = stack.pop() else { unreachable!() };
                        v = Value::Obj(pairs);
                        continue;
                    }
                    return Err(());
                }
            }
        }
    }
}

fn starts(t: &[u16], i: usize, s: &str) -> bool {
    let b = s.as_bytes();
    i + b.len() <= t.len() && b.iter().enumerate().all(|(k, &c)| t[i + k] == c as u16)
}

fn hex(c: u16) -> Option<u16> {
    match c {
        0x30..=0x39 => Some(c - 0x30),
        0x41..=0x46 => Some(c - 0x41 + 10),
        0x61..=0x66 => Some(c - 0x61 + 10),
        _ => None,
    }
}

/// A string at `t[*i] == '"'`; leaves `*i` past its closing quote.
fn string(t: &[u16], i: &mut usize) -> Result<Vec<u16>, ()> {
    if *i >= t.len() || t[*i] != b'"' as u16 {
        return Err(());
    }
    *i += 1;
    let mut out = Vec::new();
    while *i < t.len() {
        let c = t[*i];
        if c == b'"' as u16 {
            *i += 1;
            return Ok(out);
        }
        if c < 0x20 {
            return Err(());
        }
        if c == b'\\' as u16 {
            *i += 1;
            let e = *t.get(*i).ok_or(())?;
            let ch = match e {
                0x22 => 0x22,
                0x5C => 0x5C,
                0x2F => 0x2F,
                0x62 => 0x08,
                0x66 => 0x0C,
                0x6E => 0x0A,
                0x72 => 0x0D,
                0x74 => 0x09,
                0x75 => {
                    let mut v: u16 = 0;
                    for k in 1..=4 {
                        let d = hex(*t.get(*i + k).ok_or(())?).ok_or(())?;
                        v = v * 16 + d;
                    }
                    *i += 4;
                    v
                }
                _ => return Err(()),
            };
            out.push(ch);
            *i += 1;
            continue;
        }
        out.push(c);
        *i += 1;
    }
    Err(())
}

/// A number: `-? (0 | [1-9][0-9]*) (\.[0-9]+)? ([eE][+-]?[0-9]+)?`.
fn number(t: &[u16], i: &mut usize) -> Result<f64, ()> {
    let start = *i;
    let digit = |c: u16| (0x30..=0x39).contains(&c);
    let at = |k: usize| t.get(k).copied().unwrap_or(0);
    if at(*i) == b'-' as u16 {
        *i += 1;
    }
    if at(*i) == b'0' as u16 {
        *i += 1;
    } else if digit(at(*i)) {
        while digit(at(*i)) {
            *i += 1;
        }
    } else {
        return Err(());
    }
    if at(*i) == b'.' as u16 {
        *i += 1;
        if !digit(at(*i)) {
            return Err(());
        }
        while digit(at(*i)) {
            *i += 1;
        }
    }
    if at(*i) == b'e' as u16 || at(*i) == b'E' as u16 {
        *i += 1;
        if at(*i) == b'+' as u16 || at(*i) == b'-' as u16 {
            *i += 1;
        }
        if !digit(at(*i)) {
            return Err(());
        }
        while digit(at(*i)) {
            *i += 1;
        }
    }
    let s: String = t[start..*i].iter().map(|&c| c as u8 as char).collect();
    s.parse::<f64>().map_err(|_| ())
}

/// `JSON.parse` of a Rust string (test support).
pub fn parse_str(s: &str) -> Result<Value, String> {
    parse(&s.encode_utf16().collect::<Vec<u16>>()).map_err(|_| "not JSON".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn p(s: &str) -> Result<Value, ()> {
        parse(&s.encode_utf16().collect::<Vec<u16>>())
    }
    #[test]
    fn grammar() {
        assert!(p("{\"main\": \"x\", \"main\": 2}").unwrap().get("main") == Some(&Value::Num(2.0)));
        assert!(p("[1,]").is_err());
        assert!(p("{\"a\":1,}").is_err());
        assert!(p("\u{a0}1").is_err());
        assert!(p("01").is_err());
        assert!(p("-").is_err());
        assert!(p("1.").is_err());
        assert!(p(" [ [ ] , { } ] ").is_ok());
        assert_eq!(p("\"\\ud800\"").unwrap(), Value::Str(vec![0xD800]));
        assert!(p("\"\t\"").is_err());
        let deep = "[".repeat(200_000) + &"]".repeat(200_000);
        assert!(p(&deep).is_ok());
    }
}
