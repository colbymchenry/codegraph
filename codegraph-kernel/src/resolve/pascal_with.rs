//! `src/resolution/pascal-scope.ts`, continued (see `pascal_scope.rs`): the
//! scope lookup of a bare name (`declarationInScope`, `nestedRoutineInScope`,
//! `declaredForward`), dotted names (`memberAtPath`, `headOf`), the
//! assignment target's routine type, the source headers (`headerClassAt`
//! and its list, `{$ifdef}` depths), `with` statements (their outline, their
//! subjects and what each is a value of), a routine's own parameters and
//! locals (`localTypeText`, `declaredAsLocal`, `declaredInRoutine`), what a
//! written type names (`typeOfText`, `declaredTypeText`, `aliasedTypeText`,
//! `routineTypeVerdict`), and the result gate (`gatePascalCall` and what it
//! reaches).
//!
//! **Quirks kept**, each beside its statement: `subjectTypes` answers the
//! first reference's subject type for every later one in the same `with`
//! statement (its key holds neither the reference's line nor its routine);
//! `nestedInScope` likewise for the reference's line; a lookbehind reads as
//! far back as the text lets it (`procedure A.B.C.Name:` is a header's, not
//! a declaration); `(.*)$` without `m` fails where a lone `\r` or U+2028
//! follows; `//.*$` without `m` strips nothing on a line with a lone `\r`
//! after it; `declaredTypeText` and `aliasedTypeText` read a node whose start
//! line is 0 as the line before the first (the reference throws, and so the
//! port defers); a string in an argument list ends at the end of what has
//! been read so far, and the scan resumes past the next line's line feed.

use super::node::Node;
use super::outcome::Resolved;
use super::pascal_scope::{
    helper_head, is_class_kind, is_data_kind, is_routine, join_lines, lc, st, Cx, Found, WithOutline, WithStatement,
    RTL_PROCEDURAL_TYPES, SYSTEM_VALUE_TYPES, V, X, M, MAX_HIERARCHY_DEPTH, IMPLICIT_ROOTS,
};
use super::pascal_text::{self as pt, Lit};
use crate::jstext::{is_space as sp, is_word as is_w};
use crate::resolve::js::{self, units};
use std::collections::HashSet;
use std::rc::Rc;

