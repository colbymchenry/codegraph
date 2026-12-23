//! What keeps the Pascal scope's port in time proportional to the references
//! it answers (see `pascal_scope.rs`): indexes the reference does not keep,
//! each a pure function of a file's lines, of the context's lists or of a
//! set of overloads, so none is observable; each answer is the one the
//! reference's own pass gives.
//!
//! - **Routine headers**: `routineHeaderAt` reads a file's header list from
//!   its start for each reference; the port keeps, per header, the last
//!   routine header at or before it, and finds a line's by binary search.
//! - **A routine's own declarations** (`localTypeText`, `declaredAsLocal`,
//!   `declaredInRoutine`): the reference reads every line from the routine's
//!   header down to the reference for each reference. The port keeps, per
//!   file, the lines each word is written on (`\bname\b` of a name of word
//!   units holds exactly on those lines), and, per name, the lines on which
//!   the declaration's pattern holds, each read once; a reference asks the
//!   last of those at or above it, and the nested routines' spans that do not
//!   hold the reference (a merge-sort tree of the spans' ends) say whether a
//!   line is left out.
//! - **Overloads** (`gatePascalCall`'s set of a unit's routines of a name,
//!   `pascalOverloadFor` and `overloadByArity`'s routines of one qualified
//!   name): the reference filters the whole set and reads each one's
//!   parameters for each call. The port keeps each set with its ranges and,
//!   per argument count, the first routines each choice takes.
//! - **Used units**: a name looked up in the units a file uses, last first,
//!   is found in a unit that declares something of that name: the port asks
//!   only those, in the same order.
//! - **Helpers in scope**: `helperVisible` reads every helper of the project
//!   for each call; the port keeps its answer per helper and file.
//! - **A unit's declaration of a name** (`unitDeclaration`) per unit file,
//!   name and calling file, and whether any routine of a name is nested
//!   (`nestedRoutineInScope`'s first test): the reference filters every node
//!   of the name for each call.
//! - **`with` subjects** (`pascal_with.rs`, `Chain` and `outer_member`): the
//!   statements holding a reference are read as far as they are asked, and
//!   the first member a name has in the subjects from one on is kept by that
//!   subject (not while one of them is being typed).

use super::node::Node;
use super::pascal_scope::{Cx, M, V, X};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

/// The lines (1-based) each lowercased ASCII word of a file is written on, in order, each line once.
pub struct LineWords {
    pub by_word: HashMap<String, Vec<u32>>,
}

pub fn line_words(lines: &[Vec<u16>]) -> LineWords {
    let mut by_word: HashMap<String, Vec<u32>> = HashMap::new();
    for (i, l) in lines.iter().enumerate() {
        let line = (i + 1) as u32;
        let mut k = 0;
        while k < l.len() {
            if !crate::jstext::is_word(l[k]) {
                k += 1;
                continue;
            }
            let s = k;
            while k < l.len() && crate::jstext::is_word(l[k]) {
                k += 1;
            }
            let w: String = l[s..k].iter().map(|&u| (u as u8).to_ascii_lowercase() as char).collect();
            let v = by_word.entry(w).or_default();
            if v.last() != Some(&line) {
                v.push(line);
            }
        }
    }
    LineWords { by_word }
}

/// The nested routines' spans of a file, for "is a line inside a span that
/// ends before the reference's line": spans sorted by start, a merge-sort
/// tree of their ends.
pub struct Spans {
    starts: Vec<f64>,
    size: usize,
    tree: Vec<Vec<f64>>,
}

