//! C++ scopes read from the source's braces, for a file whose parse tree has
//! errors — a port of src/extraction/languages/cpp-brace-scopes.ts (read its
//! header for why). Byte offsets here, UTF-16 code units there; columns go
//! through `col16` so positions match the wasm walker's.
//!
//! Reached for every C++ file whose tree has an error (mod.rs `extract`).
//! Under the `cpp` policy (`Ascii`) such a file is all ASCII, so a byte offset
//! here is the reference's UTF-16 offset; the scan itself is written for any
//! text (a byte-order mark is skipped whole, bytes past ASCII are word
//! characters as UTF-16 units past ASCII are there).

use crate::textutil as util;
use std::collections::{HashMap, HashSet};
use tree_sitter::Parser;
use crate::tree::{Node, Tree};

/// Intervals that nest properly, added in order of their opening offset.
pub struct NestedIntervals<T: Clone> {
    opens: Vec<usize>,
    closes: Vec<usize>,
    parents: Vec<Option<usize>>,
    values: Vec<T>,
}

impl<T: Clone> NestedIntervals<T> {
    pub fn new() -> Self {
        NestedIntervals { opens: Vec::new(), closes: Vec::new(), parents: Vec::new(), values: Vec::new() }
    }

    /// Adds the interval `(open, close)`. One that opens before the last one
    /// added, or crosses one that holds it, is refused (false).
    pub fn add(&mut self, open: usize, close: usize, value: T) -> bool {
        if close <= open || self.opens.last().is_some_and(|&last| open <= last) {
            return false;
        }
        let parent = self.innermost(open);
        if let Some(p) = parent {
            if close >= self.closes[p] {
                return false;
            }
        }
        self.opens.push(open);
        self.closes.push(close);
        self.parents.push(parent);
        self.values.push(value);
        true
    }

    /// The values of the intervals holding `offset` (open < offset < close), outermost first.
    pub fn at(&self, offset: usize) -> Vec<T> {
        let mut out = Vec::new();
        let mut k = self.innermost(offset);
        while let Some(i) = k {
            out.push(self.values[i].clone());
            k = self.parents[i];
        }
        out.reverse();
        out
    }

    /// The innermost interval holding `offset`: the last interval opening
    /// before `offset` or one of the intervals around that one.
    fn innermost(&self, offset: usize) -> Option<usize> {
        let count = self.opens.partition_point(|&o| o < offset);
        let mut k = if count == 0 { None } else { Some(count - 1) };
        while let Some(i) = k {
            if self.closes[i] > offset {
                break;
            }
            k = self.parents[i];
        }
        k
    }
}

#[derive(Clone, Copy)]
struct CastComparison {
    operator: usize,
    condition_open: usize,
    condition_end: usize,
    class_open: usize,
    namespace_open: usize,
}

pub struct BraceScopes {
    cast_comparisons: Vec<CastComparison>,
    /// Ranges skipped by the recovery scan, including directive continuations.
    directives: Vec<std::ops::Range<usize>>,
    closes: HashMap<usize, usize>,
    namespaces: NestedIntervals<String>,
    /// The named namespaces with a close, `(brace, close, name)`, sorted by
    /// brace: what `namespaces` was built from (`namespaceAt`), for the C++
    /// macro-method pass, which reads them at other offsets.
    named_namespaces: Vec<(usize, usize, String)>,
    /// The `{` of every namespace, named or not (`namespaceBraces`).
    namespace_braces: Vec<usize>,
}

impl BraceScopes {
    /// The offset of the `}` that closes the `{` at `open`.
    pub fn close_of(&self, open: usize) -> Option<usize> {
        self.closes.get(&open).copied()
    }

    /// The named namespaces whose braces hold `offset`, outermost first, as written.
    pub fn namespaces_at(&self, offset: usize) -> Vec<String> {
        self.namespaces.at(offset)
    }

    /// Every `{` and the `}` that closes it (`closes`).
    pub fn closes(&self) -> &HashMap<usize, usize> {
        &self.closes
    }

