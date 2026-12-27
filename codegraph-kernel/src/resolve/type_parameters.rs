//! `src/resolution/type-parameters.ts`, statement for statement: a name an
//! enclosing declaration declares as a TYPE PARAMETER means that parameter
//! (`gateTypeParameter`, at `resolveOne`'s seam), Scala's value parameters and
//! member scope, a C++ name qualified by a template parameter; and
//! `typeParametersInScope` (a leaf the override filter calls).
//!
//! Every offset is a UTF-16 unit; a head is the declaration's lines joined by
//! `\n` as the reference joins them (`lines` are the resolver's
//! `getFileLines`, split on `/\r?\n/`, or `readFile`'s text split so).
//!
//! **Patterns**, each by hand beside its source (none through the regex layer,
//! none built at run time but the Scala import test, below):
//! - `/^[A-Za-z_]\w*$/`, `/^[A-Z][A-Za-z0-9_]*$/`, `/^([A-Za-z_]\w*)::/`
//!   (`\w*` is followed by `::`, which it cannot hold: only the whole run);
//! - `/[ \t]/`, `/[\s(,]/`, `/\s/`, `/[\w$]/`: one unit;
//! - `/\.\s*$/` on the line before the column: the last unit that is not white space is a dot;
//! - the annotation prefix `/^\s*(?:@[\w.]+(?:\([^()]*\))?\s*)+/` (`strip_annotation_prefix`):
//!   every run is followed by a unit it cannot hold, so each iteration is the
//!   greedy one, and a failed iteration ends the loop where the one before
//!   ended (the `+` exits at once: nothing follows it in the pattern); no
//!   iteration at all is no match, and the item keeps its leading white space;
//! - the type parameter `/^\s*(?:(?:in|out|reified|const|typename|class|struct)\s+|[+\-']\s*)*([A-Za-z_]\w*)/`
//!   and the value parameter `/^\s*(?:(?:implicit|…|erased)\s+)*([A-Za-z_]\w*)\s*:/`
//!   (`param_after_modifiers`): each iteration of the loop is the one
//!   alternative that matches at its start (no two share a prefix that a
//!   blank run follows), with its whole blank run (a blank given back is where
//!   the next item is wanted); when the name does not follow the last
//!   iteration the engine gives iterations back one at a time and tries the
//!   name at each start, so a modifier is the name when nothing usable follows
//!   it (`class <`, `val : T`);
//! - C++'s `/([A-Za-z_]\w*)\s*$/` (`last_word`): the word run that ends where
//!   the trailing blanks start, from its first `[A-Za-z_]` (the leftmost start
//!   from which `\w*` reaches that run's end);
//! - the default's type `/([A-Za-z_]\w*)\s*(?:<[\s\S]*>)?\s*$/` (`default_type`):
//!   the first word run (from its first `[A-Za-z_]`) after which come blanks
//!   and the end, or blanks, a `<`, and a last unit before the trailing blanks
//!   that is a `>` after it (`[\s\S]*` gives back to the last `>`);
//! - the Go receiver `/^\s*func\s*\(\s*(?:[A-Za-z_]\w*\s+)?\*?\s*[A-Za-z_]\w*\s*\[/`
//!   (`go_receiver_bracket`): the optional name tried first, then without;
//! - `/\btemplate\s*</g`: each `template` at a word start, blanks, a `<`.
//!
//! **Built from the project's data**: the Scala import test,
//! ``new RegExp(`\bimport\s+[\w.]*\b${owner}\.(?:_|\*|given\b|\{[^}]*\b(?:_|\*|${target})\b[^}]*\}|${target}\b)`)``,
//! tested only when both names are `/^[A-Za-z_]\w*$/` (`scala_imports`, by
//! hand, for any pair of names: see its comment).
//!
//! **Where the reference reads more than the text** (the port gives the same
//! answers in time linear in the head): `matchingBracket` and `splitTopLevel`
//! read from each `<` of a head to its close, and a declaration that nests
//! `<` (`< < < … > > >` before its name, `template <template <…` above it)
//! reads the nested text once per level, copying each item; the port matches
//! every bracket of a text in one pass (`Brackets`) and reads an item only as
//! far as its patterns read it, holding a C++ default as a span of the text.
//!
//! **Quirks kept**: a type parameter list after the name is read only after
//! blanks and tabs; one before the name only at a `<` after a blank, `(` or
//! `,`; C++ reads parameters only from `template <…>` lines (up to three lines
//! above the node's first), each named by its last word before `=`, which may
//! be a modifier's (`class` and `struct` are skipped, `typename` too), the
//! default kept trimmed, a later parameter of the same name replacing it; the
//! other languages keep the first of a name and skip `typename` and `class`
//! but not `struct`; a bracket list stops (no parameters) at a `{` or `;`
//! anywhere inside it, at any depth; a `[…]` list counts `[` and `(`, a `<…>`
//! list also `<`, and its `>` after `-` or `=` closes nothing; a close of the
//! wrong kind at depth 0 is no list; the annotation prefix is taken off only
//! when it starts the item (after blanks), and a modifier with nothing usable
//! after it is the name; Scala's value parameter needs a `:` after its name;
//! the C++ qualifier's template default is judged by the second-to-last
//! segment of the target's qualified name; a Scala name in a line that
//! `getFileLines` does not hold is read from `readFile`'s text split on
//! `/\r?\n/` (the same line, unless the two members answer differently).

use super::context::Context;
use super::js;
use super::node::Node;
use super::nodes_around::nodes_around_line;
use super::outcome::Ref;
use super::seam_gates::{branch, is_ident_start, is_word_dollar, join_lines, lines_of, memos_of, occurrences, GateInput, GateOutcome, SeamMemos};
use crate::jstext::{is_space, is_word};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

