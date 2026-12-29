# Documents in the native kernel

The native kernel (`codegraph-kernel/`) reads a file of a grammar language by walking its
tree-sitter tree. A **document** is a file of a template format: its text is scanned by the
format's own extractor, which finds the embedded scripts in it and reads each with a language's
grammar. Svelte, Vue, Astro, Liquid, Razor, CFML's tags, Delphi forms, MyBatis mappers and
Objective-C++ are documents in this sense. Until now each of them was read by a TypeScript
extractor only (`svelte-extractor.ts`, `vue-extractor.ts`, …). This page is about the layer in the
kernel that reads them, which Svelte is the first format to use.

The rule is the kernel's rule: the TypeScript extractor is the reference, and the kernel returns
what it returns, object for object, in emission order, errors included. A document the kernel
cannot be sure to read that way it defers, and the reference reads it.

## What a document is

A document has a **kind** and a **language**, and they are two things.

- The **kind** names the extractor the kernel runs: `svelte` is `svelte-extractor.ts`.
  `liquid` is `liquid-extractor.ts`.
- The **language** is the tag the file is indexed under, the one `detectLanguage` gives it and the
  one decode stamps on every node and reference the result carries.

For Liquid both are `liquid`, a Shopify theme's JSON template or section group included
(`detectLanguage` gives such a `.json` file to Liquid).

For Svelte both are `svelte`. They part elsewhere: a Delphi form is kind `dfm` in a `pascal` file,
a `.cfs` file would be kind `cfml` in a `cfscript` file, an Objective-C++ file kind `objcpp` in an
`objc` file. Keeping them apart is what lets a format whose files share a language with a grammar
language be read by the right extractor without a second language id.

A MyBatis or iBatis mapper is kind `mybatis` in an `xml` file. Every XML file is a document of
that kind, since the extractor decides from the text whether it holds a mapper; one that does not
(a `pom.xml`, Spring beans, an Android layout) gives its file node alone. The format has no parts:
its reader scans the text itself (`doc/mybatis.rs`).

A Godot text resource (a `.tscn` scene, a `.tres` resource, `project.godot`) is kind
`godot_resource` in a `godot_resource` file. It has no parts either: the GDScript a scene names is a
file of its own, and the reader goes over the resource's lines itself (`doc/godot.rs`).

A document's text is read in three steps:

1. **Scan.** The format's own scanner reads the markup (for Svelte, `sfcMarkupElements` in
   `sfc-script.ts`): the `<script>` and `<style>` elements, their attributes, and the lines they
   cover.
2. **Parts.** Each embedded script is a **part**: a text and a language. The kernel reads it with
   that language's walker, the same one a whole `.ts` or `.js` file is read with, and gets back
   what `new TreeSitterExtractor(filePath, text, language).extract()` returns.
3. **Fold.** The format's extractor folds each part's result into the document's (for Svelte,
   `foldScriptResult`): the part's file node is dropped, what it holds at its top level the
   component holds, and its lines are moved to where the script sits in the file. Then the
   format adds what it reads from the markup itself (Svelte: the calls in `{…}` expressions,
   the `<Pascal>` component tags, and the rune filter over every reference).

## The entry and routing

The kernel exports `extractDocument(filePath, content, kind, language, parseBudgetMs)` next to
`extractFile(filePath, content, language, …)`. `extractFile` reads no document.
`contractInfo().documents` lists the kinds a binary reads, apart from its languages; a binary built
before documents lists none, and every template file stays with its TypeScript extractor.

On the TypeScript side (`src/extraction/kernel/index.ts`):

- `DOCUMENT_KINDS` maps a language to the kind its files are read as (`svelte → svelte`, `vue → vue`,
  `astro → astro`, `xml → mybatis`, `godot_resource → godot_resource`), and
  `documentKindOf(filePath, language)` is where a kind that depends on the path is decided: a
  `pascal` file whose extension, lowercased, is `.dfm` or `.fmx` is kind `dfm`.
