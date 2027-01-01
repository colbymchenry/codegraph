//! An Objective-C++ file (`.mm`), read whole: a document of kind `objcpp` in
//! an `objc` file, as a Delphi form is a document of kind `dfm` in a `pascal`
//! file. The port of `extractObjcpp` (src/extraction/objcpp-extractor.ts,
//! with `checkCppPass`, `lineStartsOf` and `lastStartingBefore`); the split
//! it reads the file with is `crate::preparse::objcpp`.
//!
//! The reference splits the file by its text (`splitObjcpp`), reads the C++
//! items with the C++ grammar (`parts.cpp`, the rest blanked), checks that
//! pass against the text (`checkCppPass`), splits again with the items the
//! grammar misread left to Objective-C when there are any, reads the file
//! with the kept C++ items blanked with the Objective-C grammar
//! (`withoutObjcppItems`), reads the message sends of the C++ items alone
//! with the Objective-C grammar (`parts.sends`), and merges the three
//! results. Each of its reads is `run(text, language)`, which is
//! `extractWithGrammar(filePath, text, language)`: a whole extraction of the
//! text in that language, its `preParse` hook (C++'s with the `.mm` path, or
//! Objective-C's), the grammar, the walker. Here each is [`run`], which is
//! what the kernel's `extract_file_as_written` does for that language (the
//! hook, then the walker), under the document's guards. The macro-method pass
//! (`appendCppMacroMethods`) is no part of a read: `extractFromSource` makes it
//! for a file of language `cpp` only, never for a `.mm` file.
//!
//! `null`, the file read as Objective-C alone like a `.m` file
//! (`extractWithGrammar(filePath, source, 'objc')`), is [`whole_objc`]: the
//! split finds no C++, the C++ pass has an error of severity `error`, a
//! node starts outside every item, the second pass still misreads an item, or
//! nothing C++ is kept.
//!
//! A read the kernel cannot make as the reference's run makes it defers the
//! whole document, and the reference reads the file, its parts through the
//! kernel one by one as before: a walker that defers (`part-deferred`), a
//! parse past the document's deadline (`part-timeout`: the reference gives
//! each run a budget of its own), a hook's text that is not well-formed
//! UTF-16, an error the walker wrote that is not the warning for a tree with
//! no symbol (`part-errors`: the only error the C++ and the Objective-C
//! walkers write).
//!
//! The merged result is the Objective-C pass's own arrays with things pushed
//! on, in the reference's order: its references, then the C++ pass's
//! references that lie in a kept item (each with the language `cpp` and the
//! file's path), then the sends pass's references that lie in a rewritten
//! span of a kept item (from the innermost C++ function or method that holds
//! the offset, else the file; the language `objc` and the file's path); its
//! nodes, then the C++ pass's but its file node (each carrying the language
//! `cpp`, which decode applies over the file's); its edges, then the C++
//! pass's. A warning for a tree with no symbol survives once if neither
//! pass contributed a symbol.

use super::values::{self, End, VRef};
use crate::buffers::{node_kind_index, ref_language_code, EmitOut};
use crate::preparse::ccpp::Unit;
use crate::preparse::objcpp::{self, Item, Parts};
use std::collections::HashSet;

/// One read of a text in a language, as the reference's `run` makes it: the
/// language's hook with the file's path, then its walker. An error is the
/// document's: a deferral or a timeout defers it, any other is a failure.
fn run(file_path: &str, text: &str, language: &str) -> Result<EmitOut, String> {
    let as_part = |e: String| -> String {
        if e.contains("defer:") {
            let reason = e.trim_start_matches("defer:").trim().to_string();
            format!("defer: part-deferred: an Objective-C++ file's {language} part deferred ({reason})")
        } else if e.starts_with("timeout:") {
            format!("defer: part-timeout: an Objective-C++ file's {language} part ran past the document's parse budget ({e})")
        } else {
            e
        }
    };
    let prepared = crate::preparse::apply(language, file_path, text).map_err(as_part)?;
    let parsed = prepared.text.as_deref().unwrap_or(text);
    let out = match language {
        "cpp" => crate::ccpp::extract(file_path, parsed, "cpp"),
        _ => crate::objc::extract(file_path, parsed),
    };
    out.map_err(as_part)
}

