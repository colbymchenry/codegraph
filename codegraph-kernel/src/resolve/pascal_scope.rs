//! `src/resolution/pascal-scope.ts`, statement for statement: how a Pascal or
//! Delphi name finds its routine. The entry points (each routed by the
//! reference's name): `isPascalParenlessRef`, `matchPascalParenlessRef`,
//! `isPascalSystemCall`, `matchPascalSystemCall`, `isPascalInheritedCall`,
//! `matchPascalInheritedCall`, `matchPascalNestedCall`,
//! `matchPascalHelperCall`, and `gatePascalCall` (in the gate form,
//! `pascal_steps::gate_outcome`). The scope rules (classes, ancestors,
//! helpers, units, includes, `uses`) are here; `with` statements, a routine's
//! locals and what a written type names are `pascal_with.rs`; the patterns and
//! the readers of a text are `pascal_text.rs`.
//!
//! **What it reads.** Every lookup goes through the context it was handed, the
//! members the reference asks with the arguments it asks them with:
//! `getNodeById`, `getNodesByQualifiedName`, `getNodesInFile`,
//! `getNodesByKind`, `iterateNodesByKind`, `getNodeNamesOfKinds`,
//! `getAllFiles`, `getNodesByName`, `getNodesByLowerName`, `getFileLines`
//! (else `readFile` split at `/\r?\n/`). Not always in the reference's order
//! or as often: `helperMemberNames` reads the whole class iteration, then one
//! `getNodesInFile` a file (the reference one a helper, as it iterates);
//! `nodes_of_kind_streamed` takes a whole iteration before reading it; a
//! file's lines are asked once a run; the indexes of `pascal_fast.rs` ask
//! when they are built. Each member is a read of the index, so neither
//! order nor count changes an answer. Outside the module it reaches the name matcher's
//! `declaredSupertypes`, whose Pascal branch alone is reachable (every class
//! handed to it here is a Pascal node: each comes from `pascalNamed`, a
//! Pascal-filtered qualified-name lookup, or a Pascal helper), ported below
//! (`declared_supertypes`; a class of another language defers), and
//! `PASCAL_SYSTEM_NAMES`, read from the kernel's own table (`pascal.rs`).
//!
//! **`rememberNode`** (ten places) hands the resolver a node it found: the
//! resolver puts the very object in its node cache (`nodeByIdCache`) when
//! that holds none of its id, so a later `getNodeById` of the id answers that
//! object. The port returns each call as an effect, in the reference's order
//! (`Member::RememberNode`, the node as `{"$node":[handle,index],"id":…}`):
//! the route performs them when the kernel answers, and check mode compares
//! them with the reference's own calls, in order. Within one call the
//! reference reads `getNodeById` of a node it has just remembered
//! (`pascalOverloadFor` after a helper's or a `with` subject's member): the
//! port reads it before the effect is made, which answers the same node
//! (every node the context hands out is a row of the index); a context that
//! answers none for an id remembered earlier in the run defers the call.
//!
//! **Memos** ([`PascalMemos`]): the reference's per-context `MEMOS`, dropped
//! by `clearPascalScopeMemos` in the resolver's `clearCaches`, and the name
//! matcher's `DECLARED_SUPERS` (dropped in the same block). Kept per session
//! and view as the reference keeps one per context object, dropped with it
//! (`dropKernelPascalMemos`, `releaseKernelViews`), never by the epoch. Two
//! of them are history, an answer that depends on which reference filled
//! them first (`subjectTypes`, keyed without the reference's line, routine
//! and class; `nestedInScope`, keyed without its line and, from a routine
//! node, its file; and the port's `OuterMember`, built on `subjectTypes`):
//! the port keeps them exactly as the reference does, so while every call of
//! a view is the kernel's (or, in check mode, both engines') the two hold the
//! same history. A run that defers takes out what it put in (the journal),
//! and the reference answers that call, so from there the two histories part.
//! So the first call of a view that does not end in a kernel answer hands the
//! view over (`handOverPascal` in kernel-route.ts, `history_json` and
//! `handed_over` here): with the route on, the view's history entries go to
//! the reference's memos of the same context object before it answers; in
//! either mode the view is marked, and every later Pascal call of it defers
//! (`HANDED_OVER`), so the reference, which holds the whole history, answers
//! all of them and check mode compares nothing against a history that lost a
//! run.
//!
//! **Quirks kept** (each beside its statement): see the module comments of
//! the three files and docs/design/kernel-resolution.md.

use super::context::{Context, Lines, Member};
use super::json::Json;
use super::node::{Node, Nodes};
use super::outcome::{Outcome, Ref, Resolved};
use super::pascal_text::{self as pt, Header, Lit};
use crate::resolve::js::{self, units};
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

/// `Err`: the call is not exact here (the route defers it to the reference).
pub type X<T> = Result<T, String>;

pub const CLASS_KINDS: [&str; 3] = ["class", "struct", "interface"];
pub const UNIT_KINDS: [&str; 9] = ["function", "variable", "constant", "class", "struct", "interface", "enum", "type_alias", "enum_member"];
pub const MEMBER_KINDS: [&str; 5] = ["method", "field", "property", "constant", "variable"];
pub const DATA_KINDS: [&str; 5] = ["field", "property", "variable", "constant", "enum_member"];
pub const RTL_PROCEDURAL_TYPES: [&str; 7] =
    ["tproc", "tfunc", "tpredicate", "tcomparison", "tthreadprocedure", "tlistsortcompare", "tstringlistsortcompare"];
pub const MAX_HIERARCHY_DEPTH: usize = 8;
pub const MAX_ALIAS_WALK: usize = 1000;
pub const IMPLICIT_ROOTS: [&str; 5] = ["tobject", "tinterfacedobject", "iinterface", "iunknown", "idispatch"];
pub const SYSTEM_VALUE_TYPES: [&str; 48] = [
    "boolean", "bytebool", "wordbool", "longbool", "integer", "cardinal", "shortint", "smallint", "longint", "longword", "int8",
    "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64", "byte", "word", "dword", "nativeint", "nativeuint", "single",
    "double", "extended", "real", "currency", "comp", "char", "ansichar", "widechar", "string", "ansistring", "widestring",
    "unicodestring", "shortstring", "rawbytestring", "utf8string", "pchar", "pansichar", "pwidechar", "pointer", "variant",
    "olevariant", "tdatetime", "tdate", "ttime",
];

pub fn is_class_kind(k: &str) -> bool {
    CLASS_KINDS.contains(&k)
}
pub fn is_data_kind(k: &str) -> bool {
    DATA_KINDS.contains(&k)
}
pub fn is_member_kind(k: &str) -> bool {
    MEMBER_KINDS.contains(&k)
}
pub fn is_routine(n: &Node) -> bool {
    n.kind == "method" || n.kind == "function"
}

/// What a scope lookup found (`Found`).
#[derive(Clone, Debug)]
pub struct Found {
    pub node: Rc<Node>,
    pub resolved_by: &'static str,
    pub confidence: f64,
}

/// A file's `with` statements and its lines' starts (`withOutlineOf`).
pub struct WithOutline {
    pub statements: Vec<WithStatement>,
    pub line_starts: Vec<f64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct WithStatement {
    pub subjects: Vec<Vec<u16>>,
    pub start: usize,
    pub end: usize,
    pub parent: i64,
}

/// `outlineOf(file)`.
pub struct Outline {
    pub classes: Vec<Rc<Node>>,
    pub imports: Vec<Rc<Node>>,
    pub routine_column: f64,
}

/// `projectFiles(context)`.
pub struct ProjectFiles {
    pub by_name: HashMap<String, Vec<String>>,
    pub pascal: Vec<String>,
}

/// `helpersByType(context)`: a `Map` by the helped class's id, in insertion order.
#[derive(Default)]
pub struct HelpersByType {
    pub order: Vec<String>,
    pub lists: HashMap<String, Vec<Rc<Node>>>,
}

/// A memo's value.
#[derive(Clone)]
pub enum V {
    Node(Option<Rc<Node>>),
    Nodes(Rc<Vec<Rc<Node>>>),
    Strs(Rc<Vec<String>>),
    Str(Option<String>),
    Bool(bool),
    Found(Option<Found>),
    Headers(Rc<Vec<Header>>),
    Outline(Rc<Outline>),
    Depths(Rc<Vec<f64>>),
    With(Rc<WithOutline>),
    Spans(Rc<Vec<(f64, f64)>>),
    Names(Option<Rc<HashSet<String>>>),
    /// An index of `pascal_fast.rs` (a pure function of what it was built from).
    Any(Rc<dyn std::any::Any>),
}

/// The reference's memos (`Memos` of pascal-scope.ts) by name, and the name
/// matcher's `DECLARED_SUPERS`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum M {
    Named,
    InScope,
    ClassOfRoutine,
    ClassByQn,
    Ancestors,
    InheritedChains,
    UsedFiles,
    ClassByName,
    Includes,
    Includers,
    OwnFiles,
    UnitFileSets,
    UnitFiles,
    Hierarchy,
    MemberTypes,
    Keywords,
    Procedural,
    HeaderClasses,
    Outlines,
    ConditionDepths,
    NestedInScope,
    RoutineNodes,
    RoutineQns,
    WithOutlines,
    SubjectTypes,
    NestedSpans,
    WholeHierarchies,
    HelperMembers,
    InterfaceNames,
    DefaultProperties,
    UsesIncludes,
    DeclaredSupers,
    // The port's own indexes (pascal_fast.rs; none is observable).
    RoutineUpto,
    LineWords,
    SpansIndex,
    Declaring,
    OverloadSets,
    GateOverloads,
    UsedIndex,
    HelperVisible,
    OuterMember,
    UnitDecl,
    AnyNested,
    UsedDecl,
    NearestHelper,
    HelpersSeen,
    ForwardIndex,
    KeptIndex,
    HelpersByFile,
    NamedByFile,
}

/// The memos of one context object (see the module comment).
#[derive(Default)]
pub struct PascalMemos {
    maps: RefCell<HashMap<(M, String), V>>,
    pub routine_names: RefCell<Option<Option<Rc<HashSet<String>>>>>,
    pub units_by_name: RefCell<Option<Rc<HashMap<String, Vec<String>>>>>,
    pub generic_types: RefCell<Option<Rc<HashMap<String, Vec<Rc<Node>>>>>>,
    pub project_files: RefCell<Option<Rc<ProjectFiles>>>,
    pub helpers: RefCell<Option<Rc<HelpersByType>>>,
    pub helper_names: RefCell<Option<Rc<HashSet<String>>>>,
    /// What this run put in: taken out again when the run defers.
    journal: RefCell<Vec<Undo>>,
    /// Test support: how many times a file's own memo was built.
    pub builds: Cell<u32>,
    /// The view's history went to the reference (a call of it deferred): every
    /// later call of the view defers, so the reference, which holds the whole
    /// history of `nestedInScope` and `subjectTypes`, answers all of them.
    pub handed_over: Cell<bool>,
    /// The history was given to the reference (`history_json`, once a view: after
    /// the hand-over the view answers nothing, so its entries never change).
    pub history_exported: Cell<bool>,
}

enum Undo {
    Key(M, String),
    RoutineNames,
    UnitsByName,
    GenericTypes,
    ProjectFiles,
    Helpers,
    HelperNames,
}

/// The reason a call of a view whose history went to the reference defers.
pub const HANDED_OVER: &str = "the view's Pascal history went to the reference (an earlier call deferred)";

