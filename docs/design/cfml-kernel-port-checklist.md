# CFML (cfscript + cfquery) kernel port — the bug-for-bug checklist

Rust-port milestone 1 (2026-12-01). One walker, `codegraph-kernel/src/cfscript.rs`,
serves the two languages `CfmlExtractor` (src/extraction/cfml-extractor.ts) asks
`TreeSitterExtractor` for: `cfscript` and `cfquery` (a dialect flag). The
tag-based walk itself (the `cfml` grammar and `CfmlExtractor`'s own code) is
OUT of scope and unchanged: it is a template-format extractor and moves with
Svelte, Vue, Astro, Liquid and Razor in a later milestone.

**Not routed by default** (fix round, 2026-12-01): the walker is at parity and in
the kernel, but `cfscript` and `cfquery` are not in `DEFAULT_ROUTED` (two of eight
repositories the review measured extract slower than the reference; Results,
"Speed and routing"). The native grammars are vendored C built from the patched
scanners (Grammar provenance, route B).

The reference is `TreeSitterExtractor` (src/extraction/tree-sitter.ts) with
`languages/cfscript.ts` and `languages/cfquery.ts`. Anchors are line numbers of
those files at base `10ac57e0`. Every behaviour below was probed against the
real `dist/` extractor (kit tools `extract.cjs`, `cst.cjs`) and a V8 block
coverage run of the reference over 7,569 real fragments from five
repositories (kit `probe/cov-tree-sitter.txt`), not derived from reading alone.

## How CFML reaches the extractor (cfml-extractor.ts)

`extractFromSource` (tree-sitter.ts:11064) sends `cfml` (`.cfc`/`.cfm`) and
`cfscript` (`.cfs`) files to `CfmlExtractor`, which sniffs the dialect
(`isBareScriptCfml`, BOM-aware) and makes FOUR kinds of `TreeSitterExtractor`
calls, each with the real file's path:

| site | method | language | text | what is kept |
|---|---|---|---|---|
| bare script | `extractBareScript` :118 | cfscript | the whole file | everything; `<anonymous>` component renamed from the file name, `language` restamped |
| `<cfscript>` body | `delegateScriptTag` :635 | cfscript | the tag's content | nodes (minus the fragment's file node) with lines shifted; top-level functions re-kinded to methods and qualified under a component; refs re-homed |
| `<cfquery>` body | `delegateQueryTag` :745 | cfquery | the SQL text | refs only, lines shifted |
| tag expressions | `extractTagExpressions` :492 | cfscript | one synthesized text of every `#…#` / `<cfset>` / `<cfif>` / `<cfreturn>` / `<cfloop condition>` expression, each on its own source line | refs only, columns mapped back, `error`-severity errors only |

Before this port those sites constructed `TreeSitterExtractor` directly, so the
kernel was never asked. They now go through a callback, as `extractObjcpp`
does: `(text, language) => extractWithGrammar(filePath, text, language)`
(kernel first, wasm on a deferral or when not routed). The stitching code is
unchanged and works on either arm's result (both are plain `ExtractionResult`
objects, decoded fresh per call).

Plumbing facts checked:
- **No preParse hook** for either language (`EXTRACTORS.cfscript.preParse`
  and `cfquery`'s are undefined), so `preParsedSource` returns the text itself
  and both arms parse identical bytes. `sourceIsPreParsed` is then a no-op.
- **The one-slot defer memo** (`kernel/index.ts` `deferSlot`) is keyed by path,
  text and language. Fragments of one file share the path; a later fragment
  only matches the slot when its text and language are identical to the
  deferred one, and then the deferral is the right answer (same input, same
  parse). A deferred fragment cannot make a different one skip the kernel.
  `takeDeferredPreParse` hands back the same text (no preParse).
- **Timeouts:** a fragment whose native parse passes its budget returns
  `parseTimeoutResult(filePath, budget)`, the same shape (`errors[0]`: message,
  `filePath`, `error`, `parse_error`) `TreeSitterExtractor` records for its own
  timeout; `CfmlExtractor` passes `error`-severity errors through on every site.
- **`commonJsRequireRefs`** (appended by `tryKernelExtract`) is TS/JS-only:
  nothing for cfscript/cfquery.
- **The parse worker's undecoded fast path** (`parse-worker.ts`
  `tryKernelExtractRaw`) would take a `.cfs` file whole (detected language
  `cfscript`) and skip `CfmlExtractor`'s renaming. It steps aside for
  `cfscript` as it does for Objective-C++ `.mm`; a `.cfc`/`.cfm` is language
  `cfml`, which the kernel does not support, so the fast path never takes it.

## Grammar provenance (verified, not assumed)

