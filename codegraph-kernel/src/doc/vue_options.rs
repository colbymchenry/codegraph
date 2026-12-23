//! `src/extraction/vue-options-api.ts`, line for line, on UTF-16 code units:
//! the function-valued members of a Vue Options API component's options
//! object (`methods`, `computed` and `watch` entries, and the component's own
//! functions), as offsets into the script.
//!
//! Every pattern is ported by hand and matched as the JavaScript engine
//! matches it; each comment says how the backtracking resolves. The scans are
//! linear but for a few anchored patterns the reference tries again at every
//! unit after a failure (an unclosed `/*` or a quoted key with no closing
//! quote on its line, met after the scan lost step with the code): the port
//! counts its steps and defers past a budget (`scan-budget`). The reference
//! recurses once per template literal nested in a `${…}`; the port defers
//! far below the depth where its stack overflows.

use super::text::{is_space, is_word, starts_with_ascii, Occurrences};
use super::vue_template::{Budget, MAX_NESTING, VUE_SCAN_NESTING_DEFER};

/// One function-valued member: its name, where its key starts, one past where its value ends.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OptionsMember {
    pub name: String,
    pub start: usize,
    pub end: usize,
}

const COMPONENT_FUNCTIONS: &[&str] = &[
    "data", "setup", "render", "beforeCreate", "created", "beforeMount", "mounted", "beforeUpdate", "updated", "activated", "deactivated",
    "beforeDestroy", "destroyed", "beforeUnmount", "unmounted", "errorCaptured", "renderTracked", "renderTriggered", "serverPrefetch",
    "asyncData", "fetch", "head", "validate", "middleware",
];

const MEMBER_GROUPS: &[&str] = &["methods", "computed", "watch"];

const DQ: u16 = b'"' as u16;
const SQ: u16 = b'\'' as u16;
const BT: u16 = b'`' as u16;
const SLASH: u16 = b'/' as u16;
const STAR: u16 = b'*' as u16;
const NL: u16 = b'\n' as u16;

/// `[A-Za-z_$]`.
#[inline]
fn is_name_start(c: u16) -> bool {
    matches!(c, 0x41..=0x5A | 0x61..=0x7A | 0x5F | 0x24)
}

/// `[\w$]`.
#[inline]
fn is_name_char(c: u16) -> bool {
    is_word(c) || c == b'$' as u16
}

/// A line terminator, which `.` does not match.
#[inline]
fn is_line_terminator(c: u16) -> bool {
    matches!(c, 0x0A | 0x0D | 0x2028 | 0x2029)
}

struct Script<'a> {
    s: &'a [u16],
    newlines: Occurrences,
    block_ends: Occurrences,
    braces: Occurrences,
}

impl Script<'_> {
    #[inline]
    fn at(&self, i: usize) -> Option<u16> {
        self.s.get(i).copied()
    }
}

/// `skipQuoted(s, at)`: the index after the string or template literal at
/// `at`, `None` if it never ends.
fn skip_quoted(sc: &Script, at: usize, budget: &mut Budget, depth: usize) -> Result<Option<usize>, String> {
    if depth > MAX_NESTING {
        return Err(VUE_SCAN_NESTING_DEFER.to_string());
    }
    let s = sc.s;
    let quote = s[at];
    let mut i = at + 1;
    while i < s.len() {
        budget.step()?;
        let ch = s[i];
        if ch == b'\\' as u16 {
            i += 2;
            continue;
        }
        if quote == BT && ch == b'$' as u16 && sc.at(i + 1) == Some(b'{' as u16) {
            match match_close(sc, i + 1, budget, depth + 1)? {
                None => return Ok(None),
                Some(close) => {
                    i = close + 1;
                    continue;
                }
            }
        }
        if ch == quote {
            return Ok(Some(i + 1));
        }
        i += 1;
    }
    Ok(None)
}

