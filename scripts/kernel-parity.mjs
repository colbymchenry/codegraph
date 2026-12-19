#!/usr/bin/env node
/**
 * Kernel↔wasm extraction parity harness (R2/R3 of the kernel migration).
 *
 * Runs BOTH extraction paths over the given files/directories and diffs the
 * per-file ExtractionResults as sets (nodes/edges/refs, canonicalized), so a
 * behavioral gap in the native kernel shows up as a categorized diff instead
 * of a graph-dump surprise later. This is the fast inner loop; the §5 gate's
 * full-repo dump-diff still runs before any default-on.
 *
 * Usage:
 *   node scripts/kernel-parity.mjs <file-or-dir>... [--lang typescript,tsx]
 *        [--max-samples N] [--list-files] [--max-deferral 0.1]
 *
 * --max-deferral: the broken-kernel backstop (default 0.1). A language on
 * policy `Defer` defers every file whose tree has an error, and a language on
 * `Ascii` (C++) every such file with a character outside ASCII: where those
 * are many, pass a higher bar. Macro-heavy C++ parses with errors at 10–40%
 * file rates even after the preParse blanking family (protobuf 26%, fmt 42% —
 * measured 2026-07-17), but only its files outside ASCII still defer (8% of
 * the files with errors on eight repositories, 2026-12-02), so the default
 * holds for most real C and C++ code; a repository with many sources outside
 * ASCII (fmt: 8 of its 76 files) still needs a higher bar, and a damage or
 * scramble sweep, which puts such characters into its texts, needs
 * `--max-deferral 1` for C++.
 * A broken walker still trips the bar (it defers ~everything).
 *
 * --damage K --seed S: besides each file as written, compare K damaged copies
 * of it, each with one random edit (drop a character, drop a span, insert a
 * stray bracket / quote / operator, insert a character outside ASCII, drop a
 * line, repeat a span elsewhere), drawn from a generator seeded by S and the
 * file's path: the same seed and files give the same texts. Nearly every
 * damaged text has a parse error, which puts the kernel's reading of trees
 * with errors under the same compare as the files themselves. The deferral
 * guard counts the damaged copies too: a language whose walker defers trees
 * with errors needs `--max-deferral 1` for a damage sweep. A damaged text can
 * make a parse or a walk run away, so a damage sweep runs each language of
 * `--lang` (or the whole sweep, without one) in a child process under an
 * outer timeout (`--timeout-s`, default 3600); a child past it fails the
 * sweep and names the text it was on.
 *
 * --scramble K (with --seed): besides each file as written, K texts of 5 to
 * 60 tokens drawn at random from the file's own tokens (runs of word
 * characters, runs of spaces, a line break with its indentation, each
 * punctuation character, runs of quotes), with characters outside ASCII put
 * in at a rate that varies from text to text. Damaged copies of real files
 * keep most of a file's shape and miss whole classes of trees with errors
 * (an initializer that is a zero-width MISSING node was reached by random
 * token texts and by no damaged copy); scrambled texts reach them, and need
 * no list of a language's tokens. Same compare, same child processes.
 * Both generators are seeded by --seed and the file's path relative to the
 * argument it was found under, `/`-separated, so a corpus gives the same
 * texts wherever it sits and on any platform.
 *
 * Documents (docs/design/kernel-documents.md): a template file (`.svelte`, `.vue`, `.astro`, `.cshtml`, `.razor`)
 * is read whole by the kernel, its scripts as parts. Its kernel arm is
 * extractFromSource with the route on, its reference arm the same with
 * CODEGRAPH_KERNEL=0 (the format's TypeScript extractor, whose parts the wasm
 * walker reads). A document the kernel deferred is counted by reason (its
 * `defer:<class>`) and not compared: both arms would be the reference. Each
 * format's line reports the documents read and deferred, and the parts
 * (`<script>` blocks, by language; a Razor view's C# blocks too) of the documents read; `--lang svelte`
 * names a format like a language, and the deferral guard counts documents.
 * A Delphi form (`.dfm`, `.fmx`) is a document of kind `dfm` in a `pascal`
 * file: `--lang pascal` sweeps the forms beside the Pascal sources, and the
 * forms' line is `documents dfm` (they have no parts).
 * Damaged and scrambled documents draw from the format's own tokens as well
 * (`<script`, `{#`, `<!--`, quotes, backticks, a lone `<`, ...), so script
 * tags turn up inside strings, expressions and comments and nothing closes.
 * A CFML file (`.cfc`, `.cfm`, `.cfs`) is a document of kind `cfml` the same
 * way (`--lang cfml` names it, `.cfs` files included); its own tokens are the
 * tags and the script, query and comment delimiters, its parts the cfscript
 * and cfquery texts the reference reads in a document the kernel read
 * (counted by a third extraction with the parts alone routed).
 * Liquid's documents are its `.liquid` templates and a Shopify theme's JSON
 * templates and section groups (`templates/` or `sections/` `*.json`, when
 * isShopifyLiquidJson finds the theme under the argument); they have no parts.
 *
 * --hooks: the pre-parse hooks instead of the extraction
 * (docs/design/kernel-preparse.md). For each file of a language whose hook the
 * loaded kernel applies itself (`contractInfo().preParse`), as written and as
 * each damaged and scrambled text, it compares the kernel's hook output
 * (`debugPreParse`) with the TypeScript hook's on the same text and path, unit
 * for unit: a difference prints the first unit that differs with its context
 * and fails the sweep, and so does a text the hook changes that the kernel's
 * cheap test passes over. It reports the files, the files the hook changes (and
 * which of a composed hook's rewrites changed them), the differences, and the
 * hook's deferrals by reason. Then, on the same texts, the kernel given the
 * hook's output (`extractFile`, the hoist) against the kernel applying the
 * hook itself (`extractFileAsWritten`): the five buffers byte for byte (the
 * meta's wall-clock duration aside), or the same error. A file whose
 * re-exports are read as written (TypeScript's `export type *`) is compared
 * decoded instead, the hoisted result with the route's restore of their
 * signatures (by line and column) against the applied one, and a difference
 * there is reported as the restore's, not failed: the kernel's is the
 * reference's reading (the extraction sweep compares it).
 * For C, `rewritesOf` names each function of `preParseCSource` that changed
 * the text it was given, and `--hook-steps` compares each of them alone:
 * the kernel's function (`debugPreParseStep`) against the reference's (a copy
 * of `dist/extraction/languages/c-cpp.js` that exports its module-local
 * functions too), on the text the composition gives it and on the text
 * itself, reported per function (texts, texts it changes, differences); and
 * the hook on bytes (a text all ASCII) against the hook on UTF-16 units.
 * JavaScript and JSX read every text as written (`readAsWritten`): where the
 * hoisted call stored a stand-in, whole (the files the route handed to the
 * wasm extractor before the kernel applied the hook) or cut by a length
 * limit, the two calls differ, and the applied result is compared decoded
 * with the reference's extraction instead; a difference there fails.
 * An Objective-C++ file (`.mm`), which a binary that lists the document kind
 * `objcpp` reads whole: as written, damaged and scrambled, its split
 * (`splitObjcpp`, every field) and the Objective-C grammar's text
 * (`withoutObjcppItems`) are compared with the reference's in both modes, and
 * in the extraction mode the texts of every read the kernel's document makes,
 * in order, with the reads `extractObjcpp` makes, before the result is; the
 * documents read and deferred by class are counted (`objcpp` line).
 * For Objective-C, `rewritesOf` names each of its three rewrites that changed
 * the text it was given (`rewriteRctExternShims`, then C's
 * `rewriteFoundationEnumMacros` and `blankLoneMacroLines` with Objective-C's
 * rules), and `--hook-steps` compares each alone, on the text the composition
 * gives it, and the hook on bytes against the hook on units.
 * The CommonJS references of a whole file (`commonJsRequireRefs`), for a
 * language the kernel writes them for (`contractInfo().commonJsRequires`):
 * the kernel's scan alone (`debugPreParseStep('common_js_require_refs')`)
 * against the reference's on the text the reference reads them from (the
 * hook's for TypeScript and TSX, the text as written for JavaScript and JSX),
 * full objects in order, and its first test; a difference fails. The applied
 * call's buffers end with those references and the hoisted call's do not, so
 * the hoisted buffers are compared with the reference's references appended
 * as the kernel appends them (`withRequireRows`).
 * The methods a C++ file's own macros define (`appendCppMacroMethods`), for a
 * binary that mints them itself (`contractInfo().cppMacroMethods`): the pass
 * alone (`debugPreParseStep('cpp_macro_methods')`) against the reference's
 * `cppMacroMethods` (a copy of `dist/extraction/languages/cpp-macro-methods.js`
 * that exports it), on the nodes of the hoisted call's result, full objects
 * in order, and its first test on the bytes and on the units; and the applied
 * call asked for them against the hoisted call's buffers with the reference's
 * methods appended as the kernel appends them (`withMacroMethodRows`).
 *
 * Every sweep also reports: files compared whose tree (the reference's) has an
 * error, files deferred by reason (the kernel's text after `defer:`), parse
 * timeouts on either arm, and kernel failures — an error that is neither
 * `defer:` nor `timeout:`, which the engine logs once and hands to the wasm
 * extractor. A kernel failure is a finding: it fails the sweep.
 *
 * Requires: npm run build (dist/) and a staged kernel (npm run build:kernel).
 * Exit code: 0 = parity, 1 = diffs found, 2 = setup error.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = (p) => path.join(ROOT, 'dist', p);

const args = process.argv.slice(2);
const paths = [];
let langFilter = null;
let maxSamples = 5;
let listFiles = false;
let maxDeferral = 0.1;
let damage = 0;
let seed = 1;
let timeoutS = 3600;
let scramble = 0;
let child = false;
let hooks = false;
let hookSteps = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--lang') langFilter = new Set(args[++i].split(','));
  else if (args[i] === '--max-samples') maxSamples = Number(args[++i]);
  else if (args[i] === '--list-files') listFiles = true;
  else if (args[i] === '--max-deferral') maxDeferral = Number(args[++i]);
  else if (args[i] === '--damage') damage = Number(args[++i]);
  else if (args[i] === '--seed') seed = Number(args[++i]);
  else if (args[i] === '--timeout-s') timeoutS = Number(args[++i]);
  else if (args[i] === '--scramble') scramble = Number(args[++i]);
  else if (args[i] === '--child') child = true;
  else if (args[i] === '--hooks') hooks = true;
  else if (args[i] === '--hook-steps') hookSteps = true;
  else paths.push(args[i]);
}
if (paths.length === 0) {
  console.error('usage: kernel-parity.mjs <file-or-dir>... [--lang ts,tsx] [--max-samples N] [--damage K --seed S]');
  process.exit(2);
}
if (!Number.isInteger(damage) || damage < 0 || !Number.isInteger(scramble) || scramble < 0 || !Number.isFinite(seed) || !(timeoutS > 0)) {
  console.error('--damage and --scramble take a whole number of copies, --seed a number, --timeout-s a positive number of seconds');
  process.exit(2);
}

// A damage sweep: this process only runs its children, one per language of
// --lang (or one for the whole sweep), each under the outer timeout. A child
// writes the label of the text it is on to a progress file, which names the
// text of a child that ran away.
if ((damage > 0 || scramble > 0) && !child) {
  const groups = langFilter ? [...langFilter] : [null];
  const progressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-parity-'));
  let worst = 0;
  for (const lang of groups) {
    const childArgs = [fileURLToPath(import.meta.url)];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--lang') i++;
      else childArgs.push(args[i]);
    }
    if (lang !== null) childArgs.push('--lang', lang);
    childArgs.push('--child');
    const progress = path.join(progressDir, `${lang ?? 'all'}.txt`);
    const r = spawnSync(process.execPath, childArgs, {
      stdio: 'inherit',
      timeout: timeoutS * 1000,
      killSignal: 'SIGKILL',
      env: { ...process.env, CODEGRAPH_PARITY_PROGRESS: progress },
    });
    if (r.error || r.signal) {
      let at = '(unknown)';
      try {
        at = fs.readFileSync(progress, 'utf8');
      } catch {}
      console.error(`TIMEOUT: the ${lang ?? 'whole'} sweep passed ${timeoutS}s (${r.error?.message ?? r.signal}); it was on ${at}`);
      worst = Math.max(worst, 1);
    } else {
      worst = Math.max(worst, r.status ?? 1);
    }
  }
  fs.rmSync(progressDir, { recursive: true, force: true });
  process.exit(worst);
}
const progressFile = process.env.CODEGRAPH_PARITY_PROGRESS;

/** A text with one random edit (see --damage), from `rand`. Whole characters only. */
const STRAY = ['(', ')', '{', '}', '[', ']', '<', '>', ':', ';', ',', '.', '=', '+', '-', '*', '/', '%', '&', '|', '!', '?', '@', '#', '\\', '"', "'", '`', '"""', "'''", '\n', '\t', ' '];
// é ß Ж 漢 😀 𝔘, NO-BREAK SPACE, LINE SEPARATOR, BOM, COMBINING ACUTE, IDEOGRAPHIC SPACE, ü, NEXT LINE.
const WIDE = ['\u00e9', '\u00df', '\u0416', '\u6f22', '\u{1f600}', '\u{1d518}', '\u00a0', '\u2028', '\ufeff', '\u0301', '\u3000', '\u00fc', '\u0085'];
/**
 * A document's own delimiters, by format, put in by a damaged copy as a
 * stray and mixed into a scrambled text's tokens: script and style tags,
 * template blocks, comments, quotes, a template literal's hole, a lone `<`.
 * Razor's: directives, code blocks, comments, text and control blocks,
 * expressions, scripts, components, quotes, C# comments and conditionals.
 */
