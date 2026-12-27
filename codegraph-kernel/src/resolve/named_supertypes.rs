//! The supertypes a type's declarations name, asked by the type's name, for four
//! languages (name-matcher.ts: `dartSupertypesOf` with `dartHeadOf`, `swiftDeclOf` with
//! `swiftHeadOf`, `objcSupertypesOf`, and `scalaSupertypesOf`), in the native kernel.
//!
//! The reference's `declaredSupertypes` asks the project by a type's name for these four
//! languages: every declaration of the name, its head read from the lines of its file. Each
//! function here is a leaf over a `Context` (`context.rs`): nothing is routed to them yet,
//! and they keep no memo. The reference's memo only remembers answers that are pure
//! functions of the context's data, so an answer never depends on what was asked before.
//! The dispatcher (`declaredSupertypes`, which picks a language's branch) comes with the port
//! of the other languages' heads; until then the debug step answers its call `declared` with
//! the text `"notPortedYet"`.
//!
//! `debug_step` answers the Dart, Swift, Objective-C and Scala calls as the text form of
//! `via_import_steps.rs` does (one step on a data context, one answer a call). The frame steps
//! (`dartHeadLines`, `scalaSupersLines`, `swiftHeadLines`, `objcSuperLines`) answer one
//! declaration's lines, carried as binary frames of UTF-16 units.
//!
//! Each pattern of the reference is a hand-written matcher below, with its JavaScript
//! pattern in a comment above it. A line is read as UTF-16 units: `\s` is
//! `jstext::is_space`, `\w` is `jstext::is_word`, `\b` is `jstext::is_boundary`, and
//! `[A-Za-z_]` is the ASCII letters. Every name answered is ASCII, so it is a `String`.
//!
//! No function panics on any input: a start line of 0, an end line before the start,
//! a line past the file, or a file the context does not have are answered as the
//! reference answers them.

use super::context::Context;
use super::data_context::DataContext;
use super::json::{parse, Json};
use super::node::Node;
use super::seam_gates::{join_lines, lines_of};
use crate::jstext::{is_boundary, is_space, is_word};
use std::rc::Rc;

const NEWLINE: u16 = b'\n' as u16;
const SPACE: u16 = b' ' as u16;
const SLASH: u16 = b'/' as u16;
const STAR: u16 = b'*' as u16;
const LT: u16 = b'<' as u16;
const GT: u16 = b'>' as u16;
const LBRACE: u16 = b'{' as u16;
const RBRACE: u16 = b'}' as u16;
const SEMI: u16 = b';' as u16;
const EQUALS: u16 = b'=' as u16;
const DOLLAR: u16 = b'$' as u16;
const UNDERSCORE: u16 = b'_' as u16;
const DOT: u16 = b'.' as u16;
const LBRACKET: u16 = b'[' as u16;
const RBRACKET: u16 = b']' as u16;
const LPAREN: u16 = b'(' as u16;
const RPAREN: u16 = b')' as u16;
const COLON: u16 = b':' as u16;
const COMMA: u16 = b',' as u16;

/// `[A-Za-z_]` on one unit.
fn is_ident_start(u: u16) -> bool {
    matches!(u, 0x41..=0x5A | 0x61..=0x7A) || u == UNDERSCORE
}

/// `[A-Za-z]` on one unit.
fn is_ascii_letter(u: u16) -> bool {
    matches!(u, 0x41..=0x5A | 0x61..=0x7A)
}

/// The line terminators `.` does not match: `\n`, `\r`, U+2028 and U+2029.
fn is_line_terminator(u: u16) -> bool {
    matches!(u, 0x0A | 0x0D | 0x2028 | 0x2029)
}

/// Whether `word` (ASCII) occurs in `units` at `i`.
fn at(units: &[u16], i: usize, word: &str) -> bool {
    word.bytes().enumerate().all(|(k, b)| units.get(i + k) == Some(&(b as u16)))
}

/// The ASCII text of `units` (every unit is ASCII where it is read).
fn ascii(units: &[u16]) -> String {
    units.iter().map(|&u| u as u8 as char).collect()
}

// ---------------------------------------------------------------- Dart

/// The reference's `DART_TYPE_KINDS`. `mixin` and `extension` are kept as the reference has them. No node
/// carries either kind today: the engine extracts a Dart mixin or extension as a `class`, and the kind list of
/// buffers.rs has neither, so a data model cannot carry them either.
const DART_TYPE_KINDS: [&str; 7] = ["class", "interface", "enum", "mixin", "extension", "struct", "trait"];

/// The reference's `DART_HEAD_WORDS`: dropped from the names of a clause.
const DART_HEAD_WORDS: [&str; 4] = ["extends", "with", "implements", "on"];

/// A Dart declaration's head: the names it supertypes, and whether it is an `extension`.
#[derive(Debug, PartialEq)]
pub struct DartHead {
    pub supers: Vec<String>,
    pub extension: bool,
}

/// `dartHeadOf(decl, context)`: the head of a declaration read from its file (`lines_of`; a file the
/// context does not have is no lines), the first 41 lines at most.
pub fn dart_head_of(decl: &Node, ctx: &dyn Context) -> DartHead {
    let lines = lines_of(ctx, &decl.file_path).unwrap_or_default();
    dart_head_in(decl.start_line, decl.end_line, &lines)
}

/// The head of one declaration whose lines are `lines` (the file's lines as `lines_of` reads them): the
/// core of `dart_head_of`, with a text of UTF-16 units, so a lone surrogate is kept.
pub fn dart_head_in(start_line: u32, end_line: u32, lines: &[Vec<u16>]) -> DartHead {
    // `lines.slice(startLine - 1, Math.min(endLine, startLine + 40)).join('\n')`.
    let start = start_line as f64 - 1.0;
    let end = (end_line as f64).min(start_line as f64 + 40.0);
    let text = strip_dart_comments(&join_lines(lines, start, end, NEWLINE));
    let flat = dart_flat(&text);
    let keyword = leftmost_dart_keyword(&flat);
    let head: &[u16] = match keyword {
        Some((at, _)) => &flat[at..],
        None => &flat,
    };
    let clause = dart_clause(head);
    DartHead {
        supers: dart_identifiers(clause),
        extension: matches!(keyword, Some((_, "extension"))) && !starts_extension_type(head),
    }
}

/// Block comments, then line comments, each to one space (the reference's order):
/// `.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ')`.
fn strip_dart_comments(text: &[u16]) -> Vec<u16> {
    // A `/*` with no `*/` after it stays as text; once one search has failed, no later
    // `/*` has a `*/` after it either, so the search is not repeated.
    let mut no_close = false;
    let mut blocks = Vec::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        if !no_close && text[i] == SLASH && text.get(i + 1) == Some(&STAR) {
            match find_block_close(text, i + 2) {
                Some(j) => {
                    blocks.push(SPACE);
                    i = j + 2;
                    continue;
                }
                None => no_close = true,
            }
        }
        blocks.push(text[i]);
        i += 1;
    }
    // `/\/\/[^\n]*/`: from `//` up to the next `\n` (which stays) or the end.
    let mut out = Vec::with_capacity(blocks.len());
    let mut i = 0;
    while i < blocks.len() {
        if blocks[i] == SLASH && blocks.get(i + 1) == Some(&SLASH) {
            out.push(SPACE);
            i += 2;
            while i < blocks.len() && blocks[i] != NEWLINE {
                i += 1;
            }
            continue;
        }
        out.push(blocks[i]);
        i += 1;
    }
    out
}