    /// The named namespaces with a close, `(brace, close, name)`, by brace.
    pub fn named_namespaces(&self) -> impl Iterator<Item = (usize, usize, String)> + '_ {
        self.named_namespaces.iter().cloned()
    }

    /// The `{` of every namespace, named or not (`namespaceBraces`).
    pub fn namespace_braces(&self) -> &[usize] {
        &self.namespace_braces
    }

    /// The 1-based line and the UTF-16 column of `offset`.
    pub fn position_of(src: &str, line_starts: &util::LineStarts, offset: usize) -> (u32, u32) {
        let row = line_starts.partition_point(|&s| s <= offset).saturating_sub(1);
        (row as u32 + 1, util::col16(src, line_starts, row, offset))
    }
}

fn is_blank(c: u8) -> bool {
    matches!(c, b' ' | b'\t' | b'\r' | 0x0c | 0x0b)
}
fn is_word_start(c: u8) -> bool {
    c.is_ascii_alphabetic() || c == b'_' || c == b'$' || c >= 0x80
}
fn is_word_char(c: u8) -> bool {
    is_word_start(c) || c.is_ascii_digit()
}
fn at(s: &[u8], i: usize) -> u8 {
    s.get(i).copied().unwrap_or(0)
}
fn find(src: &str, from: usize, pat: &str) -> Option<usize> {
    src.get(from..).and_then(|rest| rest.find(pat)).map(|k| from + k)
}

/// The end of a `//` comment starting at `i`: its newline (a `\` before it continues the comment).
fn line_comment_end(src: &str, mut i: usize) -> usize {
    let s = src.as_bytes();
    loop {
        let Some(nl) = find(src, i, "\n") else { return s.len() };
        let mut k = nl as isize - 1;
        if k >= 0 && s[k as usize] == b'\r' {
            k -= 1;
        }
        if k < 0 || s[k as usize] != b'\\' {
            return nl;
        }
        i = nl + 1;
    }
}

/// Past whitespace and comments from `i`.
fn skip_blank(src: &str, mut i: usize) -> usize {
    let s = src.as_bytes();
    while i < s.len() {
        let c = s[i];
        if is_blank(c) || c == b'\n' {
            i += 1;
        } else if c == b'/' && at(s, i + 1) == b'/' {
            i = line_comment_end(src, i + 2);
        } else if c == b'/' && at(s, i + 1) == b'*' {
            i = find(src, i + 2, "*/").map_or(s.len(), |e| e + 2);
        } else {
            break;
        }
    }
    i
}

/// The end of the identifier at `i`, if one starts there.
fn word_end(s: &[u8], i: usize) -> Option<usize> {
    if i >= s.len() || !is_word_start(s[i]) {
        return None;
    }
    let mut j = i + 1;
    while j < s.len() && is_word_char(s[j]) {
        j += 1;
    }
    Some(j)
}

/// Past the string or character literal whose quote is at `i` (it stops at a newline).
fn quoted_end(s: &[u8], i: usize) -> usize {
    let quote = s[i];
    let mut j = i + 1;
    while j < s.len() {
        let c = s[j];
        if c == b'\\' {
            j += if at(s, j + 1) == b'\r' && at(s, j + 2) == b'\n' { 3 } else { 2 };
        } else if c == quote {
            return j + 1;
        } else if c == b'\n' {
            return j;
        } else {
            j += 1;
        }
    }
    s.len()
}

/// Past the `(…)` group at `i` (strings inside skipped).
fn paren_group_end(s: &[u8], i: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut j = i;
    while j < s.len() {
        let c = s[j];
        if c == b'"' || c == b'\'' {
            j = quoted_end(s, j);
            continue;
        }
        if c == b'(' {
            depth += 1;
        } else if c == b')' {
            depth = depth.saturating_sub(1);
            if depth == 0 {
                return Some(j + 1);
            }
        }
        j += 1;
    }
    None
}