impl PascalMemos {
    /// The entries of the two memos that answer from history (a value the first
    /// reference to ask decides): `nestedInScope` and `subjectTypes`, as JSON
    /// `[["nested", key, null | {id, resolvedBy, confidence}], ["subject", key, null | id], …]`.
    pub fn history_json(&self) -> String {
        let mut out: Vec<String> = Vec::new();
        for ((m, key), v) in self.maps.borrow().iter() {
            let k = Json::Str(key.clone()).to_text();
            match (m, v) {
                (M::NestedInScope, V::Found(f)) => out.push(format!(
                    "[\"nested\",{k},{}]",
                    match f {
                        None => "null".to_string(),
                        Some(f) => Json::Obj(vec![
                            ("id".into(), Json::Str(f.node.id.clone())),
                            ("resolvedBy".into(), Json::Str(f.resolved_by.to_string())),
                            ("confidence".into(), Json::Num(f.confidence)),
                        ])
                        .to_text(),
                    }
                )),
                (M::SubjectTypes, V::Node(n)) => out.push(format!("[\"subject\",{k},{}]", n.as_ref().map_or("null".to_string(), |n| Json::Str(n.id.clone()).to_text()))),
                _ => {}
            }
        }
        format!("[{}]", out.join(","))
    }

    pub fn get(&self, m: M, key: &str) -> Option<V> {
        // A lookup by a borrowed key: the map's key is (M, String).
        self.maps.borrow().get(&(m, key.to_string())).cloned()
    }
    pub fn has(&self, m: M, key: &str) -> bool {
        self.maps.borrow().contains_key(&(m, key.to_string()))
    }
    pub fn set(&self, m: M, key: String, v: V) {
        let fresh = self.maps.borrow_mut().insert((m, key.clone()), v).is_none();
        if fresh {
            self.journal.borrow_mut().push(Undo::Key(m, key));
        }
    }
    fn noted(&self, u: Undo) {
        self.journal.borrow_mut().push(u);
    }
    /// `genericTypes` was filled by this run.
    pub fn note_generic_types(&self) {
        self.noted(Undo::GenericTypes);
    }
    /// A run is over and answered: what it put in stays.
    pub fn commit(&self) {
        self.journal.borrow_mut().clear();
    }
    /// A run deferred: what it put in goes.
    pub fn rollback(&self) {
        let undo = std::mem::take(&mut *self.journal.borrow_mut());
        for u in undo.into_iter().rev() {
            match u {
                Undo::Key(m, k) => {
                    self.maps.borrow_mut().remove(&(m, k));
                }
                Undo::RoutineNames => *self.routine_names.borrow_mut() = None,
                Undo::UnitsByName => *self.units_by_name.borrow_mut() = None,
                Undo::GenericTypes => *self.generic_types.borrow_mut() = None,
                Undo::ProjectFiles => *self.project_files.borrow_mut() = None,
                Undo::Helpers => *self.helpers.borrow_mut() = None,
                Undo::HelperNames => *self.helper_names.borrow_mut() = None,
            }
        }
    }
    /// The entries every memo holds (test support).
    pub fn entries(&self) -> usize {
        let one = |b: bool| b as usize;
        self.maps.borrow().len()
            + one(self.routine_names.borrow().is_some())
            + one(self.units_by_name.borrow().is_some())
            + one(self.generic_types.borrow().is_some())
            + one(self.project_files.borrow().is_some())
            + one(self.helpers.borrow().is_some())
            + one(self.helper_names.borrow().is_some())
    }
    /// The keys of one memo (test support), sorted.
    pub fn keys(&self, m: M) -> Vec<String> {
        let mut k: Vec<String> = self.maps.borrow().keys().filter(|(mm, _)| *mm == m).map(|(_, k)| k.clone()).collect();
        k.sort();
        k
    }
}

// Counts of the port's answers by branch (test and proof support: which
// branch a kernel-answered call took), on this thread.
thread_local! {
    static BRANCHES: RefCell<std::collections::BTreeMap<&'static str, u64>> = RefCell::new(Default::default());
}

/// Count one answer of `branch`.
pub fn branch(b: &'static str) {
    BRANCHES.with(|m| *m.borrow_mut().entry(b).or_insert(0) += 1);
}

/// The branch counts since the last call, as JSON (and reset).
pub fn take_branches() -> String {
    BRANCHES.with(|m| {
        let taken = std::mem::take(&mut *m.borrow_mut());
        Json::Obj(taken.into_iter().map(|(k, v)| (k.to_string(), Json::Num(v as f64))).collect()).to_text()
    })
}

/// One call of the port: the context, this view's memos, the reference.
pub struct Cx<'a> {
    pub ctx: &'a dyn Context,
    pub m: &'a PascalMemos,
    pub r: &'a Ref,
    /// Lines split from `readFile` (a context without `getFileLines`), for this run.
    split: RefCell<HashMap<String, Lines>>,
    /// The ids this run remembered (`rememberNode`).
    remembered: RefCell<HashSet<String>>,
    /// Branch tags of this run, counted only when it answers.
    tags: RefCell<Vec<&'static str>>,
    /// The run's argument count (`pascalCallArgumentCount`), once read.
    pub count_memo: Cell<Option<Option<f64>>>,
    /// The `with` subjects being typed in this run (`subjectTypes`' cycle guard).
    pub typing: RefCell<HashSet<String>>,
}

/// `toLowerCase()` of a name (not exact outside ASCII without the running Node's tables).
pub fn lc(s: &str) -> X<String> {
    crate::jsstring::to_lower_str(s).ok_or_else(|| "toLowerCase outside ASCII with no case tables".to_string())
}

/// A string of units the reference reads as a name (a well-formed piece of a reference name).
pub fn st(u: &[u16]) -> String {
    String::from_utf16_lossy(u)
}

/// `qualifiedName.slice(0, Math.max(0, qualifiedName.lastIndexOf('::')))`.
pub fn owner_raw(qn: &str) -> &str {
    match qn.rfind("::") {
        Some(k) => &qn[..k],
        None => "",
    }
}

/// `nearestUnit(files, from)`: fewest folders up and down, then shallowest
/// unit, then first in project order (#3873).
fn nearest_unit(files: &[String], from: &str) -> Option<String> {
    if files.len() <= 1 {
        return files.first().cloned();
    }
    let mut dirs: Vec<_> = from.split('/').collect();
    dirs.pop();
    files.iter().min_by_key(|file| {
        let mut parts: Vec<_> = file.split('/').collect();
        parts.pop();
        let shared = dirs.iter().zip(&parts).take_while(|(a, b)| a == b).count();
        (dirs.len() + parts.len() - 2 * shared, parts.len())
    }).cloned()
}

/// `nearest(files, from)`: the include sharing the longest run of leading path
/// segments with `from`, the first on a tie; null for none.
pub fn nearest(files: &[String], from: &str) -> Option<String> {
    if files.len() <= 1 {
        return files.first().cloned();
    }
    let dirs: Vec<&str> = from.split('/').collect();
    let mut best: Option<&String> = None;
    let mut best_score: i64 = -1;
    for f in files {
        let parts: Vec<&str> = f.split('/').collect();
        let mut score = 0usize;
        while score < parts.len() && score < dirs.len() && parts[score] == dirs[score] {
            score += 1;
        }
        if score as i64 > best_score {
            best = Some(f);
            best_score = score as i64;
        }
    }
    best.cloned()
}

/// `/\.(?:pas|dpr|dpk|lpr|inc)$/i` (PASCAL_SOURCE).
pub fn is_pascal_source(f: &str) -> bool {
    let l = f.to_ascii_lowercase();
    [".pas", ".dpr", ".dpk", ".lpr", ".inc"].iter().any(|e| l.ends_with(e) && f.is_char_boundary(f.len() - 4))
}

/// `/\.inc$/i`.
pub fn is_inc(f: &str) -> bool {
    f.len() >= 4 && f.as_bytes()[f.len() - 4..].eq_ignore_ascii_case(b".inc")
}

/// `/\.pas$/i`.
pub fn is_pas(f: &str) -> bool {
    f.len() >= 4 && f.as_bytes()[f.len() - 4..].eq_ignore_ascii_case(b".pas")
}

/// `name.replace(/\\/g, '/')`, the part after its last `/`, lowercased, with
/// `.inc` added when it holds no `.` (an include directive's file name).
/// `None` for a name with a lone surrogate: no project file's name (a path
/// the file system gave) holds one, so it names none, as in the reference.
pub fn include_file_name(raw: &[u16]) -> X<Option<String>> {
    let s: Vec<u16> = raw.iter().map(|&u| if u == b'\\' as u16 { b'/' as u16 } else { u }).collect();
    let cut = s.iter().rposition(|&u| u == b'/' as u16).map_or(0, |k| k + 1);
    let lower = crate::jsstring::to_lower_case(&s[cut..]).ok_or("toLowerCase outside ASCII with no case tables")?;
    let Ok(mut name) = String::from_utf16(&lower) else { return Ok(None) };
    if !name.contains('.') {
        name.push_str(".inc");
    }
    Ok(Some(name))
}

