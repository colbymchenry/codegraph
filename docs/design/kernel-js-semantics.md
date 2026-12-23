# JavaScript's regular expressions and string semantics in the native kernel

The resolution layer (`src/resolution/`) is moving into the native kernel (`codegraph-kernel/`)
one piece at a time, with each TypeScript function kept as the reference. The layer holds about
four thousand regular-expression literals and relies on JavaScript's string semantics throughout:
offsets in UTF-16 code units, `toLowerCase`, `split`, `sort`. This page covers what the kernel
provides so a port gives the reference's answer on every text:

- `codegraph-kernel/src/jsre/`: a JavaScript pattern behind one interface, run by one of three
  tiers;
- `codegraph-kernel/src/jsstring.rs`: the string operations;
- how both are proven against V8.

In milestone 4 every pattern was written out by hand (`docs/design/kernel-preparse.md`). That
does not scale to four thousand patterns. Most patterns can now be translated mechanically, and
each one carries a generated proof.

V8 is the definition of correct. A pattern the translator cannot make exact is refused, never
approximated, and no comparison is weakened to make it pass.

## The tiers

| Tier | What | When |
|---|---|---|
| 1, `translated` | the pattern rewritten for the `regex` crate (`regex-automata`'s meta engine), run on a view of the text | the translator accepts it |
| 2, `fallback` | `regress`, an engine written to ECMAScript's semantics, on UTF-16 units | the translator refuses it; and, for a translated pattern, a text the view cannot hold (below) |
| 3, `hand` | a matcher written out in Rust, registered under the pattern's source and flags | a refused pattern on a hot path |

`JsRegex::new(source, flags)` picks the tier: a registered hand matcher first, then the
translator, then tier 2. `JsRegex::with_tier` forces one, for tests and measurements.
`JsRegex::new` fails when V8 would throw a `SyntaxError`. It also fails when no tier is exact, and
says so ("no exact tier"). That happens when the translator refuses the pattern, or a text can
reach tier 2 through a guard, and the pattern has a shape on which tier 2 was found to differ
from V8 (see "Tier 2" below). None of the layer's patterns is in that case. Such a pattern needs a
hand matcher.

### The views (tier 1)

The `regex` crate reads UTF-8. The reference reads UTF-16 code units. Tier 1 runs on a view in
which one character stands for one character of the pattern's mode:

- **Without `u`:** one character per code unit. A unit outside the surrogate block is the
  character of the same value. A surrogate unit `D800+k` becomes the private character
  `U+100000+k`. So `.` and a negated class take half of an astral character, as JavaScript's do,
  and a lone surrogate is held without loss.
- **With `u`:** the text's own code points. A text that holds a lone surrogate has no such view;
  it is read by tier 2.
- **An all-ASCII text** is its own view in both modes: its bytes, with no conversion.

A view is built once per text, the first time a pattern needs it (`JsText`), along with a table of
each unit's byte. A unit offset converts to a byte by one lookup, and a byte converts back by a
binary search. A global loop or a `matchAll` never rescans from the start of the text (the Rust
test `many_matches_on_a_large_non_ascii_text`: about 267,000 matches in 4 MB).

### What the translator rewrites

| JavaScript | Tier 1 | Why it is the same |
|---|---|---|
| a character | `\x{…}`; a surrogate unit → its private character | one view character per unit |
| `i` (no `u`), ASCII letter | `[aA]`, no `(?i)` | see "The `i` flag" |
| `\d`, `\w` | `[0-9]`, `[0-9A-Za-z_]` | ASCII in JavaScript without `u`+`i` |
| `\s` | JavaScript's 25 units: 9–D, 20, A0, 1680, 2000–200A, 2028, 2029, 202F, 205F, 3000, FEFF | not Unicode's White_Space: U+0085 out, U+FEFF in (computed over every code point) |
| `\D` `\W` `\S` | the complements | |
| `.` | every view character but `\n`, `\r`, U+2028, U+2029 (a positive class); with `s`, any character | exactly four line terminators (computed) |
| `[…]`, `[^…]` | the set as a positive class of view characters; a negated set as the complement within the view's alphabet, never `[^…]` | one view character: without `u` one unit, as in JavaScript (half of a pair); with `u` one code point. `regex-syntax` negates a class holding both U+D7FF and U+E000 wrongly (`[^\x{3001}-\x{D7FF}\x{E000}-\x{FEFE}]` matched U+D7FF; the fuzz found it), so the translator never writes a negated class |
| `^` `$` | `\A` `\z` | no `m`: the ends only |
| `^` `$` under `m` | `(?m:^)` `(?m:$)`, with a **guard** | the `regex` crate's line anchors know `\n` only. A text holding `\r`, U+2028 or U+2029 is read by tier 2 for such a pattern (`/^$/gm` holds between `\r` and `\n` in JavaScript) |
| `\b` `\B` | `(?-u:\b)` `(?-u:\B)` | ASCII word characters on both sides; every non-ASCII view character is a non-word character |
| `\p{…}` `\P{…}` (with `u`) | the property's code points in the RUNNING Node's Unicode version (see "Unicode versions"), as a set like any class; `\P` its complement | the same table V8 reads, generated by a Node of that version |
| groups, named groups, alternation | the same (names kept by the kernel, mapped to indexes) | leftmost-first in both |
| `*` `+` `?` `{n}` `{n,}` `{n,m}`, lazy | the same | |
| escapes `\uXXXX` `\xXX` `\cX` `\0` octal (Annex B) identity, `\u{…}` (`u`) | read by the parser as V8 reads them | |

The parser (`parse.rs`) reads a source as V8 does. Without `u` it applies Annex B: a lone `{`,
`}` or `]` is literal; `\c` without a letter is a backslash; `[\c1]` and `[\c_]` are control
characters; `\8` is `8`. A decimal escape above the group count is octal (`(a)\10` is `\x08`), and
`[\d-z]` reads its `-` literally. `\k` is literal unless the pattern has a named group. A lookahead
may take a quantifier; a lookbehind may not. Its syntax errors are V8's. The fuzz compares
"throws" with V8's on every random pattern.

### What the translator refuses, and why

| Refusal | Why |
|---|---|
| a lookahead, a lookbehind, a back reference | the `regex` crate has none |
| a quantified body that can match the empty string, unless the count is fixed (`{n}`) | JavaScript rejects an iteration past the minimum that matched empty. `/(?:\|a)*/.exec('aa')` is `aa` in V8, where a leftmost-first automaton gives the empty string; `/(?:\|a)?/` on `a` is `a`. |
| a capture inside a quantifier that can iterate more than once, unless the capture takes part in every iteration | JavaScript resets the body's captures at each iteration: `/(?:(a)\|b)+/.exec('ab')[1]` and `/(a\|(b))+/.exec('ba')[2]` are undefined in V8, where an automaton keeps the last value |
| under `i` without `u`, a set with a non-ASCII unit, for a Unicode version whose Canonicalize table the kernel does not hold | the closure of a non-ASCII unit is a table (`jsunicode_canon`: Unicode 16.0 and 17.0, each generated by a Node of that version) |
| `i` with `u` | case folding, under which `\w` and `\b` also gain U+017F and U+212A; tier 2 would fold by `regress`'s own Unicode version, so such a pattern has no exact tier |
| `\B` with `u` | V8 tries a start inside a surrogate pair, where `\B` holds (two non-word units): `"r\u{10400}.".split(/\B/u)` cuts the pair. A code-point view has no such position, and `regress` never starts there either, so such a pattern has no exact tier. |
| `\p{…}` / `\P{…}` of a property the running version's tables do not hold, or with no version held | the pattern is left unread and has no exact tier (see "Unicode versions") |
| the `v` flag | not used by the layer |
| a counted repetition above 1,000 | the `regex` crate's limits |

### The `i` flag

Without `u`, JavaScript canonicalizes a unit by upper-casing it alone. A unit at or above U+0080
whose upper case falls below U+0080 keeps itself. So `/s/i` does not match U+017F and `/k/i` does
not match U+212A. With `u`, both match: that is case folding.

Computed over every unit in Node:

- an ASCII letter under `i` matches its two ASCII cases and no other unit;
- no unit from U+0080 matches an ASCII unit;
- `\w` under `i` is still the 63 ASCII units;
- each of the 25 white-space and line-terminator units matches only itself (`[x]` with `i`).

The closure of a set under `i` is every unit whose Canonicalize is the Canonicalize of a unit of
the set (`jsre::translate::ignore_case_closure`). A set of ASCII units needs no table: no unit at
or above U+0080 canonicalizes to an ASCII unit. A set with a non-ASCII unit reads the Canonicalize
table of the running Unicode version, generated by `scripts/gen-js-canonicalize.mjs` from a Node
of that version; a version with no table refuses the set. A negated class takes the closure of its
positive set, then the complement, as JavaScript does.

### Tier 2

`regress` is exact where JavaScript's semantics and its own agree. The fuzz found where they do
not. Each finding was minimized, and the kernel either works around it or refuses the shape
(`inexact`, so `JsRegex::new` says "no exact tier"):

1. **Pattern source** (worked around). `regress` reads a source as code points. An astral
   character written as itself in a pattern without `u` is two units to JavaScript and one
   character to `regress`, and a non-ASCII literal (U+FEFF, U+03C2) was missed on an ASCII text.
   Tier 2 is therefore given the pattern written out in ASCII by the kernel's own parser
   (`translate::regress_source`): every character as an escape, every class as ranges.
2. **Lead surrogate escapes** (worked around). `regress` joins a lead surrogate escape followed
   by `\u` into a pair even without `u`. When the second escape is no trail, it drops the `\u` it
   read: `[\uD800\u005D-\u017F]` loses its range. A range of lead surrogates is therefore written
   in a class of its own, the set becomes their alternation, and a negated set becomes
   `(?:(?!…)[^])`.
3. **`i` without `u`** (worked around). `regress` folds by Unicode's upper case without
   JavaScript's rule: `/[^s]/i` does not match U+017F there. A pattern with `i` and no `u` is
   given to tier 2 rewritten without `i`, each set replaced by its closure under the rule above.
   A back reference under `i` (which compares canonicalized) is read by tier 2 with its `i` on the
   text with the culprits replaced: each unit that `regress` folds onto another unit where V8 keeps
   it its own (a culprit; `jsunicode_canon`, per Unicode version, found by measuring every ordered
   pair of units) is replaced by a unit of the private-use block U+E000..U+F8FF that the text does
   not hold, one for one. The pattern names no unit of the block and holds no set that tells a
   culprit from the block: a set with a culprit holds every unit, and a set with part of the block,
   or the block without every culprit, is refused. The text is copied only when it holds a culprit.
4. **Text without `u`** (worked around). Without `u` the text is given as UCS-2
   (`find_from_ucs2`: every unit an element); `find_from_utf16` joined pairs even without `u`.
5. **`\B` under `u`** (refused). V8 tries a start inside a surrogate pair, where `\B` holds:
   `"r\u{10400}.".split(/\B/u)` cuts the pair. `regress` never starts there.
6. **Nested quantifiers with a choice to come back to** (refused):
   - `/(?:(?:x??.){2}){2}a/` matches `yxbcda` at 0 in V8 and at 1 in `regress`. 33 of 336
     combinations of `??` `*?` `{0,1}?` in `{1}` `{2}` `{1,2}` in `{2}` `{3}` `{2,}` `{2,3}`
     `{1,2}` differ.
   - `/(a((..|)\s{2}){1})*\B/` matches `a␣␣` at 0 of `a␣␣␣␣a` in V8, and the empty string at 2 in
     `regress`.
   - On `/((({{É*?)?)*)\b/` against `{{É{{f`, group 2 is `{{É` in V8 and `{{É{{` in `regress`.
   - `/-((\s{2,3})+.){2}/` on `-␣␣␣␣␣h` (nested greedy loops under a fixed count).

   The rule refuses three shapes:
   - a braced quantifier holding a quantifier that holds a lazy one, or one whose count is not
     fixed. `/-((\s{2,3})+.){2}/` and `/-(?:(?:\s+)+.){2}/` on `-␣␣␣␣␣h`: V8 matches the whole
     text, `regress` does not. Found by the fuzz under Node 24, and the same under 12.4;
   - a braced quantifier holding an alternation or a count that is not fixed, inside a quantifier
     that repeats;
   - a quantifier that repeats, holding a quantifier that holds a lazy one.

   It is wider than the cases measured.
7. **A back reference inside the group it names** (refused). `/(\1*?.)É/` on ` xÉ` matches `xÉ` at
   1 in V8 and ` xÉ` at 0 in `regress`.
8. **A pattern the parser does not read** (a `\p{…}` of a property the running version's tables
   do not hold, or with no version handed over; a group name outside ASCII; the `v` flag) would
   go to `regress` as written. None of the workarounds 1 to 3 would apply to it, because they are
   made from the parsed tree, and `regress` would read `\p{…}` and fold under `iu` with its own
   tables, which are Unicode 17.0 in `regress` 0.12. On a Unicode 16.0 Node, `\p{L}` differs from
   V8 on 4,644 code points. Such a pattern has no exact tier, and neither has any pattern with `i`
   and `u`.
   - Before the Unicode tables, a review's fuzz found `/\p{L}[\W.]/iu` matching `as` where V8
     does not: `regress`'s `\W` under `iu` holds U+017F and U+212A.
   - The trap templates generate `\p{…}` beside `\w`, `\W`, `\b`, `\B` under `iu`, and texts
     hold characters that differ between Unicode 16 and 17.
9. **V8 answering two ways** (refused). V8 12.4 runs a pattern's first executions in its
   bytecode interpreter and the later ones in compiled code, and the two can answer differently
   when a positive lookahead stands inside a quantified body:
   - `/(?:(?=a)ax)+\t /` matches `axax\t ` at 0, then at 2;
   - `/(?:(?=a)ax){0,5}\t /` at 0, then at 4;
   - `/((?=a)ax){0,5}\t /y` matches, then not at all.

   The reference's answer then depends on how often the pattern has run, so no tier is exact.

   **The rule:** a pattern with a positive lookahead anywhere inside the body of a quantifier
   (any count, at any depth) has no exact tier. Negative lookaheads and lookbehinds are not
   refused. Bounded counts and nesting change too, which a first rule limited to unbounded
   loops missed (a review's tool found 225 such pairs), so the rule takes every quantifier rather
   than the cases seen. The layer has no positive lookahead inside a quantifier, so the rule
   refuses none of its patterns. The measured boundary differs between V8 builds: for the same
   51,200 pairs, a review measured 828 that change on V8 12.4.254.21-node.33 (macOS) and 892 on
   -node.57 (Linux). This is why the rule is syntactic and not fitted to one machine's list.

   **The method:** the proof computes V8's answer in both engines, each in a child Node started
   on one engine alone (`--regexp-interpret-all` and `--regexp-tier-up-ticks=0`), so every text's
   answer is that engine's. V8's compilation cache is keyed by source and flags, so a text run in
   the parent after another would get the compiled code. A (pattern, text) the two engines answer
   differently must belong to a refused pattern. The proof counts and lists them ("V8 answers two
   ways: N patterns, all refused"), so the next such shape is found by the proof.
10. **V8 reading half a pair** (refused). Under `u` (and `v`), at a numeric reference to a group
    not opened yet, V8's parser scans ahead to count the groups and resets to a saved position.
    When the character right after the digits is an astral character written raw, that position
    is its trail unit: the lead is lost, and the pattern is read as the reference and a lone trail
    surrogate. Measured on 12.4.254.21, the same in both engines:
    - `/\1😀()/u` gives null on `a😀`, and matches `\ude00` at 0 and `😀\ude00` at 2;
    - `/()\2😀()/u`, `/\1😀+()/u` and `/(?:\1😀)()/u` behave the same;
    - when a second forward reference follows (`/\1x\2😀()()/u`), it is read right.

    Read right, and keeping their tier: `/\1a😀()/u`, `/\1[😀]()/u`, `/\1\u{1F600}()/u`,
    `/\1(?:)😀()/u`, a backward reference (`/()\1😀/u`), `/\k<n>😀(?<n>)/u`, and anything without
    `u`. Under `u` the rest of the family is a SyntaxError in V8 and in the kernel alike: a `{`
    that is no quantifier after an astral atom, `\k<` or `(?<` before an astral character, `\c`
    before one, `[😀-a]`, `[\d-😀]`, and `[\1😀]`.

    Such a pattern has no exact tier: the rule takes every forward numeric reference directly
    followed by a raw astral character, not only the first. A review's comparison found it. The
    trap templates put a reference, forward and backward, before a raw astral literal, an
    escaped one, a class and a group.
11. **Speed, not a difference.** `regress` backtracks exponentially on some nested nullable
   quantifiers where V8 answers at once (`/(?:\s*?)+😀/y`). The fuzz runs each pattern under a
   time limit and reports such a pattern as stalled. None of the layer's tier-2 patterns is slow:
   the sweep ran all 204 on 674,310 texts in under a minute. Another shape of the same kind is a
   large count on a body that can be empty: `/((?:)|$){1001}?ÿ/gy` stalls `regress` on any text
   where V8 answers at once (and V8 itself stalls on some others of that shape). The layer's two
   counted patterns above 1,000 (`[^;]{1,2000}`) are not of that shape.

A sticky search in tier 2 is an unanchored search from `lastIndex` whose match must start there.
The leftmost match from a position is the one at that position when one exists. This costs a scan
of the rest of the text on a miss. None of the layer's sticky patterns is in tier 2.

### Tier 3

`hand.rs` registers matchers under a source and flags (`REGISTERED`, `lookup`). Two are there, to
carry the interface: `/(?<![\w$.])return\b/g` and `/(?<![\w$.])function\b/g` from `name-matcher.ts`.
The generated proof runs each against V8 and against tier 2, and a Rust test runs each against
tier 2 on random texts and at every sticky start.

## The interface

```rust
let re = jsre!(r"\bimport\s+(\w+)", "g");      // compiled once, in a static
let text = JsText::from_str(source);              // ASCII as bytes, any other as UTF-16 units
let mut last_index = 0;                           // the RegExp's lastIndex, held by the caller
while let Some(m) = re.exec(&text, &mut last_index) {
    let (start, end) = m.get(1).unwrap();         // offsets in UTF-16 units
    if m.start() == m.end() { last_index += 1; }  // the reference's loop
}
```

- `JsText::from_str` / `from_units` / `from_ascii`; `js()` gives the units (`JsStr`).
- `exec(&text, &mut last_index)`: `RegExp.prototype.exec`. It reads and writes `lastIndex` with
  `g` or `y` only and sets it to 0 on a miss. Under `u`, an index inside a pair steps back to the
  lead, as V8 does, except for a pattern V8 runs as a plain string search: one astral character
  alone, without `i` or `y`. `/😀/gu` from inside a pair finds the next one, while `/😀x/gu`,
  `/(?:😀)/gu`, `/😀/giu` and `/😀/yu` step back. The fuzz found this.
- `test`, `is_match` (no `g`/`y`), `find_at(text, start, sticky)`.
- `str_match` (`String.prototype.match`, `lastIndex` 0 after a `g` match), `match_all(text,
  last_index)` (a `TypeError` without `g`; the regex's own `lastIndex` is copied).
- `replace(&text, Replacement::Template(..) | Replacement::Func(..), &mut last_index)`,
  `replace_all`: GetSubstitution with `$$ $& $\` $' $n $nn $<name>`, by V8's rules (`$01`, `$10`
  with one group is `$1` then `0`, `$00` literal, `$<x` without `>` literal); a function gets the
  match.
- `split(&text, limit)`: pieces as spans, `None` for a group that took no part, `limit` as
  `ToUint32` leaves it.
- `search(&text)`: from 0, sticky under `y`, `lastIndex` untouched.
- `Match { groups }`: `groups[0]` the match; `None` a group that took no part, told apart from
  `Some((i, i))`.
- The empty-match advance of a global loop is one unit, or one code point under `u`
  (`advance`).

## The inventory

`node scripts/jsre-inventory.mjs` reads every TypeScript file under `src/resolution/` with the
TypeScript compiler's parser. It lists every regular-expression literal and every `new RegExp(…)`
with a literal source, with its file, line, source, flags and the operations it is used with. The
operations are read at the literal, or at every use of the name it is bound to in its file. With
the kernel built, it also says which tier each pattern lands in and why. `--json`, `--list`.
Patterns built at run time are listed apart.

Files that hold no code to be ported are left out, by name and with the reason, in a short list
(`NOT_PORTED` in the script); the inventory, the sweep and the test file print each with its
patterns, and the test fails if a listed file that exists is not shown. One file is listed:

- `src/resolution/kernel-route.ts`, the route between a resolution function and its port. It
  calls the kernel and stays TypeScript while both engines run. Its one pattern,
  `/\p{Surrogate}/u`, is the fallback of `isWellFormed` on a runtime without it.

The worker pool (`resolver-pool.ts`, `resolver-worker.ts`) only hosts resolution too, but stays
in: it holds no pattern today, and one added there is proven.

Totals at this commit (main `8130bbe6` with the text leaves of resolution):

| | patterns | distinct (source+flags) |
|---|---|---|
| all | 3,973 (3,972 literals, 1 `new RegExp` with a literal source) | 2,470 |
| tier 1, translated | 3,760 (94.6%) | 2,266 |
| tier 2, fallback | 211 | 202 |
| tier 3, hand | 2 | 2 |
| no exact tier | 0 | 0 |

Refusal reasons: a lookahead 108, a back reference 57, a lookbehind 46, a counted repetition
above 1,000 2. The two `\p` patterns are translated with the running version's tables (they
have no exact tier on a Node whose Unicode version the kernel does not hold). No pattern of the layer has a nullable quantified
body, a capture that may skip an iteration, or a non-ASCII set under `i`.

Flags: none 2,805, `g` 818, `i` 180, `gm` 63, `y` 52, `m` 38, `gi` 11, `s` 4, `u` 2. Operations
seen: `test` 1,530, `exec` 951, `replace` 846, `split` 260, `match` 179, `lastIndex` 168,
`matchAll` 162, `search` 24, none visible 60.

`new RegExp` built at run time: 486. These are templates with substitutions and concatenations;
the inventory prints each. A port of such a pattern builds the source the same way and calls
`JsRegex::new` once per distinct source, kept in a memo, never per call.

## The proof

Everything here compares the kernel's answer with V8's, as serialized text, for the ten operations
of `jsre::debug::run_one`:

- `exec` at `lastIndex` 0, 1, the middle, the end and past it;
- a `g` loop;
- `test`;
- `match`;
- `matchAll`;
- `replace` with a template of every `$` form, and with a function;
- `replaceAll`;
- `split` with no limit and with limits 2 and 0;
- `search`.

Each answer includes `lastIndex`, the offsets and the captures (`null` for a group that took no
part). The V8 side is `scripts/jsre-proof.mjs`'s `runOne`, run in two child Nodes, one per V8
engine (`scripts/jsre-v8-worker.mjs`; see "V8 answering two ways").

- **The generated proof**, `__tests__/kernel-jsre.test.ts` section 3, covers every distinct
  pattern of the inventory, in the tier it lands in and in tier 2 beside it (a guard hands a text
  to tier 2). The texts are of two kinds:
  - real files of the languages the pattern's file serves, from the repository's fixtures and
    sources: one file (its first 1,500 characters) and 4 of its lines at the default size; two
    files (12,000 characters) and 30 lines at the full size;
  - random texts: strings generated from the pattern's own tree (`jsre::sample`), each also with
    tokens dropped in, and concatenations of the pattern's vocabulary (its literals, its classes'
    edges and their neighbours) with every white-space and line-terminator character, non-ASCII
    letters, astral characters (some that differ between Unicode 16 and 17) and lone
    surrogates. Half are kept all ASCII so the byte path is compared too. Each of the pattern's
    literal runs also stands two, three and six times followed by another of its runs, so loops
    go round.

  The longer sweep is `node scripts/jsre-sweep.mjs inventory --repos <cloned projects…>`.
- **The fuzz** (section 4; `jsre-sweep.mjs fuzz`) generates random patterns from a grammar of
  every construct above, with random flags. Each pattern is compared with V8 on "is it a
  SyntaxError", then on the ten operations in its tier and in tier 2.
- **Section 1** holds the facts the translator rests on, computed over every unit in the running
  Node.
- **Section 2b** runs every code point through each held `\p{…}` and `\P{…}` against the running
  V8, and checks that an unknown Unicode version is refused, `i` with `u` is refused, and the
  layer's two `\p` patterns are translated. On a Node whose version is not held, it checks the
  refusals instead.
  The same section also holds the V8 gate (an unlisted V8 refuses every pattern, through
  entries that take the version) and the loader's hand-over of both versions.
- **Section 0** runs only under a V8 the proof has not run under: it asserts that every
  inventory pattern is refused and prints that the proof did not run. Sections 2 to 4b then do
  not run, unless CODEGRAPH_JSRE_PROVE_V8=1.
- **Section 3b** holds V8 to itself: the two-ways shapes are refused. In sections 3, 4 and 4b
  every V8 answer is computed in both engines. How many patterns this V8 answers two ways is
  printed, not asserted.
- **Section 3c**: the kernel refuses the half-a-pair shape (a forward reference before a raw
  astral character under `u`). What this V8 does with it is printed, not asserted.
- **Section 4b** is every trap template (a quantified group's captures, an empty iteration, a
  line anchor, a word boundary, a negated set, an astral atom), its atoms drawn at random two
  times at the default size and six at the full size, each under seven flag sets.
- **Two sizes.** The default keeps the file to about 15 seconds on a laptop (25 at most), so it
  stays in the package's suite on every platform. It still runs every inventoried pattern and
  every trap template against V8; what it cuts is the number of texts a pattern gets, the number
  of fuzz patterns, the trap variants, and section 5's random strings. Every argument class of
  section 5 is kept. `CODEGRAPH_JSRE_PROOF=full` runs the larger size, which is the size before
  the split:

  | | default | full (`CODEGRAPH_JSRE_PROOF=full`) |
  |---|---|---|
  | section 3: real texts a pattern | 1 file (first 1,500 characters) and 4 lines | 2 files (12,000 characters) and 30 lines |
  | section 3: random texts a pattern | `randomTexts(…, 8)`: the loop texts and about 12 more | `randomTexts(…, 30)` |
  | section 3: V8's children | one pair for all patterns | one pair per 100 patterns |
  | section 4: fuzz patterns | the first 200 of the full size's | 700 |
  | section 4b: draws of atoms a template | 2 | 6 |
  | section 5: random strings | a quarter of the full count | 20,000 case mappings, 2,000 sorts, 4,000 `indexOf` and `split`, 3,000 `slice` and maps, 5,000 `trim` and `parseInt`, 10,000 `JSON.stringify` |

  The default's fuzz stops before pattern 200 of the seed. Pattern 200 to 299 holds one on which
  V8 itself runs past its 15-second limit in both engines. That pattern is skipped and never
  compared, but it costs 30 seconds. The sweep (`jsre-sweep.mjs`) is the long proof, and its
  sizes are its own.
- **Planted faults** are each built alone into a separate binary and run through the test file
  with `CODEGRAPH_KERNEL_PATH`. Each one must be refused:

  | Fault | Refused by, default size | Refused by, full size |
  |---|---|---|
  | U+0085 in `\s` | 3, 4, 4b | 3, 4, 4b |
  | `.` matching U+2028 | 4, 4b | 3, 4, 4b |
  | `\b` with Unicode word characters | 3, 4, 4b | 3, 4, 4b |
  | a lazy quantifier made greedy | 3, 4 | 3, 4 |
  | `i` folding U+017F and U+212A with `s` and `k` | 4, 4b | 3, 4, 4b |
  | the empty-match advance by a code point without `u` | 4, 4b | 4, 4b |
  | a nullable quantified body accepted | 4, 4b | 4, 4b |
  | the capture-reset refusal dropped | 4, 4b | 4, 4b |
  | the line-anchor guard dropped | 3, 4, 4b | 3, 4, 4b |
  | `i` with `u` kept in tier 2 | 2b, 4b | 2b, 4b |
  | the Unicode version ignored (always the newest table) | 2b, 4b, 5 | 2b, 3, 4b, 5 |
  | the V8 two-ways rule dropped | 3b, 4, 4b | 3b, 4, 4b |
  | the V8 gate dropped | 2b | 2b |
  | the V8 profile ignored (12.4's astral-atom step under every version) | 2b | 2b |

  Every fault fails the file at the default size. Section 3 at the default size no longer
  catches three of them on its own (U+2028, the `i` folding and the Unicode version), because
  its real texts are shorter; sections 4, 4b, 2b and 5 still do.

  Before section 4b existed, the dropped capture-reset refusal passed every section. The trap
  templates were added for it.

**Where it has been proven:**
- V8 12.4 (Node 22): at this commit on macOS (Node 22.22.0, Unicode 16.0) and on Linux (the review
  image's Node 22.23.5, Unicode 17.0); on Windows at an earlier commit, by the review;
- V8 13.6 (Node 24.22.1, the bundled runtime): at this commit in the official
  `node:24.22.1-bookworm` image on Linux (Unicode 17.0), by this package's sweep and fuzz and by
  the review's run of the test file there.

Under any other V8 the layer refuses every pattern (see "V8 versions").

Measured at this commit:

- The test file: 29 tests pass and 1 is skipped (section 0, which runs only under an unlisted V8),
  under Node 22 on macOS, under Node 22.23.5 on Linux and under Node 24.22.1 on Linux. V8's
  answers are taken in both engines. On macOS it takes about 15 seconds at the default size (17 at
  most over three runs) and about 70 at the full size.
- The sweep `inventory` over eighteen cloned projects (Express, NestJS, Elysia, Redux, an Angular
  app, Flask, Gin, Spring PetClinic, spdlog, Redis, Sinatra, Slim, Axum, Alamofire, Dart's `http`,
  Horse, Okio, eShop), the same under Node 22 and Node 24: 2,470 patterns (2,266 translated, 202
  in tier 2, 2 hand-written, none without an exact tier), 1,452,360 texts (1,007,760 real, 444,600
  random), 2,785,944 runs, 0 differences; V8 answers none of the layer's patterns two ways.
- The fuzz: 90,000 random patterns over three seeds under each Node, with V8's answers taken in
  both engines:

  | | Node 22 (V8 12.4) | Node 24 (V8 13.6) |
  |---|---|---|
  | translated | 34,253 | 34,299 |
  | tier 2 | 15,211 | 15,303 |
  | no exact tier | 17,546 | 19,138 |
  | V8 SyntaxError, the kernel agreeing | 22,832 | 21,102 |
  | V8 SyntaxError, the kernel refusing (`syntax-refused`, an unknown property name) | 144 | 153 |
  | runs | 4,246,955 | 4,250,230 |
  | differences | 0 | 0 |
  | V8 answers two ways | 414, all refused | 0 |
  | no answer in 15 s, skipped (the kernel's tier 2 / V8) | 8 / 6 | 3 / 2 |

  Under Node 24 more patterns have no exact tier and fewer are SyntaxErrors: the modifier groups
  and repeated names V8 13.6 reads, which the kernel refuses.

  Earlier rounds found each of the tier-2 shapes above, the `regex` crate's negated class, and
  V8's astral atom, two-ways and half-a-pair quirks. On the build before the half-a-pair rule,
  the trap templates found that quirk in 17 patterns. The fuzz under Node 24 found the braced
  count around a quantifier holding a variable-count one (tier 2, item 6).

On a checkout with CRLF line ends (Git for Windows' default):
- The inventory reads the same patterns, lines, sources, flags and operations. This was
  checked by running it over a copy of `src/resolution/` turned to CRLF.
- The proof's real texts hold `\r`, so the line guard sends every `m` pattern with an anchor on
  them to tier 2, which the comparison then holds to V8. No count in the test is written down
  from one platform.
- The scripts a test imports start with no `#!` line: Vite's transform does not recognise one
  ending in `\r`.

Not judged by the kernel:
- the `v` flag (refused, unused);
- a `\p{…}` property the tables do not hold (refused);
- a property name V8 rejects (`\p{Nope}`): the kernel answers "no exact tier" where V8 throws a
  SyntaxError, because it does not carry V8's list of names. A refusal is safe. The fuzz counts
  "V8 throws, the kernel refuses" (`syntax-refused`) apart from a real disagreement (V8 throws and
  the kernel compiles, or the kernel says error where V8 compiles), which stays at 0.

## Unicode versions

**The rule.** What depends on the Unicode version follows the RUNNING Node's version, or is
refused. Nothing baked in stands for another version.

The release bundles one Node, library users run their own (20 to 24), and the Unicode version
differs between them: Node 22.22 has Unicode 16.0, the Linux review image's Node 22.23.5 has
17.0. Three things in the layer read Unicode data:

- `toLowerCase` and `toUpperCase`, with Final_Sigma's `Cased` and `Case_Ignorable`;
- `\p{…}`;
- `i` with `u`.

The kernel holds one table per version (`codegraph-kernel/src/jsunicode_tables.rs`, read by
`jsunicode.rs`), each generated by a Node of that version:

- the case mappings;
- the properties L, Lu, Ll, Nd, ID_Start, ID_Continue, Cased and Case_Ignorable. The layer's
  patterns use `\p{Lu}` in callback-synthesizer.ts, `\p{L}` and `\p{Nd}` in import-resolver.ts,
  and its run-time patterns use `\p{ID_Start}` and `\p{ID_Continue}`. The names and aliases
  JavaScript accepts for these are read (`Letter`, `gc=L`, `General_Category=Lu`, `digit`,
  `IDS`, `IDC`, `CI`); any other property name is refused;
- JavaScript's `\s`, which the kernel keeps as a fixed set and a Rust test holds equal in every
  version held.

**Versions held:** 16.0, whole (Node 22.22.0, ICU 77.1), and 17.0 as its difference (Node
22.23.5, ICU 78.3).
- The generated file is 158,017 bytes of source.
- The 17.0 difference is 28 lower-case and 28 upper-case entries, plus each property's toggled
  ranges.

**Handing the version over.** The loader (`src/extraction/kernel/loader.ts`, `getKernel`) calls
`setUnicodeVersion(process.versions.unicode)` once, where the kernel is loaded and before anything
can use it. This is the package's one change under `src/`; nothing routed reads it yet.
- In Rust the version is set once per process (`jsunicode::set_runtime`, a `OnceLock` holding the
  version and its tables), and `runtime()` is a plain read.
- A second call with the same version is a no-op that answers the same. A second call with a
  different version changes nothing and answers false.
- For a version not held:
  - a `\p{…}` pattern has no exact tier (`JsRegex::new` fails, `jsre_try!` answers None);
  - `toLowerCase` / `toUpperCase` of a text outside ASCII answer None;
  - the port defers to the reference.
- ASCII texts and patterns with no Unicode data in them are unaffected.
- A static (`jsre!`, `jsre_try!`) keeps what it was compiled with. Because the loader sets the
  version before a port's code can run, a static compiles with it.
- The tests never change the process's version: entries that take a version explicitly
  (`debugJsRegexInfoUnder`, `debugJsStringUnder`, `JsRegex::with_unicode`) check the versions
  not running.

**Adding a version:**
1. Run `node scripts/gen-js-unicode-tables.mjs --json > unicode-<version>.json` with a Node of
   that version.
2. Run `node scripts/gen-js-unicode-tables.mjs --write unicode-16.0.json unicode-<version>.json …`
   (the first file is kept whole, every other as a difference).
3. Rebuild the kernel. Running `__tests__/kernel-jsre.test.ts` with that Node compares every code
   point.

**Whoever bumps the bundled Node** (scripts/build-bundle.sh): when its
`process.versions.unicode` is not held, regenerate the tables as above. Otherwise the layer
refuses those patterns and case mappings, and resolution falls back to the reference for them.
Which Unicode version the bundled Node (v24.22.1) carries was not known when this was written.
The first port that reads `\p{…}` or a case table checks that it is held, by running
`node -p process.versions.unicode` with the bundled binary.

**The rest of the layer, checked for the same kind of dependence:**
- Tier 1 reads no Unicode data from the `regex` crate: every set is written as explicit ranges,
  there is no `(?i)`, and `\b` is `(?-u:\b)`.
- Tier 2 for a parsed pattern reads none from `regress`: sets are printed as ranges, `i` without
  `u` is rewritten away, and `i` with `u` is refused.
- `i` without `u` depends on no table: JavaScript keeps a unit at or above U+0080 from matching
  one below it, and the white-space units have no case in any version.
- `\w`, `\d` and `\b` are ASCII.
- `\s` and `trim()` follow White_Space, held fixed and checked equal in 16.0 and 17.0.
- `localeCompare` is not provided.
- Number formatting and parsing read no Unicode data.

## V8 versions

**The rule** (the same as for Unicode): what depends on the running engine's version follows it,
or is refused. The proof holds the kernel to V8 itself, bugs included, so exactness holds only
under the V8 versions the proof has run under.

The loader hands over `process.versions.v8` with the Unicode version (`setV8Version`, beside
`setUnicodeVersion`; set once per process, as the Unicode version is). The kernel keeps one
**profile** per proven V8 version, by major.minor (`jsre::engine::PROFILES`): 12.4 (Node 22) and
13.6 (Node 24, the runtime the release bundles). Under any other major.minor, or none handed
over, NO pattern has an exact tier: `JsRegex::new` fails, `jsre_try!` answers None, and a port
defers to the reference. The string operations are not gated: they follow the specification and
the Unicode tables.

What V8 does, and what the kernel does, per profile. Measured with Node 22.22.0 (V8
12.4.254.21-node.33) on the Mac and Node 24.22.1 (V8 13.6.233.17-node.58) in the official
`node:24.22.1-bookworm` image, through `exec` with `lastIndex` set, `new RegExp` and the review's
tools:

| Behaviour | V8 12.4 | V8 13.6 | The kernel |
|---|---|---|---|
| `exec` from inside a pair, `u`: a lone astral atom, no `i` or `y` (`/😀/gu`, `/\u{1F600}/gu`, with `m`, `s`, `d`) | no step back: plain string search (`😀😀😀` from 1: at 2) | steps back (at 0) | follows the profile (`lone_astral_atom_steps_back`) |
| the same with `y`, `gy`, a class, a group, a quantified atom, `.`, `😀😀`, a lone surrogate atom | steps back | steps back | steps back (the specification's reading) |
| modifier groups `(?i:a)`, `(?-i:a)`, `(?i-m:a)` | SyntaxError | read (`(?ii:a)`, `(?ims-ims:a)` a SyntaxError) | 12.4: SyntaxError; 13.6: no exact tier (not read) |
| a group name used twice: in different alternatives `(?<a>x)\|(?<a>y)`, or one inside the other's alternatives `((?<a>x)\|(?<a>y))` | SyntaxError | read (twice in one alternative still a SyntaxError) | 12.4: SyntaxError; 13.6: no exact tier for every pattern with a repeated name, wherever the names stand |
| a positive lookahead inside a quantifier | two ways (interpreter against compiled code: 828 of the review's 51,200 pairs) | one way (0 of 51,200) | refused under both: refusing is always safe |
| a forward reference before a raw astral character, `u` | reads half a pair | reads the pair | refused under both |
| `\B` and a negative lookaround inside a pair, `u` | match there (`"r\u{10400}.".split(/\B/u)` cuts the pair) | the same | refused under both |
| `exec` from inside a pair otherwise, the empty-iteration and capture-reset rules, `^` under `m` after `\r`, `\s`, `.`, `\w`, the `i` rule, GetSubstitution, `split` | the specification's | the same (the test file's section 1 and the proof pass under both) | follows the specification |

The kernel does not read modifiers or repeated names under 13.6, rather than read them:
- 13.6 is the first V8 that has them;
- the layer has neither;
- a refusal is exact on every text.

Reading them is future work, with its own proof under 13.6.

The test file asserts no V8 bug. It asserts:
- that the kernel refuses the bug shapes;
- the profile differences, through entries that take the version;
- that a pattern with an exact tier equals both engines;
- that a (pattern, text) the two engines answer differently belongs to a refused pattern.

What the running V8 does with a bug shape is printed, not asserted.

**Adding a V8 version:**
1. With a Node of that V8, run the proof against it as if listed:
   `CODEGRAPH_JSRE_PROVE_V8=1 npx vitest run __tests__/kernel-jsre.test.ts`, and
   `node scripts/jsre-sweep.mjs inventory --prove-v8 …` and `… fuzz --prove-v8 …`. The entries are
   given the version explicitly; the process's own is never changed.
2. Read every difference, and measure each row of the table above under it.
3. Add a profile with what differs (a new behaviour gets a field, followed by the kernel or
   refused), with its measurement here.
4. List it once the proof is clean on macOS, Linux and Windows.

Without the switch, a run under an unlisted V8 asserts the refusals and prints one line saying the
proof did not run for that V8.

**Whoever bumps the bundled Node:** if its `process.versions.v8` major.minor has no profile, the
layer refuses every pattern under it and resolution falls back to the reference. Prove it as
above before relying on the kernel there.

## The string operations (`jsstring.rs`)

The random counts under "Proven" are the full size (`CODEGRAPH_JSRE_PROOF=full`); the default
runs a quarter of each, with every argument class.

| Operation | How it is exact | Proven |
|---|---|---|
| `toLowerCase`, `toUpperCase` | the running Node's Unicode version's tables (see "Unicode versions"): every code point's full mapping, and `\p{Cased}` / `\p{Case_Ignorable}` for Final_Sigma (ICU's rule: skipping case-ignorable code points, a cased one before and none after). A text outside ASCII answers None ("not exact", the port defers) when the version is not held. Rust's own tables are not used: they follow the Rust release's Unicode. | every code point alone, every lone surrogate, 20,000 random contexts of sigma, all against the running Node |
| `<` and `sort()` | by code unit (`cmp_units`, `cmp_str`, `sort_strings`); Rust's `str` order is by code point and puts U+FF61 below U+1F600, JavaScript above | 2,000 random arrays |
| `localeCompare(…, 'en', { numeric: true })` | **not provided**: ICU's collation (multi-level weights, contractions, digit runs compared as numbers) has no exact form without ICU's tables. `wiringOrder` (`go-func-field-synthesizer.ts:255`) keeps its comparison in TypeScript or is ported with ICU | — |
| `split(string, limit)` | | 4,000 random texts and separators, six limits |
| `indexOf`, `lastIndexOf`, `includes`, `startsWith`, `endsWith` | positions by `ToIntegerOrInfinity`; `lastIndexOf`'s NaN is +∞ | 4,000 texts at 14 kinds of position (negative, fractional, infinite, NaN) |
| `slice`, `substring`, `substr` | negative from the end; `substring` swaps; NaN is 0 | 3,000 texts at 14 × 14 argument pairs |
| `charCodeAt`, `codePointAt` | | the same |
| `trim`, `trimStart`, `trimEnd`, `padStart` | `jstext::is_space` | 5,000 texts |
| `String(number)` | the shortest digits that read back (Rust's `{:e}`), then the one ECMAScript takes among them: the closest to the exact value, the even one on a tie (Rust writes `…837.3` for `1217190582095837.25`, V8 `…837.2`), laid out by Number::toString | 20,000 numbers, random bit patterns among them |
| `parseInt` | radix 10 correctly rounded (V8's Strtod); a power-of-two radix rounded once, to even; any other radix by V8's parts of digits whose multiplier stays within 32 bits | 5,000 strings × 9 radixes |
| `Number(string)` | StringToNumber's grammar, then a correctly rounded parse | the same strings and the edge spellings |
| `JSON.stringify(string)` | lone surrogates and control characters as `\uXXXX` | 10,000 texts |
| `JsMap`, `JsSet` | insertion order: setting a held key keeps its place, deleting and setting again moves it to the end | 3,000 random sequences of sets and deletes |

## Porting a pattern (the recipe)

1. Find the pattern in the inventory (`node scripts/jsre-inventory.mjs --list | grep <file>:<line>`):
   its tier and, if refused, why.
2. Write it as `jsre!("<source>", "<flags>")` (or `jsre_try!`, which answers None where the
   kernel has no exact tier: a `\p{…}` whose Unicode version is not held. The port then defers
   that call to the reference) with the source exactly as the reference writes it
   (a Rust raw string, `r"…"`, keeps the backslashes). Put the JavaScript literal in a comment
   beside it, so a review is a diff.
3. Keep the reference's operation: `exec` with the same `lastIndex` handling, `replace` with a
   template or a closure, `split`. Hold `lastIndex` where the reference keeps the RegExp. A
   module-level `g` or `y` RegExp shared between calls carries its `lastIndex` from one call to the
   next in the reference; port that state explicitly.
4. Make the text a `JsText` once and run every pattern on it; never convert per call. Offsets are
   UTF-16 units, as the reference's.
5. A pattern with no exact tier (`JsRegex::new` fails), or a tier-2 pattern on a per-reference or
   per-line path, gets a hand matcher in `hand.rs`. Add its source to `REGISTERED`. The generated
   proof and `hand_matchers_agree_with_regress` hold it to V8 and to tier 2.
6. A pattern built at run time: build the source string as the reference does and memoize
   `JsRegex::new` by source. A source that would hold a lone surrogate (a name passed through
   `escapeRegExp` that holds one) cannot be a Rust string at all: converting it turns the half
   into U+FFFD and gives another pattern. A port then defers that call to the reference. Test
   the input's units for a lone surrogate before building the source.
7. Run `npx vitest run __tests__/kernel-jsre.test.ts` (the proof of every inventoried pattern,
   your file's included), then `node scripts/jsre-sweep.mjs inventory --only <file>` with
   `--repos` on real projects of your languages.

## Speed

`node scripts/jsre-speed.mjs --counts <counts.json> --repos <projects…>` measures tier 1, tier 2
and V8 (one warm-up, then the median of 7) for the twenty patterns of the inventory that run
most. The ranking comes from `scripts/jsre-count-preload.cjs`, which counts every RegExp
execution by source and flags during an index run. Each pattern is measured in two shapes:

- `scan`: every match in about 1 MB of real files of the pattern's languages;
- `lines`: each line tested alone.

It also gives the large-text rows: `\w+` over 4 MB with non-ASCII characters throughout, and the
same text with one lone surrogate.

The ranking was taken from fifteen real projects of the layer's languages: 1,426 of the
inventory's patterns ran 12.6 million times. The most run are small patterns on short strings
(`/\s/`, `/[\w$]/`, `/^[A-Za-z_$][\w$]*$/`, `/([a-z])([A-Z])/g`), so the per-call cost of a
short text matters as much as a scan's.

A review build, on 4 MB of text that is not ASCII, measured tier 1 against V8 without the machine
to itself: `/\w+/g` 74 ms against 22, `/[^\s]+/g` 98 against 30, `/\s\w/g` 50 against 14.
Building the views and allocating per match are the likely costs.

**The table itself was not measured with this package.** The timing step needs the machine to
itself, and it was not available. What was measured without that condition: the Rust test
`many_matches_on_a_large_non_ascii_text` finds about 267,000 matches of `\w+` in a text of 4 MB
(as UTF-8) with non-ASCII characters on every line, within the unit-test run. Offsets convert through a table, never by a scan from the
start.

## Node's path (`jspath.rs`)

`src/resolution/` calls these functions of Node's `path` module (a census of `path.x` and
`path.posix.x` in every file that imports it): `join`, `resolve`, `relative`, `dirname`, `basename`
(with and without a suffix), `normalize`, `isAbsolute` and `sep`, bare and under `path.posix`.
`codegraph-kernel/src/jspath.rs` holds both flavours of each, written from Node v22.22.0's
`lib/path.js` statement for statement, on UTF-16 code units (`normalizeString`,
`isWindowsReservedName` and the root matching of `resolve`, `normalize` and `dirname` included).
Node v24.22.1's text of the same functions (the bundled runtime; read from the official image) differs
only in spelling: `posix.resolve` and `posix.normalize` test `path[0] === '/'` where 22 compares
char codes, on a string they have already found non-empty. Its `win32` functions are the same text.

**The two flavours.** `jspath::posix::x` is `path.posix.x` and `jspath::win32::x` is `path.win32.x`,
the same on every platform. A bare `path.x` in the reference is the platform's flavour:
`jspath::bare::x`, which runs `win32` when `PathEnv::is_windows` and `posix` otherwise. In the kernel
`is_windows` is `cfg!(windows)` (the kernel is built for the platform Node runs on); a test sets it to
run the other platform's branches. A port calls the module its reference line names, so a review
reads `bare::join` against `path.join` and `posix::join` against `path.posix.join`.

**What they read of the process.** `resolve` (and `relative`, through it) reads `process.cwd()` for a
relative argument, and `win32.resolve` reads `process.env['=X:']` for a drive with no root (on
Windows a name is matched in any case). `isWindows` is read by `win32.resolve` (its fast path for
the working directory turns `/` to `\` elsewhere) and by `posix.resolve` (its working directory on
Windows drops the drive). These cross as host values (`PathEnv::cwd`, `PathEnv::drive_cwd`; the
route's helpers `processCwd` and `driveCwd`), asked only by a call that needs them; a working
directory with a lone surrogate is held as units.

**Unicode.** `win32.relative` lower-cases both paths, `win32.resolve` two devices, and
`win32.normalize` and `win32.join` upper-case the part before a colon (`isWindowsReservedName`).
Outside ASCII these read the running Node's case tables (`jsstring`); with no tables for its version
the function answers `None` (not exact) and the caller defers. `posix` reads no Unicode data.

**Proven** (`scripts/jspath-proof.mjs`, Node 22.22.0 on macOS, the kernel told the process's own
working directory, platform and drive directories): every function of both flavours against
Node's, on every argument list over the alphabet `/`, `\`, `.`, `..`, `a`, `C:`, `c:`, `\\`, `//`,
`?`, the empty string, a space, `é`, a lone surrogate, `İ` (whose lower case is two units, which
sends `win32.relative` down its other branch) and `CON:` (a reserved name): a unary function every
string of up to five pieces (1,118,481), `join` and `resolve` every list of up to five arguments of
one piece (1,118,481), `relative` and `basename` with a suffix every pair of strings of up to three
pieces (19,088,161); then a million random calls a function (0 to 4 arguments of 0 to 8 pieces, among
them U+2028, NUL, a lone trail surrogate, an astral character, `ß`, `ﬁ`, `LPT1`, `COM¹`). Again
under a working directory whose name holds a space and `é` (size 4, 200,000 random calls). No
difference. The test file runs the enumeration at size 3 and 20,000 random calls a function.

What a Mac or Linux run cannot show: `process.env['=C:']` (such a name cannot be set there) and
`isWindows` true. The test file holds the port's Windows-only branches to written answers read off
Node's code (a drive's own directory matched in any case; the fast path), and the orchestrator's
Windows run holds them to Node.