/// `matchClose(s, open)`: the index of the bracket closing the one at
/// `open`, `None` if unbalanced.
fn match_close(sc: &Script, open: usize, budget: &mut Budget, depth: usize) -> Result<Option<usize>, String> {
    if depth > MAX_NESTING {
        return Err(VUE_SCAN_NESTING_DEFER.to_string());
    }
    let s = sc.s;
    let n = s.len();
    let mut level: i64 = 0;
    let mut i = open;
    while i < n {
        budget.step()?;
        let ch = s[i];
        if ch == DQ || ch == SQ || ch == BT {
            match skip_quoted(sc, i, budget, depth + 1)? {
                None => return Ok(None),
                Some(end) => {
                    i = end;
                    continue;
                }
            }
        }
        if ch == SLASH && sc.at(i + 1) == Some(SLASH) {
            // `i = nl < 0 ? s.length : nl`, then the loop's `i++`.
            match sc.newlines.next(i) {
                Some(nl) => i = nl + 1,
                None => i = n + 1,
            }
            continue;
        }
        if ch == SLASH && sc.at(i + 1) == Some(STAR) {
            // `i = close < 0 ? s.length : close + 1`, then `i++`.
            match sc.block_ends.next(i + 2) {
                Some(close) => i = close + 2,
                None => i = n + 1,
            }
            continue;
        }
        if matches!(ch, 0x7B | 0x5B | 0x28) {
            level += 1;
        } else if matches!(ch, 0x7D | 0x5D | 0x29) {
            level -= 1;
            if level == 0 {
                return Ok(Some(i));
            }
        }
        i += 1;
    }
    Ok(None)
}

/// A member as `objectMembers` reads it.
struct RawMember {
    name: String,
    start: usize,
    value_at: usize,
    end: usize,
    shorthand: bool,
}

/// The length of `/^(?:\s|,|\/\/[^\n]*|\/\*[\s\S]*?\*\/)+/` at `i` of the
/// slice `[i, close)`, 0 for none. Each iteration takes the first
/// alternative that matches (they are told apart by their first units), the
/// `+` is greedy and nothing follows it, so the match is the longest run of
/// such items; a `/*` with no `*/` inside the slice ends the run (its lazy
/// body read to the slice's end first: counted as steps).
fn separators(sc: &Script, i: usize, close: usize, budget: &mut Budget) -> Result<usize, String> {
    let s = sc.s;
    let mut p = i;
    while p < close {
        let c = s[p];
        if is_space(c) || c == b',' as u16 {
            p += 1;
            continue;
        }
        if c == SLASH && p + 1 < close && s[p + 1] == SLASH {
            let nl = match sc.newlines.next(p) {
                Some(nl) if nl < close => nl,
                _ => close,
            };
            budget.add(nl - p)?;
            p = nl;
            continue;
        }
        if c == SLASH && p + 1 < close && s[p + 1] == STAR {
            match sc.block_ends.next(p + 2) {
                Some(q) if q + 2 <= close => {
                    budget.add(q + 2 - p)?;
                    p = q + 2;
                    continue;
                }
                _ => {
                    budget.add(close - p)?;
                    break;
                }
            }
        }
        break;
    }
    Ok(p - i)
}

/// What the `head` pattern matched.
struct Head {
    len: usize,
    /// `head[1] ?? head[3] ?? null`.
    name: Option<String>,
    /// `head[5] !== undefined`: the reference's test for a computed key
    /// reads group 5, which is the spread's `...` (the `[` is group 4).
    steps_over: bool,
}

