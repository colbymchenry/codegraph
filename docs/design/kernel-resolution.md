# Resolution in the native kernel

The native kernel (`codegraph-kernel/`) extracts every supported language and template format with
the TypeScript reference's result. The next layer is **resolution** (`src/resolution/`): turning
the names a file mentions into edges. It moves into the kernel the way extraction did, piece by
piece: each TypeScript function stays as the **reference** (the definition of correct, quirks
included) and the **fallback**, and its port in `codegraph-kernel/src/resolve/` answers for it
only where it gives the reference's answer.

This page is the base every later package stands on: the seam (how a Rust function reads the
graph), the route (how a call reaches the port), check mode (how a port is proven), and the recipe
for adding a function. Three small functions prove the seam end to end: `js-super-calls.ts`
(`matchJsSuperCall`, `isJsSuperCallSite`), `cpp-constructor.ts` (`isCppConstructorRef`,
`matchCppConstructor`) and `shopify-themes.ts` (`matchShopifyThemeFile`).

## The seam: the context

Every resolution strategy reads the graph through one interface, `ResolutionContext`
(`src/resolution/types.ts`, 42 members), answered by the resolver's `createContext()` from its
caches, the database and the disk. A Rust function takes what its reference takes: the reference
(`UnresolvedRef`) and a context, `trait Context` (`codegraph-kernel/src/resolve/context.rs`): the
same 42 members, in snake case, in the order of `MEMBERS` (mirrored by `RESOLVE_MEMBERS` in
`src/extraction/kernel/layout.ts`; the loader routes nothing to a binary whose table differs).
A member the reference marks optional returns `Option` (`None`: the context has no such member,
which the reference tests with `context.m?.(…)` and a port must test the same way); one that can
answer `null` returns an inner `Option`.

Two backends answer the trait:

- **`JsContext`** (`js_context.rs`): every member is a call back into JavaScript, through one host
  function the route hands each run (`host(code, a, b, c)` in `src/resolution/kernel-route.ts`),
  which asks the very context object the reference would have read (the view `resolveOne` chose)
  and encodes its answer. A Rust function therefore sees exactly what the reference sees: the same
  caches, the same row order, the same view. Parity of a port is parity of a pure function.
- **`DataContext`** (`data_context.rs`): answers from data, for tests (the shared cases, below, and
  `debugResolveRunOnData`).

A native backend over the database comes later, behind the same trait; no ported function changes.

### What crosses, and how

