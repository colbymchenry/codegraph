//! The tree every walker reads, and the one way each walker gets it.
//!
//! A walker used to parse its file as UTF-8 and give up on any tree with an
//! error (`defer:`): the reference (`src/extraction/tree-sitter.ts`) parses the
//! same text through web-tree-sitter, which hands the grammar UTF-16, and
//! tree-sitter's error recovery weighs what it skips in bytes, so the two can
//! build different trees for a broken file. A native parse of the text *as
//! UTF-16* builds the reference's tree node for node (measured over every
//! language of the kernel, docs/design/kernel-error-trees.md). So [`parse`]
//! parses UTF-8 as before, and when that tree has an error and the language's
//! [`Policy`] allows it, parses the text again as UTF-16 and hands back that
//! tree, which is the reference's own. A language on `All` may instead parse
//! every file once, as UTF-16 only ([`first_parse_for`]): its UTF-16 tree is
//! the reference's on every text, so a file with an error is parsed once.
//!
//! The walkers keep reading UTF-8 offsets: [`Node`] and [`TreeCursor`] wrap
//! tree-sitter's with the same methods, and over a UTF-16 tree they translate
//! every offset and position to the UTF-8 byte offsets and byte columns of the
//! walker's `&str` (and the other way for the few methods that take one), from
//! a table built once per file ([`Utf16Map`]). Over a UTF-8 tree they pass
//! straight through. Under UTF-8 first a clean file takes exactly the path it
//! took before; under UTF-16 only every file is read through the translation.
//!
//! Positions of a UTF-16 tree fall on whole characters: tree-sitter's UTF-16
//! decoder reads a surrogate pair as one code point and its lexer only ever
//! advances by a whole code point, and a Rust `String` holds no lone
//! surrogate, so every node boundary is a UTF-16 offset that starts a
//! character (or is the end of the text). The translation is exact there;
//! `tests::boundaries_fall_on_characters` checks it over astral characters, a
//! BOM, CRLF, a lone CR, U+2028 and combining marks, in trees with errors.

use std::cell::RefCell;
use tree_sitter as ts;

pub use tree_sitter::{Parser, Point};

/// What a walker does with a file whose UTF-8 tree has an error.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Policy {
    /// Give the file to the reference: the `defer:` error each walker has
    /// always returned, byte for byte.
    Defer,
    /// Parse an all-ASCII text again as UTF-16 and walk that tree; a text
    /// with any character outside ASCII defers as under `Defer`.
    Ascii,
    /// Parse the text again as UTF-16 and walk that tree, or parse every text
    /// once, as UTF-16 only, by the language's [`FirstParse`].
    All,
}

/// The policy of each language id of the kernel (`langs::LANGUAGES`).
///
/// What each policy requires of the language:
///
/// - `All`: the native UTF-16 tree is the reference's for every text, so the
///   grammar's scanner must answer the same as the wasm build for every
///   character. A scanner that asks the C library whether a character is a
///   space or a letter (`iswspace`, `iswalpha`, `iswalnum`, `iswdigit`,
///   `towlower`, …) gets the platform's answer natively and the wasm runtime's
///   in the reference, and they differ outside ASCII. Scanners that ask the
///   platform nothing: c, go, java, pascal, python, erlang, nix, objc, gdscript,
///   solidity (and the grammars without a scanner). Scanners that answer from
///   tables taken from the wasm runtime (`cg_wctype.h`): cobol, cfscript,
///   cfquery. Everything else (typescript, tsx, javascript, jsx, arkts, cpp,
///   csharp, ruby, php, rust, r, luau; the vendored dart, kotlin, lua, scala,
///   swift, terraform, vbnet) asks the platform.
/// - `Ascii`: the native UTF-16 tree is the reference's for an all-ASCII text
///   (every grammar measured), so any grammar qualifies; a text with any
///   character outside ASCII still defers.
/// - Either: the walker equals the reference on trees with errors, byte for
///   byte and in order (the recipe in docs/design/kernel-error-trees.md). A
///   walker that has not been through that stays on `Defer`: every id below
///   has, and the last arm gives `Defer` to an id the table does not know
///   (a language added later starts there).
pub fn policy_for(language: &str) -> Policy {
    if let Some(p) = override_for(language) {
        return p;
    }
    match language {
        "typescript" => Policy::Ascii, // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "tsx" => Policy::Ascii,        // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "javascript" => Policy::Ascii, // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "jsx" => Policy::Ascii,        // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "arkts" => Policy::Ascii,      // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "java" => Policy::All,         // no scanner; walker at parity on error trees
        "python" => Policy::All,       // no platform calls; walker at parity on error trees (this module's first)
        "go" => Policy::All,           // no platform calls; walker at parity on error trees
        "c" => Policy::All,            // no platform calls; walker at parity on error trees
        "cpp" => Policy::Ascii,        // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "rust" => Policy::Ascii,       // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "csharp" => Policy::Ascii,     // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "ruby" => Policy::Ascii,       // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "php" => Policy::Ascii,        // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "swift" => Policy::Ascii,      // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "kotlin" => Policy::Ascii,     // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "r" => Policy::Ascii,          // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "lua" => Policy::Ascii,        // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "luau" => Policy::Ascii,       // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "scala" => Policy::Ascii,      // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "dart" => Policy::Ascii,       // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "nix" => Policy::All,          // no platform calls; walker at parity on error trees
        "vbnet" => Policy::Ascii,      // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "terraform" => Policy::Ascii,  // scanner asks the platform (All once it answers from wasm's tables); walker at parity on error trees
        "solidity" => Policy::All,     // no scanner; walker at parity on error trees
        "erlang" => Policy::All,       // no platform calls; walker at parity on error trees
        "objc" => Policy::All,         // no platform calls; walker at parity on error trees
        "pascal" => Policy::All,       // no scanner; walker at parity on error trees
        "cobol" => Policy::All,        // wasm's tables; walker at parity on error trees
        "cfscript" => Policy::All,     // wasm's tables; walker at parity on error trees
        "cfquery" => Policy::All,      // wasm's tables; walker at parity on error trees
        "gdscript" => Policy::All,     // no platform calls; walker at parity on error trees
        _ => Policy::Defer,
    }
}

