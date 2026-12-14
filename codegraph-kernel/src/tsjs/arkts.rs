//! ArkTS (`.ets`, HarmonyOS / OpenHarmony) — the dialect of the TS/JS walker.
//!
//! The reference treats ArkTS as TypeScript plus three things
//! (src/extraction/languages/arkts.ts): `struct_declaration` is a struct
//! (`structTypes`), the build() DSL's `arkui_component_expression` and
//! `leading_dot_expression` are call sites (`callTypes`, with the ArkTS
//! branch of `extractCall`), and four declaration kinds carry their decorator
//! names (`extractModifiers`). Everywhere else the walker's `is_ts()` paths
//! apply, minus the language sets ArkTS is not in (TS_JS_CHAIN_LANGUAGES, the
//! JS-family name rules, the fn-ref specs): those are early returns on
//! `Variant::Arkts` where they are tested. See
//! docs/design/arkts-kernel-port-checklist.md for the table of them.
//!
//! The reference reads a node's previous siblings, its parent chain and its
//! parent's next sibling (web-tree-sitter keeps those links). Native
//! tree-sitter finds each by searching down from the root, so a file of many
//! declarations would cost the square of its size: `ArktsTree::read` records
//! what those reads answer in one pass over the tree with one cursor.

use super::{body_of, is_literal_receiver, Extra, Scope, Walker};
use crate::chain_text::chain_text;
use crate::buffers::{StrRef, NONE_STR};
use std::collections::{HashMap, HashSet};
use crate::tree::Node;

/// arkts.ts DECORATED_MEMBER_TYPES: the node kinds `extractModifiers` reads.
fn is_decorated_member_type(kind: &str) -> bool {
    matches!(kind, "struct_declaration" | "public_field_definition" | "method_definition" | "function_declaration")
}

/// `/^on[A-Z]/` — an event attribute (`onClick`), whose `this.handler`
/// arguments are bound methods.
fn is_event_attribute(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() > 2 && bytes[0] == b'o' && bytes[1] == b'n' && bytes[2].is_ascii_uppercase()
}

/// JS `\s`: Rust's `char::is_whitespace` minus U+0085, plus U+FEFF.
fn is_js_space(c: char) -> bool {
    c == '\u{FEFF}' || (c != '\u{0085}' && c.is_whitespace())
}

/// extractCall's parenthesized-callee normalization,
/// `/^\(\s*\*?\s*([A-Za-z_][\w.]*)\s*\)$/` with JS semantics: `\s` is JS
/// whitespace and `\w` is ASCII (`(fooé)` is left alone). textutil's
/// `paren_conversion` is the same pattern with the regex crate's Unicode
/// classes, which the TS/JS walker never reaches with such a name.
fn paren_conversion_js(callee: &str) -> Option<&str> {
    let inner = callee.strip_prefix('(')?.strip_suffix(')')?;
    let mut rest = inner.trim_start_matches(is_js_space);
    if let Some(after) = rest.strip_prefix('*') {
        rest = after.trim_start_matches(is_js_space);
    }
    let first = rest.bytes().next()?;
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return None;
    }
    let len = rest
        .bytes()
        .position(|b| !(b.is_ascii_alphanumeric() || b == b'_' || b == b'.'))
        .unwrap_or(rest.len());
    let (name, tail) = rest.split_at(len);
    tail.trim_start_matches(is_js_space).is_empty().then_some(name)
}

/// What the reference reads of a node's surroundings, for every node of an
/// ArkTS file that needs it.
pub(super) struct ArktsTree<'t> {
    /// A node → the `decorator` named siblings right before it, in source
    /// order (`previousNamedSibling` walked back to the first non-decorator).
    /// Only nodes that have such a run.
    decorator_runs: HashMap<usize, Vec<Node<'t>>>,
    /// The `call_expression`s whose parent chain, read up through
    /// `member_expression` and `call_expression` only, reaches a
    /// `leading_dot_expression` (extractCall's detached-chain test).
    chain_calls: HashSet<usize>,
    /// An `on…` leading-dot attribute → its parent's next named sibling (the
    /// statement holding its parenthesized arguments).
    next_statements: HashMap<usize, Node<'t>>,
    /// Whether the file writes an `@` at all: with none, no node has a
    /// decorator child to read.
    any_decorator: bool,
}