- **Nodes** cross as packed lists (`resolve/node.rs`, `writeNodes` in kernel-route.ts): a 16-byte
  header (version, count, the array's handle, the arena's offset), a 128-byte row per node (the
  extraction node row of `buffers.rs`, then `filePath`, `language`, `updatedAt` and a flag byte),
  then a UTF-8 arena. The route encodes an array once (a WeakMap by the array's identity: the
  resolver's caches return the same array while it is cached). `[]` and absent, `null` and
  `undefined` (`visibility`, which `rowToNode` passes through as `null`) stay apart.
- **Text** (`readFile`, `scanFile`, `getFileLines`) crosses as UTF-16 code units (napi's
  `Utf16String`): offsets and columns in the reference count code units, and a lone surrogate in a
  file must reach the port as it is. Lines cross as one string, `"<count>:"` and the lines joined
  by `\n`; a count that disagrees (a line holding a line feed, which `split(/\r?\n/)` cannot make)
  is a deferral.
- **Names, paths, ids** are Rust strings. A string the kernel cannot hold exactly (a lone
  surrogate, `isWellFormed()` false), a number that is not a row's integer, a kind outside
  `NODE_KINDS`, or a `null` where the reference has a string marks the node *unreadable*; the
  reference handed over is checked the same way. Reading such a value **defers** the call: the
  route answers it with the reference.
- **Lists of strings** cross as `"<count>:"` and the items joined by NUL; **other values** (import
  mappings, re-exports, the module configuration, `resolveImport`'s answer) as JSON text, `Map`s
  as `{"$map": [[key, value], …]}`, read by `resolve/json.rs` (objects keep their keys in order).
- **The reference** is handed over once per reference object (`resolveBegin`), not per function:
  the route remembers, per session, the object and its fields, and hands it over again only when
  either changed.
- **An answer** crosses back as a small record (`resolve/outcome.rs`, `decodeOutcome`): a tag
  (`undefined` = not mine, `null` = stop, `false`, `true`, a ResolvedRef, *defer*), then for a
  ResolvedRef its target, confidence, `resolvedBy`, the optional edge kind and `byName`, the
  metadata as ordered (key, JSON value) pairs (`undefined` values kept: the key order is what an
  edge's JSON stores), `alsoTargets`, then the writes the function made to the reference object.
  `original` never crosses: the route puts the caller's own object there (identity matters:
  `persistDeferredReferences` matches resolved references by it, `parkable` by `lastResolved.ref`).

## What the kernel keeps

The kernel keeps an answer of `JsContext` under (session, view, member, arguments), for as long as
the resolver's own caches could have given the same answer, never longer, and never more than a
byte budget:

- **A session is one resolver.** A native module is loaded once per process: the main thread, every
  resolver worker thread (each with its own `ReferenceResolver`, caches and database connection) and
  the fresh resolver `refreshSynthesis` makes beside the first one all reach the same Rust code.
  The kernel's state lives in a thread-local map by session id (`js_context.rs`, `with_session`);
  the route makes one session per `ReferenceResolver` (`createKernelSession`, in its constructor)
  and says which context objects read for it (`bindKernelContext`: the resolver's context, the
  mockless view and every class-expression-free view).
- **Ids are the kernel's.** The kernel's state belongs to the thread and outlives any one instance
  of the route's module (a test runner's module registry per file in a reused worker, a
  require-cache reset, a second copy of the package): so session ids, view ids and node-list handles
  all come from the kernel (`resolveNewId`, one counter for the process), never from the route.
  Every run names the serial of the hand-over it is for (`resolveBegin` returns it); a session that
  holds another hand-over, or none, defers. Each instance of the route has its own session for
  contexts no resolver made (a test's object, `diskContext`), which keeps nothing: those are
  answered by callbacks alone, and never on a reference another instance handed over.
- **A session ends** when its resolver says so (`ReferenceResolver.endKernelSession`: the fresh
  resolver of `refreshSynthesis` in its `finally`, a resolver worker on close or reopen, a
  `CodeGraph` on close or when it replaces its resolver); a resolver that never says so is ended
  when the garbage collector collects it (a `FinalizationRegistry`), and a thread holding more than
  64 sessions drops the least recently used (its next run starts empty). An ended resolver's
  contexts are still answered, by callbacks alone.
- **An epoch** is moved by the resolver wherever its caches could start answering differently:
  `clearCaches()` (every cache), `warmCaches()` and `warmCachesYielding()` (`fileExists` and
  `isAbsentName` answer from the warmed sets afterwards), `adoptProjectScans()` (the existence
  memo is filled from another thread's probes) and `getModuleConfigSnapshot()` when it drops the
  Cargo crates and include directories. The route tells the kernel at once
  (`resolveSessionEpoch`) for a session that has run there, and the kernel frees every answer of the
  session then, not at the session's next run (which after an index's last pass never comes).
- **A generation** is moved by `advanceSupertypeGeneration()` (every batch entry point): the three
  supertype members read the `implements` / `extends` edges resolution stores between batches, and
  their answers are freed when it moves. Nothing else the context answers reads stored edges.
- **A view** is a context object (`viewOf`): the mockless view and the class-expression-free views
  answer some members differently, so one view's answer is never used for another's. The members
  that answer a file's text (`readFile`, `getFileLines`, `fileContains`) are kept under a *text view*
  instead (`textViewOf`): one id per set of the three functions that answer them. A view the resolver
  makes spreads its base and shares its functions, so a file's text is kept once, whatever the view;
  a context with functions of its own (`diskContext`) has a text view of its own. The ids hang off the
  function objects through nested WeakMaps, so they go with the resolver's context (a server makes
  a resolver per synthesis refresh).
- **The budget.** What a thread keeps, all its sessions together, is held to `ANSWER_BUDGET` =
  32 MiB, counted by each answer's bytes (text as two bytes a code unit, nodes by their strings, a
  few words for each list item and key): the order of what a resolver keeps itself of file text
  (`fileCache` and `fileLinesCache`, 1,000 files each by default). An answer larger than the budget
  is not kept; one that would take the thread past it drops every kept answer of the thread first
  (they are asked again when needed). Measured: 3,000 files of 100 KB of lines read once each
  through one resolver kept 3,000 answers and grew the process 740 MB before the budget; with it,
  140 answers and 44 MB.

