# COBOL kernel port — the bug-for-bug checklist

**Status: PORTED (Rust-port milestone 1, 2026-12-01), ROUTED BY DEFAULT and
reading trees with errors itself (2026-12-02)** — walker
`codegraph-kernel/src/cobol.rs`, at parity on every gate (§Results). Since
2026-12-02 `cobol` is on error-tree policy `All` (a file with a parse error is
parsed again as UTF-16, the reference's own tree, and read natively: no COBOL
file defers for a parse error; `docs/design/kernel-error-trees.md`, COBOL)
and in `DEFAULT_ROUTED`. §Routing below is the 2026-12-01 decision, kept for
its numbers. This doc stays the quirk reference for the walker.

Survey basis: every TS-side branch a COBOL file exercises, with file:line
anchors as of base **`0abcff93`** (main after the Objective-C port). Every
behaviour claim below was **probed against the real `dist/` extractor**
(`CODEGRAPH_KERNEL=0`, the shipped wasm): probe sources and outputs in the kit
(`D:\cgwork\rkport\cobol\probes\t1.cbl` … `t6crlf.cbl`, `*.out`;
`tools/probe.mjs` prints the preParsed text, the tree and the reference
result). Read WITH `docs/design/rust-kernel-migration-plan.md` (§0a recipe,
§5 gates) and the VB.NET checklist (route-B precedent; `terraform.rs` is the
walker skeleton: file node, hook, one cursor for the walk).
**Blocking findings: none.**

## Grammar provenance (verified, not assumed)

