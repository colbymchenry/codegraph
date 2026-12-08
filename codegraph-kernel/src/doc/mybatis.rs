//! A MyBatis or iBatis mapper: `src/extraction/mybatis-extractor.ts`, line
//! for line, on UTF-16 code units.
//!
//! Every `.xml` file is a document of this kind, and most are no mapper (a
//! `pom.xml`, Spring beans, an Android layout): the reference gives such a
//! file its file node alone. A text holding neither `<mapper` nor `<sqlMap`
//! can hold no mapper root, whatever its comments, so it is answered from its
//! bytes (its line count and the length of its last line) without the scan.
//!
//! Everything else reads the text as the reference does: its comments blanked
//! first (`stripXmlComments`), then the mapper root, the statements in its
//! body and the includes in each statement. Each pattern is ported by hand
//! (they hold backreferences, a lazy body and a greedy run the match
//! backtracks into), with a comment saying how the JavaScript engine resolves
//! it. The reference rescans in places (an opening tag that never closes is
//! looked for to the end of the body from each of its starts, a `<` with no
//! `>` after it to the end of the statement); the port looks each such thing
//! up in a table built once, so it is linear in the text.
//!
//! A statement's docstring is the first 200 code units of its SQL, which can
//! cut a character outside the BMP in half. A Rust string cannot hold half of
//! one, so a document where a cut does so defers (`preview-surrogate`).

use super::text::{index_of, is_boundary, is_space, starts_with_ascii, Occurrences, Text};
use super::values::{End, Result as Values, VEdge, VNode, VRef};
use crate::buffers::{edge_kind_index, node_kind_index, NONE, REF_LANG_NONE};
use crate::ids;

const NEWLINE: u16 = 10;
const SPACE: u16 = 32;
const DOUBLE_QUOTE: u16 = 34;
const SINGLE_QUOTE: u16 = 39;
const LESS: u16 = 60;
const EQUALS: u16 = 61;

/// How long a docstring is, in code units (`previewSql`'s `slice(0, 200)`).
const PREVIEW_UNITS: usize = 200;

/// The deferral of a docstring whose cut leaves half of a surrogate pair.
pub const PREVIEW_SURROGATE_DEFER: &str =
    "defer: preview-surrogate: a statement's 200-unit docstring cuts a character outside the BMP in half";

/// The statement verbs of MyBatis 3, in the alternation's order.
const MYBATIS_VERBS: &[&[u8]] = &[b"select", b"insert", b"update", b"delete", b"sql"];
/// iBatis 2's: MyBatis 3's, then `<statement>` and `<procedure>`.
const IBATIS_VERBS: &[&[u8]] = &[b"select", b"insert", b"update", b"delete", b"sql", b"statement", b"procedure"];

/// `stripXmlComments`: every unit of a comment but `\n` made a space, from
/// `<!--` to the end of its `-->` (to the end of the text when it never
/// closes); a `<![CDATA[ … ]]>` section is stepped over whole (to the end of
/// the text when it never closes), so a `<!--` in it is data.
fn strip_xml_comments(u: &mut [u16]) {
    let n = u.len();
    let mut i = 0;
    while i < n {
        if starts_with_ascii(u, i, b"<![CDATA[") {
            i = index_of(u, b"]]>", i + 9).map_or(n, |end| end + 3);
            continue;
        }
        if starts_with_ascii(u, i, b"<!--") {
            let stop = index_of(u, b"-->", i + 4).map_or(n, |end| end + 3);
            for unit in &mut u[i..stop] {
                if *unit != NEWLINE {
                    *unit = SPACE;
                }
            }
            i = stop;
            continue;
        }
        i += 1;
    }
}

fn is_quote(u: u16) -> bool {
    u == DOUBLE_QUOTE || u == SINGLE_QUOTE
}

