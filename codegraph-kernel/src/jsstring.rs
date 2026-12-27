//! JavaScript's string operations as the resolution layer uses them, on
//! UTF-16 code units (docs/design/kernel-js-semantics.md). Each is proven
//! against Node, exhaustively or by a random sweep, in
//! `__tests__/kernel-jsre.test.ts`.
//!
//! - `toLowerCase` / `toUpperCase`: Unicode's full mappings (SpecialCasing,
//!   the Final_Sigma context of U+03A3) from the RUNNING Node's Unicode
//!   version's tables (`jsunicode`, generated per version in a Node of that
//!   version); a text outside ASCII answers None when the kernel holds no
//!   table for that version (the caller defers to the reference). Rust's own
//!   tables are not used: they follow the Rust release's Unicode. A lone
//!   surrogate is kept. Every code point alone and random contexts of sigma
//!   are compared with the running Node.
//! - comparison and `sort()` by UTF-16 code unit (`<` on strings, the
//!   default sort), which is not Rust's `str` order (UTF-8 bytes order
//!   U+E000–U+FFFF below the astral characters, UTF-16 above).
//! - `localeCompare` is NOT here: ICU's collation (multi-level weights,
//!   `numeric` digit runs) has no exact form without ICU's tables.
//! - `split` by a string, `trim` / `trimStart` / `trimEnd`, `padStart`,
//!   `indexOf` / `lastIndexOf` / `includes` / `startsWith` / `endsWith` at
//!   positions, `slice` / `substring` / `substr` with JavaScript's argument
//!   rules (negative, swapped, NaN, infinite), `charCodeAt` / `codePointAt`.
//! - `String(number)` (Number::toString), `parseInt`, `Number(string)`,
//!   `JSON.stringify` of a string.
//! - [`JsMap`] / [`JsSet`]: iteration in insertion order, as `Map` and
//!   `Set` iterate.

use crate::jsunicode::{self, Tables};
use crate::jstext::is_space;
use std::collections::HashMap;
use std::hash::Hash;

// ---------------------------------------------------------------------------
// Case mapping

/// The code points of `u`, a lone surrogate as itself.
fn code_points(u: &[u16]) -> Vec<u32> {
    char::decode_utf16(u.iter().copied()).map(|r| r.map_or_else(|e| u32::from(e.unpaired_surrogate()), u32::from)).collect()
}

fn push_cp(out: &mut Vec<u16>, c: u32) {
    match char::from_u32(c) {
        Some(ch) => {
            let mut b = [0u16; 2];
            out.extend_from_slice(ch.encode_utf16(&mut b));
        }
        None => out.push(c as u16),
    }
}

/// Final_Sigma as ICU (and V8) decide it: skipping case-ignorable code
/// points, a cased one before and none after.
fn final_sigma(t: &Tables, cps: &[u32], i: usize) -> bool {
    let cased = |c: u32| t.in_property("Cased", c);
    let ignorable = |c: u32| t.in_property("Case_Ignorable", c);
    let before = cps[..i].iter().rev().find(|&&c| !ignorable(c)).is_some_and(|&c| cased(c));
    let after = cps[i + 1..].iter().find(|&&c| !ignorable(c)).is_some_and(|&c| cased(c));
    before && !after
}

/// `toLowerCase()` with one version's tables.
pub fn to_lower_case_in(t: &Tables, u: &[u16]) -> Vec<u16> {
    let cps = code_points(u);
    let mut out = Vec::with_capacity(u.len());
    for (i, &c) in cps.iter().enumerate() {
        if c == 0x3A3 && final_sigma(t, &cps, i) {
            out.push(0x3C2);
            continue;
        }
        match t.lower(c) {
            Some(m) => out.extend(m.encode_utf16()),
            None => push_cp(&mut out, c),
        }
    }
    out
}

/// `toUpperCase()` with one version's tables.
pub fn to_upper_case_in(t: &Tables, u: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(u.len());
    for c in code_points(u) {
        match t.upper(c) {
            Some(m) => out.extend(m.encode_utf16()),
            None => push_cp(&mut out, c),
        }
    }
    out
}

