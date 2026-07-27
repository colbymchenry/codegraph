//! The name matcher's shared predicates, second half (name-matcher.ts): the predicates and small matchers
//! of its second half, each a function of the reference and a `Context`, answered as its TypeScript
//! reference answers (docs/design/kernel-resolution.md, "The name matcher's shared predicates, second half").
//!
//! Nothing is routed: no TypeScript function calls these yet. Later Rust code (the language-complete
//! pipeline) calls them. Each is proven against the reference through the debug step `nmCoreB`
//! (`json:nmCoreB`, `arg` = the function's name, the input a JSON case, see `run_function`).
//!
//! What is ported, and what is not:
//! - the units of the second half, except those whose helpers are larger than 40 lines and not ported
//!   (`matchGoIndexedCall`, `matchGoChainedCall`, `matchGoBuiltinReceiverCall`,
//!   `matchJsStoreBindingCall`, `retargetSelfOverload`, `isOutsideJsLocal`, `isKotlinSupertypeVisible`:
//!   the design doc's section lists each with the helpers it needs);
//! - the helpers they call, each under 40 lines, ported here with the same names in snake case;
//! - the reference's memos (WeakMap or Map caches keyed by a node, a ref or a file) are not kept:
//!   each answer is a function of its inputs, so a fresh computation gives the same answer. The two
//!   that are state rather than cache (`getInferScanStates`, `memoPatterns`) keep their state in
//!   the context's file memos (`getInferScanStates`) and a thread-local cache with the reference's
//!   FIFO cap (`memoPatterns`).
//!
//! Strings are UTF-16 code units (`U`), as JavaScript holds them; the regular expressions are the
//! reference's own patterns, run by the kernel's JavaScript regex engine (`jsre`), so their
//! semantics are the reference's on every text.

use super::context::{Context, Lines, Member};
use super::data_context::DataContext;
use super::json::{self, Json};
use super::node::{Node, Nodes};
use super::nodes_around::nodes_around_line;
use super::outcome::Ref;
use super::strip::{blank_string_contents, json_units, steps, strip_comments_for_regex, In};
use crate::jsre::{JsRegex, JsText, Match};
use crate::jspath::posix;
use crate::jstext;
use crate::jsstring;
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

/// A JavaScript string as its UTF-16 code units.
pub type U = Vec<u16>;

pub fn w(s: &str) -> U {
    s.encode_utf16().collect()
}

fn js(u: &[u16]) -> String {
    json_units(u)
}

// ---------------------------------------------------------------------------
// Text and regular expressions.

thread_local! {
    static PATTERNS: RefCell<HashMap<(String, String), Rc<JsRegex>>> = RefCell::new(HashMap::new());
}

/// The compiled pattern `source` with `flags`, kept for the thread (a pattern that depends on a name is
/// compiled once per distinct name; the cache is dropped past 4096 of them).
fn rx(source: &str, flags: &str) -> Rc<JsRegex> {
    PATTERNS.with(|p| {
        let key = (source.to_string(), flags.to_string());
        if let Some(hit) = p.borrow().get(&key) {
            return hit.clone();
        }
        let re = Rc::new(JsRegex::new(source, flags).expect("a pattern the port writes compiles"));
        let mut map = p.borrow_mut();
        if map.len() >= 4096 {
            map.clear();
        }
        map.insert(key, re.clone());
        re
    })
}

/// `re.test(t)` for a pattern that is not global (a sticky one tests at 0 only).
fn test(re: &JsRegex, t: &[u16]) -> bool {
    re.find_at(&JsText::from_units(t), 0, re.flags().sticky).is_some()
}

/// `re.exec(t)` for a pattern that is not global or sticky: the leftmost match.
fn exec(re: &JsRegex, t: &[u16]) -> Option<Match> {
    re.find_at(&JsText::from_units(t), 0, false)
}

/// Group `i` of `m` in `t`, as units (None: the group took no part).
fn group(t: &[u16], m: &Match, i: usize) -> Option<U> {
    m.get(i).map(|(a, b)| t[a..b].to_vec())
}

/// `t.slice(a, b)` of JavaScript for integer bounds (negative counts from the end).
fn slice(t: &[u16], a: i64, b: Option<i64>) -> &[u16] {
    let n = t.len() as i64;
    let norm = |x: i64| if x < 0 { (n + x).max(0) } else { x.min(n) };
    let s = norm(a);
    let e = match b {
        None => n,
        Some(b) => norm(b),
    };
    if s >= e {
        &t[0..0]
    } else {
        &t[s as usize..e as usize]
    }
}

/// `list.slice(a, b)` of JavaScript for integer bounds.
fn slice_vec<T>(v: &[T], a: i64, b: Option<i64>) -> &[T] {
    let n = v.len() as i64;
    let norm = |x: i64| if x < 0 { (n + x).max(0) } else { x.min(n) };
    let s = norm(a);
    let e = match b {
        None => n,
        Some(b) => norm(b),
    };
    if s >= e {
        &v[0..0]
    } else {
        &v[s as usize..e as usize]
    }
}

/// `arr[index]` for a JavaScript number index: an integer in range, else undefined.
fn at_index(len: usize, index: f64) -> Option<usize> {
    if index.fract() == 0.0 && index >= 0.0 && (index as usize) < len {
        Some(index as usize)
    } else {
        None
    }
}

/// `text.split(/\r?\n/)`.
fn split_crlf(t: &[u16]) -> Vec<U> {
    let mut out = Vec::new();
    let mut cur: U = Vec::new();
    let mut i = 0;
    while i < t.len() {
        if t[i] == 10 {
            if cur.last() == Some(&13) {
                cur.pop();
            }
            out.push(std::mem::take(&mut cur));
        } else {
            cur.push(t[i]);
        }
        i += 1;
    }
    out.push(cur);
    out
}

/// `text.split('\n')`.
fn split_lf(t: &[u16]) -> Vec<U> {
    t.split(|&c| c == 10).map(|s| s.to_vec()).collect()
}

/// `text.split(re)` for a pattern that does not match the empty string (the pieces between matches).
fn split_re(t: &[u16], re: &JsRegex) -> Vec<U> {
    let mut out = Vec::new();
    let mut last = 0;
    let mut from = 0;
    while from <= t.len() {
        match re.find_at(&JsText::from_units(t), from, false) {
            Some(m) => {
                let (a, b) = m.get(0).unwrap();
                out.push(t[last..a].to_vec());
                last = b;
                from = b;
            }
            None => break,
        }
    }
    out.push(t[last..].to_vec());
    out
}

/// `text.replace(re, f)` for a global pattern that does not match the empty string.
fn replace_all_with(t: &[u16], re: &JsRegex, f: impl Fn(&Match) -> U) -> U {
    let mut out = Vec::new();
    let mut last = 0;
    let mut from = 0;
    while from <= t.len() {
        match re.find_at(&JsText::from_units(t), from, false) {
            Some(m) => {
                let (a, b) = m.get(0).unwrap();
                out.extend_from_slice(&t[last..a]);
                out.extend(f(&m));
                last = b;
                from = b;
            }
            None => break,
        }
    }
    out.extend_from_slice(&t[last..]);
    out
}

/// JavaScript's `String.prototype.toLowerCase`.
fn lower(t: &[u16]) -> U {
    jsstring::to_lower_case(t).unwrap_or_else(|| t.to_vec())
}

/// `s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')`.
fn escape_re(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        if ".*+?^${}()|[]\\".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// `text.startsWith(name, at)` on units.
fn starts_at(t: &[u16], name: &[u16], at: f64) -> bool {
    jsstring::starts_with(t, name, at)
}

/// `text.indexOf(name)`.
fn index_of_name(t: &[u16], name: &[u16]) -> i64 {
    jsstring::index_of(t, name, 0.0).map(|i| i as i64).unwrap_or(-1)
}

/// The text of the file's line `line` (1-based, as the reference's `?.[line - 1]`), the way
/// `context.getFileLines?.(f)?.[line - 1] ?? context.readFile(f)?.split('\n')[line - 1]` reads it.
fn file_line_at(ctx: &dyn Context, file: &str, line: f64) -> Option<U> {
    let index = line - 1.0;
    if ctx.has(Member::GetFileLines) {
        if let Some(Some(lines)) = ctx.get_file_lines(file) {
            if let Some(i) = at_index(lines.len(), index) {
                return Some(lines[i].clone());
            }
        }
    }
    let text = ctx.read_file(file)?;
    let pieces = split_lf(text.units());
    at_index(pieces.len(), index).map(|i| pieces[i].clone())
}

/// `context.getFileLines?.(f) ?? context.readFile(f)?.split(/\r?\n/)`: the lines of a file, None when
/// neither answers. The context's own list is handed out as it is (a shared list: no copy per call).
fn file_lines(ctx: &dyn Context, file: &str) -> Option<Lines> {
    if ctx.has(Member::GetFileLines) {
        if let Some(Some(lines)) = ctx.get_file_lines(file) {
            return Some(lines);
        }
    }
    let text = ctx.read_file(file)?;
    Some(Rc::new(split_crlf(text.units())))
}

/// `(getFileLines?.(f) ?? readFile(f)?.split(/\r?\n/)) ?? []`.
fn file_lines_or_empty(ctx: &dyn Context, file: &str) -> Lines {
    file_lines(ctx, file).unwrap_or_else(|| Rc::new(Vec::new()))
}

/// Whether a unit is `[\w$]` (ASCII word characters and `$`).
fn is_word_or_dollar(c: u16) -> bool {
    c == b'$' as u16 || c == b'_' as u16 || (c < 128 && (c as u8).is_ascii_alphanumeric())
}

/// Whether a unit is `\w` (ASCII).
fn is_word(c: u16) -> bool {
    c == b'_' as u16 || (c < 128 && (c as u8).is_ascii_alphanumeric())
}

/// `join` of lines with '\n'.
fn join_nl(parts: &[U]) -> U {
    let mut out = Vec::new();
    for (i, p) in parts.iter().enumerate() {
        if i > 0 {
            out.push(10);
        }
        out.extend_from_slice(p);
    }
    out
}

/// `text.trim()` of JavaScript.
fn trim(t: &[u16]) -> &[u16] {
    jstext::trim(t)
}

/// `/^[A-Za-z_$][\w$]*$/`.
fn is_js_identifier(t: &[u16]) -> bool {
    !t.is_empty() && (is_ascii_letter_or(t[0], b'_' as u16, b'$' as u16)) && t[1..].iter().all(|&c| is_word_or_dollar(c))
}

fn is_ascii_letter_or(c: u16, a: u16, b: u16) -> bool {
    c == a || c == b || (c < 128 && (c as u8).is_ascii_alphabetic())
}

/// `/^[A-Za-z_]\w*$/`.
fn is_plain_identifier(t: &[u16]) -> bool {
    !t.is_empty() && (t[0] == b'_' as u16 || (t[0] < 128 && (t[0] as u8).is_ascii_alphabetic())) && t[1..].iter().all(|&c| is_word(c))
}

/// `/^\w+$/`.
fn is_word_run(t: &[u16]) -> bool {
    !t.is_empty() && t.iter().all(|&c| is_word(c))
}

/// `/^[A-Za-z_]\w*$/` for a string.
fn is_plain_identifier_str(s: &str) -> bool {
    is_plain_identifier(&w(s))
}

/// Replace the last `::`-or-`.`-separated piece: `qn.split(/::|\./).pop()`.
fn last_piece_dotted(t: &[u16]) -> U {
    split_qn(t).pop().unwrap_or_default()
}

/// `text.split(/::|\./)`, scanning left to right with `::` tried first.
fn split_qn(t: &[u16]) -> Vec<U> {
    let mut out = Vec::new();
    let mut cur = Vec::new();
    let mut i = 0;
    while i < t.len() {
        if t[i] == b':' as u16 && i + 1 < t.len() && t[i + 1] == b':' as u16 {
            out.push(std::mem::take(&mut cur));
            i += 2;
        } else if t[i] == b'.' as u16 {
            out.push(std::mem::take(&mut cur));
            i += 1;
        } else {
            cur.push(t[i]);
            i += 1;
        }
    }
    out.push(cur);
    out
}

/// The `::` segments and the last one: `lastIndexOf('::')`.
fn last_index_of_scope(t: &[u16]) -> i64 {
    jsstring::last_index_of(t, &w("::"), f64::INFINITY).map(|i| i as i64).unwrap_or(-1)
}

// ---------------------------------------------------------------------------
// Dart: the receiver-less call, the chain link, the member read, the annotation, the extension.

/// `isReceiverLessDartCall` (a helper of isDartChainLink).
fn is_receiver_less_dart_call(r: &Ref, ctx: &dyn Context) -> bool {
    let Some(line) = file_line_at(ctx, &r.file_path, r.line) else {
        return true;
    };
    let name = w(&r.reference_name);
    let column = r.column;
    let start: i64 = if starts_at(&line, &name, column) {
        column as i64
    } else if column >= name.len() as f64 && starts_at(&line, &name, column - name.len() as f64) {
        (column - name.len() as f64) as i64
    } else {
        index_of_name(&line, &name)
    };
    if start < 0 {
        return true;
    }
    let before = slice(&line, 0, Some(start));
    !test(&rx(r"\.\s*$", ""), before) || test(&rx(r"(?:^|[^.])\.\.\.\s*$", ""), before)
}

/// `isDartChainLink`: a later link of a Dart call chain, its receiver dropped.
pub fn is_dart_chain_link(r: &Ref, ctx: &dyn Context) -> bool {
    r.language == "dart" && r.reference_kind == "calls" && is_js_identifier(&w(&r.reference_name)) && !is_receiver_less_dart_call(r, ctx)
}

/// `DART_MEMBER_READ`: `/^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/`.
const DART_MEMBER_READ: &str = r"^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$";

/// `isDartMemberRead`: a `references` ref named `<receiver>.<member>`.
pub fn is_dart_member_read(r: &Ref) -> bool {
    r.language == "dart" && r.reference_kind == "references" && test(&rx(DART_MEMBER_READ, ""), &w(&r.reference_name))
}

/// `isDartAnnotation`.
pub fn is_dart_annotation(r: &Ref) -> bool {
    r.language == "dart" && r.reference_kind == "decorates"
}

/// `dartExtensionDecl`: `{ named }` for a Dart `extension` class, None otherwise. `Some(named)`.
pub fn dart_extension_decl(n: &Node, ctx: &dyn Context) -> Option<bool> {
    if n.language != "dart" || n.kind != "class" {
        return None;
    }
    let lines = file_lines_or_empty(ctx, &n.file_path);
    // `lines.slice(n.startLine - 1, Math.min(n.endLine, n.startLine + 5)).join('\n')`
    let head = join_nl(slice_vec(&lines, n.start_line as i64 - 1, Some((n.end_line as i64).min(n.start_line as i64 + 5))));
    // `.replace(/^\s*(?:(?:@[\w$.]+(?:\s*\((?:[^()]|\([^()]*\))*\))?|\/\/[^\n]*)\s*)*/, '')`
    let stripped = replace_first_at_start(&head, &rx(DART_HEAD_STRIP, ""));
    if !test(&rx(r"^extension\b(?!\s+type\b)", ""), &stripped) {
        return None;
    }
    // `!/^extension\s*(?:<(?:[^<>]|<(?:[^<>]|<[^<>]*>)*>)*>)?\s*on\b/.test(head)`
    Some(!test(&rx(DART_EXTENSION_NAMED_PATTERN, ""), &stripped))
}

/// The leading part of `dartExtensionDecl`'s head removed: `/^\s*(?:…)*/`.
const DART_HEAD_STRIP: &str = r"^\s*(?:(?:@[\w$.]+(?:\s*\((?:[^()]|\([^()]*\))*\))?|\/\/[^\n]*)\s*)*";

/// The named test of `dartExtensionDecl`.
const DART_EXTENSION_NAMED_PATTERN: &str = r"^extension\s*(?:<(?:[^<>]|<(?:[^<>]|<[^<>]*>)*>)*>)?\s*on\b";

/// `t.replace(re, '')` for a pattern anchored at the start: its match, when any, is taken out.
fn replace_first_at_start(t: &[u16], re: &JsRegex) -> U {
    match exec(re, t) {
        Some(m) => {
            let (_, b) = m.get(0).unwrap();
            t[b..].to_vec()
        }
        None => t.to_vec(),
    }
}

/// `isDartUnnamedExtensionMember`: a Dart method of an unnamed `extension on X`.
pub fn is_dart_unnamed_extension_member(method: &Node, ctx: &dyn Context) -> bool {
    if method.language != "dart" || method.kind != "method" {
        return false;
    }
    let cut = method.qualified_name.rfind("::");
    let Some(cut) = cut.filter(|&c| c > 0) else {
        return false;
    };
    let owner_qn = &method.qualified_name[..cut];
    let found = nodes_around_line(ctx, &method.file_path, method.start_line as f64)
        .iter()
        .find(|n| n.qualified_name == owner_qn && n.kind == "class" && n.start_line <= method.start_line && n.end_line >= method.start_line)
        .cloned();
    match found {
        Some(owner) => dart_extension_decl(&owner, ctx) == Some(false),
        None => false,
    }
}

// ---------------------------------------------------------------------------
// Test doubles, receivers, camel case, the standard-library method names.

/// `receiverLink`: the link of a dotted receiver its value is named after.
pub fn receiver_link(receiver: &str) -> String {
    let links: Vec<&str> = receiver.split('.').collect();
    let last = links[links.len() - 1];
    let constant = {
        let b = last.as_bytes();
        b.len() >= 2 && b[0].is_ascii_uppercase() && b[1..].iter().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || *c == b'_')
    };
    if links.len() > 1 && constant {
        links[links.len() - 2].to_string()
    } else {
        last.to_string()
    }
}

