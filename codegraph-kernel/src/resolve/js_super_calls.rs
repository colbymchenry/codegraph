//! `src/resolution/js-super-calls.ts`, statement for statement: the method a
//! TS/JS `super.name(…)` call runs. The reference function's comments say why;
//! the comments here say where JavaScript's semantics needed care.

use super::context::{Context, Lines, Member};
use super::js;
use super::node::Node;
use super::outcome::{Outcome, Ref, Resolved};
use super::strip::{blank_string_contents, strip_comments_javascript};
use crate::jstext::{is_space, is_word};
use std::collections::HashSet;
use std::rc::Rc;

const SUPER_CALL_LANGUAGES: [&str; 4] = ["typescript", "tsx", "javascript", "jsx"];
/// How far up a class's ancestry a `super` call is looked for.
const MAX_ANCESTRY: usize = 8;

fn is_super_call_language(language: &str) -> bool {
    SUPER_CALL_LANGUAGES.contains(&language)
}

/// `IDENTIFIER = /^[A-Za-z_$][\w$]*$/`.
fn is_identifier(name: &str) -> bool {
    let b = name.as_bytes();
    !b.is_empty()
        && (b[0].is_ascii_alphabetic() || b[0] == b'_' || b[0] == b'$')
        && b.iter().all(|&c| c.is_ascii_alphanumeric() || c == b'_' || c == b'$')
}

/// `text.split(/\r?\n/)` on code units.
pub fn split_lines(text: &[u16]) -> Vec<Vec<u16>> {
    let mut out: Vec<Vec<u16>> = text.split(|&u| u == b'\n' as u16).map(<[u16]>::to_vec).collect();
    let last = out.len() - 1;
    for line in &mut out[..last] {
        if line.last() == Some(&(b'\r' as u16)) {
            line.pop();
        }
    }
    out
}

/// `context.getFileLines?.(ref.filePath) ?? context.readFile(ref.filePath)?.split(/\r?\n/)`:
/// a member that answers `null` falls through to `readFile` too.
fn lines_of(r: &Ref, context: &dyn Context) -> Option<Lines> {
    if let Some(Some(lines)) = context.get_file_lines(&r.file_path) {
        return Some(lines);
    }
    context.read_file(&r.file_path).map(|t| Rc::new(split_lines(&t)))
}

/// `new RegExp(String.raw`^super\s*\.\s*${escapeRegExp(name)}(?![\w$])`).test(text)`
/// for an identifier `name` (`escapeRegExp` only escapes its `$`).
fn written_on_super(text: &[u16], name: &[u16]) -> bool {
    let sup = js::units("super");
    if !text.starts_with(&sup) {
        return false;
    }
    let mut i = sup.len();
    while i < text.len() && is_space(text[i]) {
        i += 1;
    }
    if text.get(i) != Some(&(b'.' as u16)) {
        return false;
    }
    i += 1;
    while i < text.len() && is_space(text[i]) {
        i += 1;
    }
    if !text[i..].starts_with(name) {
        return false;
    }
    let after = text.get(i + name.len());
    !after.is_some_and(|&u| is_word(u) || u == b'$' as u16)
}

/// `isJsSuperCallSite`: whether the call is written on `super` where it starts.
pub fn is_js_super_call_site(r: &Ref, context: &dyn Context) -> bool {
    if r.reference_kind != "calls" || !is_super_call_language(&r.language) || !is_identifier(&r.reference_name) {
        return false;
    }
    let lines = lines_of(r, context);
    // `lines?.[ref.line - 1]`, and `!line` is true for an empty line too.
    let line = lines.as_ref().and_then(|l| js::index(l.len(), r.line - 1.0).map(|k| &l[k]));
    let Some(line) = line.filter(|l| !l.is_empty()) else { return false };
    if !js::starts_with_at(line, &js::units("super"), r.column) {
        return false;
    }
    let name = js::units(&r.reference_name);
    if written_on_super(js::slice(line, r.column, None), &name) {
        return true;
    }
    // `lines!.slice(ref.line - 1, ref.line + 2).join('\n').slice(ref.column)`
    let lines = lines.unwrap();
    let (a, b) = js::slice_range(lines.len(), r.line - 1.0, Some(r.line + 2.0));
    let joined: Vec<u16> = lines[a..b].join(&(b'\n' as u16));
    written_on_super(js::slice(&joined, r.column, None), &name)
}