const DOC_STRAY = new Map([
  ['svelte', ['<script', '<script>', '</script>', '<script lang="ts">', '<script context="module">', '<style', '</style>', '{', '}', '{#', '{/', '{:', '{@html', '"', "'", '`', '<!--', '-->', '${', '<', '/>', '<Comp ', '{fn(', '$state(']],
  ['vue', ['<script', '<script setup>', '<script setup lang="ts">', '<script lang="tsx">', '</script>', '<template>', '</template>', '<template #x="{ a }">', '{{', '}}', 'v-for="(a, i) in f(b)"', 'v-if="', ':x="', '@click="', 'v-pre', 'v-slot:x="s"', 'export default {', 'methods: {', 'computed: {', 'watch: {', 'defineComponent({', 'this.', '=>', '?.(', '`', '${', '<!--', '-->', '<my-comp', '<KeepAlive>']],
  // Astro's own delimiters: the frontmatter fence, JSX comments, the inline script, the built-ins, the directives, an open map callback.
  ['astro', ['---', '---\n', '{', '}', '{/*', '*/}', '<script', '</script>', '<script is:inline>', '<style', '<Fragment>', '<Code ', '`', '${', '<!--', '-->', 'set:html={', 'class:list={', '=>', '.map((x) => (']],
  // CFML's: its tags with their closes (a script close upper case and spaced
  // too), CFML and HTML comments, hashes, quotes, the script that decides the
  // mode, `queryExecute("`, a byte order mark.
  ['cfml', [
    '<cfcomponent>', '<cfcomponent name="A" extends="B" implements="C,D">', '</cfcomponent>',
    '<cffunction name="f" access="private" returntype="any">', '<cffunction name="">', '</cffunction>',
    '<cfscript>', '</cfscript>', '</CFSCRIPT >', '<cfquery name="q" datasource="#dsn()#">', '</cfquery>',
    '<cfset x = f()>', '<cfset var y = "a#b()#c">', '<cfif a() AND NOT b>', '<cfelseif c()>', '<cfelse>', '</cfif>',
    '<cfreturn g()>', '<cfloop condition="h() and #k()#">', '</cfloop>', '<cfinclude template="x.cfm">',
    '<cfinclude template="#d#/x.cfm" />', '<cfinterface extends="I,J">', '</cfinterface>', '<cfoutput>', '</cfoutput>',
    '<cfsilent>', '</cfsilent>', '#m()#', '##', '#', '<!---', '--->', '<!--', '-->', '"', "'", 'component {',
    'interface {', 'function f() {', 'var v = w();', '}', '//', '/*', '*/', 'queryExecute("', '\ufeff',
  ]],
  // MyBatis and iBatis mapper XML: every `.xml` file, a document of kind `mybatis`.
  ['mybatis', ['<mapper namespace="a.B">', '<mapper>', '</mapper>', "<sqlMap namespace='A'>", '<sqlMap>', '</sqlMap>', '<select id="x"', "<insert id='y'", '<sql id="f">', '</select>', '</sql >', '<include refid="a.f"/>', '<statement id="A.s">', '<procedure', '<!--', '-->', '<![CDATA[', ']]>', 'resultType="T"', 'databaseId="d"', '>', '"', "'"]],
  // Liquid's (a template's tags, and a Shopify theme JSON file's comments,
  // trailing commas, schema names and section types).
  ['liquid', ['{%', '%}', '{%-', '-%}', '{% liquid', '{% comment %}', '{% endcomment %}', '{% raw %}', '{% endraw %}', '{% schema %}', '{% endschema %}', "{% render 'a' %}", '{% include "b" %}', "{% section 'c' %}", "{% sections 'd' %}", '{% assign x = ', '{% capture y %}', "{% capture 'z'-%}", '{{', '}}', '{"name": "n"}', '{"name": {"en": "n"}}', '/*', '*/', '//', '"sections": {', '"type": "t"', ',}', '"']],
  // A Delphi form's own delimiters: component and block lines, event bindings, multi-line property starts and ends, CR, tabs.
  ['dfm', ['object ', 'inherited ', 'inline ', 'end', '\nend\n', ': T', 'OnClick = ', '= (', '= <', ')', '>', 'item', '\r', '\t', '  ', "Caption = 'x'", 'Strings = (', '0123456789ABCDEF0123456789ABCDEF']],
  // Godot text resources: section headers and their attributes, scripts, strings, paths.
  ['godot_resource', ['[gd_scene load_steps=2 format=3]', '[ext_resource type="Script" path="res://a.gd" id="1_a"]', '[sub_resource type="X" id="2"]', '[node name="N" type="Node" parent="."]', '[node name="M" parent="N" instance=ExtResource("1_a")]', '[connection signal="s" from="." to="N" method="m"]', '[resource]', '[gd_resource type="Resource" script_class="C"]', 'script = ExtResource("1_a")', 'ExtResource( 1 )', '"res://b.tscn"', "'res://c.png'", '"', '\\"', '[', ']', ';', '\n', '\r']],
  ['razor', ['@model ', '@inherits ', '@inject ', '@typeof(', '@code {', '@functions {', '@{', '}', '@*', '*@', '@:', '<text>', '</text>', '@if (', '@foreach (var x in y) {', 'else', '@(', '@Model.', '@await ', '@@', '<script>', '<script type="text/template">', '</script>', '<Grid TItem="A.B">', '<Router>', '"', "'", '@"', '//', '/*', '*/', '#if X', '#endif']],
]);
/** Document extensions and the file's language; the kind is the language's, a `.cfs` file's `cfml`. */
const DOC_EXTS = new Map([['.svelte', 'svelte'], ['.vue', 'vue'], ['.astro', 'astro'], ['.cfc', 'cfml'], ['.cfm', 'cfml'], ['.cfs', 'cfscript'], ['.xml', 'xml'], ['.liquid', 'liquid'], ['.dfm', 'pascal'], ['.fmx', 'pascal'], ['.cshtml', 'razor'], ['.razor', 'razor'], ['.tscn', 'godot_resource'], ['.tres', 'godot_resource'], ['.godot', 'godot_resource']]);
/** The kernel's document kind of a document file's language: a `.cfs` file's `cfml`, an `.xml` file's `mybatis`, a `.dfm` or `.fmx` file's `dfm`, any other language itself. */
const DOC_KIND = new Map([['cfscript', 'cfml'], ['xml', 'mybatis'], ['pascal', 'dfm']]);
const docKind = (lang) => DOC_KIND.get(lang) ?? lang;
/** A Shopify theme's JSON template or section group, a Liquid document when it is in a theme (isShopifyLiquidJson). */
const THEME_JSON = /(^|[\\/])(templates|sections)[\\/].+\.json$/i;
/** `doc`: the format's delimiters (DOC_STRAY) for a document, or false. */
function damageText(text, rand, doc = false) {
  const chars = Array.from(text);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const at = Math.floor(rand() * (chars.length + 1));
  switch (Math.floor(rand() * 6)) {
    case 0: // drop a character
      chars.splice(at, 1);
      break;
    case 1: // drop a span
      chars.splice(at, 2 + Math.floor(rand() * 40));
      break;
    case 2: // a stray bracket, quote or operator (a document's own delimiters for a document)
      chars.splice(at, 0, pick(doc || STRAY));
      break;
    case 3: // a stray character outside ASCII
      chars.splice(at, 0, pick(WIDE));
      break;
    case 4: { // drop a line
      let a = Math.min(at, chars.length);
      while (a > 0 && chars[a - 1] !== '\n') a--;
      let b = Math.min(at, chars.length);
      while (b < chars.length && chars[b] !== '\n') b++;
      chars.splice(a, b - a + 1);
      break;
    }
    default: { // repeat a span elsewhere
      const span = chars.slice(at, at + 1 + Math.floor(rand() * 30));
      chars.splice(Math.floor(rand() * (chars.length + 1)), 0, ...span);
    }
  }
  return chars.join('');
}
/** The file's own tokens (see --scramble), in order of appearance. */
const TOKEN_RE = /[\p{L}\p{N}_]+|[ \t]+|\r?\n[ \t]*|["'`]+|[^\p{L}\p{N}_\s"'`]/gu;
function tokensOf(text, doc = null) {
  const tokens = text.match(TOKEN_RE) ?? [];
  // A document's delimiters too, as many times as there are tokens of its own.
  if (doc) for (let i = 0, n = Math.max(1, Math.floor(tokens.length / 8)); i < n; i++) tokens.push(doc[i % doc.length]);
  return tokens;
}
/** A text of 5 to 60 of `tokens` drawn by `rand`, characters outside ASCII put in at a rate of its own. */
function scrambleText(tokens, rand) {
  if (tokens.length === 0) return '';
  const n = 5 + Math.floor(rand() * 56);
  const rate = [0, 0, 0.02, 0.1, 0.3][Math.floor(rand() * 5)];
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push(tokens[Math.floor(rand() * tokens.length)]);
    if (rand() < rate) out.push(WIDE[Math.floor(rand() * WIDE.length)]);
  }
  return out.join('');
}
/** mulberry32, seeded by the sweep's seed and the file's path. */
function generatorFor(label) {
  let h = 2166136261 ^ (seed >>> 0);
  for (let i = 0; i < label.length; i++) h = Math.imul(h ^ label.charCodeAt(i), 16777619);
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KERNEL_LANGS = new Set(['typescript', 'tsx', 'javascript', 'jsx', 'java', 'python', 'go', 'c', 'cpp', 'rust', 'csharp', 'ruby', 'php', 'swift', 'kotlin', 'r', 'lua', 'luau', 'scala', 'dart',
  'nix',
  'vbnet',
  'terraform',
  'arkts',
  'solidity',
  'erlang',
  'objc',
  'pascal',
  'cobol',
  'cfscript',
  'cfquery',
  'gdscript',
]);
const EXTS = new Map([
  ['.ts', 'typescript'], ['.mts', 'typescript'], ['.cts', 'typescript'],
  ['.tsx', 'tsx'], ['.js', 'javascript'], ['.mjs', 'javascript'],
  ['.cjs', 'javascript'], ['.jsx', 'jsx'], ['.java', 'java'], ['.py', 'python'], ['.pyw', 'python'], ['.go', 'go'],
  // C/C++ (R7a). `.h` needs CONTENT sniffing (C vs C++) — resolved per file
  // in the run loop via detectLanguage, matching the real indexer's routing.
  ['.c', 'c'], ['.h', 'detect'],
  ['.cpp', 'cpp'], ['.cc', 'cpp'], ['.cxx', 'cpp'], ['.hpp', 'cpp'], ['.hxx', 'cpp'],
  ['.metal', 'cpp'], ['.cu', 'cpp'], ['.cuh', 'cpp'],
  ['.rs', 'rust'], // R7b
  ['.cs', 'csharp'], // R7b
  ['.rb', 'ruby'], ['.rake', 'ruby'], // R7b
  ['.php', 'php'], ['.module', 'php'], ['.install', 'php'], ['.theme', 'php'], ['.inc', 'php'], // R7b
  ['.swift', 'swift'], // R7b
  ['.kt', 'kotlin'], ['.kts', 'kotlin'], // R7b
  ['.r', 'r'], // R7b batch 4 — real-world casing is `.R`; extname lowercased below
  ['.lua', 'lua'], ['.luau', 'luau'], // R7b batch 4
  ['.scala', 'scala'], ['.sc', 'scala'], // R7b batch 4
  ['.dart', 'dart'], // R7b batch 4
  ['.nix', 'nix'], // milestone 1 (all-Rust engine)
  ['.vb', 'vbnet'],
  ['.tf', 'terraform'], ['.tfvars', 'terraform'], ['.tofu', 'terraform'], // milestone 1 — every routed extension (grammars.ts EXTENSION_MAP)
  ['.ets', 'arkts'],
  ['.sol', 'solidity'], // rust-port milestone 1
  ['.erl', 'erlang'], ['.hrl', 'erlang'], ['.escript', 'erlang'], ['.app', 'erlang'], // Rust port M1
  // `<app>.app.src` (OTP resource file) is Erlang by its full suffix, which
  // detectLanguage reads (isErlangAppFile); any other `.src` resolves to
  // `unknown` there and is skipped.
  ['.src', 'detect'],
  // Objective-C: `.h` is content-detected (above); a `.mm` takes the engine's
  // own path (extractFromSource, the Objective-C++ split) on both arms.
  ['.m', 'objc'], ['.mm', 'objc'],
  ['.pas', 'pascal'], ['.dpr', 'pascal'], ['.dpk', 'pascal'], ['.lpr', 'pascal'], // milestone 1 — .dfm/.fmx are documents (DOC_EXTS); a Pascal .inc rides the .inc detect below
  ['.cbl', 'cobol'], ['.cob', 'cobol'], ['.cobol', 'cobol'], ['.cpy', 'cobol'], // Rust port M1 (`.CBL`/`.CPY` too: extname lowercased below)
  // CFML (`.cfc`, `.cfm`, `.cfs`) is a document: DOC_EXTS.
  ['.gd', 'gdscript'], // `.tscn` / `.tres` / `.godot` are documents: DOC_EXTS
]);
/** The languages of a CFML file, and the parts the kernel reads in one. */
const CFML_FAMILY = new Set(['cfml', 'cfscript', 'cfquery']);

/** Collect candidate files. */
function collect(p, out, root) {
  let st;
  try {
    st = fs.statSync(p); // dangling symlinks (Linux-tree dtc fixtures) throw
  } catch {
    return;
  }
  if (st.isDirectory()) {
    const base = path.basename(p);
    if (base === 'node_modules' || base === '.git' || base === 'dist' || base === '.codegraph') return;
    for (const e of fs.readdirSync(p)) collect(path.join(p, e), out, root ?? p);
  } else if (DOC_EXTS.has(path.extname(p).toLowerCase())) {
    const lang = DOC_EXTS.get(path.extname(p).toLowerCase());
    if (!langFilter || langFilter.has(lang) || (CFML_FAMILY.has(lang) && [...CFML_FAMILY].some((l) => langFilter.has(l)))) {
      out.push({ file: p, lang, root: root ?? path.dirname(p) });
    }
  } else if (THEME_JSON.test(p) && (!langFilter || langFilter.has('liquid'))) {
    // Liquid only inside a Shopify theme, decided in the run loop as the
    // indexer decides it (isShopifyLiquidJson, from the argument's root).
    out.push({ file: p, lang: 'liquid-json', root: root ?? path.dirname(p) });
  } else if (EXTS.has(path.extname(p).toLowerCase())) {
    // Lowercased to match the real indexer's routing (detectLanguage
    // lowercases the extension — `.R` is the dominant real-world casing).
    const lang = EXTS.get(path.extname(p).toLowerCase());
    // 'detect' (.h) resolves per file in the run loop; under --lang it rides
    // along whenever either C-family language is requested.
    // A Flow-typed `.js` routes as tsx (detectLanguage reads its pragma), so
    // it rides along when tsx is requested and is re-detected per file below.
    const passes =
      !langFilter ||
      (lang === 'detect' ? langFilter.has('c') || langFilter.has('cpp') || langFilter.has('erlang') || langFilter.has('objc') : langFilter.has(lang)) ||
      ((lang === 'javascript' || lang === 'jsx') && langFilter.has('tsx')) ||
      (path.extname(p).toLowerCase() === '.inc' && langFilter.has('pascal')) ||
      (CFML_FAMILY.has(lang) && [...CFML_FAMILY].some((l) => langFilter.has(l)));
    if (passes) out.push({ file: p, lang, root: root ?? path.dirname(p) });
  }
}

const files = [];
for (const p of paths) collect(path.resolve(p), files);
if (files.length === 0) {
  console.error('no matching files');
  process.exit(2);
}

// --- load the built engine ---------------------------------------------------
// As file:// URLs: import() rejects a bare `C:\...` path on Windows
// (ERR_UNSUPPORTED_ESM_URL_SCHEME).
const { extractFromSource } = await import(pathToFileURL(dist('extraction/tree-sitter.js')).href);
const { TreeSitterExtractor } = await import(pathToFileURL(dist('extraction/tree-sitter.js')).href);
const { initGrammars, loadGrammarsForLanguages, detectLanguage, getParser, isShopifyLiquidJson } = await import(pathToFileURL(dist('extraction/grammars.js')).href);
const kernel = await import(pathToFileURL(dist('extraction/kernel/index.js')).href);
const { EXTRACTORS } = await import(pathToFileURL(dist('extraction/languages/index.js')).href);
const { appendCppMacroMethods } = await import(pathToFileURL(dist('extraction/languages/cpp-macro-methods.js')).href);
const { sfcMarkupElements, isJavaScriptBlock, sfcScriptLanguage, SFC_SCRIPT_ELEMENT } = await import(pathToFileURL(dist('extraction/sfc-script.js')).href);
const { RazorExtractor } = await import(pathToFileURL(dist('extraction/razor-extractor.js')).href);
const tsHooks = await import(pathToFileURL(dist('extraction/languages/typescript.js')).href);
const { blankCsharpPreprocessorDirectives } = await import(pathToFileURL(dist('extraction/languages/csharp.js')).href);
const ktHooks = await import(pathToFileURL(dist('extraction/languages/kotlin.js')).href);
const { renameReservedJsxNames } = await import(pathToFileURL(dist('extraction/languages/jsx-reserved-names.js')).href);
const { commonJsRequireRefs } = await import(pathToFileURL(dist('extraction/commonjs-requires.js')).href);
const { rewriteRctExternShims } = await import(pathToFileURL(dist('extraction/languages/objc-rn-extern.js')).href);
const { blankRazorComments } = await import(pathToFileURL(dist('extraction/razor-script.js')).href);

await initGrammars();
// `cfml`: the tag-based CFML grammar the CFML extractor walks itself (not a
// kernel language), so a tag-based file's parts reach the kernel at all.
await loadGrammarsForLanguages([...KERNEL_LANGS, 'cfml', ...DOC_EXTS.values()]);

/**
 * The parts of a document as the reference reads them, by language: a Svelte
 * document's JavaScript `<script>` elements; a Vue document's `<script>`
 * blocks with a body (SFC_SCRIPT_ELEMENT, no JavaScript test), tsx apart.
 * A CFML document's: the cfscript and cfquery texts its extractor hands a
 * grammar, counted by reading it once more with the parts alone routed (the
 * counters of the kernel's entry point, cfmlCalls).
 * A Razor view's: its `@code` / `@functions` / `@{` blocks that are not blank
 * (C#) and its JavaScript `<script>` blocks, found in its text with the
 * `@* *@` comments blanked.
 */
function documentParts(lang, source, rel) {
  if (docKind(lang) === 'cfml') {
    const before = { cfscript: cfmlCalls.cfscript.calls, cfquery: cfmlCalls.cfquery.calls };
    process.env.CODEGRAPH_KERNEL_LANGS = 'cfscript,cfquery';
    try {
      extractFromSource(rel, source, lang);
    } finally {
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    }
    return { cfscript: cfmlCalls.cfscript.calls - before.cfscript, cfquery: cfmlCalls.cfquery.calls - before.cfquery };
  }
  if (docKind(lang) === 'mybatis') return {};
  if (docKind(lang) === 'liquid') return {};
  if (docKind(lang) === 'dfm') return {};
  if (docKind(lang) === 'godot_resource') return {};
  if (lang === 'razor') {
    const parts = { csharp: 0, javascript: 0, typescript: 0 };
    for (const b of new RazorExtractor('view.razor', source).extractCodeBlocks()) if (b.content.trim()) parts.csharp++;
    const blanked = blankRazorComments(source);
    for (const m of blanked.matchAll(new RegExp(SFC_SCRIPT_ELEMENT))) {
      const attrs = m[1] ?? '';
      if (!m.groups?.content?.trim() || !isJavaScriptBlock(attrs)) continue;
      parts[sfcScriptLanguage(attrs, 'razor') === 'typescript' ? 'typescript' : 'javascript']++;
    }
    return parts;
  }
  const parts = { typescript: 0, tsx: 0, javascript: 0 };
  if (lang === 'vue') {
    for (const m of source.matchAll(new RegExp(SFC_SCRIPT_ELEMENT))) if (m.groups?.content !== undefined) parts[sfcScriptLanguage(m[1] ?? '', 'vue')]++;
    return parts;
  }
  if (lang === 'astro') return astroParts(source);
  // A Svelte document's: its JavaScript `<script>` elements, by language.
  if (lang !== 'svelte') return parts;
  for (const e of sfcMarkupElements(source, 'svelte')) {
    if (e.tag !== 'script' || e.content === undefined || !isJavaScriptBlock(e.attrs)) continue;
    parts[sfcScriptLanguage(e.attrs, 'svelte') === 'typescript' ? 'typescript' : 'javascript']++;
  }
  return parts;
}
/** An Astro component's parts, all TypeScript: its frontmatter (as the extractor finds one) and its JavaScript `<script>` elements. */
function astroParts(source) {
  const parts = { typescript: 0, tsx: 0, javascript: 0 };
  const lines = source.split('\n');
  const open = lines.findIndex((l) => l.trim() !== '');
  if (open >= 0 && lines[open].trim() === '---' && lines.some((l, i) => i > open && l.trim() === '---')) parts.typescript++;
  for (const e of sfcMarkupElements(source, 'astro')) {
    if (e.tag === 'script' && e.content !== undefined && isJavaScriptBlock(e.attrs)) parts.typescript++;
  }
  return parts;
}
/** Per document format: documents read, deferred (by class), and the parts of the ones read. */
const documentStats = new Map();
function docStats(lang) {
  let s = documentStats.get(lang);
  if (!s) documentStats.set(lang, (s = { read: 0, deferred: 0, byClass: new Map(), parts: {}, notRouted: 0 }));
  return s;
}

if (!kernel.getKernel()) {
  console.error('kernel .node not found — run: npm run build:kernel');
  process.exit(2);
}

// --- canonicalization ---------------------------------------------------------
/**
 * Node identity for cross-referencing edges/refs: the node id itself (both
 * paths compute the same deterministic ids, and id embeds kind+name+line).
 */
function canonNode(n) {
  const out = {
    id: n.id, kind: n.kind, name: n.name, qualifiedName: n.qualifiedName,
    filePath: n.filePath, language: n.language,
    startLine: n.startLine, endLine: n.endLine,
    startColumn: n.startColumn, endColumn: n.endColumn,
  };
  for (const k of ['docstring', 'signature', 'visibility', 'isExported', 'isAsync', 'isStatic', 'isAbstract', 'returnType']) {
    if (n[k] !== undefined) out[k] = n[k];
  }
  if (n.decorators !== undefined) out.decorators = n.decorators;
  if (n.typeParameters !== undefined) out.typeParameters = n.typeParameters;
  return JSON.stringify(out);
}

function canonEdge(e) {
  const out = { source: e.source, target: e.target, kind: e.kind };
  if (e.line !== undefined) out.line = e.line;
  if (e.column !== undefined) out.column = e.column;
  if (e.provenance !== undefined) out.provenance = e.provenance;
  if (e.metadata !== undefined) out.metadata = e.metadata;
  return JSON.stringify(out);
}

function canonRef(r) {
  // FULL object — a field only one path sets is a parity bug (the vitest
  // parity suite caught decode.ts pre-filling filePath/language this way).
  const out = {
    from: r.fromNodeId, name: r.referenceName, kind: r.referenceKind,
    line: r.line, column: r.column,
  };
  for (const k of ['filePath', 'language', 'candidates', 'rowId']) {
    if (r[k] !== undefined) out[k] = r[k];
  }
  return JSON.stringify(out);
}

function diffSets(aList, bList) {
  const a = new Map(); // canon -> count (multiset — duplicates matter)
  const b = new Map();
  for (const x of aList) a.set(x, (a.get(x) ?? 0) + 1);
  for (const x of bList) b.set(x, (b.get(x) ?? 0) + 1);
  const onlyA = [];
  const onlyB = [];
  for (const [k, c] of a) {
    const d = c - (b.get(k) ?? 0);
    for (let i = 0; i < d; i++) onlyA.push(k);
  }
  for (const [k, c] of b) {
    const d = c - (a.get(k) ?? 0);
    for (let i = 0; i < d; i++) onlyB.push(k);
  }
  return { onlyA, onlyB };
}

// --- run ----------------------------------------------------------------------
const buckets = new Map(); // category -> {count, samples[]}
function report(category, sample) {
  let b = buckets.get(category);
  if (!b) buckets.set(category, (b = { count: 0, samples: [] }));
  b.count++;
  if (b.samples.length < maxSamples) b.samples.push(sample);
}

let filesWithDiffs = 0;
let filesOk = 0;
let deferred = 0;
let processed = 0; // collected files minus content-detect skips
let totals = { nodes: 0, edges: 0, refs: 0 };

process.env.CODEGRAPH_KERNEL_LANGS = 'all';

// An Objective-C++ `.mm` file is read by extractFromSource, in parts when the
// Objective-C++ splitter finds C++ in it (objcpp-extractor.ts), each part
// through the kernel where its language routes. Its kernel arm is that path,
// not a whole-file kernel call; how many of its Objective-C kernel calls
// deferred is counted by wrapping the kernel's entry point.
const objcCalls = { calls: 0, deferred: 0 };
// A CFML file is read the same way (cfml-extractor.ts): its parts reach the
// kernel as cfscript and cfquery calls, counted here per language.
const cfmlCalls = { cfscript: { calls: 0, deferred: 0 }, cfquery: { calls: 0, deferred: 0 } };
// Every kernel call's error is kept as well: the reason a file deferred, a
// parse timeout, or a kernel failure (anything else), on every path.
let lastKernelError = null;
const kernelFailures = [];
let kernelTimeouts = 0;
let currentLabel = '';
/** Kernel calls by the language (or document) they were made for. */
const callsByLang = new Map();
/** The last document that deferred: its path, text and the kernel's error. */
let lastDocument = null;
/**
 * Document calls by kind, and the last one's error: a CFML document's parts
 * reach the kernel after it (when it defers) under a language a `.cfs`
 * document has too, so neither is read from the per-language counts.
 */
const documentCalls = new Map();
let lastDocumentError = null;
{
  const k = kernel.getKernel();
  const extractFile = k.extractFile.bind(k);
  const note = (args, err) => {
    const message = String(err?.message ?? err);
    lastKernelError = message;
    if (message.startsWith('timeout:')) kernelTimeouts++;
    else if (!message.includes('defer:')) kernelFailures.push(`${currentLabel} (${args[2]}): ${message}`);
    return message;
  };
  // Every argument is passed on: Pascal's signatures read a fifth (the source as written).
  k.extractFile = (...args) => {
    lastKernelError = null;
    callsByLang.set(args[2], (callsByLang.get(args[2]) ?? 0) + 1);
    const counter = args[2] === 'objc' ? objcCalls : cfmlCalls[args[2]];
    if (!counter) {
      try {
        return extractFile(...args);
      } catch (err) {
        note(args, err);
        throw err;
      }
    }
    counter.calls++;
    try {
      return extractFile(...args);
    } catch (err) {
      if (note(args, err).includes('defer:')) counter.deferred++;
      throw err;
    }
  };
  // A file from its text as written, the kernel applying the language's hook
  // itself (a language of `contractInfo().preParse`): noted as extractFile is.
  if (typeof k.extractFileAsWritten === 'function') {
    const extractFileAsWritten = k.extractFileAsWritten.bind(k);
    k.extractFileAsWritten = (...args) => {
      lastKernelError = null;
      callsByLang.set(args[2], (callsByLang.get(args[2]) ?? 0) + 1);
      try {
        return extractFileAsWritten(...args);
      } catch (err) {
        note(args, err);
        throw err;
      }
    };
  }
  // A document: (filePath, content, kind, language, budget), counted by the file's language.
  if (typeof k.extractDocument === 'function') {
    const extractDocument = k.extractDocument.bind(k);
    k.extractDocument = (...args) => {
      lastKernelError = null;
      lastDocumentError = null;
      callsByLang.set(args[3], (callsByLang.get(args[3]) ?? 0) + 1);
      documentCalls.set(args[2], (documentCalls.get(args[2]) ?? 0) + 1);
      try {
        return extractDocument(...args);
      } catch (err) {
        lastDocumentError = note([args[0], args[1], args[3]], err);
        throw err;
      }
    };
  }
}
let engineMm = 0;
const cfmlParts = () => cfmlCalls.cfscript.calls + cfmlCalls.cfquery.calls;
const cfmlDeferredParts = () => cfmlCalls.cfscript.deferred + cfmlCalls.cfquery.deferred;

const { parseWithinBudget } = await import(pathToFileURL(dist('extraction/parse-budget.js')).href);
/** Whether the reference's tree of `text` (after the language's preParse) has an error. */
function referenceHasError(lang, text, file) {
  const parser = getParser(lang);
  if (!parser) return false;
  const pre = EXTRACTORS[lang]?.preParse ? EXTRACTORS[lang].preParse(text, file) : text;
  const tree = parseWithinBudget(parser, pre, 10_000);
  if (!tree) return false;
  const broken = tree.rootNode.hasError;
  tree.delete();
  return broken;
}
const compared = { clean: 0, errorTree: 0, errorTreeDiffs: 0, engine: 0, documents: 0 };

// --- --hooks: the pre-parse hooks alone, and the hoisted call against the applied one ---
const hookStats = new Map(); // language -> counts
function hookStat(lang) {
  let s = hookStats.get(lang);
  if (!s) {
    hookStats.set(lang, (s = {
      files: 0, changed: 0, rewrites: new Map(), diffs: 0, cheapMissed: 0, deferred: new Map(),
      buffersEqual: 0, buffersDiffer: 0, sameError: 0, errorDiffers: 0, asWritten: 0, restoreDiffers: 0,
      standInRead: 0, standInDiffers: 0, handOff: 0, standInCut: 0,
      requireTexts: 0, requireFiles: 0, requireRefs: 0, requireDiffs: 0, requireCheapDiffs: 0,
      macroTexts: 0, macroCandidates: 0, macroFiles: 0, macroMinted: 0, macroDiffs: 0, macroCheapDiffs: 0,
      macroBuffersEqual: 0, macroBuffersDiffer: 0,
    }));
  }
  return s;
}
/** The first unit where `a` and `b` differ, with the units around it, as JSON. */
function firstDifference(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  const around = (t) => JSON.stringify(t.slice(Math.max(0, i - 30), i + 30));
  return `unit ${i} of ${a.length}/${b.length}: reference ${around(a)} kernel ${around(b)}`;
}
/**
 * C's hook as the reference defines it, its module-local functions exported
 * too: dist's c-cpp.js run a second time with one line appended (a memo of
 * its own).
 */
let cReferenceLoaded = null;
function cReference() {
  if (cReferenceLoaded) return cReferenceLoaded;
  const file = dist('extraction/languages/c-cpp.js');
  const code = `${fs.readFileSync(file, 'utf8')}\nexports.__internals = { maskCppCode, maskCppCommentsAndLiterals, restoreDirectiveLines, looksLikeCudaSource, cStatementLines, preParseCSource };\n`;
  const mod = { exports: {} };
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(mod.exports, createRequire(file), mod, file, path.dirname(file));
  return (cReferenceLoaded = mod.exports);
}
/** The functions of `preParseCSource` in order, by the kernel's step names, with the reference's. */
function cSteps() {
  const r = cReference();
  return [
    ['rewrite_foundation_enum_macros', (t) => r.rewriteFoundationEnumMacros(t), 'rewriteFoundationEnumMacros'],
    ['blank_c_cplusplus_guard_bodies', (t) => r.blankCCplusplusGuardBodies(t), 'blankCCplusplusGuardBodies'],
    ['blank_c_kernel_annotations', (t) => r.blankCKernelAnnotations(t), 'blankCKernelAnnotations'],
    ['blank_c_designated_macro_args', (t) => r.blankCDesignatedMacroArgs(t), 'blankCDesignatedMacroArgs'],
    ['blank_c_sandwiched_annotations', (t) => r.blankCSandwichedAnnotations(t), 'blankCSandwichedAnnotations'],
    ['blank_c_auto_inference', (t) => r.blankCAutoInference(t), 'blankCAutoInference'],
    ['blank_c_parameterized_annotation_macros', (t) => r.blankCParameterizedAnnotationMacros(t), 'blankCParameterizedAnnotationMacros'],
    ['blank_c_type_keyword_args', (t) => r.blankCTypeKeywordArgs(t), 'blankCTypeKeywordArgs'],
    ['blank_c_va_arg_qualified_type_args', (t) => r.blankCVaArgQualifiedTypeArgs(t), 'blankCVaArgQualifiedTypeArgs'],
    ['blank_c_file_scope_prefixed_decl_macros', (t) => r.blankCFileScopePrefixedDeclMacros(t), 'blankCFileScopePrefixedDeclMacros'],
    ['rewrite_c_prefixed_decl_macro_initializers', (t) => r.rewriteCPrefixedDeclMacroInitializers(t), 'rewriteCPrefixedDeclMacroInitializers'],
    ['blank_cpp_annotation_macro_calls', (t) => r.blankCppAnnotationMacroCalls(t, { keepCReturnTypes: true }), 'blankCppAnnotationMacroCalls', 'keep'],
    ['blank_c_trailing_param_attr_macros', (t) => r.blankCTrailingParamAttrMacros(t), 'blankCTrailingParamAttrMacros'],
    ['blank_c_statement_macro_calls', (t) => r.blankCStatementMacroCalls(t), 'blankCStatementMacroCalls'],
    ['blank_lone_macro_lines', (t) => r.blankLoneMacroLines(t), 'blankLoneMacroLines'],
    ['blank_c_leading_attr_macros', (t) => r.blankCLeadingAttrMacros(t), 'blankCLeadingAttrMacros'],
  ];
}
/**
 * The input of each function of `preParseCSource` for `text`, by the
 * reference's own functions: `[step, input, arg, reference function, reference name]`.
 */
function cCompositionInputs(text) {
  const r = cReference();
  const i = r.__internals;
  const out = [['mask_cpp_raw_strings', text, '', (t) => r.maskCppRawStrings(t).source, 'maskCppRawStrings']];
  const raw = r.maskCppRawStrings(text);
  let t = raw.source;
  let s0 = null;
  for (const [name, fn, refName, arg] of cSteps()) {
    out.push([name, t, arg ?? '', fn, refName]);
    t = fn(t);
    if (s0 === null) s0 = t;
  }
  out.push(['looks_like_cuda_source', t, '', (x) => i.looksLikeCudaSource(x), 'looksLikeCudaSource']);
  if (i.looksLikeCudaSource(t)) {
    out.push(['blank_cuda_constructs', t, '', (x) => r.blankCudaConstructs(x), 'blankCudaConstructs']);
    t = r.blankCudaConstructs(t);
  }
  const restoreFrom = s0;
  out.push(['restore_directive_lines', s0, t, (x, b) => i.restoreDirectiveLines(x, b), 'restoreDirectiveLines']);
  t = i.restoreDirectiveLines(restoreFrom, t);
  out.push(['blank_c_named_variadic_define_dots', t, '', (x) => r.blankCNamedVariadicDefineDots(x), 'blankCNamedVariadicDefineDots']);
  t = r.blankCNamedVariadicDefineDots(t);
  out.push(['blank_c_unbalanced_conditional_branches', t, '', (x) => r.blankCUnbalancedConditionalBranches(x), 'blankCUnbalancedConditionalBranches']);
  t = r.blankCUnbalancedConditionalBranches(t);
  out.push(['mask_cpp_raw_strings_restore', text, t, (x, b) => r.maskCppRawStrings(x).restore(b), 'maskCppRawStrings.restore']);
  return out;
}
/**
 * --hook-steps for C: each function alone, the kernel's against the
 * reference's, on the input the composition gives it and on the text itself
 * (a function with a second text, the restores, on its own input only); and
 * the hook on bytes against the hook on units.
 */
function compareCSteps(rel, source, label, s) {
  const k = kernel.getKernel();
  s.steps ??= new Map();
  const stat = (name) => {
    let x = s.steps.get(name);
    if (!x) s.steps.set(name, (x = { texts: 0, changed: 0, diffs: 0, deferred: 0 }));
    return x;
  };
  for (const [name, input, arg, fn, refName] of cCompositionInputs(source)) {
    const texts = name === 'restore_directive_lines' || name === 'mask_cpp_raw_strings_restore' || input === source ? [input] : [input, source];
    for (const t of texts) {
      const x = stat(refName);
      // A text with half of a surrogate pair cannot cross N-API as it is (the half becomes
      // U+FFFD): the composition can write one (the reference's code-point fault) and the kernel
      // holds it in units inside the hook, but a function alone cannot be handed it.
      if (!t.isWellFormed() || !arg.isWellFormed()) {
        x.illFormedInput = (x.illFormedInput ?? 0) + 1;
        continue;
      }
      const want = fn(t, arg);
      x.texts++;
      if (typeof want === 'string' && want !== (name === 'restore_directive_lines' || name === 'mask_cpp_raw_strings_restore' ? arg : t)) x.changed++;
      let mine;
      try {
        mine = JSON.parse(k.debugPreParseStep(name, t, arg));
      } catch (err) {
        if (typeof want === 'string' && !want.isWellFormed() && String(err?.message ?? err).includes('preparse-ill-formed')) {
          x.deferred++;
          continue;
        }
        mine = `ERROR ${String(err?.message ?? err)}`;
      }
      if (mine !== want) {
        x.diffs++;
        report(`hook-step:differs:${refName}`, `${label}: ${typeof want === 'string' && typeof mine === 'string' ? firstDifference(want, mine) : `${want} / ${mine}`}`);
      }
    }
  }
  const ref = EXTRACTORS.c.preParse(source, rel);
  if (ref.isWellFormed()) {
    const x = stat('bytes = units');
    x.texts++;
    const bytes = JSON.parse(k.debugPreParseStep('pre_parse_c_source', source, ''));
    const units = JSON.parse(k.debugPreParseStep('pre_parse_c_source_wide', source, ''));
    if (bytes !== units || units !== ref) {
      x.diffs++;
      report('hook-step:bytes-units-differ', label);
    }
  }
}
/**
 * C++'s hook as the reference defines it: dist's c-cpp.js run once more, its
 * module-local functions and its `maskCppCode` memo (`cppMaskMemo`) exported
 * by one appended line, so each function can be run with the memo the
 * composition gives it.
 */
let cppReferenceLoaded = null;
function cppReference() {
  if (cppReferenceLoaded) return cppReferenceLoaded;
  const file = dist('extraction/languages/c-cpp.js');
  const code = `${fs.readFileSync(file, 'utf8')}\nexports.__internals = { maskCppCode, restoreDirectiveLines, looksLikeCudaSource, preParseCppSource, normalizeCppComInterfaces };\n` +
    'exports.__memo = { get: () => cppMaskMemo, set: (m) => { cppMaskMemo = m; } };\n';
  const mod = { exports: {} };
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(mod.exports, createRequire(file), mod, file, path.dirname(file));
  return (cppReferenceLoaded = mod.exports);
}
/** The five passes of C++'s hook that take their mask from the memo and keep it. */
const CPP_SPAN_STEPS = new Set(['blank_cpp_export_macros', 'blank_cpp_pointer_annotation_macros', 'blank_cpp_trailing_attribute_macros', 'blank_cpp_declarator_attribute_macros', 'blank_cpp_leading_attribute_macros']);
/**
 * The input of each function of `preParseCppSource` for `text` at `file`, by
 * the reference's own functions on a fresh memo: `[step, input, arg,
 * reference function, reference name, memo]`, `memo` the mask the
 * reference's `maskCppCode` would return for the input ('' for none).
 */
function cppCompositionInputs(text, file) {
  const r = cppReference();
  const i = r.__internals;
  const steps = [
    ['rewrite_foundation_enum_macros', (t) => r.rewriteFoundationEnumMacros(t), 'rewriteFoundationEnumMacros'],
    ['rewrite_cpp_access_macros', (t) => r.rewriteCppAccessMacros(t), 'rewriteCppAccessMacros'],
    ['flatten_mid_statement_conditionals', (t) => r.flattenMidStatementConditionals(t), 'flattenMidStatementConditionals'],
    ['normalize_cpp_com_interfaces', (t) => i.normalizeCppComInterfaces(t), 'normalizeCppComInterfaces'],
    ['blank_cpp_export_macros', (t) => r.blankCppExportMacros(t), 'blankCppExportMacros'],
    ['blank_cpp_inline_macros', (t) => r.blankCppInlineMacros(t), 'blankCppInlineMacros'],
    ['blank_cpp_api_prefix_macros', (t) => r.blankCppApiPrefixMacros(t), 'blankCppApiPrefixMacros'],
    ['blank_cpp_inline_annotation_macros', (t) => r.blankCppInlineAnnotationMacros(t), 'blankCppInlineAnnotationMacros'],
    ['blank_cpp_pointer_annotation_macros', (t) => r.blankCppPointerAnnotationMacros(t), 'blankCppPointerAnnotationMacros'],
    ['blank_cpp_trailing_attribute_macros', (t) => r.blankCppTrailingAttributeMacros(t), 'blankCppTrailingAttributeMacros'],
    ['blank_cpp_declarator_attribute_macros', (t) => r.blankCppDeclaratorAttributeMacros(t), 'blankCppDeclaratorAttributeMacros'],
    ['blank_cpp_annotation_macro_calls', (t) => r.blankCppAnnotationMacroCalls(t), 'blankCppAnnotationMacroCalls'],
    ['blank_c_leading_attr_macros', (t) => r.blankCLeadingAttrMacros(t), 'blankCLeadingAttrMacros'],
    ['blank_cpp_leading_attribute_macros', (t) => r.blankCppLeadingAttributeMacros(t), 'blankCppLeadingAttributeMacros'],
    ['blank_lone_macro_lines', (t) => r.blankLoneMacroLines(t), 'blankLoneMacroLines'],
  ];
  r.__memo.set(null);
  const out = [['mask_cpp_raw_strings', text, '', (t) => r.maskCppRawStrings(t).source, 'maskCppRawStrings', '']];
  const raw = r.maskCppRawStrings(text);
  let t = raw.source;
  let s0 = null;
  for (const [name, fn, refName] of steps) {
    if (name === 'normalize_cpp_com_interfaces') s0 = t;
    const m = r.__memo.get();
    out.push([name, t, '', fn, refName, m && m.source === t ? m.code : '']);
    t = fn(t);
  }
  r.__memo.set(null);
  const lower = file.toLowerCase();
  if (lower.endsWith('.metal')) {
    out.push(['blank_metal_attributes', t, '', (x) => r.blankMetalAttributes(x), 'blankMetalAttributes', '']);
    t = r.blankMetalAttributes(t);
  } else if (lower.endsWith('.cu') || lower.endsWith('.cuh') || i.looksLikeCudaSource(s0)) {
    out.push(['blank_cuda_constructs', t, '', (x) => r.blankCudaConstructs(x), 'blankCudaConstructs', '']);
    t = r.blankCudaConstructs(t);
  }
  out.push(['restore_directive_lines', s0, t, (x, b) => i.restoreDirectiveLines(x, b), 'restoreDirectiveLines', '']);
  t = i.restoreDirectiveLines(s0, t);
  out.push(['mask_cpp_raw_strings_restore', text, t, (x, b) => r.maskCppRawStrings(x).restore(b), 'maskCppRawStrings.restore', '']);
  return out;
}
/**
 * --hook-steps for C++: each function alone, the kernel's against the
 * reference's, on the input the composition gives it (a span pass with the
 * memo's mask, and the mask it leaves) and on the text itself; and the hook on
 * bytes against the hook on units.
 */
function compareCppSteps(rel, source, label, s) {
  const k = kernel.getKernel();
  const r = cppReference();
  s.steps ??= new Map();
  const stat = (name) => {
    let x = s.steps.get(name);
    if (!x) s.steps.set(name, (x = { texts: 0, changed: 0, diffs: 0, deferred: 0 }));
    return x;
  };
  const check = (name, refName, t, arg, want, changedFrom) => {
    const x = stat(refName);
    if (!t.isWellFormed() || !arg.isWellFormed()) {
      x.illFormedInput = (x.illFormedInput ?? 0) + 1;
      return;
    }
    x.texts++;
    if (typeof want === 'string' && changedFrom !== undefined && want !== changedFrom) x.changed++;
    let mine;
    try {
      mine = JSON.parse(k.debugPreParseStep(name, t, arg));
    } catch (err) {
      if (typeof want === 'string' && !want.isWellFormed() && String(err?.message ?? err).includes('preparse-ill-formed')) {
        x.deferred++;
        return;
      }
      mine = `ERROR ${String(err?.message ?? err)}`;
    }
    if (mine !== want) {
      x.diffs++;
      report(`hook-step:differs:${refName}`, `${label}: ${typeof want === 'string' && typeof mine === 'string' ? firstDifference(want, mine) : `${want} / ${mine}`}`);
    }
  };
  for (const [name, input, arg, fn, refName, memo] of cppCompositionInputs(source, rel)) {
    if (name === 'restore_directive_lines' || name === 'mask_cpp_raw_strings_restore') {
      check(name, refName, input, arg, fn(input, arg), arg);
      continue;
    }
    if (CPP_SPAN_STEPS.has(name)) {
      r.__memo.set(memo ? { source: input, code: memo } : null);
      const want = fn(input);
      const m = r.__memo.get();
      check(name, refName, input, memo, want, input);
      check(`${name}_memo`, `${refName} (memo)`, input, memo, m && m.source === want ? m.code : null);
    } else {
      r.__memo.set(null);
      check(name, refName, input, '', fn(input), input);
    }
    if (input !== source) {
      r.__memo.set(null);
      check(name, refName, source, '', fn(source));
    }
  }
  r.__memo.set(null);
  const ref = r.__internals.preParseCppSource(source, rel);
  if (ref.isWellFormed()) {
    const x = stat('bytes = units');
    x.texts++;
    const bytes = JSON.parse(k.debugPreParseStep('pre_parse_cpp_source', source, rel));
    const units = JSON.parse(k.debugPreParseStep('pre_parse_cpp_source_wide', source, rel));
    if (bytes !== units || units !== ref) {
      x.diffs++;
      report('hook-step:bytes-units-differ', label);
    }
  }
}
/**
 * --hook-steps for Objective-C: each of its three rewrites alone, the
 * kernel's against the reference's, on the text the composition gives it;
 * and the hook on bytes (a text all ASCII) against the hook on units.
 */
function compareObjcSteps(source, label, s) {
  const k = kernel.getKernel();
  const r = cReference();
  s.steps ??= new Map();
  const stat = (name) => {
    let x = s.steps.get(name);
    if (!x) s.steps.set(name, (x = { texts: 0, changed: 0, diffs: 0, deferred: 0 }));
    return x;
  };
  let t = source;
  for (const [name, fn, refName, arg] of [
    ['rewrite_rct_extern_shims', (x) => rewriteRctExternShims(x), 'rewriteRctExternShims', ''],
    ['rewrite_foundation_enum_macros', (x) => r.rewriteFoundationEnumMacros(x), 'rewriteFoundationEnumMacros', ''],
    ['blank_lone_macro_lines', (x) => r.blankLoneMacroLines(x, r.OBJC_LONE_MACROS), 'blankLoneMacroLines', 'objc'],
  ]) {
    const x = stat(refName);
    const want = fn(t);
    x.texts++;
    if (want !== t) x.changed++;
    let mine;
    try {
      mine = JSON.parse(k.debugPreParseStep(name, t, arg));
    } catch (err) {
      mine = `ERROR ${String(err?.message ?? err)}`;
    }
    if (mine !== want) {
      x.diffs++;
      report(`hook-step:differs:${refName}`, `${label}: ${typeof mine === 'string' ? firstDifference(want, mine) : mine}`);
    }
    t = want;
  }
  const x = stat('bytes = units');
  x.texts++;
  const bytes = JSON.parse(k.debugPreParseStep('pre_parse_objc', source, ''));
  const units = JSON.parse(k.debugPreParseStep('pre_parse_objc_wide', source, ''));
  if (bytes !== units || units !== t) {
    x.diffs++;
    report('hook-step:bytes-units-differ', label);
  }
}
/** Which of a composed hook's rewrites change `text` (TypeScript's three; C#'s one; COBOL's two; PHP's, Swift's and VB.NET's one; C's and C++'s functions; Objective-C's three). */
function rewritesOf(lang, file, text) {
  if (lang === 'cpp') {
    const changed = [];
    const r = cppReference();
    for (const [name, input, arg, fn, refName, memo] of cppCompositionInputs(text, file)) {
      if (name === 'mask_cpp_raw_strings_restore') continue;
      if (name === 'restore_directive_lines') {
        if (fn(input, arg) !== arg) changed.push(refName);
        continue;
      }
      r.__memo.set(memo ? { source: input, code: memo } : null);
      if (fn(input) !== input) changed.push(refName);
    }
    return changed;
  }
  if (lang === 'csharp') return blankCsharpPreprocessorDirectives(text) !== text ? ['blankCsharpPreprocessorDirectives'] : [];
  if (lang === 'objc') {
    // blankLoneMacroLines(rewriteFoundationEnumMacros(rewriteRctExternShims(source)), OBJC_LONE_MACROS), each given the last one's text.
    const r = cReference();
    const changed = [];
    const shims = rewriteRctExternShims(text);
    if (shims !== text) changed.push('rewriteRctExternShims');
    const enums = r.rewriteFoundationEnumMacros(shims);
    if (enums !== shims) changed.push('rewriteFoundationEnumMacros');
    if (r.blankLoneMacroLines(enums, r.OBJC_LONE_MACROS) !== enums) changed.push('blankLoneMacroLines');
    return changed;
  }
  if (lang === 'kotlin') {
    // Kotlin's four, each on the last one's output.
    const out = [];
    let t = text;
    for (const f of ['blankKotlinFunInterface', 'blankKotlinQualifiedReceivers', 'joinKotlinSplitConstructors', 'rewriteNewerKotlinSyntax']) {
      const next = ktHooks[f](t);
      if (next !== t) out.push(f);
      t = next;
    }
    return out;
  }
  // Pascal's hook is one scanner (preParsePascal), not a composition.
  if (lang === 'pascal') return EXTRACTORS.pascal.preParse(text, file) !== text ? ['preParsePascal'] : [];
  if (lang === 'php') return EXTRACTORS.php.preParse(text, file) !== text ? ['phpBraceOffsetsAsBrackets'] : [];
  if (lang === 'swift') return EXTRACTORS.swift.preParse(text, file) !== text ? ['joinSwiftCompositionContinuations'] : [];
  if (lang === 'vbnet') return EXTRACTORS.vbnet.preParse(text, file) !== text ? ['ensureTrailingNewline'] : [];
  if (lang === 'cobol') return cobolRewritesOf(text, file);
  if (lang === 'c') {
    const changed = [];
    for (const [name, input, arg, fn, refName] of cCompositionInputs(text)) {
      if (name === 'looks_like_cuda_source' || name === 'mask_cpp_raw_strings_restore') continue;
      if (name === 'restore_directive_lines') {
        if (fn(input, arg) !== arg) changed.push(refName);
      } else if (fn(input, arg) !== input) changed.push(refName);
    }
    return changed;
  }
  if (lang === 'javascript' || lang === 'jsx') return renameReservedJsxNames(text) !== text ? ['renameReservedJsxNames'] : [];
  const out = [];
  const flowed = tsHooks.blankFlowSyntax(text, file);
  if (flowed !== text) out.push('blankFlowSyntax');
  const starred = tsHooks.blankExportTypeStar(flowed);
  if (starred !== flowed) out.push('blankExportTypeStar');
  if (tsHooks.blankVarianceAnnotations(starred) !== starred) out.push('blankVarianceAnnotations');
  return out;
}
/**
 * COBOL's two rewrites: the free-format shift, and `terminateSqlIncludes`
 * (private to its module). A first line that decides fixed format makes the
 * hook `terminateSqlIncludes` alone, line for line, so the rest of its output
 * is that function's on the text; a hook output that differs from it is a
 * shifted one, and the shift is the reference's `split('\n').map(...)`.
 */
const COBOL_FIXED_FIRST = '       PROGRAM-ID. X.\n';
function cobolRewritesOf(text, file) {
  const terminate = (t) => EXTRACTORS.cobol.preParse(COBOL_FIXED_FIRST + t, file).slice(COBOL_FIXED_FIRST.length);
  const out = [];
  if (EXTRACTORS.cobol.preParse(text, file) !== terminate(text)) {
    out.push('free-format shift');
    const shifted = text.split('\n').map((l, i) => (i === 0 ? 'CGWIDE ' + l : l.length > 0 ? '       ' + l : l)).join('\n');
    if (terminate(shifted) !== shifted) out.push('terminateSqlIncludes');
  } else if (terminate(text) !== text) out.push('terminateSqlIncludes');
  return out;
}
/** The route's restore of re-export signatures on a hoisted file (kernel/index.ts restoreReExportSignatures). */
function restoreReExportSignatures(result, source) {
  let lineStarts = null;
  for (const node of result.nodes) {
    if (node.kind !== 'import' || !node.signature?.startsWith('export')) continue;
    if (!lineStarts) {
      lineStarts = [0];
      for (let i = source.indexOf('\n'); i !== -1; i = source.indexOf('\n', i + 1)) lineStarts.push(i + 1);
    }
    const start = lineStarts[node.startLine - 1] + node.startColumn;
    const end = lineStarts[node.endLine - 1] + node.endColumn;
    node.signature = source.slice(start, end).trim();
  }
}
/**
 * The hoisted call's buffers with the file's CommonJS references appended as
 * `extractFileAsWritten` appends them (rows from the file node's row, kind
 * `imports`, the decode call's path and language; names at the arena's end),
 * for a language the kernel writes them for: the applied call's buffers then.
 */
const { EDGE_KINDS } = await import(pathToFileURL(dist('types.js')).href);
function withRequireRows(b, rel, lang, source, ref) {
  if (!kernel.kernelWritesCommonJsRequires(lang)) return b;
  const refs = commonJsRequireRefs(rel, lang === 'javascript' || lang === 'jsx' ? source : ref, lang);
  if (refs.length === 0) return b;
  const rows = [];
  const names = [];
  let off = b.arena.length;
  for (const r of refs) {
    const name = Buffer.from(r.referenceName, 'utf8');
    const row = Buffer.alloc(40);
    row.writeUInt32LE(0, 0); // the file node's row
    row.writeUInt8(EDGE_KINDS.indexOf('imports'), 4);
    row.writeUInt8(1, 5); // REF_FLAG_FILE_PATH
    row.writeUInt8(1, 6); // REF_LANGUAGE_FILE
    row.writeUInt32LE(r.line, 8);
    row.writeUInt32LE(r.column, 12);
    row.writeUInt32LE(off, 16);
    row.writeUInt32LE(name.length, 20);
    row.writeUInt32LE(0xffffffff, 24);
    row.writeUInt32LE(0xffffffff, 32);
    rows.push(row);
    names.push(name);
    off += name.length;
  }
  const meta = Buffer.from(b.meta);
  meta.writeUInt32LE(meta.readUInt32LE(12) + refs.length, 12);
  meta.writeUInt32LE(off, 16);
  return { ...b, meta, refs: Buffer.concat([b.refs, ...rows]), arena: Buffer.concat([b.arena, ...names]) };
}
/**
 * The C++ macro-method pass as the reference defines it, its module-local
 * functions exported too: dist's cpp-macro-methods.js run a second time with
 * one line appended.
 */
let macroReferenceLoaded = null;
function macroReference() {
  if (macroReferenceLoaded) return macroReferenceLoaded;
  const file = dist('extraction/languages/cpp-macro-methods.js');
  const code = `${fs.readFileSync(file, 'utf8')}\nexports.__internals = { mayDefineCppMacroMethods, cppMacroMethods };\n`;
  const mod = { exports: {} };
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(mod.exports, createRequire(file), mod, file, path.dirname(file));
  macroReferenceLoaded = mod.exports.__internals;
  return macroReferenceLoaded;
}
const { NODE_KINDS } = await import(pathToFileURL(dist('types.js')).href);
/**
 * The hoisted call's buffers with the reference's macro-defined methods
 * appended as `extractFileAsWritten` appends them when asked: a node row per
 * method after the walker's (the strings at the arena's end: id, name,
 * qualified name, signature, return type), then per method its `contains`
 * edge from the file node's row and from its owner's row, after the walker's
 * edges.
 */
function withMacroMethodRows(b, rel, source) {
  const R = macroReference();
  if (!R.mayDefineCppMacroMethods(source)) return b;
  const decoded = kernel.decodeExtractBuffers(b, rel, 'cpp');
  const minted = R.cppMacroMethods(rel, source, (t) => EXTRACTORS.cpp.preParse(t, rel), decoded.nodes);
  if (minted.nodes.length === 0) return b;
  const NONE = 0xffffffff;
  const rowOf = new Map();
  decoded.nodes.forEach((n, i) => { if (!rowOf.has(n.id)) rowOf.set(n.id, i); });
  const strings = [];
  let off = b.arena.length;
  const put = (text) => {
    const bytes = Buffer.from(text, 'utf8');
    strings.push(bytes);
    const at = off;
    off += bytes.length;
    return [at, bytes.length];
  };
  const nodeRows = minted.nodes.map((n, k) => {
    rowOf.set(n.id, decoded.nodes.length + k);
    const row = Buffer.alloc(96);
    row.writeUInt8(NODE_KINDS.indexOf('method'), 0);
    row.writeUInt32LE(n.startLine, 4);
    row.writeUInt32LE(n.endLine, 8);
    row.writeUInt32LE(n.startColumn, 12);
    row.writeUInt32LE(n.endColumn, 16);
    const slot = (at, ref) => { row.writeUInt32LE(ref[0], at); row.writeUInt32LE(ref[1], at + 4); };
    const none = (at) => slot(at, [NONE, 0]);
    slot(36, put(n.id));
    slot(20, put(n.name));
    slot(28, put(n.qualifiedName));
    none(44); // docstring
    slot(52, put(n.signature));
    none(60); // decorators
    none(68); // typeParameters
    if (n.returnType !== undefined) slot(76, put(n.returnType));
    else none(76);
    none(84); // extraJson
    return row;
  });
  const edgeRows = minted.edges.map((e) => {
    const row = Buffer.alloc(44);
    row.writeUInt32LE(rowOf.get(e.source), 0);
    row.writeUInt32LE(rowOf.get(e.target), 4);
    row.writeUInt8(EDGE_KINDS.indexOf('contains'), 8);
    row.writeUInt32LE(NONE, 12); // line
    row.writeUInt32LE(NONE, 16); // column
    for (const at of [20, 28, 36]) row.writeUInt32LE(NONE, at); // metadata, sourceIdStr, targetIdStr
    return row;
  });
  const meta = Buffer.from(b.meta);
  meta.writeUInt32LE(meta.readUInt32LE(4) + nodeRows.length, 4);
  meta.writeUInt32LE(meta.readUInt32LE(8) + edgeRows.length, 8);
  meta.writeUInt32LE(off, 16);
  return {
    ...b,
    meta,
    nodes: Buffer.concat([b.nodes, ...nodeRows]),
    edges: Buffer.concat([b.edges, ...edgeRows]),
    arena: Buffer.concat([b.arena, ...strings]),
  };
}
/** The pass alone and its first test, on the nodes of the hoisted call's result (`decoded`). */
function compareMacroMethods(rel, source, label, s, decoded) {
  const k = kernel.getKernel();
  const R = macroReference();
  s.macroTexts++;
  const may = R.mayDefineCppMacroMethods(source);
  if (JSON.parse(k.debugPreParseStep('may_define_cpp_macro_methods_bytes', source, '')) !== may ||
      JSON.parse(k.debugPreParseStep('may_define_cpp_macro_methods', source, '')) !== may) {
    s.macroCheapDiffs++;
    report('hook:macro-methods-first-test-differs:cpp', label);
  }
  if (!may) return;
  s.macroCandidates++;
  const nodes = decoded?.nodes ?? [];
  if (nodes.some((n) => /\u0000/.test(n.id + n.kind + n.name))) return;
  const want = R.cppMacroMethods(rel, source, (t) => EXTRACTORS.cpp.preParse(t, rel), nodes);
  if (want.nodes.length > 0) {
    s.macroFiles++;
    s.macroMinted += want.nodes.length;
  }
  const arg = [rel, ...nodes.flatMap((n) => [n.id, n.kind, n.name])].join('\u0000');
  let got;
  try {
    got = JSON.stringify(JSON.parse(k.debugPreParseStep('cpp_macro_methods', source, arg)));
  } catch (err) {
    got = `error ${err?.message ?? err}`;
  }
  const expected = JSON.stringify({ nodes: want.nodes.map(({ updatedAt: _u, ...n }) => n), edges: want.edges });
  if (got !== expected) {
    s.macroDiffs++;
    report('hook:macro-methods-differ:cpp', `${label}: reference ${expected.slice(0, 300)} kernel ${got.slice(0, 300)}`);
  }
}
function sameKernelBuffers(a, b) {
  const meta = (m) => Buffer.concat([m.subarray(0, 28), m.subarray(36)]);
  return meta(a.meta).equals(meta(b.meta)) && ['nodes', 'edges', 'refs', 'arena'].every((t) => a[t].equals(b[t]));
}
const HOOK_BUDGET_MS = 60_000;
/** One text of a language whose hook the kernel applies: the hook's output, then the two calls. */
/**
 * An Objective-C++ file's split as the reference defines it: dist's
 * objcpp.js and objcpp-extractor.js run a second time each with one line
 * appended that exports their module-local functions.
 */
let objcppReferenceLoaded = null;
function objcppReference() {
  if (objcppReferenceLoaded) return objcppReferenceLoaded;
  const load = (file, append, require) => {
    const code = `${fs.readFileSync(file, 'utf8')}\n${append}\n`;
    const mod = { exports: {} };
    new Function('exports', 'require', 'module', '__filename', '__dirname', code)(mod.exports, require, mod, file, path.dirname(file));
    return mod.exports;
  };
  const splitFile = dist('extraction/languages/objcpp.js');
  const split = load(splitFile, 'exports.__internals = { placeholder, directiveEnd, directiveName, groupEnd, OPERATOR_NAME };', createRequire(splitFile));
  const readerFile = dist('extraction/objcpp-extractor.js');
  const readerRequire = createRequire(readerFile);
  const reader = load(readerFile, '', (id) => (id === './languages/objcpp' ? split : readerRequire(id)));
  return (objcppReferenceLoaded = { split, reader });
}
const objcppStats = { files: 0, split: 0, splitDiffs: 0, readsDiffs: 0, documentsRead: 0, documentsDeferred: new Map() };
/**
 * An Objective-C++ file's three texts before any result (a `.mm` file read
 * whole by the kernel, a document of kind `objcpp`): the split
 * (`splitObjcpp`: the C++ grammar's text, the sends' text, the items and the
 * spans) and the Objective-C grammar's text given the reference's items
 * (`withoutObjcppItems`), against the kernel's (`debugPreParseStep`); then,
 * with `reads`, the texts of every read the kernel's document makes, in
 * order (`debugDocument('objcppRuns')`), against the reads `extractObjcpp`
 * makes, the wasm walker reading each (the kernel off). A difference is
 * reported and fails the sweep.
 */
function compareObjcppTexts(rel, source, label, reads) {
  const k = kernel.getKernel();
  if (typeof k.debugDocument !== 'function' || !(k.contractInfo().documents ?? []).includes('objcpp')) return;
  const { split, reader } = objcppReference();
  objcppStats.files++;
  const want = split.splitObjcpp(source);
  if (want !== null) objcppStats.split++;
  const got = JSON.parse(k.debugPreParseStep('split_objcpp', source, ''));
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    objcppStats.splitDiffs++;
    report('objcpp:split-differs', `${label}: reference ${JSON.stringify(want).slice(0, 200)} kernel ${JSON.stringify(got).slice(0, 200)}`);
    return;
  }
  if (want !== null) {
    const items = want.items.map((i) => `${i.start} ${i.end}`).join(',');
    if (JSON.parse(k.debugPreParseStep('without_objcpp_items', source, items)) !== split.withoutObjcppItems(source, want.items)) {
      objcppStats.splitDiffs++;
      report('objcpp:without-items-differs', label);
      return;
    }
  }
  if (!reads) return;
  const runs = [];
  const before = process.env.CODEGRAPH_KERNEL;
  process.env.CODEGRAPH_KERNEL = '0';
  try {
    const r = reader.extractObjcpp(rel, source, (t, language) => {
      runs.push({ language, text: t });
      return new TreeSitterExtractor(rel, t, language).extract();
    });
    if (r === null) runs.push({ language: 'objc', text: source });
  } finally {
    if (before === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = before;
  }
  const mine = JSON.parse(k.debugDocument('objcppRuns', source, rel));
  const n = mine.error === null ? Math.max(runs.length, mine.runs.length) : mine.runs.length;
  for (let i = 0; i < n; i++) {
    const a = runs[i];
    const b = mine.runs[i];
    if (!a || !b || a.language !== b.language || a.text !== b.text) {
      objcppStats.readsDiffs++;
      report('objcpp:reads-differ', `${label}: read ${i} (${a?.language}/${b?.language})${a && b ? `: ${firstDifference(a.text, b.text)}` : ''}`);
      return;
    }
  }
}

function compareHook(lang, rel, source, label) {
  const k = kernel.getKernel();
  const s = hookStat(lang);
  s.files++;
  const ref = EXTRACTORS[lang].preParse(source, rel);
  if (ref !== source) {
    s.changed++;
    for (const r of rewritesOf(lang, rel, source)) s.rewrites.set(r, (s.rewrites.get(r) ?? 0) + 1);
    if (JSON.parse(k.debugPreParseStep('may_change', source, `${lang}\n${rel}`)) !== true) {
      s.cheapMissed++;
      report(`hook:cheap-test-missed:${lang}`, label);
    }
  }
  if (lang === 'c' && hookSteps) compareCSteps(rel, source, label, s);
  if (lang === 'cpp' && hookSteps) compareCppSteps(rel, source, label, s);
  if (lang === 'objc' && hookSteps) compareObjcSteps(source, label, s);
  let mine;
  try {
    mine = k.debugPreParse(lang, rel, source) ?? source;
  } catch (err) {
    const message = String(err?.message ?? err);
    if (message.includes('defer:')) {
      const reason = message.slice(message.indexOf('defer:') + 6).trim();
      s.deferred.set(reason, (s.deferred.get(reason) ?? 0) + 1);
    } else {
      kernelFailures.push(`${label} (${lang} hook): ${message}`);
    }
    return;
  }
  if (mine !== ref) {
    s.diffs++;
    report(`hook:differs:${lang}`, `${label}: ${firstDifference(ref, mine)}`);
    if (listFiles) console.log(`DIFF ${label}`);
    return;
  }
  // Kotlin's hook reads an all-ASCII text as its bytes: its other reading, as units, too.
  if (lang === 'kotlin' && JSON.parse(k.debugPreParseStep('kotlin_units', source, '')) !== ref) {
    s.diffs++;
    report(`hook:units-reading-differs:${lang}`, label);
    return;
  }
  // The CommonJS references alone, on the text the reference reads them from.
  if (kernel.kernelWritesCommonJsRequires(lang)) {
    const read = lang === 'javascript' || lang === 'jsx' ? source : ref;
    const want = commonJsRequireRefs(rel, read, lang);
    s.requireTexts++;
    if (want.length > 0) {
      s.requireFiles++;
      s.requireRefs += want.length;
    }
    const got = k.debugPreParseStep('common_js_require_refs', read, `${lang}\n${rel}`);
    if (JSON.stringify(JSON.parse(got)) !== JSON.stringify(want)) {
      s.requireDiffs++;
      report(`hook:commonjs-requires-differ:${lang}`, `${label}: reference ${JSON.stringify(want).slice(0, 300)} kernel ${got.slice(0, 300)}`);
    }
    if (JSON.parse(k.debugPreParseStep('includes_require', read, '')) !== read.includes('require')) {
      s.requireCheapDiffs++;
      report(`hook:commonjs-first-test-differs:${lang}`, label);
    }
  }
  const mints = lang === 'cpp' && kernel.kernelMintsCppMacroMethods?.(lang) === true;
  // The hoisted call against the applied one.
  const run = (f) => {
    try {
      return f();
    } catch (err) {
      return String(err?.message ?? err);
    }
  };
  // A language whose signatures read the text as written (Pascal) gets it as the hoist's fifth argument.
  const asWritten = ref !== source && EXTRACTORS[lang].signatureAsWritten === true ? source : undefined;
  let hoisted = run(() => k.extractFile(rel, ref, lang, HOOK_BUDGET_MS, asWritten));
  // Asked for the CommonJS references, as the route asks (withRequireRows appends them to the hoisted call's).
  const applied = run(() => k.extractFileAsWritten(rel, source, lang, HOOK_BUDGET_MS, undefined, kernel.kernelWritesCommonJsRequires(lang)));
  // C++: the macro-defined methods alone, on the hoisted call's nodes; and the
  // applied call asked for them, against the hoisted buffers with the
  // reference's appended (withMacroMethodRows).
  if (mints) {
    compareMacroMethods(rel, source, label, s, typeof hoisted === 'string' ? null : kernel.decodeExtractBuffers(hoisted, rel, lang));
    const asked = run(() => k.extractFileAsWritten(rel, source, lang, HOOK_BUDGET_MS, undefined, false, true));
    if (typeof hoisted !== 'string' && typeof asked !== 'string') {
      if (sameKernelBuffers(withMacroMethodRows(hoisted, rel, source), asked)) s.macroBuffersEqual++;
      else {
        s.macroBuffersDiffer++;
        report('hook:macro-methods-buffers-differ:cpp', label);
      }
    } else if (typeof asked !== typeof hoisted || (typeof asked === 'string' && asked !== hoisted)) {
      s.macroBuffersDiffer++;
      report('hook:macro-methods-error-differs:cpp', `${label}: hoisted ${String(hoisted).slice(0, 200)} asked ${String(asked).slice(0, 200)}`);
    }
  }
  if (typeof hoisted === 'string' || typeof applied === 'string') {
    if (hoisted === applied) s.sameError++;
    else {
      s.errorDiffers++;
      report(`hook:hoisted-applied-error-differs:${lang}`, `${label}: hoisted ${String(hoisted).slice(0, 200)} applied ${String(applied).slice(0, 200)}`);
    }
    return;
  }
  // The applied call's buffers end with the file's CommonJS references; the hoisted call writes none.
  hoisted = withRequireRows(hoisted, rel, lang, source, ref);
  if (ref !== source && EXTRACTORS[lang].reExportAsWritten?.(source) === true) {
    s.asWritten++;
    const h = kernel.decodeExtractBuffers(hoisted, rel, lang);
    restoreReExportSignatures(h, source);
    const a = kernel.decodeExtractBuffers(applied, rel, lang);
    const canon = (r) => JSON.stringify([r.nodes.map(canonNode), r.edges.map(canonEdge), r.unresolvedReferences.map(canonRef), r.errors]);
    if (canon(h) !== canon(a)) {
      s.restoreDiffers++;
      report(`hook:route-restore-differs-from-as-written:${lang}`, label);
    }
    return;
  }
  const js = lang === 'javascript' || lang === 'jsx';
  if (js && ref !== source && hoisted.arena.includes('_$')) s.handOff++;
  if (js && ref !== source && !sameKernelBuffers(hoisted, applied)) {
    // JavaScript reads as written (`readAsWritten`): given the hook's output
    // the kernel reads the stand-ins it parsed, applying the hook it reads
    // the file's own words, as the reference does. They differ where the
    // hoisted reading stored a stand-in, whole (the files the route handed to
    // the wasm extractor, storesStandIn) or cut by a text's length limit (a
    // signature's end, which the route did not see): the applied result must
    // then be the reference's.
    s.standInRead++;
    if (!hoisted.arena.includes('_$')) s.standInCut++;
    const a = kernel.decodeExtractBuffers(applied, rel, lang);
    if (!kernel.kernelWritesCommonJsRequires(lang)) a.unresolvedReferences.push(...commonJsRequireRefs(rel, source, lang));
    process.env.CODEGRAPH_KERNEL = '0';
    const r = extractFromSource(rel, source, lang);
    delete process.env.CODEGRAPH_KERNEL;
    const canon = (x) => JSON.stringify([x.nodes.map(canonNode), x.edges.map(canonEdge), x.unresolvedReferences.map(canonRef), x.errors]);
    if (canon(a) !== canon(r)) {
      s.standInDiffers++;
      report(`hook:read-as-written-differs:${lang}`, label);
    }
    return;
  }
  if (sameKernelBuffers(hoisted, applied)) s.buffersEqual++;
  else {
    s.buffersDiffer++;
    report(`hook:hoisted-applied-buffers-differ:${lang}`, label);
  }
}
const deferReasons = new Map();
let wasmTimeouts = 0;

for (const { file, lang: fileLang, root } of files) {
  // A theme JSON file is Liquid only in a theme (isShopifyLiquidJson).
  if (fileLang === 'liquid-json' && !isShopifyLiquidJson(path.relative(root, file).split(path.sep).join('/'), root)) continue;
  const extLang = fileLang === 'liquid-json' ? 'liquid' : fileLang;
  const written = fs.readFileSync(file, 'utf8');
  const rel = path.relative(ROOT, file);
  // --damage / --scramble: the file as written, then its damaged copies, then
  // its scrambled texts, each compared as a file. (The loop's body keeps the
  // indentation it had without the loop.)
  const seedPath = path.relative(root, file).split(path.sep).join('/');
  const rand = damage > 0 ? generatorFor(seedPath) : null;
  const srand = scramble > 0 ? generatorFor(`scramble:${seedPath}`) : null;
  const isDoc = DOC_EXTS.has(path.extname(file).toLowerCase()) || fileLang === 'liquid-json';
  const docStray = isDoc && DOC_STRAY.get(docKind(extLang));
  const tokens = scramble > 0 ? tokensOf(written, docStray) : null;
  for (let variant = 0; variant <= damage + scramble; variant++) {
  const source = variant === 0 ? written : variant <= damage ? damageText(written, rand, docStray) : scrambleText(tokens, srand);
  const label = variant === 0 ? rel : variant <= damage ? `${rel}#${variant}` : `${rel}#s${variant - damage}`;
  currentLabel = label;
  if (progressFile) fs.writeFileSync(progressFile, label);
  // `.h` resolves C vs C++ by content — the same call the indexer makes; so
  // does `.inc` (PHP vs Pascal, #2279 — a Pascal include is not a kernel file).
  const lang =
    extLang === 'detect' || extLang === 'javascript' || extLang === 'jsx' || path.extname(file).toLowerCase() === '.inc'
      ? detectLanguage(rel, source)
      : extLang;
  const cfml = CFML_FAMILY.has(lang);
  if (!KERNEL_LANGS.has(lang) && !cfml && !isDoc) continue;
  if (langFilter && !langFilter.has(lang) && !(cfml && [...CFML_FAMILY].some((l) => langFilter.has(l)))) continue;
  if (hooks) {
    // The hooks alone (see --hooks): a language's file whose hook the kernel applies.
    if (isDoc || !kernel.kernelAppliesPreParse(lang)) continue;
    processed++;
    compareHook(lang, rel, source, label);
    // An Objective-C++ file's split and its texts (a document of kind `objcpp`).
    if (lang === 'objc' && path.extname(file).toLowerCase() === '.mm') compareObjcppTexts(rel, source, label, false);
    continue;
  }
  processed++;

  delete process.env.CODEGRAPH_KERNEL; // kernel path on
  let kres;
  if (isDoc) {
    // A document: the engine's path with the route on. One kernel call reads
    // it whole; a deferral leaves it to the format's TypeScript extractor on
    // both arms, so it is counted by class and not compared.
    const kind = docKind(lang);
    const stats = docStats(kind);
    const callsBefore = documentCalls.get(kind) ?? 0;
    lastDocumentError = null;
    kres = extractFromSource(rel, source, lang);
    if ((documentCalls.get(kind) ?? 0) === callsBefore) {
      // The engine's one-slot defer memo holds the last text that deferred, and
      // a read does not clear it: a damaged copy that repeats one, with other
      // copies read in between, is answered without asking the kernel.
      if (lastDocument && lastDocument.rel === rel && lastDocument.source === source && lastDocument.error !== null) {
        lastDocumentError = lastDocument.error;
      } else {
        stats.notRouted++;
        kernelFailures.push(`${label} (${lang}): the document never reached the kernel (not routed)`);
        continue;
      }
    }
    if (lastDocumentError !== null && lastDocumentError.includes('defer:')) lastDocument = { rel, source, error: lastDocumentError };
    if (lastDocumentError !== null) {
      // A failure is already in kernelFailures (the wrapper's note).
      if (lastDocumentError.includes('defer:')) {
        deferred++;
        stats.deferred++;
        const reason = lastDocumentError.slice(lastDocumentError.indexOf('defer:') + 6).trim();
        // `<class>: …`, or the stack guard's and the arena budget's own messages.
        const cls = reason.startsWith('nesting too deep')
          ? 'nesting'
          : reason.startsWith('the walk passed its arena budget')
            ? 'arena-budget'
            : reason.split(':')[0];
        stats.byClass.set(cls, (stats.byClass.get(cls) ?? 0) + 1);
        deferReasons.set(reason, (deferReasons.get(reason) ?? 0) + 1);
        report(`document-deferred:${cls}`, label);
      }
      continue;
    }
    stats.read++;
    for (const [part, n] of Object.entries(documentParts(lang, source, rel))) stats.parts[part] = (stats.parts[part] ?? 0) + n;
  } else if (lang === 'objc' && path.extname(file).toLowerCase() === '.mm') {
    // The engine's path (see objcCalls), compared whole: a part the kernel
    // deferred is the wasm extractor's on both arms. (Counted apart from the
    // per-file deferrals below; the summary line reports them.)
    engineMm++;
    // With a binary that reads it whole (a document of kind `objcpp`): its
    // split and the texts of its reads first, then the document read or
    // deferred, by class (the deferred one is the reference's, parts and all).
    compareObjcppTexts(rel, source, label, true);
    const documentsBefore = documentCalls.get('objcpp') ?? 0;
    lastDocumentError = null;
    const before = { ...objcCalls };
    kres = extractFromSource(rel, source, lang);
    if ((documentCalls.get('objcpp') ?? 0) > documentsBefore) {
      if (lastDocumentError === null) objcppStats.documentsRead++;
      else if (lastDocumentError.includes('defer:')) {
        const cls = lastDocumentError.slice(lastDocumentError.indexOf('defer:') + 6).trim().split(':')[0];
        objcppStats.documentsDeferred.set(cls, (objcppStats.documentsDeferred.get(cls) ?? 0) + 1);
      }
    }
    const calls = objcCalls.calls - before.calls;
    if (calls > 0 && objcCalls.deferred - before.deferred === calls) {
      report('mm-objc-parts-all-deferred', rel);
    }
  } else {
    lastKernelError = null;
    // A C++ file asks the kernel for the methods its own macros define, as
    // extractFromSource does (`contractInfo().cppMacroMethods`).
    kres = kernel.tryKernelExtract(rel, source, lang, undefined, lang === 'cpp');
    // extractFromSource's own post-step for C++ (the methods a file's macros
    // define), which follows the kernel there as it follows the wasm walker,
    // where the kernel did not mint them itself.
    if (kres && lang === 'cpp' && !kernel.kernelMintedCppMacroMethods?.(kres)) {
      const preParse = EXTRACTORS.cpp?.preParse;
      appendCppMacroMethods(kres, rel, source, (text) => (preParse ? preParse(text, rel) : text));
    }
  }
  if (!kres) {
    // Expected: files with parse errors defer to wasm (parity by
    // construction — both arms run the same extractor). Counted, and
    // guarded below so a broken kernel can't silently defer everything.
    deferred++;
    report('kernel-deferred', label);
    const reason = lastKernelError === null
      ? '(no kernel error: a stand-in, or the engine path)'
      : lastKernelError.includes('defer:')
        ? lastKernelError.slice(lastKernelError.indexOf('defer:') + 6).trim()
        : `(not a deferral) ${lastKernelError.split('\n')[0]}`;
    deferReasons.set(reason, (deferReasons.get(reason) ?? 0) + 1);
    continue;
  }
  process.env.CODEGRAPH_KERNEL = '0'; // wasm path
  // languages/erlang.ts keeps a file's export set and last function in module
  // state keyed by its path, and reuses them when the next extraction has the
  // same path (a known quirk of the reference; the kernel reads each call
  // afresh). A damaged or scrambled copy is extracted under its file's path,
  // so another path's extraction comes first: the reference then reads the
  // copy as an index reads a file.
  if (lang === 'erlang') extractFromSource('kernel-parity/erlang-memo.erl', 'm() -> ok.\n', 'erlang');
  const wres = extractFromSource(rel, source, lang);
  delete process.env.CODEGRAPH_KERNEL;
  if (wres.errors.some((e) => /^Parse timed out after|ran past its/.test(e.message ?? ''))) wasmTimeouts++;
  // A file the kernel read from a tree with an error (the plain path; an
  // engine-path file's parts are not told apart). Such a file never reached
  // this compare before the kernel read trees with errors, and its result
  // carries the reference's parse warning (every file's errors are compared).
  const enginePath = cfml || isDoc || path.extname(file).toLowerCase() === '.mm';
  const errorTree = !enginePath && referenceHasError(lang, source, rel);
  if (isDoc) compared.documents++;
  else if (enginePath) compared.engine++;
  else if (errorTree) compared.errorTree++;
  else compared.clean++;

  totals.nodes += wres.nodes.length;
  totals.edges += wres.edges.length;
  totals.refs += wres.unresolvedReferences.length;

  let fileHasDiff = false;
  const tables = [
    ['node', wres.nodes.map(canonNode), kres.nodes.map(canonNode)],
    ['edge', wres.edges.map(canonEdge), kres.edges.map(canonEdge)],
    ['ref', wres.unresolvedReferences.map(canonRef), kres.unresolvedReferences.map(canonRef)],
  ];
  tables.push(['error', wres.errors.map((e) => JSON.stringify(e)), kres.errors.map((e) => JSON.stringify(e))]);
  for (const [table, wasm, kern] of tables) {
    const { onlyA, onlyB } = diffSets(wasm, kern);
    for (const x of onlyA) {
      fileHasDiff = true;
      const o = JSON.parse(x);
      report(`${table}:missing-in-kernel:${o.kind ?? ''}`, `${label}: ${x}`);
    }
    for (const x of onlyB) {
      fileHasDiff = true;
      const o = JSON.parse(x);
      report(`${table}:extra-in-kernel:${o.kind ?? ''}`, `${label}: ${x}`);
    }
    // ORDER matters too: identical multisets in a different emission order
    // change DB rowids, and resolution iterates refs in rowid order — the
    // full-index dump-diff would surface it as a downstream mystery. Catch it
    // here instead.
    if (onlyA.length === 0 && onlyB.length === 0) {
      for (let i = 0; i < wasm.length; i++) {
        if (wasm[i] !== kern[i]) {
          fileHasDiff = true;
          report(`${table}:order-mismatch`, `${label}: index ${i}: wasm=${wasm[i]} kernel=${kern[i]}`);
          break;
        }
      }
    }
  }
  if (fileHasDiff) {
    filesWithDiffs++;
    if (errorTree) compared.errorTreeDiffs++;
    if (listFiles) console.log(`DIFF ${label}`);
  } else {
    filesOk++;
  }
  }
}

if (hooks) {
  let worst = 0;
  console.log(`\n=== pre-parse hooks: ${processed} texts of a language whose hook the kernel applies` +
    (damage > 0 || scramble > 0 ? ` (${files.length} files, ${damage} damaged copies and ${scramble} scrambled texts each, seed ${seed})` : '') + ' ===');
  for (const [lang, s] of hookStats) {
    const rewrites = [...s.rewrites.entries()].map(([r, n]) => `${r} ${n}`).join(', ') || 'none';
    const deferredN = [...s.deferred.values()].reduce((a, b) => a + b, 0);
    console.log(`hook ${lang}: ${s.files} texts, ${s.changed} changed by the hook (${rewrites}), ${s.diffs} differences, ` +
      `${s.cheapMissed} missed by the cheap test, ${deferredN} deferred`);
    for (const [reason, n] of s.deferred) console.log(`    ${n}  ${reason}`);
    console.log(`hoisted = applied ${lang}: buffers equal ${s.buffersEqual}, differ ${s.buffersDiffer}; the same error ${s.sameError}, ` +
      `a different one ${s.errorDiffers}; re-exports read as written ${s.asWritten} (the route's restore differs on ${s.restoreDiffers})` +
      (s.standInRead > 0 || s.handOff > 0 ? `; the hoisted reading stores a \`_$\` (the route's hand-off to wasm) ${s.handOff}; hoisted and applied differ ${s.standInRead} (${s.standInCut} with a stand-in cut and no \`_$\` stored), read as written: differs from the reference on ${s.standInDiffers}` : ''));
    if (s.requireTexts > 0) {
      console.log(`commonjs ${lang}: ${s.requireTexts} texts, ${s.requireFiles} with references (${s.requireRefs} references), ` +
        `${s.requireDiffs} differences, ${s.requireCheapDiffs} first-test differences`);
    }
    if (s.macroTexts > 0) {
      console.log(`macro methods ${lang}: ${s.macroTexts} texts, ${s.macroCandidates} pass the first test, ${s.macroFiles} mint ` +
        `(${s.macroMinted} methods), ${s.macroDiffs} differences, ${s.macroCheapDiffs} first-test differences; asked = hoisted + reference: ` +
        `buffers equal ${s.macroBuffersEqual}, differ ${s.macroBuffersDiffer}`);
    }
    if (s.diffs + s.cheapMissed + s.buffersDiffer + s.errorDiffers + s.standInDiffers + s.requireDiffs + s.requireCheapDiffs > 0) worst = 1;
    if (s.macroDiffs + s.macroCheapDiffs + s.macroBuffersDiffer > 0) worst = 1;
    for (const [name, x] of s.steps ?? []) {
      console.log(`    step ${name}: ${x.texts} texts, ${x.changed} changed, ${x.diffs} differences${x.deferred ? `, ${x.deferred} not well-formed (deferred alike)` : ''}${x.illFormedInput ? `, ${x.illFormedInput} inputs with half a pair not compared` : ''}`);
      if (x.diffs > 0) worst = 1;
    }
  }
  if (objcppStats.files > 0) {
    console.log(`objcpp (.mm split): ${objcppStats.files} texts, ${objcppStats.split} split, ${objcppStats.splitDiffs} differences`);
    if (objcppStats.splitDiffs > 0) worst = 1;
  }
  console.log(`kernel failures (neither defer: nor timeout:): ${kernelFailures.length}`);
  for (const f of kernelFailures.slice(0, maxSamples)) console.log(`    ${f.length > 400 ? f.slice(0, 400) + '…' : f}`);
  for (const [cat, { count, samples }] of [...buckets.entries()].sort((a, b) => b[1].count - a[1].count)) {
    console.log(`--- ${cat}: ${count}`);
    for (const x of samples) console.log(`    ${x.length > 400 ? x.slice(0, 400) + '…' : x}`);
  }
  if (processed === 0) {
    console.error('no file of a language whose hook the kernel applies');
    process.exit(2);
  }
  if (kernelFailures.length > 0) worst = 1;
  process.exit(worst);
}

console.log(`\n=== kernel parity: ${filesOk}/${processed} files byte-parity` +
  ` (${filesWithDiffs} with diffs, ${deferred} deferred-to-wasm` +
  (engineMm > 0 ? `; ${engineMm} .mm on the engine path, ${objcCalls.deferred}/${objcCalls.calls} Objective-C kernel calls deferred` : '') +
  (cfmlParts() > 0
    ? `; CFML parts (deferred documents' and the parts count's) kernel calls deferred: cfscript ${cfmlCalls.cfscript.deferred}/${cfmlCalls.cfscript.calls}, cfquery ${cfmlCalls.cfquery.deferred}/${cfmlCalls.cfquery.calls}`
    : '') +
  `)` +
  ` | wasm totals: ${totals.nodes} nodes / ${totals.edges} edges / ${totals.refs} refs ===\n`);

console.log(
  `compared: ${compared.clean} on a clean tree, ${compared.errorTree} on a tree with an error ` +
    `(${compared.errorTreeDiffs} of them with diffs), ${compared.engine} on the engine path (.mm)` +
    (compared.documents > 0 ? `, ${compared.documents} documents` : '') +
    (damage > 0 || scramble > 0
      ? ` | ${files.length} files, ${damage} damaged copies and ${scramble} scrambled texts each, seed ${seed}`
      : '')
);
if (objcppStats.files > 0) {
  console.log(
    `objcpp (.mm read whole): ${objcppStats.files} texts, ${objcppStats.split} split, ${objcppStats.splitDiffs} split differences, ` +
      `${objcppStats.readsDiffs} read differences; documents read ${objcppStats.documentsRead}, deferred ` +
      `${[...objcppStats.documentsDeferred].map(([c, n]) => `${c} ${n}`).join(', ') || 'none'}`
  );
}
console.log(`deferred by reason: ${deferReasons.size === 0 ? 'none' : ''}`);
for (const [reason, n] of [...deferReasons.entries()].sort((a, b) => b[1] - a[1])) console.log(`    ${n}  ${reason}`);
for (const [format, s] of documentStats) {
  const classes = [...s.byClass.entries()].sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c} ${n}`).join(', ');
  console.log(
    `documents ${format}: ${s.read} read, ${s.deferred} deferred${classes ? ` (${classes})` : ''}` +
      `${s.notRouted ? `, ${s.notRouted} never reached the kernel` : ''}` +
      ` | parts of the documents read: ${Object.entries(s.parts).filter(([part, n]) => n !== 0 || part === 'typescript' || part === 'javascript').map(([part, n]) => `${part} ${n}`).join(', ') || 'none'}` +
      ` | documents a part deferred: ${[...s.byClass.entries()].filter(([c]) => c.startsWith('part-')).reduce((n, [, k]) => n + k, 0)}`
  );
}
console.log(`parse timeouts: kernel ${kernelTimeouts}, wasm ${wasmTimeouts}`);
console.log(`kernel failures (neither defer: nor timeout:): ${kernelFailures.length}`);
for (const f of kernelFailures.slice(0, maxSamples)) console.log(`    ${f.length > 400 ? f.slice(0, 400) + '…' : f}`);

const sorted = [...buckets.entries()].sort((a, b) => b[1].count - a[1].count);
for (const [cat, { count, samples }] of sorted) {
  console.log(`--- ${cat}: ${count}`);
  for (const s of samples) console.log(`    ${s.length > 400 ? s.slice(0, 400) + '…' : s}`);
}

// Deferrals are per-file parse-error routing (expected; rare for most
// languages, routine for macro-heavy C/C++ — see --max-deferral above). A
// rate past the threshold means the kernel is broken and hiding behind the
// fallback — fail loudly.
const deferralRate = Math.max(
  deferred / Math.max(processed, 1),
  // A CFML file's parts: a kernel that defers them all hides behind the engine path.
  cfmlDeferredParts() / Math.max(cfmlParts(), 1)
);
if (deferralRate > maxDeferral) {
  console.error(
    `deferral rate ${(deferralRate * 100).toFixed(1)}% exceeds ${(maxDeferral * 100).toFixed(0)}% — kernel likely broken`
  );
  process.exit(1);
}
// A format the kernel never read: every document deferred hides it behind the fallback.
for (const [format, s] of documentStats) {
  if (s.deferred > 0 && s.read === 0) {
    console.error(`documents ${format}: every one deferred (${s.deferred}) — the reader likely broken`);
    process.exit(1);
  }
}
if (kernelFailures.length > 0) {
  console.error(`${kernelFailures.length} kernel failure(s) — each is a finding`);
  process.exit(1);
}
// An Objective-C++ file's split or reads that differ is a finding before any result.
if (objcppStats.splitDiffs + objcppStats.readsDiffs > 0) process.exit(1);
process.exit(filesWithDiffs > 0 ? 1 : 0);