- Shipped wasm: `src/extraction/wasm/tree-sitter-cobol.wasm`, sha256
  `a72425462f3fffc827dee97498b613ddd2d3d56e20c1e3913a6538d7026d3155`
  (16,355,308 bytes; last changed by #2272, `f416357b`).
  `docs/grammars/tree-sitter-cobol.md`: yutaro-sakamoto/tree-sitter-cobol at
  `e99dbdc3d800d5fa2796476efd60af91f6b43d93` + `docs/grammars/tree-sitter-cobol.patch`
  (grammar.js + scanner.c), generated with tree-sitter-cli 0.24.5. There is no
  crate of the patched grammar: **route B**.
- **Fingerprint** (web-tree-sitter): ABI **14**, `stateCount` **9362**,
  `nodeTypeCount` **1178** (`SYMBOL_COUNT 1178 + ALIAS_COUNT 0`),
  `fieldCount` **112**, 7 external tokens (`EXTERNAL_TOKEN_COUNT 7`:
  `_WHITE_SPACES`, `_LINE_PREFIX_COMMENT`, `_LINE_SUFFIX_COMMENT`,
  `_LINE_COMMENT`, `comment_entry`, `_multiline_string`, `_exec_block`).
- Regenerated here: shallow fetch of `e99dbdc3`, `git apply` of the patch as
  the index holds it (LF; sha256 `1ac40715…`), the build record's
  `tree-sitter.json`, tree-sitter-cli **0.25.10** `generate --abi 14` (9 s):
  - `parser.c` sha256 `b36ffd31113eb1092e55f4997da493ad471680ad7cfb28825b20a98798df1776`,
    **39,534,142 bytes** (under the brief's 50 MB line, so vendored plainly,
    not gzipped).
  - `scanner.c` as the patch leaves it: sha256
    `04a7feb8eaee7381f14dde24fd45ee798ad79f2ecc0807328897bc17d7df311b` (LF);
    as vendored, with the two native-only edits below:
    `bb59d0e86f9dabf862495d8860cc29654e0ee28e5131878ad133dc950811f373`.
  - `cg_wctype.h` (new, generated, native only) sha256 `3e3b1083…`.
  - `tree_sitter/{alloc,array,parser}.h` sha256 `b29c1c9f…` / `5bdf6ed1…` /
    `180b893c…` (cli 0.25.10's, the same files VB.NET vendors).
  - LICENSE (MIT, upstream's) sha256 `d724405ce238a22c0d35769c5a36b386ad5958192efe8bbb304fb2896254575f`.
- **Identity proof — tables.** `tree-sitter build --wasm` (emsdk 4.0.4) on
  the regenerated sources does not reproduce the shipped bytes (it was built
  by 0.24.5 with another emscripten; 16,356,151 vs 16,355,308 bytes), so the
  proof is the tables (kit `tools/table-compare.cjs`, `grammar/table-compare.out`):
  ABI, state count, node kinds (name, named, visible), fields and supertypes
  identical, and **every nextState row (9,362 × 1,178) and every state's
  lookahead set identical**. The only fingerprint difference is metadata,
  which an ABI-14 language does not carry (reported as 0.0.0 by one build,
  null by the other). The rebuilt wasm also parses all 1,365 gate-repository
  files (after preParse) to trees identical to the shipped wasm's.
  `kernel-grammar-parity.test.ts` compares the native kind and field tables
  to the shipped wasm's id by id.
- **The native scanner differs from the wasm's in two ways, behaviour-neutral
  against the wasm** (`docs/grammars/tree-sitter-cobol.md`, "Native build"):
  1. `iswspace` / `towlower` / `towupper` answer from `cg_wctype.h`, tables
     taken from web-tree-sitter 0.25.10's own runtime (emscripten's musl):
     every code point 0–0x10FFFF passed through it (kit
     `tools/wasm-wctype.cjs`, `tools/gen-wctype.cjs`; 21 spaces, 1,364
     lowercase and 1,382 uppercase mappings). Without them the native parser
     tokenizes non-ASCII text differently: a build with the platform's
     functions put 13 of 168 probe files (kit `probes-nonascii/`,
     `tools/gen-nonascii.cjs`) at a parity difference (U+00A0, U+202F,
     U+2007, U+1680, U+180E and U+10020 between words are spaces to MSVC and
     not to musl; U+0164 before `ND-EXEC` lowercases to a byte `e` for musl
     and `d` for MSVC's C locale, so the EXEC block ends early on one side).
     With them: 0 differences, and the kernel defers exactly the files whose
     wasm tree has an error (`kit noshim-parity.log` against the clean run).
  2. `start_with_word`'s two variable-length arrays (MSVC: C2057) get a
     fixed bound of 9, the word count its one caller passes.
- **No wasm change.** No grammar bump, no `EXTRACTION_VERSION` bump.
- Build cost: the cc step for the 40 MB `parser.c` plus LTO; an incremental
  kernel build with it is about a minute here. The staged
  `codegraph-kernel.node` grows from 56 MB to 71 MB.

## Architecture decisions

1. **preParse stays TS-side — already hoisted, port NOTHING; it is NOT
   offset-preserving.** `cobolExtractor.preParse` (languages/cobol.ts:451)
   does two things. (a) A free-format file (the first line matching the
   division / PROGRAM-ID / level-number marker starts before column 8) is
   shifted right: `'CGWIDE '` before the first line, seven spaces before
   every other non-empty line (a CRLF line's lone `\r` counts as non-empty).
   Lines are kept; every column moves by 7. (b) `terminateSqlIncludes`
   (cobol.ts:72) writes a period after a single-line
   `EXEC SQL INCLUDE x END-EXEC`, into the space after it or appended at the
   end of the line. The reference parses the preParsed text and reads
   everything from it: `TreeSitterExtractor` assigns `this.source =
   preParsed` (tree-sitter.ts:1172–1177), so node and reference columns are
   those of the shifted text (a free-format paragraph at column 0 of the
   file is `startColumn: 7`), signatures are its text, and the file node's
   `endLine` counts its lines (the same count as the file's). The kernel is
   handed exactly that text by the route-point hoist (`preParsedSource`,
   kernel/index.ts:205, before both `tryKernelExtract` and
   `tryKernelExtractRaw`), and a deferred file reuses it on the wasm side
   (`takeDeferredPreParse`, tree-sitter.ts:11011), so both arms parse and
   report identical bytes. `sourceAsWritten` is read only for
   `signatureAsWritten` / re-export statements, neither of which COBOL has.
   Pinned by `kernel-cobol-parity.test.ts` (the free-format fixture, its
   columns asserted) and measured on the gate repositories: preParse shifts
   236 of 268 CobolCraft files, all 118 beg-cobol files and 191 of 829
   proleap files, and terminates the SQL include in 3 of CardDemo's 106.
2. **No framework `extract()` hook** for COBOL (the CICS resolver,
   resolution/frameworks/cics.ts, has `detect`/`resolve` only), so every
   routed COBOL file rides the raw buffers-to-store transport.
3. **One walker module** `cobol.rs`, terraform.rs's skeleton: the file node,
   the hook, plain recursion over named children with ONE cursor for the
   whole walk, a scratch cursor (in a `RefCell`, borrowed only by helpers that
   collect nodes and never call back into the walk) for child scans, one
   cursor per procedure division for collectRefs' recursion, and one reused
   node buffer for write targets and PERFORM labels. No `parent()`, no
   sibling lookups; `child_by_field_name` only on statement nodes (a few
   children each).
4. **derefSameFileValue is indexed, not scanned.** The reference scans
   `ctx.nodes` (every node so far) for each EXEC block that names its target
   through a data item. The walker keeps, per upper-cased name (Rust
   `to_uppercase`, JS's full mapping), the VALUE literal of the FIRST
   variable / field / constant created with it; the first match in emission
   order is the first one indexed, and the index holds only nodes created
   before the block, as the scan does. `groupEnd` and `regionEnd` are ported
   as written: a scan from a header stops at the next header, and one from a
   data item at the next item of its level or above (88s skipped), so each
   entry is covered a bounded number of times (two-digit level numbers: a
   chain of nested groups is under 100 deep).
5. **A deferring parse stops early when it can.** A quarter to a half of real
   COBOL files have parse errors, so the walker parses with
   `parse_budget::parse_unless_in_error` (as objc.rs does): the parse ends
   once tree-sitter reports every version in error. COBOL's recovery usually
   keeps a version outside the error, so most deferring files still parse to
   the end (§Routing). (Since 2026-12-02 the walker takes `tree::parse` on
   policy `All`: the same early-stopping UTF-8 parse, then a UTF-16 parse of a
   file with an error, which it reads instead of deferring.)
6. **Regexes.** The reference's four patterns are non-unicode JS regexes
   with `i`: case folds ASCII only, `\b` is ASCII, `\s` is JS whitespace.
   Ported with explicit `[Xx]` classes (the regex crate's `(?i)` folds U+212A
   into `k` and U+017F into `s`), `(?-u:\b)`, `util::JS_SPACE_CLASS` and
   `(?s:.)` for `[\s\S]`; the regex crate's leftmost-first semantics give the
   reference's captures, lazy quantifiers included. `SPECIAL_REGISTER_RE`,
   `/^FILLER$/i` and the TRANSID shape test are plain functions.

## Extractor config (languages/cobol.ts — 527 lines)

Every type list is empty (`functionTypes` … `callTypes`, `variableTypes`);
no `packageTypes`, `resolveBody`, `getSignature`, `extractModifiers` or
docstring hook. Everything is the `visitNode` hook (cobol.ts:486), which runs
first in `dispatchNode` (tree-sitter.ts:1756) for every node:

| Node | Hook | Behaviour |
|---|---|---|
| `program_definition` | 488 | `module` node named by programName (425: identification_division > program_name, JS `trim`, one quote off each end, one trailing `.` off; none or empty → no module), pushed; every named child visited through dispatch; popped |
| `procedure_division` | 498 | walkProcedureChildren(namedChildren, the division's endLine) |
| `working_storage_section`, `record_description_list` | 502 | walkDataEntries(namedChildren) — LINKAGE / LOCAL-STORAGE / FD records reach their `record_description_list` through the generic walk |
| `copybook_fragment` | 507 | a child is a `record_description_list` → every named child visited through dispatch; else walkProcedureChildren(children, the fragment's endLine) with the file as scope |
| `copy_statement` | 517 | handleCopy (104) |
| `exec_statement` | 520 | handleExec(node, stack top) |
| anything else | — | the ladder (dispatchNode 1770–2221) is dead for COBOL: all type lists are empty and no COBOL kind is among the kinds it names outside them (assignment_expression, function_signature, export_statement, impl_item, INSTANTIATION_KINDS 438, … — checked against the 1,178 kinds), every language branch is gated off; then every named child is visited |

- **handleCopy** (104): `book` field, JS `trim`, one quote off each end;
  empty → nothing. `import` node at the statement, signature collapse(the
  statement); one `imports` ref from the STACK TOP at the statement. A COPY
  is an extra (`grammar.json` extras): it can sit anywhere.
- **handleExec** (144): the block's text. LINK/XCTL … PROGRAM(lit | name):
  the literal, or derefSameFileValue(name); truthy → `calls` ref at the
  block. RETURN/START … TRANSID(lit{1,4} | name): the literal or the
  dereferenced value, kept only if it is 1–4 of `[A-Za-z0-9$#@]`, as
  `cics-transid:` + ASCII upper case. SQL … INCLUDE member: `import` node
  (contained by the stack top), signature collapse(text), `imports` ref from
  `fromNodeId ?? stack top`.
- **derefSameFileValue** (125): see decision 4. VALUE_LITERAL_RE on the
  node's signature (empty signature → nothing).
- **walkDataEntries** (177): items for `data_description` entries only (first
  `level_number`, first `entry_name`; `parseInt(text, 10)`, NaN → 1; name JS
  `trim`). COPY → handleCopy, EXEC → handleExec(stack top), in place. A
  non-88 item closes open items of its level or deeper (01/66/77: all); a
  FILLER (ASCII case-insensitive) or nameless item stops there. Kind:
  88 → `constant` (endLine its own), else `variable` with nothing open,
  `field` inside a group (endLine groupEnd: the last entry before the next
  non-88 item of its level or above, or a 01/66/77). Signature collapse(entry
  text). Non-88 items are pushed. Everything still open is popped at the end.
- **walkProcedureChildren** (376): headers make `function` nodes named
  headerName (366: JS `trim`, one trailing `.`, JS `trim`, first
  whitespace-separated token), extent to the line before the next header
  (`max(header row, own line)`, 0-based row = 1-based previous line; the
  division's / fragment's endLine for the last). A section closes the open
  section, gets signature `SECTION` and is pushed; a paragraph is never
  pushed. Every other child → collectRefs from the open paragraph / section,
  or the scope that was open when the walk began.
- **collectRefs** (302): MOVE → writes of `dst`; ADD → `to`, `giving`;
  COMPUTE → `left`; SUBTRACT → `giving` if any child has that field, else
  `from`; PERFORM → `calls` ref per `label` named child of the `procedure`
  field (A THRU B: both); CALL → `x` field of type `string` only, one quote
  off each end, then JS `trim`; GO TO → the FIRST `to` field child; EXEC →
  handleExec(from); COPY → handleCopy (stack top!); anything else → named
  children. emitWriteRefs (280): per field, per child in that field (named or
  not), the first `WORD` of a pre-order walk over named children,
  JS-trimmed, special registers skipped (259), `references` ref at the WORD.
- **addRef** (86): no source node or empty name → nothing; `column` is the
  UTF-16 column.

## tree-sitter.ts around the hook (anchors as of `0abcff93`)

- File node (1193): `file:<path>`, basename, QN = path, `endLine =
  source.split('\n').length` of the preParsed text, `isExported: false`; no
  `getBodyDocstring`. extractFilePackage: no packageTypes → nothing.
- createNode (2235): skip empty names; id from NodeIdAllocator (`:col16`
  suffix on a later same-key node at another column); QN = the stack's
  non-file node names joined `::` (2394; no namespace prefix / object-path
  owner); start/end from the node; the hook's `extra` (`endLine`,
  `signature`) overrides; contains edge from the stack top. No resolveBody
  (endLine extension dead), no extractModifiers. captureValueRefScope (1472)
  collects COBOL variables/constants but flushValueRefs returns at once:
  COBOL is not in VALUE_REF_LANGS (964).
- End of file: no FN_REF_SPECS entry (no fn-ref capture or flush),
  flushPascalReads holds nothing, commonJsRequireRefs is language-gated
  (commonjs-requires.ts). The "parse produced no symbols" warning needs a tree
  with errors, which the kernel never extracts.

## Quirk list (all PRESERVED — follow-ups belong on both sides)

1. Paragraphs are never scopes: a COPY inside a paragraph is contained by,
   and its `imports` ref comes from, the section or the program (t1:
   `PROCBOOK` from the module); an EXEC SQL INCLUDE's node is contained by the
   section / program while its ref comes from the paragraph.
2. COPY and EXEC SQL INCLUDE between data entries hang off the last open data
   item (`TORT1::WS-TABLE::WS-ITEM::CPYBOOK1`), refs from it.
3. An EXEC target through a data item reads the FIRST data item of that name
   in the file so far, VALUE or not (t2: `EARLY01`, not the later `SECOND01`;
   a first item without VALUE gives no ref even if a later one has one).
4. A TRANSID from a data item longer than four characters or with a `-` is
   dropped; a TRANSID literal is upper-cased (`'abc'` → `cics-transid:ABC`);
   PROGRAM literals keep their case (`'lower1'`).
5. `GO TO A B DEPENDING ON X` records only `A`.
6. Statements before the first header, and every statement in DECLARATIVES
   (whose nested headers mint nothing), go to the program (the file in a
   procedure copybook).
7. A write target is its first WORD (`WS-B1 OF WS-B` → `WS-B1`); a subscript
   or reference modification is its own `dst` child and gives nothing;
   special registers (`RETURN-CODE`, `EIB…`, `DFH…`, `LENGTH`, …) are
   skipped by name.
8. A COPY written inside a MOVE / ADD / SUBTRACT / COMPUTE / PERFORM / CALL /
   GO TO statement, or inside a data entry, is never seen.
9. Signatures are whitespace-collapsed and cut to 119 UTF-16 units + `…` past
   120 with a bare `.slice`: a cut inside a surrogate pair leaves a lone high
   surrogate, which SQLite stores as U+FFFD; the kernel emits U+FFFD
   (`cobol-surrogate-cut.cbl`).
10. `EXEC SQL INCLUDE ÜBER` mints nothing: the member pattern is ASCII.
11. preParse (TS-side, unchanged): a free-format file's positions are those
    of the shifted text, 7 columns right of the file. (On a CRLF file
    `terminateSqlIncludes` never matched, `([ \t]|$)` meeting the `\r`, so a
    period-less single-line SQL include stayed a parse error there: CardDemo
    as CRLF had 2 erroring files where LF has 1. Fixed since, on both sides:
    `([ \t]|\r?$)`.)

## Error incidence on the gate repos (wasm, after preParse)

| Repo | sha | COBOL files | with errors | free-format (shifted) |
|---|---|---|---|---|
| cicsdev/cics-genapp | `f6f3f4b2` | 44 (all CRLF) | 11 (25.0%) | 0 |
| aws-samples/aws-mainframe-modernization-carddemo | `59cc6c2f` | 106 | 1 (0.9%) | 0 |
| meyfa/CobolCraft | `e8c420df` | 268 | 67 (25.0%) | 236 |
| Apress/beg-cobol-for-programmers | `3d2656fa` | 118 | 67 (56.8%) | 118 |
| uwol/proleap-cobol-parser (NIST + dialect test corpus) | `d1bfe75b` | 829 | 388 (46.8%) | 191 |

Kit `incidence.out` (`tools/incidence.mjs`). These are the deferral rates the
sweeps should show; they need `--max-deferral 0.7`. 28 of CobolCraft's 67
are its code-generation templates (`*.tpl.cob`, placeholders that are not
COBOL until filled), the rest GnuCOBOL syntax the grammar lacks; beg-cobol's
are free-format constructs it lacks; proleap's are its dialect and
preprocessor test inputs plus NIST programs.

## Reference findings worth a follow-up (neither side changed)

- The CRLF gap in `terminateSqlIncludes` (quirk 11): fixed since.
- Upstream scanner: `start_with_word` reads its keyword pointers past their
  terminators once a keyword has stopped matching (a few bytes past a string
  literal, bounded by the longest keyword, values unused) and spells one
  keyword `installlation`; both upstream, preserved.
- The quirk list above (paragraph scopes, first-match dereference, COPY
  inside statements unseen).

## Routing (2026-12-01; superseded 2026-12-02)

Superseded: the kernel now extracts trees with errors itself, the first of
the two changes named at the end of this section, and `cobol` is in
`DEFAULT_ROUTED` by the maintainer's decision (the native engine is the
default); the measurement after it is in `src/extraction/kernel/index.ts` and
`docs/design/kernel-error-trees.md` (COBOL). The rest of this section is the
decision as it was.

The walker lands, at parity, and `cobol` is **not** in `DEFAULT_ROUTED`
(`src/extraction/kernel/index.ts`): a default index extracts COBOL on the
wasm path, as before the port. `CODEGRAPH_KERNEL_LANGS=cobol` (or `all`)
routes it, and `scripts/kernel-parity.mjs` routes everything itself.

Why (the routing rule: no slower than the reference on every repository
measured): extraction as the parse worker runs it (`tryKernelExtractRaw`,
else `extractFromSource`; median of 5 interleaved rounds, kit
`tools/speed-worker.mjs`, `speed-worker-1.log`):

| Repo | files | defer | kernel | reference | ratio |
|---|---|---|---|---|---|
| CardDemo | 106 | 0.9% | 244 ms | 892 ms | 3.66× |
| CobolCraft | 268 | 25% | 343 ms | 649 ms | 1.89× |
| proleap (NIST + dialects) | 829 | 47% | 9,081 ms | 12,732 ms | 1.40× |
| cics-genapp | 44 | 25% | 120 ms | 139 ms | 1.16× |
| **beg-cobol** | 118 | 57% | **135 ms** | **129 ms** | **0.95×** |

Every file that does not defer is two to five times faster natively (kit
`tools/speed-breakdown.mjs`: beg-cobol's clean files 18 vs 39 ms, CobolCraft's
157 vs 507 ms). A deferring file pays a native parse before the wasm one, and
COBOL's error recovery nearly always keeps a version outside the error, so
the early stop (decision 5) rarely fires and the native parse runs to the end
(beg-cobol: errors on lines 6–15, native 29 ms against 86 ms of wasm parse
for its 67 deferring files; kit `tools/defer-cost.mjs`). On beg-cobol, whose
files are small and mostly defer, that costs more than the walk saves.

What would change it: the kernel extracting trees with errors itself (then
nothing is parsed twice), or a cheaper way to know a COBOL parse will hold an
error. Either one, then the measurement above again, then `cobol` joins
`DEFAULT_ROUTED`. `kernel-cobol-parity.test.ts` pins both sides of the
decision (not routed in a clean environment; routed by name to the same
result) and routes COBOL by name in every case; `kernel-deep-nesting.test.ts`
lists it in `OPT_IN`.

## Results (gates on the final tree)

- **Build:** `npm run build` clean; `bash scripts/build-kernel.sh` clean (the
  3 warnings are pre-existing, go.rs/rustlang.rs). `cargo clippy --release`:
  nothing in cobol.rs (one `map_entry` fixed); the 33 findings it still
  reports are in other modules.
- **Kernel suites:** `CODEGRAPH_KERNEL_EXPECT=1 npx vitest run
  __tests__/kernel-*.test.ts` — 28 files, 475 tests, all green (base: 27 /
  446), incl. the new kernel-cobol-parity suite (28 tests: five fixtures LF
  and CRLF, the free-format columns, three micros LF and CRLF, eight scanner
  character-class cases, the surrogate cut against node:sqlite, the routing
  pin, the defer pin), the grammar-parity row and cobol in the deep-nesting
  guard (`OPT_IN`).
- **Parity sweeps** (`scripts/kernel-parity.mjs --lang cobol --max-deferral
  0.7`), full objects in emission order, **0 diffs**:

  | Repo | compared | diffs | deferred |
  |---|---|---|---|
  | cics-genapp | 33/44 | 0 | 11 (25.0%) |
  | CardDemo | 105/106 | 0 | 1 (0.9%) |
  | CobolCraft | 201/268 | 0 | 67 (25.0%) |
  | beg-cobol | 51/118 | 0 | 67 (56.8%) |
  | proleap-cobol-parser | 441/829 | 0 | 388 (46.8%) |
  | cics-genapp as LF | 33/44 | 0 | 11 |
  | CardDemo as CRLF | 104/106 | 0 | 2 |
  | non-ASCII probes | 114/168 | 0 | 54 |

  Every deferral count equals the wasm's own parse-error count for those
  files (§Error incidence): the walker defers exactly the erroring trees.
  A crash and hang fuzz of the native call (orchestrator `kernel-fuzz.cjs`,
  2,709 cut, damaged and synthetic inputs from the preParsed corpus, and as
  many from the raw files): no crash, no timeout, nothing but results and
  `defer:`.
- **Full-index dumps** (`codegraph init -y` per arm, private HOME,
  `CODEGRAPH_DIR` per arm, kernel arm `CODEGRAPH_KERNEL_LANGS=all`, every CLI
  step exit 0): byte-identical on cics-genapp (4,771 lines), CardDemo
  (27,650), CobolCraft (21,285), beg-cobol (3,886) and proleap-cobol-parser
  (405,401; the whole repository, its Java included). `compare-graphs.mjs`
  base `dist` (0abcff93) against this branch's over the five repositories +
  `__tests__/fixtures`: 6 the same, 0 differ, by default, with
  `CODEGRAPH_KERNEL=0` and with `CODEGRAPH_KERNEL_LANGS=all`.
- **Large files** (`other-languages.mjs`, whole index, kernel arm with
  `CODEGRAPH_KERNEL_LANGS=cobol` / reference, median of 3 interleaved, s, at
  0.3 · 1.2 · 3.9 MB): `cobol/paragraphs` 1.1 / 1.2 · 2.8 / 3.4 · 6.3 / 7.9;
  `cobol/data` 0.6 / 0.9 · 1.1 / 2.4 · 3.0 / 7.0; `cobol/comments` 0.4 / 0.5 ·
  0.6 / 0.6 · 1.2 / 1.1. Extraction alone (median of 5, ms): paragraphs 74 /
  180 · 340 / 717 · 1,167 / 2,320; data 67 / 343 · 291 / 1,388 · 902 /
  4,536; comments 35 / 38 · 159 / 127 · 624 / 460. Four times the size costs
  about four times the time on both arms. The comments case is the parser,
  not the walk (three nodes): the native parse of 3.9 MB of comment lines,
  one scanner advance per character, costs a little more than the wasm one
  here, the known pattern for scanner-heavy grammars on this machine.
- **Speed:** §Routing (proleap, the large repository: 9,081 vs 12,732 ms of
  extraction, median of 5 interleaved).
- **Regression gate** (`scripts/regression/gate.mjs dist`, through the
  Windows wrapper, `-Full`): PASS, 172 projects, 171 growth cases (GRAPH,
  SPEED, GROWTH, ANSWERS), `expected.json` unchanged. Its three COBOL
  projects with COBOL routed (`CODEGRAPH_KERNEL_LANGS=cobol --only cobol`):
  PASS, the kept graph hashes.
- **Full suite** (`CODEGRAPH_KERNEL_EXPECT=1 npx vitest run
  --maxWorkers=4`): 1,019 files passed, 5 skipped; 13,138 tests passed, 2
  expected failures, 161 skipped, 0 failed, no reruns.