/// `splitCamelCase`: the words of a name, split at lower-to-upper and acronym boundaries, on
/// `.`, `_`, `:`, `/`, `\` and white space, the one-letter pieces dropped.
pub fn split_camel_case(s: &[u16]) -> Vec<U> {
    // `.replace(/([a-z])([A-Z])/g, '$1 $2')`
    let mut spaced: U = Vec::new();
    let mut i = 0;
    while i < s.len() {
        if i + 1 < s.len() && is_lower(s[i]) && is_upper(s[i + 1]) {
            spaced.push(s[i]);
            spaced.push(32);
            spaced.push(s[i + 1]);
            i += 2;
        } else {
            spaced.push(s[i]);
            i += 1;
        }
    }
    // `.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')`
    let acronym = rx(r"([A-Z]+)([A-Z][a-z])", "g");
    let joined = replace_all_with(&spaced, &acronym, |m| {
        let mut out = group(&spaced, m, 1).unwrap_or_default();
        out.push(32);
        out.extend(group(&spaced, m, 2).unwrap_or_default());
        out
    });
    split_re(&joined, &rx(r"[\s._:\/\\]+", ""))
        .into_iter()
        .filter(|p| p.len() > 1)
        .collect()
}

fn is_lower(c: u16) -> bool {
    c < 128 && (c as u8).is_ascii_lowercase()
}

fn is_upper(c: u16) -> bool {
    c < 128 && (c as u8).is_ascii_uppercase()
}

/// `TEST_DOUBLE_OWNER`: `/\b(?:fake|mock|mocked|stub|dummy|spy)\b/i`.
const TEST_DOUBLE_OWNER: (&str, &str) = (r"\b(?:fake|mock|mocked|stub|dummy|spy)\b", "i");

/// `isUnnamedTestDouble`: a method of a test double the receiver and the calling file never name.
pub fn is_unnamed_test_double(method: &Node, receiver: &str, r: &Ref, ctx: &dyn Context) -> bool {
    let qn = w(&method.qualified_name);
    let cut = last_index_of_scope(&qn);
    if cut <= 0 {
        return false;
    }
    let owner = last_piece_dotted(&qn[..cut as usize]);
    let double = rx(TEST_DOUBLE_OWNER.0, TEST_DOUBLE_OWNER.1);
    let owner_words = split_camel_case(&owner).join(&32u16);
    if !test(&double, &owner_words) {
        return false;
    }
    if split_camel_case(&w(&receiver_link(receiver))).iter().any(|word| test(&double, word)) {
        return false;
    }
    let text = ctx.read_file(&r.file_path).map(|t| t.units().to_vec()).unwrap_or_default();
    !contains(&text, &owner)
}

/// `text.includes(needle)`.
fn contains(t: &[u16], needle: &[u16]) -> bool {
    jsstring::includes(t, needle, 0.0)
}

/// `stdMethodNames(language)`: the standard-library method names of a language, as a Set would list
/// them (insertion order). Null for a language with none.
pub fn std_method_names(language: &str) -> Option<Vec<String>> {
    if language == "vbnet" {
        // `new Set([...CSHARP_STD_METHODS].map((m) => m.toLowerCase()))`
        let mut out: Vec<String> = Vec::new();
        for m in CSHARP_STD_METHODS {
            let l = String::from_utf16_lossy(&lower(&w(m)));
            if !out.contains(&l) {
                out.push(l);
            }
        }
        return Some(out);
    }
    // A Set: each name once, in the order its first occurrence has.
    std_method_list(language).map(|list| {
        let mut out: Vec<String> = Vec::new();
        for s in list {
            if !out.iter().any(|x| x == s) {
                out.push(s.to_string());
            }
        }
        out
    })
}

fn std_method_list(language: &str) -> Option<&'static [&'static str]> {
    Some(match language {
        "go" => GO_STD_METHODS,
        "rust" => RUST_STD_METHODS,
        "kotlin" => KOTLIN_STD_METHODS,
        "csharp" => CSHARP_STD_METHODS,
        "dart" => DART_STD_METHODS,
        "python" => PYTHON_STD_METHODS,
        "scala" => SCALA_STD_METHODS,
        "java" => JAVA_STD_METHODS,
        "ruby" => RUBY_STD_METHODS,
        _ => return None,
    })
}

/// `isStdMethodName(language, name)`: whether `name` is one of the language's standard-library method
/// names (VB.NET's in any case).
pub fn is_std_method_name(language: &str, name: &str) -> bool {
    if language == "vbnet" {
        let key = String::from_utf16_lossy(&lower(&w(name)));
        return CSHARP_STD_METHODS.iter().any(|m| String::from_utf16_lossy(&lower(&w(m))) == key);
    }
    match std_method_list(language) {
        Some(list) => list.contains(&name),
        None => false,
    }
}

// The sets of name-matcher.ts, copied token by token (scripts/resolve-name-matcher-core-b-lib.mjs checks each member).
// The standard-library method names (name-matcher.ts), copied token by token; the test checks each member.
const GO_STD_METHODS: &[&str] = &[
    "String", "Error", "Unwrap", "Is", "As", "Header",
    "WriteHeader", "WriteString", "Lock", "Unlock", "RLock", "RUnlock",
    "Err", "Deadline", "Int", "Bool", "Float64", "Int64",
    "Uint64", "Bytes", "Len", "Cap", "Seconds", "Unix",
    "Before", "After", "Equal", "IsNil", "IsValid", "Elem",
    "NumField", "Interface", "Kind",
];
const RUST_STD_METHODS: &[&str] = &[
    "unwrap", "unwrap_or", "unwrap_or_else", "unwrap_or_default", "unwrap_err", "unwrap_unchecked",
    "expect", "expect_err", "ok", "err", "map", "map_err",
    "map_or", "map_or_else", "and_then", "or_else", "ok_or", "ok_or_else",
    "is_some", "is_none", "is_ok", "is_err", "is_some_and", "as_ref",
    "as_mut", "as_deref", "clone", "cloned", "copied", "iter",
    "iter_mut", "into_iter", "collect", "enumerate", "zip", "rev",
    "chain", "skip", "step_by", "peekable", "flat_map", "filter_map",
    "flatten", "any", "all", "len", "is_empty", "push",
    "push_str", "pop", "extend", "drain", "clear", "retain",
    "truncate", "reserve", "with_capacity", "capacity", "sort", "sort_by",
    "sort_by_key", "dedup", "split_off", "contains_key", "to_string", "to_owned",
    "to_vec", "as_str", "as_bytes", "as_slice", "as_ptr", "into",
    "try_into", "borrow", "borrow_mut", "deref", "deref_mut", "chars",
    "bytes", "lines", "starts_with", "ends_with", "trim", "to_lowercase",
    "to_uppercase", "windows", "chunks", "then", "then_some", "eq",
    "cmp", "partial_cmp", "read_to_end", "read_to_string", "fetch_add", "fetch_sub",
    "current_dir", "stdout", "stderr", "stdin", "success", "failure",
];
const KOTLIN_STD_METHODS: &[&str] = &[
    "apply", "also", "let", "run", "takeIf", "takeUnless",
    "toString", "equals", "hashCode", "map", "mapNotNull", "mapIndexed",
    "filter", "filterNot", "filterIsInstance", "forEach", "forEachIndexed", "first",
    "firstOrNull", "last", "lastOrNull", "single", "singleOrNull", "isEmpty",
    "isNotEmpty", "isNullOrEmpty", "isNullOrBlank", "isBlank", "isNotBlank", "orEmpty",
    "joinToString", "toList", "toMutableList", "toSet", "toMutableSet", "toMap",
    "toTypedArray", "any", "all", "none", "count", "sumOf",
    "maxOf", "minOf", "maxOrNull", "minOrNull", "sortedBy", "sortedByDescending",
    "sorted", "sortedWith", "reversed", "drop", "dropLast", "take",
    "takeLast", "zip", "flatMap", "flatten", "distinct", "groupBy",
    "associate", "associateBy", "associateWith", "partition", "contains", "containsKey",
    "getOrElse", "getOrNull", "getOrPut", "getOrDefault", "trim", "trimEnd",
    "trimStart", "split", "substring", "startsWith", "endsWith", "replace",
    "lowercase", "uppercase", "toInt", "toLong", "toDouble", "toFloat",
    "toIntOrNull", "toLongOrNull", "encodeToByteArray", "decodeToString", "copyOf", "copyOfRange",
    "indexOf", "lastIndexOf", "withIndex", "asSequence", "asList", "ifEmpty",
    "ifBlank", "padStart", "padEnd", "repeat", "lines", "toCharArray",
    "coerceAtLeast", "coerceAtMost", "coerceIn",
];
const CSHARP_STD_METHODS: &[&str] = &[
    "ToString", "Equals", "GetHashCode", "GetType", "CompareTo", "Add",
    "AddRange", "Remove", "RemoveAt", "RemoveAll", "Contains", "ContainsKey",
    "ContainsValue", "Clear", "Insert", "IndexOf", "CopyTo", "ToArray",
    "ToList", "ToDictionary", "GetEnumerator", "MoveNext", "Reset", "TryGetValue",
    "GetValueOrDefault", "TryAdd", "Write", "WriteLine", "WriteAsync", "WriteLineAsync",
    "Read", "ReadAsync", "ReadLine", "ReadToEnd", "Flush", "FlushAsync",
    "Close", "Dispose", "DisposeAsync", "Parse", "TryParse", "Format",
    "Join", "Split", "Replace", "Substring", "Trim", "TrimStart",
    "TrimEnd", "StartsWith", "EndsWith", "ToUpper", "ToLower", "ToUpperInvariant",
    "ToLowerInvariant", "Select", "Where", "First", "FirstOrDefault", "Single",
    "SingleOrDefault", "Last", "LastOrDefault", "Any", "All", "Count",
    "Sum", "Max", "Min", "OrderBy", "OrderByDescending", "GroupBy",
    "Skip", "Take", "Distinct", "Concat", "Cast", "OfType",
    "Aggregate", "Invoke", "DynamicInvoke", "GetMethod", "GetProperty", "GetField",
    "GetConstructor", "GetCustomAttributes", "GetGenericArguments", "MakeGenericType", "IsAssignableFrom", "ConfigureAwait",
    "Wait", "ContinueWith", "Append", "AppendLine", "Peek", "Push",
    "Pop", "Enqueue", "Dequeue", "HasFlag", "Find", "FindAll",
    "ForEach", "Sort", "Reverse", "Clone", "Seek", "SetLength",
];
const DART_STD_METHODS: &[&str] = &[
    "endsWith", "startsWith", "contains", "split", "substring", "trim",
    "trimLeft", "trimRight", "toLowerCase", "toUpperCase", "replaceAll", "replaceFirst",
    "replaceRange", "indexOf", "lastIndexOf", "padLeft", "padRight", "codeUnitAt",
    "allMatches", "firstMatch", "hasMatch", "addAll", "removeAt", "removeWhere",
    "removeLast", "retainWhere", "insertAll", "where", "whereType", "forEach",
    "toList", "toSet", "join", "reduce", "fold", "any",
    "every", "firstWhere", "lastWhere", "singleWhere", "containsKey", "containsValue",
    "putIfAbsent", "sublist", "take", "takeWhile", "skip", "skipWhile",
    "expand", "cast", "compareTo", "elementAt", "followedBy", "asMap",
    "getRange", "setAll", "fillRange", "shuffle", "sort", "indexWhere",
    "lastIndexWhere",
];
const PYTHON_STD_METHODS: &[&str] = &[
    "get", "setdefault", "pop", "popitem", "update", "items",
    "keys", "values", "copy", "clear", "append", "extend",
    "insert", "remove", "index", "count", "sort", "reverse",
    "add", "discard", "union", "intersection", "difference", "split",
    "rsplit", "join", "strip", "lstrip", "rstrip", "replace",
    "startswith", "endswith", "lower", "upper", "format", "encode",
    "decode", "find", "rfind", "splitlines", "read", "readline",
    "readlines", "write", "writelines", "close", "seek", "flush",
    "group", "groups", "match", "search", "sub", "findall",
    "fullmatch",
];
const SCALA_STD_METHODS: &[&str] = &[
    "map", "flatMap", "filter", "filterNot", "foreach", "fold",
    "foldLeft", "foldRight", "reduce", "collect", "collectFirst", "find",
    "exists", "forall", "count", "get", "getOrElse", "orElse",
    "orNull", "isEmpty", "nonEmpty", "isDefined", "contains", "headOption",
    "head", "tail", "last", "lastOption", "take", "drop",
    "groupBy", "sortBy", "sorted", "mkString", "toList", "toSeq",
    "toSet", "toMap", "toVector", "toArray", "zip", "zipWithIndex",
    "size", "length", "update", "updated", "recover", "recoverWith",
    "transform", "andThen", "compose", "onComplete", "asScala", "asJava",
    "getOrElseUpdate", "put", "remove", "add", "append", "replace",
    "split", "trim", "startsWith", "endsWith", "format", "equals",
    "hashCode", "toString", "set", "build", "execute", "of",
    "encode", "decode", "max", "min",
];
const JAVA_STD_METHODS: &[&str] = &[
    "equals", "hashCode", "toString", "getClass", "compareTo", "get",
    "put", "add", "remove", "contains", "containsKey", "containsValue",
    "size", "isEmpty", "clear", "iterator", "hasNext", "next",
    "stream", "forEach", "keySet", "values", "entrySet", "addAll",
    "removeAll", "putAll", "putIfAbsent", "getOrDefault", "computeIfAbsent", "indexOf",
    "toArray", "subList", "length", "charAt", "substring", "trim",
    "split", "startsWith", "endsWith", "equalsIgnoreCase", "toLowerCase", "toUpperCase",
    "replace", "format", "valueOf", "map", "filter", "orElse",
    "orElseGet", "orElseThrow", "ifPresent", "isPresent", "collect", "findFirst",
    "anyMatch", "allMatch", "postDelayed", "removeCallbacks", "obtainMessage", "getResources",
    "getSystemService", "findViewById", "setVisibility", "startActivity",
];
const RUBY_STD_METHODS: &[&str] = &[
    "nil?", "is_a?", "kind_of?", "instance_of?", "respond_to?", "frozen?",
    "equal?", "eql?", "instance_variable_defined?", "between?", "zero?", "positive?",
    "negative?", "nonzero?", "even?", "odd?", "finite?", "infinite?",
    "nan?", "integer?", "empty?", "any?", "all?", "none?",
    "one?", "include?", "member?", "key?", "has_key?", "value?",
    "has_value?", "cover?", "disjoint?", "intersect?", "subset?", "superset?",
    "proper_subset?", "proper_superset?", "start_with?", "end_with?", "match?", "ascii_only?",
    "valid_encoding?", "casecmp?", "eof?", "closed?", "tty?", "exist?",
    "file?", "directory?", "absolute?", "relative?", "alive?", "lambda?",
    "blank?", "present?", "merge!", "map!", "collect!", "select!",
    "filter!", "reject!", "compact!", "flatten!", "uniq!", "sort!",
    "sort_by!", "reverse!", "rotate!", "shuffle!", "slice!", "transform_keys!",
    "transform_values!", "gsub!", "sub!", "strip!", "lstrip!", "rstrip!",
    "chomp!", "chop!", "squeeze!", "upcase!", "downcase!", "capitalize!",
    "swapcase!", "tr!", "delete!", "next!", "succ!", "encode!",
    "scrub!", "delete_prefix!", "delete_suffix!",
];

