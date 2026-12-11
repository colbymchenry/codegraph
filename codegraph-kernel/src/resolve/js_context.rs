//! `Context` answered by JavaScript: each member is a call to the route's host
//! function (`host` in kernel-route.ts), which asks the resolver's own context
//! object (the view `resolveOne` chose) and encodes the answer.
//!
//! The kernel keeps an answer under (view, member, arguments) in the state of
//! one resolver (a *session*: the route makes one per `ReferenceResolver`,
//! with an id the kernel gives out, unique in the process; a thread keeps its
//! own sessions), never past the resolver's epoch, the supertype members never
//! past its generation either, and a member marked `Keep::Never` never (see
//! `Member::keep`). A run whose session keeps nothing (a context no resolver
//! made) is answered by callbacks alone. What a thread keeps, all its sessions
//! together, is held to `ANSWER_BUDGET` bytes: past it, every kept answer of
//! the thread goes and is asked again.
//!
//! A callback that throws, an answer of the wrong shape, or a value the kernel
//! cannot hold exactly (a string with a lone surrogate, a node flagged
//! unreadable) does not stop the function: the context remembers the first
//! such failure, answers every later call with an empty value without calling
//! back, and the run ends in `Outcome::Defer`, which the route answers with the
//! reference (which then meets the same failure itself, if it is one).

use super::context::*;
use super::json::{self, Json};
use super::node::{decode_nodes, Node, NodeList, Nodes};
use super::outcome::{AlsoTarget, Ref, Resolved, RESOLVED_BY};
use crate::buffers::EDGE_KINDS;
use napi::bindgen_prelude::*;
use std::result::Result;
use napi::sys;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::atomic::{AtomicU32, Ordering};

/// The route's host function: `(code, a, b, c) => answer`.
pub type HostFn<'a> = Function<'a, FnArgs<(u32, Option<String>, Option<String>, Option<String>)>, Unknown<'a>>;

/// Codes past the members and the helpers: the steps of `iterateNodesByKind`.
pub const ITER_NEXT: u32 = 120;
pub const ITER_END: u32 = 121;

/// The most bytes of answers one thread keeps, every session together: the
/// order of what a resolver keeps itself of file text (`fileCache` and
/// `fileLinesCache`, 1,000 files each by default). Past it, every kept answer
/// of the thread goes (and is asked again when needed).
pub const ANSWER_BUDGET: usize = 32 << 20;
/// The most sessions a thread keeps; past it, the least recently used goes.
const SESSION_CAP: usize = 64;

#[derive(Clone)]
enum Answer {
    Nodes(Nodes),
    Node(Rc<Node>),
    Text(Option<Text>),
    Lines(Option<Lines>),
    Bool(bool),
    Str(Option<String>),
    Strings(Strings),
    Json(Option<JsonText>),
    Mappings(Mappings),
    ReExports(Rc<Vec<ReExport>>),
    Pairs(Rc<Vec<(String, String)>>),
    /// A port's value derived from a file's text (`Context::file_memo`), and its bytes.
    Memo(Rc<dyn std::any::Any>, usize),
}

fn node_bytes(n: &Node) -> usize {
    let opt = |s: &Option<String>| s.as_ref().map_or(0, String::len);
    let list = |l: &Option<Vec<String>>| l.as_ref().map_or(0, |l| l.iter().map(|s| s.len() + 24).sum());
    std::mem::size_of::<Node>()
        + n.id.len()
        + n.name.len()
        + n.qualified_name.len()
        + n.file_path.len()
        + n.language.len()
        + opt(&n.docstring)
        + opt(&n.signature)
        + opt(&n.return_type)
        + opt(&n.extra_json)
        + list(&n.decorators)
        + list(&n.type_parameters)
}

impl Answer {
    /// The bytes the answer holds (strings and lists counted by their contents and a word or three each).
    fn bytes(&self) -> usize {
        let strings = |l: &[String]| l.iter().map(|s| s.len() + 24).sum::<usize>();
        48 + match self {
            Answer::Nodes(n) => n.iter().map(|x| node_bytes(x) + 8).sum(),
            Answer::Node(n) => node_bytes(n),
            Answer::Text(t) => t.as_ref().map_or(0, |t| t.len() * 2),
            Answer::Lines(l) => l.as_ref().map_or(0, |l| l.iter().map(|x| x.len() * 2 + 24).sum()),
            Answer::Bool(_) => 0,
            Answer::Str(s) => s.as_ref().map_or(0, String::len),
            Answer::Strings(l) => strings(l),
            Answer::Json(j) => j.as_ref().map_or(0, |j| j.0.len()),
            Answer::Mappings(m) => m.iter().map(|x| x.local_name.len() + x.exported_name.len() + x.source.len() + x.resolved_path.as_ref().map_or(0, String::len) + 104).sum(),
            Answer::ReExports(r) => r.len() * 104 + r.iter().map(|x| match x {
                ReExport::Named { exported_name, original_name, source } => exported_name.len() + original_name.len() + source.len(),
                ReExport::Wildcard { source } => source.len(),
                ReExport::Namespace { exported_name, source } => exported_name.len() + source.len(),
            }).sum::<usize>(),
            Answer::Pairs(p) => p.iter().map(|(a, b)| a.len() + b.len() + 48).sum(),
            Answer::Memo(_, bytes) => *bytes,
        }
    }
}

type Key = (u32, Member, String);

fn key_bytes(k: &Key) -> usize {
    k.2.len() + 64
}

#[derive(Default)]
pub struct Session {
    epoch: u32,
    generation: u32,
    epoch_answers: HashMap<Key, Answer>,
    generation_answers: HashMap<Key, Answer>,
    /// The bytes of both maps' answers and keys.
    bytes: usize,
    last_used: u64,
    /// The reference `resolveBegin` handed over last, and its serial (`resolveRun` names the serial it is for).
    pub current: Option<(u32, Rc<Ref>)>,
    /// The import resolver's memos of each view (`resolveImportPath`): kept
    /// until the route says the reference dropped its own
    /// (`clearImportResolverMemos` -> `drop_import_memos`) or the session
    /// ends, never by the epoch or the budget (see import_path.rs).
    pub import_memos: HashMap<u32, Rc<super::import_path::ImportMemos>>,
    /// The Pascal scope's memos of each view (`PascalMemos`): kept
    /// until the route says the reference dropped its own
    /// (`clearPascalScopeMemos` -> `drop_pascal_memos`; the views at
    /// `releaseKernelViews` -> `drop_pascal_memos_except`) or the session
    /// ends, never by the epoch or the budget.
    pub pascal_memos: HashMap<u32, Rc<super::pascal_scope::PascalMemos>>,
    /// Module configuration parsed once per epoch, by the identity of the
    /// object the route wrote it from (kind 0 an alias map, 1 workspace packages).
    parsed: HashMap<(u8, u64), Rc<dyn std::any::Any>>,
    /// The journal of `importPathMemos` entries (import_path.rs `Journal`), shared by every view's memos.
    pub journal: Rc<RefCell<super::import_path::Journal>>,
    /// The seam gates' memos of each view (RES-9): kept until the route says
    /// the reference dropped its own (`drop_seam_memos`, by module) or let go
    /// of the view (`drop_seam_memos_except`), or the session ends; never by
    /// the epoch or the budget, as the import memos.
    pub seam_memos: HashMap<u32, Rc<super::seam_gates::SeamMemos>>,
}

impl Session {
    fn drop_answers(&mut self, generation_only: bool) -> usize {
        let mut freed = 0;
        for (k, a) in self.generation_answers.drain() {
            freed += key_bytes(&k) + a.bytes();
        }
        if !generation_only {
            for (k, a) in self.epoch_answers.drain() {
                freed += key_bytes(&k) + a.bytes();
            }
            // Give the maps' tables back too.
            self.epoch_answers.shrink_to_fit();
            self.parsed.clear();
        }
        self.generation_answers.shrink_to_fit();
        self.bytes -= freed;
        freed
    }
}

/// Session and view ids, unique in the process: a thread's state outlives any
/// one instance of the route's module (a test runner's module registry, a
/// require-cache reset), so the route never numbers them itself.
static NEXT_ID: AtomicU32 = AtomicU32::new(1);

/// A new session or view id.
pub fn new_id() -> u32 {
    NEXT_ID.fetch_add(1, Ordering::Relaxed)
}

