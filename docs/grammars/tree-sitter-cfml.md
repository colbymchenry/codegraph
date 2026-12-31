# tree-sitter-cfml.wasm, tree-sitter-cfscript.wasm and tree-sitter-cfquery.wasm — provenance & rebuild

The three CFML grammars come from
[cfmleditor/tree-sitter-cfml](https://github.com/cfmleditor/tree-sitter-cfml) at tag `v0.26.46`
(commit `0e5d3c34a9219d5a4cad466f83aa3ca3cc3f0a70`). All three wasm files in
`src/extraction/wasm/` are built from that tag's sources: `tree-sitter-cfml.wasm` (the tag
grammar) and `tree-sitter-cfscript.wasm` unchanged, `tree-sitter-cfquery.wasm` with the patch in
`tree-sitter-cfml.patch` applied to its scanner. No `parser.c` was regenerated: each is as
upstream generated it. (Up to v0.26.29 the tag grammar was upstream's prebuilt
`docs/tree-sitter-cfml.wasm`; it is now built here like the other two, and its tables equal the
prebuilt file's.)

## What the patch does

**The query grammar never gets a token it does not have** (`cfquery/src/scanner.c`).
`common/scanner.h` is one scanner for the tag grammar and the query grammar. The query grammar
has the first 23 of the scanner's 57 tokens (through `CF_OUTPUT_START_TAG_NAME`; the scanner is
called with a count of `CF_ELSE_TAG_NAME + 1` = 21 for the tokens it may look up as valid, and
the grammar's two more are `CF_RETURN_START_TAG_NAME` and `CF_OUTPUT_START_TAG_NAME`), but the
scanner also returns the tag grammar's own tokens in the query dialect: `<cfscript`, `<cfquery`,
`<cffunction`, `<cfsavecontent`, `<cfxml`, `<cfcomponent`, `</cfcomponent` and `</#x#>` all do.
The parser then indexes its external symbol map past the end: in wasm that read returns whatever
lies there (an empty ERROR node in the tree); natively it is undefined behaviour, and on Windows
the runtime's assertion `symbol < self->token_count` ended the process. An unclosed `<cfquery>`
above another one puts the second one's tag into the first one's body. The query grammar's scan
function returns `false` for such a token. The runtime restores the scanner's state from the last
external token before every call (`ts_parser__lex` in tree-sitter 0.25.10's `lib/src/parser.c`,
which deserializes before each scan and serializes only after a scan that found a token), so
what the refused scan pushed onto the tag stacks is dropped with it. The tag grammar's scan
function is unchanged.

Not fixed upstream as of v0.26.46 (cfmleditor/tree-sitter-cfml#187): `cfquery/src/scanner.c` is
byte-identical to v0.26.29's, the token enum of `common/scanner.h` is unchanged, and the same
nine tags still reach the query grammar (an unpatched v0.26.46 query grammar gives another tree
than the patched one for eight of them, in wasm and natively). The hunk applies to v0.26.46 as it
did to v0.26.29.

The cfscript scanner has no such fault: its 16 token names are the grammar's 16 external tokens
in the same order, it sets no other symbol, and it reads `valid_symbols` only at those names.

## The other hunk, gone

Up to v0.26.29 the patch had a second hunk, in `cfscript/src/scanner.c`: after `queryExecute(`
and an opening quote, `scan_query_text` read to the next `"` with no test for the end of the
input, so `x = queryExecute( 'SELECT 1' );` hung a file in which nothing after it held a double
quote (Lucee's `test/tickets/LDEV5143.cfc`). Upstream fixed it in
[`c8f66787`](https://github.com/cfmleditor/tree-sitter-cfml/commit/c8f667875b412950178040dc40ccdddb5fe5a392)
(v0.26.31) and rewrote the query text in
[`906089b3`](https://github.com/cfmleditor/tree-sitter-cfml/commit/906089b3e8a4dc929c5fe06035259886201f0eea)
(v0.26.38): two tokens, one per quote, each ending at the end of the input, with a doubled quote
as an escape and a `#…#` span skipped. The hunk no longer applies and is dropped. What changed
in the trees:

- Every `queryExecute( … )` with a literal query is now a `query_expression`, whatever the case
  of the name and the quote: the query text is one opaque token, and neither the builtin call
  nor a call inside a `#…#` of the SQL yields a reference. On v0.26.29 only the lowercase
  `queryExecute( "…" )` was one (the old scanner matched the name case-sensitively and finished
  only a double-quoted query); a single-quoted query and any other spelling, such as cfwheels'
  `QueryExecute( "…" )`, were plain calls, and the calls in their `#…#` were read. **A known
  loss:** in eleven repositories, six such calls: cfwheels `$q(…)` four times
  (`OrderReservedWordSpec.cfc`) and `rec.key()` once (`sqliteDateColumnSpec.cfc`), coldbox
  `getTable()` once (`DBAppender.cfc`). Reading the SQL with the cfquery grammar on both
  engines would bring them back, as a change of its own.
- Every shape the old hunk covered returns: the 252 inputs of the scanner fix's review (21
  `queryExecute` call shapes, each as a `.cfs`, as the last method of a bare-script component and
  as a `<cfscript>` body, with and without code after it) and `LDEV5143.cfc`.
- A terminated double-quoted query string holding a NUL (`queryExecute( "SELECT<NUL> 1" )`)
  parsed clean with the old hunk (it tested `eof()`, not the character); v0.26.46 ends the query
  text at the NUL (it tests `lookahead == 0`), so that tree now has an error. Any other CFML
  string holding a NUL, single-quoted queries included, was an error tree already. It changes
  no graph: the query text is opaque either way, and the native kernel defers a tree with an
  error to the wasm extractor.

## An unterminated string in a `<cfscript>` block of a tag file

Since v0.26.38 the tag grammar reads the strings of a `<cfscript>` body, so a `</cfscript>`
inside a string no longer ends the block (upstream's #56). An unterminated string, though,
never ends for it, and what it builds depends on the quotes in the rest of the file: either the
block and everything after it to the end of the file become one ERROR of the tag tree, or one
more quote of the same kind later on (an apostrophe in prose or in a CFML comment, another
unterminated string) ends the string and a later block's `</cfscript>` closes the first block,
one `cf_script_tag` holding the markup between them and no error anywhere. The CFML extractor
(`cfml-extractor.ts`) applies one rule to both: a body that holds a textual `</cfscript` before
its end ran over a close tag, and keeps the tag grammar's reading only when the cfscript
grammar's tree of the whole body has no error (#56's case); otherwise it ends at its first
textual `</cfscript>`, as on v0.26.29. That body is blanked (every character but a line
terminator made a space, so no position moves), the tag grammar parses again, the walk starts
over on the new tree, and the original body goes to the cfscript grammar, which reports the
block's error (`partial_parse`). At most sixteen re-parses a file; past them a block under an
ERROR is only warned about and a closed one keeps the tag grammar's reading. A block with no
`</cfscript>` after it is warned about and left as it is. A block whose body holds no
`</cfscript` costs one search of its own text; a file with neither shape is parsed and walked
once.

One shape cannot be told from #56's and keeps the tag grammar's reading: two unterminated
strings of the same quote in two blocks, when the text from the first quote to the second is
one valid string for the cfscript grammar (`x = "` in both blocks). That is one terminated
string holding the markup between the blocks, which is how ColdFusion itself reads such a file;
v0.26.29 ended each block at its own `</cfscript>` and warned about both. With one unterminated
string in a file the result is v0.26.29's: 3,000 generated tag files (markup calls, prose and
CFML comments with apostrophes and quotes, valid script blocks, functions of a component, and
one script block with an unterminated string of either quote) give the same nodes, references
and warnings on both versions.

## Rebuild

No `tree-sitter generate`: the patch touches only a scanner. Toolchain: tree-sitter-cli 0.25.10
and emsdk 4.0.4 (what the CLI's Docker fallback pins), on macOS (Apple silicon).

```bash
git clone https://github.com/cfmleditor/tree-sitter-cfml
cd tree-sitter-cfml
git -c core.autocrlf=false checkout v0.26.46
git -c core.autocrlf=false apply path/to/tree-sitter-cfml.patch
# with emsdk 4.0.4 active (emsdk_env), from the repository root:
npx --package tree-sitter-cli@0.25.10 tree-sitter build --wasm -o tree-sitter-cfml.wasm cfml
npx --package tree-sitter-cli@0.25.10 tree-sitter build --wasm -o tree-sitter-cfscript.wasm cfscript
npx --package tree-sitter-cli@0.25.10 tree-sitter build --wasm -o tree-sitter-cfquery.wasm cfquery
```

Two builds give the same bytes. Every table of each file equals that of upstream's prebuilt
`docs/tree-sitter-*.wasm` at the tag (read through web-tree-sitter: ABI 15, the state count,
every node kind with its named and visible flags, every field, and every next-state entry and
lookahead set of every state): cfscript 4,710 states, cfquery 3,403, cfml 4,507. The bytes differ
from upstream's, which are built elsewhere.

**A build is reproducible per platform, not across platforms.** The compiler embeds the path of
an included file, and `cfml` and `cfquery` include `common/scanner.h` through
`../../common/scanner.h`: built on macOS or Linux the string is `./../../common/scanner.h`, on
Windows `.\../../common/scanner.h`, one byte apart. (`cfscript` includes nothing outside its own
folder.) The files here were built on macOS; prove a rebuild elsewhere by tables and trees, not
by hash.

| File | sha256 |
|---|---|
| `cfml/src/parser.c` | `144307659e8f88f89dc2ee4f54ebea2c3100fc4048244d80875af2b8d9ba79ad` |
| `cfml/src/scanner.c` | `d908e93380b7c692fd7e7b972961e582f238cc717330f001c3d4d9b40979853e` |
| `cfml/src/tag.c` | `5345dc1e148991d94932228c9aca6d6fa68c6ff9b816a102380440b1aeffc2f6` |
| `cfscript/src/parser.c` | `edcbffa53d87ab4a885406a40de00e2a66aa65b1720711142027ea34beea7c8a` |
| `cfscript/src/scanner.c` | `4a550bdc7cedf2f4f487314f83f52cacec4b1017a50492ebe87cb850c4543f0b` |
| `cfquery/src/parser.c` | `f3f323d93763df6f361bf9c9ba9f9bb16dbe3cf2b36a893b66d1a5bf03cf3aa9` |
| `cfquery/src/scanner.c`, patched | `95a1baf363785e205e9b3198bbbdba56b3bac766ae08aa2856b7e964b6cb9280` |
| `cfquery/src/scanner.c`, upstream's | `db5f134af3292597d2e4ce3ecfd92c754dcab0358766092bf4e1a7a341467955` |
| `common/scanner.h` | `03d59ea0b8891effe7b29d9f9c913338a21ae377687da437dd00e3b18f91bbc7` |
| `common/tag.h` | `2a68876866d9e73ddbc0d921572e1f23e1784ea3c002f72d1c56f0fc5e5a2753` |
| `tree-sitter-cfml.wasm` (macOS) | `1ee39e44b80fa32ab07b3744f97fa89ca7d039b1968ed1a4710caaa8c19f1f74` |
| `tree-sitter-cfscript.wasm` (macOS) | `5dc7d387ef612ca0f80f0a31929865635694eef0900c19280fa6be19feeb3b9a` |
| `tree-sitter-cfquery.wasm` (macOS) | `c8dc77ab808f0a188944dc4f8159f7ed12f9c376ad38d2462874ab6445094871` |

The source hashes are of the files with LF line endings, as upstream's git objects have them. On
Windows a checkout or a `git apply` with `core.autocrlf` on writes CRLF and the hashes differ
(the built wasm does not): use `git -c core.autocrlf=false` to reproduce them.

A native build of these grammars must compile the same scanner bytes.

## Native build (codegraph-kernel)

The native kernel compiles the cfscript and cfquery grammars from
`codegraph-kernel/grammars/cfml/` (`build.rs`), laid out as upstream lays them out
(`cfscript/src/`, `cfquery/src/`, `common/`), so `cfquery/src/scanner.c`'s
`#include "../../common/scanner.h"` resolves as it does upstream. Every vendored grammar file is
byte-identical (LF, as git stores it) to the one above: both `parser.c` files, the cfscript
scanner as upstream has it and the cfquery scanner as the patch leaves it, `common/scanner.h`
and `common/tag.h`, and the three `tree_sitter/` headers of each grammar (`alloc.h` `b29c1c9f…`,
`array.h` `20e6ba85…`, `parser.h` `180b893c…`), with the tag's `LICENSE` (`7e17ba5e…`). Each
grammar's own `src/tag.h` is not vendored: no compiled file includes it (the scanners include
`common/tag.h`), and it is unchanged since v0.26.29. The crate `tree-sitter-cfml` is not used: a
crate's sources cannot be patched.

**The tag grammar, natively (since the kernel reads a CFML file whole as a document).** Its
`cfml/src/parser.c` and `cfml/src/scanner.c` are vendored from v0.26.46 unpatched (the patch
touches only `cfquery/src/scanner.c`), byte-identical to the hashes below, with its three
`tree_sitter/` headers (the same bytes as the other two grammars'). `cfml/src/tag.c` is not
vendored: it is one `#include` of `common/tag.h`, and upstream's own Rust binding compiles only
`parser.c` and `scanner.c`. The scanner is compiled through `cg_cfml_scanner.c`, which includes
`cg_wctype.h` first, as for the other two: the tag scanner calls no wide-character function
itself, and `common/scanner.h`, which it includes, calls the seven the header defines. The
grammar is the kernel's language `cfml` for `debugTree` and `grammarInfo` (the grammar parity
test compares its tables with the wasm's) and is not a language the kernel extracts: the
document reader walks its tree. The reader parses the tag text as UTF-16, as the wasm parses
it: parsed as UTF-8 natively, trees with an error or with characters outside ASCII differ from
the wasm's (error costs count bytes). Over every CFML file of sixteen projects and damaged and
scrambled copies of each, the native UTF-16 tree equals the wasm tree, node for node
(docs/design/kernel-documents.md, "CFML results").

One thing differs natively, and it is not in those files: **the scanners' wide-character
functions.** Since v0.26.32 both scanners answer ASCII inline and call `iswspace`, `iswalpha`,
`iswalnum`, `towlower` and `towupper` for a code point above 127 only (`iswdigit` and
`iswxdigit` are no longer called). Those come from the runtime that loads the grammar. For the
wasm that is web-tree-sitter's `tree-sitter.wasm` (emscripten, so musl). MSVC's C library
answers differently for most of the code space: over every code point it counts 442 spaces
where musl counts 21 (U+00A0, U+1680, U+2007, U+202F among them), 811,189 letters where musl
counts 132,549, and its `wint_t` is 16 bits, so U+10020 is a space and U+10043 uppercases to
`C`; `towlower` and `towupper` differ for about 1.05 million code points. glibc and macOS have
tables of their own. These characters reach the scanners between tokens, in tag names and in
keywords, and a native parser then reads text the wasm one reads differently: of 1,519 probes
(31 characters in 49 places a scanner looks at a character), 111 trees came out different with
MSVC's functions on v0.26.29, and in 49 of them the native tree was clean, so the kernel would
have extracted it where the reference reads another tree.

`cg_wctype.h` answers as the runtime does, from tables taken from it: every code point from 0 to
0x10FFFF passed through the runtime's own `_iswspace`, `_iswalpha`, `_iswalnum`, `_iswxdigit`,
`_iswdigit`, `_towlower` and `_towupper` (web-tree-sitter 0.25.10; reach them with a copy of
`tree-sitter.cjs` that hands out its module, as for COBOL); 21 spaces, 132,549 letters in 710
ranges, 1,364 lowercase and 1,382 uppercase mappings; the runtime's `iswalnum` is `iswalpha` or
an ASCII digit and its `iswdigit` and `iswxdigit` are ASCII only, which the generator checks. A
probe compiled against the header answers as the runtime for every code point and for -1. The
scanners are compiled through `cg_cfscript_scanner.c` and `cg_cfquery_scanner.c`, which include
the header (it includes every standard header the grammar sources use — `assert.h`,
`stdbool.h`, `stdint.h`, `stdio.h`, `stdlib.h`, `string.h`, `wctype.h` — then points the seven
names at its functions as macros; none is taken as a function pointer) and then the scanner, so
the scanner files stay byte-identical to the ones above. Since v0.26.32 the scanners call these
through helpers that first cast the code point to `wint_t` (`iswspace((wint_t)c)`, in
`common/scanner.h` and `cfscript/src/scanner.c`). MSVC's `wint_t` is `unsigned short`, so on
Windows the cast cut U+10020 to U+0020 before the macros saw it: the first MSVC build of
v0.26.46 read U+10020 as a space, a clean native tree where the wasm's has an error, and the
two arms disagreed. The header therefore also makes `wint_t` name `uint32_t` for the scanner
sources read after it (musl's, glibc's and macOS's are 32 bits; every header the sources include
is read before that line, and nothing after it declares with `wint_t`, the scanners only cast),
and refuses to compile if it is ever narrower. No other narrow type carries a code point: the
helpers take and return `int32_t`; the `char` buffers a tag name or a keyword is copied into
hold the same byte on every compiler and are only compared with `memcmp` / `strcmp`; the
`uint16_t`s are depths and counts. On macOS the change compiles both scanners to byte-identical
objects. With it, on v0.26.29, the 1,519 probes
gave the wasm tree in every case but 14, and those 14 are error trees on both arms (a non-ASCII letter after a
number: `x = 1 é` and a newline) whose recovery differs because tree-sitter's error costs count
bytes and the wasm parses UTF-16. The kernel defers an error tree to the wasm extractor, so
those never reach the graph. On v0.26.46 the kernel suite's 182 non-ASCII cases give the reference's result on the kernel
arm, and the scanner test's eleven texts give the wasm tree natively (one error tree of the
eleven only when parsed as UTF-16, as the wasm parses it), on macOS and, with the widened
`wint_t`, built with MSVC on Windows 11 (ARM64); the 1,519 probes were not re-run. Re-take the tables when web-tree-sitter is upgraded.

Also native only: the tree-sitter runtime's assertions are live in the kernel (no `NDEBUG`),
and on Windows the kernel sets its C runtime's error mode to stderr when it loads
(`codegraph-kernel/src/crt_error_mode.c`), so a failed one prints and ends the process instead
of opening a dialog. The query grammar's fault above was one: before the patch, five of the nine
tags made a native cfquery parse of v0.26.29 fail `symbol < self->token_count` (`language.c`) on
Windows.