// ---------------------------------------------------------------------------
// Kotlin's number bitwise members, the VB.NET call and name predicates, PHP's self receiver.

/// `KOTLIN_BITWISE_INFIX`, `KOTLIN_NUMBER_TYPES`.
const KOTLIN_BITWISE_INFIX: &[&str] = &["and", "or", "xor", "shl", "shr", "ushr", "inv"];
const KOTLIN_NUMBER_TYPES: &[&str] = &["Byte", "Short", "Int", "Long", "UByte", "UShort", "UInt", "ULong", "Char"];

/// `isKotlinNumberBitwise`: a project's bitwise extension on a number type, indistinguishable from the
/// standard library's own members of the same name.
pub fn is_kotlin_number_bitwise(n: &Node, r: &Ref) -> bool {
    if r.language != "kotlin" || !KOTLIN_BITWISE_INFIX.contains(&n.name.as_str()) {
        return false;
    }
    let qn = w(&n.qualified_name);
    let cut = last_index_of_scope(&qn);
    if cut <= 0 {
        return false;
    }
    let owner = last_piece_dotted(&qn[..cut as usize]);
    KOTLIN_NUMBER_TYPES.iter().any(|t| w(t) == owner)
}

/// `readNoReceiverOnLine` (the body of `hasNoReceiverOnLine`, which keeps a memo the answer does not
/// depend on): whether a bare reference is receiver-less on its line, case aside.
pub fn has_no_receiver_on_line(r: &Ref, ctx: &dyn Context) -> bool {
    let Some(line) = file_line_at(ctx, &r.file_path, r.line) else {
        return true;
    };
    let lower_line = lower(&line);
    let name = lower(&w(&r.reference_name));
    let column = r.column;
    let start: i64 = if starts_at(&lower_line, &name, column) {
        column as i64
    } else if column >= name.len() as f64 && starts_at(&lower_line, &name, column - name.len() as f64) {
        (column - name.len() as f64) as i64
    } else {
        // `lower.search(new RegExp(`(?<![\w$])${name escaped}\s*\(`))`
        let source = format!(r"(?<![\w$]){}\s*\(", escape_re(&String::from_utf16_lossy(&name)));
        let re = rx(&source, "");
        re.search(&JsText::from_units(&lower_line)) as i64
    };
    // Not on its line at all: a link of a chain written across lines.
    if start < 0 {
        return false;
    }
    !test(&rx(r"\.\s*$", ""), slice(&line, 0, Some(start)))
}

/// `isVbScopedCall`: a bare VB.NET call the line shows with no receiver, or one on `Me`, `MyBase`, `MyClass`.
pub fn is_vb_scoped_call(r: &Ref, receiver: Option<&str>, ctx: &dyn Context) -> bool {
    if r.language != "vbnet" || r.reference_kind != "calls" || !is_word_run(&w(&r.reference_name)) {
        return false;
    }
    match receiver {
        None => has_no_receiver_on_line(r, ctx),
        Some(rc) => test(&rx(r"^(?:me|mybase|myclass)$", "i"), &w(rc)),
    }
}

/// `isVbUnqualifiedName`: a VB.NET call or construction named with nothing before it.
pub fn is_vb_unqualified_name(r: &Ref, receiver: Option<&str>, ctx: &dyn Context) -> bool {
    if r.language != "vbnet" || (r.reference_kind != "calls" && r.reference_kind != "instantiates") {
        return false;
    }
    receiver.is_none() && is_word_run(&w(&r.reference_name)) && has_no_receiver_on_line(r, ctx)
}

/// `phpSelfReceiver`: how a bare PHP method name was written at its call site.
pub fn php_self_receiver(r: &Ref, ctx: &dyn Context) -> Option<&'static str> {
    if r.language != "php" || r.reference_kind != "calls" || !is_word_run(&w(&r.reference_name)) {
        return None;
    }
    let line = file_line_at(ctx, &r.file_path, r.line)?;
    if line.is_empty() {
        return None;
    }
    let name = &r.reference_name;
    let this_or_self = format!(r"\$this\s*\??->\s*{name}\s*\(|\b(?:self|static)\s*::\s*{name}\s*\(");
    if test(&rx(&this_or_self, ""), &line) {
        return Some("self");
    }
    let parent = format!(r"\bparent\s*::\s*{name}\s*\(");
    if test(&rx(&parent, ""), &line) {
        return Some("parent");
    }
    None
}

/// `rustNameSets(lists)`: each type's names as a Set, in `Object.entries` order (integer-like keys
/// first, ascending; the rest as given), each set's names in their own order.
pub fn rust_name_sets(lists: &[(String, String)]) -> Vec<(String, Vec<String>)> {
    let mut ints: Vec<(u64, &(String, String))> = Vec::new();
    let mut rest: Vec<&(String, String)> = Vec::new();
    for entry in lists {
        match array_index(&entry.0) {
            Some(i) => ints.push((i, entry)),
            None => rest.push(entry),
        }
    }
    ints.sort_by_key(|(i, _)| *i);
    ints.into_iter()
        .map(|(_, e)| e)
        .chain(rest)
        .map(|(ty, names)| {
            let mut set: Vec<String> = Vec::new();
            for n in names.split(' ') {
                if !set.iter().any(|x| x == n) {
                    set.push(n.to_string());
                }
            }
            (ty.clone(), set)
        })
        .collect()
}

