//! `src/resolution/ambient-modules.ts`, the part `resolveViaImport` reaches,
//! statement for statement: the repository's own `declare module 'x' { … }`
//! blocks (`scanAmbientModules`, the declaration files' scan, the program a
//! block counts for, `findAmbientModuleExport`, `findAmbientModuleFile`) and
//! the namespace blocks (`scanNamespaceBlocks`, `namespaceBlocks`), over the
//! shared token reader (`tokenize`). Not reached, so not ported:
//! `scanGlobalScope`, `ambientModuleDeclarations`, `isInModuleBlock`,
//! `isMergedAmbientDeclaration`, `declaringFileAnswers`.
//!
//! The memo (`MEMO`, a `WeakMap` by the context object, dropped by
//! `clearAmbientModuleMemos` in the resolver's `clearCaches`) is [`Memo`],
//! kept beside the import resolver's memos of the same view
//! (`via_import::ViaMemos`), dropped with them.
//!
//! Texts are UTF-16 units; a line counts `\n` only and a column is the units
//! from the line's start. A word, a string's contents and so a module's name
//! are kept as units: a name holding a lone surrogate is held exactly and
//! matches no name the kernel holds (a node with one is unreadable and its
//! call defers before it is compared).
//!
//! Quirks kept: a word starts at any unit above 127 (a lone surrogate too);
//! a string ends at its quote or a `\n` and an escape skips the unit after it;
//! a regex literal is guessed from the token before it and ends at the line's
//! end; a `}` with no `{` keeps the depth at 0; `export default` of a word
//! outside `DEFAULT_DECLARATION_WORDS` names that word whatever it is.
//!
//! Patterns, by hand: `DECLARATION_FILE` (`/\.d\.[cm]?ts$/i`; no `u`, so `i`
//! folds ASCII only here), `/\b(?:namespace|module)\s+[A-Za-z_$]/` and
//! `/\bdeclare\s+module\s*['"]/` (each keyword looked up, `\b` before it).

use super::context::{Context, Member};
use super::node::Node;
use super::outcome::Ref;
use super::test_paths::is_test_file;
use crate::jspath::PathEnv;
use crate::jstext::{is_space, is_word};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

type X<T> = Result<T, String>;
type U = Vec<u16>;

fn u(s: &str) -> U {
    s.encode_utf16().collect()
}

/// One `declare module '<name>' { … }` statement.
#[derive(Clone, Debug, PartialEq)]
pub struct AmbientModuleBlock {
    pub specifier: U,
    pub start_line: f64,
    pub start_column: f64,
    pub end_line: f64,
    pub end_column: f64,
    pub default_name: Option<U>,
    /// exported name → local name, in insertion order (a later set replaces the value in place).
    pub export_aliases: Vec<(U, U)>,
    /// Where each exported name sits in `export_aliases` (the reference's `Map`: a set or a get in
    /// constant time, so a clause of many names is read in time proportional to it).
    pub alias_at: HashMap<U, usize>,
    pub pattern: bool,
}

impl AmbientModuleBlock {
    fn alias(&self, name: &[u16]) -> Option<&U> {
        self.alias_at.get(name).map(|&i| &self.export_aliases[i].1)
    }
    fn set_alias(&mut self, k: U, v: U) {
        match self.alias_at.get(&k) {
            Some(&i) => self.export_aliases[i].1 = v,
            None => {
                self.alias_at.insert(k.clone(), self.export_aliases.len());
                self.export_aliases.push((k, v));
            }
        }
    }
}

pub struct AmbientModuleScan {
    pub script: bool,
    pub blocks: Vec<AmbientModuleBlock>,
}

/// `DECLARATION_FILE.test(file)`: `/\.d\.[cm]?ts$/i`.
pub fn is_declaration_file(file: &str) -> bool {
    let b = file.as_bytes();
    let lower = |i: usize| b[i].to_ascii_lowercase();
    let n = b.len();
    // `.d.ts` or `.d.cts` / `.d.mts` at the end.
    if n >= 5 && lower(n - 2) == b't' && lower(n - 1) == b's' {
        let tail = |k: usize| n >= k && b[n - k] == b'.' && lower(n - k + 1) == b'd' && b[n - k + 2] == b'.';
        if tail(5) {
            return true;
        }
        if n >= 6 && tail(6) && matches!(lower(n - 3), b'c' | b'm') {
            return true;
        }
    }
    false
}

const DEFAULT_DECLARATION_WORDS: [&str; 6] = ["class", "function", "interface", "abstract", "async", "enum"];
const REGEX_AFTER_WORDS: [&str; 14] = ["return", "typeof", "case", "do", "else", "in", "of", "instanceof", "new", "delete", "void", "throw", "yield", "await"];

fn is_one_of(w: &[u16], words: &[&str]) -> bool {
    words.iter().any(|k| w.iter().copied().eq(k.encode_utf16()))
}

fn eqs(w: &[u16], s: &str) -> bool {
    w.iter().copied().eq(s.encode_utf16())
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Word,
    Str,
    Template,
    Punct,
}

fn is_word_start(c: u16) -> bool {
    (65..=90).contains(&c) || (97..=122).contains(&c) || c == 95 || c == 36 || c > 127
}

fn is_word_char(c: u16) -> bool {
    is_word_start(c) || (48..=57).contains(&c)
}

