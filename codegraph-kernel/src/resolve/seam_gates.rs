//! The gate form of the route (`routedGate` in `src/resolution/kernel-route.ts`):
//! a function of the result another step resolved, the reference and a
//! context, answering that result, `null`, or the result moved to another
//! target. And what the four stand-alone gate modules share: their memos, the
//! lines of a file as the reference reads them, a plain search on code units.
//!
//! A gate is handed only what it reads of the result (`GateInput`: the
//! target's id, the confidence and `resolvedBy`), and answers one of a closed
//! set (`GateOutcome`):
//!
//! - `Keep`: the reference returns the very object it was handed (`return result`);
//! - `Null`: no edge (`return null`);
//! - `Retarget`: the reference's spread of the object with fields replaced,
//!   `{ ...result, targetNodeId }` (and, where a gate sets them, `confidence`
//!   and `resolvedBy`); every other field, `metadata` and `alsoTargets`
//!   included, is the object's own, which the route spreads on its side;
//! - `Defer`: the kernel cannot answer exactly; the route asks the reference.
//!
//! Record (`encode_gate`, read by `decodeGate` in kernel-route.ts): a tag (0
//! keep, 1 null, 6 retarget, 5 defer); for a retarget the target's id (u32
//! length + UTF-8), a flag byte (bit 0: a confidence follows, bit 1: a
//! `resolvedBy` follows), the confidence (f64) and `resolvedBy` (its index in
//! `RESOLVED_BY`, u8), each written whether flagged or not; for a defer the
//! reason. Then, as the reference form's record, the writes to the reference
//! object (u32 count, always 0 here) and the effects (only when there are some).

use super::context::Context;
use super::outcome::RESOLVED_BY;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

/// What a gate reads of the result it is handed.
#[derive(Clone, Debug, PartialEq)]
pub struct GateInput {
    pub target_node_id: String,
    pub confidence: f64,
    pub resolved_by: String,
}

