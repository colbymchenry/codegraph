# The native kernel reads a tree with errors itself

**Status:** the mechanism is in every walker; Python, Java, Go, C, Objective-C, Pascal, Solidity, Nix, COBOL, Erlang, CFScript and CFQuery use it for
every file (policy `All`; Python, Java, Go, C, Objective-C and Pascal parse
every file once, as UTF-16 only: "Which parse comes first" below) and C++, Rust, TypeScript, TSX, JavaScript, JSX, ArkTS, PHP, C#, Ruby, Swift, Kotlin, Scala, Dart, R, Lua, Luau, VB.NET and Terraform for every all-ASCII file (policy `Ascii`);
no language id is on policy `Defer` any more ("What still defers", below, says what does). This document is the design, the evidence, and the recipe for
moving a language added later over.

## Why

Every walker of `codegraph-kernel` used to return `defer:` for a file whose parse
tree had an error, and the TypeScript reference (`src/extraction/tree-sitter.ts`,
parsing with the wasm grammar) extracted the file instead. The reason
(migration plan §0a "Traps", §4b): tree-sitter's error recovery weighs what it
skips in bytes, web-tree-sitter hands the grammar UTF-16 while the kernel parsed
UTF-8, and the two encodings build different trees for some broken files.

The fallback costs a deferring file two parses, keeps the TypeScript walkers
alive, and was why one language was not routed by default. A native parse of
the same text **as UTF-16** builds the reference's own tree, so the kernel can
read it.

## The mechanism (`codegraph-kernel/src/tree.rs`)

Every walker gets its tree from one entry, `tree::parse(parser, source,
language)` (a second entry, `tree::parse_stopping_in_error`, served the two
walkers whose parse stopped early on `Defer`, Objective-C's and COBOL's, until
both moved to `All`; it is gone). It parses UTF-8 through `parse_budget`
exactly as before (a language on `All` whose first parse is UTF-16 only makes
no UTF-8 parse at all: see "Which parse comes first" below). Then, by the
language's policy:

- `Defer`: a tree with an error returns the walker's own `defer:` error, the
  same bytes as before (`tree::DEFER_ERRORS`).
- `Ascii`: an all-ASCII text with an error is parsed again as UTF-16 and that
  tree is handed back; a text with any character outside ASCII defers as under
  `Defer`.
- `All`: a text with an error is parsed again as UTF-16 and that tree is handed
  back.

Under `Ascii`, and under `All` with UTF-8 first, the UTF-8 parse only has to say whether the tree is
clean, so it stops as soon as it is sure to hold an error
(`parse_budget::parse_unless_in_error`: every version of the parse is in error).
A clean file takes exactly the path it took before and its UTF-8 tree is walked.
Under `All` with UTF-16 only, every file is parsed once, as UTF-16, and read
through the node wrapper below, clean or not.
A UTF-16 tree that comes out clean (the two encodings disagree on whether there
is an error) is walked like any other.

Both parses run under the extraction's one deadline (`parse_budget::with_budget`):
the UTF-16 parse gets what the UTF-8 one left, and past the deadline the result
is the usual `timeout:` error.

**Trap paid for:** a parse its progress callback stopped is *resumed* by the
parser's next parse unless the parser is reset. `tree::reparse_utf16` calls
`parser.reset()` first; without it the UTF-16 parse carried on the stopped
UTF-8 one. (`parseWithinBudget` in TypeScript resets for the same reason.)

### Reading a UTF-16 tree with UTF-8 offsets

The walkers index `&str` source by UTF-8 byte offsets and compute UTF-16
columns with `textutil::col16`. So `tree::Node` and `tree::TreeCursor` wrap
tree-sitter's with the same methods and signatures (`kind`, `child_by_field_name`,
`named_children(&mut cursor)`, `start_position`, `byte_range`, `walk`, …), and a
walker only changes its import line. Over a UTF-8 tree each method passes
straight through. Over a UTF-16 tree:

- `start_byte` / `end_byte` / `byte_range` return UTF-8 byte offsets into the
  walker's text;
- `start_position` / `end_position` return the row and the column in UTF-8
  bytes from the line's start (the line's start is the point's offset less its
  UTF-16 column, translated);
- the methods that take an offset (`descendant_for_byte_range`,
  `first_child_for_byte`, a cursor's `goto_first_child_for_byte`) translate it
  the other way.

Equality, hashing and `id()` are the wrapped node's.

**The table (`Utf16Map`)** is built once per file when a UTF-16 tree is parsed,
never per call. An all-ASCII text has none (offsets are halved). Otherwise it is
dense: the UTF-8 offset of every UTF-16 code unit, a `u32` each. Measured
against a sparse table (one entry per character outside ASCII, a binary search
per lookup) on a 1 MB Python text half outside ASCII: four million lookups took
3.6 ms dense against 127–139 ms sparse, for 3.0 MB of table against 1.9 MB.
The walkers ask for offsets several times per node; four bytes per unit is less
than tree-sitter's own tree. Translating an offset back (`to16`) is a binary
search over the same table; only the few methods that take an offset need it.

**Node boundaries fall on whole characters.** tree-sitter's UTF-16 decoder reads
a surrogate pair as one code point and its lexer advances by whole code points;
a Rust `String` holds no lone surrogate. So every offset of a UTF-16 tree is the
start of a character or the end of the text, and the translated offsets are
character boundaries of the `&str`. `tree::tests::boundaries_fall_on_characters`
checks it over astral characters, a BOM, CRLF, a lone CR, U+2028 and combining
marks, in trees with errors, for six grammars, and compares the translated
columns with tree-sitter's own.

**The clean path.** `Node` carries the table as an `Option<&Utf16Map>` (one
word); a UTF-8 tree's offsets are one predictable branch. Measured below
(Results for Python, Speed): the clean path is about 1% slower on whole
repositories (0.9 to 2.0% over five rounds), at or under the 2% bar.

## Which parse comes first

Under `All` the UTF-16 tree is the reference's on every text, clean ones
included, so a language on `All` does not need its UTF-8 parse at all. UTF-8
first (the behaviour until this section) parses a clean file once and walks
its UTF-8 tree, and parses a file with an error twice: as UTF-8, which seldom
stops early (Pascal, below), then as UTF-16. UTF-16 only parses every file
once, as UTF-16, and walks it through the node wrapper, clean or not. What
that costs a clean file: the UTF-16 copy of the text for the parse (two bytes
a unit; an ASCII text's bytes widened, an exact-size copy), the offset table
for a text outside ASCII (four bytes a unit, for the walk), a branch on each
offset the walker reads, and whatever tree-sitter's UTF-16 decoding costs.

`tree::first_parse_for` holds the choice, one line per language that parses
UTF-16 only, beside `policy_for`, each with the numbers that decided it; `Ascii` and `Defer`
languages always parse UTF-8 first (an `Ascii` language's UTF-16 tree is the
reference's only on ASCII text). `debugSetFirstParse` sets it per thread, so a
test or a benchmark runs either on one build.

**The rule:** a language parses UTF-16 only when its repositories with files
in error get faster and its clean files cost less than its files in error
save; where the two are within the noise, it parses UTF-8 first. The six
languages on `All` when this was measured met it, by a wide margin: a clean file costs 0 to 0.9% more
under UTF-16 only (under the 2% bar the clean path was held to above), a file
in error 30 to 45% less, and every repository with any file in error got
faster. Python, Java, Go, C, Objective-C and Pascal parse UTF-16 only.
Solidity, Nix, COBOL and Erlang moved to `All` beside this change and are not
measured yet: they parse UTF-8 first.

All measured on macOS (Apple silicon), on the build of this change, the two
modes in turn on one build through the per-thread switch, while other agents
used the machine (load average 5 to 7 for the kernel's own time, 24 falling
to 5 for whole-folder extraction).

**The kernel's own time** (every file of a folder through the kernel in one
process, minimum of nine passes, the modes in turn; the share of files whose
UTF-8 tree has an error, as the kernel sees the text; UTF-8 first → UTF-16
only, in ms). The rows marked *clean* and *in error* are the same repository's
clean files and files in error alone:

| Language | Repository | In error | UTF-8 first | UTF-16 only |
|---|---|---|---|---|
| Python | flask | 0 of 83 | 66.1 | 66.5 |
| | requests | 0 of 37 | 49.8 | 50.1 |
| | cookiecutter-django | 30 of 73 | 57.6 | 39.9 |
| | cookiecutter-pylibrary | 9 of 15 | 14.6 | 8.4 |
| | cpython | 100 of 2,385 | 5,900 | 5,766 |
| | cpython, *clean* / *in error* | | 5,406 / 517 | 5,441 / 343 |
| Java | gson | 0 of 271 | 224.0 | 224.8 |
| | commons-lang | 1 of 656 | 895 | 901 |
| | lombok | 100 of 1,952 | 625 | 612 |
| | Maven's archetypes | 4 of 13 | 2.2 | 1.4 |
| | lombok, *clean* / *in error* | | 580.8 / 42.6 | 582.0 / 27.8 |
| Go | gin | 0 of 99 | 111.7 | 112.3 |
| | cobra | 0 of 36 | 59.7 | 59.7 |
| | yaegi | 0 of 1,627 | 2,699 | 2,704 |
| | gopls's marker tests | 668 of 2,114 | 207.5 | 137.4 |
| | cookiecutter-golang | 3 of 6 | 3.1 | 2.6 |
| | marker tests, *clean* / *in error* | | 51.1 / 154.4 | 51.5 / 84.8 |
| C (`.c`) | redis | 107 of 504 | 2,288 | 1,996 |
| | curl | 125 of 829 | 1,414 | 1,199 |
| | git | 87 of 644 | 2,205 | 1,947 |
| | FreeRTOS | 184 of 284 | 1,316 | 972 |
| | redis, *clean* / *in error* | | 1,290 / 995 | 1,302 / 698 |
| Objective-C (`.m`) | AFNetworking | 3 of 49 | 50.9 | 50.7 |
| | Texture | 2 of 183 | 53.3 | 52.5 |
| | SDWebImage | 6 of 104 | 109.7 | 102.7 |
| | realm-swift | 14 of 76 | 752 | 512 |
| | YYKit | 50 of 127 | 267 | 204 |
| | realm-swift, *clean* / *in error* | | 78.5 / 673 | 79.0 / 435 |
| Pascal | horse | 54 of 213 | 242 | 205 |
| | HeidiSQL | 58 of 248 | 1,288 | 1,107 |
| | SynEdit | 105 of 243 | 611 | 545 |
| | mORMot2 | 218 of 585 | 3,467 | 2,534 |
| | DWScript | 2,097 of 2,488 | 1,776 | 1,356 |
| | jcl | 726 of 1,019 | 2,569 | 1,940 |
| | pasdoc | 67 of 263 | 157 | 123 |
| | mORMot2, *clean* / *in error* | | 382 / 3,088 | 384 / 2,152 |

No real C, Objective-C or Pascal repository of these is free of files in
error, so their clean cost is the clean files of one taken alone. Node counts
were equal in the two modes on every row, and nothing deferred.

**Whole-folder extraction on the engine's path** (one process per arm per
round, arms interleaved, medians of seven rounds; ms; UTF-16 only / UTF-8 first
/ the reference / the previous build's kernel arm): flask 71 / 69 / 151 / 69;
requests 52 / 52 / 115 / 52; cookiecutter-django 43 / 60 / 74 / 60;
cookiecutter-pylibrary 9 / 15 / 17 / 15; gson 225 / 225 / 461 / 228;
commons-lang 901 / 898 / 1,827 / 899; lombok 614 / 628 / 1,205 / 628; Maven's
archetypes 2 / 3 / 5 / 3; gin 113 / 113 / 237 / 113; cobra 61 / 61 / 134 / 61;
gopls's marker tests 141 / 211 / 211 / 210; cookiecutter-golang 3 / 4 / 8 / 4;
redis (`.c`, `.h`) 2,380 / 2,741 / 3,993 / 2,731; curl 1,336 / 1,565 / 2,179 /
1,560; FreeRTOS 1,508 / 1,977 / 2,261 / 1,972; git 2,122 / 2,390 / 3,626 /
2,384; AFNetworking (`.m`, `.mm`, `.h`) 61 / 62 / 126 / 62; SDWebImage 149 /
162 / 296 / 162; realm-swift 793 / 1,170 / 1,392 / 1,167; YYKit 246 / 311 /
477 / 312; horse 207 / 244 / 448 / 245; HeidiSQL 1,114 / 1,297 / 2,702 / 1,302;
DWScript 1,367 / 1,779 / 2,865 / 1,790; jcl 1,949 / 2,576 / 5,010 / 2,585;
pasdoc 129 / 165 / 290 / 166. Node counts equal on the four arms (flask's 71
against 69 is the noise of a busy machine at that size: the kernel's own time
above, nine passes, puts it at 0.6%). The repositories the results sections
below name as slowest against the reference gain most: realm-swift went from
1.19 to 1.76 times the reference's speed, DWScript from 1.61 to 2.10, gopls's
marker tests from even to 1.50.

**Large files** (the kernel's own time, minimum of five runs, the modes in
turn; one shape per language, functions or methods that call each other, and
the same text with three local errors; 0.3 / 1.2 / 3.9 MB; UTF-8 first →
UTF-16 only, ms): clean Python 52 / 212 / 704 → 52 / 213 / 704, Java 42 / 173 /
562 → 42 / 173 / 563, Go 50 / 206 / 671 → 50 / 204 / 671, C 51 / 203 / 667 →
48 / 194 / 634, Objective-C 61 / 248 / 803 → 62 / 248 / 804, Pascal 42 / 168 /
541 → 42 / 169 / 546; broken Python 78 / 318 / 1,045 → 52 / 215 / 708, Java
60 / 244 / 804 → 42 / 171 / 562, Go 78 / 315 / 1,028 → 50 / 204 / 669, C 76 /
307 / 1,007 → 48 / 193 / 632, Objective-C 277 / 1,100 / 4,540 → 268 / 1,061 /
3,422, Pascal 215 / 860 / 2,772 → 118 / 472 / 1,526. Every series is linear in
the size in both modes (3.2 to 3.3 times the time for 3.25 times the size),
but Objective-C's broken one under UTF-8 first (4.13 times: its UTF-8 parse
stops early at 1.2 MB and not at 3.9). The Objective-C methods file of the
results below (a 3.9 MB `@implementation` whose UTF-8 parse never stops
early): 254 / 989 / 5,724 → 237 / 935 / 3,021 ms, where the reference took
9.7 s. A clean Python text of 3.9 MB, half of its characters outside ASCII:
264 → 266 ms.

**Memory.** The UTF-16 copy lives for the parse, the table for the walk; a
file in error paid both under UTF-8 first too. The largest file measured (3.9
MB, ASCII): a 7.8 MB copy and no table, peak resident 313.1 MB in both modes
(Python; Pascal 245.2 / 244.5, Objective-C 297.8 / 297.7). The 3.9 MB Python
text mostly outside ASCII (2.0 million UTF-16 units): a 4.0 MB copy and an 8.0
MB table, peak 157.9 → 165.6 MB. Whole folders, peak resident in one process
per mode: cpython 263.8 / 270.3 MB, lombok 120.2 / 120.4, yaegi 164.6 / 168.7,
git 142.9 / 143.0, Texture 66.8 / 66.8, mORMot2 202 / 246 and, three runs
each, 240 to 250 / 205 to 250: the garbage collector's timing moves the peak
more than the copies do.

**Nothing in any result changed** (on this build, the six languages above on
UTF-16 only): `compare-graphs.mjs` against the previous build, one repository
per kernel language, every repository above and the test fixtures, both
parsers; `kernel-parity.mjs` over the real repositories above (full objects in
emission order: files with clean trees and with errors), with `--damage 3` and
`--scramble 6` on four per language, two seeds each; the hand-built and
random-token texts of `lang-adversarial` (and Python's own), two seeds per
language; and `kernel-error-tree-parity.test.ts` section 6, a clean text per
language with letters and an astral character outside ASCII and a line of CJK
before a call (and a broken one), extracted in both modes, each equal to the
reference in full objects, in order. The counts are in the change's
description.

**The review** (a second model, on its own build and on repositories the runs
above did not use): the mechanism (the choice per language, the per-thread
switch, the one-parse path under `All` only, the exact-size UTF-16 copy of an
ASCII text and its absent table), the tests, and that no walker asks which
encoding its tree was parsed in. The review raised no finding.

The reviewer's own build and repositories the runs above did not use, macOS.
What is new is a clean file read through the wrapper, so the check is of real
files as written: 12,295 files of 32 repositories (curl, jq, libuv, stb, tmux,
redis; chi, go-tools, golangci-lint, viper, zap, gin; commons-lang, gson,
jackson-core, javaparser, junit4, spring-petclinic; IGListKit, MBProgressHUD,
Masonry, ReactiveObjC, fmdb, pop, AFNetworking; DUnitX, Indy,
OmniThreadLibrary, pasdoc, SynEdit; flask), each as written and with one
damaged and two scrambled copies: 47,020 compares, 17,266 of them on a clean
tree, 0 differences, 0 deferred. In emission order, as written and damaged:
29,389 texts, 22,770 on a clean tree, 0 differences. Random-token and
hand-built texts for C, Go, Java, Objective-C and Pascal: 107,840, every tree
equal to the wasm tree, 0 differences. Whole-project graphs against main, one
repository per language and the reviewer's corpora: 53 of 53 identical.

The change was then put on the stack by the reviewer (the changelog, the
document and the routing comment merged; its hunk on
`tree::parse_stopping_in_error` falls away with that function, which the COBOL
change deletes; its test of the shipped first parses lists the four new `All`
languages as UTF-8 first; the document says which six were measured). This
change was checked as the seventh of seven changes stacked on main in the
order they land (the small-stack test, the timing tests, Solidity, Nix, COBOL,
Erlang, the parse-once change): each layer on its own tree, and the whole on
the head of the stack. On this change's own tree, macOS: the build and the
kernel build are clean; `cargo test --release` 99 passed; the kernel suites 32
files, 847 tests passed. On the head of the stack, macOS: the regression gate
(`npm run gate`) PASS (173 projects, 171 growth cases, `expected.json`
unchanged); the full suite 1,030 files passed and 2 skipped, 13,672 tests
passed, 0 failed.

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
844 tests passed. `kernel-parity.mjs --damage 1 --scramble 4` with one seed
over two or three repositories of each of the six languages (parso and
requests; gson and junit4; chi and zap; jq and tmux; fmdb, MBProgressHUD and
pop; DUnitX and OmniThreadLibrary) gives macOS's counts line for line on all
13, with 0 differences. The two ways of parsing on one build (the kernel's own
time, minimum of seven passes, the modes in turn, UTF-16 only against UTF-8
first; clean files and files in error apart): a clean file costs at most 1.3%
more (Python 1.1% on both repositories, Java 0.5% and 0.2%, Go 0.5% and 1.0%,
C 0.4% and 0.0%, Objective-C 1.3% on both, Pascal 0.7% more on one repository
and 1.1% less on the other), under the 2% bar for every language; files in
error cost 27 to 34% less (C 269 → 192 ms and 784 → 573 ms, Pascal 142 → 93 ms
and 351 → 249 ms, and on a handful of files each Python 4.1 → 2.8 ms and
Objective-C 14.2 → 9.5 and 15.4 → 10.3 ms; the Java and Go repositories
measured there have no file in error). The choice made from the macOS numbers
holds on an MSVC build. The full suite: 1,027 files passed and 5 skipped,
13,573 tests passed, 0 failed.

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed, and none of 30 further runs
on a busy machine failed; the kernel suites 31 files, 844 tests passed; the
error-tree and function-pointer test files 330 tests passed.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line on 23 repositories (two each of Solidity, Nix, COBOL, Erlang,
Python, Java, Go, C, C++ and Pascal, three of Objective-C). The full suite:
1,030 files passed and 2 skipped, 13,662 tests passed, 0 failed. Speed was not
measured on Linux.

## The panic guard (`codegraph-kernel/src/panic_guard.rs`)

A Rust panic that reached the napi boundary aborted the whole Node process
(`fatal runtime error: failed to initiate panic`, exit 134): nothing above the
addon's frames can catch it. On a tree with an error, a missing child, an empty
name or a zero-width node is routine, so `extract_file` and `cfnptr_scan_files`
now run under `panic_guard::catch` (`std::panic::catch_unwind`). A panic comes
back as `Err("kernel panic: <what> at <file>:<line>")`, a message that never
contains `defer:` and never starts with `timeout:`: the TypeScript side treats it
as a kernel failure, writes its one warning per language and hands the file to
the reference. The process lives and the next file extracts. A panic in the
cFnPtr scan throws to its caller in `c-fnptr-synthesizer.ts`, which writes one
warning (`[codegraph-kernel] cFnPtr scan failed (…) — falling back to the JS
sweep`), forgets what the scan's earlier batches merged, and takes its JS
sweep over every file, as it does without a kernel.

The default panic hook would print every panic to stderr; an MCP server keeps
stderr for its own messages. The hook installed by `panic_guard` prints nothing
for a panic inside `catch` (it keeps the location and message for the error
instead) and passes any other panic to the previous hook.

What an unwinding walk leaves behind: the deadline is restored by
`parse_budget`'s `Drop`; `stack::run_guarded` now restores the arena budget and
the stack threshold in a `Drop` too (a walk that passed its arena budget sets
the threshold above every stack pointer), so the next extraction on the thread,
and a direct walker call after it, start as on a fresh thread.

## Test support exports

Six `debug*` exports exist for tests only (the `cfnptrStripC` precedent):

- `debugTree(language, content, encoding, budgetMs)`: the native tree as one line
  per node in pre-order, `depth field kind row:col-row:col flags`, columns in
  UTF-16 units, the line web-tree-sitter's cursor gives. `encoding`: `utf8`,
  `utf16` (read through the walkers' node wrapper, so a dump equal to the wasm
  dump checks the translation too), `utf16-raw` (columns straight from
  tree-sitter, which tells a translation fault from a tree that differs) and
  `policy` (as `extractFile` parses it). A node whose translated offset and
  point disagree is marked `!`.
- `debugPanic(kind, budgetMs)`: a real panic (an index out of bounds, a string
  sliced past its end, an `expect` on nothing, a panic deep in a recursion after
  the arena budget was passed) raised inside the same guards `extractFile`
  runs a walker under.
- `debugSetErrorTreePolicy(language, policy?)` / `debugErrorTreePolicy(language)`:
  set or read a language's policy **on the calling thread only**. This is how a
  test puts a language on another policy (Python or Java on `Ascii`) without
  changing what any other thread (another test file's worker) extracts.
- `debugSetFirstParse(language, first?)` / `debugFirstParse(language)`: set
  (`utf8`, `utf16`) or read a language's first parse under `All`, on the
  calling thread only, so a test or a benchmark runs either on one build.

## The evidence

**Trees.** A native UTF-16 parse against the wasm parse, node for node (kind,
field, start and end in UTF-16 columns, named / missing / error / has-error /
extra flags), for every language id of the kernel: one real repository each
(up to 150 files of a language, files over 600 KB left out), each file as
written and three damaged copies (one random edit each: characters or spans
dropped, a stray token or a character outside ASCII inserted, a line dropped,
a span repeated; seed 23), the native tree read through the node wrapper:

- 15,000 texts, 5,555 of them with an error in the reference's tree.
- 14,989 equal. **Every ASCII text was equal.**
- 11 differ, all outside ASCII, all in grammars whose scanner asks the platform
  (javascript and jsx: the same text; ruby 1; swift 2; kotlin 1; r 3;
  terraform 2). For each, the tree read through the wrapper equals the raw
  UTF-16 tree, so the difference is the scanner's answer, not the translation.
- The native UTF-8 tree differs from the reference's in 407 of the 5,558 texts
  where either tree has an error, 185 of them all ASCII: the encoding matters
  even for ASCII text, so `Ascii` needs the UTF-16 parse too.

Per language (texts / error trees / UTF-16 equal / differing): typescript
600/230/600/0, tsx 600/225/600/0, javascript 568/207/567/1, jsx 568/207/567/1,
arkts 216/79/216/0, java 600/185/600/0, python 332/131/332/0, go 396/139/396/0,
c 600/213/600/0, cpp 296/187/296/0, rust 420/137/420/0, csharp 600/204/600/0,
ruby 588/128/587/1, php 600/199/600/0, swift 408/136/406/2, kotlin
600/183/599/1, r 600/164/597/3, lua 260/103/260/0, luau 600/199/600/0, scala
244/92/244/0, dart 600/261/600/0, nix 600/165/600/0, vbnet 376/148/376/0,
terraform 308/128/306/2, solidity 276/102/276/0, erlang 600/258/600/0, objc
320/97/320/0, pascal 600/343/600/0, cobol 424/142/424/0, cfscript
600/168/600/0, cfquery 600/395/600/0.

**Why some texts differ outside ASCII.** A grammar's external scanner that
calls the C library's `iswspace`, `iswalpha`, `iswalnum`, `iswdigit`,
`towlower`, … gets the platform's answer natively (macOS here; glibc and the
Windows CRT answer differently again, and by locale) and the wasm runtime's
(musl's tables) in the reference. They disagree outside ASCII. This is also a
fault on clean trees today, independent of this work.

## Signed characters

The C type `char` is signed in the WebAssembly build the reference runs, and
on macOS, Windows and x86-64 Linux; it is unsigned on Linux ARM64, a platform
the kernel is released for (the AArch64, 32-bit ARM, PowerPC, s390x and
RISC-V ABIs make it unsigned everywhere but on Apple's and Microsoft's
systems). A scanner that keeps a character in a `char` and compares it with
the lexer's full character, that reads `CHAR_MAX`, or that reads its saved
state back through a `char` and widens it, therefore behaved differently
there: on Linux ARM64 the kernel closed a Ruby heredoc whose quoted end word
has a Latin-1 letter (`<<'é'`) where the reference never does, saved a
Terraform heredoc identifier of 128 to 255 characters where the reference
cannot, and kept the count of a Swift raw string with 128 or more `#` between
its tokens where the reference loses it. Both trees were clean in the first
case, the native one clean and the reference's with an error in the other
two, and the kernel's graph was not the reference's; on every other platform
the two were the same.

**The rule: every C file of the kernel is compiled with a signed `char`, as
the wasm build is.** `codegraph-kernel/build.rs` makes every `cc::Build`
through one function that passes `-fsigned-char` (MSVC's `char` is signed and
it rejects the flag). The grammar crates and tree-sitter's own C are compiled
by their own build scripts, which take C flags from the environment alone:
`codegraph-kernel/.cargo/config.toml` sets `CFLAGS_<target>` to
`-fsigned-char` for every target the kernel is released for and for the
other common targets whose `char` is unsigned. Cargo reads that file when it
runs from `codegraph-kernel/` (as `scripts/build-kernel.sh` and a plain
`cargo build` or `cargo test` there do), and leaves a variable that is
already set alone. Whatever reaches the compiler, `build.rs` asks it, with
exactly the environment the crates see, whether `char` is signed, and stops a
build whose answer is no with a message that says what to set. On macOS the
object code of every grammar is byte for byte what it was without the flag.

What depends on it, in every external scanner the kernel compiles (vendored
and crate) and in tree-sitter's own C. Each file was compiled twice on Linux
ARM64, with `-fsigned-char` and with `-funsigned-char`, the source lines whose
byte loads, extensions or compares differ between the two objects were listed,
and every one of them was read; `CHAR_MAX`, `CHAR_MIN` and their kin, which the
compiler folds into constants, were searched for by name:

| Grammar | Where | A text that shows it |
|---|---|---|
| ruby | the heredoc word is an `Array(char)` of `lexer->lookahead`, compared with `lexer->lookahead` | a quoted word with a letter of U+0080 to U+00FF (`ruby-heredoc-accented-word.test.ts`) |
| terraform | `serialize` saves no heredoc identifier longer than `CHAR_MAX` | an identifier of 128 to 255 characters, all ASCII (`terraform-heredoc-long-identifier.test.ts`) |
| terraform | the identifier is kept in `char`s and compared with `lexer->lookahead` | a letter outside ASCII in an identifier, which the platform's `iswalnum` decides first (above): deferred |
| swift | `deserialize` reads the saved count of `#` of an open raw string from `const char *` bytes, widened before they are shifted | a raw string with 128 to 255 `#` (any count whose low byte is 0x80 or more) and an interpolation or several lines, all ASCII (`swift-raw-string-many-hashes.test.ts`) |
| every other | nothing: a `char` is compared only with ASCII, with another `char`, through `memchr` / `memcmp` / `strcmp`, or holds a value under 0x80, and saved state is read back through an unsigned type | — |

The other scanners: kotlin, lua, scala, dart, nix, vbnet, cobol,
cfscript, cfquery (vendored); arkts, c-sharp, cpp (its raw-string delimiter
is `wchar_t`), erlang, javascript, luau, php (its heredoc word is
`int32_t`), python, r, rust, typescript and tsx (crates). c, go, java,
pascal, solidity and objc have no scanner. Terraform's other `CHAR_MAX` test
(the number of open contexts) cannot differ: the 1,024-byte state runs out
at the same count either way.

All three are known upstream (as of 2026-12-04). Ruby:
[tree-sitter/tree-sitter-ruby issue 305](https://github.com/tree-sitter/tree-sitter-ruby/issues/305),
open, and upstream's scanner at its newest commit is the vendored one.
Terraform: the `CHAR_MAX` bound is
[tree-sitter-grammars/tree-sitter-hcl issue 78](https://github.com/tree-sitter-grammars/tree-sitter-hcl/issues/78),
open, with
[pull request 79](https://github.com/tree-sitter-grammars/tree-sitter-hcl/pull/79)
open; the identifier outside ASCII is
[issue 80](https://github.com/tree-sitter-grammars/tree-sitter-hcl/issues/80),
open; upstream's terraform scanner at its newest commit is the vendored one.
Swift: fixed in
[alex-pinkus/tree-sitter-swift commit 40735af9](https://github.com/alex-pinkus/tree-sitter-swift/commit/40735af9c8f50ff420963866186882ab583d2336),
in no release yet, so not in the vendored 0.7.4 scanner
(`docs/grammars/tree-sitter-swift.md`). The signed `char` makes the kernel
read each of them as the reference does; a fix upstream changes what both
read, and comes in as a grammar update, wasm and native together.

## The policy table

One line per language id in `tree::policy_for`, each with a comment. What each
policy requires:

| Policy | The grammar | The walker |
|---|---|---|
| `Defer` | anything | anything (the behaviour before this work; no language id ships on it) |
| `Ascii` | anything: every grammar's UTF-16 tree equals the wasm tree on ASCII text | equal to the reference on trees with errors (the recipe below) |
| `All` | a scanner that asks the platform nothing, or answers from the wasm runtime's tables | the same |

Scanners that ask the platform nothing: c, go, java, pascal, python, erlang,
nix, objc, solidity, gdscript. Answered from the wasm runtime's tables (`cg_wctype.h`):
cobol, cfscript, cfquery. Every other grammar asks the platform: typescript,
tsx, javascript, jsx, arkts, cpp, csharp, ruby, php, rust, r, luau, and the
vendored dart, kotlin, lua, scala, swift, terraform, vbnet. Those can take
`Ascii` now and `All` once their scanners answer from one wide-character table.

### What still defers

Every one of the 32 language ids is on `All` or `Ascii`. `Defer` is the
table's last arm, the policy of an id the table does not know (a language
added to the kernel later starts there), and a policy the test-support
override can set: section 3 of `kernel-error-tree-parity.test.ts` puts each
language on it in turn and checks that a broken file defers and that the
engine then gives the reference's result. A file is handed to the reference
with a `defer:` error in these cases only:

- **A text outside ASCII in a language on `Ascii`:** its UTF-8 tree has an
  error and it holds any character outside ASCII, a byte order mark included
  (cpp, rust, typescript, tsx, javascript, jsx, arkts, php, csharp, ruby,
  swift, kotlin, scala, dart, r, lua, luau, vbnet, terraform). Each
  language's results below count these files where they were measured.
- **A walker's own shape:** one is left. The CFScript walker, which reads
  CFQuery parts too, returns `defer: cfscript shape outside the ported
  surface` for four node kinds the reference's shared code handles for other
  grammars (`modifier_invocation`, a `navigation_suffix` call property,
  `composite_literal`, `instance_expression`); neither the cfscript nor the
  cfquery grammar has any of them, so no text is known to reach it.
- **The depth guard** (`stack.rs`): a file nested deeper than the thread's
  stack allows (`defer: nesting too deep for the native walker`), and a walk
  past its arena budget (`defer: the walk passed its arena budget`, a long
  nested chain; the Pascal walker stops its own walk with the same message).

Two other ways out of the native walk are not deferrals. A parse past the
extraction's deadline (the parse budget) is a `timeout:` error, which is the
file's result: the reference would run the same parse, so it is not asked. A
panic is a `kernel panic:` error, which the engine reports once per language
before the reference extracts the file ("The panic guard" above).

## Python (policy `All`)

To equal the reference on trees with errors the Python walker took the
reference's `parse_error` warning (`TreeSitterExtractor.extract` pushes it when
the tree has an error and no symbol survived; `tree::no_symbols_warning` writes
the same object, key for key, into the meta table's errors slot, which already
existed on the wire), and, after the first review, the places where the port
had answered a question the reference asks of a TEXT by asking it of a NODE,
or had narrowed a character class to what a clean tree holds: an empty
initializer, `$` and JavaScript's whitespace in a call receiver's inner callee,
an empty module name, the first `string_content` only, a one-segment
attribute, the `value` and `rhs` capture fallbacks, and `trim()` / `\s` spelled
the JavaScript way. Three of them were found by random-token texts or by
reading, none by damaged real files. The shapes below were checked against the
reference; where the walker already did what the reference does, the row says
so.

| Shape (in a tree with an error) | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)` | `extract` | emitted nothing | `no_symbols_warning` |
| an `ERROR` child of the module or of a block | recursed into like any node: calls and nested definitions inside it are extracted | `visitNode`, `visitFunctionBody` | `named_children` includes `ERROR` | none |
| tokens of a definition left loose under the module (`async`, `def`, `identifier`, `(`) | not named except identifiers, which are no definition | `visitNode` | the same | none |
| a zero-width MISSING identifier (empty text) | `createNode` returns null for an empty name | `createNode` | `create_node` returns `None` for an empty name | none |
| a missing `:` or `)` (anonymous MISSING token) | not visited (anonymous) | `visitNode` | `named_children` skips it | none |
| a definition named by a number or `$` (no `name` field) | `extractName` falls back to the first identifier child, else `<anonymous>` | `extractNameRaw` | `extract_name`: the same order | none |
| a decorator above a nameless `def` | the decorated definition without a name mints nothing | `extractFunction` | the same early return | none |
| a call whose arguments never close | the callee text is the `function` field; the arguments' `ERROR` is walked | `extractCall` | the same | none |
| an attribute call on a broken receiver | the receiver's text, whitespace collapsed, as the qualifier | `extractCall` (python branch) | `collapse_js_whitespace` of the receiver | none |
| an assignment without a value or without a target | `left` / `right` read through `childForFieldName`, absent ones skipped | `extractVariable` | `Option`s, the same | none |
| imports with nothing to import (`from . import`, `import a.`) | no `module_name` / no dotted name: nothing emitted | `extractImport`, python hook | the same | none |
| a class whose bases never close | the `argument_list` may be absent; the body may be the class itself | `extractClass` | `child_by_field_name("body").unwrap_or(node)` | none |
| an unterminated string, a docstring without its end | `string_end` absent: no body docstring | `getBodyDocstring` (python) | the same test | none |
| template placeholders (`{{ x }}`, `{% if %}`) | ERROR nodes and loose tokens, walked as above | — | — | none |
| a character outside ASCII in a broken file | positions in UTF-16 columns | — | read through the translated offsets | none |
| an initializer that is a zero-width MISSING node (`x: ;`) | `initSignature('')` is undefined: no signature | `extractVariable`, `initSignature` (tree-sitter-helpers.ts) | wrote `= ` | `textutil::init_signature` returns `None` for an empty text, for every language's call site |
| `$` in a call receiver's inner callee (`a.$b().c()`) | `/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/` accepts it | `extractCall`, the `<inner>().<method>` branch | rejected it | `$` admitted |
| a space-like character in that callee (U+FEFF, U+0085) | `replace(/\s+/g, '')`: JavaScript's `\s` (U+FEFF yes, U+0085 no) | the same | `char::is_whitespace` (the reverse for both) | `util::is_js_space`. U+FEFF gives a clean tree: this one differed on clean trees before |
| `from <empty> import x` (an empty module name) | no import node, no module reference, the imported names still linked | `extractImport`, `emitPyFromImportRefs` | returned early | the names are linked |
| a docstring string with more than one `string_content` | the first only (`namedChildren.find`) | python.ts `getBodyDocstring` | appended all | the first only |
| an attribute value of one segment (a MISSING `.`) | `normalizeSpecial` needs two segments or more | function-ref.ts | passed one | two or more |
| a keyword argument or pair without a `value` field; an assignment target that is not `left` | the last named child; `left` ?? `lhs` ?? `target` ?? the first named child | `captureFnRefCandidates` | the field only; `left` only | the fallbacks |
| `trim()` and `\s` on an import statement, a decorator name, a parameter-store check, a parenthesized callee | JavaScript's whitespace | `extractImport`, `extractDecoratorsFor`, `captureFnRefCandidates`, `extractCall` | Rust's `trim` and the `regex` crate's Unicode `\s` and `\w` | `util::js_trim`; `paren_conversion` and `lhs_last_name` (shared, every walker) now spell JavaScript's `\s` and ASCII `\w` |

Shapes left deferring: none. No Python file defers for a parse error.

Reference bugs met and kept: none new. (The ones the port already preserves are
listed at the top of `python.rs`.)

## The sweep's damage mode (`scripts/kernel-parity.mjs`)

`--damage K --seed S` compares, besides each file as written, K damaged copies
of it (one random edit each: drop a character, drop a span, insert a stray
bracket / quote / operator, insert a character outside ASCII, drop a line,
repeat a span elsewhere), from a generator seeded by `S` and the file's path, so
the same seed and files give the same texts. A damage sweep runs each language
of `--lang` in a child process under an outer timeout (`--timeout-s`), and a
child past it fails the sweep and names the text it was on.

`--scramble K` compares, besides each file, K texts of 5 to 60 tokens drawn at
random from the file's own tokens (runs of word characters, of spaces, a line
break with its indentation, each punctuation character, runs of quotes), with
characters outside ASCII put in at a rate that varies by text. Both generators
are seeded by `--seed` and the file's path relative to the sweep's argument,
`/`-separated, so the texts are the same wherever the corpus sits and on any
platform.

Every sweep now also compares every file's `errors` (the parse warning lives
there) and reports files compared on a clean tree and on a tree with an error, deferrals by reason (the text after `defer:`), parse timeouts on either
arm, and kernel failures — an error that is neither `defer:` nor `timeout:`,
which fails the sweep. The compare itself, its order sensitivity and
`--max-deferral` are unchanged; a damage sweep of a language on `Defer` needs
`--max-deferral 1`, since nearly every damaged text defers.

## Results for Python

All measured on the build of this change (macOS, Apple silicon).

**Parity, real code** (`kernel-parity.mjs --lang python`, then the
emission-order check over the same files): flask 83 files (0 with an error
tree), requests 37 (0), cookiecutter-django 73 (30: project templates),
cookiecutter-pylibrary 15 (9: templates), grumpy 196 (20), jython 2,330 (38:
Python 2 era code, which this grammar mostly accepts), cpython 2,421 (113:
deliberately broken test data). Every file compared, none deferred, 0
differences, 0 kernel failures, in either compare.

**Parity, damaged and scrambled code** (the seven repositories, seeds 101 and
202): `--damage 3`, 30,930 damaged texts (41,240 compares with the files as
written), 13,469 on a tree with an error; `--scramble 10`, 103,100 scrambled
texts, 99,719 on a tree with an error; 0 differences, 0 kernel failures, 0
timeouts, no hang. Nine other Python repositories (django 1.4, scrapy, web2py,
requests, ansible 1.9, parso, black and two project templates), `--damage 4`
with two other seeds: 30,815 texts, 11,827 from a tree with an error, 0
differences. Random-token texts with characters outside ASCII (including `$`,
`?`, `!` and a backtick), 81,642 of them: every tree equal to the wasm tree, 0
differences, 0 failures. The crash check (the Python walker fed cut and damaged
CPython, Jython, TypeScript, C and Ruby files through `extractFile` in a child
process): 9,819 cases, 0 crashes, 0 errors that were neither `defer:` nor
`timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers (kernel and `CODEGRAPH_KERNEL=0`), on one repository per kernel
language, four CFML repositories, the test fixtures and the seven Python
repositories: 37 of 37 graphs identical each way. The emission-order check with
every language routed over one repository per language: 9,812 files, 0
differences, and per language the same deferrals as the previous build.

**Speed** (medians of five interleaved rounds):

- Clean path, whole-repository extraction against the previous build: excalidraw
  (TypeScript) 488 → 493 ms, gson 222 → 224 ms, redis `src/` (C) 1,609 →
  1,623 ms, gin 110 → 111 ms, flask 66 → 67 ms (0.9 to 2.0% slower; flask again
  over eleven rounds: 65.6 → 66.5 ms, 1.4%, and requests 1.2%); the large-file
  cases at 1.2 MB for python, typescript, c, java, go, kotlin and rust: the sum
  of each language's shapes within 1.4% either way (the benchmark reports
  tenths of seconds).
- Error files: cookiecutter-django (30 of 73 files with errors) kernel arm 59 ms,
  reference 69 ms, the previous build's kernel arm (which deferred the 30) 79 ms;
  cpython 5,919 ms, reference 12,087 ms, previous kernel arm 6,272 ms.
- Large broken files (three local errors each, two shapes): 0.3 / 1.2 / 3.9 MB
  take 89 / 348 / 1,174 ms and 82 / 333 / 1,138 ms on the kernel arm, linear in
  the size, against 113 / 440 / 1,463 ms and 119 / 478 / 1,587 ms for the
  reference.

## Java (policy `All`)

tree-sitter-java has no external scanner, so its UTF-16 tree is the
reference's for every text. Java has no branch of its own that tests
`hasError`: the work was the walker read against `languages/java.ts` and every
path of `tree-sitter.ts`, `function-ref.ts` and `tree-sitter-helpers.ts` a Java
file reaches, function by function. Six of the differences it found were on
clean trees, there before the walker read trees with errors (marked *clean*
below; the sixth, the Lombok log annotation, was found by the review). Every one is pinned in `kernel-error-tree-parity.test.ts`.

| Shape | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)`; the package's `namespace` node is a symbol | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| an `ERROR` child of a class body, an enum body, a block, the program | recursed into like any node | `visitNode`, `visitFunctionBody` | the same | none |
| a class, a method or a field named by a zero-width MISSING identifier | `createNode` returns null for an empty name: no node, and a class's body is not walked | `createNode`, `extractClass` | the same | none |
| a declaration error recovery leaves at file level (a class whose opening is broken) | `local_variable_declaration` → `variable`/`constant` with `isExported: false`; `method_declaration` → `function` | `extractVariable`, `extractMethod` | no `isExported` on variables (*clean*: tree-sitter-java takes statements at file level, `int x = 1;` alone is a clean tree) | `isExported: false` on each |
| an empty field type (a zero-width MISSING type) | ``typeText ? `${typeText} ${name}` : name`` | `extractField` | wrote ` name` | the name alone |
| a method reference with U+FEFF or U+0085 before `::` | `/^([A-Z][A-Za-z0-9_]*)\s*::/`, JavaScript's `\s` | `normalizeSpecial` | the `regex` crate's `\s` | `JS_SPACE_CLASS` |
| a type cut at `<` that ends in U+0085 (`new A\u0085<B>()`) | `trim()`: JavaScript's, which keeps U+0085 | `extractInstantiation`, `extractAnonymousClass`, `extractDecoratorsFor` | Rust's `trim` | `js_trim`, here and at every other trim the reference makes (package, import statement, `normalizeJavaType`, Lombok and record names and types, the foreign-field qualifier, the stored-parameter check) |
| an enum constant without a `name` field; an assignment without `left` | identifier children, else the leaf; `lhs` ?? `target` ?? the first of two named children | `extractEnumMembers`, `captureFnRefCandidates` | no fallback | the fallbacks (the grammar never takes them: `name` and `left` are required) |
| an instance initializer (a `block`) right after a method | the method's value-reference scope takes in the next named sibling when it is a `block` or `function_body` | `flushValueRefs` | the method alone (*clean*) | the sibling, walked first |
| `static` or `final` after a letter outside ASCII (`@B("éstatic final")`) | `/\bstatic\b/`: an ASCII `\b` | `isConst`, Lombok | a Unicode `\b` (*clean*) | `(?-u:\b)` |
| a return or field type outside ASCII (`Café`) | `/^[A-Za-z_]\w*$/`: an ASCII `\w`, no `returnType` | `normalizeJavaType` | a Unicode `\w` (*clean*) | `[A-Za-z0-9_]` |
| a Lombok name starting outside the BMP | `charAt(0).toUpperCase()`: one UTF-16 unit, half a surrogate pair, which has no case | `capitalizeJava` | upper-cased the whole character (*clean*) | left as written. The case mapping of a BMP letter is a table: the kernel's is the toolchain's (Unicode 17 with Rust 1.98), the reference's its runtime's; the shipped runtime (Node 24.22.1, ICU 78.3) is Unicode 17 too. A development Node 22 on ICU 77 (Unicode 16) differs in U+A7CF, U+A7D3 and U+A7D5 and in no other BMP scalar value (every one compared, `toUpperCase` against `char::to_uppercase`), so no test pins those three |
| several Lombok log annotations on a class (`@Log4j2 @XSlf4j @Slf4j`) | `[...classAnns].find(…)` over a `Set`, which keeps insertion order: the first as written names the `log` field's docstring | `synthesizeLombokMembers` | a `HashSet`: a per-process hash order picked one (*clean*) | the names in source order (a `Vec` of distinct names) |
| template placeholders (`${package}`, `#set(…)`), unclosed strings and comments, broken generics, `record`s and `enum`s | `ERROR` nodes and loose tokens, walked as above | — | — | none |

Shapes left deferring: none. No Java file defers for a parse error.

Reference bugs met and kept: none new (the anonymous class's `extends` ref on
the 0-based row is listed at the top of `java.rs`). The reference's
`capitalizeJava` follows the runtime's ICU: parity is with the shipped runtime
(see the traps below).

### Results for Java

All measured on the build of this change (macOS, Apple silicon).

**Parity, real code** (`kernel-parity.mjs --lang java`, then the emission-order
check over the same files): gson 271 files (0 with an error tree), commons-lang
656 (1), javaparser 2,072 (3), lombok 1,952 (100: Lombok's own test inputs),
checkstyle 8,430 (153: its non-compilable and newest-Java test inputs), Maven's
archetypes 13 (4: `${package}` templates). Every file compared, none deferred,
0 differences, 0 kernel failures, in either compare.

**Parity, damaged and scrambled code** (the six repositories, 13,394 files):
`--damage 3` with seeds 101 and 202, 80,364 damaged texts, 32,095 on a tree
with an error; `--scramble 5` with seeds 303 and 404, 133,940 scrambled texts,
133,541 on a tree with an error; 0 differences, 0 kernel failures, 0 timeouts,
no hang. Random-token and hand-built texts with characters outside ASCII and
the characters no clean Java file holds (`#`, a backtick, `\`, U+FEFF, U+0085,
an unpaired `"""`), 60,850 of them over three seeds: every tree equal to the
wasm tree, 0 differences, 0 failures, 0 deferrals. A deliberately broken build
(the method-reference pattern, the empty field type and the trims set back)
gave 36 differences on one seed's texts and 51 on the hand-built texts alone:
they reach the method-reference and trimmed-type paths (not the empty field
type, which no text reached). The crash check (the Java walker fed
cut and damaged Java, Python, C++, TypeScript and Kotlin files through
`extractFile`): 9,999 cases, 0 crashes, 0 errors that were neither `defer:`
nor `timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers, on one repository per kernel language, four CFML repositories, the
test fixtures and the five Java repositories above: 36 of 36 graphs identical
each way (the clean-tree fixes reach no file of them). The emission-order check
with every language routed over one repository per language: 9,812 files, 0
differences, and per language the same deferrals as the previous build.

**Speed** (interleaved medians of five rounds; the machine was NOT idle: load
average 10 to 27 from system services and another task's builds, so these are
noisy):

- Clean path against the previous build: gson 264 → 265 ms; commons-lang
  1,077 → 1,169 ms in that run, and in a kernel-only rerun (each arm's best of
  25 passes over the folder, arms alternated) 968 → 959 ms, gson 241 → 247 ms.
  The one clean-path cost the change adds is the reference's own lookup of a
  value-reference scope's next sibling, made only in a file that has a
  constant: on a synthetic class of one constant and 10k / 20k / 40k / 80k
  methods it adds about 1 µs per method (0–2 / 10–30 / 30–45 / 60–95 ms),
  linear in their number.
- Error files: lombok (100 of 1,952 files with errors) kernel arm 794 ms,
  reference 1,489 ms, the previous build's kernel arm (which deferred the 100)
  864 ms; checkstyle's non-compilable test inputs (89 of 763 files with errors) 111 ms, reference 162 ms, previous kernel arm 108 ms.
- Large broken files (three local errors each, two shapes): 0.3 / 1.2 / 3.9 MB
  take 91 / 365 / 1,094 ms (methods) and 106 / 451 / 1,818 ms (classes) on the
  kernel arm, against 153 / 569 / 2,142 ms and 209 / 860 / 3,043 ms for the
  reference; the kernel alone on the classes shape, best of seven, 79 / 312 /
  1,142 ms (4.0× and 3.7× for 4× and 3.25× the size).

**The review's own runs** (another build of this change, macOS, a quiet
machine, repositories the numbers above did not use: jackson-core, junit4 and
spring-petclinic beside gson, commons-lang and javaparser): `--damage 3` with
two seeds, 31,743 texts, 11,437 from a tree with an error; `--scramble 8` with
two seeds, 63,904 scrambled texts; 82,508 random-token and hand-built texts (34
of them one per doubt of the reading, with their mutations), every tree equal
to the wasm tree; 0 differences in all three. Whole-project graphs against the
previous build with the kernel, one repository per language and the six Java
repositories: 32 of 32 identical. Clean path against the previous build, nine
interleaved rounds: gson +0.4%, commons-lang -1.6%, jackson-core -1.4%, junit4
-0.2%, javaparser +1.3%. The large broken files again, best of seven: 81 / 331
/ 1,117 ms (classes) and 67 / 275 / 903 ms (methods) against 150 / 599 / 2,042
ms and 104 / 409 / 1,356 ms for the reference: 4.1× and 3.4× the time for 4×
and 3.25× the size, as the reference's.

**Windows 11 (ARM64, MSVC), the same commit:** the kernel builds; `cargo test
--release` 95 passed; the kernel suites (641 tests) and the error-tree and
function-pointer test files (127 tests) pass. Java against the reference in
emission order: four repositories with damage, 5,034 texts, 1,995 from a tree
with an error, and 21,244 random-token and hand-built texts, 0 differences.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line (7,596 texts). The full suite: 1,027 files passed and 5 skipped,
13,370 tests passed, 0 failed. Linux was first run with the C and C++
change, and that run covers this one.

## C and C++ (policies `All` and `Ascii`)

One walker reads both (`codegraph-kernel/src/ccpp/mod.rs`). `c` is on `All`:
tree-sitter-c has no external scanner, so its UTF-16 tree is the reference's
on every text. `cpp` is on `Ascii`, the first language that ships with it: its
scanner asks the platform about characters, so a C++ file with an error and a
character outside ASCII still defers, with the ordinary `defer:` message, and
every other C++ file is read natively. The text the kernel receives is already
pre-parsed (the macro blanking family runs on the TypeScript side before the
call, on both arms), and `.h` is C or C++ by content, decided there too.

The reference's paths for a tree with an error were all in the walker already,
written for a measurement hatch (`CODEGRAPH_KERNEL_CCPP_ERROR_EXTRACT=1`) that
read the UTF-8 tree of a file with an error: the C++ brace scopes
(`cpp-brace-scopes.ts`, `ccpp/brace_scopes.rs`, read against each other line
by line: the same scan; `atNamespaceScope` is not ported because only
`cpp-macro-methods.ts` asks it, after either extractor), `walkDeclaredTypes`,
and the operator call in an `ERROR` child. They are now the shipped path, and
the hatch is gone: nothing needs a UTF-8 tree of a file with an error any more
(the native UTF-8 tree remains readable through `debugTree`'s `utf8` encoding).
What the walker needed was the rest of the recipe: the generic parse warning,
and the places where it asked a question of a node, or of a character class,
that the reference asks of a text.

| Shape (in a tree with an error, unless the row says otherwise) | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)` | `extract` | emitted nothing | `no_symbols_warning` (c/cpp have no re-export imports, so the count is the nodes other than the file) |
| a definition whose name hook gives an empty name (a zero-width MISSING identifier, or a macro argument that is one) | `if (hookName)`: an empty name falls through to the declarator; `a ?? b` stops at `''` without asking `b` | `extractNameRaw`, both `resolveName`s, `extractCppQualifiedMethodName` | returned the empty name: no node, and the body not walked | `resolve_name` is the hook with JavaScript's `??`; `extract_name_raw` takes its name only when it is not empty |
| a pure-virtual method error recovery leaves outside its class (`virtual void Clear() = 0;` after an `#else`, protobuf's `message_lite.h`) | the `methodTypes` branch asks nothing of the scope: `extractMethod`, which hands it to `extractFunction` | `dispatchNode` | required a class scope, and walked the declaration's children instead | the scope test removed; found by the protobuf sweep |
| a function-like macro defined in a union body (a clean tree too) | its parent's id starts `union:`, which is no value-read scope's prefix (`file:`, `class:`, `module:`, `struct:`, `enum:`) | `captureValueRefScope` | counted `union` | `union` removed; found by reading |
| a text with JavaScript's or Rust's other spaces (U+0085, U+FEFF, NBSP, …) at its edge: a macro's signature, an include's, an operator's name, a receiver, an instantiated type, a return type, a qualified name, a macro's replacement, a mangled name, an assignment's right-hand side, a member's type, `&Cls::m` (clean trees too, for the characters a clean C file can hold) | `trim()`, `\s` and `replace(/\s+/g, …)`: JavaScript's whitespace | c-cpp.ts, tree-sitter.ts, function-ref.ts | Rust's `trim`, `char::is_whitespace`, `split_whitespace` and the `regex` crate's `\s` | `util::js_trim`, `util::is_js_space` and `JS_SPACE_CLASS` at every site |
| a digit or a letter outside ASCII next to a pattern's `\d` or `\b` (`uint_least٣_t`, `éoptional<…>`) | ASCII `\d`, ASCII `\b` | `C_STANDARD_TYPE_NAME`, `normalizeCppReturnType` | Unicode `\d` and `\b` | `[0-9]`, `(?-u:\b)` |
| a single-argument macro's replacement with a vertical tab, a form feed or a space outside ASCII | `\s` | `recoverSingleArgMacroDefinedName` | `[ \t\r\n]` | JavaScript's `\s` |
| an operator name without its `operator` keyword (a MISSING one) | `slice('operator'.length)`: past eight units, whatever they are | `extractCall` (C++ operator call) | a byte slice, which could panic | `slice_units_from` |
| an enumerator without a `name` field | each identifier child, else the node itself | `extractEnumMembers` | the field only | the fallbacks (the grammar requires the field: not reachable today) |
| a typedef of a struct or union without a `type` field | the first child of the resolved kind | `extractTypeAlias` | struct, then union | by kind (not reachable today) |
| an assignment without a `left` field | `left ?? lhs ?? target ??` the first of two named children | `captureFnRefCandidates` | the field only | the fallback (not reachable today) |
| a literal receiver | `LITERAL_RECEIVER_TYPES`, `nil_literal` included | `extractCall` | without `nil_literal` | added (no c/cpp grammar has one) |
| namespaces and classes from the source's braces | `visitInCppBraceScope`, `cppBodyEnd`, `openCppClassScope` | tree-sitter.ts | the same | none |
| a class-like type of a declaration in a C++ file whose braces don't balance | not walked (`walkDeclaredTypes`) | `extract` | the same | none |
| `a.operator+(b)`: the operator name in an `ERROR` child | `<receiver>.operator+` | `extractCall` | the same | none |
| an `ERROR` child of the translation unit, a body or a class body | walked like any node | `visitNode`, `visitFunctionBody` | `named_children` includes it | none |
| an initializer that is a zero-width MISSING node (`int x = ;`) | `initSignature('')` is undefined | `extractVariable` | `init_signature` | none (fixed for Python) |
| a C++ text with an error and a character outside ASCII | — | — | defers (`Ascii`) | none |

Read against the reference with no change needed: `createNode` and the
qualified name (namespace prefix, written scopes), `extractFunction` /
`extractMethod` (receivers, the out-of-line owner, misparse drops, visibility,
signatures, `isAbstract`), `extractClass` / `extractAggregate` / `extractEnum`
(bodiless skips, body ends and class scopes), `extractTypeAlias`,
`extractVariable` (C's declarators, C++'s generic fallback), `extractImport`,
`extractCall` (field receivers, call-result receivers, the paren and template
strips, local function pointers), `extractInstantiation`,
`cppStackConstructions`, `recordCppFnPtrBinding`, `extractStaticMemberRef`,
`visitFunctionBody`, `extractInheritance` (every child kind it tests that the
two grammars have), the member and alias type names, the function-value
capture and its flush, the value-reads and their shadow prune, and
`getPrecedingDocstring` (the shared `docstring.rs`). `extractDecoratorsFor`
and `extractTypeAnnotations` stay no-ops: neither grammar puts a decorator kind
where they look, and c/cpp are not type-annotation languages.

Several of these differed on clean trees as well, which no sweep of real code
had shown: the previous build read eight hand-built clean texts differently
from the reference (a macro in a union body; `uint_least٣_t`; a macro whose
value ends in U+0085 or U+FEFF; `std::éunique_ptr<Foo>` as a return type; a
single-argument macro written with a form feed or a no-break space), and this
one reads them as the reference does (`kernel-error-tree-parity.test.ts`, each
also with an error after it). Two more questions were asked of the whole
walker: no hash container's order reaches the output (the one `HashMap` it
iterates, the shadow prune's counts, only decides which names to remove), and
no reference path of C or C++ asks the runtime's Unicode tables
(`toUpperCase`, `\p{…}`, `normalize`, `localeCompare`); JavaScript's
whitespace is the fixed list of `util::is_js_space`.

Shapes left deferring: a C++ file with a parse error and a character outside
ASCII (policy). No C file defers for a parse error.

Reference bugs met and kept: none new.

Before `cpp` moves to `All` (when its scanner answers from one character
table): `slice_units_from` in `ccpp/mod.rs`, which cuts an operator name past
its first eight UTF-16 units, must give U+FFFD for a surrogate pair cut in
half, as the reference's `slice` does once stored. No text reaches it while a
C++ file with an error is all ASCII.

## Results for C and C++

All measured on the build of this change (macOS, Apple silicon).

**Parity, real code** (`kernel-parity.mjs --lang c` and `--lang cpp`, then
the emission-order check with the engine's own path over the same files): C,
redis 805 files (158 with an error tree), git 983 (99), protobuf's C 357
(122), FreeRTOS-Kernel 655 (350), curl 1,087 (156), and a few C files in fmt,
json and leveldb: 3,896 files, 888 read from a tree with an error, none
deferred. C++, fmt 73 (23 read from an error tree, 8 deferred), protobuf 985
(193, 3), nlohmann/json 635 (172, 26), leveldb 128 (9, 0), redis 51 (34, 0),
git 7 (2, 1): 1,881 files, 433 read from a tree with an error, 38 deferred,
every one of them a file with a parse error and a character outside ASCII
(the policy): 92% of the C++ files with an error are now read natively. 0
differences, 0 kernel failures, in either compare.

**Parity, damaged and scrambled code** (the eight repositories, seeds 101 and
202 for `--damage 3`, 303 and 404 for `--scramble 10`): 34,661 damaged texts
(46,215 compares with the files as written), 18,641 on a tree with an error;
115,959 scrambled texts, 105,149 on a tree with an error; 0 differences, 0
kernel failures, 0 timeouts, no hang. The C++ texts outside ASCII with an
error defer by policy (1,347 damaged, 13,345 scrambled). Hand-built and
random-token texts, each compared in emission order and each tree compared
with the wasm tree of the pre-parsed text: 7,156 C texts (seed 7) and 7,985
C++ texts with characters outside ASCII, the spaces JavaScript and Rust
disagree on, digits and letters outside ASCII, and the shapes of the table
above; and 16,977 C++ texts of ASCII tokens only (seed 11), since a C++ text
outside ASCII with an error defers: every tree equal, 0 differences, 0
failures, 0 unexpected deferrals. The crash check (the walker fed cut and
damaged files of its own language and another's through `extractFile` in a
child process: redis and protobuf as themselves, fmt as C, redis, flask and
excalidraw as the other): 9,081 cases, 0 crashes, 0 errors that were neither
`defer:` nor `timeout:`; C deferred only the two synthetic deep-nesting cases
(the stack guard).

The harness, `scripts/kernel-parity.mjs`, compared the kernel's result
without extractFromSource's C++ post-step (the methods a file's own macros
define, `cpp-macro-methods.ts`, appended after either extractor) against the
reference's with it; a file that defined such a macro and deferred never met
the compare before. Its kernel arm now takes the same post-step.

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers (kernel and `CODEGRAPH_KERNEL=0`), on one repository per kernel
language, four CFML repositories, the test fixtures and six of the C/C++
repositories above: 37 of 37 graphs identical each way (the C and C++ ones
too: the kernel now reads what it deferred, and reads it as the reference
does). The sweep with every language routed over one repository per
language, against the previous build: per language the same texts, the same
deferrals and the same differences, but for C (23 files of redis `src/` read
from a tree with an error, none deferred, where 23 deferred) and C++ (24 of
fmt read, 8 deferred, where 32 deferred). (Its CFScript row differs on both
builds alike: that sweep reads a `.cfc` file whole, where the engine reads it
in parts.)

**Speed** (medians of five interleaved rounds, whole-folder extraction on the
engine's own path; the machine was shared with another agent's benchmark and
macOS's media analysis, so the absolute numbers carry noise, the arms of a
round equally):

- Error-heavy repositories, this build's kernel arm, the reference arm, and the
  previous build's kernel arm (which deferred every file with an error):
  FreeRTOS-Kernel (C, 350 of 655 files with an error) 2,005 / 2,269 /
  2,834 ms; protobuf `src/` (C++, `.cc` and `.h` read as C++, 130 of 684 with
  an error) 3,203 / 4,119 / 4,139 ms; fmt (C++, 32 of 74 with an error, 8 of
  them outside ASCII and still deferring) 980 / 982 / 1,120 ms.
- Clean path (only the files whose tree is clean), the previous build's kernel
  arm against this one's: redis `src/` (C) 1,005 → 975 ms, fmt 42 → 41 ms,
  leveldb 117 → 117 ms, protobuf `src/` 1,042 → 1,038 ms (C++ now asks every
  text whether it is all ASCII before the parse; that costs nothing measurable).
- Large broken files (three local errors each): C 0.3 / 1.2 / 3.9 MB take
  82 / 320 / 1,069 ms on the kernel arm against 101 / 404 / 1,354 ms for the
  reference; C++ functions 94 / 378 / 1,238 against 137 / 533 / 1,755 ms, C++
  methods 90 / 358 / 1,204 against 131 / 507 / 1,672 ms: linear in the size.

**The review** (a second model, on its own build of this commit after it was
rebased onto the Java change, and on repositories the runs above did not use:
tmux, libuv, jq, curl, kilo, stb; nlohmann/json, leveldb, Catch2, spdlog,
googletest), macOS: `cargo test --release` 95 passed; the kernel suites 32
files, 676 tests. C: 81,944 random-token and hand-built texts, 14,789 damaged
texts (6,375 from a tree with an error), 33,513 texts in the scramble sweep; 0
differences, 0 deferred, every tree equal to the wasm tree. C++: 83,065
random-token and hand-built texts (41,611 deferred by policy), 11,826 damaged
texts (5,079 read from a tree with an error, 1,319 deferred by policy), 23,590
texts in the scramble sweep (9,771 deferred by policy); 0 differences and no
deferral outside the policy. Whole-project graphs against the previous build
with the kernel: 32 of 32 (the C run) and 31 of 31 (the C++ run) identical.
Regression gate (`npm run gate`) on the rebased commit: PASS, 173 projects, 171
growth cases, `expected.json` unchanged. Full suite: 1,030 files passed and 2
skipped, 13,501 tests passed, 0 failed. Whole-folder extraction against the
previous build, which deferred every file with an error (medians of seven
interleaved rounds, node counts equal): redis `src/` 1,896 → 1,584 ms, curl
2,025 → 1,589 ms, libuv 819 → 639 ms, tmux 1,164 → 794 ms; fmt 1,138 → 963 ms,
leveldb 196 → 170 ms, nlohmann/json 4,355 → 3,688 ms, Catch2 1,021 → 784 ms,
spdlog 590 → 436 ms: 13 to 32% less time.

**Windows 11 (ARM64, MSVC), the same commit:** the kernel builds; `cargo test
--release` 95 passed; the kernel suites 31 files, 673 tests; the C/C++,
brace-scope, error-tree and function-pointer test files 228 tests. C against
the reference in emission order: four repositories with damage, 2,693 texts,
1,328 from a tree with an error, and 20,961 random-token and hand-built texts;
C++: four repositories, 3,409 texts (1,467 read from a tree with an error, 316
deferred by policy), and 21,533 texts; 0 differences. `kernel-parity.mjs
--damage 1 --scramble 4` with one seed gives macOS's counts line for line on
the eight repositories (8,377 texts). The full suite: 13,396 tests passed and 6
failed in a run made while the host was under heavy load (71 minutes where a
quiet run takes 35): time limits and daemon hand-over timeouts in five files,
none in code this change touches (`index-command`, `large-file-frameworks`
twice, `large-file-indexing`, `mcp-daemon`, `ui-server-api`); the same five
files run on their own: 134 tests passed, 0 failed.

**Linux (Docker, arm64, `node:22-bookworm`), the same commit**, the first Linux
run of this work, so it covers the Python and Java changes as well: the kernel
builds; `cargo test --release` 95 passed, the panic guard under Linux's
unwinding among them; the kernel suites 31 files, 673 tests; the error-tree and
function-pointer test files 159 tests. `kernel-parity.mjs --damage 1 --scramble
4` with one seed gives macOS's and Windows's counts line for line for Python,
Java, C and C++ (two repositories each). The full suite: 13,489 tests passed
and 2 failed, both `bundle-launcher` tests that call `zip`, which the test
image lacked; with `zip` installed that file passes (8 passed, 3 skipped).

## Go (policy `All`)

tree-sitter-go's scanner asks the platform nothing, so its UTF-16 tree is the
reference's for every text. Go has no branch of its own that tests `hasError`:
the work was the walker read against `languages/go.ts` and every path of
`tree-sitter.ts`, `function-ref.ts` and `tree-sitter-helpers.ts` a Go file
reaches, function by function. Four of the differences it found were on clean
trees, there before the walker read trees with errors (marked *clean* below):
Go names are routinely letters outside ASCII and tree-sitter-go takes
statements at file level, so each of the four is a shape real code can hold.
Every one is pinned in `kernel-error-tree-parity.test.ts`.

| Shape | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)`; every node but the file is a symbol, an import too | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| an `ERROR` child of the file, a block, a struct body | recursed into like any node | `dispatchNode`, `visitFunctionBody` | the same | none |
| a function, method, type or spec named by a zero-width MISSING identifier | `createNode` returns null for an empty name: no node, a function's or a struct's body not walked, an alias's children walked | `createNode`, `extractFunction`, `extractTypeAlias` | the same | none |
| a nested function declaration with an empty name, in a body | `nestedName && nestedName !== '<anonymous>'` is false: no extraction, the declaration walked as any node, its calls the enclosing function's | `visitFunctionBody` | called the extractor, which made no node and walked nothing | an empty name is no name |
| `new( )` or `make()` whose type is a zero-width MISSING node | ``written ? `${builtin}(${written}).${m}` : m``: an empty type is falsy | `extractCall` | wrote `new().Host` | the bare method name |
| a selector callee without a `field` child | `property \|\| field`, else the second named child | `extractCall` | no reference | the fallback (the grammar's `field` is required, so a MISSING node keeps it present) |
| a keyed element (`T{A: f}`), its key or value missing | GO_SPEC's rule names no field: the value is the last named child | `captureFnRefCandidates` | the `value` field first | the last named child |
| an assignment without a `left` | `left` ?? `lhs` ?? `target` ?? the first of two named children | `captureFnRefCandidates` | `left` only | the fallbacks |
| a member value that is a selector without `field` | the first named child, an identifier by its name, else its trimmed text, through the name gate | `normalizeSpecial` | dropped it; and the flush let every dotted name past the gate, where the reference lets a member value (`skipGate`) past | the reference's path; the gate keys on `skipGate` |
| a receiver, a return type or a 2-hop call chain with a letter outside ASCII (`func (sé *Foo)`, `Fooé`, `a.bé.Exec()`) | `/\(\s*(?:[A-Za-z_]\w*\s+)?\*?\s*([A-Za-z_]\w*)/`, `/^[A-Za-z_]\w*$/`, `/^[A-Za-z_]\w*\.[A-Za-z_]\w*$/`: an ASCII `\w` | `getReceiverType`, `extractGoReturnType`, `extractCall` | a Unicode `\w`: `(sé *Foo)` read as the receiver `Foo` where the reference reads `s`, `(s *Fooé)` as `Fooé` where it reads `Foo`, `Fooé` a return type, `a.bé.Exec` a chain (*clean*) | `[A-Za-z0-9_]` |
| U+FEFF or U+0085 in a receiver, a chain, a builtin's type (`new(pkg.\u0085Route)`); both are errors to tree-sitter-go | JavaScript's `\s`: U+FEFF is a space, U+0085 is not | `getReceiverType`, `extractCall`, `goBuiltinNamedType` | the `regex` crate's `\s` and `char::is_whitespace`, the reverse for both | `JS_SPACE_CLASS`, `is_js_space` |
| U+FEFF at the edge of a return type, an import spec, a composite literal's type, an assignment's value | JavaScript's `trim()`, which strips U+FEFF | `extractGoReturnType`, `extractImport`, `extractInstantiation`, `captureFnRefCandidates` | Rust's `trim` | `js_trim` |
| a `{ … }` block right after a function, a method or a `:=` at file level | the value-reference scope takes in its node's next named sibling when it is a `block` | `flushValueRefs` | the scope node alone (*clean*: tree-sitter-go takes statements at file level) | the sibling, walked first |
| a literal receiver of kind `nil_literal` | in `LITERAL_RECEIVER_TYPES` | `extractCall` | not in the list (no kind of tree-sitter-go) | added |
| a generic alias (`type Set[T any] = …`), which this grammar has no rule for | a `type_spec` around an `ERROR`, read as any declaration | `extractTypeAlias` | the same | none |
| template placeholders (`{{.Name}}`), unclosed strings and comments, broken generics, imports and groups | `ERROR` nodes and loose tokens, walked as above | — | — | none |

The keys of the flush's one-reference-per-name rule are now the reference's
strings (`<from>|<name>`, `<from>|<name>|<scope>`) rather than tuples; the two
can differ only for a name holding `|`, which no Go value the capture reaches
holds. A scope node's id is the parser's own on each side, so a name holding
`|` followed by the other side's id could still differ; none can be written.

Which rows a text reaches: each change was set back alone in a build of its
own and the hand-built and random texts below run against it (2,243 texts a
build). The receiver, return-type and chain patterns, JavaScript's `\s` in a
chain and in a builtin's type, the block after a function and the parse
warning each gave 16 to 1,501 differences. The rest gave none, and are the
reference's text kept on reading alone: the empty nested name (error recovery
reads a `func` written in a body as a function literal, so no
`function_declaration` is ever there), the empty builtin type (no text gave a
zero-width MISSING type as the first argument), the missing `field`, the
keyed element's and the assignment's fallbacks, the gate (only the missing
`field` path could make a dotted name without `skipGate`), the trims (a node's
text starts and ends on a token) and `nil_literal`.

Shapes left deferring: none. No Go file defers for a parse error.

Reference bugs met and kept: the receiver pattern's ASCII `\w` stops a
receiver at its first letter outside ASCII, so `func (sé *Foo) M()` is the
method `s::M`, with no `contains` edge from `Foo`, and `func (s *Fooé) N()` is
`Foo::N`, contained by a struct `Foo` if the file has one; a return type or a
2-hop chain with such a letter is no return type and no chain. Both sides now
do this; a fix belongs to both.

### Results for Go

All measured on the build of this change (macOS, Apple silicon); the damaged
and scrambled sweeps and the first random-token seed ran on a build that
differed from it only by four lint fixes with no effect on the result.

**Parity, real code** (`kernel-parity.mjs --lang go`, then the emission-order
check over the same files): gin 99 files (0 with an error tree), cobra 36 (0),
yaegi 1,627 (0), golang/tools 1,984 (25), the Go project 12,263 (188, most
of them its deliberately broken test data), cookiecutter-golang 6
(3: project templates), and two corpora of the `.go` sections of txtar
archives: gopls's marker tests 2,114 (668: code written mid-edit for
completion and diagnostics tests) and the go command's script tests 2,486
(32). Every file compared, none deferred, 0 differences, 0 kernel failures, in
either compare.

**Parity, damaged and scrambled code** (12,309 files: the repositories above
but the Go project's library, plus its `test/` and its parser, syntax and type
checker test data): `--damage 3` with seeds 101 and 202, 73,854 damaged texts
(98,472 compares with the files as written), 36,071 on a tree with an error;
`--scramble 5` with seeds 303 and 404, 123,090 scrambled texts, 123,656 on a
tree with an error (the count includes the files as written); 0 differences, 0
kernel failures, 0 timeouts, no hang. Random-token and hand-built texts with
characters outside ASCII and the characters no clean Go file holds (`$`, `#`,
`@`, `\`, `?`, U+FEFF, U+0085, text/template markers), 47,208 of them over
three seeds: every tree equal to the wasm tree, 0 differences, 0 failures, 0
deferrals. The crash check (the Go walker fed cut and damaged Go, Python, C++,
TypeScript and Java files through `extractFile`): 9,090 cases, 0 crashes, 0
errors that were neither `defer:` nor `timeout:` (two `defer:` per set, the
fuzzer's 20,000-deep parentheses and braces, which the stack guard hands to
the reference).

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers, on one repository per kernel language, four CFML repositories, the
test fixtures, the six Go repositories and the two corpora above: 38 of 38
graphs identical each way (the clean-tree fixes reach no file of them). The
emission-order check with every language routed over one repository per
language: 9,812 files, 0 differences, and per language the same deferrals as
the previous build.

**Speed** (interleaved medians of seven rounds; the machine was NOT idle: load
average 9 to 12 from a virtual machine and other tasks, so these are noisy):

- Clean path against the previous build: gin 146.9 → 147.0 ms, cobra 82.0 →
  78.2 ms, yaegi 3,803 → 3,693 ms. The one clean-path cost the change adds is
  the reference's own lookup of a value-reference scope's next sibling, made
  only in a file that has a constant or variable to read: on a file of one
  constant and 20k / 80k / 160k functions reading it, about 10 / 80 / 100–160
  ms (about 1 µs a function), linear in their number.
- Error files: the Go project's `test/` (3,534 files, 91 with errors) kernel
  arm 1,006 ms, reference 1,606 ms, the previous build's kernel arm (which
  deferred the 91) 827 ms; in the three quietest rounds 813, 1,567 and 824 ms.
  gopls's marker files (2,114 small files, 668 with errors): 233, 284 and 317
  ms; in the quietest rounds 212, 208 and 255 ms: files this small cost the two
  extractors about the same.
- Large broken files (three local errors each, two shapes): 0.3 / 1.2 / 3.9 MB
  take 133 / 464 / 1,428 ms (functions) and 131 / 542 / 1,787 ms (methods) on
  the kernel arm, against 223 / 900 / 2,711 ms and 254 / 977 / 3,406 ms for the
  reference: linear in the size, as the reference's.

**The review** (a second model, on its own build and on repositories the runs
above did not use: go-tools, golangci-lint, viper, chi, zap). The whole walker
was read against `languages/go.ts`, the dispatcher and the body walker branch
by branch, every extractor a Go node reaches, the function-value capture and
its flush, the value-reference flush and the doc-comment lookup, with the
grammar facts checked in tree-sitter-go's node types; no finding. macOS:
`cargo test --release` 95 passed. Random-token and hand-built texts (85 of
them written from the reading, each clean and broken): 83,788, every tree equal
to the wasm tree; `--damage 3`, two seeds: 18,818 texts, 6,952 from a tree with
an error; `--scramble 8`, two seeds: 43,488 texts; 0 differences and 0 deferred
in all three. Whole-project graphs against the previous build with the kernel:
31 of 31 identical. Large files stay linear: 0.3 / 1.2 / 3.9 MB of functions
reading one constant take 82 / 355 / 1,133 ms clean and 108 / 389 / 1,255 ms
broken, methods with calls and function values 192 / 764 / 2,368 ms broken,
about half the reference's time. On that worst case for the next-sibling
lookup (one constant, 37,000 functions, 3.9 MB) it costs about 4% (850 to 867
ms before, 897 to 905 ms after, interleaved).

The change was then rebased by the reviewer onto the C and C++ change (the Go
walker, its fixtures and its alias test byte-identical to the reviewed
commit). On the rebased commit: kernel suites with the alias test 33 files,
719 tests; the regression gate PASS (173 projects, 171 growth cases,
`expected.json` unchanged); the full suite 1,030 files passed and 2 skipped,
13,529 tests passed, 0 failed. Speed against the previous build, on a busy
machine, node counts equal: whole folders, medians of seven interleaved
rounds, go-tools (1,015 files, many of them deliberately broken test data) 848
→ 755 ms and golangci-lint 508 → 473 ms; clean repositories, the kernel's own
time as the minimum over passes alternating between the two builds, gin 162.3
→ 164.0 ms, chi 74.2 → 73.6 ms, zap 112.7 → 107.2 ms, viper 37.5 → 38.5 ms: no
difference outside the noise.

**Windows 11 (ARM64, MSVC), the rebased commit:** the kernel builds; `cargo
test --release` 95 passed; the kernel suites 31 files, 701 tests; the Go and
error-tree test files 54 files, 780 tests. Go against the reference in emission
order: five repositories with damage, 18,576 texts, 12,058 from a tree with an
error (the archive of the repositories carried macOS resource-fork files,
binary text that the sweep read as Go: most of those error trees), and 21,890
random-token and hand-built texts; 0 differences. `kernel-parity.mjs --damage 1
--scramble 4` with one seed gives macOS's counts line for line on four of the
five repositories; the fifth, golangci-lint, holds a symlink loop in its test
data that the sweep's file walk follows to a depth that differs by platform
(one file visited 31 more times on Windows, edges and references equal). The
full suite, run on the commit that stacks the Solidity change and the
ColdFusion routing change on this one (neither touches the Go walker), with the
host quiet: 1,027 files passed and 5 skipped, 13,451 tests passed, 0 failed.

Two timing unit tests that this change does not touch
(`docstring::tests::a_long_run_of_line_terminators_cleans_in_linear_time` and
`solidity::tests::a_long_comment_run_walks_in_linear_time`) exceed their
bounds on this four-core machine when the host is busy: 7 of 8 runs of `cargo
test --release` on this commit in such conditions, none of 12 runs of the
first test alone, none on a quiet host. Their measurement is being made sturdy in a
change of its own.

**Linux (Docker, arm64, `node:22-bookworm`), the same stacked commit:** the
kernel builds; `cargo test --release` 95 passed; the kernel suites 31 files,
722 tests; the error-tree and function-pointer test files 208 tests.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line for Go (two repositories) and, as before, for Python, Java, C and
C++. The full suite: 1,030 files passed and 2 skipped, 13,540 tests passed, 0
failed.

## Objective-C (policy `All`)

tree-sitter-objc's scanner asks the platform nothing, so its UTF-16 tree is the
reference's on every text: `objc` is on `All`. Its walker used to stop the
UTF-8 parse of a file sure to hold an error (`tree::parse_stopping_in_error`)
so that a deferring file cost little; under `All` that early stop is what
`tree::parse` does anyway before the UTF-16 parse, so the walker calls
`tree::parse` and the special entry kept one caller, COBOL (until COBOL moved
to `All` too, and the entry went). Objective-C was
opt-in until now (a quarter to a third of real files have an error, and each
paid a native parse before the wasm one); it is routed by default in the same
change.

The reference's one path for a tree with an error is the hook's second branch
(`holdsBrokenImplementation` / `visitBrokenImplementations` in
`languages/objc.ts`): in a `.mm` file, an `ERROR` node with an
`@implementation` keyword among its children is what the parser left of an
`@implementation` it gave up on (C++ in a method body: a brace initializer, a
lambda), and its methods are read as the class's. A `.mm` reaches the walker
in parts (`objcpp-extractor.ts`) with the `.mm` path, or whole when the
Objective-C++ split finds no C++, and on both the path is live: the real
`.mm` files of Texture and realm-swift hold 20 such parts.

| Shape (in a tree with an error) | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)`; an import node is a symbol | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| an `ERROR` node of a `.mm` holding `@implementation Name … @end` | the first class of that name, else one minted at the keyword and ending at the class's last definition or `@end`; only a `method_definition` of an `implementation_definition` is the class's; an `instance_variables` block inside a class is skipped; then the subtree is scanned for function values from the outer scope | `visitNode` hook, `visitBrokenImplementations` | walked the `ERROR` node like any other: the methods were functions with no owner | `visit_broken_implementations`, a transcription |
| a chained send `[[Foo x] y]` whose inner selector is one zero-width MISSING keyword (`x = [[Foo] go];`) | `innerSelector ? … : methodName`: an empty selector is falsy, the call is `go` | `extractCall` (message branch) | `Foo.().go` | the empty selector falls through |
| an `@interface` with a `compound_statement` child | `resolveBody` takes it as the body to walk | `extractClass` | walked the node | `resolve_body` first, as the reference (no tree seen has one) |
| an `attribute` (`[[nodiscard]]`) as a direct child of a function, method, class or property | a `decorates` reference from the declaration | `extractDecoratorsFor` | none | transcribed (in every tree seen the grammar puts `attribute` under an `attribute_declaration`, so no text reached it); the walk back over preceding siblings needs `decorator`, `annotation` or `marker_annotation`, which this grammar has none of |
| a definition, class, protocol, property, import or enumerator named by a zero-width MISSING identifier | `createNode` returns null for an empty name; a property's hook name `''` stops `??` and the property is skipped | `createNode`, `extractProperty` | the same | none |
| an empty superclass or protocol entry | a reference named `''` | `extractInheritance` | the same | none |
| a declaration with nothing after `=` | `initSignature('')` is undefined | `extractVariable` | `init_signature` | none (fixed for Python) |
| an `ERROR` child of the translation unit, a body, an `@implementation` | walked like any node | `visitNode`, `visitFunctionBody` | `named_children` includes it | none |
| a character outside ASCII in a broken file | positions in UTF-16 columns | — | read through the translated offsets | none |

Read against the reference with no change needed: `createNode` (the
function/method end-line extension never fires: `resolveBody` gives a child),
`extractName` (the selector and unnamed-type hooks with `??` and `if
(hookName)`, the declarator walk, the identifier fallback),
`extractObjcReturnType`, `extractObjcPropertyName` and `extractProperty`,
`extractFunction` / `extractMethod`, `extractInterface`, `extractAggregate`,
`extractEnum` / `extractEnumMembers` (no `class_body` in this grammar),
`extractTypeAlias` (the struct, union and enum paths, `findChildByTypes`),
`extractVariable` (C's declarators plus a bare identifier), `extractImport`
(`/^<|>$/g`, an empty `string_literal`), `extractCall` (the message branch,
the class-message `references` ref, the generic field branch with its literal
receivers, the parenthesized-callee pattern), the function-value capture
(`cFamilySpec` with `selector_expression`, the `rhs` left-hand-side fallback,
the stoplist) and its flush, `getPrecedingDocstring` and `cleanCommentMarkers`
(the walker's own copies, JavaScript's `trim`, `\s` and multiline `^`), and
`extractInheritance` for every kind but `class_interface` (no child kind it
tests exists in this grammar but `field_declaration_list`, whose children it
tests the same way). `paren_conversion` and `lhs_last_name` keep the walker's
private copies, already JavaScript's `\s` and ASCII `\w`. Value reads,
static-member reads and type annotations are not Objective-C's
(`VALUE_REF_LANGS`, `STATIC_MEMBER_LANGS`, `TYPE_ANNOTATION_LANGUAGES`); the
object-literal owners are TypeScript's and JavaScript's. No hash container's
order reaches the output (the walker's maps and sets are read by key), and no
path of the reference asks the runtime's Unicode tables.

Shapes left deferring: none. No Objective-C file defers for a parse error.

Reference bugs met and kept: none new. One trap of the review tools, not of
either extractor: a text whose parse runs past the budget on both arms (a
429-character random-token text runs more than 150 s in the wasm parser and
past 60 s natively) leaves the wasm parser holding the stopped parse, and the
next `parser.parse` resumes it unless `parser.reset()` is called; a harness
that dumps the wasm tree under its own deadline must reset after a stop.

### Results for Objective-C

All measured on the build of this change (macOS, Apple silicon; the machine
was shared with other agents' runs and a virtual machine throughout, load
average 45 to 96, so the speed numbers carry noise, the arms of a round
equally).

**Parity, real code** (`kernel-parity.mjs --lang objc`, then the
emission-order check over the same files, a `.h` as the engine detects it and
a `.mm` on the engine's own path): AFNetworking 74 files (5 read from a tree
with an error), SDWebImage 243 (18), Texture 808 (60, and 264 `.mm`),
asi-http-request 110 (3, pre-ARC), YYKit 250 (53, macros), CocoaLumberjack
211 (12, macros), realm-swift 237 (95, and 50 `.mm`), FLEX 421 (23, 3 `.mm`),
RestKit 258 (27, 1 `.mm`), ShareKit 702 (68, pre-ARC): 3,314 files, 364 read
from a tree with an error, none deferred, 0 differences, 0 kernel failures,
in either compare. The `.mm` files' parts: 343 Objective-C parts (162 with
an error, 20 of them holding an `@implementation` the parser gave up on), all
read; 42 C++ parts (5 with an error), 41 read and 1 deferred (C++ on `Ascii`:
an error and a character outside ASCII); 384 of the 385 parts read natively.

**Parity, damaged and scrambled code** (the ten repositories): `--damage 3`
with seeds 101, 202 and 303, about 29,500 damaged texts (39,447 compares with
the files as written), 11,091 on a tree with an error; `--scramble 15` with
seeds 303 and 404 and `--scramble 40` with seeds 505 and 606, about 163,000
scrambled texts (176,453 compares), 129,294 on a tree with an error; 0
differences, 0 kernel failures, two parse timeouts on each arm (the same
texts), no hang. Random-token and hand-built texts (`@` keywords, selectors,
blocks, the React Native and Foundation macros, C++ in `@implementation`s,
characters outside ASCII and the characters no clean file holds), every
hand-built one as a `.m` and as a `.mm`, 41,977 of them over two seeds, each
tree compared with the wasm tree of the pre-parsed text and each `.mm` also
compared on the engine's path: every tree equal, 0 differences, 0 failures, 0
deferrals. The crash check (the Objective-C walker fed cut and damaged
Objective-C, Objective-C++, C, C++, TypeScript and Python files through
`extractFile` in a child process): 8,712 cases, 0 crashes, 0 errors that were
neither `defer:` nor `timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers, on one repository per kernel language (AFNetworking for
Objective-C), four CFML repositories, the test fixtures and the nine other
Objective-C repositories above, in the default environment (where the previous
build read Objective-C with the reference, it being opt-in there) and with
`CODEGRAPH_KERNEL=0`: 40 of 40 identical each way. The sweep with every language routed over one
repository per language, against the previous build: line for line the same
but for Objective-C (AFNetworking with one damaged copy per file, 26 texts
read from a tree with an error, none deferred, where 26 deferred).

**Speed** (whole-folder extraction on the engine's path, `.m`, `.mm` and `.h`,
medians of five interleaved rounds; this build's kernel / the reference / the
previous build's kernel arm with Objective-C routed by name): realm-swift (95
of 237 files with an error, and 50 `.mm`) 2,423 / 2,936 / 3,482 ms; Texture
2,112 / 2,801 / 2,882; YYKit 964 / 1,455 / 1,357; CocoaLumberjack 347 / 615 /
522; ShareKit 355 / 713 / 437; FLEX 1,054 / 1,798 / 1,109; SDWebImage 593 /
997 / 661; AFNetworking 181 / 398 / 204; asi-http-request 256 / 636 / 369;
RestKit (nine rounds) 452 / 849 / 548. The kernel is 1.21 to 2.48 times as fast
as the reference on all ten. The clean path, the kernel alone over the clean
files of five of the repositories (521 files), best of fifteen passes,
alternated: 268 → 267 ms and 488 → 489 ms. Large broken files (three local
errors each), the kernel arm against the reference: methods of one
`@implementation` 414 / 1,683 / 11,250 ms against 662 / 2,731 / 9,728 ms at
0.3 / 1.2 / 3.9 MB; classes 413 / 1,772 / 6,530 against 1,010 / 3,226 /
15,864 ms; a `.mm` whose `@implementation` the parser gives up on 664 / 2,758 /
7,488 against 1,113 / 4,810 / 16,054 ms. The 3.9 MB methods file is the one
case slower than the reference: its UTF-8 parse never finds every version in
error at a progress report, so it runs to the end (5.7 s) before the UTF-16
parse (5.7 s), where the 1.2 MB file of the same shape stops early; each parse
is linear in the size. The previous build's kernel arm took 13.7 s on it (the
same UTF-8 parse, then a deferral to the reference). Objective-C now parses
every file once, as UTF-16 only, and that file is no longer parsed twice: the
kernel's own time on it went from 5.7 to 3.0 s ("Which parse comes first").

**The review** (a second model, on its own build and on repositories the runs
above did not use: Masonry, fmdb, MBProgressHUD, pop, IGListKit, ReactiveObjC).
The whole change to the walker was read against `languages/objc.ts` and the
reference's class and decorator extractors, the broken-implementation branch
statement by statement; the rest of the walker is the port's, unchanged, and
rests on the sweeps. No finding in the code. One comment was corrected: a file
with an error was parsed twice natively (as UTF-8, then as UTF-16; once, as
UTF-16 only, since "Which parse comes first"); what ended is a file being
parsed by both engines. macOS: `cargo test --release` 95
passed. Random-token and hand-built texts (56 of them written from the
reading, each clean and broken; half run as `.mm`, where the engine's own path
is compared as well): 84,188, every tree equal to the wasm tree; `--damage 3`,
two seeds: 6,073 texts, 2,602 from a tree with an error; `--scramble 8`, two
seeds: 9,179 texts; 0 differences and 0 deferred in all three. Whole-project
graphs against the previous build: 32 of 32 identical.

The change was then rebased by the reviewer onto main (the walker, its
fixtures and its parity test byte-identical to the reviewed commit). On the
rebased commit: kernel suites 33 files, 735 tests. The regression gate
PASS (173 projects, 171 growth cases, `expected.json` unchanged); the full
suite 1,030 files passed and 2 skipped, 13,545 tests passed, 0 failed.
Speed, whole folders on the engine's path, the kernel against the reference,
medians of seven interleaved rounds, node counts equal: IGListKit 336 → 157
ms, ReactiveObjC 289 → 152, Masonry 130 → 81, fmdb 89 → 45, pop 49 → 36,
MBProgressHUD 31 → 17: 1.35 to 2.13 times the reference's speed.

**Windows 11 (ARM64, MSVC), on the commit that stacks the Pascal change on
this one** (it does not touch the Objective-C walker), with the host quiet:
the kernel builds; `cargo test --release` 96 passed; the kernel suites 31
files, 737 tests; the Objective-C, Pascal and error-tree test files 34 files,
621 tests. Objective-C against the reference in emission order: six
repositories with damage, 4,014 texts, 1,730 from a tree with an error, and
22,087 random-token and hand-built texts, half of them as `.mm` with the
engine's own path compared; 0 differences. `kernel-parity.mjs --damage 1
--scramble 4` with one seed gives macOS's counts line for line on all six
repositories. Speed, whole folders on the engine's path, the kernel against
the reference (medians of three passes, arms in turn, twice): 1.7 to 2.3
times the reference's speed (IGListKit 255 ms against 574 ms, ReactiveObjC 229
against 471, Masonry 118 against 219, fmdb 78 against 147, pop 54 against 91,
MBProgressHUD 27 against 51). The full suite: 1,027 files passed and 5
skipped, 13,466 tests passed, 0 failed.

**Linux (Docker, arm64, `node:22-bookworm`), the same stacked commit:** the
kernel builds; `cargo test --release` 96 passed; the kernel suites 31 files,
737 tests; the error-tree and function-pointer test files 223 tests.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line for Objective-C (three repositories, one of them mostly `.mm`)
and, as before, for Python, Java, C, C++ and Go. The full suite: 1,030 files
passed and 2 skipped, 13,555 tests passed, 0 failed.

## Pascal (policy `All`)

tree-sitter-pascal has no external scanner, so its UTF-16 tree is the
reference's on every text. The text the kernel receives is already pre-parsed
(`preParsePascal` runs on the TypeScript side, on both arms), and a Delphi form
(`.dfm`, `.fmx`) never reaches the walker. Pascal is the language where the
mechanism matters most: 24 to 84% of real Pascal and Delphi files have a parse
error on both arms (Delphi syntax the grammar lacks even after preParse), and
until this change each of them deferred after paying a native parse. Pascal is
now routed by default (`DEFAULT_ROUTED`).

The reference reads more of a broken Pascal file than of any other language's:
where its tree has an error, it reads routine headers and their declarations
from the source text (a routine whose header did not parse is a block outside
any routine, or part of the routine above it), and it has its own answers for a
type the grammar swallowed and for a routine's range around an error. None of
that was in the walker, which deferred every such file. Its patterns are
JavaScript's without the `u` flag, so the port spells them out: `\s` is
JavaScript's whitespace, `\w` and `\b` are ASCII, `/i` folds ASCII letters only
(`claſs` and a Kelvin sign match nothing, where the `regex` crate's `(?i)`
would fold them), and `(?!=)` is read by hand.

| Shape (in a tree with an error) | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)` | `extract` | emitted nothing | `no_symbols_warning` (Pascal has no re-export imports: the count is the nodes other than the file) |
| a name in a routine whose header the tree did not parse (a routine that never ends swallows the next) | `pascalScopeAt`: the class, the routine and the declarations of the last routine header of the source text above it, unless the tree's own routine starts after it | parenless names, call chains, `inherited`, assignments learnt, an assignment's target | the tree's routine | `scope_at`, `read_text_routines` |
| a routine's declarations in the text: `a, b: T`, `x := 1`, a type ending in `.` (an empty name), `procedure of object`, comments, a space outside ASCII | `readPascalTextDeclarations`: up to 200 lines or a body, comments blanked, a `matchAll` with a lookahead | the same | — | `read_text_declarations`, `text_declarations` |
| a nested routine in the text, and its outer routine resumed by a less indented section | `readPascalTextRoutines`: indentation in UTF-16 units, the outer routine's names back | the same | — | ported, the locals shared as the reference shares its `Map` |
| a routine's header the tree parsed as a statement (`procedure TFoo.Bar;` inside a broken routine), in each spelling `/i` and `\s` admit | `isPascalHeaderName`: no call, no name read, no chain from it | `visitPascalBlock`, `extractPascalParenlessName`, `pushPascalChainCall` | a call and a read | `is_header_name` at the three sites (the line's leading whitespace remembered per line, so a long line is not read again per node) |
| a type the grammar cannot read that runs into a class, an interface or a helper (`TPercent = 0 .. 100;`) | the last identifier before the `=` that ends the `ERROR` names the type; the declared name stays as an alias; the type starts at its name; its methods are indexed under it | `extractPascalDeclType`, `pascalSwallowedTypeName`, `indexPascalRoutine` | the declared name only | `swallowed_type_name` |
| an implementation whose tree has an error | its range runs from its own header's keyword (not the routine above, which the error ran into) to the body and its `;`; no body joined: not moved, and the declaration keeps its body | `pascalImplementationRange`, `locatePascalRoutine` | the `defProc`'s own range | `implementation_range` |
| a broken routine whose parse holds routines at its own column | they are the unit's routines, extracted after it | `walkPascalRoutine` | nested routines | the rule, columns in UTF-16 units |
| a `declClass` or `declIntf` left outside its `declType` (a member that never ends) | the generic `extractClass` / `extractInterface`: extractName's fallback (`<anonymous>`, a name), the docstring, a class's visibility, every named child walked as the body | `dispatchNode` | deferred | `extract_generic_type` (neither node has a `body` or `name` field; their inheritance, decorator and constructor steps look for kinds this grammar has none of) |
| a `declEnum` through the ladder | `extractEnum` returns at once: no `body` field (this grammar's `declEnum` has no field at all) | `dispatchNode` | deferred on a `body` field | the unreachable deferral removed |
| a bare `inherited` in a routine named by an empty name (`procedure TFoo.;`) | `if (!routine) return null`: no call | `pascalRoutineAround` | `{inherited/0@TFoo}.` | an empty name is none (found by reading; no damaged, scrambled or random text had reached it) |
| `ERROR` children of a section, a class body, a block; MISSING tokens; zero-width names | walked like any node; `createNode` drops an empty name; `uses` still references an empty unit | — | the same | none |
| a character outside ASCII in a broken file | positions in UTF-16 columns | — | read through the translated offsets | none |

Read against the reference with no change needed: `visitPascalNode` and the
generic ladder a Pascal node reaches, `extractPascalUses` / `Const` /
`Inheritance` / `HelperTypes` / `HelperSignature`, the routine index
(`pascalRoutineParams`, `Result`, `DeclaresOverload`, `TypeTokens`,
`RoutineName`, `DeclarationOf`, `TwinImplementations`), `extractPascalDefProc`
and `extractPascalNestedRoutine`, the locals (`pascalRoutineLocals`,
`declarePascalLocal`, `declarePascalInline`, `pascalTypeName`), the calls
(`extractPascalCall`, `ReceiverCalls`, `ParenlessCall`, `ChainLinks`),
`visitPascalBlock`, `pascalNameMode`, `pascalAssignmentTarget`,
`pascalIdentifierPath`, `pascalDataNames`, `learnPascalVariable`,
`flushPascalReads`, the function values (`PASCAL_SPEC`) and the value
references with their Pascal cases. Every truthiness test of a text in these
paths was checked against the walker (the one that differed is in the table).
No hash container's order reaches the output (the one `HashMap` the walker
iterates, the shadow prune's counts, only removes names). A text result type
(`Result` in the text's declarations) is never asked: every scope of the tree
declares `Result` first. No reference change to Pascal extraction landed
after the walker's port (2026-12-01).

Shapes left deferring: none (the arena budget stays). No Pascal file defers for
a parse error.

Reference bugs met and kept: none new.

## Results for Pascal

All measured on the build of this change (macOS, Apple silicon), on a machine
shared with other agents.

**The parse cost, first.** The routing comment of 2026-12-01 said the native
Pascal parse cost 1.35 to 2 times the wasm parse. That was measured on
Windows x64 with MSVC. With clang here the native parse of the same table
is faster than the wasm parse on every file: over the pre-parsed sources of
five repositories (UTF-8, best of three rounds), mORMot2 0.61×, HeidiSQL
0.61×, doublecmd 0.64×, DWScript 0.66×, SynEdit 0.60× the wasm time, the
slowest single file 0.77×. Building the tree-sitter runtime and grammar with
`-DNDEBUG` saves another 5 to 7% natively, runtime-wide, so it is not changed
here. MSVC's code for this grammar's generated lexer (a 2,900-line
`ts_lex_keywords`: case-insensitive keywords) is the likely cause on Windows
and is not measurable on this machine (whole-repository extraction on Windows
ARM64 is measured below). What the error path does cost: the
UTF-8 parse, which only has to say whether the tree is clean, seldom stops
early on Pascal (it stops once every version of the parse is in error, and a
Pascal error is usually recovered by inserting a token): of the files with an
error, mORMot2 21 of 231, HeidiSQL 11 of 61, doublecmd 22 of 225, DWScript
1,451 of 2,100, SynEdit 65 of 107, saving 3 to 15% of that parse. So such a
file paid two native parses, 1.07 to 1.29 times one wasm parse, before the
walk, which is faster than the reference's by more than that. (Under `All`
the UTF-16 tree is the reference's on every text, so an `All` language can
parse UTF-16 only. Pascal now does: every Pascal file is parsed once, and its
files with an error cost the kernel about 30% less; "Which parse comes
first".)

**Parity, real code** (`kernel-parity.mjs --lang pascal`, full objects in
emission order, errors included): SynEdit 246 files (107 with an error tree),
HeidiSQL 258 (61), mORMot2 599 (231), DelphiMVCFramework 1,028 (306),
DWScript 2,493 (2,100), doublecmd 941 (225, Free Pascal and Lazarus), jcl
1,038 (729, heavy conditional compilation), graphics32 444 (218), horse 216
(54): 7,262 files, 4,031 read from a tree with an error, none deferred, 0
differences, 0 kernel failures. Before the generic `declClass` path one
DelphiMVCFramework file deferred; before the source-text paths 140 files of
eight of these repositories differed.

**Parity, damaged and scrambled code** (the nine repositories, `--damage 3
--scramble 7`, seeds 101 and 202): 157,906 texts, 141,818 of them on a tree
with an error (about 43,000 damaged and 100,500 scrambled); 0 differences, 0
kernel failures, 0 timeouts, no deferral, no hang. Hand-built and random-token
texts (`lang-adversarial`, a Pascal profile: the shapes of the table, each
spelling `/i` and `\s` admit or refuse, empty names, characters outside ASCII
at every position class, each with its mutations), three seeds: 77,125 texts,
77,099 with an error, every tree equal to the wasm tree of the pre-parsed text,
0 differences. A build with each ported path switched off in turn: every switch
but two gave differences on the test's shapes, its fixtures or the hand-built
texts; the two that gave none are a text routine's `Result` type, which no
input reaches (every scope of the tree declares `Result` before the text's are
asked), and an empty class name in `inherited`, which neither arm produces.
The crash check (the walker fed cut and damaged files of mORMot2, jcl and
doublecmd, and of flask, redis and excalidraw, as Pascal, through
`extractFile`): 11,817 cases, 0 crashes, 0 errors that were neither `defer:`
nor `timeout:`; the six deferrals are the synthetic deep-nesting cases (the
stack guard).

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers (the default environment and `CODEGRAPH_KERNEL=0`), on one repository
per kernel language, four CFML repositories and the test fixtures: 31 of 31
graphs identical each way; in the default environment, where this build reads
Pascal natively and the previous one with the reference, the eight Pascal
repositories above besides SynEdit: 8 of 8 identical. The sweep with every
language routed over one repository per language: per language the same texts,
deferrals and differences as the previous build, but for Pascal (SynEdit's 45
files with an error read, none deferred, where 45 deferred).

**Speed** (whole-folder extraction on the engine's path, one process per arm
per round, arms interleaved, medians of five rounds; the machine was never
idle: load average 70 to 90 from other agents' work, so absolute times carry
noise, the arms of a round alike):

- Every repository, the engine's path routed by default against the
  reference and against the previous build's kernel arm (which deferred every
  file with an error): DWScript, the most error-heavy (84% of its files), 4,889
  / 8,339 / 8,496 ms; SynEdit 1,369 / 3,118 / 2,372 ms; HeidiSQL 2,409 / 6,023 /
  4,292 ms; mORMot2 6,356 / 11,464 / 13,309 ms; DelphiMVCFramework 3,254 /
  6,519 / 5,325 ms; doublecmd 3,606 / 7,127 / 5,723 ms; jcl 3,905 / 8,015 /
  7,574 ms; graphics32 1,830 / 3,722 / 3,669 ms; horse 405 / 773 / 637 ms: 1.71
  to 2.50 times the reference's speed, 1.57 to 2.09 times the previous kernel
  arm's, node counts equal on the three arms.
- Clean path (only the files whose tree is clean), the previous build's kernel
  arm against this one's: SynEdit 600 → 605 ms, HeidiSQL 907 → 862 ms (no shared
  code moved: `tree.rs` changed by Pascal's policy line alone).

- Large broken files (three local errors each, two shapes, medians of seven
  interleaved rounds): free functions 0.3 / 1.2 / 3.9 MB take 124 / 514 /
  1,968 ms on the kernel arm against 244 / 964 / 3,625 ms for the reference; a
  class's methods 196 / 763 / 2,462 ms against 460 / 1,456 / 4,794 ms: linear
  in the size, as the reference's.

**The review** (a second model, on its own build and on repositories the runs
above did not use: DUnitX, OmniThreadLibrary, pasdoc, Indy). Every line of the
change to the walker was read against the Pascal paths of `tree-sitter.ts`:
the text-header and declaration patterns class by class, the text scopes and
their nesting, the scope lookup, the header-name test at its three sites, the
swallowed type name, the type declaration, the routine walk, the
implementation range and the locate step, chain calls, `inherited`, bare
names, variable learning, assignment targets, and the data-name lookup with an
empty class name. No finding in the code; the routing comment was reworded to
say which compiler each parse cost was measured with. macOS: `cargo test
--release` 96 passed. Random-token and hand-built texts (49 of them written
from the reading, each clean and broken): 83,242, every tree equal to the wasm
tree; `--damage 3`, two seeds: 10,808 texts, 6,050 from a tree with an error;
`--scramble 8`, two seeds: 26,428 texts, 24,469 from a tree with an error; 0
differences and 0 deferred in all three. Whole-project graphs against the
previous build: 30 of 30 identical.

The change was then rebased by the reviewer onto the Objective-C change (the
walker, its fixtures and its parity test byte-identical to the reviewed
commit). On the rebased commit: kernel suites 32 files, 740 tests. The
regression gate PASS (173 projects, 171 growth cases, `expected.json`
unchanged); the full suite 1,030 files passed and 2 skipped, 13,565 tests
passed, 0 failed.
Speed, whole folders on the engine's path, the default route against the
reference, medians of seven interleaved rounds, node counts equal:
OmniThreadLibrary 891 → 380 ms, DUnitX 371 → 194, Indy 2,335 → 1,235, pasdoc
1,098 → 844: 1.30 to 2.34 times the reference's speed.

**Windows 11 (ARM64, MSVC), the rebased commit, with the host quiet:** the
kernel builds; `cargo test --release` 96 passed; the kernel suites 31 files,
737 tests; the Pascal, Objective-C and error-tree test files 34 files, 621
tests. Pascal against the reference in emission order: four repositories with
damage, 5,413 texts, 3,025 from a tree with an error, and 21,615 random-token
and hand-built texts; 0 differences. `kernel-parity.mjs --damage 1 --scramble
4` with one seed gives macOS's counts line for line on all four repositories.
The full suite: 1,027 files passed and 5 skipped, 13,466 tests passed, 0
failed.

**Speed on Windows** (the same machine; whole folders on the engine's path,
the default route against the reference, medians of three passes, arms in
turn, twice): OmniThreadLibrary 663 ms against 1,381 ms, DUnitX 342 against
588, Indy 2,067 against 3,488, pasdoc 1,577 against 1,785: 1.13 to 2.08 times
the reference's speed. pasdoc gains least: its 336 files hold 4,884 symbols
between them, so there is little to walk and the two parses of a file with an
error weigh most (one parse since "Which parse comes first", not measured on
Windows). The parse cost alone was not measured again on Windows, so
the earlier figure for an MSVC build stands as it was measured, on another
machine; whatever the parse costs there, whole-repository extraction on the
default route is faster than the reference on all four.

**Linux (Docker, arm64, `node:22-bookworm`), the rebased commit:** the kernel
builds; `cargo test --release` 96 passed; the kernel suites 31 files, 737
tests; the error-tree and function-pointer test files 223 tests.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line for Pascal (two repositories) and, as before, for Python, Java,
C, C++, Go and Objective-C. The full suite: 1,030 files passed and 2 skipped,
13,555 tests passed, 0 failed. Speed was not measured on Linux.

## Solidity (policy `All`)

tree-sitter-solidity has no external scanner, so its UTF-16 tree is the
reference's for every text. Solidity has no branch of its own that tests
`hasError`, and its walker is the visitNode hook of `languages/solidity.ts`,
the generic ladder, the generic `extractCall` and `extractInstantiation`, the
`modifier_invocation` case of `extractDecoratorsFor` and the body walker. Read
function by function against those (and against `tree-sitter-helpers.ts`;
`function-ref.ts` has no Solidity rules), the walker had no difference on
clean trees. What it lacked were the reference's paths that only a tree with
an error could reach, each of which it deferred with an `unsupported` flag:
they are ported, and the flag is gone.

| Shape | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)`; a pragma is no symbol, an import is one | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| an `ERROR` child of the source unit, a contract body, a function body, a call or a declaration | recursed into like any node | `visitNode`, `visitFunctionBody` | the same | none |
| a contract, library or interface without a `name` field | the hook declines it; `extractClass` / `extractInterface` take it: the name by `extractName` (`<anonymous>` when nothing names it), a docstring, the class's visibility and modifier-invocation calls, then the body's children, or the node's own | hook, `dispatchNode` | deferred | ported. The grammar requires the field, so error recovery puts a MISSING identifier there instead: never met (see below) |
| a declaration in a function body | no hook runs there: a named function or modifier is `extractFunction`'s (never a method), one named by nothing or by an empty MISSING identifier has its children walked, a contract or library is `extractClass`'s, an interface `extractInterface`'s, a struct or an enum mints nothing (neither has a `body` field) | `visitFunctionBody` | deferred | ported; never met (see below) |
| a `variable_declaration` child of a state variable | the fallback all the same: the grammar has no `variable_declarator` | `extractField` | deferred | the fallback |
| an ancestor or an import source found by `descendantsOfType` | the walk passes over a node ending at row 0, column 0 (its start point), with its subtree | hook, `extractImport` | every node | the same rule; only a zero-width node at the very start of the text ends there |
| a heritage list that never closes, an ancestor that is a MISSING identifier | the last identifier, an empty name pushed as it is | hook | the same | none |
| a modifier invocation named by a MISSING identifier, or led by a comment | no `calls` reference | `extractDecoratorsFor` | the same | none |
| a call, an `emit`, a `revert` whose arguments never close; a member call without its property | `function` ?? the first named child; `property` ?? `field` ?? the second named child | `extractCall` | the same | none |
| an import without a source, or with an empty one | the hook declines it: nothing | `extractImport` | the same | none |
| a `new` or call options cut short | `type` ?? `name` ?? the first named child | `extractInstantiation` | the same | none |
| U+FEFF and U+0085 in a parenthesized callee | JavaScript's `\s` | `extractCall` | already JavaScript's | none |
| the language newer than the grammar: file-level events, transient storage, `layout at`, named mapping parameters, `using … global`, Yul built-ins | `ERROR` nodes and loose tokens, walked as above | — | — | none |
| a comment run before a declaration the body walker meets | the run of comment siblings, by `previousNamedSibling` | `getPrecedingDocstring` | the same sibling walk | none: carrying the run as the declaration walk does cost the clean path 2 to 7% (every node of every body), and the walk costs what the reference's does |
| a character outside ASCII in a broken file | positions in UTF-16 columns | — | read through the translated offsets | none |

Shapes left deferring: none. No Solidity file defers for a parse error.

The ported structural paths were never met: the walker was built once with a
line printed on each, and 152,364 texts, real, damaged, scrambled, random and
compositional (declarations put in function bodies, contract bodies,
modifiers, blocks, interfaces and structs, each cut or given a stray token),
reached none of them; a second such build, which also printed every node a
name of no text would have made, saw none in 77,610 texts. A census of the
wasm trees of 11,198 real and compositional texts found no declaration inside a
function body and no declaration without its `name`. Those paths are the
reference's text, not a measured parity.

Reference quirks kept, in those paths: a function named by an empty MISSING
identifier is dropped with its body by the declaration walk, and walked into by
the body walk; a contract with nothing to name it would be a class named
`<anonymous>`.

### Results for Solidity

All measured on the build of this change (macOS, Apple silicon).

**Parity, real code** (`kernel-parity.mjs --lang solidity`, then the
emission-order check over the same files): the Solidity compiler's
repository 7,209 files (942 with an error tree; its syntax tests alone 3,524
and 687), slither 857 (29: its test data, file-level `using` and events,
user-defined operators, `layout at`), v4-core 132 (10: named mapping
parameters, `using … global`), forge-std 53 (1), solmate 59 (0), v3-core 69
(0). Every file compared, none deferred, 0 differences, 0 kernel failures, in
either compare.

**Parity, damaged and scrambled code** (the six repositories, 8,379 files):
`--damage 3` with seeds 101 and 202, 50,274 damaged texts, 26,332 on a tree
with an error; `--scramble 6` with seeds 303 and 404, 100,548 scrambled texts,
100,343 on a tree with an error; 0 differences, 0 kernel failures, 0
timeouts, no hang. Random-token, hand-built and compositional texts (a
Solidity profile of the keywords and punctuation, the characters no clean
Solidity file holds — `#`, a backtick, `\`, `@`, U+FEFF, U+0085 — one text
per doubt of the reading with its mutations, and 6,000 texts that put
declarations where the grammar takes none), 155,168 over two seeds: every
tree equal to the wasm tree, 0 differences, 0 failures, 0 deferrals. A
deliberately broken build (Rust's whitespace in the parenthesized-callee
pattern, the visibility trim and the event signature trim) gave 15
differences on one seed's texts, all from the callee pattern: no text reached
the other two. The crash check (the Solidity walker fed cut and damaged
Solidity, Java, TypeScript, C++ and Python files through `extractFile`):
10,899 cases, 0 crashes, 0 errors that were neither `defer:` nor `timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers, on one repository per kernel language, four CFML repositories, the
test fixtures and the five Solidity repositories above: 36 of 36 graphs
identical each way. The emission-order check with every language routed over
one repository per language: 9,812 files, 0 differences, and per language the
same deferrals as the previous build.

**Speed** (interleaved medians of five rounds; the machine was NOT idle, load
average 10 to 36 from other work, so these are noisy):

- Clean path against the previous build: v3-core 18.2 → 17.8 ms, solmate
  33.5 → 33.4 ms; the kernel alone (best of 25 passes over the folder, eleven
  rounds, arms alternated) v3-core 19.1 → 19.1 ms, solmate 35.4 → 35.9 ms,
  1,557 clean files of the compiler's semantic tests 115.7 → 113.0 ms.
- Error files: the compiler's syntax tests (687 of 3,524 files with errors)
  kernel arm 215 ms, reference 342 ms, the previous build's kernel arm (which
  deferred the 687) 276 ms; the whole compiler repository (942 of 7,209)
  527 ms, 903 ms and 660 ms; v4-core (10 of 132) 82 → 69 ms against the
  previous kernel arm.
- Large broken files (three local errors each, two shapes): 0.3 / 1.2 / 3.9 MB
  take 68 / 261 / 614 ms (one contract of functions) and 61 / 264 / 757 ms
  (many contracts) on the kernel arm, against 129 / 447 / 1,517 ms and
  149 / 580 / 2,007 ms for the reference.

**The review** (a second model, on its own build and on repositories the runs
above did not use): all of the Solidity walker against `languages/solidity.ts`
(the hook, the name, signature and visibility helpers, the import hook), the
dispatcher and the body walker branch by branch, and the generic function,
method, class, interface, field, variable, type-alias, call, instantiation,
import and decorator extractors as far as a Solidity node takes them. The
grammar facts the reading relies on were checked in the grammar's own symbol
table. No hash container, no regular expression and no case mapping is in the
walker; every trim is JavaScript's. The review raised no finding. The generic
class and interface paths and the body walker's declarations are ported by
reading alone: neither the coding agent's instrumented builds (about 230,000
texts) and its census of real trees, nor the reviewer's hand-built texts
written to provoke them, produced a declaration inside a function body or a
declaration without its name. They replace the walker's old answer to such a
shape, which was to hand the whole file back.

The reviewer's own build and repositories the runs above did not use
(openzeppelin-contracts, solady, aave-v3-core, solhint, safe-smart-account),
macOS: random-token and hand-built texts (88 of them written from the reading,
each clean and broken) 83,870, every tree equal to the wasm tree; `--damage
3`, two seeds, 8,179 texts, 3,393 from a tree with an error; `--scramble 8`,
two seeds, 18,558 texts; 0 differences and 0 deferred in all three.
Whole-project graphs against the previous build, one repository per language
and the five above: 31 of 31 identical.

The change was then put on main and on the timing-tests change by the reviewer
(the shared test file, the changelog and the document merged keeping every
language; the walker's two linear-time tests are the timing change's, with
this change's one assertion that the broken comment run is read; the rest of
the walker, its fixtures and its parity test are the reviewed commit's, byte
for byte). This change was checked as the third of seven changes stacked on
main in the order they land (the small-stack test, the timing tests, Solidity,
Nix, COBOL, Erlang, the parse-once change): each layer on its own tree, and
the whole on the head of the stack. On this change's own tree, macOS: the
build and the kernel build are clean; `cargo test --release` 96 passed; the
kernel suites 32 files, 761 tests passed. On the head of the stack, macOS: the
regression gate (`npm run gate`) PASS (173 projects, 171 growth cases,
`expected.json` unchanged); the full suite 1,030 files passed and 2 skipped,
13,672 tests passed, 0 failed. Speed on macOS, whole folders on the engine's
path, the default route against the reference (medians of seven interleaved
rounds, node counts equal): aave-v3-core 78.6 → 34.7 ms,
openzeppelin-contracts 275 → 152 ms, safe-smart-account 25.5 → 11.1 ms, solady
664 → 320 ms, solhint 14.2 → 5.1 ms: 1.80 to 2.78 times the reference's speed.

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
844 tests passed; the error-tree test file and the four languages' own test
files 9 files, 366 tests passed. Solidity against the reference in emission
order: two repositories with damage, 645 texts, 229 from a tree with an error,
and 21,932 random-token and hand-built texts; 0 differences.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line on both repositories. Speed there, the default route against the
reference (medians of three passes, arms in turn, twice): safe-smart-account
40.2 → 17.8 ms, solhint 25.3 → 8.9 ms: 2.26 to 2.84 times the reference's
speed. The full suite: 1,027 files passed and 5 skipped, 13,573 tests passed,
0 failed.

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed, and none of 30 further runs
on a busy machine failed; the kernel suites 31 files, 844 tests passed; the
error-tree and function-pointer test files 330 tests passed.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line on 23 repositories (two each of Solidity, Nix, COBOL, Erlang,
Python, Java, Go, C, C++ and Pascal, three of Objective-C). The full suite:
1,030 files passed and 2 skipped, 13,662 tests passed, 0 failed. Speed was not
measured on Linux.

## Nix (policy `All`)

tree-sitter-nix's scanner asks the platform nothing (it reads strings, paths
and comments by their ASCII delimiters), so its UTF-16 tree is the
reference's for every text. Nix was routed by default already, and the walker
already took its tree from `tree::parse`: what changed is that a file whose
tree has an error is read instead of deferred. Nix has no branch of its own
that tests `hasError`, reads no source text with a pattern, and reaches no
generic extractor: `languages/nix.ts` sets every node-type list empty, so a
Nix node either is claimed by the extractor's `visitNode` hook (a `binding`,
a `function_expression`, an `inherit` or `inherit_from`, an
`apply_expression`) or is walked child by child. The work was the hook read
against the walker function by function, and every generic path a Nix node
can reach (`dispatchNode`'s branches that test a node type rather than a
type list, `createNode`, the function-value capture and the value-reference
flush, which Nix has neither of, and `extract`'s parse warning) checked to be
unreachable or the same. One difference was found: the parse warning.

| Shape (in a tree with an error) | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)`; every node but the file is a symbol, an import too | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| an `ERROR` child of a set, a `let`, a list, an application, the file | the hook claims nothing: walked child by child | `dispatchNode` | the same | none |
| a binding whose attribute path is a zero-width MISSING node or only spaces (`= 1;`) | `if (!name) return false`: the binding is walked as any node | the hook | the same | none |
| a binding without a value (`a = ;`: a zero-width MISSING value) | `initSignature('')` is undefined: a variable with no signature | the hook, `initSignature` | `init_signature` returns `None` for an empty text | none |
| a binding with no value child at all | `expression` \|\| `value` \|\| `namedChild(1)`, else not claimed | the hook | the same fallbacks, the same `false` | none |
| a dotted, quoted or interpolated key cut by an error (`a. = 1;`, `${x} = …`) | the attribute path's trimmed text is the name | the hook | the same | none |
| a function binding whose body is missing (`f = x: ;`), formals that never close | the last named child is the body; the parameters are the text before it, trimmed, one `:` dropped; an empty parameter text is no parameter | `getCurriedParamsAndBody` | the same, the fallthrough included | none |
| a comment between a curried `x:` and its body, beside an error | the parameters are the source up to the body, so the comment stays in them and the `:` is kept | `getCurriedParamsAndBody` | the same | none |
| `inherit ;`, `inherit (x) ;`, `inherit (x a;`, a comment in the list | the first `inherited_attrs` names variables, an empty text none; every other named child is walked, every `inherited_attrs` skipped | the hook | the same | none |
| `import ;`, `import (./a.nix`, `import ./a.nix {` | the direct callee's trimmed text; the argument through `argument` \|\| `namedChild(1)`, through parentheses, quotes stripped, a static path only | `getDirectCalleeName`, `getStaticImportPath` | the same | none |
| a callee whose text is empty | `getCalleeName` gives `''`, which is falsy: no `calls` reference, no `callPackage` import | the hook | `callee_name` gives `None` for an empty text | none |
| an application inside an `ERROR` | `isCalleeOfParent` reads `node.parent`, an `ERROR`: not a callee, so the reference is made | the hook | the walker's own ancestor path (the nodes it descended through), which is the chain `.parent` walks | none |
| `isExported` of a binding inside an `ERROR` inside a set | the walk to the root sees the set | `isReturnedAttrsetMember` | the same walk over the ancestor path | none |
| a module list with a broken entry (`imports = [ ./a.nix $ ]`) | each `path_expression` entry whose trimmed text is a static path | the hook | the same | none |
| an unclosed string, indented string, interpolation or comment that runs to the end of the file | one node to the end, walked as any node | — | — | none |
| a character outside ASCII in a broken file; U+FEFF and U+0085 in a key or a path | positions in UTF-16 columns; `trim()` and `\s` are JavaScript's | `getNodeText(…).trim()`, `isStaticProjectPath` | read through the translated offsets; `js_trim` and JavaScript's `\s` were the walker's already | none |

Read against the reference with no change needed: `createNode` (an empty
name, the id, the qualified name from the functions on the stack, the end
position), the file node, the hook's four branches line by line,
`unwrapVariableExpression`, `getCalleeName`, `getDirectCalleeName`,
`isStaticProjectPath` (its `\s` is JavaScript's list), `getStaticImportPath`
(both quotes ASCII, so the length test is the same in bytes and in units),
`isReturnedAttrsetMember` (`let_expression`'s `body`, the `binding` and
`formals` stops, the four set kinds, `let_attrset_expression` not among
them), `getCurriedParamsAndBody`, `formatFunctionSignature`,
`inheritedAttrs`, `isCallPackageName`, `getFirstApplyArgument` and
`emitFileImport` (`sliceUnits` and `slice_utf16` cut before a pair at unit
100 alike). No hash container is iterated, no path asks the runtime's
Unicode tables, and no reference path reads the source text with a pattern.
The walker has no `unwrap` or index a broken tree can reach: every child is
read through an `Option`, and its two slices (a node's text, a level's
parameters from its start to its body's) are between offsets of one tree.

Shapes left deferring: none. No Nix file defers for a parse error.

Reference bugs met and kept: none new (the quirks the port already preserves,
such as a comment in an `inherit` list minted as a variable, are listed at
the top of `nix.rs` and in `nix-kernel-port-checklist.md`).

### Results for Nix

All measured on the build of this change (macOS, Apple silicon).

**Parity, real code** (`kernel-parity.mjs --lang nix`, then the emission-order
check over the same files): nix-darwin 232 files (0 with an error tree), the
Nix implementation 757 (56 counting the copies its symlinks make, 1,419
files: its language tests, `parse-fail-*` among them), rnix-parser 169 (29:
its parser's error tests), nixfmt 205 (15: its invalid-input tests), nil 45
(19: its parser's error tests), alejandra 515 (11), nixvim 1,364 (1), devenv
489 (1), sops-nix 30 (0), rust-overlay 957 (0). Every file compared, none
deferred, 0 differences, 0 kernel failures, in either compare.

**Parity, damaged and scrambled code** (the ten repositories, 5,425 files
counting the symlinked copies): `--damage 3` with seeds 101 and 202, 32,550
damaged texts, 14,099 compares on a tree with an error; `--scramble 11` with
seeds 303 and 404, 119,350 scrambled texts, 116,185 compares on a tree with an
error (both counts include the files as written); 0 differences, 0 kernel
failures, 0 timeouts, no hang. Random-token and hand-built texts (70 written
from the reading, each mutated; Nix's tokens, keywords, paths, URIs, strings
and interpolations, the characters no clean Nix file holds, U+FEFF, U+0085 and
characters outside ASCII), 52,491 of them over two seeds, 52,331 with an error:
every tree equal to the wasm tree, 0 differences, 0 failures, 0 deferrals. The
crash check (the Nix walker fed cut and damaged Nix, Python and C files
through `extractFile`): 5,688 cases, 0 crashes, 0 errors that were neither
`defer:` nor `timeout:` (two `defer:` per set, the fuzzer's deep parentheses
and braces, which the stack guard hands to the reference; two parse timeouts
of C headers read as Nix).

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers, on one repository per kernel language, four CFML repositories and the
test fixtures (31 of 31 identical each way) and on the ten Nix repositories
(10 of 10 identical each way). The emission-order sweep with every language
routed over one repository per language: the same texts, deferrals and
differences per language as the previous build, line for line.

**Speed** (interleaved medians of seven rounds, three arms: this build's
kernel, the reference, the previous build's kernel, which deferred every file
with an error; the machine was NOT idle, load average 66 falling to 13 over
the runs, so these are noisy):

- Error files: the Nix implementation (757 files, 28 of its own with errors)
  kernel 48.9 ms, reference 153.3 ms, previous kernel 51.4 ms; rnix-parser
  (169 files, 29 with errors) 106.4 / 364.7 / 110.3 ms; nil (45 files, 19 with
  errors) 4.3 / 9.5 / 6.5 ms.
- Clean path against the previous build (no shared code changed): nixvim
  255.2 -> 255.5 ms, nix-darwin 54.8 -> 54.2 ms, rust-overlay 2,114 -> 2,108 ms.
- Large broken files (three bindings without a value each, two shapes): 0.3 /
  1.2 / 3.9 MB take 107 / 406 / 1,305 ms (applications) and 98 / 387 /
  1,256 ms (curried functions with formals and module lists) on the kernel arm,
  against 306 / 1,233 / 4,270 ms and 249 / 1,012 / 3,512 ms for the reference:
  linear in the size (3.8x and 3.2x, 3.95x and 3.24x for 4x and 3.25x).

**The review** (a second model, on its own build and on repositories the runs
above did not use): the whole Nix walker against `languages/nix.ts` (bindings,
curried parameters, `inherit`, applications, `import` and `callPackage`,
static paths, the walk of a returned attribute set), `createNode`, the generic
dispatch ladder (no Nix kind reaches a row of it) and the condition of the
warning. The walker keeps the chain of ancestors itself where the reference
reads `.parent`; that is exact, because every `.parent` the reference reads
starts at a node of non-zero width. The review raised no finding.

The reviewer's own build and repositories the runs above did not use
(home-manager, nixos-hardware, disko, devshell, flake-parts), macOS:
random-token and hand-built texts (145 of them written from the reading)
87,718, every tree equal to the wasm tree; `--damage 3`, two seeds, 39,743
texts, 13,294 from a tree with an error; `--scramble 8`, two seeds, 89,802
texts, 78,504 from a tree with an error; 0 differences and 0 deferred in all
three. Whole-project graphs against the previous build, one repository per
language and the five above: 31 of 31 identical.

The change was then put on the stack by the reviewer (the shared test file,
the changelog, the policy table and the document merged keeping every
language; the walker, its fixtures and its parity test are the reviewed
commit's, byte for byte). This change was checked as the fourth of seven
changes stacked on main in the order they land (the small-stack test, the
timing tests, Solidity, Nix, COBOL, Erlang, the parse-once change): each layer
on its own tree, and the whole on the head of the stack. On this change's own
tree, macOS: the build and the kernel build are clean; `cargo test --release`
96 passed; the kernel suites 32 files, 792 tests passed. On the head of the
stack, macOS: the regression gate (`npm run gate`) PASS (173 projects, 171
growth cases, `expected.json` unchanged); the full suite 1,030 files passed
and 2 skipped, 13,672 tests passed, 0 failed. Speed on macOS, whole folders on
the engine's path, the default route against the reference (medians of seven
interleaved rounds, node counts equal): devshell 28.4 → 8.7 ms, disko
97.1 → 30.2 ms, flake-parts 32.1 → 10.2 ms, nixos-hardware 155 → 56.1 ms,
home-manager 1,516 → 505 ms: 2.76 to 3.26 times the reference's speed.

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
844 tests passed; the error-tree test file and the four languages' own test
files 9 files, 366 tests passed. Nix against the reference in emission order:
four repositories with damage, 3,945 texts, 1,467 from a tree with an error,
and 23,859 random-token and hand-built texts; 0 differences.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line on all four repositories. Speed there, the default route against
the reference (medians of three passes, arms in turn, twice): devshell
44.6 → 12.7 ms, disko 149 → 40.0 ms, flake-parts 57.9 → 14.5 ms,
nixos-hardware 251 → 80.9 ms: 3.10 to 3.99 times the reference's speed. The
full suite: 1,027 files passed and 5 skipped, 13,573 tests passed, 0 failed.

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed, and none of 30 further runs
on a busy machine failed; the kernel suites 31 files, 844 tests passed; the
error-tree and function-pointer test files 330 tests passed.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line on 23 repositories (two each of Solidity, Nix, COBOL, Erlang,
Python, Java, Go, C, C++ and Pascal, three of Objective-C). The full suite:
1,030 files passed and 2 skipped, 13,662 tests passed, 0 failed. Speed was not
measured on Linux.

## COBOL (policy `All`)

tree-sitter-cobol's scanner answers its character questions (`iswspace`,
`towlower`, `towupper`) from tables taken from the wasm runtime
(`cg_wctype.h`), so its UTF-16 tree is the reference's on every text. COBOL
has no branch of `tree-sitter.ts` of its own: every type list of
`languages/cobol.ts` is empty, so a COBOL file is the file node, the
`visitNode` hook and the generic walk over named children (no kind of the
grammar is one the dispatch ladder names: `assignment_expression`,
`function_signature`, `export_statement`, `impl_item` and the instantiation
kinds are none of its symbols), and nothing in the hook tests
`hasError`. The walker's parse used to stop as soon as it was sure to hold an
error (`tree::parse_stopping_in_error`), and it now takes `tree::parse`, whose
UTF-8 parse stops the same way under `All`. The text both arms parse is
`preParse`'s (the free-format shift by 7 columns with `CGWIDE`, the periods
of single-line SQL includes), applied on the TypeScript side; no COBOL result
reads the text as written. The work was the walker read against the hook and
`createNode`, function by function, with one question: what does each step do
with an `ERROR` node, an absent field, and a zero-width MISSING node, whose
text is empty.

| Shape (in a tree with an error) | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)`; every node but the file is a symbol, a `COPY` import too | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| an `ERROR` child of the root, a program, a division, a paragraph's statements, an `IF` | recursed into like any node; a `COPY`, `EXEC`, `PERFORM`, `CALL`, `GO TO` or write inside it is read, from the open paragraph | `visitNode`, `collectRefs` | the same | none |
| an `ERROR` entry in a run of data entries (working storage, a record) | skipped, not walked: `items[i]` is null for every kind but `data_description`, so a `COPY` inside it is never seen | `walkDataEntries` | the same | none |
| a section or paragraph header inside an `ERROR` | no node; its statements stay with the open paragraph | `collectRefs` | the same | none |
| a header without its period, or with JavaScript's spaces in it (U+FEFF, U+0085) | `trim()`, `/\.$/`, the first piece of `split(/\s+/)` | `headerName` | `js_trim`, `is_js_space` | none |
| a data item named by a zero-width MISSING node, a `FILLER` in any case | `!item.name` and `/^FILLER$/i` (ASCII folding): no node, after the level has closed the open items | `walkDataEntries` | the same order | none |
| a level number that is MISSING or not a number | `parseInt('')` is NaN, read as level 1 | `walkDataEntries` | `parse_int` gives `None`, read as 1 | none |
| `PROGRAM-ID.` without a name, or a name that is only quotes and a period | the empty name is no module; the program's children are walked under the file | `programName`, `visitNode` | the same | none |
| `COPY` without a book, `CALL ''`, `PERFORM` or `GO TO` without a target, a write without a target | an empty name: no node, no reference (`createNode`, `addRef`) | `handleCopy`, `collectRefs`, `emitWriteRefs` | the same | none |
| an `EXEC` block that never reaches `END-EXEC`, or holds stray tokens | the CICS and SQL patterns over its text: ASCII `\b` and `/i`, JavaScript's `\s`, the first data item of a name for a target | `handleExec`, `derefSameFileValue` | the same patterns, an index of the first data item of each upper-cased name | none |
| a free-format file whose first marker line is broken; a file with no marker | preParse decides on the text; both arms parse its output | `preParse` | the same text, handed over by the route point | none |
| a character outside ASCII in a broken file | positions in UTF-16 columns | — | read through the translated offsets | none |

Reading found no difference on clean trees: the port already spelled every
pattern with JavaScript's classes (ASCII `\b` and `/i` folding as `[Xx]`
classes, `\s` as JavaScript's spaces, `trim()` as `js_trim`, `parseInt` with
its whitespace and sign), and its one hash container, the index of the first
data item of each name, is only read by key. `derefSameFileValue` compares
names upper-cased (`toUpperCase`, Rust's `to_uppercase`): a table of the
runtime, so no test pins a name outside ASCII there.

Shapes left deferring: none. No COBOL file defers for a parse error.

Reference bugs met and kept: none new (the quirk list of
`docs/design/cobol-kernel-port-checklist.md` stands; a broken entry of a data
run hides a `COPY` written inside it, on both sides).

### Results for COBOL

All measured on the build of this change (macOS, Apple silicon).

**Parity, real code** (`kernel-parity.mjs --lang cobol`, then the
emission-order check over the same files), files read from a clean tree /
from a tree with an error: CardDemo 105 / 1, cics-genapp 33 / 11, CobolCraft
201 / 67 (GnuCOBOL free format and its code-generation templates), proleap's
NIST and dialect corpus 441 / 388, mapa's parser test corpus (CICS, SQL,
DL/I) 172 / 183, koopa's parser test corpus 229 / 287, dbb-zappbuild 6 / 7,
beg-cobol 51 / 67 (free format), cobol-check 56 / 22, cobol-unit-test 16 / 11,
COBOL-Roguelike 14 / 29, cobol-programming-course 13 / 19, gnucobol 3 / 7:
2,439 files (`.CBL` and `.CPY` among them), 1,093 read from a tree with an
error, none deferred, 0 differences, 0 kernel failures, in either compare.

**Parity, damaged and scrambled code** (the thirteen repositories):
`--damage 3` with seeds 101, 202 and 505, 21,951 damaged texts (29,268
compares with the files as written, 19,328 of them on a tree with an error);
`--scramble 25` with seeds 303 and 404, 121,950 scrambled texts (126,828
compares with the files as written, 121,864 of them on a tree with an
error); 0 differences, 0 kernel failures, 0 timeouts, no hang. Random-token
and hand-built texts (fixed and free format, copybooks, `EXEC` blocks,
characters outside ASCII and the spaces JavaScript and Rust disagree on,
names that upper-case into ASCII such as `ſ`, `ı`, `ß`), 61,081 of them over
two seeds, each tree compared with the wasm tree of the preParsed text: every
tree equal, 0 differences, 0 failures, 0 deferrals. The crash check (the
COBOL walker fed cut and damaged COBOL, Python, Pascal and C files through
`extractFile`): 9,837 cases, 0 crashes, 0 errors that were neither `defer:`
nor `timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build in
the default environment (where the previous build did not route COBOL and
this one does), and with `CODEGRAPH_KERNEL=0`: one repository per kernel
language, four CFML repositories, the test fixtures and the COBOL
repositories above, 44 of 44 graphs identical each way. The emission-order
check with every language routed over one repository per language: per
language the same deferrals as the previous build, but for COBOL (CardDemo's
one file with an error read, where it deferred), and no difference but the
one fmt file both builds show.

**Speed** (whole-folder extraction on the engine's path, medians of five
interleaved rounds; the machine was shared with macOS's media analysis):

- Routed against the reference, this build's kernel arm / the reference /
  the previous build's kernel arm (which deferred every file with an error),
  in ms: mapa 103 / 234 / 228, cobol-check 17 / 45 / 40, cobol-unit-test
  33 / 127 / 132, COBOL-Roguelike 15 / 49 / 47, cobol-programming-course
  25 / 92 / 101, beg-cobol 52 / 142 / 140, CardDemo 152 / 951 / 161,
  CobolCraft 148 / 740 / 308, proleap 2,550 / 14,392 / 8,776, cics-genapp
  39 / 167 / 116, koopa 3,102 / 18,250 / 11,142, dbb-zappbuild 18 / 82 / 75,
  gnucobol 9 / 28 / 31: 2.26× to 6.26× the reference's speed. The five
  repositories of small files that were 0.84× to 0.91× while a file with an
  error deferred are 2.26× to 3.79×.
- A file with an error is parsed twice natively (UTF-8, then UTF-16): 25% to
  67% of the files of these repositories (1% of CardDemo's). Timed alone, its
  UTF-8 parse is at most 45% to 63% of the kernel's time on those files (the
  time to defer them under `Defer`, which parses to the end where `All` may
  stop early): the cost is in the whole-folder times above, which are
  2.26× to 6.26× the reference's.
- Large broken files (three local errors each, two shapes, best of seven):
  0.3 / 1.2 / 3.9 MB take 67 / 235 / 806 ms (paragraphs) and 47 / 180 /
  594 ms (data items) on the kernel arm, against 296 / 689 / 2,443 ms and
  380 / 1,307 / 4,358 ms for the reference: linear in the size.
- Clean path against the previous build (no shared code moved; nine rounds):
  gin 126.7 → 118.1 ms, gson 268.8 → 273.5 ms, within the noise.

**The review** (a second model, on its own build and on repositories the runs
above did not use): the whole COBOL walker against `languages/cobol.ts`
(programs, the procedure division's sections and paragraphs with their rebuilt
extents, the data entries nested by level number, `COPY`, the three `EXEC`
patterns and the lookup of a data item's `VALUE`, write references),
`createNode`, `extract` and the dispatch ladder (the grammar's kinds were
checked against every kind the generic extractor names: none reaches a row).
No finding in the walker. Two findings elsewhere, both fixed before this pull
request: the rewritten routing test had dropped its "routed by name"
assertions and had none for the kill switch (it now asserts the kill switch
alone and with every language named, the default route and the route by name,
each for a clean and a broken file), and the document gave a wrong symbol
count.

The reviewer's own build and repositories the runs above did not use (the CICS
banking sample, superbol-studio, openjensen, COBOL-katas, COBOL-Examples,
cobol-samples, zopeneditor-sample, zECS, cobol-on-wheelchair: 357 files),
macOS: random-token and hand-built texts (2,459 of them built from the
reading: about 180 texts, each as written, broken at its end, at its start, as
CRLF, behind characters outside ASCII and with a broken line put in at four
places) 174,336, every tree equal to the wasm tree; `--damage 3`, two seeds,
2,841 texts, 2,105 from a tree with an error; `--scramble 8`, two seeds, 6,426
compares, 6,025 on a tree with an error; 0 differences and 0 deferred in all
three. Whole-project graphs against the previous build in the default
environment, one repository per language and the nine above: 35 of 35
identical.

The change was then put on the stack by the reviewer (the shared test file,
the changelog, the policy table, the routing comment and the document merged
keeping every language; the deep-nesting test's set emptied and the helper
without a caller deleted, as said above; the walker, its fixtures and its
parity test are the reviewed commit's, byte for byte). This change was checked
as the fifth of seven changes stacked on main in the order they land (the
small-stack test, the timing tests, Solidity, Nix, COBOL, Erlang, the
parse-once change): each layer on its own tree, and the whole on the head of
the stack. On this change's own tree, macOS: the build and the kernel build
are clean; `cargo test --release` 96 passed; the kernel suites 32 files, 813
tests passed. On the head of the stack, macOS: the regression gate (`npm run
gate`) PASS (173 projects, 171 growth cases, `expected.json` unchanged); the
full suite 1,030 files passed and 2 skipped, 13,672 tests passed, 0 failed.
Speed on macOS, whole folders on the engine's path, the default route against
the reference (medians of seven interleaved rounds, node counts equal):
COBOL-Examples 41.4 → 11.5 ms, COBOL-katas 43.3 → 17.3 ms, the CICS banking
sample 416 → 98.7 ms, cobol-on-wheelchair 12.0 → 3.2 ms, cobol-samples
34.5 → 7.7 ms, superbol-studio 149 → 59.6 ms, zECS 97.9 → 20.8 ms,
zopeneditor-sample 43.9 → 7.8 ms: 2.50 to 5.63 times the reference's speed
(openjensen, the ninth, was not timed: one of its files is a link to a path
outside the repository, which the timing tool does not skip).

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
844 tests passed; the error-tree test file and the four languages' own test
files 9 files, 366 tests passed. COBOL against the reference in emission
order: nine repositories with damage, 1,422 texts, 1,048 from a tree with an
error, and 67,173 random-token and hand-built texts; 0 differences.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line on all nine repositories. Speed there, the default route against
the reference (medians of three passes, arms in turn, twice): the CICS banking
sample 555 → 146 ms, COBOL-Examples 64.6 → 16.5 ms, COBOL-katas 59.6 → 22.6
ms, cobol-on-wheelchair 16.6 → 4.5 ms, cobol-samples 43.2 → 10.7 ms,
superbol-studio 204 → 82.0 ms, zECS 126 → 30.7 ms, zopeneditor-sample
57.8 → 11.5 ms: 2.49 to 5.03 times the reference's speed. The full suite:
1,027 files passed and 5 skipped, 13,573 tests passed, 0 failed.

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed, and none of 30 further runs
on a busy machine failed; the kernel suites 31 files, 844 tests passed; the
error-tree and function-pointer test files 330 tests passed.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line on 23 repositories (two each of Solidity, Nix, COBOL, Erlang,
Python, Java, Go, C, C++ and Pascal, three of Objective-C). The full suite:
1,030 files passed and 2 skipped, 13,662 tests passed, 0 failed. Speed was not
measured on Linux.

## Erlang (policy `All`)

tree-sitter-erlang's scanner asks the platform nothing, so its UTF-16 tree is
the reference's for every text. Erlang has no branch of its own that tests
`hasError`, and every symbol-bearing form goes through the language's
`visitNode` hook: the work was the walker read against `languages/erlang.ts`
and every path of `tree-sitter.ts`, `function-ref.ts` and
`tree-sitter-helpers.ts` an Erlang node reaches, function by function, with
the grammar's node kinds checked against every kind those paths test (only
language-gated paths name one). Two differences came out of the reading; the
sweeps found none.

| Shape (in a tree with an error) | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)`; the module's namespace and an import are symbols | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| a `record_decl` inside a function clause or a macro replacement | the body walker hands it to `extractStruct`, which makes nothing of a declaration without a `body` field and returns: none of it is walked | `visitFunctionBody`, `extractAggregate` | walked it | not walked. No text reaches it: `-record(r, {…})` in a clause parses as a negated call of `record`, and 5,655 texts built to nest a form in a clause or a replacement, the sweeps below and the random texts never put a whole form there; kept as the reference's text |
| a `fun_decl` in the same places | `extractName` finds no name (no `name` field of its own, no identifier-like kind in this grammar): walked like any node, its calls the enclosing function's | `visitFunctionBody` | the same | none |
| an `ERROR` child of the file, a clause, an attribute, a record | recursed into like any node; the hook runs on every node the dispatcher walks, none in a body | `dispatchNode`, `visitFunctionBody` | the same | none |
| a clause, record, field, type, macro or module named by a zero-width MISSING atom | `createNode` returns null for an empty name; `handleFunDecl` returns before it | erlang.ts | the same | none |
| a broken clause between two clauses of one function; a clause whose arguments never close | merged into the last function made when name and arity match, else a function of its own | `handleFunDecl` | the same | none |
| `-export` / `-import` with an empty or malformed arity (`f/`, `/1`, `f/x`) | the arity's text as written (`name/` for an empty one); a missing `fun` skipped | `moduleExports` | the same | none |
| `fun f/`, `fun m:f/`, remote calls with an empty module or function | the texts as written, empty ones included; a `fun` without an atom name, a non-atom module other than `?MODULE`: nothing | `extractCall` (erlang) | the same | none |
| `?` alone, `-behaviour()`, a gen_server target macro defined as `''` | a reference named `''`; an empty target is no target | `extractCall`, `handleBehaviour`, `resolveErlangGenServerTarget` | the same | none |
| an application term with a hole (`[kernel, , stdlib]`) | each atom of the list, empty ones skipped | `handleAppResourceTuple` | the same | none |
| headers, escripts, `.app` and `.app.src` files with errors | the same paths; an application tuple only as a direct child of `source_file` (an `ERROR` root is not one) | `visitNode` hook | the parent's kind as the walk passes it | none |
| characters outside ASCII, U+FEFF and U+0085 in a signature, an include, a docstring | `\s` and `trim()`: JavaScript's | `collapseWs`, `extractImport`, `getPrecedingDocstring` | `is_js_space`, `js_trim` | none |

No difference on clean trees came out of the reading: the patterns the
reference applies (`/^'([\s\S]*)'$/`, `/\.app(?:\.src)?$/i`, `/\.erl$/`,
`/\s+/g`, `trim()`) were already ported by their full character classes, no
hash container's order reaches the output, and no Erlang path asks the
runtime's Unicode tables.

Shapes left deferring: none. No Erlang file defers for a parse error.

Reference bugs met and kept: none new. One known one (checklist Q1) met the
sweeps: `languages/erlang.ts` keeps a file's export set and last function in
module state keyed by its path, and a damaged or scrambled copy is extracted
under its file's path, so the reference read every copy after the first with
the stale facts of the file before it. `scripts/kernel-parity.mjs` now
extracts a small file under another path before each Erlang reference
extraction, and the reference reads each copy as an index reads a file.
Without it, two damaged copies of each of cowboy's and recon's files gave 57
differences in 627 compares, every one the reference's stale facts; with it,
none.

### Results for Erlang

All measured on the build of this change (macOS, Apple silicon).

**Parity, real code** (`kernel-parity.mjs --lang erlang`, then the
emission-order check over the same files): cowboy 193 files (0 with an error
tree), ejabberd 404 (0), erlang_ls 277 (15: its diagnostics fixtures), recon
16 (1), elvis 5 (0), emqx 2,545 (13: syntax newer than the grammar), the
Erlang/OTP tree 4,318 (69: compiler, linter and preprocessor test data), and
the Erlang Language Platform's test projects 475 (15). Every file compared,
none deferred, 0 differences, 0 kernel failures, in either compare.

**Parity, damaged and scrambled code** (5,688 files of the repositories above
but emqx): `--damage 3` with seeds 101 and 202, 34,128 damaged texts (45,504
compares with the files as written), 16,156 on a tree with an error;
`--scramble 10` with seeds 303 and 404, 113,760 scrambled texts, 109,331 on a
tree with an error (the count includes the files as written); 0 differences, 0 kernel failures, 0 timeouts, no hang.
Random-token and hand-built texts (modules, headers, escripts, `.app` and
`.app.src` files; characters outside ASCII, U+FEFF, U+0085, `$`, `?`, `#`),
42,227 over two seeds and 1,110 more from the hand-built ones alone: every
tree equal to the wasm tree, 0 differences, 0 failures, 0 deferrals. The
crash check (the Erlang walker fed cut and damaged Erlang/OTP and ejabberd
files, and Python and C files, through `extractFile`): 7,056 cases, 0
crashes, 0 errors that were neither `defer:` nor `timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers, on one repository per kernel language, four CFML repositories, the
test fixtures and seven Erlang corpora (OTP's `stdlib` and `compiler`): 38 of
38 graphs identical each way. The every-language sweep over one repository
per language: the same counts, deferrals and differences per language as the
previous build (its CFScript row differs on both alike, as noted above).

**Speed** (interleaved medians of five rounds, whole-folder extraction on the
engine's path; load average 4 to 7 from other tasks):

- Error files: Erlang/OTP's `lib/stdlib/test` (195 files, 19 with an error,
  among them the linter's and the preprocessor's) kernel arm 786 ms,
  reference 1,371 ms, the previous build's kernel arm (which deferred the 19)
  910 ms.
- Clean path against the previous build: cowboy 211.0 → 208.4 ms, ejabberd
  627.8 → 630.0 ms (no shared code changed).
- Large broken files (three local errors each, two shapes, best of seven):
  0.3 / 1.2 / 3.9 MB take 101 / 420 / 1,299 ms (functions) and 82 / 340 /
  1,127 ms (records and macros) on the kernel arm, against 153 / 634 / 1,904
  ms and 107 / 414 / 1,376 ms for the reference: linear in the size, as the
  reference's.

**The review** (a second model, on its own build and on repositories the runs
above did not use): the whole Erlang walker against `languages/erlang.ts`
(functions merged per name and arity, the spec and the docstring above a
function, the export set, records, types, macros, behaviours, the application
term) and against the generic paths an Erlang node reaches: the import
extractor with its fallbacks, the Erlang branch of the call extractor, the
gen_server target lookup, the body walker, and the generic name and struct
extractors for a function or a record nested in a body. The walker passes
parents down and looks a top-level form's previous sibling up by index where
the reference asks tree-sitter; both are exact for nodes of non-zero width,
which every such read starts from. The review raised no finding.

The reviewer's own build and repositories the runs above did not use (rebar3,
ra, ranch, mochiweb, meck: 524 files), macOS: random-token and hand-built
texts (1,010 of them built from the reading: about 110 texts, each as written,
broken at its end, at its start, as CRLF, behind characters outside ASCII and
with a broken form put in at four places) 120,089, every tree equal to the
wasm tree; `--damage 3`, two seeds, 3,892 texts, 1,665 from a tree with an
error; `--scramble 8`, two seeds, 9,432 compares, 8,247 on a tree with an
error; 0 differences and 0 deferred in all three. Whole-project graphs against
the previous build, one repository per language and the five above: 31 of 31
identical.

The change was then put on the stack by the reviewer (the shared test file,
the changelog, the policy table and the documents merged keeping every
language; the walker, its fixtures and its parity test are the reviewed
commit's, byte for byte). This change was checked as the sixth of seven
changes stacked on main in the order they land (the small-stack test, the
timing tests, Solidity, Nix, COBOL, Erlang, the parse-once change): each layer
on its own tree, and the whole on the head of the stack. On this change's own
tree, macOS: the build and the kernel build are clean; `cargo test --release`
96 passed; the kernel suites 32 files, 839 tests passed. On the head of the
stack, macOS: the regression gate (`npm run gate`) PASS (173 projects, 171
growth cases, `expected.json` unchanged); the full suite 1,030 files passed
and 2 skipped, 13,672 tests passed, 0 failed. Speed on macOS, whole folders on
the engine's path, the default route against the reference (medians of seven
interleaved rounds, node counts equal): meck 45.8 → 22.1 ms, mochiweb
128 → 63.6 ms, ra 387 → 210 ms, ranch 88.9 → 45.6 ms, rebar3 655 → 349 ms:
1.84 to 2.07 times the reference's speed.

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
844 tests passed; the error-tree test file and the four languages' own test
files 9 files, 366 tests passed. Erlang against the reference in emission
order: five repositories with damage, 1,949 texts, 830 from a tree with an
error, and 40,056 random-token and hand-built texts; 0 differences.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line on all five repositories. Speed there, the default route against
the reference (medians of three passes, arms in turn, twice): meck 70.2 → 30.0
ms, mochiweb 195 → 89.1 ms, ra 653 → 318 ms, ranch 156 → 71.4 ms, rebar3
1,085 → 558 ms: 1.94 to 2.34 times the reference's speed. The full suite:
1,027 files passed and 5 skipped, 13,573 tests passed, 0 failed.

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed, and none of 30 further runs
on a busy machine failed; the kernel suites 31 files, 844 tests passed; the
error-tree and function-pointer test files 330 tests passed.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line on 23 repositories (two each of Solidity, Nix, COBOL, Erlang,
Python, Java, Go, C, C++ and Pascal, three of Objective-C). The full suite:
1,030 files passed and 2 skipped, 13,662 tests passed, 0 failed. Speed was not
measured on Linux.

## Rust (policy `Ascii`)

tree-sitter-rust's scanner asks the platform about characters, so its UTF-16
tree is the reference's only for an all-ASCII text: `rust` is on `Ascii`, the
second language after C++. A Rust file with a parse error and a character
outside ASCII still defers, with the ordinary `defer:` message; every other
Rust file is read natively. Rust has no branch of its own that tests
`hasError`: the work was the walker (`rustlang.rs`) read against
`languages/rust.ts`, `languages/rust-macro-calls.ts` (token by token: the
reading of an expression macro's flat token tree, which a broken file is
where to find unclosed groups, stray tokens and MISSING delimiters in) and
every path of `tree-sitter.ts`, `function-ref.ts` and
`tree-sitter-helpers.ts` a Rust node reaches, function by function. Three of
the differences it found were on clean trees, there before the walker read
trees with errors (marked *clean* below). Every one is pinned in
`kernel-error-tree-parity.test.ts`.

| Shape | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)`; every node but the file is a symbol, an import too | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| an `impl` of a zero-width MISSING type (`impl { fn m(&self) {} }`) | `getReceiverType` gives `''`, which is falsy: no receiver, so a function (or, in a trait, a method qualified by the stack) | `extractFunction`, `extractMethod` | `Some("")`: a method qualified `::m` | the walker split into `extract_function` / `extract_method` as the reference has them, an empty receiver no receiver |
| a function written in a body with an empty name (`fn () { … }`) | `nestedName && nestedName !== '<anonymous>'` is false: walked as any node, its calls the enclosing function's | `visitFunctionBody` | called the extractor, which made no node and walked nothing | an empty name is no name |
| a function with no name at all inside a trait or with a receiver | `extractMethod` makes a method named `<anonymous>`; `extractFunction` makes none and walks the body | `extractMethod`, `extractFunction` | skipped both | the reference's two paths (the grammar's `name` is required, so a MISSING node keeps it present: kept as the reference's text) |
| the value block of a `let X = { … };` at file level (or of a `const X = { … };`, which has no type) | the value-reference scope takes in its node's next named sibling when it is a `block`, and a variable's scope node is its identifier | `flushValueRefs` | the scope node alone (*clean*: the grammar takes a `let` at file level) | the sibling, walked first |
| a path value whose last segment is a raw identifier with a capital (`run(m::r#Foo)`) | `/^(?:r#)?[a-z_]/`, which `r#Foo` passes (`r` is a lowercase letter) | `normalizeSpecial`, `captureValue` (rust-macro-calls.ts) | stripped the `r#` first and refused `Foo` (*clean*) | the pattern as written: the first character in `[a-z_]` |
| a return type or a `use` path with an extra colon (`-> a:::B`, `use a:::self`) | `split('::').pop()`, left to right: `:B`, `:self` | `extractRustReturnType`, `emitRustUseBindingRefs` | `rsplit("::")`, from the right: `B`, `self` | `split("::").last()` |
| U+FEFF or U+0085 in a chained call's inner callee (`Foo/*\u0085*/::new().bar()`: *clean*, in a comment; between tokens either character is an error to tree-sitter-rust, so such a text defers), a Tauri attribute's path | `.replace(/\s+/g, '')`, `.replace(/\s/g, '')`: JavaScript's `\s`, U+FEFF yes, U+0085 no | `extractCall`, `extractDecoratorsFor` | `char::is_whitespace`, the reverse for both | `is_js_space` |
| the same characters at the edge of an import's statement, a `use` path, a type name, a return type, an assignment's right side, a macro's path segment | JavaScript's `trim()` | `extractImport`, `emitRustUseBindingRefs`, `extractInstantiation`, `extractRustReturnType`, `captureFnRefCandidates`, `rustMacroArgRefs` | Rust's `trim` | `js_trim` (no text reaches it today: a node's text starts and ends on a token) |
| a supertrait bound whose type is a zero-width MISSING node (`trait T: for<'a> {}`, `trait T: +< asfor<'a> + {}`; found by the review) | `if (typeName && posNode)`: an empty name is falsy, no reference | `extractInheritance` | an `extends` reference named `''` | no reference for an empty name, for all three bound kinds (a `generic_type` bound with a MISSING type was not found in 200,000 random bound texts) |
| an assignment without a `left` field; an enum variant without a `name` field | `left ?? lhs ?? target ??` the first of two named children; each identifier-like child, else the variant's own text | `captureFnRefCandidates`, `extractEnumMembers` | the field only | the fallbacks (the grammar requires both fields: not reachable today) |
| `isAsync`, a literal receiver, `isInsideClassLikeNode`, a value-read target's parent | a direct `async` child; `nil_literal` in the list; `enum_member` class-like; `union:` no target scope | `rustExtractor.isAsync`, `extractCall`, `createNode`, `captureValueRefScope` | `false` always; without `nil_literal`; without `enum_member`; with `union` | the reference's text (none reachable: the grammar nests `async` in `function_modifiers`, has no `nil_literal`, never pushes a member, and no variable is made inside a union) |
| an `ERROR` child of the file, of a block, of an impl's or a trait's body | recursed into like any node | `dispatchNode`, `visitFunctionBody` | the same | none |
| an expression macro whose token tree never closes, holds a stray token, an empty argument or a MISSING delimiter | read by its children whatever they are, the first and the last left out as delimiters | `rustMacroArgRefs` and its scan | the same, token by token | none |
| a declared macro (`macro_rules!`) with a broken rule | `declaresCodeArguments` over every child of every rule | `rustDeclaredExpressionMacros` | the same | none |
| a struct literal's anonymous class body (`findAnonymousClassBody`) | a `class_body` or `declaration_list` child of a `struct_expression` | `dispatchNode`, `visitFunctionBody` | not looked for | none: the grammar's `struct_expression` holds a name and a `field_initializer_list`, and error recovery puts nothing else there but an `ERROR` |
| a Rust text with an error and a character outside ASCII | — | — | defers (`Ascii`) | none |

Shapes left deferring: a Rust file with a parse error and a character
outside ASCII (policy).

Reference bugs met and kept: none new. `isAsync` is dead code (the walker
keeps the reference's reading of it), and a type alias still references
nothing (the shared code reads a `value` field, Rust's is `type`), as listed
at the top of `rustlang.rs`.

### Results for Rust

All measured on the build of this change (macOS, Apple silicon).

**Where the errors are.** Clean Rust parses clean: ripgrep (105 files),
tokio (816) and actix-web (329) have no file whose tree has an error, and
diesel has 4 of 984. The files with errors are generated code and test
inputs: wasm-bindgen 1,595 of 2,462 (web-sys's generated bindings declare
foreign types, `pub type AbortController;` in an `extern` block, newer syntax
than the grammar's), rust-analyzer 282 of 1,518 (its parser's test data, with
deliberate errors), and the Rust compiler's `tests/ui` (parser, macros,
async-await) 708 of 1,932. Of those 2,589 files 2,523 are all ASCII and now
read natively (97%); 66 still defer by policy (wasm-bindgen 18,
rust-analyzer 15, the compiler's tests 33).

**Parity, real code** (`kernel-parity.mjs --lang rust`, then the
emission-order check over the same files): ripgrep 105 files (0 read from a
tree with an error), tokio 816 (0), diesel 984 (4), rust-analyzer 1,518
(267, 15 deferred), wasm-bindgen 2,462 (1,577, 18 deferred), actix-web 329
(0), the compiler's `tests/ui` 1,932 (675, 33 deferred); every deferral a
file with a parse error and a character outside ASCII. 0 differences and 0
kernel failures in the emission-order check. `kernel-parity.mjs` reports one
file of the compiler's tests, `parser/survive-peano-lesson-queue.rs`, a
clean tree with an expression nested 1,800 calls deep: the reference's
JavaScript stack overflows on it (`Maximum call stack size exceeded`) and
the kernel reads it whole, on the previous build as on this one.

**Parity, damaged and scrambled code** (the seven corpora, 8,147 files):
`--damage 3` with seeds 101 and 202, 48,882 damaged texts (65,176 compares
with the files as written), 28,731 read from a tree with an error, 6,470
deferred by policy (and 3 whose text the store keeps as a stand-in, which
both builds hand to the reference); `--scramble 10` with seeds 303 and 404, 162,940 scrambled
texts, 90,975 read from a tree with an error, 76,854 deferred by policy; 0
differences, 0 kernel failures, 0 timeouts, no hang, but for damaged copies
of the file above on which the reference's stack overflows (one copy with
seed 101, two with seed 202). Random-token and hand-built texts (the
characters JavaScript and Rust disagree on, raw identifiers, broken token
trees, `macro_rules!`, route macros, missing receivers and names), 62,193
over two seeds: every tree read through the policy equal to the wasm tree,
0 differences, 0 failures, 0 deferrals outside the policy. The crash check
(the Rust walker fed cut and damaged Rust, Go and C++ files through
`extractFile`): 7,893 cases, 0 crashes, 0 errors that were neither `defer:`
nor `timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers, on one repository per kernel language, four CFML repositories and
the test fixtures: 31 of 31 graphs identical each way; with the kernel, the
seven Rust repositories above: 7 of 7 identical (the kernel now reads what
it deferred, and reads it as the reference does). The every-language sweep
over one repository per language: the same counts, deferrals and
differences per language as the previous build (its CFScript row differs on
both alike, as noted above).

**Speed** (interleaved medians of seven rounds, whole-folder extraction on
the engine's path; load average 3 to 12 from other tasks):

- Error files, this build's kernel arm, the reference arm, and the previous
  build's kernel arm (which deferred every file with an error): wasm-bindgen
  (1,595 of 2,462 files with an error) 2,000 / 2,859 / 2,830 ms (2,039 against 2,859 in a run of its own); the
  compiler's `tests/ui` (708 of 1,932) 318 / 641 / 379 ms; rust-analyzer (282
  of 1,518) 1,641 / 3,308 / 1,770 ms.
- Clean path against the previous build (`rust` now asks every text whether
  it is all ASCII before the parse): ripgrep 221.8 → 222.7 ms, tokio 696.2 →
  695.7 ms (no shared code changed).
- Large files (best of seven, the kernel's arm against the reference's; three
  shapes, each clean and broken; all ASCII): functions calling each other,
  broken with three local errors, 84 / 335 / 1,079 ms at 0.3 / 1.2 / 3.9 MB
  against 155 / 563 / 1,829 ms; one impl of methods, broken the same way, 74 /
  294 / 960 against 145 / 526 / 1,700 ms; one function whose body is a single
  `match` of many arms and ends in an error, 89 / 356 / 1,146 against 135 /
  525 / 1,730 ms. Linear in the size (3.98 to 4.02 times the time for 4 times
  the size, 3.22 to 3.27 for 3.25), as the reference's. The clean twins take
  61 / 244 / 784, 54 / 213 / 691 and 57 / 228 / 730 ms: a broken file costs
  its second, UTF-16 parse.

**The review** (a second model, on its own build and on repositories the runs
above did not use): the Rust walker against `languages/rust.ts` and the paths
of the generic extractor a Rust node reaches (the ladder of node kinds,
functions and methods, the body walker, value references and their scope,
static member references, the generic variable fallback), and the lines this
change touches in the macro reader. One finding, fixed before this was pushed:
a supertrait bound whose type is a zero-width missing node behind a
higher-ranked `for<...>` (`trait X: for<'a> m::Y<'a> + for<'b> {}`) made an
`extends` reference with an empty name, where the reference, which tests the
name for truthiness, makes none. Three such shapes are pinned. The stack's
Windows run then found one of this change's own tests failing there: its
repair of a fixture's text matched a line end, and a CRLF checkout left the
text broken. The repair no longer depends on line ends, and the test now fails
by name when a repair matches nothing; the engine was not involved.

The reviewer's own build and repositories the runs above did not use (serde,
axum, clap, regex, syn, rustfmt: 3,377 files), macOS, on the fixed commit:
random-token and hand-built texts (484 of them built from the reading) 100,535
over two seeds, every tree equal to the wasm tree where read; `--damage 3`,
two seeds, 25,953 texts, 8,361 from a tree with an error; `--scramble 8`, two
seeds, 27,854 compares on a tree with an error; 0 differences in all three.
Whole-project graphs against the previous build, one repository per language
and five of the six above: 31 of 31 identical. The sixth, rustfmt, could not
be indexed by either build: its import tests sent the resolver's `use` lookup
into a loop that never ended, which this review run found and #3611 fixed
first.

The change was then put on main as it stands after #3611 and #3619 by the
reviewer (the changelog and the document merged; everything else is the
reviewed commit's, byte for byte). This change was checked as the first of
three changes stacked on main in the order they land (Rust, CFScript and
CFQuery, the TypeScript and JavaScript family): each layer on its own tree,
and the whole on the head of the stack. The regression gate, the sweeps
against the reference, the speeds and, on Windows, the kernel's build and its
own tests were measured on the stack as first built. After them its head
changed in test files only: the two test corrections the reviews of the Rust
change and of the TypeScript and JavaScript change name, and #3619 on main
(the query pool's test file, which this stack's full Windows run had shown
failing there when run on its own). No source file differs, so those
measurements stand; on the commits that land, each layer's own tree was run
again on macOS and every suite on the three platforms. On this change's own
tree, macOS: the build and the kernel build are clean; `cargo test --release`
99 passed; the kernel suites 32 files, 876 tests passed. On the head of the
stack, macOS: the regression gate (`npm run gate`) PASS (174 projects, 171
growth cases, `expected.json` unchanged); the full suite 1,031 files passed
and 2 skipped, 13,818 tests passed, 0 failed. Rust against the reference
there, full objects in emission order: 30,258 random-token and hand-built
texts (the reviewer's 484 among them), every tree equal to the wasm tree where
read, 0 differences; `kernel-parity.mjs --damage 1 --scramble 4` over axum,
regex, serde and syn, 3,522 compares, 2,170 of them on a tree with an error, 0
differences; the same sweep over one repository of each language landed before
(Python, Java, Go, C, C++, Objective-C, Pascal, Solidity, Nix, COBOL, Erlang),
0 differences. Speed on macOS, whole folders on the engine's path, the default
route against the reference (medians of seven interleaved rounds, node counts
equal): serde 268 → 135 ms, regex 1,013 → 559 ms, syn 551 → 280 ms, axum
332 → 171 ms, clap 646 → 406 ms (1.59 to 1.98 times the reference's speed).

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
966 tests passed; the error-tree test file and the languages' own test files
87 files, 1,194 tests passed. Rust against the reference in emission order:
axum, regex, serde and syn with damage, 3,462 texts, 1,032 from a tree with an
error, and 30,258 random-token and hand-built texts; 0 differences.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line on all four repositories. Speed there, the default route against
the reference (medians of three passes, arms in turn, twice): serde 316 → 159
ms, regex 1,221 → 617 ms, syn 718 → 340 ms, axum 419 → 198 ms (1.98 to 2.12
times). The full suite: 1,028 files passed and 5 skipped, 13,719 tests passed,
0 failed; `query-pool.test.ts` on its own, three runs, 51 of 51 tests each.

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
966 tests passed; the error-tree and function-pointer test files 452 tests
passed. `kernel-parity.mjs --damage 1 --scramble 4` with one seed gives
macOS's counts line for line on axum, regex, serde and syn, and on the 23
repositories of the languages landed before; 0 differences. The full suite:
1,031 files passed and 2 skipped, 13,808 tests passed, 0 failed. Speed was not
measured on Linux.

## CFScript and CFQuery (policy `All`)

`cfscript` and `cfquery` are the script and query parts of a ColdFusion
file: the CFML extractor (`cfml-extractor.ts`) reads the tag markup itself and
hands a grammar a bare-script file whole, each `<cfscript>` body and the tag
expressions as `cfscript`, and each `<cfquery>` body as `cfquery`; one walker,
`cfscript.rs`, reads both (cfquery as a dialect that maps only calls and
instantiations). Both scanners answer their character questions (`iswspace`,
`iswalpha`, `iswalnum`, `towlower`, `towupper`; nothing else of the C library)
from tables taken from the wasm runtime (`cg_wctype.h`, compiled into
`cg_cfscript_scanner.c` and `cg_cfquery_scanner.c`), and the shipped
`tree-sitter-cfquery.wasm` is built from the same patched scanner the kernel
compiles, so the UTF-16 tree is the reference's on every text. A part with an
error is common here: the CFML extractor cuts script out of markup, CFML is
older than the grammar, and the part a broken template makes is broken too.

Neither language has a branch of `tree-sitter.ts` that tests `hasError`; the
CFML extractor's answers to a broken template (`closeUnclosedScriptBlocks`,
an overrun body, a `cf_script_content` under an `ERROR`) decide which parts
there are, on both arms alike, before either extractor is called. The work was
the walker read against `languages/cfscript.ts`, `languages/cfquery.ts` and
every path of `tree-sitter.ts` a part reaches, function by function, with the
grammars' node kinds checked against every kind those paths test: of the
inheritance clauses only `component_attribute` exists, of the decorator kinds
only `decorator`, and no kind the generic paths name for another language
(`class_heritage`, `macro_invocation`, `impl_item`, `navigation_suffix`,
`class_body`, the C declarators) is a symbol of either grammar. Two
differences came out of the reading; the sweeps found none.

| Shape (in a tree with an error) | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)`; every node but the file is a symbol, an import too. A cfquery part never makes one, so every broken query part carries the warning, which the CFML extractor turns into the file's `partial_parse` warning | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| decorators error recovery leaves before a declaration (`@a @b.c function f() {}` in an `ERROR`) | `extractDecoratorsFor` walks back over the previous named siblings while they are decorators, nearest first, after the declaration's own | `extractDecoratorsFor` | deferred the part (`cfscript shape outside the ported surface`) | the run of decorators before each child carried by the child scan, as the comment run is (no walk back per declaration) |
| an `ERROR` child of the script, a component body, a function body, a query | recursed into like any node: calls, includes, functions and components inside it are read | `dispatchNode`, `visitFunctionBody` | the same | none |
| a function, a method, a component member or a property named by a zero-width MISSING node | `createNode` returns null for an empty name, and a function's body is not walked | `createNode`, `extractFunction`, `extractProperty` | the same | none |
| a declarator without a name or without a value, a function value that never closes | `name` and `value` read through `childForFieldName`; an empty name mints nothing, the initializer is still walked; an empty initializer has no signature | `extractVariable` (TS/JS branch) | `Option`s, the same; `init_signature` | none |
| imports and includes with nothing to import (`import ;`, `import com.foo.;`, `include ;`, `include template=;`, `cfinclude( template = )`) | the hook returns null for an empty or non-literal module name, and `extractImport` returns | `extractImport`, cfscript hook | the same | none |
| `createObject` with a missing argument, key or type, in any case | the arguments as written (`type` undefined against null), ASCII-folded keys, `COMPONENT_PATH` | `cfmlCreatedComponent` | the same | none |
| a member call with a MISSING property, a broken scope chain, a construction without a constructor | `property ?? field ??` the second named child; the scope pattern with ASCII `/i` and `\w`; `new` with no constructor names its first named child | `extractCall`, `extractInstantiation` | the same | none |
| component attributes without a value, `extends`/`implements` in any case | the first identifier and the first other named child, ASCII-folded label, quotes and JavaScript's spaces trimmed | `extractInheritance` | the same | none |
| object literals with broken members, a key that is `<anonymous>` or empty | `extractObjectLiteralFunctions` with the key as the name: `<anonymous>` walks the body with no node, an empty name mints nothing and walks nothing | `extractVariable`, `extractObjectLiteralFunctions` | the same | none |
| CFML tags, unterminated strings and comments in a script part | `ERROR` nodes and loose tokens, walked as above | — | — | none |
| a character outside ASCII in a broken part | positions in UTF-16 columns | — | read through the translated offsets | none |
| U+FEFF and U+0085 in an include, a receiver, a callee in parentheses, an attribute | JavaScript's `\s` and `trim()` | cfscript.ts, `extractCall` | `is_js_space`, `js_trim` | none |

Reading found no difference on clean trees: every pattern the reference
applies was already ported by its full character classes (`COMPONENT_PATH`'s
ASCII `\w` and `$`/`-`, the scope-prefixed receiver's ASCII `/i`, the
parenthesized callee with JavaScript's `\s`, `/^styled\b/` and the Vue signal
with an ASCII `\b`), no hash container's order reaches the output (the one
`HashSet` the walker iterates, the later-export names, is only read by key;
`looks_like_vue_store_file` counts distinct matches), and the names compared
lowercased (`template`, `cfinclude`, `createobject`, `type`, `component`,
`extends`, `implements`) hold no letter whose lowercase is ASCII from outside
ASCII but `k` (U+212A KELVIN SIGN), which none of them has, so no result here
depends on the runtime's case tables. The walker's carried parents and comment
and decorator runs are exact on a tree with an error: tree-sitter answers
`parent` and `previousNamedSibling` from the parent's children in order (the
same 0.25.10 runtime on both sides), which is the order the child scan reads,
and a zero-width MISSING child is a named child to both; the debug build
checks every carried comment run against the tree's own walk on broken texts
too.

Shapes left deferring: none. No CFScript or CFQuery part defers for a parse
error.

Reference bugs met and kept: none new (the checklist's quirk list stands; its
fourth architecture decision, deferring a decorator before a declaration, is
replaced by the walk back above).

### Results for CFScript and CFQuery

All measured on the build of this change (macOS, Apple silicon). A CFML file
is compared two ways: on the engine's own path (`extractFromSource`, kernel
routed against `CODEGRAPH_KERNEL=0`, as `scripts/kernel-parity.mjs` does for
`.cfc` / `.cfm` / `.cfs`), and part by part (every part the engine handed the
kernel, the kernel on that part against `TreeSitterExtractor` on the same
part), which is where a difference can be read.

**Parity, real code** (files on the engine path; parts read from a clean tree
/ from a tree with an error): fw1 311 files (286 parts: 283 / 3),
coldbox-platform 672 (710: 708 / 2), commandbox 416 (480: 479 / 1), ContentBox
727 (725: 723 / 2), farcrycore 730 (863 cfscript: 858 / 4, 772 cfquery: 730 /
3, a few repeated), MasaCMS 915 (1,059 cfscript: 1,049 / 6, 1,965 cfquery:
1,795 distinct, all clean), all of Lucee 4,656 (4,733 cfscript: 4,694 / 39,
131 cfquery: 109 distinct, clean), Preside-CMS 1,802 (2,496 distinct parts: 2,495 / 1),
cfwheels 2,372 (2,457: 2,444 / 13), TestBox 193 (211, clean) and qb 156 (156,
clean): 12,950 files, 0 differences, 0 parts deferred, 0 kernel failures, on
the engine path and part by part. The previous build deferred exactly the 77
parts with an error (74 cfscript, 3 cfquery; 0 to 39 per repository), so
every one of them is now read natively, MasaCMS's `theme.zip.cfm` among them.

**Parity, damaged and scrambled code** (the eleven repositories): on the
engine path, `--damage 3` with seeds 101 and 202, 77,700 damaged files, and
`--scramble 5` with seeds 303 and 404, 129,500 scrambled files (each run also
compares the 12,950 files as written); part by part, one damaged and three
scrambled copies of every part with seeds 505 and 606, 169,133 texts, 106,501
of them on a tree with an error, and the hand-built parts of the adversarial
profile with twenty damaged and twenty scrambled copies each, 1,707 texts; 0
differences, 0 parts deferred, 0 kernel failures, 0 timeouts, no hang.
Random-token and hand-built parts with the CFML tokens no clean part holds
(`#`, `<cf…>` and `</cf…>` tags, `@`, `$`, `?.`, U+FEFF, U+0085, characters
outside ASCII at every position class), 41,234 cfscript texts (40,889 with an
error) and 40,429 cfquery texts (39,405) over two seeds: every tree equal to
the wasm tree, 0 differences, 0 failures, 0 deferrals. The crash check (the
walker fed cut and damaged fw1, qb and farcrycore files as cfscript and
cfquery, and Python and JavaScript files): 8,667 cases, 0 crashes, 0 errors
that were neither `defer:` nor `timeout:` (8 `defer:`, the fuzzer's
20,000-deep brackets, which the stack guard hands to the reference).

**Nothing else moved:** `compare-graphs.mjs` against the previous build, in
the default environment and with `CODEGRAPH_KERNEL=0`, on one repository per
kernel language, the eleven CFML repositories above and the test fixtures: 38
of 38 graphs identical each way. The every-language sweep over one repository
per language: per language the same counts, deferrals and differences as the
previous build (its CFScript row reads a `.cfc` whole and differs on both
alike).

**Which parse comes first:** UTF-8 first for both, by the rule above. On the
parts of the eleven repositories (the kernel's own time, minimum of nine
passes, the modes in turn), a clean part costs 0.1 to 1.8% more under UTF-16
only and a part in error 40 to 46% less, but fewer than 1% of parts have an
error, so most repositories get slower: cfwheels 1,537 → 1,563 ms, Preside-CMS
762 → 769, Lucee (39 parts in error, 22.3 → 13.3 ms) 994 → 994, commandbox
210 → 201, farcrycore's 733 query parts 24.4 → 24.5.

**Speed** (whole-folder extraction on the engine's path, medians of five
interleaved rounds; this build's kernel arm / the reference / the previous
build's kernel arm, which deferred every part with an error; ms; load average
about 5 from other tasks): Lucee 1,285 / 2,094 / 1,307 (1.63× the reference),
cfwheels 1,639 / 2,991 / 1,651 (1.83×), farcrycore 1,009 / 1,260 / 1,021
(1.25×), commandbox 228 / 392 / 234, qb 189 / 338 / 190, TestBox 115 / 194 /
116, node counts equal on the three arms. MasaCMS 3,348 / 4,224 / 5,635: 1.26×
the reference where the previous build was 0.75×, because its
`core/templates/theme.zip.cfm` (a 1.7 MB zip archive with a `.cfm` name, read
as one bare script of 3.1 MB once decoded) is now read natively: the kernel
takes 1,903 ms on it under UTF-8 first and 1,900 ms under UTF-16 only, the
reference 2,314 ms, the same 422 references, where the previous build parsed
it natively for about 2 s, deferred, and the reference parsed it again.
Without that file: 1,452 / 1,904 / 1,468 ms (1.31×).

**Large broken parts** (three local errors each: a declaration without a
value and an operator without an operand, `#f( 1 + )#` in a query; best of
seven, the reference's best of three; 0.3 / 1.2 / 3.9 MB, UTF-8 first): a
component of methods 63 / 250 / 810 ms against 83 / 312 / 1,017 for the
reference, a script 71 / 284 / 914 against 104 / 401 / 1,313, a query body
69 / 295 / 952 against 81 / 332 / 1,072: linear in the size (3.2 to 4.3 times
the time for 3.25 and 4 times the size), as the reference's. Under UTF-16 only
39 / 157 / 509, 46 / 185 / 589 and 41 / 169 / 555 ms. Errors whose recovery
reaches over the rest of the text (a parenthesis or a `#…#` left open three
times in the same texts) cost both arms more than their size: the reference
takes 4.0 s on the 3.9 MB component and runs past its parse budget on the 3.9
MB script, as the kernel does; on the query body (an open `#getX( #`) the
kernel takes 749 / 2,999 ms at 0.3 / 1.2 MB against the reference's 432 /
1,733 under UTF-8 first, whose UTF-8 parse holds a version without an error to
its end and is made for nothing, and 382 / 1,519 ms under UTF-16 only.
Clean parts: 38 / 152 / 495 ms (methods), 45 / 181 / 584 (script), 40 / 168 /
547 (query), about twice the reference's speed.

**The review** (a second model, on its own build and on repositories the runs
above did not use): the change to the CFScript walker (the parse warning for a
tree with an error and no symbol; the run of decorators before a declaration,
carried by the child scan) with every caller of the decorator lookup, the
choice of the first parse, and the parity tests that used to pin a deferral
and now pin parity on the same inputs. The review raised no finding.

The reviewer's own build and repositories the runs above did not use, macOS. A
CFML file is read in parts, so each text is a whole file read through the CFML
extractor with the kernel routed and with the reference alone, and the parts
the kernel read, deferred or failed are counted. 538 hand-built files (793
parts, all read natively): 0 differences. Four script-based repositories
(quick, cfdocs, DocBox, cbwire) with damage, two seeds: 8,136 texts, 7,681
parts, 0 deferred, 0 differences; scrambled on the engine path (`--scramble
8`, two seeds): 7,353 files each, 0 differences. Those four hold no
`<cfquery>` tag, so three tag-based repositories were added (BlogCFC5, mxunit,
Mach-II): with damage, two seeds, 9,691 texts, 17,281 parts read natively
(3,415 of them query bodies), 0 deferred, 0 differences; BlogCFC5 and mxunit
scrambled and damaged on the engine path, two seeds: 4,499 files each, 0
differences. Whole-project graphs against the previous build, one repository
per language and the first four above: 30 of 30 identical.

The change was then put on the stack by the reviewer (the shared test file,
the changelog and the document merged keeping every language, this change's
section of the test file under the next letter; the walker, its fixtures and
its parity test are the reviewed commit's, byte for byte). This change was
checked as the second of three changes stacked on main in the order they land
(Rust, CFScript and CFQuery, the TypeScript and JavaScript family): each layer
on its own tree, and the whole on the head of the stack. The regression gate,
the sweeps against the reference, the speeds and, on Windows, the kernel's
build and its own tests were measured on the stack as first built. After them
its head changed in test files only: the two test corrections the reviews of
the Rust change and of the TypeScript and JavaScript change name, and #3619 on
main (the query pool's test file, which this stack's full Windows run had
shown failing there when run on its own). No source file differs, so those
measurements stand; on the commits that land, each layer's own tree was run
again on macOS and every suite on the three platforms. On this change's own
tree, macOS: the build and the kernel build are clean; `cargo test --release`
99 passed; the kernel suites 32 files, 907 tests passed. On the head of the
stack, macOS: the regression gate (`npm run gate`) PASS (174 projects, 171
growth cases, `expected.json` unchanged); the full suite 1,031 files passed
and 2 skipped, 13,818 tests passed, 0 failed. CFScript and CFQuery there,
whole files read through the CFML extractor with the kernel routed and with
the reference alone: the reviewer's 538 hand-built files (793 parts, all read
natively), 0 differences; DocBox, cbwire, quick and BlogCFC5 with damage,
2,821 texts, 3,640 parts read natively (731 of them query bodies), none
deferred, 0 differences; `kernel-parity.mjs --damage 1 --scramble 4` on the
engine path over the same four, 5,646 files, no kernel call deferred, 0
differences.

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
966 tests passed; the error-tree test file and the languages' own test files
87 files, 1,194 tests passed. CFScript and CFQuery, whole files against the
reference: the 538 hand-built files, and DocBox, cbwire, quick and BlogCFC5
with damage (2,821 texts, 3,640 parts read natively); none deferred, 0
differences. `kernel-parity.mjs --damage 1 --scramble 4` on the engine path
gives macOS's counts line for line on all four repositories. The full suite:
1,028 files passed and 5 skipped, 13,719 tests passed, 0 failed;
`query-pool.test.ts` on its own, three runs, 51 of 51 tests each.

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
966 tests passed; the error-tree and function-pointer test files 452 tests
passed. `kernel-parity.mjs --damage 1 --scramble 4` on the engine path with
one seed gives macOS's counts line for line on DocBox, cbwire, quick and
BlogCFC5, and on the 23 repositories of the languages landed before; 0
differences. The full suite: 1,031 files passed and 2 skipped, 13,808 tests
passed, 0 failed. Speed was not measured on Linux.

## TypeScript, TSX, JavaScript, JSX and ArkTS (policy `Ascii`)

One walker family reads the five ids (`codegraph-kernel/src/tsjs/`: `mod.rs`,
`extractors.rs`, `fnref.rs`, and `arkts.rs` for the ArkTS dialect). Their
scanners ask the platform about characters, so the five are on `Ascii`, as
C++ is: a file with a parse error is read natively when it is all ASCII, and
one with a character outside ASCII still defers with the ordinary `defer:`
message. The text the kernel receives is already pre-parsed (TypeScript's Flow,
`export type *` and variance blanks; JavaScript's stand-ins for reserved JSX
names, a file that stores one going to the reference as before), so the test
is made on the text both arms parse.

None of these languages has a branch of its own that tests `hasError`: the
work was the walker read against `languages/typescript.ts`, `javascript.ts`,
`arkts.ts` and every path of `tree-sitter.ts`, `function-ref.ts` and
`tree-sitter-helpers.ts` a file of these ids reaches, function by function
(most of the generic extractor exists for them). Every difference the reading
found is one class: a TEXT the reference tests for truthiness (`if (name)`,
`a ? b : c`, `!override`) that the walker tested as a node, or an empty string
it kept where the reference drops it; plus JavaScript's `\s`, `trim()` and
ASCII `\b` where the walker had Rust's.

| Shape | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)`; the import node of a re-export (`export … from`) is no symbol, so a barrel whose other lines failed to parse still warns; an import is one | `extract` (`reExportImports`) | emitted nothing | `no_symbols_warning` when only the file node and re-export imports were made |
| a `function` declaration in a body whose name is a zero-width MISSING identifier | `nestedName && nestedName !== '<anonymous>'` is false: the hooks below are asked, then the node is walked as any, its calls the enclosing scope's | `visitFunctionBody` | extracted it: no node, and the body not walked | an empty name is no name |
| a React handler hook or a curried wrapper bound to an empty name (a MISSING declarator name; a `''` key, on a clean tree too) | `if (hookBound)`, `if (wrapperBound)`: no binding, the function walked as any node | `reactHookBoundName`, `curriedWrapperBoundName` | extracted it under the empty name: no node, its body not walked | empty bound names are none |
| a CommonJS export whose property is a MISSING node (`exports. = function () {…}`) | `if (exportName)`: the function stays anonymous and its body is walked | `extractFunction`, `commonJsExportName` | named it `''`: no node, body not walked | an empty export name is none |
| a JavaScript class field whose key is a MISSING node | `resolveName`'s `if (hookName)`: the `name` field, then the first identifier child | `extractNameRaw` | the empty key, no node | the empty key falls through |
| a class field or property signature whose type is cut short (`x: ;`) | `typeText ? \`${typeText} ${name}\` : name` | `extractProperty` | ` x` | the name alone |
| an ArkTS decorator whose name is a MISSING identifier | `nameOf` returns `''` and `if (n)` drops it | `collectDecoratorNames` (`extractModifiers`) | `''` in the node's decorators | dropped |
| a member of a listed literal (no comment above or in it) whose text reads as a plain leaf while its tree does not: an unterminated string whose pair takes the next member's object, function, or literal in parentheses or behind `satisfies` as its `value` | `plainLeafMemberName` reads the SOURCE: a key, `:`, and a value that begins with a digit, a quote, a backtick, `[`, a sign or the whole word `true` / `false` / `null` is listed as a leaf and the tree is not asked | `walkObjectDataMembers` | asked the tree: listed the nested literal's members, or skipped a function | the text read first, as the reference does (found by the review's damage sweep of prettier; the reverse, text not a leaf and tree a leaf, takes the tree in both) |
| an assignment without `left`, a pair without `value`, a declarator named by `pattern` | `left ?? lhs ?? target ??` the first of two named children; the last named child; `name ?? pattern` | `captureFnRefCandidates` | the field only | the fallbacks (these grammars require the fields, so a MISSING node keeps them present: the reference's text kept on reading alone) |
| `method_signature` without a `name` | the first identifier of an inner signature (written for Dart) | `extractNameRaw` | `<anonymous>` | ported (the grammar requires `name`) |
| a return type, a property type after `:` and a BOM or a NEXT LINE (*clean*) | `.replace(/^:\s*/, '')`, only after a `:` | `getSignature`, `extractProperty` | Rust's `trim_start`, with or without a `:` | JavaScript's `\s` |
| a callee chain, a constructor, an unresolved member chain spelled with a BOM (*clean*) | `.replace(/\s+/g, '')`: JavaScript's `\s`; the chain's `\s` stripped before `?.` is read, and three links or more | `tsJsCalleeName`, `extractCall` | `char::is_whitespace`; any number of links | JavaScript's `\s`, the reference's order and count |
| a class name, a decorator name, an import's statement, a tuple contract's name and signature, an assignment's right-hand side at their edges (*clean*) | JavaScript's `trim()` and `\s` | `extractInstantiation`, `extractDecoratorsFor`, `extractImport`, `extractTsTupleContractNames`, `captureFnRefCandidates` | Rust's | `js_trim`, `is_js_space` |
| `styledé.div\`…\`` and a store signal after a letter outside ASCII (*clean*) | `/^styled\b/` and `VUE_STORE_FILE_SIGNAL`: an ASCII `\b` | `reactComponentHoc`, `isTypedStyledTemplate`, `looksLikeVueStoreFile` | a Unicode `\b` | `(?-u:\b)` |
| `export default NAME` after a BOM, or on a line a LINE SEPARATOR starts (*clean*) | `/^[ \t]*export(?=\s)/gm` and `\s`, `$` under `m`: JavaScript's whitespace, and a line ends at `\n`, `\r`, U+2028 and U+2029 | `isExportedLater` | the `regex` crate's `\s`, lines at `\n` and `\r` | read by hand with JavaScript's rules |
| an `ERROR` child of the program, a class body, a body, a JSX element, an object | recursed into like any node | `dispatchNode`, `visitFunctionBody` | the same | none |
| a declaration, a member, an import or an enum member named by a zero-width MISSING node | `createNode` returns null for an empty name | `createNode` | the same | none |
| templating left in source (`<%= %>`, `{{ }}`), Flow annotations, TypeScript in a `.js` file, JSX in a `.ts` file, a file that is no code | `ERROR` nodes and loose tokens, walked as above | — | — | none |
| a text with an error and a character outside ASCII | — | — | defers (`Ascii`) | none |

Read against the reference with no change needed: the dispatch ladder and the
body walker branch by branch (the kinds the other grammars' branches test,
`block`, `function_body`, `assignment`, `impl_item`, `class_body` under a `new`,
`type_list` and the rest, are none of these grammars'), `createNode` (the
field-body end line, the scope declarations, the value-read bookkeeping),
`extractFunction` / `extractMethod` / `extractClass` / `extractInterface` /
`extractEnum` / `extractEnumMembers` / `extractAggregate` (ArkTS) /
`extractTypeAlias` and the type-literal and tuple members, `extractVariable`
and the object-literal owners (`extractLocalObjectOwner`,
`extractAssignedObjectOwner`, `extractDefaultExportObject`, the owned members,
`prototype` and `module.exports` members; the data members and their lists
but for the plain-leaf row above, which this reading missed: every other
decision there taken from the text, `mayHoldComment`'s comment marks, the
listed length, the shown value's cut and the lines a member runs, is the
walker's from the same text or from the node's rows, which count the same
line breaks),
the store paths (RTK Query, Pinia, Vuex), the React paths
(`reactComponentHoc`, `walkComponentWrapper`, the declarator-bound function),
`extractCall` (the receiver peel, literal receivers, `this.<field>`,
`this.<field>[]`, `<inner>().m`, `new C().m`, the unresolved chain, the
bare-receiver rule, the ArkTS branch and the generic path it falls through
to), `extractInstantiation`, `extractImport` with `emitImportBindingRefs` and
`emitReExportRefs`, `extractInheritance`, `extractDecoratorsFor`, the type
annotations, the function-value capture and its flush, and the value-reference
capture and flush (its next-sibling pull-in reads `block` and `function_body`,
which none of these grammars has). No hash container's order reaches the
output, and no path of these languages asks the runtime's Unicode tables.

ArkTS reads a node's preceding decorators, its parent chain and its parent's
next named sibling from one cursor pass over the tree (`arkts.rs`) where the
reference asks tree-sitter: the same answers for any node of non-zero width,
which every node the pass answers for is (a declaration, a call, a leading-dot
expression and the statement holding it).

Which rows a text reaches: the error-tree changes were set back together in a
build of their own and the test file's texts and the hand-built and random
texts below run against it. The parse warning, the JavaScript field's empty
key and the empty CommonJS export name gave differences (and the `''` key on a
clean tree); the empty property type, the nested `function` with a MISSING
name, the hook bound to a MISSING name and the ArkTS decorator with a MISSING
name gave none: these grammars' recovery reads each of those texts another way
(a `function` without a name in a body is a function expression; `x: ;` leaves
the type out rather than MISSING), so those four are the reference's text kept
on reading alone. The clean-tree rows were each checked on the previous build:
all twelve texts of the test file differed there, and none does now.

Shapes left deferring: a file with a parse error and a character outside
ASCII (policy). On the corpora below, of the files whose tree has an error:
TypeScript 1,109 of 1,196 read natively (87 defer), TSX 287 of 344 (57),
JavaScript 2,697 of 2,707 (10); no JSX or ArkTS file of them has an error.
On the application code alone (excalidraw, outline, React, ESLint, Radix),
TypeScript 7 of 7, TSX 245 of 300, JavaScript 68 of 76: a component holds
text outside ASCII more often than any other kind of file here.

A difference neither build can reach: a text outside ASCII whose native trees
are clean in both encodings while the wasm tree has an error (the scanner's
answer about a character such as U+0085 differs, "Why some texts differ outside
ASCII" above). The kernel walks its clean tree, the reference its error tree,
and the two differ, the parse warning most often. Eleven such texts came out
of the damaged and scrambled sweeps below; each differs the same way on the
previous build, which also walks a clean tree. Only a scanner that answers
from the wasm runtime's tables (and policy `All`) ends it.

Reference bugs met and kept: none new.

Other callers of these extractors: the Vue, Svelte and Astro script blocks and
Razor's `@code` blocks construct the reference extractor themselves and never
reach the kernel, broken or not.

### Results for TypeScript, TSX, JavaScript, JSX and ArkTS

All measured on the build of this change (macOS, Apple silicon).

**Parity, real code** (`kernel-parity.mjs --lang typescript,tsx,javascript,jsx,arkts`,
then the emission-order check over the same files, each file's language as
the engine detects it): excalidraw 771 files (3 read from a tree with an
error, 2 deferred), express 142 (0), outline 2,563 (95, 29 deferred), React
4,470 (210, 30 deferred: Flow and compiler fixtures), ESLint 1,482 (8), Radix
primitives 339 (4, 2 deferred), CoolMallArkTS 528 (0), Babel's parser fixtures
6,533 (2,844, 2 deferred) and TypeScript 5.8's `tests/cases` 18,979 (929, 89
deferred): 35,807 files, 4,093 read from a tree with an error, 154 deferred,
every one of them a file with a parse error and a character outside ASCII; 0
differences, 0 kernel failures, in either compare.

**Parity, damaged and scrambled code** (the seven repositories above but the
two compiler corpora): `--damage 3` with seeds 101 and 202, 82,568 compares
(61,926 damaged texts), 21,216 on a tree with an error; `--scramble 10` with
seeds 303 and 404, 227,062 compares (206,420 scrambled texts), 105,914 on a
tree with an error; 0 kernel failures, one parse timeout on each arm (the same
text), no hang. Eleven texts differ, all eleven outside ASCII with clean native
trees and an error in the wasm tree, and all eleven differ the same way on the
previous build (above). Hand-built and random-token texts (`lang-adversarial`
with a profile for these five ids: the shapes of the table, the doubts of the
reading, characters outside ASCII at every position class; each id, two
seeds): 70,055 texts, 69,006 with an error in the reference's tree, every
tree equal to the wasm tree where the policy reads it, 0 differences, 0
failures, no deferral outside the policy. The crash check (the walker fed cut
and damaged files of its own ids and of Python, C and JavaScript as another
id, through `extractFile`): 10,152 cases, 0 crashes, 0 errors that were
neither `defer:` nor `timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers (the default environment and `CODEGRAPH_KERNEL=0`), on one repository
per kernel language, four CFML repositories, the test fixtures and outline,
React, ESLint, Radix primitives and CoolMallArkTS: 36 of 36 graphs identical
each way. The sweep with every language routed over one repository per
language, against the previous build: line for line the same but for
TypeScript, TSX and JavaScript (excalidraw and express with one damaged copy
per file: 334 texts read from a tree with an error and 154 deferred, where
488 deferred).

**Speed** (whole-folder extraction on the engine's path, one process per arm
per round, arms interleaved, medians of five rounds; load average 5 to 6 from
other agents):

- Files with errors, this build's kernel arm / the reference / the previous
  build's kernel arm (which deferred every file with an error): TypeScript's
  `tests/cases` (992 of 18,635 files with an error) 2,106 / 3,739 / 2,226 ms;
  outline's TSX (119 of 789) 516 / 802 / 573 ms; Babel's parser fixtures (2,664
  of 5,691 `.js` files with an error, about a hundred bytes each) 227 / 186 /
  280 ms. On files that small the kernel's two parses of a file with an error
  (UTF-8, which only says whether there is one, then UTF-16) and the call
  itself cost more than the reference's one wasm parse; the previous build,
  which parsed such a file natively and then deferred it, was slower still.
- Clean path against the previous build (no shared code changed; `Ascii` asks
  each text whether it is all ASCII before the parse): excalidraw `.ts` 492 →
  490 ms, express 92 → 92 ms, CoolMallArkTS 135 → 136 ms, ESLint `lib/` 295 →
  295 ms.
- Large broken files (three local errors each, best of five), 0.3 / 1.2 / 3.9
  MB, kernel against reference: TypeScript functions 74 / 300 / 972 ms against
  121 / 448 / 1,485 ms; one class of methods 77 / 311 / 1,013 against 125 / 474 /
  1,527 ms; a minified JavaScript bundle on one line 127 / 510 / 1,699 against
  190 / 748 / 2,527 ms; TSX components 103 / 414 / 1,364 against 155 / 612 /
  2,022 ms. Linear in the size (4.0 to 4.1 times the time for 4 times the size,
  3.2 to 3.3 for 3.25), as the reference's, and two thirds of its time.

**The review** (a second model, on its own build and on repositories the runs
above did not use): the change in full and the walker around it against
`languages/typescript.ts`, `javascript.ts`, `arkts.ts` and the generic paths
these ids reach: variables and their binding helpers, inheritance, the
function-value capture, object-literal members, the ArkTS hooks, and the scan
for a later `export` (checked case by case against the reference's regular
expression). One finding, fixed before this was pushed: in a file with an
error the reference decides from a member's text that it is a plain leaf (a
key, a colon, a value that can begin neither a function nor an object) and
lists it without asking the tree; the walker asked the tree, which after an
unterminated string hangs the next member's object on the pair, so the member
lists differed. The reference's text test is ported and four shapes are
pinned; the test helper now compares the member lists in full. The stack's
full suite then found one stale pin outside the kernel's own test files:
`ts-export-type-star.test.ts` asserted that an all-ASCII file with an error is
handed to the wasm parser. It is now a parity pin on that text (the kernel
reads it and equals the wasm extractor in full, the re-export kept as written)
and a deferral pin on the same text with a character outside ASCII; a search
of every test file found no other.

The reviewer's own build and repositories the runs above did not use (preact,
zod, hono, zustand, date-fns, prettier, and three ArkTS applications), macOS,
on the fixed commit: random-token and hand-built texts (4,961 of them built
from the reading) 596,866 over two seeds and the five ids, every tree equal to
the wasm tree where read; `--damage 3`, two seeds, 73,241 texts, 28,090 from a
tree with an error; `--scramble 8`, two seeds, 78,282 compares on a tree with
an error; 0 differences but for one scrambled JavaScript text with a character
outside ASCII, which differs the same way on the previous build (the native
parser and the wasm parser disagree on whether its tree has an error).
Whole-project graphs against the previous build, one repository per language
and the nine above: 35 of 35 identical.

The change was then put on the stack by the reviewer (the shared test file,
the changelog and the document merged keeping every language, this change's
section of the test file under the next letter; the walker, its fixtures and
its parity tests are the reviewed commit's, byte for byte). This change was
checked as the third of three changes stacked on main in the order they land
(Rust, CFScript and CFQuery, the TypeScript and JavaScript family): each layer
on its own tree, and the whole on the head of the stack. The regression gate,
the sweeps against the reference, the speeds and, on Windows, the kernel's
build and its own tests were measured on the stack as first built. After them
its head changed in test files only: the two test corrections the reviews of
the Rust change and of the TypeScript and JavaScript change name, and #3619 on
main (the query pool's test file, which this stack's full Windows run had
shown failing there when run on its own). No source file differs, so those
measurements stand; on the commits that land, each layer's own tree was run
again on macOS and every suite on the three platforms. On this change's own
tree, macOS: the build and the kernel build are clean; `cargo test --release`
99 passed; the kernel suites 32 files, 969 tests passed. On the head of the
stack, macOS: the regression gate (`npm run gate`) PASS (174 projects, 171
growth cases, `expected.json` unchanged); the full suite 1,031 files passed
and 2 skipped, 13,818 tests passed, 0 failed. The five ids against the
reference there, full objects in emission order: 198,454 random-token and
hand-built texts (the reviewer's 4,961 among them), every tree equal to the
wasm tree where read, 0 differences; `kernel-parity.mjs --damage 1 --scramble
4` over hono, preact, zod and zustand (TypeScript, TSX, JavaScript; JSX in two
of them) and three ArkTS applications, 5,661 compares, 3,311 of them on a tree
with an error, 0 differences. Speed on macOS, whole folders on the engine's
path, the default route against the reference (medians of seven interleaved
rounds, node counts equal): TypeScript: zod 1,029 → 529 ms, hono 682 → 380 ms,
date-fns 766 → 405 ms (1.79 to 1.94 times the reference's speed); TSX: hono
161 → 89.3 ms, zustand 84.2 → 43.9 ms (1.80 to 1.92 times the reference's
speed); JavaScript: preact 55.0 → 27.5 ms, prettier 2,515 → 3,314 ms (0.76 to
2.00 times the reference's speed); ArkTS: interview-handbook-project
88.8 → 48.4 ms, HarmoneyOpenEye 58.5 → 32.2 ms (1.82 to 1.83 times the
reference's speed). prettier is the exception: its JavaScript is a folder of
test fixtures, thousands of very small files most of which do not parse, and
there the kernel stays slower than the reference, though faster than before
this change (main's kernel 3,539 ms, this change 3,312 ms, the reference 2,536
ms; medians of six rounds, the three in turn).

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
966 tests passed; the error-tree test file and the languages' own test files
87 files, 1,194 tests passed. The five ids against the reference in emission
order: hono, preact, zod, zustand and three ArkTS applications with damage,
5,844 texts, 1,533 from a tree with an error, and 198,454 random-token and
hand-built texts. 9 differences, every one on a text with a character outside
ASCII that the native parser reads there as a clean tree and the wasm parser
as a tree with an error (three generated texts across the five ids, one
damaged copy of a zod file): the scanners ask the platform about characters,
and Windows answers differently from macOS, where the same texts gave none.
None is this change's: main's build, run on the same texts there, differs on
each of them, and on 186 more of the generated ones that this change now reads
as the reference does. `kernel-parity.mjs --damage 1 --scramble 4` with one
seed gives macOS's counts line for line on 16 of the 17 sweeps; the other
(TypeScript, hono) differs by one scrambled text outside ASCII, read from a
clean tree on Windows and deferred on macOS, equal to the reference on both.
Speed there, the default route against the reference (medians of three passes,
arms in turn, twice): TypeScript: zod 1,251 → 627 ms, hono 819 → 454 ms (1.80
to 1.99 times); TSX: hono 199 → 102 ms (1.95 times); JavaScript: preact
68.0 → 33.1 ms (2.05 times); ArkTS: interview-handbook-project 111 → 63.5 ms,
HarmoneyOpenEye 77.6 → 43.0 ms (1.74 to 1.80 times). The full suite: 1,028
files passed and 5 skipped, 13,719 tests passed, 0 failed;
`query-pool.test.ts` on its own, three runs, 51 of 51 tests each.

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
966 tests passed; the error-tree and function-pointer test files 452 tests
passed. `kernel-parity.mjs --damage 1 --scramble 4` with one seed gives
macOS's counts line for line on all 17 sweeps of the five ids (hono, preact,
zod and zustand for TypeScript, TSX and JavaScript, preact and zustand for
JSX, three ArkTS applications), and on the 23 repositories of the languages
landed before; 0 differences. The full suite: 1,031 files passed and 2
skipped, 13,808 tests passed, 0 failed. Speed was not measured on Linux.

## PHP (policy `Ascii`)

tree-sitter-php's scanner asks the platform about characters, so its UTF-16
tree is the reference's only for an all-ASCII text: `php` is on `Ascii`, as
C++, Rust and the TypeScript family are. A PHP file with a parse error and a
character outside ASCII still defers, with the ordinary `defer:` message;
every other PHP file is read natively. PHP has a `preParse`
(`phpBraceOffsetsAsBrackets`: an old string offset, `$code{0}` or
`$this->name{0}`, has its braces written as brackets, lengths and offsets
kept). It stays on the TypeScript side: the route point runs it, the kernel
parses and reads the text it wrote, and the reference parses and reads that
same text, since PHP has no `signatureAsWritten`, `reExportAsWritten` or
`readAsWritten`; every text the walker reads is the one the reference reads.
A file the preParse changed and whose tree still has an error is a shape of
its own, pinned.

PHP has no branch of its own that tests `hasError`: the work was the walker
(`php.rs`) read against `languages/php.ts` and every path of
`tree-sitter.ts`, `function-ref.ts` and `tree-sitter-helpers.ts` a PHP node
reaches, function by function. Half of PHP's extractor is text (an include
path put together from a `.` concatenation, `__DIR__` / `dirname(__FILE__, n)`
read by a pattern with whitespace removed, a `use` read with its whitespace
folded, a callable read from a string); each pattern was read against the
port by its full character classes and JavaScript's rules, and they agree:
the port already spelled JavaScript's `\s` and ASCII `\w`, `/i` and `\d`.
`phpShadowsDirname` reads the whole tree once per file (`descendantsOfType`,
which finds a `use function` or a `function dirname` inside an `ERROR` too,
and skips only a node that ends at the very start of the file, which no
declaration does); the walker's cursor walk reads the same nodes, and its
memo, like the reference's `WeakMap`, is keyed by the tree: no state crosses
files. One of the differences the reading found was on clean trees, there
before the walker read trees with errors (marked *clean* below; five texts
of it differ on the previous build). Every one is pinned in
`kernel-error-tree-parity.test.ts`.

| Shape | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)`; the namespace node, an import and an include are symbols | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| a callable string or an array callable's method with U+FEFF or U+0085 at its edge (`usort($a, "cmp\u0085")`, `[$this, "﻿m"]`, *clean*) | `phpStringContent`'s `trim()`: JavaScript's, U+FEFF trimmed and U+0085 kept, then `/^[A-Za-z_][A-Za-z0-9_]*$/` | `normalizeSpecial` (function-ref.ts) | Rust's `trim`, the reverse for both: a `function_ref` the reference does not make, and none where it makes one | `js_trim` |
| the same characters at the edge of an import's statement, a return type's name, an instantiated class's name | JavaScript's `trim()` | `extractImport` (php.ts), `extractPhpReturnType`, `extractInstantiation` | Rust's `trim` | `js_trim` (no text reaches it: a node's text starts and ends on a token) |
| a function written in a body whose name is empty (a zero-width MISSING `name`) | `nestedName && nestedName !== '<anonymous>'` is false: walked as any node, its calls the enclosing function's | `visitFunctionBody` | extracted it: no node, and the body not walked | an empty name is no name |
| a property whose type node is empty (a zero-width MISSING node) | ``typeText ? `${typeText} $${name}` : `$${name}` `` | `extractField` (PHP branch) | wrote ` $name` | `$name` alone |
| an enum case without a `name` field; an anonymous class's body as a direct child of `new`; `name` and `object` fields on a call that is not a member or scoped call | the identifier children, else the case's own text when it has no named child; an `extends` reference named by the type as written; the member branch only for `member_call_expression` and `scoped_call_expression` | `extractEnumMembers`, `extractAnonymousClass`, `extractCall` | the field only; the type's last segment; any node with the two fields | the reference's text (the grammar requires `name`, nests the body in `anonymous_class`, and gives a function call neither field: none is reached today) |
| `isInsideClassLikeNode` | `union` and `enum_member` count | `dispatchNode`, `extractMethod` | did not count them | counted (PHP pushes neither) |
| an `ERROR` child of the program, of a body, of a class body | recursed into like any node | `dispatchNode`, `visitFunctionBody` | the same | none |
| a method declaration error recovery leaves outside any class | `extractMethod` hands it to `extractFunction` | `extractMethod` | the same | none |
| a declaration, a constant, an enum case, a property or an import named by a zero-width MISSING node | `createNode` returns null for an empty name; a class's body is then not walked | `createNode` | the same | none |
| a `use` with nothing to import, a group with an empty clause or a nested name, a trait `use` with nothing to use | read by the hook from the clause's first `qualified_name` or `name` (the alias when it comes first), the group branch for the rest | `extractImport` (php.ts and tree-sitter.ts), the `visitNode` hook | the same | none |
| an include whose path is cut short, a concatenation with a MISSING side or another operator, `dirname(` without its arguments | `phpConcatParts` gives nothing; `PHP_OWN_DIRECTORY` and `phpAppendedPath` refuse | `phpStaticIncludePath` and its helpers | the same | none |
| a `function dirname` or a `use function …\dirname` inside an `ERROR` | found by `descendantsOfType` | `phpShadowsDirname` | found by the cursor walk | none |
| namespaces with no name, cut short, braced and never closed, after an error, twice | the first `namespace_definition` among the root's children, if it has a name and no body | `extractFilePackage`, `extractPackage` | the same | none |
| calls, scoped calls, `new`, static member reads and callables cut short | read through `childForFieldName` and `namedChild(0)`, absent ones skipped | `extractCall`, `extractInstantiation`, `extractStaticMemberRef`, `captureFnRefCandidates` | `Option`s, the same | none |
| an unterminated string, heredoc or nowdoc; the alternative syntax across islands; short open and echo tags; `__halt_compiler`; attributes, `match`, closures and arrow functions cut short | `ERROR` nodes and loose tokens, walked as above | — | — | none |
| a text with an error and a character outside ASCII | — | — | defers (`Ascii`) | none |

Read against the reference with no change needed: the `visitNode` hook (one
constant per `const_element`, values never walked; a trait `use` makes
`implements` references at the declaration with the file's path), the
dispatch ladder and the body walker branch by branch (the kinds other
grammars' branches test, `assignment`, `variable_declarator`, `block`,
`function_body`, `class_body`, `type_list` under a clause, `generic_type`,
`impl_item`, `modifiers`, a direct `attribute`, are none of PHP's where those
branches look), `createNode` and qualified names, `extractFunction` /
`extractMethod` / `extractClass` / `extractInterface` / `extractEnum`,
`getVisibility`, `isStatic`, `extractPhpReturnType`, `extractField`'s type
child (a modifier, an attribute or a comment taken as the type, as the
reference does), `extractImport` with `emitPhpUseRefs` and `pushPhpUseRef`,
the include paths (`phpConcatParts`, `PHP_OWN_DIRECTORY` with `/i` and the
levels' `Number`, `phpAppendedPath`, `phpIsDocumentRoot`), the `use` text of
`phpShadowsDirname`, `extractCall` (the `<Cls::factory>().<method>` encoding,
the stripped `$`, the skipped receivers, the parenthesized conversion),
`extractInstantiation`, `extractStaticMemberRef`, `extractInheritance` (the
first base of a `base_clause`, every child of a `class_interface_clause`,
comments included), `extractPhpTypeRefs`, `extractDecoratorsFor` (a PHP
attribute is never a direct child of a declaration, so nothing), the
docstring, the function-value capture (`PHP_SPEC`, `phpEnclosingCallName`'s
four hops) and its flush, and the value references (the shadow prune finds no
PHP declarator, and no PHP kind is pulled in as a next sibling). No hash
container's order reaches the output. The answers that depend on the
runtime's Unicode tables (`toLowerCase` of a name compared with `dirname` or
`self`) give the same result for every character, since no character outside
ASCII lowers to those words. The walker reads `node.parent` only for a
static member read's call and a callable string's enclosing call, both nodes
of non-zero width; it keeps no list of siblings.

Which rows a text reaches: the hand-built texts, two seeds of random-token
texts and the corpora below reached the parse warning and the trims on clean
trees (each of the five clean texts in the test file differs on the previous
build), and no text found a MISSING `name` in a function or a zero-width type
on a property: PHP's recovery reads `function ($x) {…}` in a body as a closure
and leaves a broken type out rather than MISSING, so those two rows, like the
fallbacks of the row below them, are the reference's text kept on reading
alone.

Shapes left deferring: a file with a parse error and a character outside
ASCII (policy). On the ten corpora below, 858 files have a tree with an
error, and 846 of them (98.6%) are all ASCII and now read natively; 12
still defer (one of phpstan-src's test inputs, one of tolerant-php-parser's,
ten of PHP_CodeSniffer's). Framework code holds almost none (laravel 2 of
3,212 files, Drupal 3 of 10,578; monolog, phpMyAdmin 2.9 and phpBB 3.0 none):
the errors are in the test inputs of parsers and analyzers, where nearly
all of them are ASCII.

Reference bugs met and kept: none new (the quirks the port keeps are listed
at the top of `php.rs` and in `php-kernel-port-checklist.md`).

### Results for PHP

All measured on the build of this change (macOS, Apple silicon).

**Parity, real code** (`kernel-parity.mjs --lang php`, then the
emission-order check over the same files, `.php`, `.inc`, `.module`,
`.install` and `.theme`): monolog 230 files (0 read from a tree with an
error), laravel/framework 3,212 (2), Drupal 10,579 (3), phpMyAdmin 2.9.2 321
(0), phpBB 3.0.0 273 (0), phpstan-src 10,639 (62, 1 deferred), rector-src
7,686 (87: its `.php.inc` fixtures), tolerant-php-parser 1,337 (350, 1
deferred: its parser test cases), PHP_CodeSniffer 1,493 (318, 10 deferred:
its sniffs' test files), slevomat/coding-standard 1,674 (24): 37,444 files,
846 read from a tree with an error, 12 deferred, every one a file with a
parse error and a character outside ASCII; 0 differences, 0 kernel failures,
in either compare.

**Parity, damaged and scrambled code** (monolog, phpMyAdmin, phpBB,
tolerant-php-parser and PHP_CodeSniffer; slevomat/coding-standard too for
the scrambled texts): `--damage 3` with seeds 101 and 202, 21,923 damaged
texts (29,231 compares with the files as written), 9,463 on a tree with an
error, 2,228 deferred by policy; the emission-order check with damage on
tolerant-php-parser, PHP_CodeSniffer and phpBB (seed 505), 12,124 texts,
4,687 read from a tree with an error; `--scramble 10` with seeds 303 and
404, 106,560 scrambled texts, 3,434 on a tree with an error (a scrambled
text holds a `<?php` only when one is drawn, and page text is a clean
tree); 0 differences, 0 kernel failures, 0 timeouts, no hang. Hand-built and
random-token texts (`lang-adversarial` with a PHP profile: every shape of
the table and doubt of the reading, 144 texts with their mutations, and
random texts that open a PHP island, a short echo or a short open tag, with
characters outside ASCII at every position class; two seeds): 65,453 texts,
61,402 with an error in the reference's tree, 30,537 of them deferred by
policy, every tree equal to the wasm tree where the policy reads it, 0
differences, 0 failures, no deferral outside the policy. The crash check
(the PHP walker fed cut and damaged files of tolerant-php-parser,
PHP_CodeSniffer and rector-src, and of express, flask and redis as PHP,
through `extractFile`): 12,195 cases, 0 crashes, 0 errors that were neither
`defer:` nor `timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build,
both parsers (the default environment and `CODEGRAPH_KERNEL=0`), on one
repository per kernel language, four CFML repositories, the test fixtures
and the nine PHP corpora above but monolog (one of the first set): 40 of 40
graphs identical each way. The sweep with every language routed over one
repository per language with one damaged copy per file, against the previous
build: line for line the same but for PHP (monolog: 81 texts read from a
tree with an error and 32 deferred, where 113 deferred). Its CFScript row
reports the same 305 differences on both builds.

**Speed** (whole-folder extraction on the engine's path, one process per arm
per round, arms interleaved, medians of seven rounds; load average 2 to 7
from other agents):

- Files with errors, this build's kernel arm / the reference / the previous
  build's kernel arm (which deferred every file with an error):
  tolerant-php-parser (351 of 1,337 files with an error) 104 / 214 / 118 ms;
  PHP_CodeSniffer (328 of 1,493) 585 / 1,024 / 691 ms; rector-src (87 of
  7,686) 840 / 1,809 / 849 ms.
- Clean path against the previous build (no shared code changed; `Ascii`
  asks each text whether it is all ASCII before the parse): monolog 116.2 →
  116.6 ms, laravel/framework 2,186 → 2,185 ms.
- Large files (best of five, kernel against reference; three shapes, each
  broken with three local errors, all ASCII): one class of members (2,900 to
  37,000 nodes) 99 / 398 / 1,292 ms at 0.3 / 1.2 / 3.9 MB against 160 / 604 /
  1,948 ms; one array literal of rows that never closes 96 / 388 / 1,239
  against 207 / 810 / 2,654 ms; a template of islands 93 / 368 / 1,210
  against 190 / 782 / 2,571 ms. Linear in the size (3.97 to 4.02 times the
  time for 4 times the size, 3.19 to 3.29 for 3.25), as the reference's. The
  clean twins take 65 / 268 / 860, 58 / 228 / 726 and 58 / 235 / 776 ms on
  this build and 66 / 264 / 866, 57 / 227 / 726 and 58 / 237 / 784 ms on the
  previous one: a broken file costs its second, UTF-16 parse.

**The review** (a second model, on its own build and on repositories the runs
above did not use): every changed function of the walker against its lines of
the reference (`extract`'s count of symbols, `extractEnumMembers`,
`extractAnonymousClass` with its type as written and its `lastIndexOf`
arithmetic, the nested-function test of `visitFunctionBody`, the member-call
gate of `extractCall`, `phpStringContent`), and the new tests (whole objects
and edge metadata compared; variants built from strings; the one edit of a
fixture holds no line end and asserts that it changed the text). The
clean-file difference was run on the previous build and on this one: different
there, the same here. The review raised no finding.

The reviewer's own build and repositories the runs above did not use (guzzle,
Slim, Twig, PHPMailer, composer, WordPress: 3,572 files), macOS: random-token
and hand-built texts (930 of them written from the reference's side before the
change was reported) 120,750 over two seeds, every tree equal to the wasm tree
where read; `--damage 3`, two seeds, 28,734 texts, 6,647 from a tree with an
error; `--scramble 8`, two seeds, 64,296 compares (a scrambled PHP file is
mostly page text: 163 on a tree with an error); 0 differences in all three.
Whole-project graphs against the previous build, one repository per language
and the six above: 32 of 32 identical. Speed (medians of seven rounds, three
arms in turn; the previous kernel build / this one / the reference): WordPress
2,028 / 2,024 / 4,070 ms, composer 587 / 586 / 1,164 ms, Twig 222 / 222 / 442
ms, tolerant-php-parser 117 / 104 / 213 ms, PHP_CodeSniffer 690 / 582 / 1,028
ms.

The change is the first of the three on the stack: its commit applied to main
unchanged. This change was checked as the first of three changes stacked on
main in the order they land (PHP, C#, Ruby): each layer on its own tree, and
the whole on the head of the stack. On this change's own tree, macOS: the
build and the kernel build are clean; `cargo test --release` 99 passed; the
kernel suites 32 files, 1,020 tests passed. On the head of the stack, macOS:
the regression gate (`npm run gate`) PASS (174 projects, 171 growth cases,
`expected.json` unchanged); the full suite 1,031 files passed and 2 skipped,
13,928 tests passed, 0 failed. PHP against the reference there, full objects
in emission order: 40,370 random-token and hand-built texts (the reviewer's
930 among them), every tree equal to the wasm tree where read; 1 difference,
on a text outside ASCII (a U+0085 after a heredoc's end label) whose native
tree is clean where the wasm tree has an error, and which differs the same way
on the previous build: the known class in which the two parsers disagree on a
text outside ASCII, not a read of a tree with an error. `kernel-parity.mjs
--damage 1 --scramble 4` over guzzle, Slim, Twig and PHPMailer: 5,340 texts,
5,247 compared (93 deferred), 264 of them on a tree with an error, 0
differences; the same sweep over one repository of each language landed before
(19 ids in 18 sweeps), 0 differences. Speed on macOS, whole folders on the
engine's path, the default route against the reference (medians of seven
interleaved rounds, node counts equal): Twig 441 → 225 ms, guzzle 555 → 284
ms, composer 1,159 → 591 ms, WordPress 4,060 → 2,036 ms (1.95 to 1.99 times
the reference's speed).

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,076 tests passed; the error-tree test file and the languages' own test files
44 files, 901 tests passed. PHP against the reference in emission order:
guzzle, Slim, Twig and PHPMailer with damage, 3,533 texts, 940 from a tree
with an error, and 40,370 random-token and hand-built texts; 0 differences
(the one text that differs on macOS reads the same in both parsers here).
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line on all four repositories and on one repository of each language
landed before (19 ids in 18 sweeps). The sweeps over the four repositories and
the speed runs were made twice: the archives of the first run carried macOS
resource-fork files, which were swept as source files (0 differences, but
counts that could not equal macOS's); the numbers here are the second run's,
on the source files alone. Speed there, the default route against the
reference (medians of three passes, arms in turn, twice): Twig 555 → 264 ms,
guzzle 655 → 344 ms (1.91 to 2.10 times). The full suite: 1,028 files passed
and 5 skipped, 13,829 tests passed, 0 failed.

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,076 tests passed; the error-tree and function-pointer test files 561 tests
passed. `kernel-parity.mjs --damage 1 --scramble 4` with one seed gives
macOS's counts line for line on guzzle, Slim, Twig and PHPMailer, and on one
repository of each language landed before (19 ids in 18 sweeps); 42 sweeps in
all, 0 differences. The full suite: 1,031 files passed and 2 skipped, 13,918
tests passed, 0 failed. Speed was not measured on Linux.

## C# (policy `Ascii`)

tree-sitter-c-sharp's scanner asks the platform about characters, so `csharp`
is on `Ascii`, as C++, Rust and the TypeScript family are: a C# file with a
parse error is read natively when it is all ASCII, and one with a character
outside ASCII still defers with the ordinary `defer:` message. C# has a
`preParse` (`#if` / `#elif` / `#else` / `#endif` lines blanked, both branches
kept); the route point runs it and the kernel parses its output, so the ASCII
test is made on the text the kernel is given. A blanked directive line may
have held the file's only character outside ASCII: the kernel then reads the
file, and that is the reference's answer too, since the blank keeps every
UTF-16 position and the reference reads nothing from the source as written
(C# sets neither `signatureAsWritten` nor `readAsWritten`, and the route
passes no source as written). C# has no branch of its own that tests
`hasError` and no state kept between files: the work was the walker
(`csharp.rs`) read against `languages/csharp.ts` and every path of
`tree-sitter.ts`, `function-ref.ts` and `tree-sitter-helpers.ts` a C# node
reaches, function by function. Three of the differences it found were on
clean trees, there before the walker read trees with errors (marked *clean*
below). Every one is pinned in `kernel-error-tree-parity.test.ts`.

| Shape | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)`; every node but the file is a symbol, a namespace and an import too | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| a property whose first child after its modifiers is an `ERROR` holding a lone `:` (`Foo : P { get; }`, `public : X { get; }`) | `typeText ? \`${typeText} ${name}\` : name`, after `replace(/^:\s*/, '')`: an empty type text is no type | `extractProperty` | ` P` | an empty type text is none |
| a field whose type is a zero-width MISSING node | the same test on the field's type text | `extractField` | ` x` | the same (not reached by any text tried: these recoveries leave no MISSING type) |
| a method or a constant followed by a `block` among its siblings (an `ERROR` holding both) | the value-reference scope takes in its node's next named sibling when it is a `block` (written for Dart and Pascal) | `flushValueRefs` | the scope node alone | the sibling, walked first (not reached by any text tried) |
| a return type, an instantiated type, a `new` before its type arguments spelled with a BOM (`Ns.﻿Foo M()`, `new Ns.﻿Foo()`, `new Foo﻿<int>()`: *clean*, the grammar takes U+FEFF as a space) | `.trim()` and `split('.').pop()?.trim()`: JavaScript's, U+FEFF a space, U+0085 not | `extractCsharpReturnType`, `extractInstantiation` | Rust's `trim`, the reverse for both: no return type, `﻿Foo`, `Foo﻿` | `js_trim` (also on a `using`'s statement, an attribute's name and an assignment's right side, where no text reaches it today: a node's text starts and ends on a token) |
| a top-level declaration's variable (`extractVariable`'s generic fallback) | `isExported: hook ?? false`: present and false | `extractVariable` | absent | present and false (the grammar holds a declarator only inside a `variable_declaration`, so the fallback makes no node: kept as the reference's text) |
| an anonymous class body under a `new` | `extends` the type as written (`Api.Listener`), the class named by its last segment | `extractAnonymousClass` | `extends` the last segment | the type as written (no `object_creation_expression` holds a `declaration_list`: not reachable) |
| an enum member without a `name` field; a declaration with an `attribute` child | each identifier-like child, else the member's own text; `extractDecoratorsFor` makes a `decorates` reference for an `attribute` child | `extractEnumMembers`, `extractDecoratorsFor` | neither | the reference's text (the grammar requires the member's `name`, and keeps an `attribute` in an `attribute_list`: not reachable) |
| `isInsideClassLikeNode` | `union` and `enum_member` count too | dispatch, `extractMethod` | not listed | listed (neither is ever on a C# stack) |
| a method outside any type (in a namespace, at file level, in an `ERROR`) | `extractMethod` falls back to `extractFunction` (`isExported` absent); its `object` parent test is TS/JS's | `extractMethod`, `extractFunction` | the same | none |
| a namespace, a type, a method or a member named by a zero-width MISSING identifier; a `using` naming nothing | `createNode` returns null for an empty name (the body is not walked); `info.moduleName &&` pushes no reference | `createNode`, `extractImport` | the same | none |
| an `ERROR` child of the file, of a namespace, of a type's body, of a body | recursed into like any node; a member declaration in it whose stack top is not a type falls through to the children walk | `dispatchNode`, `visitFunctionBody` | the same | none |
| `?.` / `!.` chains, a parenthesized callee, a call whose receiver is a call, beside errors | the callee's text, `[?!]\.` spelled `.`, `paren_conversion`, `<inner>().m` with JavaScript's `\s` stripped | `extractCall` | the same | none |
| both branches of an `#if` kept (two openings of one block, one closing) | the preParse's output, parsed by both arms | the route point | the same text | none |
| a text with an error and a character outside ASCII after the preParse | — | — | defers (`Ascii`) | none |

Read against the reference with no change needed: the dispatch ladder and
the body walker branch by branch (of the kinds the generic extractor names,
only `namespace_declaration`, `assignment_expression`, `property_declaration`,
`block` and the ones C# itself lists are C# kinds; `assignment_expression`'s
object-owner branch and `variable_declarator`'s type annotation and object
owner are TS/JS's and inert here), `extractFilePackage`, the block namespace
scope, `extractClass` / `extractAggregate` (records, `record struct`, a
bodiless positional record) / `extractInterface` / `extractEnum`,
`extractMethod` and `extractFunction`, `propertyBodies` and
`extractTargetTypedNew` with `csharpClassTypeName`, `extractField`'s
declarator walk, `extractImport` with C#'s hook, the C# branch of
`extractCall`, `extractInstantiation`, `extractStaticMemberRef` (its parent
asked of tree-sitter on both sides), `extractInheritance` (`base_list` is the
only one of its clause kinds C# has), `extractCsharpTypeRefs`,
`extractCsharpPrimaryCtorParamRefs` and `walkCsharpTypePosition`, the
function-value capture of `CSHARP_SPEC` and its flush (a dotted name is
exactly a candidate that skips the gate), the value-reference capture and its
shadow prune (`property_declaration`'s count is inert: no C# node is a
`simple_identifier`), `getVisibility` (its default by the parent's kind,
asked of tree-sitter as the reference does), `isStatic`, `isConst`,
`isAsync`, and the docstring. No hash container's order reaches the output,
and no path of C# asks the runtime's Unicode tables.

Shapes left deferring: a C# file with a parse error and a character outside
ASCII (policy). On the nine corpora below, 248 of the 384 files whose native
tree has an error are read natively (65%); 136 still defer, 126 of them
because the file begins with a BOM. In 77 of those the BOM stands before a
directive on the first line: the preParse anchors a directive at the start of
a line (`^[ \t]*#`), so a BOM before a first-line `#if` keeps it from being
blanked (protobuf-net's multi-targeted files; the reference's behaviour on both
arms, noted for a follow-up). 65 of the 384 files hold an `#if`. The rest of
the files with errors are compilers' error tests (Mono's `mcs/errors`, 143),
decompiler and language test inputs (ILSpy, Mono's `mcs/tests`), and syntax
newer than the grammar in the C# documentation's snippets.

Reference bugs met and kept: none new; the BOM before a first-line directive
above is the preParse's, which both arms share. Razor (`.razor`, `.cshtml`)
calls the reference extractor for its `@code` blocks itself and never reaches
the kernel: a file of each extracts the same on this build as on the
previous one.

### Results for C#

All measured on the build of this change (macOS, Apple silicon).

**Parity, real code** (`kernel-parity.mjs --lang csharp`, then the
emission-order check over the same files): serilog 410 files (4 read from a
tree with an error, 3 deferred), jellyfin 2,292 (1), protobuf-net 1,180 (3,
82 deferred), ILSpy 1,942 (39, 4 deferred), ShareX 1,483 (7: designer files
among them), StackExchange.Redis 847 (7, 25 deferred), Mono's `mcs/errors`
3,323 (143), Mono's `mcs/tests` 2,752 (31) and the C# documentation's
snippets 670 (13, 22 deferred): 14,899 files, 248 read from a tree with an
error, 136 deferred, every one of them a file with a parse error and a
character outside ASCII; 0 differences, 0 kernel failures, in either compare.

**Parity, damaged and scrambled code** (the nine corpora above):
`--damage 3` with seeds 101 and 202, 89,394 damaged texts (119,192 compares
with the files as written), 27,617 read from a tree with an error; `--scramble
10` with seeds 303 and 404 over six of them (all but ILSpy, Mono's `mcs/tests`
and the snippets), 190,700 scrambled texts, 101,393 read from a tree with an
error; 0 differences, 0 kernel failures, 0 timeouts, no hang. Hand-built and
random-token texts (`lang-adversarial` with a C# profile: the shapes of the
table, both branches of an `#if`, syntax newer than the grammar, characters
outside ASCII at every position class and BOMs in names; two seeds): 42,706
texts, 42,472 with an error in the reference's tree, every tree equal to the
wasm tree where the policy reads it, 0 differences, 0 failures, no deferral
outside the policy. The same texts on the previous build with C# put on
`Ascii` there: 18,499 differ, all but 13 by the parse warning alone, the
rest by a property's signature and a BOM in a name (which of the table's
rows a text reaches). The crash check (the C# walker fed cut and damaged
files of C# and of Python, C, JavaScript and Java through `extractFile`):
10,161 cases, 0 crashes, 0 errors that were neither `defer:` nor `timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build,
both parsers, on one repository per kernel language, four CFML repositories
and the test fixtures: 31 of 31 graphs identical each way; with the kernel,
the nine C# corpora above: 9 of 9 identical (the kernel now reads what it
deferred, and reads it as the reference does). The every-language sweep over
one repository per language, one damaged copy per file: line for line the
same as the previous build's but for C# (serilog: 103 texts read from a tree
with an error and 114 deferred, where 217 deferred), 0 differences.

**Speed** (whole-folder extraction on the engine's path, one process per arm
per round, arms interleaved, medians of five rounds; other agents used the
machine, load average 3 to 17):

- Files with errors, this build's kernel arm / the reference / the previous
  build's kernel arm (which deferred every file with an error): Mono's
  `mcs/errors` (143 of 3,323 files with an error) 145 / 232 / 152 ms; ILSpy
  (43 of 1,942) 2,476 / 3,966 / 2,572 ms; the C# snippets (35 of 670) 249 /
  381 / 252 ms.
- Clean path against the previous build (no shared code changed; `Ascii` asks
  each text whether it is all ASCII before the parse): jellyfin 2,076 →
  2,090 ms (0.7%), serilog 225.5 → 216.8 ms (its 4 files with errors no
  longer pay a wasm parse).
- Large files (best of five, the kernel's arm against the reference's; all
  ASCII), 0.3 / 1.2 / 3.9 MB: one class of methods, broken with three local
  errors, 98 / 385 / 1,240 ms against 139 / 499 / 1,638 ms; a designer file's
  `InitializeComponent`, broken the same way, 76 / 307 / 1,003 against 94 /
  363 / 1,171 ms; one method whose body is a single switch expression of many
  arms that ends in an error, 841 / 3,270 / 10,275 against 495 / 1,925 /
  6,205 ms. Linear in the size (3.89 to 4.03 times the time for 4 times the
  size, 3.14 to 3.27 for 3.25), as the reference's. The clean twins take 62 /
  245 / 786, 47 / 189 / 617 and 77 / 304 / 985 ms. The switch is the one
  shape slower than the reference: its error is at the file's end, so the
  UTF-8 parse, which only has to say whether the tree is clean, cannot stop
  early and costs as much as the UTF-16 parse after it (5.4 s each at 3.9
  MB, the wasm parse 5.6 s). The previous build, which parsed such a file natively and then deferred it to the reference, was slower still: on the engine's path, best of three, twice, 910 / 3,529 / 11,373 ms against this build's 846 / 3,273 / 10,300 ms. Under `Ascii` an all-ASCII text's
  UTF-16 tree is the reference's, so parsing such a text UTF-16 only would
  remove the first parse; that is a change to `tree.rs` for every `Ascii`
  language, left to its own change.

**The review** (a second model, on its own build and on repositories the runs
above did not use): every changed read of the walker against its lines of the
reference: the parse warning, the type text of `extractProperty` and
`extractField` (`typeText ? … : name`, and the `:` an `ERROR` child can begin
with), the return type's pattern cuts, `extractDecoratorsFor` (which accepts a
direct `attribute` child, and whose walk over preceding siblings accepts only
kinds C# does not have), the anonymous class's supertype as written, and the
value-reference scope's following `block` (the lines the Rust walker has). The
clean-file differences were run on the previous build and on this one:
different there, the same here. The review raised no finding.

The reviewer's own build and repositories the runs above did not use
(Newtonsoft.Json, Dapper, Polly, AutoMapper, Humanizer, NLog: 3,879 files),
macOS: random-token and hand-built texts (672 of them written from the
reference's side before the change was reported) 108,108 over two seeds, every
tree equal to the wasm tree where read; `--damage 3`, two seeds, 30,737 texts,
4,350 from a tree with an error and 7,045 deferred (these repositories' files
begin with a byte order mark); `--scramble 8`, two seeds, 69,822 compares,
31,948 on a tree with an error; 0 differences in all three. Whole-project
graphs against the previous build, one repository per language and the six
above: 32 of 32 identical. Speed (medians of seven rounds, three arms in turn;
the previous kernel build / this one / the reference): Newtonsoft.Json 1,126 /
1,130 / 1,681 ms, NLog 774 / 778 / 1,279 ms, Humanizer 1,189 / 1,187 / 1,843
ms, the mono compiler's error inputs 151 / 144 / 232 ms, ILSpy 2,574 / 2,473 /
3,955 ms.

The change was then put on the stack by the reviewer (the shared test file,
the changelog, the document and the plan's rows merged keeping every language,
this change's section of the test file under the next letter; the walker, its
fixtures and its parity test are the reviewed commit's, byte for byte). This
change was checked as the second of three changes stacked on main in the order
they land (PHP, C#, Ruby): each layer on its own tree, and the whole on the
head of the stack. On this change's own tree, macOS: the build and the kernel
build are clean; `cargo test --release` 99 passed; the kernel suites 32 files,
1,054 tests passed. On the head of the stack, macOS: the regression gate (`npm
run gate`) PASS (174 projects, 171 growth cases, `expected.json` unchanged);
the full suite 1,031 files passed and 2 skipped, 13,928 tests passed, 0
failed. C# against the reference there, full objects in emission order: 34,049
random-token and hand-built texts (the reviewer's 672 among them), every tree
equal to the wasm tree where read, 0 differences. `kernel-parity.mjs --damage
1 --scramble 4` over Dapper, Humanizer, NLog and Polly: 14,448 texts, 9,240
compared (5,208 deferred: these repositories' files begin with a byte order
mark), 5,407 of them on a tree with an error, 0 differences; the same sweep
over one repository of each language landed before (19 ids in 18 sweeps), 0
differences. Speed on macOS, whole folders on the engine's path, the default
route against the reference (medians of seven interleaved rounds, node counts
equal): Humanizer 1,845 → 1,192 ms, NLog 1,288 → 774 ms, Newtonsoft.Json
1,672 → 1,129 ms (1.48 to 1.66 times the reference's speed).

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,076 tests passed; the error-tree test file and the languages' own test files
44 files, 901 tests passed. C# against the reference in emission order:
Dapper, Humanizer, NLog and Polly with damage, 9,555 texts, 1,685 from a tree
with an error, and 34,049 random-token and hand-built texts; 0 differences.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line on all four repositories and on one repository of each language
landed before (19 ids in 18 sweeps). The sweeps over the four repositories and
the speed runs were made twice: the archives of the first run carried macOS
resource-fork files, which were swept as source files (0 differences, but
counts that could not equal macOS's); the numbers here are the second run's,
on the source files alone. Speed there, the default route against the
reference (medians of three passes, arms in turn, twice): Humanizer
2,336 → 1,423 ms, NLog 1,574 → 879 ms (1.64 to 1.79 times). The full suite:
1,028 files passed and 5 skipped, 13,829 tests passed, 0 failed.

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,076 tests passed; the error-tree and function-pointer test files 561 tests
passed. `kernel-parity.mjs --damage 1 --scramble 4` with one seed gives
macOS's counts line for line on Dapper, Humanizer, NLog and Polly, and on one
repository of each language landed before (19 ids in 18 sweeps); 42 sweeps in
all, 0 differences. The full suite: 1,031 files passed and 2 skipped, 13,918
tests passed, 0 failed. Speed was not measured on Linux.

## Ruby (policy `Ascii`)

tree-sitter-ruby's scanner asks the platform about characters, so its UTF-16
tree is the reference's only for an all-ASCII text: `ruby` is on `Ascii`, as
C++, Rust and the TypeScript family are. A Ruby file with a parse error and a
character outside ASCII still defers, with the ordinary `defer:` message;
every other Ruby file is read natively. Ruby has no branch of its own that
tests `hasError` and reads no source text with patterns: the work was the
walker (`ruby.rs`) read against `languages/ruby.ts` and every path of
`tree-sitter.ts`, `function-ref.ts` and `tree-sitter-helpers.ts` a Ruby node
reaches, function by function (the `visitNode` hook, the dispatch ladder and
the body walker, `extractBareCall`, `extractImport` with
`emitRubyRequireRefs`, the Ruby branch of `extractCall`, `extractVariable`'s
Python and Ruby branch, `extractClass` / `extractFunction` / `extractMethod`
with `isStatic` and `getVisibility`, `extractInheritance`,
`extractDecoratorsFor`, the function-value capture and flush with `RUBY_SPEC`,
the value references and the parse warning). Two of the differences it found
were on clean trees, there before the walker read trees with errors (marked
*clean* below). Every one is pinned in `kernel-error-tree-parity.test.ts`.

| Shape | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)`; every node but the file is a symbol, a module and an import too | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| a `def` written in a body whose name is a zero-width MISSING identifier (`def;(inner(1)`) | `nestedName && nestedName !== '<anonymous>'` is false: the hooks asked next (React's handler hooks, curried wrappers, declarator-bound functions, constructor members) are TypeScript's and JavaScript's alone, so the `def` is walked as any node, its calls the enclosing method's, and no visibility is asked for it | `visitFunctionBody` | extracted it: no node, its body not walked, and a visibility asked, which fills the visibility memory | an empty name is no name |
| a bare call that is a zero-width MISSING identifier in a body (`def o` then `,do B`) | `extractBareCall` returns `''` and `if (calleeName && …)` makes no call | `visitFunctionBody` | a `calls` reference named `''` | none for an empty name |
| a `block` that error recovery leaves right after a scope node (a `def`, an assignment) | the value-reference scope takes in its node's next named sibling when it is a `block` or a `function_body` (written for Dart and Pascal; Ruby has a `block`) | `flushValueRefs` | the scope node alone | the sibling, walked first (not reached by 200,000 random-token texts: the grammar hangs a `block` on a call; the reference's text kept on reading alone) |
| `require_relative "../"` in a file one folder down (*clean*) | `path.posix.normalize('lib/../')` is `./`, which holds a `/`: a `./.rb` file reference | `emitRubyRequireRefs` | `.`, no reference | Node's rule: a relative path that normalizes to nothing is `./` when it ended in a separator |
| a required path with U+FEFF or U+0085 at its ends (*clean*) | JavaScript's `trim()`: U+FEFF goes, U+0085 stays | `extractImport` (ruby.ts), `emitRubyRequireRefs` | Rust's `trim`, the reverse for both | `js_trim` |
| an `ERROR` child of the program, of a body, of a class or module body | recursed into like any node | `dispatchNode`, `visitFunctionBody` | the same | none |
| a `def`, a `class` or a `module` named by a zero-width MISSING node, or with no name at all | `createNode` returns null for an empty name: a `def` or a class gets its visibility asked and no node, and its body is not walked; the module hook returns false and the module is walked as any node | `createNode`, the `visitNode` hook, `extractFunction` / `extractMethod` / `extractClass` | the same, in the same order | none |
| visibility beside an error, and of a `def` whose parent is an `ERROR` | `getVisibility`: back over `previousNamedSibling` to the nearest `private` / `protected` / `public` call, with a memory per tree and parent of the last method it answered for, filled in the order the walk asks | `getVisibility` | the same rule and the same memory, asked for the same nodes in the same order | none (below) |
| a call without a method name, a call on an empty receiver, `Foo.new` broken | `if (!methodName) return`; the receiver's text as written; `/^[A-Z]/` on the last `::` segment | `extractCall` (ruby branch) | the same | none |
| `include`, `extend` and `prepend` with broken or missing arguments | the `arguments` field or the first `argument_list`; only `constant` and `scope_resolution` arguments | the `visitNode` hook | the same | none |
| `require` with a broken argument | the first `identifier`, `argument_list`, `string`, `string_content` child by kind | `extractImport` (ruby.ts) | the same | none (the children are now read with a cursor, not by index) |
| `method(:x)` and hook-DSL symbols beside an error | `RUBY_SPEC`: `argument_list` and `pair` values, `block_argument` a layer, `call` and `simple_symbol` special forms, `rubyEnclosingCall` within four parents | `captureFnRefCandidates`, `normalizeValue`, `normalizeSpecial` | the same | none |
| templating left in source (`<% %>`), heredocs and `%`-literals that never close, `__END__`, newer syntax than the grammar's | `ERROR` nodes and loose tokens, walked as above | — | — | none |
| a Ruby text with an error and a character outside ASCII | — | — | defers (`Ascii`) | none |

Read against the reference with no change needed: the dispatch ladder (no
Ruby kind is in `INSTANTIATION_KINDS`, `STATIC_MEMBER_LANGS`,
`TYPE_ANNOTATION_LANGUAGES`, `CLASS_EXPRESSION_LANGUAGES` or the TypeScript
chain set; `method_call`, `object` and `object_expression` are no kinds of this
grammar; a top-level `def self.x` is a function by `extractMethod`'s gate),
`createNode` and the qualified name, `extractName` (no Ruby kind reaches the
declarator branches), `getPrecedingDocstring` (no Ruby kind is a docstring
wrapper), `isRubyClassMethod`, `isRubyConstantPath`, `rubyConstructedClass`,
`extractVariable` (`left ||` the first named child, `right ||` the second),
`extractInheritance` (`superclass`: its first named child as written, an empty
one too), `extractDecoratorsFor` (no Ruby kind is a decorator), the
function-value flush (its gate and its first-use key) and the value-reference
flush (its declarator count reads `assignment` alone in this grammar). No hash
container's order reaches the output, and no Ruby path asks the runtime's
Unicode tables. The language file keeps state in one module-level `WeakMap`,
`RUBY_VISIBILITY_SEEN`, keyed by the tree object (then by a parent's id): every
extraction parses a tree of its own, so no answer crosses files. Within a
tree the memory's answer is a fresh walk's: a parent's children are asked for
in source order (nothing visits two methods of one parent out of order: the
walk is depth first in child order and asks for each `def` and class once),
and the remembered node is always a sibling the fresh walk would pass. The
walker keeps the same memory and asks in the same order, so the two agree on
every node, broken trees included.

The walker reads a node's parent through tree-sitter in four places (a bare
call's identifier, `isRubyClassMethod`, the visibility memory's key, a symbol's
enclosing call) and its previous named sibling in two (visibility, the
docstring): the same C functions of the same tree-sitter version (0.25.10) on
the same tree as the reference's, so the answers are the same; a bare call's
identifier is the only one of them that can be a zero-width MISSING node, and
the pinned shape above takes that path.

Which rows a text reaches: the walker of the previous build was set on
`Ascii` and run against the test file's Ruby texts: the parse warning, the
nested `def` without a name and the bare call without a name gave differences
(the fixture and eight shapes), and so did the three clean-tree texts; the
`block` after a scope node was reached by no text and is the reference's text
kept on reading alone.

Shapes left deferring: a Ruby file with a parse error and a character outside
ASCII (policy).

Reference bugs met and kept: none new.

### Results for Ruby

All measured on the build of this change (macOS, Apple silicon).

**Where the errors are.** Ordinary Ruby parses clean: sinatra (147 files),
rails (3,517), tzinfo-data's generated zones (609) and syntax_suggest (52)
have no file whose tree has an error, and discourse 3 of 13,359. The files
with errors are test inputs: typeprof's scenarios 418 of 521 (each holds
several files and `## update` sections in one text), sorbet's test data 215 of
5,633, ruby/ruby 28 of 7,508, truffleruby 26 of 8,915, ruby/spec 11 of 4,473,
ruby-lsp 4 of 373. Of those 705 files 694 are all ASCII and now read natively
(98.4%); 11 still defer by policy (ruby/ruby 4, truffleruby 6, typeprof 1).

**Parity, real code** (`kernel-parity.mjs --lang ruby`, then the
emission-order check over the same files, full objects): the eleven
repositories above, 45,107 files, 694 read from a tree with an error, 11
deferred, every deferral a file with a parse error and a character outside
ASCII; 0 differences and 0 kernel failures in either compare.

**Parity, damaged and scrambled code** (sinatra, syntax_suggest, sorbet's test
data, ruby/spec's language specs, ruby/ruby's prism tests, activesupport's
`lib`, discourse's rake tasks: 4,263 files): `--damage 3` with seeds 101 and
202, 25,578 damaged texts (34,104 compares with the files as written), 6,205
read from a tree with an error; `--scramble 12` with seeds 303 and 404,
102,312 scrambled texts (110,838 compares), 49,269 on a tree with an error;
0 kernel failures, 0 timeouts, no hang. Eleven texts differ, every one with a
character outside ASCII and native trees that are clean in both encodings
(the scanner answers differently outside ASCII, "Why some texts differ outside
ASCII" above), and every one differs the same way on the previous build,
which also walks the clean tree. The emission-order check over the same files with three damaged copies each and its own generator (two seeds) found five more of the same class, the same on the previous build. Hand-built and
random-token texts (`lang-adversarial` with a Ruby profile: the shapes of the
table, visibility beside errors and under an `ERROR`, requires, mixins,
heredocs, `%`-literals, `__END__`, templating, newer syntax, characters
outside ASCII at every position class; `.rb` and `.rake`; two seeds):
83,241 texts, 79,192 with an error in the reference's tree, every tree equal to the wasm tree where the policy reads it, 0 failures, no deferral outside the policy; two texts differ, both outside ASCII with clean native trees and both the same on the previous build, and two hit the scanner fault below and were set apart. The crash check (the walker fed cut and damaged
Ruby, Python, C and TypeScript files through `extractFile`): 8,757 cases, 0
crashes, 0 errors that were neither `defer:` nor `timeout:`.

**A fault of the grammar met on the way, not of this change.** Two of the
random-token texts make tree-sitter-ruby's scanner fail its own assertion
when it restores a saved state (`assert(size == length)` in `deserialize`).
Natively the assertion aborts the process, on the UTF-8 parse every Ruby file
gets, so the previous build aborts on them as this one does; in the wasm
build the assertion has no function behind it, the parse throws, and the
reference's Ruby parser fails every file after it. Such a text was counted
apart and not compared. *Fixed since:* the cause is the scanner's saved state,
which held an open heredoc's word length in one byte, so a word of 256 to
about 1,019 characters (here a backtick heredoc whose word ran to the end of
the text; in real code `out <<"…"` with a long string, or a half-typed
`<<'SQL`) came back too short. The grammar is now carried in the repository
with upstream's fix (ad907a69, in no release yet), natively and in the wasm
(`docs/grammars/tree-sitter-ruby.md`); both texts, and the shrunk one, now
parse in both engines and extract the same, and
`ruby-heredoc-long-word.test.ts` pins the shapes.

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers (the default environment and `CODEGRAPH_KERNEL=0`), on one repository
per kernel language, four CFML repositories and the test fixtures: 31 of 31
graphs identical each way; with the kernel, the Ruby corpora (syntax_suggest,
sorbet's test data, ruby/spec, ruby/ruby's tests, tzinfo-data, rails,
discourse's `lib`, typeprof, ruby-lsp): 9 of 9 identical (the
kernel now reads what the previous build deferred, and reads it as the
reference does). The every-language sweep over one repository per language,
one damaged copy per file, against the previous build: line for line the same
but for Ruby (sinatra: 41 texts read from a tree with an error and 8
deferred, where 49 deferred).

**Speed** (whole-folder extraction on the engine's path, one process per arm
per round, arms interleaved and their order rotated, medians of five rounds;
load average 2.5 to 5 from other agents):

- Files with errors, this build's kernel arm / the reference / the previous
  build's kernel arm (which deferred every file with an error): sorbet's test
  data (215 of 3,448 files with an error) 338 / 623 / 353 ms; ruby/ruby's
  tests 2,000 / 3,230 / 2,023 ms.
- Clean path against the previous build (no shared code changed; `Ascii` asks
  each text whether it is all ASCII before the parse): sinatra 113.2 → 114.9
  ms, rails 3,229 → 3,268 ms (1.5% and 1.2%, within the run-to-run noise of a
  shared machine; the reference takes 237 and 5,640 ms).
- Large files (best of five, the kernel's arm against the reference's; all
  ASCII; three local errors in each broken one), 0.3 / 1.2 / 3.9 MB (4.1 MB
  on disk): one class of methods calling each other with a visibility call
  every 50 methods, broken 150 / 604 / 1,950 ms against 156 / 629 / 1,969 ms;
  top-level assignments, calls and requires, broken 120 / 486 / 1,581 against
  195 / 757 / 2,579 ms; one method whose body is a single `case` of many
  `when` arms, broken 119 / 469 / 1,513 against 123 / 467 / 1,530 ms. Linear
  in the size (3.95 to 4.06 times the time for 4 times the size, 3.23 to
  3.25 for 3.25), as the reference's. The clean twins take 99 / 399 / 1,286,
  83 / 333 / 1,081 and 75 / 292 / 948 ms: a broken file costs its second,
  UTF-16 parse, which brings the class and `case` shapes to the reference's
  time.

**The review** (a second model, on its own build and on repositories the runs
above did not use): the changed reads of the walker against their lines of the
reference (the parse warning, the nested `def` test of `visitFunctionBody`,
`extractBareCall` and the caller's test of its result, the two trims and the
path normalization of a `require`, the value-reference scope's following
`block`), and `getVisibility` line by line with its memory per tree and per
parent: the walker asks for the same nodes in the same order, and compares
positions the same way. The review raised no finding. Its own sweeps found 14
differences, and each was put through both builds one by one: every one is a
text with a character outside ASCII whose native tree is clean in both
encodings, and differs the same way on the previous build. They are the known
class in which the native and the wasm parser disagree on a text outside ASCII
(an identifier with such a letter followed by `!` or `?`, for one), not a read
of a tree with an error; Ruby's scanner shows it more than the other
grammars'.

The reviewer's own build and repositories the runs above did not use (rack,
devise, jekyll, sidekiq, rake, rubocop: 2,530 files), macOS: random-token and
hand-built texts (832 of them written from the reference's side before the
change was reported) 114,769 over two seeds, every tree equal to the wasm tree
where read; `--damage 3`, two seeds, 20,177 texts, 3,991 from a tree with an
error; `--scramble 8`, two seeds, 45,540 compares, 20,035 on a tree with an
error. 14 differences (6, 6 and 2), all of the class above. Whole-project
graphs against the previous build, one repository per language and the six
above: 32 of 32 identical. Speed (medians of seven rounds, three arms in turn;
the previous kernel build / this one / the reference): rubocop 1,283 / 1,296 /
2,580 ms, jekyll 104 / 104 / 213 ms, rack 127 / 128 / 269 ms, sorbet's test
data 353 / 337 / 625 ms, typeprof 388 / 324 / 331 ms. Broken files of 0.31 /
1.26 / 4.09 MB, linear in three shapes: a class of methods 153 / 605 / 1,955
ms against the reference's 159 / 618 / 2,017, top-level statements 125 / 490 /
1,590 against 193 / 762 / 2,541, one `case` of many arms 122 / 471 / 1,525
against 123 / 470 / 1,526.

The change was then put on the stack by the reviewer (the shared test file,
the changelog, the document, the plan's rows and the policy table merged
keeping every language, this change's section of the test file under the next
letter; the walker, its fixtures and its parity test are the reviewed
commit's, byte for byte). This change was checked as the third of three
changes stacked on main in the order they land (PHP, C#, Ruby): each layer on
its own tree, and the whole on the head of the stack. On this change's own
tree, macOS: the build and the kernel build are clean; `cargo test --release`
99 passed; the kernel suites 32 files, 1,079 tests passed. On the head of the
stack, macOS: the regression gate (`npm run gate`) PASS (174 projects, 171
growth cases, `expected.json` unchanged); the full suite 1,031 files passed
and 2 skipped, 13,928 tests passed, 0 failed. Ruby against the reference
there, full objects in emission order: 37,385 random-token and hand-built
texts (the reviewer's 832 among them), every tree equal to the wasm tree where
read; 1 difference, of the class above (a name with a letter outside ASCII,
the native tree clean, the same on the previous build), and 1 text set apart
(the grammar's scanner assertion). `kernel-parity.mjs --damage 1 --scramble 4`
over devise, rack, rake and sidekiq: 3,330 texts, 2,332 compared (998
deferred), 1,214 of them on a tree with an error, 0 differences; the same
sweep over one repository of each language landed before (19 ids in 18
sweeps), 0 differences. Speed on macOS, whole folders on the engine's path,
the default route against the reference (medians of seven interleaved rounds,
node counts equal): rack 262 → 127 ms, sidekiq 249 → 132 ms, rubocop
2,574 → 1,293 ms, jekyll 211 → 104 ms (1.89 to 2.06 times the reference's
speed).

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,076 tests passed; the error-tree test file and the languages' own test files
44 files, 901 tests passed. Ruby against the reference in emission order:
devise, rack, rake and sidekiq with damage, 2,207 texts, 455 from a tree with
an error, and 37,385 random-token and hand-built texts; 0 differences (the one
text that differs on macOS reads the same in both parsers here), 1 text set
apart (the grammar's scanner assertion). `kernel-parity.mjs --damage 1
--scramble 4` with one seed gives macOS's counts line for line on all four
repositories and on one repository of each language landed before (19 ids in
18 sweeps). The sweeps over the four repositories and the speed runs were made
twice: the archives of the first run carried macOS resource-fork files, which
were swept as source files (0 differences, but counts that could not equal
macOS's); the numbers here are the second run's, on the source files alone.
Speed there, the default route against the reference (medians of three passes,
arms in turn, twice): rack 336 → 149 ms, sidekiq 317 → 152 ms (2.09 to 2.26
times). The full suite: 1,028 files passed and 5 skipped, 13,829 tests passed,
0 failed.

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,076 tests passed; the error-tree and function-pointer test files 561 tests
passed. `kernel-parity.mjs --damage 1 --scramble 4` with one seed gives
macOS's counts line for line on devise, rack, rake and sidekiq, and on one
repository of each language landed before (19 ids in 18 sweeps); 42 sweeps in
all, 0 differences. The full suite: 1,031 files passed and 2 skipped, 13,918
tests passed, 0 failed. Speed was not measured on Linux.

## Swift (policy `Ascii`)

tree-sitter-swift's scanner asks the platform about characters (`iswspace`,
`iswalnum`), so its UTF-16 tree is the reference's only for an all-ASCII
text: `swift` is on `Ascii`, as C++, Rust and the TypeScript family are. A
Swift file with a parse error and a character outside ASCII still defers,
with the ordinary `defer:` message; every other Swift file is read natively.
The route point runs Swift's pre-parse (a protocol composition's
line-leading `&` moved up a line, same length and line count) and the kernel
parses its output, as the reference parses it; nothing of Swift reads the
source as written (no `signatureAsWritten`, `readAsWritten` or
`reExportAsWritten`), so every text and column the walker reports is the
pre-parsed text's, the reference's own. Swift has no branch of its own that
tests `hasError`: the work was the walker (`swift.rs`) read against
`languages/swift.ts` and every path of `tree-sitter.ts`, `function-ref.ts`
and `tree-sitter-helpers.ts` a Swift node reaches, function by function.

| Shape | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)`; every node but the file is a symbol, an import too | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| a call whose callee is a `#selector(…)` (*clean*: `#selector(f)(x)`) or an `attribute` | the member branch takes `selector_expression` and `attribute` callees as it takes `navigation_expression`: the second named child is the method, and a `#selector` has none, so no call | `extractCall` | the callee's text as the call's name, `#selector(f)` | the member branch for the reference's five callee kinds |
| an extension of a member type whose last segment is a zero-width MISSING node | `resolveName`'s `if (hookName)`: an empty last segment is no answer, the `name` field's text is the name | `extractNameRaw` | named it `''` (no node, body unwalked) | an empty last segment falls through |
| a function written in a body whose name is empty: `func (x: Int) -> Int { … }`, its name a `bang` around a zero-width MISSING `!` | `nestedName && nestedName !== '<anonymous>'` is false: walked as any node, its calls the enclosing scope's | `visitFunctionBody` | extracted it: no node, body unwalked | an empty name is no name |
| a return type that is an optional with no user type (`[Int]?`) | `if (typeNode)`: passed over, the loop goes on to the next child | `extractSwiftReturnType` | returned no type there | the loop goes on |
| an enum entry with a `class_body`, or without a `name` field | the body walked with the member pushed (`enum_member` is class-like); each identifier-like child, else the entry's own text | `extractEnum`, `extractEnumMembers` | not looked for | ported (the grammar gives an entry neither: kept as the reference's text) |
| a `function_body` right after a value-reference scope's node | taken into the scope (Dart's and Pascal's shape) | `flushValueRefs` | not looked for | ported: tree-sitter's `nextNamedSibling`, asked only of a tree with an error (no scope node of a clean tree is followed by one: below) |
| JavaScript's `trim()` and `trimStart()` on an import's statement, a decorator name, a return type, an assignment's right side, a labelled argument, a `#selector` text, a binding's `let` | U+FEFF trimmed, U+0085 kept | `extractImport`, `extractDecoratorsFor`, `extractSwiftReturnType`, `captureFnRefCandidates`, `swiftPropertyInfo` | Rust's `trim` | `js_trim` (no text reaches it: a node's text starts and ends on a token, and the scanner reads either character between tokens as an error, which defers) |
| an `ERROR` child of the file, of a type body, of a body | recursed into like any node | `dispatchNode`, `visitFunctionBody` | the same | none |
| a declaration, a property, an enum case or an import named by a zero-width MISSING node | `createNode` returns null for an empty name; a computed property without a node walks nothing of its getter | `createNode` | the same | none |
| `#if` around half a declaration (both branches open the same body), syntax newer than the grammar (a `sending` result) | `ERROR` nodes and loose tokens, walked as above | — | — | none |
| a text with an error and a character outside ASCII | — | — | defers (`Ascii`) | none |

Read against the reference with no change needed: the dispatch ladder and the
body walker branch by branch (of the kinds the other grammars' branches test,
Swift has `assignment`, `macro_invocation` and `identifier`, each read as the
reference reads it; `constant_declaration`, `struct_declaration`,
`enum_declaration`, `block` and `assignment_expression`, named in Swift's
extractor or the shared code, are none of its kinds), `createNode`, the hooks
(`getVisibility`, `isStatic`, `isAsync` and `classifyClassNode` by a
`modifiers` node's text and a keyword child; `getSignature` and the parameter
type references read a `parameter` field the grammar does not have),
`extractFunction` / `extractMethod` / `extractClass` / `extractStruct`
(`extractAggregate`) / `extractEnum` / `extractInterface` /
`extractTypeAlias`, the dedicated property branch (#1020) and
`swiftPropertyInfo`, `extractVariable`'s Swift branch, `extractImport` and its
hook, `extractCall`'s Swift paths (the wrappers, the `<inner>().m` encoding,
the type path, literal receivers), `extractStaticMemberRef`,
`extractInheritance`, `extractDecoratorsFor`, the type annotations, the
function-value capture (`SWIFT_SPEC`; `normalizeSpecial`'s `field` read is
none of Swift's fields) and its flush, and the value-reference capture,
shadow prune and flush. No hash container's order reaches the output, no path
asks the runtime's Unicode tables, and `languages/swift.ts` keeps no state
between files. The walker asks tree-sitter for every parent and sibling it
reads (`node.parent()` in the static member read, the previous siblings of a
decorated declaration, a value-reference scope's next sibling), so a
zero-width node is answered as the reference's. The scope's next sibling is
asked only of a tree with an error, so a clean file pays nothing for it: the
grammar has no `block` node (its `_block` is hidden), and a `function_body`
is the last child of a function, `init`, `deinit` or protocol function
declaration, after the parts of that declaration's own head, so no scope node
(a `function_declaration`, `property_declaration` or
`protocol_property_declaration`) is followed by one on a clean tree; over the
3,780 clean Swift files of the seven projects below, the reference's parser
gives no node of those kinds a `function_body` or `block` for its next named
sibling (nor over their 636 files with an error).

Which rows a text reaches: the base build put on `Ascii` for one thread and
the hand-built and random texts below run against it. The parse warning, the
`#selector` callee (on a clean tree too) and the nameless nested function
gave differences: a `func` in a body with parameters and a return type and no
name parses as a function declaration whose name is a `bang` around a MISSING
`!` (without the return type it is an `ERROR` and `<anonymous>` on both
sides). The empty extension segment, the optional return type, the enum
entry's body and fallbacks and the value scope's sibling gave none, and no
text could be shown to reach them: an extension's dotted name that ends in a
dot is a one-segment `user_type` and an `ERROR` holding the dot, not a
`user_type` with a missing last segment; a second return type after an
optional is an `ERROR` beside it; the grammar's `enum_entry` has a required
`name` and no `class_body` (a `{` after a case is an `ERROR` in the enum's
body); and a `function_body` is only ever
reduced inside the declaration it belongs to in the texts tried (`init`,
`deinit`, `subscript` and nameless `func` after a declaration on one line).
Those rows are the reference's text kept on reading alone; the JavaScript
`trim` row cannot be reached (above).

Shapes left deferring: a file with a parse error and a character outside
ASCII (policy). Of the 636 files with a parse error among 4,416 Swift files of
the seven projects below, 582 are all ASCII and now read natively; 54 still
defer, and none of them begins with a byte order mark. The share of files
with an error was the share deferred before; after, the share that defers:
Alamofire 6 of 102 files, 0 defer; IceCubesApp 2 of 431, 0; GRDB.swift 15 of
481, 4; swift-crypto 35 of 264, 11; swift-composable-architecture 50 of 798,
14; swift-protobuf 4 of 502, 0; the Swift compiler's test inputs 524 of
1,838, 25.

### Results for Swift

All measured on the build of this change (macOS, Apple silicon).

**Where the errors are.** Seven projects: Alamofire, IceCubesApp (a SwiftUI
application with property wrappers), GRDB.swift and swift-crypto (libraries
that compile for several platforms, with many `#if` blocks),
swift-composable-architecture (macros and the newest syntax), swift-protobuf
(generated code) and the Swift compiler's test inputs (`test/Parse`, `decl`,
`expr`, `Macros`, `stmt`, `Generics`, `Sema`). The first error of a file is
most often a `#if` line inside a declaration (swift-crypto), a call whose only
argument is `()` (`send(())`), an attribute with arguments, an editor
placeholder (`<#T#>`), and in the compiler's inputs the deliberately broken
texts, macro expansion names and embedded JSON. Most of the newest syntax
parses on this grammar; a `sending` result and `borrowing x = y` do not.

**Parity, real code** (`kernel-parity.mjs --lang swift`, then the
emission-order check over the same files): Alamofire 102 files (6 read from a
tree with an error), IceCubesApp 431 (2), GRDB.swift 481 (11, 4 deferred),
swift-crypto 264 (24, 11 deferred), swift-composable-architecture 798 (36, 14
deferred), swift-protobuf 502 (4), the compiler's test inputs 1,838 (499, 25
deferred); every deferral a file with a parse error and a character outside
ASCII. 0 differences and 0 kernel failures.

**Parity, damaged and scrambled code** (six of the corpora, 3,914 files):
`--damage 3` with seeds 101 and 202, 23,484 damaged texts, 10,489 read from a
tree with an error, 2,772 deferred by policy; `--scramble 15` with seeds 303
and 404, 117,420 scrambled texts, 61,791 read from a tree with an error,
55,266 deferred by policy; 0 differences, 0 kernel failures, 0 timeouts.
Random-token and hand-built texts (a Swift profile: declarations, names cut
short, `#if`, attributes and property wrappers, `#selector`, compositions the
pre-parse joins, and characters outside ASCII at every position class),
68,960 over two seeds, 68,046 with an error: every tree read through the
policy equal to the wasm tree, 0 differences, 0 failures, 0 deferrals outside
the policy. The same texts on the previous build put on `Ascii` for one
thread: 14,448 differences, every one a row of the table above (the parse
warning 14,314, the nameless nested function 71, the `#selector` callee 63).
The crash check (the Swift walker fed cut and damaged Swift, Python, Kotlin,
Java and JavaScript files through `extractFile`): 9,738 cases, 0 crashes, 0
errors that were neither `defer:` nor `timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers, on one repository per kernel language, four CFML repositories and
the test fixtures: 31 of 31 graphs identical each way; with the kernel, six
of the Swift projects above (all but the compiler's test inputs, whose index
the previous build did not finish: its resolution ran past seven minutes and
was stopped): 6 of 6 identical. The every-language sweep over one repository
per language: the same counts, deferrals and differences per language as the
previous build but Swift's (48 texts read from a tree with an error and 10
deferred, where the previous build deferred all 58).

**Speed** (interleaved medians of seven rounds, whole-folder extraction on
the engine's path; load average 2 to 27 from other tasks):

- Files with errors, this build's kernel arm, the reference arm, and the
  previous build's kernel arm (which deferred every Swift file with an
  error): the compiler's test inputs (524 of 1,838 files with an error) 1,260
  / 1,555 / 1,695 ms; swift-composable-architecture (50 of 798) 573 / 784 /
  609 ms; IceCubesApp (2 of 431) 247 / 444 / 262 ms.
- Clean path against the previous build (`swift` now asks every text
  whether it is all ASCII before the parse; no shared code changed), the
  clean files of three projects: Alamofire 234.9 → 235.5 ms, GRDB.swift
  1,216.4 → 1,225.2 ms, swift-protobuf 2,642.5 → 2,659.9 ms (0.3 to 0.7%
  slower on all three).
- Large files (best of five, the kernel's arm against the reference's; three
  shapes, each clean and broken; all ASCII): one class of many methods, a
  file constant read by each, broken by local errors (every method a value
  scope whose next sibling is asked of tree-sitter), 126 / 501 / 1,614 ms at
  0.3 / 1.2 / 3.9 MB against 206 / 746 / 2,407 ms; many `#if` blocks, each
  around one member, 136 / 538 / 1,732 against 212 / 843 / 2,701 ms; one
  `switch` of many cases that ends in an error at the end of the file (parsed
  twice), 112 / 429 / 1,408 against 160 / 537 / 1,847 ms. Linear in the size
  (3.85 to 3.98 times the time for 4 times the size, 3.22 to 3.28 for 3.25).
  The clean twins take 81 / 322 / 1,039, 90 / 357 / 1,170 and 70 / 265 / 853
  ms (the previous build: 81 / 323 / 1,037, 90 / 355 / 1,163, 67 / 259 / 847):
  a broken file costs its second, UTF-16 parse, and the error at the end of
  the `switch` makes it 1.6 times its clean twin's time, still faster than
  the reference.

**The review** (a second model, on its own build and on repositories the runs
above did not use): the walker in full against `languages/swift.ts` and every
path of the shared extractor a Swift node reaches (the call wrappers and the
member branch of `extractCall`, an extension's name, the visibility, static
and async tests, the return type's loop, the dedicated property branch, the
body walker's nested-function test, the enum entries, the function-value
capture and the value-reference flush), and each field and node kind the
walker asks for against the grammar. The review raised one finding, fixed
before this commit: the walker found a value-reference scope's next sibling
with its own copy of tree-sitter's lookup. It now asks tree-sitter, and only
for a tree with an error. That a clean tree never needs the question was then
counted with the reference's parser on repositories the author did not use:
39,617 declarations of the kinds a scope can be, in 1,630 clean files, none
followed by a `function_body` or a `block`. Asked once per scope the lookup is
linear: 117 / 452 / 1,880 ms for one broken file of 5,000 / 20,000 / 80,000
members.

The reviewer's own build and repositories the runs above did not use (vapor,
swift-nio, Kingfisher, SnapKit, swift-argument-parser, RxSwift: 1,819 files),
macOS: random-token and hand-built texts (768 of them written from the
reference's side before the change was reported) 111,728 over two seeds, every
tree equal to the wasm tree where read; `--damage 3`, two seeds, 14,430 texts,
3,004 from a tree with an error; `--scramble 8`, two seeds, 23,120 compares,
18,426 on a tree with an error; 0 differences in all three. Whole-project
graphs against the previous build, one repository per language and the six
above: 32 of 32 identical. Speed (medians of seven rounds, three arms in turn;
the previous kernel build / this one / the reference): vapor 324 / 319 / 464
ms, RxSwift 1,088 / 1,089 / 1,603 ms, Kingfisher 354 / 296 / 498 ms, swift-nio
2,067 / 1,661 / 2,203 ms, the Swift compiler's `test/Parse` 294 / 227 / 262
ms. Broken files of 0.31 / 1.26 / 4.09 MB, linear in three shapes: members of
one class 132 / 500 / 1,603 ms against the reference's 194 / 736 / 2,382,
`#if` blocks 142 / 540 / 1,739 against 209 / 831 / 2,650, one `switch` with
its error at the end 112 / 425 / 1,391 against 159 / 536 / 1,741.

The change was then put on the stack by the reviewer: main gained three
languages after the commit was written, so the shared test file, the
changelog, the document and the policy table were merged keeping every
language, this change's section of the test file under the next letter; the
walker, its fixtures and its parity test are the reviewed commit's, byte for
byte. This change was checked as the first of three changes stacked on main in
the order they land (Swift, Kotlin, Scala): each layer on its own tree, and
the whole on the head of the stack. On this change's own tree, macOS: the
build and the kernel build are clean; `cargo test --release` 99 passed; the
kernel suites 32 files, 1,109 tests passed. On the head of the stack, macOS:
the regression gate (`npm run gate`) PASS (174 projects, 171 growth cases,
`expected.json` unchanged); the full suite 1,031 files passed and 2 skipped,
14,046 tests passed, 0 failed. Swift against the reference there, full objects
in emission order: 35,857 random-token and hand-built texts (the reviewer's
768 among them), every tree equal to the wasm tree where read, 0 differences.
`kernel-parity.mjs --damage 1 --scramble 4` over Kingfisher, SnapKit,
swift-argument-parser and vapor: 4,038 texts, 2,741 compared (1,297 deferred:
a text with an error and a character outside ASCII), 1,660 of them on a tree
with an error, 0 differences; the same sweep over one repository of each
language landed before (22 ids in 21 sweeps), 0 differences. Speed on macOS,
whole folders on the engine's path, the default route against the reference
(medians of seven interleaved rounds, node counts equal): Kingfisher 490 → 294
ms, vapor 456 → 312 ms, RxSwift 1,593 → 1,088 ms, swift-nio 2,204 → 1,664 ms
(1.32 to 1.67 times the reference's speed).

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,194 tests passed; the error-tree test file and the languages' own test files
40 files, 915 tests passed. Swift against the reference in emission order:
Kingfisher, SnapKit, swift-argument-parser and vapor with damage, 2,668 texts,
698 from a tree with an error, 0 differences; 35,857 random-token and
hand-built texts, 1 difference and 1 tree that is not the wasm tree.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line on SnapKit and on one repository of each language landed before
(22 ids in 21 sweeps); on Kingfisher, swift-argument-parser and vapor Windows
reads 1, 1 and 2 texts that macOS defers, one of them (a damaged file of
Kingfisher) with a difference. Each of those texts, and the random one that
differs, holds a character outside ASCII that the native parser reads
differently on the two platforms. Measured: on Windows it takes U+0085, U+2028
and U+3000 for spaces, as the wasm parser does, and U+00A0, U+1680, U+2007 and
U+202F as well, which the wasm parser does not; on macOS it takes none of
them. So on Windows such a text's native tree is clean and it is read, where
on macOS the native tree has an error and it defers. Where the wasm parser
does not take the character for a space its tree has an error and the result
differs from the reference: the damaged file of Kingfisher (a U+00A0) and the
random text (a U+1680), on the previous build on Windows as well. It is the
known class in which the two parsers disagree on a text outside ASCII, not a
read of a tree with an error. The tree that is not the wasm tree is an
all-ASCII random text with a NUL character right after `#endif`: there the
grammar's scanner reads one byte past the end of its own table, the native
parser on Windows takes the NUL into the directive's token, and the tree
differs from the wasm tree on the previous build as on this one; the
extraction of that text is the reference's. The grammar is the same before and
after this change. Speed there, the default route against the reference
(medians of three passes, arms in turn, twice): Kingfisher 605 → 350 ms, vapor
562 → 387 ms (1.46 to 1.73 times). The full suite: 1,028 files passed and 5
skipped, 13,947 tests passed, 0 failed. *Fixed since* (the NUL after
`#endif`): the scanner matched `#if`, `#elseif`, `#else` and `#endif` against
string literals and kept a word that had matched up to its terminator as a
candidate when the next character was a NUL (or the end of the file), so it
went on matching the bytes after the literal against the text: on Windows the
native token went on over the NUL, and on macOS the two engines' tokens
differed after `#elseif` or `#if` and a NUL. A directive word now ends at its terminator, in the vendored
scanner and in the wasm alike: upstream's commit `0c5444e4`, in no release
yet, carried in the patch (`docs/grammars/tree-sitter-swift.md`).

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,194 tests passed; the error-tree and function-pointer test files 679 tests
passed. `kernel-parity.mjs --damage 1 --scramble 4` with one seed gives
macOS's counts line for line on Kingfisher, SnapKit, swift-argument-parser and
vapor, and on one repository of each language landed before (22 ids in 21
sweeps); 45 sweeps in all (12 more repositories of the languages landed
before), 0 differences. The full suite: 1,031 files passed and 2 skipped,
14,036 tests passed, 0 failed. Speed was not measured on Linux.

## Kotlin (policy `Ascii`)

tree-sitter-kotlin's scanner asks the platform about characters, so its UTF-16
tree is the reference's only for an all-ASCII text: `kotlin` is on `Ascii`, as
C++, Rust and the TypeScript family are. A Kotlin file with a parse error and a
character outside ASCII still defers, with the ordinary `defer:` message; every
other Kotlin file is read natively. The text the kernel receives is already
pre-parsed (`preParseKotlin`: the `fun` of a `fun interface` at a line's start
blanked, a function type's receiver qualifier blanked, a split primary
constructor's keyword blanked, a `when` guard's `if`, `..<` and `?.()`
rewritten, each keeping every offset), and nothing of Kotlin reads the source as
written (no `readAsWritten`, `signatureAsWritten` or `reExportAsWritten`), so
every text the walker reads is the one the reference reads. `languages/kotlin.ts`
keeps no state between files or calls.

Kotlin is the first language whose own hook reads `ERROR` nodes on purpose. The
reference's `visitNode` recovers a `fun interface` the grammar misread: an
`ERROR` or a `function_declaration` holding an anonymous `fun` and a type whose
first `type_identifier` reads `interface` (as a child, or as a child of an
`ERROR` child) is an `interface`, named by the first `simple_identifier` of an
`ERROR` child or else its own, and a `lambda_literal` right after such an
`ERROR` is its body, walked by it. The port had left that branch out, since a
deferring file never reached it; it is ported. The grammar the engine uses now
reads `fun interface` itself, so what reaches the branch is a function whose
return type is the word `interface`, which the grammar takes as a type name
there: `fun f(): interface { g() }` is an interface named `f` in the
reference, on a clean tree too (and the walker made a function of it, a
difference on clean trees before this change). `resolveBody`'s `ERROR` body
(an `ERROR` whose first child is `{`, taken before a `class_body`) was ported
already. The rest was the walker (`kotlin.rs`) read against
`languages/kotlin.ts` and every path of `tree-sitter.ts`, `function-ref.ts` and
`tree-sitter-helpers.ts` a Kotlin node reaches, function by function.

**Phantom errors.** A tree may have the error flag and show no `ERROR` and no
MISSING node to a cursor: the MISSING node is a hidden one. An assignment
without its right-hand side (`x = }`), a class or an enum class without a name
(`enum class { A }`), a property without a name (`val = 1`), an `if` or a
`while` with an empty condition, a contract block (`fun f() contract [...]`),
a receiver type written as type arguments only (`fun <T><T>.f()`), a nested
extension without a name (`fun A?.() { … }` in a body) each leave one: a
zero-width name or type node whose own error flag is set, which is how the
hidden MISSING token shows. The kernel deferred such a file on the flag; the reference
reads the tree as it stands, and only its parse warning reads the flag. Under
`Ascii` the kernel reads it too. On every corpus below the native UTF-16
tree's flag equals the UTF-8 tree's and the wasm tree's, file for file.

| Shape | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)`; the package's `namespace` node and an import are symbols | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| an `ERROR` or a `function_declaration` holding `fun` and a type named `interface` (`fun f(): interface { g( }`; *clean* without the error) | an `interface` named by the `ERROR` child's `simple_identifier`, else its own; the `lambda_literal` after such an `ERROR` is its body | `kotlinExtractor.visitNode` (`isFunInterfaceNode`) | a function, or the node walked as any | the hook's branch ported; a `lambda_literal` is asked for its previous sibling only in a tree with an error (a clean tree has no `ERROR`) |
| an extension whose receiver type's first `type_identifier` is a zero-width node (`fun <T><T>.foo()`) | `getReceiverType` gives `''`, which `if (getReceiverType(…))` and `if (receiverType)` read as no receiver | `extractFunction`, `extractMethod` | `Some("")`: a method qualified `::f` | an empty receiver text is no receiver |
| a `function_declaration` in a body whose name is an empty text (`fun A?.() { g() }`) | `nestedName && nestedName !== '<anonymous>'` is false: walked as code of the enclosing scope (the hooks after the test are JavaScript's) | `visitFunctionBody` | extracted it: no node, and the body not walked | an empty name is no name |
| a value scope whose next named sibling is a `function_body` | the value-reference flush takes the sibling in, walked first | `flushValueRefs` | the scope node alone | the sibling, asked of tree-sitter only in a tree with an error (`function_body` is only a function's, an accessor's or an anonymous function's child in a clean tree, and the grammar has no `block`) |
| an import whose glued comment ends in a NEXT LINE or a BOM (*clean*); a package, a return type, a decorator's name, an assignment's right-hand side at their edges | JavaScript's `trim()` | `extractImport`, `extractPackage`, `getReturnType`, `extractDecoratorsFor`, `captureFnRefCandidates` | Rust's `trim` | `js_trim` |
| an enum entry with no named child | the entry's own text names an `enum_member` | `extractEnumMembers` | nothing | the fallback (an `enum_entry` holds its `simple_identifier`, a MISSING one too: not reachable) |
| a `this::` navigation whose `::` suffix has no named child | `if (id) return …`: the loop goes on to the next suffix | `normalizeSpecial` | returned | the loop goes on (one suffix per navigation: not reachable) |
| a property whose name is an empty text | the hook declines; `extractField` / `extractVariable` look for an `identifier` child and find none | `dispatchNode` | the fn-ref scan only | none: no production of `property_declaration` holds an `identifier` (said at the site) |
| a literal receiver | `LITERAL_RECEIVER_TYPES`, `nil_literal` included | `extractCall` | without `nil_literal` | added (not a Kotlin kind) |
| an `ERROR` child of the file, a class body, a body, a lambda | recursed into like any node | `dispatchNode`, `visitFunctionBody` | the same | none |
| a declaration, a member, an import named by a zero-width MISSING node | `createNode` returns null for an empty name; a class's body is not walked | `createNode` | the same | none |
| a text each pre-parse rewrite changed, with an error left in it | the tree of the pre-parsed text | `preParseKotlin` | the same text (the route point pre-parses) | none |
| a Kotlin text with an error and a character outside ASCII | — | — | defers (`Ascii`) | none |

Read against the reference with no change needed: the dispatch ladder and the
body walker branch by branch, `extractName` (the `nameField` is a node kind
used as a field name, which never resolves: the first identifier-like child
names a node), `createNode` (the end line through `resolveBody`, the
`expect` / `actual` modifiers as decorators, the value-reference bookkeeping),
`extractFunction` / `extractMethod` (receivers, the owner fallback of an
extension), `extractClass` with `kotlinClassHeaderCode`, `extractInterface`,
`extractEnum` with the entries' bodies, `extractTypeAlias`, the property hook
(`kotlinPropertyKind`, `kotlinPropertyInitializers`, the own-line accessors and
their owner), `extractCall` (the navigation branch, the call-result
re-encoding with JavaScript's `\s`, the receiver chain), the infix call, the
static member reads, `extractKotlinObjectLiteral`, `extractDecoratorsFor`, the
inheritance of a `delegation_specifier`, the type annotations (no field the
generic path asks for exists in this grammar, so none), the function-value
capture and its flush, the value reads and their shadow prune. No hash
container's order reaches the output, and no path asks the runtime's Unicode
tables. Every parent and sibling the walker reads it asks of tree-sitter, as
the reference does (both are tree-sitter 0.25.10). The Kotlin Multiplatform
`expect` / `actual` pairing is made in resolution
(`callback-synthesizer.ts`), from the decorators extraction writes.

Which rows a text reaches: the changes were set back together in a build of
their own (the policy left on `Ascii`) and the test file's texts and the
hand-built and random texts below run against it. The parse warning, the
hook's `fun interface` branch (on trees with an error and on clean ones), the
empty receiver, the empty nested name and JavaScript's `trim()` at an import
each change the result there: 16 of the test file's Kotlin cases fail on that
build. The empty receiver and the empty nested name were found by a search of
the trees alone (36,200 texts built around each row and from random tokens):
68 and 74 texts reach them; the first 40 of each are equal to the reference on
this build, and 35 and 40 of those differ on the set-back one. The value scope's next sibling was reached by
no text: of 316,200 such texts none puts a `function_body` beside a
declaration (a `function_body` is reduced only as the last part of a function,
an accessor or an anonymous function, so it would lie beside a complete
declaration only where error recovery left that production unreduced in the
same `ERROR` as the declaration before it). The enum fallback, the `this::`
loop and the property fallback are not reachable in this grammar, as their
rows say.

Shapes left deferring: a Kotlin file with a parse error and a character outside
ASCII (policy): 6 of the 1,192 files with an error on the corpora below, none
of them beginning with a byte order mark.

Reference bugs met and kept: none new. The interface the hook makes of a
function typed `interface` is the reference's reading, kept.

### Results for Kotlin

All measured on the build of this change (macOS, Apple silicon).

**Where the errors are.** On the grammar in use (fwcd d6af96d) real Kotlin
parses clean: okio (327 files), kotlinx.coroutines (1,082), ktor (2,645),
nowinandroid (350), mihon (966) and wire (614) have no file whose tree has an
error, so the 4.7 to 8.5% of files the routing note once recorded as deferring
(on grammar 0.3.8) is now 0. The files with errors are the compiler's own test
data: its PSI tests, 327 of 843 (29 of them phantoms), and its diagnostics
tests with the standard library, 865 of 1,316 (10 phantoms). Of those 1,192
files 1,186 are all ASCII and now read natively; 6 defer by policy, none with
a byte order mark. On every file the native UTF-8 tree's error flag equals the
native UTF-16 tree's and the wasm tree's. 21 of them are texts a pre-parse
rewrite changed and whose tree still has an error.

**Parity, real code** (`kernel-parity.mjs --lang kotlin`, then the
emission-order check over the same files): the six repositories above, 5,984
files, all on a clean tree; the PSI tests 516 on a clean tree, 321 on a tree
with an error, 6 deferred; the diagnostics tests 451 and 865, 0 deferred. 0
differences, 0 kernel failures, the same in emission order.

**Parity, damaged and scrambled code** (the eight corpora, 8,143 files):
`--damage 3` with seeds 505 and 707, 48,858 damaged texts (65,144 compares
with the files as written), 21,542 compares read from a tree with an error,
4,934 deferred by policy; `--scramble 7` with seeds 606 and 808, 114,002 texts
(130,288 compares), 61,573 read from a tree with an error, 53,267 deferred by
policy; 0 kernel failures, 0 timeouts, and 0 differences but one, the known
scanner class: a scrambled text outside ASCII whose native trees are clean and
whose wasm tree has an error (the reference warns, the kernel does not, on the
previous build alike). Random-token and hand-built texts (the shapes of the
table, `fun interface` in every position, missing receivers and names, the
characters JavaScript and Rust disagree on), 65,651 over two seeds, 64,011
with an error: every tree read through the policy equal to the wasm tree, 0
differences, 0 failures, 0 deferrals outside the policy. The crash check (the
Kotlin walker fed cut and damaged Kotlin, Java, Swift and TypeScript files
through `extractFile`): 13,122 cases, 0 crashes, 0 errors that were neither
`defer:` nor `timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers, on one repository per kernel language, four CFML repositories and the
test fixtures: 31 of 31 graphs identical each way; the seven Kotlin corpora
other than okio: 7 of 7 identical each way. The every-language sweep over one
repository per language: the same counts, deferrals and differences per
language as the previous build but Kotlin's (deferred 140 → 39 damaged okio
texts, 101 read from a tree with an error, 0 differences).

**Speed** (interleaved medians of seven rounds, whole-folder extraction on
the engine's path; load average 2 to 8 from other tasks):

- Error files, this build's kernel arm, the reference arm, and the previous
  build's kernel arm (which deferred every file with an error): the
  diagnostics tests (865 of 1,316 files with an error) 533 / 652 / 831 ms;
  the PSI tests (327 of 843) 158 / 215 / 223 ms.
- Clean repositories, the same three arms: okio 252 / 537 / 252 ms,
  kotlinx.coroutines 527 / 1,053 / 527 ms, ktor 1,498 / 2,997 / 1,495 ms,
  mihon 558 / 1,119 / 559 ms.
- Clean path against the previous build, the kernel's own time (the minimum
  of nine passes in one process, seven rounds, the builds alternating, the
  median of the minima): okio 250.8 → 250.5 ms, kotlinx.coroutines 524.0 →
  524.0 ms, ktor 1,489.9 → 1,488.4 ms, mihon 557.1 → 555.8 ms; four clean
  files of 3.9 MB (five passes) 0.1 to 0.6% faster. The hook's `fun
  interface` test is asked of every function, clean trees included. A first
  version of this change cost 0.3 to 1.0% here, and the same build with the
  policy set back to `Defer` for the run cost as much, so it was the walker's
  and not the second parse's: it searched each file for the word `interface`
  with `str::match_indices`, which reads a byte at a time on this target, and
  read each node's kind four times in the hook. The search is the regex
  crate's vectorized literal search now and the kind is read once, and the
  cost is gone.
- Large files (the kernel's best of seven against the reference's best of
  three; four shapes, all ASCII, each clean and broken): many members of one
  class, each method broken, 97 / 391 / 1,256 ms at 0.3 / 1.2 / 3.9 MB
  against 149 / 570 / 1,828 ms; many top-level functions each with a small
  error, 162 / 639 / 2,067 against 221 / 872 / 2,814 ms; many properties
  with errors, 147 / 586 / 1,889 against 240 / 947 / 3,195 ms; one deeply
  nested expression whose error is at the end of the file, 130 / 521 / 1,675
  against 383 / 1,590 / 5,395 ms. Linear in the size (3.95 to 4.04 times the
  time for 4 times the size, 3.22 to 3.24 for 3.25), as the reference's. The
  clean twins take 817, 1,026, 1,256 and 1,210 ms at 3.9 MB: a broken file
  costs its second, UTF-16 parse, and the one whose error is at its end is
  parsed twice in full (1.38 times its clean twin, 3.2 times faster than the
  reference).

**The review** (a second model, on its own build and on repositories the runs
above did not use): the walker in full against `languages/kotlin.ts` and every
path of the shared extractor a Kotlin node reaches: the property hook in the
reference's order (a property with no name node, with an empty name, a local
one), `isFunInterfaceNode` and the lambda after an `ERROR` (the list of where
`interface` is written is exact: a type that reads `interface` lies inside its
node's text), the receiver type and each caller's test of it, the body walker,
the one member kind of `extractCall`, the object literal, the function-value
capture (`this::x`, callable references) and the value-reference flush. The
review raised no finding. Asking tree-sitter for a scope's next sibling only
in a tree with an error was counted exact with the reference's parser on
repositories the author did not use (86,047 function and property declarations
in 4,207 clean files, none followed by a `function_body` or a `block`) and
timed linear (113 / 454 / 1,892 ms for one broken file of 5,000 / 20,000 /
80,000 members).

The reviewer's own build and repositories the runs above did not use (okhttp,
moshi, Exposed, leakcanary, koin, detekt: 4,210 files), macOS: random-token
and hand-built texts (696 of them written from the reference's side before the
change was reported) 111,945 over two seeds, every tree equal to the wasm tree
where read; `--damage 3`, two seeds, 33,387 texts, 8,454 from a tree with an
error; `--scramble 8`, two seeds, 44,241 compares, 34,867 on a tree with an
error; 0 differences in all three. Whole-project graphs against the previous
build, one repository per language and the six above: 32 of 32 identical.
Speed (medians of seven rounds, three arms in turn; the previous kernel build
/ this one / the reference): okhttp 666 / 670 / 1,403 ms, leakcanary 563 / 561
/ 1,205 ms, koin 198 / 197 / 432 ms, moshi 89.8 / 90.4 / 193.7 ms, the Kotlin
compiler's test data 1,056 / 698 / 893 ms. Broken files of 0.3 / 1.2 / 3.9 MB,
linear in four shapes: top-level functions 163 / 637 / 2,051 ms against the
reference's 218 / 867 / 2,787, members of one class 98 / 389 / 1,252 against
145 / 578 / 1,863, properties 153 / 587 / 1,885 against 242 / 944 / 3,183, one
nested expression with its error at the end 135 / 522 / 1,683 against 380 /
1,524 / 5,349.

The change was then put on the stack by the reviewer: main gained three
languages after the commit was written, so the shared test file, the
changelog, the document, the plan's rows and the policy table were merged
keeping every language, this change's section of the test file under the next
letter; the walker, its fixtures and its parity test are the reviewed
commit's, byte for byte. This change was checked as the second of three
changes stacked on main in the order they land (Swift, Kotlin, Scala): each
layer on its own tree, and the whole on the head of the stack. On this
change's own tree, macOS: the build and the kernel build are clean; `cargo
test --release` 99 passed; the kernel suites 32 files, 1,162 tests passed. On
the head of the stack, macOS: the regression gate (`npm run gate`) PASS (174
projects, 171 growth cases, `expected.json` unchanged); the full suite 1,031
files passed and 2 skipped, 14,046 tests passed, 0 failed. Kotlin against the
reference there, full objects in emission order: 35,952 random-token and
hand-built texts (the reviewer's 696 among them), every tree equal to the wasm
tree where read, 0 differences. `kernel-parity.mjs --damage 1 --scramble 4`
over Exposed, koin, moshi and okhttp: 13,878 texts, 9,408 compared (4,470
deferred: a text with an error and a character outside ASCII), 5,576 of them
on a tree with an error, 0 differences; the same sweep over one repository of
each language landed before (22 ids in 21 sweeps), 0 differences. Speed on
macOS, whole folders on the engine's path, the default route against the
reference (medians of seven interleaved rounds, node counts equal): okhttp
1,402 → 670 ms, koin 432 → 198 ms, leakcanary 1,206 → 562 ms, detekt
1,165 → 558 ms (2.09 to 2.18 times the reference's speed).

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,194 tests passed; the error-tree test file and the languages' own test files
40 files, 915 tests passed. Kotlin against the reference in emission order:
Exposed, koin, moshi and okhttp with damage, 9,182 texts, 2,377 from a tree
with an error, 0 differences; 35,952 random-token and hand-built texts, 2
differences. `kernel-parity.mjs --damage 1 --scramble 4` with one seed gives
macOS's counts line for line on koin, moshi and on one repository of each
language landed before (22 ids in 21 sweeps); on Exposed and okhttp Windows
reads 1 text each that macOS defers, with no difference. The two texts that
differ hold characters outside ASCII (a no-break space and U+1680 among them):
their native tree is clean on Windows where the wasm tree has an error, and
they differ the same way on the previous build there. It is the known class in
which the two parsers disagree on a text outside ASCII, not a read of a tree
with an error. Speed there, the default route against the reference (medians
of three passes, arms in turn, twice): okhttp 1,791 → 790 ms, koin 566 → 241
ms (2.27 to 2.35 times). The full suite: 1,028 files passed and 5 skipped,
13,947 tests passed, 0 failed.

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,194 tests passed; the error-tree and function-pointer test files 679 tests
passed. `kernel-parity.mjs --damage 1 --scramble 4` with one seed gives
macOS's counts line for line on Exposed, koin, moshi and okhttp, and on one
repository of each language landed before (22 ids in 21 sweeps); 45 sweeps in
all (12 more repositories of the languages landed before), 0 differences. The
full suite: 1,031 files passed and 2 skipped, 14,036 tests passed, 0 failed.
Speed was not measured on Linux.

## Scala (policy `Ascii`)

tree-sitter-scala's scanner asks the platform about characters, so its UTF-16
tree is the reference's only for an all-ASCII text: `scala` is on `Ascii`, as
C++, Rust and the TypeScript family are. A Scala file with a parse error and a
character outside ASCII still defers, with the ordinary `defer:` message;
every other Scala file is read natively. Scala has no branch of its own that
tests `hasError`: the work was the walker (`scala.rs`) read against
`languages/scala.ts` and every path of `tree-sitter.ts`, `function-ref.ts` and
`tree-sitter-helpers.ts` a Scala node reaches, function by function. Two of
the differences it found were on clean trees, there before the walker read
trees with errors (marked *clean* below). Every one a text reaches is pinned
in `kernel-error-tree-parity.test.ts`.

**Phantoms.** A Scala tree may say `hasError` and hold no `ERROR` node and no
MISSING node a walk meets: the missing token is a hidden one of the external
scanner (the outdent that ends an indented region, the end of a single-line
string), which no cursor and no list of children shows. The kernel used to
defer such a tree on the flag. The reference reads it as it stands, and only
its parse warning reads the flag; so does the walker now. They are rare on
this grammar: 2 of the 653 files with an error on the
corpora below, both in the Scala 3 compiler's tests (`tests/pos/i25513.scala`,
a match type in parentheses; `tests/untried/neg/t8266-invalid-interp.scala`,
`f"a\"`). (The 10 to 18% share of files with an error, most of them phantoms,
that the routing comment records for Scala 3 code was measured on an older
grammar revision.) On every file the UTF-16 tree says `hasError` exactly when
the UTF-8 tree does, and equals the wasm tree.

| Shape | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse (`$$$ ( ( (`) | warns `parse produced no symbols (tree has errors)`; every node but the file is a symbol, an import too | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| a `val` / `var` whose pattern names nothing: an `identifier` holding a zero-width MISSING keyword (`val , ] = f(x)`) | `getValVarName` gives `''`, `if (!name) return false`: the hook declines and the ladder walks the node as any, its initializer's calls the enclosing scope's | the `visitNode` hook | took the node, made none and walked nothing | an empty name declines (`val = x` recovers as a MISSING `_` wildcard, which names nothing on both) |
| a supertype, or the type of a `new`, that is a zero-width MISSING node (`class A extends` at the end of a file, `object O { def f = new }`) | `if (name)`: no `extends` / `instantiates` reference | `extractInheritance` (Scala branch), `extractInstantiation` | a reference named `''` | no reference for an empty name |
| a return type with a letter outside ASCII (`def f(): Café`, *clean*) | `/^[A-Za-z_]\w*$/`: JavaScript's `\w` is ASCII, no return type | `getReturnType` (scala.ts) | the `regex` crate's Unicode `\w`: `Café` | `[A-Za-z0-9_]` |
| U+FEFF or U+0085 in a companion chain's inner callee (`Foo/*﻿*/.create().bar()`, *clean*, in a comment) | `.replace(/\s+/g, '')`: JavaScript's `\s`, U+FEFF yes, U+0085 no | `extractCall` (#750 re-encode), `getReturnType` | `char::is_whitespace`, the reverse for both | `is_js_space` |
| the same characters at the edge of an import's statement, a return type, an annotation's name, an assignment's right side | JavaScript's `trim()` | `extractImport`, `getReturnType`, `extractDecoratorsFor`, `captureFnRefCandidates` | Rust's `trim` | `js_trim` (no text reaches it today: a node's text starts and ends on a token) |
| an import with an error in it (`import a.{b, c(d)}`, `import`) | `extractImport`, then the children walked (`skipChildren` stays false) | `dispatchNode` | skipped the children | the children walked (no text found in 400,000 texts built to look for one puts a call, a `new`, a definition or an argument in an import) |
| a `def` in a class with no name at all | `extractMethod` has no `<anonymous>` test: a method named `<anonymous>`; `extractFunction` walks the body | `extractMethod`, `extractFunction` | walked the body in both | the reference's two paths (the grammar requires `name`, so a MISSING node keeps it present, and an empty name makes no node on either: kept as the reference's text) |
| a type alias's `value` field; `nil_literal` among literal receivers; `union` / `enum_member` on the stack | `extractTypeRefsFromSubtree` of the `value`; the shared lists | `extractTypeAlias`, `extractCall`, `isInsideClassLikeNode` | none of the three | the reference's text (none reachable: Scala's alias field is `type`, the grammar has no `nil_literal`, a Scala walk never pushes those kinds) |
| an `ERROR` child of the file, of a template body, of a block, of an indented block | recursed into like any node | `dispatchNode`, `visitFunctionBody` | the same | none |
| a definition named by a zero-width MISSING identifier (`case class (a: Int)`, `def = (x: Int) = g(x)` in a class) | `createNode` returns null for an empty name, and nothing below it is walked | `createNode` | the same | none |
| braceless code whose indentation error recovery guessed at, tabs against spaces, CRLF | the reference's tree as it stands | — | read through the same tree | none |
| a Scala text with an error and a character outside ASCII | — | — | defers (`Ascii`) | none |

Read against the reference with no change needed: the val/var hook's
enclosing-definition walk (tree-sitter's own `parent`, exact on any tree),
its type references and initializer walk; `enum_case_definitions` and
`extension_definition`; `extractClass` (a bodiless class walks its header),
`extractEnum`, `extractTypeAlias`'s plain path; `scalaBaseTypeName`;
`extractTypeAnnotations` (every curried parameter list, the first type
parameter list); `extractStaticMemberRef`; `extractDecoratorsFor` (the
leading mark is dropped once, as the reference's `replace(/^[:.]/, '')`
does: the same names as before on every text); the body walker
`visitFunctionBody`, where no hook runs; the function-value capture
(`SCALA_SPEC`, its `postfix_expression` unwrap) and flush; the
value-reference flush with its look at a scope's next sibling;
`extractVisibility` and `isStatic` (a modifiers node's TEXT with `includes`,
the same test in both); the signature (`sig || undefined`). `scala.ts` keeps
no state between files or calls.

Shapes left deferring: a Scala file with a parse error and a character
outside ASCII (policy).

Reference bugs met and kept: none new. A type alias references nothing (the
shared code reads a `value` field, Scala's is `type`), as the walker's
`extract_type_alias` says.

### Results for Scala

All measured on the build of this change (macOS, Apple silicon).

**Where the errors are.** Mainstream Scala parses clean: os-lib (61 files),
playframework (861) and scalachess (194, 1 with an error) are clean or close
to it, and so is lila (1,569 files written without braces, 3 with an
error). The files with errors are test inputs and generated code: the Scala
3 compiler's repository 511 of 19,315 (its `tests/neg` and `tests/pos` hold
the deliberate errors and the newest syntax), scala/scala 127 of 9,465, and
ScalaPB's generated protobuf code 4 of 472. Of those 653 files 646 are all
ASCII and now read natively (99%); 7 still defer by policy (the compiler's
repository 4, scala/scala 3), and none of the 7 begins with a byte order
mark.

**Parity, real code** (`kernel-parity.mjs --lang scala`, then the
emission-order check over the same files): os-lib 61 files (0 read from a
tree with an error), scalachess 194 (1), playframework 861 (0), ScalaPB 472
(4), lila 1,569 (3), the Scala 3 compiler 19,315 (511, 4 deferred),
scala/scala 9,465 (127, 3 deferred); every deferral a file with a parse
error and a character outside ASCII. 0 differences and 0 kernel failures,
in sets and in emission order.

**Parity, damaged and scrambled code** (os-lib, scalachess, playframework,
ScalaPB, the compiler's `tests/neg` and scala/scala's `test/files/neg`,
5,284 files): `--damage 3` with seeds 101 and 202, 31,704 damaged texts
(42,272 compares with the files as written), 12,694 read from a tree with an
error, 2,991 deferred by policy; `--scramble 10` with seeds 303 and 404,
105,680 scrambled texts, 54,473 read from a tree with an error, 48,844
deferred by policy; 0 differences, 0 kernel failures, 0 timeouts.
Random-token and hand-built texts (the characters JavaScript and Rust
disagree on, braced and braceless shapes, tabs, CRLF, empty names, broken
imports, givens, extensions, match types, XML, interpolations), 43,229 over
two seeds: every tree read through the policy equal to the wasm tree, 0
differences, 0 failures, 0 deferrals outside the policy. The same texts of
one seed on the previous build's walker with the policy forced to `Ascii`:
7,230 differences (7,186 parse warnings, 17 references named `''`, 18 calls
of an initializer whose `val` names nothing, 9 return types outside ASCII).
The crash check (the Scala walker fed cut and damaged Scala, Kotlin and Java
files through `extractFile`): 8,982 cases, 0 crashes, 0 errors that were
neither `defer:` nor `timeout:`. One of its synthetic texts, 20,000 `[`
then 20,000 `]`, is a tree with an error that the kernel now reads in two
native parses of about 3.5 s each; the reference's wasm parse of it runs out
of its 10 s budget, on the previous build as on this one, so the file's
result is the reference's timeout there and the kernel's reading here.

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers, on one repository per kernel language, four CFML repositories and
the test fixtures: 31 of 31 graphs identical each way; scalachess,
playframework, ScalaPB and lila, both parsers: 4 of 4 identical (the Scala 3
compiler's repository and scala/scala are not compared as graphs: a whole
index of the compiler's repository does not finish resolution on the
previous build either). The every-language sweep over one repository per
language: the same counts, deferrals and differences per language as the
previous build, but for Scala's own row (27 texts with an error: 27 deferred
before, 20 read and 7 deferred by policy now, 0 differences).

**Speed** (interleaved medians of seven rounds, whole-folder extraction on
the engine's path; load average about 2):

- Error files, this build's kernel arm, the reference arm, and the previous
  build's kernel arm (which deferred every file with an error): the
  compiler's `tests/neg` (2,112 files, 152 deferred before, 0 now) 252.8 /
  447.2 / 277.1 ms; scala/scala's `test/files/neg` (1,584 files, 88
  deferred before, 2 now) 219.3 / 389.1 / 236.7 ms.
- Clean path against the previous build (`scala` now asks every text
  whether it is all ASCII before the parse): os-lib 64.2 → 63.9 ms,
  playframework 765.8 → 771.3 ms, lila 1,314.2 → 1,307.8 ms, scalachess
  206.3 → 204.3 ms (no shared code changed; no sign common to all four).
- Large files (best of five, one generated file a shape at 0.3, 1.2 and 3.9
  MB, kernel against reference): many members of a class with braces, broken
  locally, 146 / 189, 578 / 713, 1,872 / 2,325 ms; the same without braces
  130 / 195, 517 / 750, 1,674 / 2,438 ms; one large `match` that ends in an
  error 109 / 202, 437 / 791, 1,432 / 2,692 ms. Four times the size costs
  four times the time on both arms. A broken file is parsed twice in full
  (UTF-8, then UTF-16), wherever its error is: the clean twins of the same
  files take 1,265, 1,094 and 1,049 ms at 3.9 MB, so a broken file costs the
  kernel 1.4 to 1.5 times a clean one, still under the reference's time.

**The review** (a second model, on its own build and on repositories the runs
above did not use): the walker in full against `languages/scala.ts` and every
path of the shared extractor a Scala node reaches: the `val` / `var` hook (the
name it reads, its signature, which tests the type node and not its text, its
walk to the enclosing definition), the enum cases and extensions, the two
paths of a `def` (a function's body is walked for `<anonymous>`, a method has
no such test), `extractCall` with the companion-chain encoding and its
JavaScript character classes, the `lastIndexOf` arithmetic of an annotation's
name, inheritance and instantiation, the function-value capture and the
value-reference flush. The review raised no finding. Scala's walker asks
tree-sitter for a value-reference scope's next sibling on every tree, as it
did before this change; that was timed linear (75 / 300 / 1,252 ms for one
clean object of 5,000 / 20,000 / 80,000 members).

The reviewer's own build and repositories the runs above did not use (cats,
circe, fs2, scalafmt, scopt, upickle: 2,011 files), macOS: random-token and
hand-built texts (572 of them written from the reference's side before the
change was reported) 104,872 over two seeds, every tree equal to the wasm tree
where read; `--damage 3`, two seeds, 16,000 texts, 3,291 from a tree with an
error; `--scramble 8`, two seeds, 21,121 compares, 16,154 on a tree with an
error; 0 differences in all three. Whole-project graphs against the previous
build, one repository per language and the six above: 32 of 32 identical.
Speed (medians of seven rounds, three arms in turn; the previous kernel build
/ this one / the reference): cats 617 / 618 / 1,156 ms, fs2 385 / 387 / 726
ms, scalafmt 384 / 367 / 631 ms, circe 173 / 173 / 337 ms, the Scala 3
compiler's `tests/neg` 277 / 253 / 446 ms. Broken files of 0.3 / 1.2 / 3.9 MB,
linear in three shapes: a class with braces 147 / 581 / 1,870 ms against the
reference's 186 / 722 / 2,353, the same without braces 128 / 522 / 1,628
against 200 / 762 / 2,324, one `match` that ends in an error 111 / 443 / 1,426
against 199 / 801 / 2,719.

The change was then put on the stack by the reviewer: main gained three
languages after the commit was written, so the shared test file, the changelog
and the document were merged keeping every language, this change's section of
the test file under the next letter; the walker, its fixtures and its parity
test are the reviewed commit's, byte for byte. This change was checked as the
third of three changes stacked on main in the order they land (Swift, Kotlin,
Scala): each layer on its own tree, and the whole on the head of the stack. On
this change's own tree, macOS: the build and the kernel build are clean;
`cargo test --release` 99 passed; the kernel suites 32 files, 1,197 tests
passed. On the head of the stack, macOS: the regression gate (`npm run gate`)
PASS (174 projects, 171 growth cases, `expected.json` unchanged); the full
suite 1,031 files passed and 2 skipped, 14,046 tests passed, 0 failed. Scala
against the reference there, full objects in emission order: 32,434
random-token and hand-built texts (the reviewer's 572 among them), every tree
equal to the wasm tree where read, 0 differences. `kernel-parity.mjs --damage
1 --scramble 4` over circe, fs2, scopt and upickle: 5,202 texts, 3,548
compared (1,654 deferred: a text with an error and a character outside ASCII),
2,040 of them on a tree with an error, 0 differences; the same sweep over one
repository of each language landed before (22 ids in 21 sweeps), 0
differences. Speed on macOS, whole folders on the engine's path, the default
route against the reference (medians of seven interleaved rounds, node counts
equal): circe 337 → 174 ms, fs2 727 → 386 ms, cats 1,166 → 620 ms, scalafmt
631 → 368 ms (1.71 to 1.94 times the reference's speed).

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,194 tests passed; the error-tree test file and the languages' own test files
40 files, 915 tests passed. Scala against the reference in emission order:
circe, fs2, scopt and upickle with damage, 3,456 texts, 698 from a tree with
an error, and 32,434 random-token and hand-built texts; 0 differences.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line on all four repositories and on one repository of each language
landed before (22 ids in 21 sweeps). Speed there, the default route against
the reference (medians of three passes, arms in turn, twice): circe 418 → 195
ms, fs2 914 → 434 ms (2.11 to 2.14 times). The full suite: 1,028 files passed
and 5 skipped, 13,947 tests passed, 0 failed.

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,194 tests passed; the error-tree and function-pointer test files 679 tests
passed. `kernel-parity.mjs --damage 1 --scramble 4` with one seed gives
macOS's counts line for line on circe, fs2, scopt and upickle, and on one
repository of each language landed before (22 ids in 21 sweeps); 45 sweeps in
all (12 more repositories of the languages landed before), 0 differences. The
full suite: 1,031 files passed and 2 skipped, 14,036 tests passed, 0 failed.
Speed was not measured on Linux.

## Dart (policy `Ascii`)

tree-sitter-dart's scanner asks the platform about characters, so its UTF-16
tree is the reference's only for an all-ASCII text: `dart` is on `Ascii`, as
C++, Rust and the TypeScript family are. A Dart file with a parse error and a
character outside ASCII still defers, with the ordinary `defer:` message;
every other Dart file is read natively. Dart has no `preParse`, nothing of it
reads the source as written (no `sourceAsWritten`, `signatureAsWritten` or
`readAsWritten`), and `languages/dart.ts` keeps no state between files or
calls (its module-level sets are constant; a typedef's type-parameter scope
is built per call). Dart has no branch of its own that tests `hasError` or
names `ERROR`: the work was the walker (`dart.rs`) read against
`languages/dart.ts` and every path of `tree-sitter.ts`, `function-ref.ts` and
`tree-sitter-helpers.ts` a Dart node reaches, function by function. One of
the differences it found was on clean trees, there before the walker read
trees with errors (marked *clean* below). Every one a text reaches is pinned
in `kernel-error-tree-parity.test.ts`.

| Shape | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse (`$$$ ( ( (`, `@Foo(` and then a function) | warns `parse produced no symbols (tree has errors)`; every node but the file is a symbol, an import too | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| a call whose callee is a zero-width MISSING identifier (`obj.value(v).();`, `super.(1);`) | `extractBareCall` gives `''`, and `if (calleeName && …)` makes no `calls` reference | `visitFunctionBody` | a `calls` reference named `''` | an empty callee is no call |
| a `new` whose first named child is a line comment ending in a NEXT LINE or a BOM (`new // c` and U+0085, *clean*) | `className.trim()`: JavaScript's, U+0085 kept, U+FEFF dropped | `extractInstantiation` | Rust's `trim`, the reverse for both | `js_trim` |
| the same characters at the edge of a signature, an import's statement, a return type, an annotation's name, a primary constructor's parameters, an assignment's right side | JavaScript's `trim()` | `getSignature`, `extractImport` (dart.ts), `extractDartReturnType`, `extractDecoratorsFor`, `extractDartNamedPrimaryCtor`, `captureFnRefCandidates` | Rust's `trim` | `js_trim` (no text reaches it today: each of these texts starts and ends on a token) |
| a return type with a letter outside ASCII | `/^[A-Za-z_]\w*$/`: JavaScript's `\w` is ASCII | `extractDartReturnType` | the `regex` crate's Unicode `\w` | `[A-Za-z0-9_]` (the grammar's identifiers are ASCII: such a text has an error and defers by policy) |
| a typedef, a mixin application or a named constructor whose name is a zero-width MISSING node (`typedef = int;`) | `resolveName` gives `''`, and `if (hookName)` falls through to the `name` field and the first identifier-like child | `extractNameRaw` | took the empty text | an empty answer of the hook falls through (reached by typedefs only, and there the fallback finds the same empty node: no output changes) |
| a constructor whose enclosing type's name is an empty text | `dartCtorInfo`'s `if (!className)`: no constructor | `dartCtorInfo` | a constructor of the type `''` | an empty name is none (not reachable: a type named `''` makes no node, and its body is not walked) |
| a callee called through type arguments after a zero-width MISSING type name | `dartTypeArgumentsReceiver` gives `''`, and `if (typeName)` goes on to the bare method name | `dartCallee`, `dartCalleeOfArgPart` | `.m` | an empty type is none (not reached) |
| a function in a body whose name is an empty text or `<anonymous>` | `nestedName && nestedName !== '<anonymous>'` is false: walked as code of the enclosing scope (the binding paths after the test are JavaScript's) | `visitFunctionBody` | extracted it: no node, the signature not walked | the reference's test (not reached: error recovery leaves an `ERROR` there, not a MISSING name) |
| a `class_definition` or an `enum_declaration` in a body | `isClassTypeNode` and `enumTypes`: extracted with their members (a mixin, an extension or an extension type is walked as code) | `visitFunctionBody` | walked as code | the reference's two lists (not reached: error recovery leaves such a class outside the body, or in an `ERROR` of the file) |
| a static member read or a getter read in a body | `extractStaticMemberRef(node, knownParent)` makes its two comparison tests only with a `relational_expression` handed down as the parent; `dartMemberRead(node, parent)` takes the parent handed down, `node.parent` at a body's root | `visitFunctionBody` | asked tree-sitter for the parent, and made the second test whatever the parent | the parent handed down, as the reference's walk does (a body's root is never a `selector`, and no searched tree has a zero-width `selector`: the same answers on every tree seen, now by construction) |
| an inner signature of a `method_signature` with no identifier, then another | the loop goes on to the next inner signature | `extractNameRaw` | the first only | each in turn (every production of `method_signature` holds one) |
| an import whose URI is empty | `if (!moduleName)` looks for an export too | `extractImport` (dart.ts) | only when there was no URI | an empty URI is none (an `import_or_export` holds one of the two) |
| an enum constant without a `name` field, a constant with a `class_body`, `union` or `enum_member` on the stack | `extractEnumMembers`' fallbacks, `extractEnum`'s entry body, `isInsideClassLikeNode` | `extractEnumMembers`, `extractEnum` | none of the three | the reference's text (not reachable: every production of `enum_constant` has its `name` field, a Dart enum constant holds no `class_body`, a Dart walk never pushes those kinds) |
| an `ERROR` child of the file, of a class body, of a block | recursed into like any node | `dispatchNode`, `visitFunctionBody` | the same | none |
| a declaration named by a zero-width MISSING identifier (`const = 1;`, `enum {`) | `createNode` returns null for an empty name, and a class's body is not walked | `createNode` | the same | none |
| a generic call or a generic constructor call the grammar misparses, beside an error | the readers ask tree-sitter for every parent and sibling | `dartMisparsedGenericCall` and the rest | the same calls | none |
| a Dart text with an error and a character outside ASCII | — | — | defers (`Ascii`) | none |

Read against the reference with no change needed: the four rows of the
`visitNode` hook (a `static_final_declaration` as a `constant` whose
initializer is walked under it, and the function-value scan of one with no
name or an empty one; a field `declaration`'s types for the class on the
stack; a field's or a top-level variable's `initialized_identifier`, its
initializer walked and its scan skipped; a top-level variable's types under
`program`), each asking tree-sitter for the parents it tests;
`getDeclarationWrapper`, the docstring walk over annotations and the
decorator scan over comments; `resolveBody` (a signature's body is its next
named sibling, asked of tree-sitter) and its `?? getChildByField(node,
'body')` fallback, inert because no signature kind of this grammar has a
`body` field; `isMisparsedFunction`, `getSignature`, `getVisibility`,
`isAsync`, `isStatic`; `dartCtorInfo` but for its empty class name;
`extractClass`, `extractEnum`, `extractTypeAlias` with
`pushDartTypeAliasRefs`; the inheritance of a superclass, its mixins, its
interfaces, a mixin application and an extension's `on` type (a reference
pushed whatever its name, an empty one too, on both); the type annotations,
the primary constructor's types and the named primary constructor;
`extractBareCall`'s other arms; the misparse readers
(`dartMisparsedGenericCall`, `dartInMisparsedGenericCall`,
`dartMisparsedCtor`, `dartMisparsedCtorIn`, `dartNextListedCtor`,
`dartPrevListedExpression`, `dartTypeArgPart`, `dartCtorCallee`,
`dartCtorTypeArgsStart`, `dartReceiverOf`, `dartPrevNamed`,
`dartNextNamed`), every absent child or node answering as the reference's
does, and every parent and sibling they read asked of tree-sitter as the
reference asks it (they run on clean trees too, so an `ERROR`, a zero-width
node or a comment among the siblings meets the same calls on both sides); the
function-value capture (`DART_SPEC`) and its flush; the value-reference
flush, its shadow prune and its look at a scope's next sibling, which
tree-sitter answers on every tree as before. No path the reference takes for
an object literal, a `variable_declarator`, an anonymous class body or a
JavaScript binding reaches a Dart node: the grammar has none of those kinds.
No hash container's order reaches the output, and no path asks the runtime's
Unicode tables.

Which rows a text reaches: the hand-built texts and the test file's texts
were run on the previous build with the policy forced to `Ascii`, and the
trees of 1,307,516 texts were searched for each row with the reference's own
functions (random tokens, templates around each row, and valid snippets with
one or two tokens deleted or one inserted). The parse warning, the empty
callee and the comment's trim each change the result on the previous build.
The typedef with an empty name is reached (by 28 of the first 54,400 searched
texts) and changes nothing: the fallback finds the same empty node. No
searched tree reaches the empty constructor name, the empty type-argument
receiver, a nested function without a name, a class or an enum in a body, a
mixin application or a named constructor with an empty name, or a zero-width
`selector`: error recovery puts an `ERROR` in those places, not a MISSING
node. They are the reference's text all the same. The rows the table calls
not reachable follow from the grammar.

Shapes left deferring: a Dart file with a parse error and a character outside
ASCII (policy): 7 of the 688 files with an error on the corpora below, none
of them beginning with a byte order mark.

Reference bugs met and kept: none new.

### Results for Dart

All measured on the build of this change (macOS, Apple silicon).

**Where the errors are.** On the grammar in use (0038280) ordinary Dart
parses clean: flutter (6,652 files), shelf (105) and grpc-dart (190) have no
file whose tree has an error, flutter/packages 1 of 4,173, and bloc 16 of 616,
all of them mason brick templates (`{{#use_freezed}}`,
`{{name.pascalCase()}}`). So the 3.4 to 20.7% of files the routing comment
once recorded (on grammar d4d8f3e: empty object patterns and an unnamed
`library;`, which 0038280 parses) is now 0 to 2.6%. The files with errors are
the SDK's test inputs: its language tests 284 of 4,702 (variance modifiers on
type parameters, deliberately broken syntax, newer syntax), its front-end
test cases 364 of 4,128, and 23 of the 3,717 files of its other test folders
(web, lib, corelib, standalone, hot_reload, ffi). Of those 688 files 681 are
all ASCII and now read natively; 7 defer by policy (all in the front-end test
cases), and none begins with a byte order mark. No tree on these corpora is a
phantom, and on every file the native UTF-8 tree's error flag equals the
native UTF-16 tree's and the wasm tree's.

**Parity, real code** (`kernel-parity.mjs --lang dart`, then the
emission-order check over the same files): bloc 616 files (16 read from a tree
with an error), shelf 105 (0), grpc-dart 190 (0), flutter/packages 4,173 (1),
flutter 6,656 (0; 4 of them reached through symbolic links, which the
emission-order check does not follow), the SDK's language tests 4,702 (284),
its front-end test cases 4,128 (357, 7 deferred by policy), its other test
folders 3,717 (23). 0 differences and 0 kernel failures, in multisets and in
emission order. Two of the language tests, `syntax/deep_nesting_*_test.dart`,
clean trees nested thousands of levels deep, defer on the kernel's stack
guard (`nesting too deep`), on the previous build as on this one.

**Parity, damaged and scrambled code** (bloc, shelf, grpc-dart, flutter's
`packages/flutter/lib` and the SDK's language tests, 6,308 files):
`--damage 3` with seeds 101 and 202, 37,848 damaged texts (50,464 compares
with the files as written), 12,320 read from a tree with an error, 3,447
deferred by policy; `--scramble 8` with seeds 303 and 404, 100,928 scrambled
texts, 54,564 read from a tree with an error, 46,827 deferred by policy; 0
kernel failures, 0 timeouts, and 0 differences but one: a damaged copy (seed
202) of `deep_nesting_expression_test.dart` with an error in it, on which the
reference's JavaScript stack overflows (`Maximum call stack size exceeded`)
and the kernel reads the file whole, the class the Rust section records.
Each seed's damage sweep also counts one deferral without a kernel error: a
damaged copy identical to an earlier copy of the same file that deferred,
which the route's one-file memo answers. Random-token and hand-built texts
(one per doubt of the reading, the row searches' hits, the characters
JavaScript and Rust disagree on, every misparsed generic call and
constructor call shape), 49,324 over two seeds, 49,064 with an error: every
tree read through the policy equal to the wasm tree, 0 differences, 0
failures, 0 deferrals outside the policy. The same texts of one seed on the
previous build's walker with the policy forced to `Ascii`: 7,028 differences
(6,468 parse warnings, 534 calls named `''`, 26 instantiations named by a
comment's text). The crash check (the Dart walker fed cut and damaged Dart,
Kotlin and Java files through `extractFile`): 8,136 cases, 0 crashes, 0
errors that were neither `defer:` nor `timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers, on one repository per kernel language, four CFML repositories and
the test fixtures: 31 of 31 graphs identical each way; shelf, grpc-dart,
bloc, flutter's `packages/flutter/lib` and flutter/packages' pigeon, both
parsers: 5 of 5 identical (the whole flutter/packages monorepo's graph is too
large for the comparison to hold in one string; the SDK's test folders are
not compared as graphs). The every-language sweep over one repository per
language: the same counts, deferrals and differences per language as the
previous build, but for Dart's own row (1,219 texts: 370 deferred before, 273
read from a tree with an error and 97 deferred by policy now, 0 differences).

**Speed** (interleaved medians of seven rounds, whole-folder extraction on
the engine's path; load average 2 to 6):

- Error files, this build's kernel arm, the reference arm, and the previous
  build's kernel arm (which deferred every file with an error): the SDK's
  front-end test cases (364 of 4,128 files deferred before, 7 now) 946 /
  1,778 / 1,080 ms; its language tests (285 deferred before, 2 now: the deep
  nesting files above) 6,156 / 11,277 / 6,422 ms; bloc (16 before, 0 now)
  446 / 897 / 465 ms.
- Clean repositories, the same three arms: flutter's `packages/flutter/lib`
  4,787 / 8,215 / 5,031 ms, grpc-dart 246 / 479 / 254 ms.
- Clean path against the previous build, the kernel's own time (the minimum
  of seven passes in one process, seven rounds, the builds alternating, the
  median of the minima): grpc-dart 254.2 → 246.6 ms, shelf 133.8 → 128.4 ms;
  four clean files of 3.9 MB (three passes, five rounds) 2,128.0 → 2,129.6,
  1,383.1 → 1,377.6, 3,147.6 → 3,040.7 and 4,002.8 → 4,008.9 ms. The clean
  repositories are 3 to 5% faster on both measures, flutter's lib included;
  the walker no longer asks tree-sitter for the parent of each `selector` in
  a body, which walks down from the root, and that is the likely cause (not
  measured apart). `dart` now asks every text whether it is all ASCII before
  the parse; no shared code changed.
- Large files (the kernel's best of five against the reference's best of
  five; four shapes, all ASCII, each broken and clean): many members of one
  class, every fiftieth method broken, 178 / 675 / 2,144 ms at 0.3 / 1.2 /
  3.9 MB against 389 / 1,564 / 5,264 ms; many top-level constants each read
  by a function, every fiftieth function broken, 143 / 561 / 1,856 against
  256 / 987 / 3,346 ms; one list literal whose last element never closes,
  350 / 1,360 / 4,368 against 428 / 1,657 / 5,437 ms; many generic
  constructor calls the grammar splits at the comma of their type
  arguments, every fiftieth broken, 473 / 1,897 / 6,204 against 679 / 2,685 /
  9,091 ms. Four times the size costs 3.79 to 4.04 times the time, 3.25 times
  the size 3.18 to 3.45 times, on both arms. A broken file is parsed twice
  (UTF-8, then UTF-16): the clean twins take 2,123, 1,359, 3,004 and 3,976 ms
  at 3.9 MB, and the list literal whose error is at its end costs 1.45 times
  its clean twin, still faster than the reference.

**The review** (a second model, on its own build and on repositories the runs
above did not use): every change to the walker against `languages/dart.ts` and
the shared extractor: the naming hook's order and `extractNameRaw`'s test of
its answer, the constructor reader's empty type name, the class-like kinds, an
import's empty module name, the two readers of a type-arguments receiver,
`extractStaticMemberRef` with the parent the body walk hands down and
`dartMemberRead`'s default parent, the body walk's bare call, its nested
function and its class and enum rows (the three binding paths after the
nested-function test are gated to TypeScript and JavaScript), the trims and
the ASCII class of the return type's pattern. The review raised one finding,
outside the code: the shared test file's header did not list the new section;
it does now.

The reviewer's own build and repositories the runs above did not use (dio,
flame, get_it, http, provider, riverpod: 4,281 files), macOS: random-token and
hand-built texts (572 of them written from the reference's side before the
change was reported) 103,929 over two seeds, every tree equal to the wasm tree
where read; `--damage 3`, two seeds, 33,844 texts; `--scramble 8`, two seeds,
44,125 compares, 35,502 on a tree with an error; 0 differences in all three.
Whole-project graphs against the previous build, one repository per language
and the six above: 32 of 32 identical. Speed on clean code (medians of seven
interleaved rounds; the previous kernel build → this one): dio 219.4 → 209.8
ms, http 1,275.6 → 1,211.2, flame 2,325.4 → 2,235.8, riverpod
1,942.1 → 1,885.7 (2.9 to 5.0% less). Files of 0.3 / 1.2 / 3.9 MB in three
shapes of the reviewer's own, linear in each: very many top-level functions,
broken, 190 / 759 / 2,477 ms against the reference's 311 / 1,268 / 4,164; one
class of very many members, broken, 180 / 731 / 2,381 against 295 / 1,170 /
3,872; one function with a very long body, broken, 323 / 1,299 / 4,222 against
505 / 1,979 / 6,642; their clean twins 2 to 7% under the previous kernel
build.

The change was then put on the stack by the reviewer: main gained the Ruby
heredoc fix after the commit was written, and the Linux ARM build fix below it
on the stack touches the same files, so the changelog, the document and the
plan were merged keeping every change; the walker, its own tests and its
fixtures are the reviewed commit's byte for byte. This change was checked as
the second of four changes stacked on main in the order they land (the Linux
ARM build fix, Dart, R, Lua and Luau): each layer on its own tree, and the
whole on the head of the stack. On this change's own tree, macOS: the build
and the kernel build are clean; `cargo test --release` 99 passed; the kernel
suites 32 files, 1,221 tests passed. On the head of the stack, macOS: the
regression gate (`npm run gate`) PASS (174 projects, 171 growth cases,
`expected.json` unchanged); the full suite 1,035 files passed and 2 skipped,
14,316 tests passed, 0 failed. Dart against the reference there, full objects
in emission order: 31,943 random-token and hand-built texts (the reviewer's
572 among them), every tree equal to the wasm tree where read, 0 differences.
`kernel-parity.mjs --damage 1 --scramble 4` over dio, get_it, http and
provider: 3,522 texts, 2,350 compared (1,172 deferred: a text with an error
and a character outside ASCII), 1,441 of them on a tree with an error, 0
differences; the same sweep over one repository of each language landed before
(25 ids in 24 sweeps), 0 differences. Speed on macOS, whole folders on the
engine's path, the default route against the reference (medians of seven
interleaved rounds, node counts equal): dio 449 → 212 ms, http 2,272 → 1,219
ms, riverpod 3,790 → 1,893 ms, flame 4,629 → 2,241 ms (1.86 to 2.12 times the
reference's speed).

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,310 tests passed; the error-tree test file and the languages' own test files
36 files, 1,033 tests passed. Dart against the reference in emission order:
dio, get_it, http and provider with damage, 2,322 texts, 655 from a tree with
an error, 0 differences; 31,943 random-token and hand-built texts, 2
differences. Each of the two holds one no-break space (U+00A0), which Windows'
C library takes for a space and the wasm parser does not (measured on the
previous stack's run). The native parser's tree is clean there, so the kernel
reads the text from it, where the reference's tree has an error or another
shape: the text differs from the reference on main's build on Windows as on
this one (each was written out and run on both). It is the known class in
which the two parsers disagree on a text outside ASCII, not a read of a tree
with an error. `kernel-parity.mjs --damage 1 --scramble 4` with one seed gives
macOS's counts line for line on all four repositories and on one repository of
each language landed before (25 ids in 24 sweeps). The reference's own totals
are macOS's in 40 of the 44 sweeps: R's three differ by the texts Windows
reads and macOS defers, and Ruby's rack by 233 references that the sweep
script's back-slash path drops in both engines on Windows, on main as here (a
fault of the script, not of an engine). Speed there, the default route against
the reference (medians of three passes, arms in turn, twice): dio 544 → 231
ms, http 2,802 → 1,315 ms (2.13 to 2.36 times). The full suite: 1,032 files
passed and 5 skipped, 14,217 tests passed, 0 failed.

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,310 tests passed; the error-tree and function-pointer test files 795 tests
passed. `kernel-parity.mjs --damage 1 --scramble 4` with one seed gives
macOS's counts line for line on dio, get_it, http and provider, and on one
repository of each language landed before (25 ids in 24 sweeps); 56 sweeps in
all (12 more repositories of the languages landed before), 0 differences, and
the reference's own totals are macOS's in every sweep macOS ran. The full
suite: 1,035 files passed and 2 skipped, 14,306 tests passed, 0 failed. Speed
was not measured on Linux.

## R (policy `Ascii`)

tree-sitter-r's scanner asks the platform about characters, so its UTF-16
tree is the reference's only for an all-ASCII text: `r` is on `Ascii`, as
C++, Rust, Swift, Kotlin and Scala are. An R file with a parse error and a
character outside ASCII still defers, with the ordinary `defer:` message;
every other R file is read natively. R has no declaration syntax: every
symbol comes from the `visitNode` hook of `languages/r.ts` (assignments,
and the `library` / `setClass` / `setGeneric` families of calls), and the
only shared paths an R node reaches are `extract`'s parse warning,
`dispatchNode`'s call branch, `extractCall`'s generic tail and
`createNode`. The work was the walker (`rlang.rs`) read against those,
function by function, and a search of the trees for each place where the
hook reads an absent or EMPTY child.

**Phantoms.** An R tree may say `hasError` and hold no `ERROR` node and no
MISSING node a walk meets: a `::` with nothing on its left leaves a
zero-width `string` whose hidden tokens are the missing ones
(`library(::)`). The reference reads such a tree as it stands and only its
parse warning reads the flag; so does the walker. They are rare: 51 of 48,671
random-token and hand-built texts with an error in one search, none of the
47 real files with an error below.

| Shape (in a tree with an error) | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse (`f <- function`, `x\(x)::`) | warns `parse produced no symbols (tree has errors)`; every node but the file is a symbol, an import too | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| an import whose `)` never comes, its text ended by a comment (`library(dplyr # note  `) | the signature is `sliceUnits(text.trim(), 100)`: JavaScript's `trim()` takes the comment's trailing spaces | the hook's import branch | Rust's `trim`, the same on every text read: the two differ only on U+FEFF and U+0085, which a clean call never ends on (it ends on its `)`) and a broken text outside ASCII defers | `js_trim`, the reference's text |
| an import whose first argument names nothing: a call, a name that is a zero-width MISSING identifier, a bare `::` (`library(\nf(1)`, `library(=)`, `library(::)`) | `if (!mod) return true`: the call is claimed, nothing is made, its arguments are never walked | the hook | the same | none |
| a class or a generic whose first argument names nothing (`setClass(\nf(1)`, `setGeneric(\nf(1)`) | `if (!name) return false`: the generic call (`calls setClass`), its arguments walked | the hook, `extractCall` | the same | none |
| an argument list that never closes (a MISSING `)`) | the call's text as written is the import's signature; a class's and a generic's members are read as far as they go | the hook | the same | none |
| a name that is a zero-width MISSING identifier: of a function (`=( <- function() g()`), of a top-level variable (`=( y <- f(1)`), of a right assignment (`f(1) -> `) | `createNode` makes nothing for `''`; the function's body is not walked (`if (fn && body)`), the variable's value is (`visitNode(rhs)`) | the hook, `createNode` | `create_node` makes nothing for `''`, the same walks | none |
| a value or a body that is a zero-width MISSING identifier (`x <-`, `f <- function(x)`, `list(f = function() ,)`, `setMethod("f", "A", function(x) ,`) | the variable, function or method is made; its body is walked and holds nothing | the hook, `emitMethodArg` | the same | none |
| an assignment whose parent is an `ERROR` (`((x <- f(1)`, a mismatched bracket in a function's braces: `a <- function() { b( ] }` and the rest of the file in an `ERROR`), or inside a function the recovery ran to the end of the file (a stray `)` takes the `}` with it) | `node.parent?.type === 'program'` is false: no variable; the value's calls are walked by the ladder, the enclosing scope's | the hook | tree-sitter's own `parent` | none |
| ggproto's second positional argument an identifier that is the empty string (`ggproto("A", <-(, …)`) | an `extends` reference named `''` | `extractClassMembers` | the same | none |
| `inherit =` with no value, an argument whose name is MISSING, a list entry with no name (`list( = function() g())`) | no `extends`; `emitMethodArg` needs a name | `extractClassMembers`, `emitMethodArg` | the same | none |
| an `ERROR` child of the program, of a brace, of an argument list | walked like any node; in an argument list it is no `argument`, so the first-argument search, the class members and the generic's search pass over it | `dispatchNode`, the hook | `named_children` includes `ERROR` | none |
| a PHANTOM tree (above) | read as it stands | — | the same | none |
| an R text with an error and a character outside ASCII | — | — | defers (`Ascii`) | none |

Searched for and not reached (218,981 texts built for it, 208,362 of
them with an error, and the random-token texts below): an operator that is
a zero-width MISSING node (the program and a brace take expressions back
to back, so recovery never needs an operator between two); a call without
its `function` field, or whose callee is the empty string (a call is an
expression before `(`, which recovery keeps or drops whole); an import, a
class or a generic whose first argument's value is a MISSING identifier
(an argument's value is optional, so recovery never inserts one); a list
method with a MISSING name and a function value. The walker is the
reference's text at each of them.

Read against the reference with no change needed: `calleeName` (an
identifier's text, `pkg::fn`'s `rhs`; the empty string declines as `null`
does, through every branch), `firstArgValue` and `literalOrIdentifier`
(the first `string_content`, `''` for a string without one), the import,
class and generic branches with the generic's search for its implementing
function (a cursor over the arguments, as `namedChild(i)` reads them),
the five assignment operators by the operator's TEXT (a MISSING operator
would be `''` and decline in both), `CONSTANT_NAME` (ASCII classes), the
class idiom's check of the value's callee, `extractClassMembers`'
positional count over `argument` children only, `emitMethodArg` (the
name's text as written), `extractCall`'s generic tail for R (the
`function` field or the first named child, the parenthesized-conversion
pattern with JavaScript's `\s` and ASCII `\w`, `if (calleeName)`),
`createNode` and the qualified name. `r.ts` keeps no state between files
or calls (its module-level sets are read by key, never iterated); R has no
`preParse`, no function-value spec, and is in none of the value-reference,
type-annotation and static-member lists, so the value-reference flush and
its look at a scope's next sibling are not R's; no row of the dispatch
ladder names an R node kind but the call.

Shapes left deferring: an R file with a parse error and a character
outside ASCII (policy).

Reference bugs met and kept: none new. (The ones the port already preserves
are listed at the top of `rlang.rs` and in the R port checklist.)

### Results for R

All measured on the build of this change (macOS, Apple silicon).

**Where the errors are.** Real R almost never has one (on tree-sitter-r
1.2.0, the reference's tree): dplyr (195 files), ggplot2 (360), Matrix
(80), S4Vectors (70), usethis (184), golem (129) and languageserver (423)
have none; shiny 1 of 280 (an app template with moustaches), R's own
sources and tests 3 of 963, styler 3 of 652 (a formatter's test inputs and
a manual "invalid" file), the R binding of tree-sitter-r 8 of 56 (its test
references), and the R files of two Rust projects, air (a formatter) and
ark (a kernel), 1 of 55 and 1 of 60. tree-sitter-r's own test corpus, split
into its 89 examples, has 30 with an error. Of those 47 files 45 are all
ASCII and now read natively; 2 still defer by policy (R's
`tests/utf8-regex.R` and the corpus's identifiers that begin with `else` in
letters outside ASCII), and neither begins with a byte order mark. On every
file the native UTF-8 tree says `hasError` exactly when the reference's
tree does.

**Parity, real code** (`kernel-parity.mjs --lang r`, then the
emission-order check over the same files; files read from a tree with an
error in brackets): dplyr 195 (0), ggplot2 360 (0), shiny 280 (1), Matrix
80 (0), styler 652 (3), R's own sources and tests 963 (2, 1 deferred),
tree-sitter-r 56 (8), usethis 184 (0), S4Vectors 70 (0), golem 129 (0),
languageserver 423 (0), air 55 (1), ark 60 (1), the corpus's 89 examples
(29, 1 deferred); every deferral a file with a parse error and a character
outside ASCII. 0 differences and 0 kernel failures, in sets and in
emission order. (R's own repository is compared file by file only.)

**Parity, damaged and scrambled code** (the fourteen corpora above, 3,598
files): `--damage 3` with seeds 101 and 202, 21,588 damaged texts (28,784
compares with the files as written), 6,270 read from a tree with an error,
1,488 deferred by policy; `--scramble 14` with seeds 303 and 404, 100,744
scrambled texts, 49,702 read from a tree with an error, 45,786 deferred by
policy; 0 differences, 0 kernel failures, 0 timeouts. Random-token and
hand-built texts (the shapes above, the import / class / generic families,
broken assignments, templates, raw strings, lambdas, CR and CRLF, the
characters JavaScript and Rust disagree on at every position), 88,674 over
two seeds, 45,211 of them read: every tree read equal to the wasm tree, 0
differences, 0 failures, 0 deferrals outside the policy. The same texts of
one seed on the previous build's walker with the policy forced to `Ascii`:
19,494 differences, every one the parse warning; this change's tests on
the previous walker with the policy kept: 16 fail, each on the parse
warning alone. The crash check (the R walker fed cut and damaged R files of
R's sources, styler, shiny and the corpus, and Python, Ruby and TypeScript
files, through `extractFile`): 12,384 cases, 0 crashes, 0 errors that were
neither `defer:` nor `timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build,
both parsers, on one repository per kernel language, four CFML repositories
and the test fixtures: 31 of 31 graphs identical each way; ggplot2, shiny,
Matrix, styler, usethis, S4Vectors, golem, languageserver, tree-sitter-r and
the corpus's examples, both parsers: 10 of 10 identical (R's own repository
is not compared as a graph). The every-language sweep over one repository
per language: the same counts, deferrals and differences per language as
the previous build, but for R's own row (dplyr with one damaged copy a
file, 388 texts: 74 deferred before; 58 read from a tree with an error and
16 deferred by policy now, 0 differences).

**Speed** (interleaved medians of seven rounds, while other agents used the
machine):

- Folders with files in error, whole-folder extraction on the engine's
  path, the previous build's kernel arm (which deferred every file with an
  error) / this build's kernel arm / the reference: the 17 real files with
  an error 31.8 / 22.1 / 24.9 ms; the corpus's 89 examples 6.3 / 4.2 / 8.0
  ms; tree-sitter-r 11.3 / 7.7 / 16.6 ms; styler 58.7 / 57.2 / 164.9 ms.
- Clean path against the previous build (the kernel's own time over a
  folder in one process, the minimum of nine passes; `r` now asks every
  text whether it is all ASCII before the parse, and an ASCII text's UTF-8
  parse may stop early): dplyr 125.9 → 125.2 ms, ggplot2 207.9 → 207.2 ms,
  shiny 135.4 → 135.3 ms, R's `src/library` 927.6 → 923.7 ms (no shared code
  changed; 0.1 to 0.6% less on all four).
- Large files (best of seven, one generated file a shape at 0.3, 1.2 and
  3.9 MB, kernel against reference): many function assignments with three
  local errors 88 / 161, 357 / 661, 1,163 / 2,227 ms; one `list(…)` call
  that never closes, its error at the end 77 / 190, 304 / 748, 979 / 2,475
  ms; many `R6Class` / `setRefClass` / `setMethod` calls with three local
  errors 82 / 117, 336 / 485, 1,098 / 1,609 ms. Four times the size costs
  four times the time on both arms. A broken file is parsed twice in full
  (UTF-8, then UTF-16), wherever its error is: the clean twins take 711,
  581 and 679 ms at 3.9 MB, so a broken file costs the kernel 1.6 to 1.7
  times a clean one, still under the reference's time.

**The review** (a second model, on its own build and on repositories the runs
above did not use): the whole walker (622 lines) against `languages/r.ts`,
line by line, and the paths of the shared extractor an R node reaches: the
parse warning's count of symbols, the call branch, `extractCall`'s generic
tail and `createNode`. An empty callee declines through every branch as `null`
does; a function whose name is a missing node makes nothing and its body is
not walked, where a variable's value is; "top level" is tree-sitter's own
parent in both. The hook asks tree-sitter for the parent of every binary
operator it does not turn into a function, so files of very many top-level
statements were timed: linear (below). The review raised no finding in the
code; the commit's title said "a R tree" and is corrected here.

The reviewer's own build and repositories the runs above did not use
(data.table, knitr, lintr, purrr, rlang, testthat: 1,037 files), macOS:
random-token and hand-built texts (460 of them written from the reference's
side before the change was reported) 101,042 over two seeds, every tree equal
to the wasm tree where read; `--damage 3`, two seeds, 8,159 texts; `--scramble
8`, two seeds, 11,072 compares, 8,419 on a tree with an error; 0 differences
in all three. Whole-project graphs against the previous build, one repository
per language and the six above: 32 of 32 identical. Speed on clean code
(medians of seven interleaved rounds; the previous kernel build → this one):
testthat 65.2 → 64.3 ms, knitr 57.5 → 57.0, data.table 68.6 → 68.4, rlang
129.0 → 128.3. Files of 0.3 / 1.2 / 3.9 MB in shapes of the reviewer's own,
linear in each: 84,029 top-level statements that are no assignment 49 / 192 /
652 ms against the reference's 155 / 620 / 2,068; top-level assignments,
broken, 79 / 306 / 1,002 against 148 / 589 / 1,966; a few functions with very
long bodies, broken, 67 / 276 / 903 against 139 / 551 / 1,847.

The change was then put on the stack by the reviewer: main gained the Ruby
heredoc fix after the commit was written, and the Linux ARM build fix and the
languages below it on the stack touch the same files, so the shared test file,
the changelog, the document, the plan, the policy table and the routing
comments were merged keeping every change, this change's section of the test
file under the next letter; the walker, its own tests and its fixtures are the
reviewed commit's byte for byte. This change was checked as the third of four
changes stacked on main in the order they land (the Linux ARM build fix, Dart,
R, Lua and Luau): each layer on its own tree, and the whole on the head of the
stack. On this change's own tree, macOS: the build and the kernel build are
clean; `cargo test --release` 99 passed; the kernel suites 32 files, 1,263
tests passed. On the head of the stack, macOS: the regression gate (`npm run
gate`) PASS (174 projects, 171 growth cases, `expected.json` unchanged); the
full suite 1,035 files passed and 2 skipped, 14,316 tests passed, 0 failed. R
against the reference there, full objects in emission order: 30,505
random-token and hand-built texts (the reviewer's 460 among them), every tree
equal to the wasm tree where read, 0 differences. `kernel-parity.mjs --damage
1 --scramble 4` over knitr, lintr, purrr and testthat: 4,740 texts, 3,219
compared (1,521 deferred: a text with an error and a character outside ASCII),
1,807 of them on a tree with an error, 0 differences; the same sweep over one
repository of each language landed before (25 ids in 24 sweeps), 0
differences. Speed on macOS, whole folders on the engine's path, the default
route against the reference (medians of seven interleaved rounds, node counts
equal): lintr 374 → 120 ms, testthat 192 → 64.2 ms, data.table 212 → 68.6 ms,
rlang 405 → 129 ms (2.99 to 3.14 times the reference's speed).

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,310 tests passed; the error-tree test file and the languages' own test files
36 files, 1,033 tests passed. R against the reference in emission order:
knitr, lintr, purrr and testthat with damage, 3,118 texts, 694 from a tree
with an error, 4 differences; 30,505 random-token and hand-built texts, 19
differences. Each of the 23 holds one no-break space (U+00A0) or one ogham
space mark (U+1680), which Windows' C library takes for a space and the wasm
parser does not (measured on the previous stack's run). The native parser's
tree is clean there, so the kernel reads the text from it, where the
reference's tree has an error or another shape: the text differs from the
reference on main's build on Windows as on this one (each was written out and
run on both). It is the known class in which the two parsers disagree on a
text outside ASCII, not a read of a tree with an error. R's scanner skips the
white space before every token by asking the C library (`iswspace`, read in
its source), which is why R shows more of these texts than the languages
before it. `kernel-parity.mjs --damage 1 --scramble 4` with one seed gives
macOS's counts line for line on purrr and on one repository of each language
landed before (25 ids in 24 sweeps); on knitr, lintr and testthat Windows
reads 1, 4 and 2 texts from a clean native tree that macOS defers, with no
difference. The reference's own totals are macOS's in 40 of the 44 sweeps: R's
three differ by the texts Windows reads and macOS defers, and Ruby's rack by
233 references that the sweep script's back-slash path drops in both engines
on Windows, on main as here (a fault of the script, not of an engine). Speed
there, the default route against the reference (medians of three passes, arms
in turn, twice): lintr 472 → 140 ms, testthat 250 → 74.2 ms (3.37 to 3.38
times). The full suite: 1,032 files passed and 5 skipped, 14,217 tests passed,
0 failed.

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,310 tests passed; the error-tree and function-pointer test files 795 tests
passed. `kernel-parity.mjs --damage 1 --scramble 4` with one seed gives
macOS's counts line for line on knitr, lintr, purrr and testthat, and on one
repository of each language landed before (25 ids in 24 sweeps); 56 sweeps in
all (12 more repositories of the languages landed before), 0 differences, and
the reference's own totals are macOS's in every sweep macOS ran. The full
suite: 1,035 files passed and 2 skipped, 14,306 tests passed, 0 failed. Speed
was not measured on Linux.

## Lua and Luau (policy `Ascii`)

One walker (`lua.rs`) reads both ids, each with its own grammar: Lua's is
compiled from the sources in `codegraph-kernel/grammars/lua`, Luau's is the
`tree-sitter-luau` crate. Both external scanners ask the platform about
characters (`iswspace`), so a UTF-16 tree is the reference's only for an
all-ASCII text: `lua` and `luau` are on `Ascii`, as Scala is. A file with a
parse error and a character outside ASCII still defers, with the ordinary
`defer:` message; every other file is read natively. Neither language has a
branch of its own that tests `hasError`, keeps state between files or calls,
or has a `preParse`; neither is in `VALUE_REF_LANGS`,
`TYPE_ANNOTATION_LANGUAGES` or `STATIC_MEMBER_LANGS`. The work was the walker
read against `languages/lua.ts`, `languages/luau.ts` and every path of
`tree-sitter.ts`, `function-ref.ts` and `tree-sitter-helpers.ts` a node of
either reaches, function by function. Three of the differences it found were
on clean trees, there before the walker read trees with errors (marked
*clean* below): the grammars' identifier admits U+FEFF (it is no control
character and no space to them), and a string's content may hold anything.
Every one a text reaches is pinned in `kernel-error-tree-parity.test.ts`.

The errors are where a file is newer than its grammar or written for the
other one: Luau written in a `.lua` file, as much Roblox code is, is read by
the Lua grammar, and every type annotation, `continue`, compound assignment
and `type` statement in it is an error; a `.luau` file with a default type
parameter or a type pack is one for the Luau grammar.

| Shape | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse (`$$$ ( ( (`, `f(`) | warns `parse produced no symbols (tree has errors)`; every node but the file is a symbol, an import too | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| a dotted or colon name whose table is a zero-width MISSING identifier (`function .--[[c]]f()`) | `if (getReceiverType(...))` tests the table's TEXT: `''` is no receiver, so a function named `f`, qualified by the stack | `extractFunction`, `getReceiverType` (lua.ts) | a method `::f` | an empty table text is no receiver |
| a nested declaration whose name is empty or `<anonymous>` (`function () g() end`, `function --[[c]]() … end` in a body) | `if (nestedName && nestedName !== '<anonymous>')`; the other tests are TS/JS-only, so the declaration is walked as body code and its calls are the enclosing function's | `visitFunctionBody` | extracted it, which made no node and walked nothing | the reference's test |
| an identifier, a table or a field name that begins or ends with U+FEFF (`local x﻿ = 1`, `M﻿.f = function`), *clean* | `trim()`: JavaScript's, U+FEFF goes | `luaAssignmentTarget`, `luaStaticFieldName` | Rust's `trim`, U+FEFF stays | `js_trim` |
| a `require` string or field that begins or ends with U+0085 or U+FEFF (`require("\u0085m")`, `require(script.Parent.Sig﻿)`), *clean* | `getNodeText(...).trim() \|\| null`: U+0085 stays, U+FEFF goes; `require("﻿")` is no import | `requireModule` (lua.ts) | Rust's `trim`, the reverse for both | `js_trim` |
| a table key string that begins or ends with U+0085 or U+FEFF (`["a\u0085"] = function`), *clean* | `trim()` of the first `string_content` | `luaStaticFieldName` | Rust's `trim` | `js_trim` |
| the same characters at the edge of an import's statement, a call's right side in the parameter-storage test, a field's text before `[` | `trim()`, `trimStart()` | the hook's `emit`, `captureFnRefCandidates`, `extractLuaTableFunctions` | Rust's | `js_trim` (no text reaches these: a node's text starts and ends on a token) |
| Luau's `isExported` of a node shorter than seven units | `source.slice(start, start + 7) === 'export '` reads the SOURCE past the node's end | `isExported` (luau.ts) | the node's own text | the source from the node's start (no text found in 136,384 built to look for one: every declaration that can begin with `export` is longer) |
| Luau's return type when a zero-width node starts where `parameters` does (`function --[[c]]()`) | `findIndex` takes the first named child starting there: the signature reads the parameters twice | `getSignature` (luau.ts) | the same search | none (reached only with an empty name, which makes no node) |
| `require`'s searches over a broken argument list | breadth-first over named children: the first `string_content`, then `string`, then a dot, then a method index, an `ERROR` among them walked like any node | `findDescendant` (lua.ts) | the same order, a queue | none |
| targets and values paired by index with a comment or an `ERROR` among either list | `namedChildren[i]`: the pairing shifts | `extractVariable` (Lua branch) | the same lists | none |
| a call whose arguments never close, a chain glued across lines, a parenthesized callee | the callee is `namedChild(0)`'s text, the paren conversion with JavaScript's `\s` | `extractCall` | the same | none |
| an `ERROR` child of the chunk, of a block, of a table | recursed into like any node: a declaration in it at the top is extracted, a `require` in it is an import | `dispatchNode`, `visitFunctionBody` | the same | none |
| a Lua or Luau text with an error and a character outside ASCII | — | — | defers (`Ascii`) | none |

Read against the reference with no change needed: `requireModule`'s name
test and its four patterns on a string without content (`^\[\[`, `\]\]$`,
`^["']`, `["']$`, once each, so `[==[x]==]` keeps its brackets); the hook on
a `variable_declaration` (an import for each call value, then the generic
branch); `extractVariable`'s `assignment_statement ?? node`; the method and
function paths of `extractLuaFunctionValue` and `extractLuaTableFunctions`
(the bracketed test reads the field's TEXT, as the walker does);
`extractTypeAlias`'s plain path (an empty name makes no node; the children
are walked); `extractDecoratorsFor` (no decorator, annotation or attribute is
ever a direct child of a function declaration in either grammar: Luau's
`attribute` lives in a `variable_list`); `visitParameterDefaults`
(TypeScript only); the function-value capture (`LUA_SPEC`: arguments, the
right side's last named child, a field's `value` or last named child) and
its flush (the import names are the module names the hook made); the
docstring walk (tree-sitter's own `parent` and `prev_named_sibling`); the
signatures (`sliceUnits` of the import's statement cuts at a hundred units
and never splits a surrogate pair, pinned on a clean file).

Shapes left deferring: a Lua or Luau file with a parse error and a character
outside ASCII (policy).

Reference bugs met and kept: none new. A comment right after a Luau
function's parameters is its "return type" (`function f(a) --c` signs
`(a): --c`), clean trees included, as the port already did.

### Results for Lua and Luau

All measured on the build of this change (macOS, Apple silicon).

**Where the errors are.** Ordinary Lua parses clean: kong 1 of 1,312 files
has an error, lazy.nvim, lua-resty-core, lualine.nvim, testez, osyrisrblx/t
and Kampfkarren's Roblox modules none. The errors are in Luau written in
`.lua` files and in tests: NevermoreEngine 1,388 of 1,814, TopbarPlus 15 of
21, ProfileService 3 of 4, AeroGameFramework 4 of 34, Lua's own test suite 20
of 34, Luau's benchmarks written as `.lua` 40 of 171. In `.luau` files: lune
3 of 222, Fusion 8 of 113, Cmdr 69 of 86 (syntax newer than the grammar),
Luau's tests 153 of 435, its benchmarks 21 of 81. Of Lua's 1,471 files with
an error 1,402 are all ASCII and now read natively, and 69 still defer by
policy; of Luau's 255, 252 and 3. None of the 72 that defer begins with a
byte order mark.

**Parity, real code** (`kernel-parity.mjs --lang lua` and `--lang luau`,
then the emission-order check over the same files): the nineteen folders
above, 3,705 Lua files and 938 Luau files, every file compared but the 72
deferred by policy; 0 differences and 0 kernel failures, in sets and in
emission order. (Lua's and Luau's own test folders were compared file by
file only, never indexed whole.)

**Parity, damaged and scrambled code** (the same folders): Lua `--damage 3`
with seeds 101 and 202, 22,230 damaged texts (29,640 compares with the files
as written), 14,664 read from a tree with an error, 2,694 deferred by
policy; Luau `--damage 10` with seeds 101 and 202 and `--damage 3` with seed
303, 21,574 damaged texts (24,388 compares), 11,394 read from a tree with an
error, 2,016 deferred by policy. Lua `--scramble 15` with seeds 303 and 404,
111,150 scrambled texts, 61,185 read from a tree with an error, 52,574
deferred by policy; Luau `--scramble 50` with seeds 303 and 404 and `--scramble 10` with seed
505, 103,180 scrambled texts, 55,222 read from a tree with an error, 48,191
deferred by policy. No difference on a text read from a tree with
an error, 0 kernel failures, 0 timeouts. Seven Luau texts differ on a CLEAN
tree: each is a file with one U+3000 or U+2028 put in where a space was, which
the native and the wasm scanner read differently (the base build differs on
the same seven: the scanner class, not this change). Random-token and
hand-built texts (`lang-adversarial`, two seeds each; empty names, MISSING
tables, broken `require`s, Luau in `.lua`, the characters JavaScript and Rust
disagree on, CRLF, a lone CR, NUL): 54,143 Lua texts, 53,582 with an error
tree, and 54,923 Luau texts, 54,150 with an error tree; every tree read
through the policy equal to the wasm tree, 0 differences but one Luau text of
the same scanner class (U+2028 and U+2029), 0 failures, 0 deferrals outside
the policy. The same texts of one seed on the previous build's walker with the
policy forced to `Ascii`: 9,663 Lua differences (9,595 parse warnings, 59
methods made of a MISSING table, 9 nested declarations without a name) and
10,145 Luau ones (10,072, 62, 11). The crash check (the walker fed cut and
damaged kong, NevermoreEngine, lune and Luau-test files, and Python and Ruby
files as Lua and Luau, through `extractFile`): 12,186 cases, 0 crashes, 0
errors that were neither `defer:` nor `timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers, on one repository per kernel language, four CFML repositories, the
test fixtures and twelve Lua and Luau projects (kong, lua-resty-core,
lualine.nvim, NevermoreEngine, AeroGameFramework, ProfileService, TopbarPlus,
testez, t, Kampfkarren's Roblox modules, Cmdr, Fusion): 43 of 43 graphs
identical each way. The every-language sweep over one repository per language (one damaged copy
of each file, seed 3): the same counts, deferrals and differences per
language as the previous build, but for Lua's and Luau's own rows (Lua 130
texts: 29 deferred before, 25 read and 4 deferred by policy now; Luau 438
texts: 115 deferred before, 96 read and 19 deferred by policy now; 0
differences).

**Speed** (macOS, the machine otherwise idle under one lock):

- Folders with errors, whole-folder extraction on the engine's path, medians
  of seven interleaved rounds (the previous build's kernel arm, which deferred
  every file with an error / this build's kernel arm / the reference):
  NevermoreEngine 13,770 / 7,468 / 10,634 ms, TopbarPlus 84.7 / 49.1 / 67.2
  ms, Cmdr 133.9 / 86.2 / 98.6 ms, Luau's tests 439.7 / 275.5 / 457.8 ms.
- Clean path, the kernel's own time over the clean files alone (minimum of
  five passes in one process, the two builds alternating, medians of seven
  rounds; `lua` and `luau` now ask every text whether it is all ASCII before
  the parse): kong 1,067.2 → 1,063.4 ms, lazy.nvim 46.7 → 46.8 ms,
  lualine.nvim 41.2 → 41.0 ms, lune 36.2 → 36.3 ms, Fusion 40.7 → 40.6 ms,
  Luau's benchmarks 68.0 → 68.0 ms (no sign common to them; no shared code
  changed).
- Large files (best of five, kernel against reference, 0.3 / 1.2 / 3.9 MB):
  one `return { … }` of rows that ends in an error, Lua 80 / 183, 321 / 711,
  1,032 / 2,398 ms and Luau 84 / 188, 336 / 737, 1,086 / 2,462 ms (its error
  is at the end, so the file is parsed twice in full: the clean twins take
  48, 193, 617 ms and 50, 200, 645 ms on the kernel); thousands of
  `local mN = require("…")` lines with one error, Lua 110 / 140, 443 / 544,
  1,460 / 1,872 ms and Luau 112 / 142, 446 / 547, 1,471 / 1,885 ms. Four
  times the size costs four times the time on both arms. A file with an
  error in every one of its functions (`function M.fN(a)` with
  `local = …` in each) is another matter: tree-sitter's own parse of it grows
  with the square of the number of errors, in the wasm parser as in the
  native one (1,000 functions of 80 KB: the wasm parse alone 650 ms, the
  kernel's whole extraction 459 ms; the same for four other kinds of error),
  so 0.3 MB takes the kernel 5.0 s and the reference 6.8 s, and at 1.2 MB both
  reach the parse budget. The walk is not the cost, and the kernel stays under
  the reference; the previous build parsed such a file natively and then gave
  it to the reference. (The clean twin is linear on the kernel, 63 / 257 / 833
  ms, and not on the reference, 157 / 850 / 5,654 ms.)

**The review** (a second model, on its own build and on repositories the runs
above did not use): every change to the walker against `languages/lua.ts`,
`languages/luau.ts` and the shared Lua helpers: `requireModule` line for line
(a string content that trims to nothing is no module and does not fall to the
next form; the string fallback's four strips and its fall-through; the
instance path), the truthiness of the receiver in `extractFunction` and
`extractMethod`, Luau's `isExported` slice of the source,
`luaAssignmentTarget`, `luaStaticFieldName`, the bracketed-field test, and the
body walk's nested-function row. The review raised no finding.

The reviewer's own build and repositories the runs above did not use (Lua:
Penlight, awesome, busted, luarocks, nvim-cmp, telescope.nvim, 1,378 files;
Luau: ByteNet, Knit, RbxUtil, matter, react-lua, vide, 545 files; Luau written
in `.lua` files and read as Lua: jest-lua, roact, rodux, roblox-lua-promise,
594 files), macOS: random-token and hand-built texts (472 Lua and 740 Luau
ones written from the reference's side before the change was reported) 101,618
Lua and 112,150 Luau over two seeds, every tree equal to the wasm tree where
read; `--damage 3`, two seeds, 10,862, 4,301 and 4,670 texts on the three
sets; `--scramble 8`, two seeds, 14,444, 5,774 and 6,244 compares, 11,520,
4,798 and 5,644 of them on a tree with an error; 0 differences but one Luau
text on a clean tree with U+3000 (below). Whole-project graphs against the
previous build: 32 of 32 and 36 of 36 identical. Speed (medians of seven
interleaved rounds; the previous kernel build → this one): clean Lua within
0.3% (awesome 377.9 → 377.7 ms, luarocks 125.6 → 126.0); Luau repositories
with files in error, which the previous kernel handed to the reference:
RbxUtil 858.6 → 385.6 ms, react-lua 376.7 → 345.6, vide 38.4 → 29.6, matter
26.5 → 26.7. Files of 0.3 / 1.2 / 3.9 MB in three shapes of the reviewer's
own: clean ones linear (very many functions 48 / 195 / 640 ms against the
reference's 109 / 511 / 2,512); broken ones, with a stray token every 400
lines, under the reference at every size (86 / 472 / 2,715 against 122 / 721 /
4,889) and not linear in either engine (below).

The change was then put on the stack by the reviewer: main gained the Ruby
heredoc fix after the commit was written, and the Linux ARM build fix and the
languages below it on the stack touch the same files, so the shared test file,
the changelog, the document, the plan, the policy table and the routing
comments were merged keeping every change, this change's section of the test
file under the next letter; the walker, its own tests and its fixtures are the
reviewed commit's byte for byte. This change was checked as the fourth of four
changes stacked on main in the order they land (the Linux ARM build fix, Dart,
R, Lua and Luau): each layer on its own tree, and the whole on the head of the
stack. On this change's own tree, macOS: the build and the kernel build are
clean; `cargo test --release` 99 passed; the kernel suites 32 files, 1,313
tests passed. On the head of the stack, macOS: the regression gate (`npm run
gate`) PASS (174 projects, 171 growth cases, `expected.json` unchanged); the
full suite 1,035 files passed and 2 skipped, 14,316 tests passed, 0 failed.
Lua and Luau against the reference there, full objects in emission order:
30,809 Lua and 36,088 Luau random-token and hand-built texts (the reviewer's
472 and 740 among them), every tree equal to the wasm tree where read; 0
differences in Lua and 1 in Luau. That one is `require(f("x"),<U+2029> "y")`,
a text with no syntax error for which the native parser and the wasm parser
build different trees, so the two engines name the import differently; main's
build gives the same difference on that text and on four of nine neighbours of
it written for the check. It is the known class in which the two parsers
disagree on a text outside ASCII, not a read of a tree with an error.
`kernel-parity.mjs --damage 1 --scramble 4` over Penlight, busted, luarocks
and telescope.nvim, over roact, roblox-lua-promise and rodux (Luau written in
`.lua` files) and over ByteNet, Knit, RbxUtil, matter and vide: 4,632 texts,
3,077 compared (1,555 deferred: a text with an error and a character outside
ASCII), 1,968 of them on a tree with an error, 0 differences; the same sweep
over one repository of each language landed before (25 ids in 24 sweeps), 0
differences. Speed on macOS, whole folders on the engine's path, the default
route against the reference (medians of seven interleaved rounds, node counts
equal): luarocks 264 → 127 ms, Penlight 214 → 95.1 ms, awesome 773 → 379 ms,
roact 81.2 → 40.7 ms, RbxUtil 745 → 387 ms, matter 56.8 → 26.5 ms, react-lua
738 → 348 ms, vide 62.9 → 29.7 ms (1.92 to 2.25 times the reference's speed).

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,310 tests passed; the error-tree test file and the languages' own test files
36 files, 1,033 tests passed. Lua and Luau against the reference in emission
order: busted, luarocks, Penlight, telescope.nvim, roact, roblox-lua-promise
and rodux with damage, 2,218 Lua texts, 713 from a tree with an error, and
30,809 random-token and hand-built Lua texts, 0 differences; ByteNet, Knit,
matter, RbxUtil and vide with damage, 832 Luau texts, 361 from a tree with an
error, 1 difference, and 36,088 random-token and hand-built Luau texts, 2
differences. Each of the three holds one no-break space (U+00A0), which
Windows' C library takes for a space and the wasm parser does not (measured on
the previous stack's run). The native parser's tree is clean there, so the
kernel reads the text from it, where the reference's tree has an error or
another shape: the text differs from the reference on main's build on Windows
as on this one (each was written out and run on both). It is the known class
in which the two parsers disagree on a text outside ASCII, not a read of a
tree with an error. The paragraph-separator text that differs on macOS does
not differ on Windows. `kernel-parity.mjs --damage 1 --scramble 4` with one
seed gives macOS's counts line for line on all twelve repositories and on one
repository of each language landed before (25 ids in 24 sweeps). The
reference's own totals are macOS's in 40 of the 44 sweeps: R's three differ by
the texts Windows reads and macOS defers, and Ruby's rack by 233 references
that the sweep script's back-slash path drops in both engines on Windows, on
main as here (a fault of the script, not of an engine). Speed there, the
default route against the reference (medians of three passes, arms in turn,
twice): luarocks 325 → 139 ms, Penlight 272 → 102 ms, RbxUtil 1,011 → 479 ms,
matter 74.8 → 29.3 ms (2.11 to 2.66 times). The full suite: 1,032 files passed
and 5 skipped, 14,217 tests passed, 0 failed.

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,310 tests passed; the error-tree and function-pointer test files 795 tests
passed. `kernel-parity.mjs --damage 1 --scramble 4` with one seed gives
macOS's counts line for line on the seven Lua and five Luau repositories, and
on one repository of each language landed before (25 ids in 24 sweeps); 56
sweeps in all (12 more repositories of the languages landed before), 0
differences, and the reference's own totals are macOS's in every sweep macOS
ran. The full suite: 1,035 files passed and 2 skipped, 14,306 tests passed, 0
failed. Speed was not measured on Linux.

## VB.NET (policy `Ascii`)

The vendored VB.NET grammar's scanner asks the platform about characters
(`iswalpha` and `towlower`), so its UTF-16 tree is the reference's only for
an all-ASCII text: `vbnet` is on `Ascii`, as C++, Rust and the TypeScript
family are. A VB.NET file with a parse error and a character outside ASCII
still defers, with the ordinary `defer:` message; every other VB.NET file is
read natively. VB.NET has a `preParse`, `ensureTrailingNewline`: the grammar
has no end-of-file token, so a text that does not end in a newline gets one.
The route point applies it before the kernel is called, so the text parsed
again as UTF-16 is the pre-parsed one, the reference's own: a file with and
without a final newline, LF and CRLF, one whose lines end in a lone CR, an
empty file and one line with no newline each give the reference's line
count, positions and texts. No VB.NET path reads the source as written.
`languages/vbnet.ts` keeps no state between files or calls and has no branch
that tests `hasError` or names `ERROR`. VB.NET is in `STATIC_MEMBER_LANGS`
(its member reads, `extractVbMemberRead`) and in none of `VALUE_REF_LANGS`,
`TYPE_ANNOTATION_LANGUAGES` or the function-value specs, so the
value-reference flush and its look at a scope's next sibling are not
VB.NET's. Its `functionTypes` is empty: the body walker extracts no nested
function, and a method written in a body is walked as code, by both. The work
was the walker (`vbnet.rs`) read against `languages/vbnet.ts` and every path
of `tree-sitter.ts` and `tree-sitter-helpers.ts` a VB.NET node reaches,
function by function, and a search of the trees for each place where the
reference reads an absent or EMPTY child.

| Shape (in a tree with an error) | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse (`$$$ ( ( (`, `F(`) | warns `parse produced no symbols (tree has errors)`; every node but the file is a symbol, the namespace node and an import too | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| a `With` block over empty parentheses, read through by `.Run()` and `.Value` (`With ()`: a zero-width MISSING identifier inside) | the receiver path is `''`, and `!receiver` makes no `calls` and no `references` | `extractCall` (vbnet branch), `extractVbMemberRead` | `calls .Run`, `references .Value` | an empty receiver is none |
| a member read or written through empty parentheses (`y = ().Baz`, `().Baz = 1`, `.X = ().Y` in an initializer) | the same, `!receiver` | `extractVbMemberRead` | `references .Baz` | the same |
| a path one link or more past an empty head (`().Baz.Qux`, `With ().B`, a `With .Inner` nested in `With ()`) | `head ? … : null` | `vbReceiverPath` | `.Baz.Qux`, `.B.Run`, `.Inner` | an empty head is none |
| a declaration whose name is a zero-width MISSING identifier (class, module, structure, interface, enum, method, property, field, event, delegate, namespace) | `createNode` makes nothing for `''`; the body of a class, a method or an event is not walked; a delegate's and a namespace's children are | `createNode`, `extractFilePackage`, the hook | the same | none |
| a method, a property, a field or a `Dim` outside a class-like scope (at the top of the file, after recovery closed the class) | `extractMethod` is `extractFunction` (there is no parent of type `object` in this grammar), a property or a field is walked as children, a `Dim` is a variable whose initializer is not walked | `dispatchNode`, `extractMethod`, `extractFunction`, `extractVariable` | the same | none |
| a method without its `End Sub`, `Sub New` with a broken parameter list | the node is its own body (`resolveBody`): it ends where recovery closes it, and so does its `endLine`; `Sub New` is a method named `New` whatever its parameters | `createNode`, `extractMethod`, the hook | the same | none |
| `Imports` with nothing after it, `Imports X =` | the hook's last name child: none gives no node and no reference (an `Imports` alone may take the next line's first word as its name) | `extractImport` (vbnet.ts) | the same | none |
| an `As` without its type, a generic type that never closes | the first `as_clause`'s `declared_type`, absent or cut: no return type | `extractVbnetReturnType` | the same | none |
| `Inherits` / `Implements` with no name, or a list that ends in a comma | only name children, an empty name after the `(Of …)` strip skipped | `extractInheritance` | the same | none |
| an attribute that never closes (`<Serializable` above a class) | the `attribute` is a child of an `ERROR`, never a declaration's direct child, so `extractDecoratorsFor`, which is not language-gated, reads nothing | `extractDecoratorsFor` | no decorators | none |
| the errors real VB.NET code has for this grammar: an omitted first argument (`Save(, True)`), a one-line `If … Then AddHandler …`, a handler added as a one-line lambda, a `Default` property, a `Select` without `Case`, a one-line `If … Then Yield`, a label inside a `Try`, a nullable `ByRef` parameter, an array bound written with `To`, `x!Key` | read as the tree stands | — | the same | none |
| an `ERROR` child of the file, of a class, of a body | recursed into like any node | `dispatchNode`, `visitFunctionBody` | `named_children` includes `ERROR` | none |
| a VB.NET text with an error and a character outside ASCII (a byte order mark first among them) | — | — | defers (`Ascii`) | none |

Which rows a text reaches: this change's tests and hand-built texts were run
on the previous build's walker with the policy forced to `Ascii`. Every
empty-receiver row and the parse warning change the result there: 31 of the
test file's VB.NET tests fail on the previous walker with the policy kept,
each on the parse warning or on a path that starts with an empty receiver.
The empty receiver is reached only through parentheses: in 120,148 texts
searched (random tokens, templates of `With` blocks and member accesses, the
hand-built texts with one or two tokens dropped or put in), error recovery
put a zero-width MISSING identifier as a `With` block's expression in 2
(`With :`, with no member read in the block) and as a member access's object
in none; inside parentheses, in many. No tree of the corpora below or of the
searched texts holds a zero-width node of the kinds whose parent either side
reads (member accesses, `With` reads, initializers, object creations, `With`
statements, calls and index reads). An `attribute` outside an
`attribute_list` is never a declaration's child: in the corpora below 1,101,
941 of them in a `global_attribute_section` (an `<Assembly: …>` line) and 160
in an `ERROR`; in the searched texts 794, every one in an `ERROR`.

Read against the reference with no change needed: the hook (an event is a
`field` named by its `name` field, a Custom Event's blocks walked only for a
node made; `Sub New` is a method named `New`, its body walked);
`hasModifier`'s seven patterns (`/^private$/i` and the rest: JavaScript's
`/i` without `u` folds ASCII letters only, which is `eq_ignore_ascii_case`;
a MISSING modifier is `''` and matches none) and the order of
`getVisibility`'s tests; `extractVbnetReturnType` (`trim()`, `\s`, `\b`,
`\w` and `/i` the JavaScript way, the non-nesting `(Of …)` strip);
`extractImport`'s last name child and trimmed statement; the namespace node
of the first `namespace_declaration` (an empty name makes none);
`extractClass`, `extractAggregate`, `extractInterface`, `extractEnum` with
`extractEnumMembers` and its fallbacks (a VB.NET enum member has no
`class_body`); `extractProperty` with `propertyBodies` (the declaration
walked whole) and its type scan; `extractField` (declarators direct or in a
`variable_declaration`, each walked whole); `extractTypeAlias`;
`extractCall`'s vbnet branch (`toLowerCase` of `Me` / `MyBase` / `MyClass`:
no character outside ASCII lowercases into those letters, so the ASCII
compare is exact); `extractInstantiation` and the constructor-shaped array
creation; `vbReceiverPath`'s other arms and `isVbSplitNew`; the docstring
walk (tree-sitter's own `parent` and `prev_named_sibling`). Generic paths a
VB.NET node reaches and leaves without output: `extractAssignedObjectOwner`
and `extractLocalObjectOwner` (VB.NET has `assignment_expression` and
`variable_declarator`, but no object-literal kind, and the owning of object
literals is TypeScript's and JavaScript's alone) and `extractInheritance`'s
other branches (their kinds are not VB.NET's). The walker reads parents from
the chain of ancestors its walk descended through, where the reference asks
tree-sitter (`vbWithTarget`, a member initializer's object creation, the body
walker's root): a node the walk reaches through `named_children` has the
walk's node as its tree-sitter parent unless it is zero-width, and no node
whose parent either side reads is (above).

**Byte order marks.** Visual Studio begins a VB.NET file with a byte order
mark, and a file with one is not all ASCII: of the 578 files with an error in
the eight corpora below, 562 begin with a mark and 14 more hold Chinese text
(PCL2); 2 are all ASCII. So most real VB.NET files with an error still defer
by policy. The same files with their mark taken off (the derived corpus
below) are read natively at parity. The shared parse step is unchanged.

Shapes left deferring: a VB.NET file with a parse error and a character
outside ASCII (policy): 576 of the 578 files with an error in the corpora
below, 562 of them beginning with a byte order mark.

Reference bugs met and kept: none new. (The ones the port already preserves
are listed in `docs/design/vbnet-kernel-port-checklist.md`.)

### Results for VB.NET

All measured on the build of this change (macOS, Apple silicon).

**Where the errors are.** On the grammar in use (the patched revision
`docs/grammars/tree-sitter-vbnet.md` describes), with the pre-parsed text:
PolicyPlus (94 files) has no file whose tree has an error, CompactGUI 1 of
61, staxrip 4 of 145, PCL2 14 of 113, SCrawler 42 of 314, the .NET desktop
guide's VB.NET samples 85 of 1,578, Roslyn's VB.NET compiler sources 33 of
919 and its VB.NET test sources 399 of 475. What breaks a tree is syntax the
grammar lacks: an omitted first argument (`Save(, True)`), a one-line `If`
that adds a handler or yields, a `Default` property (`Default` reads as a
label), a handler added as a one-line lambda, a `Select` without `Case`,
a nullable `ByRef` parameter, an array bound written with `To`. Of those 578
files 2 are all ASCII and are now read natively; 576 still defer by policy,
562 of them because they begin with a byte order mark and 14 because they hold
Chinese text. To read real broken code at scale, every file of those corpora
that begins with a byte order mark and is otherwise all ASCII was copied with
the mark taken off (3,288 files, 539 of them with an error): those are read
natively and compared below as "the copies without a mark".

**Parity, real code** (`kernel-parity.mjs --lang vbnet`, then the
emission-order check over the same files; files read from a tree with an
error in brackets, files deferred by policy after them): PolicyPlus 94 (0),
CompactGUI 61 (1), staxrip 145 (1, 3 deferred), PCL2 113 (0, 14 deferred),
SCrawler 314 (0, 42 deferred), the desktop guide's samples 1,578 (0, 85
deferred), Roslyn's compiler sources 919 (0, 33 deferred) and test sources
475 (0, 399 deferred); the copies without a mark: SCrawler 306 (42), staxrip
122 (3), the desktop guide's samples 1,461 (84), Roslyn's compiler sources
903 (32) and test sources 453 (378), CompactGUI 43 (0). 0 kernel failures,
and 0 differences in sets and in emission order but one file: Roslyn's test
`Semantic/Binding/T_68086.vb` (a clean tree, as written and without its
mark), on which the reference's JavaScript stack overflows (`Maximum call
stack size exceeded`) and the kernel reads the file whole, the class the
Rust and Dart sections record; the previous build gives the same difference.
(Roslyn's test sources are compared file by file only.)

**Parity, damaged and scrambled code** (PolicyPlus and the copies without a
mark, 3,382 files): `--damage 4` with seeds 101 and 202, 27,056 damaged texts
(33,820 compares with the files as written), 13,007 read from a tree with an
error, 3,030 deferred by policy; `--scramble 16` with seeds 303 and 404,
108,224 scrambled texts, 55,792 read from a tree with an error, 49,749
deferred by policy; 0 kernel failures, 0 timeouts, and 0 differences but
`T_68086.vb` and its damaged copies (6 clean and 1 with an error), each the
reference's stack overflow above. Random-token and hand-built texts
(`lang-adversarial`, the shapes above, every declaration with and without a
name, `With` blocks and initializers, directives, attributes, continuations,
the real causes, the file ends, characters JavaScript and Rust disagree on),
two seeds: 82,713 texts, 82,433 with an error tree, 41,269 read: every tree
read through the policy equal to the wasm tree, 0 differences, 0 failures, 0
deferrals outside the policy; with the receiver texts added, 6,894 more, 0
differences. The same texts on the previous build's walker with the policy
forced to `Ascii`: 17,093 differences of one seed, every one the parse
warning, and 2,638 of the added ones, 69 of them an empty receiver and the
rest the parse warning. The crash check (the walker fed cut and damaged
VB.NET files, as written and without their mark, and C# and Python files,
through `extractFile`): 16,659 cases, 0 crashes, 0 errors that were neither
`defer:` nor `timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build,
both parsers, on one repository per kernel language, four CFML repositories,
the test fixtures and the VB.NET projects (CompactGUI, staxrip, PCL2,
SCrawler, the desktop guide's samples): 35 of 36 identical each way; the
desktop guide's samples identical with the resolver in one process
(`CODEGRAPH_NO_PARALLEL_RESOLVE=1`), both parsers, since its default-mode
graph varies from run to run on the previous build against itself (a few
`references` edges to same-named fields of different samples), the class the
port checklist records for Roslyn's compiler sources, which are compared the
same way: identical, both parsers. The every-language sweep over one repository per language:
the same counts, deferrals and differences per language as the previous
build, but for VB.NET's own row (PolicyPlus with one damaged copy a file, 188
texts: 56 deferred before; 1 read from a tree with an error and 55 deferred by
policy now, 0 differences).

**Speed** (macOS, the machine otherwise idle under one lock):

- Folders with errors, whole-folder extraction on the engine's path, medians
  of seven interleaved rounds (the previous build's kernel arm, which deferred
  every file with an error / this build's kernel arm / the reference):
  SCrawler as written (42 of 314 files with an error, all deferred by policy
  on both builds) 864.7 / 863.3 / 1,136.2 ms; the copies without a mark of
  SCrawler (42 of 306) 857.5 / 606.8 / 1,126.3 ms and of Roslyn's test sources
  (378 of 453) 61,535 / 29,386 / 51,312 ms.
- Clean path against the previous build, the kernel's own time over the
  clean files alone (minimum of five passes in one process, the two builds
  alternating, medians of seven rounds; `vbnet` now asks every text whether
  it is all ASCII before the parse; no shared code changed): PolicyPlus 70.3
  → 70.4 ms, staxrip 514.9 → 514.9 ms, SCrawler 318.4 → 317.2 ms, CompactGUI
  30.8 → 30.7 ms (within 0.4% either way).
- Large files (the engine's path, best of five, this build against the
  reference and against the previous build's engine path, which deferred; 0.3
  / 1.2 / 3.9 MB, all ASCII; ms): many small classes each with one local
  error 106 / 390 / 1,234 against 188 / 762 / 2,524 and 259 / 1,048 / 3,466;
  one `InitializeComponent`-like method whose last statement never closes (the
  error at the end, so the file is parsed twice in full) 79 / 322 / 1,049
  against 152 / 638 / 2,118 and 188 / 779 / 2,586; one class of many members
  where a call that never closes leaves the rest of the file to error
  recovery 853 / 2,839 / 7,062 against 487 / 2,077 / 6,823 and 909 / 3,926 /
  12,859. The last is slower than the reference, and the parse is why: tree-
  sitter's recovery of that file costs the native parser what it costs the
  wasm one (433 / 1,859 / 6,138 ms natively, 444 / 1,908 / 6,349 ms in wasm,
  as UTF-8 and as UTF-16 alike), and the kernel parses it twice, as UTF-8 and
  then as UTF-16, where the reference parses once; the walk is a few percent.
  Four times the size costs 3.3 to 4.3 times the time and 3.25 times the
  size 2.5 to 3.3 times, on both arms: linear in the size. The clean twins: 32 / 129 / 423, 62 / 247 / 803 and 41 / 167 /
  542 ms, the same as the previous build's.

**The review** (a second model, on its own build and on repositories the runs
above did not use): the three changed places against `extractCall`'s VB.NET
branch, `extractVbMemberRead` and `vbReceiverPath`, and then every path of the
reference a VB.NET node reaches against the walker: the dispatch ladder row by
row, the body walker, the method, function, interface, class-like, enum,
property, field, variable, delegate, import and package extractors, and the
docstring walk, which asks tree-sitter for parents and siblings in both
engines. The decorator pass, which no language gates, was shown to read
nothing from the grammar itself: an `attribute` is only ever a child of an
attribute list, never a declaration's own child. The review raised one
finding, outside the code: the document counted 4 clean damaged copies of one
Roslyn test file where the logs have 6; it is corrected in the commit as it
lands.

The reviewer's own build and repositories the runs above did not use
(CodeConverter 143 files, winforms 138, Mono's VB compiler 4,746; 104, 134 and
86 of them begin with a byte order mark), each as written and with the mark
taken off, macOS: random-token and hand-built texts (3,506 hand texts, 3,153
of them written from the reference's side before the change was reported and
325 after reading it) 320,402 over two seeds, every tree read equal to the
wasm tree; `--damage 3`, two seeds, 79,237 texts, 28,196 read from a tree with
an error; `--scramble 8`, two seeds, 107,462 compares, 82,106 on a tree with
an error; 0 differences in all three. Taking the mark off moves the damaged
copies read natively from 78 to 248 in CodeConverter and from 3 to 167 in
winforms. Whole-project graphs against the previous build: 30 of 30 identical
(one repository per language, CodeConverter and winforms as written and
without the mark). The desktop guide's samples on the reviewer's builds: the
previous build differs from itself in the default mode, twice out of twice,
and the previous build against this one is identical with the resolver in one
process, with both parsers. Speed (medians of seven interleaved rounds; the
previous kernel build → this one): CodeConverter 186.3 → 156.2 ms, winforms
55.0 → 54.6; without the mark 186.8 → 133.8 and 54.8 → 50.6. Files of 0.3 /
1.2 / 3.9 MB in four shapes of the reviewer's own: clean ones equal to the
previous kernel build; broken ones linear and about twice as fast as the
reference in three (a long method body 69 / 281 / 841 ms against 142 / 568 /
1,898; very many classes 59 / 238 / 780 against 115 / 459 / 1,518; one class
of very many members 61 / 246 / 690 against 112 / 439 / 1,412) and slower in
one (a designer file whose first statement never closes: 1,020 and 4,724 ms
against 635 and 3,047 at 0.3 and 1.2 MB; at 3.9 MB both engines stop at the
parser's 10-second limit).

The change was then put on the stack by the reviewer. The tree it was written
on is main's but for paragraphs the previous landings added to the design
document, so only that document was merged, keeping every line of both; every
other file is the reviewed commit's byte for byte, and the one corrected count
is the only edit. This change was checked as the second of five changes
stacked on main in the order they land (the Swift grammar fix, VB.NET,
Terraform, the Erlang reader fix, the closing test of the Defer policy): each
layer on its own tree, and the whole on the head of the stack. On this
change's own tree, macOS: the build and the kernel build are clean; `cargo
test --release` 99 passed; the kernel suites 32 files, 1,371 tests passed. On
the head of the stack, macOS: the regression gate (`npm run gate`) PASS (174
projects, 171 growth cases, `expected.json` unchanged); the full suite 1,037
files passed and 2 skipped, 14,588 tests passed, 0 failed. VB.NET against the
reference there, full objects in emission order: 140,134 random-token and
hand-built texts (the reviewer's 3,506 hand texts among them), every tree
equal to the wasm tree where read, 0 differences. `kernel-parity.mjs --damage
1 --scramble 4` over CodeConverter and winforms as written, and CodeConverter,
winforms and Mono's VB compiler sources with their byte order marks taken off:
6,510 texts, 4,319 compared (2,191 deferred: a text with an error and a
character outside ASCII), 2,561 on a tree with an error, 0 differences. The
same sweep over one repository of each language landed before (29 ids in 28
sweeps): 0 differences. Speed on macOS, whole folders on the engine's path,
the default route against the reference (medians of seven interleaved rounds,
node counts equal): CodeConverter 261 → 156 ms, winforms 135 → 55.1 ms, Mono's
VB compiler without its marks 876 → 417 ms, winforms without its marks
136 → 50.4 ms (1.67 to 2.70 times the reference's speed).

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,402 tests passed; the error-tree test file and the languages' own test files
17 files, 1,006 tests passed. VB.NET against the reference in emission order:
the same five folders with damage, 4,275 texts, 1,044 from a tree with an
error, 0 differences; 140,134 random-token and hand-built texts, 0
differences. `kernel-parity.mjs --damage 1 --scramble 4` with one seed gives
macOS's counts line for line on winforms as written and on winforms and Mono's
VB compiler sources without their marks; CodeConverter's two sweeps lack two
files with Japanese names that the guest's `tar` did not extract, and macOS
without those two files gives Windows' lines exactly, the reference's totals
too. On one repository of each language landed before (29 ids in 28 sweeps)
the counts are macOS's but for R's lintr, which differs as it did on the
previous stack (texts with a character Windows' C library takes for a space).
Speed there, the default route against the reference (medians of three passes,
arms in turn, twice): CodeConverter 347 → 215 ms, winforms 178 → 80.9 ms,
Mono's VB compiler without its marks 1,098 → 635 ms (1.62 to 2.20 times). The
full suite: 1,034 files passed and 5 skipped, 14,489 tests passed, 0 failed.

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,402 tests passed; the error-tree and function-pointer test files 887 tests
passed. `kernel-parity.mjs --damage 1 --scramble 4` with one seed gives
macOS's counts line for line on the five VB.NET sweeps and on one repository
of each language landed before (29 ids in 28 sweeps); 49 sweeps in all (12
more repositories of the languages landed before), 0 differences in VB.NET and
in the languages landed before, and the reference's own totals are macOS's in
every sweep macOS ran. The full suite: 1,037 files passed and 2 skipped,
14,578 tests passed, 0 failed. Speed was not measured on Linux.

## Terraform (policy `Ascii`)

The Terraform grammar (the terraform dialect of tree-sitter-hcl, vendored) has
a scanner that asks the platform about characters (`iswspace`, `iswalnum`), so
its UTF-16 tree is the reference's only for an all-ASCII text: `terraform` is
on `Ascii`, as R and Lua are. A Terraform file (`.tf`, `.tfvars`, `.tofu`;
`.hcl` is not read) with a parse error and a character outside ASCII still
defers, with the ordinary `defer:` message; every other file is read natively.
Every symbol and reference comes from the `visitNode` hook of
`languages/terraform.ts`: every type list of the extractor is empty and
`tree-sitter.ts` names Terraform nowhere, so the only shared paths a Terraform
node reaches are `extract`'s parse warning, `dispatchNode`'s recursion over
named children (no branch of its ladder names an HCL node kind, an `ERROR`
included) and `createNode`. The work was the walker (`terraform.rs`) read
against those, function by function, and a search of the trees for each place
where the hook reads an absent or EMPTY child, and for each place where the
walker reads the tree another way than the reference: it takes a node's
parent from its walk and a node's next named siblings from its parent's list
of children, where the reference asks tree-sitter (`node.parent`,
`nextNamedSibling`), because tree-sitter answers both with a descent from the
root on every call.

**Zero-width nodes.** tree-sitter's sibling search (`ts_node__next_sibling`)
passes over every child that ends at or before the node's own end: a
zero-width sibling right after a node (a MISSING token recovery inserted) is
skipped, and a hidden child whose named children are all such ends the
search. Between two nodes that each have a width the answer is the parent's
next named child, as the walker's list says. The walker now takes the list's
next entry only while the node and that entry both have a width, and from the
first zero-width one on asks tree-sitter itself; the `.tfvars` branch asks
tree-sitter for the parent of a zero-width attribute. Measured on the
reference's own trees (wasm), over 160,192 texts built for it (152,705 with an
error): for every named node, its `nextNamedSibling` and its parent's next
named child differ in tens of thousands of places, every time with one of the
two zero-width, never between two nodes with a width; `node.parent` and the
node the walk came from never differ. In 100,000 of those texts, written to
put short runs of tokens where the hook reads chains, no reference chain and
no provider selection comes out differently from the two readings, and no
attribute is zero-width: the change is for exactness, not a difference a text
was seen to reach.

| Shape (in a tree with an error) | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse (`= = =`, a broken block of an unknown type) | warns `parse produced no symbols (tree has errors)`; every node but the file is a symbol | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| a provider selection whose head is a zero-width MISSING identifier (`provider = .:`, `provider = ()`, `providers = { aws = () }`) | `providerSelectionFromExpr` returns the head's text, `''`, and `if (sel)` makes no reference | `emitProviderSelectionRef`, `emitModuleProvidersRefs` | a reference named `provider.` | the empty string is no selection |
| a zero-width node beside a reference chain or a provider selection's chain | `nextNamedSibling`, which passes over a zero-width node at the node's end | `emitRefFromVariableExpr`, `providerSelectionFromExpr` | the parent's next named child | tree-sitter's own search from the first zero-width node on (no text reached a different result) |
| a zero-width attribute in a `.tfvars` file | `node.parent`, `node.parent.parent` | the hook | the walk's parent and grandparent | tree-sitter's `parent` for a zero-width attribute (no text reached it) |
| a block whose first named child is no identifier, or whose type is the empty string | `readBlockHeader` returns null or the type `''`; the hook declines and the block is walked | the hook | the same | none |
| a label that is an empty string, a template without a literal, an interpolation or a directive only | `stringLitValue` is `''` or the first literal's text; `describeBlock`'s `!first` / `!second` decline `''` | `readBlockHeader`, `describeBlock` | the same | none |
| an `ERROR` among a block's labels | ends the label run (`else break`) | `readBlockHeader` | the same | none |
| a block without its `{` or its `}`, a body that is an `ERROR` only, an `ERROR` in a body, an object or a tuple | `getBlockBody` is the first `body` child or none; the loops read named children by kind and pass over the rest; the breadth-first walks descend into an `ERROR` like any node | the hook's readers | the same | none |
| an attribute whose name is a zero-width MISSING identifier | a local named `''` makes no node (`createNode`); a module input is `module.M:var.`; a `.tfvars` attribute is `var.` | `emitLocals`, `emitModuleWiring`, the hook | the same | none |
| a reference whose head or attribute is a zero-width MISSING identifier (`.foo.bar`, `aws_x.y.`, `var.`) | the head `''` reads as a resource type (`.foo`); an attribute `''` is pushed and `attrs[0] ?` declines it | `emitRefFromVariableExpr`, `qualifyReference` | the same | none |
| an alias or a module source that is no string literal, a broken string, a call | the first `string_lit` anywhere under the expression, breadth-first; `''` is no alias and no local path | `readStringAttr`, `findStringLit`, `emitModuleWiring` | the same | none |
| a template, a directive or a heredoc that never closes, a heredoc identifier the scanner cannot save | the rest of the file is read as the tree holds it | every reader | the same | none |
| a Terraform text with an error and a character outside ASCII | — | — | defers (`Ascii`) | none |

Searched for and not reached (the 160,192 texts above and the hand-built ones):
a PHANTOM tree (`hasError` with no `ERROR` and no MISSING node; none
found); a zero-width attribute; a reference chain or a provider selection that
the parent's list and `nextNamedSibling` read differently. The walker is
tree-sitter's own reading at each of them.

Read against the reference with no change needed: `readBlockHeader` (the type
by kind, the labels by kind, `stringLitValue`'s first `template_literal`);
`getBlockBody`; `describeBlock` and the provider alias (`if (alias)`,
`readStringAttr`'s first attribute of the name, an alias of `''` none);
`emitLocals`; `emitReferencesInBody` (the skipped top attributes: a name that
is `''` is never skipped, and the empty set of a variable, output or provider
skips nothing) and `collectReferences`; `emitRefFromVariableExpr` and
`qualifyReference` (`BUILTIN_HEADS` and `BUILTIN_KEYWORDS` by key; every
`attrs[i] ?` on the empty string); `emitModuleWiring` (`MODULE_META_ARGS` by
key, `''` no meta-argument); `findStringLit`; the `.tfvars` branch (case
sensitive on the path, consumed with or without an identifier); `createNode`
and the qualified name (the hook's own). `terraform.ts` keeps no state between
files or calls: its three module-level sets are read by key, never iterated;
it has no `preParse`, no function-value spec, no docstring hook, and is in
none of the value-reference, type-annotation and static-member lists, so the
value-reference flush and its look at a scope's next sibling are not
Terraform's. No pattern, `trim()` or `split` of the reference reads a
Terraform text: only `endsWith('.tfvars')` on the path, `startsWith('./')` on
a module source and `includes(':')` on a reference name.

Shapes left deferring: a Terraform file with a parse error and a character
outside ASCII (policy).

Reference bugs met and kept: none new. (The ones the port already preserves
are listed at the top of `terraform.rs` and in the Terraform port checklist.)
Two faults of the grammar are the same in both engines and stay: a heredoc
whose identifier is longer than 127 characters is lost (its file has an error
and is now read natively, as the reference reads it), and an identifier with a
letter outside ASCII is an error.

### Results for Terraform

All measured on the walker of this change (macOS, Apple silicon).

**Where the errors are.** Real Terraform almost never has one (on the
reference's tree): terraform-aws-vpc (77 files), terraform-aws-eks (87),
terraform-google-kubernetes-engine (541), cloudposse's
terraform-aws-components (1,809), tree-sitter-hcl's 1,749 examples of real
code, trivy (45), terraform-docs (27), tfupdate (3) and three cookiecutter
templates of Terraform modules (22 files, their moustaches inside strings)
have none; hashicorp/terraform 4 of 1,814 and opentofu 3 of 1,493 (their
deliberately invalid test inputs), terraform-ls 14 of 520 (a language
server's test inputs), terraform-config-inspect 1 of 22 and infracost 6 of
682 (test inputs). The files with many errors are test inputs written to be
wrong: HCL's specification tests and fuzzing inputs read as `.tf`, 39 of 53,
and the parser fixtures of HCL 1, 27 of 83 (tree-sitter-hcl's own test
corpus, split into its 102 examples, has none). Of those 94 files 92 are all
ASCII and now read natively; 2 still defer by policy (HCL's specification
tests), and neither begins with a byte order mark.

**Parity, real code** (`kernel-parity.mjs --lang terraform`, then the
emission-order check over the same files): the seventeen folders above, 9,133
files, 92 read from a tree with an error, 2 deferred (a parse error and a
character outside ASCII); 0 differences and 0 kernel failures, in sets and in
emission order. (hashicorp/terraform's and opentofu's folders, the language's
own implementations, were compared file by file only, never indexed whole.)

**Parity, damaged and scrambled code** (the same folders): `--damage 3` with
seeds 101 and 202, 54,798 damaged texts (73,064 compares with the files as
written), 19,549 read from a tree with an error, 4,015 deferred by policy; 51
texts differ, every one outside ASCII with a CLEAN native tree that differs
on the base build too (a wide space, U+0085 and the like in a name: the
scanner class, not a tree with an error). Each seed also has one copy that
equals the copy before it, of a text that defers: the route point's one-slot
memo answers the repeat with a null, counted with the deferrals. `--scramble
7` with seeds 303 and 404, 146,128 scrambled texts, 66,407 read from a tree
with an error, 58,996 deferred by policy; 0 differences, 0 kernel failures, 0
timeouts. Random-token and hand-built texts (`lang-adversarial`, two seeds;
the shapes above, the provider and module readers, broken templates and
heredocs, the 1,427 texts the row searches found, the characters JavaScript
and Rust disagree on, CRLF, a lone CR, NUL): 137,504 texts, 137,245 with an
error tree, 62,321 deferred by policy; every tree read through the policy
equal to the wasm tree; 0 differences but one text of the scanner class
(U+0085 inside a label, a clean tree, the same on the base), 0 failures, 0
deferrals outside the policy. The same texts of one seed on the previous
build's walker with the policy forced to `Ascii`: 35,038 differences in the
parse warning and 80 in the references (`provider.`, the empty selection).
The crash check (the walker fed cut and damaged hashicorp/terraform,
opentofu, cloudposse and HCL files, and Python, Ruby and Nix files as
Terraform, through `extractFile`): 12,888 cases, 0 crashes, 0 errors that
were neither `defer:` nor `timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build,
both parsers, on one repository per kernel language, four CFML repositories
and the test fixtures: 31 of 31 graphs identical each way; thirteen Terraform
folders (terraform-aws-eks, terraform-google-kubernetes-engine,
terraform-aws-components, terraform-ls, tree-sitter-hcl's examples and corpus,
HCL's specification tests, HCL 1's fixtures, infracost,
terraform-config-inspect, trivy, terraform-docs, the cookiecutter templates),
both parsers: 13 of 13 identical. The every-language sweep over one
repository per language (one damaged copy of each file, seed 3): the same
counts, deferrals and differences per language as the previous build, but for
Terraform's own row (terraform-aws-vpc, 153 texts: 45 deferred before; 40
read from a tree with an error and 5 deferred by policy now, 0 differences).

**Speed** (macOS, the machine otherwise idle under one lock):

- Folders with errors, whole-folder extraction on the engine's path, medians
  of seven interleaved rounds (the previous build's kernel arm, which deferred
  every file with an error / this build's kernel arm / the reference): HCL's
  specification tests 5.0 / 2.4 / 6.8 ms, HCL 1's fixtures 6.4 / 3.0 / 6.4 ms,
  terraform-ls 64.6 / 61.7 / 116.3 ms.
- Clean path, the kernel's own time over the clean files alone (minimum of
  five passes in one process, the arms rotating, medians of seven rounds;
  `terraform` now asks every text whether it is all ASCII before the parse):
  the previous build / the previous build with Terraform put on `Ascii` for
  the run / this build, terraform-aws-vpc 66.7 / 66.7 / 66.9 ms,
  terraform-aws-components 753.3 / 754.4 / 757.5 ms,
  terraform-google-kubernetes-engine 276.1 / 276.3 / 281.1 ms,
  terraform-aws-eks 72.2 / 72.2 / 72.5 ms: the policy costs 0.0 to 0.1%, this
  build 0.3 to 1.8%. The width checks are made on trees with an error only;
  the walker of this build against the previous walker built into this tree
  (a binary each, the same text): -0.9, +0.4, +2.0 and +0.6% on the four, and
  on the third, file by file (the minimum of nine passes a file, summed),
  +0.45%.
- Large files (one generated file a shape at 0.3, 1.2 and 3.9 MB; the kernel
  alone best of three, the reference and the previous build's engine path,
  which parses natively, defers and hands the file to the reference): many
  small resource blocks, three of them broken, kernel 115 / 467 / 1,517 ms,
  reference 110 / 1,197 / 8,213 ms, the previous build 164 / 1,364 / 9,753
  ms; one `locals` map that ends in an error (parsed twice in full; the error
  leaves no local), kernel 103 / 419 / 1,357 ms, reference 258 / 1,097 / 3,809
  ms, the previous build 353 / 1,327 / 4,706 ms; many `module` blocks with
  providers and inputs, three broken, kernel 90 / 361 / 1,181 ms, reference
  119 / 1,938 / 18,157 ms, the previous build 163 / 1,727 / 19,229 ms; one
  resource whose user data is one very long heredoc of interpolations, an
  error after it, kernel 110 / 445 / 1,457 ms, reference 2.2 s at 0.3 MB, the
  previous build 1.7 s at 0.3 MB. Four times the size costs four times the
  time on the kernel, broken or clean (the clean twins 52 / 217 / 695, 61 /
  253 / 831, 53 / 214 / 689 and 57 / 238 / 786 ms), so a broken file costs the
  kernel 1.6 to 2.2 times its clean twin, mostly the second parse. The
  reference grows faster on four of the shapes, and not in its parse: the wasm
  parse of the heredoc file alone is linear (74 / 298 / 979 ms) while the
  reference takes 1.9 s for the clean heredoc at 0.3 MB and 21.3 s at 1.2 MB,
  and the clean `locals` map 2.8 s and 44.8 s (its parse 74 / 293 / 943 ms):
  each `nextNamedSibling` the reference asks finds its node's parent from the
  root, across every element of the map or the template before it. The kernel
  reads those siblings from the parent's list, which is why it stays linear
  (and why the reference arm at 3.9 MB for those two shapes was not run).

**The review** (a second model, on its own build and on repositories the runs
above did not use): the whole change to the walker against
`languages/terraform.ts`: the two callers of the provider selection (`if
(sel)`), the selection reader rewritten on the sibling iterator, line for line
against `providerSelectionFromExpr`, the parse warning, and the
variable-definitions file's top-level test. The sibling iterator's rule was
checked against tree-sitter's own source (version 0.25.10,
`ts_node__next_sibling`): the search skips every child that ends at or before
the node's end, so only a zero-width node sitting there is passed over, and
between two nodes with a width the parent's next named child is the answer.
The width checks run only when the tree has an error; on a clean tree the
walker is the previous one, so a clean file cannot read differently because of
them. The review raised no finding.

The reviewer's own build and repositories the runs above did not use (checkov
1,577 files, cloud-foundation-fabric 1,233, terragrunt 1,257, tflint 131,
terraform-aws-iam 99), macOS: random-token and hand-built texts, each hand
text read as `.tf`, `.tfvars` and `.tofu` (3,065 hand texts, 2,481 of them
written from the reference's side before the change was reported and 588 after
reading it), 294,409 over two seeds, every tree read equal to the wasm tree;
`--damage 3`, two seeds, 33,455 texts, 10,031 read from a tree with an error;
`--scramble 8`, two seeds, 46,223 compares, 35,100 on a tree with an error, 0
differences. 108 of the random and hand-built texts and 9 of the damaged
copies differ, and each of the 117 was run on the previous build as well:
every one holds a character outside ASCII, has a clean native tree, and
differs there in the same way (below). Whole-project graphs against the
previous build: 31 of 31 identical (one repository per language and the five
above). Speed on clean code (medians of seven interleaved rounds; the previous
kernel build → this one): cloud-foundation-fabric 506.7 → 507.6 ms, checkov
488.8 → 486.4, terragrunt 51.0 → 51.4, terraform-aws-iam 33.0 → 33.1. Files of
0.3 / 1.2 / 3.9 MB in five shapes of the reviewer's own: clean ones equal to
the previous kernel build; broken ones linear and under the reference at every
size (very many blocks 235 / 1,147 / 3,737 ms against 273 / 1,291 / 4,292; one
`locals` block of very many attributes 58 / 217 / 700 against 121 / 493 /
1,651; very many `module` blocks 83 / 338 / 1,115 against 112 / 442 / 1,524; a
heredoc that never ends 96 / 388 / 1,291 against 109 / 6,628 / 50,951; a
variable-definitions file 169 / 687 / 2,230 against 234 / 1,006 / 3,224).

The change was then put on the stack by the reviewer: VB.NET below it on the
stack touches the same shared files, so the shared test file, the changelog,
the document and the policy table were merged keeping every change, this
change's section of the test file under the next letter (2x); the walker, its
own tests and its fixtures are the reviewed commit's byte for byte. This
change was checked as the third of five changes stacked on main in the order
they land (the Swift grammar fix, VB.NET, Terraform, the Erlang reader fix,
the closing test of the Defer policy): each layer on its own tree, and the
whole on the head of the stack. On this change's own tree, macOS: the build
and the kernel build are clean; `cargo test --release` 99 passed; the kernel
suites 32 files, 1,405 tests passed. On the head of the stack, macOS: the
regression gate (`npm run gate`) PASS (174 projects, 171 growth cases,
`expected.json` unchanged); the full suite 1,037 files passed and 2 skipped,
14,588 tests passed, 0 failed. Terraform against the reference there, full
objects in emission order: 127,136 random-token and hand-built texts (the
reviewer's 3,065 hand texts among them, each read as `.tf`, `.tfvars` and
`.tofu`), every tree equal to the wasm tree where read; 65 differ, each a text
outside ASCII with a clean native tree, and each differs on main's build in
the same way (every one was written out and run on both). `kernel-parity.mjs
--damage 1 --scramble 4` over cloud-foundation-fabric, terraform-aws-iam,
terragrunt and tflint: 16,320 texts, 11,362 compared (4,958 deferred: a text
with an error and a character outside ASCII), 6,477 on a tree with an error; 2
damaged copies differ, each with a U+2028 at the edge of a quoted name or
string in a file with no error, and each the same on main's build. The same
sweep over one repository of each language landed before (29 ids in 28
sweeps): 0 differences. Speed on macOS, whole folders on the engine's path,
the default route against the reference (medians of seven interleaved rounds,
node counts equal): terraform-aws-iam 62.8 → 32.9 ms, terragrunt 92.0 → 51.2
ms, cloud-foundation-fabric 1,002 → 504 ms, checkov 884 → 485 ms (1.80 to 1.99
times the reference's speed).

**Windows 11 (ARM64, MSVC), the head of the stack, with the host quiet:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,402 tests passed; the error-tree test file and the languages' own test files
17 files, 1,006 tests passed. Terraform against the reference in emission
order: the same four repositories with damage, 10,517 texts, 3,084 from a tree
with an error, 1 difference; 127,136 random-token and hand-built texts, 115
differences. Each of the 116 holds one no-break space (U+00A0) or one ogham
space mark (U+1680), which Windows' C library takes for a space and the wasm
parser does not: the native parser's tree is clean there, so the kernel reads
the text from it, where the reference's tree has an error or another shape,
and the text differs from the reference on main's build on Windows as on this
one (every one was written out and run on both). It is the known class in
which the two parsers disagree on a text outside ASCII, not a read of a tree
with an error. `kernel-parity.mjs --damage 1 --scramble 4` with one seed gives
macOS's counts line for line on terraform-aws-iam; the other three differ by
texts of that kind: one more damaged copy with a U+00A0 differs in terragrunt
(the same on main's build), Windows reads four texts that macOS defers, and
the two copies with a U+2028 that differ on macOS do not differ on Windows.
Speed there, the default route against the reference (medians of three passes,
arms in turn, twice): terragrunt 118 → 68.4 ms, cloud-foundation-fabric
1,187 → 611 ms (1.72 to 1.94 times). The full suite: 1,034 files passed and 5
skipped, 14,489 tests passed, 0 failed.

**Linux (Docker, arm64, `node:22-bookworm`), the head of the stack:** the
kernel builds; `cargo test --release` 99 passed; the kernel suites 31 files,
1,402 tests passed; the error-tree and function-pointer test files 887 tests
passed. `kernel-parity.mjs --damage 1 --scramble 4` with one seed gives
macOS's counts line for line on the four Terraform repositories, the two
damaged copies that differ on macOS included (each differs on main's image in
the same way), and on one repository of each language landed before (29 ids in
28 sweeps); 49 sweeps in all (12 more repositories of the languages landed
before), and the reference's own totals are macOS's in every sweep macOS ran.
The full suite: 1,037 files passed and 2 skipped, 14,578 tests passed, 0
failed. Speed was not measured on Linux.

## GDScript (policy `All`)

tree-sitter-gdscript's scanner (indentation, newlines, strings and the
bracket state) compares the lexer's characters with ASCII and asks the
platform nothing, and its identifier characters come from a table in
parser.c, so its UTF-16 tree is the reference's for every text. GDScript was
added to the kernel on `All` from the start: the walker was written against
`languages/gdscript.ts` and every path of `tree-sitter.ts` and
`tree-sitter-helpers.ts` a GDScript node reaches, each of them with the
reference's fallbacks, so no shape needed a change once the policy was set.
The grammar lets a function body hold any statement a script holds, so the
body walk's nested `function_definition` (a function of its own) and
`class_definition` (the generic `extractClass`) are reachable on clean trees
too; both are ported.

| Shape (in a tree with an error) | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)`; the script's class is a symbol, named by the file, so only a path that names it with nothing (`/`) is left without one | `extract` | the same | none |
| a declaration named by a zero-width MISSING node (`class :`, `func (`, `signal s(`, `var`) | `createNode` returns null for an empty name; a class definition without a `name` field makes nothing and walks nothing | `createNode`, the `class_definition` hook | the same | none |
| a `function_definition` or `class_definition` in a body without a name | `extractName`: the `name` field's text (empty: no node, and a body function is then walked as any node), else the first identifier-like child, else `<anonymous>` | `visitFunctionBody`, `extractFunction`, `extractClass` | the same | none |
| `extends`, `class_name`, a quoted `extends` path cut short | the literal's value only when the whole text is one (`stringValue`), else the type's text with a leading quoted run unquoted | `baseName` | the same | none |
| calls, attributes and node paths with a missing callee, receiver or argument (`super(`, `self.call_deferred(`, `$`, `Bullet.new(`) | each test of `expression` reads what is there: an empty or absent text is no name | `expression`, `receiverName`, `callableMethod` | the same | none |
| accessors, enums and initializers that never close | walked as the hook walks them; an enum member without a `left` field makes nothing | the member and enum hooks | the same | none |
| annotations before a declaration, broken (`@`, `@tool(`) | `annotation` siblings decorate the next function or body class, nearest first; the docstring steps over them | `extractDecoratorsFor`, `getPrecedingDocstring` | the same | none |
| an `ERROR` child anywhere | recursed into like any node; the hook runs on every node the declaration walk meets, `visitBodyNode` on every node of a body | `dispatchNode`, `visitFunctionBody` | the same | none |
| characters outside ASCII, U+FEFF and U+0085 beside an error | `trim()` and `\s` are JavaScript's | `addNodePathRef`, `getPrecedingDocstring`, `extractDecoratorsFor` | `js_trim`, `is_js_space` | none |

Shapes left deferring: none. No GDScript file defers for a parse error; a
file nested past the thread's stack defers as in every language (the depth
guard).

### Results for GDScript

All measured on the build of this change (macOS, Apple silicon).

**Parity, real code** (`kernel-parity.mjs --lang gdscript`): Lorien
(`17e32227`) 50 files, Pixelorama (`3bfdc273`) 249 (1 with an error tree),
godot-demo-projects (`b761b4cd`) 461 (2): every file compared, none deferred,
0 differences, 0 kernel failures.

**Parity, damaged and scrambled code** (the same 760 files): `--damage 15
--scramble 70` with seeds 101 and 202, 22,800 damaged and 106,400 scrambled
texts (130,720 compares with the files as written), 114,463 on a tree with an
error; earlier rounds with seeds 11 and 23 (the fixtures included, 20,742
compares, 13,869 on a tree with an error): 0 differences, 0 kernel failures,
0 timeouts. Hand-built shapes (the table above): 0 differences. The crash
check (the walker and the Godot resource reader fed cut and damaged GDScript,
scene and resource files and TypeScript files, through `extractFile` and
`extractDocument`): 17,480 cases, 0 crashes, 0 errors that were neither
`defer:` nor `timeout:` (7 depth-guard deferrals, all on copies of one Godot
theme resource read as GDScript, and 3 `negative-column` documents).

**Graphs:** full-init dumps (`scripts/dump-graph.mjs`) with the kernel and
with `CODEGRAPH_KERNEL=0` byte-identical on all three projects.

## The recipe: moving one more language off `Defer`

No language id is on `Defer` today; this is the path of a language added to
the kernel later, which starts there.

1. **Read the reference with one question**: what does each step do when a
   child, a field or a text it expects is absent, empty, an `ERROR` node or a
   zero-width MISSING node? Read the language's `languages/<lang>.ts` and every
   branch of `tree-sitter.ts` the language reaches, then grep for
   `hasError`, `'ERROR'` and `isMissing`. Today they are: the generic
   `parse_error` warning in `extract` (every language); `cppBraceScopes` and
   `walkDeclaredTypes` (cpp, decided on `rootNode.hasError`); the `ERROR` child
   holding a C++ `operator_name` in `extractCall`; Pascal's
   `pascalSwallowedTypeName`, `pascalImplementationRange`, `walkPascalRoutine`,
   `isPascalHeaderName`, `pascalScopeAt`; Kotlin's fun-interface and `ERROR`
   handling in `languages/kotlin.ts`; Objective-C's broken `@implementation`
   path (`languages/objc.ts`, `.mm` only); the CFML extractor's unclosed script
   blocks (`cfml-extractor.ts`). Each is a path the port skipped because a
   deferring file never reached it.
2. **Read the walker for panics**: every `unwrap`, `expect`, index, slice and
   length arithmetic that a clean tree guaranteed. The panic guard turns a panic
   into a fallback, but a panic is still a lost file and a finding.
3. **Flip the line** in `tree::policy_for` (`All` if the grammar's scanner asks
   the platform nothing, else `Ascii`), rebuild (`bash scripts/build-kernel.sh`).
4. **Find the shapes**: `node scripts/kernel-parity.mjs <repo> --lang <lang>`
   over real repositories with many broken files, then
   `--damage 3 --seed <S>` over the same with two seeds (20,000 damaged texts
   or more), then `--scramble 20 --seed <S>` with two seeds (100,000 texts or
   more). Damaged copies keep most of a real file's shape and do not reach
   every tree with an error: in Python, an initializer that is a zero-width
   MISSING node was reached by random-token texts and by none of 60,000
   damaged copies. Scrambled texts are made from the file's own tokens, so
   they need no list per language. Every diff is fixed by porting what the reference does; a shape
   that cannot be brought to parity defers with its own `defer:` message, is
   counted, and is reported.
5. **Pin it**: hand-written fixtures under `__tests__/fixtures/kernel-parity/`,
   one shape each, LF and CRLF and one outside ASCII, in a parity test that
   asserts the kernel does not defer them; the language's row in the
   documents.
6. **Gates**: emission order (`kernel-parity.mjs` reports `order-mismatch`)
   on the real repositories; a crash check that feeds the language's walker,
   through `extractFile` in a child process, cut and damaged files of its own
   language and of another, and counts crashes and errors that are neither
   `defer:` nor `timeout:`; the clean path's speed unchanged and the error repository's speed against the
   reference; `compare-graphs` identical to the previous build on every gate
   repository with both parsers; the regression gate; the full suite.

Traps met on the way: the parser reset above; `debugTree` positions must be
compared in UTF-16 columns on both sides; a damage sweep's deferral guard
counts the damaged copies; a fixture with one unclosed bracket near the top
turns the rest of the file into one `ERROR` and tests little (keep errors
local, unclosed brackets last). And three that the first review found: an
empty text is falsy in the reference (`!text`, `text ? … : …`, `||`), so a
port that asks only whether a NODE exists differs on a zero-width MISSING node;
a reference pattern or character class can admit what no clean tree holds
(`$`, JavaScript's `\s` and `trim()`, ASCII `\w`), and a port narrowed to what
clean trees hold differs on trees with errors; and damaged copies of real
files do not reach every shape, which is what `--scramble` is for. Two that the
Java review found: a reference result that depends on the runtime's Unicode
tables (`toUpperCase`, `toLowerCase`, `\p{…}`, `normalize`, `localeCompare`)
is defined by the SHIPPED runtime, the Node that `scripts/build-bundle.sh`
bundles, not by the Node of the day, and no test may pin a character whose
answer differs between the two; and a JavaScript `Set` or `Map` iterates in
insertion order, so a port that keeps one in a `HashSet` or `HashMap` and then
iterates it hands out a per-process hash order.

## What was run where

macOS (Apple silicon): everything above.

Windows 11 (ARM64, MSVC), the same commit: the kernel builds; `cargo test
--release` 91 passed, the panic guard under MSVC's unwinding and the tree
module among them; the kernel suites and the two new test files pass, the
child-process panic test (which must exit 0 with an empty stderr) included.
The native UTF-16 tree against the wasm tree, read through the wrapper, one
repository per language with three damages per file: 18,184 texts, 11,366 with
an error, 14 differ, none of them ASCII and none in a grammar on `All` (the
grammars that ask the platform about characters, where Windows answers
differently from the wasm runtime). Python against the reference in emission
order: six repositories with damage, 3,762 texts, 1,466 from a tree with an
error, and 20,845 hand-built and random-token texts, 0 differences.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed over the same six
repositories gives the counts macOS gives, line for line. The full suite:
1,027 files passed and 5 skipped, 13,338 tests passed, 0 failed.

Linux (Docker, arm64, `node:22-bookworm`): run from the C and C++ change on,
for every language's change; that first run covered the Python and Java changes
too (the panic guard under Linux's unwinding, the UTF-16 path, the sweeps'
counts, the full suite: "Results for C and C++"). Linux on x86-64 is not
covered: the containers here are arm64.
