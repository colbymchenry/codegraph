# tree-sitter-ruby — provenance & the scanner patch

The kernel's vendored C (`codegraph-kernel/grammars/ruby/`) is the `src/` of the
[tree-sitter/tree-sitter-ruby](https://github.com/tree-sitter/tree-sitter-ruby) (MIT) **0.23.1
crates.io tarball** (tag `v0.23.1`, commit `71bd32fb7607035768799732addba884a37a6210`). The
seven scanner changes are recorded in `tree-sitter-ruby.patch`. The first is upstream's
heredoc serialization fix at commit
[`ad907a69da0c8a4f7a943a7fe012712208da6dee`](https://github.com/tree-sitter/tree-sitter-ruby/commit/ad907a69da0c8a4f7a943a7fe012712208da6dee)
(2026-03-10). The second fixes Unicode heredoc end words. The third reads nested heredocs
in the order Ruby processes their bodies. The fourth matches leading spaces
and tabs in plain quoted end markers. The fifth preserves interpolations after
literal hashes. The sixth recognizes empty quoted markers. The seventh checks
oversized Unicode markers with bounded lookahead. `LICENSE` is upstream's from
the same commit. `src/extraction/wasm/tree-sitter-ruby.wasm` uses the same scanner as the
native kernel.

| file | upstream sha256 (the 0.23.1 tarball) | as vendored |
|---|---|---|
| `src/parser.c` | `4ce468358b6f4e25a35c8cf6bc0eaf60665bc22d602f8c939323c2347255cd15` | unchanged |
| `src/scanner.c` | `e7a6196d6e78bf4c6728502e924c867dee5d851c6253e43fcdb8ba169009bc58` | `45a1a8aa17c01b98be4f02659e058707817d025775c6ad7b65f05f3b81ffa4cd` |
| `src/tree_sitter/alloc.h` | `b29c1c9fb7cc82f58c84b376df1297d6e2737a1d655fd356db0859e3c29c2fea` | unchanged |
| `src/tree_sitter/array.h` | `4ff743903dc46f5db6aa54f31c6b4d160a8a9779e5b2ab1ee59ae7ebcd850ea1` | unchanged |
| `src/tree_sitter/parser.h` | `a1f6ef161fbaf48a0e10fca90ef5290a062462b307b3898aa562993853b9f80a` | unchanged |
| `LICENSE` | (not in the tarball) | `ee006f02a3d856df282e409be2a86e24a65bb573a98b9c28343771141351bb6b` (upstream's at `ad907a69`) |

(sha256 of the files with LF line endings, as the tarball and upstream's git objects have them.
`parser.c` at `ad907a69` is the tarball's byte for byte: the fix regenerated nothing.) `parser.c`
is ABI 14, as the tag's generator wrote it; it is never regenerated here.

The scanner at `ad907a69`, before the Unicode fix, has sha256
`88c1c036d5af7c22a1bc9cc5e50411d414ac9624afed676d42957c566ac4083d`.

The kernel began vendoring the grammar for the serialization fix so it could build
the same patched scanner as the wasm.

## Heredoc serialization overflow

The external scanner saves its state between tokens (`serialize`) and restores it (`deserialize`).
For each open heredoc it saves indentation and interpolation flags, the body state, and the end
word with its length. 0.23.1 wrote the length in **one byte** (`buffer[size++] = (char)heredoc->word.size`), and
its room test let a word of up to about 1,019 characters into the 1,024-byte state. A word of 256
characters or more came back short; `deserialize` then read the rest of the word as more state and
failed its own `assert(size == length)`:

- natively (the kernel compiles the C with its assertions live) the process **aborted**: an index
  run ended, and so did a running MCP server on a sync of the file;
- in wasm the assertion has no function behind it, so the parse **threw**, and every Ruby file the
  same process parsed after it failed too.

Valid Ruby reaches it: `out <<"…"` with a string of 300 characters (an append written without a
space reads as a heredoc opener whose word is the string), a half-typed `SQL = <<'SQL` whose next
quote is far away, generated code. None of the 47,654 real Ruby files of the tree check below
does (the previous build parsed every one of them natively and in wasm), but random-token texts
did (two in 41,618).

Upstream's fix writes and reads the length as a `uint32_t` (`memcpy`, four bytes) and widens the
room test to `size + 3 + sizeof(uint32_t) + word.size`. With a single open heredoc and no
other literal state, a word of at most 1,014 bytes round-trips. From 1,015 ASCII bytes,
`serialize` returns 0 and the state restores as empty. The `memcpy` is alignment-safe
on every target and the state stays within `TREE_SITTER_SERIALIZATION_BUFFER_SIZE`.

## Unicode heredoc end words

The scanner used to store each code point in one `char` and compare that byte with the
lexer's full code point. For example, `<<'é'` could swallow later definitions as heredoc
body. A truncation could also close a heredoc early, as when a line of `a` matched the
opener `<<'š'`. The upstream report is
[tree-sitter-ruby issue 305](https://github.com/tree-sitter/tree-sitter-ruby/issues/305).

The scanner now captures the end word as UTF-8 bytes and compares the bytes for each
lookahead code point against the corresponding bytes in the word. The end word must
reach the line ending. Extra text, spaces or tabs after the word keep the line in the
body. Indented heredocs allow ASCII whitespace before the end word.

When a possible end word includes an escape or interpolation, the scanner
checks the rest of the word before committing to the match. If it fails, the
next token starts before the candidate word, so the body scanner sees the
entire escape or interpolation. A backslash, control escape or meta escape can
consume a newline. A carriage return only ends a line as part of CRLF. An
exact end word can also reach EOF.

Ruby can recognize a marker beginning with an interpolation introducer
immediately after a continued newline. This depends on whether Ruby is
reading literal text or resuming after interpolation. In an indented heredoc,
a backslash followed by a newline starts a new literal segment. A control or
meta escape consumes its operand directly. In a `<<~` heredoc, Ruby counts
spaces and tabs across blank lines until it reaches text. Once text has
zero indentation, the next backslash-newline resumes like a `<<-` heredoc.
A bare carriage return counts as text. Ruby treats a CRLF pair as a line
ending.
The existing indentation and body-state bytes record these distinctions.
The tests include an empty line at the restart, where Ruby 2.6.10 treats LF
and CRLF differently.

The serialized word length counts bytes and the payload round-trips directly. The
existing 1,024-byte scanner state limit and the 1,014-byte capacity for a lone ASCII
marker still apply. The C library's `iswalnum` still decides which characters can
appear in a bare end word.

## Oversized Unicode markers

For a standalone heredoc with a quoted Unicode marker longer than 1,014 UTF-8
bytes, the scanner can check the body while it still holds the entire word.
This works with single quotes, double quotes and backticks. The closing quote
must immediately precede LF or CRLF. The scanner marks the end of the opener,
then compares each candidate line with the complete word, allowing indentation
for `<<-` and `<<~`. A match must reach LF, CRLF or EOF.

On success the scanner saves two counts of Unicode code points with the
body state. The first spans the content from the opener's newline to the
start of the marker. The second spans the marker itself. The scanner uses
these counts to emit separate content and end tokens. Tree-sitter records
the lookahead on the opener, so an edit in that span forces a new check.

Each attempt advances at most 16 times the word's UTF-8 byte length in code
points, capped at 1,048,576. This includes indentation, line endings and
failed candidates. The scanner stops on a hash or backslash in an
interpolating body. It skips this check for a possible binary operator,
an enclosing literal, a queue of heredocs or a word containing CR or LF.
If the scanner cannot verify a complete end, the remaining body stays opaque
through EOF. This can hide later methods but keeps body text out of the index.

## Nested heredocs

A heredoc can start inside an interpolation in another heredoc. The outer
body keeps the rest of the opening line. At the next line break, the scanner
reads the inner bodies in opening order before it resumes the outer body.
A sibling of the outer heredoc still waits for that body to end. The scanner
uses the existing body state to distinguish pending and active heredocs.
An escaped newline still starts the child. After the last child ends, the
scanner resumes the parent's literal continuation or the surrounding Ruby
expression. When Ruby code continues across an escaped newline, the last
child's end token includes its line ending so the parser can continue the
same expression. A bare carriage return inside the expression leaves the
child pending until the newline.

## Leading whitespace in quoted markers

A plain heredoc opened with `<<' MARK'` must close on a line containing exactly
one space followed by `MARK`. The scanner starts matching at the first character
of the line, so it can match the space as part of the marker. Heredocs opened
with `<<-` or `<<~` still skip indentation before matching the marker.

## Adjacent interpolations

In `#{first()}##{second()}`, the first hash after the closing brace is literal
text. The scanner marks the end of that text so the parser can start the next
interpolation at the following hash. This also applies while a nested heredoc
is waiting for the line to end.

## Empty quoted markers

A pair of quotes after `<<`, as in `<<''` or `<<""`, names an empty end
word. The body ends on an empty line. With `<<-` or `<<~` the line may
contain indentation. The scanner tests for that line only where it would
start matching a nonempty word, so the newline after the opener or after
an interpolation does not end the body.

Assignments such as `text = <<""` and parenthesized calls such as
`render(<<'')` allow a heredoc at the start of the expression. After an
identifier, Ruby uses local variable bindings to decide whether `<<`
appends to a value or starts a heredoc argument. The scanner sees the
same valid tokens for `out <<""` and `puts <<""`. Where a binary operator
is possible (`BINARY_STAR` is valid), it keeps the existing binary reading
for an empty quoted string so an append cannot swallow later methods.

This leaves empty markers in bare calls such as `puts <<""`, receiver
calls without parentheses and `return <<""` unresolved. Method-like text
in those bodies can still appear in the index. Nonempty markers retain
their earlier behavior, including the ambiguity of `out <<"ABC"` when
`out` is a local variable.

The saved state records an empty word with a normal heredoc entry and
a zero byte length. The separate zero-count state for oversized Unicode
markers carries the two spans only when an exact end was verified.

## Building it

The kernel compiles `parser.c` and `scanner.c` in `codegraph-kernel/build.rs` (`std c11` and
`-Wno-unused-value` as the tarball's own `bindings/rust/build.rs` does, the other vendored
grammars' flags, `-fsigned-char`, `-utf-8` for MSVC).

The wasm: tree-sitter-cli 0.25.10 and emsdk 4.0.4 (what the CLI's Docker fallback pins), on macOS
(Apple silicon). No `tree-sitter generate`.

```bash
curl -sL https://crates.io/api/v1/crates/tree-sitter-ruby/0.23.1/download -o ts-ruby-0.23.1.crate
tar xzf ts-ruby-0.23.1.crate && cd tree-sitter-ruby-0.23.1
git apply path/to/codegraph/docs/grammars/tree-sitter-ruby.patch
# with emsdk 4.0.4 active (emsdk_env), from the tarball's root (grammar.js, tree-sitter.json, src/):
npx --package tree-sitter-cli@0.25.10 tree-sitter build --wasm -o tree-sitter-ruby.wasm .
cp tree-sitter-ruby.wasm path/to/codegraph/src/extraction/wasm/
cp src/parser.c src/scanner.c path/to/codegraph/codegraph-kernel/grammars/ruby/
cp src/tree_sitter/*.h path/to/codegraph/codegraph-kernel/grammars/ruby/tree_sitter/
```

Two builds produce the same 2,111,581 bytes with sha256
`50499994b8b4343c305a920e007ecc010b5ff6bad5638a1aa8d04cf27087190a`. The earlier build,
with the serialization overflow fix alone, reproduces as
`9d3e452753d7767495a48fd464fc73660268f725c901c21866acf9d8304ee3c0` (2,106,313 bytes).
The parser tables come from the same ABI 14 `parser.c` with 5,989 states. A reproducible
hash depends on the toolchain, so compare tables and trees when verifying a build
made with a different one.

## Re-verify

- `git apply tree-sitter-ruby.patch` on the 0.23.1 tarball's `src/scanner.c` gives the vendored
  `scanner.c` (sha256 above). The vendored parser and headers match the tarball.
- `__tests__/kernel-grammar-parity.test.ts`: the kernel's and the wasm's ABI, node-kind and field
  tables are equal.
- `__tests__/ruby-heredoc-long-word.test.ts`: the texts that aborted (words of 256 to 1,019
  characters across the room test's edge, a half-typed `<<'SQL`, several openers on a line, one in
  a heredoc body's interpolation, LF and CRLF, one outside ASCII). The native extraction runs in a
  child process, which must exit 0; the reference must not throw, and a clean file after it must
  still extract; the native tree must be the wasm tree, and the two extractions equal.
- `__tests__/ruby-heredoc-accented-word.test.ts` checks Unicode quotes, indentation,
  interpolation, continuations, partial and repeated markers, whitespace inside and
  after markers, LF and CRLF, and markers at and beyond the size limit.
  It covers a changed terminator on an incremental parse, near misses and
  the fallback when lookahead runs out. It checks exact lines
  for the method after the heredoc and compares native and wasm trees and extraction.
- `__tests__/ruby-heredoc-nested.test.ts` checks child and sibling order, continued
  lines in literals and expressions, binary shifts and rescue modifiers, a bare
  carriage return, multiline strings, and which calls are visible before and after
  the outer terminator with LF and CRLF.
- `__tests__/ruby-heredoc-marker-space.test.ts` checks space- and tab-prefixed
  quoted markers, near misses, and indented heredocs with LF and CRLF. It checks
  that the following method and call are indexed in both WASM and the native kernel.
- `__tests__/ruby-heredoc-adjacent.test.ts` checks interpolation positions and
  calls across literal hashes, including a pending nested heredoc, escaped
  text and single-quoted heredocs with LF and CRLF.
- `__tests__/ruby-heredoc-empty.test.ts` checks empty quoted markers, ordinary
  markers, shifts and appends, interpolation, nested and queued bodies, and the oversized
  Unicode fallback with LF and CRLF. It checks which methods are indexed and
  the lines where the parser closes each heredoc.
- For the earlier serialization overflow fix, a corpus comparison covered every `.rb` and `.rake`
  file of 17 Ruby repositories (rails, discourse, ruby/ruby, truffleruby, sorbet, ruby/spec,
  rubocop and ten more, 47,644 files) and
  the 10 such files of two repositories of other languages, 47,654 files in all, 717 of them with
  an error in their tree: the new wasm's tree equals the old wasm's on every file, node for node
  (kind, field, positions, the named, missing, error, has-error and extra flags); the kernel's
  trees from the vendored grammar equal those of the crate build on every file, UTF-8 and UTF-16
  parses both; and the kernel's UTF-16 tree equals the wasm tree on every file. The kernel and the
  reference extract the same on the 17 repositories' 47,644 files (47,646 paths: one discourse
  file is reached through two symlinked folders as well), with the same 12 files deferred as on
  the previous build, and whole-project graphs are identical to the previous build's on 33
  projects, with and without the kernel.

## When the patch can go

When an upstream release contains all six fixes, the kernel can take the crate again
(`=` the new version in `codegraph-kernel/Cargo.toml`, `tree_sitter_ruby::LANGUAGE` in
`src/langs.rs`, the vendored `ruby` block out of `build.rs`). Rebuild the wasm from that
release's tarball in the same change, as `kernel-grammar-parity.test.ts` demands. A
release with regenerated parser tables also needs the grammar bump checks.
