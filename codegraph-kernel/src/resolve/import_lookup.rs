//! `src/resolution/import-lookup.ts`: a file's imports looked up by the name
//! each binds or by the module each is from, at a cost that does not grow with
//! the number of imports.
//!
//! The reference indexes the array the context hands out once
//! (`IMPORTS_BY_LOCAL_NAME`, `IMPORTS_BY_SOURCE`: `WeakMap`s keyed by the
//! array) and drops the index with it. Here the list is an [`ImportList`]
//! (`getImportMappings`' answer, kept by the session for its epoch) and its
//! two indexes live inside it, built the first time each is asked, dropped
//! with it, their bytes counted against the thread's budget while it lives.
//! Every lookup answers in the imports' own order.
//!
//! Quirks kept:
//! - Below `FEW_IMPORTS` every lookup is a pass, and `pythonMemberImports`
//!   answers the whole list (the very array), not the imports it would pick.
//! - `importsReadBy` reads every `.` of the name, so `a..b` reads `a` and `a.`;
//!   an import bound to the empty name is read by a name that starts with `.`.

use super::context::{ImportMapping, Mappings};
use super::nodes_around::Groups;
use std::cell::{Cell, OnceCell};
use std::rc::Rc;

/// Below this many imports a pass over them is as quick as a lookup.
pub const FEW_IMPORTS: usize = 16;

/// A file's import mappings as the context hands them out, with the two
/// indexes of the lookups below, built when first asked.
pub struct ImportList {
    list: Vec<ImportMapping>,
    by_local_name: OnceCell<Groups<Box<str>>>,
    by_source: OnceCell<Groups<Box<str>>>,
    bytes: Cell<usize>,
    pub(crate) builds: Cell<u32>,
}

impl ImportList {
    pub fn new(list: Vec<ImportMapping>) -> ImportList {
        ImportList { list, by_local_name: OnceCell::new(), by_source: OnceCell::new(), bytes: Cell::new(0), builds: Cell::new(0) }
    }

    /// The bytes the list's indexes hold now.
    pub fn index_bytes(&self) -> usize {
        self.bytes.get()
    }

    fn indexed(&self, source: bool) -> &Groups<Box<str>> {
        let cell = if source { &self.by_source } else { &self.by_local_name };
        if cell.get().is_none() {
            let g = Groups::build(self.list.iter().enumerate().map(|(at, imp)| (if source { imp.source.as_str() } else { imp.local_name.as_str() }, at as u32)));
            let bytes = g.bytes(|k| k.len());
            let _ = cell.set(g);
            self.builds.set(self.builds.get() + 1);
            self.bytes.set(self.bytes.get() + bytes);
            super::js_context::index_grew(bytes);
        }
        cell.get().unwrap()
    }
}

impl std::ops::Deref for ImportList {
    type Target = [ImportMapping];
    fn deref(&self) -> &[ImportMapping] {
        &self.list
    }
}

impl From<Vec<ImportMapping>> for ImportList {
    fn from(list: Vec<ImportMapping>) -> ImportList {
        ImportList::new(list)
    }
}

impl PartialEq for ImportList {
    fn eq(&self, other: &ImportList) -> bool {
        self.list == other.list
    }
}

impl std::fmt::Debug for ImportList {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_list().entries(self.list.iter()).finish()
    }
}

impl Drop for ImportList {
    fn drop(&mut self) {
        super::js_context::index_freed(self.bytes.get());
    }
}

/// What an import lookup answers: some of a list's imports, in its order.
#[derive(Clone)]
pub struct PickedImports {
    list: Mappings,
    /// `None`: the very list (`return imports`). Else the places in it.
    places: Option<Vec<u32>>,
}

impl PickedImports {
    fn own(list: &Mappings, places: Vec<u32>) -> PickedImports {
        PickedImports { list: list.clone(), places: Some(places) }
    }
    pub fn list(&self) -> &Mappings {
        &self.list
    }
    pub fn is_whole_list(&self) -> bool {
        self.places.is_none()
    }
    /// The places in the list, in order; `None` for the whole list.
    pub fn places(&self) -> Option<&[u32]> {
        self.places.as_deref()
    }
    pub fn len(&self) -> usize {
        self.places.as_ref().map_or(self.list.len(), Vec::len)
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
    pub fn iter(&self) -> impl Iterator<Item = &ImportMapping> + '_ {
        let (all, places): (&[ImportMapping], &[u32]) = match &self.places {
            None => (&self.list, &[]),
            Some(p) => (&[], p),
        };
        all.iter().chain(places.iter().map(move |&p| &self.list[p as usize]))
    }
}

fn group(imports: &Mappings, source: bool, key: &str) -> Vec<u32> {
    let index = imports.indexed(source);
    index.span(key).map_or_else(Vec::new, |s| index.run(s).to_vec())
}

/// Every `.` of `name`: `indexOf('.', dot + 1)` from the first. `.` is one
/// ASCII unit, so a byte offset cuts the name where the unit offset does.
fn dots(name: &str) -> impl Iterator<Item = usize> + '_ {
    name.bytes().enumerate().filter(|&(_, b)| b == b'.').map(|(i, _)| i)
}

