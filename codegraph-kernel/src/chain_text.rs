//! The text of a call's receiver or callee as a name keeps it. Mirror of
//! `isDeepChain` and `chainText` in src/extraction/tree-sitter.ts, which says
//! why (#3797).

use crate::tree::Node;
use std::borrow::Cow;

// In UTF-16 units, as the reference counts them.
const CHAIN_TEXT_MAX: usize = 1000;
const CHAIN_STEPS_MAX: usize = 32;
const CHAIN_TAIL_MAX: usize = 200;

/// Whether `text` is more than `max` UTF-16 units, read no further than it
/// takes to tell: a unit is one to three bytes.
fn longer_than(text: &str, max: usize) -> bool {
    text.len() > max && (text.len() > max * 3 || text.encode_utf16().nth(max).is_some())
}

/// `isDeepChain`.
pub fn is_deep_chain(node: Node, src: &str) -> bool {
    if !longer_than(&src[node.byte_range()], CHAIN_TEXT_MAX) {
        return false;
    }
    let mut cur = node;
    for _ in 0..CHAIN_STEPS_MAX {
        match cur.named_child(0) {
            Some(next) => cur = next,
            None => return false,
        }
    }
    true
}

/// `chainText`.
pub fn chain_text<'s>(node: Node, src: &'s str) -> Cow<'s, str> {
    if !is_deep_chain(node, src) {
        return Cow::Borrowed(&src[node.byte_range()]);
    }
    let end = node.end_byte();
    let mut kept = end;
    let mut cur = node.named_child(0);
    while let Some(step) = cur {
        if step.start_byte() != node.start_byte() || longer_than(&src[step.end_byte()..end], CHAIN_TAIL_MAX) {
            break;
        }
        kept = step.end_byte();
        cur = step.named_child(0);
    }
    Cow::Owned(format!("(...){}", &src[kept..end]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_utf16_units() {
        assert!(!longer_than(&"a".repeat(1000), 1000));
        assert!(longer_than(&"a".repeat(1001), 1000));
        assert!(!longer_than(&"\u{4e2d}".repeat(1000), 1000)); // 3 bytes, 1 unit
        assert!(longer_than(&"\u{4e2d}".repeat(1001), 1000));
        assert!(!longer_than(&"\u{1f600}".repeat(500), 1000)); // 4 bytes, 2 units
        assert!(longer_than(&"\u{1f600}".repeat(501), 1000));
    }
}
