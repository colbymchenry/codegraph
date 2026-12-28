# tree-sitter-bash — provenance

`src/extraction/wasm/tree-sitter-bash.wasm` is the prebuilt wasm shipped in the
[`tree-sitter-bash` 0.25.1 npm tarball](https://registry.npmjs.org/tree-sitter-bash/-/tree-sitter-bash-0.25.1.tgz)
(upstream [tree-sitter/tree-sitter-bash](https://github.com/tree-sitter/tree-sitter-bash),
MIT), byte for byte — no build, no patch.

| file | sha256 |
|---|---|
| `tree-sitter-bash.wasm` | `8292919c88a0f7d3fb31d0cd0253ca5a9531bc1ede82b0537f2c63dd8abe6a7a` (1,358,224 bytes) |
| `src/parser.c` | `0021866dd2a7fccdfc94fafdca7d9863a891b5577b9eacdde1b6030585d3e186` |
| `src/scanner.c` | `7cc25d70626f8939b35ecd504bf724e2001b817412aa29bceb4c4955a91558a9` |

## Why vendored

The `tree-sitter-wasms` 0.1.13 build (`tree-sitter-bash` ^0.20.5, ABI 14) imports
`env.isalpha`, which web-tree-sitter's runtime does not export. Parsing any
Bash file with a `case` statement calls it from the external scanner and throws
`TypeError: resolved is not a function`; every real repository had files fail to
parse. The 0.25.1 wasm is ABI 15, imports only symbols the runtime exports
(`calloc`, `free`, `malloc`, `realloc`, `memcpy`, `memset`, `strcmp`,
`__assert_fail`, `iswspace`, `iswalpha`, `iswalnum`), and passes
`scripts/add-lang/check-grammar.mjs` on real files from bats-core and the rest
of the validation set.

No native-kernel port yet; the kernel has no Bash extractor, so `.sh`/`.bash`
always route to the wasm parser.

## Rebuild / re-vendor

```bash
npm pack tree-sitter-bash@0.25.1
tar xzf tree-sitter-bash-0.25.1.tgz
cp package/tree-sitter-bash.wasm path/to/codegraph/src/extraction/wasm/
```

Re-verify with:

```bash
node scripts/add-lang/check-grammar.mjs bash path/to/real-script.sh 5
```
