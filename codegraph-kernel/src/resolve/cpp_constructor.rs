//! `src/resolution/cpp-constructor.ts`, statement for statement: a local C++
//! object construction (`T obj(args)`, a ref shaped `ns::T::T/<arity>`) to the
//! constructor it runs. `resolveCppAliasedType` is not ported yet: the
//! context answers it with the TypeScript function (`Context::resolve_cpp_aliased_type`).
//! Its regular expressions are written out below, the pattern beside each.

use super::context::Context;
use super::js;
use super::node::Node;
use super::outcome::{Outcome, Ref, Resolved};
use crate::jstext::{is_line_terminator, is_space, is_word, trim};
use std::rc::Rc;

/// `isCppConstructorRef`: `language === 'cpp' && kind === 'calls' && /::[^:]+\/\d+$/.test(name)`.
pub fn is_cpp_constructor_ref(r: &Ref) -> bool {
    r.language == "cpp" && r.reference_kind == "calls" && constructor_shaped(&r.reference_name)
}

/// `/::[^:]+\/\d+$/`: the name ends in `/` and digits, and the text before that
/// `/`, back to the colon before it, is not empty and follows a `::`.
fn constructor_shaped(name: &str) -> bool {
    let b = name.as_bytes();
    let digits = b.iter().rev().take_while(|c| c.is_ascii_digit()).count();
    if digits == 0 || digits == b.len() || b[b.len() - digits - 1] != b'/' {
        return false;
    }
    let slash = b.len() - digits - 1;
    match b[..slash].iter().rposition(|&c| c == b':') {
        Some(c) => c >= 1 && c + 1 < slash && b[c - 1] == b':',
        None => false,
    }
}

/// `CONSTRUCTOR_REF = /^(.*)::([^:]+)\/(\d+)$/`: the type as written, the
/// constructor's name and the argument count. The greedy `.*` ends at the last
/// `::` (`[^:]+` holds no colon); `.` takes no line terminator, so the type
/// written before it holds none.
fn constructor_ref(name: &str) -> Option<(&str, &str, &str)> {
    if !constructor_shaped(name) {
        return None;
    }
    let colon = name.rfind(':')?;
    let raw_type = &name[..colon - 1];
    if raw_type.encode_utf16().any(is_line_terminator) {
        return None;
    }
    let rest = &name[colon + 1..];
    let slash = rest.rfind('/')?;
    Some((raw_type, &rest[..slash], &rest[slash + 1..]))
}

/// `/\binitializer_list\b/.test(signature)` (`\b` and `\w` ASCII).
fn names_initializer_list(signature: &str) -> bool {
    let u = js::units(signature);
    let word = js::units("initializer_list");
    (0..u.len()).any(|i| {
        u[i..].starts_with(&word)
            && (i == 0 || !is_word(u[i - 1]))
            && u.get(i + word.len()).is_none_or(|&c| !is_word(c))
    })
}

/// An overload: its key, its nodes, the least and the most arguments it admits.
type Overload = (Vec<u16>, Vec<Rc<Node>>, f64, f64);

struct Shape {
    min: f64,
    max: f64,
    key: Vec<u16>,
}

const BUILTIN_NAMES: [&str; 12] = ["void", "bool", "char", "short", "int", "long", "float", "double", "signed", "unsigned", "const", "volatile"];
const PREFIX_WORDS: [&str; 5] = ["const", "volatile", "struct", "class", "enum"];

fn eq(u: &[u16], s: &str) -> bool {
    u.iter().copied().eq(s.encode_utf16())
}

/// `type.replace(/(.*[\s*&>])([A-Za-z_]\w*)$/, (whole, prefix, name) => keep ? whole : prefix)`:
/// a parameter's name dropped from its type. The name runs to the end and is
/// word units, so the unit before it is the last non-word unit, which must be
/// white space, `*`, `&` or `>`. The match starts where `.*` can reach from:
/// after the last line terminator before that unit.
fn strip_parameter_name(t: &[u16]) -> Vec<u16> {
    let Some(d) = t.iter().rposition(|&u| !is_word(u)) else { return t.to_vec() };
    let delimiter = t[d];
    if !(is_space(delimiter) || delimiter == b'*' as u16 || delimiter == b'&' as u16 || delimiter == b'>' as u16) {
        return t.to_vec();
    }
    let name = &t[d + 1..];
    if name.is_empty() || !(name[0] == b'_' as u16 || crate::jstext::is_ascii_letter(name[0])) {
        return t.to_vec();
    }
    let start = t[..d].iter().rposition(|&u| is_line_terminator(u)).map_or(0, |k| k + 1);
    let prefix = &t[start..=d];
    // `/^(?:const|volatile|struct|class|enum)\s*$/.test(prefix)`
    let word_end = prefix.iter().position(|&u| is_space(u)).unwrap_or(prefix.len());
    let prefix_is_qualifier =
        PREFIX_WORDS.iter().any(|w| eq(&prefix[..word_end], w)) && prefix[word_end..].iter().all(|&u| is_space(u));
    if BUILTIN_NAMES.iter().any(|w| eq(name, w)) || prefix_is_qualifier {
        t.to_vec()
    } else {
        t[..=d].to_vec()
    }
}