impl<'a> Cx<'a> {
    pub fn new(ctx: &'a dyn Context, m: &'a PascalMemos, r: &'a Ref) -> Cx<'a> {
        Cx {
            ctx,
            m,
            r,
            split: RefCell::new(HashMap::new()),
            remembered: RefCell::new(HashSet::new()),
            tags: RefCell::new(Vec::new()),
            count_memo: Cell::new(None),
            typing: RefCell::new(HashSet::new()),
        }
    }

    pub fn tag(&self, b: &'static str) {
        self.tags.borrow_mut().push(b);
    }
    /// Count this run's branches (it answered).
    pub fn count_tags(&self) {
        for b in self.tags.borrow().iter() {
            branch(b);
        }
    }

    /// Fail when a host call of the run failed (the run will defer).
    fn ok(&self) -> X<()> {
        if self.ctx.failed() {
            Err("a host call failed".into())
        } else {
            Ok(())
        }
    }

    // ---- the context, as the reference asks it ----

    /// `fileLines(filePath, context)`: `getFileLines?.(f) ?? readFile(f)?.split(/\r?\n/) ?? []`.
    pub fn file_lines(&self, f: &str) -> X<Lines> {
        if let Some(Some(lines)) = self.ctx.get_file_lines(f) {
            self.ok()?;
            return Ok(lines);
        }
        self.ok()?;
        if let Some(l) = self.split.borrow().get(f) {
            return Ok(l.clone());
        }
        let lines: Lines = match self.ctx.read_file(f) {
            Some(text) => {
                let t: &[u16] = &text;
                let mut out = Vec::new();
                let mut start = 0;
                let mut i = 0;
                while i < t.len() {
                    if t[i] == 10 {
                        let end = if i > start && t[i - 1] == 13 { i - 1 } else { i };
                        out.push(t[start..end].to_vec());
                        start = i + 1;
                    }
                    i += 1;
                }
                out.push(t[start..].to_vec());
                Rc::new(out)
            }
            None => Rc::new(Vec::new()),
        };
        self.ok()?;
        self.split.borrow_mut().insert(f.to_string(), lines.clone());
        Ok(lines)
    }

    /// `context.getNodeById?.(id)`: `None` for `undefined` or `null`.
    pub fn node_by_id(&self, id: &str) -> X<Option<Rc<Node>>> {
        let got = self.ctx.get_node_by_id(id);
        self.ok()?;
        match got {
            None => Ok(None),
            Some(Some(n)) => Ok(Some(n)),
            Some(None) => {
                if self.remembered.borrow().contains(id) {
                    // The resolver's cache would answer the node this run remembered.
                    Err("getNodeById answered null for a node this run remembered".into())
                } else {
                    Ok(None)
                }
            }
        }
    }

    /// `context.rememberNode?.(node)`: an effect, in the reference's order.
    pub fn remember(&self, n: &Node) {
        if self.ctx.has(Member::RememberNode) {
            let arg = Json::Obj(vec![
                ("$node".into(), Json::Arr(vec![Json::Num(n.origin.handle as f64), Json::Num(n.origin.index as f64)])),
                ("id".into(), Json::Str(n.id.clone())),
            ]);
            self.ctx.push_effect(Member::RememberNode, &arg.to_text());
            self.remembered.borrow_mut().insert(n.id.clone());
        }
    }

    pub fn by_qn(&self, qn: &str) -> X<Nodes> {
        let v = self.ctx.get_nodes_by_qualified_name(qn);
        self.ok()?;
        Ok(v)
    }
    pub fn in_file(&self, f: &str) -> X<Nodes> {
        let v = self.ctx.get_nodes_in_file(f);
        self.ok()?;
        Ok(v)
    }
    pub fn all_files(&self) -> X<Rc<Vec<String>>> {
        let v = self.ctx.get_all_files();
        self.ok()?;
        Ok(v)
    }
    /// `context.iterateNodesByKind?.(kind) ?? context.getNodesByKind(kind)`, collected.
    pub fn nodes_of_kind_streamed(&self, kind: &str) -> X<Vec<Rc<Node>>> {
        let out: Vec<Rc<Node>> = match self.ctx.iterate_nodes_by_kind(kind) {
            Some(it) => it.collect(),
            None => self.ctx.get_nodes_by_kind(kind).iter().cloned().collect(),
        };
        self.ok()?;
        Ok(out)
    }

    // ---- the memo helpers ----

    fn memo_node(&self, m: M, key: &str) -> Option<Option<Rc<Node>>> {
        match self.m.get(m, key) {
            Some(V::Node(n)) => Some(n),
            _ => None,
        }
    }

    // -----------------------------------------------------------------------
    // Classes, units and declarations
    // -----------------------------------------------------------------------

    /// `routineNames(context)`: every Pascal method's and function's name, lowercased; null without the member.
    pub fn routine_names(&self) -> X<Option<Rc<HashSet<String>>>> {
        if let Some(v) = self.m.routine_names.borrow().as_ref() {
            return Ok(v.clone());
        }
        let names = self.ctx.get_node_names_of_kinds("pascal", &["method", "function"]);
        self.ok()?;
        let v = match names {
            Some(names) => {
                let mut set = HashSet::new();
                for n in names.iter() {
                    set.insert(lc(n)?);
                }
                Some(Rc::new(set))
            }
            None => None,
        };
        *self.m.routine_names.borrow_mut() = Some(v.clone());
        self.m.noted(Undo::RoutineNames);
        Ok(v)
    }

    /// `pascalNamed(lower, context)`: the Pascal nodes a name names, whatever their case.
    pub fn pascal_named(&self, lower: &str) -> X<Rc<Vec<Rc<Node>>>> {
        if let Some(V::Nodes(n)) = self.m.get(M::Named, lower) {
            return Ok(n);
        }
        let all = self.ctx.get_nodes_by_lower_name(lower);
        self.ok()?;
        let nodes: Rc<Vec<Rc<Node>>> = Rc::new(all.iter().filter(|n| n.language == "pascal").cloned().collect());
        self.m.set(M::Named, lower.to_string(), V::Nodes(nodes.clone()));
        Ok(nodes)
    }

    /// `ownerOf(node)`, lowercased.
    pub fn owner_of(&self, n: &Node) -> X<String> {
        lc(owner_raw(&n.qualified_name))
    }

    /// `classByQualifiedName(qualifiedName, filePath, context)`.
    pub fn class_by_qualified_name(&self, qn: &str, file: &str) -> X<Option<Rc<Node>>> {
        let key = format!("{file}|{qn}");
        if let Some(n) = self.memo_node(M::ClassByQn, &key) {
            return Ok(n);
        }
        let exact: Vec<Rc<Node>> = self.by_qn(qn)?.iter().filter(|n| n.language == "pascal" && is_class_kind(n.kind)).cloned().collect();
        let lower = lc(qn)?;
        let mut cls = None;
        for f in self.own_unit_files(file)?.iter() {
            let here: Vec<Rc<Node>> = exact.iter().filter(|n| &n.file_path == f).cloned().collect();
            cls = declaration_of(&here);
            if cls.is_none() {
                let mut named = Vec::new();
                for n in self.outline_of(f)?.classes.iter() {
                    let stripped = pt::strip_angles(&units(&n.qualified_name));
                    if lc(&st(&stripped))? == lower {
                        named.push(n.clone());
                    }
                }
                cls = declaration_of(&named);
            }
            if cls.is_some() {
                break;
            }
        }
        if cls.is_none() {
            cls = declaration_of(&exact);
            if cls.is_none() {
                // `qualifiedName.split('::').pop()`: split left to right (`A:::B` ends `:B`).
                let last = qn.split("::").last().unwrap_or(qn);
                cls = self.class_named(last, file)?;
            }
        }
        self.m.set(M::ClassByQn, key, V::Node(cls.clone()));
        Ok(cls)
    }

    /// `classOfRoutine(routine, context)`.
    pub fn class_of_routine(&self, routine: &Node) -> X<Option<Rc<Node>>> {
        if routine.kind != "method" {
            return Ok(None);
        }
        if let Some(n) = self.memo_node(M::ClassOfRoutine, &routine.id) {
            return Ok(n);
        }
        let owner = owner_raw(&routine.qualified_name);
        let candidates: Vec<Rc<Node>> = if owner.is_empty() {
            Vec::new()
        } else {
            self.by_qn(owner)?.iter().filter(|n| n.language == "pascal" && is_class_kind(n.kind)).cloned().collect()
        };
        let same: Vec<Rc<Node>> = candidates.iter().filter(|n| n.file_path == routine.file_path).cloned().collect();
        let cls = declaration_of(&same).or_else(|| declaration_of(&candidates));
        self.m.set(M::ClassOfRoutine, routine.id.clone(), V::Node(cls.clone()));
        Ok(cls)
    }

    /// `ancestorsOf(cls, context)`: nearest first, at most eight levels.
    pub fn ancestors_of(&self, cls: &Rc<Node>) -> X<Rc<Vec<Rc<Node>>>> {
        if let Some(V::Nodes(n)) = self.m.get(M::Ancestors, &cls.id) {
            return Ok(n);
        }
        let mut order: Vec<Rc<Node>> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut frontier = vec![cls.clone()];
        let mut depth = 0;
        while depth < MAX_HIERARCHY_DEPTH && !frontier.is_empty() {
            let mut next = Vec::new();
            for c in &frontier {
                if seen.contains(&c.id) {
                    continue;
                }
                seen.insert(c.id.clone());
                order.push(c.clone());
                let helper = helper_head(c).is_some();
                for name in self.supertypes_of(c)?.iter() {
                    let sup = if helper { self.visible_class_named(name, &c.file_path)? } else { self.class_named(name, &c.file_path)? };
                    if let Some(s) = sup {
                        next.push(s);
                    }
                }
            }
            frontier = next;
            depth += 1;
        }
        let order = Rc::new(order);
        self.m.set(M::Ancestors, cls.id.clone(), V::Nodes(order.clone()));
        Ok(order)
    }

    /// `visibleClassNamed(typeName, fromFile, context)`.
    pub fn visible_class_named(&self, type_name: &str, from: &str) -> X<Option<Rc<Node>>> {
        let Some(cls) = self.class_named(type_name, from)? else { return Ok(None) };
        if self.own_unit_files(from)?.contains(&cls.file_path) || self.used_index(from)?.contains_key(&cls.file_path) {
            Ok(Some(cls))
        } else {
            Ok(None)
        }
    }

    /// `supertypesOf(cls, context)`.
    pub fn supertypes_of(&self, cls: &Node) -> X<Rc<Vec<String>>> {
        match helper_head(cls) {
            None => self.declared_supertypes(cls),
            Some((parent, helped)) => Ok(Rc::new(match parent {
                Some(p) => vec![p, helped],
                None => vec![helped],
            })),
        }
    }

    /// The name matcher's `declaredSupertypes(cls, context)`, its Pascal branch
    /// (`DECLARED_SUPERS`, by the class's id): the names in the parentheses of
    /// `= class(…)` in the class's first three lines, each the part after the
    /// last cut, where the cuts are the `::`, `.` and `\` the name holds, read
    /// left to right without overlap (a single `:` is no cut, so `A:::B` gives
    /// `:B`, as the reference's split does), `metaclass` and `object` left out.
    pub fn declared_supertypes(&self, cls: &Node) -> X<Rc<Vec<String>>> {
        if let Some(V::Strs(s)) = self.m.get(M::DeclaredSupers, &cls.id) {
            return Ok(s);
        }
        if cls.language != "pascal" {
            return Err("declaredSupertypes of a class that is not Pascal".into());
        }
        let lines = self.file_lines(&cls.file_path)?;
        let (a, b) = js::slice_range(lines.len(), cls.start_line as f64 - 1.0, Some(cls.start_line as f64 + 2.0));
        let mut head: Vec<u16> = Vec::new();
        for (k, l) in lines[a..b].iter().enumerate() {
            if k > 0 {
                head.push(32);
            }
            head.extend_from_slice(l);
        }
        let names = match pt::class_parents(&head) {
            Some((s, e)) if e > s => pt::supertype_names(&head[s..e]),
            _ => Vec::new(),
        };
        let names = Rc::new(names);
        self.m.set(M::DeclaredSupers, cls.id.clone(), V::Strs(names.clone()));
        Ok(names)
    }

    /// `memberOfValue(type, lower, fromFile, context)`.
    pub fn member_of_value(&self, ty: &Rc<Node>, lower: &str, from: &str) -> X<Option<Rc<Node>>> {
        if helper_head(ty).is_some() || self.helpers_by_type()?.order.is_empty() {
            return self.member_in_hierarchy(ty, lower);
        }
        let key = format!("value|{}|{}|{}", ty.id, from, lower);
        if let Some(n) = self.memo_node(M::HelperMembers, &key) {
            return Ok(n);
        }
        let mut found = None;
        for c in self.ancestors_of(ty)?.iter() {
            let helper = self.nearest_helper(c, from)?;
            found = self.helper_chain_member(helper, lower)?;
            if found.is_none() {
                found = self.own_member(c, lower)?;
            }
            if found.is_some() {
                break;
            }
        }
        self.m.set(M::HelperMembers, key, V::Node(found.clone()));
        Ok(found)
    }

    /// `memberOfSelf(cls, lower, fromFile, context)`.
    pub fn member_of_self(&self, cls: &Rc<Node>, lower: &str, from: &str) -> X<Option<Rc<Node>>> {
        if let Some(m) = self.member_in_hierarchy(cls, lower)? {
            return Ok(Some(m));
        }
        if helper_head(cls).is_some() {
            return Ok(None);
        }
        self.helper_member(cls, lower, from)
    }

    /// `helperMember(type, lower, fromFile, context)`.
    pub fn helper_member(&self, ty: &Rc<Node>, lower: &str, from: &str) -> X<Option<Rc<Node>>> {
        if self.helpers_by_type()?.order.is_empty() {
            return Ok(None);
        }
        let key = format!("helper|{}|{}|{}", ty.id, from, lower);
        if let Some(n) = self.memo_node(M::HelperMembers, &key) {
            return Ok(n);
        }
        let mut found = None;
        for c in self.ancestors_of(ty)?.iter() {
            let helper = self.nearest_helper(c, from)?;
            found = self.helper_chain_member(helper, lower)?;
            if found.is_some() {
                break;
            }
        }
        self.m.set(M::HelperMembers, key, V::Node(found.clone()));
        Ok(found)
    }

    /// `nearestHelper(cls, fromFile, context)`: of the helpers for the class
    /// its unit sees, its own unit's, else the one of the unit used last, the
    /// one declared last of them (`sort` by rank then line, both descending:
    /// the first of the greatest, in the list's order).
    pub fn nearest_helper(&self, cls: &Node, from: &str) -> X<Option<Rc<Node>>> {
        // Kept per class and file: the answer reads only the project's helpers and the file's units.
        let key = format!("{}\u{0}{from}", cls.id);
        if let Some(V::Node(n)) = self.m.get(M::NearestHelper, &key) {
            return Ok(n);
        }
        let h = self.nearest_helper_uncached(cls, from)?;
        self.m.set(M::NearestHelper, key, V::Node(h.clone()));
        Ok(h)
    }

    fn nearest_helper_uncached(&self, cls: &Node, from: &str) -> X<Option<Rc<Node>>> {
        let helpers = self.helpers_by_type()?;
        let Some(all) = helpers.lists.get(&cls.id) else { return Ok(None) };
        let own = self.own_unit_files(from)?;
        let used = self.used_unit_files(from)?;
        // The class's helpers in the files the caller sees, when there are fewer
        // of those files than helpers (only a seen file's helper ranks): the
        // same best, taken in the list's order (a tie of rank and line keeps the first).
        let seen_list: Vec<Rc<Node>>;
        let list: &Vec<Rc<Node>> = if own.len() + used.len() < all.len() && !super::pascal_with::FORCE_SLOW.with(|f| f.get()) {
            let by_file = self.helpers_by_file()?;
            let mut files: HashSet<&str> = HashSet::new();
            let mut v = Vec::new();
            for f in own.iter().chain(used.iter()) {
                if files.insert(f.as_str()) {
                    for (id, k, h) in by_file.get(f.as_str()).map(|v| v.as_slice()).unwrap_or(&[]) {
                        if *id == cls.id {
                            v.push((*k, h.clone()));
                        }
                    }
                }
            }
            v.sort_by_key(|(k, _)| *k);
            seen_list = v.into_iter().map(|(_, h)| h).collect();
            &seen_list
        } else {
            all
        };
        let mut first_index: HashMap<&str, usize> = HashMap::new();
        for (i, f) in used.iter().enumerate() {
            first_index.entry(f.as_str()).or_insert(i);
        }
        let rank = |f: &str| -> f64 {
            if own.iter().any(|o| o == f) {
                f64::INFINITY
            } else {
                first_index.get(f).map_or(-1.0, |&i| i as f64)
            }
        };
        let mut best: Option<(f64, u32, &Rc<Node>)> = None;
        for h in list {
            let r = rank(&h.file_path);
            if r < 0.0 {
                continue;
            }
            let better = match best {
                None => true,
                Some((br, bl, _)) => r > br || (r == br && h.start_line > bl),
            };
            if better {
                best = Some((r, h.start_line, h));
            }
        }
        Ok(best.map(|(_, _, h)| h.clone()))
    }

    /// `helperChainMember(helper, lower, context)`.
    pub fn helper_chain_member(&self, helper: Option<Rc<Node>>, lower: &str) -> X<Option<Rc<Node>>> {
        let mut h = helper;
        let mut depth = 0;
        while let Some(cur) = h {
            if depth >= MAX_HIERARCHY_DEPTH {
                break;
            }
            if let Some(m) = self.own_member(&cur, lower)? {
                return Ok(Some(m));
            }
            let parent = helper_head(&cur).and_then(|(p, _)| p);
            h = match parent {
                Some(p) => self.visible_class_named(&p, &cur.file_path)?,
                None => None,
            };
            depth += 1;
        }
        Ok(None)
    }

    /// `ownMember(cls, lower, context)`: a parameterless overload before the others.
    pub fn own_member(&self, cls: &Node, lower: &str) -> X<Option<Rc<Node>>> {
        let owner = lc(&cls.qualified_name)?;
        let mut members = Vec::new();
        // The name's nodes of the class's file alone, in the name's order (no other passes the file test).
        let by_file = self.named_by_file(lower)?;
        for n in by_file.get(&cls.file_path).map(|v| v.as_slice()).unwrap_or(&[]).iter() {
            if is_member_kind(n.kind) && n.file_path == cls.file_path && self.owner_of(n)? == owner {
                members.push(n.clone());
            }
        }
        Ok(members.iter().find(|n| !needs_arguments(n)).or(members.first()).cloned())
    }

    /// `memberInHierarchy(cls, lower, context)`.
    pub fn member_in_hierarchy(&self, cls: &Rc<Node>, lower: &str) -> X<Option<Rc<Node>>> {
        let key = format!("{}|{}", cls.id, lower);
        if let Some(n) = self.memo_node(M::Hierarchy, &key) {
            return Ok(n);
        }
        let mut found = None;
        let candidates: Vec<Rc<Node>> = self.pascal_named(lower)?.iter().filter(|n| is_member_kind(n.kind)).cloned().collect();
        if !candidates.is_empty() {
            let by_file = self.named_by_file(lower)?;
            for c in self.ancestors_of(cls)?.iter() {
                let owner = lc(&c.qualified_name)?;
                let mut members = Vec::new();
                for n in by_file.get(&c.file_path).map(|v| v.as_slice()).unwrap_or(&[]).iter().filter(|n| is_member_kind(n.kind)) {
                    if n.file_path == c.file_path && self.owner_of(n)? == owner {
                        members.push(n.clone());
                    }
                }
                if !members.is_empty() {
                    found = Some(members.iter().find(|n| !needs_arguments(n)).unwrap_or(&members[0]).clone());
                    break;
                }
            }
        }
        self.m.set(M::Hierarchy, key, V::Node(found.clone()));
        Ok(found)
    }

    /// `helperMemberNames(context)`: the routines the project's helpers declare, lowercased.
    pub fn helper_member_names(&self) -> X<Rc<HashSet<String>>> {
        if let Some(v) = self.m.helper_names.borrow().as_ref() {
            return Ok(v.clone());
        }
        let mut names = HashSet::new();
        // The helpers' owners by file: a file's nodes are read once whatever
        // the count of helpers in it (the set is the same).
        let mut owners_by_file: Vec<(String, HashSet<String>)> = Vec::new();
        let mut place: HashMap<String, usize> = HashMap::new();
        for helper in self.nodes_of_kind_streamed("class")? {
            if helper.language != "pascal" || helper_head(&helper).is_none() {
                continue;
            }
            let owner = lc(&helper.qualified_name)?;
            match place.get(&helper.file_path) {
                Some(&k) => {
                    owners_by_file[k].1.insert(owner);
                }
                None => {
                    place.insert(helper.file_path.clone(), owners_by_file.len());
                    owners_by_file.push((helper.file_path.clone(), HashSet::from([owner])));
                }
            }
        }
        for (file, owners) in owners_by_file {
            for n in self.in_file(&file)?.iter() {
                if is_routine(n) && owners.contains(&self.owner_of(n)?) {
                    names.insert(lc(&n.name)?);
                }
            }
        }
        let v = Rc::new(names);
        *self.m.helper_names.borrow_mut() = Some(v.clone());
        self.m.noted(Undo::HelperNames);
        Ok(v)
    }

    /// `helpersByType(context)`: by the id of the class each helps (a class the helper's unit sees).
    pub fn helpers_by_type(&self) -> X<Rc<HelpersByType>> {
        if let Some(v) = self.m.helpers.borrow().as_ref() {
            return Ok(v.clone());
        }
        let mut helpers = HelpersByType::default();
        for n in self.nodes_of_kind_streamed("class")? {
            if n.language != "pascal" {
                continue;
            }
            let Some((_, helped)) = helper_head(&n) else { continue };
            let Some(h) = self.visible_class_named(&helped, &n.file_path)? else { continue };
            match helpers.lists.get_mut(&h.id) {
                Some(list) => list.push(n.clone()),
                None => {
                    helpers.order.push(h.id.clone());
                    helpers.lists.insert(h.id.clone(), vec![n.clone()]);
                }
            }
        }
        let v = Rc::new(helpers);
        *self.m.helpers.borrow_mut() = Some(v.clone());
        self.m.noted(Undo::Helpers);
        Ok(v)
    }

    /// `unitDeclaration(filePath, lower, context, fromFile)`: a unit's top-level declaration of a name.
    pub fn unit_declaration(&self, file: &str, lower: &str, from: &str) -> X<Option<Rc<Node>>> {
        // Kept per unit file, name and calling file: the answer reads only memoized lists (the reference filters the name's nodes for each call).
        let key = format!("{file}\u{0}{lower}\u{0}{from}");
        if let Some(V::Node(n)) = self.m.get(M::UnitDecl, &key) {
            return Ok(n);
        }
        let d = self.unit_declaration_uncached(file, lower, from)?;
        self.m.set(M::UnitDecl, key, V::Node(d.clone()));
        Ok(d)
    }

    fn unit_declaration_uncached(&self, file: &str, lower: &str, from: &str) -> X<Option<Rc<Node>>> {
        let other_unit = from != file && !self.own_unit_files(from)?.iter().any(|f| f == file);
        let mut decls = Vec::new();
        // The name's nodes of this file alone (the reference filters them all; the others are skipped first).
        let by_file = self.named_by_file(lower)?;
        for n in by_file.get(file).map(|v| v.as_slice()).unwrap_or(&[]).iter() {
            if n.file_path != file || !UNIT_KINDS.contains(&n.kind) || !(n.kind == "enum_member" || !n.qualified_name.contains("::")) {
                continue;
            }
            if from != file && n.kind == "function" && n.start_column as f64 > self.unit_routine_column(file)? {
                continue;
            }
            if other_unit && n.kind == "function" && !self.exported_routine(n)? {
                continue;
            }
            decls.push(n.clone());
        }
        Ok(decls.iter().find(|n| !is_routine(n)).or_else(|| decls.iter().find(|n| !needs_arguments(n))).or(decls.first()).cloned())
    }

    /// `exportedRoutine(routine, context)`.
    pub fn exported_routine(&self, routine: &Node) -> X<bool> {
        let unit = self.unit_files_of(&routine.file_path)?[0].clone();
        let names = self.interface_routine_names(&unit)?;
        Ok(match names {
            None => true,
            Some(n) => n.contains(&lc(&routine.name)?),
        })
    }

    /// `interfaceRoutineNames(unitFile, context)`.
    pub fn interface_routine_names(&self, unit: &str) -> X<Option<Rc<HashSet<String>>>> {
        if let Some(V::Names(n)) = self.m.get(M::InterfaceNames, unit) {
            return Ok(n);
        }
        let mut names = HashSet::new();
        let (_, implementation) = self.scan_interface(unit, true, &mut names, 0)?;
        let result = implementation.then(|| Rc::new(names));
        self.m.set(M::InterfaceNames, unit.to_string(), V::Names(result.clone()));
        Ok(result)
    }

    /// `scanInterface(filePath, inInterface, names, context, depth)`: (ends in the interface, starts an implementation).
    pub fn scan_interface(&self, file: &str, mut in_interface: bool, names: &mut HashSet<String>, depth: u32) -> X<(bool, bool)> {
        let text = join_lines(&self.file_lines(file)?);
        let t: &[u16] = &text;
        let mut implementation = false;
        struct Open {
            from: bool,
            any_interface: bool,
            has_else: bool,
        }
        let mut open: Vec<Open> = Vec::new();
        let mut name_due = false;
        let mut i = 0;
        while i < t.len() {
            let c = t[i];
            let end = pt::trivia_end(t, i);
            if end > i {
                if c == b'{' as u16 && t.get(i + 1) == Some(&(b'$' as u16)) {
                    let directive = &t[i..end.min(i + 400)];
                    let word = pt::directive_word(directive).map(|(a, b)| pt::ascii_lower(&directive[a..b]));
                    let word = word.as_deref().map(st);
                    let w = word.as_deref();
                    if matches!(w, Some("if") | Some("ifdef") | Some("ifndef") | Some("ifopt")) {
                        open.push(Open { from: in_interface, any_interface: false, has_else: false });
                    } else if matches!(w, Some("else") | Some("elseif")) && !open.is_empty() {
                        let top = open.last_mut().unwrap();
                        top.any_interface = top.any_interface || in_interface;
                        top.has_else = top.has_else || w == Some("else");
                        in_interface = top.from;
                    } else if matches!(w, Some("endif") | Some("ifend")) && !open.is_empty() {
                        let top = open.last().unwrap();
                        in_interface = top.any_interface || in_interface || (!top.has_else && top.from);
                        open.pop();
                    } else if in_interface && depth < 3 {
                        if let Some((s, e)) = pt::include_at(directive, 0) {
                            let name = include_file_name(&directive[s..e])?;
                            let pf = self.project_files()?;
                            let f = name.and_then(|name| nearest(pf.by_name.get(&name).map(|v| v.as_slice()).unwrap_or(&[]), file));
                            if let Some(f) = f {
                                if f != file {
                                    let (after_in, after_impl) = self.scan_interface(&f, in_interface, names, depth + 1)?;
                                    in_interface = after_in;
                                    implementation = implementation || after_impl;
                                }
                            }
                        }
                    }
                }
                i = end;
                continue;
            }
            if !pt::is_word_start(c) {
                if !(c == 32 || c == 9 || c == 10 || c == 13 || c == b'&' as u16) {
                    name_due = false;
                }
                i += 1;
                continue;
            }
            let j = pt::run(t, i + 1, crate::jstext::is_word);
            let word = st(&pt::ascii_lower(&t[i..j]));
            if name_due {
                names.insert(word);
                name_due = false;
            } else if word == "implementation" {
                in_interface = false;
                implementation = true;
                if open.is_empty() {
                    break;
                }
            } else if in_interface && (word == "procedure" || word == "function") {
                name_due = true;
            }
            i = j;
        }
        Ok((in_interface, implementation))
    }

    /// `unitRoutineColumn(filePath, context)`.
    pub fn unit_routine_column(&self, file: &str) -> X<f64> {
        Ok(self.outline_of(file)?.routine_column)
    }

    /// `outlineOf(filePath, context)`.
    pub fn outline_of(&self, file: &str) -> X<Rc<Outline>> {
        if let Some(V::Outline(o)) = self.m.get(M::Outlines, file) {
            return Ok(o);
        }
        let nodes = self.in_file(file)?;
        let mut routine_column = f64::INFINITY;
        if !nodes.iter().any(|n| n.kind == "module") {
            for n in nodes.iter() {
                if n.kind == "function" && !n.qualified_name.contains("::") {
                    routine_column = js::min(routine_column, n.start_column as f64);
                }
            }
        }
        let classes = nodes.iter().filter(|n| is_class_kind(n.kind)).cloned().collect();
        let mut imports: Vec<Rc<Node>> = nodes.iter().filter(|n| n.kind == "import" && n.language == "pascal").cloned().collect();
        imports.sort_by(|a, b| a.start_line.cmp(&b.start_line).then(a.start_column.cmp(&b.start_column)));
        let o = Rc::new(Outline { classes, imports, routine_column });
        self.m.set(M::Outlines, file.to_string(), V::Outline(o.clone()));
        Ok(o)
    }

    /// `usedUnitFiles(fromFile, context)`: the units a file uses, in `uses` order.
    pub fn used_unit_files(&self, from: &str) -> X<Rc<Vec<String>>> {
        if let Some(V::Strs(s)) = self.m.get(M::UsedFiles, from) {
            return Ok(s);
        }
        let unit = self.unit_files_of(from)?;
        let mut files: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let unit_set: HashSet<&String> = unit.iter().collect();
        for own in unit.iter() {
            let mut add = |name: &str, cx: &Cx| -> X<()> {
                if let Some(f) = cx.unit_file_named(&lc(name)?, own)? {
                    if !unit_set.contains(&f) && !seen.contains(&f) {
                        seen.insert(f.clone());
                        files.push(f);
                    }
                }
                Ok(())
            };
            for name in self.units_included_in_uses(own)?.iter() {
                add(name, self)?;
            }
            for imp in self.outline_of(own)?.imports.iter() {
                add(&imp.name, self)?;
            }
        }
        let files = Rc::new(files);
        self.m.set(M::UsedFiles, from.to_string(), V::Strs(files.clone()));
        Ok(files)
    }

    /// `unitsIncludedInUses(filePath, context)`.
    pub fn units_included_in_uses(&self, file: &str) -> X<Rc<Vec<String>>> {
        if let Some(V::Strs(s)) = self.m.get(M::UsesIncludes, file) {
            return Ok(s);
        }
        let mut names = Vec::new();
        let text = join_lines(&self.file_lines(file)?);
        if pt::has_include(&text) {
            for (a, b) in pt::uses_clauses(&text) {
                let clause = &text[a..b];
                for (s, e) in pt::includes_in(clause) {
                    let name = include_file_name(&clause[s..e])?;
                    let pf = self.project_files()?;
                    let Some(inc) = name.and_then(|name| nearest(pf.by_name.get(&name).map(|v| v.as_slice()).unwrap_or(&[]), file)) else { continue };
                    let listed = pt::S_CLEAN.apply(&join_lines(&self.file_lines(&inc)?));
                    for part in listed.split(|&u| u == b',' as u16) {
                        let p = crate::jstext::trim(part);
                        if pt::is_dotted(p) {
                            names.push(st(p));
                        }
                    }
                }
            }
        }
        let names = Rc::new(names);
        self.m.set(M::UsesIncludes, file.to_string(), V::Strs(names.clone()));
        Ok(names)
    }

    /// `ownUnitDeclaration(fromFile, lower, context)`.
    pub fn own_unit_declaration(&self, from: &str, lower: &str) -> X<Option<Rc<Node>>> {
        for f in self.own_unit_files(from)?.iter() {
            if let Some(d) = self.unit_declaration(f, lower, f)? {
                return Ok(Some(d));
            }
        }
        Ok(None)
    }

    /// `usedUnitFiles(...).reduceRight((hit, file) => hit ?? unitDeclaration(file, lower, context, fromFile), undefined)`.
    pub fn used_unit_declaration(&self, from: &str, lower: &str) -> X<Option<Rc<Node>>> {
        // Kept per calling file and name: the answer reads only memoized lists.
        let key = format!("{from}\u{0}{lower}");
        if let Some(V::Node(n)) = self.m.get(M::UsedDecl, &key) {
            return Ok(n);
        }
        let d = self.used_unit_declaration_uncached(from, lower)?;
        self.m.set(M::UsedDecl, key, V::Node(d.clone()));
        Ok(d)
    }

    fn used_unit_declaration_uncached(&self, from: &str, lower: &str) -> X<Option<Rc<Node>>> {
        // Only a unit that declares a Pascal node of the name can answer (unitDeclaration filters by file).
        for f in self.used_named_files(from, lower)? {
            if let Some(d) = self.unit_declaration(&f, lower, from)? {
                return Ok(Some(d));
            }
        }
        Ok(None)
    }

    /// `ownUnitFiles(filePath, context)`: the file first, then the rest of its unit.
    pub fn own_unit_files(&self, file: &str) -> X<Rc<Vec<String>>> {
        if let Some(V::Strs(s)) = self.m.get(M::OwnFiles, file) {
            return Ok(s);
        }
        let unit = self.unit_files_of(file)?;
        let own = if unit[0] == file {
            unit
        } else {
            let mut v = vec![file.to_string()];
            v.extend(unit.iter().filter(|f| *f != file).cloned());
            Rc::new(v)
        };
        self.m.set(M::OwnFiles, file.to_string(), V::Strs(own.clone()));
        Ok(own)
    }

    /// `unitFilesOf(filePath, context)`: the unit's file, then its include files (at most 32 asked).
    pub fn unit_files_of(&self, file: &str) -> X<Rc<Vec<String>>> {
        if let Some(V::Strs(s)) = self.m.get(M::UnitFileSets, file) {
            return Ok(s);
        }
        let mut root = file.to_string();
        let mut i = 0;
        while i < 3 && is_inc(&root) {
            let up = self.includer_of(&root)?;
            match up {
                Some(u) if u != file => root = u,
                _ => break,
            }
            i += 1;
        }
        let mut files = vec![root];
        let mut set: HashSet<String> = files.iter().cloned().collect();
        let mut k = 0;
        while k < files.len() && files.len() < 32 {
            let incs = self.includes_of(&files[k].clone())?;
            for inc in incs.iter() {
                if !set.contains(inc) {
                    set.insert(inc.clone());
                    files.push(inc.clone());
                }
            }
            k += 1;
        }
        if !set.contains(file) {
            files.push(file.to_string());
        }
        let files = Rc::new(files);
        self.m.set(M::UnitFileSets, file.to_string(), V::Strs(files.clone()));
        Ok(files)
    }

    /// `includesOf(filePath, context)`.
    pub fn includes_of(&self, file: &str) -> X<Rc<Vec<String>>> {
        if let Some(V::Strs(s)) = self.m.get(M::Includes, file) {
            return Ok(s);
        }
        let mut includes: Vec<String> = Vec::new();
        if is_pascal_source(file) {
            for text in self.file_lines(file)?.iter() {
                if !contains2(text, b'{', b'$') || !pt::has_include(text) {
                    continue;
                }
                for (s, e) in pt::includes_in(text) {
                    let name = include_file_name(&text[s..e])?;
                    let pf = self.project_files()?;
                    if let Some(inc) = name.and_then(|name| nearest(pf.by_name.get(&name).map(|v| v.as_slice()).unwrap_or(&[]), file)) {
                        if inc != file && !includes.contains(&inc) {
                            includes.push(inc);
                        }
                    }
                }
            }
        }
        let includes = Rc::new(includes);
        self.m.set(M::Includes, file.to_string(), V::Strs(includes.clone()));
        Ok(includes)
    }

    /// `includerOf(incFile, context)`: of the forty files sharing the most of
    /// its path (the directory first), the first whose includes hold it.
    pub fn includer_of(&self, inc: &str) -> X<Option<String>> {
        if let Some(V::Str(s)) = self.m.get(M::Includers, inc) {
            return Ok(s);
        }
        let incu = units(inc);
        let shared = |f: &str| -> f64 {
            let fu = units(f);
            let mut n = 0usize;
            while n < fu.len() && n < incu.len() && fu[n] == incu[n] {
                n += 1;
            }
            let slash = crate::jsstring::last_index_of(&fu, &[b'/' as u16], n as f64 - 1.0).map_or(-1.0, |k| k as f64);
            slash * 1000.0 + n as f64
        };
        let pf = self.project_files()?;
        let mut candidates: Vec<(f64, &String)> = pf.pascal.iter().filter(|f| *f != inc).map(|f| (shared(f), f)).collect();
        // A stable sort by n, descending.
        candidates.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        let mut includer = None;
        for (_, f) in candidates.into_iter().take(40) {
            if self.includes_of(f)?.iter().any(|i| i == inc) {
                includer = Some(f.clone());
                break;
            }
        }
        self.m.set(M::Includers, inc.to_string(), V::Str(includer.clone()));
        Ok(includer)
    }

    /// `projectFiles(context)`.
    pub fn project_files(&self) -> X<Rc<ProjectFiles>> {
        if let Some(v) = self.m.project_files.borrow().as_ref() {
            return Ok(v.clone());
        }
        let mut by_name: HashMap<String, Vec<String>> = HashMap::new();
        let mut pascal = Vec::new();
        for file in self.all_files()?.iter() {
            let base = &file[file.rfind('/').map_or(0, |k| k + 1)..];
            let base = lc(base)?;
            by_name.entry(base).or_default().push(file.clone());
            if is_pascal_source(file) {
                pascal.push(file.clone());
            }
        }
        let v = Rc::new(ProjectFiles { by_name, pascal });
        *self.m.project_files.borrow_mut() = Some(v.clone());
        self.m.noted(Undo::ProjectFiles);
        Ok(v)
    }

    /// `unitFileNamed(lower, fromFile, context)`.
    pub fn unit_file_named(&self, lower: &str, from: &str) -> X<Option<String>> {
        let key = format!("{from}|{lower}");
        if let Some(V::Str(s)) = self.m.get(M::UnitFiles, &key) {
            return Ok(s);
        }
        let units_by_name = match self.m.units_by_name.borrow().as_ref() {
            Some(u) => Some(u.clone()),
            None => None,
        };
        let units_by_name = match units_by_name {
            Some(u) => u,
            None => {
                let mut by_unit: HashMap<String, Vec<String>> = HashMap::new();
                let mut headed: HashSet<String> = HashSet::new();
                let modules = self.ctx.get_nodes_by_kind("module");
                self.ok()?;
                for n in modules.iter() {
                    if n.language != "pascal" {
                        continue;
                    }
                    by_unit.entry(lc(&n.name)?).or_default().push(n.file_path.clone());
                    headed.insert(n.file_path.clone());
                }
                for file in self.all_files()?.iter() {
                    if headed.contains(file) || !is_pas(file) {
                        continue;
                    }
                    let fu = units(file);
                    let start = fu.iter().rposition(|&u| u == b'/' as u16).map_or(0, |k| k + 1);
                    let (a, b) = js::slice_range(fu.len(), start as f64, Some(-4.0));
                    let name = crate::jsstring::to_lower_case(&fu[a..b]).ok_or("toLowerCase outside ASCII with no case tables")?;
                    by_unit.entry(st(&name)).or_default().push(file.clone());
                }
                let u = Rc::new(by_unit);
                *self.m.units_by_name.borrow_mut() = Some(u.clone());
                self.m.noted(Undo::UnitsByName);
                u
            }
        };
        let file = nearest_unit(units_by_name.get(lower).map(|v| v.as_slice()).unwrap_or(&[]), from);
        self.m.set(M::UnitFiles, key, V::Str(file.clone()));
        Ok(file)
    }

    /// `classNamed(typeName, fromFile, context)`.
    pub fn class_named(&self, type_name: &str, from: &str) -> X<Option<Rc<Node>>> {
        let simple = lc(type_name.rsplit('.').next().unwrap_or(type_name))?;
        let key = format!("{from}|{simple}");
        if let Some(n) = self.memo_node(M::ClassByName, &key) {
            return Ok(n);
        }
        let mut seen: HashSet<String> = HashSet::new();
        seen.insert(key.clone());
        let cls = self.class_through_aliases(&simple, from, &mut seen)?;
        self.m.set(M::ClassByName, key, V::Node(cls.clone()));
        Ok(cls)
    }

    /// `visible(kinds)` of classThroughAliases: in the unit's own files, then
    /// in the unit used last, else the one file that declares the name.
    fn visible_named(&self, named: &[Rc<Node>], from: &str, kinds: &[&str]) -> X<Vec<Rc<Node>>> {
        let candidates: Vec<Rc<Node>> = named.iter().filter(|n| kinds.contains(&n.kind)).cloned().collect();
        if candidates.is_empty() {
            // The reference reads the unit's files here too; they are memos of what the file says.
            self.own_unit_files(from)?;
            self.used_unit_files(from)?;
            return Ok(candidates);
        }
        let mut by_file: HashMap<&str, Vec<Rc<Node>>> = HashMap::new();
        for n in &candidates {
            by_file.entry(n.file_path.as_str()).or_default().push(n.clone());
        }
        for f in self.own_unit_files(from)?.iter() {
            if let Some(v) = by_file.get(f.as_str()) {
                return Ok(v.clone());
            }
        }
        if let Some(f) = self.used_candidate_files(from, &candidates)?.first() {
            return Ok(by_file[f.as_str()].clone());
        }
        let first = &candidates[0].file_path;
        Ok(if candidates.iter().all(|n| &n.file_path == first) { candidates } else { Vec::new() })
    }

    /// `classThroughAliases(simple, fromFile, context, seen)`, as a walk with
    /// its own stack (the reference recurses once per alias followed, at most
    /// `MAX_ALIAS_WALK` keys): a frame's aliases are read when it is entered,
    /// a frame whose aliases are spent answers null to the one below, which
    /// goes on with its next alias; a class found answers every frame.
    pub fn class_through_aliases(&self, simple: &str, from: &str, seen: &mut HashSet<String>) -> X<Option<Rc<Node>>> {
        struct Frame {
            aliases: Vec<Rc<Node>>,
            i: usize,
        }
        let mut stack: Vec<Frame> = Vec::new();
        // Entering a frame: its class, else its aliases.
        let enter = |cx: &Cx, simple: &str, from: &str, stack: &mut Vec<Frame>| -> X<Option<Rc<Node>>> {
            let named = cx.pascal_named(simple)?;
            let classes = cx.visible_named(&named, from, &CLASS_KINDS)?;
            if let Some(cls) = declaration_of(&classes) {
                return Ok(Some(cls));
            }
            let aliases = cx.visible_named(&named, from, &["type_alias"])?;
            stack.push(Frame { aliases, i: 0 });
            Ok(None)
        };
        if let Some(c) = enter(self, simple, from, &mut stack)? {
            return Ok(Some(c));
        }
        while let Some(top) = stack.last_mut() {
            if top.i >= top.aliases.len() {
                stack.pop();
                continue;
            }
            let alias = top.aliases[top.i].clone();
            top.i += 1;
            let lines = self.file_lines(&alias.file_path)?;
            let raw = js::index(lines.len(), alias.start_line as f64 - 1.0).map(|k| lines[k].as_slice()).unwrap_or(&[]);
            let line = pt::S_ALIAS.apply(raw);
            let target = pt::alias_target(&line).map(|(s, e)| {
                let name = &line[s..e];
                let cut = name.iter().rposition(|&u| u == b'.' as u16).map_or(0, |k| k + 1);
                st(&pt::ascii_lower(&name[cut..]))
            });
            let key = format!("{}|{}", alias.file_path, target.as_deref().unwrap_or("undefined"));
            let Some(target) = target.filter(|t| !t.is_empty()) else { continue };
            if seen.contains(&key) {
                continue;
            }
            if seen.len() >= MAX_ALIAS_WALK {
                // This frame answers null; the one below goes on.
                stack.pop();
                continue;
            }
            seen.insert(key);
            if let Some(c) = enter(self, &target, &alias.file_path.clone(), &mut stack)? {
                return Ok(Some(c));
            }
        }
        Ok(None)
    }

    /// `isNestedRoutine(node, context)`: a Pascal function qualified under a routine.
    pub fn is_nested_routine(&self, n: &Node) -> X<bool> {
        if n.kind != "function" || n.language != "pascal" {
            return Ok(false);
        }
        let Some(cut) = n.qualified_name.rfind("::") else { return Ok(false) };
        let outer = &n.qualified_name[..cut];
        if let Some(V::Bool(b)) = self.m.get(M::RoutineQns, outer) {
            return Ok(b);
        }
        let routine = self.by_qn(outer)?.iter().any(|x| x.language == "pascal" && is_routine(x));
        self.m.set(M::RoutineQns, outer.to_string(), V::Bool(routine));
        Ok(routine)
    }

    /// `routineNode(id, context)`: the routine a reference comes from.
    pub fn routine_node(&self, id: &str) -> X<Option<Rc<Node>>> {
        if let Some(n) = self.memo_node(M::RoutineNodes, id) {
            return Ok(n);
        }
        let node = self.node_by_id(id)?;
        let routine = node.filter(|n| is_routine(n));
        self.m.set(M::RoutineNodes, id.to_string(), V::Node(routine.clone()));
        Ok(routine)
    }

    /// `routineKeyword(routine, context)`: the keyword on the routine's first line, lowercased.
    pub fn routine_keyword(&self, routine: &Node) -> X<Option<String>> {
        if let Some(V::Str(s)) = self.m.get(M::Keywords, &routine.id) {
            return Ok(s);
        }
        let lines = self.file_lines(&routine.file_path)?;
        let line = js::index(lines.len(), routine.start_line as f64 - 1.0).map(|k| lines[k].as_slice()).unwrap_or(&[]);
        let kw = pt::routine_keyword(line).map(str::to_string);
        self.m.set(M::Keywords, routine.id.clone(), V::Str(kw.clone()));
        Ok(kw)
    }

    /// `yieldsValue(routine, context)`.
    pub fn yields_value(&self, routine: &Node) -> X<bool> {
        if routine.return_type.as_deref().is_some_and(|t| !t.is_empty()) {
            return Ok(true);
        }
        let kw = self.routine_keyword(routine)?;
        Ok(matches!(kw.as_deref(), Some("function") | Some("constructor")))
    }

    /// `classInitializer(routine, context)`: a class constructor or destructor.
    pub fn class_initializer(&self, routine: &Node) -> X<bool> {
        if routine.is_static != Some(true) {
            return Ok(false);
        }
        let kw = self.routine_keyword(routine)?;
        Ok(matches!(kw.as_deref(), Some("constructor") | Some("destructor")))
    }

    /// `scopeKnown(filePath, context)`.
    pub fn scope_known(&self, file: &str) -> X<bool> {
        Ok(!is_inc(file) || self.unit_files_of(file)?[0] != file)
    }
}

/// `declarationOf(classes)`: the longest, the first of the longest.
pub fn declaration_of(classes: &[Rc<Node>]) -> Option<Rc<Node>> {
    let mut best: Option<&Rc<Node>> = None;
    for c in classes {
        let better = match best {
            None => true,
            Some(b) => (c.end_line as i64 - c.start_line as i64) > (b.end_line as i64 - b.start_line as i64),
        };
        if better {
            best = Some(c);
        }
    }
    best.cloned()
}

/// `helperHead(cls)`: (the helper it descends from, the type it helps).
pub fn helper_head(cls: &Node) -> Option<(Option<String>, String)> {
    let sig = units(cls.signature.as_deref().unwrap_or(""));
    let (parent, (s, e)) = pt::helper_head(&sig)?;
    Some((parent.map(|(a, b)| st(&sig[a..b])), st(&sig[s..e])))
}

/// `needsArguments(routine)`.
pub fn needs_arguments(n: &Node) -> bool {
    let sig = n.signature.as_deref().map(units);
    pt::needs_arguments(sig.as_deref())
}

/// `lines.join('\n')`.
pub fn join_lines(lines: &[Vec<u16>]) -> Vec<u16> {
    let mut out = Vec::with_capacity(lines.iter().map(|l| l.len() + 1).sum());
    for (k, l) in lines.iter().enumerate() {
        if k > 0 {
            out.push(10);
        }
        out.extend_from_slice(l);
    }
    out
}

/// `text.includes('{$')`-style test of two units side by side.
pub fn contains2(t: &[u16], a: u8, b: u8) -> bool {
    t.windows(2).any(|w| w[0] == a as u16 && w[1] == b as u16)
}

/// A reference handed over as `Ref` read as units.
pub fn ref_units(r: &Ref) -> Vec<u16> {
    units(&r.reference_name)
}

// ---------------------------------------------------------------------------
// Running one function
// ---------------------------------------------------------------------------

/// Run `f` on a fresh call of the port over `ctx`'s memos: `Defer` when the
/// context keeps none (a context no resolver made: the reference keeps its
/// memos per context object for the object's life) or when the call is not
/// exact; the memos keep what the call put in only when it answers.
pub fn with_cx(r: &Ref, ctx: &dyn Context, f: impl FnOnce(&Cx) -> X<Outcome>) -> Outcome {
    let Some(memos) = ctx.pascal_memos() else {
        return Outcome::Defer("a context that keeps no Pascal memos".into());
    };
    if memos.handed_over.get() {
        return Outcome::Defer(HANDED_OVER.into());
    }
    let cx = Cx::new(ctx, &memos, r);
    match f(&cx).and_then(|o| cx.ok().map(|_| o)) {
        Ok(o) => {
            memos.commit();
            cx.count_tags();
            o
        }
        Err(why) => {
            memos.rollback();
            Outcome::Defer(why)
        }
    }
}

/// A result of the port (`{ original: ref, targetNodeId, confidence, resolvedBy }`).
pub fn resolved(id: &str, confidence: f64, by: &'static str) -> Resolved {
    Resolved::new(id, confidence, by)
}

// ---------------------------------------------------------------------------
// The entry points
// ---------------------------------------------------------------------------

/// `isPascalParenlessRef(ref)`.
pub fn is_pascal_parenless_ref(r: &Ref) -> bool {
    r.language == "pascal" && r.reference_kind == "references" && pt::parenless(&ref_units(r)).is_some()
}

/// `isPascalInheritedCall(ref)`.
pub fn is_pascal_inherited_call(r: &Ref) -> bool {
    r.language == "pascal" && r.reference_kind == "calls" && pt::inherited(&ref_units(r)).is_some()
}

/// `isPascalSystemCall(ref, context)`.
pub fn is_pascal_system_call(cx: &Cx) -> X<bool> {
    let r = cx.r;
    if !(r.language == "pascal" && r.reference_kind == "calls") || !crate::pascal::is_system_name(&lc(&r.reference_name)?) {
        return Ok(false);
    }
    cx.is_bare_call()
}

impl Cx<'_> {
    /// `isBareCall(ref, context)`: the call's expression starts with its name.
    pub fn is_bare_call(&self) -> X<bool> {
        let name = ref_units(self.r);
        if !pt::is_ident(&name) {
            return Ok(false);
        }
        let lines = self.file_lines(&self.r.file_path)?;
        let line = js::index(lines.len(), self.r.line - 1.0).map(|k| lines[k].as_slice()).unwrap_or(&[]);
        let rest = js::slice(line, self.r.column, None);
        let Some(e) = pt::ident_at(rest, 0) else { return Ok(false) };
        Ok(pt::ascii_lower(&rest[..e]) == pt::ascii_lower(&name))
    }

