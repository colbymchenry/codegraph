//! `name-matcher.ts`'s Ruby ancestry: the test suite a Ruby file runs in
//! (`ruby_test_suite`), which declarations a file runs with
//! (`is_ruby_declaration_visible`, `ruby_run_of`), the namespaces a qualified
//! name names (`ruby_namespaces_named`), the constant lookup of a scope
//! (`ruby_constant_qn`), what a Ruby class or module declaration mixes in
//! (`ruby_mixins_of`: its `prepend`, `include` and `extend` lines, the
//! `included do … end` blocks of a concern, and its superclass), the ordered
//! ancestors of a class (`ruby_ancestry`), the methods an owner declares under a
//! name (`ruby_methods_of`), and the class method a class answers past its own
//! (`ruby_class_method_of`). `debug_step` answers each of them as a call of the
//! `rubyAncestry` debug step.
//!
//! Each function is a leaf over a `Context` (`context.rs`): nothing is routed
//! to them yet. The port keeps no state of its own. The reference keeps four
//! memos per context (`RUBY_MIXINS`, `RUBY_ANCESTRY`, `RUBY_METHOD_OWNERS`,
//! `RUBY_CLASS_METHODS`); the caller hands the port the same four in a
//! `RubyMemos` it owns, and each memo remembers only answers that are pure
//! functions of the context's data, so an answer never depends on what was
//! asked before. `RubyMemos` also keeps two per-file reads the port makes
//! (a file's lines, and its sorted class and module spans), so a file is read
//! once and not once per declaration. The debug step makes one `RubyMemos` for
//! the calls of a step.
//!
//! Each pattern of the reference is a hand-written matcher below, with its
//! JavaScript pattern in a comment above it. A line is read as UTF-16 units, as
//! the reference reads it: `\s` is `jstext::is_space`, `\w` is `jstext::is_word`,
//! `\b` is `jstext::is_boundary`, and `[A-Z]` is the ASCII capitals. The names a
//! mixin line matches are ASCII, so they are written as `String`s.
//!
//! No function panics on any input: a start line of 0, an end line before the
//! start, or a line number past the file are all answered as the reference answers them.

use super::context::{Context, Lines};
use super::data_context::DataContext;
use super::js_super_calls::split_lines;
use super::json::{parse, Json};
use super::node::Node;
use crate::jstext::{is_boundary, is_space, is_word};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

const COLON: u16 = b':' as u16;
const COMMA: u16 = b',' as u16;
const DOT: u16 = b'.' as u16;
const LPAREN: u16 = b'(' as u16;
const LT: u16 = b'<' as u16;

/// `[A-Z]`: the ASCII capitals.
fn is_cap(c: u16) -> bool {
    (b'A' as u16..=b'Z' as u16).contains(&c)
}

/// `[\w:]`.
fn is_name_unit(c: u16) -> bool {
    is_word(c) || c == COLON
}

/// `\s*` from `i`: the first unit at or after `i` that is not `\s`.
fn skip_space(u: &[u16], mut i: usize) -> usize {
    while i < u.len() && is_space(u[i]) {
        i += 1;
    }
    i
}

/// The first unit at or after `i` that `pred` refuses (`[pred]*`).
fn run_while(u: &[u16], mut i: usize, pred: fn(u16) -> bool) -> usize {
    while i < u.len() && pred(u[i]) {
        i += 1;
    }
    i
}

/// The end of the ASCII literal `lit` written at `i`, when it is there.
fn literal_at(u: &[u16], i: usize, lit: &str) -> Option<usize> {
    let mut j = i;
    for c in lit.bytes() {
        if u.get(j) != Some(&(c as u16)) {
            return None;
        }
        j += 1;
    }
    Some(j)
}

/// The end of a name `[A-Z:][\w:]*` written at `i`, when one is.
fn name_end(u: &[u16], i: usize) -> Option<usize> {
    let c = *u.get(i)?;
    (is_cap(c) || c == COLON).then(|| run_while(u, i + 1, is_name_unit))
}

/// The suite-folder words of `RUBY_SUITE_DIR`'s `(?:tests?|specs?)\/`, each with its slash.
const SUITE_WORDS: [&str; 4] = ["test/", "tests/", "spec/", "specs/"];

/// The length of the suite word written at `at`, when one is there (`at` is at most the path's length).
fn suite_word_at(b: &[u8], at: usize) -> Option<usize> {
    SUITE_WORDS.iter().find(|w| b[at..].starts_with(w.as_bytes())).map(|w| w.len())
}

/// `RUBY_CODE_DIR`: `/(?:^|\/)(?:lib|app)\//` matches somewhere in `prefix`
/// (the whole `lib/` or `app/`, its slash included, must be in it).
fn code_dir_in(prefix: &[u8]) -> bool {
    ["lib/", "app/"].iter().any(|w| {
        let w = w.as_bytes();
        prefix.starts_with(w) || prefix.windows(w.len() + 1).any(|x| x[0] == b'/' && &x[1..] == w)
    })
}