/// `tokenize(source, visit)`: each token with its line (1-based), column and
/// the brace depth outside it.
///
/// In time proportional to the text: every step moves `i` forward (a comment,
/// a string, a regular expression literal and a template's text are each read
/// to their end once, an unclosed one to the line's or the text's end), and
/// each token is handed to `visit` once; the template stack grows by one per
/// `${` read.
pub fn tokenize(source: &[u16], visit: &mut dyn FnMut(Kind, &[u16], f64, f64, usize)) {
    let n = source.len();
    let at = |i: usize| -> i64 { if i < n { source[i] as i64 } else { -1 } };
    let mut i = 0usize;
    let mut line = 1usize;
    let mut line_start = 0usize;
    let mut depth = 0usize;
    let mut templates: Vec<usize> = Vec::new();
    let mut regex_allowed = true;

    // templateText: from `i` to the closing backtick or a `${`.
    let template_text = |i: &mut usize, line: &mut usize, line_start: &mut usize, templates: &mut Vec<usize>, depth: usize| {
        while *i < n {
            let c = source[*i];
            if c == 92 {
                if at(*i + 1) == 10 {
                    *line += 1;
                    *line_start = *i + 2;
                }
                *i += 2;
                continue;
            }
            if c == 96 {
                *i += 1;
                return;
            }
            if c == 36 && at(*i + 1) == 123 {
                templates.push(depth);
                *i += 2;
                return;
            }
            if c == 10 {
                *line += 1;
                *line_start = *i + 1;
            }
            *i += 1;
        }
    };

    while i < n {
        let c = source[i];
        if c == 10 {
            line += 1;
            line_start = i + 1;
            i += 1;
            continue;
        }
        if c == 32 || c == 9 || c == 13 || c == 0xfeff || c == 0xa0 {
            i += 1;
            continue;
        }
        let column = (i - line_start) as f64;
        if c == 47 {
            let next = at(i + 1);
            if next == 47 {
                while i < n && source[i] != 10 {
                    i += 1;
                }
                continue;
            }
            if next == 42 {
                i += 2;
                while i < n && !(source[i] == 42 && at(i + 1) == 47) {
                    if source[i] == 10 {
                        line += 1;
                        line_start = i + 1;
                    }
                    i += 1;
                }
                i += 2;
                continue;
            }
            if regex_allowed {
                i += 1;
                let mut in_class = false;
                while i < n {
                    let r = source[i];
                    if r == 10 {
                        break;
                    }
                    if r == 92 {
                        i += 1;
                    } else if r == 91 {
                        in_class = true;
                    } else if r == 93 {
                        in_class = false;
                    } else if r == 47 && !in_class {
                        i += 1;
                        break;
                    }
                    i += 1;
                }
                while i < n && is_word_char(source[i]) {
                    i += 1;
                }
                regex_allowed = false;
                visit(Kind::Template, &[], line as f64, column, depth);
                continue;
            }
        }
        if c == 39 || c == 34 {
            let mut j = i + 1;
            let mut text: U = Vec::new();
            let mut from = j;
            while j < n {
                let s = source[j];
                if s == c || s == 10 {
                    break;
                }
                if s == 92 {
                    text.extend_from_slice(&source[from..j]);
                    j += 2;
                    from = j;
                    continue;
                }
                j += 1;
            }
            // `source.slice(from, Math.min(j, n))`: an escape at the end leaves `from` past `n`.
            if from < j.min(n) {
                text.extend_from_slice(&source[from..j.min(n)]);
            }
            i = if j < n && source[j] == c { j + 1 } else { j };
            regex_allowed = false;
            visit(Kind::Str, &text, line as f64, column, depth);
            continue;
        }
        if c == 96 {
            i += 1;
            template_text(&mut i, &mut line, &mut line_start, &mut templates, depth);
            regex_allowed = false;
            visit(Kind::Template, &[], line as f64, column, depth);
            continue;
        }
        if c == 123 {
            visit(Kind::Punct, &[123], line as f64, column, depth);
            depth += 1;
            i += 1;
            regex_allowed = true;
            continue;
        }
        if c == 125 {
            i += 1;
            if templates.last() == Some(&depth) {
                templates.pop();
                template_text(&mut i, &mut line, &mut line_start, &mut templates, depth);
                regex_allowed = false;
                continue;
            }
            depth = depth.saturating_sub(1);
            visit(Kind::Punct, &[125], line as f64, column, depth);
            regex_allowed = true;
            continue;
        }
        if is_word_start(c) {
            let mut j = i + 1;
            while j < n && is_word_char(source[j]) {
                j += 1;
            }
            let word = &source[i..j];
            i = j;
            regex_allowed = is_one_of(word, &REGEX_AFTER_WORDS);
            visit(Kind::Word, word, line as f64, column, depth);
            continue;
        }
        if (48..=57).contains(&c) {
            while i < n && (is_word_char(source[i]) || source[i] == 46) {
                i += 1;
            }
            regex_allowed = false;
            continue;
        }
        i += 1;
        regex_allowed = c != 41 && c != 93;
        visit(Kind::Punct, &[c], line as f64, column, depth);
    }
}

