//! JavaScript's regular expressions in the kernel, with V8's answers on
//! every text (docs/design/kernel-js-semantics.md).
//!
//! One interface, three tiers behind it:
//!
//! 1. **Translated** (`translate.rs`): the pattern rewritten for the `regex`
//!    crate (as fast as V8), when the translator can make it exact; a
//!    pattern with a line anchor under `m` reads a text holding `\r`,
//!    U+2028 or U+2029 by tier 2, and a `u` pattern a text holding a lone
//!    surrogate.
//! 2. **Fallback**: the `regress` crate, an engine written to ECMAScript's
//!    semantics, on UTF-16 units: every pattern the translator refuses.
//! 3. **Hand** (`hand.rs`): a matcher written out for a refused pattern on a
//!    hot path, registered under the pattern's source and flags.
//!
//! The operations are JavaScript's, with its `lastIndex` rules: `exec`,
//! `test`, `String.prototype.match` / `matchAll` / `replace` / `replaceAll`
//! / `split` / `search`. Every offset is in UTF-16 code units. A pattern is
//! compiled once, in a static (`jsre!`).

pub mod debug;
pub mod engine;
pub mod hand;
pub mod parse;
pub mod sample;
pub mod text;
pub mod translate;

pub use parse::Flags;
pub use text::{JsStr, JsString, JsText};

use regex_automata::meta;
use regex_automata::util::syntax;
use regex_automata::{Anchored, Input};
use std::sync::OnceLock;

/// The tier a pattern is matched by.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tier {
    Translated,
    Fallback,
    Hand,
}

impl Tier {
    pub fn name(self) -> &'static str {
        match self {
            Tier::Translated => "translated",
            Tier::Fallback => "fallback",
            Tier::Hand => "hand",
        }
    }
}

/// A match: its span and each group's (`None`: the group took no part).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Match {
    /// `groups[0]` is the whole match.
    pub groups: Vec<Option<(usize, usize)>>,
}

impl Match {
    #[inline]
    pub fn start(&self) -> usize {
        self.groups[0].unwrap().0
    }
    #[inline]
    pub fn end(&self) -> usize {
        self.groups[0].unwrap().1
    }
    /// Group `i` (0 the whole match).
    #[inline]
    pub fn get(&self, i: usize) -> Option<(usize, usize)> {
        self.groups.get(i).copied().flatten()
    }
}

/// A hand-written matcher (tier 3): the leftmost match at or after `start`
/// (at `start` only when `sticky`), with the reference's groups.
pub trait HandMatcher: Sync + Send {
    fn find(&self, text: JsStr<'_>, start: usize, sticky: bool) -> Option<Match>;
}

enum Engine {
    Translated { re: meta::Regex, line_guard: bool },
    Fallback,
    Hand(&'static dyn HandMatcher),
}

/// A compiled JavaScript regular expression.
pub struct JsRegex {
    source: String,
    flags_str: String,
    flags: Flags,
    groups: usize,
    names: Vec<(String, u32)>,
    engine: Engine,
    /// Why the translator refused (tiers 2 and 3).
    refusal: Option<String>,
    /// The translated pattern (tier 1).
    translated: Option<String>,
    /// The source and flags `regress` compiles.
    regress_source: (String, regress::Flags),
    /// Why tier 2 is not exact for this pattern (it has no tier then but a
    /// hand-written one; `JsRegex::new` refuses it).
    inexact: Option<String>,
    fallback: OnceLock<Result<regress::Regex, String>>,
    /// Tier 2 reads a back reference under `i` (without `u`) on the text with the
    /// version's culprits replaced (`JsText::units16_subst`): their list.
    subst: Option<&'static [u16]>,
    /// Under `u`, `exec` from inside a pair starts at the pair's lead (V8),
    /// except for a pattern V8 runs as a plain string search: one astral
    /// character alone, without `i` or `y` (`/😀/gu` from inside a pair finds
    /// the next one; `/😀x/gu`, `/(?:😀)/gu`, `/😀/giu`, `/😀/yu` step back).
    steps_back: bool,
}

/// A compile error: what V8 throws (`SyntaxError`), or a pattern no tier
/// can read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompileError(pub String);

/// A `TypeError` the reference would throw (`matchAll` / `replaceAll`
/// with a pattern that has no `g`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TypeError(pub &'static str);

/// What `replace` writes for each match.
pub enum Replacement<'r> {
    /// A replacement string with `$1`, `$<name>`, `$&`, `` $` ``, `$'`, `$$`.
    Template(JsStr<'r>),
    /// A function of the match.
    Func(&'r mut dyn FnMut(&Match, JsStr<'_>) -> JsString),
}

fn build_meta(pattern: &str) -> Result<meta::Regex, String> {
    meta::Regex::builder()
        .syntax(syntax::Config::new().unicode(true).utf8(true).nest_limit(500))
        .build(pattern)
        .map_err(|e| e.to_string())
}

fn regress_flags(f: &Flags) -> regress::Flags {
    regress::Flags {
        icase: f.ignore_case,
        multiline: f.multiline,
        dot_all: f.dot_all,
        unicode: f.unicode,
        unicode_sets: f.unicode_sets,
        ..Default::default()
    }
}

impl JsRegex {
    /// `new RegExp(source, flags)`, in the best tier that reads it.
    ///
    /// A `\p{…}` reads the running Unicode version's tables
    /// (`jsunicode::runtime`): hand the version over before the first pattern
    /// is compiled. With none held, such a pattern has no exact tier (an
    /// error here) and the caller defers to the reference.
    pub fn new(source: &str, flags: &str) -> Result<JsRegex, CompileError> {
        JsRegex::build(source, flags, None, crate::jsunicode::runtime(), None)
    }