    /// `matchPascalParenlessRef(ref, context)`.
    pub fn match_parenless(&self) -> X<Outcome> {
        let r = self.r;
        let name = ref_units(r);
        let Some(m) = pt::parenless(&name) else { return Ok(Outcome::Stop) };
        let mut mode = m.mode;
        let target = m.target.map(|(a, b)| st(&name[a..b]));
        let path: Vec<String> = name[m.rest.0..m.rest.1].split(|&u| u == b'.' as u16).map(st).collect();
        if mode != "args" {
            if let Some(names) = self.routine_names()? {
                if !names.contains(&lc(path.last().unwrap())?) {
                    self.tag("parenless: no routine of the name");
                    return Ok(Outcome::Stop);
                }
            }
        }
        let mut cls = None;
        if let Some((a, b)) = m.class {
            cls = self.class_by_qualified_name(&st(&name[a..b]), &r.file_path)?;
        } else if let Some(routine) = self.node_by_id(&r.from_node_id)? {
            cls = self.class_of_routine(&routine)?;
        }
        let found = if path.len() == 1 {
            self.tag(if cls.is_some() { "parenless: one link, in a class" } else { "parenless: one link, free" });
            self.name_in_scope(&path[0], cls.as_ref())?
        } else {
            self.tag(match path.len() {
                2 => "parenless: a chain of two",
                3 => "parenless: a chain of three",
                _ => "parenless: a chain of four or more",
            });
            self.member_through_path(&path, cls.as_ref(), mode == "args")?
        };
        let Some(found) = found else { return Ok(Outcome::Stop) };
        let mut edge = "calls";
        if mode != "args" {
            if let Some(t) = &target {
                let routine_typed = self.assigned_routine_type(t, cls.as_ref())?;
                if let Some(rt) = routine_typed {
                    self.tag(if rt { "parenless: target of a routine type" } else { "parenless: target of another type" });
                    mode = if rt { "ref" } else { "read" };
                }
                if mode == "ref" && self.returns_routine_type(&found.node)? {
                    mode = "read";
                }
            }
            let needs = needs_arguments(&found.node);
            if needs && self.routine_keyword(&found.node)?.as_deref() == Some("constructor") {
                return Ok(Outcome::Stop);
            }
            let pointer = mode == "ref" || needs || (mode != "call" && !self.yields_value(&found.node)?);
            if pointer && (mode == "call" || mode == "recv") {
                return Ok(Outcome::Stop);
            }
            edge = if pointer { "references" } else { "calls" };
            self.tag(match mode {
                "call" => "parenless: {call}",
                "read" => "parenless: {read}",
                "ref" => "parenless: {ref}",
                _ => "parenless: {recv}",
            });
        } else {
            self.tag("parenless: {args}");
        }
        self.remember(&found.node);
        let mut res = resolved(&found.node.id, found.confidence, found.resolved_by);
        res.edge_kind = Some(edge);
        if edge == "references" {
            res.metadata = Some(vec![("fnRef".into(), Some(Json::Bool(true)))]);
        }
        Ok(Outcome::Resolved(res))
    }