/// The first `*/` at or after `from`: the index of its `*`.
fn find_block_close(text: &[u16], from: usize) -> Option<usize> {
    (from..text.len().saturating_sub(1)).find(|&j| text[j] == STAR && text[j + 1] == SLASH)
}

/// `flat`: the units at depth 0 of `<` … `>`, up to a `{` or `;` at depth 0.
fn dart_flat(text: &[u16]) -> Vec<u16> {
    let mut depth = 0usize;
    let mut flat = Vec::with_capacity(text.len());
    for &u in text {
        if u == LT {
            depth += 1;
        } else if u == GT {
            depth = depth.saturating_sub(1);
        } else if depth == 0 {
            if u == LBRACE || u == SEMI {
                break;
            }
            flat.push(u);
        }
    }
    flat
}

/// `/\b(class|mixin|extension|enum)\b/` on `flat`: the leftmost whole word, and which.
fn leftmost_dart_keyword(flat: &[u16]) -> Option<(usize, &'static str)> {
    const WORDS: [&str; 4] = ["class", "mixin", "extension", "enum"];
    (0..flat.len()).find_map(|i| {
        WORDS
            .iter()
            .find(|w| at(flat, i, w) && is_boundary(flat, i) && is_boundary(flat, i + w.len()))
            .map(|w| (i, *w))
    })
}

/// `/(?:\b(?:extends|with|implements|on)\b|=)([\s\S]*)$/` on `head`: the text after the
/// leftmost match, or the empty text.
fn dart_clause(head: &[u16]) -> &[u16] {
    const WORDS: [&str; 4] = ["extends", "with", "implements", "on"];
    for i in 0..head.len() {
        if head[i] == EQUALS {
            return &head[i + 1..];
        }
        for w in WORDS {
            if at(head, i, w) && is_boundary(head, i) && is_boundary(head, i + w.len()) {
                return &head[i + w.len()..];
            }
        }
    }
    &[]
}

/// `/[A-Za-z_$][\w$]*/g` on a clause, minus the four words the clause holds.
fn dart_identifiers(clause: &[u16]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < clause.len() {
        if is_ident_start_dart(clause[i]) {
            let start = i;
            i += 1;
            while i < clause.len() && (is_word(clause[i]) || clause[i] == DOLLAR) {
                i += 1;
            }
            let name = ascii(&clause[start..i]);
            if !DART_HEAD_WORDS.contains(&name.as_str()) {
                out.push(name);
            }
        } else {
            i += 1;
        }
    }
    out
}

/// `[A-Za-z_$]` on one unit.
fn is_ident_start_dart(u: u16) -> bool {
    is_ident_start(u) || u == DOLLAR
}

/// `/^extension\s+type\b/` on `head` (`head` starts with the keyword `extension`).
fn starts_extension_type(head: &[u16]) -> bool {
    if !at(head, 0, "extension") {
        return false;
    }
    let mut i = "extension".len();
    let blanks_from = i;
    while i < head.len() && is_space(head[i]) {
        i += 1;
    }
    i > blanks_from && at(head, i, "type") && is_boundary(head, i + "type".len())
}

/// `dartSupertypesOf(typeName, context)`: the supertypes of every Dart declaration of
/// the name whose kind is a type kind, in the context's order, repeats kept.
pub fn dart_supertypes_of(type_name: &str, ctx: &dyn Context) -> Vec<String> {
    let mut names = Vec::new();
    for decl in ctx.get_nodes_by_name(type_name).iter() {
        if decl.language != "dart" || !DART_TYPE_KINDS.contains(&decl.kind) {
            continue;
        }
        names.extend(dart_head_of(decl, ctx).supers);
    }
    names
}

// ---------------------------------------------------------------- Scala

/// The reference's `SCALA_TYPE_KINDS`.
const SCALA_TYPE_KINDS: [&str; 7] = ["class", "trait", "interface", "enum", "struct", "module", "namespace"];

/// `scalaSupertypesOf(typeName, context)`: the supertypes of every Scala declaration of
/// the name whose kind is a type kind, in the context's order. The name itself and
/// `with` and `derives` are dropped; the pieces after each dot are kept.
pub fn scala_supertypes_of(type_name: &str, ctx: &dyn Context) -> Vec<String> {
    let mut names = Vec::new();
    for decl in ctx.get_nodes_by_name(type_name).iter() {
        if decl.language != "scala" || !SCALA_TYPE_KINDS.contains(&decl.kind) {
            continue;
        }
        let lines = lines_of(ctx, &decl.file_path).unwrap_or_default();
        names.extend(scala_supers_in(type_name, decl.start_line, &lines));
    }
    names
}

/// The supertypes one Scala declaration of `type_name` names, its lines `lines` (as `lines_of` reads
/// them): the core of `scala_supertypes_of`, over UTF-16 units. The declaration's head is 13 lines
/// from `start_line` (`lines.slice(startLine - 1, startLine + 12).join(' ')`).
pub fn scala_supers_in(type_name: &str, start_line: u32, lines: &[Vec<u16>]) -> Vec<String> {
    let start = start_line as f64 - 1.0;
    let text = join_lines(lines, start, start_line as f64 + 12.0, SPACE);
    let flat = scala_flat(&text);
    let clause = scala_extends_clause(&flat);
    scala_names(clause, type_name)
}

/// `flat`: the units at depth 0 of `[`/`(` … `]`/`)`, up to a `{` or `=` at depth 0.
fn scala_flat(text: &[u16]) -> Vec<u16> {
    let mut depth = 0usize;
    let mut flat = Vec::with_capacity(text.len());
    for &u in text {
        if u == LBRACKET || u == LPAREN {
            depth += 1;
        } else if u == RBRACKET || u == RPAREN {
            depth = depth.saturating_sub(1);
        } else if depth == 0 {
            if u == LBRACE || u == EQUALS {
                break;
            }
            flat.push(u);
        }
    }
    flat
}

/// `/\bextends\b(.*)$/` on `flat`: the text after the leftmost whole word `extends` that
/// has no line terminator after it, or the empty text. A terminator at or after an
/// `extends` rules that one out, so the search starts after the last terminator.
fn scala_extends_clause(flat: &[u16]) -> &[u16] {
    const WORD: &str = "extends";
    let from = flat.iter().rposition(|&u| is_line_terminator(u)).map_or(0, |t| t + 1);
    for i in from..flat.len() {
        if at(flat, i, WORD) && is_boundary(flat, i) && is_boundary(flat, i + WORD.len()) {
            return &flat[i + WORD.len()..];
        }
    }
    &[]
}

