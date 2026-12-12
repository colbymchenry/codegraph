//! COBOL extraction — a faithful Rust port of languages/cobol.ts and the
//! parts of `TreeSitterExtractor` (src/extraction/tree-sitter.ts) a COBOL
//! file reaches.
//!
//! Same porting contract as the other walkers: behavior parity, bug-for-bug.
//! The authoritative quirk list is docs/design/cobol-kernel-port-checklist.md.
//! cobol.ts sets EVERY type list empty, so the shared extraction machine (the
//! dispatch ladder, extractCall, docstrings, decorators, visitFunctionBody,
//! value-refs, fn-refs) never runs: the walker is the file node, the visitNode
//! hook and pre-order recursion over named children. The hook's helpers are
//! ported one for one (`handleCopy`, `handleExec` with its CICS / SQL
//! patterns, `walkDataEntries`, `collectRefs`, `emitWriteRefs`,
//! `walkProcedureChildren`, `programName`, `derefSameFileValue`).
//!
//! The source the kernel is handed is cobol.ts's `preParse` output (the route
//! point applies it, kernel/index.ts): a free-format file arrives shifted
//! right by 7 columns with `CGWIDE ` on its first line, exactly the text the
//! reference parses and reads its positions from. Positions are UTF-16 code
//! units. A tree with an error (a quarter to a half of real COBOL files have
//! one) is read here too: `tree::parse` parses such a text again as UTF-16,
//! the reference's own tree (policy `All`: the scanner answers its character
//! questions from the wasm runtime's tables), and the walker reads it through
//! the node wrapper's UTF-8 offsets (docs/design/kernel-error-trees.md).
//!
//! Read against the reference for trees with errors, step by step: an `ERROR`
//! node is a named node no hook consumes, so it is walked like any other
//! (the hook's recursion over named children, `collectRefs`' default
//! branch); an `ERROR` entry of a data-entry run is skipped, not walked, on
//! both sides (`items[i]` is null for every kind but `data_description`); a
//! zero-width MISSING node has the empty text, which every reference test
//! here takes as absent (`if (!name)`, `name ? … : null`, `addRef`'s
//! `!referenceName`, `parseInt('')` NaN → level 1), and the walker tests the
//! text, never only the node; every pattern over a node's text is spelled
//! with JavaScript's classes (ASCII `\b` and `/i`, `\s`, `trim()`), which a
//! clean tree needed already. The one thing a tree with an error adds is the
//! reference's `parse_error` warning when no symbol survived
//! (`tree::no_symbols_warning`: COBOL has no re-export imports, so the count
//! is the nodes other than the file).
//!
//! Linear where the reference is not: `derefSameFileValue` scans every node
//! extracted so far for each EXEC block that names its target through a data
//! item; here the first variable / field / constant of each upper-cased name
//! is indexed as it is created (the reference returns the FIRST match in
//! emission order, which is the first one indexed). `groupEnd` and
//! `regionEnd` are ported as written: a scan from a header stops at the next
//! header, and one from a data item at the next item of its level or above,
//! so the scans cover each entry a bounded number of times (level numbers
//! are at most two digits, so a chain of nested groups is under 100 deep).

use crate::buffers::{
    build_meta, edge_kind_index, node_kind_index, Arena, BoolFlags, EdgeRow, EmitOut, NodeRow,
    RefRow, Tables, FLAG_IS_EXPORTED, NONE, NONE_STR,
};
use crate::ids;
use crate::textutil as util;
use regex::Regex;
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::OnceLock;
use crate::tree::{Node, Parser, TreeCursor};

// --- the reference's regular expressions (cobol.ts:37-45, 259) -------------
// They are non-unicode JS regexes with the `i` flag. Without `u`, `i` folds
// ASCII letters only (a character outside ASCII never canonicalizes to one),
// so letters are written as explicit `[Xx]` classes rather than with the
// regex crate's `(?i)`, whose Unicode folding matches U+212A KELVIN SIGN for
// `k` and U+017F for `s`. `\b` is JS's ASCII word boundary, `\s` JS's
// whitespace (util::JS_SPACE_CLASS), `[\s\S]` any character. The regex
// crate's leftmost-first semantics give the same match, lazy quantifiers and
// alternation order included, as a backtracking engine for these patterns.

/// EXEC CICS LINK/XCTL — program target, quoted literal or data name.
fn exec_cics_program_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        let s = util::JS_SPACE_CLASS;
        Regex::new(&format!(
            r#"(?-u:\b)(?:[Ll][Ii][Nn][Kk]|[Xx][Cc][Tt][Ll])(?-u:\b)(?s:.)*?(?-u:\b)[Pp][Rr][Oo][Gg][Rr][Aa][Mm]{s}*\({s}*(?:['"]([A-Za-z0-9$#@-]+)['"]|([A-Za-z0-9-]+)){s}*\)"#
        ))
        .expect("EXEC_CICS_PROGRAM_RE")
    })
}