/// The reads a document makes, in order: [`run`], or a recorder of them.
type Runner<'r> = dyn FnMut(&str, &str) -> Result<EmitOut, String> + 'r;

/// Read an Objective-C++ file whole (`extractFromSource`'s branch: the
/// reference's result, or the file read as Objective-C where it gives null).
pub fn extract(file_path: &str, source: &str) -> Result<EmitOut, String> {
    let mut runner = |text: &str, language: &str| run(file_path, text, language);
    read_with(file_path, source, &mut runner)
}

/// [`extract`] with the reads made through `runner`.
fn read_with(file_path: &str, source: &str, runner: &mut Runner) -> Result<EmitOut, String> {
    let t0 = std::time::Instant::now();
    // The split's first test, exact on the bytes: most Objective-C files stop
    // here, as the reference's do, with no conversion of the text.
    if !objcpp::may_split(source.as_bytes()) {
        return runner(source, "objc");
    }
    if source.is_ascii() {
        read(file_path, source, source.as_bytes(), runner, t0)
    } else {
        let units = crate::preparse::units_of(source);
        read(file_path, source, &units, runner, t0)
    }
}

/// The text of `units` for a read, or the deferral of a text the kernel cannot hold.
fn text_for<T: Unit>(units: &[T]) -> Result<String, String> {
    objcpp::text_of(units).map_err(|e| format!("defer: part-deferred: an Objective-C++ file's part is not well-formed UTF-16 ({e})"))
}

/// `lineStartsOf(source)`: the offsets of the line starts, by `\n` only.
fn line_starts_of<T: Unit>(v: &[T]) -> Vec<usize> {
    let mut starts = vec![0];
    starts.extend(v.iter().enumerate().filter(|(_, c)| c.u() == 0x0A).map(|(k, _)| k + 1));
    starts
}

/// `lastStartingBefore(starts, offset)`: the index of the last range
/// starting at or before `offset`, or `None` (-1). `starts` is ascending.
fn last_starting_before(starts: &[usize], offset: i64) -> Option<usize> {
    let count = starts.partition_point(|&s| (s as i64) <= offset);
    count.checked_sub(1)
}

/// `NestedIntervals` (cpp-brace-scopes.ts) on signed offsets: the reference
/// adds a function's interval from `offsetOf(start) - 1`, which is -1 for one
/// that starts the file.
struct NestedIntervals {
    opens: Vec<i64>,
    closes: Vec<i64>,
    parents: Vec<Option<usize>>,
    values: Vec<usize>,
}

impl NestedIntervals {
    fn new() -> Self {
        NestedIntervals { opens: Vec::new(), closes: Vec::new(), parents: Vec::new(), values: Vec::new() }
    }

    /// `add(open, close, value)`: refused (false) when it does not open after
    /// the last one added, or crosses the one that holds it.
    fn add(&mut self, open: i64, close: i64, value: usize) -> bool {
        if close <= open || self.opens.last().is_some_and(|&last| open <= last) {
            return false;
        }
        let parent = self.innermost(open);
        if let Some(p) = parent {
            if close >= self.closes[p] {
                return false;
            }
        }
        self.opens.push(open);
        self.closes.push(close);
        self.parents.push(parent);
        self.values.push(value);
        true
    }

    /// The innermost interval's value holding `offset` (open < offset < close):
    /// the last of `at(offset)`, which lists them outermost first.
    fn innermost_value(&self, offset: i64) -> Option<usize> {
        self.innermost(offset).map(|k| self.values[k])
    }

    fn innermost(&self, offset: i64) -> Option<usize> {
        let count = self.opens.partition_point(|&o| o < offset);
        let mut k = count.checked_sub(1);
        while let Some(i) = k {
            if self.closes[i] > offset {
                break;
            }
            k = self.parents[i];
        }
        k
    }
}

/// What `checkCppPass` gives: the starts of the items the grammar misread,
/// and how many symbols each item gave.
struct Checked {
    misread: HashSet<usize>,
    found: Vec<u32>,
}

