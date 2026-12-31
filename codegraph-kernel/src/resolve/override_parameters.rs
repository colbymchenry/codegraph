//! `src/resolution/override-parameters.ts`, statement for statement: which of
//! a class's same-named methods can override an overload of a type it
//! implements or extends (`overrideFilter(context)` → `(base, methods) =>
//! Node[]`), from parameter lists read out of stored signatures (Java, Kotlin,
//! Scala) and, for C#, out of the declaration's text.
//!
//! Not routed: a leaf the override pass (callback-synthesizer.ts) will call
//! from Rust when it is ported. Routing it now would cross once per call with
//! the base and the methods encoded afresh (the pass's lists are made per
//! class), where the reference answers most calls from its two maps; the
//! debug entries (`debugResolveOverrideFilter*` in lib.rs) run it on the
//! override pass's own calls through the resolver's context.
//!
//! **Its two maps** (`types`, by method id: the parameter types or `null`;
//! `scopes`, by base id: the type parameters in scope) belong to one filter,
//! made by one `overrideFilter(context)` call for one run of the override
//! pass, and go with it: `OverrideFilter` holds them, and nothing outlives the
//! value (a file can change between runs). `typeParametersInScope` reads
//! through the context's type-parameter memo, as the reference's does.
//!
//! **Patterns**, each by hand beside its source; none goes through the regex
//! layer, none reads Unicode data (`\s` and `trim()` JavaScript's fixed set,
//! `\w` and `\b` ASCII, no flag but `g`):
//! - `escapeRegExp(name)` in C#'s `(?<![\w@])@?NAME\s*(?:<[^<>()]*>)?\s*\(` from
//!   `at` (`csharp_name_open`): each start in order, the `@` taken first, the
//!   blank runs whole (a blank given back is where `<` or `(` is wanted), the
//!   type arguments `<…>` only when the first of `<>()` after the `<` is a `>`;
//! - `/<[^<>]*>/g` (and Scala's `/\[[^[\]]*\]/g`) to a fixed point (`loose_type`):
//!   every pair a stack matches, innermost first, so each outermost matched
//!   span goes and an unmatched bracket stays;
//! - Java's `/^([\s\S]*?)([A-Za-z_$][\w$]*)((?:\s*\[\s*\])*)$/` (`java_parameter`):
//!   the leftmost start of a name whose `[\w$]` run is followed by nothing but
//!   `[ ]` pairs (each pair's blanks whole);
//! - C#'s `/^([\s\S]*?\S)\s+@?[A-Za-z_]\w*$/`: the type ends before the last
//!   blank run, after which an optional `@` and a word reach the end;
//! - `/^(this|params|scoped|ref|out|in|readonly)\s+/`, `/\bvararg\b/`,
//!   `/\bfinal\b/g`, `/\.\.\./g`, `/\s+/g`, `/\?/g`, `/[=!<>]/`, `/[=>]/`,
//!   `/[\w$?\]>]/`, `/\s/`, the annotation `/^@\s*[A-Za-z_$][\w$]*(?:\s*:\s*[A-Za-z_$][\w$]*)?(?:\s*\.\s*[A-Za-z_$][\w$]*)*/`
//!   (the first path: each optional part taken when it matches);
//! - `normalizeType`'s replaces (`normalize_type`): `\b[A-Za-z_]\w*\s*::\s*`,
//!   the qualifiers `\b(?:[A-Za-z_$][\w$]*\s*\.\s*)+(?=[A-Za-z_$])` (the
//!   iterations taken greedily, then given back one at a time until the
//!   lookahead holds; every start inside one `[\w$]` run reads the same
//!   iterations, so a run that fails is passed whole), C#'s
//!   `\b[A-Z][A-Za-z0-9]*\b` words through the keyword table, and
//!   `/ (?![\w$])|(?<![\w$]) /g` on the string as it stands.
//!
//! **Built from the project's data**: `fitsWithTypeParameters`' pattern (a
//! base's parameter type up to 200 units, each type parameter it names a
//! `.+`, the rest escaped) is matched by hand (`glob_match`: literal pieces and
//! runs of one or more units that are no line terminator, anchored, for any
//! text); past 200 units, `(?<![\w$])NAME(?![\w$])` for each type parameter,
//! a plain search. C#'s name pattern above is built from the method's name.
//!
//! **Where the reference reads more than the text**: `splitParameters` slices
//! the rest of the list after each parameter (a list of N parameters copies N²
//! units), `csharpParameterType` and `stripAnnotations` slice the rest after
//! each attribute or `@`, `looseType` passes over the type once per level of
//! nesting; the port reads spans and matches the brackets once.
//!
//! **Quirks kept**: a Java signature's list is its last top-level `( … )`
//! only when that ends the signature; a Scala signature starting with `:`
//! has no parameters; a method in another language than the base's is kept
//! with those that might match without its types compared; a method whose
//! own parameters cannot be read is kept with them too; a C# method is read
//! from its start column, at most 40 lines, past attribute sections, and its
//! name may be found inside an attribute's argument (strings blanked, not
//! skipped); `topLevelIndex`'s `<` opens type arguments only after a word, a
//! `$`, `?`, `]` or `>` and not before `<` or `=`, and a quote is skipped to
//! its close (a backslash escaping one unit, a quote of either kind); C#'s
//! `String` and `string` are one type, Java's `...` is `[]`, qualifiers and
//! `::` prefixes go, and a blank stays only between two `[\w$]` units.