/// `String.prototype.toLowerCase` as the running Node computes it: exact for
/// an ASCII text always, for any other with the running version's tables;
/// None (not exact: the caller defers to the reference) when the kernel holds
/// none for it (`jsunicode::runtime`).
pub fn to_lower_case(u: &[u16]) -> Option<Vec<u16>> {
    to_lower_case_with(jsunicode::runtime(), u)
}

/// `toLowerCase()` with the tables given (None: no version held).
pub fn to_lower_case_with(t: Option<&Tables>, u: &[u16]) -> Option<Vec<u16>> {
    if u.iter().all(|&c| c < 0x80) {
        return Some(u.iter().map(|&c| if (0x41..=0x5A).contains(&c) { c + 32 } else { c }).collect());
    }
    t.map(|t| to_lower_case_in(t, u))
}

/// `String.prototype.toUpperCase`, as [`to_lower_case`].
pub fn to_upper_case(u: &[u16]) -> Option<Vec<u16>> {
    to_upper_case_with(jsunicode::runtime(), u)
}

/// `toUpperCase()` with the tables given (None: no version held).
pub fn to_upper_case_with(t: Option<&Tables>, u: &[u16]) -> Option<Vec<u16>> {
    if u.iter().all(|&c| c < 0x80) {
        return Some(u.iter().map(|&c| if (0x61..=0x7A).contains(&c) { c - 32 } else { c }).collect());
    }
    t.map(|t| to_upper_case_in(t, u))
}

/// `toLowerCase` of a Rust string (None as [`to_lower_case`]).
pub fn to_lower_str(s: &str) -> Option<String> {
    if s.is_ascii() {
        return Some(s.to_ascii_lowercase());
    }
    to_lower_case(&s.encode_utf16().collect::<Vec<u16>>()).map(|u| String::from_utf16(&u).expect("a well-formed text stays well-formed"))
}

/// `toUpperCase` of a Rust string (None as [`to_lower_case`]).
pub fn to_upper_str(s: &str) -> Option<String> {
    if s.is_ascii() {
        return Some(s.to_ascii_uppercase());
    }
    to_upper_case(&s.encode_utf16().collect::<Vec<u16>>()).map(|u| String::from_utf16(&u).expect("a well-formed text stays well-formed"))
}

// ---------------------------------------------------------------------------
// Order

/// `a < b` as JavaScript compares strings: by code unit.
pub fn cmp_units(a: &[u16], b: &[u16]) -> std::cmp::Ordering {
    a.cmp(b)
}

