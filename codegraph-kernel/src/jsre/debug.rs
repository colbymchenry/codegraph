//! The proof's side of the kernel: every operation the reference uses a
//! pattern with, on each text, written as one line of a small serialization
//! that `__tests__/kernel-jsre.test.ts` writes the same way from V8's
//! answers (`jsreReference` in `__tests__/jsre-reference.ts`).
//!
//! Per text, in order:
//!   1. `exec` with `lastIndex` at 0, 1, the middle, the length and one past
//!      it: the match (`[index, group…]`, a group that took no part `null`)
//!      and `lastIndex` after;
//!   2. a loop of `exec` from `lastIndex` 0, as the reference's loops are
//!      written (`if (m[0] === '') re.lastIndex++`), at most 200 matches; one
//!      `exec` for a pattern with neither `g` nor `y`;
//!   3. `test` from 0, and `lastIndex` after;
//!   4. `String.prototype.match`, and `lastIndex` after;
//!   5. `matchAll` (`TypeError` without `g`);
//!   6. `replace` with a template holding every `$` form, and `lastIndex`;
//!   7. `replace` with a function of the match;
//!   8. `replaceAll` with the template (`TypeError` without `g`);
//!   9. `split` with no limit, a limit of 2 and of 0;
//!  10. `search`.

use super::text::{JsStr, JsString, JsText};
use super::{JsRegex, Match, Replacement};
use std::fmt::Write;

/// The template `replace` is given: every `$` form.
pub const TEMPLATE: &str = "[$&|$1|$2|$10|$01|$00|$<a>|$<b>|$`|$'|$$|$0|$<x|$9]";
/// The template for a text longer than [`LONG_TEXT`] units: without `` $` ``
/// and `$'`, whose output grows with the square of the text when a pattern
/// matches at every place.
pub const TEMPLATE_LONG: &str = "[$&|$1|$2|$10|$01|$00|$<a>|$<b>|$$|$0|$<x|$9]";
pub const LONG_TEXT: usize = 1000;

pub enum V {
    Null,
    Bool(bool),
    Int(i64),
    Str(Vec<u16>),
    Arr(Vec<V>),
}

pub fn ser(v: &V, out: &mut String) {
    match v {
        V::Null => out.push_str("null"),
        V::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        V::Int(i) => {
            let _ = write!(out, "{i}");
        }
        V::Str(u) => {
            out.push('"');
            for &c in u {
                if (0x20..0x7F).contains(&c) && c != 0x22 && c != 0x5C {
                    out.push(c as u8 as char);
                } else {
                    let _ = write!(out, "\\u{c:04x}");
                }
            }
            out.push('"');
        }
        V::Arr(a) => {
            out.push('[');
            for (k, x) in a.iter().enumerate() {
                if k > 0 {
                    out.push(',');
                }
                ser(x, out);
            }
            out.push(']');
        }
    }
}

fn s(js: JsStr<'_>, a: usize, b: usize) -> V {
    V::Str(js.units(a, b))
}

fn m_v(js: JsStr<'_>, m: &Match) -> V {
    let mut a = vec![V::Int(m.start() as i64)];
    for g in &m.groups {
        a.push(match g {
            Some((x, y)) => s(js, *x, *y),
            None => V::Null,
        });
    }
    V::Arr(a)
}

fn opt_m(js: JsStr<'_>, m: Option<Match>) -> V {
    m.map_or(V::Null, |m| m_v(js, &m))
}

fn jsstring(x: &JsString) -> V {
    V::Str(x.to_units())
}

/// The ten operations on one text, serialized.
pub fn run_one(re: &JsRegex, t: &JsText<'_>) -> String {
    let js = t.js();
    let len = t.len();
    let flags = re.flags();
    let gy = flags.global || flags.sticky;
    let mut out = Vec::new();
    // 1.
    let mut starts = vec![0, 1, len / 2, len, len + 1];
    starts.dedup();
    let mut ex = Vec::new();
    for p in starts {
        let mut li = p;
        let m = re.exec(t, &mut li);
        ex.push(V::Arr(vec![opt_m(js, m), V::Int(li as i64)]));
    }
    out.push(V::Arr(ex));
    // 2.
    let mut lp = Vec::new();
    let mut li = 0usize;
    for _ in 0..(if gy { 200 } else { 1 }) {
        let Some(m) = re.exec(t, &mut li) else {
            lp.push(V::Null);
            break;
        };
        let empty = m.start() == m.end();
        lp.push(m_v(js, &m));
        if empty {
            li += 1;
        }
    }
    out.push(V::Arr(lp));
    // 3.
    let mut li = 0;
    let b = re.test(t, &mut li);
    out.push(V::Arr(vec![V::Bool(b), V::Int(li as i64)]));
    // 4.
    let mut li = 0;
    let m = re.str_match(t, &mut li);
    let mv = match m {
        None => V::Null,
        Some(v) if flags.global => V::Arr(v.iter().map(|m| s(js, m.start(), m.end())).collect()),
        Some(v) => m_v(js, &v[0]),
    };
    out.push(V::Arr(vec![mv, V::Int(li as i64)]));
    // 5.
    out.push(match re.match_all(t, 0) {
        Ok(v) => V::Arr(v.iter().map(|m| m_v(js, m)).collect()),
        Err(_) => V::Str("TypeError".encode_utf16().collect()),
    });
    // 6.
    let tpl: Vec<u16> = if len > LONG_TEXT { TEMPLATE_LONG } else { TEMPLATE }.encode_utf16().collect();
    let mut li = 0;
    let r = re.replace(t, Replacement::Template(JsStr::Units(&tpl)), &mut li);
    out.push(V::Arr(vec![jsstring(&r), V::Int(li as i64)]));
    // 7.
    let mut f = |m: &Match, js: JsStr<'_>| {
        let mut o = JsString::new();
        o.push_str(&format!("{{{}:", m.start()));
        for (k, g) in m.groups.iter().enumerate() {
            if k > 0 {
                o.push_unit(u16::from(b'|'));
            }
            match g {
                Some((a, b)) => o.push_js(js.slice(*a, *b)),
                None => o.push_unit(u16::from(b'~')),
            }
        }
        o.push_unit(u16::from(b'}'));
        o
    };
    let mut li = 0;
    let r = re.replace(t, Replacement::Func(&mut f), &mut li);
    out.push(V::Arr(vec![jsstring(&r), V::Int(li as i64)]));
    // 8.
    let mut li = 0;
    out.push(match re.replace_all(t, Replacement::Template(JsStr::Units(&tpl)), &mut li) {
        Ok(r) => jsstring(&r),
        Err(_) => V::Str("TypeError".encode_utf16().collect()),
    });
    // 9.
    let mut sp = Vec::new();
    for lim in [None, Some(2), Some(0)] {
        sp.push(V::Arr(
            re.split(t, lim)
                .into_iter()
                .map(|p| match p {
                    Some((a, b)) => s(js, a, b),
                    None => V::Null,
                })
                .collect(),
        ));
    }
    out.push(V::Arr(sp));
    // 10.
    out.push(V::Int(re.search(t) as i64));
    let mut o = String::new();
    ser(&V::Arr(out), &mut o);
    o
}