/// The errors a walker wrote, as the document reads them: none, or the
/// warning for a tree with no symbol (severity `warning`, code
/// `parse_error`), the one error the C++ and the Objective-C walkers write.
/// Any other is not guessed at: the document defers.
fn only_the_warning(errors: &Option<String>, file_path: &str, language: &str) -> Result<Vec<values::VError>, String> {
    match errors {
        None => Ok(Vec::new()),
        Some(json) if *json == crate::tree::no_symbols_warning(file_path) => Ok(vec![values::VError::no_symbols(file_path)]),
        Some(_) => Err(format!("defer: part-errors: an Objective-C++ file's {language} part wrote an error the document cannot read")),
    }
}

/// The node kinds the checks and the merge read.
struct Kinds {
    file: u8,
    function: u8,
    method: u8,
}

/// `checkCppPass(cpp, parts, offsetOf)`: `None` when the pass cannot be used
/// at all (an error of severity `error`, `error_severity`, which no kernel
/// walker writes: a document read gives `false`; or a symbol that starts
/// outside every item).
fn check_cpp_pass(cpp: &values::Result, error_severity: bool, items: &[Item], offset_of: &impl Fn(u32, u32) -> i64, kinds: &Kinds) -> Option<Checked> {
    if error_severity {
        return None;
    }
    let item_starts: Vec<usize> = items.iter().map(|i| i.start).collect();
    let mut has_function = vec![false; items.len()];
    let mut found = vec![0u32; items.len()];
    let mut misread = HashSet::new();
    for node in &cpp.nodes {
        if node.kind == kinds.file {
            continue;
        }
        let start = offset_of(node.start_line, node.start_column);
        let end = offset_of(node.end_line, node.end_column);
        let k = last_starting_before(&item_starts, start)?;
        let item = items[k];
        if start >= item.end as i64 {
            return None;
        }
        found[k] += 1;
        if end > item.end as i64 {
            misread.insert(item.start);
        }
        if let Some(body_end) = item.body_end {
            if !has_function[k] && (node.kind == kinds.function || node.kind == kinds.method) {
                has_function[k] = true;
                if end != body_end as i64 {
                    misread.insert(item.start);
                }
            }
        }
    }
    for (k, item) in items.iter().enumerate() {
        if item.body_end.is_some() && !has_function[k] {
            misread.insert(item.start);
        }
    }
    Some(Checked { misread, found })
}

/// The C++ pass read and checked, for the split `parts`.
fn cpp_pass<T: Unit>(
    file_path: &str,
    parts: &Parts<T>,
    runner: &mut Runner,
    offset_of: &impl Fn(u32, u32) -> i64,
    kinds: &Kinds,
) -> Result<(values::Result, Option<Checked>), String> {
    let out = runner(&text_for(&parts.cpp)?, "cpp")?;
    let (mut cpp, errors) = values::read(&out);
    cpp.errors = only_the_warning(&errors, file_path, "cpp")?;
    let checked = check_cpp_pass(&cpp, false, &parts.items, offset_of, kinds);
    Ok((cpp, checked))
}

/// `{"language":"cpp"}` over a node's extra JSON: decode applies it after it
/// stamps the file's language. The C++ walker writes none of its own; one
/// it did write would keep its keys, in their order, after this one.
fn with_cpp_language(extra: &Option<String>) -> Option<String> {
    Some(match extra.as_deref() {
        None | Some("{}") => "{\"language\":\"cpp\"}".to_string(),
        Some(json) => format!("{{\"language\":\"cpp\",{}", &json[1..]),
    })
}