/// Which parse a language on policy `All` makes first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FirstParse {
    /// UTF-8 first: a clean tree is walked as it is; a tree with an error is
    /// parsed again as UTF-16 (the UTF-8 parse stops early when it can).
    Utf8,
    /// UTF-16 only: every file is parsed once, as UTF-16, and walked through
    /// the offset-translating wrapper, clean or not.
    Utf16,
}

/// The first parse of each language on policy `All` (any other policy always
/// parses UTF-8 first: an `Ascii` language's UTF-16 tree is the reference's
/// only on ASCII text). Under `All` the UTF-16 tree is the reference's on
/// every text, so parsing UTF-16 only changes no result: it saves the UTF-8
/// parse of a file with an error and costs a clean file its UTF-16 copy, its
/// offset table (outside ASCII) and the translation of every offset the walker
/// reads. Chosen per language from measurements on real repositories
/// (docs/design/kernel-error-trees.md, "Which parse comes first"): UTF-16 only
/// where it is faster on repositories with errors and costs a clean one less
/// than it saves; within the noise, UTF-8 first. Measured on macOS (the kernel's
/// own time, minimum of nine passes, the two in turn): a clean file costs 0 to
/// 0.9% more under UTF-16 only, a file with an error 30 to 45% less. Each line
/// gives a clean repository and the files in error of one, UTF-8 first →
/// UTF-16 only.
pub fn first_parse_for(language: &str) -> FirstParse {
    if let Some(f) = first_parse_override_for(language) {
        return f;
    }
    match language {
        "java" => FirstParse::Utf16,   // gson 224.0 → 224.8 ms; lombok's 100 broken files 42.6 → 27.8 ms (the repository 625 → 612)
        "python" => FirstParse::Utf16, // flask 66.1 → 66.5 ms; cpython's 100 broken files 517 → 343 ms (the repository 5,900 → 5,766)
        "go" => FirstParse::Utf16,     // yaegi 2,699 → 2,704 ms; gopls's marker tests, 668 broken files, 154 → 85 ms
        "c" => FirstParse::Utf16,      // redis's clean files 1,290 → 1,302 ms; its 107 broken ones 995 → 698 ms (FreeRTOS, 65% broken, 1,316 → 972)
        "objc" => FirstParse::Utf16,   // realm-swift's clean files 78.5 → 79.0 ms; its 14 broken ones 673 → 435 ms
        "pascal" => FirstParse::Utf16, // mORMot2's clean files 382 → 384 ms; its 218 broken ones 3,088 → 2,152 ms (DWScript, 84% broken, 1,776 → 1,356)
        // Solidity, Nix, COBOL and Erlang moved to `All` beside this change and are not
        // measured yet: UTF-8 first, like every language on another policy.
        // CFScript and CFQuery (the parts of CFML files, eleven repositories): a clean part costs
        // 0.1 to 1.8% more under UTF-16 only and a part in error 40 to 46% less, but under 1% of
        // parts have an error, so most repositories get slower (cfwheels 1,537 → 1,563 ms; Lucee's
        // 39 parts in error 22.3 → 13.3 ms, the repository 994 → 994): UTF-8 first.
        "cfscript" | "cfquery" => FirstParse::Utf8,
        _ => FirstParse::Utf8,
    }
}

thread_local! {
    /// Test support (`debug_set_error_tree_policy`): policies set on this
    /// thread for some language ids, in place of the table's. Per thread, so
    /// a test changes only the extractions it runs itself.
    static OVERRIDES: RefCell<Vec<(String, Policy)>> = const { RefCell::new(Vec::new()) };
    /// Test support (`debug_set_first_parse`): first parses set on this
    /// thread for some language ids, in place of [`first_parse_for`]'s table.
    static FIRST_OVERRIDES: RefCell<Vec<(String, FirstParse)>> = const { RefCell::new(Vec::new()) };
}

fn first_parse_override_for(language: &str) -> Option<FirstParse> {
    FIRST_OVERRIDES.with(|o| {
        let o = o.borrow();
        if o.is_empty() {
            return None;
        }
        o.iter().find(|(l, _)| l == language).map(|(_, f)| *f)
    })
}

/// Set (`Some`) or clear (`None`) this thread's first parse for `language`.
pub fn set_first_parse_override(language: &str, first: Option<FirstParse>) {
    FIRST_OVERRIDES.with(|o| {
        let mut o = o.borrow_mut();
        o.retain(|(l, _)| l != language);
        if let Some(f) = first {
            o.push((language.to_string(), f));
        }
    });
}

fn override_for(language: &str) -> Option<Policy> {
    OVERRIDES.with(|o| {
        let o = o.borrow();
        if o.is_empty() {
            return None;
        }
        o.iter().find(|(l, _)| l == language).map(|(_, p)| *p)
    })
}

/// Set (`Some`) or clear (`None`) this thread's policy for `language`.
pub fn set_policy_override(language: &str, policy: Option<Policy>) {
    OVERRIDES.with(|o| {
        let mut o = o.borrow_mut();
        o.retain(|(l, _)| l != language);
        if let Some(p) = policy {
            o.push((language.to_string(), p));
        }
    });
}

/// The `defer:` error a walker returns for a tree with an error.
pub const DEFER_ERRORS: &str = "defer: parse tree contains errors — wasm recovery is canonical";

/// The errors JSON (the meta table's errors slot, decoded as the result's
/// `errors`) of a file whose tree has an error and that produced no symbol:
/// the warning `TreeSitterExtractor.extract` pushes then, key for key.
pub fn no_symbols_warning(file_path: &str) -> String {
    let message = format!(
        "{file_path}: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph"
    );
    let mut json = String::with_capacity(message.len() + 64);
    json.push_str("[{\"message\":\"");
    for c in message.chars() {
        match c {
            '"' => json.push_str("\\\""),
            '\\' => json.push_str("\\\\"),
            c if (c as u32) < 0x20 => json.push_str(&format!("\\u{:04x}", c as u32)),
            c => json.push(c),
        }
    }
    json.push_str("\",\"severity\":\"warning\",\"code\":\"parse_error\"}]");
    json
}