/// `\*?\s*` and the alternatives, at `p` of the slice `[.., close)`:
/// `([A-Za-z_$][\w$]*)`, `(['"])((?:(?!\2).)*)\2`, `(\[)`, `(\.\.\.)`.
///
/// `\*?` and `\s*` are greedy, and giving back what they took puts a `*` or
/// a space where an alternative must start, which none can. The alternatives
/// start with different units, so one at most is tried. A name's run is
/// greedy and nothing after it needs a unit back. A quoted key's body takes
/// every unit that is no quote of its kind and no line terminator (`.`), so
/// it ends at its quote or fails.
fn head_rest(sc: &Script, i: usize, p: usize, close: usize, budget: &mut Budget) -> Result<Option<Head>, String> {
    let s = sc.s;
    let mut q = p;
    if q < close && s[q] == STAR {
        q += 1;
    }
    while q < close && is_space(s[q]) {
        q += 1;
    }
    if q >= close {
        return Ok(None);
    }
    let c = s[q];
    if is_name_start(c) {
        let mut r = q + 1;
        while r < close && is_name_char(s[r]) {
            r += 1;
        }
        budget.add(r - q)?;
        return Ok(Some(Head { len: r - i, name: Some(String::from_utf16_lossy(&s[q..r])), steps_over: false }));
    }
    if c == DQ || c == SQ {
        let mut r = q + 1;
        while r < close && s[r] != c && !is_line_terminator(s[r]) {
            r += 1;
        }
        budget.add(r - q)?;
        if r < close && s[r] == c {
            return Ok(Some(Head { len: r + 1 - i, name: Some(String::from_utf16_lossy(&s[q + 1..r])), steps_over: false }));
        }
        return Ok(None);
    }
    if c == b'[' as u16 {
        return Ok(Some(Head { len: q + 1 - i, name: None, steps_over: false }));
    }
    if q + 3 <= close && starts_with_ascii(s, q, b"...") {
        return Ok(Some(Head { len: q + 3 - i, name: None, steps_over: true }));
    }
    Ok(None)
}

/// `/^(?:(?:async|get|set)\s+(?=[\w$'"[]))?\*?\s*(?:…)/` at `i` of the slice
/// `[i, close)`. The optional prefix is tried first: `async`, `get` or
/// `set`, a run of spaces, and a unit of `[\w$'"[]` after it (giving a space
/// back puts a space under the lookahead); with the prefix the rest is tried
/// after the spaces, and when it fails there (a digit, a quoted key that does
/// not close) the whole is tried again from `i` without it.
fn head(sc: &Script, i: usize, close: usize, budget: &mut Budget) -> Result<Option<Head>, String> {
    let s = sc.s;
    for word in [&b"async"[..], &b"get"[..], &b"set"[..]] {
        if i + word.len() <= close && starts_with_ascii(s, i, word) {
            let mut p = i + word.len();
            let spaces = p;
            while p < close && is_space(s[p]) {
                p += 1;
            }
            if p > spaces && p < close && (is_name_char(s[p]) || matches!(s[p], DQ | SQ) || s[p] == b'[' as u16) {
                if let Some(h) = head_rest(sc, i, p, close, budget)? {
                    return Ok(Some(h));
                }
            }
            break;
        }
    }
    head_rest(sc, i, i, close, budget)
}

/// `objectMembers(s, open)`: the members of the object literal whose `{` is at `open`.
fn object_members(sc: &Script, open: usize, budget: &mut Budget) -> Result<Vec<RawMember>, String> {
    let s = sc.s;
    let Some(close) = match_close(sc, open, budget, 0)? else { return Ok(Vec::new()) };
    let mut out = Vec::new();
    let mut i = open + 1;
    while i < close {
        budget.step()?;
        let ws = separators(sc, i, close, budget)?;
        if ws > 0 {
            i += ws;
            continue;
        }
        let start = i;
        let Some(h) = head(sc, i, close, budget)? else {
            i += 1;
            continue;
        };
        let mut j = i + h.len;
        if h.steps_over {
            // `if (head[5] !== undefined)`: meant for a computed key, it is
            // the spread's group, so after `...` the scan steps to the
            // bracket that `matchClose` from the last `.` finds (the first
            // close that brings its count back to 0), swallowing the members
            // up to it; a `[` key is left to the value scan below.
            match match_close(sc, j - 1, budget, 0)? {
                None => return Ok(out),
                Some(key_close) => j = key_close + 1,
            }
        }
        // Where this member ends: the next depth-0 comma, or the object's end.
        let mut k = j;
        while k < close {
            budget.step()?;
            let ch = s[k];
            if ch == DQ || ch == SQ || ch == BT {
                match skip_quoted(sc, k, budget, 0)? {
                    None => return Ok(out),
                    Some(end) => {
                        k = end;
                        continue;
                    }
                }
            }
            if ch == SLASH && (sc.at(k + 1) == Some(SLASH) || sc.at(k + 1) == Some(STAR)) {
                // `end = s[k+1] === '/' ? s.indexOf('\n', k) : s.indexOf('*/', k + 2) + 1;
                //  k = end <= 0 ? close : end + 1`.
                let end: Option<usize> = if sc.at(k + 1) == Some(SLASH) {
                    sc.newlines.next(k).filter(|&e| e > 0)
                } else {
                    sc.block_ends.next(k + 2).map(|e| e + 1)
                };
                k = match end {
                    Some(e) => e + 1,
                    None => close,
                };
                continue;
            }
            if matches!(ch, 0x7B | 0x5B | 0x28) {
                match match_close(sc, k, budget, 0)? {
                    None => return Ok(out),
                    Some(end) => {
                        k = end + 1;
                        continue;
                    }
                }
            }
            if ch == b',' as u16 {
                break;
            }
            k += 1;
        }
        // `rest = s.slice(j, k)`, read from its start.
        let leading = |p: usize| {
            let mut q = p;
            while q < k && is_space(s[q]) {
                q += 1;
            }
            q
        };
        let after_spaces = leading(j);
        let colon = after_spaces < k && s[after_spaces] == b':' as u16;
        // `name !== null && head[6] === undefined`: there is no group 6, and a
        // spread has no name.
        if let Some(name) = h.name {
            out.push(RawMember {
                name,
                start,
                value_at: if colon { after_spaces + 1 } else { j },
                end: k,
                shorthand: !colon && after_spaces < k && s[after_spaces] == b'(' as u16,
            });
        }
        i = k + 1;
    }
    Ok(out)
}