use super::context::Context;
use super::js;
use super::node::Node;
use super::seam_gates::{collapse_space, is_ident_start, is_word_dollar, lines_of, memos_of, occurrences, without_space};
use super::type_parameters::type_parameters_in_scope_with;
use crate::jstext::{is_boundary, is_line_terminator, is_space, is_word, trim};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

/// The languages whose overrides repeat the parameter list of the method they override.
pub const PARAMETER_OVERRIDE_LANGUAGES: [&str; 4] = ["java", "kotlin", "csharp", "scala"];
/// How far a C# declaration is read for its parameter list.
const CSHARP_HEAD_LINES: f64 = 40.0;
/// C#'s keyword for each BCL type it aliases.
const CSHARP_KEYWORD_TYPES: [(&str, &str); 17] = [
    ("String", "string"), ("Object", "object"), ("Boolean", "bool"), ("Byte", "byte"), ("SByte", "sbyte"), ("Char", "char"),
    ("Decimal", "decimal"), ("Double", "double"), ("Single", "float"), ("Int16", "short"), ("UInt16", "ushort"), ("Int32", "int"),
    ("UInt32", "uint"), ("Int64", "long"), ("UInt64", "ulong"), ("IntPtr", "nint"), ("UIntPtr", "nuint"),
];
/// Past this length a type is not matched against a pattern.
const MAX_PATTERN_TYPE_LENGTH: usize = 200;

#[allow(non_snake_case)]
#[inline]
const fn U(b: u8) -> u16 {
    b as u16
}

fn units(s: &str) -> Vec<u16> {
    js::units(s)
}

/// `[A-Za-z_$]`.
fn is_ident_start_dollar(u: u16) -> bool {
    is_ident_start(u) || u == U(b'$')
}

/// How two parameter types compare.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fit {
    Same,
    Maybe,
    Differs,
}

/// A parameter type, as `parameterType` answers it.
#[derive(Clone, Debug, PartialEq)]
pub enum ParamType {
    Type(Vec<u16>),
    /// Java's receiver, `void m(Foo this, int x)`.
    Receiver,
    /// Cannot be read.
    Unread,
}

type Types = Option<Rc<Vec<Vec<u16>>>>;

/// One filter: `overrideFilter(context)`'s closure and its two maps.
#[derive(Default)]
pub struct OverrideFilter {
    types: HashMap<String, Types>,
    scopes: HashMap<String, Rc<(Vec<Vec<u16>>, HashSet<Vec<u16>>)>>,
}

impl OverrideFilter {
    pub fn new() -> OverrideFilter {
        OverrideFilter::default()
    }

    fn types_of(&mut self, m: &Node, ctx: &dyn Context) -> Types {
        if let Some(found) = self.types.get(&m.id) {
            return found.clone();
        }
        let found = parameter_types(m, ctx).map(Rc::new);
        self.types.insert(m.id.clone(), found.clone());
        found
    }

    fn scope_of(&mut self, m: &Node, ctx: &dyn Context) -> Rc<(Vec<Vec<u16>>, HashSet<Vec<u16>>)> {
        if let Some(found) = self.scopes.get(&m.id) {
            return found.clone();
        }
        let names = type_parameters_in_scope_with(m, ctx, &memos_of(ctx));
        let set = names.iter().cloned().collect();
        let found = Rc::new((names, set));
        self.scopes.insert(m.id.clone(), found.clone());
        found
    }

    /// `(base, methods) => Node[]`: the places in `methods` of the methods kept, in order.
    pub fn call(&mut self, ctx: &dyn Context, base: &Node, methods: &[Rc<Node>]) -> Vec<usize> {
        let want = if PARAMETER_OVERRIDE_LANGUAGES.contains(&base.language.as_str()) { self.types_of(base, ctx) } else { None };
        let Some(want) = want else { return (0..methods.len()).collect() };
        let mut same = Vec::new();
        let mut maybe = Vec::new();
        for (k, m) in methods.iter().enumerate() {
            let have = if PARAMETER_OVERRIDE_LANGUAGES.contains(&m.language.as_str()) { self.types_of(m, ctx) } else { None };
            let Some(have) = have else {
                maybe.push(k);
                continue;
            };
            if have.len() != want.len() {
                continue;
            }
            if m.language != base.language {
                maybe.push(k);
                continue;
            }
            let mut fit = Fit::Same;
            let mut i = 0;
            while i < want.len() && fit != Fit::Differs {
                let f = compare_types(&want[i], &mut || self.scope_of(base, ctx).1.clone(), &have[i], &base.language);
                if f != Fit::Same {
                    fit = f;
                }
                i += 1;
            }
            match fit {
                Fit::Same => same.push(k),
                Fit::Maybe => maybe.push(k),
                Fit::Differs => {}
            }
        }
        if !same.is_empty() { same } else { maybe }
    }
}

/// `compareTypes(a, aScope, b, language)`.
pub fn compare_types(a: &[u16], a_scope: &mut dyn FnMut() -> HashSet<Vec<u16>>, b: &[u16], language: &str) -> Fit {
    if a == b {
        return Fit::Same;
    }
    if loose_type(a, language) == loose_type(b, language) {
        return Fit::Maybe;
    }
    if fits_with_type_parameters(a, &a_scope(), b) { Fit::Maybe } else { Fit::Differs }
}