    /// The pattern as a Node of Unicode `version` would read it (tests).
    pub fn with_unicode(source: &str, flags: &str, tier: Option<Tier>, version: &str) -> Result<JsRegex, CompileError> {
        JsRegex::build(source, flags, tier, crate::jsunicode::tables_for(version), None)
    }

    /// The pattern read with the tables given (None: no version held).
    pub fn with_tables(source: &str, flags: &str, tier: Option<Tier>, tables: Option<&crate::jsunicode::Tables>) -> Result<JsRegex, CompileError> {
        JsRegex::build(source, flags, tier, tables, None)
    }

    /// The pattern as it would be compiled under V8 `v8` (its
    /// `process.versions.v8`) with the tables given: for proving a V8 version
    /// not on the list, and for testing the gate, without touching the
    /// process's versions.
    pub fn with_runtime(source: &str, flags: &str, tier: Option<Tier>, tables: Option<&crate::jsunicode::Tables>, v8: &str) -> Result<JsRegex, CompileError> {
        JsRegex::build(source, flags, tier, tables, Some(v8))
    }

    /// The pattern in the given tier, or an error when that tier cannot read
    /// it (for tests and measurements).
    pub fn with_tier(source: &str, flags: &str, tier: Tier) -> Result<JsRegex, CompileError> {
        JsRegex::build(source, flags, Some(tier), crate::jsunicode::runtime(), None)
    }