Each member's rule (`Member::keep`, `context.rs`):

| Member | Kept | Why |
|---|---|---|
| `getNodesInFile`, `fileHasExportedNode`, `getExportedNodesInFile`, `getNodesInFileNamed`, `getNodesByName`, `getNodesByQualifiedName`, `getNodesByKind`, `getNodesByLowerName`, `getMethodMatches` | epoch | node rows do not change within a resolution window (`runPostExtract` writes nodes, then clears) |
| `isAbsentName` | epoch | the warmed name set; `warmCaches` moves the epoch |
| `fileExists`, `isIndexedFile` | epoch | the known-files set and the existence memo; `warmCaches` / `adoptProjectScans` move the epoch |
| `readFile`, `fileContains`, `getFileLines` | epoch | the content caches (file text read once per window) |
| `getProjectRoot` | epoch | constant |
| `getImportMappings`, `getReExports` | epoch | cached per file (by file only in the reference: the first caller's language decides; the kernel keys by both arguments, so it asks the resolver for a new language and gets the resolver's answer) |
| `getProjectAliases`, `getNearestAliases`, `getPhpWebRoot`, `getGoPackageDir`, `getWorkspacePackages`, `getCppIncludeDirs`, `getCargoCrates` | epoch | module configuration, dropped by `resetModuleConfig` / `initialize` / `refreshWorkspacePackages` (each clears the caches) and `getModuleConfigSnapshot` (moves the epoch) |
| `getSupertypes`, `getSupertypeNodes`, `getSuperclassNodes` | generation | they read stored `implements` / `extends` edges |
| `getNodeById` | epoch, a node found only | `rememberNode` can add a node the index lacks, so an absence can end within an epoch |
| `rememberNode`, `noteModuleConfigFile` | never | effects: every call reaches the resolver |
| `iterateNodesByKind` | never | a stream (chunks of 256 nodes per callback) |
| `scanFile`, `getAllFiles`, `listDirectories`, `getNodeNamesOfKinds`, `getNodeNamesOfLanguageKinds`, `getCppIncludeNodes` | never | the reference asks the database or the disk on every call |
| `resolveImport`, `isOutOfRepoImport`, `resolveModuleFile`, `isDeclaredPackage` | never | they read through the import resolver's own memos and the package probes |

What the native backend will have to reproduce, because the first backend inherits it from the
reference's own answers: rows with no `ORDER BY` (`getNodesByLowerName` in rowid order, the C/C++
include nodes), the file-only keys of the import-mapping and re-export caches, `lower()` folding
ASCII only in SQLite where JavaScript folds all of Unicode, and `withoutObjectDataMembers` hiding the
TS/JS `field` nodes of object literals from every list.

## Identity the reference relies on

- `ResolvedRef.original` is always the caller's own object (above).
- **Memos keyed by a cached array's identity** (`WeakMap<Node[], …>` in `nodes-around.ts`,
  `import-lookup.ts`, `synth-utils.ts`, the "source-array guard" memos of frameworks): a port keys
  the same memo by the list's **handle**, the route's id of the array it encoded (bytes 8..12 of a
  node list; every `Node` the kernel holds carries `origin.handle` and `origin.index`). The route
  hands out one handle per array for the array's life, so a handle is the array's identity.
- **A node handed back** (`rememberNode`) is found by its handle and index on the route's side
  (a `WeakRef` per encoded array): the reference gets the very object it handed out. A handle whose
  array was collected is a deferral, never a copy.
- **Marks on a reference** (`WeakMap<UnresolvedRef, …>`: `RUST_CHAINED_CALLS`, `PY_CHAIN_GUESSING`,
  …): the session's current-reference record (`Session.current`) does not hold them: the route hands
  the same object over again after a write to it, and a routed call inside a member replaces the
  record. A mark read only within the one function call that sets it lives in that run (a Rust
  local). A mark one call sets and a later call reads must be keyed by the reference object on the
  route's side (a `WeakMap` there, read through a host member) until the per-reference pipeline is
  ported, when the pipeline's own record of the reference holds it.