/// `importsBoundTo(imports, name)`: the imports bound to `name`, in their order.
pub fn imports_bound_to(imports: &Mappings, name: &str) -> PickedImports {
    if imports.len() < FEW_IMPORTS {
        return PickedImports::own(imports, imports.iter().enumerate().filter(|(_, imp)| imp.local_name == name).map(|(i, _)| i as u32).collect());
    }
    PickedImports::own(imports, group(imports, false, name))
}

/// `importsFrom(imports, source)`: the imports from `source`, in their order.
pub fn imports_from(imports: &Mappings, source: &str) -> PickedImports {
    if imports.len() < FEW_IMPORTS {
        return PickedImports::own(imports, imports.iter().enumerate().filter(|(_, imp)| imp.source == source).map(|(i, _)| i as u32).collect());
    }
    PickedImports::own(imports, group(imports, true, source))
}

/// `importsReadBy(imports, name)`: the imports a reference named `name`
/// reads, in their order: the one bound to the name itself, and those bound
/// to what stands before one of its dots.
pub fn imports_read_by(imports: &Mappings, name: &str) -> PickedImports {
    if imports.len() < FEW_IMPORTS {
        let own = imports
            .iter()
            .enumerate()
            .filter(|(_, imp)| imp.local_name == name || name.strip_prefix(imp.local_name.as_str()).is_some_and(|rest| rest.starts_with('.')))
            .map(|(i, _)| i as u32)
            .collect();
        return PickedImports::own(imports, own);
    }
    let mut found = group(imports, false, name);
    for dot in dots(name) {
        found.extend(group(imports, false, &name[..dot]));
    }
    // `found.length <= 1 ? … : found.sort((a, b) => a.at - b.at)`: a stable sort by place.
    if found.len() > 1 {
        found.sort();
    }
    PickedImports::own(imports, found)
}

/// `pythonMemberImports(imports, receiver, name)`: the imports a Python
/// member reference can read, in their order: those bound to its receiver,
/// and those whose module its name spells out. Below `FEW_IMPORTS`, all of them.
pub fn python_member_imports(imports: &Mappings, receiver: &str, name: &str) -> PickedImports {
    if imports.len() < FEW_IMPORTS {
        return PickedImports { list: imports.clone(), places: None };
    }
    // `new Map<number, ImportMapping>()` by place, then sorted by place: each place once.
    let mut found = group(imports, false, receiver);
    for dot in dots(name) {
        found.extend(group(imports, true, &name[..dot]));
    }
    found.sort();
    found.dedup();
    PickedImports::own(imports, found)
}

// ---------------------------------------------------------------------------
// Test support

fn picked_text(p: &PickedImports) -> String {
    match p.places() {
        None => "L".into(),
        Some(ix) => ix.iter().map(u32::to_string).collect::<Vec<_>>().join(","),
    }
}

/// The import list of a step: `getImportMappings`' JSON, as the route writes it.
pub(crate) fn mappings_from_json(text: &str) -> Result<Mappings, String> {
    use super::json::Json;
    let j = super::json::parse(text)?;
    let list = j
        .as_arr()
        .ok_or("import mappings that are not a list")?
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
        .ok_or("import mappings of an unexpected shape")?;
    Ok(Rc::new(ImportList::new(list)))
}