fn read<T: Unit>(file_path: &str, source: &str, v: &[T], runner: &mut Runner, t0: std::time::Instant) -> Result<EmitOut, String> {
    let Some(mut parts) = objcpp::split_objcpp(v, None) else {
        return runner(source, "objc");
    };
    let kinds = Kinds {
        file: node_kind_index("file").expect("file"),
        function: node_kind_index("function").expect("function"),
        method: node_kind_index("method").expect("method"),
    };
    let line_starts = line_starts_of(v);
    // `(lineStarts[line - 1] ?? source.length) + column`.
    let offset_of = |line: u32, column: u32| -> i64 {
        let start = (line as usize).checked_sub(1).and_then(|l| line_starts.get(l)).copied().unwrap_or(v.len());
        start as i64 + i64::from(column)
    };

    let (mut cpp, checked) = cpp_pass(file_path, &parts, runner, &offset_of, &kinds)?;
    let Some(mut checked) = checked else { return runner(source, "objc") };
    if !checked.misread.is_empty() {
        let Some(again) = objcpp::split_objcpp(v, Some(&checked.misread)) else {
            return runner(source, "objc");
        };
        parts = again;
        let (cpp2, checked2) = cpp_pass(file_path, &parts, runner, &offset_of, &kinds)?;
        match checked2 {
            Some(c) if c.misread.is_empty() => {
                cpp = cpp2;
                checked = c;
            }
            _ => return runner(source, "objc"),
        }
    }

    // The C++ nodes (every one but the file node), by their row; the
    // functions and methods by their extent, to find the one a send is in.
    let mut cpp_index: Vec<Option<usize>> = Vec::with_capacity(cpp.nodes.len());
    let mut cpp_nodes = 0usize;
    let mut owners = NestedIntervals::new();
    for node in &cpp.nodes {
        if node.kind == kinds.file {
            cpp_index.push(None);
            continue;
        }
        cpp_index.push(Some(cpp_nodes));
        if node.kind == kinds.function || node.kind == kinds.method {
            owners.add(offset_of(node.start_line, node.start_column) - 1, offset_of(node.end_line, node.end_column), cpp_nodes);
        }
        cpp_nodes += 1;
    }
    // Without C++ symbols leave namespace braces and other bare declarations
    // with Objective-C. Only blank the prototypes it would mistake for calls.
    let kept: Vec<Item> = parts.items.iter().enumerate()
        .filter(|(k, item)| item.reference_prototype || (item.bare && cpp_nodes > 0) || checked.found[*k] > 0)
        .map(|(_, i)| *i).collect();
    if kept.is_empty() {
        return runner(source, "objc");
    }
    let kept_starts: Vec<usize> = kept.iter().map(|i| i.start).collect();
    let in_kept = |offset: i64| last_starting_before(&kept_starts, offset).is_some_and(|k| offset < kept[k].end as i64);

    let objc_out = runner(&text_for(&objcpp::without_objcpp_items(v, &kept))?, "objc")?;
    let (mut result, objc_errors) = values::read(&objc_out);
    result.errors = only_the_warning(&objc_errors, file_path, "objc")?;
    let file_id = format!("file:{file_path}");
    let base = result.nodes.len() as u32;
    let objc_file_row = result.nodes.iter().position(|n| n.kind == kinds.file && n.id == file_id).map(|r| r as u32);
    // A row of the C++ result as a row of the merged one: a C++ node after
    // the Objective-C nodes; the C++ file node, whose id is the Objective-C
    // one's, as that node.
    let map_end = |e: &End| -> End {
        match e {
            End::Row(r) => match cpp_index[*r as usize] {
                Some(k) => End::Row(base + k as u32),
                None => {
                    let id = &cpp.nodes[*r as usize].id;
                    match objc_file_row {
                        Some(row) if *id == file_id => End::Row(row),
                        _ => End::Id(id.clone()),
                    }
                }
            },
            End::Id(id) => End::Id(id.clone()),
        }
    };
    let cpp_lang = ref_language_code("cpp").expect("cpp");
    let objc_lang = ref_language_code("objc").expect("objc");
    for r in &cpp.refs {
        if !in_kept(offset_of(r.line, r.column)) {
            continue;
        }
        result.refs.push(VRef { from: map_end(&r.from), language: cpp_lang, file_path: true, ..r.clone() });
    }
    if let Some(sends) = &parts.sends {
        // Only what is written inside a rewritten expression.
        let span_starts: Vec<usize> = parts.spans.iter().map(|s| s.0).collect();
        let out = runner(&text_for(sends)?, "objc")?;
        let (sent, _) = values::read(&out);
        for r in sent.refs {
            let offset = offset_of(r.line, r.column);
            let Some(k) = last_starting_before(&span_starts, offset) else { continue };
            if offset >= parts.spans[k].1 as i64 || !in_kept(offset) {
                continue;
            }
            let from = match owners.innermost_value(offset) {
                Some(k) => End::Row(base + k as u32),
                None => objc_file_row.map_or_else(|| End::Id(file_id.clone()), End::Row),
            };
            result.refs.push(VRef { from, language: objc_lang, file_path: true, ..r });
        }
    }

    let edges: Vec<_> = cpp.edges.iter().map(|e| values::VEdge { source: map_end(&e.source), target: map_end(&e.target), ..e.clone() }).collect();
    for node in cpp.nodes.drain(..) {
        if node.kind == kinds.file {
            continue;
        }
        let extra_json = with_cpp_language(&node.extra_json);
        result.nodes.push(values::VNode { extra_json, ..node });
    }
    result.edges.extend(edges);
    // A kept prototype can leave both passes without symbols. Report either pass's warning once.
    if cpp_nodes > 0 {
        result.errors.clear();
    } else if result.errors.is_empty() && !cpp.errors.is_empty() && result.nodes.iter().all(|node| node.kind == kinds.file) {
        result.errors = cpp.errors;
    }
    Ok(values::emit(&result, t0.elapsed().as_secs_f64() * 1000.0))
}