impl Spans {
    pub fn new(spans: &[(f64, f64)]) -> Spans {
        let mut sorted = spans.to_vec();
        sorted.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
        let n = sorted.len();
        let mut size = 1;
        while size < n.max(1) {
            size *= 2;
        }
        let mut tree = vec![Vec::new(); 2 * size];
        for (i, s) in sorted.iter().enumerate() {
            tree[size + i] = vec![s.1];
        }
        for i in (1..size).rev() {
            let mut v = tree[2 * i].clone();
            v.extend_from_slice(&tree[2 * i + 1]);
            v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            tree[i] = v;
        }
        Spans { starts: sorted.iter().map(|s| s.0).collect(), size, tree }
    }
    /// Whether some span with `start <= d <= end < l` exists: line `d` lies in
    /// a nested routine that does not hold line `l` (for `d <= l`).
    pub fn excluded(&self, d: f64, l: f64) -> bool {
        if !(d < l) {
            return false;
        }
        let p = self.starts.partition_point(|&s| s <= d);
        // The prefix [0, p) of the tree.
        let (mut lo, mut hi) = (self.size, self.size + p);
        let hit = |v: &Vec<f64>| {
            let k = v.partition_point(|&e| e < d);
            k < v.len() && v[k] < l
        };
        while lo < hi {
            if lo & 1 == 1 {
                if hit(&self.tree[lo]) {
                    return true;
                }
                lo += 1;
            }
            if hi & 1 == 1 {
                hi -= 1;
                if hit(&self.tree[hi]) {
                    return true;
                }
            }
            lo >>= 1;
            hi >>= 1;
        }
        false
    }
}

/// A set of overloads with each one's parameter range, and per argument count
/// the first ones each choice takes.
pub struct OverloadSet {
    pub nodes: Vec<Rc<Node>>,
    pub ranges: Vec<Option<(f64, f64)>>,
    pub index: HashMap<String, usize>,
    picks: RefCell<HashMap<u64, Rc<Picks>>>,
}

/// The first two places (in the set's order) of each kind of routine for one count.
#[derive(Default)]
pub struct Picks {
    /// Its range is exactly [c, c].
    pub exact: Vec<usize>,
    /// Its range is unknown or holds c (`fitsArguments`).
    pub loose: Vec<usize>,
    /// Its range is known and holds c (`pascalOverloadFor`'s `fits`).
    pub strict: Vec<usize>,
    /// Its range is known, holds c and ends at c.
    pub strict_hi: Vec<usize>,
}

impl OverloadSet {
    pub fn new(nodes: Vec<Rc<Node>>) -> OverloadSet {
        let ranges = nodes.iter().map(|n| super::pascal_text::parameter_range(&crate::resolve::js::units(n.signature.as_deref().unwrap_or("")))).collect();
        let mut index = HashMap::new();
        for (i, n) in nodes.iter().enumerate() {
            index.entry(n.id.clone()).or_insert(i);
        }
        OverloadSet { nodes, ranges, index, picks: RefCell::new(HashMap::new()) }
    }
    pub fn picks(&self, c: f64) -> Rc<Picks> {
        if let Some(p) = self.picks.borrow().get(&c.to_bits()) {
            return p.clone();
        }
        let mut p = Picks::default();
        for (i, r) in self.ranges.iter().enumerate() {
            let push = |v: &mut Vec<usize>| {
                if v.len() < 2 {
                    v.push(i)
                }
            };
            match r {
                None => push(&mut p.loose),
                Some((lo, hi)) => {
                    let holds = c >= *lo && c <= *hi;
                    if holds {
                        push(&mut p.loose);
                        push(&mut p.strict);
                        if *hi == c {
                            push(&mut p.strict_hi);
                        }
                    }
                    if *lo == c && *hi == c {
                        push(&mut p.exact);
                    }
                }
            }
        }
        let p = Rc::new(p);
        self.picks.borrow_mut().insert(c.to_bits(), p.clone());
        p
    }
}