    /// `matchPascalSystemCall(ref, context)`.
    pub fn match_system_call(&self) -> X<Outcome> {
        let lower = lc(&self.r.reference_name)?;
        let cls = self.class_of_call()?;
        let Some(decl) = self.declaration_in_scope(&lower, cls.as_ref())? else {
            self.tag("system: the System unit's");
            return Ok(Outcome::Stop);
        };
        if is_data_kind(decl.node.kind) && !self.is_procedural_data(&decl.node)? {
            return Ok(Outcome::Stop);
        }
        if !decl.node.qualified_name.contains("::") && self.declared_under_condition(&decl.node)? {
            self.tag("system: declared under {$ifdef}");
            return Ok(Outcome::Stop);
        }
        self.tag("system: shadowed in scope");
        self.remember(&decl.node);
        Ok(Outcome::Resolved(resolved(&decl.node.id, decl.confidence, decl.resolved_by)))
    }

    /// `matchPascalInheritedCall(ref, context)`.
    pub fn match_inherited(&self) -> X<Outcome> {
        let r = self.r;
        let name = ref_units(r);
        let Some(m) = pt::inherited(&name) else { return Ok(Outcome::Stop) };
        let Some(cls) = self.class_by_qualified_name(&st(&name[m.class.0..m.class.1]), &r.file_path)? else { return Ok(Outcome::Stop) };
        let lower = st(&pt::ascii_lower(&name[m.name.0..m.name.1]));
        let bare = m.digits.is_some();
        let count = match m.digits {
            Some((a, b)) => Some(crate::jsstring::string_to_number(&name[a..b])),
            None => self.call_argument_count()?,
        };
        let caller = self.routine_node(&r.from_node_id)?;
        if let Some(c) = &caller {
            if self.class_initializer(c)? {
                return Ok(Outcome::Stop);
            }
        }
        // `own` is null unless a bare call's routine is of the name; then its types, or null for a list that doesn't close.
        let own: Option<Vec<Vec<u16>>> = match &caller {
            Some(c) if bare && lc(&c.name)? == lower => {
                let sig = c.signature.as_deref().map(units).unwrap_or_default();
                pt::parameter_types(&sig).ok_or("toLowerCase outside ASCII with no case tables")?
            }
            _ => None,
        };
        self.tag(if bare { "inherited: bare" } else { "inherited: named" });
        let ancestry = self.inherited_ancestry(&cls)?;
        for (depth, c) in ancestry.iter().enumerate() {
            let owner = lc(&c.qualified_name)?;
            let mut members = Vec::new();
            let by_file = self.named_by_file(&lower)?;
            for n in by_file.get(&c.file_path).map(|v| v.as_slice()).unwrap_or(&[]).iter() {
                if is_member_kind(n.kind) && n.file_path == c.file_path && self.owner_of(n)? == owner {
                    members.push(n.clone());
                }
            }
            if members.is_empty() {
                continue;
            }
            if !members.iter().any(|n| is_routine(n)) {
                return Ok(Outcome::Stop);
            }
            let mut routines = Vec::new();
            for n in &members {
                if is_routine(n) && !self.class_initializer(n)? {
                    routines.push(n.clone());
                }
            }
            let range = |n: &Node| pt::parameter_range(&n.signature.as_deref().map(units).unwrap_or_default());
            let fitting: Vec<Rc<Node>> = match count {
                None => routines,
                Some(k) => routines.into_iter().filter(|n| range(n).is_none_or(|(lo, hi)| k >= lo && k <= hi)).collect(),
            };
            if fitting.is_empty() {
                continue;
            }
            let same_types = |n: &Node| -> X<bool> {
                match &own {
                    None => Ok(false),
                    Some(own) => {
                        let sig = n.signature.as_deref().map(units).unwrap_or_default();
                        let theirs = pt::parameter_types(&sig).ok_or("toLowerCase outside ASCII with no case tables")?;
                        // `String(a) === String(b)`: null is "null", a list joins with commas.
                        Ok(string_of_types(&theirs) == string_of_types(&Some(own.clone())))
                    }
                }
            };
            let mut chosen = None;
            for n in &fitting {
                if same_types(n)? {
                    chosen = Some(n.clone());
                    break;
                }
            }
            if chosen.is_some() {
                self.tag("inherited: the overload of the same types");
            }
            if chosen.is_none() {
                chosen = match count {
                    None => fitting.iter().find(|n| !needs_arguments(n)).cloned(),
                    Some(k) => fitting.iter().find(|n| range(n).is_some_and(|(_, hi)| hi == k)).cloned(),
                };
                if chosen.is_some() && count.is_some() {
                    self.tag("inherited: the overload taking the count");
                }
            }
            let chosen = chosen.unwrap_or_else(|| fitting[0].clone());
            self.tag(if depth == 0 { "inherited: the nearest ancestor" } else { "inherited: an ancestor further up" });
            self.remember(&chosen);
            return Ok(Outcome::Resolved(resolved(&chosen.id, 0.9, "instance-method")));
        }
        Ok(Outcome::Stop)
    }