/// `rubyTestSuite(filePath)`: the path up to the first `test`, `tests`, `spec` or
/// `specs` folder, or `None` for a file in none, and for a folder of that name inside
/// `lib/` or `app/` (railties' `lib/rails/commands/test/` is the `rails test` command).
///
/// `RUBY_SUITE_DIR = /(?:^|\/)(?:tests?|specs?)\//`, `RUBY_CODE_DIR = /(?:^|\/)(?:lib|app)\//`.
pub fn ruby_test_suite(file_path: &str) -> Option<String> {
    let b = file_path.as_bytes();
    // The FIRST match: the least offset `p` where the word starts the path (`^`), or a `/` at `p` is followed by one.
    let (p, m_len) = (0..=b.len()).find_map(|p| {
        if p == 0 {
            if let Some(n) = suite_word_at(b, 0) {
                return Some((0, n));
            }
        }
        if p < b.len() && b[p] == b'/' {
            if let Some(n) = suite_word_at(b, p + 1) {
                return Some((p, n + 1));
            }
        }
        None
    })?;
    // A code folder anywhere in the path up to and including the unit at `p`: no suite.
    if code_dir_in(&b[..p + 1]) {
        return None;
    }
    // `filePath.slice(0, m.index + m[0].length - 1)`: the suite folder without the slash that closes it.
    Some(file_path[..p + m_len - 1].to_string())
}

/// `isRubyDeclarationVisible(decl, filePath)` with the declaration's file given: a declaration
/// outside every suite is visible everywhere; one in a suite is visible from that suite only.
pub fn is_ruby_declaration_visible(decl_file: &str, file_path: &str) -> bool {
    let suite = ruby_test_suite(decl_file);
    suite.is_none() || suite == ruby_test_suite(file_path)
}

/// `rubyRunOf(filePath)`: the suite the file runs in, or the empty string.
pub fn ruby_run_of(file_path: &str) -> String {
    ruby_test_suite(file_path).unwrap_or_default()
}

/// `isRubyNamespace(n)`: a Ruby class or module.
fn is_ruby_namespace(n: &Node) -> bool {
    n.language == "ruby" && (n.kind == "class" || n.kind == "module")
}

/// `rubyNamespacesNamed(qn)`: the Ruby namespaces of `qn`, then, only when `qn` holds no `::`,
/// those of `::qn` (a class written from the top level, `class ::ApplicationController`).
pub fn ruby_namespaces_named(qn: &str, ctx: &dyn Context) -> Vec<Rc<Node>> {
    let mut out: Vec<Rc<Node>> = ctx.get_nodes_by_qualified_name(qn).iter().filter(|n| is_ruby_namespace(n)).cloned().collect();
    if !qn.contains("::") {
        out.extend(ctx.get_nodes_by_name(&format!("::{qn}")).iter().filter(|n| is_ruby_namespace(n)).cloned());
    }
    out
}

/// `rubyConstantQn(name, scope)`: the class or module a constant written inside `scope` names:
/// the nearest enclosing namespace that has it, else the name itself.
pub fn ruby_constant_qn(name: &str, scope: &str, ctx: &dyn Context) -> String {
    let mut prefix = scope.to_string();
    loop {
        let qn = if prefix.is_empty() { name.to_string() } else { format!("{prefix}::{name}") };
        if ctx.get_nodes_by_qualified_name(&qn).iter().any(|n| is_ruby_namespace(n)) {
            return qn;
        }
        if prefix.is_empty() {
            return name.to_string();
        }
        // `prefix.includes('::') ? prefix.slice(0, prefix.lastIndexOf('::')) : ''`.
        prefix = match prefix.rfind("::") {
            Some(i) => prefix[..i].to_string(),
            None => String::new(),
        };
    }
}

/// `RUBY_MIXINS` / `RubyMixins`: what one declaration of a Ruby class or module adds to its
/// ancestors, each list in the order Ruby looks there (the module mixed in last comes first).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RubyMixins {
    pub prepended: Vec<String>,
    pub included: Vec<String>,
    pub extended: Vec<String>,
    /// What a concern's `included do … end` extends the class that includes it with.
    pub extended_when_included: Vec<String>,
    pub superclass: Option<String>,
}

/// The four memos of the reference (`RUBY_MIXINS`, `RUBY_ANCESTRY`, `RUBY_METHOD_OWNERS`,
/// `RUBY_CLASS_METHODS`), owned by the caller: the port holds no state of its own. Every field is
/// behind a `RefCell` and no borrow is held across a recursive call.
#[derive(Default)]
pub struct RubyMemos {
    /// `RUBY_MIXINS`: by the declaration's id.
    mixins: RefCell<HashMap<String, Rc<RubyMixins>>>,
    /// `RUBY_ANCESTRY`: by the reference's key (`instance `, then the run of `from` and a NUL when
    /// `from` is given, then the qualified name).
    ancestry: RefCell<HashMap<String, Rc<Vec<String>>>>,
    /// `RUBY_METHOD_OWNERS`: by name, the methods of each owner, filled the first time a name is asked.
    method_owners: RefCell<HashMap<String, Rc<HashMap<String, Vec<Rc<Node>>>>>>,
    /// `RUBY_CLASS_METHODS`: by the run of `from` (and a NUL when given), the qualified name, a NUL, and the name.
    class_methods: RefCell<HashMap<String, Option<Rc<Node>>>>,
    /// The file's lines (`ruby_lines`), by file path: read once per file, not once per declaration.
    lines: RefCell<HashMap<String, Lines>>,
    /// The `class` and `module` nodes of a file as `(start_line, end_line)`, sorted by start line (a
    /// stable sort, so ties keep the context's order), by file path: built the first time a file is asked.
    spans: RefCell<HashMap<String, Rc<Vec<(u32, u32)>>>>,
}

