//! GDScript extraction — a faithful Rust port of the GDScript paths of
//! `TreeSitterExtractor` (src/extraction/tree-sitter.ts) plus
//! languages/gdscript.ts.
//!
//! Same porting contract as the other walkers: behavior parity, bug-for-bug,
//! nodes, edges and references in the reference's emission order.
//!
//! What runs for GDScript in the reference, and so here:
//!
//! - the declaration walk (`dispatchNode`): the `visitNode` hook first, which
//!   claims `source` (the script's own class, named by `class_name` or the
//!   file), `class_definition`, `class_name_statement`, `extends_statement`,
//!   `signal_statement` / `variable_statement` / `const_statement`,
//!   `enum_definition` and the three expressions (`get_node`, `call`,
//!   `attribute`, whose children it walks again through this walk). Of the
//!   generic ladder only `function_definition` and `constructor_definition`
//!   (`func _init()`, named `_init` by `resolveName`) are live
//!   (`functionTypes` and `methodTypes`): a method inside a class-like scope,
//!   a function elsewhere, its parameter defaults walked as its body
//!   (`visitParameterDefaults`). Every other node's named children are
//!   walked. Every other ladder row tests an empty list, an absent hook or a
//!   kind this grammar lacks.
//! - the body walk (`visitFunctionBody`): `visitBodyNode` (the same three
//!   expressions) first, then a named `function_definition` or a
//!   `constructor_definition` is a function of its own (`extractFunction`)
//!   and a `class_definition` a class of its own (the generic
//!   `extractClass`, whose members go back to the declaration walk); every other node's named children are walked. The grammar lets a
//!   body hold any statement a script holds, so both are reachable on a clean
//!   tree.
//! - docstrings from the comments before a declaration, stepping over
//!   `annotation` siblings (`docstringStepOverTypes`); `decorates` references
//!   from `annotation` siblings before a function or a body class
//!   (`extractDecoratorsFor`, nearest first); `isStatic` from a
//!   `static_keyword` child; the signature `(params) -> ret`.
//!
//! Dead for GDScript by language gate, and so absent: value references
//! (`VALUE_REF_LANGS`), function-as-value capture (no `FN_REF_SPECS` entry),
//! static member reads, type annotations, CommonJS requires, instantiation
//! kinds, preParse, a package, a file docstring.
//!
//! Positions in UTF-16 code units. A tree with an error is read here too
//! (policy `All` in `tree::policy_for`: tree-sitter-gdscript's scanner asks
//! the platform nothing, so the UTF-16 tree `tree::parse` hands back is the
//! reference's own). Every child the walks read has the reference's
//! fallback (an empty name is no node, `extractName`'s identifier fallback,
//! a missing field is absent), an `ERROR` node is walked as any node no hook
//! claims, and the reference's parse warning is added when no symbol
//! survived (docs/design/kernel-error-trees.md, GDScript's section).
//!
//! One structural difference, behavior-neutral: the reference's receiver
//! typing (`bindingOf`, `narrowedType`, `isReassigned`, `enclosingClass`)
//! climbs `.parent` from any node of the file, which native tree-sitter
//! answers by descending from the root; the walker reads every node's parent
//! once, before the walk (`parents`), so a climb is a lookup per step.

use crate::buffers::{
    build_meta, edge_kind_index, node_kind_index, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow, RefRow,
    Tables, FLAG_IS_EXPORTED, FLAG_IS_STATIC, FUNCTION_REF_CODE, NONE, NONE_STR,
};
use crate::docstring::preceding_docstring_stepping_over;
use crate::ids;
use crate::textutil::{self as util, js_trim};
use crate::tree::{Node, Parser};
use std::cell::{Cell, OnceCell, RefCell};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

/// `docstringStepOverTypes` (gdscript.ts).
const DOCSTRING_STEP_OVER: &[&str] = &["annotation"];

/// `MAX_CHAIN_LINKS` (gdscript.ts): a chain longer than this, in links after
/// its head, is left without a receiver.
const MAX_CHAIN_LINKS: usize = 3;

/// `GDSCRIPT_BUILTIN_CALLS` (gdscript.ts): what a bare call of these names
/// runs whatever the class declares: Godot 4's Variant types, the
/// `@GlobalScope` utility functions and the `@GDScript` functions.
const GDSCRIPT_BUILTIN_CALLS: &[&str] = &[
    // Variant types.
    "bool", "int", "float", "String", "StringName", "NodePath", "RID", "Object", "Callable", "Signal",
    "Dictionary", "Array", "Vector2", "Vector2i", "Vector3", "Vector3i", "Vector4", "Vector4i", "Rect2",
    "Rect2i", "Transform2D", "Transform3D", "Basis", "Quaternion", "AABB", "Plane", "Projection", "Color",
    "PackedByteArray", "PackedInt32Array", "PackedInt64Array", "PackedFloat32Array", "PackedFloat64Array",
    "PackedStringArray", "PackedVector2Array", "PackedVector3Array", "PackedVector4Array", "PackedColorArray",
    // @GlobalScope.
    "abs", "absf", "absi", "acos", "acosh", "angle_difference", "asin", "asinh", "atan", "atan2", "atanh",
    "bezier_derivative", "bezier_interpolate", "bytes_to_var", "bytes_to_var_with_objects", "ceil", "ceilf",
    "ceili", "clamp", "clampf", "clampi", "cos", "cosh", "cubic_interpolate", "cubic_interpolate_angle",
    "cubic_interpolate_angle_in_time", "cubic_interpolate_in_time", "db_to_linear", "deg_to_rad", "ease",
    "error_string", "exp", "floor", "floorf", "floori", "fmod", "fposmod", "hash", "instance_from_id",
    "inverse_lerp", "is_equal_approx", "is_finite", "is_inf", "is_instance_id_valid", "is_instance_valid",
    "is_nan", "is_same", "is_zero_approx", "lerp", "lerp_angle", "lerpf", "linear_to_db", "log", "max", "maxf",
    "maxi", "min", "minf", "mini", "move_toward", "nearest_po2", "pingpong", "posmod", "pow", "print",
    "print_rich", "print_verbose", "printerr", "printraw", "prints", "printt", "push_error", "push_warning",
    "rad_to_deg", "rand_from_seed", "randf", "randf_range", "randfn", "randi", "randi_range", "randomize",
    "remap", "rid_allocate_id", "rid_from_int64", "rotate_toward", "round", "roundf", "roundi", "seed", "sign",
    "signf", "signi", "sin", "sinh", "smoothstep", "snapped", "snappedf", "snappedi", "sqrt", "step_decimals",
    "str", "str_to_var", "tan", "tanh", "type_convert", "type_string", "typeof", "var_to_bytes",
    "var_to_bytes_with_objects", "var_to_str", "weakref", "wrap", "wrapf", "wrapi",
    // @GDScript.
    "Color8", "assert", "char", "convert", "dict_to_inst", "get_stack", "inst_to_dict", "is_instance_of", "len",
    "load", "ord", "preload", "print_debug", "print_stack", "range", "type_exists",
];

fn is_builtin_call(name: &str) -> bool {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| GDSCRIPT_BUILTIN_CALLS.iter().copied().collect()).contains(name)
}

/// `LEAVING_STATEMENTS` (gdscript.ts): what the `if` before a narrowed read
/// ends its branch with.
const LEAVING_STATEMENTS: &[&str] = &["return_statement", "break_statement", "continue_statement"];

/// Why a text defers: `namedCall`'s `/^[\p{L}_][\p{L}\p{N}_]*$/u` on a
/// character this kernel can't class as the running Node does.
const DEFER_NAMED_CALL: &str = "defer: named-call-character: a call's string names a method with a character \
     outside ASCII the kernel's Unicode tables can't class — wasm is canonical";
/// Why a text defers: a NUL in a decorator, which the NUL-joined list can't hold.
const DEFER_NUL_DECORATOR: &str =
    "defer: nul-decorator: a NUL in a decorator, which the NUL-joined list can't hold — wasm is canonical";

struct Scope {
    row: u32,
    kind: &'static str,
    name: String,
}

