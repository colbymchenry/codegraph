//! Ruby extraction — a faithful Rust port of `TreeSitterExtractor`'s Ruby
//! paths (src/extraction/tree-sitter.ts) plus languages/ruby.ts.
//!
//! Same porting contract as the other walkers: behavior parity, bug-for-bug.
//! The authoritative quirk list is docs/design/ruby-kernel-port-checklist.md —
//! including the load-bearing oddities this file preserves on purpose:
//! `importTypes: ['call']` funnels EVERY non-body call into extractImport (so
//! class-body DSL like `attr_accessor`, `has_many`, `define_method` and its
//! whole block emit NOTHING), hook-handled modules MULTIPLY-CAPTURE fn-ref
//! containers (each nesting level re-scans its subtree after popping), the
//! sibling-scan visibility trio (bare `private` is invisible; `private :sym` /
//! `private def x` poison every later sibling def; the def inside
//! `private def` stays public), brace-block bodies (`block_body`) are
//! invisible to bare-call extraction while `do…end` bodies emit, and the
//! value-ref DFS visits statements in REVERSE source order. Positions in
//! UTF-16 code units.
//!
//! Trees with errors (policy `Ascii`, docs/design/kernel-error-trees.md): an
//! all-ASCII file with a parse error is read from its UTF-16 tree, the
//! reference's own; one with a character outside ASCII still defers (the
//! grammar's scanner asks the platform about characters). What a tree with an
//! error reaches that a clean one did not, each the reference's text: a name
//! that is a zero-width MISSING node is the empty string, which the reference
//! tests for truthiness (a nested `def` named so is walked as any node, a bare
//! call so named is none), the value-reference scope takes in a `block` that
//! follows its node, and a file whose every symbol was lost carries the parse
//! warning.

use crate::buffers::{
    build_meta, edge_kind_index, node_kind_index, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow,
    RefRow, StrRef, Tables, FLAG_IS_EXPORTED, FLAG_IS_STATIC, FUNCTION_REF_CODE, NONE, NONE_STR,
    REF_FLAG_FILE_PATH,
};
use crate::docstring::preceding_docstring;
use crate::ids;
use crate::textutil as util;
use regex::Regex;
use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{hash_map::Entry, HashMap, HashSet, VecDeque};
use std::sync::OnceLock;
use crate::tree::{Node, Parser, Tree};

const MAX_VALUE_REF_NODES: usize = 20_000;

/// NAME_STOPLIST (function-ref.ts).
fn is_stoplisted(name: &str) -> bool {
    matches!(
        name,
        "this" | "self" | "super" | "null" | "nil" | "true" | "false" | "undefined" | "new"
            | "NULL" | "nullptr" | "None"
    )
}

/// isRubyHookCall (function-ref.ts:282-286).
fn is_ruby_hook_call(name: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^(skip_)?(before|after|around)_[a-z_]+$").unwrap());
    re.is_match(name)
        || matches!(name, "validate" | "set_callback" | "helper_method" | "rescue_from")
}

/// The hook-DSL symbol shape (`/^[A-Za-z_][A-Za-z0-9_?!]*$/`).
fn ruby_sym_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_?!]*$").unwrap())
}

/// Node `path.posix.normalize` for the require_relative path join
/// (emitRubyRequireRefs): resolve `.`/`..` lexically, collapse `//`, keep
/// unresolvable leading `..`s, preserve a trailing slash.
fn posix_normalize(p: &str) -> String {
    let is_abs = p.starts_with('/');
    let had_trailing = p.len() > 1 && p.ends_with('/');
    let mut out: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if matches!(out.last(), Some(&last) if last != "..") {
                    out.pop();
                } else if !is_abs {
                    out.push("..");
                }
            }
            s => out.push(s),
        }
    }
    let mut joined = out.join("/");
    if is_abs {
        joined = format!("/{joined}");
    }
    if joined.is_empty() || joined == "/" {
        // Node: an absolute path that normalizes to nothing is `/`, a relative
        // one `./` when it ended in a separator and `.` otherwise
        // (`require_relative "../"` in `lib/x.rb` is `./`, which holds a `/`).
        return if is_abs {
            "/".to_string()
        } else if had_trailing {
            "./".to_string()
        } else {
            ".".to_string()
        };
    }
    if had_trailing {
        joined.push('/');
    }
    joined
}

struct Scope {
    row: u32,
    kind: &'static str,
    name: String,
}

#[derive(Default)]
struct BlockParameters<'t> {
    active: HashMap<&'t str, usize>,
    bindings: Vec<&'t str>,
}

#[derive(Clone, Copy, Default)]
enum ParameterNode {
    #[default]
    Other,
    List,
    Parameter,
}

#[derive(Clone, Copy, Default)]
struct BindingVisit {
    parameter_node: ParameterNode,
    fresh_scope: bool,
}

struct ChildBindings<'t> {
    block: Option<Node<'t>>,
    children_are_parameters: bool,
    method: bool,
    scope_body: Option<Node<'t>>,
}

impl<'t> ChildBindings<'t> {
    fn visit(&self, child: Node<'t>) -> BindingVisit {
        let parameter_node = if self.children_are_parameters {
            ParameterNode::Parameter
        } else if self.block.is_some_and(|block| {
            child.kind() == "block_parameters" && block.child_by_field_name("parameters") == Some(child)
        }) {
            ParameterNode::List
        } else {
            ParameterNode::Other
        };
        BindingVisit {
            parameter_node,
            fresh_scope: self.scope_body == Some(child)
                || (self.method && child.kind() == "method_parameters"),
        }
    }
}

// Mirror rubyCaptureNames. Only examine the static regexp on the left
// of =~. A dynamic pattern can contain further matches in its interpolation.
fn capture_pattern<'t>(binary: Node<'t>, src: &'t str) -> Option<&'t str> {
    if binary.child_by_field_name("operator")?.kind() != "=~" || binary.has_error() {
        return None;
    }
    // Ruby 3.4 does not bind names when only the regexp is parenthesized.
    let literal = binary.child_by_field_name("left")?;
    if literal.kind() != "regex" || literal.named_children(&mut literal.walk()).any(|c| c.kind() == "interpolation") {
        return None;
    }
    let opener = literal.child(0)?;
    // Only ignore the closing # and its flags. Even an escaped # in the
    // body can start a comment in extended mode.
    let end = if &src[opener.byte_range()] == "%r#" {
        let closer = literal.child(literal.child_count().checked_sub(1)?)?;
        let flags = src[closer.byte_range()].strip_prefix('#')?;
        if closer.kind() != "/" || !flags.bytes().all(|b| b"imxounes".contains(&b)) {
            return None;
        }
        closer.start_byte()
    } else {
        literal.end_byte()
    };
    let pattern = src.get(opener.end_byte()..end)?;
    (!pattern.contains('#')).then_some(pattern)
}

impl<'t> BlockParameters<'t> {
    fn bind(&mut self, name: &'t str) {
        self.bindings.push(name);
        *self.active.entry(name).or_default() += 1;
    }

    fn enter(&mut self, node: Node<'t>, kind: &str, visit: BindingVisit, src: &'t str) {
        if matches!(visit.parameter_node, ParameterNode::Parameter) && kind != "destructured_parameter" {
            // Activate the name before its default and every later parameter.
            let name = if kind == "identifier" {
                Some(node)
            } else {
                node.child_by_field_name("name")
            };
            if let Some(name) = name.filter(|name| name.kind() == "identifier") {
                self.bind(&src[name.byte_range()]);
            }
        }
    }

    fn children(&self, node: Node<'t>, kind: &str, visit: BindingVisit) -> ChildBindings<'t> {
        let method = matches!(kind, "method" | "singleton_method");
        let scope_body = if method || matches!(kind, "class" | "singleton_class" | "module") {
            // Defaults and bodies have their own locals. The receiver keeps
            // the surrounding scope. Resolve the body once for all children.
            node.child_by_field_name("body")
        } else {
            None
        };
        ChildBindings {
            block: matches!(kind, "block" | "do_block").then_some(node),
            children_are_parameters: matches!(
                (visit.parameter_node, kind),
                (ParameterNode::List, "block_parameters")
                    | (ParameterNode::Parameter, "destructured_parameter")
            ),
            method,
            scope_body,
        }
    }

    fn bind_captures(&mut self, node: Node<'t>, src: &'t str) {
        // Register captures only after visiting the RHS.
        let Some(pattern) = capture_pattern(node, src) else { return };
        static TOKENS: OnceLock<Regex> = OnceLock::new();
        let tokens = TOKENS.get_or_init(|| Regex::new(
            r"\[[^\[\]\\]+\]|\\[\\dDsSwWbBAzZG.]|[\[\\]|\(\?<([a-z_][a-zA-Z0-9_]*)>|\(\?'([a-z_][a-zA-Z0-9_]*)'|\(\?[<']"
        ).unwrap());
        for token in tokens.captures_iter(pattern) {
            if let Some(name) = token.get(1).or_else(|| token.get(2)) {
                self.bind(name.as_str());
            } else if matches!(&token[0], "(?<" | "(?'" | "[" | "[^]" | "\\") {
                break;
            }
        }
    }

    fn leave(&mut self, kind: &str, start: usize) {
        if !matches!(kind, "block" | "do_block" | "lambda") {
            return;
        }
        for name in self.bindings.drain(start..) {
            if let Entry::Occupied(mut binding) = self.active.entry(name) {
                if *binding.get() == 1 {
                    binding.remove();
                } else {
                    *binding.get_mut() -= 1;
                }
            }
        }
    }
}

#[derive(Default)]
struct HeredocPairs<'t> {
    bodies: HashMap<usize, Node<'t>>,
    paired: HashSet<usize>,
}

impl<'t> HeredocPairs<'t> {
    fn collect(root: Node<'t>) -> Self {
        let mut pairs = Self::default();
        // Siblings are read in opening order. Nested bodies use a separate
        // queue because they are read before the outer body's siblings.
        let mut queues = vec![(usize::MAX, VecDeque::new())];
        let mut cursor = root.walk();
        'tree: loop {
            let node = cursor.node();
            let kind = node.kind();
            if matches!(kind, "heredoc_beginning" | "heredoc_body") {
                while node.start_byte() >= queues.last().unwrap().0 {
                    queues.pop();
                }
                let (_, openers) = queues.last_mut().unwrap();
                if kind == "heredoc_beginning" {
                    openers.push_back(node.id());
                } else {
                    if let Some(opener) = openers.pop_front() {
                        pairs.bodies.insert(opener, node);
                        pairs.paired.insert(node.id());
                    }
                    queues.push((node.end_byte(), VecDeque::new()));
                }
            }
            if cursor.goto_first_child() {
                continue;
            }
            while !cursor.goto_next_sibling() {
                if !cursor.goto_parent() {
                    break 'tree;
                }
            }
        }
        pairs
    }

    // A capture can bind the next argument or leave scope before the body
    // appears. Classify all bare reads in opener order, keeping only bound
    // IDs. The graph walker retains its original order and owners.
    fn classify(
        &self,
        node: Node<'t>,
        parent_kind: &str,
        visit: BindingVisit,
        parameters: &mut BlockParameters<'t>,
        src: &'t str,
        bindings: &mut HashSet<usize>,
    ) {
        stack_guard!();
        let kind = node.kind();
        parameters.enter(node, kind, visit, src);
        if kind == "identifier" && !parameters.active.is_empty() {
            let name = &src[node.byte_range()];
            if is_bare_call(name, parent_kind) && parameters.active.contains_key(name) {
                bindings.insert(node.id());
            }
        }
        if kind == "heredoc_beginning" {
            if let Some(&body) = self.bodies.get(&node.id()) {
                self.classify(body, kind, BindingVisit::default(), parameters, src, bindings);
            }
        }
        let children = parameters.children(node, kind, visit);
        let start = parameters.bindings.len();
        // Method defaults and the body share locals. The receiver still
        // evaluates in the surrounding scope.
        let mut locals = None;
        for child in node.named_children(&mut node.walk()) {
            if child.kind() != "heredoc_body" || !self.paired.contains(&child.id()) {
                let visit = children.visit(child);
                let scope = if visit.fresh_scope {
                    locals.get_or_insert_with(BlockParameters::default)
                } else {
                    &mut *parameters
                };
                self.classify(child, kind, visit, scope, src, bindings);
            }
        }
        if kind == "binary" {
            parameters.bind_captures(node, src);
        }
        parameters.leave(kind, start);
    }
}