/// `checkCppPass` alone, for the parity tests: `text` the file, `arg` its
/// lines: `exclude` and the offsets the split leaves to Objective-C (the
/// split the pass is checked against), `severities` and the errors'
/// severities, then one node a line, `kind startLine startColumn endLine
/// endColumn`. `null`, or `{"misread":[…ascending],"found":[…]}`.
pub fn debug_check_cpp_pass(text: &str, arg: &str) -> Result<String, String> {
    let units = crate::preparse::units_of(text);
    let mut exclude: Option<HashSet<usize>> = None;
    let mut error_severity = false;
    let mut cpp = values::Result::default();
    for line in arg.lines() {
        let mut words = line.split_whitespace();
        match words.next() {
            Some("exclude") => exclude = Some(words.filter_map(|w| w.parse().ok()).collect()),
            Some("severities") => error_severity = words.any(|w| w == "error"),
            Some(kind) => {
                let n: Vec<u32> = words.filter_map(|w| w.parse().ok()).collect();
                if n.len() != 4 {
                    return Err(format!("check_cpp_pass: a node line is `kind sl sc el ec`, not {line:?}"));
                }
                let kind = node_kind_index(kind).ok_or_else(|| format!("check_cpp_pass: no node kind {kind}"))?;
                cpp.nodes.push(values::VNode {
                    kind,
                    visibility: 0,
                    flags: 0,
                    start_line: n[0],
                    start_column: n[1],
                    end_line: n[2],
                    end_column: n[3],
                    name: String::new(),
                    qualified_name: String::new(),
                    id: String::new(),
                    docstring: None,
                    signature: None,
                    decorators: None,
                    type_parameters: None,
                    return_type: None,
                    extra_json: None,
                });
            }
            None => {}
        }
    }
    let Some(parts) = objcpp::split_objcpp(&units, exclude.as_ref()) else { return Err("check_cpp_pass: the split gives null".to_string()) };
    let kinds = Kinds {
        file: node_kind_index("file").expect("file"),
        function: node_kind_index("function").expect("function"),
        method: node_kind_index("method").expect("method"),
    };
    let line_starts = line_starts_of(&units);
    let offset_of = |line: u32, column: u32| -> i64 {
        let start = (line as usize).checked_sub(1).and_then(|l| line_starts.get(l)).copied().unwrap_or(units.len());
        start as i64 + i64::from(column)
    };
    Ok(match check_cpp_pass(&cpp, error_severity, &parts.items, &offset_of, &kinds) {
        None => "null".to_string(),
        Some(c) => {
            let mut misread: Vec<usize> = c.misread.into_iter().collect();
            misread.sort_unstable();
            let list = |v: Vec<String>| v.join(",");
            format!(
                "{{\"misread\":[{}],\"found\":[{}]}}",
                list(misread.iter().map(|m| m.to_string()).collect()),
                list(c.found.iter().map(|m| m.to_string()).collect())
            )
        }
    })
}

