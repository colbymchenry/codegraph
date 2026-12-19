/**
 * Kernel routing — which languages go through the native kernel, and the
 * single entry point the extraction path calls.
 *
 * Routing policy is deliberately TS-side and per-language (migration plan §2):
 * a language routes to the kernel only after its equivalence gate passes;
 * everything else stays on the wasm path forever if need be. Rollback per
 * language = removing it from DEFAULT_ROUTED (or CODEGRAPH_KERNEL=0 for all).
 *
 * Routing status: TypeScript/TSX/JavaScript/JSX are default-routed (R3 gate
 * passed 2026-07-16 — full-index dumps byte-identical on express/excalidraw/
 * vscode, control repo unchanged; see the migration plan §4a). Override with
 *   CODEGRAPH_KERNEL_LANGS=<langs|all>  (replaces the default set), or
 *   CODEGRAPH_KERNEL=0                  (kill switch, everything → wasm).
 *
 * Documents (docs/design/kernel-documents.md): a file of a template format is
 * a document, read whole by the kernel (`codegraph-kernel/src/doc/`,
 * `extractDocument`) by its KIND and the file's language, two things: the
 * kind names the format's reader (`svelte`, `vue`), the language is what the
 * result is decoded with. A Svelte component is kind `svelte` in a `svelte`
 * file, a Vue component kind `vue` in a `vue` file;
 * a Delphi form is kind `dfm` in a `pascal` file, and a `.cfs` file
 * kind `cfml` in a `cfscript` file (named by its caller, below). Routing is by the
 * file's language like any language (`svelte`, `vue`, in DEFAULT_ROUTED; named in
 * CODEGRAPH_KERNEL_LANGS the same way; off with the kill switch).
 * An Astro component is kind `astro` in an `astro` file, its frontmatter and
 * JavaScript `<script>` elements read as TypeScript parts.
 * A CFML file is kind `cfml` in a `cfml` file (`.cfc`, `.cfm`) or a
 * `cfscript` one (`.cfs`), but `cfscript` is also the language of a CFML
 * file's parts, and the CFML extractor's call for a `.cfs` file's bare
 * script has the file's own path, text and language: nothing in the call
 * tells the document from its part. So the CFML branch of extractFromSource
 * names the kind (tryKernelExtract's `documentKind`), and a call without it
 * is a part, whatever its path. A CFML document is routed by `cfml`, the
 * kind's own language, for a `.cfs` file too (`CODEGRAPH_KERNEL_LANGS=cfscript`
 * routes the parts alone, as before documents), and the two memos below
 * hold the kind, so a `.cfs` document that deferred never answers its own
 * part's call.
 * `extractFromSource` asks tryKernelExtract first and runs the format's
 * TypeScript extractor on null, the reference and the fallback. The kernel
 * reads a document's embedded scripts (its parts) itself, inside the one
 * call, so a part never reaches the slots below, which key on (path, text,
 * language). A part whose walker defers or runs past the budget defers the
 * whole document (`defer:`), never `timeout:`, so the reference reads it
 * with its own budget per part. The loader lists the kinds a binary reads
 * apart from its languages (`contractInfo().documents`): an older binary
 * lists none, and every template file stays with the TypeScript extractor.
 * A MyBatis or iBatis mapper is kind `mybatis` in an `xml` file: every XML
 * file is one, and one that holds no mapper gives its file node alone.
 * A Godot scene, resource or project file is kind `godot_resource` in a
 * `godot_resource` file.
 * A Liquid template (and a Shopify theme's JSON file, `liquid` by
 * detectLanguage) is kind `liquid` in a `liquid` file, and has no parts.
 *
 * Pre-parse hooks (docs/design/kernel-preparse.md): a language's `preParse`
 * rewrites a file's text just before the grammar parses it. For a language
 * the loaded binary lists in `contractInfo().preParse` (C#, TypeScript, TSX,
 * Kotlin, Pascal, PHP, Swift, VB.NET, COBOL, JavaScript and JSX, and ArkTS,
 * whose hook is TypeScript's under its own id), the route hands
 * `extractFileAsWritten` the text as written and the kernel applies the hook
 * itself, reading a re-export's statement from the text as written where
 * TypeScript's hook says so, Pascal's signatures where its hook changed the
 * text, and every text from the text as written for JavaScript
 * (`readAsWritten`: the tree is the rewritten text's, so no stand-in reaches
 * the graph and the route's stand-in check, storesStandIn, is not made), and
 * parsing a text a hook made longer (VB.NET, COBOL) under the budget the
 * reference gives the text the hook wrote (ranPast). For every other language,
 * and with a binary that lists none, the route applies the hook here and
 * hands `extractFile` the text it wrote (the hoist, preParsedSource), as
 * before. A document's parts get their language's hook inside the kernel,
 * where it applies it, and defer the document where it does not.
 * C's hook (`c`, listed too) can change the text's length: the kernel scales
 * the parse budget from the base this route passes by the length of the text
 * it wrote, as the reference does, and a timeout names that budget.
 * C++'s hook (`cpp`, listed too, the Metal and CUDA dialects by the path) can
 * change it the same way. An Objective-C++ file's C++ part, read one by one
 * through extractWithGrammar, is a `cpp` text like any other: handed over as
 * written, with the `.mm` file's path, which the hook reads as the reference
 * does.
 * Objective-C's hook (`objc`, listed too: React Native extern shims, then the
 * Foundation enum macros and the lone macro lines it shares with C) keeps the
 * text's length and reads nothing as written; an Objective-C++ file's
 * Objective-C parts are handed over as written too.
 * An Objective-C++ file (`.mm`) is read whole where the binary reads documents
 * of kind `objcpp` (2026-12-08): a document in an `objc` file, named by the
 * Objective-C++ branch of extractFromSource and by the parse worker
 * (tryKernelExtract's and tryKernelExtractRaw's `documentKind`, as a `.cfs`
 * file's `cfml` is named), routed with `objc`, read only when the reference
 * could read each of its parts (the C++ and the Objective-C grammars loaded).
 * The kernel splits it, reads its C++ items, its Objective-C and its message
 * sends with those languages' hooks and walkers, and merges them as
 * extractObjcpp does; where extractObjcpp gives null it gives the Objective-C
 * reading of the whole file. The document is handed over as written (no
 * hoist, whatever hook its language has). A document that defers (a part
 * whose walker defers, a parse past the budget) is extractObjcpp's, its parts
 * through this route one by one as above; so is every `.mm` file with a
 * binary that reads no such document. A call that names no kind is a
 * language's, whatever its path: an Objective-C++ file's part.
 *
 * CommonJS references (`commonJsRequireRefs`, a `require('./x')` as the
 * file's import of the module): for a language the binary lists in
 * `contractInfo().commonJsRequires` (JavaScript, JSX, TypeScript, TSX), a
 * file handed to `extractFileAsWritten` comes back with them after its
 * walker's rows (the route asks for them, its sixth argument: written on
 * request, so an older route's four-argument call keeps its meaning), read as TreeSitterExtractor reads them (from the text the
 * hook wrote for TypeScript and TSX, from the text as written for JavaScript
 * and JSX), and the route reads none beside the tables, nor does the parse
 * worker's transport carry any (KernelRawResult.requiresWritten). A file the
 * route hoists (`extractFile`, which writes none), every file with a binary
 * that lists none, and a document (whose parts read their own) read them
 * here as before, from the source as written.
 *
 * C++ methods a file's own macros define (`appendCppMacroMethods`,
 * cpp-macro-methods.ts): for a language the binary lists in
 * `contractInfo().cppMacroMethods` (C++), a whole file handed to
 * `extractFileAsWritten` comes back with them after its walker's rows when
 * the caller asks (its seventh argument): extractFromSource asks for a C++
 * file through tryKernelExtract, and the parse worker's fast path through
 * tryKernelExtractRaw, which then keeps every C++ file. extractFromSource
 * runs the TypeScript pass on any other result (kernelMintedCppMacroMethods
 * says which): a deferred file, a timed-out one, a binary that lists none.
 * An Objective-C++ file's C++ part is never asked for them, as the reference
 * never runs the pass on it.
 */