/// `fitsWithTypeParameters(pattern, typeParameters, type)`.
pub fn fits_with_type_parameters(pattern: &[u16], type_parameters: &HashSet<Vec<u16>>, ty: &[u16]) -> bool {
    if type_parameters.is_empty() {
        return false;
    }
    if pattern.len() > MAX_PATTERN_TYPE_LENGTH || ty.len() > MAX_PATTERN_TYPE_LENGTH {
        return type_parameters.iter().any(|name| {
            if name.is_empty() {
                // `(?<![\w$])(?![\w$])`: a place with no `[\w$]` unit on either side.
                return (0..=pattern.len()).any(|k| !(k > 0 && is_word_dollar(pattern[k - 1])) && !pattern.get(k).is_some_and(|&u| is_word_dollar(u)));
            }
            occurrences(pattern, name)
                .into_iter()
                .any(|k| !(k > 0 && is_word_dollar(pattern[k - 1])) && !pattern.get(k + name.len()).is_some_and(|&u| is_word_dollar(u)))
        });
    }
    // `pattern.split(/([A-Za-z_$][\w$]*)/)`: the names at odd places.
    let mut pieces: Vec<Option<&[u16]>> = Vec::new();
    let mut named = false;
    let mut lit_start = 0;
    let mut i = 0;
    while i < pattern.len() {
        if is_ident_start_dollar(pattern[i]) {
            let mut q = i + 1;
            while q < pattern.len() && is_word_dollar(pattern[q]) {
                q += 1;
            }
            pieces.push(Some(&pattern[lit_start..i]));
            let part = &pattern[i..q];
            if type_parameters.contains(part) {
                named = true;
                pieces.push(None);
            } else {
                pieces.push(Some(part));
            }
            lit_start = q;
            i = q;
        } else {
            i += 1;
        }
    }
    pieces.push(Some(&pattern[lit_start..]));
    named && glob_match(&pieces, ty)
}

/// `new RegExp(`^${source}$`).test(text)` for a source of literal pieces
/// (`Some`) and `.+` (`None`): `.` is any unit but a line terminator.
pub fn glob_match(pieces: &[Option<&[u16]>], text: &[u16]) -> bool {
    let n = text.len();
    // ok[j]: pieces[i..] match text[j..], for the current i (from the last piece back).
    let mut ok = vec![false; n + 1];
    ok[n] = true;
    for piece in pieces.iter().rev() {
        let mut next = vec![false; n + 1];
        match piece {
            Some(lit) => {
                for j in 0..=n {
                    next[j] = text[j..].starts_with(lit) && ok[j + lit.len()];
                }
            }
            None => {
                for j in (0..n).rev() {
                    next[j] = !is_line_terminator(text[j]) && (ok[j + 1] || next[j + 1]);
                }
            }
        }
        ok = next;
    }
    ok[0]
}

/// `looseType(type, language)`: every matched `<…>` (Scala: `[…]`) gone, then every `?`.
pub fn loose_type(t: &[u16], language: &str) -> Vec<u16> {
    let (open, close) = if language == "scala" { (U(b'['), U(b']')) } else { (U(b'<'), U(b'>')) };
    let n = t.len();
    let mut diff = vec![0i32; n + 1];
    let mut stack = Vec::new();
    for (i, &u) in t.iter().enumerate() {
        if u == open {
            stack.push(i);
        } else if u == close {
            if let Some(o) = stack.pop() {
                diff[o] += 1;
                diff[i + 1] -= 1;
            }
        }
    }
    let mut out = Vec::with_capacity(n);
    let mut cover = 0;
    for (i, &u) in t.iter().enumerate() {
        cover += diff[i];
        if cover == 0 && u != U(b'?') {
            out.push(u);
        }
    }
    out
}

/// `parameterTypes(method, context)`, each normalized; `None` when they can't be read.
pub fn parameter_types(method: &Node, ctx: &dyn Context) -> Option<Vec<Vec<u16>>> {
    let list = parameter_list(method, ctx)?;
    parameter_types_of_list(&list, &method.language)
}

/// The rest of `parameterTypes` once the list is read.
pub fn parameter_types_of_list(list: &[u16], language: &str) -> Option<Vec<Vec<u16>>> {
    let mut types = Vec::new();
    for (s, e) in split_parameters(list) {
        match parameter_type(&list[s..e], language) {
            ParamType::Receiver => continue,
            ParamType::Unread => return None,
            ParamType::Type(t) => types.push(normalize_type(&t, language)),
        }
    }
    Some(types)
}

/// `parameterList(method, context)`.
pub fn parameter_list(method: &Node, ctx: &dyn Context) -> Option<Vec<u16>> {
    if method.language == "csharp" {
        let lines = lines_of(ctx, &method.file_path)?;
        return csharp_parameter_list(&lines, method.start_line as f64, method.end_line as f64, method.start_column as f64, &units(&method.name));
    }
    signature_parameter_list(method.signature.as_deref()?, &method.language)
}

/// `parameterList` from a signature (Java, Kotlin, Scala).
pub fn signature_parameter_list(signature: &str, language: &str) -> Option<Vec<u16>> {
    let whole = units(signature);
    let sig = trim(&whole);
    if sig.is_empty() {
        return None;
    }
    if language == "java" {
        let groups = paren_groups(sig);
        let last = groups.last()?;
        return (last.1 == sig.len() - 1).then(|| sig[last.0 + 1..last.1].to_vec());
    }
    if language == "scala" && sig[0] == U(b':') {
        return Some(Vec::new());
    }
    let groups = paren_groups(sig);
    let first = groups.first()?;
    (first.0 == 0).then(|| sig[1..first.1].to_vec())
}