impl RubyMemos {
    /// The lines of `file`, as `ruby_lines` reads them, asked of the context the first time.
    fn lines_of(&self, file: &str, ctx: &dyn Context) -> Lines {
        let hit = self.lines.borrow().get(file).cloned();
        if let Some(lines) = hit {
            return lines;
        }
        let lines = ruby_lines(file, ctx);
        self.lines.borrow_mut().insert(file.to_string(), lines.clone());
        lines
    }

    /// The `(start_line, end_line)` of every `class` and `module` node of `file`, sorted by start line.
    fn spans_of(&self, file: &str, ctx: &dyn Context) -> Rc<Vec<(u32, u32)>> {
        let hit = self.spans.borrow().get(file).cloned();
        if let Some(spans) = hit {
            return spans;
        }
        let mut list: Vec<(u32, u32)> = ctx
            .get_nodes_in_file(file)
            .iter()
            .filter(|n| n.kind == "class" || n.kind == "module")
            .map(|n| (n.start_line, n.end_line))
            .collect();
        list.sort_by_key(|&(start, _)| start);
        let spans = Rc::new(list);
        self.spans.borrow_mut().insert(file.to_string(), spans.clone());
        spans
    }
}

/// The matcher of the superclass head, `/^\s*class\s+[\w:]+\s*<\s*(::)?([A-Z][\w:]*)/`:
/// whether the `::` was written, and group 2.
fn superclass_head(line: &[u16]) -> Option<(bool, String)> {
    let i = literal_at(line, skip_space(line, 0), "class")?;
    let at = skip_space(line, i);
    if at == i {
        return None;
    }
    // `[\w:]+` is followed by `\s*<`: the maximal run is the only one that can be.
    let run = run_while(line, at, is_name_unit);
    if run == at {
        return None;
    }
    let lt = skip_space(line, run);
    if line.get(lt) != Some(&LT) {
        return None;
    }
    let i = skip_space(line, lt + 1);
    // `(::)?` is taken when a capital follows it; the capital is not optional.
    let (written, start) = if line.get(i) == Some(&COLON) && line.get(i + 1) == Some(&COLON) { (true, i + 2) } else { (false, i) };
    let end = name_end(line, start)?;
    // Group 2 starts with a capital, so it is not `::`-led; the `\w`-run holds ASCII only.
    if !line.get(start).is_some_and(|&c| is_cap(c)) {
        return None;
    }
    Some((written, String::from_utf16_lossy(&line[start..end])))
}

/// The matcher of an `included do` opener, `/^(\s*)included\s+do\b/`: the blanks group 1 holds.
fn included_do_opener(line: &[u16]) -> Option<&[u16]> {
    let blanks = skip_space(line, 0);
    let i = literal_at(line, blanks, "included")?;
    let at = skip_space(line, i);
    if at == i {
        return None;
    }
    let end = literal_at(line, at, "do")?;
    is_boundary(line, end).then(|| &line[..blanks])
}

/// Whether a line closes an `included do` block opened with `blanks`: the reference builds
/// `new RegExp("^" + group1 + "end\\b")` and tests it, so the line starts with exactly those units,
/// then `end`, then a word boundary.
fn closes_included(line: &[u16], blanks: &[u16]) -> bool {
    if !line.starts_with(blanks) {
        return false;
    }
    literal_at(line, blanks.len(), "end").is_some_and(|end| is_boundary(line, end))
}

/// The matcher of a mixin line,
/// `/^\s*(include|extend|prepend)\s+([A-Z:][\w:]*(?:\s*,\s*[A-Z:][\w:]*)*)(?![\w:]|\s*[.(])/`:
/// the word and the names. The list is the longest one; the lookahead refuses a list followed
/// by `.` or `(` (after blanks), and then the list gives back its last name (with two or more
/// names; a single name is no match).
fn mixin_line(line: &[u16]) -> Option<(&'static str, Vec<String>)> {
    let start = skip_space(line, 0);
    let (word, e) = ["include", "extend", "prepend"].iter().find_map(|&w| literal_at(line, start, w).map(|e| (w, e)))?;
    let at = skip_space(line, e);
    if at == e {
        return None;
    }
    // The longest list of names, each `[A-Z:][\w:]*`, joined by `\s*,\s*`.
    let mut spans = vec![(at, name_end(line, at)?)];
    loop {
        let comma = skip_space(line, spans.last()?.1);
        if line.get(comma) != Some(&COMMA) {
            break;
        }
        let next = skip_space(line, comma + 1);
        match name_end(line, next) {
            Some(end) => spans.push((next, end)),
            None => break,
        }
    }
    let last_end = spans.last()?.1;
    // The lookahead. `(?![\w:])` cannot fail after a maximal list; `\s*[.(]` can.
    let after = skip_space(line, last_end);
    if matches!(line.get(after), Some(&c) if c == DOT || c == LPAREN) {
        if spans.len() < 2 {
            return None;
        }
        spans.pop();
    }
    Some((word, spans.iter().map(|&(s, e)| String::from_utf16_lossy(&line[s..e])).collect()))
}

