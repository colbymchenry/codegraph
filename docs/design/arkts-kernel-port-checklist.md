# ArkTS kernel port — the bug-for-bug checklist

**Status: PORT COMPLETE (2026-11-30)** — every gate passed (§Results). ArkTS is a dialect of the TypeScript / JavaScript
walker (`codegraph-kernel/src/tsjs/`), not a walker of its own.
Survey basis: every TS-side branch an `.ets` file exercises, with file:line
anchors as of base **`b6ed1a5c`** (main once VB.NET had landed). Every
behaviour claim below was **probed against the real `dist/` extractor**
(`CODEGRAPH_KERNEL=0`, the shipped wasm): the probe sources and outputs are in
the kit (`D:\cgwork\rkport\arkts\probe\` — `cst.cjs` prints the tree,
`extract.cjs` the reference result, `scan.cjs` the per-repo error incidence and
shape census; `torture-ts.{ts,arkts}.ref.txt` is the same source extracted as
TypeScript and as ArkTS, the diff that proves the gate table below). Read WITH
`docs/design/rust-kernel-migration-plan.md` (§0a recipe, §5 gates) and the
dart checklist (format precedent).
**Blocking findings: none.**

## Grammar provenance (verified, not assumed)

- Shipped wasm: `src/extraction/wasm/tree-sitter-arkts.wasm`, sha256
  `db0812971109457d22b3fe9dcdb1cd8e614fba2a338e220670bd254485753623`
  (4,384,161 bytes; added by #1186, `99152212`, and never changed since).
  `grammars.ts` says it is the prebuilt artifact of the npm package
  `tree-sitter-arkts` **0.2.0** (harmony-contrib/tree-sitter-arkts, MIT). Checked:
  the npm tarball (`tree-sitter-arkts-0.2.0.tgz`, sha1 `7a562c46786a52187688cacd4054bc3dc9d08d90`
  = the registry's `dist.shasum`, gitHead `56f7fc288715befe92c734d603f9e6bc3c65d2a8`)
  ships `tree-sitter-arkts.wasm` with **the same sha256** as the shipped wasm.
- The tarball's generated sources:
  - `src/parser.c` sha256 `bbee17f38c8cc0a953ccb0d7c9d98e92b3557296efbd45dfbf748024ce81b621`,
    **24,144,840 bytes** (under the brief's 50 MB line).
  - `src/scanner.c` sha256 `07d8c0aba514af510ce21bfecafcf8d464af3f17d718beb37c82c01f02f823fa`
    (C: a shim over `common/scanner.h`, sha256 `da66ef2bd14a3f7ea743e25ba068c6c9aae2c3509db200ff80c4a0e6116e564c` — tree-sitter-typescript's scanner).
  - `LICENSE` (MIT) sha256 `048e4dcb7a71fb725495ebb3e7052d0e76dcb6705b828af8b9b461df10bcd8ca`.
- **crates.io carries the same release**: crate `tree-sitter-arkts` **0.2.0**
  (`.crate` sha256 `a57ea8f49745a1c7687ed0625540aa0b189977ece05954b266d5869214b904cb`)
  ships `src/parser.c`, `src/scanner.c` and `common/scanner.h` **sha-identical**
  to the npm tarball's (the three hashes above), plus the LICENSE. Its only
  normal dependency is `tree-sitter-language = "0.1"` (the shim every recent
  grammar crate uses); `tree-sitter 0.24` is a dev-dependency and does not
  reach the kernel's 0.25. **Route A: `tree-sitter-arkts = "=0.2.0"`.** The
  crate's `build.rs` compiles `src/parser.c` + `src/scanner.c` with `cc`;
  nothing upstream is executed beyond that C compile.
- **Fingerprint** (parser.c header = wasm): ABI **14** (`LANGUAGE_VERSION 14`),
  `STATE_COUNT` **11503**, `LARGE_STATE_COUNT` 3933, `SYMBOL_COUNT` 437 +
  `ALIAS_COUNT` 6 → `nodeTypeCount` **443**, `FIELD_COUNT` **42**, 10 external
  tokens.
- **Identity proof — table level.** `tree-sitter build --wasm` (cli 0.25.10,
  emsdk 4.0.4) on the crate's sources gives a wasm of 4,384,157 bytes
  (`d1cefb4c…`), not byte-identical to the shipped one (whose emscripten is
  unknown; the vbnet memory note records the same for other prebuilt wasms).
  Compared table by table with web-tree-sitter
  (`probe/table-compare.cjs`, `probe/table-compare.out`): ABI, state count,
  every node kind with its named/visible flags, every field, the supertypes,
  **every `nextState` row and every lookahead set of all 11,503 states are
  identical**. The only difference is the `metadata` read-back
  (`{0,0,0}` vs `null`), which an ABI-14 language does not carry. The
  grammar-parity test row compares the kind and field tables of the native
  grammar against the shipped wasm id by id.
- **No wasm change.** No grammar bump, no `EXTRACTION_VERSION` bump.

## Architecture decisions

1. **A dialect of the tsjs walker, switched on by the language string.**
   `tsjs::Variant` gains `Arkts`, returned by `Variant::from_language("arkts")`.
   `Variant::is_ts()` is true for it: every place the walker asks `is_ts()`
   is a place the reference treats ArkTS as TypeScript (verified one by one,
   table below). Every other difference is an explicit
   `self.variant == Variant::Arkts` test, or a new function in
   `tsjs/arkts.rs` that only that test calls. No existing line of `tsjs/` is
   moved or reformatted; the four existing languages' behaviour is unchanged
   (proved in §Results, "The four existing languages").
2. **Functions that gain an ArkTS branch** (each an early return or an added
   arm, nothing restructured):
   - `mod.rs`: `Variant::from_language`, `Variant::is_ts`, `extract` (the
     `Walker` gains the pre-pass result, and `owns_objects` is false),
     `create_node` (the `decorators` list), `maybe_capture_fn_refs` (no
     fn-ref spec), `visit_node` (struct and the two DSL call kinds),
     `visit_for_calls_and_structure` (the same), `declarator_bound_function`,
     `react_hook_bound_name`, `curried_wrapper_bound_name`.
   - `extractors.rs`: `visit_parameter_defaults`, `common_js_export_name`,
     `capture_wrapper_argument_refs`, `extract_default_export_object`,
     `extract_call` (hands the whole call to `extract_arkts_call`),
     `extract_decorators_for` (preceding siblings from the pre-pass).
   - `arkts.rs` (new): the pre-pass, `arkts_decorators` (extractModifiers),
     `extract_struct` (extractAggregate), `extract_arkts_call` (the ArkTS
     branch of extractCall and the generic path it falls through to),
     the JS `\s` and the parenthesized-callee pattern.
3. **No per-node parent or sibling queries in the new code.** The reference
   reads `previousNamedSibling` (decorator runs), walks `node.parent` up a
   member/call chain (the detached-chain identifier), and reads
   `parent.nextNamedSibling` (a detached `on…` attribute's arguments). Native
   tree-sitter answers each by re-scanning from the root, so the kernel does
   one pre-pass over the tree with one `TreeCursor` (ArkTS files only) and
   records: for every node preceded by a run of `decorator` siblings, that run;
   the set of calls that sit in a leading-dot chain; for every `on…`
   `leading_dot_expression`, its parent's next named sibling. The pass reads
   every node (about 90 ms for 1.2 MB of components here), so it runs only
   when the file writes an `@` or the word `struct`: every decorator starts
   with `@`, and the grammar's DSL rules (`_arkui_*`, the only place a
   leading-dot expression can be) are reachable only from an `@`-decorated
   function or method or from a struct's `build` / `pageTransition`. A file
   with neither records nothing and skips the pass; a file with no `@` also
   skips the decorator-child scan in `arkts_decorators`. The existing
   `is_exported` / `extract_method` / `extract_function` parent reads are the
   TypeScript walker's own and stay as they are.
4. **preParse is TypeScript's and rides the hoist — port NOTHING.**
   `arktsExtractor` spreads `typescriptExtractor`, so it inherits
   `preParse = blankVarianceAnnotations(blankExportTypeStar(blankFlowSyntax(…)))`
   (languages/typescript.ts:310): Flow blanking is gated to `.js/.jsx/.mjs/.cjs`
   (a no-op for `.ets`), the other two are equal-length space blanks, so the
   hook is offset-preserving. `preParsedSource` (kernel/index.ts:155) applies
   it for `arkts` like any language; the wasm extractor applies it itself.
   `reExportAsWritten` is inherited as well, and `restoreReExportSignatures`
   (kernel/index.ts:185) runs for it TS-side. Measured: preParse changes
   0 of 7,557 `.ets` files on the gate repos.
5. **The CommonJS `require` refs** are read TS-side beside the tables for both
   arms (kernel/index.ts:394, tree-sitter.ts:1238) — nothing to port.
6. **No wire change.** The `decorators` column already exists (NUL-joined,
   buffers.rs:39); kotlin fills it the same way.

## Extractor config (languages/arkts.ts — 114 lines)

| Hook | Value | Kernel |
|---|---|---|
| everything else | `...typescriptExtractor` | `Variant::Arkts.is_ts()` |
| `structTypes` (:91) | `['struct_declaration']` | `extract_struct` from `visit_node` and the body walk |
| `callTypes` (:102) | `call_expression`, `arkui_component_expression`, `leading_dot_expression` | the two DSL kinds reach `extract_call` in both walkers |
| `extractModifiers` (:110) | `collectDecoratorNames` for `struct_declaration`, `public_field_definition`, `method_definition`, `function_declaration` | `arkts_decorators`, called from `create_node` |

`collectDecoratorNames` (:49): names of the node's own `decorator` named
children, in order, then **prepended** the names of the `decorator` named
siblings before it (walked back until the first non-decorator, `unshift`ed,
so the result is source order: siblings first, then the node's own). A name
is the decorator's first named child that is an `identifier` (its text), or a
`call_expression` whose `function` is an `identifier` (its text, `@StorageLink('theme')`
→ `StorageLink`); a `member_expression` (`@ns.Foo`), a call on a member, or a
parenthesized decorator yields no name and the scan of that decorator goes on
to its next named child. An empty list stores nothing. The node is the one
`createNode` is handed: `function` nodes made from a `function_declaration`,
`method` and `property` nodes from `method_definition` / `public_field_definition`
(an arrow-valued field is a `method` and still gets its list), `struct` nodes.
A class gets no list (not in the set) but its `decorates` refs as in TS.

## tree-sitter.ts branches (anchors as of `b6ed1a5c`)

### The gate table — every language set ArkTS is or is not in

Probed on `__tests__/fixtures/kernel-parity/torture-ts.ets`, extracted as
`arkts` and as `typescript` (`probe/torture-ts.*.ref.txt`).

| Site | Gate | ArkTS | Kernel |
|---|---|---|---|
| tree-sitter.ts:479 `TS_JS_CHAIN_LANGUAGES` | ts/tsx/js/jsx | **out** | see the rows that use it |
| :482 `CLASS_EXPRESSION_LANGUAGES` | + arkts | in (anonymous `class` skipped, a named one is a class with a head signature) | `is_class_node`, `extract_class` — unchanged |
| :964 `VALUE_REF_LANGS` | + arkts | in | `flush_value_refs` — unchanged (the grammar has none of the other languages' declarator kinds and no `function_body` / `block`, so the sibling pull at :1629 never fires) |
| function-ref.ts:410 `FN_REF_SPECS` | no arkts | **no fn-ref capture at all** (probe: TS has 6 `function_ref` refs, ArkTS 0) | `maybe_capture_fn_refs`, `capture_wrapper_argument_refs` return early |
| :1902 signature-method gate | + arkts | in | unchanged |
| :1869 `isAmbientFunction` | inherited | in | `is_ts()` |
| :2148 re-export `export … from` | + arkts | in | unchanged |
| :2163 `extractDefaultExportObject` | ts/tsx/js/jsx | **out**: `export default {…}` is walked as children (probe: TS `default::fetchUser`, ArkTS the call belongs to the file) | `extract_default_export_object` returns false |
| :2305 `scopeDeclarations` | TS_JS_CHAIN | out | inserted but never read: `constructor_member` returns first on `owns_object_literals` |
| :2686 `visitParameterDefaults` | TS_JS_CHAIN | **out** (probe: TS `render → buildNote, measure`, ArkTS none) | returns early |
| :3644 `ownsObjectLiterals` | TS_JS_CHAIN | **false**: no owned literals, no `Ctor.prototype.m`/`Ctor.m` methods, no `window.App` / `module.exports` owners, no data-member fields or `objectMembers` lists (probe: `api::load`, `api::timeoutMs`, `window.App::init`, `module.exports::run`, `Widget::paint`, `Panel::defaults.objectMembers` all TS-only) | `owns_objects = false` |
| :4603 extractVariable TS branch | + arkts | in (RTK hooks, React HOC components, exported object-of-functions, Pinia, Vue stores) | unchanged |
| :5223 type-alias members / tuple names | ts/tsx/arkts | in | `is_ts()` |
| :5464 import binding refs | + arkts | in | unchanged |
| :6345 the ArkTS branch of extractCall | arkts | **only** | `extract_arkts_call` |
| :6667 `peelTsPrefixedCallee` | ts/tsx/arkts | in | `peel_await_callee` (`is_ts()`) |
| :6771 receiver peel `peelTsJsReceiver` | TS_JS_CHAIN | **out**: `(x).m()`, `x!.m()`, `(x as T).m()` → bare `m` | generic path |
| :6966 `this.<field>.m` | ts/tsx/js/jsx | **out** → bare `m` (probe `this.svc.save()` → `save`) | generic path |
| :6991 `this.f[k].m` | TS_JS_CHAIN | out → bare `m` | generic path |
| :7003 `<inner>().m` | ts/tsx/js/jsx/python | out (and the ArkTS branch's shape 2 claims `f().m()` first: `.m` at the property) | generic path |
| :7060 unresolved member chain | TS_JS_CHAIN | out → bare `m` (`a.b.c.d()` → `d`) | generic path |
| :7071 `new X().m` | TS_JS_CHAIN | out → bare `m` | generic path |
| :7089 non-static receiver drop | TS_JS_CHAIN | out → bare `m` (`(a ?? b).map()` → `map`) | generic path |
| :7141 `tsJsCalleeName` | TS_JS_CHAIN | **out**: a non-member callee is its whole text (`arr[0]`, `(0, helper)`, `(function () {…})`, `makeRunner()`, `Effect.fn('run')`), then :7168 | generic path |
| :7168 parenthesized-callee pattern | all | `(helper)` → `helper`; `(fooé)` and `( Café )` kept (JS `\w` is ASCII) | `paren_conversion_js` (JS `\s`, ASCII `\w`) — not textutil's `paren_conversion`, whose `\w`/`\s` are Unicode |
| :8112 `declaratorBoundFunction` | ts/tsx/js/jsx | **out** (probe: `const handle = () => …` in a body has no node) | returns false |
| :8136 `commonJsExportName` | ts/tsx/js/jsx | **out** (probe: `exports.getItems` has no node) | returns None |
| :8165 `reactHookBoundName` | ts/tsx/js/jsx | **out** (probe: `useCallback` handler has no node) | returns None |
| :8211 `curriedWrapperBoundName` | ts/tsx/js/jsx | **out** (also inside `extractObjectLiteralFunctions`) | returns None |
| :9084 `TYPE_ANNOTATION_LANGUAGES` | + arkts | in | `is_ts()` |
| :411 `STATIC_MEMBER_LANGS` | no TS/arkts | out | — |
| commonjs-requires.ts | TS-side for both arms | — | — |

`tsjs/` tests keyed on the language (`is_ts()` and the `Variant` matches):
`is_method_type`, `is_property_type`, `is_class_type`, the ambient
`function_signature`, interface / enum / type alias dispatch, the body
walk's local type annotations and nested enums / interfaces, `extract_name`'s
JS `field_definition` (not in this grammar), `signature_of`'s return type,
`visibility_of`, `peel_await_callee`, `extract_type_annotations`,
`extract_variable_type_annotation`: every one is TypeScript's behaviour in
the reference for ArkTS, so `is_ts()` is true for `Arkts`.

### dispatchNode (1749) — what ArkTS adds

- `structTypes` (:1945, after the method / interface arms) →
  `extractStruct` → `extractAggregate` (:3202). Body: `resolveBody`
  (TypeScript's, `public_field_definition` only → null) `?? body` field;
  `struct_declaration.body` is required, so a bodiless struct cannot parse.
  `createNode('struct', name, node, {docstring, visibility, isExported})`;
  `extractInheritance` (the grammar gives a struct no heritage clause: no
  refs), `extractCMemberTypeRefs` / `extractCsharpPrimaryCtorParamRefs`
  (language-gated no-ops); **no `extractDecoratorsFor`** — a struct has no
  `decorates` refs, only its `decorators` list. The body's named children
  are visited with the struct on the stack (members are class members:
  `isInsideClassLikeNode` counts `struct`, and so does the value-ref target
  scope).
- `callTypes` (:2173): the two DSL kinds go to `extractCall`; the children
  are still walked.
- visitFunctionBody: `callTypes` (:8295) the same; `structTypes` (:8552)
  after the class arm.

### extractCall (5971) — the ArkTS branch (:6345–:6479)

Every attribute is emitted `'.' + name` (kind `calls`) at the attribute
name's position; `emitThisHandlers(args)`: for each named child of `args`
that is a `member_expression` with `object` of kind `this` and a `property`,
a `calls` ref to the property's text **at the member expression's** position.

1. `arkui_component_expression`: `function` an `identifier` → `calls` its
   text at the **node's** start. Then each child (named or not) of kind
   `property_identifier` → attribute; when its text matches `/^on[A-Z]/`, the
   first `arguments` child after it and before the next
   `property_identifier` goes to `emitThisHandlers`. Return.
2. `call_expression` with `function` (unpeeled) a `member_expression` or
   `arkui_dsl_decorator_member_expression`: when the property exists and the
   function is the DSL kind or its `object` is a `call_expression` /
   `arkui_component_expression` → attribute (+ handlers from the call's
   `arguments` for `on…`), return. **This claims every `f().m()` in an `.ets`
   file, UI or not** (probe: `makeRunner().start()` → `.start` at the
   property). A `function` that is an `identifier` whose ancestors, read up
   through `member_expression` / `call_expression` only, reach a
   `leading_dot_expression` → attribute, return. Otherwise fall through.
3. `leading_dot_expression`: when it has exactly one named child and that is
   an `identifier` → attribute; for `on…`, the parent's next named sibling's
   first named child, when it is a `parenthesized_expression`, goes to
   `emitThisHandlers` (the grammar's detached chain, `Stack() {…}.onClick(this.f)`
   inside `arkui_children`, and `this.onPick(this.pick)` there too). Return
   always.

Then the generic path, with every TypeScript-only arm off: `func` =
`function ?? namedChild(0)`, peeled by `peelTsPrefixedCallee` (the ref then
sits at the peeled callee). A `member_expression` callee: `property` (or
`field`, or `namedChild(1)`) is the method; the receiver is
`object ?? operand ?? argument ?? namedChild(0)`, **not peeled**; a literal
receiver (`LITERAL_RECEIVER_TYPES`) emits nothing; an `identifier` receiver
gives `recv.method` (bare for `self`/`this`/`cls`/`super`); every other
receiver gives the bare method. A `scoped_identifier` / `scoped_call_expression`
callee (not in this grammar) its text. Anything else: **the callee's whole
text**. Then `/^\(\s*\*?\s*([A-Za-z_][\w.]*)\s*\)$/` (JS `\s`, ASCII `\w`)
replaces the name with the group. Pushed at `refStart`.

### Other paths, same as TypeScript

createNode (2235) — ids, qualified names, `contains`; `extractModifiers`
(:2285) is the only ArkTS addition. extractFunction (2482), extractClass
(2962), extractMethod (3045), extractInterface (3158), extractEnum (3288),
extractProperty (3373), extractVariable (4588), extractTypeAlias (5101),
extractImport (5435), extractInstantiation (7249), extractDecoratorsFor
(7827), extractInheritance (8582), extractTypeAnnotations (9106), docstrings
(tree-sitter-helpers.ts, no ArkTS options): each reaches ArkTS through
TypeScript's config, with the language gates of the table above.

## Quirk list (all PRESERVED — follow-ups belong on both sides)

1. **Shape 2 claims every method call on a call result.** `makeRunner().start()`
   in any `.ets` code emits `.start` (resolvable only to `@Extend` / `@Styles` /
   `@Builder` helpers), never `makeRunner().start` or `start`; the
   `<inner>().m` encoding TypeScript gets (#1683) never applies.
2. **No TypeScript call-precision rules.** `this.svc.save()` → `save`,
   `a.b.c.d()` → `d`, `(a ?? b).map()` → `map`, `new Store().open()` →
   `open` (TypeScript: `this.svc.save`, `a.b.c.d`, nothing, `new Store().open`).
3. **Whole-text callees.** `arr[0]()` → `arr[0]`, `(function () {…})()` → the
   function's whole text, `Effect.fn('run')(…)` → `Effect.fn('run')`.
4. **The parenthesized-callee pattern keeps non-ASCII names in parentheses**
   (`(fooé)()` → `(fooé)`), JS `\w` being ASCII.
5. **`export default {…}`, `module.exports = {…}`, `exports.x = …`,
   `Ctor.prototype.m = …`, owned literals, React / curried / declarator-bound
   locals** — none extracted as TypeScript extracts them (each a gate above).
6. **No function-as-value references at all** (no fn-ref spec): callbacks
   passed by name (`setTimeout(this.tick)`, `emitter.on('x', helper)`) link
   nothing; `.onClick(this.handler)` is the one exception, through the ArkTS
   branch.
7. **`this.label(x)` inside `arkui_children` is three statements** (grammar):
   `this`, `.label` (a leading-dot attribute → `.label`), `(x)`.
8. **A struct has a `decorators` list but no `decorates` refs**; a class has
   `decorates` refs but no list.
9. **Duplicate `references` refs for a method's return type** (TypeScript's
   own: `extractTypeAnnotations` walks `return_type` and then the
   `type_annotation` child) — same as TS.

## Error incidence on the gate repos (wasm, after preParse)

`probe/scan.cjs`: HarmoneyOpenEye 0/72, CoolMallArkTS 0/490,
applications_app_samples 20/6,995 (0.29%). preParse changed 0 files.
`arkui_dsl_decorator_member_expression` occurs in **none** of the 7,557 files
(the grammar makes it only as the callee of a `@x.Builder(…)`-style decorator);
`leading_dot_expression` in 1,582 files (11,628 nodes),
`arkui_component_expression` in 3,208, `struct_declaration` in 3,162.

## Results (gates on the final tree)

Kit: `D:\cgwork\rkport\arkts\` (logs named below). Base arm for `compare-graphs`:
`arm-d322a6d3` (the newest; only VB.NET landed between it and `b6ed1a5c`, and
no gate project holds a `.vb` file).

1. **Build.** `npm run build` clean; `bash scripts/build-kernel.sh` clean
   (the three pre-existing warnings, none in `tsjs/`). `cargo clippy
   --release`: 34 `deny(clippy::all)` errors, every one in a file or line this
   port does not touch (cfnptr, go, rustlang, ruby, php, csharp, swift, kotlin,
   java, python, rlang, parse_budget, and two pre-existing lines of
   `tsjs/extractors.rs`); none in `tsjs/arkts.rs` or a changed line.
   `cargo test --lib arkts`: 2 passed (the JS-semantics paren pattern, the
   event-attribute test).
2. **Kernel suites:** 22 files, 379 tests passed (base: 21 / 365; +13 in
   `kernel-arkts-parity.test.ts`, +1 grammar-parity row).
3. **Parity sweeps** (`--lang arkts`), full objects in emission order:

   | Repo | sha | Compared | Diffs | Deferred |
   |---|---|---|---|---|
   | HarmoneyOpenEye (small) | `57f05427` | 72 / 72 | 0 | 0 (0%) |
   | CoolMallArkTS (medium) | `17b68990` | 490 / 490 | 0 | 0 (0%) |
   | openharmony/applications_app_samples (large) | `a826ab0e` | 6,975 / 6,995 | 0 | 20 (0.29%) |

   The 20 deferred files are exactly the 20 the wasm grammar itself parses
   with errors (`probe/scan.cjs`, same list). The samples clone is sparse:
   `**/resources/rawfile/**` (binary assets whose names collide by case on
   Windows) is left out; every `.ets` and `.ts` file is present.
4. **Full-index dumps**, `codegraph init -y` per arm (own `CODEGRAPH_DIR`,
   private `HOME`, telemetry/update/daemon off), every step exit 0:
   HarmoneyOpenEye **identical**, 10,661 lines; CoolMallArkTS **identical**,
   25,798 lines; samples `code/BasicFeature` (copied out: 6,606 files, 2,114
   indexed) **identical**, 386,175 lines. `compare-graphs` base arm → this
   build: identical on HarmoneyOpenEye, CoolMallArkTS, samples
   `code/BasicFeature`, express, vite and `__tests__/fixtures`.
5. **Large files** (`other-languages.mjs`, whole index, kernel / reference):

   | Case | 0.3 MB | 1.2 MB | 3.9 MB |
   |---|---|---|---|
   | arkts/mixed | 1.1 / 1.2 s | 3.3 / 3.3 s | 7.4 / 7.9 s |
   | arkts/components | 1.2 / 1.4 s | 3.0 / 3.6 s | 8.5 / 9.0 s |

   Native extraction alone (`extractFile`, median of 5, after the pre-pass
   gate): mixed 1.2 MB 423 ms (the TypeScript walker on the same text: 476–488
   ms), components 1.2 MB 791 ms; the parse alone is about 200 / 418 ms of
   those (a deferring copy). Extraction scales linearly: mixed 126 / 532 /
   1,809 ms and components 194 / 827 / 2,616 ms at 0.3 / 1.2 / 3.9 MB
   (before the gate).
6. **Speed** (applications_app_samples, 6,995 `.ets`, three interleaved
   rounds): median kernel **8,910 ms** (20 deferred), reference **10,518 ms**.
7. **Regression gate** and **8. full suite**: run on the commit itself; the
   numbers are in its message.

### The four existing languages

Every change in `tsjs/` is an `Arkts` branch or a function only such a branch
calls; two existing lines changed (`is_ts()` gains `Arkts`; `create_node`
passes `arkts_decorators(node)`, which is NONE for any other variant).
- Kernel suites for TS/TSX/JS/JSX (`kernel-tsjs-parity`, node-id, deep
  nesting, large-file parity) pass unchanged.
- Parity sweeps before and after the change, identical: express `43fca52d`
  142 / 142, 0 diffs, 0 deferred; vite `10889fad` (TS, 17 `.tsx`, 9 `.jsx`)
  1,699 / 1,705, 0 diffs, 6 deferred (the same 6 both times).
- `compare-graphs` (`arm-d322a6d3` vs this build): express 12,898 lines,
  vite 73,913 lines, `__tests__/fixtures` 21,369 lines — all the same.