/// The tree of one file, parsed as UTF-8 or, for a tree with an error under
/// `Ascii` / `All`, as UTF-16 with the table that translates its offsets.
pub struct Tree {
    tree: ts::Tree,
    map: Option<Box<Utf16Map>>,
}

impl Tree {
    #[inline]
    pub fn root_node(&self) -> Node<'_> {
        Node { n: self.tree.root_node(), map: self.map.as_deref() }
    }

    #[inline]
    pub fn walk(&self) -> TreeCursor<'_> {
        TreeCursor { c: self.tree.walk(), map: self.map.as_deref() }
    }

    /// Whether this tree was parsed as UTF-16 (its UTF-8 tree had an error, or
    /// its language parses UTF-16 only).
    pub fn is_utf16(&self) -> bool {
        self.map.is_some()
    }
}

/// The parse every walker makes: UTF-8 through `parse_budget::parse`; a tree
/// with an error defers (`DEFER_ERRORS`) or is parsed again as UTF-16, by
/// `language`'s policy. A language on `All` whose first parse is UTF-16 only
/// is parsed once, as UTF-16, whatever its text holds.
pub fn parse(parser: &mut Parser, source: &str, language: &str) -> Result<Tree, String> {
    parse_with(parser, source, policy_for(language), first_parse_for(language), None)
}

/// The UTF-8 tree whatever it holds: `parse_budget::parse` and nothing else
/// (`debugTree`'s `utf8` encoding, and tests).
pub fn parse_utf8(parser: &mut Parser, source: &str) -> Result<Tree, String> {
    Ok(Tree { tree: crate::parse_budget::parse(parser, source)?, map: None })
}

fn parse_with(parser: &mut Parser, source: &str, policy: Policy, first: FirstParse, stopped: Option<&str>) -> Result<Tree, String> {
    if policy == Policy::All && first == FirstParse::Utf16 {
        // One parse, the reference's own tree whatever the text holds.
        return reparse_utf16(parser, source);
    }
    let reparse = match policy {
        Policy::Defer => false,
        Policy::Ascii => source.is_ascii(),
        Policy::All => true,
    };
    if !reparse {
        // Exactly what the walker did before: the same parse, the same messages.
        let tree = match stopped {
            None => crate::parse_budget::parse(parser, source)?,
            Some(msg) => match crate::parse_budget::parse_unless_in_error(parser, source)? {
                Some(tree) => tree,
                None => return Err(msg.to_string()),
            },
        };
        if tree.root_node().has_error() {
            return Err(DEFER_ERRORS.to_string());
        }
        return Ok(Tree { tree, map: None });
    }
    // The UTF-8 parse only has to say whether the tree is clean: it may stop
    // as soon as it is sure to hold an error, since the UTF-16 parse decides.
    if let Some(tree) = crate::parse_budget::parse_unless_in_error(parser, source)? {
        if !tree.root_node().has_error() {
            return Ok(Tree { tree, map: None });
        }
    }
    reparse_utf16(parser, source)
}

/// The UTF-16 parse of `source` under the extraction's deadline, with its map.
pub fn reparse_utf16(parser: &mut Parser, source: &str) -> Result<Tree, String> {
    // A parse its progress callback stopped is resumed by the parser's next
    // parse unless the parser is reset: without this the UTF-16 parse would
    // carry on the stopped UTF-8 one.
    parser.reset();
    let ascii = source.is_ascii();
    // An ASCII text's units are its bytes, widened: an exact-size copy the
    // compiler vectorizes (`encode_utf16` sizes its vector by guesses).
    let units: Vec<u16> = if ascii {
        source.bytes().map(u16::from).collect()
    } else {
        let mut units = Vec::with_capacity(source.len());
        units.extend(source.encode_utf16());
        units
    };
    let tree = crate::parse_budget::parse_utf16(parser, &units)?;
    drop(units);
    Ok(Tree { tree, map: Some(Box::new(if ascii { Utf16Map { at8: Vec::new() } } else { Utf16Map::new(source) })) })
}

/// Translates the byte offsets of a UTF-16 tree (two bytes per code unit) to
/// the UTF-8 byte offsets of the same text, and back.
///
/// Dense: for a text with any character outside ASCII, the UTF-8 offset of
/// every UTF-16 code unit, one `u32` each, built in one pass when the tree is
/// parsed; an all-ASCII text has no table (its offsets are halved). Measured
/// against a sparse table (one entry per character outside ASCII, a binary
/// search per lookup) on a 1 MB Python text half outside ASCII: 4 million
/// lookups took 3.6 ms dense and 127 ms sparse, for 3.0 MB of table against
/// 1.9 MB (docs/design/kernel-error-trees.md). The walkers ask for an offset
/// several times per node, so the search would have cost a visible share of
/// the walk; four bytes per unit is less than tree-sitter's own tree.
pub struct Utf16Map {
    /// `at8[u]`: the UTF-8 offset of the character UTF-16 unit `u` belongs to
    /// (both units of a surrogate pair give its start); the last entry is the
    /// text's length. Empty for an all-ASCII text.
    at8: Vec<u32>,
}

// The whole of tree-sitter's API the walkers may call, used or not yet.
#[allow(dead_code)]
impl Utf16Map {
    pub fn new(source: &str) -> Utf16Map {
        let mut at8 = Vec::new();
        if !source.is_ascii() {
            // A source the kernel is handed is far under 4 GiB (the arena's
            // offsets are `u32` too, stack.rs ARENA_BUDGET_CAP).
            at8.reserve_exact(source.len() + 1);
            for (at, c) in source.char_indices() {
                at8.push(at as u32);
                if c.len_utf16() == 2 {
                    at8.push(at as u32);
                }
            }
            at8.push(source.len() as u32);
        }
        Utf16Map { at8 }
    }

