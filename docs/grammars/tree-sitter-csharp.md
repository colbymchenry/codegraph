# tree-sitter-c_sharp — provenance & the dereference and assignment patch

The kernel's vendored C (`codegraph-kernel/grammars/csharp/`) and
`src/extraction/wasm/tree-sitter-c_sharp.wasm` are built from the same files: the
[tree-sitter/tree-sitter-c-sharp](https://github.com/tree-sitter/tree-sitter-c-sharp) (MIT) **0.23.5
crates.io tarball** (tag `v0.23.5`, commit `cac6d5fb`), with `tree-sitter-csharp.patch` applied to its
`grammar.js` and `parser.c` generated again.

| file | the 0.23.5 tarball | as vendored |
|---|---|---|
| `grammar.js` | `f8987de3258e79dad5a7134ba4e1202271f2a8f53e13ec8ddcfb82a9168ff0ff` | not vendored; patched: `8a1417d90f1f1034a05d6d5a8285418a0203ce17c92659900cb0beff8a8328db` |
| `src/parser.c` | `0a2651e49de7c7237c535c41a132a7ec0424da79d12f197f1df3edd7d6ea4427` | `7640f8cb0db5c3c00856122a3e080ce556ee6335cf0e17c6392b0d9553d68a39` |
| `src/scanner.c` | `00920daa0fdf3050d441475e8effe996b60ee8acc1bdbcbbc4c83d56a6987705` | unchanged |
| `src/tree_sitter/alloc.h` | `b29c1c9fb7cc82f58c84b376df1297d6e2737a1d655fd356db0859e3c29c2fea` | unchanged |
| `src/tree_sitter/array.h` | `31e60a1bff6f715afacce03b5b70efe42b58371b4f9595dd4af52a577ff9608c` | unchanged |
| `src/tree_sitter/parser.h` | `180b893c8734778fd32f372dfbc27bd6ad1cd2221f26150b31256ff6716320d2` | unchanged |
| `LICENSE` | `778fb7d63b8c1844da315648c02f325c4713a6f4a5d19644fd413421422776d3` | unchanged |

(sha256 of the files with LF line endings.) ABI 15 and the same node kinds and fields as before; 8,447
parse states instead of 8,053. The kernel took the grammar from the crate until this change, and a
crate cannot be patched, so the dependency is gone.

## What the patch fixes

C# takes any unary expression after `*`. 0.23.5 took an lvalue only, so these did not parse:

```csharp
x = *(p + 1);   *(p + 1) = x;   x = *(int*)p;   x = *((int*)p);
*p++ = *q++;    x = *++p;       *Next(p) = x;   x = *checked(p + 1);
```

Nor did an assignment to what a call returns by reference: 0.23.5 had `F(ref x, i) = v` as an error
and `a.F(i) = v` as the declaration of a tuple of the type `a.F`.

```csharp
Unsafe.Add(ref x, i) = v;   cells.At(i) += v;
```

An error in one method can cost more than that method. FParsec's `CharStream.cs` (3,900 lines) came
back as one `ERROR` with no `CharStream` class in it; now the class has its 179 members.

The patch, part by part:

- **The operand** (`pointerOperand`) is an lvalue, a parenthesized expression, a call, `p++` / `p--`,
  `checked(…)`, `++p` / `--p` / `&x`, or a cast to a pointer type. They are listed because
  `$.expression` would take the assignment in `*p = x` for the operand.
- **An access after the operand belongs to it.** 0.23.5 read `*a.F(p)` as `(*a).F(p)` and `*p++` as
  `(*p)++`. A call, an index, a member access and `++` / `--` now accept an lvalue, which lets them
  continue after `*`.
- **`(a) * b` multiplies.** 0.23.5 read it as `b` dereferenced and cast to `a`. With more operands
  allowed, `(a) * (b + 1)` would have followed, so a dereference now has a negative dynamic
  precedence: a cast of one wins only where nothing else parses, as in `(int)*p`.
- **A call can be assigned to.** The left side of an assignment is an lvalue or a call.

Upstream reads the same code since 0.25.1, in a grammar that also changed much else (other node
kinds for comments and directives, C# 14 and 15 syntax).

## Building it

The kernel compiles `parser.c` and `scanner.c` in `codegraph-kernel/build.rs`. The wasm:
tree-sitter-cli 0.25.10 with its Docker fallback (emscripten 4.0.4).

```bash
curl -sL https://crates.io/api/v1/crates/tree-sitter-c-sharp/0.23.5/download | tar xz
cp -r tree-sitter-c-sharp-0.23.5 upstream && cd tree-sitter-c-sharp-0.23.5
git apply path/to/codegraph/docs/grammars/tree-sitter-csharp.patch
npx --package tree-sitter-cli@0.25.10 tree-sitter generate --abi 15
cp ../upstream/src/tree_sitter/*.h src/tree_sitter/   # generate writes its own, older array.h
npx --package tree-sitter-cli@0.25.10 tree-sitter build --wasm --docker -o tree-sitter-c_sharp.wasm .
cp tree-sitter-c_sharp.wasm path/to/codegraph/src/extraction/wasm/
cp LICENSE src/parser.c src/scanner.c path/to/codegraph/codegraph-kernel/grammars/csharp/
cp src/tree_sitter/*.h path/to/codegraph/codegraph-kernel/grammars/csharp/tree_sitter/
```

Without the patch the same `generate` gives the tarball's `parser.c`, but for the version in its first
line. Two builds of the wasm give the same bytes: sha256
`ec6439e60e46f96ab1f470ddb2632e623dd6769256b60e4800470a06f65b488e`, 5,706,801 bytes.

## Re-verify

- `__tests__/csharp-pointer-dereference.test.ts`: the forms above, read by both parsers.
- `__tests__/kernel-grammar-parity.test.ts`: the kernel's and the wasm's tables are equal.
- Trees of the shipped wasm against the patched one, over every `.cs` file of six repositories (8,320
  files: ImageSharp, jellyfin, Newtonsoft.Json, MessagePack-CSharp, serilog, terrafx) and of FParsec
  (20): the files with an error go from 390 to 174, and no file has more errors than before. The graphs of
  all seven were compared whole: three are the same, and what the other four lost is false links and
  links that now start from the right method.

## When the patch can go

When the kernel and the wasm move to an upstream release with the change (0.25.1 or later). That is a
grammar bump with its own gates: its trees differ from 0.23.5's in much more than this.
