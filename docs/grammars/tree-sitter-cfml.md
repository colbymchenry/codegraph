# tree-sitter-cfscript.wasm and tree-sitter-cfquery.wasm — provenance & rebuild

The three CFML grammars come from
[cfmleditor/tree-sitter-cfml](https://github.com/cfmleditor/tree-sitter-cfml) at tag `v0.26.29`
(commit `5279bde9b31d54efa68efb77a4b18ee9508518e4`). The crates.io package
`tree-sitter-cfml` 0.26.30 carries the same `cfscript/`, `cfquery/` and `common/` sources.

- `src/extraction/wasm/tree-sitter-cfml.wasm` (the tag grammar) is upstream's prebuilt
  `docs/tree-sitter-cfml.wasm` at that tag, unchanged.
- `src/extraction/wasm/tree-sitter-cfscript.wasm` and `tree-sitter-cfquery.wasm` are built from
  that tag's sources with the patch in `tree-sitter-cfml.patch` applied (two external scanners;
  `parser.c` and everything else as upstream generated it, not regenerated).

## What the patch fixes

1. **`queryExecute` with no double quote after it no longer hangs** (`cfscript/src/scanner.c`).
   After `queryExecute(` and an opening quote of either kind, `scan_query_text` reads the query
   up to the next `"`, and its loop had no test for the end of the input. At the end `advance()`
   does not move, so when no `"` followed anywhere in the text the scanner spun forever inside
   the parse, where no parse budget can stop it (the progress callback is only asked between
   tokens). That made the valid statement `x = queryExecute( 'SELECT 1' );` hang a file in which
   nothing after it holds a double quote (Lucee's `test/tickets/LDEV5143.cfc`), as well as every
   unterminated query string. The loop now ends at `eof()` and the scanner returns no token, so
   the parser reads the string as it does when a `"` does follow later: a plain call to
   `queryExecute`, the same tree as before for every input that finished before.
   - `eof()` and not `lookahead == 0`: a NUL inside a terminated query string must not end it
     (`queryExecute( "SELECT<NUL> 1" )` parses cleanly before and after).
   - No token rather than the text up to the end: an unterminated `queryExecute("` then parses
     like the same text with any other function name, and a file that ends in a NUL keeps its
     call.
2. **The query grammar never gets a token it does not have** (`cfquery/src/scanner.c`).
   `common/scanner.h` is one scanner for the tag grammar and the query grammar. The query grammar
   has the first 23 of the scanner's 57 tokens (through `CF_OUTPUT_START_TAG_NAME`), but the scanner
   also returns the tag grammar's own tokens in the query dialect: `<cfscript`, `<cfquery`,
   `<cffunction`, `<cfsavecontent`, `<cfxml`, `<cfcomponent`, `</cfcomponent` and `</#x#>` all
   do. The parser then indexes its external symbol map past the end: in wasm that read returns
   whatever lies there (the tag name came back as an unrelated `cf_var` node); natively the
   runtime asserts `symbol < self->token_count` and the process aborts. An unclosed `<cfquery>`
   above another one puts the second one's tag into the first one's body. The query grammar's
   scan function now returns `false` for such a token. The runtime restores the scanner's state
   from the last external token before every call (`ts_parser__lex` in tree-sitter 0.25.10's
   `lib/src/parser.c`, which deserializes before each scan and serializes only after a scan that
   found a token), so what the refused scan pushed onto the tag stacks is dropped with it. The tag
   grammar's scan function is unchanged and `tree-sitter-cfml.wasm` is not rebuilt.

Every other loop in `cfscript/src/scanner.c`, `common/scanner.h` and `common/tag.h` stops at the
end of the input (it tests `lookahead != 0`, a character the end of input does not match, or a
counter). Every read of `valid_symbols` in `common/scanner.h` goes through `VS()`, which is
bounded by the count each grammar passes.

## Upstream

- The hang was fixed upstream in
  [`c8f66787`](https://github.com/cfmleditor/tree-sitter-cfml/commit/c8f667875b412950178040dc40ccdddb5fe5a392)
  (released in v0.26.31) with `while (lexer->lookahead != 0 && lexer->lookahead != '"')`, which
  returns the text up to the end as a token. Taken as it is, that change turns the clean parse of
  a terminated query string holding a NUL into an error, so the patch tests `eof()` and returns
  no token instead. Upstream later rewrote the query-text tokens
  ([`906089b3`](https://github.com/cfmleditor/tree-sitter-cfml/commit/906089b3e8a4dc929c5fe06035259886201f0eea),
  v0.26.38), which needs a regenerated parser and changes trees: two tokens, one per quote, with
  end-of-input tests. The first change in this patch is temporary: it goes when the grammar moves
  to v0.26.38 or later.
- The query-dialect tokens are not gated upstream as of v0.26.46 (`9d6502f8`, 2026-12-01): its
  `scan_start_tag_name` still names the token after the tag whatever the dialect, and the same
  nine tags still reach the query grammar. The second change stays until upstream has its own.

## Rebuild

No `tree-sitter generate`: the patch touches only the scanners, and `src/parser.c` stays as
upstream generated it. Toolchain: tree-sitter-cli 0.25.10 and emsdk 4.0.4 (what the CLI's Docker
fallback pins), on Windows.

```bash
git clone https://github.com/cfmleditor/tree-sitter-cfml
cd tree-sitter-cfml
git checkout v0.26.29
git apply path/to/tree-sitter-cfml.patch
# with emsdk 4.0.4 active (emsdk_env), from the repository root:
npx --package tree-sitter-cli@0.25.10 tree-sitter build --wasm -o tree-sitter-cfscript.wasm cfscript
npx --package tree-sitter-cli@0.25.10 tree-sitter build --wasm -o tree-sitter-cfquery.wasm cfquery
```

The build is reproducible with that toolchain (two builds give the same bytes) but not
byte-identical to upstream's prebuilt files, even without the patch. Every table of the rebuilt
parsers equals the shipped ones: 5,167 states, 320 node kinds and 35 fields (cfscript), 4,363
states, 376 node kinds and 33 fields (cfquery), with every next-state row and lookahead set equal.

| File | sha256 |
|---|---|
| `cfscript/src/scanner.c`, patched | `8f5fa904fa2b25ec5182eeb184d89ae37aae9a330a7d5b13081310db7d5a5f51` |
| `cfquery/src/scanner.c`, patched | `95a1baf363785e205e9b3198bbbdba56b3bac766ae08aa2856b7e964b6cb9280` |
| `common/scanner.h` (unchanged) | `cf6ed3b2b1f6adce2710f32ca23548a2e04f1b8adf4c3fa6ec7441828b87d69b` |
| `cfscript/src/parser.c` (unchanged) | `5b1b2548cdfe4990b56863c5c829797e3b2a5d73e0f0b198d42ef4666d4a1c99` |
| `cfquery/src/parser.c` (unchanged) | `bb550c3e1df1d9ed6819aa3850d62d748c861d00ed8a8fae122b954568570eb9` |
| `tree-sitter-cfscript.wasm` | `7f1201dd7ad2ce35ed448a7c38714f97ab9c53d5f2a28d826e6b45011baa752a` |
| `tree-sitter-cfquery.wasm` | `e1877795ac0c35f2ef82202c54439788264e0d171b655c183a7fae9d3febfe5a` |

The source hashes are of the files with LF line endings, as upstream's git objects have them. On
Windows a checkout or a `git apply` with `core.autocrlf` on writes CRLF and the hashes differ
(the built wasm does not): use `git -c core.autocrlf=false` to reproduce them.

A native build of these grammars must compile the same scanner bytes.

## Native build (codegraph-kernel)

The native kernel compiles the cfscript and cfquery grammars from
`codegraph-kernel/grammars/cfml/` (`build.rs`), laid out as upstream lays them out
(`cfscript/src/`, `cfquery/src/`, `common/`), so `cfquery/src/scanner.c`'s
`#include "../../common/scanner.h"` resolves as it does upstream. Every vendored grammar file is
byte-identical (LF, as git stores it) to the one above: both `parser.c` files, both `scanner.c`
files as the patch leaves them, `common/scanner.h`, and also `common/tag.h`
(`91421857a1e4039c365f42221dd5243990b668c58932a2fe31d0f99b3d547b66`) and the three
`tree_sitter/` headers of each grammar (`alloc.h` `b29c1c9f…`, `array.h` `31e60a1b…`, `parser.h`
`180b893c…`), with the tag's `LICENSE` (`7e17ba5e…`). The crate `tree-sitter-cfml` (0.26.30, the
same sources unpatched) is not used: a crate's sources cannot be patched.

One thing differs natively, and it is not in those files: **the scanners' wide-character
functions.** `iswspace`, `iswalpha`, `iswalnum`, `iswdigit`, `iswxdigit`, `towlower` and
`towupper` come from the runtime that loads the grammar. For the wasm that is web-tree-sitter's
`tree-sitter.wasm` (emscripten, so musl), which the two wasm files import six of them from
(`iswdigit` is inlined: musl's header makes it an ASCII test). MSVC's C library answers
differently for most of the code space: over every code point it counts 442 spaces where musl
counts 21 (U+00A0, U+1680, U+2007, U+202F among them), 811,189 letters where musl counts 132,549,
5,321 digits where musl counts 10 (U+00B2, U+0660), 748 hex digits where musl counts 22, and its
`wint_t` is 16 bits, so U+10020 is a space, U+10030 a digit and U+10043 uppercases to `C`;
`towlower` and `towupper` differ for about 1.05 million code points. glibc and macOS have tables
of their own. These characters reach the scanners between tokens, in tag names and in keywords,
and a native parser then reads text the wasm one reads differently: of 1,519 probes (31
characters in 49 places a scanner looks at a character), 111 trees came out different with
MSVC's functions, and in 49 of them the native tree was clean, so the kernel would have
extracted it where the reference reads another tree (in 35 the wasm tree has an error, in 14
both are clean and different).

`cg_wctype.h` answers as the runtime does, from tables taken from it: every code point from 0 to
0x10FFFF passed through the runtime's own `_iswspace`, `_iswalpha`, `_iswalnum`, `_iswxdigit`,
`_iswdigit`, `_towlower` and `_towupper` (web-tree-sitter 0.25.10; reach them with a copy of
`tree-sitter.cjs` that hands out its module, as for COBOL); 21 spaces, 132,549 letters in 710
ranges, 1,364 lowercase and 1,382 uppercase mappings; the runtime's `iswalnum` is `iswalpha` or
an ASCII digit and its `iswdigit` and `iswxdigit` are ASCII only, which the generator checks. A
probe compiled against the header answers as the runtime for every code point and for -1. The
scanners are compiled through `cg_cfscript_scanner.c` and `cg_cfquery_scanner.c`, which include
the header (it includes every standard header the grammar sources use, then points the seven
names at its functions as macros) and then the scanner, so the scanner files stay
byte-identical to the patched ones. With it, the 1,519 probes give the wasm tree in every case
but 14, and those 14 are error trees on both arms (a non-ASCII letter after a number:
`x = 1 é` and a newline) whose recovery differs because tree-sitter's error costs count bytes
and the wasm parses UTF-16: a native parse of the same text as UTF-16 gives the wasm tree in all
1,519. The kernel defers an error tree to the wasm extractor, so those never reach the graph.
Re-take the tables when web-tree-sitter is upgraded.

Also native only: the tree-sitter runtime's assertions are live in the kernel (no `NDEBUG`),
and on Windows the kernel sets its C runtime's error mode to stderr when it loads
(`codegraph-kernel/src/crt_error_mode.c`), so a failed one prints and ends the process instead
of opening a dialog. The second fault above was one: before the patch, five of the nine tags
made a native cfquery parse fail `symbol < self->token_count` (`language.c`).
