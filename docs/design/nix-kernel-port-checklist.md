# Nix kernel port — the bug-for-bug checklist

**Status: SURVEY COMPLETE (2026-11-30); walker + gates below in §Results.**
Survey basis: every TS-side branch a `.nix` file exercises, with file:line
anchors as of **`1dd70eb2`** (HEAD at survey time, clean main). Every
grammar-shape claim was probed against the production vendored wasm
(`src/extraction/wasm/tree-sitter-nix.wasm`), and every extraction-behavior
claim was pinned against the real `dist/` extractor (`extract.cjs` ground-truth
dumps in the kit, see §Probe artifacts) — not derived from code reading alone.
Read WITH `docs/design/rust-kernel-migration-plan.md` (§0a recipe, §4 tracker
row "nix", §5 gates) and the format precedent `r-kernel-port-checklist.md`
(the other language that works entirely through the `visitNode` hook).

**Blocking findings: none.** Three structural facts shape everything:

1. **Nix has no declaration syntax the shared ladder knows.** `languages/nix.ts`
   (323 lines) sets EVERY type list empty — including `callTypes` (R at least
   had `['call']`) — and `nameField`/`bodyField`/`paramsField` to `''`. The
   whole extraction is the `visitNode` hook (nix.ts:189-322): bindings and
   `inherit`s into nodes, `apply_expression` chains into calls, static project
   paths into imports. The generic dispatch ladder, extractFunction/Class/
   Import/Variable, `extractCall`, `visitFunctionBody`, docstrings,
   decorators, inheritance, instantiation **never run**. The walker is: file
   node + a faithful transcription of the hook + pre-order recursion. Nothing
   else.
2. **Nix is in NONE of the cross-cutting language sets**: not in
   `VALUE_REF_LANGS` (tree-sitter.ts:964), not in `STATIC_MEMBER_LANGS`
   (:411), not in `TYPE_ANNOTATION_LANGUAGES` (:9084), no `FN_REF_SPECS` key
   (function-ref.ts:410), not in `COMMONJS_LANGUAGES` (commonjs-requires.ts:25),
   no kind in `INSTANTIATION_KINDS` (:438). Every one of those machineries is
   **dead** for nix and must stay dead.
3. **Grammar prep is route B (vendored C), regenerated exactly as the wasm
   was.** The shipped wasm is NOT upstream's checked-in parser.c (ABI 13): it
   was regenerated with tree-sitter-cli 0.25.10 (ABI 15). The kernel vendors
   that same regeneration; table identity is proven state-by-state (§Grammar
   prep). **No wasm change.**

Error incidence on the gate repos is **0.00%** — 0 of 49,956 `.nix` files in
nix-darwin + home-manager + nixpkgs have `hasError` (§Error incidence). Any
deferral on a nix sweep is a walker-bug signal.

## Grammar prep (route B — vendored C, no wasm change)

`nix` is in `VENDORED_WASM_LANGS` (grammars.ts:403), maps
`nix: 'tree-sitter-nix.wasm'` (grammars.ts:53), `.nix` → `nix` at
EXTENSION_MAP (grammars.ts:144). No content sniffing, no dialect, no preParse.