/// The array index a property key spells (`"0"`, `"12"`, not `"012"`), below 2^32 - 1.
fn array_index(key: &str) -> Option<u64> {
    let ok = !key.is_empty() && key.bytes().all(|b| b.is_ascii_digit()) && (key == "0" || !key.starts_with('0'));
    if !ok {
        return None;
    }
    let v: u64 = key.parse().ok()?;
    if v < 4_294_967_295 {
        Some(v)
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// The node filters: the import statements and the callables of a name's nodes.

/// `withoutImportNodes`: `nodes` without its import statements; `nodes` itself when it has none.
pub fn without_import_nodes(nodes: &[Rc<Node>]) -> Vec<Rc<Node>> {
    if nodes.iter().any(|n| n.kind == "import") {
        nodes.iter().filter(|n| n.kind != "import").cloned().collect()
    } else {
        nodes.to_vec()
    }
}

fn is_callable(n: &Node) -> bool {
    n.kind == "function" || n.kind == "method" || n.kind == "class"
}

/// `callableNodes`: the functions, methods and classes of `nodes`; `nodes` itself when all are.
pub fn callable_nodes(nodes: &[Rc<Node>]) -> Vec<Rc<Node>> {
    if nodes.iter().all(|n| is_callable(n)) {
        nodes.to_vec()
    } else {
        nodes.iter().filter(|n| is_callable(n)).cloned().collect()
    }
}

// ---------------------------------------------------------------------------
// Scope boundaries, owners, path holders, object literal places.

/// `endsAtScopeBoundary(qn, name)`: the qualified name is the name, or ends with it after a `::` or `.`.
pub fn ends_at_scope_boundary(qn: &str, name: &str) -> bool {
    if qn == name {
        return true;
    }
    if !qn.ends_with(name) {
        return false;
    }
    let before = &qn[..qn.len() - name.len()];
    before.ends_with("::") || before.ends_with('.')
}

/// `isMethodOwnerKind`: a node a `Receiver.method()` call can name as the method's owning type.
pub fn is_method_owner_kind(n: &Node) -> bool {
    n.kind == "class" || n.kind == "struct" || n.kind == "union" || n.kind == "interface" || (n.language == "scala" && n.kind == "module")
}

/// `lastQualifiedSegment`: the last `::` segment of a qualified name.
pub fn last_qualified_segment(qn: &str) -> &str {
    match qn.rfind("::") {
        Some(cut) => &qn[cut + 2..],
        None => qn,
    }
}

/// `isPathHolder`: a constant or variable hung on a dotted path by assignment.
pub fn is_path_holder(n: &Node) -> bool {
    last_qualified_segment(&n.qualified_name).contains('.')
}

/// `JS_FAMILY`: the languages whose objects and functions resolve as JavaScript does.
pub fn js_family(language: &str) -> bool {
    matches!(language, "typescript" | "tsx" | "javascript" | "jsx" | "vue" | "svelte" | "astro")
}

/// `isObjectLiteralOwner`: a constant or variable that holds an object literal.
pub fn is_object_literal_owner(n: &Node) -> bool {
    (n.kind == "constant" || n.kind == "variable") && js_family(&n.language) && {
        let sig = w(n.signature.as_deref().unwrap_or(""));
        test(&rx(r"^=\s*\{", ""), &sig)
    }
}

/// `rangeWithin(inner, outer)`: the source range of `inner` lies within `outer`'s.
pub fn range_within(inner: &Node, outer: &Node) -> bool {
    let inner_end = inner.end_line;
    let outer_end = outer.end_line;
    if inner.start_line < outer.start_line || inner_end > outer_end {
        return false;
    }
    if inner.start_line == outer.start_line && inner.start_column < outer.start_column {
        return false;
    }
    if inner_end == outer_end && inner.end_column > outer.end_column {
        return false;
    }
    true
}

/// `LiteralPlace`: the holder of an object literal a function is qualified under, and the block it is
/// written in when that is no member's place.
#[derive(Clone)]
pub struct LiteralPlace {
    pub holder: Rc<Node>,
    pub block: Option<(i64, i64)>,
}

/// `literalPlaceOf(n, context)`.
pub fn literal_place_of(n: &Node, ctx: &dyn Context) -> Option<LiteralPlace> {
    if n.kind != "function" || !js_family(&n.language) {
        return None;
    }
    // (The `::` as a byte index of the name: the parent is sliced by bytes.)
    let cut = match n.qualified_name.rfind("::") {
        Some(c) if c > 0 => c,
        _ => return None,
    };
    let parent = &n.qualified_name[..cut];
    let holder = ctx
        .get_nodes_by_qualified_name(parent)
        .iter()
        .find(|o| o.file_path == n.file_path && o.id != n.id && is_object_literal_owner(o) && range_within(n, o))
        .cloned()?;
    let block = block_below_literal(n, &holder, ctx);
    Some(LiteralPlace { holder, block })
}

/// `objectLiteralOwnerOf(n, context)`: the literal `n` is a member of, or null.
pub fn object_literal_owner_of(n: &Node, ctx: &dyn Context) -> Option<Rc<Node>> {
    let place = literal_place_of(n, ctx)?;
    if place.block.is_none() {
        Some(place.holder)
    } else {
        None
    }
}

/// `blockBelowLiteral(n, holder, context)`: the lines of the block `n` is written in, when that lies
/// below the literal `holder` holds; null for a literal's own member.
pub fn block_below_literal(n: &Node, holder: &Node, ctx: &dyn Context) -> Option<(i64, i64)> {
    let extent = holder_extent(holder, ctx)?;
    let index = read_js_blocks(&extent.code);
    let first_line = n.start_line == holder.start_line;
    let at = js_offset(
        &index,
        n.start_line as i64 - holder.start_line as i64 + 1,
        n.start_column as i64 - if first_line { holder.start_column as i64 } else { 0 },
    );
    let block = js_block_at(&index, at)?;
    js_block_at(&index, block.0)?;
    let line_of = |offset: i64| -> i64 {
        let ls = &index.line_starts;
        let mut line = ls.len() as i64 - 1;
        while line > 0 && ls[line as usize] > offset {
            line -= 1;
        }
        holder.start_line as i64 + line
    };
    Some((line_of(block.0), line_of(block.1)))
}

/// `holderExtent(container, context)`: the holder's own text, from its first column to its last.
pub struct HolderExtent {
    pub code: U,
}

fn holder_extent(container: &Node, ctx: &dyn Context) -> Option<HolderExtent> {
    // (`getFileLines?.(f) ?? readFile(f)?.split('\n')`: this one splits on '\n' alone.)
    let lines: Vec<U> = match ctx.has(Member::GetFileLines).then(|| ctx.get_file_lines(&container.file_path)).flatten() {
        Some(Some(lines)) => lines.iter().cloned().collect(),
        _ => split_lf(ctx.read_file(&container.file_path)?.units()),
    };
    // `lines.slice(startLine - 1, endLine)`
    let mut extent_lines: Vec<U> = slice_vec(&lines, container.start_line as i64 - 1, Some(container.end_line as i64)).to_vec();
    if extent_lines.is_empty() {
        return None;
    }
    let last = extent_lines.len() - 1;
    extent_lines[last] = slice(&extent_lines[last], 0, Some(container.end_column as i64)).to_vec();
    extent_lines[0] = slice(&extent_lines[0], container.start_column as i64, None).to_vec();
    let extent = strip_comments_for_regex(&join_nl(&extent_lines), "typescript");
    let code = blank_string_contents(&extent, None);
    Some(HolderExtent { code })
}

/// `readJsBlocks(code)`: a text's `{…}` blocks, for any offset the innermost one open there.
pub struct JsBlockIndex {
    pub line_starts: Vec<i64>,
    pub events: Vec<i64>,
    pub open: Vec<i64>,
    pub close: HashMap<i64, i64>,
    pub length: i64,
}

pub fn read_js_blocks(code: &[u16]) -> JsBlockIndex {
    let mut line_starts: Vec<i64> = vec![0];
    let mut events: Vec<i64> = Vec::new();
    let mut open: Vec<i64> = Vec::new();
    let mut close: HashMap<i64, i64> = HashMap::new();
    let mut stack: Vec<i64> = Vec::new();
    for (i, &ch) in code.iter().enumerate() {
        let i = i as i64;
        if ch == 10 {
            line_starts.push(i + 1);
            continue;
        }
        if ch == 123 {
            stack.push(i);
        } else if ch == 125 {
            if let Some(at) = stack.pop() {
                close.insert(at, i);
            }
        } else {
            continue;
        }
        events.push(i);
        open.push(stack.last().copied().unwrap_or(-1));
    }
    JsBlockIndex { line_starts, events, open, close, length: code.len() as i64 }
}

/// `jsOffset(index, line, column)`: the offset of (line, column).
pub fn js_offset(index: &JsBlockIndex, line: i64, column: i64) -> i64 {
    let start = if line - 1 >= 0 { index.line_starts.get((line - 1) as usize).copied() } else { None };
    start.unwrap_or(index.length) + column
}

/// `jsBlockAt(index, offset)`: the innermost `{…}` holding an offset, as [open, close]; null at the top level.
pub fn js_block_at(index: &JsBlockIndex, offset: i64) -> Option<(i64, i64)> {
    let mut lo: i64 = 0;
    let mut hi: i64 = index.events.len() as i64 - 1;
    let mut at: i64 = -1;
    while lo <= hi {
        let mid = (lo + hi) >> 1;
        if index.events[mid as usize] < offset {
            at = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    let open = if at < 0 { -1 } else { index.open[at as usize] };
    if open < 0 {
        None
    } else {
        Some((open, index.close.get(&open).copied().unwrap_or(index.length)))
    }
}

// ---------------------------------------------------------------------------
// C++ template arguments: the specialization pools of a call and of a qualifier, and the readers
// of a template's arguments and parameters.

/// `cppSpecializationPool(candidates, ref, context)`: a call's candidates, narrowed to the explicit
/// specializations its template arguments name.
pub fn cpp_specialization_pool(candidates: &[Rc<Node>], r: &Ref, ctx: &dyn Context) -> Vec<Rc<Node>> {
    if r.language != "cpp" {
        return candidates.to_vec();
    }
    let written: Vec<Option<Vec<U>>> = candidates.iter().map(|n| cpp_specialization_arguments(n, ctx)).collect();
    if written.iter().all(|w| w.is_none()) {
        return candidates.to_vec();
    }
    let others: Vec<Rc<Node>> = candidates.iter().zip(&written).filter(|(_, w)| w.is_none()).map(|(n, _)| n.clone()).collect();
    let Some(args) = cpp_call_template_arguments(r, ctx) else {
        return if !others.is_empty() { others } else { candidates.to_vec() };
    };
    let named: Vec<Rc<Node>> = candidates
        .iter()
        .zip(&written)
        .filter(|(_, w)| w.as_ref().is_some_and(|w| cpp_template_arguments_match(w, &args)))
        .map(|(n, _)| n.clone())
        .collect();
    if !named.is_empty() {
        named
    } else {
        others
    }
}

/// `cppQualifierSpecializationPool(candidates, ref, context)`: the candidates a call through a
/// qualifier with template arguments can mean.
pub fn cpp_qualifier_specialization_pool(candidates: &[Rc<Node>], r: &Ref, ctx: &dyn Context) -> Vec<Rc<Node>> {
    if r.language != "cpp" || candidates.is_empty() {
        return candidates.to_vec();
    }
    let Some(args) = cpp_qualifier_arguments(r, ctx) else {
        return candidates.to_vec();
    };
    candidates
        .iter()
        .filter(|n| match cpp_specialization_owner_arguments(n, ctx) {
            None => true,
            Some(owner) => cpp_template_arguments_match(&owner, &args),
        })
        .cloned()
        .collect()
}

/// `cppQualifierArguments(ref, context)`: the template arguments a call writes on its qualifier.
fn cpp_qualifier_arguments(r: &Ref, ctx: &dyn Context) -> Option<Vec<U>> {
    let segments: Vec<&str> = r.reference_name.split("::").collect();
    if segments.len() < 2 {
        return None;
    }
    let lines = file_lines_or_empty(ctx, &r.file_path);
    let text = join_nl(slice_vec(&lines, r.line as i64 - 1, Some(r.line as i64 + 3)));
    cpp_template_arguments_after(&text, &w(segments[segments.len() - 2]), r.column.max(0.0) as usize)
}

/// `cppSpecializationOwnerArguments(n, context)`: the template arguments a method's qualifier writes in
/// its own definition (`Foo<int>::bar`), None for a dependent or absent one.
fn cpp_specialization_owner_arguments(n: &Node, ctx: &dyn Context) -> Option<Vec<U>> {
    if n.language != "cpp" || (n.kind != "method" && n.kind != "function") {
        return None;
    }
    let segments: Vec<&str> = n.qualified_name.split("::").collect();
    if segments.len() < 2 {
        return None;
    }
    let owner = rx(&format!(r"(?<![\w$]){}<", escape_re(segments[segments.len() - 2])), "g");
    let name = rx(&format!(r"^\s*::\s*~?{}(?![\w$])", escape_re(&n.name)), "");
    let lines = file_lines_or_empty(ctx, &n.file_path);
    let head = slice(&join_nl(slice_vec(&lines, n.start_line as i64 - 1, Some(n.start_line as i64 + 11))), n.start_column as i64, None).to_vec();
    let mut from = 0;
    while from <= head.len() {
        let Some(m) = owner.find_at(&JsText::from_units(&head), from, false) else {
            break;
        };
        let (a, b) = m.get(0).unwrap();
        from = b.max(a + 1);
        let open = b - 1;
        let end = cpp_template_arguments_end(&head, open);
        if end < 0 || !test(&name, slice(&head, end + 1, None)) {
            continue;
        }
        let args: Vec<U> = split_cpp_top_level(&head[open + 1..end as usize]).iter().map(|x| cpp_template_argument_key(x)).collect();
        // A `template <…>` with parameters on the definition makes it a template's own member or a
        // partial specialization's, whatever the arguments say.
        let before_lines = join_nl(slice_vec(&lines, (n.start_line as i64 - 3).max(0), Some(n.start_line as i64 - 1)));
        let mut before = before_lines;
        before.push(10);
        before.extend_from_slice(&head[..a]);
        let header = exec(&rx(r"\btemplate\s*<\s*(>)?(?![\s\S]*\btemplate\s*<)", ""), &before);
        let header_bare = header.as_ref().is_some_and(|h| h.get(1).is_none());
        let parameters = cpp_template_parameters(n, ctx);
        let dependent = header_bare
            || args.iter().any(|arg| {
                parameters.iter().any(|p| test(&rx(&format!(r"(?<![\w$]){}(?![\w$])", String::from_utf16_lossy(p)), ""), arg))
            });
        return if dependent || args.is_empty() { None } else { Some(args) };
    }
    None
}

/// `cppSpecializationArguments(n, context)`: the template arguments a C++ function is an explicit
/// specialization for, as its definition writes them after its name; null for any other.
pub fn cpp_specialization_arguments(n: &Node, ctx: &dyn Context) -> Option<Vec<U>> {
    if n.language != "cpp" || (n.kind != "function" && n.kind != "method") || n.signature.as_deref().is_some_and(|s| s.starts_with('(')) {
        return None;
    }
    let signature = n.signature.as_deref().filter(|s| !s.is_empty()).map(w);
    let head = match &signature {
        Some(sig) => sig.clone(),
        None => {
            let lines = file_lines_or_empty(ctx, &n.file_path);
            slice(&join_nl(slice_vec(&lines, n.start_line as i64 - 1, Some(n.start_line as i64 + 11))), n.start_column as i64, None).to_vec()
        }
    };
    cpp_template_arguments_after(&head, &w(&n.name), 0)
}

/// `cppCallTemplateArguments(ref, context)`: the template arguments a C++ call writes after its name.
pub fn cpp_call_template_arguments(r: &Ref, ctx: &dyn Context) -> Option<Vec<U>> {
    let lines = file_lines_or_empty(ctx, &r.file_path);
    let text = join_nl(slice_vec(&lines, r.line as i64 - 1, Some(r.line as i64 + 3)));
    let name = last_piece_by(&w(&r.reference_name), &[w("::"), w("."), w("->")]);
    cpp_template_arguments_after(&text, &name, r.column.max(0.0) as usize)
}

/// The last piece of `text` split on any of the separators (a regex `::|\.|->`, scanned left to right).
fn last_piece_by(t: &[u16], seps: &[U]) -> U {
    let mut cur: U = Vec::new();
    let mut i = 0;
    while i < t.len() {
        match seps.iter().find(|s| !s.is_empty() && t[i..].starts_with(s.as_slice())) {
            Some(s) => {
                cur.clear();
                i += s.len();
            }
            None => {
                cur.push(t[i]);
                i += 1;
            }
        }
    }
    cur
}

/// `cppTemplateArgumentsAfter(text, name, from)`: the template arguments `text` writes right after
/// `name`, the first time from `from` on it is written as a word of its own; null when none.
fn cpp_template_arguments_after(text: &[u16], name: &[u16], from: usize) -> Option<Vec<U>> {
    let mut at = jsstring::index_of(text, name, from as f64);
    while let Some(a) = at {
        let open = a + name.len();
        let before_word = a > 0 && is_word_or_dollar(text[a - 1]);
        let after_word = open < text.len() && is_word_or_dollar(text[open]);
        if before_word || after_word {
            at = jsstring::index_of(text, name, (a + 1) as f64);
            continue;
        }
        let end = if open < text.len() && text[open] == b'<' as u16 { cpp_template_arguments_end(text, open) } else { -1 };
        let args: Vec<U> = if end < 0 {
            Vec::new()
        } else {
            split_cpp_top_level(&text[open + 1..end as usize]).iter().map(|x| cpp_template_argument_key(x)).collect()
        };
        return if args.is_empty() { None } else { Some(args) };
    }
    None
}

/// `cppTemplateArgumentKey(arg)`: spaced only between words.
fn cpp_template_argument_key(arg: &[u16]) -> U {
    let stripped = replace_all_with(arg, &rx(r"\s*([^\w\s])\s*", "g"), |m| group(arg, m, 1).unwrap_or_default());
    replace_all_with(&stripped, &rx(r"\s+", "g"), |_| vec![32])
}

/// `cppTemplateArgumentsMatch(written, call)`: each the same, or the same name qualified further on one side.
fn cpp_template_arguments_match(written: &[U], call: &[U]) -> bool {
    written.len() == call.len()
        && written.iter().zip(call).all(|(wv, c)| {
            wv == c || ends_with_u(wv, &[w("::").as_slice(), c.as_slice()].concat()) || ends_with_u(c, &[w("::").as_slice(), wv.as_slice()].concat())
        })
}

fn ends_with_u(t: &[u16], suffix: &[u16]) -> bool {
    t.len() >= suffix.len() && &t[t.len() - suffix.len()..] == suffix
}

/// `cppTemplateArgumentsEnd(text, at)`: the index of the `>` closing the argument list the `<` at `at`
/// opens, or -1 when the `<` compares or shifts.
pub fn cpp_template_arguments_end(text: &[u16], at: usize) -> i64 {
    let before_word = at >= 1 && is_word(text[at - 1]);
    let next = text.get(at + 1).copied();
    if !before_word || next == Some(b'<' as u16) || next == Some(b'=' as u16) {
        return -1;
    }
    let mut angles: i64 = 0;
    let mut others: i64 = 0;
    let mut i = at;
    while i < text.len() {
        let ch = text[i];
        if ch == b'"' as u16 || ch == b'\'' as u16 {
            let mut j = i + 1;
            while j < text.len() && text[j] != ch {
                j += if text[j] == b'\\' as u16 { 2 } else { 1 };
            }
            i = j;
        } else if is_open_bracket(ch) {
            others += 1;
        } else if is_close_bracket(ch) {
            others -= 1;
            if others < 0 {
                return -1;
            }
        } else if others > 0 {
            // inside brackets: nothing counts
        } else if ch == b'<' as u16 {
            angles += 1;
        } else if ch == b'>' as u16 && (i == 0 || text[i - 1] != b'-' as u16) {
            angles -= 1;
            if angles == 0 {
                return i as i64;
            }
        }
        i += 1;
    }
    -1
}

fn is_open_bracket(c: u16) -> bool {
    c == b'(' as u16 || c == b'[' as u16 || c == b'{' as u16
}

fn is_close_bracket(c: u16) -> bool {
    c == b')' as u16 || c == b']' as u16 || c == b'}' as u16
}

/// `splitCppTopLevel(text)`: `a, f(b, c), d<e, f>` split at its top-level commas, each trimmed.
pub fn split_cpp_top_level(text: &[u16]) -> Vec<U> {
    let mut out: Vec<U> = Vec::new();
    let mut depth: i64 = 0;
    // Where each template argument list open around the current character closes.
    let mut closes: Vec<i64> = Vec::new();
    let mut cur: U = Vec::new();
    let mut i = 0;
    while i < text.len() {
        let ch = text[i];
        if ch == b'"' as u16 || ch == b'\'' as u16 {
            let mut j = i + 1;
            while j < text.len() && text[j] != ch {
                j += if text[j] == b'\\' as u16 { 2 } else { 1 };
            }
            cur.extend_from_slice(slice(text, i as i64, Some(j as i64 + 1)));
            i = j + 1;
            continue;
        }
        if is_open_bracket(ch) {
            depth += 1;
        } else if is_close_bracket(ch) {
            depth = (depth - 1).max(0);
        } else if ch == b'<' as u16 {
            let end = cpp_template_arguments_end(text, i);
            if end > i as i64 {
                closes.push(end);
            }
        } else if ch == b'>' as u16 && closes.last() == Some(&(i as i64)) {
            closes.pop();
        }
        if ch == b',' as u16 && depth == 0 && closes.is_empty() {
            out.push(trim(&cur).to_vec());
            cur.clear();
            i += 1;
            continue;
        }
        cur.push(ch);
        i += 1;
    }
    if !trim(&cur).is_empty() {
        out.push(trim(&cur).to_vec());
    }
    out
}

// The template parameters in scope of a declaration (cpp-type-aliases.ts: cppTemplateParameters).

/// `HEAD_SPECIFIERS`.
const HEAD_SPECIFIERS: &str = r"(?:\s*(?:\[\[[^\]]*\]\]|(?:static|inline|constexpr|consteval|virtual|explicit|friend|extern)\b|[A-Z][A-Z0-9]*_[A-Z0-9_]*\b(?:\s*\([^()]*\))?))*\s*";

/// `HEAD_ENDS_DECLARATION`: `^template\s*<([\s\S]*)>` then the specifiers, to the end.
fn head_ends_declaration() -> String {
    let mut s = String::from(r"^template\s*<([\s\S]*)>");
    s.push_str(HEAD_SPECIFIERS);
    s.push('$');
    s
}

/// `cppTemplateParameters(node, context)`: the template parameter names in scope where `node` is
/// declared, in the order they were found.
pub fn cpp_template_parameters(node: &Node, ctx: &dyn Context) -> Vec<U> {
    let mut names: Vec<U> = Vec::new();
    if let Some(lines) = file_lines(ctx, &node.file_path) {
        collect_template_header(&lines, node.start_line as i64, node.start_column as i64, &mut names);
        let mut scope = parent_scope(&node.qualified_name).to_string();
        while !scope.is_empty() {
            for cls in ctx.get_nodes_by_qualified_name(&scope).iter() {
                if !is_c_family(cls) || !(cls.kind == "class" || cls.kind == "struct" || cls.kind == "union") || cls.file_path != node.file_path {
                    continue;
                }
                if (node.start_line as i64) < cls.start_line as i64 || (node.start_line as i64) > cls.end_line as i64 {
                    continue;
                }
                collect_template_header(&lines, cls.start_line as i64, cls.start_column as i64, &mut names);
            }
            scope = parent_scope(&scope).to_string();
        }
    }
    names
}

fn is_c_family(n: &Node) -> bool {
    n.language == "cpp" || n.language == "c"
}

/// `parentScope(qualified)`: the scope a declaration sits in.
fn parent_scope(qualified: &str) -> &str {
    match qualified.rfind("::") {
        Some(cut) => &qualified[..cut],
        None => "",
    }
}

/// `collectTemplateHeader(lines, startLine, startColumn, names)`.
fn collect_template_header(lines: &[U], start_line: i64, start_column: i64, names: &mut Vec<U>) {
    // (A header can take several lines: the nine before the declaration are read.)
    let mut parts: Vec<U> = slice_vec(lines, (start_line - 9).max(0), Some(start_line - 1)).to_vec();
    parts.push(at_index(lines.len(), (start_line - 1) as f64).map(|i| slice(&lines[i], 0, Some(start_column)).to_vec()).unwrap_or_default());
    let before = join_nl(&parts);
    let Some(at) = jsstring::last_index_of(&before, &w("template"), f64::INFINITY) else {
        return;
    };
    let header = exec(&rx(&head_ends_declaration(), ""), &before[at..].to_vec());
    let Some(header) = header else {
        return;
    };
    let body = group(&before[at..], &header, 1).unwrap_or_default();
    for item in split_top_level_alias(&body) {
        add_template_parameter(&item, names);
    }
}

/// `addTemplateParameter(item, names)`: the name one parameter of a `template <…>` header declares.
fn add_template_parameter(item: &[u16], names: &mut Vec<U>) {
    let stripped = strip_cpp_template_arguments(item);
    let declared: &[u16] = match stripped.iter().position(|&c| c == b'=' as u16) {
        Some(p) => &stripped[..p],
        None => &stripped,
    };
    let Some(m) = exec(&rx(r"([A-Za-z_]\w*)\s*$", ""), declared) else {
        return;
    };
    let Some(name) = group(declared, &m, 1) else {
        return;
    };
    if name != w("typename") && name != w("class") && !names.contains(&name) {
        names.push(name);
    }
}

/// `stripCppTemplateArguments(text)`: the text without what sits between its `<` and `>`.
fn strip_cpp_template_arguments(text: &[u16]) -> U {
    let mut out = Vec::new();
    let mut depth: i64 = 0;
    for &c in text {
        if c == b'<' as u16 {
            depth += 1;
        } else if c == b'>' as u16 {
            depth = (depth - 1).max(0);
        } else if depth == 0 {
            out.push(c);
        }
    }
    out
}

/// `splitTopLevel(text)` of cpp-type-aliases.ts: split on commas outside `<>`, `()`, `[]` and `{}`.
fn split_top_level_alias(text: &[u16]) -> Vec<U> {
    let mut parts: Vec<U> = Vec::new();
    let mut depth: i64 = 0;
    let mut start = 0;
    for i in 0..text.len() {
        let c = text[i];
        if c == b'<' as u16 || is_open_bracket(c) {
            depth += 1;
        } else if c == b'>' as u16 || is_close_bracket(c) {
            depth = (depth - 1).max(0);
        } else if c == b',' as u16 && depth == 0 {
            parts.push(text[start..i].to_vec());
            start = i + 1;
        }
    }
    parts.push(text[start..].to_vec());
    parts
}

// ---------------------------------------------------------------------------
// The undeclared type name, the language families, the per-context state and the pattern memo.

/// `sameLanguageFamily(a, b)`: the same language, or two languages of one family (`LANGUAGE_FAMILY`).
pub fn same_language_family(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    match (language_family(a), language_family(b)) {
        (Some(fa), Some(fb)) => fa == fb,
        _ => false,
    }
}

/// `LANGUAGE_FAMILY[language]`.
fn language_family(language: &str) -> Option<&'static str> {
    Some(match language {
        "java" | "kotlin" | "scala" => "jvm",
        "swift" | "objc" => "native",
        "typescript" | "tsx" | "javascript" | "jsx" | "arkts" => "web",
        "c" | "cpp" => "native",
        "csharp" | "razor" | "vbnet" => "dotnet",
        "svelte" | "vue" | "astro" => "web",
        "cfml" | "cfscript" => "cfml",
        _ => return None,
    })
}

/// `isUndeclaredTypeName(typeName, ref, context)`: a capitalised name no type of the reference's
/// language family declares in the project.
pub fn is_undeclared_type_name(type_name: &str, r: &Ref, ctx: &dyn Context) -> bool {
    let capitalised = type_name.chars().next().is_some_and(|c| c.is_ascii_uppercase());
    capitalised && !ctx.get_nodes_by_name(type_name).iter().any(|n| is_method_owner_kind(n) && same_language_family(&n.language, &r.language))
}

/// One receiver-scan state of `inferLocalReceiverType` (kept per context, by `getInferScanStates`).
#[derive(Clone, Debug, Default)]
pub struct InferScanState {
    pub hi: i64,
    pub ans_idx: i64,
    pub ans_type: Option<String>,
    pub ans_raw: Option<String>,
}

/// `getInferScanStates(context)`: the per-context map of scan states, made on first use and kept
/// for the context (the same map on every call).
pub fn get_infer_scan_states(ctx: &dyn Context) -> Rc<RefCell<HashMap<String, InferScanState>>> {
    if let Some(kept) = ctx.file_memo("inferScanStates", "") {
        if let Ok(map) = kept.downcast::<RefCell<HashMap<String, InferScanState>>>() {
            return map;
        }
    }
    let map: Rc<RefCell<HashMap<String, InferScanState>>> = Rc::new(RefCell::new(HashMap::new()));
    ctx.keep_file_memo("inferScanStates", "", map.clone(), 0);
    map
}

/// `PATTERN_MEMO_CAP`.
const PATTERN_MEMO_CAP: usize = 8192;

type Patterns = Rc<Vec<Rc<JsRegex>>>;

thread_local! {
    static PATTERN_MEMO: RefCell<(HashMap<String, Patterns>, std::collections::VecDeque<String>)> =
        RefCell::new((HashMap::new(), std::collections::VecDeque::new()));
}

/// `memoPatterns(key, build)`: the patterns `build` makes for a key, kept FIFO-capped (an evicted key
/// is built again, as every call was before the memo).
pub fn memo_patterns(key: &str, build: impl FnOnce() -> Vec<Rc<JsRegex>>) -> Patterns {
    if let Some(hit) = PATTERN_MEMO.with(|m| m.borrow().0.get(key).cloned()) {
        return hit;
    }
    let patterns: Patterns = Rc::new(build());
    PATTERN_MEMO.with(|m| {
        let mut m = m.borrow_mut();
        if m.0.len() >= PATTERN_MEMO_CAP {
            if let Some(oldest) = m.1.pop_front() {
                m.0.remove(&oldest);
            }
        }
        m.0.insert(key.to_string(), patterns.clone());
        m.1.push_back(key.to_string());
    });
    patterns
}

/// `anyReceiverPatterns(key, build)`: the patterns of `build('\1')`, each made to read `name\0line`:
/// a leading `(?:^|` becomes `(?:(?<=\0)|`, with the name and the NUL in front.
pub fn any_receiver_patterns(key: &str, base: &[(String, String)]) -> Patterns {
    memo_patterns(&format!("any|{key}"), || {
        base.iter()
            .map(|(source, flags)| {
                let joined = source.replace("(?:^|", r"(?:(?<=\0)|");
                let full = format!(r"^([^\0]*)\0[\s\S]*?{joined}");
                rx(&full, flags)
            })
            .collect()
    })
}

/// `enclosingScopeStartLine(ref, context)`: the 1-based start line of the tightest function or method
/// enclosing the call (1 when none).
pub fn enclosing_scope_start_line(r: &Ref, ctx: &dyn Context) -> i64 {
    let nodes: Vec<Rc<Node>> = ctx
        .get_nodes_in_file(&r.file_path)
        .iter()
        .filter(|n| {
            (n.kind == "function" || n.kind == "method")
                && n.language == r.language
                // Pascal fields precede separately implemented methods; only nested routines bound this scan.
                && !(n.language == "pascal" && (n.kind != "function" || !n.qualified_name.contains("::")))
        })
        .cloned()
        .collect();
    let around = latest_around(&nodes);
    let found = if r.line >= 0.0 { at_index(around.len(), r.line).and_then(|i| around[i].as_ref()).map(|n| n.start_line as i64) } else { None };
    found.unwrap_or(1)
}

/// `latestAround(nodes)`: for each line, the one of `nodes` that holds it and starts latest, and of
/// those that start together the last given.
pub fn latest_around(nodes: &[Rc<Node>]) -> Vec<Option<Rc<Node>>> {
    let most = nodes.iter().map(|n| n.end_line as i64).fold(0, i64::max);
    let len = (most + 2) as usize;
    let mut around: Vec<Option<Rc<Node>>> = vec![None; len];
    // By start, and of equals in the order given: the one such a pass ends on is written last.
    let mut order: Vec<usize> = (0..nodes.len()).collect();
    order.sort_by(|&a, &b| nodes[a].start_line.cmp(&nodes[b].start_line).then(a.cmp(&b)));
    for i in order {
        let n = &nodes[i];
        let start = (n.start_line as i64).max(0);
        let end = (n.end_line as i64 + 1).min(len as i64);
        for k in start..end {
            around[k as usize] = Some(n.clone());
        }
    }
    around
}

/// `SELF_RECEIVERS`.
const SELF_RECEIVERS: &[&str] = &["this", "self", "Self", "super", "cls"];

/// `isForeignReceiverSelfLoop(candidate, receiver, ref, context)`.
pub fn is_foreign_receiver_self_loop(candidate: &Node, receiver: &str, r: &Ref, ctx: &dyn Context) -> bool {
    candidate.id == r.from_node_id && !SELF_RECEIVERS.contains(&receiver) && r.language != "go" && !is_csharp_extension_element_call(candidate, receiver, r, ctx)
}

/// `isCsharpExtensionElementCall(method, receiver, ref, context)`.
fn is_csharp_extension_element_call(method: &Node, receiver: &str, r: &Ref, ctx: &dyn Context) -> bool {
    if !is_csharp_extension_method(method, ctx) {
        return false;
    }
    let lines = file_lines_or_empty(ctx, &r.file_path);
    let mut parts: Vec<U> = slice_vec(&lines, method.start_line as i64 - 1, Some(r.line as i64 - 1)).to_vec();
    let at = at_index(lines.len(), r.line - 1.0).map(|i| lines[i].clone()).unwrap_or_default();
    parts.push(slice(&at, 0, Some(r.column.max(0.0) as i64)).to_vec());
    let before = join_nl(&parts);
    let pattern = format!(r"(?:^|[^\w.])\(?{}\)?\s*=>", escape_re(receiver));
    test(&rx(&pattern, ""), &before)
}

/// `isCsharpExtensionMethod(method, context)`: its first parameter is written `this T x`.
fn is_csharp_extension_method(method: &Node, ctx: &dyn Context) -> bool {
    if method.language != "csharp" {
        return false;
    }
    let source = csharp_declaration_source(method, ctx);
    let list = rx(&format!(r"\b{}\s*(?:<[^()]*>\s*)?\(", escape_re(&method.name)), "");
    let Some(m) = exec(&list, &source) else {
        return false;
    };
    let (_, end) = m.get(0).unwrap();
    let this_parameter = rx(r"(?:(?:ref|in|scoped|readonly)\s+)*this\s", "y");
    let mut last = csharp_past_attributes(&source, end);
    this_parameter.test(&JsText::from_units(&source), &mut last)
}

/// `csharpDeclarationSource(node, context)`: a C# declaration's source from past its attributes.
fn csharp_declaration_source(node: &Node, ctx: &dyn Context) -> U {
    let lines = file_lines_or_empty(ctx, &node.file_path);
    let source = join_nl(slice_vec(&lines, node.start_line as i64 - 1, Some(node.end_line as i64)));
    slice(&source, csharp_past_attributes(&source, 0) as i64, None).to_vec()
}

/// `csharpPastAttributes(text, from)`: where `text` goes on past the C# attribute lists opened at `from`.
pub fn csharp_past_attributes(text: &[u16], from: usize) -> usize {
    let trivia = rx(r"(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*)*", "y");
    let piece = rx(r#"@"(?:[^"]|"")*"|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[[\]]"#, "g");
    let text_js = JsText::from_units(text);
    let mut at = from;
    loop {
        let mut last = at;
        trivia.test(&text_js, &mut last);
        at = last;
        if text.get(at) != Some(&(b'[' as u16)) {
            return at;
        }
        let mut last_piece = at;
        let mut depth: i64 = 0;
        // `do { piece = exec(text) } while (piece && depth > 0)`, then `if (!piece) return at`.
        let mut piece_found;
        loop {
            let m = piece.exec(&text_js, &mut last_piece);
            piece_found = m.is_some();
            if let Some(m) = &m {
                let (a, b) = m.get(0).unwrap();
                if b - a == 1 && text[a] == b'[' as u16 {
                    depth += 1;
                } else if b - a == 1 && text[a] == b']' as u16 {
                    depth -= 1;
                }
            }
            if !(piece_found && depth > 0) {
                break;
            }
        }
        if !piece_found {
            return at;
        }
        at = last_piece;
    }
}

/// `isPythonImportStatementModule(ref, context)`: the reference is a module written in an `import`.
pub fn is_python_import_statement_module(r: &Ref, ctx: &dyn Context) -> bool {
    if r.language != "python" || r.reference_kind != "imports" {
        return false;
    }
    let Some(lines) = file_lines(ctx, &r.file_path) else {
        return false;
    };
    let Some(index) = at_index(lines.len(), r.line - 1.0) else {
        return false;
    };
    let mut before = slice(&lines[index], 0, Some(r.column as i64)).to_vec();
    // `import os, \` continues the statement on the next line.
    let mut above = r.line - 2.0;
    let continuation = rx(r"\\\s*$", "");
    while above >= 0.0 && above >= r.line - 4.0 {
        let Some(i) = at_index(lines.len(), above) else {
            break;
        };
        if !test(&continuation, &lines[i]) {
            break;
        }
        let mut joined = replace_first_with(&lines[i], &continuation, &w(" "));
        joined.extend_from_slice(&before);
        before = joined;
        above -= 1.0;
    }
    // The statement starts the line, or follows `;` or a compound statement's `:`.
    test(&rx(r"(?:^|[;:])\s*import\s+(?:[\w.]+(?:\s+as\s+\w+)?\s*,\s*)*$", ""), &before)
}

/// `t.replace(re, replacement)` for a pattern: its first match replaced.
fn replace_first_with(t: &[u16], re: &JsRegex, replacement: &[u16]) -> U {
    match exec(re, t) {
        Some(m) => {
            let (a, b) = m.get(0).unwrap();
            let mut out = t[..a].to_vec();
            out.extend_from_slice(replacement);
            out.extend_from_slice(&t[b..]);
            out
        }
        None => t.to_vec(),
    }
}

// ---------------------------------------------------------------------------
// Go: the package clause, the build constraints of a file, and a call's twin definition.

/// `goPackageDir(filePath)`: the directory of a Go file, which is its package.
fn go_package_dir(file: &str) -> U {
    let p: U = w(&file.replace('\\', "/"));
    posix::dirname(&p)
}

/// `goPackageClause(filePath, context)`: the name a Go file's `package` clause gives its package.
fn go_package_clause(file: &str, ctx: &dyn Context) -> Option<U> {
    let lines = file_lines_or_empty(ctx, file);
    let package = rx(r"^\s*package\s+([A-Za-z_]\w*)", "");
    let mut comment = false;
    for line in slice_vec(&lines, 0, Some(500)) {
        if comment {
            if contains(line, &w("*/")) {
                comment = false;
            }
            continue;
        }
        if test(&rx(r"^\s*\/\*", ""), line) && !contains(line, &w("*/")) {
            comment = true;
            continue;
        }
        if let Some(m) = exec(&package, line) {
            return group(line, &m, 1);
        }
    }
    None
}

/// `GoBuildTarget`: the operating system and architecture a build is read for.
#[derive(Clone, Debug, PartialEq)]
pub struct GoTarget {
    pub goos: String,
    pub goarch: String,
}

/// A build constraint: a test of a target.
pub type GoConstraint = Rc<dyn Fn(&GoTarget) -> bool>;

/// `GO_KNOWN_OS`, `GO_KNOWN_ARCH`, `GO_UNIX_OS` (name-matcher.ts).
const GO_KNOWN_OS: &[&str] = &[
    "aix", "android", "darwin", "dragonfly", "freebsd", "hurd", "illumos", "ios", "js", "linux", "nacl", "netbsd", "openbsd", "plan9", "solaris",
    "wasip1", "windows", "zos",
];
const GO_KNOWN_ARCH: &[&str] = &[
    "386", "amd64", "amd64p32", "arm", "armbe", "arm64", "arm64be", "loong64", "mips", "mipsle", "mips64", "mips64le", "mips64p32", "mips64p32le",
    "ppc", "ppc64", "ppc64le", "riscv", "riscv64", "s390", "s390x", "sparc", "sparc64", "wasm",
];
const GO_UNIX_OS: &[&str] = &["aix", "android", "darwin", "dragonfly", "freebsd", "hurd", "illumos", "ios", "linux", "netbsd", "openbsd", "solaris"];

/// `GO_BUILD_TARGETS`: the targets a Go name with build-constrained twins is read for, the most typical first.
fn go_build_targets() -> Vec<GoTarget> {
    let usual = |goos: &str| -> &'static str {
        match goos {
            "js" | "wasip1" => "wasm",
            "ios" | "android" => "arm64",
            "aix" => "ppc64",
            "zos" => "s390x",
            "hurd" => "386",
            _ => "amd64",
        }
    };
    let mut targets: Vec<GoTarget> = [("linux", "amd64"), ("darwin", "arm64"), ("windows", "amd64"), ("linux", "arm64"), ("darwin", "amd64"), ("freebsd", "amd64")]
        .iter()
        .map(|(o, a)| GoTarget { goos: o.to_string(), goarch: a.to_string() })
        .collect();
    let mut add = |goos: &str, goarch: &str| {
        if !targets.iter().any(|t| t.goos == goos && t.goarch == goarch) {
            targets.push(GoTarget { goos: goos.to_string(), goarch: goarch.to_string() });
        }
    };
    for goos in GO_KNOWN_OS {
        add(goos, usual(goos));
    }
    for goarch in GO_KNOWN_ARCH {
        add("linux", goarch);
    }
    targets
}

/// `goBuildTagHolds(tag, target)`: whether a build tag holds for a target, as the go command sets them.
fn go_build_tag_holds(tag: &str, t: &GoTarget) -> bool {
    if tag == t.goos || tag == t.goarch {
        return true;
    }
    match tag {
        "unix" => GO_UNIX_OS.contains(&t.goos.as_str()),
        "linux" => t.goos == "android",
        "darwin" => t.goos == "ios",
        "solaris" => t.goos == "illumos",
        "gc" => true,
        "cgo" => t.goos != "js" && t.goos != "wasip1",
        _ => tag.strip_prefix("go1.").is_some_and(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit())),
    }
}

/// `[A-Za-z0-9_.]+` as a whole.
fn is_tag_word(t: &str) -> bool {
    !t.is_empty() && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'.')
}

/// The tokens `goParseBuildExpr` reads: `&&|\|\||[()!]|[A-Za-z0-9_.]+|\S` over the text, white space skipped.
fn go_build_tokens(t: &[u16]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < t.len() {
        let c = t[i];
        if jstext::is_space(c) {
            i += 1;
        } else if i + 1 < t.len() && ((c == b'&' as u16 && t[i + 1] == b'&' as u16) || (c == b'|' as u16 && t[i + 1] == b'|' as u16)) {
            out.push(String::from_utf16_lossy(&t[i..i + 2]));
            i += 2;
        } else if c < 128 && (b"()!".contains(&(c as u8)) || (c as u8).is_ascii_alphanumeric() || c == b'_' as u16 || c == b'.' as u16) {
            let mut j = i;
            if b"()!".contains(&(c as u8)) {
                j += 1;
            } else {
                while j < t.len() && t[j] < 128 && ((t[j] as u8).is_ascii_alphanumeric() || t[j] == b'_' as u16 || t[j] == b'.' as u16) {
                    j += 1;
                }
            }
            out.push(String::from_utf16_lossy(&t[i..j]));
            i = j;
        } else {
            out.push(String::from_utf16_lossy(&t[i..i + 1]));
            i += 1;
        }
    }
    out
}

/// The recursive reader of `goParseBuildExpr` (its `or`, `and` and `not`, with the same index).
struct BuildParser {
    tokens: Vec<String>,
    i: usize,
}

impl BuildParser {
    fn token(&self, at: usize) -> Option<&str> {
        self.tokens.get(at).map(|s| s.as_str())
    }

    fn or(&mut self) -> Option<GoConstraint> {
        let mut left = self.and()?;
        while self.token(self.i) == Some("||") {
            self.i += 1;
            let a = left.clone();
            let b = self.and()?;
            left = Rc::new(move |t: &GoTarget| a(t) || b(t));
        }
        Some(left)
    }

    fn and(&mut self) -> Option<GoConstraint> {
        let mut left = self.not()?;
        while self.token(self.i) == Some("&&") {
            self.i += 1;
            let a = left.clone();
            let b = self.not()?;
            left = Rc::new(move |t: &GoTarget| a(t) && b(t));
        }
        Some(left)
    }

    fn not(&mut self) -> Option<GoConstraint> {
        let tok = self.token(self.i).map(|s| s.to_string());
        self.i += 1;
        match tok.as_deref() {
            Some("!") => {
                let inner = self.not()?;
                Some(Rc::new(move |t: &GoTarget| !inner(t)))
            }
            Some("(") => {
                let inner = self.or();
                let close = self.token(self.i) == Some(")");
                self.i += 1;
                if close {
                    inner
                } else {
                    None
                }
            }
            Some(tag) if is_tag_word(tag) => {
                let tag = tag.to_string();
                Some(Rc::new(move |t: &GoTarget| go_build_tag_holds(&tag, t)))
            }
            _ => None,
        }
    }
}

/// `goParseBuildExpr(text)`: a `//go:build` expression as a test of a target, or null when unreadable.
fn go_parse_build_expr(text: &[u16]) -> Option<GoConstraint> {
    let mut p = BuildParser { tokens: go_build_tokens(text), i: 0 };
    let expr = p.or();
    match expr {
        Some(e) if p.i == p.tokens.len() => Some(e),
        _ => None,
    }
}

/// `goParsePlusBuild(text)`: a legacy `// +build` line's options as a test of a target, or null.
fn go_parse_plus_build(text: &[u16]) -> Option<GoConstraint> {
    let trimmed = trim(text);
    // `.split(/\s+/).filter(Boolean)`
    let mut options: Vec<Vec<(bool, String)>> = Vec::new();
    let mut words: Vec<U> = Vec::new();
    let mut cur: U = Vec::new();
    for &c in trimmed {
        if jstext::is_space(c) {
            if !cur.is_empty() {
                words.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(c);
        }
    }
    if !cur.is_empty() {
        words.push(cur);
    }
    for word in &words {
        let mut terms = Vec::new();
        for term in String::from_utf16_lossy(word).split(',') {
            let neg = term.starts_with('!');
            let tag = if neg { &term[1..] } else { term };
            if !is_tag_word(tag) {
                return None;
            }
            terms.push((neg, tag.to_string()));
        }
        options.push(terms);
    }
    if options.is_empty() {
        return None;
    }
    Some(Rc::new(move |t: &GoTarget| {
        options.iter().any(|terms| terms.iter().all(|(neg, tag)| go_build_tag_holds(tag, t) != *neg))
    }))
}

/// `goFileConstraint(filePath, context)`: the targets a Go file builds for, from its name's suffix and its
/// `//go:build` (or legacy `// +build`) lines; null for a file that builds everywhere or is unreadable.
pub fn go_file_constraint(file: &str, ctx: &dyn Context) -> Option<GoConstraint> {
    let mut parts: Vec<GoConstraint> = Vec::new();
    // go/build ignores what comes before the name's first `_`, so `linux.go` names no system.
    let slashed = w(&file.replace('\\', "/"));
    let base_units = posix::basename(&slashed, None);
    let base_units: U = match exec(&rx(r"\..*$", ""), &base_units) {
        Some(m) => base_units[..m.get(0).unwrap().0].to_vec(),
        None => base_units,
    };
    let base = String::from_utf16_lossy(&base_units);
    let mut suffix: Vec<String> = match base.find('_') {
        Some(p) => base[p + 1..].split('_').map(|s| s.to_string()).collect(),
        None => Vec::new(),
    };
    if suffix.last().is_some_and(|s| s == "test") {
        suffix.pop();
    }
    let last = suffix.last().cloned();
    let prev = if suffix.len() >= 2 { Some(suffix[suffix.len() - 2].clone()) } else { None };
    match (&prev, &last) {
        (Some(p), Some(l)) if GO_KNOWN_OS.contains(&p.as_str()) && GO_KNOWN_ARCH.contains(&l.as_str()) => {
            let (p, l) = (p.clone(), l.clone());
            parts.push(Rc::new(move |t: &GoTarget| go_build_tag_holds(&p, t) && go_build_tag_holds(&l, t)));
        }
        (_, Some(l)) if GO_KNOWN_OS.contains(&l.as_str()) || GO_KNOWN_ARCH.contains(&l.as_str()) => {
            let l = l.clone();
            parts.push(Rc::new(move |t: &GoTarget| go_build_tag_holds(&l, t)));
        }
        _ => {}
    }
    // The constraint comes before the package clause, after only blank lines and line comments.
    let lines = file_lines_or_empty(ctx, file);
    let go_build = rx(r"^\/\/go:build\s+(.*)$", "");
    let plus_build = rx(r"^\/\/\s*\+build\s+(.*)$", "");
    let mut go: Option<U> = None;
    let mut plus: Vec<U> = Vec::new();
    for line in slice_vec(&lines, 0, Some(200)) {
        let raw: &[u16] = if line.first() == Some(&0xfeff) { &line[1..] } else { line };
        let text = trim(raw);
        if text.is_empty() {
            continue;
        }
        if !text.starts_with(&[b'/' as u16, b'/' as u16]) {
            break;
        }
        if go.is_none() {
            if let Some(m) = exec(&go_build, text) {
                go = group(text, &m, 1);
            }
        }
        if let Some(m) = exec(&plus_build, text) {
            if let Some(g) = group(text, &m, 1) {
                plus.push(g);
            }
        }
    }
    let header: Vec<Option<GoConstraint>> = match &go {
        Some(g) => vec![go_parse_build_expr(g)],
        None => plus.iter().map(|p| go_parse_plus_build(p)).collect(),
    };
    let mut readable = true;
    for c in header {
        match c {
            Some(c) => parts.push(c),
            None => readable = false,
        }
    }
    if !readable || parts.is_empty() {
        None
    } else {
        Some(Rc::new(move |t: &GoTarget| parts.iter().all(|c| c(t))))
    }
}

/// `preferGoBuildTwin(result, ref, context)` on the result's target: the definition Go builds, of a
/// name its package defines more than once for different targets. Returns the target the result keeps
/// (its own id when it stays).
pub fn prefer_go_build_twin(result: Option<&str>, r: &Ref, ctx: &dyn Context) -> Option<String> {
    let result = result?;
    if r.language != "go" {
        return Some(result.to_string());
    }
    let target = match ctx.get_node_by_id(result) {
        Some(Some(t)) => t,
        _ => return Some(result.to_string()),
    };
    if target.language != "go" || go_file_constraint(&target.file_path, ctx).is_none() {
        return Some(result.to_string());
    }
    let dir = go_package_dir(&target.file_path);
    let clause = go_package_clause(&target.file_path, ctx);
    let twins: Vec<Rc<Node>> = ctx
        .get_nodes_by_name(&target.name)
        .iter()
        .filter(|n| {
            n.language == "go"
                && n.kind == target.kind
                && n.qualified_name == target.qualified_name
                && go_package_dir(&n.file_path) == dir
                && go_package_clause(&n.file_path, ctx) == clause
        })
        .cloned()
        .collect();
    if twins.len() < 2 {
        return Some(result.to_string());
    }
    let own = go_file_constraint(&r.file_path, ctx);
    for t in go_build_targets() {
        if let Some(own) = &own {
            if !own(&t) {
                continue;
            }
        }
        let built: Vec<Rc<Node>> = twins
            .iter()
            .filter(|n| go_file_constraint(&n.file_path, ctx).map(|c| c(&t)).unwrap_or(true))
            .cloned()
            .collect();
        if built.len() == 1 {
            return Some(if built[0].id == target.id { result.to_string() } else { built[0].id.clone() });
        }
        if built.len() > 1 {
            return Some(result.to_string());
        }
    }
    Some(result.to_string())
}

// ---------------------------------------------------------------------------
// Rust's receiver chains, Ruby's method kinds, JavaScript's member calls, the external types.

/// `RUST_CHAINED_CALL`.
const RUST_CHAINED_CALL: &str = r"^(self|[A-Za-z_]\w*)((?:\.(?:[A-Za-z_]\w*(?:\(\))?|\d+))+)\.([A-Za-z_]\w*)$";

/// `rustChainedCallByName(ref)`: the call a Rust call kept with its receiver chain, as the call by its
/// method's name, with the chain (root first) the reference's memo held in the reference.
pub fn rust_chained_call_by_name(r: &Ref) -> Option<(Ref, Vec<String>)> {
    if r.language != "rust" || r.reference_kind != "calls" {
        return None;
    }
    let m = exec(&rx(RUST_CHAINED_CALL, ""), &w(&r.reference_name))?;
    let text = w(&r.reference_name);
    let root = String::from_utf16_lossy(&group(&text, &m, 1)?);
    let chain = String::from_utf16_lossy(&group(&text, &m, 2)?);
    let method = String::from_utf16_lossy(&group(&text, &m, 3)?);
    let links: Vec<String> = chain[1..].split('.').map(|s| s.to_string()).collect();
    if root == "self" && links.len() == 1 && is_plain_identifier_str(&links[0]) {
        return None;
    }
    let mut by_name = r.clone();
    by_name.reference_name = method;
    let mut full = vec![root];
    full.extend(links);
    Some((by_name, full))
}

/// `rubyMethodsOfKindFirst(methods, kind)`: the methods of the kind first, in their own order.
pub fn ruby_methods_of_kind_first(methods: &[Rc<Node>], kind: Option<&str>) -> Vec<Rc<Node>> {
    let Some(kind) = kind.filter(|_| methods.len() >= 2) else {
        return methods.to_vec();
    };
    // Crystal's `def self.x` and `def x` are split as Ruby's are.
    let fits = |m: &Node| (m.language == "ruby" || m.language == "crystal") && ((m.is_static == Some(true)) == (kind == "class"));
    let first: Vec<Rc<Node>> = methods.iter().filter(|m| fits(m)).cloned().collect();
    if first.is_empty() || first.len() == methods.len() {
        return methods.to_vec();
    }
    let mut out = first;
    out.extend(methods.iter().filter(|m| !fits(m)).cloned());
    out
}

/// `isUnresolvedJsMemberCall(ref)`: a qualified call the untyped chain of JavaScript and TypeScript
/// leaves unresolved (`api.groupReports.getAll()`), not `this.` or `window.`.
pub fn is_unresolved_js_member_call(r: &Ref) -> bool {
    let name = w(&r.reference_name);
    r.reference_kind == "calls"
        && matches!(r.language.as_str(), "typescript" | "tsx" | "javascript" | "jsx")
        && !test(&rx(r"^(?:this|window)\.", ""), &name)
        && test(&rx(r"^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*){2,}$", ""), &name)
}

/// `namesExternalType(receiver, language)`: a capitalised receiver that names a type from outside the project.
pub fn names_external_type(receiver: &str, language: &str) -> bool {
    if !test(&rx(r"^[A-Z][A-Za-z0-9_]*$", ""), &w(receiver)) {
        return false;
    }
    if language == "pascal" {
        return test(&rx(r"^(?:[TEI][A-Z]\w*|Exception)$", ""), &w(receiver));
    }
    if language == "rust" {
        return receiver != "Self" && receiver.bytes().any(|b| b.is_ascii_lowercase());
    }
    !["go", "c", "cpp", "cuda", "metal"].contains(&language)
}

/// `flatWord(w)`: a name's letters and digits, lowercased, a trailing number dropped.
pub fn flat_word(word: &str) -> String {
    let kept: String = word.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    let trimmed = kept.trim_end_matches(|c: char| c.is_ascii_digit());
    trimmed.to_ascii_lowercase()
}

/// `pathProximityFromDirs(dir1, filePath2)`: 15 points per leading directory the two share, at most 80.
pub fn path_proximity_from_dirs(dir1: &[String], file2: &str) -> i64 {
    let mut dir2: Vec<&str> = file2.split('/').collect();
    dir2.pop();
    let limit = dir1.len().min(dir2.len());
    let mut shared = 0;
    for i in 0..limit {
        if dir1[i] == dir2[i] {
            shared += 1;
        } else {
            break;
        }
    }
    (shared * 15).min(80)
}

/// `computePathProximity(filePath1, filePath2)`.
pub fn compute_path_proximity(file1: &str, file2: &str) -> i64 {
    let mut dir1: Vec<String> = file1.split('/').map(|s| s.to_string()).collect();
    dir1.pop();
    path_proximity_from_dirs(&dir1, file2)
}

/// `sharedDirDepth(filePath1, filePath2)`: the leading directory segments two paths share.
pub fn shared_dir_depth(file1: &str, file2: &str) -> usize {
    let mut a: Vec<&str> = file1.split('/').collect();
    let mut b: Vec<&str> = file2.split('/').collect();
    a.pop();
    b.pop();
    let mut shared = 0;
    while shared < a.len() && shared < b.len() && a[shared] == b[shared] {
        shared += 1;
    }
    shared
}

/// `closestCopy(ref, candidates)`: when every candidate is a copy of one symbol, the copy sharing the
/// longest directory prefix with the reference; null when none is uniquely closest.
pub fn closest_copy(r: &Ref, candidates: &[Rc<Node>]) -> Option<Rc<Node>> {
    if candidates.len() < 2 {
        return None;
    }
    let first = &candidates[0];
    let base = posix::basename(&w(&first.file_path), None);
    let mut best: Option<Rc<Node>> = None;
    let mut best_depth: i64 = -1;
    let mut unique = false;
    for c in candidates {
        if c.qualified_name != first.qualified_name || c.kind != first.kind || posix::basename(&w(&c.file_path), None) != base {
            return None;
        }
        let depth = shared_dir_depth(&r.file_path, &c.file_path) as i64;
        if depth > best_depth {
            best_depth = depth;
            best = Some(c.clone());
            unique = true;
        } else if depth == best_depth {
            unique = false;
        }
    }
    if unique {
        best
    } else {
        None
    }
}

/// `isDecisiveSameFileMatch(best, ref, candidates, context)`: the definition in the call site's own file
/// is the one the call means, so the edge keeps its same-file confidence.
pub fn is_decisive_same_file_match(best: &Node, r: &Ref, candidates: &[Rc<Node>], ctx: &dyn Context) -> bool {
    if best.file_path != r.file_path || best.id == r.from_node_id {
        return false;
    }
    if candidates.iter().any(|c| c.id != best.id && c.file_path == r.file_path) {
        return false;
    }
    let sep = match best.qualified_name.rfind("::") {
        Some(s) if s > 0 => s,
        _ => return best.kind != "method",
    };
    let owner = &best.qualified_name[..sep];
    if best.kind != "method" {
        let owner_name = last_qualified_segment(owner);
        let in_file: Nodes = match (ctx.has(Member::GetNodesInFileNamed), ctx.get_nodes_in_file_named(&best.file_path, owner_name)) {
            (true, Some(list)) => list,
            _ => ctx.get_nodes_in_file(&best.file_path),
        };
        let declared: Vec<Rc<Node>> = in_file.iter().filter(|n| n.qualified_name == owner).cloned().collect();
        if declared.iter().all(|n| n.kind == "function" || n.kind == "method") {
            return true;
        }
    }
    match ctx.get_node_by_id(&r.from_node_id) {
        Some(Some(from)) => from.qualified_name == owner || from.qualified_name.starts_with(&format!("{owner}::")),
        _ => false,
    }
}

/// `isReceiverLessSolidityCall(ref, context)`: a Solidity call written with no receiver.
pub fn is_receiver_less_solidity_call(r: &Ref, ctx: &dyn Context) -> bool {
    if r.language != "solidity" || r.reference_kind != "calls" || !is_plain_identifier_str(&r.reference_name) {
        return false;
    }
    let Some(line) = file_line_at(ctx, &r.file_path, r.line) else {
        return false;
    };
    if line.is_empty() {
        return false;
    }
    let pattern = format!(r"(?<![\w$]){}\s*\(", r.reference_name);
    match exec(&rx(&pattern, ""), &line) {
        Some(m) => {
            let at = m.get(0).unwrap().0;
            !test(&rx(r"\.\s*$", ""), slice(&line, 0, Some(at as i64)))
        }
        None => false,
    }
}

// ---------------------------------------------------------------------------
// The debug step: each function alone, on a JSON case (`json:nmCoreB`, `arg` the function's name).
// A case is an object: "data" (a DataContext's JSON, see data_context.rs), "ref", "node", "nodes"
// (a list of nodes), "text", "text2", "list". Each function reads the ones it names, and answers its
// value as JSON: booleans, strings, numbers, node ids, or null.

use super::data_context::{node_from_json, ref_from_json};

fn jstr(s: &str) -> String {
    json_units(&w(s))
}

fn jbool(b: bool) -> String {
    if b {
        "true".into()
    } else {
        "false".into()
    }
}

fn jopt_str(s: Option<&str>) -> String {
    s.map(jstr).unwrap_or_else(|| "null".into())
}

fn jlist(items: impl IntoIterator<Item = String>) -> String {
    let v: Vec<String> = items.into_iter().collect();
    format!("[{}]", v.join(","))
}

fn ids(nodes: &[Rc<Node>]) -> String {
    jlist(nodes.iter().map(|n| jstr(&n.id)))
}

fn field<'a>(j: &'a Json, key: &str) -> Result<&'a Json, String> {
    j.get(key).ok_or_else(|| format!("no {key} in the case"))
}