pub const GENERIC_LANGUAGES: [&str; 13] =
    ["scala", "java", "kotlin", "csharp", "typescript", "tsx", "swift", "rust", "dart", "go", "cpp", "vbnet", "arkts"];
/// Where a reference names a type.
pub const TYPE_REF_KINDS: [&str; 4] = ["references", "type_of", "returns", "instantiates"];
/// Declarations that can carry type parameters.
pub const DECLARATION_KINDS: [&str; 11] = ["class", "struct", "interface", "trait", "protocol", "enum", "type_alias", "function", "method", "union", "module"];
/// How far past a declaration's first line its head can run.
pub const HEAD_LINES: f64 = 40.0;
const SCALA_OWNER_KINDS: [&str; 6] = ["class", "trait", "module", "interface", "struct", "enum"];
const SCALA_TYPE_KINDS: [&str; 6] = ["class", "trait", "interface", "struct", "enum", "type_alias"];

#[allow(non_snake_case)]
#[inline]
const fn U(b: u8) -> u16 {
    b as u16
}

/// A default a C++ head gives a parameter (`= TcParser`): a span of the text
/// it was read from, already trimmed.
#[derive(Clone, Debug)]
pub struct DefaultSpan {
    pub text: Rc<Vec<u16>>,
    pub start: usize,
    pub end: usize,
}

impl DefaultSpan {
    pub fn units(&self) -> &[u16] {
        &self.text[self.start..self.end]
    }
}

/// `declaredTypeParameters`' Map: the names in the order first set, each
/// with its default (`set` on a held name keeps its place).
#[derive(Default, Debug)]
pub struct TypeParams {
    order: Vec<Vec<u16>>,
    map: HashMap<Vec<u16>, Option<DefaultSpan>>,
}

impl TypeParams {
    pub fn has(&self, name: &[u16]) -> bool {
        self.map.contains_key(name)
    }
    pub fn get(&self, name: &[u16]) -> Option<&Option<DefaultSpan>> {
        self.map.get(name)
    }
    pub fn keys(&self) -> impl Iterator<Item = &Vec<u16>> {
        self.order.iter()
    }
    pub fn len(&self) -> usize {
        self.order.len()
    }
    pub fn is_empty(&self) -> bool {
        self.order.is_empty()
    }
    fn set(&mut self, name: &[u16], default: Option<DefaultSpan>) {
        if let Some(v) = self.map.get_mut(name) {
            *v = default;
        } else {
            self.order.push(name.to_vec());
            self.map.insert(name.to_vec(), default);
        }
    }
}

/// `/^[A-Za-z_]\w*$/`.
pub fn is_identifier(s: &[u16]) -> bool {
    !s.is_empty() && is_ident_start(s[0]) && s[1..].iter().all(|&u| is_word(u))
}

fn is_identifier_str(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && (b[0].is_ascii_alphabetic() || b[0] == b'_') && b[1..].iter().all(|&c| c.is_ascii_alphanumeric() || c == b'_')
}

/// `/^[A-Z][A-Za-z0-9_]*$/`.
fn is_capitalized_name(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && b[0].is_ascii_uppercase() && b[1..].iter().all(|&c| c.is_ascii_alphanumeric() || c == b'_')
}

/// `/^([A-Za-z_]\w*)::/.exec(name)?.[1]`.
fn cpp_qualifier(name: &str) -> Option<&str> {
    let b = name.as_bytes();
    if b.is_empty() || !(b[0].is_ascii_alphabetic() || b[0] == b'_') {
        return None;
    }
    let mut k = 1;
    while k < b.len() && (b[k].is_ascii_alphanumeric() || b[k] == b'_') {
        k += 1;
    }
    (b.get(k) == Some(&b':') && b.get(k + 1) == Some(&b':')).then(|| &name[..k])
}

/// `enclosingDeclarations`: the declarations around a line, in the list's order.
pub fn enclosing_declarations(ctx: &dyn Context, file: &str, line: f64) -> Vec<Rc<Node>> {
    nodes_around_line(ctx, file, line)
        .iter()
        .filter(|n| DECLARATION_KINDS.contains(&n.kind) && n.start_line as f64 <= line && n.end_line as f64 >= line)
        .cloned()
        .collect()
}