/// `/\b<name>\s*=\s*(["'])([^"']+)\1/.exec(s)`: the value's `[from, to)` in
/// `s`, of the first start where the pattern matches.
///
/// At one start the match is determined: `\s*` takes every space and gives
/// none back (the unit after a space run is what `=` or the quote must be),
/// `[^"']+` takes the run up to the next quote of either kind and giving back
/// leaves a non-quote where `\1` must match. So a start matches when, after
/// the name, spaces, `=`, spaces and a quote, at least one non-quote unit runs
/// to a quote of the same kind. Each start's value run ends at the first quote
/// after its own opening quote, so the runs of two starts never overlap and
/// the scan is linear.
fn attr_value(s: &[u16], name: &[u8]) -> Option<(usize, usize)> {
    let mut from = 0;
    while let Some(at) = index_of(s, name, from) {
        from = at + 1;
        if let Some(value) = value_at(s, at, name.len()) {
            return Some(value);
        }
    }
    None
}

/// The attribute pattern at one start `at` of `s`, where a name of `len`
/// units is written: the value's `[from, to)` when it matches there.
fn value_at(s: &[u16], at: usize, len: usize) -> Option<(usize, usize)> {
    let n = s.len();
    // The name starts with a word unit: `\b` is a non-word unit (or the start) before it.
    if !is_boundary(s, at) {
        return None;
    }
    let mut j = at + len;
    while j < n && is_space(s[j]) {
        j += 1;
    }
    if s.get(j) != Some(&EQUALS) {
        return None;
    }
    j += 1;
    while j < n && is_space(s[j]) {
        j += 1;
    }
    let quote = *s.get(j).filter(|&&c| is_quote(c))?;
    let value = j + 1;
    let mut k = value;
    while k < n && !is_quote(s[k]) {
        k += 1;
    }
    (k > value && k < n && s[k] == quote).then_some((value, k))
}

/// `/<tag\b([^>]*)>/.exec(source)` for `tag` written with its `<`: the
/// attributes' `[from, to)`, the `>` at `to`.
///
/// `[^>]*` takes every unit up to the first `>` and no shorter run can be
/// followed by `>`, so the match is the first `<tag` followed by a boundary
/// with a `>` anywhere after it. Without one there, no later start has one.
fn first_open_tag(u: &[u16], tag: &[u8], gts: &Occurrences) -> Option<(usize, usize)> {
    let mut from = 0;
    while let Some(at) = index_of(u, tag, from) {
        from = at + 1;
        let after = at + tag.len();
        // The tag ends in a letter: `\b` is a non-word unit (or the end) after it.
        if !is_boundary(u, after) {
            continue;
        }
        return gts.next(after).map(|gt| (after, gt));
    }
    None
}

/// The mapper root: its namespace (the empty string for an iBatis `<sqlMap>`
/// without one), its dialect's verbs, and the body's `[from, to)`.
struct Root {
    namespace: String,
    verbs: &'static [&'static [u8]],
    body: (usize, usize),
}

/// `findMapperRoot`: a `<mapper>` with a namespace; else an `<sqlMap>`, its
/// namespace optional. The body runs to the first closing tag after the
/// opening one, or to the end of the text.
fn find_mapper_root(t: &Text, gts: &Occurrences) -> Option<Root> {
    let u = t.units();
    if let Some((a, gt)) = first_open_tag(u, b"<mapper", gts) {
        if let Some((v0, v1)) = attr_value(&u[a..gt], b"namespace") {
            let body_start = gt + 1;
            let close = index_of(u, b"</mapper>", body_start);
            return Some(Root { namespace: t.string(a + v0, a + v1), verbs: MYBATIS_VERBS, body: (body_start, close.unwrap_or(u.len())) });
        }
    }
    let (a, gt) = first_open_tag(u, b"<sqlMap", gts)?;
    let namespace = attr_value(&u[a..gt], b"namespace").map_or_else(String::new, |(v0, v1)| t.string(a + v0, a + v1));
    let body_start = gt + 1;
    let close = index_of(u, b"</sqlMap>", body_start);
    Some(Root { namespace, verbs: IBATIS_VERBS, body: (body_start, close.unwrap_or(u.len())) })
}