    /// The UTF-8 offset of the UTF-16 byte offset `b16`.
    #[inline]
    pub fn to8(&self, b16: usize) -> usize {
        let unit = b16 >> 1;
        if self.at8.is_empty() {
            return unit;
        }
        self.at8[unit.min(self.at8.len() - 1)] as usize
    }

    /// The UTF-16 byte offset of the UTF-8 offset `b8` (exact on a character
    /// boundary; inside a character, its start). A binary search: only the
    /// few methods that take an offset ask for it.
    pub fn to16(&self, b8: usize) -> usize {
        if self.at8.is_empty() {
            return b8 << 1;
        }
        let k = self.at8.partition_point(|&x| (x as usize) < b8);
        if k == self.at8.len() {
            return (k - 1) << 1;
        }
        if self.at8[k] as usize == b8 {
            return k << 1;
        }
        // Inside the character that starts at `at8[k - 1]`: its first unit.
        let start = self.at8[k - 1];
        self.at8.partition_point(|&x| x < start) << 1
    }

    /// A UTF-16 tree's point as the walkers read it: the row, and the column
    /// in UTF-8 bytes from the line's start. The line starts where the point's
    /// UTF-16 column, counted back from its offset, says it does.
    #[inline]
    fn point(&self, p: ts::Point, b16: usize) -> ts::Point {
        ts::Point { row: p.row, column: self.to8(b16) - self.to8(b16 - p.column) }
    }

    /// A UTF-8 offset's place in a UTF-16 tree, for the methods that take one.
    #[inline]
    fn point16(&self, p: ts::Point, b8: usize) -> ts::Point {
        ts::Point { row: p.row, column: self.to16(b8) - self.to16(b8 - p.column) }
    }
}

/// `tree_sitter::Node` for the walkers: the same methods, UTF-8 offsets and
/// byte columns whichever encoding the tree was parsed in. Equality, hashing
/// and `id()` are the wrapped node's.
#[derive(Clone, Copy)]
pub struct Node<'t> {
    n: ts::Node<'t>,
    map: Option<&'t Utf16Map>,
}

impl PartialEq for Node<'_> {
    #[inline]
    fn eq(&self, other: &Self) -> bool {
        self.n == other.n
    }
}

impl Eq for Node<'_> {}

impl std::hash::Hash for Node<'_> {
    #[inline]
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        self.n.hash(state)
    }
}

impl std::fmt::Debug for Node<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{{Node {} {}..{}}}", self.n.kind(), self.start_byte(), self.end_byte())
    }
}

macro_rules! wrap {
    ($self:ident, $e:expr) => {
        $e.map(|n| Node { n, map: $self.map })
    };
}