impl Cx<'_> {
    fn aux<T: 'static>(&self, m: M, key: &str, make: impl FnOnce() -> X<T>) -> X<Rc<T>> {
        if let Some(V::Any(a)) = self.m.get(m, key) {
            if let Ok(t) = a.downcast::<T>() {
                return Ok(t);
            }
        }
        let t = Rc::new(make()?);
        self.m.set(m, key.to_string(), V::Any(t.clone()));
        Ok(t)
    }

    /// The last routine header at or before each header of a file's list (NaN: none).
    pub fn routine_upto(&self, file: &str) -> X<Rc<Vec<f64>>> {
        let h = self.headers(file)?;
        self.aux(M::RoutineUpto, file, || {
            let mut last = f64::NAN;
            Ok(h.iter()
                .map(|x| {
                    if x.routine {
                        last = x.line;
                    }
                    last
                })
                .collect())
        })
    }

    pub fn line_words_of(&self, file: &str) -> X<Rc<LineWords>> {
        let lines = self.file_lines(file)?;
        self.aux(M::LineWords, file, || Ok(line_words(&lines)))
    }

    pub fn spans_of(&self, file: &str) -> X<Rc<Spans>> {
        let spans = self.nested_routine_spans(file)?;
        self.aux(M::SpansIndex, file, || Ok(Spans::new(&spans)))
    }

    /// `helpersByType`'s helpers by their file, each with the id of the class it
    /// helps and its place in that class's list.
    pub fn helpers_by_file(&self) -> X<Rc<HashMap<String, Vec<(String, usize, Rc<Node>)>>>> {
        let helpers = self.helpers_by_type()?;
        self.aux(M::HelpersByFile, "", || {
            let mut by: HashMap<String, Vec<(String, usize, Rc<Node>)>> = HashMap::new();
            for id in &helpers.order {
                for (k, h) in helpers.lists[id].iter().enumerate() {
                    by.entry(h.file_path.clone()).or_default().push((id.clone(), k, h.clone()));
                }
            }
            Ok(by)
        })
    }

    pub fn forward_index(&self, file: &str) -> X<Rc<ForwardIndex>> {
        let lines = self.file_lines(file)?;
        self.aux(M::ForwardIndex, file, || Ok(ForwardIndex::new(&lines)))
    }

    /// The kept-line index of a declaring list (`declaring(kind, file, lower)`) for the file's nested spans.
    /// `lines` is asked only when the index is built: a list made for every call would cost
    /// each reference the name's every declaring line.
    pub fn kept_index(&self, kind: &'static str, file: &str, lower: &str, lines: impl FnOnce() -> Vec<f64>) -> X<Rc<KeptIndex>> {
        let spans = self.nested_routine_spans(file)?;
        self.aux(M::KeptIndex, &format!("{kind}|{file}|{lower}"), || Ok(KeptIndex::new(lines(), &spans)))
    }

    /// The lines of `file` that mention `lower` on which `eval` answers, in order, each read once.
    pub fn declaring<T: 'static + Clone>(&self, kind: &'static str, file: &str, lower: &str, eval: impl Fn(&[u16]) -> X<Option<T>>) -> X<Rc<Vec<(u32, T)>>> {
        let words = self.line_words_of(file)?;
        let lines = self.file_lines(file)?;
        self.aux(M::Declaring, &format!("{kind}|{file}|{lower}"), || {
            let mut out = Vec::new();
            if let Some(list) = words.by_word.get(lower) {
                for &l in list {
                    if let Some(v) = eval(&lines[(l - 1) as usize])? {
                        out.push((l, v));
                    }
                }
            }
            Ok(out)
        })
    }

    /// The argument count of the run's reference (`pascalCallArgumentCount`), read once a run.
    pub fn count(&self) -> X<Option<f64>> {
        if let Some(c) = self.count_memo.get() {
            return Ok(c);
        }
        let c = self.call_argument_count()?;
        self.count_memo.set(Some(c));
        Ok(c)
    }

    /// The routines of one qualified name, kind and file, in `getNodesByQualifiedName` order.
    pub fn overload_set(&self, qn: &str, kind: &str, file: &str) -> X<Rc<OverloadSet>> {
        self.aux(M::OverloadSets, &format!("{qn}\u{0}{kind}\u{0}{file}"), || {
            let nodes = self.by_qn(qn)?;
            Ok(OverloadSet::new(nodes.iter().filter(|n| n.kind == kind && n.language == "pascal" && n.file_path == file).cloned().collect()))
        })
    }

    /// The places of the units a file uses, by file.
    pub fn used_index(&self, from: &str) -> X<Rc<HashMap<String, usize>>> {
        let used = self.used_unit_files(from)?;
        self.aux(M::UsedIndex, from, || Ok(used.iter().enumerate().map(|(i, f)| (f.clone(), i)).collect()))
    }

    /// The files of `named` that `from` uses, the one it uses last first (each once).
    /// The Pascal nodes of a name by their file, each file's in the name's order (built once a name).
    pub fn named_by_file(&self, lower: &str) -> X<Rc<HashMap<String, Vec<Rc<Node>>>>> {
        let named = self.pascal_named(lower)?;
        self.aux(M::NamedByFile, lower, || {
            let mut by: HashMap<String, Vec<Rc<Node>>> = HashMap::new();
            for n in named.iter() {
                by.entry(n.file_path.clone()).or_default().push(n.clone());
            }
            Ok(by)
        })
    }

    /// The files `from` uses that hold a Pascal node of `lower`, the one it
    /// uses last first: read from whichever is shorter, the name's files or the
    /// used list (a name a thousand files import, asked from a file using a few).
    pub fn used_named_files(&self, from: &str, lower: &str) -> X<Vec<String>> {
        let by_file = self.named_by_file(lower)?;
        let index = self.used_index(from)?;
        let mut files: Vec<(usize, String)> = if by_file.len() <= index.len() {
            by_file.keys().filter_map(|f| index.get(f).map(|&i| (i, f.clone()))).collect()
        } else {
            let used = self.used_unit_files(from)?;
            used.iter().enumerate().filter(|(_, f)| by_file.contains_key(f.as_str())).map(|(i, f)| (i, f.clone())).collect()
        };
        files.sort_by(|a, b| b.0.cmp(&a.0));
        Ok(files.into_iter().map(|(_, f)| f).collect())
    }

    pub fn used_candidate_files(&self, from: &str, named: &[Rc<Node>]) -> X<Vec<String>> {
        let index = self.used_index(from)?;
        let mut files: Vec<(usize, String)> = Vec::new();
        let mut seen: std::collections::HashSet<usize> = std::collections::HashSet::new();
        for n in named {
            if let Some(&i) = index.get(&n.file_path) {
                if seen.insert(i) {
                    files.push((i, n.file_path.clone()));
                }
            }
        }
        files.sort_by(|a, b| b.0.cmp(&a.0));
        Ok(files.into_iter().map(|(_, f)| f).collect())
    }
}