thread_local! {
    static SESSIONS: RefCell<HashMap<u32, Session>> = RefCell::new(HashMap::new());
    static CLOCK: Cell<u64> = const { Cell::new(0) };
    /// The bytes every session of the thread keeps.
    static KEPT: Cell<usize> = const { Cell::new(0) };
    /// The bytes of the indexes built on the thread's lists, texts and import
    /// lists that are alive (`nodes_around.rs`, `synth_utils.rs`,
    /// `import_lookup.rs`): each is added when an index is built and released
    /// when its value is dropped.
    static INDEX_KEPT: Cell<usize> = const { Cell::new(0) };
}

/// An index of `bytes` was built on a list (or a text) of the thread. Its
/// bytes count against the budget beside the kept answers: one that takes the
/// thread past it drops every kept answer of the thread (the list it was built
/// on too, when kept: the index then lives as long as the run holds the list).
pub fn index_grew(bytes: usize) {
    let total = INDEX_KEPT.with(|k| {
        k.set(k.get() + bytes);
        k.get()
    });
    if total + KEPT.with(Cell::get) > ANSWER_BUDGET {
        drop_all_answers();
    }
}

/// A value whose indexes held `bytes` was dropped.
pub fn index_freed(bytes: usize) {
    if bytes > 0 {
        // A value dropped as the thread ends finds the counter gone: nothing to count then.
        let _ = INDEX_KEPT.try_with(|k| k.set(k.get().saturating_sub(bytes)));
    }
}

/// The bytes of the indexes alive on the thread: test support.
pub fn index_bytes() -> usize {
    INDEX_KEPT.with(Cell::get)
}

/// The bytes the thread's sessions keep: test support.
pub fn kept_bytes() -> usize {
    KEPT.with(Cell::get)
}

/// Run `f` on session `id`'s state, made when absent.
pub fn with_session<T>(id: u32, f: impl FnOnce(&mut Session) -> T) -> T {
    SESSIONS.with(|s| {
        let mut sessions = s.borrow_mut();
        if !sessions.contains_key(&id) && sessions.len() >= SESSION_CAP {
            if let Some(oldest) = sessions.iter().min_by_key(|(_, v)| v.last_used).map(|(k, _)| *k) {
                if let Some(gone) = sessions.remove(&oldest) {
                    KEPT.with(|k| k.set(k.get() - gone.bytes));
                }
            }
        }
        let tick = CLOCK.with(|c| {
            c.set(c.get() + 1);
            c.get()
        });
        let session = sessions.entry(id).or_default();
        session.last_used = tick;
        f(session)
    })
}

/// Forget a session (the route's resolver is gone), freeing what it kept.
pub fn drop_session(id: u32) {
    SESSIONS.with(|s| {
        if let Some(gone) = s.borrow_mut().remove(&id) {
            KEPT.with(|k| k.set(k.get() - gone.bytes));
        }
    });
}

/// The reference dropped the import resolver's memos of a context object
/// (`clearImportResolverMemos`): the session's memos of that view go too.
pub fn drop_import_memos(id: u32, view: u32) {
    SESSIONS.with(|s| {
        if let Some(session) = s.borrow_mut().get_mut(&id) {
            session.import_memos.remove(&view);
        }
    });
}

/// The resolver dropped every view of the session but `keep` (its own
/// context): `clearCaches` replaces the views, and the reference's memos of
/// each go with the view object (`releaseKernelViews` in kernel-route.ts).
/// `keep` 0 keeps none.
pub fn drop_import_memos_except(id: u32, keep: u32) {
    SESSIONS.with(|s| {
        if let Some(session) = s.borrow_mut().get_mut(&id) {
            session.import_memos.retain(|view, _| *view == keep);
        }
    });
}

/// The reference dropped one module's memos of a context object (`mask`: the
/// `seam_gates::DROP_*` bits): the session's of that view go too.
pub fn drop_seam_memos(id: u32, view: u32, mask: u32) {
    SESSIONS.with(|s| {
        if let Some(session) = s.borrow_mut().get_mut(&id) {
            if let Some(m) = session.seam_memos.get(&view) {
                m.drop_masked(mask);
            }
        }
    });
}

/// The resolver dropped every view of the session but `keep`: their seam memos go.
pub fn drop_seam_memos_except(id: u32, keep: u32) {
    SESSIONS.with(|s| {
        if let Some(session) = s.borrow_mut().get_mut(&id) {
            session.seam_memos.retain(|view, _| *view == keep);
        }
    });
}

/// A run that deferred: what it put in its view's seam memos may rest on a
/// callback that failed, so they go (they are caches: only time is lost).
pub fn seam_rollback(id: u32, view: u32) {
    SESSIONS.with(|s| {
        if let Some(session) = s.borrow_mut().get_mut(&id) {
            session.seam_memos.remove(&view);
        }
    });
}

/// The entries of each view's seam memos (test support): `(view, [type parameters, python, swift])`.
pub fn seam_memo_sizes(id: u32) -> Vec<(u32, [usize; 3])> {
    SESSIONS.with(|s| {
        let mut v: Vec<(u32, [usize; 3])> = s.borrow().get(&id).map_or(Vec::new(), |x| x.seam_memos.iter().map(|(k, m)| (*k, m.sizes())).collect());
        v.sort_by_key(|(k, _)| *k);
        v
    })
}

/// The reference dropped the Pascal scope's memos of a context object
/// (`clearPascalScopeMemos`): the session's of that view go too.
pub fn drop_pascal_memos(id: u32, view: u32) {
    SESSIONS.with(|s| {
        if let Some(session) = s.borrow_mut().get_mut(&id) {
            session.pascal_memos.remove(&view);
        }
    });
}

/// The resolver dropped every view of the session but `keep` (`clearCaches`):
/// the Pascal memos of those views go with them. `keep` 0 keeps none.
pub fn drop_pascal_memos_except(id: u32, keep: u32) {
    SESSIONS.with(|s| {
        if let Some(session) = s.borrow_mut().get_mut(&id) {
            session.pascal_memos.retain(|view, _| *view == keep);
        }
    });
}

/// A Pascal call of view `view` deferred: the view is marked handed over (its
/// later calls defer), and with `export` its history memos are answered as
/// JSON for the reference to adopt (`PascalMemos::history_json`) the first time
/// it is asked with `export`; `[]` after that and when the view keeps none yet.
pub fn pascal_hand_over(id: u32, view: u32, export: bool) -> String {
    SESSIONS.with(|s| {
        let mut s = s.borrow_mut();
        let Some(session) = s.get_mut(&id) else { return "[]".to_string() };
        let memos = session.pascal_memos.entry(view).or_default().clone();
        memos.handed_over.set(true);
        // Once a view: every later call of it defers and asks again, and the history has not changed.
        if export && !memos.history_exported.replace(true) { memos.history_json() } else { "[]".to_string() }
    })
}

/// Per view of session `id`, the entries its Pascal memos hold (test support), by view id.
pub fn pascal_memo_sizes(id: u32) -> Vec<(u32, usize)> {
    SESSIONS.with(|s| {
        s.borrow().get(&id).map_or(Vec::new(), |v| {
            let mut out: Vec<(u32, usize)> = v.pascal_memos.iter().map(|(view, m)| (*view, m.entries())).collect();
            out.sort_by_key(|x| x.0);
            out
        })
    })
}

/// Open a journal frame on session `id` (import_path.rs `Journal`).
pub fn memo_mark(id: u32) {
    with_session(id, |s| s.journal.borrow_mut().frames.push(Vec::new()));
}

/// Close the innermost frame, its entries kept (they join the frame around it).
pub fn memo_commit(id: u32) {
    with_session(id, |s| {
        let mut j = s.journal.borrow_mut();
        if let Some(top) = j.frames.pop() {
            if let Some(parent) = j.frames.last_mut() {
                parent.extend(top);
            }
        }
    });
}

/// The `paths` entries of the innermost frame, taken out of their views' memos.
fn take_frame(s: &mut Session) -> Vec<(u32, String, Option<String>)> {
    let top = s.journal.borrow_mut().frames.pop().unwrap_or_default();
    let mut out = Vec::new();
    for (view, key) in top {
        if let Some(m) = s.import_memos.get(&view) {
            if let Some(v) = m.paths.borrow_mut().remove(&key) {
                out.push((view, key, v));
            }
        }
    }
    out
}