fn text_field(j: &Json, key: &str) -> Result<String, String> {
    field(j, key)?.as_str().map(|s| s.to_string()).ok_or_else(|| format!("{key} is not a string"))
}

/// `text`, `null` when the key is absent or null.
fn opt_text(j: &Json, key: &str) -> Option<String> {
    match j.get(key) {
        None | Some(Json::Null) => None,
        Some(v) => v.as_str().map(|s| s.to_string()),
    }
}

fn node_field(j: &Json, key: &str) -> Result<Node, String> {
    node_from_json(field(j, key)?, 0)
}

fn nodes_field(j: &Json, key: &str) -> Result<Vec<Rc<Node>>, String> {
    let list = field(j, key)?.as_arr().ok_or_else(|| format!("{key} is not a list"))?;
    list.iter().enumerate().map(|(i, n)| node_from_json(n, i as u32).map(Rc::new)).collect()
}

fn ref_field(j: &Json) -> Result<Ref, String> {
    ref_from_json(field(j, "ref")?)
}

fn data_field(j: &Json) -> Result<DataContext, String> {
    match j.get("data") {
        Some(d) => DataContext::from_json(d),
        None => DataContext::from_json(&json::parse("{}")?),
    }
}

/// The patterns of a case's `list`: `[source, flags]` pairs.
fn pattern_list(j: &Json) -> Result<Vec<(String, String)>, String> {
    let list = field(j, "list")?.as_arr().ok_or("list is not a list")?;
    list.iter()
        .map(|p| {
            let pair = p.as_arr().ok_or("a pattern is not a pair")?;
            Ok((pair[0].as_str().ok_or("no source")?.to_string(), pair[1].as_str().ok_or("no flags")?.to_string()))
        })
        .collect()
}