/// `scanAmbientModules(source)`.
///
/// In time proportional to the text: one pass of `tokenize`; each token is
/// copied once into the open block's clause or name; a clause's names are set
/// in the block's alias map in constant time each (`alias_at`).
pub fn scan_ambient_modules(source: &[u16]) -> AmbientModuleScan {
    let mut blocks: Vec<AmbientModuleBlock> = Vec::new();
    let mut script = true;
    let mut declare = 0u8;
    let mut declare_line = 0.0;
    let mut declare_column = 0.0;
    let mut declare_name: U = Vec::new();
    let mut import_tokens: Option<Vec<(Kind, U)>> = None;
    let mut open: Option<AmbientModuleBlock> = None;
    let mut export_state = 0u8;
    let mut clause: Vec<U> = Vec::new();

    fn settle_import(t: Vec<(Kind, U)>, script: &mut bool) {
        if let Some((k, text)) = t.first() {
            if *k == Kind::Punct && (eqs(text, "(") || eqs(text, ".")) {
                return;
            }
        }
        if t.first().is_some_and(|(k, _)| *k == Kind::Word)
            && t.get(1).is_some_and(|(_, x)| eqs(x, "="))
            && t.get(2).is_some_and(|(k, x)| *k == Kind::Word && !eqs(x, "require"))
        {
            return;
        }
        *script = false;
    }

    tokenize(source, &mut |kind, text, line, column, depth| {
        if let Some(t) = import_tokens.as_mut() {
            t.push((kind, text.to_vec()));
            let settle = t.len() >= 3 || t[0].0 != Kind::Word || (t.len() == 2 && !eqs(&t[1].1, "="));
            if settle {
                let t = import_tokens.take().unwrap();
                settle_import(t, &mut script);
            }
        }
        if let Some(o) = open.as_mut() {
            if kind == Kind::Punct && eqs(text, "}") && depth == 0 {
                o.end_line = line;
                o.end_column = column;
                o.pattern = o.specifier.contains(&(b'*' as u16));
                blocks.push(open.take().unwrap());
                export_state = 0;
                clause.clear();
                return;
            }
            // blockToken(kind, text, depth)
            if export_state == 5 {
                if kind == Kind::Punct && eqs(text, "}") && depth == 1 {
                    // closeClause
                    let mut i = 0;
                    while i < clause.len() {
                        let local = clause[i].clone();
                        if clause.get(i + 1).is_some_and(|w| eqs(w, "as")) && i + 2 < clause.len() {
                            let exported = clause[i + 2].clone();
                            if eqs(&exported, "default") {
                                if o.default_name.is_none() {
                                    o.default_name = Some(local);
                                }
                            } else {
                                o.set_alias(exported, local);
                            }
                            i += 3;
                        } else {
                            o.set_alias(local.clone(), local);
                            i += 1;
                        }
                    }
                    clause.clear();
                    export_state = 0;
                } else if kind == Kind::Word {
                    clause.push(text.to_vec());
                }
                return;
            }
            if depth != 1 {
                return;
            }
            match export_state {
                0 => {
                    if kind == Kind::Word && eqs(text, "export") {
                        export_state = 1;
                    }
                }
                1 => {
                    export_state = if kind == Kind::Word && eqs(text, "default") {
                        2
                    } else if kind == Kind::Punct && eqs(text, "=") {
                        4
                    } else if kind == Kind::Punct && eqs(text, "{") {
                        5
                    } else {
                        0
                    };
                }
                2 => {
                    if kind == Kind::Word && is_one_of(text, &DEFAULT_DECLARATION_WORDS) {
                        export_state = 3;
                    } else {
                        if kind == Kind::Word && o.default_name.is_none() {
                            o.default_name = Some(text.to_vec());
                        }
                        export_state = 0;
                    }
                }
                3 => {
                    if (kind == Kind::Word && is_one_of(text, &DEFAULT_DECLARATION_WORDS)) || (kind == Kind::Punct && eqs(text, "*")) {
                        return;
                    }
                    if kind == Kind::Word && o.default_name.is_none() {
                        o.default_name = Some(text.to_vec());
                    }
                    export_state = 0;
                }
                4 => {
                    if kind == Kind::Word && o.default_name.is_none() {
                        o.default_name = Some(text.to_vec());
                    }
                    export_state = 0;
                }
                _ => {}
            }
            return;
        }
        if depth != 0 {
            declare = 0;
            return;
        }
        if kind == Kind::Word {
            if eqs(text, "import") {
                import_tokens = Some(Vec::new());
                declare = 0;
            } else if eqs(text, "export") {
                script = false;
                declare = 0;
            } else if eqs(text, "declare") {
                declare = 1;
                declare_line = line;
                declare_column = column;
            } else {
                declare = if declare == 1 && eqs(text, "module") { 2 } else { 0 };
            }
            return;
        }
        if kind == Kind::Str && declare == 2 {
            declare = 3;
            declare_name = text.to_vec();
            return;
        }
        if kind == Kind::Punct && eqs(text, "{") && declare == 3 && !declare_name.is_empty() {
            open = Some(AmbientModuleBlock {
                specifier: declare_name.clone(),
                start_line: declare_line,
                start_column: declare_column,
                end_line: 0.0,
                end_column: 0.0,
                default_name: None,
                export_aliases: Vec::new(),
                alias_at: HashMap::new(),
                pattern: false,
            });
        }
        declare = 0;
    });
    if let Some(t) = import_tokens.take() {
        settle_import(t, &mut script);
    }
    AmbientModuleScan { script, blocks }
}

