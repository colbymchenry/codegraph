//! CFScript and CFQuery extraction — a faithful Rust port of the paths
//! `TreeSitterExtractor` (src/extraction/tree-sitter.ts) takes for the two
//! languages `CfmlExtractor` (src/extraction/cfml-extractor.ts) hands it,
//! with languages/cfscript.ts and languages/cfquery.ts.
//!
//! Same porting contract as the other walkers: behavior parity, bug-for-bug.
//! The authoritative quirk list is docs/design/cfml-kernel-port-checklist.md.
//!
//! cfscript's grammar is JavaScript-shaped, but the reference treats it as a
//! TS/JS language in ONE place only: the language list of extractVariable.
//! Everywhere else it takes the generic paths (the dispatch ladder, generic
//! extractClass / extractMethod / extractProperty, the generic extractCall
//! tail) plus six cfscript branches (`cfinclude(…)` and `include` as imports,
//! component `createObject(…)` as an instantiation, a constructed or
//! scope-prefixed receiver kept in the callee, `component_attribute`
//! inheritance). The JS-family helpers extractVariable reaches (React wrapper
//! components, RTK Query, Pinia, Vuex collections, isExportedLater) are
//! copied from tsjs/extractors.rs, not shared. cfquery (`cfquery: true`) maps
//! only `call_expression`: its walk is extractCall without the cfscript
//! branches, extractInstantiation, and recursion.
//!
//! Parents and preceding siblings are never asked of tree-sitter: each child
//! scan carries a [`Ctx`] (the parent, the comment run getPrecedingDocstring
//! reads, the decorators extractDecoratorsFor reads before a declaration).
//! Positions are UTF-16 code units.
//!
//! A part whose tree has an error is read here too (policy `All`,
//! tree::policy_for; docs/design/kernel-error-trees.md): both scanners answer
//! their character questions from the wasm runtime's tables, so the UTF-16
//! tree is the reference's on every text. What that needed was the
//! reference's parse warning for a tree with an error and no symbol, and its
//! walk back over the decorators written before a declaration, which only a
//! tree with an error holds (`@d function f() {}` in an `ERROR`).

use crate::buffers::{
    build_meta, edge_kind_index, node_kind_index, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow,
    RefRow, Tables, FLAG_IS_EXPORTED, FLAG_IS_STATIC, NONE, NONE_STR,
};
use crate::doc::values;
use crate::docstring::{clean_comment_markers, preceding_docstring};
use crate::ids;
use crate::textutil as util;
use crate::textutil::{is_js_space, js_trim};
use regex::Regex;
use std::borrow::Cow;
use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::sync::OnceLock;
use crate::tree::{Node, Parser, TreeCursor};

/// LITERAL_RECEIVER_TYPES (tree-sitter.ts): a member call on one of these
/// emits nothing (#1230).
fn is_literal_receiver(kind: &str) -> bool {
    matches!(
        kind,
        "string"
            | "string_literal"
            | "interpreted_string_literal"
            | "raw_string_literal"
            | "template_string"
            | "concatenated_string"
            | "formatted_string"
            | "f_string"
            | "line_string_literal"
            | "string_content"
            | "heredoc_body"
            | "number"
            | "number_literal"
            | "integer"
            | "integer_literal"
            | "float"
            | "float_literal"
            | "int_literal"
            | "decimal_integer_literal"
            | "real_literal"
            | "char_literal"
            | "character_literal"
            | "rune_literal"
            | "regex"
            | "regex_literal"
            | "true"
            | "false"
            | "boolean_literal"
            | "bool_literal"
            | "none"
            | "null"
            | "nil"
            | "nil_literal"
            | "null_literal"
            | "undefined"
            | "list"
            | "list_literal"
            | "array"
            | "array_literal"
            | "array_creation_expression"
            | "dictionary"
            | "dict_literal"
            | "object"
            | "tuple"
            | "set"
    )
}

/// INSTANTIATION_KINDS (tree-sitter.ts). Only `new_expression` exists in
/// either grammar.
fn is_instantiation_kind(kind: &str) -> bool {
    matches!(
        kind,
        "new_expression"
            | "object_creation_expression"
            | "instance_creation_expression"
            | "composite_literal"
            | "struct_expression"
            | "instance_expression"
    )
}

/// cfscriptExtractor.functionTypes.
fn is_function_type(kind: &str) -> bool {
    matches!(kind, "function_declaration" | "function_expression" | "arrow_function")
}

/// DOCSTRING_WRAPPER_TYPES (tree-sitter-helpers.ts): getPrecedingDocstring
/// climbs out of these. cfscript has `variable_declaration` and
/// `variable_declarator`.
fn is_docstring_wrapper(kind: &str) -> bool {
    matches!(
        kind,
        "export_statement"
            | "decorated_definition"
            | "lexical_declaration"
            | "variable_declaration"
            | "variable_declarator"
            | "ambient_declaration"
            | "implementation_definition"
    )
}

fn is_comment_kind(kind: &str) -> bool {
    matches!(kind, "comment" | "line_comment" | "block_comment" | "documentation_comment")
}

/// The previous named siblings extractDecoratorsFor's walk back goes on over
/// (it stops at any other kind; no `decoratorStepOverTypes` for cfscript).
fn is_preceding_decorator_kind(kind: &str) -> bool {
    matches!(kind, "decorator" | "annotation" | "marker_annotation")
}

/// REACT_COMPONENT_HOCS (tree-sitter.ts, #841).
fn is_react_hoc(callee: &str) -> bool {
    matches!(callee, "forwardRef" | "memo" | "React.forwardRef" | "React.memo")
}

/// VUE_STORE_COLLECTION_NAMES (tree-sitter.ts).
fn is_vue_collection_name(name: &str) -> bool {
    matches!(name, "actions" | "mutations" | "getters")
}

/// JS `/^styled\b/`: `\b` after `styled` is a change between an ASCII word
/// character and anything else (JS's `\w` is ASCII; the regex crate's is not).
fn starts_with_styled(text: &str) -> bool {
    match text.strip_prefix("styled") {
        Some(rest) => !rest.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric() || b == b'_'),
        None => false,
    }
}

/// VUE_STORE_FILE_SIGNAL (tree-sitter.ts), with JS's ASCII `\b`.
fn vue_store_signal() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?-u:\b)(?:defineStore|createStore|Vuex|mutations|actions|getters|namespaced)(?-u:\b)",
        )
        .expect("the Vue store signal compiles")
    })
}

/// RTK_HOOK_NAME_RE (tree-sitter.ts): `^use[A-Z][A-Za-z0-9]*(?:Query|Mutation)$`.
fn is_rtk_hook_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("use") else { return false };
    if !rest.bytes().next().is_some_and(|b| b.is_ascii_uppercase()) {
        return false;
    }
    if !rest.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return false;
    }
    // `[A-Z][A-Za-z0-9]*` then the suffix: the suffix must leave the capital.
    (rest.len() > 5 && rest.ends_with("Query")) || (rest.len() > 8 && rest.ends_with("Mutation"))
}

/// COMPONENT_PATH (languages/cfscript.ts):
/// `/^[A-Za-z_][\w$-]*(?:\.[A-Za-z_][\w$-]*)*$/`, ASCII `\w`.
fn is_component_path(name: &str) -> bool {
    if name.is_empty() {
        return false;
    }
    name.split('.').all(|seg| {
        let mut bytes = seg.bytes();
        match bytes.next() {
            Some(b) if b.is_ascii_alphabetic() || b == b'_' => {}
            _ => return false,
        }
        bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b == b'-')
    })
}

/// JS `s.toLowerCase() === target` for an ASCII `target`. Asked of every
/// call's callee, so an ASCII name is compared in place; lowercasing only
/// shrinks a name into ASCII (U+212A KELVIN SIGN → `k`), so a shorter one
/// never matches.
fn lower_eq(s: &str, target: &str) -> bool {
    if s.is_ascii() {
        return s.eq_ignore_ascii_case(target);
    }
    s.len() >= target.len() && s.to_lowercase() == target
}

/// `text.replace(/^["']|["']$/g, '')`: one leading and one trailing quote.
fn strip_quotes(text: &str) -> &str {
    let mut t = text;
    if t.starts_with('"') || t.starts_with('\'') {
        t = &t[1..];
    }
    if t.ends_with('"') || t.ends_with('\'') {
        t = &t[..t.len() - 1];
    }
    t
}

/// `text.replace(/\s+/g, '')` with JS `\s`.
fn strip_js_space(text: &str) -> String {
    text.chars().filter(|c| !is_js_space(*c)).collect()
}

/// The cfscript scope-prefixed receiver (#1108):
/// `/^(variables|this|local|arguments)\.[A-Za-z_][\w]*$/i`. Without the `u`
/// flag `/i` folds ASCII letters only, and `\w` is ASCII.
fn is_scope_prefixed_receiver(text: &str) -> bool {
    let Some(dot) = text.find('.') else { return false };
    let (scope, rest) = (&text[..dot], &text[dot + 1..]);
    if !["variables", "this", "local", "arguments"].iter().any(|s| scope.eq_ignore_ascii_case(s)) {
        return false;
    }
    let mut bytes = rest.bytes();
    match bytes.next() {
        Some(b) if b.is_ascii_alphabetic() || b == b'_' => {}
        _ => return false,
    }
    bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// extractCall's parenthesized-conversion normalization, JS semantics:
/// `/^\(\s*\*?\s*([A-Za-z_][\w.]*)\s*\)$/` (JS `\s`, ASCII `\w`). Returns the
/// captured name when the whole callee matches.
fn paren_conversion(s: &str) -> Option<&str> {
    let rest = s.strip_prefix('(')?;
    let rest = rest.trim_start_matches(is_js_space);
    let rest = rest.strip_prefix('*').unwrap_or(rest);
    let rest = rest.trim_start_matches(is_js_space);
    let first = rest.chars().next()?;
    if !(first.is_ascii_alphabetic() || first == '_') {
        return None;
    }
    let end = rest
        .char_indices()
        .find(|(_, c)| !(c.is_ascii_alphanumeric() || *c == '_' || *c == '.'))
        .map(|(i, _)| i)
        .unwrap_or(rest.len());
    let name = &rest[..end];
    let tail = rest[end..].trim_start_matches(is_js_space);
    if tail == ")" {
        Some(name)
    } else {
        None
    }
}

/// `typeText.replace(/^:\s*/, '')` with JS `\s`.
fn strip_type_colon(text: &str) -> &str {
    match text.strip_prefix(':') {
        Some(rest) => rest.trim_start_matches(is_js_space),
        None => text,
    }
}

/// Where the source's `<`, `.` and `::` are, so an instantiation's or a
/// decorator's name is found by binary search instead of a scan of its
/// text: a nested `new new … X()()` or `new component { new component {…} }`
/// makes each level's text the rest of the chain. Built on first use.
struct Punct {
    lt: Vec<u32>,
    dot: Vec<u32>,
    /// Every `::`, overlapping ones too (`:::` holds two), by its first byte.
    colons: Vec<u32>,
}

impl Punct {
    fn of(src: &str) -> Punct {
        let bytes = src.as_bytes();
        let mut p = Punct { lt: Vec::new(), dot: Vec::new(), colons: Vec::new() };
        for (i, b) in bytes.iter().enumerate() {
            match b {
                b'<' => p.lt.push(i as u32),
                b'.' => p.dot.push(i as u32),
                b':' if bytes.get(i + 1) == Some(&b':') => p.colons.push(i as u32),
                _ => {}
            }
        }
        p
    }
}

/// The first position in `v` within `lo..hi`.
fn first_within(v: &[u32], lo: usize, hi: usize) -> Option<usize> {
    let i = v.partition_point(|&p| (p as usize) < lo);
    v.get(i).map(|&p| p as usize).filter(|&p| p < hi)
}

/// The last position `p` in `v` with `lo <= p` and `p + width <= hi`.
fn last_within(v: &[u32], lo: usize, hi: usize, width: usize) -> Option<usize> {
    let i = v.partition_point(|&p| p as usize + width <= hi);
    let p = *v.get(i.checked_sub(1)?)? as usize;
    (p >= lo).then_some(p)
}

/// The comment run getPrecedingDocstring reads for a node.
#[derive(Clone, Copy)]
enum Doc {
    /// `Walker::comments[lo..hi]`, in source order (the climb out of
    /// wrappers already applied: a wrapper's children inherit its run).
    Run(usize, usize),
    /// Not carried: the shared tree walk (`docstring::preceding_docstring`),
    /// for the rare nodes reached outside a child scan.
    Walk,
}

/// What the reference reads from a node's surroundings, carried by the scan
/// that reached it.
#[derive(Clone, Copy)]
struct Ctx<'t> {
    parent: Option<Node<'t>>,
    doc: Doc,
    /// The decorators written right before the node (see [`Decos`]).
    decorators: Decos,
}

/// The run of `decorator` named siblings right before a node,
/// `Walker::decorators[lo..hi]` in source order: what extractDecoratorsFor's
/// loop over `previousNamedSibling` reads (a comment or any other named
/// sibling ends it). Only a child scan carries one. A node reached any other
/// way is a function value of a declarator, a pair or a statement block, or
/// a method of an object literal, and the grammar puts no decorator before
/// those (`decorator` is a child of `method_definition` and of
/// `field_definition`); one in an `ERROR` is that `ERROR`'s child, and the
/// `ERROR`'s scan carries it.
#[derive(Clone, Copy)]
struct Decos(usize, usize);

const NO_DECOS: Decos = Decos(0, 0);

impl<'t> Ctx<'t> {
    /// A node reached outside a child scan: its parent and docstring are
    /// read from the tree when asked.
    fn walk() -> Ctx<'t> {
        Ctx { parent: None, doc: Doc::Walk, decorators: NO_DECOS }
    }
}

struct Scope {
    row: u32,
    kind: &'static str,
    name: String,
}

/// The extras a created node carries — the `extra` object of createNode.
#[derive(Default)]
struct Extra {
    docstring: Option<String>,
    signature: Option<String>,
    /// 0 absent, 1 public, 2 private, 4 internal (layout.ts VISIBILITIES).
    visibility: u8,
    is_exported: Option<bool>,
    is_static: Option<bool>,
}