- **What the reference may change in place.** The encode-once cache and the answers the kernel keeps
  rest on the reference never writing to a list its context handed out, nor to a node or a mapping
  after handing it out. Checked over 30 real projects in 27 languages, the reference alone with every
  list a context member returns behind a recording proxy and every node and mapping compared at the
  end: no write.

## The route

`src/resolution/kernel-route.ts`. A ported function is wrapped where it is defined:

```ts
export function matchJsSuperCallReference(ref, context) { … }      // the reference, unchanged
export const matchJsSuperCall = routed('matchJsSuperCall', writtenOnSuperGate, matchJsSuperCallReference, undefined);
```

`routedOnReference` wraps a function of the reference alone (`isCppConstructorRef(ref)`); the
kernel runs it on an empty context. A call:

1. **Off** (`CODEGRAPH_KERNEL_RESOLVE=0`, the kill switch `CODEGRAPH_KERNEL=0`, no binary, a
   binary that does not list the name in `contractInfo().resolve`, or one whose
   `resolveMembers` differ): the reference.
2. **The gate** false: `notMine` (`undefined`, `null` or `false`, the reference's own first
   refusal) without a crossing. The gate is the cheap test of the function's first refusals (its
   language, its kind, the shape of its name), and must be exactly those: check mode proves it.
3. **On** (unset): `resolveBegin` (once per reference object), then `resolveRun(session, view,
   epoch, generation, presence, id, host)`. A *defer* (a value the kernel cannot hold, a callback
   that threw, a session the kernel no longer holds) is answered by the reference, which meets the
   same failure itself if it is one; a kernel failure (a panic, under `extract_file`'s guards:
   `panic_guard::catch` and `stack::run_guarded`) too, with one warning per function.
4. **Check** (`CODEGRAPH_KERNEL_RESOLVE=check`): both engines, below.

`contractInfo()` lists `resolve` (the functions, in the order `resolveRun` numbers them),
`resolveMembers` and `resolveHelpers`. A binary built before resolution lists none of them and every
call is the reference's; a route that knows no name the binary lists never asks for it; a binary
whose members are numbered otherwise is not routed to.

Counts per function and thread (`kernelRouteCounts()`): calls, the reference's (route off), kept
back by the gate, answered by the kernel, deferred, failed, differences, gate violations, and of
the answers past the gate how many were a result, `null`, `true`. With
`CODEGRAPH_KERNEL_RESOLVE_STATS=<file>` each thread appends its counts as a JSON line (the main
thread as the process exits, a resolver worker as it closes).

### Check mode

Every call runs both engines and compares their answers field by field: the outcome (`undefined`,
`null`, a boolean, or a ResolvedRef), `original` the very reference given on both sides, the
target, the confidence (`Object.is`), `resolvedBy`, the edge kind, `byName`, the metadata with its
key order, `alsoTargets`; and the reference object after each side. The first difference throws
`KernelResolveDifference` with the function's name and the reference; the reference's answer is
the one returned. A reference the gate kept back is run through the reference function, which must
answer `notMine` (else a gate violation, which throws too).

