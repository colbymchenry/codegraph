//! Test and proof support for the Pascal scope's port: each reader
//! of a text and each hand-written pattern alone (`debugResolveLookup`,
//! `pascal:<reader>`), held to the reference's own function or to V8's
//! pattern by `scripts/resolve-pascal-readers.mjs`; one method of the port
//! on data (`pascalCx:<method>`); the result gate on a resolved reference
//! (`gate_run`, the `debugResolvePascalGate` entry, and `gate_outcome`, the
//! gate form's); the port's indexes against the loops they replace
//! (`pascalFastSlow`); and every routed function on a context given as data
//! (`pascalRunAll`, the growth tests').
//!
//! Input framing (`data`): the cases one after the other, each as many
//! texts as its reader takes (u32 count of UTF-16 units, then the units,
//! little-endian); a number is a text of its decimal spelling
//! (`Number(text)`). The answer: a JSON list, one answer per case, written
//! as the proof's reference side writes it.

use super::context::{Context, Member};
use super::data_context::{ref_from_json, DataContext};
use super::json::{self, Json};
use super::outcome::{Ref, Resolved, RESOLVED_BY};
use super::pascal_scope::{self as ps, Cx, X};
use super::pascal_text::{self as pt, Lit};
use super::pascal_with::{self as pw, Gate};
use crate::jspath::json_units;

struct Frames<'a> {
    data: &'a [u8],
    k: usize,
}

impl Frames<'_> {
    fn text(&mut self) -> Result<Vec<u16>, String> {
        let b = self.data.get(self.k..self.k + 4).ok_or("a short frame")?;
        let len = u32::from_le_bytes(b.try_into().unwrap()) as usize;
        self.k += 4;
        let bytes = self.data.get(self.k..self.k + 2 * len).ok_or("a short text")?;
        self.k += 2 * len;
        Ok(bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect())
    }
    fn num(&mut self) -> Result<f64, String> {
        Ok(crate::jsstring::string_to_number(&self.text()?))
    }
    fn done(&self) -> bool {
        self.k >= self.data.len()
    }
}

fn b(x: bool) -> String {
    if x { "1".into() } else { "0".into() }
}
fn span(t: &[u16], s: Option<(usize, usize)>) -> String {
    s.map_or("null".into(), |(a, e)| json_units(&t[a..e]))
}
fn num(x: f64) -> String {
    if x == 0.0 && x.is_sign_negative() {
        "\"-0\"".into()
    } else {
        format!("\"{}\"", crate::jsstring::number_to_string(x))
    }
}
fn opt_str(s: &Option<String>) -> String {
    s.as_ref().map_or("null".into(), |x| Json::Str(x.clone()).to_text())
}
fn list(items: Vec<String>) -> String {
    format!("[{}]", items.join(","))
}

/// The texts each reader takes per case.
fn arity(step: &str) -> Option<usize> {
    Some(match step {
        "strip" | "parenless" | "inherited" | "dotFollows" | "groups" | "range" | "types" | "groupNames" | "needsArgs" | "headers"
        | "forwardHeader" | "saysForward" | "colonTypeAtEnd" | "resultType" | "stripFunctionHead" | "typeName" | "arrayElement"
        | "genericElement" | "cast" | "typeTextCore" | "helperHead" | "classParents" | "supertypeNames" | "interfaceParent"
        | "objectHead" | "defaultProperty" | "proceduralType" | "verdictName" | "rtlName" | "aliasTarget" | "routineKeyword"
        | "hasInclude" | "includesIn" | "usesClauses" | "directiveWord" | "subjectLinks" | "saysWith" | "endsSemi" | "endsComma"
        | "collapse" | "stripAngles" | "replacePassing" | "passedKeyword" | "isIdent" | "isDotted" | "doubledQuote" => 1,
        "depthAfter" | "triviaEnd" | "withSubjectsAt" | "closingBracket" | "withStatements" | "arrayProperty" | "localDeclaration"
        | "routineDeclares" | "localDeclares" | "localCreated" | "declaredProperty" | "declaredValue" => 2,
        "wordMatches" => 3,
        "callArgCount" => 4,
        _ => return None,
    })
}