/// The extras a node is created with (`createNode`'s `extra`). Absent fields
/// are the reference's `undefined`.
#[derive(Default)]
struct Extra {
    docstring: Option<String>,
    signature: Option<String>,
    decorators: Vec<String>,
    return_type: Option<String>,
    is_exported: Option<bool>,
    is_static: Option<bool>,
}

pub struct Walker<'t> {
    src: &'t str,
    file_path: &'t str,
    line_starts: util::LineStarts,
    arena: Arena,
    node_id_allocator: ids::NodeIdAllocator,
    tables: Tables,
    /// The reference's `nodeStack`: the file node first.
    stack: Vec<Scope>,
    /// The tree's root, where `assignmentsTo` starts.
    root: Node<'t>,
    /// Every node's parent, by node id (see module doc).
    parents: HashMap<usize, Node<'t>>,
    /// `typingBindings`: bindings whose type is being worked out.
    typing: RefCell<HashSet<usize>>,
    /// `assignmentsByTree`: every assignment of the file, by the name it assigns.
    assignments: OnceCell<HashMap<&'t str, Vec<Node<'t>>>>,
    /// Set when the walk met what only the reference reads (`DEFER_*`).
    defer: Cell<Option<&'static str>>,
}

pub fn extract(file_path: &str, source: &str) -> Result<EmitOut, String> {
    let grammar = crate::langs::grammar_for("gdscript").ok_or("no gdscript grammar")?;
    let t0 = std::time::Instant::now();
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language(gdscript) failed: {e}"))?;
    let tree = crate::tree::parse(&mut parser, source, "gdscript")?;

    let mut w = Walker {
        src: source,
        file_path,
        line_starts: util::line_starts(source),
        arena: Arena::default(),
        node_id_allocator: ids::NodeIdAllocator::default(),
        tables: Tables::default(),
        stack: Vec::new(),
        root: tree.root_node(),
        parents: parents_of(tree.root_node()),
        typing: RefCell::default(),
        assignments: OnceCell::new(),
        defer: Cell::new(None),
    };

    // File node (TreeSitterExtractor.extract) — no getBodyDocstring, so
    // isExported:false is its only extra.
    let line_count = source.bytes().filter(|b| *b == b'\n').count() as u32 + 1;
    let base_name = file_path.rsplit(['/', '\\']).next().unwrap_or(file_path);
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
    w.stack.push(Scope { row: 0, kind: "file", name: base_name.to_string() });

    w.visit(tree.root_node());
    w.stack.pop();
    if let Some(reason) = w.defer.get() {
        return Err(reason.to_string());
    }

    // A tree with an error that gave no symbol carries the reference's parse
    // warning. Every node but the file node is a symbol; the script's class
    // is one, so this needs a path that names it with nothing (`/`).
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

// --- text helpers (gdscript.ts) --------------------------------------------

/// `stringValue`'s pattern `/^[&^]?(["'])([^\r\n\\]*?)\1$/` on a literal
/// node's text: an optional `&` or `^`, a quote, then anything but a line
/// break or a backslash up to the same quote at the very end. The lazy body
/// still has to reach the end, so it may hold the quote itself.
fn literal_body(text: &str) -> Option<&str> {
    let s = text.strip_prefix(['&', '^']).unwrap_or(text);
    let b = s.as_bytes();
    if b.len() < 2 {
        return None;
    }
    let q = b[0];
    if (q != b'"' && q != b'\'') || b[b.len() - 1] != q {
        return None;
    }
    let body = &s[1..s.len() - 1];
    if body.contains(['\r', '\n', '\\']) {
        return None;
    }
    Some(body)
}

/// A JavaScript regex `.`'s exclusions: the line terminators.
fn is_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `text.replace(/^(["'])(.*?)\1/, '$2')`: a leading quoted run (to the first
/// same quote, no line terminator inside) loses its quotes.
fn unquote_leading(text: &str) -> String {
    let Some(q) = text.chars().next().filter(|c| *c == '"' || *c == '\'') else {
        return text.to_string();
    };
    for (i, c) in text[1..].char_indices() {
        if c == q {
            return format!("{}{}", &text[1..1 + i], &text[2 + i..]);
        }
        if is_line_terminator(c) {
            break;
        }
    }
    text.to_string()
}

/// `/\bCONNECT_/.test(text)`.
fn has_connect_flag(text: &str) -> bool {
    let b = text.as_bytes();
    let is_word = |c: u8| c.is_ascii_alphanumeric() || c == b'_';
    text.match_indices("CONNECT_").any(|(i, _)| i == 0 || !is_word(b[i - 1]))
}

/// `text.split(/\r?\n/)[0]`.
fn first_line(text: &str) -> &str {
    match text.find('\n') {
        Some(i) => {
            let line = &text[..i];
            line.strip_suffix('\r').unwrap_or(line)
        }
        None => text,
    }
}

/// `path.posix.basename(p, path.posix.extname(p))`.
fn script_name(file_path: &str) -> &str {
    // Trailing slashes are not part of the last segment.
    let trimmed = file_path.trim_end_matches('/');
    let base = trimmed.rsplit('/').next().unwrap_or(trimmed);
    // extname: from the last `.` of the base, unless that `.` starts it (`..` has none).
    let ext_at = match base.rfind('.') {
        Some(i) if i > 0 && base != ".." => i,
        _ => return base,
    };
    // basename(p, ext) keeps a base that is the extension alone (excluded above).
    &base[..ext_at]
}

/// Every node's parent, by node id: `.parent` as a lookup.
fn parents_of(root: Node) -> HashMap<usize, Node> {
    let mut parents = HashMap::new();
    let mut pending = vec![root];
    while let Some(node) = pending.pop() {
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            parents.insert(child.id(), node);
            pending.push(child);
        }
    }
    parents
}

/// `/^[\p{L}_][\p{L}\p{N}_]*$/u` (namedCall). `\p{L}` is read from the running
/// Node's Unicode tables (`jsunicode`); `\p{N}` outside ASCII only as far as
/// they hold it (`Nd`). Err when a character can't be classed that way.
fn is_method_name(s: &str) -> Result<bool, ()> {
    let mut unsure = false;
    for (i, c) in s.chars().enumerate() {
        if c.is_ascii() {
            if !(c.is_ascii_alphabetic() || c == '_' || (i > 0 && c.is_ascii_digit())) {
                return Ok(false);
            }
            continue;
        }
        let Some(tables) = crate::jsunicode::runtime() else {
            unsure = true;
            continue;
        };
        if tables.in_property("L", c as u32) || (i > 0 && tables.in_property("Nd", c as u32)) {
            continue;
        }
        if i == 0 {
            return Ok(false);
        }
        // Neither a letter nor a decimal digit: `No` or `Nl` would still match, and the tables hold neither.
        unsure = true;
    }
    if unsure {
        Err(())
    } else {
        Ok(!s.is_empty())
    }
}

fn named_children(node: Node) -> Vec<Node> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor).collect()
}

/// `argumentsOf`: the `arguments` field's named children (comments included).
fn arguments_of(call: Node) -> Vec<Node> {
    call.child_by_field_name("arguments").map(named_children).unwrap_or_default()
}