import * as path from 'path';
import type { ExtractionResult, Language } from '../../types';
import { commonJsRequireRefs } from '../commonjs-requires';
import { indexParseBudgetMs, parseTimeoutResult, resolveParseTimeoutMs } from '../parse-budget';
import { EXTRACTORS } from '../languages';
import { isGrammarLoaded } from '../grammars';
import {
  getKernel,
  kernelSupports,
  kernelReadsDocument,
  kernelAppliesPreParse,
  kernelWritesCommonJsRequires,
  kernelMintsCppMacroMethods,
  type KernelBuffers,
  type KernelModule,
} from './loader';
import { decodeExtractBuffers } from './decode';
import { pushAll } from '../../utils';
import {
  KERNEL_ABI_VERSION as LAYOUT_ABI,
  META as LAYOUT_META,
  NONE as LAYOUT_NONE,
} from './layout';

export { getKernel, kernelSupports, kernelReadsDocument, kernelAppliesPreParse, resetKernelForTests } from './loader';
export { kernelWritesCommonJsRequires } from './loader';
export { kernelMintsCppMacroMethods } from './loader';
export { decodeExtractBuffers } from './decode';

/**
 * Languages routed to the kernel by default (gate-passed only — see the
 * per-language tracker in docs/design/rust-kernel-migration-plan.md §4).
 * Per-file safety valve regardless of routing: a file whose parse tree
 * contains ERRORS defers to the wasm extractor (error recovery differs
 * between UTF-8 and UTF-16 parsing — wasm's recovery is canonical), unless
 * the language's error-tree policy lets the kernel parse the file again as
 * UTF-16, which builds the reference's own tree, and read that
 * (codegraph-kernel/src/tree.rs, docs/design/kernel-error-trees.md). Python,
 * Java, Go, C, Objective-C, Pascal, Solidity, Nix, COBOL, Erlang, CFScript
 * and CFQuery do so, and every other language for its all-ASCII files; no
 * language defers every such file any more.
 * Python, Java, Go, C, Objective-C and Pascal parse every file once, as UTF-16
 * only (that tree is the reference's on every text for them), so a file with
 * an error costs them one native parse, not two.
 */