    fn build(source: &str, flags_str: &str, want: Option<Tier>, tables: Option<&crate::jsunicode::Tables>, v8: Option<&str>) -> Result<JsRegex, CompileError> {
        // What depends on the running engine's version follows it, or is
        // refused: exactness was shown under the V8 versions of
        // `engine::V8_PROVEN` only (its bugs included), so under any other,
        // or none handed over, no pattern has an exact tier.
        let v8: Option<&str> = match v8 {
            Some(v) => Some(v),
            None => engine::runtime_v8(),
        };
        let Some(profile) = v8.and_then(engine::profile) else {
            return Err(CompileError(format!(
                "no exact tier: V8 {} is not a version the proof has run under ({})",
                v8.unwrap_or("(none handed over)"),
                engine::V8_PROVEN.join(", ")
            )));
        };
        let flags = Flags::parse(flags_str).map_err(|e| CompileError(format!("{e:?}")))?;
        let parsed = parse::parse_with(source, &flags, tables, profile.modifiers_and_duplicate_names);
        // V8's Canonicalize for this Unicode version (None: no table held).
        let canon = tables.and_then(|t| t.canon_table());
        let (groups, names, refusal, translated) = match &parsed {
            Err(parse::ParseError::Syntax(m)) => return Err(CompileError(format!("Invalid regular expression: /{source}/{flags_str}: {m}"))),
            Err(parse::ParseError::Unsupported(m)) => (None, Vec::new(), Some(m.clone()), None),
            Ok(p) => match translate::translate(p, &flags, canon) {
                Ok(t) => (Some(p.groups as usize), p.names.clone(), None, Some(t)),
                Err(r) => (Some(p.groups as usize), p.names.clone(), Some(r), None),
            },
        };
        // Tier 2's pattern: as written, or without `i` (see
        // `translate::regress_source_without_i`).
        let mut regress_source = (source.to_owned(), regress_flags(&flags));
        if let Ok(p) = &parsed {
            regress_source.0 = translate::regress_source(p, &flags);
        }
        let mut inexact = None;
        // Tier 2 with a back reference under `i`: the culprits of this version (see `subst`).
        let mut subst: Option<&'static [u16]> = None;
        // V8's Canonicalize for this Unicode version (None: no table held).
        // V8 can match `\B` empty inside a surrogate pair under `u`
        // (`"r\u{10400}.".split(/\B/u)` cuts the pair); `regress` never
        // starts there.
        let not_word_boundary = match &parsed {
            Ok(p) => translate::has_not_word_boundary(&p.root),
            Err(_) => scan_source(source).not_word_boundary,
        };
        // Likewise an empty match a negative lookaround allows inside a
        // pair: `/(?!().)/su` matches at 1 of a lone astral character in V8.
        let lookaround = match &parsed {
            Ok(p) => translate::has_lookaround(&p.root),
            Err(_) => scan_source(source).lookaround,
        };
        if flags.unicode_mode() && lookaround {
            inexact = Some("a lookaround with the u flag (V8 can match empty inside a surrogate pair)".to_owned());
        }
        if flags.unicode_mode() && not_word_boundary {
            inexact = Some("\\B with the u flag (V8 matches it empty inside a surrogate pair)".to_owned());
        }
        if let Ok(p) = &parsed {
            if translate::regress_nested_lazy_hazard(&p.root) {
                inexact = Some("a choice inside a braced quantifier inside a repeating one (regress misses V8's match)".to_owned());
            }
            if translate::v8_engines_disagree(&p.root) {
                inexact = Some("a positive lookahead inside a quantifier (V8's interpreter and its compiled code can answer differently)".to_owned());
            }
            if p.v8_reads_half_a_pair {
                inexact = Some("a reference to a group not opened yet, directly before a raw astral character (V8 reads that character as its trail unit alone)".to_owned());
            }
            if translate::self_reference(p) {
                inexact = Some("a back reference inside the group it names (regress reads it otherwise)".to_owned());
            }
        }
        if flags.ignore_case && !flags.unicode_mode() {
            match &parsed {
                // A back reference compares by Canonicalize under `i`, which `regress` folds
                // differently for some units: tier 2 keeps its `i` (the source printed raw, as
                // set up above) and reads the text with the culprits replaced, for a pattern
                // the gate passes.
                Ok(p) if translate::has_back_reference(&p.root) => match tables {
                    Some(t) if canon.is_some() => match translate::subst_gate(p, t.culprits()) {
                        Ok(()) => subst = Some(t.culprits()),
                        Err(why) => inexact = Some(format!("a back reference under the i flag: {why}")),
                    },
                    _ => inexact = Some("a back reference under the i flag (no Canonicalize table for this Unicode version)".to_owned()),
                },
                Ok(p) => match translate::regress_source_without_i(p, &flags, canon) {
                    Ok(s) => {
                        regress_source.0 = s;
                        regress_source.1.icase = false;
                    }
                    Err(why) => inexact = Some(why),
                },
                Err(_) => inexact = Some("a pattern the parser does not read, under the i flag".to_owned()),
            }
        }
        if let Err(parse::ParseError::Unsupported(_)) = &parsed {
            // A pattern the parser does not read (a `\p{…}` of a property the
            // running version's tables do not hold, or with no version handed
            // over; a group name outside ASCII; the `v` flag) would go to
            // `regress` as written, with its own Unicode tables (17.0 in
            // regress 0.12) and none of the workarounds the printed source
            // carries: never exact.
            inexact = Some("a pattern the parser does not read (a Unicode property the running version's tables do not hold, or none handed over)".to_owned());
        }
        if flags.ignore_case && flags.unicode_mode() {
            // `regress` folds by its own Unicode version's tables, not the
            // running Node's.
            inexact = Some("the i flag with u (regress folds by its own Unicode version)".to_owned());
        }
        let hand = hand::lookup(source, flags_str);
        let tier = match want {
            Some(t) => t,
            None if hand.is_some() => Tier::Hand,
            None if translated.is_some() => Tier::Translated,
            None => Tier::Fallback,
        };
        let mut re = JsRegex {
            source: source.to_owned(),
            flags_str: flags_str.to_owned(),
            flags: flags.clone(),
            groups: groups.unwrap_or(0),
            names,
            engine: Engine::Fallback,
            refusal,
            translated: None,
            regress_source,
            inexact,
            fallback: OnceLock::new(),
            subst,
            steps_back: profile.lone_astral_atom_steps_back
                || !(flags.unicode
                    && !flags.ignore_case
                    && !flags.sticky
                    && matches!(&parsed, Ok(p) if matches!(p.root, parse::Node::Char(c) if c > 0xFFFF))),
        };
        match tier {
            Tier::Translated => {
                let t = translated.ok_or_else(|| CompileError(format!("refused: {}", re.refusal.clone().unwrap_or_default())))?;
                let m = build_meta(&t.pattern).map_err(|e| CompileError(format!("the regex crate refused the translation: {e}")))?;
                re.translated = Some(t.pattern.clone());
                // A text the view cannot hold (a line break besides `\n` under a
                // line anchor; a lone surrogate under `u`) goes to tier 2,
                // which must then read the pattern exactly.
                if t.line_guard || flags.unicode_mode() {
                    if let Some(why) = &re.inexact {
                        return Err(CompileError(format!("no exact tier for every text: {why}")));
                    }
                    re.regress()?;
                }
                re.engine = Engine::Translated { re: m, line_guard: t.line_guard };
            }
            Tier::Hand => {
                re.engine = Engine::Hand(hand.ok_or_else(|| CompileError("no hand-written matcher".into()))?);
            }
            Tier::Fallback => {
                if want.is_none() {
                    if let Some(why) = &re.inexact {
                        return Err(CompileError(format!("no exact tier: {why} (a hand-written matcher is needed)")));
                    }
                }
                re.regress()?;
            }
        }
        if groups.is_none() {
            // The parser did not read the pattern: V8's pre-scan.
            let scan = scan_source(source);
            re.groups = scan.groups;
            re.names = scan.names;
        }
        Ok(re)
    }