/// One level of the pass: the node whose children are being read.
struct Level {
    /// Where this level's run of decorators starts in the shared run.
    run_start: usize,
    /// Whether this node's children sit in a leading-dot chain.
    children_in_chain: bool,
}

impl<'t> ArktsTree<'t> {
    /// One depth-first pass with one cursor, linear in the tree.
    pub(super) fn read(root: Node<'t>, src: &str) -> Self {
        let mut tree = ArktsTree {
            decorator_runs: HashMap::new(),
            chain_calls: HashSet::new(),
            next_statements: HashMap::new(),
            any_decorator: src.contains('@'),
        };
        // Every decorator is written with an `@`, and the build() DSL, the only
        // place a leading-dot expression can be, is the body of an
        // `@`-decorated function or method or of a struct's `build` /
        // `pageTransition` (the grammar's `_arkui_*` rules). A file with
        // neither has nothing to record, and is spared the pass.
        if !tree.any_decorator && !src.contains("struct") {
            return tree;
        }
        // Kinds compared by id: the pass reads every node of the file. An
        // alias (`member_expression` for the DSL's member kinds) reports the
        // public id its name has, which is what the lookup by name returns.
        let language = root.language();
        let id = |name: &str| language.id_for_node_kind(name, true);
        let (decorator, call, member, leading_dot) =
            (id("decorator"), id("call_expression"), id("member_expression"), id("leading_dot_expression"));
        let mut cursor = root.walk();
        let mut levels: Vec<Level> = Vec::new();
        // The decorators seen in a row at each open level, outermost first.
        let mut run: Vec<Node<'t>> = Vec::new();
        // Leading dots waiting for their parent's next named sibling: (the
        // parent's depth, the dot), deepest last.
        let mut waiting: Vec<(usize, Node<'t>)> = Vec::new();
        loop {
            let node = cursor.node();
            let kind = node.kind_id();
            let depth = levels.len();
            let in_chain = levels.last().is_some_and(|level| level.children_in_chain);
            if node.is_named() {
                // The next named sibling of the parents waiting at this depth.
                while let Some(&(at, dot)) = waiting.last() {
                    if at != depth {
                        break;
                    }
                    tree.next_statements.insert(dot.id(), node);
                    waiting.pop();
                }
                if let Some(level) = levels.last() {
                    if kind == decorator {
                        run.push(node);
                    } else {
                        if run.len() > level.run_start {
                            tree.decorator_runs.insert(node.id(), run[level.run_start..].to_vec());
                        }
                        run.truncate(level.run_start);
                    }
                }
                if kind == call && in_chain {
                    tree.chain_calls.insert(node.id());
                }
                if kind == leading_dot && depth > 0 {
                    if let Some(name) = single_identifier(node) {
                        if is_event_attribute(&src[name.byte_range()]) {
                            waiting.push((depth - 1, node));
                        }
                    }
                }
            }
            if cursor.goto_first_child() {
                levels.push(Level {
                    run_start: run.len(),
                    children_in_chain: kind == leading_dot || (in_chain && (kind == member || kind == call)),
                });
                continue;
            }
            loop {
                if cursor.goto_next_sibling() {
                    break;
                }
                if !cursor.goto_parent() {
                    return tree;
                }
                if let Some(level) = levels.pop() {
                    run.truncate(level.run_start);
                }
                // The level below has no more siblings: its waiting dots have none.
                let ended = levels.len() + 1;
                while waiting.last().is_some_and(|&(at, _)| at >= ended) {
                    waiting.pop();
                }
            }
        }
    }

    /// The `decorator` siblings right before `node`, in source order.
    pub(super) fn decorators_before(&self, node: Node<'t>) -> &[Node<'t>] {
        self.decorator_runs.get(&node.id()).map_or(&[], Vec::as_slice)
    }
}

/// `node.namedChildCount === 1 ? node.namedChild(0) : null`, when an identifier.
fn single_identifier(node: Node<'_>) -> Option<Node<'_>> {
    if node.named_child_count() != 1 {
        return None;
    }
    node.named_child(0).filter(|only| only.kind() == "identifier")
}

impl<'t> Walker<'t> {
    // --- extractModifiers (collectDecoratorNames) ---------------------------------

    /// The `decorators` list ArkTS's extractModifiers puts on a node, NUL-joined:
    /// the names of the `decorator` siblings before it, then of its own
    /// `decorator` children, in source order. NONE for every other variant, an
    /// undecorated node, or a kind outside DECORATED_MEMBER_TYPES.
    pub(super) fn arkts_decorators(&mut self, node: Node<'t>) -> StrRef {
        let Some(tree) = self.arkts.as_ref() else { return NONE_STR };
        if !tree.any_decorator || !is_decorated_member_type(node.kind()) {
            return NONE_STR;
        }
        let src = self.src;
        let mut names: Vec<&str> = tree.decorators_before(node).iter().filter_map(|&dec| decorator_name(dec, src)).collect();
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            if child.kind() == "decorator" {
                if let Some(name) = decorator_name(child, src) {
                    names.push(name);
                }
            }
        }
        if names.is_empty() {
            return NONE_STR;
        }
        self.arena.put(&names.join("\0"))
    }

    // --- extractStruct (extractAggregate) -------------------------------------------

    /// `@Component struct X { … }`: a `struct` node, its inheritance, and its
    /// members visited as a class's are. No `extractDecoratorsFor` (its
    /// decorators are only the node's `decorators` list). Mirrors
    /// TreeSitterExtractor.extractAggregate for ArkTS.
    pub(super) fn extract_struct(&mut self, node: Node<'t>) {
        // resolveBody (TypeScript's: fields only) ?? the `body` field; a struct
        // without one is no definition.
        let Some(body) = body_of(node) else { return };
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(node, self.src),
            visibility: self.visibility_of(node),
            is_exported: Some(self.is_exported(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node("struct", &name, node, extra) else {
            return;
        };
        self.extract_inheritance(node, row);
        self.stack.push(Scope { row, kind: "struct", name });
        let mut cursor = body.walk();
        for member in body.named_children(&mut cursor) {
            self.visit_node(member);
        }
        self.stack.pop();
    }

    // --- extractCall: the ArkTS branch and the generic path ---------------------------

    /// extractCall for ArkTS: the build()-DSL shapes, whose attributes are
    /// emitted dot-prefixed (`.width`) so they resolve only to `@Extend` /
    /// `@Styles` / `@Builder` helpers, and `.onXxx(this.handler)` bindings;
    /// then, for a call that is none of them, the generic path with none of
    /// the TS/JS chain rules.
    pub(super) fn extract_arkts_call(&mut self, node: Node<'t>) {
        match node.kind() {
            // Shape 1: `Column({…}) { … }.width(…)`, one node with repeated
            // `property:` / `arguments:` field pairs.
            "arkui_component_expression" => {
                if let Some(component) = node.child_by_field_name("function").filter(|f| f.kind() == "identifier") {
                    let name = self.text(component);
                    self.push_call_ref(name, node);
                }
                // An event attribute's handlers are in the first `arguments`
                // after its name and before the next attribute's.
                let mut event = false;
                let mut cursor = node.walk();
                for child in node.children(&mut cursor) {
                    match child.kind() {
                        "property_identifier" => {
                            self.emit_attribute(child);
                            event = is_event_attribute(self.text(child));
                        }
                        "arguments" if event => {
                            self.emit_this_handlers(Some(child));
                            event = false;
                        }
                        _ => {}
                    }
                }
            }
            // Shape 3: a detached chain link, `.attr` on its own with its
            // arguments in the next statement.
            "leading_dot_expression" => {
                if let Some(name) = single_identifier(node) {
                    self.emit_attribute(name);
                    if is_event_attribute(self.text(name)) {
                        let paren = self
                            .arkts
                            .as_ref()
                            .and_then(|tree| tree.next_statements.get(&node.id()).copied())
                            .and_then(|statement| statement.named_child(0))
                            .filter(|first| first.kind() == "parenthesized_expression");
                        if paren.is_some() {
                            self.emit_this_handlers(paren);
                        }
                    }
                }
            }
            _ => {
                if node.kind() == "call_expression" && self.extract_attribute_call(node) {
                    return;
                }
                self.extract_generic_call(node);
            }
        }
    }

    /// Shape 2: `Image(x).width(10)` (a member call on a call or component
    /// result, or the DSL's own member kind), and the innermost link of a
    /// detached chain, `.alignItems(x).layoutWeight(1)`, whose callee is a
    /// bare identifier. True when the call was one of them.
    fn extract_attribute_call(&mut self, node: Node<'t>) -> bool {
        let Some(function) = node.child_by_field_name("function") else { return false };
        let function_kind = function.kind();
        if matches!(function_kind, "member_expression" | "arkui_dsl_decorator_member_expression") {
            let object = function.child_by_field_name("object");
            if let Some(property) = function.child_by_field_name("property") {
                let on_result = function_kind == "arkui_dsl_decorator_member_expression"
                    || object.is_some_and(|o| matches!(o.kind(), "call_expression" | "arkui_component_expression"));
                if on_result {
                    self.emit_attribute(property);
                    if is_event_attribute(self.text(property)) {
                        self.emit_this_handlers(node.child_by_field_name("arguments"));
                    }
                    return true;
                }
            }
        }
        if function_kind == "identifier" && self.arkts.as_ref().is_some_and(|tree| tree.chain_calls.contains(&node.id())) {
            self.emit_attribute(function);
            if is_event_attribute(self.text(function)) {
                self.emit_this_handlers(node.child_by_field_name("arguments"));
            }
            return true;
        }
        false
    }

    /// emitAttr: `'.' + name`, a `calls` ref at the name.
    fn emit_attribute(&mut self, name_node: Node<'t>) {
        let name = self.text(name_node);
        if name.is_empty() {
            return;
        }
        let dotted = format!(".{name}");
        self.push_call_ref(&dotted, name_node);
    }

    /// emitThisHandlers: a `calls` ref to `handler` for each `this.handler`
    /// among the arguments, at the member expression.
    fn emit_this_handlers(&mut self, args: Option<Node<'t>>) {
        let Some(args) = args else { return };
        let mut cursor = args.walk();
        for arg in args.named_children(&mut cursor) {
            if arg.kind() != "member_expression" {
                continue;
            }
            let object = arg.child_by_field_name("object");
            let property = arg.child_by_field_name("property");
            if let (Some(object), Some(property)) = (object, property) {
                if object.kind() == "this" {
                    let name = self.text(property);
                    self.push_call_ref(name, arg);
                }
            }
        }
    }

    /// extractCall's generic tail as ArkTS reaches it: the callee peeled of
    /// `await` and prefix operators; a member callee's receiver taken as
    /// written (no receiver peel); `recv.method` for an identifier receiver,
    /// the bare method for any other; any other callee its whole text; then
    /// the parenthesized-callee pattern.
    fn extract_generic_call(&mut self, node: Node<'t>) {
        let Some(raw) = node.child_by_field_name("function").or_else(|| node.named_child(0)) else { return };
        let func = peel_prefixed_callee(raw);
        let at = if func.id() != raw.id() { func } else { node };
        let mut callee = String::new();
        if matches!(func.kind(), "member_expression" | "attribute" | "selector_expression" | "navigation_expression" | "field_expression") {
            let property = func
                .child_by_field_name("property")
                .or_else(|| func.child_by_field_name("field"))
                .or_else(|| func.named_child(1));
            if let Some(property) = property {
                let method = self.text(property);
                let receiver = func
                    .child_by_field_name("object")
                    .or_else(|| func.child_by_field_name("operand"))
                    .or_else(|| func.child_by_field_name("argument"))
                    .or_else(|| func.named_child(0));
                // A literal receiver calls a builtin: no reference (#1230).
                if receiver.is_some_and(|r| is_literal_receiver(r.kind())) {
                    return;
                }
                let named = receiver.filter(|r| matches!(r.kind(), "identifier" | "simple_identifier" | "field_identifier"));
                callee = match named {
                    Some(r) => {
                        let receiver_name = self.text(r);
                        if matches!(receiver_name, "self" | "this" | "cls" | "super") {
                            method.to_string()
                        } else {
                            format!("{receiver_name}.{method}")
                        }
                    }
                    None => method.to_string(),
                };
            }
        } else {
            // A scoped callee (not in this grammar) and any other: its text.
            callee = chain_text(func, self.src).into_owned();
        }
        if let Some(inner) = paren_conversion_js(&callee) {
            callee = inner.to_string();
        }
        if !callee.is_empty() {
            self.push_call_ref(&callee, at);
        }
    }
}

/// peelTsPrefixedCallee (tree-sitter.ts): `await f<T>(x)` and a prefix
/// operator over a generic call parse with the operator in the callee; the
/// call is to what it wraps, a comment after an `await` skipped. The same walk
/// as extractors.rs `peel_await_callee`, which ArkTS reaches as TypeScript does.
fn peel_prefixed_callee(node: Node<'_>) -> Node<'_> {
    let mut cur = node;
    loop {
        let inner = match cur.kind() {
            "unary_expression" => cur.child_by_field_name("argument"),
            "await_expression" => {
                let mut cursor = cur.walk();
                let found = cur.named_children(&mut cursor).find(|c| c.kind() != "comment");
                found
            }
            _ => break,
        };
        let Some(inner) = inner else { break };
        cur = inner;
    }
    cur
}

/// collectDecoratorNames' nameOf: the decorator's first named child that is
/// an identifier, or a call whose callee is one (`@StorageLink('theme')`),
/// and then `if (n)`: an empty name (a zero-width MISSING identifier) is
/// none. The first identifier ends the search, empty or not.
fn decorator_name<'t>(decorator: Node<'_>, src: &'t str) -> Option<&'t str> {
    let mut cursor = decorator.walk();
    for child in decorator.named_children(&mut cursor) {
        match child.kind() {
            "identifier" => return Some(&src[child.byte_range()]).filter(|n| !n.is_empty()),
            "call_expression" => {
                if let Some(function) = child.child_by_field_name("function").filter(|f| f.kind() == "identifier") {
                    return Some(&src[function.byte_range()]).filter(|n| !n.is_empty());
                }
            }
            _ => {}
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paren_conversion_follows_js() {
        assert_eq!(paren_conversion_js("(helper)"), Some("helper"));
        assert_eq!(paren_conversion_js("( * a.b_c )"), Some("a.b_c"));
        assert_eq!(paren_conversion_js("(\u{FEFF}x\u{3000})"), Some("x"));
        // JS `\w` is ASCII and `\s` leaves out U+0085.
        assert_eq!(paren_conversion_js("(fooé)"), None);
        assert_eq!(paren_conversion_js("(\u{0085}x)"), None);
        assert_eq!(paren_conversion_js("(0, helper)"), None);
        assert_eq!(paren_conversion_js("(helper as any)"), None);
        assert_eq!(paren_conversion_js("()"), None);
        assert_eq!(paren_conversion_js("(1x)"), None);
        assert_eq!(paren_conversion_js("(**x)"), None);
    }

    #[test]
    fn event_attributes() {
        assert!(is_event_attribute("onClick"));
        assert!(!is_event_attribute("on"));
        assert!(!is_event_attribute("once"));
        assert!(!is_event_attribute("onclick"));
        assert!(!is_event_attribute("Onclick"));
    }
}
