# Pre-parse hooks in the native kernel

The native kernel (`codegraph-kernel/`) reads a file by walking the tree its grammar builds. Some
grammars cannot parse what real code writes, and for those the TypeScript extractor rewrites the
file's text just before the grammar parses it: a language's **pre-parse hook**
(`LanguageExtractor.preParse`, `src/extraction/tree-sitter-types.ts`). This page is about the
layer that applies those hooks in the kernel itself, which C#, TypeScript and TSX were the first
languages to use, then JavaScript and JSX, then ArkTS (TypeScript's hook under its own id). Two
passes that are no hook moved into the kernel beside them: the CommonJS references of a whole file
(`commonJsRequireRefs`), which TypeScript read after the kernel's call, and the methods a C++
file's own macros define (`appendCppMacroMethods`), which TypeScript minted after it.
The last TypeScript reader that stood in front of the kernel for a routed language moved in too:
an Objective-C++ file's (`extractObjcpp`, "Objective-C++" below), read whole as a document.

The rule is the kernel's rule: the TypeScript hook is the reference. The kernel's hook writes the
same text, unit for unit, and the extraction that follows is the reference's, object for object in
emission order, quirks included. The TypeScript hooks stay, as the reference and the fallback.

## What a hook is

`preParse(source, filePath)` returns the text the grammar parses. Most hooks keep the text's length
in UTF-16 code units: they replace a construct the grammar lacks with spaces (`#if` lines in C#,
`type` in TypeScript's `export type *`, `in` and `out` in a type parameter list, Flow's own
syntax), a brace with a bracket (PHP), or move a unit to another line (Swift); VB.NET's and
COBOL's make it longer. `TreeSitterExtractor.extract` applies it and then reads
everything from the text it wrote, with four exceptions, each a flag of the extractor:

| Flag | Language | What is read from the text as written |
|---|---|---|
| `signatureAsWritten` | Pascal; Python, for a Cython file (`.pyx`, `.pxd`, `.pxi`) | every signature |
| `declarationAsWritten(written, offset)` | Python, for a Cython file | the kind of a class, an assignment or an `if 1:` the hook wrote over a struct, union, enum, `ctypedef` or a `cdef extern` block's C function (and a `ctypedef`'s or C function's signature, its declaration as written). The kernel reads it as written (`extractFile`'s fifth argument) when its contract lists the language in `contractInfo().declarationsAsWritten`; a binary built before that lists none, and the route hands a Cython file the hook changed to the wasm extractor |
| `reExportAsWritten(source)` | TypeScript (and ArkTS, its extractor spread) | a re-export's import node (`importSource`): its statement and its module name, when the hook changed the text and blanks an `export type *` in the text as written |
| `readAsWritten` + `standInStored(arena)` | JavaScript | every text: the grammar gets the rewritten text, the walker reads the file's own |

A few hooks change the text's length (VB.NET appends a final newline; COBOL shifts free-format
lines); nothing is read as written for them.
C's hook changes it too, by two faults of the reference kept as they are (see "C" below); it
reads nothing as written either.
C++'s hook changes it only in its dialects, where a blank can take a line feed (see "C++" below).

## The module, the text model, the cheap test

`codegraph-kernel/src/preparse/` holds one file per language (`csharp.rs`, `typescript.rs`), each
function a port of one TypeScript function with its name in snake case. They work on UTF-16 code
units with the classes of `crate::jstext` (moved there from the document layer, which uses it as
`doc::text`): JavaScript's `\s` (U+FEFF in, U+0085 out), ASCII `\w` and `\b`, the line terminators
`^` holds after under the `m` flag (`\n`, `\r`, U+2028, U+2029), `trim()`, `indexOf`. The
reference's patterns have no `u` flag, so they match code units; each is written out by hand as the
JavaScript engine matches it (greedy and lazy quantifiers, the order of an alternation, what
backtracking can give back, a lookahead, the anchors), with a comment saying why it matches the same
texts and writes the same text. There is no regex crate: its classes, `\b` and backtracking are not
JavaScript's.

`preparse::apply(language, filePath, text)` is the hook as the route asks for it. It returns the
text the grammar parses, or "the text as it is", which most files are. A **cheap test** on the
UTF-8 bytes decides that first, so a file no hook touches costs one scan of its bytes and no
conversion to code units. The cheap test is exact or wider than the hook's own first test, never
narrower:

- C#: the reference's first test, `source.indexOf('#') === -1`, on the bytes (exact: `#` is one byte
  and one unit).
- TypeScript: `blankFlowSyntax`'s own first test (the path, then `hasFlowPragma` on the first 4,096
  units, converted alone), or `EXPORT_TYPE_STAR_HINT`, or `VARIANCE_HINT`, read exactly on the
  bytes. A hint anchors on ASCII and reads only ASCII and `\s`, every unit of which is one character
  of the BMP, so one implementation reads both units and bytes (`preparse::Seq`). When the flow
  test fails, `blankFlowSyntax` returns its input and each of the other two rewrites is given the
  text as written, whose hint it tests first. Wider than "the hook changes the text" (a hint can
  match where nothing is blanked), never narrower.

A hook whose output is not well-formed UTF-16 (half of a surrogate pair) cannot be held by the
kernel: `apply` defers (`defer: preparse-ill-formed`) and the reference reads the file. None of the
three hooks can write one: C#'s blanks from a `#` to a line feed, so a pair is blanked whole or not
at all; TypeScript's blank ASCII units and JavaScript's spaces, all in the BMP. Nor can PHP's (an
ASCII bracket over an ASCII brace), Swift's (a `&` moved from between ASCII units to after one),
VB.NET's (a line feed appended) or COBOL's (ASCII at a line's start, after `END-EXEC`, or over the
space or tab after it), nor JavaScript's (a stand-in, ASCII, over a reserved word, ASCII). A Rust
test pins it on a pair beside every construct each hook rewrites.

## The entry and the contract

`contractInfo().preParse` lists the language ids whose hook the binary applies: `csharp`,
`typescript`, `tsx` (`tsx` is TypeScript's extractor, and its hook TypeScript's), `kotlin`,
`pascal`, `php`, `swift`, `vbnet`, `cobol`, `javascript`, `jsx` (`jsx` is JavaScript's extractor,
and its hook JavaScript's), `arkts` (ArkTS's extractor spreads TypeScript's: the same hook and the
same `reExportAsWritten`). For such a
language the route calls a second export, `extractFileAsWritten(filePath, sourceAsWritten,
language, parseBudgetMs)`, which applies the hook (under the panic guard) and then extracts the
text it wrote under the same guards as `extractFile`, the arena budget set by the rewritten text's
length, as `extractFile` given that text sets it. `extractFile` keeps its meaning: its `content`
is the text the grammar parses, a hook already applied by the caller. One binary serves both: the
route still hoists for every language it does not list.

A second export, not a parameter: an old call shape cannot be read the new way by mistake (a fifth
or sixth positional argument an older route never passes would have been the only difference), the
contract names the languages the export accepts, and a language the binary has no hook for is an
error from `extractFileAsWritten` (not a `defer:`), since the kernel cannot know what that hook
would have written. A binary built before the hooks lists none and has no such export, and the
route hoists every language.

`c` is on the list too (C's hook, below). So is `cpp` (C++'s hook, below), whose dialect is read from
the path. For a hook that can change the text's length the parse
budget must be the reference's, which `indexParseBudgetMs(parsed.length)` computes from the text
the hook WROTE: the route passes a fifth argument, `parseBudgetBaseMs` (`resolveParseTimeoutMs`),
and the kernel scales it by the rewritten text's length in UTF-16 units with the route's own rule
(`resolveParseBudgetMs`: the base and 10,000 ms more per whole 100,000 units, held to the larger of
the base and 20,000 ms); a `timeout:` names the budget it ran under, and the route reads that
budget back for the result and the timeout memo (`ranPast`). A binary that predates the
argument ignores it; a route that does not pass it gets the budget it passed. The rule is pinned
against the route's (`debugScaledParseBudget`) and on a text whose two lengths lie on both sides of
a step.