/// One `namespace A.B { … }` statement (or `module A { … }`).
#[derive(Clone, Debug, PartialEq)]
pub struct NamespaceBlock {
    pub path: U,
    pub start_line: f64,
    pub start_column: f64,
    pub end_line: f64,
    pub end_column: f64,
    pub global: bool,
}

enum Opened {
    Block(usize),
    Global,
    Module,
    Other,
}

/// `scanNamespaceBlocks(source, declarationFile)`.
///
/// In time proportional to the text and to the answer: two passes of
/// `tokenize` (one through `scan_ambient_modules` for a declaration file);
/// each block's path is its parent's path, a dot and its own names, written
/// once. The paths themselves are the answer, so a nesting n blocks deep
/// writes paths whose lengths add up to the square of n, in both engines
/// (the reference concatenates the same strings).
pub fn scan_namespace_blocks(source: &[u16], declaration_file: bool) -> Vec<NamespaceBlock> {
    let top_level_global = declaration_file && scan_ambient_modules(source).script;
    let mut blocks: Vec<NamespaceBlock> = Vec::new();
    let mut open: Vec<Opened> = Vec::new();
    let mut names: Option<Vec<U>> = None;
    let mut expect_name = false;
    let mut keyword = (0.0, 0.0);
    let mut declare = 0u8;
    let mut ambient_module = false;
    let mut after_dot = false;
    tokenize(source, &mut |kind, text, line, column, _depth| {
        if kind == Kind::Punct && eqs(text, "{") {
            let header = match &names {
                Some(n) if !n.is_empty() && !expect_name => Some(n.clone()),
                _ => None,
            };
            let outer = open.last();
            if declare == 2 {
                open.push(Opened::Global);
            } else if ambient_module {
                open.push(Opened::Module);
            } else if header.is_some() && !matches!(outer, Some(Opened::Other)) {
                let header = header.unwrap();
                let parent = match outer {
                    Some(Opened::Block(i)) => Some(*i),
                    _ => None,
                };
                let mut path: U = Vec::new();
                if let Some(p) = parent {
                    path.extend_from_slice(&blocks[p].path);
                    path.push(b'.' as u16);
                }
                for (k, h) in header.iter().enumerate() {
                    if k > 0 {
                        path.push(b'.' as u16);
                    }
                    path.extend_from_slice(h);
                }
                let global = match parent {
                    Some(p) => blocks[p].global,
                    None => matches!(outer, Some(Opened::Global)) || (outer.is_none() && top_level_global),
                };
                blocks.push(NamespaceBlock { path, start_line: keyword.0, start_column: keyword.1, end_line: line, end_column: column, global });
                open.push(Opened::Block(blocks.len() - 1));
            } else {
                open.push(Opened::Other);
            }
            names = None;
            declare = 0;
            ambient_module = false;
            after_dot = false;
            return;
        }
        if kind == Kind::Punct && eqs(text, "}") {
            if let Some(Opened::Block(b)) = open.pop() {
                blocks[b].end_line = line;
                blocks[b].end_column = column;
            }
            names = None;
            declare = 0;
            ambient_module = false;
            after_dot = false;
            return;
        }
        ambient_module = names.as_ref().is_some_and(|n| n.is_empty()) && expect_name && kind == Kind::Str;
        if let Some(n) = names.as_mut() {
            if expect_name && kind == Kind::Word {
                n.push(text.to_vec());
                expect_name = false;
                return;
            }
            if !expect_name && kind == Kind::Punct && eqs(text, ".") {
                expect_name = true;
                return;
            }
            names = None;
        }
        if kind == Kind::Word {
            if (eqs(text, "namespace") || eqs(text, "module")) && !after_dot {
                names = Some(Vec::new());
                expect_name = true;
                keyword = (line, column);
            }
            declare = if eqs(text, "declare") { 1 } else if declare == 1 && eqs(text, "global") { 2 } else { 0 };
            after_dot = false;
            return;
        }
        declare = 0;
        after_dot = kind == Kind::Punct && eqs(text, ".");
    });
    blocks
}

/// A block of the repository's, in the file that holds it.
#[derive(Clone, Debug)]
pub struct AmbientModule {
    pub block: AmbientModuleBlock,
    pub file: String,
    pub script: bool,
    pub test: bool,
}

/// What a package.json says of its package.
pub struct PackageManifest {
    pub name: Option<U>,
    pub dependencies: std::collections::HashSet<U>,
}

pub struct Scanned {
    pub by_file: Vec<(String, Vec<Rc<AmbientModule>>)>,
    /// Where each file sits in `by_file` (the reference's `Map` lookup by file, in the rest of the import resolver).
    pub file_at: HashMap<String, usize>,
    pub by_specifier: HashMap<U, Vec<Rc<AmbientModule>>>,
}