/// One reader on one case.
fn one(step: &str, arg: &str, c: &[Vec<u16>]) -> Result<String, String> {
    let t = &c[0];
    let lit = |u: &[u16]| Lit::new(u).ok_or_else(|| "a literal outside ASCII".to_string());
    let n = |k: usize| crate::jsstring::string_to_number(&c[k]);
    Ok(match step {
        "strip" => {
            let s = match arg {
                "locals" => pt::S_LOCALS,
                "routine" => pt::S_ROUTINE,
                "comments" => pt::S_COMMENTS,
                "property" => pt::S_PROPERTY,
                "result" => pt::S_RESULT,
                "head" => pt::S_HEAD,
                "alias" => pt::S_ALIAS,
                "clean" => pt::S_CLEAN,
                _ => return Err(format!("no strip {arg}")),
            };
            json_units(&s.apply(t))
        }
        "parenless" => match pt::parenless(t) {
            None => "null".into(),
            Some(m) => list(vec![Json::Str(m.mode.into()).to_text(), span(t, m.target), span(t, m.class), span(t, Some(m.rest))]),
        },
        "inherited" => match pt::inherited(t) {
            None => "null".into(),
            Some(m) => list(vec![span(t, m.digits), span(t, Some(m.class)), span(t, Some(m.name))]),
        },
        "dotFollows" => b(pt::dot_follows(t)),
        "groups" => match pt::parameter_groups(t) {
            None => "null".into(),
            Some(g) => list(g.into_iter().map(|x| span(t, Some(x))).collect()),
        },
        "range" => match pt::parameter_range(t) {
            None => "null".into(),
            Some((a, e)) => list(vec![num(a), num(e)]),
        },
        "types" => match pt::parameter_types(t) {
            None => return Err("not exact".into()),
            Some(None) => "null".into(),
            Some(Some(v)) => list(v.iter().map(|x| json_units(x)).collect()),
        },
        "groupNames" => num(pt::group_name_count(t) as f64),
        "needsArgs" => b(pt::needs_arguments(Some(t))),
        "depthAfter" => num(pt::condition_depth_after(t, n(1))),
        "headers" => {
            let lines = split_lines(t);
            let h = pt::header_list(&lines);
            list(h.iter().map(|x| list(vec![num(x.line), opt_str(&x.class_qn), b(x.routine), opt_str(&x.qn)])).collect())
        }
        "forwardHeader" => match pt::forward_header(t) {
            None => "null".into(),
            Some((indent, s)) => list(vec![num(indent as f64), span(t, Some(s))]),
        },
        "saysForward" => b(pt::says_forward(t)),
        "colonTypeAtEnd" => span(t, pt::colon_type_at_end(t)),
        "resultType" => span(t, pt::result_type(t)),
        "stripFunctionHead" => json_units(&pt::strip_function_head(t)),
        "typeName" => span(t, pt::type_name(t)),
        "arrayElement" => span(t, pt::array_element(t)),
        "genericElement" => span(t, pt::generic_element(t)),
        "cast" => span(t, pt::cast_type(t)),
        "typeTextCore" => json_units(pt::type_text_core(t)),
        "helperHead" => match pt::helper_head(t) {
            None => "null".into(),
            Some((p, h)) => list(vec![span(t, p), span(t, Some(h))]),
        },
        "classParents" => span(t, pt::class_parents(t)),
        "supertypeNames" => list(pt::supertype_names(t).into_iter().map(|s| Json::Str(s).to_text()).collect()),
        "interfaceParent" => span(t, pt::interface_parent(t)),
        "objectHead" => b(pt::is_object_head(t)),
        "defaultProperty" => b(pt::says_default_property(t)),
        "arrayProperty" => b(pt::says_array_property(t, &lit(&c[1])?)),
        "proceduralType" => b(pt::is_procedural_type(t)),
        "verdictName" => span(t, pt::verdict_type_name(t)),
        "rtlName" => b(pt::rtl_routine_type_name(t)),
        "aliasTarget" => span(t, pt::alias_target(t)),
        "routineKeyword" => pt::routine_keyword(t).map_or("null".into(), |w| Json::Str(w.into()).to_text()),
        "hasInclude" => b(pt::has_include(t)),
        "includesIn" => list(pt::includes_in(t).into_iter().map(|s| span(t, Some(s))).collect()),
        "usesClauses" => list(pt::uses_clauses(t).into_iter().map(|s| span(t, Some(s))).collect()),
        "directiveWord" => span(t, pt::directive_word(t)),
        "triviaEnd" => num(pt::trivia_end(t, n(1) as usize) as f64),
        "withStatements" => {
            let resets: Vec<usize> = if c[1].is_empty() { Vec::new() } else { String::from_utf16_lossy(&c[1]).split(',').map(|x| x.parse().unwrap_or(0)).collect() };
            let st = pw::scan_with_statements(t, &resets);
            list(st.iter().map(statement_json).collect())
        }
        "withSubjectsAt" => {
            let mut trivia = pt::Trivia::default();
            match pw::with_subjects_at(t, n(1) as usize, &mut trivia) {
                None => "null".into(),
                Some((subjects, end)) => list(vec![list(subjects.iter().map(|s| json_units(s)).collect()), num(end as f64)]),
            }
        }
        "closingBracket" => num(pw::closing_bracket(t, n(1) as usize).map_or(-1.0, |x| x as f64)),
        "subjectLinks" => match pw::subject_links(t) {
            None => "null".into(),
            Some(l) => list(l.iter().map(|x| list(vec![Json::Str(x.name.clone()).to_text(), b(x.called), b(x.indexed)])).collect()),
        },
        "localDeclaration" => b(pw::local_declaration(t, &lit(&c[1])?)),
        "routineDeclares" => b(pw::routine_declares(t, &lit(&c[1])?)),
        "localDeclares" => span(t, pw::local_declares(t, &lit(&c[1])?)),
        "localCreated" => span(t, pw::local_created(t, &lit(&c[1])?)),
        "declaredProperty" => span(t, pw::declared_property_type(t, &lit(&c[1])?)),
        "declaredValue" => span(t, pw::declared_value_type(t, &lit(&c[1])?)),
        "wordMatches" => {
            let from = n(2);
            let from = if from.is_nan() { 0.0 } else { from.trunc().max(0.0) };
            if from > t.len() as f64 {
                num(-1.0)
            } else {
                num(pt::word_matches(t, &lit(&c[1])?, from as usize).map_or(-1.0, |x| x as f64))
            }
        }
        "callArgCount" => {
            let lines = split_lines(t);
            ps::call_argument_count(&lines, &c[1], n(2), n(3)).map_or("null".into(), num)
        }
        "saysWith" => b(pw::says_with(t)),
        "endsSemi" => b(pt::ends_with_semicolon(t)),
        "endsComma" => b(pt::ends_with_comma(t)),
        "collapse" => json_units(&pt::collapse_blanks(t)),
        "stripAngles" => json_units(&pt::strip_angles(t)),
        "replacePassing" => json_units(&pt::replace_passing_words(t)),
        "passedKeyword" => span(t, pt::passed_keyword(t)),
        "isIdent" => b(pt::is_ident(t)),
        "isDotted" => b(pt::is_dotted(t)),
        "doubledQuote" => num(if t.first() == Some(&(b'\'' as u16)) { pt::doubled_quote_end(t, 0).map_or(-1.0, |x| x as f64) } else { -1.0 }),
        _ => return Err(format!("no Pascal reader {step}")),
    })
}