    /// `inheritedAncestry(cls, context)`.
    pub fn inherited_ancestry(&self, cls: &Rc<Node>) -> X<Rc<Vec<Rc<Node>>>> {
        if let Some(V::Nodes(n)) = self.m.get(M::InheritedChains, &cls.id) {
            return Ok(n);
        }
        let mut order: Vec<Rc<Node>> = Vec::new();
        let mut seen: HashSet<String> = HashSet::from([cls.id.clone()]);
        let add = |next: Option<Rc<Node>>, order: &mut Vec<Rc<Node>>, seen: &mut HashSet<String>| -> Option<Rc<Node>> {
            let n = next?;
            if n.kind != "class" || seen.contains(&n.id) || order.len() >= MAX_HIERARCHY_DEPTH {
                return None;
            }
            seen.insert(n.id.clone());
            order.push(n.clone());
            Some(n)
        };
        let mut c: Option<Rc<Node>> = Some(cls.clone());
        if let Some((_, helped)) = helper_head(cls) {
            let mut h: Option<Rc<Node>> = Some(cls.clone());
            while let Some(cur) = h {
                let parent = helper_head(&cur).and_then(|(p, _)| p);
                let next = match parent {
                    Some(p) => self.visible_class_named(&p, &cur.file_path)?,
                    None => None,
                };
                h = add(next, &mut order, &mut seen);
            }
            let helped_cls = self.visible_class_named(&helped, &cls.file_path)?;
            c = add(helped_cls, &mut order, &mut seen);
        }
        while let Some(cur) = c {
            let base = self.declared_supertypes(&cur)?.first().cloned();
            let next = match base {
                Some(b) if !b.is_empty() => self.visible_class_named(&b, &cur.file_path)?,
                _ => None,
            };
            c = add(next, &mut order, &mut seen);
        }
        let order = Rc::new(order);
        self.m.set(M::InheritedChains, cls.id.clone(), V::Nodes(order.clone()));
        Ok(order)
    }