const DEFAULT_ROUTED: ReadonlySet<Language> = new Set<Language>([
  // TypeScript, TSX, JavaScript and JSX (R3 gate, 2026-07-16) read their
  // files with parse errors natively too when the text is all ASCII
  // (2026-12-03, policy Ascii: these grammars' scanners ask the platform
  // about characters), at parity in emission order
  // (docs/design/kernel-error-trees.md); a file with a parse error and a
  // character outside ASCII still defers.
  'typescript',
  'tsx',
  'javascript',
  'jsx',
  // Java reads its files with parse errors natively too (2026-12-02), on the
  // same UTF-16 parse as Python, at parity in emission order
  // (docs/design/kernel-error-trees.md): no Java file defers for a parse error.
  'java',
  // Python reads its files with parse errors natively too (2026-12-02): the
  // kernel parses them as UTF-16, the reference's own tree, and is at
  // parity on them in emission order (docs/design/kernel-error-trees.md), so
  // no Python file defers for a parse error.
  'python',
  // Go reads its files with parse errors natively too (2026-12-02), on the
  // same UTF-16 parse, at parity in emission order
  // (docs/design/kernel-error-trees.md): no Go file defers for a parse error.
  'go',
  // R7a (2026-07-17): parity swept 0-diff on redis/git/fmt/protobuf/ALS
  // (2,389 files compared) + full-init dump-diffs byte-identical. C and C++
  // read their files with parse errors natively too (2026-12-02), routine for
  // macro-heavy code: the kernel parses them as UTF-16, the reference's
  // own tree, and is at parity on them in emission order
  // (docs/design/kernel-error-trees.md). C reads every such file; C++ every
  // all-ASCII one (its scanner asks the platform about characters), so only
  // a C++ file with a parse error and a character outside ASCII defers.
  // C's preParse and C++'s are applied by the kernel itself (2026-12-08,
  // docs/design/kernel-preparse.md).
  'c',
  'cpp',
  // R7b (2026-07-20): parity swept 0-diff on ripgrep/tokio/rust-analyzer
  // (2,108 files byte-parity) + full-init dump-diffs byte-identical. Rust
  // reads its all-ASCII files with parse errors natively too (2026-12-03),
  // on the same UTF-16 parse as C++, at parity in emission order
  // (docs/design/kernel-error-trees.md): its scanner asks the platform about
  // characters, so only a Rust file with a parse error and a character
  // outside ASCII still defers (the compiler's and rust-analyzer's broken
  // test inputs, newer syntax than the grammar's).
  'rust',
  // R7b (2026-07-20): parity swept 0-diff on serilog/Newtonsoft.Json/jellyfin
  // (3,229 files byte-parity) + full-init dump-diffs byte-identical ×3. C#
  // reads its all-ASCII files with parse errors natively too (2026-12-03), on
  // the same UTF-16 parse as C++, at parity in emission order
  // (docs/design/kernel-error-trees.md): its scanner asks the platform about
  // characters, so only a C# file with a parse error and a character outside
  // ASCII (as its preParse leaves it) still defers. Its preParse (the `#if`
  // directives blanked) is applied by the kernel itself where the binary
  // lists `csharp` in `contractInfo().preParse` (2026-12-08), and hoisted
  // here otherwise.
  'csharp',
  // R7b (2026-07-20): parity swept 0-diff on sinatra/jekyll/rails (3,763
  // files byte-parity, 0 deferrals — ruby error incidence is 0.00%) +
  // full-init dump-diffs byte-identical ×3. Ruby reads its all-ASCII files
  // with parse errors natively too (2026-12-03), on the same UTF-16 parse as
  // Rust, at parity in emission order (docs/design/kernel-error-trees.md):
  // its scanner asks the platform about characters, so only a Ruby file with
  // a parse error and a character outside ASCII still defers. Ordinary Ruby
  // has almost no such file; the test inputs of Ruby's parsers have many.
  'ruby',
  // R7b (2026-07-20): parity swept 0-diff on monolog/laravel-framework/
  // symfony (13,950 files byte-parity) + full-init dump-diffs byte-identical
  // ×3. PHP reads its all-ASCII files with parse errors natively too
  // (2026-12-03, policy Ascii: its scanner asks the platform about
  // characters), on the text its preParse wrote, at parity in emission order
  // (docs/design/kernel-error-trees.md): only a PHP file with a parse error
  // and a character outside ASCII still defers (templates and parsers' test
  // inputs, where the errors are; 0–0.1% of framework code has one).
  'php',
  // R7b (2026-07-20): parity swept 0-diff on Alamofire/vapor/swift-nio (720
  // clean files byte-parity; Alamofire's 348 #1020 property nodes reproduced
  // exactly) + full-init dump-diffs byte-identical ×3. Swift reads its
  // all-ASCII files with parse errors natively too (2026-12-04), on the same
  // UTF-16 parse as C++ and Rust, at parity in emission order
  // (docs/design/kernel-error-trees.md). Measured on tree-sitter-swift
  // 0.7.4: 6% of Alamofire's Swift files have one, 0.5% of IceCubesApp's,
  // 3% of GRDB.swift's, 13% of swift-crypto's, 6% of
  // swift-composable-architecture's, 0.8% of swift-protobuf's and 28% of
  // the Swift compiler's test inputs (`#if` around half a declaration,
  // syntax newer than the grammar); its scanner asks the platform about
  // characters, so only a Swift file with a parse error and a character
  // outside ASCII still defers (54 of those 636 files).
  'swift',
  // R7b (2026-07-20): parity swept 0-diff on okio/okhttp/kotlinx.coroutines
  // (1,861 clean files byte-parity; KMP expect/actual synthesis identical —
  // 412 edges both arms on kotlinx.coroutines) + full-init dump-diffs
  // byte-identical ×3. Kotlin reads its all-ASCII files with parse errors
  // natively too (2026-12-04), on the same UTF-16 parse as Rust, at parity in
  // emission order (docs/design/kernel-error-trees.md): the `fun interface`
  // recovery of the reference's hook and the PHANTOM errors (the error flag
  // and no ERROR node) included. Its scanner asks the platform about
  // characters, so only a Kotlin file with a parse error and a character
  // outside ASCII still defers. On the grammar in use (d6af96d) okio,
  // kotlinx.coroutines, ktor, nowinandroid, mihon and wire parse with no
  // error at all; the compiler's own broken test files are where errors are.
  // Its preParse (`fun interface`, a qualified receiver's qualifier, a
  // primary constructor on the line after its class, a `when` guard, `..<`,
  // `?.()`) is applied by the kernel itself where the binary lists `kotlin`
  // in `contractInfo().preParse` (2026-12-08), and hoisted here otherwise.
  'kotlin',
  // R7b batch 4 (2026-07-20): parity swept 0-diff on dplyr/ggplot2/shiny +
  // AnomalyDetection + full-init dump-diffs byte-identical ×3. R error
  // incidence is ~0% (deferrals 0/0/0/1 across the gate repos — the 1 is a
  // moustache-template pseudo-R file, both-arm). R reads its all-ASCII
  // files with parse errors natively too (2026-12-04), on the same UTF-16
  // parse as C++, at parity in emission order
  // (docs/design/kernel-error-trees.md): its scanner asks the platform about
  // characters, so only an R file with a parse error and a character outside
  // ASCII still defers. Real R almost never has one (on tree-sitter-r 1.2.0,
  // 1 of shiny's 280 files, an app template, and 3 of R's own 963): the
  // files with errors are templates and a formatter's or a parser's test
  // inputs, so any other deferral on an R sweep is a walker-bug signal.
  'r',
  // R7b batch 4 (2026-07-20): one walker, two dialects. Parity swept 0-diff
  // on kong/lazy.nvim/lua-resty-core (lua) + lune/Fusion (luau) + full-init
  // dump-diffs byte-identical. Lua and Luau read their all-ASCII files with
  // parse errors natively too (2026-12-04), on the same UTF-16 parse as
  // Rust, at parity in emission order (docs/design/kernel-error-trees.md):
  // both scanners ask the platform about characters, so only a file with a
  // parse error and a character outside ASCII still defers. Ordinary Lua has
  // almost no such file (kong 1 of 1,312, lazy.nvim none); Luau written in
  // `.lua` files, as much Roblox code is, has them in most files (every
  // annotation is an error to the Lua grammar: NevermoreEngine 1,388 of
  // 1,814), and Luau newer than its grammar in some (lune 3 of 222, Fusion
  // 8 of 113, Cmdr 69 of 86).
  'lua',
  'luau',
  // R7b batch 4 (2026-07-20): parity swept 0-diff on os-lib/cats + scala3
  // compiler/src + library/src + full-init dump-diffs byte-identical.
  // Error incidence is bimodal: mainstream Scala-2-style repos ~0-2%
  // (os-lib 0%, cats 1.8%) but scala-3-frontier code runs 10-18% with
  // PHANTOM-dominated error sets (hasError=true, no ERROR and no MISSING
  // node). Scala reads its all-ASCII files with parse errors natively too
  // (2026-12-04), phantoms included, on the same UTF-16 parse as C++, at
  // parity in emission order (docs/design/kernel-error-trees.md): its
  // scanner asks the platform about characters, so only a Scala file with a
  // parse error and a character outside ASCII still defers.
  'scala',
  // R7b batch 4 (2026-07-20): parity swept 0-diff on shelf/bloc/flutter +
  // full-init dump-diffs byte-identical. Error incidence was 3.4-20.7% on
  // grammar d4d8f3e (empty object patterns, an unnamed `library;`), which
  // 0038280 parses. Dart reads its all-ASCII files with parse errors natively
  // too (2026-12-04), on the same UTF-16 parse as C++, at parity in emission
  // order (docs/design/kernel-error-trees.md): its scanner asks the platform
  // about characters, so only a Dart file with a parse error and a character
  // outside ASCII still defers.
  'dart',
  // Milestone 1 of the all-Rust engine (2026-11-30): parity swept 0-diff on
  // nix-darwin / home-manager / ALL of nixpkgs + full-init dump-diffs
  // byte-identical. Nix reads its files with parse errors natively too
  // (2026-12-02), on the same UTF-16 parse as Python, at parity in emission
  // order (docs/design/kernel-error-trees.md): no Nix file defers for a parse
  // error, so any deferral on a nix sweep is a walker-bug signal.
  'nix',
  // Rust-port milestone 1 (2026-11-30): parity swept 0-diff on CompactGUI/
  // PolicyPlus/PCL/staxrip/SCrawler + roslyn's VB compiler (1,552 clean files,
  // full objects in order) + full-init dump-diffs byte-identical. The native
  // grammar is the patched govindbanura revision the shipped wasm rebuilds
  // byte-identical from. Error incidence 0–13% both-arm grammar reality
  // (column-0 GoTo labels, `x!Key` dictionary access, unsupported `Default`
  // members) — SCrawler/PCL sweeps use --max-deferral 0.2; a deferral JUMP is
  // the bug signal. preParse (the appended final newline) rides the hoist.
  // VB.NET reads its all-ASCII files with parse errors natively too
  // (2026-12-04), on the same UTF-16 parse as C++, from the text its preParse
  // wrote, at parity in emission order (docs/design/kernel-error-trees.md):
  // its scanner asks the platform about characters, so a VB.NET file with a
  // parse error and a character outside ASCII still defers. That is most of
  // them in real code: Visual Studio writes a byte order mark at the start of
  // a file, and a file with one is not all ASCII.
  'vbnet',
  // Milestone 1 (2026-11-30): parity swept 0-diff on terraform-aws-vpc /
  // terraform-google-kubernetes-engine / cloudposse terraform-aws-components
  // + terraform-aws-eks and opentofu's .tf/.tfvars/.tofu files (4,004 clean
  // files byte-parity of 4,007) + full-init dump-diffs byte-identical ×4.
  // Terraform reads its all-ASCII files with parse errors natively too
  // (2026-12-04), on the same UTF-16 parse as C++, at parity in emission
  // order (docs/design/kernel-error-trees.md): its scanner asks the platform
  // about characters, so only a Terraform file with a parse error and a
  // character outside ASCII still defers. Real Terraform almost never has an
  // error (the files with one are tools' deliberately invalid test inputs),
  // so any deferral on an ordinary module sweep is a walker-bug signal.
  'terraform',
  // Rust-port milestone 1 (2026-11-30): a dialect of the TS/JS walker (the
  // reference is TypeScript's extractor plus the ArkUI shapes). Parity swept
  // 0-diff on HarmoneyOpenEye / CoolMallArkTS / the OpenHarmony samples
  // monorepo + full-init dump-diffs byte-identical; the native grammar is
  // crate tree-sitter-arkts =0.2.0, every table identical to the shipped
  // wasm. preParse (TypeScript's, offset-preserving) is applied by the kernel
  // under `arkts` as under `typescript` (contractInfo().preParse), its
  // re-exports read as written there; an older binary hoists it. ArkTS
  // reads its files with parse errors natively too when the text is all
  // ASCII (2026-12-03, policy Ascii, as TypeScript), at parity in emission
  // order (docs/design/kernel-error-trees.md); one with a character outside
  // ASCII still defers, so a deferral is a broken file outside ASCII.
  'arkts',
  // Rust-port milestone 1 (2026-11-30): parity swept 0-diff on v3-core/
  // openzeppelin-contracts/chainlink-evm/optimism contracts-bedrock + the
  // solc compiler's own semantic/syntax test corpus (6,017 clean files) +
  // full-init dump-diffs byte-identical ×3. Error incidence is the 2024
  // grammar's lag behind the language (named mapping parameters, file-level
  // events, `using … global`): 0% on v3-core, 3% chainlink, 13% OZ, both
  // arms. Solidity reads those files natively too (2026-12-02), on the same
  // UTF-16 parse as Python and Java, at parity in emission order
  // (docs/design/kernel-error-trees.md): no Solidity file defers for a parse
  // error, so any Solidity deferral is the bug signal.
  'solidity',
  // Rust port milestone 1 (2026-11-30): parity swept 0-diff on cowboy/
  // ejabberd/emqx (3,112 clean files incl. the OTP .app/.app.src resource
  // files) + full-init dump-diffs byte-identical ×3. Erlang error incidence
  // is 0% on cowboy/ejabberd and 0.51% on emqx (newer syntax the 0.19
  // grammar lacks, both arms). Since 2026-12-02 a file with a parse error is
  // read natively too (policy All, docs/design/kernel-error-trees.md): no
  // Erlang file defers for a parse error, so any deferral is a walker-bug
  // signal.
  'erlang',
  // Objective-C, routed by default since 2026-12-02. The walker was at parity
  // (0-diff on AFNetworking / SDWebImage / react-native) but opt-in, because
  // a quarter to a third of real Objective-C files have parse errors and each
  // paid a native parse before the wasm one. The kernel now reads those files
  // itself, on the same UTF-16 parse as Python, at parity in emission order
  // (docs/design/kernel-error-trees.md): no Objective-C file defers for a
  // parse error, so none is parsed by both engines. A `.mm` reaches the kernel in parts
  // (objcpp-extractor.ts): its Objective-C parts here, its C++ parts as C++.
  // Since 2026-12-08 it is read whole, a document of kind `objcpp` routed with
  // `objc` (the header), where the binary reads one; in parts where it defers.
  // Parity 0-diff in emission order on AFNetworking / SDWebImage / Texture /
  // YYKit / realm-swift / FLEX / RestKit / ShareKit / CocoaLumberjack /
  // asi-http-request (3,314 files, 364 read from a tree with an error, 318
  // `.mm` on the engine path) + full-init graphs identical to the reference's
  // on all ten. Extraction measured 1.21x-2.48x faster than the reference on
  // the ten (realm-swift, the most error-heavy, 1.21x).
  // Its preParse is applied by the kernel itself (2026-12-08,
  // docs/design/kernel-preparse.md).
  'objc',
  // Pascal / Delphi (2026-12-02): the walker is at parity (0-diff on SynEdit /
  // HeidiSQL / mORMot2 / DelphiMVCFramework / DWScript / doublecmd / jcl /
  // graphics32 / horse, full objects in emission order) and reads the files
  // with parse errors natively too, a quarter to most of real Pascal code
  // (Delphi syntax the grammar lacks even after preParse): the kernel parses
  // them as UTF-16, the reference's own tree, and reads the routine
  // headers of the source text where that tree has errors, as the reference
  // does (docs/design/kernel-error-trees.md). No Pascal file defers for a
  // parse error. Every Pascal file is parsed once, as UTF-16 only (until
  // 2026-12-03 a broken one paid a UTF-8 parse first, which seldom stopped
  // early on Pascal). Built with clang the parse costs 0.6x the wasm parse,
  // and whole-repository extraction measured 1.71x-2.50x the reference's
  // speed on the nine repositories on macOS (DWScript, 84% of its files
  // broken, 4.9 vs 8.3 s; mORMot2 6.4 vs 11.5 s). Built with MSVC the native
  // Pascal parse measured 1.35-2x the wasm one (Windows, 2026-12-01), so
  // there the parse alone can cost more than the reference's: what each
  // platform measured is in docs/design/kernel-error-trees.md.
  // Signatures read the source as written: a binary that applies Pascal's
  // preParse itself (contractInfo().preParse) is handed the source as written
  // and reads them from it where its own hook changed the file; for an older
  // binary the route hoists the hook and passes the source as written when
  // preParse changed the file (signatureSourceFor). A `.dfm`/`.fmx` form never
  // reaches the walker: it is a document of kind `dfm` (documentKindOf), read
  // by the kernel's form reader where the binary has one and by DfmExtractor
  // otherwise.
  'pascal',
  // COBOL: routed by default by the maintainer's decision (2026-12-02: the
  // native engine is the default, not the TypeScript one), now that the
  // kernel reads its files with parse errors itself (a quarter to a half of
  // real COBOL files have one): it parses them again as UTF-16, the
  // reference's own tree, at parity in emission order
  // (docs/design/kernel-error-trees.md), so no COBOL file defers for a parse
  // error. Not routed before (2026-12-01) because each such file paid a
  // native parse before the wasm one: 0.95x of the reference on beg-cobol and
  // 0.84x to 0.91x on five repositories of small files (mapa, cobol-check,
  // cobol-unit-test, COBOL-Roguelike, cobol-programming-course).
  // Measured after the change (2026-12-02, macOS, extraction of every COBOL
  // file routed against the reference, medians of five interleaved rounds):
  // 2.26x-6.26x the reference's speed on thirteen repositories, those five
  // among them (mapa 2.26x, cobol-check 2.70x, cobol-unit-test 3.79x,
  // COBOL-Roguelike 3.27x, cobol-programming-course 3.65x), beg-cobol 2.73x,
  // CardDemo 6.26x, CobolCraft 5.00x, proleap 5.64x, cics-genapp 4.23x, koopa
  // 5.88x, with every file that has an error parsed twice natively (UTF-8,
  // then UTF-16).
  // preParse (the free-format shift and the SQL include periods) rides the
  // hoist: both arms parse and report positions in its output.
  'cobol',
  // CFScript and CFQuery: routed by default by the maintainer's decision
  // (2026-12-02: the native engine is the default, not the TypeScript one).
  // One walker reads the parts of a CFML file the CFML extractor hands a
  // grammar (a bare-script file, `<cfscript>` bodies and tag expressions as
  // cfscript, `<cfquery>` bodies as cfquery), reached through
  // extractWithGrammar; the tag walk (`cfml`) stays TypeScript. Engine-path
  // parity 0-diff in emission order on fw1 / coldbox-platform / Preside-CMS /
  // cfwheels / farcrycore / all of Lucee and five more repositories, full-init
  // dumps byte-identical, graphs identical to the reference's routed or not.
  // Extraction of every CFML file, routed against the reference
  // (tree-sitter-cfml 0.26.46, re-measured 2026-12-02 on macOS): 1.23x-1.89x
  // the reference's speed on ten of eleven repositories (fw1 1.84x,
  // coldbox-platform 1.82x, Lucee 1.65x, ContentBox 1.58x, farcrycore 1.23x,
  // commandbox 1.73x, Preside-CMS 1.74x, cfwheels 1.88x, TestBox 1.89x, qb
  // 1.85x), but 0.76x on MasaCMS (1.31x without the file below), because a
  // part with a parse error paid a native parse before the wasm one: its
  // `core/templates/theme.zip.cfm`, a 1.5 MB zip archive with a .cfm name, is
  // read as one bare script, was parsed natively for about 2 s, deferred, and
  // was parsed again by the wasm grammar. Since 2026-12-03 the kernel reads
  // a CFScript or CFQuery part with a parse error itself (policy All: both
  // scanners answer from the wasm runtime's tables, so its UTF-16 tree is the
  // reference's), at parity in emission order on the part and on the engine
  // path (docs/design/kernel-error-trees.md): no part defers for a parse
  // error, so any deferral is a walker-bug signal. Measured after the change
  // (2026-12-03, macOS, medians of five interleaved rounds): MasaCMS 1.26x the
  // reference (the zip read natively in 1.9 s, the reference 2.3 s), Lucee
  // 1.63x, cfwheels 1.83x, farcrycore 1.25x.
  'cfscript',
  'cfquery',
  // GDScript: the walker (codegraph-kernel/src/gdscript.rs) reproduces
  // languages/gdscript.ts and the shared walks it runs through, in emission
  // order, on the grammar the shipped wasm is a straight compile of (the
  // vendored PrestonKnopp 8ecb27e sources). Parity 0-diff on Lorien,
  // Pixelorama and godot-demo-projects + full-init dumps byte-identical. A
  // file with a parse error is read natively too (policy All: the grammar's
  // scanner asks the platform nothing), at parity in emission order on
  // damaged and scrambled files (docs/design/kernel-error-trees.md): no
  // GDScript file defers for a parse error.
  'gdscript',
  // Documents (docs/design/kernel-documents.md): a template format read
  // whole by the kernel, its embedded scripts through the same walkers.
  // Svelte (2026-12-07) is at parity in emission order with the TypeScript
  // extractor on real projects, damaged and scrambled texts; a component the
  // kernel cannot be sure of (a script whose tree has an error and a
  // character outside ASCII) defers and the TypeScript extractor reads it. A
  // TypeScript script is read from the text TypeScript's preParse writes,
  // applied by the kernel (2026-12-08, docs/design/kernel-preparse.md), where
  // it deferred before; a JavaScript script JavaScript's preParse may change
  // is read as written on the tree of the text the hook writes, applied by
  // the kernel, where it deferred before.
  'svelte',
  // Vue (2026-12-08) is at parity in emission order with the TypeScript
  // extractor on real projects, damaged and scrambled texts, its Options API
  // members and template calls included; a component the kernel cannot be
  // sure of (the cases Svelte defers, a `lang="tsx"` script read as a
  // TypeScript one, and a template or options object nested or rescanned
  // past the scans' own budget) defers and the TypeScript extractor reads it.
  'vue',
  // Astro (2026-12-08): the frontmatter and every JavaScript `<script>` read as
  // TypeScript parts, at parity in emission order with the TypeScript extractor
  // on real projects, damaged and scrambled texts; a component whose part the
  // walker defers defers. A part TypeScript's preParse changes is read from
  // the text the hook writes, applied by the kernel (2026-12-08), where it
  // deferred before.
  'astro',
  // CFML (2026-12-08): every `.cfc`, `.cfm` and `.cfs` file is a document of
  // kind `cfml`, read whole by the kernel (tag walk, re-parse loop, parts,
  // tag expressions), at parity in emission order with the CFML extractor on
  // real projects, damaged, scrambled and random texts
  // (docs/design/kernel-documents.md, "CFML results"). A file the kernel
  // cannot be sure of (a parse past the deadline, markup nested past the tag
  // walk's cap, a part that defers) defers, and the CFML extractor reads it,
  // its parts through the kernel as before. Routes `.cfs` documents too:
  // `cfml` is the kind's language (see the header).
  'cfml',
  // MyBatis and iBatis mapper XML (2026-12-08): every `.xml` file is a
  // document of kind `mybatis`, read whole by the kernel at parity in
  // emission order with the MyBatis extractor on real mappers, ordinary XML,
  // damaged, scrambled and random texts; a file that holds no mapper gives
  // its file node alone, from its bytes. A document whose statement's
  // 200-unit docstring would cut a character outside the BMP in half defers
  // and the TypeScript extractor reads it.
  'xml',
  // Liquid (2026-12-08): a template and a Shopify theme's JSON template or
  // section group, read whole by the kernel at parity in emission order with
  // the TypeScript extractor on real themes, damaged, scrambled and random
  // texts. It has no parts. A file the kernel cannot be sure of (JSON nested
  // deeper than its readers go, a schema name that is no string, a name or a
  // section type written with half of a surrogate pair) defers and the
  // TypeScript extractor reads it.
  'liquid',
  // Delphi forms (2026-12-08): a `.dfm`/`.fmx` file is kind `dfm` in a
  // `pascal` file, routed with `pascal` above, at parity in emission order
  // with DfmExtractor on real projects, damaged and scrambled texts. A form
  // has no parts and never defers but for the walkers' own guards.
  // Razor (`.cshtml` views, `.razor` Blazor components) is at parity in
  // emission order with the TypeScript extractor on real projects, damaged,
  // scrambled and random texts: its `@code` / `@functions` / `@{` blocks are
  // read as C# parts, its `<script>` blocks as JavaScript or TypeScript parts
  // after their Razor is blanked. A view the kernel cannot be sure of (a
  // part's walker deferring, a brace or a bracket the reference rescans to
  // the end past the work budget, Razor in a script nested too deep) defers
  // and the TypeScript extractor reads it. Its C# blocks and TypeScript
  // scripts are read from the text their language's preParse writes, and its
  // JavaScript scripts as written on the tree of the text JavaScript's
  // preParse writes, each hook applied by the kernel.
  'razor',
  // Godot text resources (`.tscn` scenes, `.tres` resources, `project.godot`):
  // a document of kind `godot_resource`, read whole by the kernel
  // (codegraph-kernel/src/doc/godot.rs) in emission order with the
  // GodotResourceExtractor. It has no parts. A document where the reference
  // would store a column of -1 (a connection whose line holds no `to=`)
  // defers and the TypeScript extractor reads it.
  'godot_resource',
]);