fn run_function(arg: &str, j: &Json) -> Result<String, String> {
    let ctx_owned;
    let ctx: &dyn Context = {
        ctx_owned = data_field(j)?;
        &ctx_owned
    };
    Ok(match arg {
        "isDartChainLink" => jbool(is_dart_chain_link(&ref_field(j)?, ctx)),
        "isDartMemberRead" => jbool(is_dart_member_read(&ref_field(j)?)),
        "isDartAnnotation" => jbool(is_dart_annotation(&ref_field(j)?)),
        "isUnnamedTestDouble" => jbool(is_unnamed_test_double(&node_field(j, "node")?, &text_field(j, "text")?, &ref_field(j)?, ctx)),
        "receiverLink" => jstr(&receiver_link(&text_field(j, "text")?)),
        "stdMethodNames" => match std_method_names(&text_field(j, "text")?) {
            Some(list) => jlist(list.iter().map(|s| jstr(s))),
            None => "null".into(),
        },
        "isStdMethodName" => jbool(is_std_method_name(&text_field(j, "text")?, &text_field(j, "text2")?)),
        "dartExtensionDecl" => match dart_extension_decl(&node_field(j, "node")?, ctx) {
            None => "null".into(),
            Some(named) => format!("{{\"named\":{}}}", jbool(named)),
        },
        "isDartUnnamedExtensionMember" => jbool(is_dart_unnamed_extension_member(&node_field(j, "node")?, ctx)),
        "isKotlinNumberBitwise" => jbool(is_kotlin_number_bitwise(&node_field(j, "node")?, &ref_field(j)?)),
        "isVbScopedCall" => jbool(is_vb_scoped_call(&ref_field(j)?, opt_text(j, "text").as_deref(), ctx)),
        "isVbUnqualifiedName" => jbool(is_vb_unqualified_name(&ref_field(j)?, opt_text(j, "text").as_deref(), ctx)),
        "hasNoReceiverOnLine" => jbool(has_no_receiver_on_line(&ref_field(j)?, ctx)),
        "phpSelfReceiver" => jopt_str(php_self_receiver(&ref_field(j)?, ctx)),
        "rustNameSets" => {
            let list = field(j, "list")?.as_arr().ok_or("list is not a list")?;
            let mut pairs: Vec<(String, String)> = Vec::new();
            for p in list {
                let pair = p.as_arr().ok_or("a pair is not a list")?;
                pairs.push((pair[0].as_str().ok_or("no type")?.to_string(), pair[1].as_str().ok_or("no names")?.to_string()));
            }
            jlist(rust_name_sets(&pairs).into_iter().map(|(ty, names)| format!("[{},{}]", jstr(&ty), jlist(names.iter().map(|n| jstr(n))))))
        }
        "withoutImportNodes" => ids(&without_import_nodes(&nodes_field(j, "nodes")?)),
        "callableNodes" => ids(&callable_nodes(&nodes_field(j, "nodes")?)),
        "endsAtScopeBoundary" => jbool(ends_at_scope_boundary(&text_field(j, "text")?, &text_field(j, "text2")?)),
        "isMethodOwnerKind" => jbool(is_method_owner_kind(&node_field(j, "node")?)),
        "lastQualifiedSegment" => jstr(last_qualified_segment(&text_field(j, "text")?)),
        "isPathHolder" => jbool(is_path_holder(&node_field(j, "node")?)),
        "literalPlaceOf" => match literal_place_of(&node_field(j, "node")?, ctx) {
            None => "null".into(),
            Some(place) => {
                let block = match place.block {
                    None => "null".into(),
                    Some((a, b)) => format!("[{a},{b}]"),
                };
                format!("{{\"holder\":{},\"block\":{}}}", jstr(&place.holder.id), block)
            }
        },
        "objectLiteralOwnerOf" => match object_literal_owner_of(&node_field(j, "node")?, ctx) {
            None => "null".into(),
            Some(n) => jstr(&n.id),
        },
        "cppSpecializationPool" => ids(&cpp_specialization_pool(&nodes_field(j, "nodes")?, &ref_field(j)?, ctx)),
        "cppQualifierSpecializationPool" => ids(&cpp_qualifier_specialization_pool(&nodes_field(j, "nodes")?, &ref_field(j)?, ctx)),
        "isUndeclaredTypeName" => jbool(is_undeclared_type_name(&text_field(j, "text")?, &ref_field(j)?, ctx)),
        "getInferScanStates" => {
            let first = get_infer_scan_states(ctx);
            let second = get_infer_scan_states(ctx);
            let size = first.borrow().len();
            format!("{{\"size\":{},\"same\":{}}}", size, jbool(Rc::ptr_eq(&first, &second)))
        }
        "memoPatterns" => {
            let key = text_field(j, "text")?;
            let list = pattern_list(j)?;
            let build = || list.iter().map(|(s, f)| Rc::new(JsRegex::new(s, f).expect("a listed pattern compiles"))).collect::<Vec<_>>();
            let first = memo_patterns(&key, build);
            let second = memo_patterns(&key, || Vec::new());
            let sources = |ps: &Patterns| jlist(ps.iter().map(|p| format!("[{},{}]", jstr(p.source()), jstr(p.flags_str()))));
            format!("{{\"first\":{},\"second\":{}}}", sources(&first), sources(&second))
        }
        "anyReceiverPatterns" => {
            let key = text_field(j, "text")?;
            let list = pattern_list(j)?;
            let out = any_receiver_patterns(&key, &list);
            jlist(out.iter().map(|p| format!("[{},{}]", jstr(p.source()), jstr(p.flags_str()))))
        }
        "enclosingScopeStartLine" => enclosing_scope_start_line(&ref_field(j)?, ctx).to_string(),
        "latestAround" => {
            let around = latest_around(&nodes_field(j, "nodes")?);
            jlist(around.iter().map(|n| match n {
                None => "null".into(),
                Some(n) => jstr(&n.id),
            }))
        }
        "isForeignReceiverSelfLoop" => jbool(is_foreign_receiver_self_loop(&node_field(j, "node")?, &text_field(j, "text")?, &ref_field(j)?, ctx)),
        "isPythonImportStatementModule" => jbool(is_python_import_statement_module(&ref_field(j)?, ctx)),
        "preferGoBuildTwin" => jopt_str(prefer_go_build_twin(opt_text(j, "text").as_deref(), &ref_field(j)?, ctx).as_deref()),
        "rustChainedCallByName" => match rust_chained_call_by_name(&ref_field(j)?) {
            None => "null".into(),
            Some((by_name, chain)) => format!(
                "{{\"name\":{},\"chain\":{}}}",
                jstr(&by_name.reference_name),
                jlist(chain.iter().map(|s| jstr(s)))
            ),
        },
        "rubyMethodsOfKindFirst" => ids(&ruby_methods_of_kind_first(&nodes_field(j, "nodes")?, opt_text(j, "text").as_deref())),
        "isUnresolvedJsMemberCall" => jbool(is_unresolved_js_member_call(&ref_field(j)?)),
        "namesExternalType" => jbool(names_external_type(&text_field(j, "text")?, &text_field(j, "text2")?)),
        "flatWord" => jstr(&flat_word(&text_field(j, "text")?)),
        "splitCamelCase" => jlist(split_camel_case(&w(&text_field(j, "text")?)).iter().map(|p| json_units(p))),
        "pathProximityFromDirs" => {
            let dirs: Vec<String> = field(j, "list")?.as_arr().ok_or("list is not a list")?.iter().map(|v| v.as_str().unwrap_or("").to_string()).collect();
            path_proximity_from_dirs(&dirs, &text_field(j, "text")?).to_string()
        }
        "computePathProximity" => compute_path_proximity(&text_field(j, "text")?, &text_field(j, "text2")?).to_string(),
        "isDecisiveSameFileMatch" => {
            let candidates = nodes_field(j, "nodes")?;
            jbool(is_decisive_same_file_match(&node_field(j, "node")?, &ref_field(j)?, &candidates, ctx))
        }
        "sharedDirDepth" => shared_dir_depth(&text_field(j, "text")?, &text_field(j, "text2")?).to_string(),
        "closestCopy" => match closest_copy(&ref_field(j)?, &nodes_field(j, "nodes")?) {
            None => "null".into(),
            Some(n) => jstr(&n.id),
        },
        "isReceiverLessSolidityCall" => jbool(is_receiver_less_solidity_call(&ref_field(j)?, ctx)),
        other => return Err(format!("no function {other}")),
    })
}

