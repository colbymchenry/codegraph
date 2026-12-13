//! A text as a JavaScript string: ASCII as its bytes, any other as UTF-16
//! code units; every offset in code units. The views the `regex` crate reads
//! (see `translate.rs`) are built once per text, on first use, with a table
//! from each unit to its byte in the view, so an offset converts in one
//! lookup (unit → byte) or one binary search (byte → unit), never by a scan
//! from the start of the text.

use super::translate::{view_char_of_unit, SUBST_BLOCK};
use std::cell::{OnceCell, RefCell};
use std::rc::Rc;

/// The source of a text.
#[derive(Clone, Copy, Debug)]
pub enum JsStr<'a> {
    /// All ASCII: a byte is a unit.
    Ascii(&'a [u8]),
    /// UTF-16 code units (possibly holding lone surrogates).
    Units(&'a [u16]),
}

impl<'a> JsStr<'a> {
    #[inline]
    pub fn len(&self) -> usize {
        match self {
            JsStr::Ascii(b) => b.len(),
            JsStr::Units(u) => u.len(),
        }
    }
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
    /// The unit at `i` (`charCodeAt`).
    #[inline]
    pub fn at(&self, i: usize) -> u16 {
        match self {
            JsStr::Ascii(b) => u16::from(b[i]),
            JsStr::Units(u) => u[i],
        }
    }
    pub fn get(&self, i: usize) -> Option<u16> {
        (i < self.len()).then(|| self.at(i))
    }
    /// The units of `[a, b)`, owned.
    pub fn units(&self, a: usize, b: usize) -> Vec<u16> {
        match self {
            JsStr::Ascii(s) => s[a..b].iter().map(|&c| u16::from(c)).collect(),
            JsStr::Units(u) => u[a..b].to_vec(),
        }
    }
    pub fn slice(&self, a: usize, b: usize) -> JsStr<'a> {
        match *self {
            JsStr::Ascii(s) => JsStr::Ascii(&s[a..b]),
            JsStr::Units(u) => JsStr::Units(&u[a..b]),
        }
    }
    /// The text of `[a, b)` as a Rust string (a lone surrogate becomes U+FFFD).
    pub fn to_string_lossy(&self, a: usize, b: usize) -> String {
        match self {
            JsStr::Ascii(s) => String::from_utf8_lossy(&s[a..b]).into_owned(),
            JsStr::Units(u) => String::from_utf16_lossy(&u[a..b]),
        }
    }
}

/// A text whose culprits cannot each be given a private-use substitute: it holds too many units of
/// the block (`JsText::units16_subst`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Exhausted;

/// A view: a Rust string in which each character is one character of the
/// pattern's mode, and the byte of each unit.
pub struct View {
    pub s: String,
    /// `byte[i]`: the byte offset in `s` of unit `i` (`byte[len]` = `s.len()`);
    /// the trail of a pair (in the code-point view) holds its lead's byte.
    pub byte: Vec<u32>,
}

impl View {
    #[inline]
    pub fn unit_of_byte(&self, b: usize) -> usize {
        self.byte.partition_point(|&x| (x as usize) < b)
    }
}

/// A text with its views, built when a pattern first needs them.
pub struct JsText<'a> {
    src: JsStr<'a>,
    owned: Option<JsString>,
    /// The text as the caller gave it, when it was a well-formed `&str`.
    as_str: Option<&'a str>,
    unit_view: OnceCell<View>,
    cp_view: OnceCell<Option<View>>,
    has_line_breaks: OnceCell<bool>,
    widened: OnceCell<Vec<u16>>,
    /// The text with its culprits replaced, for the culprits of one version (keyed by the
    /// culprit list's address): see `units16_subst`.
    subst: RefCell<Option<(usize, Result<Option<Rc<[u16]>>, Exhausted>)>>,
    /// The ASCII text as a Rust string, built on first use: the regex layer asks for it on every
    /// search, and checking the whole text's UTF-8 on each call made a scan of many matches quadratic.
    ascii_str: OnceCell<Option<String>>,
}