/// JavaScript's `trimStart()` of `[from, to)`: the first unit that is no space.
fn trim_start(s: &[u16], from: usize, to: usize) -> usize {
    let mut p = from;
    while p < to && is_space(s[p]) {
        p += 1;
    }
    p
}

/// `isFunctionValue(s, m)`.
///
/// `/^(?:async\s+)?function\b/`: with the prefix (`async`, spaces, then
/// `function` and a boundary) or without it. `/^(?:async\s*)?(?:\([^)]*\)|
/// [A-Za-z_$][\w$]*)\s*=>/`: tried with `async` and the spaces after it
/// taken, then from the start (`async => …` is an arrow whose parameter is
/// `async`); `[^)]*` runs to the first `)`, a name's run is greedy, and
/// giving back from either leaves a unit where `\s*=>` cannot match.
fn is_function_value(sc: &Script, value_at: usize, end: usize, shorthand: bool, budget: &mut Budget) -> Result<bool, String> {
    if shorthand {
        return Ok(true);
    }
    let s = sc.s;
    let end = end.min(s.len());
    let v = trim_start(s, value_at, end);
    budget.add(v.saturating_sub(value_at))?;
    let function_at = |p: usize| p + 8 <= end && starts_with_ascii(s, p, b"function") && (p + 8 == end || !is_word(s[p + 8]));
    let async_spaces = |p: usize| -> Option<usize> {
        if p + 5 <= end && starts_with_ascii(s, p, b"async") {
            let mut q = p + 5;
            while q < end && is_space(s[q]) {
                q += 1;
            }
            Some(q)
        } else {
            None
        }
    };
    if let Some(q) = async_spaces(v) {
        if q > v + 5 && function_at(q) {
            return Ok(true);
        }
    }
    if function_at(v) {
        return Ok(true);
    }
    let arrow_at = |p: usize, budget: &mut Budget| -> Result<bool, String> {
        if p >= end {
            return Ok(false);
        }
        let mut q;
        if s[p] == b'(' as u16 {
            q = p + 1;
            while q < end && s[q] != b')' as u16 {
                q += 1;
            }
            budget.add(q - p)?;
            if q >= end {
                return Ok(false);
            }
            q += 1;
        } else if is_name_start(s[p]) {
            q = p + 1;
            while q < end && is_name_char(s[q]) {
                q += 1;
            }
            budget.add(q - p)?;
        } else {
            return Ok(false);
        }
        while q < end && is_space(s[q]) {
            q += 1;
        }
        Ok(q + 2 <= end && starts_with_ascii(s, q, b"=>"))
    };
    if let Some(q) = async_spaces(v) {
        if arrow_at(q, budget)? {
            return Ok(true);
        }
    }
    arrow_at(v, budget)
}