fn is_class_like(kind: &str) -> bool {
    matches!(kind, "class" | "struct" | "union" | "interface" | "trait" | "enum" | "module" | "enum_member")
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
    fn top(&self) -> &Scope {
        self.stack.last().expect("the file node is always on the stack")
    }

    /// `stringValue`: a complete literal only. A StringName `&"x"` reads
    /// wherever a string does; a NodePath `^"x"` only where a node path is read.
    fn string_value(&self, node: Option<Node>) -> Option<&'t str> {
        self.literal_value(node, false)
    }

    /// `stringValue(node, ctx, nodePath)`.
    fn literal_value(&self, node: Option<Node>, node_path: bool) -> Option<&'t str> {
        let node = node?;
        let readable = match node.kind() {
            "string" | "string_name" => true,
            "node_path" => node_path,
            _ => false,
        };
        if !readable {
            return None;
        }
        literal_body(self.text(node))
    }

    // --- emission ------------------------------------------------------------

    fn push_ref(&mut self, from: u32, name: &str, kind: u8, at: Node) {
        let name_ref = self.arena.put(name);
        self.tables.push_ref(&RefRow {
            from_idx: from,
            kind,
            line: self.line_of(at),
            column: self.col_of(at),
            reference_name: name_ref,
            candidates: NONE_STR,
            from_id_str: NONE_STR,
        });
    }

    /// `addRef`: from the stack top, a non-empty name only.
    fn add_ref(&mut self, at: Node, name: &str, kind: &str) {
        if name.is_empty() {
            return;
        }
        let code = if kind == "function_ref" { FUNCTION_REF_CODE } else { edge_kind_index(kind).unwrap() };
        let from = self.top().row;
        self.push_ref(from, name, code, at);
    }

    /// `createNode` (tree-sitter.ts): the id, the qualified name from the
    /// stack, the contains edge from the stack top. No resolveBody hook, so a
    /// node ends where its syntax node does.
    fn create_node(&mut self, kind: &'static str, name: &str, node: Node<'t>, extra: Extra) -> Option<u32> {
        if name.is_empty() {
            return None;
        }
        let start_line = self.line_of(node);
        let column = self.col_of(node);
        let id = self.node_id_allocator.generate(self.file_path, kind, name, start_line, column);
        let mut qualified = String::new();
        for s in &self.stack {
            if s.kind != "file" {
                qualified.push_str(&s.name);
                qualified.push_str("::");
            }
        }
        qualified.push_str(name);

        let mut flags = BoolFlags::default();
        if let Some(e) = extra.is_exported {
            flags.set(FLAG_IS_EXPORTED, e);
        }
        if let Some(s) = extra.is_static {
            flags.set(FLAG_IS_STATIC, s);
        }
        let name_ref = self.arena.put(name);
        let qn_ref = self.arena.put(&qualified);
        let id_ref = self.arena.put(&id);
        let docstring = self.arena.put_opt(extra.docstring.as_deref());
        let signature = self.arena.put_opt(extra.signature.as_deref());
        if extra.decorators.iter().any(|d| d.contains('\0')) {
            self.defer.set(Some(DEFER_NUL_DECORATOR));
        }
        let decorators = self.arena.put_list(&extra.decorators);
        let return_type = self.arena.put_opt(extra.return_type.as_deref());
        let row = self.tables.push_node(&NodeRow {
            kind: node_kind_index(kind).unwrap(),
            visibility: 0,
            flags,
            start_line,
            end_line: node.end_position().row as u32 + 1,
            start_column: column,
            end_column: self.end_col_of(node),
            name: name_ref,
            qualified_name: qn_ref,
            id: id_ref,
            docstring,
            signature,
            decorators,
            type_parameters: NONE_STR,
            return_type,
            extra_json: NONE_STR,
        });
        let parent = self.top().row;
        self.tables.push_edge(&EdgeRow {
            source_idx: parent,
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

    fn push_scope(&mut self, row: u32, kind: &'static str, name: &str) {
        self.stack.push(Scope { row, kind, name: name.to_string() });
    }

    // --- the declaration walk (dispatchNode) ----------------------------------

    /// `visitNode` for a node whose ancestors are `self.path`.
    fn visit(&mut self, node: Node<'t>) {
        stack_guard!();
        if self.hook(node) {
            return;
        }
        if node.kind() == "function_definition" || node.kind() == "constructor_definition" {
            if is_class_like(self.top().kind) {
                self.extract_function_like(node, "method");
            } else {
                self.extract_function_like(node, "function");
            }
            return;
        }
        self.visit_children(node);
    }

    /// Each named child of `node` through the declaration walk.
    fn visit_children(&mut self, node: Node<'t>) {
        stack_guard!();
        for child in named_children(node) {
            self.visit(child);
        }
    }

    /// `ctx.visitNode(child)` for a child of `parent`.
    fn visit_child_of(&mut self, child: Node<'t>) {
        self.visit(child);
    }

    /// The `visitNode` hook (gdscript.ts). True when claimed.
    fn hook(&mut self, node: Node<'t>) -> bool {
        stack_guard!();
        match node.kind() {
            "source" => {
                self.hook_source(node);
                true
            }
            "class_definition" => {
                self.hook_class(node);
                true
            }
            "class_name_statement" => {
                // Godot 3 permits `class_name Player extends Node`.
                self.visit_children(node);
                true
            }
            "extends_statement" => {
                if let Some(base) = self.base_name(node) {
                    self.add_ref(node, &base, "extends");
                }
                true
            }
            "signal_statement" | "variable_statement" | "const_statement" => {
                self.hook_member(node);
                true
            }
            "enum_definition" => {
                self.hook_enum(node);
                true
            }
            _ => {
                if self.expression(node) {
                    self.visit_children(node);
                    true
                } else {
                    false
                }
            }
        }
    }

    /// A .gd file IS a class; `class_name` only registers its global name.
    fn hook_source(&mut self, node: Node<'t>) {
        let children = named_children(node);
        let declaration = children.iter().copied().find(|c| c.kind() == "class_name_statement");
        let name = declaration.and_then(|d| d.child_by_field_name("name"));
        let extends_clause = children
            .iter()
            .copied()
            .find(|c| c.kind() == "extends_statement")
            .or_else(|| declaration.and_then(|d| named_children(d).into_iter().find(|c| c.kind() == "extends_statement")));
        let class_name = match name {
            Some(n) => self.text(n),
            None => script_name(self.file_path),
        };
        let extra = Extra {
            is_exported: Some(name.is_some()),
            signature: extends_clause.map(|e| self.text(e).to_string()),
            ..Extra::default()
        };
        let cls = self.create_node("class", class_name, node, extra);
        if let Some(row) = cls {
            self.push_scope(row, "class", class_name);
        }
        self.visit_children(node);
        if cls.is_some() {
            self.stack.pop();
        }
    }

    fn hook_class(&mut self, node: Node<'t>) {
        let Some(name) = node.child_by_field_name("name") else { return };
        let body = node.child_by_field_name("body");
        let base = node.child_by_field_name("extends");
        let name = self.text(name);
        let extra = Extra { signature: base.map(|b| self.text(b).to_string()), ..Extra::default() };
        let cls = self.create_node("class", name, node, extra);
        if let Some(row) = cls {
            self.push_scope(row, "class", name);
        }
        if let Some(base) = base {
            self.visit_child_of(base);
        }
        if let Some(body) = body {
            self.visit_children(body);
        }
        if cls.is_some() {
            self.stack.pop();
        }
    }

    /// `baseName`: the literal path, or the type with a leading quoted path unquoted.
    fn base_name(&self, node: Node) -> Option<String> {
        let children = named_children(node);
        if let Some(literal) = children.iter().copied().find(|c| c.kind() == "string") {
            return self.string_value(Some(literal)).map(str::to_string);
        }
        children.iter().copied().find(|c| c.kind() == "type").map(|t| unquote_leading(self.text(t)))
    }

    /// `loadedPath`: the literal path of a `preload` / `load` call. Some("")
    /// for an empty literal, which the reference keeps apart from null.
    fn loaded_path(&self, node: Option<Node>) -> Option<&'t str> {
        let node = node?;
        if node.kind() != "call" {
            return None;
        }
        let callee = node.named_child(0)?;
        if callee.kind() != "identifier" {
            return None;
        }
        let name = self.text(callee);
        if name == "preload" || name == "load" {
            self.string_value(arguments_of(node).first().copied())
        } else {
            None
        }
    }

    /// `castType`: the type an `as` cast names: `o as T`, `(o as T)`, `o as Types.Inner`.
    fn cast_type(&self, node: Option<Node>) -> Option<&'t str> {
        let mut node = node?;
        while node.kind() == "parenthesized_expression" {
            node = node.named_child(0)?;
        }
        if node.kind() != "binary_operator" || node.child_by_field_name("op").map(|o| o.kind()) != Some("as") {
            return None;
        }
        let t = node.child_by_field_name("right")?;
        let named = t.kind() == "identifier"
            || (t.kind() == "attribute" && named_children(t).iter().all(|c| c.kind() == "identifier"));
        named.then(|| self.text(t))
    }

    /// `.parent`, read from the table built before the walk.
    fn parent(&self, node: Node<'t>) -> Option<Node<'t>> {
        self.parents.get(&node.id()).copied()
    }

    /// `chainType`: the receiver a chain's links before `end` make, as the
    /// resolver walks it: the head's type, then `.field` for a member read,
    /// `.method()` for a call's result and `.field[]` for an element of a
    /// typed collection. None when a link is anything else. `at` is where the
    /// chain is read.
    fn chain_type(&self, children: &[Node<'t>], end: usize, at: Node<'t>) -> Option<String> {
        stack_guard!();
        if end > MAX_CHAIN_LINKS + 1 {
            return None;
        }
        let mut ty = self.expression_type(children.first().copied(), at)?;
        // The reference's loop runs while the type is truthy: an empty head stops it.
        for &link in children.iter().take(end).skip(1) {
            if ty.is_empty() {
                break;
            }
            let method = if link.kind() == "attribute_call" { link.named_child(0) } else { None };
            let indexed = if link.kind() == "attribute_subscript" { link.named_child(0) } else { None };
            if link.kind() == "identifier" {
                ty.push('.');
                ty.push_str(self.text(link));
            } else if method.is_some_and(|m| m.kind() == "identifier" && self.text(m) == "new") {
                // `.new()` makes an instance of the class it is called on, not a method's result.
                continue;
            } else if let Some(m) = method.filter(|m| m.kind() == "identifier") {
                ty.push('.');
                ty.push_str(self.text(m));
                ty.push_str("()");
            } else if let Some(x) = indexed.filter(|x| x.kind() == "identifier") {
                ty.push('.');
                ty.push_str(self.text(x));
                ty.push_str("[]");
            } else {
                return None;
            }
        }
        Some(ty)
    }

    /// `expressionType`: what a receiver expression is: a binding, a cast, a
    /// loaded file, a call on self, an element of a typed collection, or a
    /// chain of those. Some("") is the reference's empty string, falsy but
    /// not null.
    fn expression_type(&self, node: Option<Node<'t>>, at: Node<'t>) -> Option<String> {
        stack_guard!();
        let node = node?;
        match node.kind() {
            "identifier" => self.receiver_name(node, at),
            "call" => {
                if let Some(loaded) = self.loaded_path(Some(node)).filter(|l| !l.is_empty()) {
                    return Some(loaded.to_string());
                }
                let callee = node.named_child(0).filter(|c| c.kind() == "identifier")?;
                let name = self.text(callee);
                if name == "super" || is_builtin_call(name) {
                    None
                } else {
                    Some(format!("self.{name}()"))
                }
            }
            "attribute" => {
                let children = named_children(node);
                self.chain_type(&children, children.len(), at)
            }
            "subscript" => {
                let collection = self.expression_type(node.named_child(0), at)?;
                Some(if collection.is_empty() { collection } else { format!("{collection}[]") })
            }
            _ => {
                let cast = self.cast_type(Some(node));
                if cast.is_some_and(|c| !c.is_empty()) || node.kind() != "parenthesized_expression" {
                    return cast.map(str::to_string);
                }
                self.expression_type(node.named_child(0), at)
            }
        }
    }

    /// `writtenType`: a type as written, without the spaces (JavaScript's `\s`).
    fn written_type(&self, ty: Node) -> String {
        self.text(ty).chars().filter(|c| !util::is_js_space(*c)).collect()
    }

    /// `assignmentsTo`: every assignment of the file to `name` (`x = v`,
    /// `x += v`, `self.x = v`), gathered once, in the reference's order.
    fn assignments_to(&self, name: &str) -> &[Node<'t>] {
        let by_name = self.assignments.get_or_init(|| {
            let mut by_name: HashMap<&'t str, Vec<Node<'t>>> = HashMap::new();
            let mut pending = vec![self.root];
            while let Some(next) = pending.pop() {
                pending.extend(named_children(next));
                if next.kind() != "assignment" && next.kind() != "augmented_assignment" {
                    continue;
                }
                let target = match next.child_by_field_name("left") {
                    Some(left) if left.kind() == "identifier" => Some(left),
                    Some(left) if left.kind() == "attribute" => {
                        let parts = named_children(left);
                        (parts.len() == 2 && self.text(parts[0]) == "self" && parts[1].kind() == "identifier")
                            .then(|| parts[1])
                    }
                    _ => None,
                };
                if let Some(target) = target {
                    by_name.entry(self.text(target)).or_default().push(next);
                }
            }
            by_name
        });
        by_name.get(name).map_or(&[], Vec::as_slice)
    }

    /// `enclosingClass`: the class a node is in, a class_definition or the script's source.
    fn enclosing_class(&self, node: Node<'t>) -> Option<Node<'t>> {
        let mut scope = self.parent(node);
        while let Some(s) = scope {
            if s.kind() == "class_definition" || s.kind() == "source" {
                break;
            }
            scope = self.parent(s);
        }
        scope
    }

    /// `isReassigned`: whether a binding is given a value of another type than
    /// `made`, its initializer's: anything but `null` or what makes the same.
    fn is_reassigned(&self, binding: Node<'t>, made: &str) -> bool {
        stack_guard!();
        let above = self.parent(binding);
        let parameter = above.is_some_and(|p| p.kind() == "parameters");
        let id = if parameter {
            named_children(binding).into_iter().find(|c| c.kind() == "identifier")
        } else {
            binding.child_by_field_name("name")
        };
        let member = above.is_some_and(|p| p.kind() == "class_body" || p.kind() == "source");
        let scope = if member {
            self.enclosing_class(binding)
        } else if parameter {
            above.and_then(|p| self.parent(p))
        } else {
            above
        };
        let (Some(id), Some(scope)) = (id, scope) else { return false };
        let from = if member { scope.start_byte() } else { binding.end_byte() };
        let name = self.text(id);
        self.assignments_to(name).iter().any(|&assignment| {
            if assignment.start_byte() < from || assignment.end_byte() > scope.end_byte() {
                return false;
            }
            let left = assignment.child_by_field_name("left");
            let on_self = left.is_some_and(|l| l.kind() == "attribute");
            if (on_self && !member) || (member && self.enclosing_class(assignment).map(|c| c.id()) != Some(scope.id())) {
                return false;
            }
            // `x = v` assigns what declares `x` there: a local or a parameter of that name, not the member.
            if let Some(left) = left.filter(|_| !on_self) {
                if self.binding_of(name, left).map(|b| b.id()) != Some(binding.id()) {
                    return false;
                }
            }
            if assignment.kind() == "augmented_assignment" {
                return true;
            }
            let value = assignment.child_by_field_name("right");
            value.map(|v| v.kind()) != Some("null") && self.expression_type(value, assignment).as_deref() != Some(made)
        })
    }

    /// `bindingType`: a static binding's type, or the exact script a
    /// preload/load names; without a written type, what its initializer
    /// makes. A variable declared with a plain `=` and given a value of
    /// another type later is a Variant (None).
    fn binding_type(&self, node: Node<'t>) -> Option<String> {
        stack_guard!();
        let t = node.child_by_field_name("type");
        if let Some(t) = t.filter(|t| t.kind() == "type") {
            return Some(self.written_type(t));
        }
        let value = node.child_by_field_name("value")?;
        if !self.typing.borrow_mut().insert(node.id()) {
            return None;
        }
        // The binding's own statement: it is not in view of its value.
        let made = match self.loaded_path(Some(value)) {
            Some(loaded) => Some(loaded.to_string()),
            None => self.expression_type(Some(value), node),
        };
        // `:=` fixes the type for good; only a plain `=` leaves a variable open to another.
        let open = t.map(|t| t.kind()) != Some("inferred_type")
            && (node.kind() == "variable_statement" || self.parent(node).is_some_and(|p| p.kind() == "parameters"));
        let ty = match made {
            Some(m) if !m.is_empty() && open && self.is_reassigned(node, &m) => None,
            made => made,
        };
        self.typing.borrow_mut().remove(&node.id());
        ty
    }

    /// `bindingOf`: what declares the `name` read at `at`: a `for` variable,
    /// a parameter of a function, `_init` or a lambda, or a binding in view.
    /// None when no binding is in view.
    fn binding_of(&self, name: &str, at: Node<'t>) -> Option<Node<'t>> {
        let named = |node: Node, field: &str| node.child_by_field_name(field).is_some_and(|c| self.text(c) == name);
        let mut past_class = false;
        let mut scope = self.parent(at);
        while let Some(s) = scope {
            let kind = s.kind();
            if kind == "for_statement" && named(s, "left") {
                return Some(s);
            }
            if kind == "function_definition" || kind == "constructor_definition" || kind == "lambda" {
                if let Some(params) = s.child_by_field_name("parameters") {
                    for param in named_children(params) {
                        let id = if param.kind() == "identifier" {
                            Some(param)
                        } else {
                            named_children(param).into_iter().find(|c| c.kind() == "identifier")
                        };
                        if id.is_some_and(|id| self.text(id) == name) {
                            return Some(param);
                        }
                    }
                }
            }
            if kind == "body" || kind == "class_body" || kind == "source" {
                for child in named_children(s).into_iter().rev() {
                    if kind == "body" && child.start_byte() >= at.start_byte() {
                        continue;
                    }
                    let in_view = child.kind() == "const_statement" || (child.kind() == "variable_statement" && !past_class);
                    if in_view && named(child, "name") {
                        return Some(child);
                    }
                }
            }
            if kind == "class_definition" {
                past_class = true;
            }
            scope = self.parent(s);
        }
        None
    }

    /// `testedType`: the type a condition says `name` is when it is `holds`.
    fn tested_type(&self, test: Option<Node<'t>>, name: &str, holds: bool) -> Option<&'t str> {
        stack_guard!();
        let mut test = test?;
        while test.kind() == "parenthesized_expression" {
            test = test.named_child(0)?;
        }
        if test.kind() == "unary_operator" {
            let op = test.child(0).map(|c| c.kind());
            return if op == Some("not") || op == Some("!") {
                self.tested_type(test.named_child(0), name, !holds)
            } else {
                None
            };
        }
        if test.kind() != "binary_operator" {
            return None;
        }
        let ops: Vec<&str> = {
            let mut cursor = test.walk();
            test.children_by_field_name("op", &mut cursor).map(|op| op.kind()).collect()
        };
        let (left, right) = (test.child_by_field_name("left"), test.child_by_field_name("right"));
        if ops.len() == 1 && (ops[0] == "and" || ops[0] == "&&") && holds {
            return self.tested_type(left, name, true).or_else(|| self.tested_type(right, name, true));
        }
        if ops.len() == 1 && (ops[0] == "or" || ops[0] == "||") && !holds {
            return self.tested_type(left, name, false).or_else(|| self.tested_type(right, name, false));
        }
        let left = left.filter(|l| l.kind() == "identifier" && self.text(*l) == name);
        if ops.first() != Some(&"is") || holds == ops.contains(&"not") || left.is_none() {
            return None;
        }
        let right = right?;
        let named = right.kind() == "identifier"
            || (right.kind() == "attribute" && named_children(right).iter().all(|c| c.kind() == "identifier"));
        named.then(|| self.text(right))
    }

    /// `assignedBetween`: whether `name` is assigned anything between two points of the file.
    fn assigned_between(&self, name: &str, from: usize, to: usize) -> bool {
        self.assignments_to(name).iter().any(|a| a.start_byte() >= from && a.start_byte() < to)
    }

    /// `narrowedType`: the type a type test gives `name` read at `at`, within
    /// one function: inside `if name is T:` / `elif name is T:`, and after an
    /// `if not name is T:` that leaves. The innermost test counts, and only
    /// while nothing is assigned to `name` between the test and `at`.
    fn narrowed_type(&self, name: &str, at: Node<'t>) -> Option<&'t str> {
        stack_guard!();
        let declared = self.binding_of(name, at).map(|b| b.id());
        let same = |test: Node<'t>| self.binding_of(name, test).map(|b| b.id()) == declared;
        let settled = |condition: Node<'t>, ty: &'t str| {
            if self.assigned_between(name, condition.end_byte(), at.start_byte()) {
                None
            } else {
                Some(ty)
            }
        };
        let mut node = at;
        while let Some(scope) = self.parent(node) {
            if matches!(scope.kind(), "function_definition" | "constructor_definition" | "lambda" | "class_definition" | "source") {
                return None;
            }
            if scope.kind() == "body" {
                let earlier: Vec<Node<'t>> = named_children(scope)
                    .into_iter()
                    .filter(|c| c.end_byte() <= node.start_byte() && c.kind() == "if_statement")
                    .collect();
                for exit in earlier.into_iter().rev() {
                    let condition = exit.child_by_field_name("condition");
                    let branch: Option<Vec<Node>> = exit
                        .child_by_field_name("body")
                        .map(|b| named_children(b).into_iter().filter(|c| c.kind() != "comment").collect());
                    let leaves = branch.is_some_and(|b| b.last().is_some_and(|l| LEAVING_STATEMENTS.contains(&l.kind())));
                    let Some(condition) = condition else { continue };
                    if !leaves || exit.child_by_field_name("alternative").is_some() {
                        continue;
                    }
                    if let Some(ty) = self.tested_type(Some(condition), name, false) {
                        if !ty.is_empty() && same(condition) {
                            return settled(condition, ty);
                        }
                    }
                }
                if let Some(branch) = self.parent(scope) {
                    let in_branch = (branch.kind() == "if_statement" || branch.kind() == "elif_clause")
                        && branch.child_by_field_name("body").map(|b| b.id()) == Some(scope.id());
                    if let Some(condition) = branch.child_by_field_name("condition").filter(|_| in_branch) {
                        if let Some(ty) = self.tested_type(Some(condition), name, true) {
                            if !ty.is_empty() && same(condition) {
                                return settled(condition, ty);
                            }
                        }
                    }
                }
            }
            node = scope;
        }
        None
    }

    /// `signal_statement` / `variable_statement` / `const_statement`.
    fn hook_member(&mut self, node: Node<'t>) {
        let kind = node.kind();
        let name = node.child_by_field_name("name");
        let accessors = node.child_by_field_name("setget");
        let value = node.child_by_field_name("value");
        // `const Foo = preload("foo.gd")`: the script is the binding's type.
        // `loadedPath(value) ?? bindingType(node)`: an empty literal stops the `??`.
        let script = if kind == "signal_statement" {
            None
        } else {
            match self.loaded_path(value) {
                Some(p) => Some(p.to_string()),
                None => self.binding_type(node),
            }
        };
        // `@export`, `@onready`, `@export_range(...)`: by name, as written.
        let annotations = named_children(node)
            .into_iter()
            .filter(|c| c.kind() == "annotations")
            .flat_map(named_children)
            .map(|a| js_trim(self.text(a).split('(').next().unwrap_or("")).to_string())
            .filter(|a| !a.is_empty());
        let decorators: Vec<String> =
            (kind == "signal_statement").then(|| "signal".to_string()).into_iter().chain(annotations).collect();
        let is_static = named_children(node).iter().any(|c| c.kind() == "static_keyword");
        let member = match name {
            Some(n) => {
                let member_kind = if accessors.is_some() {
                    "property"
                } else if kind == "const_statement" {
                    "constant"
                } else {
                    "field"
                };
                let extra = Extra {
                    signature: Some(first_line(self.text(node)).to_string()),
                    decorators,
                    return_type: script.filter(|s| !s.is_empty()),
                    is_static: is_static.then_some(true),
                    ..Extra::default()
                };
                let name = self.text(n);
                self.create_node(member_kind, name, node, extra).map(|row| (row, member_kind, name))
            }
            None => None,
        };
        // Initializer calls belong to the enclosing class (walkInitializer).
        if let Some(value) = value {
            self.body_walk(value);
        }
        if let (Some(accessors), Some((row, member_kind, member_name))) = (accessors, member) {
            self.push_scope(row, member_kind, member_name);
            // `var hp: int: set = _set_hp`: the accessor is a named method.
            for part in named_children(accessors) {
                if part.kind() == "setter" || part.kind() == "getter" {
                    let text = self.text(part);
                    self.add_ref(part, text, "function_ref");
                }
            }
            self.body_walk(accessors);
            self.stack.pop();
        }
    }

    fn hook_enum(&mut self, node: Node<'t>) {
        let en = match node.child_by_field_name("name") {
            Some(n) => {
                let name = self.text(n);
                self.create_node("enum", name, node, Extra::default()).map(|row| (row, name))
            }
            None => None,
        };
        if let Some((row, name)) = en {
            self.push_scope(row, "enum", name);
        }
        if let Some(body) = node.child_by_field_name("body") {
            for member in named_children(body) {
                if let Some(id) = member.child_by_field_name("left") {
                    let extra = Extra { signature: Some(self.text(member).to_string()), ..Extra::default() };
                    let name = self.text(id);
                    self.create_node("enum_member", name, member, extra);
                }
            }
        }
        if en.is_some() {
            self.stack.pop();
        }
    }

    // --- extractFunction / extractMethod ---------------------------------------

    /// `extractName` (tree-sitter.ts) as it runs for GDScript: the `name`
    /// field's text, else the first identifier-like child, else `<anonymous>`.
    fn extract_name(&self, node: Node) -> &'t str {
        // `resolveName`: `func _init()` parses as a constructor_definition, which has no name of its own.
        if node.kind() == "constructor_definition" {
            return "_init";
        }
        if let Some(n) = node.child_by_field_name("name") {
            return self.text(n);
        }
        named_children(node)
            .into_iter()
            .find(|c| matches!(c.kind(), "identifier" | "type_identifier" | "simple_identifier" | "constant"))
            .map_or("<anonymous>", |c| self.text(c))
    }

    /// `getSignature` (gdscript.ts): `(params)` and ` -> ret`; absent without params.
    fn signature_of(&self, node: Node) -> Option<String> {
        let params = node.child_by_field_name("parameters")?;
        let result = node.child_by_field_name("return_type");
        let mut s = self.text(params).to_string();
        if let Some(r) = result {
            s.push_str(" -> ");
            s.push_str(self.text(r));
        }
        Some(s)
    }

    /// `extractMethod` inside a class-like scope, `extractFunction` elsewhere:
    /// the same extras for a `function_definition` (no visibility, isAsync,
    /// isExported or isAbstract hook), the kind apart. `getReturnType`: the
    /// `return_type` field's text, absent for `void`.
    fn extract_function_like(&mut self, node: Node<'t>, kind: &'static str) {
        stack_guard!();
        let name = self.extract_name(node);
        let body = node.child_by_field_name("body");
        if kind == "function" && name == "<anonymous>" {
            if let Some(body) = body {
                self.visit_parameter_defaults(node);
                self.body_walk(body);
            }
            return;
        }
        let extra = Extra {
            docstring: preceding_docstring_stepping_over(node, self.src, DOCSTRING_STEP_OVER),
            signature: self.signature_of(node),
            is_static: Some(named_children(node).iter().any(|c| c.kind() == "static_keyword")),
            return_type: node
                .child_by_field_name("return_type")
                .map(|r| self.written_type(r))
                .filter(|r| r != "void"),
            ..Extra::default()
        };
        let Some(row) = self.create_node(kind, name, node, extra) else { return };
        self.extract_decorators_for(node, row);
        self.push_scope(row, kind, name);
        if let Some(body) = body {
            self.visit_parameter_defaults(node);
            self.body_walk(body);
        }
        self.stack.pop();
    }

    /// `visitParameterDefaults` for GDScript (tree-sitter.ts, `visitPatternDefaults`'s
    /// `parameters` case): each default, `a = make()`, `b := Wall.new()`,
    /// `c: int = 1`, is walked as the body is, with the function on the stack.
    /// The caller has checked the function has a body.
    fn visit_parameter_defaults(&mut self, function: Node<'t>) {
        let Some(params) = function.child_by_field_name("parameters").filter(|p| p.kind() == "parameters") else {
            return;
        };
        for child in named_children(params) {
            if child.kind() == "default_parameter" || child.kind() == "typed_default_parameter" {
                if let Some(value) = child.child_by_field_name("value") {
                    self.body_walk(value);
                }
            }
        }
    }

    /// The generic `extractClass`, reached from a body: a class with its
    /// docstring and decorators, its members through the declaration walk.
    /// `extractInheritance` reads nothing from a GDScript class.
    fn extract_class(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring_stepping_over(node, self.src, DOCSTRING_STEP_OVER),
            ..Extra::default()
        };
        let Some(row) = self.create_node("class", name, node, extra) else { return };
        self.extract_decorators_for(node, row);
        self.push_scope(row, "class", name);
        match node.child_by_field_name("body") {
            Some(body) => {
                self.visit_children(body);
            }
            None => self.visit_children(node),
        }
        self.stack.pop();
    }

    /// `extractDecoratorsFor`: decorator-shaped direct children, then the
    /// annotation siblings before the declaration, nearest first, up to the
    /// first other sibling.
    fn extract_decorators_for(&mut self, node: Node<'t>, decorated: u32) {
        for child in named_children(node) {
            self.consider_decorator(child, decorated);
            if child.kind() == "modifiers" {
                for m in named_children(child) {
                    self.consider_decorator(m, decorated);
                }
            }
        }
        let mut sibling = node.prev_named_sibling();
        while let Some(s) = sibling {
            if !matches!(s.kind(), "decorator" | "annotation" | "marker_annotation") {
                break;
            }
            self.consider_decorator(s, decorated);
            sibling = s.prev_named_sibling();
        }
    }

    /// `consider` of extractDecoratorsFor (no `modifier_invocation` in this grammar).
    fn consider_decorator(&mut self, n: Node<'t>, decorated: u32) {
        if !matches!(n.kind(), "decorator" | "annotation" | "marker_annotation" | "attribute") {
            return;
        }
        let mut target = None;
        for child in named_children(n) {
            if child.kind() == "call_expression" {
                if let Some(f) = child.child_by_field_name("function").or_else(|| child.named_child(0)) {
                    target = Some(f);
                    break;
                }
            }
            if matches!(
                child.kind(),
                "identifier" | "member_expression" | "scoped_identifier" | "navigation_expression" | "user_type" | "type_identifier"
            ) {
                target = Some(child);
                break;
            }
        }
        let Some(target) = target else { return };
        let mut name: &str = self.text(target);
        if let Some(lt) = name.find('<') {
            if lt > 0 {
                name = &name[..lt];
            }
        }
        let last_dot = match (name.rfind('.'), name.rfind("::")) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        if let Some(d) = last_dot {
            name = &name[d + 1..];
            if name.starts_with(':') || name.starts_with('.') {
                name = &name[1..];
            }
        }
        let name = js_trim(name);
        if name.is_empty() {
            return;
        }
        let name = name.to_string();
        self.push_ref(decorated, &name, edge_kind_index("decorates").unwrap(), n);
    }

    // --- the body walk (visitFunctionBody) --------------------------------------

    /// `visitForCallsAndStructure` for a node whose ancestors are `self.path`.
    fn body_walk(&mut self, node: Node<'t>) {
        stack_guard!();
        self.expression(node);
        match node.kind() {
            "function_definition" | "constructor_definition" => {
                // A NAMED nested function is its own node.
                let name = self.extract_name(node);
                if !name.is_empty() && name != "<anonymous>" {
                    self.extract_function_like(node, "function");
                    return;
                }
            }
            "class_definition" => {
                self.extract_class(node);
                return;
            }
            _ => {}
        }
        for child in named_children(node) {
            self.body_walk(child);
        }
    }

    // --- expression (gdscript.ts), shared by both walks -------------------------

    /// True when `node` is one of the three expression forms; the caller walks children.
    fn expression(&mut self, node: Node<'t>) -> bool {
        stack_guard!();
        match node.kind() {
            "get_node" => {
                let t = self.text(node);
                let t = t.strip_prefix('$').unwrap_or(t);
                let path: String = t.chars().filter(|c| *c != '"' && *c != '\'').collect();
                self.add_node_path_ref(node, &path);
                true
            }
            "call" => {
                self.expression_call(node);
                true
            }
            "attribute" => {
                self.expression_attribute(node);
                true
            }
            _ => false,
        }
    }

    /// `addNodePathRef`: `$::Panel::Label` for `$Panel/Label`.
    fn add_node_path_ref(&mut self, at: Node, node_path: &str) {
        let cleaned: String = js_trim(node_path).chars().filter(|c| *c != '%').collect();
        let segments: Vec<&str> = cleaned.split('/').filter(|s| !s.is_empty() && *s != "." && *s != "..").collect();
        if !segments.is_empty() {
            let name = format!("$::{}", segments.join("::"));
            self.add_ref(at, &name, "references");
        }
    }

    fn expression_call(&mut self, node: Node<'t>) {
        let Some(callee) = node.named_child(0) else { return };
        if callee.kind() != "identifier" {
            return;
        }
        let name = self.text(callee);
        let args = arguments_of(node);
        match name {
            "preload" | "load" => {
                if let Some(file) = self.loaded_path(Some(node)).filter(|f| !f.is_empty()) {
                    let extra = Extra { signature: Some(self.text(node).to_string()), ..Extra::default() };
                    self.create_node("import", file, node, extra);
                    self.add_ref(node, file, "imports");
                    // A second reference from the file itself.
                    if self.stack.len() > 1 {
                        let file_row = self.stack[0].row;
                        self.push_ref(file_row, file, edge_kind_index("imports").unwrap(), node);
                    }
                }
            }
            "get_node" | "get_node_or_null" | "has_node" => {
                if let Some(p) = self.literal_value(args.first().copied(), true).filter(|p| !p.is_empty()) {
                    self.add_node_path_ref(node, p);
                }
            }
            "emit_signal" | "connect" => {
                if let Some(signal) = self.string_value(args.first().copied()).filter(|s| !s.is_empty()) {
                    self.add_named_signal_use(node, "self", signal, name);
                }
                if name == "connect" {
                    self.add_connect_handlers(node, &args);
                }
            }
            "super" => {
                let top = self.top();
                if top.kind == "method" {
                    let r = format!("super.{}", top.name);
                    self.add_ref(node, &r, "calls");
                }
            }
            "Callable" => {
                // `Callable(o, "m")` holds o's method m, wherever it is written.
                if let Some(method) = self.callable_method(Some(node)).filter(|m| !m.is_empty()) {
                    self.add_ref(node, &method, "function_ref");
                }
            }
            _ => {
                if let Some(method) = self.named_call(name, node) {
                    self.add_ref(node, method, "calls");
                } else if !is_builtin_call(name) {
                    // A bare call of a builtin's name runs the builtin, not a method of that name.
                    self.add_ref(node, name, "calls");
                }
            }
        }
    }

    fn expression_attribute(&mut self, node: Node<'t>) {
        let children = named_children(node);
        for i in 1..children.len() {
            let call = children[i];
            if call.kind() != "attribute_call" {
                continue;
            }
            let Some(method) = call.named_child(0) else { continue };
            if method.kind() != "identifier" {
                continue;
            }
            let name = self.text(method);
            let receiver = children[0];
            let held = self.callable_use(name, call);
            let named = self.named_call(name, call);
            // `a.b.m.bind(x)`: the method is the last member read, on what the links before it make.
            // Only resolution tells a method from a field, and a field's Callable leads nowhere.
            if let Some(held) = held.filter(|_| i >= 2 && children[i - 1].kind() == "identifier") {
                if let Some(ty) = self.chain_type(&children, i - 1, node).filter(|t| !t.is_empty()) {
                    let r = format!("{ty}.{}", self.text(children[i - 1]));
                    self.add_ref(call, &r, held);
                }
                if named.is_some() {
                    let on = self.chain_type(&children, i, node);
                    self.add_named_call(call, named, on.as_deref());
                }
                continue;
            }
            let owner = self.receiver_name(receiver, node).filter(|o| !o.is_empty());
            // An unknown receiver or a long chain hides which signal this is, but not its handler.
            let Some(owner) = owner.filter(|_| i <= 2) else {
                if name == "connect" {
                    let args = arguments_of(call);
                    self.add_connect_handlers(call, &args);
                } else if named.is_some() {
                    let on = self.chain_type(&children, i, node);
                    self.add_named_call(call, named, on.as_deref());
                } else if name != "emit" {
                    let receiver = self.chain_type(&children, i, node);
                    self.add_chain_call(call, name, receiver.as_deref());
                }
                continue;
            };
            // A method held as a callable: `_changed.call_deferred()`, `_on_pick.bind(i)`. A
            // binding of that name holds a Callable or an object, whose `call` is its own.
            let head = self.text(receiver);
            if let Some(held) = held.filter(|_| i == 1 && owner == head && head != "self" && head != "super") {
                self.add_ref(call, head, held);
                self.add_named_call(call, named, Some(head));
                continue;
            }
            if named.is_some() {
                let on = if i == 1 { Some(owner.clone()) } else { self.chain_type(&children, i, node) };
                self.add_named_call(call, named, on.as_deref());
                continue;
            }
            // Godot 4's named RPC callable executes that method on remote peers; a
            // binding holds a Callable of its own, which resolves to nothing.
            if name == "rpc" || name == "rpc_id" {
                if i > 1 {
                    let r = format!("{owner}.{}", self.text(children[1]));
                    self.add_ref(call, &r, "calls");
                } else if self.binding_of(head, receiver).is_none() {
                    self.add_ref(call, head, "calls");
                }
                continue;
            }
            let args = arguments_of(call);
            let signal_argument = self.string_value(args.first().copied());
            match signal_argument.filter(|s| i == 1 && (name == "emit_signal" || name == "connect") && !s.is_empty()) {
                Some(sig) => {
                    self.add_named_signal_use(call, &owner, sig, name);
                    if name == "connect" {
                        self.add_connect_handlers(call, &args);
                    }
                }
                None if name == "emit" || name == "connect" => {
                    // Three arguments are `Object.connect`: the receiver isn't a signal.
                    if name == "emit" || args.len() < 3 {
                        let signal = if i == 1 { owner.clone() } else { format!("{owner}.{}", self.text(children[1])) };
                        self.add_signal_use(call, &signal, name);
                    }
                    if name == "connect" {
                        self.add_connect_handlers(call, &args);
                    }
                }
                None if i == 1 => self.add_chain_call(call, name, Some(&owner)),
                None => {
                    let receiver = self.chain_type(&children, i, node);
                    self.add_chain_call(call, name, receiver.as_deref());
                }
            }
        }
    }

    /// `callableUse`: a method held as a Callable: `m.bind(x)` refers to `m`,
    /// and `m.call(...)`, `m.call_deferred(...)` and `m.callv(args)` run it.
    /// A Callable's `callv` takes the arguments alone, so `o.callv(name, args)` is Object's.
    fn callable_use(&self, name: &str, call: Node) -> Option<&'static str> {
        match name {
            "bind" => Some("function_ref"),
            "callv" => {
                let args = arguments_of(call);
                (args.len() == 1 && self.string_value(args.first().copied()).is_none()).then_some("calls")
            }
            "call" | "call_deferred" => Some("calls"),
            _ => None,
        }
    }

    /// `namedCall`: the method Object's `call("m")`, `call_deferred(&"m")` or
    /// `callv("m", args)` runs on what it is called on.
    fn named_call(&self, name: &str, call: Node) -> Option<&'t str> {
        if name != "call" && name != "call_deferred" && name != "callv" {
            return None;
        }
        let method = self.string_value(arguments_of(call).first().copied())?;
        match is_method_name(method) {
            Ok(named) => named.then_some(method),
            Err(()) => {
                self.defer.set(Some(DEFER_NAMED_CALL));
                None
            }
        }
    }

    /// `addNamedCall` (expression): `<on>.<named>`, a call, when both are known.
    fn add_named_call(&mut self, call: Node, named: Option<&str>, on: Option<&str>) {
        if let (Some(named), Some(on)) = (named, on.filter(|o| !o.is_empty())) {
            let r = format!("{on}.{named}");
            self.add_ref(call, &r, "calls");
        }
    }

    /// `addNamedSignalUse`: a signal a string names is `&name` after what the
    /// call is on, so `obj.connect("s", h)` is `Obj.&s.connect`.
    fn add_named_signal_use(&mut self, site: Node, owner: &str, signal: &str, method: &str) {
        let signal = if owner == "self" { format!("&{signal}") } else { format!("{owner}.&{signal}") };
        self.add_signal_use(site, &signal, method);
    }

    /// `addChainCall`: a call of `name` on what `receiver` is; `new` makes one
    /// of that class. Nothing for an unknown (or empty) receiver.
    fn add_chain_call(&mut self, call: Node, name: &str, receiver: Option<&str>) {
        let Some(receiver) = receiver.filter(|r| !r.is_empty()) else { return };
        if name == "new" {
            self.add_ref(call, receiver, "instantiates");
        } else {
            let r = format!("{receiver}.{name}");
            self.add_ref(call, &r, "calls");
        }
    }

    /// `addSignalUse`: `<signal>.emit` or `<signal>.connect`.
    fn add_signal_use(&mut self, site: Node, signal: &str, method: &str) {
        let r = format!("{signal}.{}", if method == "connect" { "connect" } else { "emit" });
        self.add_ref(site, &r, "references");
    }

    /// `addConnectHandlers`.
    fn add_connect_handlers(&mut self, site: Node, args: &[Node<'t>]) {
        if self.string_value(args.first().copied()).is_some() || args.len() >= 3 {
            self.add_handler_ref(site, args, 1);
            return;
        }
        self.add_handler_ref(site, args, 0);
        if let Some(&second) = args.get(1) {
            if second.kind() != "integer" && !has_connect_flag(self.text(second)) {
                self.add_handler_ref(site, args, 1);
            }
        }
    }

    /// `addHandlerRef`: Godot 3 names the handler in two arguments, `self, "m"`.
    fn add_handler_ref(&mut self, site: Node, args: &[Node<'t>], at: usize) {
        let target = args.get(at).copied();
        let godot3 = target.is_some_and(|t| t.kind() == "identifier" && self.text(t) == "self");
        let method = if godot3 {
            self.string_value(args.get(at + 1).copied()).map(str::to_string)
        } else {
            self.callable_method(target)
        };
        if let Some(m) = method.filter(|m| !m.is_empty()) {
            self.add_ref(site, &m, "function_ref");
        }
    }

    /// `callableMethod`: the method a callable names: `m`, `self.m` or
    /// `a.b.m`, each maybe with `.bind(...)` or `.unbind(n)`, or
    /// `Callable(o, "m")`. A method on another object is filed on what the
    /// links before it make. A bare `m` a binding in view declares is the
    /// value it holds, not a method.
    fn callable_method(&self, node: Option<Node<'t>>) -> Option<String> {
        stack_guard!();
        let node = node?;
        match node.kind() {
            "identifier" => {
                let name = self.text(node);
                if self.binding_of(name, node).is_some() {
                    None
                } else {
                    Some(name.to_string())
                }
            }
            "attribute" => {
                let parts = named_children(node);
                let bound = parts.last().filter(|l| l.kind() == "attribute_call").and_then(|l| l.named_child(0));
                let end = if bound.is_some_and(|b| matches!(self.text(b), "bind" | "unbind")) {
                    parts.len() - 1
                } else {
                    parts.len()
                };
                let method = parts.get(end.checked_sub(1)?).copied().filter(|m| m.kind() == "identifier")?;
                if end == 1 {
                    return self.callable_method(Some(method));
                }
                let owner = self.chain_type(&parts, end - 1, node)?;
                Some(if owner.is_empty() { owner } else { format!("{owner}.{}", self.text(method)) })
            }
            "call" if node.named_child(0).is_some_and(|c| self.text(c) == "Callable") => {
                let args = arguments_of(node);
                let target = args.first().copied()?;
                let method = self.string_value(args.get(1).copied()).filter(|m| !m.is_empty())?;
                if self.text(target) == "self" {
                    return Some(method.to_string());
                }
                let owner = self.expression_type(Some(target), node)?;
                Some(if owner.is_empty() { owner } else { format!("{owner}.{method}") })
            }
            _ => None,
        }
    }

    /// `receiverName`: keep receiver evidence rather than reducing every
    /// object call to a bare name: a type test's narrowing, then what the
    /// binding in view makes, else the name itself (a globally registered
    /// class, or an unresolved dynamic receiver).
    fn receiver_name(&self, receiver: Node<'t>, at: Node<'t>) -> Option<String> {
        stack_guard!();
        if receiver.kind() != "identifier" {
            return None;
        }
        let name = self.text(receiver);
        if name == "self" || name == "super" {
            return Some(name.to_string());
        }
        if let Some(narrowed) = self.narrowed_type(name, at).filter(|n| !n.is_empty()) {
            return Some(narrowed.to_string());
        }
        let Some(binding) = self.binding_of(name, at) else { return Some(name.to_string()) };
        if binding.kind() != "for_statement" {
            return self.binding_type(binding);
        }
        if let Some(explicit) = binding.child_by_field_name("type") {
            return Some(self.written_type(explicit));
        }
        // `[*]`: what iterating gives, an Array's element or a Dictionary's key.
        let collection = self.expression_type(binding.child_by_field_name("right"), binding)?;
        Some(if collection.is_empty() { collection } else { format!("{collection}[*]") })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn literals_as_the_pattern_reads_them() {
        assert_eq!(literal_body("\"a\""), Some("a"));
        assert_eq!(literal_body("&'b'"), Some("b"));
        assert_eq!(literal_body("\"\""), Some(""));
        assert_eq!(literal_body("\"a\"b\""), Some("a\"b"));
        assert_eq!(literal_body("\"\"\"t\"\"\""), Some("\"\"t\"\""));
        assert_eq!(literal_body("\"a\\n\""), None);
        assert_eq!(literal_body("\"a\nb\""), None);
        assert_eq!(literal_body("\"a'"), None);
        assert_eq!(literal_body("\""), None);
        assert_eq!(literal_body("&\""), None);
        assert_eq!(literal_body("^\"Panel/Label\""), Some("Panel/Label"));
        assert_eq!(literal_body("^'x'"), Some("x"));
        assert_eq!(literal_body("&^\"x\""), None);
    }

    #[test]
    fn method_names_as_named_call_reads_them() {
        assert_eq!(is_method_name("_go"), Ok(true));
        assert_eq!(is_method_name("go2"), Ok(true));
        assert_eq!(is_method_name("2go"), Ok(false));
        assert_eq!(is_method_name("not a name"), Ok(false));
        assert_eq!(is_method_name(""), Ok(false));
        // A character outside ASCII is classed by the running Node's tables, or not at all.
        if crate::jsunicode::runtime().is_none() {
            assert_eq!(is_method_name("a\u{e9}"), Err(()));
            // An ASCII character the pattern refuses decides wherever it is.
            assert_eq!(is_method_name("\u{e9} a"), Ok(false));
        }
    }

    #[test]
    fn small_patterns() {
        assert_eq!(unquote_leading("\"res://a.gd\".Inner"), "res://a.gd.Inner");
        assert_eq!(unquote_leading("Node2D"), "Node2D");
        assert_eq!(unquote_leading("\"a\nb\".C"), "\"a\nb\".C");
        assert!(has_connect_flag("CONNECT_ONE_SHOT"));
        assert!(has_connect_flag("Object.CONNECT_DEFERRED"));
        assert!(!has_connect_flag("XCONNECT_A"));
        assert_eq!(first_line("a\r\nb"), "a");
        assert_eq!(first_line("a\rb"), "a\rb");
        assert_eq!(script_name("dir/player.gd"), "player");
        assert_eq!(script_name("dir/.gd"), ".gd");
        assert_eq!(script_name("dir/a.b.gd"), "a.b");
        assert_eq!(script_name("noext"), "noext");
        assert_eq!(script_name("dir/"), "dir");
        assert_eq!(script_name("a/b.gd/"), "b");
        assert_eq!(script_name("a/..gd"), ".");
        assert_eq!(script_name("a/b."), "b");
        assert_eq!(script_name("a/.."), "..");
        assert_eq!(script_name("/"), "");
        assert_eq!(script_name(""), "");
    }
}