/// EXEC CICS RETURN/START — next transaction, quoted literal or data name.
fn exec_cics_transid_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        let s = util::JS_SPACE_CLASS;
        Regex::new(&format!(
            r#"(?-u:\b)(?:[Rr][Ee][Tt][Uu][Rr][Nn]|[Ss][Tt][Aa][Rr][Tt])(?-u:\b)(?s:.)*?(?-u:\b)[Tt][Rr][Aa][Nn][Ss][Ii][Dd]{s}*\({s}*(?:['"]([A-Za-z0-9$#@]{{1,4}})['"]|([A-Za-z0-9-]+)){s}*\)"#
        ))
        .expect("EXEC_CICS_TRANSID_RE")
    })
}

/// EXEC SQL INCLUDE <member> — the SQL flavor of COPY.
fn exec_sql_include_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        let s = util::JS_SPACE_CLASS;
        Regex::new(&format!(
            r"(?-u:\b)[Ss][Qq][Ll](?-u:\b)(?s:.)*?(?-u:\b)[Ii][Nn][Cc][Ll][Uu][Dd][Ee]{s}+([A-Za-z0-9$#@-]+)"
        ))
        .expect("EXEC_SQL_INCLUDE_RE")
    })
}

/// The VALUE literal in a data item's signature ("PIC X(04) VALUE 'CB00'").
fn value_literal_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        let s = util::JS_SPACE_CLASS;
        Regex::new(&format!(r#"(?-u:\b)[Vv][Aa][Ll][Uu][Ee]{s}+['"]([A-Za-z0-9$#@-]+)['"]"#))
            .expect("VALUE_LITERAL_RE")
    })
}

/// `VALUE_LITERAL_RE.exec(signature)?.[1]`.
fn value_literal(signature: &str) -> Option<String> {
    value_literal_re().captures(signature).and_then(|c| c.get(1)).map(|m| m.as_str().to_string())
}

/// SPECIAL_REGISTER_RE (cobol.ts:259):
/// `/^(RETURN-CODE|SQLCODE|SQLSTATE|TALLY|EIB[A-Z-]+|DFH[A-Z-]+|WHEN-COMPILED|LENGTH|ADDRESS)$/i`
/// — ASCII case-insensitive, `$` the end of the name.
fn is_special_register(name: &str) -> bool {
    const WORDS: [&str; 7] = ["RETURN-CODE", "SQLCODE", "SQLSTATE", "TALLY", "WHEN-COMPILED", "LENGTH", "ADDRESS"];
    if WORDS.iter().any(|w| name.eq_ignore_ascii_case(w)) {
        return true;
    }
    let b = name.as_bytes();
    b.len() > 3
        && (b[..3].eq_ignore_ascii_case(b"EIB") || b[..3].eq_ignore_ascii_case(b"DFH"))
        && b[3..].iter().all(|c| c.is_ascii_alphabetic() || *c == b'-')
}

/// `/^[A-Za-z0-9$#@]{1,4}$/.test(tx)`.
fn is_transid(tx: &str) -> bool {
    (1..=4).contains(&tx.len()) && tx.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'$' | b'#' | b'@'))
}

/// collapse (cobol.ts:56): JS `\s+` runs to one space, JS `trim()`, then a
/// cut to `cap - 1` UTF-16 units plus `…` past `cap` (a bare `.slice`, so a
/// cut inside a surrogate pair stores U+FFFD, as SQLite stores the
/// reference's lone half).
fn collapse(text: &str) -> String {
    const CAP: usize = 120;
    let mut flat = String::with_capacity(text.len());
    let mut in_space = false;
    for c in text.chars() {
        if util::is_js_space(c) {
            if !in_space {
                flat.push(' ');
                in_space = true;
            }
        } else {
            flat.push(c);
            in_space = false;
        }
    }
    let flat = util::js_trim(&flat);
    if util::utf16_len(flat) > CAP {
        let mut out = util::slice_utf16_stored(flat, CAP - 1);
        out.push('…');
        out
    } else {
        flat.to_string()
    }
}

/// `.replace(/^['"]|['"]$/g, '')`: one leading and one trailing quote.
fn strip_quotes(s: &str) -> &str {
    let mut out = s;
    if out.starts_with('\'') || out.starts_with('"') {
        out = &out[1..];
    }
    if out.ends_with('\'') || out.ends_with('"') {
        out = &out[..out.len() - 1];
    }
    out
}

