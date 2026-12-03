# Pascal / Delphi kernel port (milestone 1) — the bug-for-bug checklist

The survey behind `codegraph-kernel/src/pascal.rs`: every branch of the reference a Pascal
file reaches, with anchors into the base `dc0d6caa` (main on 2026-12-01), what the walker does
for it, and the reference quirks it keeps. Each behaviour claim below was probed against the
real `dist/` extractor (`D:\cgwork\rkport\pascal\tools\probe.cjs`, which runs both arms on a
file and prints the reference's nodes, edges and refs and every difference), and the corpus
claims were counted over the gate repositories (`tools/incidence.mjs`, `tools/reach.mjs`).

Scope: the files the reference reads with the Pascal grammar — `.pas`, `.dpr`, `.dpk`, `.lpr`,
and a `.inc` that `detectLanguage` calls Pascal by content (grammars.ts:629-721, the
`pascalLine` shapes). **Not** `.dfm` / `.fmx`: they are language `pascal` too
(grammars.ts:119-120) but `extractFromSource` hands them to `DfmExtractor`
(tree-sitter.ts:11080-11086) before any grammar is asked, and they stay in TypeScript.

## Routing: routed by default (2026-12-02)

Pascal is in `DEFAULT_ROUTED` since the kernel reads trees with errors itself
(`docs/design/kernel-error-trees.md`, the Pascal section): a file whose UTF-8 tree has an error
is parsed again as UTF-16, the reference's own tree, and walked, the reference's broken-tree
branches ported (the routine headers and declarations read from the source text, a type the
grammar swallowed, a routine's range around an error, a `declClass` or `declIntf` left outside
its `declType`, the parse warning of a file with no symbol). No Pascal file defers for a parse
error. `CODEGRAPH_KERNEL=0` still sends every file to the reference. Before that (2026-12-01)
Pascal was opt-in: 24–84% of real Pascal files have parse errors on both arms, and each deferred
after paying a native parse. The "1.35–2× the wasm parse" measured then was on Windows x64
with MSVC; on macOS (clang) the native Pascal parse is 0.6× the wasm parse, and on Windows
ARM64 whole repositories extract 1.13 to 2.08 times as fast as the reference
(kernel-error-trees.md). `kernel-pascal-parity.test.ts` pins the default route and the kill
switch; its other cases still route Pascal by name.

## Grammar (route A — crate `=0.10.2`, wasm unchanged)

- **What the shipped wasm was built from.** `src/extraction/wasm/tree-sitter-pascal.wasm`
  (716,886 bytes, sha256 `be3634fc…29c3e`) was added in the merge `77135445` (2026-02-17) of
  the Delphi-support branch, whose `425bfcee` pinned `tree-sitter-pascal` to
  `github:Isopod/tree-sitter-pascal`; that commit's `package-lock.json` resolves it to
  **Isopod/tree-sitter-pascal `042119eca2e18a60e56317fb06ee3ba5c32cb447`** (tag v0.10.2, "Bump
  version to 0.10.2", 2025-12-23). No `docs/grammars/` record exists for it.
- **Fingerprint:** ABI 14, 371 node kinds, 38 fields, 2,715 parse states, no external scanner
  (the tag has no `scanner.c`).
- **The crate.** crates.io `tree-sitter-pascal` 0.10.2 (tarball sha256
  `adb51e9a57493fd237e4517566749f7f7453349261a72a427e5f11d3b34b72a8`) ships `src/parser.c`
  sha256 `d7a5f5c04880fac79e0eb1841cbbc00d7e305863efe56d83c9754fba70385329`, identical to the
  tag's `src/parser.c` with its line endings normalized (the tag stores it CRLF). Its only
  dependency is `tree-sitter-language 0.1` (dev-dependency `tree-sitter 0.24` is not built),
  so nothing pins `tree-sitter` away from the kernel's 0.25. Its `bindings/rust/build.rs`
  compiles `parser.c` with `cc` and nothing else.
- **Table identity with the shipped wasm.** The crate's sources, built to wasm with
  tree-sitter-cli 0.25.10 and emsdk 4.0.4, give a different byte stream (715,832 bytes: the
  shipped one came from another toolchain), so identity was proved on the tables
  (`tools/wasm-tables.cjs`, output in `grammar/tables-shipped-vs-rebuilt.txt`): ABI, every node
  kind with its named/visible flags, every field, the supertypes, all 1,007,265
  `nextState(state, symbol)` pairs and every state's lookahead set — the same. And on the trees:
  the shipped and the rebuilt wasm parse all 5,565 Pascal files of the six gate repositories
  (after preParse) to the same `rootNode.toString()` and the same `hasError`
  (`incidence.txt`, column `wasm2`). The kernel-grammar-parity row checks ABI, kinds and fields
  in `npm test`.
- So: `tree-sitter-pascal = "=0.10.2"` in `codegraph-kernel/Cargo.toml`, `grammar_for("pascal")`
  in `langs.rs`. **The wasm is not touched.**

## Architecture decisions

1. **preParse stays in TypeScript** (`languages/pascal-preparse.ts`, 1,162 lines). It is
   offset-preserving: every blank is an equal-length replacement in UTF-16 units and every
   newline is kept (the file's header says so; checked on the corpus: the preParsed text has the
   same length and the same `\n` positions as the source in every file). The route point's hoist
   (`preParsedSource`, kernel/index.ts) already applies it for Pascal, so both arms parse the
   same bytes.
2. **Signatures read the source as written** (`signatureAsWritten: true`, pascal.ts:11;
   `signatureSource`, tree-sitter.ts:1096). Measured share of files preParse changes at all
   (`incidence.txt`): SynEdit 14.6%, DelphiMVCFramework 12.9%, mORMot2 26.9%, HeidiSQL 25.2%,
   DWScript 5.1%, doublecmd 13.6% — far over the 2% the task set for leaving such files to wasm.
   So the approved design: `extract_file` gains one optional last argument,
   `source_as_written`, passed (kernel/index.ts `signatureSourceFor`) only when preParse changed
   the file and the language has `signatureAsWritten`; only the Pascal walker reads it; with it
   absent every language behaves exactly as before; the buffer layout and `KERNEL_ABI_VERSION`
   do not change; the raw fast path passes it too. The kernel reads a signature's text from it
   by row and UTF-16 column (`written_text`), never by the tree's byte offsets: a blanked
   non-ASCII character is shorter as a space in UTF-8. The text as written is indexed once
   (`WrittenIndex`: its line starts and its characters of more than one byte), so a (row,
   column) is found by two binary searches; counting characters from the row's start for each
   signature was quadratic on a long line (verification round 1). `KernelModule.extractFile` (loader.ts)
   documents the argument; an older binary ignores it (and supports no Pascal anyway).
   The other reads of text in the Pascal path read the preParsed text in the reference and do
   here too: names (`getNodeText(…, this.source)`), the `uses` signature (9714), a constant's
   signature (9748), the helper head (9806), `getReturnType` (2574/3093 pass `this.source`),
   docstrings, type tokens (9836), every reference name.
3. **A Delphi form never reaches the walker.** The parse worker tries the undecoded fast path
   (`tryKernelExtractRaw`, parse-worker.ts:101-102) *before* `extractFromSource`, so once
   Pascal routes, a `.dfm`/`.fmx` (language `pascal`) would have been parsed by the Pascal
   walker. `isDelphiForm` (kernel/index.ts) makes both kernel entry points return null for one,
   by the same `path.extname(...).toLowerCase()` test `extractFromSource` uses; the parity test
   pins it.
4. **Parents and siblings are carried, never asked for.** The reference reads `node.parent`
   in `getVisibility` (pascal.ts:49), `indexPascalRoutine` (9882-9886), `pushPascalInheritedCall`
   (10500-10501), `pascalRoutineAround` (10531), `declarePascalInline` (10181) and
   `pascalNameMode` (10898), and `previousSibling` in `pascalTwinImplementations` (9960),
   `previousNamedSibling` in the docstring and `nextNamedSibling` in the value-reference pull
   (1629). The walker keeps the ancestor chain of the node it visits (`anc`; every function that
   hands a descendant to another pushes the nodes between), carries the innermost `declSection`'s
   visibility (`vis`) and the enclosing `declType` names (`decl_type_names`) down the walk, and
   reads siblings from the parent's child list (`Sibs`, a slice and an index). The twin check
   keeps one parent's full child list and finds a node in it by binary search on its start.
5. **One cursor, pooled buffers.** Every child scan goes through one `TreeCursor`
   (`reset` keeps its stack); a child list lives in a buffer from a pool that is given back
   after the loop, so the walk allocates no `Vec` per node once warm. Callbacks never scan
   while a scan holds the cursor: lists are collected first, then walked.
6. **`pascalDataNames` without a pass per class** (10971-10989). The reference reads all the
   nodes made so far the first time a class is looked up, and keeps that set. The walker keeps,
   per lowercased name, the first node row that makes it unit-wide data, and per class prefix
   the first row that makes it that class's own; it remembers the node count at a class's first
   lookup; a name is data for that class iff its row is below that count. Same set, no pass.
7. **Nodes are kept, then written.** `locatePascalRoutine` moves a method's node to its
   implementation after the node was made (9950-9954), so node records are kept and serialized
   at the end, as the reference's array is.
8. **What the gate corpus never reached on a clean tree.** A file whose tree had errors
   deferred (every walker) until 2026-12-02; it is now read from its UTF-16 tree
   (kernel-error-trees.md). The generic ladder's `declClass` (`extractClass`) and `declIntf`
   (`extractInterface`), which a clean tree has only under a `declType`, are ported as far as a
   Pascal node takes them (`extract_generic_type`: no `body` or `name` field, so extractName's
   fallback and every named child as the body); error recovery leaves them outside one
   (DelphiMVCFramework's truncated `function Get` in a class). `declEnum` through the ladder:
   `extractEnum` returns at once (this grammar's `declEnum` has no field at all), children not
   walked.
9. **Chain names are charged against the arena budget as the walk builds them.** A call chain
   names the rest of the chain at every link (`{args@Class}.A.B0.B1…`, pushPascalChainCall and
   the dotted names of extractPascalParenlessName), so its names grow with the square of its
   length on both arms. The walker keeps its refs until `emit`, where `Arena::put` checks the
   #3562 budget, so without more the walk built every name first (20,000 links: 35 s, 634 MB;
   100,000: past 1 GB and growing). `charge_names` counts against `stack::arena_limit()`, as the
   walk goes, each chain's gathered links at what they hold (text plus the `String` holding
   it: the quadratic work, charged even where no name is stored from them) and each reference
   name for what it adds to them; past the budget it latches it (`stack::pass_arena_budget`) so
   the walk unwinds at its next `stack_guard!()` and `run_guarded` defers the file. The
   verifier's files now defer in about a second with under 110 MB (Results). A chain of up to
   2,000 links in one expression still extracts; from about 3,000 it defers (it did from about
   6,500 when only the arena counted), and the wasm path then gives the same result. Real code
   is orders of magnitude below the budget (64 MiB plus 32 bytes per source byte).
   Review round 2 charged the other strings the walk holds whose size is not bounded by their
   own text, each before it is made, with the loop that makes them left once the budget is
   passed: the `uses` clause each unit holds as its signature (`extract_uses`; a copy per unit,
   so 20,000 units held about 5 GB before the file deferred at `emit`), qualified names, which
   hold their ancestors' names (`create_node`, which makes no node past the budget; a type of a
   50 KB name with 20,000 members held 1.2 GB), and a parameter or local group's type held per
   name (`routine_params`, `declare_local`; these never reach the arena, so 20,000 names of a
   50 KB type extracted holding 1 to 2 GB, where the reference itself fails on the parameter
   case with "Invalid string length"). A uses clause or a type's members charged this way end
   up in the arena, so on their own they defer only a file whose arena already passed the
   budget; the parameter and local charges can defer a file whose arena did not, which only
   such a file reaches (no file of the parity sweeps changed outcome).

## What a clean Pascal file reaches (`tools/reach.mjs` over the 2,535 clean files)

Generic methods called: `extractFunction(declProc)` 2,693, `extractMethod(declProc)` 41,871,
`docstringFor(declProc)` 44,564, `extractTypeAnnotations` and `extractDecoratorsFor` 44,564
each (both no-ops for Pascal: not in `TYPE_ANNOTATION_LANGUAGES` (9084), and the grammar has no
decorator/annotation/attribute/modifiers kind (7827-7969)). Nothing else of the generic
ladder. Nodes by source: class/enum/interface/type_alias from `declType`, enum_member from
`declEnumValue`, constant from `declConst`, field/property, variable from `declVar`, import from
`moduleName`, module from `unit`/`program`/`library`, method/function from `declProc`, function
from `defProc` (nested routines). Edges: `contains` and `references {valueRef}` only. Refs:
`calls` (plain, `{inherited…}`), `extends`/`implements`/`references` (classes, helpers),
`imports`, `function_ref`, and `references {call|read|ref|recv|args…}`.

## tree-sitter.ts branches (anchors at `dc0d6caa`)

### extract() and the end-of-file flushes
- 1164-1177: preParse applied unless the route point did (`sourceIsPreParsed`); `sourceAsWritten`
  kept when it changed the text. Kernel: the hoist + the optional argument (decision 2).
- 1193-1209: file node — `endLine` = `source.split('\n').length`, `isExported: false`, no
  docstring (no `getBodyDocstring`), no package node (no `packageTypes`).
- 1226-1231: flush order — function values (`flushFnRefCandidates`), value references
  (`flushValueRefs`), then the held-back bare reads (`flushPascalReads`). So refs end with the
  `function_ref`s, then the surviving reads; edges end with the value references.
- `commonJsRequireRefs` (1238) is gated to JS languages: nothing for Pascal.

### dispatchNode (1749) for Pascal, in order
1. No `extractor.visitNode`. 2. `visitPascalNode` (1771, 9480) — handled kinds below return.
3. `maybeCaptureFnRefs(node, type)` (1849). 4. `declProc` ∈ functionTypes/methodTypes → class-like
stack top (class/struct/union/interface/trait/enum/module/enum_member, 2448) ? `extractMethod`
: `extractFunction` (1857). 5. `declClass` → `extractClass`, `declIntf` → `extractInterface`
(decision 8). 6. `declEnum` → `extractEnum` returns (3292-3294), children skipped.
7. Anything else: walk the named children.

### visitPascalNode (9480-9617)
- `unit`/`program`/`library`: `module` node named by the first `moduleName` child's text, else
  the file's base name less its last extension (`/\.[^.]+$/`); **the module is never pushed**, so
  qualified names never carry the unit. Children walked.
- `declType` → extractPascalDeclType; `declUses` → extractPascalUses; `declConsts` → each
  `declConst` child (nothing else in it is walked); `declConst` alone; `declTypes`, `interface`,
  `implementation`: children walked; `declVars` → a `variable` per `declVar` child, named by its
  **first** `name` field (`V1, V2: Integer` mints V1 only); `defProc` → extractPascalDefProc;
  `declProp`/`declField` → property/field with getVisibility (a field list `X, Y: Integer` mints X
  only); `declSection` → children walked under its visibility; `exprCall` →
  extractPascalCall; `block`/`blockTr`/`initialization`/`finalization` → visitPascalBlock (a
  scope `{result: null}` pushed when none is open; a `blockTr` — the grammar's recovery rule for
  a stray block among definitions, which parses clean — walks its declarations as declarations).

### Declarations
- extractPascalDeclType (9622): the swallowed-name case needs an `ERROR` child — never in a
  clean tree (`swallowed_type_name`, ported 2026-12-02). `declClass`/`declHelper` → `class` (a helper's signature is its head with spaces
  collapsed, read from the preParsed text, 9796); inheritance: a class's first `typeref` extends,
  the rest implement (9755); a helper extends its parent helper and references the helped type
  (9777). Body children walked with the class pushed. `declIntf` → `interface`, members walked,
  **no inheritance refs**. A `type` child holding a `declEnum` → `enum` + an `enum_member` per
  `declEnumValue`; else `type_alias`. Classes, interfaces and enums get no docstring and no
  visibility. **A forward declaration `TFoo = class;` mints a class node of its own** (two
  `TFoo` class nodes, same qualified name).
- extractPascalUses (9713): an `import` per `moduleName`, signature = the whole `uses` text
  trimmed (JS trim), plus an `imports` ref from the stack top.
- extractPascalConst (9741): signature = the `defaultValue` child's text; no visibility.
- getVisibility (pascal.ts:49): the nearest `declSection` ancestor whose children hold a
  visibility keyword, first one in child order (`strict private` → private, published → public).
- isStatic (pascal.ts:68): a `kClass` child. isExported (pascal.ts:64) returns false:
  `extractFunction` sets `isExported: false`; `extractMethod` leaves it unset.
- getReturnType (pascal.ts:29): the first `typeref` child's first `identifier` (or the typeref),
  JS-trimmed, kept if `/^[A-Za-z_]\w*$/`.
- getSignature (pascal.ts:36): `args` field text, then `: ` + the first `typeref` child's text,
  undefined when neither — read from the source as written.

### The routine index (#3453)
- indexPascalRoutine (9880, called from createNode 2292 for a `declProc` method/function):
  keys `type.type…name` for every suffix but the bare name (methods), or the bare name
  (functions); candidate `{params, signature, result, implemented, overloaded, body}` where
  `body` is the header's `defProc` parent if any. pascalRoutineName (9840): generics as
  `<arity>`, dotted names joined by `.`, lowercased. pascalRoutineParams (9810): `modifier:type`
  per declared name; pascalTypeTokens (9834): leaf text lowercased, comments and directives left
  out. pascalDeclaresOverload (9830).
- pascalDeclarationOf (9979): exact (params and result) — the first not implemented, else the
  first; no `args` → overload attribute means none, else the plain (non-overloaded) one; one
  open candidate; else scoring `types*4 + modifiers*2 + result` with PASCAL_TYPE_SYNONYMS
  (longint/longword/dword), at least half the types alike, a tie means none.
- extractPascalDefProc (10026): an implementation-only free routine (no `.` in its name, and no
  candidates, or it has `args`, or all are implemented) mints a `function` from its `declProc`
  with signature and visibility only (no docstring, isStatic, returnType or isExported).
  locatePascalRoutine (9943): a clean tree's implementation runs the whole `defProc`; a second
  implementation of the same declaration moves only its end, and only when nothing but `pp` and
  `comment` siblings stand between the two (pascalTwinImplementations, 9959) — mORMot's
  `{$ifdef}` twins.
- walkPascalRoutine (10080): header locals, then the `var`/`const` sections in order, nested
  routines (extractPascalNestedRoutine 10108: a `defProc`-sourced `function` qualified under the
  routine, **skipped entirely when its name is not a plain identifier** — `procedure Inner<T>`
  mints nothing and its body is not walked), the first `block` (an `asm` body is not walked);
  a `defProc` after the body is extracted after the routine as one of the unit's.
- Qualified names: a matched routine walks under its node; an unmatched one (a class the file
  doesn't declare: `TOther.Ghost`) walks under the stack top (the file), with the owner and the
  nested routines' qualified names taken from its written name.

### Calls and names
- extractPascalCall (10221): `exprDot` callee — `TFoo.Factory().Method` re-encoded when the
  inner callee is `/^[TI][A-Z]/` and the method `/^\w+$/`, else a `{args@Class}.links` chain
  reference (pushPascalChainCall 10439); a callee whose receiver is a chain → chain reference;
  else the identifiers joined. `inherited` callee → pushPascalInheritedCall. A receiver link with
  no dot is dropped (`vagueLink`); in a `with` body a System routine name is dropped
  (PASCAL_SYSTEM_NAMES). Then the receiver's calls (extractPascalReceiverCalls 10319), then the
  arguments (visitPascalBlock).
- extractPascalParenlessCall (10368): a statement-level `exprDot`.
- pushPascalInheritedCall (10496) / pascalRoutineAround (10529): `{inherited@Class}.Name`, a bare
  one `{inherited/N@Class}.Name` with the routine's parameter count; none outside a class
  routine, none for an assignment's target (`inherited Items[I] := X`), none for a bare one in an
  anonymous method.
- visitPascalBlock (10550): per child, in order — capture function values, declare inline
  locals (declarePascalInline 10168), learn assigned names (learnPascalVariable 10706), then the
  child's own handling (call; statement `exprDot`; other `exprDot` read; identifier; `inherited`;
  `with` depth; `lambda` scope; else recurse).
- extractPascalParenlessName (10626) + pascalNameMode (10882) + pascalAssignmentTarget (10934):
  `{mode[=target][@Class]}.path`; a single-name read is held until the end of the file and
  dropped if the class's code assigns the name (flushPascalReads 10729).
- The broken-tree branches — isPascalHeaderName (10740), pascalScopeAt's text routines
  (10766-10853) and readPascalTextDeclarations — answer only when `rootNode.hasError`; ported
  2026-12-02 (`is_header_name`, `scope_at`, `read_text_routines`, `read_text_declarations`),
  with the reference's patterns spelled the JavaScript way (kernel-error-trees.md).

### Function values (function-ref.ts PASCAL_SPEC, 362) and value references
- Capture in `exprArgs` (all named children) and `assignment` (`rhs`, with the `lhs` storage
  skip); `exprUnary` is unwrapped by its `operand` field; `addressOfOnly`, so a bare identifier
  never survives: only an unwrapped operand does, gated to the file's functions/methods and the
  imported units' last segment; one per `fromNodeId|name`.
- Value references (1472, 1514): targets are `constant` nodes only (1480), ≥3 UTF-16 units with
  an upper-case letter or `_`, under the file, a class, a module, a struct or an enum; scopes are
  function/method/constant/variable nodes; a `declProc` scope pulls its next named sibling only
  when that is a `block` (1629) — so only an implementation-only routine with no local sections
  reads its body; a `defProc` (nested routine) scope pulls nothing. The shadow prune counts
  `declConst`/`declVar` names and **`assignment` left sides** (1566, the Python case, live for
  Pascal). 20,000-node caps on both walks, in the same stack order.

## Quirks preserved (each deserves a fix on BOTH sides later)

1. A forward class declaration (`TFoo = class;`) mints a second `class` node with the same
   qualified name.
2. A declaration of several names (`A, B: Integer` fields, `V1, V2: Integer` variables) mints
   the first name only (the `name` field is the first).
3. Value references never read a method's body (its scope node is the declaration in the class)
   nor a routine with `var`/`const` sections (the next sibling of its header is not the block).
4. The value-reference prune counts a Pascal assignment to a constant's name (`HEIGHT_PX :=
   …`), a declarator shape written for Python, and drops the constant as a target.
5. `pascalDataNames` is frozen at a class's first lookup: data declared later in the file (a
   unit `var` after the first routine of a class) stays a "read" for that class and is data for
   a class looked up after it (TortureEdge.pas pins both).
6. The function-value unwrap takes the operand of any `exprUnary` (`not Handler`, `-Handler`,
   `P^`), not only `@`; with one reference per name and caller, the first occurrence wins
   (`Call(not Neg, @Neg)` keeps the `not` one's position).
7. A nested routine with a generic or dotted name is skipped with its body: its calls are lost.
8. Classes, interfaces and enums get no docstring; class constants and interface members get no
   visibility; the unit's module node is never on the stack.
9. A trailing comment on the previous member's line is the next member's docstring
   (getPrecedingDocstring has no trailing-comment skip for Pascal).
10. `uses X in 'path'` — the `.dpr` way to name a unit's file — is a parse error in this grammar,
    so most program files defer to wasm (and the wasm extracts them with error recovery).

## Error incidence on the gate repositories (shipped wasm, after preParse)

| repository | Pascal files | parse errors | preParse changes |
|---|---|---|---|
| SynEdit 2fc8a5da | 246 (3 `.inc`) | 107 (43.5%) | 36 (14.6%) |
| HeidiSQL 69c78636 | 258 (10) | 61 (23.6%) | 65 (25.2%) |
| mORMot2 00e72cf9 | 599 (14) | 231 (38.6%) | 161 (26.9%) |
| DelphiMVCFramework 1c1853ac | 1,028 (19) | 306 (29.8%) | 133 (12.9%) |
| DWScript 1dbf8a90 | 2,493 (5) | 2,100 (84.2%) | 127 (5.1%) |
| doublecmd 207ee345 (Free Pascal / Lazarus) | 941 (56) | 225 (23.9%) | 128 (13.6%) |

The grammar lacks much of modern Delphi (generics constraints, `uses … in`, attributes in many
places, inline `var`, anonymous records); preParse recovers some. DWScript's rate is its test
corpus (`Test/`, scripts written to exercise the compiler's error paths). Every kernel deferral
in the sweeps below equals these counts exactly: the walker defers nothing on its own.

## Results

Kit: `D:\cgwork\rkport\pascal\` (logs, tools, repos, dumps). Repositories cloned shallow at the
shas in the table above (`repos/SHAS.txt`).

**Parity sweeps** (`scripts/kernel-parity.mjs <repo> --lang pascal`; full objects, emission order):

| repository | compared | byte-parity | diffs | deferred |
|---|---|---|---|---|
| SynEdit | 246 | 139 | 0 | 107 (43.5%) |
| HeidiSQL | 258 | 197 | 0 | 61 (23.6%) |
| mORMot2 | 599 | 368 | 0 | 231 (38.6%) |
| DelphiMVCFramework | 1,028 | 722 | 0 | 306 (29.8%) |
| DWScript | 2,493 | 393 | 0 | 2,100 (84.2%) |
| doublecmd | 941 | 716 | 0 | 225 (23.9%) |

Every deferral count equals the shipped wasm's own count of files with parse errors (the table
in the previous section), so the walker defers nothing on its own; the sweeps need
`--max-deferral 0.9` for that reason. DWScript outside `Test/` (2,172 scripts in the
DWScript language that exercise the compiler's error paths): Source 87/129, Libraries 83/106,
Demos 21/40, Tools 17/19, 0 diffs. The 2,535 clean files at parity include 301 that preParse
changed, whose signatures the kernel read from the source as written.

**Full-index dumps** (`codegraph init -y` per arm, private HOME and `CODEGRAPH_DIR`,
`scripts/dump-graph.mjs`, compared as streams; every step exited 0; since the routing change the kernel arm opts in with `CODEGRAPH_KERNEL_LANGS=all`): SynEdit 73,534 lines,
HeidiSQL 162,631, mORMot2 431,299, doublecmd 291,207 — identical. Against the real base
(`compare-graphs.mjs` with the base arm `dc0d6caa`'s dist): SynEdit, HeidiSQL, mORMot2, doublecmd
and `__tests__/fixtures` the same, with the kernel and with `CODEGRAPH_KERNEL=0`; after
verification round 1, SynEdit, HeidiSQL, mORMot2 and `__tests__/fixtures` the same in the default
environment, opted in (`CODEGRAPH_KERNEL_LANGS=all`) and with `CODEGRAPH_KERNEL=0`.

**Large files** (`other-languages.mjs`, whole index, median of three, kernel vs reference):
mixed 1.4 / 4.0 / 6.9 s vs 1.5 / 4.2 / 7.8 s at 0.3 / 1.2 / 3.9 MB; members 1.0 / 2.7 / 5.1 vs
1.1 / 2.8 / 5.8; hex 0.5 / 0.5 / 0.6 vs 0.4 / 0.5 / 0.5; comments 0.4 / 0.5 / 0.7 vs
0.4 / 0.5 / 0.7. The walk alone (extraction less a parse that defers) is linear: mixed 51 /
201 / 618 ms, members 43 / 158 / 547 ms. On the 3.9 MB `comments` file extraction is 285 ms
against 214 ms, of which the native parse is 257 ms against the wasm's 144 ms and the walk about
10 ms: the parser, not the walker (below).

**Speed** (`tools/extract-speed.cjs`: every Pascal file as the parse worker extracts it, the
kernel arm trying the undecoded path first, median of three interleaved rounds):

| repository | all files: kernel / reference | clean files only: kernel / reference |
|---|---|---|
| mORMot2 (large Delphi) | 11,325 / 8,778 ms | 919 / 1,235 ms |
| doublecmd | 6,622 / 5,920 ms | 2,373 / 3,058 ms |
| DelphiMVCFramework | 5,556 / 5,273 ms | 1,667 / 2,413 ms |
| HeidiSQL | 3,803 / 3,682 ms | 1,502 / 2,039 ms |
| SynEdit | 1,680 / 1,752 ms | 899 / 1,171 ms |
| jcl (verifier) | 7,358 / 6,253 ms | 1,091 / 1,537 ms |
| graphics32 (verifier) | 3,125 / 2,634 ms | 701 / 946 ms |
| horse (verifier) | 597 / 545 ms | 261 / 336 ms |

A clean file extracts 23–31% faster on the kernel. A file with parse errors is parsed natively,
then by the wasm path, and native Pascal parsing costs 1.35–2× the wasm parse on this Windows
machine (mORMot's `mormot.core.base.pas`, 470 KB: 79 ms native, 59 ms wasm; the same check on
`tree-sitter.ts` with the TypeScript grammar: 50 ms against 54 ms, so it is this grammar's
compiled parser, not the machine alone). mORMot2's failing files are 21.2 of its 23.1 MB, so the
whole repository's extraction is slower on the kernel arm. Whole `codegraph init` of mORMot2,
median of three: 14,703 ms kernel, 14,483 ms reference (extraction runs in parallel workers;
resolution dominates). A test that would send the files that must fail (a `uses X in 'file'`
clause) straight to wasm catches only small program files (0.2 of the 21.2 MB) and was not
added. This is why Pascal is not routed by default (Routing, above), and why there is no
CHANGELOG entry. After verification round 1 (same tool, same machine): mORMot2 10,165 / 7,701 ms
(clean 839 / 1,092), HeidiSQL 3,323 / 3,210 (1,358 / 1,771), SynEdit 1,504 / 1,508 (798 / 1,021).

**Verification round 1** (an independent verifier; its kit is `D:\cgwork\rkport\pascal\verify\`):

1. *Routed by default although slower on whole repositories* (and the CHANGELOG entry that
   followed): fixed by the routing policy, Routing above. `pascal` left `DEFAULT_ROUTED` (a comment
   in its place), the CHANGELOG entry and the `kernel-scaffold.test.ts` change were reverted to the
   base, `kernel-deep-nesting.test.ts` routes it explicitly (`OPT_IN`), and a test pins the default.
2. *`written_text` counted from the row start for every signature*: on a one-line file preParse
   changed, 16,000 routines took 32.8 s (4,000: 2.2 s). Now `WrittenIndex` (decision 2): the
   verifier's 4,000 / 16,000 files take 0.15 / 0.55 s, and one line of 4,000 / 16,000 / 64,000
   routines with two- and four-byte characters in their attributes 118 / 489 / 1,926 ms (linear).
   A Rust test checks the index against the count from the row start at every (row, column) of a
   mixed text; `TortureOneLine.pas` and a generated 4,000-routine line are pinned at parity.
3. *A long call chain grew memory with the square of its length until `emit`*: chain-call-20,000
   35 s and 634 MB, chain-mixed-100,000 174 s and 2.6 GB, chain-call-100,000 past 1 GB unbounded.
   Now charged as built (decision 9): 0.7 s / 67 MB, 1.2 s / 106 MB, 1.1 s / 98 MB, each a
   deferral on the arena budget. `TortureChains.pas` pins every chain-name shape at parity; a
   20,000-link chain is pinned to defer, and a Rust test to defer on the budget.
4. *Docs said default-routed*: the checklist, the tracker row and the commit subject now say
   "not routed by default".

Re-run on the fixed tree: sweeps unchanged (SynEdit 139/246, HeidiSQL 197/258, mORMot2 368/599,
DelphiMVCFramework 722/1,028, doublecmd 716/941; 0 diffs, deferrals as before); dumps identical
(SynEdit 73,534, HeidiSQL 162,631, mORMot2 431,299, doublecmd 291,207 lines); large files, kernel
opted in vs reference: mixed 1.2 / 3.5 / 6.0 vs 1.3 / 3.7 / 6.8 s, members 0.9 / 2.4 / 4.3 vs
1.0 / 2.6 / 4.9 s, hex and comments equal.

**Builds:** `npm run build` and `scripts/build-kernel.sh` clean (the 3 rustc warnings are in
go.rs and rustlang.rs, as before). `cargo clippy --release`: nothing in `pascal.rs`; its 31
errors are all in other modules, as on the base.

The regression gate and the full suite ran on the committed tree; their results are in the
commit message.