/// `/([A-Za-z_][\w.]*)/g` on a clause: the piece after the last `.` of each run, kept
/// unless it is `with`, `derives` or the type's own name.
fn scala_names(clause: &[u16], type_name: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < clause.len() {
        if is_ident_start(clause[i]) {
            let start = i;
            i += 1;
            while i < clause.len() && (is_word(clause[i]) || clause[i] == DOT) {
                i += 1;
            }
            let run = ascii(&clause[start..i]);
            let piece = run.rsplit('.').next().unwrap_or("");
            if piece != "with" && piece != "derives" && piece != type_name {
                out.push(piece.to_string());
            }
        } else {
            i += 1;
        }
    }
    out
}

// ---------------------------------------------------------------- the reference's tables (Swift and Objective-C)

/// `SWIFT_STD_SUPERS` of name-matcher.ts, row for row.
const SWIFT_STD_SUPERS: [(&str, &[&str]); 17] = [
    ("RandomAccessCollection", &["BidirectionalCollection"]),
    ("BidirectionalCollection", &["Collection"]),
    ("MutableCollection", &["Collection"]),
    ("RangeReplaceableCollection", &["Collection"]),
    ("Collection", &["Sequence"]),
    ("LazySequenceProtocol", &["Sequence"]),
    ("LazyCollectionProtocol", &["Collection", "LazySequenceProtocol"]),
    ("StringProtocol", &["BidirectionalCollection"]),
    ("Array", &["RandomAccessCollection", "MutableCollection", "RangeReplaceableCollection"]),
    ("ArraySlice", &["RandomAccessCollection", "MutableCollection", "RangeReplaceableCollection"]),
    ("ContiguousArray", &["RandomAccessCollection", "MutableCollection", "RangeReplaceableCollection"]),
    ("String", &["StringProtocol", "RangeReplaceableCollection"]),
    ("Substring", &["StringProtocol", "RangeReplaceableCollection"]),
    ("Dictionary", &["Collection"]),
    ("Set", &["Collection", "SetAlgebra"]),
    ("Range", &["RandomAccessCollection"]),
    ("ClosedRange", &["RandomAccessCollection"]),
];

/// `OBJC_SYSTEM_SUPERS` of name-matcher.ts, row for row.
const OBJC_SYSTEM_SUPERS: [(&str, &str); 52] = [
    ("UIResponder", "NSObject"),
    ("UIView", "UIResponder"),
    ("UIViewController", "UIResponder"),
    ("UIWindow", "UIView"),
    ("UIControl", "UIView"),
    ("UIButton", "UIControl"),
    ("UITextField", "UIControl"),
    ("UISwitch", "UIControl"),
    ("UISlider", "UIControl"),
    ("UISegmentedControl", "UIControl"),
    ("UIStepper", "UIControl"),
    ("UIPageControl", "UIControl"),
    ("UIDatePicker", "UIControl"),
    ("UIRefreshControl", "UIControl"),
    ("UIStackView", "UIView"),
    ("UINavigationBar", "UIView"),
    ("UIToolbar", "UIView"),
    ("UITabBar", "UIView"),
    ("UISearchBar", "UIView"),
    ("UIVisualEffectView", "UIView"),
    ("UIActivityIndicatorView", "UIView"),
    ("UIProgressView", "UIView"),
    ("UIPickerView", "UIView"),
    ("UITableViewHeaderFooterView", "UIView"),
    ("UITableViewController", "UIViewController"),
    ("UICollectionViewController", "UIViewController"),
    ("UINavigationController", "UIViewController"),
    ("UITabBarController", "UIViewController"),
    ("UIPageViewController", "UIViewController"),
    ("UISplitViewController", "UIViewController"),
    ("UIAlertController", "UIViewController"),
    ("UIHostingController", "UIViewController"),
    ("UIImageView", "UIView"),
    ("UILabel", "UIView"),
    ("UIScrollView", "UIView"),
    ("UITableView", "UIScrollView"),
    ("UICollectionView", "UIScrollView"),
    ("UITextView", "UIScrollView"),
    ("UITableViewCell", "UIView"),
    ("UICollectionReusableView", "UIView"),
    ("UICollectionViewCell", "UICollectionReusableView"),
    ("MKAnnotationView", "UIView"),
    ("MKMapView", "UIView"),
    ("NSResponder", "NSObject"),
    ("NSView", "NSResponder"),
    ("NSViewController", "NSResponder"),
    ("NSWindow", "NSResponder"),
    ("NSControl", "NSView"),
    ("NSImageView", "NSControl"),
    ("NSButton", "NSControl"),
    ("NSTextField", "NSControl"),
    ("NSTableView", "NSControl"),
];

// ---------------------------------------------------------------- Swift and Objective-C

/// The twelve names every JavaScript object inherits. The reference reads two plain objects by a name
/// from source code, so for these the reference throws (Swift) or puts a value that is no name in the
/// list (Objective-C), and the port answers `NotAnswered` exactly there.
const INHERITED_NAMES: [&str; 12] = [
    "constructor", "__proto__", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__", "hasOwnProperty",
    "isPrototypeOf", "propertyIsEnumerable", "toLocaleString", "toString", "valueOf",
];

/// The reference's `SWIFT_TYPE_KINDS`.
const SWIFT_TYPE_KINDS: [&str; 4] = ["class", "struct", "enum", "interface"];

/// The keywords of `swiftHeadOf`'s head.
const SWIFT_KEYWORDS: [&str; 6] = ["class", "struct", "enum", "protocol", "extension", "actor"];

/// The reference answers no name for these, and does not answer a list: `NotAnswered`.
#[derive(Debug, PartialEq)]
pub struct NotAnswered;

/// Whether `name` is one of the twelve inherited names.
fn is_inherited(name: &str) -> bool {
    INHERITED_NAMES.contains(&name)
}

/// The rows of `SWIFT_STD_SUPERS`, by name.
fn swift_std_row(name: &str) -> Option<&'static [&'static str]> {
    SWIFT_STD_SUPERS.iter().find(|(k, _)| *k == name).map(|(_, v)| *v)
}

/// The row of `OBJC_SYSTEM_SUPERS`, by name.
fn objc_system_row(name: &str) -> Option<&'static str> {
    OBJC_SYSTEM_SUPERS.iter().find(|(k, _)| *k == name).map(|(_, v)| *v)
}

/// `[\w.]` on one unit.
fn is_word_or_dot(u: u16) -> bool {
    is_word(u) || u == DOT
}

/// The text of a head's walk: the units at depth 0 of `<`/`(` … `>`/`)`, up to a `{` at depth 0.
fn swift_flat(text: &[u16]) -> Vec<u16> {
    let mut depth = 0usize;
    let mut flat = Vec::with_capacity(text.len());
    for &u in text {
        if u == LT || u == LPAREN {
            depth += 1;
        } else if u == GT || u == RPAREN {
            depth = depth.saturating_sub(1);
        } else if depth == 0 {
            if u == LBRACE {
                break;
            }
            flat.push(u);
        }
    }
    flat
}