fn statement_json(s: &super::pascal_scope::WithStatement) -> String {
    list(vec![list(s.subjects.iter().map(|x| json_units(x)).collect()), num(s.start as f64), num(s.end as f64), num(s.parent as f64)])
}

/// `text.split(/\r?\n/)`.
pub fn split_lines(t: &[u16]) -> Vec<Vec<u16>> {
    let mut out = Vec::new();
    let mut start = 0;
    for i in 0..t.len() {
        if t[i] == 10 {
            let end = if i > start && t[i - 1] == 13 { i - 1 } else { i };
            out.push(t[start..end].to_vec());
            start = i + 1;
        }
    }
    out.push(t[start..].to_vec());
    out
}

/// `pascal:<reader>` (and `time:pascal:<reader>`): see the module comment.
pub fn debug_step(name: &str, data: &[u8], arg: &str) -> Option<Result<String, String>> {
    let (timed, name) = match name.strip_prefix("time:") {
        Some(n) => (true, n),
        None => (false, name),
    };
    if let Some(m) = name.strip_prefix("pascalCx:") {
        return Some(cx_step(m, data, arg));
    }
    if name == "pascalRunAll" {
        return Some(run_all(data, timed, arg));
    }
    if name == "pascalFastSlow" {
        return Some(fast_slow(data, arg));
    }
    if name == "pascalSystemNames" {
        return Some(Ok(list(crate::pascal::SYSTEM_NAMES.iter().map(|s| Json::Str(s.to_string()).to_text()).collect())));
    }
    let step = name.strip_prefix("pascal:")?;
    let k = arity(step)?;
    Some((|| {
        let mut f = Frames { data, k: 0 };
        let mut cases = Vec::new();
        while !f.done() {
            let mut c = Vec::with_capacity(k);
            for _ in 0..k {
                c.push(f.text()?);
            }
            cases.push(c);
        }
        let t0 = std::time::Instant::now();
        let mut out = Vec::with_capacity(cases.len());
        for c in &cases {
            out.push(match one(step, arg, c) {
                Ok(s) => s,
                Err(e) if e == "not exact" || e == "a literal outside ASCII" => "{\"notExact\":true}".to_string(),
                Err(e) => return Err(e),
            });
        }
        if timed {
            return Ok(format!("{}", t0.elapsed().as_secs_f64() * 1000.0));
        }
        Ok(list(out))
    })())
}