    fn regress(&self) -> Result<&regress::Regex, CompileError> {
        self.fallback
            .get_or_init(|| regress::Regex::with_flags(&self.regress_source.0, self.regress_source.1).map_err(|e| e.to_string()))
            .as_ref()
            .map_err(|e| CompileError(format!("regress refused the pattern: {e}")))
    }

    pub fn source(&self) -> &str {
        &self.source
    }
    pub fn flags(&self) -> &Flags {
        &self.flags
    }
    pub fn flags_str(&self) -> &str {
        &self.flags_str
    }
    pub fn tier(&self) -> Tier {
        match self.engine {
            Engine::Translated { .. } => Tier::Translated,
            Engine::Fallback => Tier::Fallback,
            Engine::Hand(_) => Tier::Hand,
        }
    }
    /// Why the translator refused the pattern, if it did.
    pub fn refusal(&self) -> Option<&str> {
        self.refusal.as_deref()
    }
    /// Why tier 2 cannot read this pattern exactly, if it cannot.
    pub fn inexact(&self) -> Option<&str> {
        self.inexact.as_deref()
    }
    /// The source tier 2 compiles.
    pub fn regress_source(&self) -> &str {
        &self.regress_source.0
    }
    /// The `regex` crate's pattern (tier 1).
    pub fn translated(&self) -> Option<&str> {
        self.translated.as_deref()
    }
    /// How many capturing groups.
    pub fn group_count(&self) -> usize {
        self.groups
    }
    /// The named groups and their indexes.
    pub fn group_names(&self) -> &[(String, u32)] {
        &self.names
    }
    /// Group `name`'s index.
    pub fn group_index(&self, name: &str) -> Option<usize> {
        self.names.iter().find(|(n, _)| n == name).map(|&(_, i)| i as usize)
    }