/// The steps this module answers: `data` the import mappings as JSON (UTF-8),
/// `arg` the queries, one per line, each a JSON array of its string arguments
/// (`["name"]`, or `["receiver", "name"]` for `pythonMemberImports`). The
/// answers one per line: `L` for the very list, else the places, comma-joined.
/// `importIndexBuilds`: the queries (lines of `<step>\t<query>`) run, then how
/// many indexes they built and their bytes.
pub fn debug_step(name: &str, data: &[u8], arg: &str) -> Option<Result<String, String>> {
    let steps = ["importsBoundTo", "importsFrom", "importsReadBy", "pythonMemberImports", "importIndexBuilds", "importLookupTimes"];
    if !steps.contains(&name) {
        return None;
    }
    let run = || -> Result<String, String> {
        let imports = mappings_from_json(std::str::from_utf8(data).map_err(|_| "mappings that are not UTF-8")?)?;
        let one = |step: &str, q: &str| -> Result<String, String> {
            let a = super::json::parse(q)?.strings().ok_or("a query that is not a list of strings")?;
            let arg = |i: usize| a.get(i).map(String::as_str).ok_or("a query short of arguments");
            Ok(picked_text(&match step {
                "importsBoundTo" => imports_bound_to(&imports, arg(0)?),
                "importsFrom" => imports_from(&imports, arg(0)?),
                "importsReadBy" => imports_read_by(&imports, arg(0)?),
                "pythonMemberImports" => python_member_imports(&imports, arg(0)?, arg(1)?),
                other => return Err(format!("no step {other}")),
            }))
        };
        if name == "importLookupTimes" {
            // `arg`: the step, the passes, the queries; the nanoseconds of the
            // first query (the index built) and of the passes after it, and the queries run.
            let mut it = arg.split('\n');
            let step = it.next().ok_or("no step")?;
            let passes: usize = it.next().and_then(|p| p.parse().ok()).ok_or("no passes")?;
            let queries: Vec<Vec<String>> = it.filter(|q| !q.is_empty()).map(|q| super::json::parse(q)?.strings().ok_or_else(|| "a query that is not a list of strings".to_string())).collect::<Result<_, String>>()?;
            let ask = |a: &[String]| -> Result<usize, String> {
                let arg = |i: usize| a.get(i).map(String::as_str).ok_or("a query short of arguments");
                Ok(match step {
                    "importsBoundTo" => imports_bound_to(&imports, arg(0)?).len(),
                    "importsFrom" => imports_from(&imports, arg(0)?).len(),
                    "importsReadBy" => imports_read_by(&imports, arg(0)?).len(),
                    "pythonMemberImports" => python_member_imports(&imports, arg(0)?, arg(1)?).len(),
                    other => return Err(format!("no step {other}")),
                })
            };
            let t0 = std::time::Instant::now();
            std::hint::black_box(ask(queries.first().ok_or("no query")?)?);
            let built = t0.elapsed().as_nanos();
            let t1 = std::time::Instant::now();
            let mut count = 0usize;
            for _ in 0..passes {
                for q in &queries {
                    std::hint::black_box(ask(q)?);
                    count += 1;
                }
            }
            return Ok(format!("{} {} {}", built, t1.elapsed().as_nanos(), count));
        }
        let mut out = Vec::new();
        for q in arg.split('\n').filter(|q| !q.is_empty()) {
            if name == "importIndexBuilds" {
                let (step, q) = q.split_once('\t').ok_or("a query without its step")?;
                one(step, q)?;
            } else {
                out.push(one(name, q)?);
            }
        }
        if name == "importIndexBuilds" {
            return Ok(format!("{} {}", imports.builds.get(), imports.bytes.get()));
        }
        Ok(out.join("\n"))
    };
    Some(run())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn imp(local: &str, source: &str) -> ImportMapping {
        ImportMapping { local_name: local.into(), exported_name: local.into(), source: source.into(), is_default: false, is_namespace: false, resolved_path: None }
    }

    fn list(count: usize) -> Mappings {
        let names = ["a", "b", "a.b", "pkg", "pkg.mod", "mod", "", "x1", "React", "$"];
        let sources = ["pkg", "pkg.mod", "./a", "react", "pkg.mod.deep", "a"];
        Rc::new(ImportList::new((0..count).map(|i| imp(names[(i * 7) % names.len()], sources[(i * 5) % sources.len()])).collect()))
    }

    #[test]
    fn lookups_are_passes_in_the_imports_order() {
        let asked = ["a", "b", "a.b", "a.b.c", "pkg.mod.func", "pkg.mod.deep.x", ".hidden", "", "x1", "React.useState", "$.get", "nothing", "a..b"];
        for count in [0usize, 5, 15, 16, 40, 400] {
            let all = list(count);
            for name in asked {
                let pass = |keep: &dyn Fn(&ImportMapping) -> bool| -> Vec<u32> { all.iter().enumerate().filter(|(_, m)| keep(m)).map(|(i, _)| i as u32).collect() };
                assert_eq!(imports_bound_to(&all, name).places().unwrap(), pass(&|m| m.local_name == name).as_slice(), "bound {name} {count}");
                assert_eq!(imports_from(&all, name).places().unwrap(), pass(&|m| m.source == name).as_slice(), "from {name} {count}");
                assert_eq!(
                    imports_read_by(&all, name).places().unwrap(),
                    pass(&|m| m.local_name == name || name.starts_with(&format!("{}.", m.local_name))).as_slice(),
                    "read by {name} {count}"
                );
                let py = python_member_imports(&all, name, name);
                if count < FEW_IMPORTS {
                    assert!(py.is_whole_list());
                } else {
                    let p = py.places().unwrap();
                    assert!(p.windows(2).all(|w| w[0] < w[1]), "sorted, each once");
                }
            }
        }
    }

    #[test]
    fn each_list_has_its_own_index_and_counts_it() {
        let before = super::super::js_context::index_bytes();
        {
            let a = list(40);
            let b = Rc::new(ImportList::new(a.iter().map(|m| imp(&format!("{}2", m.local_name), &m.source)).collect()));
            assert!(!imports_bound_to(&a, "a").is_empty());
            assert!(imports_bound_to(&b, "a").is_empty());
            assert!(!imports_bound_to(&b, "a2").is_empty());
            imports_bound_to(&a, "b");
            imports_from(&a, "pkg");
            assert_eq!(a.builds.get(), 2);
            assert!(a.index_bytes() > 0);
        }
        assert_eq!(super::super::js_context::index_bytes(), before);
    }
}