fn run_step(name: &str, input: &In, arg: &str) -> Option<Result<String, String>> {
    if name != "nmCoreB" {
        return None;
    }
    let text = match input {
        In::Str(u) => String::from_utf16_lossy(u),
        _ => return Some(Err("a case is a JSON text".into())),
    };
    Some(json::parse(&text).and_then(|j| run_function(arg, &j)))
}

/// The debug step of this module: `json:nmCoreB` runs each case of the list, `nmCoreB` one case.
pub fn debug_step(name: &str, text: &str, arg: &str) -> Option<Result<String, String>> {
    let base = name.strip_prefix("time:").unwrap_or(name);
    let base = base.strip_prefix("json:").unwrap_or(base);
    if base != "nmCoreB" {
        return None;
    }
    steps(name, text, arg, run_step)
}

// ---------------------------------------------------------------------------
// Tests: the units of more than 20 lines, on the inputs the reference answers (each expectation is the
// reference's own answer to the same input, read off scripts/resolve-name-matcher-core-b-written.mjs and the lib).

#[cfg(test)]
mod tests {
    use super::*;
    use crate::resolve::data_context::ref_from_json;

    fn ctx(j: &str) -> DataContext {
        DataContext::from_json(&json::parse(j).unwrap()).unwrap()
    }