/// JS `parseInt(text, 10)`, NaN as None: leading JS whitespace, an optional
/// sign, then the decimal digits up to the first other character.
fn parse_int(text: &str) -> Option<f64> {
    let t = text.trim_start_matches(util::is_js_space);
    let (neg, rest) = match t.as_bytes().first() {
        Some(b'-') => (true, &t[1..]),
        Some(b'+') => (false, &t[1..]),
        _ => (false, t),
    };
    let digits: &str = &rest[..rest.bytes().take_while(|b| b.is_ascii_digit()).count()];
    if digits.is_empty() {
        return None;
    }
    let v: f64 = digits.parse().ok()?;
    Some(if neg { -v } else { v })
}

/// headerName (cobol.ts:366): "PARA-NAME." → "PARA-NAME"; "SEC-NAME
/// SECTION." → "SEC-NAME".
fn header_name(text: &str) -> &str {
    let t = util::js_trim(text);
    let t = util::js_trim(t.strip_suffix('.').unwrap_or(t));
    t.split(util::is_js_space).next().unwrap_or(t)
}

/// Levels 01, 66 and 77 always open at top level (cobol.ts:193).
fn is_top_level(level: f64) -> bool {
    level == 1.0 || level == 66.0 || level == 77.0
}

struct Scope {
    row: u32,
    /// The scope's own qualifiedName ("" for the file): buildQualifiedName
    /// joins the names of the non-file stack nodes, and each of those was
    /// created with the stack below it, so a child's is this plus its name.
    qn: String,
}

/// A node createNode made: its row, and its qualifiedName (the scope's, when
/// the caller pushes it).
struct Created {
    row: u32,
    qn: String,
}

struct DataItem<'t> {
    node: Node<'t>,
    level: f64,
    name: Option<&'t str>,
}

pub struct Walker<'t> {
    src: &'t str,
    file_path: &'t str,
    line_starts: util::LineStarts,
    arena: Arena,
    node_id_allocator: ids::NodeIdAllocator,
    tables: Tables,
    stack: Vec<Scope>,
    /// derefSameFileValue's answer per upper-cased name: the VALUE literal of
    /// the FIRST variable / field / constant node of that name (None when it
    /// has none), filled as those nodes are created (see the module doc).
    first_value: HashMap<String, Option<String>>,
    /// The cursor every child scan goes through (`reset` keeps its buffer).
    /// The helpers that borrow it only collect nodes and never call back into
    /// the walk, so no scan starts while another holds it.
    scratch: RefCell<TreeCursor<'t>>,
    /// A node list reused by emitWriteRefs (its targets) and PERFORM (its
    /// labels), taken out while in use; neither runs inside the other.
    targets: Vec<Node<'t>>,
}