/// The same, on Rust strings (compared as their UTF-16 units).
pub fn cmp_str(a: &str, b: &str) -> std::cmp::Ordering {
    if a.is_ascii() && b.is_ascii() {
        return a.cmp(b);
    }
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `array.sort()` of strings: stable, by code unit.
pub fn sort_strings(v: &mut [String]) {
    v.sort_by(|a, b| cmp_str(a, b));
}

// ---------------------------------------------------------------------------
// Searching and cutting

/// `ToIntegerOrInfinity` of a number argument (NaN is 0).
fn int_or_inf(x: f64) -> f64 {
    if x.is_nan() {
        0.0
    } else {
        x.trunc()
    }
}

fn clamp(x: f64, len: usize) -> usize {
    if x <= 0.0 {
        0
    } else if x >= len as f64 {
        len
    } else {
        x as usize
    }
}

fn starts_at(u: &[u16], s: &[u16], i: usize) -> bool {
    u.get(i..i + s.len()) == Some(s)
}

/// `indexOf(search, position)`.
pub fn index_of(u: &[u16], s: &[u16], position: f64) -> Option<usize> {
    let start = clamp(int_or_inf(position), u.len());
    if s.is_empty() {
        return Some(start);
    }
    (start..=u.len().checked_sub(s.len())?).find(|&i| starts_at(u, s, i))
}

/// `lastIndexOf(search, position)` (`position` undefined or NaN: +∞).
pub fn last_index_of(u: &[u16], s: &[u16], position: f64) -> Option<usize> {
    let pos = if position.is_nan() { f64::INFINITY } else { position.trunc() };
    let start = clamp(pos, u.len());
    let last = u.len().checked_sub(s.len())?;
    (0..=start.min(last)).rev().find(|&i| starts_at(u, s, i))
}

/// `includes(search, position)`.
pub fn includes(u: &[u16], s: &[u16], position: f64) -> bool {
    index_of(u, s, position).is_some()
}

/// `startsWith(search, position)`.
pub fn starts_with(u: &[u16], s: &[u16], position: f64) -> bool {
    starts_at(u, s, clamp(int_or_inf(position), u.len()))
}

/// `endsWith(search, endPosition)` (`endPosition` undefined: the length).
pub fn ends_with(u: &[u16], s: &[u16], end_position: f64) -> bool {
    let end = clamp(int_or_inf(end_position), u.len());
    end.checked_sub(s.len()).is_some_and(|start| starts_at(u, s, start))
}

/// A relative index of `slice` / `substr`: negative from the end.
fn relative(x: f64, len: usize) -> usize {
    let x = int_or_inf(x);
    if x < 0.0 {
        clamp(len as f64 + x, len)
    } else {
        clamp(x, len)
    }
}

/// `slice(start, end)` as a range (`end` undefined: +∞).
pub fn slice(len: usize, start: f64, end: f64) -> (usize, usize) {
    let a = relative(start, len);
    let b = relative(end, len);
    (a, b.max(a))
}

/// `substring(start, end)` as a range (`end` undefined: the length).
pub fn substring(len: usize, start: f64, end: f64) -> (usize, usize) {
    let a = clamp(int_or_inf(start), len);
    let b = clamp(int_or_inf(end), len);
    (a.min(b), a.max(b))
}

/// `substr(start, length)` as a range (`length` undefined: +∞).
pub fn substr(len: usize, start: f64, length: f64) -> (usize, usize) {
    let a = relative(start, len);
    let l = int_or_inf(length);
    let n = if l <= 0.0 { 0 } else { clamp(l, len - a) };
    (a, a + n)
}

/// `charCodeAt(i)`: None for NaN.
pub fn char_code_at(u: &[u16], i: f64) -> Option<u16> {
    let i = int_or_inf(i);
    if i < 0.0 || i >= u.len() as f64 {
        None
    } else {
        Some(u[i as usize])
    }
}

/// `codePointAt(i)`: None for undefined.
pub fn code_point_at(u: &[u16], i: f64) -> Option<u32> {
    let i = int_or_inf(i);
    if i < 0.0 || i >= u.len() as f64 {
        return None;
    }
    let i = i as usize;
    let a = u[i];
    if (0xD800..=0xDBFF).contains(&a) {
        if let Some(&b) = u.get(i + 1) {
            if (0xDC00..=0xDFFF).contains(&b) {
                return Some(0x10000 + ((u32::from(a) - 0xD800) << 10) + (u32::from(b) - 0xDC00));
            }
        }
    }
    Some(u32::from(a))
}

/// `split(separator, limit)` by a string, as ranges (`limit` undefined:
/// `u32::MAX`, as `ToUint32` leaves it).
pub fn split(u: &[u16], sep: &[u16], limit: u32) -> Vec<(usize, usize)> {
    let lim = limit as usize;
    let mut out = Vec::new();
    if lim == 0 {
        return out;
    }
    if sep.is_empty() {
        for i in 0..u.len().min(lim) {
            out.push((i, i + 1));
        }
        return out;
    }
    if u.is_empty() {
        return vec![(0, 0)];
    }
    let mut p = 0;
    let mut i = 0;
    while let Some(q) = index_of(&u[i..], sep, 0.0).map(|q| q + i) {
        out.push((p, q));
        if out.len() == lim {
            return out;
        }
        p = q + sep.len();
        i = p;
    }
    out.push((p, u.len()));
    out
}

/// `trim()`.
pub fn trim(u: &[u16]) -> (usize, usize) {
    let a = trim_start(u);
    let b = trim_end(u);
    (a, b.max(a))
}

/// `trimStart()`: where the kept text starts.
pub fn trim_start(u: &[u16]) -> usize {
    u.iter().position(|&c| !is_space(c)).unwrap_or(u.len())
}

/// `trimEnd()`: where the kept text ends.
pub fn trim_end(u: &[u16]) -> usize {
    u.iter().rposition(|&c| !is_space(c)).map_or(0, |k| k + 1)
}

/// `padStart(maxLength, fillString)`.
pub fn pad_start(u: &[u16], max_length: f64, fill: &[u16]) -> Vec<u16> {
    let target = int_or_inf(max_length);
    if target <= u.len() as f64 || fill.is_empty() {
        return u.to_vec();
    }
    let n = target as usize - u.len();
    let mut out: Vec<u16> = fill.iter().copied().cycle().take(n).collect();
    out.extend_from_slice(u);
    out
}

// ---------------------------------------------------------------------------
// Numbers

/// `String(x)` / `Number.prototype.toString()` of a number.
pub fn number_to_string(x: f64) -> String {
    if x.is_nan() {
        return "NaN".into();
    }
    if x == 0.0 {
        return "0".into();
    }
    if x.is_infinite() {
        return if x > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    if x < 0.0 {
        return format!("-{}", number_to_string(-x));
    }
    // The shortest digits that read back as x, and the exponent: Rust's
    // `{:e}` writes them (`d.ddde±n`).
    let e = format!("{x:e}");
    let (mant, exp) = e.split_once('e').unwrap();
    let mut digits: String = mant.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let n = exp.parse::<i32>().unwrap() + 1; // x = 0.digits × 10^n
    digits = closest_shortest(x, digits, n);
    if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let sign = if n - 1 < 0 { '-' } else { '+' };
        let ex = (n - 1).abs();
        if k == 1 {
            format!("{digits}e{sign}{ex}")
        } else {
            format!("{}.{}e{sign}{ex}", &digits[..1], &digits[1..])
        }
    }
}

/// Among the shortest digit strings that read back as `x` (Rust's `{:e}`
/// gives one), the one ECMAScript's Number::toString takes: the closest to
/// `x`'s exact value, the even one on a tie (`1217190582095837.25` is
/// `…837.2`, where Rust writes `…837.3`).
fn closest_shortest(x: f64, digits: String, n: i32) -> String {
    let k = digits.len();
    let as_num = |d: &str| -> Option<f64> { format!("0.{d}e{n}").parse::<f64>().ok() };
    let step = |d: &str, up: bool| -> Option<String> {
        let mut b = d.as_bytes().to_vec();
        let mut i = b.len();
        loop {
            if i == 0 {
                return None;
            }
            i -= 1;
            if up {
                if b[i] == b'9' {
                    b[i] = b'0';
                    continue;
                }
                b[i] += 1;
            } else {
                if b[i] == b'0' {
                    b[i] = b'9';
                    continue;
                }
                b[i] -= 1;
            }
            break;
        }
        // The same length, no leading zero.
        (b[0] != b'0').then(|| String::from_utf8(b).unwrap())
    };
    let mut best = digits.clone();
    for up in [false, true] {
        let Some(alt) = step(&digits, up) else { continue };
        if as_num(&alt) != Some(x) {
            continue;
        }
        // Compare x's exact value with the midpoint of the two candidates.
        let (lo, hi) = if up { (digits.clone(), alt.clone()) } else { (alt.clone(), digits.clone()) };
        let mid = format!("{lo}5");
        let exact = exact_digits(x, n, 1200);
        let ord = exact.as_str().cmp(&format!("{mid}{}", "0".repeat(exact.len() - mid.len())));
        best = match ord {
            std::cmp::Ordering::Less => lo,
            std::cmp::Ordering::Greater => hi,
            std::cmp::Ordering::Equal => {
                if (lo.as_bytes()[k - 1] - b'0') % 2 == 0 {
                    lo
                } else {
                    hi
                }
            }
        };
        break;
    }
    best
}

/// The digits of `x` (positive, finite) as `0.DIGITS × 10^n`, `len` of them
/// (exact: an f64 has at most 767 significant digits, and Rust prints the
/// exact expansion at any precision).
fn exact_digits(x: f64, n: i32, len: usize) -> String {
    let e = format!("{x:.1100e}");
    let (mant, exp) = e.split_once('e').unwrap();
    let ds: String = mant.chars().filter(|c| *c != '.').collect();
    let ne = exp.parse::<i32>().unwrap() + 1;
    // Align to the exponent n: n >= ne.
    let mut out = "0".repeat((n - ne).max(0) as usize);
    out.push_str(&ds);
    out.truncate(len.max(1));
    while out.len() < len {
        out.push('0');
    }
    out
}

/// `parseInt(string, radix)` (`radix` undefined: 0); None for a value of
/// 2^53 or more in a radix that is neither 10 nor a power of two.
pub fn parse_int(u: &[u16], radix: f64) -> Option<f64> {
    let mut i = trim_start(u);
    let mut sign = 1.0;
    if let Some(&c) = u.get(i) {
        if c == u16::from(b'-') || c == u16::from(b'+') {
            if c == u16::from(b'-') {
                sign = -1.0;
            }
            i += 1;
        }
    }
    // ToInt32(radix).
    let r = if radix.is_finite() { (radix.trunc() as i64 as i32) as i64 } else { 0 };
    let mut r = r;
    let mut strip = true;
    if r != 0 {
        if !(2..=36).contains(&r) {
            return Some(f64::NAN);
        }
        if r != 16 {
            strip = false;
        }
    } else {
        r = 10;
    }
    if strip && u.get(i) == Some(&u16::from(b'0')) && matches!(u.get(i + 1), Some(&c) if c == u16::from(b'x') || c == u16::from(b'X')) {
        i += 2;
        r = 16;
    }
    let digit = |c: u16| -> Option<u32> { char::from_u32(u32::from(c)).and_then(|ch| ch.to_digit(36)).filter(|&d| i64::from(d) < r) };
    let start = i;
    while u.get(i).is_some_and(|&c| digit(c).is_some()) {
        i += 1;
    }
    if i == start {
        return Some(f64::NAN);
    }
    let ds: Vec<u32> = u[start..i].iter().map(|&c| digit(c).unwrap()).collect();
    let v = if r == 10 {
        // Correctly rounded, as V8's Strtod.
        let s: String = ds.iter().map(|&d| char::from_digit(d, 10).unwrap()).collect();
        s.parse::<f64>().unwrap()
    } else if r.count_ones() == 1 {
        power_of_two_digits(&ds, r.trailing_zeros())
    } else {
        // Any other radix: exact while every partial value is an integer
        // below 2^53. Past that V8 rounds in an order of its own (parts of
        // digits, multiply-adds the C++ compiler may fuse), which the
        // specification allows and which was not reproduced: such a value is
        // refused (`None`). The layer parses radix 10 and 16 only.
        let mut v = 0f64;
        for &d in &ds {
            v = v * r as f64 + f64::from(d);
            if v >= 9_007_199_254_740_992.0 {
                return None;
            }
        }
        v
    };
    Some(sign * v)
}

/// Digits of a power-of-two radix (`bits` bits each) as the double nearest
/// their exact value, ties to even: what V8's `InternalStringToIntDouble`
/// computes.
fn power_of_two_digits(ds: &[u32], bits: u32) -> f64 {
    // The value's bits, most significant first, leading zeros dropped.
    let mut v: Vec<bool> = Vec::with_capacity(ds.len() * bits as usize);
    for &d in ds {
        for b in (0..bits).rev() {
            v.push(d >> b & 1 == 1);
        }
    }
    let first = match v.iter().position(|&b| b) {
        Some(f) => f,
        None => return 0.0,
    };
    let v = &v[first..];
    if v.len() <= 53 {
        return v.iter().fold(0f64, |a, &b| a * 2.0 + f64::from(u8::from(b)));
    }
    let mut mant: u64 = v[..53].iter().fold(0u64, |a, &b| a << 1 | u64::from(b));
    let round = v[53];
    let sticky = v[54..].iter().any(|&b| b);
    if round && (sticky || mant & 1 == 1) {
        mant += 1;
    }
    let exp = (v.len() - 53) as i32;
    if exp > 1100 {
        return f64::INFINITY;
    }
    (mant as f64) * 2f64.powi(exp)
}

/// `Number(string)` (StringToNumber).
pub fn string_to_number(u: &[u16]) -> f64 {
    let a = trim_start(u);
    let b = trim_end(u).max(a);
    let t = &u[a..b];
    if t.is_empty() {
        return 0.0;
    }
    if t.iter().any(|&c| c >= 0x80) {
        return f64::NAN;
    }
    let s: String = t.iter().map(|&c| c as u8 as char).collect();
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(rest) = s.strip_prefix(prefix) {
            if rest.is_empty() || !rest.chars().all(|c| c.is_digit(radix)) {
                return f64::NAN;
            }
            // Rounded once, to even (V8's binary-literal path).
            let ds: Vec<u32> = rest.chars().map(|c| c.to_digit(radix).unwrap()).collect();
            return power_of_two_digits(&ds, radix.trailing_zeros());
        }
    }
    let (sign, body) = match s.as_bytes()[0] {
        b'+' => (1.0, &s[1..]),
        b'-' => (-1.0, &s[1..]),
        _ => (1.0, &s[..]),
    };
    if body == "Infinity" {
        return sign * f64::INFINITY;
    }
    // StrUnsignedDecimalLiteral: digits [. digits] [e[+-]digits] | . digits [exp]
    let bytes = body.as_bytes();
    let mut i = 0;
    let int_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    let int_digits = i - int_start;
    let mut frac_digits = 0;
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        let f = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        frac_digits = i - f;
    }
    if int_digits + frac_digits == 0 {
        return f64::NAN;
    }
    if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
        i += 1;
        if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
            i += 1;
        }
        let e = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == e {
            return f64::NAN;
        }
    }
    if i != bytes.len() {
        return f64::NAN;
    }
    sign * body.parse::<f64>().unwrap_or(f64::NAN)
}