impl<'a> JsText<'a> {
    pub fn from_str(s: &'a str) -> JsText<'a> {
        if s.is_ascii() {
            JsText::new(JsStr::Ascii(s.as_bytes()), None, Some(s))
        } else {
            let units: Vec<u16> = s.encode_utf16().collect();
            JsText::new(JsStr::Units(&[]), Some(JsString::Units(units)), Some(s))
        }
    }

    /// Bytes that are all ASCII (checked).
    pub fn from_ascii(b: &'a [u8]) -> JsText<'a> {
        assert!(b.is_ascii(), "JsText::from_ascii on a text that is not ASCII");
        JsText::new(JsStr::Ascii(b), None, None)
    }

    pub fn from_units(u: &'a [u16]) -> JsText<'a> {
        if u.iter().all(|&c| c < 0x80) {
            let bytes: Vec<u8> = u.iter().map(|&c| c as u8).collect();
            return JsText::new(JsStr::Ascii(&[]), Some(JsString::Ascii(bytes)), None);
        }
        JsText::new(JsStr::Units(u), None, None)
    }

    pub fn from_js(s: JsStr<'a>) -> JsText<'a> {
        match s {
            JsStr::Ascii(b) => JsText::from_ascii(b),
            JsStr::Units(u) => JsText::from_units(u),
        }
    }

    fn new(src: JsStr<'a>, owned: Option<JsString>, as_str: Option<&'a str>) -> JsText<'a> {
        JsText { src, owned, as_str, unit_view: OnceCell::new(), cp_view: OnceCell::new(), has_line_breaks: OnceCell::new(), widened: OnceCell::new(), subst: RefCell::new(None), ascii_str: OnceCell::new() }
    }

    /// The text's units.
    #[inline]
    pub fn js(&self) -> JsStr<'_> {
        match &self.owned {
            Some(v) => v.as_js(),
            None => self.src,
        }
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.js().len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// All ASCII: the text is its own view, byte for unit.
    pub fn ascii(&self) -> Option<&str> {
        match self.js() {
            // ASCII is UTF-8; checked once per text, not per search.
            JsStr::Ascii(b) => self.ascii_str.get_or_init(|| std::str::from_utf8(b).ok().map(str::to_owned)).as_deref(),
            JsStr::Units(_) => None,
        }
    }

    /// The view without `u`: one character per unit.
    pub fn unit_view(&self) -> &View {
        self.unit_view.get_or_init(|| {
            let js = self.js();
            let n = js.len();
            let mut s = String::with_capacity(n + n / 2);
            let mut byte = Vec::with_capacity(n + 1);
            for i in 0..n {
                byte.push(s.len() as u32);
                let c = view_char_of_unit(u32::from(js.at(i)));
                s.push(char::from_u32(c).expect("a view character"));
            }
            byte.push(s.len() as u32);
            View { s, byte }
        })
    }

    /// The view with `u`: one character per code point; None when the text
    /// holds a lone surrogate (it has no such view).
    pub fn cp_view(&self) -> Option<&View> {
        self.cp_view
            .get_or_init(|| {
                let js = self.js();
                let n = js.len();
                let s: String = match self.as_str {
                    Some(s) => s.to_owned(),
                    None => {
                        let mut s = String::with_capacity(n);
                        for c in char::decode_utf16((0..n).map(|i| js.at(i))) {
                            s.push(c.ok()?);
                        }
                        s
                    }
                };
                let mut byte = Vec::with_capacity(n + 1);
                let mut b = 0u32;
                for c in s.chars() {
                    byte.push(b);
                    if c.len_utf16() == 2 {
                        byte.push(b);
                    }
                    b += c.len_utf8() as u32;
                }
                byte.push(b);
                Some(View { s, byte })
            })
            .as_ref()
    }

    /// The text holds `\r`, U+2028 or U+2029: a line anchor the `regex`
    /// crate cannot read the way JavaScript does.
    pub fn has_line_breaks_besides_lf(&self) -> bool {
        *self.has_line_breaks.get_or_init(|| {
            let js = self.js();
            (0..js.len()).any(|i| matches!(js.at(i), 0x0D | 0x2028 | 0x2029))
        })
    }

    /// The text's units with each culprit replaced by a private-use unit of its own, for a
    /// back reference under `i` (tier 2): `culprits` (ascending) get the first block units
    /// the text does not hold, in order. One unit for one unit, so every offset holds. A text
    /// with no culprit is `Ok(None)` (it is read as it is, with no copy); the one scan decides
    /// it, and the copy is kept for the next search over the same text. A text that holds so many
    /// block units that the culprits cannot each have one is `Err(Exhausted)`: no exact answer
    /// exists for it in this tier, and the caller refuses it (`JsRegex::falls_back_on`).
    pub fn units16_subst(&self, culprits: &'static [u16]) -> Result<Option<Rc<[u16]>>, Exhausted> {
        let key = culprits.as_ptr() as usize;
        if let Some((k, v)) = &*self.subst.borrow() {
            if *k == key {
                return v.clone();
            }
        }
        let u = self.units16();
        let out = if u.iter().any(|c| culprits.binary_search(c).is_ok()) {
            let mut held = vec![false; usize::from(u16::MAX) + 1];
            for &c in u {
                held[usize::from(c)] = true;
            }
            let free: Vec<u16> = (SUBST_BLOCK.0..=SUBST_BLOCK.1).filter(|&c| !held[c as usize]).take(culprits.len()).map(|c| c as u16).collect();
            if free.len() < culprits.len() {
                Err(Exhausted)
            } else {
                let mut sub: Vec<u16> = u.to_vec();
                for c in sub.iter_mut() {
                    if let Ok(k) = culprits.binary_search(c) {
                        *c = free[k];
                    }
                }
                Ok(Some(Rc::from(sub)))
            }
        } else {
            Ok(None)
        };
        *self.subst.borrow_mut() = Some((key, out.clone()));
        out
    }

    /// The text's units (an ASCII text's built once, on first use).
    pub fn units16(&self) -> &[u16] {
        match self.js() {
            JsStr::Units(u) => u,
            JsStr::Ascii(b) => self.widened.get_or_init(|| b.iter().map(|&c| u16::from(c)).collect()),
        }
    }
}

/// An owned JavaScript string: ASCII bytes while every unit written is
/// ASCII, units from the first that is not.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum JsString {
    Ascii(Vec<u8>),
    Units(Vec<u16>),
}

impl Default for JsString {
    fn default() -> Self {
        JsString::Ascii(Vec::new())
    }
}

impl JsString {
    pub fn new() -> JsString {
        JsString::default()
    }

    pub fn len(&self) -> usize {
        match self {
            JsString::Ascii(b) => b.len(),
            JsString::Units(u) => u.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn upgrade(&mut self) -> &mut Vec<u16> {
        if let JsString::Ascii(b) = self {
            let u: Vec<u16> = b.iter().map(|&c| u16::from(c)).collect();
            *self = JsString::Units(u);
        }
        match self {
            JsString::Units(u) => u,
            JsString::Ascii(_) => unreachable!(),
        }
    }

    pub fn push_unit(&mut self, c: u16) {
        match self {
            JsString::Ascii(b) if c < 0x80 => b.push(c as u8),
            _ => self.upgrade().push(c),
        }
    }

    pub fn push_js(&mut self, s: JsStr<'_>) {
        match (&mut *self, s) {
            (JsString::Ascii(b), JsStr::Ascii(a)) => b.extend_from_slice(a),
            (JsString::Units(u), JsStr::Ascii(a)) => u.extend(a.iter().map(|&c| u16::from(c))),
            (_, JsStr::Units(v)) => {
                if let JsString::Ascii(b) = self {
                    if v.iter().all(|&c| c < 0x80) {
                        b.extend(v.iter().map(|&c| c as u8));
                        return;
                    }
                }
                self.upgrade().extend_from_slice(v);
            }
        }
    }

    pub fn push_str(&mut self, s: &str) {
        if s.is_ascii() {
            self.push_js(JsStr::Ascii(s.as_bytes()));
        } else {
            let u: Vec<u16> = s.encode_utf16().collect();
            self.push_js(JsStr::Units(&u));
        }
    }

    pub fn as_js(&self) -> JsStr<'_> {
        match self {
            JsString::Ascii(b) => JsStr::Ascii(b),
            JsString::Units(u) => JsStr::Units(u),
        }
    }

    pub fn to_units(&self) -> Vec<u16> {
        match self {
            JsString::Ascii(b) => b.iter().map(|&c| u16::from(c)).collect(),
            JsString::Units(u) => u.clone(),
        }
    }

    pub fn to_string_lossy(&self) -> String {
        let js = self.as_js();
        js.to_string_lossy(0, js.len())
    }
}
