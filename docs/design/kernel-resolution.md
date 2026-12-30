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
kernel runs it on an empty context.

**The route is opt-in.** Unset (or empty) it is off, and every call is the reference's. The
reason is measured cost: each ported function is called once per reference from the TypeScript
loop and crosses into the kernel every time, and on 2.4 MB files those crossings made resolving 2
to 18% slower than the TypeScript path while the port gave nothing back until a whole language
resolves in Rust. The rule is that the route is never slower than the release. So a function is
switched on per language later, when that language resolves wholly in the kernel. The switches:

- `CODEGRAPH_KERNEL_RESOLVE=1` (or `on`): the kernel answers, the reference is the fallback.
- `CODEGRAPH_KERNEL_RESOLVE=check`: both engines answer, and the answers are compared (below).
- `CODEGRAPH_KERNEL_RESOLVE` unset, empty or `0`, or `CODEGRAPH_KERNEL=0`: the reference. Any other
  value is the reference too, with one warning per process.

A call:

1. **Off** (unset, `0`, the kill switch `CODEGRAPH_KERNEL=0`, no binary, a binary that does not
   list the name in `contractInfo().resolve`, or one whose `resolveMembers` differ): the reference.
2. **The gate** false: `notMine` (`undefined`, `null` or `false`, the reference's own first
   refusal) without a crossing. The gate is the cheap test of the function's first refusals (its
   language, its kind, the shape of its name), and must be exactly those: check mode proves it.
3. **On** (`CODEGRAPH_KERNEL_RESOLVE=1`): `resolveBegin` (once per reference object), then `resolveRun(session, view,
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

**A memo both engines fill** (since `resolveViaImport`, the first ported caller of
`resolveImportPath`). The import-path memo's miss has an effect (`noteModuleConfigFile`), and in
check mode the reference's own run fills the kernel's memo too: its nested `resolveImportPath`
calls are routed and checked, so the kernel answers each of them beside the reference. A port that
then calls `resolve_import_path` directly would meet a hit where the reference met a miss, and note
nothing where the reference noted a manifest. So the session keeps a journal of the `paths`
entries it makes (`Journal` in import_path.rs): `checked` opens a frame before the reference runs
(`resolveCheckBegin`), takes that run's entries out of the memo after it (`resolveCheckSwap`), runs
the kernel on the memo as the reference met it, and then (`resolveCheckEnd`) puts the reference's
entries back where the kernel made none if the kernel deferred or failed, or drops them otherwise
(the kernel's run has made the same ones). While the kernel runs, routed calls its callbacks make
(a host helper calling `resolveImportPath`, `context.resolveImport`) answer as when the route is
on: each was checked in the reference's run, and checking it again would compare a memo the
kernel's run has already filled. Every run of the kernel opens a frame of its own too (lib.rs): a
run that defers or fails drops the entries it made, so the reference, which answers it then, reads
and notes for itself, and a run that answers keeps them.

### Functions not ported yet

A ported function may call a TypeScript function whose package has not landed. It calls it through
the context, as a **host helper** (`HELPERS` in `context.rs`, `registerHostHelper` in
kernel-route.ts, numbered from 64 in the callbacks): the TypeScript function runs for the current
reference and through the same context view, and its answer crosses as JSON. `matchCppConstructor`
calls `resolveCppAliasedType` (cpp-type-aliases.ts, 956 lines) so; when that module is ported, the
port calls the Rust function and the helper goes. `resolveViaImport` calls thirteen of the name
matcher's functions so (see its section): `Context::helper(Helper, arg)`, the argument and the
answer as JSON, a node as `{"$node":[handle,index],"id":…}` (the route hands the helper the very
object, `nodeOfHelperArg`), a result without `original` (`helperResolved`, which refuses one for
another reference). The route counts the helper calls per thread (`kernelHelperCounts`, the stats
line's `helpers`) and the reasons calls deferred (`kernelDeferralReasons`, `defers`). strip-comments.ts, jsx-code.ts and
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

**Repeated scans.** Both readers now limit `BlankedText.blank` to the blanked range.
In TypeScript, once failed regex searches have covered the length of the input,
`blankStringContents` and `templateLiteralTextAt` record each unescaped offset they visit
separately inside and outside a character class. Both skip past a match, so a repeated visit
in the same state means the earlier search failed. The port's `SlashScan` keeps its answers
by offset and class once it has read past twice the length of the text.

In the TypeScript reference, `jsxCode`'s `regexEnd` still scans to the line end from each
possible regex opener that does not close. In `cppNonCodeLines`, `seek` and `mark` look past the
range for a `\n`, count `\r`s from the line's start for each mark, and look for the `(` after each
`R"` to the end of the file (only 17 units can give a delimiter). `cppLiteralsBlanked` tests
each quote against every range of its line.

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
offset (a binary search each). The reference timings below predate the TypeScript comment and
regex scan fixes. The reference showed nonlinear growth on these shapes (a size is skipped when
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

## The lookup leaves

Almost every resolution function asks a file the same few questions: which nodes are around this
line, which have this name, which function encloses this line, which import binds this name, which
line is this offset on. The reference answers them through five small modules whose point is that a
question costs the same in a file of forty thousand nodes as in one of forty
(`docs/design/large-file-performance.md`). They are ported, with the same answers in the same order:

| Reference | Port | What |
|---|---|---|
| `nodes-around.ts` | `resolve/nodes_around.rs` | `nodesAroundLine(In)`, `nodesNamed(In)`, `nodesUnder`, `nodesNamedLower`; `BLOCK_LINES`, `FEW_NODES` |
| `synth-utils.ts` | `resolve/synth_utils.rs` | `makeLineAt`, `lineAt`, `linesOf`, `releaseLineAtTexts`, `enclosingFn`, `enclosingValue`, `firstIndexOfEach`, `FN_KINDS` |
| `import-lookup.ts` | `resolve/import_lookup.rs` | `importsBoundTo`, `importsFrom`, `importsReadBy`, `pythonMemberImports`; `FEW_IMPORTS` |
| `object-members.ts` | `resolve/object_members.rs` | `isObjectDataMember` (the SQL fragment and the two filters stay on the context's side) |
| `js-builtins.ts` | `resolve/js_builtins.rs` | the six tables, generated by `scripts/gen-js-builtins.mjs` (`--check` fails when the TypeScript module changed and the file did not) |

Nothing is routed by this: no reference function changed, and the ports are what the functions
ported next call.

### Where each index lives, and when it goes

The reference keeps each index in a `WeakMap` keyed by the very array the context handed out: built
the first time a lookup is asked of the array, gone when the array goes. In the kernel a list the
context hands out is a value the session keeps for its epoch (above), so each index lives inside
that value:

| Reference memo | In the kernel | Built | Goes |
|---|---|---|---|
| `BLOCKS`, `BY_NAME`, `UNDER`, `BY_LOWER_NAME` (by the node array) | `NodeList` (`Nodes` = `Rc<NodeList>`, `node.rs`): one `OnceCell` each | the first lookup of its kind on the list, at 64 nodes or more | with the list |
| `ENCLOSING_FN`, `ENCLOSING_VALUE` (by the node array, then by line) | the same `NodeList` | one entry per line asked, at 64 nodes or more | with the list |
| `IMPORTS_BY_LOCAL_NAME`, `IMPORTS_BY_SOURCE` (by the mapping array) | `ImportList` (`Mappings` = `Rc<ImportList>`, `getImportMappings`' answer) | the first lookup of its kind, at 16 imports or more | with the list |
| `LINE_AT_TEXTS`, `LINES_OF_TEXTS` (the last four long texts, by the string) | `SourceText` (`Text` = `Rc<SourceText>`, `readFile`'s and `scanFile`'s answer): the newline index | the first line asked of a text of 2,048 units or more (`lineAt`, `linesOf`; `makeLineAt` at any length) | with the text |

A list the context hands out goes when the session lets go of it (the epoch moves, the budget is
passed, the session ends) and the run that holds it ends; a list or text a port made itself goes when
the port drops it. Two lists never share an index, whatever their contents or handles. A list is
never changed once made, so an index never goes stale (the reference would answer from a stale index
if a caller pushed to an array it had already asked; none does, see "What the reference may change in
place").

The base's types changed for this: `Nodes` was `Rc<Vec<Rc<Node>>>`, `Text` was `Rc<Vec<u16>>`,
`getImportMappings` answered `Rc<Vec<ImportMapping>>`. Each new type dereferences to the slice the
old one did (`[Rc<Node>]`, `[u16]`, `[ImportMapping]`), so code that read a list reads it unchanged;
`JsContext` and `DataContext` make them; the three ported functions of the base did not change and
still pass their proof.

**The budget.** An index's bytes count against `ANSWER_BUDGET` while it lives: each value adds what
its index holds when it builds it (`js_context::index_grew`: tables by capacity, keys by their
length, the line memo by its table's growth) and gives it back when dropped (`index_freed`). A kept
answer is admitted only when the kept answers, the live indexes and it fit the budget; an index that
takes the thread past it drops every kept answer, as an answer would (its own list too, if kept: the
index then lives as long as the run holds the list, and the next run that asks builds it again, as
an answer larger than the budget is asked again).

A view of its own decodes a list of its own: a file's nodes asked under two views (the mockless view
and the resolver's) are two lists with an index each, where the reference may have one array. Only
the cost differs. A session that keeps nothing (a context no resolver made) decodes a new list for
every run, and builds its index again in each run that asks; within one run a port asks the context
once and holds the list.

**Beside a port's per-file memo** (`Context::file_memo`, kept as `readFile`'s answer under the text
view). A text is fetched once per text view, so a `SourceText` kept under one text view is one value
whatever view asked for it, and its newline index is built and counted once (`INDEX_KEPT` counts per
value built, never per answer that holds it). Two text views (a resolver's context and one with text
functions of its own) fetch two texts, each with its own index, as each text is kept and counted
apart. A memo's bytes are the size its port declares for its own value (`keep_file_memo`); an index
built on a value inside a memo (a `SourceText` a port made and kept there) counts itself through
`INDEX_KEPT`. So nothing is counted twice provided a port declares its value's bytes without the
indexes of the lists or texts inside it, which it cannot know at the time it keeps them anyway.

### What a port calls

- **The nodes around a line**: `nodes_around_line_in(&nodes, line)` (or `nodes_around_line(ctx,
  file, line)`), `line` the reference's number as an `f64`. The answer is a `Picked`: iterate it
  (`iter()`, `positions()` for the places in the list), and filter it exactly as the reference
  filters (`n.start_line as f64 <= line && n.end_line as f64 >= line`). `is_whole_list()` is the
  reference's `=== nodes`.
- **By name, by owner, by name in any case**: `nodes_named_in(&nodes, Some(name))` (`None` for a
  name that is not a string), `nodes_under(ctx, file, qn)`, `nodes_named_lower(ctx, file, lower)`;
  the `_in` forms take a list in hand. The caller still filters by name where the reference does.
  `nodes_named_lower` answers an `Option`: `None` means not exact (below), and the port defers that
  call to the reference.
- **The function or value around a line**: `enclosing_fn(&nodes, line)` / `enclosing_value(&nodes,
  line)` (`Option<Rc<Node>>`, the list's own node), or `enclosing_fn_at` / `enclosing_value_at` for its
  place in the list.
- **The line of an offset**: `line_at(&text, idx)` on a `SourceText` (a context's text is one; a text
  a port made, `SourceText::new(units)` once, then every line asked of it); `make_line_at(&text,
  base)` gives a resolver whose `at(idx)` is the reference's closure; `lines_of(&text)` the
  `split('\n')`, each line a slice of the text. `release_line_at_texts()` does nothing and may be
  called where the reference calls it. An `undefined` index is `f64::INFINITY`.
- **Where names first occur**: `first_index_of_each(&units, names)` (names as UTF-16 slices; a
  `JsMap` in the reference's order) or `first_index_of_each_str`.
- **Imports**: `imports_bound_to`, `imports_from`, `imports_read_by`, `python_member_imports` on
  `getImportMappings`' `Mappings`; the answer (`PickedImports`) iterates the mappings in their order.
- **The rest**: `object_members::is_object_data_member(&node)`; `js_builtins::is_js_built_in(name)`
  and its five siblings, the tables as arrays in the sets' order.

### Quirks kept

- `nodesAroundLineIn` and `nodesNamedIn` answer the very list below 64 nodes (a superset the caller
  filters); `nodesUnder` and `nodesNamedLower` filter below it. `pythonMemberImports` answers the
  very list below 16 imports.
- A list with a node that ends before it starts has no block index: every line answers the whole
  list. A start line that is not a number at or above zero does the same in the reference; the kernel
  cannot hold such a node (the list is unreadable and the call defers).
- A negative or NaN line answers the whole list; a fractional line is read in its block; a line past
  the last block, Infinity included, answers nothing.
- `nodesUnder` reads overlapping `::` (`a:::b` is under `a` and under `a:`).
- `nodesNamedLower` folds the nodes' names with JavaScript's `toLowerCase` and never the name asked.
- `enclosingFn` / `enclosingValue`: the node that starts last, the later in the list on a tie; the
  memo keys a line as a `Map` does (every NaN one key, -0 and +0 one key).
- `lineAt` is the idiom as written on a text under 2,048 units or at an index that is negative or NaN
  (a fraction truncated); on a longer text at an index at or above zero it counts the newlines before
  the index as a number. At a fraction just past a newline the two paths disagree (`3000.5` after a
  newline at 3000: 2 on the long path, where `slice(0, 3000.5)` gives 1). Only `\n` ends a line.
- `makeLineAt` answers `baseLine` plus the count for any base, NaN and fractions included.
- `firstIndexOfEach` puts the empty name first in its map, whatever its place among the names.
- `importsReadBy` reads every `.` of a name (`a..b` reads `a` and `a.`).

Of these, one answer follows the running engine rather than the language: `nodesNamedLower` (both
its paths) folds names with `toLowerCase`, whose mapping outside ASCII is the running Node's
Unicode version. The port folds with the case tables of that version (`jsstring::to_lower_case_with`
on `jsunicode::runtime()`, the version the loader hands over at load; never Rust's own
`to_lowercase`). When the kernel holds no tables for the running version and a name of the list is
outside ASCII, the lookup is not exact whatever the name asked (a name outside ASCII can fold to
an ASCII one: U+212A to `k`): `nodes_named_lower` answers `None` and builds no index (the list
remembers that it could not), and the port defers. An all-ASCII list needs no tables. The list's
index remembers the tables it was folded with; asked with others (`nodes_named_lower_in_with`, the
test entry that names a version, never the route), it answers by a pass and keeps nothing. U+A7CE
folds to U+A7CF under 17.0 and to itself under 16.0, and the test holds both. Nothing else here reads
Unicode data, uses a regular expression of the regex layer (so nothing here depends on the V8
version), sorts with a comparator that ties (`importsReadBy` sorts places, each once), iterates a
`Map` other than in insertion order, or formats a number outside the test support.

### How they were proven

`scripts/resolve-lookups-proof.mjs` runs both engines on the same lists and compares every answer as
text: `L` for the very list a lookup was asked of, else the places of what it returned, in order (so
identity and order are both compared). A node list crosses as the route writes it (`writeNodes`) to
`debugResolveLookup`, which runs each module's `debug_step`; `__tests__/kernel-resolve-lookups.test.ts`
holds written cases from the references' own tests and comments, a bounded run of the script, the
lifetime of the indexes (built once per list, their bytes given back with it) and two time bounds.

- **Random** (`random`): 1,100,000 node lists over two seeds, of which 1,088,983 were compared and
  11,017 held a node the kernel cannot read (a lone surrogate, a NaN, fractional or negative line) and
  were refused, every one; every list was asked every lookup. 392,421 lists were below 64 nodes,
  64,836 had a node that ends before it starts (no block index), 669,011 held lines past a billion.
  89.2 million `nodesAroundLineIn` queries, 95.7 million each of `enclosingFn` and `enclosingValue`,
  22.3 million each of `nodesNamedIn` and `nodesNamedLower`, 20.9 million `nodesUnder`. 1,000,000
  import lists (433,138 below 16 imports), 41.0 million queries each of `importsBoundTo`,
  `importsFrom`, `importsReadBy`, 82.0 million of `pythonMemberImports`. 100,000 texts (187 of a
  megabyte or more), 33.4 million indexes each for `lineAt` and `makeLineAt`, `linesOf` (and whether
  it is kept) on each, `firstIndexOfEach` on each. No difference.
- **Real** (`real`): sixteen projects of fourteen languages (Express, Lodash, Zustand, Flask,
  Requests, Gin, Sinatra, Slim, Axum, Okio, Spring PetClinic, Alamofire, LevelDB, jq, Dart's `http`,
  MediatR): every file's list as the resolver's own context hands it out (2,518 files, 52,444 nodes),
  every lookup at every line that starts or ends a node and the lines beside, on every name, every
  owner and every lowered name in the file and on names that are not (909,072 queries); every file's
  import mappings on every local name, source and dotted name made of them (7,337 imports, 116,908
  queries). No difference. The context answers no import mappings for Swift, C#, Rust and Ruby files.
- **The base**: `kernel-resolve-parity.test.ts` and check mode over Express, LevelDB and Zustand
  (`resolve-parity.mjs`) give the base's counts and no difference.
- **Planted faults**, each built alone into a binary and run through the Rust tests, the test file and
  the script:

  | Fault | Refused by |
  |---|---|
  | a block boundary off by one (a node left out of the block of its end line) | Rust (2), test file (5), random, real |
  | the name index kept thread-wide by the list's handle | Rust (3), test file (2), random (a handle seen again) |
  | `importsReadBy` without its sort by place after merging groups | Rust (1), test file (4), random, real |
  | a list of exactly 64 nodes read as a few | test file (2), random, real |
  | `nodesNamedLower` folding the name asked too | Rust (2), test file (4), random, real |
  | `lineAt` counting `\r` as a line end | Rust (1), test file (3), random |
  | `enclosingFn`'s tie broken towards the earlier node | Rust (1), test file (8), random, real |
  | the line memo keyed by the line truncated (5.5 answered from 5) | test file (the bounded random run), random |
  | an index's bytes never given back when its list goes | Rust (1), test file (1) |
  | the fold falling back to Rust's `to_lowercase` when the version has no tables | Rust (2), test file (1) (the random and real runs fold with the running version's tables, which are held) |

### What an index costs

All the indexes of a list together, measured on lists shaped as a parser leaves them, hold 0.30 to
0.41 times the bytes the session counts for the list itself (1,000 to 100,000 nodes; the name and
lower-name indexes are most of it). A list of 40,000 nodes: 16.2 MB of answer, 5.6 MB of indexes when
every lookup has been asked and 40,000 lines memoized.

**Growth** (`resolve-lookups-proof.mjs growth`: lists shaped as a parser leaves them; the index
built on the first lookup, then 25 passes over 2,000 lookups; medians of five; the port timed inside
the kernel, the decode left out; Apple silicon, Node 22, the machine to itself). Measured on the
binary before the last change to the block index, which then read every node three times; it now
reads each node once into an array of block spans (an informal rerun of the build alone: 1.47 ms at
100,000 nodes, 4.74 ms at 300,000, where it had taken 3.4 and 12.8). Build in ms, a lookup in ns,
reference / port:

| What | 1,000: build | lookup | 10,000: build | lookup | 100,000: build | lookup |
|---|---|---|---|---|---|---|
| `nodesAroundLineIn` | 0.091 / 0.007 | 44 / 7 | 0.081 / 0.105 | 30 / 7 | 0.748 / 5.205 | 34 / 8 |
| `nodesNamedIn` | 0.086 / 0.114 | 66 / 24 | 0.485 / 0.717 | 81 / 27 | 3.363 / 4.722 | 78 / 21 |
| `nodesUnder` | 0.051 / 0.032 | 52 / 18 | 0.491 / 0.370 | 64 / 28 | 4.715 / 5.049 | 73 / 26 |
| `nodesNamedLower` | 0.053 / 0.122 | 65 / 28 | 0.621 / 0.925 | 69 / 29 | 3.866 / 8.320 | 50 / 29 |
| `enclosingFn` | 0.013 / 0.009 | 71 / 21 | 0.079 / 0.092 | 71 / 25 | 1.514 / 2.756 | 111 / 75 |
| `enclosingValue` | 0.012 / 0.008 | 65 / 21 | 0.075 / 0.080 | 63 / 25 | 0.779 / 7.361 | 81 / 69 |
| `importsBoundTo` | 0.076 / 0.128 | 80 / 17 | 2.176 / 1.764 | 84 / 41 | 49.68 / 32.15 | 97 / 35 |
| `importsReadBy` | 0.139 / 0.206 | 489 / 336 | 0.830 / 1.743 | 420 / 299 | 23.97 / 23.20 | 764 / 245 |
| `lineAt` (lines of text) | 0.032 / 0.014 | 105 / 24 | 0.122 / 0.137 | 191 / 56 | 1.546 / 1.776 | 180 / 184 |

A lookup costs the same at every size on both sides, the port's at or below the reference's; an
index is built in time linear in the list (the time bounds of the test file hold 300,000 lookups in
40,000 nodes and 400,000 lines of four megabytes to three seconds each, which a pass per lookup could
not meet). `enclosingFn`'s build is the block index's plus one memo entry.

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
  Under `i` without `u` the layer reads non-ASCII units through a Canonicalize table per Unicode
  version (16.0 and 17.0), and a back reference under `i` through the substitution of the
  culprits described in `kernel-js-semantics.md` ("Tier 2"), refused where its gate says so.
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

## The string form of the route, and `resolveImportPath`

`resolveImportPath(importPath, fromFile, language, context)` (import-resolver.ts) turns what an
import statement names into the project file it means. Its arguments are strings, not a reference,
so it is routed by a second form of the route, and its port answers every import-bound resolution
that reaches it: fifteen files call it, and the context member `resolveModuleFile` is it.

### `routedStrings`

```ts
export const resolveImportPath = routedStrings('resolveImportPath', gate, resolveImportPathReference);
```

`routedStrings(name, gate, reference)` wraps a function of up to three strings and a context that
answers a string or null; it is registered in `RESOLVE` like any port (`STRING_FORM` in
`resolve/mod.rs` says which entries take strings), and runs through `resolveRunStrings` (lib.rs),
which takes the strings where `resolveRun` takes a hand-over. A call:

1. **Off** (as `routed`): the reference.
2. **Kept with the reference** (counted `gated`): the gate is false, or the context has no session
   that keeps. Unlike `routed`'s gate, this gate does not stand for the function's first refusals:
   it says which calls the port answers at all, and a call it keeps is answered by the reference,
   never refused. A context no resolver made is kept back because the port's memos are the
   session's (below): the reference would keep a memo for that object for as long as it lives.
3. **A string the kernel cannot hold** (a lone surrogate in any of the three): deferred, the
   reference answers.
4. **On**: the kernel answers; its record (`encode_strings`) carries the answer and the **effects**
   the port returned (`noteModuleConfigFile` calls, in order), which the route performs on the
   context, as the reference would have.
5. **Check**: the reference runs with `context.noteModuleConfigFile` recording what it notes (and
   still noting it), then the kernel; the answers and the two lists of effects must be equal, in
   order. Then both run again with the same strings: the second answers must be equal and neither
   may note anything (the memo's effect). The first difference throws `KernelResolveDifference`;
   the reference's answer is returned and its effects stand.

**Effects in the reference form.** The record of `resolveRun` now carries the effects too (after
the writes, only when there are some), and `routed` performs them when on. In check mode the files
the reference noted are compared, as a set, with those the kernel's run noted: through the record,
and through the host (a member answered by the reference's own code notes for itself during the
kernel's run). A set, because `noteModuleConfigFile` adds to one, and the two engines can note in
another order when one answers a nested call directly and the other through the member.

**How a ported caller reaches it.** A port that calls `context.resolveModuleFile?.(s, f, l)` calls
`import_path::resolve_module_file(ctx, s, f, l)`: `None` without the member; the port itself when
the context's member is `resolveImportPath` on that very context (`module_file_is_self`: the route
sets bit 48 of the presence for a context `markKernelModuleFileSelf` names, which the resolver does
for its own context; a view spreads the base's member, which resolves against the base, so a view
is never marked) and the context keeps memos; the host's member otherwise, or where the port is
not exact. One limit for the port that first uses it: while `resolveOneWith` runs a view, the
resolver's `this.context` IS that view, so the base's member resolves against the view at that
moment; a ported caller handed the base context during a view's resolution would take the direct
path on the base. Today every strategy is handed the view, never the base, inside a view's run. A direct answer's effects join the run's effects, which the record carries.
`probeModuleFileFromKernel` (test support) shows both paths: the direct one calls the member 0
times and returns the effect, the other calls it once and the member's own code notes the file.

### The port

`resolve/import_path.rs` (the dispatcher and its memo, relative and aliased imports, the extension
tables, a folder's `package.json` `main`, emitted `.js` specifiers, the app's own config,
`isExternalImport`, COBOL copybooks, the C and C++ include-directory search),
`resolve/module_config.rs` (`applyAliases`, `aliasAndBaseUrlCandidates`, `escapesRoot`,
`resolveWorkspaceImport`, `workspaceImportTargets` and what they call), `resolve/python_modules.rs`
(the module index and its declared roots: pyproject, setup.cfg, pytest and Pyright settings) and
`resolve/jsonc.rs` (`jsonc-parser` 3.3.1's `parse`, for `pyrightconfig.json`). Node's `path` is
`crate::jspath` (see kernel-js-semantics.md, "Node's path"); `JSON.parse` of a `package.json` is
`crate::jsjson`. Every file read and existence test goes through the context: the closure calls no
`fs` itself.

Each module's comment lists its quirks, kept: a relative import may leave the project root (only
`relativeDirectoryMain` and `applyAliases` refuse one); `target.replace('*', captured)` reads `$`
patterns in the captured text; a COBOL file with no `.` has its last character as its extension; a
workspace import that resolves to `''` is no workspace import to `isExternalImport`; the nearest
alias map is asked only for a non-empty `fromFile`; a context without `isIndexedFile` or
`isDeclaredPackage` indexes every file and declares every package; `findSourceForEmittedSpecifier`
stops at the first emitted extension a path ends with; `builtSourcesOf` reads the first folder
only; `isWithin(dir, undefined)` compares with the text `undefined/`; jsonc-parser's `__proto__` key
sets the object's prototype, through which `extraPaths` is then read.

**Patterns.** No pattern of the closure is built at run time. Twelve run through the
regular-expression layer (`jsre_try!`, the TOML and INI readers), every one translated (tier 1) in
`jsre-inventory`; those with a line anchor under `m` go to tier 2 through the line guard on a text
holding `\r`, U+2028 or U+2029. The rest are written by hand beside their source: `/\\/g`,
`/\.h$/`, `/^\uFEFF/`, the four emitted extensions, `indexedSpelling`'s
`/\/\/|(?:^|\/)\.\.?(?:\/|$)/`, `BROWSER_GLOBAL_READ` (a lookbehind), `BUILD_ROOT`,
`BUILD_FORMAT`, `EMITTED_EXTENSION`, the URL scheme, `/\/{2,}/g`, Python's `/^\.*[\w.]*$/`,
`/^\.+/`, `/\./g`, the quote and slash trims of `declaredPythonRoots` and `iniTables`.

**The gate.** Every language of `LANGUAGES` (types.ts). Any other string stays with the reference,
which reads `EXTENSION_RESOLUTION[language]` from `Object.prototype` for a name such as
`constructor` (and throws). Nothing else is gated out: every family the closure serves is
answered. A call defers (and is counted) when a value cannot cross exactly (a lone surrogate in
an argument, a path, a member's answer), when a case mapping outside ASCII meets a Node whose
Unicode version the kernel does not hold (`toLowerCase` of COBOL stems, `path.win32`'s), when a
pattern has no exact tier under the running V8, or when `pyrightconfig.json` nests past 200 levels
(where the reference's recursive parser would meet the stack).

### Its memos, and where they live

| Reference memo | Cleared in the reference | In the kernel |
|---|---|---|
| `importPathMemos` (`language\0fromFile\0importPath`) | `clearImportResolverMemos(context)`, from the resolver's `clearCaches` | `ImportMemos::paths` |
| `cppIncludeSearches` (`language\0importPath`) | the same | `ImportMemos::cpp` |
| `cobolCopybookIndexes` | the same | `ImportMemos::cobol` |
| `pythonModuleIndexes` (with its `headsByName`) | the same | `ImportMemos::python` |
| `lastIniTables` (the last text split, process-wide) | never (keyed by the text) | none: the tables are read again; the answer is the same |
| `IMPORTS_BY_SOURCE` (import-lookup.ts) | with the mapping array | the `ImportList` of RES-2 |

`ImportMemos` is kept per session and per view (`Session::import_memos`), one per context object as
the reference keeps one per object, and dropped when the reference's become unreachable:
- the resolver's own context: `clearImportResolverMemos` calls `dropKernelImportMemos(context)`
  (`resolveDropImportMemos`);
- its views: `clearCaches`, where the resolver lets go of the mockless view and every
  class-expression-free view (it replaces the fields and the two `WeakMap`s that hold them), calls
  `releaseKernelViews(this.context)` (`resolveDropImportMemosExcept`): the memos of every view of
  the session but the resolver's own context go. This is exact because `clearCaches` is the only
  place the resolver drops a view, and every view of the session is dropped there: a mockless view
  is replaced only after `clearCaches` set it to null (its base is always the resolver's context),
  and the two maps are replaced nowhere else. Not a garbage-collection callback: the count is right
  at once. (`lastResolved` keeps the last view of `resolveOne` alive until the next one, for
  `parkable`, which reads it for that very reference right after it is resolved, never across a
  `clearCaches`.)

They do
NOT go with the session's epoch: the epoch also moves at `warmCaches`, `adoptProjectScans` and
`getModuleConfigSnapshot`, where the reference keeps its memos, and a port that dropped its own
there would answer again (with the warmed `fileExists`) where the reference answers from its memo,
and would note a manifest the reference does not note again. Nor are they counted in the byte
budget, for the same reason; they hold what the reference holds. A view's memos go with the view's
id (a new context object is a new view, as it is a new key of the reference's `WeakMap`), the
session's with the session. A run that defers stores nothing in them; the reference then answers
and memoizes, so the next same call is computed by the port where the reference hits its memo: the
answer is the same unless the context's answers changed in between (check mode would then show
it). The other memos `clearImportResolverMemos` drops (`exportedSymbolMemos`, `fileExportIndexes`,
`luaFileBasenameIndexes`, `PROJECT_FOLDER_SUFFIXES`, `pythonStarExportMemos`) are not read by this
closure.

### What the context hands out

- `getProjectAliases`, `getNearestAliases`, `getWorkspacePackages` cross as `<identity>\u0001<json>`:
  the route gives each object the kernel's id once (`identifiedJson`, a `WeakMap`) and writes its
  JSON once (the loaders never change a map they handed out). The kernel keeps the answer for the
  epoch and parses each identity once per epoch (`Session::parsed`), so `nearest !== rootMap` is
  `nearest.id != root.id`, a pattern list keeps its order, and a workspace map is asked by name and
  by directory from maps built once. `get_project_aliases` and its siblings still answer the JSON
  alone.
- `getCppIncludeDirs`, `getGoPackageDir`, `isIndexedFile`, `isDeclaredPackage`, `fileExists`,
  `readFile`, `getAllFiles`, `getNodesByKind`, `getNodesInFile`, `getImportMappings` stay members,
  kept by their rules in the table above.
- `process.cwd()` and `process.env['=X:']` are host helpers (`processCwd`, `driveCwd`), asked only by
  a `path` function that needs them, the working directory once per run.

### How it was proven

- **Check mode** over 34 projects, cloned shallow (`scripts/resolve-parity.mjs`, one resolution
  thread; calls / answered; gated, deferred, differences and failures 0 on every one; one parse worker):

  | Family | Project @ commit | Calls (all answered) | Of them a file |
  |---|---|---|---|
  | JS/TS | colinhacks/zod @ 9758cb66 | 57,507 | 31,960 |
  | JS/TS | excalidraw/excalidraw @ 02fbf77d | 75,366 | 67,638 |
  | JS/TS | jaredpalmer/formik @ 91475adb | 3,747 | 1,718 |
  | JS/TS | npm/cli @ 62337349 | 35,674 | 6,662 |
  | JS/TS | vuejs/core @ fc6940a2 | 39,220 | 36,532 |
  | Vue | antfu/vitesse @ a8785264 | 970 | 32 |
  | Svelte | huntabyte/shadcn-svelte @ 7da90a37 | 121,303 | 12,557 |
  | Svelte | skeletonlabs/skeleton @ 61e36f2a | 45,665 | 24,702 |
  | Svelte | sveltejs/realworld @ df796708 | 338 | 46 |
  | Astro | onwidget/astrowind @ 14e1a691 | 2,392 | 1,532 |
  | Astro | satnaing/astro-paper @ 217c4e33 | 1,121 | 656 |
  | Astro | withastro/starlight @ 29c3c9d8 | 10,624 | 3,279 |
  | Python | LagoLunatic/wwrando @ 99281a37 | 6,989 | 1,155 |
  | Python | PriorLabs/tabpfn-client @ 5d506eaa | 12,425 | 3,976 |
  | Python | obsei/obsei @ cd3e51cd | 14,495 | 5,969 |
  | Python | pallets/flask @ 49943b5a | 5,307 | 2,640 |
  | Python | psf/requests @ 76dfda3d | 4,297 | 2,035 |
  | Python | turicas/rows @ ac41be21 | 6,523 | 2,947 |
  | Python | zopefoundation/zope.interface @ c3a31aca | 3,896 | 2,626 |
  | Go | gin-gonic/gin @ eb4d4b52 | 3,059 | 0 |
  | Go | go-chi/chi @ 7a71d409 | 421 | 0 |
  | Go | spf13/cobra @ adbc8813 | 164 | 0 |
  | C/C++ | google/leveldb @ 29465588 | 1,390 | 1,011 |
  | C/C++ | jqlang/jq @ 2fea8e43 | 638 | 21 |
  | C/C++ | libuv/libuv @ 26f0ed0d | 3,365 | 756 |
  | C/C++, compile database | davemoore22/sorcery @ 7d6aa90c | 3,626 | 0 |
  | C/C++, compile database | fenrus75/powertop @ ff1ebb0c | 2,173 | 40 |
  | C/C++, compile database | libclang-vim/libclang-vim @ d0fa9432 | 74 | 0 |
  | COBOL | aws-samples/aws-mainframe-modernization-carddemo @ 59cc6c2f | 356 | 285 |
  | COBOL | openmainframeproject/cobol-programming-course @ 780b1c96 | 3 | 0 |
  | COBOL | zosconnect/sample-cics-api-first @ c756eea2 | 16 | 16 |
  | PHP | PHPMailer/PHPMailer @ ad15bcbb | 310 | 0 |
  | PHP | bcit-ci/CodeIgniter @ 3658d731 | 39 | 0 |
  | PHP | slimphp/Slim @ a5deedcc | 1,883 | 762 |
  | All | 34 projects | 465,376 | 211,553 |

- **Function against function on data** (`scripts/resolve-import-path-harness.mjs`): the same
  projects' file lists and config texts as a `DataContext` and as the reference's context; calls
  from each project's own imports with their extension dropped, swapped and doubled, behind `./` and
  `../` chains up to and past the root, as a directory, with a trailing slash, in another case, an
  alias prefix alone, again (memo hits) and under a second language. Compared per call: the answer,
  the effects and every member asked, in order. Two seeds over the 34 projects (up to 300 importers
  a language a project): 332,874 and 330,613 calls, of them 36,477 and 35,848 answered by a file;
  per language (seed 2) TypeScript 75,413, C++ 51,447, Python 50,291, TSX 30,424, C 29,796, JavaScript
  28,702, Svelte 25,132, Astro 13,020, Go 11,377, PHP 9,796, COBOL 4,997, Vue 217. No difference, no
  deferral.
- **With the resolver workers allowed** (excalidraw, obsei, shadcn-svelte; every thread counted):
  243,573 calls, all answered, no difference.
- **The config readers** (`scripts/import-path-readers-proof.mjs`: `iniTables`, `tomlPathList` three
  ways, `iniPathList`, `pythonImportRootAt` twice, `pyrightExtraPaths`, `declaredPythonImportPaths`,
  `declaredPythonRoots`), on texts of their own vocabulary (every kind of table header, the keys,
  quotes, brackets, comments, `\n`, `\r\n`, a lone `\r`, U+2028, paths that climb, are absolute
  or hold a variable, `é`, a lone surrogate): a million texts a reader, two seeds. No difference, none
  not exact.
- **The test file** (`__tests__/kernel-resolve-import-path.test.ts`): the tables, the written cases
  of the reference's own tests (resolution.test.ts, tsconfig-baseurl-imports, import-emitted-specifier,
  python-declared-import-roots, the C include cases), the route in check, on and off, the gate, the
  memos' lifetime, a ported caller's two paths, the win32 branches (below), and time bounds.
- **The views a resolver drops**, through the real resolver: a project with a class expression,
  indexed, then one file edited and synced 25 times, in check mode. Views holding import memos: 2
  after the index (the resolver's own context and its class-expression-free view), then 1 after
  every sync (`clearCaches` dropped the base's memos and every view's; the changed file's references
  are resolved through the new view). The answers after the last sync agree with the reference.
- **What the memos hold** (the index's peak, read just before each `clearCaches`, which the index's
  last step calls; one parse worker): shadcn-svelte, the largest project by calls, 18,546 keys
  (`importPathMemos` and `cppIncludeSearches`) over 2 views, about 3.75 MB in the kernel, and 18,546
  entries over 2 context objects in the reference with the route off; excalidraw 6,533 keys, about
  1.25 MB, and 6,533 entries. Both are empty at the end of the index. They stay outside the byte
  budget, as the reference's stay outside any.
- **Both flavours, on every platform.** On Windows the reference reads bare `path.x` as
  `path.win32`. The data entry (`DataContext`, `debugResolveImportPathOnData`) reads a bare `path.x`
  as the platform's flavour unless the data says `"windows"`, as a resolver's context does; the first
  version read it as posix everywhere, which made two cases of the test file fail on Windows (a
  relative project root; nearest-against-root alias maps and a `baseUrl`, written with Windows
  directories) while a real index there was right. Every case the test file runs on data now runs in
  both flavours: the platform's own, and the other platform's, emulated (`asFlavour`,
  `referenceUnder`, `withProcess` in the harness): the compiled reference loaded afresh with
  `require('path')` standing for that flavour in every module of it (its `path.posix` stays posix),
  `process.cwd()` answering a directory of that platform (`C:\work`, or `C:\work\a\b` beside a
  relative root) and `process.env` holding its drive directories (`=C:`, `=D:`), the data's root and
  every alias map's `baseUrl` written as that platform writes them, and the kernel told the same. The
  harness does the same (`--flavour both`, the default): over the 34 projects, 334,454 calls in each
  flavour, no difference. What only a real Windows run shows: Node's own `isWindows` true (the
  emulated reference runs `path.win32` on a host where it is false; the two differ only on
  `win32.resolve`'s fast path for the working directory, which no call of the closure takes with a
  working directory holding `/`), `process.env` matching `=C:` in any case (the emulation's
  `process.env` is a plain object), the real working directory and drive directories, a checkout with
  CRLF in every text, and a file system that answers in any case.
- **Planted faults**, one at a time in a copy, each built into a binary of its own and run through
  the test file, the harness (six projects), check mode (three projects), the path proof (size 3 and
  20,000 random calls a function) and the readers proof (20,000 texts a reader):

  | Fault | Refused by |
  |---|---|
  | the posix flavour where the reference's line is a bare `path.` (`resolveRelativeImport`) | test file (7: the other flavour, emulated, and the win32 branches), harness (both flavours) |
  | an extension list in the wrong order (`.tsx` before `.ts`) | test file (9, the tables among them), harness |
  | the memo key missing the language | test file (3), harness |
  | `nearest` compared by content where identity decides | test file (the identity case, 1), harness (the members asked) |
  | `noteModuleConfigFile` made on the memo's hit path | test file (9), harness, check mode |
  | a `..` that leaves the root accepted (`relativeDirectoryMain`) | test file (the `package.json` main case, 1: the members asked) |
  | `relative` case-sensitive on win32 | test file (2), the path proof |
  | an index built per call (the Python module index never kept) | test file (1), harness (the members asked) |
  | a workspace import resolving to `''` taken as one by `isExternalImport` | test file (the workspace case, 1) |
  | the import memos dropped with the session's epoch | test file (the memos' lifetime, 1) |
  | `tomlPathList`'s basic-string escape not taken | test file (2: the reference's own written case) |
  | the posix flavour where `resolveImportPathUncached`'s `fromDir` is a bare `path.join` / `path.dirname` | test file (the other flavour, emulated: an importer written with backslashes, one above the root; before those two calls were added, nothing) |
  | the posix flavour where `applyAliases` is a bare `path.resolve` / `path.relative` | test file (the other flavour, emulated) |
  | the posix flavour where `aliasAndBaseUrlCandidates`' `baseUrl` is a bare `path.resolve` / `path.relative` | test file (the other flavour, emulated) |
  | the data entry reading a bare `path.` as posix on every platform (the cause of the Windows failures) | only on Windows, where it is a different binary: the two cases of the test file there (on another platform it is the same code) |
  | the views' memos kept when `clearCaches` drops the views (`resolveDropImportMemosExcept` a no-op) | test file (the real resolver synced 25 times: the views grow 2, 3, … where they stay at 1) |

  Check mode over three real projects refused only the fault on the memo's hit path: the others change
  an answer only on shapes those projects do not hold, or change only which members are asked, which
  the harness and the test file compare and check mode does not. The comparison of every member asked
  (the harness's trace) was added for the identity fault, which no answer shows: the root map tried
  again after an equal copy gives the same candidates.
- **Growth** (`scripts/resolve-import-path-growth.mjs`: a project of 1,000, 4,000 and 16,000 files
  with as many imports, each call on one context, so an index is built once by the first call that
  needs one; milliseconds, median of three interleaved runs; the port timed inside the kernel on a
  `DataContext`, the reference on the same model; Apple silicon, Node 22, measured as a one-core
  sweep beside other jobs, NOT under the heavy lock, which the platform runs held: read the ratios,
  not the times):

  | Shape | 1,000 ref / port | 4,000 | 16,000 | 16,000 / 1,000, ref | port |
  |---|---|---|---|---|---|
  | relative (TS) | 3.5 / 3.0 | 10.0 / 8.9 | 40.1 / 39.2 | 11.4 | 12.9 |
  | tsconfig paths | 2.8 / 2.7 | 12.4 / 10.9 | 37.3 / 45.0 | 13.5 | 16.9 |
  | workspace, 50 packages | 4.4 / 2.3 | 17.0 / 10.0 | 67.9 / 40.3 | 15.4 | 17.2 |
  | Python modules | 4.0 / 1.6 | 9.5 / 6.1 | 39.6 / 25.3 | 9.9 | 16.1 |
  | C include directories (10) | 7.2 / 6.1 | 16.7 / 25.2 | 65.7 / 104.6 | 9.1 | 17.0 |
  | COBOL copybooks | 1.3 / 1.0 | 5.6 / 4.2 | 19.2 / 19.5 | 14.4 | 20.3 |
  | workspace, packages = files / 10 | 7.6 / 2.7 | 86.2 / 22.2 | 1,302.1 / 209.0 | 172.0 | 78.4 |

  One file with 100,000 imports: 204.7 ms in the reference, 219.2 in the port. Every shape is linear
  in both (16 times the imports, 9 to 20 times the time) but the last: **the reference is not linear
  when the workspace's packages grow with the files**, because `longestName` reads every package
  name (and `scopedPackage` every name of each manifest above the file) for each import; the port
  reads them the same way, as the reference does, and is quadratic there too. Not fixed here.
- **Speed** (reported, not a gate; `scripts/resolve-import-path-speed.mjs`: every import mapping of
  an indexed project through the routed function, caches cleared each round, medians of seven,
  interleaved, the same informal conditions): excalidraw, 10,789 imports, route off 117.3 ms, on
  84.7 ms; shadcn-svelte, 11,846 imports, off 94.5 ms, on 131.0 ms. Each call crosses once (the
  hand-over is the three strings; the answers of `fileExists` and the module configuration are kept
  for the epoch), and where the reference answers from its memo or after one probe the crossing costs
  more than it saves.

## Import mappings and re-exports

`extractImportMappings(filePath, content, language)` and `extractReExports(content, language)`
(`src/resolution/import-resolver.ts`) read a file's text into the list of what it imports and the
list of what it re-exports. They answer the context members `getImportMappings` and `getReExports`
and `module-importers.ts`'s import reader, so every import-bound resolution reads their lists. They
are ported whole in `resolve/import_mappings.rs`, with their closure: the dispatcher by language;
`extractJSImports` with `splitSpecifierList`, `cleanSpecifierList`, `withoutJsDocPrefixes`,
`unquoteSpecifier`, `parseSpecifier` and `SIMPLE_ESCAPES`; `pythonFromImports` and
`extractPythonImports`; `extractGoImports`, `goImportsEnd` and `goAssumedPackageName`;
`extractJavaImports`; `extractPHPImports`; `extractCppImports`; `stripJsComments`;
`extractPythonReExports`; and the patterns built at run time from `JS_IDENT`, `JS_STRING`,
`SPECIFIER_NAME`, `TYPE_MODIFIER` and `SPECIFIER_LIST` (`SPECIFIER_ALIAS`, `SPECIFIER_PLAIN`,
`ES_IMPORT_RE`, `WILDCARD_REEXPORT_RE`, `NAMED_REEXPORT_RE`), with every regex literal the closure
holds. Python's text goes through `strip::strip_comments_for_regex(…, "python")` (twice for the
imports, as the reference strips in the dispatcher and again in `extractPythonImports`), Go's
through `strip_comments_for_regex(…, "go")`. Nothing is routed: they are leaves a later port reaches
through the context.

| Reference | Port | Answer |
|---|---|---|
| `extractImportMappings(filePath, content, language)` | `import_mappings::extract_import_mappings(file, &units, language)` | `Option<Mappings>`: the list as `getImportMappings` hands it out (an `ImportList`, so `imports_bound_to` and its siblings take it as it is); `None` is "not exact" |
| `extractReExports(content, language)` | `import_mappings::extract_re_exports(&units, language)` | `Option<Rc<Vec<ReExport>>>`, `getReExports`' type |
| `stripJsComments(content)` | `import_mappings::strip_js_comments(&units)` | the text (this closure's own stripper, not `stripCommentsJavaScript`) |

The `_with` forms take the Unicode tables to read (a test names a version); the plain forms read
the running Node's (`jsunicode::runtime()`). The text is UTF-16 units (a `SourceText` derefs to
them); every offset is a unit.

### The matchers

Every pattern is a plain function beside its JavaScript source, none through the regex layer:

- The five built at run time hold a lookbehind and lookaheads under `u`; `ES_IMPORT_RE` holds a
  positive lookahead inside an optional group, the shape the layer refuses ("V8 answering two
  ways"), and the layer's tier 2 is many times slower than V8 on patterns that run over every
  JavaScript file whole.
- The literals anchored per line (`^…` under `m`: Python's two, Go's `goImportsEnd`, Java's, C's
  include) run over a whole file. The layer hands a text holding `\r` (every CRLF file) to its tier
  2, whose backtracking from every line start of a blank run is quadratic in the run, as V8's is.
- The rest are small (an item's name, an escape, an extension) and cheaper as a few comparisons.

So the port reads no V8 profile and takes no tier: nothing of it depends on which V8 runs. They are
plain functions, not tier-3 registrations (`jsre/hand.rs`), because each hands back its captures as
spans the caller cuts the text with, asks Unicode properties of the tables the caller passes (the
version step) and can answer "not exact", none of which `HandMatcher` carries.

Each is the specification's reading because the engine's backtracking has, at each point, only the
choices the function tries, in the order it tries them. The argument repeats through the module
(each function's comment says it for its pattern):

- **A greedy run followed by a unit the run cannot hold.** Every blank run in these patterns is
  followed by a keyword, a name, a brace, a quote or a `*`, none of which is a blank: a run given
  back leaves a blank where that unit is wanted, so only the whole run can match. The same holds for
  a name followed by a blank or a `=`, a path followed by a quote, a list followed by its brace.
- **The few real choices** are tried in the engine's order: `ES_IMPORT_RE`'s modifier (`typeof`,
  `type`, `defer`, then none), its default binding (taken, then skipped: `import from 'x'`), the
  namespace identifier that gives back the `from` it ends with (`* as nsfrom 'x'` binds `ns`; only a
  run ending just before a `from` at the identifier's end can be followed by the clause), the
  `as` group of a wildcard re-export (identifier, shorter identifier, string, none), Python's empty
  module (`from[ \t]+` giving one blank back) and its list's last blank given back to the line run,
  Go's empty block list given one blank, Java's `static` (taken, then read as the class), its
  `name.*` (the run one unit shorter), its alias and its `$` before a shorter blank run
  (`\s*(?:;|$)` under `m`), PHP's alias.
- **Code points under `u`:** a pair is one code point for the identifier classes and the
  lookbehind (`cp_at`, `cp_before`), a lone surrogate is a code point in no property; `[^'"]` and
  `.` span the same units whether a pair is read as one or two.
- **Leftmost start:** the scan tries the places a match can start (a keyword, a comma, a line
  start) in order and moves on from a match's end, as a global `exec` loop and `matchAll` do.

Where the reference reads the text more than once, the port reads it once and gives the same
answer: the next quote, brace or `)` is remembered from where it was last looked for (`NextOf`: a
query between where it looked and what it found has the same answer), a line start inside a blank
run that an earlier line start of the run already failed on is passed (the run reaches the same
keyword from each), Java's unclosed `/*` is looked past once (no later opener has a closer either),
Go's two `lastIndexOf`s move forward with the matches.

### Not exact

`None` when the answer cannot be given exactly, and the caller then defers to the reference:

- **A property outside ASCII with no tables.** `\p{ID_Start}`, `\p{ID_Continue}` (the JavaScript
  patterns) and `\p{L}`, `\p{Nd}` (`goAssumedPackageName`) follow the running Node's Unicode
  version. They are read from the kernel's tables of that version (or of the version a test
  names); ASCII is answered from its definition (a Rust test holds it equal to every table). With no
  tables held for the version, a property asked of a code point outside ASCII makes the answer not
  exact. Properties are asked lazily, in the order the engine's backtracking asks them, so a text
  whose answer turns on no such property (an all-ASCII file, or one whose only non-ASCII units are in
  strings and comments the patterns never test) is exact without tables.
- **A field the kernel cannot hold.** `ImportMapping` and `ReExport` hold Rust strings; a name or a
  source holding a lone surrogate (from the text, or from an escape such as `"\uD800"`) makes the
  answer not exact. Only for a field the reference pushes: `import from '<lone surrogate>'` binds
  nothing and is answered exactly (the first random run found the port answering it "not exact",
  the source made a string before anything was pushed).

The version step: U+10940 is `ID_Start` and `L` in Unicode 17.0 and in neither in 16.0.
`import \u{10940} from 'm'` binds `\u{10940}` under 17.0 and nothing under 16.0;
`import "a/go-\u{10940}b"` adds the assumed name `\u{10940}b` under 17.0 only; under a version the
kernel does not hold (15.1) both are not exact, and `import a from 'é'` (no property asked) is exact.

### Quirks kept

The module's comment lists them; in short: Python stripped twice; `import from 'x'` matched with
nothing bound; `nsfrom`; a list ends at the first brace of either kind and a source at the first
quote of either kind; `export * as "" from 'x'` a wildcard and a string-named namespace kept with
its escapes, where a string-named specifier is decoded (`\u{…}` past U+10FFFF and a bare `\u` or
`\x` read as the letter); `stripJsComments` reads every kind of string across lines, blanks an
unclosed block comment to the end with one space and knows no regex literal; a JSDoc `@import`
list loses a `*` at each line start (after any of the four line terminators) unless `/` follows;
`require('./x')(…)` binds nothing, a destructured item that is no `a: b` is bound as its trimmed
text; Python's `from  import x` reads an empty module and is skipped, `import a.` binds the empty
name, `^` holds after `\r`; Go's imports end at the first `func`/`type`/`var`/`const` line where
`lastIndexOf('/*')` is not after `lastIndexOf('*/')` (`/*/` counts as closed), a block's name may
start inside a word, the assumed name is cut at the running version's `[\p{L}\p{Nd}_]`; Java strips
block comments then line comments, `^\s*` crosses lines, `import static;` imports a class named
`static`; PHP's `use` matches inside a word; C's name loses one of nine extensions only at its end.

### Growth, and where the reference reads more than the text

`resolve-imports-proof.mjs growth`: each function on six shapes per family (imports alone, `{`
lists or parentheses left open, long blank runs between `import` and its clause, `export` lines
that re-export nothing, comment openers that never close, one long line) at 0.3, 1.2 and 3.9 MB;
the median of three interleaved runs, the port timed inside the kernel with its answer written as
JSON; the reference skipped at a size where its last time grown with the square of the size would
pass 20 seconds (a probe at a sixteenth of the first size counts as the last). Taken as a one-core
sweep beside other jobs, not under the heavy lock, so the ratios between sizes are the measurement,
not the times. Linear is 4 and 13.

The port is linear on all 48 rows: 1.2 MB costs 3.5 to 4.5 times 0.3 MB and 3.9 MB 11.0 to 14.7
times, except three rows of 0.1 ms at 0.3 MB, which read up to 6.0 and 18.0 (timer noise at that size). The first run found one
row that was not: Go's imports, 43, 504 and 6,187 ms, from a name looked up by a pass over a list
once per import (the explicit names and the assumed names); with hash lookups in insertion order it
is 8.1, 31.9 and 107.2 ms, and the test file now holds every shape to a ratio of the time at four
million units to one million, which refuses that lookup restored.

The reference is not linear on these (ms at 0.3 / 1.2 / 3.9 MB):

| Function | Shape | Reference | Port | Why |
|---|---|---|---|---|
| `extractImportMappings`, `extractReExports` (Python) | `from m import (a, b` left open, blank lines after | 1,747 / skipped / skipped | 10.4 / 41.5 / 134.4 | `\([^)]*\)` reads to the end from each `(`, then the line alternative is tried |
| `extractImportMappings` (Go) | `import (` left open | skipped at every size (the probe) | 0.9 / 3.7 / 11.5 | `[^)]+` reads to the end from each `import (` |
| `extractImportMappings` (Java, Kotlin) | `/* import a.B;` never closed | 696 / 10,957 / skipped | 0.8 / 3.1 / 10.6 | the lazy `[\s\S]*?\*\/` reads to the end from each `/*` |
| `extractImportMappings` (C, C++) | `#include <a.h` never closed, CRLF blank runs | 3,801 / skipped / skipped | 0.4 / 1.6 / 4.7 | `[^>"]+` reads to the end from each `#include` |
| `extractReExports` (TypeScript) | every shape but the open comment | 4.7–5.0 / 37–47 / 149–172 (31 to 37 times for 13) | 0.4–1.4 / 1.8–5.6 / 5.6–18.4 | not measured further; `stripJsComments` builds its text a unit at a time |

**Speed** (reported, not a gate; `resolve-imports-proof.mjs speed`, the same one-core sweep,
medians of five): every file of each project through each function, the reference, the port
inside the kernel, and the port through the debug entry (the text framed, crossed and the answer
parsed back as JSON):

| Project | Files | `extractImportMappings` ref / port / entry (ms) | `extractReExports` ref / port / entry (ms) |
|---|---|---|---|
| React | 4,481 | 53 / 59 / 101 | 216 / 57 / 94 |
| Pydantic | 3,170 | 100 / 42 / 66 | 61 / 29 / 51 |
| Laravel | 3,218 | 18 / 24 / 63 | 3 / 1 / 32 |

### How a later package answers the two members from Rust

Today `JsContext::get_import_mappings` and `get_re_exports` call back into the resolver's own
members, and keep the answer under (file, language) for the epoch. The reference's members
(`createContext` in `src/resolution/index.ts`) are:

- `getImportMappings(filePath, language)`: an LRU (`importMappingCache`, `resolveCacheLimit()`
  entries, 5,000 unless `CODEGRAPH_RESOLVER_CACHE_SIZE` says otherwise) keyed by the **file alone**;
  on a miss it reads `this.context.readFile(filePath)` (the resolver's `readFileCached`: the file
  through `withoutLongRuns`, from its own content cache), answers and caches `[]` when the text is
  absent or empty, else `extractImportMappings(filePath, content, language)`. The first caller's
  language decides for every later one until the entry is evicted or `clearCaches()` empties the
  cache; after an eviction the next caller's language decides.
- `getReExports(filePath, language)`: the same shape (`reExportCache`, keyed by the file alone,
  `[]` for an absent or empty text), with the language re-keyed by the barrel's own extension: a
  name matching `/\.(?:d\.ts|[cm]?tsx?|[cm]?jsx?|ets)$/i` is read as `typescript`, one matching
  `/\.py$/i` as `python`, any other with the caller's language (a `.vue` barrel asked by a
  TypeScript reference is read as TypeScript).
- `module-importers.ts`' `createImportReader` reads the disk itself (`fs.readFileSync(…, 'utf8')`,
  not `withoutLongRuns`), keeps both lists per file in a `Map` with no bound, with the caller's
  language for both functions.

A package that answers these members natively reads the text through the context's `read_file`
(the same text the reference's member reads), answers `[]` for an absent or empty text, calls
`extract_import_mappings` / `extract_re_exports` with the reference's language (re-keyed by the
extension for re-exports), and on `None` asks the resolver's member instead. To give the
reference's answer it must also reproduce the cache that decides the language: key by the file
alone, with the same LRU bound and order of gets and sets, emptied when `clearCaches()` empties it,
or answer by the callback whenever a file is asked under a second language within an epoch. The
kernel's own keeping by (file, language) is a different key from the reference's and is correct
today only because it asks the resolver, which applies its own.

### How they were proven

`scripts/resolve-imports-proof.mjs` (with `resolve-imports-lib.mjs`) holds the port to the
reference text for text: each text through each function, the reference's answer as
`JSON.stringify` writes its list, the port's as `debugResolveLookup('extractImportMappings' |
'extractReExports', …)` writes it (the same keys in the same order), or `null` for not exact, which
counts as a match only where the reference's answer holds a lone surrogate. The reference is
computed in two child Nodes, one per V8 regexp engine (`--regexp-interpret-all` and
`--regexp-tier-up-ticks=0`, `resolve-imports-v8-worker.mjs`); a text the two answer differently is
listed and not compared. No text was answered two ways on any run below (V8 12.4.254.21, Node
22.22.0, Unicode 16.0, macOS).

| Run | Texts | Non-empty answers | Not exact | Differences |
|---|---|---|---|---|
| Real files: 35 projects (`projects`) | 567,924 | 227,765 | 0 | 0 |
| Every text of up to N tokens (`enumerate`) | 1,131,055,862 | 8,239,442 | 0 | 0 |
| The import grammar (`grammar`) | 74,623,984 | 30,042,864 | 0 | 0 |
| Random texts (`random`) | 32,000,000 | 164,202 | 364 | 0 |

- **Real files**: every file of 35 shallow clones whose extension names a language (40,566 files,
  190 MB; React and Relay with Flow's `import typeof`, Acorn's tests with ES2022 string names,
  TanStack Query and Vite as barrel-heavy TypeScript monorepos, shadcn-svelte, Element Plus and
  Starlight for Svelte, Vue and Astro, Pydantic and FastAPI for `__init__.py` re-exports and star
  imports, controller-runtime and esbuild for grouped and aliased Go imports, kotlinx.serialization
  and Okio for Kotlin's `import … as`, Livewire for PHP's grouped `use`, Redis, LevelDB, spdlog and
  jq for both include forms, Sinatra as the language the dispatcher does not serve), each as
  written, with CRLF line ends, and five damaged copies (cut at a random unit, a quote dropped, a
  brace or parenthesis dropped, a comment opener inserted, the halves swapped), through both
  functions under the file's language.
- **Enumeration**: each family's vocabulary (`ALPHABETS`), its tokens side by side and one space
  apart: the JavaScript vocabulary whole (33 tokens: the keywords, the punctuation, `from`, `type`
  and `as` as names, `$`, `é`, a string name holding a comma and a brace, both quotes, white space of
  each class and every line end, both comment openers, a backtick and `${`, `.` and `@`) to 5
  tokens; the import and re-export statements (16 tokens) to 7; a list's inside (22 tokens) to 5,
  wrapped in an import, a re-export and a JSDoc `@import`; `require` (17) to 6; Python (17) to 6;
  Go (16) to 6; Java (14) to 7; PHP (9) to 7; C (11) to 7; and every language at 3 tokens for the
  dispatch.
- **Grammar**: each statement of the import grammar of each family (`GRAMMAR`), every gap as
  nothing, a space, two or a line end, every slot from its values (a default binding named `from`,
  `type`, `as` or `é`; a namespace `nsfrom`; lists with `type`, `typeof`, string names and
  `default`; two statements so that the passes' order shows).
- **Random**: a million texts per language (all 16) and function, up to 60 tokens of the family's
  vocabulary and units a scanner might mistake (U+2028, U+2029, NUL, lone surrogates, astral
  characters, `\r`, U+FEFF, U+3000, U+200C, U+10940). The 364 not exact are the texts whose
  reference answer holds a lone surrogate, every one.

`__tests__/kernel-resolve-import-mappings.test.ts` holds, in about four seconds of tests (50 of
them, none above half a second here): every input the reference's own tests hand the two functions
(453 texts captured from six test files, `fixtures/kernel-resolve/import-mappings-cases.json`, as
written and with CRLF), every quirk above, the enumeration at three or four tokens both ways, the
grammar of the other families, random and damaged texts in every language, the version step, the
not-exact answers, and fourteen shapes of a text of four million units, each held to a ratio of the
port's time against one million units (under 8, where linear is 4) and to three seconds, and held to
the reference on a copy of 5,000 units (never larger: several shapes cost the reference the square
of the size).

**Planted faults**, each a slip this port could make, one at a time in a scratch copy, each built
into a binary of its own and run through the Rust tests, the test file, and a short run of each
sweep (the grammar whole, the enumeration within 2,000,000 texts a list, 50,000 random texts a
language and function, nine of the projects). The Rust column is the second pass, after a case was
added for each fault the first pass left to the other checks; the test-file column counts failing
tests of seven:

| Fault | Rust | Test file | Grammar | Enumeration | Random | Projects |
|---|---|---|---|---|---|---|
| the lookbehind dropped | 1 | 3 | 432 | 14 | 28 | 12 |
| `type` read as a modifier before `from` (the tail's negative lookahead dropped) | 1 | 3 | 936 | 123 | 7 | 0 |
| a string name split at its comma | 1 | 3 | 1,226,752 | 22,458 | 0 | 0 |
| `ID_Continue` from Rust's own `is_alphanumeric` outside ASCII | 1 | 1 | 0 | 0 | 3 | 0 |
| the wildcard and the named re-exports in one pass | 1 | 1 | 6,291,456 | 0 | 0 | 158 |
| an alias's two names swapped | 2 | 4 | 4,907,008 | 6,180 | 0 | 4,724 |
| a continuation `\` before CRLF in a Python list not joined | 1 | 1 | 0 | 20 | 1 | 0 |
| Go's assumed name from the first path element, not the one before `vN` | 1 | 3 | 79,951 | 0 | 0 | 67 |
| the namespace never giving back its `from` (`nsfrom`) | 1 | 1 | 125,952 | 0 | 0 | 0 |
| the next-quote memo answering a place before where it looked | 1 | 0 | 0 | 0 | 0 | 0 |
| Java's `$` before `\n` only | 1 | 2 | 0 | 1,118 | 283 | 0 |
| Go's import names looked up by a pass over a list (the fault the growth run found, put back) | 0 | 1 (the time at four million units against one million: 151 ms, then 2,370) | 0 | 0 | 0 | 0 |

The last row changes no answer, only the time; the growth run and the test file's ratio check refuse it (the ratio check was added for it: the first run of that fault, with a bound of three seconds alone, passed). The memo's fault changes no answer of the reference's call order (every pass asks from places in
order), so only the Rust test, which asks in any order, sees it. The first pass found the grammar
blind to the order of the two re-export passes (no statement held both kinds); the grammar now has
two-statement forms.

## Rust scopes

`src/resolution/rust-scopes.ts` reads a Rust file's text into its scopes: the functions with a body
(their generics, `where` clause and parameter span), the `impl` and `trait` blocks, the brackets
and braces, and, on the first lookup, every name the file binds (parameters, closures, `let`,
`if let` / `while let` / `let … else`, `for`, match arms), each with where it is visible and what
the source writes of its type, value, pattern or callee. The name matcher's Rust rules ask it of
every Rust reference that has a receiver or a local name. It is ported whole in
`resolve/rust_scopes.rs`, with everything it reaches. It has no import, no context and no memo of
its own; nothing is routed: a later port (Rust's name matching) calls it from Rust.

| Reference | Port | Answer |
|---|---|---|
| `blankRustCode(src)` | `rust_scopes::blank_rust_code(&units)` | the blanked units, the same length |
| `readRustScopes(source)` | `rust_scopes::read_rust_scopes(&units)` | a `RustScopes`: `code`, `line_starts`, `fns`, `impls`, `close` (`.get(at)`, and `.pairs` in the `Map`'s order), `events`, `open_after`; the bindings are read on the first lookup (`scopes.bindings()`) |
| `rustInnerBlockAt(scopes, offset)` | `rust_inner_block_at(&scopes, offset)` | `Option<(open, close)>` (`None`: `null`) |
| `rustImplAt(scopes, offset)` | `rust_impl_at(&scopes, offset)` | the block's place in `scopes.impls` (`None`: `undefined`) |
| `rustFnAt(scopes, offset)` | `rust_fn_at(&scopes, offset)` | the function's place in `scopes.fns` |
| `rustBindingAt(scopes, name, offset)` | `rust_binding_at(&scopes, name, offset)` | `Option<Option<(place, ambiguous)>>`: the binding's place in its name's list (`scopes.bindings().unwrap().get(name)`); the inner `None` is `undefined`, the outer `None` not exact |
| `rustBindsNameAt(scopes, name, offset)` | `rust_binds_name_at(&scopes, name, offset)` | `Option<bool>` (`None`: not exact) |
| `splitRustTopLevel(text, sep)` | `split_rust_top_level(&text, &sep)` | the trimmed parts as spans of `text` |
| `rustBoundsOf(name, items)` | `rust_bounds_of(&name, &[(generics, where)])` | `Option<Vec<Vec<u16>>>` (`None`: `undefined`) |

Every offset is a UTF-16 unit and every offset argument an `f64`, read as the reference compares a
number (NaN, a fraction and the infinities included). A string of an answer is a `RustStr`, a piece
of the blanked text: `Code(start, end)` (a slice, trimmed where the reference trims) or
`Collapsed(start, end)` (a closure's receiver, `replace(/\s+/g, ' ').trim()` of the slice), read with
`scopes.text(&s)`. So an answer copies no text, a lone surrogate needs no deferral, and the pieces
the reference shares between bindings (a `for`'s scrutinee, a run of overlapping `let`s' values) cost
nothing per binding. A name, a pattern's path and field, and a closure's method are ASCII by their
patterns and are `String`s; a binding's `site` and `callee` are `Rc`s (the reference shares one
object between the names of one sub-pattern, or the bindings of one closure; the port shares at least
that much, and a site recorded by a pattern walk with every walk that reads the record: which
bindings share one is not part of the answer, and no reader compares them). A binding's
absent field is the reference's `undefined` (its object may still hold the key: JSON and every
reader of the name matcher see the same).

### The patterns

None goes through the regex layer; each is written by hand beside its source, and each function's
comment says why it is the specification's reading. They run once per unit (`/[/"']/g`,
`/[()[\]{}]/g`, `/[{}]/g`, `/\s/`, `/[A-Za-z_]/`, `IDENT_CHAR`, `/[\uD800-\uDBFF]/`), once per
keyword (`/\bfn\b/g`, `/\b(impl|trait)\b/g`, `/\blet\b/g`, `/\bfor\b/g`, `/\bmatch\b/g`, the windows
`/\b(?:unsafe|default)$/`, `/(?:\bif|\bwhile|&&)\s*$/`, `/([A-Za-z_]\w*)$/`, `/\}\s*$/`), or once per
name or bound (`IDENT_AT`, the three name patterns `/^\s*(?:ref\s+)?(?:mut\s+)?([A-Za-z_]\w*)\s*$/`
and its two shorter forms, `/^\w+$/`, `/^[a-z_][A-Za-z0-9_]*$/`, `/^[a-z_]\w*$/`, `/\s+/g`,
`/[^\n]/g`, `/^for\s*<[^>]*>\s*/`, `/^([A-Za-z_]\w*)\s*(?::([\s\S]*?))?(?:=[\s\S]*)?$/`,
`/^([A-Za-z_]\w*)\s*:([\s\S]*)$/`), where a general engine would cost more than the test. None is
built at run time. The inventory lists 34 literals in the module, every one translated (tier 1); the
port runs none of them through the layer, so nothing of it reads the V8 profile. Each is exact by
one of two arguments: a run (of white space, of word units, of `[^>]`)
followed by a unit the run cannot hold, so only the whole run can match; or the few real choices
(the name patterns' optional `ref` and `mut` groups, the bound's optional `:` group and its lazy
text up to the first `=`, a window's leftmost start) tried in the engine's order. None reads Unicode
data: `\s` and `trim()` are the fixed set of JavaScript's white space (`jstext::is_space`), `\w`, `\b`
and the letters are ASCII (no `u` flag), `isIdentChar` takes every unit above 127. So nothing here
depends on the Unicode or the V8 version, and none of it answers "not exact" for either.

### Not exact

`walkPattern` recurses once per nested tuple, slice, tuple-struct or struct pattern, and the
reference throws `RangeError` past V8's stack: measured on Node 22.22.0, from the top of the main
thread's stack, at 1,785 levels of tuples, 1,784 of slices and 1,954 of tuple-struct patterns; with
the stack cut to 200 KB, at 391. The port reads a file's bindings only while no pattern is nested
deeper than 256 (`MAX_PATTERN_DEPTH`); past it the lookups answer `None` (not exact) and the caller
defers. Real code nests a few levels. Nothing else answers "not exact".

### Quirks kept

The module's comment lists them. In short: `blankRustCode` ends a string at an unescaped `"` (an
escape skips the next unit, a `\n` too), opens a raw string at an `r` (after `b` or `c` too) that ends
no longer name and closes it at the first `"` followed by as many `#`s, takes `'\…'` as a character
only when its `'` is within 12 units, `'x'` for any unit but `\n` and a lead surrogate with its trail,
and nests block comments; keywords are found with ASCII `\b` (`éfn` is a `fn`) while `wordAt` and
`isIdentChar` count every unit above 127 (U+00A0 and U+2028 among them) as an identifier's;
`angleClose` stops at `;`, `{`, `}`; `->` and `=>` close no `<` except in `closureCallee`'s
turbofish, which counts every `>`; `walkTop`'s `<` depth never goes below zero and a group unclosed
before the walk's end ends it; a function's body is the first top-level `{` before any `;` or `}`,
its `where` the first whole word on the way; `impl` is an item only after `{`, `}`, `;`, `]`, the
start, or `unsafe` / `default` in the 8 units before it, `trait` always (with a name), and an `impl`'s
generics are followed by no skipped space; the windows (`9move |x|` opens a closure; `if`, `while`
with `\b` from the window's start and `&&` in the 16 units before `let`; `}` in the 64 units before
`else`); every `[a-z_]` name of a pattern's span not in `PATTERN_WORDS` is bound (`let let let x = 1`
binds `let` three times, the second `let` twice, and `x` three times); a destructuring `let` passes its value as the scrutinee; a
`let` keeps `init` only when it writes no type; a closure's parameter list is looked for within
2,000 units, its callee within 4,000; `rustBoundsOf` reads `T::A: B` in a `where` as `T` bounded by
`:A: B`.

### Where the reference reads more than the text

The port gives the same answers and is linear in the text (the growth table below measures both):

- **The walks to the end.** `angleClose` (every `fn`, `impl` and `trait` generics and every
  turbofish of a pattern's path), the search for a body and `where` of every `fn` and `impl`, and
  every `walkTop` to the end of the text in `readRustBindings` (a `let`'s pattern, type, value and
  statement, a condition's value and block, a `for`'s `in` and block, a `match`'s block) and
  `expressionEnd` scan as the reference does until the scans of one walk have read twice the text,
  then answer from a table of the first stop from each position, built by one backward pass. The
  walk that counts `<` (a `let`'s type) reads the depth through, for each position, the first later
  point of its path where the count falls below it (`build_angle_walk`).
- **The backward matches.** `chainStart`'s `)` and `]` and `closureCallee`'s turbofish `>`: the
  same, with a table from one forward pass of a stack.
- **`chainStart`** is kept per position it steps through (its answer from a step depends on the
  position alone), so a chain of calls with a closure each is read back once; `closureCallee`'s
  receiver and method are kept per argument list, its count of commas carried on from the last
  closure of the list, and its search for the bracket a closure stands in (4,000 units back) is one
  forward pass of a stack as the closures come.
- **`indexOf('{')`** after a closure's `->` goes on from where it last looked.
- **The trims** of slices that share an end (a run of `let`s with no `;` between them) are kept by
  position.
- **The patterns.** The walk at the top of a pattern goes on from each place the same way, whatever
  it started from, so the walks that end at one offset are recorded together: a later walk that
  reaches a place an earlier one stood at binds what that one bound from there (a run of `let`s,
  `for`s or conditions whose patterns all end at one `=` or `in`, `let élet élet … x = 1`, is walked
  once, not once per `let`). A `match` body's arms are read once for a run of `match`es before it.
- **The lookups.** `rustFnAt`, `rustImplAt` and `rustBindingAt` read every function, block or
  binding of the name per query. The port answers an integer offset from a step function built once
  (sorted ends, a heap: the greatest key, the first on a tie), `rustBindsNameAt` from a set, the
  ambiguity from a count per scope. A fraction is answered as its floor for a binding (`[from, to)`
  over integers holds of `x` exactly when it holds of `⌊x⌋`) and by the reference's loop for a
  function or a block.

Where the answer itself grows faster than the text, so does the port: a run of `let`s with no `=` or
`;` between them binds every later `let` once per earlier one, and a run of `match`es before one
body binds its arms' names once per `match`. One bound stays as the reference has it: a closure's parameter list
is looked for up to 2,000 units on from each `|` that may open one (`=|<` repeated reads 2,000 units
a `|`, linear with that constant).

### What a later port calls

The name matcher's Rust rules (name-matcher.ts) call `readRustScopes` once per file text they read
(`rustScopesOf`), `blankRustCode` on file texts, and the queries with offsets made from
`lineStarts` and a node's column. A port of those rules reads the file through `ctx.read_file`,
calls `read_rust_scopes(&text)` once and keeps the `RustScopes` as the reference keeps its own
(`RUST_SCOPES`: per context object, by file, the last 64 files used, `null` for a file with no
text), so that the bindings are read once per file as they are there, and then:

- `rust_binding_at(&scopes, name, offset as f64)`: on `None` defer the reference (not exact); on
  `Some(Some((k, ambiguous)))` the binding is `&scopes.bindings().unwrap().get(name).unwrap()[k]`;
- `rust_binds_name_at`, `rust_fn_at`, `rust_impl_at`, `rust_inner_block_at` likewise, the place in
  `scopes.fns` / `scopes.impls` standing for the reference's object;
- a binding's `ty`, `init`, `scrutinee`, `callee.receiver` and a block's `generics` / `where_` as
  units through `scopes.text(&s)` (a `Collapsed` receiver is built at that call);
- `split_rust_top_level(&text, &[b',' as u16])` and `rust_bounds_of(&name, &items)` on any units, an
  item's generics and `where` taken from a `RustFn` or `RustImplBlock` through `scopes.text`.

The reference compares identities in one place: `rustBindingAt`'s ambiguity (`b !== best`), which
the port answers by places in the list. At each of the name matcher's calls the objects it gets back
are read by their fields (`kind`, `generics`, `type`, `site`, …), never compared with one another.

### How it was proven

`scripts/resolve-rust-scopes-proof.mjs` (with `resolve-rust-scopes-lib.mjs`) reads each text with
both and asks both the same queries: `debugResolveLookup('rustScopes', …)` answers the scopes and the
bindings as the reference's `JSON.stringify` writes them (`close` and the bindings `Map` as their
entries), a block as `[open, close]`, an `impl` or a function as its place in the scopes' list, a
binding as its place in its name's list with its ambiguity, `rustBindsNameAt` as 1 or 0, or `null`
for not exact; the script writes the reference's answer the same way and compares the two as text.
Every text is answered by the port three ways and each held to the reference: its own choice of walk,
the walks' tables always (`tables:always:`), and the reference's own procedure for every walk, search,
chain, count and trim, nothing kept (`tables:never:`). The module's patterns hold no lookahead, so
V8 answers them one way in both of its regexp engines and the reference runs in the script's process.
Node 22.22.0 (V8 12.4, Unicode 16.0), macOS, one-core sweeps beside other jobs.

| Run | Texts | Queries | Bound a name | Not exact | Differences |
|---|---|---|---|---|---|
| Real files (`projects`) | 107,456 | 1,483,511,950 | 79,654 | 0 | 0 |
| Real files, every bound name at every token (`projects --every-name`) | 13,432 | 1,901,835,825 | 10,984 | 0 | 0 |
| Every text of up to N tokens (`enumerate`) | 23,457,335 | 1,643,252,747 | 4,025,242 | 0 | 0 |
| The scope grammar (`grammar`) | 2,086,243 | 469,296,510 | 1,169,102 | 0 | 0 |
| Random texts, two seeds (`random`) | 2,000,000 | 1,161,041,152 | 852,520 | 0 | 0 |
| `blankRustCode`, `splitRustTopLevel`, `rustBoundsOf` (`leaves`) | 3,000,000 calls | – | – | – | 0 |

- **Real files**: every `.rs` file of 28 shallow clones (13,432 files): the standard library's
  crates (`rust-lang/rust`'s `library/`), rust-analyzer (compiler-sized), Tokio, async-std and smol
  (async runtimes), axum, actix-web and hyper (web), nom and chumsky (parser combinators, deep
  generics and closures), syn, serde and clap (macro-heavy), embedded-hal, heapless, hashbrown and
  embassy (`no_std`), Bevy's crates and wgpu (workspaces of many crates), ripgrep, rayon, rand,
  crossbeam, regex, alacritty, futures-rs and itertools. Each as written, with CRLF line ends, and six
  damaged copies (cut at a random unit, a brace dropped, a quote dropped, `/*` inserted, `r#"`
  inserted, the halves swapped); every lookup at every offset that starts a token and at every
  seventh other offset (every 23rd in a damaged copy), at -1, the end and past it, a fraction past a
  fifth of them and NaN; `rustBindingAt` and `rustBindsNameAt` for every bound name at each of its
  bindings' edges (`from - 1`, `from`, `to - 1`, `to`, `at - 1`, `at`, `at + 1`, a fraction), for the
  name each token writes when it is bound, and for 64 names and offsets drawn at random. Then each
  file as written again, with every name it binds asked at every token start (`--every-name`, the
  port's own choice of walk; at most 500,000 pairs a file, the token starts spread evenly past it).
- **Enumeration**: every text of up to N tokens of an alphabet, side by side and one space apart,
  every lookup at every offset for every bound name: the scope vocabulary (52 tokens: the keywords
  `fn` `impl` `let` `mut` `for` `in` `if` `match` `while` `loop` `move` `async` `unsafe` `where`
  `dyn` `trait` `else`, the punctuation `<` `>` `(` `)` `{` `}` `[` `]` `|` `||` `=>` `->` `::` `:` `;`
  `,` `=` `&` `.` `?` `@`, `'a`, `r#"`, `"#`, `"`, `'c'`, `//`, `/*`, `*/`, a line end, `x`, `T`,
  `Some`, `é`, `r#type`) to 4 tokens side by side (7,454,980) and 3 a space apart (143,364); the
  binding forms (18 tokens) to 5 both ways (2,000,718 each); items (17) to 5 a space apart
  (1,508,597); closures (16) to 5 (1,118,480); `blankRustCode`'s lexical units (13: both quotes, `\`,
  `r`, `#`, `b`, `/`, `*`, a letter, `\n`, `\r`, an astral character, `x`) to 6 (5,229,042);
  and the binding forms inside a function's body (`fn f(a: u8) { … }`, where a `let` has a block to
  be in) to 5 both ways (2,000,718 each; every one binds the parameter `a`, which the count of texts
  that bound a name includes).
- **Grammar**: sixteen templates of functions with generics and `where` clauses, `impl` and `trait`
  blocks, every `let` form, `if let` / `while let` chains, `let … else`, `for` with a tuple and with
  `for<'a>`, a `match` with alternatives, a struct pattern and a guard, closures as arguments with a
  turbofish, `?` and `->`, each gap as nothing, a space or a line end (at most 200,000 texts a
  template, spread evenly), every lookup at every offset for every bound name.
- **Random**: up to 60 tokens of the vocabulary, pieces of the binding forms (a function head, every
  `let` form, a condition, `for`, a `match` arm, a closure handed to `map`, `fold` and a turbofish,
  `@`), spaces, and units a scanner might mistake (U+00A0, U+2028, U+2029, U+FEFF, U+3000, NUL, a
  lone lead and trail surrogate, an astral character, `\r\n`, `\r`, a tab, `é`, U+0085); every
  lookup at every offset, every bound name at every offset of a text under 120 units and at the
  edges, its tokens and 16 random places otherwise.
- **`blankRustCode`, `splitRustTopLevel`, `rustBoundsOf`** (`leaves`): random texts of each one's
  vocabulary (separators of none, one and two units; names that are and are not declared, `é`, '').

`__tests__/kernel-resolve-rust-scopes.test.ts`: every input the reference's own tests hand the
module, captured from the 58 test files that reach it through the name matcher
(`fixtures/kernel-resolve/rust-scopes-cases.json`: 548 texts, with every query the tests asked of
the 132 they looked into, 101 `splitRustTopLevel` and 139 `rustBoundsOf` calls), as written and
with CRLF, each text also with every edge query; every quirk above; the enumeration at 3 and 4
tokens; the grammar and 2,000 random texts; this repository's Rust fixtures with their damaged
copies; the not-exact cases (200 levels exact, 300 not exact where the reference answers, 50,000
where it throws); and fifteen shapes of four million units where the reference reads more than the
text, each held to the reference on a copy of 5,000 units, and the port read at 15,625, 62,500,
250,000, one million and four million units: each step below ten times the last (linear is four,
the square sixteen; a time under 5 ms counts as 5), so a port gone quadratic fails in seconds instead
of hanging the run; four million units in fifteen seconds (about one on a Mac); 10,000 lookups in
200 ms. A measurement can be slowed by a loaded machine, so a step found over its limit has that
size and the one before it measured again until it is not, six times more at most (a bound twice
more), and each is judged by the least of its measurements: a pause inside one call is not refused,
nor a machine under a load of sixty (three of ten runs failed there when a step was measured only
twice more), and a quadratic port still is.

**What the file holds without the reference.** A review broke the compiled reference one piece at a
time (102 breaks) and ran this file against each, the test's import of the module replaced by the
broken one: the file noticed 68 of 100 and passed against 30 (two made the broken reference loop).
The 30 were look-back and look-ahead distances (the callee's 4,000 units, the closing `|`'s 2,000,
the 16 units before a condition's `let`), pattern forms (a slice, a tuple followed by something, a
struct field that starts with a capital, `box`), the `match` forms (no scrutinee, a `}` before the
block, an arm block's comma), lexing details (the `c` prefix of a raw string, `'\…'` at 12 units, a
newline as a character, the vertical tab in `skipSpace`, a digit starting a name, `;` in `<…>`, the
`>` of `->` in a walk, `|=`, `<=` in a pattern, `static` before a closure, a callee that is no `(`,
a capitalised method, a path in a chain, a blank last part of a list, `::` in a parameter), the
ambiguity's kind, and two of `rustBoundsOf` (a lifetime bound, `for <…>` with a space). The test
"holds every piece a review broke one at a time" holds each break's witness, cut short, with the
forms beside it: each distance at its bound and one unit to each side, each pattern form alone and
nested, each lexical form with its neighbours: 129 texts, as written and with CRLF, and five
`rustBoundsOf` calls, about 0.2 s. Two of the breaks showed more than a missing case. On the first
run of these cases one break still passed though its witness was among them: the file's comparison
asked the names the reference bound, and read the bindings only when there were some, so a broken
reference that bound nothing on a text left the bindings unread on both sides. Every text is now
compared with its bindings read. Another passed because its witness reached the broken line with
nothing visible after it: the arm after a block arm's comma is read the same with or without the
comma unless it is a tuple, which is read as a tuple only when the comma is passed; the cases now
hold such arms. Against the 30 breaks the file now fails every one (the new test each time, the
grammar and random texts too for one), and passes against the unbroken reference.

A second review set broke 32 more pieces, and the file passed against six that change answers: a
form feed in `skipSpace`, the `>` of `=>` in a list that counts `<`, `{` in `<…>`, white space
after a path's `::`, a shorthand whose name occurs earlier in its own text (`ref r`), one colon
before a turbofish. The test "holds every unit, stop and form beside the pieces a review broke"
holds each with the forms beside it: every unit `skipSpace` passes (and U+00A0, which it does not),
single and doubled, in every place it is called; `=>`, `->`, `>=`, `<=`, `==`, `>>`, `<<`, `>` in
every list that counts `<`; `;`, `{`, `}` and their neighbours in every place `<…>` is read; a name
that occurs earlier in its own pattern with `ref`, `mut` and both, in a struct, a tuple, a parameter
and a closure; zero to three colons, with white space, before a callee's turbofish: 267 texts, as
written and with CRLF, about 0.15 s. Then the compiled reference was broken by a script, one piece
at a time, over the whole module: each comparison flipped, each `&&` and `||` swapped, each bound
moved by one each way, each number moved by one, each `skipSpace` and `trim` dropped, each
`indexOf` turned to `lastIndexOf`, each `continue`, `break` and early `return` dropped, each
condition dropped and negated, each one-unit string replaced, each member of each list and
character class taken out, and each piece of each pattern (alternatives, quantifiers, anchors):
1,715 breaks. Twelve do not load (the script's edit leaves a syntax error) and 55 make the broken
reference loop on a text of this file (a loop is noticed by the file never finishing; Vitest cannot
stop a synchronous loop, so the run is stopped by its time limit). Of the 1,648 others, the file
as it stood noticed 1,395; for each of the 253 it did not, a search over the grammar, random texts,
the enumeration and four real crates looked for a text on which it answers differently and cut the
first one short. 98 change answers, and the test "holds every piece of the module broken one at a
time" holds each one's text with its neighbours (80 texts, as written and with CRLF, and twelve
`rustBoundsOf` calls, under 0.05 s): a name unit above 127 or `~`, `r` after a name unit at the
text's second unit, `'\u{…}'` one unit past its window, a surrogate pair in quotes, `<` at the end
of the text, a capital inside a name, a group followed by a name, `{x}` without white space, `_`
and two spaces in a field, a word before `move` within its window, `fn` before a tab, `[…]` for
parameters, `impl` after a comma, chains that start at a group, `]::` or `.0`, one colon before a
turbofish, an argument list opening with a comma or a group, `mut` with two units of white space,
a type ended by `}` or holding `==`, `!=`, `>=`, a value opening with `{`, `(`, `;` or `&&`, the
`else` window at 63 and 64 units, `}else` and `else{`, `in(`, an arm right after a block arm's `}`,
a group holding `=>`, `for<>`, `for<…>` not at a bound's start, lower-case and `_` names, an empty
bound and a default. The other 155 can change no answer, each for a reason written down with it
(most often: a position compared with 0 or 1 that is never 0, `-2` for `-1` as "not found", a read
of `code[-1]` or `code[n]`, which is `undefined` either way, a walk started on a unit none of its
tests take). The search screened each break by replaying every call this file makes of the
reference (checked on the review's 36 breaks: it agreed with running the file on every one); the
file itself was then run against the six, each of the 98, six of the loops and 60 of the noticed
breaks (in each function, those the fewest texts notice first), each run alone under a time limit.
It fails on every one of the six (the second set's test, and for one the new test too) and the 98
(the new test). None of the six loops passes: two reach the limit, three run out of memory, one is
stopped by a signal. Of the 60, 59 fail, and the last fails three tests when they run alone, but in
a whole run the growth test then spends more than two minutes in that broken reference (it no
longer takes `é` for a name unit, so the shape built of `élet` becomes a run of `let`s) and the run
ends at its limit. So of the 1,548 breaks that can change an answer the file notices every one, the
55 loops by never finishing. Against the unbroken reference all ten tests pass.

That last count was wrong in one way and short in another. A third review set broke 192 pieces and
the file passed against twelve that change answers: four words taken out of the pattern words
(`true`, `false`, `crate`, `super`), a walk's flag for `<` flipped in three places (a parameter's
colon, a callee's arguments, an arm's end), the `;` that ends a closure's parameter list taken out,
three pieces of `rustBoundsOf` (an empty bound kept, the white space before a colon, a where clause
of another name read), and one of the ambiguity's conjuncts. The script had made none of these
kinds (it took a word out of a string, not out of a list, and flipped no argument and dropped no
conjunct), save one: replacing the `;` by an unused unit is the same break as taking it out, and the
replay had called it noticed where the file passed. The replay compared every call the file makes
of the reference, including the ones it makes only to choose its questions, so a break could
differ there and still be answered alike where the file compares. Since then no break is judged by
a replay: the file's own tests run against each broken module (in batches of ten, one process a
batch under a time limit, a batch that loops run again one module at a time), with only the growth
test left out. The script's kinds were added: each operand of each `&&`, `||` and `??` removed,
each boolean argument flipped, each member of each list removed, each unit of an `includes` string
removed, each `!` removed, each conditional made its either branch, and in each pattern each
alternative, each quantified piece, each quantifier, each anchor and each class member: 576 breaks
more. The test "holds every word, flag, stop and bound form of the module" holds the twelve with
their neighbours: every pattern word and its neighbours (`truex`, `refx`, `ref  mut  x`) in every
place a pattern stands, opensClosure's words and every word `wordAt` reads, every list reader and
walk with each stop, arrow, comparison and bracket in its place (so each walk read with its flag
flipped differs), the ties of bindings of each kind, `rustBoundsOf` on 21 forms of bound and 13 of
where clause for four names, and the texts the new kinds needed (a field with no name, nested
generics in a turbofish, a typed pattern as a closure's parameter, two spaces after `let`, a second
`where`, `<` after `&&` and before a guard's `if`, `else` without a block, blocks left open, `;`
inside `<…>` in a type): about 1,100 texts as written and with CRLF and 1,113 `rustBoundsOf` calls,
about 0.5 s. Of the 2,291 breaks the two scripts make, 12 do not load and 60 make the reference loop
on this file's texts; the file fails on every one of the other 2,013 that can change an answer
(1,493 of the first kinds, 520 of the new), and passes against 206 that cannot (155 and 51). For
those 206 the reasons are written down, and each was also searched directly: 300,000 texts aimed
at the broken line (its words and units with the scope vocabulary, alone and in each place code
stands) with as many `rustBoundsOf` and `splitRustTopLevel` calls, the broken copy against the
reference, no port involved: none differs, so none of the 155 moved.

**Growth** (`resolve-rust-scopes-proof.mjs growth`: `readRustScopes` with its bindings and the
lookups' indexes read, then 2,000 lookups of each kind, at 0.3, 1.2 and 3.9 MB; medians of three
interleaved; the port inside the kernel; one-core sweep beside other jobs, not under the heavy lock,
so the ratios are the measurement; linear is 13 from 0.3 to 3.9 MB). The first eight shapes are
the ones the task named (many small functions, one enormous function, deeply nested blocks, closures
in closures, unclosed braces, unclosed block comments, unclosed raw strings, one long line), the
rest the shapes on which the reference reads more than the text. The reference is skipped at a size
where its last time grown with the square of the size would pass 20 seconds (probes at 9.4 and 18.8
KB count as the last).

| Shape | Reference: read (lookups), ms at 0.3 / 1.2 / 3.9 MB | Port: read (lookups) | Port 3.9 / 0.3 |
|---|---|---|---|
| smallFns | 33.9 (36.4) / 67.4 (177.7) / 272.3 (659.6) | 12.5 (0.50) / 51.1 (0.93) / 163.7 (1.77) | 13.1 |
| oneFn | 19.8 (28.0) / 89.8 (190.8) / 257.0 (696.1) | 9.9 (0.21) / 48.1 (0.41) / 186.8 (0.81) | 18.9 |
| nestedBlocks | 8.0 (68.6) / 41.0 (320.2) / 116.1 (861.5) | 6.6 (0.35) / 32.4 (0.65) / 111.9 (1.01) | 17.0 |
| closuresInClosures | 27.6 (0.1) / 122.5 (0.1) / 455.0 (0.1) | 16.7 (0.06) / 90.0 (0.07) / 302.6 (0.06) | 18.1 |
| unclosedBraces | 18.0 (86.8) / 99.3 (605.9) / 353.1 (2,037.8) | 19.0 (0.50) / 69.6 (1.06) / 276.8 (1.81) | 14.6 |
| unclosedComments | 2.6 (0.1) / 8.1 (0.1) / 23.7 (0.1) | 2.2 (0.03) / 9.4 (0.03) / 29.8 (0.05) | 13.5 |
| unclosedRawStrings | 6.2 (0.1) / 21.6 (0.1) / 56.8 (0.1) | 3.5 (0.03) / 14.4 (0.05) / 38.6 (0.03) | 11.0 |
| longLine | 16.3 (46.7) / 69.2 (212.4) / 275.6 (676.4) | 9.2 (0.55) / 46.4 (0.95) / 157.2 (1.64) | 17.0 |
| openGenerics (`fn a< ` repeated) | skipped | 4.1 (0.03) / 18.1 (0.03) / 64.7 (0.04) | 15.8 |
| bodilessFns (`fn a() ` repeated, one `{}`) | skipped | 9.1 (0.38) / 40.6 (0.39) / 141.4 (0.62) | 15.5 |
| openLetTypes (`let a: Vec< ` repeated) | skipped | 5.5 (0.03) / 22.5 (0.03) / 80.8 (0.05) | 14.8 |
| closureChain (`.f(\|a\| a)` repeated) | skipped | 28.6 (0.28) / 130.5 (0.36) / 443.5 (0.61) | 15.5 |
| matchRun (`match a + ` repeated, one `{}`) | skipped | 7.4 (0.03) / 32.0 (0.03) / 99.5 (0.03) | 13.5 |
| forRun (`for x in ` repeated, one `{}`) | skipped | 26.2 (0.08) / 129.1 (0.11) / 484.0 (0.13) | 18.5 |
| arrowClosures (`= \|x\| -> T ` repeated) | 557.0 (179.9) / 3,694.1 (742.7) / skipped | 11.6 (0.20) / 46.6 (0.40) / 154.8 (0.59) | 13.3 |
| letRun (`let x = a ` repeated) | skipped | 12.8 (0.07) / 53.7 (0.07) / 187.0 (0.10) | 14.6 |
| ifLetRun (`if let x = a ` repeated, one `{}`) | skipped | 18.6 (0.07) / 85.9 (0.09) / 320.1 (0.11) | 17.2 |
| turbofishCalls (`a>(\|x\| x) ` repeated) | 10,330.3 (78.2) / skipped | 13.3 (0.24) / 64.4 (0.37) / 207.8 (0.52) | 15.7 |
| closureArgs (`\|a\| a, ` repeated in one call) | 623.3 (135.0) / 2,581.6 (535.8) / skipped | 12.1 (0.28) / 53.7 (0.45) / 183.3 (0.57) | 15.1 |
| expressionClosures (`= \|x\| x ` repeated) | skipped | 16.1 (0.23) / 71.8 (0.36) / 242.2 (0.57) | 15.0 |
| patternRun (`let` then `élet ` repeated, ` x = 1`) | skipped | 49.3 (0.09) / 241.7 (0.10) / 871.5 (0.11) | 17.7 |
| matchArms (`match a + ` repeated, then `{ _ => 0, … }`) | skipped | 10.3 (0.03) / 54.4 (0.03) / 201.6 (0.04) | 19.5 |

The port is linear on all 22 shapes (3.9 MB costs 11.0 to 19.5 times 0.3 MB), and a lookup costs
the same at every size (10,000 lookups in 0.03 to 1.8 ms; the lookups' indexes are built in the
read). The reference is not linear:

- **Its lookups** read every function, block or binding of the name each time: 10,000 cost 36 ms at
  0.3 MB and 660 at 3.9 MB on many small functions, 87 and 2,038 on unclosed braces (every shape
  with many functions or bindings).
- **Its reads**, on the thirteen shapes it is skipped at or past 0.3 MB, from the probes (ms at 9.4 /
  18.8 KB, read and lookups): openGenerics 37.5 / 134.1, bodilessFns 61.9 / 160.0, openLetTypes 25.9
  / 84.2, closureChain 106.0 / 393.9, matchRun 55.3 / 216.3, forRun 63.2 / 247.6, letRun 75.4 /
  264.1, ifLetRun 44.5 / 154.7, expressionClosures 44.8 / 143.4, patternRun 428.4 / 1,622.9,
  matchArms 105.9 / 285.2 (twice the text, three to four times the time); turbofishCalls 33.1 / 68.6
  and then 10,330 at 0.3 MB; arrowClosures 557 at 0.3 MB and 3,694 at 1.2 MB.
- closureArgs is linear in the reference, with a constant of up to 4,000 units a closure (its search
  for the call a closure stands in): 623 ms at 0.3 MB.

**Speed** (reported, not a gate; `resolve-rust-scopes-proof.mjs speed`, medians of five, the same
conditions): every file read and its bindings read, then `rustFnAt` at every token start and
`rustBindingAt` at every token that writes a bound name and at every binding's edges.

| Project | Files | Lookups | Reference | Port inside the kernel | Through the debug entry |
|---|---|---|---|---|---|
| The standard library's crates | 2,098 | 14,253,057 | 46,211 ms | 2,624 ms | 3,394 ms |
| rust-analyzer | 1,520 | 5,249,728 | 2,065 ms | 1,096 ms | 1,278 ms |

The reference's time on the standard library is its lookups: each reads every function of a file
or every binding of a name, and the library has files of thousands of functions.

**Planted faults**, each a slip this port could make, one at a time in a scratch copy, each built
into a binary of its own and run through the module's Rust tests, the test file, and a short run of
each sweep (100,000 random texts, the grammar at 3,000 texts a template, the enumeration at 3 tokens,
30,000 calls of the three leaves, Tokio, nom, syn and chumsky); the columns count failing tests (of
12 Rust tests and 7 in the test file) and differences (a text counts once for each of the port's
three ways that differs):

| Fault | Rust | Test file | Random | Grammar | Enumeration | Leaves | Projects |
|---|---|---|---|---|---|---|---|
| a nested block's end off by one (`blockAt` answers the closer + 1) | 3 | 7 | 66,921 | 87,624 | 33,675 | 0 | 23,073 |
| a closure's parameter bound past its closure (its scope one unit longer) | 1 | 5 | 112,335 | 45,000 | 309 | 0 | 7,998 |
| a shadowed binding answered by the outer one (the least `at` wins) | 2 | 5 | 13,305 | 0 | 0 | 0 | 10,521 |
| a bound split at a comma inside `<…>` (`splitRustTopLevel` not counting `<`) | 1 | 2 | 0 | 0 | 0 | 925 | 0 |
| a raw string's hashes miscounted (one more than written) | 1 | 4 | 5,955 | 0 | 840 | 294 | 618 |
| a lifetime read as a character (`'a` blanked when an identifier unit follows) | 1 | 5 | 41,262 | 2,187 | 43,776 | 3,110 | 10,251 |
| a block comment not nested | 1 * | 3 | 915 | 0 | 0 | 29 | 78 |
| an `impl`'s generics read with their brackets | 1 | 4 | 987 | 14,994 | 0 | 0 | 6,462 |
| an offset counted in bytes (the line starts as UTF-8 offsets) | 0, then 1 | 3 | 58,746 | 0 | 1,011 | 0 | 33 |
| a match arm's binding leaking to the next arm (its scope to the match's end) | 1 | 3 | 24 | 2,997 | 0 | 0 | 7,272 |
| the `<` walk's table back at depth 0 one level early | 1 | 0, then 1 | 1 | 0 | 0 | 0 | 0 |
| a binding's scope read as closed (`offset <= to`) in the index | 0, then 1 | 7 | 125,499 | 73,971 | 37,317 | 0 | 20,628 |
| the closure's bracket search seeing a `;` of the level around it | 2 | 3 | 406 | 0 | 0 | 0 | 2,954 |
| a receiver chain's kept start set to the step's place, not the start it hands on | 0, then 1 | 1 | 538 | 0 | 0 | 0 | 448 |
| the pattern walks not kept (time only: a run of `let`s walked once per `let`) | 0 | 1 | 0 | 0 | 0 | 0 | 0 |

"0, then 1": the first pass found the check missing, and the second pass, after a case was added
for it, refused the fault: the Rust tests now hold the line starts of a text with `é` and an astral
character, the end of a binding's scope, and receivers that start at a bracket or end in `?`; the
test file holds nested generics in a `let`'s type, which reach the `<` walk's table (the sweeps
refused that fault once, in 100,000 random texts, and the projects never: its shape is rare). (*)
the first pass's Rust run was cut by its time limit while it waited for a build slot; the second
run refused it. The last fault changes no answer: the test file refuses it in its growth steps, the
whole file in 12.7 s (patternRun read in 49.6, 45.5, 44.7 ms at 15,625 units and 697.5, 733.0,
675.3 ms at 62,500: the step measured three times, the least of each fifteen times the other), and
before those steps started small, the first pass's run of the test file hung past half an hour on
four million units. With one measurement slowed instead (a scratch copy of the test adding 400 ms
to forRun's first read at 250,000 units, as a pause inside that call would), the step is measured
again (37.2 ms read as 437.2, then 23.4 and 27.8) and passes.

## `resolveViaImport`

`resolveViaImport(ref, context)` (import-resolver.ts) resolves a reference through the imports of the
file it is written in: a JS/TS module specifier to its file; a named, default or namespace import to
what the module exports (through barrels, re-export chains, CommonJS and the repository's own
`declare module` blocks); C and C++ includes, COBOL copybooks, PHP includes, Nix path imports and
Dart directive URIs to files; Go's cross-package references; Java's and Kotlin's imports (static
imports, aliases, file facades, Kotlin Multiplatform's `expect` and `actual`); Python's module members,
package re-exports and star imports; Rust paths; Lua `require`. The resolver calls it at six places
(and `context.resolveImport` is it). It is routed where it is defined:

```ts
export const resolveViaImport = routed('resolveViaImport', () => true, (ref, context) => resolveViaImportReference(ref, context), null);
```

### The port

| Reference | Port |
|---|---|
| `resolveViaImport` and the JS/TS paths (`jsModuleFile`, `isJsPathImportRef`, `isJsPathSpecifier`, `isJsBareModuleRef`, `findImportedExport`, `declaredModuleFile`, `isRepositoryModule`, `isBareModuleSpecifier`, `namespaceExportModule`, `resolveModuleImportToFile`, `resolveStaticMember`, `resolveImportedInstanceMember`, `resolveObjectLiteralAlias`, `hasNamespace`, `typeMemberIn`, `declarationsIn`, `innermostBlock`, `containerMember`, `typesFirst`); C, COBOL, PHP (`resolvePhpIncludePath`, php-web-root.ts' `underWebRoot`), Nix, Go (`resolveGoCrossPackageReference`, `findGoPackageMember`), Rust (`resolveRustPathReference`), Lua (`resolveLuaRequire`, `luaBasenameIndex`); the predicates (`isNixPathImportRef`, `isPhpIncludePathRef`, `isCobolCopybookRef`, `isDartImportRef`) | `resolve/via_import.rs` |
| What a module exports: `getFileExportIndex`, `readDefaultExport`, `statedDefaultExport`, `commonJsDefaultExport`, `esmDefaultExport`, `hasEsmDefaultExport`, `isStatedDefaultExport`, `exportedByName`, `moduleBindingsFirst`, `nodesInFileNamed`, `findExportedSymbol`, `findExportedSymbolWalk`, `exportedMember`, `REEXPORT_MAX_DEPTH`, `pythonStarExports`, `pythonStarAllows`; alias-binding.ts' `extractLocalExportAliases` | `resolve/via_import_exports.rs` |
| Python: `pythonImportsInScope`, `pythonBareImportsInScope`, `resolvePythonModuleMember`, `pythonPackageBinds`, `resolvePythonAbsoluteModule`, `pythonModuleFileNode` | `resolve/via_import_python.rs` |
| Java and Kotlin: `resolveJavaImportedReference`, `jvmImportedDeclarations`, `kotlinFileFacadeMembers`, `jvmImportedMember`, `resolveJvmAlias`, `pickClosestJvmCandidate`, `pickJvmDeclaration`, `kmpSourceSet`, `kmpBuildTarget`, `KMP_JVM_TARGET` | `resolve/via_import_jvm.rs` |
| ambient-modules.ts (36 items, the part reached): `tokenize`, `scanAmbientModules`, `scanNamespaceBlocks`, `namespaceBlocks`, the declaration files' scan (`scanned`), `inBlock`, `isBlockLevel`, `blockMembers`, `parseManifest`, `packageManifest`, `packageFolder`, `reachesProgram`, `declarationsFor`, `kindRank`, `findAmbientModuleExport`, `findAmbientModuleFile`, `isDeclarationFile` | `resolve/ambient_modules.rs` |
| dart-libraries.ts: `dartDirectiveFile` and what it reaches (`resolveDartUri`, `packagesNamed`, `packageOfDir`, `pathDependencies`, `yamlPathDependencies`, `parentDir`, `PUBSPEC_NAME`) | `resolve/dart_libraries.rs` |
| search/query-utils.ts' `isTestFile` (`readsAsTestPath`, `matchesNonProductionDir`), ambient modules' `isTestCode` | `resolve/test_paths.rs` |
| name-matcher.ts' `reExportSource`, `normalizeInferredTypeName`, `isPythonFromImportModule` | `resolve/name_matcher.rs` |

Not reached and not ported: the rest of ambient-modules.ts (`scanGlobalScope`,
`ambientModuleDeclarations`, `isInModuleBlock`, `isMergedAmbientDeclaration`,
`declaringFileAnswers`) and of dart-libraries.ts (the library scopes), and the exported functions of
import-resolver.ts the next package ports (`resolveJvmImport`, `resolvePhpImportedStaticCall`,
`resolvePhpQualifiedClassRef`, `resolveTsQualifiedTypeRef`, `reachesAmbientModule`,
`isBoundToOutOfRepoImport`, `importBindingTail`, `pythonPackageImporters`, `pythonReopenScope`,
`pythonScriptModuleScope`).

**Already in the kernel, called here**: `import_path::resolve_import_path_in` (one `Run` for the
whole call, so its `noteModuleConfigFile` effects reach the context only if the call answers), the
lookup leaves (`imports_read_by`, `imports_bound_to`, `imports_from`, `python_member_imports`,
`nodes_named`, `make_line_at`), the text leaves (`strip_comments_for_regex`,
`template_literal_text_at`), `module_config::workspace_import_targets`, `jspath` (the bare flavour
where the reference's line writes `path.` — PHP includes, `isTestFile`'s basename — and `path.posix`
where it writes that), `jsjson` (a package.json), `jsstring` (`toLowerCase`, the UTF-16 sort of
`getAllFiles`), the regex layer. `getImportMappings` and `getReExports` are asked of the context as
the reference asks them, never extracted in their place: their answers come from the resolver's
LRU caches keyed by the file alone (the first caller's language decides), which only the member
applies.

**Quirks kept** (each module's comment lists its own): a JS/TS module reference names its file before
any other branch; `isBareModuleSpecifier` holds for any ESM specifier not starting with `.` or `/`
(an `@/` alias too); `ref.referenceName.replace(imp.localName + '.', '')` replaces the first
occurrence wherever it is; a namespace the module exports, found but not read through a member, skips
the import for anything but an `imports` reference; an import path answered `''` is none where the
reference tests truthiness and a path where it compares with `null` (`isRepositoryModule`, the
barrel's last lookup); a default is read from 2,048 units after `export default`, so
`DEFAULT_BINDING_RE`'s `$` holds at that cut; `function$x` names `$x`; `export default class
extends B` is anonymous and `class extendsFoo` names `extendsFoo`; `async(x) => …` is no arrow and
names nothing; a head inside template text is skipped only where the template scan closes every
template; alias-binding's clause has no `\b` before `export` (`reexport { a }` is a clause) and reads a
`\n` inside the white space after its `}` as its end unless `from` follows; the export memo writes a
null member and an empty one alike; the `__all__` reader takes its opening at the match's last unit; a
C/C++ sibling is the path `path.posix.normalize` writes; a PHP include anchored with `./` or `../`
takes no extension; Lua's shared prefix counts UTF-16 units; `/android/i` is read on the whole path;
ambient modules' words start at any unit above 127, a regex literal is guessed from the token before
it, a `}` with no `{` keeps the depth at 0, and a manifest's dependencies that are a string count its
indexes; a pubspec's `name` is the first line that starts with it, the quote never required to close.

### Its gate, and how a view is handled

The function has no first refusal the reference alone shows: every branch asks the context (the C,
COBOL, PHP, Nix and Dart branches read files; every other reference asks `getImportMappings` and,
with none, `readFile`). So the gate passes every reference (`() => true`) and `notMine` is `null`, the
function's own answer when nothing resolves; nothing is gated out, and check mode's gate-violation
count is 0 by construction. A call defers (and is counted) where it cannot be answered exactly: a
context that keeps no import memos (a context no resolver made: the reference keeps its memos per
context object for as long as the object lives), a PHP `$_SERVER['DOCUMENT_ROOT']` include on a
context without `getPhpWebRoot` (the reference's `loadWebRoot` reads the disk), `toLowerCase` of a
path outside ASCII with no case tables for the running Node (`isTestFile`), a literal pattern with no
exact tier for the running V8, a pattern `localReceiverTypePatterns` built that the translator refuses
and that may match (below), a value that cannot cross (a lone surrogate), a host call that threw.

**Views.** The resolver hands the function a view of its context for most references (the mockless
view, a class-expression-free view): it hides nodes, and its memos are its own. Every lookup the port
makes goes through the context it was handed (`JsContext` asks the very object), and the import-path
port runs on that view's memos (`resolve_import_path_in` on `ctx.import_memos()`), as the reference's
`resolveImportPath(…, context)` does with the view. The port never calls `context.resolveModuleFile`,
so the note on `resolveOneWith` does not arise. Check mode over every project below ran through the
views the resolver chose, and the 25 syncs of the test (a project with a class expression) resolve
the changed file through a new view each time.

### The host helpers

Thirteen of the sixteen name-matcher functions the closure calls are host helpers
(`Helper` in context.rs, registered in import-resolver.ts), each the reference's own function, run for
the run's reference and through the same context view; three are ported (`reExportSource`,
`normalizeInferredTypeName`, `isPythonFromImportModule`: their whole closures are small and reach
nothing else of the name matcher). None of the thirteen writes to the reference object (no
assignment to a field of a reference exists in resolution but `parkable`'s `nameTail`, in index.ts,
which runs after); their effects on the context (a nested `resolveImportPath`'s note, a nested
`resolveViaImport` through `context.resolveImport`) are made by their own code through the route,
where check mode records them as the kernel's (`notedByHost`).

| Helper | Argument (JSON) | Answer (JSON) |
|---|---|---|
| `goRefQualifier(ref, ctx)` | none (the run's reference) | an `ImportMapping`, or `undefined` |
| `isKotlinExtensionInScope(n, ref, ctx)` | the node `n` | a boolean |
| `localReceiverTypePatterns(language, r)` | `[language, r]` (`r` the value's name escaped as the reference escapes it) | `[[source, flags], …]`; the port compiles each (below) |
| `pythonFunctionImportKeys(name, filePath, ctx)` | `[name, filePath]` | the set's keys, in its order |
| `pythonFunctionModuleAlias(name, ref, ctx)` | `name` | a string or `null` |
| `pythonModuleImportKeys(name, filePath, ctx)` | `[name, filePath]` | the set's keys |
| `pythonReceiverBinding(name, ref, ctx)` | `name` | `"module"`, `"local"`, `{"module":…}` or `{"source":…,"exportedName":…}` |
| `resolveMethodOnType(type, member, ref, ctx, conf, by, declaring)` | `[type, member, 0.85, "instance-method", declaring \| null]` (`null` for `undefined`) | a result without `original`, or `null` |
| `resolveObjectLiteralBinding(container, member, ref, ctx)` | `[node, member]` | a result or `null` (the port sets confidence 0.9 and `import`, as the reference spreads it) |
| `resolveObjectLiteralMember(container, member, ref, ctx, conf, by)` | `[node, member, 0.9, "import"]` | a result or `null` |
| `retargetSelfOverload(result, ref, ctx)` | `{targetNodeId, confidence, resolvedBy}` (the wrapper adds `original`: the run's reference, first, as the reference writes it) | a result |
| `rustPathTarget(ref, ctx)` | none | the node's id, or `null` (only its id is read) |
| `tsImportedTypeFile(written, ref', ctx)` | `[written, filePath, language]` (`ref'` is `{...ref, filePath, language}`, rebuilt on the route's side) | a string or `undefined` |

A node crosses as `{"$node":[handle,index],"id":…}`: the route hands the helper the very object it
encoded (`nodeOfHelperArg`). When that list is gone (a list the context made for one call, such as
`getExportedNodesInFile`'s filter or `getNodesInFileNamed`'s copy, which the kernel keeps decoded for
the epoch), the node is read again by id from the context (`getNodeById`, the same row): the
reference's own call hands the helper an element of such a fresh list too, and no helper keys
anything by a node object (no `WeakMap<Node, …>` exists in resolution). A result crosses without
`original`; the wrapper refuses one for another reference (`helperResolved`), and the route puts the
caller's own object there. `null` and `undefined` cross apart (`Some(Json::Null)` against `None`).

The crossings a reference costs (helper calls on the kernel's side per `resolveViaImport` call, from
check mode over the projects below; each call crosses once itself, and the members it asks are kept
for the epoch; the name-matching packages remove these):

| Project | Calls | Helper calls | Per call | Which |
|---|---|---|---|---|
| pydantic (Python) | 129,670 | 96,144 | 0.74 | `pythonFunctionModuleAlias` 34,867, `pythonFunctionImportKeys` 31,983, `pythonReceiverBinding` 22,793, `rustPathTarget` 5,102, `pythonModuleImportKeys` 1,391, two others 8 |
| psf/requests (Python) | 3,097 | 2,956 | 0.95 | the Python four |
| gin (Go) | 9,165 | 9,165 | 1.00 | `goRefQualifier`, once for every Go reference |
| axum (Rust) | 17,621 | 7,025 | 0.40 | `rustPathTarget`, once for every Rust path |
| vite (TS) | 38,961 | 7,343 | 0.19 | the five of an imported value's member |
| commons-lang (Java) | 114,843 | 2,778 | 0.02 | `retargetSelfOverload`, once for every JVM import that resolves |
| excalidraw (TS) | 70,795 | 359 | 0.005 | the five of an imported value's member |

On top, a node handed to a helper whose list was gone was read again by id 189 times on excalidraw,
2,994 on vite.

### The memos, and where they live

| Reference memo | Cleared in the reference | In the kernel |
|---|---|---|
| `exportedSymbolMemos` (the walk's key → node) | `clearImportResolverMemos(context)` | `ViaMemos::exported` |
| `fileExportIndexes` (with each index's `statedDefault`, `commonJsDefault`, `clauseAliases`) | the same | `ViaMemos::indexes` (`FileExportIndex`, its lazily read fields cells) |
| `luaFileBasenameIndexes` | the same | `ViaMemos::lua` |
| `pythonStarExportMemos` | the same | `ViaMemos::python_star` |
| `importPathMemos`, `cppIncludeSearches`, `cobolCopybookIndexes`, `pythonModuleIndexes` (read through `resolveImportPath`) | the same | `ImportMemos` (RES-3) |
| ambient-modules' `MEMO` (`scanned`, `members`, `declarations`, `namespaces`, `manifests`; `declarationIds`, `otherBlocks`, `merged` not reached) | `clearAmbientModuleMemos(context)` | `ViaMemos::ambient` |
| dart-libraries' `memos` (`packageOfDir`, `packages`, `pathDependencies`; the rest not reached) | `clearDartLibraryMemos(context)` | `ViaMemos::dart` |
| `TEST_PATHS` (query-utils, process-wide, a pure function of the path) | never | none: computed each time |
| name-matcher's `PATTERN_MEMO` (the compiled patterns) | never (bounded) | `RECEIVER_PATTERNS`, thread-local, by source and flags (bounded at 4,096) |
| the lookup leaves' indexes (by the array) | with the array | with the list (RES-2) |

`ViaMemos` lives inside the import resolver's memos of the same context object
(`ImportMemos::via`), per session and view. The resolver's `clearCaches` calls all three clears on the
same object in one block, after letting go of every view: so the kernel's go when the reference's do,
by `dropKernelImportMemos` (`clearImportResolverMemos`) for the resolver's own context and by
`releaseKernelViews` for every view, never by the epoch and never process-wide. A run that defers or
fails drops its view's `ViaMemos` (a callback that failed may have left answers computed from
nothing; they are caches, so only time is lost) and the import-path entries it made (the journal,
above). The test's 25 syncs count them (a project with a class expression, check mode,
`debugResolveViaMemoSize`): after the index 2 views hold `ViaMemos` (12 entries), the resolver's own
context and its class-expression-free view; after every sync 1 view (6 entries), the view the sync
resolved the changed file through: never growing, and every answer equal to the reference's.

### Writes and effects

- **The reference object**: neither the function nor any helper writes to it (above). The record's
  write list stays empty; check mode compares the object after each side all the same.
- **`noteModuleConfigFile`**: through `resolveImportPath` (a relative directory's `package.json`
  `main`, read on an import-path memo's miss). The port's own calls return it in the record (only when
  the run answers), the route performs it when on, and check mode compares the files noted, as sets,
  with the reference's (`notedByHost` too, for a helper's own nested calls). The journal makes the
  kernel's run meet the memo as the reference's did (see "Check mode").
- **The memos**: above. No other effect (`rememberNode` is reached by no part of this closure).

### Patterns

By hand, beside their source, each with its reading in a comment (every greedy run is followed by a
unit it cannot hold, so the first reading that succeeds is the one written, or the comment says how
the cuts are tried): `JS_FAMILY_FILE`, `PYTHON_MODULE_FILE`, `EXPORT_DEFAULT_HEAD`,
`DEFAULT_DECLARATION_RE`, `DEFAULT_ARROW_RE`, `DEFAULT_BINDING_RE` (whose `\s*` may give back
units), `/^\s*(?:=>|:)/`, `/\bexport\s+default\b/`, `ESM_DEFAULT_EXPORT_RE`,
`COMMONJS_DEFAULT_EXPORT`, Python's `__all__` statement and its literals, `/^[A-Za-z_]\w*$/`,
`/(?:^|\/)__init__\.py$/`, `/^\w+Kt$/`, `/(?:^|\/)src\/([^/]+)\//`, `kmpBuildTarget`'s ending,
`KMP_JVM_TARGET`, `/android/i` (no `u`: no unit outside ASCII folds to these letters),
`/^(?:call|apply|bind)$/`, `/[\s{}()[\];"'<>$]/` (Nix), the escape of `localReceiverTypePatterns`'
receiver, `/\./g`, `/\\/g`; alias-binding's clause (`/export\s*\{([^}]*)\}\s*(?!\s*from)[;\n]/g`, a
lookahead the translator refuses), its specifier patterns, its member pattern (`exports.x = …`, a
lookahead too) and its object pattern (`/^[ \t]*module\.exports\s*=\s*\{([^{}]*)\}/gm`); ambient
modules' token reader, `DECLARATION_FILE` (`/i`: ASCII folds only without `u`),
`/\b(?:namespace|module)\s+[A-Za-z_$]/`, `/\bdeclare\s+module\s*['"]/`; dart-libraries'
`PUBSPEC_NAME` and `yamlPathDependencies`' five (a key line, its `#` comment, a flow mapping and its
`path:`, a blank line, a child `path:`), `/^[A-Za-z][\w+.-]*:/`; `isTestFile`'s five.

`COMMONJS_DEFAULT_EXPORT` and the object pattern went through the layer in the first round, in its
translated tier; but a pattern with a line anchor under `m` reads a text holding `\r` (every CRLF
file), U+2028 or U+2029 by the backup tier, a backtracking engine with no bound on its steps, which
reads the binding's `\s*;?[ \t]*$` as the reference's own engine does (once per cut of a run of
blanks). Both are by hand now, so their time does not hang on the text's line ends. Through the layer remains only alias-binding's entry
pattern (`/^\s*([A-Za-z_$][\w$]*)\s*(?::\s*([A-Za-z_$][\w$]*)\s*)?$/`, no `m`: translated for every
text, read on one entry of an object at a time).

**Every reader of a whole text is in time proportional to the text**, and its comment says why
(`trailing_line_end` tries the binding's cuts in one pass from the run's end, carrying where the
blanks from each cut end; the clause keeps the next `}` and the answer that there is none, and reads
what follows a `}` once; `all_names` keeps the next `]` and `)`, reads a closing bracket's rest of line
once, and stops a literals' scan where an earlier one up to the same bracket stood; the ambient block's
export aliases are a map; `yamlPathDependencies` reads each line's indent, its blank-or-comment test
and its `path:` once, and a line is walked at most as many times as its indent is long;
`strip_comment` finds the value's last line terminator once). `scanNamespaceBlocks` is in time
proportional to the text and its answer: a nesting n deep writes paths whose lengths add up to n²,
in both engines. The growth rows below measure each.

**Built from a project's data**: only `localReceiverTypePatterns`' (the helper builds them from the
imported value's name, escaped, for its language). The port compiles each with `JsRegex::new` and
matches it only in the translated tier and only on a text that tier reads
(`JsRegex::falls_back_on`, new in the layer: the backup tier has no step budget). One the
translator refuses (a lookahead in most languages' lists, such as TypeScript's dependency-injection
patterns) is passed over exactly where it cannot match: a lookaround only narrows where a match may
be, so the pattern with its lookarounds taken out (`without_lookarounds`; none read so when it holds
a backreference or a quantified lookaround) matches wherever the pattern does; where that translated
pattern finds no match the pattern has none and the loop goes on, as the reference's `continue`, and
otherwise the call defers. Over the 56 projects below, 8 calls of 1,370,599 deferred, every one for
this reason (Python's patterns hold `(?!=)` and `(?![^\n]*,\s*$)`, and a value bound as
`app = Flask(__name__)` makes them, without those, match; flask 3, fastapi 2, obsei, zope.interface
and pydantic 1 each); the reference answered them.

### Unicode and V8

`toLowerCase` (`isTestFile`) folds with the running Node's tables, and is not exact (a deferral) for a
path outside ASCII when the kernel holds none; the literal patterns are compiled for the running V8
(`jsre_try!`: no exact tier, a deferral); the built patterns likewise (`JsRegex::new`). Nothing else
reads Unicode data: every other class is ASCII, and names and paths are compared as the reference
compares them (UTF-16 lengths where it counts: Lua's shared prefix, `reduce` over pub package roots).

### How it was proven

- **Check mode over real projects** (`scripts/resolve-parity.mjs`, one resolution thread; cloned
  shallow): 56 projects of every family the function serves, 1,370,599 calls, 1,370,591 answered by
  the kernel, 8 deferred (the receiver patterns above), 0 gated, 0 differences, 0 gate violations, 0
  failures; 272,431 answered a result (the rest `null`):

| Family | Project @ commit | Calls (all answered but the deferred) | Deferred | A result | Host helper calls |
|---|---|---|---|---|---|
| JS/TS | colinhacks/zod @ 9758cb66 | 47,204 | 0 | 17,697 | 153 |
| JS/TS | excalidraw/excalidraw @ 02fbf77d | 70,795 | 0 | 40,310 | 359 |
| JS/TS | expressjs/express @ 43fca52d | 6,538 | 0 | 975 | 12 |
| JS/TS | jaredpalmer/formik @ 91475adb | 2,843 | 0 | 931 | 12 |
| JS/TS | npm/cli @ 62337349 | 43,905 | 0 | 6,173 | 87 |
| JS/TS | TanStack/query @ 57aa5545 | 96,072 | 0 | 34,130 | 1,872 |
| JS/TS | vitejs/vite @ f6409546 | 38,961 | 0 | 13,446 | 7,343 |
| JS/TS | vuejs/core @ fc6940a2 | 53,552 | 0 | 31,331 | 1,650 |
| Vue | antfu/vitesse @ a8785264 | 541 | 0 | 21 | 0 |
| Vue | element-plus/element-plus @ 02f0f94e | 73,193 | 0 | 18,541 | 220 |
| Vue | vuejs/pinia @ 6a42c76b | 5,522 | 0 | 1,315 | 33 |
| Svelte | huntabyte/shadcn-svelte @ 7da90a37 | 60,836 | 0 | 9,500 | 206 |
| Svelte | skeletonlabs/skeleton @ 61e36f2a | 29,309 | 0 | 14,168 | 1,299 |
| Svelte | sveltejs/realworld @ df796708 | 203 | 0 | 36 | 0 |
| Astro | onwidget/astrowind @ 14e1a691 | 2,051 | 0 | 1,218 | 5 |
| Astro | satnaing/astro-paper @ 217c4e33 | 1,035 | 0 | 497 | 0 |
| Astro | withastro/starlight @ 29c3c9d8 | 8,951 | 0 | 3,051 | 115 |
| Python | fastapi/fastapi @ 91a97072 | 29,746 | 2 | 7,132 | 21,236 |
| Python | LagoLunatic/wwrando @ 99281a37 | 5,198 | 0 | 880 | 4,943 |
| Python | obsei/obsei @ cd3e51cd | 12,678 | 1 | 4,283 | 7,328 |
| Python | pallets/flask @ 49943b5a | 5,200 | 3 | 1,840 | 5,128 |
| Python | psf/requests @ 76dfda3d | 3,097 | 0 | 1,275 | 2,956 |
| Python | pydantic/pydantic @ 84e14d21 | 129,670 | 1 | 38,427 | 96,144 |
| Python | turicas/rows @ ac41be21 | 4,631 | 0 | 1,290 | 5,495 |
| Python | zopefoundation/zope.interface @ c3a31aca | 6,284 | 1 | 1,872 | 4,447 |
| Java | apache/commons-lang @ 30975d57 | 114,843 | 0 | 2,778 | 2,778 |
| Java | google/gson @ b222bd63 | 28,543 | 0 | 3,589 | 3,589 |
| Java | spring-projects/spring-petclinic @ 1a87d298 | 1,973 | 0 | 20 | 20 |
| Kotlin | JakeWharton/timber @ 91ee0460 | 1,209 | 0 | 45 | 45 |
| Kotlin | Kotlin/kotlinx.serialization @ 99172ab9 | 23,433 | 0 | 325 | 325 |
| Kotlin | square/okio @ f0e3f479 | 25,130 | 0 | 625 | 625 |
| Go | gin-gonic/gin @ eb4d4b52 | 9,165 | 0 | 148 | 9,165 |
| Go | go-chi/chi @ 7a71d409 | 3,466 | 0 | 151 | 3,466 |
| Go | spf13/cobra @ adbc8813 | 3,258 | 0 | 58 | 3,258 |
| Rust | BurntSushi/ripgrep @ 3e85c6c1 | 19,446 | 0 | 1,517 | 4,092 |
| Rust | serde-rs/serde @ 0233d417 | 16,970 | 0 | 582 | 4,620 |
| Rust | tokio-rs/axum @ d88cac27 | 17,621 | 0 | 1,610 | 7,025 |
| PHP | bcit-ci/CodeIgniter @ 3658d731 | 4,943 | 0 | 0 | 12 |
| PHP | laravel/framework @ 6e22a171 | 185,434 | 0 | 38 | 0 |
| PHP | PHPMailer/PHPMailer @ ad15bcbb | 2,073 | 0 | 0 | 0 |
| PHP | slimphp/Slim @ a5deedcc | 5,381 | 0 | 0 | 0 |
| Dart | dart-lang/http @ d3063afd | 31,584 | 0 | 771 | 0 |
| Dart | felangel/bloc @ 77b719ce | 15,736 | 0 | 1,273 | 36 |
| Dart | rrousselGit/riverpod @ a16873f9 | 72,424 | 0 | 3,201 | 10 |
| Lua | folke/lazy.nvim @ 306a0552 | 2,114 | 0 | 133 | 0 |
| Lua | nvim-telescope/telescope.nvim @ 1e1bab73 | 3,353 | 0 | 199 | 0 |
| Luau | Sleitnick/Knit @ bb1ecf3d | 61 | 0 | 2 | 2 |
| COBOL | aws-samples/aws-mainframe-modernization-carddemo @ 59cc6c2f | 6,621 | 0 | 285 | 0 |
| COBOL | openmainframeproject/cobol-programming-course @ 780b1c96 | 419 | 0 | 0 | 0 |
| COBOL | zosconnect/sample-cics-api-first @ c756eea2 | 391 | 0 | 16 | 0 |
| Nix | nix-community/disko @ 4c531161 | 1,394 | 0 | 28 | 0 |
| Nix | NixOS/nixos-hardware @ 1a1580fd | 3,920 | 0 | 2,099 | 61 |
| Nix | numtide/flake-utils @ cd489559 | 88 | 0 | 7 | 0 |
| C/C++ | google/leveldb @ 29465588 | 8,112 | 0 | 889 | 0 |
| C/C++ | jqlang/jq @ 2fea8e43 | 6,322 | 0 | 230 | 126 |
| C/C++ | libuv/libuv @ 26f0ed0d | 17,157 | 0 | 1,473 | 38 |

  JS/TS holds barrels and re-export chains (zod, tanstack-query, vite), every kind of default
  export, CommonJS (express, npm/cli), `declare module` blocks and namespaces (excalidraw, vite,
  vuejs/core), object-literal modules, monorepos (tanstack-query, vite, element-plus); Python
  packages re-exporting through `__init__.py`, star imports with and without `__all__`, relative
  imports, src layouts (pydantic, fastapi, obsei); Java and Kotlin static imports, aliases, file
  facades and Kotlin Multiplatform (okio, kotlinx.serialization, timber); Rust crate paths in a
  workspace (ripgrep, axum, serde); Dart parts, libraries and prefixes (riverpod, bloc, http). With
  the resolver workers allowed (every thread counted): excalidraw 70,841, obsei 12,678 (1 deferred),
  shadcn-svelte 60,837, okio 25,131 calls, no difference. On the second round's build, 16 of them again (express, npm/cli, zod,
  excalidraw, vite, vuejs/core, tanstack-query, starlight, shadcn-svelte, flask, pydantic, fastapi,
  obsei, bloc, riverpod, http): 723,852 calls, 7 deferred (receiver patterns), 0 differences.
- **Function against function on data** (`scripts/resolve-via-import-harness.mjs`): a project is
  indexed (route off) recording the references `resolveViaImport` is asked, and its graph, texts,
  import mappings, re-exports and module configuration are read through the resolver's own context
  into a model, which both engines read (the kernel's `DataContext`, the same model as a plain
  object for the reference). The references are those recorded (up to 400 a language), and from each
  file's imports: each import's name, a member the module exports and one it does not, the name
  renamed, the name under another language, an alias of it added to the model, an import dropped from
  it, barrel chains of 1, 8 and 9 links (`REEXPORT_MAX_DEPTH` is 8), and a cycle of two barrels; then
  15% of them again in another order (memo hits). Compared per reference: the answer, the effects and
  the trace of every member asked, in order, and every host helper asked (the helpers' answers come
  from the reference's own calls, wrapped to record them; a helper the kernel asks with other
  arguments is not answered and counts as a difference). 30 projects, 149,028 references, 31,694
  resolved, 40 deferred (the receiver patterns), 0 differences; per language: TypeScript 44,829,
  Python 30,733, Java 13,187, TSX 12,125, Kotlin 9,482, Svelte 8,592, JavaScript 7,253, Go 3,665, PHP
  3,529, Astro 3,350, C++ 3,318, Rust 2,720, Dart 1,906, Vue 1,877, COBOL 612, Nix 549, Lua 539, C
  253, JSX 229, Objective-C 154, Luau 65, Swift 49, Ruby 12. With every text written with CRLF
  (`--crlf`), 16 projects, 68,875 references, 0 differences, 25 deferred.
- **The reference's own tests in check mode**: the 133 test files of the reference's import
  suites (`import-*`, `*default*`, `barrel*`, `ambient*`, `require-*`, `sync-*`, `resolution*`, the
  Python, Go, Rust, PHP, Dart, Lua and JVM import suites…) run with `CODEGRAPH_KERNEL_RESOLVE=check`:
  133 files, 1,612 tests passed; 33,878 calls of the function, 33,512 answered by the kernel and
  compared, 2 deferred (a receiver pattern), 364 run by the reference alone (tests that turn the
  kernel or the route off), 0 differences, 0 gate violations; every one of the thirteen helpers crossed.
- **The test file** (`__tests__/kernel-resolve-via-import.test.ts`, 47 tests, 23.3 s with the
  transform, 18.8 s in the tests, on this machine under load): one project per family shaped like
  the reference's own tests, and a function merged with nested namespaces, indexed in check mode with
  the edges those tests assert (LF and CRLF); the same projects on the harness (LF and CRLF), in both
  path flavours; the route on, off and deferring; every host helper crossed at least once with its
  answer compared; the journal (a relative directory's `package.json` main, and the journal itself);
  the memos' lifetime over 25 syncs (the views holding memos and their entries after the index and
  after each sync, and an entry one view made not found through the other); the win32 branches; each
  hand-written reader against the reference's own function on a small enumeration (11 to 644 ms
  each, with frames, written texts and witnesses since the third round, below); a run that defers
  and what it drops; time bounds. Its five slowest tests: the 25 syncs 4,955 ms (timeout 180 s), the
  harness on the case projects 4,296 ms (300 s), the same with CRLF 1,137 ms (200 s), the reader
  tests of the ambient modules 644 ms and of the export clauses 581 ms (30 s each); every test on the
  default timeout under 400 ms. Loaded harder on an earlier night, the slowest took 6,690 ms against
  its 180 s. The shared cases (`__tests__/fixtures/kernel-resolve/cases.json`,
  `scripts/kernel-resolve-cases.mjs`) hold 22 cases of the function, held by the Rust unit test and
  `kernel-resolve-parity.test.ts`.
- **The hand-written readers, each against the reference's own function**
  (`scripts/resolve-via-import-readers-proof.mjs`; each reader of a text alone is a debug step of the
  kernel, `via_import_steps.rs`, one line where the kernel dispatches its steps; the reference's
  functions that src/ does not export are reached in a second, test-only load of the compiled
  module, with one line appended that hands its own bindings out, and the one inline literal is read
  out of the compiled text, `scripts/resolve-via-import-readers.mjs`). Each reader on: every text of
  up to N tokens of its vocabulary, each gap between two tokens nothing, a blank, a line end or CRLF;
  every text of up to N - 1 tokens after each of its prefixes; the files of 16 projects (express,
  zod, excalidraw, vite, tanstack-query, vuejs/core, npm/cli, starlight, shadcn-svelte, flask,
  pydantic, fastapi, obsei, bloc, riverpod, http) that its first test lets in, as written, with CRLF
  and as nine damaged copies (cut short, a unit removed, a token inserted); and 200,000 random texts.
  1,247,028,747 texts, 0 differences (a reader that is not exact on its input, a path with a lone
  surrogate, defers as the route would, and is counted apart):

  | Reader | Vocabulary | N | Enumerated | Files (texts) | Random |
  |---|---|---|---|---|---|
  | `extractLocalExportAliases` (the clause, member, object and entry patterns) | 18 tokens | 4 | 6,813,090 | 7,115 (78,265) | 200,000 |
  | the default-export heads with `readDefaultExport` | 17 | 5 | 368,908,517 | 1,526 (16,786) | 200,000 |
  | `/\bexport\s+default\b/` | 6 | 6 | 49,852,950 | 9,418 (103,520) | 200,000 |
  | `ESM_DEFAULT_EXPORT_RE` | 7 | 6 | 124,934,523 | 3,826 (42,086) | 200,000 |
  | `COMMONJS_DEFAULT_EXPORT`'s answer | 16 | 5 | 272,696,336 | 986 (10,846) | 200,000 |
  | the `__all__` names (`pythonStarExports`) | 14 | 5 | 140,186,270 | 49 (539) | 200,000 |
  | `scanAmbientModules` (the token reader) | 19 | 4 | 8,451,751 | 71 (781) | 200,000 |
  | `scanNamespaceBlocks`, `declarationFile` false and true | 12 | 5 | 2 × 65,056,332 | 354 (3,894) each | 200,000 each |
  | `PUBSPEC_NAME` | 9 | 5 | 15,548,445 | 104 (1,144) | 200,000 |
  | `yamlPathDependencies(text, 'dep')` | 12 | 5 | 65,056,332 | 104 (1,144) | 200,000 |
  | `isTestFile`, posix and win32 | 14 | 4 | 2 × 2,503,326 | 38,878 paths each | 200,000 each (20,641 not exact) |
  | `normalizeInferredTypeName` | 11 | 5 | 42,187,871 | (none) | 200,000 |
  | `isPythonFromImportModule`, three positions | 7 | 5 | 3 × 4,461,947 | 4,450 (48,950) each | 200,000 each (20,641 not exact) |

  After the prefixes (`export {`, `exports.a =`, `module.exports = {`, `export default ` and with a line end, `module.exports = `, `exports = module.exports = `, `__all__ = [`, `__all__`, `declare module 'm' {` and with `export `, `namespace A`, `declare global {`, `name`, a dependency's key, `src/`, `a/test`, `from a`, `from`), each joined by each gap, N - 1 tokens: 138,335,332 texts more, 0 differences. With a `\r` alone, U+2028 and U+2029 added to the vocabulary of each reader of lines (the gaps hold none of them), one token fewer, and the texts written out for shapes the sizes do not reach (an object body holding `{`, a `from` after a line end, a `\r` alone after a default's binding, an `__all__` literal starting with a digit, two `declare module` blocks the first of which ends after `export`, four pubspec shapes): 84,023,941 texts more, 0 differences. A small enumeration of each (about 20,000 texts a reader and prefix)
  is in the test file.
- **What the checks reach.** A scratch build of the kernel with a counter at the start of each of
  the port's 182 functions (the eight modules, not their tests; the build is a test's tool, not
  committed) ran the Rust tests of resolution, the test file and `kernel-resolve-parity.test.ts` (the
  shared cases). Before the second round's last additions, 7 functions were reached by none:
  `ViaMemos::clear`, `hasEsmDefaultExport`, `pickClosestJvmCandidate`, `kmpJvmTarget`,
  `pickJvmDeclaration`, `kindRank` and `pathDependencies`; `containerMember` was reached only by the
  shared cases added for it. Each now has a check: the shared cases gain a class's members in a
  namespace merged with an imported function (`f.K.sm`, `f.K.im`, a member the class lacks, `f.K`:
  `typeMemberIn` to `containerMember`) and an import mapping that names `default` without being a
  default import (`hasEsmDefaultExport`); the test file gains Kotlin Multiplatform's `expect` class
  with two `actual`s imported from a JVM set, from Java in a plain `main` and from Kotlin, a
  `declare module` block's interface and constant of one name, two Dart packages of one name with the
  pubspec naming one by path, and a Python run that defers (its view's memos dropped, and a test of
  that drop). After them, all 182 are reached (2 by the Rust tests alone: `set_alias` and
  `is_word_or_dot`). An index does not reach `containerMember`: indexed in check mode, `f.K.sm()` and
  `new f.K().im()` from an importer are settled before `resolveViaImport` is asked of them, so only
  data reaches it; likewise `{ default as X }`, which the extractor writes as a default import.
- **What the suite itself holds of the readers** (the third round). The proof script is run by
  hand; the suite is what keeps the readers in place. The review broke the compiled reference's
  readers one piece at a time (54 breaks, each a one-line change of dist/) and found the test file's
  reader block, near 20,000 texts a reader, noticed 19: two tokens of most vocabularies do not reach
  `export { a as b }`, `module.exports = require('m');` or `export default A;` with CRLF. The block
  now reads, for each reader and each argument: the enumeration as before; the same tokens inside
  each of the reader's *frames*, a statement around them (`export {` … `}`, `module.exports =
  require(` … `)`, `__all__ = [` … `]`, `declare module 'm' {` … `}`, `dependencies:\n  dep:` …
  `\n    path: ../x`, `src/` … `.ts`, …), which costs nothing in count and reaches two tokens inside
  the statement; texts written for each reader's alternatives (every alternative of the default
  declaration and arrow patterns, every `__all__` form, every test-path word of `isTestFile` in nine
  places, …); and the *witnesses*, the shortest text on which a break of the review or a planted
  fault of this port shows. A difference between the port and the reference on any of them is a
  finding (there was none). The 54 breaks, run against the test file's reader block in vitest in a
  scratch copy (dist/, scripts/ and __tests__/ copied, the suite's dist setup a no-op so the break
  stays): all 54 noticed, each by its reader's test. A break of dist/ reaches only what reads dist/
  (the reader block and the harness); the tests that index in check mode read src/, and for those the
  planted faults of the port are the measure. Rebuilt on the third round's base, each of the 39
  faults of the second round that is not equivalent is refused by the test file (or, for the two in
  what only the shared cases reach, by `kernel-resolve-parity.test.ts`), none by the proof script
  alone:

  | # | Fault | Refused by |
  |---|---|---|
  | 6 | a namespace member taken from the outermost block around a node | a function merged with nested namespaces, members read through the import (inner…; every case project: answers, effects and every member and helper asked, referenc… |
  | 8 | one ImportMemos for a session, shared by a view and its base | synced 25 times: the kernel's memos of the views the resolver dropped go with th… |
  | 21 | JS_FAMILY_FILE without `[cm]?` (a .mjs file is not of the family) | default exports: a declaration, a binding, an object, anonymous, CommonJS (defau…; the default-export and Python cases written with CRLF, indexed in check mode; every case project: answers, effects and every member and helper asked, referenc…; the same with every text written with CRLF, as a Windows checkout holds it |
  | 22 | EXPORT_DEFAULT_HEAD's `\s+` after `default` read as `\s*` | reader test `viaDefaultHeads` |
  | 23 | DEFAULT_DECLARATION_RE: the `\b` after `function` dropped | reader test `viaDefaultHeads` |
  | 24 | DEFAULT_ARROW_RE: `async` taken with no white space after it | reader test `viaDefaultHeads` |
  | 25 | DEFAULT_BINDING_RE's `\r?\n` read as any line end (a `\r` alone ends the line) | reader test `viaDefaultHeads` |
  | 26 | readDefaultExport's `/^\s*(?:=>\|:)/` without `:` | reader test `viaDefaultHeads` |
  | 27 | `/\bexport\s+default\b/`: the `\b` before `export` dropped | reader test `viaSaysExportDefault` |
  | 28 | ESM_DEFAULT_EXPORT_RE: a line start only after `\n` (U+2028, U+2029 and `\r` missed) | reader test `viaEsmDefaultExport` |
  | 29 | COMMONJS_DEFAULT_EXPORT: the binding's `\s*` never gives back (only the whole run is tried) | reader test `viaCommonJsDefault` |
  | 30 | alias-binding's member pattern: the `(?!extends\b)` lookahead dropped | reader test `viaExportAliases` |
  | 31 | alias-binding's object pattern: `[^{}]*` read as `[^}]*` | reader test `viaExportAliases` |
  | 32 | alias-binding's clause: the lookahead's cut at the first line end of the run, not the last | equivalent: the cut only moves the match's end within the white space after `}`, where no later `export` can start (58 plants the lookahead's own slip) |
  | 33 | alias-binding's `/^type\s/`: `type` followed by anything skipped | reader test `viaExportAliases` |
  | 34 | the `__all__` statement: `:[^=\n]*=` reads across a line end | reader test `viaAllNames` |
  | 35 | the `__all__` literals: a name may start with a digit | reader test `viaAllNames` |
  | 36 | the tokenizer: a string leaves the regex-allowed state as it was | reader test `viaAmbientModules`; reader test `viaNamespaceBlocks(false)`; reader test `viaNamespaceBlocks(true)` |
  | 37 | scanAmbientModules: the export state not reset when a block closes | reader test `viaAmbientModules` |
  | 38 | scanNamespaceBlocks: `afterDot` not reset at a `{` | reader test `viaNamespaceBlocks(false)` |
  | 39 | `/\b(?:namespace\|module)\s+…/` and `/\bdeclare\s+module…/`: the `\b` dropped | equivalent: both prefilters only let a text on to a token scan that reads the same words with or without the `\b` (59 plants a slip in the same reader) |
  | 40 | DECLARATION_FILE without its `i` flag | a repository's own `declare module` (ambient-module-imports); every case project: answers, effects and every member and helper asked, referenc… |
  | 41 | PUBSPEC_NAME: a line start only after `\n` | reader test `viaPubspecName` |
  | 42 | yamlPathDependencies' comment strip: the `^#` alternative dropped | reader test `viaYamlPathDependencies(dep)` |
  | 43 | yamlPathDependencies' flow mapping: `path` only after `,`, not after `{` | reader test `viaYamlPathDependencies(dep)` |
  | 44 | yamlPathDependencies' key line: the closing quote `\2` not checked | reader test `viaYamlPathDependencies(dep)` |
  | 45 | yamlPathDependencies: a comment line not skipped | reader test `viaYamlPathDependencies(dep)` |
  | 46 | isTestFile: `[._-]` before `test.` not required | reader test `viaIsTestFile(posix)`; reader test `viaIsTestFile(win32)` |
  | 47 | normalizeInferredTypeName: `*` kept | reader test `viaNormalizeInferredTypeName` |
  | 48 | isPythonFromImportModule's `/^\s+import\b/`: the `\b` dropped | reader test `viaIsPythonFromImportModule([1,0,"a"])`; reader test `viaIsPythonFromImportModule([2,0,"a"])` |
  | 49 | member pattern's binding: `$` read as a line end only at `\n` (a `\r` or U+2028 missed) | the default-export and Python cases written with CRLF, indexed in check mode; the same with every text written with CRLF, as a Windows checkout holds it; reader test `viaExportAliases`; reader test `viaCommonJsDefault` |
  | 50 | containerMember answers nothing (a class's member in a namespace merged with an imported function) | shared case "a class's static member in a namespace merged with an …"; shared case "the same class, an instance member" |
  | 51 | ViaMemos::clear keeps the exported-symbol memo (a run that defers leaves its entries) | a run that defers drops its view's memos (memo_rollback, ViaMemos::clear) |
  | 52 | hasEsmDefaultExport answers no when no component is the default | shared case "`default` named, not a default import: the module's ow…" |
  | 53 | pickClosestJvmCandidate: an `expect` not preferred on a tie | Kotlin Multiplatform: an expect class and two actuals, imported from a JVM set, …; every case project: answers, effects and every member and helper asked, referenc… |
  | 54 | kmpJvmTarget without `jvm` | Kotlin Multiplatform: an expect class and two actuals, imported from a JVM set, …; every case project: answers, effects and every member and helper asked, referenc… |
  | 55 | pickJvmDeclaration: the actuals of the importer's own set not preferred | Kotlin Multiplatform: an expect class and two actuals, imported from a JVM set, …; every case project: answers, effects and every member and helper asked, referenc… |
  | 56 | kindRank: a type and a value ranked the same for a type position | a repository's `declare module` with an interface and a constant of one name (ki…; every case project: answers, effects and every member and helper asked, referenc… |
  | 57 | pathDependencies reads no pubspec | Dart: two packages of one name, the one the pubspec names by path (pathDependenc…; every case project: answers, effects and every member and helper asked, referenc… |
  | 58 | alias-binding's clause: the lookahead `(?!\s*from)` read as `(?!from)` (a `from` after a line end no longer refuses the cut) | reader test `viaExportAliases` |
  | 59 | `/\bdeclare\s+module\s*['"]/` without the double quote (a declaration file written `declare module "x"` is not scanned) | a repository's own `declare module` (ambient-module-imports); every case project: answers, effects and every member and helper asked, referenc… |

  The reader block now costs 3.9 s for its 19 tests (the slowest 644 ms, each with a limit of 30 s),
  where it cost under a second; the test file 47 tests, 23.3 s with the transform.

  The fourth round added five breaks the third did not notice, and the test file notices each: a
  name with a dollar sign in an export clause (`export { $a, b$ };`) and in an exported member
  (`exports.$a = b`), `export{ a };` with no blank before its brace (now also a frame, as is
  `exports.$a =`), a pubspec path with a comment glued to it (`path: ../x#c`, read `../x`), all by
  their reader's test; and a line `export default Helper` inside a template literal before the file's
  own `export default function Main()`, which no reader test reaches because the loop around the
  default-head reader is the reference's own: a case of the default-export project (`src/tpl.ts`, the
  answer Main), noticed by the harness on data in both line ends.
- **Both path flavours.** The data entry reads a bare `path.x` as the platform's, as the reference
  does (on Windows, `path.win32`). Every case project of the test file runs on data in both flavours,
  and so does the harness by default (`--flavour both`): the platform's own, then the other
  platform's, emulated as the import-path harness does it (the compiled reference loaded afresh with
  `require('path')` answering that flavour, `process.cwd()` and the drive directories answering for
  that platform, the model's root and alias maps written as it writes them, the kernel told
  `windows`). The PHP include branch and `isTestFile` (through the ambient modules) read bare `path`;
  `isTestFile` is also held to the reference's own function in both flavours on its enumeration, the
  projects' paths and random paths, and the test loads the compiled reference on `path.win32` for PHP
  includes from a project rooted at `C:\work\proj`. On 19 projects of every family (the harness, both flavours): 92,922 references in each, 18,236 resolved, 18 deferred (the receiver patterns), 0 differences in either. What only a Windows run can
  still show: Node's `path` as Windows' own Node runs it (here `path.win32` runs on macOS),
  `process.cwd()` and drive-relative directories as Windows answers them, a checkout git wrote with
  CRLF (the harness and the test write CRLF themselves), a file system that answers in any case, and
  the kernel built and run as a Windows binary.
- **Planted faults**, one at a time in a copy, each built into a binary of its own and run through
  the Rust tests of the modules and the test file; 3 to 16 also through the harness (zod, flask,
  cobra, petclinic, Slim) and check mode (zod, flask, timber), and those these passed again in check
  mode on two projects of their family (axum and ripgrep, gin and chi, excalidraw, vite, vuejs/core,
  tanstack-query, flask and fastapi). Seven passed that first round, and the test file gained a shape
  for each (a head in JSX text, a namespace inside a namespace, a class expression under its own
  name, a crate path to nothing, two packages ending alike, the journal itself, an examples folder):

  | # | Fault | Refused by |
  |---|---|---|
  | 1 | the re-export chase stops one link short (`depth >= REEXPORT_MAX_DEPTH`) | the test file: the harness on the case projects (the chain of 8 links), the same with CRLF, the 16,000-name barrel's count |
  | 2 | the chase goes one link long | the test file: the harness on the case projects (the chain of 9 links) and with CRLF |
  | 3 | a cycle not stopped (a visited file never recorded) | the test file's harness; the harness on zod, flask, cobra, petclinic and Slim |
  | 4 | a default export read from the last head that names a node, not the first | the test file (a head in JSX text before the file's own `export default`: the reference takes the first) |
  | 5 | `__all__` ignored by a star import | the test file (the Python case and its harness) |
  | 6 | a namespace member looked up in the outermost block around a node, not the innermost | in the first round nothing; since the second, the test file: a function merged with nested namespaces (`f.inner.g` against `f.g`), indexed in check mode and on data (round 2's fault 6, below) |
  | 7 | an alias's two names swapped (`export { a as b }`) | the Rust unit test of the clause reader; the harness and check mode on zod |
  | 8 | one `ImportMemos` for a session, shared by a view and its base | in the first round nothing (the lookups an import reads a module's exports by are whole in a view, so no data reaches it); since the second, the test of the memos' lifetime: the views holding memos and their entries after the index, and an entry one view made not found through the other (`debugResolveViaMemoKeys`) (round 2's fault 8, below) |
  | 9 | a view's memos kept after the view is released | the test file's 25 syncs |
  | 10 | a host helper's `null` read as an answer (`rustPathTarget`) | check mode on axum and ripgrep |
  | 11 | a Kotlin facade's file name keeps its `Kt` | the test file (the JVM case, its harness, and the helper tally: `isKotlinExtensionInScope` no longer crossed) |
  | 12 | a Go package matched by its folder's last segment | the test file (two packages in `x/util` and `y/util`) |
  | 13 | the run's `noteModuleConfigFile` never handed to the context | the test file (the relative directory import's check) |
  | 14 | check mode's journal not putting the reference's entries back when the kernel defers | the test file (the journal itself) |
  | 15 | a namespace re-export continued from the wrong side of the dot | the harness and check mode on zod |
  | 16 | `isTestFile` without the non-production folders | the Rust unit test of `isTestFile`; the test file (a declaration in an `examples` folder) |

  The unit tests of the modules (the Rust tests, run on each fault's source) refused 7 and 16; the
  other faults are in code the unit tests read only through the cases.

  The second round planted 41 faults, faults 6 and 8 again, at least one in each hand-written
  reader, and one in each function the reach count (below) found no check reaching, each built
  into a binary of its own and run through the test file and the parity test file (the shared
  cases; the test file's reader checks hold every reader to the reference's own function on a small
  enumeration and on texts written for it), and, where those let it pass, that reader's full proof.
  39 are refused; two are equivalent faults (no input tells them apart from the port), each
  replaced by one in the same reader that is refused (58, 59):

  | # | Fault | Refused by |
  |---|---|---|
  | 6 | a namespace member taken from the outermost block around a node | a function merged with nested namespaces, members read through the import (innermostBlock); every case project: answers, effects and every member and helper asked, references as aske… |
  | 8 | one ImportMemos for a session, shared by a view and its base | synced 25 times: the kernel's memos of the views the resolver dropped go with them, never … |
  | 21 | JS_FAMILY_FILE without `[cm]?` (a .mjs file is not of the family) | default exports: a declaration, a binding, an object, anonymous, CommonJS (default-export-…; the default-export and Python cases written with CRLF, indexed in check mode; every case project: answers, effects and every member and helper asked, references as aske…; the same with every text written with CRLF, as a Windows checkout holds it |
  | 22 | EXPORT_DEFAULT_HEAD's `\s+` after `default` read as `\s*` | the test file's reader check of `viaDefaultHeads` (its enumeration and written texts) |
  | 23 | DEFAULT_DECLARATION_RE: the `\b` after `function` dropped | the test file's reader check of `viaDefaultHeads` (its enumeration and written texts) |
  | 24 | DEFAULT_ARROW_RE: `async` taken with no white space after it | the test file's reader check of `viaDefaultHeads` (its enumeration and written texts) |
  | 25 | DEFAULT_BINDING_RE's `\r?\n` read as any line end (a `\r` alone ends the line) | the test file's reader check of `viaDefaultHeads` (its enumeration and written texts) |
  | 26 | readDefaultExport's `/^\s*(?:=>\|:)/` without `:` | the full proof of `viaDefaultHeads` (144 differences; the test file's enumeration is too small for it) |
  | 27 | `/\bexport\s+default\b/`: the `\b` before `export` dropped | the test file's reader check of `viaSaysExportDefault` (its enumeration and written texts) |
  | 28 | ESM_DEFAULT_EXPORT_RE: a line start only after `\n` (U+2028, U+2029 and `\r` missed) | the test file's reader check of `viaEsmDefaultExport` (its enumeration and written texts) |
  | 29 | COMMONJS_DEFAULT_EXPORT: the binding's `\s*` never gives back (only the whole run is tried) | the test file's reader check of `viaCommonJsDefault` (its enumeration and written texts) |
  | 30 | alias-binding's member pattern: the `(?!extends\b)` lookahead dropped | the test file's reader check of `viaExportAliases` (its enumeration and written texts) |
  | 31 | alias-binding's object pattern: `[^{}]*` read as `[^}]*` | the test file's reader check of `viaExportAliases` (its enumeration and written texts) |
  | 32 | alias-binding's clause: the lookahead's cut at the first line end of the run, not the last | nothing, and nothing can: the cut only moves the match's end within the white space after `}`, where no later `export` can start (an equivalent fault; 58 plants the lookahead's own slip) |
  | 33 | alias-binding's `/^type\s/`: `type` followed by anything skipped | the full proof of `viaExportAliases` (32 differences; the test file's enumeration is too small for it) |
  | 34 | the `__all__` statement: `:[^=\n]*=` reads across a line end | the full proof of `viaAllNames` (1 difference; the test file's enumeration is too small for it) |
  | 35 | the `__all__` literals: a name may start with a digit | the test file's reader check of `viaAllNames` (its enumeration and written texts) |
  | 36 | the tokenizer: a string leaves the regex-allowed state as it was | the full proof of `viaAmbientModules` (12 differences; the test file's enumeration is too small for it) |
  | 37 | scanAmbientModules: the export state not reset when a block closes | the test file's reader check of `viaAmbientModules` (its enumeration and written texts) |
  | 38 | scanNamespaceBlocks: `afterDot` not reset at a `{` | the full proof of `viaNamespaceBlocks` (1 difference; the test file's enumeration is too small for it) |
  | 39 | `/\b(?:namespace\|module)\s+…/` and `/\bdeclare\s+module…/`: the `\b` dropped | nothing, and nothing can: both tests only let a text on to a token scan that reads the same words with or without the `\b` (an equivalent fault; 59 plants a slip in the same reader that changes what is scanned) |
  | 40 | DECLARATION_FILE without its `i` flag | a repository's own `declare module` (ambient-module-imports); every case project: answers, effects and every member and helper asked, references as aske… |
  | 41 | PUBSPEC_NAME: a line start only after `\n` | the full proof of `viaPubspecName` (12 differences; the test file's enumeration is too small for it) |
  | 42 | yamlPathDependencies' comment strip: the `^#` alternative dropped | the test file's reader check of `viaYamlPathDependencies` (its enumeration and written texts) |
  | 43 | yamlPathDependencies' flow mapping: `path` only after `,`, not after `{` | the test file's reader check of `viaYamlPathDependencies` (its enumeration and written texts) |
  | 44 | yamlPathDependencies' key line: the closing quote `\2` not checked | the test file's reader check of `viaYamlPathDependencies` (its enumeration and written texts) |
  | 45 | yamlPathDependencies: a comment line not skipped | the test file's reader check of `viaYamlPathDependencies` (its enumeration and written texts) |
  | 46 | isTestFile: `[._-]` before `test.` not required | the full proof of `viaIsTestFile` (3 differences; the test file's enumeration is too small for it) |
  | 47 | normalizeInferredTypeName: `*` kept | the test file's reader check of `viaNormalizeInferredTypeName` (its enumeration and written texts) |
  | 48 | isPythonFromImportModule's `/^\s+import\b/`: the `\b` dropped | the test file's reader check of `viaIsPythonFromImportModule` (its enumeration and written texts) |
  | 49 | member pattern's binding: `$` read as a line end only at `\n` (a `\r` or U+2028 missed) | the default-export and Python cases written with CRLF, indexed in check mode; the same with every text written with CRLF, as a Windows checkout holds it |
  | 50 | containerMember answers nothing (a class's member in a namespace merged with an imported function) | the shared case "a class's static member in a namespace merged with an imported f…"; the shared case "the same class, an instance member" |
  | 51 | ViaMemos::clear keeps the exported-symbol memo (a run that defers leaves its entries) | a run that defers drops its view's memos (memo_rollback, ViaMemos::clear) |
  | 52 | hasEsmDefaultExport answers no when no component is the default | the shared case "`default` named, not a default import: the module's own `export …" |
  | 53 | pickClosestJvmCandidate: an `expect` not preferred on a tie | Kotlin Multiplatform: an expect class and two actuals, imported from a JVM set, from Java …; every case project: answers, effects and every member and helper asked, references as aske… |
  | 54 | kmpJvmTarget without `jvm` | Kotlin Multiplatform: an expect class and two actuals, imported from a JVM set, from Java …; every case project: answers, effects and every member and helper asked, references as aske… |
  | 55 | pickJvmDeclaration: the actuals of the importer's own set not preferred | Kotlin Multiplatform: an expect class and two actuals, imported from a JVM set, from Java …; every case project: answers, effects and every member and helper asked, references as aske… |
  | 56 | kindRank: a type and a value ranked the same for a type position | a repository's `declare module` with an interface and a constant of one name (kindRank); every case project: answers, effects and every member and helper asked, references as aske… |
  | 57 | pathDependencies reads no pubspec | Dart: two packages of one name, the one the pubspec names by path (pathDependencies); every case project: answers, effects and every member and helper asked, references as aske… |
  | 58 | alias-binding's clause: the lookahead `(?!\s*from)` read as `(?!from)` (a `from` after a line end no longer refuses the cut) | the test file's reader check of `viaExportAliases` (its enumeration and written texts) |
  | 59 | `/\bdeclare\s+module\s*['"]/` without the double quote (a declaration file written `declare module "x"` is not scanned) | a repository's own `declare module` (ambient-module-imports); every case project: answers, effects and every member and helper asked, references as aske… |

- **Growth** (`scripts/resolve-via-import-growth.mjs`: the reference on a plain context over a
  model, the port on `DataContext`, a fresh context per run; ms, the fastest of five interleaved runs;
  a one-core sweep beside other jobs, NOT under the heavy lock, which the platform runs held: read the
  ratios, not the times; linear is 16 between the first size and the last, 4 for `refs`):

  | Shape | Sizes | Reference | Port | Ratio, reference / port |
  |---|---|---|---|---|
  | a barrel behind 1 `export *` | 1,000 / 4,000 / 16,000 names and references | 3.3 / 7.5 / 40.9 | 2.0 / 7.4 / 34.5 | 12.5 / 17.7 |
  | behind 4 | the same | 3.3 / 16.9 / 74.7 | 3.0 / 12.3 / 52.7 | 22.4 / 17.6 |
  | behind 8 (`REEXPORT_MAX_DEPTH`) | the same | 5.4 / 28.8 / 123.9 | 4.5 / 18.5 / 79.5 | 23.0 / 17.7 |
  | behind 1 barrel of named re-exports (one line a name) | the same | 5.0 / 62.4 / 815.6 | 3.0 / 23.4 / 251.8 | 163.9 / 82.6 |
  | behind 4 | the same | 16.7 / 229.5 / 3,551.3 | 8.6 / 78.2 / 959.6 | 212.3 / 111.8 |
  | behind 8 | the same | 42.3 / 471.4 / 8,467.5 | 21.0 / 165.3 / 2,695.2 | 200.3 / 128.6 |
  | one file, references through its imports | 25,000 / 50,000 / 100,000 | 31.7 / 65.9 / 187.8 | 23.8 / 48.3 / 101.7 | 5.9 / 4.3 |
  | a project, each file importing 16 others | 1,000 / 4,000 / 16,000 files | 68.0 / 221.3 / 994.3 | 52.3 / 235.5 / 1,094.7 | 14.6 / 20.9 |

  **The reference is not linear in a barrel of named re-exports**: `findExportedSymbolWalk` reads
  every re-export of a barrel for each name asked (`for (const rex of reExports) if (rex.kind ===
  'named' && rex.exportedName === targetName)`), so N names through a barrel of N lines cost N², at
  every link of the chain. The port reads them the same way and is quadratic there too. Not fixed
  here. Every other shape is linear in both.
- **Growth of the readers of a whole text** (`scripts/resolve-via-import-readers-growth.mjs`): each
  reader on its worst shapes, the port alone inside the kernel (`debugResolveStep('time:…')`, no
  crossing) at 0.3, 1.2 and 3.9 million units (linear: x13), the reference's own function at 10,000,
  40,000 and 160,000 (linear: x16; a size skipped once the last took over 3 s); the fastest of three,
  a one-core sweep under load (logs: the round-2 growth run):

  | Shape | Port, 0.3 / 1.2 / 3.9 M units (ms) | Ratio | Reference, 10 / 40 / 160 k units (ms) | Ratio |
  |---|---|---|---|---|
  | member: blanks after a binding | 1.61 / 6.49 / 21.23 | x13.1 | 252.56 / 4007.36 / skipped | x- |
  | member: blanks ; blanks after a binding | 1.61 / 6.45 / 23.17 | x14.4 | 191.65 / 3799.45 / skipped | x- |
  | member: bindings each with 1,000 blanks | 1.63 / 6.98 / 25.92 | x15.9 | 22.45 / 92.79 / 399.94 | x17.8 |
  | commonjs: blanks after the binding | 0.75 / 3.02 / 10.23 | x13.6 | 275.84 / 3969.35 / skipped | x- |
  | commonjs: lines each with 1,000 blanks | 0.76 / 2.86 / 10.15 | x13.3 | 21.05 / 95.58 / 392.79 | x18.7 |
  | commonjs: require( never closed | 0.66 / 2.71 / 8.64 | x13.0 | 0.07 / 0.27 / 1.48 | x22.2 |
  | clause: export { never closed | 1.41 / 5.72 / 18.95 | x13.4 | 4.19 / 61.38 / 1326.59 | x316.5 |
  | clause: many export { before one } from | 1.43 / 5.69 / 21.57 | x15.1 | 4.11 / 75.95 / 1324.49 | x322.5 |
  | clause: export { } then white space, many | 2.07 / 7.76 / 27.40 | x13.2 | 2.61 / 10.80 / 38.31 | x14.7 |
  | object: module.exports = { never closed | 1.54 / 6.15 / 22.66 | x14.7 | 0.05 / 0.20 / 0.82 | x16.3 |
  | heads: export default a, 2,000 blanks | 1.71 / 6.85 / 22.99 | x13.4 | 15.24 / 79.33 / 346.70 | x22.7 |
  | heads: export default ( never closed | 14.90 / 67.48 / 220.21 | x14.8 | 5.07 / 13.45 / 59.30 | x11.7 |
  | heads: export default, short | 9.48 / 42.52 / 144.59 | x15.3 | 1.00 / 2.60 / 10.08 | x10.1 |
  | says: export export … | 0.92 / 3.73 / 12.99 | x14.2 | 0.01 / 0.05 / 0.20 | x15.7 |
  | esm: export and line ends | 0.39 / 1.55 / 5.59 | x14.4 | 0.03 / 0.10 / 0.38 | x14.7 |
  | __all__ = [ never closed | 0.68 / 2.65 / 10.56 | x15.6 | 0.51 / 1.04 / 1.65 | x3.2 |
  | __all__ = [ lines sharing one ] | 2.34 / 13.21 / 34.80 | x14.9 | 19.25 / 303.44 / 4695.67 | x244.0 |
  | __all__ lines | 2.04 / 8.63 / 38.33 | x18.8 | 0.35 / 1.41 / 3.18 | x9.1 |
  | declare module 'x' { never closed | 2.08 / 8.37 / 26.90 | x12.9 | 0.78 / 2.30 / 1.80 | x2.3 |
  | tokenizer: unclosed template | 0.50 / 1.50 / 5.05 | x10.1 | 0.33 / 0.20 / 0.78 | x2.3 |
  | tokenizer: unclosed strings | 1.51 / 6.01 / 18.85 | x12.5 | 0.40 / 1.61 / 1.50 | x3.7 |
  | tokenizer: unclosed block comment | 0.16 / 0.61 / 2.29 | x14.2 | 0.37 / 1.46 / 0.68 | x1.8 |
  | namespace headers with no brace | 4.85 / 22.19 / 68.93 | x14.2 | 0.87 / 2.47 / 2.24 | x2.6 |
  | namespace blocks, many | 15.63 / 68.35 / 226.77 | x14.5 | 1.08 / 1.65 / 5.46 | x5.1 |
  | pubspec: 100,000 keys, no name | 0.22 / 0.89 / 3.13 | x14.0 | 0.01 / 0.03 / 0.06 | x7.8 |
  | pubspec: keys and a dependency | 0.49 / 2.00 / 8.64 | x17.7 | 0.11 / 0.43 / 1.44 | x13.2 |
  | pubspec: a staircase of the key | 1.22 / 4.57 / 15.83 | x13.0 | 3.42 / 31.94 / 172.99 | x50.6 |
  | pubspec: # comments after blanks | 0.24 / 0.97 / 3.47 | x14.4 | 0.11 / 0.44 / 1.76 | x15.9 |

  The port is linear on every shape (x10.1 to x18.8). The reference is not on six: the two blank
  runs after a binding (4 s at 40,000 units, where the port reads 3.9 million in 21 ms), the two
  clause shapes (x316, x322), `__all__` statements sharing one bracket (x244) and the staircase of
  pubspec keys (x51); the heads' window shape grows a little past linear in the reference (x22.7).
- **Speed** (reported, not a gate; `scripts/resolve-via-import-speed.mjs`, the same one-core sweep):
  every reference `resolveViaImport` was asked during an index, asked again of the resolver's own
  context with its caches cleared each round, medians of five interleaved: excalidraw, 70,795
  references, route off 1,772.7 ms, on 2,140.2 ms (+21%); pydantic, 129,670 references, off 1,750.1
  ms, on 2,263.7 ms (+29%; 0.74 host helper calls a reference). A whole index, one resolution thread,
  medians of three: excalidraw off 11,993 ms, on 13,261 ms; pydantic off 18,171 ms, on 19,125 ms (each
  round's times spread over 2 to 4 seconds on the shared machine). The crossing per call (the run, and
  the helpers' callbacks) costs more than the port saves while the reference's caches answer most of
  the members; it is the interim price, which the per-reference pipeline's port removes.

### What the name-matching packages will replace

Each host helper above, by the Rust function of the same name, called directly with the same
arguments (a node as the kernel's `Node`, a result as `Resolved`); the helper's line in `HELPERS`, its
registration in import-resolver.ts and its branch in `JsContext::helper` then go. `retargetSelfOverload`
and `resolveMethodOnType` are the widest (every JVM import that resolves, every instance member of an
imported value). Until then a reference that reaches a helper pays one crossing back per helper call,
counted per thread (`kernelHelperCounts`).

### Open

- A barrel of named re-exports costs N² in both engines (`findExportedSymbolWalk` reads every
  re-export of the barrel for each name asked); an index by exported name would make it linear and
  must keep the order in which the reference meets them.
- **The reference's own slow shapes** (the port is linear on each; the reference is unchanged, as it
  is the definition): alias-binding's member pattern and `COMMONJS_DEFAULT_EXPORT` on a binding
  followed by a run of blanks and then anything but a line end (V8 tries `;?[ \t]*$` once per cut of
  the run: a whole index of a two-file project with 50,000 and 100,000 blanks took 13.1 and 50.5 s
  with the route off; with it on, 0.52, 0.26 and 0.35 s at 50,000, 100,000 and 200,000 blanks, and
  0.53 s at a million);
  alias-binding's clause on an `export {` never closed and on many `export {` before one `}` (each
  reads to the next `}`: x316 and x322 for 16 times the text); `pythonStarExports` on `__all__`
  statements sharing one closing bracket (each reads to it, its line and the literals between:
  x244); `yamlPathDependencies` on a staircase of the key (every walk reads each line again: x51,
  the text to the power 1.5); `readDefaultExport` reads the binding's cuts one by one in its 2,048-unit
  window (bounded per head). The figures: the readers' growth below.
- Thirteen host helpers cross back per call; Python (0.7 to 1 a reference), Go (1) and Rust (0.4)
  pay most. They go when the name matcher is ported.

## Dart's local scopes

`src/resolution/dart-local-scope.ts` reads a Dart file's text into the names its functions,
closures and blocks bind (parameters, `for` and `catch` variables, locals, pattern variables, local
functions), each with the span it is bound in, and answers two questions with them:
`gateDartLocal(resolved, ref, context)` (the resolver's result gate drops a receiver-less Dart call,
or a function passed by name, whose name a parameter or local around it binds) and
`isDartLocallyBound(filePath, name, at, context)` (the name matcher asks whether a name is bound at
an offset). It is ported whole in `resolve/dart_local_scope.rs`, as a leaf: nothing is routed, no
file under `src/` changed, and nothing of the port holds a context or a memo.

| Reference | Port | Answer |
|---|---|---|
| `readScopes(source)` (with `blankDartLiterals`, `blankTypeArguments`, `typeArgumentsEnd`, `matchBrackets` and the bracket lookups, `bindParameters`, `isCallArguments`, `isConstructorHead`, `endOfConstructor`, `parameterNames`, `splitParameters`, `forHeadNames`, `patternBinders`, `bindLocals`, `isDeclarationType`, `isTypeBody` with `TYPE_BODY_HEAD`, `enclosingBlock`, `blockEnd`, `endOfStatement`, `tokenBefore`, `skipSpace`, the keyword tables) | `dart_local_scope::read_scopes(&units)` | `Option<DartFileScopes>`: `line_starts`, and `names` in the `Map`'s insertion order, each a `BoundName` with its `scopes` (`Scope { start, end, fn_ }`) in the order bound; `None` is "not exact" |
| `isDartLocallyBound`, once the scopes are read | `is_dart_locally_bound(&scopes, name, at)` | `bool`; `at` any `f64` |
| `gateDartLocal`, for a `resolved` that is not null | `gate_keeps(Some(&scopes), Some(&lines), &GateRef { language, kind, name, line, column })` | `true`: the result is kept; `false`: the reference's `null`. `scopes` `None` is a file with no text, `lines` `None` lines that are absent |
| `getFileLines?.(f) ?? readFile(f)?.split('\n')` | `DartLines::split_crlf(text)` (the resolver's `getFileLines`, `split(/\r?\n/)`), `DartLines::split_lf(text)` (no `getFileLines`), `DartLines::from_lines(&lines)` | the lines, with what the gate asks of each line kept once asked |
| `nameColumn(line, name, column)` | `name_column(&line, name, column)` | `f64` |
| `blankDartLiterals`, `blankTypeArguments` | `blank_dart_literals`, `blank_type_arguments` | the text, units for units |
| `TYPE_BODY_HEAD.test(head)` | `type_body_head(&head)` | `bool` |

Every offset, length and column is a UTF-16 unit, the text crosses as units (a lone surrogate as it
is), and every name the reader binds is ASCII (a `[\w$]` run), so names are Rust strings; a name
asked that is not ASCII is bound nowhere, as in the reference.

### The patterns

All 31 (`node scripts/jsre-inventory.mjs --list | grep dart-local-scope`: 25 translated, 6 in tier
2 for a lookbehind or a lookahead) are written by hand beside their JavaScript source, none through
the regex layer. Six have no tier-1 form; three run over the whole file and two once per brace or
parameter list; and the type patterns' `\s*\??\s+` is quadratic in V8 on a blank run (it tries
every split of the run), which a hand reading reads once. So nothing here depends on the V8 version
or waits on the layer's gate. Each function's comment says why its reading is the specification's;
the argument is the same throughout:

- **A greedy run is followed by a unit it cannot hold** (a name by a blank, `=`, `;`, a bracket; a
  blank run by a name, `?`, `=`, a bracket; an annotation's `[\w$.]` run by a blank or `(`), so a run
  given back leaves a unit of the run where the next item is wanted, and only the whole run can be
  followed. This makes `/(?<![\w$.])([A-Za-z_$][\w$]*)(?=\s*(?:=(?![=>])|;))/g`, the destructuring
  and initializer patterns, `parameterNames`' `/([A-Za-z_$][\w$]*)$/` (the leftmost start from which
  a name reaches the end: the trailing run's first unit that is no digit), the annotation `replace`
  and `forHeadNames`' three patterns deterministic.
- **The anchored declared-type pattern** (`/^(?:(?:final|var|const)\s+(?:[\w$.]+\s*\??\s+)?|[\w$.]+\s*\??\s+)([A-Za-z_$][\w$]*)$/`):
  both alternatives end in a blank and the name holds none, so group 1 is the text after the last
  blank, and the rest must be one alternative whole.
- **The two real choices**, tried in the engine's order: the pattern variable's name gives back
  only to an end right after a `$` before a whole `when` (any other end has a `[\w$]` next, which no
  alternative of the lookahead takes): `final x$when ;` binds `x$`; and `TYPE_BODY_HEAD`'s annotation
  name gives back to any unit inside it, after which only the modifiers and a type keyword can follow
  right there (`@fooclass {` opens a type body). `TYPE_BODY_HEAD` is a `test`, so the port asks
  whether any path matches.
- **Lookarounds** read the one unit before (no `u` flag) and the blank run after: a negative
  lookahead `(?!\s*[:(])` fails only if the unit after the whole run is `:` or `(` (a shorter run
  leaves a blank next).
- `\s`, `trim()`, `trimEnd()` are JavaScript's (`jstext::is_space`), `\w` and `\b` ASCII; no pattern
  has `u` or `i`, nothing reads a case mapping or a Unicode property: no answer depends on the
  Unicode version. No positive lookahead stands inside a quantifier, so V8 answers each pattern one
  way in both its engines (the pattern sweep ran under `--regexp-interpret-all` and
  `--regexp-tier-up-ticks=0` and agreed).

Each matcher is a debug step of its own (`dartPattern` with the pattern's id) and is held to V8
directly, apart from the functions that use it (below).

### Not exact

`read_scopes` answers `None` past two bounds set far below where the reference throws `RangeError`,
so also on texts the reference still answers (257 nested levels, 16,385 items spread: the Rust test
`not_exact_past_the_bounds` and the test file hold both sides of each bound); a text the reference
throws on is always `None`.
`splitParameters` is the one recursion: it calls itself for an optional group (`{` or `[`) opened at
the start of an item, and spreads the group's items into the outer list with `push(...items)`.
Measured with Node 22 (`probe-limits`): it throws at about 4,600 to 7,900 levels with the default
stack (1,046 at `--stack-size=200`), and the spread at about 110,000 items (25,104). The port
follows the levels without recursing and counts them: past `MAX_GROUP_DEPTH` = 256 levels, or more
than `MAX_SPREAD` = 16,384 items spread at one level, the scopes are not exact. An item of the outer
list does not count towards a spread. Nothing else recurses or spreads (`[...matchAll()]` iterates),
and no pattern met V8's regexp stack on four megabytes.

Every other function always answers (`is_dart_locally_bound`, `gate_keeps`, `name_column`, the two
blanking passes, `type_body_head`): the questions are exact given the scopes. `ref.line` and `ref.column` are any numbers:
`lines[ref.line - 1]` is a line only at a whole index in range (`js::index`); a column that is not
whole reads the name at its integer part with no unit on either side (`line[1.5]` is undefined),
NaN and the infinities fall to the search, which keeps the first whole-word occurrence (no distance
is smaller than NaN or the first infinite one), and `-0` reads as `0`.

### JavaScript's operations, where each matters

- **`Map` order**: the names in the order first bound, each name's scopes in the order bound
  (`DartFileScopes::names`, a list with a hash index; the reference never deletes). The gate's
  nearest scope is the first bound among those that start last, so the order decides a tie.
- **`Set`**: `parameterLists` is asked only for membership (a flag per bracket).
- **`split`**: `split('\n')` and `split(/\r?\n/)` give the same count and differ by the `\r` a line
  keeps (`DartLines::split_lf` / `split_crlf`); `head.split(';')[0]` is the text before the first `;`.
- **`slice`, `startsWith`, array reads with any number**: `line.slice(0, column)` truncates a
  fractional column; `line.startsWith(name, at)` clamps the position; `line[at - 1]` is a unit only
  at a whole index in range (`resolve/js.rs`). `lastIndexOf(c, brace - 1)` reads index 0 when the
  brace is at 0.
- **Sorting**: the reference sorts nothing. The port sorts a name's scopes for its index (by start,
  then latest bound first), which only finds the answer the reference's pass finds.
- **Numbers**: compared as doubles (`at >= start`, `Math.abs(at - column) < …`) exactly as written;
  formatted (`String(x)`) only by the debug entry's `nameColumn` answers.

### Quirks kept

The module's comment lists them all; in short: a string's quotes stay in the code, an escape skips
the next unit (a line end too, so a single-quoted string goes on past an escaped line end), a raw
string's `r` counts only with no `[\w$]` before it, an interpolation's own `{`/`}` stay; a `<` opens
type arguments only within 400 units of type syntax; an unmatched close leaves the opens it skips
unpaired, and a function whose body never closes binds no parameter; `async`/`sync*` are read in
the 8 units after the `)`; a `for` variable is bound from the `(`; `splitParameters` reads an
optional group to the last close of its kind in the whole list and drops the rest; a parameter's
leading digits are skipped (`9abc` binds `abc`); `in` needs only an ASCII word boundary and `var`
none (`variable (a) in xs`); a destructuring's `=` is looked for in the 3 units after its close
(`)  =>` reads as `=`) and `varFoo(` counts; any word but a keyword is a declaration's type; the
gate strips a `//` comment from the line before only when no line terminator follows it, so with
`split('\n')` on a CRLF file it stays (`a. // c\r` does not end in a dot), and a `//` inside a
string counts.

### Where the reference reads more than the text

The port gives the same answers and reads each of these once:

- `isTypeBody` reads a block's head back to the previous `;`, `{` or `}` and runs `TYPE_BODY_HEAD`
  for each declaration in the block (kept by brace; heads of different braces do not overlap);
- `endOfStatement` and `endOfConstructor` read to the end of the text from each call
  (`endOfConstructor` with an `indexOf(';')` per bracket group): the loop's state after a group is
  the group's close, so the answer from each close is kept for every close the loop passes, and the
  next `;` (and `,`) is found by binary search;
- `matchBrackets` searches its stack for the nearest open of a close's kind (a stray `)` under a
  thousand `{` reads all of them): the port keeps, per kind, the stack places of its opens;
- a pattern variable walks to the nearest `{` through every `(` and `[` around it (kept by bracket);
- `splitParameters` reads `lastIndexOf` from the end of each level and `trim()`s the item at each
  bracket (positions by binary search; whether the item is blank kept as it grows);
- the declared-type patterns try every split of a blank run (quadratic in the run);
- `typeArgumentsEnd` reads up to 400 units from each `<` (linear, but 400 units a `<` on a run of
  them): the port jumps between the units that can end the scan (`>`, `)`, `}`, a unit outside type
  syntax), counting `<` and `(`/`{` between them from prefix sums; a Rust test holds the two equal;
- the gate reads the whole line for each question whose column is not at the name, and tests every
  scope of the name for each question: the port indexes a line's words when first asked and a
  name's scopes (sorted by start, with the largest end of each prefix and a tree of ends) when a
  name has 16 scopes or more, so a question costs a binary search. (Below 16 it is the reference's
  pass.)

### What a later port calls, and where the memo lives

The reference keeps one `DartFileScopes` per (context, file), in a `WeakMap` by context
(`memos`), cleared by `clearDartLocalScopeMemos(context)` from the resolver's `clearCaches`. The
port holds no memo; the package that routes `gateDartLocal` (the resolver's result gate) and the
name matcher's `isDartLocallyBound` keeps one, and should keep it where the file's text is kept:

1. On the first question of a file in a resolution window, read the text through the context's
   `read_file` (the reference's `fileScopes` reads `readFile`, so a file with no text is `None` and
   keeps every result) and call `read_scopes`. Keep the answer, `None` ("not exact") included, with
   `Context::keep_file_memo` beside the text, under the session's text view, with `readFile`'s rule
   (the epoch: `clearCaches` moves it, which is where the reference drops its memo) and counted in
   the byte budget. A not-exact file defers every question of that file to the reference. The
   reference keeps one per context object, so one per view of the resolver; every view reads the
   same text, so one per text view gives the same answers.
2. For the gate, ask the lines as the reference does: `get_file_lines` when the context has the
   member (`DartLines::from_lines` of its answer, or `split_crlf` of the same text when the lines are
   known to be the resolver's), else `split_lf` of `read_file`'s text. Keep the `DartLines` beside the
   scopes: its per-line facts and word index are built on demand and are what keeps a question from
   reading the line. Note the reference asks the lines only when the name is bound in the file.
3. `gate_keeps(scopes, lines, &GateRef { language, kind, name, line, column })` with the
   reference's own fields; `is_dart_locally_bound(&scopes, name, at)` with the name matcher's.
   A name or a `ref.language` holding a lone surrogate cannot be bound or be `dart`; pass it as
   units or answer as the reference (unbound, kept).

### How it was proven

`scripts/resolve-dart-scopes-proof.mjs` (with `resolve-dart-scopes-lib.mjs`) holds the port to the
reference function for function: each text's scopes as JSON (the names as entries in the `Map`'s
order, each scope `[start, end, fn]`), `isDartLocallyBound` for each (name, offset), the gate's keep
or drop for each (language, kind, name, line, column) with the lines split each way, `nameColumn`
for each (line, name, column), both blanking passes, and each hand-written matcher against V8's own
pattern. The reference is the compiled module (`dist/resolution/dart-local-scope.js`) evaluated
with one line appended that hands out its inner functions; its exported `gateDartLocal` and
`isDartLocallyBound` are called with a context object made per text whose `getFileLines` keeps its
lines, as the resolver's does. The port's side is `debugResolveLookup` (`dartScopes`,
`dartLocallyBound`, `dartGate`, `dartNameColumn`, `dartBlankLiterals`, `dartBlankTypeArguments`,
`dartPattern`, and `time:` of each). A text the reference throws on must be "not exact" in the port;
"not exact" anywhere else is counted (none was).

| Run | Texts | Binding something | `isDartLocallyBound` | Gate | `nameColumn` | Differences |
|---|---|---|---|---|---|---|
| Real files: 27 projects (`projects`) | 110,611 | 86,640 | 2,227,519,529 | 1,482,834,756 | 96,742,040 | 0 |
| Every sequence of up to 4 tokens, and of up to 3 in nine places (`enumerate`) | 48,460,413 | 1,855,335 | 96,897,229 | 322,213,704 | – | 0 |
| The scope grammar (`grammar`) | 128,600 | 126,595 | 27,392,975 | 47,848,416 | – | 0 |
| Random texts (`random`) | 1,000,000 | 202,486 | 34,490,367 | 126,466,008 | – | 0 |
| The 18 matchers of the patterns that read more than one unit, against V8 in each of its two engines (`patterns`) | 76,434,182 | – | – | – | – | 0 |

- **Real files**: every `.dart` file of 27 shallow clones (12,384 files, 107 MB; listed with their
  commits below): a part of the Flutter framework (widgets, material, rendering and the widget tests)
  and of the Dart SDK's packages (the front end's parser, the analyzer's resolver, the analysis
  server's fixes, the linter's rules), co19's Dart 3 tests of patterns, records and class modifiers,
  large apps (AppFlowy, LocalSend, Wonderous, the Flutter samples), packages heavy in closures and
  patterns (GetX, RxDart, MobX, Super Editor, dart_style, the core packages, pub, the native
  interop packages, melos, mason, shelf, test, build), and code generators with their outputs
  (json_serializable, freezed, built_value, drift, pigeon in flutter/packages), each as written, with
  CRLF line ends, and as up to seven damaged copies (cut at a random unit, one brace dropped, one
  quote dropped, a block comment opener, a triple quote and an interpolation opener inserted, the
  halves swapped). Each copy's scopes and both blanking passes; `isDartLocallyBound` for every name
  it binds at the edges of each of its scopes, at odd numbers (-1, -0.5, NaN, ±Infinity, past the
  end, 1e300, 0.5) and at every offset that starts a token (on 3,652 large texts at a sample of them,
  at most 200,000 offsets a text); the gate for every identifier as a call and as a function value
  with the column at the name, just past it, in UTF-8 bytes (both), -1 and past the line's end, the
  lines split both ways (without `getFileLines` the reference splits the whole text for each
  question, so on 4,879 large texts those questions are every k-th, at most 500 million units split
  a text); `nameColumn` on every identifier's line at ten columns.

  | Project @ commit | Files |
  |---|---|
  | AppFlowy-IO/AppFlowy @ 8fcee27d | 1,526 |
  | dart-lang/build @ ae981df8 | 812 |
  | google/built_value.dart @ b66e292a | 191 |
  | Baseflow/flutter_cache_manager @ 4e205525 | 61 |
  | dart-lang/co19 @ 3058bb04 | 1,243 |
  | dart-lang/core @ ea275f84 | 184 |
  | dart-lang/sdk @ 380a881d | 727 |
  | dart-lang/dart_style @ a8901d92 | 104 |
  | simolus3/drift @ 12703d7e | 459 |
  | flutter/packages @ a6c7ab98 | 144 |
  | flutter/flutter @ db568003 | 879 |
  | firebase/flutterfire @ 6f05ff4a | 311 |
  | rrousselGit/freezed @ 0de587e7 | 119 |
  | jonataslaw/getx @ a294d2fb | 218 |
  | google/json_serializable.dart @ d6158efe | 181 |
  | localsend/localsend @ f52c48fa | 422 |
  | felangel/mason @ ad11fc37 | 165 |
  | invertase/melos @ 2462acfb | 129 |
  | mobxjs/mobx.dart @ 4fe5e0f9 | 268 |
  | dart-lang/native @ 534e43d7 | 1,475 |
  | dart-lang/pub @ 7ce78044 | 548 |
  | ReactiveX/rxdart @ d1f3ba64 | 198 |
  | flutter/samples @ 6e54d900 | 482 |
  | dart-lang/shelf @ ec6c15dc | 105 |
  | superlistapp/super_editor @ 068a20d3 | 683 |
  | dart-lang/test @ 2e392d18 | 557 |
  | gskinnerTeam/flutter-wonderous-app @ 30ccc36a | 193 |

- **Enumeration**: the scope vocabulary (61 tokens: the types, names, brackets, operators, modifiers, keywords, annotations, quotes, interpolations and comment openers a scope turns on, a name outside ASCII, `é`, and one with `$`, `a$b`), every sequence
  of up to four tokens with each gap nothing, a space and a line end (42,229,812 texts), and every
  sequence of up to three inside each of nine places the reader looks (a parameter list, a body, a
  `for` head, a `catch` clause, a constructor with an initializer list, a closure passed as an
  argument, a class body, a `switch` expression's arm, a destructuring pattern: 6,230,601 texts, of
  them 1,853,244 binding something). Every text that binds anything is asked `isDartLocallyBound` at
  every offset that starts a token, the edges of its scopes and odd numbers, and the gate for every identifier at six columns, both ways of lines.
- **Grammar**: functions (return types, parameter lists of every kind, bodies of every kind),
  constructors with initializer lists, closures passed as arguments, loops, `catch`, patterns,
  strings and comments; each form with its gaps as written, as line ends, as blanks around a line end
  and as nothing, with CRLF, inside each of the nine places, and 100,000 random pairs side by side or
  one inside the other: 128,600 texts.
- **Random**: a million texts (seed 1), half of up to 60 tokens of the vocabulary and odd units
  (U+2028, U+2029, NUL, lone surrogates, an astral character, `\r`, `\r\n`, U+FEFF, U+3000, `\\`,
  `r"`, `"""`, `${`), half of up to 40 larger pieces of the places the reader looks: 202,486 bind
  something; 34,490,367 `isDartLocallyBound` and 126,466,008 gate questions.
- **The patterns**, each against V8's own (the 18 that read more than one unit; the other 13 test one
  unit against a class or a set of one-unit strings, `/[\w$]/`, `/\s/`, `/^[=:,]$/` and the like,
  which every run above reaches): every text of its own vocabulary up to five to seven
  tokens and 200,000 random texts: 38,217,091 texts, under `--regexp-interpret-all` and again under
  `--regexp-tier-up-ticks=0` (V8's two engines), no difference in either.

All on Node 22.22.0 (V8 12.4.254.21, Unicode 16.0), macOS: 0 differences, 0 texts the reference threw
on, 0 "not exact".

`__tests__/kernel-resolve-dart-local-scope.test.ts` holds, in 16 to 19 seconds a run on this Mac beside other jobs: every text,
gate question and `isDartLocallyBound` question the reference's own tests hand the module (126 texts
from 26 test files, 574 gate and 16 `isDartLocallyBound` questions, captured by running those test
files with a recorder appended to the module and taken off again:
`fixtures/kernel-resolve/dart-local-scope-cases.json`), as written and with CRLF and with the lines
split both ways; every quirk above; every column and line number a caller may hand in; each
pattern against V8; the "not exact" bounds and the reference's `RangeError` beyond them; the
vocabulary at one and two tokens in eight places; texts on which one rule of the reference alone
decides an answer (a review broke the reference one rule at a time, 75 breaks, and found 16 the file
did not notice, then two of 22 more it held back: the clauses after a `for` head's first `;`, and
`late` read as a type; with their texts, and those of 11 of 59 further breaks it had missed, it notices
every break that can change an answer (`CODEGRAPH_DART_SCOPE_REFERENCE` names a broken copy of
the module for the file to hold the port to): three cannot, `=>` inside type arguments, whose `=`
ends the scan first, a line comment's scan resuming past its line feed, and the later of two scopes
that start together); random and damaged texts; and eighteen growth shapes at 250,000, one million and four
million units (whole pieces, never cut), the scopes and the questions alone, each step held to ten
times the step before (four for linear, sixteen for the square) and the last to a bound: a step or
bound that looks at or over its limit is measured twice more, with the size before it, and judged
by the least of each, which one slow measurement does not decide and a quadratic reading does not
escape (its least is still sixteen times). The bounds are 10 s for the scopes and 5 s for the
questions at four million units, over twenty times the largest time measured on this Mac in twenty
runs beside other jobs (442.6 and 242.6 ms). Each shape is held to the reference on a copy of about
4,000 units. A planted quadratic reading (`endOfStatement`'s continuation never kept) fails it:
`for heads without bodies: scopes 370.4, 370.3, 373.0 ms, then 5657.4, 5531.3, 6050.4 ms at 1000000
units: expected 14.935488051886594 to be less than 10`. The file passes ten runs in a row beside other jobs (load
average 7.3 to 9.0), and ten more before them; its slowest tests, the most of the last ten runs:
the megabytes, 16.2 s (timeout 400 s); random and damaged texts, 0.7 s; the patterns against V8,
0.7 s; the reference tests' inputs, 0.2 s; the vocabulary in eight places, 0.1 s (the suite's
default timeout, 30 s).

**Growth** (`resolve-dart-scopes-proof.mjs growth`: 22 shapes at 0.3, 1.2 and 3.9 MB; the scopes, and
the gate's questions alone (the text already read, on both sides: a warm context for the
reference, `time:dartGate` with `questions` for the port) for every fourth identifier as a call
with the column past the name and with -1; milliseconds, median of three interleaved runs; each
size held to the reference where it runs; the reference skipped at a size where its last time grown
with the square of the size would pass 20 seconds, a probe at a sixteenth of the first size counting
as the last. Taken as a one-core sweep beside other jobs, not under the heavy lock: read the ratios
between sizes, not the times. Linear is 13.)

| Shape | 0.3 MB: scopes ref / port | 1.2 MB: scopes ref / port | 3.9 MB: scopes ref / port | questions ref / port at 0.3 / 1.2 / 3.9 MB | port 3.9 / 0.3 MB |
|---|---|---|---|---|---|
| many small functions | 23 / 9.5 | 90 / 39 | 372 / 132 | 100 / 11 · 1,554 / 44 · 18,511 / 156 (34,440 / 136,008 / 439,346 questions) | 13.9; questions 13.8 |
| one function of locals | 23 / 8.4 | 88 / 35 | 335 / 125 | 1.4 / 1.5 · 12 / 6.1 · 24 / 21 (14,034 / 53,356 / 165,834 questions) | 15.0; questions 13.9 |
| closures in closures | 28 / 12 | 121 / 56 | 517 / 179 | 1.9 / 1.7 · 9.5 / 7.3 · 36 / 25 (26,216 / 104,858 / 340,788 questions) | 14.4; questions 14.5 |
| nested blocks | 634 / 5.5 | 9,913 / 22 | skipped / 74 | 1.1 / 1.4 · 6.2 / 5.5 · skipped / 17 (20,972 / 83,888 / 272,630 questions) | 13.3; questions 12.4 |
| unclosed braces | 736 / 5.9 | 10,590 / 22 | skipped / 68 | 1,443 / 7.6 · skipped / 27 · skipped / 91 (33,482 / 130,674 / 420,056 questions) | 11.6; questions 12.0 |
| stray closes | 13,797 / 2.7 | skipped / 11 | skipped / 38 | 0.0 / 0.0 · skipped / 0.0 · skipped / 0.0 (0 / 0 / 0 questions) | 14.1; questions 1.3 |
| unclosed block comment | 5.7 / 2.1 | 22 / 8.4 | 79 / 30 | 7.4 / 4.3 · 37 / 17 · 127 / 62 (78,640 / 314,570 / 1,022,358 questions) | 14.2; questions 14.4 |
| nested block comments | 6.3 / 2.2 | 24 / 8.9 | 78 / 28 | 0.0 / 0.0 · 0.0 / 0.0 · 0.0 / 0.0 (0 / 2 / 2 questions) | 12.6; questions 3.6 |
| unclosed triple quote | 12 / 7.0 | 48 / 28 | 162 / 90 | 7.8 / 4.5 · 38 / 18 · 122 / 59 (78,640 / 314,570 / 1,022,360 questions) | 12.7; questions 13.0 |
| interpolations in interpolations | 6.2 / 1.7 | 32 / 7.9 | 88 / 24 | 17,077 / 5.6 · skipped / 24 · skipped / 75 (26,218 / 104,860 / 340,790 questions) | 13.9; questions 13.4 |
| one long line | 19 / 7.3 | 73 / 26 | 286 / 82 | 6,434 / 8.0 · skipped / 33 · skipped / 114 (26,314 / 100,040 / 317,036 questions) | 11.3; questions 14.2 |
| for heads | 24 / 7.1 | 95 / 29 | 373 / 96 | 4.0 / 4.5 · 15 / 18 · 58 / 55 (22,180 / 84,238 / 268,878 questions) | 13.5; questions 12.2 |
| for heads without bodies | 1,721 / 7.0 | skipped / 31 | skipped / 94 | 6,749 / 7.2 · skipped / 31 · skipped / 100 (39,322 / 157,286 / 511,182 questions) | 13.4; questions 13.8 |
| runs of < that never close | 412 / 3.8 | 1,666 / 16 | 5,893 / 51 | 5.1 / 2.4 · 22 / 9.7 · 125 / 37 (44,940 / 179,756 / 584,206 questions) | 13.5; questions 15.2 |
| a class of fields | 15 / 4.2 | 58 / 16 | 184 / 48 | 1.0 / 0.9 · 7.4 / 3.5 · 26 / 11 (15,310 / 58,206 / 179,654 questions) | 11.5; questions 11.8 |
| a parameter list | 9.9 / 2.3 | 105 / 57 | 154 / 31 | 1.9 / 1.6 · 26 / 37 · 46 / 20 (27,142 / 105,340 / 323,120 questions) | 13.3; questions 12.7 |
| blanks after a declaration | skipped / 3.0 | skipped / 11 | skipped / 37 | skipped / 0.0 · skipped / 0.0 · skipped / 0.0 (4 / 4 / 4 questions) | 12.2; questions 1.7 |
| a for head of blanks | 5.8 / 2.4 | 24 / 9.2 | 76 / 30 | 0.0 / 0.0 · 0.0 / 0.0 · 0.0 / 0.0 (4 / 4 / 4 questions) | 12.5; questions 1.9 |
| declarations each before 100 blanks | 60 / 3.1 | 244 / 13 | 837 / 43 | 0.2 / 0.3 · 1.0 / 1.0 · 5.5 / 3.5 (4,106 / 16,414 / 53,344 questions) | 13.9; questions 12.6 |
| arrow bodies without an end | 6,904 / 21 | skipped / 97 | skipped / 302 | skipped / 14 · skipped / 72 · skipped / 266 (32,568 / 126,940 / 393,802 questions) | 14.4; questions 19.6 |
| constructors with initializers | 27 / 8.5 | 115 / 34 | 456 / 121 | 105 / 12 · 1,850 / 47 · 22,519 / 159 (34,010 / 136,032 / 442,104 questions) | 14.2; questions 13.8 |
| pattern variables in deep parens | 7,593 / 9.2 | skipped / 34 | skipped / 109 | 10,800 / 7.3 · skipped / 26 · skipped / 86 (17,480 / 69,908 / 227,196 questions) | 11.9; questions 11.8 |

The port is linear on every shape: 3.9 MB costs 11.3 to 15.0 times 0.3 MB for the scopes, 11.8 to
19.6 for the questions (the widest, arrow bodies, asks 12.1 times as many questions; a question
costs a binary search among the name's scopes, never a pass over them). **The reference is not
linear** on these (`refgrowth`: the reference alone at 5, 10, 20 and 40 KB, ms; "a; b" is scopes;
questions):

| Shape | Reference at 5 / 10 / 20 / 40 KB | Why |
|---|---|---|
| nested blocks | 0.6 / 1.1 / 3.1 / 12.0 | each local re-reads its block's head for `isTypeBody` |
| unclosed braces | 0.5; 1.1 / 1.3; 2.9 / 5.6; 10.2 / 17.7; 29.8 | the same, and each question passes every scope of the name |
| stray closes (`{` then `)`) | 5.5 / 14.9 / 70.5 / 280.9 | each `)` searches the whole stack of `{` |
| for heads without bodies | 1.5; 4.7 / 2.9; 20.1 / 15.0; 120.3 / 90.2; 380.3 | each `for` reads to the end of the text for its statement's end |
| arrow bodies without an end | 4.8; 15.4 / 13.0; 58.4 / 47.1; 196.9 / 161.3; 712.6 | each `=>` body reads to the end |
| blanks after a declaration (`final Foo` and blanks) | 88.2 / 381.3 / 845.6 / 2,371.4 | `\s*\??\s+` tries every split of the blank run |
| pattern variables in deep parens | 4.7; 2.7 / 11.0; 12.3 / 42.7; 56.2 / 181.2; 208.1 | each variable walks every `(` around it to the `{` |
| interpolations in interpolations; one long line | questions 8.3 / 49.8 / 329.1 / 922.5; 3.9 / 31.3 / 91.3 / 383.8 | a question whose column is not at the name reads the whole line |
| many small functions; constructors with initializers | questions at 0.3 / 1.2 / 3.9 MB (the table): 100 / 1,554 / 18,511; 105 / 1,850 / 22,519 | a question passes every scope of the name (one per function) |

Not fixed here. The reference's other shapes in the table are linear (runs of `<` cost it 400 units
a `<`: slow, not super-linear).

**Speed** (reported, not a gate; `resolve-dart-scopes-proof.mjs speed`, the same one-core sweep,
medians of five): every file of two projects, the scopes, then the gate for every identifier as a
call with the column past the name (each text read again on both sides, the reference's lines kept
once per text as the resolver keeps them):

| Project | Files | Scopes: reference / port inside the kernel / through the debug entry (ms) | Gate questions | Reference / port inside / through the entry (ms) |
|---|---|---|---|---|
| Flutter (part) | 879 | 1,960 / 566 / 685 | 2,381,630 | 2,569 / 915 / 1,277 |
| AppFlowy | 1,526 | 460 / 181 / 217 | 568,752 | 614 / 260 / 342 |

**Planted faults**, twenty slips this port could make, one at a time in a scratch copy of the crate,
each built into a binary of its own and run through the Rust tests, the test file (failing tests of
eight), and short runs of each sweep with that binary (the patterns at their default depth and 2,000
random texts each, the grammar, 20,000 random texts, the vocabulary to two tokens, and five of the
projects, cache_manager, rxdart, dart_style, getx and freezed, stopped at the first difference):

| Fault | Rust | Test file (of 8) | Patterns | Grammar | Random | Enumeration | Projects |
|---|---|---|---|---|---|---|---|
| a block comment not nested | 1 | 3 | 0 | 321 | 32 | 0 | refused |
| an interpolation's brace depth lost | 0 | 1 | 0 | 405 | 213 | 0 | refused |
| a parameter's scope ended at the wrong brace (the one before the body's close) | 1 | 7 | 0 | 110,056 | 216 | 0 | refused |
| a constructor's initializer list left out of the scope | 1 | 4 | 0 | 28,336 | 310 | 0 | refused |
| a for variable bound past its loop (to the end of the text) | 1 | 4 | 0 | 11,326 | 807 | 0 | refused |
| a catch variable missed (catch read as a control head) | 1 | 2 | 0 | 1,802 | 33 | 0 | refused |
| a pattern's binder before a comma missed | 0 | 2 | 1,706 | 240 | 6 | 0 | refused |
| a local function bound without its fn flag | 1 | 5 | 0 | 56,247 | 515 | 0 | refused |
| type arguments blanked one unit short (the > kept) | 0 | 3 | 0 | 29,349 | 1,478 | 0 | refused |
| _ bound | 0 | 3 | 0 | 359 | 5 | 0 | refused |
| a reserved word bound | 0 | 2 | 0 | 1,698 | 92 | 0 | refused |
| lineStarts counted in UTF-8 bytes | 0 | 2 | 0 | 0 | 9,928 | 61 | refused |
| nameColumn's nearest occurrence taken as the later on a tie | 0 | 2 | 0 | 0 | 216 | 0 | 0 |
| a member call across a line end with a comment read as a bare call (the comment not stripped) | 0 | 1 | 0 | 0 | 0 | 0 | refused |
| the two ways of splitting lines swapped (split('\n') dropping the \r) | 0 | 1 | 0 | 0 | 0 | 0 | refused |
| the line comment stripped across a line terminator (.* read as [^\n]*) | 0 | 2 | 227,156 | 0 | 0 | 0 | refused |
| the async window read as 9 units | 0 | 1 | 0 | 0 | 0 | 0 | 0 |
| a pattern variable's walk not stopped at a parameter list | 0 | 1 | 0 | 286 | 5 | 0 | refused |
| the pattern variable's name never given back to a $ before when | 0 | 2 | 2,865 | 0 | 0 | 0 | 0 |
| TYPE_BODY_HEAD's annotation name never given back to a keyword | 1 | 2 | 253,576 | 0 | 0 | 0 | 0 |

The test file refuses every one, and one only it: the `async` window read as nine units (only its quirk
case puts a `*` nine units on). The two faults of the lines (the comment kept on a CRLF line before
a call, the two splits swapped) are refused by the test file's quirk cases and by the real files,
where both ways of lines are compared, and by nothing generated: no random or enumerated text has a
call on the line after a dot. `lineStarts` in bytes reached the random texts' and the enumeration's
non-ASCII units and the real files, never the ASCII grammar.

## The gate form, and the seam gates

Four modules of `src/resolution/` stand alone in the call graph (their closure is themselves,
`nodes-around.ts` and the context) and are ported whole: `type-parameters.ts`,
`override-parameters.ts`, `python-overloads.ts` and `swift-type-visibility.ts`. Three of their
functions are gates at `resolveOne`'s seam: each takes the result another step resolved and answers
that result, `null`, or the result moved to another target. The base's `routed` has no place for
the result, so they are routed by a third form of the route.

### `routedGate`

```ts
export const preferPythonImplementation = routedGate('preferPythonImplementation', (r, ref) => !!r && ref.language === 'python', preferPythonImplementationReference);
```

`routedGate(name, gate, reference)` (kernel-route.ts) wraps a function
`(resolved: ResolvedRef | null, ref: UnresolvedRef, context: ResolutionContext) => ResolvedRef | null`;
the name is listed in `RESOLVE` and in `GATE_FORM` (resolve/mod.rs), and the kernel runs it through
`resolveRunGate` (lib.rs) and `run_gate` (mod.rs), a Rust function
`(&GateInput, &Ref, &dyn Context) -> GateOutcome` (resolve/seam_gates.rs). A call:

1. **Off**: the reference, as `routed`.
2. **The gate** `gate(resolved, ref)` false: the function's own first refusal, so the answer is
   `resolved` itself, with no crossing. Check mode runs the reference on every such call and
   requires the very object back (`Object.is`), else a gate violation, which throws.
3. **What crosses**: the reference, handed over as `routed` hands it (`resolveBegin`), and of the
   result only what a gate reads: `targetNodeId`, `confidence`, `resolvedBy` (`GateInput`). A
   result whose id or `resolvedBy` holds a lone surrogate, or whose confidence is no number,
   defers. None of the three gates here reads more than `targetNodeId` of the result
   (`byName`, `original`, `metadata`, `alsoTargets`, `edgeKind`: never; see each section).
4. **What comes back**, a closed set (`GateOutcome`, `encode_gate`, `decodeGate`):
   - `Keep`: the route returns the very object it was handed (the reference's `return result`);
   - `Null`: `null`;
   - `Retarget { target_node_id, confidence?, resolved_by? }`: the route returns the reference's
     own spread, `{ ...resolved, targetNodeId }` (with `confidence` and `resolvedBy` when the
     port sets them): every other field is the object's own, in its place and by reference
     (`metadata` and `alsoTargets` are the same objects, as the reference's spread keeps them);
   - `Defer(reason)`: the reference answers, and the call is counted.
   A gate whose answer is none of these (an object with fields of its own) cannot use the form as
   it is; check mode would show it (below).
5. **Effects** ride after the record as in `resolve_run`'s, and the route performs them through the
   same `performEffects` as `routed` (one function: a later package that adds an effect adds it
   there, for every form).
6. **Check mode** (`checkedGate`, the reference called at one place): both engines; a `keep` is
   compared by identity, an object that is not the one handed in key by key (the keys in order,
   each value by `Object.is`, so a retarget that loses, adds or replaces a field differs), `null`
   as `null`; the reference object and the result object must be unwritten after both runs; the
   files noted (`noteModuleConfigFile`) compared as sets; the import-path journal kept as in
   `checked`. The reference's answer is returned.
7. **Counts**: `routed`'s, and of the results `kept` (the very object) and `retargeted`.

`resolveSwiftTypePathCall(ref, context)` has the base's form: `routed(name, () => true, reference,
null)` (no first refusal reads the reference alone; the name matcher calls it only for a name
`SWIFT_TYPE_PATH_CALL` matches).

**Views.** Each gate is handed `this.context` at `resolveOneIn`, which while `resolveOneWith` runs a
view IS that view (the mockless view, a class-expression-free view): a target only a view knows is
asked of that view, as the reference asks it, because `JsContext` calls back into the very object.
The seam memos are kept per view (below).

### For the next gate: routing it with this form

1. Rename the function `fooReference` and export
   `const foo = routedGate('foo', gate, fooReference)`; the gate is exactly its first refusals (the
   null result, the language, the kind).
2. Port it as `fn foo(input: &GateInput, r: &Ref, ctx: &dyn Context) -> GateOutcome`, answering
   `Keep` where the reference returns its argument, `GateOutcome::to(id)` (or `Retarget` with
   `confidence` / `resolved_by`) where it returns `{ ...result, targetNodeId: id, … }`.
3. Append the name to `RESOLVE` and `GATE_FORM` and add its arm to `run_gate`.
4. If it has an effect (`rememberNode`), push it as an effect and extend `performEffects` and the
   check's comparison; if it reads more of the result than the three fields, extend `GateInput`,
   `resolveRunGate`'s arguments and `runKernelGate`.

### The ports

| Reference | Port | Routed |
|---|---|---|
| `gateTypeParameter` (with `scalaMemberInScope`, `isMemberOfDefault`, `enclosingDeclarations`, `declaredTypeParameters`, `declaredValueParameters`, `nameIndex`, `collect`, `matchingBracket`, `splitTopLevel`, `isOpener`, `isCloser`) | `resolve/type_parameters.rs` | gate form |
| `typeParametersInScope(node, context)` | `type_parameters::type_parameters_in_scope` | leaf (its TypeScript caller stays) |
| `preferPythonImplementation` (with `implementationOf`, `overloadSpellings`, `isOverloadStub`) | `resolve/python_overloads.rs` | gate form |
| `gateSwiftTypeTarget` (with `writtenName`, `writtenPath`, `fitsPath`, `sharedDirs`, `declarationFor`, `bareScopeDepth`, `parentPath`, `inheritedTypeNames`, `declaredSupertypes`, `blankSwiftCommentsAndStrings`) | `resolve/swift_type_visibility.rs` | gate form |
| `resolveSwiftTypePathCall` (with `ownerPath`, `extendedPath`, `moduleQualified`, `isReducerEnum`) | the same | reference form |
| `swiftExtendedConformances`, `isSwiftExtension`, `declaresExtension` | the same | leaves |
| `SWIFT_TYPE_PATH_CALL` (the name matcher's test of which calls reach the path call) | `swift_type_visibility::is_swift_type_path_call` | leaf, no caller yet; compared through `debugResolveStep('swPathCall')` on every text of up to four tokens of `Self`, capitalized and lower words, dots, digits, `_`, an empty part and odd units |
| `overrideFilter(context)` (with `compareTypes`, `fitsWithTypeParameters`, `looseType`, `parameterTypes`, `parameterList`, `csharpParameterList`, `blankCsharpTrivia`, `parameterType`, `csharpParameterType`, `normalizeType`, `stripAnnotations`, `splitParameters`, `topLevelIndex`, `parenGroups`, `closingBracket`, `closingQuote`) | `resolve/override_parameters.rs` (`OverrideFilter`) | leaf |

**The three gates' route gates** are each function's refusals that read the reference alone:
`preferPythonImplementation` a null result or a reference that is not Python; `gateSwiftTypeTarget`
a null result, a reference that is not Swift, or an import; `gateTypeParameter`
(`mayGateTypeParameter`) passes a Scala reference always, a C++ name qualified by a name
(`/^[A-Za-z_]\w*::/`), and a type reference (`references`, `type_of`, `returns`, `instantiates`) of a
generic language whose name is `/^[A-Z][A-Za-z0-9_]*$/`; every other call the reference answers
`result`, which is `resolved` itself for every language but Scala. The Rust functions keep their own
refusals, so the data entry answers `Keep` for a call the route would keep back. Measured in check
mode (calls / kept back / answered, one thread, before and after this gate; gate violations 0 after):
pallets/click 9,771 / 4,845 / 4,926, then 9,771 / 9,771 / 0; square/okio 28,395 / 15,546 / 12,849,
then 28,395 / 27,740 / 655; colinhacks/zod 69,029 / 40,857 / 28,172, then 69,029 / 65,511 / 3,518;
nlohmann/json 72,547 / 43,925 / 28,622, then 72,547 / 66,352 / 6,195; typelevel/cats 79,454 / 37,923 /
41,531, then 79,454 / 37,939 / 41,515 (Scala always crosses). With the resolver workers (click, okio,
zod, pydantic) the same counts as one thread, no difference, no violation.

**The branch counts** (`seam_gates::branch`, the proof's per-branch table) are kept only when a
thread asks (`resolveSeamBranchCounting(true)`: the route asks when `CODEGRAPH_KERNEL_RESOLVE_STATS`
names a counts file, the harness and the test file ask): otherwise each answer costs one test of a
thread-local flag.

**Left as leaves, and why.** `swiftExtendedConformances` and `isSwiftExtension` are called inside
the context itself (the resolver's `getSupertypes` member) and by the Swift name matcher: a routed
form with a node in would cross back into the kernel from inside a host callback, for a function
the memo answers after its first call; the supertype port calls the Rust functions directly.
`overrideFilter`'s calls come from the override pass with lists it makes per class (the encode-once
cache never holds them), so a crossing per call would encode the base and the methods afresh where
the reference answers most calls from its two maps; the pass's port calls `OverrideFilter`
directly. `typeParametersInScope` and `declaresExtension` keep their TypeScript callers (the override
filter, the viewer). Each leaf has debug entries (`debugResolveStep`, `debugResolveOverrideFilter*`,
and `debugResolveLeafOnData` for `swiftExtendedConformances`, `isSwiftExtension` and
`typeParametersInScope` on a context given as data) that run it on the reference's own inputs.

**What each gate reads of the result**: `gateTypeParameter` reads `resolved.targetNodeId` (in
`scalaMemberInScope` and `isMemberOfDefault`) and spreads the result once (`{ ...result, targetNodeId }`);
`gateSwiftTypeTarget` reads `result.targetNodeId` and spreads; `preferPythonImplementation` reads
`resolved.targetNodeId` and spreads. None reads `byName`, `original`, `metadata`, `alsoTargets`,
`edgeKind`, `confidence` or `resolvedBy` (their source holds no other property access on the
result), and none writes to the result or the reference.

**Writes and effects.** None of the four modules writes to the reference object, to the result, or
to the context (no `rememberNode`, no `noteModuleConfigFile`): their only state is their memos.
Check mode compares the reference object and the result object before and after both runs.

### The memos, and where they live

| Reference memo | Cleared in the reference | In the kernel |
|---|---|---|
| `memos`, `valueMemos` (type-parameters.ts, by node id) | `clearTypeParameterMemos(context)` | `SeamMemos::type_parameters` |
| `RUNS_INSTEAD` (python-overloads.ts, by target id) | `clearPythonOverloadMemos(context)` | `SeamMemos::python` (and its table of each scope of overloads, below) |
| `Memo` (swift-type-visibility.ts: `extension`, `declaration`, `conformances`, `clauses`, `inherited`, `owners`) | `clearSwiftTypeVisibility(context)` | `SeamMemos::swift` |
| `overrideFilter`'s `types` and `scopes` | with the closure (one run of the override pass) | `OverrideFilter`, the value |

`SeamMemos` is kept per session and per view (`Session::seam_memos`, js_context.rs), one per context
object as the reference keeps one per object, and dropped when the reference's become unreachable:
each clear function calls `dropKernelSeamMemos(context, mask)` (`resolveDropSeamMemos`: 1 type
parameters, 2 Python overloads, 4 Swift types, only that module's), and `releaseKernelViews` (the
resolver's `clearCaches`, where it lets go of its views) drops every view's but the resolver's own
(`resolveDropSeamMemosExcept`). Never by the epoch, nor the budget. A run that defers or fails drops
its view's seam memos (a callback that failed may have left answers computed from nothing; they are
caches). A context that keeps nothing (a context no resolver made) gets empty memos per call
(`memos_of`). `DataContext` keeps one per object.

The Python port keeps, beside `RUNS_INSTEAD` and under the same memo (so for exactly as long), one
table per scope of overloads (file, name, kind, qualified name): the scope sorted as the reference
sorts it (stable, by start line), each member's stub-ness, and from each place the first that is
no stub. It is made from what the reference reads for any def of that scope (the file's nodes of
that name, its lines, its imports), which do not change before the memo is dropped.

`OverrideFilter`'s two maps are fields of the value one `overrideFilter(context)` call makes: they
cannot outlive it, so a file changed between two runs of the pass is read afresh by the next.

### What the pipeline package will replace

The per-reference pipeline (`resolveOne` in Rust) calls `gate_type_parameter`,
`gate_swift_type_target` and `prefer_python_implementation` directly on its `Resolved`, in the
reference's order (`gateTargetKind`, then Swift, then type parameters, then Dart's local gate; the
Python one after `preferGoBuildTwin`), and `GateInput` becomes the pipeline's own result; the three
`routedGate` wrappers and their crossings go. The supertype port calls `swift_extended_conformances`
and `is_swift_extension`; the Swift name matcher `resolve_swift_type_path_call` (and
`is_swift_type_path_call`, `SWIFT_TYPE_PATH_CALL` by hand); the override pass `OverrideFilter`.

### Patterns, Unicode and V8

Every pattern of the four modules is written by hand beside its source (each module's comment lists
them and argues each reading); none goes through the regex layer, so none waits on a tier or reads
the V8 profile. None has `u` or `i`; `\s` and `trim()` are JavaScript's fixed set (`jstext::is_space`),
`\w` and `\b` ASCII; no case mapping and no Unicode property is read. So no answer of these modules
depends on the running Node's Unicode or V8 version, and none defers for it.

Patterns **built from a project's data**, each matched by hand for any value the reference can build:
the Scala import test (`scala_imports`: the owner and target names, each `/^[A-Za-z_]\w*$/`, the test
asked only then), `fitsWithTypeParameters`' pattern (`glob_match`: literal pieces and runs of one or
more units that are no line terminator, from a base type up to 200 units; past 200, a plain search
for each type parameter between non-`[\w$]` units), C#'s name pattern (`csharp_name_open`, from the
method's name, empty included), and the Swift chain `^((?:SEG)+)NAME\b` (`qualifier_chain`, from the
reference's name). The layer's backup tier is never reached.

**Not exact.** One answer only: `declarationFor` spreads every candidate's depth into `Math.max`,
which throws past V8's limit of arguments; past 16,384 candidates the port defers (never met).

### Where the reference reads more than the text

The port gives the same answers in time linear in the text (the growth table below measures both):
`matchingBracket` and `splitTopLevel` read from each `<` of a head to its close, so nested lists before
a name, or `template <` nested above a C++ head, cost the square of the nesting (`Brackets` matches
every bracket of a text once); the Scala import test re-reads an open brace's text from each import
inside it (the next `}` and the qualifying names are indexed once); `looseType` passes over a type once
per level of nesting (matched pairs taken in one pass); `normalizeType`'s qualifier pattern reads a
`[\w$]` run from each start inside it (one read per run); `splitParameters`,
`csharpParameterType` and `stripAnnotations` slice the rest of the list after each item; the
string-literal pattern of a Swift head reads to the end of the line from each `"` that no quote closes
(the scan's answer from each place is read backwards once); `isOverloadStub`, for a name with N stubs,
is asked of every stub below each one (the scope's table answers each once).

### How it was proven

- **Check mode over real projects** (`scripts/resolve-parity.mjs`, one resolution thread, cloned
  shallow; calls / gated / answered for each function, deferred, differences, gate violations and
  failures 0 on every project): 60 projects. `gateTypeParameter`, `preferPythonImplementation` and
  `gateSwiftTypeTarget` are called for every resolved reference (3,278,947 calls each), and answered
  past their gates 1,441,069, 245,095 and 167,407 times; `resolveSwiftTypePathCall` 2,643 calls, all
  answered. Projects (language: owner/repo @ commit): Scala: typelevel/cats @ f5b36d25, circe/circe @
  a0b1292f, com-lihaoyi/fastparse @ 475d042b, scopt/scopt @ 59877724; Java: google/gson @ b222bd63,
  square/javapoet @ b9017a95, square/retrofit @ 4ae48f58, spring-projects/spring-petclinic @ 1a87d298;
  Kotlin: square/okio @ f0e3f479, square/moshi @ aa414fc5, coil-kt/coil @ ca468d05, JakeWharton/timber @
  91ee0460; C#: App-vNext/Polly @ b10be127, AutoMapper/AutoMapper @ 6fb123e2, jbogard/MediatR @
  1fad4c7a, serilog/serilog @ 85e3cbad; TypeScript: colinhacks/zod @ 9758cb66, jaredpalmer/formik @
  91475adb, pmndrs/zustand @ e76346b3, sindresorhus/ky @ 1feef4d0; Swift: Alamofire/Alamofire @
  e2b7fd32, pointfreeco/swift-composable-architecture @ bf66bd83, vapor/vapor @ b486a146,
  nalexn/clean-architecture-swiftui @ 9eca97b8, SwiftPackageIndex/SwiftPackageIndex-Server @ cdbbf58d,
  home-assistant/iOS @ fe40fbb9, pointfreeco/isowords @ c727d3a7, pointfreeco/pointfreeco @ 6ca74243,
  pointfreeco/syncups @ 170bc1ad; Rust: tokio-rs/axum @ d88cac27, serde-rs/serde @ 0233d417,
  BurntSushi/ripgrep @ 3e85c6c1, dtolnay/anyhow @ d31ea481; Dart: dart-lang/http @ d3063afd,
  felangel/bloc @ 77b719ce, rrousselGit/riverpod @ a16873f9, jonataslaw/getx @ a294d2fb; Go: samber/lo @
  9996d8ff, gin-gonic/gin @ eb4d4b52, go-chi/chi @ 7a71d409, spf13/cobra @ adbc8813; C++: google/leveldb
  @ 29465588, fmtlib/fmt @ f66293d7, nlohmann/json @ 0d64be77, gabime/spdlog @ e6a32f33,
  protocolbuffers/protobuf @ 4fdea425; VB.NET: IridiumIO/CompactGUI @ a71142fd, kimmknight/remoteapptool
  @ 9c97cbde, Fleex255/PolicyPlus @ e26bca2f, AAndyProgram/SCrawler @ 161e53f6; ArkTS:
  AlkaidLab/moonlight-harmony @ a2c600e6, YuanChu-Tec/JMComic-HarmonyOS @ dbd73323, mason173/aira-browser
  @ d2cfcf0a, miramira8295/Petrelgram @ 876838cd; Python: pydantic/pydantic @ af63680d, python-attrs/attrs
  @ 024bf014, pallets/click @ 656c391b, pallets/markupsafe @ 4e111271, sqlalchemy/sqlalchemy @ 99a14215,
  pandas-dev/pandas-stubs @ af46aedf.
- **Each branch answered** (the kernel's own count of the branch each answer took, the same runs):

  | Branch | Answers |
  |---|---|
  | `gateTypeParameter`: kept, no type reference / not a capitalized name / no type parameter of the name | 1,122,841 / 45,603 / 255,130 |
  | `gateTypeParameter`: a type parameter (null) | 273 |
  | `gateTypeParameter`: Scala value parameter / out of scope, no type / none in scope / retarget | 2,651 / 785 / 13,371 / 185 |
  | `gateTypeParameter`: C++ template parameter (null) / member of the default (kept) | 230 / 0 |
  | `preferPythonImplementation`: memo / not a Python def / one def of the name / no stub | 213,880 / 16,797 / 13,838 / 207 |
  | `preferPythonImplementation`: stub, implementation below / stub, none below | 373 / 0 |
  | `gateSwiftTypeTarget`: not a Swift type / bare, in scope / qualified, fits | 72,575 / 50,968 / 835 |
  | `gateSwiftTypeTarget`: no declaration / another declaration / its own declaration | 25,862 / 17,167 / 0 |
  | `resolveSwiftTypePathCall`: a member / a nested type / a reducer's case / nothing on the path | 580 / 152 / 24 / 1,887 |

  Four branches answered fewer than fifty times on real code: a C++ name qualified by a template
  parameter whose default class owns the target (no project reached it with a resolved target), a
  Python stub with no implementation below (the `.pyi` stubs of pandas-stubs and attrs are not where
  their callers' references land), a Swift declaration that is the target itself (a target out of
  scope whose only declaration is itself), and a reducer's case through `Path.State` (24, in the
  Composable Architecture's own examples). Each is taken by the generated data cases of the test file
  and by the branch projects (below), both engines agreeing.
- **With the resolver workers on** (`--pool`: zod, pydantic, the Composable Architecture, okio; every
  thread's counts added, 3 to 5 threads): 286,045 calls of each gate, the same answers, 0 differences.
- **The override pass**, call by call (`scripts/resolve-seam-gates-harness.mjs override`: every
  `overrideFilter(ctx)(base, methods)` of an index answered by the reference and by `OverrideFilter`
  through the same context, the methods kept compared in order and by identity): 30 Java, Kotlin, C# and
  Scala projects (the 16 above of those languages, google/guava, apache/commons-lang,
  apache/commons-collections, Kotlin/kotlinx.coroutines, JamesNK/Newtonsoft.Json, nodatime/nodatime,
  square/okhttp, JetBrains/Exposed, eclipse/eclipse-collections, spring-projects/spring-framework,
  apache/kafka, jOOQ/jOOQ, hibernate/hibernate-orm, apache/lucene): 27,028 calls, 22,873 where the
  filter drops a method, 33 with a method in another language than the base's (a Kotlin class over a
  Java interface: okhttp, spring-framework, kafka), 0 differences. Scala bases never reach the pass
  (its languages are those of `IFACE_OVERRIDE_LANGS`).
- **The readers, function against function** (`scripts/resolve-seam-gates-proof.mjs`; the reference
  is the compiled module with its inner functions handed out, the port `debugResolveStep`):
  every text of up to 4 tokens of each reader's vocabulary (5 for Go heads and C++ defaults, 3 for
  parameter lists and Swift heads), with CRLF where a text holds a line end: 18,049,692 heads through
  `declaredTypeParameters` under eleven languages and C++, 16,545,551 through
  `declaredValueParameters`, 2,727,122 `nameIndex`, 1,898,715 Go and 286,617 C++ heads, 133,561 Scala
  import texts, 756,156 defaults, 1,599,364 types each through `normalizeType` and `looseType`, 799,682
  `fitsWithTypeParameters`, 399,841 `compareTypes`, 43,930 parameter lists through each of
  `stripAnnotations`, `splitParameters`, `parenGroups`, `topLevelIndex` (175,720 `parameterType`,
  263,580 signatures), 467,601 C# texts blanked and 528,301 C# heads read, 134,222 decorator runs, 27,755
  Swift heads through each Swift reader, 215,266 written names; 200,000 random texts a family with odd
  units (lone surrogates, U+2028, NUL, CRLF; 18,194,150 inputs in all); and every file of 17 real
  projects (10,961 files) as written, with CRLF and twice damaged (11,445,422 inputs). The enumeration is
  46,959,466 inputs in all. 0 differences.
- **The shared cases** (`scripts/kernel-resolve-cases.mjs`): 18 written cases of
  `resolveSwiftTypePathCall` (a path of nested types, an extension's member, a module qualifier, a
  reducer's `State` and `Action`, nothing or two types on the path, with and without `@Reducer`) join
  `cases.json`, each answered by the reference, the port on data and the route in check mode
  (`kernel-resolve-parity.test.ts`) and by the Rust unit test. The three gates take a result as well as
  the reference, which the shared case's shape does not carry: their cases are the seam test file's.
- **Every gate on generated data** (`scripts/resolve-seam-gates-data.mjs`: contexts written as data
  over every value each condition turns on, one context for every call of a case so the memos live
  across calls): 46,771 `gateTypeParameter` calls, 34,506 `preferPythonImplementation`, 30,549 Swift
  `gateSwiftTypeTarget` calls over the written shapes and 21,000 over 3,500 random small Swift projects,
  with 868 and 10,500 `resolveSwiftTypePathCall` calls over the same two sets (`swiftRandomCases`:
  nodes of every kind under nested paths of a few names, framework-style qualified names, files of
  a few directories whose lines are heads, extensions, cases, attributes and sites; references bare
  and qualified, at their columns and off them); the leaves on their own data (21,306 calls, every node asked);
  0 differences. The same data runs through the routed gates in check mode (every fourth case): no
  difference and no gate violation, which holds each route gate to the calls the reference answers
  with `resolved` itself.
- **The reference broken, piece by piece, against the test file.** Each break is a one-line change
  of the compiled reference in `dist/`, which a scratch copy's `src/resolution/<module>.ts`
  re-exports; the test file runs alone in it (one process, one worker, under a 180-second limit, its
  five slowest tests left out: the time test, the captured projects, the override pass's child
  process, the projects with CRLF and the branch roll-up). 211 breaks over the four modules
  (type-parameters 69, override-parameters 65, python-overloads 18, swift-type-visibility 59) and a
  no-op control, which passes. 202 change an answer; the test file notices 200 of them with a failing
  test, and one loops (a value-parameter list never closed, its `break` made a `continue`: stopped at
  the limit; the bounds suite's 40-line `def` is the input that never ends). The first round noticed
  143 and the loop. The file then gained what each missed break showed it lacked: every head read
  under each name it writes, keywords with no name after them (`class Foo<class, typename>`,
  `<out T, in U, out>`), overlapping occurrences for `nameIndex`, Go functions beside methods, Scala
  sites off their column or after `. `, targets of another language, containers ending above the
  target, members on the owner's first line, a namesake around the site, owners and targets whose
  names are not words, declared names with digits, C++ `T:m`; for the override filter bases of
  languages it reads no types of, bases inside generic classes, signatures whose list is not first,
  C# starts past the file and ends above the start, attributes that name the method, `x@Put`,
  `@$"…"`, `in` before `this` or `scoped`, `;` and `<=` in a list, a type parameter filled with
  nothing, angles that close twice, and the reader suites holding the reference to no throw; a
  reference of another language for the Python gate; for Swift type aliases, a struct whose line
  opens `extension`, chains and cycles of supertypes, framework-style qualified names, a deeper
  namesake, raw strings with backslashes, the type-path call's shapes and the random projects; the
  leaves' own test; the routed gates in check mode on the data. Run again, every one of the 59 is
  noticed. The nine that change no answer: the target dropped from the in-scope list it is filtered
  out of anyway (its own scope test is the one that failed); the same list returned as a copy; a C#
  end above the start, which slices nothing either way; one def in its scope, which has nothing
  below; a def on the stub's own line, which reads the stub's decorators; an empty parent path, read
  as none; a string compared with `undefined`; the declaration found being the target itself, which
  the early return's own scope test rules out; two enums opening on one line, which read the same
  lines. The one not noticed then, `SWIFT_TYPE_PATH_CALL` without its `(?!Self\.)`, is now compared
  through its port's debug step (below).
- **The reference broken by rule (second round).** A review broke the compiled reference 369 ways
  of its own choosing; the file then missed 40. The second round widened the file with each of them
  and its neighbours (every member of every list and set in a case of its own, every bound at, below
  and above, every condition with a case only it decides) and broke all four compiled modules once
  per piece by rule (a generator over the compiled modules' syntax trees: each `===`/`!==`, `<`/`<=`, `&&`/`||` turned; each
  conjunct and disjunct dropped; each `!` dropped; each `+ 1`/`- 1` turned or dropped and each
  integer moved by one; each boolean flipped and each returned boolean negated; each
  `continue`/`break` swapped; each member of each list and object dropped; each piece and
  alternative of each pattern dropped, template patterns included; each memo clear removed), both
  copies broken (the source module's re-export and `dist/`). Of the 2,422 breaks, 2,272 fail a
  comparison the test file makes, 43 make the reference loop (the file never ends) and 107 change no
  answer: each of those was searched for a call the two would answer differently, and none was found.
- **A third set, by rule, from pieces neither earlier set broke.** 180 breaks, 45 a module: 153
  fail the file, 3 make the reference loop, 15 change no answer, and 9 showed inputs the file
  lacked, each now a written case: a context that hands out a file's text but not its lines (with
  LF and with CRLF text), in a Scala value parameter, in Python written stubs and in a Swift leaf
  (`swiftExtendedConformances`); C# parameter names that begin with an underscore; a modifier
  followed by a tab or a line feed; a Go receiver written without a space before its type; a Java
  annotation whose name begins with an underscore; a decorator's dot followed by a tab, a space or
  a form feed; a decorator written over several lines.
- **Planted faults**: twenty slips the port could make, one at a time in a scratch copy of the crate,
  each built into its own binary and run through the whole test file but its time test: a bracket
  matched across a `;`, `->` closing an angle list, a C++ default lost, the Scala import test
  matching a longer name, a view's memo answered from its base, a memo kept past a sync, keep
  answered as a copy, a retarget that sets a field it should keep, an overload count off by one, C#'s
  `String` and `string` told apart, a Swift extension taken for its type, a nested type reachable
  bare from outside, `nameIndex`'s word test without `$`, the Go receiver's optional name never
  tried, `looseType` dropping an unmatched `>`, Swift block comments not nested, a Swift string's
  escape taking a line end, decorators read 23 lines up, a `<` after `]` opening no type arguments,
  the qualifier window one unit short. All 20 are refused. The escape taking a line end passed the
  first round (no head held a backslash before U+2028, U+2029 or a lone CR); the Swift readers' heads
  now do, and it is refused.
- **Growth** (`resolve-seam-gates-proof.mjs growth`: each reader on its worst shapes at 100,000,
  400,000 and 1.6 million units, ms, the fastest of three for the port (inside the kernel) and one run of
  the reference, a size skipped once the last took past 20 seconds' reach; a one-core sweep beside
  other jobs, not under the heavy lock: read the ratios, linear is 16):

  | Reader | Shape | Port | Ratio | Reference | Ratio |
  |---|---|---|---|---|---|
  | `declaredTypeParameters` | nested `<` before the name | 0.41 / 1.76 / 7.33 | x17.7 | 7,864 at 100,000, the rest skipped | – |
  | `declaredTypeParameters` | a list of many parameters | 16.5 / 70.5 / 278.4 | x16.9 | 9.1 / 33.3 / 119.6 | x13.2 |
  | `declaredTypeParameters` | nested brackets after the name | 0.45 / 1.82 / 8.72 | x19.3 | 3.7 / 7.3 / 32.7 | x8.7 |
  | `declaredTypeParameters` | a head of 40 lines, one long | 1.09 / 4.32 / 18.77 | x17.2 | 2.1 / 12.1 / 33.7 | x16.1 |
  | `declaredTypeParameters` | C++ templates nested above | 0.50 / 1.88 / 7.70 | x15.3 | 1,790 at 100,000, the rest skipped | – |
  | `declaredValueParameters` | many value parameters | 8.4 / 34.9 / 140.5 | x16.7 | 4.3 / 17.6 / 113.5 | x26.3 |
  | `nameIndex` | the name everywhere inside words | 0.19 / 0.70 / 2.72 | x14.7 | 2.0 / 3.4 / 14.1 | x7.0 |
  | Scala import test | imports inside one open brace | 1.56 / 6.61 / 29.32 | x18.8 | 981 / 13,726, the last skipped | x14.0 for 4 |
  | Scala import test | a run of dots after an import | 0.85 / 3.42 / 15.48 | x18.2 | 0.28 / 1.33 / 3.82 | x13.7 |
  | C++ default's type | words then an angle | 0.42 / 1.58 / 8.36 | x19.9 | 6.5 / 24.6 / 131.1 | x20.2 |
  | `splitParameters` | many parameters | 0.96 / 3.81 / 16.19 | x16.9 | 2.1 / 8.6 / 28.8 | x13.8 |
  | `stripAnnotations` | many annotations | 0.63 / 3.13 / 10.87 | x17.4 | 17.8 / 56.2 / 204.2 | x11.5 |
  | `normalizeType` | a run of `$` and words, no dot | 1.17 / 4.68 / 20.51 | x17.6 | 25,928 at 100,000, the rest skipped | – |
  | `normalizeType` | a long qualified name | 0.91 / 3.62 / 15.71 | x17.3 | 0.9 / 4.6 / 21.7 | x23.7 |
  | `looseType` | nested angles | 0.21 / 0.86 / 3.41 | x16.2 | 8,377 at 100,000, the rest skipped | – |
  | `blankCsharpTrivia` | strings and comments | 0.43 / 1.74 / 7.04 | x16.5 | 5.4 / 17.9 / 98.9 | x18.5 |
  | C# parameter list | a head of attributes | 0.63 / 2.39 / 10.33 | x16.4 | 2.4 / 16.3 / 117.5 | x49.8 |
  | `parameterType` (Java) | many `[ ]` pairs | 1.12 / 4.56 / 21.59 | x19.2 | 2.1 / 12.2 / 118.8 | x57.2 |
  | `isOverloadStub` | a decorator line of dots | 0.73 / 2.95 / 12.51 | x17.1 | 0.52 / 1.88 / 22.03 | x42.7 |
  | `blankSwiftCommentsAndStrings` | quotes never closed | 1.75 / 7.05 / 29.72 | x17.0 | 9.1 / 16.0 / 88.8 | x9.8 |
  | `declaresExtension` | a head of quotes never closed | 0.16 / 0.65 / 3.38 | x21.0 | 1.4 / 8.0 / 60.5 | x44.8 |
  | `declaredSupertypes` | a clause of many types | 9.4 / 43.9 / 154.6 | x16.4 | 11.5 / 44.3 / 215.6 | x18.8 |
  | `declaredSupertypes` | many `>` before no brace | 0.88 / 3.54 / 14.43 | x16.3 | 2.9 / 11.4 / 39.0 | x13.3 |
  | `GENERIC_ARGS` | pairs never closed | 0.21 / 0.85 / 3.28 | x16.0 | 1.5 / 4.9 / 24.0 | x16.5 |
  | `extendedPath` | a long path | 2.18 / 8.53 / 36.84 | x16.9 | 2.4 / 9.4 / 40.5 | x16.9 |

  The port is linear on every shape (x14.7 to x21.0 for sixteen times the text). **The reference is
  not linear** on: nested `<` before a name and nested `template <` above a C++ head (each list
  re-read per level), an open brace holding imports (the Scala test from each import), a `$` run
  (`normalizeType`), nested angles (`looseType`, a pass per level), and grows past linear on a C# head
  of attributes, Java's `[ ]` pairs, a decorator line of dots, a Swift head of unclosed quotes (x42 to
  x57) and many value parameters (x26). Not fixed here. The test file holds eighteen shapes at
  250,000, one million and four million units to ten times a step and five seconds: a step or a bound
  over its limit is measured again with the size before it until it is not, six times more at most,
  and judged by the least of each (a pause of a loaded machine passes; a reader gone quadratic does
  not).
- **Speed** (reported, not a gate; a whole index, `codegraph init`, route on against off, three rounds
  interleaved, medians, one-core sweeps beside other jobs): typelevel/cats off 6,936 ms, on 7,642;
  colinhacks/zod off 7,154, on 6,743; the Composable Architecture off 4,492, on 5,110. The rounds spread
  over two seconds on the shared machine; the crossing per gate call is the interim price, which the
  per-reference pipeline removes.
## Pascal's scope rules

`src/resolution/pascal-scope.ts` is how a Pascal or Delphi name finds its routine: names written
without parentheses (`{call}`, `{read}`, `{ref}`, `{recv}`, `{args}` references, chains typed link by
link, assignment targets), calls the compiler or the System unit gives meaning to, `inherited` calls,
bare calls to nested routines, calls through class and record helpers, `with` subjects, overloads by
argument count, `{$ifdef}` blocks, and the result gate that keeps a call from landing on data or out of
scope. It is ported whole in `resolve/pascal_scope.rs` (the entry points, classes, ancestors, helpers,
units, includes and `uses`), `resolve/pascal_with.rs` (the scope lookup of a bare name, dotted names,
`with` statements, a routine's own declarations, declared types, the result gate),
`resolve/pascal_text.rs` (every pattern and reader of a text, by hand) and `resolve/pascal_fast.rs` (the
port's own indexes, below); `resolve/pascal_steps.rs` holds the debug steps.

### What is routed, and each gate

| Function | Form | Gate (the reference's own first refusals) | `notMine` |
|---|---|---|---|
| `isPascalParenlessRef(ref)` | `routedOnReference` | Pascal, `references` | `false` |
| `matchPascalParenlessRef(ref, ctx)` | `routed` | `PARENLESS` holds of the name | `null` |
| `isPascalSystemCall(ref, ctx)` | `routed` | Pascal, `calls`, the name lowercased is a System name | `false` |
| `matchPascalSystemCall(ref, ctx)` | `routed` | none (it refuses nothing before its scope lookup) | `null` |
| `isPascalInheritedCall(ref)` | `routedOnReference` | Pascal, `calls` | `false` |
| `matchPascalInheritedCall(ref, ctx)` | `routed` | `INHERITED` holds of the name | `null` |
| `matchPascalNestedCall(ref, ctx)` | `routed` | Pascal, `calls`, a bare name (`/^[A-Za-z_]\w*$/`, `isBareCall`'s first test) | `undefined` |
| `matchPascalHelperCall(ref, ctx)` | `routed` | Pascal, `calls`, a `.` after the name's first unit | `undefined` |
| `gatePascalCall(result, ref, ctx)` | `routedGate` | not an `inherited` call (`isPascalInheritedCallReference`, its first statement) | the result itself |

The reference module renames each to `…Reference` and calls the references among themselves
(`gatePascalCall` asks `isPascalInheritedCallReference`); the routed names are the module's exports the
resolver imports. The resolver calls them nine times in `index.ts`: the gate in `resolveOneIn`,
the eight in `resolveOneInner`, both run by `resolveOneWith` while `this.context` is the view
`resolveOne` chose (the mock-free view or a class-expression-free one): each function is handed that
view, and the port reads through it.

### What it reads outside itself

- The context, the members the reference asks with the arguments it asks them with:
  `getNodeById`, `getNodesByQualifiedName`, `getNodesInFile`, `getNodesByKind`, `iterateNodesByKind`,
  `getNodeNamesOfKinds`, `getAllFiles`, `getNodesByName`, `getNodesByLowerName`, `getFileLines` (else
  `readFile` split at `/\r?\n/`), and `rememberNode` (an effect, below). Not always in its order or as
  often: `helperMemberNames` reads the whole class iteration and then one `getNodesInFile` a file (the
  reference one a helper as it iterates), a kind's iteration is taken whole before it is read, a file's
  lines are asked once a run, and the port's indexes ask when they are built. Each is a read of the
  index, so neither changes an answer.
- The name matcher's `declaredSupertypes`: every class this module hands it is a Pascal node (each comes
  from `pascalNamed`, a Pascal-filtered qualified-name lookup or a Pascal helper), so only its Pascal
  branch is reachable: `=\s*class\s*(?:sealed|abstract)?\s*\(([^)]*)\)` on the class's first three lines,
  each name the last piece of the name split left to right at `::`, `.` and `\` (so `A:::B` gives `:B`), `metaclass` and `object` left out. Ported in
  `pascal_scope.rs` (`declared_supertypes`), with the name matcher's memo `DECLARED_SUPERS` beside the
  module's (both dropped in the same `clearCaches` block); a class of another language defers. No host
  helper.
- `PASCAL_SYSTEM_NAMES`: the extractor's own table in the kernel (`pascal.rs`, `SYSTEM_NAMES`, 154
  names); the test file holds it equal to the TypeScript set, in the set's order.

### `rememberNode`

The resolver puts the node it is handed into its node cache when the cache holds none of that id, so a
later `getNodeById` of the id answers that very object. The port returns each call as an effect
(`Member::RememberNode`, the node as `{"$node":[handle,index],"id":…}`) in the reference's order; the
route performs it when the kernel answers (`performEffects`: the very object the route encoded, else the
context's row of the id), and check mode wraps the context's `rememberNode` around the reference's run
(recording each id and calling it) and around the kernel's (recording, not calling) and compares the ids
in order with the kernel's effects (`rememberedDifference`, the one helper every form of the route
uses). A run that defers makes no effect. Within one call the reference reads `getNodeById` of a node
it has just remembered (`pascalOverloadFor` after a helper's member or a `with` subject's): the port
reads it before the effect is made, which answers the same node; a context that answers null for an id
the run remembered defers the call (counted under its own reason in the stats line's `defers`). The
test file holds both: the node read back within the call, and a context whose `getNodeById` answers
only what was remembered.

### The memos

| Reference memo (`MEMOS`, per context object) | What it holds | Notes |
|---|---|---|
| `named` | the Pascal nodes of a lowercased name | |
| `inScope` | a bare name's first declaration from a class and file | |
| `nestedInScope` | the nested routine a name reaches from a routine | keyed without the reference's line: the first reference decides (a quirk, kept) |
| `classOfRoutine`, `classByQn`, `classByName` | classes | |
| `ancestors`, `inheritedChains`, `hierarchy`, `wholeHierarchies` | hierarchies | |
| `usedFiles`, `ownFiles`, `unitFileSets`, `unitFiles`, `includes`, `includers`, `usesIncludes`, `interfaceNames`, `projectFiles`, `unitsByName` | units and include files | |
| `memberTypes`, `procedural`, `keywords`, `defaultProperties` | declared types | `defaultProperties` set to null while it is read |
| `headerClasses`, `outlines`, `conditionDepths`, `withOutlines`, `nestedSpans` | per file | |
| `subjectTypes` | a `with` subject's type | keyed by file, statement and subject, without the reference's line or routine: the first reference decides (a quirk, kept); null while it is typed (a cycle answers null) |
| `routineNames`, `routineNodes`, `routineQns`, `genericTypes`, `helpers`, `helperNames`, `helperMembers` | the rest | |
| name matcher's `DECLARED_SUPERS` | a class's declared supertypes | dropped by `clearNameMatcherMemos`, the same block |

In the kernel they are `PascalMemos`, kept per session and view (`Session::pascal_memos`, one per
context object as the reference keeps one per object): the resolver's own context's go when
`clearPascalScopeMemos` runs (`dropKernelPascalMemos` → `resolveDropPascalMemos`), every view's when the
resolver drops its views (`releaseKernelViews` → `resolveDropPascalMemosExcept`, the same moment the
reference's view objects become unreachable), never with the epoch (which also moves at `warmCaches`
and `adoptProjectScans`, where the reference keeps its memos) and never in the byte budget. A context
that keeps nothing (no resolver made it) defers: the reference would keep its memos for that object's
life. A run that defers takes out what it put in (a journal of the run's inserts), so the reference,
which answers that call, is the only one to fill its keys.

Two memos of the reference are history, a value the first reference to ask a key decides:
`subjectTypes` (keyed by file, `with` statement and subject, not by the asking line, routine or class,
and a cycle guard's null while the subjects around it are typed) and `nestedInScope` (keyed by caller,
header and name, not by the line, whose `declaredForward` and "declared below" tests read it, nor, from
a routine node, by the file). The port keeps both exactly, and its `OuterMember` (the first member of
the subjects from one on) is built on `subjectTypes`, so history too. While every call of a view is the
kernel's, or in check mode both engines', the histories are the same. A deferral parts them: the
kernel's journal takes its entries out while the reference keeps its own (check mode), or the kernel's
answers never reached the reference's memo (route on). So the first Pascal call of a view the kernel
does not answer (a deferral, a failure, a result the kernel cannot hold, or in check mode a reference
that threw before the kernel ran) hands the view over (`handOverPascal` in kernel-route.ts, `resolvePascalHandOver`):
with the route on the kernel answers the view's entries of the two memos (after its rollback) and the
reference's memos of that context object adopt each key they do not hold (a node by its id through the
context; every instance of the module adopts, since a test that compiles the module again to reach its
internals makes a second one over the same route) before the reference answers the call; in either mode the view is marked, and every later
Pascal call of it defers under its own reason ("the view's Pascal history went to the reference"), so
the reference, which now holds the whole history, answers them all, and check mode compares no later
call against a kernel history that lost a run. The history is exported once a view; each later call of a handed-over view defers and asks again, and gets none. The mark goes with the view's memos
(`clearPascalScopeMemos`, `releaseKernelViews`). The tests ("the history memos after a deferral") run
the same references in both orders, a kernel answer then a deferral, a deferral then a call of the same
key, and the gate after a deferral, each with the route on and in check mode, deferring two ways (a
name outside ASCII, a node on line 0).

Every other memo, of both engines, is a function of its key: each is keyed by everything its value
reads (a file, a node id, a class id with a name and a calling file, a unit and a name), reads the
index and other memos of the same kind only, and has no cycle guard a different first caller could trip
(`defaultProperties` sets null first, but nothing below it reaches it again: it asks `valueTypeOf`
unindexed, which names a class and never a default property). The list, reference then port:
`named`, `inScope` (class, file, name: `memberOfSelf`, the file's own and used units), `classOfRoutine`,
`classByQn` (file, qualified name), `ancestors`, `inheritedChains`, `usedFiles`, `classByName` (file,
name: the alias walk reads no memo), `unitFiles`, `hierarchy`, `memberTypes`, `keywords`, `procedural`
(the depth starts at 0 from the memo), `headerClasses`, `outlines`, `conditionDepths`, `unitFileSets`,
`includes`, `includers`, `ownFiles`, `routineNodes`, `routineQns`, `withOutlines`, `nestedSpans`,
`wholeHierarchies`, `helperMembers`, `defaultProperties`, `usesIncludes`, `interfaceNames`,
`routineNames`, `helpers`, `helperNames`, `unitsByName`, `projectFiles`, `genericTypes`; the port's
`DeclaredSupers` and its indexes (`RoutineUpto`, `LineWords`, `SpansIndex`, `Declaring`,
`OverloadSets`, `GateOverloads`, `UsedIndex`, `HelperVisible`, `UnitDecl`, `AnyNested`, `UsedDecl`,
`NearestHelper`, `HelpersSeen`, `ForwardIndex`, `KeptIndex`), each built from a file, a project list or
a key's own lookups.

The port's own indexes (`pascal_fast.rs`) live in the same memos and are pure functions of what they
were built from, never observable: a file's routine headers with the last routine header at or before
each (`routineHeaderAt` reads the list from its start for each reference); a file's words by line, and
per name the lines on which a routine's own declaration of it holds (`localTypeText`,
`declaredAsLocal`, `declaredInRoutine` read every line from the routine's header to the reference for
each reference), with the nested routines' spans as a merge-sort tree of their ends; overload sets with
their ranges and, per argument count, the first routines each choice takes (`gatePascalCall`,
`pascalOverloadFor`, `overloadByArity` filter the whole set and read each one's parameters for each
call); the used units' places by file (a name is looked up only in the used units that declare
something of it, in the same order); `unitDeclaration` per unit file, name and calling file, and
whether any routine of a name is nested (the reference filters the name's nodes for each call);
`helperVisible` per helper and file; and, per `with` subject and name, the first member the subjects
from it on hold (the subjects after one are the same whatever reference reaches it: a statement's
parent ends where it ends or later), not kept when a subject on the way is being typed. The line
readers were held to the reference's own loops: `pascalFastSlow` answers every line of every file with
the index and with the loop (the `FORCE_SLOW` switch), for each name the file writes.

The reference types the subjects around a `with` subject by recursion, one level a subject; the port
follows it while fewer than 400 are being typed within one another and defers past that (real code
nests a few; the 10,000-deep shape of the growth test defers, see "Open").

### Writes

- The reference object: no function writes to it. The record's write list stays empty; check mode
  compares the object after each side all the same.
- The result: `gatePascalCall` answers the result it was handed, null, or a spread of it with
  `targetNodeId` (and `confidence`, `resolvedBy`) replaced; the other fields are the result's own.
- The context: `rememberNode` (above), ten call sites.
- The memos: above.

### Patterns and readers

Every pattern and every reader of a text is by hand (`pascal_text.rs`, `pascal_with.rs`), none through
the regex layer: several hold a lookbehind or a lookahead (no tier-1 form), two run under `m` on texts
that may hold `\r` (the backup tier, which has no step budget), and many read more than their text in
V8. Each function's comment says why its reading is the specification's (a greedy run followed by a
unit it cannot hold; the real choices tried in the engine's order; the leftmost start). The patterns
built from a name (`\b${name}\b`, `declaredAsLocal`'s, `declaredInRoutine`'s, `localTypeText`'s two,
`declaredTypeText`'s two, `valueTypeOf`'s array property) are matched by hand with the name as a
literal (`Lit`); a name outside ASCII would be compared through V8's canonicalization under `i`, which the
port does not read, so such a call defers. Nothing here reads the V8 version; `toLowerCase` of a name
outside ASCII reads the running Node's case tables (`jsstring`) and defers without them.

The readers, 67 of them, each a debug step (`pascal:<reader>`) the readers proof
(`scripts/resolve-pascal-readers-proof.mjs`) holds against the reference's own expression, function
against function: the eight comment strippers, the paren-less and `inherited` names, parameter groups,
ranges, types and names, `needsArguments`, `conditionDepthAfter`, the header list and its forward
and type readers, the type-text readers (array and generic elements, casts, helpers, class parents,
supertypes, default and array properties, routine types, aliases, routine keywords), includes and
`uses` clauses, directives, trivia, `with` statements, subjects and links, a routine's own
declarations, declared types, `wordMatches`, `pascalCallArgumentCount`, and the small ones (`isIdent`,
`isDotted`, `doubledQuote`, …). Each held to the reference over the thirteen projects' 6,650 Pascal and include files: every file as written, with CRLF and with LF, and three damaged copies of each (cut short, a unit removed, a token inserted); every text of up to a few tokens of each reader's vocabulary with every gap between them (nothing, a blank, a line feed, CRLF); and 20,000 random texts, odd units among them (lone surrogates, NUL, U+2028 and U+2029, a BOM, a no-break space, `İ`), 370,709,918 cases in all with no difference (from 121,592 cases for `includesIn` to 19,884,748 for `wordMatches`; `scripts/resolve-pascal-readers-proof.mjs` prints each reader's count).

### Quirks kept

The modules' comments list them; in short: `subjectTypes` and `nestedInScope` answer the first
reference's answer for every later one with the same key (neither key holds the reference's line);
`//.*$` without `m` strips nothing where a lone `\r`, U+2028 or U+2029 follows on the line, and
`'(?:[^']|'')*'` with no closing quote ends after the first quote of the last `''` of its run;
`pascalCallArgumentCount` reads a string to the end of what it has read so far (lines appended
included) and resumes past the next line's line feed, counts a place past the text as an argument
(`/\s/.test(undefined)` is false), takes no `(` at the end of what it has read as a comment opener
when `*` starts the next line, and searches up to 40 more lines; `withSubjectsAt` reads 2,000 units
after `with`; a header line is one whose first unit, with `| 0x20`, is one of `cdefiop`;
`routineHeaderAt` of a NaN line is the file's last routine header; `declaredTypeText` and
`aliasedTypeText` throw for a node on line 0 (the port defers); `helper\s*for` holds of
`helperfor` and `array\s*of` of `arrayof`; a cast subject is read from its end (the trailing
`[\w.]` run, then `as` between blank runs); `typeOfText` follows aliases three deep and
`classThroughAliases` 1,000 keys; a unit whose `unit` header the parse lost is named by its file name
less its last four units; `includerOf` ranks a file by `lastIndexOf('/', n - 1) * 1000 + n` (at
`n = 0` the search reads index 0 alone); `needsArguments` ends the list at the first `)` that brings
the depth to 0 and splits at every `;`; `declaredForward`'s indent counts every `\s` unit;
`groupNames` reads `constref` only where `const` is not followed by a word boundary;
`scanInterface` takes an `{$else}` with no open `{$if}` to the include branch, and a word after
`procedure` or `function` in the interface as a name even when it is `implementation`;
`/^t\w*(?:event|proc|method|callback)$/` is read on the lowercased name; owners compare
lowercased.

### How it was proven

Check mode (`scripts/resolve-parity.mjs`, `CODEGRAPH_KERNEL_RESOLVE=check`) over thirteen Pascal
projects, Delphi and Free Pascal (counts of their Pascal and include files): forms applications
(HeidiSQL, 44 forms; DelphiMVCFramework, 156), Lazarus projects (BGRABitmap, 142 project files;
CudaText, 26 Lazarus forms), `{$ifdef}`- and include-heavy code (mORMot 2, 8,787 conditions and 664
includes; Indy, 8,131 and 724), `with`-heavy code (mORMot 2, 8,354), helpers (Pascal Script, DWScript,
skia4delphi, BGRABitmap), generics (DWScript), files that are not UTF-8 (HeidiSQL 85, SynEdit 67, Indy
56, DWScript 22), CRLF and LF files mixed in one project (DWScript 1,832 and 665, mORMot 2 237 and
370), and JsonDataObjects, DUnitX, Virtual-TreeView. Every call of the eight compared, none deferred, no difference and no gate
violation; four of them (HeidiSQL, mORMot 2, DWScript, Indy) again with three resolver workers, the
same. Answers per function, all projects:

| Function | Answered | Results | Nulls / trues |
|---|---|---|---|
| `isPascalParenlessRef` | 298,580 | | 294,466 true |
| `matchPascalParenlessRef` | 294,466 | 64,100 | 230,366 |
| `isPascalSystemCall` | 131,951 | | 131,905 true |
| `matchPascalSystemCall` | 131,905 | 978 | 130,927 |
| `isPascalInheritedCall` | 546,142 | | 9,388 true |
| `matchPascalInheritedCall` | 9,388 | 5,086 | 4,302 |
| `matchPascalNestedCall` | 257,932 | 19,549 | |
| `matchPascalHelperCall` | 146,915 | 3,769 | |

The port counts each answer by the branch that gave it (`stats.branches`, the parity script's table):
every branch of the eight above fifty on the projects but two, `with: a cast subject` (5) and
`with: an indexed element` (12), which the test file's projects reach, as they reach every branch
(its branch test fails on one no project there answers through).

`gatePascalCall` until it is routed: `scripts/resolve-pascal-gate-replay.mjs` records every input
the resolver hands it while each project is indexed with the route off and answers each with the
reference and the port's debug step: 306,770 calls on the thirteen projects, 262,746 kept, 34,399
moved to another node, 9,625 null, 34,649 nodes remembered, no difference and no deferral. Its
branches: what the scope declares first 17,071, a nested routine 10,993, a bare call out of every
scope 8,281, a call to data 6,422, an inherited call 5,086, an overload among units 2,250, a helper
in scope 1,264, a helper out of scope 278, a parameter or local of the caller 2 (and the test file's
projects).

The port's own line indexes against the loops they replace (`--fastslow`, `pascalFastSlow`): `routineHeaderAt`, `localTypeText`, `declaredAsLocal` and `declaredInRoutine` at every line of 304 files of the thirteen projects (up to 25 a project, each under 60 KB, as written and with CRLF), for 24 names each file writes: 9,414,078 questions, no difference.

The test file (`__tests__/kernel-resolve-pascal-scope.test.ts`) runs alone: 179 tests, all passing in three runs in a row. Check mode
and the gate replayed over the projects the reference's own suites index (94, captured in
`fixtures/kernel-resolve/pascal-scope-projects.json`) and six written ones, as written and with CRLF
(the two slowest tests, about 4 s each loaded, 120 s allowed); every routed function and the gate on
every reference of the written projects and its odd copies (no routine node, the name lowercased and
uppercased, line 0, past the end, fractional and NaN lines and columns), on contexts as the resolver
gives them, with CRLF, without `getFileLines`, and from no routine node, a class of another language
of each Pascal class's name first; every reader against the reference's; the memos across a sync
on one resolver; `rememberNode` within one call and a context that answers null; route on, off and
check giving the same graph; the System names; every branch answered; and growth, three sizes of
every reader shape and of eight project shapes (four for a unit using n units) through `time:pascalRunAll`, a step judged by the
least of three runs when it is over ×10. Its written projects reach every branch the projects
leave under fifty.

Breaks of the compiled reference (`dist/resolution/pascal-scope.js`), one at a time, the test file
alone against each: 240 drawn from every mutation of an operator, a comparison, a logical operator,
an `!`, a number, a regular expression, a string, an array element, an `if`, a ternary, a `break`,
`continue` or `return`, and a statement that remembers or memoizes, at least one in each of the
module's 136 functions. 216 of the 240 are seen (one by the test file never finishing). Each of the
others changes no answer: a memo not kept or not read (`usedUnitFiles`, `ownUnitFiles`,
`includesOf`, `ancestorsOf`, `headerRoutineAt`'s `?? []` after `headerClassAt` always sets it,
`routineKeyword`'s `?? null`, whose callers compare with strings); the compiled `(0, f)(x)` with
another number (`clearPascalScopeMemos`, `hierarchyInProject`); bounds no input reaches
(`pascalCallArgumentCount`'s last line, where the text past it holds no `)`, `}`, `*)`, `>` or `'`;
`find`'s match at 0, as every search starts past a unit read; `blanks` at the text's end, where
`/\s/.test(undefined)` is false; a nested routine's owner of length 0; a closing bracket at 0;
`withStatementsAt`'s halving, where `lo` stays 0 until the statement is found and the search reads
down to the same one; `memberInHierarchy` with no candidate); every node the extractor hands has an
end line, and every routine with a result a `returnType` (`typeOfMember`'s two patterns, the
fallback, never match a signature that ends at `)`); `escapeRegExp`'s `^` (the texts it escapes are
names); a dotted call's dot first (`matchPascalHelperCall`: the receiver's links are null either
way); `subjectLinks` restarting at a generic's unclosed `<` (the head name again, no `.`: null);
`routineNames` never kept (past the early return only routines answer, and a routine of the name
would be in the set); and two the parser never builds an input for (`declaredForward`'s joining
blank before a continuation line that starts with `forward;`, and `declaredTypeText` read past a
file that ends a declaration with a comma: neither text declares a node there).

A review then broke the compiled reference 549 more ways of its own choosing, none taken from the 240. The test file as it first stood saw 338 of them; it was widened with a written case for each shape it had missed, and now fails on 548. The one left changes no answer: it makes the includer's nearness count the characters two paths share instead of the folders, and a longer shared start holds every slash of a shorter one, so the two counts order paths alike; only a path that starts with a slash and shares nothing could differ, and the index holds relative paths.

Planted faults of the port (each alone, the crate built apart, `CODEGRAPH_KERNEL_PATH`), the test
file run against each:

| Fault | Tests failed |
|---|---|
| the unit's own declaration before the class's ancestors | 6 |
| used units read first to last | 5 |
| owners compared with their case | 12 |
| a helper out of scope taken | 4 |
| a chain typed by the link's name, not its declared type | 6 |
| a unit's routine taken before its data of the name | 5 |
| an argument count one short | 10 |
| a default parameter counted as needed | 7 |
| `inherited` reaching the class's own method | 8 |
| a nested routine visible from outside its routine | 5 |
| `{$ifdef}` never closing | 6 |
| a `with` statement's first subject missed | 7 |
| `rememberNode` skipped | 13 |
| every view's memos the base context's | 2 |
| the memos kept past `clearPascalScopeMemos` | 1 |
| the reference's null answered as undefined | 5 |
| a null `getNodeById` of a remembered node answered | 1 |
| `//.*$` stripped to the next line terminator (the reference strips nothing when one follows) | 1 |
| the subject memo keyed by the reference's line | 5 |
| the nested-routine memo keyed by the reference's line | 6 |
| a header's name read past `(`, `:` or `;` | 10 |
| the last overload of the exact count taken, not the first | 3 |
| a bare call compared with its case | 12 |
| the reference's own loops where the port keeps an index (`FORCE_SLOW`) | 1 (growth) |
| the outer subjects' member kept by name alone | 5 |
| a unit's declaration kept without the calling file | 5 |
| a doubled quote read as a string's end and a new start | 0 |

The last changes nothing: `pascalCallArgumentCount` reads `''` inside a string as an end and a new
start, which reaches the same place, and a string's units are never counted.

Growth (`scripts/resolve-pascal-growth.mjs`): generated projects of three sizes per shape, indexed
once with the route off while every reference this module is handed and every input of the gate is
recorded; then each routed function on every reference and the gate on every input, through the
reference and through the route (the kernel, one crossing a call), on a fresh resolver, the least of
three interleaved runs. Milliseconds, all functions together, at the three sizes (references ×4 a step):

| Shape | Sizes | Reference | Port |
|---|---|---|---|
| a unit of n routines | 1k / 4k / 16k | 25 / 97 / 416 | 79 / 323 / 1,440 |
| one routine of n lines | 6,250 / 25k / 100k | 9 / 38 / 145 | 107 / 366 / 1,563 |
| n routines nested in one | 625 / 2,500 / 10k | 9 / 38 / 156 | 26 / 95 / 395 |
| `with` n deep | 625 / 2,500 / 10k | 1 / 3 / 9 | 9 / 40 / 129 |
| a hierarchy past `MAX_HIERARCHY_DEPTH` (12 levels), n calls | 1k / 4k / 16k | 142 / 1,826 / 29,847 | 54 / 188 / 815 |
| n overloads of one name | 625 / 2,500 / 10k | 11 / 165 / 2,830 | 10 / 36 / 174 |
| a unit using n units | 125 / 500 / 2,000 | 11 / 76 / 771 | 16 / 66 / 348 |
| calls on one line of n bytes | 64 KB / 256 KB / 1 MB | 17 / 58 / 241 | 188 / 661 / 2,761 |

The port grows with the references in every shape (×13 to ×22 for ×16 references, function by
function; `matchPascalSystemCall` on a unit using n units takes 8.0 ms at 500 units and 36.0 ms at 2,000, ×4.5 for ×4). The reference does not in three: the gate on the hierarchy (×224: a call whose target is not
the name's first declaration in scope reads every line from its routine's header down to it, for
`declaredAsLocal`), `matchPascalSystemCall` and `matchPascalNestedCall` on the
overloads (×221, ×302: each call filters every node of the name, in `unitDeclaration` and in
`nestedRoutineInScope`'s first test) and the used units (×128: the used
units looked through one by one, last first). The port's indexes above are what keep those linear.
Per call the port costs more than the reference where the reference's answer is cheap (one crossing
a call, a few microseconds).

Speed: the two largest projects indexed whole (`codegraph init`), the route on against off, three
runs interleaved, under the machine's heavy lock (a timed step; this work's own test runs ran during its first
two minutes): mORMot 2 off 14,029 / 14,095 / 12,180 ms, on 17,003 / 14,705 / 13,716 ms, medians
14,029 and 14,705 (+4.8%); DelphiMVCFramework off 11,174 / 11,358 / 10,975 ms, on 13,700 / 11,908 /
12,289 ms, medians 11,174 and 12,289 (+10.0%). The route costs a crossing a call, and most of these
calls are cheap in the reference (a gate refusing, a name no routine has); where the reference reads
more than its text (growth, above) the port is faster.

### Open

- `with` subjects typed within one another past 400 defer (the reference recurses one level a
  subject; real code nests a few).
- The reference's own non-linear shapes (growth, above) stay the reference's.
- `includerOf` (both engines, reported, not changed): for each include file asked about, every Pascal unit of the project is read and sorted by the path it shares with that file, so the cost is the count of units for each include file, quadratic when both grow. `includesOf` is memoized per file and reads that file's lines and the project's files of each included name, so it is not on this list.

### `gatePascalCall` in the gate form

`gatePascalCall` is routed by `routedGate` (above, "The gate form, and the seam gates"):
`gatePascalCallReference` is the reference, and the route's gate is its first statement, the one
refusal that reads the reference alone (an `inherited` call keeps the result it was handed: Keep with
no crossing). Of the result it reads the target alone (its target's node, `pascalOverloadFor`'s
overloads) and writes a spread of it with `targetNodeId`, and with `confidence` and `resolvedBy` where
the scope's declaration sets them; the port (`pascal_steps::gate_outcome`, on
`pascal_with::gate_pascal_call`) answers Keep where the reference returns the result itself, Null, or a
Retarget carrying the spread's three fields (the result's own where it keeps them, so the spread the
route makes is the reference's, key for key). Its `rememberNode` calls ride as effects, performed by
the same `performEffects`, and `checkedGate` records and compares them in order with the helpers
`checked` uses (`recordingRemembered`, `rememberedDifference`). Its memos are the Pascal scope's, per
session and view. The debug step (`debugResolvePascalGate`, `runKernelPascalGate`) stays: the test
file and `scripts/resolve-pascal-gate-replay.mjs` hold it to the reference on the resolver's own
inputs, the replay now through the route in check mode.
## The rest of the import resolver

Four functions of `import-resolver.ts` were in the kernel before this package (`resolveImportPath`,
`extractImportMappings`, `extractReExports`, `resolveViaImport`). The rest the resolver calls
(index.ts) is ported here, in `resolve/import_rest.rs` and `resolve/import_rest_python.rs`:

| Reference | Port | Form | Gate (first refusals that read the reference alone) |
|---|---|---|---|
| `resolveJvmImport` | `resolve_jvm_import` | `routed`, `null` | an `imports` reference of Java or Kotlin whose name has a `.` past its start and does not end `.*` |
| `resolvePhpImportedStaticCall` (`phpOwnMethods`) | `resolve_php_imported_static_call` | `routed`, `undefined` | PHP, `calls`, the name `/^(\w+)\.(\w+)$/` |
| `resolvePhpQualifiedClassRef` (`PHP_CLASS_NAME_REFS`) | `resolve_php_qualified_class_ref` | `routed`, `undefined` | PHP; a call written `Ns\Class.m` (not `(new …`), or a class-name kind whose name holds a `\` |
| `resolveTsQualifiedTypeRef` (`typeQualifier`, `importedTypeMember`, `ownTypeMember`, `globalTypeMember`, `namespaceDeclaringFile`, `TS_JS_FILE`) | `resolve_ts_qualified_type_ref` | `routed`, `undefined` | `references`, a language of ES modules, a file `TS_JS_FILE` names |
| `reachesAmbientModule(ref, specifier, declaringFile, context)` | `reaches_ambient_module` | `routedJson`, with the reference | none: its first step (`declaringFileAnswers`) reads a package.json through the context |
| `isBoundToOutOfRepoImport(ref, context, target?)` | `is_bound_to_out_of_repo_import` | `routedJson`, with the reference | no `::` and no `.` in the name, and Rust, Python or a language of ES modules |
| `importBindingTail(ref, context, readContext)` (`pythonImportBindingTail`, `localTypeBinding`, `isProjectPythonModule`, `projectFolderSuffixes`, `namesOwnConfigModule`, `MEMBER_RECEIVER`) | `import_binding_tail` | `routedJson`, with the reference and a second context | Python with an identifier; a language of ES modules with an identifier, or (but for an import) a direct member of one |
| `moduleDefaultExport(filePath, language, context)` | `module_default_export` | `routedJson`, no reference | none: the export walk asks the context first |
| `pythonRootFingerprint(context)` | `python_root_fingerprint` | `routedJson`, no reference | none |
| `pythonReopenScope(context, changedFiles)` | `python_reopen_scope` | `routedJson`, no reference | none |
| `pythonScriptModuleScope(context, editedFiles)` | `python_script_module_scope` | `routedJson`, no reference | none |
| `pythonPackageImporters(context, initFiles)` | `python_package_importers` | `routedJson`, no reference | none |
| `isLuaRequireRef`, `isJsFamilyFile`, `isModuleBindingName` (`IDENTIFIER`), `pythonModulePath`, `LAST_NAME_KINDS` | leaves (`is_lua_require_ref`, `via_import_exports::is_js_family_file`, `is_module_binding_name`, `python_module_path`) | not routed: a crossing would cost more than the function | — |

What they reach outside the module, ported with them: ambient-modules.ts' `declaringFileAnswers`,
`isInModuleBlock` (with its `otherBlocks` memo) and `ambientModuleDeclares`; db/reference-tail.ts'
`moduleTail`, `moduleReferenceKeys`, `importPathKeys`, `pathStem`, `fileNameStem`; the name
matcher's `isPythonNameFromOutside`, `isInPythonModulePath` and `arrayElementType` (small; their
closures reach nothing else of the name matcher). Not in this package: the compile-database
readers (`loadCppIncludeDirsFromCompileDB`, `readCompileDbIncludeDirs`, `shlexSplit`,
`loadCppIncludeDirsHeuristic`, `CPP_COMPILE_DB_FILES`: they read the disk) and module-importers.ts
(it reads the database).

**Already in the kernel, called here**: `resolve_import_path_in` (one `Run` a call), `is_external_import`,
`find_exported_symbol` and `find_imported_export`, the namespace blocks and type members of
`via_import.rs` (`has_namespace`, `declarations_in`, `type_member_in`, `container_member`,
`innermost_block`, `types_first`, made `pub(crate)`), `pick_jvm_declaration` and `is_facade`, the
ambient-module readers (`scanned`, `reaches_program` made `pub(crate)`), `is_test_file`,
`import_lookup::imports_bound_to`, `python_modules::build_python_module_index` and
`python_module_index` (made `pub(crate)`; the index now also keeps its files in the `Set`'s order,
`file_order`, which `pythonReopenScope` walks), `jspath::posix`, `jsstring`.

### The JSON form of the route

The base's forms take a reference (`routed`) or three strings (`routedStrings`). The rest needs
a reference with one or two strings, a reference with an optional node, a reference with a second
context, strings in and a node out, and a context and a list of files in and a structure out. One
form covers them all, `routedJson(name, spec, reference)` (kernel-route.ts, its own block):

```ts
const reachesAmbientModuleRoute = routedJson<[string, string], boolean>('reachesAmbientModule',
  { withRef: true, gate, notMine: false, args: (s, d) => [s, d], answer: JSON.stringify, decode: (v) => v },
  (ref, context, s, d) => reachesAmbientModuleReference(ref!, s, d, context));
// called as reachesAmbientModuleRoute(ref, context, second /* or undefined */, ...args)
```

- **What crosses**: the reference, handed over as `routed` hands one (`resolveBegin`; `withRef:
  false` runs on a probe reference, serial 0); the arguments past the reference and the context as a
  JSON list (`spec.args`: a node as what the port reads of it, `{filePath}` for
  `isBoundToOutOfRepoImport`'s target); the answer as JSON (`resolveRunJson`, lib.rs: a tag, 0 a
  value, 1 `undefined`, 5 a deferral, then the text and the effects as `encode_strings` writes
  them). A `Map` crosses as `{"$map": [[key, value], …]}` and is read back into a `Map`; a node as
  `{"$node":[handle,index],"id":…}`, read back as the very object the route encoded while its
  array lives, else the context's row for the id (`nodeOfAnswer`).
- **The second context** is not JSON: the route keeps it in the run's frame (`Frame.second`) and
  hands it to the host helpers (a fourth argument of `HostHelper`). `importBindingTail` asks its
  `readContext` only through `jsReceiverTypeFile`, a host helper, which reads the second context;
  every other lookup is the first context's, as in the reference.
- **Off, gate, on**: as `routed`. A call whose reference does not match `withRef` (one given to a form
  without, none to a form with) defers. The arguments cross only when JSON carries them exactly (`fitArgs`):
  `null`, booleans, finite numbers but `-0`, well-formed strings, arrays with no hole and no other property,
  and plain objects (prototype `Object.prototype` or `null`, no symbol key, no cycle) of those. Anything else
  (`undefined`, NaN, an infinity, `-0`, a `Map`, a `Set`, a `BigInt`, a function, a class instance, a cycle)
  defers ("an argument the kernel cannot hold exactly"), and nothing throws out of the route.
- **`notMine`** is returned as it is, one value for every call the gate keeps back. An object there is one
  shared object, which a caller could change for every later call; none is returned today (every gate of an
  object `notMine` here is `() => true`), and a gate that can refuse needs a primitive or a frozen object.
- **Check**: both engines; the reference's `noteModuleConfigFile` recorded, the import memos'
  journal kept as `routed`'s check keeps it; the answers compared as JSON text (`spec.answer`: the
  whole answer, a `Map`'s key order and a list's order included; a node by its whole JSON); the
  reference object unchanged by either; the files noted compared as sets. A difference throws
  `KernelResolveDifference`. A call the gate keeps back is run through the reference, which must
  answer `notMine` (else a gate violation).
- **Registered** in `RESOLVE` and listed in `JSON_FORM` (mod.rs).

### Host helpers (the name matcher, until its packages land)

| Helper | Argument | Answer | Why a helper, not a port |
|---|---|---|---|
| `tsGlobalScope(file, ctx)` | the file | its `importAliases` as a list, `null` for an unreadable file (the port asks the set) | its closure is the global-scope scanner and the name matcher's own per-context memo |
| `isRustNameFromStd(ref, ctx)` | none | a boolean | Rust's `use` reader, module tree and crate graph |
| `jsReceiverTypeFile(receiver, ref, readContext)` | the receiver | a string or `undefined` | the JS binding readers; read through the SECOND context |
| `inferLocalReceiverType(receiver, ref, ctx, decl)` | the receiver | `[type, decl.raw]` | the per-language receiver patterns |

Crossings (check mode, one thread; the helper calls of a whole index, on the kernel's side):
`jsReceiverTypeFile` and `inferLocalReceiverType` once each for most binding tails of a member call whose receiver
no import binds (copilot-chat 23,504 and 22,305 for 106,211 binding tails answered; excalidraw 10,673 and
10,064 for 36,824; tanstack-query 13,479 and 12,727 for 68,766); `isRustNameFromStd` once for every bare Rust name
`isBoundToOutOfRepoImport` asks of (ripgrep 126, axum 72, serde 33, pydantic's Rust extension 227);
`tsGlobalScope` once for every qualified TypeScript type whose head the file does not import (copilot-chat 361, zod 50). Each is the
reference's own function; they go when the name matcher is ported.

### Memos

The reference's per-context memos this closure reads are the kernel's of the same view. They go when the
reference's go (`dropKernelImportMemos`, `releaseKernelViews`), and earlier too: a run of the view that defers
or fails drops the view's whole `ViaMemos` and the import-path entries the run made (`memo_rollback`, the via-import port's
rule), where the reference keeps its own until its clear functions run. That is safe for every memo below,
because none is of the kind that depends on the order of the calls:

| Memo (kernel) | Reference | Kind | Why not (c) |
|---|---|---|---|
| `ImportMemos` (import paths) | `importPathMemos` | (b) the file list, the config files | a path's answer reads files and configs, not what was asked before |
| `exported` | `exportedSymbolMemos` | (b) the files' texts and nodes | filled only at the top of a walk, with an empty `visited` set (a walk cut short by a cycle is never kept) |
| `indexes` | `fileExportIndexes` | (b) a file's text | one file's exports |
| `python_modules` index | `pythonModuleIndexes` | (b) the file list | built from `getAllFiles` whole |
| `folders` (new) | `PROJECT_FOLDER_SUFFIXES` | (b) the file list | built from `getAllFiles` whole, then read |
| ambient `scanned`, `namespaces`, `other_blocks` (new) | `MEMO` | (b) the files' texts | one file's blocks each |
| ambient `members`, `declarations` | `MEMO` | (b) nodes and texts | a block's members; the declarations of a specifier ordered from one importing folder, the folder in the key |
| ambient `manifests` | `MEMO` | (b) the `package.json` files | one folder's manifest |
| PHP's lower-cased aliases (new, `Context::file_memo`) | none (the reference walks the list) | (a) the list it was built from | kept beside the very list, checked by identity; the base's context layer hands one list per file for a view's life |

(a) is a function of its key alone; (b) of its key and of the window's state at its first fill (the file list,
a file's text, the config files); (c), a function of the order in which calls ask, would not be safe to drop
after a deferral, and none is. Dropping (a) and (b) on a deferral leaves every answer the same inside a window:
the next call fills them again from the same state. `pythonRootFingerprint` and `pythonReopenScope` build the
index afresh, as the reference does, on memos of their own run (the resolver hands them `diskContext`, a new
object each time).

A deferral costs the next call of the view the rebuild of what it reads: the folder suffixes took 82 ms at
8,000 files in a review's run.

**Known limit.** Kind (b) assumes the window's state does not change inside one memo window. Where it does,
the two engines can differ: fill the memos in check mode, let `getAllFiles` grow with no `clearCaches`, make one
run of the view defer, ask again: the kernel answers from the grown file list (`importBindingTail`
`"module:fastapi"`), the reference from its kept memo (`undefined`). The reference's own rule excludes the case
(its memos answer stale there too), so the mechanism stays as the via-import port has it.

One memo the reference does not have, PHP's aliases by their lower-cased name (`lower_alias_index`), lets a
file of 10,000 `use` statements ask each in constant time where the reference walks the list; its answer is
the reference's first match, and where a name cannot be folded exactly the reference's own loop runs.

### Writes and effects

No function of this package writes to the reference object (`parkable` writes `nameTail` with
`importBindingTail`'s answer, after it, in index.ts). The one effect is `noteModuleConfigFile`, through
`resolveImportPath` (a relative folder's `package.json`): the port's run returns it in its record,
the route performs it when on and compares it in check mode. No other write.

### Patterns

All by hand beside their source, none through the regular-expression layer, none built from a project's
data; each function's comment gives its reading: `/^\w+Kt$/` (via_import_jvm), `/^(\w+)\.(\w+)$/` (two word
runs joined by the name's one `.`), `/^\(\s*new\s/i` (a greedy blank run followed by `n`, which no blank is),
`/^(.*\\[^\\.:]+)(?:\.|::)(\w+)$/` (the trailing word run is the member, the separator before it is
decided by one unit, the class run goes back to the nearest `\`, `.` or `:`, which must be the `\`, and the
prefix holds no line terminator), `TS_JS_FILE`, `/[\w$]/`, `IDENTIFIER`, `MEMBER_RECEIVER` (two identifiers
joined by the name's one `.`), the `\r?\n` and `\n` splits, `arrayElementType`'s `/^(.+?)\s*\[\s*\]$/` (the
`[` is the last non-blank before the final `]`; the lazy group is the shortest prefix before the blank run
ahead of it, at least one unit, with no line terminator), `/[.<[\s]/`, `/\./g`, `/^\.+/`, `/\/+$/`,
`/^\.*$/`, `/\\/g`, `/\.py$/`, `/(?:^|\/)__init__\.py$/`. Every reader reads a name, a path or one line,
in time proportional to it; none reads a whole text.

### Unicode and V8

`toLowerCase` (PHP's aliases and methods, `phpOwnMethods`) folds with the running Node's tables, and a name
outside ASCII with no tables for that version is not exact (the call defers; the alias index is then not
built and the reference's own loop runs, lazily, so a match before such a name is still exact). Nothing else
reads Unicode data (every class is ASCII, `\s` is JavaScript's fixed set), and no pattern runs through the
layer, so nothing depends on the V8 version.

### Quirks kept

Each module's comment lists them: `resolvePhpImportedStaticCall` reads a line from `readFile` split on `\n`
alone where `typeQualifier` splits on `\r?\n`; a fractional column reads no qualifier; the PHP namespace that
applies is the last-starting one at or before the line, the first in the file on a tie; `reachesAmbientModule`
takes `''` from `resolveImportPath` as a file; `importBindingTail` asks the nearest alias map's patterns even
where the root map answered; `pythonImportBindingTail` asks `isExternalImport` with no importing file;
`projectFolderSuffixes` stops walking up at the first folder already seen; `moduleReferenceKeys` adds the
folder above a package's `__init__.py`; `pythonModulePath` of dots alone keeps the slash `'../'.repeat(n)`
leaves (`..` from `app/sub/views.py` is `app/`, where its comment says `app`); `pythonPackageImporters` reads a
package it adds within a pass in the same pass. And one of the base, met here: `getFileLines` answering `[]`
crosses as a deferral (a file of no lines is framed `0:`; the decoder splits the text after the count, which
gives one empty line, so its check of the count refuses the frame).

### How it was proven

- **Check mode over real projects** (`scripts/resolve-parity.mjs --branches`, one parse worker, one resolution
  thread; 26 shallow clones; calls / kept back by the gate / answered, per function a project's index reached
  with an answer; 0 deferred, 0 differences, 0 gate violations, 0 failures on every one):

| Project | Index | Calls / gated / answered |
|---|---|---|
| flask | 2.1 s | out of repo 80 / 27 / 53; binding tail 3,297 / 2,079 / 1,218; fingerprint 1 / 0 / 1 |
| timber | 0.7 s | JVM import 1,162 / 1,014 / 148; fingerprint 1 / 0 / 1 |
| Slim | 1.2 s | PHP static 5,634 / 4,019 / 1,615; PHP qualified 8,597 / 8,595 / 2; fingerprint 1 / 0 / 1 |
| axum | 2.8 s | out of repo 75 / 3 / 72; binding tail 16,432 / 16,407 / 25; fingerprint 1 / 0 / 1 |
| commons-lang | 10.2 s | JVM import 115,116 / 110,197 / 4,919; fingerprint 1 / 0 / 1 |
| gson | 2.8 s | JVM import 29,584 / 26,754 / 2,830; fingerprint 1 / 0 / 1 |
| okio | 3.5 s | JVM import 25,101 / 22,584 / 2,517; fingerprint 1 / 0 / 1 |
| kotlinx.serialization | 4.6 s | JVM import 23,571 / 20,935 / 2,636; fingerprint 1 / 0 / 1 |
| spring-petclinic | 0.8 s | JVM import 2,012 / 1,544 / 468; fingerprint 1 / 0 / 1 |
| framework | 22.0 s | PHP static 202,498 / 139,419 / 63,079; PHP qualified 256,570 / 256,206 / 364; binding tail 140,970 / 140,937 / 33; fingerprint 1 / 0 / 1 |
| console | 3.0 s | PHP static 22,179 / 14,866 / 7,313; PHP qualified 30,564 / 30,102 / 462; fingerprint 1 / 0 / 1 |
| livewire | 5.6 s | PHP static 33,005 / 26,818 / 6,187; PHP qualified 43,436 / 42,762 / 674; out of repo 862 / 860 / 2; binding tail 31,937 / 28,354 / 3,583; fingerprint 1 / 0 / 1 |
| PHPMailer | 0.9 s | PHP static 2,186 / 1,954 / 232; PHP qualified 4,120 / 4,107 / 13; fingerprint 1 / 0 / 1 |
| excalidraw | 14.1 s | TS qualified 72,317 / 63,216 / 9,101; out of repo 22 / 0 / 22; binding tail 49,301 / 12,477 / 36,824; fingerprint 1 / 0 / 1 |
| zod | 7.6 s | TS qualified 53,354 / 47,252 / 6,102; out of repo 678 / 70 / 608; binding tail 40,860 / 13,307 / 27,553; fingerprint 1 / 0 / 1 |
| query | 17.9 s | TS qualified 96,836 / 91,797 / 5,039; out of repo 132 / 1 / 131; binding tail 88,109 / 19,343 / 68,766; fingerprint 1 / 0 / 1 |
| core | 9.6 s | TS qualified 54,073 / 48,528 / 5,545; out of repo 154 / 0 / 154; binding tail 42,926 / 12,696 / 30,230; fingerprint 1 / 0 / 1 |
| vite | 9.5 s | TS qualified 40,447 / 36,905 / 3,542; reaches ambient 1 / 0 / 1; out of repo 51 / 0 / 51; binding tail 30,851 / 6,802 / 24,049; fingerprint 1 / 0 / 1 |
| requests | 1.2 s | out of repo 40 / 1 / 39; binding tail 2,325 / 1,249 / 1,076; fingerprint 1 / 0 / 1 |
| pydantic | 20.6 s | out of repo 8,824 / 573 / 8,251; binding tail 94,516 / 55,553 / 38,963; fingerprint 1 / 0 / 1 |
| fastapi | 12.5 s | out of repo 121 / 2 / 119; binding tail 24,956 / 13,880 / 11,076; fingerprint 1 / 0 / 1 |
| black | 3.9 s | out of repo 43 / 1 / 42; binding tail 10,338 / 4,491 / 5,847; fingerprint 1 / 0 / 1 |
| ripgrep | 3.3 s | out of repo 126 / 0 / 126; fingerprint 1 / 0 / 1 |
| serde | 2.5 s | out of repo 46 / 13 / 33; fingerprint 1 / 0 / 1 |
| anyhow | 0.8 s | out of repo 4 / 0 / 4; fingerprint 1 / 0 / 1 |
| vscode-copilot-chat | 46.5 s | JVM import 246,360 / 246,355 / 5; TS qualified 256,908 / 204,600 / 52,308; reaches ambient 525 / 0 / 525; out of repo 2,126 / 65 / 2,061; binding tail 133,482 / 27,271 / 106,211; fingerprint 1 / 0 / 1 |

  All projects:

| Function | Calls | Gated | Answered | Deferred | Differences | Gate violations |
|---|---|---|---|---|---|---|
| resolveJvmImport | 1,236,750 | 1,223,227 | 13,523 | 0 | 0 | 0 |
| resolvePhpImportedStaticCall | 1,234,374 | 1,155,948 | 78,426 | 0 | 0 | 0 |
| resolvePhpQualifiedClassRef | 1,533,154 | 1,531,639 | 1,515 | 0 | 0 | 0 |
| resolveTsQualifiedTypeRef | 1,271,475 | 1,189,838 | 81,637 | 0 | 0 | 0 |
| reachesAmbientModule | 526 | 0 | 526 | 0 | 0 | 0 |
| isBoundToOutOfRepoImport | 19,793 | 8,025 | 11,768 | 0 | 0 | 0 |
| importBindingTail | 891,203 | 535,749 | 355,454 | 0 | 0 | 0 |
| pythonRootFingerprint | 26 | 0 | 26 | 0 | 0 | 0 |

  With the resolver workers allowed (`--pool`, `CODEGRAPH_RESOLVE_WORKERS=2`; excalidraw, pydantic,
  laravel/framework, okio; three threads counted each): the same counts, no difference.
- **The functions an index asks seldom or never** (`scripts/resolve-import-rest-calls.mjs`: after an index, in
  check mode through the resolver's own context: `moduleDefaultExport` of every JS-family file,
  `reachesAmbientModule` of every declaration a `declare module` holds from a sample of files, the bindings'
  out-of-repo and tail questions, the Python scopes on file sets drawn from the project): flask, requests,
  excalidraw, zod, pydantic, fastapi, black, tanstack-query, vuejs/core, vite, copilot-chat, laravel/framework,
  livewire: moduleDefaultExport 8,813 calls, reachesAmbientModule 9,555, isBoundToOutOfRepoImport 58,092 answered,
  importBindingTail 85,496 answered, pythonRootFingerprint 935, pythonReopenScope, pythonScriptModuleScope and
  pythonPackageImporters 1,073 each; 0 deferred, 0 differences.
- **Python's sync scopes on real syncs** (`scripts/resolve-import-rest-sync.mjs`: a module added, renamed or
  deleted, an `__init__.py` edited or added, a script edited, a tool configuration added, edited or removed,
  then a sync in check mode): 410 syncs over seven projects (flask, requests twice, black; pydantic, fastapi,
  httpx, pluggy with CRLF), 0 differences, 0 failed: pythonRootFingerprint 418 answered, pythonReopenScope 226,
  pythonScriptModuleScope 388, pythonPackageImporters 73; importBindingTail 269,576 and
  isBoundToOutOfRepoImport 33,708 answered on the way.
- **The reference's own suites in check mode** (18 files: ts-qualified-type-names, the PHP alias, namespace and
  method-case suites, jvm-cross-language-imports, kotlin-expect-actual-callers, ambient-module-imports,
  out-of-repo-import-shadow, the sync suites of import bindings, Python bindings and default exports,
  python-module-resolution, …): 292 tests passed, 0 differences, 0 gate violations; every function of the
  package answered (resolveTsQualifiedTypeRef 161, importBindingTail 770, pythonRootFingerprint 320,
  pythonScriptModuleScope 68, isBoundToOutOfRepoImport 38, moduleDefaultExport 29, resolveJvmImport 25,
  resolvePhpImportedStaticCall 22, reachesAmbientModule 20, pythonReopenScope 17, resolvePhpQualifiedClassRef 17,
  pythonPackageImporters 10).
- **Function against function on data** (`scripts/resolve-import-rest-harness.mjs`, the via-import harness's
  model and contexts): the calls an index records and the calls generated from a project's own data for every
  function (every shape and branch input, columns beside the name, file sets for the scopes), each answer,
  effect and member and helper asked compared, in both path flavours (the other emulated) and with CRLF. The
  test file runs it over its six families; over 13 real projects (okio, kotlinx.serialization, gson,
  laravel/framework, livewire, Slim, excalidraw, zod, vuejs/core, flask, fastapi, black, axum) it made 479,172
  calls a flavour (156,941 of them recorded from the index, the rest generated), no difference, none deferred:
  resolvePhpQualifiedClassRef 95,901, resolveTsQualifiedTypeRef 88,594, isBoundToOutOfRepoImport 83,016,
  importBindingTail 103,056, resolvePhpImportedStaticCall 53,136, resolveJvmImport 50,300, reachesAmbientModule
  2,235, moduleDefaultExport 1,838, the Python scopes 358 to 364 each.
- **Branches** (`CODEGRAPH_KERNEL_RESOLVE_BRANCHES=1`: a counter behind a flag read once, drained into the stats
  line as `branches`): every one of the port's 80 branches taken at least 50 times, counted on the real indexes of
  the check-mode table / the calls and sync scripts / the harness over 13 projects / the test file. Two are taken
  by the test file alone, from fixtures written for them (a script folder's module a script below it imports,
  and a bare specifier the app's `baseUrl` maps to its own file used as a receiver); several more were taken
  under 50 times by real code and reach 50 with the harness and the fixtures (a Kotlin facade, a PHP class name
  in a file with no namespace, a `(new …)` receiver, a TypeScript import alias of a namespace).

| Function | Branch: real / calls and syncs / harness / test file |
|---|---|
| defaultExport | found 3,725 / 3,725 / 1,706 / 475; none 5,088 / 5,088 / 1,970 / 136 |
| fingerprint | localRoots 939 / 934 / 8 / 36; noPython 20 / 0 / 22 / 37; projectRoots 2 / 62 / 0 / 0 |
| importers | grew 53 / 53 / 168 / 14; submodule 1,086 / 1,110 / 1,770 / 208; symbol 11,118 / 11,120 / 8,500 / 56 |
| jvm | facadeFile 0 / 0 / 236 / 34; facadeNone 0 / 0 / 4 / 78; noCandidate 11,147 / 0 / 15,028 / 333; one 2,117 / 0 / 2,256 / 92; picked 259 / 0 / 336 / 34 |
| outOfRepo | esmAmbient 11,391 / 11,370 / 8,116 / 192; esmInternal 30,755 / 29,376 / 49,550 / 105,360; esmResolves 360 / 360 / 0 / 268; esmUnbound 1,622 / 0 / 38,072 / 100; pythonBound 24,318 / 16,993 / 8,404 / 392; pythonUnbound 21 / 0 / 52 / 0; rust 463 / 0 / 210 / 2 |
| phpOwnMethods | anyCase 8,486 / 0 / 6,474 / 32; exact 9,197 / 0 / 5,598 / 22 |
| phpQualified | absolute 1,024 / 0 / 34,622 / 114; alias 26 / 0 / 41,684 / 149; class 482 / 0 / 8,362 / 81; global 31 / 0 / 6 / 64; inherited 16 / 0 / 1,986 / 11; method 16 / 0 / 62 / 4; namespace 434 / 0 / 1,392 / 46; newReceiver 0 / 0 / 1,544 / 44; noClass 1,001 / 0 / 53,302 / 221; noClassReference 0 / 0 / 13,992 / 56; unqualified 0 / 0 / 4,286 / 0 |
| phpStatic | methods 8,469 / 0 / 2,552 / 11; noImport 57,120 / 0 / 3,180 / 3; owners 3,643 / 0 / 1,888 / 5; result 9,182 / 0 / 7,472 / 28; variable 12 / 0 / 6,090 / 55 |
| reaches | binding 6,656 / 6,240 / 3,112 / 368; inBlock 53 / 8 / 410 / 432; lastName 2,269 / 2,204 / 656 / 1,068; notLastName 1,103 / 1,103 / 292 / 468; package 8,710 / 8,666 / 3,474 / 252; relative 11,582 / 11,164 / 1,326 / 180; specifier 976 / 912 / 2 / 32 |
| reopen | module 6,092 / 6,125 / 8,178 / 1,471; package 705 / 706 / 1,396 / 442; target 32,364 / 32,383 / 19,746 / 2,593 |
| script | folder 0 / 0 / 0 / 538; notReached 28,969 / 28,979 / 19,540 / 2,470; package 6 / 6 / 10 / 228; stdlib 3,134 / 3,134 / 84 / 12 |
| tail | binding 28,139 / 23,199 / 24,226 / 473; localType 2,007 / 0 / 160 / 4; namedGiven 19,959 / 15,345 / 6,622 / 76; namedNoModule 2,701 / 318 / 112 / 0; namedNotKeyed 12,222 / 9,840 / 5,710 / 12; namedWaits 4,414 / 858 / 906 / 56; nearestAlias 790 / 600 / 0 / 8; noLocalType 66,436 / 0 / 19,600 / 62; ownConfig 0 / 0 / 0 / 212; package 122,698 / 18,950 / 14,966 / 270; pythonExternal 14,068 / 4,180 / 3,412 / 12; pythonModule 18,555 / 8,652 / 3,654 / 95; pythonOwnName 18,958 / 6,026 / 5,690 / 931; pythonUnbound 23,583 / 1,949 / 3,422 / 28; receiverTypeFile 257 / 0 / 62 / 2; unbound 175,396 / 0 / 43,752 / 224 |
| tsImported | containerMember 59 / 0 / 1,884 / 158; declaringFile 308 / 0 / 254 / 83; namespaceExport 3,980 / 0 / 3,600 / 62; outside 473 / 0 / 0 / 22; typeMemberIn 55 / 0 / 1,664 / 8; unfollowed 2,374 / 0 / 1,930 / 54 |
| tsQualified | global 1 / 0 / 84 / 33; importAlias 8 / 0 / 0 / 67; noGlobal 88 / 0 / 32,182 / 65; noQualifier 73,910 / 0 / 43,316 / 403; own 368 / 0 / 518 / 42; ownNone 13 / 0 / 2,428 / 8 |
- **The readers, each against the reference's own** (`scripts/resolve-import-rest-readers-proof.mjs`: the
  reference's own function or literal pattern, read out of the compiled module; every text of the reader's
  vocabulary up to a size, the names, paths and lines of four projects as written, with CRLF, cut and damaged,
  and random texts; 0 differences each; the first two to five tokens, the rest to four): `IDENTIFIER`
  78,169,072 texts, `MEMBER_RECEIVER` 43,567,724, `typeQualifier` 28,922,306 (nine columns each), `TS_JS_FILE` 8,428,647, `isInPythonModulePath`
  5,447,463, the `(new` test 4,742,130, PHP's class-call pattern 3,410,241, `arrayElementType` 1,641,520,
  PHP's static-call pattern 1,100,313, `pythonModulePath` 1,032,048 (six importing files), `moduleTail` 312,415
  and `moduleReferenceKeys` 312,373. `typeQualifier` reads no project's lines (its real texts
  are the test file's fixtures, through the route).
- **SHA-1**: the test file holds `sha1_hex` to Node's `crypto` on 12 random inputs of every length from 0 to
  300 bytes (3,612) and on inputs of 1 and 3 MB; the readers proof (`--sha 400`) on 120,403 more: 400 of every
  length from 0 to 300 and inputs of 1, 2 and 5 MB, 0 differences.
- **The test file** (`__tests__/kernel-resolve-import-rest.test.ts`, 81 tests, about 30 s): the families indexed in
  check mode as written and with CRLF with the edges the reference's tests assert, the Python syncs, the
  harness, the route (gates, on/off/check, a deferral, the second context, shapes no index makes on a plain or a
  bound context), the memos' lifetime (a run that defers empties the view's memos, the next call builds them
  again to the same answer), the arguments the JSON form refuses, every reader, SHA-1, and three time bounds,
  the places where the port's algorithm is its own: a file of many references, a PHP file of thousands of `use`
  statements each asked once (the lower-cased alias index), and a line of many dotted names (the qualifier walk).
  Three sizes each, x4 apart; at or over a ratio of 8 the size and the one before are measured again, five
  times a round for up to three rounds, and judged by the least: one slow measurement passes and a quadratic
  reading fails, both shown by distorting the times in a copy. Each absolute bound is over twenty times the
  measurement.
### Windows and CRLF

Nothing here reads the disk or a path separator of its own: paths are the index's (forward slashes), and the one
`\` the code turns is `pythonReopenScope`'s and `pythonPackageImporters`' `replace(/\\/g, '/')` on what the
resolver hands them, ported as written. The harness runs every call in both path flavours (the other one
emulated: `path` is the win32 one on POSIX), and with CRLF; the test file indexes the families with CRLF; the sync
proof's second run writes CRLF. Lines are split as the reference splits them (`\r?\n` for a type qualifier, `\n`
for a PHP line read from `readFile`, which keeps a `\r` the qualifier reads only after the name). Not run on
Windows or Linux.

### Breaks of the reference, run against the test file alone

168 breaks of the reference (a condition widened or dropped, a bound moved by one, a pattern's piece loosened,
a memo's key or a loop's exit changed), each applied to the compiled reference in a copy of the tree and the
test file run against it alone: 162 seen, 1 seen as a loop the time limit ends (`pythonPackageImporters` adding
a package it already holds), 5 not seen.

| Function | Breaks | Seen | Not seen |
|---|---|---|---|
| resolveJvmImport | 12 | 12 | |
| resolvePhpImportedStaticCall, phpOwnMethods | 16 | 16 | |
| resolvePhpQualifiedClassRef | 21 | 21 | |
| resolveTsQualifiedTypeRef | 9 | 9 | |
| typeQualifier | 11 | 9 | 2 |
| importedTypeMember | 9 | 8 | 1 |
| ownTypeMember, globalTypeMember, namespaceDeclaringFile | 14 | 14 | |
| reachesAmbientModule | 9 | 9 | |
| isBoundToOutOfRepoImport | 6 | 6 | |
| importBindingTail, pythonImportBindingTail | 19 | 19 | |
| isProjectPythonModule, projectFolderSuffixes, pythonModulePath | 9 | 8 | 1 |
| moduleDefaultExport | 2 | 1 | 1 |
| the four Python scopes | 23 | 23 | |
| the leaves and tables | 8 | 8 | |

The five not seen, and why:

- `typeQualifier`'s split keeping the `\r`: the `\r` stays after the line's last unit, and the qualifier is read
  from the column back and the name from the column on; no name holds a `\r`. Equivalent.
- `typeQualifier`'s name pattern without its end anchor: the name is a run of `[\w$]` already. Equivalent.
- `importedTypeMember` asking a default import by its exported name: every default mapping an extractor makes
  says `default` (equivalent at the index; a hand-made mapping is the route test's, which did not reach it).
- `isProjectPythonModule` with `slash >= 0`: an index's paths never start with `/`. Equivalent at the index.
- `moduleDefaultExport` asking `Default`: a default want is looked up by `isDefault`, not by its name, through
  every re-export. Equivalent.

A review then broke the reference 379 more ways of its own choosing. The test file fails on 375 of them. The
four others cannot change an answer:

- `pythonPackageImporters` binding the empty value where a name's package file is not found: that branch
  cannot be reached, because the candidate loop has already required the same import to resolve into the
  package set.
- `importedTypeMember` looking a default import up by its own name: with `isDefault` set and no member name,
  the export walk never reads `exportedName`; the target is `default`, and only the memo's key changes.
- `isBoundToOutOfRepoImport` sending a name with `::` on to the Rust standard-library test: that test looks
  the whole name up among `use`-bound names, which never hold a `::`, so it answers false as the early return
  does.
- `moduleDefaultExport` asking for the whole module instead of its default export: with `isDefault` set and no
  member name, the export walk never reads `isNamespace`.

### Faults planted in the port

Twenty faults planted in the port (19 in the Rust, one in the route), each built and the test file run against
it alone: 19 refused, one not. What refused each:

| Fault | Refused by |
|---|---|
| F01 a JVM import split at its first dot (the class read one package too deep) | the JVM family indexed in check mode; the JVM harness |
| F02 a PHP alias compared with its case | the PHP family in check mode; the PHP harness; the PHP shapes on a plain context |
| F03 a PHP static call's receiver bound to the last `use` of its name | the PHP shapes on a plain context (an alias written twice) |
| F04 a namespace member taken from the outermost block | the TypeScript qualified family in check mode; its harness |
| F05 `null` answered as `undefined` (a static call whose class is no one project class) | the PHP harness; the PHP shapes |
| F06 the second context's lookup asked of the first (route) | the route test of `importBindingTail`'s second context |
| F07 an importer's `Map` of names in another order | the Python syncs; the Python harness; the JSON form's `Map` order test |
| F08 the fingerprint over unsorted roots | the Python family; the Python syncs; the Python harness; the JSON form's `Map` order test |
| F09 SHA-1 without its length block past 55 bytes | the SHA-1 test |
| F10 a view's memo answered from another's (`projectFolderSuffixes` per thread) | the Python harness; the memo test of a folder added and synced |
| F11 `typeQualifier` not skipping a tab | the TypeScript qualified family; its harness; the `readFile` fallback test |
| F12 `reachesAmbientModule` reading `''` from `resolveImportPath` as no file | the bindings on a plain context (an import of `.` from the root) |
| F13 an absent `resolveModuleFile` read as `null` | the bindings on a plain context (a context with no `resolveModuleFile`) |
| F14 a catch-all alias prefix counted as the app's | the TS imports harness |
| F15 `moduleReferenceKeys` without the package above an `__init__.py` | the readers' test (deeper paths) |
| F16 a module's folder taken as a source folder too | the Python syncs; every family's harness |
| F17 the standard library matched by the whole specifier | the Python harness |
| F18 `arrayElementType` taking a line terminator into the element type | the readers' test |
| F19 the PHP alias index answering for a list other than its own | not refused (below) |
| F20 PHP's class call with an empty class name after the `\` | the PHP shapes on a plain context; the readers' test |

Four needed the test file extended first, and are refused by what was added: F03 (an alias written twice),
F12 (a root import on a plain context) and F13 (a context without the member) passed the first test file, as did
F15 (its readers' enumeration stopped short of three folders); F03 and F12 had first been refused only by the
time bound, on a machine busy with other builds, which is why that bound now measures again in rounds.

F19 is not refused, and cannot be through the route: the base's context layer keeps one mapping list per file for
a view's life (the list the alias index is built from is the very list every later call of the view hands over),
so the guard that the index belongs to its list only matters to a context of the kernel's own that hands back a
new list for a file within a view. A test of a context that changes its list between two calls showed the
base's cache, not the guard (the kernel answers from the first list in both builds), and was not kept.


### Growth

`scripts/resolve-import-rest-growth.mjs` (one core, the least of three runs, ms at 1,000 / 4,000 / 16,000; x16 is
linear): the port grows linearly in every shape; the reference grows faster than linear in two, which the port
does not copy.

| Shape | Reference | Growth | Port | Growth |
|---|---|---|---|---|
| out-of-repo bindings, one file | 1.4 / 4.2 / 15.3 | x11.2 | 0.6 / 2.3 / 9.4 | x15.6 |
| N imports, N references (out-of-repo, ambient) | 9.9 / 80.1 / 992.5 | x99.9 | 14.6 / 59.7 / 283.2 | x19.4 |
| binding tails, one file | 1.2 / 2.2 / 8.7 | x7.0 | 0.8 / 3.3 / 13.5 | x17.2 |
| qualified types, one file | 2.3 / 6.6 / 24.0 | x10.5 | 1.6 / 6.3 / 26.2 | x16.8 |
| a namespace of N members | 6.8 / 22.0 / 80.3 | x11.8 | 3.2 / 14.3 / 52.8 | x16.7 |
| PHP: N use statements | 16.5 / 129.4 / 1,833.7 | x111.5 | 1.3 / 5.4 / 22.3 | x16.9 |
| Python: N modules, every one changed | 7.7 / 17.6 / 67.3 | x8.7 | 3.6 / 13.9 / 60.3 | x16.7 |

At 25,000 / 50,000 / 100,000 references in one file (x4 is linear): out-of-repo bindings reference 23.5 / 45.6 /
92.0, port 14.7 / 29.1 / 65.6; binding tails 12.2 / 25.6 / 48.4 and 17.8 / 36.0 / 78.5; qualified types 38.1 /
67.3 / 144.6 and 37.3 / 72.2 / 146.9. Python, 16,000 modules with 1,000 / 4,000 / 16,000 changed: reference 58.6
/ 57.8 / 64.7, port 47.1 / 47.8 / 63.2 (the index's build dominates). The test file's time bound measures the
out-of-repo shape at 5,000 / 20,000 / 80,000 (ratio under 8 a step, measured again while over it): a copy that
makes one measurement ten times slower passes, a copy that makes the reading quadratic fails (`20000 against
5000: 0.9 / 14.1 / 290.8 ms`, a ratio of 16). One run with the measurements taken once more only, beside three
fault builds, failed at 80,000 against 20,000; hence the rounds.

The qualifier walk first prepended each name (`names.insert(0, …)`, as the reference `unshift`s): a review
measured 1.7 / 28.9 / 610 ms at 2,500 / 10,000 / 40,000 names, three times the reference at 80,000. It now
pushes each name and turns the list once: on the review's reproducer, port 4.2 / 3.4 / 9.1 / 29.0 ms at 10,000 /
20,000 / 40,000 / 80,000 names, reference 9.5 / 48.5 / 479.2 / 1,224.3 ms, the same answers.

### Speed

Whole index, one core, three runs interleaved, the route on against off (`CODEGRAPH_KERNEL_RESOLVE=0`), medians:
laravel/framework 18,106 ms on, 17,143 off (+5.6%); excalidraw 13,312 on, 12,604 off (+5.6%). The route is
slower: most of these functions are cheap in the reference, and a call the gate lets through pays a crossing
(and `importBindingTail`'s pays two more, its host helpers) for work of a few microseconds. Their value comes
once the name matcher is in the kernel: the helpers go, and the callers call these without a
crossing.

## Go's scopes and qualification

`src/resolution/name-matcher.ts` reads a Go text into the names its functions, blocks and statements
declare, and answers questions about them: which declaration a name at a line and column refers to,
whether a declaration is redeclared in its block, and through which qualifier a reference is written.
The port is `codegraph-kernel/src/resolve/go_scopes.rs`, a leaf: nothing is routed, no file under `src/`
changed, and its entries are reached through `debugResolveLookup`.

### What the port holds

Each function of the reference is ported as its own function, with the same answer on every input,
quirks included:

- `blankGoCode` → `blank_go_code`: comments and the contents of strings, raw strings and runes become
  spaces; line feeds and the length stay.
- `goClosing` → `go_closing`: the offset of the bracket that closes the one at an offset.
- `goParamNames` → `go_param_names`: the names of a parameter list, each with its offset and the type
  text after it.
- `goSignature` → `go_signature`: a `func`'s parameter groups and the offset of its body.
- `readGoScopes` → `read_go_scopes`: the index of a text (its lines, its brace pairs, its `:=`, `var`,
  `const` and `func` declarations), with `to_json` for the proof.
- `goBlockAt`, `goContinuesAfterDot`, `goStatementEnd`, `goHeaderBlocks` → `go_block_at`,
  `go_continues_after_dot`, `go_statement_end`, `go_header_blocks`: the block around an offset, where a
  statement ends, and the blocks of a header.
- `goScopesOf` → `scopes_of`: the scopes of one name in the index, each with the position of its
  declaration in the name's list.
- `goLocalDeclAt`, and the offset `goLocalDecl` computes → `go_local_decl_at`, `go_offset`: the
  declaration a name at a line and column refers to.

The index keeps three memos, each read on demand and kept with the index, so a caller that keeps the index
keeps them too. The clause lines of each block (`clauses`) are read by one pass of the clause pattern over the
text, the first time a name's scopes are computed, and a local's scope ends at the next clause of its own block
by a search of that block's list. A name's scopes sorted by their start, with a tree of maxima over their ends
(`finders`), answer the local-declaration question by a binary search and a walk down the tree. A name's scopes
grouped by the block their declaration belongs to (`redeclared`) answer the redeclaration question from one
group. None of the three changes an answer; each question reads what it needs rather than every declaration of
its name. The reference keeps the same three on its own index (`goClauseLines`, `goScopeFinder` and
`goBlockScopes`, in the index's `clauses`, `finders` and `blockScopes`), so the two read what they need alike.
- `goRedeclared` → `go_redeclared`: the declaration that redeclares a given declaration of a name.
- `goLocalDeclarationAt` → `go_declaration_place`: the line and column of a declaration, from its offset.
- The text part of `goRefQualification` → `go_written_qualifier`: the qualifier a reference is written
  through.

### Units

A text is a slice of UTF-16 code units, as JavaScript holds it. Every offset and length is in units, a
lone surrogate is one unit, and no function converts a text to a Rust string. A read of a unit goes
through `code.get(i)`, so an offset past the end reads as nothing, as `undefined` does in JavaScript;
`sl(code, a, b)` clamps both ends the way `slice` does.

### How the patterns are matched

Each regular expression of the reference is a hand-written matcher beside its function, and its comment
gives the JavaScript pattern. The matcher reads the same units in the same order: greedy where the pattern
is greedy, a lookbehind reads the one unit before, and a match that the pattern would reach only by giving
back a unit is not taken. Examples:

- `/^\s*([A-Za-z_]\w*)/`: a parameter's name, after the blanks, one identifier, greedy.
- `/^\s*\.(?!\.\.)/`: a dot after the blanks that is not the start of `...`.
- `/(?<![\w.])(?:var|const)\b[ \t]*/g`: a `var` or `const` keyword that is not part of a longer word or a selector.
- `/(?<![\w.])func\b/g`: the same test for `func`.
- `/\n[ \t]*(?:case\b|default[ \t]*:)/g`: the start of a `case` or a `default :` clause in a block.
- `/^[ \t]*&?[ \t]*((?:[A-Za-z_]\w*\.)?[A-Za-z_]\w*)[ \t]*\{/`: the type of a composite literal, with an
  optional `&`; a qualified name with no identifier after its dot does not match.
- `/(?:^|[^\w.]|\.{3})([A-Za-z_]\w*)\.$/`: a qualifier before a dot at the end of the text before a
  reference, where the unit before it is not a word or a dot (or it is `...`).
- `/(?:^|[^\w.]|\.{3})([A-Za-z_]\w*)\.name\b/`: a qualifier written before the name, the first one from the left.
- `/[ \t]*([A-Za-z_]\w*(?:[ \t]*,[ \t]*[A-Za-z_]\w*)*)/y`: the names of a `var` spec, read whole, sticky at
  the spec's start.
- `/^[ \t]+([^\s=;][^=;\n]*?)[ \t]*(?:[=;\n]|$)/`: the type of a `var` spec, up to `=`, `;` or a line end.
- `/^[ \t]*=(?!=)/`: a spec's `=`, not the start of `==`.
- `/\.\s*\S/y`: a dot after which the statement goes on.

The check that a matcher reads the reference's units is the comparison of each function's answer with the
reference's, on the texts the proof and the tests give it.

### Quirks kept

- A `'` inside a word starts a rune: `x'y` blanks to the next `'` or to a line end.
- A string or a rune ends at a line feed.
- A function or parameter name is read from a window of 128 units, so a longer name is cut there.
- A short declaration's right side is read through 158 units after its `:=` (`sl(i + 2, i + 160)`): a
  callee or a written type beyond that is not seen.
- A `var` spec's type is read through a window of 160 units, and the `=` after a name through one of 40.
- A `}` with no `{` opens no block (`go_block_at` answers none for it), and `go_closing` from a closer
  drives the depth below zero and goes on.
- A group that never closes (`var (` with no `)`) runs to the end of the text, and its specs are read.
- A commented-out declaration or directive has no part here: `blankGoCode` blanks every `//` and `/* */` comment
  to spaces before the index is read, so `// x := 1` and `//go:build linux` declare nothing.

### Where the reference grows with the square

The proof's `square` mode times five shapes, each alone at three sizes, the reference and the port inside the
kernel, median of three, in milliseconds. Each step's exponent is computed from the unrounded readings (1 is linear,
2 is quadratic); a step whose smaller reading is under 1 ms is marked, and its exponent is a rough figure. The
`--smoke` run compares each shape at its two smaller sizes with the reference: 15,008 comparisons, 0 differences.

| Shape | Sizes | Reference | Port |
|---|---|---|---|
| `blankGoCode` of one line of `"s" ` repeated (units) | 200k / 400k / 800k | 92.5 / 356.5 / 1,393.3 (steps 1.95, 1.97): follows the square | 0.64 / 1.30 / 2.69 (steps 1.02, 1.05, the first near the floor): does not follow |
| `goScopesOf` for `x`: 3,000 declarations of `x`, then 3,000 `case` lines | 300 / 1,500 / 3,000 | 0.51 / 1.73 / 2.46 (steps 0.76 near the floor, 0.51): does not follow | 0.09 / 0.44 / 0.91 (steps 1.00, 1.06): linear |
| `goScopesOf` for `x`: a statement, a dot, then n blank lines | 2,000 / 10,000 / 20,000 | 22.5 / 580.5 / 2,292.1 (steps 2.02, 1.98): follows the square | 0.02 / 0.08 / 0.17 (steps 1.00, 1.04, near the floor): does not follow |
| `goScopesOf` for `x`: a declaration group that never closes, `var (` on each of n lines | 2,000 / 10,000 / 20,000 lines | 77.0 / 1,925.3 / 5,213.0 (steps 2.00, 1.44): follows the square | 22.3 / 569.3 / 2,294.5 (steps 2.01, 2.01): follows the square |
| `goLocalDecl` for `b`: n functions that each declare `b` and call it, one question at each `b.` | 2,500 / 5,000 / 10,000 functions | 16.6 / 15.0 / 28.7 (steps -0.15, 0.94): does not follow | 3.05 / 6.15 / 12.53 (steps 1.01, 1.03): linear |

The reference still follows the square on three shapes: the one-line blank, which is not one of the three lookups,
the statement with a dot, and the group that never closes. The port follows it on one, the group that never closes.
On the dot shape the port no longer does: `go_statement_end` keeps the last unit since the statement's start, so a
line feed is judged without walking back over the blank lines before it, and the time is about linear.

The group that never closes is the port's one quadratic shape at this size, with exponents of 2.01 at both steps.
Where its time goes: each `var (` with no `)` makes `scan_var_const` call `go_closing` from its `(`, which runs to the
end of the text, and then read the group's specs over the same span. So n groups cost about n times the rest of the
text, while the answer grows by about one declaration a group. The reference has the same shape (its exponents are 2.00
and 1.44). The port keeps the reference's scan here; a later change would have to read each group's end once.

The reference no longer follows the square on the two shapes the three lookups cover. Its case-line shape is about
linear (its clause search reads each block's clause lines once; at 0.5 to 2.5 ms the readings are near the timer's
floor, so the step ratio is only indicative). Its same-name shape is linear too (16.6, 15.0 and 28.7 ms at 2,500,
5,000 and 10,000 functions). The port and the reference now use the same three structures: the clause lines of each
block, a name's scopes sorted by their start with a tree of maxima over their ends, and a name's scopes grouped by the
block their declaration belongs to.

### Growth

On the sixteen growth shapes (`GO_SHAPES`, at 0.3, 1.2 and 3.9 MB) the port is linear. Each step's exponent, computed
from the unrounded readings, is 0.98 to 1.05 for the index's first step (0.3 to 1.2 MB) and 0.97 to 1.05 for the second
(1.2 to 3.9 MB); the questions' exponents are 0.58 to 0.97 and 0.82 to 1.07. The reference's index is timed at the
smallest size only: on one line of `x := f(y); ` repeated at 0.3 MB it takes 1,742.8 ms, against 15.0 ms for the
port's index of the same text. The growth ticket was strict and ran alone: 16 shapes, 32 comparisons, 0 differences,
0 errors.

The test file holds six index shapes to the proportion (many small functions, one enormous function of locals, var and
const groups, functions with a 30-parameter list, if headers, and a statement with a dot followed by 2,000 to 20,000
blank lines, the last at ten times the text), each on three sizes from 250 thousand to 4 million units, except the dot
shape, which is measured on its two sizes with the ratio under twenty. With the old statement end that ratio was 26.7.
The three shapes of the lookups of one name (functions that each declare `b`, functions that each take `t`, and one
function of `t.Run` closures) are held the same way, each on the same sizes with one question at every occurrence of
the name.

### What a later port calls, and where the memos live

The port's entries are `go_scope_index_of_text` (a text's index as the reference reads it: blanked, then
read), `scopes_of` (a name's scopes, kept in the index once asked), `go_local_decl_at`, `go_redeclared`,
`go_offset`, `go_declaration_place` and `go_written_qualifier`. The port holds no memo across calls.

The reference keeps two memos per context object, in a `WeakMap` by context: the index of each file,
up to 64 files with the oldest out (`goScopeIndex`), and the qualification of each reference, keyed by
file, line, column and name (`goRefQualification`). `clearNameMatcherMemos` drops both. A caller that asks
these questions should keep the index per context and per file, and the qualifications per reference
place and name, and drop both when the files of the context change. The index is read from the blanked
text, with the lines joined by `\n`, as the reference reads them.

### How it was proven

`scripts/resolve-go-scopes-proof.mjs` (with `scripts/resolve-go-scopes-lib.mjs`) holds the port to the
reference function for function. Per file, in four forms (as written, with CRLF line ends, and two
damaged copies: cut at a random unit, and one `}` dropped): `blankGoCode`; the scope index of the blanked
text; `goScopesOf` for every name the index declares (at most 400 a file); `goLocalDecl` at 60 token
starts of each name and at each declaration's own place; `goRedeclared` at every position of 50 names;
and `goWrittenQualifier` for 200 identifiers, each at its own column and one either side.

| Run | Forms | Comparisons | Differences |
|---|---|---|---|
| 22 shallow clones of public Go projects, every `.go` file under 4 MB (`projects`): the standard library's `src`, Kubernetes client-go and API, etcd, Prometheus, Terraform, Docker CLI, Traefik, MinIO, Hugo, Caddy, Pebble, grpc-go, Fiber, Echo, testify, logrus, fx, protobuf, cobra, samber/lo, gorilla/mux | 99,040 | 226,091,809 | 0 |
| Random texts of 1 to 60 tokens (`random`, 200,000 texts) | 200,000 | 10,574,843 | 0 |

Across the projects, 24,760 files were compared in each of their forms, and none errored. The reference
read every one of those files whole, up to 4 MB; the growth timings gave it at most 0.3 MB.

`__tests__/kernel-resolve-go-scopes.test.ts` holds 54 tests: the written texts in every form, random
texts, every text of a small vocabulary, each function held to the reference, the lookups of a name on written
and random texts, and the growth tests (six for the index and three for the lookups of a name).
The file took 15.5 seconds in each of three runs on the machine that measured it, of which the tests took 14.3 to 14.4 seconds.

## Go's type positions (`goTypePositionTarget`)

The port is `codegraph-kernel/src/resolve/go_type_positions.rs`, routed in the gate form (`routedGate`,
as `gateTypeParameter` is: `gateOf` is `() => true`, see below). The reference is
`goTypePositionTargetReference` in `src/resolution/name-matcher.ts`; `goTypePositionTarget` is the routed
function the seam calls (`gateTargetKind` in `src/resolution/index.ts`, the branch "A Go type position").

**The closure.** Each function the reference calls is ported in the module, statement for statement:
`goImportPackageDir`, `goPackageDir` (the posix `dirname` of the path with `\` read as `/`), `goBareTypeDir`,
`goDotImports` (per file, `GO_DOT_IMPORTS`), `goPackageTypes`, `preferCallSiteFile` (its first element),
`GO_TYPE_KINDS`, and `goRefQualification` (per file and reference, `GO_QUALIFIERS`). Reused, not copied:
`go_scopes.rs`'s `go_scope_index_of_text`, `go_offset`, `go_local_decl_at` and `GoDecl` (the scope index of a
file and `goLocalDecl`), `import_lookup.rs`'s `imports_bound_to` (the first import bound to a name), and
`jspath::posix::dirname`. The context members read are `getNodeById`, `getGoPackageDir`,
`getImportMappings`, `getNodesByName`, `getFileLines` and `readFile`.

**Memos.** The reference keeps three memos per context object (`GO_DOT_IMPORTS`, `GO_SCOPE_INDEXES`,
`GO_QUALIFIERS`) and `clearNameMatcherMemos` drops them. The port keeps each as a file memo
(`Context::file_memo`, the kind `goDotImports`, `goScopeIndex`, `goQualifiers`), which the session drops
when its epoch moves, so a memo never outlives the epoch it was made in. The reference's cap of 64 files
in `GO_SCOPE_INDEXES` is not mirrored: it bounds memory, not an answer.

**The gate.** The reference's first refusal reads the target's language, which the gate form cannot
see, so the route's gate is open for every reference. The seam calls the function for Go references
only, so nothing is kept back for a reason it could not check.

**Patterns.** Each regular expression is matched by hand, beside its JavaScript source in the code:
`/^(?:func|type|var|const)\b/`, `/^\s*(?:import\s+)?\.\s+"([^"]+)"/`, `/\/\/.*$/` (the first `//` after the
last line terminator), `/(?:^|[^\w.])type\s+([A-Za-z_]\w*)/g`, `/(?:^|[^\w.]|\.{3})([A-Za-z_]\w*)\.$/`, the
`(?<![\w.])name\b` test and its dotted search, and `/^[*&\s]*([A-Za-z_]\w*)\.[A-Za-z_]\w*$/`. Each is a
single pass over one line with no backtracking to give back: the word-character runs are maximal, so the
identifier a pattern can take is fixed by its end.

**Defers.** A position that is not a whole number, and a path or a declared type that holds a lone
surrogate, is a defer: the route then answers with the reference.

**Proof.** `__tests__/kernel-resolve-go-type-positions.test.ts` holds the written cases (each branch above,
CRLF files, a result that is not known, a non-Go target), 360 generated projects of 2 to 4 packages
(2,160 calls, seeded: `scripts/resolve-go-type-positions-lib.mjs`), the live route in check mode, and the
growth of one file to 32,000 references. The reference is the compiled `name-matcher` module of the build,
loaded whole: its closure spans most of the file, so it is not cut out by name.
## Whether a call is written bare

`src/resolution/name-matcher.ts` has three small functions that read one line of a file and say
whether a reference is written with nothing before it: `isReceiverLessCall` (every language),
`isGoBareName` (Go; it calls the first) and `isBarePhpCall` (PHP). They are ported in
`resolve/bare_calls.rs` as leaves, as the Dart section describes its own: each takes the line it reads
as an argument, nothing is routed, no file under `src/` changed, and nothing of the port holds a
context or a memo.

| Reference | Port | Answer |
|---|---|---|
| `isReceiverLessCall(ref, context)` (`CALL_OPENER`, `JS_PEELED_CALLEE_TAIL`, `RECEIVER_TAIL_CHAR`, `WHITESPACE`, `WORD_CHAR`, `BARE_CALL_KEYWORDS`, `JS_FAMILY`) | `receiver_less_call(is_calls, name, js_family, line, column)` | `bool`; `line` is `None` where the reference has no line |
| `isBarePhpCall(ref, context)` | `bare_php_call(is_php, is_calls, name, line, column)` | `bool` |
| `isGoBareName(ref, context)` (the name test, the conversion test, the blanking of literals, the search for the name) | `go_bare_name(is_go, is_calls, name, call_line, line, column)` | `bool` |

A column is an `f64` (the reference adds to it, compares it and indexes with it as a number), and a
text is a sequence of UTF-16 units. No function panics on any input.

### How a caller reads the line

The reference gets its line in two ways, and a caller must give the port the line the same way:

- With a line cache (`getFileLines`), the line is the cache's line. The resolver's cache splits the
  file on `\r?\n`.
- Without one, `isReceiverLessCall` and `isBarePhpCall` read `readFile(f).split('\n')`, so a line
  keeps a `\r` at its end. `isGoBareName` reads `readFile(f).split(/\r?\n/)` for its own answer,
  after `isReceiverLessCall` has read the call line its way.

So `isGoBareName` reads the line two ways, and the two differ only on a line that ends in `\r` before
its `\n`. The port takes both lines as separate arguments (`call_line` and `line`); `None` is a line the
file does not have.

### JavaScript's behaviours the port keeps

- **A column that is not a whole index reads no unit.** `line[1.5]` is `undefined`
  (`unit_at`), and a pattern tested against `undefined` tests the word `undefined`: `RECEIVER_TAIL_CHAR`
  is true for it and `WORD_CHAR` is true for it (`is_receiver_tail`, `is_word_char`).
- **`startsWith` and `slice` with odd numbers.** A fraction is cut toward zero, a negative counts from
  the end, NaN is 0, and `startsWith` clamps its position into the line (`to_integer`, `starts_with_at`,
  `slice`, `slice_from`).
- **A sticky pattern's `lastIndex`.** A value at or below zero starts at 0; a value past the line's end
  fails the test (`sticky_start`).
- **`Math.min` with NaN.** `Math.min(column, line.length)` is NaN when the column is NaN; Rust's `min`
  would return the length, so the port has its own (`js_min`).

### The patterns by hand

Each is a hand-written matcher with its JavaScript source in a comment above it:

| JavaScript | Port |
|---|---|
| `/\s*(?:\?\.\s*)?[(<]/y` | `call_opener` |
| `/\s*[!)]\|\s+(?:as\|satisfies)(?![\w$])/y` | `peeled_callee_tail` |
| `/[.\w$\])]/` (on `undefined`: true) | `is_receiver_tail` |
| `/\s/`, `/\w/` | `is_ws` (`jstext::is_space`), `is_word_char` (`jstext::is_word`) |
| `/^\w+$/` (PHP name) | the test in `bare_php_call` |
| `/^[A-Za-z_]\w*$/` (Go name) | `is_go_name` |
| `^\(\s*\*?\s*NAME\s*\)\s*\(` on the line from the column | `conversion_head` |
| `/"(?:[^"\\]\|\\.)*"\|`[^`]*`/g`, replaced by spaces | `blank_strings`, `double_quoted_end` |
| `(?<![\w.])NAME\b` | `holds_bare_name` |
| the 19 keywords of `BARE_CALL_KEYWORDS` | `is_bare_call_keyword` |

`isGoBareName`'s last step blanks the string literals of a line before it searches for the name. A line
with no double quote and no backtick has nothing to blank, so the port searches the line itself and
copies nothing (`go_bare_name`, step 6).

### How it was proven

`__tests__/kernel-resolve-bare-calls.test.ts` holds the port to the reference, answer for answer
(`scripts/resolve-bare-calls-lib.mjs` cuts the reference's functions out of `name-matcher.ts` by name
and evaluates them as the build compiles them). The counts below are the final file's: the file
prints the queries each comparison made, in one run with the counts written out. The three final runs
of the file passed after it. For the bare-call and PHP steps: 2,868 queries on the
written bare-call lines and 1,410 on the written PHP-call lines (each with the odd columns of its line),
648 on the family shapes, 252, 72 and 90 on the text lines of the three steps read through `readFile`,
the grid of every line of up to three tokens of the vocabulary and up to four of a small one at every
column (14,877,176 bare and 7,438,588 PHP queries), 20,000 random lines in four languages for both
steps, and 20,000 timed queries on a 200-unit line for each step, which must take under 2 seconds. For
`isGoBareName`: 852 queries on the written Go lines (with the odd columns), 32 queries on two-line texts,
11,565,534 grid queries, 20,000 random Go lines, and 20,000 timed queries. The timings (under 1 ms for
the bare and PHP steps, 7.78 to 7.93 ms for Go) are from the earlier final runs of the same timed
queries; the final runs print no timings. Growth has five checks of its own, described below.

`scripts/resolve-bare-calls-proof.mjs projects` runs every source file of 47 open-source projects through
the three functions: every identifier of every line at its own column, one left and one right, as a call
and as a non-call, with the CRLF copies. The runs compared:

| Run | Files | Lines | `bareCall` queries | `barePhpCall` queries | `goBareName` queries | Differences |
|---|---|---|---|---|---|---|
| 1 | 5,851 | 750,144 | 19,692,492 | 399,906 | 1,478,052 | 0 |
| 2 | 5,851 | 2,113,079 | 56,842,836 | 0 | 878,208 | 0 |
| 3 | 5,847 | 1,275,611 | 36,969,762 | 0 | 0 | 0 |
| 4 | 5,824 | 1,013,307 | 32,551,596 | 2,138,166 | 0 | 0 |
| All | 23,373 | 5,152,141 | 146,056,686 | 2,538,072 | 2,356,260 | 0 |

Two projects of the 47 hold no file the three functions read. Two projects of more than 3,000 files
(prettier and effect) are sampled to 3,000 files each by a seeded generator. A file over 2 MB is skipped.

The planted faults, one at a time, each followed by a run of the test file. Twelve faults were planted in `receiver_less_call` and `bare_php_call`, and all twelve made the file fail; eleven were planted in `go_bare_name`, nine made the file fail (the seventh only after a written query was added for it), and two change no answer. On the port, two faults broke the quote test of `go_bare_name` step 6: (a) reads only the double quote, and (b) reads only the backtick. Each made the file fail on an answer. On the growth shapes, a copy of the whole line
at the top of `receiver_less_call` (c) makes the shape (i) checks of `bareCall` and `goBareName` fail on
their ratio, and the same copy at the top of `bare_php_call` (d) makes the `barePhpCall` check fail. Two of the
eleven faults planted on `isGoBareName` earlier change no answer the file can reach, and they are
equivalent to the reference: taking the minimum of the column and the length in the non-call branch (a name is never at a
column past the end), and reading the call line where the reference does not, which differs only in a
trailing `\r` that no read of the line sees.

### Growth

Each row is 20,000 queries on one line, least of three for each engine; the port's time is the least of
three readings of one frame of a batch, times the number of batches (the batches are equal).

The sizes are counts of the shape's unit: repeats of `x ` (two UTF-16 units each, so the word before the
name is one letter) for shapes (i) and (ii), characters for (iii) and (iv), letters or spaces for (v) and
(vi). The times are milliseconds for 20,000 queries on one line, least of three, for each engine. Shapes
(v) and (vi) run to 20,000 only.

| Step | Shape | Engine | 200 | 2,000 | 20,000 | 200,000 |
|---|---|---|---|---|---|---|
| bareCall | (i) | port | 0.47 | 0.42 | 1.73 | 1.35 |
| bareCall | (i) | reference | 2.28 | 2.28 | 2.19 | 2.39 |
| bareCall | (ii) | port | 0.45 | 0.42 | 1.46 | 1.49 |
| bareCall | (ii) | reference | 2.33 | 2.26 | 2.48 | 2.39 |
| bareCall | (iii) | port | 0.06 | 0.07 | 0.07 | 0.08 |
| bareCall | (iii) | reference | 0.11 | 0.11 | 0.12 | 0.12 |
| bareCall | (iv) | port | 0.06 | 0.07 | 0.07 | 0.08 |
| bareCall | (iv) | reference | 0.12 | 0.13 | 0.11 | 0.11 |
| bareCall | (v) | port | 4.80 | 44.95 | 434.29 | not run |
| bareCall | (v) | reference | 54.72 | 530.97 | 4677.09 | not run |
| bareCall | (vi) | port | 4.57 | 43.97 | 427.57 | not run |
| bareCall | (vi) | reference | 50.46 | 496.71 | 4976.97 | not run |
| barePhpCall | (i) | port | 0.40 | 0.35 | 1.25 | 1.29 |
| barePhpCall | (i) | reference | 1.67 | 1.68 | 1.63 | 1.45 |
| barePhpCall | (ii) | port | 0.32 | 0.56 | 1.24 | 1.54 |
| barePhpCall | (ii) | reference | 1.49 | 1.45 | 1.49 | 1.49 |
| barePhpCall | (iii) | port | 0.02 | 0.03 | 0.03 | 0.03 |
| barePhpCall | (iii) | reference | 0.05 | 0.11 | 0.04 | 0.05 |
| barePhpCall | (iv) | port | 0.02 | 0.03 | 0.03 | 0.04 |
| barePhpCall | (iv) | reference | 0.05 | 0.09 | 0.05 | 0.05 |
| barePhpCall | (vi) | port | 4.57 | 43.64 | 426.83 | not run |
| barePhpCall | (vi) | reference | 50.42 | 489.98 | 4892.92 | not run |
| goBareName | (i) | port | 0.93 | 1.06 | 2.61 | 2.65 |
| goBareName | (i) | reference | 2.82 | 2.75 | 2.70 | 2.62 |
| goBareName | (ii) | port | 0.88 | 1.08 | 2.56 | 3.22 |
| goBareName | (ii) | reference | 2.26 | 2.62 | 2.59 | 2.61 |
| goBareName | (iii) | port | 8.32 | 82.13 | 804.20 | 7993.91 |
| goBareName | (iii) | reference | 5.47 | 19.92 | 160.38 | 1570.45 |
| goBareName | (iv) | port | 10.27 | 99.90 | 983.89 | 9732.25 |
| goBareName | (iv) | reference | 15.63 | 114.78 | 1124.00 | 11035.34 |
| goBareName | (v) | port | 4.86 | 44.55 | 435.40 | not run |
| goBareName | (v) | reference | 54.92 | 530.76 | 4744.50 | not run |
| goBareName | (vi) | port | 4.87 | 45.66 | 438.22 | not run |
| goBareName | (vi) | reference | 52.46 | 508.06 | 4967.88 | not run |

Plainly, from the table: the time of shapes (i) and (ii) does not grow with the line, in either
engine. The time of shape (v), where the word before the name is the whole line, grows with that word,
and the time of shape (vi), blanks before the name, grows with the blanks, in both engines: each walks
back over what precedes its name. Neither makes a line of many calls slow: each call walks only the
blanks and the one word before its own name, and no two calls of a line share them, so the calls of one
line together read it at most once. The last branch of `isGoBareName`, for a non-call whose name is not
at its column (shape (iii)) and for a line with an unclosed quote (shape (iv)), reads the whole line,
once a question, in both engines. So the time grows with the line only where a question walks back over
a word or over blanks (shapes (v) and (vi)), or where the last branch of `isGoBareName` reads the whole
line (shapes (iii) and (iv)).

On the Go line of shape (iii) at 200,000 characters the port takes 7,994 ms and the reference 1,570 ms:
the port's search for the name is the slower of the two, though both grow alike.
## The supertypes a class's head names

`declaredSupertypes` (name-matcher.ts) answers the names a class declaration says it extends or implements. For
eleven languages it reads them from the lines of the class's own head: Pascal (`TFoo = class(TBase, IFoo)`), Ruby
(`class Foo < Bar`), PHP (`extends`), the TypeScript family (TypeScript, TSX, JavaScript, JSX: `extends` in the
head, type parameters and arguments left out), Python (the base list), and Java, C# and Kotlin (the clause after
`extends` or `implements`, or after the first `:`). Dart, Swift, Objective-C and Scala ask the project by the
class's name; those are the supertypes a type's declarations name (a separate module), and the dispatcher joins them later.

The port is `codegraph-kernel/src/resolve/head_supertypes.rs`, leaves over the kernel's `Context`: the core
`head_supertypes_of` takes the lines directly, and `head_supertypes` is the core on the lines a context gives. The
debug step `headSupertypes` frames a batch: the batch's reference side gets getFileLines (each file crosses as its
lines) or only readFile (each file crosses as its text, which the port splits with the splitter `lines_of` uses).
The port keeps no memo: the reference's memo only remembers answers that are pure functions of the class and its
file, so each question is answered afresh.

### Quirks kept

- JavaScript's `slice` on the start line: a start line of 0 reads the last lines of the file (`slice(-1, …)`), and a
  start past the file reads nothing. Python is different: its pythonBaseList reads `lines[startLine - 1]`, so
  start line 0 never holds a name.
- Python's base list is read from the head line to the larger of the end line and the start line; a comment is cut
  after the last line terminator of its text (a `#` before a lone CR stays); the brackets inside the list are
  removed innermost first (an unmatched `[` survives, so `class A(B[C):` gives B and C).
- The Java family's head is the nine lines from the start line joined by spaces, so a `//` comment takes the rest
  of the nine lines, and a `/* … */` comment is closed by a `*/` starting at least two units after its `/*` (`/*/`
  is not closed by itself). The names are a capital letter starting a run of word units anywhere, also inside a
  word (`myList, Other` gives List and Other).
- TypeScript's head: a `>` directly after `=` (an arrow) does not close a type-argument list.

### What the port reads once where the reference reads again

The reference's bracket removal runs its regular expression again until no bracket group is left; the port takes
the bracket pairs with one stack and removes them in one pass. The assignment and call cuts of Python judge each
run of word units once: a run that is not followed by the pattern fails at every start inside it alike, so it is
passed over whole. The Java family's comment search remembers how far a failed `/*` search read: every `/*` before
the line terminator that stopped it fails the same way, so a head of many unclosed comments takes time linear in
its length. Each of these is held by a growth test (see Growth).

### Counts

The proof (`scripts/resolve-head-supertypes-proof.mjs`, `projects` mode) indexed 45 real projects in the eleven
languages (the Pascal, Ruby, PHP, WordPress, TypeScript and JavaScript, Python, Java, C# and Kotlin folders of the
project corpus; WordPress with 3,000 files at most). It asked every class-like node (kinds class, interface, struct,
trait, enum, record, module) of 19,276 files: 59,511 classes, each asked three ways (as written, with CRLF texts,
and without getFileLines): 178,533 questions, of which 87,828 answers hold a name. Differences: 0 in every run.

| Language | Classes asked (as written) |
|---|---:|
| Pascal | 5,042 |
| Ruby | 5,103 |
| PHP | 2,391 |
| TypeScript | 2,699 |
| TSX | 374 |
| JavaScript | 7,180 |
| JSX | 562 |
| Python | 6,167 |
| Java | 7,829 |
| C# | 10,700 |
| Kotlin | 11,464 |

The test file (`__tests__/kernel-resolve-head-supertypes.test.ts`, 16 tests) holds the written rows: 28 Pascal,
Ruby and PHP rows, 15 TypeScript-family rows (each through TypeScript, TSX, JavaScript and JSX), 16 inner-name rows
(two with lone surrogates), 53 Python and Java-family rows (eight of them written to separate the planted faults).
The generated questions: 20,000 heads per language for Pascal, Ruby, PHP and TypeScript at three start lines and
three names (720,000 questions, in a looser and a tighter half), 20,000 each for Python, Java, C# and Kotlin (720,000
more), CRLF and no-getFileLines sets of 5,000 heads each per language (720,000 questions), tsx, javascript and jsx at
2,000 heads each (54,000), the inner names on 200,000 texts, the TypeScript class head and the two Python and
Java-family leaves on 200,000 texts each. In the tighter half of each language over a fifth of the answers hold a
name (measured with the reference alone: Pascal 35.9%, Ruby 31.4%, PHP 45.4%, TypeScript 41.6%, Python 22.2%, Java
53.9%, C# 50.7%, Kotlin 47.2%; Python's rate is capped because its start line 0 never holds a name).

### Planted faults

Sixteen faults in the names, Pascal, Ruby, PHP, TypeScript-family and dispatcher rules, each applied alone to the port,
built, and run against the test file: each failed a test on an answer, and the file was restored after each. Twenty
faults in the Python and Java-family rules: eighteen fail a test on an answer; two are speed faults, and the
growth tests catch them on their ratios: a bracket removal repeated until nothing changes (the plain way, innermost
group by group), and a comment search started again from each `/*`. A copy of the reference with one line of the
class head changed also fails on answers.

### Growth

The growth tests measure the port's `time:headSupertypes` on one question, the least of three sums of four runs,
at 2,500, 10,000 and 40,000 units, in four shapes: Python nested brackets, a Python base list with no `=`, a Java
run of capitals with no follower, and Java comments that never close (`/* ` repeated, a space after each opener: a
`/*` repeated with no space closes itself at each `*/` it forms). Each step's ratio must stay under 10, and the
largest size under 3 seconds. The ratios are judged off Windows only: there a reading follows the memory a call
touches, so a ratio between sizes misreads.

The growth readings of the port (taken once under a strict heavy ticket):

| Shape | 2,500 | 10,000 | 40,000 | Ratios |
|---|---:|---:|---:|---:|
| Python nested brackets | 0.065 ms | 0.247 ms | 0.889 ms | 3.79, 3.60 |
| Python base list, no `=` | 0.170 ms | 0.632 ms | 2.490 ms | 3.72, 3.94 |
| Java run with no follower | 0.057 ms | 0.213 ms | 0.817 ms | 3.71, 3.84 |
| Java comments, never closed | 0.268 ms | 1.045 ms | 4.205 ms | 3.90, 4.02 |

Each shape grows with the size (a 4x step is about 4x), where the faults above grow about 16x.

### Speed

Twenty thousand questions on one file of 20,000 one-line classes answer under five seconds in the port, for Python
and for Java (`time:headSupertypes`); the timed test is in the test file.

### Not verified

Linux and Windows. The growth ratios are not judged on Windows (see Growth).
## Ruby's ancestry

`src/resolution/name-matcher.ts` answers four questions about Ruby declarations from a context: what
a class or module mixes in, and its superclass (`rubyMixinsOf`); the ordered ancestors of a namespace
(`rubyAncestry`); the methods an owner declares under a name (`rubyMethodsOf`); and the class method a
class answers past its own (`findRubyClassMethod`). The port is `resolve/ruby_ancestry.rs`. Like the
Dart and Rust scope modules it is a set of leaves over the kernel's `Context` trait: nothing is
routed, no file under `src/` changed, and the crate holds no state of its own. The reference keeps four
memos per context; the port keeps the same four in a `RubyMemos` that the caller owns and passes to
each call (see "Its memos" below).

| Reference | Port | Answer |
|---|---|---|
| `rubyTestSuite`, `isRubyDeclarationVisible`, `rubyRunOf` | `ruby_test_suite`, `is_ruby_declaration_visible`, `ruby_run_of` | `Option<String>`, `bool`, `String` |
| `rubyNamespacesNamed`, `rubyConstantQn`, `isRubyNamespace` | `ruby_namespaces_named`, `ruby_constant_qn`, `is_ruby_namespace` | the namespace nodes in the context's order; the qualified name |
| `rubyMixinsOf(decl, ctx)` | `ruby_mixins_of(decl, ctx, memos)` | `Rc<RubyMixins>`: `prepended`, `included`, `extended`, `extended_when_included`, `superclass` |
| `rubyAncestry(qn, ctx, instance, from)` | `ruby_ancestry(qn, ctx, memos, instance, from)` | `Rc<Vec<String>>`, the ancestors without repeats |
| `rubyMethodsOf(owner, name, ctx, from)` | `ruby_methods_of(owner, name, ctx, memos, from)` | the method nodes, in the context's order |
| `findRubyClassMethod(qn, name, ctx, from)` | `ruby_class_method_of(qn, name, ctx, memos, from)` | `Option<Rc<Node>>` |

The debug step `rubyAncestry` answers each of them as JSON (the calls `testSuite`, `visible`,
`namespacesNamed`, `constantQn`, `mixinsOf`, `ancestry`, `methodsOf` and `classMethodOf`), and
`time:rubyAncestry` runs the same calls with the context built before the clock starts. The debug step
builds its own index of the context's nodes by id, before the clock too (the first node of an id wins), and its
`mixinsOf` call finds the declaration there: a call costs the same at any node count. The index is the step's
lookup, not the reference's, and it changes no answer. A declaration's
lines are read as the reference reads them: the context's lines when it has them, else the file's text
split on `\r?\n` (`ruby_lines`).

### The patterns

Five matchers are written by hand, each beside its JavaScript source, none through the regex layer:

- the suite folders, `/(?:^|\/)(?:tests?|specs?)\//`, and the code folders, `/(?:^|\/)(?:lib|app)\//`:
  the first `test/`, `tests/`, `spec/` or `specs/` folder of a path, at its start or after a slash, and
  whether a `lib/` or `app/` folder comes before it, up to and including the slash that closes it;
- the superclass, `/^\s*class\s+[\w:]+\s*<\s*(::)?([A-Z][\w:]*)/`, on the declaration's first line;
- the opener of a concern block, `/^(\s*)included\s+do\b/`, and its closer: the reference builds
  `new RegExp("^" + blanks + "end\\b")` for each opener, and the port compares the line with the
  opener's own blanks, the word `end` and a word boundary;
- the mixin line, `/^\s*(include|extend|prepend)\s+([A-Z:][\w:]*(?:\s*,\s*[A-Z:][\w:]*)*)(?![\w:]|\s*[.(])/`.

The mixin line gives a name back in one way only. Its list of names is read as far as it goes, and the
lookahead then asks that the next unit be neither a name unit nor a `.` or a `(` after blanks. Where it
is a `.` or a `(`, the engine gives back the last `, Name` of a list of two or more names (`include A, B.c`
mixes in `A` alone), and a list of one name fails (`include A.new` and `include A (x)` mix in nothing).
The port reads the longest list and does the same in `mixin_line`: it drops the last name of a list of
two or more when a `.` or a `(` follows, and gives no match otherwise.

### Its memos, and that no answer depends on their order

The reference keeps four memos per context: the mixins of a declaration by its id (`RUBY_MIXINS`), the
ancestors by instance, the run of `from` and the qualified name (`RUBY_ANCESTRY`), the owners of a method
name (`RUBY_METHOD_OWNERS`), and the class method by the run of `from`, the qualified name and the name
(`RUBY_CLASS_METHODS`). Each remembers a function of the context's data, so the answer to a question
cannot depend on the questions asked before it. `RubyMemos` holds the four as `RefCell` maps and is
`Default`; the caller owns it, and the debug step makes one for each call list, as the reference's memos
live as long as its context. The test file asks the written models and the generated projects three
ways (a fresh `RubyMemos` for each call, one for all calls in order, and one for all calls in reverse),
and each way gives the reference's answers.

The port keeps two more per-file reads in the same `RubyMemos`, for the same reason (a file is read once, not
once per declaration): the file's lines (`lines_of`), and the `(start, end)` lines of its class and module
nodes sorted by start line (`spans_of`, a stable sort). The nodes nested in a declaration are the spans between
its first and last line, found by a binary search, and whether a line is inside one of them is one more
search. The `included do` openers whose search found no `end` are kept by their indentation: a later opener
with the same indentation searches a shorter stretch of the same lines up to the same limit, so it is not
searched again.

### Quirks kept

- A nested class, of any language, hides its own lines from the enclosing declaration's mixin read: the
  reference's `inNested` tests every class or module node of the file, whatever its language.
- An `included do` whose `end` is indented differently never closes: an `extend` after it is not taken
  into `extendedWhenIncluded`, though the lines after it still count as the class's own.
- At most 250 names are ever seen by one ancestry, so a chain of 300 modules stops at the 250th.
- A class written `::Name` is indexed under the name `::Name`, and `namespacesNamed('Name')` finds it
  too; a constant written with a leading `::` in a mixin line or a superclass is looked up from the top
  level.

### How it was proven

**The test file** (`__tests__/kernel-resolve-ruby-ancestry.test.ts`) runs the written models (every row
of the mixin and superclass table, the `included do` shapes, CRLF text, a model without `getFileLines`,
the paths of the suite table), and generated projects of 5 to 40 namespaces (300 with LF, 100 with CRLF,
100 without `getFileLines`, seed 13) with every call each is held to. It was 17 of 17 when the port first
landed, and 45 of 45 with the memos (`RubyMemos`); it is 76 of 76 at the final commit, the growth tests included
(see "Growth"). The counts are from the logs of those runs.

**The projects.** `scripts/resolve-ruby-ancestry-proof.mjs projects` indexes a copy of each project as the
via-import harness does, with the route off, and reads its model: every Ruby class, module and method
node, and the text of every `.rb` file. Its calls are: `mixinsOf` of every namespace; `namespacesNamed`
and `ancestry` of every namespace name, with `instance` false and true, from absent and from the first
production, test and spec file (the ones the project has); `methodsOf` of every owner and method name,
with the same four `from`; and `classMethodOf` of every namespace with every name of the static methods
and of the methods of the `ClassMethods` modules (300 at most, a seeded sample beyond that), from absent
and from the first test file. The same model with CRLF texts and the same model without `getFileLines`
are asked `mixinsOf` and `ancestry`. Each call list is one debug step, so the port's memos live for the
whole project, as the reference's do.

Eleven projects were asked this way, one process for each project's list: hanami (a framework with
concerns), sinatra, devise, jekyll, minitest (a gem with a `test/` folder), factory_bot (a gem with a
`spec/` folder), sidekiq, puma, rspec-core, rubocop and mastodon (an application). Each gave the same
answers as the reference on every call, the CRLF texts and the model without `getFileLines` included:

| Project | `.rb` files | Namespaces | Methods | Calls | CRLF / no `getFileLines` (`mixinsOf` and `ancestry`) | Differences |
|---|---|---|---|---|---|---|
| hanami | 265 | 431 | 727 | 24,690 | 1,427 / 1,427 | 0 |
| sinatra | 147 | 269 | 836 | 56,579 | 1,789 / 1,789 | 0 |
| devise | 197 | 361 | 679 | 45,575 | 1,951 / 1,951 | 0 |
| jekyll | 162 | 333 | 1,042 | 50,195 | 1,497 / 1,497 | 0 |
| minitest | 36 | 120 | 741 | 13,908 | 714 / 714 | 0 |
| factory_bot | 135 | 127 | 314 | 4,036 | 523 / 523 | 0 |
| sidekiq | 168 | 392 | 976 | 77,208 | 2,078 / 2,078 | 0 |
| puma | 205 | 331 | 2,512 | 50,617 | 1,945 / 1,945 | 0 |
| rspec-core | 233 | 466 | 1,297 | 92,477 | 2,266 / 2,266 | 0 |
| rubocop | 1,800 | 3,696 | 8,439 | 302,934 | 10,194 / 10,194 | 0 |
| mastodon | 3,368 | 2,503 | 8,492 | 545,472 | 16,747 / 16,747 | 0 |
| **Total** (11) | **6,716** | **9,029** | **26,055** | **1,263,691** | | **0** |

The calls by kind, over the eleven projects' main lists: `mixinsOf` 9,029, `namespacesNamed` 5,212,
`ancestry` 32,102, `methodsOf` 79,792, `classMethodOf` 1,137,556. The two variant lists repeat
`mixinsOf` and `ancestry` (41,131 calls each); 1,345,953 calls in all, none different.

**rails is run on a sample.** Its 3,508 `.rb` files (10,854 namespaces, 7,575 of them with distinct
names) were asked the same lists, except one: the class-method step asks 1,500 of the 7,575 qualified names,
a seeded sample (seed 13), and the other steps ask all of them. The reference's `classMethodOf` scans every
node of the context for each answer, so the full list (about three million calls) did not finish inside a
5,400-second limit in an earlier run, and that run is not counted. The sampled run finished in 4,140 seconds
with 1,200,909 calls and no difference, in its main lists and in both variants.

**Planted faults.** Twelve faults were planted in the first port (one at a time, each caught or, for one,
shown to change no answer) and fourteen in the memo port. Eleven of the first twelve were caught by the
test file, and the twelfth changes no answer: the prefix check that a bare name is never tried is moved
to the top of the loop, but both branches return the name, and the qualified-name check on it either
returns the name or falls through to return it. The fourteen memo faults were each caught by two to
seven tests and by the generated projects: a memo key that leaves out `instance`, one that leaves out
the run of `from`, an ancestry that visits extended modules when `instance` is true, and so on. None of
the fourteen changes no answer.

**Planted faults in the reads.** Eight faults were planted in the port after its reads changed (one at a time,
the intended copy restored and checked after each): the end filter of the nested classes dropped; a nested
span taking the node's own end instead of the largest so far; the nested check strict on the start line; the
`included do` search not kept by indentation; the mixin groups joined in line order, and then reversed with
their names; one lines key for every file; the spans of every node kind. Six were caught on an answer by the
existing tests. The `included do` search and the spans of every node kind were not, and each got a written model
that the tests then hold (an `included do` that never closes, followed by one at another indentation that does,
with an `extend` inside; an `include` line inside a method of the class). The test file also reads another copy
of the reference, named by `CODEGRAPH_RUBY_ANCESTRY_REFERENCE`: with one line of that copy changed (`push` for
`unshift` in `rubyMixinsOf`), 13 tests fail on an answer.

### Growth

`growth` asks four shapes at three sizes each, the reference and the port, the least of three readings
each. A reference reading is taken on a fresh context; a size is not run for the reference when the size
before it took over 30 seconds. An engine's steps are judged by the ratio of time to size: a step is in
proportion when its time ratio stays under the size ratio raised to log 6 / log 4, which is a time ratio
under 6 for 4 times the size. The shapes:

- (i) one file of n classes, each `class C<i> < Base` with one `include M` line, and `mixinsOf` of every
  class (n = 500, 2,000, 8,000);
- (ii) a chain of n modules, each including the next (n = 50, 100, 200), and `ancestry` of the first,
  asked 2,000 times with `from` a different file of one suite (`spec/`) each time;
- (iii) one class of n lines that are all `included do`, with no `end`, and `mixinsOf` of the class
  (n = 500, 2,000, 8,000);
- (iv) one module of n nested classes of five lines each, the module's own `include` on its last line,
  and `mixinsOf` of the module and of every class (n = 500, 2,000, 8,000).

The reference is not changed. Its 4x steps in the first run are: `classes` 12.74 and 17.48, `includedDo` 5.05 and
15.81, `nested` 15.64 and 17.37 (the second run, where it ran again: `classes` 13.02 and 17.44, `nested` 15.57 and 17.15).
On `classes` and `nested` every step is 12.7 to 17.5, close to the square of 4 (16); `includedDo` grows more slowly at
its first step (5.05). The port's time is below. Two runs under the heavy lock
were taken: all four shapes, and then `classes` and `nested` again after the port's lookup of a declaration by
id was built once per context. The reference figures are from the first run for every shape.

| Shape | n | Calls | Reference, ms | Port, ms | Steps, reference | Steps, port |
|---|---|---|---|---|---|---|
| (i) classes | 500 / 2,000 / 8,000 | 500 / 2,000 / 8,000 | 22.4 / 285.6 / 4,991.3 | 0.61 / 2.55 / 10.73 | 12.7, 17.5 | 4.2, 4.2 |
| (ii) chain (steps of 2x) | 50 / 100 / 200 | 2,000 each | 1.4 / 1.6 / 5.4 | 1.47 / 2.73 / 5.06 | 1.2, 3.3 | 1.9, 1.9 |
| (iii) `included do`, no `end` | 500 / 2,000 / 8,000 | 1 | 3.8 / 19.2 / 303.0 | 0.02 / 0.08 / 0.29 | 5.1, 15.8 | 3.8, 3.8 |
| (iv) module of nested classes | 500 / 2,000 / 8,000 | 501 / 2,001 / 8,001 | 27.9 / 435.6 / 7,567.3 | 0.77 / 2.97 / 12.55 | 15.6, 17.4 | 3.9, 4.2 |

The steps are time ratios for a 4x step (for (ii), a 2x step): a step is in proportion under 6 for 4x and under
2.45 for 2x. All answers were equal to the reference's at every size the reference ran, and every growth test
passes: each step of the port is under ten for (i), (iii) and (iv), and under five for (ii).

**The first reading of (i) and (iv).** In the first run the port's steps on (i) and (iv) from 2,000 to 8,000 were
13.1 and 12.4, so the port grew with the square there too. The cause was the debug step's lookup of the
declaration of each `mixinsOf` call: it scanned every node of the context, once per call, and (i) and (iv) ask
one call per node. The lookup is now built once per context, and nothing else in the port changed; the steps
are then 4.2 and 4.2 on (i), and 3.9 and 4.2 on (iv).

**What the port keeps.** Per file, its lines and its sorted class and module spans, each read once; per
declaration, the nested spans found by a binary search, and the `included do` openers whose search found no
`end` by their indentation; the mixin lists are built as groups and joined once, in reverse order of lines. The
growth of (iii), with one call, is the search of each opener for its `end`, which is now done once per indentation.

**Undo checks.** Each growth test fails for its own reason when the change it measures is undone. With the old
filter over every node of the file for each declaration put back, (i) and (iv) fail on their ratio from 2,000
to 8,000 (17.1 and 16.4). With the search for every `included do` opener put back, (iii) fails (13.9 from 2,000
to 8,000).

## The supertypes a type's declarations name

`src/resolution/name-matcher.ts` asks the project by a type's name for four languages: Dart
(`dartHeadOf`, `dartSupertypesOf`), Swift (`swiftHeadOf`, `swiftDeclOf`), Objective-C
(`objcSupertypesOf`) and Scala (`scalaSupertypesOf`). The port is `resolve/named_supertypes.rs`. Its
functions are leaves over the kernel's `Context` trait: each reads the declarations of a name, keeps no
memo, and is answered for its own inputs. Nothing is routed, and no file under `src/` changed. The
dispatcher (`declaredSupertypes`), which routes a type to these readers, comes with the port of the
other languages' heads; the debug step answers its call `declared` with `"notPortedYet"` until then.

| Reference | Port | Answer |
|---|---|---|
| `dartHeadOf(decl, ctx)`, `dartSupertypesOf(name, ctx)` | `dart_head_of`, `dart_head_in`, `dart_supertypes_of` | `{supers, extension}`; the names in order, repeats kept |
| `swiftHeadOf(decl, ctx)`, `swiftDeclOf(name, ctx)` | `swift_head_of`, `swift_head_in`, `swift_decl_of` | `{supers, extension}`; `{supers, projectType}` or `NotAnswered` |
| `objcSupertypesOf(name, ctx)` | `objc_supertypes_of`, `objc_super_in` | the superclass of each `class` declaration, once each, then the system row; or `NotAnswered` |
| `scalaSupertypesOf(name, ctx)` | `scala_supers_in`, `scala_supertypes_of` | the names in order, without the type's own name, `with` or `derives` |

The debug step `namedSupertypes` answers the calls `dartHead`, `dartSupers`, `swiftHead`, `swiftDecl`,
`objcSupers` and `scalaSupers`; `time:namedSupertypes` runs them with the context built before the clock
starts. Two binary-frame steps, `dartHeadLines` and `scalaSupersLines` (and `swiftHeadLines`,
`objcSuperLines`), answer one declaration's head or superclass from its lines, each text carried as UTF-16
units, so a lone surrogate reaches the readers. A declaration's lines are read as the reference reads them:
the context's lines when it has them, else the file's text split on `\r?\n` (Dart, Swift, Scala), or on
`\n` alone (Objective-C, where a `\r` stays at a line's end).

### The quirks the port keeps

- `mixin` and `extension` are Dart kinds the reference lists in `DART_TYPE_KINDS`. No node carries
  either kind today (the engine extracts a Dart mixin or extension as a `class`, and the kind list has
  neither), so the port keeps both strings and no fault is planted for them.
- Twelve names every JavaScript object inherits (`constructor`, `toString`, `__proto__` and ten more)
  are read by the reference from plain objects. For Swift the reference throws; for Objective-C it puts a
  value that is no name into its list. The port answers `NotAnswered` (`"notAnswered"` on the debug step)
  exactly there, and answers the superclasses it finds for them as it does for any other name.
- The line limits: a Dart head reads 41 lines from its start, a Swift head 21, a Scala head 13. An
  Objective-C declaration has no limit: its superclass is the first `@interface` line of its span, and a
  span of any length is read to its end.
- The Objective-C lines are split on `\n` alone, so a `\r` at a line's end stays in the line; the
  superclass name stops before it, and the answer does not change.

### What is held to the reference

Every comparison is an answer as JSON, reference against port, through the debug step on a data context.
The test file holds the written rows of each language's table (Dart 18, Scala 14, Swift heads 23, Swift
declarations 9, Objective-C 15), the written models of the quirks above, generated projects of each
language (300 with LF, 100 with CRLF and 100 without `getFileLines`, seed 15 and 17), and 100,000 generated
heads per leaf step (seed 16 for Dart and Scala, seed 18 for Swift and Objective-C), with lone surrogates,
NULs, U+2028 and lone carriage returns among their units.

The real projects are indexed by the engine in a temporary copy, and every node of the four languages is
asked as the reference asks it: each type node's head, and each name a node of each language carries, as
written, with CRLF texts, and without `getFileLines`. The sweep ran on six projects per language:

| Language | Projects | Calls compared (three variants) | Differences |
|---|---|---|---|
| Dart | dio, flame, get_it, http, provider, riverpod | 104,229 Dart calls, 402 Objective-C and 348 Swift | 0 |
| Swift | Kingfisher, RxSwift, SnapKit, swift-argument-parser, swift-nio, vapor | 94,878 Swift calls, 426 Objective-C | 0 |
| Objective-C | IGListKit, MBProgressHUD, Masonry, ReactiveObjC, fmdb, pop | 14,169 Objective-C calls, 2,238 Swift | 0 |
| Scala | cats, circe, fs2, scalafmt, scopt, upickle | 56,016 Scala calls | 0 |

### The planted faults

For the Dart and Scala readers, twenty-one faults were planted in the readers, the walks, the matchers and
the line windows, one at a time; each made at least one test fail on an answer. The mixin kind is not planted
(see above). For the Swift and Objective-C readers, nineteen faults were planted, one at a time. Eighteen
made at least one test fail on an answer. One does not change an answer: reading the file split on
`\r?\n` where the port splits on `\n` alone, because the superclass name stops before the `\r` and the
line count is the same. One fault (the Objective-C table consulted by a Swift name) was
replaced by one that changes an answer: the Objective-C table is never consulted, so `UIButton` answers
nothing.

### Growth

The port's time is linear in the input, and each step of a 4x size is judged against a ratio under eight.
Shapes: `one`, n one-line declarations of different names in one file, each asked; `same`, one name in n
files, asked; `head`, one declaration whose head is n lines, its name asked 2,000 times. Times are the
least of three readings, in milliseconds, on the strict heavy ticket:

| Language | Shape | 500 | 2,000 | 8,000 | Port step ratios | Reference step ratios |
|---|---|---|---|---|---|---|
| Dart | one | 0.43 | 1.71 | 6.85 | 4.00, 4.02 | 11.51, 15.73 |
| Dart | same | 0.45 | 1.83 | 7.35 | 4.04, 4.02 | 1.96, 4.17 |
| Dart | head | 4.25 | 4.32 | 4.46 | 1.02, 1.03 | 1.71, 2.62 |
| Swift | one | 0.45 | 1.81 | 7.15 | 4.04, 3.95 | 13.06, 15.69 |
| Swift | same | 0.45 | 1.78 | 7.20 | 3.98, 4.05 | 3.92, 3.82 |
| Swift | head | 2.49 | 2.53 | 2.65 | 1.02, 1.05 | 0.70, 2.49 |
| Objective-C | one | 0.35 | 1.37 | 5.55 | 3.95, 4.05 | 15.61, 16.15 |
| Objective-C | same | 0.38 | 1.51 | 6.17 | 3.99, 4.08 | 4.09, 4.04 |
| Objective-C | head | 0.57 | 0.60 | 0.74 | 1.05, 1.23 | 1.75, 2.25 |
| Scala | one | 2.03 | 8.46 | 35.05 | 4.16, 4.14 | 11.06, 14.03 |
| Scala | same | 0.43 | 1.71 | 7.03 | 3.94, 4.11 | 4.07, 4.35 |
| Scala | head | 3.21 | 3.27 | 3.37 | 1.02, 1.03 | 1.57, 2.27 |

The reference is quadratic in shape `one`: each of its calls filters every node of the context. The port
answers the same calls with an index, so its time follows the input. Shape `head` is flat in the port at
every size, because a head is read only to its line limit; the reference reads its whole span. The
largest port time, 35 ms, is well under the three-second bound.

Two faults were planted to show that the growth tests can fail, each measured under the strict ticket and
restored before the next. The growth tests run the intended port at 500, 2,000, 8,000, 32,000 and 128,000
lines, in increasing order. Each step is held under eight (four times the size takes at most eight times as
long), and a size whose least reading is over three seconds fails at once, with no larger size measured. The
intended port's steps are 3.91 to 4.76 up to 128,000 for all four languages and both shapes.

The first fault reads every line of the file at the top of each head reader. It fails shape one for Dart
(steps 4.70, 9.46, 14.85, 14.98; 5,609 ms at 128,000), Swift (4.42, 9.09, 12.66, 15.01; 4,887 ms) and Scala
(4.16, 5.20, 7.75, 12.10; 5,722 ms), and passes shape same. Scala's head reader grows more slowly, so its
steps stay under eight until 128,000, where the bound catches it. A Dart shape-one test on this fault fails in
3.4 seconds of test time, so a regression of this kind ends within a minute.

The second asks a name's nodes again inside the loop over its declarations. It fails shape same for all four
languages: Dart (steps 10.37, 22.62, 9.77, 64.06), Scala (13.19, 17.95, 9.68, 58.81), Swift (13.79, 16.76,
12.02, 50.02), and Objective-C (15.71, 16.65, 10.93, then 3,388 ms at 32,000, over the bound).

## Rust's module system, part one (the leaves)

The first of three packages cut from the closure of `isRustNameInScope` (name-matcher.ts): the functions
of the closure that call nothing not yet ported. `rust_modules.rs` ports them statement for statement, and
`rustModules` (`json:rustModules`, `time:rustModules`) answers each on one input, through the debug step only.
Nothing is routed: `RESOLVE` and `kernel-route.ts` are unchanged, and the route's timing is unchanged with it.

**What is ported.** From `frameworks/cargo-workspace.ts`: `GLOB_CHARS`, `SKIP_DIRS`, `MAX_GLOB_WALK_DEPTH`,
`getSection`, `extractQuotedValues`, `getArrayValue`, `parseTargetPaths`, `addCrateAlias`, `cleanPath`. From
`name-matcher.ts`: `rustModuleDir`, `rustModuleName`, `rustJoin`, `rustParentDir`, `rustManifestDependencies`,
`rustCrateDirOf` (with the crate graph's `fileCrate` kept), `rustUseTreeBindings`, `rustCodeBraces`,
`isRustMacroBrace`, `rustBlockAt`, `rustBraceDepth`, `rustHasInlineModules`, `rustAttributesBefore`,
`rustWalkKey`, `rustCfgChoice`, `rustEnumVariants`, `declaresRustVariant`, `rustImplLineAt`, `rustWrittenBare`,
`isRustAssocBinding`, `rustQualifiedSelf`, `parseRustImplHeader`, and the constants `RUST_PRELUDE`,
`RUST_STD_ROOTS`, `RUST_MODULE_ITEM_KINDS`, `RUST_ASSOCIATED_KINDS`, `RUST_MOD_DECL`.

**What was reused.** The JavaScript string and regular-expression layer throughout: `jstext` (white space,
`trim`, word and boundary tests, line terminators), `jspath::posix` (`basename`, `dirname`, `join`), `jsre` for
every pattern (the reference's own source, kept beside each use), the `strip` step protocol (`steps`, `In`,
`json_units`, `json_ints`), `node` and `data_context` for the context readers, and `context::Context`.
`escapeRegExp` is not ported: the reference uses it to build a literal pattern, and the port matches the
literal.

**The memos.** The reference keeps `WeakMap<ResolutionContext, …>` constants. `Memo<K, V>` keeps a value under
(session, key) and drops everything when the epoch moves, as `clearCaches()` does; `RustMemos` holds the
memos whose value types this part states (RUST_CRATES, RUST_DEPENDENCIES, RUST_CRATE_GRAPHS, RUST_IMPL_HEADERS,
RUST_SCOPED_REFS, RUST_FILES_BY_DIR). The memo constants left for parts two and three, each with the reference function that fills it: `RUST_PATH_DECLS` (`rustPathDeclsIn`), `RUST_PATH_LOADS` (`rustPathLoads`), `RUST_PATH_LOADERS` (`rustPathLoaders`), `NO_RUST_PATH_DECLS` (the shared empty answer of `rustReadPathDecls`, `rustPathDeclsIn` and `rustPathLoaders`), `RUST_USE_ITEMS` (`rustUseItems`), `RUST_VISIBLE_ITEMS` (`rustUseItemsAt`) and `RUST_GLOB_ITEMS` (`rustGlobItems`). Also left: `RUST_USES`, and `lastRustNameRead`, a `let` in the reference. The reference clears all of them in `clearNameMatcherMemos`; the port does not yet hold any of them.

**How it was proven.** The reference is the TypeScript source, cut out by name and transpiled as the build
compiles it (`scripts/resolve-rust-modules-lib.mjs`); every answer is canonical JSON text on both sides. Written
cases cover each parser on the shapes the task names. Generated cases (seeded, `scripts/resolve-rust-modules-proof.mjs
generated`) draw Rust texts, Cargo manifests, module lists, blocks, nodes and contexts from the generator's own
alphabets; a generator that rarely reached a branch was reworked until each step's answers were varied.
Real projects are read, never copied or indexed: each Rust file's names, braces, attributes, `use` trees, `impl`
headers and lines, each manifest's sections, members and dependencies (`projects` mode). The growth of the four
scanners is timed on 500, 2,000, 8,000 and 32,000 lines (`growth` mode and the test file's growth test, off
Windows, under a strict heavy ticket).

**Faults planted** (each fails a test; the file is restored from a pristine copy and compared after each one): a brace inside a string counted (fault 1: the string branch of the brace scanner no longer skips the string); `#[path …]` ignored; a cfg choice reversed; a renamed dependency read by its key; a memo kept across an epoch; and a whole-file read per call in the `rustBlockAt` step (fault 6). Faults 1 to 5 each made the module's Rust unit tests fail (cargo test rc 101, restored identical). Fault 6 is caught by the growth test under a heavy ticket: `rustBlockAt` read 0.02, 0.38, 5.84 and 92.67 ms at 500, 2,000, 8,000 and 32,000 lines, and the test's bound (8 times the last, with a 0.5 ms floor) failed at 8,000 lines; the file was restored identical.

**Results.** On the final module (H4, after the helper reuse and the impl-line reader):

- Generated cases: 3,000 seeded inputs for each of the 36 steps, 93,005 answers, 0 differences (`logs/h4-generated-3000.log`).
- Real projects, read only (axum 309 Rust files, clap 337, regex 227, rustfmt 1,019, serde 208, syn 133): 351,628 answers, 0 differences.
- Fuzzes of 200,000 random texts each, over the characters each scanner branches on: braces 0 differences; use trees 0 differences.
- Rust unit tests of the module: 12 passed, 1 ignored (the benchmark `bench_bare`). Full kernel `cargo test --release`: 461 passed, 0 failed, 1 ignored (`logs/h4-cargo-full.log`).
- The test file (31 tests) passed 31 of 31 under a light job (`logs/h4-test-file.log`). The strict heavy runs are waived for this package.
- Growth, port in the test's own timing (the kernel's round trip and the reference's canonical JSON on both sides): `rustCodeBraces` 0.21, 0.21, 0.75 and 3.53 ms at 500, 2,000, 8,000 and 32,000 lines (step ratios 0.97, 3.65, 4.71); `rustBlockAt` step ratios 1.57, 3.28, 3.49; `rustUseTreeBindings` 0.70, 2.82, 10.98 and 43.18 ms against the reference's 1.06, 3.28, 7.78 and 45.02 (step ratios 4.01, 3.89, 3.93); `rustAttributesBefore` stays under 0.05 ms, below the bound's floor.
- Bench, the Rust function alone against the reference function alone on the same texts (`bench_bare`, least of three): `rustCodeBraces` 0.02, 0.07, 0.27 and 1.07 ms against 0.13, 0.23, 0.73 and 3.37 ms; `rustUseTreeBindings` 0.24, 0.93, 3.74 and 15.12 ms against 0.59, 1.24, 4.66 and 26.45 ms. The port is faster than the reference on both at every size.
- Reader of an impl header's line (`rust_impl_line_at`, 2,000 calls per size, `logs/h4-impl-line-growth.log`): 1.01, 2.32, 2.37 and 2.35 ms at 500, 2,000, 8,000 and 32,000 lines. The first version copied the file's lines on every call and grew with the file: 20.97, 89.79, 342.42 and 1,370.46 ms on the same run, where the growth test fails (`logs/h4-impl-line-growth-OLD.log`). The reader now uses the context's own line table and scans back from the query line only as far as the nearest header.
- Per-call cost of `find` (`logs/h4-find-per-call.log`: 2,000 calls per size, each searching a text of that many lines for a pattern that never matches): 5.76, 19.93, 79.27 and 311.10 ms at 500, 2,000, 8,000 and 32,000 lines. Each `find` builds its text's search form, so its cost grows with the text it is given. No caller passes a file-sized text: the brace scanner's windows are 12 units, the other callers pass one line, one field or one path, and `rust_mod_decls` builds its text once. The doc comment on `find` says so.
- Helpers: the port uses the kernel's own `json_units` and `json_ints` (`resolve/strip.rs`) and `find_units` (`preparse/ccpp.rs`) in place of local copies. The two split functions stay, because the Dart splitters are methods on their own line table, not slice helpers.
- Each of the 26 patterns carries a line comment above it with its JavaScript source and flags, and the reference file it comes from (`name-matcher.ts` or `cargo-workspace.ts`); a script checked each one against the reference literal.
- Kernel vitest, the whole `__tests__/kernel-` set, light job (`logs/h4-kernel-vitest.log`): 47 files passed, 3,490 tests passed, 4 skipped, 0 failed.

**The earlier growth result, and its cause.** A light run had shown `rustCodeBraces` growing 10.5, 15.0 and 14.9 times per four times the lines. The reference grew linearly on the same texts (0.13, 0.24, 0.92 and 3.79 ms). The cause was in the shared regex layer: `JsText::ascii()` re-checked the whole text's UTF-8 on every search, and a scan that searches once per match paid for the whole text each time. The fix is its own commit, `c9145fa8`, which also carries the growth test for that layer (before: 0.80, 8.57, 153.64 and 2,428.25 ms, the test fails; after: 0.12, 0.47, 1.33 and 5.48 ms). The brace scanner was also rewritten by hand, since a regex search per match cost more than the scan itself. The use-tree scanner was rewritten the same way after the bare benchmark showed it slower than the reference.

**Not in this package:** routing (`RESOLVE` is unchanged, and nothing reads these functions from the route yet), and the three parts that come after this one.

## The name matcher's shared predicates, second half

The second half of name-matcher.ts's shared core: the predicates and small matchers that every language's
references run (`codegraph-kernel/src/resolve/nm_core_b.rs`). Nothing is routed: no TypeScript function calls
these yet. Later Rust code calls them, and each is proven against its reference through the debug step
`json:nmCoreB` (`scripts/resolve-name-matcher-core-b-lib.mjs`, `scripts/resolve-name-matcher-core-b-cases.mjs`, `scripts/resolve-name-matcher-core-b-written.mjs`,
`scripts/resolve-name-matcher-core-b-proof.mjs`, `scripts/resolve-name-matcher-core-b-projects.mjs`, `__tests__/kernel-resolve-name-matcher-core-b.test.ts`).

**Ported: 45 units.** `isDartChainLink`, `isDartMemberRead`, `isDartAnnotation`, `isUnnamedTestDouble`,
`receiverLink`, `stdMethodNames`, `isStdMethodName`, `dartExtensionDecl`, `isDartUnnamedExtensionMember`,
`isKotlinNumberBitwise`, `isVbScopedCall`, `isVbUnqualifiedName`, `phpSelfReceiver`, `rustNameSets`,
`withoutImportNodes`, `callableNodes`, `endsAtScopeBoundary`, `isMethodOwnerKind`, `lastQualifiedSegment`,
`isPathHolder`, `literalPlaceOf`, `objectLiteralOwnerOf`, `cppSpecializationPool`, `cppQualifierSpecializationPool`,
`isUndeclaredTypeName`, `getInferScanStates`, `memoPatterns`, `anyReceiverPatterns`, `enclosingScopeStartLine`,
`latestAround`, `isForeignReceiverSelfLoop`, `isPythonImportStatementModule`, `preferGoBuildTwin`,
`rustChainedCallByName`, `rubyMethodsOfKindFirst`, `isUnresolvedJsMemberCall`, `namesExternalType`, `flatWord`,
`splitCamelCase`, `pathProximityFromDirs`, `computePathProximity`, `isDecisiveSameFileMatch`, `sharedDirDepth`,
`closestCopy`, `isReceiverLessSolidityCall`.

**Not ported: seven units**, for a later port with their larger helpers. Each line names the helpers it needs
that are not ported (sizes in lines):
- `matchGoIndexedCall`: `goReceiverChainType` (84), `goChainLinks` (52).
- `matchGoChainedCall`: `goReceiverChainType` (84), `goChainLinks` (52).
- `matchGoBuiltinReceiverCall`: `goScopeIndex`, which reaches `readGoScopes` (114); ported only in the Go scopes port, not yet in this tree.
- `matchJsStoreBindingCall`: `matchDestructuredStoreCall` (47), `matchSelectedStoreCall` (40).
- `retargetSelfOverload`: `swiftOverloadForClosure` (53).
- `isOutsideJsLocal`: `jsCodeWordSites` (44), reached through `jsFunctionLocalScope`.
- `isKotlinSupertypeVisible`: `kotlinLambdaReceiver` (41), reached through `kotlinHierarchyAt`.

**Helpers ported** (each under 40 lines, reached by the 45 units): `isReceiverLessDartCall`, `hasNoReceiverOnLine`
(its memo dropped: the answer depends on the reference and the line only), `readNoReceiverOnLine`, the std-name
sets, `literalPlaceOf`'s block reader (`holderExtent`, `readJsBlocks`, `jsOffset`, `jsBlockAt`), the C++
template-argument readers (`cppTemplateArgumentsAfter`, `cppTemplateArgumentsEnd`, `splitCppTopLevel`,
`cppTemplateArgumentKey`), the C++ template-parameter chain of cpp-type-aliases.ts (`cppTemplateParameters`,
`collectTemplateHeader`, `addTemplateParameter`, `stripCppTemplateArguments`), the C# attribute and extension
readers (`csharpPastAttributes`, `csharpDeclarationSource`, `isCsharpExtensionMethod`, `isCsharpExtensionElementCall`),
Go's package clause and build constraints (`goPackageClause`, `goFileConstraint`, `goParseBuildExpr`,
`goParsePlusBuild`, `goBuildTagHolds`, `GO_BUILD_TARGETS`), `enclosingScopeStartLine`'s `latestAround`, and the
Kotlin, VB and PHP tables. The reference's own memos keyed by node, ref or file are not kept: each answer is a
function of its inputs, so a fresh computation gives the same answer. Two are state, not cache:
`getInferScanStates` keeps its map in the context's file memo, and `memoPatterns` keeps the reference's FIFO
cap of 8,192 keys in a thread-local cache.

**Reused from main**: the regular expressions of `jsre`, the JavaScript string helpers of `jsstring` and
`jstext`, `strip` (`stripCommentsForRegex`, `blankStringContents`), `nodes_around` (`nodesAroundLine`),
`jspath::posix` (`basename`, `dirname`), the DataContext and the `Context` seam.

**Proof.**
- Written cases: 326 over the 45 units, at least four each (CRLF texts, non-ASCII names, a file without the line,
  a receiver on the line above, a Go build constraint, a Rust chain, a Dart extension, C++ template arguments
  written with `->`): zero differences on the clean build.
- Generated cases: 3,000 seeded inputs a unit, 135,000 in all, from generated projects of files, nodes and
  references drawn from the shapes each unit reads, with the language each unit reads forced most of the time and
  the references written as the calls of the text: zero differences on the clean build.
- Real projects: the index of each project in its own copy, its real text, nodes and every call written in its
  files. Thirteen projects (chi, Slim, guzzle, Twig, gson, junit4, zap, requests, black, hono, zod, Dapper, moshi),
  4,650 cases each over the 31 units those inputs reach (the other 14 take a pattern list, a path or a text, and the
  generated cases hold them): 60,450 cases, zero differences. The run prints one line per unit with its cases,
  differences and true answers.
- Rust unit tests: seven on the units of more than 20 lines and the memo cap, with expectations read off the
  reference. The whole kernel, `cargo test --release`: 460 passed, 0 failed.
- Growth, one case on a file of 500 to 128,000 lines, the median of five, under a strict heavy ticket: 19 units
  (the ones that read a file's text or a list that grows with the project). Each step is between 3.38 and 4.87
  times the last, and the largest time is 131.41 ms (`cppSpecializationPool` at 128,000 lines).
  `cppSpecializationPool` was quadratic in the lines first (the file's lines were copied on every call); the lines
  are shared now.
- Planted faults: ten, one at a time, each build refused by the written proof, the generated proof, or (fault 10,
  whole-line scan per call) the growth check. Each of the ten was refused in the final run.
  The faults: a Dart receiver test inverted; a receiver test inverted in the no-receiver reader; camel case without
  the acronym boundary; a Go build tag holding for iOS; latest-around ties broken the other way; a template argument
  end not refusing `->`; the Dart extension's named test inverted; a closest-copy tie kept as unique; a shared
  directory depth one short; and a whole-line scan per call. Fault 6 (`->`) was not refused by the first set of
  cases; the written rows and the generator's C++ shapes now refuse it on both proofs. Fault 1 was missed by the first
  generated run (no Dart answer was true in 3,000 cases); the generator now forces the language each unit reads.
  Faults 4, 8 and 10 were also missed by earlier runs and are refused by the final run.

**Two findings in the harness, not in the port.** Identity: the reference compares a node with the candidates
by object, a case carries JSON, so a case gives the best node as the list's own object when the list holds it.
Sets: the std-name list of Rust copied from the reference carried a comment's apostrophe as a name; the
generator reads the sets without their comments.