    /// `matchPascalNestedCall(ref, context)`.
    pub fn match_nested(&self) -> X<Outcome> {
        let r = self.r;
        if r.language != "pascal" || r.reference_kind != "calls" || !self.is_bare_call()? {
            return Ok(Outcome::NotMine);
        }
        let lower = lc(&r.reference_name)?;
        let mut found = self.nested_routine_in_scope(&lower)?;
        if let Some(f) = &found {
            self.tag("nested: a routine nested in scope");
            // Proof support, read off the name alone: `TFoo::Bar::Inner::Deeper` is two deep in a method.
            if f.node.qualified_name.matches("::").count() >= 3 {
                self.tag("nested: a routine nested two deep");
            }
        }
        if found.is_none() {
            let caller = self.routine_node(&r.from_node_id)?;
            let Some(caller) = caller else { return Ok(Outcome::NotMine) };
            if !self.is_nested_routine(&caller)? {
                return Ok(Outcome::NotMine);
            }
            let cls = self.class_of_call()?;
            let decl = self.declaration_in_scope(&lower, cls.as_ref())?;
            let Some(decl) = decl else { return Ok(Outcome::NotMine) };
            if !(is_routine(&decl.node) || (is_data_kind(decl.node.kind) && self.is_procedural_data(&decl.node)?)) {
                return Ok(Outcome::NotMine);
            }
            self.tag("nested: the scope around a nested caller");
            found = Some(decl);
        }
        let found = found.unwrap();
        self.remember(&found.node);
        Ok(Outcome::Resolved(resolved(&found.node.id, found.confidence, found.resolved_by)))
    }