// The whole of tree-sitter's API the walkers may call, used or not yet.
#[allow(dead_code)]
impl<'t> Node<'t> {
    #[inline]
    pub fn id(&self) -> usize {
        self.n.id()
    }
    #[inline]
    pub fn kind_id(&self) -> u16 {
        self.n.kind_id()
    }
    #[inline]
    pub fn grammar_id(&self) -> u16 {
        self.n.grammar_id()
    }
    #[inline]
    pub fn kind(&self) -> &'static str {
        self.n.kind()
    }
    #[inline]
    pub fn grammar_name(&self) -> &'static str {
        self.n.grammar_name()
    }
    #[inline]
    pub fn language(&self) -> ts::LanguageRef<'_> {
        self.n.language()
    }
    #[inline]
    pub fn is_named(&self) -> bool {
        self.n.is_named()
    }
    #[inline]
    pub fn is_extra(&self) -> bool {
        self.n.is_extra()
    }
    #[inline]
    pub fn has_error(&self) -> bool {
        self.n.has_error()
    }
    #[inline]
    pub fn is_error(&self) -> bool {
        self.n.is_error()
    }
    #[inline]
    pub fn is_missing(&self) -> bool {
        self.n.is_missing()
    }

    #[inline]
    pub fn start_byte(&self) -> usize {
        let b = self.n.start_byte();
        match self.map {
            None => b,
            Some(m) => m.to8(b),
        }
    }
    #[inline]
    pub fn end_byte(&self) -> usize {
        let b = self.n.end_byte();
        match self.map {
            None => b,
            Some(m) => m.to8(b),
        }
    }
    #[inline]
    pub fn byte_range(&self) -> std::ops::Range<usize> {
        self.start_byte()..self.end_byte()
    }
    #[inline]
    pub fn start_position(&self) -> Point {
        let p = self.n.start_position();
        match self.map {
            None => p,
            Some(m) => m.point(p, self.n.start_byte()),
        }
    }
    #[inline]
    pub fn end_position(&self) -> Point {
        let p = self.n.end_position();
        match self.map {
            None => p,
            Some(m) => m.point(p, self.n.end_byte()),
        }
    }
    pub fn range(&self) -> ts::Range {
        ts::Range {
            start_byte: self.start_byte(),
            end_byte: self.end_byte(),
            start_point: self.start_position(),
            end_point: self.end_position(),
        }
    }

    #[inline]
    pub fn child(&self, i: usize) -> Option<Node<'t>> {
        wrap!(self, self.n.child(i))
    }
    #[inline]
    pub fn child_count(&self) -> usize {
        self.n.child_count()
    }
    #[inline]
    pub fn named_child(&self, i: usize) -> Option<Node<'t>> {
        wrap!(self, self.n.named_child(i))
    }
    #[inline]
    pub fn named_child_count(&self) -> usize {
        self.n.named_child_count()
    }
    #[inline]
    pub fn child_by_field_name(&self, field_name: impl AsRef<[u8]>) -> Option<Node<'t>> {
        wrap!(self, self.n.child_by_field_name(field_name))
    }
    #[inline]
    pub fn child_by_field_id(&self, field_id: u16) -> Option<Node<'t>> {
        wrap!(self, self.n.child_by_field_id(field_id))
    }
    #[inline]
    pub fn field_name_for_child(&self, child_index: u32) -> Option<&'static str> {
        self.n.field_name_for_child(child_index)
    }
    #[inline]
    pub fn field_name_for_named_child(&self, named_child_index: u32) -> Option<&'static str> {
        self.n.field_name_for_named_child(named_child_index)
    }
    #[inline]
    pub fn children<'c>(&self, cursor: &'c mut TreeCursor<'t>) -> impl ExactSizeIterator<Item = Node<'t>> + 'c {
        let map = self.map;
        self.n.children(&mut cursor.c).map(move |n| Node { n, map })
    }
    #[inline]
    pub fn named_children<'c>(&self, cursor: &'c mut TreeCursor<'t>) -> impl ExactSizeIterator<Item = Node<'t>> + 'c {
        let map = self.map;
        self.n.named_children(&mut cursor.c).map(move |n| Node { n, map })
    }
    pub fn children_by_field_name<'c>(&self, field_name: &str, cursor: &'c mut TreeCursor<'t>) -> impl Iterator<Item = Node<'t>> + 'c {
        let map = self.map;
        self.n.children_by_field_name(field_name, &mut cursor.c).map(move |n| Node { n, map })
    }
    pub fn children_by_field_id<'c>(&self, field_id: std::num::NonZeroU16, cursor: &'c mut TreeCursor<'t>) -> impl Iterator<Item = Node<'t>> + 'c {
        let map = self.map;
        self.n.children_by_field_id(field_id, &mut cursor.c).map(move |n| Node { n, map })
    }
    #[inline]
    pub fn parent(&self) -> Option<Node<'t>> {
        wrap!(self, self.n.parent())
    }
    #[inline]
    pub fn child_with_descendant(&self, descendant: Node<'t>) -> Option<Node<'t>> {
        wrap!(self, self.n.child_with_descendant(descendant.n))
    }
    #[inline]
    pub fn next_sibling(&self) -> Option<Node<'t>> {
        wrap!(self, self.n.next_sibling())
    }
    #[inline]
    pub fn prev_sibling(&self) -> Option<Node<'t>> {
        wrap!(self, self.n.prev_sibling())
    }
    #[inline]
    pub fn next_named_sibling(&self) -> Option<Node<'t>> {
        wrap!(self, self.n.next_named_sibling())
    }
    #[inline]
    pub fn prev_named_sibling(&self) -> Option<Node<'t>> {
        wrap!(self, self.n.prev_named_sibling())
    }
    #[inline]
    pub fn descendant_count(&self) -> usize {
        self.n.descendant_count()
    }
    /// Offsets in UTF-8 bytes, as everywhere on this type.
    pub fn first_child_for_byte(&self, byte: usize) -> Option<Node<'t>> {
        wrap!(self, self.n.first_child_for_byte(self.in_tree(byte)))
    }
    pub fn first_named_child_for_byte(&self, byte: usize) -> Option<Node<'t>> {
        wrap!(self, self.n.first_named_child_for_byte(self.in_tree(byte)))
    }
    pub fn descendant_for_byte_range(&self, start: usize, end: usize) -> Option<Node<'t>> {
        wrap!(self, self.n.descendant_for_byte_range(self.in_tree(start), self.in_tree(end)))
    }
    pub fn named_descendant_for_byte_range(&self, start: usize, end: usize) -> Option<Node<'t>> {
        wrap!(self, self.n.named_descendant_for_byte_range(self.in_tree(start), self.in_tree(end)))
    }
    #[allow(clippy::wrong_self_convention)] // tree-sitter's own signature
    pub fn to_sexp(&self) -> String {
        self.n.to_sexp()
    }
    pub fn utf8_text<'a>(&self, source: &'a [u8]) -> Result<&'a str, std::str::Utf8Error> {
        std::str::from_utf8(&source[self.byte_range()])
    }
    #[inline]
    pub fn walk(&self) -> TreeCursor<'t> {
        TreeCursor { c: self.n.walk(), map: self.map }
    }

    /// A UTF-8 offset as this node's tree counts offsets.
    #[inline]
    fn in_tree(&self, b8: usize) -> usize {
        match self.map {
            None => b8,
            Some(m) => m.to16(b8),
        }
    }
}

/// `tree_sitter::TreeCursor` for the walkers (see [`Node`]).
#[derive(Clone)]
pub struct TreeCursor<'t> {
    c: ts::TreeCursor<'t>,
    map: Option<&'t Utf16Map>,
}

// The whole of tree-sitter's API the walkers may call, used or not yet.
#[allow(dead_code)]
impl<'t> TreeCursor<'t> {
    #[inline]
    pub fn node(&self) -> Node<'t> {
        Node { n: self.c.node(), map: self.map }
    }
    #[inline]
    pub fn field_id(&self) -> Option<std::num::NonZeroU16> {
        self.c.field_id()
    }
    #[inline]
    pub fn field_name(&self) -> Option<&'static str> {
        self.c.field_name()
    }
    #[inline]
    pub fn depth(&self) -> u32 {
        self.c.depth()
    }
    #[inline]
    pub fn descendant_index(&self) -> usize {
        self.c.descendant_index()
    }
    #[inline]
    pub fn goto_first_child(&mut self) -> bool {
        self.c.goto_first_child()
    }
    #[inline]
    pub fn goto_last_child(&mut self) -> bool {
        self.c.goto_last_child()
    }
    #[inline]
    pub fn goto_parent(&mut self) -> bool {
        self.c.goto_parent()
    }
    #[inline]
    pub fn goto_next_sibling(&mut self) -> bool {
        self.c.goto_next_sibling()
    }
    #[inline]
    pub fn goto_previous_sibling(&mut self) -> bool {
        self.c.goto_previous_sibling()
    }
    #[inline]
    pub fn goto_descendant(&mut self, descendant_index: usize) {
        self.c.goto_descendant(descendant_index)
    }
    /// `byte` in UTF-8 bytes.
    pub fn goto_first_child_for_byte(&mut self, byte: usize) -> Option<usize> {
        let b = match self.map {
            None => byte,
            Some(m) => m.to16(byte),
        };
        self.c.goto_first_child_for_byte(b)
    }
    /// `point`'s column in UTF-8 bytes from its line's start, at UTF-8 offset
    /// `byte` (a UTF-16 tree needs the offset to place the line).
    pub fn goto_first_child_for_point_at(&mut self, point: Point, byte: usize) -> Option<usize> {
        let p = match self.map {
            None => point,
            Some(m) => m.point16(point, byte),
        };
        self.c.goto_first_child_for_point(p)
    }
    #[inline]
    pub fn reset(&mut self, node: Node<'t>) {
        self.c.reset(node.n)
    }
    #[inline]
    pub fn reset_to(&mut self, cursor: &TreeCursor<'t>) {
        self.c.reset_to(&cursor.c)
    }
}