/**
 * The document kind of a language every file of which is a document (a
 * template format the kernel reads whole, `extractDocument`). A kind is not a
 * language: a format read in files of a grammar language by their extension
 * (a Delphi form in `pascal`, Objective-C++ in `objc`) gets its kind from
 * {@link documentKindOf} by the path (a Delphi form by isDelphiForm, `dfm`).
 */
const DOCUMENT_KINDS: Partial<Record<Language, string>> = {
  svelte: 'svelte',
  vue: 'vue',
  astro: 'astro',
  // Not `cfscript`: a `.cfs` document is named by the CFML branch of
  // extractFromSource (tryKernelExtract's `documentKind`), as its part is not.
  cfml: 'cfml',
  xml: 'mybatis',
  liquid: 'liquid',
  razor: 'razor',
  godot_resource: 'godot_resource',
};

/** The document kind the kernel reads `filePath` of `language` as, or undefined for a language's file. */
function documentKindOf(filePath: string, language: Language): string | undefined {
  if (isDelphiForm(filePath, language)) return 'dfm';
  return DOCUMENT_KINDS[language];
}

/**
 * The grammars a document kind's parts are read with. The reference reads a
 * part with `new TreeSitterExtractor`, which reports a grammar that did not
 * load as the part's error; the kernel has every grammar compiled in, so it
 * reads a document only when the reference could read each part.
 */