/// `pascalCx:<method>`: one method of the port on a `DataContext` (`data`:
/// the context's JSON as one framed text, then the reference's JSON, then the
/// method's arguments as texts). Answers the method's answer as JSON, or
/// `{"defer": why}`.
fn cx_step(method: &str, data: &[u8], _arg: &str) -> Result<String, String> {
    let mut f = Frames { data, k: 0 };
    let ctx_json = String::from_utf16(&f.text()?).map_err(|_| "a context with a lone surrogate")?;
    let ref_json = String::from_utf16(&f.text()?).map_err(|_| "a reference with a lone surrogate")?;
    let ctx = DataContext::from_json(&json::parse(&ctx_json)?)?;
    let r = ref_from_json(&json::parse(&ref_json)?)?;
    let mut args = Vec::new();
    while !f.done() {
        args.push(f.text()?);
    }
    let memos = ctx.pascal_memos().unwrap();
    let cx = Cx::new(&ctx, &memos, &r);
    let s = |k: usize| String::from_utf16_lossy(&args[k]);
    let node = |n: &Option<std::rc::Rc<super::node::Node>>| n.as_ref().map_or("null".into(), |x| Json::Str(x.id.clone()).to_text());
    let out: X<String> = (|| -> X<String> {
        Ok(match method {
            "declaredAsLocal" => b(cx.declared_as_local(&s(0))?),
            "declaredInRoutine" => b(cx.declared_in_routine(&s(0))?),
            "localTypeText" => cx.local_type_text(&s(0))?.map_or("null".into(), |t| json_units(&t)),
            "resultTypeText" => cx.result_type_text()?.map_or("null".into(), |t| json_units(&t)),
            "routineHeaderAt" => num(cx.routine_header_at(&r.file_path, r.line)?),
            "isBareCall" => b(cx.is_bare_call()?),
            "callArgumentCount" => cx.call_argument_count()?.map_or("null".into(), num),
            "withStatementsAt" => {
                let chain = cx.with_statements_at()?;
                list(chain.statements().iter().map(|&i| statement_json(&chain.outline.statements[i])).collect())
            }
            "declaredTypeText" | "aliasedTypeText" | "routineKeyword" | "declaredUnderCondition" | "declaredForward" => {
                let id = s(0);
                let n = ctx.get_node_by_id(&id).flatten().ok_or("no such node")?;
                match method {
                    "declaredTypeText" => json_units(&cx.declared_type_text(&n)?),
                    "aliasedTypeText" => json_units(&cx.aliased_type_text(&n)?),
                    "routineKeyword" => opt_str(&cx.routine_keyword(&n)?),
                    "declaredUnderCondition" => b(cx.declared_under_condition(&n)?),
                    _ => b(cx.declared_forward(&n, crate::jsstring::string_to_number(&args[1]))?),
                }
            }
            "classNamed" => node(&cx.class_named(&s(0), &s(1))?),
            "usedUnitFiles" => list(cx.used_unit_files(&s(0))?.iter().map(|x| Json::Str(x.clone()).to_text()).collect()),
            "unitFilesOf" => list(cx.unit_files_of(&s(0))?.iter().map(|x| Json::Str(x.clone()).to_text()).collect()),
            "interfaceRoutineNames" => match cx.interface_routine_names(&s(0))? {
                None => "null".into(),
                Some(set) => {
                    let mut v: Vec<&String> = set.iter().collect();
                    v.sort();
                    list(v.into_iter().map(|x| Json::Str(x.clone()).to_text()).collect())
                }
            },
            "unitsIncludedInUses" => list(cx.units_included_in_uses(&s(0))?.iter().map(|x| Json::Str(x.clone()).to_text()).collect()),
            _ => return Err(format!("no method {method}")),
        })
    })();
    Ok(match out {
        Ok(v) => v,
        Err(why) => Json::Obj(vec![("defer".into(), Json::Str(why))]).to_text(),
    })
}