/// `gateTypeParameter(resolved, ref, context)` for a `resolved` that is not null.
pub fn gate_type_parameter(input: &GateInput, r: &Ref, ctx: &dyn Context) -> GateOutcome {
    let memos = memos_of(ctx);
    let name_units: Vec<u16> = js::units(&r.reference_name);
    if r.language == "scala" && (r.reference_kind == "calls" || r.reference_kind == "references") && is_identifier_str(&r.reference_name) {
        for declaration in enclosing_declarations(ctx, &r.file_path, r.line) {
            if (declaration.kind == "function" || declaration.kind == "method") && declared_value_parameters(&declaration, ctx, &memos).contains(&name_units) {
                branch("gateTypeParameter:scala value parameter");
                return GateOutcome::Null;
            }
        }
    }
    // The result's target: the one handed over, or the type of that name in scope.
    let mut target_id = input.target_node_id.clone();
    let mut moved = false;
    if r.language == "scala" && !scala_member_in_scope(&target_id, r, ctx) {
        let Some(target) = ctx.get_node_by_id(&target_id).flatten() else {
            branch("gateTypeParameter:scala out of scope, no type");
            return GateOutcome::Null;
        };
        if !SCALA_TYPE_KINDS.contains(&target.kind) {
            branch("gateTypeParameter:scala out of scope, no type");
            return GateOutcome::Null;
        }
        let named: Vec<Rc<Node>> = ctx
            .get_nodes_by_name(&r.reference_name)
            .iter()
            .filter(|n| n.id != target.id && n.language == "scala" && SCALA_TYPE_KINDS.contains(&n.kind))
            .cloned()
            .collect();
        let in_scope: Vec<Rc<Node>> = named.into_iter().filter(|n| scala_member_in_scope(&n.id, r, ctx)).collect();
        let chosen = if in_scope.len() == 1 { in_scope.first() } else { in_scope.iter().find(|n| n.file_path == r.file_path) };
        let Some(chosen) = chosen else {
            branch("gateTypeParameter:scala out of scope, none in scope");
            return GateOutcome::Null;
        };
        target_id = chosen.id.clone();
        moved = true;
    }
    let result = |id: &str| if moved { GateOutcome::to(id) } else { GateOutcome::Keep };
    if r.language == "cpp" {
        if let Some(qualifier) = cpp_qualifier(&r.reference_name) {
            let q = js::units(qualifier);
            for declaration in enclosing_declarations(ctx, &r.file_path, r.line) {
                let parameters = declared_type_parameters(&declaration, ctx, &memos);
                let Some(fallback) = parameters.get(&q) else { continue };
                return if is_member_of_default(&target_id, fallback.as_ref(), ctx) {
                    branch("gateTypeParameter:cpp member of the default");
                    result(&target_id)
                } else {
                    branch("gateTypeParameter:cpp template parameter");
                    GateOutcome::Null
                };
            }
        }
    }
    let done = |why: &'static str| {
        branch(why);
        result(&target_id)
    };
    if !GENERIC_LANGUAGES.contains(&r.language.as_str()) || !TYPE_REF_KINDS.contains(&r.reference_kind.as_str()) {
        return done(if moved { "gateTypeParameter:scala retarget" } else { "gateTypeParameter:kept, no type reference" });
    }
    if !is_capitalized_name(&r.reference_name) {
        return done(if moved { "gateTypeParameter:scala retarget" } else { "gateTypeParameter:kept, not a capitalized name" });
    }
    for declaration in enclosing_declarations(ctx, &r.file_path, r.line) {
        if declared_type_parameters(&declaration, ctx, &memos).has(&name_units) {
            branch("gateTypeParameter:type parameter");
            return GateOutcome::Null;
        }
    }
    done(if moved { "gateTypeParameter:scala retarget" } else { "gateTypeParameter:kept, no type parameter of the name" })
}

/// `isMemberOfDefault`.
fn is_member_of_default(target_id: &str, fallback: Option<&DefaultSpan>, ctx: &dyn Context) -> bool {
    let Some(f) = fallback else { return false };
    let Some((a, b)) = default_type(f.units()) else { return false };
    let ty = &f.units()[a..b];
    let Some(Some(node)) = ctx.get_node_by_id(target_id) else { return false };
    let segments: Vec<&str> = node.qualified_name.split("::").collect();
    segments.len() >= 2 && js::units(segments[segments.len() - 2]) == ty
}

/// `/([A-Za-z_]\w*)\s*(?:<[\s\S]*>)?\s*$/.exec(f)?.[1]`, as a span of `f` (see the module comment).
pub fn default_type(f: &[u16]) -> Option<(usize, usize)> {
    let n = f.len();
    let last = (0..n).rev().find(|&k| !is_space(f[k]));
    let mut k = 0;
    while k < n {
        if !is_word(f[k]) {
            k += 1;
            continue;
        }
        let s = k;
        while k < n && is_word(f[k]) {
            k += 1;
        }
        let Some(p) = (s..k).find(|&x| is_ident_start(f[x])) else { continue };
        let mut r = k;
        while r < n && is_space(f[r]) {
            r += 1;
        }
        if r == n || (f[r] == U(b'<') && last.is_some_and(|g| g > r && f[g] == U(b'>'))) {
            return Some((p, k));
        }
    }
    None
}

/// `/\.\s*$/.test(s)`.
fn ends_with_dot(s: &[u16]) -> bool {
    s.iter().rposition(|&u| !is_space(u)).is_some_and(|k| s[k] == U(b'.'))
}

/// `context.getFileLines?.(f)?.[line - 1] ?? context.readFile(f)?.split(/\r?\n/)[line - 1]`.
fn line_of(ctx: &dyn Context, file: &str, line: f64) -> Option<Vec<u16>> {
    if let Some(Some(lines)) = ctx.get_file_lines(file) {
        if let Some(i) = js::index(lines.len(), line - 1.0) {
            return Some(lines[i].clone());
        }
    }
    let text = ctx.read_file(file)?;
    let lf = super::synth_utils::lines_of(&text);
    let i = js::index(lf.len(), line - 1.0)?;
    let mut l = lf.get(i)?;
    // `split(/\r?\n/)`: a line followed by `\n` loses the `\r` before it.
    if i + 1 < lf.len() && l.last() == Some(&U(b'\r')) {
        l = &l[..l.len() - 1];
    }
    Some(l.to_vec())
}

/// `scalaMemberInScope`, for a result whose target is `target_id`.
fn scala_member_in_scope(target_id: &str, r: &Ref, ctx: &dyn Context) -> bool {
    if !is_identifier_str(&r.reference_name) || r.reference_kind != "references" {
        return true;
    }
    let name = js::units(&r.reference_name);
    let Some(line) = line_of(ctx, &r.file_path, r.line) else { return true };
    if !js::starts_with_at(&line, &name, r.column) || ends_with_dot(js::slice(&line, 0.0, Some(r.column))) {
        return true;
    }
    let Some(Some(target)) = ctx.get_node_by_id(target_id) else { return true };
    if target.language != "scala" {
        return true;
    }
    let Some(cut) = target.qualified_name.rfind("::") else { return true };
    let owner_qn = &target.qualified_name[..cut];
    let containers: Vec<Rc<Node>> = ctx
        .get_nodes_by_qualified_name(owner_qn)
        .iter()
        .filter(|o| o.file_path == target.file_path && o.start_line <= target.start_line && o.end_line >= target.end_line)
        .cloned()
        .collect();
    let inside = |o: &Node| r.file_path == o.file_path && r.line >= o.start_line as f64 && r.line <= o.end_line as f64;
    if let Some(def) = containers.iter().find(|o| o.kind == "function" || o.kind == "method") {
        return inside(def);
    }
    let Some(owner) = containers.iter().find(|o| SCALA_OWNER_KINDS.contains(&o.kind)) else { return true };
    if inside(owner) {
        return true;
    }
    for around in enclosing_declarations(ctx, &r.file_path, r.line) {
        if !SCALA_OWNER_KINDS.contains(&around.kind) {
            continue;
        }
        if around.name == owner.name {
            return true;
        }
        if ctx.get_supertypes(&around.name, "scala").is_some_and(|s| s.iter().any(|x| *x == owner.name)) {
            return true;
        }
    }
    let text = ctx.read_file(&r.file_path);
    let text: &[u16] = text.as_deref().map_or(&[], |t| t);
    if is_identifier_str(&owner.name) && is_identifier_str(&target.name) {
        scala_imports(text, &js::units(&owner.name), &js::units(&target.name))
    } else {
        true
    }
}