const DOCUMENT_PART_GRAMMARS: Record<string, readonly Language[]> = {
  svelte: ['typescript', 'javascript'],
  vue: ['typescript', 'tsx', 'javascript'],
  astro: ['typescript'],
  // The tag grammar too: without it the CFML extractor reports
  // `cfml grammar not loaded` for a tag-based file.
  cfml: ['cfml', 'cfscript', 'cfquery'],
  mybatis: [],
  liquid: [],
  dfm: [],
  razor: ['csharp', 'javascript', 'typescript'],
  // An Objective-C++ file's reads: its C++ items, its Objective-C, its message sends.
  objcpp: ['cpp', 'objc'],
  godot_resource: [],
};

/** Whether the kernel reads documents of `kind` now: in the binary, and the reference's grammars for its parts loaded. */
function documentReadable(kind: string): boolean {
  return kernelReadsDocument(kind) && (DOCUMENT_PART_GRAMMARS[kind] ?? []).every((part) => isGrammarLoaded(part));
}

/** The document kind `filePath` is routed to the kernel as, or undefined (a language's file, or not routed). */
function documentRoute(filePath: string, language: Language): string | undefined {
  const kind = documentKindOf(filePath, language);
  return kind !== undefined && isRouted(language) && documentReadable(kind) ? kind : undefined;
}

/**
 * The language of a document kind its caller names that is no language's
 * every file: an Objective-C++ file (`.mm`) is kind `objcpp` in an `objc`
 * file, named by the Objective-C++ branch of extractFromSource, and routed
 * with `objc`.
 */
const NAMED_KIND_LANGUAGES: Readonly<Record<string, Language>> = { objcpp: 'objc' };

/** The language a document kind is routed by: the one whose files are all documents of it (`cfml` for kind `cfml`). */
function kindLanguage(kind: string): Language | undefined {
  if (NAMED_KIND_LANGUAGES[kind] !== undefined) return NAMED_KIND_LANGUAGES[kind];
  return (Object.keys(DOCUMENT_KINDS) as Language[]).find((language) => DOCUMENT_KINDS[language] === kind);
}

/** Whether a document of `kind`, named by the caller, goes to the kernel now: routed by the kind's language, and readable. */
function namedDocumentRoutes(kind: string): boolean {
  const language = kindLanguage(kind);
  return language !== undefined && isRouted(language) && documentReadable(kind);
}