/// `context.getFileLines?.(file) ?? context.readFile(file)?.split(/\r?\n/) ?? []`: the context's
/// lines when it has the member and answers, else the text split on `\r?\n`, else no lines.
fn ruby_lines(file: &str, ctx: &dyn Context) -> Lines {
    match ctx.get_file_lines(file) {
        Some(Some(lines)) => lines,
        _ => match ctx.read_file(file) {
            Some(text) => Rc::new(split_lines(&text)),
            None => Rc::new(Vec::new()),
        },
    }
}

/// `rubyMixinsOf(decl)`: what a Ruby class or module declaration mixes in, read from its own
/// body (a class nested in it has its own mixins, which are left out here) and resolved by constant
/// lookup from there.
fn read_mixins(decl: &Node, ctx: &dyn Context, memos: &RubyMemos) -> RubyMixins {
    let q = decl.qualified_name.as_str();
    let mut found = RubyMixins::default();
    let lines = memos.lines_of(&decl.file_path, ctx);

    // The superclass: on the declaration's own line (`lines[startLine - 1]`, empty when there is none).
    let head: &[u16] = (decl.start_line as usize).checked_sub(1).and_then(|k| lines.get(k)).map_or(&[], Vec::as_slice);
    if let Some((written, name)) = superclass_head(head) {
        // `(sup[1] || !q.includes('::')) ? '' : q.slice(0, q.lastIndexOf('::'))`: empty when the `::` was
        // written or `q` holds no `::` (rfind is None then), else `q` up to its last `::`.
        let scope = if written { "" } else { q.rfind("::").map_or("", |i| &q[..i]) };
        found.superclass = Some(ruby_constant_qn(&name, scope, ctx));
    }

    // The nodes nested in this one, from the file's sorted spans: those that start after this
    // declaration's first line and before its last, and end before its last. (The reference's
    // filter also lets through a node that starts at or after this one's end and ends before it,
    // which holds no line: `in_nested` could never be true for it.) Each is kept with the largest
    // end among it and those before it, so `in_nested` is one binary search.
    let spans = memos.spans_of(&decl.file_path, ctx);
    let lo = spans.partition_point(|&(s, _)| s <= decl.start_line);
    let hi = spans.partition_point(|&(s, _)| s < decl.end_line);
    let mut nested: Vec<(u32, u32)> = Vec::new();
    let mut reach = 0u32;
    // The declaration itself is not in `lo..hi`: its start is not after its own start, which is
    // the reference's `n.id !== decl.id`.
    for &(s, e) in spans.get(lo..hi).unwrap_or(&[]) {
        if e < decl.end_line {
            reach = reach.max(e);
            nested.push((s, reach));
        }
    }
    // `inNested(i)`: some nested node holds the 0-based line `i` (its 1-based line `i + 1`).
    let in_nested = |i: usize| {
        let k = nested.partition_point(|&(s, _)| (s as usize) <= i + 1);
        k > 0 && (nested[k - 1].1 as usize) >= i + 1
    };

    // The `end` of the `included do` block the loop is in, -1 outside one: a concern's block runs
    // in the class that includes it, so what it `extend`s there gives that class class methods.
    let mut included_end: i64 = -1;
    // The blanks of the `included do` openers whose search found no `end`. A later opener with the
    // same blanks searches a shorter stretch of the same lines up to the same limit, so it finds
    // nothing either, and is not searched.
    let mut never_closes: Vec<Vec<u16>> = Vec::new();
    // The names of each line, by the field they go in: the reference puts each line's names at the
    // front of its list, so the groups are joined in reverse order of lines once, after the loop.
    let mut included_groups: Vec<Vec<String>> = Vec::new();
    let mut prepended_groups: Vec<Vec<String>> = Vec::new();
    let mut extended_groups: Vec<Vec<String>> = Vec::new();
    let mut extended_when_included_groups: Vec<Vec<String>> = Vec::new();
    let end = decl.end_line as usize;
    for i in (decl.start_line as usize)..end.min(lines.len()) {
        if i as i64 == included_end {
            included_end = -1;
        }
        let opener = if included_end < 0 { included_do_opener(&lines[i]) } else { None };
        if let Some(blanks) = opener {
            if !in_nested(i) {
                if never_closes.iter().any(|b| b.as_slice() == blanks) {
                    continue;
                }
                // The first line after it that closes it at the same indentation, up to the line before the declaration's end.
                let limit = decl.end_line as i64 - 1;
                let mut j = i + 1;
                let mut closed = false;
                while (j as i64) < limit && j < lines.len() {
                    if closes_included(&lines[j], blanks) {
                        included_end = j as i64;
                        closed = true;
                        break;
                    }
                    j += 1;
                }
                if !closed {
                    never_closes.push(blanks.to_vec());
                }
                continue;
            }
        }
        // A mixin line; a call after its list (`include A.new`) is no match (see `mixin_line`).
        let Some((word, names)) = mixin_line(&lines[i]) else { continue };
        if in_nested(i) {
            continue;
        }
        let names: Vec<String> = names
            .iter()
            .map(|name| match name.strip_prefix("::") {
                Some(rest) => ruby_constant_qn(rest, "", ctx),
                None => ruby_constant_qn(name, q, ctx),
            })
            .collect();
        if word == "extend" && included_end > i as i64 {
            extended_when_included_groups.push(names.clone());
        }
        match word {
            "include" => included_groups.push(names),
            "prepend" => prepended_groups.push(names),
            _ => extended_groups.push(names),
        }
    }
    // Each field: its groups in reverse order of lines, each group's names in their own order.
    found.included = included_groups.into_iter().rev().flatten().collect();
    found.prepended = prepended_groups.into_iter().rev().flatten().collect();
    found.extended = extended_groups.into_iter().rev().flatten().collect();
    found.extended_when_included = extended_when_included_groups.into_iter().rev().flatten().collect();
    found
}