/// The Scala import test (`scalaMemberInScope`), for names that are
/// `/^[A-Za-z_]\w*$/`:
/// `\bimport\s+[\w.]*\b${owner}\.(?:_|\*|given\b|\{[^}]*\b(?:_|\*|${target})\b[^}]*\}|${target}\b)`.
///
/// `test` asks whether a match starts anywhere. After `\bimport` and its whole
/// blank run (a blank given back leaves a blank where `[\w.]*\b` and the owner,
/// a word, are wanted), `[\w.]*` gives back over the run `R` of `[\w.]` units
/// that follows: the owner, then `.`, start at a place of `R` with a word
/// boundary before it, which is `R`'s start or a place after one of its dots.
/// From the unit after the owner's dot: `_`, `*`, `given` before a non-word
/// unit, the target before a non-word unit, or a `{` whose text up to the
/// first `}` holds `_` or the target with no word unit on either side or `*`
/// with one on both. Each occurrence list and the next `}` are read once, so
/// a test is linear in the text, whatever its imports.
pub fn scala_imports(text: &[u16], owner: &[u16], target: &[u16]) -> bool {
    let n = text.len();
    let mut owner_dot = owner.to_vec();
    owner_dot.push(U(b'.'));
    let owner_at: HashSet<usize> = occurrences(text, &owner_dot).into_iter().collect();
    if owner_at.is_empty() {
        return false;
    }
    let word_at = |k: usize| k < n && is_word(text[k]);
    let target_at: Vec<usize> = occurrences(text, target);
    let target_set: HashSet<usize> = target_at.iter().copied().collect();
    let t = target.len();
    // Inside braces: `\b(?:_|\*|target)\b`.
    let mut under = Vec::new();
    let mut star = Vec::new();
    for k in 0..n {
        let before = k > 0 && is_word(text[k - 1]);
        if text[k] == U(b'_') && !before && !word_at(k + 1) {
            under.push(k);
        } else if text[k] == U(b'*') && before && word_at(k + 1) {
            star.push(k);
        }
    }
    let named: Vec<usize> = target_at.iter().copied().filter(|&k| !(k > 0 && is_word(text[k - 1])) && !word_at(k + t)).collect();
    let mut next_close: Option<Vec<u32>> = None;
    let brace_holds = |q: usize, next_close: &mut Option<Vec<u32>>| -> bool {
        let nc = next_close.get_or_insert_with(|| {
            let mut v = vec![u32::MAX; n + 1];
            for k in (0..n).rev() {
                v[k] = if text[k] == U(b'}') { k as u32 } else { v[k + 1] };
            }
            v
        });
        let close = nc[q + 1];
        if close == u32::MAX {
            return false;
        }
        let close = close as usize;
        let first_from = |list: &Vec<usize>, len: usize| -> bool {
            let i = list.partition_point(|&x| x < q + 1);
            list.get(i).is_some_and(|&x| x + len <= close)
        };
        first_from(&under, 1) || first_from(&star, 1) || first_from(&named, t)
    };
    let import = js::units("import");
    for i in occurrences(text, &import) {
        if i > 0 && is_word(text[i - 1]) {
            continue;
        }
        let mut a = i + 6;
        if !(a < n && is_space(text[a])) {
            continue;
        }
        while a < n && is_space(text[a]) {
            a += 1;
        }
        let mut b = a;
        while b < n && (is_word(text[b]) || text[b] == U(b'.')) {
            b += 1;
        }
        let mut p = a;
        loop {
            if owner_at.contains(&p) {
                let q = p + owner.len() + 1;
                let given = js::units("given");
                let hit = q < n
                    && (text[q] == U(b'_')
                        || text[q] == U(b'*')
                        || (text[q..].starts_with(&given) && !word_at(q + 5))
                        || (text[q] == U(b'{') && brace_holds(q, &mut next_close))
                        || (target_set.contains(&q) && !word_at(q + t)));
                if hit {
                    return true;
                }
            }
            // The next place after a dot of the run.
            match (p..b).find(|&k| text[k] == U(b'.')) {
                Some(d) => p = d + 1,
                None => break,
            }
        }
    }
    false
}

/// `typeParametersInScope(node, context)`: the type parameters a declaration
/// and the declarations around it declare, in the order first seen.
pub fn type_parameters_in_scope(node: &Node, ctx: &dyn Context) -> Vec<Vec<u16>> {
    let memos = memos_of(ctx);
    type_parameters_in_scope_with(node, ctx, &memos)
}

pub fn type_parameters_in_scope_with(node: &Node, ctx: &dyn Context, memos: &SeamMemos) -> Vec<Vec<u16>> {
    let mut seen = HashSet::new();
    let mut names = Vec::new();
    for declaration in enclosing_declarations(ctx, &node.file_path, node.start_line as f64) {
        for name in declared_type_parameters(&declaration, ctx, memos).keys() {
            if seen.insert(name.clone()) {
                names.push(name.clone());
            }
        }
    }
    names
}