/// One match of the statement pattern, in the body's own offsets.
struct Statement {
    /// The `<` that opens it.
    start: usize,
    verb: &'static [u8],
    /// The attributes, `[from, to)`; the `>` is at `to`.
    attrs: (usize, usize),
    /// The body between the tags, `[from, to)`.
    body: (usize, usize),
    /// Just past the closing tag's `>`.
    end: usize,
}

/// `` new RegExp(`<(${verbs})\b([^>]*)>([\s\S]*?)</\1\s*>`, 'g') `` over the
/// body `b`, every match in order.
///
/// At a `<`, at most one verb can follow (none is a prefix of another), and
/// it must end on a boundary. `[^>]*` runs to the first `>` (as for the root).
/// The lazy body ends at the first place from there where `</verb\s*>`
/// matches whole inside the body: the closing tags of each verb are listed
/// once, and the first at or after the body's start is looked up. When there
/// is no `>` or no closing tag, the match fails at this `<` and the search
/// goes on from the next unit; after a match it goes on past the match.
fn statements(b: &[u16], verbs: &'static [&'static [u8]], gts: &Occurrences) -> Vec<Statement> {
    let n = b.len();
    // The `[start, end)` of every `</verb\s*>` inside the body, by verb.
    let mut closes: Vec<Vec<(u32, u32)>> = vec![Vec::new(); verbs.len()];
    let mut from = 0;
    while let Some(at) = index_of(b, b"</", from) {
        from = at + 1;
        for (v, verb) in verbs.iter().enumerate() {
            if !starts_with_ascii(b, at + 2, verb) {
                continue;
            }
            let mut j = at + 2 + verb.len();
            while j < n && is_space(b[j]) {
                j += 1;
            }
            if j < n && b[j] == u16::from(b'>') {
                closes[v].push((at as u32, j as u32 + 1));
            }
        }
    }
    let mut out = Vec::new();
    let mut p = 0;
    while let Some(q) = index_of(b, b"<", p) {
        p = q + 1;
        let Some(v) = verbs.iter().position(|verb| starts_with_ascii(b, q + 1, verb)) else { continue };
        let verb = verbs[v];
        let after = q + 1 + verb.len();
        if !is_boundary(b, after) {
            continue;
        }
        let Some(gt) = gts.next(after) else { continue };
        let list = &closes[v];
        let k = list.partition_point(|&(c, _)| (c as usize) < gt + 1);
        let Some(&(c, end)) = list.get(k) else { continue };
        let (c, end) = (c as usize, end as usize);
        out.push(Statement { start: q, verb, attrs: (after, gt), body: (gt + 1, c), end });
        p = end;
    }
    out
}

/// `previewSql`: `body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
/// .slice(0, 200)`, made as a stream that stops at the 200th unit.
///
/// `<[^>]+>` at a `<` runs to the first `>` after it and needs a unit between
/// the two; with none, or no `>` after it in the body, the `<` stays. The
/// space a tag becomes joins the spaces around it, as the second replace sees
/// it. `Err` is the deferral of a cut through a surrogate pair. `gts` holds
/// the `>` of the whole body text, `base` is where `e` starts in it.
fn preview_sql(e: &[u16], base: usize, gts: &Occurrences) -> Result<String, String> {
    let n = e.len();
    let mut out: Vec<u16> = Vec::with_capacity(PREVIEW_UNITS);
    let mut started = false;
    let mut pending = false;
    let mut i = 0;
    while i < n {
        let (unit, next) = if e[i] == LESS {
            match gts.next(base + i + 1).map(|g| g - base) {
                Some(j) if j < n && j >= i + 2 => (SPACE, j + 1),
                _ => (LESS, i + 1),
            }
        } else {
            (e[i], i + 1)
        };
        i = next;
        if is_space(unit) {
            pending = started;
            continue;
        }
        if pending {
            out.push(SPACE);
            pending = false;
            if out.len() == PREVIEW_UNITS {
                break;
            }
        }
        out.push(unit);
        started = true;
        if out.len() == PREVIEW_UNITS {
            break;
        }
    }
    // A high surrogate as the 200th unit: its low half is the 201st (the
    // text is well formed, and neither replace splits a pair), and the cut
    // leaves it out.
    if out.len() == PREVIEW_UNITS && (0xD800..=0xDBFF).contains(&out[PREVIEW_UNITS - 1]) {
        return Err(PREVIEW_SURROGATE_DEFER.to_string());
    }
    Ok(String::from_utf16_lossy(&out))
}