/// `csharpParameterList`, once the lines are read.
pub fn csharp_parameter_list(lines: &[Vec<u16>], start_line: f64, end_line: f64, start_column: f64, name: &[u16]) -> Option<Vec<u16>> {
    let len = lines.len() as f64;
    if start_line < 1.0 || start_line > len {
        return None;
    }
    let end = js::min(js::min(len, js::max(end_line, start_line)), start_line - 1.0 + CSHARP_HEAD_LINES);
    let first = &lines[(start_line - 1.0) as usize];
    let mut raw: Vec<u16> = js::slice(first, js::min(start_column, first.len() as f64), None).to_vec();
    let (a, b) = js::slice_range(lines.len(), start_line, Some(end));
    for line in &lines[a..b] {
        raw.push(U(b'\n'));
        raw.extend_from_slice(line);
    }
    let head = blank_csharp_trivia(&raw);
    let n = head.len();
    let mut at = 0;
    loop {
        while at < n && is_space(head[at]) {
            at += 1;
        }
        if !(at < n && head[at] == U(b'[')) {
            break;
        }
        at = closing_bracket(&head, at)? + 1;
    }
    let open = csharp_name_open(&head, at, name)?;
    let close = closing_bracket(&head, open)?;
    Some(head[open + 1..close].to_vec())
}

/// `new RegExp(`(?<![\\w@])@?${escapeRegExp(name)}\\s*(?:<[^<>()]*>)?\\s*\\(`, 'g')`
/// executed from `lastIndex = at`: the `(`'s place.
pub fn csharp_name_open(head: &[u16], at: usize, name: &[u16]) -> Option<usize> {
    let n = head.len();
    let mut next_ns = vec![n; n + 1];
    let mut next_special = vec![n; n + 1];
    for k in (0..n).rev() {
        next_ns[k] = if is_space(head[k]) { next_ns[k + 1] } else { k };
        let c = head[k];
        next_special[k] = if c == U(b'<') || c == U(b'>') || c == U(b'(') || c == U(b')') { k } else { next_special[k + 1] };
    }
    let ws = |p: usize| if p >= n { n } else { next_ns[p] };
    let tail = |q: usize| -> Option<usize> {
        let p = ws(q);
        if p < n && head[p] == U(b'<') {
            let r = next_special[p + 1];
            if r < n && head[r] == U(b'>') {
                let p2 = ws(r + 1);
                if p2 < n && head[p2] == U(b'(') {
                    return Some(p2);
                }
            }
            return None;
        }
        (p < n && head[p] == U(b'(')).then_some(p)
    };
    let behind_ok = |p: usize| !(p > 0 && (is_word(head[p - 1]) || head[p - 1] == U(b'@')));
    let name_at: HashSet<usize> = if name.is_empty() { HashSet::new() } else { occurrences(head, name).into_iter().collect() };
    let has_name = |x: usize| if name.is_empty() { x <= n } else { name_at.contains(&x) };
    let try_start = |p: usize| -> Option<usize> {
        if !behind_ok(p) {
            return None;
        }
        if p < n && head[p] == U(b'@') && has_name(p + 1) {
            if let Some(found) = tail(p + 1 + name.len()) {
                return Some(found);
            }
        }
        if has_name(p) {
            return tail(p + name.len());
        }
        None
    };
    if name.is_empty() {
        return (at..=n).find_map(try_start);
    }
    let mut starts: Vec<usize> = Vec::new();
    for o in occurrences(head, name) {
        if o >= 1 && head[o - 1] == U(b'@') {
            starts.push(o - 1);
        }
        starts.push(o);
    }
    starts.sort_unstable();
    starts.dedup();
    starts.into_iter().filter(|&p| p >= at).find_map(try_start)
}

