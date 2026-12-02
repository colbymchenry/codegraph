# The native kernel reads a tree with errors itself

**Status:** the mechanism is in every walker; Python and Java use it (policy
`All`); every other language still defers a tree with an error (policy
`Defer`). This document is the design, the evidence, and the recipe for
moving one more language over.

## Why

Every walker of `codegraph-kernel` used to return `defer:` for a file whose parse
tree had an error, and the TypeScript reference (`src/extraction/tree-sitter.ts`,
parsing with the wasm grammar) extracted the file instead. The reason
(migration plan §0a "Traps", §4b): tree-sitter's error recovery weighs what it
skips in bytes, web-tree-sitter hands the grammar UTF-16 while the kernel parsed
UTF-8, and the two encodings build different trees for some broken files.

The fallback costs a deferring file two parses, keeps the TypeScript walkers
alive, and is why four languages are not routed by default. A native parse of
the same text **as UTF-16** builds the reference's own tree, so the kernel can
read it.

## The mechanism (`codegraph-kernel/src/tree.rs`)

Every walker gets its tree from one entry, `tree::parse(parser, source,
language)` (or `tree::parse_stopping_in_error` for the two walkers whose parse
stops early, Objective-C and COBOL). It parses UTF-8 through `parse_budget`
exactly as before. Then, by the language's policy:

- `Defer`: a tree with an error returns the walker's own `defer:` error, the
  same bytes as before (`tree::DEFER_ERRORS`, and Objective-C's "parse in error"
  message for a parse it stopped).
- `Ascii`: an all-ASCII text with an error is parsed again as UTF-16 and that
  tree is handed back; a text with any character outside ASCII defers as under
  `Defer`.
- `All`: a text with an error is parsed again as UTF-16 and that tree is handed
  back.

Under `Ascii` and `All` the UTF-8 parse only has to say whether the tree is
clean, so it stops as soon as it is sure to hold an error
(`parse_budget::parse_unless_in_error`: every version of the parse is in error).
A clean file takes exactly the path it took before and its UTF-8 tree is walked.
A UTF-16 tree that comes out clean (the two encodings disagree on whether there
is an error) is walked like any other.

Both parses run under the extraction's one deadline (`parse_budget::with_budget`):
the UTF-16 parse gets what the UTF-8 one left, and past the deadline the result
is the usual `timeout:` error.

**Trap paid for:** a parse its progress callback stopped is *resumed* by the
parser's next parse unless the parser is reset. `tree::reparse_utf16` calls
`parser.reset()` first; without it the UTF-16 parse carried on the stopped
UTF-8 one. (`parseWithinBudget` in TypeScript resets for the same reason.)

### Reading a UTF-16 tree with UTF-8 offsets

The walkers index `&str` source by UTF-8 byte offsets and compute UTF-16
columns with `textutil::col16`. So `tree::Node` and `tree::TreeCursor` wrap
tree-sitter's with the same methods and signatures (`kind`, `child_by_field_name`,
`named_children(&mut cursor)`, `start_position`, `byte_range`, `walk`, …), and a
walker only changes its import line. Over a UTF-8 tree each method passes
straight through. Over a UTF-16 tree:

- `start_byte` / `end_byte` / `byte_range` return UTF-8 byte offsets into the
  walker's text;
- `start_position` / `end_position` return the row and the column in UTF-8
  bytes from the line's start (the line's start is the point's offset less its
  UTF-16 column, translated);