thread_local! {
    /// Proof support: take the reference's own loops where the port keeps an index (`pascalFastSlow`).
    pub static FORCE_SLOW: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// How many `with` subjects the port types within one another before it defers.
pub const MAX_SUBJECT_DEPTH: usize = 400;

/// The `with` statements holding a reference and their subjects, read as far
/// as they are asked (see `Cx::with_statements_at`): each item is a statement's
/// place in the outline and the subject's place in the statement.
pub struct Chain {
    pub outline: Rc<WithOutline>,
    pub at: f64,
    next: std::cell::Cell<i64>,
    items: std::cell::RefCell<Vec<(usize, usize)>>,
}

impl Chain {
    pub fn get(&self, p: usize) -> Option<(usize, usize)> {
        loop {
            if let Some(&x) = self.items.borrow().get(p) {
                return Some(x);
            }
            let k = self.next.get();
            if k < 0 {
                return None;
            }
            let s = &self.outline.statements[k as usize];
            self.next.set(s.parent);
            if (s.end as f64) > self.at {
                let mut items = self.items.borrow_mut();
                for j in (0..s.subjects.len()).rev() {
                    items.push((k as usize, j));
                }
            }
        }
    }
    /// The statements holding the reference, innermost first (test support).
    pub fn statements(&self) -> Vec<usize> {
        let mut p = 0;
        while self.get(p).is_some() {
            p += 1;
        }
        let mut out: Vec<usize> = Vec::new();
        for &(s, _) in self.items.borrow().iter() {
            if out.last() != Some(&s) {
                out.push(s);
            }
        }
        out
    }
}

/// One link of a `with` subject.
#[derive(Clone, Debug, PartialEq)]
pub struct SubjectLink {
    pub name: String,
    pub called: bool,
    pub indexed: bool,
}

/// What a dotted name's first link is (`headOf`).
pub struct Head {
    pub ty: Option<Rc<Node>>,
    pub class_ref: bool,
    pub unit_file: Option<String>,
}

/// The answer of `gatePascalCall`: null, the result as it was handed in, or another.
#[derive(Clone, Debug, PartialEq)]
pub enum Gate {
    Null,
    Same,
    Changed(Resolved),
}

impl Gate {
    fn from_overload(o: Option<Resolved>) -> Gate {
        match o {
            None => Gate::Same,
            Some(r) => Gate::Changed(r),
        }
    }
}

impl Cx<'_> {
    // -----------------------------------------------------------------------
    // Headers, {$ifdef} depths
    // -----------------------------------------------------------------------

    /// `headerClassAt`'s list for a file (the `headerClasses` memo).
    pub fn headers(&self, file: &str) -> X<Rc<Vec<pt::Header>>> {
        if let Some(V::Headers(h)) = self.m.get(M::HeaderClasses, file) {
            return Ok(h);
        }
        let lines = self.file_lines(file)?;
        let h = Rc::new(pt::header_list(&lines));
        self.m.builds.set(self.m.builds.get() + 1);
        self.m.set(M::HeaderClasses, file.to_string(), V::Headers(h.clone()));
        Ok(h)
    }

    /// `headerClassAt(filePath, line, context)`.
    pub fn header_class_at(&self, file: &str, line: f64) -> X<Option<String>> {
        let h = self.headers(file)?;
        Ok(pt::header_at(&h, line).and_then(|x| x.class_qn.clone()))
    }

    /// `headerRoutineAt(filePath, line, context)`.
    pub fn header_routine_at(&self, file: &str, line: f64) -> X<Option<String>> {
        let h = self.headers(file)?;
        Ok(pt::header_at(&h, line).and_then(|x| x.qn.clone()))
    }

    /// `routineHeaderAt(filePath, line, context)`: the line of the nearest
    /// routine header at or above a line, else the line itself. The reference
    /// reads the list from its start; the port finds the last header at or
    /// above the line and its last routine header (a NaN line passes every
    /// header in the reference: the last routine header of the file).
    pub fn routine_header_at(&self, file: &str, line: f64) -> X<f64> {
        let h = self.headers(file)?;
        if FORCE_SLOW.with(|f| f.get()) {
            // The reference's loop (proof support).
            let mut found = line;
            for x in h.iter() {
                if x.line > line {
                    break;
                }
                if x.routine {
                    found = x.line;
                }
            }
            return Ok(found);
        }
        let upto = self.routine_upto(file)?;
        let k = if line.is_nan() { h.len() } else { h.partition_point(|x| x.line <= line) };
        Ok(match k.checked_sub(1).map(|i| upto[i]) {
            Some(v) if !v.is_nan() => v,
            _ => line,
        })
    }

    /// `declaredUnderCondition(node, context)`.
    pub fn declared_under_condition(&self, n: &Node) -> X<bool> {
        let lines = self.file_lines(&n.file_path)?;
        let depths = match self.m.get(M::ConditionDepths, &n.file_path) {
            Some(V::Depths(d)) => d,
            _ => {
                let mut d = Vec::with_capacity(lines.len());
                let mut depth = 0.0;
                for text in lines.iter() {
                    d.push(depth);
                    if super::pascal_scope::contains2(text, b'{', b'$') {
                        depth = pt::condition_depth_after(text, depth);
                    }
                }
                let d = Rc::new(d);
                self.m.set(M::ConditionDepths, n.file_path.clone(), V::Depths(d.clone()));
                d
            }
        };
        let k = n.start_line as f64 - 1.0;
        let line = js::index(lines.len(), k).map(|i| lines[i].as_slice()).unwrap_or(&[]);
        let before = js::slice(line, 0.0, Some(n.start_column as f64));
        let depth = js::index(depths.len(), k).map_or(0.0, |i| depths[i]);
        Ok(pt::condition_depth_after(before, depth) > 0.0)
    }

    /// `classOfCall(ref, context)`.
    pub fn class_of_call(&self) -> X<Option<Rc<Node>>> {
        let qn = self.header_class_at(&self.r.file_path, self.r.line)?;
        let cls = match &qn {
            Some(q) => self.class_by_qualified_name(q, &self.r.file_path)?,
            None => None,
        };
        if cls.is_some() {
            return Ok(cls);
        }
        match self.node_by_id(&self.r.from_node_id)? {
            Some(routine) if routine.kind == "method" => self.class_of_routine(&routine),
            _ => Ok(None),
        }
    }

    // -----------------------------------------------------------------------
    // Scope lookup
    // -----------------------------------------------------------------------

    /// `nameInScope(name, cls, ref, context)`.
    pub fn name_in_scope(&self, name: &str, cls: Option<&Rc<Node>>) -> X<Option<Found>> {
        let decl = self.declaration_in_scope(&lc(name)?, cls)?;
        Ok(decl.filter(|d| is_routine(&d.node)))
    }

    /// `nestedRoutineInScope(lower, ref, context)`.
    pub fn nested_routine_in_scope(&self, lower: &str) -> X<Option<Found>> {
        let named = self.pascal_named(lower)?;
        // Whether any routine of the name is nested, kept per name (the reference reads the list for each call).
        let any_nested = match self.m.get(M::AnyNested, lower) {
            Some(V::Bool(b)) => b,
            _ => {
                let b = named.iter().any(|n| n.kind == "function" && n.qualified_name.contains("::"));
                self.m.set(M::AnyNested, lower.to_string(), V::Bool(b));
                b
            }
        };
        if !any_nested {
            return Ok(None);
        }
        let caller = self.routine_node(&self.r.from_node_id)?;
        let from_header = if caller.is_some() { None } else { self.header_routine_at(&self.r.file_path, self.r.line)? };
        let key = format!("{}|{}|{}", self.r.from_node_id, from_header.as_deref().unwrap_or(""), lower);
        if let Some(V::Found(f)) = self.m.get(M::NestedInScope, &key) {
            return Ok(f);
        }
        let mut found = None;
        if caller.as_ref().is_some_and(|c| c.language == "pascal") || from_header.is_some() {
            let chain = lc(caller.as_ref().map(|c| c.qualified_name.as_str()).or(from_header.as_deref()).unwrap())?;
            let mut best: Option<Rc<Node>> = None;
            let mut depth: i64 = -1;
            for n in named.iter() {
                let nested = if caller.is_some() {
                    self.is_nested_routine(n)?
                } else {
                    n.kind == "function" && n.language == "pascal" && n.qualified_name.contains("::")
                };
                if n.file_path != self.r.file_path || !nested {
                    continue;
                }
                if n.start_line as f64 > self.r.line && !self.declared_forward(n, self.r.line)? {
                    continue;
                }
                let outer = self.owner_of(n)?;
                if chain != outer && !chain.starts_with(&format!("{outer}::")) {
                    continue;
                }
                let len = outer.encode_utf16().count() as i64;
                if len > depth || (len == depth && n.start_line < best.as_ref().unwrap().start_line) {
                    best = Some(n.clone());
                    depth = len;
                }
            }
            if let Some(b) = best {
                found = Some(Found { node: b, resolved_by: "exact-match", confidence: 0.95 });
            }
        }
        self.m.set(M::NestedInScope, key, V::Found(found.clone()));
        Ok(found)
    }

    /// `declaredForward(routine, line, context)`: a header of its name, as
    /// indented as its own, that ends in `forward;`, read upwards from the
    /// line to the header indented less. The headers of a file are read once
    /// (`ForwardIndex`); `FORCE_SLOW` takes the reference's walk.
    pub fn declared_forward(&self, routine: &Node, line: f64) -> X<bool> {
        let lines = self.file_lines(&routine.file_path)?;
        let name = lc(&routine.name)?;
        let col = routine.start_column as usize;
        let start = js::min(line, lines.len() as f64) - 1.0;
        if !FORCE_SLOW.with(|f| f.get()) {
            // A start that is no whole place indexes no line on the way down (`lines[i]` undefined): false.
            if !(start >= 0.0) || start.fract() != 0.0 {
                return Ok(false);
            }
            return Ok(self.forward_index(&routine.file_path)?.declared(&name, col, start as usize));
        }
        let mut i = start;
        while i >= 0.0 {
            let Some(k) = js::index(lines.len(), i) else {
                // `lines[i]` at a fraction is undefined, which the pattern reads as "undefined": no header.
                i -= 1.0;
                continue;
            };
            let text = &lines[k];
            if let Some((indent, (s, e))) = pt::forward_header(text) {
                if indent < col {
                    return Ok(false);
                }
                if indent == col && st(&pt::ascii_lower(&text[s..e])) == name {
                    let mut t = pt::S_COMMENTS.apply(text);
                    let mut j = k + 1;
                    while j < lines.len() && j <= k + 4 && pt::split_count(&t, b'(' as u16) > pt::split_count(&t, b')' as u16) {
                        t.push(32);
                        t.extend(pt::S_COMMENTS.apply(&lines[j]));
                        j += 1;
                    }
                    if pt::says_forward(&t) {
                        return Ok(true);
                    }
                }
            }
            i -= 1.0;
        }
        Ok(false)
    }

    /// `declarationInScope(lower, cls, ref, context)`.
    pub fn declaration_in_scope(&self, lower: &str, cls: Option<&Rc<Node>>) -> X<Option<Found>> {
        if let Some(n) = self.nested_routine_in_scope(lower)? {
            return Ok(Some(n));
        }
        let key = format!("{}|{}|{}", cls.map_or("", |c| c.id.as_str()), self.r.file_path, lower);
        if let Some(V::Found(f)) = self.m.get(M::InScope, &key) {
            return Ok(f);
        }
        let mut found = None;
        let member = match cls {
            Some(c) => self.member_of_self(c, lower, &self.r.file_path)?,
            None => None,
        };
        if let Some(m) = member {
            found = Some(Found { node: m, resolved_by: "instance-method", confidence: 0.9 });
        } else if let Some(own) = self.own_unit_declaration(&self.r.file_path, lower)? {
            found = Some(Found { node: own, resolved_by: "exact-match", confidence: 0.9 });
        } else {
            if let Some(d) = self.used_unit_declaration(&self.r.file_path, lower)? {
                found = Some(Found { node: d, resolved_by: "import", confidence: 0.85 });
            }
        }
        self.m.set(M::InScope, key, V::Found(found.clone()));
        Ok(found)
    }

    /// `memberThroughPath(path, cls, ref, context, holdsRoutine)`.
    pub fn member_through_path(&self, path: &[String], cls: Option<&Rc<Node>>, holds_routine: bool) -> X<Option<Found>> {
        let Some((node, unit)) = self.member_at_path(path, cls)? else { return Ok(None) };
        if !is_routine(&node) && !(holds_routine && is_data_kind(node.kind) && self.is_procedural_data(&node)?) {
            return Ok(None);
        }
        Ok(Some(Found { node, resolved_by: if unit { "import" } else { "instance-method" }, confidence: 0.9 }))
    }

    /// `memberAtPath(path, cls, ref, context)`: the last link's declaration, and whether a unit's name qualified it.
    pub fn member_at_path(&self, path: &[String], cls: Option<&Rc<Node>>) -> X<Option<(Rc<Node>, bool)>> {
        let file = self.r.file_path.clone();
        let mut head = self.head_of(&path[0], cls)?;
        let mut rest: &[String] = &path[1..];
        let mut k = path.len() as i64 - 1;
        while head.is_none() && k >= 2 {
            let joined = lc(&path[..k as usize].join("."))?;
            if let Some(unit_file) = self.unit_file_named(&joined, &file)? {
                head = Some(Head { ty: None, class_ref: false, unit_file: Some(unit_file) });
                rest = &path[k as usize..];
            }
            k -= 1;
        }
        let Some(head) = head else { return Ok(None) };
        let mut ty = head.ty;
        let mut class_ref = head.class_ref;
        if let Some(uf) = &head.unit_file {
            let Some(decl) = self.unit_declaration(uf, &lc(&rest[0])?, &file)? else { return Ok(None) };
            if rest.len() == 1 {
                return Ok(Some((decl, true)));
            }
            class_ref = is_class_kind(decl.kind);
            ty = if class_ref { Some(decl) } else { self.type_of_member(&decl)? };
            rest = &rest[1..];
        }
        let mut i = 0;
        while i < rest.len() {
            let Some(t) = ty.clone() else { break };
            let lower = lc(&rest[i])?;
            let member = self.member_of_value(&t, &lower, &file)?;
            if i == rest.len() - 1 {
                return Ok(member.map(|m| (m, false)));
            }
            let ctor = match &member {
                Some(m) => class_ref && self.routine_keyword(m)?.as_deref() == Some("constructor"),
                None => class_ref && lower == "create",
            };
            if ctor {
                class_ref = false;
                i += 1;
                continue;
            }
            let Some(m) = member else { return Ok(None) };
            ty = self.type_of_member(&m)?;
            class_ref = false;
            i += 1;
        }
        Ok(None)
    }

    /// `headOf(name, cls, ref, context)`.
    pub fn head_of(&self, name: &str, cls: Option<&Rc<Node>>) -> X<Option<Head>> {
        let file = self.r.file_path.clone();
        if let Some(rest) = name.strip_prefix(':') {
            return Ok(Some(Head { ty: self.class_named(rest, &file)?, class_ref: false, unit_file: None }));
        }
        let lower = lc(name)?;
        if lower == "self" {
            return Ok(cls.map(|c| Head { ty: Some(c.clone()), class_ref: false, unit_file: None }));
        }
        if let Some(c) = cls {
            if let Some(m) = self.member_of_self(c, &lower, &file)? {
                return Ok(Some(Head { ty: self.type_of_member(&m)?, class_ref: false, unit_file: None }));
            }
        }
        let decl = match self.own_unit_declaration(&file, &lower)? {
            Some(d) => Some(d),
            None => self.used_unit_declaration(&file, &lower)?,
        };
        if let Some(d) = decl {
            return Ok(Some(if is_class_kind(d.kind) {
                Head { ty: Some(d), class_ref: true, unit_file: None }
            } else {
                Head { ty: self.type_of_member(&d)?, class_ref: false, unit_file: None }
            }));
        }
        Ok(self.unit_file_named(&lower, &file)?.map(|u| Head { ty: None, class_ref: false, unit_file: Some(u) }))
    }

    /// `assignedRoutineType(target, cls, ref, context)`: `None` for `undefined`.
    pub fn assigned_routine_type(&self, target: &str, cls: Option<&Rc<Node>>) -> X<Option<bool>> {
        let links: Vec<String> = target.split('.').map(str::to_string).collect();
        if links.len() == 1 && links[0].starts_with(':') {
            return self.routine_type_verdict(&units(&links[0][1..]), 0);
        }
        let node = if links.len() == 1 {
            self.declaration_in_scope(&lc(&links[0])?, cls)?.map(|f| f.node)
        } else {
            self.member_at_path(&links, cls)?.map(|(n, _)| n)
        };
        let Some(node) = node else { return Ok(None) };
        if !is_data_kind(node.kind) || node.kind == "enum_member" {
            return Ok(None);
        }
        let text = self.declared_type_text(&node)?;
        if text.is_empty() {
            return Ok(None);
        }
        self.routine_type_verdict(&text, 0)
    }

    /// `returnsRoutineType(routine, context)`.
    pub fn returns_routine_type(&self, routine: &Node) -> X<bool> {
        if !is_routine(routine) {
            return Ok(false);
        }
        let name: Option<Vec<u16>> = match &routine.return_type {
            Some(t) => Some(units(t)),
            None => {
                let sig = units(routine.signature.as_deref().unwrap_or(""));
                pt::colon_type_at_end(&sig).map(|(a, b)| sig[a..b].to_vec())
            }
        };
        match name {
            Some(n) if !n.is_empty() => Ok(self.routine_type_verdict(&n, 0)? == Some(true)),
            _ => Ok(false),
        }
    }

    // -----------------------------------------------------------------------
    // Declared types
    // -----------------------------------------------------------------------

    /// `typeOfMember(member, context)`.
    pub fn type_of_member(&self, member: &Node) -> X<Option<Rc<Node>>> {
        if let Some(V::Node(n)) = self.m.get(M::MemberTypes, &member.id) {
            return Ok(n);
        }
        let type_name: Option<String> = if member.kind == "method" || member.kind == "function" {
            match &member.return_type {
                Some(t) => Some(t.clone()),
                None => {
                    let sig = units(member.signature.as_deref().unwrap_or(""));
                    pt::colon_type_at_end(&sig).map(|(a, b)| st(&sig[a..b]))
                }
            }
        } else {
            let text = self.declared_type_text(member)?;
            pt::dotted_at(&text, 0).map(|e| st(&text[..e]))
        };
        let ty = match type_name {
            Some(t) if !t.is_empty() => self.class_named(&t, &member.file_path)?,
            _ => None,
        };
        self.m.set(M::MemberTypes, member.id.clone(), V::Node(ty.clone()));
        Ok(ty)
    }

    /// `declaredTypeText(node, context)`: the text of the declared type, from the declaration on.
    pub fn declared_type_text(&self, node: &Node) -> X<Vec<u16>> {
        let lines = self.file_lines(&node.file_path)?;
        let name = Lit::new(&units(&node.name)).ok_or("a declared name outside ASCII in a pattern")?;
        let property = node.kind == "property";
        let mut text: Vec<u16> = Vec::new();
        let mut i = node.start_line as i64 - 1;
        while i < node.start_line as i64 + 5 && i < lines.len() as i64 {
            if i < 0 {
                // `lines[-1].replace(…)`: the reference throws.
                return Err("the reference reads lines[-1]".into());
            }
            text.push(32);
            text.extend(pt::S_COMMENTS.apply(&lines[i as usize]));
            let m = if property { declared_property_type(&text, &name) } else { declared_value_type(&text, &name) };
            if let Some((a, b)) = m {
                return Ok(crate::jstext::trim(&text[a..b]).to_vec());
            }
            if property || !pt::ends_with_comma(&text) {
                break;
            }
            i += 1;
        }
        Ok(Vec::new())
    }

    /// `isProceduralData(node, context)`.
    pub fn is_procedural_data(&self, node: &Node) -> X<bool> {
        if let Some(V::Bool(b)) = self.m.get(M::Procedural, &node.id) {
            return Ok(b);
        }
        let text = self.declared_type_text(node)?;
        let b = self.routine_type_verdict(&text, 0)? == Some(true);
        self.m.set(M::Procedural, node.id.clone(), V::Bool(b));
        Ok(b)
    }

    /// `routineTypeVerdict(text, context, depth)`: `None` for `undefined`.
    pub fn routine_type_verdict(&self, text: &[u16], depth: u32) -> X<Option<bool>> {
        if pt::is_procedural_type(text) {
            return Ok(Some(true));
        }
        let name = pt::verdict_type_name(text).map(|(a, b)| {
            let n = &text[a..b];
            let cut = n.iter().rposition(|&u| u == b'.' as u16).map_or(0, |k| k + 1);
            pt::ascii_lower(&n[cut..])
        });
        let Some(name) = name.filter(|n| !n.is_empty()) else { return Ok(None) };
        if depth > 3 {
            return Ok(None);
        }
        let type_name = st(&name);
        let types = self.types_named(&type_name)?;
        if types.is_empty() {
            if RTL_PROCEDURAL_TYPES.contains(&type_name.as_str()) || pt::rtl_routine_type_name(&name) {
                return Ok(Some(true));
            }
            return Ok(if SYSTEM_VALUE_TYPES.contains(&type_name.as_str()) { Some(false) } else { None });
        }
        for t in types.iter() {
            if t.kind == "type_alias" && self.routine_type_verdict(&self.aliased_type_text(t)?, depth + 1)? == Some(true) {
                return Ok(Some(true));
            }
        }
        Ok(Some(false))
    }

    /// `typesNamed(lower, context)`.
    pub fn types_named(&self, lower: &str) -> X<Vec<Rc<Node>>> {
        let generic = match self.m.generic_types.borrow().as_ref() {
            Some(g) => Some(g.clone()),
            None => None,
        };
        let generic = match generic {
            Some(g) => g,
            None => {
                let mut map: std::collections::HashMap<String, Vec<Rc<Node>>> = Default::default();
                let mut add = |n: &Rc<Node>| -> X<()> {
                    let nu = units(&n.name);
                    let open = nu.iter().position(|&u| u == b'<' as u16);
                    let Some(open) = open else { return Ok(()) };
                    if n.language != "pascal" || open == 0 || !(n.kind == "type_alias" || is_class_kind(n.kind)) {
                        return Ok(());
                    }
                    let base = crate::jsstring::to_lower_case(crate::jstext::trim(&nu[..open])).ok_or("toLowerCase outside ASCII with no case tables")?;
                    map.entry(st(&base)).or_default().push(n.clone());
                    Ok(())
                };
                let kinds = ["type_alias", "class", "struct", "interface"];
                let names = self.ctx.get_node_names_of_kinds("pascal", &kinds);
                if self.ctx.failed() {
                    return Err("a host call failed".into());
                }
                match names {
                    Some(names) => {
                        let mut seen: HashSet<&String> = HashSet::new();
                        for name in names.iter() {
                            if !seen.insert(name) {
                                continue;
                            }
                            if name.contains('<') {
                                let nodes = self.ctx.get_nodes_by_name(name);
                                if self.ctx.failed() {
                                    return Err("a host call failed".into());
                                }
                                for n in nodes.iter() {
                                    add(n)?;
                                }
                            }
                        }
                    }
                    None => {
                        for kind in kinds {
                            for n in self.nodes_of_kind_streamed(kind)? {
                                add(&n)?;
                            }
                        }
                    }
                }
                let g = Rc::new(map);
                *self.m.generic_types.borrow_mut() = Some(g.clone());
                self.m.note_generic_types();
                g
            }
        };
        let mut out: Vec<Rc<Node>> = self.pascal_named(lower)?.iter().filter(|t| t.kind == "type_alias" || is_class_kind(t.kind)).cloned().collect();
        if let Some(g) = generic.get(lower) {
            out.extend(g.iter().cloned());
        }
        Ok(out)
    }

    /// `aliasedTypeText(alias, context)`: what a type declaration says after its `=`.
    pub fn aliased_type_text(&self, alias: &Node) -> X<Vec<u16>> {
        let lines = self.file_lines(&alias.file_path)?;
        let mut text: Vec<u16> = Vec::new();
        let mut i = alias.start_line as i64 - 1;
        while i < alias.start_line as i64 + 2 && i < lines.len() as i64 {
            if i < 0 {
                return Err("the reference reads lines[-1]".into());
            }
            text.push(32);
            text.extend(pt::S_COMMENTS.apply(&lines[i as usize]));
            if let Some(eq) = text.iter().position(|&u| u == b'=' as u16) {
                let rest = crate::jstext::trim(&text[eq + 1..]);
                if !rest.is_empty() {
                    return Ok(rest.to_vec());
                }
            }
            i += 1;
        }
        Ok(Vec::new())
    }

    // -----------------------------------------------------------------------
    // `with` statements
    // -----------------------------------------------------------------------

    /// `withSubjectMember(lower, ref, context)`.
    pub fn with_subject_member(&self, lower: &str) -> X<Option<Rc<Node>>> {
        let chain = self.with_statements_at()?;
        if chain.get(0).is_none() {
            return Ok(None);
        }
        let cls = self.class_of_call()?;
        let mut p = 0;
        while chain.get(p).is_some() {
            let Some(ty) = self.with_subject_type(&chain, p, cls.as_ref())? else { return Ok(None) };
            if let Some(m) = self.member_of_value(&ty, lower, &self.r.file_path)? {
                self.tag(if p == 0 { "with: the innermost subject's member" } else { "with: an outer subject's member" });
                return Ok(Some(m));
            }
            if !self.hierarchy_in_project(&ty)? {
                return Ok(None);
            }
            p += 1;
        }
        Ok(None)
    }

    /// `withStatementsAt(ref, context)`, and its subjects in the order a name is
    /// looked up in them (`with A, B do` is `with A do with B do`), read as far
    /// as they are asked: the statements holding the reference, the innermost
    /// first (a statement's parent ends where it ends or later, so the parents of
    /// one holding the reference hold it too).
    pub fn with_statements_at(&self) -> X<Chain> {
        let outline = self.with_outline_of(&self.r.file_path)?;
        let ls = js::index(outline.line_starts.len(), self.r.line - 1.0).map_or(f64::INFINITY, |k| outline.line_starts[k]);
        let at = ls + self.r.column;
        let st = &outline.statements;
        let (mut lo, mut hi, mut k) = (0i64, st.len() as i64 - 1, -1i64);
        while lo <= hi {
            let mid = (lo + hi) >> 1;
            if (st[mid as usize].start as f64) <= at {
                k = mid;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        Ok(Chain { outline: outline.clone(), at, next: std::cell::Cell::new(k), items: std::cell::RefCell::new(Vec::new()) })
    }

    /// The first member named `lower` of the subjects from place `p` of `chain`
    /// on (`outer` of withSubjectType, from `p + 1`, and matchPascalHelperCall's
    /// from 0), kept by the subject it starts from: the subjects after one are
    /// the same whatever reference reaches it. No subject on the way is being
    /// typed: typing recurses outward only (a subject's walk starts past every
    /// subject being typed), and matchPascalHelperCall's walk types none first.
    /// History, as `subjectTypes` is (it is built on it).
    pub fn outer_member(&self, chain: &Chain, p: usize, lower: &str, cls: Option<&Rc<Node>>) -> X<Option<Rc<Node>>> {
        let Some((s0, k0)) = chain.get(p) else { return Ok(None) };
        let key0 = format!("{}|{}|{}|{}", self.r.file_path, chain.outline.statements[s0].start, k0, lower);
        if let Some(V::Node(n)) = self.m.get(M::OuterMember, &key0) {
            return Ok(n);
        }
        let mut found = None;
        let mut q = p;
        while let Some((s, k)) = chain.get(q) {
            if q > p {
                let key = format!("{}|{}|{}|{}", self.r.file_path, chain.outline.statements[s].start, k, lower);
                if let Some(V::Node(n)) = self.m.get(M::OuterMember, &key) {
                    found = n;
                    break;
                }
            }
            if let Some(around) = self.with_subject_type(chain, q, cls)? {
                if let Some(m) = self.member_of_value(&around, lower, &self.r.file_path)? {
                    found = Some(m);
                    break;
                }
            }
            q += 1;
        }
        self.m.set(M::OuterMember, key0, V::Node(found.clone()));
        Ok(found)
    }

    /// `withOutlineOf(filePath, context)`.
    pub fn with_outline_of(&self, file: &str) -> X<Rc<WithOutline>> {
        if let Some(V::With(w)) = self.m.get(M::WithOutlines, file) {
            return Ok(w);
        }
        let lines = self.file_lines(file)?;
        let mut line_starts = Vec::with_capacity(lines.len());
        let mut offset = 0usize;
        for l in lines.iter() {
            line_starts.push(offset as f64);
            offset += l.len() + 1;
        }
        let text = join_lines(&lines);
        let mut statements = Vec::new();
        if says_with(&text) {
            let headers = self.headers(file)?;
            let resets: Vec<usize> =
                headers.iter().map(|h| js::index(line_starts.len(), h.line - 1.0).map_or(text.len(), |k| line_starts[k] as usize)).collect();
            statements = scan_with_statements(&text, &resets);
        }
        let w = Rc::new(WithOutline { statements, line_starts });
        self.m.set(M::WithOutlines, file.to_string(), V::With(w.clone()));
        Ok(w)
    }

    /// `withSubjectType(subjects, p, cls, ref, context)`: memo first (keyed by
    /// the file, the statement's start and the subject: the first reference to
    /// ask decides), set to null while it is typed (a cycle answers null).
    /// The reference recurses through the subjects around one; the port
    /// follows it while fewer than `MAX_SUBJECT_DEPTH` are being typed at once
    /// and defers past that (real code nests a few).
    pub fn with_subject_type(&self, chain: &Chain, p: usize, cls: Option<&Rc<Node>>) -> X<Option<Rc<Node>>> {
        let (si, k) = chain.get(p).expect("a subject asked is one the chain holds");
        let statement = &chain.outline.statements[si];
        let key = format!("{}|{}|{}", self.r.file_path, statement.start, k);
        if let Some(V::Node(n)) = self.m.get(M::SubjectTypes, &key) {
            return Ok(n);
        }
        if self.typing.borrow().len() >= MAX_SUBJECT_DEPTH {
            return Err("with subjects typed within one another past the port's bound".into());
        }
        self.m.set(M::SubjectTypes, key.clone(), V::Node(None));
        self.typing.borrow_mut().insert(key.clone());
        let out = (|| -> X<Option<Rc<Node>>> {
            let mut text: &[u16] = &statement.subjects[k];
            while text.first() == Some(&(b'(' as u16)) && closing_bracket(text, 0) == Some(text.len() - 1) {
                text = crate::jstext::trim(&text[1..text.len() - 1]);
            }
            if let Some((a, b)) = pt::cast_type(text) {
                self.tag("with: a cast subject");
                return self.class_named(&st(&text[a..b]), &self.r.file_path);
            }
            let links = subject_links(text);
            let outer = |lower: &str| -> X<Option<Rc<Node>>> { self.outer_member(chain, p + 1, lower, cls) };
            match links {
                Some(l) => self.type_of_links(&l, cls, &outer),
                None => Ok(None),
            }
        })();
        self.typing.borrow_mut().remove(&key);
        let ty = out?;
        self.m.set(M::SubjectTypes, key, V::Node(ty.clone()));
        Ok(ty)
    }

    /// `typeOfLinks(links, cls, ref, context, outer)`.
    pub fn type_of_links(&self, links: &[SubjectLink], cls: Option<&Rc<Node>>, outer: &dyn Fn(&str) -> X<Option<Rc<Node>>>) -> X<Option<Rc<Node>>> {
        let file = self.r.file_path.clone();
        let head = &links[0];
        let lower = st(&pt::ascii_lower(&units(&head.name)));
        let mut rest: &[SubjectLink] = &links[1..];
        let mut ty: Option<Rc<Node>>;
        let mut class_ref = false;
        let around = if lower == "self" || lower == "result" { None } else { outer(&lower)? };
        if lower == "self" {
            ty = cls.cloned();
        } else if lower == "result" {
            let text = self.result_type_text()?.unwrap_or_default();
            ty = self.type_of_text(&text, &file, head.indexed, 0)?;
        } else if let Some(a) = around {
            (ty, class_ref) = self.value_of_declaration(&a, head)?;
        } else {
            let local = if head.called { None } else { self.local_type_text(&lower)? };
            if let Some(local) = local {
                self.tag("with: a local's declared type");
                ty = self.type_of_text(&local, &file, head.indexed, 0)?;
            } else {
                let mut decl = self.nested_routine_in_scope(&lower)?.map(|f| f.node);
                if decl.is_none() {
                    if let Some(c) = cls {
                        decl = self.member_of_self(c, &lower, &file)?;
                    }
                }
                if decl.is_none() {
                    decl = self.own_unit_declaration(&file, &lower)?;
                }
                if decl.is_none() {
                    decl = self.used_unit_declaration(&file, &lower)?;
                }
                let unit_file = if decl.is_some() { None } else { self.unit_file_named(&lower, &file)? };
                if let Some(d) = decl {
                    (ty, class_ref) = self.value_of_declaration(&d, head)?;
                } else if unit_file.is_some() && !rest.is_empty() {
                    let in_unit = self.unit_declaration(unit_file.as_deref().unwrap(), &st(&pt::ascii_lower(&units(&rest[0].name))), &file)?;
                    let Some(in_unit) = in_unit else { return Ok(None) };
                    (ty, class_ref) = self.value_of_declaration(&in_unit, &rest[0])?;
                    rest = &rest[1..];
                } else {
                    let hu = units(&head.name);
                    ty = if hu.len() >= 2 && hu[0] == b'T' as u16 && (0x41..=0x5A).contains(&hu[1]) { self.class_named(&head.name, &file)? } else { None };
                    class_ref = !head.called;
                }
            }
        }
        for link in rest {
            let Some(t) = ty.clone() else { return Ok(None) };
            let name = st(&pt::ascii_lower(&units(&link.name)));
            let member = self.member_of_value(&t, &name, &file)?;
            let ctor = match &member {
                Some(m) => class_ref && self.routine_keyword(m)?.as_deref() == Some("constructor"),
                None => class_ref && name == "create",
            };
            if ctor {
                class_ref = false;
                continue;
            }
            let Some(m) = member else { return Ok(None) };
            ty = self.value_type_of(&m, link.indexed)?;
            class_ref = false;
        }
        Ok(ty)
    }

    /// `valueOfDeclaration(decl, link, context)`: (the type, whether it is a class written as a value).
    pub fn value_of_declaration(&self, decl: &Rc<Node>, link: &SubjectLink) -> X<(Option<Rc<Node>>, bool)> {
        if is_class_kind(decl.kind) {
            return Ok((Some(decl.clone()), !link.called));
        }
        if decl.kind == "type_alias" {
            return Ok((self.class_named(&decl.name, &decl.file_path)?, !link.called));
        }
        Ok((self.value_type_of(decl, link.indexed)?, false))
    }

    /// `valueTypeOf(member, indexed, context)`.
    pub fn value_type_of(&self, member: &Node, indexed: bool) -> X<Option<Rc<Node>>> {
        if is_routine(member) {
            let result: Option<Vec<u16>> = match &member.return_type {
                Some(t) => Some(units(t)),
                None => {
                    let sig = units(member.signature.as_deref().unwrap_or(""));
                    pt::result_type(&sig).map(|(a, b)| sig[a..b].to_vec())
                }
            };
            return match result {
                Some(r) if !r.is_empty() => self.type_of_text(&r, &member.file_path, indexed, 0),
                _ => Ok(None),
            };
        }
        let array_property = if indexed && member.kind == "property" {
            let lines = self.file_lines(&member.file_path)?;
            let line = js::index(lines.len(), member.start_line as f64 - 1.0).map(|k| lines[k].as_slice()).unwrap_or(&[]);
            let name = Lit::new(&units(&member.name)).ok_or("a property name outside ASCII in a pattern")?;
            pt::says_array_property(line, &name)
        } else {
            false
        };
        let text = self.declared_type_text(member)?;
        self.type_of_text(&text, &member.file_path, indexed && !array_property, 0)
    }

    /// `typeOfText(text, fromFile, indexed, context, depth)`.
    pub fn type_of_text(&self, text: &[u16], from: &str, indexed: bool, depth: u32) -> X<Option<Rc<Node>>> {
        let t = pt::type_text_core(text);
        let name = pt::type_name(t).map(|(a, b)| st(&t[a..b]));
        if !indexed {
            return match name {
                Some(n) => self.class_named(&n, from),
                None => Ok(None),
            };
        }
        let element = pt::array_element(t).or_else(|| pt::generic_element(t)).map(|(a, b)| st(&t[a..b]));
        if let Some(e) = element {
            self.tag("with: an indexed element");
            return self.class_named(&e, from);
        }
        let Some(name) = name else { return Ok(None) };
        if depth > 3 {
            return Ok(None);
        }
        let last = name.rsplit('.').next().unwrap_or(&name);
        for alias in self.types_named(&lc(last)?)?.iter() {
            if alias.kind != "type_alias" {
                continue;
            }
            let at = self.aliased_type_text(alias)?;
            if let Some(ty) = self.type_of_text(&at, &alias.file_path, true, depth + 1)? {
                return Ok(Some(ty));
            }
        }
        match self.class_named(&name, from)? {
            Some(c) => self.default_property_type(&c),
            None => Ok(None),
        }
    }

    /// `defaultPropertyType(cls, context)`.
    pub fn default_property_type(&self, cls: &Rc<Node>) -> X<Option<Rc<Node>>> {
        if let Some(V::Node(n)) = self.m.get(M::DefaultProperties, &cls.id) {
            return Ok(n);
        }
        self.m.set(M::DefaultProperties, cls.id.clone(), V::Node(None));
        let mut ty = None;
        for c in self.ancestors_of(cls)?.iter() {
            let owner = lc(&c.qualified_name)?;
            let mut property = None;
            for n in self.in_file(&c.file_path)?.iter() {
                if n.kind != "property" || self.owner_of(n)? != owner {
                    continue;
                }
                let lines = self.file_lines(&n.file_path)?;
                let a = js::index(lines.len(), n.start_line as f64 - 1.0).map(|k| lines[k].as_slice()).unwrap_or(&[]);
                let b = js::index(lines.len(), n.start_line as f64).map(|k| lines[k].as_slice()).unwrap_or(&[]);
                let mut text = a.to_vec();
                text.push(32);
                text.extend_from_slice(b);
                let text = pt::S_PROPERTY.apply(&text);
                if pt::says_default_property(&text) {
                    property = Some(n.clone());
                    break;
                }
            }
            if let Some(p) = property {
                ty = self.value_type_of(&p, false)?;
                break;
            }
        }
        self.m.set(M::DefaultProperties, cls.id.clone(), V::Node(ty.clone()));
        Ok(ty)
    }

    /// `resultTypeText(ref, context)`: `None` for `undefined`.
    pub fn result_type_text(&self) -> X<Option<Vec<u16>>> {
        let routine = self.routine_node(&self.r.from_node_id)?;
        let signature: Vec<u16> = match &routine {
            Some(r) => units(r.signature.as_deref().unwrap_or("")),
            None => {
                let lines = self.file_lines(&self.r.file_path)?;
                let from = self.routine_header_at(&self.r.file_path, self.r.line)?;
                let mut text: Vec<u16> = Vec::new();
                let mut i = from;
                while i <= self.r.line && i < from + 6.0 && i <= lines.len() as f64 {
                    let Some(k) = js::index(lines.len(), i - 1.0) else {
                        // `lines[i - 1]!.replace(…)` of undefined: the reference throws.
                        return Err("the reference reads a line that is not there".into());
                    };
                    text.push(32);
                    text.extend(pt::S_RESULT.apply(&lines[k]));
                    if pt::ends_with_semicolon(&text) && pt::split_count(&text, b'(' as u16) <= pt::split_count(&text, b')' as u16) {
                        break;
                    }
                    i += 1.0;
                }
                pt::strip_function_head(&text)
            }
        };
        if let Some(r) = &routine {
            if let Some(t) = &r.return_type {
                return Ok(Some(units(t)));
            }
        }
        let trimmed = crate::jstext::trim(&signature);
        Ok(pt::result_type(trimmed).map(|(a, b)| trimmed[a..b].to_vec()))
    }

    /// `localTypeText(lower, ref, context)`: the nearest declared type of a
    /// parameter or local of the calling routine above the reference.
    pub fn local_type_text(&self, lower: &str) -> X<Option<Vec<u16>>> {
        let lines = self.file_lines(&self.r.file_path)?;
        let from = self.routine_header_at(&self.r.file_path, self.r.line)?;
        let name = Lit::new(&units(lower)).ok_or("a name outside ASCII in a pattern")?;
        if let Some((lo, hi)) = self.line_range(from, lines.len(), lower) {
            // The lines that declare the name, each read once; the last at or above the reference not in a nested routine elsewhere.
            let decl = self.declaring("local", &self.r.file_path, lower, |raw| {
                let text = pt::S_LOCALS.apply(raw);
                Ok(local_declares(&text, &name).or_else(|| local_created(&text, &name)).and_then(|(a, b)| {
                    let t = crate::jstext::trim(&text[a..b]);
                    (!t.is_empty()).then(|| t.to_vec())
                }))
            })?;
            // The last of them in range that no nested routine above the reference holds (an index, not a walk back).
            let kept = self.kept_index("local", &self.r.file_path, lower, || decl.iter().map(|(l, _)| *l as f64).collect())?;
            return Ok(kept.last_kept(lo, hi, self.r.line).map(|k| decl[k].1.clone()));
        }
        let elsewhere: Vec<(f64, f64)> =
            self.nested_routine_spans(&self.r.file_path)?.iter().filter(|(s, e)| self.r.line < *s || self.r.line > *e).copied().collect();
        let mut found = None;
        let mut i = js::max(1.0, from);
        while i <= self.r.line && i <= lines.len() as f64 {
            let Some(k) = js::index(lines.len(), i - 1.0) else {
                // `lines[i - 1]` at a fraction is undefined: `mentions` reads it as
                // "undefined", and `undefined.replace` throws where that is the name.
                if lower == "undefined" && !elsewhere.iter().any(|(s, e)| i >= *s && i <= *e) {
                    return Err("the reference reads a line that is not there".into());
                }
                i += 1.0;
                continue;
            };
            let raw = &lines[k];
            if pt::word_matches(raw, &name, 0).is_none() || elsewhere.iter().any(|(s, e)| i >= *s && i <= *e) {
                i += 1.0;
                continue;
            }
            let text = pt::S_LOCALS.apply(raw);
            let m = local_declares(&text, &name).or_else(|| local_created(&text, &name));
            if let Some((a, b)) = m {
                let t = crate::jstext::trim(&text[a..b]);
                if !t.is_empty() {
                    found = Some(t.to_vec());
                }
            }
            i += 1.0;
        }
        Ok(found)
    }

    /// `nestedRoutineSpans(filePath, context)`.
    pub fn nested_routine_spans(&self, file: &str) -> X<Rc<Vec<(f64, f64)>>> {
        if let Some(V::Spans(s)) = self.m.get(M::NestedSpans, file) {
            return Ok(s);
        }
        let mut spans = Vec::new();
        for n in self.in_file(file)?.iter() {
            if self.is_nested_routine(n)? {
                spans.push((n.start_line as f64, n.end_line as f64));
            }
        }
        let spans = Rc::new(spans);
        self.m.set(M::NestedSpans, file.to_string(), V::Spans(spans.clone()));
        Ok(spans)
    }

    /// `hierarchyInProject(cls, context)`.
    pub fn hierarchy_in_project(&self, cls: &Rc<Node>) -> X<bool> {
        if let Some(V::Bool(b)) = self.m.get(M::WholeHierarchies, &cls.id) {
            return Ok(b);
        }
        let mut whole = true;
        for c in self.ancestors_of(cls)?.iter() {
            if helper_head(c).is_some() {
                let mut outside = false;
                for name in self.supertypes_of(c)?.iter() {
                    if self.visible_class_named(name, &c.file_path)?.is_none() {
                        outside = true;
                        break;
                    }
                }
                if outside {
                    whole = false;
                    break;
                }
                continue;
            }
            let lines = self.file_lines(&c.file_path)?;
            let (a, b) = js::slice_range(lines.len(), c.start_line as f64 - 1.0, Some(c.start_line as f64 + 1.0));
            let mut head: Vec<u16> = Vec::new();
            for (k, l) in lines[a..b].iter().enumerate() {
                if k > 0 {
                    head.push(32);
                }
                head.extend_from_slice(l);
            }
            let head = pt::S_HEAD.apply(&head);
            let parent_interface = match pt::interface_parent(&head) {
                Some((s, e)) => {
                    let n = &head[s..e];
                    let cut = n.iter().rposition(|&u| u == b'.' as u16).map_or(0, |k| k + 1);
                    Some(st(&pt::ascii_lower(&n[cut..])))
                }
                None => None,
            };
            if pt::is_object_head(&head) || parent_interface.as_deref().is_some_and(|p| !IMPLICIT_ROOTS.contains(&p)) {
                whole = false;
                break;
            }
            let base = self.declared_supertypes(c)?.first().cloned();
            if let Some(base) = base.filter(|b| !b.is_empty()) {
                let bu = units(&base);
                let interface_like = bu.len() >= 2 && bu[0] == b'I' as u16 && (0x41..=0x5A).contains(&bu[1]);
                if !interface_like && !IMPLICIT_ROOTS.contains(&lc(&base)?.as_str()) && self.class_named(&base, &c.file_path)?.is_none() {
                    whole = false;
                    break;
                }
            }
        }
        self.m.set(M::WholeHierarchies, cls.id.clone(), V::Bool(whole));
        Ok(whole)
    }

    // -----------------------------------------------------------------------
    // The result gate
    // -----------------------------------------------------------------------

    /// `gatePascalCall(result, ref, context)`.
    pub fn gate_pascal_call(&self, result: &Resolved) -> X<Gate> {
        let r = self.r;
        if super::pascal_scope::is_pascal_inherited_call(r) {
            self.tag("gate: an inherited call");
            return Ok(Gate::Same);
        }
        let Some(target) = self.node_by_id(&result.target_node_id)? else { return Ok(Gate::Same) };
        let bare = self.is_bare_call()?;
        if bare {
            let lower = lc(&r.reference_name)?;
            if let Some(member) = self.with_subject_member(&lower)? {
                if !is_routine(&member) && !(is_data_kind(member.kind) && self.is_procedural_data(&member)?) {
                    return Ok(Gate::Null);
                }
                if member.id == target.id
                    || (member.qualified_name == target.qualified_name && member.kind == target.kind && member.file_path == target.file_path)
                {
                    return Ok(Gate::from_overload(self.pascal_overload_for(result)?));
                }
                self.remember(&member);
                let mut changed = result.clone();
                changed.target_node_id = member.id.clone();
                changed.confidence = 0.9;
                changed.resolved_by = "instance-method";
                return Ok(Gate::Changed(self.pascal_overload_for(&changed)?.unwrap_or(changed)));
            }
        }
        if is_data_kind(target.kind) {
            self.tag("gate: a call to data");
            return self.gate_data_call(&target, result);
        }
        if self.is_nested_routine(&target)? {
            self.tag("gate: a nested routine");
            return match self.gate_nested_target(result)? {
                Gate::Null => Ok(Gate::Null),
                Gate::Same => Ok(Gate::from_overload(self.pascal_overload_for(result)?)),
                Gate::Changed(c) => Ok(Gate::Changed(self.pascal_overload_for(&c)?.unwrap_or(c))),
            };
        }
        if is_routine(&target) && self.helper_owned(&target)? {
            let owner = self.class_of_routine(&target)?.expect("a helper's method has its class");
            if !self.helper_visible(&owner, &r.file_path)? {
                self.tag("gate: a helper out of scope");
                return Ok(Gate::Null);
            }
            self.tag("gate: a helper in scope");
        }
        if bare && is_routine(&target) {
            let lower = lc(&r.reference_name)?;
            let cls = self.class_of_call()?;
            let Some(decl) = self.declaration_in_scope(&lower, cls.as_ref())? else {
                if self.scope_known(&r.file_path)? {
                    self.tag("gate: a bare call out of every scope");
                    return Ok(Gate::Null);
                }
                return Ok(Gate::from_overload(self.pascal_overload_for(result)?));
            };
            let declared = if is_routine(&decl.node) { decl.node.clone() } else { self.routine_alternative(&decl.node)?.unwrap_or_else(|| decl.node.clone()) };
            if self.same_routine(&declared, &target)? {
                return Ok(Gate::from_overload(self.pascal_overload_for(result)?));
            }
            if !self.is_nested_routine(&declared)? && self.declared_as_local(&lower)? {
                self.tag("gate: a parameter or local of the caller");
                return Ok(Gate::Null);
            }
            if !is_routine(&declared) && !(is_data_kind(declared.kind) && self.is_procedural_data(&declared)?) {
                return Ok(Gate::Null);
            }
            let mut chosen = declared.clone();
            if is_routine(&declared) && !declared.qualified_name.contains("::") {
                // The unit routines of the name the file sees, kept per name and file (with each one's range).
                let set = self.gate_overloads(&lower, &r.file_path)?;
                if set.index.contains_key(&target.id) && self.fits_arguments(&target)? {
                    return Ok(Gate::from_overload(self.pascal_overload_for(result)?));
                }
                // `fitting.find(takesExactly) ?? fitting.find(declared) ?? fitting[0] ?? declared`.
                let count = self.count()?;
                let (exact, loose) = match count {
                    None => (None, if set.nodes.is_empty() { None } else { Some(0) }),
                    Some(c) => {
                        let p = set.picks(c);
                        (p.exact.first().copied(), p.loose.first().copied())
                    }
                };
                let declared_fits = set.index.get(&declared.id).is_some_and(|&i| match (count, set.ranges[i]) {
                    (None, _) | (_, None) => true,
                    (Some(c), Some((lo, hi))) => c >= lo && c <= hi,
                });
                chosen = match exact {
                    Some(i) => set.nodes[i].clone(),
                    None if declared_fits => set.nodes[set.index[&declared.id]].clone(),
                    None => loose.map_or_else(|| declared.clone(), |i| set.nodes[i].clone()),
                };
                if self.same_routine(&chosen, &target)? {
                    return Ok(Gate::from_overload(self.pascal_overload_for(result)?));
                }
                self.tag("gate: an overload among units");
            }
            self.tag("gate: what the scope declares first");
            self.remember(&chosen);
            let mut changed = result.clone();
            changed.target_node_id = chosen.id.clone();
            changed.confidence = decl.confidence;
            changed.resolved_by = decl.resolved_by;
            return Ok(Gate::Changed(self.pascal_overload_for(&changed)?.unwrap_or(changed)));
        }
        Ok(Gate::from_overload(self.pascal_overload_for(result)?))
    }

    /// The unit routines of a name a file sees (`gatePascalCall`'s overloads), kept per name and file.
    fn gate_overloads(&self, lower: &str, file: &str) -> X<Rc<super::pascal_fast::OverloadSet>> {
        let key = format!("{file}|{lower}");
        if let Some(V::Any(a)) = self.m.get(M::GateOverloads, &key) {
            if let Ok(t) = a.downcast::<super::pascal_fast::OverloadSet>() {
                return Ok(t);
            }
        }
        let mut overloads = Vec::new();
        for n in self.pascal_named(lower)?.iter() {
            if n.kind == "function" && !n.qualified_name.contains("::") && self.unit_routine_in_scope(n, file)? {
                overloads.push(n.clone());
            }
        }
        let set = Rc::new(super::pascal_fast::OverloadSet::new(overloads));
        self.m.set(M::GateOverloads, key, V::Any(set.clone()));
        Ok(set)
    }

    /// `gatePascalDataCall(target, result, ref, context)`.
    fn gate_data_call(&self, target: &Rc<Node>, result: &Resolved) -> X<Gate> {
        if !self.is_bare_call()? {
            return Ok(if target.language == "pascal" && self.is_procedural_data(target)? { Gate::Same } else { Gate::Null });
        }
        let lower = lc(&self.r.reference_name)?;
        if self.declared_in_routine(&lower)? {
            return Ok(Gate::Null);
        }
        let cls = self.class_of_call()?;
        let Some(decl) = self.declaration_in_scope(&lower, cls.as_ref())? else {
            let only = target.language == "pascal" && self.pascal_named(&lower)?.iter().all(|n| n.id == target.id || n.kind == "import");
            return Ok(if only && self.is_procedural_data(target)? { Gate::Same } else { Gate::Null });
        };
        if !is_routine(&decl.node) && !(is_data_kind(decl.node.kind) && self.is_procedural_data(&decl.node)?) {
            return Ok(Gate::Null);
        }
        if decl.node.id == target.id {
            return Ok(Gate::Same);
        }
        self.remember(&decl.node);
        let mut changed = result.clone();
        changed.target_node_id = decl.node.id.clone();
        changed.confidence = decl.confidence;
        changed.resolved_by = decl.resolved_by;
        Ok(Gate::Changed(changed))
    }

    /// `gatePascalNestedTarget(result, ref, context)`.
    fn gate_nested_target(&self, result: &Resolved) -> X<Gate> {
        if !self.is_bare_call()? {
            return Ok(Gate::Null);
        }
        let lower = lc(&self.r.reference_name)?;
        let cls = self.class_of_call()?;
        let decl = self.declaration_in_scope(&lower, cls.as_ref())?;
        let Some(decl) = decl else { return Ok(Gate::Null) };
        if !is_routine(&decl.node) && !(is_data_kind(decl.node.kind) && self.is_procedural_data(&decl.node)?) {
            return Ok(Gate::Null);
        }
        if decl.node.id == result.target_node_id {
            return Ok(Gate::Same);
        }
        self.remember(&decl.node);
        let mut changed = result.clone();
        changed.target_node_id = decl.node.id.clone();
        changed.confidence = decl.confidence;
        changed.resolved_by = decl.resolved_by;
        Ok(Gate::Changed(changed))
    }

    /// `declaredAsLocal(lower, ref, context)`.
    pub fn declared_as_local(&self, lower: &str) -> X<bool> {
        let lines = self.file_lines(&self.r.file_path)?;
        let from = self.routine_header_at(&self.r.file_path, self.r.line)?;
        let name = Lit::new(&units(lower)).ok_or("a name outside ASCII in a pattern")?;
        if let Some((lo, hi)) = self.line_range(from, lines.len(), lower) {
            let decl = self.declaring("asLocal", &self.r.file_path, lower, |raw| Ok(local_declaration(&pt::S_LOCALS.apply(raw), &name).then_some(())))?;
            let kept = self.kept_index("asLocal", &self.r.file_path, lower, || decl.iter().map(|(l, _)| *l as f64).collect())?;
            return Ok(kept.last_kept(lo, hi, self.r.line).is_some());
        }
        let elsewhere: Vec<(f64, f64)> =
            self.nested_routine_spans(&self.r.file_path)?.iter().filter(|(s, e)| self.r.line < *s || self.r.line > *e).copied().collect();
        let mut i = js::max(1.0, from);
        while i <= self.r.line && i <= lines.len() as f64 {
            let Some(k) = js::index(lines.len(), i - 1.0) else {
                if lower == "undefined" && !elsewhere.iter().any(|(s, e)| i >= *s && i <= *e) {
                    return Err("the reference reads a line that is not there".into());
                }
                i += 1.0;
                continue;
            };
            let raw = &lines[k];
            if pt::word_matches(raw, &name, 0).is_none() || elsewhere.iter().any(|(s, e)| i >= *s && i <= *e) {
                i += 1.0;
                continue;
            }
            if local_declaration(&pt::S_LOCALS.apply(raw), &name) {
                return Ok(true);
            }
            i += 1.0;
        }
        Ok(false)
    }

    /// `declaredInRoutine(lower, ref, context)`.
    pub fn declared_in_routine(&self, lower: &str) -> X<bool> {
        let lines = self.file_lines(&self.r.file_path)?;
        let from = self.routine_header_at(&self.r.file_path, self.r.line)?;
        let name = Lit::new(&units(lower)).ok_or("a name outside ASCII in a pattern")?;
        if let Some((lo, hi)) = self.line_range(from, lines.len(), lower) {
            let decl = self.declaring("inRoutine", &self.r.file_path, lower, |raw| Ok(routine_declares(&pt::S_ROUTINE.apply(raw), &name).then_some(())))?;
            let k = decl.partition_point(|(l, _)| (*l as f64) <= hi);
            return Ok(k > 0 && decl[k - 1].0 as f64 >= lo);
        }
        let mut i = js::max(1.0, from);
        while i <= self.r.line && i <= lines.len() as f64 {
            let Some(k) = js::index(lines.len(), i - 1.0) else {
                if lower == "undefined" {
                    return Err("the reference reads a line that is not there".into());
                }
                i += 1.0;
                continue;
            };
            let text = &lines[k];
            if pt::word_matches(text, &name, 0).is_some() && routine_declares(&pt::S_ROUTINE.apply(text), &name) {
                return Ok(true);
            }
            i += 1.0;
        }
        Ok(false)
    }

    /// The lines a routine's own declarations are read on: from `max(1, from)`
    /// to the reference's line and the file's end, when the start is a whole
    /// number and the name is made of word units (the index's case); `None`
    /// sends the caller down the reference's own loop.
    fn line_range(&self, from: f64, len: usize, lower: &str) -> Option<(f64, f64)> {
        if FORCE_SLOW.with(|f| f.get()) {
            return None;
        }
        let lo = js::max(1.0, from);
        let word = !lower.is_empty() && lower.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') && !lower.bytes().any(|b| b.is_ascii_uppercase());
        (lo.is_finite() && lo.fract() == 0.0 && word).then(|| (lo, js::min(self.r.line, len as f64)))
    }

    /// `unitRoutineInScope(routine, fromFile, context)`.
    pub fn unit_routine_in_scope(&self, routine: &Node, from: &str) -> X<bool> {
        let unit = self.unit_files_of(&routine.file_path)?[0].clone();
        let own = self.own_unit_files(from)?;
        if own.contains(&unit) || own.contains(&routine.file_path) {
            return Ok(true);
        }
        Ok(self.used_index(from)?.contains_key(&unit) && self.exported_routine(routine)?)
    }

    /// `fitsArguments(routine, ref, context)`.
    pub fn fits_arguments(&self, routine: &Node) -> X<bool> {
        let count = self.count()?;
        let range = pt::parameter_range(&routine.signature.as_deref().map(units).unwrap_or_default());
        Ok(match (count, range) {
            (None, _) | (_, None) => true,
            (Some(k), Some((lo, hi))) => k >= lo && k <= hi,
        })
    }

    /// `takesExactly(routine, ref, context)`.
    pub fn takes_exactly(&self, routine: &Node) -> X<bool> {
        let count = self.count()?;
        let range = pt::parameter_range(&routine.signature.as_deref().map(units).unwrap_or_default());
        Ok(match (count, range) {
            (Some(k), Some((lo, hi))) => lo == k && hi == k,
            _ => false,
        })
    }

    /// `sameRoutine(a, b, context)`.
    pub fn same_routine(&self, a: &Node, b: &Node) -> X<bool> {
        if a.id == b.id {
            return Ok(true);
        }
        if !is_routine(a) || !is_routine(b) || lc(&a.qualified_name)? != lc(&b.qualified_name)? {
            return Ok(false);
        }
        Ok(a.file_path == b.file_path || self.unit_files_of(&a.file_path)?[0] == self.unit_files_of(&b.file_path)?[0])
    }

    /// `routineAlternative(decl, context)`.
    pub fn routine_alternative(&self, decl: &Node) -> X<Option<Rc<Node>>> {
        if decl.qualified_name.contains("::") {
            return Ok(None);
        }
        let unit = self.unit_files_of(&decl.file_path)?[0].clone();
        let qn = lc(&decl.qualified_name)?;
        for n in self.pascal_named(&lc(&decl.name)?)?.iter() {
            if n.kind == "function" && lc(&n.qualified_name)? == qn && self.unit_files_of(&n.file_path)?[0] == unit {
                return Ok(Some(n.clone()));
            }
        }
        Ok(None)
    }

    /// `helperOwned(member, context)`.
    pub fn helper_owned(&self, member: &Node) -> X<bool> {
        Ok(self.class_of_routine(member)?.is_some_and(|o| helper_head(&o).is_some()))
    }

    /// `helperVisible(helper, fromFile, context)`.
    pub fn helper_visible(&self, helper: &Node, from: &str) -> X<bool> {
        // Kept per helper and file: the answer reads only the project's helpers and the file's units.
        let key = format!("{}|{}", helper.id, from);
        if let Some(V::Bool(b)) = self.m.get(M::HelperVisible, &key) {
            return Ok(b);
        }
        let b = self.helper_visible_uncached(helper, from)?;
        self.m.set(M::HelperVisible, key, V::Bool(b));
        Ok(b)
    }

    fn helper_visible_uncached(&self, helper: &Node, from: &str) -> X<bool> {
        let own = self.own_unit_files(from)?;
        let used = self.used_index(from)?;
        let sees = |f: &str| own.iter().any(|x| x == f) || used.contains_key(f);
        if sees(&helper.file_path) {
            return Ok(true);
        }
        // The helpers a seen helper's chain reaches (MAX_HIERARCHY_DEPTH links), the
        // same for every helper asked from this file: read once a file.
        let reached = match self.m.get(M::HelpersSeen, from) {
            Some(V::Names(Some(set))) => set,
            _ => {
                // The helpers in the files it sees (the set does not depend on the order they are walked in).
                let by_file = self.helpers_by_file()?;
                let mut set: HashSet<String> = HashSet::new();
                let mut files: HashSet<&str> = HashSet::new();
                for f in own.iter().chain(self.used_unit_files(from)?.iter()) {
                    if !files.insert(f.as_str()) {
                        continue;
                    }
                    for (_, _, h) in by_file.get(f.as_str()).map(|v| v.as_slice()).unwrap_or(&[]) {
                        let mut p = Some(h.clone());
                        let mut depth = 0;
                        while let Some(cur) = p {
                            if depth >= MAX_HIERARCHY_DEPTH {
                                break;
                            }
                            set.insert(cur.id.clone());
                            let parent = helper_head(&cur).and_then(|(x, _)| x);
                            p = match parent {
                                Some(x) => self.visible_class_named(&x, &cur.file_path)?,
                                None => None,
                            };
                            depth += 1;
                        }
                    }
                }
                let set = Rc::new(set);
                self.m.set(M::HelpersSeen, from.to_string(), V::Names(Some(set.clone())));
                set
            }
        };
        Ok(reached.contains(&helper.id))
    }
}

/// `/\bwith\b/i.test(text)`.
pub fn says_with(t: &[u16]) -> bool {
    let mut i = 0;
    while i + 4 <= t.len() {
        if pt::ci_at(t, i, b"with") && pt::bnd(t, i) && pt::bnd(t, i + 4) {
            return true;
        }
        i += 1;
    }
    false
}

// ---------------------------------------------------------------------------
// `with` statements, read from a text
// ---------------------------------------------------------------------------

/// `scanWithStatements(text, resets)`.
pub fn scan_with_statements(t: &[u16], resets: &[usize]) -> Vec<WithStatement> {
    struct Open {
        index: usize,
        depth: usize,
        parens: i64,
        ifs: i64,
    }
    let mut statements: Vec<WithStatement> = Vec::new();
    let mut blocks: Vec<&'static str> = Vec::new();
    let mut open: Vec<Open> = Vec::new();
    let mut parens: i64 = 0;
    let mut trivia = pt::Trivia::default();
    let close_while = |open: &mut Vec<Open>, statements: &mut Vec<WithStatement>, at: usize, ends: &dyn Fn(&Open) -> bool| {
        while let Some(o) = open.last() {
            if !ends(o) {
                break;
            }
            let o = open.pop().unwrap();
            statements[o.index].end = at;
        }
    };
    let mut reset = 0;
    let n = t.len();
    let mut i = 0;
    while i < n {
        if reset < resets.len() && i >= resets[reset] {
            close_while(&mut open, &mut statements, resets[reset], &|_| true);
            blocks.clear();
            parens = 0;
            while reset < resets.len() && resets[reset] <= i {
                reset += 1;
            }
        }
        let c = t[i];
        if c == 32 || c == 9 || c == 10 || c == 13 {
            i += 1;
            continue;
        }
        let skip = trivia.end(t, i);
        if skip > i {
            i = skip;
            continue;
        }
        if !pt::is_word_start(c) {
            if c == b'(' as u16 || c == b'[' as u16 {
                parens += 1;
            } else if c == b')' as u16 || c == b']' as u16 {
                if parens > 0 {
                    parens -= 1;
                }
                let p = parens;
                close_while(&mut open, &mut statements, i, &|o| o.parens > p);
            } else if c == b';' as u16 {
                let (d, p) = (blocks.len(), parens);
                close_while(&mut open, &mut statements, i, &|o| o.depth >= d && o.parens >= p);
            }
            i += 1;
            continue;
        }
        let mut j = i + 1;
        while j < n && is_w(t[j]) {
            j += 1;
        }
        let top = blocks.last().copied();
        let before = if i > 0 { t[i - 1] } else { 0 };
        let word: Vec<u16> = if before == b'&' as u16 || before == b'.' as u16 { Vec::new() } else { pt::ascii_lower(&t[i..j]) };
        let word = String::from_utf16_lossy(&word);
        if top == Some("asm") && word != "end" {
            i = j;
            continue;
        }
        match word.as_str() {
            "begin" => blocks.push("begin"),
            "try" => blocks.push("try"),
            "case" => blocks.push("case"),
            "asm" => blocks.push("asm"),
            "repeat" => blocks.push("repeat"),
            "end" => {
                let d = blocks.len();
                close_while(&mut open, &mut statements, i, &|o| o.depth >= d);
                blocks.pop();
            }
            "until" => {
                if top == Some("repeat") {
                    let d = blocks.len();
                    close_while(&mut open, &mut statements, i, &|o| o.depth >= d);
                    blocks.pop();
                }
            }
            "except" | "finally" => {
                let d = blocks.len();
                close_while(&mut open, &mut statements, i, &|o| o.depth >= d);
            }
            "if" => {
                if let Some(o) = open.last_mut() {
                    if o.depth == blocks.len() && o.parens == parens {
                        o.ifs += 1;
                    }
                }
            }
            "else" => {
                while let Some(o) = open.last_mut() {
                    if o.depth < blocks.len() || o.parens != parens {
                        break;
                    }
                    if o.ifs > 0 {
                        o.ifs -= 1;
                        break;
                    }
                    let o = open.pop().unwrap();
                    statements[o.index].end = i;
                }
            }
            "with" => {
                if let Some((subjects, end)) = with_subjects_at(t, j, &mut trivia) {
                    let parent = open.last().map_or(-1, |o| o.index as i64);
                    statements.push(WithStatement { subjects, start: end, end: n, parent });
                    open.push(Open { index: statements.len() - 1, depth: blocks.len(), parens, ifs: 0 });
                    j = end;
                }
            }
            _ => {}
        }
        i = j;
    }
    statements
}

/// `withSubjectsAt(text, from)`: the subjects (cleaned) and the place after `do`.
pub fn with_subjects_at(t: &[u16], from: usize, trivia: &mut pt::Trivia) -> Option<(Vec<Vec<u16>>, usize)> {
    let clean = |s: &[u16]| -> Vec<u16> {
        let a = pt::S_CLEAN.apply(s);
        let b = pt::collapse_blanks(&a);
        crate::jstext::trim(&b).to_vec()
    };
    let mut subjects = Vec::new();
    let mut depth: i64 = 0;
    let mut part_start = from;
    let limit = t.len().min(from + 2000);
    let mut i = from;
    while i < limit {
        let c = t[i];
        let skip = trivia.end(t, i);
        if skip > i {
            i = skip;
            continue;
        }
        if pt::is_word_start(c) {
            let mut j = i + 1;
            while j < t.len() && is_w(t[j]) {
                j += 1;
            }
            if depth == 0 && j - i == 2 && pt::ci_at(t, i, b"do") && (i == 0 || t[i - 1] != b'&' as u16) {
                subjects.push(clean(&t[part_start..i]));
                return Some((subjects, j));
            }
            i = j;
            continue;
        }
        if c == b'(' as u16 || c == b'[' as u16 {
            depth += 1;
        } else if c == b')' as u16 || c == b']' as u16 {
            depth -= 1;
            if depth < 0 {
                return None;
            }
        } else if c == b',' as u16 && depth == 0 {
            subjects.push(clean(&t[part_start..i]));
            part_start = i + 1;
        } else if c == b';' as u16 && depth == 0 {
            return None;
        }
        i += 1;
    }
    None
}

/// `closingBracket(text, open)`: the bracket that closes the one at `open`, or `None` (-1).
pub fn closing_bracket(t: &[u16], open: usize) -> Option<usize> {
    let mut depth: i64 = 0;
    let mut i = open;
    while i < t.len() {
        let skip = pt::trivia_end(t, i);
        if skip > i {
            i = skip;
            continue;
        }
        let c = t[i];
        if c == b'(' as u16 || c == b'[' as u16 {
            depth += 1;
        } else if c == b')' as u16 || c == b']' as u16 {
            depth -= 1;
            if depth == 0 {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

/// `subjectLinks(text)`.
pub fn subject_links(t: &[u16]) -> Option<Vec<SubjectLink>> {
    let mut links = Vec::new();
    let mut i = 0;
    loop {
        i = pt::skip_sp(t, i);
        let s = if t.get(i) == Some(&(b'&' as u16)) { i + 1 } else { i };
        let e = pt::ident_at(t, s)?;
        let mut link = SubjectLink { name: st(&t[s..e]), called: false, indexed: false };
        i = pt::skip_sp(t, e);
        if t.get(i) == Some(&(b'<' as u16)) {
            let close = t[i..].iter().position(|&u| u == b'>' as u16)?;
            i = i + close + 1;
        }
        loop {
            i = pt::skip_sp(t, i);
            match t.get(i).copied() {
                Some(0x28) | Some(0x5B) => {
                    let close = closing_bracket(t, i)?;
                    if t[i] == b'(' as u16 {
                        link.called = true;
                    } else {
                        link.indexed = true;
                    }
                    i = close + 1;
                }
                Some(0x5E) => i += 1,
                _ => break,
            }
        }
        links.push(link);
        i = pt::skip_sp(t, i);
        if i >= t.len() {
            return Some(links);
        }
        if t[i] != b'.' as u16 {
            return None;
        }
        i += 1;
    }
}

// ---------------------------------------------------------------------------
// The patterns built from a name
// ---------------------------------------------------------------------------

/// A memo of answers by place in a text, dense: the readers above ask it for
/// every place of a long text, which a hash map answers at memory's pace.
pub struct PosMemo<T: Copy> {
    v: Vec<Option<T>>,
}

impl<T: Copy> Default for PosMemo<T> {
    fn default() -> Self {
        PosMemo { v: Vec::new() }
    }
}

impl<T: Copy> PosMemo<T> {
    pub fn get(&self, k: &usize) -> Option<&T> {
        self.v.get(*k).and_then(|x| x.as_ref())
    }
    pub fn insert(&mut self, k: usize, x: T) {
        if k >= self.v.len() {
            self.v.resize((k + 1).max(self.v.len() * 2), None);
        }
        self.v[k] = Some(x);
    }
}

/// After a name at `p`: `(?:\s*,\s*&?[A-Za-z_]\w*)*` taken whole (each
/// iteration's name is maximal, and a fewer count leaves `,` where what
/// follows is wanted), then `\s*:` not followed by `=`: the place after `:`.
/// Kept by place: a list `a, a, a, …` asked at each of its names reads the
/// rest once.
fn list_then_colon(t: &[u16], p: usize, memo: &mut PosMemo<Option<usize>>, with_amp: bool) -> Option<usize> {
    let mut path = Vec::new();
    let mut q = p;
    let answer = loop {
        if let Some(&a) = memo.get(&q) {
            break a;
        }
        path.push(q);
        let s = pt::skip_sp(t, q);
        if t.get(s) == Some(&(b',' as u16)) {
            let r = pt::skip_sp(t, s + 1);
            let r2 = if with_amp && t.get(r) == Some(&(b'&' as u16)) { r + 1 } else { r };
            if let Some(e) = pt::ident_at(t, r2) {
                q = e;
                continue;
            }
        }
        // The list ends here: `\s*:(?!=)`.
        break (t.get(s) == Some(&(b':' as u16)) && t.get(s + 1) != Some(&(b'=' as u16))).then_some(s + 1);
    };
    for x in path {
        memo.insert(x, answer);
    }
    answer
}

/// The lookbehind of `declaredAsLocal`'s pattern,
/// `(?<!\b(?:procedure|function|constructor|destructor|operator)\s+(?:[\w<>]+\s*\.\s*)*)`,
/// at `p`: whether some header's keyword, blanks and `Name.` links end at
/// `p`. Read backwards: each link is the whole run of `[\w<>]` before blanks,
/// a `.` and blanks (a shorter run would leave a unit of the run where the
/// blanks or the dot before it are wanted), and the keyword must end where
/// the whole blank run before the links starts. Kept by place.
fn header_before(t: &[u16], p: usize, memo: &mut PosMemo<bool>) -> bool {
    let in_run = |u: u16| is_w(u) || u == b'<' as u16 || u == b'>' as u16;
    let kws: [&[u8]; 5] = [b"procedure", b"function", b"constructor", b"destructor", b"operator"];
    let mut path = Vec::new();
    let mut q = p;
    let answer = loop {
        if let Some(&a) = memo.get(&q) {
            break a;
        }
        path.push(q);
        // The links stop here: `\s+` then the keyword.
        let r = pt::back_sp(t, q);
        if r < q && kws.iter().any(|w| r >= w.len() && pt::ci_at(t, r - w.len(), w) && pt::bnd(t, r - w.len())) {
            break true;
        }
        // One more link: blanks, `.`, blanks, a run of [\w<>].
        let a = pt::back_sp(t, q);
        if a == 0 || t[a - 1] != b'.' as u16 {
            break false;
        }
        let b = pt::back_sp(t, a - 1);
        let mut c = b;
        while c > 0 && in_run(t[c - 1]) {
            c -= 1;
        }
        if c == b {
            break false;
        }
        q = c;
    };
    for x in path {
        memo.insert(x, answer);
    }
    answer
}

/// `declaredAsLocal`'s `declares.test(text)`:
/// `(?<![.\w])(?<!\b(?:procedure|…|operator)\s+(?:[\w<>]+\s*\.\s*)*)${name}(?:\s*,\s*&?[A-Za-z_]\w*)*\s*:(?!=)` /i.
pub fn local_declaration(t: &[u16], name: &Lit) -> bool {
    let n = name.len();
    let mut tails = Default::default();
    let mut heads = Default::default();
    let mut i = 0;
    while i + n <= t.len() {
        if name.at(t, i)
            && !(i > 0 && (t[i - 1] == b'.' as u16 || is_w(t[i - 1])))
            && !header_before(t, i, &mut heads)
            && list_then_colon(t, i + n, &mut tails, true).is_some()
        {
            return true;
        }
        i += 1;
    }
    false
}

/// `declaredInRoutine`'s `declares.test(text)`:
/// `\b(?:procedure|function)\s+${name}\b|\b${name}\s*(?:,\s*[A-Za-z_]\w*\s*)*:(?!=)` /i.
pub fn routine_declares(t: &[u16], name: &Lit) -> bool {
    let n = name.len();
    // `\s+` gives back the blanks a name starts with, keeping one.
    let m = name.leading_blanks();
    let mut tails = Default::default();
    for i in 0..=t.len() {
        if !pt::bnd(t, i) {
            continue;
        }
        for kw in [&b"procedure"[..], b"function"] {
            if pt::ci_at(t, i, kw) {
                let p = pt::skip_sp(t, i + kw.len());
                if p >= i + kw.len() + 1 + m && name.at(t, p - m) && pt::bnd(t, p - m + n) {
                    return true;
                }
            }
        }
        if name.at(t, i) && list_then_colon(t, i + n, &mut tails, false).is_some() {
            return true;
        }
    }
    false
}

/// `localTypeText`'s `declares.exec(text)?.[1]` span:
/// `(?:^|[^.\w])${name}(?:\s*,\s*&?[A-Za-z_]\w*)*\s*:(?!=)\s*([^;=)]*)` /i,
/// the leftmost start (the text's start, else a unit that is no `.` or word).
pub fn local_declares(t: &[u16], name: &Lit) -> Option<(usize, usize)> {
    let n = name.len();
    let mut tails = Default::default();
    let group = |c: usize| -> (usize, usize) {
        let s = pt::skip_sp(t, c);
        let e = pt::run(t, s, |u| u != b';' as u16 && u != b'=' as u16 && u != b')' as u16);
        (s, e)
    };
    for s in 0..t.len() {
        if s == 0 && name.at(t, 0) {
            if let Some(c) = list_then_colon(t, n, &mut tails, true) {
                return Some(group(c));
            }
        }
        if !(t[s] == b'.' as u16 || is_w(t[s])) && name.at(t, s + 1) {
            if let Some(c) = list_then_colon(t, s + 1 + n, &mut tails, true) {
                return Some(group(c));
            }
        }
    }
    None
}

/// `localTypeText`'s `created.exec(text)?.[1]` span:
/// `\bvar\s+${name}\s*:=\s*&?([A-Za-z_][\w.]*)\s*\.\s*create\b` /i. The type
/// is the longest prefix of its run that a `.create` with a boundary follows.
pub fn local_created(t: &[u16], name: &Lit) -> Option<(usize, usize)> {
    let n = name.len();
    let mut i = 0;
    while i + 3 <= t.len() {
        if pt::ci_at(t, i, b"var") && pt::bnd(t, i) {
            let p = pt::skip_sp(t, i + 3);
            // `\s+` gives back the blanks a name starts with, keeping one.
            let m = name.leading_blanks();
            if p >= i + 3 + 1 + m && name.at(t, p - m) {
                let q = pt::skip_sp(t, p - m + n);
                if t.get(q) == Some(&(b':' as u16)) && t.get(q + 1) == Some(&(b'=' as u16)) {
                    let r = pt::skip_sp(t, q + 2);
                    let s = if t.get(r) == Some(&(b'&' as u16)) { r + 1 } else { r };
                    if let Some(e) = pt::dotted_at(t, s) {
                        let mut k = e;
                        while k > s {
                            let d = pt::skip_sp(t, k);
                            if t.get(d) == Some(&(b'.' as u16)) {
                                let c = pt::skip_sp(t, d + 1);
                                if pt::ci_at(t, c, b"create") && pt::bnd(t, c + 6) {
                                    return Some((s, k));
                                }
                            }
                            k -= 1;
                        }
                    }
                }
            }
        }
        i += 1;
    }
    None
}

/// `declaredTypeText`'s property pattern:
/// `\bproperty\s+${name}\s*(?:\[[^\]]*\])?\s*:\s*(.*)$` /i: the group's span.
pub fn declared_property_type(t: &[u16], name: &Lit) -> Option<(usize, usize)> {
    let n = name.len();
    let first_blank = name.first().is_some_and(sp);
    // Cursors, so the searches past each occurrence read the text once in all.
    let mut close = pt::NextOf::new(b']' as u16);
    let mut lt = pt::NextLt::new(false);
    let mut i = 0;
    while i + 8 <= t.len() {
        if pt::ci_at(t, i, b"property") && pt::bnd(t, i) {
            let b = pt::skip_sp(t, i + 8);
            if b > i + 8 {
                let mut e = b;
                loop {
                    if name.at(t, e) {
                        let mut q = pt::skip_sp(t, e + n);
                        if t.get(q) == Some(&(b'[' as u16)) {
                            if let Some(c) = close.get(t, q + 1) {
                                let after = pt::skip_sp(t, c + 1);
                                if t.get(after) == Some(&(b':' as u16)) {
                                    q = after;
                                }
                            }
                        }
                        if t.get(q) == Some(&(b':' as u16)) {
                            if let Some(g) = rest_to_end(t, q + 1, &mut lt) {
                                return Some(g);
                            }
                        }
                    }
                    if !first_blank || e == i + 9 {
                        break;
                    }
                    e -= 1;
                }
            }
        }
        i += 1;
    }
    None
}

/// `\s*(.*)$` without `m` from `p`: the blanks taken greedily, then the rest
/// to the end, which must hold no line terminator (giving blanks back only
/// moves a blank into `.*`, which reaches the same end).
fn rest_to_end(t: &[u16], p: usize, lt: &mut pt::NextLt) -> Option<(usize, usize)> {
    let s = pt::skip_sp(t, p);
    if lt.get(t, s).is_some() {
        // The blanks given back are `.*`'s only where none of them is a line terminator either.
        return None;
    }
    Some((s, t.len()))
}

/// `declaredTypeText`'s other pattern:
/// `\b${name}\b(?:\s*,\s*[A-Za-z_]\w*)*\s*,?\s*:(?!=)\s*(.*)$` /i.
pub fn declared_value_type(t: &[u16], name: &Lit) -> Option<(usize, usize)> {
    let n = name.len();
    let mut memo: PosMemo<Option<usize>> = Default::default();
    let mut lt = pt::NextLt::new(false);
    let mut i = 0;
    while i + n <= t.len() {
        if pt::bnd(t, i) && name.at(t, i) && pt::bnd(t, i + n) {
            // The list (its names maximal), then `\s*,?\s*:(?!=)`.
            let end = list_end(t, i + n, &mut memo);
            if let Some(c) = end {
                if let Some(g) = rest_to_end(t, c, &mut lt) {
                    return Some(g);
                }
            }
        }
        i += 1;
    }
    None
}

/// `(?:\s*,\s*[A-Za-z_]\w*)*\s*,?\s*:(?!=)` from `p`: the place after `:`.
fn list_end(t: &[u16], p: usize, memo: &mut PosMemo<Option<usize>>) -> Option<usize> {
    let mut path = Vec::new();
    let mut q = p;
    let answer = loop {
        if let Some(&a) = memo.get(&q) {
            break a;
        }
        path.push(q);
        let s = pt::skip_sp(t, q);
        if t.get(s) == Some(&(b',' as u16)) {
            let r = pt::skip_sp(t, s + 1);
            if let Some(e) = pt::ident_at(t, r) {
                q = e;
                continue;
            }
        }
        // `\s*,?\s*:` then not `=`.
        let mut k = s;
        if t.get(k) == Some(&(b',' as u16)) {
            k = pt::skip_sp(t, k + 1);
        }
        break (t.get(k) == Some(&(b':' as u16)) && t.get(k + 1) != Some(&(b'=' as u16))).then_some(k + 1);
    };
    for x in path {
        memo.insert(x, answer);
    }
    answer
}

