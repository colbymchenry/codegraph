# Solidity kernel port (rust-port milestone 1) — the bug-for-bug checklist

**Status: PORT COMPLETE (2026-11-30)** — walker `codegraph-kernel/src/solidity.rs`,
grammar vendored C under `codegraph-kernel/grammars/solidity/`,
`DEFAULT_ROUTED += solidity`. Results are in §Gate results at the end. Survey
basis: every TS-side branch a `.sol` file exercises, with `file:line` anchors as
of **`1dd70eb2`** (the base, clean main). Every behavior claim below was probed
against the real `dist/` extractor (`CODEGRAPH_KERNEL=0`, the shipped wasm);
the probe scripts and outputs live in the port kit `D:\cgwork\rkport\solidity\probes\`
(`probe.js` prints the tree with fields and the extraction; `p1.sol`/`p2.sol`
are the raw probes, `c1.sol`/`c2.sol` their parse-clean cuts;
`error-incidence.js` counts erroring files; `fingerprint-wasm.js` and
`compare-parserc.js` are the grammar provenance check). Read WITH
`docs/design/rust-kernel-migration-plan.md` (§0a recipe, §5 gates) and the
C# checklist (format precedent).

**Blocking findings: none.** No wire-contract change, no shared kernel module
touched, no `EXTRACTION_VERSION` bump, no wasm change.

## Grammar provenance (verified, not assumed)

- The shipped wasm is `node_modules/tree-sitter-wasms/out/tree-sitter-solidity.wasm`
  (tree-sitter-wasms 0.1.13; 423,940 bytes, sha256 `160745e4…2b6`). Solidity is
  NOT in `VENDORED_WASM_LANGS`; `grammars.ts:50` maps it to the package's file.
  The package's `package.json` pins
  `github:JoranHonig/tree-sitter-solidity#b239a95f94cfcc6e7b3e961bc73a28d55e214f02`
  (2024-03-12, ":bug: fix broken regex") — a PINNED git dependency, so the
  dart-style unpinned-ref hazard does not apply and the wasm stays where it is.
- Fingerprint of the wasm (web-tree-sitter 0.25.10): **ABI 14, 815 parse
  states, 512 node kinds, 33 fields.** That commit's checked-in `src/parser.c`
  declares `LANGUAGE_VERSION 14`, `STATE_COUNT 815`, `SYMBOL_COUNT 509 +
  ALIAS_COUNT 3 = 512`, `FIELD_COUNT 33`, `EXTERNAL_TOKEN_COUNT 0`. The
  `ts_symbol_names` and `ts_field_names` tables, compared id by id against the
  wasm's `nodeTypeForId` / `fieldNameForId`: **0 differences** (512 kinds, 33
  fields). The grammar has **no external scanner**.
- **Route B, vendored C.** crates.io carries 0.0.1–0.0.3 (2021, pins
  `tree-sitter 0.20`) and 1.2.2–1.2.13 (2024-04 on — all later than the pinned
  commit). 1.2.2's parser.c (sha256 `6e127e13…`) has 19 table differences from
  the wasm, 1.2.4's (`830a66d6…`) 179. None is sha- or table-identical.
- Vendored bytes are the upstream git blobs exactly (the clone's
  `core.autocrlf=true` checkout had rewritten them to CRLF — sha256 `3b342430…`
  — so the files were taken from `git cat-file blob`):
  - `src/parser.c` (blob `cce2fb4f`) sha256 `f247baf0dd98d45efe90220a6d49a0c6b2dcedbf2d642bb4169d44bf91e8ef03`, 2,140,109 bytes
  - `src/tree_sitter/parser.h` (blob `17b4fde9`) sha256 `8e819abdeba5866bf1aaf6e7b97522241c903d94a18395c6a75ed02984270ee8`
  - `LICENSE` (MIT, Joran Honig) sha256 `8844f0cc9b76b9c8a9d0251904eb7536b6bb9976e0ec577e8f27ab96d42523ef`
- `build.rs` compiles `grammars/solidity/parser.c` with the shas in a comment;
  `langs.rs` registers `tree_sitter_solidity` through the `LanguageFn` shim.
  `kernel-grammar-parity.test.ts` now has a `solidity` row (ABI + node-kind +
  field tables, id by id) and passes. Nothing upstream was executed: no
  `tree-sitter generate` was needed.

## Architecture decisions

1. **One walker module**, `codegraph-kernel/src/solidity.rs`, structured like
   `rlang.rs` (file node + hook + generic ladder + body walker). Per-file
   `has_error()` → `defer:`, like every walker. *(Since 2026-12-02 a tree
   with an error is read too: policy `All`, see
   `docs/design/kernel-error-trees.md`, Solidity.)*
2. **No preParse, no POST_PASS, no framework `extract()` hook.** `solidity.ts`
   has no `preParse`, and no resolver under `src/resolution/frameworks/` lists
   solidity, so every `.sol` file can ride the raw buffers-to-store transport.