`objc` is on the list too (Objective-C's hook, below): it keeps the text's length, and the budget
scaled from the text it wrote is the one the route would compute.

Test support: `debugPreParse(language, filePath, text)` is the hook alone (the text the kernel
would parse, `null` for the text as it is, or the hook's error), and `debugPreParseStep(name, text,
arg)` one named function of a hook alone (`blank_flow_syntax`, `blank_export_type_star`,
`blanks_export_type_star`, `blank_variance_annotations`, `has_flow_pragma`, the hints on units and
on bytes, `blank_csharp_preprocessor_directives`, and `may_change`, the cheap test), so a
difference is found in the function that makes it.

## The route

`src/extraction/kernel/index.ts`, `hoistedSource`: for a language of `contractInfo().preParse` (and
not a document) the route hands the kernel the source as written and does not call the TypeScript
hook; for any other language, and for a binary with no list, it hoists as before
(`preParsedSource`). `CODEGRAPH_KERNEL=0` and `CODEGRAPH_KERNEL_LANGS` behave as before
(`kernelAppliesPreParse` is false under the kill switch).

The one-slot defer memo holds the hoisted text when there is one, and none when the kernel applied
the hook: `kernelDeferred` answers "already deferred" (the kernel is never asked twice for a file,
on either entry point), and `takeDeferredPreParse` gives the wasm fallback the hoisted text or
`null`, in which case `TreeSitterExtractor` applies the hook itself on the source, as it does for
any file. A timed-out file is answered from the timeout memo as before. A text that is not
well-formed UTF-16 never reaches the kernel, as before; the check of a hook's output moved into the
kernel with the hook.

A test or a caller that replaces `EXTRACTORS[language].preParse` changes the reference and the
hoist, and no longer what the kernel parses for a language it applies the hook for; only one test
did so (`kernel-ill-formed-text.test.ts`, for Go, which still hoists).

## The texts read as written

TypeScript's `reExportAsWritten`: in a file whose hook changed the text and whose text as written
has an `export type *` the hook blanks (`blanksExportTypeStar(text as written)`), a re-export's
import node (an `export_statement` with a `source`) reads its statement and its module name from
the text as written: its signature, its name, its id and the `imports` reference made from the
name. Everything else, an `import` statement's node included, reads the text the hook wrote. The
kernel decides it as the reference does (`Prepared::re_exports_as_written`) and the walker reads
those two texts from the text as written at the node's UTF-16 offsets, through an index of each text
(`crate::written::WrittenIndex`, moved from `pascal.rs`). Not by row and column: Flow's
`import\s+typeof` blank can take a line feed, and the rows of the two texts then differ.

The route did this by itself before, for a hoisted file: it restored the signatures by line and
column after decode, and the undecoded fast path stepped aside. Both steps now apply only when the
route hoisted. That restore was an approximation of the reference: it took the signature only (a
module name holding a unit Flow blanks, `export * from "./a{|b"` in a Flow file with an `export type
*`, kept the blanked name and id), and by line and column (wrong after a line feed Flow blanked).
The kernel's reading is the reference's in both.

Seams for the other shapes, each the next language's:

- **Pascal's `signatureAsWritten`** (done, see "Pascal" below): the hoist passes the text as
  written as `extractFile`'s fifth argument; with Pascal's hook in the kernel,
  `extractFileAsWritten` has both texts and hands the walker the text as written itself; Pascal
  keeps reading by row and column (its hook keeps rows).
- **JavaScript's `readAsWritten`** (done, see "JavaScript and JSX" below): the walker parses the
  rewritten text and reads every text from the source as written, at the same byte offsets (a
  stand-in replaces an ASCII word with an ASCII word of its length); `standInStored` and its
  hand-off to the wasm extractor end for a binary that applies the hook.
- **A hook that changes the text's length** (VB.NET, COBOL, C, done): nothing is read as written.
  The parse budget the route passes is computed from the text as written; the route also passes
  the budget's base, which the kernel scales by the length of the text the hook wrote (above),
  and for a route that passes none the kernel moves the budget by the steps the text gained
  (`preparse::rewritten_budget`); the route takes the budget a timeout names from the
  kernel's message (`ranPast`). See "The parse budget of a longer text" below.

## Documents' parts

A document has no hoist: its parts get their language's hook inside the kernel
(`doc/parts.rs`). A part in `typescript`, `tsx` or `csharp` is read from the text its hook writes,
with the DOCUMENT's path (the reference reads a part with `new TreeSitterExtractor(documentPath,
text, language)`, so `blankFlowSyntax` sees the document's path), its re-exports read as written
as above, and its CommonJS references read from the text the hook wrote, as `TreeSitterExtractor`
reads them. A part in `javascript` is parsed from the text its hook writes and read, every text
and its CommonJS references, from the part as written, as `TreeSitterExtractor` reads a file that
reads as written. The deferral class `part-preparse` ends: no part defers for its hook (the
`preParseHook` debug operation answers `null` for every language).

## The proof

- **The hook's own output**, not only the extraction: `scripts/kernel-parity.mjs --hooks` compares,
  for each file of a language whose hook the kernel applies, the kernel's hook output with the
  TypeScript hook's on the same text and path, as written, damaged (`--damage`) and scrambled
  (`--scramble`); a difference prints the first unit that differs and fails. It also checks that the
  cheap test passes every text the hook changes.
- **The hoisted call against the applied one**, in the same mode: the kernel given the hook's output
  (`extractFile`) and the kernel applying it (`extractFileAsWritten`), the five buffers byte for byte
  (the meta's wall-clock duration aside), or the same error. A file whose re-exports are read as
  written is compared decoded, the hoisted result with the route's old restore against the applied
  one.
- Random-token texts from each hook's own vocabulary (every keyword and punctuation the patterns
  read, every JavaScript space and line terminator, characters outside the BMP, whole shapes of each
  pattern), under paths that turn Flow on and off: the hook, each named function alone, the hints on
  units and on bytes, the cheap test, the two calls.
- `__tests__/kernel-preparse-parity.test.ts` (the contract and the route, C#, TypeScript and TSX,
  hoisted against applied), the Rust unit tests of `preparse/`, and every existing test.

## Results (C#, TypeScript, TSX)

Measured on macOS. TypeScript and TSX on 23 projects (the TypeScript compiler's repository with
its test cases, React, Flow, Prettier, zod, arktype, TanStack Router and Query, Pothos, Kysely,
Vitest, Vue's core, Drizzle, Valibot, Elysia, tRPC, type-fest, Hono, fp-ts, excalidraw, SvelteKit,
Element Plus, vue-vben-admin); C# on 11 (Serilog, NUnit, StackExchange.Redis, RestSharp, ABP, Ant
Design Blazor, the Blazor samples, eShop, eShopOnWeb, Radzen Blazor, a server repository).

- **The hook alone, real files** (as written): TypeScript 34,809 files, 193 changed by the hook
  (`blankExportTypeStar` 86, `blankVarianceAnnotations` 107); TSX 13,470 (Flow `.js` files
  included), 1,063 changed (`blankFlowSyntax` 1,006, `blankVarianceAnnotations` 68,
  `blankExportTypeStar` 12); C# 21,891, 453 changed. 0 differences, none missed by the cheap test,
  none deferred.
- **Damaged and scrambled** (three damaged copies and four scrambled texts of each file, two
  seeds): TypeScript 556,944 texts, TSX 171,228, C# 350,256; 0 differences.
- **Random-token texts** from each hook's vocabulary (two seeds of 60,000 per language; half of them
  all ASCII): 120,000 each for TypeScript, TSX and C#; 0 differences in the hook, in each named
  function alone, in the hints on units and on bytes, and in the cheap test.
- **The hoisted call against the applied one**: buffers equal on every text both calls read
  (34,608, 13,418 and 21,833 real files, and the damaged, scrambled and random texts above), the
  same error on every other; the files whose re-exports are read as written (86 TypeScript and 12
  TSX real files, 55,455 random texts) compared decoded, the random ones against the reference.
  The route's old restore differed from the kernel's (the reference's) reading on one damaged Flow
  file and on the hand texts above.
- **Extraction**, the route against `CODEGRAPH_KERNEL=0`, full objects in order: 0 differences on
  every file of the corpora above (115, 40 and 58 deferred, trees with an error outside ASCII, as
  before); every language on the error-tree repositories reads as before this change, file for
  file and deferral for deferral; the graphs of those 26 repositories and the test fixtures are the
  same as before, kernel on and off.
- **Documents**: TypeScript parts that deferred for their hook are read. As written: Svelte 6,908
  components, `part-preparse` 72 (TypeScript 3, JavaScript 69) before, 69 (JavaScript) after;
  Astro 727, 9 (TypeScript) before, 0 after; Vue 5,417, 748 (JavaScript) before and after; Razor
  6,421, none before or after. Damaged and scrambled (55,264 Svelte, 43,336 Vue, 5,816 Astro and
  51,368 Razor texts): TypeScript's 12 and 36 deferrals gone, JavaScript's unchanged. 0 differences,
  0 kernel failures; graphs of two projects per format the same as before, both parsers.
- **Speed** (medians of 7, the hook alone inside the kernel against the TypeScript hook): generated
  files of 0.3, 1.2 and 3.9 MB grow with the size in every shape; a TypeScript file changed on
  every line 1.9 / 7.6 / 24.7 ms against 2.6 / 12.1 / 39.6 ms, one that passes the cheap test and
  changes nothing 0.8 / 3.1 / 9.8 against 0.9 / 3.5 / 11.2 ms, one no hook touches 0.2 / 0.6 / 2.0
  against 0.2 / 0.7 / 2.2 ms; a Flow file changed on every line 0.9 / 3.6 / 11.5 against 1.3 / 5.5 /
  18.2 ms; C# changed on every line 0.7 / 3.0 / 9.4 against 2.2 / 13.2 / 44.9 ms. On real projects
  the kernel's hook is faster on TypeScript (the compiler's repository 44 against 51 ms, arktype
  16 against 22 ms) and C# (ABP 6 against 10 ms, the server repository 58 against 92 ms, NUnit 2.4
  against 6.1 ms), and slower on Flow files (Flow's own 24 against 20 ms, React 32 against 29 ms),
  where V8's regular expressions scan short files faster than the port's six passes. Whole-folder
  extraction through the engine is the same as before the change to within one percent (excalidraw
  488 against 492 ms, zod 529 against 533, TanStack Router 1,824 against 1,836; Serilog 221 against
  221, NUnit 956 against 959, StackExchange.Redis 1,660 against 1,662): the hook is a small share
  of a file's extraction for these languages.

## Kotlin

`preParseKotlin(source)` is four functions in a fixed order, each on the last one's output:
`rewriteNewerKotlinSyntax(joinKotlinSplitConstructors(blankKotlinQualifiedReceivers(
blankKotlinFunInterface(source))))` (`languages/kotlin.ts`). Each tests its own first condition on
the text it is given (`includes('interface')`, `includes('.(')`, `includes('constructor')`, and inside
the last `includes(' if')`, `includes('..<')`, `includes('?.()')`), so the order is part of the
contract: blanking a qualifier (`A.iff.(`) can make a ` if` the text as written does not hold, and
the guard rewrite then runs. The port, `codegraph-kernel/src/preparse/kotlin.rs`, keeps one function
per reference function and one per rewrite of the last (`rewrite_kotlin_when_guards`,
`rewrite_kotlin_open_ranges`, `rewrite_kotlin_nullable_receivers`), runs them in the reference's
order, and has each find all its matches on the text it was given before writing any, as `replace`
with the `g` flag does, into one buffer copied from the text the first time a function has
something to write. Nothing is read from the text as written. Every rewrite keeps the length in
units; the grammar vendored since #3410 reads each of these forms itself, and the rewrites stay
because extraction with them is the reference's.

**Two readings, one code.** Each function is written once over a unit type that is either a UTF-16
code unit or a byte of an all-ASCII text, where each byte is the text's code unit, the same value at
the same offset. Nearly every Kotlin file is all ASCII and is read as its bytes, with no conversion
to units and back; any other text is read as its units. The two readings are the same functions on
the same values, and every test compares them: `debugPreParseStep('kotlin_units', text)` is the
whole hook read as units whatever the text, checked against the reference beside `debugPreParse`
in the parity tests, the random texts and the hook sweep. A needle (`includes`) is looked for
sixteen places at a time, by its first and last unit at once, so a needle whose first unit is common
(` if`, `.(`) costs little more than one scan.

**The cheap test** is wider than the hook's own first tests, never narrower: the bytes hold one of
`interface`, `.(`, `constructor`, ` if`, `..<` (`?.()` holds `.(`). When none is there no function
changes the text: the first three test the text as written, and `rewriteNewerKotlinSyntax` is given
it unchanged. A rewrite writes spaces and one `,`, and the only needle with a space, ` if`, can be
made only by the qualifier blank, which needs a `.(`.

**The patterns**, and how the engine matches each (every table below was produced by running the
pattern in Node, and is pinned in the Rust tests and `__tests__/kernel-preparse-parity.test.ts`):

- `blankKotlinFunInterface`, `/^([ \t]*(?:(?:public|private|internal|protected|expect|actual)[ \t]+)*)fun([ \t]+interface\b)/gm`:
  from each place `^` holds (the start, and after `\n`, `\r`, U+2028, U+2029; not after U+0085 or a
  no-break space), one forward reading. Every run is followed by a unit outside its class, no
  modifier is a prefix of another, and giving back a modifier would need `fun` where a modifier is
  spelled, so nothing is ever given back. `fun` becomes three spaces.
- `QUALIFIED_RECEIVER`, `/\b(?:[A-Za-z_]\w*(?:<[^<>()\n]*>)?\.)+(?=[A-Za-z_]\w*(?:<[^<>()\n]*>)?\.\()/g`:
  one segment (`Name.` or `Name<…>.`) matches in one way or not at all (the type arguments are tried
  first and, left out, need a `.` where their `<` stands). The greedy `+` takes every segment of the
  chain and gives them back until the lookahead (a segment followed by `(`) holds, which can only be
  one segment from the end: the match is all but the last segment, when there are two or more and a
  `(` follows the chain (`A.B.C.()` blanks `A.B.`, `a.B<C>.D.()` blanks `a.B<C>.`, `A<B.C>.D.()`
  blanks `A<B.C>.`, `x.y.z.(1)` blanks `x.y.`, `A.()` nothing). `\b` before a letter is "no word unit
  before it", so a start can be a later segment or a name inside type arguments (`A.B<x.y.(` blanks
  `x.`, where `A.` fails). After a failed start every start before the chain's end fails too, so the
  scan goes on from there; this keeps a long chain that ends in no `(` linear, where the engine
  retries every segment of it. `x.1y.z.()` blanks nothing (a segment cannot start with a digit, and
  `y` has a word unit before it).
- `SPLIT_PRIMARY_CONSTRUCTOR`: from a `class` with no word unit before it, one forward reading but for
  the optional type parameters, which are tried and then left out. Their runs `[^<>{}]*` stop at the
  first of `<>{}` and only one level of nesting is allowed (`class A<T<U<V>>>` is no match); a run
  of whole `//` lines is kept to its end (giving back a line would put the modifiers at its `//`);
  `[^)]*` in an annotation runs to the first `)`, across lines (`@a(())` fails: its first `)` is
  followed by `)`, no space); `constructor` needs no `\b` after it, the lookahead `\s*\(` decides
  (`constructorX(` fails), and `\s` crosses lines. The modifiers and annotations become spaces. Two
  memos keep a text of many `class` words linear: where each `)` stands, and the last run of comment
  lines read (a `class` inside a comment run starts a reading whose comment lines end where the
  outer one's did).
- `WHEN_GUARD`, `/^([ \t]*!?(?:is|in)[ \t]+(?:(?!->)[^\n])*?[\w>?)\]'"])([ \t]+)if(?=[ \t(])/gm`:
  the head is read in one way, and the lazy body then tries the condition's last unit at each place
  from the body's start, nearest first, as long as no unit before it is a `\n` or starts a `->`: the
  match is the first place followed by spaces or tabs, `if` and one of space, tab or `(`, so the
  FIRST `if` that can end the condition (`is X if a if b ->` ends at `X`), never one after a `->`
  (`is X -> if (` is a branch whose body is an `if`). `[^\n]` runs over a lone CR, so in a file whose
  lines end in CR alone a guard's condition can run over several of them, and a later line start
  inside it is not tried. The gap's first unit becomes `,` and the rest of the gap and `if` spaces.
  Whether a place ends a guard depends on the place alone, and the body starts of later line starts
  only grow, so each stretch is read once.
- `..<` becomes `.. ` everywhere, strings and comments included; `NULLABLE_RECEIVER_FN`,
  `/([\w>])\?\.\(\)(?=\s*->)/g`, makes `T?.() ->` `T.( ) ->` (`\s` is JavaScript's: a no-break space
  before `->` holds, U+0085 does not).

No rewrite can write half of a surrogate pair: `fun`, the gap and `if`, `<`, `?.()` are ASCII, and a
blanked qualifier or constructor group starts and ends with an ASCII unit, so a pair inside it is
blanked whole. A Rust test pins it with a pair beside and inside every construct.

### Results (Kotlin)

Measured on macOS, on okio, kotlinx.coroutines, ktor, nowinandroid, wire and the Kotlin compiler's
test data (`compiler/testData`, compared file by file and never indexed whole).

- **The hook alone, real files** (as written): 36,234 Kotlin files (okio 327, kotlinx.coroutines
  1,082, ktor 2,653, nowinandroid 350, wire 614, the compiler's test data 31,208), 805 changed by the
  hook (`blankKotlinFunInterface` 493, `blankKotlinQualifiedReceivers` 94,
  `joinKotlinSplitConstructors` 25, `rewriteNewerKotlinSyntax` 196; of the projects, ktor's 108 the
  most). 0 differences, in either reading; none missed by the cheap test, none deferred.
- **Damaged and scrambled**: three damaged copies and four scrambled texts of each project file,
  seeds 1 and 2 (80,416 texts), and one of each of the compiler's test files, seeds 1 and 2
  (187,248): 267,664 texts, 0 differences.
- **Random-token texts** from the hook's vocabulary (every pattern's shape whole, every JavaScript
  space and line terminator, a CR before line ends, characters outside the BMP; about half all
  ASCII), two seeds of 100,000: 0 differences in the hook, in each of the four functions and the three
  rewrites alone (on the text each gets in the composition and on the text as generated), in the
  units reading, and in the cheap test; the route against the reference on the 103,056 texts the
  kernel read, 0 differences. One random text of 1,115 units ran past the 3-second parse budget in
  both parsers, the hook's output as much as the reference's (the grammar's error recovery, not the
  hook). Eight faults planted one at a time in the port (a unit missing from a
  class, a stopper, a modifier, a boundary, a line end, a lookahead's spaces) were each found by
  20,000 of these texts; two of them only once the vocabulary held the shapes they change (a lone
  brace in type parameters, type arguments across a line end).
- **The hoisted call against the applied one**: buffers equal, or the same error, on every real,
  damaged, scrambled and random text above.
- **Extraction**, the route against `CODEGRAPH_KERNEL=0`, full objects in order: 0 differences on
  every file of the five projects and the test data; damaged and scrambled (seed 1) 0 differences
  but one scrambled text of kotlinx.coroutines that the hook does not touch, outside ASCII, whose
  native tree is clean and whose wasm tree has an error, the same on the build before this change
  (the parsers' known disagreement). The graphs of ktor, kotlinx.coroutines and wire, and of the 26
  error-tree repositories and the test fixtures, are the same as before, both parsers; every
  language's sweep reads as before, deferral for deferral.
- **Speed** (medians of 7, the hook inside the kernel against the TypeScript hook): ktor 18.5
  against 56.7 ms, kotlinx.coroutines 5.7 against 19.1 ms, wire 6.2 against 17.4 ms. Generated files
  of 0.3, 1.2 and 3.9 MB grow with the size in every shape: untouched 0.13 / 0.5 / 1.6 against 0.6 /
  2.5 / 7.9 ms; thousands of guarded `when` branches 0.24 / 0.96 / 3.2 against 0.9 / 4.3 / 16.0 ms;
  thousands of qualified receivers on a line 0.49 / 1.7 / 5.5 against 2.6 / 10.2 / 38.0 ms; a file
  that passes the first tests and changes nothing 0.54 / 2.2 / 7.3 against 1.1 / 4.5 / 15.4 ms.
  Whole-project extraction through the engine, against the build before this change: ktor 1,701
  against 1,743 ms, kotlinx.coroutines 574 against 591, wire 744 against 764.
## Pascal

`pascal` is in `contractInfo().preParse`: the kernel applies `preParsePascal`
(`languages/pascal-preparse.ts`) itself, in `codegraph-kernel/src/preparse/pascal.rs`, and the
route hands `extractFileAsWritten` the text as written. A Delphi form (`.dfm`, `.fmx`) is a
document and never reaches the hook, as before.

**What the hook does.** One scanner on char codes and its helpers find what the Pascal grammar has
no rule for (a parameter's attribute, a `for var … in` variable, a property override, a
conditional after a routine's header that is no set of alternative bodies, a `begin` two branches
of one conditional both open, an assembler body beside a Pascal one, an anonymous record, a
re-raise, a label before `end`, alternative statements where one statement goes), and record each
as a range to blank or a word to write. `applyEdits` writes them at the end. The text keeps its
length in units and every line feed and carriage return.

**How it is ported.** Each function is a port of the TypeScript function of the same name in snake
case, statement for statement, generic over a unit type that both a byte and a UTF-16 code unit
satisfy: an ASCII text is read on its bytes (a byte is a unit there, a position the same number)
and written back as bytes, any other text on its units, converted once. Only two patterns drive
it, and both are written out by hand: `MAY_NEED_FIXES`, the first test, and `applyEdits`'
`/[^\r\n]/g`. Everything the reference reads as JavaScript reads it is read the same way:

- `charCodeAt` past either end is NaN, and every comparison with it false (`NaN >= 128` too, so it
  is no identifier unit); the port answers -1 there, which equals no char code, is no identifier
  unit and no space, and stops `conditionalKind`'s `c | 32` run as NaN's 32 does. `lastIndexOf`
  with a start before 0 looks at position 0 only (`'(*)'.lastIndexOf('(*', 0)` is 0: the `*)` and
  the `(*` overlap); `indexOf` past the end is -1.
- A word is compared after `toLowerCase()`, and a word holds any unit from U+0080 up. Computed in
  Node over every unit and code point, the only ones whose lowercase holds an ASCII unit are U+212A
  (to `k`) and U+0130 (to `i` and U+0307). So a word is an ASCII keyword exactly when each unit is
  an ASCII letter in either case or U+212A standing for `k`: `PACKED` is `packed` and
  `iochecK` the hint `iocheck`, and a word with U+0130 is no keyword. The lengths the
  reference tests before lowercasing (6 to 11 in the main loop, 11 in `holdsBody`, 9 in
  `statementsShape`, 3 to 6 in `openBlocks`) are lengths in units, which U+212A keeps.
- `conditionalKind` runs over units whose `c | 32` is a lowercase ASCII letter: an ASCII letter
  and no other unit, so its slice is ASCII.
- `applyEdits`: the words first, then the ranges, sorted by start with a stable sort (JavaScript's
  is), so a word and a range that start together keep that order; each edit clipped by the one
  before it; a word written only where its edit starts and when it fits; `slice`'s clamps kept.

**The cheap test** is `MAY_NEED_FIXES` itself (`/\{\$|\[|\bfor\s+var\b|\bproperty\b|\brecord\b|\braise\b|\bgoto\b/i`),
exact, on the bytes: without the `u` flag the `i` flag matches an ASCII letter in its two ASCII
cases and no other unit, `\b` and `\w` are ASCII (a byte of a character outside ASCII is no word
unit, as its units are none), and `\s` is JavaScript's, whose spaces are each one unit and one
whole character of the bytes. A match starts at a `[`, a `{`, or a word start on `f`, `p`, `r` or
`g`; sixteen bytes at a time those places are found as a mask with no branch and only they are
read whole. The same pattern is written a second time generically for units and bytes
(`preparse::Seq`), and the tests read the three against each other and against the pattern.

**Can the hook write half of a surrogate pair?** No. Every edit starts and ends beside an ASCII
unit, at a word's start or end, or at an end of the text, and a word runs over every unit from
U+0080 up, so a pair is blanked whole or kept whole. A Rust test pins it with a pair beside every
construct the hook rewrites, as does a section of the parity test. `applyEdits` alone can cut a
pair when it is given a range that does (the parity tests read it alone through
`debugPreParseStep`, its units escaped), which the scanner never gives it.

**Signatures as written.** Pascal's signatures read the text as written (`signatureAsWritten`).
For a binary that applies the hook, that text is the kernel's input: `extract_file_as_written`
hands the Pascal walker both texts when the hook changed the file, as `extractFile`'s fifth
argument did for a hoisted call (which keeps that meaning for an older binary). The walker did not
change.

**Where the reference is quadratic, the port is not.** Three of the reference's questions are a
pass over every range: `blankedEnd` (for each routine header whose conditional was blanked, again
for each range the walk passes), `overlapsRange` in `openBlocks` (for each word of a conditional's
branch, over the spans blanked inside it) and in `wrapAlternativeStatements` (for each directive,
over every range), and `blankDuplicateBegins` collects the spans inside a group by a pass over
every span blanked so far. A unit of many nested conditionals at routine bodies took the reference
24 s at 3.9 MB. The port answers the same questions from an index of the ranges, sorted
by start with the furthest end of those starting at or before each (a Fenwick tree where ranges
are added as the scan goes): the furthest end `m` of the ranges starting at or before `i` is
`blankedEnd(i)` when `m > i`, and none otherwise, and a range overlaps `[a, b)` exactly when the
furthest end of those starting before `b` is past `a`. Groups come in the order they close and a
span lies in its own group, so the spans inside a group are those from the first span that does
not start before it. Rust tests compare the index with the passes on random ranges as they are
added; the random texts compare the whole.

**Traps met.** Three expectations of the port's own tests were first written from a reading of the
reference and were wrong (the width of a blanked attribute, a record whose `end` the hook blanks
with its fields, the edge of the attribute limit); every expectation is now taken from the
reference run in Node. The reference exports only the hook, so the tests and the sweeps read its
other functions from the file as it is (transpiled whole, an export of each function appended);
the reference file is not changed. Four existing tests (through three wrappers) counted the Pascal walker's calls through
`extractFile` only and now count `extractFileAsWritten` too (their assertions unchanged). A
generated file the first test passes over was 1.7 times the reference's time with a first test
that looked at every byte; reading sixteen bytes at a time made it three times faster than V8's.

### Results

Measured on macOS on SynEdit, mORMot2, DelphiMVCFramework, HeidiSQL, Graphics32, the JCL and Free
Pascal's `rtl/` and `packages/` (`.pas`, `.dpr`, `.dpk`, `.lpr` and the `.inc` files read as Pascal).

- **The hook alone, real files** (as written): 12,014 files, 1,593 changed by the hook; 0
  differences, none missed by the cheap test, none deferred. Free Pascal's 5,000 `.pp` files (no
  Pascal extension to the engine) through the hook alone: 448 changed, 0 differences.
- **Damaged and scrambled** (three damaged copies and four scrambled texts of each file, two
  seeds): 156,484 texts, 12,764 changed; 0 differences.
- **Random-token texts** from the hook's vocabulary (two seeds of 60,000, half of them all ASCII,
  with whole shapes of each fix): 120,000 texts, 106,513 changed; 0 differences in the hook, in each
  of its functions alone at positions of the text, in the first test on units and on bytes. Six
  faults planted in a separate build of the port were each found by these texts and by the tests,
  three only after their shapes were added to the vocabulary (a branch ending in `^`, a `downto` in
  a loop variable's type, the Kelvin sign in `packed` and `iocheck`).
- **The hoisted call against the applied one** (the hoisted call given the text as written for its
  signatures): buffers equal on 12,013 real files, 156,475 damaged and scrambled texts and 120,000
  random ones, the same deferral on every other (ten, all the stack guard of a file nested too
  deep).
- **Extraction**, the route against `CODEGRAPH_KERNEL=0`, full objects in order: 12,504 files as
  written (490 of them forms) and 82,191 damaged and scrambled texts, 0 differences, 0 kernel
  failures; 1 and 4 deferred, by the stack guard, as before. The graphs of mORMot2, the JCL and
  DelphiMVCFramework, and of the error-tree repositories and the test fixtures, are the same as
  before the change, both parsers; every language of the error-tree sweep reads as before, file for
  file and deferral for deferral.
- **Speed** (medians of 7, the hook alone inside the kernel against `preParsePascal` in Node):

  | Generated unit | 0.3 MB | 1.2 MB | 3.9 MB |
  |---|---|---|---|
  | no directive, no bracket (the first test fails) | 0.06 / 0.22 ms | 0.25 / 0.84 ms | 0.86 / 2.72 ms |
  | routine headers, each followed by a conditional | 2.5 / 8.6 ms | 10.4 / 34.9 ms | 35.6 / 120 ms |
  | nested conditionals at routine bodies | 5.0 / 137 ms | 21.2 / 2,023 ms | 78.4 / 24,078 ms |
  | one routine with a very long list of attributed parameters | 1.1 / 5.8 ms | 4.4 / 28.3 ms | 14.3 / 95.6 ms |
  | one `[` (the first test passes), nothing changed | 1.1 / 2.6 ms | 4.5 / 10.3 ms | 14.2 / 30.8 ms |

  Every shape grows with the size in the kernel (the reference is quadratic on nested
  conditionals). On real projects, the hook over every file: mORMot2 115 against 249 ms, the JCL 67
  against 167 ms, DelphiMVCFramework 67 against 142 ms, SynEdit 22 against 45 ms. Whole-repository
  extraction through the engine against the build before the change: mORMot2 3,466 against 3,629
  ms, the JCL 2,319 against 2,418 ms, DelphiMVCFramework 2,001 against 2,099 ms (4 to 5% faster).

## PHP, Swift, VB.NET and COBOL

Four small hooks, each in its own file of `codegraph-kernel/src/preparse/`. Two keep the text's
length (PHP, Swift); two make it longer (VB.NET, COBOL), which moves the parse budget (below).
Nothing of theirs is read as written: each walker reads the text the hook wrote, as the reference
does, so `Prepared` has no new field.

**PHP** (`php.rs`): `phpBraceOffsetsAsBrackets`, with `phpCodeOnly`. An old string offset,
`$s{0}` or `$this->name{0}`, becomes `$s[0]`: the `{` and the `}` that pairs with it by depth in
the code-only text are written as `[` and `]` in the source. The cheap test is the reference's own
first test, `/(?:\$|->)[A-Za-z_]\w*\{/`, read exactly on the bytes (ASCII only). `phpCodeOnly` is
the reference's scanner step for step: any `<?` opens PHP and is kept, `?>` closes it; `//` and a
`#` that is not `#[` run to a line feed or `?>` (a `\r` ends nothing); `/*` to past the next `*/`
found two units on; a quote to the same quote, a backslash skipping one unit, both quotes kept (an
unclosed string, and a backslash at the last unit, run to the end); `<<<` opens a heredoc or nowdoc
only when `/^<<<[ \t]*(["']?)([A-Za-z_]\w*)\1\r?\n/` matches within the 200 units the reference
slices (a longer head is three units stepped over, and its quote then opens a string), and the
body runs to the end of the first line, from the body's start, that begins with spaces or tabs and
the label as a whole word (`^` after `\n`, `\r`, U+2028 and U+2029: the reference builds the
closing pattern with the `m` flag; a nested heredoc's line can close the outer one). Only `\n` and
`\r` are kept in what is blanked. The offset pattern is then matched with `g` on the code-only
text, from the end of each match, so a `{` inside a pair already turned is still looked at; the
pairing is computed once for the whole text with a stack (each `{` is popped by the first `}` at
which the depth counted from it returns to 0, the reference's walk), where the reference walks
from each offset to its pair, so an unclosed offset no longer costs a pass to the end. The hook
writes ASCII over ASCII: it cannot write half of a pair.

**Swift** (`swift.rs`): `joinSwiftCompositionContinuations`. The cheap test is the reference's
own, `/\n[ \t]*&[ \t]/`, read exactly on the bytes. Lines are split on `\n` alone (a `\r` stays
at the end of its line). A continuation, `/^([ \t]*)&([ \t]+)(?=\S)/`, is matched by hand (the
gap gives nothing back, and `\S` refuses a `\r`, a no-break space, U+2028 and a BOM). Its head is
found by walking up over continuation lines of the original text, to line 0 at most, and must
match `COMPOSITION_HEAD`, the one pattern here that backtracks:
`^[ \t]+(?:@[\w.]+(?:\([^)]*\))?\s*)*(?:[a-z]+(?:\([a-z]+\))?\s+)*(?:typealias|let|var)\s`. An
attribute's name gives units back, and that matters: `@Alet x` is a head (the attribute `@A`,
then `let`), and so are `@alazy let x` and `@A(x)let x`; `letter = 1` is none, `var\r` is one.
The port is a loop over the attributes with one way on from each (a name cut short leaves a
`[\w.]` unit, after which only the modifiers and the keyword can follow, and those cuts share
the tail after the name, tried once), then the modifiers as one chain of places with the keyword
tested at each: linear in the line, where the engine can take its square, and with no recursion,
so a line of thousands of attributes cannot run the stack out. The `&` moves to the end of the
line above as it now is (an earlier step may have taken that line's own `&`), before its `\r`,
when that line ends in `\w`, `>`, `)`, `]`, `?` or `!` and holds no `//`. In one buffer: only
the units between the two lines' `&` and end move, one place. A run of continuations shares one
walk up and one head test, where the reference walks and tests once per line of the run.

**VB.NET** (`vbnet.rs`): `ensureTrailingNewline`, `source.endsWith('\n') ? source : source +
'\n'`, on the string (an ASCII unit appended, nothing to convert). The empty text becomes `\n`.

**COBOL** (`cobol.rs`): the free-format shift, then `terminateSqlIncludes` on every file. The
deciding line is the first, by `/\r?\n/`, that matches
`/^([ \t]*)(IDENTIFICATION\s+DIVISION|ID\s+DIVISION|PROGRAM-ID\b|\d{2}[ \t]+[A-Za-z])/i`; the
file is free-format when its indent is under 7. Read on lines split by `\n` (the lines differ by
a final `\r`, which no match reaches and which `\b` reads as the line's end), on units or on the
bytes alike (`Seq`). A free-format file's first line gets `CGWIDE ` in front and every other line
that is not empty seven spaces (a line of only `\r` is not empty). Then each line (split by `\n`,
so a `\r` stays) that holds `END-EXEC`, holds no `END-EXEC\s*\.`, and matches
`^([ \t]*(?:[0-9]{6})?[ \t]+EXEC\s+SQL\s+INCLUDE\s+[A-Za-z0-9$#@-]+\s+END-EXEC)([ \t]|$)`
gets a period over the space or tab after `END-EXEC`, or appended at the line's end (`$` without
`m`: a `\r` after `END-EXEC` is no match). The head's indent backtracks: `[ \t]*` gives a unit
back to `[ \t]+` when no six digits follow it, so an include with no sequence number needs at
least one space or tab before `EXEC`. Every pattern has the `i` flag and no `u` flag: checked in
Node over all 65,536 units, no unit from U+0080 up matches any letter, word or class of them
(U+017F and U+212A match `s` and `k` only with `u`); none of the four hooks calls
`toLowerCase` or `toUpperCase`. The cheap test is exact for the shift (the deciding line on the
bytes) and wider for the period (`END-EXEC` in either case anywhere).

### The parse budget of a longer text

The route computes a file's parse budget from the text it hands over (`indexParseBudgetMs`,
which steps by 10 s for every 100,000 units, up to the larger of the base and 20 s), so for a
language whose hook the kernel applies, from the text as written; the reference computes it from
the text the hook wrote. VB.NET's newline and COBOL's shift can carry a text across a step. The
kernel moves the budget itself (`preparse::rewritten_budget`): a budget under 20 s is uncapped,
so it is the base plus the written text's steps, and the rewritten text gets the steps it has
more, capped at 20 s; a budget at or past 20 s is the cap and stays. The parse runs under that
budget, and a timeout's message names it ("ran past its {ms}ms budget"); the route reads the
number from the message for such a file (`ranPast`), so the timeout result and the timeout memo
carry the reference's budget. A hoisted file is unchanged: its budget is the route's own. Since
C's hook, which can also make a text shorter, the route passes the budget's base as well
(`parseBudgetBaseMs`) and the kernel scales it by the length of the text the hook wrote, the
reference's own rule; `rewritten_budget` remains for a route that passes none.

### Results (PHP, Swift, VB.NET, COBOL)

Measured on macOS. PHP on 15 projects (Smarty 2.6, PEAR, phpMyAdmin 2.11 and 3.5,
PHP_CodeSniffer, PHP-Parser, Symfony Console, Monolog, Drupal 6, phpBB 3.0, CakePHP 1.2, PHPExcel,
Zend Framework 1, CodeIgniter 2, MantisBT 1.2); Swift on 10 (IceCubesApp, the Composable
Architecture, the Swift compiler's test folder (for the hook sweeps only), Alamofire, SwiftFormat,
SwiftLint, Kickstarter's iOS app, Mastodon's iOS app, Vapor, SwiftNIO); VB.NET on 3 (mono-basic,
Roslyn's Visual Basic compiler, workspaces and features, PolicyPlus); COBOL on 5 (1,835 programs
taken out of GnuCOBOL's test suite, GnuCOBOL's own samples, opensource-cobol, CobolCraft, CardDemo).
The forms these hooks rewrite are rare in real code (an old PHP string offset, a Swift composition
continued on its own line), so the texts built from real files and from each hook's vocabulary carry
most of the proof.

- **The hook alone, real files** (as written): PHP 9,340 files, 82 changed; Swift 20,427, 3
  changed; VB.NET 6,324, 1,503 changed (no final newline); COBOL 2,222, 261 changed (the shift 258,
  `terminateSqlIncludes` 3). 0 differences, none missed by the cheap test, none deferred.
- **Damaged and scrambled** (two seeds): PHP 130,760 texts (three damaged copies and three
  scrambled texts of each file), 678 changed; Swift 204,270 (three and one), 28 changed; VB.NET
  113,832 (four and four), 63,404 changed; COBOL 111,100 (twelve and twelve), 7,219 changed. 0
  differences.
- **Real files made to hold what the hook rewrites**: PHP's bracket offsets written with braces
  everywhere in the file (strings, comments and heredocs included), 28,020 texts, 11,927 changed;
  Swift continuation lines (and `&&`, `&+`, `&x` lines) put after declarations, 40,852 texts, 17,103
  changed; COBOL's DB2 includes in each of their forms put between lines, half the files shifted to
  free format, 22,220 texts, 16,636 changed. 0 differences in the hook and in each named function.
- **Random-token texts** from each hook's vocabulary (two seeds of 60,000 per language; half of
  them all ASCII): 120,000 each; changed PHP 55,007, Swift 107,321, VB.NET 91,512, COBOL 86,914 (the
  shift 86,213, the period 4,240). 0 differences in the hook, in each named function alone, in
  `COMPOSITION_HEAD` and `COMPOSITION_CONTINUATION` on every line, in the deciding line on units and
  on bytes, and in the cheap test.
- **The hoisted call against the applied one**: buffers equal on every text both calls read, the
  same error on every other, on all the texts above (real, damaged, scrambled, made and random).
- **Extraction**, the route against `CODEGRAPH_KERNEL=0`, full objects in order: 0 differences on
  every real file (PHP 9,330 read, 10 deferred; Swift 20,178 and 249; VB.NET 6,275 and 49; COBOL
  2,222 and 0) and on the projects up to mid-size with three damaged copies and four scrambled
  texts of each file (115,711 texts), but one damaged PHP text, a heredoc's closing label followed by
  an ideographic space, where the reference's tree has an error and the native one none: the base
  build gives the same difference (the PHP scanner asks the platform whether a character outside
  ASCII is a space, the known disagreement of the two parsers), and the hook does not change that
  text. Every language on the error-tree repositories reads as before this
  change, file for file and deferral for deferral; the graphs of those 26 repositories and the
  test fixtures, and of three projects per language, are the same as before, kernel on and off.
- **The parse budget**: a VB.NET text of 99,999 units and a free-format COBOL text of 99,000 units
  are parsed under the budget of the text their hook wrote (one step more), and one unit fewer is
  not (`kernel-preparse-parity.test.ts`).
- **Speed** (macOS, medians of 7, the hook alone inside the kernel against the TypeScript hook;
  generated files of 0.3 / 1.2 / 3.9 MB, every shape growing with the size): PHP changed on every
  line 1.3 / 4.8 / 14.5 ms against 12.8 / 47.9 / 156.2 ms, passing the cheap test and changing
  nothing 0.6 / 2.5 / 7.6 against 4.5 / 18.3 / 67.0, untouched 0.2 / 0.8 / 2.4 against 0.2 / 1.1 /
  3.1; Swift changed on every line 0.4 / 1.6 / 5.3 against 1.3 / 7.2 / 24.7, `&` lines under no
  declaration 0.4 / 1.7 / 5.3 against 1.5 / 7.5 / 27.0, untouched 0.1 / 0.4 / 1.1 against 0.1 /
  0.5 / 1.5; COBOL free-format 0.7 / 2.8 / 8.6 against 1.1 / 6.0 / 27.7, `END-EXEC` in strings only
  0.6 / 2.5 / 7.8 against 2.7 / 10.9 / 38.0, untouched 0.3 / 1.2 / 3.8 against 1.1 / 3.6 / 14.3.
  VB.NET is the one shape where the kernel is slower: TypeScript's `source + '\n'` is a rope, made
  in no time, and the kernel copies the text (0.09 ms at 3.9 MB, 0.8 ms with the crossing of
  N-API); the parse flattens the rope anyway. On real projects, the hook alone with the crossing of
  N-API: phpMyAdmin 13.1 against 57.5 ms, PHP_CodeSniffer 4.4 against 6.7, the Composable
  Architecture 2.3 against 2.5, the Swift compiler's tests (14,228 files) 35.9 against 34.5 (23.4
  inside the kernel), mono-basic 3.9 against 0, GnuCOBOL's tests 4.5 against 12.8, CobolCraft 3.8
  against 5.1. Whole-folder extraction through the engine against the base build: PHP_CodeSniffer
  474 against 475 ms, Monolog 130 against 129, the Composable Architecture 644 against 649,
  IceCubesApp 273 against 272, Alamofire 286 against 285, mono-basic's runtime 113 against 112,
  PolicyPlus 82 against 81, Roslyn's Visual Basic 3,267 against 3,360, CobolCraft 152 against
  162, CardDemo 162 against 174, GnuCOBOL's tests 596 against 626; phpMyAdmin 1,003 against 952,
  slower in all seven rounds, which is not the hook: four fifths of that folder's time is one
  1 MB file (`tcpdf.php`) that both builds send to the wasm extractor (a tree with an error and a
  character outside ASCII), where the kernel's hook now runs before the deferral (6 ms) and
  TypeScript's in the fallback, as the base ran TypeScript's in the hoist. The review timed that
  file alone, twice, ten interleaved rounds of five on each build: its fastest run was 825 and
  836 ms on this build against 820 and 843 ms on the base, and its medians moved a hundred
  milliseconds either way with the machine's load. The folder's 51 ms is that file's spread.

## C

`preparse/c.rs` is C's hook, `preParseCSource`: the raw strings masked, then twenty-one functions
composed in the reference's order and nesting, each given the last one's output, then the raw
strings restored. What C shares with C++ and Objective-C is in `preparse/ccpp.rs`, written so those
hooks can call it: `maskCppRawStrings` with its restore, `maskCppCommentsAndLiterals`,
`maskCppCode`, `blankCppSpans`, `rewriteFoundationEnumMacros`, `blankCppAnnotationMacroCalls`
(with `isCReturnTypeMacro` and `opensCDeclaration`), `blankLoneMacroLines` (the rules, C's or
Objective-C's, an argument), `blankCLeadingAttrMacros`, `looksLikeCudaSource`,
`blankCudaConstructs` and `restoreDirectiveLines`.

**Bytes or units.** Every function is written once over a unit type (`ccpp::Unit`) that a byte and
a UTF-16 code unit both are. A text that is all ASCII, nearly every C file, is rewritten as its
bytes, which are its code units: no conversion, and every write is ASCII (a space, NUL, `enum`, a
`;`, a name the line already held). Any other text is converted to UTF-16 once. The two paths are
the same code; a Rust test and the sweeps compare them on every text (`pre_parse_c_source` against
`pre_parse_c_source_wide`).

**One buffer.** The passes edit one buffer. Where the reference scans its input and writes into a
copy (`chars`, `out`, `result`), the port finds every match on the unmodified buffer first and
writes afterwards, which is what writing into a copy is; this matters, since
`blankCParameterizedAnnotationMacros` reads back over the line before a match, and an earlier match
on that line, blanked in place, would read as spaces. Where the reference edits its array of lines
one after another and may read a line it already edited (`blankLoneMacroLines` reads the line
above, `blankCUnbalancedConditionalBranches` an inner group it collapsed), the port edits the buffer
in the same order. A pass that changes the length (`va_arg`, and the code-point fault below)
writes a new buffer.

**Lone macro lines, once each.** `blankLoneMacroLines` keeps the nearest line above with code as
it goes, rather than walking back to it (it walked back over every macro it had blanked); reads
that line's code once (`withoutLineComments`, which keeps where the next `*/` and line terminator
stand, where the pattern read to the line's end from every `/*`); and keeps what the code below a
line is by the line and whether a block comment is open at its start (`firstCodeCharAfter`), so a
search that reaches a line read before stops there. Each was the square of a file of macros alone
on their lines, or of one long line above one.

**The raw-string mask.** A raw literal becomes NUL units, line ends kept, found by one pattern that
first steps over comments, strings and character literals: the alternatives start with `/`, `"`
or `'`, or with a prefix of at most three units right before a `"` or a `'` (`u8R"`, `LR"`,
`u8'`), so the scan jumps from quote to quote and tries the prefixes behind each one in order. A
string whose last unit is a `\` at the end of the text is no match (the star stops there, and
neither `"` nor `$` follows), and the scan moves one unit on, into the literal. Six of the passes
mask raw strings again on their own input; inside the composition the text is masked already, but
an earlier blank can expose an opener a string hid (a string runs over lines in that pattern), so
each mask is ported whole. A filter in front of each is exact: every opener the pattern finds is an
`R"` with a delimiter and `(` after it and a word boundary before it or its prefix, so where no
`R"` has that shape the text is as it is, and the scan runs only where one does. `restore` gives
back only the units that are still NUL, and gives back the text it was handed when the rewrite
changed nothing or changed the length.

**`maskCppCode`'s memo** is the caller's (`ccpp::CodeMask`): the mask is computed once and kept
while the text is unchanged, and dropped by every pass that writes. In C's composition no pass
hands `blankCppSpans` a mask, so the reference's memo only ever spares a second masking of an
unchanged text (its two calls, `rewriteFoundationEnumMacros` and `blankCStatementMacroCalls`, are
compared with fresh masks in the tests). C++'s passes carry a mask from pass to pass:
`blank_cpp_spans` takes the mask the spans were found on and blanks it the same way, and the
caller keeps it (`CodeMask::keep`), which is not always what a fresh masking of the blanked text
gives (`FOO #define X` with `FOO` blanked reads as a directive afresh). A memo hit across two
files, one file's text equal to another's blanked text, is the reference's order dependence and is
not reproduced: a hook starts with an empty memo.

**Patterns.** About forty, each written out by hand beside a comment that says why it matches the
same texts. Most are greedy runs followed by a unit outside their class, so backtracking gives
nothing back and a run is read whole. The others: lazy runs tried at each comma in order
(`container_of`'s first argument, `rewriteCPrefixedDeclMacroInitializers`' type), at each word
start (`blankCNamedVariadicDefineDots`) or up to 400 units (`<<<…>>>`); alternations of names that
end at `\b`, which makes a match a whole run of word units equal to one of the names (the kernel
annotations, the sandwiched ones, the CUDA specifiers); `[A-Z_]*(?:ENUM|OPTIONS)`, which gives
back into its own class and so must end the run; the declarator tail of `isCReturnTypeMacro`, whose
items are read greedily because backtracking into any of them leaves a `(`, a space or an item's
first unit where `{` or `;` must stand. `.` is any unit but `\n`, `\r`, U+2028 and U+2029; `$`
without `m` is the end of the string it is tested on; `^` under `m` holds after any of the four.

**Faults of the reference kept as they are** (each recorded for a fix of its own on both sides):

- `blankCTypeKeywordArgs` splits its buffer by code points (`[...source]`) and writes at offsets
  counted in code units: with a character outside the BMP before a match its blanks land that many
  places to the right (`kzalloc_obj(s      foo)`), a blank that lands on such a character replaces
  its two units with one space (the text gets shorter), and a blank past the array's end leaves
  holes that `join` reads as nothing (the text gets longer). Ported as written: on a text with a
  surrogate, the writes go into a list of code points.
- `blankCVaArgQualifiedTypeArgs` writes `va_arg (` back as `va_arg(`: one unit shorter for each
  space or tab before the parenthesis.
- When the length changed and the file holds a raw string, the last `restore` gives back the text
  as written, every rewrite dropped.
- A line that keeps its `\r` (a CRLF file) is read whole by `opensCDeclaration`'s `//.*$`, which
  then strips no comment (`.` stops at the `\r`, and `$` is the end of the string): `int x; //
  done\r` "ends in a type", and the return-type macro on the next line is blanked where the LF file
  keeps it. The same with U+2028 after a `//`, and in `blankLoneMacroLines`' look at the line above
  (whose own trailing `\r` is stripped there, but not a lone `\r` or U+2028 inside it).
- The code-point fault can leave half of a surrogate pair: a blank that lands on one NUL of a masked
  pair, and the restore gives back the other. The kernel cannot hold that text and defers
  (`preparse-ill-formed`), and the reference reads the file, as the route did when it hoisted such a
  text (pinned in the tests on `/*` nine emoji `*/ y = f(struct a); R"(` twenty emoji `)";`).

**The cheap test** (`c::may_change`): the hook changes a text only through a pass that needs, in
the text it is given, one of `(`, `)`, `,`, `#`, `_`, `auto` or a word starting `no`; no pass
writes any of them where there was none. A text with none is given back after one scan of its
bytes. Wider than "the hook changes the text": the reference has no first test of its own, and most
C files hold a `(`; each pass has its reference's own first test, exact, before it reads further.

**Test support**: `debugPreParseStep` answers every function of the composition by its name in
snake case, `mask_cpp_raw_strings` and `mask_cpp_raw_strings_restore`, `mask_cpp_code`,
`mask_cpp_comments_and_literals`, `c_statement_lines`, `blank_cpp_spans`, and the hook as `apply`
runs it, on units, and with fresh masks; `debugPreParseStepTime` times one pass alone.
`__tests__/c-preparse-reference.ts` gives the tests the reference's functions, the module-local
ones included: `c-cpp.ts` transpiled as it is, with one line appended that exports them.

### Results (C)

Measured on macOS, on redis, git, SQLite, nginx, OpenSSL, cJSON, libgit2, the Linux kernel's
`kernel/`, `mm/`, `fs/ext4/` and `include/linux/`, llm.c (CUDA in C headers) and CoreFoundation's C
sources (its enum macros); every file the engine reads as C.

- **The hook alone, real files** (as written): 9,907 files, 4,334 changed by the hook, 0
  differences, none missed by the cheap test, none deferred. Every function of the composition
  alone, on the input the composition gives it and on the file itself: 0 differences (raw strings
  and CUDA blanks reach no real C file of these; the tests and the random texts reach them).
  Bytes against units: equal on every file.
- **Damaged and scrambled** (three damaged copies and four scrambled texts of each file, one seed):
  80,120 texts, 0 differences in the hook and in every function alone.
- **Random-token texts** from the hook's vocabulary and its patterns' whole shapes, half of them all
  ASCII: 120,000 (two seeds), 0 differences in the hook, in the cheap test, in bytes against units
  and in the hoisted call against the applied one; 1,646 of them the reference leaves with half of a
  surrogate pair, each deferred by the kernel. 5.6 million comparisons of a function alone, 0
  differences but for the inputs that hold half of a pair, which cannot be handed to a function
  alone across N-API (counted apart). 11,844 of the texts extracted whole, route against reference:
  0 differences.
- **The hoisted call against the applied one**: buffers equal on every real, damaged, scrambled and
  random text.
- **Extraction**, the route against `CODEGRAPH_KERNEL=0`, full objects in order: 9,907 files as
  written and 80,120 damaged and scrambled texts, 0 differences, 0 deferred, 0 kernel failures.
- **Graphs**: OpenSSL, libgit2 and git indexed by the build before this change and by this one,
  kernel on and off: the same graphs (343,028, 156,201 and 169,865 dump lines).
- **Speed** (macOS, medians of 7, the arms interleaved). The hook alone, kernel against TypeScript:
  redis 188 against 571 ms, git 155 against 482 ms, SQLite 187 against 651 ms. Each pass alone
  on git's files is faster than its TypeScript function, from 1.4 times (`va_arg`, the initializer
  rewrite) to 9.6 times (`looksLikeCudaSource`); the slowest in TypeScript, the conditional groups,
  92 against 15 ms. Before the substring search read two units at a time, the cheap first tests
  of five passes were slower than V8's `indexOf` (the enum macros' 13 against 4 ms on redis).
  Generated files of 0.3, 1.2 and 3.9 MB grow with the size in every shape, and the kernel is 2.2
  to 15 times faster: plain C 1.6 / 6.3 / 20.5 against 3.4 / 13.5 / 45.3 ms, annotated
  declarations 1.7 / 6.6 / 21.4 against 11.5 / 49.9 / 175.5 ms, statement macros 2.6 / 10.3 / 33.6
  against 8.8 / 39.4 / 128.5 ms, nested conditional groups 3.4 / 13.3 / 43.4 against 11.1 / 45.8 /
  160.5 ms, one function of a million characters with an unbalanced conditional at its end 1.6 /
  6.4 / 20.6 against 3.6 / 14.4 / 50.3 ms, one raw-string literal 1.0 / 4.0 / 13.0 against 10.0 /
  54.7 / 195.7 ms. Whole-repository extraction through the engine, against the build before this
  change: redis 1,884 against 2,314 ms, git 1,727 against 2,121 ms, SQLite 1,912 against 2,426
  ms.
- **A shape that is quadratic in the reference, and so in the port**: lines `FOO(` that never
  close, each scanned to the end of the file by `blankCppAnnotationMacroCalls` and
  `blankCDesignatedMacroArgs`. 0.3 MB: 7.2 s against 16.6 s; 1.2 MB: 112.5 s against 259.7 s
  (3.9 MB not run). Kept for parity; a fix belongs to both engines.

## JavaScript and JSX

**The hook.** tree-sitter-javascript 0.25 refuses a reserved word as a JSX name (`<div class="x">`,
`<label for="y">`, `<NotFound default />`, `<this.props.as />`, `<Icons.default />`), and the
statement around the element is lost. `renameReservedJsxNames` (`languages/jsx-reserved-names.ts`)
gives each such word a stand-in of its length (`_$` for two letters, `$`, underscores, `_$` for
more): `mayHoldJsx` first (a `</` or a `/>` anywhere), then `reservedJsxNameSpans`, a tokenizer on
char codes with four frames (code, template text, an opening tag's attributes, an element's
children) that passes strings, comments, template text, regular expressions and JSX text over and
stops, renaming nothing, at the first thing it cannot place. `jsx` is JavaScript's extractor, so
both ids take the hook.

**The port** (`codegraph-kernel/src/preparse/javascript.rs`) is the tokenizer statement for
statement: `rename_reserved_jsx_names`, `reserved_jsx_name_spans`, `read_jsx_name`,
`ends_on_value`, `expression_follows`, `may_hold_jsx`. Two facts of JavaScript carry it:

- `source.charCodeAt(k)` past either end is NaN, and every comparison with NaN is false (`!==`
  true). The port reads every unit through one accessor that gives a value no ASCII test equals
  and every `<= 32` refuses; the one test that would take it, `c > 127` in `isNameStart` and
  `isNamePart`, refuses it by name. So each place the reference reads past the end without a
  bounds test answers the same: the `<= 32` skips of a tag and a closing tag, `isNamePart` after a
  regular expression's flags, `charCodeAt(i + 1)` after a `<` or a `/` and after a template's `$`,
  `charCodeAt(j)` / `charCodeAt(j + 1)` at a name's end and its joint, `charCodeAt(-1)` before a
  line break, and the offsets that step past the end (`i += 2` after a template's backslash, the
  regular expression's escape).
- The three sticky patterns (`` [^"'`/<{}]+ ``, `` [^`\\$]+ ``, `[^<{]+`, no `u` flag) are runs of code units
  outside a set of ASCII units, matched at `lastIndex` only: the end of the run, or its start when
  none starts there. A `+` run with nothing after it in the pattern gives nothing back.

The string rule is ported as written: the closing quote is the next one with an even number of
backslashes before it, counted back to the opening quote and not past it; then every line break
between the two must have a backslash right before it (a `\r` stepped over first), else the
reading stops. `lineBreak` is a memo that only moves forward, which decides which line breaks are
looked at; it is ported as it is.

The scan reads ASCII units by value and asks of every other unit only whether it is above 127, so
it is written once over a unit type both a UTF-16 code unit and a byte satisfy: an all-ASCII text
is read on its bytes, which are its units, and is never converted; any other text on its units. A
Rust test and the parity tests run both paths on every ASCII text (`_bytes` steps). The cheap test
is `mayHoldJsx` on the UTF-8 bytes, exact: `<`, `/` and `>` are one byte and one unit, and two
characters stand side by side in the one where they do in the other.

**Reading as written.** JavaScript's extractor is `readAsWritten`: `TreeSitterExtractor.extract`
gives the grammar the hook's text and keeps `this.source` the file's own, so every text it reads,
names, signatures, docstrings, values, the CommonJS `require`s and every scan of the source, is the
text as written. The kernel does the same (`tsjs::extract_as_written`): the tree is parsed from the
text the hook wrote, and the walker's source, the only text it reads (its line table, the minified
test, every node's text, the comment marks, the later exports), is the text as written. A stand-in
is an ASCII word of the length of the ASCII word it replaces, so the two texts have every byte
offset, line and UTF-16 column in common; `extract_as_written` refuses two texts of different
lengths. The reference reads no text from the tree itself for these languages (`node.text`, which
web-tree-sitter answers from the parsed text, is read only on Dart's, Rust's, PHP's, ArkTS's and
TypeScript's paths). TypeScript, TSX and ArkTS read the rewritten text, as before.

**The hand-off ends.** Before, the kernel read the bytes it parsed, so a stand-in that reached a
stored string (a constant's value, an element's own name) sent the file to the wasm extractor
(`storesStandIn`, `standInStored`, `holdsJsxStandIn`), and so did a name of the file's own ending in
`_$`. For a binary that lists `javascript` and `jsx` the route hands over the text as written and
makes no such check; with an older binary it hoists and checks as before. The check was not exact: a
stored text cut by a length limit (a constant's value is cut at its signature's length) can end
inside a stand-in, so that `$__` is stored and no `_$`, and the route kept the kernel's result:
six files of the corpora below (a JSX fixture of a Solid compiler, under six output modes) stored
`<label $...` where the reference stores `<label f...`. The kernel's reading as written stores the
reference's text.

**Documents.** A JavaScript part (a Svelte or Vue `<script>`, a Razor view's script after its Razor
is blanked) takes the hook in the kernel with the same reading as written, its CommonJS references
read from the part as written; `part-preparse` ends, and no part defers for its hook.

**Traps met.** Two test expectations written from a reading of the reference were wrong where the
port was right: `..yield` (two dots before a keyword make a spread, not a member: the keyword
answers) and a no-break space before a `<` (a unit above 127 is a name's, so the stretch ends on a
value). The base's `apply` computed TypeScript's re-export verdict for every language but C#; it is
TypeScript's and TSX's alone now.

### Results (JavaScript, JSX)

Measured on macOS on 20 projects that write JSX in `.js` and `.jsx` files (Material UI, Next.js,
Babel, Gatsby, React, ant-design-vue 1.7, wmr, React-Bootstrap 0.33, Create React App,
dom-expressions, preact-cli, preact-www, preact-render-to-string, preact-iso, preact-router,
preact-boilerplate, solid-realworld, jsx-vue2, Redux, Express): 61,749 JavaScript and 725 JSX files.

- **The hook alone, real files** (as written): JavaScript 61,749 files, 154 changed by the hook;
  JSX 725, 213 changed. 0 differences, none missed by the cheap test, none deferred.
- **Damaged and scrambled** (three damaged copies and four scrambled texts of each file of 17
  projects for JavaScript, two seeds; thirty and forty of each JSX file, two seeds): JavaScript
  143,222 texts, JSX 102,950; 0 differences.
- **Random texts** from the hook's vocabulary, half of them built from the constructs' own shapes
  (two seeds of 100,000, the two languages drawn at random, 57% all ASCII): 0 differences in the
  hook, in each named function alone (spans, `readJsxName`, `endsOnValue`, on units and on bytes),
  in the cheap test, in the two calls, and in the route against the reference on the 59,456 texts
  compared. A planted fault (the spread rule of `endsOnValue` dropped) was found by the hand texts
  and by 3,000 random texts.
- **The hoisted call against the applied one**: buffers equal on every real file where the hoisted
  reading stored no stand-in. It stored one on 28 JavaScript files (0 JSX): 22 whole (the files the
  route handed to the wasm extractor) and 6 cut by a signature's length limit (above); the applied
  result equals the reference on all 28, and on every such damaged, scrambled and random text.
- **Extraction**, the route against `CODEGRAPH_KERNEL=0`, full objects in order: 0 differences on
  the 61,749 JavaScript files (27 deferred, trees with an error and a character outside ASCII) and
  the 725 JSX files; damaged and scrambled, 0 differences on 5,800 JSX texts and 4 on 71,613
  JavaScript texts, the same 4 on the build before the change (trees with an error, not the hook's).
  Graphs of Material UI, Gatsby, ant-design-vue, dom-expressions, wmr and eight Svelte, Vue,
  Astro and Razor projects the same as before the change with the kernel off; with it on, the same
  but for the six cut stand-ins of dom-expressions, now the reference's.
- **Documents**: `part-preparse` 0 in every format. As written: Svelte 6,908 components, 69
  deferred for JavaScript's hook before, 0 after; Vue 5,417, 748 before, 0 after; Razor 6,421 and
  Astro 727, none before or after. Damaged and scrambled (seed 1): Svelte 55,264 texts, 569 before,
  0 after; Vue 43,336, 3,069 before, 0 after; Razor 51,368, 10 before, 0 after (5 of them now defer
  for a part's tree with an error and a character outside ASCII). 0 differences, 0 kernel failures.
- **Speed** (medians of 7, the hook alone inside the kernel against the TypeScript hook): generated
  files of 0.3, 1.2 and 3.9 MB grow with the size in every shape and the kernel's hook is the
  faster: no JSX and one `</` in a string near the end 0.5 / 2.1 / 6.8 ms against 0.9 / 3.5 /
  11.1 ms; many small elements with reserved attribute names 0.9 / 3.5 / 11.3 against 2.0 / 9.5 /
  37.8; one element nested 3,990 deep holding the rest 0.9 / 3.2 / 10.1 against 2.6 / 8.2 / 34.4;
  the rest, then 4,001 frames (the reading stops at the end) 0.5 / 1.8 / 5.6 against 1.4 / 5.0 /
  11.9; a minified bundle of one line 0.8 / 2.9 / 9.5 against 2.1 / 7.4 / 25.5. On real projects,
  whose files are small, it is slower: Material UI's 24,244 files 15.3 ms inside the kernel (24.8
  with the crossing of N-API) against 12.7, Next.js's 11,674 files 46.3 (62.8) against 41.9,
  ant-design-vue's 283 JSX files 2.4 (3.2) against 2.3; a cost per call, not per unit, and a
  small share of an extraction. Whole-folder extraction through the engine, the build before
  against this one: ant-design-vue 148 against 144 ms (JavaScript) and 190 against 184 ms (JSX),
  Gatsby 710 against 714 ms, wmr 100 against 96 ms.

## C++

`preparse/cpp.rs` is C++'s hook, `preParseCppSource`, with the Metal and CUDA dialects (a `.metal`,
`.cu` or `.cuh` file is C++ to the engine): the raw strings masked; `rewriteFoundationEnumMacros`,
`rewriteCppAccessMacros`, `flattenMidStatementConditionals` (the text they leave is the reference's
`source`); then twelve passes from the inside out, `normalizeCppComInterfaces`,
`blankCppExportMacros`, `blankCppInlineMacros`, `blankCppApiPrefixMacros`,
`blankCppInlineAnnotationMacros`, `blankCppPointerAnnotationMacros`,
`blankCppTrailingAttributeMacros`, `blankCppDeclaratorAttributeMacros`,
`blankCppAnnotationMacroCalls` (C return types not kept), `blankCLeadingAttrMacros`,
`blankCppLeadingAttributeMacros`, `blankLoneMacroLines`; then by the path, lowercased:
`blankMetalAttributes` for `.metal`, else `blankCudaConstructs` for `.cu`, `.cuh` or a `source` that
`looksLikeCudaSource` (the text before the passes, where C's reads the blanked text);
`restoreDirectiveLines` against `source`; the raw strings restored. What C++ shares with C is
`preparse/ccpp.rs`'s, unchanged; C++ added to it a public name for the annotation-call argument
scan and two methods of the mask memo (`take`, `take_if_held`).

**The mask is carried.** `maskCppCode` keeps the last text it masked and its mask, and
`blankCppSpans(source, spans, code)` replaces them with the blanked text and the mask blanked the same
way. Five passes take their mask from the memo and hand a blanked one on (the export, pointer,
trailing, declarator and leading passes); between them stand passes that change the text another
way, after which the next `maskCppCode` masks afresh. The port carries a `CodeMask`: a span pass
takes the mask (the memo's, or a fresh one), finds its spans on it, blanks the text and the mask, and
keeps the mask; any other pass that changes the text's content drops it. "Changed" is what the
reference's `===` sees: each pass says it changed the text only when it wrote a space or a keyword
over a unit that was another. In this composition a carried mask is never one a fresh masking would
not give: a span is a run of macros (with their arguments) followed by spaces, a `*`, one of `;,)=`
or what a declaration may start with, never by a `'` or a line-leading `#` (the two places a fresh
masking reads differently once a word or a line's start is blanked), and a directive, comment or
literal is wholly inside a span or outside it. A random search found none in 195,674 hits of
the memo by a span pass over 100,000 random texts; the tests feed each span pass a carried mask that does differ (`FOO` blanked before
`#define`) and compare it with the reference given the same memo, and the passes alone are compared
with the memo the composition gives them and the mask they leave (`<pass>_memo`).

**Patterns that give back.** The export run (`(?:MACRO(args)?\s+)+` then a class name) is read
greedily, and when no name follows its last macro (`{`, `:`, `final`, a `(`), the engine gives that
macro back and the name is the macro itself, which always matches: so the run is all the macros but
the last, and there is no match with one (`class FOO_API final : Base {` keeps its macro). The
pointer run does the same with its lookahead, which a capital always satisfies. The leading run's
lookahead does not accept a capital by itself, so each shorter run is tried, longest first (the
run ends after the farthest macro the lookahead follows, kept for the start of every macro read,
`cppLeadingRunEnd` and `leading_run_end`, as the trailing and declarator runs keep their ends); its
fourth alternative (a type and a declared name) is decided over every reading the engine can take:
the type ending after any of its `::` parts (`Foo ::Bar::baz(` is the type `Foo` and the name
`::Bar::baz`), a part's name shortened to leave a `const` or `volatile` at its end as the qualifier
(`Fooconst *x`), the qualifier after the type taken or not, the `const ` before the name taken or
not (a declared name may be `const (`). The out-of-line constructor's back-reference `\3` must be
the next name itself. The trailing pass's qualifiers are read in the alternation's order (`&&x`
takes one `&`), its run and its follow test are sticky, and `closesParameterList` reads the 200
units before the `(` as a slice (a `\b` at the slice's start holds before a word unit; the name
regex takes the first letter of the trailing word run, digits before it left out). Three deep:
the arguments of a run's macro (two deep in the export run), the template arguments of a type.
The trailing and declarator runs are read a macro at a time: nothing follows their loop, so the
run is its macros one after another, each read where the last ends. A pass keeps, for the start of
each macro it has read, where that run ended (`cppMacroRunEnd`, `macro_run_end`): a run read from
a later macro of the same run is the rest of it and ends there, and a macro inside another's
arguments starts no macro of that run and is read on its own. Reading each run whole from every
`)` before a macro took the square of a file of macro lines.

**The CRLF fault, kept.** `flattenMidStatementConditionals` strips a line's comment with
`/\/\/.*$/`; `.` stops at a `\r` and `$` is the end of the line's text, so on a CRLF file no line
comment is stripped, and `int a = 1; // done` above a `#ifdef` reads as a statement left open: the
directives and every branch after the first are blanked where the LF file is left alone.

**Lengths.** Every pass keeps the length. Metal's attribute pattern and CUDA's `__launch_bounds__`
take a line feed with `\s*` and blank it; `restoreDirectiveLines` pairs the lines of `source` and the
blanked text by their index, so after a lost line feed a directive line of `source` is written over
the line below its own, and the text gets longer or shorter. With a raw string in the file, the
raw strings' restore then gives back the text as written. Where the lengths stay equal, the restore
fills a copied directive line's NUL units (its raw literal, masked) from the source's units at those
places, which can leave half of a surrogate pair: `__launch_bounds__\n(1) void k();\n#define X R"()"\n`
followed by a raw literal of two emoji, in a `.cu` file. The kernel defers such a text
(`preparse-ill-formed`) and the reference reads it. The parse budget is scaled by the length of the
text the hook wrote, as for C.

**The path.** `filePath.toLowerCase()` writes an ASCII unit for a character outside ASCII only for
U+0130 and U+212A (checked over every code point), neither of which ends in a letter of `.metal`,
`.cu` or `.cuh`, so the dialect is the path's last characters compared as ASCII without case.

**The cheap test** (`cpp::may_change`): every pass needs one of `_ ( ) #`, `interface`, `class`,
`struct`, an inline macro name without an underscore (`INLINE`, `WINAPI`, `APIENTRY`,
`STDMETHODCALLTYPE` are in each), `[[` in a `.metal` file or `<<<` in a `.cu` / `.cuh` file, and no
pass writes any of them. Each pass then has its reference's own first test before it reads further;
where the reference tests every name of a list (`blankCppInlineMacros`), the port's scan of word runs
is the pattern itself, exact.

**Objective-C++.** A `.mm` file's C++ part reaches the kernel through `extractWithGrammar` with the
`.mm` path and language `cpp`, so it is handed over as written now, and the kernel applies the hook
with that path, as the reference does; its Objective-C parts are handed over as written too (Objective-C's
section). Its result is the
reference's (the parity tests' `.mm` fixtures).

**Test support**: `debugPreParseStep` answers C++'s own functions by their names in snake case,
each span pass with the memo's mask as its argument and a `_memo` twin for the mask it leaves, the
scanners (`skip_cpp_space`, `skip_cpp_angle_args`, `closes_parameter_list`,
`follows_declared_name`, their index as the argument), and `pre_parse_cpp_source` (the path as the
argument), `_wide` and `_fresh_masks`; `debugPreParseStepTime` times C++'s passes too.
`__tests__/cpp-preparse-reference.ts` loads `c-cpp.ts` as it is, with one line appended that exports
its module-local functions and reads and sets its memo.

### Results (C++)

Measured on macOS, on sixteen projects: protobuf, abseil, rocksdb, pugixml, qBittorrent,
rapidjson, DirectXTK, MetalPetal, an Unreal sample project and an Unreal plugin, Godot's `core` and
`scene`, CUTLASS, two KDE frameworks, a voxel plugin for Unreal and {fmt}.

- **The hook alone, real files** (as written): 8,456 files, 3,472 changed by the hook; 0 differences,
  none missed by the cheap test, none deferred. Each function alone, on the input the composition
  gives it (a span pass with the memo it would hit) and on the file itself: 0 differences in every
  one (`blankCppLeadingAttributeMacros` changed 1,343 inputs, `blankLoneMacroLines` 1,861,
  `blankCppAnnotationMacroCalls` 1,137, `blankCLeadingAttrMacros` 749, `blankCppExportMacros` 614,
  `blankCppInlineMacros` 394, `blankCppApiPrefixMacros` 291, `flattenMidStatementConditionals` 218,
  `blankCudaConstructs` 127, `blankCppTrailingAttributeMacros` 95, `rewriteCppAccessMacros` 87,
  `blankCppDeclaratorAttributeMacros` 71, `blankCppPointerAnnotationMacros` 69,
  `blankCppInlineAnnotationMacros` 11, `blankMetalAttributes` 9; `normalizeCppComInterfaces` and
  `rewriteFoundationEnumMacros` changed no real file, and are covered by hand-built and random texts).
  By dialect: 9 `.metal` files, 274 `.cu` / `.cuh` files and 243 headers read as CUDA by their
  content, 0 differences.
- **Damaged and scrambled** (three damaged copies and four scrambled texts of each file, one seed):
  52,484 texts, 14,017 changed; 0 differences, each function alone too.
- **Random-token texts** from the hook's vocabulary, its patterns' whole shapes among them (two seeds
  of 50,000, half of them all ASCII, under C++, `.cu`, `.cuh`, `.metal` and `.mm` paths): 0
  differences in the hook, in 3,731,398 checks of a function alone (the memo's mask included), in the
  scanners, bytes against units, and the cheap test; 137 texts whose reference output is not
  well-formed deferred as they must; 9,988 of them extracted through the route against
  `CODEGRAPH_KERNEL=0`, 0 differences. 1,280 hand-built texts (320 shapes, each in four line-end variants) and
  11,272 adversarial texts of the extraction check: 0 differences.
- **The hoisted call against the applied one**: buffers equal on every text both calls read (8,350
  real, 41,072 damaged, 52,143 random), the same deferral on every other.
- **Extraction**, the route against `CODEGRAPH_KERNEL=0`, full objects in order: 8,456 files as
  written (106 deferred, trees with an error and a character outside ASCII) and 52,484 damaged and
  scrambled texts (11,412 deferred, the same class): 0 differences, 0 kernel failures. The graphs of
  the regression gate's C++, CUDA, Metal and Objective-C++ projects are the base's, kernel on and off.

- **Graphs**: rocksdb, protobuf and abseil indexed whole are the base's, kernel on and off; the
  regression gate's C++, CUDA, Metal and Objective-C++ projects too.
- **Planted faults** (in a copy of the port, never in it): a class one unit short (the pointer
  lookahead without `~`), a run that no longer gives back (the leading run, and the export run), an
  anchor dropped (the access macro's `$` read as the end only), a cheap test narrower (`class` and
  `struct` left out), a limit off by one (the template arguments' 4,000), the CRLF fault fixed, and a
  resume point off by one (the pointer pass): each refused by the random texts, the hand-built texts
  or the real files, most by all three, once the random vocabulary held the shape (the export run's
  give-back, the 4,000-unit template list and the short texts without `_ ( ) #` were added for it).
  Two planted changes were refused by nothing and cannot be: the trailing pass resuming one unit
  later (the unit there is always `{`, `;`, `=`, `:`, `-` or a keyword's first letter, never the `)`
  a candidate starts at), and a span pass masking afresh instead of taking the memo's mask (the two
  never differ in this composition); the second is refused by the unit and parity tests that hand a
  pass a memo that differs.

- **Speed** (macOS, medians of 7 interleaved rounds, under a strict window): the hook alone, the
  kernel's against the TypeScript hook, protobuf 152 against 774 ms (990 files), abseil 89 against
  467 ms (860), rocksdb 276 against 1,367 ms (1,399). Each pass alone is faster than its TypeScript
  function on all three; the slowest in TypeScript are `blankCppInlineMacros` (rocksdb 35 against
  399 ms), `blankCppDeclaratorAttributeMacros` (40 against 255), `blankCppTrailingAttributeMacros`
  (32 against 198) and `flattenMidStatementConditionals` (36 against 166); the least gain is
  `blankCppInlineAnnotationMacros` and `blankCppApiPrefixMacros` (1.1 to 1.5 times, a scan of the
  text for words V8 finds as fast). Generated files of 0.3, 1.2 and 3.9 MB grow with the size in
  every shape (a protobuf header of annotated members 2.2 / 8.5 / 28.1 ms against 22.5 / 89.8 /
  297.2 ms; one raw string 0.8 / 3.2 / 10.8 against 10.7 / 57.7 / 206.6; a line of 3.9 MB 8.6
  against 31.1; a file the hook leaves as it is 0.9 / 3.6 / 11.5 against 3.1 / 12.1 / 39.4; Metal
  13.9 and CUDA 15.9 against 49.6 and 67.0 at 3.9 MB). A file of macro-invocation lines, or of
  macros alone on their lines, did not, in either, until the runs and the lone macro lines were
  read once (above, and in C's section). Whole-repository extraction through the
  engine, this build against the one before (whose route applied the TypeScript hook): protobuf
  3,295 against 3,940 ms, abseil 2,179 against 2,579, rocksdb 6,086 against 7,198, about 15%
  faster on each.

## Objective-C

`preparse/objc.rs` is Objective-C's hook:
`blankLoneMacroLines(rewriteFoundationEnumMacros(rewriteRctExternShims(source)), OBJC_LONE_MACROS)`.
The first rewrite is Objective-C's own (`objc-rn-extern.ts`), ported here function by function; the
other two are C's, in `preparse/ccpp.rs`, called with Objective-C's rules (the code after a lone macro
may start with `@`, and a macro that is a body's only statement, between `{` and `}`, stays). No
raw-string mask is made around this hook, unlike C's and C++'s, and `maskCppCode` is given a memo of
its own (`rewriteFoundationEnumMacros` is its only caller here). The hook keeps the text's length, and
nothing is read as written: the walker reads the text the hook wrote, and the React Native bridge
(resolution) reads the file itself, later. Like C's, the functions are written once over
`ccpp::Unit`: a text all ASCII is rewritten as its bytes, any other as its UTF-16 code units.

**The shims.** A React Native extern shim (`@interface RCT_EXTERN_MODULE(Name, Super)` … `@end`) is
written as the implementation its macros expand to: `@implementation` over the head's first fifteen
units, the rest of the head blanked but the class's name (the second argument of
`RCT_EXTERN_REMAP_MODULE`), and each bodiless React Native macro at brace depth 0 blanked with the `;`
after it. The reference is a scanner on char codes with one sticky pattern, and the port follows it
step for step: `skipCommentOrLiteral` (a `//` comment ends before its line feed; a string or character
literal ends at its closing quote, or at a line feed it does not close before, or at the end; a
backslash takes the unit after it, a line feed included), `closingParen`, `classNameSpan` (the remap
form's first comma is found with `indexOf`, so one inside a string counts; `\s` is JavaScript's, read
one unit at a time; a name that starts with a digit is none; after the name, the head's end or a
comma), `scanShimBody` (the depth never below zero; a word is read whole, digit-led ones included; it
is a macro to blank when it starts with `_` or `R`, matches `/^_?RCT_[A-Z0-9_]+$/`, is followed by
spaces or tabs only and a `(` that closes, and no `{` follows its `)` after `\s*`; an `@end` followed
by a name unit is not the end). The reference reads its input and writes the parts of a copy; every
write of a shim lies before its `@end`, every later read after it, and each shim is read whole before
it is written, so the port writes in place. A shim that does not close, whose head names no class or
whose head's parenthesis does not close is left as written, and the scan goes on right after the
head's `(` (so a head inside it may still be read). `SHIM_HEAD`
(`/@interface[ \t]+RCT_EXTERN_(REMAP_)?MODULE\s*\(/y`) needs no backtracking: each run is followed by
a unit outside its class, and the optional group is taken whenever it is written (skipping it leaves
`R` where `MODULE` must start).

**Reads at the ends**: `charCodeAt` past the end is NaN and equals nothing (`@end` at the text's end
is the end; a `\` as the last unit of a literal steps past the end, which ends the literal at the
text's length); `source[k]` past the end is undefined (no `(` after a macro's name, no `{` after its
`)`); `closingParen` gives -1 for an unclosed parenthesis, and `scanShimBody` -1 for an unclosed macro
or no `@end`, which leaves the whole shim as written. A `)` before any `(` takes the depth to -1,
which no later `)` brings back to 0 (`x)(a))` closes nothing).

**The cheap test** (`objc::may_change`): every rewrite needs a `_` in the text it is given
(`RCT_EXTERN_`, `NS_` or `CF_`, a lone macro with a `_`) and none writes one, so a text without one is
as it is. A text all ASCII is its own units, and the three first tests are read on its bytes exactly:
`source.includes('RCT_EXTERN_')` (when it fails, the shims' rewrite gives back its input, so the other
two are given the text as written), `rewriteFoundationEnumMacros`' hint, `blankLoneMacroLines`' hint.
A text with a unit outside ASCII passes when it holds a `_`: its spaces and line terminators outside
ASCII (U+00A0 before an enum macro's `(`, U+2028 after a lone macro) are not read on its bytes. Exact
on a text all ASCII with respect to the three first tests, wider on any other.

**Half of a surrogate pair**: the hook cannot write one. Every span it blanks starts at an ASCII unit
and ends after one (a shim's head, a macro's name to its `)` or `;`, the remap form's first argument
up to the spaces before the name), so a pair is blanked whole or not at all; the shared rewrites blank
the same way (C's section). A Rust test and a parity test pin it with pairs beside and inside every
construct.

**Not here**: an Objective-C++ file is read in parts (`extractObjcpp`); its Objective-C parts reach the
kernel through the same route and are now handed over as written, as its C++ parts are (C++'s section). A
`.h` is sent to `objc` by its content before any hook.

**Test support**: `debugPreParseStep` answers `rewrite_rct_extern_shims`, `skip_comment_or_literal`
(a position), `closing_paren` (a position, -1 for none), `class_name_span` (`from,to` and `,remap`;
the span or `null`), `scan_shim_body` (`{end, spans}`, `end` -1 for none), `pre_parse_objc` (as
`apply` runs it) and `pre_parse_objc_wide` (on units whatever the text); the shared rewrites by C's
names (`blank_lone_macro_lines` with `objc` takes Objective-C's rules).
`__tests__/objc-preparse-reference.ts` gives the tests the reference's module-local functions:
`objc-rn-extern.ts` transpiled as it is, with one line appended that exports them.

### Results (Objective-C)

Measured on macOS, on fifteen projects with Objective-C (AFNetworking, ObjFW, SDWebImage, realm-swift,
expo's iOS sources, react-native-firebase, react-native-maps, react-native-reanimated,
react-native-vision-camera at its head and at 3.9.2, stripe-react-native, react-native-track-player,
react-native-video, lottie-react-native, react-native-iap 12) and on the Objective-C sources of 161
further public repositories found by a code search for React Native's extern macros: 8,390
Objective-C files (`.m`, `.mm` and the `.h` files detected as Objective-C).

- **The hook alone, real files** (as written): 8,390 files, 1,907 changed by the hook
  (`blankLoneMacroLines` 1,475, `rewriteFoundationEnumMacros` 260, `rewriteRctExternShims` 259); 0
  differences in the hook or in each of its three rewrites alone, none missed by the cheap test, none
  deferred; the hook on bytes equal to the hook on units on every file.
- **The shims**: 264 files hold one (19 of them `.mm`), 301 heads, 294 rewritten (the reference
  leaves the other 7 as written); on every one of the 264 files the result through the kernel equals
  the reference's in full objects and order: 312 classes, none named for the macro, and 95 methods.
- **Damaged and scrambled** (three damaged copies and four scrambled texts of each file, two seeds):
  102,823 texts, 0 differences, the same for each rewrite alone.
- **Random-token texts** from the hook's vocabulary (whole heads, macros at every edge of
  `RN_MACRO`, bodies, `@end` and its look-alikes, comments, literals, a backslash at a line's end,
  JavaScript's spaces and line terminators, characters outside the BMP, the enum macros and lone
  macros of C's rewrites; half of them all ASCII): 100,000 texts, 0 differences in the hook, in each
  function alone (3.2 million checks of `skipCommentOrLiteral`, `closingParen`, `classNameSpan`,
  `scanShimBody` at the places the scan asks them about, and of the three rewrites), in the cheap
  test, and on bytes against units.
- **The hoisted call against the applied one**: buffers equal on every text above (8,390 real files,
  102,823 damaged and scrambled, 100,000 random but one, which both calls refused with the same
  error).
- **Extraction**, the route against `CODEGRAPH_KERNEL=0`, full objects in order: 0 differences on the
  8,390 files as written (1,215 `.mm` on the engine path) and on 51,431 damaged and scrambled texts
  (25,631 read from a tree with an error), none deferred, no timeout, no kernel failure; and on 10,000
  of the random texts. The whole-project graphs of ObjFW, react-native-firebase and realm-swift are
  the same as before the change, kernel on and off.
- **Planted faults** (one at a time, in a scratch copy of the port): a class one unit short
  (`classNameSpan`'s `\s` without U+FEFF), a run's class wider (`[ \t]*` before a macro's `(` read as
  `\s*`), a run dropped (the `\s*` before a body's `{`), two anchors dropped (`@end` whatever follows,
  `RN_MACRO`'s `$`), a resume point off by one (a block comment ending a unit early), the cheap test
  narrower, a limit off by one (`RCT_` with nothing after it), the depth allowed below zero, a
  literal's backslash taking no unit. Every one was refused by 10,000 random texts (from 1 to 2,348
  hook differences, and from 104 to 46,183 differences of a function alone); the real files refused
  only the narrower cheap test (1,211 files), since none of them holds the other shapes.
- **Speed** (medians of seven rounds, the arms interleaved, in a window with no other job starting):
  the hook alone, the kernel's (the crossing of N-API included) against TypeScript's, on ObjFW 7.8
  against 13.8 ms (1,096 files), react-native-firebase 2.0 against 3.5 ms, realm-swift 6.7 against
  10.8 ms, and the 5,819 Objective-C files of the shim repositories 37.2 against 112.5 ms. Generated
  files of 0.3, 1.2 and 3.9 MB, inside the kernel against TypeScript: one the hook does not touch
  0.01 / 0.02 / 0.07 against 0.3 / 1.3 / 4.1 ms; one that passes the cheap test and changes nothing
  0.18 / 0.68 / 2.16 against 1.1 / 4.2 / 13.6; one shim of tens of thousands of `RCT_EXTERN_METHOD`
  lines 0.76 / 3.01 / 9.75 against 10.4 / 54.1 / 181.3; thousands of shims 0.63 / 2.5 / 8.2 against
  4.6 / 21.0 / 69.9; a shim that never closes before thousands of lines 0.77 / 2.92 / 9.23 against
  2.7 / 10.8 / 35.4; a header of thousands of Foundation enums and lone macros 0.99 / 3.91 / 12.58
  against 5.8 / 26.4 / 105.5. Every shape grows with the file's size. Whole-folder extraction
  through the engine is the same as before the change to within one percent (ObjFW 863 against 870
  ms, react-native-firebase 236 against 238, realm-swift 785 against 786): the hook is a small share
  of an Objective-C file's extraction.
## ArkTS

**The hook.** `arktsExtractor` (`languages/arkts.ts`) is `...typescriptExtractor` with ArkUI's own
shapes added: its `preParse` is TypeScript's (`blankVarianceAnnotations(blankExportTypeStar(
blankFlowSyntax(source, filePath)))`) and its `reExportAsWritten` is `blanksExportTypeStar`, neither
overridden. The route hoisted it under its own id, with the route's restore of re-export
signatures by line and column, while the kernel applied the same hook under `typescript` and `tsx`.
`arkts` is now in the list: `preparse::apply` runs `typescript::pre_parse` with the file's path
(Flow's path test included: an ArkTS file under a `.js` path, which only a project's own language
mapping makes, is a Flow path to the reference too), the re-export verdict is TypeScript's, the
cheap test is TypeScript's, and `extract_file_as_written` hands the walker's ArkTS variant
(`tsjs::extract_with`) the text as written for a re-export's statement, as for TypeScript. Nothing
of the port is new: the text it writes is TypeScript's port's, which the earlier sections prove.
What is proved here is that the id reaches it and that the walker's ArkTS variant reads re-exports
as written (`importSource` is not gated by language in the reference).

**What changes.** A binary that lists `arkts` reads an ArkTS barrel (`export type * from`) on the
undecoded fast path as well, its statements as written in the kernel; with an older binary the
route hoists and restores as before. ArkTS reads no CommonJS references (it is not one of
`commonJsRequireRefs`' languages).

## The CommonJS references of a whole file

**The reference.** `commonJsRequireRefs(filePath, source, language)`
(`src/extraction/commonjs-requires.ts`): for `javascript`, `jsx`, `typescript` and `tsx`, when
`source.includes('require')`, it blanks the comments (`stripCommentsForRegex`, `stripCStyle` with
single-quoted strings: comments become spaces, every `\n` kept, strings stepped over and kept), runs
`REQUIRE_CALL` with `exec`, and for each match whose trimmed specifier is a project module
(`LOCAL_SPECIFIER`: a relative or rooted path, `@/`, `~/`, `#`), not seen before, and not an
`import x = require(…)` by the text before the call on its line (`IMPORT_EQUALS`), writes an
`imports` reference from `file:<path>` with the line (`lineAt`) and the UTF-16 column on the
stripped text, the file's path and its language. `TreeSitterExtractor.extract` pushes them after
its walk, read from `this.source`: the text TypeScript's hook wrote for TypeScript and TSX, the
text as written for JavaScript and JSX (which read as written). The route appended them to the
decoded result itself, and the parse worker's transport carried them beside the buffers, both read
from the source as written.

**The port** was the document layer's, for a part (`doc/parts.rs`); it moved to
`codegraph-kernel/src/commonjs.rs`, where both callers reach it: a part reads it as values, a whole
file as rows. `REQUIRE_CALL`,
`` /(?<![\w$.])require\s*\(\s*(?:'([^'\n]+)'|"([^"\n]+)"|`([^`$\n]+)`)\s*\)/g ``, is matched
at each occurrence of `require` in order (a match starts with that word): the
look-behind reads the one unit before it; each `\s*` is followed by a unit no space is, so giving
a space back never lets the next part match; the three alternatives start with three different
quotes; each body is a greedy run of units outside its class that must end on its own quote, so it
gives nothing back. A failed try moves to the next occurrence, a match moves the search past its
`)` whether the reference keeps it or not (its `continue`s come after `exec`). `LOCAL_SPECIFIER` is
read at offset 0, `\.{1,2}` giving a dot back; `IMPORT_EQUALS` is read backwards from the end of
the line (`$` without `m` holds only there, and every part is fixed from the end); `trim` and every
`\s` are JavaScript's. The first test is `includes('require')` on the UTF-8 bytes, exact: each `q`
(the word's third letter) is found sixteen bytes at a time and the seven bytes around it compared.

**Rows, on request.** `extract_file_as_written` appends them after the walker's rows, inside the
same guards, when its caller asks (`extractFileAsWritten`'s sixth argument,
`writeCommonJsRequires`; the fifth is the C package's parse budget base, accepted and ignored
here). Not by default: an older route calls the export with four arguments and appends
`commonJsRequireRefs` itself, and an old call shape must keep meaning what it meant (the layer's
rule, "A second export, not a parameter", above), or each reference would be stored twice. Each
row is from row 0 (the file node, `file:<path>`), kind `imports`, flagged to carry the decode call's
path and language (`REF_FLAG_FILE_PATH`, `REF_LANG_FILE`: the route's own `filePath` and
`language`), the specifiers at the end of the arena after every string the walker wrote (its
errors' JSON included, whose offset does not move), within the arena's budget. Read from the text
the reference reads: the hook's for TypeScript and TSX, the text as written for JavaScript and
JSX. `extract_file`, the hoisted entry, writes none: its `content` is a hook's output and it cannot
know the text as written a JavaScript file's references are read from.

**The contract.** `contractInfo().commonJsRequires` lists the languages whose references
`extractFileAsWritten` writes when asked (`javascript`, `jsx`, `typescript`, `tsx`); the loader
takes a language only if the binary also applies its hook. For such a language the route asks, and
for a file handed to `extractFileAsWritten` it reads none beside the tables, `tryKernelExtractRaw` answers `requiresWritten`, and the parse
worker's transport carries none, so `materializeKernelResult` has none to re-attach. A file the
route hoists, any file with a binary that lists none, a deferred file (the reference's) and a
document (whose parts read their own) are read as before.

**A difference that closed.** The route read the text as written for TypeScript and TSX, where
the reference reads the text the hook wrote. They differ in a Flow file whose specifier holds a
unit Flow blanks: `require('./a{|b')` is `./a{ b` to the reference and was `./a{|b` through the
route. The kernel reads the reference's text. No real file of the corpora below and no project of
the regression gate does it: of the gate's projects (its generated projects, the engine's source
at its tag, its real files), 1,745 files are of the five languages, 48 of them have CommonJS
references (93 references), and every one is read the same from either text.

### Results (ArkTS, the CommonJS references)

Measured on macOS. JavaScript, JSX, TypeScript and TSX on ten projects (Express, lodash,
body-parser, Mocha, ESLint, Metro with its Flow files, Node's `lib/`, the TypeScript compiler's
`scripts/`, VS Code's `build/`, webpack with its test cases); ArkTS on HarmoneyOpenEye,
CoolMallArkTS and the OpenHarmony samples.

- **The hook and the references alone, real files** (as written): 46,959 texts. JavaScript 38,182
  (5,284 with CommonJS references, 11,423 references), TypeScript 630 (12, 18), TSX 584 (Flow
  files; 213 changed by the hook, 85 with references, 130 references), JSX 6, ArkTS 7,557. No
  real ArkTS file is changed by the hook: none writes a variance annotation, `export type *` or
  Flow. 0 differences in the hook's text, in the references (the kernel's scan against
  `commonJsRequireRefs` on the text the reference reads), in the first tests.
- **Damaged and scrambled** (three damaged copies and four scrambled texts of each file, one
  seed): 375,672 texts (JavaScript 307,839, ArkTS 60,456, TypeScript 5,040, TSX 2,289, JSX 48);
  0 differences.
- **Random-token texts** from the references' vocabulary (every shape of `REQUIRE_CALL`,
  `LOCAL_SPECIFIER` and `IMPORT_EQUALS`, comments, strings, templates, Flow's `{|` and `...}` in
  a specifier under a Flow path, every JavaScript space and line terminator, characters outside
  the BMP, whole statements; half all ASCII): 200,000 each for JavaScript and JSX, 150,000 each
  for TypeScript and TSX, compared alone and through every entry point; and 120,000 ArkTS texts
  from TypeScript's hook's vocabulary with ArkUI's shapes. 0 differences. A random text outside
  ASCII whose result differs outside its references (the native and the wasm parser disagreeing
  on such a character) was checked against the build before this change: the same result.
- **The hoisted call against the applied one** (the applied call asked for the references, the
  hoisted call's buffers given them as the kernel appends them): 46,904 real files and 275,499
  damaged and scrambled texts byte for byte, the same error on 48 and 100,149, re-exports read as
  written compared decoded on 7 and 24; 0 differ.
- **Extraction**, the route against `CODEGRAPH_KERNEL=0`, full objects in order: 46,959 files as
  written (48 deferred) and 375,672 damaged and scrambled texts; 0 kernel failures. The
  differences, one written file and nine damaged texts, are the build before this change's, text
  for text (a webpack test file with an em space, where the two parsers disagree; scrambled
  texts); none is in the references.
- **Every entry point** (`tryKernelExtract`; `tryKernelExtractRaw` with the parse worker's
  transport and `materializeKernelResult`; `extractFromSource`), against the reference, on the
  46,966 files of the corpora: the same, but the em-space file above; and the same with a binary
  that lists no `commonJsRequires`, which the route does not ask.
- **Graphs**: the thirteen projects (webpack's `lib/`, Node's `lib/`, the OpenHarmony samples among
  them) indexed by the build before this change and by this one: the same, kernel on and off.

- **Speed** (macOS, medians of 7, interleaved). The CommonJS pass alone inside the kernel against
  `commonJsRequireRefs`, on generated files of 0.3, 1.2 and 3.9 MB, linear in every shape: ten
  thousand distinct local requires per 0.3 MB 2.3 / 9.2 / 30.1 ms against 2.6 / 12.8 / 43.4 ms; one
  specifier repeated 0.9 / 3.7 / 12.3 against 1.6 / 6.3 / 20.7 ms; a one-line bundle of package
  requires 0.7 / 2.8 / 9.3 against 1.4 / 5.3 / 17.2 ms; the word without a call 0.5 / 2.1 / 6.8
  against 1.2 / 4.9 / 17.3 ms; a file without the word (the first test alone) 0.06 / 0.22 / 0.76
  against 0.16 / 0.62 / 2.00 ms, but for a text holding neither an `r` nor a `q`, where V8's
  search for the word's first letter is faster (0.47 against 0.07 ms at 3.9 MB). On real projects
  the pass costs Express 1.4 against 2.5 ms, lodash 9.5 against 15.1 ms, webpack (35,722 files)
  78 against 125 ms. ArkTS's hook, which changes no real ArkTS file, costs about what TypeScript's
  does (21.5 against 19.8 ms on 23 MB, the N-API crossing included; 9.5 ms inside the kernel).
  Whole-project extraction through the engine, the build before this change against this one:
  Express 96 against 97 ms, lodash 459 against 449 ms, webpack's `lib/` 2,268 against 2,213 ms,
  CoolMallArkTS 147 against 141 ms: the same within noise, as a pass of a few percent of a file's
  extraction should be.


## Objective-C++

**Not a hook.** An Objective-C++ file (`.mm`) was the last file of a routed language a TypeScript
extractor read in front of the kernel: `extractFromSource` handed it to `extractObjcpp`
(`objcpp-extractor.ts`), which splits it by its text (`splitObjcpp`, `languages/objcpp.ts`), reads
the C++ items with the C++ grammar, checks that read against the text (`checkCppPass`), splits again
with the items the grammar misread left to Objective-C when there are any, reads the file with the
kept items blanked with the Objective-C grammar (`withoutObjcppItems`), reads the message sends of
the C++ items alone with the Objective-C grammar, and merges the three results. Each read is
`extractWithGrammar(filePath, text, language)`: the language's hook (C++'s with the `.mm` path,
Objective-C's), the grammar, the walker, through the kernel where the language routes. The kernel
now does all of it.

**A document of kind `objcpp` in an `objc` file**, by the layer's own rules
(`docs/design/kernel-documents.md`): the file's text is split by its own scanner, parts of two
languages are read with those languages' walkers, and their results are merged into one file's.
The language is the file's (`objc`), the one decode stamps; a C++ node carries
`{"language":"cpp"}` in its extra JSON, which decode applies after it (the wire anticipated it), and
a reference its language in its own byte (`cpp` for the C++ read's, `objc` for the sends'), with the
file's path flag. A Delphi form is the precedent of a kind read in files of a grammar language;
unlike a form, an Objective-C++ file is not every file of its extension's language a project's
mapping can give it (a `.mm` given `cpp` is read as C++, and `extractObjcpp` runs only when the C++
grammar is loaded), so the kind is not derived from the path: the Objective-C++ branch of
`extractFromSource` names it, as the CFML branch names a `.cfs` file's `cfml`
(`tryKernelExtract(…, 'objc', 'objcpp')`), and so does the parse worker for its fast path
(`tryKernelExtractRaw`'s new optional `documentKind`). A call that names no kind is a language's,
whatever its path: the reads of a `.mm` file the reference makes one by one, on a deferral, are
`cpp` and `objc` texts, and the defer and timeout memos keep the document and its reads apart by
the kind. The document is routed with `objc` (`CODEGRAPH_KERNEL_LANGS=objc`), and read only when
the reference could read each of its parts (the C++ and the Objective-C grammars loaded,
`DOCUMENT_PART_GRAMMARS`); it is handed over as written (a named document takes no hoist, whatever
hook its language has). `cpp` and `objc` are read inside the document by the same entry a whole
file of the language is read by (`preparse::apply`, then the walker): they are not
`PART_LANGUAGES` of `doc/parts.rs`, whose part errors mode and CommonJS pass are for script parts
(neither language reads CommonJS references); the C++ and Objective-C walkers write one error, the
warning for a tree with no symbol, which the document reads as `checkCppPass` and the merge do.

**The contract.** `contractInfo().documents` lists `objcpp`; `preParse` gains nothing. That entry
is the field: an older route never asks `extractDocument` for the kind (its `documentKindOf`
knows none for a `.mm`), so its calls (`extractFileAsWritten` for each read) mean what they meant;
this route with a binary that lists no `objcpp` reads every `.mm` file as before, through
`extractObjcpp` and its reads (the tests play such a binary with the entry deleted and the kind
refused). Nothing new is written by an existing export.

**`null` is an answer.** Where `extractObjcpp` returns null (no C++ in the file, by the first test
or by the split; a block keyword inside a body; a C++ read with an error of severity `error`; a
symbol outside every item; the second split naming nothing; the second read still misreading an
item or placing a symbol outside them; nothing C++ kept) the document gives the Objective-C reading
of the whole file, which is `extractWithGrammar(filePath, source, 'objc')`, the reads before it
made all the same. The first test is `splitObjcpp`'s own pattern, read exactly on the file's
bytes, so a `.mm` with no C++ (half of the real ones) costs one scan and the Objective-C read.

**Deferrals.** A read the kernel cannot make as the reference's run makes it defers the whole
document, and the reference reads the file, its reads through the kernel one by one: a walker that
defers (`part-deferred`: a C++ read with a tree with an error and a character outside ASCII, C++
being on policy `Ascii`), a parse past the document's budget (`part-timeout`; the reference gives
each read a budget of its own, the document has one), an error a walker wrote that is not the
warning for a tree with no symbol (`part-errors`, which no walker writes), a text the kernel cannot
hold (no read can be given one: a pair is kept or blanked whole). A C++ read with an error of
severity `error` is in the reference a parse that failed (a timeout, an exception): the kernel's
walker writes none, its timeout is the deferral above.

**The split, ported.** `preparse/objcpp.rs` is `splitObjcpp` statement for statement, with
`placeholder`, `directiveEnd`, `directiveName`, `groupEnd`, `withoutObjcppItems`, and what they
read from `cpp-brace-scopes.ts` (`isBlank`, `isWordStart`, `isWordChar`, `lineCommentEnd`,
`skipBlank`, `wordEnd`, `quotedEnd`), over a unit type a byte and a UTF-16 unit both are: a text all
ASCII is split as its bytes, any other as its code units, and the outputs are the reference's unit
for unit. `doc/objcpp.rs` is `extractObjcpp` with `checkCppPass`, `lineStartsOf`,
`lastStartingBefore` and a `NestedIntervals` on signed offsets. What the port had to keep:

- **Reads past the ends.** `charCodeAt` past either end is NaN, which no class holds (`isWordStart`
  is `c >= 128` for the rest, and `NaN >= 128` is false); `charCodeAt(prevEnd - 2)` at the file's
  start is NaN too. A backslash in a literal takes the unit after it and may step past the end.
- **Frames are shared.** A bracket's frame is an object the scan's stack and every `#if` group's
  copy of it (`stack.slice()`) share: a branch that marks a frame (two values in a row: a send) marks
  it for the next branch, which can pop the same frame again and record a second span from the same
  `[`. The port keeps every frame in one arena for the whole scan, the stacks as its indexes. A group
  outlives the item it was opened in and can hand that item's frames to the next.
- **Two passes over lists are counts.** `wrappers.includes(true)` at every item and `finish`'s loop
  over every open group are a count of `true` wrappers and of the open groups the current item
  pushed (only its own scan can push a group under its index): the same answers in one step, where a
  file of thousands of unclosed `#if`s made each item read them all.
- **`OPERATOR_NAME`** on the 64 units after `operator`, decided over every reading the engine can
  take: the first four alternatives start with a unit no space is, so they match only after every
  leading space; the lazy class-run fifth holds `\s` in its class, so `^\s*` giving spaces back to it
  makes it hold for the run of its class from the slice's start followed by `(` (`operator (int x)`
  is an operator to it, `operator new[](` is not).
- **The first test** (`::`, `[\w>]\{`, the keyword list with `\w+_cast`) is a scan of ASCII word
  runs: each word alternative must be a whole run, and `\w+_cast\b` gives back from the run until
  `_cast` ends it (a run of six units or more).
- **Edits and spans** are sorted as the reference sorts them (stable by position; spans by start,
  then the longer first) and only the outermost span is kept. An edit can reach past its item's end
  (`^{ ` rewritten as `[]{` where the item ends at the `{`): the text written is then a unit longer
  than the file, and the next item's blanks start where the source's do, as the reference's do.
- **Offsets** come from lines and UTF-16 columns on the file's line starts by `\n`
  (`(lineStarts[line - 1] ?? source.length) + column`); a function's interval opens one before its
  start (`owners.add(start - 1, …)`), -1 for one that starts the file.

**Speed and size.** The split is one pass; nothing per item reads the file again (the template
parameter and `typeof` scans read to their own end, as the reference's do). A text all ASCII is
split as its bytes, with no conversion; the reads are three parses where the reference makes three
too. The numbers are under "Results" below.

**Test support**: `debugPreParseStep` answers the split's functions by their names in snake case
(`split_objcpp` with the offsets it leaves to Objective-C as its argument, and `_bytes`;
`without_objcpp_items` with the items as `start end` pairs; `placeholder`; `directive_end`,
`directive_name`; `group_end`; `operator_name`; `may_split` and `_bytes`), `check_cpp_pass` given a
C++ result (its nodes' kinds, lines and columns, and its errors' severities), `line_of`
(`lineStartsOf` and `lastStartingBefore`) and `split_objcpp_time`; `debugDocument('objcppRuns')`
gives the texts of every read the document makes, in order. `__tests__/objcpp-reference.ts` loads
`objcpp.ts` and `objcpp-extractor.ts` as they are with one line appended to each that exports their
module-local functions, and reads the first test out of the module's text. The merge alone is
compared by handing the reference's `extractObjcpp` the kernel's own reads.

**Not here**: the C++ macro-method pass (`appendCppMacroMethods`) is made by `extractFromSource`
for a file of language `cpp` only; no `.mm` file gets it, from either reader.

### Results (Objective-C++)

Measured on macOS, on the Objective-C++ files of eight projects: React Native (`React`,
`Libraries`, `ReactCommon`, `ReactApple`), realm-swift, Texture, WebKit's `WebCore/platform`,
Firestore of firebase-ios-sdk, gecko's `widget/cocoa`, electron's `shell` and opencv's `modules`:
1,178 `.mm` files, 607 of which the split finds C++ in.

- **The split and its texts, real files** (as written): 0 differences in the split (every field:
  the C++ text, the sends' text, the items, the spans), in the Objective-C text, in each function
  alone at the places each file asks it about (81,338 checks), on bytes against units, and in the
  texts of every read the document makes, in order (2,235 reads), against the reads
  `extractObjcpp` makes. The reference's exits reached by real files: no C++ (571), merged with sends
  (432) and without (159), merged after a second split (9, WebKit's and gecko's), nothing C++ kept
  (7).
- **Damaged and scrambled** (three damaged copies and four scrambled texts of each file, two seeds):
  18,848 texts, 0 differences in any of the above or in the result; the second split naming nothing
  (35) and a second read that still misreads an item (1) reached as well.
- **Random-token texts** from the split's vocabulary (whole shapes of every branch, the reference's
  reads at the ends, characters outside the BMP and JavaScript's spaces, a third of them sparse so
  that one shape is a text's only C++; two seeds): 200,000 texts, 0 differences in 5,099,803 checks
  of the split and its functions; 20,000 of them read whole, 0 differences in the reads, the merge
  alone and the result (161 deferred, each a C++ read with a tree with an error and a character
  outside ASCII, and 2 parses past the sweep's budget of 3 seconds; the fallback of each read as the
  reference reads it).
- **Extraction**, the route against `CODEGRAPH_KERNEL=0`, full objects in order: the eight projects'
  2,378 Objective-C files (`.m`, `.mm`, `.h`): 0 differences; of the 1,178 `.mm` files the kernel
  read 1,172 whole and deferred 6 (`part-deferred`: a C++ read with a tree with an error and a
  character outside ASCII), whose fallback is the reference's too. Damaged and scrambled (three
  damaged copies and four scrambled texts of each file, two seeds): 30,974 Objective-C texts, 18,848
  of them `.mm`, 0 differences (250 documents deferred, the same class); the parse worker's fast path
  and its transport against the reference on the fixtures and the test shapes.
- **The merge alone**, the reference's `extractObjcpp` given the kernel's own reads, on every text
  above: 0 differences; and given C++ results no walker gives (a function from where a send starts,
  a misread item read twice, a symbol outside every item), in the tests.
- **Graphs**: WebKit's `WebCore/platform`, Texture and React Native indexed whole, the regression
  gate's two projects that hold a `.mm` file (a Fabric view and a TurboModule) and the test fixtures:
  the same as the base build's, kernel on and off.
- **Planted faults** (one at a time, in a separate build of the port, each against 20,000 random
  texts, the 1,178 real files and 2,000 random texts read whole): a class one unit short (`$` no word
  start: 10 splits of the random texts), a run that no longer gives back (`^\s*` keeping its spaces
  from `OPERATOR_NAME`'s last alternative: 223 splits, 26 results), an anchor dropped (`_cast`
  anywhere in a word run: 2 first tests), a resume point off by one (a block comment in `skipBlank`
  resuming one unit early: 764 splits, 14 results), the first test narrower (`>{` left out: 473
  splits), a limit off by one (a raw string's delimiter of 16 units refused: 92 splits, 4 results),
  the spans' tie broken the other way (412 splits, 4 results), the bracket frames copied at an
  `#if` instead of shared (292 splits; one WebKit file, `MediaDeviceRoute.mm`, whose result
  differs), a symbol ending at its item's end counted as misread (95 real files read again, 190
  results), the C++ language not carried on a C++ reference (1,140 results of 570 real files), and a
  function's interval opened at its start instead of one unit before it, refused by the test that
  gives both merges a function starting where a send does (no real or random text reaches it through
  the C++ walker). In a first round seven of them (the `$`, the give-back, the narrower first test,
  the 16-unit delimiter, the spans' tie, the copied frames, the interval) passed every real and
  random text; the vocabulary then took their shapes (a `$` word, `operator (`, sparse texts whose
  one C++ shape is a lone `>{`, delimiters of 15, 16 and 17 units, brackets closed in two branches of
  an `#if`, which also showed that two spans can start at one `[`: a frame popped in each branch),
  and the resume point, refused by 2 random texts of the first round and none of the second, took a
  comment between a keyword and what the scan reads after it.
- **Speed** (macOS, medians of seven interleaved rounds, this build against the base build, whose
  route read a `.mm` file with `extractObjcpp` and its reads through the kernel). The split alone,
  the kernel's against `splitObjcpp`: React Native's 257 `.mm` files 5.9 against 85.4 ms,
  realm-swift's 50 3.2 against 41.8 ms, Texture's 264 6.7 against 33.6 ms; generated files of 0.3,
  1.2 and 3.9 MB, linear in every shape: no C++ (the first test) 0.5 / 2.0 / 6.2 against 1.1 / 4.2 /
  13.6 ms, thousands of small C++ functions with a send each 3.2 / 11.9 / 39.0 against 18.4 / 89.9 /
  309.4 ms, one C++ function of megabytes 2.3 / 8.8 / 29.4 against 18.0 / 71.5 / 277.1 ms, thousands
  of `#if` groups around items 2.2 / 8.6 / 29.1 against 20.1 / 134.0 / 475.1 ms, an `@implementation`
  of thousands of methods beside one C++ function 0.5 / 2.1 / 6.3 against 31.7 / 136.6 / 461.9 ms.
  The whole file through the engine: the `.mm` files of React Native 614 against 733 ms, realm-swift
  384 against 403 ms, Texture 525 against 564 ms; the generated files at 3.9 MB 1.12 against 1.61 s
  (`#if` groups), 1.37 against 1.83 s (functions with sends), 1.18 against 1.65 s (one function), 2.64
  against 3.15 s (methods), 0.65 against 0.66 s (no C++), each linear. Whole-repository extraction
  (`.m`, `.mm` and `.h`): React Native 1,203 against 1,326 ms, Texture 737 against 759 ms,
  realm-swift 1,291 against 1,226 ms, where its `.mm` files took 384 against 403 ms and the rest,
  read the same way by both builds, 907 against 823 ms (other jobs ran on the machine beside the
  measurement).

## The methods a C++ file's own macros define

**The reference.** `appendCppMacroMethods(result, filePath, source, preParse)`
(`src/extraction/languages/cpp-macro-methods.ts`; its header says why: protobuf's descriptor
accessors exist only as macro expansions). `extractFromSource` runs it after a C++ file's
extraction, whichever extractor made the result, on the source as written: when
`mayDefineCppMacroMethods` passes, it reads the file's function-like `#define`s and `#undef`s past
comments and literals (`cppCodeScan`, `cppMacroDirectives`), keeps the macros whose body (its `##`
pasted) defines a method at its top level (`cppDefinitionHeads`), takes the brace scopes of the
text C++'s hook writes (`scanCppBraceScopes(preParse(source))`), and for each invocation at
namespace scope (`cppMacroInvocations`) of the macro in effect there (`liveMacro`) expands it
(`expandCppMacro`) and pushes a method node per definition that is no constructor or destructor,
with a `contains` edge from the file and one from the first node of the result named as the
receiver is written that can hold a method. It is no hook: `TreeSitterExtractor` never calls it, and
`extractObjcpp` reads an Objective-C++ file's C++ through `extractWithGrammar`, so the pass never runs
on that part.

**The port.** `codegraph-kernel/src/preparse/cpp_macro_methods.rs`, each function a port of the one
of its name, on UTF-16 code units. `extract_file_as_written` runs it after the walk, inside the same
guards, when its caller asks (a seventh argument, `mintCppMacroMethods`): the macros, the
invocations and the expansions are read from the text as written, the scopes from the text the
hook wrote, which the kernel already holds. The rows go after the walker's, in the reference's
order: a node row per method (every field the reference writes; the decoder sets `filePath`,
`language` and `updatedAt` as for any node), then per method its edge from the file node's row and
from its owner's row. Ids are the reference's: `generateNodeId(filePath, 'method', name, line)`,
then `:column`, then `:column:k`, against every id of the walker's and of the methods minted before.

- **The first test**, `METHOD_MACRO_CANDIDATE` with `g` and `m`, is exact on the bytes: it reads ASCII
  but for `^`, which holds after `\n`, `\r`, U+2028 and U+2029 (E2 80 A8 and E2 80 A9 on the bytes),
  and `[^)\n]` and `[^\n]`, which take any unit, so a character outside ASCII is as many bytes as
  units to it. Its runs are each followed by a unit outside their class, so none gives back; each
  iteration of the group takes one line that ends in `\` or `\` CR, all of them, then the rest of the
  next line. A candidate starts at the run of blanks before a `#` whose start is where `^` holds and
  not before the last match's end. The text is converted to units only when it passes.
- **`liveMacro` and the owner** were a pass over every macro, every `#undef` and every node per
  invocation. The port answers both from an index built once: per name, the positions of its
  defining macros and of its `#undef`s (both rise with the directives), and the first node of each
  name that can own a method. A unit test holds the index to the reference's pass at every offset of
  a text with redefinitions and `#undef`s of two names.
- **The scopes** are the walker's port of `scanCppBraceScopes` (`ccpp/brace_scopes.rs`, on bytes),
  which now also keeps every namespace's `{` (`namespaceBraces`) and the named ones' intervals; the
  pass moves their offsets to units (an increasing map that keeps every comparison the intervals
  make) and builds `atNamespaceScope`'s intervals from the closes, as the reference does lazily.
  `positionOf` reads the line starts of the text the hook wrote at offsets of the text as written:
  where a dialect's blank of a line feed changes the length (CUDA's `__launch_bounds__`, a Metal
  attribute), the reference's positions are read on the shifted lines, and so are the port's.
- **The patterns**: the `operator` pattern of `qualifiedCallableAt` is tried alternative by alternative
  at the unit after its spaces; the third, `[^\s\w(]+`, gives nothing back (a shorter run leaves a unit
  of its class next, which is neither a space nor `(`), and takes a `[` the second cannot (`[]=`).
  `cppTypeText`'s third replace, `[A-Z][A-Z0-9]*_[A-Z0-9_]*(?:\s*\([^()]*\))?\s+`, can end its name only
  where the run of `[A-Z0-9_]` ends, and when the group matches and no space follows it the engine
  drops the group and asks `\s+` after the name (`FOO_BAR (x)y int` loses `FOO_BAR `). `\s*##\s*` starts
  at the first space of the run before a `##`, never before the last match's end. A block comment is
  `/*` to the first `*/` after it; one without starts no match, and then none after it can.
  `expandCppMacro`'s `Map` keeps the last of two parameters of one name.
- **The debug steps** (`debugPreParseStep`): `may_define_cpp_macro_methods` (and `_bytes`),
  `cpp_code_scan`, `cpp_macro_directives`, `cpp_macro_invocations`, `expand_cpp_macro`,
  `cpp_definition_heads`, `qualified_callable_at`, `body_open_after`, `cpp_type_text`,
  `compose_qualified_name`, `matching`, `quoted_end`, `without_comments`, `without_line_comment`,
  `skip_blank_and_comments`, and `cpp_macro_methods`: `cppMacroMethods` itself on the nodes the
  caller gives, without its caller's first test (an early version applied the test there and
  differed from the function on the texts that fail it); `debugPreParseStepTime('cpp_macro_methods')`
  times the pass alone. `__tests__/cpp-macro-methods-reference.ts` loads the module as it is with one
  line appended that exports its functions.
- **No half of a pair**: every text the pass stores is a slice whose ends stand at an ASCII unit (a
  `,`, a paren, a brace, a word's start, the end of a run of spaces) or a whole run of units outside
  the `operator` class, which holds both halves of a pair; a unit test puts a pair in every place of
  the macros and their arguments. A conversion that failed would defer the file.

**The contract and the route.** `contractInfo().cppMacroMethods` lists `cpp`; the loader takes it only
when the binary also applies C++'s hook. `extractFromSource` asks for them through
`extractWithGrammar` for a whole C++ file (`tryKernelExtract`'s fifth argument), and runs the
TypeScript pass on any result the kernel did not mint into (`kernelMintedCppMacroMethods`, a set of
results beside them, so the result's shape is the reference's): a deferred file, a timed-out one,
a binary that lists none, the kill switch. The parse worker's fast path keeps a C++ file whatever
`mayDefineCppMacroMethods` says when the binary mints them, and `tryKernelExtractRaw` asks for them.
An Objective-C++ file's C++ part is never asked, as the reference never runs the pass on it. An older
route calls `extractFileAsWritten` with six arguments and runs the pass itself; an older binary
ignores a seventh argument; a test plays each.

### Results (the C++ macro-method pass)

Measured on macOS, on nine projects: protobuf, abseil, Godot's `core` (its `GDCLASS` is declared in
class bodies and mints nothing), gRPC's `src/core`, V8's `src/objects`, LLVM's ADT and Support with
Clang's AST headers, Boost.Optional, Boost.Variant2 and {fmt}.

- **The pass alone, real files** (as written): 4,649 C++ files, 119 pass the first test, 15 mint (859
  methods: protobuf 257, LLVM 491, V8 98, {fmt} 13); 0 differences in the pass (`cppMacroMethods` on
  the nodes of the walker's result) and in its first test on the bytes and on the units. The applied
  call asked for them is the hoisted call's buffers with the reference's methods appended, byte for
  byte, on 4,610 files, the same deferral on the other 39.
- **Damaged and scrambled** (three damaged copies and four scrambled texts of each file, two seeds):
  57,532 texts, 951 pass the first test, 115 mint (6,254 methods); 0 differences; the asked call
  equals the hoisted call with the reference's methods on 45,282 texts, the same deferral on 12,250.
- **Random-token texts** from the pass's vocabulary (every shape the brief names and each pattern's
  whole shape: continuations with CR and a lone CR, U+2028 before a `#define`, the attribute macro
  whose group no space follows, `operator` in each of its forms, raw strings with delimiters of 16
  and 17 units, a pair outside the BMP in an argument, a CUDA or Metal text whose hook changes the
  length, redefinitions and `#undef`s, invocations in every scope; under C++, CUDA, Metal, header and
  `.mm` paths): two seeds of 60,000, 71,399 of them all ASCII; 21,197 mint (41,146 methods); 0
  differences in every function alone (`qualifiedCallableAt` and `bodyOpenAfter` also at every offset of the bodies and expansions of one text in twenty); 30,000
  of them through `extractFromSource` against `CODEGRAPH_KERNEL=0`, 0 differences (17,991 minted by
  the kernel, the rest deferred or minting nothing).
- **Extraction**, the route (asking) against `CODEGRAPH_KERNEL=0`, full objects in order: 4,649 files
  as written (39 deferred, trees with an error and a character outside ASCII) and 28,764 damaged and
  scrambled texts (6,126 deferred, the texts the hoisted call defers too): 0 differences, 0 kernel
  failures.
- **Every entry point** (`extractFromSource`; `tryKernelExtract` asked, the caller's pass where the
  kernel did not mint; the parse worker's choice of path, with its transport and
  `materializeKernelResult`), against the reference, on protobuf's 1,226 C++ files, with the contract's
  field and with a binary that lists none and takes no seventh argument: 0 differences, and each of
  the 257 methods in its file's result once through every entry point (the 7 deferred files minted by
  the TypeScript pass once).
- **The regression gate's projects**: none holds a C++ file the first test passes (its generated
  C++, CUDA and Metal projects and the engine's own source at its tag; its real files hold no C++).
- **Graphs**: protobuf, gRPC's `src/core`, abseil, the LLVM and Clang headers above and V8's
  `src/objects`, indexed whole (through the parse worker, whose fast path now keeps the files that
  mint) by the build before this change and by this one: the same, kernel on and off.
- **Planted faults** (in a copy of the port behind an environment variable, never in it), each
  against the real files, 6,000 random texts and the parity tests: a class one unit short (`_` no
  longer a word's start) refused by 18 random texts; `cppTypeText`'s group that no longer gives
  back, 139; `^` no longer after U+2028 and U+2029, 5; the scan resuming one unit past a line
  comment's end, 114; the first test narrowed to the group's first line, 117 real files and 2,281
  random texts; a raw string's delimiter limit of 15, 2; the first of two parameters of one name
  winning, 295; positions read on the text as written, 29; U+FEFF no longer a space, 41; `##`
  pasting without the spaces before it, 101. The real files refused only the narrower first test,
  and the parity tests three of the ten; a shape for each of the other seven went into the tests,
  which then refused all ten.
- **Speed** (macOS, medians of 7 interleaved rounds, under a strict window). The pass alone, the
  kernel's (the first test, the conversion to units, the scan and the minting; the text C++'s hook
  wrote given, as the kernel holds it) against `appendCppMacroMethods` given the same text, on every
  C++ file: protobuf 20.2 against 56.2 ms (1,243 files; 135.8 ms with the TypeScript pass's own call
  of the hook, which is what it cost after the kernel until now), V8's `src/objects` 5.3 against
  16.9 ms (29.6), abseil 6.3 against 18.4 ms (13.2: no macro of abseil defines a method, so the
  hook is never called there, and the two TypeScript figures differ by their order in the round). Generated files of 0.3, 1.2 and 3.9 MB grow
  with the size in every shape: one macro invoked at namespace scope 22.4 / 92.0 / 291.1 against
  34.5 / 144.3 / 460.8 ms; a macro per invocation 11.5 / 45.8 / 147.4 against 57.5 / 749.6 / 7,558.6
  ms (the reference's `liveMacro` is a pass over every macro per invocation); a macro of a hundred
  definitions per invocation 14.7 / 58.8 / 192.2 against 22.2 / 89.4 / 295.7 ms; each invocation in
  a namespace of its own 25.4 / 103.0 / 336.0 against 34.8 / 148.7 / 481.5 ms; ten invocations inside
  ten thousand nested namespaces 5.1 against 7.1 ms. A header with no `#define` (the first test
  alone) is the one shape where the port is slower: 0.008 / 0.032 / 0.104 against 0.006 / 0.022 /
  0.076 ms, V8's search for `define` against a scan of 64-byte blocks. Whole-repository extraction
  of the C++ files through the engine, the build before this change against this one: protobuf
  4,206 against 4,112 ms, V8's `src/objects` 1,494 against 1,479 ms, abseil 2,207 against 2,204 ms,
  the same nodes; within a few percent, as a pass that runs on few files should be.

## A recipe for one more language's hook

1. **Read the reference whole**: the hook and every function it calls, and every place
   `tree-sitter.ts` reads what the hook leaves (`this.source`, `sourceAsWritten`,
   `signatureSource`, `importSource`, `readAsWritten`). List what each pattern does on a text that
   is not what it expects: `\s` is JavaScript's (U+00A0, U+FEFF, U+2028, U+2029 in, U+0085 out),
   `\w` and `\b` are ASCII, `^` under `m` holds after `\n`, `\r`, U+2028 and U+2029, `[^\n]` runs
   over the other three, `.replace` with `g` never rescans what it wrote, a sticky pattern matches
   at `lastIndex` only, `/\s/.test(source[i])` reads one unit, `slice(0, n)` can cut a pair, the
   `i` flag without `u` matches an ASCII letter in its two ASCII cases and nothing else (no unit
   from U+0080 up matches one; U+017F and U+212A would only with `u`); `toLowerCase()` /
   `toUpperCase()` are another matter (U+212A lowercases to `k`, U+0130 to `i` + U+0307): compute
   such a table in Node, never from memory.
2. **Port each function** to `codegraph-kernel/src/preparse/<language>.rs`, on `&[u16]` with
   `crate::jstext`, under its own name in snake case. For each pattern write down, at the port, why
   the hand-written match is the engine's: which runs are greedy and stop at a unit outside their
   class (so backtracking gives nothing back), which alternatives can match at one place, where a
   failed start is retried, what the replacement writes. A chain of `replace` calls can run in place
   on one buffer when no pass reads behind a match what the same pass wrote; say why for each.
3. **Write the cheap test** on the bytes: the hook's own first test, or a wider one, never narrower,
   with the reason. A hint that reads only ASCII and `\s` can be written once for units and bytes
   (`preparse::Seq`).
4. **Wire it**: a match arm in `preparse::apply` and `may_change`, the language in `PRE_PARSE`, its
   walker in `extract_file_as_written` (`lib.rs`) and, for a part language, in `parts.rs`; the named
   functions in `debug_step`. If anything is read as written, give the walker the text as written
   (`Prepared`) and read it at the node's UTF-16 offsets (`crate::written`), or by row and column
   where the hook keeps rows; where EVERY text is read as written and the hook keeps every byte
   offset (JavaScript's), the walker's source is the text as written and only the parse is given
   the hook's text (`preparse::reads_as_written`, `tsjs::extract_as_written`). If the hook changes
   the length, the route passes the budget's base and the kernel scales it by the text the hook
   wrote (for a route that passes none, `rewritten_budget` moves the budget it passed), and the
   route's timeout result reads the budget back (`ranPast`). `apply`'s `re_exports_as_written` is
   TypeScript's alone, and ArkTS's, which is TypeScript's hook under another id: a new arm must
   not reach it (it tested `language != "csharp"` before PHP, Swift, VB.NET and COBOL, which ran
   TypeScript's test on their texts for nothing). A pass the reference makes after the walk (the
   CommonJS references) is appended to the walker's rows inside the same guards, read from the
   same text the reference reads it from, and the route and the transport stop reading it only
   for a binary whose contract says it writes it.
5. **Prove it**: Rust tests for each class, anchor and quantifier edge and the empty text; a section
   of `__tests__/kernel-preparse-parity.test.ts` with fixtures and one inline text per shape, each
   compared hook for hook and result for result in every line-end variant; `kernel-parity.mjs
   --hooks` as written, damaged and scrambled on real projects with hundreds of files the hook
   changes; random-token texts from the hook's vocabulary; the extraction sweep and the graphs.
6. **Traps met**: a test expectation written from a reading of the reference was wrong three times
   in this port where the port was right (a `VARIANCE_HINT` that fails on `<in /* c */`; a list's
   comment that leaves `in` as the parameter's name); take expectations from the TypeScript function
   itself. A planted fault in one pattern (a class missing `,`) was missed by every real project and
   found by random texts only once their vocabulary held the pattern's whole shape (`, ?`): put each
   pattern's shapes in the vocabulary, not only its tokens. Texts with a character outside ASCII
   mostly defer under policy `Ascii`; keep half of the random texts all ASCII so the extraction is
   compared too. A TSX text of a few dozen units can keep the parser busy past any budget (both
   parsers; a grammar's, not a hook's), so give random sweeps a short parse budget. A test that
   spies on `extractFile` alone to see that the kernel read a file counts nothing once the kernel
   applies the language's hook (the route calls `extractFileAsWritten`): spy on both
   (`kernel-cobol-parity.test.ts`, `kernel-ill-formed-text.test.ts`). A private function of a
   language's module (`phpCodeOnly`, `terminateSqlIncludes`, `COMPOSITION_HEAD`) is compared by
   reading it out of the module's source and compiling it alone (`privateOf` in the parity test),
   never by a copy, and never by exporting it from the module.
7. **Traps met in Kotlin's port**: `apply`'s shared tail computed TypeScript's re-export verdict for
   every language but C# (until the tail was narrowed to TypeScript's own ids, step 4), so a
   language that reads nothing as written returned from its own arm before it (Kotlin's does), or
   paid a scan with TypeScript's function for a flag its walker never reads. A function's first test is part of it: the pattern alone matches `is X\tif\tb`, the
   function does not (no ` if`), so a table taken from the pattern alone is not the function's;
   take the expectations from the function, and the pattern's own table only where its test holds.
   A rewrite with no exported function (`WHEN_GUARD`, `NULLABLE_RECEIVER_FN`) is compared alone
   through a copy of its pattern in the test, and a test holds the copy to the reference's source
   text and the copies' composition to the reference function. The parity test file loads the
   grammars of the languages it names in `beforeAll`: add yours.
8. **Found with Pascal's hook.** A reference that exports only its hook can still be compared
   function by function: read its file as it is, transpiled whole with an export of each function
   appended, in the tests and the sweeps; never change the file. A hook of many functions takes a
   `debug_step` of its own, called from `preparse::debug_step` before the base's names. Tests that
   count a language's walker calls on `extractFile` alone miss the as-written entry once the
   language joins the list: wrap `extractFileAsWritten` as well, the assertion unchanged. An edit
   can write the units that were there (a blank over spaces): give "the text as it is" then, as
   `apply` asserts a changed text. A language whose signatures read the text as written gets it
   as the hoisted call's fifth argument when a sweep compares the hoisted call with the applied
   one. Where the reference answers a question with a pass over every range, an index can answer
   it in a binary search and give the same answer; prove it against the pass. Plant faults in a
   separate build of the port (behind an environment variable, loaded with
   `CODEGRAPH_KERNEL_PATH`) and see each found by the random texts and by the tests; put the
   shapes of the ones missed into both.
9. **A hook that is a large share of its language's extraction** (C's is about 30%): write the
   functions once over a unit type that a byte and a UTF-16 unit both are, and rewrite a text that
   is all ASCII as its bytes (no conversion; prove the two paths equal on every text). Correct the
   recipe's "on `&[u16]`" for such a hook. Run a chain of passes on one buffer, and decide per
   pass: where the reference scans its input and writes into a copy, find every match first and
   write afterwards (a pass that reads back over a line, as `blankCParameterizedAnnotationMacros`
   does, reads the unwritten text then); where it edits an array of lines in order and reads a line
   it edited, edit in the same order. Time each pass alone against its TypeScript function
   (`debugPreParseStepTime`) as well as the whole hook.
10. **A hook with no first test of its own** (C's): the cheap test is the union of what its passes
   need in the text they are given, which no pass writes where there was none. Say per pass why.
11. **The reference's module-local functions** are compared too: the tests load the language file
   transpiled as it is with one line appended that exports them (`__tests__/c-preparse-reference.ts`),
   never a copy of the functions and never a change to the language file.
12. **Prove the random vocabulary with planted faults.** For C, two planted faults (a `//` strip
   that ignored a lone `\r`, an opener slice ten units longer) passed 4,000 random texts made of
   tokens; with each pattern's whole shapes at their edge lengths added (a type name of 145 to 162
   units, a lone macro under a line ending in a comment with U+2028), both were found in the next
   4,000.
13. **A hook that changes the text's length**: the parse budget is the reference's only if it is
   scaled from the text the hook wrote; the route passes the base (`parseBudgetBaseMs`) and reads
   the budget back from a `timeout:`.
14. **Found with JavaScript's hook.** JavaScript's
   port added two more wrong expectations from a reading (`..yield`, a no-break space before a
   `<`). A hook whose internal functions the module does not export is compared function by
   function by transpiling the module as it is and handing its functions out from its own scope
   (the parity test's `jsxReferenceInternals`), not by changing the module. Random texts of tokens
   alone mostly stop a tokenizer's reading early; generate half of them from the constructs'
   grammar (balanced elements, strings, templates, comments) and drop a few tokens in. The defer
   memo remembers the last file deferred across tests: a pin of the older contract's deferral needs
   a path of its own.
15. **A run that gives back** (C++'s export, pointer and leading runs): read the run greedily, then
   try the continuation after it and, failing that, after each shorter run, in the engine's order;
   write down which choices inside an iteration could lead elsewhere and why they cannot. A
   lookahead with alternatives (the leading run's) is decided by existence over every reading the
   engine can take, which is a small search, not one greedy parse: list the readings at the port.
16. **State the reference keeps between calls** (`maskCppCode`'s memo): carry it as a value that
   travels with the text, port where each call may hit it and where it must miss, and test each
   function alone with the state the composition hands it, and with a state that differs from a
   fresh one (the tests can set the reference's own through the appended line). A hit across two
   files is the reference's order dependence and is not reproduced.
17. **"Every rewrite keeps the length" is a claim about the composition, not the passes**: C++'s
   passes each keep it, and the composition does not (a dialect's blank of a line feed shifts the
   lines a later pass pairs by index). Check the composition's output length on random texts per
   path, and search for a text whose output is not well-formed UTF-16 by the route the length
   change opens before deciding there is none.
18. **A path read by the hook** is the reference's string operation on it: compute in Node what
   `toLowerCase()` does to every code point before comparing as ASCII.
19. **Tests that watch the kernel's entry points**: once a language is listed, its files reach
   `extractFileAsWritten`, not `extractFile`. A test that spies on `extractFile` alone to count the
   kernel's calls for that language (`kernel-objc-parity.test.ts` did, twice) sees none: search the
   suite for such spies (`grep -rn "extractFile = " __tests__`) and count both entry points, the
   asserted calls unchanged. A language read in parts by another extractor (Objective-C in a `.mm`)
   changes entry point part by part.
20. **A binary serves an older route too**: anything new an export writes is written on the
   caller's request (an argument an older route never passes), never by default. The CommonJS
   rows were first written whenever `extractFileAsWritten` ran, and an older route, which appends
   the same references itself, would have stored each twice (the buffer layout did not change, so
   nothing refused the pair); a test that played an older binary by deleting the contract's field
   alone showed the same doubling.
21. **A reader that is no hook** (Objective-C++'s `extractObjcpp`): port it on the document layer,
   a kind in the file's language. Where the kind is not every file of a language its extension can
   give, the caller names it (`tryKernelExtract`'s `documentKind`, the parse worker's too), and a
   call that names none stays a language's, so the reader's own reads, made one by one on a
   deferral, are never taken for the document; the memos key on the kind. A named document is read
   as written: no hoist, whatever hook its language has. Each of the reference's reads (`run`) is
   the kernel's entry for that language (the hook, then the walker), under the document's guards; a
   read that would defer or time out defers the document. Test the merge alone by giving both the
   reference's reader and the kernel's the same reads' results (`debugObjcppReads`): a reader's exit
   that no walker's result reaches is reached that way.
22. **Objects the reference shares**: a JavaScript array copied with `slice()` holds the same
   objects (Objective-C++'s bracket frames, kept by each `#if` group), and a change made through one
   copy is seen through the other; port them as indexes into one arena, never as copies, and plant
   the copy as a fault to see the vocabulary reach it (brackets closed in two branches of an `#if`).
23. **A pass the reference runs for one caller only** (the C++ macro-method pass: `extractFromSource`
   runs it on a whole C++ file, never on an Objective-C++ file's C++ part, which reaches the same
   entry with the same language) is asked for by that caller, not decided by the language in the
   route: an argument of the entry the caller reaches (`tryKernelExtract`'s fifth), and the answer
   kept beside the result (a set of results), so the result's shape stays the reference's and a
   test comparing full objects sees no new field.
24. **A debug step of a function whose caller holds its first test** (`cppMacroMethods`, whose
   caller `appendCppMacroMethods` tests `mayDefineCppMacroMethods` first) is the function alone: an
   early version applied the test inside the step, and the random texts that fail the test but on
   which the function still mints showed it differing from the function it names.