- the methods that take an offset (`descendant_for_byte_range`,
  `first_child_for_byte`, a cursor's `goto_first_child_for_byte`) translate it
  the other way.

Equality, hashing and `id()` are the wrapped node's.

**The table (`Utf16Map`)** is built once per file when a UTF-16 tree is parsed,
never per call. An all-ASCII text has none (offsets are halved). Otherwise it is
dense: the UTF-8 offset of every UTF-16 code unit, a `u32` each. Measured
against a sparse table (one entry per character outside ASCII, a binary search
per lookup) on a 1 MB Python text half outside ASCII: four million lookups took
3.6 ms dense against 127–139 ms sparse, for 3.0 MB of table against 1.9 MB.
The walkers ask for offsets several times per node; four bytes per unit is less
than tree-sitter's own tree. Translating an offset back (`to16`) is a binary
search over the same table; only the few methods that take an offset need it.

**Node boundaries fall on whole characters.** tree-sitter's UTF-16 decoder reads
a surrogate pair as one code point and its lexer advances by whole code points;
a Rust `String` holds no lone surrogate. So every offset of a UTF-16 tree is the
start of a character or the end of the text, and the translated offsets are
character boundaries of the `&str`. `tree::tests::boundaries_fall_on_characters`
checks it over astral characters, a BOM, CRLF, a lone CR, U+2028 and combining
marks, in trees with errors, for six grammars, and compares the translated
columns with tree-sitter's own.

**The clean path.** `Node` carries the table as an `Option<&Utf16Map>` (one
word); a UTF-8 tree's offsets are one predictable branch. Measured below
(Results for Python, Speed): the clean path is about 1% slower on whole
repositories (0.9 to 2.0% over five rounds), at or under the 2% bar.

## The panic guard (`codegraph-kernel/src/panic_guard.rs`)

A Rust panic that reached the napi boundary aborted the whole Node process
(`fatal runtime error: failed to initiate panic`, exit 134): nothing above the
addon's frames can catch it. On a tree with an error, a missing child, an empty
name or a zero-width node is routine, so `extract_file` and `cfnptr_scan_files`
now run under `panic_guard::catch` (`std::panic::catch_unwind`). A panic comes
back as `Err("kernel panic: <what> at <file>:<line>")`, a message that never
contains `defer:` and never starts with `timeout:`: the TypeScript side treats it
as a kernel failure, writes its one warning per language and hands the file to
the reference. The process lives and the next file extracts. A panic in the
cFnPtr scan throws to its caller in `c-fnptr-synthesizer.ts`, which writes one
warning (`[codegraph-kernel] cFnPtr scan failed (…) — falling back to the JS
sweep`), forgets what the scan's earlier batches merged, and takes its JS
sweep over every file, as it does without a kernel.

The default panic hook would print every panic to stderr; an MCP server keeps
stderr for its own messages. The hook installed by `panic_guard` prints nothing
for a panic inside `catch` (it keeps the location and message for the error
instead) and passes any other panic to the previous hook.

What an unwinding walk leaves behind: the deadline is restored by
`parse_budget`'s `Drop`; `stack::run_guarded` now restores the arena budget and
the stack threshold in a `Drop` too (a walk that passed its arena budget sets
the threshold above every stack pointer), so the next extraction on the thread,
and a direct walker call after it, start as on a fresh thread.

## Test support exports

Four `debug*` exports exist for tests only (the `cfnptrStripC` precedent):

- `debugTree(language, content, encoding, budgetMs)`: the native tree as one line
  per node in pre-order, `depth field kind row:col-row:col flags`, columns in
  UTF-16 units, the line web-tree-sitter's cursor gives. `encoding`: `utf8`,
  `utf16` (read through the walkers' node wrapper, so a dump equal to the wasm
  dump checks the translation too), `utf16-raw` (columns straight from
  tree-sitter, which tells a translation fault from a tree that differs) and
  `policy` (as `extractFile` parses it). A node whose translated offset and
  point disagree is marked `!`.
- `debugPanic(kind, budgetMs)`: a real panic (an index out of bounds, a string
  sliced past its end, an `expect` on nothing, a panic deep in a recursion after
  the arena budget was passed) raised inside the same guards `extractFile`
  runs a walker under.
- `debugSetErrorTreePolicy(language, policy?)` / `debugErrorTreePolicy(language)`:
  set or read a language's policy **on the calling thread only**. This is how a
  test exercises `Ascii`, which no language ships with, without changing what
  any other thread (another test file's worker) extracts.

## The evidence

**Trees.** A native UTF-16 parse against the wasm parse, node for node (kind,
field, start and end in UTF-16 columns, named / missing / error / has-error /
extra flags), for every language id of the kernel: one real repository each
(up to 150 files of a language, files over 600 KB left out), each file as
written and three damaged copies (one random edit each: characters or spans
dropped, a stray token or a character outside ASCII inserted, a line dropped,
a span repeated; seed 23), the native tree read through the node wrapper:

- 15,000 texts, 5,555 of them with an error in the reference's tree.
- 14,989 equal. **Every ASCII text was equal.**
- 11 differ, all outside ASCII, all in grammars whose scanner asks the platform
  (javascript and jsx: the same text; ruby 1; swift 2; kotlin 1; r 3;
  terraform 2). For each, the tree read through the wrapper equals the raw
  UTF-16 tree, so the difference is the scanner's answer, not the translation.
- The native UTF-8 tree differs from the reference's in 407 of the 5,558 texts
  where either tree has an error, 185 of them all ASCII: the encoding matters
  even for ASCII text, so `Ascii` needs the UTF-16 parse too.

Per language (texts / error trees / UTF-16 equal / differing): typescript
600/230/600/0, tsx 600/225/600/0, javascript 568/207/567/1, jsx 568/207/567/1,
arkts 216/79/216/0, java 600/185/600/0, python 332/131/332/0, go 396/139/396/0,
c 600/213/600/0, cpp 296/187/296/0, rust 420/137/420/0, csharp 600/204/600/0,
ruby 588/128/587/1, php 600/199/600/0, swift 408/136/406/2, kotlin
600/183/599/1, r 600/164/597/3, lua 260/103/260/0, luau 600/199/600/0, scala
244/92/244/0, dart 600/261/600/0, nix 600/165/600/0, vbnet 376/148/376/0,
terraform 308/128/306/2, solidity 276/102/276/0, erlang 600/258/600/0, objc
320/97/320/0, pascal 600/343/600/0, cobol 424/142/424/0, cfscript
600/168/600/0, cfquery 600/395/600/0.

**Why some texts differ outside ASCII.** A grammar's external scanner that
calls the C library's `iswspace`, `iswalpha`, `iswalnum`, `iswdigit`,
`towlower`, … gets the platform's answer natively (macOS here; glibc and the
Windows CRT answer differently again, and by locale) and the wasm runtime's
(musl's tables) in the reference. They disagree outside ASCII. This is also a
fault on clean trees today, independent of this work.

## The policy table

One line per language id in `tree::policy_for`, each with a comment. What each
policy requires:

| Policy | The grammar | The walker |
|---|---|---|
| `Defer` | anything | anything (today's behaviour) |
| `Ascii` | anything: every grammar's UTF-16 tree equals the wasm tree on ASCII text | equal to the reference on trees with errors (the recipe below) |
| `All` | a scanner that asks the platform nothing, or answers from the wasm runtime's tables | the same |

Scanners that ask the platform nothing: c, go, java, pascal, python, erlang,
nix, objc, solidity. Answered from the wasm runtime's tables (`cg_wctype.h`):
cobol, cfscript, cfquery. Every other grammar asks the platform: typescript,
tsx, javascript, jsx, arkts, cpp, csharp, ruby, php, rust, r, luau, and the
vendored dart, kotlin, lua, scala, swift, terraform, vbnet. Those can take
`Ascii` now and `All` once their scanners answer from one wide-character table.

## Python (policy `All`)

To equal the reference on trees with errors the Python walker took the
reference's `parse_error` warning (`TreeSitterExtractor.extract` pushes it when
the tree has an error and no symbol survived; `tree::no_symbols_warning` writes
the same object, key for key, into the meta table's errors slot, which already
existed on the wire), and, after the first review, the places where the port
had answered a question the reference asks of a TEXT by asking it of a NODE,
or had narrowed a character class to what a clean tree holds: an empty
initializer, `$` and JavaScript's whitespace in a call receiver's inner callee,
an empty module name, the first `string_content` only, a one-segment
attribute, the `value` and `rhs` capture fallbacks, and `trim()` / `\s` spelled
the JavaScript way. Three of them were found by random-token texts or by
reading, none by damaged real files. The shapes below were checked against the
reference; where the walker already did what the reference does, the row says
so.

| Shape (in a tree with an error) | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)` | `extract` | emitted nothing | `no_symbols_warning` |
| an `ERROR` child of the module or of a block | recursed into like any node: calls and nested definitions inside it are extracted | `visitNode`, `visitFunctionBody` | `named_children` includes `ERROR` | none |
| tokens of a definition left loose under the module (`async`, `def`, `identifier`, `(`) | not named except identifiers, which are no definition | `visitNode` | the same | none |
| a zero-width MISSING identifier (empty text) | `createNode` returns null for an empty name | `createNode` | `create_node` returns `None` for an empty name | none |
| a missing `:` or `)` (anonymous MISSING token) | not visited (anonymous) | `visitNode` | `named_children` skips it | none |
| a definition named by a number or `$` (no `name` field) | `extractName` falls back to the first identifier child, else `<anonymous>` | `extractNameRaw` | `extract_name`: the same order | none |
| a decorator above a nameless `def` | the decorated definition without a name mints nothing | `extractFunction` | the same early return | none |
| a call whose arguments never close | the callee text is the `function` field; the arguments' `ERROR` is walked | `extractCall` | the same | none |
| an attribute call on a broken receiver | the receiver's text, whitespace collapsed, as the qualifier | `extractCall` (python branch) | `collapse_js_whitespace` of the receiver | none |
| an assignment without a value or without a target | `left` / `right` read through `childForFieldName`, absent ones skipped | `extractVariable` | `Option`s, the same | none |
| imports with nothing to import (`from . import`, `import a.`) | no `module_name` / no dotted name: nothing emitted | `extractImport`, python hook | the same | none |
| a class whose bases never close | the `argument_list` may be absent; the body may be the class itself | `extractClass` | `child_by_field_name("body").unwrap_or(node)` | none |
| an unterminated string, a docstring without its end | `string_end` absent: no body docstring | `getBodyDocstring` (python) | the same test | none |
| template placeholders (`{{ x }}`, `{% if %}`) | ERROR nodes and loose tokens, walked as above | — | — | none |
| a character outside ASCII in a broken file | positions in UTF-16 columns | — | read through the translated offsets | none |
| an initializer that is a zero-width MISSING node (`x: ;`) | `initSignature('')` is undefined: no signature | `extractVariable`, `initSignature` (tree-sitter-helpers.ts) | wrote `= ` | `textutil::init_signature` returns `None` for an empty text, for every language's call site |
| `$` in a call receiver's inner callee (`a.$b().c()`) | `/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/` accepts it | `extractCall`, the `<inner>().<method>` branch | rejected it | `$` admitted |
| a space-like character in that callee (U+FEFF, U+0085) | `replace(/\s+/g, '')`: JavaScript's `\s` (U+FEFF yes, U+0085 no) | the same | `char::is_whitespace` (the reverse for both) | `util::is_js_space`. U+FEFF gives a clean tree: this one differed on clean trees before |
| `from <empty> import x` (an empty module name) | no import node, no module reference, the imported names still linked | `extractImport`, `emitPyFromImportRefs` | returned early | the names are linked |
| a docstring string with more than one `string_content` | the first only (`namedChildren.find`) | python.ts `getBodyDocstring` | appended all | the first only |
| an attribute value of one segment (a MISSING `.`) | `normalizeSpecial` needs two segments or more | function-ref.ts | passed one | two or more |
| a keyword argument or pair without a `value` field; an assignment target that is not `left` | the last named child; `left` ?? `lhs` ?? `target` ?? the first named child | `captureFnRefCandidates` | the field only; `left` only | the fallbacks |
| `trim()` and `\s` on an import statement, a decorator name, a parameter-store check, a parenthesized callee | JavaScript's whitespace | `extractImport`, `extractDecoratorsFor`, `captureFnRefCandidates`, `extractCall` | Rust's `trim` and the `regex` crate's Unicode `\s` and `\w` | `util::js_trim`; `paren_conversion` and `lhs_last_name` (shared, every walker) now spell JavaScript's `\s` and ASCII `\w` |

Shapes left deferring: none. No Python file defers for a parse error.

Reference bugs met and kept: none new. (The ones the port already preserves are
listed at the top of `python.rs`.)

## The sweep's damage mode (`scripts/kernel-parity.mjs`)

`--damage K --seed S` compares, besides each file as written, K damaged copies
of it (one random edit each: drop a character, drop a span, insert a stray
bracket / quote / operator, insert a character outside ASCII, drop a line,
repeat a span elsewhere), from a generator seeded by `S` and the file's path, so
the same seed and files give the same texts. A damage sweep runs each language
of `--lang` in a child process under an outer timeout (`--timeout-s`), and a
child past it fails the sweep and names the text it was on.

`--scramble K` compares, besides each file, K texts of 5 to 60 tokens drawn at
random from the file's own tokens (runs of word characters, of spaces, a line
break with its indentation, each punctuation character, runs of quotes), with
characters outside ASCII put in at a rate that varies by text. Both generators
are seeded by `--seed` and the file's path relative to the sweep's argument,
`/`-separated, so the texts are the same wherever the corpus sits and on any
platform.

Every sweep now also compares every file's `errors` (the parse warning lives
there) and reports files compared on a clean tree and on a tree with an error, deferrals by reason (the text after `defer:`), parse timeouts on either
arm, and kernel failures — an error that is neither `defer:` nor `timeout:`,
which fails the sweep. The compare itself, its order sensitivity and
`--max-deferral` are unchanged; a damage sweep of a language on `Defer` needs
`--max-deferral 1`, since nearly every damaged text defers.

## Results for Python

All measured on the build of this change (macOS, Apple silicon).

**Parity, real code** (`kernel-parity.mjs --lang python`, then the
emission-order check over the same files): flask 83 files (0 with an error
tree), requests 37 (0), cookiecutter-django 73 (30: project templates),
cookiecutter-pylibrary 15 (9: templates), grumpy 196 (20), jython 2,330 (38:
Python 2 era code, which this grammar mostly accepts), cpython 2,421 (113:
deliberately broken test data). Every file compared, none deferred, 0
differences, 0 kernel failures, in either compare.

**Parity, damaged and scrambled code** (the seven repositories, seeds 101 and
202): `--damage 3`, 30,930 damaged texts (41,240 compares with the files as
written), 13,469 on a tree with an error; `--scramble 10`, 103,100 scrambled
texts, 99,719 on a tree with an error; 0 differences, 0 kernel failures, 0
timeouts, no hang. Nine other Python repositories (django 1.4, scrapy, web2py,
requests, ansible 1.9, parso, black and two project templates), `--damage 4`
with two other seeds: 30,815 texts, 11,827 from a tree with an error, 0
differences. Random-token texts with characters outside ASCII (including `$`,
`?`, `!` and a backtick), 81,642 of them: every tree equal to the wasm tree, 0
differences, 0 failures. The crash check (the Python walker fed cut and damaged
CPython, Jython, TypeScript, C and Ruby files through `extractFile` in a child
process): 9,819 cases, 0 crashes, 0 errors that were neither `defer:` nor
`timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers (kernel and `CODEGRAPH_KERNEL=0`), on one repository per kernel
language, four CFML repositories, the test fixtures and the seven Python
repositories: 37 of 37 graphs identical each way. The emission-order check with
every language routed over one repository per language: 9,812 files, 0
differences, and per language the same deferrals as the previous build.

**Speed** (medians of five interleaved rounds):

- Clean path, whole-repository extraction against the previous build: excalidraw
  (TypeScript) 488 → 493 ms, gson 222 → 224 ms, redis `src/` (C) 1,609 →
  1,623 ms, gin 110 → 111 ms, flask 66 → 67 ms (0.9 to 2.0% slower; flask again
  over eleven rounds: 65.6 → 66.5 ms, 1.4%, and requests 1.2%); the large-file
  cases at 1.2 MB for python, typescript, c, java, go, kotlin and rust: the sum
  of each language's shapes within 1.4% either way (the benchmark reports
  tenths of seconds).
