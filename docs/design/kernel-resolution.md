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
port calls the Rust function and the helper goes. strip-comments.ts, jsx-code.ts and
cpp-raw-strings.ts are ported whole: see "The text leaves" below.

## The text leaves (strip-comments, jsx-code, cpp-raw-strings)

Almost every resolution function reads source text through three small modules: it strips
comments (and strings) before it runs a pattern, reads a JSX file as code, or asks which lines of a
C++ file a raw string or a block comment covers. They are ported whole, statement for statement,
so a later port calls Rust for them and never a host helper. Nothing is routed by them: they are
leaves a ported function calls.

| Reference | Port | What a port calls |
|---|---|---|
| `stripCommentsForRegex(content, lang)` | `resolve/strip.rs` | `strip::strip_comments_for_regex(&units, lang)` (a `Vec<u16>` of the same length); each stripper alone: `strip_python`, `strip_ruby`, `strip_rust`, `strip_erlang`, `strip_php`, `strip_go`, `strip_c_style(&units, single_quotes)`; `strip_comments_javascript` |
| `blankStringContents(text, regexLiterals?)` | `resolve/strip.rs` | `strip::blank_string_contents(&units, Some(&mut offsets))` or `None` |
| `templateLiteralTextAt(src)` | `resolve/strip.rs` | `strip::template_literal_text_at(&units)`: `None` (the reference's `null`) or a `TemplateText` whose `.at(offset as f64)` is the closure's answer |
| `REGEX_START_BEFORE.test(w)`, `REGEX_AFTER_KEYWORD.test(w)` | `resolve/strip.rs` | `strip::regex_start_before(w)`, `strip::regex_after_keyword(w)` |
| `jsxCode(src)` | `resolve/jsx_code.rs` | `jsx_code::jsx_code(&units)`: `Option<Vec<u16>>` |
| `cppNonCodeLines(file, context)` | `resolve/cpp_raw_strings.rs` | `cpp_raw_strings::cpp_non_code_lines(file, ctx)`: an `Rc<NonCodeLines>`, `.get(line)` as the map's `get` |
| `cppLiteralsBlanked(text, line, rawLines)` | `resolve/cpp_raw_strings.rs` | `cpp_raw_strings::cpp_literals_blanked(&line_units, line, &raw)` |
| `clearCppRawStringMemos(context)` | the epoch | nothing: see below |

Every offset, column and length is a UTF-16 code unit; a text may hold a lone surrogate, `\r`
without `\n`, U+2028, U+2029 or a NUL, and each port reads it as the reference does. The base's
`matchJsSuperCall` port now calls these (`strip_comments_javascript`, which is
`strip_c_style(&units, true)`, and `blank_string_contents(…, None)`); `commonjs::strip_c_style`, the
CommonJS pass's copy of the same stripper, is left where it is, and a Rust test holds the two equal.

**The memo of `cppNonCodeLines`.** The reference keeps its answer per context object and file
(`RAW_STRING_LINES`, a `WeakMap`), dropped by `clearCppRawStringMemos` in the resolver's
`clearCaches`. The port keeps it through `Context::file_memo` / `keep_file_memo`, a context's way to
keep a value a port derives from one file's text (not a member: no host call). `JsContext` keeps it
beside `readFile`'s own answer: under the session's text view, with `readFile`'s rule (the epoch),
counted in the thread's byte budget, and freed when the epoch moves, which `clearCaches` does. So
nothing in the kernel clears it by name, and there is no process-wide cache. A context that keeps
nothing (a context no resolver made, which the route answers by callbacks alone) reads the file
again on each call; the reference's `WeakMap` would keep it for that context object, which differs
only if such a context's `readFile` answers differently over time. `DataContext` keeps it per
object, as one context object does.

**Patterns.** All seven are written by hand beside their JavaScript source, because each runs once
per character, per `/` or per quote, where a general pattern engine would cost more than the test: `REGEX_START_BEFORE`, `REGEX_AFTER_KEYWORD`,
`/[\w$]/` (strip.rs); `/(?:u8|[uUL])?R$/`, `/^[^\s()\\]*$/` (cpp_raw_strings.rs); `/[\r\n]/` and
`/[^\r\n]/g` in `blankRanges` (jsx_code.rs). Each module's comment says how.

**Quirks kept** (each module's comment has the full list): the strippers blank comments and
Python's triple-quoted strings only, keep each `\n` and blank a `\r`; a string ends at `\n`, never at
`\r`, U+2028 or U+2029, and an escape skips the unit after it, a `\n` too; C-style mode without
single quotes (Java, C#, Swift, C, C++) reads `'"'` as opening a string at its `"`, and a backtick
opens a string over lines in every C-style language; Ruby's `=begin` counts after spaces and tabs only
(a `\r` ends a line's start) and `=beginx` counts; Rust's block comments nest and a lifetime `'a`
hides a comment opener up to the next `'` on its line; Erlang's `$` takes the next unit as data;
`stripCommentsForRegex` returns a text of an unknown language as it is. `blankStringContents` reads a
`/` as a regex literal from the 32 units before it (`^` is that window's start, so 32 units of white
space open a regex), blanks an escaped `\n` with its backslash (the line count changes) and keeps a
template's own `\n`s. `templateLiteralTextAt` looks back past spaces, tabs, `\n` and `\r` only, and
reads `REGEX_AFTER_KEYWORD` on the 11 units up to the word unit before a `/`. `jsxCode`'s white space
is eight units (U+2028, U+2029 and every other unit above 127 but U+00A0 and U+FEFF is an
identifier's unit, a lone surrogate too), a string ends at `\n` or `\r` but an escape takes `\r\n`
whole, a `}` closing an interpolation leaves "the last token ends an expression" as the code inside
left it, the steps are counted (four a unit plus 65,536) over every reading together and at most 64
elements are read again. `cppNonCodeLines` cuts lines at `\n` only and does not count a `\r` in a
column, takes a raw string's delimiter only within 16 units with no white space, `)` or `\`, and keeps
a line only for a range wider than 0; `cppLiteralsBlanked` blanks a raw range whole, past the line's
end too, and counts an entry with no ranges as an entry.

**Where the reference reads more than the text.** Each of these is kept equal in output and made
linear in the port; the reference is not fixed here (the growth table below measures them):
`BlankedText.blank` looks for the next `\n` past each blanked range (a text of one line with many
comments reads to its end for each); a `/` that may open a regex literal and does not close is read
to the end of its line from each such `/` (blankStringContents, templateLiteralTextAt and jsxCode's
`regexEnd`; the port's `SlashScan` keeps its answers by offset and class once it has read past twice
the text); `cppNonCodeLines`'s `seek` and `mark` look past the range for a `\n` and count `\r`s from
the line's start for each mark, and look for the `(` after each `R"` to the end of the file (only 17
units can give a delimiter); `cppLiteralsBlanked` tests each quote against every range of its line.

**Steps** (`debugResolveStep`): each function by its reference's name (`stripCommentsForRegex` with
the language as `arg`, `blankStringContents`, `blankStringContentsRegexLiterals`,
`templateLiteralTextAt`, `regexStartBefore`, `regexAfterKeyword`, `jsxCode`, `cppNonCodeLines`,
`cppLiteralsBlanked` with `arg` `[line, [...rawLines]]`) and each stripper alone (`stripPython`,
`stripRuby`, `stripRust`, `stripErlang`, `stripPhp`, `stripGo`, `stripCStyle`,
`stripCStyleSingleQuotes`). Three forms: the name with a text (the answer as JSON); `json:<name>` with
a JSON list of inputs, each as `JSON.stringify` writes it (so a lone surrogate crosses), and a JSON
list of answers; `time:<name>` with one input as JSON, answering the milliseconds the port took.
Answers that are not text are JSON: the offsets of `regexLiterals` (`{"text":…,"regexLiterals":[…]}`),
the map of `cppNonCodeLines` (`[...map]`), and `templateLiteralTextAt`'s answers at every offset from
-1 to the length + 1 (a string of `1` and `0`, or `null`).

**Proof** (`scripts/resolve-leaves-parity.mjs`, `scripts/resolve-leaves-lib.mjs`,
`__tests__/kernel-resolve-leaves.test.ts`): each function's steps give the reference's answer, as JSON text, on:

- **Real projects**: 38 shallow clones, three or more per family the strippers serve (Python,
  Ruby, Rust, Erlang, PHP, Go, JavaScript, JSX, TSX, Java, C#, Swift, C, C++): 9,668 source files,
  each as written, three damaged copies (cut, spliced, a quote or comment opener dropped or added)
  and four scrambled ones (lines shuffled, tokens of the functions' vocabulary inserted), 67,676
  copies, every function on every text (every stripper, whatever the file's language; the
  predicates on the windows before each `/`; `cppLiteralsBlanked` on each line with its file's raw
  ranges): 0 differences.
- **Every text of a few tokens** over each function's own alphabet (its quotes, escapes, comment
  openers and closers, `\n`, `\r`, a letter, and what its syntax turns on): up to 6 to 9 tokens,
  as many as about three minutes of one core allows: 18 to 153 million texts a function (835 million
  in all), `stripCommentsForRegex` 3.3 million in each of its 14 languages: 0 differences.
- **Random texts**: a million a function, up to 60 tokens of the alphabet and of units a scanner
  might mistake (U+2028, U+2029, NUL, lone surrogates, astral characters, `\r\n`, U+FEFF): 0
  differences.
- The test file: the references' own cases and every quirk above (with CRLF line ends too), the
  windows' edges, jsxCode's two bounds (one case where the step budget decides), the enumeration at a
  size that runs in seconds, random texts, this repository's sources, and a text of megabytes for
  each function on the shapes where the reference reads more than the text, bounded in time and
  checked against an answer built by hand and held to the reference on a small copy.

**Growth** (`resolve-leaves-parity.mjs growth`: 13 functions on 16 shapes at 0.3, 1.2 and 3.9 MB,
milliseconds, median of three interleaved runs, the port's time taken inside the kernel with its
answer written as JSON; one Apple silicon machine under the heavy lock, with other jobs' single-core
sweeps beside it). The port is linear on all 208: 3.9 MB costs 9 to 21 times 0.3 MB (13 for
linear), the widest being `templateLiteralTextAt` on strings, whose step asks the answer at every
offset (a binary search each). The reference is not linear on these shapes (a size is skipped when
the last time grown with the square of the size would pass 20 seconds):

| Function | Shape | Reference | Port |
|---|---|---|---|
| `stripCommentsForRegex`, C-style (both modes), PHP, Go, Rust | one line of `/* c */ x; ` | 96–114 / 1,467–1,707 / 15,651–18,230 | 1.3–1.4 / 4.8–5.9 / 16–23 |
| C-style without single quotes | one line of `'/**/' ` | 151 / 2,352 / skipped | 1.4 / 5.9 / 19.9 |
| `blankStringContents` | one line of `(/[ ` | 56,299 / skipped / skipped | 6.0 / 21.3 / 73.5 |
| `blankStringContents` | one line of `x = /[ ` | 33,243 / skipped / skipped | 4.2 / 18.5 / 61.5 |
| `templateLiteralTextAt` | `(/[ ` / `x = /[ ` | 44,839 / 23,308 at 0.3 MB, the rest skipped | 4.8–3.7 / 15.2–14.1 / 53.0–47.0 |
| `jsxCode` | `(/[ ` / `x = /[ ` | 48,365 / 27,832 at 0.3 MB, the rest skipped | 5.8–4.4 / 23.4–17.6 / 78.1–58.2 |
| `cppNonCodeLines` | one line of `/* c */ x; ` | 306 / 4,665 / skipped | 4.7 / 16.3 / 54.6 |
| `cppNonCodeLines` | `R"` repeated | 281 / 4,200 / skipped | 1.3 / 5.0 / 16.2 |

`cppLiteralsBlanked`'s test of each quote against every range of its line is not in the table (the
growth shapes give a line few ranges with quotes); the test file's megabyte case has that shape.

**Planted faults**, one at a time in a copy, each built into a binary of its own and run through
the Rust tests, the test file, the enumeration (a small size), a hundred thousand random texts a
function and thirteen of the projects:

| Fault | Refused by |
|---|---|
| an escape skipped one unit short (the strippers' strings) | Rust tests, test file, enumeration, random, projects |
| a `\n` blanked by `BlankedText` | Rust tests, test file, enumeration, random, projects |
| PHP's backtick forgotten as a quote | test file, enumeration, random, projects |
| a raw string's delimiter compared one unit short | Rust tests, test file, enumeration, random, projects |
| `REGEX_START_BEFORE` read on 31 units, not 32 | test file (the windows' edges), projects |
| a column counted in characters (a surrogate pair as one) | test file, random, projects |
| the slash scan's kept answers keyed by offset alone | Rust tests; the test file once it had the case of a slash read in a class by long scans and later out of one |
| `default` dropped from jsxCode's keywords | the test file, once it had each keyword right before a `<` and a `/` (before, nothing: `default:` resets the state at its colon) |
| `REGEX_AFTER_KEYWORD` read on 10 units, not 11 | test file (the windows' edges) |

The enumeration does not reach the windows' edges (32 and 11 units) nor astral characters in C++;
the written cases and the real projects do.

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