**Route B, vendored C (fix round, 2026-12-01).** The port first took route A
(the crate `tree-sitter-cfml =0.26.30`, history below). The review found two
faults in the grammar's scanners, one of them fatal natively, and they were
fixed in the sources (colbymchenry/codegraph#3576,
`docs/grammars/tree-sitter-cfml.md` and `.patch`): the shipped
`tree-sitter-cfscript.wasm` (`7f1201dd…`) and `tree-sitter-cfquery.wasm`
(`e1877795…`) are now built from tag v0.26.29 plus that patch. A crate cannot
be patched, so the kernel compiles the same sources itself:
`codegraph-kernel/grammars/cfml/`, upstream's layout (`cfscript/src`,
`cfquery/src`, `common/`, so `#include "../../common/scanner.h"` resolves as
upstream's does), compiled in `build.rs`; the crate is gone from
`Cargo.toml` and `Cargo.lock`. Every file byte-identical (LF, as git stores
it) to the tag's or to the patch's output, reproduced three times: by the
grammar fix's review, by `git apply` of the patch on the tag's blobs in the
fix round, and at landing from a fresh clone of the tag on macOS:

| file | sha256 | from |
|---|---|---|
| `cfscript/src/parser.c` | `5b1b2548cdfe4990b56863c5c829797e3b2a5d73e0f0b198d42ef4666d4a1c99` | tag |
| `cfscript/src/scanner.c` | `8f5fa904fa2b25ec5182eeb184d89ae37aae9a330a7d5b13081310db7d5a5f51` | tag + patch |
| `cfquery/src/parser.c` | `bb550c3e1df1d9ed6819aa3850d62d748c861d00ed8a8fae122b954568570eb9` | tag |
| `cfquery/src/scanner.c` | `95a1baf363785e205e9b3198bbbdba56b3bac766ae08aa2856b7e964b6cb9280` | tag + patch |
| `common/scanner.h` | `cf6ed3b2b1f6adce2710f32ca23548a2e04f1b8adf4c3fa6ec7441828b87d69b` | tag |
| `common/tag.h` | `91421857a1e4039c365f42221dd5243990b668c58932a2fe31d0f99b3d547b66` | tag |
| `{cfscript,cfquery}/src/tree_sitter/alloc.h` | `b29c1c9fb7cc82f58c84b376df1297d6e2737a1d655fd356db0859e3c29c2fea` | tag |
| `{cfscript,cfquery}/src/tree_sitter/array.h` | `31e60a1bff6f715afacce03b5b70efe42b58371b4f9595dd4af52a577ff9608c` | tag |
| `{cfscript,cfquery}/src/tree_sitter/parser.h` | `180b893c8734778fd32f372dfbc27bd6ad1cd2221f26150b31256ff6716320d2` | tag |
| `LICENSE` | `7e17ba5e26b0438ca04ebf2d9e7931da3080509da6625e117f6feb943ecf767a` | tag |