/// Close the innermost frame, its entries dropped (a run that deferred), and
/// the `ViaMemos` of `view` with them (what a run that deferred computed may
/// rest on a callback that failed).
pub fn memo_rollback(id: u32, view: u32) {
    with_session(id, |s| {
        take_frame(s);
        if let Some(m) = s.import_memos.get(&view) {
            m.via.clear();
        }
    });
}

/// Check mode, after the reference's run: its entries are taken out (and
/// kept aside), so the kernel's run sees the memo as it was before.
pub fn check_swap(id: u32) {
    with_session(id, |s| {
        let taken = take_frame(s);
        s.journal.borrow_mut().stashed.push(taken);
    });
}

/// Check mode, after the kernel's run: the entries kept aside come back
/// where the kernel made none (`keep_reference`: the kernel deferred or
/// failed, and the memo must hold what the reference's run left), else they go.
pub fn check_end(id: u32, keep_reference: bool) {
    with_session(id, |s| {
        let stashed = s.journal.borrow_mut().stashed.pop().unwrap_or_default();
        if !keep_reference {
            return;
        }
        for (view, key, v) in stashed {
            if let Some(m) = s.import_memos.get(&view) {
                let fresh = !m.paths.borrow().contains_key(&key);
                if fresh {
                    m.paths.borrow_mut().insert(key.clone(), v);
                    m.journaled(&key);
                }
            }
        }
    });
}

/// The entries every view's `ViaMemos` of session `id` holds, and the views (test support).
pub fn via_memo_size(id: u32) -> (usize, usize) {
    SESSIONS.with(|s| {
        s.borrow().get(&id).map_or((0, 0), |v| {
            let views = v.import_memos.values().filter(|m| m.via.entries() > 0).count();
            (views, v.import_memos.values().map(|m| m.via.entries()).sum())
        })
    })
}

/// The keys of `resolveViaImport`'s two keyed memos (`exportedSymbolMemos`
/// and `fileExportIndexes`) per view of session `id`, by view id: test
/// support, so a test can see that an entry one view made is not another's.
pub fn via_memo_keys(id: u32) -> Vec<(u32, Vec<String>)> {
    SESSIONS.with(|s| {
        s.borrow().get(&id).map_or(Vec::new(), |v| {
            let mut out: Vec<(u32, Vec<String>)> = v
                .import_memos
                .iter()
                .map(|(view, m)| {
                    let mut keys: Vec<String> = m.via.exported.borrow().keys().map(|k| format!("exported:{k}")).collect();
                    keys.extend(m.via.indexes.borrow().keys().map(|k| format!("index:{k}")));
                    keys.sort();
                    (*view, keys)
                })
                .collect();
            out.sort_by_key(|x| x.0);
            out
        })
    })
}

/// What a session's import memos hold: views, keys (`importPathMemos` and
/// `cppIncludeSearches` entries), and about how many bytes (test support).
pub fn import_memo_size(id: u32) -> (usize, usize, usize) {
    SESSIONS.with(|s| {
        s.borrow().get(&id).map_or((0, 0, 0), |v| {
            let (mut keys, mut bytes) = (0, 0);
            for m in v.import_memos.values() {
                let (k, b) = m.size();
                keys += k;
                bytes += b;
            }
            (v.import_memos.len(), keys, bytes)
        })
    })
}

/// How many views of a session hold import memos: test support.
pub fn import_memo_views(id: u32) -> usize {
    SESSIONS.with(|s| s.borrow().get(&id).map_or(0, |v| v.import_memos.len()))
}

/// How many answers session `id` keeps (epoch, generation): test support.
pub fn session_sizes(id: u32) -> (usize, usize) {
    SESSIONS.with(|s| s.borrow().get(&id).map_or((0, 0), |v| (v.epoch_answers.len(), v.generation_answers.len())))
}

/// Move session `id` to `epoch` and `generation`, freeing at once what they
/// end. A session the thread holds no state for is left alone (made at its next run).
pub fn enter(id: u32, epoch: u32, generation: u32) {
    if id == 0 {
        return;
    }
    let exists = SESSIONS.with(|s| s.borrow().contains_key(&id));
    if !exists {
        return;
    }
    with_session(id, |s| {
        let mut freed = 0;
        if s.epoch != epoch {
            s.epoch = epoch;
            s.generation = generation;
            freed = s.drop_answers(false);
        } else if s.generation != generation {
            s.generation = generation;
            freed = s.drop_answers(true);
        }
        KEPT.with(|k| k.set(k.get() - freed));
    });
}

/// Drop every answer every session of the thread keeps (the budget is passed).
fn drop_all_answers() {
    SESSIONS.with(|s| {
        for session in s.borrow_mut().values_mut() {
            session.drop_answers(false);
        }
    });
    KEPT.with(|k| k.set(0));
}

/// Keep `answer` under `key` in session `id`, within the thread's budget: an
/// answer larger than the budget is not kept; one that would take the thread
/// past it drops every kept answer of the thread first.
fn keep_answer(id: u32, generation: bool, key: Key, answer: Answer) {
    let bytes = key_bytes(&key) + answer.bytes();
    if bytes > ANSWER_BUDGET {
        return;
    }
    if KEPT.with(Cell::get) + INDEX_KEPT.with(Cell::get) + bytes > ANSWER_BUDGET {
        drop_all_answers();
    }
    with_session(id, |s| {
        let kb = key_bytes(&key);
        let map = if generation { &mut s.generation_answers } else { &mut s.epoch_answers };
        let old = map.insert(key, answer).map_or(0, |o| kb + o.bytes());
        s.bytes = s.bytes + bytes - old;
        KEPT.with(|c| c.set(c.get() + bytes - old));
    });
}

/// Whether the members that answer a file's text (`readFile`, `getFileLines`,
/// `fileContains`) are keyed by the run's text view instead of its view.
fn text_member(m: Member) -> bool {
    matches!(m, Member::ReadFile | Member::GetFileLines | Member::FileContains)
}

/// What one host call returned, copied out of the JavaScript value.
enum HostVal {
    Undefined,
    Null,
    Bool(bool),
    Num(f64),
    Units(Vec<u16>),
    Bytes(Vec<u8>),
}

pub struct JsContext<'a> {
    env: sys::napi_env,
    host: &'a HostFn<'a>,
    session: u32,
    /// Whether the session keeps answers (a resolver's), or is answered by callbacks alone.
    keeps: bool,
    view: u32,
    /// The view the text members are keyed by: views that answer a file's text
    /// with the same functions share it (the route's `textViewOf`).
    text_view: u32,
    presence: u64,
    pub current: Rc<Ref>,
    defer: RefCell<Option<String>>,
    /// Host calls made (test support and the parity counts).
    pub calls: Cell<u32>,
    /// Effects the port returns for the route to perform or compare (`push_effect`).
    pub effects: RefCell<Vec<(Member, String)>>,
    /// `process.cwd()`, asked once per run, when first needed.
    cwd: RefCell<Option<Option<Vec<u16>>>>,
    /// Host calls made per member (test support: which members a run asked).
    member_calls: RefCell<HashMap<u32, u32>>,
}

/// Presence bit: the context's `resolveModuleFile` is `resolveImportPath` on
/// itself (the route sets it for a resolver's own context).
pub const MODULE_FILE_SELF_BIT: u32 = 48;

fn units_to_string(u: &[u16]) -> Result<String, String> {
    String::from_utf16(u).map_err(|_| "a string with a lone surrogate".to_string())
}

/// `"<count>:<items joined by sep>"`, the route's encoding of a string list.
fn counted_list(u: &[u16], sep: char) -> Result<Vec<String>, String> {
    let s = units_to_string(u)?;
    let (count, rest) = s.split_once(':').ok_or("a list without its count")?;
    let count: usize = count.parse().map_err(|_| "a list without its count")?;
    let items: Vec<String> = if count == 0 { Vec::new() } else { rest.split(sep).map(str::to_string).collect() };
    if items.len() != count || (count == 0 && !rest.is_empty()) {
        return Err("a list item holding its separator".into());
    }
    Ok(items)
}

