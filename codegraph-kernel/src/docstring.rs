//! getPrecedingDocstring / cleanCommentMarkers — faithful port of
//! src/extraction/tree-sitter-helpers.ts (#780 wrapper-climb semantics).

use crate::textutil::{is_js_space, js_trim, JS_SPACE_CLASS};
use regex::Regex;
use std::sync::OnceLock;
use crate::tree::Node;

/// DOCSTRING_WRAPPER_TYPES (tree-sitter-helpers.ts).
fn is_wrapper(kind: &str) -> bool {
    matches!(
        kind,
        "export_statement"
            | "decorated_definition"
            | "lexical_declaration"
            | "variable_declaration"
            | "variable_declarator"
            | "ambient_declaration"
            // Objective-C, which the kernel does not walk: kept for parity.
            | "implementation_definition"
    )
}

fn is_comment(kind: &str) -> bool {
    matches!(
        kind,
        "comment" | "line_comment" | "block_comment" | "documentation_comment"
    )
}

struct Cleaners {
    block_open: Regex,
    block_close: Regex,
    lua_open: Regex,
    lua_close: Regex,
    paren_star_open: Regex,
    paren_star_close: Regex,
    brace_open: Regex,
    brace_close: Regex,
    slashes: Regex,
    dashes: Regex,
    hash: Regex,
    percent: Regex,
}

fn cleaners() -> &'static Cleaners {
    static C: OnceLock<Cleaners> = OnceLock::new();
    // The line strips' `\s` is JS `\s` (JS_SPACE_CLASS), not the regex
    // crate's: that one counts U+0085 and not U+FEFF, the reverse of JS.
    let s = JS_SPACE_CLASS;
    C.get_or_init(|| Cleaners {
        block_open: Regex::new(r"^/\*+!?").unwrap(),
        block_close: Regex::new(r"\*+/$").unwrap(),
        lua_open: Regex::new(r"^--\[=*\[").unwrap(),
        lua_close: Regex::new(r"\]=*\]$").unwrap(),
        paren_star_open: Regex::new(r"^\(\*").unwrap(),
        paren_star_close: Regex::new(r"\*\)$").unwrap(),
        brace_open: Regex::new(r"^\{").unwrap(),
        brace_close: Regex::new(r"\}$").unwrap(),
        slashes: Regex::new(&format!(r"\A//[/!]?{s}?")).unwrap(),
        dashes: Regex::new(&format!(r"\A--{s}?")).unwrap(),
        hash: Regex::new(&format!(r"\A#{s}?")).unwrap(),
        percent: Regex::new(&format!(r"\A%+{s}?")).unwrap(),
    })
}

/// One of the line strips above, tried at byte `pos` of `s`: the bytes it
/// matches. None of them matches empty.
fn regex_at(pat: &Regex) -> impl FnMut(&str, usize) -> Option<usize> + '_ {
    move |s, pos| pat.find(&s[pos..]).filter(|m| !m.is_empty()).map(|m| m.end())
}

/// The block-continuation strip `^\s*\*\s?` (JS `\s`) tried at byte `pos` of
/// `s`: the bytes it matches. The greedy `\s*` may cross line terminators
/// (the CRLF shape that leaves a bare `\r`, see `js_multiline_strip`); `*` is
/// not a space, so greedy-then-`\*` needs no backtracking.
///
/// It is tried after every line terminator, and a run of n terminators holds
/// n line starts whose `\s*` all end where the run ends: scanning the run
/// again from each, as a regex does, costs n² (a comment of 160,000 blank
/// lines took a minute). `run` is the last whitespace run scanned, `(start,
/// end)` in bytes: every character in `start..end` is a JS space and the one
/// at `end` is not, so from any `pos` in `start..=end` the run ends at `end`.
fn star_continuation_at(s: &str, pos: usize, run: &mut Option<(usize, usize)>) -> Option<usize> {
    let end = match *run {
        Some((start, end)) if start <= pos && pos <= end => end,
        _ => {
            let end = s.len() - s[pos..].trim_start_matches(is_js_space).len();
            *run = Some((pos, end));
            end
        }
    };
    if !s[end..].starts_with('*') {
        return None;
    }
    let after = end + 1;
    let opt_space = s[after..].chars().next().filter(|c| is_js_space(*c)).map_or(0, char::len_utf8);
    Some(after + opt_space - pos)
}