/// `JSON.stringify(string)`.
pub fn json_stringify(u: &[u16]) -> Vec<u16> {
    let mut out = vec![u16::from(b'"')];
    let mut i = 0;
    let push = |out: &mut Vec<u16>, s: &str| out.extend(s.encode_utf16());
    while i < u.len() {
        let c = u[i];
        match c {
            0x22 => push(&mut out, "\\\""),
            0x5C => push(&mut out, "\\\\"),
            0x08 => push(&mut out, "\\b"),
            0x0C => push(&mut out, "\\f"),
            0x0A => push(&mut out, "\\n"),
            0x0D => push(&mut out, "\\r"),
            0x09 => push(&mut out, "\\t"),
            0..=0x1F => push(&mut out, &format!("\\u{c:04x}")),
            0xD800..=0xDBFF if u.get(i + 1).is_some_and(|&d| (0xDC00..=0xDFFF).contains(&d)) => {
                out.push(c);
                out.push(u[i + 1]);
                i += 1;
            }
            0xD800..=0xDFFF => push(&mut out, &format!("\\u{c:04x}")),
            _ => out.push(c),
        }
        i += 1;
    }
    out.push(u16::from(b'"'));
    out
}

// ---------------------------------------------------------------------------
// Insertion-ordered collections

/// A map that iterates in insertion order, as JavaScript's `Map`: setting
/// a key it holds keeps its place, deleting and setting again moves it to
/// the end.
#[derive(Clone, Debug)]
pub struct JsMap<K: Eq + Hash + Clone, V> {
    entries: Vec<Option<(K, V)>>,
    index: HashMap<K, usize>,
}