    fn unicode(&self) -> bool {
        self.flags.unicode_mode()
    }

    /// Whether `text` is read by the backup tier (`regress`): a pattern of
    /// that tier, or a translated one whose view cannot hold the text (a line
    /// break besides `\n` under a line anchor, a lone surrogate under `u`). A
    /// caller that builds a pattern from a project's own data asks this
    /// before matching, since the backup tier has no step budget.
    pub fn falls_back_on(&self, text: &JsText<'_>) -> bool {
        match &self.engine {
            Engine::Hand(_) => false,
            Engine::Fallback => true,
            Engine::Translated { line_guard, .. } => {
                (*line_guard && text.has_line_breaks_besides_lf()) || (self.unicode() && text.ascii().is_none() && text.cp_view().is_none())
            }
        }
    }

    /// The leftmost match at or after `start` (at `start` only when
    /// `sticky`); `start <= text.len()`.
    pub fn find_at(&self, text: &JsText<'_>, start: usize, sticky: bool) -> Option<Match> {
        match &self.engine {
            Engine::Hand(h) => h.find(text.js(), start, sticky),
            Engine::Translated { re, line_guard } => {
                if *line_guard && text.has_line_breaks_besides_lf() {
                    return self.find_fallback(text, start, sticky);
                }
                if let Some(s) = text.ascii() {
                    return self.find_meta(re, s, start, sticky, None);
                }
                let view = if self.unicode() {
                    match text.cp_view() {
                        Some(v) => v,
                        None => return self.find_fallback(text, start, sticky),
                    }
                } else {
                    text.unit_view()
                };
                self.find_meta(re, &view.s, view.byte[start] as usize, sticky, Some(view))
            }
            Engine::Fallback => self.find_fallback(text, start, sticky),
        }
    }

    fn find_meta(&self, re: &meta::Regex, hay: &str, start: usize, sticky: bool, view: Option<&text::View>) -> Option<Match> {
        let input = Input::new(hay).range(start..).anchored(if sticky { Anchored::Yes } else { Anchored::No });
        let unit = |b: usize| view.map_or(b, |v| v.unit_of_byte(b));
        if self.groups == 0 {
            // No group: the span alone, without the captures' slots.
            let m = re.search(&input)?;
            return Some(Match { groups: vec![Some((unit(m.start()), unit(m.end())))] });
        }
        let mut caps = re.create_captures();
        re.search_captures(&input, &mut caps);
        if !caps.is_match() {
            return None;
        }
        let groups = (0..=self.groups).map(|i| caps.get_group(i).map(|sp| (unit(sp.start), unit(sp.end)))).collect();
        Some(Match { groups })
    }

    fn find_fallback(&self, text: &JsText<'_>, start: usize, sticky: bool) -> Option<Match> {
        let re = self.regress().expect("a pattern of tier 1 that regress cannot read");
        // The text's units (an ASCII text's widened once, kept with it):
        // regress's ASCII search was not used, so one search reads every
        // text the same way.
        // A text whose culprits have no substitutes is refused (`falls_back_on`, which every
        // tier-2 pattern answers true to): no answer is given for it here.
        let sub = match self.subst {
            Some(c) => match text.units16_subst(c) {
                Ok(s) => s,
                Err(_) => return None,
            },
            None => None,
        };
        let units: &[u16] = match &sub {
            Some(v) => v,
            None => text.units16(),
        };
        let m = if self.unicode() {
            re.find_from_utf16(units, start).next()
        } else {
            // Without `u` every unit is an element (no pairs).
            re.find_from_ucs2(units, start).next()
        }?;
        // A sticky search: the leftmost match from `start` is the one at
        // `start` when there is one there.
        if sticky && m.start() != start {
            return None;
        }
        let mut groups = Vec::with_capacity(self.groups + 1);
        groups.push(Some((m.start(), m.end())));
        for i in 1..=self.groups {
            groups.push(m.group(i).map(|r| (r.start, r.end)));
        }
        Some(Match { groups })
    }

