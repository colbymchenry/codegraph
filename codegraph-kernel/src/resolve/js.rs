//! What the ported functions need of JavaScript's own operations, exactly as
//! the language defines them: an array index read with a number, `slice` and
//! `startsWith` with any number (negative, fractional, past the end), on
//! UTF-16 code units, which is what every offset and column of the reference
//! counts.

/// `ToIntegerOrInfinity`: NaN is 0, a fraction is truncated toward zero.
pub fn to_integer(x: f64) -> f64 {
    if x.is_nan() {
        0.0
    } else {
        x.trunc()
    }
}

/// `array[x]` for a number `x`: the index it names, if an element is there.
pub fn index(len: usize, x: f64) -> Option<usize> {
    if x >= 0.0 && x.fract() == 0.0 && x < len as f64 {
        Some(x as usize)
    } else {
        None
    }
}

/// The relative index `slice` makes of `x` over a length `len`.
fn relative(len: usize, x: f64) -> usize {
    let x = to_integer(x);
    let len_f = len as f64;
    if x < 0.0 {
        (len_f + x).max(0.0) as usize
    } else {
        x.min(len_f) as usize
    }
}

/// The range `slice(start, end)` takes of something `len` long (`end` absent: to the end).
pub fn slice_range(len: usize, start: f64, end: Option<f64>) -> (usize, usize) {
    let from = relative(len, start);
    let to = end.map_or(len, |e| relative(len, e));
    (from, to.max(from))
}

/// `s.slice(start, end)` on code units.
pub fn slice(s: &[u16], start: f64, end: Option<f64>) -> &[u16] {
    let (a, b) = slice_range(s.len(), start, end);
    &s[a..b]
}

/// `s.startsWith(search, position)` on code units.
pub fn starts_with_at(s: &[u16], search: &[u16], position: f64) -> bool {
    let p = to_integer(position).clamp(0.0, s.len() as f64) as usize;
    s[p..].starts_with(search)
}

/// `Math.min(a, b)`: NaN when either is NaN (`f64::min` would ignore it), and -0 below +0.
pub fn min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a == b {
        if a.is_sign_negative() { a } else { b }
    } else {
        a.min(b)
    }
}

/// `Math.max(a, b)`: NaN when either is NaN, and +0 above -0.
pub fn max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a == b {
        if a.is_sign_negative() { b } else { a }
    } else {
        a.max(b)
    }
}

/// A Rust string as code units.
pub fn units(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slices_as_javascript_does() {
        let s = units("abcdef");
        assert_eq!(slice(&s, 2.0, None), &units("cdef")[..]);
        assert_eq!(slice(&s, -2.0, None), &units("ef")[..]);
        assert_eq!(slice(&s, 1.0, Some(-1.0)), &units("bcde")[..]);
        assert_eq!(slice(&s, 4.0, Some(2.0)), &units("")[..]);
        assert_eq!(slice(&s, 1.7, Some(9.0)), &units("bcdef")[..]);
        assert_eq!(slice(&s, f64::NAN, None), &s[..]);
        assert_eq!(slice(&s, -99.0, Some(1.0)), &units("a")[..]);
        assert!(starts_with_at(&s, &units("cd"), 2.0));
        assert!(starts_with_at(&s, &units("ab"), -5.0));
        assert!(!starts_with_at(&s, &units("a"), 99.0));
        assert!(starts_with_at(&s, &units(""), 99.0));
        assert_eq!(index(3, 2.0), Some(2));
        assert_eq!(index(3, 3.0), None);
        assert_eq!(index(3, -1.0), None);
        assert_eq!(index(3, 1.5), None);
    }

    #[test]
    fn min_and_max_as_javascript_does() {
        assert!(min(1.0, f64::NAN).is_nan());
        assert!(min(f64::NAN, 1.0).is_nan());
        assert!(max(1.0, f64::NAN).is_nan());
        assert_eq!(min(2.0, 1.0), 1.0);
        assert_eq!(max(2.0, 1.0), 2.0);
        assert!(min(0.0, -0.0).is_sign_negative());
        assert!(min(-0.0, 0.0).is_sign_negative());
        assert!(max(-0.0, 0.0).is_sign_positive());
        assert!(max(0.0, -0.0).is_sign_positive());
        assert_eq!(min(f64::NEG_INFINITY, 0.0), f64::NEG_INFINITY);
    }
}