Native-only additions, none of them in a grammar file: `cg_wctype.h` and the
two `cg_*_scanner.c` units that include it and then a scanner. The scanners'
`iswspace` / `iswalpha` / `iswalnum` / `iswdigit` / `iswxdigit` / `towlower` /
`towupper` answer from tables taken from the wasm runtime (musl), because
MSVC's C library answers differently for most non-ASCII code points (and its
`wint_t` is 16 bits): of 1,519 non-ASCII probes, 111 native trees differed
from the wasm ones with MSVC's functions (49 of them clean natively, a graph
difference), 0 with the tables apart from 14 error trees whose recovery
depends on the input encoding (`docs/grammars/tree-sitter-cfml.md`, "Native
build", has the counts and the method). Flags: the crate's own
(`-std=c11`, `-Wno-unused-parameter`, `-Wno-unused-value`,
`-Wno-implicit-fallthrough`) plus `-Wno-unused-function` and MSVC's `-utf-8`.

Checked on the vendored build:
- `kernel-grammar-parity.test.ts` against the rebuilt wasm files: every table
  equal (its row for each language).
- Native trees against wasm trees, node for node (preorder, every node: field,
  kind, named, missing, start and end in UTF-16 units; a console tree dumper
  built from these sources against web-tree-sitter): numbers in Results.
- The two faults on the native build: `cargo test` (a console program; a
  failed assertion would print and end it) parses each of the nine tags in a
  `<cfquery>` body and the `queryExecute` shapes, and the same texts make the
  unpatched native grammar fail its assertion on five tags.

**Route A, as the port first had it (history):**

- The three wasm files shipped at the port's base were byte-for-byte the git blobs of
  `cfmleditor/tree-sitter-cfml`'s `docs/tree-sitter-{cfml,cfscript,cfquery}.wasm`
  at tag **v0.26.29** (`5279bde9b31d54efa68efb77a4b18ee9508518e4`), the commit
  that also regenerated the parser.c files (built upstream with tree-sitter
  CLI 0.26.9, per #1153):
  - `tree-sitter-cfscript.wasm` sha256 `e381db5d2b8a7744fc7d8e51b0a14ff03f86c8ff497cdfe32d1da467f19d4096` (blob `c50aa75a`)
  - `tree-sitter-cfquery.wasm` sha256 `9d4eaaec46eec7e6400d4b8d6c85fac7dfe33867ed5b4e5c218dfa7851c32558` (blob `48f8c313`)
  - `tree-sitter-cfml.wasm` sha256 `17aeb294c58dd47045b470fc082ccceac3100c8e548b13764d4f3987a062322f` (blob `f488a229`, not used by the kernel)
- **crates.io has no 0.26.29.** The next published crate, **0.26.30** (tag
  `776f83d8`), changes no grammar file against v0.26.29 (GitHub compare: only
  release metadata, README, CHANGELOG, Cargo/npm manifests), and every grammar
  file in its tarball is git-blob-identical to v0.26.29
  (`common/*`, `cfscript/src/*`, `cfquery/src/*`, `cfml/src/*`, both
  `grammar.js`). `.crate` sha256 `73c959e3728a4da88bff330340990ee2dbd9864901422760f7abfc4c93be6a95`.
  - `cfscript/src/parser.c` sha256 `5b1b2548cdfe4990b56863c5c829797e3b2a5d73e0f0b198d42ef4666d4a1c99` (12.9 MB)
  - `cfscript/src/scanner.c` `72cb7798ad9e91d30172aec210cbaf9fa30c9de2bc2f97160722dff1677ac405`, `tag.h` `693e1faede26577a2d07e2d2c04aa3ccd0cdee3969ec07d0cb2e382512e4840b`
  - `cfquery/src/parser.c` `bb550c3e1df1d9ed6819aa3850d62d748c861d00ed8a8fae122b954568570eb9` (10.4 MB)
  - `cfquery/src/scanner.c` `db5f134af3292597d2e4ce3ecfd92c754dcab0358766092bf4e1a7a341467955`, `tag.h` `5345dc1e148991d94932228c9aca6d6fa68c6ff9b816a102380440b1aeffc2f6`
  - `common/scanner.h` `cf6ed3b2b1f6adce2710f32ca23548a2e04f1b8adf4c3fa6ec7441828b87d69b`, `common/tag.h` `91421857a1e4039c365f42221dd5243990b668c58932a2fe31d0f99b3d547b66`
  - Its only normal dependency is `tree-sitter-language = "0.1"`;
    `tree-sitter 0.25` is a dev-dependency. **Route A:
    `tree-sitter-cfml = "=0.26.30"`.** The crate's build.rs compiles each
    grammar's `parser.c` + `scanner.c` with `cc` into its own static library;
    the kernel references only `LANGUAGE_CFSCRIPT` and `LANGUAGE_CFQUERY`, so
    the `cfml` library's objects are never linked (they are compiled).
- **Fingerprint** (parser.c headers = wasm): both ABI **15**. cfscript:
  STATE_COUNT **5167**, LARGE 2609, SYMBOL 314 + ALIAS 6 → **320** node kinds,
  FIELD_COUNT **35**, 9 external tokens. cfquery: **4363** states, LARGE 2384,
  SYMBOL 372 + ALIAS 4 → **376** kinds, **33** fields, 23 external tokens.
- **Identity proof — table level.** `tree-sitter build --wasm` (cli 0.25.10,
  emsdk 4.0.4) on the crate's sources, compared with the shipped wasm by
  web-tree-sitter (kit `grammar/table-compare.cjs`, outputs
  `grammar/table-compare-{cfscript,cfquery}.out`): ABI, state count, every
  node kind with its named/visible flags, every field, the supertypes, **every
  `nextState` row and every lookahead set (5,167 / 4,363 states) identical**
  (table hashes `64762dab…` and `f09d7bbb…` equal on both sides). The only
  difference is the `metadata` read-back, which the 0.26 CLI lays out
  differently; it does not take part in parsing.
- **No wasm change by the port.** No grammar bump, no `EXTRACTION_VERSION`
  bump. (The grammar fix that came after it rebuilt the two wasm files from
  the patched sources; that is main's change, not this one.)

## Architecture decisions

1. **Its own walker file, not a TS/JS variant.** cfscript's grammar is
   JavaScript-shaped, but the reference treats cfscript as a TS/JS language in
   exactly ONE place: the language list of `extractVariable` (:4603). It is in
   none of `TS_JS_CHAIN_LANGUAGES`, `CLASS_EXPRESSION_LANGUAGES`,
   `VALUE_REF_LANGS`, `TYPE_ANNOTATION_LANGUAGES`, `STATIC_MEMBER_LANGS`,
   `COMMONJS_LANGUAGES`, `FN_REF_SPECS`, nor the four-language lists of
   `declaratorBoundFunction` / `reactHookBoundName` / `curriedWrapperBoundName`
   / `commonJsExportName` / `extractImport`'s binding refs. So almost every
   TS/JS rule of the `tsjs/` walker would need an early return, while the
   generic paths cfscript does take (the generic extractCall tail, generic
   extractClass/extractProperty, the `component_attribute` inheritance
   branch) are not in `tsjs/` at all. The JS-family helpers that
   `extractVariable`'s branch calls (React wrapper components, RTK Query,
   Pinia, Vuex collections, `isExportedLater`) are COPIED from
   `tsjs/extractors.rs` into `cfscript.rs` and adapted; nothing in `tsjs/` is
   touched or shared by moving. The five tsjs languages are therefore unchanged
   by construction.
2. **cfquery is a dialect flag.** `cfqueryExtractor` maps only `callTypes`;
   its walk is the dispatch ladder's `call_expression` → generic extractCall
   (with the cfscript-only branches off) and `new_expression` →
   extractInstantiation, recursing everywhere.
3. **No per-node parent or sibling queries.** The reference reads
   `node.parent` (an anonymous function's declarator name, extractMethod's
   object-literal test, the docstring wrapper climb) and
   `previousNamedSibling` (docstring runs, preceding decorators). The walker
   carries a `Ctx` down every child scan: the parent node, the effective
   comment run (inherited from the parent when the parent is a docstring
   wrapper — `variable_declaration` / `variable_declarator` — which is exactly
   where getPrecedingDocstring's climb lands), and whether the previous named
   sibling is a decorator. One cursor serves the dispatch walk; each function
   body, class body and walked initializer gets one cursor of its own (one per
   symbol, never per node). Only the rare JS-store paths (RTK handlers) fall
   back to the shared `docstring::preceding_docstring` tree walk.
4. **A decorator as a preceding sibling cannot occur** in this grammar
   (`decorator` appears only as a field of `method_definition` /
   `field_definition`). The walker defers the file if it ever meets one, so the
   preceding-sibling decorator loop of extractDecoratorsFor needs no port.

## The gate table — every language set and `this.language ===` test

In (cfscript): `extractVariable`'s TS/JS list (:4603); `extractCall`'s
`cfinclude` (:5979), `createObject` (:5988), constructed-receiver (:6942) and
scope-prefixed receiver (:6951) branches; `visitFunctionBody`'s
`include_statement` (:8287). cfquery is in no list.

Out (both): TS_JS_CHAIN_LANGUAGES (no parameter defaults, owned object literals
— `ownsObjectLiterals` false, so `constructorMember`,
`extractLocalObjectOwner`, `extractAssignedObjectOwner`, `ownedObjectValue`,
`extractObjectDataMembers` all return early — no receiver peel, no
`<inner>().m` / `new X().m` / `this.f.m` encodings, no unresolved-chain
drop); CLASS_EXPRESSION_LANGUAGES; VALUE_REF_LANGS (`captureValueRefScope`
collects but `flushValueRefs` returns before emitting); TYPE_ANNOTATION
languages; STATIC_MEMBER_LANGS; FN_REF_SPECS (every capture/scan is a no-op);
COMMONJS_LANGUAGES; the `export_statement` branches; every other language's
`this.language ===` branch.

## Extractor config (languages/cfscript.ts, 165 lines; cfquery.ts, 26)

cfscript: functionTypes `function_declaration` `function_expression`
`arrow_function`; classTypes `component` (`classifyClassNode`: `child(0)` —
any child, anonymous included — of type `interface` → interface, else class;
`static`/`abstract`/`final` written first make it a class); methodTypes
`function_declaration` `method_definition`; importTypes `import_statement`
`include_statement`; callTypes `call_expression`; variableTypes
`variable_declaration`; propertyTypes `property_declaration`; nameField
`name`; bodyField `body`; `getVisibility` = the first `access_type` child
(any child) whose text is public/private/package(→internal)/remote(→public),
others (`static`, `final`, `abstract`) skipped; `getSignature` = the
`parameters` field's text; `extractImport` hook; no isExported, isAsync,
isStatic, isConst, resolveBody, preParse, visitNode.
cfquery: callTypes `call_expression` only.

## tree-sitter.ts branches cfscript / cfquery exercise

- **extract (:1114):** file node `file:<path>`, endLine `split('\n').length`,
  isExported false; no package; flushes are no-ops; no CommonJS refs.
- **dispatchNode (:1749)** ladder, in order: functionTypes (class-like stack
  top and `function_declaration` → extractMethod, else extractFunction);
  `component` → extractClass / extractInterface; `method_definition` →
  extractMethod; `property_declaration` inside a class-like → extractProperty
  (no bodies, children skipped); `variable_declaration` not inside a
  class-like → extractVariable (children skipped); import types →
  extractImport (children still walked); `call_expression` → extractCall;
  `new_expression` → extractInstantiation (no anonymous class body exists in
  either grammar); everything else recurses. `assignment_expression` calls
  extractAssignedObjectOwner, a no-op here (`extractModuleValueMembers` →
  `extractObjectDataMembers` returns on `ownsObjectLiterals`).
- **extractFunction (:2482):** no receiver; constructorMember null; an
  anonymous `function_expression`/`arrow_function` whose PARENT is a
  `variable_declarator` takes the declarator's `name` text; an
  `assignment_expression` parent gives nothing (commonJsExportName is
  JS-only). Still anonymous → its body is walked under the current scope, no
  node. A name that is the empty string (an override) mints nothing and walks
  nothing. Docstring, signature, visibility; isExported/isAsync/isStatic/
  returnType absent; decorators; body walked under the function.
- **extractMethod (:3045):** outside a class-like: a parent `object` →
  body walked, no node; else extractFunction. Inside: method node, no
  isExported, decorators, body walked (an interface's bodiless function has
  none).
- **extractClass (:2962) / extractInterface (:3158):** name = first named
  child of type identifier/type_identifier/simple_identifier/constant, else
  `<anonymous>` (the grammar never gives `component` one, so always
  `<anonymous>`; CfmlExtractor renames it). Class: docstring, visibility,
  extractInheritance, decorators (none possible), body's named children
  dispatched. Interface: docstring, no visibility, extractInheritance, body
  (or the node itself) dispatched.
- **extractInheritance (:8582):** only the `component_attribute` branch
  (:9011): label = first named `identifier` child, value = first named child
  that is not one; `extends` / `implements` (label lowercased); value text with
  one leading and one trailing quote stripped; implements split on `,`, JS-trimmed,
  empties dropped; one ref per name at the VALUE's position.
- **extractProperty (:3373):** name = `name` field, `property` field, first
  `identifier` child; none → nothing (the attribute form `property name="x"`
  mints nothing); type = first named child that is not modifier/modifiers/
  identifier/accessor_list/accessors/equals_value_clause (a `path` type, a
  `component_attribute`, even a comment), `^:\s*` stripped; signature
  `type name` or `name`; isStatic false (explicit); decorators.
- **extractVariable (:4588), TS/JS branch:** see §JS-family below.
- **extractImport (:5435) + hook:** import node `info.moduleName` with the
  hook's signature, an `imports` ref from the scope at the statement's start.
  Hook: `include "x"` / `include template="x"` (literal only; `"#v#"` none);
  `cfinclude(...)` (template= argument or first argument, literal only);
  `import a.b.C` → identifiers joined with `.` (a `.*` is dropped: `com.foo`);
  `import "java:x"` → quotes stripped.
- **extractCall (:5971):** cfscript first: `cfinclude(…)` → extractImport and
  stop; component `createObject(…)` → `instantiates <path as written>` and
  stop. Then the generic tail (:6665): `function` field (or first named
  child); `member_expression` → property text; receiver = `object` field
  (no peel); a literal receiver (LITERAL_RECEIVER_TYPES: string, number,
  array, object, true/false/null…) → nothing; an `identifier` receiver →
  `recv.m` (self/this/cls/super skipped — `this`/`super` are their own node
  types here, so they reach the last branch); cfscript only: a constructed
  receiver (`new a.b.C()`, `createObject("component","a.b.C")`, through
  parentheses) → `a.b.C().m`; a `variables|this|local|arguments` receiver
  (`/i`, one more segment) → `variables.svc.m`; else the bare method name.
  Any other callee kind (subscript, parenthesized, call) → its raw text; then
  the `(x)` conversion normalisation. One `calls` ref at the call's start.
- **extractInstantiation (:7249):** `constructor`/`type`/`name` field or the
  first named child; text cut at the first `<` (index > 0); after the last
  `.` or `::`; JS-trimmed. `new component { … }` has no constructor: the first
  named child's text (a `component_body`'s `{ … }`) becomes the name.
- **extractDecoratorsFor (:7827):** direct `decorator` children (only
  `method_definition` has them): target = first named child that is a call
  (its `function`) or identifier/member_expression/…; text cut at `<`, after
  the last `.`/`::`, trimmed → `decorates` ref at the decorator.
- **visitFunctionBody (:8252):** `include_statement` → extractImport (and
  recurse); `call_expression` → extractCall; `new_expression` →
  extractInstantiation; a NAMED function (declaration, named expression) →
  extractFunction (always a `function`, qualified under the enclosing
  function) and stop; anonymous functions recurse (their calls are the
  enclosing function's: the hook/curried/declarator/constructor-member rules
  are JS-only); `component` → extractClass/Interface and stop;
  `method_definition`, `property_declaration`, `variable_declaration` recurse.
- **Docstrings:** getPrecedingDocstring with no stepOver/skip options,
  climbing `variable_declaration`/`variable_declarator` wrappers.

## JS-family code reached through extractVariable (cfscript is in its list)

Per `variable_declarator`: an object/array pattern name walks the declarator
(RTK hook bindings off an identifier never occur: the grammar rejects a
pattern in `var`); a function value → extractFunction (named by the
declarator); `/^[A-Z]/` names with a React wrapper value (`memo(…)`,
`forwardRef(…)`, `React.memo/forwardRef`, any `styled…` callee, a typed
styled template) → a `component` node, its render function's body or the
wrapper walked under it; otherwise a `variable` node (isExported false,
`= <init>` signature), and unless its members are extracted separately its
initializer is walked under it. Separate extraction: an object of inline
functions (a literal, or one returned by a function argument of a call, up to
five calls deep) when the name is exported by a later `export default NAME` /
`export { … }` line (never in CFML, but read); RTK `createApi` /
`injectEndpoints` endpoints; a Pinia `defineStore(…, function(){…})` setup
body; Vuex `actions`/`mutations`/`getters` collections of
`defineStore`/`createStore`/`Store` calls, or a top-level
`actions`/`mutations`/`getters` object when the file mentions two of the Vuex
words. All of these parse in cfscript and are ported as the reference has
them (probe `js-shapes.cfs`).

## Quirk list (all PRESERVED — follow-ups belong on both sides)

Each is pinned by `__tests__/kernel-cfml-parity.test.ts` or a torture
fixture, and is a candidate for a fix made on both sides together.

1. **The attribute form of `property` mints nothing.** `property
   name="userDAO" inject="UserDAO";` — the commonest CFML property, and the
   way ColdBox/WireBox injection is written — has no `name` field and no
   direct `identifier` child, so extractProperty returns before a node.
   Only `property string title;` makes one.
2. **A property's "type" is any first named child** that is not an
   identifier: a `path` (`models.Cache cache` — right), a
   `component_attribute` (`default="x" title`), even a comment
   (`/* typed */ count`).
3. **Every component is `<anonymous>`.** The grammar never gives `component`
   a name; CfmlExtractor renames it for a bare-script file, but a `component
   { … }` written inside a `<cfscript>` body or a function stays
   `<anonymous>` (`torture-tags::<anonymous>::nestedInScript`).
4. **`new component { … }` instantiates its own body:** with no
   `constructor` the first named child is taken, and the reference name is
   the body's text after its last `.` (`{ function anon() { anonCall(); } }`).
5. **JavaScript store and React heuristics run on CFML**, because cfscript is
   in extractVariable's TS/JS list: a capitalized `var X = memo(…)` /
   `styled…(…)` is a `component` node; `defineStore` / `createStore` /
   `new Vuex.Store`, Pinia setup bodies, RTK `createApi` endpoints and a
   top-level `actions`/`mutations`/`getters` object (in a file that says two
   of the Vuex words) all extract functions. Harmless on real CFML, wrong in
   kind.
6. **Top-level `var` declarations of a script mint `variable` nodes**,
   `for ( var i = 1; …)` loop counters included; CfmlExtractor re-homes the
   calls of a `<cfscript>` body's `var` initializers to the enclosing scope
   but keeps the nodes.
7. **`var f = function(){}` is a function `f`; `f = function(){}` and
   `local.f = function(){}` are no node** (commonJsExportName is JS-only):
   their calls go to the enclosing scope.
8. **Object-literal method shorthand at component scope is a method of the
   component** (`variables.x = { load() {} }` → `Component::load`, with its
   `@decorator`s as `decorates` refs), while a `key: function(){}` member of
   the same object is anonymous and its calls are the component's. Outside a
   class-like scope neither is a node.
9. **A scope-prefixed receiver keeps exactly one more segment:**
   `variables.svc.save()` → `variables.svc.save`, but
   `variables.a.b.c()` → bare `c`. `this` and `super` are node types of their
   own here, so `super.init()` reaches the bare-method fallback (`init`)
   rather than the identifier branch.
10. **`import com.foo.*` imports `com.foo`** (the `*` is an anonymous token,
    dropped by the join of named children).
11. **Interface detection reads `child(0)`:** a component written
    `abstract interface { … }` would be a class.
12. **A non-literal `createObject` type** (`createObject(t, "x.Y")`) is no
    instantiation: it falls through to `calls createObject`.
13. **A component-level `<cfscript>` function changes kind after its id is
    made.** CfmlExtractor re-kinds a top-level function of a `<cfscript>`
    body at component scope `function` → `method` (the ColdBox ModuleConfig
    shape), but its id, made by the part's extraction, still begins
    `function:` — against the rule node-id-kind.test.ts holds every fixture to
    (a walk that keeps only some kinds reads edges by id prefix). Pre-existing
    on both arms; it is why that fixture is written inline in
    kernel-cfml-parity.test.ts instead of under `__tests__/fixtures/`, which
    node-id-kind indexes whole. A fix belongs in cfml-extractor.ts (mint the
    id under the final kind), outside this port.
14. **Grammar: two scanner faults, fixed in the sources after the port
    (#3576, `docs/grammars/tree-sitter-cfml.md`).** (a) Lucee's
    `test/tickets/LDEV5143.cfc` (2.9 KB) never finished parsing on either arm:
    after `queryExecute(` and a single quote the cfscript scanner read to the
    next `"` with no end-of-input test, so no parse budget could cancel it
    (on the kernel arm `codegraph init` printed Done and never exited: a
    native thread cannot be terminated). (b) The tag scanner the cfquery
    grammar shares named tokens that grammar lacks for nine tags in a query
    body; wasm read past a table, the native runtime failed its assertion and
    ended the process (inside node.exe on Windows behind a modal dialog). The
    vendored scanners are the patched ones: LDEV5143.cfc now parses clean and
    is at parity, every tag shape returns, and the kernel suite pins both on
    the kernel arm in a child process. The port first swept Lucee without
    that file (`repos/Lucee-nohang`); the fix round sweeps all of Lucee.

## Error incidence on the gate repos (wasm, per fragment)

| repo | bare script | `<cfscript>` | tag expressions | `<cfquery>` |
|---|---|---|---|---|
| fw1 | 6/233 (2.6%) | 0/1 | 0/52 | — |
| coldbox-platform | 9/485 (1.9%) | 0/131 | 0/93 | — |
| Preside-CMS | 15/1,099 (1.4%) | 15/823 (1.8%) | 0/570 | 0/4 |
| cfwheels | 26/1,984 (1.3%) | 3/241 (1.2%) | 0/163 | 0/69 |
| farcrycore | 1/2 | 0/216 | 7/635 (1.1%) | 3/768 (0.4%) |

## Results (gates on the final tree)

Windows 11 x64. Fix round (2026-12-01): rebased onto main `7c838508` (the grammar fix,
#3576), vendored grammars, not routed by default. Every kernel-arm gate below sets
`CODEGRAPH_KERNEL_LANGS` (`kernel-parity.mjs` and the review's emission-order comparison
route `all` themselves); the base arm for `compare-graphs` is a build of `7c838508` with its
kernel. The port's own first results were taken on base `10ac57e0` with the crate; where a
number did not change it is the same here.

**Gate repositories** (shallow clones, data only):

| repo | sha | CFML files | shape |
|---|---|---|---|
| fw1 | `12e248856b91d872eaa9dce5559bdc0e0ecbead2` | 311 | small, bare-script |
| coldbox-platform | `7680fe9ab984b8519330f23288d9c609f2a12881` | 672 | medium, bare-script heavy |
| Preside-CMS | `28b01bed2a3925496d1d0b2a5a8f7e82ca740d7b` | 1,802 | large, mixed (823 `<cfscript>` bodies) |
| cfwheels | `5a61007bfce8959cefac88283fb9166cf4ef0522` | 2,372 | large, bare-script |
| farcrycore | `fa63721d727e28832b55ea4b2baf8f2f8a128942` | 730 | legacy tag-based (768 `<cfquery>` bodies) |
| Lucee | `79375dc4ff4428802c4827ba6ba7b48b33b18c62` | 4,643 | test tickets: the most parse errors |

**Parity sweeps** (`scripts/kernel-parity.mjs <repo> --lang cfml`, every CFML file on
the engine path, kernel arm against `CODEGRAPH_KERNEL=0`, full objects in order):

| repo | files | diffs | files whose every part deferred | cfscript parts deferred | cfquery parts deferred |
|---|---|---|---|---|---|
| fw1 | 311 | 0 | 6 | 6 / 286 | — |
| coldbox-platform | 672 | 0 | 9 | 9 / 709 | — |
| Preside-CMS | 1,802 | 0 | 15 | 30 / 2,492 | 0 / 4 |
| cfwheels | 2,372 | 0 | 28 | 29 / 2,388 | 0 / 69 |
| farcrycore | 730 | 0 | 7 | 8 / 853 | 3 / 768 |
| Lucee (all of it) | 4,643 | 0 | 164 | 183 / 4,719 | 0 / 131 |

Lucee now includes `test/tickets/LDEV5143.cfc`, which finishes and parses clean on both arms
(one more cfscript part than the port's sweep without it, none more deferred). Every deferred
part is one the wasm grammar itself parses with an error: the port's fragment-level harvest
compared 7,569 parts of the first five repositories directly and the deferral count per
repository equalled the wasm `hasError` count exactly.

**Native trees against wasm trees, node for node** (every part the engine hands the kernel,
collected with the kernel's native call replaced by a recorder; the wasm tree from
web-tree-sitter, the native one from a console program compiled from
`codegraph-kernel/grammars/cfml` as `build.rs` compiles it; every node in preorder with its
field, kind, named and missing flags, start and end in UTF-16 units): the six gate
repositories, the review's eight (ContentBox, DocBox, MasaCMS, Taffy, TestBox, cfdocs,
commandbox, quick), the review's 111 inputs and 6,380 JavaScript-family files and the grammar
fix's `eof` and `fault2` inputs: 23,301 distinct parts, 13.1 million nodes, 17 trees differ
(Lucee 11, Preside-CMS 2, MasaCMS 2, coldbox-platform 1, commandbox 1). All 17 are error trees
on both arms, and a native parse of the same text as UTF-16 gives the wasm tree for every one:
tree-sitter's error recovery weighs costs in bytes, and the wasm arm parses UTF-16. The kernel
defers an error tree, so none reaches the graph. 1,519 non-ASCII probes: the same (14 error
trees of that kind; 0 with a UTF-16 native parse); with the platform C library's
wide-character functions instead of `cg_wctype.h`, 111 (Grammar provenance).

**The review's inputs, in emission order** (a review tool, not in this repository: the
engine's own path on both arms, every row compared in the order it is emitted, kernel calls
and deferrals counted): review `inputs` 111 files, 0 differences (283 kernel calls,
3 deferred); `jsfamily` 6,380 files, 0 (6,380 calls, 0 deferred); the grammar fix's `eof` 252
files, 0 (412 calls, 44 deferred) and `fault2` 74 files, 0 (146 calls, 26 deferred: every
query body holding a tag defers, and returns); commandbox 416, 0 (480 calls, 62 deferred);
MasaCMS 915, 0 (3,023 calls, 18 deferred); ContentBox 727, 0 (725 calls, 19 deferred).

**Full-index dumps** (`codegraph init -y` per arm, the kernel arm with
`CODEGRAPH_KERNEL_LANGS=cfscript,cfquery`, private HOME, own `CODEGRAPH_DIR`,
`dump-graph.mjs`, streamed sha256): byte-identical on fw1 (19,667 lines), coldbox-platform
(44,521), farcrycore (162,047) and Preside-CMS (196,594), the same hashes as the port's. Every
`init` and dump exited 0.

**Against the base** (`compare-graphs.mjs <main 7c838508>/dist dist fw1 coldbox-platform
farcrycore Preside-CMS __tests__/fixtures`): 5 the same, 0 differ, by default (nothing of
CFML routed), with `CODEGRAPH_KERNEL_LANGS=cfscript,cfquery`, and with `CODEGRAPH_KERNEL=0`.

**Large files** (`other-languages.mjs dist <size> cfml/script|cfml/tags`, the whole index,
median of 6 runs, kernel arm opted in / `CODEGRAPH_KERNEL=0`):

| size | cfml/script | cfml/tags |
|---|---|---|
| 0.3 MB | 1.1 / 1.2 s | 0.9 / 0.95 s |
| 1.2 MB | 3.0 / 3.25 s | 2.05 / 2.15 s |
| 3.9 MB | 6.2 / 6.7 s | 4.75 / 4.95 s |

Thirteen times the size costs 5-6 times the time on both arms (a fixed start-up share at
0.3 MB); the kernel arm is not slower. The port's extraction-only medians were 63 / 97,
276 / 345 and 850 / 1,108 ms for `cfml/script`.

**Speed and routing** (every CFML file on the engine path, `repo-speed-cfml2.cjs`, forced gc,
arms alternated, median of 7, opted in / reference): the port's six 1.17x-2.01x; the review's
eight ContentBox 1.20x, DocBox 1.11x, MasaCMS 0.79x, Taffy 1.41x, TestBox 1.60x, cfdocs 1.09x,
commandbox 0.93x, quick 1.56x. Re-measured on the final build: commandbox 1,008 / 960 ms
(0.95x), MasaCMS 15,683 / 11,983 ms (0.76x), MasaCMS without `core/templates/theme.zip.cfm`
4,050 / 5,077 ms (1.25x); not opted in, commandbox 945 / 936 ms (0.99x: both arms are the
reference path). The cause (review, `per-file-passes`): a part with a parse error pays a
native parse and then the wasm one. commandbox: 62 of its 480 kernel calls defer (12.9%, in 60
files); 197 ms of native parsing goes to parts that then defer, about what those files lose,
while files with no deferral gain 134 ms. MasaCMS: 18 of 3,023 calls defer, one of them
`theme.zip.cfm`, a 1.5 MB zip archive with a `.cfm` name, whose native parse takes 3.0 s
before it defers to 4.4 s of wasm. By the routing rule (2026-12-01) cfscript and cfquery are
therefore **not** in `DEFAULT_ROUTED`: reachable with `CODEGRAPH_KERNEL_LANGS=cfscript,cfquery`
(or `all`), pinned by kernel-cfml-parity.test.ts (not routed by default, the same result when
opted in), in `OPT_IN` of kernel-deep-nesting.test.ts, and with no changelog entry. Nothing
was tuned for it here.

**C runtime error mode** (Windows): a throwaway addon built as the kernel is, with the same
module-init call, failing a C `assert` on purpose inside `node.exe`: the error mode reads 1
(`_OUT_TO_STDERR`) after load; the assertion prints `Assertion failed: …, file …, line …` to
stderr and the process ends with exit code 0xC0000409 (`abort()` with `_CALL_REPORTFAULT`, a
fast fail), 3.8 s after the child was spawned (node start-up included); no dialog and no Windows Error Reporting process
appeared. node.exe links its own static C runtime and imports no `api-ms-win-crt-*`; the
kernel imports the dynamic UCRT, so the mode it sets reaches only modules on that UCRT.

**Regression gate, kernel suites, unit tests, clippy and the full suite:** in the commit
message (they run on the committed tree). The CFML kernel suite now also runs the two grammar
faults and 182 non-ASCII cases on the kernel arm in a child process under a deadline.

**macOS at landing** (2026-12-01, Apple silicon, clang: the review's own runs on the rebased
tree, kernel arm opted in). Build and kernel build clean; `cargo test --release` 81 passed, and
the walker's nine in a debug build, the wide-character trees among them. In emission order, 0
differences, with the same counts of kernel calls and deferrals as on Windows for every input:
the review's inputs (283 calls, 3 deferred), the JavaScript-family set (6,380, 0), the
`queryExecute` shapes (412, 44), the query bodies holding tags (146, 26), fw1 (286, 6),
coldbox-platform (709, 9), farcrycore (1,621, 11), commandbox (480, 62), ContentBox (725, 19),
MasaCMS (3,023, 18) and all of Lucee (4,850, 183; `kernel-parity.mjs`: cfscript 183 / 4,719,
cfquery 0 / 131, 164 files with every part deferred). `compare-graphs.mjs` against a build of
main (fw1, coldbox-platform, farcrycore, commandbox, `__tests__/fixtures`): 5 the same by
default and 5 opted in. `cg_wctype.h` against the wasm runtime, by a probe compiled from the
header as a scanner uses it: every code point and -1 equal. macOS's own C library in the C
locale counts 6 spaces and 52 letters (U+0085 no space, U+00E9 no letter), so the tables matter
there as they do against MSVC. 8,145 damaged inputs straight into the kernel (bare script, tag
files as cfscript and as cfquery text, TypeScript as cfscript): no crash, no error other than
a deferral or a parse-budget timeout. The kernel suites, the full suite and the regression
gate on macOS are in the pull request.