3. **Solidity is a member of none of the shared language sets**
   (tree-sitter.ts: `VALUE_REF_LANGS` :964, `TYPE_ANNOTATION_LANGUAGES` :9084,
   `STATIC_MEMBER_LANGS` :411, `TS_JS_CHAIN_LANGUAGES`, `CLASS_EXPRESSION_LANGUAGES`;
   no `FN_REF_SPECS` entry in function-ref.ts; `commonJsRequireRefs` is
   TS/JS-only). So `flushValueRefs`, `flushFnRefCandidates`,
   `scanFnRefSubtree`, `maybeCaptureFnRefs`, `extractTypeAnnotations`,
   `extractStaticMemberRef`, the object-literal owners
   (`ownsObjectLiterals` :3644 is TS/JS-only, so `extractAssignedObjectOwner`
   :4065 on every `assignment_expression` is a no-op) and
   `visitParameterDefaults` all do nothing. Nothing is ported for them.
4. **Unreachable reference branches defer instead of being guessed.** The
   generic `extractClass`/`extractInterface`/`extractStruct`/`extractEnum` are
   reached only when the hook declines a contract/library/interface with no
   `name` field — the grammar requires one, so only a broken tree (already
   deferred) has that shape. Same for a declaration inside a function body
   (the grammar's `_statement` holds none), an anonymous-class body, Go/Scala
   instantiation shapes and declarator children of a field. The walker sets
   an `unsupported` flag on any of them and returns `defer:` for the file, so
   a future grammar that produces one gets the wasm path, never a guess.
   *(Since 2026-12-02 the generic extractors and the body walker's
   structural branches are ported instead, and the `unsupported` flag is
   gone; the Go/Scala, anonymous-class and declarator branches name kinds the
   grammar's symbol table does not have.)*
5. **Deferral expectations** (measured with `probes/error-incidence.js`, the
   wasm parser): v3-core **0/69**, openzeppelin-contracts **60/457 = 13.1%**,
   chainlink-evm **21/695 = 3.0%**, optimism contracts-bedrock **9/516 = 1.7%**,
   the solc compiler's own semantic/syntax tests **859/5,229**. The error class
   is the 2024 grammar's lag behind the language: named mapping parameters
   (`mapping(bytes32 role => RoleData)`, Solidity 0.8.18 — OZ's dominant
   cause), file-level `event` (0.8.22), `using {f} for T global`, `fallback(…)
   returns (…)`. Every one errors on BOTH arms and defers by policy; sweeps
   over OZ-style code take `--max-deferral 0.2`. *(Since 2026-12-02 none of
   them defers: the kernel reads those trees.)*
6. **An arena budget, then `defer:`** (verification round 1, finding 1). A
   call's callee and an instantiation's constructor are a subtree's text, so
   nesting makes every level copy the whole remaining chain:
   `f{value: 1}{value: 1}…()` with D levels asked for about 11·D²/2 bytes
   (D = 10,000: a 500 MB arena; D = 200,000, a 2.2 MB file: a 32 GB
   allocation that aborted the process), and curried `f()()()…` 2 bytes a
   level. *(Since #3797 a plain or curried chain is stored as `(...)` and its
   last steps in every language but Pascal, so it no longer grows this way;
   call options and nested calls still do.)* The reference keeps those names as
   slices of the source and
   overflows its own stack near depth 2,150. The walker checks the arena at
   the head of every visited node and defers once it passes 64 MiB plus 32
   bytes per source byte (capped at 3 GiB, inside the `u32` offsets), so such a
   file takes the reference's own result. Real code never comes near it: over
   the four gate repos' 1,647 clean files the arena is at most 2.3 times the
   source and 124 KB at most; generated declaration-dense files reach about 10
   times (`fix/arena-ratio.mjs`, `fix/dense.mjs` in the kit). The same
   quadratic class exists in walkers that already landed (python, lua, r,
   scala for curried calls, java for chained calls): a shared guard is an
   orchestrator decision, so this one is local to `solidity.rs`. **The budget
   counts every byte the arena holds, not only call text** (verification round
   2, finding 3): a clean file whose names are absurdly long can pass it
   through qualified names, which repeat a container's name once per member
   (N members of a container named with L characters store about N·L bytes,
   up to the square of the file's size). The verifier's 54 KB file, an enum
   named with 20,000 characters holding 5,000 values, asks for about 100 MB
   and defers; the indexed result is then the reference's own and identical
   to what the kernel would have stored. This is the valve doing its job on
   input whose memory grows with the square of its size, and it is the same
   rule the orchestrator set for the shared budget (every `Arena::put`), so
   it is kept. No real identifier comes near it.
7. **A signature cut through a surrogate pair ends in U+FFFD** (verification
   round 1, finding 2). `.slice(0, 200)` keeps a lone high surrogate, which
   the UTF-8 wire cannot carry and which SQLite stores as U+FFFD. The shared
   `slice_utf16` stops a unit short instead (its comment says the surrogate
   never round-trips; it does, as U+FFFD), which left the stored row one
   character short. `js_slice_stored` appends U+FFFD, so the stored rows are
   byte-identical; the in-memory object still differs (`�` against
   `\uD83D`), which no UTF-8 wire can avoid. lua.rs, rlang.rs and tsjs use the
   shared helper unchanged and keep the old divergence.
8. **Doc comments are cleaned with JavaScript's whitespace** (verification
   round 2, finding 1). The shared `docstring.rs` trims with Rust's
   `str::trim` and matches the regex crate's `\s`, which count U+0085 as a
   space and U+FEFF as none, the reverse of JS: `/// a<U+0085>` stored `a`
   (reference `a<U+0085>`), `/// b<U+FEFF>` stored `b<U+FEFF>` (reference
   `b`), and `//<U+0085>* c` stored `c` (reference `<U+0085>* c`, because JS
   `\s?` does not take the NEL and the star rule then cannot fire). Shared
   modules are out of a port's scope, so `solidity.rs` has a local
   docstring (the comment run is carried by the walk, decision 11) and a
   local `clean_comment_markers` with JS `trim()`,
   JS `\s` and JS multiline `^` (after `\n`, `\r`, U+2028, U+2029), modelled
   on erlang.rs's and keeping all four block-opener branches. The
   orchestrator's shared-hardening package moves the shared module to the JS
   set; this copy can go then.
9. **Instantiation names come from a punctuation index** (verification round
   2, finding 2). extractInstantiation cuts the constructor's text at its
   first `<` and after its last `.` or `::`. On a call-option chain each
   level's constructor is the whole remaining chain, so scanning it per level
   was quadratic in time even where the stored name stayed short (`x =
   f{value: a.b}{value: a.b}…;` names `b}` at every level, so the arena
   budget never fired): 192 KB took 648 ms against 101 ms for the parse. The
   walker now builds, on the file's first instantiation, the sorted byte
   positions of every `<`, `.` and `::` (overlapping `:::` included), and
   finds each cut by binary search inside the constructor's byte range: 192
   KB now takes 101 ms (parse 74 ms; reference 238 ms), 48 KB 26 ms.
10. **One tree cursor serves the whole walk** (verification round 2, finding
    4). `visit`, `visit_body`, the struct/enum and contract hooks, the
    modifier-invocation scan, `extract_field`, `extract_variable` and the
    anonymous-class-body check move one cursor down and back up
    (`for_each_named_child`, `goto_child`), so no `TreeCursor` or child list
    is allocated per visited node. A function's body is reached by moving the
    cursor to the `body` field's node. Per-declaration helpers that read a few
    children (`extract_name`, `signature`, `visibility`,
    `fallback_receive_name`, `last_identifier`) keep a cursor of their own:
    one per symbol, like the strings each symbol stores.
11. **A declaration's comment run is carried by the child scan** (verification
    round 3, finding 1). getPrecedingDocstring climbs the DOCSTRING_WRAPPER
    parents and then follows `previousNamedSibling` while it is a comment. In
    native tree-sitter each `parent()` and `prev_named_sibling()` call scans
    the parent's children, so a run of N comments before one declaration cost
    about N²/2 child steps: 20,000 `///` lines took 10.7 s against the
    reference's 2.0 s, 80,000 (1 MB) 180 s against 35 s. `visit_children`
    (which replaces the generic child loop in `visit` and the contract,
    struct and enum hooks) keeps the comment named children seen since the
    last other named child on one stack shared by the whole walk, each scan
    owning the part above where it started, and records the run in front of
    the child it visits. Every extractor reads its docstring before visiting
    anything below the node, so `docstring()` takes that run when it is the
    node's; any other caller, and a parent of a wrapper kind (no Solidity
    declaration has one), falls back to the reference's own walk. A debug
    build asserts the two agree on every declaration. Now 20,000 lines take
    17 ms and 80,000 take 78 ms. The shared `docstring.rs` walk still has
    this cost for every other kernel language (Java: 5,000 `//` lines before
    a method, kernel 904 ms against 171 ms).