/// `Memo` of ambient-modules.ts: what `resolveViaImport` reaches of it.
#[derive(Default)]
pub struct Memo {
    pub scanned: RefCell<Option<Rc<Scanned>>>,
    pub members: RefCell<HashMap<String, Rc<HashMap<String, Vec<Rc<Node>>>>>>,
    pub declarations: RefCell<HashMap<String, Rc<Vec<Rc<AmbientModule>>>>>,
    pub namespaces: RefCell<HashMap<String, Rc<Vec<NamespaceBlock>>>>,
    pub manifests: RefCell<HashMap<String, Option<Rc<PackageManifest>>>>,
    /// `otherBlocks`: the `declare module` blocks of a TypeScript file that is no
    /// declaration file, read the first time `isInModuleBlock` asks of it, in the rest of the import resolver.
    pub other_blocks: RefCell<HashMap<String, Rc<Vec<AmbientModuleBlock>>>>,
}

impl Memo {
    /// Entries (test support: the memo's size).
    pub fn entries(&self) -> usize {
        self.scanned.borrow().as_ref().map_or(0, |s| s.by_file.len())
            + self.members.borrow().len()
            + self.declarations.borrow().len()
            + self.namespaces.borrow().len()
            + self.manifests.borrow().len()
            + self.other_blocks.borrow().len()
    }
}

/// `/\b<word>\s+…/`-shaped tests: whether `word` occurs with `\b` before it and `after` holds at its end.
fn word_then(text: &[u16], word: &str, after: impl Fn(&[u16], usize) -> bool) -> bool {
    let w = u(word);
    let mut from = 0;
    while let Some(k) = crate::jsstring::index_of(text, &w, from as f64) {
        if (k == 0 || !is_word(text[k - 1])) && after(text, k + w.len()) {
            return true;
        }
        from = k + 1;
    }
    false
}

fn skip_spaces(text: &[u16], mut i: usize) -> usize {
    while i < text.len() && is_space(text[i]) {
        i += 1;
    }
    i
}

/// `/\b(?:namespace|module)\s+[A-Za-z_$]/.test(source)`. `\b` before an ASCII letter: the unit before is no `\w`.
///
/// In time proportional to the text: two forward passes of `index_of` (one a
/// word), each occurrence reading only the white space after it, which no
/// other occurrence of that word reads.
pub fn names_a_namespace(text: &[u16]) -> bool {
    let after = |t: &[u16], i: usize| {
        let j = skip_spaces(t, i);
        j > i && j < t.len() && (crate::jstext::is_ascii_letter(t[j]) || t[j] == b'_' as u16 || t[j] == b'$' as u16)
    };
    word_then(text, "namespace", after) || word_then(text, "module", after)
}

/// `/\bdeclare\s+module\s*['"]/.test(source)`.
///
/// In time proportional to the text: one forward pass of `index_of`, each
/// `declare` reading the white space after it, `module`, and the white space
/// after that; a run read for one `declare` holds no other.
pub fn declares_a_module(text: &[u16]) -> bool {
    word_then(text, "declare", |t, i| {
        let j = skip_spaces(t, i);
        if j == i || !crate::jstext::starts_with_ascii(t, j, b"module") {
            return false;
        }
        let k = skip_spaces(t, j + 6);
        k < t.len() && (t[k] == b'\'' as u16 || t[k] == b'"' as u16)
    })
}

/// `namespaceBlocks(file, context)`.
pub fn namespace_blocks(memo: &Memo, ctx: &dyn Context, file: &str) -> Rc<Vec<NamespaceBlock>> {
    if let Some(hit) = memo.namespaces.borrow().get(file) {
        return hit.clone();
    }
    let source = ctx.read_file(file);
    let blocks = match source {
        Some(s) if !s.is_empty() && names_a_namespace(&s) => scan_namespace_blocks(&s, is_declaration_file(file)),
        _ => Vec::new(),
    };
    let blocks = Rc::new(blocks);
    memo.namespaces.borrow_mut().insert(file.to_string(), blocks.clone());
    blocks
}

/// `scanned(context)`: the blocks of the project's declaration files.
pub(crate) fn scanned(memo: &Memo, ctx: &dyn Context, env: &PathEnv) -> X<Rc<Scanned>> {
    if let Some(s) = memo.scanned.borrow().as_ref() {
        return Ok(s.clone());
    }
    let mut files: Vec<String> = ctx.get_all_files().to_vec();
    crate::jsstring::sort_strings(&mut files);
    let mut by_file: Vec<(String, Vec<Rc<AmbientModule>>)> = Vec::new();
    let mut by_specifier: HashMap<U, Vec<Rc<AmbientModule>>> = HashMap::new();
    for file in files {
        if !is_declaration_file(&file) {
            continue;
        }
        if ctx.has(Member::FileContains) && ctx.file_contains(&file, "declare") == Some(false) {
            continue;
        }
        let Some(source) = ctx.read_file(&file) else { continue };
        if source.is_empty() || !declares_a_module(&source) {
            continue;
        }
        let scan = scan_ambient_modules(&source);
        let test = is_test_file(env, &file).ok_or("isTestFile is not exact here")?;
        let modules: Vec<Rc<AmbientModule>> =
            scan.blocks.into_iter().map(|block| Rc::new(AmbientModule { block, file: file.clone(), script: scan.script, test })).collect();
        if modules.is_empty() {
            continue;
        }
        for m in &modules {
            if m.block.pattern {
                continue;
            }
            by_specifier.entry(m.block.specifier.clone()).or_default().push(m.clone());
        }
        by_file.push((file, modules));
    }
    let file_at = by_file.iter().enumerate().map(|(i, (f, _))| (f.clone(), i)).collect();
    let s = Rc::new(Scanned { by_file, file_at, by_specifier });
    *memo.scanned.borrow_mut() = Some(s.clone());
    Ok(s)
}