/// `rubyMixinsOf(decl)` (`RUBY_MIXINS`, by the declaration's id): read once per declaration and context.
pub fn ruby_mixins_of(decl: &Node, ctx: &dyn Context, memos: &RubyMemos) -> Rc<RubyMixins> {
    let hit = memos.mixins.borrow().get(&decl.id).cloned();
    if let Some(found) = hit {
        return found;
    }
    let found = Rc::new(read_mixins(decl, ctx, memos));
    memos.mixins.borrow_mut().insert(decl.id.clone(), found.clone());
    found
}

/// The walk of `ruby_ancestry`: what it has seen, and its answer so far.
struct Walk<'a> {
    ctx: &'a dyn Context,
    memos: &'a RubyMemos,
    instance: bool,
    from: Option<&'a str>,
    seen: HashSet<String>,
    order: Vec<String>,
}

/// `visible(d)` of the reference: a declaration counts when no file is read from, or when `from` runs it.
fn visible_from(decl_file: &str, from: Option<&str>) -> bool {
    from.map_or(true, |f| is_ruby_declaration_visible(decl_file, f))
}

/// `visit(q)` of `rubyAncestry`, its steps numbered as the reference runs them.
fn visit(w: &mut Walk<'_>, q: &str) {
    if w.seen.contains(q) || w.seen.len() >= 250 {
        return;
    }
    w.seen.insert(q.to_string());
    let (ctx, memos, from, instance) = (w.ctx, w.memos, w.from, w.instance);
    // 1. `mixins`: the mixins of each visible declaration of `q`, in order.
    let mixins: Vec<Rc<RubyMixins>> = ruby_namespaces_named(q, ctx)
        .iter()
        .filter(|d| visible_from(&d.file_path, from))
        .map(|d| ruby_mixins_of(d, ctx, memos))
        .collect();
    // 2. the `prepend`ed modules of each mixin, before `q` itself.
    for m in &mixins {
        for p in &m.prepended {
            visit(w, p);
        }
    }
    // 3. `q` is appended to the answer.
    w.order.push(q.to_string());
    // 4. the `include`d modules, and the `extend`ed ones when the answer is for a class's own methods.
    for m in &mixins {
        for i in &m.included {
            visit(w, i);
        }
        if !instance {
            for e in &m.extended {
                visit(w, e);
            }
        }
    }
    // 5. the superclass of each mixin that has one.
    for m in &mixins {
        if let Some(s) = &m.superclass {
            visit(w, s);
        }
    }
}

/// `rubyAncestry(qn, ctx, instance, from)`: the ordered set of `qn`'s ancestors (the class, what it
/// prepends, what it includes, then its superclass and their mixins), without repeats. A module it
/// `extend`s is left out when `instance` is true. Read `from` a file, only the declarations that file
/// runs with count. At most 250 names are ever seen, so the recursion is bounded.
/// Its memo (`RUBY_ANCESTRY`) is keyed as the reference keys it: `instance `, then the run of `from`
/// and a NUL when `from` is given, then `qn`.
pub fn ruby_ancestry(qn: &str, ctx: &dyn Context, memos: &RubyMemos, instance: bool, from: Option<&str>) -> Rc<Vec<String>> {
    let key = format!(
        "{}{}{qn}",
        if instance { "instance " } else { "" },
        from.map_or(String::new(), |f| format!("{}\0", ruby_run_of(f))),
    );
    let hit = memos.ancestry.borrow().get(&key).cloned();
    if let Some(order) = hit {
        return order;
    }
    let mut w = Walk { ctx, memos, instance, from, seen: HashSet::new(), order: Vec::new() };
    visit(&mut w, qn);
    let order = Rc::new(w.order);
    memos.ancestry.borrow_mut().insert(key, order.clone());
    order
}