/// The head of a declaration: `lines.slice(startLine - 1, Math.min(endLine, startLine - 1 + HEAD_LINES)).join('\n')`.
fn head_of(lines: &[Vec<u16>], node: &Node) -> Vec<u16> {
    let start = node.start_line as f64 - 1.0;
    join_lines(lines, start, js::min(node.end_line as f64, start + HEAD_LINES), U(b'\n'))
}

/// `declaredTypeParameters`: memoized by node id (per context object).
pub fn declared_type_parameters(node: &Node, ctx: &dyn Context, memos: &SeamMemos) -> Rc<TypeParams> {
    if let Some(hit) = memos.type_parameters.borrow().declared.get(&node.id) {
        return hit.clone();
    }
    let names = Rc::new(match lines_of(ctx, &node.file_path) {
        Some(lines) => read_type_parameters(&lines, node),
        None => TypeParams::default(),
    });
    memos.type_parameters.borrow_mut().declared.insert(node.id.clone(), names.clone());
    names
}

/// The body of `declaredTypeParameters` once the lines are read.
pub fn read_type_parameters(lines: &[Vec<u16>], node: &Node) -> TypeParams {
    let mut names = TypeParams::default();
    let head = Rc::new(head_of(lines, node));
    let at = name_index(&head, &js::units(&node.name));
    let mut angle: Option<Brackets> = None;
    let mut square: Option<Brackets> = None;
    if let Some(at) = at {
        if node.language != "cpp" {
            let mut open = at + node.name.encode_utf16().count();
            while open < head.len() && (head[open] == U(b' ') || head[open] == U(b'\t')) {
                open += 1;
            }
            if open < head.len() && (head[open] == U(b'<') || head[open] == U(b'[')) {
                collect(&head, &mut angle, &mut square, open, head.len(), &mut names, false);
            }
            for i in 0..at {
                if head[i] == U(b'<') && (i == 0 || is_space(head[i - 1]) || head[i - 1] == U(b'(') || head[i - 1] == U(b',')) {
                    // `before = head.slice(0, at)`: a list that closes at or past `at` does not close in it.
                    collect(&head, &mut angle, &mut square, i, at, &mut names, false);
                }
            }
        }
    }
    if node.language == "go" && node.kind == "method" {
        if let Some(open) = go_receiver_bracket(&head) {
            collect(&head, &mut angle, &mut square, open, head.len(), &mut names, false);
        }
    }
    if node.language == "cpp" {
        let start = node.start_line as f64;
        let above = Rc::new(join_lines(lines, js::max(0.0, start - 3.0), start, U(b'\n')));
        let mut angle_above: Option<Brackets> = None;
        let mut unused: Option<Brackets> = None;
        let template = js::units("template");
        let mut from = 0;
        for i in occurrences(&above, &template) {
            if i < from || (i > 0 && is_word(above[i - 1])) {
                continue;
            }
            let mut j = i + template.len();
            while j < above.len() && is_space(above[j]) {
                j += 1;
            }
            if j < above.len() && above[j] == U(b'<') {
                collect(&above, &mut angle_above, &mut unused, j, above.len(), &mut names, true);
                from = j + 1;
            }
        }
    }
    names
}

/// `declaredValueParameters`: a Scala def's value parameters, every curried list.
pub fn declared_value_parameters(node: &Node, ctx: &dyn Context, memos: &SeamMemos) -> Rc<HashSet<Vec<u16>>> {
    if let Some(hit) = memos.type_parameters.borrow().values.get(&node.id) {
        return hit.clone();
    }
    let names = Rc::new(match lines_of(ctx, &node.file_path) {
        Some(lines) => read_value_parameters(&lines, node).into_iter().collect(),
        None => HashSet::new(),
    });
    memos.type_parameters.borrow_mut().values.insert(node.id.clone(), names.clone());
    names
}

/// The body of `declaredValueParameters` once the lines are read (the names in the order added).
pub fn read_value_parameters(lines: &[Vec<u16>], node: &Node) -> Vec<Vec<u16>> {
    let mut names: Vec<Vec<u16>> = Vec::new();
    let mut seen = HashSet::new();
    let head = head_of(lines, node);
    let Some(at) = name_index(&head, &js::units(&node.name)) else { return names };
    let n = head.len();
    let mut brackets: Option<Brackets> = None;
    let mut i = at + node.name.encode_utf16().count();
    let skip = |i: &mut usize| {
        while *i < n && is_space(head[*i]) {
            *i += 1;
        }
    };
    skip(&mut i);
    if i < n && head[i] == U(b'[') {
        let b = brackets.get_or_insert_with(|| Brackets::new(&head, false));
        i = match b.close(i) {
            Some(c) => c + 1,
            None => n,
        };
    }
    skip(&mut i);
    while i < n && head[i] == U(b'(') {
        let b = brackets.get_or_insert_with(|| Brackets::new(&head, false));
        let Some(close) = b.close(i) else { break };
        for (s, e) in b.items(i, close) {
            let bare = strip_annotation_prefix(&head, s, e);
            if let Some((p, q)) = param_after_modifiers(&head, bare, e, VALUE_MODIFIERS, false, true) {
                let name = head[p..q].to_vec();
                if seen.insert(name.clone()) {
                    names.push(name);
                }
            }
        }
        i = close + 1;
        skip(&mut i);
    }
    names
}

/// `nameIndex(head, name)`: the first whole-word place of the name (`[\w$]` on neither side).
pub fn name_index(head: &[u16], name: &[u16]) -> Option<usize> {
    if name.is_empty() {
        return None;
    }
    occurrences(head, name).into_iter().find(|&at| {
        let before = at > 0 && is_word_dollar(head[at - 1]);
        let after = head.get(at + name.len()).is_some_and(|&u| is_word_dollar(u));
        !before && !after
    })
}