/// A gate's answer (see the module comment).
#[derive(Clone, Debug, PartialEq)]
pub enum GateOutcome {
    Keep,
    Null,
    Retarget { target_node_id: String, confidence: Option<f64>, resolved_by: Option<&'static str> },
    Defer(String),
}

impl GateOutcome {
    /// The common retarget: `{ ...result, targetNodeId: id }`.
    pub fn to(id: &str) -> GateOutcome {
        GateOutcome::Retarget { target_node_id: id.to_string(), confidence: None, resolved_by: None }
    }
}

/// The record of a gate's answer (see the module comment), without effects.
pub fn encode_gate(outcome: &GateOutcome) -> Vec<u8> {
    let mut b = Vec::with_capacity(32);
    let put_str = |b: &mut Vec<u8>, s: &str| {
        b.extend_from_slice(&(s.len() as u32).to_le_bytes());
        b.extend_from_slice(s.as_bytes());
    };
    match outcome {
        GateOutcome::Keep => b.push(0),
        GateOutcome::Null => b.push(1),
        GateOutcome::Defer(why) => {
            b.push(5);
            put_str(&mut b, why);
            return b;
        }
        GateOutcome::Retarget { target_node_id, confidence, resolved_by } => {
            b.push(6);
            put_str(&mut b, target_node_id);
            b.push(u8::from(confidence.is_some()) | (u8::from(resolved_by.is_some()) << 1));
            b.extend_from_slice(&confidence.unwrap_or(0.0).to_le_bytes());
            b.push(resolved_by.map_or(0, |r| RESOLVED_BY.iter().position(|x| *x == r).expect("a resolvedBy of the table") as u8));
        }
    }
    // No gate writes to the reference object.
    b.extend_from_slice(&0u32.to_le_bytes());
    b
}

// ---------------------------------------------------------------------------
// The memos of the four modules, per context object (one per session and view)
// ---------------------------------------------------------------------------

/// type-parameters.ts' `memos` and `valueMemos`, by node id.
#[derive(Default)]
pub struct TypeParameterMemo {
    pub declared: HashMap<String, Rc<super::type_parameters::TypeParams>>,
    pub values: HashMap<String, Rc<HashSet<Vec<u16>>>>,
}

/// python-overloads.ts' `RUNS_INSTEAD` (a def's id → the def a call to it runs,
/// `None` when that is the def itself), and the port's own table of each scope
/// of overloads (see python_overloads.rs: it lives exactly as long).
#[derive(Default)]
pub struct PythonOverloadMemo {
    pub runs_instead: HashMap<String, Option<String>>,
    pub scopes: HashMap<(String, String, String, String), Rc<super::python_overloads::ScopeTable>>,
}

/// swift-type-visibility.ts' `Memo`.
#[derive(Default)]
pub struct SwiftMemo {
    pub extension: HashMap<String, bool>,
    /// The declaration's id (the reference keeps the node and reads only its id).
    pub declaration: HashMap<String, Option<String>>,
    pub conformances: HashMap<String, Rc<Vec<String>>>,
    pub clauses: HashMap<String, Rc<Vec<String>>>,
    pub inherited: HashMap<String, Rc<HashSet<String>>>,
    pub owners: HashMap<String, Option<String>>,
}

/// Which module's memos a clear drops (`resolveDropSeamMemos`' mask).
pub const DROP_TYPE_PARAMETERS: u32 = 1;
pub const DROP_PYTHON_OVERLOADS: u32 = 2;
pub const DROP_SWIFT_TYPES: u32 = 4;

/// The memos of one context object. The reference keeps each module's in a
/// `WeakMap` by the context, dropped by the module's clear function from the
/// resolver's `clearCaches` (and with the view object when the resolver lets go
/// of a view); `JsContext` keeps one per session and view, dropped the same way
/// (`drop_seam_memos`, `drop_seam_memos_except` in js_context.rs).
#[derive(Default)]
pub struct SeamMemos {
    pub type_parameters: RefCell<TypeParameterMemo>,
    pub python: RefCell<PythonOverloadMemo>,
    pub swift: RefCell<SwiftMemo>,
}

impl SeamMemos {
    pub fn drop_masked(&self, mask: u32) {
        if mask & DROP_TYPE_PARAMETERS != 0 {
            *self.type_parameters.borrow_mut() = TypeParameterMemo::default();
        }
        if mask & DROP_PYTHON_OVERLOADS != 0 {
            *self.python.borrow_mut() = PythonOverloadMemo::default();
        }
        if mask & DROP_SWIFT_TYPES != 0 {
            *self.swift.borrow_mut() = SwiftMemo::default();
        }
    }
    /// Entries held, per module (test support).
    pub fn sizes(&self) -> [usize; 3] {
        let t = self.type_parameters.borrow();
        let p = self.python.borrow();
        let s = self.swift.borrow();
        [
            t.declared.len() + t.values.len(),
            p.runs_instead.len() + p.scopes.len(),
            s.extension.len() + s.declaration.len() + s.conformances.len() + s.clauses.len() + s.inherited.len() + s.owners.len(),
        ]
    }
}

/// The memos a port reads and fills: the context's own, or (a context that
/// keeps none) a set for this one call.
pub fn memos_of(ctx: &dyn Context) -> Rc<SeamMemos> {
    ctx.seam_memos().unwrap_or_default()
}

// ---------------------------------------------------------------------------
// What the modules share
// ---------------------------------------------------------------------------

/// `context.getFileLines?.(f) ?? context.readFile(f)?.split(/\r?\n/) ?? null`
/// (every module's `linesOf`): a member that answers `null` falls through to `readFile`.
pub fn lines_of(ctx: &dyn Context, file: &str) -> Option<Rc<Vec<Vec<u16>>>> {
    if let Some(Some(lines)) = ctx.get_file_lines(file) {
        return Some(lines);
    }
    ctx.read_file(file).map(|t| Rc::new(super::js_super_calls::split_lines(&t)))
}

/// `[\w$]` on one unit.
#[inline]
pub fn is_word_dollar(u: u16) -> bool {
    crate::jstext::is_word(u) || u == b'$' as u16
}

/// `[A-Za-z_]` on one unit.
#[inline]
pub fn is_ident_start(u: u16) -> bool {
    crate::jstext::is_ascii_letter(u) || u == b'_' as u16
}

/// Every place `needle` starts in `hay`, overlapping ones too, in order (a
/// plain search in time linear in both: the failure function of Knuth, Morris
/// and Pratt). `needle` is not empty.
pub fn occurrences(hay: &[u16], needle: &[u16]) -> Vec<usize> {
    let m = needle.len();
    let mut out = Vec::new();
    if m == 0 || m > hay.len() {
        return out;
    }
    let mut fail = vec![0usize; m];
    let mut k = 0;
    for i in 1..m {
        while k > 0 && needle[i] != needle[k] {
            k = fail[k - 1];
        }
        if needle[i] == needle[k] {
            k += 1;
        }
        fail[i] = k;
    }
    k = 0;
    for (i, &u) in hay.iter().enumerate() {
        while k > 0 && u != needle[k] {
            k = fail[k - 1];
        }
        if u == needle[k] {
            k += 1;
        }
        if k == m {
            out.push(i + 1 - m);
            k = fail[k - 1];
        }
    }
    out
}

/// `lines.slice(a, b).join(sep)` with JavaScript's `slice` on numbers.
pub fn join_lines(lines: &[Vec<u16>], start: f64, end: f64, sep: u16) -> Vec<u16> {
    let (a, b) = super::js::slice_range(lines.len(), start, Some(end));
    let mut out = Vec::new();
    for (k, line) in lines[a..b].iter().enumerate() {
        if k > 0 {
            out.push(sep);
        }
        out.extend_from_slice(line);
    }
    out
}

/// `s.replace(/\s+/g, ' ')`.
pub fn collapse_space(s: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(s.len());
    let mut in_run = false;
    for &u in s {
        if crate::jstext::is_space(u) {
            if !in_run {
                out.push(b' ' as u16);
            }
            in_run = true;
        } else {
            out.push(u);
            in_run = false;
        }
    }
    out
}

/// `s.replace(/\s+/g, '')` (and `/\s/g`).
pub fn without_space(s: &[u16]) -> Vec<u16> {
    s.iter().copied().filter(|&u| !crate::jstext::is_space(u)).collect()
}

thread_local! {
    /// Whether this thread counts the branches (off unless a proof asks:
    /// `resolveSeamBranchCounting`, which the route calls when
    /// `CODEGRAPH_KERNEL_RESOLVE_STATS` is set).
    static COUNTING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// How often each branch of the four functions answered on this thread
    /// (the proof's per-branch table; `debugResolveSeamBranches`).
    static BRANCHES: RefCell<std::collections::BTreeMap<&'static str, u64>> = const { RefCell::new(std::collections::BTreeMap::new()) };
}

/// Count branches on this thread from now (`on`), or stop.
pub fn set_branch_counting(on: bool) {
    COUNTING.with(|c| c.set(on));
}

/// Count one answer of `branch` (`function:branch`), when counting is on: one
/// test of a thread-local flag otherwise.
#[inline]
pub fn branch(name: &'static str) {
    if COUNTING.with(std::cell::Cell::get) {
        BRANCHES.with(|b| *b.borrow_mut().entry(name).or_default() += 1);
    }
}

/// The branch counts as JSON `{"function:branch": n, …}`, and start again when `reset`.
pub fn branch_counts(reset: bool) -> String {
    BRANCHES.with(|b| {
        let mut m = b.borrow_mut();
        let parts: Vec<String> = m.iter().map(|(k, v)| format!("\"{k}\":{v}")).collect();
        if reset {
            m.clear();
        }
        format!("{{{}}}", parts.join(","))
    })
}