/// One include of a statement's body: where its `<include` is, in the body's
/// offsets, and its refid's `[from, to)`.
struct Include {
    at: usize,
    refid: (usize, usize),
}

/// `/<include\b[^>]*\brefid\s*=\s*(["'])([^"']+)\1/g` over a statement's body
/// `e`, every match in order.
///
/// `[^>]*` first runs to the first `>` after `<include` (or the end of the
/// body) and gives back a unit at a time, so the refid that matches is the
/// LAST start in that stretch where `\brefid…` matches (its value may run
/// past the `>`: only the stretch's units are `[^>]*`'s). The starts where it
/// matches are found once for the body ([`attr_value`]'s match, at each
/// start); the next search goes on past the closing quote, or from the next
/// unit when this `<include` has none.
fn includes(e: &[u16], base: usize, gts: &Occurrences) -> Vec<Include> {
    let n = e.len();
    let mut refids: Vec<(usize, usize, usize)> = Vec::new();
    let mut from = 0;
    while let Some(at) = index_of(e, b"refid", from) {
        from = at + 1;
        if let Some((v0, v1)) = value_at(e, at, 5) {
            refids.push((at, v0, v1));
        }
    }
    let mut out = Vec::new();
    let mut p = 0;
    while let Some(i) = index_of(e, b"<include", p) {
        p = i + 1;
        let after = i + 8;
        if !is_boundary(e, after) {
            continue;
        }
        let stretch = gts.next(base + after).map_or(n, |g| (g - base).min(n));
        // The last start in [after, stretch).
        let k = refids.partition_point(|&(at, _, _)| at < stretch);
        let Some(&(at, v0, v1)) = k.checked_sub(1).and_then(|k| refids.get(k)) else { continue };
        if at < after {
            continue;
        }
        out.push(Include { at: i, refid: (v0, v1) });
        p = v1 + 1;
    }
    out
}

/// `qualifyStatement`: `<namespace>::<id>` and the id; for a namespace-less
/// sqlMap, the id split on its last `.`.
fn qualify_statement(namespace: &str, id: &str) -> (String, String) {
    if !namespace.is_empty() {
        return (format!("{namespace}::{id}"), id.to_string());
    }
    match id.rfind('.') {
        Some(dot) => (format!("{}::{}", &id[..dot], &id[dot + 1..]), id[dot + 1..].to_string()),
        None => (id.to_string(), id.to_string()),
    }
}

/// `buildSignature`.
fn build_signature(t: &Text, verb: &[u8], attrs: (usize, usize), is_sql_fragment: bool) -> String {
    if is_sql_fragment {
        return "<sql>".to_string();
    }
    let a = &t.units()[attrs.0..attrs.1];
    let value = |name: &[u8]| attr_value(a, name).map(|(v0, v1)| t.string(attrs.0 + v0, attrs.0 + v1));
    let result = value(b"resultType");
    let param = value(b"parameterType");
    let db_id = value(b"databaseId");
    let mut parts = vec![String::from_utf8_lossy(verb).to_ascii_uppercase()];
    if let Some(param) = param {
        parts.push(format!("param={param}"));
    }
    if let Some(result) = result {
        parts.push(format!("result={result}"));
    }
    if let Some(db_id) = db_id {
        parts.push(format!("databaseId={db_id}"));
    }
    parts.join(" ")
}