/// A file's routine headers for `declaredForward` (read once a file): each
/// header line's indent; by name and indent, the lines of the headers that end
/// in `forward;`; and a tree of the indents' least, for the nearest header
/// above a line indented less than a given column.
pub struct ForwardIndex {
    lines: Vec<usize>,
    size: usize,
    least: Vec<usize>,
    forward: HashMap<(String, usize), Vec<usize>>,
}

impl ForwardIndex {
    pub fn new(lines: &[Vec<u16>]) -> ForwardIndex {
        use super::pascal_text as pt;
        let mut heads: Vec<(usize, usize)> = Vec::new();
        let mut forward: HashMap<(String, usize), Vec<usize>> = HashMap::new();
        for (k, text) in lines.iter().enumerate() {
            let Some((indent, (s, e))) = pt::forward_header(text) else { continue };
            heads.push((k, indent));
            // `declaredForward`'s own reading: the header and up to four more lines while a `(` is open.
            let mut t = pt::S_COMMENTS.apply(text);
            let mut j = k + 1;
            while j < lines.len() && j <= k + 4 && pt::split_count(&t, b'(' as u16) > pt::split_count(&t, b')' as u16) {
                t.push(32);
                t.extend(pt::S_COMMENTS.apply(&lines[j]));
                j += 1;
            }
            if pt::says_forward(&t) {
                let name = String::from_utf16_lossy(&pt::ascii_lower(&text[s..e]));
                forward.entry((name, indent)).or_default().push(k);
            }
        }
        let mut size = 1;
        while size < heads.len().max(1) {
            size *= 2;
        }
        let mut least = vec![usize::MAX; 2 * size];
        for (i, h) in heads.iter().enumerate() {
            least[size + i] = h.1;
        }
        for i in (1..size).rev() {
            least[i] = least[2 * i].min(least[2 * i + 1]);
        }
        ForwardIndex { lines: heads.iter().map(|h| h.0).collect(), size, least, forward }
    }