/// `rubyMethodsOf(owner, name, ctx, from)`: the Ruby methods named `name` that `owner` declares,
/// in the order of `ctx.get_nodes_by_name(name)`. A method's owner is the part of its qualified
/// name before its LAST `::`. Read `from` a file, only the visible ones count, when there are any.
pub fn ruby_methods_of(owner: &str, name: &str, ctx: &dyn Context, memos: &RubyMemos, from: Option<&str>) -> Vec<Rc<Node>> {
    // `RUBY_METHOD_OWNERS`: all the owners of `name`, filled the first time the name is asked.
    let known = memos.method_owners.borrow().get(name).cloned();
    let owners = match known {
        Some(owners) => owners,
        None => {
            let mut by_owner: HashMap<String, Vec<Rc<Node>>> = HashMap::new();
            for n in ctx.get_nodes_by_name(name).iter() {
                if n.kind != "method" || n.language != "ruby" {
                    continue;
                }
                let Some(at) = n.qualified_name.rfind("::") else { continue };
                by_owner.entry(n.qualified_name[..at].to_string()).or_default().push(n.clone());
            }
            let owners = Rc::new(by_owner);
            memos.method_owners.borrow_mut().insert(name.to_string(), owners.clone());
            owners
        }
    };
    let methods: Vec<Rc<Node>> = owners.get(owner).cloned().unwrap_or_default();
    match from {
        Some(f) if !methods.is_empty() => methods.into_iter().filter(|n| is_ruby_declaration_visible(&n.file_path, f)).collect(),
        _ => methods,
    }
}

/// `rubyClassMethodOf(qn, name, ctx, from)` (the reference's `findRubyClassMethod`): the class method
/// `name` that `qn` answers past its own declarations. Its loops are numbered in the order the
/// reference runs them. Each `named(owner, isStatic)` is the first method of `owner` with that
/// `is_static`, as `ruby_methods_of` lists them.
pub fn ruby_class_method_of(qn: &str, name: &str, ctx: &dyn Context, memos: &RubyMemos, from: Option<&str>) -> Option<Rc<Node>> {
    // `RUBY_CLASS_METHODS`: keyed by the run of `from` (and a NUL when it is given), the qualified name, a NUL, and the name.
    let key = format!("{}{qn}\0{name}", from.map_or(String::new(), |f| format!("{}\0", ruby_run_of(f))));
    let hit = memos.class_methods.borrow().get(&key).cloned();
    if let Some(found) = hit {
        return found;
    }
    let found = find_class_method(qn, name, ctx, memos, from);
    memos.class_methods.borrow_mut().insert(key, found.clone());
    found
}

fn find_class_method(qn: &str, name: &str, ctx: &dyn Context, memos: &RubyMemos, from: Option<&str>) -> Option<Rc<Node>> {
    let named = |owner: &str, is_static: bool| -> Option<Rc<Node>> {
        ruby_methods_of(owner, name, ctx, memos, from).into_iter().find(|n| (n.is_static == Some(true)) == is_static)
    };
    let mut seen: HashSet<String> = HashSet::new();
    // 1. the walk up the superclasses, from `qn`; each name is looked at once.
    let mut cls: Option<String> = Some(qn.to_string());
    while let Some(c) = cls.take() {
        if !seen.insert(c.clone()) {
            break;
        }
        let decls: Vec<Rc<Node>> = ruby_namespaces_named(&c, ctx).into_iter().filter(|d| visible_from(&d.file_path, from)).collect();
        // 2. past the first name: its own `def self.` answers.
        if c.as_str() != qn {
            if let Some(own) = named(&c, true) {
                return Some(own);
            }
        }
        for decl in &decls {
            let mixins = ruby_mixins_of(decl, ctx, memos);
            // 3. an instance method of a module the class `extend`s, and of the modules those include.
            for module in &mixins.extended {
                for owner in ruby_ancestry(module, ctx, memos, true, from).iter() {
                    if let Some(m) = named(&owner, false) {
                        return Some(m);
                    }
                }
            }
            // 4. the modules it `include`s: first the `extend`s of their `included do` blocks, then `ClassMethods`.
            for module in &mixins.included {
                for owner in ruby_ancestry(module, ctx, memos, true, from).iter() {
                    for extra in ctx.get_nodes_by_qualified_name(owner).iter() {
                        if !is_ruby_namespace(extra) || !visible_from(&extra.file_path, from) {
                            continue;
                        }
                        for extension in &ruby_mixins_of(extra, ctx, memos).extended_when_included {
                            for up in ruby_ancestry(extension, ctx, memos, true, from).iter() {
                                if let Some(m) = named(&up, false) {
                                    return Some(m);
                                }
                            }
                        }
                    }
                    if let Some(m) = named(&format!("{owner}::ClassMethods"), false) {
                        return Some(m);
                    }
                }
            }
        }
        // 5. the superclass of the first declaration that has one; none ends the walk.
        cls = decls.iter().find_map(|d| ruby_mixins_of(d, ctx, memos).superclass.clone());
    }
    None
}