fn has(u: &[u16], s: &str) -> bool {
    let s = js::units(s);
    u.windows(s.len()).any(|w| w == &s[..])
}

/// `constructorShape`: admissible argument counts of a `(params)` signature; `None` when it can't be read.
fn constructor_shape(signature: Option<&str>) -> Option<Shape> {
    // `signature?.replace(/;$/, '')`
    let signature = signature.map(|s| s.strip_suffix(';').unwrap_or(s));
    let signature = js::units(signature?);
    if !signature.starts_with(&[b'(' as u16]) || !signature.ends_with(&[b')' as u16]) {
        return None;
    }
    let text = trim(js::slice(&signature, 1.0, Some(-1.0))).to_vec();
    if text.is_empty() || eq(&text, "void") {
        return Some(Shape { min: 0.0, max: 0.0, key: Vec::new() });
    }
    // Split on top-level commas only.
    let mut parts: Vec<Vec<u16>> = Vec::new();
    let mut start = 0;
    let mut depth: i64 = 0;
    let mut quote: Option<u16> = None;
    let mut i = 0;
    while i < text.len() {
        let c = text[i];
        if let Some(q) = quote {
            if c == b'\\' as u16 {
                i += 1;
            } else if c == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if c == b'"' as u16 || c == b'\'' as u16 {
            quote = Some(c);
            i += 1;
            continue;
        }
        if c < 0x80 && b"(<[{".contains(&(c as u8)) {
            depth += 1;
        }
        if c < 0x80 && b")>]}".contains(&(c as u8)) {
            depth -= 1;
        }
        if c == b',' as u16 && depth == 0 {
            parts.push(text[start..i].to_vec());
            start = i + 1;
        }
        i += 1;
    }
    if depth != 0 || quote.is_some() {
        return None;
    }
    parts.push(text[start.min(text.len())..].to_vec());
    // `/[<>]=|==|!=/.test(p)`
    if parts.iter().any(|p| has(p, "<=") || has(p, ">=") || has(p, "==") || has(p, "!=")) {
        return None;
    }
    let variadic = parts.iter().any(|p| has(p, "..."));
    let types: Vec<Vec<u16>> = parts
        .iter()
        .map(|p| {
            // `p.split('=')[0]!.trim()`
            let head = p.split(|&u| u == b'=' as u16).next().unwrap_or(&[]);
            let t = strip_parameter_name(trim(head));
            // `.replace(/\s+/g, '')`
            t.into_iter().filter(|&u| !is_space(u)).collect()
        })
        .collect();
    Some(Shape {
        key: types.join(&(b',' as u16)),
        min: parts.iter().filter(|p| !p.contains(&(b'=' as u16)) && !has(p, "...")).count() as f64,
        max: if variadic { f64::INFINITY } else { parts.len() as f64 },
    })
}

/// `matchCppConstructor`.
pub fn match_cpp_constructor(r: &Ref, context: &dyn Context) -> Outcome {
    let Some((raw_type, ctor_name, count)) = constructor_ref(&r.reference_name) else { return Outcome::Stop };
    let mut ty: String = raw_type.strip_prefix("::").unwrap_or(raw_type).to_string();
    if ty.split("::").last() != Some(ctor_name) {
        return Outcome::Stop;
    }
    // `Number(count)` of ASCII digits: the decimal value, correctly rounded.
    let argc: f64 = count.parse().unwrap_or(f64::NAN);

    // Innermost lexical namespace first, then outward, then global.
    let caller = context.get_node_by_id(&r.from_node_id).flatten();
    let global = raw_type.starts_with("::");
    let mut scopes: Vec<String> =
        if global { Vec::new() } else { caller.map(|c| c.qualified_name.split("::").map(str::to_string).collect()).unwrap_or_default() };
    if !global {
        match context.resolve_cpp_aliased_type(&ty) {
            Some(None) => return Outcome::Stop,
            Some(Some(aliased)) => {
                ty = aliased.target.iter().chain(aliased.rest.iter()).cloned().collect::<Vec<_>>().join("::");
                scopes = if aliased.scope.is_empty() { Vec::new() } else { aliased.scope.split("::").map(str::to_string).collect() };
            }
            None => {}
        }
    }
    let name = ty.split("::").last().unwrap_or("").to_string();
    let mut candidates: Vec<String> = Vec::new();
    for i in (1..=scopes.len()).rev() {
        candidates.push(format!("{}::{}", scopes[..i].join("::"), ty));
    }
    candidates.push(ty.clone());

    for qualified in &candidates {
        let owners = context.get_nodes_by_qualified_name(qualified);
        if !owners.iter().any(|n| n.language == "cpp" && matches!(n.kind, "class" | "struct" | "union")) {
            continue;
        }
        let want = format!("{qualified}::{name}");
        let constructors: Vec<Rc<Node>> = context
            .get_nodes_by_name(&name)
            .iter()
            .filter(|n| n.language == "cpp" && n.kind == "method" && n.qualified_name == want)
            .cloned()
            .collect();
        // Brace-init prefers an initializer_list overload over arity: decline.
        if constructors.iter().any(|n| names_initializer_list(n.signature.as_deref().unwrap_or(""))) {
            return Outcome::Stop;
        }
        // A prototype and its out-of-line definition describe one overload (a
        // Map: the order of first insertion).
        let mut overloads: Vec<Overload> = Vec::new();
        for node in &constructors {
            let Some(shape) = constructor_shape(node.signature.as_deref()) else { return Outcome::Stop };
            match overloads.iter_mut().find(|o| o.0 == shape.key) {
                Some(prior) => {
                    prior.1.push(node.clone());
                    prior.2 = js::min(prior.2, shape.min);
                }
                None => overloads.push((shape.key, vec![node.clone()], shape.min, shape.max)),
            }
        }
        let admitting: Vec<&Overload> = overloads.iter().filter(|o| o.2 <= argc && argc <= o.3).collect();
        if admitting.len() != 1 {
            return Outcome::Stop;
        }
        let nodes = &admitting[0].1;
        // `!n.signature?.endsWith(';')`: a node without a signature is a definition.
        let definitions: Vec<&Rc<Node>> = nodes.iter().filter(|n| !n.signature.as_deref().is_some_and(|s| s.ends_with(';'))).collect();
        let targets: Vec<&Rc<Node>> = if !definitions.is_empty() { definitions } else { nodes.iter().collect() };
        if targets.len() != 1 {
            return Outcome::Stop;
        }
        return Outcome::Resolved(Resolved::new(&targets[0].id, 0.9, "qualified-name"));
    }
    Outcome::Stop
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shapes_of_the_reference() {
        assert!(constructor_shaped("ns::T::T/1"));
        assert!(constructor_shaped("::T::T/12"));
        assert!(constructor_shaped("a::b/c/1"));
        assert!(!constructor_shaped("T/1"));
        assert!(!constructor_shaped("ns::T::/1"));
        assert!(!constructor_shaped("ns::T::T/"));
        assert!(!constructor_shaped("ns::T:x/1"));
        assert!(!constructor_shaped("a::b:c/1"));
        assert_eq!(constructor_ref("ns::T::T/1"), Some(("ns::T", "T", "1")));
        assert_eq!(constructor_ref("a:::b/1"), Some(("a:", "b", "1")));
        assert_eq!(constructor_ref("::T::T/0"), Some(("::T", "T", "0")));
        assert_eq!(constructor_ref("n\ns::T::T/1"), None);
        assert_eq!(constructor_ref("ns::T::T\n/1"), Some(("ns::T", "T\n", "1")));
        assert!(names_initializer_list("(std::initializer_list<int> l)"));
        assert!(!names_initializer_list("(my_initializer_list l)"));
        let key = |s: &str| constructor_shape(Some(s)).map(|sh| (String::from_utf16(&sh.key).unwrap(), sh.min, sh.max));
        assert_eq!(key("(int a, double b = 1);"), Some(("int,double".into(), 1.0, 2.0)));
        assert_eq!(key("(unsigned int)"), Some(("unsignedint".into(), 1.0, 1.0)));
        assert_eq!(key("(const char* name, ...)"), Some(("constchar*,...".into(), 1.0, f64::INFINITY)));
        assert_eq!(key("(std::map<K, V> m)"), Some(("std::map<K,V>".into(), 1.0, 1.0)));
        assert_eq!(key("( void )"), Some(("".into(), 0.0, 0.0)));
        assert_eq!(key("(int x = a == b)"), None);
        assert_eq!(key("(int x"), None);
        assert_eq!(key("(const x)"), Some(("constx".into(), 1.0, 1.0)));
        assert_eq!(key("(struct\nFoo f)"), Some(("structFoo".into(), 1.0, 1.0)));
    }
}