    /// `AdvanceStringIndex`: one unit, or one code point under `u`.
    pub fn advance(&self, text: JsStr<'_>, i: usize) -> usize {
        advance(text, i, self.unicode())
    }

    /// `RegExp.prototype.exec` with the regular expression's `lastIndex`.
    pub fn exec(&self, text: &JsText<'_>, last_index: &mut usize) -> Option<Match> {
        let global_or_sticky = self.flags.global || self.flags.sticky;
        let mut li = if global_or_sticky { *last_index } else { 0 };
        let len = text.len();
        if li > len {
            if global_or_sticky {
                *last_index = 0;
            }
            return None;
        }
        // Under `u` an index inside a pair stands for the pair (V8).
        if self.unicode() && li > 0 && li < len {
            let js = text.js();
            if (0xDC00..=0xDFFF).contains(&js.at(li)) && (0xD800..=0xDBFF).contains(&js.at(li - 1)) {
                // The plain string search V8 runs for a lone astral character
                // looks from the trail on, where that character cannot start:
                // the next code point is the same place to look from.
                if self.steps_back {
                    li -= 1;
                } else {
                    li += 1;
                }
            }
        }
        match self.find_at(text, li, self.flags.sticky) {
            None => {
                if global_or_sticky {
                    *last_index = 0;
                }
                None
            }
            Some(m) => {
                if global_or_sticky {
                    *last_index = m.end();
                }
                Some(m)
            }
        }
    }

    /// `RegExp.prototype.test`.
    pub fn test(&self, text: &JsText<'_>, last_index: &mut usize) -> bool {
        self.exec(text, last_index).is_some()
    }

    /// `regex.test(text)` on a regular expression with no `g` and no `y`
    /// (whose `lastIndex` nothing reads).
    pub fn is_match(&self, text: &JsText<'_>) -> bool {
        debug_assert!(!self.flags.global && !self.flags.sticky);
        self.find_at(text, 0, false).is_some()
    }

    /// `String.prototype.match`: without `g`, `exec`; with `g`, the spans of
    /// every match (None for `null`).
    pub fn str_match(&self, text: &JsText<'_>, last_index: &mut usize) -> Option<Vec<Match>> {
        if !self.flags.global {
            return self.exec(text, last_index).map(|m| vec![m]);
        }
        *last_index = 0;
        let mut out = Vec::new();
        while let Some(m) = self.exec(text, last_index) {
            if m.start() == m.end() {
                *last_index = self.advance(text.js(), *last_index);
            }
            out.push(Match { groups: vec![m.groups[0]] });
        }
        (!out.is_empty()).then_some(out)
    }

    /// `String.prototype.matchAll` (the regular expression's own
    /// `lastIndex` is copied, not changed).
    pub fn match_all(&self, text: &JsText<'_>, last_index: usize) -> Result<Vec<Match>, TypeError> {
        if !self.flags.global {
            return Err(TypeError("String.prototype.matchAll called with a non-global RegExp argument"));
        }
        let mut li = last_index;
        let mut out = Vec::new();
        while let Some(m) = self.exec(text, &mut li) {
            if m.start() == m.end() {
                li = self.advance(text.js(), li);
            }
            out.push(m);
        }
        Ok(out)
    }

    /// The matches `replace` replaces (RegExp.prototype[@@replace]).
    fn replace_matches(&self, text: &JsText<'_>, last_index: &mut usize) -> Vec<Match> {
        if !self.flags.global {
            return self.exec(text, last_index).into_iter().collect();
        }
        *last_index = 0;
        let mut out = Vec::new();
        while let Some(m) = self.exec(text, last_index) {
            if m.start() == m.end() {
                *last_index = self.advance(text.js(), *last_index);
            }
            out.push(m);
        }
        out
    }