fn counted_lines(u: &[u16]) -> Result<Vec<Vec<u16>>, String> {
    let colon = u.iter().position(|&c| c == b':' as u16).ok_or("lines without their count")?;
    let count: usize = units_to_string(&u[..colon])?.parse().map_err(|_| "lines without their count")?;
    let lines: Vec<Vec<u16>> = u[colon + 1..].split(|&c| c == b'\n' as u16).map(<[u16]>::to_vec).collect();
    if lines.len() != count {
        return Err("a line holding a line feed".into());
    }
    Ok(lines)
}

fn need_str(j: &Json, key: &str) -> Result<String, String> {
    j.get(key).and_then(Json::as_str).map(str::to_string).ok_or_else(|| format!("no string {key}"))
}

fn metadata_of(j: Option<&Json>) -> Result<Option<super::outcome::Metadata>, String> {
    match j {
        None => Ok(None),
        Some(Json::Obj(pairs)) => Ok(Some(pairs.iter().map(|(k, v)| (k.clone(), Some(v.clone()))).collect())),
        Some(_) => Err("metadata that is not an object".into()),
    }
}

/// A `ResolvedRef` written as JSON by the host (without `original`).
pub fn resolved_from_json(j: &Json) -> Result<Resolved, String> {
    let by = need_str(j, "resolvedBy")?;
    let resolved_by = RESOLVED_BY.iter().copied().find(|x| *x == by).ok_or("an unknown resolvedBy")?;
    let edge_kind = match j.get("edgeKind") {
        None => None,
        Some(k) => Some(EDGE_KINDS.iter().copied().find(|x| Some(*x) == k.as_str()).ok_or("an unknown edgeKind")?),
    };
    let also_targets = match j.get("alsoTargets") {
        None => None,
        Some(list) => Some(
            list.as_arr()
                .ok_or("alsoTargets that is not a list")?
                .iter()
                .map(|t| Ok(AlsoTarget { target_node_id: need_str(t, "targetNodeId")?, metadata: metadata_of(t.get("metadata"))? }))
                .collect::<Result<Vec<_>, String>>()?,
        ),
    };
    Ok(Resolved {
        target_node_id: need_str(j, "targetNodeId")?,
        confidence: j.get("confidence").and_then(Json::as_f64).ok_or("no confidence")?,
        resolved_by,
        edge_kind,
        metadata: metadata_of(j.get("metadata"))?,
        by_name: j.get("byName").and_then(Json::as_bool),
        also_targets,
    })
}

/// The reference as the JSON object the host rebuilds an `UnresolvedRef` from.
pub fn ref_json(r: &Ref) -> String {
    let mut pairs = vec![
        ("fromNodeId".to_string(), Json::Str(r.from_node_id.clone())),
        ("referenceName".to_string(), Json::Str(r.reference_name.clone())),
        ("referenceKind".to_string(), Json::Str(r.reference_kind.clone())),
        ("line".to_string(), Json::Num(r.line)),
        ("column".to_string(), Json::Num(r.column)),
        ("filePath".to_string(), Json::Str(r.file_path.clone())),
        ("language".to_string(), Json::Str(r.language.clone())),
    ];
    if let Some(c) = &r.candidates {
        pairs.push(("candidates".into(), Json::Arr(c.iter().map(|s| Json::Str(s.clone())).collect())));
    }
    if let Some(id) = r.row_id {
        pairs.push(("rowId".into(), Json::Num(id)));
    }
    if let Some(t) = &r.name_tail {
        pairs.push(("nameTail".into(), Json::Str(t.clone())));
    }
    Json::Obj(pairs).to_text()
}