- **Provenance (grammars.ts:376-379, the wasm's only commit `7f325134`,
  #1190):** nix-community/tree-sitter-nix @ **`3d0173d903e630b6e14d17f1cf79488791379ded`**
  (MIT), `tree-sitter generate` + `build --wasm` with tree-sitter-cli 0.25.10,
  ABI 15, because upstream's checked-in `src/parser.c` is still ABI 13.
  Shipped wasm: 80,876 bytes, sha256
  `4acffa1c013df751193a21ce429777ca214c7d3a7e3665085b6df00dad8869f0`.
- **Fingerprint (probe `table-compare.out`):** ABI 15, **541 states**,
  108 node kinds, **22 fields** (alternative argument attr attrpath attrs
  binding body condition consequence default element ellipses environment
  expression formal formals function left name operator right universal),
  one supertype (`_expression`, 24 subtypes), 6 external tokens (the
  scanner: string/indented-string fragments, path start/fragment, dollar
  escapes).
- **Regeneration (this port):** the 3d0173d checkout's `grammar.js` +
  `tree-sitter.json` + its unmodified `src/scanner.c`, `tree-sitter generate`
  with the 0.25.10 CLI (`D:\cgwork\iss-163\T13-dart\tools\tscli`) —
  deterministic (two runs, same bytes):
  - `parser.c` `0f185844da0e8e033127ebaa625554994eab6ef5d1a9629dd41b579fb41a8792` (588,595 B — far under the 50 MB line)
  - `scanner.c` `45e12521e8be62ea47525417c64d9372fa34e9e12bff643c430b8b3607be9d56` (= upstream's, unmodified)
  - `tree_sitter/alloc.h` `b29c1c9fb7cc82f58c84b376df1297d6e2737a1d655fd356db0859e3c29c2fea`,
    `array.h` `5bdf6ed1a78e3409fd443e085ca967a64c188a5d082aaf7f819bccd53a471c94`,
    `parser.h` `180b893c8734778fd32f372dfbc27bd6ad1cd2221f26150b31256ff6716320d2`
  - `LICENSE` `c1b72e50266464ec5118d26200e17bf1f472d142e62ab637e1ffc23986657a78`
  (all LF, from a `core.autocrlf=false` checkout — an autocrlf checkout
  hashes the scanner and LICENSE differently; the generated parser.c is LF
  either way). Vendored at `codegraph-kernel/grammars/nix/`, compiled in
  `build.rs`.
- **Table identity with the shipped wasm (the proof):** the regenerated
  parser.c built to wasm (emsdk 4.0.4) is NOT byte-identical to the shipped
  one (81,069 vs 80,876 bytes — the toolchain difference the VB.NET rebuild
  also showed), so identity is proven behaviorally: node-kind table (names,
  named, visible), field table, supertypes and subtypes identical; **every
  `nextState(state, symbol)` for all 541 × 108 pairs identical; every state's
  lookahead set identical** (0/541 rows differ, `table-compare.out`); and
  full S-expression trees + `hasError` identical on **49,956 of 49,956**
  real files (nix-darwin 232, home-manager 3,980, nixpkgs 45,744 —
  `tree-compare-*.out`). The kernel compiles the SAME parser.c, and
  `kernel-grammar-parity` (`GRAMMAR_LANGUAGES += 'nix'`) asserts ABI + kind +
  field tables id-by-id at test time.
- **Metadata note:** the shipped wasm reports language metadata `0.0.0`
  through web-tree-sitter; the regenerated parser.c carries `0.3.0` (from
  tree-sitter.json). Metadata is not read by extraction on either arm and is
  not part of the parity test; noted, not chased.
- **crates.io checked and rejected:** `tree-sitter-nix` has 0.0.1, 0.0.2 and
  0.3.0 (2025-07-18). 0.3.0's `src/parser.c` (`2b1d7945…`) and
  `src/scanner.c` (`45e12521…`) ARE sha-identical to 3d0173d's checked-in
  sources — the right revision — but that parser.c is the **ABI 13**
  generation, not the ABI-15 regeneration the wasm was built from, and
  `kernel-grammar-parity` pins the ABI. No crate ships the regeneration.
  Route B.

## Architecture decisions

1. **No preParse, no POST_PASSES.** `nixExtractor` has no `preParse` →
   `preParsedSource` (kernel/index.ts) is identity; no `POST_PASSES` entry →
   `tryKernelExtractRaw` stays eligible (raw buffers-to-store transport).
2. **No framework resolver touches nix.** No `frameworks/*.ts` lists `nix`;
   the only nix consumers are resolution-side (import-resolver.ts:91-96
   `.nix` / `/default.nix` candidates, resolution/index.ts:2282-2288 the
   path-import and cross-language guards) and the `nixOptionEdges` synthesis
   pass (callback-synthesizer.ts:4876, :5447) — which reads stored
   `variable`/`function` node names after extraction. All stay TS-side; the
   walker only has to emit the same nodes/refs.
3. **One walker module** `codegraph-kernel/src/nix.rs`, structured like
   `rlang.rs`: file node, ONE `visit` implementing dispatchNode's hook-first
   rule, the hook transcription, pre-order recursion over named children.
4. **Tree ancestors are tracked, not asked for.** nix.ts calls `.parent`
   (isReturnedAttrsetMember walks to the root for EVERY binding and inherited
   name; the apply branch reads its parent). Native `Node::parent()` in
   tree-sitter 0.25 re-descends from the root through
   `ts_node_child_with_descendant`, scanning each ancestor's children — so a
   binding in a 15,000-binding attrset (nixpkgs' `all-packages.nix`) costs a
   scan of its siblings, the quadratic shape `large-file-performance.md`
   forbids. The walker keeps an explicit ancestor path (pushed on every
   descent, including the hook's level-skipping descents into a curried
   function's body) and walks THAT — identical answers, O(depth) per query.
5. **JS string semantics, ported:** `.trim()` uses JS's whitespace set
   (WhiteSpace + LineTerminator: includes U+FEFF, excludes U+0085 — Rust's
   `str::trim` is the reverse on both), and `isStaticProjectPath`'s `\s`
   is the same set. Signature slices are UTF-16 (`slice_utf16`,
   `init_signature`); columns UTF-16 (`col16`).
6. **A tree with an error is read, not deferred** (2026-12-02): policy `All`
   in `tree::policy_for` hands the walker the UTF-16 tree, the reference's
   own, and the walker adds the reference's parse warning when no symbol
   survived (docs/design/kernel-error-trees.md, Nix's section). No Nix file
   defers for a parse error, so any deferral is a signal.
7. **REF_FLAG_FILE_PATH is NOT needed** — the hook's refs carry only
   {fromNodeId, referenceName, referenceKind, line, column} (nix.ts:163-169,
   :292-298). Verified in every ground-truth dump.

## Extractor config (languages/nix.ts:174-188)

All ten type lists `[]`; `nameField`/`bodyField`/`paramsField` `''`. Hooks
ABSENT: `preParse`, `resolveName`, `resolveBody`, `classify*`,
`getVisibility`, `isStatic`, `isAsync`, `isConst`, `isExported`,
`extractModifiers`, `extractImport`, `extractPackage`/`packageTypes`,
`getReceiverType`, `getBodyDocstring`, `isAmbientFunction`, everything else.
Consequences: no docstring, visibility, isStatic, isAsync, returnType,
decorators on any nix node; `isExported` ONLY where the hook passes it.

## The dispatch (tree-sitter.ts:1749-2230) — what runs for nix

`visitNode` (:1690) → `dispatchNode` (cppBraceScopes is cpp-only). For EVERY
node: the hook first (:1756-1767); a consumed node runs
`scanFnRefSubtree(node, 0, …)` — a no-op (`!this.fnRefSpec`, :1316) — and
returns. Unconsumed: pascal/cpp/csharp branches are language-gated;
`maybeCaptureFnRefs` (:1849) no-op; `assignment_expression` (:1853) is not a
nix kind; every ladder row tests an empty list, an absent optional hook
(`isAmbientFunction?.`, `unionTypes?.`, `extraClassNodeTypes?.`,
`propertyTypes?.`, `fieldTypes?.`), a language gate (swift, ts/js
export_statement, kotlin), or a kind nix lacks (`INSTANTIATION_KINDS`,
`impl_item`; `isVbnetConstructorShapedArrayCreation` is vbnet-gated). So
the ONLY live tail is the children recursion (:2222-2229): named children in
order, comments included (they hit the hook, which returns false, and have
no children).

`extract()` wrap (:1192-1238): file node (id `file:<path>`, name basename,
qualifiedName = path verbatim, endLine = `source.split('\n').length`,
columns 0, isExported false — the file node's only extra; `getBodyDocstring`
absent), `extractFilePackage` → null (no packageTypes, :2333), the walk,
`flushFnRefCandidates` (no spec — nothing), `flushValueRefs` (:1521 language
gate — nothing; `captureValueRefScope` still records into maps createNode
fills, which the gate then discards), `fileMemberList` (only set by the
object-member path, :3746 — never for nix), `flushPascalReads` (pascal),
`commonJsRequireRefs` (js/ts only). **No end-of-file emission exists for
nix**: nodes, edges and refs are each strictly walk-ordered.

## The visitNode hook — reproduction semantics (nix.ts:189-322)

Five node types are consumed; everything else returns false (plain
recursion).

### `binding` (:192-240)

- `attrpath` = field `attrpath` || namedChild(0); `name` = its text, JS-trimmed.
  **The attrpath text verbatim**: dotted paths stay one name
  (`options.services.foo`, `dotted.path.value`), string keys keep their
  quotes (`"quoted-name"`, `"string key"`), interpolated keys keep the
  `${…}` (`${dynamicName}`, `"${interp pkg}"`). **Calls inside an attrpath
  interpolation are never visited** (the attrpath is not walked).
- value = field `expression` || field `value` (no such field in this grammar
  — dead) || namedChild(1).
- **Function value** (`value.type === 'function_expression'`): curried
  params via `getCurriedParamsAndBody` (:89-112): for each nested
  `function_expression` level, the source text from the level's start to its
  LAST named child's start, JS-trimmed, one trailing `:` stripped and
  re-trimmed; descend while the last named child is another
  `function_expression`. `formatFunctionSignature` (:114-121): 0 params →
  `()`; 2+ → joined `' : '` (`x : y`, `a : b : c`); 1 → kept as is when it
  starts with `(` or contains `{` or `@` (`{ name, value ? defaultOf name }`,
  `attrs@{ foo, ... }`, `{ bar, ... } @ attrs`), else wrapped `(x)`.
  **Quirk (pinned):** a comment between `:` and the body ends the param
  text with the comment, so the `:` is not stripped and the single param is
  paren-wrapped: `commented = x: # trailing…` → signature
  `(x: # trailing comment after colon)`.
  Node: `createNode('function', name, binding, {signature, isExported})`
  — positioned at the BINDING (`name = …;` including the `;`), then
  pushScope, `visitNode(body)`, popScope. **Formal defaults are never
  visited** (`{ a ? f x }:` — no ref for `f`), and neither is the universal
  identifier.
- **Any other value**: `createNode('variable', name, binding,
  {signature: initSignature(valueText), isExported})` — `= ` + first 100
  UTF-16 units + `...` when the value is ≥ 100 units (exactly-100 gets the
  `...` too, `exactly100` pinned); multi-line values keep their raw newlines
  (`\r\n` under CRLF — the only LF↔CRLF byte delta besides comment-node
  ends). Then the **module-list imports** (:224-234): when the name's last
  `.`-segment is `imports` or `modules` AND the value is a `list_expression`,
  each named child of type `path_expression` whose JS-trimmed text passes
  `isStaticProjectPath` (`./`/`../` prefix, none of
  `\s { } ( ) [ ] ; " ' < > $`) → `emitFileImport` anchored at the list
  ENTRY. Strings, parenthesized paths, `${}`-paths, absolute and `~/` paths,
  variables: nothing (pinned). `config.imports`/`home-manager.users.x.imports`
  qualify; `imports2`, a non-list `notList.imports = ./single.nix` don't.
  Then `visitNode(value)` — AFTER the variable and import nodes.
- returns true.

### `function_expression` reached on its own (:242-246)

(top-level module functions, lambdas in lists/arguments/parens.) Visits ONLY
its last named child (the body). Formals, defaults, the universal name:
never visited — so the module header's `{ lib ? pkgs.lib.extend …, config ?
{ nested = mkDefault 1; } }` produces NO nodes and NO refs (pinned).

### `inherit` / `inherit_from` (:248-265)

- The first named child of type `inherited_attrs`; for EACH of its named
  children (identifiers, string attrs, interpolations — **and comments**):
  JS-trimmed text, if non-empty → `createNode('variable', name, child,
  {isExported})` positioned at the child. **No signature key.**
  **Quirk (pinned):** a comment inside the attr list becomes a variable
  named by the comment text (`inherit (lib) mkIf mkOption # inline comment`
  → variable `# inline comment`; under CRLF the comment node's range
  includes the `\r`, so endColumn is one more while the trimmed name is
  identical). String attrs keep their quotes; `${interpAttr}` keeps the
  `${}`.
- Then every named child of the inherit node EXCEPT the `inherited_attrs`
  → visitNode (`inherit (import ./x.nix { }) a;` walks the source
  expression; comments are visited harmlessly).
- Inherit names are scoped like any node: inside a function body they
  qualify under it (`setFn::name`).

### `apply_expression` (:267-319)

- `directCallee` = field `function` || namedChild(0), unwrapped from
  `variable_expression` (its namedChild(0) ?? itself), JS-trimmed text.
  `isDirectImport` = directCallee is `import` or `builtins.import`.
- `isCalleeOfParent` = parent is an `apply_expression` and parent's
  `function` field ?? namedChild(0) **equals** this node (`.equals()` — the
  #1190 lesson; natively `Node == Node`).
- **Inner levels of a curried chain are skipped** unless they are a direct
  import: `f a b` emits ONE `calls f` at the OUTERMOST apply's start.
- Direct import: argument = field `argument` || namedChild(1);
  `getStaticImportPath` (:38-56) unwraps `parenthesized_expression` via
  namedChild(0), JS-trims, strips ONE pair of matching `"…"`/`'…'`
  (length ≥ 2), then `isStaticProjectPath`. Hit → `emitFileImport` anchored
  at THIS apply (so `import ./x.nix { … }` anchors at the inner apply,
  `import ./x.nix` at the only one). `import (./paren.nix)` and
  `import "./string.nix"` count; `import ''./indented.nix''` (the `''`
  strip leaves `'./indented.nix'`), `import ./dir/${name}.nix`,
  `import <nixpkgs>`, absolute and `~/` paths don't (all pinned).
- Otherwise: `getCalleeName` (:10-22) descends the `function` field (||
  namedChild(0)) through nested applies, unwraps `variable_expression`,
  and returns the JS-trimmed text only for `identifier` / `select_expression`
  (`lib.mkIf`, `pkgs.callPackage`, `lib.attrsets.mapAttrs'`); a
  parenthesized callee (`(f x) y`) → null → no ref for the outer level (the
  inner `f x` still emits its own). A non-empty callee other than
  `import`/`builtins.import` → `calls` ref {from: scope top, name, line/col
  of the APPLY}. **callPackage**: callee `callPackage`/`callPackages` or
  ending `.callPackage`/`.callPackages` → the innermost apply's argument
  (`getFirstApplyArgument`, :141-152) through `getStaticImportPath` →
  `emitFileImport` anchored at the OUTER apply, emitted AFTER its `calls`
  ref (pinned order: `calls callPackage` then `import ./pkgs/a.nix`).
  `callPackage pkgPath { }` → calls only.
- Then **every named child** is visited (function side included — its
  apply re-enters the hook and is skipped as above; arguments, comments).
- returns true.

### `emitFileImport` (:155-172)

`createNode('import', path, anchor, {signature: sliceUnits(anchorText.trim(),
100)})` — NO isExported key — then, if created, an `imports` ref {from: scope
top, name: path, line/col of the anchor}. Import nodes take the scope's
contains edge and qualified name like anything else (the path is the name:
`./pkgs/a.nix`).

### `isReturnedAttrsetMember` (:58-87) — the only `isExported` source

Walks from the node to the root: inside a `let_expression` anywhere but its
`body` → false (let bindings); crossing a `binding` from any node other than
the starting one → false (a nested attrset member); a `formals` ancestor →
false; otherwise true iff an `attrset_expression` or
`rec_attrset_expression` was crossed. **Dead names:** `formal_parameters`,
`attrset`, `rec_attrset`, and the let's `expression` field do not exist in
this grammar. **`let_attrset_expression` is NOT in the list** (`let { body =
…; }` members — false unless another attrset is crossed). Consequences
(pinned): a module's returned set members are exported, values passed as
call arguments at top level count too (`f { a = 1; }` — the attrset is
crossed, no binding above), a member of a member's value is not
(`systemd.services.foo` inside `config = …` → false), a `rec { … }` inside
a let binding is not (binding crossed).

## Node creation, IDs, order

- `createNode` (tree-sitter.ts:2235): id via `NodeIdAllocator`
  (tree-sitter-helpers.ts:67): `generateNodeId(path, kind, name, line)`, and
  a later same-id node at a DIFFERENT column gets `${id}:${column}` (pinned:
  `dup = 1; dup2 = { dup = 2; };` → second `dup` is `…:20`). qualifiedName =
  stack names joined `::` (file skipped; no namespace prefix, no object path
  owners for nix). endLine = anchor's end row + 1 (no resolveBody). Contains
  edge from the stack top, pushed right after the node.
- Extras per node kind (exactly these keys):
  function `{signature, isExported}`, binding variable `{signature?,
  isExported}` (signature absent only for an empty value text — a MISSING
  node, i.e. a deferred file), inherit variable `{isExported}`, import
  `{signature}`, file `{isExported: false}`.
- Emission order: one pre-order walk; per binding: node → contains edge →
  (module-list imports) → value walk; per apply: (calls ref | import node +
  ref) → (callPackage import) → children walk.

## Frameworks & synthesis consumers (stay TS-side)

`nixOptionEdges` (callback-synthesizer.ts:4876) splits stored node NAMES
into option-path segments; `import-resolver.ts:91-96` resolves `./x.nix` /
`./dir` (+`/default.nix`) imports; `resolution/index.ts:2282-2288` keeps
nix path refs from name-matching and nix↔other-language calls apart. None
read the parse tree — byte-identical walker output is all they need.

## Error incidence & gate repos

Swept with the production wasm (`tree-compare.cjs`, every `.nix` ≤ 1 MiB):

| Repo | sha | `.nix` files | hasError |
|---|---|---|---|
| nix-darwin/nix-darwin (small) | `594c680c429be020d7130cc2b17d43c4760d17c7` | 232 | 0 |
| nix-community/home-manager (medium) | `84b10ba48b25ae0e8a87867684e5f025f550db58` | 3,980 | 0 |
| NixOS/nixpkgs (large) | `c5e2e857b793ebafe9954746669d456d0e4af9c4` | 45,748 (4 over 1 MiB) | 0 |

Sweep policy: default `--max-deferral 0.1`; expected deferrals 0/0/0.

## Parity mechanics (traps)

- Ancestor-path tracking must include the levels the hook skips (binding →
  curried `function_expression` chain → body).
- JS trim / `\s` set (U+FEFF yes, U+0085 no).
- UTF-16 columns and slices; `init_signature` `...` rule at ≥ 100 units.
- Comments are named children everywhere: they reach `namedChild(0/1/last)`
  fallbacks only where a field is absent (never on clean trees), but they DO
  land in `inherited_attrs` iteration (variable nodes) and in children walks.
- Duplicate ids: the `:column` suffix rule.

## Fixtures

`__tests__/fixtures/kernel-parity/torture.nix` (this survey's probe fixture):
every hook branch above — curried/formals/`@` signatures, the comment-param
quirk, initSignature lengths (99/100/>100, emoji), dotted/string/
interpolated attrpaths, nested and rec and let-attrsets (isExported matrix),
inherit + inherit_from incl. the comment variable, the import zoo (direct,
args, builtins, paren, string, indented-string, dynamic, spath, absolute,
home, bare `import`), the callPackage zoo, parenthesized callee, select `or`,
interpolations, with/assert/if/has-attr/unary/binary, lambdas in arguments,
module `imports`/`modules` lists (every entry shape), same-line duplicate
ids, CRLF (in-memory) and BOM variants, plus a broken file read by the kernel
(it was a defer pin until the walker read trees with errors).

## Probe artifacts (kit `D:\cgwork\rkport\nix\`)

`probe/cst.cjs`, `probe/extract.cjs`, `probe/table-compare.cjs` +
`.out`, `probe/tree-compare.cjs` + `tree-compare-{nix-darwin,home-manager,
nixpkgs}.out`, `probe/torture.nix` + `extract-torture.txt`,
`probe/crlf/torture.nix` + `extract-torture-crlf.txt`, `grammar/ts-nix`
(3d0173d checkout), `grammar/gen` (the regeneration vendored here),
`grammar/crate` (the rejected crates.io tarball).

## Results (2026-11-30, base `1dd70eb2`)

The walker matched the reference on the first run: no walker fix was needed
after the survey.

- **Parity sweeps** (`scripts/kernel-parity.mjs --lang nix`, order-sensitive
  full objects, default `--max-deferral 0.1`):
  nix-darwin 232/232, home-manager 3,980/3,980, **all of nixpkgs
  45,748/45,748** (1,677,028 nodes / 1,631,280 edges / 393,835 refs, the 4
  files over 1 MiB included) — 0 diffs, **0 deferrals** everywhere.
- **Full-index dumps** (`codegraph init -y` per arm, `dump-graph.mjs`,
  compared as streams): byte-identical on nix-darwin (20,548 lines),
  home-manager (193,591), nixpkgs `lib/` (32,411) and nixpkgs
  `nixos/modules/` (455,546), every init exit 0. `compare-graphs.mjs` against
  the base build: see the commit message.
- **Large files** (`other-languages.mjs`, `nix/bindings`, median of three
  interleaved rounds): kernel 1.7 / 4.4 / 10.0 s at 0.3 / 1.2 / 3.9 MB,
  reference 2.2 / 5.4 / 13.2 s (base build: 5.8 s at 1.2 MB, 15.1 s at
  3.9 MB). The case's "over 2 s a megabyte" flag is pre-existing on the
  reference arm and the base build (122,738 symbols at 3.9 MB — the time is
  past extraction); `nix/hex` and `nix/comments` are ~0.5 s on both arms.
- **Clippy** (`cargo clippy --release`, clippy 0.1.98): nothing in
  `nix.rs`, `langs.rs`, `lib.rs`'s new lines or `build.rs`; the crate's
  `#![deny(clippy::all)]` stops on 31 pre-existing findings in other walkers
  under this newer clippy.

**Reference quirks preserved, worth a paired fix later** (TS + kernel
together, each with its own graph gate): the comment-in-`inherit` variable;
the comment-after-colon signature; formals defaults and attrpath
interpolations never walked (their calls are invisible); the dead
`attrset`/`rec_attrset`/`formal_parameters`/`expression` names in
`isReturnedAttrsetMember` and its omission of `let_attrset_expression`.
(The reference's `.parent` walk goes through the same C `ts_node_parent`;
at the benchmark sizes the reference arm still scales about linearly, so it
is noted, not measured as a hazard.)