    /// `String.prototype.replace` with this regular expression.
    pub fn replace(&self, text: &JsText<'_>, replacement: Replacement<'_>, last_index: &mut usize) -> JsString {
        let matches = self.replace_matches(text, last_index);
        let js = text.js();
        let mut out = JsString::new();
        let mut next = 0usize;
        let mut replacement = replacement;
        for m in &matches {
            let position = m.start().min(js.len());
            let s = match &mut replacement {
                Replacement::Template(t) => self.substitution(js, m, *t),
                Replacement::Func(f) => f(m, js),
            };
            if position >= next {
                out.push_js(js.slice(next, position));
                out.push_js(s.as_js());
                next = position + (m.end() - m.start());
            }
        }
        if next < js.len() {
            out.push_js(js.slice(next, js.len()));
        }
        out
    }

    /// `String.prototype.replaceAll` with this regular expression.
    pub fn replace_all(&self, text: &JsText<'_>, replacement: Replacement<'_>, last_index: &mut usize) -> Result<JsString, TypeError> {
        if !self.flags.global {
            return Err(TypeError("replaceAll must be called with a global RegExp"));
        }
        Ok(self.replace(text, replacement, last_index))
    }

    /// `GetSubstitution`: the replacement string `t` for match `m`.
    pub fn substitution(&self, js: JsStr<'_>, m: &Match, t: JsStr<'_>) -> JsString {
        let mut out = JsString::new();
        let n = t.len();
        let groups = self.groups;
        let mut k = 0;
        let at = |i: usize| t.get(i);
        while k < n {
            let c = t.at(k);
            if c != u16::from(b'$') || k + 1 >= n {
                out.push_unit(c);
                k += 1;
                continue;
            }
            let d = t.at(k + 1);
            match d {
                0x24 => {
                    out.push_unit(0x24);
                    k += 2;
                }
                0x26 => {
                    out.push_js(js.slice(m.start(), m.end()));
                    k += 2;
                }
                0x60 => {
                    out.push_js(js.slice(0, m.start()));
                    k += 2;
                }
                0x27 => {
                    let tail = m.end().min(js.len());
                    out.push_js(js.slice(tail, js.len()));
                    k += 2;
                }
                0x30..=0x39 => {
                    let d1 = usize::from(d - 0x30);
                    let two = at(k + 2).filter(|c| (0x30..=0x39).contains(c)).map(|c| d1 * 10 + usize::from(c - 0x30));
                    let (index, len) = match two {
                        Some(v) if !(v > groups) => (v, 3),
                        _ => (d1, 2),
                    };
                    if index >= 1 && index <= groups {
                        if let Some((a, b)) = m.get(index) {
                            out.push_js(js.slice(a, b));
                        }
                    } else {
                        out.push_js(t.slice(k, k + len));
                    }
                    k += len;
                }
                0x3C => {
                    let gt = (k + 2..n).find(|&i| t.at(i) == u16::from(b'>'));
                    match gt {
                        Some(gt) if !self.names.is_empty() => {
                            let name: String = t.to_string_lossy(k + 2, gt);
                            if let Some(i) = self.group_index(&name) {
                                if let Some((a, b)) = m.get(i) {
                                    out.push_js(js.slice(a, b));
                                }
                            }
                            k = gt + 1;
                        }
                        _ => {
                            out.push_js(t.slice(k, k + 2));
                            k += 2;
                        }
                    }
                }
                _ => {
                    out.push_unit(c);
                    k += 1;
                }
            }
        }
        out
    }

    /// `String.prototype.split` with this regular expression: each piece's
    /// span, or None for a group that took no part. `limit`: None for
    /// `undefined`, else the number `ToUint32` gives.
    pub fn split(&self, text: &JsText<'_>, limit: Option<u32>) -> Vec<Option<(usize, usize)>> {
        let lim = limit.unwrap_or(u32::MAX) as usize;
        let mut out = Vec::new();
        if lim == 0 {
            return out;
        }
        let size = text.len();
        let js = text.js();
        if size == 0 {
            if self.find_at(text, 0, true).is_none() {
                out.push(Some((0, 0)));
            }
            return out;
        }
        let mut p = 0usize;
        let mut q = 0usize;
        while q < size {
            // The leftmost match from q is the splitter's sticky match at the
            // first position from q where one exists.
            let Some(m) = self.find_at(text, q, false) else { break };
            if m.start() >= size {
                break;
            }
            let e = m.end().min(size);
            if e == p {
                q = self.advance(js, m.start());
                continue;
            }
            out.push(Some((p, m.start())));
            if out.len() == lim {
                return out;
            }
            p = e;
            for i in 1..=self.groups {
                out.push(m.get(i));
                if out.len() == lim {
                    return out;
                }
            }
            q = p;
        }
        out.push(Some((p, size)));
        out
    }

