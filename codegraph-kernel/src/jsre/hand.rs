//! Tier 3: matchers written out by hand for refused patterns on a hot path,
//! registered under the pattern's source and flags. `JsRegex::new` takes a
//! registered matcher before the other tiers; the generated proof
//! (`__tests__/kernel-jsre.test.ts`) holds each to V8 and to tier 2 on the
//! same texts, and the Rust test `hand_matchers_agree_with_regress` to tier
//! 2 on random texts.
//!
//! To add one: write a type implementing [`HandMatcher`] whose comment
//! carries the JavaScript source and says why it matches what the engine
//! matches (the leftmost start, the same span, the same groups), and add its
//! source and flags to [`lookup`] and to [`REGISTERED`].

use super::text::JsStr;
use super::{HandMatcher, Match};

/// Every registered pattern: (source, flags).
pub const REGISTERED: &[(&str, &str)] = &[(r"(?<![\w$.])return\b", "g"), (r"(?<![\w$.])function\b", "g")];

pub fn lookup(source: &str, flags: &str) -> Option<&'static dyn HandMatcher> {
    match (source, flags) {
        (r"(?<![\w$.])return\b", "g") => Some(&KEYWORD_RETURN),
        (r"(?<![\w$.])function\b", "g") => Some(&KEYWORD_FUNCTION),
        _ => None,
    }
}

/// `/(?<![\w$.])KEYWORD\b/g` for a keyword of ASCII word characters.
///
/// The pattern has no group and no alternative: a match is the keyword's
/// units at `i`, where the unit before `i` (if any) is not `[A-Za-z0-9_$.]`
/// (the lookbehind reads one unit: `[\w$.]` is a class of ASCII units
/// without `u`), and the unit after the keyword, if any, is not a word unit
/// (`\b` after a word unit: JavaScript's `\b` is ASCII without `u`). The
/// leftmost such `i` from `start` is the engine's match; a sticky search
/// tests `start` only.
pub struct Keyword(&'static [u8]);

static KEYWORD_RETURN: Keyword = Keyword(b"return");
static KEYWORD_FUNCTION: Keyword = Keyword(b"function");

#[inline]
fn word(u: u16) -> bool {
    crate::jstext::is_word(u)
}

impl HandMatcher for Keyword {
    fn find(&self, text: JsStr<'_>, start: usize, sticky: bool) -> Option<Match> {
        let k = self.0;
        let n = text.len();
        let at = |i: usize| -> bool {
            if i + k.len() > n {
                return false;
            }
            if !(0..k.len()).all(|j| text.at(i + j) == u16::from(k[j])) {
                return false;
            }
            if i > 0 {
                let b = text.at(i - 1);
                if word(b) || b == u16::from(b'$') || b == u16::from(b'.') {
                    return false;
                }
            }
            !(i + k.len() < n && word(text.at(i + k.len())))
        };
        let found = if sticky {
            at(start).then_some(start)
        } else {
            match text {
                JsStr::Ascii(b) => {
                    let mut i = start;
                    loop {
                        let rel = b.get(i..)?.windows(k.len()).position(|w| w == k)?;
                        i += rel;
                        if at(i) {
                            break Some(i);
                        }
                        i += 1;
                    }
                }
                JsStr::Units(_) => (start..n).find(|&i| at(i)),
            }
        }?;
        Some(Match { groups: vec![Some((found, found + k.len()))] })
    }
}
