//! Swift extraction — a faithful Rust port of `TreeSitterExtractor`'s Swift
//! paths (src/extraction/tree-sitter.ts) plus languages/swift.ts.
//!
//! Same porting contract as the other walkers: behavior parity, bug-for-bug.
//! The authoritative quirk list is docs/design/swift-kernel-port-checklist.md.
//! The port's center of gravity is the DEDICATED in-class property branch
//! (#1020 — Alamofire's 348 `property` nodes): computed properties become
//! `property` nodes whose getter walks with the property pushed; stored
//! `static let/var` → constant/variable, instance stored → field; decorator/
//! type-annotation/attr-arg refs all attach to the ENCLOSING TYPE; stored
//! declarations descend so initializer calls attribute to the class. Also
//! preserved on purpose: `parameter` field never resolves (zero param type
//! refs, zero signatures), isAsync is present-false (dead hook), `open` →
//! internal visibility, everything-is-`extends` inheritance (first
//! type_identifier of each specifier), no instantiates refs ever (`Foo()` is
//! a plain call), subscript reads as `calls arr`, `defer` as `calls defer`,
//! multi-case enum entries minting only the first case, `/** */` block docs
//! ignored AND chain-breaking, init/deinit/subscript minting no nodes with
//! their bodies routed through visitNode (calls → class, static reads →
//! nothing). Positions in UTF-16 code units.
//!
//! A file whose tree has an error (from under 1% of a project's Swift files
//! to 13%, and 28% of the compiler's own test inputs: `#if` around half a
//! declaration, syntax newer than the grammar) is read here too, from the
//! reference's own UTF-16 tree, when it is all ASCII (policy `Ascii`, see
//! `tree::policy_for`: tree-sitter-swift's scanner asks the platform about
//! characters); one outside ASCII still defers. The text is the one the
//! route point pre-parsed (`joinSwiftCompositionContinuations`), as the wasm
//! arm parses: nothing here reads the source as written. What the walker
//! needed on such trees (docs/design/kernel-error-trees.md, Swift's table):
//! the parse warning of a file with no symbol; the member branch for a
//! `#selector(…)` callee (a difference on clean trees too); an EMPTY name (a
//! zero-width MISSING node, or a `bang` around one: a nested `func (x: T) ->
//! U { … }`) treated as the reference's `if (!name)` treats it; the
//! reference's loops where it continues rather than returns; the enum
//! entry's `class_body` and the value-reference scope's next sibling, which
//! a clean tree never holds; and JavaScript's `trim()` wherever the
//! reference trims.

use crate::buffers::{
    build_meta, edge_kind_index, node_kind_index, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow,
    RefRow, StrRef, Tables, FLAG_IS_ASYNC, FLAG_IS_EXPORTED, FLAG_IS_STATIC, FUNCTION_REF_CODE,
    NONE, NONE_STR,
};
use crate::docstring::preceding_docstring;
use crate::ids;
use crate::textutil as util;
use regex::Regex;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::OnceLock;
use crate::tree::{Node, Parser};

const MAX_VALUE_REF_NODES: usize = 20_000;

/// BUILTIN_TYPES (tree-sitter.ts) — full shared table (`Bool` is NOT in it;
/// `Int`/`String`/`Double` are, via the Scala rows — checklist nuances).
fn is_builtin_type(name: &str) -> bool {
    matches!(
        name,
        "string" | "number" | "boolean" | "void" | "null" | "undefined" | "never" | "any"
            | "unknown" | "object" | "symbol" | "bigint" | "true" | "false"
            | "str" | "bool" | "i8" | "i16" | "i32" | "i64" | "i128" | "isize"
            | "u8" | "u16" | "u32" | "u64" | "u128" | "usize" | "f32" | "f64" | "char"
            | "int" | "long" | "short" | "byte" | "float" | "double"
            | "int8" | "int16" | "int32" | "int64" | "uint8" | "uint16" | "uint32" | "uint64"
            | "float32" | "float64" | "complex64" | "complex128" | "rune" | "error"
            | "Int" | "Long" | "Short" | "Byte" | "Float" | "Double" | "Boolean" | "Char"
            | "Unit" | "String" | "Any" | "AnyRef" | "AnyVal" | "Nothing" | "Null"
    )
}

/// NAME_STOPLIST (function-ref.ts).
fn is_stoplisted(name: &str) -> bool {
    matches!(
        name,
        "this" | "self" | "super" | "null" | "nil" | "true" | "false" | "undefined" | "new"
            | "NULL" | "nullptr" | "None"
    )
}

/// LITERAL_RECEIVER_TYPES (tree-sitter.ts:373) — full shared set. Note the
/// swift-relevant membership quirks: `line_string_literal` IS in it,
/// `multi_line_string_literal` and `dictionary_literal` are NOT.
fn is_literal_receiver(kind: &str) -> bool {
    matches!(
        kind,
        "string" | "string_literal" | "interpreted_string_literal" | "raw_string_literal"
            | "template_string" | "concatenated_string" | "formatted_string" | "f_string"
            | "line_string_literal" | "string_content" | "heredoc_body"
            | "number" | "number_literal" | "integer" | "integer_literal" | "float"
            | "float_literal" | "int_literal" | "decimal_integer_literal" | "real_literal"
            | "char_literal" | "character_literal" | "rune_literal" | "regex" | "regex_literal"
            | "true" | "false" | "boolean_literal" | "bool_literal" | "none" | "null" | "nil"
            | "nil_literal" | "null_literal" | "undefined"
            | "list" | "list_literal" | "array" | "array_literal" | "array_creation_expression"
            | "dictionary" | "dict_literal" | "object" | "tuple" | "set"
    )
}

/// `/^[A-Za-z_]\w*$/` with JS's ASCII `\w`.
fn ascii_ident_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z_][0-9A-Za-z_]*$").unwrap())
}
/// getReturnType's generics strip (`/<[^>]*>/g`) — non-nesting (rust-class quirk).
fn generic_args_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"<[^>]*>").unwrap())
}
/// extractStaticMemberRef's capitalized-receiver test.
fn capitalized_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Z][A-Za-z0-9_]*$").unwrap())
}

/// JS `\s` for the chained-call inner-callee strip (`.replace(/\s+/g, '')`).
fn strip_js_ws(s: &str) -> String {
    s.chars().filter(|c| !util::is_js_space(*c)).collect()
}

/// SWIFT_TYPE_PATH_RECEIVER (tree-sitter.ts): `API.PackageController.GetRoute` —
/// two segments or more, each an ASCII capital then `[A-Za-z0-9_]*` (JS `\w`),
/// not led by `Self.`.
fn is_type_path(s: &str) -> bool {
    if s.starts_with("Self.") {
        return false;
    }
    let mut segments = 0;
    for seg in s.split('.') {
        let b = seg.as_bytes();
        if b.is_empty() || !b[0].is_ascii_uppercase() || !b[1..].iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_') {
            return false;
        }
        segments += 1;
    }
    segments >= 2
}

/// isSwiftCallWrapper (tree-sitter.ts): a wrapper that leaves a call's target
/// the same — `try`/`await`/`unsafe`, which before a chain bind to the part
/// before its last call (`try! A().b()` is `(try! A()).b()`), or a prefix
/// operator, which binds to the leftmost operand (`!isReady()` is
/// `(!isReady)()`). An implicit member's leading `.` (`.success(x)`) is part
/// of the name.
fn is_call_wrapper(node: Node, src: &str) -> bool {
    match node.kind() {
        "try_expression" | "await_expression" | "unsafe_expression" => true,
        "prefix_expression" => !src[node.byte_range()].starts_with('.'),
        _ => false,
    }
}

/// swiftWrappedOperand: the operand a call wrapper wraps.
fn wrapped_operand<'t>(node: Node<'t>) -> Option<Node<'t>> {
    node.child_by_field_name(if node.kind() == "prefix_expression" { "target" } else { "expr" })
}

/// peelSwiftCallWrappers: strip call wrappers off a callee or receiver.
fn peel_call_wrappers<'t>(node: Node<'t>, src: &str) -> Node<'t> {
    let mut cur = node;
    while is_call_wrapper(cur, src) {
        match wrapped_operand(cur) {
            Some(inner) => cur = inner,
            None => break,
        }
    }
    cur
}