- Error files: cookiecutter-django (30 of 73 files with errors) kernel arm 59 ms,
  reference 69 ms, the previous build's kernel arm (which deferred the 30) 79 ms;
  cpython 5,919 ms, reference 12,087 ms, previous kernel arm 6,272 ms.
- Large broken files (three local errors each, two shapes): 0.3 / 1.2 / 3.9 MB
  take 89 / 348 / 1,174 ms and 82 / 333 / 1,138 ms on the kernel arm, linear in
  the size, against 113 / 440 / 1,463 ms and 119 / 478 / 1,587 ms for the
  reference.

## Java (policy `All`)

tree-sitter-java has no external scanner, so its UTF-16 tree is the
reference's for every text. Java has no branch of its own that tests
`hasError`: the work was the walker read against `languages/java.ts` and every
path of `tree-sitter.ts`, `function-ref.ts` and `tree-sitter-helpers.ts` a Java
file reaches, function by function. Six of the differences it found were on
clean trees, there before the walker read trees with errors (marked *clean*
below; the sixth, the Lombok log annotation, was found by the review). Every one is pinned in `kernel-error-tree-parity.test.ts`.

| Shape | The reference | Where | The walker | Change |
|---|---|---|---|---|
| no symbol survived the parse | warns `parse produced no symbols (tree has errors)`; the package's `namespace` node is a symbol | `extract` | emitted nothing | `no_symbols_warning` when only the file node was made |
| an `ERROR` child of a class body, an enum body, a block, the program | recursed into like any node | `visitNode`, `visitFunctionBody` | the same | none |
| a class, a method or a field named by a zero-width MISSING identifier | `createNode` returns null for an empty name: no node, and a class's body is not walked | `createNode`, `extractClass` | the same | none |
| a declaration error recovery leaves at file level (a class whose opening is broken) | `local_variable_declaration` → `variable`/`constant` with `isExported: false`; `method_declaration` → `function` | `extractVariable`, `extractMethod` | no `isExported` on variables (*clean*: tree-sitter-java takes statements at file level, `int x = 1;` alone is a clean tree) | `isExported: false` on each |
| an empty field type (a zero-width MISSING type) | ``typeText ? `${typeText} ${name}` : name`` | `extractField` | wrote ` name` | the name alone |
| a method reference with U+FEFF or U+0085 before `::` | `/^([A-Z][A-Za-z0-9_]*)\s*::/`, JavaScript's `\s` | `normalizeSpecial` | the `regex` crate's `\s` | `JS_SPACE_CLASS` |
| a type cut at `<` that ends in U+0085 (`new A\u0085<B>()`) | `trim()`: JavaScript's, which keeps U+0085 | `extractInstantiation`, `extractAnonymousClass`, `extractDecoratorsFor` | Rust's `trim` | `js_trim`, here and at every other trim the reference makes (package, import statement, `normalizeJavaType`, Lombok and record names and types, the foreign-field qualifier, the stored-parameter check) |
| an enum constant without a `name` field; an assignment without `left` | identifier children, else the leaf; `lhs` ?? `target` ?? the first of two named children | `extractEnumMembers`, `captureFnRefCandidates` | no fallback | the fallbacks (the grammar never takes them: `name` and `left` are required) |
| an instance initializer (a `block`) right after a method | the method's value-reference scope takes in the next named sibling when it is a `block` or `function_body` | `flushValueRefs` | the method alone (*clean*) | the sibling, walked first |
| `static` or `final` after a letter outside ASCII (`@B("éstatic final")`) | `/\bstatic\b/`: an ASCII `\b` | `isConst`, Lombok | a Unicode `\b` (*clean*) | `(?-u:\b)` |
| a return or field type outside ASCII (`Café`) | `/^[A-Za-z_]\w*$/`: an ASCII `\w`, no `returnType` | `normalizeJavaType` | a Unicode `\w` (*clean*) | `[A-Za-z0-9_]` |
| a Lombok name starting outside the BMP | `charAt(0).toUpperCase()`: one UTF-16 unit, half a surrogate pair, which has no case | `capitalizeJava` | upper-cased the whole character (*clean*) | left as written. The case mapping of a BMP letter is a table: the kernel's is the toolchain's (Unicode 17 with Rust 1.98), the reference's its runtime's; the shipped runtime (Node 24.22.1, ICU 78.3) is Unicode 17 too. A development Node 22 on ICU 77 (Unicode 16) differs in U+A7CF, U+A7D3 and U+A7D5 and in no other BMP scalar value (every one compared, `toUpperCase` against `char::to_uppercase`), so no test pins those three |
| several Lombok log annotations on a class (`@Log4j2 @XSlf4j @Slf4j`) | `[...classAnns].find(…)` over a `Set`, which keeps insertion order: the first as written names the `log` field's docstring | `synthesizeLombokMembers` | a `HashSet`: a per-process hash order picked one (*clean*) | the names in source order (a `Vec` of distinct names) |
| template placeholders (`${package}`, `#set(…)`), unclosed strings and comments, broken generics, `record`s and `enum`s | `ERROR` nodes and loose tokens, walked as above | — | — | none |