/// JavaScript's `trim()`: the blanks at both ends (the units `\s` accepts).
fn js_trim(u: &[u16]) -> &[u16] {
    let start = u.iter().position(|&c| !is_space(c)).unwrap_or(u.len());
    let end = u.iter().rposition(|&c| !is_space(c)).map_or(start, |e| e + 1);
    &u[start..end.max(start)]
}

/// `/\b(class|struct|enum|protocol|extension|actor)\s+[\w.]+\s*([\s\S]*)$/` on `flat`: the leftmost
/// keyword with a boundary before it, followed by blanks, a run of word units and dots, and blanks; the
/// keyword (which one) and the rest after those blanks. A keyword not followed that way is passed over.
fn swift_head_split(flat: &[u16]) -> Option<(&'static str, &[u16])> {
    // The end of the run of word units and dots starting at each unit, judged once: linear.
    let mut run_end: Vec<usize> = (0..=flat.len()).collect();
    for i in (0..flat.len()).rev() {
        run_end[i] = if is_word_or_dot(flat[i]) { run_end[i + 1] } else { i };
    }
    for i in 0..flat.len() {
        for w in SWIFT_KEYWORDS {
            if !(at(flat, i, w) && is_boundary(flat, i)) {
                continue;
            }
            let mut k = i + w.len();
            let blanks = k;
            while k < flat.len() && is_space(flat[k]) {
                k += 1;
            }
            if k == blanks {
                continue;
            }
            let name_end = run_end[k];
            if name_end == k {
                continue;
            }
            let mut after = name_end;
            while after < flat.len() && is_space(flat[after]) {
                after += 1;
            }
            return Some((w, &flat[after..]));
        }
    }
    None
}

/// The clause of a Swift head: `^:([\s\S]*?)(?:\bwhere\b|$)` on the rest, trimmed: the text after the
/// colon up to the first whole word `where`.
fn swift_clause(rest: &[u16]) -> &[u16] {
    let rest = js_trim(rest);
    if rest.first() != Some(&COLON) {
        return &[];
    }
    let body = &rest[1..];
    // `\bwhere\b` is searched in the rest itself, so the unit before `where` is the colon or the clause.
    let cut = (1..rest.len()).find(|&k| at(rest, k, "where") && is_boundary(rest, k) && is_boundary(rest, k + 5));
    match cut {
        Some(k) => &rest[1..k],
        None => body,
    }
}

/// `clause.split(',')`, each item trimmed, of the identifier it ends with: `/([A-Za-z_]\w*)\s*$/` on the
/// item. The word run at the item's end is judged once; its first ASCII letter or `_` starts the name.
fn swift_item_name(item: &[u16]) -> Option<String> {
    let t = js_trim(item);
    let mut run = t.len();
    while run > 0 && is_word(t[run - 1]) {
        run -= 1;
    }
    let start = (run..t.len()).find(|&p| is_ident_start(t[p]))?;
    Some(ascii(&t[start..]))
}

/// The supertypes of a Swift head: the items of its clause.
fn swift_supers(clause: &[u16]) -> Vec<String> {
    clause.split(|&u| u == COMMA).filter_map(swift_item_name).collect()
}

/// A Swift declaration's head: the supertypes it names, and whether it is an `extension`.
#[derive(Debug, PartialEq)]
pub struct SwiftHead {
    pub supers: Vec<String>,
    pub extension: bool,
}

/// `swiftHeadOf(decl, context)`: the head of a Swift declaration read from its file.
pub fn swift_head_of(decl: &Node, ctx: &dyn Context) -> SwiftHead {
    let lines = lines_of(ctx, &decl.file_path).unwrap_or_default();
    swift_head_in(decl.start_line, decl.end_line, &lines)
}

/// The core of `swiftHeadOf` over one declaration's lines (`lines_of`'s): 21 lines from its start at most.
pub fn swift_head_in(start_line: u32, end_line: u32, lines: &[Vec<u16>]) -> SwiftHead {
    // `lines.slice(startLine - 1, Math.min(endLine, startLine + 20)).join('\n')`.
    let start = start_line as f64 - 1.0;
    let end = (end_line as f64).min(start_line as f64 + 20.0);
    let text = strip_dart_comments(&join_lines(lines, start, end, NEWLINE));
    let flat = swift_flat(&text);
    match swift_head_split(&flat) {
        None => SwiftHead { supers: Vec::new(), extension: false },
        Some((keyword, rest)) => SwiftHead { supers: swift_supers(swift_clause(rest)), extension: keyword == "extension" },
    }
}

/// `swiftDecl`'s answer: the supertypes a Swift type's declarations name, and whether a declaration
/// of the type itself (not an extension of an outside type) is among them.
#[derive(Debug, PartialEq)]
pub struct SwiftDecl {
    pub supers: Vec<String>,
    pub project_type: bool,
}

/// `swiftDeclOf(typeName, context)` (2.2): the type's row of `SWIFT_STD_SUPERS`, else its one name of
/// `OBJC_SYSTEM_SUPERS`, else nothing; then the heads of every Swift declaration of the name whose
/// kind is a type kind. An inherited name is `NotAnswered`.
pub fn swift_decl_of(type_name: &str, ctx: &dyn Context) -> Result<SwiftDecl, NotAnswered> {
    if is_inherited(type_name) {
        return Err(NotAnswered);
    }
    let mut supers: Vec<String> = match swift_std_row(type_name) {
        Some(row) => row.iter().map(|s| s.to_string()).collect(),
        None => objc_system_row(type_name).map(|s| vec![s.to_string()]).unwrap_or_default(),
    };
    let mut project_type = false;
    for decl in ctx.get_nodes_by_name(type_name).iter() {
        if decl.language != "swift" || !SWIFT_TYPE_KINDS.contains(&decl.kind) {
            continue;
        }
        let head = swift_head_of(decl, ctx);
        supers.extend(head.supers);
        if !head.extension {
            project_type = true;
        }
    }
    Ok(SwiftDecl { supers, project_type })
}

/// The lines of an Objective-C file as the reference reads them: `getFileLines`, else the text split on
/// `\n` ALONE (a `\r` stays at a line's end, unlike `lines_of`, which splits on `\r?\n`).
fn objc_lines_of(ctx: &dyn Context, file: &str) -> Rc<Vec<Vec<u16>>> {
    if let Some(Some(lines)) = ctx.get_file_lines(file) {
        return lines;
    }
    match ctx.read_file(file) {
        Some(text) => Rc::new(split_on_lf(&text)),
        None => Rc::new(Vec::new()),
    }
}

/// `text.split('\n')`: every `\n` ends a line, nothing else does.
fn split_on_lf(text: &[u16]) -> Vec<Vec<u16>> {
    text.split(|&u| u == NEWLINE).map(<[u16]>::to_vec).collect()
}

/// Whether a line holds `@interface`.
fn contains_interface(line: &[u16]) -> bool {
    (0..line.len()).any(|p| at(line, p, "@interface"))
}

