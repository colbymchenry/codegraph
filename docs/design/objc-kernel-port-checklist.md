# Objective-C kernel port — the bug-for-bug checklist

**Status: SURVEY COMPLETE (2026-11-30); walker + gates below in §Results.
The walker is in the kernel and at parity, and Objective-C is ROUTED BY
DEFAULT since 2026-12-02, when the kernel began to read its trees with errors
itself (`kernel-error-trees.md`, Objective-C). §Routing records the decision
of 2026-12-01 that this replaced.** `CODEGRAPH_KERNEL=0` sends it to the
reference.
Update (2026-12-05): both extractors now index file-scope C-linkage function
prototypes and record function definitions' AST `static` storage class. The
prototype tests cover LF/CRLF, attributes, pointer returns and callback
exclusions; the remaining survey below describes the original port.

Survey basis: every TS-side branch an Objective-C file exercises, with
file:line anchors as of **`d322a6d3`** (the base, clean main). Every
grammar-shape claim was probed against the production wasm
(`node_modules/tree-sitter-wasms/out/tree-sitter-objc.wasm`) and every
extraction claim against the real `dist/` extractor (kit `probe/extract.cjs`,
`probe/cst.cjs`, `probe/allnodes.cjs`), not derived from reading alone. Read
WITH `docs/design/rust-kernel-migration-plan.md` (§0a recipe, §4 tracker row
"objc", §5 gates) and the precedent `ccpp-kernel-port-checklist.md` (the C
family, whose declaration paths Objective-C shares).

**Blocking findings: none.** Five facts shape the port:

1. **Objective-C is C plus four node kinds**: `class_interface` (the class),
   `protocol_declaration` (an interface of kind `protocol`),
   `method_definition` (named by its selector) and `property_declaration`,
   plus `message_expression` calls and the `class_implementation` visitNode
   hook. Its declaration, typedef, enum, struct/union and include paths are
   C's, through the same tree-sitter.ts branches with `objc` in or out of
   each language gate (§tree-sitter.ts branches).
2. **A `.mm` file reaches the kernel only in parts.** `extractFromSource`
   (tree-sitter.ts:11091) sends a `.mm` to `extractObjcpp`, which calls
   `extractWithGrammar` → `tryKernelExtract` for its C++ part (`cpp`, already
   routed), its Objective-C part and its message sends (`objc`), each with the
   other parts blanked to spaces; a `.mm` whose splitter finds no C++ goes to
   `extractWithGrammar` whole. The parse worker's undecoded fast path
   (`tryKernelExtractRaw` in parse-worker.ts) would read a `.mm` WHOLE as
   Objective-C, skipping the split — so this port makes the worker step aside
   for `.mm` (as it does for a C++ file that may define macro methods). With
   that, a `.mm`'s graph is byte-identical by construction: the walker is fed
   blanked Objective-C text, which parses and extracts as on the wasm arm.