- A caller may name the kind instead (`tryKernelExtract`'s `documentKind`): a `.cfs` file is a CFML
  document in a `cfscript` file, and `cfscript` is also the language of a CFML file's parts, which
  the CFML extractor reads with the same path, text and language as the file (a bare script). The
  CFML branch of `extractFromSource` names kind `cfml`; a call without it is a part. A named kind
  is routed by the language whose files are all of that kind (`cfml`), and the one-slot memos
  (deferral, timeout) hold the kind, so a document that deferred never answers its own part.
- A document is routed by its **language**, like any file: `svelte` and `vue` are in `DEFAULT_ROUTED`, can be
  named in `CODEGRAPH_KERNEL_LANGS`, and `CODEGRAPH_KERNEL=0` turns it off with everything else. A
  Delphi form goes where `pascal` goes.
- A document is read from its text as written: the language's `preParse` hook is never applied to
  it (Pascal's would be, to a form, and the form's extractor reads the text it is given).
- With a binary that does not read a document's kind, the kernel steps aside for the file on both
  entry points, the parse worker's undecoded fast path included, so it reaches its format's
  extractor and never its language's walker (a form with a binary built before forms).
- `documentRoute` also asks that the binary reads the kind (`kernelReadsDocument`) and that the
  grammars the reference reads the parts with are loaded (`DOCUMENT_PART_GRAMMARS`). The reference
  reports a grammar that did not load as the part's error; the kernel has every grammar compiled in,
  so it reads a document only where the reference could read each part.
- `tryKernelExtract` and `tryKernelExtractRaw` run `extractDocument` for a document route and
  `extractFile` otherwise. `extractFromSource` asks the kernel first and runs the format's extractor
  when it answers null, as it does for any language.

**The parse worker's fast path.** The worker hands the kernel's raw buffers to the store thread,
which decodes them with the file's detected language. A document's result is decoded with the
same language the in-thread path uses (`svelte`), so documents take the fast path. A CFML `.cfc`
or `.cfm` file does too (its language `cfml` is its kind's); a `.cfs` file does not, since the
worker cannot name its kind, and goes to `extractFromSource` as before. Measured on the
main thread, medians of 7: decoding and cloning a result costs 403 ms against 337 ms for the raw
buffers on carbon-components-svelte, 263 against 198 ms on shadcn-svelte, 27 against 21 ms on the
SvelteKit repository. A test decodes the raw buffers and the in-thread result of the same file and
asserts they are equal.

## The deferral classes

A document the kernel defers returns `defer:<class>: …`, and the reference reads it. Each class is
counted by the parity sweep (`scripts/kernel-parity.mjs`, documents mode) and pinned by a test in
`__tests__/kernel-document-parity.test.ts`.

| Class | When |
|---|---|
| `part-deferred` | A part's walker deferred: a tree with an error and a character outside ASCII, under the part language's error-tree policy. |
| `part-timeout` | A part's parse ran past the document's deadline (one deadline for the whole document). |
| `part-preparse` | None now. The part's language had a `preParse` hook that might change the part and the kernel did not apply it. Every part language's hook is applied by the kernel (`codegraph-kernel/src/preparse/`, `docs/design/kernel-preparse.md`), with the document's path: a TypeScript, TSX or C# part is read from the text its hook writes, a JavaScript part as written on the tree of the text its hook writes. Until 2026-12-08 a TypeScript or TSX part deferred here for `EXPORT_TYPE_STAR_HINT`, `VARIANCE_HINT` and `blankFlowSyntax` (under a document path ending in `.js`, `.jsx`, `.mjs` or `.cjs`), and a JavaScript part for `mayHoldJsx` (a `</` or `/>` in the text, the hook's own first test). |
| `part-errors` | A part's walker wrote an error the document cannot read back as a value. No walker writes one today; only the one warning the walkers write (no symbols) is recognised, exactly. Pinned by a Rust test. |
| `scan-budget` | The markup scan passed its work budget (64 steps a code unit plus 2^20). The reference's scanner rescans a line in a few corners (an escaped quote after an escaped quote, repeated); the port counts its steps and defers rather than spend what the reference spends. Vue's scanners count against the same budget and defer template literals nested past 256 levels (Vue results, below). |
| guards | The whole document runs under the walker's guards: the stack guard (`defer: nesting too deep for the native walker`) and the arena budget. |
| `tag-timeout` | CFML: a parse of the tag text (the first, or one of the re-parses after a `<cfscript>` body is blanked) ran past the document's deadline. |
| `tag-depth` | CFML: the tag walk passed 1,000 levels of nested tags. The reference recurses on the JavaScript stack and overflowed it at 6,000 nested `<div>` and between 8,000 and 10,000 nested `<cfif>` on the main thread; the walk defers well before. |
| `tag-range` | CFML: a line below 1 or a column below 0, which the reference's arithmetic could give and the walk's positions do not. No text is known to reach it. |
| `preview-surrogate` | MyBatis: a statement's docstring, the first 200 UTF-16 units of its SQL, cuts a character outside the BMP in half. The reference keeps the half; a Rust string cannot hold it. |
| `negative-column` | Godot resources: a `[connection]` line with a `method` that holds no `to=` while the scene has a root. The reference resolves the missing `to` as `.`, the root, and takes the edge's column from `line.indexOf('to=')`, which is -1; a row's absent column is that same -1 on the wire, so the kernel cannot write the reference's value and defers. The same check stands behind every reference column, though none can be -1 (each names text of its own line). |
| `json-depth` | Liquid: a theme JSON file, or a `{% schema %}` body, nested more than 256 containers deep. The reference's JSON reader for theme files (`jsonc-parser`'s `parseTree`) recurses and runs out of stack a few thousand deep; the kernel's readers recurse too, so they stop well before. |
| `schema-name` | The Liquid reader defers when a translation is a truthy non-string value (`{"name": {"en": 5}}`, `{"name": [true]}`) or the choice depends on a number's truthiness (`{"en": 0, "fr": "F"}`). The TypeScript reader selects `en` or the first value and uses `schema` unless the selected value is a nonempty string. |
| `lone-surrogate` | Liquid: a section type, a schema name or a snippet or section name the result would hold has half of a surrogate pair (`"\ud800"`), which the wire's UTF-8 strings cannot carry, or U+FFFD, which half of a pair written in the text itself becomes on its way into the kernel (so the kernel cannot tell which the reference holds). |

On the Svelte projects below, 75 of 6,963 documents deferred, all of them `part-preparse`:
69 for `mayHoldJsx` (a JavaScript script holding `</` or `/>`, usually in a string) and 6 for
`VARIANCE_HINT`. Porting the `preParse` hooks reads them too.
On the MyBatis projects, none of 5,191 XML files deferred; `preview-surrogate` was met only in
random and hand-built texts.
On the Godot projects, none of 833 resource files deferred; `negative-column` was met only in
damaged and scrambled texts.

A Delphi form has no parts and no scan that rescans a line, so it adds no class: a form defers
only under the guards (the arena budget, pinned by a test with a form whose names and paths pass
it).