/// `/@interface\s+\w+\s*:\s*(\w+)/` on one line: the superclass of the leftmost `@interface` that is
/// followed that way; a `@interface` not followed so is passed over.
fn objc_superclass(line: &[u16]) -> Option<String> {
    const INTERFACE: &str = "@interface";
    for p in 0..line.len() {
        if !at(line, p, INTERFACE) {
            continue;
        }
        let mut i = p + INTERFACE.len();
        let blanks = i;
        while i < line.len() && is_space(line[i]) {
            i += 1;
        }
        if i == blanks {
            continue;
        }
        let name = i;
        while i < line.len() && is_word(line[i]) {
            i += 1;
        }
        if i == name {
            continue;
        }
        while i < line.len() && is_space(line[i]) {
            i += 1;
        }
        if i >= line.len() || line[i] != COLON {
            continue;
        }
        i += 1;
        while i < line.len() && is_space(line[i]) {
            i += 1;
        }
        let sup = i;
        while i < line.len() && is_word(line[i]) {
            i += 1;
        }
        if i == sup {
            continue;
        }
        return Some(ascii(&line[sup..i]));
    }
    None
}

/// Section 3 step 1 over one declaration's lines: the superclass its FIRST line holding `@interface`
/// names, the lines `lines.slice(startLine - 1, endLine)` (the end is not clamped).
pub fn objc_super_in(start_line: u32, end_line: u32, lines: &[Vec<u16>]) -> Option<String> {
    let (a, b) = super::js::slice_range(lines.len(), start_line as f64 - 1.0, Some(end_line as f64));
    let line = lines[a..b].iter().find(|l| contains_interface(l.as_slice()))?;
    objc_superclass(line)
}

/// `objcSupertypesOf(name, context)` (section 3): the superclass of each `class` declaration of the
/// name (in the context's order, each name once); when none, the name's `OBJC_SYSTEM_SUPERS` row. A
/// name with no superclass and no row, if it is an inherited name, is `NotAnswered`.
pub fn objc_supertypes_of(name: &str, ctx: &dyn Context) -> Result<Vec<String>, NotAnswered> {
    let mut supers: Vec<String> = Vec::new();
    for decl in ctx.get_nodes_by_name(name).iter() {
        if decl.kind != "class" || decl.language != "objc" {
            continue;
        }
        let lines = objc_lines_of(ctx, &decl.file_path);
        if let Some(sup) = objc_super_in(decl.start_line, decl.end_line, &lines) {
            if !supers.contains(&sup) {
                supers.push(sup);
            }
        }
    }
    if supers.is_empty() {
        if is_inherited(name) {
            return Err(NotAnswered);
        }
        if let Some(system) = objc_system_row(name) {
            supers.push(system.to_string());
        }
    }
    Ok(supers)
}

// ---------------------------------------------------------------- the debug step

/// The debug step `namedSupertypes` (text form, as `via_import_steps.rs`'s steps): `text` is
/// `{"context": <the data model of data_context.rs>, "calls": [[name, args…], …]}` and the
/// answer is a JSON list, one answer a call. The calls: `dartHead` (a node's id; an unknown id
/// answers `null`), `dartSupers` and `scalaSupers` (a name), `swiftHead` (a node's id; an unknown id
/// answers `null`), `swiftDecl` (a name: `{supers, projectType}`) and `objcSupers` (a name). An inherited
/// name answers `"notAnswered"` where the reference throws or answers no name. `declared` answers
/// `"notPortedYet"` for now (the dispatcher is a later port).
/// `time:namedSupertypes` answers the milliseconds the calls took, the context built before the clock starts.
pub fn debug_step(name: &str, text: &str, _arg: &str) -> Option<Result<String, String>> {
    let timed = name == "time:namedSupertypes";
    if !timed && name != "namedSupertypes" {
        return None;
    }
    Some(run_step(timed, text))
}

fn run_step(timed: bool, text: &str) -> Result<String, String> {
    let j = parse(text)?;
    let ctx = DataContext::from_json(j.get("context").ok_or("no context")?)?;
    let calls = j.get("calls").and_then(Json::as_arr).ok_or("no calls")?;
    let t0 = timed.then(std::time::Instant::now);
    let answers: Result<Vec<Json>, String> = calls.iter().map(|c| call(&ctx, c)).collect();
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
fn call(ctx: &DataContext, c: &Json) -> Result<Json, String> {
    let parts = c.as_arr().ok_or("a call is a list")?;
    let name = parts.first().and_then(Json::as_str).ok_or("a call has no name")?;
    let arg = |k: usize| parts.get(k).and_then(Json::as_str).ok_or_else(|| format!("{name}: argument {k} is not text"));
    Ok(match name {
        "dartHead" => {
            let id = arg(1)?;
            match ctx.nodes.iter().find(|n| n.id == id) {
                Some(decl) => head_json(&dart_head_of(decl, ctx)),
                None => Json::Null,
            }
        }
        "dartSupers" => strings_json(dart_supertypes_of(arg(1)?, ctx)),
        "scalaSupers" => strings_json(scala_supertypes_of(arg(1)?, ctx)),
        "swiftHead" => {
            let id = arg(1)?;
            match ctx.nodes.iter().find(|n| n.id == id) {
                Some(decl) => {
                    let h = swift_head_of(decl, ctx);
                    head_obj(h.supers, h.extension)
                }
                None => Json::Null,
            }
        }
        "swiftDecl" => match swift_decl_of(arg(1)?, ctx) {
            Ok(d) => Json::Obj(vec![("supers".into(), strings_json(d.supers)), ("projectType".into(), Json::Bool(d.project_type))]),
            Err(NotAnswered) => Json::Str("notAnswered".into()),
        },
        "objcSupers" => match objc_supertypes_of(arg(1)?, ctx) {
            Ok(v) => strings_json(v),
            Err(NotAnswered) => Json::Str("notAnswered".into()),
        },
        // The membership of a kind in `DART_TYPE_KINDS` (test support: the constant set itself, kind by kind).
        "dartTypeKind" => Json::Bool(DART_TYPE_KINDS.contains(&arg(1)?)),
        // The keys of the port's two tables (test support: the constant sets' entries, which the port's own readers answer by name).
        "objcSystemKeys" => strings_json(OBJC_SYSTEM_SUPERS.iter().map(|(k, _)| k.to_string()).collect()),
        "swiftStdKeys" => strings_json(SWIFT_STD_SUPERS.iter().map(|(k, _)| k.to_string()).collect()),
        "declared" => Json::Str("notPortedYet".into()),
        other => return Err(format!("no call {other}")),
    })
}

/// A `DartHead` as the object the reference writes, in its key order.
fn head_json(h: &DartHead) -> Json {
    head_obj(h.supers.clone(), h.extension)
}

/// A head as the object `{supers, extension}` the reference writes.
fn head_obj(supers: Vec<String>, extension: bool) -> Json {
    Json::Obj(vec![("supers".into(), strings_json(supers)), ("extension".into(), Json::Bool(extension))])
}

fn strings_json(v: Vec<String>) -> Json {
    Json::Arr(v.into_iter().map(Json::Str).collect())
}

/// The binary-frame steps (the frame form of `dart_local_scope.rs`): `data` is a `u32` count of questions,
/// then for each: the type's name as a text (`scalaSupersLines` only), `start_line` and `end_line` as
/// `u32`, a `u32` count of lines and the lines. A text is a `u32` count of units and the units,
/// little-endian, so a lone surrogate survives. The answer is JSON, one entry a question:
/// `dartHeadLines` and `swiftHeadLines` answer `{supers, extension}`, `scalaSupersLines` the list of
/// names, `objcSuperLines` the superclass or `null`. The name is read with `from_utf16_lossy`: a name
/// with a lone surrogate matches no piece, which is ASCII, and a lossy name is non-ASCII too.
pub fn debug_step_on(name: &str, data: &[u8], _arg: &str) -> Option<Result<String, String>> {
    match name {
        "dartHeadLines" => Some(run_frames(Frame::DartHead, data)),
        "scalaSupersLines" => Some(run_frames(Frame::ScalaSupers, data)),
        "swiftHeadLines" => Some(run_frames(Frame::SwiftHead, data)),
        "objcSuperLines" => Some(run_frames(Frame::ObjcSuper, data)),
        _ => None,
    }
}

/// The frame steps: which reader answers each question.
#[derive(Clone, Copy)]
enum Frame {
    DartHead,
    ScalaSupers,
    SwiftHead,
    ObjcSuper,
}

fn run_frames(step: Frame, data: &[u8]) -> Result<String, String> {
    let mut r = FrameReader { data, k: 0 };
    let count = r.u32()?;
    let mut answers = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let type_name = match step {
            Frame::ScalaSupers => Some(String::from_utf16_lossy(&r.text()?)),
            _ => None,
        };
        let start = r.u32()?;
        // The Scala and Objective-C readers take the lines they need from the start; the end line is
        // read by the Dart and Swift heads (and the Objective-C slice, which is not clamped).
        let end = r.u32()?;
        let n = r.u32()?;
        let mut lines = Vec::with_capacity(n as usize);
        for _ in 0..n {
            lines.push(r.text()?);
        }
        answers.push(match step {
            Frame::DartHead => head_json(&dart_head_in(start, end, &lines)),
            Frame::ScalaSupers => strings_json(scala_supers_in(type_name.as_deref().unwrap_or(""), start, &lines)),
            Frame::SwiftHead => {
                let h = swift_head_in(start, end, &lines);
                head_obj(h.supers, h.extension)
            }
            Frame::ObjcSuper => objc_super_in(start, end, &lines).map_or(Json::Null, Json::Str),
        });
    }
    if r.k != data.len() {
        return Err("text after the questions".into());
    }
    Ok(Json::Arr(answers).to_text())
}