/// `pascalFastSlow`: on a context given as data (one framed text: its JSON),
/// `declaredForward` for each routine of a file (the first `arg`) too, and
/// every reader the port keeps an index for, answered with the index and by
/// the reference's own loop (`FORCE_SLOW`), for every line of every file and
/// each name the file writes (at most `arg` names a file); the count of
/// questions and of those the two answer differently, as `[questions, differences]`.
fn fast_slow(data: &[u8], arg: &str) -> Result<String, String> {
    let mut f = Frames { data, k: 0 };
    let ctx_json = String::from_utf16(&f.text()?).map_err(|_| "a context with a lone surrogate")?;
    let ctx = DataContext::from_json(&json::parse(&ctx_json)?)?;
    let limit: usize = arg.parse().unwrap_or(64);
    let files: Vec<String> = ctx.get_all_files().iter().cloned().collect();
    let (mut questions, mut differences) = (0u64, 0u64);
    for file in files {
        let Some(Some(lines)) = ctx.get_file_lines(&file) else { continue };
        let mut names: Vec<String> = Vec::new();
        for l in lines.iter() {
            for w in String::from_utf16_lossy(l).split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')) {
                let w = w.to_ascii_lowercase();
                if !w.is_empty() && w.as_bytes()[0].is_ascii_alphabetic() && !names.contains(&w) && names.len() < limit {
                    names.push(w);
                }
            }
        }
        // The routines of the file (declaredForward's question is about one), the first `limit` of them.
        let routines: Vec<std::rc::Rc<super::node::Node>> =
            ctx.get_nodes_in_file(&file).iter().filter(|n| n.kind == "function" || n.kind == "method").take(limit).cloned().collect();
        // One memo a way for the file: the indexes are built once, and the reference's loops keep only what it keeps.
        let fast_memos = std::rc::Rc::new(super::pascal_scope::PascalMemos::default());
        let slow_memos = std::rc::Rc::new(super::pascal_scope::PascalMemos::default());
        for line in 0..=lines.len() + 1 {
            let r = Ref::new("", "x", "calls", line as f64, 0.0, &file, "pascal");
            let ask = |slow: bool| -> Vec<String> {
                super::pascal_with::FORCE_SLOW.with(|s| s.set(slow));
                let memos = if slow { slow_memos.clone() } else { fast_memos.clone() };
                let cx = Cx::new(&ctx, &memos, &r);
                let mut out = vec![format!("{:?}", cx.routine_header_at(&file, line as f64))];
                for n in &names {
                    out.push(format!("{:?}", cx.local_type_text(n)));
                    out.push(format!("{:?}", cx.declared_as_local(n)));
                    out.push(format!("{:?}", cx.declared_in_routine(n)));
                }
                for n in &routines {
                    out.push(format!("{:?}", cx.declared_forward(n, line as f64)));
                }
                super::pascal_with::FORCE_SLOW.with(|s| s.set(false));
                out
            };
            let (a, b) = (ask(false), ask(true));
            questions += a.len() as u64;
            differences += a.iter().zip(b.iter()).filter(|(x, y)| x != y).count() as u64;
        }
    }
    Ok(format!("[{questions},{differences}]"))
}