/**
 * Per-language TS post-pass over the decoded result — the escape hatch for
 * logic `.scm` queries can't express (macro salvage, dialect sniffing,
 * wrapper-based component recognition). Runs synchronously after decode,
 * before the framework extract() hooks the caller applies. Keep these SMALL:
 * anything heavy belongs in the Rust emitter.
 */
export type KernelPostPass = (result: ExtractionResult, source: string) => void;
const POST_PASSES: Partial<Record<Language, KernelPostPass>> = {
  // (none yet — R2+)
};

/**
 * The preParse hoist (checklist §arch-1): a language with a `preParse` hook
 * that the loaded binary does not apply itself (every hook of a binary built
 * before the hooks; for one that lists `cpp`, the C++ macro blanking with its
 * metal #1121 and cuda #1172 dialects is the kernel's) has
 * it applied HERE, before the kernel call, so both arms parse identical bytes.
 * The wasm fallback path is untouched — TreeSitterExtractor applies the same
 * hook itself on the RAW source it receives, so a kernel error/defer still
 * extracts identically. `filePath` rides along for the extension-gated
 * dialect blanks (`.metal` attributes; `.cu`/`.cuh` + content-gated CUDA).
 * A language the binary applies the hook for is never hoisted (hoistedSource).
 */
function preParsedSource(filePath: string, source: string, language: Language): string {
  // A document is read from its text as written, as its format's extractor
  // reads it: a Delphi form is no Pascal source for Pascal's preParse.
  if (documentKindOf(filePath, language) !== undefined) return source;
  const pre = EXTRACTORS[language]?.preParse;
  return pre ? pre(source, filePath) : source;
}

/**
 * The text the route hands the kernel for a language's file: the hoist's
 * output (preParsedSource), or undefined when the loaded binary applies the
 * language's `preParse` hook itself (`kernelAppliesPreParse`), which is then
 * handed the source as written (`extractFileAsWritten`). A document, by the
 * path or named by the caller, is never the second: it is read from its text
 * as written by its kind's reader.
 */
function hoistedSource(filePath: string, source: string, language: Language, documentKind?: string): string | undefined {
  // A document named by its caller is read from its text as written too,
  // whatever hook its file's language has (Objective-C's, for a `.mm` file).
  if (documentKind !== undefined) return source;
  if (documentKind === undefined && documentKindOf(filePath, language) === undefined && kernelAppliesPreParse(language)) {
    return undefined;
  }
  return preParsedSource(filePath, source, language);
}

/**
 * The source as written, for the kernel to read signatures from, when the
 * language's signatures read it (`signatureAsWritten`: Pascal, whose preParse
 * blanks parameter attributes a signature still shows) and preParse changed
 * the file. Undefined otherwise, which leaves the kernel call as it was. Only
 * for a hoisted call: a binary that applies the language's hook itself has the
 * source as written as its input (`extractFileAsWritten`).
 */
function signatureSourceFor(source: string, pre: string, language: Language): string | undefined {
  return pre !== source && EXTRACTORS[language]?.signatureAsWritten === true ? source : undefined;
}

/**
 * A Delphi form (`.dfm`, `.fmx`, the extension lowercased, as
 * extractFromSource tests it) is language `pascal` but is no Pascal source: it
 * is a document of kind `dfm` (documentKindOf), which the kernel reads with
 * its form reader, and DfmExtractor where the kernel does not. The Pascal
 * walker never reads one: with a binary that reads no `dfm` the kernel steps
 * aside for it (unreadDocument), on the parse worker's undecoded fast path too.
 */
function isDelphiForm(filePath: string, language: Language): boolean {
  if (language !== 'pascal') return false;
  const ext = path.extname(filePath).toLowerCase();
  return ext === '.dfm' || ext === '.fmx';
}

/**
 * Whether the file's re-exports keep their statements as written while the
 * kernel reads the preParsed bytes (`reExportAsWritten`: TypeScript's
 * `export type *`, #2474), for a hoisted file. The decoded result then takes
 * those import nodes' signatures from `source` by their lines and columns
 * (an approximation of TreeSitterExtractor's `importSource`, which reads the
 * statement and its module name by UTF-16 offsets), and the undecoded fast
 * path steps aside for it. A binary that applies TypeScript's hook itself
 * reads them as written in the kernel, as the reference does, and neither
 * step is taken.
 */
function keepsReExportsAsWritten(source: string, pre: string, language: Language): boolean {
  return pre !== source && EXTRACTORS[language]?.reExportAsWritten?.(source) === true;
}

/**
 * Whether the kernel stored a stand-in that the language's `preParse` wrote
 * where the file writes something else (`readAsWritten`: a reserved word as a
 * JSX name, #3498), for a hoisted file: given the hook's output, the kernel
 * reads the bytes it parsed, so the file is then the wasm extractor's, which
 * reads it as written. Nearly every such file stores none: the renamed word
 * is an attribute's name in a function's body. A binary that applies the
 * hook itself (`contractInfo().preParse`) reads every text as written, so
 * nothing it stores can hold a stand-in, and the check is not made (`pre` is
 * undefined for such a file).
 */
function storesStandIn(source: string, pre: string, language: Language, arena: Buffer): boolean {
  if (pre === source) return false;
  const extractor = EXTRACTORS[language];
  return extractor?.standInStored?.(arena) === true;
}

/** Each re-export import node's signature, read from `source` by the node's span. */
function restoreReExportSignatures(result: ExtractionResult, source: string): void {
  let lineStarts: number[] | null = null;
  for (const node of result.nodes) {
    if (node.kind !== 'import' || !node.signature?.startsWith('export')) continue;
    if (!lineStarts) {
      lineStarts = [0];
      for (let i = source.indexOf('\n'); i !== -1; i = source.indexOf('\n', i + 1)) lineStarts.push(i + 1);
    }
    const start = lineStarts[node.startLine - 1]! + node.startColumn;
    const end = lineStarts[node.endLine - 1]! + node.endColumn;
    node.signature = source.slice(start, end).trim();
  }
}

/**
 * A file of a document kind the loaded binary does not read (a Delphi form
 * and a binary built before forms): the kernel steps aside, so the file goes
 * to its format's extractor and never to its language's walker.
 */
function unreadDocument(filePath: string, language: Language): boolean {
  const kind = documentKindOf(filePath, language);
  return kind !== undefined && !documentReadable(kind);
}

function isRouted(language: Language): boolean {
  const env = process.env.CODEGRAPH_KERNEL_LANGS;
  if (env === undefined || env === '') return DEFAULT_ROUTED.has(language);
  if (env === 'all') return true;
  return env
    .split(',')
    .map((s) => s.trim())
    .includes(language);
}

/**
 * True when `language` would be extracted by the kernel right now: routed,
 * and a grammar language in the loaded binary's `languages`, or a language
 * whose files are documents of a kind in its `documents` (Svelte, Astro).
 */
export function kernelRoutes(language: Language): boolean {
  if (!isRouted(language)) return false;
  if (kernelSupports(language)) return true;
  const kind = DOCUMENT_KINDS[language];
  return kind !== undefined && documentReadable(kind);
}

/**
 * Run the kernel on one file: a document by its kind (`extractDocument`),
 * any other file by its language, from the source as written where the
 * kernel applies the language's hook itself (`pre` undefined,
 * `extractFileAsWritten`) and from the hoist's output otherwise
 * (`extractFile`). `mintMacroMethods`: ask `extractFileAsWritten` for the
 * methods the file's own macros define (macroMethodsMintedByKernel).
 */