/// `lineStartsOf` and `lastStartingBefore` alone: `arg` an offset, the
/// answer the index of the last line starting at or before it (-1 for none),
/// and the line starts, as JSON `[index,[starts…]]`.
pub fn debug_line_of(text: &str, arg: &str) -> Result<String, String> {
    let units = crate::preparse::units_of(text);
    let offset: i64 = arg.trim().parse().map_err(|_| format!("line_of: not an offset {arg:?}"))?;
    let starts = line_starts_of(&units);
    let k = last_starting_before(&starts, offset).map_or(-1, |k| k as i64);
    Ok(format!("[{k},[{}]]", starts.iter().map(|s| s.to_string()).collect::<Vec<_>>().join(",")))
}

/// The merge alone, given its reads' results: the document read with each
/// read answered by the next of `reads` (its text not read), so the
/// reference's `extractObjcpp`, given the same results in the same order by
/// its `run`, is compared with the kernel's on any results, the C++ ones a
/// walker never gives among them. Fewer results than reads is an error.
pub fn debug_reads(file_path: &str, source: &str, reads: Vec<EmitOut>) -> Result<EmitOut, String> {
    let mut reads = reads.into_iter();
    let mut runner = |_: &str, language: &str| reads.next().ok_or_else(|| format!("debug_reads: no result for a {language} read"));
    read_with(file_path, source, &mut runner)
}