struct FrameReader<'a> {
    data: &'a [u8],
    k: usize,
}

impl FrameReader<'_> {
    fn u32(&mut self) -> Result<u32, String> {
        let b = self.data.get(self.k..self.k + 4).ok_or("a short frame")?;
        self.k += 4;
        Ok(u32::from_le_bytes(b.try_into().unwrap()))
    }
    fn text(&mut self) -> Result<Vec<u16>, String> {
        let len = self.u32()? as usize;
        let bytes = self.data.get(self.k..self.k + 2 * len).ok_or("a short text")?;
        self.k += 2 * len;
        Ok(bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A data context holding one declaration of `kind` and `language` named `name`, in file `f`
    /// whose text is `text`; the declaration starts on line 1 and ends past the text.
    fn ctx_of(kind: &str, language: &str, name: &str, text: &str) -> DataContext {
        let end = text.split('\n').count() + 5;
        let json = format!(
            r#"{{"nodes":[{{"id":"d","kind":"{kind}","name":"{name}","qualifiedName":"{name}","filePath":"f","language":"{language}","startLine":1,"endLine":{end}}}],"files":{{"f":{}}}}}"#,
            Json::Str(text.to_string()).to_text()
        );
        DataContext::from_json(&parse(&json).unwrap()).unwrap()
    }

    fn dart(text: &str) -> DartHead {
        let ctx = ctx_of("class", "dart", "T", text);
        let decl = ctx.nodes[0].clone();
        dart_head_of(&decl, &ctx)
    }

    fn dart_row(text: &str, supers: &[&str], extension: bool) {
        let h = dart(text);
        let want: Vec<String> = supers.iter().map(|s| s.to_string()).collect();
        assert_eq!((h.supers, h.extension), (want, extension), "dart head of {text:?}");
    }

    fn scala_row(text: &str, name: &str, want: &[&str]) {
        let ctx = ctx_of("class", "scala", name, text);
        let got = scala_supertypes_of(name, &ctx);
        let want: Vec<String> = want.iter().map(|s| s.to_string()).collect();
        assert_eq!(got, want, "scala supers of {name} in {text:?}");
    }

    #[test]
    fn dart_heads_of_the_table() {
        dart_row("class A extends B with C, D implements E {", &["B", "C", "D", "E"], false);
        dart_row("class A<T extends Comparable<T>> extends B<T> {", &["B"], false);
        dart_row("class A<T> extends B<Map<String, List<int>>> with C {", &["B", "C"], false);
        dart_row("mixin M on Base, Other {", &["Base", "Other"], false);
        dart_row("extension StringX on String {", &["String"], true);
        dart_row("extension type Id(int value) implements Object {", &["Object"], false);
        dart_row("class A = B with C;", &["B", "C"], false);
        dart_row("enum Color implements Comparable<Color> { red, green }", &["Comparable"], false);
        dart_row("abstract class Shape { }", &[], false);
        dart_row("class A /* extends X */ extends B { // with C", &["B"], false);
        dart_row("class A // note /* open\n  extends B */ with C {", &[], false);
        dart_row("class A extends B on C {", &["B", "C"], false);
        dart_row("class Button extends Widget {", &["Widget"], false);
        dart_row("class A extends $B with C$D {", &["$B", "C$D"], false);
        dart_row("typedef F = void Function();", &["void", "Function"], false);
        dart_row("class A<T extends B {", &[], false);
        dart_row("class A> extends B {", &["B"], false);
        dart_row("class A extends 9abc {", &["abc"], false);
    }

    #[test]
    fn dart_supers_by_name_over_two_declarations() {
        // Two declarations of A in two files, repeats kept in the context's order; a function named A is no type.
        let json = r#"{"nodes":[
            {"id":"a1","kind":"class","name":"A","qualifiedName":"A","filePath":"a.dart","language":"dart","startLine":1,"endLine":1},
            {"id":"f","kind":"function","name":"A","qualifiedName":"A","filePath":"a.dart","language":"dart","startLine":1,"endLine":1},
            {"id":"a2","kind":"class","name":"A","qualifiedName":"A","filePath":"b.dart","language":"dart","startLine":1,"endLine":1}
          ],"files":{"a.dart":"class A extends B with C {}\n","b.dart":"class A extends B {}\n"}}"#;
        let ctx = DataContext::from_json(&parse(json).unwrap()).unwrap();
        assert_eq!(dart_supertypes_of("A", &ctx), vec!["B".to_string(), "C".to_string(), "B".to_string()]);
        assert!(dart_supertypes_of("Nope", &ctx).is_empty());
    }

    #[test]
    fn scala_heads_of_the_table() {
        scala_row("class Foo extends Bar with Baz {", "Foo", &["Bar", "Baz"]);
        scala_row("class Foo[T](x: Int) extends Bar[T](x) with Baz {", "Foo", &["Bar", "Baz"]);
        scala_row("object Foo extends a.b.Bar {", "Foo", &["Bar"]);
        scala_row("case class Foo(x: Int) derives Eq", "Foo", &[]);
        scala_row("enum Color extends Foo derives Eq:", "Color", &["Foo", "Eq"]);
        scala_row("class Foo extends Foo.Inner {", "Foo", &["Inner"]);
        scala_row("class Foo extends pkg.Foo {", "Foo", &[]);
        scala_row("trait T extends A.", "T", &[""]);
        scala_row("class Foo = Bar extends Baz", "Foo", &[]);
        scala_row("class Foo extends A\r with B extends C {", "Foo", &["C"]);
        scala_row("class Foo extends Bar(1, 2) with Baz[Int] { def x = 1 }", "Foo", &["Bar", "Baz"]);
        scala_row("class Foo\n  extends Bar\n  with Baz {", "Foo", &["Bar", "Baz"]);
        scala_row("class Foo extendsX Bar", "Foo", &[]);
        scala_row("class Foo extends 9a.b", "Foo", &["b"]);
    }

    #[test]
    fn dart_head_keeps_the_first_41_lines_only() {
        // A clause on line 41 is read; on line 42 it is not.
        let mut read = String::from("class A\n");
        for _ in 2..41 {
            read.push_str("  \n");
        }
        read.push_str("  extends B\n  extends C {\n");
        let text = read.clone();
        let ctx = DataContext::from_json(
            &parse(&format!(
                r#"{{"nodes":[{{"id":"d","kind":"class","name":"A","qualifiedName":"A","filePath":"f","language":"dart","startLine":1,"endLine":45}}],"files":{{"f":{}}}}}"#,
                Json::Str(text).to_text()
            ))
            .unwrap(),
        )
        .unwrap();
        let decl = ctx.nodes[0].clone();
        assert_eq!(dart_head_of(&decl, &ctx).supers, vec!["B".to_string()]);
    }

    #[test]
    fn a_missing_file_and_a_bad_span_answer_nothing() {
        // A file the context does not hold, a start line of 0 (the slice starts at the last line) and an end before the start.
        let ctx = DataContext::from_json(&parse(
            r#"{"nodes":[{"id":"x","kind":"class","name":"A","qualifiedName":"A","filePath":"missing.dart","language":"dart","startLine":0,"endLine":0},
                {"id":"y","kind":"class","name":"A","qualifiedName":"A","filePath":"a.dart","language":"scala","startLine":9,"endLine":2}],
              "files":{"a.dart":"class A extends B {\n"}}"#,
        ).unwrap()).unwrap();
        let missing = ctx.nodes[0].clone();
        assert_eq!(dart_head_of(&missing, &ctx), DartHead { supers: vec![], extension: false });
        let past = ctx.nodes[1].clone();
        assert_eq!(dart_head_of(&past, &ctx), DartHead { supers: vec![], extension: false });
        assert!(scala_supertypes_of("A", &ctx).is_empty());
    }

    fn units(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    /// The head of a Swift declaration written as `text`, from line 1 to `end` (the line count past the text by default).
    fn swift_of(text: &str, end: Option<u32>) -> SwiftHead {
        let lines: Vec<Vec<u16>> = text.split('\n').map(units).collect();
        let end = end.unwrap_or(lines.len() as u32 + 5);
        swift_head_in(1, end, &lines)
    }

    fn swift_row(text: &str, supers: &[&str], extension: bool) {
        let h = swift_of(text, None);
        let want: Vec<String> = supers.iter().map(|s| s.to_string()).collect();
        assert_eq!((h.supers, h.extension), (want, extension), "swift head of {text:?}");
    }

    #[test]
    fn swift_heads_of_the_table() {
        swift_row("class Foo: Bar, Baz {", &["Bar", "Baz"], false);
        swift_row(
            "@objc(ChartViewBase) open class ChartViewBase<T>: NSUIView, ChartDataProvider where T: Equatable {",
            &["NSUIView", "ChartDataProvider"],
            false,
        );
        swift_row("extension Array: MyProto where Element: Equatable {", &["MyProto"], true);
        swift_row("extension Foo {", &[], true);
        swift_row("struct S: Codable, Hashable", &["Codable", "Hashable"], false);
        swift_row("protocol P: AnyObject {", &["AnyObject"], false);
        swift_row("enum E: String, CaseIterable {", &["String", "CaseIterable"], false);
        swift_row("actor A: B {", &["B"], false);
        swift_row("class Foo : Bar {", &["Bar"], false);
        swift_row("final class Foo.Bar: Baz {", &["Baz"], false);
        swift_row("class Foo: Swift.Error {", &["Error"], false);
        swift_row("class Foo: Bar<Int>, Baz {", &["Bar", "Baz"], false);
        swift_row("class Foo: Bar? {", &[], false);
        swift_row("class Foo {", &[], false);
        swift_row("classFoo: Bar", &[], false);
        swift_row("// class X: Y\nstruct S: T {", &["T"], false);
        swift_row("class /* c */ Foo: Bar {", &["Bar"], false);
        swift_row("class Foo: Bar where Bar: Baz, Qux", &["Bar"], false);
        swift_row("class Foo:Bar,Baz", &["Bar", "Baz"], false);
        swift_row("class Foo: 9Bar", &["Bar"], false);
        swift_row("class Foo:\n  Bar {", &["Bar"], false);
        assert_eq!(swift_of("class Foo:\n  Bar {", Some(1)).supers, Vec::<String>::new());
        swift_row("class Foo: Bar, whereabouts {", &["Bar", "whereabouts"], false);
    }

    #[test]
    fn objc_superclass_of_the_rows() {
        let line = |text: &str| -> Option<String> { objc_superclass(&units(text)) };
        assert_eq!(line("@interface Foo : NSObject"), Some("NSObject".into()));
        assert_eq!(line("@interface Foo (Cat)"), None);
        assert_eq!(line("@interface UIView (WebCache)"), None);
        assert_eq!(line("@interface Foo:Bar"), Some("Bar".into()));
        assert_eq!(line("@interface Foo : Bar <Proto>"), Some("Bar".into()));
        assert_eq!(line("@interface X (C) @interface Foo : Bar"), Some("Bar".into()));
        assert_eq!(line("@interface Foo : Bar\r"), Some("Bar".into()));
        // The first line holding `@interface` is the one read, within the slice; a later line is not.
        let lines: Vec<Vec<u16>> = ["NS_SWIFT_NAME(X)", "@interface Foo : Bar", "@end"].iter().map(|l| units(l)).collect();
        assert_eq!(objc_super_in(1, 3, &lines), Some("Bar".into()));
        assert_eq!(objc_super_in(1, 1, &lines), None);
        let two: Vec<Vec<u16>> = ["@interface Foo (Cat)", "@interface Foo : Bar"].iter().map(|l| units(l)).collect();
        assert_eq!(objc_super_in(1, 2, &two), None, "the first line with @interface is the only one read");
    }

    /// A data context of the nodes `(id, kind, name, language, file, startLine, endLine)` and the files `(path, text)`.
    fn model_of(nodes: &[(&str, &str, &str, &str, &str, u32, u32)], files: &[(&str, &str)]) -> DataContext {
        let nodes: Vec<String> = nodes
            .iter()
            .map(|(id, kind, name, language, file, start, end)| {
                format!(
                    r#"{{"id":"{id}","kind":"{kind}","name":"{name}","qualifiedName":"{name}","filePath":"{file}","language":"{language}","startLine":{start},"endLine":{end}}}"#
                )
            })
            .collect();
        let files: Vec<String> = files.iter().map(|(p, t)| format!("\"{p}\":{}", Json::Str(t.to_string()).to_text())).collect();
        let json = format!(r#"{{"nodes":[{}],"files":{{{}}}}}"#, nodes.join(","), files.join(","));
        DataContext::from_json(&parse(&json).unwrap()).unwrap()
    }

    #[test]
    fn swift_decl_of_the_table() {
        let ctx = model_of(&[], &[]);
        assert_eq!(swift_decl_of("Array", &ctx), Ok(SwiftDecl { supers: vec!["RandomAccessCollection".into(), "MutableCollection".into(), "RangeReplaceableCollection".into()], project_type: false }));
        assert_eq!(swift_decl_of("UIButton", &ctx), Ok(SwiftDecl { supers: vec!["UIControl".into()], project_type: false }));
        assert_eq!(swift_decl_of("constructor", &ctx), Err(NotAnswered));
        assert_eq!(swift_decl_of("toString", &ctx), Err(NotAnswered));
        let foo = model_of(
            &[("a", "class", "Foo", "swift", "a.swift", 1, 1), ("b", "class", "Foo", "swift", "a.swift", 2, 2), ("c", "function", "Foo", "swift", "a.swift", 3, 3)],
            &[("a.swift", "class Foo: Bar {\nextension Foo: Baz {\nclass Foo: Qux {\n")],
        );
        assert_eq!(swift_decl_of("Foo", &foo), Ok(SwiftDecl { supers: vec!["Bar".into(), "Baz".into()], project_type: true }));
        let seq = model_of(&[("s", "class", "Sequence", "swift", "s.swift", 1, 1)], &[("s.swift", "extension Sequence {\n")]);
        assert_eq!(swift_decl_of("Sequence", &seq), Ok(SwiftDecl { supers: vec![], project_type: false }));
        let string = model_of(&[("s", "class", "String", "swift", "s.swift", 1, 1)], &[("s.swift", "extension String: MyProto {\n")]);
        assert_eq!(
            swift_decl_of("String", &string),
            Ok(SwiftDecl { supers: vec!["StringProtocol".into(), "RangeReplaceableCollection".into(), "MyProto".into()], project_type: false })
        );
        let proto = model_of(&[("p", "interface", "Foo", "swift", "p.swift", 1, 1)], &[("p.swift", "protocol Foo: Bar {\n")]);
        assert_eq!(swift_decl_of("Foo", &proto), Ok(SwiftDecl { supers: vec!["Bar".into()], project_type: true }));
        let func = model_of(&[("f", "function", "Foo", "swift", "f.swift", 1, 1)], &[("f.swift", "class Foo: Bar {\n")]);
        assert_eq!(swift_decl_of("Foo", &func), Ok(SwiftDecl { supers: vec![], project_type: false }));
    }

    #[test]
    fn objc_supertypes_of_the_table() {
        let two_files = model_of(
            &[("a", "class", "Foo", "objc", "a.h", 1, 2), ("b", "class", "Foo", "objc", "b.h", 1, 2)],
            &[("a.h", "@interface Foo : Bar\n@end\n"), ("b.h", "@interface Foo : Bar\n@end\n")],
        );
        assert_eq!(objc_supertypes_of("Foo", &two_files), Ok(vec!["Bar".to_string()]));
        let differ = model_of(
            &[("a", "class", "Foo", "objc", "a.h", 1, 2), ("b", "class", "Foo", "objc", "b.h", 1, 2)],
            &[("a.h", "@interface Foo : Bar\n@end\n"), ("b.h", "@interface Foo : Baz\n@end\n")],
        );
        assert_eq!(objc_supertypes_of("Foo", &differ), Ok(vec!["Bar".to_string(), "Baz".to_string()]));
        let category = model_of(&[("c", "class", "UIView", "objc", "c.h", 1, 2)], &[("c.h", "@interface UIView (WebCache)\n@end\n")]);
        assert_eq!(objc_supertypes_of("UIView", &category), Ok(vec!["UIResponder".to_string()]));
        let up = model_of(&[("u", "class", "UIView", "objc", "u.h", 1, 2)], &[("u.h", "@interface UIView : MyBase\n@end\n")]);
        assert_eq!(objc_supertypes_of("UIView", &up), Ok(vec!["MyBase".to_string()]));
        let iface = model_of(&[("i", "interface", "Foo", "objc", "i.h", 1, 2)], &[("i.h", "@interface Foo : Bar\n@end\n")]);
        assert_eq!(objc_supertypes_of("Foo", &iface), Ok(vec![]));
        let crlf = model_of(&[("r", "class", "Foo", "objc", "r.h", 1, 2)], &[("r.h", "@interface Foo : Bar\r\n@end\r\n")]);
        assert_eq!(objc_supertypes_of("Foo", &crlf), Ok(vec!["Bar".to_string()]));
        assert_eq!(objc_supertypes_of("constructor", &model_of(&[], &[])), Err(NotAnswered));
        let to_string = model_of(&[("t", "class", "toString", "objc", "t.h", 1, 1)], &[("t.h", "@interface toString : Bar\n")]);
        assert_eq!(objc_supertypes_of("toString", &to_string), Ok(vec!["Bar".to_string()]));
    }

    #[test]
    fn the_debug_step_answers_its_calls() {
        let model = r#"{"nodes":[{"id":"a","kind":"class","name":"A","qualifiedName":"A","filePath":"a.dart","language":"dart","startLine":1,"endLine":2},{"id":"s","kind":"class","name":"A","qualifiedName":"A","filePath":"a.scala","language":"scala","startLine":1,"endLine":2}],"files":{"a.dart":"class A extends B {\n}\n","a.scala":"class A extends C {\n}\n"}}"#;
        let text = format!(r#"{{"context":{model},"calls":[["dartHead","a"],["dartHead","nope"],["dartSupers","A"],["scalaSupers","A"],["declared","a"]]}}"#);
        let out = debug_step("namedSupertypes", &text, "").unwrap().unwrap();
        assert_eq!(out, r#"[{"supers":["B"],"extension":false},null,["B"],["C"],"notPortedYet"]"#);
        assert!(debug_step("time:namedSupertypes", &text, "").unwrap().unwrap().parse::<f64>().is_ok());
        assert!(debug_step("namedSuperclasses", &text, "").is_none());
    }
}