**Effects.** Each engine sees the reference as it was before the call: what the reference function
writes to the reference object is put back before the kernel runs, and compared with the writes
the kernel's record declares, then the reference's writes stand. An effect outside the reference
object and the result (a deferral queue, `rememberNode`, a memo of the resolver) must not happen
twice: a port does not perform it, it returns it as data in its record, and the route performs it
for the kernel's answer when the route is on, and in check mode only compares it with what the
reference did (the reference's effect is the one that happens). None of the three functions here
has such an effect; the record's write list is the channel a later one extends.

### Functions not ported yet

A ported function may call a TypeScript function whose package has not landed. It calls it through
the context, as a **host helper** (`HELPERS` in `context.rs`, `registerHostHelper` in
kernel-route.ts, numbered from 64 in the callbacks): the TypeScript function runs for the current
reference and through the same context view, and its answer crosses as JSON. `matchCppConstructor`
calls `resolveCppAliasedType` (cpp-type-aliases.ts, 956 lines) so; when that module is ported, the
port calls the Rust function and the helper goes. `stripCommentsForRegex(text, 'javascript')` is the
stripper the CommonJS pass already ported (`commonjs::strip_c_style`); `blankStringContents` is
ported in `resolve/strip.rs` for the callers here (the rest of strip-comments.ts goes with the shared
leaves).

## Adding a function: the recipe

1. **Read the reference** and everything it calls. List its quirks; never fix one: report it.
2. **Rename and wrap** in its own module: `export function fooReference(…)` unchanged, and
   `export const foo = routed('foo', gate, fooReference, notMine)` (or `routedOnReference`). The
   gate is exactly the reference's first refusals; the reference calls other references, never the
   routed names.
3. **Port statement for statement** in `codegraph-kernel/src/resolve/<module>.rs`, reading the graph
   only through `&dyn Context`. JavaScript's semantics: offsets and columns in UTF-16 code units
   (`resolve/js.rs` for `slice`, `startsWith`, an array read with any number; `jstext.rs` for `\s`,
   `\w`, `\b`, `trim`); a regular expression written out by hand beside its JavaScript source, or
   through the shared regular-expression layer once it lands; an insertion-ordered map where the
   reference iterates a `Map` or a `Set`; a stable sort where it sorts. An unported callee is a host
   helper (above). A memo keyed by an array's identity keys by its handle; marks on a reference live
   on `Session.current`.
4. **Register** the name in `RESOLVE` (`resolve/mod.rs`, appended) and in `run`.
5. **Prove it**: add cases to `scripts/kernel-resolve-cases.mjs` (written shapes from the
   reference's own tests and its edges, and a small project shaped like them, recorded) and
   regenerate `__tests__/fixtures/kernel-resolve/cases.json` (every expectation is the reference's
   answer); the Rust unit test and `__tests__/kernel-resolve-parity.test.ts` then hold the port to
   them three ways (the reference, the port on data, the port through the route in check mode).
   Run `scripts/resolve-parity.mjs` over real projects that exercise the function (zero
   differences, zero gate violations), `scripts/benchmarks/large-files/compare-graphs.mjs` against
   the base with both parsers (`CODEGRAPH_KERNEL_LANGS=none` reads with the wasm extractor and keeps
   the route on), the test files that name the module, and plant faults.
6. **Document** the quirks in the module's comment and the counts in the pull request.

## What was measured (the base, three functions)

**Check mode over real projects** (`scripts/resolve-parity.mjs`, one thread; calls / kept back by the
gate / answered by the kernel; no difference, no gate violation, no deferral, no failure on any):

| Project | Files | isCppConstructorRef | matchCppConstructor | isJsSuperCallSite | matchJsSuperCall | matchShopifyThemeFile |
|---|---|---|---|---|---|---|
| Chart.js | 1,886 | 24,805 / 24,805 / 0 | – | 601 / 180 / 421 | 24,805 / 15,390 / 9,415 | 24,805 / 24,805 / 0 |
| nest | 2,829 | 152,180 / 152,180 / 0 | – | 2,338 / 1,347 / 991 | 152,180 / 102,256 / 49,924 | 152,180 / 152,180 / 0 |
| leveldb | 154 | 11,308 / 1,817 / 9,491 | 606 / 0 / 606 | 350 / 350 / 0 | 10,166 / 10,166 / 0 | 10,166 / 10,166 / 0 |
| SFML | 831 | 73,409 / 46,409 / 27,000 | 1,028 / 0 / 1,028 | 1,321 / 1,321 / 0 | 51,031 / 51,031 / 0 | 51,031 / 51,031 / 0 |
| Dawn (Shopify theme) | 404 | 2,968 / 2,968 / 0 | – | 86 / 0 / 86 | 2,777 / 1,821 / 956 | 2,968 / 2,777 / 191 |
| Skeleton theme | 43 | 28 / 28 / 0 | – | – | 14 / 13 / 1 | 28 / 14 / 14 |

With resolver workers allowed (nest, SFML, Chart.js; the counts of three threads added up), the same
counts and no difference. Of the answers past the gate: `matchJsSuperCall` 76 results and 7 `null`,
`matchCppConstructor` 426 results and 1,208 `null`, `matchShopifyThemeFile` 205 results.

**Graphs**: identical to the base's (no route) on the six, with the kernel's extraction and with the
wasm extractor (`CODEGRAPH_KERNEL_LANGS=none`, route on), and with the kill switch.

**Planted faults**, one at a time in a copy: an answer kept past an epoch (refused by the Rust test
of the sessions and the epoch test of the suite), one view's answer used for another (the view
test), the metadata pairs written backwards (two Rust tests of the record and the record test of
the suite), `null` written for `undefined` (the Rust round trip and 32 shared cases), and an
off-by-one in `isJsSuperCallSite`'s line (the Rust shared cases, 57 tests of the suite, and check
mode over Chart.js, whose index stopped at the first difference).