## Extractor config (languages/solidity.ts — 276 lines, read whole)

functionTypes=[`function_definition`, `modifier_definition`];
classTypes=[`contract_declaration`, `library_declaration`];
methodTypes=[`function_definition`, `modifier_definition`,
`constructor_definition`, `fallback_receive_definition`];
interfaceTypes=[`interface_declaration`]; structTypes=[`struct_declaration`];
enumTypes=[`enum_declaration`]; enumMemberTypes=[];
typeAliasTypes=[`user_defined_type_definition`]; importTypes=[`import_directive`];
callTypes=[`call_expression`, `emit_statement`, `revert_statement`,
`modifier_invocation`]; variableTypes=[`state_variable_declaration`,
`constant_variable_declaration`]; fieldTypes=[`state_variable_declaration`,
`struct_member`]. nameField `name`, bodyField `body`.

Hooks present (each ported):
- **resolveName** (:86) — `constructor_definition` → `constructor`;
  `fallback_receive_definition` → `fallbackReceiveName` (:43): the first child,
  named or not, whose text is `fallback` or `receive`, else `fallback` (the
  old nameless `function() external payable {}` form, probed: a
  fallback_receive_definition whose keyword is `function` → `fallback`).
- **getSignature** (:92) — `(<direct parameter texts joined ", ">)` then the
  LAST `visibility`, `state_mutability` and return-type texts, space-joined.
  Parameter texts are raw source (a multi-line parameter keeps its newlines
  and comments). Constructors' `internal`/`public`/`payable` are anonymous
  tokens → `(params)` only. Modifiers with no parens → `()`. Field names via
  `fieldNameForNamedChild`; the only field that matters (`return_type`) only
  ever sits on `return_type_definition`, so the kernel reads it from the
  cursor. The hook runs for functions and methods only.