/// tree-sitter-swift can parse `x + 2 * f()` as `(x + 2 * f)()`.
/// Follow only arithmetic rhs fields, stopping at parentheses.
fn is_arithmetic(kind: &str) -> bool {
    matches!(kind, "additive_expression" | "multiplicative_expression")
}

fn call_target<'t>(node: Node<'t>, src: &str) -> Option<Node<'t>> {
    let mut cur = peel_call_wrappers(node, src);
    while is_arithmetic(cur.kind()) {
        // The rhs of `x + -(y)` is an anonymous operator token.
        let rhs = cur.child_by_field_name("rhs").filter(|r| r.is_named())?;
        cur = peel_call_wrappers(rhs, src);
    }
    Some(cur)
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum CallMode {
    Position,
    Receiver,
    Group,
}

// Share inner comment spans across calls, in reverse source order. Indices
// into a flat vector avoid a recursive drop on long chains.
#[derive(Default)]
struct CallStarts<'t> {
    starts: HashMap<(usize, CallMode), (Option<Node<'t>>, Option<usize>)>,
    comments: Vec<(Node<'t>, Option<usize>)>,
}

enum CallPart<'t> {
    Call((usize, CallMode), Node<'t>),
    Link(Node<'t>),
}

/// swiftCallStart: in `x + Box.make().read()` both references start at
/// Box. Strip prefixes only for the receiver's spelling, not its position.
/// In a group, only operators change the value. try/await/unsafe keep it.
fn call_start<'t>(node: Node<'t>, src: &str, mut mode: CallMode, starts: &mut CallStarts<'t>) -> (Node<'t>, Option<usize>) {
    // Only nested calls can be reached again from each enclosing call.
    // A miss leaves the next caller's own start intact.
    let mut path = Vec::new();
    let mut comment = None;
    let mut start = node;
    let mut cur = Some(node);
    while let Some(n) = cur {
        let kind = n.kind();
        if is_arithmetic(kind) {
            cur = n.child_by_field_name("rhs");
            if let Some(rhs) = cur {
                start = rhs;
            }
        } else if is_call_wrapper(n, src) {
            cur = wrapped_operand(n);
            if mode == CallMode::Receiver || (mode == CallMode::Group && kind == "prefix_expression") {
                if let Some(inner) = cur {
                    start = inner;
                }
            }
        } else if kind == "postfix_expression" {
            // Keep prefixes inside a postfix receiver (`-Crate.vend!`).
            // Descend only to locate an arithmetic operand.
            if mode == CallMode::Receiver {
                mode = CallMode::Position;
            }
            cur = n.child_by_field_name("target");
        } else if matches!(kind, "navigation_expression" | "call_expression") {
            if kind == "call_expression" {
                let key = (n.id(), mode);
                if let Some(&(cached, inner_comment)) = starts.starts.get(&key) {
                    start = cached.unwrap_or(start);
                    comment = inner_comment;
                    break;
                }
                if n != node {
                    path.push(CallPart::Call(key, start));
                }
            }
            if mode == CallMode::Receiver {
                // Read direct navigation and call comments, never arguments.
                if let Some(suffix) = n.child_by_field_name("suffix").filter(|s| s.kind() == "navigation_suffix") {
                    path.push(CallPart::Link(suffix));
                }
                path.push(CallPart::Link(n));
            }
            cur = n.named_child(0);
        } else {
            break;
        }
    }
    for part in path.into_iter().rev() {
        match part {
            CallPart::Link(link) => {
                for child in link.named_children(&mut link.walk()) {
                    if matches!(child.kind(), "comment" | "multiline_comment") {
                        starts.comments.push((child, comment));
                        comment = Some(starts.comments.len() - 1);
                    }
                }
            }
            CallPart::Call(key, incoming) => {
                starts.starts.insert(key, ((start != incoming).then_some(start), comment));
            }
        }
    }
    (start, comment)
}

fn unwrapped_text<'t>(node: Node<'t>, src: &str, starts: &mut CallStarts<'t>) -> String {
    let (start, mut comment) = call_start(node, src, CallMode::Receiver, starts);
    // Only capitalized names can qualify a receiver. Avoid rebuilding every
    // prefix of a long instance chain.
    if matches!(src.as_bytes().get(start.start_byte()).copied(), Some(b'a'..=b'z' | b'_')) {
        return String::new();
    }
    let mut end = node.end_byte();
    let mut pieces = Vec::new();
    while let Some(index) = comment {
        let (child, previous) = starts.comments[index];
        if child.start_byte() < start.start_byte() {
            break;
        }
        pieces.push(&src[child.end_byte()..end]);
        end = child.start_byte();
        comment = previous;
    }
    let head = &src[start.start_byte()..end];
    if pieces.is_empty() {
        return strip_js_ws(head);
    }
    let mut text = head.to_string();
    for piece in pieces.into_iter().rev() {
        text.push_str(piece);
    }
    strip_js_ws(&text)
}

struct Scope {
    row: u32,
    kind: &'static str,
    name: String,
}

#[derive(Default)]
struct Extra {
    docstring: Option<String>,
    signature: Option<String>,
    visibility: Option<u8>,
    is_static: Option<bool>,
    is_async: Option<bool>,
    is_exported: Option<bool>,
    return_type: Option<String>,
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

struct SwiftPropInfo<'t> {
    name_node: Option<Node<'t>>,
    is_let: bool,
    is_computed: bool,
}

pub struct Walker<'t> {
    src: &'t str,
    file_path: &'t str,
    line_starts: util::LineStarts,
    arena: Arena,
    node_id_allocator: ids::NodeIdAllocator,
    tables: Tables,
    stack: Vec<Scope>,
    in_closure: bool,
    node_ids: Vec<String>,
    defined_fn_names: HashSet<String>,
    imported_names: HashSet<String>,
    fn_ref_cands: Vec<Cand>,
    fs_values: HashMap<String, u32>,
    fs_value_counts: HashMap<String, u32>,
    call_starts: CallStarts<'t>,
    value_scopes: Vec<ValueScope<'t>>,
    /// The tree has an error: only then is a value scope's next sibling asked for.
    tree_has_error: bool,
}

pub fn extract(file_path: &str, source: &str) -> Result<EmitOut, String> {
    let grammar = crate::langs::grammar_for("swift").ok_or("no swift grammar")?;
    let t0 = std::time::Instant::now();
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language(swift) failed: {e}"))?;
    let tree = crate::tree::parse(&mut parser, source, "swift")?;

    let mut w = Walker {
        src: source,
        file_path,
        line_starts: util::line_starts(source),
        arena: Arena::default(),
        node_id_allocator: ids::NodeIdAllocator::default(),
        tables: Tables::default(),
        stack: Vec::new(),
        in_closure: false,
        node_ids: Vec::new(),
        defined_fn_names: HashSet::new(),
        imported_names: HashSet::new(),
        fn_ref_cands: Vec::new(),
        fs_values: HashMap::new(),
        fs_value_counts: HashMap::new(),
        call_starts: CallStarts::default(),
        value_scopes: Vec::new(),
        tree_has_error: tree.root_node().has_error(),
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

    // No packageTypes — swift has no namespace node; top-level QNs are bare.
    w.visit_node(tree.root_node());
    w.flush_fn_ref_candidates();
    w.flush_value_refs(tree.root_node());
    w.stack.pop();

    // `extract`'s parse warning: a tree with an error and no symbol (every
    // node but the file is one; Swift has no re-export import).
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

/// firstSimpleIdentifier (tree-sitter.ts:261): BFS (FIFO), at most 40 nodes
/// popped, first `simple_identifier` wins.
fn first_simple_identifier<'t>(node: Option<Node<'t>>) -> Option<Node<'t>> {
    let mut q: VecDeque<Node<'t>> = VecDeque::new();
    if let Some(n) = node {
        q.push_back(n);
    }
    let mut guard = 0;
    while guard < 40 {
        let Some(n) = q.pop_front() else { break };
        guard += 1;
        if n.kind() == "simple_identifier" {
            return Some(n);
        }
        for c in n.named_children(&mut n.walk()) {
            q.push_back(c);
        }
    }
    None
}

/// Sibling patterns distinguish `((a, b))` (including wildcards) from `(a)`.
fn is_tuple_pattern(mut pattern: Node) -> bool {
    while pattern.kind() == "pattern" {
        let mut cursor = pattern.walk();
        let mut parts = pattern.named_children(&mut cursor).filter(|n| n.kind() == "pattern");
        let Some(first) = parts.next() else { break };
        if parts.next().is_some() {
            return true;
        }
        pattern = first;
    }
    false
}