/// `pascalRunAll` (and `time:pascalRunAll`, the milliseconds of the runs
/// alone): on a context given as data (one framed text: its JSON) and a list
/// of references (a second: a JSON array, each with an optional `target`, a
/// node id the gate is asked about), every routed function on each reference
/// and the gate on each target, with the context's one set of memos, as a
/// resolver asks them (`arg`: one function's name, for that one alone); the
/// count of answers that did not defer.
fn run_all(data: &[u8], timed: bool, only: &str) -> Result<String, String> {
    let mut f = Frames { data, k: 0 };
    let ctx_json = String::from_utf16(&f.text()?).map_err(|_| "a context with a lone surrogate")?;
    let refs_json = String::from_utf16(&f.text()?).map_err(|_| "references with a lone surrogate")?;
    let ctx = DataContext::from_json(&json::parse(&ctx_json)?)?;
    let refs = json::parse(&refs_json)?;
    let Json::Arr(items) = refs else { return Err("references not a list".into()) };
    let mut list: Vec<(Ref, Option<String>)> = Vec::new();
    for item in &items {
        let target = match item {
            Json::Obj(pairs) => pairs.iter().find(|(k, _)| k == "target").and_then(|(_, v)| if let Json::Str(s) = v { Some(s.clone()) } else { None }),
            _ => None,
        };
        list.push((ref_from_json(item)?, target));
    }
    const FNS: [&str; 8] = ["isPascalParenlessRef", "matchPascalParenlessRef", "isPascalSystemCall", "matchPascalSystemCall", "isPascalInheritedCall",
        "matchPascalInheritedCall", "matchPascalNestedCall", "matchPascalHelperCall"];
    let t0 = std::time::Instant::now();
    let mut answered = 0u64;
    for (r, target) in &list {
        for f in FNS {
            if !only.is_empty() && only != f {
                continue;
            }
            if !matches!(ps::run(f, r, &ctx), super::outcome::Outcome::Defer(_)) {
                answered += 1;
            }
        }
        if let Some(t) = target.as_ref().filter(|_| only.is_empty() || only == "gatePascalCall") {
            let result = Json::Obj(vec![
                ("targetNodeId".into(), Json::Str(t.clone())),
                ("confidence".into(), Json::Num(0.7)),
                ("resolvedBy".into(), Json::Str("exact-match".into())),
            ])
            .to_text();
            if gate_run(r, &ctx, &result).is_ok() {
                answered += 1;
            }
        }
    }
    let ms = t0.elapsed().as_secs_f64() * 1000.0;
    Ok(if timed { format!("{ms}") } else { format!("{answered}") })
}

/// A result as the route writes it (`resolvedJson`: no `original`).
pub fn resolved_from_json(text: &str) -> Result<Resolved, String> {
    let j = json::parse(text)?;
    let by = j.get("resolvedBy").and_then(Json::as_str).ok_or("no resolvedBy")?;
    let by = RESOLVED_BY.iter().copied().find(|x| *x == by).ok_or("an unknown resolvedBy")?;
    let mut r = Resolved::new(j.get("targetNodeId").and_then(Json::as_str).ok_or("no targetNodeId")?, j.get("confidence").and_then(Json::as_f64).ok_or("no confidence")?, by);
    r.edge_kind = match j.get("edgeKind").and_then(Json::as_str) {
        None => None,
        Some(k) => Some(crate::buffers::EDGE_KINDS.iter().copied().find(|x| *x == k).ok_or("an unknown edge kind")?),
    };
    r.by_name = j.get("byName").and_then(Json::as_bool);
    let meta = |m: Option<&Json>| -> Option<super::outcome::Metadata> {
        m.and_then(|m| match m {
            Json::Obj(pairs) => Some(pairs.iter().map(|(k, v)| (k.clone(), Some(v.clone()))).collect()),
            _ => None,
        })
    };
    r.metadata = meta(j.get("metadata"));
    r.also_targets = j.get("alsoTargets").and_then(Json::as_arr).map(|l| {
        l.iter()
            .map(|t| super::outcome::AlsoTarget { target_node_id: t.get("targetNodeId").and_then(Json::as_str).unwrap_or("").to_string(), metadata: meta(t.get("metadata")) })
            .collect()
    });
    Ok(r)
}

