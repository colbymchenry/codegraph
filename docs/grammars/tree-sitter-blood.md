# tree-sitter-blood — provenance

`src/extraction/wasm/tree-sitter-blood.wasm` is built from
[anomalyco/tree-sitter-blood](https://github.com/anomalyco/tree-sitter-blood)
(MIT, version 0.1.0), the official grammar, at commit
`53868306130cb4039580b2d12bf9d57684f93ab8`. There is no patch.

- ABI: 15
- Size: 2,494,172 bytes
- sha256: `83b4f6479a3d728cc758f7a29b18bf5958cd3cd0fd309d6be3bc622d2bac6ed9`

## Rebuild

```bash
git clone https://github.com/anomalyco/tree-sitter-blood
cd tree-sitter-blood
git checkout 53868306130cb4039580b2d12bf9d57684f93ab8
npx -y tree-sitter-cli@0.26 build --wasm -o tree-sitter-blood.wasm .
```

The upstream `src/parser.c` is used as it is, so there is no `generate` step.
The CLI downloads its own wasi-sdk. The vendored file was built on macOS arm64.

Check a new build with
`node scripts/add-lang/check-grammar.mjs <wasm> <file.blood>`.

## Parse health

6,110 public files (anomalyco/blood at `932e591`, and four small repositories):
12 have a parse error.

## Known limits

The extractor corrects the first one. The others stay, because the error is
local and few files have it.

- **A closure after a call with no parentheses** (`xs.map { x => x.go() }`)
  parses as a name and a block beside it. `languages/blood.ts` joins them again.
  A `?` after such a closure is a parse error. The form `xs.all |x| x > 1` is
  not joined.
- **A block on the line after a call** (`let v = f("a")`, then a line with `{`)
  parses as the closure of that call. A name that the `let` binds has no known
  type in that block.
- **`fail` as a variable, with member calls on the next lines**
  ([#2042](https://github.com/anomalyco/blood/issues/2042)): the grammar reads
  the `fail` statement, so the receiver of the first call is unknown.
  The calls after the first one are lost. `fail made()` with `.with()` on the
  next line is right.
- **Prefixed strings**
  ([#2195](https://github.com/anomalyco/blood/issues/2195)): `sql"…"` in a
  `let` parses as the name `sql` and a string, and the calls in its `${…}` are
  found. As the value of a `match` arm it is a parse error.
- **A literal `${...}` in the name of a test** (also #2195) is a parse error.
  The declarations around the test are found.
- **Block strings** (`"""`) are one token. The extractor reads the names in them
  (`$NAME`, `${a.b}`). Calls in them are not found.
- **A call with only a trailing block** (`rows.with { r => r.len() }`) is a parse
  error as the value of a `match` arm, of a struct field, or in `${…}`. As a
  statement it parses, and so do `rows.with() { … }` and `{ rows.with { … } }`.
  The calls inside are mostly still found, some as references only.
- **Rarer forms** that are parse errors: a default for a type parameter
  (`struct Request<O, D = JsonReply<O>>`), type arguments on a variant
  (`Option.None<T>`), and the empty literal `.{}`.

One limit is of the extractor, not of the grammar: `.Variant` names no enum,
and it is recorded only when the type expected in its place is known. The
value of `break`, an item of a list with no declared type, a tuple built in
the head of a `match`, an error in a `catch` arm, and an argument whose type
is a type parameter give no reference.

[#2428](https://github.com/anomalyco/blood/issues/2428) is about the Rust
binding of the grammar. It has no effect here.
