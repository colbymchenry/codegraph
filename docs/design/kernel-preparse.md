# Pre-parse hooks in the native kernel

The native kernel (`codegraph-kernel/`) reads a file by walking the tree its grammar builds. Some
grammars cannot parse what real code writes, and for those the TypeScript extractor rewrites the
file's text just before the grammar parses it: a language's **pre-parse hook**
(`LanguageExtractor.preParse`, `src/extraction/tree-sitter-types.ts`). This page is about the
layer that applies those hooks in the kernel itself, which C#, TypeScript and TSX are the first
languages to use.

The rule is the kernel's rule: the TypeScript hook is the reference. The kernel's hook writes the
same text, unit for unit, and the extraction that follows is the reference's, object for object in
emission order, quirks included. The TypeScript hooks stay, as the reference and the fallback.

## What a hook is

`preParse(source, filePath)` returns the text the grammar parses. Every hook the kernel applies so
far keeps the text's length in UTF-16 code units: it replaces a construct the grammar lacks with
spaces (`#if` lines in C#, `type` in TypeScript's `export type *`, `in` and `out` in a type
parameter list, Flow's own syntax). `TreeSitterExtractor.extract` applies it and then reads
everything from the text it wrote, with three exceptions, each a flag of the extractor:

| Flag | Language | What is read from the text as written |
|---|---|---|
| `signatureAsWritten` | Pascal | every signature |
| `reExportAsWritten(source)` | TypeScript | a re-export's import node (`importSource`): its statement and its module name, when the hook changed the text and blanks an `export type *` in the text as written |
| `readAsWritten` + `standInStored(arena)` | JavaScript | every text: the grammar gets the rewritten text, the walker reads the file's own |

A few hooks change the text's length (VB.NET appends a final newline; COBOL shifts free-format
lines); nothing is read as written for them.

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
at all; TypeScript's blank ASCII units and JavaScript's spaces, all in the BMP. A Rust test pins it
on a pair beside every construct each hook rewrites.

## The entry and the contract

`contractInfo().preParse` lists the language ids whose hook the binary applies: `csharp`,
`typescript`, `tsx` (`tsx` is TypeScript's extractor, and its hook TypeScript's). For such a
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

- **Pascal's `signatureAsWritten`**: today the route passes the text as written as `extractFile`'s
  fifth argument. When Pascal's hook is in the kernel, `extractFileAsWritten` has both texts and
  hands the walker the text as written itself; Pascal keeps reading by row and column (its hook
  keeps rows).
- **JavaScript's `readAsWritten`**: the walker parses the rewritten text and reads every text from
  the source as written, at the same byte offsets (a stand-in replaces an ASCII word with an ASCII
  word of its length); `standInStored` and its hand-off to the wasm extractor end.
- **A hook that changes the text's length** (VB.NET, COBOL): nothing is read as written. The parse
  budget the route passes is computed from the text as written; for these the kernel must use the
  rewritten length, as the route does when it hoists.

## Documents' parts

A document has no hoist: its parts get their language's hook inside the kernel
(`doc/parts.rs`). A part in `typescript`, `tsx` or `csharp` is read from the text its hook writes,
with the DOCUMENT's path (the reference reads a part with `new TreeSitterExtractor(documentPath,
text, language)`, so `blankFlowSyntax` sees the document's path), its re-exports read as written
as above, and its CommonJS references read from the text the hook wrote, as `TreeSitterExtractor`
reads them. The deferral class `part-preparse` ends for those three; it stays for `javascript` and
`jsx` (`mayHoldJsx`) until JavaScript's hook is ported.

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
   where the hook keeps rows. If the hook changes the length, compute the parse budget from the
   rewritten text.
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
   parsers; a grammar's, not a hook's), so give random sweeps a short parse budget.
7. **Traps met in Kotlin's port**: `apply`'s shared tail computes TypeScript's re-export verdict for
   every language but C#, so a language that reads nothing as written returns from its own arm
   before it (Kotlin's does), or pays a scan with TypeScript's function for a flag its walker never
   reads. A function's first test is part of it: the pattern alone matches `is X\tif\tb`, the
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