/// `optionsObjectStart(script)`: the `{` of the options object the default
/// export is.
///
/// `/\bexport\s+default\s+(?:(?:defineComponent|defineNuxtComponent|
/// Vue\s*\.\s*extend)\s*\(\s*|Vue\s*\.\s*component\s*\(\s*(['"])[^'"]*\1
/// \s*,\s*)?\{/`, from each `export` with `\b` before it, the first that
/// matches. Every `\s+`/`\s*` is greedy and giving back puts a space where
/// a word, `(`, `,` or `{` must match. The optional group is tried first, its
/// alternatives in order (their texts tell them apart), then left out, when
/// `{` must follow `default`'s spaces. `[^'"]*` runs to the first quote, which
/// must be the opening one (giving back leaves a non-quote under `\1`).
fn options_object_start(sc: &Script, budget: &mut Budget) -> Result<Option<usize>, String> {
    let s = sc.s;
    let n = s.len();
    let spaces = |mut p: usize| {
        while p < n && is_space(s[p]) {
            p += 1;
        }
        p
    };
    let exports = Occurrences::of(s, b"export");
    let mut from = 0;
    while let Some(at) = exports.next(from) {
        from = at + 1;
        budget.step()?;
        if at > 0 && is_word(s[at - 1]) {
            continue;
        }
        let p = spaces(at + 6);
        if p == at + 6 || !starts_with_ascii(s, p, b"default") {
            continue;
        }
        let w = spaces(p + 7);
        if w == p + 7 {
            continue;
        }
        let brace = |p: usize| (sc.at(p) == Some(b'{' as u16)).then_some(p);
        // `Vue\s*\.\s*<word>` at `p`: the index after the word.
        let vue_dot = |p: usize, word: &[u8]| -> Option<usize> {
            if !starts_with_ascii(s, p, b"Vue") {
                return None;
            }
            let q = spaces(p + 3);
            if sc.at(q) != Some(b'.' as u16) {
                return None;
            }
            let q = spaces(q + 1);
            starts_with_ascii(s, q, word).then_some(q + word.len())
        };
        // `\s*\(\s*` at `p`: the index after it.
        let paren = |p: usize| -> Option<usize> {
            let q = spaces(p);
            (sc.at(q) == Some(b'(' as u16)).then(|| spaces(q + 1))
        };
        // (a)
        let callee = if starts_with_ascii(s, w, b"defineComponent") {
            Some(w + 15)
        } else if starts_with_ascii(s, w, b"defineNuxtComponent") {
            Some(w + 19)
        } else {
            vue_dot(w, b"extend")
        };
        if let Some(found) = callee.and_then(paren).and_then(brace) {
            return Ok(Some(found));
        }
        // (b)
        if let Some(q) = vue_dot(w, b"component").and_then(paren) {
            if let Some(quote) = sc.at(q).filter(|&c| c == DQ || c == SQ) {
                let mut r = q + 1;
                while r < n && s[r] != DQ && s[r] != SQ {
                    r += 1;
                }
                budget.add(r - q)?;
                if r < n && s[r] == quote {
                    let c = spaces(r + 1);
                    if sc.at(c) == Some(b',' as u16) {
                        if let Some(found) = brace(spaces(c + 1)) {
                            return Ok(Some(found));
                        }
                    }
                }
            }
        }
        // (c)
        if let Some(found) = brace(w) {
            return Ok(Some(found));
        }
    }
    Ok(None)
}