pub fn extract(file_path: &str, source: &str) -> Result<EmitOut, String> {
    let grammar = crate::langs::grammar_for("cobol").ok_or("no cobol grammar")?;
    let t0 = std::time::Instant::now();
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language(cobol) failed: {e}"))?;
    let tree = crate::tree::parse(&mut parser, source, "cobol")?;

    let mut w = Walker {
        src: source,
        file_path,
        line_starts: util::line_starts(source),
        arena: Arena::default(),
        node_id_allocator: ids::NodeIdAllocator::default(),
        tables: Tables::default(),
        stack: Vec::new(),
        first_value: HashMap::new(),
        scratch: RefCell::new(tree.root_node().walk()),
        targets: Vec::new(),
    };

    // File node (tree-sitter.ts:1193-1209) — cobol has no getBodyDocstring.
    // endLine counts the lines of the preParsed text, which keeps every line.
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
    w.stack.push(Scope { row: 0, qn: String::new() });

    // extractFilePackage returns null (no packageTypes); the fn-ref and
    // value-ref flushes are no-ops (no FN_REF_SPECS entry, not in
    // VALUE_REF_LANGS), flushPascalReads holds nothing, and
    // commonJsRequireRefs is language-gated off.
    let mut cursor = tree.root_node().walk();
    w.visit(&mut cursor);
    w.stack.pop();

    // TreeSitterExtractor.extract's warning for a tree with an error that
    // produced no symbol: every node but the file is one (COBOL has no
    // re-export imports to discount).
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
    fn end_line_of(&self, node: Node) -> u32 {
        node.end_position().row as u32 + 1
    }
    fn col_of(&self, node: Node) -> u32 {
        util::col16(self.src, &self.line_starts, node.start_position().row, node.start_byte())
    }
    fn end_col_of(&self, node: Node) -> u32 {
        util::col16(self.src, &self.line_starts, node.end_position().row, node.end_byte())
    }
    /// currentScope (cobol.ts:61): the stack top's row.
    fn current_scope(&self) -> Option<u32> {
        self.stack.last().map(|s| s.row)
    }

    // --- child scans through the scratch cursor ---------------------------

    /// `node.namedChildren`.
    fn named_children(&self, node: Node<'t>) -> Vec<Node<'t>> {
        let mut out = Vec::new();
        let mut c = self.scratch.borrow_mut();
        c.reset(node);
        if c.goto_first_child() {
            loop {
                let n = c.node();
                if n.is_named() {
                    out.push(n);
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
        out
    }

    /// Append the named children of `kind` to `out`, in order.
    fn named_children_of_kind_into(&self, node: Node<'t>, kind: &str, out: &mut Vec<Node<'t>>) {
        let mut c = self.scratch.borrow_mut();
        c.reset(node);
        if c.goto_first_child() {
            loop {
                let n = c.node();
                if n.is_named() && n.kind() == kind {
                    out.push(n);
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// The first named child of `kind`.
    fn first_named(&self, node: Node<'t>, kind: &str) -> Option<Node<'t>> {
        let mut c = self.scratch.borrow_mut();
        c.reset(node);
        if c.goto_first_child() {
            loop {
                let n = c.node();
                if n.is_named() && n.kind() == kind {
                    return Some(n);
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
        None
    }

    /// The first `level_number` and the first `entry_name` named child of a
    /// data_description (walkDataEntries' two `namedChildren.find`s).
    fn level_and_name(&self, node: Node<'t>) -> (Option<Node<'t>>, Option<Node<'t>>) {
        let (mut level, mut name) = (None, None);
        let mut c = self.scratch.borrow_mut();
        c.reset(node);
        if c.goto_first_child() {
            loop {
                let n = c.node();
                if n.is_named() {
                    match n.kind() {
                        "level_number" if level.is_none() => level = Some(n),
                        "entry_name" if name.is_none() => name = Some(n),
                        _ => {}
                    }
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
        (level, name)
    }

    /// Whether any child sits in `field` (`childrenForFieldName(f).length > 0`).
    fn has_field_child(&self, node: Node<'t>, field: &str) -> bool {
        let mut c = self.scratch.borrow_mut();
        c.reset(node);
        if c.goto_first_child() {
            loop {
                if c.field_name() == Some(field) {
                    return true;
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
        false
    }

    /// Append `childrenForFieldName(field)` (named or not, in order) to `out`.
    fn field_children_into(&self, node: Node<'t>, field: &str, out: &mut Vec<Node<'t>>) {
        let mut c = self.scratch.borrow_mut();
        c.reset(node);
        if c.goto_first_child() {
            loop {
                if c.field_name() == Some(field) {
                    out.push(c.node());
                }
                if !c.goto_next_sibling() {
                    break;
                }
            }
        }
    }

    /// targetBaseName (cobol.ts:262): `target` itself when it is a WORD, else
    /// the first WORD a pre-order walk over named children reaches.
    fn target_base_name(&self, target: Node<'t>) -> Option<Node<'t>> {
        if target.kind() == "WORD" {
            return Some(target);
        }
        let mut c = self.scratch.borrow_mut();
        c.reset(target);
        if !c.goto_first_child() {
            return None;
        }
        loop {
            let n = c.node();
            if n.is_named() {
                if n.kind() == "WORD" {
                    return Some(n);
                }
                if c.goto_first_child() {
                    continue;
                }
            }
            // Next sibling, climbing until there is one; the cursor's root
            // (`target`) has none.
            loop {
                if c.goto_next_sibling() {
                    break;
                }
                if !c.goto_parent() {
                    return None;
                }
            }
        }
    }

    // --- output -----------------------------------------------------------

    /// addRef (cobol.ts:86): nothing without a source node or a name.
    fn add_ref(&mut self, from: Option<u32>, name: &str, kind: &str, at: Node) {
        let Some(from_row) = from else { return };
        if name.is_empty() {
            return;
        }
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

    // --- createNode (tree-sitter.ts:2235-2314) ---------------------------
    // The hook passes at most `endLine` and `signature` in extra; the rest is
    // createNode's own: name and position from the node, qualifiedName from
    // the stack, a contains edge from the stack top. No resolveBody hook (the
    // endLine body extension is dead), no extractModifiers, no value-ref
    // capture that reaches output (cobol is not in VALUE_REF_LANGS).

    fn create_node(
        &mut self,
        kind: &'static str,
        name: &str,
        node: Node<'t>,
        end_line: Option<u32>,
        signature: Option<&str>,
    ) -> Option<Created> {
        if name.is_empty() {
            return None;
        }
        let start_line = self.line_of(node);
        let column = self.col_of(node);
        let id = self.node_id_allocator.generate(self.file_path, kind, name, start_line, column);

        let parent = self.stack.last().expect("the file node is always on the stack");
        let parent_row = parent.row;
        let qualified = if parent.qn.is_empty() { name.to_string() } else { format!("{}::{}", parent.qn, name) };

        let name_ref = self.arena.put(name);
        let qn_ref = self.arena.put(&qualified);
        let id_ref = self.arena.put(&id);
        let sig_ref = match signature {
            Some(s) => self.arena.put(s),
            None => NONE_STR,
        };
        let row = self.tables.push_node(&NodeRow {
            kind: node_kind_index(kind).unwrap(),
            visibility: 0,
            flags: BoolFlags::default(),
            start_line,
            end_line: end_line.unwrap_or_else(|| self.end_line_of(node)),
            start_column: column,
            end_column: self.end_col_of(node),
            name: name_ref,
            qualified_name: qn_ref,
            id: id_ref,
            docstring: NONE_STR,
            signature: sig_ref,
            decorators: NONE_STR,
            type_parameters: NONE_STR,
            return_type: NONE_STR,
            extra_json: NONE_STR,
        });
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

        // derefSameFileValue's index: the first data node of each name.
        if matches!(kind, "variable" | "field" | "constant") {
            // `node.signature ? VALUE_LITERAL_RE.exec(signature) : null`, kept
            // for the first node of the name only.
            self.first_value
                .entry(name.to_uppercase())
                .or_insert_with(|| signature.filter(|s| !s.is_empty()).and_then(value_literal));
        }
        Some(Created { row, qn: qualified })
    }

    fn push_scope(&mut self, created: Created) {
        self.stack.push(Scope { row: created.row, qn: created.qn });
    }

    // --- the walk (tree-sitter.ts:1749-1768, 2222-2229) -------------------
    // Hook first (consumed → return; scanFnRefSubtree is a no-op without an
    // fn-ref spec). Every ladder branch is dead for cobol (all type lists
    // empty, no COBOL kind among the kinds the ladder names, no language
    // branch), so an unconsumed node just recurses over its named children.
    // One cursor serves the whole walk (`cursor` is at the visited node on
    // entry and on return).

    fn visit(&mut self, cursor: &mut TreeCursor<'t>) {
        stack_guard!();
        let node = cursor.node();
        if self.hook(node, cursor) {
            return;
        }
        self.visit_named_children(cursor);
    }

    /// `for (const child of node.namedChildren) visitNode(child)` for the
    /// cursor's node.
    fn visit_named_children(&mut self, cursor: &mut TreeCursor<'t>) {
        stack_guard!();
        if cursor.goto_first_child() {
            loop {
                if cursor.node().is_named() {
                    self.visit(cursor);
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
            cursor.goto_parent();
        }
    }

    /// The visitNode hook (cobol.ts:486-526). Returns true when consumed.
    fn hook(&mut self, node: Node<'t>, cursor: &mut TreeCursor<'t>) -> bool {
        stack_guard!();
        match node.kind() {
            "program_definition" => {
                let module = match self.program_name(node) {
                    Some(name) if !name.is_empty() => self.create_node("module", name, node, None, None),
                    _ => None,
                };
                let pushed = module.is_some();
                if let Some(m) = module {
                    self.push_scope(m);
                }
                self.visit_named_children(cursor);
                if pushed {
                    self.stack.pop();
                }
                true
            }
            "procedure_division" => {
                let children = self.named_children(node);
                let end = self.end_line_of(node);
                self.walk_procedure_children(&children, end);
                true
            }
            "working_storage_section" | "record_description_list" => {
                let entries = self.named_children(node);
                self.walk_data_entries(&entries);
                true
            }
            "copybook_fragment" => {
                let children = self.named_children(node);
                if children.iter().any(|c| c.kind() == "record_description_list") {
                    self.visit_named_children(cursor);
                } else {
                    // Procedure copybook: paragraphs + statements, flat under the fragment.
                    let end = self.end_line_of(node);
                    self.walk_procedure_children(&children, end);
                }
                true
            }
            "copy_statement" => {
                self.handle_copy(node);
                true
            }
            "exec_statement" => {
                let scope = self.current_scope();
                self.handle_exec(node, scope);
                true
            }
            _ => false,
        }
    }

    /// programName (cobol.ts:425): identification_division > program_name,
    /// JS-trimmed, one quote off each end, one trailing `.` off.
    fn program_name(&self, program: Node<'t>) -> Option<&'t str> {
        let id_div = self.first_named(program, "identification_division")?;
        let name_node = self.first_named(id_div, "program_name")?;
        let name = strip_quotes(util::js_trim(self.text(name_node)));
        Some(name.strip_suffix('.').unwrap_or(name))
    }

    /// handleCopy (cobol.ts:104): COPY <book> — an import node and an
    /// `imports` ref from the stack top.
    fn handle_copy(&mut self, node: Node<'t>) {
        let Some(book) = node.child_by_field_name("book") else { return };
        let name = strip_quotes(util::js_trim(self.text(book)));
        if name.is_empty() {
            return;
        }
        let signature = collapse(self.text(node));
        self.create_node("import", name, node, None, Some(&signature));
        let scope = self.current_scope();
        self.add_ref(scope, name, "imports", node);
    }

    /// derefSameFileValue (cobol.ts:125): the VALUE literal of the first data
    /// node named `name` (ignoring case), from the index create_node keeps.
    fn deref_same_file_value(&self, name: &str) -> Option<String> {
        self.first_value.get(&name.to_uppercase()).cloned().flatten()
    }

    /// handleExec (cobol.ts:144): CICS LINK/XCTL program, CICS RETURN/START
    /// transaction, SQL INCLUDE member, mined from the block's text.
    fn handle_exec(&mut self, node: Node<'t>, from: Option<u32>) {
        let text = self.text(node);
        if let Some(c) = exec_cics_program_re().captures(text) {
            let program = match (c.get(1), c.get(2)) {
                (Some(lit), _) => Some(lit.as_str().to_string()),
                (None, Some(data)) => self.deref_same_file_value(data.as_str()),
                _ => None,
            };
            if let Some(p) = program.filter(|p| !p.is_empty()) {
                self.add_ref(from, &p, "calls", node);
            }
        }
        if let Some(c) = exec_cics_transid_re().captures(text) {
            let tx = match (c.get(1), c.get(2)) {
                (Some(lit), _) => Some(lit.as_str().to_string()),
                (None, Some(data)) => self.deref_same_file_value(data.as_str()),
                _ => None,
            };
            if let Some(tx) = tx.filter(|t| is_transid(t)) {
                let name = format!("cics-transid:{}", tx.to_ascii_uppercase());
                self.add_ref(from, &name, "calls", node);
            }
        }
        if let Some(member) = exec_sql_include_re().captures(text).and_then(|c| c.get(1)) {
            let member = member.as_str();
            let signature = collapse(text);
            self.create_node("import", member, node, None, Some(&signature));
            let scope = from.or_else(|| self.current_scope());
            self.add_ref(scope, member, "imports", node);
        }
    }

    /// walkDataEntries (cobol.ts:177): a run of DATA DIVISION entries. Level
    /// numbers drive nesting: an entry closes every open entry of its level
    /// or deeper; 88-level condition names hang off the open item as
    /// constants and never open a scope.
    fn walk_data_entries(&mut self, entries: &[Node<'t>]) {
        let items: Vec<Option<DataItem<'t>>> = entries
            .iter()
            .map(|&e| {
                if e.kind() != "data_description" {
                    return None;
                }
                let (level_node, name_node) = self.level_and_name(e);
                // `Number.isFinite(level) ? level : 1`.
                let level = level_node
                    .and_then(|n| parse_int(self.text(n)))
                    .filter(|l| l.is_finite())
                    .unwrap_or(1.0);
                let name = name_node.map(|n| util::js_trim(self.text(n)));
                Some(DataItem { node: e, level, name })
            })
            .collect();

        // A group item extends to the last entry before the next one of its
        // level or above (cobol.ts:196).
        let group_end = |i: usize| -> u32 {
            let me = items[i].as_ref().expect("a data item");
            let mut end = self.end_line_of(me.node);
            for it in items[i + 1..].iter().flatten() {
                if it.level != 88.0 && (it.level <= me.level || is_top_level(it.level)) {
                    break;
                }
                end = end.max(self.end_line_of(it.node));
            }
            end
        };
        let ends: Vec<Option<u32>> = (0..items.len())
            .map(|i| match &items[i] {
                Some(it) if it.level != 88.0 && it.name.is_some_and(|n| !n.is_empty() && !n.eq_ignore_ascii_case("FILLER")) => {
                    Some(group_end(i))
                }
                _ => None,
            })
            .collect();

        let mut open: Vec<f64> = Vec::new();
        let mut pushed = 0usize;
        for (i, &entry) in entries.iter().enumerate() {
            match entry.kind() {
                "copy_statement" => {
                    self.handle_copy(entry);
                    continue;
                }
                "exec_statement" => {
                    let scope = self.current_scope();
                    self.handle_exec(entry, scope);
                    continue;
                }
                _ => {}
            }
            let Some(item) = &items[i] else { continue };
            let is_condition = item.level == 88.0;
            if !is_condition {
                let to = if is_top_level(item.level) { 0.0 } else { item.level };
                while open.last().is_some_and(|&l| l >= to) {
                    open.pop();
                    self.stack.pop();
                    pushed -= 1;
                }
            }
            // FILLER / unnamed entries carry no symbol; they only occupy layout space.
            let Some(name) = item.name.filter(|n| !n.is_empty() && !n.eq_ignore_ascii_case("FILLER")) else {
                continue;
            };
            let kind = if is_condition { "constant" } else if open.is_empty() { "variable" } else { "field" };
            let end_line = if is_condition { self.end_line_of(item.node) } else { ends[i].expect("a group end") };
            let signature = collapse(self.text(item.node));
            let created = self.create_node(kind, name, item.node, Some(end_line), Some(&signature));
            if let Some(c) = created {
                if !is_condition {
                    self.push_scope(c);
                    open.push(item.level);
                    pushed += 1;
                }
            }
        }
        for _ in 0..pushed {
            self.stack.pop();
        }
    }

    /// walkProcedureChildren (cobol.ts:376): the flat PROCEDURE DIVISION (or
    /// a procedure copybook): section / paragraph extents rebuilt from the
    /// header positions, the statements between headers attributed to the
    /// open paragraph. Paragraphs are never pushed; sections are.
    fn walk_procedure_children(&mut self, children: &[Node<'t>], division_end_line: u32) {
        // 1-based last line of the region started at children[i].
        let region_end = |i: usize, sections_only: bool| -> u32 {
            for c in &children[i + 1..] {
                let k = c.kind();
                if k == "section_header" || (!sections_only && k == "paragraph_header") {
                    // Header starts at 0-based row R → the region ends on 1-based line R.
                    return (c.start_position().row as u32).max(children[i].start_position().row as u32 + 1);
                }
            }
            division_end_line
        };

        let mut current_fn = self.current_scope();
        let mut section_pushed = false;
        // collectRefs' recursion runs on its own cursor, one per division.
        let mut cursor: Option<TreeCursor<'t>> = None;
        for (i, &child) in children.iter().enumerate() {
            match child.kind() {
                "section_header" => {
                    if section_pushed {
                        self.stack.pop();
                        section_pushed = false;
                    }
                    let end = region_end(i, true);
                    let name = header_name(self.text(child));
                    if let Some(c) = self.create_node("function", name, child, Some(end), Some("SECTION")) {
                        current_fn = Some(c.row);
                        self.push_scope(c);
                        section_pushed = true;
                    }
                }
                "paragraph_header" => {
                    let end = region_end(i, false);
                    let name = header_name(self.text(child));
                    if let Some(c) = self.create_node("function", name, child, Some(end), None) {
                        current_fn = Some(c.row);
                    }
                }
                _ => {
                    let c = match cursor.as_mut() {
                        Some(c) => {
                            c.reset(child);
                            c
                        }
                        None => cursor.insert(child.walk()),
                    };
                    self.collect_refs(c, current_fn);
                }
            }
        }
        if section_pushed {
            self.stack.pop();
        }
    }

    /// collectRefs (cobol.ts:302): call / import / write references from a
    /// statement subtree, from the open paragraph or section (or the program
    /// when none is open). `cursor` is at the node on entry and on return.
    fn collect_refs(&mut self, cursor: &mut TreeCursor<'t>, from: Option<u32>) {
        stack_guard!();
        let node = cursor.node();
        match node.kind() {
            "move_statement" => self.emit_write_refs(node, &["dst"], from),
            "add_statement" => self.emit_write_refs(node, &["to", "giving"], from),
            "compute_statement" => self.emit_write_refs(node, &["left"], from),
            "subtract_statement" => {
                // SUBTRACT x FROM t — `from` is the target; with GIVING, `giving` is.
                let field = if self.has_field_child(node, "giving") { "giving" } else { "from" };
                self.emit_write_refs(node, &[field], from);
            }
            "perform_statement_call_proc" => {
                // PERFORM A [THRU B] — every label is a paragraph/section call target.
                if let Some(proc_) = node.child_by_field_name("procedure") {
                    let mut labels = std::mem::take(&mut self.targets);
                    labels.clear();
                    self.named_children_of_kind_into(proc_, "label", &mut labels);
                    for &label in &labels {
                        let name = util::js_trim(self.text(label));
                        self.add_ref(from, name, "calls", label);
                    }
                    self.targets = labels;
                }
            }
            "call_statement" => {
                // CALL 'PROG' — a static cross-program call; CALL data-name is
                // dynamic dispatch and skipped.
                if let Some(x) = node.child_by_field_name("x") {
                    if x.kind() == "string" {
                        let name = util::js_trim(strip_quotes(self.text(x)));
                        self.add_ref(from, name, "calls", x);
                    }
                }
            }
            "goto_statement" => {
                if let Some(to) = node.child_by_field_name("to") {
                    let name = util::js_trim(self.text(to));
                    self.add_ref(from, name, "calls", to);
                }
            }
            "exec_statement" => self.handle_exec(node, from),
            "copy_statement" => self.handle_copy(node),
            _ => {
                if cursor.goto_first_child() {
                    loop {
                        if cursor.node().is_named() {
                            self.collect_refs(cursor, from);
                        }
                        if !cursor.goto_next_sibling() {
                            break;
                        }
                    }
                    cursor.goto_parent();
                }
            }
        }
    }

    /// emitWriteRefs (cobol.ts:280): a `references` ref for every data item
    /// the statement writes — the base WORD of each target in `fields`, field
    /// by field, special registers skipped.
    fn emit_write_refs(&mut self, statement: Node<'t>, fields: &[&str], from: Option<u32>) {
        let mut targets = std::mem::take(&mut self.targets);
        targets.clear();
        for field in fields {
            self.field_children_into(statement, field, &mut targets);
        }
        for &target in &targets {
            let Some(word) = self.target_base_name(target) else { continue };
            let name = util::js_trim(self.text(word));
            if name.is_empty() || is_special_register(name) {
                continue;
            }
            self.add_ref(from, name, "references", word);
        }
        self.targets = targets;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_int_is_javascripts() {
        assert_eq!(parse_int("01"), Some(1.0));
        assert_eq!(parse_int(" 88"), Some(88.0));
        assert_eq!(parse_int("7A"), Some(7.0));
        assert_eq!(parse_int("\u{FEFF}5"), Some(5.0));
        assert_eq!(parse_int("-3"), Some(-3.0));
        assert_eq!(parse_int(""), None);
        assert_eq!(parse_int("X"), None);
    }

    #[test]
    fn header_names() {
        assert_eq!(header_name("MAIN-PARA."), "MAIN-PARA");
        assert_eq!(header_name("CALC SECTION."), "CALC");
        assert_eq!(header_name("  X  .  "), "X");
        assert_eq!(header_name("."), "");
        assert_eq!(header_name("A\u{3000}SECTION."), "A");
    }

    #[test]
    fn special_registers() {
        for n in ["RETURN-CODE", "sqlcode", "EIBAID", "eib-x", "DFHCOMMAREA", "Length"] {
            assert!(is_special_register(n), "{n}");
        }
        for n in ["EIB", "DFH", "EIB1", "WS-A", "LENGTHS", "EIB\u{17F}"] {
            assert!(!is_special_register(n), "{n}");
        }
    }

    #[test]
    fn collapse_cuts_in_utf16_units() {
        assert_eq!(collapse("  01   X\n   PIC 9 "), "01 X PIC 9");
        let long = "A".repeat(130);
        let c = collapse(&long);
        assert_eq!(util::utf16_len(&c), 120);
        assert!(c.ends_with('…'));
        // A surrogate pair across the cut keeps U+FFFD, as SQLite stores it.
        let s = format!("{}\u{1F600}{}", "A".repeat(118), "B".repeat(10));
        assert_eq!(collapse(&s), format!("{}\u{FFFD}…", "A".repeat(118)));
    }

    #[test]
    fn regexes_fold_ascii_only() {
        assert!(exec_cics_program_re().is_match("EXEC CICS link program('A') END-EXEC"));
        // U+212A KELVIN SIGN is no `K` to a non-unicode JS regex.
        assert!(!exec_cics_program_re().is_match("EXEC CICS LIN\u{212A} PROGRAM('A') END-EXEC"));
        assert!(!exec_sql_include_re().is_match("EXEC \u{17F}QL INCLUDE X END-EXEC"));
        let c = exec_cics_transid_re().captures("EXEC CICS RETURN TRANSID ( 'AB1' ) END-EXEC").unwrap();
        assert_eq!(c.get(1).map(|m| m.as_str()), Some("AB1"));
        assert_eq!(value_literal("01 X PIC X(4) value \"CB00\""), Some("CB00".to_string()));
        assert_eq!(strip_quotes("'"), "");
        assert_eq!(strip_quotes("''"), "");
        assert_eq!(strip_quotes("\"AB'"), "AB");
    }
}