/// namespaceHead: after the `namespace` keyword ending at `from`, the name as
/// written and the offset of the body's `{`.
fn namespace_head(src: &str, from: usize) -> Option<(String, usize)> {
    let s = src.as_bytes();
    let mut i = skip_blank(src, from);
    while src.get(i..).is_some_and(|r| r.starts_with("[[")) {
        let end = find(src, i + 2, "]]")?;
        i = skip_blank(src, end + 2);
    }
    let mut name: Option<(usize, usize)> = None;
    while let Some(end) = word_end(s, i) {
        name = Some((name.map_or(i, |(start, _)| start), end));
        i = skip_blank(src, end);
        if !src.get(i..).is_some_and(|r| r.starts_with("::")) {
            break;
        }
        i = skip_blank(src, i + 2);
        if let Some(inline) = word_end(s, i) {
            if &src[i..inline] == "inline" {
                i = skip_blank(src, inline);
            }
        }
    }
    if name.is_some() {
        while let Some(end) = word_end(s, i) {
            let paren = skip_blank(src, end);
            if at(s, paren) != b'(' {
                return None;
            }
            i = skip_blank(src, paren_group_end(s, paren)?);
        }
    }
    if at(s, i) != b'{' {
        return None;
    }
    Some((name.map_or(String::new(), |(start, end)| src[start..end].to_string()), i))
}

fn is_raw_delimiter(d: &[u8]) -> bool {
    d.len() <= 16 && d.iter().all(|&b| (0x21..=0x7e).contains(&b) && !matches!(b, b'"' | b'(' | b')' | b'\\'))
}

fn is_raw_prefix(w: &[u8]) -> bool {
    matches!(w, b"R" | b"uR" | b"UR" | b"LR" | b"u8R")
}

struct Branch {
    at_if: Vec<usize>,
    after_first: Option<Vec<usize>>,
}

const MAX_CAST_COMPARISONS: usize = 8;
// Each lexical scope lookup can walk the full nesting depth.
const MAX_SCOPE_CHECKS: usize = 256;

// Port of castComparisonAt: accept only a complete comparison of two builtin
// functional casts, where the grammar cannot legitimately read a template.
fn cast_comparison_at(s: &[u8], from: usize) -> Option<(usize, usize, usize)> {
    fn blanks(s: &[u8], mut i: usize) -> usize {
        while i < s.len() && (is_blank(s[i]) || s[i] == b'\n') {
            i += 1;
        }
        i
    }

    fn cast_end(s: &[u8], from: usize) -> Option<usize> {
        let start = blanks(s, from);
        let end = word_end(s, start)?;
        if !matches!(&s[start..end], b"bool" | b"char" |
            b"double" | b"float" | b"int" | b"long" | b"short" | b"signed" | b"unsigned" | b"wchar_t") {
            return None;
        }
        let open = blanks(s, end);
        if at(s, open) != b'(' {
            return None;
        }
        let mut depth = 1;
        for i in open + 1..s.len() {
            let c = s[i];
            if matches!(c, b'"' | b'\'' | b'#' | b'\\') || (c == b'/' && matches!(at(s, i + 1), b'/' | b'*')) {
                return None;
            }
            if c == b'(' {
                depth += 1;
            } else if c == b')' {
                depth -= 1;
                if depth == 0 {
                    return Some(i + 1);
                }
            }
        }
        None
    }

    let s = &s[..s.len().min(from + 2048)];
    let mut condition = blanks(s, from);
    if word_end(s, condition).is_some_and(|end| &s[condition..end] == b"constexpr") {
        condition = blanks(s, condition + 9);
    }
    if at(s, condition) != b'(' {
        return None;
    }
    let operator = blanks(s, cast_end(s, condition + 1)?);
    if at(s, operator) != b'<' {
        return None;
    }
    let right = cast_end(s, operator + 1)?;
    let close = blanks(s, right);
    (at(s, close) == b')').then_some((operator, condition, close + 1))
}

/// scanCppBraceScopes: `src` as the parser saw it (after preParse). None when
/// the braces don't balance.
pub fn scan(src: &str) -> Option<BraceScopes> {
    scan_for_extraction(src, false)
}