/// Prefixed names and recovered closing names need the same
/// balanced groups as queries, so #wrap(#inner()#)# stays one expression.
pub(crate) fn interpolation_ranges<T: Copy + Eq + From<u8> + Into<u32>>(
    text: &[T],
    tag_starts: Option<&[usize]>,
    prefixed_name: bool,
) -> impl Iterator<Item = Range<usize>> {
    let mut comments = Vec::new();
    let grouped = prefixed_name || tag_starts.is_some();
    scan_interpolation_ranges(text, grouped.then_some(&mut comments), None, false, None, tag_starts, None, None, None)
        .unwrap_or_default().into_iter().map(|(range, _)| range)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum QueryMask {
    Direct,
    DirectSimple,
    DirectLegacy,
    Batch,
    BatchSimple,
    BatchLegacy,
    Comments,
}

#[derive(Clone, PartialEq, Eq)]
struct OpaqueQuery {
    body: Range<usize>,
    interpolations: Vec<Range<usize>>,
}

#[derive(Clone)]
struct QueryDispute {
    literal: Range<usize>,
    early_close: usize,
    unproved: bool,
    requires_original_boundary: bool,
}

#[derive(Default)]
struct QueryMaskPlan {
    marks: Vec<Range<usize>>,
    opaque: Vec<OpaqueQuery>,
    disputes: Vec<QueryDispute>,
}

/// The grammar pairs hashes flat. Shield comment or argument delimiters for
/// parsing only. The original text supplies the expressions and positions.
fn plan_query_masks(source: &str, lines: Option<&[QueryLine]>, expanded: bool) -> QueryMaskPlan {
    static QUERY: OnceLock<Regex> = OnceLock::new();
    let query = QUERY.get_or_init(|| Regex::new(r"(?i-u:\bqueryexecute\b)").unwrap());
    if !query.is_match(source) || !source.contains('#') {
        return QueryMaskPlan::default();
    }
    let mask = |mode| {
        let mut plan = QueryMaskPlan::default();
        let mut mask_site = |text: &str, offset: usize| {
            if !text.contains('#') {
                return Some(());
            }
            let mut disputes = Vec::new();
            let marks = scan_interpolation_ranges(
                text.as_bytes(), None, Some((text, mode)), false, None, None, None,
                matches!(mode, QueryMask::Direct | QueryMask::DirectSimple).then_some(&mut plan.opaque),
                matches!(mode, QueryMask::Direct | QueryMask::Batch).then_some(&mut disputes),
            )?;
            plan.marks.extend(marks.into_iter().map(|(mark, _)| offset + mark.start..offset + mark.end));
            plan.disputes.extend(disputes.into_iter().map(|dispute| QueryDispute {
                literal: offset + dispute.literal.start..offset + dispute.literal.end,
                early_close: offset + dispute.early_close,
                unproved: dispute.unproved,
                requires_original_boundary: dispute.requires_original_boundary,
            }));
            Some(())
        };
        if let Some(lines) = lines {
            // One range per site, independent of malformed sibling expressions.
            for (row, line) in lines.iter().enumerate() {
                if line.first == row {
                    mask_site(&source[line.range.clone()], line.range.start)?;
                }
            }
        } else {
            mask_site(source, 0)?;
        }
        Some(plan)
    };
    let (first, simple, legacy) = if lines.is_some() {
        (QueryMask::Batch, QueryMask::BatchSimple, QueryMask::BatchLegacy)
    } else {
        (QueryMask::Direct, QueryMask::DirectSimple, QueryMask::DirectLegacy)
    };
    expanded.then(|| mask(first)).flatten()
        .or_else(|| mask(simple))
        .or_else(|| mask(legacy))
        .unwrap_or_default()
}

fn merge_query_mask_edits<T: Clone>(
    expanded: Vec<T>, baseline: &[T], earlier: &[QueryDispute],
    range: impl Fn(&T) -> &Range<usize>,
) -> Vec<T> {
    let mut chosen = Vec::new();
    let mut preferred = expanded.into_iter().peekable();
    let mut original = baseline.iter().cloned().peekable();
    for dispute in earlier {
        let Range { start, end } = dispute.literal;
        while preferred.peek().is_some_and(|edit| range(edit).end <= start) {
            chosen.push(preferred.next().unwrap());
        }
        while preferred.peek().is_some_and(|edit| range(edit).start < end) {
            preferred.next();
        }
        while original.peek().is_some_and(|edit| range(edit).start < start) {
            original.next();
        }
        while original.peek().is_some_and(|edit| range(edit).end <= end) {
            chosen.push(original.next().unwrap());
        }
    }
    chosen.extend(preferred);
    chosen
}

#[derive(Clone, PartialEq, Eq)]
struct LiteralBoundary {
    open: usize,
    close: usize,
    owner: Range<usize>,
    owner_kind: &'static str,
}

#[derive(Default)]
struct QueryBoundaryWitness {
    damaged_expression: Option<(&'static str, Range<usize>)>,
    literals: Option<(LiteralBoundary, LiteralBoundary)>,
    binding: Option<(LiteralBoundary, Range<usize>, &'static str)>,
}

/// Match both literals using the parser's own ranges. A clean binding can
/// still establish the earlier quote when recovery leaves no later literal owner.
fn earlier_query_boundaries(
    tree: &crate::tree::Tree, source: &str, disputes: &[QueryDispute], allow_recovered_bindings: bool,
) -> HashMap<usize, QueryBoundaryWitness> {
    let mut matches: HashMap<_, QueryBoundaryWitness> = HashMap::new();
    let mut cursor = tree.walk();
    let mut parents: Vec<Node<'_>> = Vec::new();
    let mut index = 0;
    let mut first: Option<(LiteralBoundary, Node<'_>)> = None;
    loop {
        let node = cursor.node();
        let start = node.start_byte();
        let end = node.end_byte();
        while disputes.get(index).is_some_and(|dispute| dispute.literal.end <= start) {
            index += 1;
            first = None;
        }
        let Some(dispute) = disputes.get(index) else { return matches };
        if end >= dispute.literal.start && (allow_recovered_bindings || !node.is_error()) {
            if let Some(parent) = parents.last() {
                if allow_recovered_bindings && !dispute.requires_original_boundary && !parent.has_error()
                    && matches!(parent.kind(), "query_expression" | "arguments")
                    && parent.end_byte() < dispute.literal.end && start > dispute.early_close && end > start
                    && node.is_named() && !node.is_extra() && !node.has_error()
                {
                    if let Some((earlier, owner)) = &first {
                        if parent.id() == owner.id() {
                            matches.entry(dispute.literal.start).or_insert_with(|| QueryBoundaryWitness {
                                binding: Some((earlier.clone(), start..end, node.kind())),
                                ..Default::default()
                            });
                        }
                    }
                }
                // Even when neither call survives recovery, the parser can retain both
                // SQL tokens under ERROR. Require exact first quotes and a distinct later token.
                let recovered_sql = allow_recovered_bindings && node.kind() == "query_text" && parent.is_error()
                    && ((start == dispute.literal.start + 1 && end == dispute.early_close)
                        || first.as_ref().is_some_and(|(_, owner)| {
                            owner.has_error() && (owner.is_error() || owner.end_byte() < start)
                        }));
                let sql = recovered_sql || (node.kind() == "query_text" && parent.kind() == "query_expression");
                // An unfinished argument can leave damage across the early quote.
                // If recovery accepts that quote inside a string, the damage can
                // instead reach the proposed closing quote from a later expression.
                // Protect either boundary before masking the whole range as SQL.
                if allow_recovered_bindings && node.has_error() && start > dispute.literal.start && end > dispute.early_close
                    && (start <= dispute.early_close
                        || (start < dispute.literal.end - 1 && end >= dispute.literal.end - 1
                            && !matches.contains_key(&dispute.literal.start)))
                {
                    matches.entry(dispute.literal.start).or_default().damaged_expression = Some((node.kind(), start..end));
                }
                if (sql || node.kind() == "string") && !node.has_error() {
                    // The grammar owns both the query_text and its surrounding quotes.
                    let open = if sql { start.saturating_sub(1) } else { start };
                    // A query_text under ERROR can extend to EOF. Check the disputed closing
                    // quote inside that token, not the parser's recovery endpoint.
                    let close = if recovered_sql {
                        end.min(dispute.literal.end - 1)
                    } else if sql {
                        end
                    } else {
                        end.saturating_sub(1)
                    };
                    let quote = source.as_bytes().get(open);
                    if matches!(quote, Some(b'"' | b'\'')) && source.as_bytes().get(close) == quote {
                        let boundary = LiteralBoundary {
                            open,
                            close,
                            owner: parent.byte_range(),
                            owner_kind: parent.kind(),
                        };
                        if open == dispute.literal.start && close == dispute.early_close
                            && (!parent.has_error() || (sql && allow_recovered_bindings))
                        {
                            first = Some((boundary, *parent));
                        } else if (recovered_sql || !parent.has_error()) && open > dispute.early_close && close >= dispute.literal.end - 1 {
                            // A recovered query can still own its intact first literal.
                            // Require a separate, intact later literal to corroborate that reading.
                            if let Some((early, owner)) = &first {
                                let needs_separate_owner = dispute.requires_original_boundary || owner.has_error();
                                if !needs_separate_owner || owner.end_byte() <= open || (owner.is_error() && recovered_sql) {
                                    matches.entry(dispute.literal.start).or_default().literals = Some((early.clone(), boundary));
                                    index += 1;
                                    first = None;
                                }
                            }
                        }
                    }
                }
            }
            if cursor.goto_first_child() {
                parents.push(node);
                continue;
            }
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return matches;
            }
            parents.pop();
        }
    }
}

fn parse_query_masks(
    parser: &mut Parser, source: &str, lines: Option<&[QueryLine]>, language: &str,
) -> Result<crate::tree::Tree, String> {
    let parse = |parser: &mut Parser, masked: &str, opaque: &[OpaqueQuery]| {
        if opaque.is_empty() {
            return crate::tree::parse(parser, masked, language);
        }
        let hidden = opaque_query_source(masked, opaque);
        match crate::tree::parse(parser, &hidden, language) {
            Ok(tree) if matches_query_text(&tree, opaque) => Ok(tree),
            Err(message) if message.starts_with("timeout:") => Err(message),
            _ => {
                parser.reset();
                crate::tree::parse(parser, masked, language)
            }
        }
    };
    let mut plan = plan_query_masks(source, lines, true);
    if plan.disputes.is_empty() {
        return parse(parser, &apply_query_masks(source, &plan.marks), &plan.opaque);
    }

    let baseline = plan_query_masks(source, lines, false);
    let original = apply_query_masks(source, &baseline.marks);
    let earlier = parse(parser, &original, &baseline.opaque)?;
    let allow_recovered_bindings = earlier.root_node().has_error();
    let witnesses = earlier_query_boundaries(&earlier, source, &plan.disputes, allow_recovered_bindings);
    let unresolved: Vec<_> = plan.disputes.iter()
        .filter(|dispute| !dispute.unproved && !dispute.requires_original_boundary
            && !witnesses.contains_key(&dispute.literal.start))
        .cloned().collect();
    // The grammar can prefer a valid-looking long ordinary string over the
    // early query token. Neutralize only the early bodies in one trial to
    // see whether their unchanged surroundings also support a clean split.
    let projection: Vec<_> = unresolved.iter().filter_map(|dispute| {
        let body = dispute.literal.start + 1..dispute.early_close;
        let hash = source.as_bytes()[body.clone()].iter().position(|&byte| byte == b'#')?;
        Some(OpaqueQuery { body: body.clone(), interpolations: vec![body.start + hash..body.end] })
    }).collect();
    let alternate = if projection.is_empty() {
        HashMap::new()
    } else {
        let projected = opaque_query_source(&original, &projection);
        match crate::tree::parse(parser, &projected, language) {
            Ok(tree) => earlier_query_boundaries(&tree, source, &unresolved, false),
            Err(message) if message.starts_with("timeout:") => {
                parser.reset();
                return Ok(earlier);
            }
            Err(message) => return Err(message),
        }
    };
    let preserve: Vec<_> = plan.disputes.into_iter()
        .filter(|dispute| dispute.unproved || witnesses.contains_key(&dispute.literal.start) ||
            alternate.contains_key(&dispute.literal.start))
        .collect();
    if !preserve.is_empty() {
        plan.marks = merge_query_mask_edits(plan.marks, &baseline.marks, &preserve, |edit| edit);
        plan.opaque = merge_query_mask_edits(plan.opaque, &baseline.opaque, &preserve, |edit| &edit.body);
    }
    let masked = apply_query_masks(source, &plan.marks);
    if masked == original && plan.opaque == baseline.opaque {
        return Ok(earlier);
    }

    let trial = match parse(parser, &masked, &plan.opaque) {
        Ok(trial) => trial,
        Err(message) if message.starts_with("timeout:") => return Ok(earlier),
        Err(message) => return Err(message),
    };
    if !preserve.is_empty() && !allow_recovered_bindings && trial.root_node().has_error() {
        return Ok(earlier);
    }
    if !witnesses.is_empty() {
        let confirmed = earlier_query_boundaries(&trial, source, &preserve, allow_recovered_bindings);
        if witnesses.iter().any(|(start, boundary)| confirmed.get(start).is_none_or(|actual| {
            if boundary.literals.is_some() {
                actual.literals != boundary.literals
            } else {
                actual.binding != boundary.binding || actual.damaged_expression != boundary.damaged_expression
            }
        })) {
            return Ok(earlier);
        }
    }
    Ok(trial)
}

fn apply_query_masks<'a>(source: &'a str, marks: &[Range<usize>]) -> Cow<'a, str> {
    if marks.is_empty() {
        return Cow::Borrowed(source);
    }
    let mut bytes = source.as_bytes().to_vec();
    for mark in marks {
        // A masked callee must remain an identifier of the same width.
        bytes[mark.start] = if matches!(bytes[mark.start], b'q' | b'Q') { b'_' } else { b' ' };
    }
    Cow::Owned(String::from_utf8(bytes).expect("only ASCII delimiters replaced"))
}

/// Preserve both UTF-8 bytes and UTF-16 units in the parse-only copy.
fn opaque_query_source(source: &str, queries: &[OpaqueQuery]) -> String {
    let mut bytes = source.as_bytes().to_vec();
    for query in queries {
        for span in &query.interpolations {
            let interior = &mut bytes[span.clone()];
            // Keep the token nonempty even when the SQL is all interpolations.
            interior[0] = b'x';
            for byte in &mut interior[1..] {
                if byte.is_ascii_graphic() {
                    *byte = b' ';
                }
            }
        }
    }
    String::from_utf8(bytes).expect("only ASCII syntax replaced")
}

/// Check all changed query_text ranges in a single source-order tree walk.
fn matches_query_text(tree: &crate::tree::Tree, queries: &[OpaqueQuery]) -> bool {
    if tree.root_node().has_error() {
        return false;
    }
    let mut cursor = tree.walk();
    let mut index = 0;
    loop {
        let node = cursor.node();
        let body = &queries[index].body;
        let start = node.start_byte();
        if start > body.start {
            return false;
        }
        if start == body.start && node.kind() == "query_text" {
            if node.end_byte() != body.end {
                return false;
            }
            index += 1;
            if index == queries.len() {
                return true;
            }
        } else if node.end_byte() > body.start && cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return false;
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Fragment {
    start: usize,
    pending: usize,
    operand: bool,
}

// Mirror scan_query_text in the grammar. A tentative comment mask can
// leave an odd hash, causing the parser to consume the following method.
fn query_text_end<T: Copy + Eq + From<u8>>(
    text: &[T],
    mut at: usize,
    end: usize,
    marks: impl Iterator<Item = usize>,
) -> Option<usize> {
    let mut in_hash = false;
    let mut marks = marks.peekable();
    let quote = text[end];
    while at < end {
        if marks.peek() == Some(&at) {
            marks.next();
        } else if text[at] == T::from(b'#') {
            in_hash = !in_hash;
        } else if !in_hash && text[at] == quote {
            if at + 1 >= end || text[at + 1] != quote || marks.peek() == Some(&(at + 1)) {
                return Some(at);
            }
            at += 1;
        }
        at += 1;
    }
    (!in_hash).then_some(end)
}

fn skip_cfscript_trivia(mut tail: &str) -> &str {
    loop {
        tail = tail.trim_start_matches(cfscript_space);
        if let Some(comment) = tail.strip_prefix("//") {
            let Some(end) = comment.find(['\r', '\n', '\u{2028}', '\u{2029}']) else { return "" };
            tail = &comment[end..];
        } else if let Some(comment) = tail.strip_prefix("/*") {
            let Some(end) = comment.find("*/") else { return "" };
            tail = &comment[end + 2..];
        } else {
            return tail;
        }
    }
}

fn ends_first_argument(tail: &str) -> bool {
    skip_cfscript_trivia(tail).starts_with([',', ')'])
}

// Unary NOT needs an operand. An anonymous function also needs a body,
// which neither of the simple call patterns below can supply.
fn incomplete_query_value(name: &str, has_operand: bool) -> bool {
    name.eq_ignore_ascii_case("function") || (!has_operand && name.eq_ignore_ascii_case("not"))
}

// Check the head once at the opening hash. Neither match can cross
// another hash or quote. A nearby '(' or ',' alone can follow a broken
// ternary. Allow a direct call, optionally concatenated with a name,
// and at most one simple argument before the string.
fn query_argument_start(source: &str, start: usize) -> usize {
    static CALL: OnceLock<Regex> = OnceLock::new();
    static SIBLING: OnceLock<Regex> = OnceLock::new();
    let call = CALL.get_or_init(|| {
        Regex::new(r"^(?i-u:[ \t\r\n]*(?:([a-z_$][\w$]*)[ \t\r\n]*&[ \t\r\n]*)?([a-z_$][\w$]*)[ \t\r\n]*\()").unwrap()
    });
    let incomplete_name = |part: &regex::Captures<'_>| {
        part.get(1).is_some_and(|name| incomplete_query_value(name.as_str(), false))
    };
    let Some(head) = call.captures(&source[start..]) else { return 0 };
    if incomplete_name(&head) || incomplete_query_value(&head[2], true) { return 0 }
    // CFScript rejects var and required only as the first token of the wrapped expression.
    let name = head.get(1).map_or(&head[2], |m| m.as_str());
    if name.eq_ignore_ascii_case("var") || name.eq_ignore_ascii_case("required") { return 0 }
    let first = start + head[0].len();
    let sibling = SIBLING.get_or_init(|| {
        Regex::new(r"^(?i-u:[ \t\r\n]*(?:[0-9]+|([a-z_$][\w$]*)(?:[ \t\r\n]*\([ \t\r\n]*\))?)[ \t\r\n]*,)").unwrap()
    });
    let Some(prior) = sibling.captures(&source[first..]) else { return first };
    if incomplete_name(&prior) { return 0 }
    first + prior[0].len()
}

// A sibling SQL literal can start with a comma too. Require a final call
// with only simple values before bypassing the parser's boundary checks.
fn ends_with_query_argument(tail: &str) -> bool {
    static CALL: OnceLock<Regex> = OnceLock::new();
    static VALUE: OnceLock<Regex> = OnceLock::new();
    let Some(rest) = skip_cfscript_trivia(tail).strip_prefix(',') else { return false };
    let call = CALL.get_or_init(|| {
        Regex::new(r"^((?i-u:[a-z_$][\w$]*))[ \t\r\n]*\(([^()#]*)\)[ \t\r\n]*\)[ \t\r\n]*#$").unwrap()
    });
    let Some(captures) = call.captures(skip_cfscript_trivia(rest)) else { return false };
    let mut args = skip_cfscript_trivia(&captures[2]);
    if incomplete_query_value(&captures[1], !args.is_empty()) { return false }
    if args.is_empty() { return true }
    let value = VALUE.get_or_init(|| {
        Regex::new(r#"^(?:(?i-u:[a-z_$][\w$]*)|[0-9]+|"[^"]*"|'[^']*')"#).unwrap()
    });
    loop {
        let Some(arg) = value.find(args) else { return false };
        if incomplete_query_value(arg.as_str(), false) { return false }
        args = skip_cfscript_trivia(&args[arg.end()..]);
        if args.is_empty() { return true }
        let Some(rest) = args.strip_prefix(',') else { return false };
        args = skip_cfscript_trivia(rest);
    }
}

static QUERY_NAME: OnceLock<Regex> = OnceLock::new();

fn cfscript_space(character: char) -> bool {
    is_js_space(character) || matches!(character, '\u{200b}' | '\u{2060}')
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum OperandHead {
    Name,
    Named,
    Call,
}

#[derive(Default)]
struct QuotedGroup {
    // A nested #operand# must close separately from its host's arguments.
    closers: Vec<u8>,
    head: Option<OperandHead>,
    operand_start: usize,
    operand_depth: usize,
    extended_operand: bool,
}

#[derive(Default)]
struct Recovery {
    unjoined: HashSet<usize>,
    quoted: HashSet<usize>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum QueryTrailer {
    Literal,
    Arguments,
    ClosedCall,
}

#[derive(Clone, Copy)]
enum QueryHead {
    Paren,
    Argument,
    CommentedArgument,
}

fn scan_interpolation_ranges<T: Copy + Eq + From<u8> + Into<u32>>(
    text: &[T],
    mut query_comments: Option<&mut Vec<Range<usize>>>,
    script_source: Option<(&str, QueryMask)>,
    split_first: bool,
    split_at: Option<&Recovery>,
    tag_starts: Option<&[usize]>,
    query_text_quote: Option<T>,
    mut opaque_queries: Option<&mut Vec<OpaqueQuery>>,
    mut disputes: Option<&mut Vec<QueryDispute>>,
) -> Option<Vec<(Range<usize>, bool)>> {
    static QUERY_PRECEDENCE_SYNTAX: OnceLock<Regex> = OnceLock::new();
    let mut query_head = None;
    let mut query_has_callee_trivia = false;
    let mut query_quote = None;
    let mut query_has_leading_comment = false;
    let mut query_offset = 0;
    let mut query_body = 0;
    // A tentative flat-token end inside a balanced interpolation is code or
    // comment syntax. Discard that evidence when the interpolation fails.
    let mut interpolation_quotes = Vec::new();
    let mut argument_start = 0;
    let mut argument_quote = None;
    let mut before_interpolation = 0;
    let mut can_hide_interpolations = false;
    let mut opaque_interpolations = Vec::new();
    let mut contains_quoted_interpolation = false;
    let mut batch_split = false;
    let mut split_operand = false;
    let mut after_split = false;
    let mut stranded_operand = false;
    let mut plain_argument = false;
    let mut recovery_quote = query_text_quote;
    let mut trailer = None;
    let mut trailer_string = None;
    let mask_mode = script_source.map(|(_, mode)| mode);
    let expanded_callee = matches!(mask_mode, Some(QueryMask::Direct | QueryMask::Batch));
    let check_boundaries = expanded_callee || matches!(mask_mode, Some(QueryMask::DirectSimple | QueryMask::BatchSimple));
    let mut committed_masks = 0;
    let hash = T::from(b'#');
    let single = T::from(b'\'');
    let double = T::from(b'"');
    // The second character of a comment opener identifies its context.
    let slash = T::from(b'/');
    let star = T::from(b'*');
    let mut contexts = Vec::new();
    // Each interpolation inside a quoted string has its own call depth.
    // Parentheses inside its arguments must never close an enclosing call.
    let mut quoted_groups: Vec<QuotedGroup> = Vec::new();
    let mut cursor = 0;
    // In #foo(#bar()#, #baz()#)# a matching ')' joins the fragments back
    // to "foo(". Until then keep any independently balanced spans so an
    // unmatched opener cannot hide a later #live()#.
    let mut ranges = Vec::new();
    let collect_trailer_string = |
        (start, before_string): (usize, usize), end: usize, query_comments: &mut Vec<Range<usize>>,
        ranges: &mut Vec<(Range<usize>, bool)>,
    | {
        // A binding or a sibling query argument can contain live hashes.
        // Each string contributes a disjoint range to this scan.
        let mut comments = Vec::new();
        for (range, joined) in scan_interpolation_ranges(
            &text[start..end], Some(&mut comments), None, false, None, None, None, None, None,
        ).unwrap_or_default() {
            ranges.push((start + range.start..start + range.end, joined));
        }
        query_comments.truncate(before_string);
        query_comments.extend(comments.into_iter().map(|c| start + c.start..start + c.end));
    };
    // Until a join succeeds, its intervening text might be SQL. In particular
    // ## and hashes inside quotes have different meanings in the two contexts.
    let mut retry = Recovery::default();
    // The root can remain unfinished even after a nested operand closes.
    // Retry failed roots without any of their speculative descendants.
    let mut root = 0;
    let mut invalid_quote = false;
    let mut open = Fragment { start: 0, pending: 0, operand: false };
    let mut groups = Vec::new();
    // A group in SQL after #bad(# can look like a nested call. Only
    // alternating fragments can stand alone if the outer join fails.
    let mut standalone = true;
    let mut last_operand = 0;
    let mut after_qualifier = false;
    let mut broken = false;
    let mut incomplete = false;
    let mut comment_depth = 0;
    let mut comment_start = 0;
    let mut comment_hash = 0;
    let mut tag = 0;
    while let Some(&ch) = text.get(cursor) {
        let at = cursor;
        cursor += 1;
        let mut context = contexts.last().copied();
        // Let the normal comment paths below consume trivia before the
        // name and '('. Never look ahead through a comment from each hash.
        if context == Some(hash) && comment_depth == 0 && !b" \t\r\n".map(T::from).contains(&ch)
            && !text[at..].starts_with(&b"<!---".map(T::from))
            && !(ch == slash && text.get(cursor).is_some_and(|&c| c == slash || c == star))
        {
            if let Some(group) = quoted_groups.last_mut().filter(|g| {
                matches!(g.head, Some(OperandHead::Name | OperandHead::Named)) && g.closers.len() == g.operand_depth
            }) {
                let name_unit = |unit: T| {
                    u8::try_from(Into::<u32>::into(unit)).map_or(true, |c| {
                        !c.is_ascii() || c.is_ascii_alphanumeric() || matches!(c, b'$' | b'_' | b'.')
                    })
                };
                if (group.head == Some(OperandHead::Name) || ch == T::from(b'.')) && name_unit(ch) {
                    group.extended_operand |= group.head == Some(OperandHead::Named);
                    group.head = Some(OperandHead::Named);
                    while text.get(cursor).is_some_and(|&c| name_unit(c)) {
                        cursor += 1;
                    }
                    continue;
                }
                // Scan the index with the usual delimiter stack. Resume checking
                // this operand at the matching ']', including any .field or operator.
                if group.head == Some(OperandHead::Named) && ch == T::from(b'[') {
                    group.extended_operand = true;
                    group.closers.push(b']');
                    continue;
                }
                if group.head == Some(OperandHead::Named) && b"&+-*/%^\\".map(T::from).contains(&ch) {
                    group.head = Some(OperandHead::Name);
                    group.extended_operand = true;
                    continue;
                }
                if group.head == Some(OperandHead::Named) && ch == T::from(b'(') {
                    // Keep the existing handling of a call on a single name token.
                    // A longer expression may be SQL, as in #oops(# dbo.[calc](col) FROM t.
                    // Resume checking at operand_depth when the call closes.
                    if !group.extended_operand {
                        group.head = Some(OperandHead::Call);
                    }
                } else if group.head == Some(OperandHead::Named) && ch == hash {
                    // The operand is complete. Still check the next operand's head.
                    group.closers.pop();
                    group.head = None;
                    continue;
                } else {
                    // Replay would expose any comment hash that the split just consumed.
                    if ch != T::from(b',') || comment_hash < group.operand_start {
                        invalid_quote = true;
                    }
                    quoted_groups.pop();
                    contexts.pop();
                    context = contexts.last().copied();
                }
            }
        }
        if let Some(starts) = tag_starts.filter(|_| comment_depth == 0) {
            if context.is_none() && (ch != hash || text.get(cursor) == Some(&hash)) {
                break;
            }
            // Arbitrary text can precede the next CF tag. Stop only if
            // the scanner sees its opening angle outside strings/comments.
            if context == Some(hash) && ch == T::from(b'<') {
                while starts.get(tag).is_some_and(|&pos| pos < at) {
                    tag += 1;
                }
                if starts.get(tag) == Some(&at) {
                    break;
                }
            }
            if context == Some(hash) && ch == T::from(b'>') {
                let next = text[cursor..].iter().copied().find(|ch| !b" \t\r\n".map(T::from).contains(ch));
                if next == Some(T::from(b'<')) {
                    break;
                }
            }
        }
        let script = script_source.is_some() && query_quote.is_none() && context.is_none();
        let qualified = after_qualifier;
        if script && comment_depth == 0 {
            let tag_comment = text[at..].starts_with(&b"<!---".map(T::from));
            if tag_comment || (ch == slash && text.get(cursor).is_some_and(|&c| c == slash || c == star)) {
                match query_head {
                    Some(QueryHead::Paren) if tag_comment || !expanded_callee => query_head = None,
                    Some(QueryHead::Paren) => query_has_callee_trivia = true,
                    Some(QueryHead::Argument) if check_boundaries => query_head = Some(QueryHead::CommentedArgument),
                    Some(QueryHead::Argument) => query_head = None,
                    _ => {}
                }
            } else if let Some((source, _)) = script_source {
                if let Some(character) = source.get(at..).and_then(|rest| rest.chars().next()) {
                    // The CFScript lexer also treats U+200B and U+2060 as whitespace.
                    let space = cfscript_space(character);
                    if !space {
                        let keyword_start = at.saturating_sub(2);
                        let constructor = matches!(character, 'w' | 'W')
                            && source.get(keyword_start..cursor).is_some_and(|word| word.eq_ignore_ascii_case("new"))
                            && source[..keyword_start].chars().next_back().is_none_or(|previous| {
                                cfscript_space(previous) || (previous.is_ascii() && !previous.is_ascii_alphanumeric()
                                    && !matches!(previous, '_' | '$'))
                            });
                        after_qualifier = character == '.' || constructor
                            || (character == ':' && at > 0 && text[at - 1] == T::from(b':'));
                    }
                    // Let the normal scanner consume trivia without looking ahead.
                    // Reprocess the token that interrupts a candidate as ordinary code.
                    match query_head {
                        Some(QueryHead::Paren) => {
                            let simple_space = matches!(character, ' ' | '\t' | '\r' | '\n');
                            if expanded_callee && space && !simple_space {
                                query_has_callee_trivia = true;
                            }
                            if !(simple_space || (expanded_callee && space)) {
                                query_head = (ch == T::from(b'(')).then_some(QueryHead::Argument);
                            }
                        }
                        Some(QueryHead::Argument | QueryHead::CommentedArgument) if !b" \t\r\n".map(T::from).contains(&ch) => {
                            let leading_comment = matches!(query_head, Some(QueryHead::CommentedArgument));
                            query_head = None;
                            if ch == single || ch == double {
                                query_quote = Some(ch);
                                query_has_leading_comment = leading_comment;
                                query_body = cursor;
                                can_hide_interpolations = !query_has_leading_comment && opaque_queries.is_some();
                                continue;
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        if ch == hash && (comment_depth > 0 || context == Some(slash) || context == Some(star)) {
            comment_hash = at;
        }
        if query_quote.is_some() && (ch == hash || ch == single || ch == double) {
            // A speculative #bad(# operand must open its own group first. After
            // #inner()# in #host(#outer(#inner()#, "x")#)#, the continuation still belongs
            // to the enclosing operand when it isn't a standalone fragment.
            let in_operand = groups.last().is_some_and(|&(_, start)| {
                if open.operand { start == open } else { !standalone }
            });
            let argument = mask_mode != Some(QueryMask::Comments) && query_quote == Some(ch)
                && (in_operand || quoted_groups.last().is_some_and(|group| !group.closers.is_empty()))
                && !(context == Some(ch) && text.get(cursor) == Some(&ch));
            let comment = comment_depth > 0 || context == Some(slash) || context == Some(star);
            if query_has_callee_trivia && context.is_some() && query_quote == Some(ch) {
                interpolation_quotes.push(at);
            }
            if argument || comment {
                ranges.push((at..cursor, argument && !comment));
            }
        }
        if (query_comments.is_some() || script_source.is_some()) && (context == Some(hash) || script)
            && text[at..].starts_with(&b"<!---".map(T::from))
        {
            if comment_depth == 0 {
                comment_start = at;
            }
            comment_depth += 1;
            cursor += 4;
        } else if comment_depth > 0 {
            if text[at..].starts_with(&b"--->".map(T::from)) {
                cursor += 3;
                comment_depth -= 1;
                if comment_depth == 0 {
                    if let Some(comments) = &mut query_comments {
                        comments.push(comment_start..cursor);
                    }
                }
            }
        } else if context == Some(slash) {
            // U+2028 and U+2029 end line comments in both UTF-16 tag names and UTF-8 queries.
            let unit: u32 = ch.into();
            let utf8_separator = std::mem::size_of::<T>() == 1
                && unit == 0xe2
                && text.get(cursor) == Some(&T::from(0x80))
                && matches!(text.get(cursor + 1).copied().map(Into::<u32>::into), Some(0xa8 | 0xa9));
            if utf8_separator {
                cursor += 2;
            }
            if utf8_separator || matches!(unit, 0x0a | 0x0d | 0x2028 | 0x2029) {
                contexts.pop();
            }
        } else if context == Some(star) {
            if ch == star && text.get(cursor) == Some(&slash) {
                contexts.pop();
                cursor += 1;
                // In #bad(#fn() /* # */ , the comma cannot belong to the operand.
                // Keep the consumed comment hash out of SQL and resume at the next
                // interpolation. A leading comment uses the existing literal recovery.
                if query_text_quote.is_some() && plain_argument && contexts.len() == 3 && comment_hash >= comment_start &&
                    quoted_groups.last().is_some_and(|group| {
                        group.head == Some(OperandHead::Call) && group.closers.len() == group.operand_depth
                            && group.closers.last() == Some(&b'#')
                    })
                {
                    let next = text[cursor..].iter().copied().find(|ch| !b" \t\r\n".map(T::from).contains(ch));
                    if next == Some(T::from(b',')) {
                        quoted_groups.pop();
                        contexts.pop();
                    }
                }
            }
        } else if context == Some(single) || context == Some(double) {
            if Some(ch) == context {
                if text.get(cursor) == Some(&ch) {
                    cursor += 1;
                } else {
                    contexts.pop();
                    if contexts.len() == 1 {
                        if let (Some((start, before_string)), Some(query_comments)) =
                            (trailer_string.take(), query_comments.as_deref_mut())
                        {
                            collect_trailer_string((start, before_string), at, query_comments, &mut ranges);
                        }
                    }
                }
            } else if ch == hash {
                if text.get(cursor) == Some(&hash) {
                    cursor += 1;
                } else {
                    contains_quoted_interpolation |= can_hide_interpolations;
                    contexts.push(hash);
                    quoted_groups.push(QuotedGroup::default());
                }
            }
        } else if script && !qualified && (ch == T::from(b'q') || ch == T::from(b'Q')) {
            let (source, _) = script_source.unwrap();
            if source[..at].chars().next_back().is_none_or(|c| {
                cfscript_space(c) || (c < '\u{7f}' && !c.is_ascii_alphanumeric() && !matches!(c, '_' | '.' | '$'))
            }) {
                let re = QUERY_NAME.get_or_init(|| Regex::new(r"^(?i-u:queryexecute\b)").unwrap());
                if let Some(found) = re.find(&source[at..]) {
                    query_offset = at;
                    cursor = at + found.end();
                    query_head = Some(QueryHead::Paren);
                    query_has_callee_trivia = false;
                }
            }
        } else if context.is_none() && query_quote == Some(ch) {
            if text.get(cursor) == Some(&ch) {
                cursor += 1;
            } else {
                let pending = &ranges[committed_masks..];
                let query_literal = !query_has_callee_trivia || ends_first_argument(&script_source.unwrap().0[cursor..]);
                let opaque_start = opaque_queries.as_ref().map(|queries| queries.len());
                // Preserve the argument quotes when the flat query lexer
                // already reaches the closing quote using only comment masks.
                let comments_suffice = query_literal && pending.iter().any(|(_, argument)| *argument)
                    && query_text_end(text, query_body, at, pending.iter().filter_map(|(mark, argument)| {
                        (!argument).then_some(mark.start)
                    })) == Some(at);
                if !query_literal {
                    // An unmatched comment hash can make the flat SQL lexer swallow
                    // the next query. Shield the callee rather than changing an
                    // ordinary string that may also parse as concatenated SQL.
                    let ordinary_call = pending.iter().any(|(_, argument)| !*argument)
                        && query_text_end(text, query_body, at, std::iter::empty()).is_none()
                        && query_text_end(text, query_body, at, pending.iter().filter_map(|(mark, argument)| {
                            (!argument).then_some(mark.start)
                        })) == Some(at);
                    ranges.truncate(committed_masks);
                    if ordinary_call {
                        ranges.push((query_offset..query_offset + 1, false));
                    }
                } else if comments_suffice {
                    let mut keep = committed_masks;
                    for index in committed_masks..ranges.len() {
                        if !ranges[index].1 {
                            ranges.swap(keep, index);
                            keep += 1;
                        }
                    }
                    ranges.truncate(keep);
                } else if (!pending.is_empty() || batch_split || check_boundaries)
                    && mask_mode != Some(QueryMask::Comments)
                    && query_text_end(text, query_body, at, pending.iter().map(|(mark, _)| mark.start)) != Some(at)
                {
                    // Leave the query open so the caller can discard tentative masks
                    // after speculative interpolation recovery has settled.
                    if check_boundaries || batch_split {
                        break;
                    }
                    // Restore the original direct comment mask for this closed literal.
                    ranges.truncate(committed_masks);
                    if mask_mode == Some(QueryMask::DirectLegacy) {
                        let literal = &script_source.unwrap().0[query_offset..cursor];
                        for (mark, _) in scan_interpolation_ranges(
                            &text[query_offset..cursor], None, Some((literal, QueryMask::Comments)), false, None, None, None, None, None,
                        ).unwrap_or_default() {
                            ranges.push((mark.start + query_offset..mark.end + query_offset, false));
                        }
                    }
                }
                if query_literal && can_hide_interpolations && !opaque_interpolations.is_empty() {
                    // Avoid a string which is only part of a dynamic first argument.
                    let next = text[cursor..].iter().copied().find(|ch| !b" \t\r\n".map(T::from).contains(ch));
                    if next.is_some_and(|ch| b",)".map(T::from).contains(&ch)) {
                        if let (Some(queries), Some((source, _))) = (&mut opaque_queries, script_source) {
                            // A competing string parse can gain dynamic precedence here.
                            // Check the full literal, including quotes and sibling spans.
                            let precedence = QUERY_PRECEDENCE_SYNTAX.get_or_init(|| {
                                Regex::new(r"[{}]|(?i-u:\b(?:new|property|throw)\b)").unwrap()
                            });
                            if !precedence.is_match(&source[query_body..at]) {
                                queries.push(OpaqueQuery {
                                    body: query_body..at,
                                    interpolations: std::mem::take(&mut opaque_interpolations),
                                });
                            }
                        }
                    }
                }
                if let Some(disputes) = &mut disputes {
                    if query_has_callee_trivia && query_literal &&
                        (ranges.len() > committed_masks || opaque_queries.as_ref().map(|queries| queries.len()) != opaque_start)
                    {
                        if let Some(early_close) = query_text_end(text, query_body, at, std::iter::empty())
                            .filter(|&end| end < at)
                        {
                            let source = script_source.unwrap().0;
                            // A CFScript expression can continue after the earlier literal.
                            // Require the original tree to own both sides of such a split.
                            let requires_original_boundary = !ends_first_argument(&source[early_close + 1..=at]);
                            // A quoted argument followed by another argument of the same
                            // balanced call can look like two queries to the flat lexer.
                            let index = interpolation_quotes.iter().position(|&q| q == early_close);
                            let continued = index.filter(|_| !requires_original_boundary && argument_quote == Some(early_close))
                                .and_then(|n| interpolation_quotes.get(n + 1))
                                .is_some_and(|&end| !source[early_close + 1..end].contains('#')
                                    && ends_with_query_argument(&source[end + 1..at]));
                            if !continued {
                                disputes.push(QueryDispute {
                                    literal: query_body - 1..cursor,
                                    early_close,
                                    requires_original_boundary,
                                    unproved: !requires_original_boundary && index.is_none(),
                                });
                            }
                        }
                    }
                }
                can_hide_interpolations = false;
                opaque_interpolations.clear();
                committed_masks = ranges.len();
                batch_split = false;
                query_quote = None;
                interpolation_quotes.clear();
                argument_quote = None;
                query_has_leading_comment = false;
            }
        } else if context.is_none() && (split_operand || stranded_operand) && (ch == single || ch == double) && recovery_quote == Some(ch) {
            if text.get(cursor) == Some(&ch) {
                cursor += 1;
            } else {
                // A stranded operand may precede a separate statement. Only enter
                // the trailer when the quote closes an enclosing interpolation.
                if stranded_operand && !split_operand {
                    stranded_operand = false;
                    let next = text[cursor..].iter().copied().find(|ch| !b") \t\r\n".map(T::from).contains(ch));
                    if next != Some(hash) {
                        continue;
                    }
                }
                // A broken interpolation can make the flat query token overrun its
                // closing quote. Read the enclosing CFScript until its closing hash.
                recovery_quote = None;
                split_operand = false;
                trailer = Some(QueryTrailer::Literal);
                broken = false;
                root = at;
                contexts.push(hash);
            }
        } else if !script && ch == hash {
            if context == Some(hash) {
                if contexts.len() > 1 {
                    if let Some(group) = quoted_groups.last_mut().filter(|group| {
                        (query_comments.is_some() || query_quote.is_some()) && mask_mode != Some(QueryMask::Comments)
                            && !group.closers.is_empty() && !split_at.is_some_and(|set| set.quoted.contains(&root))
                    }) {
                        can_hide_interpolations = false;
                        if group.closers.last() == Some(&b'#') {
                            group.closers.pop();
                        } else {
                            if group.head.is_none() {
                                if split_at.is_none() && trailer.is_none() {
                                    retry.quoted.insert(root);
                                }
                                group.head = Some(OperandHead::Name);
                                group.operand_start = cursor;
                                group.operand_depth = group.closers.len() + 1;
                                group.extended_operand = false;
                            }
                            group.closers.push(b'#');
                        }
                        continue;
                    }
                    quoted_groups.pop();
                    contexts.pop();
                    continue;
                }
                if let Some(state) = trailer {
                    if state == QueryTrailer::Literal {
                        break;
                    }
                    if state == QueryTrailer::ClosedCall && groups.is_empty() {
                        contexts.pop();
                        trailer = None;
                    } else {
                        contexts.push(hash);
                        quoted_groups.push(QuotedGroup::default());
                    }
                    continue;
                }
                contexts.pop();
                let balanced = groups.last().map(|&(_, start)| start) != Some(open);
                let balanced_interpolation = !broken && balanced && standalone && groups.is_empty() && !invalid_quote;
                if balanced_interpolation {
                    retry.quoted.remove(&root);
                }
                let complete_interpolation = balanced_interpolation && !incomplete;
                if query_has_callee_trivia && !complete_interpolation {
                    interpolation_quotes.truncate(before_interpolation);
                }
                if can_hide_interpolations {
                    // A joined or repaired expression can include intervening SQL.
                    if !complete_interpolation {
                        can_hide_interpolations = false;
                    } else if contains_quoted_interpolation {
                        opaque_interpolations.push(root..cursor);
                    }
                }
                if !broken && balanced && standalone && script_source.is_none() {
                    retry.unjoined.remove(&open.start);
                    ranges.truncate(open.pending);
                    ranges.push((open.start..at, last_operand > open.start));
                }
                // On a failed join, retry with the first unmatched
                // expression ending here and the following SQL opaque.
                if !balanced && ((split_first && open.start == 1) || split_at.is_some_and(|set| set.unjoined.contains(&open.start))) {
                    after_split = query_text_quote.is_some() && split_at.is_some();
                    groups.clear();
                    continue;
                }
                if !groups.is_empty() {
                    // Scan the intervening operand as code too. If it ends
                    // with a dangling operator, start fresh at this hash.
                    let operand = !balanced || !open.operand;
                    if operand {
                        last_operand = at;
                        let next = text[cursor..].iter().copied().find(|ch| !b" \t\r\n".map(T::from).contains(ch));
                        // A fresh hash after an unclosed group can be SQL. Leave the
                        // query open for legacy replay when leading trivia enabled it.
                        if query_has_leading_comment && !balanced && next == Some(hash) {
                            break;
                        }
                        if next == query_quote || next.is_none_or(|ch| b",#)]}".map(T::from).contains(&ch)) {
                            groups.clear();
                            continue;
                        }
                    } else if incomplete {
                        // Keep the split if replay would expose a consumed comment hash.
                        if let Some((_, root_open)) = groups.first().filter(|_| comment_hash >= open.start) {
                            retry.unjoined.remove(&root_open.start);
                            split_operand = true;
                        }
                        groups.clear();
                    }
                    if !balanced && query_comments.is_some() && split_at.is_none() && groups[0].1 == open {
                        retry.unjoined.insert(open.start);
                    }
                    incomplete = false;
                    standalone = !standalone;
                    open = Fragment { start: cursor, pending: ranges.len(), operand };
                    contexts.push(hash);
                }
            } else if text.get(cursor) == Some(&hash) {
                after_split = false;
                cursor += 1;
            } else {
                // On replay of an unmatched #bad(#fn()#, SQL(), #live()#, the
                // operand's closing hash must not start an expression with a comma.
                if after_split {
                    after_split = false;
                    if text[at - 1] == T::from(b')') && text.get(cursor) == Some(&T::from(b',')) {
                        let next = text[cursor + 1..].iter().copied().find(|ch| !b" \t\r\n".map(T::from).contains(ch));
                        if next.is_some_and(|ch| u8::try_from(Into::<u32>::into(ch))
                            .is_ok_and(|c| c.is_ascii_alphabetic() || c == b'_')) {
                            stranded_operand = true;
                            continue;
                        }
                    }
                }
                root = at;
                if query_has_callee_trivia && query_quote.is_some() && argument_quote.is_none() {
                    argument_start = query_argument_start(script_source.unwrap().0, cursor);
                }
                before_interpolation = interpolation_quotes.len();
                invalid_quote = false;
                contains_quoted_interpolation = false;
                open = Fragment { start: cursor, pending: ranges.len(), operand: false };
                standalone = true;
                broken = false;
                contexts.push(hash);
            }
        } else if (script || context == Some(hash)) && (ch == single || ch == double) {
            if trailer == Some(QueryTrailer::Literal) {
                break;
            }
            if trailer.is_some() && contexts.len() == 1 {
                if let Some(comments) = query_comments.as_deref() {
                    trailer_string = Some((cursor, comments.len()));
                }
            }
            if query_text_quote.is_some() && contexts.len() == 1 {
                let before = text[..at].iter().rev().copied().find(|ch| !b" \t\r\n".map(T::from).contains(ch));
                plain_argument = before == Some(T::from(b'('));
            }
            if argument_quote.is_none() && query_has_callee_trivia && query_quote == Some(ch) && contexts.len() == 1
                && groups.last().is_some_and(|&(close, _)| close == T::from(b')')) && argument_start > root
                && skip_cfscript_trivia(&script_source.unwrap().0[argument_start..at]).is_empty()
            {
                argument_quote = Some(at);
            }
            argument_start = 0;
            incomplete = false;
            contexts.push(ch);
        } else if (script || context == Some(hash)) && ch == slash && text.get(cursor).is_some_and(|&c| c == slash || c == star) {
            comment_start = at;
            contexts.push(text[cursor]);
            cursor += 1;
        } else if (query_comments.is_some() || query_quote.is_some()) && contexts.len() > 1 && context == Some(hash) {
            if let Some(group) = quoted_groups.last_mut() {
                if b"([{".map(T::from).contains(&ch) {
                    group.closers.push(if ch == T::from(b'(') { b')' } else if ch == T::from(b'[') { b']' } else { b'}' });
                } else if b")]}".map(T::from).contains(&ch) && group.closers.pop().map(T::from) != Some(ch) {
                    can_hide_interpolations = false;
                    invalid_quote |= group.head.is_some();
                    group.closers.clear();
                }
            }
        } else if (query_comments.is_some() || query_quote.is_some()) && contexts.len() == 1 && context == Some(hash) && !broken {
            if trailer.is_some() && groups.is_empty() {
                if ch == T::from(b',') {
                    trailer = Some(QueryTrailer::Arguments);
                } else if ch == T::from(b';') {
                    break;
                }
            }
            if trailer == Some(QueryTrailer::Literal) && ch != T::from(b')') && !b" \t\r\n".map(T::from).contains(&ch) {
                break;
            }
            if !b" \t\r\n".map(T::from).contains(&ch) {
                incomplete = b"=+-&*/%?:!<>".map(T::from).contains(&ch)
                    && !((ch == T::from(b'+') || ch == T::from(b'-')) && text[at - 1] == ch);
            }
            if trailer.is_none() && ch == T::from(b',') && open.operand && groups.last().map(|&(_, start)| start) != Some(open) {
                // A comma can separate nested arguments but cannot occur
                // at the top level of a single hash operand. In a batch,
                // confirm this literal's close before masking its siblings.
                if query_has_leading_comment {
                    break;
                }
                batch_split = mask_mode == Some(QueryMask::BatchLegacy);
                split_operand = true;
                // Keep this split if replay would expose a comment's hash in the operand as SQL.
                if let Some((_, root_open)) = groups.first().filter(|_| comment_hash >= open.start) {
                    retry.unjoined.remove(&root_open.start);
                }
                groups.clear();
                contexts.pop();
            } else if ch == T::from(b'(') || ch == T::from(b'[') || ch == T::from(b'{') {
                let close = if ch == T::from(b'(') { b')' } else if ch == T::from(b'[') { b']' } else { b'}' };
                groups.push((T::from(close), open));
            } else if ch == T::from(b')') || ch == T::from(b']') || ch == T::from(b'}') {
                match groups.pop() {
                    Some((close, start)) if close == ch => open = start,
                    None if trailer.is_some() && ch == T::from(b')') => trailer = Some(QueryTrailer::ClosedCall),
                    None if trailer == Some(QueryTrailer::ClosedCall) => {}
                    _ if trailer.is_some() => break,
                    _ => {
                        broken = true;
                        groups.clear();
                    }
                }
            }
        }
    }
    // The flat query token can end just before the next argument's quote.
    if contexts.len() == 2 && contexts.last().copied() == query_text_quote {
        if let (Some(string), Some(query_comments)) = (trailer_string, query_comments.as_deref_mut()) {
            collect_trailer_string(string, text.len(), query_comments, &mut ranges);
        }
    }
    if !retry.unjoined.is_empty() || !retry.quoted.is_empty() {
        // Discard speculative spans and comment masks together. Split every
        // unmatched outer opener in one rescan, never once per broken group.
        if let Some(comments) = &mut query_comments {
            comments.clear();
        }
        if let Some(queries) = opaque_queries {
            queries.clear();
        }
        if let Some(boundaries) = &mut disputes {
            boundaries.clear();
        }
        return scan_interpolation_ranges(
            text, query_comments, script_source, split_first, Some(&retry), tag_starts, query_text_quote, None, disputes,
        );
    }
    if check_boundaries && query_quote.is_some() {
        if let Some(queries) = opaque_queries {
            queries.clear();
        }
        return None;
    }
    // Commit masks only after seeing the end of the query string.
    if script_source.is_some() {
        ranges.truncate(committed_masks);
    }
    Some(ranges)
}

struct QueryExpression<'t> {
    range: Range<usize>,
    text: Cow<'t, str>,
    owner: u32,
    joined: bool,
    site: usize,
}

struct QueryLine {
    nested: bool,
    joined: bool,
    range: Range<usize>,
    first: usize,
    expression: usize,
    rejected: bool,
    line: u32,
    column: i64,
    owner: u32,
}

pub struct Walker<'t> {
    src: &'t str,
    file_path: &'t str,
    /// cfquery: callTypes only, no cfscript branches.
    query: bool,
    line_starts: util::LineStarts,
    arena: Arena,
    node_id_allocator: ids::NodeIdAllocator,
    tables: Tables,
    stack: Vec<Scope>,
    /// Node id per row, and per id the first node's kind and name (what
    /// `nodesById` returns: a scope pushed for a node whose id an earlier
    /// node already holds reads the earlier one, as buildQualifiedName and
    /// isInsideClassLikeNode do).
    row_ids: Vec<String>,
    first_by_id: HashMap<String, (&'static str, String)>,
    /// The comment named children seen by the open child scans, one run per
    /// scan, stacked: a scan owns `comments[base..]` while it runs and
    /// truncates back to `base` at its end.
    comments: Vec<Node<'t>>,
    /// The `decorator` named children seen by the open child scans, stacked
    /// as `comments` is (see [`Decos`]).
    decorators: Vec<Node<'t>>,
    /// Built on the first instantiation or decorator (see [`Punct`]).
    punct: Option<Punct>,
    vue_store_file: Option<bool>,
    later_exports: OnceCell<HashSet<&'t str>>,
    query_expressions: Vec<QueryExpression<'t>>,
    query_lines: Option<&'t [QueryLine]>,
    /// A shape the grammar cannot produce was met: the file is the wasm
    /// extractor's.
    unsupported: bool,
}

pub fn extract(file_path: &str, source: &str, language: &str) -> Result<EmitOut, String> {
    extract_impl(file_path, source, language, None)
}

fn extract_impl(file_path: &str, source: &str, language: &str, mut query_lines: Option<&mut [QueryLine]>) -> Result<EmitOut, String> {
    let query = match language {
        "cfscript" => false,
        "cfquery" => true,
        _ => return Err(format!("cfscript walker does not handle language: {language}")),
    };
    let grammar = crate::langs::grammar_for(language).ok_or_else(|| format!("no {language} grammar"))?;
    let t0 = std::time::Instant::now();
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language({language}) failed: {e}"))?;
    let tree = if query {
        crate::tree::parse(&mut parser, source, language)?
    } else {
        parse_query_masks(&mut parser, source, query_lines.as_deref(), language)?
    };
    if let Some(lines) = query_lines.as_deref_mut().filter(|_| tree.root_node().has_error()) {
        // Recovery can put the next wrapper inside an ERROR or read
        // it as arguments. Accept only a clean pair at the exact offsets.
        for line in lines.iter_mut() {
            line.rejected = true;
        }
        let mut pending = vec![tree.root_node()];
        while let Some(node) = pending.pop() {
            if !node.has_error() && matches!(node.kind(), "parenthesized_expression" | "arguments") {
                if let Some(line) = lines.get_mut(node.start_position().row) {
                    if node.start_byte() + 1 == line.range.start && node.end_byte() == line.range.end + 1 {
                        line.rejected = false;
                        continue;
                    }
                }
            }
            pending.extend(node.named_children(&mut node.walk()));
        }
    }

    let mut w = Walker {
        src: source,
        file_path,
        query,
        line_starts: util::line_starts(source),
        arena: Arena::default(),
        node_id_allocator: ids::NodeIdAllocator::default(),
        tables: Tables::default(),
        stack: Vec::new(),
        row_ids: Vec::new(),
        first_by_id: HashMap::new(),
        comments: Vec::new(),
        decorators: Vec::new(),
        punct: None,
        vue_store_file: None,
        later_exports: OnceCell::new(),
        query_expressions: Vec::new(),
        query_lines: query_lines.as_deref(),
        unsupported: false,
    };

    // File node (TreeSitterExtractor.extract): id `file:<path>`, endLine =
    // `source.split('\n').length`, isExported explicitly false, no docstring.
    let line_count = source.bytes().filter(|b| *b == b'\n').count() as u32 + 1;
    let base_name = crate::jspath::basename_utf8(file_path);
    let mut flags = BoolFlags::default();
    flags.set(FLAG_IS_EXPORTED, false);
    let file_id = ids::file_node_id(file_path);
    let id_ref = w.arena.put(&file_id);
    let name_ref = w.arena.put(base_name);
    let qn_ref = w.arena.put(file_path);
    w.tables.push_node(&NodeRow {
        kind: node_kind_index("file").unwrap(),
        visibility: 0,
        flags,
        start_line: 1,
        end_line: line_count,
        start_column: 0,
        end_column: 0,
        name: name_ref,
        qualified_name: qn_ref,
        id: id_ref,
        docstring: NONE_STR,
        signature: NONE_STR,
        decorators: NONE_STR,
        type_parameters: NONE_STR,
        return_type: NONE_STR,
        extra_json: NONE_STR,
    });
    w.first_by_id.insert(file_id.clone(), ("file", base_name.to_string()));
    w.row_ids.push(file_id);
    w.stack.push(Scope { row: 0, kind: "file", name: base_name.to_string() });

    // No packageTypes; flushFnRefCandidates / flushValueRefs emit nothing (no
    // FN_REF_SPECS entry, not a VALUE_REF_LANGS member); no CommonJS refs.
    let mut cursor = tree.root_node().walk();
    w.visit(&mut cursor, Ctx { parent: None, doc: Doc::Run(0, 0), decorators: NO_DECOS });
    w.stack.pop();
    w.extract_query_calls()?;

    if w.unsupported {
        return Err("defer: cfscript shape outside the ported surface — wasm is canonical".to_string());
    }
    // TreeSitterExtractor.extract: a tree with an error that gave no symbol
    // carries the reference's parse warning. Every node but the file node is
    // a symbol (an import too); cfscript and cfquery have no re-export
    // imports to discount.
    let errors = if tree.root_node().has_error() && w.tables.node_count <= 1 {
        w.arena.put(&crate::tree::no_symbols_warning(file_path))
    } else {
        NONE_STR
    };
    let duration_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let meta = build_meta(&w.tables, w.arena.len(), errors, duration_ms);
    Ok(EmitOut {
        meta,
        nodes: w.tables.nodes,
        edges: w.tables.edges,
        refs: w.tables.refs,
        arena: w.arena.into_vec(),
    })
}

impl<'t> Walker<'t> {
    fn text(&self, node: Node) -> &'t str {
        &self.src[node.byte_range()]
    }
    fn line_of(&self, node: Node) -> u32 {
        node.start_position().row as u32 + 1
    }
    fn col_of(&self, node: Node) -> u32 {
        util::col16(self.src, &self.line_starts, node.start_position().row, node.start_byte())
    }
    fn end_col_of(&self, node: Node) -> u32 {
        util::col16(self.src, &self.line_starts, node.end_position().row, node.end_byte())
    }
    fn top_row(&self) -> u32 {
        self.stack.last().map(|s| s.row).unwrap_or(0)
    }

    /// isInsideClassLikeNode: the stack top's kind is class-like (the file
    /// node never is).
    fn inside_class_like(&self) -> bool {
        matches!(
            self.stack.last().map(|s| s.kind),
            Some("class" | "struct" | "union" | "interface" | "trait" | "enum" | "module" | "enum_member")
        )
    }

    /// Push the scope of a created row, as `nodeStack.push(id)` makes it:
    /// its kind and name are those of the first node with its id.
    fn push_scope(&mut self, row: u32) {
        let (kind, name) = self
            .first_by_id
            .get(&self.row_ids[row as usize])
            .map(|(k, n)| (*k, n.clone()))
            .unwrap_or(("file", String::new()));
        self.stack.push(Scope { row, kind, name });
    }

    fn push_ref(&mut self, from_row: u32, name: &str, kind: &str, at: Node) {
        let name_ref = self.arena.put(name);
        self.tables.push_ref(&RefRow {
            from_idx: from_row,
            kind: edge_kind_index(kind).unwrap(),
            line: self.line_of(at),
            column: self.col_of(at),
            reference_name: name_ref,
            candidates: NONE_STR,
            from_id_str: NONE_STR,
        });
    }

    // --- getPrecedingDocstring -----------------------------------------------

    /// getPrecedingDocstring for `node`, from the run its scan carried, or
    /// the shared tree walk for a node reached outside one.
    fn docstring(&self, node: Node<'t>, ctx: Ctx<'t>) -> Option<String> {
        match ctx.doc {
            Doc::Run(lo, hi) => {
                let doc = if lo >= hi {
                    None
                } else {
                    let mut joined = String::new();
                    for (i, c) in self.comments[lo..hi].iter().enumerate() {
                        if i > 0 {
                            joined.push('\n');
                        }
                        joined.push_str(&clean_comment_markers(&self.src[c.byte_range()]));
                    }
                    Some(js_trim(&joined).to_string())
                };
                // Debug builds (the crate's unit tests) check the carried run
                // against the reference's walk on every declaration.
                debug_assert_eq!(doc, preceding_docstring(node, self.src));
                doc
            }
            Doc::Walk => preceding_docstring(node, self.src),
        }
    }

    /// The parent the scan carried, or the tree's for a node reached outside
    /// one (only the rare JS-store paths).
    fn parent_of(node: Node<'t>, ctx: Ctx<'t>) -> Option<Node<'t>> {
        match ctx.doc {
            Doc::Walk if ctx.parent.is_none() => node.parent(),
            _ => ctx.parent,
        }
    }

    // --- child scans ---------------------------------------------------------

    /// Visit each named child of the cursor's node (dispatchNode when `body`
    /// is false, visitForCallsAndStructure when true), carrying its [`Ctx`]:
    /// the parent, its comment run (the parent's own run when the parent is
    /// a docstring wrapper, where getPrecedingDocstring's climb lands), and
    /// the decorators right before it. The cursor is left on the node.
    ///
    /// Both runs are the reference's `previousNamedSibling` walks, read in
    /// one pass over the children instead of one walk back per declaration:
    /// tree-sitter answers a node's previous named sibling from its parent's
    /// children in order (`ts_node__prev_sibling`), which is this scan's
    /// order, for a node of any width. A zero-width MISSING child is a named
    /// child like any other here and there: it ends a run as it ends the
    /// reference's walk.
    fn scan_children(&mut self, cursor: &mut TreeCursor<'t>, parent_ctx: Ctx<'t>, body: bool) {
        stack_guard!();
        let parent = cursor.node();
        let wrapper = is_docstring_wrapper(parent.kind());
        let base = self.comments.len();
        let deco_base = self.decorators.len();
        if !cursor.goto_first_child() {
            return;
        }
        loop {
            let child = cursor.node();
            if child.is_named() {
                let hi = self.comments.len();
                let deco_hi = self.decorators.len();
                let doc = if wrapper { parent_ctx.doc } else { Doc::Run(base, hi) };
                let ctx = Ctx { parent: Some(parent), doc, decorators: Decos(deco_base, deco_hi) };
                if body {
                    self.visit_body(cursor, ctx);
                } else {
                    self.visit(cursor, ctx);
                }
                // The child's own scans pushed above `hi`; drop them.
                self.comments.truncate(hi);
                self.decorators.truncate(deco_hi);
                if is_comment_kind(child.kind()) {
                    self.comments.push(child);
                } else {
                    self.comments.truncate(base);
                }
                // extractDecoratorsFor's walk back goes on over `decorator`,
                // `annotation` and `marker_annotation` (only the first is a
                // kind of these grammars) and stops at anything else.
                if is_preceding_decorator_kind(child.kind()) {
                    self.decorators.push(child);
                } else {
                    self.decorators.truncate(deco_base);
                }
            }
            if !cursor.goto_next_sibling() {
                break;
            }
        }
        cursor.goto_parent();
        self.comments.truncate(base);
        self.decorators.truncate(deco_base);
    }

    /// visitFunctionBody(`node`): the body walker on `node` itself and down,
    /// with a cursor of its own (one per walked body, never per node).
    fn visit_function_body(&mut self, node: Node<'t>, ctx: Ctx<'t>) {
        let mut cursor = node.walk();
        self.visit_body(&mut cursor, ctx);
    }

    // --- dispatchNode ----------------------------------------------------------

    /// `cursor` is on the visited node on entry and is left there.
    fn visit(&mut self, cursor: &mut TreeCursor<'t>, ctx: Ctx<'t>) {
        stack_guard!();
        let node = cursor.node();
        let kind = node.kind();
        // `assignment_expression` → extractAssignedObjectOwner: no owned
        // object literals outside TS/JS (ownsObjectLiterals), and
        // extractModuleValueMembers stops at the same test — a no-op.
        if self.query {
            // cfqueryExtractor: importTypes (`<cfinclude>`), callTypes, instantiations.
            match kind {
                "cf_selfclose_tag" => self.extract_import(node),
                "call_expression" => self.extract_call(node),
                _ if is_instantiation_kind(kind) => self.extract_instantiation(node),
                _ => {}
            }
            self.scan_children(cursor, ctx, false);
            return;
        }
        let mut skip_children = false;
        match kind {
            // functionTypes: a method when the stack top is class-like and
            // the type is a methodTypes member too.
            _ if is_function_type(kind) => {
                if self.inside_class_like() && kind == "function_declaration" {
                    self.extract_method(node, ctx);
                } else {
                    self.extract_function(node, None, ctx);
                }
                skip_children = true;
            }
            // classTypes: classifyClassNode reads child(0), named or not.
            "component" => {
                if node.child(0).is_some_and(|c| c.kind() == "interface") {
                    self.extract_interface(node, ctx);
                } else {
                    self.extract_class(node, ctx);
                }
                skip_children = true;
            }
            // methodTypes not in functionTypes (no classifyMethodNode).
            "method_definition" => {
                self.extract_method(node, ctx);
                skip_children = true;
            }
            "property_declaration" if self.inside_class_like() => {
                // propertyBodies is C#/VB.NET-only: nothing more is walked.
                self.extract_property(node, ctx);
                skip_children = true;
            }
            "variable_declaration" if !self.inside_class_like() => {
                self.extract_variable(node, ctx);
                skip_children = true;
            }
            "import_statement" | "include_statement" => self.extract_import(node),
            "call_expression" => self.extract_call(node),
            "query_text" => self.collect_query_expressions(node),
            // findAnonymousClassBody: no `class_body` / `declaration_list`
            // child exists in this grammar.
            _ if is_instantiation_kind(kind) => self.extract_instantiation(node),
            _ => {}
        }
        if !skip_children {
            self.scan_children(cursor, ctx, false);
        }
    }

    // --- visitFunctionBody (visitForCallsAndStructure) ------------------------

    fn visit_body(&mut self, cursor: &mut TreeCursor<'t>, ctx: Ctx<'t>) {
        stack_guard!();
        let node = cursor.node();
        let kind = node.kind();
        // `variable_declarator` → extractLocalObjectOwner and
        // `assignment_expression` → extractAssignedObjectOwner: TS/JS owners
        // only (ownsObjectLiterals), false here.
        // A CFML `include "x.cfm";` in a function body (#2651); the walk
        // goes on below it.
        if kind == "include_statement" && !self.query {
            self.extract_import(node);
        }
        if kind == "call_expression" {
            self.extract_call(node);
        } else if !self.query && kind == "query_text" {
            self.collect_query_expressions(node);
        } else if is_instantiation_kind(kind) {
            self.extract_instantiation(node);
        }
        // No extractBareCall, static member reads, member reads, type
        // annotations (none of their language sets).
        if is_function_type(kind) {
            let name = self.extract_name(node);
            if !name.is_empty() && name != "<anonymous>" {
                self.extract_function(node, None, ctx);
                return;
            }
            // reactHookBoundName / curriedWrapperBoundName /
            // declaratorBoundFunction are JS-only, constructorMember needs an
            // owned object: an anonymous function's calls are the enclosing
            // scope's.
        }
        if kind == "component" {
            if node.child(0).is_some_and(|c| c.kind() == "interface") {
                self.extract_interface(node, ctx);
            } else {
                self.extract_class(node, ctx);
            }
            return;
        }
        self.scan_children(cursor, ctx, true);
    }

    // --- createNode --------------------------------------------------------------
    // No resolveBody (endLine is the node's), no extractModifiers, no
    // value-ref capture (not a VALUE_REF_LANGS member), no scopeDeclarations
    // (TS/JS only).

    fn create_node(&mut self, kind: &'static str, name: &str, node: Node<'t>, extra: Extra) -> Option<u32> {
        if name.is_empty() {
            return None;
        }
        let start_line = self.line_of(node);
        let column = self.col_of(node);
        let id = self.node_id_allocator.generate(self.file_path, kind, name, start_line, column);

        // buildQualifiedName: the non-file stack names joined `::`.
        let mut qualified = String::new();
        for s in &self.stack {
            if s.kind != "file" {
                qualified.push_str(&s.name);
                qualified.push_str("::");
            }
        }
        qualified.push_str(name);

        let mut flags = BoolFlags::default();
        if let Some(v) = extra.is_exported {
            flags.set(FLAG_IS_EXPORTED, v);
        }
        if let Some(v) = extra.is_static {
            flags.set(FLAG_IS_STATIC, v);
        }
        let name_ref = self.arena.put(name);
        let qn_ref = self.arena.put(&qualified);
        let id_ref = self.arena.put(&id);
        let doc_ref = match &extra.docstring {
            Some(d) => self.arena.put(d),
            None => NONE_STR,
        };
        let sig_ref = match &extra.signature {
            Some(s) => self.arena.put(s),
            None => NONE_STR,
        };
        let row = self.tables.push_node(&NodeRow {
            kind: node_kind_index(kind).unwrap(),
            visibility: extra.visibility,
            flags,
            start_line,
            end_line: node.end_position().row as u32 + 1,
            start_column: column,
            end_column: self.end_col_of(node),
            name: name_ref,
            qualified_name: qn_ref,
            id: id_ref,
            docstring: doc_ref,
            signature: sig_ref,
            decorators: NONE_STR,
            type_parameters: NONE_STR,
            return_type: NONE_STR,
            extra_json: NONE_STR,
        });
        self.first_by_id.entry(id.clone()).or_insert_with(|| (kind, name.to_string()));
        self.row_ids.push(id);

        // Containment edge from the stack top (never empty — the file node).
        let parent_row = self.top_row();
        self.tables.push_edge(&EdgeRow {
            source_idx: parent_row,
            target_idx: row,
            kind: edge_kind_index("contains").unwrap(),
            provenance: 0,
            line: NONE,
            column: NONE,
            metadata_json: NONE_STR,
            source_id_str: NONE_STR,
            target_id_str: NONE_STR,
        });
        Some(row)
    }

    // --- cfscript.ts hooks ---------------------------------------------------------

    /// extractName: the `name` field's text; a function expression or arrow
    /// without one is `<anonymous>`; else the first identifier-like named
    /// child; else `<anonymous>`. (The C/C++/Lua declarator unwraps name node
    /// kinds this grammar does not have.)
    fn extract_name(&self, node: Node<'t>) -> String {
        if let Some(name) = node.child_by_field_name("name") {
            return self.text(name).to_string();
        }
        if matches!(node.kind(), "arrow_function" | "function_expression" | "generator_function") {
            return "<anonymous>".to_string();
        }
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.is_named()
                    && matches!(child.kind(), "identifier" | "type_identifier" | "simple_identifier" | "constant")
                {
                    return self.text(child).to_string();
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        "<anonymous>".to_string()
    }

    /// cfmlVisibility: the first `access_type` child (any child) whose text
    /// is public / private / package (internal) / remote (public); the
    /// others (`static`, `final`, `abstract`) are passed over.
    fn visibility(&self, node: Node<'t>) -> u8 {
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.kind() == "access_type" {
                    match self.text(child) {
                        "public" | "remote" => return 1,
                        "private" => return 2,
                        "package" => return 4,
                        _ => {}
                    }
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        0
    }

    /// getSignature: the `parameters` field's text.
    fn signature(&self, node: Node<'t>) -> Option<String> {
        node.child_by_field_name("parameters").map(|p| self.text(p).to_string())
    }

    /// literalString: a string written out in full (every named child a
    /// `string_fragment`), its quotes stripped and JS-trimmed; None for an
    /// empty one or one a `#…#` expression builds.
    fn literal_string(&self, node: Option<Node<'t>>) -> Option<String> {
        let node = node?;
        if node.kind() != "string" {
            return None;
        }
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.is_named() && child.kind() != "string_fragment" {
                    return None;
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        let text = js_trim(strip_quotes(self.text(node)));
        if text.is_empty() {
            None
        } else {
            Some(text.to_string())
        }
    }

    /// templateArgument: the literal value of a `template=…` assignment.
    fn template_argument(&self, node: Node<'t>) -> Option<String> {
        if node.kind() != "assignment_expression" {
            return None;
        }
        let left = node.child_by_field_name("left")?;
        if left.kind() != "identifier" || !lower_eq(self.text(left), "template") {
            return None;
        }
        self.literal_string(node.child_by_field_name("right"))
    }

    /// isCfIncludeCall: `cfinclude(…)`, any case.
    fn is_cf_include_call(&self, node: Node<'t>) -> bool {
        node.child_by_field_name("function")
            .is_some_and(|f| f.kind() == "identifier" && lower_eq(self.text(f), "cfinclude"))
    }

    /// cfIncludeCallTemplate: a `template=` argument's literal, else the
    /// first argument's.
    fn cf_include_call_template(&self, node: Node<'t>) -> Option<String> {
        let args = node.child_by_field_name("arguments")?;
        let mut cursor = args.walk();
        let mut first: Option<Node<'t>> = None;
        if cursor.goto_first_child() {
            loop {
                let arg = cursor.node();
                if arg.is_named() {
                    if first.is_none() {
                        first = Some(arg);
                    }
                    if let Some(named) = self.template_argument(arg) {
                        return Some(named);
                    }
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        self.literal_string(first)
    }

    /// cfmlCreatedComponent: the component a `createObject(…)` call makes, as
    /// written (#2652); None for another type of object or a name built at
    /// runtime.
    fn created_component(&self, call: Node<'t>) -> Option<String> {
        if call.kind() != "call_expression" {
            return None;
        }
        let func = call.child_by_field_name("function")?;
        if func.kind() != "identifier" || !lower_eq(self.text(func), "createobject") {
            return None;
        }
        // `arguments.namedChildren` — comments included, as the reference has them.
        let mut args: Vec<Node<'t>> = Vec::new();
        if let Some(list) = call.child_by_field_name("arguments") {
            let mut cursor = list.walk();
            if cursor.goto_first_child() {
                loop {
                    if cursor.node().is_named() {
                        args.push(cursor.node());
                    }
                    if !cursor.goto_next_sibling() {
                        break;
                    }
                }
            }
        }
        // `undefined` (no type given) vs `null` (a type not written out).
        let mut ty: Option<Option<String>> = None;
        let mut name: Option<String> = None;
        if !args.is_empty() && args.iter().all(|a| a.kind() == "assignment_expression") {
            for arg in &args {
                let key_node = arg.child_by_field_name("left").unwrap_or(*arg);
                let key = self.text(key_node).to_lowercase();
                if key == "type" {
                    ty = Some(self.literal_string(arg.child_by_field_name("right")));
                } else if key == "component" {
                    name = self.literal_string(arg.child_by_field_name("right"));
                }
            }
        } else if args.len() == 1 {
            name = self.literal_string(Some(args[0]));
        } else if args.len() >= 2 {
            ty = Some(self.literal_string(Some(args[0])));
            name = self.literal_string(Some(args[1]));
        }
        if let Some(t) = ty {
            match t {
                Some(t) if t.to_lowercase() == "component" => {}
                _ => return None,
            }
        }
        name.filter(|n| is_component_path(n))
    }

    /// cfmlConstructedComponent: the component a receiver constructs —
    /// `new a.b.C()` or a component createObject — through parentheses.
    fn constructed_component(&self, node: Node<'t>) -> Option<String> {
        let mut expr = node;
        while expr.kind() == "parenthesized_expression" {
            expr = expr.named_child(0)?;
        }
        if expr.kind() == "new_expression" {
            let name = expr
                .child_by_field_name("constructor")
                .map(|c| strip_js_space(self.text(c)))
                .unwrap_or_default();
            return if is_component_path(&name) { Some(name) } else { None };
        }
        self.created_component(expr)
    }

    /// cfscriptExtractor.extractImport: the module name and the statement's
    /// trimmed text, or None.
    fn import_info(&self, node: Node<'t>) -> Option<String> {
        match node.kind() {
            "include_statement" => {
                // `include "x.cfm";` — the first string child — or the
                // attribute form `include template="x.cfm";` (#2651).
                let mut string: Option<Node<'t>> = None;
                let mut assignment: Option<Node<'t>> = None;
                let mut cursor = node.walk();
                if cursor.goto_first_child() {
                    loop {
                        let child = cursor.node();
                        if child.is_named() {
                            if string.is_none() && child.kind() == "string" {
                                string = Some(child);
                            }
                            if assignment.is_none() && child.kind() == "assignment_expression" {
                                assignment = Some(child);
                            }
                        }
                        if !cursor.goto_next_sibling() {
                            break;
                        }
                    }
                }
                match (string, assignment) {
                    (Some(s), _) => self.literal_string(Some(s)),
                    (None, Some(a)) => self.template_argument(a),
                    _ => None,
                }
            }
            "cf_selfclose_tag" => {
                // `<cfinclude template="path/to/file.cfm">` inside a `<cfquery>` body (#3817).
                let text = self.text(node);
                let bytes = text.as_bytes();
                if bytes.len() < 10
                    || !bytes[..10].eq_ignore_ascii_case(b"<cfinclude")
                    || bytes.get(10).is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
                {
                    return None;
                }
                let mut attrs: Vec<Node<'t>> = Vec::new();
                let mut cursor = node.walk();
                if cursor.goto_first_child() {
                    loop {
                        let child = cursor.node();
                        if child.is_named() {
                            match child.kind() {
                                "cf_attribute" => attrs.push(child),
                                "cf_tag_attributes" => {
                                    let mut inner = child.walk();
                                    if inner.goto_first_child() {
                                        loop {
                                            let c = inner.node();
                                            if c.is_named() && c.kind() == "cf_attribute" {
                                                attrs.push(c);
                                            }
                                            if !inner.goto_next_sibling() {
                                                break;
                                            }
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                        if !cursor.goto_next_sibling() {
                            break;
                        }
                    }
                }
                for attr in attrs {
                    let mut name_node: Option<Node<'t>> = None;
                    let mut wrapper: Option<Node<'t>> = None;
                    let mut c = attr.walk();
                    if c.goto_first_child() {
                        loop {
                            let ch = c.node();
                            if ch.is_named() {
                                if name_node.is_none() && ch.kind() == "cf_attribute_name" {
                                    name_node = Some(ch);
                                }
                                if wrapper.is_none()
                                    && matches!(ch.kind(), "quoted_cf_attribute_value" | "cf_attribute_value")
                                {
                                    wrapper = Some(ch);
                                }
                            }
                            if !c.goto_next_sibling() {
                                break;
                            }
                        }
                    }
                    let Some(name_node) = name_node else { continue };
                    if !lower_eq(self.text(name_node), "template") {
                        continue;
                    }
                    let Some(wrapper) = wrapper else { return None };
                    if wrapper.named_child_count() != 1 {
                        return None;
                    }
                    let mut wc = wrapper.walk();
                    if wc.goto_first_child() {
                        loop {
                            let ch = wc.node();
                            if ch.is_named() && ch.kind() == "attribute_value" {
                                let template = js_trim(self.text(ch));
                                return if template.is_empty() { None } else { Some(template.to_string()) };
                            }
                            if !wc.goto_next_sibling() {
                                break;
                            }
                        }
                    }
                    return None;
                }
                None
            }
            "call_expression" => {
                if self.is_cf_include_call(node) {
                    self.cf_include_call_template(node)
                } else {
                    None
                }
            }
            _ => {
                let source = node.child_by_field_name("source")?;
                let module = if source.kind() == "import_path" {
                    let mut parts: Vec<&str> = Vec::new();
                    let mut cursor = source.walk();
                    if cursor.goto_first_child() {
                        loop {
                            if cursor.node().is_named() {
                                parts.push(self.text(cursor.node()));
                            }
                            if !cursor.goto_next_sibling() {
                                break;
                            }
                        }
                    }
                    parts.join(".")
                } else {
                    strip_quotes(self.text(source)).to_string()
                };
                if module.is_empty() {
                    None
                } else {
                    Some(module)
                }
            }
        }
    }

    // --- extractImport --------------------------------------------------------------

    /// extractImport with the hook: an import node named by the module and an
    /// `imports` ref from the scope at the statement's start.
    fn extract_import(&mut self, node: Node<'t>) {
        let Some(module) = self.import_info(node) else { return };
        let signature = js_trim(self.text(node)).to_string();
        self.create_node("import", &module, node, Extra { signature: Some(signature), ..Extra::default() });
        let from = self.top_row();
        self.push_ref(from, &module, "imports", node);
    }

    // --- extractFunction / extractMethod ----------------------------------------------

    fn extract_function(&mut self, node: Node<'t>, name_override: Option<String>, ctx: Ctx<'t>) {
        stack_guard!();
        // No getReceiverType; constructorMember needs an owned object literal.
        let overridden = name_override.is_some();
        let mut name = match name_override {
            Some(n) => n,
            None => self.extract_name(node),
        };
        if !overridden
            && name == "<anonymous>"
            && matches!(node.kind(), "arrow_function" | "function_expression" | "generator_function")
        {
            // `var x = function () {…}`: the declarator names it. An
            // assignment's target never does (commonJsExportName is JS-only).
            if let Some(parent) = Self::parent_of(node, ctx) {
                if parent.kind() == "variable_declarator" {
                    if let Some(var_name) = parent.child_by_field_name("name") {
                        name = self.text(var_name).to_string();
                    }
                }
            }
        }
        if name == "<anonymous>" {
            // No node; the body is walked under the enclosing scope (#528).
            if let Some(body) = node.child_by_field_name("body") {
                self.visit_function_body(body, Ctx::walk_with_parent(node));
            }
            return;
        }
        let docstring = self.docstring(node, ctx);
        let signature = self.signature(node);
        let visibility = self.visibility(node);
        // isExported = `false || false || undefined`, isAsync / isStatic /
        // returnType undefined: all absent.
        let Some(row) = self.create_node(
            "function",
            &name,
            node,
            Extra { docstring, signature, visibility, ..Extra::default() },
        ) else {
            return;
        };
        self.extract_decorators_for(node, row, ctx);
        self.push_scope(row);
        if let Some(body) = node.child_by_field_name("body") {
            self.visit_function_body(body, Ctx::walk_with_parent(node));
        }
        self.stack.pop();
    }

    fn extract_method(&mut self, node: Node<'t>, ctx: Ctx<'t>) {
        stack_guard!();
        if !self.inside_class_like() {
            // A method of an object literal: its body is walked, no node.
            if Self::parent_of(node, ctx).is_some_and(|p| matches!(p.kind(), "object" | "object_expression")) {
                if let Some(body) = node.child_by_field_name("body") {
                    self.visit_function_body(body, Ctx::walk_with_parent(node));
                }
                return;
            }
            self.extract_function(node, None, ctx);
            return;
        }
        let name = self.extract_name(node);
        let docstring = self.docstring(node, ctx);
        let signature = self.signature(node);
        let visibility = self.visibility(node);
        let Some(row) = self.create_node(
            "method",
            &name,
            node,
            Extra { docstring, signature, visibility, ..Extra::default() },
        ) else {
            return;
        };
        self.extract_decorators_for(node, row, ctx);
        self.push_scope(row);
        if let Some(body) = node.child_by_field_name("body") {
            self.visit_function_body(body, Ctx::walk_with_parent(node));
        }
        self.stack.pop();
    }

    // --- extractClass / extractInterface / extractProperty ---------------------------

    fn extract_class(&mut self, node: Node<'t>, ctx: Ctx<'t>) {
        stack_guard!();
        let body = node.child_by_field_name("body");
        let name = self.extract_name(node);
        let docstring = self.docstring(node, ctx);
        let visibility = self.visibility(node);
        let Some(row) = self.create_node("class", &name, node, Extra { docstring, visibility, ..Extra::default() })
        else {
            return;
        };
        self.extract_inheritance(node, row);
        self.extract_decorators_for(node, row, ctx);
        self.push_scope(row);
        let mut cursor = body.unwrap_or(node).walk();
        self.scan_children(&mut cursor, Ctx::walk_with_parent(node), false);
        self.stack.pop();
    }

    fn extract_interface(&mut self, node: Node<'t>, ctx: Ctx<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let docstring = self.docstring(node, ctx);
        let Some(row) = self.create_node("interface", &name, node, Extra { docstring, ..Extra::default() }) else {
            return;
        };
        self.extract_inheritance(node, row);
        self.push_scope(row);
        let body = node.child_by_field_name("body").unwrap_or(node);
        let mut cursor = body.walk();
        self.scan_children(&mut cursor, Ctx::walk_with_parent(node), false);
        self.stack.pop();
    }

    /// extractInheritance — only the `component_attribute` branch can match:
    /// label = the first named `identifier` child, value = the first named
    /// child that is not one; `extends` / `implements` by the lowercased
    /// label; the value's text less one leading and one trailing quote;
    /// `implements` split on `,` and JS-trimmed, empties dropped. Each ref
    /// sits at the value.
    fn extract_inheritance(&mut self, node: Node<'t>, class_row: u32) {
        let mut cursor = node.walk();
        if !cursor.goto_first_child() {
            return;
        }
        loop {
            let child = cursor.node();
            if child.is_named() && child.kind() == "component_attribute" && node.kind() == "component" {
                let mut label: Option<Node<'t>> = None;
                let mut value: Option<Node<'t>> = None;
                let mut inner = child.walk();
                if inner.goto_first_child() {
                    loop {
                        let c = inner.node();
                        if c.is_named() {
                            if c.kind() == "identifier" {
                                if label.is_none() {
                                    label = Some(c);
                                }
                            } else if value.is_none() {
                                value = Some(c);
                            }
                        }
                        if !inner.goto_next_sibling() {
                            break;
                        }
                    }
                }
                if let (Some(label), Some(value)) = (label, value) {
                    let label_text = self.text(label).to_lowercase();
                    if label_text == "extends" || label_text == "implements" {
                        let value_text = strip_quotes(self.text(value));
                        let kind = if label_text == "implements" { "implements" } else { "extends" };
                        if label_text == "implements" {
                            for part in value_text.split(',') {
                                let name = js_trim(part);
                                if !name.is_empty() {
                                    self.push_ref(class_row, name, kind, value);
                                }
                            }
                        } else {
                            let name = js_trim(value_text);
                            if !name.is_empty() {
                                self.push_ref(class_row, name, kind, value);
                            }
                        }
                    }
                }
            }
            if !cursor.goto_next_sibling() {
                break;
            }
        }
    }

    /// extractProperty: name = `name` field, `property` field, or the first
    /// named `identifier` child; type = the first named child that is no
    /// modifier / identifier / accessor list / initializer; signature
    /// `type name` or `name`; isStatic false.
    fn extract_property(&mut self, node: Node<'t>, ctx: Ctx<'t>) {
        let docstring = self.docstring(node, ctx);
        let visibility = self.visibility(node);
        let mut first_identifier: Option<Node<'t>> = None;
        let mut type_node: Option<Node<'t>> = None;
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                let c = cursor.node();
                if c.is_named() {
                    let k = c.kind();
                    if first_identifier.is_none() && k == "identifier" {
                        first_identifier = Some(c);
                    }
                    if type_node.is_none()
                        && !matches!(
                            k,
                            "modifier" | "modifiers" | "identifier" | "accessor_list" | "accessors" | "equals_value_clause"
                        )
                    {
                        type_node = Some(c);
                    }
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        let name_node = node
            .child_by_field_name("name")
            .or_else(|| node.child_by_field_name("property"))
            .or(first_identifier);
        let Some(name_node) = name_node else { return };
        let name = self.text(name_node);
        if name.is_empty() {
            return;
        }
        let signature = match type_node {
            Some(t) => {
                let type_text = strip_type_colon(self.text(t));
                if type_text.is_empty() {
                    name.to_string()
                } else {
                    format!("{type_text} {name}")
                }
            }
            None => name.to_string(),
        };
        let row = self.create_node(
            "property",
            name,
            node,
            Extra { docstring, signature: Some(signature), visibility, is_static: Some(false), ..Extra::default() },
        );
        if let Some(row) = row {
            self.extract_decorators_for(node, row, ctx);
        }
    }

    // --- extractDecoratorsFor ---------------------------------------------------------

    /// extractDecoratorsFor: the declaration's direct `decorator` children
    /// (and those of a `modifiers` child) emit `decorates <name>`, then the
    /// decorators written right before it, nearest first (the walk back over
    /// `previousNamedSibling`; no `getDeclarationWrapper` for cfscript, so
    /// from the declaration itself). In a clean tree no decorator precedes a
    /// declaration (it is a child of `method_definition` / `field_definition`);
    /// error recovery can leave one before it, in an `ERROR`.
    fn extract_decorators_for(&mut self, decl: Node<'t>, decorated_row: u32, ctx: Ctx<'t>) {
        let mut cursor = decl.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.is_named() {
                    self.consider_decorator(child, decorated_row);
                    if child.kind() == "modifiers" {
                        let mut inner = child.walk();
                        if inner.goto_first_child() {
                            loop {
                                if inner.node().is_named() {
                                    self.consider_decorator(inner.node(), decorated_row);
                                }
                                if !inner.goto_next_sibling() {
                                    break;
                                }
                            }
                        }
                    }
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        let Decos(lo, hi) = ctx.decorators;
        for i in (lo..hi).rev() {
            let preceding = self.decorators[i];
            self.consider_decorator(preceding, decorated_row);
        }
    }

    fn consider_decorator(&mut self, n: Node<'t>, decorated_row: u32) {
        if n.kind() == "modifier_invocation" {
            // Solidity's; no such node here.
            self.unsupported = true;
            return;
        }
        if !matches!(n.kind(), "decorator" | "annotation" | "marker_annotation" | "attribute") {
            return;
        }
        let mut target: Option<Node<'t>> = None;
        let mut cursor = n.walk();
        if cursor.goto_first_child() {
            loop {
                let child = cursor.node();
                if child.is_named() {
                    if child.kind() == "call_expression" {
                        if let Some(f) = child.child_by_field_name("function").or_else(|| child.named_child(0)) {
                            target = Some(f);
                            break;
                        }
                    }
                    if matches!(
                        child.kind(),
                        "identifier"
                            | "member_expression"
                            | "scoped_identifier"
                            | "navigation_expression"
                            | "user_type"
                            | "type_identifier"
                    ) {
                        target = Some(child);
                        break;
                    }
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        let Some(target) = target else { return };
        let name = self.last_name_segment(target);
        if !name.is_empty() {
            let name = name.to_string();
            self.push_ref(decorated_row, &name, "decorates", n);
        }
    }

    /// The decorator / instantiation name rule: the node's text cut at the
    /// first `<` (index > 0), then after the last `.` or `::` with one
    /// leading `:`/`.` dropped, JS-trimmed. Binary searches in the file's
    /// punctuation index (see [`Punct`]).
    fn last_name_segment(&mut self, node: Node<'t>) -> &'t str {
        let src = self.src;
        let punct = self.punct.get_or_insert_with(|| Punct::of(src));
        let start = node.start_byte();
        let mut end = node.end_byte();
        if let Some(lt) = first_within(&punct.lt, start, end) {
            if lt > start {
                end = lt;
            }
        }
        let cut = match (last_within(&punct.dot, start, end, 1), last_within(&punct.colons, start, end, 2)) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        let mut name = &src[start..end];
        if let Some(cut) = cut {
            name = &src[cut + 1..end];
            if name.starts_with(':') || name.starts_with('.') {
                name = &name[1..];
            }
        }
        js_trim(name)
    }

    // --- extractCall ---------------------------------------------------------------------

    fn collect_query_expressions(&mut self, node: Node<'t>) {
        if let Some(lines) = self.query_lines {
            // Only the outer batch may collect nested query text. A rejected
            // join gets a retry, so skip its speculative children here.
            let Some(line) = lines.get(node.start_position().row) else { return };
            if line.nested || (line.joined && lines[line.first].rejected) || !self.within_query_expression(node) {
                return;
            }
        }
        self.add_query_expressions(node.byte_range(), self.top_row(), None);
    }

    fn add_query_expressions(&mut self, input: Range<usize>, owner: u32, retry_site: Option<usize>) {
        let offset = input.start;
        let query_text_quote = (retry_site.is_none() && offset > 0).then(|| self.src.as_bytes()[offset - 1]);
        let text = &self.src[input];
        let mut comments = Vec::new();
        let ranges = scan_interpolation_ranges(
            text.as_bytes(), Some(&mut comments), None, retry_site.is_some(), None, None, query_text_quote, None, None,
        ).unwrap_or_default();
        let mut comments = comments.into_iter().peekable();
        for (range, joined) in ranges {
            // CFML comments are statements in the grammar. Blank them inside
            // arguments too, keeping the original UTF-16 columns and newlines.
            let mut cursor = range.start;
            let mut masked = String::new();
            while let Some(comment) = comments.next_if(|c| c.start < range.end) {
                if comment.start < cursor {
                    continue;
                }
                masked.push_str(&text[cursor..comment.start]);
                masked.extend(text[comment.clone()].encode_utf16().map(|unit| match unit {
                    10 => '\n', 13 => '\r', 0x2028 => '\u{2028}', 0x2029 => '\u{2029}', _ => ' ',
                }));
                cursor = comment.end;
            }
            let source = if cursor == range.start {
                Cow::Borrowed(&text[range.clone()])
            } else {
                masked.push_str(&text[cursor..range.end]);
                Cow::Owned(masked)
            };
            self.query_expressions.push(QueryExpression {
                range: offset + range.start..offset + range.end,
                text: source,
                owner,
                joined,
                site: retry_site.unwrap_or(self.query_expressions.len()),
            });
        }
    }

    /// Only failed joins get a second batch under the extraction's
    /// original deadline. Keep each site's calls in source order.
    fn extract_query_calls(&mut self) -> Result<(), String> {
        let mut refs: Vec<Vec<RefRow>> = self.query_expressions.iter().map(|_| Vec::new()).collect();
        for pass in 0..2 {
            if self.query_expressions.is_empty() {
                break;
            }
            self.extract_query_batch(&mut refs, pass == 0)?;
        }
        for row in refs.into_iter().flatten() {
            self.tables.push_ref(&row);
        }
        Ok(())
    }

    fn extract_query_batch(&mut self, refs: &mut [Vec<RefRow>], can_retry: bool) -> Result<(), String> {
        let batch = std::mem::take(&mut self.query_expressions);
        let mut synth = String::new();
        let mut positions = Vec::new();
        for (expression, expr) in batch.iter().enumerate() {
            let first = positions.len();
            let text = expr.text.as_ref();
            synth.push('(');
            let range = synth.len()..synth.len() + text.len();
            synth.push_str(text);
            synth.push_str(");\n");
            let mut line = self.line_starts.partition_point(|&start| start <= expr.range.start) as u32;
            let column = util::col16(self.src, &self.line_starts, line as usize - 1, expr.range.start);
            for (row, _) in text.split('\n').enumerate() {
                positions.push(QueryLine {
                    first, expression, rejected: false, range: range.clone(), line,
                    column: if row == 0 { i64::from(column) - 1 } else { 0 },
                    owner: expr.owner, joined: expr.joined, nested: self.query_lines.is_some(),
                });
                line += 1;
            }
        }

        let out = extract_impl(self.file_path, &synth, "cfscript", Some(&mut positions))?;
        if can_retry {
            for (row, position) in positions.iter().enumerate() {
                let expr = &batch[position.expression];
                if row == position.first && expr.joined && position.rejected {
                    // Restore both hashes. Use the original bytes, since
                    // masking a UTF-8 comment can change its byte length.
                    self.add_query_expressions(expr.range.start - 1..expr.range.end + 1, expr.owner, Some(expr.site));
                }
            }
        }
        let (result, _) = values::read(&out);
        let calls = edge_kind_index("calls").unwrap();
        let instantiates = edge_kind_index("instantiates").unwrap();
        for rf in result.refs {
            if rf.kind != calls && rf.kind != instantiates {
                continue;
            }
            let Some(&QueryLine { line, column, owner, expression, first, .. }) = positions.get(rf.line as usize - 1) else { continue };
            let expr = &batch[expression];
            if expr.joined && positions[first].rejected {
                continue;
            }
            let column = u32::try_from(i64::from(rf.column) + column)
                .map_err(|_| "defer: a query expression's call has a column below 0".to_string())?;
            refs[expr.site].push(RefRow {
                from_idx: owner,
                kind: rf.kind,
                line,
                column,
                reference_name: self.arena.put(&rf.name),
                candidates: rf.candidates.as_deref().map_or(NONE_STR, |value| self.arena.put(value)),
                from_id_str: NONE_STR,
            });
        }
        Ok(())
    }

    // Reject recovery nodes that include synthetic delimiters or span two
    // expressions. Their children are still walked, including genuine calls.
    fn within_query_expression(&self, node: Node<'t>) -> bool {
        let Some(lines) = self.query_lines else { return true };
        lines.get(node.start_position().row).is_some_and(|entry| {
            node.start_byte() >= entry.range.start && node.end_byte() <= entry.range.end
        })
    }

    fn extract_call(&mut self, node: Node<'t>) {
        if !self.within_query_expression(node) {
            return;
        }
        let caller = self.top_row();
        if !self.query {
            // `cfinclude(template="x.cfm")` is an include, never a call (#2651).
            if self.is_cf_include_call(node) {
                self.extract_import(node);
                return;
            }
            // A component `createObject(…)` instantiates it (#2652).
            if let Some(created) = self.created_component(node) {
                self.push_ref(caller, &created, "instantiates", node);
                return;
            }
        }
        let mut callee = String::new();
        let func = node.child_by_field_name("function").or_else(|| node.named_child(0));
        if let Some(func) = func {
            match func.kind() {
                "member_expression" | "attribute" | "selector_expression" | "navigation_expression"
                | "field_expression" => {
                    let property = func
                        .child_by_field_name("property")
                        .or_else(|| func.child_by_field_name("field"))
                        .or_else(|| {
                            let child1 = func.named_child(1)?;
                            if child1.kind() == "navigation_suffix" {
                                self.unsupported = true;
                                None
                            } else {
                                Some(child1)
                            }
                        });
                    if let Some(property) = property {
                        let method = self.text(property);
                        let receiver = func
                            .child_by_field_name("object")
                            .or_else(|| func.child_by_field_name("operand"))
                            .or_else(|| func.child_by_field_name("argument"))
                            .or_else(|| func.named_child(0));
                        if receiver.is_some_and(|r| is_literal_receiver(r.kind())) {
                            return;
                        }
                        callee = match receiver {
                            Some(r) if matches!(r.kind(), "identifier" | "simple_identifier" | "field_identifier") => {
                                let recv = self.text(r);
                                if matches!(recv, "self" | "this" | "cls" | "super") {
                                    method.to_string()
                                } else {
                                    format!("{recv}.{method}")
                                }
                            }
                            // cfscript: a receiver that constructs a component
                            // (`new a.b.C().m()`, `createObject("component",
                            // "a.b.C").m()`), or one reached through a CFML
                            // scope (`variables.svc.m()`, #1108).
                            Some(r) if !self.query => {
                                if let Some(constructed) = self.constructed_component(r) {
                                    format!("{constructed}().{method}")
                                } else if r.kind() == "member_expression" && is_scope_prefixed_receiver(self.text(r)) {
                                    format!("{}.{method}", self.text(r))
                                } else {
                                    method.to_string()
                                }
                            }
                            _ => method.to_string(),
                        };
                    }
                }
                // scoped_identifier / scoped_call_expression and every other
                // callee: its text.
                _ => callee = self.text(func).to_string(),
            }
        }
        if callee.is_empty() {
            return;
        }
        if let Some(inner) = paren_conversion(&callee) {
            callee = inner.to_string();
        }
        if !callee.is_empty() {
            self.push_ref(caller, &callee, "calls", node);
        }
    }

    // --- extractInstantiation --------------------------------------------------------------

    fn extract_instantiation(&mut self, node: Node<'t>) {
        if !self.within_query_expression(node) {
            return;
        }
        let from = self.top_row();
        let ctor = node
            .child_by_field_name("constructor")
            .or_else(|| node.child_by_field_name("type"))
            .or_else(|| node.child_by_field_name("name"))
            .or_else(|| node.named_child(0));
        let Some(ctor) = ctor else { return };
        if matches!(node.kind(), "composite_literal" | "instance_expression") {
            // Go / Scala shapes; not in this grammar.
            self.unsupported = true;
            return;
        }
        let name = self.last_name_segment(ctor);
        if !name.is_empty() {
            self.push_ref(from, name, "instantiates", node);
        }
    }

    // --- extractVariable (the TS/JS branch cfscript takes) ------------------------------------

    /// extractVariable: per `variable_declarator`, a pattern walks the
    /// declarator; a function value is a function named by the declarator;
    /// a capitalized React wrapper is a component; anything else a
    /// `variable` (isExported false) whose initializer is walked under it,
    /// unless its members are extracted separately (object of functions,
    /// RTK endpoints, Pinia setup, Vuex collections).
    fn extract_variable(&mut self, node: Node<'t>, ctx: Ctx<'t>) {
        stack_guard!();
        // isConst undefined → `variable`; isExported `undefined ?? false`.
        let kind: &'static str = "variable";
        let is_exported = false;
        let docstring = self.docstring(node, ctx);
        // A declarator's own run is the declaration's (both are wrappers).
        let decl_ctx = |declarator: Node<'t>| Ctx { parent: Some(declarator), doc: ctx.doc, decorators: NO_DECOS };

        let mut cursor = node.walk();
        if !cursor.goto_first_child() {
            return;
        }
        let mut declarators: Vec<Node<'t>> = Vec::new();
        loop {
            let c = cursor.node();
            if c.is_named() && c.kind() == "variable_declarator" {
                declarators.push(c);
            }
            if !cursor.goto_next_sibling() {
                break;
            }
        }
        for child in declarators {
            let Some(name_node) = child.child_by_field_name("name") else { continue };
            let value = child.child_by_field_name("value");
            let child_ctx = Ctx { parent: Some(node), doc: ctx.doc, decorators: NO_DECOS };

            // The reference's test, kept as written: cfscript never names a declarator with an
            // `object_pattern` (tree-sitter-cfml 0.26.29 allowed only `identifier` and
            // `array_pattern`; 0.26.46 removed the kind and added `member_expression` and
            // `subscript_expression`, which take the plain-name path below with their text).
            if matches!(name_node.kind(), "object_pattern" | "array_pattern") {
                if name_node.kind() == "object_pattern" && value.is_some_and(|v| v.kind() == "identifier") {
                    self.extract_rtk_hook_bindings(name_node, is_exported);
                }
                self.visit_function_body(child, child_ctx);
                continue;
            }
            let name = self.text(name_node).to_string();

            if let Some(v) = value {
                if matches!(v.kind(), "arrow_function" | "function_expression" | "generator_function") {
                    self.extract_function(v, None, decl_ctx(child));
                    continue;
                }
            }

            let init_signature = value.and_then(|v| util::init_signature(self.text(v)));

            if let Some(v) = value {
                if name.as_bytes().first().is_some_and(|b| b.is_ascii_uppercase()) {
                    if let Some(inner) = self.react_component_hoc(v) {
                        self.extract_react_component_node(
                            &name,
                            child,
                            inner,
                            Extra {
                                docstring: docstring.clone(),
                                signature: init_signature.clone(),
                                is_exported: Some(is_exported),
                                ..Extra::default()
                            },
                        );
                        continue;
                    }
                }
            }

            let var_row = self.create_node(
                kind,
                &name,
                child,
                Extra {
                    docstring: docstring.clone(),
                    signature: init_signature.clone(),
                    is_exported: Some(is_exported),
                    ..Extra::default()
                },
            );
            // extractVariableTypeAnnotation / extractObjectDataMembers /
            // ownedObjectValue: not for this language.

            let object_of_fns: Option<Node<'t>> = match value {
                Some(v) if matches!(v.kind(), "object" | "object_expression") => Some(v),
                Some(v) if v.kind() == "call_expression" => self.find_initializer_returned_object(v, 0),
                _ => None,
            };
            let has_inline_fns = object_of_fns.map(|o| self.object_has_inline_functions(o)).unwrap_or(false);
            let extract_object_methods =
                (is_exported || self.is_exported_later(&name)) && object_of_fns.is_some() && has_inline_fns;
            let rtk_endpoints = match value {
                Some(v) if v.kind() == "call_expression" => self.find_rtk_endpoints_object(v),
                _ => None,
            };
            let pinia_setup = match value {
                Some(v) if v.kind() == "call_expression" => self.find_pinia_setup_fn(v),
                _ => None,
            };
            let mut store_collections: Vec<Node<'t>> = Vec::new();
            if let Some(v) = value {
                if matches!(v.kind(), "call_expression" | "new_expression") {
                    store_collections.extend(self.find_vue_store_collection_objects(v));
                }
            }
            if let Some(obj) = object_of_fns {
                if !extract_object_methods && is_vue_collection_name(&name) && self.looks_like_vue_store_file() {
                    store_collections.push(obj);
                }
            }
            let members_extracted_separately = extract_object_methods
                || rtk_endpoints.is_some()
                || pinia_setup.is_some()
                || !store_collections.is_empty();
            if let Some(v) = value {
                if !members_extracted_separately {
                    let value_ctx = decl_ctx(child);
                    match var_row {
                        Some(row) => {
                            self.push_scope(row);
                            self.visit_function_body(v, value_ctx);
                            self.stack.pop();
                        }
                        None => self.visit_function_body(v, value_ctx),
                    }
                }
            }
            if extract_object_methods {
                if let Some(obj) = object_of_fns {
                    self.extract_object_literal_functions(obj);
                }
            }
            if let Some(rtk) = rtk_endpoints {
                self.extract_rtk_endpoints(rtk);
            }
            if let Some(setup) = pinia_setup {
                self.extract_pinia_setup_body(setup);
            }
            for coll in store_collections {
                self.extract_object_literal_functions(coll);
            }
        }
    }

    /// extractRtkHookBindings — `{ useGetXQuery } = api`.
    fn extract_rtk_hook_bindings(&mut self, pattern: Node<'t>, is_exported: bool) {
        let mut cursor = pattern.walk();
        if !cursor.goto_first_child() {
            return;
        }
        loop {
            let binding = cursor.node();
            if binding.is_named() && binding.kind() == "shorthand_property_identifier_pattern" {
                let name = self.text(binding);
                if is_rtk_hook_name(name) {
                    self.create_node(
                        "function",
                        name,
                        binding,
                        Extra {
                            is_exported: Some(is_exported),
                            signature: Some("= RTK Query generated hook".to_string()),
                            ..Extra::default()
                        },
                    );
                }
            }
            if !cursor.goto_next_sibling() {
                break;
            }
        }
    }

    /// isExportedLater: a name a later `export default NAME` / `export { … }`
    /// line exports. Copied from tsjs/extractors.rs (later_exports).
    fn is_exported_later(&self, name: &str) -> bool {
        if name.is_empty()
            || !name.chars().next().map(|c| c.is_ascii_alphabetic() || c == '_' || c == '$').unwrap_or(false)
            || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
        {
            return false;
        }
        self.later_exports().contains(name)
    }

    fn later_exports(&self) -> &HashSet<&'t str> {
        self.later_exports.get_or_init(|| {
            // `/[ \t]*export\s+(?:default\s+(NAME)\s*;?[ \t]*$|\{([^}]*)\})/my`
            // with JS's `\s` spelled out, and JS's multiline `$` (before
            // `\n`, `\r`, U+2028, U+2029 or at the end): only the groups are
            // read, so the terminator may be consumed.
            static STATEMENT: OnceLock<Regex> = OnceLock::new();
            let statement = STATEMENT.get_or_init(|| {
                let s = util::JS_SPACE_CLASS;
                Regex::new(&format!(
                    r"\A[ \t]*export{s}+(?:default{s}+([A-Za-z_$][0-9A-Za-z_$]*){s}*;?[ \t]*(?:\z|[\r\n\x{{2028}}\x{{2029}}])|\{{([^}}]*)\}})"
                ))
                .expect("the later-export pattern compiles")
            });
            let src: &'t str = self.src;
            let bytes = src.as_bytes();
            let mut names: HashSet<&'t str> = HashSet::new();
            if !src.contains("export") {
                return names;
            }
            let mut line = 0usize;
            loop {
                // `/^[ \t]*export(?=\s)/gm`: a line that opens with `export`
                // and a JS space.
                let mut word = line;
                while word < bytes.len() && (bytes[word] == b' ' || bytes[word] == b'\t') {
                    word += 1;
                }
                if bytes[word..].starts_with(b"export")
                    && src[word + 6..].chars().next().is_some_and(is_js_space)
                {
                    if let Some(found) = statement.captures(&src[line..]) {
                        if let Some(default) = found.get(1) {
                            names.insert(&src[line + default.start()..line + default.end()]);
                        } else if let Some(braces) = found.get(2) {
                            let from = line + braces.start();
                            let inner = &src[from..line + braces.end()];
                            let mut start: Option<usize> = None;
                            for (at, b) in inner.bytes().enumerate() {
                                let part = b.is_ascii_alphanumeric() || b == b'_' || b == b'$';
                                match (part, start) {
                                    (true, None) => start = Some(at),
                                    (false, Some(s)) => {
                                        names.insert(&src[from + s..from + at]);
                                        start = None;
                                    }
                                    _ => {}
                                }
                            }
                            if let Some(s) = start {
                                names.insert(&src[from + s..from + inner.len()]);
                            }
                        }
                    }
                }
                // The next line starts after a JS line terminator (`/m`):
                // `\n`, `\r` (one `\r\n` pair is one break for `^`'s purpose
                // here since `^` matches after each), U+2028, U+2029.
                let mut next = word;
                loop {
                    match src[next..].chars().next() {
                        None => break,
                        Some('\n' | '\r' | '\u{2028}' | '\u{2029}') => break,
                        Some(c) => next += c.len_utf8(),
                    }
                }
                if next >= bytes.len() {
                    break;
                }
                let terminator = src[next..].chars().next().map(char::len_utf8).unwrap_or(1);
                line = next + terminator;
            }
            names
        })
    }

    // --- React wrapper components (#841) ------------------------------------------------------

    /// Some(inner) when the initializer is a recognized component wrapper —
    /// inner is the inline render function, or None for `styled.x`/`memo(Ref)`.
    /// Outer None = not a component wrapper.
    fn react_component_hoc(&self, value: Node<'t>) -> Option<Option<Node<'t>>> {
        if self.is_typed_styled_template(value) {
            return Some(None);
        }
        if value.kind() != "call_expression" {
            return None;
        }
        let callee = value.child_by_field_name("function")?;
        let callee_text = self.text(callee);
        if starts_with_styled(callee_text) {
            return Some(None);
        }
        if !is_react_hoc(callee_text) {
            return None;
        }
        let mut inner: Option<Node<'t>> = None;
        if let Some(args) = value.child_by_field_name("arguments") {
            let mut cursor = args.walk();
            if cursor.goto_first_child() {
                loop {
                    let a = cursor.node();
                    if a.is_named() && matches!(a.kind(), "arrow_function" | "function_expression") {
                        inner = Some(a);
                        break;
                    }
                    if !cursor.goto_next_sibling() {
                        break;
                    }
                }
            }
        }
        Some(inner)
    }

    /// isTypedStyledTemplate: `(styled.div < Props) > template`.
    fn is_typed_styled_template(&self, value: Node<'t>) -> bool {
        if value.kind() != "binary_expression" {
            return false;
        }
        let (mut tag_parent, mut tag) = (value, value.child_by_field_name("left"));
        while let Some(t) = tag.filter(|t| t.kind() == "binary_expression") {
            (tag_parent, tag) = (t, t.child_by_field_name("left"));
        }
        let (mut template_parent, mut template) = (value, value.child_by_field_name("right"));
        while let Some(t) = template.filter(|t| t.kind() == "binary_expression") {
            (template_parent, template) = (t, t.child_by_field_name("right"));
        }
        let (Some(tag), Some(template)) = (tag, template) else {
            return false;
        };
        let operator = |n: Node<'t>| n.child_by_field_name("operator").map(|o| o.kind()).unwrap_or("");
        let closing = operator(template_parent);
        template.kind() == "template_string"
            && operator(tag_parent) == "<"
            && !closing.is_empty()
            && closing.bytes().all(|b| b == b'>')
            && starts_with_styled(self.text(tag))
    }

    fn extract_react_component_node(&mut self, name: &str, declarator: Node<'t>, inner_fn: Option<Node<'t>>, extra: Extra) {
        let Some(row) = self.create_node("component", name, declarator, extra) else {
            return;
        };
        self.push_scope(row);
        match inner_fn {
            Some(inner) => {
                if let Some(body) = inner.child_by_field_name("body") {
                    self.visit_function_body(body, Ctx::walk_with_parent(inner));
                }
            }
            None => {
                if let Some(value) = declarator.child_by_field_name("value") {
                    self.walk_component_wrapper(value);
                }
            }
        }
        self.stack.pop();
    }

    /// walkComponentWrapper: a wrapper with no render function of its own,
    /// walked with its component on the stack; the wrapper's own chain and
    /// the component it wraps are not recorded.
    fn walk_component_wrapper(&mut self, link: Node<'t>) {
        stack_guard!();
        match link.kind() {
            "binary_expression" => {
                let mut tag = Some(link);
                while let Some(t) = tag.filter(|t| t.kind() == "binary_expression") {
                    tag = t.child_by_field_name("left");
                }
                let mut template = Some(link);
                while let Some(t) = template.filter(|t| t.kind() == "binary_expression") {
                    template = t.child_by_field_name("right");
                }
                if let Some(tag) = tag {
                    self.walk_component_wrapper(tag);
                }
                if let Some(template) = template {
                    self.visit_function_body(template, Ctx::walk());
                }
            }
            "call_expression" => {
                let callee = link.child_by_field_name("function");
                if let Some(c) = callee {
                    self.walk_component_wrapper(c);
                }
                let Some(args) = link.child_by_field_name("arguments") else { return };
                if args.kind() != "arguments" {
                    self.visit_function_body(args, Ctx::walk());
                    return;
                }
                let callee_text = callee.map(|c| self.text(c)).unwrap_or("");
                let root = callee_text == "styled" || is_react_hoc(callee_text);
                let base = args.named_child(0).filter(|f| root && matches!(f.kind(), "identifier" | "member_expression"));
                let mut named: Vec<Node<'t>> = Vec::new();
                let mut cursor = args.walk();
                if cursor.goto_first_child() {
                    loop {
                        if cursor.node().is_named() {
                            named.push(cursor.node());
                        }
                        if !cursor.goto_next_sibling() {
                            break;
                        }
                    }
                }
                for (i, arg) in named.into_iter().enumerate() {
                    if base.is_some_and(|b| b.start_byte() == arg.start_byte()) {
                        continue;
                    }
                    if root && i == 0 && arg.kind() == "call_expression" && self.is_component_wrapper_call(arg) {
                        self.walk_component_wrapper(arg);
                    } else if matches!(arg.kind(), "arrow_function" | "function_expression") {
                        if let Some(body) = arg.child_by_field_name("body") {
                            self.visit_function_body(body, Ctx::walk_with_parent(arg));
                        }
                    } else {
                        self.visit_function_body(arg, Ctx::walk_with_parent(args));
                    }
                }
                // captureWrapperArgumentRefs: no FN_REF_SPECS entry.
            }
            "member_expression" | "subscript_expression" => {
                if let Some(object) = link.child_by_field_name("object") {
                    self.walk_component_wrapper(object);
                }
            }
            "non_null_expression" | "parenthesized_expression" | "instantiation_expression" => {
                if let Some(inner) = link.child_by_field_name("function").or_else(|| link.named_child(0)) {
                    self.walk_component_wrapper(inner);
                }
            }
            _ => {}
        }
    }

    fn is_component_wrapper_call(&self, call: Node<'t>) -> bool {
        let Some(callee) = call.child_by_field_name("function") else { return false };
        let text = self.text(callee);
        starts_with_styled(text) || is_react_hoc(text)
    }

    // --- object-of-functions / store shapes --------------------------------------------------

    /// extractObjectLiteralFunctions: a pair whose value is a function, and a
    /// method shorthand, each extracted as a function named by its key. (A
    /// curried-wrapper value is JS-only: curriedWrapperBoundName.) The
    /// comment runs are carried through the object's members.
    fn extract_object_literal_functions(&mut self, obj: Node<'t>) {
        // Every comment member in order (`seen`, never shortened), and per
        // member the run before it: `seen[lo..hi]`, the comments since the
        // last other named member.
        let mut seen: Vec<Node<'t>> = Vec::new();
        let mut members: Vec<(Node<'t>, usize, usize)> = Vec::new();
        let mut run_lo = 0usize;
        let mut cursor = obj.walk();
        if cursor.goto_first_child() {
            loop {
                let m = cursor.node();
                if m.is_named() {
                    members.push((m, run_lo, seen.len()));
                    if is_comment_kind(m.kind()) {
                        seen.push(m);
                    } else {
                        run_lo = seen.len();
                    }
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        for (member, run_lo, run_hi) in members {
            match member.kind() {
                "pair" => {
                    let key = member.child_by_field_name("key");
                    let value = member.child_by_field_name("value");
                    if let (Some(k), Some(v)) = (key, value) {
                        if matches!(v.kind(), "arrow_function" | "function_expression") {
                            let name = util::object_key_name(self.text(k));
                            // The value's run is the comments before it in the pair.
                            let lo = self.comments.len();
                            let pair_run = self.run_before(member, v);
                            self.comments.extend(pair_run);
                            let hi = self.comments.len();
                            let ctx = Ctx { parent: Some(member), doc: Doc::Run(lo, hi), decorators: NO_DECOS };
                            self.extract_function(v, Some(name), ctx);
                            self.comments.truncate(lo);
                        }
                    }
                }
                "method_definition" => {
                    if let Some(k) = member.child_by_field_name("name") {
                        let name = util::object_key_name(self.text(k));
                        let lo = self.comments.len();
                        self.comments.extend_from_slice(&seen[run_lo..run_hi]);
                        let hi = self.comments.len();
                        let ctx = Ctx { parent: Some(obj), doc: Doc::Run(lo, hi), decorators: NO_DECOS };
                        self.extract_function(member, Some(name), ctx);
                        self.comments.truncate(lo);
                    }
                }
                _ => {}
            }
        }
    }

    /// The comment named children directly before `child` among `parent`'s
    /// children (a pair: a few children).
    fn run_before(&self, parent: Node<'t>, child: Node<'t>) -> Vec<Node<'t>> {
        let mut run: Vec<Node<'t>> = Vec::new();
        let mut cursor = parent.walk();
        if cursor.goto_first_child() {
            loop {
                let c = cursor.node();
                if c == child {
                    break;
                }
                if c.is_named() {
                    if is_comment_kind(c.kind()) {
                        run.push(c);
                    } else {
                        run.clear();
                    }
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        run
    }

    fn find_initializer_returned_object(&self, call: Node<'t>, depth: u32) -> Option<Node<'t>> {
        stack_guard!();
        if depth > 4 {
            return None;
        }
        let args = call.child_by_field_name("arguments")?;
        let mut cursor = args.walk();
        if !cursor.goto_first_child() {
            return None;
        }
        loop {
            let arg = cursor.node();
            if arg.is_named() {
                if matches!(arg.kind(), "arrow_function" | "function_expression") {
                    if let Some(obj) = self.function_returned_object(arg) {
                        return Some(obj);
                    }
                } else if arg.kind() == "call_expression" {
                    if let Some(obj) = self.find_initializer_returned_object(arg, depth + 1) {
                        return Some(obj);
                    }
                }
            }
            if !cursor.goto_next_sibling() {
                return None;
            }
        }
    }

    fn function_returned_object(&self, fn_node: Node<'t>) -> Option<Node<'t>> {
        fn as_object<'t>(n: Node<'t>) -> Option<Node<'t>> {
            stack_guard!();
            match n.kind() {
                "object" | "object_expression" => Some(n),
                "parenthesized_expression" => {
                    let mut cursor = n.walk();
                    if cursor.goto_first_child() {
                        loop {
                            let c = cursor.node();
                            if c.is_named() {
                                if let Some(inner) = as_object(c) {
                                    return Some(inner);
                                }
                            }
                            if !cursor.goto_next_sibling() {
                                break;
                            }
                        }
                    }
                    None
                }
                _ => None,
            }
        }
        let body = fn_node.child_by_field_name("body")?;
        if let Some(direct) = as_object(body) {
            return Some(direct);
        }
        if body.kind() == "statement_block" {
            let mut cursor = body.walk();
            if cursor.goto_first_child() {
                loop {
                    let stmt = cursor.node();
                    if stmt.is_named() && stmt.kind() == "return_statement" {
                        let mut inner = stmt.walk();
                        if inner.goto_first_child() {
                            loop {
                                let c = inner.node();
                                if c.is_named() {
                                    if let Some(obj) = as_object(c) {
                                        return Some(obj);
                                    }
                                }
                                if !inner.goto_next_sibling() {
                                    break;
                                }
                            }
                        }
                    }
                    if !cursor.goto_next_sibling() {
                        break;
                    }
                }
            }
        }
        None
    }

    fn object_has_inline_functions(&self, obj: Node<'t>) -> bool {
        let mut cursor = obj.walk();
        if !cursor.goto_first_child() {
            return false;
        }
        loop {
            let member = cursor.node();
            if member.is_named() {
                if member.kind() == "method_definition" {
                    return true;
                }
                if member.kind() == "pair" {
                    if let Some(v) = member.child_by_field_name("value") {
                        if matches!(v.kind(), "arrow_function" | "function_expression") {
                            return true;
                        }
                    }
                }
            }
            if !cursor.goto_next_sibling() {
                return false;
            }
        }
    }

    fn named_children_of(node: Node<'t>) -> Vec<Node<'t>> {
        let mut out = Vec::new();
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                if cursor.node().is_named() {
                    out.push(cursor.node());
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        out
    }

    /// The callee's name as the store finders read it: an identifier's text,
    /// a member expression's property text, else empty.
    fn store_callee_name(&self, callee: Node<'t>) -> &'t str {
        match callee.kind() {
            "identifier" => self.text(callee),
            "member_expression" => self.text(callee.child_by_field_name("property").unwrap_or(callee)),
            _ => "",
        }
    }

    fn find_rtk_endpoints_object(&self, call: Node<'t>) -> Option<Node<'t>> {
        let callee = call.child_by_field_name("function")?;
        let callee_name = self.store_callee_name(callee);
        if callee_name != "createApi" && callee_name != "injectEndpoints" {
            return None;
        }
        let args = call.child_by_field_name("arguments")?;
        for arg in Self::named_children_of(args) {
            if !matches!(arg.kind(), "object" | "object_expression") {
                continue;
            }
            for member in Self::named_children_of(arg) {
                if member.kind() == "pair" {
                    let Some(key) = member.child_by_field_name("key") else { continue };
                    if self.text(key) != "endpoints" {
                        continue;
                    }
                    if let Some(value) = member.child_by_field_name("value") {
                        if matches!(value.kind(), "arrow_function" | "function_expression") {
                            return self.function_returned_object(value);
                        }
                    }
                } else if member.kind() == "method_definition" {
                    let Some(key) = member.child_by_field_name("name") else { continue };
                    if self.text(key) != "endpoints" {
                        continue;
                    }
                    return self.function_returned_object(member);
                }
            }
        }
        None
    }

    fn extract_rtk_endpoints(&mut self, obj: Node<'t>) {
        for member in Self::named_children_of(obj) {
            if member.kind() != "pair" {
                continue;
            }
            let key = member.child_by_field_name("key");
            let value = member.child_by_field_name("value");
            let (Some(key), Some(value)) = (key, value) else { continue };
            if value.kind() != "call_expression" {
                continue;
            }
            let Some(callee) = value.child_by_field_name("function") else { continue };
            if callee.kind() != "member_expression" {
                continue;
            }
            let method = self.text(callee.child_by_field_name("property").unwrap_or(callee));
            if method != "query" && method != "mutation" && method != "infiniteQuery" {
                continue;
            }
            let key_name = util::object_key_name(self.text(key));
            if let Some(handler) = self.rtk_endpoint_handler(value) {
                self.extract_function(handler, Some(key_name), Ctx::walk());
            } else {
                // Config-only endpoint: a bare node spanning the builder call.
                let (sig, _) = util::slice_utf16(self.text(value), 80);
                let row = self.create_node("function", &key_name, value, Extra { signature: Some(sig), ..Extra::default() });
                if let Some(row) = row {
                    self.push_scope(row);
                    self.visit_function_body(value, Ctx::walk_with_parent(member));
                    self.stack.pop();
                }
            }
        }
    }

    fn rtk_endpoint_handler(&self, call: Node<'t>) -> Option<Node<'t>> {
        let args = call.child_by_field_name("arguments")?;
        for arg in Self::named_children_of(args) {
            if !matches!(arg.kind(), "object" | "object_expression") {
                continue;
            }
            let mut query_fn: Option<Node<'t>> = None;
            let mut query: Option<Node<'t>> = None;
            let mut first_fn: Option<Node<'t>> = None;
            for member in Self::named_children_of(arg) {
                let mut fn_node: Option<Node<'t>> = None;
                let mut key_name = "";
                if member.kind() == "pair" {
                    if let Some(v) = member.child_by_field_name("value") {
                        if matches!(v.kind(), "arrow_function" | "function_expression") {
                            fn_node = Some(v);
                            if let Some(k) = member.child_by_field_name("key") {
                                key_name = self.text(k);
                            }
                        }
                    }
                } else if member.kind() == "method_definition" {
                    fn_node = Some(member);
                    if let Some(k) = member.child_by_field_name("name") {
                        key_name = self.text(k);
                    }
                }
                let Some(f) = fn_node else { continue };
                if key_name == "queryFn" {
                    query_fn = Some(f);
                } else if key_name == "query" {
                    query = Some(f);
                }
                if first_fn.is_none() {
                    first_fn = Some(f);
                }
            }
            if let Some(f) = query_fn.or(query).or(first_fn) {
                return Some(f);
            }
        }
        None
    }

    fn looks_like_vue_store_file(&mut self) -> bool {
        if let Some(v) = self.vue_store_file {
            return v;
        }
        let mut seen: HashSet<&str> = HashSet::new();
        for m in vue_store_signal().find_iter(self.src) {
            seen.insert(m.as_str());
            if seen.len() >= 2 {
                break;
            }
        }
        let v = seen.len() >= 2;
        self.vue_store_file = Some(v);
        v
    }

    fn find_vue_store_collection_objects(&self, call: Node<'t>) -> Vec<Node<'t>> {
        let callee = call.child_by_field_name("function").or_else(|| call.child_by_field_name("constructor"));
        let Some(callee) = callee else { return Vec::new() };
        if !matches!(self.store_callee_name(callee), "defineStore" | "createStore" | "Store") {
            return Vec::new();
        }
        let Some(args) = call.child_by_field_name("arguments") else { return Vec::new() };
        let mut objects = Vec::new();
        for arg in Self::named_children_of(args) {
            if !matches!(arg.kind(), "object" | "object_expression") {
                continue;
            }
            for member in Self::named_children_of(arg) {
                if member.kind() != "pair" {
                    continue;
                }
                let Some(key) = member.child_by_field_name("key") else { continue };
                if !is_vue_collection_name(self.text(key)) {
                    continue;
                }
                if let Some(value) = member.child_by_field_name("value") {
                    if matches!(value.kind(), "object" | "object_expression") {
                        objects.push(value);
                    }
                }
            }
        }
        objects
    }

    fn find_pinia_setup_fn(&self, call: Node<'t>) -> Option<Node<'t>> {
        let callee = call.child_by_field_name("function")?;
        if callee.kind() != "identifier" || self.text(callee) != "defineStore" {
            return None;
        }
        let args = call.child_by_field_name("arguments")?;
        for arg in Self::named_children_of(args) {
            if !matches!(arg.kind(), "arrow_function" | "function_expression") {
                continue;
            }
            if let Some(body) = arg.child_by_field_name("body") {
                if body.kind() == "statement_block" {
                    return Some(arg);
                }
            }
        }
        None
    }

    /// extractPiniaSetupBody: the setup body's function declarations and the
    /// function values of its variable declarations (variableTypes), each
    /// named as extractFunction names it. Comment runs are carried through
    /// the body's statements.
    fn extract_pinia_setup_body(&mut self, setup: Node<'t>) {
        let Some(body) = setup.child_by_field_name("body") else { return };
        if body.kind() != "statement_block" {
            return;
        }
        let base = self.comments.len();
        let mut cursor = body.walk();
        if !cursor.goto_first_child() {
            return;
        }
        loop {
            let stmt = cursor.node();
            if stmt.is_named() {
                let hi = self.comments.len();
                let ctx = Ctx { parent: Some(body), doc: Doc::Run(base, hi), decorators: NO_DECOS };
                if stmt.kind() == "function_declaration" {
                    self.extract_function(stmt, None, ctx);
                } else if stmt.kind() == "variable_declaration" {
                    for decl in Self::named_children_of(stmt) {
                        if decl.kind() != "variable_declarator" {
                            continue;
                        }
                        if let Some(v) = decl.child_by_field_name("value") {
                            if matches!(v.kind(), "arrow_function" | "function_expression") {
                                // The declarator and its declaration are
                                // wrappers: the statement's run.
                                self.extract_function(v, None, Ctx { parent: Some(decl), doc: ctx.doc, decorators: NO_DECOS });
                            }
                        }
                    }
                }
                self.comments.truncate(hi);
                if is_comment_kind(stmt.kind()) {
                    self.comments.push(stmt);
                } else {
                    self.comments.truncate(base);
                }
            }
            if !cursor.goto_next_sibling() {
                break;
            }
        }
        self.comments.truncate(base);
    }
}

impl<'t> Ctx<'t> {
    /// A node reached as the walked body of `parent` (a function's body, a
    /// class's, a declarator's value): its parent is known, its comment run
    /// is read from the tree if ever asked.
    fn walk_with_parent(parent: Node<'t>) -> Ctx<'t> {
        Ctx { parent: Some(parent), doc: Doc::Walk, decorators: NO_DECOS }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paren_conversion_matches_js() {
        assert_eq!(paren_conversion("(a)"), Some("a"));
        assert_eq!(paren_conversion("( *a.b )"), Some("a.b"));
        assert_eq!(paren_conversion("(\r\n foo\n)"), Some("foo"));
        assert_eq!(paren_conversion("()"), None);
        assert_eq!(paren_conversion("(a b)"), None);
        assert_eq!(paren_conversion("(\u{FEFF}a)"), Some("a"));
        assert_eq!(paren_conversion("(\u{85}a)"), None);
    }

    #[test]
    fn scope_prefixed_receivers_match_js() {
        assert!(is_scope_prefixed_receiver("variables.svc"));
        assert!(is_scope_prefixed_receiver("LOCAL.thing"));
        assert!(is_scope_prefixed_receiver("this.x"));
        assert!(!is_scope_prefixed_receiver("variables.svc.deep"));
        assert!(!is_scope_prefixed_receiver("vars.svc"));
        assert!(!is_scope_prefixed_receiver("variables."));
        assert!(!is_scope_prefixed_receiver("variables.é"));
        assert!(!is_scope_prefixed_receiver("variables.1x"));
    }

    #[test]
    fn component_paths_match_js() {
        assert!(is_component_path("a.b.Batch"));
        assert!(is_component_path("a-b.c$-d"));
        assert!(!is_component_path("a.$c"));
        assert!(!is_component_path("a..b"));
        assert!(!is_component_path("1a"));
        assert!(!is_component_path(""));
        assert!(!is_component_path("a.b."));
        assert!(!is_component_path("a/b"));
    }

    #[test]
    fn styled_word_boundary_is_ascii() {
        assert!(starts_with_styled("styled"));
        assert!(starts_with_styled("styled.div"));
        assert!(starts_with_styled("styledé"));
        assert!(!starts_with_styled("styledFoo"));
        assert!(!starts_with_styled("styled_x"));
    }

    /// Whether `text`'s UTF-8 tree has an error (the kernel then reads its
    /// UTF-16 tree, policy `All`).
    fn utf8_tree_has_error(text: &str, language: &str) -> bool {
        let mut parser = Parser::new();
        parser.set_language(&crate::langs::grammar_for(language).unwrap()).unwrap();
        crate::tree::parse_utf8(&mut parser, text).unwrap().root_node().has_error()
    }

    /// The torture fixtures walk clean, and in a debug build every carried
    /// comment run is checked against the reference's tree walk
    /// (`Walker::docstring`'s debug assertion), CRLF variants included. A
    /// broken text is read too (policy `All`), and its carried runs checked the
    /// same way: comments around an `ERROR`, a zero-width MISSING name between
    /// a comment and a declaration, decorators left before a declaration.
    #[test]
    fn fixtures_walk_with_carried_docstring_runs() {
        let fixtures = [
            ("torture.cfc", include_str!("../../__tests__/fixtures/kernel-parity/torture.cfc")),
            ("torture.cfs", include_str!("../../__tests__/fixtures/kernel-parity/torture.cfs")),
            ("torture-interface.cfc", include_str!("../../__tests__/fixtures/kernel-parity/torture-interface.cfc")),
        ];
        for (name, src) in fixtures {
            let lf = src.replace("\r\n", "\n");
            let crlf = lf.replace('\n', "\r\n");
            for text in [lf, crlf] {
                let out = crate::stack::run_guarded(text.len(), || extract(name, &text, "cfscript"));
                assert!(out.is_ok(), "{name}: {:?}", out.err());
            }
        }
        let query = "SELECT #f(a.b)#, #x.y()# FROM t WHERE id = <cfqueryparam value=\"#getId()#\">\n";
        assert!(crate::stack::run_guarded(query.len(), || extract("q.sql", query, "cfquery")).is_ok());
        let broken = "component { function a() { var x = ; } }\n";
        assert!(utf8_tree_has_error(broken, "cfscript"));
        let out = crate::stack::run_guarded(broken.len(), || extract("b.cfc", broken, "cfscript"));
        assert!(out.is_ok(), "read, not deferred: {:?}", out.err());
        for broken in [
            "// one\n/* two */\nfunction a() { var x = ; }\n// three\nfunction b() { c(); }\n",
            "component {\n  // doc\n  ) function f() { g(); }\n  /** doc 2 */\n  function h( { }\n}\n",
            "// doc\nvar = 1;\n// doc 2\nvar y = function() { z(; };\n",
            "@a @b.c function f() { g(); }\n@d\n// e\nfunction h() {}\n",
            "component { @x(1) function m() {} property ; /* p */ property string q; }\n",
            "x = { // c\n  a: function() { b(; }, /* d */ e() { f(); } };\n",
        ] {
            assert!(utf8_tree_has_error(broken, "cfscript"), "{broken:?}");
            for text in [broken.to_string(), broken.replace('\n', "\r\n")] {
                let out = crate::stack::run_guarded(text.len(), || extract("b.cfs", &text, "cfscript"));
                assert!(out.is_ok(), "{text:?}: {:?}", out.err());
            }
        }
    }

    fn run(name: &str, text: &str, language: &str) -> Result<EmitOut, String> {
        crate::stack::run_guarded(text.len(), || extract(name, text, language))
    }

    /// (nodes, refs) from the meta table (buffers.rs: abi, pad, node count,
    /// edge count, ref count).
    fn counts(out: &EmitOut) -> (u32, u32) {
        let at = |o: usize| u32::from_le_bytes(out.meta[o..o + 4].try_into().unwrap());
        (at(4), at(12))
    }

    /// The grammar's first fault (docs/grammars/tree-sitter-cfml.md): after
    /// `queryExecute(` and a quote, the cfscript scanner of v0.26.29 read the
    /// query up to the next `"` with no test for the end of the input, so each
    /// of these never returned. Since v0.26.38 (upstream's own fix) a
    /// single-quoted query is a `query_expression`, as a double-quoted one
    /// always was, with no reference, and the unterminated forms parse with an
    /// error (read from the UTF-16 tree, policy `All`; they deferred to the
    /// wasm extractor before).
    #[test]
    fn query_execute_with_no_double_quote_after_it_returns() {
        let component = |body: &str| format!("component {{\n\tfunction list() {{\n{body}\n\t}}\n}}\n");
        for (name, text) in [
            ("alone.cfs", "x = queryExecute( 'SELECT 1' );".to_string()),
            ("alone-crlf.cfs", "x = queryExecute( 'SELECT 1' );\r\n".to_string()),
            ("svc.cfc", component("\t\treturn queryExecute( 'SELECT * FROM t WHERE id = :id', { id: 1 } );")),
            ("page.cfm#cfscript", "\n\tx = queryExecute( 'SELECT 1' );\n".to_string()),
        ] {
            let out = run(name, &text, "cfscript").unwrap_or_else(|e| panic!("{name}: {e}"));
            assert_eq!(counts(&out).1, 0, "{name}: a query, not a call to queryExecute");
        }
        for (name, text) in [
            ("dq.cfs", "x = queryExecute( \"SELECT 1 );".to_string()),
            ("sq.cfs", "x = queryExecute( 'SELECT 1 );".to_string()),
            ("concat.cfs", "x = queryExecute( \"a\" & \"b );".to_string()),
            ("bare.cfs", "queryExecute(\"x".to_string()),
            ("then-code.cfs", "x = queryExecute( \"SELECT 1 ); y = 2; function f() {}".to_string()),
            ("svc.cfc", component("\t\treturn queryExecute( \"SELECT 1 );")),
            ("page.cfm#cfscript", "\n\tqueryExecute( \"x\n".to_string()),
        ] {
            assert!(utf8_tree_has_error(&text, "cfscript"), "{name}: parsed clean");
            run(name, &text, "cfscript").unwrap_or_else(|e| panic!("{name}: {e}"));
        }
    }

    /// The grammar's second fault: the tag scanner the cfquery grammar shares
    /// with the cfml grammar named tokens the cfquery grammar does not have
    /// for these tags, and the native runtime's assertion (`symbol <
    /// self->token_count`) ended the process. The patched cfquery scanner
    /// refuses them: each body returns, with a parse error where the wasm
    /// grammar has one (TAGS in __tests__/cfml-query-scanner.test.ts), and is
    /// read from its UTF-16 tree (policy `All`; such a body deferred before).
    #[test]
    fn cfquery_bodies_holding_cfml_tags_return() {
        let tags = [
            "<cfscript>x = 1;</cfscript>",
            "<cfscript>",
            "<cffunction name=\"f\">",
            "<cfquery name=\"q2\">SELECT 2",
            "<cfsavecontent variable=\"v\">x</cfsavecontent>",
            "<cfxml variable=\"v\"><a/></cfxml>",
            "<cfcomponent name=\"Zip\">",
            "</cfcomponent>",
            "</#x#>",
        ];
        for tag in tags {
            let body = format!("\n\tSELECT a FROM t WHERE id = #getId()#\n\t{tag}\n");
            assert!(utf8_tree_has_error(&body, "cfquery"), "{tag}: parsed clean");
            run("page.cfm", &body, "cfquery").unwrap_or_else(|e| panic!("{tag}: {e}"));
            for text in [format!("SELECT a {tag}"), format!("SELECT a {tag}\r\n"), tag.to_string()] {
                run("q.sql", &text, "cfquery").unwrap_or_else(|e| panic!("{text}: {e}"));
            }
        }
        // The verifier's shapes: a nested or commented-out <cfquery> inside a
        // query body, and the tag inside a string.
        for text in [
            "\n  SELECT * FROM t\n  <!--- <cfquery name=\"old\">SELECT 1 --->\n",
            "\n  SELECT 1\n  <cfquery name=\"b\">SELECT 2",
            "\n  SELECT 1\n  <cfquery name=\"b\">SELECT 2</cfquery>\n",
            "\n  SELECT 1 -- <cfquery\n",
            "\n  SELECT \"<cfquery>\"\n",
        ] {
            run("e.cfm", text, "cfquery").unwrap_or_else(|e| panic!("{text}: {e}"));
        }
    }

    /// The scanners' wide-character calls answer as the wasm runtime's
    /// (grammars/cfml/cg_wctype.h), not as the platform C library's: each text
    /// parses to the tree the shipped wasm grammar gives it (taken from
    /// web-tree-sitter, tree-sitter-cfml 0.26.46). With MSVC's functions each of these came out
    /// different on 0.26.29: U+00A0 and U+202F are spaces there, U+00B2 a digit, U+02B9
    /// and U+0E2F letters, U+10020 and U+10030 (a 16-bit wint_t) ' ' and '0',
    /// and U+017F does not uppercase to 'S'.
    #[test]
    fn scanner_wide_characters_answer_as_the_wasm_runtime() {
        let cases = [
            ("cfscript", "x = 1\u{A0}\ny = 2", "(program (expression_statement (assignment_expression left: (identifier) (ERROR (number)) right: (assignment_expression left: (identifier) right: (number)))))"),
            ("cfscript", "x = a\u{A0}\n.5", "(program (expression_statement (assignment_expression left: (identifier) right: (member_expression object: (identifier) property: (property_identifier)))))"),
            ("cfscript", "x = 1\u{A0}", "(program (ERROR (assignment_expression left: (identifier) right: (number))))"),
            ("cfscript", "x = a\n.\u{10030}5;", "(program (expression_statement (assignment_expression left: (identifier) right: (member_expression object: (identifier) property: (property_identifier)))))"),
            ("cfquery", "SELECT a <cfoutput\u{A0}>#x#</cfoutput>", "(program (query_keyword) (query_identifier) (cf_output_tag (cf_attribute (cf_attribute_name)) (hash_expression (identifier))))"),
            ("cfquery", "SELECT a <cfif x>b<cfelse\u{202F}>c</cfif>", "(program (query_keyword) (query_identifier) (cf_if_tag (identifier) (query_identifier) (cf_if_alt (cf_else_tag (MISSING \">\")) (query_operator) (query_identifier))))"),
            ("cfquery", "SELECT a <cf\u{B2}queryparam value=\"1\">", "(program (query_keyword) (query_identifier) (ERROR (identifier) (identifier)) (query_operator) (query_comparison_expression left: (double_quoted_query_value (query_value)) right: (MISSING text)))"),
            ("cfquery", "SELECT a <cfquer\u{10020} name=\"q\">", "(program (query_keyword) (query_identifier) (cf_tag (cf_start_tag (cf_tag_name) (cf_tag_attributes (cf_attribute (cf_attribute_name) (quoted_cf_attribute_value (attribute_value))))) (implicit_cf_end_tag)))"),
            ("cfquery", "SELECT a </cf\u{2B9}uery>", "(program (query_keyword) (query_identifier) (erroneous_cf_end_tag (erroneous_cf_end_tag_name)))"),
            ("cfquery", "SELECT a <cfqueryparam\u{E2F}value=\"#x#\">", "(program (query_keyword) (query_identifier) (cf_selfclose_tag (cf_attribute (cf_attribute_name) (quoted_cf_attribute_value (hash_expression (identifier)))) (cf_selfclose_void_tag_end)))"),
            ("cfquery", "SELECT a <cf\u{17F}cript>x = 1;</cfscript>", "(program (query_keyword) (query_identifier) (ERROR (identifier)) (query_operator) (query_assignment_expression left: (query_identifier) right: (query_number (number))) (query_semicolon) (erroneous_cf_end_tag (erroneous_cf_end_tag_name)))"),
        ];
        // The wasm parses UTF-16 and tree-sitter weighs error recovery in bytes, so a tree with
        // an error can recover differently from a UTF-8 parse of a non-ASCII text: on 0.26.46
        // the `<cfelse\u{202F}>` case does (U+202F is three bytes in UTF-8, one unit in UTF-16),
        // an error tree either way, and the kernel reads its UTF-16 tree, the wasm's (policy
        // `All`). Every case is checked on the wasm's own input, UTF-16, and every other one on
        // the UTF-8 as well.
        let recovers_by_encoding = "SELECT a <cfif x>b<cfelse\u{202F}>c</cfif>";
        for (language, text, wasm) in cases {
            let mut parser = Parser::new();
            parser.set_language(&crate::langs::grammar_for(language).unwrap()).unwrap();
            let utf16: Vec<u16> = text.encode_utf16().collect();
            let tree = parser.parse_utf16_le(&utf16, None).unwrap();
            assert_eq!(tree.root_node().to_sexp(), wasm, "{language} {text:?} (UTF-16)");
            let tree = parser.parse(text, None).unwrap();
            if text == recovers_by_encoding {
                assert!(tree.root_node().has_error(), "{language} {text:?}: an error tree in UTF-8 too");
            } else {
                assert_eq!(tree.root_node().to_sexp(), wasm, "{language} {text:?}");
            }
        }
    }

    #[test]
    fn rtk_hook_names() {
        assert!(is_rtk_hook_name("useGetXQuery"));
        assert!(is_rtk_hook_name("useUpdateYMutation"));
        assert!(!is_rtk_hook_name("useQuery"));
        assert!(!is_rtk_hook_name("usegetXQuery"));
        assert!(!is_rtk_hook_name("useMutation"));
        assert!(is_rtk_hook_name("useXQuery"));
    }
}