/// A result as JSON (the route's `resolvedJson` order of fields).
pub fn resolved_json(r: &Resolved) -> String {
    let mut pairs: Vec<(String, Json)> = vec![
        ("targetNodeId".into(), Json::Str(r.target_node_id.clone())),
        ("confidence".into(), Json::Num(r.confidence)),
        ("resolvedBy".into(), Json::Str(r.resolved_by.into())),
    ];
    if let Some(k) = r.edge_kind {
        pairs.push(("edgeKind".into(), Json::Str(k.into())));
    }
    if let Some(m) = &r.metadata {
        pairs.push(("metadata".into(), Json::Obj(m.iter().filter_map(|(k, v)| v.clone().map(|v| (k.clone(), v))).collect())));
    }
    if let Some(bn) = r.by_name {
        pairs.push(("byName".into(), Json::Bool(bn)));
    }
    if let Some(a) = &r.also_targets {
        pairs.push((
            "alsoTargets".into(),
            Json::Arr(
                a.iter()
                    .map(|t| {
                        let mut p = vec![("targetNodeId".to_string(), Json::Str(t.target_node_id.clone()))];
                        if let Some(m) = &t.metadata {
                            p.push(("metadata".into(), Json::Obj(m.iter().filter_map(|(k, v)| v.clone().map(|v| (k.clone(), v))).collect())));
                        }
                        Json::Obj(p)
                    })
                    .collect(),
            ),
        ));
    }
    Json::Obj(pairs).to_text()
}

/// `gatePascalCall(result, ref, context)` on a context: the answer as JSON
/// (see lib.rs `debug_resolve_pascal_gate`), the effects read by the caller.
pub fn gate_run(r: &Ref, ctx: &dyn Context, result: &str) -> X<Gate> {
    let res = resolved_from_json(result)?;
    gate_run_resolved(r, ctx, &res)
}

/// `gatePascalCall` on a result, with the context's memos (committed when it answers, taken out when it defers).
pub fn gate_run_resolved(r: &Ref, ctx: &dyn Context, res: &Resolved) -> X<Gate> {
    let Some(memos) = ctx.pascal_memos() else {
        return Err("a context that keeps no Pascal memos".into());
    };
    if memos.handed_over.get() {
        return Err(super::pascal_scope::HANDED_OVER.into());
    }
    let cx = Cx::new(ctx, &memos, r);
    let out = cx.gate_pascal_call(res).and_then(|g| if ctx.failed() { Err("a host call failed".into()) } else { Ok(g) });
    match &out {
        Ok(_) => {
            memos.commit();
            cx.count_tags();
        }
        Err(_) => memos.rollback(),
    }
    out
}

/// `gatePascalCall` in the gate form (`run_gate`): the result the route hands
/// over (its target, confidence and `resolvedBy`, all the reference reads of
/// it) answered Keep where the reference returns the result itself, Null, or
/// a Retarget where it returns a spread of it (confidence and `resolvedBy` the
/// spread's, the result's own where it keeps them).
pub fn gate_outcome(input: &super::seam_gates::GateInput, r: &Ref, ctx: &dyn Context) -> super::seam_gates::GateOutcome {
    use super::seam_gates::GateOutcome;
    let Some(by) = RESOLVED_BY.iter().copied().find(|x| *x == input.resolved_by) else {
        return GateOutcome::Defer("a resolvedBy the port does not know".into());
    };
    let res = Resolved::new(&input.target_node_id, input.confidence, by);
    match gate_run_resolved(r, ctx, &res) {
        Ok(Gate::Null) => GateOutcome::Null,
        Ok(Gate::Same) => GateOutcome::Keep,
        Ok(Gate::Changed(x)) => GateOutcome::Retarget { target_node_id: x.target_node_id.clone(), confidence: Some(x.confidence), resolved_by: Some(x.resolved_by) },
        Err(why) => GateOutcome::Defer(why),
    }
}

/// The JSON of a gate's answer and its effects.
pub fn gate_json(out: &X<Gate>, effects: &[(Member, String)]) -> String {
    let answer = match out {
        Err(why) => Json::Obj(vec![("defer".into(), Json::Str(why.clone()))]).to_text(),
        Ok(Gate::Null) => "null".into(),
        Ok(Gate::Same) => "\"same\"".into(),
        Ok(Gate::Changed(r)) => resolved_json(r),
    };
    let eff: Vec<String> = effects.iter().map(|(m, a)| list(vec![Json::Str(m.name().into()).to_text(), Json::Str(a.clone()).to_text()])).collect();
    format!("{{\"answer\":{answer},\"effects\":{}}}", list(eff))
}