/// A native tree of `content` as one line per node in pre-order (test
/// support, `debug_tree`): `E` or `C` for whether the root has an error, then
/// `depth field kind start_row:start_col-end_row:end_col flags`, columns in
/// UTF-16 units, flags `n` named, `m` missing, `e` error, `h` has error, `x`
/// extra (a `-` for each one unset) — the line web-tree-sitter's cursor gives
/// for the same node. Positions are read through [`Node`] (UTF-8 offsets and
/// byte columns, translated from the UTF-16 tree) and turned back into UTF-16
/// columns with `textutil::col16`, so a UTF-16 dump equal to the wasm dump
/// checks the translation as well as the tree. A node whose UTF-8 offset and
/// UTF-8 point disagree gets a `!` after its flags. With `raw`, a UTF-16
/// tree's columns are read straight from tree-sitter instead (its byte column
/// halved), which tells a translation fault from a tree that differs.
pub fn dump(tree: &Tree, content: &str, raw: bool) -> String {
    use std::fmt::Write;
    let starts = crate::textutil::line_starts(content);
    let mut out = String::with_capacity(content.len() * 4);
    out.push_str(if tree.root_node().has_error() { "E\n" } else { "C\n" });
    let mut cursor = tree.walk();
    let mut depth = 0u32;
    loop {
        let n = cursor.node();
        let (s, e) = (n.start_position(), n.end_position());
        let (sb, eb) = (n.start_byte(), n.end_byte());
        let (sc, ec) = if raw && tree.is_utf16() {
            ((n.n.start_position().column / 2) as u32, (n.n.end_position().column / 2) as u32)
        } else {
            (crate::textutil::col16(content, &starts, s.row, sb), crate::textutil::col16(content, &starts, e.row, eb))
        };
        let consistent = starts.get(s.row).is_some_and(|ls| ls + s.column == sb)
            && starts.get(e.row).is_some_and(|ls| ls + e.column == eb)
            && content.is_char_boundary(sb)
            && content.is_char_boundary(eb);
        let field = cursor.field_id().map(|f| f.get()).unwrap_or(0);
        let _ = writeln!(
            out,
            "{} {} {} {}:{}-{}:{} {}{}{}{}{}{}",
            depth,
            field,
            n.kind_id(),
            s.row,
            sc,
            e.row,
            ec,
            if n.is_named() { 'n' } else { '-' },
            if n.is_missing() { 'm' } else { '-' },
            if n.is_error() { 'e' } else { '-' },
            if n.has_error() { 'h' } else { '-' },
            if n.is_extra() { 'x' } else { '-' },
            if consistent { "" } else { "!" },
        );
        if cursor.goto_first_child() {
            depth += 1;
            continue;
        }
        loop {
            if cursor.goto_next_sibling() {
                break;
            }
            if !cursor.goto_parent() {
                return out;
            }
            depth -= 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn preorder<'t>(tree: &'t Tree, mut f: impl FnMut(Node<'t>)) {
        let mut cursor = tree.walk();
        loop {
            f(cursor.node());
            if cursor.goto_first_child() {
                continue;
            }
            loop {
                if cursor.goto_next_sibling() {
                    break;
                }
                if !cursor.goto_parent() {
                    return;
                }
            }
        }
    }

    fn parser(language: &str) -> Parser {
        let mut p = Parser::new();
        p.set_language(&crate::langs::grammar_for(language).expect("grammar")).expect("set_language");
        p
    }

    /// The texts the boundary checks run on: every character class whose UTF-8
    /// and UTF-16 lengths differ, line breaks tree-sitter counts differently
    /// from JavaScript, and an error in each.
    fn tricky_texts() -> Vec<String> {
        vec![
            "\u{feff}def f(:\n    return '😀'\n".to_string(),
            "x = '𝔘𝔫𝔦' + (\r\ny = 1\r\n".to_string(),
            "a = 1\rb = (2\rc = 'é'\r".to_string(),
            "s = 'line\u{2028}sep' ; def g(\u{2029}):\n  pass\n".to_string(),
            "name = 'e\u{301}\u{301}\u{20dd}' def (\n".to_string(),
            "😀😀 = 1\n漢字 (= 2\n\u{10ffff}\n".to_string(),
            "def f():\n\treturn [1, 2,, ü]\n".to_string(),
            "class A(😀:\n  x: int = 'a\u{0}b'\n".to_string(),
        ]
    }

    #[test]
    fn the_map_translates_both_ways_at_every_character() {
        for text in tricky_texts() {
            let map = Utf16Map::new(&text);
            let mut unit = 0usize;
            for (at8, c) in text.char_indices().chain([(text.len(), ' ')]) {
                assert_eq!(map.to8(unit * 2), at8, "{text:?} unit {unit}");
                assert_eq!(map.to16(at8), unit * 2, "{text:?} byte {at8}");
                if at8 < text.len() {
                    // Inside a character, `to16` stays at its start.
                    for inside in 1..c.len_utf8() {
                        assert_eq!(map.to16(at8 + inside), unit * 2, "{text:?} inside byte {}", at8 + inside);
                    }
                }
                unit += c.len_utf16();
            }
        }
        let ascii = Utf16Map::new("plain text\n");
        assert!(ascii.at8.is_empty());
        assert_eq!(ascii.to8(14), 7);
        assert_eq!(ascii.to16(7), 14);
    }

    /// Every node of a UTF-16 tree starts and ends on a character, in trees
    /// with errors over every class of `tricky_texts`, for several grammars:
    /// so `&src[node.byte_range()]` never panics on a translated range.
    #[test]
    fn boundaries_fall_on_characters() {
        for language in ["python", "typescript", "c", "java", "go", "ruby"] {
            let mut p = parser(language);
            for text in tricky_texts() {
                let units: Vec<u16> = text.encode_utf16().collect();
                let tree = p.parse_utf16_le(&units, None).expect("parses");
                let tree = Tree { tree, map: Some(Box::new(Utf16Map::new(&text))) };
                let mut nodes = 0;
                let mut errors = 0;
                preorder(&tree, |n| {
                    let (s, e) = (n.n.start_byte(), n.n.end_byte());
                    assert!(s % 2 == 0 && e % 2 == 0, "{language} {text:?}: odd UTF-16 offset");
                    for b16 in [s, e] {
                        let unit = b16 / 2;
                        // Not the second half of a surrogate pair.
                        assert!(
                            unit == 0 || unit >= units.len() || !(0xdc00..0xe000).contains(&units[unit]),
                            "{language} {text:?}: a boundary inside a pair"
                        );
                    }
                    assert!(text.is_char_boundary(n.start_byte()) && text.is_char_boundary(n.end_byte()));
                    let _ = &text[n.byte_range()];
                    nodes += 1;
                    if n.is_error() || n.is_missing() {
                        errors += 1;
                    }
                });
                assert!(nodes > 1);
                assert!(errors > 0 || !tree.root_node().has_error(), "{language} {text:?}");
                let dump = dump(&tree, &text, false);
                // The translated columns are tree-sitter's own, halved.
                assert_eq!(dump, super::dump(&tree, &text, true), "{language} {text:?}");
                assert!(!dump.contains('!'), "{language} {text:?}: an offset and a point disagree\n{dump}");
            }
        }
    }

    /// A position read through the wrapper is the UTF-8 position of the same
    /// node in a UTF-8 parse of a clean text: row, byte column, byte offset.
    #[test]
    fn a_clean_text_reads_the_same_in_both_encodings() {
        let text = "\u{feff}def f(a='é😀'):\r\n    return g(a, '漢字')\r\nx = f()\n";
        let mut p = parser("python");
        let t8 = Tree { tree: p.parse(text, None).expect("parses"), map: None };
        let t16 = reparse_utf16(&mut p, text).expect("parses");
        assert!(!t8.root_node().has_error() && !t16.root_node().has_error());
        let (mut a, mut b) = (t8.walk(), t16.walk());
        loop {
            let (x, y) = (a.node(), b.node());
            assert_eq!((x.kind(), x.byte_range(), x.start_position(), x.end_position()),
                (y.kind(), y.byte_range(), y.start_position(), y.end_position()));
            let down = a.goto_first_child();
            assert_eq!(down, b.goto_first_child());
            if down {
                continue;
            }
            let mut more = false;
            loop {
                let next = a.goto_next_sibling();
                assert_eq!(next, b.goto_next_sibling());
                if next {
                    more = true;
                    break;
                }
                let up = a.goto_parent();
                assert_eq!(up, b.goto_parent());
                if !up {
                    break;
                }
            }
            if !more {
                break;
            }
        }
        // The methods that take an offset take UTF-8 offsets on both.
        let at = text.find("return").unwrap();
        let (x, y) = (
            t8.root_node().descendant_for_byte_range(at, at + 6).unwrap(),
            t16.root_node().descendant_for_byte_range(at, at + 6).unwrap(),
        );
        assert_eq!((x.kind(), x.byte_range()), (y.kind(), y.byte_range()));
        let (mut a, mut b) = (t8.walk(), t16.walk());
        assert_eq!(a.goto_first_child_for_byte(at), b.goto_first_child_for_byte(at));
        assert_eq!(a.node().byte_range(), b.node().byte_range());
    }

    fn broken_ascii() -> &'static str {
        "def f(:\n    return 1\n"
    }
    fn broken_wide() -> &'static str {
        "def f(:\n    return 'é'\n"
    }
    fn clean() -> &'static str {
        "def f():\n    return 'é'\n"
    }

    #[test]
    fn each_policy_on_clean_broken_ascii_and_broken_wide_texts() {
        let mut p = parser("python");
        for policy in [Policy::Defer, Policy::Ascii, Policy::All] {
            let t = parse_with(&mut p, clean(), policy, FirstParse::Utf8, None).expect("a clean text never defers");
            assert!(!t.is_utf16(), "{policy:?}: a clean text keeps its UTF-8 tree");
        }
        for (text, ascii) in [(broken_ascii(), true), (broken_wide(), false)] {
            let defer = parse_with(&mut p, text, Policy::Defer, FirstParse::Utf8, None).err().expect("Defer defers");
            assert_eq!(defer, DEFER_ERRORS);
            let stopped = parse_with(&mut p, text, Policy::Defer, FirstParse::Utf8, Some("defer: stopped")).err().expect("Defer defers");
            assert!(stopped == "defer: stopped" || stopped == DEFER_ERRORS, "{stopped}");
            let all = parse_with(&mut p, text, Policy::All, FirstParse::Utf8, None).expect("All walks it");
            assert!(all.is_utf16() && all.root_node().has_error());
            match parse_with(&mut p, text, Policy::Ascii, FirstParse::Utf8, None) {
                Ok(t) => assert!(ascii && t.is_utf16(), "{text:?}"),
                Err(e) => assert!(!ascii && e == DEFER_ERRORS, "{text:?}: {e}"),
            }
        }
    }

    /// A UTF-16 tree that comes out clean is walked like any other.
    #[test]
    fn a_clean_utf16_tree_is_handed_back() {
        let mut p = parser("python");
        let t = reparse_utf16(&mut p, clean()).expect("parses");
        assert!(t.is_utf16() && !t.root_node().has_error());
    }

    /// Both parses run under the extraction's one deadline: a UTF-8 parse
    /// that stops in error leaves the UTF-16 parse what is left of it, and a
    /// deadline already past times the UTF-16 parse out with the usual error.
    #[test]
    fn both_parses_share_the_deadline() {
        let mut p = parser("python");
        let ok = crate::parse_budget::with_budget(Some(10_000), || parse_with(&mut p, broken_wide(), Policy::All, FirstParse::Utf8, None));
        assert!(ok.expect("parses within its budget").is_utf16());
        // A text that takes a while, and no budget to speak of.
        let big = "def f(:\n    return [1, 2, 3]\n".repeat(50_000);
        let err = crate::parse_budget::with_budget(Some(1), || parse_with(&mut p, &big, Policy::All, FirstParse::Utf8, None)).err();
        assert!(err.as_deref().is_some_and(|e| e.starts_with("timeout:")), "{err:?}");
    }

    /// Under `Ascii` and `All` the UTF-8 parse of a file sure to hold an
    /// error stops early: the whole text of a long broken file is not read
    /// twice to the end (its UTF-16 parse is the one that runs to the end).
    #[test]
    fn the_utf8_parse_stops_early_under_all() {
        let mut p = parser("python");
        // (A recovered error leaves a version outside it and the parse runs on.)
        let text = format!("class :\n{}", "x = 1\n".repeat(20_000));
        let stopped = crate::parse_budget::parse_unless_in_error(&mut p, &text).expect("no timeout");
        assert!(stopped.is_none(), "the UTF-8 parse stops in error");
        let t = parse_with(&mut p, &text, Policy::All, FirstParse::Utf8, None).expect("walks");
        assert!(t.is_utf16());
        // The stopped UTF-8 parse is not carried on by the UTF-16 one.
        let fresh = reparse_utf16(&mut parser("python"), &text).expect("parses");
        assert_eq!(dump(&t, &text, false), dump(&fresh, &text, false));
    }


    #[test]
    fn overrides_are_per_thread() {
        assert_eq!(policy_for("java"), Policy::All);
        set_policy_override("java", Some(Policy::Ascii));
        assert_eq!(policy_for("java"), Policy::Ascii);
        std::thread::spawn(|| assert_eq!(policy_for("java"), Policy::All)).join().unwrap();
        set_policy_override("java", None);
        assert_eq!(policy_for("java"), Policy::All);
        assert_eq!(policy_for("python"), Policy::All);
        for l in crate::langs::LANGUAGES {
            let _ = policy_for(l);
        }
    }

    /// UTF-16 only under `All`: one parse, as UTF-16, for a clean text and a
    /// broken one alike, the tree a UTF-16 parse gives; under `Ascii` and
    /// `Defer` the first parse is UTF-8 whatever the choice says.
    #[test]
    fn utf16_only_parses_once_as_utf16_under_all_alone() {
        let mut p = parser("python");
        for text in [clean(), broken_ascii(), broken_wide(), "x = 1\n"] {
            let t = parse_with(&mut p, text, Policy::All, FirstParse::Utf16, None).expect("walks");
            assert!(t.is_utf16(), "{text:?}");
            let fresh = reparse_utf16(&mut parser("python"), text).expect("parses");
            assert_eq!(dump(&t, text, false), dump(&fresh, text, false), "{text:?}");
        }
        // A clean text reads the same through both first parses.
        let u8first = parse_with(&mut p, clean(), Policy::All, FirstParse::Utf8, None).expect("walks");
        let u16only = parse_with(&mut p, clean(), Policy::All, FirstParse::Utf16, None).expect("walks");
        assert!(!u8first.is_utf16());
        assert_eq!(dump(&u8first, clean(), false), dump(&u16only, clean(), false));
        // `Ascii` and `Defer` keep their behaviour.
        let t = parse_with(&mut p, clean(), Policy::Ascii, FirstParse::Utf16, None).expect("clean");
        assert!(!t.is_utf16());
        assert_eq!(parse_with(&mut p, broken_wide(), Policy::Ascii, FirstParse::Utf16, None).err().as_deref(), Some(DEFER_ERRORS));
        assert_eq!(parse_with(&mut p, broken_ascii(), Policy::Defer, FirstParse::Utf16, None).err().as_deref(), Some(DEFER_ERRORS));
        // Under the deadline like any parse.
        let big = "def f(a):\n    return [1, 2, 3]\n".repeat(50_000);
        let err = crate::parse_budget::with_budget(Some(1), || parse_with(&mut p, &big, Policy::All, FirstParse::Utf16, None)).err();
        assert!(err.as_deref().is_some_and(|e| e.starts_with("timeout:")), "{err:?}");
    }

    /// Both copies of a text a UTF-16 parse makes (the units, the table) are
    /// the text's: an ASCII text's units are its bytes and it has no table.
    #[test]
    fn the_utf16_copy_of_an_ascii_text_is_its_bytes() {
        let mut p = parser("python");
        let ascii = "def f(a):\n    return g(a)\n";
        let t = reparse_utf16(&mut p, ascii).expect("parses");
        assert!(t.map.as_ref().is_some_and(|m| m.at8.is_empty()));
        let wide = "def f(a):\n    return g('😀é')\n";
        let t = reparse_utf16(&mut p, wide).expect("parses");
        assert_eq!(t.map.as_ref().map(|m| m.at8.len()), Some(wide.encode_utf16().count() + 1));
        assert_eq!(t.root_node().end_byte(), wide.len());
    }

    #[test]
    fn first_parse_overrides_are_per_thread() {
        let shipped: Vec<(&str, FirstParse)> = crate::langs::LANGUAGES.iter().map(|l| (*l, first_parse_for(l))).collect();
        set_first_parse_override("java", Some(FirstParse::Utf16));
        assert_eq!(first_parse_for("java"), FirstParse::Utf16);
        std::thread::spawn(move || {
            for (l, f) in shipped {
                assert_eq!(first_parse_for(l), f, "{l}");
            }
        })
        .join()
        .unwrap();
        set_first_parse_override("java", Some(FirstParse::Utf8));
        assert_eq!(first_parse_for("java"), FirstParse::Utf8);
        set_first_parse_override("java", None);
        // Every language on another policy than `All` parses UTF-8 first.
        for l in crate::langs::LANGUAGES {
            if policy_for(l) != Policy::All {
                assert_eq!(first_parse_for(l), FirstParse::Utf8, "{l}");
            }
        }
    }
}