**Speed** (Apple silicon, 8 cores, Node 22; medians of seven, route on against off, interleaved):

| What | Off | On |
|---|---|---|
| A call kept back by the gate, outside a `resolveOne` (switches read per call) | 190 ns | 378 ns |
| The same inside one `withRouteMode` (as `resolveOne` runs them: switches read once) | 6 ns | 15 ns |
| A call that crosses, answers kept (`matchShopifyThemeFile`, a resolver's context) | 286 ns | 1,820 ns |
| The same, nothing kept (a context no resolver made) | 292 ns | 2,719 ns |
| `isCppConstructorRef`, C++ calls | 227 ns | 1,532 ns |
| `matchJsSuperCall`, TypeScript calls, lines kept | 513 ns | 1,702 ns |
| `resolveOne` over every reference of nest (151,067), one thread | 3,330 ms | 3,602 ms (+8.2%) |
| `resolveOne` over every reference of SFML (73,355), one thread | 1,530 ms | 1,634 ms (+6.8%) |
| Whole index of nest (`CodeGraph.init`; the first round, before the switches were read per reference) | 7,770 ms | 7,823 ms (+0.7%) |
| Whole index of SFML (likewise) | 6,203 ms | 6,324 ms (+2.0%) |

A call that crosses pays the hand-over and the run, 1.2 to 2.5 µs. That is the interim cost of one
crossing per function, and it ends when the per-reference pipeline itself is ported (one crossing
per reference, then per batch). Speed is reported, not a gate.

**Memory** of a whole index of a synthetic JavaScript project (8,000 files of 40 KB, one `super`
call each, the resolver workers as the defaults set them; two rounds each, interleaved): route on,
peak 5,704 and 5,568 MB, resident after the index 1,033 and 918 MB; route off, peak 5,662 and
6,216 MB, resident after 696 and 1,133 MB. Before the byte budget and the early frees, the route on
peaked at 6,220 and 6,416 MB and held 1,933 and 1,902 MB after the index.

## What the base does not have yet

- **No port writes to the reference object yet.** `resolveRun` always encodes an empty write list;
  only the record, the route (which applies the writes) and check mode (which compares them) know
  writes. The first port that sets `nameTail` or the like fills the list.
- **`resolveImport` with another reference.** When a port passes the run's own reference unchanged,
  the route hands the member the caller's own object. A reference the port derives (`{...ref,
  referenceName: x}`) is rebuilt from JSON on the route's side, so memos the import resolver keys by
  the reference object and the answer's `original` are not the caller's; check mode will show it as
  a difference wherever the reference's answer depends on that identity.

- The regular-expression layer (a translator to the `regex` crate and `regress` behind one
  interface) is a separate package; the three functions here write their patterns out by hand.
- A port that returns effects outside the reference object (a deferral queue, `rememberNode` on the
  kernel's answer) needs the record's effect list extended past the writes to the reference.
- `iterateNodesByKind` streams by chunks through the callback; a synthesis pass over every node of a
  kind will want the native backend.
- Only the members the three functions read have been exercised on real projects
  (`getFileLines`, `readFile`, `getNodeById`, `getNodesByQualifiedName`, `getNodesByName`,
  `getSuperclassNodes`, `fileExists`); the others are typed, answered and covered by the codecs'
  tests, and meet real data with the first package that reads them.
- The per-call crossing (the hand-over, the run) is not optimized; the
  pipeline's port removes most of it. `matchJsSuperCall`'s gate lets every TS/JS call by an
  identifier cross (its first refusal is the line at the call, which only the context knows): on
  nest 49,924 crossings for 43 answers that were not `undefined`.