    /// The rightmost header at or before place `p` of the list indented less than `col`.
    fn rightmost_less(&self, node: usize, lo: usize, hi: usize, p: usize, col: usize) -> Option<usize> {
        if lo > p || self.least[node] >= col {
            return None;
        }
        if hi - lo == 1 {
            return Some(lo);
        }
        let mid = (lo + hi) / 2;
        self.rightmost_less(2 * node + 1, mid, hi, p, col).or_else(|| self.rightmost_less(2 * node, lo, mid, p, col))
    }

    /// `declaredForward` read upwards from line index `start`: the walk stops at
    /// the first header indented less than `col` and answers true at the first
    /// one of `name`, indented `col`, that ends in `forward;` (a header of the
    /// name that does not is passed).
    pub fn declared(&self, name: &str, col: usize, start: usize) -> bool {
        let Some(list) = self.forward.get(&(name.to_string(), col)) else { return false };
        let p = self.lines.partition_point(|&k| k <= start);
        let stop = match p.checked_sub(1) {
            Some(p) => self.rightmost_less(1, 0, self.size, p, col).map(|i| self.lines[i]),
            None => None,
        };
        // A forward header after the stop and at or before the start.
        let k = list.partition_point(|&k| k <= start);
        k > 0 && stop.is_none_or(|s| list[k - 1] > s)
    }
}

/// For a list of declaring lines and a file's nested routines' spans: for each
/// line the least end of a span holding it (a line is left out for a reference
/// below that end), and a tree of their greatest, for the last line kept.
pub struct KeptIndex {
    lines: Vec<f64>,
    size: usize,
    most: Vec<f64>,
}

impl KeptIndex {
    pub fn new(lines: Vec<f64>, spans: &[(f64, f64)]) -> KeptIndex {
        let mut sorted = spans.to_vec();
        sorted.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
        // Ends of the spans begun at or before a line, the least first (as bits: ends are line numbers, never negative).
        let mut ends: std::collections::BinaryHeap<std::cmp::Reverse<u64>> = std::collections::BinaryHeap::new();
        let mut next = 0;
        let mut least_end = Vec::with_capacity(lines.len());
        for &d in &lines {
            while next < sorted.len() && sorted[next].0 <= d {
                ends.push(std::cmp::Reverse(sorted[next].1.to_bits()));
                next += 1;
            }
            while ends.peek().is_some_and(|e| f64::from_bits(e.0) < d) {
                ends.pop();
            }
            least_end.push(ends.peek().map_or(f64::INFINITY, |e| f64::from_bits(e.0)));
        }
        let mut size = 1;
        while size < lines.len().max(1) {
            size *= 2;
        }
        let mut most = vec![f64::NEG_INFINITY; 2 * size];
        for (i, e) in least_end.iter().enumerate() {
            most[size + i] = *e;
        }
        for i in (1..size).rev() {
            most[i] = most[2 * i].max(most[2 * i + 1]);
        }
        KeptIndex { lines, size, most }
    }

    fn rightmost_at_least(&self, node: usize, lo: usize, hi: usize, a: usize, b: usize, l: f64) -> Option<usize> {
        if hi <= a || lo > b || !(self.most[node] >= l) {
            return None;
        }
        if hi - lo == 1 {
            return Some(lo);
        }
        let mid = (lo + hi) / 2;
        self.rightmost_at_least(2 * node + 1, mid, hi, a, b, l).or_else(|| self.rightmost_at_least(2 * node, lo, mid, a, b, l))
    }

    /// The place of the last declaring line in `[lo, hi]` that no nested routine
    /// ending above line `l` holds (`Spans::excluded` false), if any.
    pub fn last_kept(&self, lo: f64, hi: f64, l: f64) -> Option<usize> {
        let a = self.lines.partition_point(|&d| d < lo);
        let b = self.lines.partition_point(|&d| d <= hi).checked_sub(1)?;
        if b < a {
            return None;
        }
        // A line at the reference's own (or below it) is never left out.
        if !(self.lines[b] < l) {
            return Some(b);
        }
        self.rightmost_at_least(1, 0, self.size, a, b, l)
    }
}