impl<'a> JsContext<'a> {
    #[allow(clippy::too_many_arguments)]
    pub fn new(env: &Env, host: &'a HostFn<'a>, session: u32, keeps: bool, view: u32, text_view: u32, presence: u64, current: Rc<Ref>) -> JsContext<'a> {
        JsContext {
            env: env.raw(),
            host,
            session,
            keeps,
            view,
            text_view,
            presence,
            current,
            defer: RefCell::new(None),
            calls: Cell::new(0),
            effects: RefCell::new(Vec::new()),
            cwd: RefCell::new(None),
            member_calls: RefCell::new(HashMap::new()),
        }
    }

    /// How many times the run called `member` on the host (test support).
    pub fn called_member(&self, member: Member) -> u32 {
        self.member_calls.borrow().get(&(member as u32)).copied().unwrap_or(0)
    }

    /// Why the run cannot be answered by the kernel, if a call failed.
    pub fn deferred(&self) -> Option<String> {
        self.defer.borrow().clone()
    }

    fn fail(&self, why: String) {
        let mut d = self.defer.borrow_mut();
        if d.is_none() {
            *d = Some(why);
        }
    }

    /// One host call, its answer copied out under a handle scope of its own.
    fn call(&self, code: u32, a: Option<&str>, b: Option<&str>, c: Option<&str>) -> Option<HostVal> {
        if self.defer.borrow().is_some() {
            return None;
        }
        self.calls.set(self.calls.get() + 1);
        *self.member_calls.borrow_mut().entry(code).or_default() += 1;
        let mut scope = std::ptr::null_mut();
        // SAFETY: `env` is the env of the napi call this context lives in.
        if unsafe { sys::napi_open_handle_scope(self.env, &mut scope) } != sys::Status::napi_ok {
            self.fail("no handle scope".into());
            return None;
        }
        let out = (|| -> std::result::Result<HostVal, String> {
            let args = FnArgs::from((code, a.map(str::to_string), b.map(str::to_string), c.map(str::to_string)));
            let v = self.host.call(args).map_err(|e| format!("host call {code} failed: {}", e.reason))?;
            let t = v.get_type().map_err(|e| e.reason.clone())?;
            // SAFETY: each cast matches the type just read.
            unsafe {
                Ok(match t {
                    ValueType::Undefined => HostVal::Undefined,
                    ValueType::Null => HostVal::Null,
                    ValueType::Boolean => HostVal::Bool(v.cast::<bool>().map_err(|e| e.reason.clone())?),
                    ValueType::Number => HostVal::Num(v.cast::<f64>().map_err(|e| e.reason.clone())?),
                    ValueType::String => HostVal::Units(v.cast::<Utf16String>().map_err(|e| e.reason.clone())?.to_vec()),
                    ValueType::Object => HostVal::Bytes(v.cast::<BufferSlice>().map_err(|e| e.reason.clone())?.to_vec()),
                    other => return Err(format!("host answered a {other}")),
                })
            }
        })();
        // SAFETY: closes the scope opened above.
        unsafe { sys::napi_close_handle_scope(self.env, scope) };
        match out {
            Ok(v) => Some(v),
            Err(why) => {
                self.fail(why);
                None
            }
        }
    }

    fn view_of(&self, member: Member) -> u32 {
        if text_member(member) { self.text_view } else { self.view }
    }

    fn cached(&self, member: Member, key: &str) -> Option<Answer> {
        if !self.keeps || member.keep() == Keep::Never {
            return None;
        }
        let k = (self.view_of(member), member, key.to_string());
        with_session(self.session, |s| match member.keep() {
            Keep::Generation => s.generation_answers.get(&k).cloned(),
            _ => s.epoch_answers.get(&k).cloned(),
        })
    }

    fn keep(&self, member: Member, key: &str, answer: Answer) {
        if !self.keeps || self.defer.borrow().is_some() {
            return;
        }
        let keep = member.keep();
        if keep == Keep::Never {
            return;
        }
        keep_answer(self.session, keep == Keep::Generation, (self.view_of(member), member, key.to_string()), answer);
    }

    fn key(args: &[Option<&str>]) -> String {
        let mut k = String::new();
        for a in args {
            match a {
                Some(s) => {
                    k.push('\u{1}');
                    k.push_str(s);
                }
                None => k.push('\u{2}'),
            }
        }
        k
    }

    fn nodes_of(&self, v: Option<HostVal>) -> Nodes {
        match v {
            Some(HostVal::Bytes(b)) => match decode_nodes(&b) {
                Ok(n) => Rc::new(NodeList::new(n)),
                Err(why) => {
                    self.fail(why);
                    Rc::new(NodeList::new(Vec::new()))
                }
            },
            Some(_) => {
                self.fail("a node list that is not a buffer".into());
                Rc::new(NodeList::new(Vec::new()))
            }
            None => Rc::new(NodeList::new(Vec::new())),
        }
    }

    fn nodes(&self, member: Member, args: [Option<&str>; 3]) -> Nodes {
        let key = Self::key(&args);
        if let Some(Answer::Nodes(n)) = self.cached(member, &key) {
            return n;
        }
        let v = self.call(member as u32, args[0], args[1], args[2]);
        let n = self.nodes_of(v);
        self.keep(member, &key, Answer::Nodes(n.clone()));
        n
    }

    fn opt_nodes(&self, member: Member, args: [Option<&str>; 3]) -> Option<Nodes> {
        self.has(member).then(|| self.nodes(member, args))
    }

    fn boolean(&self, member: Member, args: [Option<&str>; 3]) -> bool {
        let key = Self::key(&args);
        if let Some(Answer::Bool(b)) = self.cached(member, &key) {
            return b;
        }
        let b = match self.call(member as u32, args[0], args[1], args[2]) {
            Some(HostVal::Bool(b)) => b,
            Some(_) => {
                self.fail(format!("{} answered no boolean", member.name()));
                false
            }
            None => false,
        };
        self.keep(member, &key, Answer::Bool(b));
        b
    }

    fn opt_bool(&self, member: Member, args: [Option<&str>; 3]) -> Option<bool> {
        self.has(member).then(|| self.boolean(member, args))
    }

    fn string_or_null(&self, member: Member, args: [Option<&str>; 3]) -> Option<String> {
        let key = Self::key(&args);
        if let Some(Answer::Str(s)) = self.cached(member, &key) {
            return s;
        }
        let s = match self.call(member as u32, args[0], args[1], args[2]) {
            Some(HostVal::Units(u)) => units_to_string(&u).map_err(|e| self.fail(e)).ok(),
            Some(HostVal::Null) => None,
            Some(_) => {
                self.fail(format!("{} answered no string", member.name()));
                None
            }
            None => None,
        };
        self.keep(member, &key, Answer::Str(s.clone()));
        s
    }

    fn strings(&self, member: Member, args: [Option<&str>; 3]) -> Strings {
        let key = Self::key(&args);
        if let Some(Answer::Strings(s)) = self.cached(member, &key) {
            return s;
        }
        let s = match self.call(member as u32, args[0], args[1], args[2]) {
            Some(HostVal::Units(u)) => counted_list(&u, '\0').unwrap_or_else(|e| {
                self.fail(e);
                Vec::new()
            }),
            Some(_) => {
                self.fail(format!("{} answered no list", member.name()));
                Vec::new()
            }
            None => Vec::new(),
        };
        let s = Rc::new(s);
        self.keep(member, &key, Answer::Strings(s.clone()));
        s
    }

    /// A member's JSON answer, kept as it is.
    fn json_value(&self, member: Member, args: [Option<&str>; 3]) -> Option<JsonText> {
        let key = Self::key(&args);
        if let Some(Answer::Json(j)) = self.cached(member, &key) {
            return j;
        }
        let j = self.fetch_json(member, args);
        self.keep(member, &key, Answer::Json(j.clone()));
        j
    }

    /// A member's JSON answer, asked every time: for a caller that keeps what it reads from it.
    fn fetch_json(&self, member: Member, args: [Option<&str>; 3]) -> Option<JsonText> {
        self.fetch_identified(member, args).map(|(_, j)| j)
    }

    /// A member's JSON answer and the identity of the object it was written
    /// from: the module configuration members are written `<id>\u{1}<json>`
    /// (kernel-route.ts), every other member as JSON alone (identity 0).
    fn fetch_identified(&self, member: Member, args: [Option<&str>; 3]) -> Option<(u64, JsonText)> {
        let identified = matches!(member, Member::GetProjectAliases | Member::GetNearestAliases | Member::GetWorkspacePackages);
        match self.call(member as u32, args[0], args[1], args[2]) {
            Some(HostVal::Units(u)) => units_to_string(&u).map_err(|e| self.fail(e)).ok().map(|s| match s.split_once('\u{1}') {
                Some((id, json)) if identified && !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()) => (id.parse().unwrap_or(0), JsonText(json.into())),
                _ => (0, JsonText(s.into())),
            }),
            Some(HostVal::Null) => None,
            Some(_) => {
                self.fail(format!("{} answered no JSON", member.name()));
                None
            }
            None => None,
        }
    }

    fn parsed(&self, text: Option<JsonText>) -> Option<Json> {
        text.and_then(|t| t.parse().map_err(|e| self.fail(e)).ok())
    }

    /// A module configuration member's answer with its identity, kept for the
    /// epoch (under a key of its own beside the member's JSON answer).
    fn identified(&self, member: Member, args: [Option<&str>; 3]) -> Option<(u64, JsonText)> {
        let key = format!("\u{4}{}", Self::key(&args));
        if let Some(Answer::Memo(v, _)) = self.cached(member, &key) {
            if let Some(hit) = v.downcast_ref::<Option<(u64, JsonText)>>() {
                return hit.clone();
            }
        }
        let got = self.fetch_identified(member, args);
        let bytes = got.as_ref().map_or(0, |(_, j)| j.0.len());
        self.keep(member, &key, Answer::Memo(Rc::new(got.clone()), bytes));
        got
    }

    /// The value parsed from `text`, once per epoch per identity (`kind`: 0 an
    /// alias map, 1 workspace packages).
    fn parse_once<T: 'static>(&self, kind: u8, id: u64, text: &JsonText, parse: impl FnOnce(&Json) -> Result<T, String>) -> Result<Rc<T>, String> {
        if self.keeps && id != 0 {
            let hit = with_session(self.session, |s| s.parsed.get(&(kind, id)).cloned());
            if let Some(v) = hit.and_then(|v| v.downcast::<T>().ok()) {
                return Ok(v);
            }
        }
        let v = Rc::new(text.parse().and_then(|j| parse(&j))?);
        if self.keeps && id != 0 {
            let any: Rc<dyn std::any::Any> = v.clone();
            with_session(self.session, |s| s.parsed.insert((kind, id), any));
        }
        Ok(v)
    }

    fn helper(&self, index: u32, arg: Option<&str>) -> Option<HostVal> {
        self.call(HELPER_BASE + index, arg, None, None)
    }

    fn text(&self, member: Member, args: [Option<&str>; 3]) -> Option<Text> {
        let key = Self::key(&args);
        if let Some(Answer::Text(t)) = self.cached(member, &key) {
            return t;
        }
        let t = match self.call(member as u32, args[0], args[1], args[2]) {
            Some(HostVal::Units(u)) => Some(Rc::new(super::synth_utils::SourceText::new(u))),
            Some(HostVal::Null) => None,
            Some(_) => {
                self.fail(format!("{} answered no text", member.name()));
                None
            }
            None => None,
        };
        self.keep(member, &key, Answer::Text(t.clone()));
        t
    }
}

/// An `iterateNodesByKind` stream: chunks of the route's iterator, ended at the end or when dropped.
struct JsIter<'c, 'a> {
    ctx: &'c JsContext<'a>,
    id: String,
    chunk: std::vec::IntoIter<Rc<Node>>,
    done: bool,
}

impl Iterator for JsIter<'_, '_> {
    type Item = Rc<Node>;
    fn next(&mut self) -> Option<Rc<Node>> {
        loop {
            if let Some(n) = self.chunk.next() {
                return Some(n);
            }
            if self.done {
                return None;
            }
            let v = self.ctx.call(ITER_NEXT, Some(&self.id), None, None);
            let nodes = self.ctx.nodes_of(v);
            if nodes.is_empty() {
                self.done = true;
                return None;
            }
            self.chunk = nodes.to_vec().into_iter();
        }
    }
}

impl Drop for JsIter<'_, '_> {
    fn drop(&mut self) {
        if !self.done {
            self.ctx.call(ITER_END, Some(&self.id), None, None);
        }
    }
}