impl<K: Eq + Hash + Clone, V> Default for JsMap<K, V> {
    fn default() -> Self {
        JsMap { entries: Vec::new(), index: HashMap::new() }
    }
}

impl<K: Eq + Hash + Clone, V> JsMap<K, V> {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn len(&self) -> usize {
        self.index.len()
    }
    pub fn is_empty(&self) -> bool {
        self.index.is_empty()
    }
    pub fn get(&self, k: &K) -> Option<&V> {
        self.index.get(k).and_then(|&i| self.entries[i].as_ref()).map(|(_, v)| v)
    }
    pub fn get_mut(&mut self, k: &K) -> Option<&mut V> {
        let i = *self.index.get(k)?;
        self.entries[i].as_mut().map(|(_, v)| v)
    }
    pub fn has(&self, k: &K) -> bool {
        self.index.contains_key(k)
    }
    /// `map.set(k, v)`.
    pub fn set(&mut self, k: K, v: V) {
        match self.index.get(&k) {
            Some(&i) => self.entries[i].as_mut().unwrap().1 = v,
            None => {
                self.index.insert(k.clone(), self.entries.len());
                self.entries.push(Some((k, v)));
            }
        }
    }
    /// `map.delete(k)`.
    pub fn delete(&mut self, k: &K) -> bool {
        let Some(i) = self.index.remove(k) else { return false };
        self.entries[i] = None;
        if self.entries.len() > 32 && self.index.len() * 2 < self.entries.len() {
            self.compact();
        }
        true
    }
    pub fn clear(&mut self) {
        self.entries.clear();
        self.index.clear();
    }
    fn compact(&mut self) {
        self.entries.retain(Option::is_some);
        for (i, e) in self.entries.iter().enumerate() {
            *self.index.get_mut(&e.as_ref().unwrap().0).unwrap() = i;
        }
    }
    /// The entries in insertion order.
    pub fn iter(&self) -> impl Iterator<Item = (&K, &V)> {
        self.entries.iter().filter_map(|e| e.as_ref().map(|(k, v)| (k, v)))
    }
    pub fn keys(&self) -> impl Iterator<Item = &K> {
        self.iter().map(|(k, _)| k)
    }
    pub fn values(&self) -> impl Iterator<Item = &V> {
        self.iter().map(|(_, v)| v)
    }
    /// The first key (`map.keys().next().value`).
    pub fn first_key(&self) -> Option<&K> {
        self.keys().next()
    }
}

