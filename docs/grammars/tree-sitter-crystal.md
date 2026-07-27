# tree-sitter-crystal: provenance & rebuild

`src/extraction/wasm/tree-sitter-crystal.wasm` is built from
[crystal-lang-tools/tree-sitter-crystal](https://github.com/crystal-lang-tools/tree-sitter-crystal)
(MIT, Copyright (c) 2021 Gabriel Holodak) at main commit
`50ca9e6fcfb16a2cbcad59203cfd8ad650e25c49` (2025-10-11, "Merge pull request
#140 from crystal-lang-tools/keidax/0.25.10-update"), from the commit's
**checked-in** `src/parser.c`: no `tree-sitter generate`, no patch.

**The wasm is not committed with this change.** It is built from the pinned
source below (see [Rebuild](#rebuild)) and added to `src/extraction/wasm/` by
whoever builds it.

| file | sha256 (LF, as the commit has it) |
|---|---|
| `src/parser.c` | `dfc9cd97815feabeae329767560379b57dbc88c2ffe6485fff238ae23a7d69d3` |
| `src/scanner.c` | `88263ca609ef7c195829b6ac513727de0f22f25c88f2b8a05e224248567df032` |
| `src/unicode.c` | `62870f7ff29e7153d3eb74dabe4c2d7084374c8332b149c7cedfd9f88b5c6b43` |
| `src/tree_sitter/parser.h` | `180b893c8734778fd32f372dfbc27bd6ad1cd2221f26150b31256ff6716320d2` |
| `src/tree_sitter/alloc.h` | `b29c1c9fb7cc82f58c84b376df1297d6e2737a1d655fd356db0859e3c29c2fea` |
| `src/tree_sitter/array.h` | `5bdf6ed1a78e3409fd443e085ca967a64c188a5d082aaf7f819bccd53a471c94` |
| `LICENSE` | `d1e5e5f807a9e842c16a0b392d7dcc5542f9ed9163533fa7d9798f7289fa8547` |
| `tree-sitter-crystal.wasm` (built) | `502c25dafdbf047be120890253149903bd6a41a02a3d434ffad445ffbaf5f6fa`, 6,081,468 bytes |

`src/scanner.c` includes `src/unicode.c`, so the build needs both. The
checked-in `parser.c` is ABI 15 (`LANGUAGE_VERSION 15`), which is why nothing
is regenerated.

## Why 50ca9e6

The repository has no tags and no releases, and its `tree-sitter.json` still
says 0.0.1, so a commit is the only thing there is to pin. `50ca9e6` is the
head of `main` (checked 2026-12-02); the merge it names regenerated the parser
with tree-sitter 0.25.10, the version the wasm is built with here.

No published build of this source exists. npm has no `tree-sitter-crystal`
and no `@tree-sitter-grammars/tree-sitter-crystal`, and `tree-sitter-wasms`
does not ship the language. crates.io does have a `tree-sitter-crystal` 0.1.0,
but it is published from an unrelated repository
(`undivisible/tree-sitter-crystal`), not from this one, and is not used.

Crystal is **wasm-only**: the native extraction kernel has no Crystal
counterpart, so there is no crate revision to keep in step and
`codegraph-kernel` is untouched.

## Rebuild

```sh
git clone https://github.com/crystal-lang-tools/tree-sitter-crystal
cd tree-sitter-crystal
git checkout 50ca9e6fcfb16a2cbcad59203cfd8ad650e25c49
npx -p tree-sitter-cli@0.25.10 tree-sitter build --wasm -o tree-sitter-crystal.wasm .
cp tree-sitter-crystal.wasm <codegraph>/src/extraction/wasm/
```

`tree-sitter-cli` 0.25.10 compiles through Emscripten, and without a local
`emcc` it runs the `emscripten/emsdk:4.0.4` Docker image itself.

The build is reproducible: rebuilt on 2026-12-02 from a fresh checkout of the
commit (macOS arm64 host, the `emscripten/emsdk:4.0.4` image, `linux/amd64`),
the output is byte-identical to the reference wasm, sha256 and size as in the
table above. A different Emscripten release may not give the same bytes; in
that case compare the source hashes, not the wasm hash.

## Until the wasm is added

`crystal` is listed in `VENDORED_WASM_LANGS`, so the grammar is looked up in
`src/extraction/wasm/` and nowhere else. Without the file, measured on the
full suite:

- `npm run build` still passes: `scripts/check-ui-build.mjs` takes its list of
  grammars from `src/extraction/wasm/`, so a file that is not there is not
  expected in `dist/` either;
- 28 of the Crystal tests in `__tests__/extraction.test.ts` fail, the ones
  that parse Crystal source, and no other test in the suite changes result.
  With the wasm in place those 28 pass.