/// `matchJsSuperCall`.
pub fn match_js_super_call(r: &Ref, context: &dyn Context) -> Outcome {
    if !is_js_super_call_site(r, context) || !context.has(Member::GetSuperclassNodes) {
        return Outcome::NotMine;
    }
    let caller = context.get_node_by_id(&r.from_node_id).flatten();
    let placed = caller.and_then(|c| class_member_around(c, context));
    let Some((member, cls)) = placed else { return Outcome::NotMine };
    if writes_class_before(&member, r, context) {
        return Outcome::NotMine;
    }
    match inherited_method(&cls, &r.reference_name, member.is_static == Some(true), context) {
        Some(target) => Outcome::Resolved(Resolved::new(&target.id, 0.9, "instance-method")),
        None => Outcome::Stop,
    }
}

/// `classMemberAround`: the class member a call made in `caller` belongs to, and its class.
fn class_member_around(caller: Rc<Node>, context: &dyn Context) -> Option<(Rc<Node>, Rc<Node>)> {
    let mut member = caller;
    let mut depth = 0;
    while member.kind == "function" && depth < 4 {
        let outer = owner_of(&member, context, |n| n.kind == "function" || n.kind == "method" || n.kind == "property")?;
        member = outer;
        depth += 1;
    }
    if member.kind != "method" && member.kind != "property" {
        return None;
    }
    let cls = owner_of(&member, context, |n| n.kind == "class")?;
    Some((member, cls))
}

/// `ownerOf`: the node `node` is declared in, by its qualified name, in its file and around it.
fn owner_of(node: &Node, context: &dyn Context, accept: impl Fn(&Node) -> bool) -> Option<Rc<Node>> {
    // `lastIndexOf('::')`, `cut <= 0` (absent, or at the start) refusing.
    let cut = node.qualified_name.rfind("::")?;
    if cut == 0 {
        return None;
    }
    context
        .get_nodes_by_qualified_name(&node.qualified_name[..cut])
        .iter()
        .find(|n| accept(n) && n.file_path == node.file_path && n.start_line <= node.start_line && n.end_line >= node.end_line)
        .cloned()
}

/// `/(?<![\w$.])class(?![\w$])/.test(text)`.
fn writes_class_keyword(text: &[u16]) -> bool {
    let class = js::units("class");
    let free = |u: u16| !(is_word(u) || u == b'$' as u16);
    (0..text.len().saturating_sub(class.len() - 1)).any(|i| {
        text[i..].starts_with(&class)
            && (i == 0 || (free(text[i - 1]) && text[i - 1] != b'.' as u16))
            && text.get(i + class.len()).is_none_or(|&u| free(u))
    })
}

/// `writesClassBefore`: whether a `class` is written between where `member`
/// starts and the call, outside comments and strings.
fn writes_class_before(member: &Node, r: &Ref, context: &dyn Context) -> bool {
    let Some(lines) = lines_of(r, context) else { return false };
    if f64::from(member.start_line) > r.line {
        return false;
    }
    // `lines.slice(member.startLine - 1, ref.line)`, then the last line cut at
    // the call and the first from the member's start. Of an empty span the
    // reference writes `span[-1]` (a property, not an element), then makes
    // `span[0]` an empty string: the text is ''.
    let (a, b) = js::slice_range(lines.len(), f64::from(member.start_line) - 1.0, Some(r.line));
    let mut span: Vec<Vec<u16>> = lines[a..b].to_vec();
    if span.is_empty() {
        span.push(Vec::new());
    } else {
        let last = span.len() - 1;
        span[last] = js::slice(&span[last], 0.0, Some(r.column)).to_vec();
        let from = if f64::from(member.start_line) == r.line { js::min(f64::from(member.start_column), r.column) } else { f64::from(member.start_column) };
        span[0] = js::slice(&span[0], from, None).to_vec();
    }
    let text: Vec<u16> = span.join(&(b'\n' as u16));
    if !writes_class_keyword(&text) {
        return false;
    }
    writes_class_keyword(&blank_string_contents(&strip_comments_javascript(&text), None))
}