/// The debug step `rubyAncestry` (text form, as `via_import_steps.rs`'s steps): `text` is
/// a JSON object with a `context` (the data model of data_context.rs) and a `calls` list of `[name, args…]` lists;
/// the answer is a JSON list, one answer a call. The calls: `testSuite`, `visible`, `namespacesNamed`,
/// `constantQn`, `mixinsOf` (a node's id; an unknown id answers `null`), `ancestry` (a qualified
/// name, `instance`, and `from` or `null`), `methodsOf` (an owner, a name, and `from` or `null`; the
/// node ids), and `classMethodOf` (a qualified name, a name, and `from` or `null`; the node's id or `null`).
/// `time:rubyAncestry` answers the milliseconds the calls took, the context built before the clock starts.
pub fn debug_step(name: &str, text: &str, _arg: &str) -> Option<Result<String, String>> {
    let timed = name == "time:rubyAncestry";
    if !timed && name != "rubyAncestry" {
        return None;
    }
    Some(run_step(timed, text))
}

fn run_step(timed: bool, text: &str) -> Result<String, String> {
    let j = parse(text)?;
    let ctx = DataContext::from_json(j.get("context").ok_or("no context")?)?;
    let calls = j.get("calls").and_then(Json::as_arr).ok_or("no calls")?;
    // One set of memos for the calls of this step, as the reference's memos live as long as its context.
    let memos = RubyMemos::default();
    // The step's own lookup of a declaration by its id, built once a context, before the clock starts: a call
    // costs the same whatever the node count. The first node of an id wins, as a scan that stops at the first
    // match gives. It is not the reference's and changes no answer.
    let mut index: HashMap<&str, usize> = HashMap::with_capacity(ctx.nodes.len());
    for (i, n) in ctx.nodes.iter().enumerate() {
        index.entry(n.id.as_str()).or_insert(i);
    }
    let t0 = timed.then(std::time::Instant::now);
    let answers: Result<Vec<Json>, String> = calls.iter().map(|c| call(&ctx, &memos, &index, c)).collect();
    let answers = answers?;
    match t0 {
        Some(t0) => {
            let ms = t0.elapsed().as_secs_f64() * 1000.0;
            std::hint::black_box(answers);
            Ok(format!("{ms}"))
        }
        None => Ok(Json::Arr(answers).to_text()),
    }
}

/// One call of `run_step`, its answer as JSON.
fn call(ctx: &DataContext, memos: &RubyMemos, index: &HashMap<&str, usize>, c: &Json) -> Result<Json, String> {
    let parts = c.as_arr().ok_or("a call is a list")?;
    let name = parts.first().and_then(Json::as_str).ok_or("a call has no name")?;
    let arg = |k: usize| parts.get(k).and_then(Json::as_str).ok_or_else(|| format!("{name}: argument {k} is not text"));
    // `from` or `null`: a file the call is asked from, or none.
    let from = |k: usize| match parts.get(k) {
        None | Some(Json::Null) => Ok(None),
        Some(v) => v.as_str().map(Some).ok_or_else(|| format!("{name}: argument {k} is not text or null")),
    };
    // `instance`: a boolean.
    let flag = |k: usize| parts.get(k).and_then(Json::as_bool).ok_or_else(|| format!("{name}: argument {k} is not a boolean"));
    Ok(match name {
        "testSuite" => ruby_test_suite(arg(1)?).map_or(Json::Null, Json::Str),
        "visible" => Json::Bool(is_ruby_declaration_visible(arg(1)?, arg(2)?)),
        "namespacesNamed" => Json::Arr(ruby_namespaces_named(arg(1)?, ctx).iter().map(|n| Json::Str(n.id.clone())).collect()),
        "constantQn" => Json::Str(ruby_constant_qn(arg(1)?, arg(2)?, ctx)),
        "mixinsOf" => {
            let id = arg(1)?;
            match index.get(id).map(|&i| &ctx.nodes[i]) {
                Some(decl) => mixins_json(&ruby_mixins_of(decl, ctx, memos)),
                None => Json::Null,
            }
        }
        "ancestry" => {
            // An omitted `instance` is false: the reference's default (`instance = false`). A flag that is present must be a boolean.
            let instance = if parts.len() < 3 { false } else { flag(2)? };
            Json::Arr(ruby_ancestry(arg(1)?, ctx, memos, instance, from(3)?).iter().cloned().map(Json::Str).collect())
        }
        "methodsOf" => Json::Arr(ruby_methods_of(arg(1)?, arg(2)?, ctx, memos, from(3)?).iter().map(|n| Json::Str(n.id.clone())).collect()),
        "classMethodOf" => ruby_class_method_of(arg(1)?, arg(2)?, ctx, memos, from(3)?).map_or(Json::Null, |n| Json::Str(n.id.clone())),
        other => return Err(format!("no call {other}")),
    })
}

