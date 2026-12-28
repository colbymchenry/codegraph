# tree-sitter-swift — provenance & the patch

The kernel's vendored C (`codegraph-kernel/grammars/swift/`) is the `src/` of
the [alex-pinkus/tree-sitter-swift](https://github.com/alex-pinkus/tree-sitter-swift)
(MIT) **0.7.4 crates.io tarball** — the same files
`src/extraction/wasm/tree-sitter-swift.wasm` is built from (see
`docs/design/swift-kernel-port-checklist.md` §Grammar prep for why the
tarball and not the tag) — with the patch in `tree-sitter-swift.patch`
applied. The scanner includes upstream's fixes in `0c5444e4` and `40735af9`
and two local changes for allocation failures and nested interpolation.
The patch also changes two rules in `src/grammar.json`. The patched rules
generate `src/parser.c`. Both the kernel's copy and the wasm are built from these
sources.

| file | upstream sha256 | patched sha256 |
|---|---|---|
| `src/parser.c` | `1d332e60ec28e6b398db36e06bf05414061dfbbd3e981b33ff1edfd5159e3e08` | `88317a165007d85b979fa6856ca10696872fc6a9b891b894c5adc01ac8d64f4f` |
| `src/grammar.json` (not vendored) | `d53a541b8aab32c84138a1be8360a9ad2f6e6a6823a79e69c7cc8b957ebbcdb1` | `80d2b795b9cffc4fc04ba90c2ad696ccaa5f54055959dd6d57fe45867fc76b0d` |
| `src/scanner.c` | `b0abca0bb8d9e34da210ef0fac14f67c4fb40cb2625c4e51bd42ea80ac59d1b1` | `7d653e2bd0fc03f022f48fcbd929a59b41bc159f1f6fe73f9e51bec50caee122` |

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

The patch makes four changes to `src/scanner.c` and two to the grammar rules.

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

**A line of a multi-line string that ends in a backslash, in a file with CRLF
line endings** (CodeGraph's). `_escaped_identifier` is a backslash and one of `0`,
`\`, `t`, `n`, `r`, `"`, `'` or a line feed; the line feed is what continues a
line of a `"""` string in the next. With CRLF line endings the backslash stands
before a carriage return, which was not in the class: the string broke there,
the tree had an error, and the declarations around and below it could be lost.
The class now holds the carriage return too; the line feed after it is the
string's text, as any other. In a raw string (`#"""`) the scanner reads the
text, and a backslash there stays text. A file with no carriage return right
after a backslash gets the tree it got before.

**A regex literal over several lines, in a file with CRLF line endings**
(CodeGraph's). `_multiline_regex_literal` opened with a slash and a line feed
(`#/` at the end of a line); it now opens with a slash and a line feed or a
carriage return. With CRLF line endings the literal broke at its first line,
and the type around it and the members below it could be lost. The line feed
after the carriage return is the literal's text. The pattern `\/\r?\n` was
built and compared too: over 11,760 written and random texts the two give the
same CRLF tree wherever the LF text has no error (819 texts), and differ only on
texts that are broken with LF as well (among them an empty literal, `#/`, a
line end and `/#`, which is taken with CRLF and refused with LF). The other
pattern renumbers nearly every lexer state: its `parser.c` and wasm add 116,462
bytes to the repository as a push sends them, against 34,688.

**Raw strings with long delimiters** (upstream's commit `40735af9`).
The scanner saves the open string's count of `#` as four bytes between
tokens. Reading those bytes as signed `char` sign-extended any byte from
0x80 through 0xFF before shifting it. This corrupted counts such as 128,
255, and 511 when a string spanned multiple tokens, so the parser could
lose the string's end and the declarations after it. `deserialize` now
reads all four bytes as `uint8_t` before widening.

An interpolation can contain another raw string that has its own interpolation.
The scanner pushes a count when a new string first suspends for interpolation.
The parser's continuation state tells the scanner when to resume the innermost
suspended string. The scanner removes its count when that string closes.
A string without interpolation uses no stack entry. Each saved count takes
four bytes, with the existing four-byte zero value for an empty stack.
At the 1,024-byte serialization limit, the scanner declines to open another
interpolation until an existing one closes.

**`src/parser.c`** is what `tree-sitter generate --abi 15 src/grammar.json`
writes with tree-sitter-cli 0.25.10 from the patched `src/grammar.json`, with
the tarball's first line kept (the CLI now names its version there). The same
command on the tarball's own `src/grammar.json` writes the tarball's
`src/parser.c`, that line aside. Against the tarball's file only the lexer
differs, which has one state more, so that many states are numbered one higher,
and the eleven parse actions for that opening token, which are marked not
reusable. The mark has no effect here: the runtime looks at it only in a parse
state whose external lexer state is 0, and none of the 17 states that take this
token is one. No action itself differs.

## Rebuild

```
curl -sL https://crates.io/api/v1/crates/tree-sitter-swift/0.7.4/download -o ts-swift-0.7.4.crate
tar xzf ts-swift-0.7.4.crate && cd tree-sitter-swift-0.7.4
git apply /path/to/codegraph/docs/grammars/tree-sitter-swift.patch
# The crate tarball has no tree-sitter.json (metadata only, no effect on the
# tables; the build takes the grammar's name from src/grammar.json): write one
# naming the grammar `swift`, version 0.7.4. Then src/parser.c, its first line kept:
head -1 src/parser.c > first-line
npx --package tree-sitter-cli@0.25.10 tree-sitter generate --abi 15 src/grammar.json
{ cat first-line; tail -n +2 src/parser.c; } > parser.c && mv parser.c src/parser.c
cp src/parser.c src/scanner.c /path/to/codegraph/codegraph-kernel/grammars/swift/
cp src/tree_sitter/*.h /path/to/codegraph/codegraph-kernel/grammars/swift/tree_sitter/
# With emsdk 4.0.4 active (emsdk_env):
npx --package tree-sitter-cli@0.25.10 tree-sitter build --wasm -o tree-sitter-swift.wasm .
cp tree-sitter-swift.wasm /path/to/codegraph/src/extraction/wasm/
```

Then rebuild the kernel (`npm run build:kernel`) and run
`__tests__/kernel-grammar-parity.test.ts` and `scripts/kernel-parity.mjs
--lang swift --max-deferral 0.3` on a Swift repo: the wasm and the kernel must
parse the same.

The wasm is built with tree-sitter-cli 0.25.10 and emsdk 4.0.4 (the version
pinned by the CLI's Docker fallback) on macOS (Apple silicon). Two builds of the
current artifact produced the same 4,149,623 bytes, sha256
`af8a1f4224ac17e944658c0a71a89c5b9705e6b8b7550cf1f140b2ac07cdfac5`.
The preceding unsigned-byte fix without nested interpolation support produced
4,149,392 bytes, sha256
`f1e4474985749fbc0ebd8b0c594d838eaca0d076d03ebca0125dbbc7c19a16a9`.
The same toolchain reproduces the artifact before the unsigned-byte fix byte for byte
(4,149,386 bytes, sha256
`e57c47cbfe511e55eded76b137e21437631d5aafccbe2d351a6080a1d3747dbc`).
The raw-string fix changes only the external scanner. The generated
`parser.c` matches the previous build byte for byte.

The earlier CRLF regex change replaced a 4,149,243-byte wasm (sha256
`15fc9924daac06916b9472e28b5e5a5082b7095ab9228fb7fede66d086fc345d`).
The same toolchain reproduced that artifact byte for byte. The regex change
kept the ABI at 15 and all 11,522 parse states and their lookahead sets,
node kinds and flags, fields, supertypes, and next-state entries.

## Re-verify

- `git apply tree-sitter-swift.patch` on the 0.7.4 tarball gives the vendored
  `scanner.c`, and generating as above the vendored `parser.c` (sha256 above);
  every other vendored file is the tarball's.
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
- `__tests__/swift-raw-string-many-hashes.test.ts`: single-token controls,
  interpolated strings, and multiline strings at and around 127/128 and
  255/256 hashes, with LF and CRLF. The wasm tree is clean and extraction
  preserves later functions at their exact source positions. Nested cases
  cover equal, increasing, and decreasing counts, multiline strings, and
  three levels. The native tree and extraction agree with the wasm results.
- `__tests__/swift-crlf-multiline-regex.test.ts`: a regex literal over several
  lines as a field, a local and an argument, and literals on one line, LF
  against CRLF, with the kernel and without it, and no error in any of their
  trees. With the grammar before the regex rule seven of its twelve tests fail.
- `__tests__/swift-crlf-string-continuation.test.ts`: strings continued with a
  backslash, raw strings and the other escapes, LF against CRLF, with the kernel
  and without it, and no error in any of their trees. With the old grammar five
  of its thirteen tests fail.
- The escaped-character rule moved no tree of an LF text: over the 594 `.swift`
  files of SnapKit, swift-argument-parser, vapor and Alamofire the new wasm's
  tree equals the old wasm's on every file, node for node (kind, field,
  positions, the named and missing flags), and the four projects' graphs are the
  same as before, with and without the kernel. With CRLF line endings 18 of the
  594 files had an error the LF text has not, and now none has; the graphs of
  SnapKit, swift-argument-parser and vapor are the same with LF and CRLF.
- The trees did not move with the scanner's changes. Over every `.swift` file of Alamofire,
  IceCubesApp, GRDB.swift, swift-crypto, swift-composable-architecture,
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

When adopting an upstream release that includes `0c5444e4` and `40735af9`,
remove only the changes already present upstream. Keep the stack of
delimiter counts until upstream also handles nested interpolation, and keep
the allocation change until upstream drops its stdio report. Rebuild the wasm
from the patched tarball. A release that regenerates `parser.c` also needs
the grammar update checks.