- **getVisibility** (:123) — first `visibility` child: public/external →
  `public`, private, internal. Read by functions, methods, fields.
- **isConst** (:138) — `constant_variable_declaration` → `constant` kind in
  extractVariable (extractField's const kind is Java/C#-only).
- **visitNode** (:140) — see the hook section below.
- **extractImport** (:260) — signature = trimmed node text; moduleName = the
  `source` field's `string_literal` descendant's text, else the `source`
  text (probed: the `string` source holds only quote tokens, never a
  `string_literal`), `.replace(/^["']|["']$/g,'').trim()` (JS trim — the kernel
  uses the JS whitespace set). Empty → null → no node (the generic fallback is
  skipped because a hook exists). `import ' ./spaced.sol ';` → `./spaced.sol`.

Hooks absent: getReceiverType, isExported (→ functions' `isExported` is
`false || false || undefined` = absent; variables' is `?? false` = false),
isStatic (fields get `isStatic: false`, functions nothing), isAsync,
isAbstract, getReturnType, extractModifiers, resolveBody, classifyClassNode,
classifyMethodNode, extractBareCall, extractMemberRead, getBodyDocstring,
getDeclarationWrapper, docstring options (defaults: no stepOver, no skip).

## The visitNode hook (dispatchNode :1749, called first for EVERY node)

| Node | Behavior (probed) |
|---|---|
| `contract_declaration` / `library_declaration` / `interface_declaration` | No `name` → return false (generic path; unreachable in a clean tree — §arch-4). Else `createNode('class'|'interface', name, node)` with **no extras: no docstring, no visibility**; one `extends` ref per `inheritance_specifier` ancestor, named by the LAST `identifier` descendant of the `ancestor` (`Base.Nested` → `Nested`), at the declaration's start (an `abstract contract` starts at `abstract`); then the `body`'s named children visited with the node pushed. **Inheritance arguments (`is B(1, makeArg())`) are never walked.** Interface ancestors are `extends` too. |
| `struct_declaration` / `enum_declaration` | `createNode('struct'|'enum')`, no extras; every named child visited with it pushed (the `child === nameNode` skip compares two web-tree-sitter wrapper objects — never equal — so the name identifier is visited too, a no-op). `struct_member` → extractField (fieldTypes, struct is class-like). |
| `enum_value` | `createNode('enum_member', text, node)`. |
| `event_definition` / `error_declaration` | `createNode('field', name, node, {signature: text.trim().slice(0,200)})` — UTF-16 units; no docstring. File-level `error` works; file-level `event` is a parse error on this grammar. |
| everything else | false → the ladder. |

## The generic ladder (dispatchNode :1749-2229)

| Node | Branch | Behavior |
|---|---|---|
| `function_definition` / `modifier_definition` | functionTypes :1857 | inside class-like → extractMethod :3045, else extractFunction :2482; skipChildren |
| `constructor_definition` / `fallback_receive_definition` | methodTypes :1900 | extractMethod (always inside a contract) |
| `user_defined_type_definition` | typeAliasTypes :1963 → extractTypeAlias :5101 | `type_alias` node {docstring}, returns false → children visited (no-ops). Inside a contract: QN `Contract::Price`. |
| `state_variable_declaration` (in a contract) / `struct_member` | fieldTypes :1988 → extractField :3495 | no declarator/property_element children in this grammar → the fallback: ONE `field` named by `name`, spanning the declaration, {docstring, visibility, isStatic:false}. **The initializer is never walked** (`= computeSupply()` loses its call). |
| `constant_variable_declaration` (top level) | variableTypes :2007 → extractVariable :4588, generic fallback :4981 | one node per DIRECT `identifier` child, positioned at that identifier, {docstring of the declaration, isExported:false}, kind `constant`. **A bare-identifier value is a direct child: `uint constant ALIAS = MAX;` mints a SECOND `constant` named `MAX` at the value** (PRESERVE). No initializer walk. |
| `import_directive` | importTypes :2135 → extractImport :5435 | hook → import node {signature} + `imports` ref from the stack top (the file); children still visited |
| `call_expression` / `emit_statement` / `revert_statement` / `modifier_invocation` | callTypes :2173 → extractCall :5971 | children still visited. At declaration level these are never reached in practice (initializers and headers are not walked). |
| `new_expression` / `struct_expression` | INSTANTIATION_KINDS :438/:2183 → extractInstantiation :7249 | + findAnonymousClassBody (never in this grammar) |

`using_directive`, `pragma_directive`, `comment`, `inheritance_specifier` etc.:
no branch, children visited, nothing emitted.

## Node creation, ids, qualified names

createNode :2235 — id `NodeIdAllocator.generate(file, kind, name, row+1, col)`
(a later distinct column on the same legacy id gets `:col`, pinned by the new
`kernel-node-id-parity` row); endLine is the node's (no resolveBody); contains
edge from the stack top; QN = non-file stack names joined `::`
(buildQualifiedName :2394). File node: `source.split('\n').length` lines,
isExported false. isInsideClassLikeNode :2448: class/struct/interface/enum
(contract, library, interface, struct and enum are all class-like here).

## extractFunction / extractMethod

- name via extractName (resolveName → `name` field → first identifier-like
  child → `<anonymous>`). extractFunction skips `<anonymous>` but still walks the
  body; extractMethod has no such check.
- extras: docstring (docstringFor :931 → getPrecedingDocstring defaults),
  signature (hook), visibility (hook). Nothing else is present.
- **extractDecoratorsFor :7827, the #1170 branch :7853**: each direct
  `modifier_invocation` child whose `namedChild(0)` is an `identifier` emits
  `calls <identifier>` from the function, at the invocation's start — so
  `onlyOwner`, `onlyAdmin(to)`, and base-constructor invocations
  `ERC20(name_, "TOK")` are call hops. **A dotted modifier `Base.mod` names
  `Base`** (its first identifier — PRESERVE). **Modifier arguments are never
  walked** (`onlyAdmin(getAdmin())` loses `getAdmin`). These refs precede the
  body's.
- body (`function_body`) → visitFunctionBody :8252. Interface/abstract
  functions without a body mint the node and walk nothing.

## The body walker (visitFunctionBody :8252)

Only two branches can fire: callTypes → extractCall (children still walked)
and INSTANTIATION_KINDS → extractInstantiation. Then the named children.
Nested function/class-like declarations cannot occur (§arch-4). Yul
(`assembly { … }`) produces `yul_function_call`, not a call type — no refs.

## extractCall — the generic path (:6481-7220)

No `method_invocation`/`member_call_expression`/`message_expression` here.
`func = function field || namedChild(0)`:
- `call_expression` → its `function`.
- `emit_statement` → `namedChild(0)` = the event (`name` field) — **or a
  comment written before it: `emit /*c*/ Ev()` calls `/*c*/`** (PRESERVE).
- `revert_statement` → `namedChild(0)`: the `error` field (`Unauthorized`,
  `Lib.Err2` → `Lib.Err2`), or — **`revert("bad")` parses `error:
  parenthesized_expression` → callee `("bad")`; `revert()` → the
  `revert_arguments` → `()`; `revert(reason)` → `(reason)` → the paren
  conversion → `reason`; `revert(reason())` → `(reason())` plus the inner
  `reason`; a leading comment is the callee** (all PRESERVE).
- `member_expression` callee: property text; receiver = `object`. A
  LITERAL_RECEIVER_TYPES receiver (`"abc".toSlice()`) emits NOTHING; an
  `identifier` receiver gives `recv.method` except `self`/`this`/`cls`/`super`
  (`self.go()` and `cls.go()` → bare `go` — the Python/Ruby skip list applies
  to Solidity too); any other receiver (`IERC20(to).transfer`, `a.b.c()`,
  `arr[0].push`, `string.concat` — `primitive_type`) → the bare method name.
  None of the language-gated chain encodings apply.
- any other callee → its raw text: **`new Token("x")` → `calls "new Token"`**
  (beside the `new_expression`'s `instantiates Token`), **call options
  `t.helper{value: 1}()` → `calls "t.helper{value: 1}"`** (beside the
  `struct_expression`'s `instantiates helper`), `(helperFn)(1)` → `helperFn`.
- paren conversion `/^\(\s*\*?\s*([A-Za-z_][\w.]*)\s*\)$/` (:7169) — ported as
  a hand matcher with JS `\s` and ASCII `\w` (the regex crate's are Unicode).
- ref at the call node's start (emit/revert: the statement's start).
- `type_cast_expression` (`address(0)`, `bytes("x")`) and
  `payable_conversion_expression` (`payable(x)`) are not calls.

## extractInstantiation (:7249)

`constructor || type || name || namedChild(0)` → text, cut at a `<` past
index 0, the segment after the last `.`/`::` (one leading `:`/`.` dropped),
JS-trimmed. `new uint[](3)` → `uint[]`; `new Lib.Thing()` parses as a member
call on `new Lib` → `instantiates Lib` + `calls Thing`; `new
Token{salt: s}("y")` → `calls "new Token{salt: s}"`, `instantiates "new
Token"` (the struct_expression's `type` is the new_expression, no dot) and
`instantiates Token`.

## Docstrings

getPrecedingDocstring with defaults (the comment run carried by the walk —
architecture decision 11 — with a local cleaner that uses JS whitespace —
decision 8): the run of comment siblings before the node, cleaned and
joined. Solidity
gets docstrings on functions, methods, fields (state variables, struct
members), top-level constants (one shared docstring for both twin nodes) and
type aliases — never on contracts, structs, enums, events, errors or imports.
A trailing comment on the previous declaration's line is the next one's
docstring (`uint x; // trailing` documents the line below) — PRESERVE. CRLF
`///` and `/** */` runs are pinned by the CRLF fixture variant.

## Quirks preserved (each pinned by the parity suite; follow-up candidates for both sides)

1. Contract/library/interface/struct/enum nodes carry no docstring and no
   visibility (the hook's createNode passes no extras).
2. State-variable and top-level-constant initializers, inheritance arguments
   and modifier arguments are never walked — their calls are lost.
3. A top-level constant whose value is a bare identifier mints a second
   `constant` node named after that identifier.
4. `revert("msg")` / `revert()` / `revert(x)` emit calls named `("msg")` /
   `()` / `x`.
5. A comment before an emitted event or a revert's error becomes the callee.
6. Call options (`{value: …}`, `{salt: …}`) produce a raw-text callee and an
   `instantiates` ref to the called member's name.
7. `new T(...)` emits `calls "new T"` as well as `instantiates T`.
8. A dotted modifier (`Base.mod`) emits `calls Base`.
9. `self.` and `cls.` receivers are dropped like `this.`/`super.`.
10. The 2024 grammar fails on post-0.8.18 syntax (named mapping parameters,
    file-level events, `using … global`, fallback `returns`) — such files
    defer and take the wasm path's error-recovered result, as before.

## Gate results (2026-11-30, Windows 11 x64, base `1dd70eb2`)

- **Build:** `npm run build` and `bash scripts/build-kernel.sh` clean (the
  three warnings are pre-existing, in go.rs and rustlang.rs). `cargo clippy
  --release`: no finding in `solidity.rs` (the crate's 31 `deny(clippy::all)`
  errors are all pre-existing, in other walkers and shared modules).
- **Kernel suites:** `CODEGRAPH_KERNEL_EXPECT=1 npx vitest run
  __tests__/kernel-*.test.ts` — 20 files, 351 tests, all green (base: 19 / 342).
- **Parity sweeps** (`scripts/kernel-parity.mjs --lang solidity`), 0 diffs
  everywhere, order-sensitive:

  | Repo | sha | compared | diffs | deferred |
  |---|---|---|---|---|
  | Uniswap/v3-core (small) | `5ea68a77` | 69/69 | 0 | 0 (0.0%) |
  | OpenZeppelin/openzeppelin-contracts (medium) | `49b5ab95` | 397/457 | 0 | 60 (13.1%) |
  | smartcontractkit/chainlink-evm `contracts/` (large) | `52bfc076` | 674/695 | 0 | 21 (3.0%) |
  | ethereum-optimism/optimism `contracts-bedrock` src/test/scripts | `64addfe4` | 507/516 | 0 | 9 (1.7%) |
  | ethereum/solidity `test/libsolidity` semantic+syntax tests | `6aaca585` | 4,370/5,229 | 0 | 859 (16.4%) |

  Every deferral count equals the wasm parser's own `hasError` count for the
  same files (`probes/error-incidence.js`: 0, 60, 21, 9) — the walker never
  bails on a clean tree.
- **Full-index dumps** (`codegraph init -y` per arm, `CODEGRAPH_KERNEL=0` for
  the reference, private HOME, every CLI step exit 0): v3-core 8,205 lines,
  openzeppelin-contracts 65,150, chainlink-evm 73,552, optimism 88,608 — all
  byte-identical.
- **Against the base** (`compare-graphs.mjs main-arm/dist dist` on v3-core,
  openzeppelin-contracts, chainlink-evm, `__tests__/fixtures`): 4 the same, 0
  differ, both with the kernel on and with `CODEGRAPH_KERNEL=0`.
- **Large files** (`other-languages.mjs`, two interleaved rounds, kernel /
  reference seconds at 0.3 / 1.2 / 3.9 MB): `solidity/members` 1.1–1.2 /
  3.5–3.7 / 6.9–8.0 against 1.3 / 3.9–4.1 / 8.1–8.5; `solidity/comments`
  0.4 / 0.5–0.6 / 0.7 against 0.5 / 0.6 / 0.9; `solidity/hex` 0.5–0.6 / 0.9 /
  1.7–1.9 against 0.6 / 0.7–0.9 / 1.5. All grow linearly. The hex case is the
  one where the kernel arm is slower (0.2–0.4 s at 3.9 MB): the grammar lexes
  a `hex"…"` literal as one hidden token per two hex digits (about two million
  tokens at 3.9 MB), and the native tree-sitter parse of that token stream
  alone takes 1.3–2.0 s against the wasm parser's 1.0–1.3 s on this machine
  (`probes/hex-parse-both.js`, the file made to error so only the parse
  runs). The walker adds nothing measurable. The same native-versus-wasm gap
  shows on a token-dense TypeScript file, a language routed to the kernel
  since R3 (`probes/dense-parse-both.js`), so it is the native runtime on this
  platform, not this port.
- **Speed** on chainlink-evm (695 files), three interleaved rounds:
  extraction in process 652 / 674 / 691 ms on the kernel arm against 808 /
  827 / 778 ms on the reference (median 674 against 808); full `init` wall
  4.9–6.9 s against 5.2–5.9 s (median 5.3 against 5.7).
- **Regression gate and full suite:** results in the commit message of this
  port.

### Verification round 1 (independent verifier; fixes re-gated on the final tree)

- **Finding 1, nested call options grow the arena with the square of the
  depth — FIXED** (architecture decision 6). Before: D = 10,000 call-option
  levels, a 100 KB file, took 840 MB RSS for a 500 MB arena; D = 200,000
  aborted the process. After: D = 10,000 and 20,000, and 10,000 curried calls,
  defer at about 155 MB peak RSS; D = 2,000 still returns (20 MB arena, 71 MB
  RSS). Pinned by `nested_call_options_defer_instead_of_growing_the_arena`
  (Rust) and two parity-suite tests (deep chains defer, shallow chains of 300
  keep strict parity).
- **Finding 2, a signature cut through a surrogate pair — FIXED at the
  database** (architecture decision 7). The full-index dumps of the
  verifier's two inputs are byte-identical, U+FFFD in both; pinned by
  `__tests__/fixtures/kernel-parity/solidity-surrogate-cut.sol` against
  `node:sqlite` itself, and `compare-graphs.mjs` against the base now covers
  it under `__tests__/fixtures`.
- **Finding 3, `solidity/hex` at 3.9 MB is slower on the kernel arm —
  reproduces, not a walker defect.** Split in process (`fix/hex-split.mjs`,
  five interleaved rounds, medians): kernel extraction 1,369 ms against
  1,304 ms for the native parse alone (the file made to error), so the walk
  costs nothing measurable; the wasm parse alone takes 869 ms and the whole
  reference extraction 864 ms. The parse budget is not the cause (the
  unbudgeted parse is 1,446 ms). The same gap shows on the base build, before
  this port, for a token-dense TypeScript file (native 1.6–1.9 s, wasm
  1.1–1.4 s), so it belongs to the native tree-sitter runtime on Windows and
  needs a kernel-wide answer, not a Solidity one.
- **Re-gated on the final tree:** kernel suites 20 files, 354 tests; sweeps
  unchanged (69/69, 397/457, 674/695, 507/516, 0 diffs, deferrals 0 / 60 / 21
  / 9 = the wasm parser's error counts); dumps byte-identical (8,205 /
  65,150 / 73,552 / 88,608 lines); `compare-graphs.mjs` against the base 4 the
  same, 0 differ, both arms; large files (two rounds, kernel against
  reference) `members` 1.1 / 3.0 / 5.6–5.7 s against 1.2 / 3.3–3.5 / 6.0–6.3,
  `comments` 0.4 / 0.5 / 0.7 against 0.4 / 0.6 / 0.8–0.9, `hex` 0.5 / 0.8 /
  1.7 against 0.5 / 0.7 / 1.4; chainlink-evm extraction 640 / 642 / 648 ms
  against 770 / 814 / 783 (median 642 against 783).

### Verification round 2 (independent verifier; fixes re-gated on the final tree)

- **Finding 1, doc comments with U+0085 or U+FEFF — FIXED in `solidity.rs`**
  (architecture decision 8). The verifier's three docstrings (`a<U+0085>`,
  `b`, `<U+0085>* c`) now match the reference, and the full-index dump of its
  24-file adversarial project, which differed in exactly those three files,
  is byte-identical (4,181 lines). Pinned by `torture.sol`'s new `DocSpaces`
  contract (doc comments beginning and ending with U+FEFF, U+0085, U+00A0,
  U+2028 and U+3000, line and block style, in the LF, CRLF and BOM variants of
  the parity suite, with the values asserted) and a Rust test of the cleaner.
  The shared `docstring.rs` is unchanged; every other kernel language keeps
  the divergence until the shared-hardening package lands.
- **Finding 2, dotted call-option chains walk in quadratic time — FIXED**
  (architecture decision 9). In process, kernel against the native parse
  alone and the reference: 48 KB 26 / 18 / 81 ms (was 60 ms), 192 KB 101 /
  74 / 238 ms (was 648 ms), 600 KB 302 ms then the nesting guard defers, as
  before (was 5.0 s); the same inside a call and as a call argument. Pinned by
  a Rust test (20,000 levels must cost at most three parses; it cost about ten
  before) and by strict parity on 300- and 100-level dotted and mixed chains
  (`.`, a `::` in a comment, a `<` in an option) in the parity suite and on
  the torture fixture's `callOptions`.
- **Finding 3, the arena budget defers a clean file of absurdly long names —
  REJECTED as a defect, documented** (architecture decision 6). It reproduces
  (`kernelDefer=true wasmHasError=false` on the 54 KB enum), and that is the
  rule working: the file's qualified names need memory that grows with the
  square of its size, the deferral hands it to the reference, and the stored
  graph is the same. The budget is the one the orchestrator fixed for the
  shared guard. Nothing real comes near it (largest arena over the gate
  repos' clean files: 2.3 times the source).
- **Finding 4, a cursor and a child list per visited node — FIXED**
  (architecture decision 10). Wide files stay linear and faster than the
  reference: a contract of 160,000 documented members (9.9 MB) 3.6 s against
  the reference's 3.9 s (parse alone 1.5 s); 160,000 top-level constants
  2.3 s against 3.0 s.
- **Re-gated on the final tree:** kernel suites 20 files, 354 tests; Rust
  unit tests of `solidity.rs` 8 of 8 (`cargo test --release`); `cargo clippy
  --release` nothing in `solidity.rs`. Sweeps (`kernel-parity.mjs`) unchanged:
  69/69, 397/457, 674/695, 507/516, 0 diffs, deferrals 0 / 60 / 21 / 9. The
  verifier's 18 repositories (strict full-object harness): 2,310 files, 2,218
  compared, 0 diffs, 92 deferred; its 623 adversarial and variant inputs: 222
  identical, 390 deferred, 11 that differ only by the accepted in-memory
  U+FFFD of a signature cut through a surrogate pair (identical once each lone
  surrogate is stored as SQLite stores it). Across those 2,933 files the
  defer check agrees on every one: the kernel defers 482 (92 repository files
  and 390 inputs), and each of the 482 is a wasm parse error. Dumps byte-identical:
  8,205 / 65,150 / 73,552 / 88,608 lines. `compare-graphs.mjs` against the
  base on v3-core, openzeppelin-contracts, chainlink-evm, optimism and
  `__tests__/fixtures`: 5 the same, 0 differ, both arms. Large files (two
  rounds, kernel against reference, s): `members` 1.2 / 3.1–3.3 / 5.7–5.9
  against 1.2 / 3.1–3.5 / 6.3–7.8, `comments` 0.4 / 0.5–0.6 / 0.8–1.1 against
  0.5 / 0.6–0.7 / 0.9, `hex` 0.5 / 0.8 / 1.7–1.8 against 0.5 / 0.7–0.9 /
  1.4–1.5 (round-1 finding 3). chainlink-evm extraction, eight interleaved
  rounds: kernel median 669 ms against 785 ms.

### Verification round 3 (independent verifier; fixes re-gated on the final tree)

- **Finding 1, a long run of comments before one declaration is quadratic —
  FIXED in `solidity.rs`** (architecture decision 11). In process, kernel
  against the reference: 5,000 `///` lines before a function 5 ms against
  165 ms (was 648 ms), 20,000 lines 17 ms against 1.9 s (was 10.7 s); the
  verifier's 80,000-line, 1 MB file returns in 78–112 ms against a 20 s
  budget (was 180 s). The same holds at file level, inside a contract, with
  block comments and in a function body (its `r3run` inputs: 3–16 ms). Pinned
  by `__tests__/fixtures/kernel-parity/solidity-doc-run.sol` (runs at file
  level, in a contract, a struct and a library, cut by an import, a pragma,
  an event and a declaration, a run after the last member; LF, CRLF and BOM;
  docstring values asserted), by strict parity on 5,000-line runs of line
  and block comments with the kernel arm held under half of the two arms'
  time, and by two Rust tests: a debug build checks the carried run against
  the reference's sibling walk on every declaration, and a release build
  holds a 20,000-line run to three parses. The shared `docstring.rs` keeps
  the quadratic walk for every other kernel language.
- **Finding 2, "2,933 deferrals" — FIXED**: 2,933 was the number of files the
  defer check covered; the kernel deferred 482 of them. Round 2's paragraph
  above and the commit message now say so.
- **Not changed, for the record:** a doc block of N blank lines that hold
  only whitespace is quadratic in both arms, because the reference's `^\s*\*`
  strip lets `\s*` cross line ends from every line start; the kernel ports
  that and stays faster (20,000 lines 1.0 s against 1.5 s; the verifier
  judged it no port defect).
- **Re-gated on the final tree:** kernel suites 20 files, 357 tests; Rust
  unit tests of `solidity.rs` 9 of 9 in debug and 10 of 10 in release;
  `cargo clippy --release` nothing in `solidity.rs`. Sweeps unchanged: 69/69,
  397/457, 674/695, 507/516, 0 diffs, deferrals 0 / 60 / 21 / 9. The
  verifier's 22 repositories: 2,888 files, 2,773 compared, 0 diffs, 115
  deferred. Its 4,231 inputs (round 3's 3,608 docstring-fuzz and run inputs
  included): 2,870 identical, 1,350 deferred, and the same 11 that differ
  only by the in-memory U+FFFD of a surrogate-cut signature (identical as
  stored); its 39 round-3 shapes up to 80,000 elements: 39 identical. The
  defer check covers 7,119 files: the kernel defers 1,465, and each is a wasm
  parse error. Dumps byte-identical: 8,205 / 65,150 / 73,552 / 88,608 lines,
  and 4,181 for the round-2 adversarial project. `compare-graphs.mjs`
  against the base: 5 the same, 0 differ, both arms. Large files (two
  rounds, kernel against reference, s): `members` 1.0–1.2 / 3.1–3.3 /
  6.3–6.5 against 1.1–1.2 / 3.4–3.5 / 7.1–8.0, `comments` 0.4 / 0.5 /
  0.7–0.8 against 0.4–0.5 / 0.6 / 1.0–1.1, `hex` 0.5 / 0.8–1.1 / 1.9–2.0
  against 0.5 / 0.8 / 1.6–1.8 (round-1 finding 3). chainlink-evm extraction,
  three interleaved rounds: kernel 736 / 715 / 724 ms against 889 / 945 /
  890 (median 724 against 890).