function kernelExtract(
  kernel: KernelModule,
  filePath: string,
  source: string,
  pre: string | undefined,
  language: Language,
  budgetMs: number,
  documentKind?: string,
  mintMacroMethods = false
): KernelBuffers {
  const kind = documentKind ?? documentRoute(filePath, language);
  if (kind !== undefined) return kernel.extractDocument!(filePath, pre ?? source, kind, language, budgetMs);
  // The kernel scales the budget from its base by the length of the text
  // the hook wrote, as the reference does (C's hook can change it); the
  // sixth argument asks for the file's CommonJS references.
  if (pre === undefined) {
    return kernel.extractFileAsWritten!(
      filePath,
      source,
      language,
      budgetMs,
      resolveParseTimeoutMs(process.env.CODEGRAPH_PARSE_TIMEOUT_MS),
      kernelWritesCommonJsRequires(language),
      mintMacroMethods
    );
  }
  return kernel.extractFile(filePath, pre, language, budgetMs, signatureSourceFor(source, pre, language));
}

/**
 * The budget a parse that ran past it was given. A file the route hoisted is
 * parsed under `budgetMs`, computed from the text it handed over. A file
 * whose hook the kernel applied (`pre` undefined) is parsed under the budget
 * the reference gives the text the hook wrote (`indexParseBudgetMs(parsed.length)`
 * in TreeSitterExtractor), which differs where the hook changes the text's
 * length across a step (VB.NET appends a line feed, COBOL shifts a
 * free-format file seven columns, C's can make it shorter or longer): the
 * kernel scales the base this route passes by that text's length and names
 * the budget in its `timeout:` message ("the parse ran past its {ms}ms budget").
 */
function ranPast(message: string, pre: string | undefined, budgetMs: number): number {
  if (pre !== undefined) return budgetMs;
  const named = /ran past its (\d+)ms budget/.exec(message);
  return named ? Number(named[1]) : budgetMs;
}

/**
 * Whether the kernel's buffers already hold the file's CommonJS references:
 * the route handed it the source as written (`pre` undefined, so
 * `extractFileAsWritten`, which it then asked for them) and the binary
 * writes them for the language. When
 * not, they are read beside the tables (commonJsRequireRefs), as before.
 */
function requiresWrittenByKernel(pre: string | undefined, language: Language): boolean {
  return pre === undefined && kernelWritesCommonJsRequires(language);
}

/**
 * Whether the kernel's buffers will hold the methods the file's own macros
 * define: the caller asked, the route handed the kernel the source as written
 * (`pre` undefined, so `extractFileAsWritten`), and the binary mints them for
 * the language. When not, extractFromSource runs the TypeScript pass.
 */
function macroMethodsMintedByKernel(asked: boolean, pre: string | undefined, language: Language): boolean {
  return asked && pre === undefined && kernelMintsCppMacroMethods(language);
}

/**
 * The results whose macro-defined methods the kernel minted
 * (kernelMintedCppMacroMethods): kept beside the result, so its shape is the
 * reference's.
 */
const mintedByKernel = new WeakSet<ExtractionResult>();

/**
 * Whether the kernel minted the methods the file's own macros define into
 * `result` (tryKernelExtract asked, and the binary mints them): the caller
 * then runs no TypeScript pass on it.
 */
export function kernelMintedCppMacroMethods(result: ExtractionResult): boolean {
  return mintedByKernel.has(result);
}

/** Warned-once registry so a broken language logs a single line, not one per file. */
const warned = new Set<string>();

/**
 * One-slot defer memo. A file the kernel defers (parse errors → wasm) used to
 * pay the full pipeline again at every seam: the worker's raw try blanked +
 * native-parsed it, extractFromSource's kernel try blanked + native-parsed it
 * AGAIN, and the wasm extractor then re-applied preParse a third time. On a
 * high-deferral tree (the Linux kernel defers ~79% of files) that waste
 * dominated the arm's parse phase. The slot remembers the LAST deferred
 * (file, source, language) so (a) a repeat kernel attempt for the same file
 * short-circuits to null (kernelDeferred), and (b) the wasm fallback can
 * reuse the hoisted source instead of re-running preParse
 * (takeDeferredPreParse). `pre` is undefined when the kernel applied the
 * hook itself: the route never had the hook's output, and the fallback
 * applies the hook, as TreeSitterExtractor does for any file. Source is
 * matched by string identity — the worker passes the same string through
 * every seam.
 */
let deferSlot: { filePath: string; source: string; language: Language; kind: string | undefined; pre: string | undefined } | null = null;

/**
 * One-slot timeout memo, beside deferSlot: the LAST file whose native parse
 * ran past its budget (`timeout:`, #3274). Its decoded-path retry answers
 * from here instead of parsing again, and no file that times out takes the
 * wasm path, which runs the same tree-sitter and would only spend the budget
 * a second time.
 */
let timeoutSlot: { filePath: string; source: string; language: Language; kind: string | undefined; budgetMs: number } | null = null;

/** The budget a just-timed-out file ran past, if it matches. */
function takeTimedOut(filePath: string, source: string, language: Language, kind = documentKindOf(filePath, language)): number | null {
  return timeoutSlot && timeoutSlot.filePath === filePath && timeoutSlot.source === source &&
    timeoutSlot.language === language && timeoutSlot.kind === kind ? timeoutSlot.budgetMs : null;
}

/**
 * Whether the kernel just deferred this file (the defer memo matches), so it
 * is not asked again. `kind` is the document kind the call was made for (by
 * default the language's, as the kernel reads it): a `.cfs` document and its
 * part never match.
 */
export function kernelDeferred(
  filePath: string,
  source: string,
  language: Language,
  kind: string | undefined = documentKindOf(filePath, language)
): boolean {
  return (
    deferSlot !== null &&
    deferSlot.filePath === filePath &&
    deferSlot.source === source &&
    deferSlot.language === language &&
    deferSlot.kind === kind
  );
}

/**
 * The hoisted preParse output for a just-deferred file, if it matches and the
 * route hoisted it; null otherwise, and for a file whose hook the kernel
 * applied itself (the fallback then applies the hook on the source, as
 * TreeSitterExtractor does for any file). `kind` as kernelDeferred's.
 */
export function takeDeferredPreParse(
  filePath: string,
  source: string,
  language: Language,
  kind: string | undefined = documentKindOf(filePath, language)
): string | null {
  return kernelDeferred(filePath, source, language, kind) ? deferSlot!.pre ?? null : null;
}

/** The raw table buffers + the cheap facts the orchestrator needs pre-decode. */
export interface KernelRawResult {
  buffers: NonNullable<ExtractionResult['kernelBuffers']>;
  counts: { nodes: number; edges: number; refs: number };
  errors: ExtractionResult['errors'];
  /**
   * The buffers hold the file's CommonJS references (the binary writes them,
   * `contractInfo().commonJsRequires`): the caller's transport carries none.
   * False: the caller reads them beside the tables (commonJsRequireRefs).
   */
  requiresWritten: boolean;
}

/**
 * Extract via the kernel WITHOUT decoding — the bulk-index fast path. The
 * tables ride to the store boundary as buffers (decoded on the store worker),
 * so the main thread never materializes per-node objects. Returns null under
 * exactly the conditions tryKernelExtract does, PLUS when the language has a
 * registered post() pass (post passes operate on decoded results, so those
 * languages keep the decoded path), and for a hoisted file whose re-exports
 * keep their statements as written (keepsReExportsAsWritten), which the
 * decoded path restores (a file whose hook the kernel applies is read as
 * written in the kernel, and takes this path). A document (a Svelte component, a Delphi form) takes it as a
 * language does: the store worker decodes its rows with the file's language,
 * as tryKernelExtract does, and nothing is read beside its tables.
 * A C++ file asks the kernel for the methods its own macros define, which a
 * binary that mints them (`contractInfo().cppMacroMethods`) writes after its
 * walker's rows; the parse worker takes this path for a C++ file that may
 * define one only with such a binary.
 */