For Razor (`.cshtml` views, `.razor` Blazor components) the kind and the language are both
`razor` (`razor → razor` in `DOCUMENT_KINDS`, `razor` in `DEFAULT_ROUTED`, its parts read with
C#, JavaScript and TypeScript). The classes read the same, with four things of its own:

- C#'s `preParse` hook (`blankCsharpPreprocessorDirectives`) is applied by the kernel
  (`preparse/csharp.rs`, first ported in `parts.rs` for Razor): a C# part is read from the text the
  hook writes and never defers by `part-preparse`. So is a TypeScript script's.
- A Razor view keeps only its parts' references, as the reference does: it reads no part's errors
  and never defers by `part-errors`.
- `scan-budget`: Razor's scans share one budget of the same size (`razor_script.rs`), the brace
  matcher of its `@code` / `@functions` / `@{` blocks, which scans to the end of the text for each
  brace that never closes, and the blanker of its scripts, which scans to the end of a script for
  each bracket or string that never closes.
- guards: a script whose Razor statements nest more than 64 deep defers with the stack guard's
  words (the blanker recurses once a level; the reference recurses deeper and skips a block whose
  recursion overflows).

## The text model

The reference computes every offset, column and length in UTF-16 code units, and its patterns are
written without the `u` flag, so they match code units, not characters. `doc/text.rs` holds a
document's text as code units and gives the scanners JavaScript's classes: `\s` (U+FEFF in, U+0085
out), ASCII `\w` and `\b`, `.` that takes half of a surrogate pair, `split('\n')`, `trim()`,
`indexOf`, and the line of an offset from a table built once per text. No scan reads a Rust `char`.

Every pattern of `sfc-script.ts` and `svelte-extractor.ts` is ported by hand, without a regex
crate: they use the sticky flag, backreferences, lazy bodies and lookaheads, and each is matched as
the JavaScript engine backtracks it, with a comment saying how. Lines with CRLF, a lone CR, U+2028,
a BOM, a last line without a newline and a last line outside the BMP each have a test.

## Parts

`doc/parts.rs` reads a part with the language's walker under the document's guards, and owns what
`TreeSitterExtractor.extract` and the kernel's TypeScript route do around a walk:

- the `preParse` hook, with the document's path: the reference reads a part with `new
  TreeSitterExtractor(documentPath, text, language)`, so every test it makes of a path is made on
  the document's, and the walker is given the same path. TypeScript's (and TSX's) and C#'s are
  applied (`crate::preparse`, `docs/design/kernel-preparse.md`): the walker reads the text the
  hook writes, a re-export's statement from the part as written where TypeScript's hook says so,
  and the CommonJS references from the text the hook wrote, as `TreeSitterExtractor` reads them.
  JavaScript's is not ported yet, and a JavaScript part it might change defers (above);
- `commonJsRequireRefs`, ported with the comment stripper it reads through.

A part's rows come back through `doc/values.rs` as values; the fold (`doc/fold.rs`, line for line
`foldScriptResult`) moves them and the document writes them once. **No walker is changed for
documents.** A part is checked alone too: `debugPart` returns what the reference's
`TreeSitterExtractor` returns for one script, and a gate compares every script block of the corpora
that way.

## The wire

Documents ride the same five buffers as a grammar language. ABI 3 changes one thing, the reference
row's language:

- **byte 5** keeps its flags; bit 0 still says the row carries a `filePath`;
- **byte 6** is the reference's language: `0` none, `1` the file's own (the language decode is
  called with), `2 + i` the id `REF_LANGUAGE_IDS[i]`;
- **byte 7** is padding.

`REF_LANGUAGE_IDS` is the list of every language id as of ABI 3 (the same order as `LANGUAGES` in
`src/types.ts`) and only grows at its end. The binary lists its copy in
`contractInfo().refLanguages` and the loader refuses a binary whose list differs. A reference's
language and its `filePath` are independent: a Razor script reference carries both, a Delphi form's
neither.

A **node's** language is the file's, stamped by decode, unless the node's `extra_json` names
another: decode applies `extraJson` after it stamps the language, so `{"language":"cpp"}` on a
node of an `objc` file decodes as a `cpp` node. A decode-level test pins it, with the reference
language codes and the out-of-range check, on buffers built by hand.

The other template formats' results were read for their shapes (Vue, Astro, Liquid, Razor, CFML,
Delphi forms, MyBatis, Objective-C++): every field they set fits these buffers.

## Svelte results

Eight Svelte projects (the SvelteKit repository, svelte.dev, shadcn-svelte,
carbon-components-svelte, the RealWorld app, learn.svelte.dev, svelte-spa-router, a sites
repository) and this repository's own viewer (`ui/src`):

- **Documents:** 6,963, of which 6,888 read by the kernel and 75 deferred (above); 0 differences
  from the reference, 0 kernel failures.
- **Parts alone:** 6,321 script blocks (3,796 TypeScript, 2,525 JavaScript), 6,246 read, 0
  differences, the same 75 deferred.
- **Graphs:** each project indexed with the kernel and with `CODEGRAPH_KERNEL=0` gives the same
  graph as the build before this change.
- **Damaged texts** (each document with one random edit, three copies, two seeds): 41,778
  texts, 0 differences, 0 failures, 0 timeouts; 1,765 deferred (976 `part-deferred`, 789
  `part-preparse`).
- **Scrambled texts** (5 to 95 of a document's own tokens, eight a document, two seeds):
  111,408 texts, 0 differences, 0 failures; 3,123 deferred (2,174 `part-deferred`, 949
  `part-preparse`).
- **Adversarial texts** (built to break the scanners: stray delimiters, unclosed tags and
  quotes, CRLF, BOM, characters outside the BMP), two seeds: 44,517 texts, 0 differences, 0
  failures; deferred 3,267 `part-preparse`, 1,158 `part-deferred`, 21 `scan-budget`.
- **Other formats through the Svelte entry:** 11,434 files of 26 projects in other languages and
  the test fixtures, read as Svelte components: 0 failures, 0 differences, 2 deferred.
- **Speed** (macOS, medians of 7, interleaved), whole projects through the engine's path:
  carbon-components-svelte 502 ms against 728 ms for the reference, shadcn-svelte 222 against
  341 ms, the SvelteKit repository 22 against 27 ms. Generated files at 0.3, 1.2 and 3.9 MB, the
  kernel against the reference: mostly markup with many expressions 5 / 12 / 42 ms against
  9 / 17 / 54 ms; one large TypeScript script 68 / 270 / 886 ms against 138 / 532 / 1,690 ms;
  very many component tags and no script 3 / 11 / 40 ms against 8 / 141 / 1,379 ms. The kernel
  grows with the file's size in every shape; the reference's markup scan does not in the last.
  Three projects of other languages (excalidraw, redis, gin) take the same time as before this
  change.

## Vue results

`doc/vue.rs` reads a Vue single-file component as `vue-extractor.ts` does, kind `vue` in a `vue`
file, with two scanners of its own: `doc/vue_options.rs` (`vue-options-api.ts`, the functions of an
Options API component's options object) and `doc/vue_template.rs` (`vue-template-calls.ts`, the
calls of the root `<template>`). What the reference does and the port keeps:

- The script blocks are the matches of `SFC_SCRIPT_ELEMENT` over the raw text, with no markup scan
  and no `type` test: a `<script>` in a template string is a block, and a JSON-LD block is read as
  JavaScript. A block is `setup` by `/\bsetup\b/` on its attributes (`data-setup` counts), and
  `lang="tsx"` reads it with the TSX walker, which runs TypeScript's `preParse` hooks, so `tsx`
  is a part language now.
- An Options API block's members are methods with the component's name in their id and qualified
  name, written after the walker's nodes, and the file-level references and edges of each line go
  to the last member, in source order, that covers it. After a spread (`...mapGetters(…)`) the
  member scan steps over everything up to the first bracket that balances, as the reference's
  scan does (the group it tests for a computed key is the spread's), so the members written
  after a spread in the same object are not read; a computed key is left to the value scan.
- Component tags are read on the lines no `<script>` or `<style>` body covers, comments included;
  a kebab-case name is turned to PascalCase before the built-ins are skipped, and a name gives
  back its trailing hyphens.
- The template's text is masked unit by unit (a surrogate pair is two spaces); the scanners read
  past an expression's end where the reference does; a bare template call to one of the
  component's own methods (the last of a name) is a `calls` edge, every other call a reference.

The scanners' quadratic corners (a regex literal that never closes, scanned again for each `/`; a
`<template` whose quote never closes; a separator comment that never closes) count their steps
against the budget the markup scan has, and template literals nested in `${…}` past 256 levels
defer, far below the depth where the reference's stack overflows: both are `scan-budget`.

Seven Vue projects (element-plus, vue-vben-admin, PrimeVue, Element for Vue 2, Vant, VitePress,
Nuxt) and the Vue files of Prettier's tests:

- **Documents:** 5,513, of which 4,762 read by the kernel and 751 deferred, all `part-preparse`
  for `mayHoldJsx` (a JavaScript script holding `</` or `/>`; 728 of them in PrimeVue, whose
  showcase pages keep code samples of templates in strings); 0 differences from the
  reference, 0 kernel failures.
- **Parts alone:** 4,700 script blocks (2,659 TypeScript, 11 TSX, 2,030 JavaScript), 3,949 read,
  0 differences, the same 751 deferred.
- **Graphs:** each project indexed with the kernel and with `CODEGRAPH_KERNEL=0` gives the same
  graph as the build before this change.
- **Damaged texts** (three copies, two seeds): 44,104 texts, 0 differences, 0 failures, 0
  timeouts; 7,554 deferred (6,091 `part-preparse`, 1,463 `part-deferred`).
- **Scrambled texts** (eight a document, two seeds): 99,234 texts, 0 differences, 0 failures;
  3,018 deferred (1,695 `part-preparse`, 1,323 `part-deferred`).
- **Adversarial texts** (three seeds of 60,000, built from the scanners' own delimiters: Options
  API heads, spreads, directives, mustaches, template literals, kebab tags, CRLF, BOM, characters
  outside the BMP): 180,000 texts, 0 differences, 0 failures; 19,484 deferred (13,383
  `part-preparse`, 6,101 `part-deferred`). `scan-budget` is pinned by tests (a regex literal that
  never closes, repeated; 300 nested template literals in the template and in the options).
- **Other formats through the Vue entry:** 11,436 files of 26 projects in other languages and
  the test fixtures, read as Vue components: 0 failures, 0 differences, 4 deferred.
- **Speed**, generated files at 0.3, 1.2 and 3.9 MB, the kernel against the reference (macOS,
  medians of 7): mostly markup with template calls 9 / 31 / 104 ms against 19 / 37 / 120 ms; one
  large TypeScript `<script setup>` 75 / 301 / 977 ms against 157 / 620 / 2,076 ms; one large
  Options API component 68 / 258 / 843 ms against 192 / 1,541 / 12,679 ms; very many component
  tags and no script 7 / 28 / 93 ms against 9 / 25 / 78 ms (decoding 76,000 references costs the
  kernel more than the reference's scan does). The kernel grows with the file's size in every
  shape; the reference's options scan does not. Whole-project speed was not measured for Vue.

## Astro results

An Astro component (`astro-extractor.ts`) is kind `astro` in an `astro` file
(`codegraph-kernel/src/doc/astro.rs`). Its parts are the frontmatter and every JavaScript
`<script>` element with a body, all read as TypeScript whatever the tag says, all folded per
instance, the frontmatter first. The markup scanner is `sfc.rs`'s Astro host, as it was; the
template's calls use Svelte's callee scan. No deferral class is added.

The quirks kept, each pinned by a test:

- The frontmatter is the extractor's own reading (`extractFrontmatter`), not the scanner's
  `astroFrontmatterEnd`: both trim each line of `split('\n')` (so a CR, a BOM, U+2028 and trailing
  spaces around a fence are no matter), take the first non-blank line as the opening fence and the
  next line that is `---` as the closing one, and so always agree on whether there is one. A fence
  with other text on its line, four dashes, or no closing fence is no frontmatter; a second
  frontmatter is markup. Its covered lines run from the opening fence to the closing one.
- A `{` group left open at the end of a line is looked for on the line with its complete groups
  removed, and its calls take their columns from the ORIGINAL line's last `{`: in
  `{open(x, {inner` the call `open` is given the column of `{inner`. A `}` earlier on the line
  moves the open group's `{` past it. No complete group can follow an open one (its `{` would
  have closed at the later `}`).
- The keywords skipped are `if`, `await` and `function` only; `{$store(1)}` names `store` (the
  `\b` before `$` fails), as in Svelte. `Fragment`, `Code` and `Debug` give no reference, and a
  tag in an HTML comment of the markup does.
- A script whose tag says JavaScript is still a TypeScript part, so JavaScript's `mayHoldJsx`
  hook is never asked: an Astro part defers only by TypeScript's hooks.
- The reference skips a covered line by testing every covered range for every line; the kernel
  marks the lines once.

Nine projects (the Astro docs, astro.build, astro-paper, astroship, astro-theme-cactus, the
storefront, ScrewFast, the components, layouts and pages of the Cloudflare docs, and bloc's docs
site):

- **Documents:** 930, of which 921 read by the kernel and 9 deferred, all `part-preparse` for
  `VARIANCE_HINT`, all in the Cloudflare docs (prose such as ", in order" in a comment); 0
  differences from the reference, 0 kernel failures.
- **Parts alone:** 1,044 TypeScript blocks (905 frontmatters, 139 scripts), 1,035 read, 0
  differences, the same 9 deferred.
- **Graphs:** each project indexed with the kernel and with `CODEGRAPH_KERNEL=0` gives the same
  graph as the build before this change.
- **Damaged texts** (22 copies of each component, the format's own pieces among the damage), two
  seeds: 42,780 texts, 40,373 read, 0 differences, 0 failures; 2,407 deferred, 1,993
  `part-deferred` and 414 `part-preparse`. A damaged copy can repeat an earlier one that deferred,
  with other copies read in between; the engine's defer memo answers it without asking the kernel,
  so the sweep now remembers the last document that deferred, not the last one read.
- **Scrambled texts** (108 of each component, from its own tokens and the format's), two seeds:
  202,740 texts, 201,284 read, 0 differences, 0 failures; 1,456 deferred, 1,438 `part-deferred`
  and 18 `part-preparse`.
- **Random texts** from the format's own pieces (fences, every kind of script, open and complete
  groups, JSX comments, the built-ins, characters outside ASCII), three seeds:
  180,000 texts, 154,164 read, 0 differences, 0 failures; 25,836 deferred, 15,866
  `part-deferred` and 9,970 `part-preparse`.
- **Hand texts** for every doubt of the reading, each as written, with CRLF, with lone CRs, with
  a BOM and with U+2028 before each newline, under ten paths: 3,350 texts, 0 differences; 130
  deferred `part-preparse` (`blankFlowSyntax`, under a `.js` path), 45 `part-deferred`.
- **Other formats through the Astro entry:** 14,497 files of other languages and formats (26
  projects, the test fixtures and SvelteKit), each read as an Astro component: 14,266 read, 0
  differences, 0 failures; 231 deferred, 227 `part-deferred` and 4 `part-preparse`.
- **Speed** (macOS, medians of 7, interleaved), generated files at 0.3, 1.2 and 3.9 MB, the
  kernel against the reference: markup with template calls 1.33x, 1.17x and 1.20x (9, 24 and 83
  ms); a frontmatter of declarations 1.86x, 2.33x and 2.28x (87, 325 and 1,152 ms); many short
  elements and component tags 4.8x, 14x and 52x (4, 15 and 51 ms, where the reference's test of
  every covered range for every line takes 19, 215 and 2,641 ms). The kernel's time grows with the
  size in all three shapes; the same results on both sides. The projects' own speed was not
  measured in this change.

## CFML results

A CFML file is a document of kind `cfml` in a `cfml` file (`.cfc`, `.cfm`) or a `cfscript` one
(`.cfs`), read by `doc/cfml.rs` as `cfml-extractor.ts` reads it: the two modes, the tag walk over
the tag grammar's tree (vendored unpatched, parsed as UTF-16 as the wasm parses it), the re-parse
loop for a `<cfscript>` body that ran over a close tag, and the parts (a bare script whole, each
`<cfscript>` body, the tag expressions as one synthesized text, each `<cfquery>` body) read by the
cfscript walker through `parts.rs` and folded back in the reference's order. `parts.rs` gained
`cfscript` and `cfquery` in its part languages and a dispatch to their walker; nothing else in the
shared layer changed.

Fifteen projects (Preside-CMS, TestBox, cfwheels, qb, ContentBox, MasaCMS, coldbox-platform,
commandbox, FarCry core, fw1, and five tag-based applications: Galleon, Soundings, com.sebtools,
lighthousepro, Model-Glue) and Lucee, file by file:

- **Tag trees:** the native UTF-16 tree equals the wasm tree node for node on all 13,568 files
  (11,237 clean and ASCII, 2,271 clean with characters outside ASCII, 60 with an error), 40,704
  damaged and 122,112 scrambled texts. Parsed as UTF-8, 1,371 of them differ, every one a tree with
  an error.
- **Documents:** 13,568, every one read by the kernel, none deferred; 0 differences from the
  reference in emission order, 0 kernel failures.
- **Parts alone:** every part the reference hands a grammar, read by the kernel's part function
  against `new TreeSitterExtractor`: 18,157 (14,858 cfscript, 3,299 cfquery), every one read, 0
  differences.
- **Graphs:** each project but Lucee indexed with the kernel and with `CODEGRAPH_KERNEL=0` gives
  the same graph as the build before this change, as do the 26 projects of other languages and
  the test fixtures.
- **Damaged texts** (three copies, two seeds): 53,472 texts, 0 differences, 0 failures, none
  deferred. **Scrambled texts** (six a file, two seeds): 106,944, the same. **Random texts** from
  the format's own pieces: 180,000 as `.cfc` and 60,000 as `.cfs`, three seeds, 0 differences;
  2 deferred (`part-timeout`: a part that parsed past the deadline, on both arms).
- **Other formats through the CFML entry:** 2,374 files of five projects in other languages and
  the test fixtures, each as a `.cfc`, a `.cfm` and a `.cfs`: 0 failures, 0 differences.
- **Speed** (macOS, medians of 7, interleaved), generated files at 0.3, 1.2 and 3.9 MB, the
  kernel against the reference: 0.4 to 0.6 of the reference's time in seven shapes (a bare-script
  component, one large `<cfscript>`, thousands of `<cffunction>` tags, of small `<cfscript>`
  blocks, of `#…#` expressions, plain HTML, nested `<cfif>` ladders); thousands of `<cfinclude>`
  tags 47 / 198 / 623 ms against 112 / 728 / 9,629 ms (the reference looks up each include's
  scope over every node). The kernel grows with the file's size in every shape.

## MyBatis XML results

The reader (`doc/mybatis.rs`) ports `mybatis-extractor.ts` whole: the comment blanker (a CDATA
section stepped over, a comment blanked to spaces with its newlines kept, either one unclosed
running to the end), the root (`<mapper>` with a namespace, else `<sqlMap>` with or without one,
the body running to the first closing tag or the end), the statement pattern with its
backreference and lazy body, the attribute pattern, the include pattern, the SQL preview of the
docstring and the signature. The patterns are matched as JavaScript backtracks them, in linear
time where the reference rescans: the closing tags of each verb are listed once and looked up, the
`>` of the text are indexed once, the refid matches of a statement are found once, and the preview
is built as a stream that stops at its 200th unit. A text that holds neither `<mapper` nor
`<sqlMap` gives its file node from its bytes, without being read further. The reference's quirks
are kept and pinned by `mybatis-torture.xml` and `ibatis-torture.xml`: a `</select>` inside CDATA
closes the statement; `data-id` is read as an id; a self-closing statement runs to the next
closing tag of its verb and swallows what lies between; of two refids in one tag the last is read,
and its value may run past the `>`; `a < b … >` is one tag to the preview; only the first root is
read; a mapper without a namespace is read as an `sqlMap`; a namespace-less `sqlMap` splits a
statement's id on its last dot; and a statement's node id hashes its offset in the text, so two
statements of one name on one line (a `databaseId` pair) keep two nodes.

Ten projects (MyBatis itself, mall, RuoYi, JeecgBoot, Mapper, iBatis 2, PageHelper, and three of
ordinary XML: the Spring Framework, Maven and the Android architecture samples):

- **Documents:** 5,191 XML files, all read by the kernel, none deferred; 0 differences from the
  reference, 0 kernel failures.
- **Graphs:** each project indexed with the kernel and with `CODEGRAPH_KERNEL=0` gives the same
  graph as the build before this change; so do the error-tree repositories and the test fixtures.
- **Damaged texts** (each file with one random edit, three copies, two seeds): 41,552 texts, 0
  differences, 0 failures, 0 timeouts, none deferred.
- **Scrambled texts** (5 to 95 of a file's own tokens, ten a file, two seeds): 114,268 texts, 0
  differences, 0 failures, none deferred.
- **Random texts** from a vocabulary of the format's pieces (tags, attributes, quotes, comments,
  CDATA, characters outside the BMP), three seeds: 180,000 texts, 0 differences; 14 deferred
  `preview-surrogate`. Hand-built texts (47 shapes, 940 texts): 0 differences, 40 deferred
  `preview-surrogate`, the shapes built to cut a pair.
- **Other formats through the MyBatis entry:** 11,411 files of the error-tree repositories and the
  test fixtures, read as XML: 0 failures, 0 differences.
- **Speed** (macOS, medians of 7, interleaved), the kernel against the reference, generated
  mappers at 0.3, 1.2 and 3.9 MB: many statements with includes 8 / 25 / 96 ms against
  15 / 43 / 137 ms; a comment around every other statement 8 / 21 / 91 ms against
  14 / 43 / 129 ms; one statement holding the whole size of SQL 1 / 5 / 16 ms against
  9 / 32 / 135 ms; ordinary XML with no mapper 0 / 0 / 1 ms against 10 / 36 / 94 ms. Statements
  that never close, with includes and `<` that have no `>`, the shapes the reference rescans, at
  0.02, 0.08 and 0.3 MB: 0 / 0 / 1 ms against 1 / 9 / 120 ms. The kernel is faster at every
  size; from 1.2 to 3.9 MB its time grows a little faster than the size in the two shapes that
  make tens of thousands of nodes (the reference's a little slower).

## Liquid results

A Liquid template (`.liquid`) and a Shopify theme's JSON template or section group (a `.json`
file under `templates/` or `sections/` of a theme, which `detectLanguage` gives to Liquid) are kind
`liquid` in a `liquid` file, read by `doc/liquid.rs` as `liquid-extractor.ts` reads them. Liquid
embeds no code the engine parses, so a Liquid document has no parts and loads no grammar:
`DOCUMENT_KINDS` maps `liquid → liquid`, `DOCUMENT_PART_GRAMMARS` gives it none, and `liquid` is in
`DEFAULT_ROUTED`.

- **What is ported.** The tag pattern the reference runs over the text (a lazy body to the first
  `%}`, one unit earlier after a `-`), the `{% comment %}` and `{% raw %}` regions it skips, the
  braced and `{% liquid %}` spellings of each tag (a body split on `\n`, a `comment` or `raw` line
  silencing the lines after it), the four argument patterns (a capture's lookahead and lazy bare
  name included), the `{% schema %}` search with its `lastIndex` moves, the line table, and the
  allocator's `:<column>` ids. A theme file is read by a port of `jsonc-parser`'s scanner and
  `parseTree` (comments and trailing commas allowed, any error links nothing, the first of a key
  written twice), a schema's name by a port of `JSON.parse` (strict, the last of a key written twice
  at the first one's place, array-index keys first in `Object.values`).
- **Quirks kept.** The file node's id is a hash like any node's; references carry neither a file
  path nor a language; a `.json` path is a theme file only in lower case; a tag written over lines
  keeps its first line and an end column one match past its start; a schema whose name is a
  translation object takes `en`, or the first value, or `schema`; a schema inside a region moves
  the search past the region's end.
- **Speed by construction.** The reference rescans to the end of the text for each `{%` with no
  `%}` after it and for each `{% schema %}` with no `{% endschema %}` (quadratic); the port finds
  each in a sorted list of positions, so no scan has a budget.

Fourteen projects (Dawn, the skeleton, reference, Tailwind starter, Hydrogen, Bootshop, Sunrise and
Tradewind themes, Shopify's theme tools and theme check, the Liquid gem's own templates, and the
Jekyll themes Type-on-Strap, minima and Minimal Mistakes, whose pages were also read as `.liquid`
files):

- **Documents:** 1,013 (913 templates, 100 theme JSON files), all read by the kernel; 0
  differences from the reference, 0 deferred, 0 kernel failures.
- **Graphs:** each project indexed with the kernel and with `CODEGRAPH_KERNEL=0` gives the same
  graph as the build before this change (15 of 15, both parsers); so do the 26 projects of other
  languages and the test fixtures, and a sweep of every language routed and a Svelte sweep count
  the same as before.
- **Damaged texts** (each document with one random edit, 22 copies, two seeds): 46,598 texts, 0
  differences, 0 failures, 0 deferred.
- **Scrambled texts** (a document's own tokens and Liquid's delimiters, 108 copies, two seeds):
  220,834 texts, 0 differences, 0 failures, 0 deferred.
- **Random texts:** 180,000 templates from a vocabulary of Liquid's pieces and 60,000 theme files
  from JSON's, 0 differences; 60,000 texts built to be mostly valid (theme files with comments,
  trailing commas, escapes and keys written twice; schemas with every shape of name), 0
  differences, 5,683 deferred (3,576 `lone-surrogate`, 2,107 `schema-name`); and 234 texts written
  by hand for each doubt met while porting, 0 differences, 5 deferred (`lone-surrogate`).
- **Other files through the Liquid entry:** 20,778 files of the projects of other languages, two
  Svelte projects and the test fixtures, each read as a template and as a theme file: 0 failures,
  0 differences, none deferred.
- **No reference failure is a kernel one:** megabytes in one tag, one `{% liquid %}` body, one
  schema, one comment, one name or one JSON string, read the same and without an error by both.
- **Speed** (macOS, medians of 7, interleaved), generated files at 0.3, 1.2 and 3.9 MB, the kernel
  against the reference: very many tags and one schema 12 / 40 / 122 ms against 12 / 91 / 723 ms;
  one `{% liquid %}` body of tens of thousands of lines 10 / 43 / 141 ms against 13 / 45 / 164 ms;
  very many assigns and captures on one line 14 / 59 / 201 ms against 14 / 55 / 194 ms; a theme
  file of thousands of sections 1 / 5 / 20 ms against 15 / 23 / 75 ms. The kernel grows with the
  file's size in every shape. The reference's quadratic shapes (medians of 3, at 0.03, 0.1 and
  0.3 MB): `{%` with no `%}` after it 0 / 0 / 1 ms against 120 / 1,185 / 11,700 ms, `{% schema %}`
  with no end 0 / 0 / 1 ms against 8 / 63 / 550 ms.

## Delphi forms results

A Delphi form (`.dfm`, `.fmx`, the extension lowercased) is kind `dfm` in a `pascal` file, read by
`doc/dfm.rs`, line for line `dfm-extractor.ts`. It has no parts and no grammar: the reader is the
file node, the four line patterns (an `object`/`inherited`/`inline` line, an `On…` event line,
an `end` line, and the start of a multi-line value, `= (` or `= <`), ported by hand on code units
like Svelte's, and the stack of open components. The reference's quirks are kept, each pinned by
the fixtures `torture.dfm` and `torture.fmx`:

- a multi-line value ends at the first line whose last character, spaces trimmed, is its closer,
  so a nested collection's `end>` ends the outer one and the item's `end` then closes the
  component; a string line ending in `)` ends a `Strings = (` list early;
- an `object` line that ends in `= (` is read as the start of a value, not as a component;
- an event is a line of exactly `OnName = Handler`; anything after the handler but spaces makes it
  no event;
- the file node is named by the path's last `/` piece (a `\` is not a separator), or the whole
  path when that piece is empty, and its id is the hashed id, not `file:<path>`;
- a component left open keeps its start line as its end line, and an `end` with only the root
  open is ignored.

Pascal's `preParse` is never applied to a form, and with a binary that does not read `dfm` a form
goes to `DfmExtractor` and never to the Pascal walker, on either entry point.

Eleven Delphi projects (SynEdit, HeidiSQL, DWScript, DelphiMVCFramework, Double Commander,
Graphics32, Horse, the JEDI Code Library, mORMot2, Skia4Delphi and Embarcadero's RAD Studio 12
demos):

- **Forms:** 1,259 (822 with CRLF, 4 with a BOM), all read by the kernel; 0 deferred, 0
  differences from the reference, 0 kernel failures. The projects' Pascal sources beside them: 0
  differences.
- **Graphs:** ten of the projects indexed whole with the kernel and with `CODEGRAPH_KERNEL=0`
  give the same graph as the build before this change (SynEdit with the error-tree set's other
  projects and the test fixtures, 27 the same on both parsers).
- **Damaged texts** (each form with one random edit, eight copies, two seeds): 20,144 texts, 0
  differences, 0 failures, 0 deferred.
- **Scrambled texts** (a form's own tokens, forty a form, two seeds): 100,720 texts, 0
  differences, 0 failures, 0 deferred.
- **Random texts** of form tokens (stray `object`/`end` lines, unclosed `(` and `<` values, CRLF,
  tabs), six seeds of 60,000 over two vocabularies: 360,000 texts, 0 differences, 0 failures,
  0 deferred; and 432 texts written by hand for line ends, a BOM, characters outside the BMP and
  paths: 0 differences on a form path.
- **Other files through the form entry:** 28,273 files of 34 projects in many languages and the
  test fixtures, read as forms: 0 failures, 0 differences.
- **Speed** (macOS, medians of 7, interleaved), generated forms at 0.3, 1.2 and 3.9 MB, the
  kernel against the reference: very many components with events 6 / 14 / 52 ms against
  8 / 15 / 49 ms; components nested deep 3 / 14 / 49 ms against 3 / 12 / 44 ms; one image held
  in a long hex value 0 / 1 / 3 ms against 1 / 4 / 9 ms; one long line 0 / 1 / 2 ms against
  2 / 6 / 19 ms. Both grow with the file's size in every shape. Where a form is mostly
  components the time goes to the nodes, their ids and the result's decoding, which both arms
  pay, and the kernel is no faster than the reference there.

## Razor results

Eight ASP.NET Core and Blazor projects (eShopOnWeb, radzen-blazor, ant-design-blazor, abp, a
server repository's views, aspnetcore, eShop, blazor-samples) and roslyn's views and components:

- **Documents:** 8,393, of which 8,372 read by the kernel and 21 deferred; 0 differences from the
  reference, 0 kernel failures. Deferred: 19 `part-deferred` (a C# block with a parse error and a
  character outside ASCII: 16 in ant-design-blazor, 3 in radzen-blazor; a Blazor `@code` block
  that holds markup is a C# tree with an error) and 2 `part-preparse` (JavaScript's `mayHoldJsx`,
  roslyn).
- **Parts alone:** 6,728 blocks (6,513 C# code blocks, 215 JavaScript scripts; no project has a
  TypeScript script, which the inline, hand-built and random texts cover), 6,707 read, 0
  differences, the same 21 deferred.
- **Graphs:** each project indexed with the kernel and with `CODEGRAPH_KERNEL=0` gives the same
  graph as the build before this change (aspnetcore and roslyn compared file by file only; of the
  server repository, whose whole dump is longer than a JavaScript string, the two projects that
  hold its views).
- **Damaged texts** (each document and three copies with one random edit, two seeds): 67,144
  texts, 0 differences, 0 failures, 0 timeouts; 1,695 deferred (1,670 `part-deferred`, 25
  `part-preparse`).
- **Scrambled texts** (each document and eight texts of its own tokens and Razor's delimiters,
  two seeds): 151,074 texts, 0 differences, 0 failures; 2,884 deferred (2,838 `part-deferred`, 46
  `part-preparse`).
- **Random texts** of Razor's own vocabulary (directives, code blocks, component tags, scripts
  with Razor in them, comments, CRLF, BOM, characters outside the BMP), three seeds: 180,000
  texts, 0 differences, 0 failures; 15,698 deferred (12,124 `part-deferred`, 3,574
  `part-preparse`).
- **Hand-built texts** (one for every doubt the reading of the reference left): 279 texts, 0
  differences, 0 failures; 6 deferred `part-preparse`.
- **Other formats through the Razor entry:** 11,529 files of 26 projects in other languages, the
  test fixtures and a Svelte project, each read as a `.razor` and as a `.cshtml` file: 0
  failures, 0 differences, 5 deferred.
- **Speed** (macOS, medians of 7, interleaved), generated files at 0.3, 1.2 and 3.9 MB, the kernel
  against the reference: markup with many expressions and component tags 4 / 10 / 36 ms against
  4 / 13 / 41 ms; one large `@code` block 71 / 274 / 898 ms against 138 / 528 / 1,752 ms; one
  large script with Razor in it 32 / 129 / 425 ms against 79 / 283 / 946 ms; very many small
  `@{ }` blocks 81 / 312 / 1,004 ms against 459 / 5,512 / 53,252 ms. The kernel grows with the
  file's size in every shape; the reference does not in the last (it counts a block's line from
  the start of the file). Whole projects were not timed for this change.

## Godot resources results

The reader (`doc/godot.rs`) ports `godot-resource-extractor.ts` line for line: the line-end
normalization (`\r\n` and a lone `\r` are both line ends), the multi-line string state, in which a
line is a value and never a section, with `project.godot`'s rule that a line starting with `;`
outside a string is a comment whose quotes open nothing; the section header pattern, whose
attribute group's `.*` backs off to the last `]` that only spaces follow; the attribute pattern and its alternatives (double-quoted, single-quoted,
`ExtResource(…)`, bare); ExtResource ids in the Godot 4 (`ExtResource("1_a")`) and Godot 3
(`ExtResource( 1 )`) forms; the `script = ExtResource(…)` line, of which the last one sets the
owner's return type; scene paths and their resolution against the root, a child met before any
root included; nodes, external resources, sub-resources, the resource and its `script_class`;
connections, with their `calls` reference to `<script>::<method>` when the `to` node runs a script
and their heuristic `references` edge whose metadata holds the signal and the method; the
reference dedup (once per source, kind and name); and the closing pass over every quoted `res://`
path. `\s` and `trim()` are JavaScript's, `\w` is ASCII, and columns are UTF-16 units of the
normalized line, as `indexOf` counts them. The reference finds each path's line by counting the
newlines before its offset and the line's start by summing the lines before it, for every path;
the reader keeps the line starts once and is linear. The quirks are pinned by `torture.tscn`,
`torture.tres` and `torture-project.godot` and by 22 inline texts, each as written, with CRLF and
with a BOM; a connection's metadata is compared as its own JSON as well. The one class of its
own, `negative-column`, is above.

Three projects, every `.tscn`, `.tres` and `project.godot` file: Lorien (`17e32227`),
Pixelorama (`3bfdc273`) and godot-demo-projects (`b761b4cd`):

- **Documents:** 833, all read by the kernel, none deferred; 0 differences from the reference,
  0 kernel failures (17,680 nodes, 18,107 edges and 6,757 references on the reference's side).
- **Graphs:** each project indexed with the kernel and with `CODEGRAPH_KERNEL=0`
  (`scripts/dump-graph.mjs` after a full init) gives byte-identical dumps.
- **Damaged and scrambled texts** (each file, three damaged copies and three scrambled texts of
  its own tokens and the format's delimiters, seeds 101, 202, 11 and 23): 23,324 texts with the
  files as written, 23,321 read, 0 differences, 0 failures, 0 timeouts; 3 deferred
  `negative-column` (one each for seeds 101, 11 and 23, none for 202).
- **Speed:** not measured for this change; the reader is linear where the reference rescans.
- **Re-run on 2026-12-28**, rebased on `upstream/main` `6b9839fe` under #3225's `2285fef9`
  (whose resource extractor is unchanged), the three projects and a private Godot 4 game client
  (96 resource files): 929 documents, all read, 0 differences, 0 deferred; with three damaged
  copies and six scrambled texts of each, seeds 101, 202, 11 and 23: 37,160 texts, 37,157 read,
  0 differences, 0 failures, 0 timeouts, 3 deferred `negative-column` (seeds 101, 11 and 23, as
  before). Full-init dumps with the kernel and with `CODEGRAPH_KERNEL=0` byte-identical on all
  four.

## A recipe for the next format

1. **Read the reference whole** (the extractor, and every helper it calls), and list its quirks
   before porting: they are what parity is made of. Svelte's include a template call `{$state(1)}`
   that gives a reference named `state` (the `\b` before `$` fails), a template column counted from
   the `{` and so one past the expression, and a rune filter that runs over the script's
   references too.
2. **Choose the kind and the language.** Add the kind to `doc::DOCUMENTS` and a match arm to
   `doc::extract`; on the TypeScript side, to `DOCUMENT_KINDS` (or to `documentKindOf` when the
   path decides) and its part grammars to `DOCUMENT_PART_GRAMMARS`. Route it by its language.
3. **Reuse the layer.** `text.rs` for code units and JavaScript's classes, `sfc.rs` for the
   markup scanner (it already has the Astro host, and the element patterns Vue and Razor read),
   `parts.rs` for a part, `values.rs` to read a part back and write the result, `fold.rs` for a
   component's fold.
4. **Port the patterns by hand**, matched as JavaScript backtracks them, and give any scan that
   could rescan a step budget and a deferral class of its own.
5. **Defer what is not sure.** A part whose reading depends on a hook that is not ported, a part
   the walker defers, a deadline passed: each is a class, counted and pinned by a test. A hook the
   kernel applies (`crate::preparse::PRE_PARSE`) is applied to a part by `parts.rs` with the
   document's path; nothing more is needed for a new format.
6. **Check the wire.** If the format sets a reference language or `filePath`, or gives nodes
   another language, it already fits; anything else is an ABI change.
7. **Prove it:** the parity sweep over real projects in documents mode, the parts gate, graphs
   against the base build with both parsers, damaged and scrambled sweeps of two seeds, the
   adversarial profile, the format's entry over other files, speed at 0.3, 1.2 and 3.9 MB in
   several shapes, and the regression gate.