/// A `RubyMixins` as the JSON the reference's object is written as, in the same key order.
fn mixins_json(m: &RubyMixins) -> Json {
    let list = |v: &[String]| Json::Arr(v.iter().cloned().map(Json::Str).collect());
    Json::Obj(vec![
        ("prepended".into(), list(&m.prepended)),
        ("included".into(), list(&m.included)),
        ("extended".into(), list(&m.extended)),
        ("extendedWhenIncluded".into(), list(&m.extended_when_included)),
        ("superclass".into(), m.superclass.clone().map_or(Json::Null, Json::Str)),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn units(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn suite_of_the_written_paths() {
        let cases: [(&str, Option<&str>); 17] = [
            ("test/a_test.rb", Some("test")),
            ("activerecord/test/cases/a.rb", Some("activerecord/test")),
            ("lib/rails/commands/test/x.rb", None),
            ("app/models/spec/x.rb", None),
            ("specs/x.rb", Some("specs")),
            ("a/tests/x.rb", Some("a/tests")),
            ("testing/x.rb", None),
            ("a/latest/x.rb", None),
            ("test", None),
            ("/test/x.rb", Some("/test")),
            ("a/test/lib/b/spec/x.rb", Some("a/test")),
            ("", None),
            ("/", None),
            ("Test/x.rb", None),
            ("x/app/y/tests/z", None),
            ("a\\test\\x.rb", None),
            ("é/test/ü.rb", Some("é/test")),
        ];
        for (path, want) in cases {
            assert_eq!(ruby_test_suite(path).as_deref(), want, "suite of {path:?}");
        }
    }

    #[test]
    fn declaration_visibility_and_run() {
        assert!(is_ruby_declaration_visible("lib/a.rb", "test/x_test.rb"));
        assert!(is_ruby_declaration_visible("test/a.rb", "test/x_test.rb"));
        assert!(!is_ruby_declaration_visible("test/a.rb", "lib/x.rb"));
        assert!(!is_ruby_declaration_visible("a/test/x.rb", "b/test/y.rb"));
        assert_eq!(ruby_run_of("lib/x.rb"), "");
        assert_eq!(ruby_run_of("a/test/x.rb"), "a/test");
    }

    #[test]
    fn superclass_heads() {
        assert_eq!(superclass_head(&units("class Foo < Bar")), Some((false, "Bar".into())));
        assert_eq!(superclass_head(&units("  class A::B<::C::D # x")), Some((true, "C::D".into())));
        assert_eq!(superclass_head(&units("class Foo < bar")), None);
        assert_eq!(superclass_head(&units("class << self")), None);
        assert_eq!(superclass_head(&units("module Foo < Bar")), None);
        assert_eq!(superclass_head(&units("class Foo")), None);
        assert_eq!(superclass_head(&units("class Foo < ::bar")), None);
        assert_eq!(superclass_head(&units("")), None);
    }

    #[test]
    fn mixin_lines() {
        let m = |s: &str| mixin_line(&units(s));
        assert_eq!(m("  include A, B::C"), Some(("include", vec!["A".into(), "B::C".into()])));
        assert_eq!(m("extend ::A"), Some(("extend", vec!["::A".into()])));
        assert_eq!(m("include A.new"), None);
        assert_eq!(m("include A, B.c"), Some(("include", vec!["A".into()])));
        assert_eq!(m("include A, B (x)"), Some(("include", vec!["A".into()])));
        assert_eq!(m("include A , b"), Some(("include", vec!["A".into()])));
        assert_eq!(m("include a"), None);
        assert_eq!(m("includes A"), None);
        assert_eq!(m("include"), None);
        assert_eq!(m("x include A"), None);
        assert_eq!(m("prepend A::B, ::C,D"), Some(("prepend", vec!["A::B".into(), "::C".into(), "D".into()])));
        assert_eq!(m("include A (x)"), None);
        // `A` is followed by `.`: no second name to give back, so no match.
        assert_eq!(m("include A.b, C"), None);
    }

    #[test]
    fn included_openers() {
        assert_eq!(included_do_opener(&units("  included do")).map(<[u16]>::len), Some(2));
        assert_eq!(included_do_opener(&units("included  do |x|")).map(<[u16]>::len), Some(0));
        assert_eq!(included_do_opener(&units("included do_it")), None);
        assert_eq!(included_do_opener(&units("  xincluded do")), None);
        assert_eq!(included_do_opener(&units("included")), None);
        assert!(closes_included(&units("  end"), &units("  ")));
        assert!(!closes_included(&units("end"), &units("  ")));
        assert!(!closes_included(&units("  endless"), &units("  ")));
    }

    #[test]
    fn written_lines_do_not_panic() {
        for line in ["", " ", "\u{feff}include A", "include ::", "include A,", "include A, ,B", "class A<"] {
            let u = units(line);
            let _ = (superclass_head(&u), included_do_opener(&u), mixin_line(&u));
        }
    }
}