export function tryKernelExtractRaw(
  filePath: string,
  source: string,
  language: Language,
  // A document kind the caller names, as tryKernelExtract's (an
  // Objective-C++ file's `objcpp`, from the parse worker).
  documentKind?: string
): KernelRawResult | null {
  if (documentKind !== undefined ? !namedDocumentRoutes(documentKind) || POST_PASSES[language] : !kernelRoutes(language) || POST_PASSES[language] || unreadDocument(filePath, language)) return null;
  const kind = documentKind ?? documentKindOf(filePath, language);
  if (!source.isWellFormed()) return null; // a lone surrogate half: the reference's (see tryKernelExtract)
  const kernel = getKernel();
  if (!kernel) return null;
  if (kernelDeferred(filePath, source, language, kind)) return null; // already deferred
  if (takeTimedOut(filePath, source, language, kind) !== null) return null; // already timed out
  // Undefined: the kernel applies the language's hook itself (hoistedSource).
  const pre = hoistedSource(filePath, source, language, documentKind);
  if (pre !== undefined && pre !== source && !pre.isWellFormed()) return null;
  // Its signatures come from the source as written, which needs the decoded path.
  if (pre !== undefined && keepsReExportsAsWritten(source, pre, language)) return null;
  // For the text as written when the kernel applies the hook, which moves it
  // to the text the hook wrote where that is longer (ranPast).
  const budgetMs = indexParseBudgetMs((pre ?? source).length);
  // A whole file (this result stands for extractFromSource's): its
  // macro-defined methods are asked for (the parse worker keeps a C++ file
  // on this path only when the binary mints them).
  const mint = macroMethodsMintedByKernel(language === 'cpp', pre, language);
  try {
    const buffers = kernelExtract(kernel, filePath, source, pre, language, budgetMs, documentKind, mint);
    const meta = buffers.meta;
    if (meta.readUInt8(LAYOUT_META.version) !== LAYOUT_ABI) {
      throw new Error(`kernel buffer ABI ${meta.readUInt8(0)} != expected ${LAYOUT_ABI}`);
    }
    if (pre !== undefined && storesStandIn(source, pre, language, buffers.arena)) {
      deferSlot = { filePath, source, language, kind, pre };
      return null;
    }
    const counts = {
      nodes: meta.readUInt32LE(LAYOUT_META.nodeCount),
      edges: meta.readUInt32LE(LAYOUT_META.edgeCount),
      refs: meta.readUInt32LE(LAYOUT_META.refCount),
    };
    let errors: ExtractionResult['errors'] = [];
    const errorsOff = meta.readUInt32LE(LAYOUT_META.errorsOff);
    if (errorsOff !== LAYOUT_NONE) {
      const errorsLen = meta.readUInt32LE(LAYOUT_META.errorsLen);
      errors = JSON.parse(
        buffers.arena.toString('utf8', errorsOff, errorsOff + errorsLen)
      ) as ExtractionResult['errors'];
    }
    return { buffers, counts, errors, requiresWritten: requiresWrittenByKernel(pre, language) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('defer:')) {
      deferSlot = { filePath, source, language, kind, pre };
      return null;
    }
    // The decoded path (extractFromSource) records the timeout from the slot.
    if (message.startsWith('timeout:')) {
      timeoutSlot = { filePath, source, language, kind, budgetMs: ranPast(message, pre, budgetMs) };
      return null;
    }
    if (!warned.has(language)) {
      warned.add(language);
      process.stderr.write(
        `[codegraph-kernel] ${language} extraction failed (${message}) — falling back to the wasm path\n`
      );
    }
    return null;
  }
}

/**
 * Decode a buffer-carrying result (see ExtractionResult.kernelBuffers) into a
 * plain, fully-materialized ExtractionResult — the fallback for store paths
 * that need objects (main-thread store, tests).
 */
export function materializeKernelResult(
  result: ExtractionResult,
  filePath: string,
  language: Language
): ExtractionResult {
  if (!result.kernelBuffers) return result;
  const b = result.kernelBuffers;
  const asBuf = (u: Uint8Array) => Buffer.from(u.buffer, u.byteOffset, u.byteLength);
  const decoded = decodeExtractBuffers(
    { meta: asBuf(b.meta), nodes: asBuf(b.nodes), edges: asBuf(b.edges), refs: asBuf(b.refs), arena: asBuf(b.arena) },
    filePath,
    language
  );
  decoded.durationMs = result.durationMs;
  // References read beside the tables (a CommonJS `require`) ride on the
  // transport; none where the kernel wrote them into the buffers.
  if (result.unresolvedReferences.length > 0) pushAll(decoded.unresolvedReferences, result.unresolvedReferences);
  return decoded;
}

/**
 * Extract via the native kernel. Returns null when the kernel doesn't apply
 * (not routed / not available / kill switch) — the caller falls back to the
 * wasm TreeSitterExtractor. A kernel ERROR on a routed file also returns
 * null: per-file fallback keeps indexing correct while a kernel bug costs
 * only that file's speedup.
 *
 * A text that is not well-formed UTF-16 (half a surrogate pair, only from a
 * string made in memory) is never handed over, as the source or as preParsed:
 * N-API gives Rust UTF-8, where that half is U+FFFD; the reference reads it as is.
 * A hook the kernel applies itself is checked the same way there (a `defer:`),
 * though none it applies can write such a text.
 */
export function tryKernelExtract(
  filePath: string,
  source: string,
  language: Language,
  // A document kind the caller names (the CFML branch of extractFromSource,
  // whose `.cfs` document has its own part's language: see the header). Read
  // as that kind when it routes; without one, the language decides.
  documentKind?: string,
  // Ask for the methods the file's own macros define (extractFromSource, for
  // a whole C++ file); kernelMintedCppMacroMethods says whether they came.
  mintCppMacroMethods = false
): ExtractionResult | null {
  if (documentKind !== undefined ? !namedDocumentRoutes(documentKind) : !kernelRoutes(language) || unreadDocument(filePath, language)) return null;
  const kind = documentKind ?? documentKindOf(filePath, language);
  if (!source.isWellFormed()) return null;
  const kernel = getKernel();
  if (!kernel) return null;
  if (kernelDeferred(filePath, source, language, kind)) return null; // already deferred
  const timedOut = takeTimedOut(filePath, source, language, kind);
  if (timedOut !== null) return parseTimeoutResult(filePath, timedOut);
  const t0 = Date.now();
  // Undefined: the kernel applies the language's hook itself (hoistedSource);
  // its output is then checked well-formed in the kernel, which defers a text
  // it cannot hold.
  const pre = hoistedSource(filePath, source, language, documentKind);
  if (pre !== undefined && pre !== source && !pre.isWellFormed()) return null;
  // For the text as written when the kernel applies the hook, which moves it
  // to the text the hook wrote where that is longer (ranPast).
  const budgetMs = indexParseBudgetMs((pre ?? source).length);
  const mint = macroMethodsMintedByKernel(mintCppMacroMethods, pre, language);
  try {
    const buffers = kernelExtract(kernel, filePath, source, pre, language, budgetMs, documentKind, mint);
    if (pre !== undefined && storesStandIn(source, pre, language, buffers.arena)) {
      deferSlot = { filePath, source, language, kind, pre };
      return null;
    }
    const result = decodeExtractBuffers(buffers, filePath, language);
    if (pre !== undefined && keepsReExportsAsWritten(source, pre, language)) restoreReExportSignatures(result, source);
    POST_PASSES[language]?.(result, source);
    // Read beside the tables, as TreeSitterExtractor does (a CommonJS
    // `require`), unless the kernel wrote them after its walker's rows.
    if (!requiresWrittenByKernel(pre, language)) pushAll(result.unresolvedReferences, commonJsRequireRefs(filePath, source, language));
    if (mint) mintedByKernel.add(result);
    result.durationMs = Date.now() - t0;
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // `defer:` is the kernel's expected-routing signal (files with parse
    // errors take the wasm path — its error RECOVERY is the canonical one;
    // recovery differs between UTF-8 and UTF-16 parsing). Silent by design.
    if (message.includes('defer:')) {
      deferSlot = { filePath, source, language, kind, pre };
      return null;
    }
    // A parse that ran past its budget is the file's result: the wasm path
    // runs the same tree-sitter and would spend the budget again.
    if (message.startsWith('timeout:')) {
      const ran = ranPast(message, pre, budgetMs);
      timeoutSlot = { filePath, source, language, kind, budgetMs: ran };
      return parseTimeoutResult(filePath, ran);
    }
    if (!warned.has(language)) {
      warned.add(language);
      process.stderr.write(
        `[codegraph-kernel] ${language} extraction failed (${message}) — falling back to the wasm path\n`
      );
    }
    return null;
  }
}