#[derive(Default)]
struct Extra {
    docstring: Option<String>,
    signature: Option<String>,
    visibility: Option<u8>,
    /// The isStatic hook (languages/ruby.ts): set on every def, true for a
    /// class method (is_class_method).
    is_static: Option<bool>,
}

struct ValueScope<'t> {
    row: u32,
    node: Node<'t>,
    name: String,
}

struct Cand {
    from: u32,
    name: String,
    line: u32,
    column_byte: usize,
    row: usize,
}

#[derive(Clone, Copy)]
struct Receiver<'t> {
    definition: Node<'t>,
    end: usize,
    visible: bool,
}

// The outermost method stays the same across nested siblings, even after
// several defs end. An ordinary header has an outer method but no call scope.
#[derive(Clone, Copy, Default)]
struct MethodContext<'t> {
    outer: Option<usize>,
    singleton_part: Option<usize>,
    scope: Option<Node<'t>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum HeredocWalkScope {
    File,
    Class,
    Method,
    Header,
    Omitted,
}

#[derive(Clone, Copy)]
struct HeredocSite<'t> {
    node: Node<'t>,
    context: MethodContext<'t>,
    walk: HeredocWalkScope,
    outside_method: bool,
    receiver: Option<Receiver<'t>>,
    // The indexed declaration whose default the call walk skips.
    skipped_default: Option<Node<'t>>,
    // The hidden singleton whose own reads are excluded by an enclosing singleton.
    hidden_singleton: Option<usize>,
}

struct RelocatedDefault<'t> {
    body: Node<'t>,
    walk_calls: bool,
}

#[derive(Default)]
struct Heredocs<'t> {
    active: bool,
    openers: HashMap<usize, usize>,
    receiver_bodies: HashMap<usize, Vec<Node<'t>>>,
    relocated_defaults: HashMap<usize, Vec<RelocatedDefault<'t>>>,
    // A scoped body is skipped at its original position. Its flag says whether
    // visiting its children there would activate the file-wide heredoc walk.
    scoped_bodies: HashMap<usize, bool>,
    bodies_by_opener: HashMap<usize, Node<'t>>,
    relocated_bodies: HashSet<usize>,
    singleton_value_children: HashMap<usize, Vec<Node<'t>>>,
}

struct SingletonParts<'t> {
    enclosing: Vec<Node<'t>>,
    defaults: Vec<Node<'t>>,
    moved_heredocs: Vec<Node<'t>>,
}

pub struct Walker<'t> {
    root: Node<'t>,
    heredocs: Option<Heredocs<'t>>,
    singletons: HashMap<usize, SingletonParts<'t>>,
    moved_heredocs: HashSet<usize>,
    src: &'t str,
    file_path: &'t str,
    line_starts: util::LineStarts,
    arena: Arena,
    node_id_allocator: ids::NodeIdAllocator,
    tables: Tables,
    stack: Vec<Scope>,
    node_ids: Vec<String>,
    defined_fn_names: HashSet<String>,
    imported_names: HashSet<String>,
    fn_ref_cands: Vec<Cand>,
    fs_values: HashMap<String, u32>,
    fs_value_counts: HashMap<String, u32>,
    value_scopes: Vec<ValueScope<'t>>,
    /// For each parent, the last method whose visibility was worked out and what it was:
    /// (parent's id) -> (that method's start byte, its visibility). See `visibility_of`.
    visibility_seen: RefCell<HashMap<usize, (usize, u8)>>,
    bound_reads: Option<HashSet<usize>>,
}

const RUBY_QUOTED_APPEND_RETRIES: usize = 4;
const RUBY_QUOTED_APPEND_MENTION_LIMIT: usize = 4;

#[derive(Clone, Copy)]
struct QuotedAppend {
    start: usize,
    operator: usize,
    end: usize,
}

fn quoted_append_pattern() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"(?:^|\n)[ \t]*([a-z_][A-Za-z_0-9]*)[ \t]+<<["']"#).unwrap())
}

// A direct binding needs an identifier at the exact span of its name.
fn may_bind_before_quoted_append(tree: &Tree, prefix: &str, name: &str) -> bool {
    let Some(mut start) = prefix.find(name) else { return false };
    let root = tree.root_node();
    for _ in 0..RUBY_QUOTED_APPEND_MENTION_LIMIT {
        let end = start + name.len();
        let Some(mention) = root.named_descendant_for_byte_range(start, end) else { return true };
        if mention.kind() == "identifier" && mention.start_byte() == start && mention.end_byte() == end {
            return true;
        }
        let offset = start + 1;
        let Some(next) = prefix[offset..].find(name) else { return false };
        start = offset + next;
    }
    true
}

