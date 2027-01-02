# tree-sitter-rattle — provenance

`src/extraction/wasm/tree-sitter-rattle.wasm` is built from
[IVRZ-da/tree-sitter-rattle](https://github.com/IVRZ-da/tree-sitter-rattle) (MIT)
at commit `a28735bae1ce7c872dfdf1955f9fb46f7e5794b5` (2026-12-21, "chore(release):
0.1.7"), from the generated `src/` the commit has checked in. There is no patch.
It extends tree-sitter-rust with contract clauses, ghost items and `asm fn`; its
`LICENSE` and `NOTICE` name tree-sitter-rust's authors beside its own.

The commit is named rather than a tag: on 2027-01-01 the repository's tags
`v0.1.4` to `v0.1.8` all pointed at one later commit, `6f8816a2` (0.1.8).

| file | sha256 (LF, as the commit has it) |
|---|---|
| `src/parser.c` (ABI 15) | `30c7c6b238ff43950be26c0c66353408ce460d2a92e474c8dc2a6c22effec3a8` |
| `src/scanner.c` | `2a43c47fd657b8de5f7b8ce4b652b3070182541a3af57893c34b86e13ba67923` |
| `src/tree_sitter/parser.h` | `180b893c8734778fd32f372dfbc27bd6ad1cd2221f26150b31256ff6716320d2` |
| `src/tree_sitter/alloc.h` | `b29c1c9fb7cc82f58c84b376df1297d6e2737a1d655fd356db0859e3c29c2fea` |
| `src/tree_sitter/array.h` | `e6484bb392134f733f803f2a14fef591b40010308ba39e23d64c71e5b70dff82` |
| `LICENSE` | `31d5b6f4243d5c7c6e1c4ebbbb9f6407bd1457a08bcc4f706521710341acba36` |
| `tree-sitter-rattle.wasm` (built) | `b74ae51d35c5b2a5b6ae734c8b0fa664c90cb89fc2b6d91fb474ed267865c2ef`, 1,672,216 bytes |

The native kernel does not read Rattle, so there is no C to vendor for it.

## Building

With tree-sitter-cli 0.26.7, which fetches the wasi-sdk it compiles with (29.0):

```sh
git clone https://github.com/IVRZ-da/tree-sitter-rattle
cd tree-sitter-rattle
git checkout a28735bae1ce7c872dfdf1955f9fb46f7e5794b5
npx tree-sitter-cli@0.26.7 build --wasm -o tree-sitter-rattle.wasm .
```

That gives the vendored file byte for byte (checked on Linux x64). The output's
name is part of the file, so built under another name its sha256 differs. Do not
run `generate` first: the checked-in parser is the one that is vendored.