    /// `matchPascalHelperCall(ref, context)`.
    pub fn match_helper(&self) -> X<Outcome> {
        let r = self.r;
        if r.language != "pascal" || r.reference_kind != "calls" {
            return Ok(Outcome::NotMine);
        }
        let name = ref_units(r);
        let Some(dot) = name.iter().rposition(|&u| u == b'.' as u16).filter(|&d| d > 0) else { return Ok(Outcome::NotMine) };
        let method = crate::jsstring::to_lower_case(&name[dot + 1..]).ok_or("toLowerCase outside ASCII with no case tables")?;
        let method = st(&method);
        if !self.helper_member_names()?.contains(&method) {
            return Ok(Outcome::NotMine);
        }
        let Some(links) = super::pascal_with::subject_links(&name[..dot]) else { return Ok(Outcome::NotMine) };
        let cls = self.class_of_call()?;
        let chain = self.with_statements_at()?;
        if chain.get(0).is_some() {
            self.tag("helper: inside a with");
        }
        let outer = |lower: &str| -> X<Option<Rc<Node>>> { self.outer_member(&chain, 0, lower, cls.as_ref()) };
        let Some(ty) = self.type_of_links(&links, cls.as_ref(), &outer)? else { return Ok(Outcome::NotMine) };
        if links.len() == 1
            && !(self.own_unit_files(&r.file_path)?.contains(&ty.file_path) || self.used_index(&r.file_path)?.contains_key(&ty.file_path))
        {
            self.tag("helper: a type the file does not see");
            return Ok(Outcome::NotMine);
        }
        let Some(reached) = self.member_of_value(&ty, &method, &r.file_path)? else { return Ok(Outcome::NotMine) };
        if !is_routine(&reached) {
            return Ok(Outcome::NotMine);
        }
        // Proof support, from what is already read: whether a helper of the project owns the method.
        let owner = owner_raw(&reached.qualified_name);
        let in_helper = self.m.helpers.borrow().as_ref().is_some_and(|h| h.lists.values().flatten().any(|x| x.qualified_name == owner && x.file_path == reached.file_path));
        self.tag(if in_helper { "helper: the helper's method" } else { "helper: the type's own method" });
        let member = self.overload_by_arity(&reached)?;
        if member.id != reached.id {
            self.tag("helper: the overload taking the count");
        }
        self.remember(&member);
        let res = resolved(&member.id, 0.9, "instance-method");
        let out = self.pascal_overload_for(&res)?;
        Ok(Outcome::Resolved(out.unwrap_or(res)))
    }

    /// `overloadByArity(member, ref, context)`: of the routines of its qualified
    /// name, kind and file, the first that takes exactly the call's count.
    pub fn overload_by_arity(&self, member: &Rc<Node>) -> X<Rc<Node>> {
        let Some(count) = self.count()? else { return Ok(member.clone()) };
        let set = self.overload_set(&member.qualified_name, member.kind, &member.file_path)?;
        Ok(set.picks(count).exact.first().map_or_else(|| member.clone(), |&i| set.nodes[i].clone()))
    }

    /// `pascalOverloadFor(result, ref, context)`: `None` is the result as handed in.
    pub fn pascal_overload_for(&self, result: &Resolved) -> X<Option<Resolved>> {
        let Some(target) = self.node_by_id(&result.target_node_id)? else { return Ok(None) };
        if target.language != "pascal" || (target.kind != "method" && target.kind != "function") {
            return Ok(None);
        }
        // The overloads: the routines of its qualified name, kind and file but the target itself.
        let set = self.overload_set(&target.qualified_name, target.kind, &target.file_path)?;
        let others = set.nodes.len() - usize::from(set.index.contains_key(&target.id));
        if others == 0 {
            return Ok(None);
        }
        let Some(count) = self.count()? else { return Ok(None) };
        let target_range = pt::parameter_range(&target.signature.as_deref().map(units).unwrap_or_default());
        if target_range.is_some_and(|(lo, hi)| count >= lo && count <= hi) {
            return Ok(None);
        }
        let picks = set.picks(count);
        let not_target = |v: &Vec<usize>| v.iter().copied().find(|&i| set.nodes[i].id != target.id);
        let Some(first) = not_target(&picks.strict) else { return Ok(None) };
        let choice = &set.nodes[not_target(&picks.strict_hi).unwrap_or(first)];
        self.tag("overload: the one the count fits");
        self.remember(choice);
        let mut out = result.clone();
        out.target_node_id = choice.id.clone();
        Ok(Some(out))
    }

    /// `pascalCallArgumentCount(ref, context)`.
    pub fn call_argument_count(&self) -> X<Option<f64>> {
        let r = self.r;
        let lines = self.file_lines(&r.file_path)?;
        Ok(call_argument_count(&lines, &ref_units(r), r.line, r.column))
    }
}

/// `String(types)` of `pascalParameterTypes`: `null` as "null".
fn string_of_types(t: &Option<Vec<Vec<u16>>>) -> Vec<u16> {
    match t {
        None => units("null"),
        Some(list) => {
            let mut out = Vec::new();
            for (k, x) in list.iter().enumerate() {
                if k > 0 {
                    out.push(b',' as u16);
                }
                out.extend_from_slice(x);
            }
            out
        }
    }
}

/// `pascalCallArgumentCount` on the lines, the reference's name, line and column.
pub fn call_argument_count(lines: &[Vec<u16>], ref_name: &[u16], ref_line: f64, column: f64) -> Option<f64> {
    let li = js::index(lines.len(), ref_line - 1.0)?;
    let line = &lines[li];
    let dot = ref_name.iter().rposition(|&u| u == b'.' as u16).map_or(0, |k| k + 1);
    let name = &ref_name[dot..];
    if !pt::is_ident(name) {
        return None;
    }
    let lit = Lit::new(name)?;
    // `word.lastIndex = Math.max(0, ref.column ?? 0)`: ToLength of the number.
    let li0 = js::max(0.0, column);
    let li0 = if li0.is_nan() { 0.0 } else { li0.trunc() };
    if li0 > line.len() as f64 {
        return None;
    }
    let mut from = li0 as usize;
    let mut found = None;
    loop {
        let Some(at) = pt::word_matches(line, &lit, from) else { break };
        if pt::dot_follows(&line[at + name.len()..]) {
            from = at + name.len();
            continue;
        }
        found = Some(at);
        break;
    }
    let at = found?;
    // The text after the name, a line more at a time while the call runs on (40 at most).
    let mut text: Vec<u16> = line[at + name.len()..].to_vec();
    let mut next = ref_line;
    let more = |text: &mut Vec<u16>, next: &mut f64| -> bool {
        if *next >= lines.len() as f64 || *next >= ref_line + 40.0 {
            return false;
        }
        text.push(10);
        text.extend_from_slice(&lines[*next as usize]);
        *next += 1.0;
        true
    };
    // `find(token, from)`: indexOf, appending a line while not found; each retry
    // searches only what was appended (the token holds no line feed but `\n`
    // itself, which the appended part starts with).
    let find = |text: &mut Vec<u16>, next: &mut f64, token: &[u16], from: usize| -> Option<usize> {
        let mut start = from;
        loop {
            if start < text.len() {
                if let Some(k) = text[start..].windows(token.len()).position(|w| w == token) {
                    return Some(start + k);
                }
            }
            let old = text.len();
            if !more(text, next) {
                return None;
            }
            start = start.max(old.saturating_sub(token.len() - 1));
        }
    };
    let mut i = 0usize;
    let skip_blanks = |text: &mut Vec<u16>, next: &mut f64, i: &mut usize| loop {
        while *i < text.len() && crate::jstext::is_space(text[*i]) {
            *i += 1;
        }
        if !(*i >= text.len() && more(text, next)) {
            break;
        }
    };
    skip_blanks(&mut text, &mut next, &mut i);
    if text.get(i) == Some(&(b'<' as u16)) {
        let close = find(&mut text, &mut next, &[b'>' as u16], i)?;
        i = close + 1;
        skip_blanks(&mut text, &mut next, &mut i);
    }
    if text.get(i) == Some(&(b'[' as u16)) {
        return None;
    }
    if text.get(i) != Some(&(b'(' as u16)) {
        return Some(0.0);
    }
    i += 1;
    let mut depth: i64 = 1;
    let mut commas = 0.0;
    let mut any = false;
    let q = b'\'' as u16;
    loop {
        if i >= text.len() && !more(&mut text, &mut next) {
            return None;
        }
        // A place past the end reads `undefined`, which is no unit below.
        let c = text.get(i).copied();
        if c == Some(q) {
            i += 1;
            while i < text.len() && !(text[i] == q && text.get(i + 1) != Some(&q)) {
                i += if text[i] == q { 2 } else { 1 };
            }
            any = true;
            i += 1;
            continue;
        }
        let n1 = text.get(i + 1).copied();
        if c == Some(b'{' as u16) || (c == Some(b'(' as u16) && n1 == Some(b'*' as u16)) || (c == Some(b'/' as u16) && n1 == Some(b'/' as u16)) {
            let end = if c == Some(b'{' as u16) {
                find(&mut text, &mut next, &[b'}' as u16], i)
            } else if c == Some(b'(' as u16) {
                find(&mut text, &mut next, &[b'*' as u16, b')' as u16], i + 2)
            } else {
                find(&mut text, &mut next, &[10], i)
            };
            let end = end?;
            i = end + if c == Some(b'(' as u16) { 2 } else { 1 };
            continue;
        }
        match c {
            Some(0x28) | Some(0x5B) => depth += 1,
            Some(0x29) | Some(0x5D) => {
                depth -= 1;
                if depth == 0 {
                    return Some(if any { commas + 1.0 } else { 0.0 });
                }
            }
            Some(0x2C) if depth == 1 => commas += 1.0,
            _ => {}
        }
        // `!/\s/.test(c)`: `undefined` reads as the text "undefined", no blank.
        if !c.is_some_and(crate::jstext::is_space) {
            any = true;
        }
        i += 1;
    }
}

/// Run one entry point by the reference's name (`RESOLVE`).
pub fn run(name: &str, r: &Ref, ctx: &dyn Context) -> Outcome {
    match name {
        "isPascalParenlessRef" => Outcome::Bool(is_pascal_parenless_ref(r)),
        "isPascalInheritedCall" => Outcome::Bool(is_pascal_inherited_call(r)),
        "isPascalSystemCall" => with_cx(r, ctx, |cx| is_pascal_system_call(cx).map(Outcome::Bool)),
        "matchPascalParenlessRef" => with_cx(r, ctx, |cx| cx.match_parenless()),
        "matchPascalSystemCall" => with_cx(r, ctx, |cx| cx.match_system_call()),
        "matchPascalInheritedCall" => with_cx(r, ctx, |cx| cx.match_inherited()),
        "matchPascalNestedCall" => with_cx(r, ctx, |cx| cx.match_nested()),
        "matchPascalHelperCall" => with_cx(r, ctx, |cx| cx.match_helper()),
        _ => Outcome::Defer(format!("no Pascal function {name}")),
    }
}
