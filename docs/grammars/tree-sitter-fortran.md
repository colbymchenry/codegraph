# tree-sitter-fortran — provenance & rebuild

`src/extraction/wasm/tree-sitter-fortran.wasm` is built from
[stadelmanma/tree-sitter-fortran](https://github.com/stadelmanma/tree-sitter-fortran)
(MIT) at signed tag `v0.6.0`, commit `48593829df8a929bfe58528eedcf405171921005`
(2026-04-24, "Bump version to 0.6.0"), unpatched.

| file | sha256 (LF, as the tag has it) |
|---|---|
| `src/parser.c` | `2379275cc5e7f0e34258e36b63f4b6ef45d67cb8d02a4d7a68204ece0c53a230` |
| `src/scanner.c` | `84487995be2bdfeba996baa7c983affb8dd33d0c38faeaadaab7a4b1fda9aa7c` |
| `src/tree_sitter/parser.h` | `180b893c8734778fd32f372dfbc27bd6ad1cd2221f26150b31256ff6716320d2` |
| `src/tree_sitter/alloc.h` | `b29c1c9fb7cc82f58c84b376df1297d6e2737a1d655fd356db0859e3c29c2fea` |
| `src/tree_sitter/array.h` | `5bdf6ed1a78e3409fd443e085ca967a64c188a5d082aaf7f819bccd53a471c94` |
| `LICENSE` | `c0fc02a86ae2b179c4729694c523bbf42da674e5136ed8e12e3cb2f26556ea9f` |
| `tree-sitter-fortran.wasm` (vendored) | `81f02d26d51b11af9598eb502559ff54e78fd1d259b340e1d26d30d4de3e6984`, 6,590,866 bytes |

## Grammar details

- **Repository:** https://github.com/stadelmanma/tree-sitter-fortran
- **Version:** `v0.6.0` (`48593829df8a929bfe58528eedcf405171921005`)
- **License:** MIT
- **ABI / tables:** ABI 15 (`LANGUAGE_VERSION 15`, `STATE_COUNT 9251`, `SYMBOL_COUNT 672`, `ALIAS_COUNT 20`, `FIELD_COUNT 34`)
- **WASM imports:** `env.calloc`, `env.free`, `env.iswalnum`, `env.iswalpha`, `env.iswblank`, `env.iswspace`, `env.iswxdigit`, `env.__stack_pointer`, `env.__memory_base`, `env.__table_base`, `env.memory`, `env.__indirect_function_table` (all provided by `web-tree-sitter`).

## Rebuild

```bash
git clone https://github.com/stadelmanma/tree-sitter-fortran && cd tree-sitter-fortran
git checkout v0.6.0
npx -y tree-sitter-cli@0.25.10 build --wasm -o tree-sitter-fortran.wasm .
cp tree-sitter-fortran.wasm /path/to/codegraph/src/extraction/wasm/
```

`build --wasm` compiles the checked-in `src/parser.c` and `src/scanner.c` directly (it does not re-run `tree-sitter generate`). Run `__tests__/extraction.test.ts -t "Fortran"` and `__tests__/integration/fortran-pipeline.test.ts` after rebuilding.