const TYPE_MODIFIERS: &[&str] = &["in", "out", "reified", "const", "typename", "class", "struct"];
const VALUE_MODIFIERS: &[&str] = &["implicit", "using", "val", "var", "override", "private", "protected", "final", "inline", "erased"];

/// `collect(text, open, names, lastWord)`, the text read up to `limit`
/// (`head.slice(0, at)` for the lists before a declared name).
fn collect(text: &Rc<Vec<u16>>, angle: &mut Option<Brackets>, square: &mut Option<Brackets>, open: usize, limit: usize, names: &mut TypeParams, last_word: bool) {
    let is_angle = text[open] == U(b'<');
    let b = if is_angle { angle.get_or_insert_with(|| Brackets::new(text, true)) } else { square.get_or_insert_with(|| Brackets::new(text, false)) };
    let Some(close) = b.close(open) else { return };
    if close >= limit {
        return;
    }
    for (s, e) in b.items(open, close) {
        if last_word {
            let at = (s..e).find(|&k| text[k] == U(b'='));
            let Some((p, q)) = last_word_of(text, s, at.unwrap_or(e)) else { continue };
            let param = &text[p..q];
            if param == js::units("typename").as_slice() || param == js::units("class").as_slice() || param == js::units("struct").as_slice() {
                continue;
            }
            let default = at.map(|a| {
                let (ts, te) = trim_span(text, a + 1, e);
                DefaultSpan { text: text.clone(), start: ts, end: te }
            });
            names.set(param, default);
            continue;
        }
        let bare = strip_annotation_prefix(text, s, e);
        if let Some((p, q)) = param_after_modifiers(text, bare, e, TYPE_MODIFIERS, true, false) {
            let param = &text[p..q];
            if param != js::units("typename").as_slice() && param != js::units("class").as_slice() && !names.has(param) {
                names.set(param, None);
            }
        }
    }
}

/// `trim()` of `text[s..e]`, as a span.
fn trim_span(text: &[u16], s: usize, e: usize) -> (usize, usize) {
    let mut a = s;
    while a < e && is_space(text[a]) {
        a += 1;
    }
    let mut b = e;
    while b > a && is_space(text[b - 1]) {
        b -= 1;
    }
    (a, b)
}

/// C++'s `/([A-Za-z_]\w*)\s*$/` on `text[s..e]`.
fn last_word_of(text: &[u16], s: usize, e: usize) -> Option<(usize, usize)> {
    let mut x = e;
    while x > s && is_space(text[x - 1]) {
        x -= 1;
    }
    let mut w = x;
    while w > s && is_word(text[w - 1]) {
        w -= 1;
    }
    (w..x).find(|&k| is_ident_start(text[k])).map(|p| (p, x))
}

/// Where `item.replace(/^\s*(?:@[\w.]+(?:\([^()]*\))?\s*)+/, '')` starts, for the item `text[s..e]`.
pub fn strip_annotation_prefix(text: &[u16], s: usize, e: usize) -> usize {
    let word_or_dot = |u: u16| is_word(u) || u == U(b'.');
    let mut p = s;
    while p < e && is_space(text[p]) {
        p += 1;
    }
    let mut end = None;
    while p + 1 < e && text[p] == U(b'@') && word_or_dot(text[p + 1]) {
        let mut q = p + 1;
        while q < e && word_or_dot(text[q]) {
            q += 1;
        }
        if q < e && text[q] == U(b'(') {
            let mut r = q + 1;
            while r < e && text[r] != U(b'(') && text[r] != U(b')') {
                r += 1;
            }
            if r < e && text[r] == U(b')') {
                q = r + 1;
            }
        }
        while q < e && is_space(text[q]) {
            q += 1;
        }
        end = Some(q);
        p = q;
    }
    end.unwrap_or(s)
}

/// The name after modifiers, on `text[bare..e]`: the type-parameter pattern
/// (`signs`: `[+\-']\s*` is an iteration too) or the value-parameter one
/// (`colon`: `\s*:` must follow the name). See the module comment.
fn param_after_modifiers(text: &[u16], bare: usize, e: usize, modifiers: &[&str], signs: bool, colon: bool) -> Option<(usize, usize)> {
    let mut p = bare;
    while p < e && is_space(text[p]) {
        p += 1;
    }
    let mut starts = vec![p];
    'iterations: loop {
        for m in modifiers {
            let m: Vec<u16> = m.encode_utf16().collect();
            let k = p + m.len();
            if k < e && text[p..k] == m[..] && is_space(text[k]) {
                let mut q = k;
                while q < e && is_space(text[q]) {
                    q += 1;
                }
                starts.push(q);
                p = q;
                continue 'iterations;
            }
        }
        if signs && p < e && (text[p] == U(b'+') || text[p] == U(b'-') || text[p] == U(b'\'')) {
            let mut q = p + 1;
            while q < e && is_space(text[q]) {
                q += 1;
            }
            starts.push(q);
            p = q;
            continue;
        }
        break;
    }
    for &p in starts.iter().rev() {
        if p < e && is_ident_start(text[p]) {
            let mut q = p + 1;
            while q < e && is_word(text[q]) {
                q += 1;
            }
            if !colon {
                return Some((p, q));
            }
            let mut c = q;
            while c < e && is_space(text[c]) {
                c += 1;
            }
            if c < e && text[c] == U(b':') {
                return Some((p, q));
            }
        }
    }
    None
}