/// The texts of the reads a document makes, in order, as JSON
/// (`[{"language":…,"text":…},…]`), each read made as [`extract`] makes it:
/// what the parity sweep compares with the reference's `run` calls, before
/// any result.
pub fn debug_runs(file_path: &str, source: &str) -> Result<String, String> {
    let mut seen: Vec<(String, String)> = Vec::new();
    let mut runner = |text: &str, language: &str| {
        seen.push((language.to_string(), text.to_string()));
        run(file_path, text, language)
    };
    let outcome = read_with(file_path, source, &mut runner);
    let mut out = String::from("{\"runs\":[");
    for (k, (language, text)) in seen.iter().enumerate() {
        if k > 0 {
            out.push(',');
        }
        out.push_str(&format!("{{\"language\":\"{language}\",\"text\":"));
        values::push_json_str(&mut out, text);
        out.push('}');
    }
    out.push_str("],\"error\":");
    match outcome {
        Ok(_) => out.push_str("null"),
        Err(e) => values::push_json_str(&mut out, &e),
    }
    out.push('}');
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds_of(out: &EmitOut) -> Vec<(String, String)> {
        let (r, _) = values::read(out);
        r.nodes.iter().map(|n| (n.name.clone(), n.extra_json.clone().unwrap_or_default())).collect()
    }

    #[test]
    fn a_file_with_no_cpp_is_read_as_objective_c() {
        let text = "@interface A : NSObject\n- (void)m;\n@end\n";
        let doc = extract("A.mm", text).unwrap();
        let whole = run("A.mm", text, "objc").unwrap();
        assert_eq!(values::read(&doc).0.nodes, values::read(&whole).0.nodes);
        let runs = debug_runs("A.mm", text).unwrap();
        assert!(runs.starts_with("{\"runs\":[{\"language\":\"objc\""), "{runs}");
    }

    #[test]
    fn a_cpp_class_and_an_objective_c_class() {
        let text = "namespace engine {\nclass Counter {\n public:\n  int increment() { return ++value_; }\n private:\n  int value_;\n};\n}\n@interface Bridge : NSObject\n@end\n";
        let out = extract("B.mm", text).unwrap();
        let nodes = kinds_of(&out);
        assert!(nodes.iter().any(|(n, x)| n == "Counter" && x == "{\"language\":\"cpp\"}"), "{nodes:?}");
        assert!(nodes.iter().any(|(n, x)| n == "Bridge" && x.is_empty()), "{nodes:?}");
        // One file node, the Objective-C pass's.
        let (r, errors) = values::read(&out);
        assert_eq!(r.nodes.iter().filter(|n| n.id == "file:B.mm").count(), 1);
        assert!(errors.is_none());
    }

    /// The exits no real text reaches through the kernel's own C++ walker
    /// (a symbol outside every item, a misread item the second pass still
    /// misreads or places outside them), reached with a C++ read that gives
    /// such a result: each is the Objective-C reading of the whole file, and
    /// the reads made are the reference's (`extractObjcpp` returns null after
    /// them, kernel-preparse-parity.test.ts compares `checkCppPass` alone).
    #[test]
    fn the_null_exits_after_a_cpp_read() {
        let objc_whole = |source: &str| values::read(&run("E.mm", source, "objc").unwrap()).0.nodes;
        let read_with_cpp = |source: &str, cpp_texts: &[&str]| -> (Vec<values::VNode>, Vec<String>) {
            let mut k = 0;
            let mut seen = Vec::new();
            let mut runner = |text: &str, language: &str| {
                seen.push(language.to_string());
                if language == "cpp" {
                    let fake = cpp_texts[k.min(cpp_texts.len() - 1)];
                    k += 1;
                    run("E.mm", fake, "cpp")
                } else {
                    run("E.mm", text, language)
                }
            };
            let out = read_with("E.mm", source, &mut runner).unwrap();
            (values::read(&out).0.nodes, seen)
        };
        // A symbol in an Objective-C block between two items.
        let source = "int a() { return nullptr; }\n@interface A\n@end\nint b() { return nullptr; }\n";
        let (nodes, seen) = read_with_cpp(source, &["\nint g() { return 0; }\n"]);
        assert_eq!(nodes, objc_whole(source));
        assert_eq!(seen, ["cpp", "objc"]);
        // A misread item (a function not ending at its body's `}`), then another in the second pass.
        let source = "int a() { return nullptr; }\nint b() { return nullptr; }\n";
        let misread_a = "int a() { return nullptr;}\nint b() { return nullptr; }\n";
        let misread_b = "                           \nint b() { return nullptr;}\n";
        let (nodes, seen) = read_with_cpp(source, &[misread_a, misread_b]);
        assert_eq!(nodes, objc_whole(source));
        assert_eq!(seen, ["cpp", "cpp", "objc"]);
        // The second pass placing a symbol outside every item.
        let (nodes, seen) = read_with_cpp(source, &[misread_a, "\n\n\nint g() { return 0; }\n"]);
        assert_eq!(nodes, objc_whole(source));
        assert_eq!(seen, ["cpp", "cpp", "objc"]);
        // And read as the reference merges it when the second pass holds.
        let (nodes, seen) = read_with_cpp(source, &[misread_a, "                           \nint b() { return nullptr; }\n"]);
        assert!(nodes.iter().any(|n| n.name == "b" && n.extra_json.as_deref() == Some("{\"language\":\"cpp\"}")));
        assert_eq!(seen, ["cpp", "cpp", "objc"]);
    }

    #[test]
    fn nested_intervals_take_an_interval_from_minus_one() {
        let mut ni = NestedIntervals::new();
        assert!(ni.add(-1, 10, 0));
        assert!(ni.add(2, 5, 1));
        assert!(!ni.add(2, 4, 2));
        assert!(!ni.add(6, 12, 3));
        assert_eq!(ni.innermost_value(0), Some(0));
        assert_eq!(ni.innermost_value(3), Some(1));
        assert_eq!(ni.innermost_value(5), Some(0));
        assert_eq!(ni.innermost_value(10), None);
        assert_eq!(ni.innermost_value(-1), None);
    }

    #[test]
    fn last_starting_before_is_the_reference_search() {
        let starts = [0usize, 5, 5, 9];
        for (offset, want) in [(-1i64, None), (0, Some(0)), (4, Some(0)), (5, Some(2)), (8, Some(2)), (9, Some(3)), (100, Some(3))] {
            assert_eq!(last_starting_before(&starts, offset), want, "{offset}");
        }
        assert_eq!(last_starting_before(&[], 3), None);
    }
}
