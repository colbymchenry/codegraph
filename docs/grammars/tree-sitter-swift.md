# tree-sitter-swift — provenance & the scanner patch

The kernel's vendored C (`codegraph-kernel/grammars/swift/`) is the `src/` of
the [alex-pinkus/tree-sitter-swift](https://github.com/alex-pinkus/tree-sitter-swift)
(MIT) **0.7.4 crates.io tarball** — the same files
`src/extraction/wasm/tree-sitter-swift.wasm` is built from (see
`docs/design/swift-kernel-port-checklist.md` §Grammar prep for why the
tarball and not the tag) — with the patch in `tree-sitter-swift.patch`
applied to `src/scanner.c`: two changes of CodeGraph's own and upstream's
commit `0c5444e4`, which is in no release yet. Both the kernel's copy and the
wasm are built from the patched scanner.

| file | upstream sha256 | patched sha256 |
|---|---|---|
| `src/parser.c` | `1d332e60ec28e6b398db36e06bf05414061dfbbd3e981b33ff1edfd5159e3e08` | unchanged |
| `src/scanner.c` | `b0abca0bb8d9e34da210ef0fac14f67c4fb40cb2625c4e51bd42ea80ac59d1b1` | `745347561abece3e5d647f2a0c89ff94861da66ddaa6584a0eb2f84f540e41d9` |

(sha256 of the files as the tarball ships them, LF line endings. The
`tree_sitter/` headers and `LICENSE` are the tarball's, unchanged.)

## Why 0.7.4

0.7.3 read the `{` that opens the body of `if try await f() {` (and
`while try await …`, `if let v = try await f(x) {`) as a trailing closure on
`f`, so the condition became an `ERROR` node (#3212): a method's range could
run past its own closing brace, the next member of its type was indexed as a
local function, and calls were recorded under names made of source text.
Upstream fixed it in commit `28fe3a8a85` ("Fix `if let x = try await f() { ...
}` parsing the block as a trailing closure"), released in 0.7.4. 0.7.4 also
writes `1ULL << FAKE_TRY_BANG` in the scanner, the fix the previous patch here
carried for MSVC (where `1UL << 32` folded to 0 and `try!` lost its `!`).

What else 0.7.4 changes that the extractor reads: `nil` is a named
`nil_literal` node (a literal receiver, as `nil` was), and Swift 6.2's strict
memory safety adds an `unsafe` expression wrapper (`unsafe_expression`, a
call wrapper like `try` and `await`). Both engines handle them.

## What the patch fixes

The patch makes three changes to `src/scanner.c`: two of CodeGraph's own,
and one that is upstream's, taken verbatim.

**The out-of-memory report** (CodeGraph's). 0.7.4's
`tree_sitter_swift_external_scanner_create` reports a failed `calloc` with
`fprintf(stderr, …)` and `exit(1)`. A wasm parser has no stdio, and
tree-sitter-cli refuses to build a scanner that imports `fwrite`, `exit` or
`stderr`. The patch returns `calloc`'s result, as 0.7.3 did. The kernel's
copy carries the same patch so that both are built from one scanner.

**A compiler directive at the end of the input, or before a NUL character**
(upstream's commit
[`0c5444e4f179f34efda0ed2b35958cfabdacfe3d`](https://github.com/alex-pinkus/tree-sitter-swift/commit/0c5444e4f179f34efda0ed2b35958cfabdacfe3d),
"Fix out-of-bounds read when a compiler directive ends the input",
2026-10-10). That commit is the first after the 0.7.4 tag and is in no release
yet; its hunk is the patch's second, byte for byte, comment included.
Upstream's message covers a file that ends right after `#if`, `#elseif`,
`#else` or `#endif`. The same lines cover a NUL character in the text right
after one of them, which is where the fault showed here. After a `#`, the scanner
reads `#if`, `#elseif`, `#else` and `#endif` in `find_possible_compiler_directive`
by walking the four words, which are string literals, one character at a time
against the text. When a word reached its terminating `'\0'` the scanner
recorded the match and marked the token's end there, but it dropped the word
only if the next character differed from that `'\0'`. A NUL character in the
text (or the end of the file, where the lexer's lookahead is also 0) did not
differ, so the word stayed a candidate, the lexer stepped over the NUL, and the
next rounds read the bytes after the literal's terminator, past the end of the
string, and went on matching them against the text: whatever the build had
placed there. Each byte that matched the text carried the token's end on, so
the token depended on the build's layout of its strings. On Windows (MSVC,
ARM64) the native kernel read `#endif` followed by a NUL as a seven-column
token with a clean tree, where the wasm parser ended the token at the word and
put an error at the NUL. On macOS most such texts read alike in both engines,
but the wasm parser read `#elseif`, a NUL and `#endif` as one fourteen-column
token, and the native parser read `#if`, a NUL and `else` as one token with a
clean tree. Either way the two engines disagreed on an all-ASCII text. At the
very end of a file the same read happened with nothing to show for it.
Real Swift holds no NUL characters; a random text in the engines' comparison
found it. Upstream's fix drops a word as soon as it has matched up to its
terminator, so no index ever passes a word's end. For every character other
than 0 the scanner's answer is the one it gave before: such a character never
equals the terminator, so the word was dropped at that point already.

The scanner's other string tables were read the same way and cannot pass a
terminator: in `eat_operators`, `OPERATORS[i][k]` and `RESERVED_OPS[i][k]` are
tested for `'\0'` before they are compared with the text, and a word is
dropped on its terminator whatever the text holds, so a word still in play at
index `k` matched a character other than 0 at `k - 1`; `RESERVED_OPS[i][k + 1]`
is read only when `RESERVED_OPS[i][k]` is not the terminator.

**A raw multi-line string** (CodeGraph's). A Swift raw multi-line string
opens with `#"""` and closes with `"""#`. 0.7.4's `eat_raw_str_part` ended
every raw string at the first `"` followed by its number of `#`, multi-line
ones included, so a `#"""` string holding `"#` (a JSON line such as
`{"body":"# A"}`) ended early and the rest of the file was misread: a method
declared in the same type was no longer inside it. The patch records whether
a raw string opened with `"""` (`ongoing_raw_str_multiline`); such a string
ends only at `"""` followed by the same number of `#`. The flag is kept
across `\#(...)` interpolation and saved with the scanner state, which grows
from four bytes to five. As in Swift, `#"""` opens a multi-line string only
when a line break follows the three quotes; otherwise the quotes are content
of a single-line raw string, so `#"""#` and `#""""#` end on their own line.
Single-line raw strings otherwise end as before. The hunk also
removes `eat_raw_str_part`'s comments. Upstream's `main` has the same bug.

## Known about the scanner

`deserialize` reads the saved number of `#` of an open raw string from `const
char *` bytes and widens each before it shifts it, so a count whose low byte is
0x80 or more (128 to 255 `#`, 511, 1000, …) comes back wrong between the
tokens of a raw string with an interpolation or over several lines, and the
string's end is not found: in both engines and on every platform, now that the
kernel compiles its C with a signed `char` as the wasm build does
(`docs/design/kernel-error-trees.md`, "Signed characters"). Upstream fixed it in
[`40735af9`](https://github.com/alex-pinkus/tree-sitter-swift/commit/40735af9c8f50ff420963866186882ab583d2336)
(the four bytes read through `uint8_t`), which is in no release yet (0.7.4 is
the newest tag). Taking it is a grammar update on both sides, the vendored C and
the wasm together, and with it a raw string of 128 `#` reads as one of 127 does:
`swift-raw-string-many-hashes.test.ts`'s statement of the reference's reading
at 128 changes with it.

## Rebuild

```
curl -sL https://crates.io/api/v1/crates/tree-sitter-swift/0.7.4/download -o ts-swift-0.7.4.crate
tar xzf ts-swift-0.7.4.crate && cd tree-sitter-swift-0.7.4
git apply /path/to/codegraph/docs/grammars/tree-sitter-swift.patch
cp src/parser.c src/scanner.c /path/to/codegraph/codegraph-kernel/grammars/swift/
cp src/tree_sitter/*.h /path/to/codegraph/codegraph-kernel/grammars/swift/tree_sitter/
# The crate tarball has no tree-sitter.json (metadata only, no effect on the
# tables; the build takes the grammar's name from src/grammar.json): write one
# naming the grammar `swift`, then, with emsdk 4.0.4 active (emsdk_env):
npx --package tree-sitter-cli@0.25.10 tree-sitter build --wasm -o tree-sitter-swift.wasm .
cp tree-sitter-swift.wasm /path/to/codegraph/src/extraction/wasm/
```

Then rebuild the kernel (`npm run build:kernel`) and run
`__tests__/kernel-grammar-parity.test.ts` and `scripts/kernel-parity.mjs
--lang swift --max-deferral 0.3` on a Swift repo: the wasm and the kernel must
parse the same.

The wasm: tree-sitter-cli 0.25.10 and emsdk 4.0.4 (what the CLI's Docker
fallback pins), on macOS (Apple silicon); never `tree-sitter generate`. Two
builds give the same bytes: sha256
`c60f358e2cc894f0cd9f590f1782c9cf1c0011ac97563e16430e8d285ff233bc`, 4,149,469
bytes. The wasm it replaces (4,149,436 bytes, sha256
`6d89657debe7e155549927e4327712d236d3ad8e09cbbdcc41023956b5eef74d`, scanner
sha256 `a1fcf66ad208b0e52c69ee6e0dfe5f5dfd6ecc3eafab9a4716af5c9d818797e9`,
which opened a multi-line string on any `#"""`) is
rebuilt byte for byte by the same toolchain from those files, and every table
of the new wasm equals its own (read through web-tree-sitter: ABI 15, 11,522 states, every node
kind with its named and visible flags, every field, the supertypes, and every
next-state entry and lookahead set of every state): only the scanner's code
differs.

## Re-verify

- `git apply tree-sitter-swift.patch` on the 0.7.4 tarball's `src/scanner.c`
  gives the vendored `scanner.c` (sha256 above); every other vendored file is
  the tarball's.
- `__tests__/kernel-grammar-parity.test.ts`: the kernel's and the wasm's ABI,
  node-kind and field tables are equal.
- `__tests__/swift-directive-nul.test.ts`: a NUL right after each of the four
  directives, followed by a line end, by a space and more on the line, by
  another NUL, by `#endif`, by a word, and at the end of the file, LF and
  CRLF, with controls; the native UTF-16 tree must be the wasm tree, every
  directive token in the native and wasm trees must end where its word ends,
  and the kernel's extraction must be the reference's. On macOS the old
  scanner fails six of its tests (`#elseif`, a NUL and `#endif`; `#if`, a NUL
  and a word) and passes the rest; on Windows the old native parser's tree
  also differed from the wasm tree on a NUL followed by a line end or by
  code.
- `codegraph-kernel/src/swift_raw_string_tests.rs`: nine Swift sources with a
  raw string before and after a method (one and two `#`, `"#` and `""##`
  inside the string, interpolation, a plain `"""` string, single-line raw
  strings), each extracted by the kernel; the type must still contain the
  method. The old scanner fails the `#"""` string holding `"#`, after and
  before the method. Through web-tree-sitter, the old wasm puts `ERROR` nodes
  in the tree of that string (and of a `##"""` string holding `""##`, and a
  `#"""` string holding `"#` and an interpolation); the new wasm parses all of
  them with no error, the method inside its type. A `#"""#`, `#""""#` or
  `##"""##` before a method: the wasm built from scanner `a1fcf66a…` puts
  `ERROR` nodes in the tree and the method outside its type; the new wasm
  reads each as a one-line raw string with no error, the method inside its
  type, and still opens a multi-line string at `#"""` and a line break (LF
  and CRLF).
- The trees did not move for the directive change (#3653). Over every
  `.swift` file of Alamofire, IceCubesApp, GRDB.swift, swift-crypto, swift-composable-architecture,
  swift-protobuf and the Swift compiler's `test` folder, and the 10 such files
  of repositories of other languages, 4,426 files in all, 636 of them with an
  error in their tree: the new wasm's tree equals the old wasm's on every
  file, node for node (kind, field, positions, the named, missing, error,
  has-error and extra flags); the kernel's trees equal the previous build's
  on every file, UTF-8 and UTF-16 parses both; and the kernel's UTF-16 tree
  equals the wasm tree on every file. The kernel and the reference extract the
  same on the seven projects' 4,416 files, with the same 54 files deferred as
  on the previous build, and whole-project graphs are identical to the
  previous build's on 32 projects (the compiler's `test` folder is compared
  file by file only), with and without the kernel.

## When the patch can shrink

When upstream releases a version that holds `0c5444e4` (a tag after 0.7.4,
and the crate of the same version), upstream's hunk goes with the move to
that version, and the wasm is rebuilt from that release's tarball in the same
change; the out-of-memory hunk stays until upstream drops its stdio report,
and the raw multi-line string hunks until upstream ends such a string only at
`"""` and its `#`. A release that regenerates `parser.c` is a grammar bump
with its own gates, not this hunk's removal.