const DECLARATION_KINDS: [&str; 8] = ["function", "class", "interface", "type_alias", "enum", "constant", "variable", "component"];

/// `inBlock(node, block)` on starts and ends.
pub fn in_block(start_line: f64, start_column: f64, b_start_line: f64, b_start_column: f64, b_end_line: f64, b_end_column: f64) -> bool {
    let after_start = start_line > b_start_line || (start_line == b_start_line && start_column >= b_start_column);
    let before_end = start_line < b_end_line || (start_line == b_end_line && start_column <= b_end_column);
    after_start && before_end
}

pub fn node_in_namespace(n: &Node, b: &NamespaceBlock) -> bool {
    in_block(n.start_line as f64, n.start_column as f64, b.start_line, b.start_column, b.end_line, b.end_column)
}

fn node_in_module(n: &Node, b: &AmbientModuleBlock) -> bool {
    in_block(n.start_line as f64, n.start_column as f64, b.start_line, b.start_column, b.end_line, b.end_column)
}

fn is_block_level(n: &Node) -> bool {
    DECLARATION_KINDS.contains(&n.kind) && n.qualified_name == n.name
}

/// `blockMembers(mod, context)`.
fn block_members(memo: &Memo, ctx: &dyn Context, m: &AmbientModule) -> Rc<HashMap<String, Vec<Rc<Node>>>> {
    let key = format!("{}\0{}\0{}", m.file, crate::jsstring::number_to_string(m.block.start_line), crate::jsstring::number_to_string(m.block.start_column));
    if let Some(hit) = memo.members.borrow().get(&key) {
        return hit.clone();
    }
    let mut nodes: Vec<Rc<Node>> = ctx.get_nodes_in_file(&m.file).iter().filter(|n| is_block_level(n) && node_in_module(n, &m.block)).cloned().collect();
    nodes.sort_by(|a, b| a.start_line.cmp(&b.start_line).then(a.start_column.cmp(&b.start_column)));
    let mut members: HashMap<String, Vec<Rc<Node>>> = HashMap::new();
    for n in nodes {
        members.entry(n.name.clone()).or_default().push(n);
    }
    let members = Rc::new(members);
    memo.members.borrow_mut().insert(key, members.clone());
    members
}

fn dir_of(file: &str) -> &str {
    &file[..file.rfind('/').unwrap_or(0)]
}