// Keeping every prefix of Factory.a().b()... would produce quadratic output.
const INITIALIZER_CHAIN_MAX_LINKS: u8 = 16;

struct InitializerCall<'t> {
    operand: Option<Node<'t>>,
    name: String,
    links: u8,
    reference: bool,
}

fn initializer_target<'t>(node: Node<'t>, src: &str, starts: &mut CallStarts<'t>) -> Node<'t> {
    if matches!(node.kind(), "simple_identifier" | "navigation_expression" | "call_expression") {
        return node;
    }
    // Follow arithmetic before unwrapping groups: x + (f)() calls f, (x + f)() does not.
    let target = call_target(node, src).unwrap_or(node);
    grouped_target(target, src, |value| call_start(value, src, CallMode::Group, starts).0 != value)
}

/// A grouped callee has exactly one value, independently of comments.
fn grouped_target<'t>(mut target: Node<'t>, src: &str, mut has_operator: impl FnMut(Node<'t>) -> bool) -> Node<'t> {
    while target.kind() == "tuple_expression" {
        let mut cursor = target.walk();
        let mut values = target.children_by_field_name("value", &mut cursor);
        let Some(value) = values.next() else { break };
        if values.next().is_some() {
            break;
        }
        // In (x + Factory.make().apply)() or (-f(_:))(), the group names
        // the operator result. Check through calls and navigation before peeling.
        if has_operator(value) {
            break;
        }
        target = peel_call_wrappers(value, src);
    }
    target
}

fn initializer_member(node: Node) -> Option<Node> {
    node.child_by_field_name("suffix")?
        .child_by_field_name("suffix")
        .filter(|m| m.kind() == "simple_identifier")
}

/// lastNamedOfType (function-ref.ts:600): rightmost matching DESCENDANT in
/// document order (deeper matches override).
fn last_simple_identifier<'t>(node: Node<'t>) -> Option<Node<'t>> {
    stack_guard!();
    let mut found: Option<Node<'t>> = None;
    for child in node.named_children(&mut node.walk()) {
        if child.kind() == "simple_identifier" {
            found = Some(child);
        }
        if let Some(deeper) = last_simple_identifier(child) {
            found = Some(deeper);
        }
    }
    found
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
    /// isInsideClassLikeNode: `enum_member` too (an enum entry's `class_body`,
    /// extract_enum; `union` is never pushed here).
    fn inside_class_like(&self) -> bool {
        self.stack
            .last()
            .map(|s| matches!(s.kind, "class" | "struct" | "interface" | "trait" | "enum" | "module" | "enum_member"))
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
        let end_line = node.end_position().row as u32 + 1; // no resolveBody for swift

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

        let mut flags = BoolFlags::default();
        if let Some(v) = extra.is_exported {
            flags.set(FLAG_IS_EXPORTED, v);
        }
        if let Some(v) = extra.is_async {
            flags.set(FLAG_IS_ASYNC, v);
        }
        if let Some(v) = extra.is_static {
            flags.set(FLAG_IS_STATIC, v);
        }
        let name_ref = self.arena.put(name);
        let qn_ref = self.arena.put(&qualified);
        let id_ref = self.arena.put(&id);
        let doc_ref = opt_str(&mut self.arena, extra.docstring.as_deref());
        let sig_ref = opt_str(&mut self.arena, extra.signature.as_deref());
        let ret_ref = opt_str(&mut self.arena, extra.return_type.as_deref());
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
            decorators: NONE_STR, // extractModifiers absent — never set from modifiers
            type_parameters: NONE_STR,
            return_type: ret_ref,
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
        // captureValueRefScope — struct:/enum: parents accepted (the swift
        // static-let-namespacing idiom).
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

    // --- hooks (languages/swift.ts) ----------------------------------------------

    /// extractName incl. the resolveName hook: a multi-segment extension name
    /// (`extension KF.Builder`) takes the LAST type_identifier's text.
    /// `if (hookName)`: an empty last segment (a zero-width MISSING
    /// type_identifier) is no answer, and the `name` field's text is read.
    fn extract_name(&self, node: Node) -> String {
        if node.kind() == "class_declaration" {
            if let Some(name_node) = node.child_by_field_name("name") {
                if name_node.kind() == "user_type" {
                    let ids: Vec<Node> = name_node
                        .named_children(&mut name_node.walk())
                        .filter(|c| c.kind() == "type_identifier")
                        .collect();
                    if ids.len() > 1 {
                        let last = self.text(ids[ids.len() - 1]);
                        if !last.is_empty() {
                            return last.to_string();
                        }
                    }
                }
            }
        }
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

    /// getVisibility: whole-text substring matching over `modifiers` children;
    /// default INTERNAL. `open` → internal, `fileprivate` → private (via the
    /// 'private' substring), `public private(set)` → public (first match).
    fn visibility_of(&self, node: Node) -> u8 {
        for child in node.children(&mut node.walk()) {
            if child.kind() == "modifiers" {
                let text = self.text(child);
                if text.contains("public") {
                    return 1;
                }
                if text.contains("private") {
                    return 2;
                }
                if text.contains("internal") {
                    return 4;
                }
                // 'fileprivate' arm is dead — 'private' already matched.
            }
        }
        4 // Swift defaults to internal
    }

    /// isStatic: modifiers text contains 'static' OR 'class' (class members
    /// count — deliberate; substring semantics preserved).
    fn is_static(&self, node: Node) -> bool {
        (0..node.child_count())
            .filter_map(|i| node.child(i))
            .any(|c| {
                c.kind() == "modifiers" && {
                    let t = self.text(c);
                    t.contains("static") || t.contains("class")
                }
            })
    }

    /// isAsync: dead hook — `async` never sits inside `modifiers` (it's an
    /// anon child after the params) → effectively always false, but PRESENT.
    fn is_async(&self, node: Node) -> bool {
        (0..node.child_count())
            .filter_map(|i| node.child(i))
            .any(|c| c.kind() == "modifiers" && self.text(c).contains("async"))
    }

    /// extractSwiftReturnType — POSITIONAL: first user_type/optional_type after
    /// the name simple_identifier, before function_body; last dotted segment;
    /// generics stripped non-nesting; Void → None.
    fn return_type_of(&self, node: Node) -> Option<String> {
        let mut seen_name = false;
        for child in node.named_children(&mut node.walk()) {
            if child.kind() == "simple_identifier" && !seen_name {
                seen_name = true;
                continue;
            }
            if !seen_name {
                continue;
            }
            if child.kind() == "function_body" {
                return None;
            }
            let type_node = match child.kind() {
                "user_type" => Some(child),
                "optional_type" => child.named_children(&mut child.walk()).find(|c| c.kind() == "user_type"),
                _ => None,
            };
            // `if (typeNode)`: an optional_type that holds no user_type
            // (`[Int]?`) is passed over and the loop goes on.
            if let Some(t) = type_node {
                let name = generic_args_re()
                    .replace_all(util::js_trim(self.text(t)), "")
                    .into_owned();
                // `split('.').pop()?.trim()`: the last piece, JavaScript's trim.
                let last = util::js_trim(name.rsplit('.').next().unwrap_or(""));
                if last.is_empty() || !ascii_ident_re().is_match(last) || last == "Void" {
                    return None;
                }
                return Some(last.to_string());
            }
        }
        None
    }

    /// swiftPropertyInfo (tree-sitter.ts:277).
    fn swift_property_info(&self, node: Node<'t>) -> SwiftPropInfo<'t> {
        let pattern = node.child_by_field_name("name").or_else(|| {
            (0..node.named_child_count())
                .filter_map(|i| node.named_child(i))
                .find(|c| matches!(c.kind(), "value_binding_pattern" | "pattern"))
        });
        let binding = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "value_binding_pattern");
        // `trimStart()`: JavaScript's whitespace.
        let is_let = binding
            .map(|b| self.text(b).trim_start_matches(util::is_js_space).starts_with("let"))
            .unwrap_or(false);
        let is_computed = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .any(|c| matches!(c.kind(), "computed_property" | "protocol_property_requirements"));
        SwiftPropInfo { name_node: first_simple_identifier(pattern), is_let, is_computed }
    }

    // --- the dispatcher (visitNode, Swift-relevant branches) -----------------------

    fn visit_node(&mut self, node: Node<'t>) {
        stack_guard!();
        let kind = node.kind();
        let mut skip_children = false;

        self.maybe_capture_fn_refs(node);

        if kind == "function_declaration" {
            if self.inside_class_like() {
                self.extract_method(node);
            } else {
                self.extract_function(node);
            }
            skip_children = true;
        } else if kind == "class_declaration" {
            // classifyClassNode: `struct`/`enum` keyword children; actor and
            // extension fall through to 'class'.
            let mut classified = "class";
            for c in node.children(&mut node.walk()) {
                if c.kind() == "struct" {
                    classified = "struct";
                    break;
                }
                if c.kind() == "enum" {
                    classified = "enum";
                    break;
                }
            }
            match classified {
                "struct" => self.extract_struct(node),
                "enum" => self.extract_enum(node),
                _ => self.extract_class(node),
            }
            skip_children = true;
        } else if kind == "protocol_declaration" {
            self.extract_interface(node);
            skip_children = true;
        } else if kind == "typealias_declaration" {
            skip_children = self.extract_type_alias(node);
        } else if kind == "property_declaration" && !self.inside_class_like() {
            // A tuple initializer runs once at file scope, even for (_, _).
            // Keep the normal function-as-value scan separate.
            self.extract_variable(node);
            if !self.in_closure {
                self.extract_tuple_calls(node);
            }
            self.scan_fn_ref_subtree(node, 0);
            skip_children = true;
        } else if matches!(kind, "property_declaration" | "protocol_property_declaration")
            && self.inside_class_like()
        {
            skip_children = self.dedicated_property_branch(node);
        } else if kind == "import_declaration" {
            self.extract_import(node);
        } else if kind == "call_expression" {
            self.extract_call(node);
        }
        // init/deinit/subscript declarations, macro_invocation, directive,
        // diagnostic, operator/precedence declarations, protocol function
        // requirements, associatedtype: no branch — recursed. Their calls
        // attribute to the enclosing scope; static-member reads inside them
        // emit NOTHING (the pass is body-walker-only).

        if !skip_children {
            // A closure inside a file-level call has no scope on the symbol stack.
            let outer = self.in_closure;
            self.in_closure |= kind == "lambda_literal";
            for c in node.named_children(&mut node.walk()) {
                self.visit_node(c);
            }
            self.in_closure = outer;
        }
    }

    /// THE DEDICATED PROPERTY BRANCH (tree-sitter.ts:1113-1193, #1020).
    /// Returns skipChildren.
    fn dedicated_property_branch(&mut self, node: Node<'t>) -> bool {
        stack_guard!();
        let owner_row = self.top_row();
        let info = self.swift_property_info(node);
        let mut computed_prop: Option<(u32, String)> = None;

        if let Some(name_node) = info.name_node {
            let name = self.text(name_node).to_string();
            if info.is_computed {
                let row = self.create_node(
                    "property",
                    &name,
                    node,
                    Extra {
                        visibility: Some(self.visibility_of(node)),
                        is_static: Some(self.is_static(node)),
                        ..Extra::default()
                    },
                );
                if let Some(row) = row {
                    computed_prop = Some((row, name));
                }
            } else {
                let is_static = self.is_static(node);
                let kind: &'static str = if is_static {
                    if info.is_let { "constant" } else { "variable" }
                } else {
                    "field"
                };
                self.create_node(
                    kind,
                    &name,
                    node,
                    Extra {
                        visibility: Some(self.visibility_of(node)),
                        is_static: Some(is_static),
                        ..Extra::default()
                    },
                );
            }
        }

        // All three ref passes attach to the ENCLOSING TYPE (ownerId).
        self.extract_decorators_for(node, owner_row);
        // extractVariableTypeAnnotation: the direct type_annotation child.
        let ta = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "type_annotation");
        if let Some(ta) = ta {
            self.extract_type_refs_from_subtree(ta, owner_row);
        }
        // walkAttrArgs: extractStaticMemberRef over the whole modifiers subtree
        // (`@Siblings(through: Pivot.self)` metatype args).
        let mods = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "modifiers");
        if let Some(mods) = mods {
            self.walk_attr_args(mods);
        }

        if let Some((row, name)) = computed_prop {
            let getter = (0..node.named_child_count())
                .filter_map(|i| node.named_child(i))
                .find(|c| matches!(c.kind(), "computed_property" | "protocol_property_requirements"));
            if let Some(getter) = getter {
                self.stack.push(Scope { row, kind: "property", name });
                self.visit_function_body(getter);
                self.stack.pop();
            }
            return true; // skipChildren — computed only
        }
        // Stored: descend generically — initializer calls attribute to the
        // CLASS; observers' bodies likewise; modifiers re-walk is harmless.
        false
    }

    fn walk_attr_args(&mut self, n: Node<'t>) {
        stack_guard!();
        self.extract_static_member_ref(n);
        for c in n.named_children(&mut n.walk()) {
            self.walk_attr_args(c);
        }
    }

    // --- visitFunctionBody ---------------------------------------------------------

    fn visit_function_body(&mut self, body: Node<'t>) {
        stack_guard!();
        self.visit_for_calls_and_structure(body);
    }

    fn visit_for_calls_and_structure(&mut self, node: Node<'t>) {
        stack_guard!();
        let kind = node.kind();
        self.maybe_capture_fn_refs(node);

        if kind == "call_expression" {
            self.extract_call(node);
        }
        // (INSTANTIATION_KINDS has no swift types; extractBareCall absent.)

        self.extract_static_member_ref(node);

        if kind == "function_declaration" {
            // `nestedName && nestedName !== '<anonymous>'`: a function whose
            // name is empty (`func (x: Int) -> Int { … }` in a body: the name
            // is a `bang` around a zero-width MISSING `!`) is walked as any
            // node, its calls the enclosing scope's.
            let name = self.extract_name(node);
            if !name.is_empty() && name != "<anonymous>" {
                self.extract_function(node);
                return;
            }
        }
        if kind == "class_declaration" {
            let mut classified = "class";
            for c in node.children(&mut node.walk()) {
                if c.kind() == "struct" {
                    classified = "struct";
                    break;
                }
                if c.kind() == "enum" {
                    classified = "enum";
                    break;
                }
            }
            match classified {
                "struct" => self.extract_struct(node),
                "enum" => self.extract_enum(node),
                _ => self.extract_class(node),
            }
            return;
        }
        if kind == "protocol_declaration" {
            self.extract_interface(node);
            return;
        }

        for c in node.named_children(&mut node.walk()) {
            self.visit_for_calls_and_structure(c);
        }
    }

    // --- extractors -----------------------------------------------------------------

    fn extract_function(&mut self, node: Node<'t>) {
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
            signature: None, // getSignature reads the never-resolving 'parameter' field
            visibility: Some(self.visibility_of(node)),
            is_async: Some(self.is_async(node)), // present-false (dead hook)
            is_static: Some(self.is_static(node)),
            return_type: self.return_type_of(node),
            ..Extra::default()
        };
        let Some(row) = self.create_node("function", &name, node, extra) else { return };
        self.extract_type_annotations(node, row);
        self.extract_decorators_for(node, row);
        self.stack.push(Scope { row, kind: "function", name });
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
            is_async: Some(self.is_async(node)),
            is_static: Some(self.is_static(node)),
            return_type: self.return_type_of(node),
            ..Extra::default()
        };
        let Some(row) = self.create_node("method", &name, node, extra) else { return };
        self.extract_type_annotations(node, row);
        self.extract_decorators_for(node, row);
        self.stack.push(Scope { row, kind: "method", name });
        if let Some(body) = node.child_by_field_name("body") {
            self.visit_function_body(body);
        }
        self.stack.pop();
    }

    fn extract_class(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            visibility: Some(self.visibility_of(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node("class", &name, node, extra) else { return };
        self.extract_inheritance(node, row);
        // primaryCtor refs: csharp-only (no parameter_list child type).
        // Classes DO get decorates (`@Observable class`), unlike struct/enum.
        self.extract_decorators_for(node, row);
        self.stack.push(Scope { row, kind: "class", name });
        let body = node.child_by_field_name("body").unwrap_or(node);
        for c in body.named_children(&mut body.walk()) {
            self.visit_node(c);
        }
        self.stack.pop();
    }

    fn extract_struct(&mut self, node: Node<'t>) {
        stack_guard!();
        // Body gate (:1876) — bodiless mints nothing (record exemption is C#).
        let Some(body) = node.child_by_field_name("body") else { return };
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            visibility: Some(self.visibility_of(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node("struct", &name, node, extra) else { return };
        self.extract_inheritance(node, row);
        // NO extractDecoratorsFor for structs (`@main struct` emits nothing).
        self.stack.push(Scope { row, kind: "struct", name });
        for c in body.named_children(&mut body.walk()) {
            self.visit_node(c);
        }
        self.stack.pop();
    }

    fn extract_enum(&mut self, node: Node<'t>) {
        stack_guard!();
        let Some(body) = node.child_by_field_name("body") else { return };
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            visibility: Some(self.visibility_of(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node("enum", &name, node, extra) else { return };
        // Raw-value types ride inheritance (`enum Suit: String` → extends
        // String — extends refs have NO builtin filter). NO decorates.
        self.extract_inheritance(node, row);
        self.stack.push(Scope { row, kind: "enum", name });
        for child in body.named_children(&mut body.walk()) {
            if child.kind() == "enum_entry" {
                let member = self.extract_enum_members(child);
                // An entry's own `class_body` (Java's `PLUS { … }`) is walked
                // with the member pushed. The grammar gives an enum_entry
                // none; kept as the reference's text.
                if let Some((row, name)) = member {
                    let entry_body = child.named_children(&mut child.walk()).find(|c| c.kind() == "class_body");
                    if let Some(entry_body) = entry_body {
                        self.stack.push(Scope { row, kind: "enum_member", name });
                        for inner in entry_body.named_children(&mut entry_body.walk()) {
                            self.visit_node(inner);
                        }
                        self.stack.pop();
                    }
                }
            } else {
                self.visit_node(child);
            }
        }
        self.stack.pop();
    }

    /// extractEnumMembers: the `name` field = the FIRST case name only —
    /// `case put, delete` mints ONLY `put`. Associated/raw values never
    /// walked. The fallbacks (each identifier-like child, else the entry's
    /// own text when it has no named child) are the reference's text; the
    /// grammar's `name` is required, so a MISSING node keeps the field.
    /// Returns the member made first (row, name).
    fn extract_enum_members(&mut self, node: Node<'t>) -> Option<(u32, String)> {
        if let Some(name_node) = node.child_by_field_name("name") {
            let name = self.text(name_node).to_string();
            return self.create_node("enum_member", &name, node, Extra::default()).map(|row| (row, name));
        }
        let mut first: Option<(u32, String)> = None;
        let mut found = false;
        for child in node.named_children(&mut node.walk()) {
            if matches!(child.kind(), "simple_identifier" | "identifier" | "property_identifier") {
                let name = self.text(child).to_string();
                let created = self.create_node("enum_member", &name, child, Extra::default());
                if first.is_none() {
                    first = created.map(|row| (row, name));
                }
                found = true;
            }
        }
        if !found && node.named_child_count() == 0 {
            let name = self.text(node).to_string();
            return self.create_node("enum_member", &name, node, Extra::default()).map(|row| (row, name));
        }
        first
    }

    fn extract_interface(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            ..Extra::default() // NO visibility, NO decorates
        };
        let Some(row) = self.create_node("interface", &name, node, extra) else { return };
        self.extract_inheritance(node, row);
        self.stack.push(Scope { row, kind: "interface", name });
        let body = node.child_by_field_name("body").unwrap_or(node);
        for c in body.named_children(&mut body.walk()) {
            self.visit_node(c);
        }
        self.stack.pop();
    }

    /// extractTypeAlias (:2890) — plain type_alias node + value-subtree type
    /// refs (`typealias Handler = (Data) -> Void` → refs Data + Void…Void is
    /// builtin-suppressed; `= KF.Builder` → refs KF AND Builder). Returns
    /// skipChildren=false (children also recursed, harmlessly).
    fn extract_type_alias(&mut self, node: Node<'t>) -> bool {
        let name = self.extract_name(node);
        if name == "<anonymous>" {
            return false;
        }
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            ..Extra::default()
        };
        let row = self.create_node("type_alias", &name, node, extra);
        if let Some(row) = row {
            if let Some(value) = node.child_by_field_name("value") {
                self.extract_type_refs_from_subtree(value, row);
            }
        }
        false
    }

    /// extractVariable — the swift top-level branch (:2851): let → constant /
    /// var → variable via swiftPropertyInfo; computed skipped; position = the
    /// whole declaration; extras = docstring + isExported literal FALSE.
    fn extract_variable(&mut self, node: Node<'t>) {
        let docstring = preceding_docstring(node, self.src);
        let info = self.swift_property_info(node);
        let Some(name_node) = info.name_node else { return };
        if info.is_computed {
            return;
        }
        let kind: &'static str = if info.is_let { "constant" } else { "variable" };
        let name = self.text(name_node).to_string();
        self.create_node(
            kind,
            &name,
            node,
            Extra { docstring, is_exported: Some(false), ..Extra::default() },
        );
    }

    /// Match fields in order: in `var x: Int, (a,b) = pair()` x has no value.
    fn extract_tuple_calls(&mut self, node: Node<'t>) {
        let mut cursor = node.walk();
        if !cursor.goto_first_child() {
            return;
        }
        let mut tuple = false;
        loop {
            match cursor.field_name() {
                Some("name") => tuple = is_tuple_pattern(cursor.node()),
                Some("value") if tuple => {
                    self.scan_initializer_calls(cursor.node());
                    tuple = false;
                }
                _ => {}
            }
            if !cursor.goto_next_sibling() {
                break;
            }
        }
    }

    fn scan_initializer_calls(&mut self, node: Node<'t>) {
        stack_guard!();
        if self.stack.is_empty() {
            return;
        }
        // In preorder the first arithmetic node after a call is either in its
        // target or already past it. Only the former can move the call's start.
        let mut arithmetic = Vec::new();
        let mut calls = Vec::new();
        let mut pending = vec![node];
        while let Some(n) = pending.pop() {
            let kind = n.kind();
            if kind == "lambda_literal" || kind.ends_with("_declaration") {
                continue;
            }
            // Empty parentheses contain neither a call nor a reference specifier.
            if n.named_child_count() == 0 || (kind == "call_suffix" && self.text(n) == "()") {
                continue;
            }
            if is_arithmetic(kind) {
                arithmetic.push(n.start_byte());
            }
            let base = pending.len();
            pending.extend(n.named_children(&mut n.walk()));
            if kind == "call_expression" {
                let children = &pending[base..];
                if let Some(&suffix) = children.iter().find(|c| c.kind() == "call_suffix") {
                    if !self.text(suffix).starts_with('[') {
                        calls.push((n, children[0], suffix, arithmetic.len()));
                    }
                }
            }
            pending[base..].reverse();
        }

        // Resolve inner calls first, then emit in the original preorder.
        let mut resolved = HashMap::with_capacity(calls.len());
        // Account for pending names before they reach Arena::put, under the
        // same extraction budget.
        let mut remaining = crate::stack::arena_limit().saturating_sub(self.arena.len() as usize);
        for &(call, target, suffix, next) in calls.iter().rev() {
            let Some((name, links)) = self.initializer_name(target, &resolved) else { continue };
            if name.is_empty() {
                continue;
            }
            if name.len() > remaining {
                crate::stack::pass_arena_budget();
                return;
            }
            remaining -= name.len();
            // A single argument holds all labels in build(from:using:).
            let reference = self.text(suffix) != "()" && suffix.named_children(&mut suffix.walk())
                .find(|c| c.kind() == "value_arguments")
                .and_then(|a| a.named_children(&mut a.walk()).find(|c| c.kind() == "value_argument"))
                .and_then(|a| a.child_by_field_name("reference_specifier"))
                .is_some();
            let mut operand = None;
            if arithmetic.get(next).is_some_and(|&pos| pos < target.end_byte()) {
                // Follow the same first child as call_start. A direct call already
                // knows its operand. Do not carry it across parentheses or wrappers.
                let receiver = if target.kind() == "navigation_expression" { target.named_child(0) } else { Some(target) };
                if let Some(inner) = receiver.and_then(|r| resolved.get(&r.id())) {
                    operand = inner.operand;
                } else {
                    let start = call_start(call, self.src, CallMode::Position, &mut self.call_starts).0;
                    operand = (start != call).then_some(start);
                }
            }
            resolved.insert(call.id(), InitializerCall { name, links, reference, operand });
        }
        for (call, _, _, _) in calls {
            let Some(result) = resolved.remove(&call.id()) else { continue };
            if !result.reference {
                self.push_ref_at(self.top_row(), &result.name, edge_kind_index("calls").unwrap(), result.operand.unwrap_or(call));
            }
        }
    }

    /// Follow extract_call's receiver rules using identifiers and previously
    /// resolved calls, so a chain never needs to be reparsed from source.
    fn initializer_name(&mut self, node: Node<'t>, resolved: &HashMap<usize, InitializerCall<'t>>) -> Option<(String, u8)> {
        let mut callee = initializer_target(node, self.src, &mut self.call_starts);
        // Unwrap the function in left!(1) here, leaving receivers such as
        // service!.right(2) to the existing receiver rules.
        while callee.kind() == "postfix_expression" && callee.child_by_field_name("operation")?.kind() == "bang" {
            callee = initializer_target(callee.child_by_field_name("target")?, self.src, &mut self.call_starts);
        }
        match callee.kind() {
            "call_expression" => {
                // f(_:)(1) invokes f. A second suffix on maker()() has no name.
                let inner = resolved.get(&callee.id())?;
                return inner.reference.then(|| (inner.name.clone(), inner.links));
            }
            "simple_identifier" | "bang" => return Some((self.text(callee).to_string(), 1)),
            "prefix_expression" if callee.child(0)?.kind() == "." => {
                let member = callee.child_by_field_name("target")?;
                return (member.kind() == "simple_identifier").then(|| (format!(".{}", self.text(member)), 1));
            }
            "navigation_expression" => {}
            _ => return None,
        }
        // A numeric suffix selects a tuple position, even in (handlers.0)(x).
        let method = self.text(initializer_member(callee)?);
        let mut receiver = initializer_target(callee.child_by_field_name("target")?, self.src, &mut self.call_starts);
        if is_literal_receiver(receiver.kind()) {
            return None;
        }
        if receiver.kind() == "call_expression" {
            let Some(inner) = resolved.get(&receiver.id()).filter(|inner| !inner.reference) else {
                return Some((method.to_string(), 1));
            };
            // Keep the count saturated so an uppercase method cannot restart the chain.
            if inner.links >= INITIALIZER_CHAIN_MAX_LINKS {
                return Some((method.to_string(), inner.links));
            }
            let name = if inner.name.as_bytes()[0].is_ascii_uppercase() {
                format!("{}().{method}", inner.name)
            } else {
                method.to_string()
            };
            return Some((name, inner.links + 1));
        }
        if receiver.kind() == "simple_identifier" {
            let name = self.text(receiver);
            let name = if matches!(name, "self" | "this" | "cls" | "super") {
                method.to_string()
            } else {
                format!("{name}.{method}")
            };
            return Some((name, 1));
        }

        // Keep qualified type paths like API /* ... */ .Service, omit instance paths.
        let mut path = Vec::new();
        while receiver.kind() == "navigation_expression" {
            let Some(suffix) = initializer_member(receiver) else { return Some((method.to_string(), 1)) };
            let Some(parent) = receiver.child_by_field_name("target") else { return Some((method.to_string(), 1)) };
            path.push(self.text(suffix));
            receiver = initializer_target(parent, self.src, &mut self.call_starts);
        }
        if receiver.kind() == "simple_identifier" {
            path.push(self.text(receiver));
            path.reverse();
            let name = path.join(".");
            if is_type_path(&name) {
                return Some((format!("{name}.{method}"), 1));
            }
        }
        Some((method.to_string(), 1))
    }

    fn extract_import(&mut self, node: Node<'t>) {
        let import_text = util::js_trim(self.text(node)).to_string();
        let identifier = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "identifier");
        let Some(identifier) = identifier else { return }; // hook null → nothing
        let module_name = self.text(identifier).to_string();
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
        self.push_ref_at(parent, &module_name.clone(), edge_kind_index("imports").unwrap(), node);
    }

    /// extractCall — swift rides the generic member branch (navigation) and
    /// the raw-text else; the full matrix is in the checklist.
    fn extract_call(&mut self, node: Node<'t>) {
        if self.stack.is_empty() {
            return;
        }
        let caller = self.top_row();
        let func = node
            .child_by_field_name("function")
            .or_else(|| node.named_child(0));
        let Some(func) = func else { return };
        // `-(a + b)`: an operator token applied to a parenthesized value leaves
        // the call with no callee node, only its arguments (tree-sitter.ts).
        // `!(x)` keeps its `bang` callee: a project may declare `prefix func !`.
        if func.kind() == "call_suffix" {
            return;
        }
        let (start, _) = call_start(node, self.src, CallMode::Position, &mut self.call_starts);
        let Some(func) = call_target(func, self.src) else { return };
        // A tuple position names no function, even in (pair().0)(seed()).
        // Look through grouped operators for the numeric suffix in (-pair().0)().
        // The walker visits the receiver and arguments separately.
        let target = if func.kind() == "tuple_expression" {
            grouped_target(func, self.src, |_| false)
        } else {
            func
        };
        let mut swift_property = None;
        if target.kind() == "navigation_expression" {
            let suffix = target.child_by_field_name("suffix");
            let member = suffix.and_then(|s| s.child_by_field_name("suffix"));
            if member.map(|m| m.kind()) == Some("integer_literal") {
                return;
            }
            swift_property = member.filter(|m| m.kind() == "simple_identifier").or(suffix);
        }
        let mut callee_name = String::new();

        // The reference's member branch takes five callee kinds. Swift's
        // grammar has three of them: `navigation_expression`, and
        // `selector_expression` and `attribute`, which reach it as a callee
        // (`#selector(f)(x)`) or in a tree with an error. The other two are
        // kept for the reference's text.
        if matches!(
            func.kind(),
            "navigation_expression" | "selector_expression" | "attribute" | "member_expression" | "field_expression"
        ) {
            // A comment before the dot can occupy named_child(1).
            let navigation = func.kind() == "navigation_expression";
            let property = if navigation {
                swift_property
            } else {
                func.child_by_field_name("property")
                    .or_else(|| func.child_by_field_name("field"))
                    .or_else(|| func.named_child(1))
            };
            if let Some(property) = property {
                let method_name = self.text(property);
                if navigation && method_name.is_empty() {
                    return; // Missing identifier on an incomplete call.
                }
                // Through a prefix operator, `try` and `await`:
                // `(!store).contains(x)`, `(try! A()).b()`.
                let receiver = if navigation {
                    func.child_by_field_name("target")
                } else {
                    func.child_by_field_name("object")
                        .or_else(|| func.child_by_field_name("operand"))
                        .or_else(|| func.child_by_field_name("argument"))
                        .or_else(|| func.named_child(0))
                }.and_then(|r| call_target(r, self.src));
                if let Some(r) = receiver {
                    if is_literal_receiver(r.kind()) {
                        return; // `"lit".upper()` / `5.times()` — nothing
                    }
                }
                let recv_ident = receiver.filter(|r| {
                    matches!(r.kind(), "identifier" | "simple_identifier" | "field_identifier")
                });
                if let Some(r) = recv_ident {
                    let receiver_name = self.text(r);
                    if matches!(receiver_name, "self" | "this" | "cls" | "super") {
                        callee_name = method_name.to_string();
                    } else {
                        callee_name = format!("{receiver_name}.{method_name}");
                    }
                } else if receiver.map(|r| r.kind() == "call_expression").unwrap_or(false) {
                    // #750 swift re-encode: innerNav = receiver.namedChild(0),
                    // ws-stripped; capitalized chains only.
                    // Without a wrapper on its left edge
                    // (`try! Foo.make().bar().baz()`).
                    let inner = receiver.unwrap().named_child(0);
                    let inner_callee =
                        inner.map(|n| unwrapped_text(n, self.src, &mut self.call_starts)).unwrap_or_default();
                    let reencode = inner_callee
                        .as_bytes()
                        .first()
                        .map(|b| b.is_ascii_uppercase())
                        .unwrap_or(false);
                    callee_name = if reencode {
                        format!("{inner_callee}().{method_name}")
                    } else {
                        method_name.to_string()
                    };
                } else if let Some(path) = receiver
                    .filter(|r| r.kind() == "navigation_expression")
                    .map(|r| unwrapped_text(r, self.src, &mut self.call_starts))
                    .filter(|p| is_type_path(p))
                {
                    // A type path, `API.PackageController.GetRoute.query(on:)`:
                    // keep it for the resolver (tree-sitter.ts SWIFT_TYPE_PATH_RECEIVER),
                    // without a prefix operator on its head (`!Settings.Defaults.isOn()`).
                    callee_name = format!("{path}.{method_name}");
                } else {
                    // self_expression / super_expression / instance nav /
                    // postfix / multi_line_string_literal → bare method name.
                    callee_name = method_name.to_string();
                }
            }
        } else if func.kind() == "prefix_expression"
            && func.child_by_field_name("operation").map(|n| n.kind()) == Some(".")
            && !func.has_error()
        {
            // An implicit member keeps its dot, even in `. /* note */ make()`.
            callee_name = match func.child_by_field_name("target") {
                Some(name) if name.kind() == "simple_identifier" => format!(".{}", self.text(name)),
                _ => self.text(func).to_string(),
            };
        } else {
            // Raw func text: bare `helper`, `Foo` (constructor = plain call),
            // `arr` (subscript reads!), `m[i]`, `defer`, `.make`, tuple
            // callees (conv-regex below), array-literal callees (bump delta 8).
            // The raw callee of `x + supplier()()` is just `supplier()`.
            callee_name = self.src[start.start_byte().max(func.start_byte())..func.end_byte()].to_string();
        }

        if !callee_name.is_empty() {
            if let Some(c) = util::paren_conversion().captures(&callee_name) {
                callee_name = c[1].to_string();
            }
            self.push_ref_at(caller, &callee_name.clone(), edge_kind_index("calls").unwrap(), start);
        }
    }

    /// extractStaticMemberRef — swift's navigation_expression value reads,
    /// body walker + walkAttrArgs only.
    fn extract_static_member_ref(&mut self, node: Node<'t>) {
        if node.kind() != "navigation_expression" {
            return;
        }
        if self.stack.is_empty() {
            return;
        }
        let owner = self.top_row();
        // Skip the callee nav of a call.
        if let Some(parent) = node.parent() {
            if parent.kind() == "call_expression" {
                let callee = parent
                    .child_by_field_name("function")
                    .or_else(|| parent.child_by_field_name("method"))
                    .or_else(|| parent.named_child(0));
                if let Some(callee) = callee {
                    if callee.start_byte() == node.start_byte() {
                        return;
                    }
                }
            }
        }
        let recv = node
            .child_by_field_name("object")
            .or_else(|| node.child_by_field_name("expression"))
            .or_else(|| node.child_by_field_name("scope"))
            .or_else(|| node.named_child(0));
        let Some(recv) = recv else { return };
        // A prefix operator binds to the head: `!Config.shared.isOn` is
        // `(!Config).shared.isOn` (tree-sitter.ts).
        let recv = peel_call_wrappers(recv, self.src);
        if matches!(
            recv.kind(),
            "identifier" | "type_identifier" | "simple_identifier" | "name" | "scoped_type_identifier"
        ) {
            let text = self.text(recv);
            if capitalized_re().is_match(text) {
                self.push_ref_at(owner, &text.to_string(), edge_kind_index("references").unwrap(), recv);
            }
        }
    }

    /// extractInheritance — the swift inheritance_specifier case: FIRST
    /// type_identifier of each specifier's user_type, everything as `extends`
    /// (conformances included; `: Module.Base` takes `Module`).
    fn extract_inheritance(&mut self, node: Node<'t>, class_row: u32) {
        let extends_kind = edge_kind_index("extends").unwrap();
        for child in node.named_children(&mut node.walk()) {
            if child.kind() != "inheritance_specifier" {
                continue;
            }
            let user_type = (0..child.named_child_count())
                .filter_map(|j| child.named_child(j))
                .find(|c| c.kind() == "user_type");
            let Some(user_type) = user_type else { continue };
            let type_id = (0..user_type.named_child_count())
                .filter_map(|j| user_type.named_child(j))
                .find(|c| c.kind() == "type_identifier");
            let Some(type_id) = type_id else { continue };
            let name = self.text(type_id).to_string();
            self.push_ref_at(class_row, &name, extends_kind, type_id);
        }
    }

    /// extractTypeAnnotations — generic path: the 'parameter' field NEVER
    /// resolves (zero param refs), 'return_type' DOES; the direct
    /// type_annotation find is null for functions.
    fn extract_type_annotations(&mut self, node: Node<'t>, from_row: u32) {
        if let Some(params) = node.child_by_field_name("parameter") {
            // Unreachable (field never resolves) — mirrored for shape.
            self.extract_type_refs_from_subtree(params, from_row);
        }
        if let Some(ret) = node.child_by_field_name("return_type") {
            self.extract_type_refs_from_subtree(ret, from_row);
        }
        let ta = (0..node.named_child_count())
            .filter_map(|i| node.named_child(i))
            .find(|c| c.kind() == "type_annotation");
        if let Some(ta) = ta {
            self.extract_type_refs_from_subtree(ta, from_row);
        }
    }

    fn extract_type_refs_from_subtree(&mut self, node: Node<'t>, from_row: u32) {
        stack_guard!();
        if node.kind() == "type_identifier" {
            let type_name = self.text(node).to_string();
            if !type_name.is_empty() && !is_builtin_type(&type_name) {
                self.push_ref_at(from_row, &type_name, edge_kind_index("references").unwrap(), node);
            }
            return;
        }
        for c in node.named_children(&mut node.walk()) {
            self.extract_type_refs_from_subtree(c, from_row);
        }
    }

    /// extractDecoratorsFor — swift `attribute` nodes inside `modifiers`.
    /// Coverage: functions/methods/classes/dedicated-branch properties only.
    fn extract_decorators_for(&mut self, decl: Node<'t>, decorated_row: u32) {
        for child in decl.named_children(&mut decl.walk()) {
            self.consider_decorator(child, decorated_row);
            if child.kind() == "modifiers" {
                for m in child.named_children(&mut child.walk()) {
                    self.consider_decorator(m, decorated_row);
                }
            }
        }
        // Preceding-sibling scan — swift attributes are never siblings; the
        // scan stops at the first non-decorator sibling immediately.
        // Walked back from the declaration itself. Finding its place first, by counting the
        // parent's children from the start, cost each declaration as much as it has
        // siblings before it: a file of twenty thousand took minutes.
        let mut sibling = decl.prev_named_sibling();
        while let Some(sib) = sibling {
            if !matches!(sib.kind(), "decorator" | "annotation" | "marker_annotation") {
                break;
            }
            self.consider_decorator(sib, decorated_row);
            sibling = sib.prev_named_sibling();
        }
    }

    fn consider_decorator(&mut self, n: Node<'t>, decorated_row: u32) {
        if !matches!(n.kind(), "decorator" | "annotation" | "marker_annotation" | "attribute") {
            return;
        }
        let mut target: Option<Node> = None;
        for child in n.named_children(&mut n.walk()) {
            if child.kind() == "call_expression" {
                target = child.child_by_field_name("function").or_else(|| child.named_child(0));
                if target.is_some() {
                    break;
                }
            }
            if matches!(
                child.kind(),
                "identifier" | "member_expression" | "scoped_identifier" | "navigation_expression"
                    | "user_type" | "type_identifier"
            ) {
                target = Some(child);
                break;
            }
        }
        let Some(target) = target else { return };
        let name = strip_generic_and_qualifier(self.text(target));
        if name.is_empty() {
            return;
        }
        self.push_ref_at(decorated_row, &name, edge_kind_index("decorates").unwrap(), n);
    }

    // --- function-as-value refs (SWIFT_SPEC, function-ref.ts:288) -------------------

    fn maybe_capture_fn_refs(&mut self, node: Node<'t>) {
        enum Mode {
            Args,
            Rhs,
            List,
            Varinit,
        }
        let mode = match node.kind() {
            "value_arguments" => Mode::Args,
            "assignment" => Mode::Rhs, // field 'result'
            "array_literal" => Mode::List,
            "property_declaration" => Mode::Varinit, // field 'value'
            _ => return,
        };
        if self.stack.is_empty() {
            return;
        }
        let from = self.top_row();

        let mut values: Vec<Node> = Vec::new();
        match mode {
            Mode::Args | Mode::List => {
                for c in node.named_children(&mut node.walk()) {
                    values.push(c);
                }
            }
            Mode::Rhs => {
                if let Some(rhs) = node.child_by_field_name("result") {
                    // Param-storage skip — swift's LHS field is `target`.
                    let lhs = node
                        .child_by_field_name("left")
                        .or_else(|| node.child_by_field_name("lhs"))
                        .or_else(|| node.child_by_field_name("target"))
                        .or_else(|| {
                            if node.named_child_count() >= 2 { node.named_child(0) } else { None }
                        });
                    let lhs_text = lhs.map(|l| self.text(l)).unwrap_or("");
                    let lhs_last = util::lhs_last_name()
                        .captures(lhs_text)
                        .and_then(|c| c.get(1))
                        .map(|m| m.as_str());
                    let rhs_text = util::js_trim(self.text(rhs));
                    if !(lhs_last.is_some() && lhs_last == Some(rhs_text)) {
                        values.push(rhs);
                    }
                }
            }
            Mode::Varinit => {
                // Destructuring gate: swift's name field is a `pattern` node —
                // never in the pattern-kind set → never skipped.
                let name_child = node
                    .child_by_field_name("name")
                    .or_else(|| node.child_by_field_name("pattern"));
                let is_destructuring = name_child
                    .map(|nc| {
                        matches!(
                            nc.kind(),
                            "object_pattern" | "array_pattern" | "tuple_pattern" | "struct_pattern"
                        )
                    })
                    .unwrap_or(false);
                if !is_destructuring {
                    if let Some(v) = node.child_by_field_name("value") {
                        values.push(v);
                    }
                }
            }
        }

        for v in values {
            self.normalize_fn_ref_value(v, from, 0);
        }
    }

    fn normalize_fn_ref_value(&mut self, v: Node<'t>, from: u32, depth: u32) {
        stack_guard!();
        if depth > 4 {
            return;
        }
        match v.kind() {
            "simple_identifier" => {
                let name = self.text(v);
                self.push_fn_ref_cand(from, name, v);
            }
            "value_argument" => {
                // Layer with field 'value' + the label-forward skip (the
                // Alamofire A/B finding): label text == value text → dropped.
                let label = v.child_by_field_name("name");
                let value = v.child_by_field_name("value").or_else(|| {
                    if v.named_child_count() > 0 {
                        v.named_child(v.named_child_count() - 1)
                    } else {
                        None
                    }
                });
                if let (Some(l), Some(val)) = (label, value) {
                    if util::js_trim(self.text(l)) == util::js_trim(self.text(val)) {
                        return;
                    }
                }
                if let Some(inner) = v.child_by_field_name("value") {
                    self.normalize_fn_ref_value(inner, from, depth + 1);
                }
            }
            "selector_expression" => {
                // `#selector(fire)` → fire; dotted → rightmost
                // simple_identifier (incl. the `_` quirk); else trimmed text.
                let Some(inner) = v.named_child(0) else { return };
                if matches!(inner.kind(), "identifier" | "simple_identifier") {
                    let name = self.text(inner);
                    self.push_fn_ref_cand(from, name, inner);
                    return;
                }
                if let Some(last) = last_simple_identifier(v) {
                    let name = self.text(last);
                    self.push_fn_ref_cand(from, name, last);
                    return;
                }
                let name = util::js_trim(self.text(inner)).to_string();
                self.push_fn_ref_cand(from, &name, inner);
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
        // Halts at functionTypes (function_declaration) + the fixed list —
        // lambda_literal IS in it (closures halt the scan).
        if depth > 0
            && matches!(
                node.kind(),
                "function_declaration" | "arrow_function" | "function_expression" | "lambda_literal"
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

    // --- value references -------------------------------------------------------------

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

        // Shadow prune — TWO cases resolve for swift: property_declaration
        // (firstSimpleIdentifier over the name/binding pattern; guard-let/
        // if-let bindings have no property_declaration → never prune) AND the
        // shared `assignment` case — a declared-then-assigned `let X: T`
        // followed by `X = …` branches counts one bump per assignment (the
        // directly_assignable_expression's simple_identifier child), pruning
        // X exactly as the wasm arm does (caught by the swift-nio sweep).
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
                            if matches!(c.kind(), "identifier" | "simple_identifier") {
                                let nm = self.text(c);
                                if targets.contains_key(nm) {
                                    *decl_counts.entry(nm).or_insert(0) += 1;
                                }
                            }
                        }
                    }
                }
            }
            if n.kind() == "property_declaration" {
                let vd = (0..n.named_child_count())
                    .filter_map(|i| n.named_child(i))
                    .find(|c| c.kind() == "variable_declaration"); // kotlin shape — None for swift
                let id = match vd {
                    Some(vd) => (0..vd.named_child_count())
                        .filter_map(|i| vd.named_child(i))
                        .find(|c| c.kind() == "simple_identifier"),
                    None => first_simple_identifier(n.child_by_field_name("name").or_else(|| {
                        (0..n.named_child_count())
                            .filter_map(|i| n.named_child(i))
                            .find(|c| matches!(c.kind(), "value_binding_pattern" | "pattern"))
                    })),
                };
                if let Some(id) = id {
                    if matches!(id.kind(), "identifier" | "simple_identifier") {
                        let nm = self.text(id);
                        if targets.contains_key(nm) {
                            *decl_counts.entry(nm).or_insert(0) += 1;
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
            let mut stack: Vec<Node> = vec![scope.node];
            // flushValueRefs takes in the scope node's next named sibling when
            // it is a `function_body` or a `block` (Dart's and Pascal's
            // bodies), pushed last, walked first. tree-sitter is asked only
            // of a tree with an error: on a clean Swift tree no scope node
            // (a function_declaration, property_declaration or
            // protocol_property_declaration) is ever followed by one. The
            // grammar has no `block` node (its `_block` is hidden), and a
            // `function_body` is the last child of a function, `init`,
            // `deinit` or protocol function declaration, after the parts of
            // its own head (name, parameters, `throws`, return type, `where`
            // clause), never after a declaration; and over the 3,780 clean
            // Swift files of seven projects, the reference's parser gives no
            // node of a scope's kind a `function_body` or `block` for its next
            // named sibling (nor in their 636 files with an error).
            if self.tree_has_error {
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
                if matches!(n.kind(), "identifier" | "constant" | "name" | "simple_identifier") {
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
                for c in n.named_children(&mut n.walk()) {
                    stack.push(c);
                }
            }
        }
    }
}

/// The shared decorator-name normalization: strip `<...` from the first `<`
/// (index > 0), keep the segment after the last `.`/`::`, strip ONE leading
/// `:` or `.`, trim (JavaScript's `trim()`).
fn strip_generic_and_qualifier(raw: &str) -> String {
    let mut name = raw.to_string();
    if let Some(lt) = name.find('<') {
        if lt > 0 {
            name.truncate(lt);
        }
    }
    let last_dot = name
        .rfind('.')
        .map(|i| i as isize)
        .unwrap_or(-1)
        .max(name.rfind("::").map(|i| i as isize).unwrap_or(-1));
    if last_dot >= 0 {
        name = name[(last_dot as usize + 1)..].to_string();
        if name.starts_with(':') || name.starts_with('.') {
            name.remove(0);
        }
    }
    util::js_trim(&name).to_string()
}

fn opt_str(arena: &mut Arena, s: Option<&str>) -> StrRef {
    match s {
        Some(s) => arena.put(s),
        None => NONE_STR,
    }
}

#[test]
fn tuple_chain_defers_before_emitting_over_budget_names() {
    let source = format!("let (_, _) = Factory{}\n", ".a()".repeat(24));
    let full = extract("tuple.swift", &source).unwrap();
    assert_eq!(full.refs.len(), 24 * crate::buffers::REF_ROW_SIZE);

    // One byte short. Catch the limit while caching the chain, before
    // Arena::put would first see the names during emission.
    let mut emitted = None;
    let result = crate::stack::run_guarded_with_arena_budget(full.arena.len() - 1, || {
        let out = extract("tuple.swift", &source)?;
        emitted = Some(out.refs.len());
        Ok(())
    });
    assert!(result.unwrap_err().starts_with("defer: the walk passed its arena budget"));
    assert_eq!(emitted, Some(0));
}
