# Erlang kernel port (milestone 1 of the Rust port) — the bug-for-bug checklist

**Status: SURVEY COMPLETE (2026-11-30); walker and gates below.** Survey basis:
every TS-side branch an Erlang file (`.erl`, `.hrl`, `.escript`, and the OTP
resource files `*.app` / `*.app.src`) exercises, with file:line anchors as of
**`1dd70eb2`** (clean main, release 1.6.7). Every grammar-shape claim was
probed against the production vendored wasm
(`src/extraction/wasm/tree-sitter-erlang.wasm`), and every extraction-behavior
claim was pinned against the real `dist/` extractor (`extract-*.txt`
ground-truth dumps, kit `D:\cgwork\rkport\erlang\probe\`), not derived from
code reading alone. Read WITH `docs/design/rust-kernel-migration-plan.md`
(§0a recipe, §2 boundary, §4 tracker row "erlang", §5 gates) and the format
precedent `r-kernel-port-checklist.md` (a language that works through the
visitNode hook).

**Blocking findings: none.** Three structural facts shape everything:

1. **Erlang is a hook language with a thin shared surface.** Every
   symbol-bearing form goes through `erlangExtractor.visitNode`
   (`languages/erlang.ts:376-409`); the generic dispatch ladder only ever
   reaches `importTypes` (`extractImport`) and `callTypes` (`extractCall`'s
   erlang branch). Bodies are walked by `visitFunctionBody`, which for Erlang
   reduces to "`extractCall` on every callTypes node, pre-order, children
   always recursed".
2. **Erlang is in none of the cross-cutting language sets**: not in
   `VALUE_REF_LANGS` (tree-sitter.ts:964), `STATIC_MEMBER_LANGS` (:411),
   `TYPE_ANNOTATION_LANGUAGES` (:9084), `FN_REF_SPECS` (function-ref.ts:410 —
   no `erlang` key), `COMMONJS_LANGUAGES` (commonjs-requires.ts:25). Value
   refs, static-member reads, type-annotation refs, function-as-value capture
   and CommonJS requires are all dead and stay dead.
3. **Grammar prep is a crate pin with zero grammar change** (r precedent): the
   shipped wasm is WhatsApp/tree-sitter-erlang tag `0.19` and the crates.io
   `tree-sitter-erlang 0.19.0` tarball ships both generated artifacts
   sha-identical to that tag.

Error incidence on the gate repos is 0% / 0% / 0.51% (§Error incidence).

## Grammar prep (crate pin — NO grammar change, NO wasm change)

Routing: `.erl`, `.hrl`, `.escript` → `erlang` via EXTENSION_MAP
(grammars.ts:160-165); `*.app` / `*.app.src` via `isErlangAppFile`
(grammars.ts:319, `/\.app(?:\.src)?$/i`), checked first in both
`isSourceFile` (:253) and `detectLanguage` (:611). erlang is already in
`VENDORED_WASM_LANGS` (grammars.ts:403).

- **Provenance (verified):** the npm package `tree-sitter-erlang` is
  hijacked (#1165) and was not touched. The wasm was added by #1165
  (`65117222`, 2026-07-03, "Vendored WhatsApp/tree-sitter-erlang 0.19 (the
  ELP grammar, ABI 14)"). Fingerprint of the shipped wasm (sha256
  `dbab33f03e07b89f4385fcdd48d87d86ba35c82a0a426788d55b8c25410bc491`):
  ABI 14, 1,567 parse states, 358 node kinds (0 aliases), 53 fields. The
  GitHub tag `0.19` is commit `836aa2b6c3af2c7cef3f84049b0ed6d44485a870`
  ("bump version to 0.19.0", 2026-06-04); its `src/parser.c` defines exactly
  `LANGUAGE_VERSION 14`, `STATE_COUNT 1567`, `SYMBOL_COUNT 358`,
  `ALIAS_COUNT 0`, `FIELD_COUNT 53`.
- **crates.io `tree-sitter-erlang` 0.19.0** (owners: `meta-cratesio-bot` and
  the `github:meta` publish team; published by alanz; its
  `.cargo_vcs_info.json` names sha1 `836aa2b6…`), tarball sha256
  `a5c42fa011acaeb36d0be0f3ebc87d7a4009cd92a6969cbc63320bcfd989df69`, ships
  the generated artifacts sha-identical to the tag's git blobs:
  - `src/parser.c` `c8c83443d536875c2f28f12ae4f0242f477cac82115073f4d9506c2bb188dbcc`
  - `src/scanner.c` `bcb05457c981783245db637ec98a0b47f18e0acfe939efdd69a9da3e26f1b8a6`
  - `src/tree_sitter/parser.h` `f1d32ece…3651`, `array.h` `fa65921a…e8ef`,
    `alloc.h` `fb58f4ab…df1a`, `grammar.js` `a27969ad…4bf3` (all = tag).
- **Crate usability (kotlin-lesson check): USABLE.** `[dependencies]` is
  `tree-sitter-language ^0.1.0` only (`tree-sitter ^0.23` is a dev-dep, `cc`
  a build-dep), so no pin conflict with the kernel's tree-sitter 0.25. Its
  build.rs compiles parser.c + scanner.c with `std("c11")` and `-utf-8` on
  MSVC. Route: **`tree-sitter-erlang = "=0.19.0"`** in codegraph-kernel's
  Cargo.toml, `langs.rs` `"erlang" => tree_sitter_erlang::LANGUAGE`.
- `__tests__/kernel-grammar-parity.test.ts` `GRAMMAR_LANGUAGES += 'erlang'`:
  the id-by-id ABI/kind/field-table compare against the vendored wasm is the
  standing proof that crate and wasm are the same revision.
- Newer upstream releases (0.20, 0.21.0, 0.22.0 — crates.io max is 0.22.0)
  are a future grammar bump with their own gate, never part of this port.

## Architecture decisions

1. **No preParse, no POST_PASSES.** `erlangExtractor` has no `preParse`
   (languages/erlang.ts, whole file) → `preParsedSource`
   (kernel/index.ts:141) is identity; no `POST_PASSES` entry →
   `tryKernelExtractRaw` stays eligible (raw buffers-to-store transport).
2. **No framework resolver touches Erlang** (no `frameworks/*.ts` lists it),
   so the parse worker never forces the decoded path for it. The
   gen_server/behaviour synthesis (`callback-synthesizer.ts`
   `erlangBehaviourDispatchEdges`) reads the graph and raw source after
   extraction — not ported, only needs the same extraction result.
3. **One walker module, `codegraph-kernel/src/erlang.rs`**, registered in
   lib.rs and langs.rs; `has_error()` → `defer:` like every walker (until
   2026-12-02: since then a tree with an error is read natively, policy
   `All`, docs/design/kernel-error-trees.md). Two
   walks, matching the reference: `visit` (the hook-consulting
   `dispatchNode` walk — top-level forms and anything outside a function or
   macro body) and `visit_body` (`visitFunctionBody`'s walk — function
   clauses and `-define` replacements).
4. **Linear where the reference is quadratic (same output).** tree-sitter's
   `ts_node_parent` / `ts_node_prev_named_sibling` walk the parent's
   children from the first each time (tree-sitter 0.25.10 `node.c:190`), so
   the reference's `node.parent` in extractCall (tree-sitter.ts:6079) and the
   hook's `previousNamedSibling` loops (`precedingSpec`, `getPrecedingDocstring`)
   cost O(position) per call — quadratic over a file of many top-level forms.
   The walker passes each node's parent down the recursion and looks a
   top-level form's previous siblings up by index in the root's named
   children. The results are the same nodes, so the output is identical.
5. **REF_FLAG_FILE_PATH is NOT needed** — no Erlang ref carries `filePath`
   (hook refs pass only {fromNodeId, referenceName, referenceKind, line,
   column}: erlang.ts:268-274, 296-302).
6. **Each file's facts are computed fresh** — the walker for every call, the
   reference for every extraction (its per-file state belongs to one
   extraction since §Quirks Q1 was fixed), so the two agree on every read of
   a path, not only the first in a process.

## Extractor config (languages/erlang.ts — 410 lines)

`functionTypes=['fun_decl']`, `structTypes=['record_decl']`,
`typeAliasTypes=['type_alias','opaque']` — all three are claimed by the hook
first, so the ladder's extractFunction/Struct/TypeAlias never run.
`importTypes=['import_attribute','pp_include','pp_include_lib']`,
`callTypes=['call','internal_fun','external_fun','record_expr',
'record_update_expr','record_index_expr','record_field_expr',
'macro_call_expr']`, everything else empty. `packageTypes=['module_attribute']`
+ `extractPackage`, `extractImport` hook, `visitNode` hook. Absent hooks:
`preParse`, `resolveBody` (createNode's endLine extension :2259-2264 is dead),
`extractModifiers`, `getVisibility`, `isStatic`, `isAsync`, `isExported`,
`getBodyDocstring` (file node has no docstring), `extractBareCall`,
`extractMemberRead`, `getReceiverType`, `classifyClassNode`.

Helpers (transcribe exactly):
- `atomText` (:37): node text with ONE pair of surrounding `'` stripped
  (`/^'([\s\S]*)'$/` — needs two quotes; `''` → empty string).
- `collapseWs` (:41): JS `\s+` → `' '`, then JS `trim()`. JS whitespace is
  `[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]`
  — NOT Rust's `char::is_whitespace` (which adds U+0085 and drops U+FEFF).
- `namedArgCount` (tree-sitter-helpers.ts:209): named children minus
  `comment`s; 0 for a missing node.
- Signature cuts use raw `.slice(0, n)` (300 for spec/record, 200 for
  type/define/import) — UTF-16 units. Where the cut splits a surrogate
  pair the walker's `slice16` ends the slice with U+FFFD, which is what
  node:sqlite stores for the reference's lone high surrogate (§Quirks Q9).

## The visitNode hook — reproduction semantics

The hook runs first on **every node of the dispatch walk** (dispatchNode
:1756-1768) — the root, every top-level form, and everything recursed into
outside a function clause or a `-define` replacement (attribute arguments,
`-if`/`-elif` conditions, the top-level expressions of an `exprs` source
file). A `true` return runs `scanFnRefSubtree` (no-op, no fnRefSpec) and
stops; `false` falls to the ladder, where only `importTypes`
(extractImport, :2135) and `callTypes` (extractCall, :2173) match, children
recursed afterwards in both cases (no skipChildren).

| node | handler | emits |
|---|---|---|
| `fun_decl` | handleFunDecl (:134) | see §Functions |
| `record_decl` | handleRecordDecl (:186) | `struct` (name = atomText of `name`; doc = preceding comments; sig = collapse(text).slice(0,300)) + contains, then a `field` node per `record_field` named child (name field, atomText; no extras) under it. **Never descends**: a field default `= default_val()` and every field type are invisible; a record named by a macro (`-record(?R, …)`) is the struct `?R` and its macro mints no ref |
| `type_alias`, `opaque` | handleTypeAlias (:205) | `type_alias` named from `name`(type_name)→`name`; sig collapse(text).slice(0,200); NO docstring; never descends |
| `pp_define` | handlePpDefine (:216) | `constant`, name = RAW text of `lhs`→`name` (quotes kept: `'quoted mac'`); sig slice(0,200); then the `replacement` subtree walked by **visitFunctionBody** with the constant pushed — `-define(LOG(E), logger:info(E))` gives LOG `calls logger::info/1`; a replacement that is itself a callType (`?MODULE`, `foo()`) is handled as the walk's root |
| `behaviour_attribute` (`-behaviour`/`-behavior`) | handleBehaviour (:239) | `implements` ref from the stack top (the namespace when the file has `-module`, even when `-behaviour` comes first), name = atomText (NOT checked for empty), at the attribute's start |
| `spec`, `callback` | — | consumed, nothing (their `call` type nodes mint no refs) |
| `tuple` | handleAppResourceTuple (:267) | only when parent is `source_file` AND filePath matches `/\.app(?:\.src)?$/i` AND `namedChildren[0]` is an atom whose atomText is `application`; else `false` |
| anything else | — | `false` |

Not hooked, so walked generically (pinned): `module_attribute` (its macro
name → `references`), `export_attribute` (`f/?ARITY` → `references ARITY`),
`compile_options_attribute`, `wild_attribute` (`-wild(some_call(1))` →
`calls some_call/1` from the namespace), **`nominal`** (`-nominal m() ::
integer().` → `calls integer/0` — the type-position leak the hook guards
against for `-type`), `pp_if`/`pp_elif` conditions (`-elif(check(2))` →
`calls check/1`), `pp_ifdef`/`pp_else`/`pp_endif`/`pp_undef`, `export_type`,
`import_record`, `optional_callbacks`, `feature`, `file`, `deprecated`,
`ssr_definition`, `shebang`, `comment`.

### Functions (handleFunDecl :134-184)

The grammar emits one `fun_decl` per CLAUSE (`init(A) when … -> …;` and the
next `init(B) -> ….` are sibling forms).
- clauses = named children of type `function_clause`; none (a macro clause
  `?M(…) -> …`) → consumed, nothing, body unwalked.
- name = atomText of the first clause's `name`; empty (`'' (X) -> X.`) →
  consumed, nothing. The name may be a macro: `?MACRO_FUN(X) -> X.` is the
  function `?MACRO_FUN`, and its clause walk emits `references MACRO_FUN`
  from that function.
- arity = namedArgCount(first clause `args`).
- **Continuation**: same file, same name AND arity as the LAST function
  created (module state `lastFn*`, updated only when a function is created —
  any forms may sit between, an unnamed/macro fun_decl does not reset it):
  the existing node's `endLine` grows to this fun_decl's end row + 1 when
  larger (**endColumn keeps the first clause's**), the node is pushed, every
  clause walked, popped. No node, no edge.
- Otherwise: `precedingSpec` (:114) — previous named sibling skipping
  `comment`s; a `spec` whose `fun` atomText equals the name and whose
  `type_sig` children are none or include one with namedArgCount(args) ==
  arity. Node `function`, at the fun_decl:
  - `docstring` = getPrecedingDocstring(spec ?? fun_decl) (comments above
    the SPEC when there is one; `%+\s?` stripped per line),
  - `signature` = spec ? collapse(spec text).slice(0,300) : clauseHeader
    (collapse of the clause text up to its `body`, `undefined` when empty),
  - `isExported` = exports==='all' || has(`name/arity`) || has(`name`),
  - **qualifiedName gets `/arity` appended** (`t1::start/1`), name stays bare.
  Then pushed, each clause walked (name, args, guard and body — record
  patterns in args and guard calls attribute to it), popped.
- `moduleExports` (:71): root named children in order; a
  `compile_options_attribute` whose TEXT contains `export_all` → `'all'`
  and stop (**`nowarn_export_all` counts** — Q4); each `export_attribute`'s
  `fa` children add `name/arity` (arity = text of `arity`→`value`, a macro
  kept verbatim: `f/?ARITY`) or the bare name when no arity value.

### OTP resource files (handleAppResourceTuple :267-301)

Only top-level `{application, Name, Props}` tuples of an `.app`/`.app.src`
path. `props = namedChildren[2]` — **comments count**, so
`{application, % c\n app, […]}` reads the app atom as props → not a list →
consumed, nothing (Q6). For each `tuple` prop with ≥ 2 named children whose
first is an atom: `mod` + tuple value → `references` to the value's first
named child when an atom; `applications` / `included_applications` + list →
`imports` per atom element. Refs from the stack top (the file node — app
files have no `-module`), at the atom, atomText, empty names skipped. A
second application tuple in the same file is read too; a non-application
top-level expression is walked generically (`other_call(1).` → `calls
other_call/1` from the file). The same text under a `.erl` path is all
generic.

## extractImport (tree-sitter.ts:5435-5502, 5614) with the erlang hook (erlang.ts:359-374)

- `import_attribute`: `module` field → atomText → import node named so,
  sig = collapse(text).slice(0,200); no `module` → hook null → nothing.
- `pp_include` / `pp_include_lib`: FIRST `file` child (`-include("a"
  "b.hrl")` → `a`), text with one leading and one trailing `"` stripped; a
  macro file stays `?INC_FILE`; empty (`-include_lib("")`) → nothing.
  sig = JS-trimmed node text (not collapsed).
- Node then `imports` ref (from the stack top, at the attribute start) when
  the module name is non-empty; then the children walk (a macro file emits
  `references INC_FILE` after the import).

## extractCall — the erlang branch (tree-sitter.ts:6070-6244)

Common: from = stack top, line/col = the node's start (UTF-16).
- **`call`**: callee = `expr`; module = parent's `module` when the PARENT is
  `remote`, else (callee is `remote`) the callee's `module` with callee :=
  its `fun`. Only an atom callee emits. Module expr (remote_module's
  `module`): atom → `mod::fn`; `?MODULE` → bare `fn`; any other (`M:`, `?M:`,
  `(m):`, `{m,f}:`) → **silent return**. Ref `${callee}/${namedArgCount(args)}`.
  Pinned shapes: `m:f(X)(Y)` → only the inner `f/1` (bare — the module is on
  the outer call's parent); `(m:f)(X)`, `m:(f)(X)`, `F(X)`, `erlang:F(X)` →
  nothing; `m:f:g(X)` → `f::g/1`.
  - gen_server: module atom `gen_server` and fn `call`/`cast`/`send_request`
    → target = `args.namedChild(0)` (**a comment counts** — `call(% c\n
    ?SELF, x)` emits nothing, Q5) → atom (atomText, non-empty) | `?MODULE`
    → own module | a macro the file `-define`s as `?MODULE` → own module |
    a macro defined as a non-empty atom → that atom (one defined as `''`
    gives `''`, which the caller's `if (targetModule)` drops, as it drops
    every empty result: verification round 2, E-1; `torture_gs_empty.erl`);
    else nothing. Own module =
    `filePath.split('/').pop().replace(/\.erl$/, '')` — the FILE name, not
    the `-module` (`t2.erl` with `-module(?MODNAME)` → `t2`); `.hrl` keeps
    its extension; a Windows path with `\` keeps its directories (Q7).
    Second `calls` ref `${target}::handle_cast/2` (cast) or
    `::handle_call/3`, same position. Macro tables: root's `pp_define`
    forms in order, `Map.set` (last atom wins), self-set checked first.
  - MFA family (ERLANG_MFA_CALLS :106): key `mod:fn` for an atom module,
    bare `fn` otherwise (so `?MODULE:spawn(…)` qualifies). Scan
    `args.namedChildren` (**comments included**) for the first i with
    `[i+1]` an atom and `[i]` an atom or `?MODULE`; arity tail
    `/${namedArgCount([i+2])}` when `[i+2]` is a `list`; ref `f` (local) or
    `m::f`, at `[i+1]`'s position.
- **`internal_fun` / `external_fun`**: `fun` must be an atom; external's
  `module`→`name` must be an atom (`fun ?MODULE:h/1`, `fun M:f/1`, `fun
  m:F/1` → nothing); arity suffix = raw text of `arity`→`value`
  (`fun m:f/?AR` → `m::f/?AR`, and the walk adds `references AR`).
  `references` kind.
- **`macro_call_expr`** (every macro use, incl. those in `_name` positions
  — the grammar aliases `macro_call_none` to this kind): name text (quotes
  kept), skipped when in ERLANG_PREDEFINED_MACROS (:100); `calls` when the
  `args` field exists (`?LOG()` too), else `references`.
- **records** (`record_expr`/`_update_`/`_index_`/`_field_expr`): `name` is
  a `record_name` whose `name` is an atom → `references` atomText.
  `qualified_record_*` and `anon_record_*` (`#mod:r{}`, `#_{}`) are not
  callTypes → nothing.

## visitFunctionBody (tree-sitter.ts:8252-8577) for Erlang

Per node, in order: `maybeCaptureFnRefs` (no spec), the
object-owner/macro_invocation/include/php branches (no Erlang kinds), then
`callTypes` → extractCall; INSTANTIATION_KINDS / extractBareCall /
cpp / static-member / member-read / dart / annotation branches all gated off;
`functionTypes` (`fun_decl`) and `structTypes` (`record_decl`) are
unreachable inside a body (both are `_form`-only in the grammar — a
`-define` replacement holds `function_clause`s, never a `fun_decl`); then
every named child, in order. Anonymous funs, case/receive/try/maybe,
comprehensions, binaries are all just recursed.

## Node creation, IDs, qualified names, order

- File node (:1193-1209): `file:<path>`, basename, QN = path verbatim,
  endLine = `source.split('\n').length`, isExported false. No docstring.
- Namespace (extractFilePackage :2333): the FIRST `module_attribute` among
  the root's named children, named atomText(`name`) (a macro module is the
  namespace `?MODNAME`, its macro also emits `references MODNAME` during the
  walk); created before the walk, pushed for the whole file — every form,
  before or after `-module`, is under it.
- createNode (:2235): id = NodeIdAllocator (`kind:sha32` of
  `path:kind:name:line`, `:col` appended on a same-key collision at another
  column); QN = non-file stack names joined `::` + name; contains edge from
  the stack top. Function QN + `/arity`; nested names use node.name, so a
  record field is `mod::rec::field`.
- Emission order: one pre-order walk, node row then its contains edge, then
  the construct's refs in walk order. No end-of-file flush emits anything
  for Erlang.
- Extras: functions {docstring?, signature?, isExported}; struct
  {docstring?, signature}; type_alias/constant/import {signature}; field and
  namespace nothing. Nothing ever sets visibility, isStatic, isAsync,
  returnType, decorators.

## Docstrings

getPrecedingDocstring (tree-sitter-helpers.ts:256) default options, for
functions (anchored at the spec when there is one) and records only. The
`%` cleaner (:196) strips `%`, `%%`, `%%%` and one space per line; an
escript's `%%! -smp enable` becomes `! -smp enable` (pinned). The sibling
walk is index-based (Architecture 4).

The walker does NOT reuse the shared `docstring::clean_comment_markers`:
that one uses Rust's `trim()` and `\s`, which count U+0085 (NEL) as
whitespace and U+FEFF as none, the reverse of JS — so `%%<FEFF>lead` and
`%% text<NEL>` above a function gave a different docstring (found by the
verifier, §Quirks Q11). `erlang.rs` carries its own `clean_comment_markers`
with JS `trim()`/`\s` (`is_js_space`), and JS-trims the joined run. An
Erlang comment is `%[^\n]*` (grammar.js:1274), so after `trim()` it starts
with `%` and the cleaner's block-opener branches (`/*`, `--[`, `(*`, `{`)
cannot fire; its five line strips are ported, each tried at 0 and after
every JS line terminator (`\r`, U+2028, U+2029 can sit inside a comment).
Pinned by `torture_ws.erl` (and its CRLF variant).

The `^\s*\*\s?` strip is tried after every terminator of a run, and each
try's greedy `\s*` ends at the same run end: scanned again from each line
start, one comment holding n terminators cost n² (the reference's regex is
quadratic there too, and slower). `strip_star_at` remembers the end of the
last whitespace run it scanned and reuses it for any start inside that run,
which is one pass and gives the same matches (verification round 3). Pinned
by `torture_star.erl` (U+2028 / U+2029 runs, lone-CR and CRLF variants
derived in memory) and a 400,000-terminator timing test.

## CRLF & encoding

- CRLF probe (`t2crlf.erl` vs `t2.erl`): extraction identical — every
  signature is `collapseWs`'d (`\r` is whitespace) except the include's
  `trim()` of a one-line attribute, and comment nodes' trailing `\r` is
  trimmed by the cleaner.
- BOM: the tree starts at column 1 (UTF-16); module node L1:1 (pinned).
- Columns and slices UTF-16 (`'emoji😀'(X) -> io:format("😀😀",
  [after_emoji(X)])` pins `after_emoji` at C35).

## Quirks preserved (bugs to fix on both sides later, never in the port)

- **Q1 — module-level memos outlived the file. Fixed.** The export set
  and the last function made (for joining clauses) were module state keyed
  by filePath and survived across extractions. Re-extracting the same path in
  one process (a watch-mode re-sync of an edited file in the same worker,
  or a test that extracts one path twice) (a) reused the stale export set,
  so an edited `-export` did not change isExported, and (b) when the
  file's first function had the name/arity of its last one (any
  one-function module), treated it as a continuation of a node that no
  longer existed: no function node, its calls attributed to a dangling id.
  The cure: erlang.ts keeps that state in a WeakMap keyed on the extractor's
  own result array (`ctx.nodes`), which is new for every extraction, so the
  reference now gives every read of a path what the stateless kernel gives
  (pinned by `erlang-reextraction.test.ts`).
- Q2 — `-nominal` types are walked generically: their `call` type nodes
  mint `calls integer/0`-style refs (the leak `-type` is hooked to avoid).
- Q3 — record field defaults are never walked (`a = default_val()` mints no
  call).
- Q4 — `-compile(nowarn_export_all)` (any compile attribute whose text
  contains `export_all`) exports everything.
- Q5 — the gen_server target is `namedChild(0)`, so a leading comment in
  the argument list hides the target; the MFA scan also walks comments.
- Q6 — `props = namedChildren[2]` counts comments in an app tuple.
- Q7 — the gen_server "own module" is the file name, split on `/` only.
- Q8 — `m:f(X)(Y)` emits the inner call as the LOCAL `f/1`.
- Q9 — signature `.slice(0, n)` can leave half a surrogate pair (an astral
  character straddling unit 200/300 of a collapsed spec, record, type,
  opaque, define or import signature). The reference's string then ends in
  a lone high surrogate, which node:sqlite stores as U+FFFD (`EF BF BD`).
  The kernel's arena is UTF-8 and cannot carry a lone surrogate, so the
  walker ends the slice with U+FFFD: the stored database is byte-identical,
  and the decoded ExtractionResult differs in that one code unit only
  (U+FFFD against a lone U+D83D), which `kernel-parity.mjs` still reports.
  Closing that would need a wire change. Lua and R still call the shared
  `slice_utf16` directly, which stops one unit short and stores nothing
  for the half pair; the shared helper is the place to adopt the U+FFFD
  ending for every walker. The reference
  side's fix is to cut on a code point. Pinned by `torture_surrogate.erl`,
  compared as stored (lone surrogates mapped to U+FFFD) plus a real
  node:sqlite round trip.
- Q10 — an empty `-behaviour('')` emits an `implements` ref with an empty
  name.
- Q11 — not a reference quirk, a shared-kernel one: `docstring.rs` cleans
  comments with Rust whitespace semantics (U+0085 in, U+FEFF out), so every
  walker that uses it differs from the reference on a comment holding
  either character. The Erlang walker has its own JS-semantics cleaner
  (§Docstrings); the shared fix is to give `docstring.rs` JS `\s` and
  `trim()`.

## Error incidence & gate repos

Swept with the production wasm (`tools/error-sweep.cjs`, every
`.erl/.hrl/.escript/.app/.app.src` ≤ 1 MiB):

| Repo | sha | files | hasError | rate |
|---|---|---|---|---|
| ninenines/cowboy | `61ae38ce` | 193 | 0 | 0.00% |
| processone/ejabberd | `8dabd093` | 404 | 0 | 0.00% |
| emqx/emqx | `8a5be68b` | 2,528 | 13 | 0.51% |

These are the three repos Erlang support was first validated on (#1165).
emqx's 13 are both-arm parse errors (newer syntax the 0.19 grammar lacks);
the sweep's default `--max-deferral 0.1` holds. Any deferral on cowboy or
ejabberd is a walker-bug signal.

## Results (2026-11-30, Windows 11 x64)

The walker reached parity on its first build on every real repository. The
first verification round (five more repositories, about 76 adversarial
inputs, 200 truncated files) found two differences, both from shared kernel
conventions, both fixed in `erlang.rs` (Q9, Q11) and pinned by
`torture_surrogate.erl` and `torture_ws.erl`. The second round (four more
repositories, about 500 adversarial and random inputs aimed at the round-1
code) and the orchestrator's line-by-line review found one more: a
gen_server target macro defined as the empty atom (E-1, §extractCall),
fixed in `erlang.rs` and pinned by `torture_gs_empty.erl`. The third round
(five more repositories, about 300 adversarial inputs, a stricter
full-object harness) found no parity difference, and two rule gaps: the
docstring cleaner's `*` strip was quadratic in a run of line terminators
inside one comment (now linear, §Docstrings, `torture_star.erl`), and
Erlang was missing from `__tests__/kernel-deep-nesting.test.ts` (added). The
only difference left is Q9's lone surrogate in the decoded result; the
stored graph is identical.

- **Grammar:** crate `tree-sitter-erlang =0.19.0`; kernel-grammar-parity row
  `erlang` green (ABI 14, 358 kinds, 53 fields id-by-id). The shipped wasm is
  unchanged.
- **Fixtures:** `__tests__/kernel-erlang-parity.test.ts` — torture.erl (CRLF
  and BOM variants derived in memory), torture.app.src under `.app.src`,
  `.APP`, CRLF and `.erl` paths, an escript, a Windows-style path for the
  gen_server own module, UTF-16 columns, a defer pin, torture_ws.erl,
  torture_surrogate.erl, torture_gs_empty.erl (with a CRLF variant) and
  torture_star.erl (lone-CR and CRLF variants, a linear-time pin). Full
  objects, row order kept. Erlang is in `kernel-deep-nesting.test.ts` (a
  60,000-deep parenthesized body: the main thread keeps the wasm partial
  result with its parse_error, the 4 MiB worker defers, both exit cleanly).
  Kernel suites: 20 files, 356 tests green with
  `CODEGRAPH_KERNEL_EXPECT=1`; the existing Erlang suites (extraction,
  arity resolution, behaviour synthesizer, solidity/erlang call scope) green
  under routing.
- **Parity sweeps** (`kernel-parity.mjs --lang erlang`, default
  `--max-deferral 0.1`): cowboy 193/193, ejabberd 404/404, emqx 2,515/2,528
  — 0 diffs; deferrals 0 / 0 / 13 (0.51%), the 13 being exactly the files the
  wasm grammar itself reports `hasError` on (§Error incidence).
- **Full-index dumps** (kernel arm vs `CODEGRAPH_KERNEL=0`, every CLI step
  rc 0): cowboy 27,008 lines, ejabberd 93,473, emqx `apps/` subtree (3,010
  files) 453,793 — byte-identical. `compare-graphs.mjs` against the base
  build (`orch/main-arm`): cowboy, ejabberd, emqx-apps, the gate's
  `real/engine-v1.6.5` tree and `__tests__/fixtures` the same.
- **Large files** (`other-languages.mjs`, seconds at 0.3 / 1.2 / 3.9 MB,
  kernel vs reference, medians of three interleaved rounds): erlang/mixed
  1.2 / 2.8 / 6.1 vs 1.3 / 3.2 / 7.1; erlang/hex 0.4 / 0.4 / 0.5 vs
  0.4 / 0.4 / 0.6; erlang/comments 0.4 / 0.5 / 0.7 vs 0.4 / 0.5 / 1.0.
- **Speed** (emqx `apps/`, three interleaved rounds, medians): parse loop
  2,738 ms kernel vs 3,794 ms reference; whole `init` 13.3 s vs 14.4 s.
- **Regression gate** (`gate.mjs dist` through the orchestrator's wrapper,
  which puts Windows' own `tar` first and sets `core.autocrlf=false` for the
  gate's `git archive`; `expected.json` unchanged): PASS, 172 projects, 171
  growth cases — GRAPH, SPEED, GROWTH and ANSWERS.
- **Full suite** (`CODEGRAPH_KERNEL_EXPECT=1`, `--maxWorkers=4`) green on
  the final tree; numbers in the commit message.
- **clippy** (0.1.98): nothing in erlang.rs (the errors it reports are
  pre-existing lints in other walkers).