/// `/^\s*func\s*\(\s*(?:[A-Za-z_]\w*\s+)?\*?\s*[A-Za-z_]\w*\s*\[/.exec(head)`: the `[`'s place.
pub fn go_receiver_bracket(head: &[u16]) -> Option<usize> {
    let n = head.len();
    let ws = |mut p: usize| {
        while p < n && is_space(head[p]) {
            p += 1;
        }
        p
    };
    let ident = |p: usize| -> Option<usize> {
        if p < n && is_ident_start(head[p]) {
            let mut q = p + 1;
            while q < n && is_word(head[q]) {
                q += 1;
            }
            Some(q)
        } else {
            None
        }
    };
    let mut p = ws(0);
    if !head[p..].starts_with(&js::units("func")) {
        return None;
    }
    p = ws(p + 4);
    if p >= n || head[p] != U(b'(') {
        return None;
    }
    p = ws(p + 1);
    // `\*?\s*[A-Za-z_]\w*\s*\[` from `r` (the star taken when there: without it the name would start at a `*`).
    let rest = |r: usize| -> Option<usize> {
        let r = if r < n && head[r] == U(b'*') { r + 1 } else { r };
        let q = ws(ident(ws(r))?);
        (q < n && head[q] == U(b'[')).then_some(q)
    };
    if let Some(q) = ident(p) {
        if q < n && is_space(head[q]) {
            if let Some(found) = rest(ws(q)) {
                return Some(found);
            }
        }
    }
    rest(p)
}

// ---------------------------------------------------------------------------
// Brackets: matchingBracket and splitTopLevel for every bracket of a text at once
// ---------------------------------------------------------------------------

fn is_opener(c: u16, angle: bool) -> bool {
    c == U(b'[') || c == U(b'(') || (angle && c == U(b'<'))
}

fn is_closer(c: u16, angle: bool, previous: Option<u16>) -> bool {
    if c == U(b']') || c == U(b')') {
        return true;
    }
    angle && c == U(b'>') && previous != Some(U(b'-')) && previous != Some(U(b'='))
}

/// `matchingBracket` and the top-level commas `splitTopLevel` cuts at, for
/// every opener of a text, in one mode (`angle`: a `<…>` list, which counts
/// `<` too). The scan from an opener counts every opener and closer alike, so
/// the closer that brings it back to depth 0 is the one a stack pairs with it;
/// the reference's answer is that closer when no `{` or `;` stands between
/// (at any depth) and it is the opener's own kind (`>` for an angle list),
/// else -1. Commas at depth 0 of a list are those whose innermost open
/// bracket is the list's opener.
pub struct Brackets {
    close_of: Vec<u32>,
    commas: HashMap<u32, Vec<u32>>,
}

impl Brackets {
    pub fn new(text: &[u16], angle: bool) -> Brackets {
        let n = text.len();
        let mut stops = vec![0u32; n + 1];
        for i in 0..n {
            stops[i + 1] = stops[i] + u32::from(text[i] == U(b'{') || text[i] == U(b';'));
        }
        let mut close_of = vec![u32::MAX; n];
        let mut commas: HashMap<u32, Vec<u32>> = HashMap::new();
        let mut stack: Vec<usize> = Vec::new();
        for i in 0..n {
            let c = text[i];
            if c == U(b'{') || c == U(b';') {
                continue;
            }
            if is_opener(c, angle) {
                stack.push(i);
            } else if is_closer(c, angle, if i > 0 { Some(text[i - 1]) } else { None }) {
                if let Some(o) = stack.pop() {
                    let expected = if angle { U(b'>') } else if text[o] == U(b'[') { U(b']') } else { U(b')') };
                    if stops[i] == stops[o] && c == expected {
                        close_of[o] = i as u32;
                    }
                }
            } else if c == U(b',') {
                if let Some(&o) = stack.last() {
                    commas.entry(o as u32).or_default().push(i as u32);
                }
            }
        }
        Brackets { close_of, commas }
    }

    /// `matchingBracket(text, open)`, `None` for -1.
    pub fn close(&self, open: usize) -> Option<usize> {
        self.close_of.get(open).filter(|&&c| c != u32::MAX).map(|&c| c as usize)
    }

    /// `splitTopLevel(text.slice(open + 1, close), …)`, as spans of the text.
    pub fn items(&self, open: usize, close: usize) -> Vec<(usize, usize)> {
        let mut out = Vec::new();
        let mut start = open + 1;
        if let Some(cs) = self.commas.get(&(open as u32)) {
            for &c in cs {
                out.push((start, c as usize));
                start = c as usize + 1;
            }
        }
        out.push((start, close));
        out
    }
}

// ---------------------------------------------------------------------------
// Test support
// ---------------------------------------------------------------------------

/// The readers alone (`debugResolveStep`, the forms of `strip::steps`):
/// - `tpDeclared`: `[lines, startLine, endLine, name, language, kind]` → `[[name, default|null], …]`
///   (`declaredTypeParameters`' Map once the lines are read);
/// - `tpValues`: the same input → the names of `declaredValueParameters`;
/// - `tpNameIndex`: `[head, name]` → the place or -1;
/// - `tpScalaImports`: `[text, owner, target]` → the test's answer;
/// - `tpDefaultType`: a default → the type's name or null.
pub fn debug_step(name: &str, text: &str, arg: &str) -> Option<Result<String, String>> {
    use super::strip::{json_units, steps};
    if !matches!(name.trim_start_matches("json:").trim_start_matches("time:"), "tpDeclared" | "tpValues" | "tpNameIndex" | "tpScalaImports" | "tpDefaultType") {
        return None;
    }
    steps(name, text, arg, |name, input, _arg| {
        let run = || -> Result<String, String> {
            match name {
                "tpDeclared" | "tpValues" => {
                    let a = input.arr()?;
                    let lines: Vec<Vec<u16>> = a[0].arr()?.iter().map(|l| l.units().map(<[u16]>::to_vec)).collect::<Result<_, _>>()?;
                    let node = debug_node(a)?;
                    if name == "tpValues" {
                        let v = read_value_parameters(&lines, &node);
                        return Ok(format!("[{}]", v.iter().map(|u| json_units(u)).collect::<Vec<_>>().join(",")));
                    }
                    let p = read_type_parameters(&lines, &node);
                    let items: Vec<String> = p
                        .keys()
                        .map(|k| {
                            let d = p.get(k).unwrap().as_ref().map_or("null".to_string(), |d| json_units(d.units()));
                            format!("[{},{}]", json_units(k), d)
                        })
                        .collect();
                    Ok(format!("[{}]", items.join(",")))
                }
                "tpNameIndex" => {
                    let a = input.arr()?;
                    Ok(name_index(a[0].units()?, a[1].units()?).map_or("-1".to_string(), |k| k.to_string()))
                }
                "tpScalaImports" => {
                    let a = input.arr()?;
                    Ok(scala_imports(a[0].units()?, a[1].units()?, a[2].units()?).to_string())
                }
                "tpDefaultType" => {
                    let f = input.units()?;
                    Ok(default_type(f).map_or("null".to_string(), |(a, b)| json_units(&f[a..b])))
                }
                _ => Err(format!("no step {name}")),
            }
        };
        Some(run())
    })
}