/// JS multiline `^` anchors after \n, \r, U+2028, U+2029; the regex crate's
/// `(?m)^` anchors after `\n` only. On CRLF content the JS engine finds a line
/// start after the `\r`, so a greedy leading `\s*` (the block-continuation
/// rule) consumes the `\n` and leaves the bare `\r` in the docstring —
/// byte-parity on CRLF checkouts (every Windows autocrlf clone) depends on
/// reproducing exactly that.
fn is_js_line_terminator(ch: char) -> bool {
    matches!(ch, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// JS-semantics `str.replace(/^<pat>/gm, "")`: try `pat` at position 0 and
/// after every JS line terminator, left to right, resuming after each match's
/// end — a faithful /g replace. `pat(s, pos)` is one `^<pat>` tried at byte
/// `pos` of `s`, the bytes it matches, never empty; it spells JS `\s` out
/// (`JS_SPACE_CLASS`, `is_js_space`), so U+FEFF is a space and U+0085 is not,
/// as in JS.
fn js_multiline_strip(s: &str, mut pat: impl FnMut(&str, usize) -> Option<usize>) -> String {
    let mut out = String::with_capacity(s.len());
    let mut last = 0usize;
    let mut pos = 0usize;
    while pos <= s.len() {
        let at_line_start = pos == 0
            || s[..pos].chars().next_back().is_some_and(is_js_line_terminator);
        if at_line_start {
            if let Some(len) = pat(s, pos) {
                out.push_str(&s[last..pos]);
                last = pos + len;
                pos = last;
                continue;
            }
        }
        match s[pos..].chars().next() {
            Some(c) => pos += c.len_utf8(),
            None => break,
        }
    }
    out.push_str(&s[last..]);
    out
}

/// cleanCommentMarkers — strip comment syntax, keep the prose. Both trims are
/// JS `trim()` (`js_trim`).
pub fn clean_comment_markers(comment: &str) -> String {
    let c = cleaners();
    let mut s = js_trim(comment).to_string();
    if s.starts_with("/*") {
        s = c.block_open.replace(&s, "").into_owned();
        s = c.block_close.replace(&s, "").into_owned();
    } else if s.starts_with("--[") {
        s = c.lua_open.replace(&s, "").into_owned();
        s = c.lua_close.replace(&s, "").into_owned();
    } else if s.starts_with("(*") {
        s = c.paren_star_open.replace(&s, "").into_owned();
        s = c.paren_star_close.replace(&s, "").into_owned();
    } else if s.starts_with('{') {
        s = c.brace_open.replace(&s, "").into_owned();
        s = c.brace_close.replace(&s, "").into_owned();
    }
    s = js_multiline_strip(&s, regex_at(&c.slashes));
    s = js_multiline_strip(&s, regex_at(&c.dashes));
    s = js_multiline_strip(&s, regex_at(&c.hash));
    s = js_multiline_strip(&s, regex_at(&c.percent));
    let mut run = None;
    s = js_multiline_strip(&s, |t, p| star_continuation_at(t, p, &mut run));
    js_trim(&s).to_string()
}

/// getPrecedingDocstring — collect the comment run immediately preceding the
/// node (climbing out of declaration wrappers first), cleaned and joined.
/// Returns None when there is no preceding comment (a PRESENT-but-empty
/// docstring after cleaning still returns Some(""), matching the TS helper).
pub fn preceding_docstring(node: Node, src: &str) -> Option<String> {
    preceding_docstring_stepping_over(node, src, &[])
}

/// getPrecedingDocstring's `stepOver` — sibling kinds that may stand between
/// the declaration and its comments without ending the run (Dart's
/// `annotation`: `/// Builds it.` `@override` `Widget build(…)`). They are not
/// part of the docstring; the comments on either side of one still join.
pub fn preceding_docstring_stepping_over(
    node: Node,
    src: &str,
    step_over: &[&str],
) -> Option<String> {
    preceding_docstring_with(node, src, step_over, false, false, false)
}

/// getPrecedingDocstring's `skipTrailing` alone: the comments above the node,
/// without one written after code on the line before (`retries: 3, // per
/// request` documents `retries`, not the member under it). For an object
/// literal's data members (#3408).
pub fn preceding_docstring_skipping_trailing(node: Node, src: &str) -> Option<String> {
    preceding_docstring_with(node, src, &[], true, false, false)
}

/// getPrecedingDocstring's `skipTrailing`, `skipDetached` and `skipDirectives`,
/// which Go turns on together for the doc comment go doc shows. The comments
/// the run opens with that belong to the line above are left out: one written
/// after code on its line (`const n = 4 // four.`), and any that begins on the
/// line such a comment ends. Of the rest, only the comments that end on the
/// line right above the declaration, together with the ones written on the
/// lines just before them, are kept: a blank line ends the docstring, and a
/// comment that ends on the declaration's own line documents nothing. A
/// directive among them (`//go:embed static`, `//nolint:errcheck`) is left out
/// of the text.
pub fn preceding_go_doc_comment(node: Node, src: &str) -> Option<String> {
    preceding_docstring_with(node, src, &[], true, true, true)
}

fn preceding_docstring_with(
    node: Node,
    src: &str,
    step_over: &[&str],
    skip_trailing: bool,
    skip_detached: bool,
    skip_directives: bool,
) -> Option<String> {
    let mut anchor = node;
    while let Some(parent) = anchor.parent() {
        if is_wrapper(parent.kind()) {
            anchor = parent;
        } else {
            break;
        }
    }

    let mut comments: Vec<Node> = Vec::new();
    let mut sibling = anchor.prev_named_sibling();
    while let Some(s) = sibling {
        if is_comment(s.kind()) {
            comments.push(s);
            sibling = s.prev_named_sibling();
        } else if step_over.contains(&s.kind()) {
            sibling = s.prev_named_sibling();
        } else {
            break;
        }
    }
    comments.reverse(); // collected nearest-first; TS unshifts to keep source order

    let mut first = 0;
    if skip_trailing {
        let mut end_row = 0;
        for c in &comments {
            let trails = if first == 0 {
                follows_code_on_its_line(*c, src)
            } else {
                c.start_position().row == end_row
            };
            if !trails {
                break;
            }
            end_row = c.end_position().row;
            first += 1;
        }
    }
    if skip_detached {
        // Walk back from the declaration: the last comment must end on the
        // line above it, and each one before joins while it ends on the line
        // the next one starts, or the line before that.
        let mut start = comments.len();
        if start > first && comments[start - 1].end_position().row + 1 == anchor.start_position().row {
            start -= 1;
            while start > first
                && comments[start - 1].end_position().row + 1 >= comments[start].start_position().row
            {
                start -= 1;
            }
        }
        first = start;
    }
    let doc_comments: Vec<Node> = comments[first..]
        .iter()
        .copied()
        .filter(|c| !skip_directives || !is_directive(&src[c.byte_range()]))
        .collect();
    if doc_comments.is_empty() {
        return None;
    }
    let joined = doc_comments
        .iter()
        .map(|c| clean_comment_markers(&src[c.byte_range()]))
        .collect::<Vec<_>>()
        .join("\n");
    Some(js_trim(&joined).to_string())
}

/// isDirective (tree-sitter-helpers.ts) — a comment directive Go tools read,
/// which go doc leaves out of a doc comment's text (go/ast's isDirective): a
/// `//` comment with no space after the slashes that is `//line `, `//extern `
/// or `//export ` followed by text, or that opens with a lowercase word, a
/// colon and a lowercase letter or digit (`//go:embed x`, `//nolint:errcheck`).
fn is_directive(comment: &str) -> bool {
    let Some(text) = comment.strip_prefix("//") else {
        return false;
    };
    if text.starts_with("line ") || text.starts_with("extern ") || text.starts_with("export ") {
        return true;
    }
    let word_char = |b: &u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    let bytes = text.as_bytes();
    let word = bytes.iter().take_while(|b| word_char(b)).count();
    word > 0 && bytes.get(word) == Some(&b':') && bytes.get(word + 1).is_some_and(word_char)
}

/// followsCodeOnItsLine (tree-sitter-helpers.ts) — whether code comes before
/// `node` on the line it starts on.
fn follows_code_on_its_line(node: Node, src: &str) -> bool {
    let before = src[..node.start_byte()].trim_end_matches([' ', '\t']);
    !before.is_empty() && !before.ends_with(['\n', '\r'])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_line_and_block_markers() {
        assert_eq!(clean_comment_markers("// hello"), "hello");
        assert_eq!(clean_comment_markers("/// doc line"), "doc line");
        assert_eq!(
            clean_comment_markers("/**\n * Adds things.\n * @param a first\n */"),
            "Adds things.\n@param a first"
        );
    }

    /// CRLF parity with the JS reference: multiline `^` matches after `\r`,
    /// so the block-continuation `\s*` eats the `\n` and the bare `\r`
    /// survives in the cleaned docstring (pinned against the wasm extractor
    /// on a CRLF checkout — the Windows autocrlf shape).
    #[test]
    fn crlf_matches_js_reference() {
        assert_eq!(
            clean_comment_markers("/**\r\n * Class docs.\r\n * Multi-line.\r\n */"),
            "Class docs.\rMulti-line."
        );
        assert_eq!(
            clean_comment_markers("// a\r\n// b"),
            "a\r\nb"
        );
    }

    /// Whitespace is JavaScript's in both trims and in every line strip's
    /// `\s`: U+FEFF and U+3000 are stripped, U+0085 is kept (it is no JS
    /// space), on line, block, hash and dash comments alike. Expected values
    /// are what cleanCommentMarkers returns under node for the same inputs.
    #[test]
    fn whitespace_is_javascripts() {
        let (bom, nel) = ('\u{FEFF}', '\u{85}');
        assert_eq!(clean_comment_markers(&format!("{bom}// a{bom}")), "a");
        assert_eq!(clean_comment_markers(&format!("//{bom}a")), "a");
        assert_eq!(clean_comment_markers(&format!("{nel}// a{nel}")), format!("{nel}// a{nel}"));
        assert_eq!(clean_comment_markers(&format!("//{nel}a")), format!("{nel}a"));
        assert_eq!(clean_comment_markers(&format!("#{bom}a\n#{nel}b")), format!("a\n{nel}b"));
        assert_eq!(clean_comment_markers("--\u{3000}a"), "a");
        assert_eq!(clean_comment_markers(&format!("/**\n{bom}* a\n{nel}* b\n */")), format!("a\n{nel}* b"));
        assert_eq!(clean_comment_markers(&format!("/* a{nel} */")), format!("a{nel}"));
        assert_eq!(clean_comment_markers(&format!("/* a{bom} */")), "a");
    }

    /// The block-continuation strip across runs of line terminators: each
    /// line start in a run reads to the run's end, and the run is scanned
    /// once. Expected values are cleanCommentMarkers under node.
    #[test]
    fn continuation_strip_across_terminator_runs() {
        assert_eq!(clean_comment_markers("%\r\r\rx"), "x");
        assert_eq!(clean_comment_markers("%\u{2028}\u{2028}\u{2028}x"), "x");
        assert_eq!(clean_comment_markers("%\r\r\r*x"), "x");
        assert_eq!(clean_comment_markers("%\r \r \r *  x"), "x");
        assert_eq!(clean_comment_markers("%a\r\r*b"), "a\rb");
        assert_eq!(clean_comment_markers("%a\r\r\rb\r *c"), "a\r\r\rb\rc");
        assert_eq!(clean_comment_markers("/*a\r\n\r\n*b*/"), "a\rb");
        assert_eq!(clean_comment_markers("/**a\r\n \r\n * b\r\n\r\nc */"), "a\rb\r\n\r\nc");
        assert_eq!(clean_comment_markers("/*a\u{2029}\u{2029} \u{2029}*b\u{2028}c*/"), "a\u{2029}b\u{2028}c");
        assert_eq!(clean_comment_markers("/*\r\n\r\n\r\nx */"), "x");
        assert_eq!(clean_comment_markers("/**\n\n\n * a\n\n\n * b\n */"), "a\nb");
        assert_eq!(clean_comment_markers("//\n\n\nx"), "x");
        assert_eq!(clean_comment_markers("/*\n \n \n*/"), "");
    }

    /// A comment holding a long run of line terminators: the continuation
    /// strip, tried at every line start, read the rest of the run from each
    /// (a regex `^\s*\*`), so 160,000 terminators took 16 to 63 s (Erlang
    /// verification round 3). Now it costs about what a comment of as many
    /// spaces does, which has one line start. Timed in release only, against
    /// that comment, with a wide margin.
    #[cfg(not(debug_assertions))]
    #[test]
    fn a_long_run_of_line_terminators_cleans_in_linear_time() {
        let time = |s: &str| {
            (0..3)
                .map(|_| {
                    let t0 = std::time::Instant::now();
                    std::hint::black_box(clean_comment_markers(s));
                    t0.elapsed()
                })
                .min()
                .unwrap()
        };
        let n = 160_000;
        let spaces = time(&format!("/*{}x */", " ".repeat(n)));
        for t in ["\n", "\r", "\r\n", "\u{2028}", "\u{2029}"] {
            for s in [format!("/*{}x */", t.repeat(n)), format!("%{}x", t.repeat(n)), format!("%{}x", format!("{t} ").repeat(n))] {
                let runs = time(&s);
                assert!(runs <= spaces * 10 + std::time::Duration::from_millis(50), "{t:?}: {runs:?} against {spaces:?}");
            }
        }
    }

    /// A `step_over` kind is passed without ending the run, and the comments
    /// on either side of it join; any other node still ends it. With no
    /// step-over kinds the walk stops at the first non-comment, as before.
    #[test]
    fn steps_over_only_the_listed_kinds() {
        let grammar = crate::langs::grammar_for("dart").expect("dart grammar");
        let mut parser = tree_sitter::Parser::new();
        parser.set_language(&grammar).unwrap();
        let src = "void g() {}\n/// a\n@x\n// b\nvoid f() {}\n";
        let tree = crate::tree::parse_utf8(&mut parser, src).unwrap();
        let root = tree.root_node();
        let f = (0..root.named_child_count())
            .filter_map(|i| root.named_child(i))
            .filter(|n| n.kind() == "function_signature")
            .nth(1)
            .expect("f's signature");
        assert_eq!(preceding_docstring(f, src).as_deref(), Some("b"));
        assert_eq!(
            preceding_docstring_stepping_over(f, src, &["annotation"]).as_deref(),
            Some("a\nb")
        );
    }

    /// Skipping trailing comments leaves out one written after code on its
    /// line and one beginning on the line it ends; a comment on a line of its
    /// own still opens the run. Without it, nothing is left out.
    #[test]
    fn skips_the_comments_that_trail_code() {
        let grammar = crate::langs::grammar_for("go").expect("go grammar");
        let mut parser = tree_sitter::Parser::new();
        parser.set_language(&grammar).unwrap();
        let src = "package p\n\nconst n = 4 /* a */ // b\n// c\nfunc f() {}\n\nvar m = 1 // d\nfunc g() {}\n";
        let tree = crate::tree::parse_utf8(&mut parser, src).unwrap();
        let root = tree.root_node();
        let func = |name: &str| {
            (0..root.named_child_count())
                .filter_map(|i| root.named_child(i))
                .find(|n| {
                    n.kind() == "function_declaration"
                        && n.child_by_field_name("name").map(|id| &src[id.byte_range()]) == Some(name)
                })
                .expect(name)
        };
        let skipping_trailing = |n| preceding_docstring_with(n, src, &[], true, false, false);
        assert_eq!(preceding_docstring(func("f"), src).as_deref(), Some("a\nb\nc"));
        assert_eq!(skipping_trailing(func("f")).as_deref(), Some("c"));
        assert_eq!(preceding_docstring(func("g"), src).as_deref(), Some("d"));
        assert_eq!(skipping_trailing(func("g")), None);
    }

    /// Skipping detached comments keeps the comments that end on the line
    /// above the declaration and those on the lines just before them; a blank
    /// line ends the run, and a comment on the declaration's own line is not
    /// kept. Without it, every comment is.
    #[test]
    fn skips_the_comments_a_blank_line_detaches() {
        let grammar = crate::langs::grammar_for("go").expect("go grammar");
        let mut parser = tree_sitter::Parser::new();
        parser.set_language(&grammar).unwrap();
        let src = "package p\n\n// a\n\n// b\n/*\nc\n*/\n// d\nfunc f() {}\n\n// e\n\nfunc g() {}\n\n/* h */ func h() {}\n";
        let tree = crate::tree::parse_utf8(&mut parser, src).unwrap();
        let root = tree.root_node();
        let func = |name: &str| {
            (0..root.named_child_count())
                .filter_map(|i| root.named_child(i))
                .find(|n| {
                    n.kind() == "function_declaration"
                        && n.child_by_field_name("name").map(|id| &src[id.byte_range()]) == Some(name)
                })
                .expect(name)
        };
        let skipping_detached = |n| preceding_docstring_with(n, src, &[], false, true, false);
        assert_eq!(preceding_docstring(func("f"), src).as_deref(), Some("a\nb\nc\nd"));
        assert_eq!(skipping_detached(func("f")).as_deref(), Some("b\nc\nd"));
        assert_eq!(preceding_docstring(func("g"), src).as_deref(), Some("e"));
        assert_eq!(skipping_detached(func("g")), None);
        assert_eq!(preceding_docstring(func("h"), src).as_deref(), Some("h"));
        assert_eq!(skipping_detached(func("h")), None);
    }

    /// The directive shapes go/ast leaves out of a doc comment's text, and
    /// the near misses it keeps.
    #[test]
    fn recognizes_go_directives() {
        for directive in ["//go:embed x", "//nolint:errcheck", "//a1:b", "//line f.go:1", "//extern f", "//export F"] {
            assert!(is_directive(directive), "{directive}");
        }
        for comment in ["// nolint:errcheck", "//TODO: x", "//https://go.dev", "//go:", "//:x", "//line", "/*go:embed x*/", "//go-x:y"] {
            assert!(!is_directive(comment), "{comment}");
        }
    }

    /// Skipping directives leaves them out of the docstring's text but not
    /// out of the comment run: one beside a doc comment drops out of it, and a
    /// declaration whose only comment is one has no docstring.
    #[test]
    fn skips_directives_in_the_text_only() {
        let grammar = crate::langs::grammar_for("go").expect("go grammar");
        let mut parser = tree_sitter::Parser::new();
        parser.set_language(&grammar).unwrap();
        let src = "package p\n\n// a\n//go:noinline\n// b\nfunc f() {}\n\n//nolint:unparam\nfunc g() {}\n";
        let tree = crate::tree::parse_utf8(&mut parser, src).unwrap();
        let root = tree.root_node();
        let func = |name: &str| {
            (0..root.named_child_count())
                .filter_map(|i| root.named_child(i))
                .find(|n| {
                    n.kind() == "function_declaration"
                        && n.child_by_field_name("name").map(|id| &src[id.byte_range()]) == Some(name)
                })
                .expect(name)
        };
        assert_eq!(preceding_docstring(func("f"), src).as_deref(), Some("a\ngo:noinline\nb"));
        assert_eq!(preceding_go_doc_comment(func("f"), src).as_deref(), Some("a\nb"));
        assert_eq!(preceding_docstring(func("g"), src).as_deref(), Some("nolint:unparam"));
        assert_eq!(preceding_go_doc_comment(func("g"), src), None);
    }
}
