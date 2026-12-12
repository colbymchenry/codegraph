//! `src/resolution/object-members.ts`: an object literal's data members, the
//! `field` nodes of a TypeScript or JavaScript file, which the resolver is
//! never shown (#3408). `isObjectDataMember` is ported; the SQL fragment and
//! the two filters (`withoutObjectDataMembers`, its stream form) belong to the
//! context's side, which applies them to every list it hands out, and stay
//! there.

use super::node::Node;

/// The languages whose `field` nodes are an object literal's data members.
pub const OBJECT_MEMBER_LANGUAGES: [&str; 4] = ["typescript", "tsx", "javascript", "jsx"];

/// `isObjectDataMember(node)`.
pub fn is_object_data_member(node: &Node) -> bool {
    node.kind == "field" && OBJECT_MEMBER_LANGUAGES.contains(&node.language.as_str())
}

/// `isObjectDataMember` on every node of a packed list (`data`): the places
/// of those it holds, comma-joined.
pub fn debug_step(name: &str, data: &[u8], _arg: &str) -> Option<Result<String, String>> {
    if name != "isObjectDataMember" {
        return None;
    }
    Some(super::node::decode_nodes(data).map(|nodes| {
        nodes.iter().enumerate().filter(|(_, n)| is_object_data_member(n)).map(|(i, _)| i.to_string()).collect::<Vec<_>>().join(",")
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_field_of_a_script_language_only() {
        for (kind, language, want) in [
            ("field", "typescript", true),
            ("field", "tsx", true),
            ("field", "javascript", true),
            ("field", "jsx", true),
            ("field", "java", false),
            ("field", "csharp", false),
            ("property", "typescript", false),
            ("field", "TypeScript", false),
        ] {
            assert_eq!(is_object_data_member(&Node::new("x", kind, "x", "x", "f", language)), want, "{kind} {language}");
        }
    }
}