Shapes left deferring: none. No Java file defers for a parse error.

Reference bugs met and kept: none new (the anonymous class's `extends` ref on
the 0-based row is listed at the top of `java.rs`). The reference's
`capitalizeJava` follows the runtime's ICU: parity is with the shipped runtime
(see the traps below).

### Results for Java

All measured on the build of this change (macOS, Apple silicon).

**Parity, real code** (`kernel-parity.mjs --lang java`, then the emission-order
check over the same files): gson 271 files (0 with an error tree), commons-lang
656 (1), javaparser 2,072 (3), lombok 1,952 (100: Lombok's own test inputs),
checkstyle 8,430 (153: its non-compilable and newest-Java test inputs), Maven's
archetypes 13 (4: `${package}` templates). Every file compared, none deferred,
0 differences, 0 kernel failures, in either compare.

**Parity, damaged and scrambled code** (the six repositories, 13,394 files):
`--damage 3` with seeds 101 and 202, 80,364 damaged texts, 32,095 on a tree
with an error; `--scramble 5` with seeds 303 and 404, 133,940 scrambled texts,
133,541 on a tree with an error; 0 differences, 0 kernel failures, 0 timeouts,
no hang. Random-token and hand-built texts with characters outside ASCII and
the characters no clean Java file holds (`#`, a backtick, `\`, U+FEFF, U+0085,
an unpaired `"""`), 60,850 of them over three seeds: every tree equal to the
wasm tree, 0 differences, 0 failures, 0 deferrals. A deliberately broken build
(the method-reference pattern, the empty field type and the trims set back)
gave 36 differences on one seed's texts and 51 on the hand-built texts alone:
they reach the method-reference and trimmed-type paths (not the empty field
type, which no text reached). The crash check (the Java walker fed
cut and damaged Java, Python, C++, TypeScript and Kotlin files through
`extractFile`): 9,999 cases, 0 crashes, 0 errors that were neither `defer:`
nor `timeout:`.

**Nothing else moved:** `compare-graphs.mjs` against the previous build, both
parsers, on one repository per kernel language, four CFML repositories, the
test fixtures and the five Java repositories above: 36 of 36 graphs identical
each way (the clean-tree fixes reach no file of them). The emission-order check
with every language routed over one repository per language: 9,812 files, 0
differences, and per language the same deferrals as the previous build.

**Speed** (interleaved medians of five rounds; the machine was NOT idle: load
average 10 to 27 from system services and another task's builds, so these are
noisy):

- Clean path against the previous build: gson 264 → 265 ms; commons-lang
  1,077 → 1,169 ms in that run, and in a kernel-only rerun (each arm's best of
  25 passes over the folder, arms alternated) 968 → 959 ms, gson 241 → 247 ms.
  The one clean-path cost the change adds is the reference's own lookup of a
  value-reference scope's next sibling, made only in a file that has a
  constant: on a synthetic class of one constant and 10k / 20k / 40k / 80k
  methods it adds about 1 µs per method (0–2 / 10–30 / 30–45 / 60–95 ms),
  linear in their number.
- Error files: lombok (100 of 1,952 files with errors) kernel arm 794 ms,
  reference 1,489 ms, the previous build's kernel arm (which deferred the 100)
  864 ms; checkstyle's non-compilable test inputs (89 of 763 files with errors) 111 ms, reference 162 ms, previous kernel arm 108 ms.
- Large broken files (three local errors each, two shapes): 0.3 / 1.2 / 3.9 MB
  take 91 / 365 / 1,094 ms (methods) and 106 / 451 / 1,818 ms (classes) on the
  kernel arm, against 153 / 569 / 2,142 ms and 209 / 860 / 3,043 ms for the
  reference; the kernel alone on the classes shape, best of seven, 79 / 312 /
  1,142 ms (4.0× and 3.7× for 4× and 3.25× the size).

**The review's own runs** (another build of this change, macOS, a quiet
machine, repositories the numbers above did not use: jackson-core, junit4 and
spring-petclinic beside gson, commons-lang and javaparser): `--damage 3` with
two seeds, 31,743 texts, 11,437 from a tree with an error; `--scramble 8` with
two seeds, 63,904 scrambled texts; 82,508 random-token and hand-built texts (34
of them one per doubt of the reading, with their mutations), every tree equal
to the wasm tree; 0 differences in all three. Whole-project graphs against the
previous build with the kernel, one repository per language and the six Java
repositories: 32 of 32 identical. Clean path against the previous build, nine
interleaved rounds: gson +0.4%, commons-lang -1.6%, jackson-core -1.4%, junit4
-0.2%, javaparser +1.3%. The large broken files again, best of seven: 81 / 331
/ 1,117 ms (classes) and 67 / 275 / 903 ms (methods) against 150 / 599 / 2,042
ms and 104 / 409 / 1,356 ms for the reference: 4.1× and 3.4× the time for 4×
and 3.25× the size, as the reference's.

**Windows 11 (ARM64, MSVC), the same commit:** the kernel builds; `cargo test
--release` 95 passed; the kernel suites (641 tests) and the error-tree and
function-pointer test files (127 tests) pass. Java against the reference in
emission order: four repositories with damage, 5,034 texts, 1,995 from a tree
with an error, and 21,244 random-token and hand-built texts, 0 differences.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed gives macOS's counts
line for line (7,596 texts). The full suite: 1,027 files passed and 5 skipped,
13,370 tests passed, 0 failed. Linux was not run.

## The recipe: moving one more language off `Defer`

1. **Read the reference with one question**: what does each step do when a
   child, a field or a text it expects is absent, empty, an `ERROR` node or a
   zero-width MISSING node? Read the language's `languages/<lang>.ts` and every
   branch of `tree-sitter.ts` the language reaches, then grep for
   `hasError`, `'ERROR'` and `isMissing`. Today they are: the generic
   `parse_error` warning in `extract` (every language); `cppBraceScopes` and
   `walkDeclaredTypes` (cpp, decided on `rootNode.hasError`); the `ERROR` child
   holding a C++ `operator_name` in `extractCall`; Pascal's
   `pascalSwallowedTypeName`, `pascalImplementationRange`, `walkPascalRoutine`,
   `isPascalHeaderName`, `pascalScopeAt`; Kotlin's fun-interface and `ERROR`
   handling in `languages/kotlin.ts`; Objective-C's broken `@implementation`
   path (`languages/objc.ts`, `.mm` only); the CFML extractor's unclosed script
   blocks (`cfml-extractor.ts`). Each is a path the port skipped because a
   deferring file never reached it.
2. **Read the walker for panics**: every `unwrap`, `expect`, index, slice and
   length arithmetic that a clean tree guaranteed. The panic guard turns a panic
   into a fallback, but a panic is still a lost file and a finding.
3. **Flip the line** in `tree::policy_for` (`All` if the grammar's scanner asks
   the platform nothing, else `Ascii`), rebuild (`bash scripts/build-kernel.sh`).
4. **Find the shapes**: `node scripts/kernel-parity.mjs <repo> --lang <lang>`
   over real repositories with many broken files, then
   `--damage 3 --seed <S>` over the same with two seeds (20,000 damaged texts
   or more), then `--scramble 20 --seed <S>` with two seeds (100,000 texts or
   more). Damaged copies keep most of a real file's shape and do not reach
   every tree with an error: in Python, an initializer that is a zero-width
   MISSING node was reached by random-token texts and by none of 60,000
   damaged copies. Scrambled texts are made from the file's own tokens, so
   they need no list per language. Every diff is fixed by porting what the reference does; a shape
   that cannot be brought to parity defers with its own `defer:` message, is
   counted, and is reported.
5. **Pin it**: hand-written fixtures under `__tests__/fixtures/kernel-parity/`,
   one shape each, LF and CRLF and one outside ASCII, in a parity test that
   asserts the kernel does not defer them; the language's row in the
   documents.
6. **Gates**: emission order (`kernel-parity.mjs` reports `order-mismatch`)
   on the real repositories; a crash check that feeds the language's walker,
   through `extractFile` in a child process, cut and damaged files of its own
   language and of another, and counts crashes and errors that are neither
   `defer:` nor `timeout:`; the clean path's speed unchanged and the error repository's speed against the
   reference; `compare-graphs` identical to the previous build on every gate
   repository with both parsers; the regression gate; the full suite.

Traps met on the way: the parser reset above; `debugTree` positions must be
compared in UTF-16 columns on both sides; a damage sweep's deferral guard
counts the damaged copies; a fixture with one unclosed bracket near the top
turns the rest of the file into one `ERROR` and tests little (keep errors
local, unclosed brackets last). And three that the first review found: an
empty text is falsy in the reference (`!text`, `text ? … : …`, `||`), so a
port that asks only whether a NODE exists differs on a zero-width MISSING node;
a reference pattern or character class can admit what no clean tree holds
(`$`, JavaScript's `\s` and `trim()`, ASCII `\w`), and a port narrowed to what
clean trees hold differs on trees with errors; and damaged copies of real
files do not reach every shape, which is what `--scramble` is for. Two that the
Java review found: a reference result that depends on the runtime's Unicode
tables (`toUpperCase`, `toLowerCase`, `\p{…}`, `normalize`, `localeCompare`)
is defined by the SHIPPED runtime, the Node that `scripts/build-bundle.sh`
bundles, not by the Node of the day, and no test may pin a character whose
answer differs between the two; and a JavaScript `Set` or `Map` iterates in
insertion order, so a port that keeps one in a `HashSet` or `HashMap` and then
iterates it hands out a per-process hash order.

## What was run where

macOS (Apple silicon): everything above.

Windows 11 (ARM64, MSVC), the same commit: the kernel builds; `cargo test
--release` 91 passed, the panic guard under MSVC's unwinding and the tree
module among them; the kernel suites and the two new test files pass, the
child-process panic test (which must exit 0 with an empty stderr) included.
The native UTF-16 tree against the wasm tree, read through the wrapper, one
repository per language with three damages per file: 18,184 texts, 11,366 with
an error, 14 differ, none of them ASCII and none in a grammar on `All` (the
grammars that ask the platform about characters, where Windows answers
differently from the wasm runtime). Python against the reference in emission
order: six repositories with damage, 3,762 texts, 1,466 from a tree with an
error, and 20,845 hand-built and random-token texts, 0 differences.
`kernel-parity.mjs --damage 1 --scramble 4` with one seed over the same six
repositories gives the counts macOS gives, line for line. The full suite:
1,027 files passed and 5 skipped, 13,338 tests passed, 0 failed.

Linux: not run. The panic guard under Linux's unwinding and the UTF-16 path
there are untested; the tests are platform-neutral and say what they check.