/// `inheritedMethod`: the nearest method named `name` of `cls`'s ancestors, static or instance as asked.
fn inherited_method(cls: &Node, name: &str, is_static: bool, context: &dyn Context) -> Option<Rc<Node>> {
    let mut seen: HashSet<String> = HashSet::from([cls.id.clone()]);
    let mut level = superclasses_of(cls, context);
    let mut depth = 0;
    while depth < MAX_ANCESTRY && !level.is_empty() {
        let mut next: Vec<Rc<Node>> = Vec::new();
        for parent in &level {
            if seen.contains(&parent.id) {
                continue;
            }
            seen.insert(parent.id.clone());
            if let Some(own) = own_method(parent, name, is_static, context) {
                return Some(own);
            }
            next.extend(superclasses_of(parent, context));
        }
        level = next;
        depth += 1;
    }
    None
}

fn superclasses_of(cls: &Node, context: &dyn Context) -> Vec<Rc<Node>> {
    context
        .get_superclass_nodes(&cls.id)
        .map(|nodes| nodes.iter().filter(|n| n.kind == "class" && is_super_call_language(&n.language)).cloned().collect())
        .unwrap_or_default()
}

/// `ownMethod`: of a TypeScript method's overload signatures and its body, the
/// body, which comes last (a stable sort by line and column, then the last).
fn own_method(cls: &Node, name: &str, is_static: bool, context: &dyn Context) -> Option<Rc<Node>> {
    let mut own: Vec<Rc<Node>> = context
        .get_nodes_by_qualified_name(&format!("{}::{}", cls.qualified_name, name))
        .iter()
        .filter(|m| {
            m.kind == "method"
                && m.file_path == cls.file_path
                && m.start_line >= cls.start_line
                && m.end_line <= cls.end_line
                && (m.is_static == Some(true)) == is_static
        })
        .cloned()
        .collect();
    own.sort_by(|a, b| a.start_line.cmp(&b.start_line).then(a.start_column.cmp(&b.start_column)));
    own.pop()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_written_test_is_the_pattern() {
        let w = |t: &str, n: &str| written_on_super(&js::units(t), &js::units(n));
        assert!(w("super.run()", "run"));
        assert!(w("super \n\t. \u{2028} run(", "run"));
        assert!(!w("super.runner()", "run"));
        assert!(!w("super.run$()", "run"));
        assert!(w("super.run-1", "run"));
        assert!(w("super.$x", "$x"));
        assert!(!w("superb.run", "run"));
        assert!(w("super.run", "run"));
        let c = |t: &str| writes_class_keyword(&js::units(t));
        assert!(c("class A"));
        assert!(c("return class{"));
        assert!(!c("x.class"));
        assert!(!c("$class"));
        assert!(!c("classes"));
        assert!(!c("subclass"));
        assert!(c("(class)"));
        assert!(!c("clas"));
        assert_eq!(split_lines(&js::units("a\r\nb\r\r\nc\r")), vec![js::units("a"), js::units("b\r"), js::units("c\r")]);
        assert!(is_identifier("$a_1"));
        assert!(!is_identifier("1a"));
        assert!(!is_identifier("a.b"));
        assert!(!is_identifier(""));
        assert!(!is_identifier("é"));
    }
}