pub fn scan_for_extraction(src: &str, find_cast_comparisons: bool) -> Option<BraceScopes> {
    let s = src.as_bytes();
    let n = s.len();
    let mut closes: HashMap<usize, usize> = HashMap::new();
    let mut cast_comparisons = Vec::new();
    let mut directives = Vec::new();
    let mut cast_comparison_attempts = 0;
    let mut open: Vec<usize> = Vec::new();
    let mut branches: Vec<Branch> = Vec::new();
    let mut namespace_at: Vec<(usize, String)> = Vec::new();
    let mut namespace_braces: Vec<usize> = Vec::new();
    let mut pending_namespace: Option<(String, usize)> = None;
    let mut balanced = true;
    let mut line_start = true;
    let mut word_start: usize = 0;
    let mut word_end_at: Option<usize> = None;
    // Past a byte-order mark, so line 1 can be a directive.
    let mut i = if src.starts_with('\u{feff}') { 3 } else { 0 };
    while i < n {
        let c = s[i];
        if c == b'\n' {
            line_start = true;
            i += 1;
            continue;
        }
        if is_blank(c) {
            i += 1;
            continue;
        }
        if c == b'/' && at(s, i + 1) == b'/' {
            i = line_comment_end(src, i + 2);
            continue;
        }
        if c == b'/' && at(s, i + 1) == b'*' {
            i = find(src, i + 2, "*/").map_or(n, |e| e + 2);
            continue;
        }
        if c == b'#' && line_start {
            let mut j = i + 1;
            while j < n && is_blank(s[j]) {
                j += 1;
            }
            let directive: &[u8] = match word_end(s, j) {
                Some(e) => &s[j..e],
                None => b"",
            };
            while j < n {
                let d = s[j];
                if d == b'\n' {
                    let mut k = j as isize - 1;
                    if k >= 0 && s[k as usize] == b'\r' {
                        k -= 1;
                    }
                    if k < 0 || s[k as usize] != b'\\' {
                        break;
                    }
                    j += 1;
                } else if d == b'/' && at(s, j + 1) == b'/' {
                    j = line_comment_end(src, j + 2);
                } else if d == b'/' && at(s, j + 1) == b'*' {
                    j = find(src, j + 2, "*/").map_or(n, |e| e + 2);
                } else if d == b'"' {
                    j = quoted_end(s, j);
                } else {
                    j += 1;
                }
            }
            if find_cast_comparisons {
                directives.push(i..j);
            }
            match directive {
                b"if" | b"ifdef" | b"ifndef" => branches.push(Branch { at_if: open.clone(), after_first: None }),
                b"else" | b"elif" | b"elifdef" | b"elifndef" => {
                    if let Some(group) = branches.last_mut() {
                        let at_if = group.at_if.clone();
                        let current = std::mem::replace(&mut open, at_if);
                        if group.after_first.is_none() {
                            group.after_first = Some(current);
                        }
                    }
                }
                b"endif" => {
                    if let Some(group) = branches.pop() {
                        if let Some(after) = group.after_first {
                            open = after;
                        }
                    }
                }
                _ => {}
            }
            i = j;
            continue;
        }
        line_start = false;
        if c == b'"' {
            if word_end_at == Some(i) && is_raw_prefix(&s[word_start..i]) {
                if let Some(paren) = find(src, i + 1, "(") {
                    let delimiter = &src[i + 1..paren];
                    if is_raw_delimiter(delimiter.as_bytes()) {
                        let close = format!("){delimiter}\"");
                        i = find(src, paren + 1, &close).map_or(n, |e| e + delimiter.len() + 2);
                        continue;
                    }
                }
            }
            i = quoted_end(s, i);
            continue;
        }
        if c == b'\'' {
            i = quoted_end(s, i);
            continue;
        }
        if c.is_ascii_digit() || (c == b'.' && at(s, i + 1).is_ascii_digit()) {
            let mut j = i + 1;
            while j < n {
                let d = s[j];
                if is_word_char(d) || d == b'.' {
                    j += 1;
                } else if d == b'\'' && is_word_char(at(s, j + 1)) {
                    j += 2;
                } else if (d == b'+' || d == b'-') && matches!(s[j - 1], b'e' | b'E' | b'p' | b'P') {
                    j += 1;
                } else {
                    break;
                }
            }
            word_start = i;
            word_end_at = Some(j);
            i = j;
            continue;
        }
        if is_word_start(c) {
            let end = word_end(s, i).unwrap_or(i + 1);
            word_start = i;
            word_end_at = Some(end);
            if find_cast_comparisons && cast_comparison_attempts <= MAX_CAST_COMPARISONS &&
                open.len() >= 2 && &s[i..end] == b"if" {
                if let Some((operator, condition_open, condition_end)) = cast_comparison_at(s, end) {
                    cast_comparison_attempts += 1;
                    if cast_comparison_attempts <= MAX_CAST_COMPARISONS {
                        if let Some(level) = open.iter().position(|brace| namespace_braces.binary_search(brace).is_err()) {
                            if level + 1 < open.len() {
                                cast_comparisons.push(CastComparison {
                                    operator,
                                    condition_open,
                                    condition_end,
                                    class_open: open[level],
                                    namespace_open: level.checked_sub(1).map_or(0, |parent| open[parent]),
                                });
                            }
                        }
                    }
                }
            }
            if &s[i..end] == b"namespace" {
                if let Some(head) = namespace_head(src, end) {
                    pending_namespace = Some(head);
                }
            }
            i = end;
            continue;
        }
        if c == b'{' {
            open.push(i);
            if pending_namespace.as_ref().is_some_and(|(_, brace)| *brace == i) {
                let (name, _) = pending_namespace.take().unwrap();
                namespace_braces.push(i);
                if !name.is_empty() {
                    namespace_at.push((i, name));
                }
            }
        } else if c == b'}' {
            match open.pop() {
                None => balanced = false,
                Some(from) => {
                    closes.entry(from).or_insert(i);
                }
            }
        }
        i += 1;
    }
    if !balanced || !open.is_empty() {
        return None;
    }
    namespace_at.sort_by_key(|(brace, _)| *brace);
    let mut namespaces = NestedIntervals::new();
    let mut named_namespaces = Vec::new();
    for (brace, name) in namespace_at {
        if let Some(&close) = closes.get(&brace) {
            namespaces.add(brace, close, name.clone());
            named_namespaces.push((brace, close, name));
        }
    }
    if cast_comparison_attempts > MAX_CAST_COMPARISONS {
        cast_comparisons.clear();
    }
    Some(BraceScopes { closes, namespaces, named_namespaces, namespace_braces, cast_comparisons, directives })
}