/// `parseManifest(text)`.
fn parse_manifest(text: Option<&[u16]>) -> Option<PackageManifest> {
    use crate::jsjson::Value;
    let text = text?;
    if text.is_empty() {
        return None;
    }
    let json = crate::jsjson::parse(text).ok()?;
    // `!json || typeof json !== 'object'`: null, false, 0, "" and the other primitives.
    if !matches!(json, Value::Obj(_) | Value::Arr(_)) {
        return None;
    }
    let name = match json.get("name") {
        Some(Value::Str(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    };
    let mut dependencies = std::collections::HashSet::new();
    for field in ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] {
        // `Object.keys((json[field] ?? {}) as object)`: an object's keys, an
        // array's or a string's indexes, nothing for a number or a boolean.
        match json.get(field) {
            Some(Value::Obj(pairs)) => {
                for (k, _) in pairs {
                    dependencies.insert(k.clone());
                }
            }
            Some(Value::Arr(items)) => {
                for i in 0..items.len() {
                    dependencies.insert(u(&i.to_string()));
                }
            }
            Some(Value::Str(s)) => {
                for i in 0..s.len() {
                    dependencies.insert(u(&i.to_string()));
                }
            }
            _ => {}
        }
    }
    (name.is_some() || !dependencies.is_empty()).then_some(PackageManifest { name, dependencies })
}

/// `packageManifest(dir, context)`.
fn package_manifest(memo: &Memo, ctx: &dyn Context, dir: &str) -> Option<Rc<PackageManifest>> {
    if let Some(hit) = memo.manifests.borrow().get(dir) {
        return hit.clone();
    }
    let path = if dir.is_empty() { "package.json".to_string() } else { format!("{dir}/package.json") };
    let text = ctx.read_file(&path);
    let m = parse_manifest(text.as_deref().map(|t| &t[..])).map(Rc::new);
    memo.manifests.borrow_mut().insert(dir.to_string(), m.clone());
    m
}

/// `packageFolder(dir, context)` (the recursion as a loop).
fn package_folder(memo: &Memo, ctx: &dyn Context, dir: &str) -> String {
    let mut d = dir.to_string();
    loop {
        if d.is_empty() || package_manifest(memo, ctx, &d).is_some() {
            return d;
        }
        d = dir_of(&d).to_string();
    }
}

/// `reachesProgram(file, test, fromFile, fromTest, context)`.
pub(crate) fn reaches_program(memo: &Memo, ctx: &dyn Context, file: &str, test: bool, from_file: &str, from_test: bool) -> bool {
    if test && !from_test {
        return false;
    }
    let folder = package_folder(memo, ctx, dir_of(file));
    if folder.is_empty() || from_file.starts_with(&format!("{folder}/")) {
        return true;
    }
    if test {
        return false;
    }
    let name = package_manifest(memo, ctx, &folder).and_then(|m| m.name.clone());
    match name {
        Some(name) => {
            let from_folder = package_folder(memo, ctx, dir_of(from_file));
            package_manifest(memo, ctx, &from_folder).is_some_and(|m| m.dependencies.contains(&name))
        }
        None => false,
    }
}

/// `declarationsFor(specifier, fromFile, context)`.
fn declarations_for(memo: &Memo, ctx: &dyn Context, env: &PathEnv, specifier: &str, from_file: &str) -> X<Rc<Vec<Rc<AmbientModule>>>> {
    let s = scanned(memo, ctx, env)?;
    let Some(all) = s.by_specifier.get(&u(specifier)) else { return Ok(Rc::new(Vec::new())) };
    let key = format!("{specifier}\0{from_file}");
    if let Some(hit) = memo.declarations.borrow().get(&key) {
        return Ok(hit.clone());
    }
    let from_test = is_test_file(env, from_file).ok_or("isTestFile is not exact here")?;
    // `fromFile.slice(0, fromFile.lastIndexOf('/') + 1)`
    let dir = &from_file[..from_file.rfind('/').map_or(0, |k| k + 1)];
    let usable: Vec<Rc<AmbientModule>> = all.iter().filter(|m| m.script && reaches_program(memo, ctx, &m.file, m.test, from_file, from_test)).cloned().collect();
    let from: Vec<&str> = dir.split('/').collect();
    let shared = |file: &str| -> usize {
        let parts: Vec<&str> = file.split('/').collect();
        let mut k = 0;
        while k + 1 < from.len() && k + 1 < parts.len() && from[k] == parts[k] {
            k += 1;
        }
        k
    };
    let ordered: Vec<Rc<AmbientModule>> = if usable.len() < 2 {
        usable
    } else {
        let mut keyed: Vec<(Rc<AmbientModule>, usize, usize)> = usable.into_iter().enumerate().map(|(i, m)| {
            let near = shared(&m.file);
            (m, i, near)
        }).collect();
        keyed.sort_by(|a, b| (a.0.test as i32 - b.0.test as i32).cmp(&0).then((b.2 as i64 - a.2 as i64).cmp(&0)).then(a.1.cmp(&b.1)));
        keyed.into_iter().map(|x| x.0).collect()
    };
    let ordered = Rc::new(ordered);
    memo.declarations.borrow_mut().insert(key, ordered.clone());
    Ok(ordered)
}

/// `kindRank(refKind, kind)`.
fn kind_rank(ref_kind: &str, kind: &str) -> i32 {
    let callable = matches!(kind, "function" | "class" | "constant" | "variable" | "component");
    let ty = matches!(kind, "interface" | "class" | "type_alias" | "enum");
    match ref_kind {
        "calls" | "function_ref" => (!callable) as i32,
        "instantiates" => {
            if kind == "class" {
                0
            } else if callable {
                1
            } else {
                2
            }
        }
        "extends" | "implements" => !(kind == "class" || kind == "interface") as i32,
        "references" => (!ty) as i32,
        _ => 0,
    }
}

/// What an import asks a module for (`want`).
#[derive(Clone, Debug, PartialEq)]
pub struct Want {
    pub is_default: bool,
    pub is_namespace: bool,
    pub exported_name: String,
    pub member_name: Option<String>,
}

/// `findAmbientModuleExport(specifier, want, ref, context)`.
pub fn find_ambient_module_export(memo: &Memo, ctx: &dyn Context, env: &PathEnv, specifier: &str, want: &Want, r: &Ref) -> X<Option<Rc<Node>>> {
    if want.is_namespace && want.member_name.as_ref().is_none_or(|m| m.is_empty() || m.contains('.')) {
        return Ok(None);
    }
    for m in declarations_for(memo, ctx, env, specifier, &r.file_path)?.iter() {
        let members = block_members(memo, ctx, m);
        let by_units = |name: &[u16]| -> Option<&Vec<Rc<Node>>> { String::from_utf16(name).ok().and_then(|s| members.get(&s)) };
        let found: Option<Vec<Rc<Node>>> = if want.is_default {
            m.block.default_name.as_ref().and_then(|d| by_units(d)).cloned()
        } else {
            let name = if want.is_namespace { want.member_name.clone().unwrap() } else { want.exported_name.clone() };
            match m.block.alias(&u(&name)) {
                Some(local) => by_units(local).cloned(),
                None => members.get(&name).map(|l| l.iter().filter(|n| n.is_exported == Some(true)).cloned().collect()),
            }
        };
        if let Some(found) = found {
            if !found.is_empty() {
                let mut sorted = found.clone();
                sorted.sort_by_key(|n| kind_rank(&r.reference_kind, n.kind));
                return Ok(Some(sorted[0].clone()));
            }
        }
    }
    Ok(None)
}

/// `findAmbientModuleFile(specifier, fromFile, context)`.
pub fn find_ambient_module_file(memo: &Memo, ctx: &dyn Context, env: &PathEnv, specifier: &str, from_file: &str) -> X<Option<Rc<Node>>> {
    let list = declarations_for(memo, ctx, env, specifier, from_file)?;
    let Some(m) = list.first() else { return Ok(None) };
    if m.file == from_file {
        return Ok(None);
    }
    Ok(ctx.get_nodes_in_file(&m.file).iter().find(|n| n.kind == "file").cloned())
}

/// `declaringFileAnswers(declaringFile, fromFile, context)`, in the rest of the import resolver.
pub fn declaring_file_answers(memo: &Memo, ctx: &dyn Context, env: &PathEnv, declaring_file: &str, from_file: &str) -> X<bool> {
    let test = |f: &str| is_test_file(env, f).ok_or_else(|| "isTestFile is not exact here".to_string());
    let (t, from_test) = (test(declaring_file)?, test(from_file)?);
    Ok(reaches_program(memo, ctx, declaring_file, t, from_file, from_test))
}

/// `isInModuleBlock(file, line, column, specifier, context)`, in the rest of the import resolver: a
/// declaration file's blocks are the scanned ones; another TypeScript file's
/// are read the first time one is asked about (`otherBlocks`).
pub fn is_in_module_block(memo: &Memo, ctx: &dyn Context, env: &PathEnv, file: &str, line: f64, column: f64, specifier: &str) -> X<bool> {
    let s = scanned(memo, ctx, env)?;
    let spec = u(specifier);
    let inside = |b: &AmbientModuleBlock| b.specifier == spec && in_block(line, column, b.start_line, b.start_column, b.end_line, b.end_column);
    if let Some(&i) = s.file_at.get(file) {
        return Ok(s.by_file[i].1.iter().any(|m| inside(&m.block)));
    }
    if is_declaration_file(file) {
        return Ok(false);
    }
    let hit = memo.other_blocks.borrow().get(file).cloned();
    let blocks = match hit {
        Some(b) => b,
        None => {
            let source = ctx.read_file(file);
            let blocks = match source {
                Some(t) if !t.is_empty() && declares_a_module(&t) => scan_ambient_modules(&t).blocks,
                _ => Vec::new(),
            };
            let blocks = Rc::new(blocks);
            memo.other_blocks.borrow_mut().insert(file.to_string(), blocks.clone());
            blocks
        }
    };
    Ok(blocks.iter().any(inside))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(x: &str) -> String {
        x.to_string()
    }

    #[test]
    fn module_blocks_and_their_exports() {
        let src = u("declare module 'mammoth' {\n  export default Foo;\n  export { a as b, c };\n  export function f(): void;\n}\ndeclare module '*.svg';\n");
        let scan = scan_ambient_modules(&src);
        assert!(scan.script);
        assert_eq!(scan.blocks.len(), 1);
        let b = &scan.blocks[0];
        assert_eq!(String::from_utf16(&b.specifier).unwrap(), s("mammoth"));
        assert_eq!(b.default_name.as_deref().map(|d| String::from_utf16(d).unwrap()), Some(s("Foo")));
        assert_eq!(b.alias(&u("b")).map(|d| String::from_utf16(d).unwrap()), Some(s("a")));
        assert_eq!(b.alias(&u("c")).map(|d| String::from_utf16(d).unwrap()), Some(s("c")));
        assert_eq!((b.start_line, b.start_column, b.end_line, b.end_column), (1.0, 0.0, 5.0, 0.0));
        assert!(!scan_ambient_modules(&u("import x from 'y';\ndeclare module 'a' {}")).script);
        assert!(scan_ambient_modules(&u("import x = N.y;\n")).script);
        assert!(!scan_ambient_modules(&u("import x = require('y');\n")).script);
    }

    #[test]
    fn namespace_blocks_nest() {
        let src = u("namespace A.B {\n  namespace C { }\n}\ndeclare global { namespace G { } }\nclass K { }\n");
        let blocks = scan_namespace_blocks(&src, false);
        let paths: Vec<String> = blocks.iter().map(|b| String::from_utf16(&b.path).unwrap()).collect();
        assert_eq!(paths, vec![s("A.B"), s("A.B.C"), s("G")]);
        assert!(blocks[2].global && !blocks[0].global);
        assert!(names_a_namespace(&u("x namespace  Foo")));
        assert!(!names_a_namespace(&u("xnamespace Foo")));
        assert!(declares_a_module(&u("declare module\n'x'")));
        assert!(!declares_a_module(&u("declaremodule 'x'")));
    }

    #[test]
    fn declaration_files() {
        for (f, want) in [("a.d.ts", true), ("a.D.TS", true), ("a.d.mts", true), ("a.d.cts", true), ("a.ts", false), ("a.d.xts", false), ("d.ts", false), (".d.ts", true)] {
            assert_eq!(is_declaration_file(f), want, "{f}");
        }
    }

    #[test]
    fn manifests_read_as_the_reference() {
        let m = parse_manifest(Some(&u(r#"{"name":"a","dependencies":"xy"}"#))).unwrap();
        assert!(m.dependencies.contains(&u("0")) && m.dependencies.contains(&u("1")));
        assert!(parse_manifest(Some(&u(r#"{"type":"module"}"#))).is_none());
        assert!(parse_manifest(Some(&u("[1]"))).is_none());
        assert!(parse_manifest(Some(&u("0"))).is_none());
        assert!(parse_manifest(Some(&u("{"))).is_none());
    }
}