impl Context for JsContext<'_> {
    fn has(&self, member: Member) -> bool {
        self.presence & (1u64 << (member as u32)) != 0
    }

    fn get_nodes_in_file(&self, file_path: &str) -> Nodes {
        self.nodes(Member::GetNodesInFile, [Some(file_path), None, None])
    }
    fn file_has_exported_node(&self, file_path: &str) -> Option<bool> {
        self.opt_bool(Member::FileHasExportedNode, [Some(file_path), None, None])
    }
    fn get_exported_nodes_in_file(&self, file_path: &str) -> Option<Nodes> {
        self.opt_nodes(Member::GetExportedNodesInFile, [Some(file_path), None, None])
    }
    fn get_nodes_in_file_named(&self, file_path: &str, name: &str) -> Option<Nodes> {
        self.opt_nodes(Member::GetNodesInFileNamed, [Some(file_path), Some(name), None])
    }
    fn get_nodes_by_name(&self, name: &str) -> Nodes {
        self.nodes(Member::GetNodesByName, [Some(name), None, None])
    }
    fn is_absent_name(&self, name: &str) -> Option<bool> {
        self.opt_bool(Member::IsAbsentName, [Some(name), None, None])
    }
    fn get_nodes_by_qualified_name(&self, qualified_name: &str) -> Nodes {
        self.nodes(Member::GetNodesByQualifiedName, [Some(qualified_name), None, None])
    }
    fn get_nodes_by_kind(&self, kind: &str) -> Nodes {
        self.nodes(Member::GetNodesByKind, [Some(kind), None, None])
    }
    fn iterate_nodes_by_kind<'s>(&'s self, kind: &str) -> Option<Box<dyn Iterator<Item = Rc<Node>> + 's>> {
        if !self.has(Member::IterateNodesByKind) {
            return None;
        }
        let id = match self.call(Member::IterateNodesByKind as u32, Some(kind), None, None) {
            Some(HostVal::Num(n)) => n.to_string(),
            Some(_) => {
                self.fail("iterateNodesByKind answered no iterator".into());
                return Some(Box::new(std::iter::empty()));
            }
            None => return Some(Box::new(std::iter::empty())),
        };
        Some(Box::new(JsIter { ctx: self, id, chunk: Vec::new().into_iter(), done: false }))
    }
    fn file_exists(&self, file_path: &str) -> bool {
        self.boolean(Member::FileExists, [Some(file_path), None, None])
    }
    fn read_file(&self, file_path: &str) -> Option<Text> {
        self.text(Member::ReadFile, [Some(file_path), None, None])
    }
    fn note_module_config_file(&self, file_path: &str) -> Option<()> {
        self.has(Member::NoteModuleConfigFile).then(|| {
            self.call(Member::NoteModuleConfigFile as u32, Some(file_path), None, None);
        })
    }
    fn file_contains(&self, file_path: &str, needle: &str) -> Option<bool> {
        self.opt_bool(Member::FileContains, [Some(file_path), Some(needle), None])
    }
    fn scan_file(&self, file_path: &str) -> Option<Option<Text>> {
        self.has(Member::ScanFile).then(|| self.text(Member::ScanFile, [Some(file_path), None, None]))
    }
    fn get_file_lines(&self, file_path: &str) -> Option<Option<Lines>> {
        if !self.has(Member::GetFileLines) {
            return None;
        }
        let key = Self::key(&[Some(file_path)]);
        if let Some(Answer::Lines(l)) = self.cached(Member::GetFileLines, &key) {
            return Some(l);
        }
        let l = match self.call(Member::GetFileLines as u32, Some(file_path), None, None) {
            Some(HostVal::Units(u)) => counted_lines(&u).map(Rc::new).map_err(|e| self.fail(e)).ok(),
            Some(HostVal::Null) => None,
            Some(_) => {
                self.fail("getFileLines answered no lines".into());
                None
            }
            None => None,
        };
        self.keep(Member::GetFileLines, &key, Answer::Lines(l.clone()));
        Some(l)
    }
    fn get_method_matches(&self, type_name: &str, method_name: &str, language: &str) -> Option<Nodes> {
        self.opt_nodes(Member::GetMethodMatches, [Some(type_name), Some(method_name), Some(language)])
    }
    fn get_project_root(&self) -> String {
        self.string_or_null(Member::GetProjectRoot, [None, None, None]).unwrap_or_else(|| {
            self.fail("getProjectRoot answered no string".into());
            String::new()
        })
    }
    fn get_all_files(&self) -> Strings {
        self.strings(Member::GetAllFiles, [None, None, None])
    }
    fn get_nodes_by_lower_name(&self, lower_name: &str) -> Nodes {
        self.nodes(Member::GetNodesByLowerName, [Some(lower_name), None, None])
    }
    fn get_node_names_of_kinds(&self, language: &str, kinds: &[&str]) -> Option<Strings> {
        let kinds = kinds.join("\0");
        self.has(Member::GetNodeNamesOfKinds).then(|| self.strings(Member::GetNodeNamesOfKinds, [Some(language), Some(&kinds), None]))
    }
    fn get_node_names_of_language_kinds(&self, language: &str, kinds: &[&str]) -> Option<Strings> {
        let kinds = kinds.join("\0");
        self.has(Member::GetNodeNamesOfLanguageKinds)
            .then(|| self.strings(Member::GetNodeNamesOfLanguageKinds, [Some(language), Some(&kinds), None]))
    }
    fn remember_node(&self, node: &Node) -> Option<()> {
        self.has(Member::RememberNode).then(|| {
            let (h, i) = (node.origin.handle.to_string(), node.origin.index.to_string());
            self.call(Member::RememberNode as u32, Some(&h), Some(&i), None);
        })
    }
    fn get_supertypes(&self, type_name: &str, language: &str) -> Option<Strings> {
        self.has(Member::GetSupertypes).then(|| {
            // A list of names, as JSON (a name may hold any character).
            let key = Self::key(&[Some(type_name), Some(language)]);
            if let Some(Answer::Strings(s)) = self.cached(Member::GetSupertypes, &key) {
                return s;
            }
            let v = self.fetch_json(Member::GetSupertypes, [Some(type_name), Some(language), None]);
            let s = Rc::new(self.parsed(v).and_then(|j| j.strings()).unwrap_or_default());
            self.keep(Member::GetSupertypes, &key, Answer::Strings(s.clone()));
            s
        })
    }
    fn get_supertype_nodes(&self, id: &str) -> Option<Nodes> {
        self.opt_nodes(Member::GetSupertypeNodes, [Some(id), None, None])
    }
    fn get_superclass_nodes(&self, id: &str) -> Option<Nodes> {
        self.opt_nodes(Member::GetSuperclassNodes, [Some(id), None, None])
    }
    fn get_node_by_id(&self, id: &str) -> Option<Option<Rc<Node>>> {
        if !self.has(Member::GetNodeById) {
            return None;
        }
        let key = Self::key(&[Some(id)]);
        if let Some(Answer::Node(n)) = self.cached(Member::GetNodeById, &key) {
            return Some(Some(n));
        }
        let n = match self.call(Member::GetNodeById as u32, Some(id), None, None) {
            Some(HostVal::Null) => None,
            v @ Some(HostVal::Bytes(_)) => {
                let list = self.nodes_of(v);
                match list.len() {
                    1 => Some(list[0].clone()),
                    0 => None, // a failed decode (already noted)
                    _ => {
                        self.fail("getNodeById answered several nodes".into());
                        None
                    }
                }
            }
            Some(_) => {
                self.fail("getNodeById answered no node".into());
                None
            }
            None => None,
        };
        if let Some(n) = &n {
            self.keep(Member::GetNodeById, &key, Answer::Node(n.clone()));
        }
        Some(n)
    }
    fn get_import_mappings(&self, file_path: &str, language: &str) -> Mappings {
        let key = Self::key(&[Some(file_path), Some(language)]);
        if let Some(Answer::Mappings(m)) = self.cached(Member::GetImportMappings, &key) {
            return m;
        }
        let v = self.fetch_json(Member::GetImportMappings, [Some(file_path), Some(language), None]);
        let list = self.parsed(v).and_then(|j| {
            j.as_arr()?
                .iter()
                .map(|m| {
                    Some(ImportMapping {
                        local_name: m.get("localName")?.as_str()?.into(),
                        exported_name: m.get("exportedName")?.as_str()?.into(),
                        source: m.get("source")?.as_str()?.into(),
                        is_default: m.get("isDefault")?.as_bool()?,
                        is_namespace: m.get("isNamespace")?.as_bool()?,
                        resolved_path: m.get("resolvedPath").and_then(Json::as_str).map(str::to_string),
                    })
                })
                .collect::<Option<Vec<_>>>()
        });
        let list = Rc::new(super::import_lookup::ImportList::new(list.unwrap_or_else(|| {
            self.fail("import mappings of an unexpected shape".into());
            Vec::new()
        })));
        self.keep(Member::GetImportMappings, &key, Answer::Mappings(list.clone()));
        list
    }
    fn resolve_import(&self, r: &Ref) -> Option<Option<Resolved>> {
        if !self.has(Member::ResolveImport) {
            return None;
        }
        // The run's own reference unchanged: the route hands the caller's own
        // object to the member (identity-keyed memos and `original` stay the
        // caller's). Any other reference is rebuilt from JSON.
        let v = if *r == *self.current {
            self.fetch_json(Member::ResolveImport, [None, Some("current"), None])
        } else {
            let json = ref_json(r);
            self.fetch_json(Member::ResolveImport, [Some(&json), None, None])
        };
        Some(self.parsed(v).and_then(|j| resolved_from_json(&j).map_err(|e| self.fail(e)).ok()))
    }
    fn is_out_of_repo_import(&self, source: &str, from_file: &str, language: &str) -> Option<bool> {
        self.opt_bool(Member::IsOutOfRepoImport, [Some(source), Some(from_file), Some(language)])
    }
    fn resolve_module_file(&self, source: &str, from_file: &str, language: &str) -> Option<Option<String>> {
        self.has(Member::ResolveModuleFile).then(|| self.string_or_null(Member::ResolveModuleFile, [Some(source), Some(from_file), Some(language)]))
    }
    fn is_declared_package(&self, source: &str, from_file: &str) -> Option<bool> {
        self.opt_bool(Member::IsDeclaredPackage, [Some(source), Some(from_file), None])
    }
    fn is_indexed_file(&self, file_path: &str) -> Option<bool> {
        self.opt_bool(Member::IsIndexedFile, [Some(file_path), None, None])
    }
    fn get_project_aliases(&self) -> Option<Option<JsonText>> {
        self.has(Member::GetProjectAliases).then(|| self.json_value(Member::GetProjectAliases, [None, None, None]))
    }
    fn get_nearest_aliases(&self, from_file: &str) -> Option<Option<JsonText>> {
        self.has(Member::GetNearestAliases).then(|| self.json_value(Member::GetNearestAliases, [Some(from_file), None, None]))
    }
    fn get_php_web_root(&self, from_file: &str) -> Option<Option<String>> {
        self.has(Member::GetPhpWebRoot).then(|| self.string_or_null(Member::GetPhpWebRoot, [Some(from_file), None, None]))
    }
    fn get_go_package_dir(&self, import_path: &str, from_file: Option<&str>) -> Option<Option<String>> {
        self.has(Member::GetGoPackageDir).then(|| self.string_or_null(Member::GetGoPackageDir, [Some(import_path), from_file, None]))
    }
    fn get_workspace_packages(&self) -> Option<Option<JsonText>> {
        self.has(Member::GetWorkspacePackages).then(|| self.json_value(Member::GetWorkspacePackages, [None, None, None]))
    }
    fn get_re_exports(&self, file_path: &str, language: &str) -> Option<Rc<Vec<ReExport>>> {
        if !self.has(Member::GetReExports) {
            return None;
        }
        let key = Self::key(&[Some(file_path), Some(language)]);
        if let Some(Answer::ReExports(r)) = self.cached(Member::GetReExports, &key) {
            return Some(r);
        }
        let v = self.fetch_json(Member::GetReExports, [Some(file_path), Some(language), None]);
        let list = self.parsed(v).and_then(|j| {
            j.as_arr()?
                .iter()
                .map(|r| {
                    let source = r.get("source")?.as_str()?.to_string();
                    Some(match r.get("kind")?.as_str()? {
                        "named" => ReExport::Named {
                            exported_name: r.get("exportedName")?.as_str()?.into(),
                            original_name: r.get("originalName")?.as_str()?.into(),
                            source,
                        },
                        "wildcard" => ReExport::Wildcard { source },
                        "namespace" => ReExport::Namespace { exported_name: r.get("exportedName")?.as_str()?.into(), source },
                        _ => return None,
                    })
                })
                .collect::<Option<Vec<_>>>()
        });
        let list = Rc::new(list.unwrap_or_else(|| {
            self.fail("re-exports of an unexpected shape".into());
            Vec::new()
        }));
        self.keep(Member::GetReExports, &key, Answer::ReExports(list.clone()));
        Some(list)
    }
    fn list_directories(&self, relative_path: &str) -> Option<Strings> {
        self.has(Member::ListDirectories).then(|| self.strings(Member::ListDirectories, [Some(relative_path), None, None]))
    }
    fn get_cpp_include_dirs(&self) -> Option<Strings> {
        self.has(Member::GetCppIncludeDirs).then(|| self.strings(Member::GetCppIncludeDirs, [None, None, None]))
    }
    fn get_cargo_crates(&self) -> Option<Rc<Vec<(String, String)>>> {
        if !self.has(Member::GetCargoCrates) {
            return None;
        }
        let key = Self::key(&[]);
        if let Some(Answer::Pairs(p)) = self.cached(Member::GetCargoCrates, &key) {
            return Some(p);
        }
        let v = self.fetch_json(Member::GetCargoCrates, [None, None, None]);
        let pairs = self.parsed(v).and_then(|j| {
            j.get("$map")?
                .as_arr()?
                .iter()
                .map(|p| {
                    let p = p.as_arr()?;
                    Some((p.first()?.as_str()?.to_string(), p.get(1)?.as_str()?.to_string()))
                })
                .collect::<Option<Vec<_>>>()
        });
        let pairs = Rc::new(pairs.unwrap_or_else(|| {
            self.fail("cargo crates of an unexpected shape".into());
            Vec::new()
        }));
        self.keep(Member::GetCargoCrates, &key, Answer::Pairs(pairs.clone()));
        Some(pairs)
    }
    fn get_cpp_include_nodes(&self) -> Option<Rc<Vec<CppIncludeNode>>> {
        if !self.has(Member::GetCppIncludeNodes) {
            return None;
        }
        let v = self.json_value(Member::GetCppIncludeNodes, [None, None, None]);
        let list = self.parsed(v).and_then(|j| {
            j.as_arr()?
                .iter()
                .map(|n| {
                    Some(CppIncludeNode {
                        id: n.get("id")?.as_str()?.into(),
                        name: n.get("name")?.as_str()?.into(),
                        file_path: n.get("filePath")?.as_str()?.into(),
                        language: n.get("language")?.as_str()?.into(),
                        start_line: n.get("startLine")?.as_f64()?,
                        start_column: n.get("startColumn")?.as_f64()?,
                    })
                })
                .collect::<Option<Vec<_>>>()
        });
        Some(Rc::new(list.unwrap_or_else(|| {
            self.fail("include nodes of an unexpected shape".into());
            Vec::new()
        })))
    }

    fn resolve_cpp_aliased_type(&self, raw_type: &str) -> Option<Option<CppAliasedType>> {
        let code = HELPER_BASE; // HELPERS[0]
        match self.call(code, Some(raw_type), None, None) {
            Some(HostVal::Undefined) | None => None,
            Some(HostVal::Null) => Some(None),
            Some(HostVal::Units(u)) => {
                let parsed = units_to_string(&u).and_then(|s| json::parse(&s)).and_then(|j| {
                    Ok(CppAliasedType {
                        target: j.get("target").and_then(Json::strings).ok_or("no target")?,
                        rest: j.get("rest").and_then(Json::strings).ok_or("no rest")?,
                        scope: need_str(&j, "scope")?,
                        pointer: j.get("pointer").and_then(Json::as_bool).ok_or("no pointer")?,
                        class_template: j.get("classTemplate").and_then(Json::as_bool).ok_or("no classTemplate")?,
                    })
                });
                match parsed {
                    Ok(t) => Some(Some(t)),
                    Err(e) => {
                        self.fail(e);
                        None
                    }
                }
            }
            Some(_) => {
                self.fail("resolveCppAliasedType answered an unexpected value".into());
                None
            }
        }
    }

    fn project_aliases(&self) -> Option<Option<Result<Rc<super::module_config::AliasMap>, String>>> {
        if !self.has(Member::GetProjectAliases) {
            return None;
        }
        Some(self.identified(Member::GetProjectAliases, [None, None, None]).map(|(id, t)| self.parse_once(0, id, &t, |j| super::module_config::AliasMap::from_json(id, j))))
    }
    fn nearest_aliases(&self, from_file: &str) -> Option<Option<Result<Rc<super::module_config::AliasMap>, String>>> {
        if !self.has(Member::GetNearestAliases) {
            return None;
        }
        Some(self.identified(Member::GetNearestAliases, [Some(from_file), None, None]).map(|(id, t)| self.parse_once(0, id, &t, |j| super::module_config::AliasMap::from_json(id, j))))
    }
    fn workspace_packages(&self) -> Option<Option<Result<Rc<super::module_config::WorkspacePackages>, String>>> {
        if !self.has(Member::GetWorkspacePackages) {
            return None;
        }
        Some(self.identified(Member::GetWorkspacePackages, [None, None, None]).map(|(id, t)| self.parse_once(1, id, &t, |j| super::module_config::WorkspacePackages::from_json(id, j))))
    }
    fn process_cwd(&self) -> Option<Vec<u16>> {
        if let Some(c) = self.cwd.borrow().as_ref() {
            return c.clone();
        }
        let c = match self.helper(1, None) {
            Some(HostVal::Units(u)) => Some(u),
            Some(_) => {
                self.fail("processCwd answered no string".into());
                None
            }
            None => None,
        };
        *self.cwd.borrow_mut() = Some(c.clone());
        c
    }
    fn drive_cwd(&self, device: &[u16]) -> Option<Option<Vec<u16>>> {
        let device = String::from_utf16(device).ok()?;
        match self.helper(2, Some(&device)) {
            Some(HostVal::Units(u)) => Some(Some(u)),
            Some(HostVal::Undefined) | Some(HostVal::Null) => Some(None),
            Some(_) => {
                self.fail("driveCwd answered no string".into());
                None
            }
            None => None,
        }
    }
    fn seam_memos(&self) -> Option<Rc<super::seam_gates::SeamMemos>> {
        if !self.keeps {
            return None;
        }
        let view = self.view;
        Some(with_session(self.session, |s| s.seam_memos.entry(view).or_default().clone()))
    }
    fn import_memos(&self) -> Option<Rc<super::import_path::ImportMemos>> {
        if !self.keeps {
            return None;
        }
        let view = self.view;
        Some(with_session(self.session, |s| {
            let journal = s.journal.clone();
            s.import_memos
                .entry(view)
                .or_insert_with(|| {
                    let m = super::import_path::ImportMemos::default();
                    *m.journal.borrow_mut() = Some((view, journal));
                    Rc::new(m)
                })
                .clone()
        }))
    }
    fn pascal_memos(&self) -> Option<Rc<super::pascal_scope::PascalMemos>> {
        if !self.keeps {
            return None;
        }
        let view = self.view;
        Some(with_session(self.session, |s| s.pascal_memos.entry(view).or_default().clone()))
    }
    fn helper(&self, h: Helper, arg: &str) -> Option<Option<Json>> {
        match self.call(HELPER_BASE + h as u32, Some(arg), None, None) {
            None => None,
            Some(HostVal::Undefined) => Some(None),
            Some(HostVal::Null) => Some(Some(Json::Null)),
            Some(HostVal::Units(u)) => match units_to_string(&u).and_then(|s| json::parse(&s)) {
                Ok(j) => Some(Some(j)),
                Err(e) => {
                    self.fail(format!("{} answered no JSON: {e}", h.name()));
                    None
                }
            },
            Some(_) => {
                self.fail(format!("{} answered an unexpected value", h.name()));
                None
            }
        }
    }
    fn failed(&self) -> bool {
        self.defer.borrow().is_some()
    }
    fn push_effect(&self, member: Member, arg: &str) {
        self.effects.borrow_mut().push((member, arg.to_string()));
    }
    fn module_file_is_self(&self) -> bool {
        self.presence & (1u64 << MODULE_FILE_SELF_BIT) != 0
    }

    // A port's per-file value is kept beside `readFile`'s answer: under the
    // text view, with `readFile`'s rule (the epoch), within the budget. The key
    // starts with a unit no member's key starts with (`key` writes 1 or 2 first).
    fn file_memo(&self, kind: &'static str, file: &str) -> Option<Rc<dyn std::any::Any>> {
        match self.cached(Member::ReadFile, &format!("\u{3}{kind}\u{0}{file}")) {
            Some(Answer::Memo(v, _)) => Some(v),
            _ => None,
        }
    }
    fn keep_file_memo(&self, kind: &'static str, file: &str, value: Rc<dyn std::any::Any>, bytes: usize) {
        self.keep(Member::ReadFile, &format!("\u{3}{kind}\u{0}{file}"), Answer::Memo(value, bytes));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn counted_lists_are_exact() {
        assert_eq!(counted_list(&u("0:"), '\0').unwrap(), Vec::<String>::new());
        assert_eq!(counted_list(&u("1:"), '\0').unwrap(), vec![String::new()]);
        assert_eq!(counted_list(&u("2:a\0b"), '\0').unwrap(), vec!["a".to_string(), "b".to_string()]);
        assert!(counted_list(&u("1:a\0b"), '\0').is_err());
        assert!(counted_list(&u("a\0b"), '\0').is_err());
        assert_eq!(counted_lines(&u("2:a\r\nb")).unwrap(), vec![u("a\r"), u("b")]);
        assert!(counted_lines(&u("1:a\nb")).is_err());
        assert!(units_to_string(&[0xD800]).is_err());
    }

    #[test]
    fn sessions_keep_apart_and_epochs_drop() {
        with_session(9001, |_| ());
        enter(9001, 1, 1);
        keep_answer(9001, false, (1, Member::GetNodesByName, "x".into()), Answer::Bool(true));
        keep_answer(9001, true, (1, Member::GetSupertypes, "x".into()), Answer::Bool(true));
        assert_eq!(session_sizes(9001), (1, 1));
        assert_eq!(session_sizes(9002), (0, 0));
        enter(9001, 1, 2);
        assert_eq!(session_sizes(9001), (1, 0));
        enter(9001, 2, 2);
        assert_eq!(session_sizes(9001), (0, 0));
        drop_session(9001);
        assert_eq!(kept_bytes(), 0);
    }

    /// What a thread keeps stays within the budget, whatever the sessions ask; an
    /// answer larger than the budget is never kept; ending a session frees its bytes.
    #[test]
    fn the_budget_holds() {
        let text = |units: usize| Answer::Text(Some(Rc::new(super::super::synth_utils::SourceText::new(vec![b'x' as u16; units]))));
        let mb = 1 << 20;
        let mut most = 0;
        for i in 0..200u32 {
            keep_answer(7000 + i % 3, false, (1, Member::ReadFile, format!("f{i}")), text(mb / 2));
            assert!(kept_bytes() <= ANSWER_BUDGET, "{} kept at {i}", kept_bytes());
            most = most.max(kept_bytes());
        }
        assert!(most > ANSWER_BUDGET - 2 * mb, "the budget is used, not emptied at every answer");
        let before = kept_bytes();
        keep_answer(7000, false, (1, Member::ReadFile, "huge".into()), text(ANSWER_BUDGET));
        assert_eq!(kept_bytes(), before, "an answer larger than the budget is not kept");
        for i in 0..3 {
            drop_session(7000 + i);
        }
        assert_eq!(kept_bytes(), 0);
        // Freed at once when the epoch moves.
        with_session(7100, |_| ());
        enter(7100, 1, 1);
        keep_answer(7100, false, (1, Member::ReadFile, "a".into()), text(1000));
        assert!(kept_bytes() > 2000);
        enter(7100, 2, 1);
        assert_eq!(kept_bytes(), 0);
        drop_session(7100);
    }

    /// A port's per-file value (`file_memo`) is kept as `readFile`'s answer is:
    /// counted in the budget, freed at once when the epoch moves, never by a
    /// generation alone.
    #[test]
    fn a_file_memo_goes_with_the_epoch() {
        with_session(7200, |_| ());
        enter(7200, 1, 1);
        let memo = Answer::Memo(Rc::new(5u32), 4000);
        keep_answer(7200, false, (1, Member::ReadFile, "\u{3}cppNonCodeLines\u{0}a.cc".into()), memo);
        assert_eq!(session_sizes(7200), (1, 0));
        assert!(kept_bytes() >= 4000);
        enter(7200, 1, 2);
        assert_eq!(session_sizes(7200), (1, 0), "a generation keeps it");
        enter(7200, 2, 2);
        assert_eq!(session_sizes(7200), (0, 0), "the epoch frees it");
        assert_eq!(kept_bytes(), 0);
        drop_session(7200);
    }
}