fn may_have_quoted_append(source: &str, tree: &Tree) -> bool {
    let mut candidates = quoted_append_pattern().captures_iter(source);
    let Some(first) = candidates.next() else { return false };
    // Check only the first candidate's prefix. Keep the walk for any other candidate.
    if !may_bind_before_quoted_append(tree, &source[..first.get(0).unwrap().start()], &first[1])
        && candidates.next().is_none()
    {
        return false;
    }
    // An empty marker or a bare Unicode word can parse as a shift in a clean retry.
    static UNCERTAIN: OnceLock<Regex> = OnceLock::new();
    !UNCERTAIN.get_or_init(|| Regex::new(r#"<<[-~]?(?:''|""|``|[A-Za-z_0-9]*[^\x00-\x7f])"#).unwrap())
        .is_match(source)
}

fn quoted_append_span(
    source: &str, call: Node<'_>, name: Node<'_>, args: Node<'_>, opener: Node<'_>,
) -> Option<QuotedAppend> {
    let bytes = source.as_bytes();
    let start = name.start_byte();
    let operator = opener.start_byte();
    let end = opener.end_byte();
    let quote = *bytes.get(operator + 2)?;
    let position = name.start_position();
    let line_start = start.checked_sub(position.column)?;
    if args.named_child_count() != 1 || call.end_byte() != end
        || end - operator <= 4 || !matches!(quote, b'"' | b'\'')
        || bytes.get(end - 1) != Some(&quote) || position.row != opener.end_position().row
        || !quoted_append_pattern().is_match(source.get(line_start..operator + 3)?)
    {
        return None;
    }
    Some(QuotedAppend { start, operator, end })
}

// An unterminated heredoc can consume both closing ends, leaving a
// top-level ERROR with the apparent command and heredoc as siblings.
// There is no method body to prove a binding until after a tentative parse.
fn quoted_append_in_root_error(
    root: Node<'_>, source: &str, visible_sites: &mut HashMap<usize, &'static str>,
) -> Option<QuotedAppend> {
    if !root.is_error() {
        return None;
    }
    let body = root.named_child(root.named_child_count().checked_sub(1)?)?;
    let marker = body.named_child(body.named_child_count().checked_sub(1)?)?;
    let mut statement = body.prev_named_sibling()?;
    if statement.kind() == "comment" {
        let before = statement.prev_named_sibling()?;
        if source.as_bytes().get(statement.start_byte()) != Some(&b'#')
            || before.end_position().row != statement.start_position().row
            || !source.get(before.end_byte()..statement.start_byte())?
                .bytes().all(|byte| matches!(byte, b' ' | b'\t'))
        {
            return None;
        }
        statement = before;
    }
    // A trailing semicolon can wrap the command and preceding statements in a body_statement.
    let call = if statement.kind() == "body_statement" {
        let call = statement.named_child(statement.named_child_count().checked_sub(1)?)?;
        let suffix = source.get(call.end_byte()..statement.end_byte())?
            .trim_start_matches([' ', '\t']).strip_prefix(';')?;
        if !suffix.bytes().all(|byte| matches!(byte, b' ' | b'\t' | b'\r' | b'\n')) {
            return None;
        }
        call
    } else {
        statement
    };
    if body.kind() != "heredoc_body" || marker.kind() != "heredoc_end"
        || marker.start_byte() != source.len() || marker.end_byte() != source.len()
        || call.kind() != "call" || call.child_by_field_name("receiver").is_some()
    {
        return None;
    }
    let name = call.child_by_field_name("method")?;
    let args = call.child_by_field_name("arguments")?;
    let opener = args.named_child(0)?;
    let gap = source.get(name.end_byte()..opener.start_byte())?;
    if name.kind() != "identifier" || name.start_byte() != call.start_byte()
        || args.kind() != "argument_list" || opener.kind() != "heredoc_beginning"
        || gap.is_empty() || !gap.bytes().all(|c| matches!(c, b' ' | b'\t'))
    {
        return None;
    }
    let append = quoted_append_span(source, call, name, args, opener)?;

    // Preserve intact declarations already exposed before the apparent opener.
    // Other direct children can be fragments of the lost class or method.
    let mut cursor = root.walk();
    for (visited, child) in root.named_children(&mut cursor).enumerate() {
        if child.start_byte() >= append.start {
            break;
        }
        if visited & 255 == 0 && crate::parse_budget::deadline_reached() {
            return None;
        }
        let kind = child.kind();
        if matches!(kind, "class" | "module" | "method" | "singleton_method") && !child.has_error() {
            visible_sites.insert(child.start_byte(), kind);
        }
    }
    Some(append)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WalkScope {
    File,
    Class,
    Method,
    Skipped,
}

// Match the method body walker's statement and name filters exactly.
fn is_bare_call(name: &str, parent: &str) -> bool {
    matches!(
        parent,
        "body_statement" | "then" | "else" | "do" | "begin" | "rescue" | "ensure" | "when"
    ) && !matches!(
        name,
        "true" | "false" | "nil" | "self" | "super" | "__FILE__" | "__LINE__" | "__dir__"
    ) && name.as_bytes().first().is_some_and(|c| !c.is_ascii_uppercase())
}

fn local_binding(node: Node, parent: Node) -> bool {
    let field = match parent.kind() {
        "method_parameters" | "block_parameters" | "lambda_parameters" | "destructured_parameter" => return true,
        "assignment" | "operator_assignment" => "left",
        "optional_parameter" | "keyword_parameter" | "splat_parameter"
        | "hash_splat_parameter" | "block_parameter" => "name",
        _ => return false,
    };
    parent.child_by_field_name(field).is_some_and(|n| n.id() == node.id())
}

// In recovery, only actual parameter names prove a binding. In particular,
// do not visit keyword defaults or descend into blocks within those defaults.
fn root_append_has_parameter(method: Node<'_>, name: &str, source: &str) -> bool {
    let Some(parameters) = method.child_by_field_name("parameters") else { return false };
    let mut cursor = parameters.walk();
    let mut visited = 0;
    loop {
        if visited & 255 == 0 && crate::parse_budget::deadline_reached() {
            return false;
        }
        visited += 1;
        let node = cursor.node();
        match node.kind() {
            "method_parameters" | "destructured_parameter" => {
                if cursor.goto_first_child() {
                    continue;
                }
            }
            kind => {
                let binding = match kind {
                    "identifier" => Some(node),
                    "optional_parameter" | "keyword_parameter" | "splat_parameter"
                    | "hash_splat_parameter" | "block_parameter" => node.child_by_field_name("name"),
                    _ => None,
                };
                if binding.is_some_and(|binding| {
                    binding.kind() == "identifier" && source.get(binding.byte_range()) == Some(name)
                }) {
                    return true;
                }
            }
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return false;
            }
        }
    }
}

// In sync with findRubyQuotedAppend in src/extraction/languages/ruby.ts.
fn find_quoted_append(
    root: Node<'_>,
    source: &str,
    visible_sites: &mut HashMap<usize, &'static str>,
    retry: bool,
    root_error_append: Option<&QuotedAppend>,
) -> Result<Option<QuotedAppend>, ()> {
    let mut locals_by_body = HashMap::from([(root.id(), HashSet::new())]);
    // Only explicit parameters prove an append receiver in a block body.
    let mut block_parameters_by_body = HashMap::new();
    let mut cursor = root.walk();
    let mut ancestors: Vec<Node<'_>> = Vec::new();
    let bytes = source.as_bytes();
    let mut first_words = None;
    let first_escape = source.find('\\');
    let mut visited = 0;
    let mut open_heredocs = 0;
    let mut scopes = Vec::new();
    // Local bindings on the retry can disprove a bare call even when
    // they are insufficient to prove an append receiver.
    let mut bindings: Vec<(Node<'_>, usize)> = Vec::new();
    let mut bound_until: HashMap<(usize, &str), usize> = HashMap::new();
    let mut header_end = 0;
    let mut candidate = None;
    let mut verified_root_append = root_error_append.is_none();
    loop {
        if visited & 255 == 0 && crate::parse_budget::deadline_reached() {
            return Err(());
        }
        visited += 1;
        let node = cursor.node();
        if candidate.is_none() && (node.is_error() || node.is_missing()) {
            return Err(());
        }

        // Record sites visible after the first append. Reject a retry that
        // moves one into an unvisited subtree, but only when still parsed as
        // code. An actual heredoc can hide a whole apparent definition.
        let kind = node.kind();
        let mut scope = if node.start_byte() < header_end {
            WalkScope::Skipped
        } else {
            scopes.last().copied().unwrap_or(WalkScope::File)
        };
        let mut visible = false;
        if scope != WalkScope::Skipped {
            if matches!(kind, "class" | "method")
                || (scope != WalkScope::Method && matches!(kind, "module" | "singleton_method"))
            {
                visible = true;
                scope = if matches!(kind, "class" | "module") { WalkScope::Class } else { WalkScope::Method };
                // A bodiless class walks the whole header. Methods and modules
                // visit only their bodies, skipping receivers and default values.
                header_end = match node.child_by_field_name("body") {
                    Some(body) => body.start_byte(),
                    None if kind == "class" => 0,
                    None => node.end_byte(),
                };
            } else if kind == "assignment" && scope != WalkScope::Method {
                let left = node.child_by_field_name("left").map(|left| left.kind());
                if scope == WalkScope::File || left == Some("constant") {
                    visible = matches!(left, Some("identifier" | "constant"));
                    scope = WalkScope::Skipped;
                }
            } else if kind == "call" && scope != WalkScope::Method {
                let method = node.child_by_field_name("method").and_then(|n| source.get(n.byte_range()));
                if matches!(method, Some("include" | "extend" | "prepend"))
                    && node.child_by_field_name("receiver").is_none()
                    && node.child_by_field_name("arguments").is_some()
                {
                    visible = true;
                    scope = WalkScope::Skipped; // The mixin hook consumes the entire call.
                } else if matches!(method, Some("require" | "require_relative")) {
                    visible = true;
                }
            }
        }
        // The body walker emits ordinary calls. Keep them distinct from
        // imports and mixins, which also parse as calls outside methods.
        // The append's own call is visited before its heredoc sets candidate.
        if kind == "call" {
            if candidate.is_some()
                && scope == WalkScope::Method
                && node.child_by_field_name("method").is_some_and(|m| m.end_byte() > m.start_byte())
            {
                visible_sites.insert(node.start_byte(), "body_call");
            } else if retry && scope != WalkScope::Method && visible_sites.get(&node.start_byte()) == Some(&"body_call") {
                return Err(());
            }
        }
        if kind == "identifier" && (candidate.is_some() || retry) {
            if let Some(&parent) = ancestors.last() {
                let name = source.get(node.byte_range()).ok_or(())?;
                visible = scope == WalkScope::Method && is_bare_call(name, parent.kind());
                if let Some(&(local, owner)) = bindings.last() {
                    if local_binding(node, parent) {
                        // A block captures outer names. A new name expires at its end.
                        let end = bound_until.entry((owner, name)).or_insert(0);
                        *end = (*end).max(local.end_byte());
                    }
                }
            }
        }
        if candidate.is_some() && visible {
            visible_sites.insert(node.start_byte(), kind);
        }
        if root_error_append.is_some() && visible && visible_sites.get(&node.start_byte()) == Some(&kind) {
            visible_sites.remove(&node.start_byte());
        }
        if retry && !visible && visible_sites.get(&node.start_byte()) == Some(&kind) && node.is_named() {
            // A shadowed identifier in the repaired tree is a variable read.
            if kind != "identifier" {
                return Err(());
            }
            let &(_, owner) = bindings.last().ok_or(())?;
            let name = source.get(node.byte_range()).ok_or(())?;
            if bound_until.get(&(owner, name)).copied().unwrap_or(0) <= node.start_byte() {
                return Err(());
            }
        }

        match kind {
            _ if candidate.is_some() => {}
            // The scanner can end embedded documentation at an indented
            // =end or an =end prefix, exposing the rest as code.
            "comment" if bytes.get(node.start_byte()) == Some(&b'=') => return Err(()),
            "argument_list" if matches!(bytes.get(node.start_byte()).copied(), Some(b'/' | b'%')) => {
                // Ruby whitespace on the right can make a literal an operator.
                if matches!(bytes.get(node.start_byte() + 1).copied(), Some(b'\t'..=b'\r' | b' ')) {
                    return Err(());
                }
                let parent = ancestors.last();
                // Bare yield can be the left operand when the operator is adjacent.
                if parent.is_some_and(|parent| {
                    parent.kind() == "yield" && parent.start_byte() + "yield".len() == node.start_byte()
                }) {
                    return Err(());
                }
                // A local name or an unseparated receiver call can be the left
                // operand of division or modulo, even if the parser sees a literal.
                if let Some(call) = parent.filter(|call| call.kind() == "call") {
                    let method = call.child_by_field_name("method").ok_or(())?;
                    let gap = bytes.get(method.end_byte()..node.start_byte()).ok_or(())?;
                    if call.child_by_field_name("receiver").is_none()
                        || gap.is_empty()
                        || gap.iter().any(|&byte| !matches!(byte, b' ' | b'\t'))
                    {
                        return Err(());
                    }
                }
            }
            "<<" => {
                // The grammar can read a command heredoc as a binary shift.
                let start = node.start_byte();
                if ancestors.last().is_some_and(|parent| parent.kind() == "binary")
                    && start > 0
                    && matches!(bytes[start - 1], b'\t'..=b'\r' | b' ')
                    && !matches!(bytes.get(node.end_byte()).copied(), Some(b'\t'..=b'\r' | b' '))
                {
                    return Err(());
                }
            }
            "heredoc_end" => {
                if node.start_byte() == node.end_byte() || open_heredocs == 0 {
                    return Err(());
                }
                open_heredocs -= 1;
            }
            "uninterpreted" => {
                // The node starts just after __END__, which must occupy its own line.
                let rest = &bytes[node.start_byte()..];
                if node.start_position().column != "__END__".len()
                    || !(rest.is_empty() || rest.starts_with(b"\n") || rest.starts_with(b"\r\n"))
                {
                    return Err(());
                }
            }
            "class" | "module" | "singleton_class" | "method" | "singleton_method" | "block" | "do_block" => {
                if let Some(body) = node.child_by_field_name("body") {
                    let mut locals = HashSet::new();
                    if let Some(params) = node.child_by_field_name("parameters") {
                        for parameter in params.named_children(&mut params.walk()) {
                            let name = if parameter.kind() == "optional_parameter" {
                                parameter.child_by_field_name("name")
                            } else {
                                Some(parameter)
                            };
                            if let Some(name) = name.filter(|n| n.kind() == "identifier") {
                                locals.insert(source.get(name.byte_range()).ok_or(())?);
                            }
                        }
                    }
                    if matches!(kind, "block" | "do_block") {
                        if !locals.is_empty() {
                            block_parameters_by_body.insert(body.id(), locals);
                        }
                    } else {
                        locals_by_body.insert(body.id(), locals);
                    }
                }
            }
            "binary" if root_error_append.is_some_and(|append| {
                node.start_byte() == append.start && node.end_byte() == append.end
            }) => {
                let [.., owner, _, method, body] = ancestors.as_slice() else { return Err(()) };
                let name = node.child_by_field_name("left")
                    .and_then(|left| source.get(left.byte_range())).ok_or(())?;
                if scope != WalkScope::Method
                    || !matches!(owner.kind(), "class" | "module")
                    || !matches!(method.kind(), "method" | "singleton_method")
                    || method.child_by_field_name("body").is_none_or(|node| node.id() != body.id())
                    || (!locals_by_body.get(&body.id()).is_some_and(|locals| locals.contains(name))
                        && !root_append_has_parameter(*method, name, source))
                {
                    return Err(());
                }
                verified_root_append = true;
            }
            "assignment" => {
                if let Some(locals) = ancestors.last().and_then(|p| locals_by_body.get_mut(&p.id())) {
                    if let Some(left) = node.child_by_field_name("left").filter(|n| n.kind() == "identifier") {
                        locals.insert(source.get(left.byte_range()).ok_or(())?);
                    }
                }
            }
            "heredoc_beginning" => {
                open_heredocs += 1;
                let args = ancestors.last().ok_or(())?;
                let operator = node.start_byte();
                let mut gap_start = operator;
                while gap_start > 0 && matches!(bytes[gap_start - 1], b' ' | b'\t') {
                    gap_start -= 1;
                }
                let separator = gap_start.checked_sub(1).map(|at| bytes[at]);
                // A separator in an expression's operand position makes this a heredoc.
                let explicit_operand = match args.kind() {
                    "argument_list" => matches!(separator, Some(b'(' | b',')),
                    "array" => matches!(separator, Some(b'[' | b',')),
                    "assignment" => separator == Some(b'=')
                        && args.child_by_field_name("right").is_some_and(|right| right.id() == node.id()),
                    "optional_parameter" => separator == Some(b'=')
                        && args.child_by_field_name("value").is_some_and(|value| value.id() == node.id()),
                    _ => false,
                };
                if !explicit_operand {
                    let [outer @ .., call, args] = ancestors.as_slice() else { return Err(()) };
                    if args.kind() != "argument_list" || call.kind() != "call" {
                        return Err(());
                    }
                    let name = call.child_by_field_name("method").filter(|n| n.kind() == "identifier").ok_or(())?;
                    // A sigil or continuation can make a shift look like a command.
                    if operator == gap_start || name.end_byte() != gap_start {
                        return Err(());
                    }
                    if call.child_by_field_name("receiver").is_none() {
                        if name.start_byte() != call.start_byte() {
                            return Err(());
                        }
                        let locals = outer.last().and_then(|p| locals_by_body.get(&p.id()));
                        let start = name.start_byte();
                        let p = name.start_position();
                        let line_start = start.checked_sub(p.column).ok_or(())?;
                        let word = source.get(name.byte_range()).ok_or(())?;
                        let block_parameters = outer.last().and_then(|p| block_parameters_by_body.get(&p.id()));
                        if !locals.is_some_and(|names| names.contains(word))
                            && !block_parameters.is_some_and(|names| names.contains(word))
                        {
                            // A prior mention might bind this name outside the forms we track.
                            static WORD: OnceLock<Regex> = OnceLock::new();
                            static LOCAL: OnceLock<Regex> = OnceLock::new();
                            let local = LOCAL.get_or_init(|| Regex::new(r"^[a-z_][A-Za-z_0-9]*$").unwrap());
                            let implicit = word.strip_prefix('_').is_some_and(|tail| {
                                !tail.is_empty() && tail.bytes().all(|byte| byte.is_ascii_digit())
                            });
                            if locals.is_none()
                                || !bytes[line_start..start].iter().all(|c| matches!(c, b' ' | b'\t'))
                                || !local.is_match(word) || implicit
                                || matches!(word, "it" | "__FILE__" | "__LINE__" | "__ENCODING__")
                                || first_escape.is_some_and(|escape| escape < start)
                            {
                                return Err(());
                            }
                            let words = first_words.get_or_insert_with(|| {
                                let mut result = HashMap::new();
                                let pattern = WORD.get_or_init(|| Regex::new(r"[A-Za-z_0-9]+").unwrap());
                                for found in pattern.find_iter(source) {
                                    result.entry(found.as_str()).or_insert(found.start());
                                }
                                result
                            });
                            if words.get(word) != Some(&start) {
                                return Err(());
                            }
                        } else {
                            candidate = Some(quoted_append_span(source, *call, name, *args, node).ok_or(())?);
                            if retry {
                                return Ok(candidate);
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        if cursor.goto_first_child() {
            if retry {
                match kind {
                    "method" | "singleton_method" | "singleton_class" | "class" | "module" => {
                        bindings.push((node, node.id()));
                    }
                    "block" | "do_block" | "lambda" => {
                        if let Some(&(_, owner)) = bindings.last() {
                            bindings.push((node, owner));
                        }
                    }
                    _ => {}
                }
            }
            ancestors.push(node);
            scopes.push(scope);
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                // The scanner can lose a terminator without producing an error node.
                return if candidate.is_some() || (verified_root_append && open_heredocs == 0
                    && (root_error_append.is_none() || visible_sites.is_empty()))
                {
                    Ok(candidate)
                } else {
                    Err(())
                };
            }
            if ancestors.pop() == bindings.last().map(|&(node, _)| node) {
                bindings.pop();
            }
            scopes.pop();
        }
    }
}

fn quoted_append_is_shift(root: Node<'_>, append: &QuotedAppend) -> bool {
    let Some(binary) = root.named_descendant_for_byte_range(append.start, append.end) else { return false };
    binary.kind() == "binary"
        && !binary.has_error()
        && binary.start_byte() == append.start
        && binary.end_byte() == append.end
        && binary.child_by_field_name("left")
            .is_some_and(|n| n.kind() == "identifier" && n.start_byte() == append.start)
        && binary.child_by_field_name("operator")
            .is_some_and(|n| n.kind() == "<<" && n.start_byte() == append.operator - 1)
        && binary.child_by_field_name("right")
            .is_some_and(|n| n.kind() == "string" && n.start_byte() == append.operator + 2 && n.end_byte() == append.end)
}

pub fn extract(file_path: &str, source: &str) -> Result<EmitOut, String> {
    let grammar = crate::langs::grammar_for("ruby").ok_or("no ruby grammar")?;
    let t0 = std::time::Instant::now();
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language(ruby) failed: {e}"))?;
    let mut tree = crate::tree::parse(&mut parser, source, "ruby")?;
    if may_have_quoted_append(source, &tree) {
        let mut parsed = Cow::Borrowed(source);
        let mut tentative: Option<crate::tree::Tree> = None;
        let mut visible_sites = HashMap::new();
        let root_error_append = quoted_append_in_root_error(tree.root_node(), source, &mut visible_sites);
        for attempt in 0..=RUBY_QUOTED_APPEND_RETRIES {
            if crate::parse_budget::deadline_reached() {
                break;
            }
            let current = tentative.as_ref().unwrap_or(&tree);
            let found = match (&root_error_append, attempt) {
                (Some(append), 0) => Ok(Some(*append)),
                _ => find_quoted_append(
                    current.root_node(), &parsed, &mut visible_sites, tentative.is_some(), root_error_append.as_ref(),
                ),
            };
            let append = match found {
                Ok(Some(append)) if attempt < RUBY_QUOTED_APPEND_RETRIES
                    && (root_error_append.is_none() || attempt == 0) => append,
                Ok(None) if !crate::parse_budget::deadline_reached() => {
                    if let Some(repaired) = tentative.take() {
                        tree = repaired;
                    }
                    break;
                }
                _ => break,
            };
            if crate::parse_budget::deadline_reached() {
                break;
            }
            let mut corrected = parsed.into_owned();
            let before = append.operator - 1;
            let shift = if corrected.as_bytes()[before] == b'\t' { "<<\t" } else { "<< " };
            corrected.replace_range(before..append.operator + 2, shift);
            let retry = match crate::tree::parse(&mut parser, &corrected, "ruby") {
                Ok(tree) => tree,
                // Let WASM judge an error tree outside the native parity policy.
                Err(err) if err.starts_with("defer:") => return Err(err),
                Err(_) => break,
            };
            if (root_error_append.is_some() && retry.root_node().has_error())
                || !quoted_append_is_shift(retry.root_node(), &append)
            {
                break;
            }
            tentative = Some(retry);
            parsed = Cow::Owned(corrected);
        }
    }

    // Mirror rubyBoundReads. The graph walk can skip method defaults even
    // though a capture in a default binds in the body.
    let captures = source.contains("=~") && (source.contains("(?<") || source.contains("(?'"));
    let heredocs = source.contains("<<");
    let mut bound_reads = None;
    if captures || (heredocs && source.contains('|')) {
        let root = tree.root_node();
        let pairs = if heredocs { HeredocPairs::collect(root) } else { HeredocPairs::default() };
        if captures || !pairs.paired.is_empty() {
            let mut bindings = HashSet::new();
            pairs.classify(
                root,
                "",
                BindingVisit::default(),
                &mut BlockParameters::default(),
                source,
                &mut bindings,
            );
            bound_reads = Some(bindings);
        }
    }

    let mut w = Walker {
        root: tree.root_node(),
        heredocs: None,
        singletons: HashMap::new(),
        moved_heredocs: HashSet::new(),
        src: source,
        file_path,
        line_starts: util::line_starts(source),
        arena: Arena::default(),
        node_id_allocator: ids::NodeIdAllocator::default(),
        tables: Tables::default(),
        stack: Vec::new(),
        node_ids: Vec::new(),
        defined_fn_names: HashSet::new(),
        imported_names: HashSet::new(),
        fn_ref_cands: Vec::new(),
        fs_values: HashMap::new(),
        fs_value_counts: HashMap::new(),
        value_scopes: Vec::new(),
        visibility_seen: RefCell::new(HashMap::new()),
        bound_reads,
    };

    let line_count = source.bytes().filter(|b| *b == b'\n').count() as u32 + 1;
    let base_name = crate::jspath::basename_utf8(file_path);
    let mut flags = BoolFlags::default();
    flags.set(FLAG_IS_EXPORTED, false);
    let file_id = w.arena.put(&ids::file_node_id(file_path));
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
        id: file_id,
        docstring: NONE_STR,
        signature: NONE_STR,
        decorators: NONE_STR,
        type_parameters: NONE_STR,
        return_type: NONE_STR,
        extra_json: NONE_STR,
    });
    w.node_ids.push(ids::file_node_id(file_path));
    w.stack.push(Scope { row: 0, kind: "file", name: base_name.to_string() });

    w.visit_node(tree.root_node());
    w.flush_fn_ref_candidates();
    w.flush_value_refs(tree.root_node());
    w.stack.pop();

    // TreeSitterExtractor.extract: a tree with an error that gave no symbol
    // carries the reference's parse warning. Every node but the file node is a
    // symbol (a module and an import too); Ruby has no re-export imports.
    let errors = if tree.root_node().has_error() && w.node_ids.len() <= 1 {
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

/// Match Ruby's FIFO openers, with interpolation heredocs queued inside their parent body.
fn ruby_heredocs<'t>(root: Node<'t>, src: &str) -> Heredocs<'t> {
    use HeredocWalkScope::{Class, File, Header, Method, Omitted};
    let mut heredocs = Heredocs::default();
    let mut pending = vec![Some((HeredocSite {
        node: root, context: MethodContext::default(), walk: File, outside_method: true, receiver: None,
        skipped_default: None,
        hidden_singleton: None,
    }, None))];
    let mut levels = vec![(VecDeque::new(), false)];
    while let Some(step) = pending.pop() {
        let Some((site, parent_id)) = step else {
            levels.pop();
            continue;
        };
        let HeredocSite {
            node, mut context, mut walk, mut outside_method, receiver, skipped_default, mut hidden_singleton,
        } = site;
        let (level, values_only) = levels.last_mut().unwrap();
        let mut values_only = *values_only;
        let children = node.named_children(&mut node.walk()).collect::<Vec<_>>();
        let kind = node.kind();
        match kind {
            "heredoc_beginning" => level.push_back(site),
            "heredoc_body" => {
                if let Some(opener) = level.pop_front() {
                    heredocs.openers.insert(node.id(), opener.node.start_byte());
                    // Interpolations walk with the opener, even if the parser put the body
                    // outside that scope. Use it when matching heredocs nested in the body.
                    if opener.context.scope.is_some() {
                        context = opener.context;
                    }
                    outside_method = opener.outside_method;
                    hidden_singleton = opener.hidden_singleton;
                    // A receiver body can be deep in the parameters or body.
                    // Direct children are classified by their opener at the def.
                    let body_end = node.end_byte();
                    if values_only {
                        // The call walk never enters this interpolation. For singleton
                        // readers, follow its inner heredocs from their openers so a
                        // detached default stays separate from a detached receiver.
                        heredocs.singleton_value_children.insert(opener.node.id(), children.clone());
                        heredocs.singleton_value_children.insert(node.id(), Vec::new());
                    } else if let Some(owner) = opener.receiver.filter(|owner| {
                        owner.visible && body_end > owner.end && body_end <= owner.definition.end_byte()
                    }) {
                        if node.start_byte() >= owner.end && parent_id != Some(owner.definition.id()) {
                            heredocs.receiver_bodies.entry(owner.definition.id()).or_default().push(node);
                        }
                    } else {
                        // The value walk reads ordinary headers. Follow the opener whenever
                        // a nested singleton separates it from its body, including receivers.
                        let landing = site.context;
                        // Cross-method recovery needs a real owner and a visited destination
                        // declaration. An ordinary header is eligible for value reads only.
                        let landing_walk = if landing.scope.is_some() { Method } else { Header };
                        let moved_default = opener.skipped_default.filter(|owner| {
                            (opener.context.outer == landing.outer && opener.context.singleton_part != landing.singleton_part)
                                || (opener.walk == Header && site.walk == landing_walk
                                    && landing.outer.is_some() && node.start_byte() >= owner.end_byte())
                        });
                        if let Some(owner) = moved_default {
                            context = opener.context;
                            // A body landing in another header moves only its reads.
                            let defaults = heredocs.relocated_defaults.entry(owner.id()).or_default();
                            defaults.push(RelocatedDefault { body: node, walk_calls: landing.scope.is_some() });
                            if landing.scope.is_some() {
                                context.scope = Some(owner);
                            } else {
                                values_only = true;
                            }
                        }
                        if moved_default.is_some() || opener.context.scope.is_some_and(|owner| {
                            Some(owner) != landing.scope && parent_id != Some(owner.id())
                        }) {
                            heredocs.bodies_by_opener.insert(opener.node.id(), node);
                            heredocs.relocated_bodies.insert(node.id());
                            if !values_only && walk != Omitted && matches!(opener.walk, Method | Header) {
                                walk = Method;
                            }
                        } else if hidden_singleton != site.hidden_singleton {
                            // Moving across a hidden singleton only changes singleton readers.
                            heredocs.singleton_value_children.insert(opener.node.id(), children.clone());
                            heredocs.singleton_value_children.insert(node.id(), Vec::new());
                        }
                    }
                    // Only nested singleton readers exclude a body opened outside a method.
                    if outside_method {
                        heredocs.singleton_value_children.insert(node.id(), Vec::new());
                    }
                }
                if values_only {
                    walk = Omitted;
                }
                levels.push((VecDeque::new(), values_only));
                pending.push(None);
            }
            _ => {}
        }
        let singleton = kind == "singleton_method";
        let method = kind == "method";
        let object = if singleton { node.child_by_field_name("object") } else { None };
        let body = if singleton || method { node.child_by_field_name("body") } else { None };
        let parameters = if singleton || method { node.child_by_field_name("parameters") } else { None };
        // A def inside a skipped header cannot restart the call walk. For a
        // visited nested singleton, the receiver still runs in the enclosing scope.
        let visible = context.outer.is_none() || context.scope.is_some();
        let walks_parameters = singleton && context.scope.is_some();
        let (header, inside) = if visible && (singleton || method) {
            let header = MethodContext {
                outer: context.outer.or(Some(node.id())),
                singleton_part: if walks_parameters { Some(node.id()) } else { context.singleton_part },
                scope: if walks_parameters { context.scope } else { None },
            };
            (header, MethodContext { scope: Some(node), ..header })
        } else if visible && kind == "class" {
            (MethodContext::default(), MethodContext::default())
        } else {
            (context, context)
        };
        let starts_scope = singleton || method || kind == "class";
        let inherited = if starts_scope { None } else { receiver };
        // Match the declaration dispatcher's subtree skips. Inside a method it
        // is the call walker instead, which traverses assignments and modules.
        let dispatches = matches!(walk, File | Class);
        let class_like = kind == "class" || (dispatches && kind == "module");
        let class_body = if class_like { node.child_by_field_name("body") } else { None };
        let name = if singleton || method { node.child_by_field_name("name") } else { None };
        let skipped_assignment = kind == "assignment" && (walk == File || (walk == Class &&
            node.child_by_field_name("left").or_else(|| children.first().copied())
                .is_some_and(|left| left.kind() == "constant")));
        let skipped_mixin = dispatches && kind == "call" && node.child_by_field_name("receiver").is_none()
            && node.child_by_field_name("method").is_some_and(|name| {
                matches!(src.get(name.byte_range()), Some("include" | "extend" | "prepend"))
            }) && (node.child_by_field_name("arguments").is_some()
                || children.iter().any(|child| child.kind() == "argument_list"));
        pending.extend(children.into_iter().rev().map(|child| {
            let enters_scope = Some(child) == body || (walks_parameters && Some(child) == parameters);
            let mut child_context = if enters_scope { inside } else { header };
            let is_receiver = object == Some(child);
            let receiver = if is_receiver {
                // A default opened in the receiver can land inside this very singleton.
                if walks_parameters {
                    child_context.singleton_part = Some(child.id());
                }
                Some(Receiver { definition: node, end: child.end_byte(), visible })
            } else {
                inherited
            };
            let hidden_part = singleton && !visible && !is_receiver;
            let child_walk = if walk == Omitted || ((starts_scope || kind == "module") && walk == Header)
                || skipped_assignment || skipped_mixin
            {
                Omitted
            } else if singleton || method {
                if name.is_none_or(|name| name.is_missing()) {
                    Omitted
                } else if enters_scope || walks_parameters {
                    Method
                } else {
                    Header
                }
            } else if class_like {
                match class_body {
                    Some(body) if body == child => Class,
                    None if kind == "class" => Class,
                    _ => Omitted,
                }
            } else {
                walk
            };
            Some((HeredocSite {
                node: child,
                context: child_context,
                walk: child_walk,
                // A method receiver evaluates in the surrounding scope.
                outside_method: if visible && starts_scope && !is_receiver {
                    kind == "class"
                } else {
                    outside_method
                },
                receiver,
                // An unvisited declaration keeps the nearest indexed default owner.
                skipped_default: if visible && !walks_parameters && Some(child) == parameters {
                    Some(node)
                } else if (starts_scope && visible && !is_receiver) || kind == "heredoc_body" {
                    None
                } else {
                    skipped_default
                },
                hidden_singleton: if hidden_part { Some(node.id()) } else { hidden_singleton },
            }, Some(node.id())))
        }));
    }
    heredocs
}

impl<'t> Walker<'t> {
    fn text(&self, node: Node) -> &'t str {
        &self.src[node.byte_range()]
    }
    /// rubyConstructedClass (tree-sitter.ts): the class a call receiver
    /// constructs, as written — `Foo` for `Foo.new(key)`, `Billing::Card` for
    /// `Billing::Card.new`, `::Foo` for `::Foo.new`; None for any other
    /// receiver, a `new` on a value (`klass.new`) among them.
    fn constructed_class(&self, receiver: Node) -> Option<&'t str> {
        if receiver.kind() != "call" {
            return None;
        }
        let method = receiver.child_by_field_name("method")?;
        let made = receiver.child_by_field_name("receiver")?;
        if self.text(method) != "new" || !is_constant_path(made) {
            return None;
        }
        Some(self.text(made))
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
    fn inside_class_like(&self) -> bool {
        self.stack
            .last()
            .map(|s| matches!(s.kind, "class" | "struct" | "interface" | "trait" | "enum" | "module"))
            .unwrap_or(false)
    }

    fn push_ref(&mut self, from_row: u32, name: &str, kind_code: u8, line: u32, column: u32) {
        let name_ref = self.arena.put(name);
        self.tables.push_ref(&RefRow {
            from_idx: from_row,
            kind: kind_code,
            line,
            column,
            reference_name: name_ref,
            candidates: NONE_STR,
            from_id_str: NONE_STR,
        });
        if kind_code == edge_kind_index("imports").unwrap() {
            if util::simple_name().is_match(name) {
                self.imported_names.insert(name.to_string());
            } else if let Some(c) = util::qualified_import().captures(name) {
                self.imported_names.insert(c[1].to_string());
            }
        }
    }

    fn push_ref_at(&mut self, from_row: u32, name: &str, kind_code: u8, node: Node) {
        self.push_ref(from_row, name, kind_code, self.line_of(node), self.col_of(node));
    }

    // --- createNode ------------------------------------------------------------

    fn create_node(&mut self, kind: &'static str, name: &str, node: Node<'t>, extra: Extra) -> Option<u32> {
        if name.is_empty() {
            return None;
        }
        let start_line = self.line_of(node);
        let column = self.col_of(node);
        let id = self.node_id_allocator.generate(self.file_path, kind, name, start_line, column);
        let end_line = node.end_position().row as u32 + 1; // no resolveBody for ruby

        let qualified = {
            let mut parts: Vec<&str> = Vec::new();
            for s in &self.stack {
                if s.kind != "file" {
                    parts.push(&s.name);
                }
            }
            let mut qn = parts.join("::");
            if !qn.is_empty() {
                qn.push_str("::");
            }
            qn.push_str(name);
            qn
        };

        let name_ref = self.arena.put(name);
        let qn_ref = self.arena.put(&qualified);
        let id_ref = self.arena.put(&id);
        let doc_ref = opt_str(&mut self.arena, extra.docstring.as_deref());
        let sig_ref = opt_str(&mut self.arena, extra.signature.as_deref());
        // No isExported/isAsync hooks; isStatic only for defs.
        let mut flags = BoolFlags::default();
        if let Some(v) = extra.is_static {
            flags.set(FLAG_IS_STATIC, v);
        }
        let row = self.tables.push_node(&NodeRow {
            kind: node_kind_index(kind).unwrap(),
            visibility: extra.visibility.unwrap_or(0),
            flags,
            start_line,
            end_line,
            start_column: self.col_of(node),
            end_column: self.end_col_of(node),
            name: name_ref,
            qualified_name: qn_ref,
            id: id_ref,
            docstring: doc_ref,
            signature: sig_ref,
            decorators: NONE_STR, // ruby has no decorator node kinds — always a no-op
            type_parameters: NONE_STR,
            return_type: NONE_STR,
            extra_json: NONE_STR,
        });
        self.node_ids.push(id);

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

        if kind == "function" || kind == "method" {
            self.defined_fn_names.insert(name.to_string());
        }
        // captureValueRefScope
        let target_kind_ok = kind == "constant" || kind == "variable";
        if target_kind_ok
            && util::utf16_len(name) >= 3
            && util::has_upper_or_underscore().is_match(name)
        {
            let parent_ok = self
                .stack
                .last()
                .map(|s| matches!(s.kind, "file" | "class" | "module" | "struct" | "enum"))
                .unwrap_or(false);
            if parent_ok {
                self.fs_values.insert(name.to_string(), row);
                *self.fs_value_counts.entry(name.to_string()).or_insert(0) += 1;
            }
        }
        if matches!(kind, "function" | "method" | "constant" | "variable") {
            self.value_scopes.push(ValueScope { row, node, name: name.to_string() });
        }
        Some(row)
    }

    fn extract_name(&self, node: Node) -> String {
        if let Some(name_node) = node.child_by_field_name("name") {
            return self.text(name_node).to_string();
        }
        for c in node.named_children(&mut node.walk()) {
            if matches!(c.kind(), "identifier" | "type_identifier" | "simple_identifier" | "constant") {
                return self.text(c).to_string();
            }
        }
        "<anonymous>".to_string()
    }

    /// rubyExtractor.getVisibility — walk the previousNamedSibling chain
    /// (unbounded, through non-matching siblings); the first `call` sibling
    /// whose `method` text is private/protected/public decides; else public.
    /// Bug-for-bug: a BARE `private` line parses as identifier (invisible),
    /// and a matching call poisons every later sibling def regardless of
    /// ruby's actual arg-scoped semantics.
    ///
    /// The walk stops at the method it last answered for under the same parent
    /// and takes that answer: nothing between the two changed it. Without that,
    /// every method walked back over every sibling before it, and a class or a
    /// file of seven thousand methods took twelve seconds over this alone.
    fn visibility_of(&self, node: Node) -> u8 {
        let parent = node.parent().map_or(0, |p| p.id());
        let start = node.start_byte();
        // Only a method further down than the remembered one may lean on it.
        let seen = self
            .visibility_seen
            .borrow()
            .get(&parent)
            .copied()
            .filter(|(at, _)| *at < start);
        let mut visibility = 1; // public
        let mut sibling = node.prev_named_sibling();
        while let Some(s) = sibling {
            if let Some((at, known)) = seen {
                if s.start_byte() <= at {
                    visibility = known;
                    break;
                }
            }
            if s.kind() == "call" {
                if let Some(method) = s.child_by_field_name("method") {
                    let decided = match self.text(method) {
                        "private" => Some(2),
                        "protected" => Some(3),
                        "public" => Some(1),
                        _ => None,
                    };
                    if let Some(decided) = decided {
                        visibility = decided;
                        break;
                    }
                }
            }
            sibling = s.prev_named_sibling();
        }
        let mut memo = self.visibility_seen.borrow_mut();
        if memo.get(&parent).is_none_or(|(at, _)| *at < start) {
            memo.insert(parent, (start, visibility));
        }
        visibility
    }

    // --- the visitNode hook (languages/ruby.ts:19-76) ---------------------------

    /// Returns true when the hook handled the node (mixin call or module).
    /// The DISPATCHER then runs scan_fn_ref_subtree on the handled subtree —
    /// the source of the module multiply-capture quirk (scan runs with the
    /// module already POPPED, so candidates re-attribute to the outer scope).
    fn try_visit_hook(&mut self, node: Node<'t>) -> bool {
        stack_guard!();
        let kind = node.kind();
        if kind == "call" && node.child_by_field_name("receiver").is_none() {
            if let Some(method) = node.child_by_field_name("method") {
                if matches!(self.text(method), "include" | "extend" | "prepend") {
                    let args = node
                        .child_by_field_name("arguments")
                        .or_else(|| first_named_of_kind(node, "argument_list"));
                    // (nodeStack is never empty — the file node is pushed.)
                    if let Some(args) = args {
                        let parent = self.top_row();
                        let implements = edge_kind_index("implements").unwrap();
                        let line = self.line_of(node);
                        let col = self.col_of(node);
                        for arg in args.named_children(&mut args.walk()) {
                            // `Mod` is constant, `Foo::Bar` is scope_resolution;
                            // `extend self` / dynamic args are skipped. Unlike
                            // every other extraction ref, the hook sets
                            // `filePath: ctx.filePath` — flagged on the wire.
                            if matches!(arg.kind(), "constant" | "scope_resolution") {
                                let name_ref = self.arena.put(self.text(arg));
                                self.tables.push_ref_flagged(
                                    &RefRow {
                                        from_idx: parent,
                                        kind: implements,
                                        line,
                                        column: col,
                                        reference_name: name_ref,
                                        candidates: NONE_STR,
                                        from_id_str: NONE_STR,
                                    },
                                    REF_FLAG_FILE_PATH,
                                );
                            }
                        }
                        return true;
                    }
                    // no args node → hook declines (falls to extractImport → nothing)
                }
            }
        }

        let (owner, name_node, body) = match kind {
            "module" => {
                let Some(name) = node.child_by_field_name("name") else { return false };
                ("module", name, node.child_by_field_name("body"))
            }
            "assignment" => {
                let Some((name, body)) = self.class_factory(node) else { return false };
                ("class", name, Some(body))
            }
            _ => return false,
        };
        let name = self.text(name_node).to_string();
        let Some(row) = self.create_node(owner, &name, node, Extra::default()) else {
            return false;
        };
        self.stack.push(Scope { row, kind: owner, name });
        if let Some(body) = body {
            for c in body.named_children(&mut body.walk()) {
                self.visit_node(c);
            }
        }
        self.stack.pop();
        true
    }

    // Mirror rubyClassFactory: only the factory block defines the class body.
    fn class_factory(&self, node: Node<'t>) -> Option<(Node<'t>, Node<'t>)> {
        let name = node.child_by_field_name("left")?;
        let call = node.child_by_field_name("right")?;
        if name.kind() != "constant" || call.kind() != "call" {
            return None;
        }
        let body = call.child_by_field_name("block")?.child_by_field_name("body")?;
        let receiver = self.text(call.child_by_field_name("receiver")?);
        let method = self.text(call.child_by_field_name("method")?);
        match (receiver, method) {
            ("Struct" | "Class", "new") | ("Data", "define") => Some((name, body)),
            _ => None,
        }
    }

    // --- the dispatcher (visitNode, Ruby-relevant branches) ----------------------

    fn visit_node(&mut self, node: Node<'t>) {
        stack_guard!();
        let kind = node.kind();
        if kind == "heredoc_body" && self.skip_heredoc_body(node) {
            return;
        }
        // Language hook FIRST (tree-sitter.ts:943) — a handled subtree is
        // scanned for fn-ref candidates and never reaches the ladder (or the
        // maybeCaptureFnRefs call below).
        if self.try_visit_hook(node) {
            self.scan_fn_ref_subtree(node, 0);
            return;
        }

        let mut skip_children = false;

        self.maybe_capture_fn_refs(node);

        if kind == "method" {
            // functionTypes ∩ methodTypes: inside class-like (module counts!)
            // ⇒ method, else function.
            if self.inside_class_like() {
                self.extract_method(node);
            } else {
                self.extract_function(node, &[]);
            }
            skip_children = true;
        } else if kind == "class" {
            self.extract_class(node);
            skip_children = true;
        } else if kind == "singleton_method" {
            // methodTypes-only: extractMethod's 1747 gate bounces a top-level
            // `def self.x` to extractFunction — a plain function named x.
            if self.inside_class_like() {
                self.extract_method(node);
            } else {
                self.extract_function(node, &[]);
            }
            skip_children = true;
        } else if kind == "assignment"
            && (!self.inside_class_like() || self.is_class_scope_constant_assignment(node))
        {
            // File scope: identifier AND constant LHS extract; class/module
            // scope: ONLY constant LHS (isClassScopeConstantAssignment). The
            // RHS is never walked (no instantiates/calls from initializers).
            self.extract_variable(node);
            self.scan_fn_ref_subtree(node, 0);
            skip_children = true;
        } else if kind == "call" {
            // importTypes:['call'] — EVERY non-body call funnels here. Only
            // require/require_relative-with-string emit; everything else is
            // invisible (children still visited: no skipChildren).
            self.extract_import(node);
        }
        // `singleton_class` (`class << self`), `alias`, top-level `if`/`begin`,
        // `uninterpreted`, operator_assignment: no branch — recursed.

        if !skip_children {
            for c in node.named_children(&mut node.walk()) {
                self.visit_node(c);
            }
        }
    }

    /// isClassScopeConstantAssignment (tree-sitter.ts:1508).
    fn is_class_scope_constant_assignment(&self, node: Node) -> bool {
        let left = node.child_by_field_name("left").or_else(|| node.named_child(0));
        left.map(|l| l.kind() == "constant").unwrap_or(false)
    }

    // --- visitFunctionBody ------------------------------------------------------

    fn visit_function_body(&mut self, body: Node<'t>) {
        stack_guard!();
        self.visit_for_calls_and_structure(body, BindingVisit::default(), &mut BlockParameters::default());
    }

    fn visit_for_calls_and_structure(
        &mut self,
        node: Node<'t>,
        visit: BindingVisit,
        block_parameters: &mut BlockParameters<'t>,
    ) {
        stack_guard!();
        let kind = node.kind();
        if kind == "heredoc_body" && (self.moved_heredocs.contains(&node.id()) || self.skip_heredoc_body(node)) {
            return;
        }
        let mut local_parameters;
        let block_parameters = if visit.fresh_scope {
            local_parameters = BlockParameters::default();
            &mut local_parameters
        } else {
            block_parameters
        };
        let classify = self.bound_reads.is_none();
        if classify {
            block_parameters.enter(node, kind, visit, self.src);
        }

        self.maybe_capture_fn_refs(node);

        if kind == "call" {
            self.extract_call(node);
        } else if let Some(bare) = self.bare_call_name(node) {
            // extractBareCall: statement-level identifiers in BLOCK_PARENTS
            // bodies (`do…end` = body_statement; brace blocks are block_body —
            // NOT in the set, so `5.times { beep }` emits nothing for beep).
            let bound = match &self.bound_reads {
                Some(bindings) => bindings.contains(&node.id()),
                None => block_parameters.active.contains_key(bare),
            };
            if !bound {
                let from = self.top_row();
                self.push_ref_at(from, bare, edge_kind_index("calls").unwrap(), node);
            }
        }

        // (No INSTANTIATION_KINDS for ruby — `.new` is handled in extract_call;
        // extractStaticMemberRef is gated off; no type annotations.)

        // Nested NAMED defs become their own function nodes; classes extract.
        // A `module` inside a body mints NOTHING (the visitNode hook does not
        // run here) — its children just recurse.
        // `nestedName && nestedName !== '<anonymous>'`: a name that is a
        // zero-width MISSING node is the empty string, which is falsy, so such a
        // `def` is walked as any node (its calls the enclosing scope's) and no
        // visibility is asked for it. The hooks the reference asks next
        // (React's handler hooks, curried wrappers, declarator-bound functions,
        // constructor members) are TypeScript and JavaScript's alone.
        if matches!(kind, "method" | "singleton_method") {
            let name = self.extract_name(node);
            if !name.is_empty() && name != "<anonymous>" {
                if kind == "singleton_method" {
                    // A singleton definition evaluates its receiver in the enclosing scope.
                    let parts = self.singleton_parts(node);
                    for &expression in &parts.enclosing {
                        self.visit_for_calls_and_structure(expression, BindingVisit::default(), block_parameters);
                    }
                    // The tree still places these inside the function's parameters or body.
                    self.moved_heredocs.extend(parts.moved_heredocs.iter().map(Node::id));
                    self.extract_function(node, &parts.defaults);
                    self.singletons.insert(node.id(), parts);
                } else {
                    self.extract_function(node, &[]);
                }
                return;
            }
        }
        if kind == "class" {
            self.extract_class(node);
            return;
        }

        let expression = if kind == "heredoc_beginning" {
            self.get_heredocs().bodies_by_opener.get(&node.id()).copied().unwrap_or(node)
        } else {
            node
        };
        let children = block_parameters.children(node, kind, visit);
        let start = block_parameters.bindings.len();
        for c in expression.named_children(&mut expression.walk()) {
            self.visit_for_calls_and_structure(c, children.visit(c), block_parameters);
        }
        if classify {
            block_parameters.leave(kind, start);
        }
    }

    fn active_heredocs(&self) -> Option<&Heredocs<'t>> {
        self.heredocs.as_ref().filter(|h| h.active)
    }

    fn get_heredocs(&mut self) -> &mut Heredocs<'t> {
        let heredocs = self.cached_heredocs();
        heredocs.active = true;
        heredocs
    }

    fn cached_heredocs(&mut self) -> &mut Heredocs<'t> {
        self.heredocs.get_or_insert_with(|| {
            if self.src.contains("<<") { ruby_heredocs(self.root, self.src) } else { Heredocs::default() }
        })
    }

    fn visit_relocated_defaults(&mut self, node: Node<'t>, empty_class_method: bool) {
        if node.child_by_field_name("parameters").is_none() {
            return;
        }
        // Empty class methods never started the file-wide heredoc walk. Claim
        // only their own bodies, leaving unrelated hidden openers untouched.
        let heredocs = if empty_class_method { self.cached_heredocs() } else { self.get_heredocs() };
        let Some(defaults) = heredocs.relocated_defaults.remove(&node.id()) else { return };
        let scoped = !heredocs.active;
        for RelocatedDefault { body, walk_calls } in defaults {
            if walk_calls {
                for child in body.named_children(&mut body.walk()) {
                    self.visit_function_body(child);
                }
            }
            if scoped {
                // A nested consumer can activate the walk. Defer that effect until
                // we reach this body, so earlier siblings keep their original calls.
                let heredocs = self.cached_heredocs();
                let activate = std::mem::take(&mut heredocs.active);
                heredocs.scoped_bodies.insert(body.id(), activate);
            }
        }
    }

    fn skip_heredoc_body(&mut self, node: Node) -> bool {
        let Some(heredocs) = self.heredocs.as_mut() else { return false };
        if heredocs.active {
            return heredocs.relocated_bodies.contains(&node.id());
        }
        let Some(&activate) = heredocs.scoped_bodies.get(&node.id()) else { return false };
        heredocs.active = activate;
        true
    }

    fn is_relocated_heredoc(&self, node: Node) -> bool {
        self.heredocs.as_ref().is_some_and(|heredocs| {
            if heredocs.active { heredocs.relocated_bodies.contains(&node.id()) }
            else { heredocs.scoped_bodies.contains_key(&node.id()) }
        })
    }

    fn singleton_parts(&mut self, node: Node<'t>) -> SingletonParts<'t> {
        let receiver = node.child_by_field_name("object");
        let parameters = node.child_by_field_name("parameters");
        let moved_heredocs = self.get_heredocs().receiver_bodies.remove(&node.id()).unwrap_or_default();
        let heredocs = self.heredocs.as_ref().unwrap();
        let mut enclosing: Vec<_> = receiver.into_iter().collect();
        enclosing.extend_from_slice(&moved_heredocs);
        let mut defaults: Vec<_> = parameters.into_iter().collect();
        for child in node.named_children(&mut node.walk()) {
            if child.kind() != "heredoc_body" || heredocs.relocated_bodies.contains(&child.id()) ||
                self.moved_heredocs.contains(&child.id())
            {
                continue;
            }
            let belongs_to_defaults = heredocs.openers.get(&child.id()).is_some_and(|opener| {
                parameters.is_some_and(|parameters| parameters.byte_range().contains(opener))
            });
            if belongs_to_defaults {
                defaults.push(child);
            } else {
                enclosing.push(child);
            }
        }
        SingletonParts { enclosing, defaults, moved_heredocs }
    }

    /// rubyExtractor.extractBareCall
    fn bare_call_name(&self, node: Node) -> Option<&'t str> {
        if node.kind() != "identifier" {
            return None;
        }
        let name = self.text(node);
        is_bare_call(name, node.parent()?.kind()).then_some(name)
    }

    // --- extractors --------------------------------------------------------------

    fn extract_function(&mut self, node: Node<'t>, singleton_defaults: &[Node<'t>]) {
        stack_guard!();
        let name = self.extract_name(node);
        if name == "<anonymous>" {
            if let Some(body) = node.child_by_field_name("body") {
                self.visit_function_body(body);
            }
            return;
        }
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            signature: None, // no getSignature hook
            visibility: Some(self.visibility_of(node)),
            is_static: Some(is_class_method(node)),
        };
        let Some(row) = self.create_node("function", &name, node, extra) else { return };
        // (ruby ∉ TYPE_ANNOTATION_LANGUAGES; decorators are a structural no-op)
        self.stack.push(Scope { row, kind: "function", name });
        // Preserve the calls already emitted for nested singleton defaults.
        for &default in singleton_defaults {
            self.visit_function_body(default);
        }
        // A nested method can end before its default heredoc, even without a body.
        if singleton_defaults.is_empty() {
            self.visit_relocated_defaults(node, false);
        }
        if let Some(body) = node.child_by_field_name("body") {
            self.visit_function_body(body);
        }
        self.stack.pop();
    }

    fn extract_method(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            signature: None,
            visibility: Some(self.visibility_of(node)),
            is_static: Some(is_class_method(node)),
        };
        let Some(row) = self.create_node("method", &name, node, extra) else { return };
        self.stack.push(Scope { row, kind: "method", name });
        let body = node.child_by_field_name("body");
        self.visit_relocated_defaults(node, body.is_none());
        if let Some(body) = body {
            self.visit_function_body(body);
        }
        self.stack.pop();
    }

    fn extract_class(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            signature: None,
            visibility: Some(self.visibility_of(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node("class", &name, node, extra) else { return };

        // extractInheritance: the `superclass` clause — ONE extends ref, FULL
        // text (scope_resolution / even `Struct.new(:a)` expressions verbatim),
        // positioned at the type child.
        let extends_kind = edge_kind_index("extends").unwrap();
        for child in node.named_children(&mut node.walk()) {
            if child.kind() == "superclass" {
                if let Some(target) = child.named_child(0) {
                    let tname = self.text(target).to_string();
                    self.push_ref_at(row, &tname, extends_kind, target);
                }
            }
        }

        self.stack.push(Scope { row, kind: "class", name });
        // Bodiless `class X; end` has no body field → the class node itself
        // is walked (name/superclass children revisit harmlessly).
        let body = node.child_by_field_name("body").unwrap_or(node);
        for c in body.named_children(&mut body.walk()) {
            self.visit_node(c);
        }
        self.stack.pop();
    }

    /// extractVariable — the python/ruby assignment branch (2709-2727):
    /// identifier or constant LHS mints a `variable` node (no isConst hook —
    /// `MAX = 3` is kind variable) at the ASSIGNMENT node's position, with the
    /// `= <first 100 utf16 units>` initializer signature.
    fn extract_variable(&mut self, node: Node<'t>) {
        let docstring = preceding_docstring(node, self.src);
        let left = node.child_by_field_name("left").or_else(|| node.named_child(0));
        let right = node.child_by_field_name("right").or_else(|| node.named_child(1));
        let Some(left) = left else { return };
        if !matches!(left.kind(), "identifier" | "constant") {
            return;
        }
        let name = self.text(left).to_string();
        let signature = right.and_then(|r| util::init_signature(self.text(r)));
        self.create_node("variable", &name, node, Extra { docstring, signature, ..Extra::default() });
    }

    /// extractImport — every non-body `call` lands here (importTypes:['call']).
    /// Hook (languages/ruby.ts:123): FIRST identifier named child must read
    /// require/require_relative (a lowercase receiver is found first and
    /// declines; a constant receiver — `Kernel.require "x"` — reaches the
    /// method identifier and IS a require); argument_list → string →
    /// string_content → moduleName. Then the generic imports ref and
    /// emitRubyRequireRefs' path ref.
    fn extract_import(&mut self, node: Node<'t>) {
        // `namedChildren.find(…)`, read with a cursor: an argument list may
        // hold thousands of arguments before (or without) a string.
        let Some(ident) = first_named_of_kind(node, "identifier") else { return };
        let mname = self.text(ident);
        if mname != "require" && mname != "require_relative" {
            return;
        }
        let Some(arg_list) = first_named_of_kind(node, "argument_list") else { return };
        let Some(string) = first_named_of_kind(arg_list, "string") else { return };
        let Some(content) = first_named_of_kind(string, "string_content") else { return };

        // Interpolated paths take the FIRST string_content only — moduleName
        // `interp/` (+ a garbage `interp/.rb` path ref) — deterministic quirk.
        let module_name = self.text(content).to_string();
        // JavaScript's `trim()` (U+FEFF is a space to it, U+0085 is not).
        let import_text = util::js_trim(self.text(node)).to_string();
        if module_name.is_empty() {
            return;
        }
        self.create_node(
            "import",
            &module_name,
            node,
            Extra { signature: Some(import_text), ..Extra::default() },
        );
        let parent = self.top_row();
        let imports_kind = edge_kind_index("imports").unwrap();
        self.push_ref_at(parent, &module_name.clone(), imports_kind, node);

        // emitRubyRequireRefs (3532): the file-path ref. Bare gem/stdlib
        // requires (no `/`) emit nothing; paths get `.rb` appended.
        // `.trim()` is JavaScript's: a BOM at either end of the string's text
        // goes, a NEXT LINE stays (clean trees reach it).
        let req = util::js_trim(self.text(content));
        if req.is_empty() {
            return;
        }
        let ref_path = if mname == "require_relative" {
            let dir = match self.file_path.rfind('/') {
                Some(i) => &self.file_path[..i],
                None => "",
            };
            let joined = if dir.is_empty() { req.to_string() } else { format!("{dir}/{req}") };
            posix_normalize(&joined)
        } else {
            req.to_string()
        };
        if !ref_path.contains('/') {
            return;
        }
        let ref_path =
            if ref_path.ends_with(".rb") { ref_path } else { format!("{ref_path}.rb") };
        self.push_ref_at(parent, &ref_path, imports_kind, node);
    }

    /// extractCall — the bespoke ruby branch (tree-sitter.ts:3905-3960),
    /// reached only from the body walker.
    fn extract_call(&mut self, node: Node<'t>) {
        if self.stack.is_empty() {
            return;
        }
        let caller = self.top_row();
        let method_name = match node.child_by_field_name("method") {
            Some(m) => self.text(m),
            None => "",
        };
        if method_name.is_empty() {
            return; // operator/element-reference call with no method name
        }
        let line = self.line_of(node);
        let col = self.col_of(node);
        let calls_kind = edge_kind_index("calls").unwrap();

        let Some(receiver) = node.child_by_field_name("receiver") else {
            // Bare `foo(...)` — just the method name.
            self.push_ref(caller, method_name, calls_kind, line, col);
            return;
        };
        let receiver_name = self.text(receiver);

        // `Foo.new` / `NS::Widget.new` → instantiates ref to the LAST `::`
        // segment; a non-capitalized receiver falls through to a calls ref
        // (`lower.new`).
        if method_name == "new" {
            let class_name = match receiver_name.rfind("::") {
                Some(i) => &receiver_name[i + 2..],
                None => receiver_name,
            };
            if class_name.as_bytes().first().map(|b| b.is_ascii_uppercase()).unwrap_or(false) {
                self.push_ref(
                    caller,
                    class_name,
                    edge_kind_index("instantiates").unwrap(),
                    line,
                    col,
                );
                return;
            }
        }

        // SKIP_RECEIVERS by TEXT — ruby's set is {self, super} only. `&.`
        // joins with a plain `.`; chains/literals keep raw receiver text.
        let skip = matches!(receiver_name, "self" | "super");
        let callee = if skip {
            method_name.to_string()
        } else if let Some(class_name) = self.constructed_class(receiver) {
            // A call on what `Foo.new(…)` made: `new Foo().m`, not the
            // receiver's text with its arguments in it (#684).
            format!("new {class_name}().{method_name}")
        } else {
            format!("{receiver_name}.{method_name}")
        };
        self.push_ref(caller, &callee, calls_kind, line, col);

        // Capitalized constant receiver (`Klass.static_call`, `RETRY_MAX.times`),
        // or one written with its namespace (`Billing::ChargeCard.call`,
        // `::Foo.call` — #2503) → an ADDITIONAL references ref at the
        // RECEIVER's position, under the receiver as written. A path through
        // a value (`obj::Thing`, `self.class::LIMIT`) names no constant.
        if !skip && is_constant_path(receiver) {
            self.push_ref_at(
                caller,
                receiver_name,
                edge_kind_index("references").unwrap(),
                receiver,
            );
        }
    }

    // --- function-as-value refs (RUBY_SPEC, function-ref.ts:262) -----------------

    fn maybe_capture_fn_refs(&mut self, node: Node<'t>) {
        enum Mode {
            Args,
            PairValue,
        }
        let mode = match node.kind() {
            "argument_list" => Mode::Args,
            "pair" => Mode::PairValue,
            _ => return,
        };
        if self.stack.is_empty() {
            return;
        }
        let from = self.top_row();

        let mut values: Vec<Node> = Vec::new();
        match mode {
            Mode::Args => {
                for c in node.named_children(&mut node.walk()) {
                    values.push(c);
                }
            }
            Mode::PairValue => {
                let value = node.child_by_field_name("value").or_else(|| {
                    if node.named_child_count() > 0 {
                        node.named_child(node.named_child_count() - 1)
                    } else {
                        None
                    }
                });
                if let Some(v) = value {
                    values.push(v);
                }
            }
        }

        for v in values {
            self.normalize_fn_ref_value(v, from, 0);
        }
    }

    /// normalizeValue for RUBY_SPEC: idTypes EMPTY (bare identifiers never
    /// qualify); `block_argument` is a transparent layer; specials are the
    /// `method(:sym)` call form and hook-DSL `simple_symbol`s.
    fn normalize_fn_ref_value(&mut self, v: Node<'t>, from: u32, depth: u32) {
        stack_guard!();
        if depth > 4 {
            return;
        }
        match v.kind() {
            "block_argument" => {
                for c in v.named_children(&mut v.walk()) {
                    self.normalize_fn_ref_value(c, from, depth + 1);
                }
            }
            "call" => {
                // `method(:target_cb)` — method field literally `method`, one
                // simple_symbol argument. Candidate = bare symbol name at the
                // SYMBOL node (gated at flush on defined-in-file ∪ imports).
                let Some(method) = v.child_by_field_name("method") else { return };
                if self.text(method) != "method" {
                    return;
                }
                let Some(args) = v.child_by_field_name("arguments") else { return };
                if args.named_child_count() != 1 {
                    return;
                }
                let Some(sym) = args.named_child(0) else { return };
                if sym.kind() != "simple_symbol" {
                    return;
                }
                let name = self.text(sym).strip_prefix(':').unwrap_or(self.text(sym));
                if !name.is_empty() {
                    self.push_fn_ref_cand(from, name, sym);
                }
            }
            "simple_symbol" => {
                // Hook-DSL symbols (`before_action :authenticate`) → class-
                // scoped `this.<sym>` candidates (always flushed).
                let Some(call) = ruby_enclosing_call(v) else { return };
                let Some(method) = call.child_by_field_name("method") else { return };
                if !is_ruby_hook_call(self.text(method)) {
                    return;
                }
                let sym = self.text(v).strip_prefix(':').unwrap_or(self.text(v));
                if !ruby_sym_re().is_match(sym) {
                    return;
                }
                let name = format!("this.{sym}");
                self.push_fn_ref_cand(from, &name, v);
            }
            _ => {}
        }
    }

    fn push_fn_ref_cand(&mut self, from: u32, name: &str, node: Node) {
        if name.is_empty() || is_stoplisted(name) {
            return;
        }
        let p = node.start_position();
        self.fn_ref_cands.push(Cand {
            from,
            name: name.to_string(),
            line: p.row as u32 + 1,
            column_byte: node.start_byte(),
            row: p.row,
        });
    }

    fn scan_fn_ref_subtree(&mut self, node: Node<'t>, depth: u32) {
        stack_guard!();
        if depth > 12 {
            return;
        }
        // Halts at functionTypes (`method`) + the fixed arrow/lambda list;
        // NOT at class/module nodes — the module multiply-capture rides this.
        if depth > 0
            && matches!(
                node.kind(),
                "method" | "arrow_function" | "function_expression" | "lambda_literal"
                    | "lambda_expression"
            )
        {
            return;
        }
        self.maybe_capture_fn_refs(node);
        for c in node.named_children(&mut node.walk()) {
            self.scan_fn_ref_subtree(c, depth + 1);
        }
    }

    fn flush_fn_ref_candidates(&mut self) {
        let cands = std::mem::take(&mut self.fn_ref_cands);
        if cands.is_empty() || util::is_generated_file(self.file_path) {
            return;
        }
        let mut seen: HashSet<(String, String)> = HashSet::new();
        for c in cands {
            // `this.`-prefixed candidates always flush (class-scoped resolver);
            // bare `method(:x)` names gate on defined-in-file ∪ imports (ruby's
            // path-shaped imports match neither name regex, so effectively
            // defined-in-file).
            if !c.name.starts_with("this.")
                && !c.name.contains("::")
                && !self.defined_fn_names.contains(&c.name)
                && !self.imported_names.contains(&c.name)
            {
                continue;
            }
            if !seen.insert((self.node_ids[c.from as usize].clone(), c.name.clone())) {
                continue;
            }
            let column = util::col16(self.src, &self.line_starts, c.row, c.column_byte);
            let name_ref = self.arena.put(&c.name);
            self.tables.push_ref(&RefRow {
                from_idx: c.from,
                kind: FUNCTION_REF_CODE,
                line: c.line,
                column,
                reference_name: name_ref,
                candidates: NONE_STR,
                from_id_str: NONE_STR,
            });
        }
    }

    // --- value references (crib of python.rs — same traversal, same cases) ------

    fn flush_value_refs(&mut self, root: Node<'t>) {
        let scopes = std::mem::take(&mut self.value_scopes);
        let mut targets = std::mem::take(&mut self.fs_values);
        let counts = std::mem::take(&mut self.fs_value_counts);
        if std::env::var("CODEGRAPH_VALUE_REFS").as_deref() == Ok("0") {
            return;
        }
        if targets.is_empty() || scopes.is_empty() || util::is_generated_file(self.file_path) {
            return;
        }

        // Shadow prune — ruby's declarator shape is `assignment`. A
        // constant-typed LHS has no named children → constants are never
        // counted (never pruned); identifier LHSes (and each identifier of a
        // multiple-assign left) bump.
        let mut decl_counts: HashMap<&str, u32> = HashMap::new();
        let mut dstack: Vec<Node> = vec![root];
        let mut dvisited = 0usize;
        while let Some(n) = dstack.pop() {
            if dvisited >= MAX_VALUE_REF_NODES {
                break;
            }
            dvisited += 1;
            if n.kind() == "assignment" {
                let left = n
                    .child_by_field_name("left")
                    .or_else(|| n.child_by_field_name("pattern"))
                    .or_else(|| n.named_child(0));
                if let Some(left) = left {
                    if left.kind() == "identifier" {
                        let nm = self.text(left);
                        if targets.contains_key(nm) {
                            *decl_counts.entry(nm).or_insert(0) += 1;
                        }
                    } else {
                        for c in left.named_children(&mut left.walk()) {
                            if c.kind() == "identifier" {
                                let nm = self.text(c);
                                if targets.contains_key(nm) {
                                    *decl_counts.entry(nm).or_insert(0) += 1;
                                }
                            }
                        }
                    }
                }
            }
            for c in n.named_children(&mut n.walk()) {
                dstack.push(c);
            }
        }
        let shadowed: Vec<String> = decl_counts
            .iter()
            .filter(|(nm, c)| **c > counts.get(**nm).copied().unwrap_or(1))
            .map(|(nm, _)| nm.to_string())
            .collect();
        for nm in shadowed {
            targets.remove(&nm);
        }
        if targets.is_empty() {
            return;
        }

        let refs_kind = edge_kind_index("references").unwrap();
        for scope in &scopes {
            let mut seen: HashSet<&str> = HashSet::new();
            let singleton = self.singletons.get(&scope.node.id());
            let mut stack = if let Some(parts) = singleton {
                let mut roots = parts.defaults.clone();
                roots.extend(scope.node.child_by_field_name("body"));
                roots
            } else {
                vec![scope.node]
            };
            // flushValueRefs takes in the scope node's next named sibling when
            // it is a `block` or a `function_body` (written for Dart's and
            // Pascal's bodies). Ruby has a `block` (`{ |x| … }`), which a clean
            // tree only ever hangs on a call, but error recovery can leave one
            // right after a `def` or an assignment; walked first (the stack pops
            // it first). A scope node is never zero-width (an empty name makes
            // no node, and a `def` or an assignment holds a token),
            // so tree-sitter's sibling is exact.
            if singleton.is_none() {
                if let Some(sib) = scope.node.next_named_sibling() {
                    if matches!(sib.kind(), "function_body" | "block") {
                        stack.push(sib);
                    }
                }
            }
            let mut visited = 0usize;
            while let Some(n) = stack.pop() {
                if visited >= MAX_VALUE_REF_NODES {
                    break;
                }
                visited += 1;
                let kind = n.kind();
                if kind == "heredoc_body" && self.is_relocated_heredoc(n) {
                    continue;
                }
                if kind == "heredoc_body" && self.moved_heredocs.contains(&n.id()) {
                    // A receiver heredoc can land inside a later ordinary method.
                    // Keep the broad reads of enclosing methods that contain its opener.
                    if singleton.is_some() || self.heredocs.as_ref().and_then(|h| h.openers.get(&n.id()))
                        .is_some_and(|&opener| opener < scope.node.start_byte())
                    {
                        continue;
                    }
                }
                if singleton.is_some() {
                    if let Some(children) = self.active_heredocs().and_then(|h| h.singleton_value_children.get(&n.id())) {
                        stack.extend_from_slice(children);
                        continue;
                    }
                    if kind == "singleton_method" {
                        // A nested singleton evaluates its receiver here, even when
                        // its declaration was skipped by the call walk.
                        if let Some(nested) = self.singletons.get(&n.id()) {
                            for &expression in &nested.enclosing {
                                if self.moved_heredocs.contains(&expression.id()) {
                                    stack.extend(expression.named_children(&mut expression.walk()));
                                } else {
                                    stack.push(expression);
                                }
                            }
                        } else {
                            stack.extend(n.child_by_field_name("object"));
                        }
                        continue;
                    }
                }
                // `constant` is the ruby-live reader kind (a constant read IS
                // a constant node); reverse-source-order traversal preserved.
                if matches!(kind, "identifier" | "constant" | "name" | "simple_identifier") {
                    let ref_name = self.text(n);
                    if let Some(&target_row) = targets.get(ref_name) {
                        let target_id = self.node_ids[target_row as usize].as_str();
                        if target_id != self.node_ids[scope.row as usize]
                            && ref_name != scope.name
                            && !seen.contains(&target_id)
                        {
                            seen.insert(target_id);
                            let meta = self.arena.put(r#"{"valueRef":true}"#);
                            self.tables.push_edge(&EdgeRow {
                                source_idx: scope.row,
                                target_idx: target_row,
                                kind: refs_kind,
                                provenance: 0,
                                line: NONE,
                                column: NONE,
                                metadata_json: meta,
                                source_id_str: NONE_STR,
                                target_id_str: NONE_STR,
                            });
                        }
                    }
                }
                let expression = if kind == "heredoc_beginning" {
                    self.heredocs.as_ref().and_then(|heredocs| heredocs.bodies_by_opener.get(&n.id()))
                        .copied().filter(|body| self.is_relocated_heredoc(*body)).unwrap_or(n)
                } else {
                    n
                };
                for c in expression.named_children(&mut expression.walk()) {
                    stack.push(c);
                }
            }
        }
    }
}

/// A constant, or a `scope_resolution` path of constants (`A::B::C`, a
/// top-level `::A` / `::A::B`): what Ruby reads as a constant (isRubyConstantPath).
fn is_constant_path(node: Node) -> bool {
    match node.kind() {
        "constant" => true,
        "scope_resolution" => {
            node.child_by_field_name("name").is_some_and(|n| n.kind() == "constant")
                && node.child_by_field_name("scope").is_none_or(is_constant_path)
        }
        _ => false,
    }
}

/// isRubyClassMethod (languages/ruby.ts): `def self.x` / `def Widget.x` (a
/// singleton_method), or a `def` inside `class << self`.
fn is_class_method(node: Node) -> bool {
    match node.kind() {
        "singleton_method" => true,
        "method" => {
            let mut parent = node.parent();
            if parent.is_some_and(|p| p.kind() == "body_statement") {
                parent = parent.and_then(|p| p.parent());
            }
            parent.is_some_and(|p| p.kind() == "singleton_class")
        }
        _ => false,
    }
}

/// The Ruby `call` node whose argument_list (or keyword pair) contains `node`
/// — nearest `call` ancestor within 4 parent hops (function-ref.ts:837).
fn ruby_enclosing_call(node: Node) -> Option<Node> {
    let mut cur = node.parent();
    for _ in 0..4 {
        let c = cur?;
        if c.kind() == "call" {
            return Some(c);
        }
        cur = c.parent();
    }
    None
}

/// `node.namedChildren.find((c) => c.type === kind)`: the first named child of
/// that kind, read with a cursor (an index loop is the square of a long run).
fn first_named_of_kind<'t>(node: Node<'t>, kind: &str) -> Option<Node<'t>> {
    let mut cursor = node.walk();
    let found = node.named_children(&mut cursor).find(|c| c.kind() == kind);
    found
}

fn opt_str(arena: &mut Arena, s: Option<&str>) -> StrRef {
    match s {
        Some(s) => arena.put(s),
        None => NONE_STR,
    }
}

#[cfg(test)]
mod tests {
    use super::posix_normalize;

    #[test]
    fn normalize_matches_node_posix() {
        assert_eq!(posix_normalize("lib/foo/../bar/baz"), "lib/bar/baz");
        assert_eq!(posix_normalize("../x/./y"), "../x/y");
        assert_eq!(posix_normalize("a/../.."), "..");
        assert_eq!(posix_normalize("./foo/bar"), "foo/bar");
        assert_eq!(posix_normalize("a//b"), "a/b");
        assert_eq!(posix_normalize("a/b/"), "a/b/");
        // Normalized to nothing: `./` with a trailing separator, `.` without, `/` when absolute.
        assert_eq!(posix_normalize("lib/../"), "./");
        assert_eq!(posix_normalize("lib/.."), ".");
        assert_eq!(posix_normalize("./"), "./");
        assert_eq!(posix_normalize("/../"), "/");
        assert_eq!(posix_normalize("/a/../"), "/");
    }
}