/// The file node (`createFileNode`): named by the last `/`-separated piece of
/// the path, or the whole path when that piece is empty; lines from the text
/// as `split('\n')` cuts it (comments blanked keep every `\n` and length).
fn file_node(file_path: &str, line_count: usize, last_line_units: usize) -> VNode {
    let name = file_path.rsplit('/').next().filter(|s| !s.is_empty()).unwrap_or(file_path);
    VNode {
        kind: node_kind_index("file").expect("file"),
        visibility: 0,
        flags: 0,
        start_line: 1,
        end_line: line_count as u32,
        start_column: 0,
        end_column: last_line_units as u32,
        name: name.to_string(),
        qualified_name: file_path.to_string(),
        id: ids::node_id(file_path, "file", file_path, 1),
        docstring: None,
        signature: None,
        decorators: None,
        type_parameters: None,
        return_type: None,
        extra_json: None,
    }
}

/// Whether the text could hold a mapper root: both root patterns need their
/// tag written out, and blanking comments only takes text away.
fn may_hold_root(source: &str) -> bool {
    source.contains("<mapper") || source.contains("<sqlMap")
}

/// Read a mapper as the reference does. `Err` is the document's deferral.
pub fn extract(file_path: &str, source: &str) -> Result<Values, String> {
    let mut out = Values::default();
    if !may_hold_root(source) {
        let bytes = source.as_bytes();
        let line_count = bytes.iter().filter(|&&b| b == b'\n').count() + 1;
        let last = source.rfind('\n').map_or(source, |k| &source[k + 1..]);
        let last_units = if last.is_ascii() { last.len() } else { last.chars().map(char::len_utf16).sum() };
        out.nodes.push(file_node(file_path, line_count, last_units));
        return Ok(out);
    }

    let mut units: Vec<u16> = source.encode_utf16().collect();
    strip_xml_comments(&mut units);
    let t = Text::from_units(units);
    let last_units = t.lines().last().map_or(0, |(a, b)| b - a);
    out.nodes.push(file_node(file_path, t.line_count(), last_units));

    let gts = Occurrences::of(t.units(), b">");
    let Some(root) = find_mapper_root(&t, &gts) else { return Ok(out) };
    let contains = edge_kind_index("contains").expect("contains");
    let references = edge_kind_index("references").expect("references");
    let method = node_kind_index("method").expect("method");

    let (bs, be) = root.body;
    let b = &t.units()[bs..be];
    // The `>` of the body alone, so a lookup never runs past it.
    let body_gts = Occurrences::of(b, b">");
    // What the rows will put in the arena, counted as they are made, so a
    // document whose rows pass the arena budget stops here and defers (the
    // guard's own message) before it holds them all.
    let limit = crate::stack::arena_limit();
    let mut size = out.nodes[0].name.len() + out.nodes[0].qualified_name.len() + out.nodes[0].id.len();
    for s in statements(b, root.verbs, &body_gts) {
        let attrs = (bs + s.attrs.0, bs + s.attrs.1);
        let Some((v0, v1)) = attr_value(&t.units()[attrs.0..attrs.1], b"id") else { continue };
        let id = t.string(attrs.0 + v0, attrs.0 + v1);
        let absolute_index = bs + s.start;
        let start_line = t.newlines_before(absolute_index) as u32 + 1;
        let end_line = t.newlines_before(bs + s.end) as u32 + 1;
        let (qualified, name) = qualify_statement(&root.namespace, &id);
        let is_sql_fragment = s.verb == b"sql";
        let node_id = ids::node_id(file_path, "method", &qualified, absolute_index as u32);
        let signature = build_signature(&t, s.verb, attrs, is_sql_fragment);
        let elem_body = &b[s.body.0..s.body.1];
        let docstring = preview_sql(elem_body, s.body.0, &body_gts)?;
        size += name.len() + qualified.len() + node_id.len() + signature.len() + docstring.len();
        let row = out.nodes.len() as u32;
        out.nodes.push(VNode {
            kind: method,
            visibility: 0,
            flags: 0,
            start_line,
            end_line,
            start_column: 0,
            end_column: 0,
            name,
            qualified_name: qualified,
            id: node_id,
            docstring: Some(docstring),
            signature: Some(signature),
            decorators: None,
            type_parameters: None,
            return_type: None,
            extra_json: None,
        });
        out.edges.push(VEdge { source: End::Row(0), target: End::Row(row), kind: contains, provenance: 0, line: NONE, column: NONE, metadata_json: None });

        // `<include refid>`: a reference to the fragment, in this mapper or,
        // by a qualified refid, in another; on the line of its `<include`.
        for inc in includes(elem_body, s.body.0, &body_gts) {
            let refid = t.string(bs + s.body.0 + inc.refid.0, bs + s.body.0 + inc.refid.1);
            let ref_qualified = match refid.rfind('.') {
                Some(dot) => format!("{}::{}", &refid[..dot], &refid[dot + 1..]),
                None if !root.namespace.is_empty() => format!("{}::{refid}", root.namespace),
                None => refid,
            };
            // absoluteIndex + openTagLen + inc.index: the `<include` itself.
            let line = t.newlines_before(bs + s.body.0 + inc.at) as u32 + 1;
            size += ref_qualified.len();
            out.refs.push(VRef { from: End::Row(row), kind: references, line, column: 0, name: ref_qualified, candidates: None, file_path: false, language: REF_LANG_NONE });
        }
        if size > limit {
            crate::stack::pass_arena_budget();
            return Err("defer: the rows passed the arena budget".to_string());
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn stripped(s: &str) -> String {
        let mut units = u(s);
        strip_xml_comments(&mut units);
        String::from_utf16(&units).unwrap()
    }

    #[test]
    fn comments_are_blanked_and_cdata_is_stepped_over() {
        assert_eq!(stripped("a<!-- b\nc -->d"), "a      \n     d");
        assert_eq!(stripped("<![CDATA[ <!-- x --> ]]><!--y-->"), "<![CDATA[ <!-- x --> ]]>        ");
        // Never closed: to the end of the text, for either.
        assert_eq!(stripped("a<!-- b\r\nc"), "a       \n ");
        assert_eq!(stripped("<![CDATA[ <!-- x"), "<![CDATA[ <!-- x");
        // `-->` is looked for from after `<!--`: `<!-->` does not close itself.
        assert_eq!(stripped("<!-->x-->y"), "         y");
        assert_eq!(stripped("<!--->x"), "       ");
        // A character outside the BMP is two units, both blanked.
        assert_eq!(stripped("<!--\u{1F600}-->z"), "         z");
        assert_eq!(stripped(""), "");
    }

    #[test]
    fn attribute_values_as_the_pattern_matches_them() {
        let value = |s: &str, name: &[u8]| attr_value(&u(s), name).map(|(a, b)| String::from_utf16(&u(s)[a..b]).unwrap());
        assert_eq!(value(r#" namespace="a.B""#, b"namespace").as_deref(), Some("a.B"));
        assert_eq!(value(" namespace = 'a.B'", b"namespace").as_deref(), Some("a.B"));
        assert_eq!(value(" namespace\u{FEFF}=\u{3000}'x'", b"namespace").as_deref(), Some("x"));
        // The other quote closes nothing; an empty value is no value; the next start is tried.
        assert_eq!(value(r#" namespace="a' namespace="b""#, b"namespace").as_deref(), Some("b"));
        assert_eq!(value(r#" namespace="" namespace='c'"#, b"namespace").as_deref(), Some("c"));
        assert_eq!(value(r#" xnamespace="a""#, b"namespace"), None);
        assert_eq!(value(r#"namespace="a""#, b"namespace").as_deref(), Some("a"));
        // `\bid`: `data-id` has one, `databaseId` and `uuid` do not.
        assert_eq!(value(r#" data-id="a" id="b""#, b"id").as_deref(), Some("a"));
        assert_eq!(value(r#" databaseId="a" uuid="c""#, b"id"), None);
        assert_eq!(value(" id=\"a", b"id"), None);
        assert_eq!(value(" id=\u{0085}\"a\"", b"id"), None);
    }

    #[test]
    fn statements_pair_each_opening_tag_with_its_first_close() {
        let found = |body: &str, verbs: &'static [&'static [u8]]| {
            let b = u(body);
            let gts = Occurrences::of(&b, b">");
            statements(&b, verbs, &gts)
                .iter()
                .map(|s| (String::from_utf8_lossy(s.verb).into_owned(), s.start, String::from_utf16(&b[s.body.0..s.body.1]).unwrap(), s.end))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            found(r#"<select id="a">x</select ><sql id="f">y</sql>"#, MYBATIS_VERBS),
            vec![("select".into(), 0, "x".into(), 26), ("sql".into(), 26, "y".into(), 45)]
        );
        // `<sqlMap` has no boundary after `sql`; `</selectx>` closes nothing; a self-closing
        // tag runs to the next close; nested statements are inside the first.
        assert_eq!(found("<sqlMap><select/>a<select>b</selectx></select>", MYBATIS_VERBS), vec![("select".into(), 8, "a<select>b</selectx>".into(), 46)]);
        // No close: the search goes on from the next unit; `<statement>` is iBatis only.
        assert_eq!(found("<select id='a'>x<update>y</update>", MYBATIS_VERBS), vec![("update".into(), 16, "y".into(), 34)]);
        assert_eq!(found("<statement>s</statement >", MYBATIS_VERBS), vec![]);
        assert_eq!(found("<statement>s</statement >", IBATIS_VERBS), vec![("statement".into(), 0, "s".into(), 25)]);
        // A close whose `>` is past the body is none.
        assert_eq!(found("<sql>a</sql  ", MYBATIS_VERBS), vec![]);
        assert_eq!(found("<select", MYBATIS_VERBS), vec![]);
    }

    #[test]
    fn previews_as_the_three_replaces_and_the_cut() {
        let preview = |s: &str| {
            let e = u(s);
            let gts = Occurrences::of(&e, b">");
            preview_sql(&e, 0, &gts)
        };
        assert_eq!(preview("\n  SELECT *\n  FROM t <where> a = #{a} </where>\n").unwrap(), "SELECT * FROM t a = #{a}");
        assert_eq!(preview("a <> b < c").unwrap(), "a <> b < c");
        assert_eq!(preview("a < b and c > d").unwrap(), "a d");
        assert_eq!(preview("<b>").unwrap(), "");
        assert_eq!(preview("\u{FEFF}x\u{0085}y\u{3000}").unwrap(), "x\u{0085}y");
        let long = "ab ".repeat(100);
        assert_eq!(preview(&long).unwrap().encode_utf16().count(), 200);
        assert_eq!(preview(&long).unwrap(), "ab ".repeat(67)[..200].to_string());
        // A pair at units 199 and 200 is cut; at 198 and 199 it is kept whole.
        assert!(preview(&format!("{}\u{1F600}x", "a".repeat(199))).unwrap_err().starts_with("defer: preview-surrogate:"));
        assert_eq!(preview(&format!("{}\u{1F600}x", "a".repeat(198))).unwrap(), format!("{}\u{1F600}", "a".repeat(198)));
        assert_eq!(preview(&format!("{}\u{1F600}", "a".repeat(199))).unwrap_err(), PREVIEW_SURROGATE_DEFER);
        // A space before the 200th unit is no cut: the pair comes after the cut.
        assert_eq!(preview(&format!("{} \u{1F600}", "a".repeat(199))).unwrap(), format!("{} ", "a".repeat(199)));
    }

    #[test]
    fn includes_take_the_last_refid_before_the_tags_end() {
        let found = |s: &str| {
            let e = u(s);
            let gts = Occurrences::of(&e, b">");
            includes(&e, 0, &gts).iter().map(|i| (i.at, String::from_utf16(&e[i.refid.0..i.refid.1]).unwrap())).collect::<Vec<_>>()
        };
        assert_eq!(found(r#"a <include refid="x"/> b <include refid='n.y' />"#), vec![(2, "x".into()), (25, "n.y".into())]);
        assert_eq!(found(r#"<include refid="a" refid='b'/>"#), vec![(0, "b".into())]);
        // The value may run past the `>`; a refid after the `>` is none of this include's.
        assert_eq!(found(r#"<include refid="a>b"/>"#), vec![(0, "a>b".into())]);
        assert_eq!(found(r#"<include x="1"> refid="a""#), vec![]);
        assert_eq!(found(r#"<includes refid="a"/><include data-refid="b"/>"#), vec![(21, "b".into())]);
        assert_eq!(found(r#"<include xrefid="a"/>"#), vec![]);
        // Two includes before one `>`: the first takes the last refid, the next starts past it.
        assert_eq!(found(r#"<include <include refid="a" refid="b">"#), vec![(0, "b".into())]);
        assert_eq!(found(r#"<include refid="a"<include refid="b">"#), vec![(0, "b".into())]);
        assert_eq!(found("<include refid=\"a\"\n<include refid='c'>x"), vec![(0, "c".into())]);
    }

    #[test]
    fn mapper_files() {
        let src = "<?xml version=\"1.0\"?>\n<!-- <mapper namespace=\"no\"> -->\n<mapper namespace='a.B'>\n  <select id=\"get\" resultType=\"T\" parameterType='P' databaseId=\"d\">\n    SELECT <include refid=\"cols\"/> FROM t\n  </select>\n  <sql id=\"cols\">a, b</sql>\n</mapper>\n";
        let v = extract("src/m/A.xml", src).unwrap();
        assert_eq!(v.nodes.len(), 3);
        assert_eq!(v.nodes[0].name, "A.xml");
        assert_eq!(v.nodes[0].end_line, 9);
        assert_eq!(v.nodes[1].qualified_name, "a.B::get");
        assert_eq!(v.nodes[1].signature.as_deref(), Some("SELECT param=P result=T databaseId=d"));
        assert_eq!(v.nodes[1].docstring.as_deref(), Some("SELECT FROM t"));
        assert_eq!((v.nodes[1].start_line, v.nodes[1].end_line), (4, 6));
        assert_eq!(v.nodes[2].signature.as_deref(), Some("<sql>"));
        assert_eq!(v.refs.len(), 1);
        assert_eq!((v.refs[0].name.as_str(), v.refs[0].line), ("a.B::cols", 5));
        // A mapper without a namespace falls through to an sqlMap.
        let v = extract("x", "<mapper><select id=\"a\">x</select></mapper><sqlMap><select id=\"M.s\">y</select></sqlMap>").unwrap();
        assert_eq!(v.nodes.iter().map(|n| n.qualified_name.as_str()).collect::<Vec<_>>(), vec!["x", "M::s"]);
        // No root: the file node alone, by either path.
        for (src, lines, last) in [("", 1, 0), ("\n", 2, 0), ("<a/>\r\n\u{1F600}", 2, 2), ("<!-- <mapper namespace=\"a\"> -->\n<select id=\"x\"></select>", 2, 24)] {
            let v = extract("dir/", src).unwrap();
            assert_eq!(v.nodes.len(), 1, "{src:?}");
            assert_eq!((v.nodes[0].end_line, v.nodes[0].end_column), (lines, last), "{src:?}");
            assert_eq!(v.nodes[0].name, "dir/");
        }
        assert_eq!(extract("a\\b.xml", "").unwrap().nodes[0].name, "a\\b.xml");
    }

    #[test]
    fn the_scans_are_linear() {
        // What the reference rescans: opening tags that never close, `<` with no `>`, includes
        // with no `>`, all in one mapper.
        let make = |n: usize| {
            let mut s = String::from("<mapper namespace=\"a\">");
            for k in 0..n {
                s.push_str(&format!("<select id=\"s{k}\"><sql <include refid=\"r\" <x "));
            }
            s.push_str("<select id=\"z\"><include refid='q'/></select></mapper>");
            s
        };
        crate::timing::assert_linear("mybatis scans", 20_000, make, |s| extract("a.xml", s).map(|v| v.nodes.len()));
    }
}