    fn r(j: &str) -> Ref {
        ref_from_json(&json::parse(j).unwrap()).unwrap()
    }

    fn n(j: &str) -> Node {
        node_from_json(&json::parse(j).unwrap(), 0).unwrap()
    }

    #[test]
    fn prefer_go_build_twin_takes_the_definition_the_target_builds() {
        let c = ctx(r#"{"files":{"sep_unix.go":"package p\n\n//go:build unix\n\nfunc sep() {}\n","sep_other.go":"package p\n\n//go:build !unix\n\nfunc sep() {}\n","use.go":"package p\nfunc f() { sep() }\n"},
            "nodes":[{"id":"u","kind":"function","name":"sep","qualifiedName":"sep","filePath":"sep_unix.go","language":"go","startLine":5,"endLine":5,"startColumn":0,"endColumn":0},
                     {"id":"o","kind":"function","name":"sep","qualifiedName":"sep","filePath":"sep_other.go","language":"go","startLine":5,"endLine":5,"startColumn":0,"endColumn":0}]}"#);
        let rf = r(r#"{"fromNodeId":"","referenceName":"sep","referenceKind":"calls","line":2,"column":12,"filePath":"use.go","language":"go"}"#);
        assert_eq!(prefer_go_build_twin(Some("o"), &rf, &c), Some("o".to_string()));
        assert_eq!(prefer_go_build_twin(None, &rf, &c), None);
    }

    #[test]
    fn go_file_constraint_reads_the_suffix_and_the_build_line() {
        let c = ctx(r#"{"files":{"a_linux.go":"package p\nfunc g() {}\n","a_windows.go":"package p\nfunc g() {}\n","x.go":"package p\n","c.go":"//go:build linux && !windows\n\npackage p\n","d.go":"//go:build linux && !cgo\n\npackage p\n"}}"#);
        let linux = GoTarget { goos: "linux".into(), goarch: "amd64".into() };
        let windows = GoTarget { goos: "windows".into(), goarch: "amd64".into() };
        assert!(go_file_constraint("a_linux.go", &c).unwrap()(&linux));
        assert!(!go_file_constraint("a_linux.go", &c).unwrap()(&windows));
        assert!(go_file_constraint("x.go", &c).is_none());
        assert!(go_file_constraint("c.go", &c).unwrap()(&linux));
        assert!(!go_file_constraint("c.go", &c).unwrap()(&windows));
        // `cgo` holds on Linux, so `linux && !cgo` never does there (the reference answers so).
        assert!(!go_file_constraint("d.go", &c).unwrap()(&linux));
    }

    #[test]
    fn closest_copy_and_same_file_match_match_the_reference() {
        let c = ctx(r#"{"files":{"x":"a"}}"#);
        let rf = r(r#"{"fromNodeId":"","referenceName":"f","referenceKind":"calls","line":1,"column":0,"filePath":"rc2/flymod/src/a.ts","language":"typescript"}"#);
        let a = Rc::new(n(r#"{"id":"a","kind":"function","name":"f","qualifiedName":"Mod::f","filePath":"rc2/flymod/src/f.ts","language":"typescript","startLine":1,"endLine":1,"startColumn":0,"endColumn":0}"#));
        let b = Rc::new(n(r#"{"id":"b","kind":"function","name":"f","qualifiedName":"Mod::f","filePath":"rcpro2/flymod/src/f.ts","language":"typescript","startLine":1,"endLine":1,"startColumn":0,"endColumn":0}"#));
        assert_eq!(closest_copy(&rf, &[a.clone(), b.clone()]).map(|x| x.id.clone()), Some("a".to_string()));
        let other = Rc::new(n(r#"{"id":"c","kind":"class","name":"f","qualifiedName":"Mod::f","filePath":"rc2/flymod/src/f.ts","language":"typescript","startLine":1,"endLine":1,"startColumn":0,"endColumn":0}"#));
        assert!(closest_copy(&rf, &[a.clone(), other]).is_none());
        let g = ctx(r#"{"files":{"a.ts":"function f() {}\nfunction g() { f(); }\n"},"nodes":[{"id":"f","kind":"function","name":"f","qualifiedName":"f","filePath":"a.ts","language":"typescript","startLine":1,"endLine":1,"startColumn":0,"endColumn":0}]}"#);
        let call = r(r#"{"fromNodeId":"g","referenceName":"f","referenceKind":"calls","line":2,"column":14,"filePath":"a.ts","language":"typescript"}"#);
        let f = n(r#"{"id":"f","kind":"function","name":"f","qualifiedName":"f","filePath":"a.ts","language":"typescript","startLine":1,"endLine":1,"startColumn":0,"endColumn":0}"#);
        assert!(is_decisive_same_file_match(&f, &call, &[Rc::new(f.clone())], &g));
    }

    #[test]
    fn literal_place_and_rust_chain_match_the_reference() {
        let c = ctx(r#"{"files":{"x.js":"const api = {\n  load() {\n    const a = { go() { return 1; } };\n    return a;\n  }\n};\n"},
            "nodes":[{"id":"h","kind":"constant","name":"api","qualifiedName":"api","filePath":"x.js","language":"javascript","startLine":1,"endLine":6,"startColumn":0,"endColumn":0,"signature":"= {"},
                     {"id":"g","kind":"function","name":"go","qualifiedName":"api::go","filePath":"x.js","language":"javascript","startLine":3,"endLine":3,"startColumn":0,"endColumn":0}]}"#);
        let g = n(r#"{"id":"g","kind":"function","name":"go","qualifiedName":"api::go","filePath":"x.js","language":"javascript","startLine":3,"endLine":3,"startColumn":0,"endColumn":0}"#);
        let place = literal_place_of(&g, &c).expect("a place");
        assert_eq!(place.holder.id, "h");
        assert_eq!(place.block, Some((2, 5)));
        let rc = r(r#"{"fromNodeId":"","referenceName":"self.services.store.put","referenceKind":"calls","line":1,"column":0,"filePath":"a.rs","language":"rust"}"#);
        let (by_name, chain) = rust_chained_call_by_name(&rc).expect("a chain");
        assert_eq!(by_name.reference_name, "put");
        assert_eq!(chain, vec!["self".to_string(), "services".to_string(), "store".to_string()]);
        let plain = r(r#"{"fromNodeId":"","referenceName":"self.x","referenceKind":"calls","line":1,"column":0,"filePath":"a.rs","language":"rust"}"#);
        assert!(rust_chained_call_by_name(&plain).is_none());
    }

    #[test]
    fn pattern_memo_drops_the_oldest_key_past_its_cap() {
        let build = || vec![Rc::new(JsRegex::new("a", "").unwrap())];
        let first = memo_patterns("cap-first", build);
        for i in 0..PATTERN_MEMO_CAP {
            memo_patterns(&format!("cap-{i}"), build);
        }
        // The first key was the oldest: it is built again (a new allocation), the newest is kept.
        let again = memo_patterns("cap-first", build);
        assert!(!Rc::ptr_eq(&first, &again));
        let newest = memo_patterns(&format!("cap-{}", PATTERN_MEMO_CAP - 1), || Vec::new());
        assert_eq!(newest.len(), 1);
    }

    #[test]
    fn latest_around_keeps_the_last_of_the_nodes_starting_together() {
        let a = Rc::new(n(r#"{"id":"a","kind":"function","name":"a","qualifiedName":"a","filePath":"x","language":"typescript","startLine":1,"endLine":5,"startColumn":0,"endColumn":0}"#));
        let b = Rc::new(n(r#"{"id":"b","kind":"method","name":"b","qualifiedName":"b","filePath":"x","language":"typescript","startLine":3,"endLine":4,"startColumn":0,"endColumn":0}"#));
        let c = Rc::new(n(r#"{"id":"c","kind":"method","name":"c","qualifiedName":"c","filePath":"x","language":"typescript","startLine":3,"endLine":4,"startColumn":0,"endColumn":0}"#));
        let around = latest_around(&[a, b, c]);
        let ids: Vec<Option<String>> = around.iter().map(|x| x.as_ref().map(|n| n.id.clone())).collect();
        assert_eq!(ids, vec![None, Some("a".into()), Some("a".into()), Some("c".into()), Some("c".into()), Some("a".into()), None]);
    }

    #[test]
    fn path_proximity_scores_match_the_reference() {
        assert_eq!(path_proximity_from_dirs(&["src".to_string(), "lib".to_string()], "src/lib/a.ts"), 30);
        assert_eq!(path_proximity_from_dirs(&["src".to_string()], "src/a.ts"), 15);
        assert_eq!(path_proximity_from_dirs(&[], "a.ts"), 0);
        assert_eq!(path_proximity_from_dirs(&["a", "b", "c", "d", "e", "f", "g"].map(String::from), "a/b/c/d/e/f/g/h.ts"), 80);
    }
}