    /// `String.prototype.search`: the first match's index, or -1 (the
    /// regular expression's `lastIndex` is kept).
    pub fn search(&self, text: &JsText<'_>) -> isize {
        self.find_at(text, 0, self.flags.sticky).map_or(-1, |m| m.start() as isize)
    }
}

/// `AdvanceStringIndex`.
pub fn advance(text: JsStr<'_>, i: usize, unicode: bool) -> usize {
    if !unicode || i + 1 >= text.len() {
        return i + 1;
    }
    if (0xD800..=0xDBFF).contains(&text.at(i)) && (0xDC00..=0xDFFF).contains(&text.at(i + 1)) {
        i + 2
    } else {
        i + 1
    }
}

struct SourceScan {
    groups: usize,
    names: Vec<(String, u32)>,
    not_word_boundary: bool,
    lookaround: bool,
}

/// The capturing groups (and their names) of a source the parser did not
/// read (a `\p{…}` pattern), found as V8's pre-scan finds them, and whether
/// it holds `\B` outside a class.
fn scan_source(source: &str) -> SourceScan {
    let s: Vec<char> = source.chars().collect();
    let mut out = SourceScan { groups: 0, names: Vec::new(), not_word_boundary: false, lookaround: false };
    let (mut i, mut class) = (0, false);
    while i < s.len() {
        match s[i] {
            '\\' => {
                if !class && s.get(i + 1) == Some(&'B') {
                    out.not_word_boundary = true;
                }
                i += 1;
            }
            '[' => class = true,
            ']' => class = false,
            '(' if !class => {
                if s.get(i + 1) == Some(&'?') && (matches!(s.get(i + 2), Some('=') | Some('!')) || (s.get(i + 2) == Some(&'<') && matches!(s.get(i + 3), Some('=') | Some('!')))) {
                    out.lookaround = true;
                }
                if s.get(i + 1) != Some(&'?') {
                    out.groups += 1;
                } else if s.get(i + 2) == Some(&'<') && !matches!(s.get(i + 3), Some('=') | Some('!')) {
                    out.groups += 1;
                    let name: String = s[i + 3..].iter().take_while(|&&c| c != '>').collect();
                    out.names.push((name, out.groups as u32));
                }
            }
            _ => {}
        }
        i += 1;
    }
    out
}

/// A pattern compiled once, at its first use, when the kernel may have no
/// exact tier for it (a `\\p{…}` whose Unicode version is not held, `i`
/// with `u`): None then, and the port defers that call to the reference.
/// `jsre_try!("^\\p{Lu}", "u")`. The Unicode version must be handed over
/// (`jsunicode::set_runtime`) before the first one is reached: the static
/// keeps what it was compiled with.
#[macro_export]
macro_rules! jsre_try {
    ($source:expr, $flags:expr) => {{
        static RE: ::std::sync::OnceLock<Option<$crate::jsre::JsRegex>> = ::std::sync::OnceLock::new();
        RE.get_or_init(|| $crate::jsre::JsRegex::new($source, $flags).ok()).as_ref()
    }};
}

/// A pattern compiled once, at its first use: `jsre!("\\bfoo", "g")`.
#[macro_export]
macro_rules! jsre {
    ($source:expr, $flags:expr) => {{
        static RE: ::std::sync::OnceLock<$crate::jsre::JsRegex> = ::std::sync::OnceLock::new();
        RE.get_or_init(|| $crate::jsre::JsRegex::new($source, $flags).expect("a JavaScript pattern the kernel reads"))
    }};
}

#[cfg(test)]
mod tests;