/// A set that iterates in insertion order, as JavaScript's `Set`.
#[derive(Clone, Debug)]
pub struct JsSet<K: Eq + Hash + Clone>(JsMap<K, ()>);

impl<K: Eq + Hash + Clone> Default for JsSet<K> {
    fn default() -> Self {
        JsSet(JsMap::new())
    }
}

impl<K: Eq + Hash + Clone> JsSet<K> {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn add(&mut self, k: K) {
        if !self.0.has(&k) {
            self.0.set(k, ());
        }
    }
    pub fn has(&self, k: &K) -> bool {
        self.0.has(k)
    }
    pub fn delete(&mut self, k: &K) -> bool {
        self.0.delete(k)
    }
    pub fn len(&self) -> usize {
        self.0.len()
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn iter(&self) -> impl Iterator<Item = &K> {
        self.0.keys()
    }
}

// ---------------------------------------------------------------------------
// Test support

/// One operation for the proof (`debugJsString`): its answer serialized as
/// `jsre::debug::ser` writes it.
pub fn debug_op(op: &str, a: &[Vec<u16>], n: &[f64], tables: Option<&Tables>) -> Result<String, String> {
    use crate::jsre::debug::{ser, V};
    let s = |u: Vec<u16>| V::Str(u);
    let r = |(x, y): (usize, usize)| V::Arr(vec![V::Int(x as i64), V::Int(y as i64)]);
    let opt = |o: Option<usize>| o.map_or(V::Int(-1), |i| V::Int(i as i64));
    let num = |x: f64| V::Str(number_to_string(x).encode_utf16().collect());
    let arg = |k: usize| n.get(k).copied().unwrap_or(f64::NAN);
    let v = match op {
        // Each code point of a[0] alone.
        "lowerEach" | "upperEach" => V::Arr(
            code_points(&a[0])
                .into_iter()
                .map(|c| {
                    let mut u = Vec::new();
                    push_cp(&mut u, c);
                    let r = if op == "lowerEach" { to_lower_case_with(tables, &u) } else { to_upper_case_with(tables, &u) };
                    r.map_or_else(|| V::Str("REFUSED".encode_utf16().collect()), s)
                })
                .collect(),
        ),
        "lower" => to_lower_case_with(tables, &a[0]).map_or_else(|| V::Str("REFUSED".encode_utf16().collect()), s),
        "upper" => to_upper_case_with(tables, &a[0]).map_or_else(|| V::Str("REFUSED".encode_utf16().collect()), s),
        // a sorted, by index.
        "sort" => {
            let mut idx: Vec<usize> = (0..a.len()).collect();
            idx.sort_by(|&x, &y| cmp_units(&a[x], &a[y]));
            V::Arr(idx.into_iter().map(|i| V::Int(i as i64)).collect())
        }
        "indexOf" => opt(index_of(&a[0], &a[1], arg(0))),
        "lastIndexOf" => opt(last_index_of(&a[0], &a[1], arg(0))),
        "includes" => V::Bool(includes(&a[0], &a[1], arg(0))),
        "startsWith" => V::Bool(starts_with(&a[0], &a[1], arg(0))),
        "endsWith" => V::Bool(ends_with(&a[0], &a[1], arg(0))),
        "slice" => r(slice(a[0].len(), arg(0), arg(1))),
        "substring" => r(substring(a[0].len(), arg(0), arg(1))),
        "substr" => r(substr(a[0].len(), arg(0), arg(1))),
        "charCodeAt" => char_code_at(&a[0], arg(0)).map_or(V::Null, |c| V::Int(i64::from(c))),
        "codePointAt" => code_point_at(&a[0], arg(0)).map_or(V::Null, |c| V::Int(i64::from(c))),
        "split" => V::Arr(split(&a[0], &a[1], if n.is_empty() { u32::MAX } else { arg(0) as u32 }).into_iter().map(r).collect()),
        "trim" => r(trim(&a[0])),
        "trimStart" => V::Int(trim_start(&a[0]) as i64),
        "trimEnd" => V::Int(trim_end(&a[0]) as i64),
        "padStart" => s(pad_start(&a[0], arg(0), &a[1])),
        "numberToString" => V::Arr(n.iter().map(|&x| num(x)).collect()),
        "parseInt" => parse_int(&a[0], arg(0)).map_or_else(|| V::Str("REFUSED".encode_utf16().collect()), num),
        "number" => num(string_to_number(&a[0])),
        "json" => s(json_stringify(&a[0])),
        // `map.set(a[i], i)` where n[i] is 0, `map.delete(a[i])` where 1; then
        // the entries in iteration order; the same through a `JsSet`.
        "map" => {
            let mut m: JsMap<Vec<u16>, i64> = JsMap::new();
            let mut st: JsSet<Vec<u16>> = JsSet::new();
            for (i, k) in a.iter().enumerate() {
                if n.get(i) == Some(&1.0) {
                    m.delete(k);
                    st.delete(k);
                } else {
                    m.set(k.clone(), i as i64);
                    st.add(k.clone());
                }
            }
            V::Arr(vec![
                V::Arr(m.iter().map(|(k, v)| V::Arr(vec![s(k.clone()), V::Int(*v)])).collect()),
                V::Arr(st.iter().map(|k| s(k.clone())).collect()),
            ])
        }
        other => return Err(format!("unknown op {other}")),
    };
    let mut out = String::new();
    ser(&v, &mut out);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn numbers_print_as_javascript() {
        for (x, want) in [
            (0.0, "0"),
            (-0.0, "0"),
            (1.0, "1"),
            (-12.5, "-12.5"),
            (0.1, "0.1"),
            (1e21, "1e+21"),
            (1e20, "100000000000000000000"),
            (1e-7, "1e-7"),
            (1.5e-7, "1.5e-7"),
            (0.000001, "0.000001"),
            (123456789012345680000.0, "123456789012345680000"),
            (f64::NAN, "NaN"),
            (f64::INFINITY, "Infinity"),
        ] {
            assert_eq!(number_to_string(x), want, "{x}");
        }
    }

    #[test]
    fn map_keeps_insertion_order() {
        let mut m = JsMap::new();
        for k in ["b", "a", "c"] {
            m.set(k, 1);
        }
        m.set("b", 2);
        m.delete(&"a");
        m.set("a", 3);
        assert_eq!(m.iter().map(|(k, v)| (*k, *v)).collect::<Vec<_>>(), vec![("b", 2), ("c", 1), ("a", 3)]);
        for i in 0..100 {
            m.set(Box::leak(format!("k{i}").into_boxed_str()), i);
        }
        for i in 0..90 {
            m.delete(&&*format!("k{i}").leak());
        }
        assert_eq!(m.keys().next(), Some(&"b"));
        assert_eq!(m.len(), 13);
    }

    #[test]
    fn sigma_and_order() {
        let t = jsunicode::tables_for("16.0").unwrap();
        assert_eq!(String::from_utf16(&to_lower_case_in(t, &u("ΑΣ ΣΑ Σ"))).unwrap(), "ας σα σ");
        // No version handed over in this test binary: a text outside ASCII is not exact.
        if jsunicode::runtime().is_none() {
            assert_eq!(to_lower_case(&u("Σ")), None);
            assert_eq!(to_lower_case(&u("AB")), Some(u("ab")));
        }
        assert_eq!(cmp_str("\u{FF61}", "\u{1F600}"), std::cmp::Ordering::Greater);
        assert_eq!("\u{FF61}".cmp("\u{1F600}"), std::cmp::Ordering::Less);
    }
}
