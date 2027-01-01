# tree-sitter-swift — provenance & the patch

The kernel's vendored C (`codegraph-kernel/grammars/swift/`) is the `src/` of
the [alex-pinkus/tree-sitter-swift](https://github.com/alex-pinkus/tree-sitter-swift)
(MIT) **0.7.4 crates.io tarball** — the same files
`src/extraction/wasm/tree-sitter-swift.wasm` is built from (see
`docs/design/swift-kernel-port-checklist.md` §Grammar prep for why the
tarball and not the tag) — with the patch in `tree-sitter-swift.patch`
applied. The scanner includes upstream's fixes in `0c5444e4` and `40735af9`
and local changes for allocation failures, nested interpolation, regex
literals with multiple hashes, spaced semicolons and comments after a dot.
The patch also changes three rules in `src/grammar.json` and registers one
existing token as external. Both the kernel and wasm use the resulting
`src/parser.c` and the same scanner.

| file | upstream sha256 | patched sha256 |
|---|---|---|
| `src/parser.c` | `1d332e60ec28e6b398db36e06bf05414061dfbbd3e981b33ff1edfd5159e3e08` | `9d1330ef718c7c6d1ca6fbf0699a25c0bd4612c9642e15d644fd2a539f1bbc07` |
| `src/grammar.json` (not vendored) | `d53a541b8aab32c84138a1be8360a9ad2f6e6a6823a79e69c7cc8b957ebbcdb1` | `f84f3f3912978b64ba11190ca598e9a4a4cbda6dbf788428e36f3c97d91fdeb0` |
| `src/scanner.c` | `b0abca0bb8d9e34da210ef0fac14f67c4fb40cb2625c4e51bd42ea80ac59d1b1` | `f979e346217271149a319c9930fe7292b6b2283b75bf3c9c3cd6796894962618` |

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

The patch makes six changes to `src/scanner.c` and three to the grammar rules.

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
yet. The patch keeps its code and comment verbatim.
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

**Single-line regex literals with one hash** (CodeGraph's). The lexer
could read `#/v/#; let visible = #/abc/#` as one literal. Both closing
delimiters matched, so the longer token won and the second field disappeared
from an error-free tree. A later `/#` inside a string or comment could
also extend the token. When a pattern starts with a slash, as in `#// a/#`,
the opening `//` after the hash also starts a possible line comment. That
comment used to win if anything followed the literal, even a carriage return.

The body in `_extended_regex_literal` now consumes ordinary characters,
a backslash paired with the next character, or a run of slashes followed
by an ordinary character other than `#` or by an escaped character. This
leaves the first unescaped `/#` for the closing delimiter. In `#/a//#`,
the last slash closes the literal and the preceding slash belongs to
the pattern. In `#/a\/#; let ghost = 18/#`, the first slash before a hash
is escaped, so the apparent declaration stays inside the pattern. A pair
of backslashes leaves the next slash free to close the literal. A separate
alternative keeps all-slash patterns such as `#///#` nonempty.

**Single-line regex literals with multiple hashes** (CodeGraph's).
In `##//x/#; let ghost = 0/##`, the first `/#` is pattern text. Recovering
at the second opening hash allowed that shorter delimiter to close the
regex and exposed a spurious property. The scanner already counts opening
hashes for raw strings. When two or more precede a slash, it reads up to
the first unescaped slash followed by that many hashes, consuming each
backslash with the next character. It stops at a line break or the end
of the input if no delimiter matches. No count survives the token.

The scanner returns the existing `_oneline_regex_literal` token, now also
listed in `externals`. All 18 external scanner states that allow it also
allow the raw string start. The generated lexer handles bare regexes and
literals with a single hash.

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

**Whitespace before an explicit semicolon** (CodeGraph's). The scanner
marks the token end as it skips whitespace, then consumes the semicolon.
It now marks the end again after the semicolon so the parser consumes it
once. In a script such as `print(9) ; print(3)`, recovery used to leave a
syntax error and trigger the warning for a file with no declarations.

**Comments after a dot** (CodeGraph's). In `./* look() */load(seed())`,
the scanner could take `./*` as a custom operator and expose `look()` as
a call. When a slash might extend a dot operator, the scanner checks the
next character. A star or another slash starts a comment. The dot ends
before the slash, even when it continues a member access across a newline.
The next scan reads the comment. Other operators such as `./` and `./+`
keep their full spans. The scanner also checks for Unicode operator
characters before accepting a standalone dot. This keeps `.⊕` and `.⊕/`
together even when the operator starts a continuation line.

**`src/parser.c`** is what `tree-sitter generate --abi 15 src/grammar.json`
writes with tree-sitter-cli 0.25.10 from the patched `src/grammar.json`, with
the tarball's first line kept (the CLI now names its version there). The same
command on the tarball's own `src/grammar.json` writes the tarball's
`src/parser.c`, that line aside. Compared with the tarball, the lexer has
two more states, one for the carriage return that can open a multiline
regex and one for an escape in a slash-leading regex. This renumbers many
states. The eleven parse actions for the multiline opening token are marked
as nonreusable. The runtime checks this mark only in a parse state whose
external lexer state is 0, and none of the 17 states that take this token
is one. No action itself differs. The external scanner tables also register
the existing single-line token for literals with multiple hashes.

## Rebuild

```
curl -sL https://crates.io/api/v1/crates/tree-sitter-swift/0.7.4/download -o ts-swift-0.7.4.crate
tar xzf ts-swift-0.7.4.crate && cd tree-sitter-swift-0.7.4
git apply /path/to/codegraph/docs/grammars/tree-sitter-swift.patch
# Copy the original headers before the CLI replaces them.
cp src/tree_sitter/*.h /path/to/codegraph/codegraph-kernel/grammars/swift/tree_sitter/
# The crate tarball has no tree-sitter.json (metadata only, no effect on the
# tables; the build takes the grammar's name from src/grammar.json): write one
# naming the grammar `swift`, version 0.7.4. Then src/parser.c, its first line kept:
head -1 src/parser.c > first-line
npx --package tree-sitter-cli@0.25.10 tree-sitter generate --abi 15 src/grammar.json
{ cat first-line; tail -n +2 src/parser.c; } > parser.c && mv parser.c src/parser.c
cp src/parser.c src/scanner.c /path/to/codegraph/codegraph-kernel/grammars/swift/
# With emsdk 4.0.4 active (emsdk_env):
npx --package tree-sitter-cli@0.25.10 tree-sitter build --wasm -o tree-sitter-swift.wasm .
cp tree-sitter-swift.wasm /path/to/codegraph/src/extraction/wasm/
```

Then rebuild the kernel (`npm run build:kernel`) and run
`__tests__/kernel-grammar-parity.test.ts` and `scripts/kernel-parity.mjs
--lang swift --max-deferral 0.3` on a Swift repo: the wasm and the kernel must
parse the same.

Two builds with tree-sitter-cli 0.25.10 and emsdk 4.0.4 on macOS (Apple
silicon) produced identical wasm files after the fix for comments after a dot.
The wasm is 4,150,301 bytes, sha256
`fd7f6c62d313911e52a51ead17aa114c0c9544333300ee038f5e56220600ec4b`.
Both builds reproduced the existing `src/parser.c` and patched
`src/grammar.json` byte for byte.

The explicit semicolon fix produced 4,150,181 bytes, sha256
`8dd23cba61d99f84d56e195362a7956c302fad5ccd331f07ebe270c74b676af4`.

The preceding wasm was 4,150,171 bytes,
sha256 `f32224a47195118dd3acf6152a4ab16a20f75430f4067d3167710fd4557aebfa`.
Stopping at the first unescaped delimiter leaves the lexer at 2,126 states.
The generated lexer gains a state for an escape and shares the terminal
state already used by slash-leading patterns. Comparing transitions from
every lexer mode after accounting for renumbering showed no change outside
the extended regex rule. The parse and external scanner tables are unchanged.

The previous wasm with multi-hash support was 4,150,118 bytes,
sha256 `58a07fe954a0876fae6437b0330b31c37d028438da8923c9def84faf65fd5346`.
Adding the multi-hash scanner changed only the external token registration
in `parser.c`. The earlier single-hash fix produced 4,149,738 bytes, sha256
`7ac2272a9c41ae377eb6b21dd838865bb31c704d31d33d2918c504951ab46212`.
The same tools reproduced the parser and wasm from before either change
(4,149,623 bytes, sha256
`af8a1f4224ac17e944658c0a71a89c5b9705e6b8b7550cf1f140b2ac07cdfac5`).
The slash-leading regex change affected only the generated lexer, which
went from 2,125 to 2,126 states.

The preceding unsigned-byte fix without nested interpolation support produced
4,149,392 bytes, sha256
`f1e4474985749fbc0ebd8b0c594d838eaca0d076d03ebca0125dbbc7c19a16a9`.
The same toolchain reproduces the artifact before the unsigned-byte fix byte for byte
(4,149,386 bytes, sha256
`e57c47cbfe511e55eded76b137e21437631d5aafccbe2d351a6080a1d3747dbc`).
The raw-string fix changed only the external scanner. Its generated
`parser.c` matched the previous build byte for byte.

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
- `__tests__/swift-dot-comment.test.ts` checks comments touching the dot
  of an implicit member or a member access, including a dot on the next
  line. With LF and CRLF, it checks the comment and call ranges and keeps
  `./`, `./+` and `.+.` as custom operators. It checks `.⊕` and `.⊕/` on one
  line, before and after a newline, and next to comments.
- `__tests__/swift-spaced-semicolon.test.ts`: spaces, tabs, and block comments
  before a semicolon on a line with two calls, with LF and CRLF. Both calls
  keep their locations, and the script parses without a warning. An
  adjacent semicolon and a malformed script serve as controls.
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
- `__tests__/swift-adjacent-regex.test.ts` checks exact regex ranges and
  declarations on a line with two fields, including a second regex, a string
  or a comment containing `/#`, and escaped delimiters. For a separate
  comparison, 31 patterns were each followed by six different field values
  with both LF and CRLF. Swift accepted all 372 examples in Swift 6 mode.
  The previous lexer missed the expected ranges, fields or clean tree in
  280 examples. The updated lexer matched all 372.
- `__tests__/swift-regex-leading-slash.test.ts` checks the literal's exact
  span, a clean tree and every declaration's line range with both readers.
  It covers LF and CRLF, a following declaration or line comment and slashes
  later in the pattern. The Swift compiler accepted all 90 single-hash inputs
  and all 36 multi-hash inputs, including patterns with consecutive slashes
  and a comment containing `/#`.
  With one to six backslashes before `/#`, the tests also check that a
  declaration inside the pattern stays out of the graph and one after the
  closing delimiter stays in it. Multi-hash cases check that shorter
  delimiters and escaped closing slashes stay inside the pattern.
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
- The earlier raw-string scanner changes preserved the trees. Over every
  `.swift` file of Alamofire,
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
