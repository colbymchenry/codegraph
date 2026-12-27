# tree-sitter-ruby — provenance & the scanner patch

The kernel's vendored C (`codegraph-kernel/grammars/ruby/`) is the `src/` of the
[tree-sitter/tree-sitter-ruby](https://github.com/tree-sitter/tree-sitter-ruby) (MIT) **0.23.1
crates.io tarball** (tag `v0.23.1`, commit `71bd32fb7607035768799732addba884a37a6210`), with
`src/scanner.c` replaced by upstream's at commit
[`ad907a69da0c8a4f7a943a7fe012712208da6dee`](https://github.com/tree-sitter/tree-sitter-ruby/commit/ad907a69da0c8a4f7a943a7fe012712208da6dee)
("scanner: fix heredoc serialization buffer overflows", 2026-03-10). That commit is in no release
yet: 0.23.1 is still the newest tag and the newest crate. The difference between the two scanners
is that fix and nothing else; it is recorded as `tree-sitter-ruby.patch`. `LICENSE` is upstream's
at the same commit (the tarball ships none). `src/extraction/wasm/tree-sitter-ruby.wasm` is built
from the same files, so the native kernel and the wasm parser run one scanner.

| file | upstream sha256 (the 0.23.1 tarball) | as vendored |
|---|---|---|
| `src/parser.c` | `4ce468358b6f4e25a35c8cf6bc0eaf60665bc22d602f8c939323c2347255cd15` | unchanged |
| `src/scanner.c` | `e7a6196d6e78bf4c6728502e924c867dee5d851c6253e43fcdb8ba169009bc58` | `88c1c036d5af7c22a1bc9cc5e50411d414ac9624afed676d42957c566ac4083d` (upstream's at `ad907a69`) |
| `src/tree_sitter/alloc.h` | `b29c1c9fb7cc82f58c84b376df1297d6e2737a1d655fd356db0859e3c29c2fea` | unchanged |
| `src/tree_sitter/array.h` | `4ff743903dc46f5db6aa54f31c6b4d160a8a9779e5b2ab1ee59ae7ebcd850ea1` | unchanged |
| `src/tree_sitter/parser.h` | `a1f6ef161fbaf48a0e10fca90ef5290a062462b307b3898aa562993853b9f80a` | unchanged |
| `LICENSE` | (not in the tarball) | `ee006f02a3d856df282e409be2a86e24a65bb573a98b9c28343771141351bb6b` (upstream's at `ad907a69`) |

(sha256 of the files with LF line endings, as the tarball and upstream's git objects have them.
`parser.c` at `ad907a69` is the tarball's byte for byte: the fix regenerated nothing.) `parser.c`
is ABI 14, as the tag's generator wrote it; it is never regenerated here.

Until this change the kernel took the grammar from the `tree-sitter-ruby` crate, which builds the
unpatched scanner and cannot be patched; the grammar is now carried here as Swift's is, and the
crate dependency is gone.

## What the patch fixes

The external scanner saves its state between tokens (`serialize`) and restores it (`deserialize`).
For each open heredoc it saves three flags, the length of the heredoc's end word and the word
itself. 0.23.1 wrote the length in **one byte** (`buffer[size++] = (char)heredoc->word.size`), and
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
room test to `size + 3 + sizeof(uint32_t) + word.size`. A word that does not fit (from 1,015
characters, with nothing else open) is not saved at all: `serialize` returns 0 and the state
restores as empty, which is what 0.23.1 already did for a word of 1,020 characters or more. So
words of 256 to 1,014 characters now round-trip, and 1,015 to 1,019 move from an abort to the
empty state. The `memcpy` is alignment-safe on every target, and the state stays within
`TREE_SITTER_SERIALIZATION_BUFFER_SIZE`.

## Known about the scanner

The heredoc's end word is kept in `char`s and compared with the lexer's full character, so a
heredoc whose word has a character outside ASCII (`<<'é'`) is never closed by a line that repeats
the word, in both engines and on every platform, now that the kernel compiles its C with a signed
`char` as the wasm build does (`docs/design/kernel-error-trees.md`, "Signed characters"). It is
the grammar's fault and known upstream:
[tree-sitter/tree-sitter-ruby issue 305](https://github.com/tree-sitter/tree-sitter-ruby/issues/305),
open since 2026-11-15 (a pull request with a fix, 309, was closed unmerged). Upstream's scanner at
its newest commit, `ad907a69`, is the vendored one byte for byte.

## Building it

The kernel compiles `parser.c` and `scanner.c` in `codegraph-kernel/build.rs` (`std c11` and
`-Wno-unused-value` as the tarball's own `bindings/rust/build.rs` does, the other vendored
grammars' flags, `-fsigned-char`, `-utf-8` for MSVC).

The wasm: tree-sitter-cli 0.25.10 and emsdk 4.0.4 (what the CLI's Docker fallback pins), on macOS
(Apple silicon). No `tree-sitter generate`.

```bash
curl -sL https://crates.io/api/v1/crates/tree-sitter-ruby/0.23.1/download -o ts-ruby-0.23.1.crate
tar xzf ts-ruby-0.23.1.crate && cd tree-sitter-ruby-0.23.1
git apply path/to/codegraph/docs/grammars/tree-sitter-ruby.patch   # src/scanner.c becomes ad907a69's
# with emsdk 4.0.4 active (emsdk_env), from the tarball's root (grammar.js, tree-sitter.json, src/):
npx --package tree-sitter-cli@0.25.10 tree-sitter build --wasm -o tree-sitter-ruby.wasm .
cp tree-sitter-ruby.wasm path/to/codegraph/src/extraction/wasm/
cp src/parser.c src/scanner.c path/to/codegraph/codegraph-kernel/grammars/ruby/
cp src/tree_sitter/*.h path/to/codegraph/codegraph-kernel/grammars/ruby/tree_sitter/
```

Two builds give the same bytes: sha256
`9d3e452753d7767495a48fd464fc73660268f725c901c21866acf9d8304ee3c0`, 2,106,313 bytes (the wasm it
replaces, 2,106,097 bytes, was built from the unpatched tarball with another emscripten). Every
table of the new wasm equals the old one's (read through web-tree-sitter: ABI 14, 5,989 states,
every node kind with its named and visible flags, every field, the supertypes, and every
next-state entry and lookahead set of every state), and so do those of the unpatched tarball
rebuilt with the same toolchain: only the scanner's code differs. A build is reproducible per
toolchain, not across them; prove a rebuild elsewhere by tables and trees, not by hash.

## Re-verify

- `git apply tree-sitter-ruby.patch` on the 0.23.1 tarball's `src/scanner.c` gives the vendored
  `scanner.c` (sha256 above); every other vendored file is the tarball's.
- `__tests__/kernel-grammar-parity.test.ts`: the kernel's and the wasm's ABI, node-kind and field
  tables are equal.
- `__tests__/ruby-heredoc-long-word.test.ts`: the texts that aborted (words of 256 to 1,019
  characters across the room test's edge, a half-typed `<<'SQL`, several openers on a line, one in
  a heredoc body's interpolation, LF and CRLF, one outside ASCII). The native extraction runs in a
  child process, which must exit 0; the reference must not throw, and a clean file after it must
  still extract; the native tree must be the wasm tree, and the two extractions equal.
- The trees did not move. Over every `.rb` and `.rake` file of 17 Ruby repositories (rails,
  discourse, ruby/ruby, truffleruby, sorbet, ruby/spec, rubocop and ten more; 47,644 files) and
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

When upstream releases a version that holds `ad907a69` (a tag after v0.23.1, and the crate of the
same version), the vendored copy and the patch can go: the kernel takes the crate again (`=` the
new version in `codegraph-kernel/Cargo.toml`, `tree_sitter_ruby::LANGUAGE` in `src/langs.rs`, the
`ruby` block out of `build.rs`), and the wasm is rebuilt from that release's tarball in the same
change, crate and wasm moving together as `kernel-grammar-parity.test.ts` demands. A release that
also regenerates `parser.c` (ABI 15, other tables) is a grammar bump with its own gates, not this
patch's removal.