type SyntaxKey = (&'static str, usize, usize);

struct RecoveredDefinition {
    key: SyntaxKey,
    body_open: usize,
    class_like: bool,
    clean: bool,
    at_declaration_level: bool,
}

struct RecoveryVariable {
    declaration_start: usize,
    end: usize,
    initialized: bool,
    clean: bool,
}

struct RecoveryReference {
    owner: Option<usize>,
    damaged_call: bool,
}

#[derive(Default)]
struct RecoverySyntax {
    definitions: Vec<RecoveredDefinition>,
    variables: HashMap<usize, RecoveryVariable>,
    references: HashMap<SyntaxKey, RecoveryReference>,
    non_call_starts: HashSet<usize>,
    headers: HashSet<SyntaxKey>,
    typedef_declarators: HashSet<(usize, SyntaxKey)>,
    other_names: HashMap<usize, usize>,
    comparisons: HashSet<usize>,
    conditions: HashSet<usize>,
}

// The graph walker visits function bodies differently from declarations.
// A skipped subtree cannot prove that an original call survives the retry.
#[derive(Clone, Copy, PartialEq)]
enum Visit { File, Member, Function, Skip }

fn recovery_syntax(
    root: Node<'_>, source: &str, scopes: &BraceScopes, operators: &HashSet<usize>, condition_ends: &HashMap<usize, usize>,
    target: Option<(usize, usize)>,
) -> Option<RecoverySyntax> {
    let mut syntax = RecoverySyntax::default();
    let mut pending = vec![(root, None, false, true, Visit::File)];
    let mut visits = 0;
    while let Some((node, mut owner, inside_body, declaration_path, visit)) = pending.pop() {
        if visits & 255 == 0 && crate::parse_budget::deadline_reached() {
            return None;
        }
        visits += 1;
        let kind = node.kind();
        let is_fn = kind == "function_definition";
        let class_like = matches!(kind, "class_specifier" | "struct_specifier" | "union_specifier");
        let definition = is_fn || class_like || kind == "enum_specifier";
        let body = if definition { node.child_by_field_name("body") } else { None };
        if definition {
            owner = None;
            let start = node.start_byte();
            let matched = body.filter(|b| scopes.close_of(b.start_byte()).is_some_and(|end| end + 1 == b.end_byte()));
            // A clean sibling must not vouch for a damaged definition elsewhere.
            // An initializer can be parsed as a function whose body belongs to
            // a lambda or to a method of the next class.
            if let Some((class_open, class_close)) = target {
                if (is_fn || body.is_some()) && (node.has_error() || (body.is_some() && matched.is_none())) &&
                    !(class_like && matched.is_some_and(|b| b.start_byte() == class_open)) &&
                    // A damaged method still needs a parameter list and a matched body.
                    // A bare field identifier here can be the keyword of a nested type.
                    !(start > class_open && node.end_byte() <= class_close &&
                        (!is_fn || (matched.is_some() && node.child_by_field_name("declarator")
                            .is_some_and(|d| d.kind() == "function_declarator")))) {
                    return None;
                }
            }
            if let Some(body) = matched.filter(|_| visit != Visit::Skip) {
                syntax.definitions.push(RecoveredDefinition {
                    key: (kind, start, body.end_byte()),
                    body_open: body.start_byte(),
                    class_like,
                    clean: !node.has_error(),
                    at_declaration_level: !inside_body,
                });
                if is_fn {
                    owner = Some(start);
                    if let Some((class_open, _)) = target.filter(|_| !node.has_error()) {
                        if let Some(decl) = node.child_by_field_name("declarator") {
                            // In `API struct Child final {}`, the error can land on `API struct`.
                            // The bare name left as a "function" is a field inside the class
                            // or an identifier after it. Neither has a parameter list.
                            if start > class_open && matches!(decl.kind(), "field_identifier" | "identifier") {
                                return None;
                            }
                            // A damaged tree can mistake a real function header for a call.
                            if decl.kind() == "function_declarator" {
                                syntax.headers.insert(("call_expression", decl.start_byte(), decl.end_byte()));
                            }
                        }
                    }
                }
            }
        } else if matches!(kind, "call_expression" | "new_expression") && visit != Visit::Skip {
            // The walker still emits references with errors in operator names or
            // macro arguments. A call and an instantiation are distinct sites.
            syntax.references.insert((kind, node.start_byte(), node.end_byte()), RecoveryReference {
                owner,
                damaged_call: kind == "call_expression" && node.has_error(),
            });
        } else if target.is_some() && matches!(
            kind, "return_statement" | "template_declaration" | "gnu_asm_expression" | "noexcept"
        ) && !node.has_error() {
            // These constructs start with a keyword that cannot be a callee.
            // A damaged tree can, for example, parse `return f()` as `return::f()`.
            syntax.non_call_starts.insert(node.start_byte());
        } else if target.is_some() && declaration_path &&
            matches!(kind, "namespace_definition" | "concept_definition" | "alias_declaration") && !node.has_error() {
            if let Some(name) = node.child_by_field_name("name") {
                syntax.other_names.insert(name.start_byte(), name.end_byte());
            }
        } else if kind == "binary_expression" && !node.has_error() {
            if let Some(op) = node.child_by_field_name("operator") {
                if operators.contains(&op.start_byte()) {
                    syntax.comparisons.insert(op.start_byte());
                }
            }
        }
        if kind == "condition_clause" &&
            condition_ends.get(&node.start_byte()).is_some_and(|&end| end == node.end_byte()) &&
            node.parent().is_some_and(|parent| parent.kind() == "if_statement") {
            syntax.conditions.insert(node.start_byte());
        }
        let inside_body = inside_body || is_fn || matches!(kind, "compound_statement" | "condition_clause" | "initializer_list");
        // Method dispatch consumes these prototypes without walking default arguments.
        // Ordinary fields still expose their initializer calls.
        let visit_declaration = matches!(visit, Visit::Member | Visit::File);
        let method_declaration = visit_declaration &&
            ((kind == "field_declaration" && super::Walker::is_cpp_pure_virtual_method_decl(node, source)) ||
             (kind == "declaration" && super::Walker::is_cpp_constructor_declaration(node, source)));
        let file_declaration = visit == Visit::File && kind == "declaration";
        let alias = if visit_declaration && kind == "type_definition" {
            node.child_by_field_name("declarator")
        } else {
            None
        };
        let defined_type = if file_declaration || alias.is_some() {
            node.child_by_field_name("type").filter(|t| super::is_class_like_definition(*t))
        } else {
            None
        };
        // A damaged typedef can promote a call in an array bound to an alias,
        // renaming a struct, union or enum, or adding a bogus alias for a class.
        // Require the original tree to confirm each damaged retry declarator.
        if let (Some(alias), Some(ty)) = (alias, defined_type) {
            if target.is_none() || node.has_error() {
                syntax.typedef_declarators.insert((ty.start_byte(), (alias.kind(), alias.start_byte(), alias.end_byte())));
            }
        }
        // extract_type_alias visits only the body of a struct, union or enum
        // defined in a typedef. Calls in sibling declarators are skipped.
        let type_only = file_declaration || (alias.is_some() && defined_type.is_some_and(|t| t.kind() != "class_specifier"));
        let declaration = file_declaration && declaration_path;
        let declaration_clean = declaration && !node.has_error();
        // These containers pass declarations to the walker without adding a graph owner.
        let declaration_path = declaration_path && matches!(
            kind,
            "translation_unit" | "ERROR" | "namespace_definition" | "declaration_list" |
            "template_declaration" | "linkage_specification" | "export_declaration" |
            "preproc_if" | "preproc_ifdef" | "preproc_elif" | "preproc_elifdef" | "preproc_else"
        );
        for child in node.named_children(&mut node.walk()) {
            if declaration {
                let initialized = target.is_some() && child.kind() == "init_declarator";
                // The identifier can survive errors in the initializer or declaration.
                let identifier = if initialized { child.child_by_field_name("declarator") } else { Some(child) };
                if let Some(identifier) = identifier.filter(|n| n.kind() == "identifier" && !n.is_missing() && !n.has_error()) {
                    syntax.variables.insert(identifier.start_byte(), RecoveryVariable {
                        declaration_start: node.start_byte(),
                        end: identifier.end_byte(),
                        initialized,
                        clean: declaration_clean,
                    });
                }
            }
            let child_visit = if visit == Visit::Skip || method_declaration ||
                matches!(kind, "enumerator" | "preproc_function_def") ||
                (type_only && defined_type.map(|t| t.id()) != Some(child.id())) ||
                (definition && body.map(|b| b.id()) != Some(child.id())) {
                Visit::Skip
            } else if is_fn {
                Visit::Function
            } else if definition {
                Visit::Member
            } else {
                visit
            };
            pending.push((child, owner, inside_body, declaration_path, child_visit));
        }
    }
    Some(syntax)
}

fn namespace_scope_at(intervals: &NestedIntervals<Option<usize>>, offset: usize) -> Option<usize> {
    let enclosing = intervals.at(offset);
    enclosing.iter().all(Option::is_some).then(|| enclosing.last().copied().flatten().unwrap_or(0))
}

/// Mirror recoverCppCastComparison. The parser sees a one-byte stand-in;
/// the walker still reads the original source and uses its original offsets.
pub fn recover_cast_comparison(
    parser: &mut Parser, root: Node<'_>, source: &str, scopes: &BraceScopes,
) -> Option<(Tree, HashSet<usize>)> {
    if scopes.cast_comparisons.is_empty() || crate::parse_budget::deadline_reached() {
        return None;
    }
    let operators = scopes.cast_comparisons.iter().map(|cmp| cmp.operator).collect();
    let condition_ends = scopes.cast_comparisons.iter().map(|cmp| (cmp.condition_open, cmp.condition_end)).collect();
    let original = recovery_syntax(root, source, scopes, &operators, &condition_ends, None)?;
    let mut candidates = scopes.cast_comparisons.iter().filter(|cmp| !original.comparisons.contains(&cmp.operator));
    let &CastComparison { operator, condition_open, class_open, namespace_open, .. } = candidates.next()?;
    if candidates.next().is_some() {
        return None;
    }
    let class_close = scopes.close_of(class_open)?;
    let mut corrected = source.to_owned();
    corrected.replace_range(operator..operator + 1, "+");
    let retry = crate::tree::reparse_utf16(parser, &corrected).ok()?;
    let recovered = recovery_syntax(
        retry.root_node(), source, scopes, &operators, &condition_ends, Some((class_open, class_close)),
    )?;
    if !recovered.conditions.contains(&condition_open) ||
        !recovered.definitions.iter().any(|d| d.class_like && d.body_open == class_open) {
        return None;
    }
    let known: HashSet<_> = original.definitions.iter().filter(|d| d.at_declaration_level).map(|d| d.key).collect();
    let clean: HashSet<_> = recovered.definitions.iter().filter(|d| d.clean).map(|d| d.key).collect();
    if original.definitions.iter().any(|d| d.clean && !clean.contains(&d.key)) ||
        !recovered.typedef_declarators.is_subset(&original.typedef_declarators) {
        return None;
    }
    let mut intervals = NestedIntervals::new();
    let mut bodies: Vec<_> = scopes.closes.iter().collect();
    bodies.sort_unstable_by_key(|&(&open, _)| open);
    for (&open, &close) in bodies {
        let namespace = scopes.namespace_braces.binary_search(&open).ok().map(|_| open);
        intervals.add(open, close, namespace);
    }
    // References may acquire a recovered function owner, but a call in a
    // skipped initializer cannot count as retained. A directive's replacement
    // list may have been parsed as code in the damaged tree.
    let mut scope_checks = 0;
    for (index, (key, reference)) in original.references.iter().enumerate() {
        if index & 255 == 0 && crate::parse_budget::deadline_reached() {
            return None;
        }
        let next = recovered.references.get(key);
        if next.is_some_and(|r| r.owner == reference.owner) {
            continue;
        }
        scope_checks += 1;
        if reference.owner.is_some() || scope_checks > MAX_SCOPE_CHECKS {
            return None;
        }
        let (_, start, _) = *key;
        // A damaged callee alone is insufficient: conversion operators can
        // have one too. Require positive evidence at the original site.
        if next.is_none() && reference.damaged_call &&
            (recovered.non_call_starts.contains(&start) || recovered.headers.contains(key)) {
            continue;
        }
        if scopes.directives.iter().any(|r| r.contains(&start)) {
            continue;
        }
        if namespace_scope_at(&intervals, start).is_some() || (next.is_none() && !recovered.headers.contains(key)) {
            return None;
        }
    }
    let adds_definition = recovered.definitions.iter().any(|d| {
        let (_, start, _) = d.key;
        if !d.clean || !d.at_declaration_level || start <= class_close || known.contains(&d.key) {
            return false;
        }
        scope_checks += 1;
        scope_checks <= MAX_SCOPE_CHECKS && namespace_scope_at(&intervals, start) == Some(namespace_open)
    });
    if !adds_definition {
        return None;
    }
    // The original walker emits direct identifiers even in declarations
    // with errors. Confirm each name in the retry using its original span.
    // A missing identifier in a damaged declaration is safe only when
    // a clean retry confirms the exact name of a non-variable construct.
    let mut preserved_variables = HashSet::new();
    for (index, (&start, original_variable)) in original.variables.iter().enumerate() {
        if index & 255 == 0 && crate::parse_budget::deadline_reached() {
            return None;
        }
        let Some(variable) = recovered.variables.get(&start).filter(|v| v.end == original_variable.end) else {
            if original_variable.clean || recovered.other_names.get(&start) != Some(&original_variable.end) {
                return None;
            }
            continue;
        };
        // Splitting off a preceding typedef moves the declaration start,
        // but a clean retry still confirms the exact identifier.
        if variable.declaration_start != original_variable.declaration_start && !variable.clean {
            return None;
        }
        if variable.initialized {
            scope_checks += 1;
            if scope_checks > MAX_SCOPE_CHECKS {
                return None;
            }
            namespace_scope_at(&intervals, start)?;
            preserved_variables.insert(start);
        }
    }
    (!crate::parse_budget::deadline_reached()).then_some((retry, preserved_variables))
}