/// `blankCsharpTrivia(text)`.
pub fn blank_csharp_trivia(text: &[u16]) -> Vec<u16> {
    let n = text.len();
    let blank = |out: &mut Vec<u16>, s: &[u16]| out.extend(s.iter().map(|&u| if u == U(b'\n') { u } else { U(b' ') }));
    let index_of = |needle: &[u16], from: usize| -> Option<usize> { (from..n).find(|&k| text[k..].starts_with(needle)) };
    let mut out = Vec::with_capacity(n);
    let mut i = 0;
    while i < n {
        let c = text[i];
        if c == U(b'/') && i + 1 < n && (text[i + 1] == U(b'/') || text[i + 1] == U(b'*')) {
            let line = text[i + 1] == U(b'/');
            let close = if line { index_of(&[U(b'\n')], i) } else { index_of(&[U(b'*'), U(b'/')], i + 2) };
            let stop = match close {
                None => n,
                Some(c) if line => c,
                Some(c) => c + 2,
            };
            blank(&mut out, &text[i..stop]);
            i = stop;
            continue;
        }
        if c == U(b'"') || c == U(b'\'') {
            let verbatim = c == U(b'"') && ((i >= 1 && text[i - 1] == U(b'@')) || (i >= 2 && text[i - 2] == U(b'@') && text[i - 1] == U(b'$')));
            let mut j = i + 1;
            while j < n {
                if verbatim {
                    if text[j] == U(b'"') && j + 1 < n && text[j + 1] == U(b'"') {
                        j += 2;
                        continue;
                    }
                } else if text[j] == U(b'\\') {
                    j += 2;
                    continue;
                }
                if text[j] == c || (!verbatim && text[j] == U(b'\n')) {
                    break;
                }
                j += 1;
            }
            out.push(c);
            blank(&mut out, &text[(i + 1).min(n)..j.min(n)]);
            if j < n {
                out.push(text[j]);
            }
            i = j + 1;
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

/// `parameterType(param, language)`.
pub fn parameter_type(param: &[u16], language: &str) -> ParamType {
    if language == "csharp" {
        return csharp_parameter_type(param).map_or(ParamType::Unread, ParamType::Type);
    }
    let stripped = strip_annotations(param);
    let bare = trim(&stripped);
    if language == "java" {
        let without_final = replace_final(bare);
        let x = trim(&without_final);
        let Some((k, e)) = java_parameter(x) else { return ParamType::Unread };
        if trim(&x[..k]).is_empty() {
            return ParamType::Unread;
        }
        if x[k..e] == units("this")[..] {
            return ParamType::Receiver;
        }
        let mut t = x[..k].to_vec();
        t.extend(without_space(&x[e..]));
        return ParamType::Type(t);
    }
    let Some(colon) = top_level_index(bare, |i| bare[i] == U(b':')) else { return ParamType::Unread };
    let mut ty: &[u16] = &bare[colon + 1..];
    let tt = ty;
    if let Some(assign) = top_level_index(tt, |i| tt[i] == U(b'=') && tt.get(i + 1) != Some(&U(b'>'))) {
        ty = &tt[..assign];
    }
    if trim(ty).is_empty() {
        return ParamType::Unread;
    }
    let before = &bare[..colon];
    let vararg = units("vararg");
    let is_vararg = occurrences(before, &vararg).into_iter().any(|k| is_boundary(before, k) && is_boundary(before, k + vararg.len()));
    if is_vararg {
        let mut t = units("vararg ");
        t.extend_from_slice(ty);
        ParamType::Type(t)
    } else {
        ParamType::Type(ty.to_vec())
    }
}

/// `text.replace(/\bfinal\b/g, ' ')`.
fn replace_final(text: &[u16]) -> Vec<u16> {
    let fin = units("final");
    let mut out = Vec::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        if text[i..].starts_with(&fin) && is_boundary(text, i) && is_boundary(text, i + fin.len()) {
            out.push(U(b' '));
            i += fin.len();
        } else {
            out.push(text[i]);
            i += 1;
        }
    }
    out
}

/// Java's `/^([\s\S]*?)([A-Za-z_$][\w$]*)((?:\s*\[\s*\])*)$/`: `(k, e)`, the name's span.
pub fn java_parameter(x: &[u16]) -> Option<(usize, usize)> {
    let n = x.len();
    let mut next_ns = vec![n; n + 1];
    for k in (0..n).rev() {
        next_ns[k] = if is_space(x[k]) { next_ns[k + 1] } else { k };
    }
    let mut valid = vec![false; n + 1];
    valid[n] = true;
    for p in (0..n).rev() {
        let s = next_ns[p];
        if s < n && x[s] == U(b'[') {
            let t = next_ns[s + 1];
            valid[p] = t < n && x[t] == U(b']') && valid[t + 1];
        }
    }
    let mut run_end = vec![0usize; n + 1];
    run_end[n] = n;
    for k in (0..n).rev() {
        run_end[k] = if is_word_dollar(x[k]) { run_end[k + 1] } else { k };
    }
    (0..n).find(|&k| is_ident_start_dollar(x[k]) && valid[run_end[k]]).map(|k| (k, run_end[k]))
}

/// `csharpParameterType(param)`.
pub fn csharp_parameter_type(param: &[u16]) -> Option<Vec<u16>> {
    let mut p: &[u16] = trim(param);
    while p.first() == Some(&U(b'[')) {
        let close = closing_bracket(p, 0)?;
        p = trim(&p[close + 1..]);
    }
    let q = p;
    if let Some(assign) = top_level_index(q, |i| {
        q[i] == U(b'=') && !(i > 0 && matches!(q[i - 1], 0x3D | 0x21 | 0x3C | 0x3E)) && !q.get(i + 1).is_some_and(|&u| u == U(b'=') || u == U(b'>'))
    }) {
        p = trim(&q[..assign]);
    }
    // `/^([\s\S]*?\S)\s+@?[A-Za-z_]\w*$/`: the type ends where the last blank run starts.
    let n = p.len();
    let mut r = n;
    while r > 0 && !is_space(p[r - 1]) {
        r -= 1;
    }
    if r == 0 {
        return None;
    }
    let mut k = r;
    while k > 0 && is_space(p[k - 1]) {
        k -= 1;
    }
    if k == 0 {
        return None;
    }
    let mut w = r;
    if w < n && p[w] == U(b'@') {
        w += 1;
    }
    if !(w < n && is_ident_start(p[w]) && p[w + 1..].iter().all(|&u| is_word(u))) {
        return None;
    }
    let mut ty: &[u16] = trim(&p[..k]);
    let mut kept: Vec<&str> = Vec::new();
    'mods: loop {
        for m in ["this", "params", "scoped", "ref", "out", "in", "readonly"] {
            let mu = units(m);
            if ty.starts_with(&mu) && ty.get(mu.len()).is_some_and(|&u| is_space(u)) {
                if m != "this" && m != "params" && m != "scoped" {
                    kept.push(m);
                }
                let mut j = mu.len();
                while j < ty.len() && is_space(ty[j]) {
                    j += 1;
                }
                ty = &ty[j..];
                continue 'mods;
            }
        }
        break;
    }
    if ty.is_empty() {
        return None;
    }
    let mut out = Vec::new();
    for m in kept {
        out.extend(units(m));
        out.push(U(b' '));
    }
    out.extend_from_slice(ty);
    Some(out)
}

/// `normalizeType(type, language)`.
pub fn normalize_type(ty: &[u16], language: &str) -> Vec<u16> {
    let collapsed = collapse_space(ty);
    let mut t: Vec<u16> = trim(&collapsed).to_vec();
    if language == "java" {
        let dots = units("...");
        let mut out = Vec::with_capacity(t.len());
        let mut i = 0;
        while i < t.len() {
            if t[i..].starts_with(&dots) {
                out.push(U(b'['));
                out.push(U(b']'));
                i += 3;
            } else {
                out.push(t[i]);
                i += 1;
            }
        }
        t = out;
    }
    t = drop_colon_prefixes(&t);
    t = drop_qualifiers(&t);
    if language == "csharp" {
        t = csharp_keyword_words(&t);
    }
    // `/ (?![\w$])|(?<![\w$]) /g`
    let mut out = Vec::with_capacity(t.len());
    for (i, &u) in t.iter().enumerate() {
        if u == U(b' ') {
            let after = t.get(i + 1).is_some_and(|&x| is_word_dollar(x));
            let before = i > 0 && is_word_dollar(t[i - 1]);
            if !after || !before {
                continue;
            }
        }
        out.push(u);
    }
    out
}

fn ws_end(t: &[u16], mut p: usize) -> usize {
    while p < t.len() && is_space(t[p]) {
        p += 1;
    }
    p
}

/// `t.replace(/\b[A-Za-z_]\w*\s*::\s*/g, '')`.
fn drop_colon_prefixes(t: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(t.len());
    let mut i = 0;
    while i < t.len() {
        if is_ident_start(t[i]) && is_boundary(t, i) {
            let mut q = i + 1;
            while q < t.len() && is_word(t[q]) {
                q += 1;
            }
            let r = ws_end(t, q);
            if r + 1 < t.len() && t[r] == U(b':') && t[r + 1] == U(b':') {
                i = ws_end(t, r + 2);
                continue;
            }
        }
        out.push(t[i]);
        i += 1;
    }
    out
}

/// `t.replace(/\b(?:[A-Za-z_$][\w$]*\s*\.\s*)+(?=[A-Za-z_$])/g, '')`.
fn drop_qualifiers(t: &[u16]) -> Vec<u16> {
    let n = t.len();
    let run_end = |mut p: usize| {
        while p < n && is_word_dollar(t[p]) {
            p += 1;
        }
        p
    };
    let mut out = Vec::with_capacity(n);
    let mut i = 0;
    while i < n {
        if is_ident_start_dollar(t[i]) && is_boundary(t, i) {
            let mut ends: Vec<usize> = Vec::new();
            let mut q = i;
            while q < n && is_ident_start_dollar(t[q]) {
                let r = ws_end(t, run_end(q));
                if r < n && t[r] == U(b'.') {
                    q = ws_end(t, r + 1);
                    ends.push(q);
                } else {
                    break;
                }
            }
            let end = match ends.len() {
                0 => None,
                k if q < n && is_ident_start_dollar(t[q]) => Some(ends[k - 1]),
                k if k >= 2 => Some(ends[k - 2]),
                _ => None,
            };
            if let Some(end) = end {
                i = end;
                continue;
            }
            // Every start inside this run reads the same iterations: none matches.
            let e = run_end(i);
            out.extend_from_slice(&t[i..e]);
            i = e;
            continue;
        }
        out.push(t[i]);
        i += 1;
    }
    out
}

/// `t.replace(/\b[A-Z][A-Za-z0-9]*\b/g, (w) => CSHARP_KEYWORD_TYPES[w] ?? w)`.
fn csharp_keyword_words(t: &[u16]) -> Vec<u16> {
    let n = t.len();
    let mut out = Vec::with_capacity(n);
    let mut i = 0;
    while i < n {
        if (U(b'A')..=U(b'Z')).contains(&t[i]) && is_boundary(t, i) {
            let mut q = i + 1;
            while q < n && (crate::jstext::is_ascii_letter(t[q]) || (U(b'0')..=U(b'9')).contains(&t[q])) {
                q += 1;
            }
            if is_boundary(t, q) {
                let w = String::from_utf16_lossy(&t[i..q]);
                match CSHARP_KEYWORD_TYPES.iter().find(|(k, _)| *k == w) {
                    Some((_, kw)) => out.extend(units(kw)),
                    None => out.extend_from_slice(&t[i..q]),
                }
                i = q;
                continue;
            }
        }
        out.push(t[i]);
        i += 1;
    }
    out
}

/// `stripAnnotations(text)`.
pub fn strip_annotations(text: &[u16]) -> Vec<u16> {
    let n = text.len();
    let run_end = |mut p: usize| {
        while p < n && is_word_dollar(text[p]) {
            p += 1;
        }
        p
    };
    let name_end = |i: usize| -> Option<usize> {
        let p = ws_end(text, i + 1);
        if !(p < n && is_ident_start_dollar(text[p])) {
            return None;
        }
        let mut p = run_end(p);
        let q = ws_end(text, p);
        if q < n && text[q] == U(b':') {
            let r = ws_end(text, q + 1);
            if r < n && is_ident_start_dollar(text[r]) {
                p = run_end(r);
            }
        }
        loop {
            let q = ws_end(text, p);
            if q < n && text[q] == U(b'.') {
                let r = ws_end(text, q + 1);
                if r < n && is_ident_start_dollar(text[r]) {
                    p = run_end(r);
                    continue;
                }
            }
            break;
        }
        Some(p)
    };
    let mut out = Vec::with_capacity(n);
    let mut i = 0;
    while i < n {
        if text[i] == U(b'@') {
            if let Some(mut next) = name_end(i) {
                let open = ws_end(text, next);
                if open < n && text[open] == U(b'(') {
                    next = match closing_bracket(text, open) {
                        Some(c) => c + 1,
                        None => n,
                    };
                }
                out.push(U(b' '));
                i = next;
                continue;
            }
        }
        out.push(text[i]);
        i += 1;
    }
    out
}

/// `splitParameters(list)`: the parameters, trimmed and not empty, as spans of `list`.
pub fn split_parameters(list: &[u16]) -> Vec<(usize, usize)> {
    let mut params = Vec::new();
    let mut start = 0;
    loop {
        let rest = &list[start..];
        let comma = top_level_index(rest, |i| rest[i] == U(b','));
        let end = comma.map_or(list.len(), |c| start + c);
        let (mut a, mut b) = (start, end);
        while a < b && is_space(list[a]) {
            a += 1;
        }
        while b > a && is_space(list[b - 1]) {
            b -= 1;
        }
        if b > a {
            params.push((a, b));
        }
        match comma {
            None => return params,
            Some(c) => start += c + 1,
        }
    }
}

/// `topLevelIndex(text, at)`.
pub fn top_level_index(text: &[u16], at: impl Fn(usize) -> bool) -> Option<usize> {
    let n = text.len();
    let mut depth: i64 = 0;
    let mut angles: i64 = 0;
    let mut i = 0;
    while i < n {
        let c = text[i];
        if c == U(b'"') || c == U(b'\'') {
            i = closing_quote(text, i) + 1;
            continue;
        }
        if depth == 0 && angles == 0 && at(i) {
            return Some(i);
        }
        let prev = if i > 0 { Some(text[i - 1]) } else { None };
        if c == U(b'(') || c == U(b'[') || c == U(b'{') {
            depth += 1;
        } else if c == U(b')') || c == U(b']') || c == U(b'}') {
            depth = (depth - 1).max(0);
        } else if c == U(b'<')
            && prev.is_some_and(|p| is_word_dollar(p) || p == U(b'?') || p == U(b']') || p == U(b'>'))
            && text.get(i + 1) != Some(&U(b'<'))
            && text.get(i + 1) != Some(&U(b'='))
        {
            angles += 1;
        } else if c == U(b'>') && angles > 0 && prev != Some(U(b'-')) && prev != Some(U(b'=')) {
            angles -= 1;
        }
        i += 1;
    }
    None
}

/// `parenGroups(text)`.
pub fn paren_groups(text: &[u16]) -> Vec<(usize, usize)> {
    let mut groups = Vec::new();
    let mut i = 0;
    while i < text.len() {
        let c = text[i];
        if c == U(b'"') || c == U(b'\'') {
            i = closing_quote(text, i);
        } else if c == U(b'(') {
            let Some(close) = closing_bracket(text, i) else { return groups };
            groups.push((i, close));
            i = close;
        }
        i += 1;
    }
    groups
}

/// `closingBracket(text, open)`.
pub fn closing_bracket(text: &[u16], open: usize) -> Option<usize> {
    let mut depth: i64 = 0;
    let mut i = open;
    while i < text.len() {
        let c = text[i];
        if c == U(b'"') || c == U(b'\'') {
            i = closing_quote(text, i);
        } else if c == U(b'(') || c == U(b'[') || c == U(b'{') {
            depth += 1;
        } else if c == U(b')') || c == U(b']') || c == U(b'}') {
            depth -= 1;
            if depth == 0 {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

/// `closingQuote(text, open)`.
pub fn closing_quote(text: &[u16], open: usize) -> usize {
    let quote = text[open];
    let mut j = open + 1;
    while j < text.len() && text[j] != quote {
        j += if text[j] == U(b'\\') { 2 } else { 1 };
    }
    j.min(text.len() - 1)
}

// ---------------------------------------------------------------------------
// Test support
// ---------------------------------------------------------------------------

thread_local! {
    /// Filters the debug entries hold, by the id they were given (`debugResolveOverrideFilterNew`).
    static FILTERS: std::cell::RefCell<HashMap<u32, OverrideFilter>> = std::cell::RefCell::new(HashMap::new());
}

/// A new filter for the debug entries; its id.
pub fn debug_filter_new() -> u32 {
    let id = super::js_context::new_id();
    FILTERS.with(|f| f.borrow_mut().insert(id, OverrideFilter::new()));
    id
}

/// One call of a debug filter: `nodes[0]` the base, the rest the methods.
pub fn debug_filter_call(id: u32, ctx: &dyn Context, nodes: &[Rc<Node>]) -> Result<Vec<usize>, String> {
    let mut filter = FILTERS.with(|f| f.borrow_mut().remove(&id)).ok_or("no such filter")?;
    let out = nodes.first().map(|base| filter.call(ctx, base, &nodes[1..])).ok_or_else(|| "no base".to_string());
    FILTERS.with(|f| f.borrow_mut().insert(id, filter));
    out
}

/// Drop a debug filter, and how many entries its maps held (`[types, scopes]`).
pub fn debug_filter_drop(id: u32) -> [usize; 2] {
    FILTERS.with(|f| f.borrow_mut().remove(&id)).map_or([0, 0], |f| [f.types.len(), f.scopes.len()])
}

fn json_list(items: &[Vec<u16>]) -> String {
    format!("[{}]", items.iter().map(|u| super::strip::json_units(u)).collect::<Vec<_>>().join(","))
}

/// The readers alone (`debugResolveStep`, the forms of `strip::steps`):
/// - `ovSignatureTypes`: `[signature, language]` → the types or null (`parameterTypes` of a stored signature);
/// - `ovCsharpTypes`: `[lines, startLine, endLine, startColumn, name]` → the types or null;
/// - `ovNormalize`, `ovLoose`: `[type, language]` → the type;
/// - `ovFits`: `[pattern, [names], type]` → `fitsWithTypeParameters`;
/// - `ovCompare`: `[a, [names], b, language]` → `"same"`, `"maybe"` or `"differs"`;
/// - `ovBlankCsharp`, `ovStripAnnotations`: a text → the text;
/// - `ovSplit`: a list → the parameters;
/// - `ovParamType`: `[param, language]` → the type, `{"receiver":true}` or null;
/// - `ovParenGroups`: a text → `[[open, close], …]`;
/// - `ovTopLevel`: `[text, unit]` → the place or -1.
pub fn debug_step(name: &str, text: &str, arg: &str) -> Option<Result<String, String>> {
    use super::strip::{json_units, steps, In};
    const NAMES: [&str; 12] = ["ovSignatureTypes", "ovCsharpTypes", "ovNormalize", "ovLoose", "ovFits", "ovCompare", "ovBlankCsharp", "ovStripAnnotations", "ovSplit", "ovParamType", "ovParenGroups", "ovTopLevel"];
    if !NAMES.contains(&name.trim_start_matches("json:").trim_start_matches("time:")) {
        return None;
    }
    let lang = |x: &In| -> Result<String, String> { String::from_utf16(x.units()?).map_err(|_| "a lone surrogate".to_string()) };
    let set = |x: &In| -> Result<HashSet<Vec<u16>>, String> { x.arr()?.iter().map(|s| s.units().map(<[u16]>::to_vec)).collect() };
    steps(name, text, arg, |name, input, _arg| {
        let run = || -> Result<String, String> {
            Ok(match name {
                "ovSignatureTypes" => {
                    let a = input.arr()?;
                    let sig = String::from_utf16(a[0].units()?).map_err(|_| "a lone surrogate".to_string())?;
                    let l = lang(&a[1])?;
                    match signature_parameter_list(&sig, &l).and_then(|list| parameter_types_of_list(&list, &l)) {
                        None => "null".into(),
                        Some(t) => json_list(&t),
                    }
                }
                "ovCsharpTypes" => {
                    let a = input.arr()?;
                    let lines: Vec<Vec<u16>> = a[0].arr()?.iter().map(|l| l.units().map(<[u16]>::to_vec)).collect::<Result<_, _>>()?;
                    match csharp_parameter_list(&lines, a[1].num()?, a[2].num()?, a[3].num()?, a[4].units()?).and_then(|list| parameter_types_of_list(&list, "csharp")) {
                        None => "null".into(),
                        Some(t) => json_list(&t),
                    }
                }
                "ovNormalize" | "ovLoose" => {
                    let a = input.arr()?;
                    let l = lang(&a[1])?;
                    json_units(&if name == "ovNormalize" { normalize_type(a[0].units()?, &l) } else { loose_type(a[0].units()?, &l) })
                }
                "ovFits" => {
                    let a = input.arr()?;
                    fits_with_type_parameters(a[0].units()?, &set(&a[1])?, a[2].units()?).to_string()
                }
                "ovCompare" => {
                    let a = input.arr()?;
                    let s = set(&a[1])?;
                    let f = compare_types(a[0].units()?, &mut || s.clone(), a[2].units()?, &lang(&a[3])?);
                    format!("\"{}\"", match f { Fit::Same => "same", Fit::Maybe => "maybe", Fit::Differs => "differs" })
                }
                "ovBlankCsharp" => json_units(&blank_csharp_trivia(input.units()?)),
                "ovStripAnnotations" => json_units(&strip_annotations(input.units()?)),
                "ovSplit" => {
                    let l = input.units()?;
                    json_list(&split_parameters(l).into_iter().map(|(s, e)| l[s..e].to_vec()).collect::<Vec<_>>())
                }
                "ovParamType" => {
                    let a = input.arr()?;
                    match parameter_type(a[0].units()?, &lang(&a[1])?) {
                        ParamType::Type(t) => json_units(&t),
                        ParamType::Receiver => "{\"receiver\":true}".into(),
                        ParamType::Unread => "null".into(),
                    }
                }
                "ovParenGroups" => {
                    let g = paren_groups(input.units()?);
                    format!("[{}]", g.iter().map(|(a, b)| format!("[{a},{b}]")).collect::<Vec<_>>().join(","))
                }
                "ovTopLevel" => {
                    let a = input.arr()?;
                    let t = a[0].units()?;
                    let u = a[1].units()?.first().copied().ok_or("no unit")?;
                    top_level_index(t, |i| t[i] == u).map_or("-1".to_string(), |k| k.to_string())
                }
                _ => return Err(format!("no step {name}")),
            })
        };
        Some(run())
    })
}
