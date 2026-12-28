# tree-sitter-slint — provenance and rebuild

The Slint grammar is sourced from the official
[slint-ui/tree-sitter-slint mirror](https://github.com/slint-ui/tree-sitter-slint/tree/0571ad2fddb0079bb5d0dc849a49ca872e21c954)
at commit `0571ad2fddb0079bb5d0dc849a49ca872e21c954`. Its
`tree-sitter.json` declares version 0.0.1; the exact commit, not that version
alone, identifies the source. The mirror commit records the Slint monorepo
grammar revision `5d235f5fbf237c74d18c1c6af4dd1821fe46acd0` and generator
Tree-sitter 0.27.3 (`a1e07467b9bcfffe154936c496450ef0f7c0e80a`).

The handwritten grammar, metadata and external nested-block-comment scanner are
included under `src/extraction/grammar-sources/slint/` with no modifications.
The generated parser and headers are recreated rather than vendored twice.
The official mirror's handwritten `grammar.js` and `src/scanner.c` carry MIT
SPDX identifiers and the SixtyFPS GmbH copyright; `LICENSE-MIT.txt` is the
mirror's MIT notice. The mirror's licensing note distinguishes generated
files from the handwritten grammar; `LICENSE-tree-sitter.txt` is the generator's
MIT license at the recorded commit. This is **not** a claim that the Slint
monorepo as a whole is MIT licensed.

| file | SHA-256 |
|---|---|
| `grammar.js` | `69aabe776f49dbf881e2dd1729a7f4a4479ebcb21bae6f64a15c478572b62b10` |
| `tree-sitter.json` | `f1ddbb4062d0db1a8d66c4d0437c422e502bbf39d5fd17811fef4b82673faba4` |
| `src/scanner.c` | `f9d43c743525aa9f58e793c728b81ff8eeadcdaa62e46580645253fb56f1427d` |
| `LICENSE-MIT.txt` | `b85dcd3e453d05982552c52b5fc9e0bdd6d23c6f8e844b984a88af32570b0cc0` |
| `LICENSE-tree-sitter.txt` | `c5cfb43042b6b72045f4ba997834d0a7786d2793d91680868b5815b39f14fc78` |
| `src/parser.c` (generated) | `7abd3432478f3eaa627cb766ee40c78d8c51ebaacff5a3d92fd40f788a982768` |
| `src/tree_sitter/parser.h` (generated) | `180b893c8734778fd32f372dfbc27bd6ad1cd2221f26150b31256ff6716320d2` |
| `tree-sitter-slint.wasm` (built) | `78a925305eaa2ac0a5f4d4ce2c5b338f67903bd8fd8ed750d38d6de5d3f6f58e` |

## Rebuild

The verified build used Linux x86-64, [Tree-sitter CLI 0.27.3](https://github.com/tree-sitter/tree-sitter/releases/tag/v0.27.3),
[WASI SDK 29.0](https://github.com/WebAssembly/wasi-sdk/releases/tag/wasi-sdk-29)
and Binaryen [version 132](https://github.com/WebAssembly/binaryen/releases/tag/version_132)
(the optimizer downloaded by the pinned CLI). From the CodeGraph root:

```sh
export TREE_SITTER_CLI=/absolute/path/to/tree-sitter
export TREE_SITTER_WASI_SDK_PATH=/absolute/path/to/wasi-sdk-29.0
bash scripts/add-lang/rebuild-slint-grammar.sh /tmp/tree-sitter-slint.wasm
cmp /tmp/tree-sitter-slint.wasm src/extraction/wasm/tree-sitter-slint.wasm
```

The script copies the vendored inputs to a temporary directory, regenerates ABI
15 with `tree-sitter generate --abi 15` and compiles both the parser and custom
scanner with `tree-sitter build --wasm`. No download of a prebuilt Slint parser
is required. The generated parser and header matched the mirror byte for byte.
A clean rebuild from the three vendored inputs matched the shipped wasm
(1,006,870 bytes) byte for byte with the toolchain above. Omitting the output
argument replaces the shipped wasm.

The runtime here is CodeGraph's locked `web-tree-sitter` 0.25.10, not the CLI's
runtime. The grammar health check parsed a sample containing nested comments,
modern inheritance and a body-level `implement` statement 20 times alongside
29 other grammars; the approximately 1 MiB sample also parsed cleanly.
Use `node scripts/add-lang/check-grammar.mjs slint path/to/sample.slint` and
the Slint extraction tests after changing the grammar.

Slint is currently routed through the TypeScript extractor and WASM parser;
this change does not add a native Rust kernel language or claim native parity.