/// A node for a reader's step: `[lines, startLine, endLine, name, language, kind]`.
pub fn debug_node(a: &[super::strip::In]) -> Result<Node, String> {
    let name = String::from_utf16(a[3].units()?).map_err(|_| "a name with a lone surrogate")?;
    let language = String::from_utf16(a[4].units()?).map_err(|_| "a language with a lone surrogate")?;
    let kind = String::from_utf16(a[5].units()?).map_err(|_| "a kind with a lone surrogate")?;
    let kind = super::node::static_kind(&kind).ok_or("an unknown kind")?;
    let mut node = Node::new("n", kind, &name, &name, "f", &language);
    node.start_line = a[1].num()? as u32;
    node.end_line = a[2].num()? as u32;
    if let Some(c) = a.get(6) {
        node.start_column = c.num()? as u32;
    }
    Ok(node)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `matchingBracket` as the reference writes it: a scan from the opener.
    fn naive_matching(text: &[u16], open: usize) -> Option<usize> {
        let angle = text[open] == U(b'<');
        let closer = if angle { U(b'>') } else if text[open] == U(b'[') { U(b']') } else { U(b')') };
        let mut depth = 0i64;
        for i in open..text.len() {
            let c = text[i];
            if c == U(b'{') || c == U(b';') {
                return None;
            }
            if is_opener(c, angle) {
                depth += 1;
            } else if is_closer(c, angle, if i > 0 { Some(text[i - 1]) } else { None }) {
                depth -= 1;
                if depth == 0 {
                    return (c == closer).then_some(i);
                }
            }
        }
        None
    }

    /// `splitTopLevel(text.slice(open + 1, close), angle)` as the reference writes it.
    fn naive_split(text: &[u16], open: usize, close: usize, angle: bool) -> Vec<(usize, usize)> {
        let inner = &text[open + 1..close];
        let mut out = Vec::new();
        let mut depth = 0i64;
        let mut start = 0;
        for i in 0..inner.len() {
            let c = inner[i];
            if is_opener(c, angle) {
                depth += 1;
            } else if is_closer(c, angle, if i > 0 { Some(inner[i - 1]) } else { None }) {
                depth -= 1;
            } else if c == U(b',') && depth == 0 {
                out.push((open + 1 + start, open + 1 + i));
                start = i + 1;
            }
        }
        out.push((open + 1 + start, close));
        out
    }

    #[test]
    fn brackets_answer_as_the_scan_from_each_opener() {
        let alphabet: Vec<u16> = "<>[](){};,-=a ".encode_utf16().collect();
        let mut seed = 7u64;
        let mut next = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        for _ in 0..20_000 {
            let n = (next() % 24) as usize;
            let text: Vec<u16> = (0..n).map(|_| alphabet[(next() % alphabet.len() as u64) as usize]).collect();
            for angle in [false, true] {
                let b = Brackets::new(&text, angle);
                for open in 0..text.len() {
                    let is_query = if angle { text[open] == U(b'<') } else { text[open] == U(b'[') || text[open] == U(b'(') };
                    if !is_query {
                        continue;
                    }
                    let want = naive_matching(&text, open);
                    assert_eq!(b.close(open), want, "{:?} at {open}", String::from_utf16_lossy(&text));
                    if let Some(c) = want {
                        assert_eq!(b.items(open, c), naive_split(&text, open, c, angle), "{:?}", String::from_utf16_lossy(&text));
                    }
                }
            }
        }
    }

    #[test]
    fn the_scala_import_test_on_written_imports() {
        let t = |s: &str| scala_imports(&js::units(s), &js::units("O"), &js::units("T"));
        assert!(t("import a.b.O._"));
        assert!(t("import O.{x, T}"));
        assert!(t("import O.given"));
        assert!(!t("import O.givenx"));
        assert!(!t("import O.TT"));
        assert!(!t("import xO.T"));
        assert!(t("import x.xO.T\nimport y.O.T"));
        assert!(!t("importO._"));
        assert!(t("import O.{a*b}"));
        assert!(!t("import O.{ * }"));
        assert!(!t("import O.{T"));
    }

    #[test]
    fn the_type_of_a_default() {
        let d = |s: &str| default_type(&js::units(s)).map(|(a, b)| String::from_utf16_lossy(&js::units(s)[a..b]));
        assert_eq!(d("TcParser"), Some("TcParser".into()));
        assert_eq!(d("std::allocator<T>"), Some("allocator".into()));
        assert_eq!(d("9a"), Some("a".into()));
        assert_eq!(d("a b"), Some("b".into()));
        assert_eq!(d("a<"), None);
    }
}