3. **preParse stays TS-side and is offset-preserving.** Three rewrites,
   chained (objc.ts:183): `rewriteRctExternShims` (objc-rn-extern.ts:214 —
   `@interface RCT_EXTERN_MODULE(Name, Super)` → `@implementation` + blanks,
   bodiless RN macros blanked; every non-line-end UTF-16 unit replaced by one
   space), `rewriteFoundationEnumMacros` (c-cpp.ts:1879 — `typedef
   NS_ENUM(T, Name) {` → `        enum      Name  {`, line ends kept, the
   `enum` written over the macro's first four units), `blankLoneMacroLines`
   with `OBJC_LONE_MACROS` (c-cpp.ts:1471 — an ASCII macro replaced by spaces
   of its length). Each keeps the UTF-16 length and every `\n`/`\r`
   (probed over every `.m`/`.mm`/`.h` of the gate repos: preParse output
   length and line-end positions identical). `preParsedSource`
   (kernel/index.ts) applies `EXTRACTORS[language].preParse` before both
   kernel entry points, so `objc` needs no hoist change. **Stand-in check:**
   the rewrites write `@implementation` and `enum` where the file writes macro
   names. objc has no `readAsWritten`/`standInStored`/`signatureAsWritten`/
   `reExportAsWritten`, so the wasm extractor itself reads the REWRITTEN text
   (TreeSitterExtractor assigns `this.source = preParsed`, tree-sitter.ts
   :1172-1176) — both arms store the same bytes. No treatment needed.
4. **The grammar is route B (vendored C), no wasm change.** §Grammar prep.
5. **Error incidence is real and both-arm**: 6–8% of plain `.m`/`.h` on
   AFNetworking/SDWebImage, ~20–25% of react-native's `.m`/`.h`, and 74% of
   its `.mm` read whole (§Error incidence). Every erroring tree defers
   (`defer:`), so the hook's broken-implementation path is dead for the kernel
   (it needs an `ERROR` node, §The hook).

## Grammar prep (route B — vendored C, no wasm change)

`objc` is NOT in `VENDORED_WASM_LANGS` (grammars.ts:401): the wasm comes from
the npm package `tree-sitter-wasms` 0.1.13 (package-lock: `tree-sitter-wasms`
0.1.13, integrity `sha512-wT+cR6Dw…`), `out/tree-sitter-objc.wasm`, 7,708,264
bytes, sha256 `7c1b5bfdca7e64b6c63b6040bb7ba0afc347df116f9030ca32f8535d7377f6ff`.

- **Provenance.** tree-sitter-wasms' package.json names `tree-sitter-objc
  ^2.1.0` (only 2.1.0 exists in the 2.x line on npm) and `tree-sitter-cli
  ^0.20.8`; its pnpm-lock.yaml (Gregoor/tree-sitter-wasms main) resolves
  `tree-sitter-objc` to **2.1.0** with integrity `sha512-qAeeaZS5…7nIErA==`,
  which is the sha512 of the npm tarball `tree-sitter-objc-2.1.0.tgz`
  downloaded here (verified). cli 0.20.8's `build-wasm` compiles the
  package's checked-in `src/parser.c` without regenerating. The tarball's
  gitHead is amaanq/tree-sitter-objc **`dea2b2d6a1253c2f0f58b543c10d62edd2f860f2`**.
- **crates.io:** `tree-sitter-objc` 2.1.0 (checksum `a2c49742…`, vcs sha1
  `dea2b2d6…`) ships the SAME `src/parser.c` (sha256 identical) but depends on
  `tree-sitter ~0.20.10`, which the kernel's 0.25 cannot share — route A is
  out. The kernel vendors that release's `src/` instead:
  - `parser.c` `5e49451fb32c3b8668750762ce9a2b5ccc2c09115ebb0a1b1872ab3922a8dfb7`
    (**43,407,441 bytes** — under the 50 MB line; the biggest grammar in the
    tree, ABI 14, no external scanner)
  - `tree_sitter/parser.h` `83a7aebb8067b898fa0975e4c627148ec2407617865b42edc91537f6bf651591`
  - `LICENSE` (MIT, Amaan Qureshi) `099c44248f8cf353123211318680e93465587c005a4b3730ce8cb5334de043d6`
  (all LF, byte-copied from the npm tarball; identical in the crate tarball).
  At `codegraph-kernel/grammars/objc/`, compiled in `build.rs`.
- **Fingerprint and table identity with the shipped wasm.** ABI 14, **9,561
  states** (6,215 large), 567 symbols + 3 aliases = **570 node kinds**, **46
  fields**, no supertypes. The vendored parser.c built to wasm here
  (tree-sitter-cli 0.25.10 + emsdk 4.0.4, kit `grammar/build-wasm.ps1`)
  compared against the shipped wasm with web-tree-sitter (kit
  `probe/table-compare.cjs`, `probe/table-compare.out`): node-kind table
  (names, named, visible), field table and supertypes identical; **every
  `nextState(state, symbol)` of 9,561 × 570 identical and every state's
  lookahead set identical** (0/9,561 rows differ). Only the ABI-14 metadata
  read differs (garbage on both, an ABI-15 field). `kernel-grammar-parity`
  pins kinds and fields id by id.

## Extractor config (languages/objc.ts — 277 lines, all of it read)

| Hook | Behavior (probed) |
|---|---|
| preParse (:183) | the three rewrites above, TS-side |
| functionTypes `[function_definition]` | always `function` (methodTypes lacks it), even inside a class |
| classTypes `[class_interface]` | `class`, no body field → the node's own children are walked |
| methodTypes `[method_definition]` | `method` inside a class-like scope, else extractFunction → `function` |
| interfaceTypes `[protocol_declaration]`, interfaceKind `protocol` | kind `protocol`, which isInsideClassLikeNode does NOT count |
| struct/union/enum/enumMember/typeAlias/import types | C's (`struct_specifier`, `union_specifier`, `enum_specifier`, `enumerator`, `type_definition`, `preproc_include`) |
| callTypes `[call_expression, message_expression]` | §extractCall |
| variableTypes `[declaration]`, propertyTypes `[property_declaration]` | §dispatch |
| nameField `declarator`, bodyField `body`, paramsField `parameters` | as C |
| getReturnType = extractObjcReturnType (:68) | methods only: the first `type_identifier` under `method_type` (document order) that is not in OBJC_TYPE_QUALIFIERS (:44), unless it fails `/^[A-Za-z_]\w*$/` or is `void`/`id`/`instancetype`. Functions: undefined |
| isConst = isConstDeclaration (c-cpp.ts:45) | a DIRECT `type_qualifier` child reading `const` (`NSString *const k` is a variable) |
| resolveName (:210) | `extractObjcMethodName(node) ?? unnamedTypeVariableName(node)`: the selector (`greet`, `doThing:`, `doThing:with:` — identifier children, each with `:` when any `method_parameter` exists; `- (void)a:(int)x :(int)y` is `a:`), else an unnamed class-like specifier in a declaration's `type` takes its first declarator's name. NO `recoverSingleArgMacroDefinedName` (C's), NO `recoverMangledName` (C's) |
| getDeclarationWrapper = definingDeclaration (c-cpp.ts:205) | the declaration a struct/union/enum WITH a body is the `type` of documents it |
| extractPropertyName (:81) | first `struct_declaration` → first `struct_declarator` → down `declarator` fields or the first identifier/pointer_declarator child → identifier. A block property (`void (^cb)(int)`) names nothing |
| resolveBody (:216) | the `body` field, else the first named `compound_statement` child (method_definition has no fields) |
| resolveTypeAliasKind (:223) | the first enum/struct/union child WITH a body |
| isStatic (:233) | `/^\s*\+/` on ANY node's text: methods `+`/`-`, functions and properties `false` (explicit) |
| visitNode (:234) | §The hook |
| extractImport (:262) | `system_lib_string` minus `<`/`>`, else the string_literal's `string_content`; signature = the whole directive, JS-trimmed. `#import MACRO` and `@import X;` (module_import) extract nothing |

## The hook (objc.ts:234-261)

- `class_implementation`: the first named `identifier` child is the class
  name (a category's `(Cat)` is the `category` field's identifier, second).
  The class node is `ctx.nodes.find(n => n.name === name && n.kind ===
  'class')` — the FIRST class of that name minted so far in emission order —
  else `ctx.createNode('class', name, node, {})` (no docstring, no
  supertypes, no member refs). The kernel keeps a map of the first class row
  per name, filled in createNode (same answer, no scan). Only the
  `implementation_definition` children's named children are visited, with the
  class pushed; the `@implementation`'s ivar block is never walked. Returns
  true, so dispatchNode then runs `scanFnRefSubtree(node, 0)` over the WHOLE
  `@implementation` (tree-sitter.ts:1765) from the scope outside it (§fn-refs).
- `holdsBrokenImplementation` / `visitBrokenImplementations` (:114/:128):
  triggered only by a node whose `type === 'ERROR'` in a `.mm` file with an
  `@implementation` keyword child. An ERROR node makes `rootNode.hasError`
  true, so such a file always defers: **dead for the kernel** (not ported;
  the walker's header says so).

## tree-sitter.ts branches (anchors at `d322a6d3`)

| Line | Mechanism | Objective-C behavior |
|---|---|---|
| 1187 | `walkDeclaredTypes` | always true for objc (a struct/union/enum defined in a declaration's type is walked even in erroring files; irrelevant here, those defer) |
| 1749 | dispatchNode | hook first; then (c/cpp `preproc_function_def` constant — **objc out**: a `#define F(x)` mints nothing, its children walk); maybeCaptureFnRefs; the ladder |
| 1857 | functionTypes | extractFunction |
| 1874 | isClassTypeNode | class_interface → extractClass (no classifyClassNode) |
| 1900 | methodTypes | method_definition → extractMethod (no classifyMethodNode) |
| 1940 | interfaceTypes | protocol_declaration → extractInterface |
| 1945–1965 | struct/union/enum/typedef | extractStruct/Union/Enum/TypeAlias |
| 1967 | propertyTypes ∧ isInsideClassLikeNode | extractProperty; propertyBodies = [] → scanFnRefSubtree(whole declaration). In a `@protocol` (kind `protocol`, not class-like) it falls through: no node, children walked |
| 2006-2010 | variableTypes | `declaration` when NOT inside a class-like scope, OR `node.parent.type === 'implementation_definition'` (objc only): a file-scope declaration between `@implementation` and `@end` is a variable qualified under the class (`Foo::kImplKey`). The declared type (class-like with body) is visited first, then extractVariable, then scanFnRefSubtree skipping the walked type |
| 2135 | importTypes | extractImport (children still walked) |
| 2173 | callTypes | extractCall (children still walked) |
| 2235 | createNode | QN = stack names; the endLine extension for sibling bodies never fires (objc's bodies are children) |
| 2448 | isInsideClassLikeNode | class/struct/union/interface/trait/enum/module/enum_member — **not protocol** |
| 2482 | extractFunction | isExported `false \|\| false \|\| undefined` → undefined; isStatic false; returnType undefined (a method reaching here has one) |
| 2962 | extractClass | no body: `body = node`; extractInheritance; extractCMemberTypeRefs (objc in the gate, but a class_interface has no `name`/`body` field → no refs) |
| 3045 | extractMethod | outside a class → extractFunction (no object-literal parents in this grammar) |
| 3158 | extractInterface | kind `protocol`; extractInheritance finds nothing (protocol_reference_list is no clause kind) |
| 3202/3288 | extractAggregate / extractEnum | C's; member type refs (c-cpp.ts:112) from the struct/union, skipped for an unnamed member type (`isUnnamedMemberType`: no name ∧ parent `field_declaration`); an unnamed struct in an ivar (`instance_variable`/`struct_declaration` parent) DOES push refs |
| 3373 | extractProperty | signature = (first named child not modifier/identifier/accessor) text minus `^:\s*`, a space, the name: `(nonatomic, strong) name`; with no attributes the whole `struct_declaration` WITH its `;`: `NSArray<NSString *> *items; items`; multiple declarators: the first only |
| 4923 | extractVariable C/objc branch | no `function_definition` ancestor (hasFunctionAncestor:356 reads that kind only — a method body is not one); init/pointer/array declarators **and, for objc, a bare identifier** (uninitialized globals kept); `isExported: false`; signature `initSignature` (100 UTF-16 units, surrogate-safe) |
| 5101 | extractTypeAlias | C's; objc in the cAliasTypeNames gate (5208); `typedef void (^B)(int)` is named `(^B)`, `typedef int (*F)(int)` `(*F)` (no mangled-name net) |
| 5435 | extractImport | hook only; a hook miss returns (5503) |
| 5971 | extractCall | §extractCall |
| 7438 | extractStaticMemberRef | objc NOT in STATIC_MEMBER_LANGS (411): dead |
| 7827 | extractDecoratorsFor | dead: no decorator/annotation/marker_annotation/attribute/modifier_invocation/modifiers node is ever a direct child of a declaration in this grammar (`attribute` sits only under `attribute_declaration`), and the preceding-sibling loop considers decorator kinds only |
| 8252 | visitFunctionBody | maybeCaptureFnRefs; callTypes → extractCall; a NAMED nested function_definition → extractFunction; class_interface / struct / union / enum / protocol → extracted; everything else recursed (a `class_implementation`, `type_definition` or `method_definition` in a body is just walked) |
| 8582 | extractInheritance | `class_interface`: `superclass` field → `extends`; every `parameterized_arguments` child's entries' first type_identifier/identifier → `implements` (**the generic parameter of `@interface Foo<T>` included**). No other clause kind exists in this grammar (probed against node-types) |
| 9084/9106 | type annotations | objc not in TYPE_ANNOTATION_LANGUAGES: dead |
| 964/1514 | value refs | objc not in VALUE_REF_LANGS: dead |
| 438 | INSTANTIATION_KINDS | none occurs in this grammar: dead |

### extractCall (tree-sitter.ts:5971)

- The `name`/`object` method-invocation branch (6493) needs fields neither
  call kind has.
- **message_expression (6579):** the `method`-field named children joined
  with `:` each when ANY child is a `:` token, else the first keyword alone.
  Receiver not a message: its text (`self.items`, `@"s"`, `_name`), dropped
  for `self`/`super`; a receiver matching `/^[A-Z][A-Za-z0-9_]*$/` ALSO
  pushes a `references` ref to it, at the receiver, BEFORE the call. Receiver
  a message and the selector unary (`/^\w+$/`): when the inner receiver is a
  capitalized identifier, `Inner.selector().outer` (`Foo.alloc().init`),
  else the bare selector. Otherwise the bare selector. No literal-receiver
  skip on this branch (`@"literal".length` is emitted).
- **call_expression:** `function` field (or first named child). A
  `field_expression` (or `selector_expression`) callee: property = `field`
  (else namedChild(1)); receiver = `argument` (else namedChild(0)); a literal
  receiver emits nothing; an identifier receiver gives `recv.method` (bare for
  self/this/cls/super); any other receiver the bare method — objc is in NONE of
  the receiver-chain branches (no C `inner().method` re-encode). Any other
  callee: its text (a block literal's whole text, `^{ … }`).
- Then `/^\(\s*\*?\s*([A-Za-z_][\w.]*)\s*\)$/` normalizes `(*fp)` → `fp`.
  The template-argument strip and the local fn-pointer fan-out are c/cpp
  only. The ref sits at the call node.

### fn-refs (function-ref.ts:413, `cFamilySpec({ special: ['selector_expression'] })`)

Dispatch: argument_list (args), assignment_expression (rhs `right`, with the
`lhsLast == rhs` param-storage skip), init_declarator (varinit `value`),
initializer_list (list), initializer_pair (value `value`). idTypes
`identifier`; unwrap `pointer_expression` (`&` only); special
`selector_expression`: no `field`, so its first named child — an identifier's
text (`@selector(greet)` → `greet`); a multi-part selector has no named child
(`@selector(a:b:)` is all anonymous) → nothing. Message arguments are no
argument_list: `[x performSelector:@selector(y)]` captures nothing. Gate
(flush, 1353): same-file function/method names ∪ imported names
(`#import "Foo.h"` contributes `h` through QUALIFIED_IMPORT — a quirk shared
with C); `value`/`list` at FILE scope skip the gate. **The hook's re-scan**
(1765) walks the whole `@implementation` again from the outer scope, halting
only at function_definition (method_definition is no halt) and below depth
12: every method fn-ref within that depth is captured a second time from the
FILE, and file-scope value/list positions skip the gate. Dedup is per
`fromNodeId|name`, so both survive (pinned in the suite: `greet` from the
method and from the file).

### Docstrings (tree-sitter-helpers.ts:238)

Anchor = getDeclarationWrapper(node) ?? node, then climbed while the parent
is a DOCSTRING_WRAPPER_TYPES kind (163) — for Objective-C only
`implementation_definition`, so a method's comment (a sibling of its
`implementation_definition` inside `class_implementation`) is its docstring.
The run is the anchor's previous named siblings that are comments, cleaned
(cleanCommentMarkers:186, JS `trim`/`\s`) and joined with `\n`. The kernel
builds every node's comment run in one pass before the walk and keeps the
ancestor path itself (no `parent()` / `prev_named_sibling()` per node).

## Architecture decisions

1. **Walker:** `codegraph-kernel/src/objc.rs`, a new module (no shared code
   moved out of ccpp/: the C helpers it needs — cDeclaratorIdentifier,
   the member/alias type-name collectors, stripCppTemplateArgs — are copied).
2. **Ancestors and comment runs carried, not asked:** `anc` (the tree path,
   pushed on every descent including the hook's two-level jump and
   `visitNode(definedType)`), a count of `function_definition` ancestors
   (hasFunctionAncestor), and `doc_runs` (each node's preceding comment run,
   one cursor pass). Child scans go through a pool of reused cursors; no
   `named_child(i)` loops.
3. **JS text semantics spelled out:** JS whitespace for every trim and `\s`,
   ASCII for `\w`/`\d` (the shared util's `paren_conversion` uses the regex
   crate's Unicode `\w`; the walker uses its own).
4. **`.mm`:** the parse worker skips `tryKernelExtractRaw` for objc `.mm`
   (parse-worker.ts); `scripts/kernel-parity.mjs` compares a `.mm` on the
   engine path (extractFromSource, both arms) and counts its Objective-C
   kernel calls and deferrals.
5. **No wire-contract change.** buffers/textutil/docstring/ids/stack are
   untouched; parse_budget.rs gains one function (decision 6), nothing in it
   changed.
6. **A parse sure to hold an error stops (verification round 1).** A file
   that defers pays its native parse and then the wasm one, and here the two
   cost the same, so every deferral was a whole parse lost on the kernel arm
   (rn/legacy-bridge 28% slower at 3.9 MB). `parse_budget::parse_unless_in_error`
   adds to the deadline's progress callback a stop once
   `ParseState::has_error` is set: tree-sitter sets it when it pushes an error
   while every version of the parse is in error, and from there every tree it
   could build holds an ERROR or MISSING node, so the file would defer anyway.
   It is only ever a deferral (the wasm extractor reads the file). Measured
   against the wasm parse: over the 4,372 Objective-C files of the ten sweep
   repositories and the verifier's inputs, every kernel deferral is a wasm
   `hasError` and none the other way (76 of them stopped early). The flag is
   read at tree-sitter's progress reports (every 100 operations) and a later
   recovery that leaves a version outside an error clears it, so it does not
   catch an error recovered by inserting a MISSING token, an error late in
   the file, or a small file that ends between two reports. It removes the
   cost for React Native's `RCT_EXPORT_METHOD` modules (a 460 KB Big.m from
   rn/legacy-bridge: 427 ms of native parse to 1 ms) and little elsewhere
   (§Results).

## Error incidence (wasm `hasError` after preParse, kit `probe/incidence.mjs`)

| Repo | `.m` | objc `.h` | `.mm` read whole (no C++ found) | `.mm` with C++ (whole-file read) |
|---|---|---|---|---|
| AFNetworking `d9f589cc` | 3/49 (6.1%) | 2/25 (8.0%) | — | — |
| SDWebImage `c3ad5e1a` | 6/104 (5.8%) | 6/84 (7.1%) | — | — |
| react-native `1834cb64` packages/react-native | 12/61 (19.7%) | 63/262 (24.0%) | 126/171 (73.7%) | 79/81 (97.5%, but these are split) |

## Quirks preserved (follow-ups, fix on both sides together)

- A call whose callee is a call is named by the callee's full text, so an
  N-link `g()()()…` chain emits N `calls` refs whose names add up to N²
  characters (a 60 KB file of 30,000 links: a 900 MB arena on the kernel arm,
  whose walker reaches the end; the reference overflows the JS stack near
  2,150 links and still writes 2.2 GB through `codegraph init`). The arena is
  exactly those names plus 69 bytes (kit `tools/call-chain.mjs`), so nothing
  in the walker grows beyond the output. Fix on both sides (a cap on the
  callee text); pinned at 300 links in kernel-objc-parity.
- `@interface Foo<T>`'s generic parameter `T` becomes an `implements` ref.
- The hook's whole-subtree fn-ref re-scan double-captures method fn-refs from
  the file (and skips the gate for file-scope value/list positions there).
- `@property` in a `@protocol` mints no node (protocol is not class-like);
  a C declaration in a `@protocol` is a variable under it.
- A property's signature is its attribute list, or the whole
  `struct_declaration` including `;` and the name, then the name again.
- A block typedef / function-pointer typedef is named with its parentheses
  (`(^CompletionBlock)`, `(*ComparatorFn)`).
- A declaration in an `@interface` nested in a METHOD body is a variable
  (hasFunctionAncestor sees function_definition only).
- `#import "X.h"` puts `h` among the fn-ref gate's imported names.
- `[@"literal" length]` emits `@"literal".length` (the message branch has no
  literal-receiver skip).

## Gates

Per the port brief: kernel suites; parity sweeps on AFNetworking (small,
plain `.m`), SDWebImage (medium, plain `.m`), react-native
`packages/react-native` (large, `.mm`-heavy with real C++, `.h`-heavy);
full-init dump-diffs; compare-graphs against the base arm; large files
(`objc/members`, `objc/hex`, `objc/comments`); speed; regression gate; full
suite.

## Results

Walker `codegraph-kernel/src/objc.rs`, registered in `lib.rs` / `langs.rs`
/ `build.rs`; routed on request only at first (§Routing; by default since 2026-12-02);
the parse worker's undecoded path steps aside for `.mm`. First-run parity:
no walker fix was needed. Every gate below ran with Objective-C routed.

- **Parity sweeps — 0 diffs everywhere** (`scripts/kernel-parity.mjs
  --lang objc`; a `.mm` compared on the engine path):

  | Repo | Files (byte-parity) | Diffs | Deferred | Deferral = wasm hasError? |
  |---|---|---|---|---|
  | AFNetworking `d9f589cc` | 74 (69) | 0 | 5 (6.8%) | yes: 3 `.m` + 2 `.h` |
  | SDWebImage `c3ad5e1a` | 188 (176) | 0 | 12 (6.4%) | yes: 6 + 6 |
  | react-native `1834cb64` packages/react-native | 575 (500; all 252 `.mm` compared on the engine path) | 0 | 75 (13.0%); of all its Objective-C kernel calls, 250 of 627 deferred | yes: 12 `.m` + 63 `.h` |
  | FLEX `dac6130e` (extra) | 364 (341; 3 `.mm`) | 0 | 23 (6.3%); calls: 25 of 364 | yes: 21 + 2 |
  | Texture `d8aa8c79` (extra, `.mm`-heavy) | 808 (748; 264 `.mm`) | 0 | 60 (7.4%); calls: 176 of 817 | yes: 2 + 58 |

- **Full-init dump-diffs — byte-identical** (kernel arm vs
  `CODEGRAPH_KERNEL=0`, own `CODEGRAPH_DIR` and HOME, every exit 0):
  AFNetworking 8,460 lines, SDWebImage 17,443, react-native's
  packages/react-native copied out (5,126 files, 252 `.mm`) 414,805 lines
  (81,006 nodes / 192,616 edges / 136,550 refs / 4,629 files).
- **compare-graphs against the base build** (`arm-d322a6d3`, objc on wasm):
  same on AFNetworking, SDWebImage, packages/react-native and
  `__tests__/fixtures`; with `CODEGRAPH_KERNEL=0` too (AFNetworking,
  SDWebImage, fixtures).
- **preParse:** over every Objective-C file of the three repos (837; 143
  rewritten), output UTF-16 length and every line end identical.
- **Large files** (`other-languages.mjs`, whole index, kernel / reference):
  `objc/members` 1.2 / 1.6 s at 0.3 MB, 2.8 / 2.8 s at 1.2 MB, 7.2 / 7.4 s
  at 3.9 MB; `objc/hex` 0.4 / 0.5, 0.5 / 0.5, 0.6 / 0.6; `objc/comments`
  0.5 / 0.5, 0.5 / 0.6, 0.9 / 0.9. Extraction alone (tryKernelExtract vs
  the wasm extractor, median of 5): members 109 / 151, 443 / 668, 1,537 /
  2,277 ms (33,984 nodes; native parse ~0.75 s and walk ~0.75 s of it);
  hex 3 / 8, 13 / 29, 42 / 91 ms; comments 15 / 27, 49 / 90, 155 / 286 ms.
  Linear, and never slower.
- **Speed (Objective-C extraction as the parse worker runs it, median of 5
  interleaved):** AFNetworking 123 vs 155 ms (1.26×), SDWebImage 288 vs 352
  ms (1.22×), **packages/react-native 1,366 vs 1,054 ms (0.77×)**. The loss
  is the parser, not the walker: on this machine a native Objective-C parse
  costs about what the wasm one does (3.9 MB: ~700 vs ~600 ms; the C grammar
  measures the same here), and 40% of react-native's Objective-C kernel
  calls defer (both-arm parse errors, mostly `.mm` files read whole), each
  paying a native parse before the wasm one. Every category of file that
  does not defer is faster on the kernel arm. Keeping `.mm` on wasm would
  give 1,092 vs 1,014 ms (0.93×; its `.h` files defer at 24%). The whole
  index of packages/react-native, base build vs this port, interleaved ×3:
  24.3 vs 25.1 s median wall (rounds spread 23.5–26.3 s).
- **Verification round 1 (speed).** The verifier measured the loss on more
  inputs: rn/legacy-bridge at 3.9 MB 7.8 vs 6.1 s (its one `.m` defers),
  realm-swift 0.73×, YYKit 0.94×, iTerm2 1.04×. The parse now stops once it
  is sure to hold an error (decision 6). After it, the same measurements
  (worker path, median of 5 interleaved, kit `probe/speed-early-all.log`):
  AFNetworking 125 vs 166 ms (1.33×), SDWebImage 277 vs 297 (1.07×), iTerm2
  4,845 vs 5,042 (1.04×), YYKit 623 vs 556 (0.89×), packages/react-native
  1,286 vs 1,032 (0.80×), realm-swift 2,145 vs 1,612 (0.75×). Large files
  (whole index, kernel / reference, `probe/large-early-*.log`):
  rn/legacy-bridge 3.9 MB 4.9 / 5.0, 5.1 / 5.2, 5.0 / 5.0 s interleaved ×3
  (fixed: its native parse went from 427 ms to 1 ms); objc/members 1.1 / 1.3,
  2.0 / 2.5, 5.9 / 7.1 s; rn/turbomodule 3.9 MB 6.0 / 5.6, 5.6 / 5.6,
  6.0 / 5.8 s; **rn/paper-props 3.9 MB 6.0 / 4.6 s**: its one file, a view
  manager of `RCT_EXPORT_VIEW_PROPERTY(…)` lines, defers on a missing-token
  recovery, which the stop cannot see, and pays 0.9 s of native parse. What
  is left is every file whose error is recovered by a missing token or comes
  late in the file (realm-swift's 0.5–0.8 MB generated test files fail past
  line 500; YYKit's `YYSYNTH_DUMMY_CLASS(…)` lines are missing-token
  recoveries). On this machine the native parse costs what the wasm one does
  (Big.m 427 vs 408 ms; 52 deferring realm-swift files 482 vs 478 ms; kit
  `tools/parse-cost.mjs`), so each such file costs one parse more than on
  the reference arm, and the walk saves too little (clean `.m` in YYKit:
  166 vs 202 ms, parse included) to cover it where 20% or more of the files
  defer. Not fixable in the walker; the routing is the orchestrator's call
  (see the round-1 report, and §Routing for the decision).
- **Kernel suites:** 21 files, 366 tests (`kernel-objc-parity` 14: the
  routing pin (§Routing), torture
  `.m`, `.h`, CRLF and BOM variants, JS-whitespace docstrings, the `.mm`
  engine path with its kernel calls pinned, an indexed project on both arms,
  the worker's `.mm` exclusion, a defer pin, the early stop on a React
  Native bridge module (LF and CRLF) beside a missing-token deferral that
  runs to the end, and the call-chain quirk at 300 links). The bridge module
  is written in the test, not under `__tests__/fixtures`: node-id-kind.test.ts
  indexes that folder whole and requires every id to begin with its kind,
  which the React Native bridge's own `rn-export:` ids do not (by design,
  queries.ts `getOutgoingEdgesToKinds`; no fixture held a bridge module
  before). Rust: `objc::tests` (3: the stop,
  an unstopped parse builds the same tree with and without a deadline, every
  stop over the fixtures and error shapes is a tree with an error).
- **clippy** (`cargo clippy --release`): nothing in objc.rs; the crate's 31
  existing errors are in other walkers.
- **Regression gate** (`scripts/regression/gate.mjs dist`, through the
  Windows wrapper, `--full`): PASS, 172 projects, 171 growth cases (GRAPH,
  SPEED, GROWTH, ANSWERS), `expected.json` unchanged.

## Routing (2026-12-01)

**Superseded on 2026-12-02.** The kernel reads Objective-C trees with errors
itself now (`kernel-error-trees.md`, Objective-C), so no file is parsed by
both engines, and `objc` is in `DEFAULT_ROUTED`. What follows is the decision
as it stood, kept for its measurements.

The walker lands, at parity, and `objc` is **not** in `DEFAULT_ROUTED`
(`src/extraction/kernel/index.ts`): a default index extracts Objective-C on
the wasm path, as before the port. `CODEGRAPH_KERNEL_LANGS=objc` (or `all`)
routes it, and `scripts/kernel-parity.mjs` routes everything itself.

Why: a quarter to a third of real Objective-C files have parse errors, each
of those pays a native parse before the wasm one, and on this machine the
native parse costs about what the wasm parse does. Extraction measured
1.33× / 1.07× / 1.04× of the reference's speed on AFNetworking / SDWebImage
/ iTerm2 and 0.89× / 0.80× / 0.75× on YYKit / react-native / realm-swift
(§Results, verification round 1).

What would change it: the kernel extracting trees with errors itself (then
nothing is parsed twice), or a native parse clearly faster than the wasm
one. Either one, then the speed measurement above again, then `objc` joins
`DEFAULT_ROUTED`. The `.mm` step-aside in `parse-worker.ts` is already in
place for that day. `kernel-objc-parity.test.ts` pins both sides of the
decision (not routed in a clean environment; routed by name to the same
result), and `kernel-deep-nesting.test.ts` routes Objective-C explicitly
(`OPT_IN`) so its cases still reach the kernel.
