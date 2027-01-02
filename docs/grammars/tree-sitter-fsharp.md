# tree-sitter-fsharp.wasm — provenance, the patch & rebuild

`src/extraction/wasm/tree-sitter-fsharp.wasm` is the `fsharp` grammar of
[ionide/tree-sitter-fsharp](https://github.com/ionide/tree-sitter-fsharp), the
maintained fork of `microsoft/tree-sitter-fsharp`, at tag `0.3.12` with
`tree-sitter-fsharp.patch` applied to `fsharp/grammar.js` and
`common/scanner.h` ("What the patch fixes" below).

| | |
|---|---|
| Source | https://github.com/ionide/tree-sitter-fsharp |
| Version | tag `0.3.12`, commit `aefd0c8741bdf3aeb827a228aa4a996a6536697e` (2026-09-12) |
| License | MIT — `Copyright (c) 2023 Nikolaj Sidorenco` (the repository's `LICENSE`) |
| Grammar | `fsharp/` (the repository's `tree-sitter.json` lists `fsharp` and `fsharp_signature`; only `fsharp` is built) |
| Toolchain | `tree-sitter-cli` 0.27.0, the version the tag's `package-lock.json` pins; `build --wasm` fetches its own wasi-sdk clang and binaryen `wasm-opt` (version_132) |
| ABI | 15 |
| `wasm` SHA-256 | `ee3c53d2a2b97b853c647230551a82e779c9057fcef48b695e6f3b9bf0c41e93` (18,156,228 bytes) |

Input sources:

| file | sha256 at the tag | as built |
|---|---|---|
| `fsharp/src/parser.c` | `c1818692b883636a992d7648023c29cda96d3af0ebe798bca6b7ec6d31b9f45c` | `4caddbdbd18143733df72cb85dd364178175f70a0712990aa068a3931bf77181` (regenerated from the patched `grammar.js`) |
| `fsharp/src/scanner.c` | `4e53e98f5f32715abf2ecee72f4ad9cee23fe040e0930215b196aed1a5956646` | unchanged |
| `common/scanner.h` | `5e14db207730d34e7f054df0afbb294f8798c9b8214734df025b239ef41e7592` | `df7cc74043ca602a8a7ea44fbb7806e18d83e148c8ffa57ecb17ff839019dc6f` (patched) |

The build below reproduces the vendored wasm byte for byte on Windows x64,
where it was built. The toolchain gives other bytes for the same sources on
Linux x86_64. There (`node:22-trixie`) the tag without the patch builds
`ff1a9273…f7b7` (11,430,318 bytes), the binary the release attaches as
`tree-sitter-fsharp.wasm`.

## What the patch fixes

Places where 0.3.12 reads valid F# wrongly: some as an error that takes the
rest of a declaration or of a file with it, some as a tree without an error
that says something else than the code does. Each was written as the smallest
program that shows it, checked with the F# compiler (`dotnet fsi`, SDK 10),
and reads without an error node now.

**Rules of a `match`, `function` and `try … with`**

- Several rules on one line: `match c with A r -> 1 | B p -> 2` came back as
  one rule whose result is `1 | B p -> 2`, with `|` and `->` as operators
  and no error node, so every rule after the first was lost. F# has no `|`
  operator: a `|` on a rule's line starts the next rule.
- `try h () finally drain t` on one line read `finally` as an argument of
  `h`, which inside a rule or a lambda ended the module there.
- Rules without a leading bar written left of the keyword, a first rule on the
  line of `with`, rules deeper than their `try`, a bar one column off its
  siblings, and a `|` at the column of the rule body above it, which belongs
  to the enclosing `match`.
- `let f (x: float[,]) : float[,,,] = x` declares the function `f`, with
  a parameter and a result type. Unpatched, it binds a value to the pattern
  `f (x: float[,])`, a case applied to an argument.
- A pattern with `::` groups to the right and tighter than a comma:
  `a, b :: c` is `a, (b :: c)` and `a :: b :: rest` is `a :: (b :: rest)`,
  with a case applied to its argument (`Some a :: rest`) one item of it.
  Unpatched, they are `(a, b) :: c` and `(a :: b) :: rest`, without an
  error node.

**Blocks and the offside rule**

- A comment left of the block it is written in, before a block's first line or
  between rules; a comment after the `=` of a union, record, class, interface,
  struct, enum, delegate or abbreviation.
- A line that starts with an operator after a whole `match`, `if … else`,
  `try … with`, lambda or `function` applies to that expression, and one
  after a `let` further left than the value ends the `let`.
- `lazy` and `assert` followed by a block on the next lines.
- An assignment continued on the next line, a sequence of lines in
  parentheses, `for _ in …`, `for … to` inside a computation expression, a
  member after a computation expression, `while … do` over a `match`.
- Members after `struct … end` and `class … end`.
- A line that starts with `@` after a `match` or an `if … else` closes the
  blocks above it: the `let` it ends was left open, and the lines after it
  were read inside it.
- A type after `and` whose primary constructor or access modifier is written
  on the lines below its name.

- A block that starts at column 256 or past it. The scanner kept a block's
  column in one byte, so the block closed the ones around it and declarations
  were lost; it keeps two.

**Types**

- Nullable reference types: `string | null` as a result, a parameter, a
  field, a type argument, in a type test and in an abbreviation.
- A cast to a generic, postfix, function or tuple type; type arguments on a
  static call (`T<int>.Make`); `'T.Name` for a static member of a type
  variable; a number as a type argument; a generic abbreviation on several
  lines.
- A type declared inside a generic one: `Shelf<int>.Slot`,
  `Shelf<int>.Pair<string>`, `Shelf<int>.Row.Cell`, in an annotation, a result,
  a type test, a cast, a type argument and before `list`. Unpatched, the name
  after the `>` is an error and the type is lost.
- Statically resolved type parameters: `(^T : (static member Name : …) x)`
  calls in every spelling, constraints with `and`, backticked type variables.
- Inline IL (`(# "ceq" a b : bool #)`).
- A unit of measure that only divides: `float</s>`, `2.0</s>`. Unpatched, the
  `/` is an error.

**Expressions**

- `xs[i]`, an index written without a dot, is an `index_expression` like
  `xs.[i]`: `xs[0].Name` reads a member of the item, and `f [ 1 ]`, with a
  blank, stays an application to a list. Unpatched, `xs[0].Name` is `xs`
  applied to `[0].Name`.
- `m.[0, *]`, `m.[i, 1..]`: an item written before a range between the
  brackets is an expression of its own beside the ranges. Unpatched, the item
  and its comma are an error.
- `xs.[^1]`, `xs.[1..^1]`: an index counted from the end is a `from_end` of
  what it counts, alone or as a bound of a range. Unpatched, the `^` is an
  error.
- `1e3`, `2.5E10`, `1e3f`, `1.0e3M`: a number whose exponent is written
  without a sign is one number. Unpatched, it is the number before the `e`
  applied to the name `e3`, with no error to show for it.
- `doc?title`, a member read by name through the `(?)` operator, is a
  `dynamic_expression` of its target and its member: `doc?title.AsText()`
  calls `AsText` on what `doc?title` gives. Unpatched, `?` is an operator
  between `doc` and `title.AsText()`. A `?` alone before a name stays an
  optional argument (`M(?size = given)`), and `?>=`, `?+` stay operators.
- `~~~x` is one prefix operator on `x`. Unpatched, it is three `~`
  operators, each on the expression of the next.
- `f -x y`, with a blank before the operator and none after it, passes
  `-x` and `y` to `f`, as the compiler's lexer makes `+`, `-`, `%`, `%%`,
  `&` and `&&` a prefix there: `min diff -d`, `Ok -x`, `<@ f %x %y @>`.
  Unpatched, it is `f - x` applied to `y`. `x - y` and `x-y` stay a
  subtraction. At the start of a line such an operator is an argument of
  the line above where its line is deeper, and the next item of the block
  where it stands at the block's column; unpatched, both are a subtraction
  from the line above.
- `f x ()` passes `f` two arguments, and only a unit written tight
  (`f x()`) is what `x` is applied to. Unpatched, both are `f (x ())`.
  A unit passed after a blank is a `const`, as any other constant argument
  is.
- `$$"""{ "id": {{id}} }"""`, a string whose holes take as many braces as it
  has dollars, with text after its last hole or without a hole at all: fewer
  braces are text, and of a longer run the last ones open the hole. A hole may
  have blanks or lines before its closing braces. Unpatched, only a string that
  ends right after a hole is read, and any other takes the rest of the file
  with it.
- A member called through a constraint takes all that is written after the
  member: in `((^a or ^b): (static member Join: _ * _ -> _) x, y)` the
  argument is the tuple `x, y`. Unpatched, the call took `x` and was itself
  the first item of a tuple with `y`.

**Declarations**

- Attributes written after the keyword (`module [<AutoOpen>] M`,
  `let [<Literal>] X`, `type [<Struct>] T`, `exception [<…>] E`).
- `extern` declarations with access, attributes and pointer types.
- A union whose first case is on the line of `=`.
- An active pattern written with blanks inside its parentheses
  (`( |Positive|_| )`, `(| A | B |)`).
- An abstract member named by an operator (`abstract ( ++ ): string -> string`),
  which took the declaration after the type into it.
- `{ 1 .. 10 }`, a sequence in braces without a builder; `1f`, a
  `float32` without a decimal point; `[|1. .. 3.|]`, a number ending in a
  point before `|]`.

**Directives and comments**

- `#nowarn`, `#warnon`, `#time`, `#load` and any other directive inside a
  module, a type, a rule, a list, a record or a computation expression, with
  identifiers or strings as arguments; `#line 5 "a.fs"` and `# 5 "a.fs"`.
- `#if` before the `module` or `namespace` line of a file.
- A string inside a block comment hides `*)` and `(*`, as the F# lexer reads
  it: `(* "*)" *)` is one comment. `(*)` in a comment is the operator's name.

**The time a long line takes**

- Tree-sitter finds a column by reading the line again from its start, and the
  scanner asked for one at nearly every token, so a line cost its length times
  the number of its tokens: 6,000 numbers on one line took 6.7 seconds, longer
  ones ran out of the time a file is given and left it without symbols. The
  scanner asks only where a block opens on the line, or a word there is an
  `else` or `elif`: the same line takes 0.03 seconds, and 1,053 F# files of
  ordinary code are parsed in 23 seconds instead of 77, into the same trees. Items that each open a block of
  their own (`(1, 2)`, `{ A = 1 }`, `[| 1 |]`, `f(1)`) still cost the square
  of the line's length: 3,000 tuples on one line take 1.6 seconds.

Measured over the 652 F# files (209,343 lines) of Argu, Expecto, FParsec,
FSharp.Control.AsyncSeq, FSharpPlus, FSharpx.Collections and
FsToolkit.ErrorHandling, each `#if` branch parsed on its own:

| | files with an error | lines inside error nodes | files whose `namespace`/`module` header is lost |
|---|---|---|---|
| 0.3.12 | 63 | 4,788 | 6 |
| upstream `2e040fe` | 51 | 3,113 | 5 |
| 0.3.12 with the patch | 0 | 0 | 0 |

Of the grammar's own 582 corpus tests the patched grammar fails fifteen,
each for an expected tree that is one of the misreadings above: `pipe into
function expression` (`Some c | _ -> None` as two operators), twelve
that expect `xs[i]` as an application to a list (`index expression`,
`dot expression`, `list index with slice ranges` and the like), and
`multidimensional array types`, which expects `let f (x: float[,]) : float[,,,] = x`
as a value bound to the pattern `f (x: float[,])` and not as a function
with a result type. The fifteenth, `let-in whose body ends in an if, a match
or a lambda`, expects the unit of `f ()` as a node of its own, where it is
now the `const` any other constant argument is.

Not held against the compiler: a directive written with a blank after the
hash other than a line directive (`# nowarn "40"`, `# light`). They parse as
directives.

`tree-sitter-wasms` ships no F# grammar, so there is nothing to resolve it from
at install time; the file has to live in the repository like the other vendored
grammars.

The file is large (18.2 MB) because the F# parser tables are. It is loaded only
for a project that has F# in it: a `.fsx` file, or a `.fs` file whose head is
F# (see "Telling F# from GLSL and Forth" below).

The tag also has a `fsharp_signature` grammar (2.7 MB) for `.fsi` signature
files; it is not vendored. The main grammar mis-parses `val` declarations, so
`.fsi` files are not indexed — every symbol they declare is in the `.fs` anyway.

## Rebuild / update

```bash
git clone https://github.com/ionide/tree-sitter-fsharp
cd tree-sitter-fsharp
git checkout aefd0c8741bdf3aeb827a228aa4a996a6536697e   # tag 0.3.12
npm install --no-save tree-sitter-cli@0.27.0
patch -p1 < path/to/codegraph/docs/grammars/tree-sitter-fsharp.patch
(cd fsharp && npx tree-sitter generate)  # parser.c from the patched grammar.js
npx tree-sitter build --wasm fsharp      # writes ./tree-sitter-fsharp.wasm
sha256sum tree-sitter-fsharp.wasm        # ee3c53d2…1e93
cp tree-sitter-fsharp.wasm path/to/codegraph/src/extraction/wasm/
```

No emscripten or Docker is needed: tree-sitter-cli 0.26+ downloads wasi-sdk
into `~/.cache/tree-sitter` on first use.

To move to a newer release, check out its tag, use the `tree-sitter-cli`
version its `package-lock.json` pins, apply what is left of the patch (a
release that fixes one of the places above needs that part no longer; `2e040fe`
moved the scanner, so the hunks need placing by hand), rebuild, update the tables
above and run the health check:

```bash
node scripts/add-lang/check-grammar.mjs src/extraction/wasm/tree-sitter-fsharp.wasm <sample.fs>
```

(0.3.12 parses 20 of 20 runs clean in the shared multi-grammar runtime.) Then
run the F# suites: `npx vitest run __tests__/extraction.test.ts -t "F#"`,
`__tests__/fsharp-scope.test.ts` and `__tests__/fsharp-lexical-scope.test.ts`.

## Telling F# from GLSL and Forth

`.fs` is also the usual extension for GLSL fragment shaders (`shader.vs` /
`shader.fs`) and for Forth. A `.fs` file is still discovered by its extension,
like any other, but where its bytes are read for indexing, the first 32 KB are
checked (`isForeignToExtension`, the same gate that skips an MPEG transport
stream named `.ts`, #1910): a file that does not read as F# is skipped —
counted as skipped, never stored, never parsed — and an indexed F# file that
turns into one is dropped on the next sync. Discovery opens no file. The
grammar preload reads `.fs` heads only up to the first F# file, so a shader or
Forth repository never loads the 18.2 MB grammar. `.fsx` (F# script) has no
such clash and is always F#.

A `.fs` file is F# unless it says otherwise:

1. a line only F# writes decides for F#: a `namespace` or `module`
   declaration, an `open` of a namespace, a `let` binding, a `type` definition,
   a `[<Attribute>]`, or a script directive like `#r "…"`. A GLSL line beside one
   is a shader kept in an F# string, unless it is a directive F# does not have
   (`#version`, `#extension`, `#define`, `#undef`, `#ifdef`, `#ifndef`,
   `#pragma`, `#include`) outside F#'s strings and comments: then the file is a
   shader, and the F# line stands in a comment of it;
2. otherwise a GLSL line decides against it: `#version`, `#define`, `#ifdef`,
   `precision mediump float`, `uniform` / `varying` / `attribute` declarations,
   `layout(location = …)`, `in` / `out` declarations like `in vec2 uv;`,
   `void main(`, or a C-style function or variable that names its type first
   (`vec3 shade(vec3 n, vec3 l) {`, `const float k = 0.5;`) — an include of
   helper functions has nothing else — a C block comment (`/* … */`: F#
   starts no line with `/`), or a vector or matrix constructor (`vec4(1.0)`,
   `mat3(…)`), which F# does not have;
3. otherwise a Forth line does: a `\ ` comment at the start of a line, a colon
   definition (`: square dup * ;`, or `: name` with a later line closed by `;`),
   a stack comment (`( n -- f )`), `require x.fs`, a base switch alone on its
   line (`hex`), or two numbers before a word (`20 1 oprrnnn`), where F# needs a
   comma or a semicolon;
4. otherwise it is F#: the last file of a program may hold nothing but
   expressions, like the `Program.fs` of `dotnet new console -lang F#`
   (`printfn "Hello from F#"`). A file of nothing but comments is not indexed:
   there is nothing in it.

Forth's `type` is a word that prints a string, never followed by a name and
`=`, and neither GLSL nor Forth writes a line of the first kind.

Measured: all 432 `.fs` files with code in FSharp.Data, Giraffe and Paket read
as F#; none of LearnOpenGL's 158 shaders or gforth's 546 Forth files do.

The answer depends only on the file's own bytes, so a full index, a sync of one
edited file and a fresh re-index agree. A project can always decide for itself
in `codegraph.json`: `{ "extensions": { ".fs": "fsharp" } }` indexes every
`.fs` file as F#, and that mapping is never second-guessed.