/// `vueOptionsMembers(script)`: every function a Vue Options API component
/// declares, in source order. `Err` is a deferral.
pub fn options_members(s: &[u16], budget: &mut Budget) -> Result<Vec<OptionsMember>, String> {
    let sc = Script { s, newlines: Occurrences::of(s, &[NL as u8]), block_ends: Occurrences::of(s, b"*/"), braces: Occurrences::of(s, b"{") };
    let Some(open) = options_object_start(&sc, budget)? else { return Ok(Vec::new()) };
    let mut out = Vec::new();
    for member in object_members(&sc, open, budget)? {
        if COMPONENT_FUNCTIONS.contains(&member.name.as_str()) && is_function_value(&sc, member.value_at, member.end, member.shorthand, budget)? {
            out.push(OptionsMember { name: member.name, start: member.start, end: member.end });
            continue;
        }
        if !MEMBER_GROUPS.contains(&member.name.as_str()) || member.shorthand {
            continue;
        }
        // `script.indexOf('{', member.valueAt)`, and only spaces before it.
        let Some(value_open) = sc.braces.next(member.value_at) else { continue };
        if value_open >= member.end || trim_start(s, member.value_at, value_open) != value_open {
            continue;
        }
        budget.add(value_open - member.value_at)?;
        for entry in object_members(&sc, value_open, budget)? {
            // `computed: { x: { get() {}, set() {} } }` and `watch: { y: { handler() {} } }`
            // are functions too; a watcher written as a method NAME is not.
            let starts_object = {
                let end = entry.end.min(s.len());
                let v = trim_start(s, entry.value_at, end);
                v < end && s[v] == b'{' as u16
            };
            if is_function_value(&sc, entry.value_at, entry.end, entry.shorthand, budget)? || (member.name != "methods" && starts_object) {
                out.push(OptionsMember { name: entry.name, start: entry.start, end: entry.end });
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn members(src: &str) -> Vec<(String, usize, usize)> {
        let u: Vec<u16> = src.encode_utf16().collect();
        let mut b = Budget::for_len(u.len());
        options_members(&u, &mut b).unwrap().into_iter().map(|m| (m.name, m.start, m.end)).collect()
    }

    fn names(src: &str) -> Vec<String> {
        members(src).into_iter().map(|m| m.0).collect()
    }

    #[test]
    fn the_options_object() {
        assert_eq!(names("export default { data() { return {} }, methods: { a() {}, b: function () {}, c: () => 1, d: 1 } }"), ["data", "a", "b", "c"]);
        assert_eq!(names("export default defineComponent({ mounted() {} })"), ["mounted"]);
        assert_eq!(names("export default Vue . extend ( { created: async () => {} } )"), ["created"]);
        assert_eq!(names("export default Vue.component('x', { render(h) {} })"), ["render"]);
        assert_eq!(names("export default Vue.component('x\", { render(h) {} })"), Vec::<String>::new());
        assert!(names("exportdefault { data() {} }").is_empty());
        assert!(names("$export default { data() {} }") == ["data"]);
    }

    #[test]
    fn groups_and_keys() {
        assert_eq!(
            names("export default { computed: { x: { get() {} }, y: 'z', 'q-k'() {} }, watch: { w: { handler() {} }, v: 'onV' } }"),
            ["x", "q-k", "w"]
        );
        // After `...`, the scan steps to the bracket closing the first `(`
        // after it (the reference's group-5 test): `get() {}` is swallowed.
        assert_eq!(names("export default { methods: { async a() {}, get b() {}, *c() {}, [k]() {}, ...m, async: 1, get() {} } }"), ["a", "b", "c"]);
        assert_eq!(names("export default { methods: { ...m, a() {}, b() {} } }"), ["b"]);
        assert_eq!(names("export default { methods: { [k]: 1, a() {} } }"), ["a"]);
        assert_eq!(names("export default { methods: { a: async x => x, b: async (y) => y, c: async => 1, d: functional } }"), ["a", "b", "c"]);
        // A quoted key that does not close on its line: the head steps past
        // the quote to `a`, whose value scan meets the second quote, which
        // never closes, and gives up on the group.
        assert!(names("export default { methods: { 'a\nb'() {} } }").is_empty());
    }

    #[test]
    fn spans() {
        let src = "export default {\n  methods: {\n    a() {\n      f();\n    },\n  },\n}";
        let m = members(src);
        assert_eq!(m, vec![("a".to_string(), src.find("a()").unwrap(), src.find("},\n  },").unwrap() + 1)]);
    }

    #[test]
    fn nesting_defers() {
        let mut e = String::from("1");
        for _ in 0..300 {
            e = format!("`${{{e}}}`");
        }
        let u: Vec<u16> = format!("export default {{ data() {{ return {e} }} }}").encode_utf16().collect();
        let err = options_members(&u, &mut Budget::for_len(u.len())).unwrap_err();
        assert!(err.starts_with("defer: scan-budget: "), "{err}");
    }
}
