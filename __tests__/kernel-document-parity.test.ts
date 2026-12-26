/**
 * Kernel↔reference parity for documents: template formats the native kernel
 * reads whole (docs/design/kernel-documents.md). Svelte first, then Vue, then CFML, then MyBatis
 * mapper XML (every `.xml` file, kind `mybatis`; one that is no mapper gives
 * its file node alone); then Delphi
 * forms (kind `dfm` in a `pascal` file, by the path), whose section pins the
 * form reader against DfmExtractor and the routing both ways: a form never
 * reaches the Pascal walker, and a Pascal source never reaches the form reader.
 *
 * A document is read by the kernel's own scan of the markup, each embedded
 * script handed to the TypeScript/JavaScript walker as a part, and the part's
 * result folded into the component, as svelte-extractor.ts does. The result
 * must be the SvelteExtractor's: nodes, edges and unresolved references as
 * full objects IN EMISSION ORDER, and the errors with their keys in order.
 *
 * Each class of deferral (the document goes to the TypeScript extractor) is
 * pinned on a text that reaches it, and the fallback's result is the
 * reference's. A part read alone (`debugPart`) is compared with `new
 * TreeSitterExtractor`, and each scanner the kernel ports (`debugDocument`)
 * with the function of sfc-script.ts it ports. CRLF and BOM variants are made
 * in memory, so no checkout can normalize them away.
 *
 * A CFML file (`.cfc`, `.cfm` language `cfml`, `.cfs` language `cfscript`)
 * is a document of kind `cfml`: the kernel's own tag walk (the tag grammar,
 * vendored), its re-parse loop for an unclosed `<cfscript>`, and its bare
 * script, `<cfscript>` bodies, `<cfquery>` bodies and tag expressions handed
 * to the cfscript walker as parts. Its reference is cfml-extractor.ts with
 * every part read by `new TreeSitterExtractor`, and the same checks apply.
 *
 * A Razor view or Blazor component (`.cshtml`, `.razor`) is read the same
 * way, as razor-extractor.ts reads it: its directives and component tags, each
 * `@code` / `@functions` / `@{` block's C# as a part wrapped in a class, each
 * `<script>`'s JavaScript or TypeScript as a part after its Razor is blanked
 * (razor-script.ts), and only the parts' references kept. Its scanners are
 * compared with the functions they port, its C# parts with `new
 * TreeSitterExtractor` on the wrapped text (sweep: `--lang razor`).
 *
 * The corpus sweep is scripts/kernel-parity.mjs (`--lang svelte`, `--lang vue`, `--lang cfml`). Skips when
 * no kernel binary is staged; CODEGRAPH_KERNEL_EXPECT=1 turns that into a
 * failure (kernel-scaffold.test.ts).
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';
import { SvelteExtractor } from '../src/extraction/svelte-extractor';
import { VueExtractor } from '../src/extraction/vue-extractor';
import { vueOptionsMembers } from '../src/extraction/vue-options-api';
import { vueTemplateCalls } from '../src/extraction/vue-template-calls';
import { AstroExtractor } from '../src/extraction/astro-extractor';
import { CfmlExtractor, isBareScriptCfml } from '../src/extraction/cfml-extractor';
import { MyBatisExtractor } from '../src/extraction/mybatis-extractor';
import { LiquidExtractor } from '../src/extraction/liquid-extractor';
import { DfmExtractor } from '../src/extraction/dfm-extractor';
import { RazorExtractor } from '../src/extraction/razor-extractor';
import { GodotResourceExtractor } from '../src/extraction/godot-resource-extractor';
import { blankRazorComments, blankRazorInScript } from '../src/extraction/razor-script';
import {
  sfcMarkupElements,
  sfcElementLineRanges,
  sfcBlockLineRanges,
  sfcScriptLanguage,
  isJavaScriptBlock,
  SFC_SCRIPT_ELEMENT,
  SFC_SCRIPT_OR_STYLE_ELEMENT,
} from '../src/extraction/sfc-script';
import { commonJsRequireRefs } from '../src/extraction/commonjs-requires';
import { EXTRACTORS } from '../src/extraction/languages';
import {
  getKernel,
  tryKernelExtract,
  tryKernelExtractRaw,
  kernelRoutes,
  resetKernelForTests,
  decodeExtractBuffers,
} from '../src/extraction/kernel';
import type { KernelModule } from '../src/extraction/kernel/loader';
import {
  KERNEL_ABI_VERSION,
  META,
  META_SIZE,
  NODE,
  NODE_ROW_SIZE,
  NONE,
  REF,
  REF_FLAG_FILE_PATH,
  REF_LANGUAGE_FILE,
  REF_LANGUAGE_IDS,
  REF_LANGUAGE_IDS_FROM,
  REF_ROW_SIZE,
} from '../src/extraction/kernel/layout';
import { LANGUAGES, NODE_KINDS, EDGE_KINDS } from '../src/types';
import type { ExtractionResult, Language } from '../src/types';

const KERNEL_PATH = path.join(
  __dirname,
  '..',
  'codegraph-kernel',
  'prebuilds',
  `${process.platform}-${process.arch}`,
  'codegraph-kernel.node'
);
const kernelBuilt = fs.existsSync(KERNEL_PATH);

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'kernel-parity');
const fixture = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
/** Every line ending CRLF, whatever the checkout wrote. */
const crlf = (text: string): string => text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
/** Every line ending LF, whatever the checkout wrote. */
const lf = (text: string): string => text.replace(/\r\n/g, '\n');

/** Full objects in emission order — only the wall-clock timestamp is dropped. */
function ordered(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[] } {
  return {
    nodes: result.nodes.map(({ updatedAt: _u, ...n }) => JSON.stringify(n, Object.keys(n).sort())),
    edges: result.edges.map((e) => JSON.stringify(e, Object.keys(e).sort())),
    refs: result.unresolvedReferences.map((r) => JSON.stringify(r, Object.keys(r).sort())),
  };
}

function expectSame(label: string, actual: ExtractionResult, expected: ExtractionResult): void {
  const a = ordered(actual);
  const e = ordered(expected);
  expect(a.nodes, `${label}: nodes`).toEqual(e.nodes);
  expect(a.edges, `${label}: edges`).toEqual(e.edges);
  expect(a.refs, `${label}: refs`).toEqual(e.refs);
  // The errors as written, keys in order.
  expect(JSON.stringify(actual.errors), `${label}: errors`).toBe(JSON.stringify(expected.errors));
}

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

/** A budget no test reaches by the clock (the timeout pin passes 0). */
const BUDGET_MS = 60_000;

/**
 * Inline texts: each shape the scan, the parts and the template passes meet.
 * Every one is read by the kernel (none defers) and equals the reference.
 */
const INLINE: Array<[string, string]> = [
  ['empty file', ''],
  ['markup alone', '<h1>{a()} {b.c(d)}</h1>\n<Comp />\n'],
  ['instance script, JavaScript', '<script>\n  let a = f();\n  function g() { return h(); }\n</script>\n<p>{g()}</p>\n'],
  ['instance script, TypeScript', '<script lang="ts">\n  let a: number = f();\n  export function g(x: string): void { h(x); }\n</script>\n<p>{g("x")}</p>\n'],
  ["lang='ts' and type=text/typescript", "<script lang='ts'>\n  const a = f();\n</script>\n<script type=\"text/typescript\" context=\"module\">\n  export const b = g();\n</script>\n"],
  ['module script, Svelte 4', '<script context="module">\n  export function load() { return fetchIt(); }\n</script>\n'],
  ['module script, Svelte 5', '<script module lang="ts">\n  export const k = make();\n</script>\n<script>\n  let v = use(k);\n</script>\n'],
  ['self-closing script', '<script src="x.js" />\n<div>{f()}</div>\n<script async src={assetUrl("/a.js")} />\n'],
  ['ld+json script', '<script type="application/ld+json">{"a": callNot()}</script>\n<p>{after()}</p>\n'],
  ['importmap and text/template', '<script type="importmap">{"imports": {}}</script>\n<script type="text/template"><b>{x()}</b></script>\n'],
  ['<script> in a string', '<p>{"<script>"} {g()}</p>\n<script>let a = h();</script>\n'],
  ['<script> in an expression', "{@html '<script>bad()</script>'}\n<script>const q = r();</script>\n"],
  ['<script> in a template literal', '{@html `<script>${x()}<\\/script>`}\n<script>\n  const q = r();\n</script>\n'],
  ['<script> in an attribute', '<div data-x="<script>a()</script>">{b()}</div>\n<script>let c = d();</script>\n'],
  ['<script> in a comment', '<!-- <script>a()</script> -->\n<script>let c = d();</script>\n'],
  ['unclosed script', '<script>\nlet a = f();\n<div>{g()}</div>\n'],
  ['unclosed expression', '<p>{a(</p>\n<script>let b = c();</script>\n'],
  ['runes', '<script>\n  let s = $state(0);\n  let d = $derived(s * 2);\n  $effect(() => tick(s));\n  let { p } = $props();\n  $inspect(s);\n  $host();\n</script>\n{$state(1)} {$derived(2)} {keep()}\n'],
  ['template call on the closing line', '<script>\n  let a = 1;\n</script>{after()} <Comp />\n<style>p { x: y }</style>{afterStyle()}\n'],
  ['component on the opening line', '<Before /><script>\n  let a = 1;\n</script>\n'],
  ['calls and components around covered lines', '<A>{a()}</A>\n<script>\n  const x = 1;\n</script>\n<B>{b()}</B>\n<style>\n  .x { color: red; }\n</style>\n<C>{c()}</C>\n'],
  ['block syntax', '{#if a(1)}{b()}{:else if c()}{d()}{/if}\n{#each xs as x (key(x))}{e(x)}{/each}\n{@render snip(1)}\n{@const z = f()}\n'],
  ['keywords and $ names', '{if(1)} {each(2)} {await(3)} {else(4)} {$store.get()} {_a$(1)} {a.$b(2)}\n'],
  ['non-BMP before calls', '<p>𝒳𝒳 {f()} 😀 <Comp/> {g()}</p>\n<script>\n  const s = "𝒳";\n  h(s);\n</script>\n'],
  ['generics attribute with >', '<script lang="ts" generics="T extends Record<string, unknown>">\n  export let item: T;\n  const k = keyOf(item);\n</script>\n'],
  ['two instance scripts', '<script>\n  let a = f();\n</script>\n<script>\n  let b = g();\n</script>\n'],
  ['empty and comment-only scripts', '<script>\n</script>\n<script lang="ts">// nothing\n</script>\n'],
  ['requires', '<script>\n  const a = require("./a");\n  const b = require(\'./b\');\n  const c = require("pkg");\n  // require("./commented")\n</script>\n'],
  ['import-equals', '<script lang="ts">\n  import a = require("./a");\n  const b = require("./b");\n</script>\n'],
  ['a part with a parse error (ASCII)', '<script lang="ts">\n  let a = ;\n  function f() { g(); }\n</script>\n<p>{f()}</p>\n'],
  ['a JavaScript part with a parse error (ASCII)', '<script>\n  function f( { g(); \n</script>\n'],
  ['style with braces and a component tag', '<style>\n  :global(<Comp>) { a: b }\n</style>\n<Real />\n'],
  ['uppercase script tag', '<SCRIPT>let a = f();</SCRIPT>\n<p>{g()}</p>\n'],
  ['script with spaces in the closing tag', '<script>\n  let a = f();\n</script   >\n<p>{g()}</p>\n'],
  ['scripts named like elements', '<scripts>{a()}</scripts>\n<script-x>{b()}</script-x>\n'],
  ['component name with $ and digits', '<Comp$ /> <A1_b /> <X.Y />\n'],
  ['one newline', '\n'],
  ['a line that is only {', '<p>\n{\n</p>\n<script>let a = f();</script>\n{g()}\n'],
  ['lone CR line ends', '<script>let a = f();\r</script>\r<p>{g()}</p>\r<Comp />'],
  ['U+2028 in script and markup', '<script>\n  let a = " "; f();  g();\n</script> <p>{h()}</p>\n'],
  ['non-BMP in the last line', '<script>let a = f();</script>\n<p>{g()} 𝒳𝒳</p>'],
];

/** Paths: the component is named from the last segment, `.svelte` taken off. */
const PATHS = ['src/lib/Card.svelte', 'src\\lib\\Win.svelte', 'Upper.SVELTE', 'noext', 'dir/'];

describe.skipIf(!kernelBuilt)('kernel document parity: Svelte', () => {
  let kernel: KernelModule;

  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['typescript', 'javascript', 'svelte']);
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    delete process.env.CODEGRAPH_KERNEL;
    delete process.env.CODEGRAPH_KERNEL_LANGS;
    resetKernelForTests();
    kernel = getKernel()!;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  /** The kernel reads `source` (no deferral) and its result is the reference's, alone and through extractFromSource. */
  function assertParity(filePath: string, source: string): ExtractionResult {
    // The kernel's own throw, not a fallback: a deferral would hide here.
    expect(() => kernel.extractDocument!(filePath, source, 'svelte', 'svelte', BUDGET_MS), `${filePath}: kernel read`).not.toThrow();
    const viaKernel = tryKernelExtract(filePath, source, 'svelte');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();
    const reference = new SvelteExtractor(filePath, source).extract();
    expectSame(filePath, viaKernel!, reference);

    const routed = extractFromSource(filePath, source, 'svelte');
    process.env.CODEGRAPH_KERNEL = '0';
    const unrouted = extractFromSource(filePath, source, 'svelte');
    delete process.env.CODEGRAPH_KERNEL;
    expectSame(`${filePath} (extractFromSource)`, routed, unrouted);
    return viaKernel!;
  }

  /** The `defer:` message the kernel gives for `source`. */
  function deferral(filePath: string, source: string, budgetMs = BUDGET_MS): string {
    try {
      kernel.extractDocument!(filePath, source, 'svelte', 'svelte', budgetMs);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    return '(read)';
  }

  /** The deferred document's result through extractFromSource is the reference's. */
  function assertFallback(filePath: string, source: string): void {
    expect(tryKernelExtract(filePath, source, 'svelte'), `${filePath} defers`).toBeNull();
    const routed = extractFromSource(filePath, source, 'svelte');
    expectSame(`${filePath} (fallback)`, routed, new SvelteExtractor(filePath, source).extract());
  }

  describe('fixtures', () => {
    for (const name of ['torture.svelte', 'torture-js.svelte']) {
      it(`${name}: every branch, as written, CRLF and BOM`, () => {
        const text = lf(fixture(name));
        const result = assertParity(`src/routes/${name}`, text);
        assertParity(`src/routes/crlf-${name}`, crlf(text));
        assertParity(`src/routes/bom-${name}`, '﻿' + text);
        expect(result.nodes.length).toBeGreaterThan(5);
      });
    }

    it('torture.svelte: the quirks the reference has, pinned on the kernel', () => {
      const filePath = 'src/routes/torture.svelte';
      const text = lf(fixture('torture.svelte'));
      const result = assertParity(filePath, text);
      const lineOf = (needle: string): number => text.split('\n').findIndex((l) => l.includes(needle)) + 1;
      const names = result.unresolvedReferences.map((r) => r.referenceName);
      const component = result.nodes.find((n) => n.kind === 'component')!;
      expect(component.name).toBe('torture');
      // A rune is filtered everywhere, the template's `{$state(1)}` gives `state` (\b before `$`).
      expect(names).not.toContain('$state');
      expect(names).toContain('state');
      // A component tag in the markup; none in a comment, a string or a style.
      expect(names).toContain('Footer');
      expect(names).toContain('Trailing');
      expect(names).not.toContain('notAScript');
      expect(names).not.toContain('inside');
      // A top-level constant's call is the component's; a method's stays its own.
      const format = result.unresolvedReferences.find((r) => r.referenceName === 'format' && r.line === lineOf('const label = format'));
      expect(format?.fromNodeId).toBe(component.id);
      const clamp = result.unresolvedReferences.find((r) => r.referenceName === 'clamp');
      expect(clamp?.fromNodeId).not.toBe(component.id);
      // A require from a part is the file's, and the fold gives it the document's language.
      const helper = result.unresolvedReferences.find((r) => r.referenceName === './helper');
      expect(helper?.fromNodeId).toBe(`file:${filePath}`);
      expect(helper?.language).toBe('svelte');
      expect(result.unresolvedReferences.some((r) => r.referenceName === './legacy')).toBe(false);
      // Template references carry the document's language.
      expect(result.unresolvedReferences.find((r) => r.referenceName === 'Footer')?.language).toBe('svelte');
    });
  });

  describe('inline texts', () => {
    for (const [label, text] of INLINE) {
      it(label, () => {
        assertParity('src/lib/Inline.svelte', text);
        assertParity('src/lib/InlineCrlf.svelte', crlf(text));
        assertParity('src/lib/InlineBom.svelte', '﻿' + text);
      });
    }

    it('paths name the component as the reference does', () => {
      const text = '<script>let a = f();</script>\n<p>{g()}</p>\n';
      for (const p of PATHS) assertParity(p, text);
    });
  });

  describe('deferral classes', () => {
    it('part-deferred: a part whose walker defers (an error outside ASCII)', () => {
      const text = '<script lang="ts">\n  let a = ;\n  const é = g();\n</script>\n<p>{f()}</p>\n';
      expect(deferral('src/D.svelte', text)).toMatch(/^defer: part-deferred: a typescript part's walker deferred/);
      assertFallback('src/D.svelte', text);
    });

    it('part-timeout: a part that parses past the deadline', () => {
      const body = 'export function f() { return g(1, 2, 3); }\n'.repeat(20_000);
      const text = `<script lang="ts">\n${body}</script>\n`;
      expect(deferral('src/T.svelte', text, 0)).toMatch(/^defer: part-timeout: a typescript part ran past the document's parse budget \(timeout:/);
    });

    it("a part JavaScript's preParse may change is read as written on the tree of the text it writes (was part-preparse)", () => {
      // The kernel applies JavaScript's hook itself (`mayHoldJsx` was the
      // deferral's test): no part defers for its hook any more.
      const cases = [
        '<script>\n  const a = "</b>";\n</script>\n',
        '<script>\n  export const banner = <div class="b" for="x">{f()}</div>;\n  const m = require("./m");\n</script>\n<p>{g()}</p>\n',
      ];
      for (const [i, text] of cases.entries()) {
        expect(deferral(`src/P${i}.svelte`, text)).toBe('(read)');
        assertParity(`src/P${i}.svelte`, text);
      }
    });

    it("a part TypeScript's preParse changes is read from the text it writes (was part-preparse)", () => {
      // The kernel applies TypeScript's hook itself: each text that deferred for
      // `EXPORT_TYPE_STAR_HINT` and `VARIANCE_HINT` is read, at parity, the
      // re-export's statement as written.
      const cases = [
        '<script lang="ts">\n  export type * from "./x";\n</script>\n',
        '<script lang="ts">\n  type F<in T> = (x: T) => void;\n</script>\n',
      ];
      for (const [i, text] of cases.entries()) {
        expect(deferral(`src/P${i}.svelte`, text)).toBe('(read)');
        assertParity(`src/P${i}.svelte`, text);
      }
      const star = assertParity('src/P0.svelte', cases[0]!);
      expect(star.nodes.filter((n) => n.kind === 'import').map((n) => n.signature)).toEqual(['export type * from "./x";']);
    });

    it("blankFlowSyntax, by the document's path: read from the text it writes (was part-preparse)", () => {
      // A file is a Svelte document by its language, and a project may map any
      // extension to it: a TypeScript part under a path that blankFlowSyntax's
      // pattern matches is blanked by the reference when it carries `@flow`,
      // and by the kernel, with the document's path.
      const flow =
        '<script lang="ts">\n// @flow\nconst a: ?string = f();\ntype T = {| a: number |};\n' +
        'export function g(x: ?number) { return h(x); }\n</script>\n<p>{k()}</p>\n';
      for (const p of ['src/x.js', 'src/x.jsx', 'src/x.mjs', 'src/x.cjs']) {
        expect(deferral(p, flow), p).toBe('(read)');
        assertParity(p, flow);
      }
      for (const p of ['src/x.JS', 'src/x.ts', 'src/x.svelte']) assertParity(p, flow);
      // JavaScript's hook reads no path.
      const js = '<script>\n// @flow\nconst a = f();\nexport function g(x) { return h(x); }\n</script>\n<p>{k()}</p>\n';
      assertParity('src/y.js', js);
    });

    it('scan-budget: a construct the reference rescans', () => {
      // A string that never closes, then an escaped quote after an escaped
      // quote: each quote rescans the line to its end, in the reference too.
      const heavy = `<p>{"${'\\"'.repeat(4000)}</p>\n<script>let a = f();</script>\n`;
      expect(deferral('src/S.svelte', heavy)).toMatch(/^defer: scan-budget: the markup scan passed its work budget/);
      assertFallback('src/S.svelte', heavy);
    });

    it('the guards: a part nested past the walker', () => {
      const text = `<script>\n  let a = ${'('.repeat(100_000)}1${')'.repeat(100_000)};\n</script>\n`;
      // The document runs under the walkers' own guards: their message, not a part's.
      expect(deferral('src/G.svelte', text)).toMatch(/^defer: nesting too deep for the native walker/);
      assertFallback('src/G.svelte', text);
    });

    // part-errors (a part's walker wrote an error the document cannot read as
    // values) has no text that reaches it, as no walker writes one: the Rust
    // unit test `a_part_error_is_read_or_defers` (codegraph-kernel/src/doc/parts.rs) pins it.
  });

  describe('parts read alone', () => {
    const blocks = (): Array<[string, string, Language]> => {
      const out: Array<[string, string, Language]> = [];
      const texts = [lf(fixture('torture.svelte')), lf(fixture('torture-js.svelte')), ...INLINE.map(([, t]) => t)];
      for (const text of texts) {
        for (const element of sfcMarkupElements(text, 'svelte')) {
          if (element.tag !== 'script' || element.content === undefined || !isJavaScriptBlock(element.attrs)) continue;
          const language = sfcScriptLanguage(element.attrs, 'svelte');
          out.push([element.content, element.attrs, language]);
        }
      }
      return out;
    };

    it('each script block equals new TreeSitterExtractor', () => {
      const all = blocks();
      expect(all.length).toBeGreaterThan(30);
      let read = 0;
      for (const [content, , language] of all) {
        for (const text of [content, crlf(content)]) {
          let buffers;
          try {
            buffers = kernel.debugPart!('src/Part.svelte', text, language, BUDGET_MS);
          } catch (err) {
            // A part the document would defer: only the classes above.
            expect(String(err)).toMatch(/defer: part-(deferred|preparse|timeout|errors)/);
            continue;
          }
          read++;
          const viaKernel = decodeExtractBuffers(buffers, 'src/Part.svelte', language);
          const reference = new TreeSitterExtractor('src/Part.svelte', text, language).extract();
          expectSame(`part (${language})`, viaKernel, reference);
        }
      }
      expect(read).toBeGreaterThan(50);
    });

    it("the reference row carries a require's own language (ABI 3)", () => {
      const part = 'const a = require("./a");\nf();\n';
      for (const [language, written] of [['typescript', 'typescript'], ['javascript', 'javascript']] as const) {
        // Decoded as another language: the require keeps its own; the walker's references carry none.
        const decoded = decodeExtractBuffers(kernel.debugPart!('src/Part.svelte', part, language, BUDGET_MS), 'src/Part.svelte', 'svelte');
        const require = decoded.unresolvedReferences.find((r) => r.referenceName === './a');
        expect(require?.language).toBe(written);
        expect(require?.filePath).toBe('src/Part.svelte');
        expect(decoded.unresolvedReferences.find((r) => r.referenceName === 'f')).toBeDefined();
        expect(decoded.unresolvedReferences.find((r) => r.referenceName === 'f')?.language).toBeUndefined();
      }
    });
  });

  describe('scanners', () => {
    const texts = (): string[] => [
      lf(fixture('torture.svelte')),
      lf(fixture('torture-js.svelte')),
      ...INLINE.map(([, t]) => t),
      '---\nconst a = 1;\n---\n<script>let b = 2;</script>\n<p>{`<script>`}</p>\n',
      '<script a/b>x</script><script/><script\n/>\n<style\tlang="scss">a{}</style >\n<script>no end',
    ];

    it('markupElements and elementLineRanges equal sfc-script.ts, Svelte and Astro', () => {
      for (const text of texts()) {
        for (const host of ['svelte', 'astro'] as const) {
          const reference = sfcMarkupElements(text, host);
          const viaKernel = JSON.parse(kernel.debugDocument!('markupElements', text, host)) as unknown[];
          expect(viaKernel, `${host}: ${JSON.stringify(text.slice(0, 40))}`).toEqual(reference.map((e) => ({ ...e })));
          expect(JSON.parse(kernel.debugDocument!('elementLineRanges', text, host))).toEqual(sfcElementLineRanges(text, reference));
        }
        for (const t of [text, crlf(text)]) {
          expect(JSON.parse(kernel.debugDocument!('blockLineRanges', t, ''))).toEqual(sfcBlockLineRanges(t));
        }
      }
    });

    it('the script element patterns equal their regexes', () => {
      for (const text of texts()) {
        const scripts = [...text.matchAll(new RegExp(SFC_SCRIPT_ELEMENT))].map((m) => ({
          index: m.index,
          match: m[0],
          tag: 'script',
          attrs: m[1] ?? null,
          content: m.groups?.content ?? null,
        }));
        expect(JSON.parse(kernel.debugDocument!('scriptElements', text, ''))).toEqual(scripts);
        const both = [...text.matchAll(new RegExp(SFC_SCRIPT_OR_STYLE_ELEMENT))].map((m) => ({
          index: m.index,
          match: m[0],
          tag: m[1],
          attrs: m[2] ?? null,
        }));
        const viaKernel = (JSON.parse(kernel.debugDocument!('scriptOrStyleElements', text, '')) as Array<Record<string, unknown>>).map(
          ({ content: _c, ...rest }) => rest
        );
        expect(viaKernel).toEqual(both);
      }
    });

    it('attributes: isJavaScriptBlock and the script language', () => {
      const attrs = [
        '', ' lang="ts"', " lang='ts'", ' lang=ts', ' lang="typescript"', ' lang="tsx"', ' lang="jsx"', ' lang="js"',
        ' type="module"', ' type="text/javascript"', ' type="application/ld+json"', ' type="importmap"',
        ' type="text/babel"', ' type="ts"', ' type="text/partytown"', ' TYPE="Module"', ' type=""', ' type',
        ' context="module" lang="ts"', ' module', ' data-type="json"', ' type="text/typescript"', ' lang="TS"',
        ' type="é"', ' generics="T extends Record<string, unknown>" lang="ts"',
      ];
      for (const a of attrs) {
        expect(JSON.parse(kernel.debugDocument!('isJavaScriptBlock', a, '')), a).toBe(isJavaScriptBlock(a));
        expect(JSON.parse(kernel.debugDocument!('scriptLanguage', a, 'svelte')), a).toBe(sfcScriptLanguage(a, 'svelte'));
        expect(JSON.parse(kernel.debugDocument!('scriptLanguage', a, 'vue')), a).toBe(sfcScriptLanguage(a, 'vue'));
      }
    });

    it("a part's hooks: no hook named means preParse leaves the part as it is", () => {
      const parts = [
        'let a = 1;', 'export type * from "./x";', 'export type *as ns from "./x";', 'type F<in T> = T;',
        'f(a, in b)', 'f(a, inb)', 'class A<out T> {}', 'const a = "</b>";', 'const a = <b />;', 'x = 1 / 2 > 3;',
        'for (const k in o) {}', 'let a = b <c, in_d>;',
        '// @flow\nconst a: ?string = f();\ntype T = {| a: number |};\n', '/* @flow */\nopaque type A = string;\n',
        '// @noflow\nconst a: ?string = f();\n', 'const a: ?string = f(); // @flow\n',
      ];
      // The document's path is the part's (`new TreeSitterExtractor(documentPath, …)`): every kind of path.
      const paths = [
        'src/Part.svelte', 'src/x.js', 'src/x.jsx', 'src/x.mjs', 'src/x.cjs', 'src/x.JS', 'src/x.ts', 'src/x.d.ts',
        'src/x.test.svelte', 'src/x.js.svelte', '',
      ];
      for (const part of parts) {
        for (const language of ['typescript', 'tsx', 'javascript', 'jsx'] as const) {
          for (const p of paths) {
            const hook = JSON.parse(kernel.debugDocument!('preParseHook', part, `${language}\n${p}`)) as string | null;
            const pre = EXTRACTORS[language]?.preParse?.(part, p || undefined) ?? part;
            // The kernel applies TypeScript's and JavaScript's hooks itself: no
            // part defers for one, and the text it writes is the reference's.
            expect(hook, `${language} ${p}: ${part}`).toBeNull();
            expect(kernel.debugPreParse!(language, p, part) ?? part, `${language} ${p}: ${part}`).toBe(pre);
          }
        }
      }
      expect(JSON.parse(kernel.debugDocument!('preParseHook', 'f(a, in b)', 'typescript'))).toBeNull();
      expect(kernel.debugPreParse!('typescript', '', 'f(a, in b)') ?? 'f(a, in b)').toBe(EXTRACTORS.typescript!.preParse!('f(a, in b)', undefined));
      expect(JSON.parse(kernel.debugDocument!('preParseHook', 'f(a, inb)', 'typescript'))).toBeNull();
      expect(JSON.parse(kernel.debugDocument!('preParseHook', 'let a = 1;', 'typescript\nsrc/x.js'))).toBeNull();
      expect(kernel.debugPreParse!('typescript', 'src/x.js', 'let a = 1;')).toBeNull();
      expect(JSON.parse(kernel.debugDocument!('preParseHook', 'let a = 1;', 'javascript\nsrc/x.js'))).toBeNull();
    });

    it("a part's require references equal commonJsRequireRefs", () => {
      const parts = [
        'const a = require("./a");\nconst b = require(\'../b\');\nconst c = require(`#c`);\n',
        'const x = require("pkg");\nconst y = require("./a");\nconst z = require("./a");\n',
        '// require("./commented")\n/* require("./block") */\nconst s = "require(\'./in-string\')";\n',
        'import a = require("./a");\nimport type b = require("./b");\nconst c = require("./c");\n',
        'obj.require("./member");\n$require("./dollar");\n_require("./under");\n require ( "./spaced" ) ;\n',
        'const 𝒳 = require("./after-astral");\r\nconst y = require("@/alias");\r\nrequire("~/home");\n',
      ];
      for (const part of parts) {
        for (const language of ['typescript', 'javascript', 'tsx', 'jsx'] as const) {
          const reference = commonJsRequireRefs('f', part, language).map((r) => ({
            referenceName: r.referenceName,
            line: r.line,
            column: r.column,
          }));
          expect(JSON.parse(kernel.debugDocument!('commonJsRequireRefs', part, language)), `${language}: ${part}`).toEqual(reference);
        }
      }
    });

    it('basename equals path.basename', () => {
      for (const p of ['a/b/c.svelte', 'c.svelte', 'a/b/', '/', '', 'a\\b\\c.svelte', 'a//b']) {
        expect(JSON.parse(kernel.debugDocument!('basename', p, '')), p).toBe(path.basename(p));
      }
    });
  });

  describe('routing', () => {
    const text = '<script>let a = f();</script>\n<p>{g()}</p>\n';

    it('Svelte is routed by default, and the contract lists it as a document', () => {
      expect(kernelRoutes('svelte')).toBe(true);
      const info = kernel.contractInfo();
      expect(info.documents).toContain('svelte');
      expect(info.languages).not.toContain('svelte');
      expect(tryKernelExtract('src/R.svelte', text, 'svelte')).not.toBeNull();
    });

    it('the kill switch keeps the TypeScript path, alone and with CODEGRAPH_KERNEL_LANGS=all', () => {
      process.env.CODEGRAPH_KERNEL = '0';
      expect(kernelRoutes('svelte')).toBe(false);
      expect(tryKernelExtract('src/R.svelte', text, 'svelte')).toBeNull();
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      expect(kernelRoutes('svelte')).toBe(false);
      expect(tryKernelExtract('src/R.svelte', text, 'svelte')).toBeNull();
    });

    it('CODEGRAPH_KERNEL_LANGS routes it by name', () => {
      process.env.CODEGRAPH_KERNEL_LANGS = 'svelte';
      expect(kernelRoutes('svelte')).toBe(true);
      process.env.CODEGRAPH_KERNEL_LANGS = 'typescript,javascript';
      expect(kernelRoutes('svelte')).toBe(false);
      expect(tryKernelExtract('src/R.svelte', text, 'svelte')).toBeNull();
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      expect(kernelRoutes('svelte')).toBe(true);
    });

    it('a binary whose contract lists no documents keeps the TypeScript path', () => {
      const mod = kernel as unknown as { contractInfo: () => Record<string, unknown> };
      const original = mod.contractInfo;
      try {
        mod.contractInfo = () => {
          const info = original.call(kernel);
          delete info.documents;
          return info;
        };
        resetKernelForTests();
        expect(getKernel()).not.toBeNull();
        expect(kernelRoutes('svelte')).toBe(false);
        expect(tryKernelExtract('src/R.svelte', text, 'svelte')).toBeNull();
        expectSame('older contract', extractFromSource('src/R.svelte', text, 'svelte'), new SvelteExtractor('src/R.svelte', text).extract());
      } finally {
        mod.contractInfo = original;
        resetKernelForTests();
      }
      expect(kernelRoutes('svelte')).toBe(true);
    });

    it('the undecoded fast path decodes to the decoded result', () => {
      for (const t of [lf(fixture('torture.svelte')), lf(fixture('torture-js.svelte')), text]) {
        const raw = tryKernelExtractRaw('src/Fast.svelte', t, 'svelte');
        expect(raw).not.toBeNull();
        const decoded = decodeExtractBuffers(raw!.buffers as Parameters<typeof decodeExtractBuffers>[0], 'src/Fast.svelte', 'svelte');
        const viaKernel = tryKernelExtract('src/Fast.svelte', t, 'svelte')!;
        expectSame('fast path', decoded, viaKernel);
        expect(raw!.errors).toEqual(viaKernel.errors);
        // The worker adds nothing read beside the tables for a document.
        expect(commonJsRequireRefs('src/Fast.svelte', t, 'svelte')).toEqual([]);
      }
    });
  });

  describe('a panic', () => {
    it('inside a document is that file\'s error, and the next file is read', () => {
      const text = '<script>let a = f();</script>\n<p>{g()}</p>\n';
      expect(() => kernel.debugDocumentPanic!(text, BUDGET_MS)).toThrow(/kernel panic/);
      expect(() => kernel.extractDocument!('src/Next.svelte', text, 'svelte', 'svelte', BUDGET_MS)).not.toThrow();
      assertParity('src/Next.svelte', text);
    });
  });

  describe('the entry', () => {
    it('takes a kind and a language: the contract lists kinds, and a kind it does not read is an error, not a deferral', () => {
      const info = kernel.contractInfo();
      expect(info.documents).toEqual(['svelte', 'vue', 'astro', 'cfml', 'mybatis', 'liquid', 'dfm', 'razor', 'objcpp', 'godot_resource']);
      expect(info.refLanguages).toEqual([...REF_LANGUAGE_IDS]);
      // A Delphi form is read now (kind `dfm` in a `pascal` file); the same kind in another language is not.
      expect(() => kernel.extractDocument!('a.dfm', 'object A: TA end', 'dfm', 'svelte', BUDGET_MS)).toThrow(/reads no document of kind dfm in a svelte file/);
      for (const text of ['object A: TA end', '']) {
        expectSame(
          `a.dfm ${JSON.stringify(text)}`,
          decodeExtractBuffers(kernel.extractDocument!('a.dfm', text, 'dfm', 'pascal', BUDGET_MS), 'a.dfm', 'pascal'),
          new DfmExtractor('a.dfm', text).extract()
        );
      }
      expect(() => kernel.extractDocument!('a.svelte', '<p/>', 'svelte', 'vue', BUDGET_MS)).toThrow(/reads no document/);
      let message = '';
      try {
        kernel.extractDocument!('a.dfm', '', 'dfm', 'svelte', BUDGET_MS);
      } catch (err) {
        message = String(err);
      }
      expect(message).toMatch(/reads no document of kind dfm in a svelte file/);
      expect(message).not.toMatch(/defer:/);
    });
  });
});

/**
 * Inline Vue texts: each shape the script blocks, the Options API members,
 * the template's component tags and its calls meet. Every one is read by the
 * kernel (none defers) and equals the reference.
 */
const VUE_INLINE: Array<[string, string]> = [
  ['empty file', ''],
  ['template alone', '<template>\n  <div @click="go(1)">{{ a.b(c) }}</div>\n  <MyComp /><my-comp/>\n</template>\n'],
  ['script, JavaScript', '<script>\nexport default {\n  methods: { a() { f() } },\n}\n</script>\n<template><p>{{ a() }}</p></template>\n'],
  ['script, TypeScript', '<script lang="ts">\nexport default defineComponent({\n  setup() { return { x: f() } },\n})\n</script>\n'],
  ['script setup, TypeScript', '<script setup lang="ts">\nconst a = f()\nfunction g(x: string) { h(x) }\n</script>\n<template><p @click="g(\'x\')">{{ a }}</p></template>\n'],
  ['script setup with a normal script', '<script>\nexport default { name: "X" }\n</script>\n<script setup>\nconst a = f()\n</script>\n'],
  ['setup words', '<script data-setup>\nexport default { methods: { a() {} } }\n</script>\n<script setups>\nexport default { methods: { b() {} } }\n</script>\n<template>{{ a() }} {{ b() }}</template>\n'],
  ["lang='ts', lang=tsx and lang=jsx", "<script lang='ts'>\nconst a = f()\n</script>\n<script lang=\"tsx\">\nconst b = g()\n</script>\n<script lang=\"jsx\">\nconst c = h()\n</script>\n"],
  ['self-closing script', '<script src="./x.js" />\n<template><div>{{ f() }}</div></template>\n<script>\nconst a = g()\n</script>\n'],
  ['script type attributes are not tested', '<script type="application/ld+json">{"a": callIt()}</script>\n<template><p>{{ after() }}</p></template>\n'],
  ['two options objects and defineNuxtComponent', '<script>\nexport default defineNuxtComponent({\n  asyncData() { return load() },\n  head() { return meta() },\n  methods: { m() { n() } },\n})\n</script>\n'],
  ['Vue.extend and Vue.component', "<script>\nexport default Vue.extend({ created() { a() } })\n</script>\n<script>\nexport default Vue.component('x-y', { mounted() { b() } })\n</script>\n"],
  ['members of every shape', "<script>\nexport default {\n  data: function () { return {} },\n  render: h => h(App),\n  setup: async (p) => use(p),\n  fetch: 1,\n  methods: {\n    async a() { f1() },\n    get b() { return f2() },\n    set c(v) { f3(v) },\n    *d() { f4() },\n    'e-f'() { f5() },\n    [g]() { f6() },\n    ...spread,\n    h: async x => f7(x),\n    i: function () { f8() },\n    j: notAFunction,\n  },\n  computed: { k: { get() { return f9() } }, l: 'm' },\n  watch: { n: { handler() { f10() } }, o: 'p' },\n}\n</script>\n"],
  ['members with comments and strings', "<script>\nexport default {\n  // methods: { fake() {} },\n  /* data() {} */\n  methods: {\n    a() { return '}' + \"{\" + `${b({})}` }, // c() {}\n    d() { /* } */ e() },\n  },\n}\n</script>\n"],
  ['a member spanning lines, nested members', "<script>\nexport default {\n  computed: {\n    total: {\n      get() {\n        return sum(this.rows)\n      },\n      set(v) {\n        assign(v)\n      },\n    },\n  },\n}\n</script>\n<template><p>{{ total() }}</p></template>\n"],
  ['own methods called from the template', '<template>\n  <button @click="save(form)">{{ save }}</button>\n  <p>{{ this.save() }} {{ api.save() }} {{ save2() }}</p>\n</template>\n<script>\nexport default { methods: { save(f) { api.save(f) }, save2() {} } }\n</script>\n'],
  ['the last method of a name wins', '<script>\nexport default { methods: { a() {} } }\n</script>\n<script>\nexport default { methods: { a() {} } }\n</script>\n<template><p>{{ a() }}</p></template>\n'],
  ['component tags', '<template>\n  <Foo/><foo-bar></foo-bar><foo/><A1_b /><Comp-Name/><a-b-/><x--y/><-x/><1a/>\n  <Transition/><transition-group/><keep-alive/><KeepAlive/><Suspense/><Teleport/><component/><Component/><slot/><Slot/>\n</template>\n'],
  ['component tags on covered lines', '<template><Before/></template><script>\nconst a = 1\n</script><After/>\n<style>\n.a { <Fake/> }\n</style>\n<Last/>\n'],
  ['template calls of every shape', '<template>\n  <p :a="f(1)" v-bind:b="g.h(2)" @c="i" v-on:d="j($event)" #e="{ k }" v-slot:f="l">\n    {{ m?.n?.(o) }} {{ new P(q()) }} {{ r[s]() }} {{ (t)() }} {{ u.v.w(x) }}\n    {{ y => z(y) }} {{ function (aa) { return bb(aa) } }} {{ { cc() { dd() } } }}\n    {{ ee`tag` }} {{ ff(`${gg()}`) }} {{ /hh(i)/.test(jj) }} {{ 1.5.toFixed(2) }} {{ kk ? ll() : mm() }}\n  </p>\n</template>\n'],
  ['v-for, slot props, v-pre', '<template>\n  <li v-for="(a, i) in f(b)" :x="a(1) + i()">{{ a.b() }} {{ g(a) }}</li>\n  <li v-for="c of h()">{{ c() }}</li>\n  <x v-slot="{ d, e: [f2] }">{{ d() }} {{ f2() }} {{ e() }}</x>\n  <pre v-pre>{{ raw() }}<b>{{ raw2() }}</b></pre>{{ after() }}\n</template>\n'],
  ['globals and keywords', '<template>{{ Math.max(1) }} {{ JSON.parse(a) }} {{ console.log(b) }} {{ parseInt(c) }} {{ Infinity() }} {{ typeof d() }} {{ this.e() }} {{ if(1) }}</template>\n'],
  ['nested templates and a non-HTML root', '<template>\n  <template v-if="a()"><template #x>{{ b() }}</template></template>\n  {{ c() }}\n</template>\n<template lang="pug">\n  p {{ notRead() }}\n</template>\n'],
  ['a pug root template', '<template lang="pug">\np {{ notRead() }}\n</template>\n'],
  ['a self-closing root template', '<template/>\n<p>{{ outside() }}</p>\n'],
  ['comments, script and style in the template', '<template>\n  <!-- {{ hidden() }} <Hidden/> -->\n  <p>{{ shown() }}</p>\n</template>\n<script>\nconst x = "{{ notTemplate() }}"\n</script>\n<style>\np::after { content: "{{ no() }}" }\n</style>\n'],
  ['unclosed mustache and attribute', '<template>\n  <p :a="f(1>{{ g( </p>\n  {{ h() }}\n</template>\n'],
  ['unclosed template', '<template>\n  <p>{{ f() }}</p>\n'],
  ['void elements and closing by lowercased name', '<template>\n  <Ul v-for="x in xs"><li>{{ x() }}</li></UL>{{ x() }}\n  <input v-for="y in ys">{{ y() }}<br>{{ z() }}\n</template>\n'],
  ['requires', '<script>\nconst a = require("./a")\nconst b = require(\'./b\')\nconst c = require("pkg")\n// require("./commented")\n</script>\n'],
  ['a part with a parse error (ASCII)', '<script lang="ts">\n  let a = ;\n  function f() { g(); }\n</script>\n<template><p>{{ f() }}</p></template>\n'],
  ['non-BMP before calls', '<template>\n  <p>𝒳𝒳 {{ f() }} 😀 <Comp/> {{ g() }}</p>\n</template>\n<script>\nconst s = "𝒳"\nh(s)\n</script>\n'],
  ['script tag on one line with markup', '<Before/><script>export default { methods: { a() { b() } } }</script><After/>{{ c() }}\n'],
  ['uppercase script tag', '<SCRIPT>let a = f()</SCRIPT>\n<template>{{ g() }}</template>\n'],
  ['script with spaces in the closing tag', '<script>\nlet a = f()\n</script   >\n<template>{{ g() }}</template>\n'],
  ['generic attribute with >', '<script setup lang="ts" generic="T extends Record<string, unknown>">\nconst k = keyOf(1)\n</script>\n'],
  ['one newline', '\n'],
  ['lone CR line ends', '<script>let a = f()\r</script>\r<template>{{ g() }}\r<Comp /></template>'],
  ['U+2028 in script and markup', '<script>\n  let a = " "; f();  g();\n</script> <template>{{ h() }}</template>\n'],
  ['non-BMP in the last line', '<script>let a = f()</script>\n<template>{{ g() }} 𝒳𝒳</template>'],
];

/** Paths: the component is named from the last segment, `.vue` (lowercase) taken off. */
/** Enough never-closed regex literals to pass the template scan's budget, few enough for the reference to rescan them quickly. */
const VUE_RESCANS = 3000;

const VUE_PATHS = ['src/components/Card.vue', 'src\\components\\Win.vue', 'Upper.VUE', 'noext', 'dir/', 'a.vue.vue'];

describe.skipIf(!kernelBuilt)('kernel document parity: Vue', () => {
  let kernel: KernelModule;

  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['typescript', 'tsx', 'javascript', 'vue']);
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    delete process.env.CODEGRAPH_KERNEL;
    delete process.env.CODEGRAPH_KERNEL_LANGS;
    resetKernelForTests();
    kernel = getKernel()!;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  /** The kernel reads `source` (no deferral) and its result is the reference's, alone and through extractFromSource. */
  function assertParity(filePath: string, source: string): ExtractionResult {
    expect(() => kernel.extractDocument!(filePath, source, 'vue', 'vue', BUDGET_MS), `${filePath}: kernel read`).not.toThrow();
    const viaKernel = tryKernelExtract(filePath, source, 'vue');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();
    const reference = new VueExtractor(filePath, source).extract();
    expectSame(filePath, viaKernel!, reference);

    const routed = extractFromSource(filePath, source, 'vue');
    process.env.CODEGRAPH_KERNEL = '0';
    const unrouted = extractFromSource(filePath, source, 'vue');
    delete process.env.CODEGRAPH_KERNEL;
    expectSame(`${filePath} (extractFromSource)`, routed, unrouted);
    return viaKernel!;
  }

  /** The `defer:` message the kernel gives for `source`. */
  function deferral(filePath: string, source: string, budgetMs = BUDGET_MS): string {
    try {
      kernel.extractDocument!(filePath, source, 'vue', 'vue', budgetMs);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    return '(read)';
  }

  /** The deferred document's result through extractFromSource is the reference's. */
  function assertFallback(filePath: string, source: string): void {
    expect(tryKernelExtract(filePath, source, 'vue'), `${filePath} defers`).toBeNull();
    const routed = extractFromSource(filePath, source, 'vue');
    expectSame(`${filePath} (fallback)`, routed, new VueExtractor(filePath, source).extract());
  }

  const VUE_FIXTURES = ['torture.vue', 'torture-setup.vue', 'torture-tsx.vue'];

  describe('fixtures', () => {
    for (const name of VUE_FIXTURES) {
      it(`${name}: every branch, as written, CRLF and BOM`, () => {
        const text = lf(fixture(name));
        const result = assertParity(`src/components/${name}`, text);
        assertParity(`src/components/crlf-${name}`, crlf(text));
        assertParity(`src/components/bom-${name}`, '﻿' + text);
        expect(result.nodes.length).toBeGreaterThan(3);
      });
    }

    it('torture.vue: the quirks the reference has, pinned on the kernel', () => {
      const filePath = 'src/components/torture.vue';
      const text = lf(fixture('torture.vue'));
      const result = assertParity(filePath, text);
      const lineOf = (needle: string): number => text.split('\n').findIndex((l) => l.includes(needle)) + 1;
      const refs = result.unresolvedReferences;
      const names = refs.map((r) => r.referenceName);
      const component = result.nodes.find((n) => n.kind === 'component')!;
      expect(component.name).toBe('torture');
      // Options API members are the component's methods, with the calls written inside them.
      const methods = result.nodes.filter((n) => n.kind === 'method').map((n) => n.name);
      for (const m of ['data', 'title', 'total', 'quoted-key', 'item', 'rows.length', 'created', 'mounted', 'beforeDestroy', 'save', 'reload', 'isActive', 'select', 'gen']) {
        expect(methods, m).toContain(m);
      }
      for (const m of ['plain', 'query', 'format', 'search', 'name', 'props', 'get', 'set', 'handler']) expect(methods, m).not.toContain(m);
      const save = result.nodes.find((n) => n.kind === 'method' && n.name === 'save')!;
      expect(refs.find((r) => r.referenceName === 'api.save')?.fromNodeId).toBe(save.id);
      // A template call to an own method is an edge, with the column of the callee.
      const saveLine = lineOf('@click="save(form)"');
      const edge = result.edges.find((e) => e.kind === 'calls' && e.target === save.id && e.line === saveLine);
      expect(edge?.column).toBe(text.split('\n')[saveLine - 1]!.indexOf('save(form)'));
      // Component tags: kebab to Pascal, builtins skipped after the conversion; a
      // tag in an HTML comment is read (the tag scan masks no comment), a call in one is not.
      expect(names).toContain('Hidden');
      expect(names).toContain('MyHeader');
      expect(names).toContain('MyFooter');
      expect(names).toContain('RouterView');
      expect(names).toContain('TableCell');
      expect(names).not.toContain('KeepAlive');
      expect(names).not.toContain('Transition');
      expect(names).not.toContain('notACall');
      expect(names).not.toContain('Fake');
      // v-pre, globals, locals of v-for and of a slot.
      expect(names).not.toContain('raw');
      expect(names).not.toContain('Math.max');
      expect(names).not.toContain('row.label');
      expect(names).not.toContain('entry.name');
      expect(names).toContain('outer');
      expect(names).toContain('helper.fmt');
      // Template references carry the document's language.
      expect(refs.find((r) => r.referenceName === 'MyHeader')?.language).toBe('vue');
    });
  });

  describe('inline texts', () => {
    for (const [label, text] of VUE_INLINE) {
      it(label, () => {
        assertParity('src/components/Inline.vue', text);
        assertParity('src/components/InlineCrlf.vue', crlf(text));
        assertParity('src/components/InlineBom.vue', '﻿' + text);
      });
    }

    it('paths name the component as the reference does', () => {
      const text = '<script>\nexport default { methods: { a() { f() } } }\n</script>\n<template>{{ a() }} <Comp/></template>\n';
      for (const p of VUE_PATHS) assertParity(p, text);
    });
  });

  describe('deferral classes', () => {
    it('part-deferred: a part whose walker defers (an error outside ASCII)', () => {
      const text = '<script lang="ts">\n  let a = ;\n  const é = g();\n</script>\n<template>{{ f() }}</template>\n';
      expect(deferral('src/D.vue', text)).toMatch(/^defer: part-deferred: a typescript part's walker deferred/);
      assertFallback('src/D.vue', text);
    });

    it('part-timeout: a part that parses past the deadline', () => {
      const body = 'export function f() { return g(1, 2, 3); }\n'.repeat(20_000);
      const text = `<script lang="ts">\n${body}</script>\n`;
      expect(deferral('src/T.vue', text, 0)).toMatch(/^defer: part-timeout: a typescript part ran past the document's parse budget \(timeout:/);
    });

    it("a part JavaScript's preParse may change is read as written (was part-preparse), tsx read as TypeScript", () => {
      const cases = [
        '<script>\n  const a = "</b>";\n</script>\n',
        '<script lang="jsx">\n  const a = <b />;\n</script>\n',
        '<script lang="jsx">\nexport default {\n  render() {\n    return <label for="name" class="field">{helper("f")}</label>;\n  }\n};\n</script>\n',
      ];
      for (const [i, text] of cases.entries()) {
        expect(deferral(`src/P${i}.vue`, text)).toBe('(read)');
        assertParity(`src/P${i}.vue`, text);
      }
      // JSX in a tsx part is read: TypeScript's hooks do not look for it.
      assertParity('src/Jsx.vue', '<script lang="tsx">\nconst a = <b onClick={f} />\n</script>\n');
    });

    it("a part TypeScript's preParse changes is read from the text it writes, tsx too (was part-preparse)", () => {
      const cases = [
        '<script lang="ts">\n  export type * from "./x";\n</script>\n',
        '<script lang="ts">\n  type F<in T> = (x: T) => void;\n</script>\n',
        '<script lang="tsx">\n  export type * from "./x";\n</script>\n',
        '<script lang="tsx">\n  type F<out T> = () => T;\n</script>\n',
      ];
      for (const [i, text] of cases.entries()) {
        expect(deferral(`src/P${i}.vue`, text)).toBe('(read)');
        assertParity(`src/P${i}.vue`, text);
      }
    });

    it("blankFlowSyntax, by the document's path: read from the text it writes (was part-preparse)", () => {
      const flow = (lang: string): string =>
        `<script lang="${lang}">\n// @flow\nconst a: ?string = f();\ntype T = {| a: number |};\n` +
        'export function g(x: ?number) { return h(x); }\n</script>\n<template>{{ k() }}</template>\n';
      for (const [lang] of [['ts', 'typescript'], ['tsx', 'tsx']] as const) {
        for (const p of ['src/x.js', 'src/x.jsx', 'src/x.mjs', 'src/x.cjs']) {
          expect(deferral(p, flow(lang)), `${lang} ${p}`).toBe('(read)');
          assertParity(p, flow(lang));
        }
        for (const p of ['src/x.JS', 'src/x.ts', 'src/x.vue']) assertParity(p, flow(lang));
      }
    });

    it('scan-budget: a template construct the reference rescans', () => {
      // A regex literal whose class never closes, again and again: each one
      // is scanned to the expression's end and given up, in the reference too.
      const heavy = `<template><p :a="${'/['.repeat(VUE_RESCANS)}"></p></template>\n<script>\nconst a = f()\n</script>\n`;
      expect(deferral('src/S.vue', heavy)).toMatch(/^defer: scan-budget: a Vue scan passed its work budget/);
      assertFallback('src/S.vue', heavy);
    });

    it('scan-budget: a template or an options object nested past the cap', () => {
      let expr = 'f()';
      for (let i = 0; i < 300; i++) expr = `\`\${${expr}}\``;
      const template = `<template><p>{{ ${expr} }}</p></template>\n`;
      expect(deferral('src/N.vue', template)).toMatch(/^defer: scan-budget: a Vue scan passed its nesting cap/);
      assertFallback('src/N.vue', template);
      const options = `<script>\nexport default {\n  methods: {\n    a() { return ${expr} },\n  },\n}\n</script>\n`;
      expect(deferral('src/O.vue', options)).toMatch(/^defer: scan-budget: a Vue scan passed its nesting cap/);
      assertFallback('src/O.vue', options);
    });

    it('the guards: a part nested past the walker', () => {
      const text = `<script>\n  let a = ${'('.repeat(100_000)}1${')'.repeat(100_000)};\n</script>\n`;
      expect(deferral('src/G.vue', text)).toMatch(/^defer: nesting too deep for the native walker/);
      assertFallback('src/G.vue', text);
    });
  });

  /** Every script block with a body of the fixtures and the inline texts, as the reference reads it. */
  const vueBlocks = (): Array<[string, string, Language]> => {
    const out: Array<[string, string, Language]> = [];
    const texts = [...VUE_FIXTURES.map((n) => lf(fixture(n))), ...VUE_INLINE.map(([, t]) => t)];
    for (const text of texts) {
      for (const m of text.matchAll(new RegExp(SFC_SCRIPT_ELEMENT))) {
        if (m.groups?.content === undefined) continue;
        const attrs = m[1] ?? '';
        out.push([m.groups.content, attrs, sfcScriptLanguage(attrs, 'vue')]);
      }
    }
    return out;
  };

  describe('parts read alone', () => {
    it('each script block equals new TreeSitterExtractor, tsx among them', () => {
      const all = vueBlocks();
      expect(all.length).toBeGreaterThan(30);
      expect(all.some(([, , language]) => language === 'tsx')).toBe(true);
      let read = 0;
      for (const [content, , language] of all) {
        for (const text of [content, crlf(content)]) {
          let buffers;
          try {
            buffers = kernel.debugPart!('src/Part.vue', text, language, BUDGET_MS);
          } catch (err) {
            expect(String(err)).toMatch(/defer: part-(deferred|preparse|timeout|errors)/);
            continue;
          }
          read++;
          const viaKernel = decodeExtractBuffers(buffers, 'src/Part.vue', language);
          const reference = new TreeSitterExtractor('src/Part.vue', text, language).extract();
          expectSame(`part (${language})`, viaKernel, reference);
        }
      }
      expect(read).toBeGreaterThan(50);
    });
  });

  describe('scanners', () => {
    it('vueOptionsMembers equals vue-options-api.ts', () => {
      const scripts = [
        ...vueBlocks().map(([content]) => content),
        "export default { methods: { 'a\nb'() {} } }",
        'export default { methods: { a() { `${`${b()}`}` }, c() {} } }',
        'export default { methods: { a() { "unclosed } }, b() {} } }',
        'export default { methods: { a: x => y, b: (c, d) => e, f: async () => g, h: function* () {} } }',
        'export default { computed: { a: { get() {} }, b: {} }, methods: { c: {} }, watch: { d: {} } }',
        'export  default\n{ data() {} }',
        'export default Vue . extend ( { created() {} } )',
        "export default Vue.component(\"x\", { mounted() {} })",
        'export default defineComponent  ( {  setup() {} } )',
        'export default { methods: { a() {} /* , b() {} */, c() {} // , d() {}\n } }',
        "export default { methods: { [a]() {}, [b': () => {} } }",
        'export default { methods: { ...m, a() {}, b() {} } }',
        'export default { methods: { ...a }, created() {}, ...b, mounted() {} }',
        'export default { methods: { ...a, b() {} } }',
        'export default { methods: { async\na() {}, get\n[k]() {}, set "s"() {} } }',
        'xexport default { data() {} }',
        'export default { data() {}',
        'export default { methods: { a() {} }, methods: { b() {} } }',
        'export default { methods: { 𝒳() {}, é() {}, a$b() {}, _c() {} } }',
        '',
      ];
      for (const script of scripts) {
        for (const s of [script, crlf(script)]) {
          expect(JSON.parse(kernel.debugDocument!('vueOptionsMembers', s, '')), JSON.stringify(s.slice(0, 60))).toEqual(vueOptionsMembers(s));
        }
      }
    });

    it('vueTemplateCalls equals vue-template-calls.ts', () => {
      const texts = [
        ...VUE_FIXTURES.map((n) => lf(fixture(n))),
        ...VUE_INLINE.map(([, t]) => t),
        '<template>{{ a( }} {{ b() }}</template>',
        '<template><p :x="\'unclosed>{{ c() }}</p></template>',
        '<template><p :x="`${d()}`" :y=\'e()\' z=f()>{{ g }}</p></template>',
        '<template><p v-for="  (a,b,c)   in   d()">{{ a() + b() + c() }}</p></template>',
        '<template><p v-for="a in">{{ a() }}</p><q v-for=" in b">{{ c() }}</q></template>',
        '<template><x #default="{ a = f(), ...rest }">{{ rest.g() }} {{ a() }}</x></template>',
        '<template><a v-on:click.prevent="b"/><c @d="(e) => f(e)" @g="h($event, i())"/></template>',
        '<template>{{ a.b.c.d.e() }} {{ a?.["b"]() }} {{ a!.b() }} {{ a\n.b() }}</template>',
        '<template>{{ 1 / f() / 2 }} {{ a / b / c() }} {{ /x/g.exec(d()) }} {{ (e) / f() }}</template>',
        '<template>{{ new a.B() }} {{ new (c())() }} {{ class D { e() { f() } } }}</template>',
        '<template>{{ f( g( h() ) ) }}</template><template>{{ second() }}</template>',
        '<template a="<template>">{{ x() }}</template>',
        '<template\n  lang="html">{{ y() }}</template>',
        '<template lang=html>{{ z() }}</template><template lang="HTML">{{ w() }}</template>',
        '<template>\r\n  {{ crlf() }}\r\n</template>',
        '<template>{{ "𝒳" + 𝒳() + é() }}</template>',
        '<template><script>{{ inScript() }}</script>{{ afterScript() }}</template>',
        '<template><style/>{{ afterStyle() }}</template>',
        '',
      ];
      for (const text of texts) {
        for (const t of [text, crlf(text)]) {
          expect(JSON.parse(kernel.debugDocument!('vueTemplateCalls', t, '')), JSON.stringify(t.slice(0, 60))).toEqual(vueTemplateCalls(t));
        }
      }
    });
  });

  describe('routing', () => {
    const text = '<script>\nexport default { methods: { a() { f() } } }\n</script>\n<template>{{ a() }}</template>\n';

    it('Vue is routed by default, and the contract lists it as a document', () => {
      expect(kernelRoutes('vue')).toBe(true);
      const info = kernel.contractInfo();
      expect(info.documents).toContain('vue');
      expect(info.languages).not.toContain('vue');
      expect(tryKernelExtract('src/R.vue', text, 'vue')).not.toBeNull();
    });

    it('the kill switch keeps the TypeScript path, alone and with CODEGRAPH_KERNEL_LANGS=all', () => {
      process.env.CODEGRAPH_KERNEL = '0';
      expect(kernelRoutes('vue')).toBe(false);
      expect(tryKernelExtract('src/R.vue', text, 'vue')).toBeNull();
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      expect(kernelRoutes('vue')).toBe(false);
      expect(tryKernelExtract('src/R.vue', text, 'vue')).toBeNull();
    });

    it('CODEGRAPH_KERNEL_LANGS routes it by name', () => {
      process.env.CODEGRAPH_KERNEL_LANGS = 'vue';
      expect(kernelRoutes('vue')).toBe(true);
      process.env.CODEGRAPH_KERNEL_LANGS = 'typescript,javascript,svelte';
      expect(kernelRoutes('vue')).toBe(false);
      expect(tryKernelExtract('src/R.vue', text, 'vue')).toBeNull();
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      expect(kernelRoutes('vue')).toBe(true);
    });

    it('a binary whose contract lists no documents keeps the TypeScript path', () => {
      const mod = kernel as unknown as { contractInfo: () => Record<string, unknown> };
      const original = mod.contractInfo;
      try {
        mod.contractInfo = () => {
          const info = original.call(kernel);
          delete info.documents;
          return info;
        };
        resetKernelForTests();
        expect(getKernel()).not.toBeNull();
        expect(kernelRoutes('vue')).toBe(false);
        expect(tryKernelExtract('src/R.vue', text, 'vue')).toBeNull();
        expectSame('older contract', extractFromSource('src/R.vue', text, 'vue'), new VueExtractor('src/R.vue', text).extract());
      } finally {
        mod.contractInfo = original;
        resetKernelForTests();
      }
      expect(kernelRoutes('vue')).toBe(true);
    });

    it('the undecoded fast path decodes to the decoded result', () => {
      for (const t of [...VUE_FIXTURES.map((n) => lf(fixture(n))), text]) {
        const raw = tryKernelExtractRaw('src/Fast.vue', t, 'vue');
        expect(raw).not.toBeNull();
        const decoded = decodeExtractBuffers(raw!.buffers as Parameters<typeof decodeExtractBuffers>[0], 'src/Fast.vue', 'vue');
        const viaKernel = tryKernelExtract('src/Fast.vue', t, 'vue')!;
        expectSame('fast path', decoded, viaKernel);
        expect(raw!.errors).toEqual(viaKernel.errors);
        // The worker adds nothing read beside the tables for a document.
        expect(commonJsRequireRefs('src/Fast.vue', t, 'vue')).toEqual([]);
      }
    });
  });

  describe('the entry', () => {
    it('reads kind vue in a vue file only', () => {
      expect(() => kernel.extractDocument!('a.vue', '<p/>', 'vue', 'svelte', BUDGET_MS)).toThrow(/reads no document of kind vue in a svelte file/);
      expect(() => kernel.extractDocument!('a.vue', '<p/>', 'vue', 'vue', BUDGET_MS)).not.toThrow();
    });
  });
});

/**
 * Astro: the frontmatter and every JavaScript `<script>` element are read as
 * TypeScript parts (whatever the tag says) and folded per instance; then the
 * calls of the template's `{…}` groups, complete and open at the end of a
 * line, and the `<Pascal>` tags less Astro's built-ins. Each inline text is
 * read by the kernel (none defers) and equals the AstroExtractor's result.
 */
const ASTRO_INLINE: Array<[string, string]> = [
  ['empty file', ''],
  ['one newline', '\n'],
  ['markup alone', '<h1>{a()} {b.c(d)}</h1>\n<Comp />\n'],
  ['frontmatter alone', '---\nimport A from "./A.astro";\nconst x = f();\nexport function g() { return h(); }\n---\n'],
  ['frontmatter and markup', '---\nconst { t } = Astro.props;\nconst d = fmt(t);\n---\n<Layout title={d}>{show(t)}</Layout>\n'],
  ['frontmatter after blank lines and spaces', '\n\n  ---  \nconst a = f();\n --- \n<p>{g()}</p>\n'],
  ['empty frontmatter', '---\n---\n<p>{g()}</p>\n'],
  ['a file that is only a fence', '---'],
  ['an unclosed frontmatter', '---\nconst a = f();\n<p>{g()}</p>\n'],
  ['a fence line with text', '--- x\nconst a = f();\n---\n<p>{g()}</p>\n'],
  ['a fence of four dashes', '----\nconst a = f();\n----\n<p>{g()}</p>\n'],
  ['text before the fence', '<p>{a()}</p>\n---\nconst b = f();\n---\n'],
  ['two frontmatters', '---\nconst a = f();\n---\n---\nconst b = g();\n---\n<p>{h()}</p>\n'],
  ['a frontmatter that ends the file without a newline', '---\nconst a = f();\n---'],
  ['frontmatter holding a script tag', "---\nconst s = '<script>x()</script>';\n---\n<p>{g()}</p>\n<script>let b = c();</script>\n"],
  ['scripts of each type', '<script>\n  setup(a());\n</script>\n<script type="module">\n  const b: number = g();\n</script>\n<script type="text/partytown">gtag("x");</script>\n<script lang="ts">const c = h();</script>\n'],
  ['scripts that hold data', '<script type="application/ld+json">{"a": callNot()}</script>\n<script type="text/template"><b>{x()}</b></script>\n<p>{after()}</p>\n'],
  ['inline and self-closing scripts', '<script is:inline>\n  window.a = f();\n</script>\n<script is:inline set:html={serializeJsonLd(schema)} />\n<script src="/a.js" />\n'],
  ['open groups', '{posts.map((post) => (\n  <Card post={post} />\n))}\n<ul>{items.filter((i) => i.ok).map((i) => (\n  <li>{i.name}</li>\n))}</ul>\n'],
  ['an open group after complete ones', '{first()} {open(x, {inner\n} {second()}\n'],
  ['an open group with a stray brace before it', 'a} {g(x) {/\n{/* c */} {h(\n'],
  ['JSX comments and empty groups', '{/* notACall() */} {} {/x} {ok()}\n'],
  ['keywords and $ names', '{if(1)} {await(load())} {function(x)} {$store(1)} {_a$(1)} {a.$b(2)} {each(3)} {else(4)}\n'],
  ['built-in components', '<Fragment set:html={a()} />\n<Code code={b()} />\n<Debug value={c()} />\n<Fragments /> <CodeBlock />\n'],
  ['component names with $ and digits', '<Comp$ /> <A1_b /> <X.Y /> <a-b />\n'],
  ['class:list and set:html', '<div class:list={cn("a", { b: on(x) })} set:html={raw()} />\n'],
  ['a script in an expression', '{show && <script>inner()</script>}\n<p>{g()}</p>\n'],
  ['a script in a template literal attribute', '<a href=`<script>${x()}</script>`>{y()}</a>\n<script>let z = w();</script>\n'],
  ['a script in a comment', '<!-- <script>a()</script> <Ghost /> -->\n<script>let c = d();</script>\n'],
  ['template call on the closing line', '<script>\n  let a = 1;\n</script>{after()} <Comp />\n<style>p { x: y }</style>{afterStyle()}\n'],
  ['component on the opening line', '<Before /><script>\n  let a = 1;\n</script>\n'],
  ['unclosed script', '<script>\nlet a = f();\n<div>{g()}</div>\n'],
  ['requires', '---\nconst a = require("./a");\nconst b = require("pkg");\n---\n<script>\n  const c = require("./c");\n</script>\n'],
  ['a part with a parse error (ASCII)', '---\nconst a = ;\nfunction f() { g(); }\n---\n<p>{f()}</p>\n'],
  ['non-BMP before calls', '---\nconst s = "𝒳";\nh(s);\n---\n<p>𝒳𝒳 {f()} 😀 <Comp/> {g()}</p>\n'],
  ['lone CR line ends', '---\rconst a = f();\r---\r<p>{g()}</p>\r<Comp />'],
  ['U+2028 in the fence and the markup', '---\u2028\nconst a = f();\n---\n<p>\u2028{h()}</p>\n'],
  ['non-BMP in the last line', '<script>let a = f();</script>\n<p>{g()} 𝒳𝒳</p>'],
];

/** Paths: the component is named from the last segment, `.astro` taken off. */
const ASTRO_PATHS = ['src/pages/Card.astro', 'src\\pages\\Win.astro', 'Upper.ASTRO', 'noext', 'dir/', 'a.astro.astro', 'src/x.svelte'];

describe.skipIf(!kernelBuilt)('kernel document parity: Astro', () => {
  let kernel: KernelModule;

  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['typescript', 'astro']);
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    delete process.env.CODEGRAPH_KERNEL;
    delete process.env.CODEGRAPH_KERNEL_LANGS;
    resetKernelForTests();
    kernel = getKernel()!;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  /** The kernel reads `source` (no deferral) and its result is the reference's, alone and through extractFromSource. */
  function assertParity(filePath: string, source: string): ExtractionResult {
    expect(() => kernel.extractDocument!(filePath, source, 'astro', 'astro', BUDGET_MS), `${filePath}: kernel read`).not.toThrow();
    const viaKernel = tryKernelExtract(filePath, source, 'astro');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();
    const reference = new AstroExtractor(filePath, source).extract();
    expectSame(filePath, viaKernel!, reference);

    const routed = extractFromSource(filePath, source, 'astro');
    process.env.CODEGRAPH_KERNEL = '0';
    const unrouted = extractFromSource(filePath, source, 'astro');
    delete process.env.CODEGRAPH_KERNEL;
    expectSame(`${filePath} (extractFromSource)`, routed, unrouted);
    return viaKernel!;
  }

  /** The `defer:` message the kernel gives for `source`. */
  function deferral(filePath: string, source: string, budgetMs = BUDGET_MS): string {
    try {
      kernel.extractDocument!(filePath, source, 'astro', 'astro', budgetMs);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    return '(read)';
  }

  /** The deferred document's result through extractFromSource is the reference's. */
  function assertFallback(filePath: string, source: string): void {
    expect(tryKernelExtract(filePath, source, 'astro'), `${filePath} defers`).toBeNull();
    const routed = extractFromSource(filePath, source, 'astro');
    expectSame(`${filePath} (fallback)`, routed, new AstroExtractor(filePath, source).extract());
  }

  describe('fixtures', () => {
    it('torture.astro: every branch, as written, CRLF and BOM', () => {
      const text = lf(fixture('torture.astro'));
      const result = assertParity('src/pages/torture.astro', text);
      assertParity('src/pages/crlf-torture.astro', crlf(text));
      assertParity('src/pages/bom-torture.astro', '\uFEFF' + text);
      expect(result.nodes.length).toBeGreaterThan(10);
    });

    it('torture.astro: the quirks the reference has, pinned on the kernel', () => {
      const filePath = 'src/pages/torture.astro';
      const text = lf(fixture('torture.astro'));
      const result = assertParity(filePath, text);
      const lines = text.split('\n');
      const lineOf = (needle: string): number => lines.findIndex((l) => l.includes(needle)) + 1;
      const refs = result.unresolvedReferences;
      const names = refs.map((r) => r.referenceName);
      const component = result.nodes.find((n) => n.kind === 'component')!;
      expect(component.name).toBe('torture');
      // An open group's calls take their columns from the line's LAST `{`.
      const openLine = lineOf('{open(x, {inner');
      expect(refs.find((r) => r.referenceName === 'open')).toMatchObject({ line: openLine, column: lines[openLine - 1]!.lastIndexOf('{') });
      const strayLine = lineOf('} stray {g( {/');
      expect(refs.find((r) => r.referenceName === 'g' && r.line === strayLine)?.column).toBe(lines[strayLine - 1]!.lastIndexOf('{'));
      // `if`, `await` and `function` are skipped; `{$store(1)}` names `store`.
      for (const skipped of ['if', 'await', 'function', '$store', 'notACall', 'notAScript', 'notCalled']) expect(names).not.toContain(skipped);
      expect(names).toContain('store');
      expect(names).toContain('load');
      // Astro's built-ins are no references; a tag in an HTML comment is.
      for (const builtin of ['Fragment', 'Code', 'Debug']) expect(refs.some((r) => r.referenceName === builtin && r.referenceKind === 'references')).toBe(false);
      expect(names).toContain('Ghost');
      expect(names).toContain('Widget');
      // A partytown script is read, a JSON-LD one is not; a self-closing script's attribute is a template call.
      expect(names).toContain('gtag');
      expect(names).toContain('serializeJsonLd');
      // The lines a body covers are skipped, the closing line included.
      expect(names).not.toContain('afterStyle');
      expect(names).not.toContain('Trailing');
      expect(names).not.toContain('After');
      // A top-level constant's call is the component's; a method's stays its own.
      expect(refs.find((r) => r.referenceName === 'formatDate' && r.line === lineOf('const label = formatDate'))?.fromNodeId).toBe(component.id);
      expect(refs.find((r) => r.referenceName === 'clamp')?.fromNodeId).not.toBe(component.id);
      // A require from a part is the file's, with the document's language.
      const helper = refs.find((r) => r.referenceName === './helper');
      expect(helper?.fromNodeId).toBe(`file:${filePath}`);
      expect(helper?.language).toBe('astro');
      expect(refs.find((r) => r.referenceName === 'Widget')?.language).toBe('astro');
    });
  });

  describe('inline texts', () => {
    for (const [label, text] of ASTRO_INLINE) {
      it(label, () => {
        assertParity('src/components/Inline.astro', text);
        assertParity('src/components/InlineCrlf.astro', crlf(text));
        assertParity('src/components/InlineBom.astro', '\uFEFF' + text);
      });
    }

    it('paths name the component as the reference does', () => {
      const text = '---\nconst a = f();\n---\n<p>{g()}</p>\n<script>let b = h();</script>\n';
      for (const p of ASTRO_PATHS) assertParity(p, text);
    });
  });

  describe('deferral classes', () => {
    it('part-deferred: a part whose walker defers (an error outside ASCII)', () => {
      const text = '---\nlet a = ;\nconst é = g();\n---\n<p>{f()}</p>\n';
      expect(deferral('src/D.astro', text)).toMatch(/^defer: part-deferred: a typescript part's walker deferred/);
      assertFallback('src/D.astro', text);
      const script = '<p>{f()}</p>\n<script>\n  let a = ;\n  const é = g();\n</script>\n';
      expect(deferral('src/D2.astro', script)).toMatch(/^defer: part-deferred: a typescript part's walker deferred/);
      assertFallback('src/D2.astro', script);
    });

    it('part-timeout: a part that parses past the deadline', () => {
      const body = 'export function f() { return g(1, 2, 3); }\n'.repeat(20_000);
      expect(deferral('src/T.astro', `---\n${body}---\n`, 0)).toMatch(/^defer: part-timeout: a typescript part ran past the document's parse budget \(timeout:/);
    });

    it("a part TypeScript's preParse changes is read, in the frontmatter and in a script (was part-preparse)", () => {
      const cases = [
        '---\nexport type * from "./x";\n---\n',
        '---\ntype F<in T> = (x: T) => void;\n---\n',
        '<script>\n  f(a, in b);\n</script>\n',
      ];
      for (const [i, text] of cases.entries()) {
        expect(deferral(`src/P${i}.astro`, text)).toBe('(read)');
        assertParity(`src/P${i}.astro`, text);
      }
      // A script whose tag says JavaScript is still a TypeScript part: JavaScript's hook is not asked.
      assertParity('src/J.astro', '<script>\n  const a = "</b>";\n</script>\n');
    });

    it("blankFlowSyntax, by the document's path: read from the text it writes (was part-preparse)", () => {
      const flow = '---\n// @flow\nconst a: ?string = f();\nexport function g(x: ?number) { return h(x); }\n---\n<p>{k()}</p>\n';
      for (const p of ['src/x.js', 'src/x.jsx', 'src/x.mjs', 'src/x.cjs']) {
        expect(deferral(p, flow), p).toBe('(read)');
        assertParity(p, flow);
      }
      for (const p of ['src/x.JS', 'src/x.ts', 'src/x.astro']) assertParity(p, flow);
      // A document with no part asks no hook.
      assertParity('src/y.js', '<p>{k()}</p>\n');
    });

    it('scan-budget: a construct the reference rescans', () => {
      const heavy = `<p>{"${'\\"'.repeat(4000)}</p>\n<script>let a = f();</script>\n`;
      expect(deferral('src/S.astro', heavy)).toMatch(/^defer: scan-budget: the markup scan passed its work budget/);
      assertFallback('src/S.astro', heavy);
    });

    it('the guards: a part nested past the walker', () => {
      const text = `---\nlet a = ${'('.repeat(100_000)}1${')'.repeat(100_000)};\n---\n`;
      expect(deferral('src/G.astro', text)).toMatch(/^defer: nesting too deep for the native walker/);
      assertFallback('src/G.astro', text);
    });
  });

  describe('parts read alone', () => {
    /** The frontmatter (as extractFrontmatter cuts it) and the script blocks, all TypeScript. */
    const blocks = (): string[] => {
      const out: string[] = [];
      for (const text of [lf(fixture('torture.astro')), ...ASTRO_INLINE.map(([, t]) => t)]) {
        const lines = text.split('\n');
        const open = lines.findIndex((l) => l.trim() !== '');
        if (open >= 0 && lines[open]!.trim() === '---') {
          const close = lines.findIndex((l, i) => i > open && l.trim() === '---');
          if (close > 0) out.push(lines.slice(open + 1, close).join('\n'));
        }
        for (const element of sfcMarkupElements(text, 'astro')) {
          if (element.tag !== 'script' || element.content === undefined || !isJavaScriptBlock(element.attrs)) continue;
          out.push(element.content);
        }
      }
      return out;
    };

    it('each frontmatter and script block equals new TreeSitterExtractor', () => {
      const all = blocks();
      expect(all.length).toBeGreaterThan(25);
      let read = 0;
      for (const content of all) {
        for (const text of [content, crlf(content)]) {
          let buffers;
          try {
            buffers = kernel.debugPart!('src/Part.astro', text, 'typescript', BUDGET_MS);
          } catch (err) {
            expect(String(err)).toMatch(/defer: part-(deferred|preparse|timeout|errors)/);
            continue;
          }
          read++;
          const viaKernel = decodeExtractBuffers(buffers, 'src/Part.astro', 'typescript');
          const reference = new TreeSitterExtractor('src/Part.astro', text, 'typescript').extract();
          expectSame('part (typescript)', viaKernel, reference);
        }
      }
      expect(read).toBeGreaterThan(45);
    });
  });

  describe('routing', () => {
    const text = '---\nconst a = f();\n---\n<p>{g()}</p>\n';

    it('Astro is routed by default, and the contract lists it as a document', () => {
      expect(kernelRoutes('astro')).toBe(true);
      const info = kernel.contractInfo();
      expect(info.documents).toContain('astro');
      expect(info.languages).not.toContain('astro');
      expect(tryKernelExtract('src/R.astro', text, 'astro')).not.toBeNull();
    });

    it('the kill switch keeps the TypeScript path, alone and with CODEGRAPH_KERNEL_LANGS=all', () => {
      process.env.CODEGRAPH_KERNEL = '0';
      expect(kernelRoutes('astro')).toBe(false);
      expect(tryKernelExtract('src/R.astro', text, 'astro')).toBeNull();
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      expect(kernelRoutes('astro')).toBe(false);
      expect(tryKernelExtract('src/R.astro', text, 'astro')).toBeNull();
    });

    it('CODEGRAPH_KERNEL_LANGS routes it by name', () => {
      process.env.CODEGRAPH_KERNEL_LANGS = 'astro';
      expect(kernelRoutes('astro')).toBe(true);
      process.env.CODEGRAPH_KERNEL_LANGS = 'typescript,svelte';
      expect(kernelRoutes('astro')).toBe(false);
      expect(tryKernelExtract('src/R.astro', text, 'astro')).toBeNull();
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      expect(kernelRoutes('astro')).toBe(true);
    });

    it('a binary whose contract lists no documents keeps the TypeScript path', () => {
      const mod = kernel as unknown as { contractInfo: () => Record<string, unknown> };
      const original = mod.contractInfo;
      try {
        mod.contractInfo = () => {
          const info = original.call(kernel);
          delete info.documents;
          return info;
        };
        resetKernelForTests();
        expect(getKernel()).not.toBeNull();
        expect(kernelRoutes('astro')).toBe(false);
        expect(tryKernelExtract('src/R.astro', text, 'astro')).toBeNull();
        expectSame('older contract', extractFromSource('src/R.astro', text, 'astro'), new AstroExtractor('src/R.astro', text).extract());
      } finally {
        mod.contractInfo = original;
        resetKernelForTests();
      }
      expect(kernelRoutes('astro')).toBe(true);
    });

    it('the undecoded fast path decodes to the decoded result', () => {
      for (const t of [lf(fixture('torture.astro')), text]) {
        const raw = tryKernelExtractRaw('src/Fast.astro', t, 'astro');
        expect(raw).not.toBeNull();
        const decoded = decodeExtractBuffers(raw!.buffers as Parameters<typeof decodeExtractBuffers>[0], 'src/Fast.astro', 'astro');
        const viaKernel = tryKernelExtract('src/Fast.astro', t, 'astro')!;
        expectSame('fast path', decoded, viaKernel);
        expect(raw!.errors).toEqual(viaKernel.errors);
        expect(commonJsRequireRefs('src/Fast.astro', t, 'astro')).toEqual([]);
      }
    });
  });

  describe('the entry', () => {
    it('reads kind astro only in an astro file', () => {
      expect(() => kernel.extractDocument!('a.astro', '<p/>', 'astro', 'astro', BUDGET_MS)).not.toThrow();
      expect(() => kernel.extractDocument!('a.astro', '<p/>', 'astro', 'svelte', BUDGET_MS)).toThrow(/reads no document of kind astro in a svelte file/);
      expect(() => kernel.extractDocument!('a.svelte', '<p/>', 'svelte', 'astro', BUDGET_MS)).toThrow(/reads no document/);
    });
  });
});

/**
 * CFML inline texts: each shape the two modes, the tag walk, the re-parse
 * loop and the fold meet. Each is read by the kernel (none defers) and equals
 * the reference. `.cfc` / `.cfm` are language `cfml`, `.cfs` `cfscript`.
 */
const CFML_INLINE: Array<[string, string]> = [
  ['empty file', ''],
  ['one newline', '\n'],
  ['whitespace and BOMs only', ' \t\r\n ﻿\n﻿ '],
  ['bare script, a component', 'component extends="Base" implements="IFoo, ,IBar" {\n  property name="repo";\n  function save(required struct data) {\n    var x = validate(data);\n    return repo.persist(x);\n  }\n  private function validate(d) { return clean(d); }\n}\n'],
  ['bare script, an interface', 'interface extends="IBase" {\n  function run(required x);\n}\n'],
  ['bare script, BOM inside the leading space', ' ﻿\n﻿ component {\n  function a() { return b(); }\n}\n'],
  ['bare script, comments first', '// first <cfcomponent>\n/* block <cfif> */\n  // another\ncomponent {\n  function a() { return b(); }\n}\n'],
  ['bare script, a block comment never closed', '/* never closed\n<cfcomponent>\n'],
  ['bare script, a line comment alone', '// only a comment'],
  ['bare script, a lone slash', '/ component { function a() { return b(); } }'],
  ['bare script, NBSP first', ' component {\n  function a() { return b(); }\n}\n'],
  ['bare script, lone CR line ends', '\r\rcomponent {\r  function a() { return b(); }\r}\r'],
  ['bare script, anonymous functions', 'component {\n  function outer() {\n    var f = function() { return inner(); };\n    return f();\n  }\n}\nfunction loose() { return a(); }\n'],
  ['bare script, two components', 'component { function a() { return b(); } }\ncomponent { function c() { return d(); } }\n'],
  ['bare script, a syntax error', 'component {\n  function a( { return b(;\n  function c() { return d(); }\n}\n'],
  ['bare script, include and createObject', 'component {\n  function a() {\n    include "inc/shared.cfm";\n    return createObject("component", "models.Other").run();\n  }\n}\n'],
  ['tags after a script comment', '// script comment first\n<cfcomponent>\n<cffunction name="a"><cfset b()></cffunction>\n</cfcomponent>\n'],
  ['tags, a CFML comment first', '<!--- header --->\n<cfset x = compute()>\n<cfinclude template="inc/footer.cfm">\n'],
  ['tags, markup alone', '<html>\n<body>\n<p>Hello</p>\n</body>\n</html>\n'],
  ['tags, hashes in markup', '<cfoutput>#greet(name)# ## #a.b.c(d)# #x#</cfoutput>\n<p>#notInOutput()#</p>\n'],
  ['tags, a component with a name of ""', '<cfcomponent name="" extends="">\n<cffunction name="a"><cfset b()></cffunction>\n</cfcomponent>\n'],
  ['tags, a component never closed', '<cfcomponent extends="Base">\n<cffunction name="a"><cfset b()></cffunction>\n<cfset after()>\n'],
  ['tags, two components', '<cfcomponent>\n<cffunction name="a"><cfset b()></cffunction>\n</cfcomponent>\n<cfcomponent name="Two">\n<cffunction name="c"><cfset d()></cffunction>\n</cfcomponent>\n'],
  ['tags, upper-case tags', '<CFCOMPONENT EXTENDS="Base">\n<CFFUNCTION NAME="Up" ACCESS="PRIVATE"><CFSET b()></CFFUNCTION>\n</CFCOMPONENT>\n'],
  ['tags, visibility and return types', '<cfcomponent>\n<cffunction name="a" access="private" returntype="string"></cffunction>\n<cffunction name="b" access="package" returntype=""></cffunction>\n<cffunction name="c" access="remote"></cffunction>\n<cffunction name="d" access=""></cffunction>\n<cffunction name="e"></cffunction>\n</cfcomponent>\n'],
  ['tags, a function inside a function', '<cfcomponent>\n<cffunction name="outer">\n<cffunction name="inner"><cfset never()></cffunction>\n<cfset seen()>\n</cffunction>\n</cfcomponent>\n'],
  ['tags, a function with no name', '<cffunction><cfset a()></cffunction>\n<cffunction name=""><cfset b()></cffunction>\n<cffunction name="#dyn#"><cfset c()></cffunction>\n'],
  ['tags, an interface', '<cfinterface extends="I, J,,K">\n<cffunction name="run" returntype="void"></cffunction>\n</cfinterface>\n'],
  ['tags, an interface inside a component', '<cfcomponent>\n<cfinterface extends="I"></cfinterface>\n</cfcomponent>\n'],
  ['tags, includes', '<cfinclude template="a.cfm">\n<cfinclude template=" b.cfm ">\n<cfinclude template="#d#/c.cfm" />\n<cfinclude template="">\n<cfinclude>\n<CFINCLUDE TEMPLATE="E.cfm"/>\n<cffunction name="f"><cfinclude template="in-fn.cfm"></cffunction>\n<cfcomponent><cffunction name="m"><cfinclude template="in-method.cfm"></cffunction></cfcomponent>\n'],
  ['tags, a component-level script', '<cfcomponent>\n<cfscript>\n  function configure() { settings = getSettings(); }\n  var localVar = helper();\n  variables.x = new models.Thing();\n  component { function nestedInScript() { nested(); } }\n</cfscript>\n</cfcomponent>\n'],
  ['tags, a script in a function', '<cfcomponent>\n<cffunction name="f">\n<cfscript>\n  for (var row in q) { process(row); }\n  function local1() { return deep(); }\n</cfscript>\n</cffunction>\n</cfcomponent>\n'],
  ['tags, two scripts minting one id', '<cfscript>\nfunction twin() { a(); }\n</cfscript>\n<cfscript>\nfunction twin() { b(); }\n</cfscript>\n<cfinclude template="after.cfm">\n'],
  ['tags, a query', '<cfquery name="q" datasource="#dsn()#">\nSELECT * FROM t WHERE a = <cfqueryparam value="#p()#"> AND b = #q()#\n<cfif x()>AND c = 1</cfif>\n</cfquery>\n'],
  ['tags, a broken query', '<cfquery name="q">\nSELECT ( FROM WHERE = #\n</cfquery>\n<cfset after()>\n'],
  ['tags, a broken script', '<cfscript>\nvar x = ;\nfunction ok() { fine(); }\n</cfscript>\n<cfset after()>\n'],
  ['tags, conditions and loops', '<cfif a() AND NOT b>\n<cfset c()>\n<cfelseif d()>\n<cfreturn e()>\n<cfelse>\n<cfset f()>\n</cfif>\n<cfloop condition="g() and #h()#">\n<cfset i()>\n</cfloop>\n<cfloop from="1" to="#n()#" index="i"></cfloop>\n'],
  ['tags, sets with strings and hashes', '<cfset x = f()>\n<cfset var y = "a#b()#c">\n<cfset z = \'single #s()#\'>\n<cfset obj.m(1).n()>\n'],
  ['tags, an unclosed script', '<cfset before()>\n<cfscript>\n  var a = f();\n  function g() { return h(); }\n'],
  ['tags, an unclosed script then a close later', '<cfscript>\n  var s = "unterminated;\n</cfscript>\n<cfset between()>\n<cfscript>\n  ok();\n</cfscript>\n'],
  ['tags, a close tag in a script string', '<cfscript>\n  var s = "</cfscript>";\n  after();\n</cfscript>\n<cfset tail()>\n'],
  ['tags, an upper-case spaced close', '<cfscript>\n  a();\n</CFSCRIPT >\n<cfset b()>\n'],
  ['tags, a script as the first thing', '<cfscript>a();</cfscript>'],
  ['tags, non-BMP before expressions', '<p>𝒳𝒳 <cfoutput>#f()#</cfoutput> 😀 <cfset g()></p>\n<cfscript>\n  var s = "𝒳";\n  h(s);\n</cfscript>\n'],
  ['tags, U+2028 in a script and in markup', '<cfscript>\n  var a = " "; f(); g();\n</cfscript> <p><cfoutput>#h()#</cfoutput></p>\n'],
  ['tags, lone CR line ends', '<cfset a = f()>\r<cfscript>\rg();\r</cfscript>\r<cfoutput>#h()#</cfoutput>'],
  ['tags, HTML comments and scripts', '<!-- <cfset inComment()> -->\n<script>var a = notCf();</script>\n<cfset real()>\n'],
  ['tags, a nested CFML comment', '<!--- outer <!--- inner ---> still comment ---><cfset after()>\n'],
  ['tags, custom tags and imports', '<cf_custom attr="#c()#">\n<cfimport taglib="tags" prefix="t">\n<t:widget value="#w()#">\n<cfmodule template="m.cfm">\n'],
  ['tags, queryExecute in a script', '<cfscript>\ndata = queryExecute("SELECT #col()# FROM t WHERE id = :id", { id: getId() });\n</cfscript>\n'],
];

/** Paths: the component and the file node are named from the last segment. */
const CFML_PATHS = ['models/UserService.cfc', 'models\\sub\\Win.cfc', 'Upper.CFC', 'page.CFM', 'noext', 'dir/', 'a.cfc.cfm', 'lib/x.cfs'];

/** The file's language: `cfscript` for `.cfs`, `cfml` otherwise. */
const cfmlLanguage = (filePath: string): Language => (/\.cfs$/i.test(filePath) ? 'cfscript' : 'cfml');

describe.skipIf(!kernelBuilt)('kernel document parity: CFML', () => {
  let kernel: KernelModule;

  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['cfml', 'cfscript', 'cfquery']);
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    delete process.env.CODEGRAPH_KERNEL;
    delete process.env.CODEGRAPH_KERNEL_LANGS;
    resetKernelForTests();
    kernel = getKernel()!;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  /** The reference: the CFML extractor with every part read by the wasm parser. */
  const reference = (filePath: string, source: string, language = cfmlLanguage(filePath)): ExtractionResult =>
    new CfmlExtractor(filePath, source, language).extract();

  /** The kernel reads `source` (no deferral) and its result is the reference's, alone and through extractFromSource. */
  function assertParity(filePath: string, source: string, language = cfmlLanguage(filePath)): ExtractionResult {
    expect(() => kernel.extractDocument!(filePath, source, 'cfml', language, BUDGET_MS), `${filePath}: kernel read`).not.toThrow();
    const viaKernel = tryKernelExtract(filePath, source, language, 'cfml');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();
    expectSame(filePath, viaKernel!, reference(filePath, source, language));

    const routed = extractFromSource(filePath, source, language);
    process.env.CODEGRAPH_KERNEL = '0';
    const unrouted = extractFromSource(filePath, source, language);
    delete process.env.CODEGRAPH_KERNEL;
    expectSame(`${filePath} (extractFromSource)`, routed, unrouted);
    return viaKernel!;
  }

  /** The `defer:` message the kernel gives for `source`. */
  function deferral(filePath: string, source: string, budgetMs = BUDGET_MS, language = cfmlLanguage(filePath)): string {
    try {
      kernel.extractDocument!(filePath, source, 'cfml', language, budgetMs);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    return '(read)';
  }

  /** The deferred document's result through extractFromSource is the reference's. */
  function assertFallback(filePath: string, source: string, language = cfmlLanguage(filePath)): void {
    expect(tryKernelExtract(filePath, source, language, 'cfml'), `${filePath} defers`).toBeNull();
    expectSame(`${filePath} (fallback)`, extractFromSource(filePath, source, language), reference(filePath, source, language));
  }

  describe('fixtures', () => {
    const FIXTURES = [
      'torture.cfc', 'torture.cfs', 'torture-interface.cfc', 'torture-template.cfm', 'torture-component.cfc',
      'torture-markup.cfm', 'torture-interface-tags.cfc', 'broken-shapes.cfc', 'broken-template.cfm',
      'broken-script.cfs', 'broken-wide.cfs',
    ];
    for (const name of FIXTURES) {
      it(`${name}: every branch, as written, CRLF and BOM`, () => {
        const text = lf(fixture(name));
        const ext = path.extname(name);
        const result = assertParity(`src/${name}`, text);
        assertParity(`src/crlf-${name}`, crlf(text));
        assertParity(`src/bom-${name}`, '﻿' + text);
        // The same text as each other extension: the mode is the text's, the language the path's.
        for (const other of ['.cfc', '.cfm', '.cfs'].filter((e) => e !== ext)) assertParity(`src/as${other}`, text);
        expect(result.nodes.length).toBeGreaterThan(2);
      });
    }

    it('torture-component.cfc: the quirks the reference has, pinned on the kernel', () => {
      const filePath = 'models/torture-component.cfc';
      const text = lf(fixture('torture-component.cfc'));
      const result = assertParity(filePath, text);
      const node = (kind: string, name: string) => result.nodes.find((n) => n.kind === kind && n.name === name);
      const refs = result.unresolvedReferences.map((r) => `${r.referenceKind} ${r.referenceName}`);
      // The class is named by its attribute; a second component after the close is another class.
      expect(node('class', 'Named')).toBeTruthy();
      expect(result.nodes.filter((n) => n.kind === 'class').length).toBe(2);
      // Inheritance: split on commas, trimmed, the empty name dropped.
      expect(refs).toContain('extends base.Thing');
      expect(refs.filter((r) => r.startsWith('implements'))).toEqual(['implements IOne', 'implements ITwo']);
      // Visibility; `returntype=""` is an empty string, not an absent one.
      expect(node('method', 'secret')?.visibility).toBe('private');
      expect(node('method', 'secret')?.returnType).toBe('');
      expect(node('method', 'unquoted')?.visibility).toBe('internal');
      expect(node('method', 'remoteOne')?.visibility).toBe('public');
      // A function inside a function is skipped whole, body included; one with no name is nothing.
      expect(result.nodes.some((n) => n.name === 'skipped')).toBe(false);
      expect(refs).not.toContain('calls neverSeen');
      expect(refs).not.toContain('calls emptyName');
      // Includes are imports, a template with a hash in it none.
      expect(refs).toContain('imports views/row.cfm');
      expect(refs).toContain('imports config/top.cfm');
      // Every node and reference carries the file's language.
      expect(new Set(result.nodes.map((n) => n.language))).toEqual(new Set(['cfml']));
      expect(new Set(result.unresolvedReferences.map((r) => r.language))).toEqual(new Set(['cfml']));
    });

    it('a bare-script .cfs is the file component, named after the file', () => {
      const result = assertParity('lib/torture.cfs', lf(fixture('torture.cfs')));
      expect(new Set(result.nodes.map((n) => n.language))).toEqual(new Set(['cfscript']));
    });
  });

  describe('inline texts', () => {
    for (const [label, text] of CFML_INLINE) {
      it(label, () => {
        for (const p of ['models/Inline.cfc', 'views/inline.cfm', 'lib/inline.cfs']) {
          assertParity(p, text);
          assertParity(p, crlf(text));
          assertParity(p, '﻿' + text);
        }
      });
    }

    it('paths name the component and the file as the reference does', () => {
      for (const p of CFML_PATHS) assertParity(p, '<cfcomponent><cffunction name="a"><cfset b()></cffunction></cfcomponent>\n');
      // A bare script's file node is the cfscript walker's, which names it by
      // the last segment after either separator where TreeSitterExtractor takes
      // `path.basename` (on POSIX `/` alone, a trailing one dropped): a walker's
      // difference, in every language, for a path the two name apart (`a\b.cfc`
      // on POSIX, `dir/`), which a document does not change.
      const walkerNamesAlike = (q: string) => path.basename(q) === (q.split(/[/\\]/).pop() || q);
      for (const p of CFML_PATHS.filter(walkerNamesAlike)) {
        assertParity(p, 'component { function a() { return b(); } }\n');
      }
    });

    it('the re-parse loop: 17 unclosed scripts, each blanked in turn, end within the bound', () => {
      const text = Array.from({ length: 17 }, (_, i) => `<cfscript>\n  var s${i} = "open;\n  f${i}();\n</cfscript>\n<cfset between${i}()>\n`).join('');
      assertParity('views/loop.cfm', text);
    });

    // Each way through the loop (an unclosed <cfscript> blanked and the tag
    // text parsed again), as written, with CRLF, and with a character outside
    // the BMP before the first block.
    const blocks = (n: number, quote = '"') =>
      Array.from({ length: n }, (_, i) => `<cfscript>\n  var s${i} = ${quote}open;\n  f${i}();\n</cfscript>\n<cfset between${i}()>\n`).join('');
    const LOOP: Array<[string, string]> = [
      ['an unclosed block under an ERROR', '<cfset before()>\n<cfscript>\n  var s = "open;\n  f();\n</cfscript>\n<cfset after()>\n'],
      ['a block a later quote closes', "<cfscript>\n  x = 'open;\n</cfscript>\n<p>it's prose</p>\n<cfscript>\n  ok();\n</cfscript>\n<cfset tail()>\n"],
      ['a block closed by a later block\'s close tag', '<cfscript>\n  x = "a;\n</cfscript>\n<p>markup()</p>\n<cfscript>\n  y = "b;\n  g();\n</cfscript>\n<cfset tail()>\n'],
      ['</cfscript> in a terminated string, one block', '<cfscript>\n  var s = "</cfscript>";\n  after();\n</cfscript>\n<cfset tail()>\n'],
      ['17 blocks', blocks(17)],
      ['18 blocks', blocks(18)],
      ['18 blocks, single quotes', blocks(18, "'")],
      ['a block blanked twice', '<cfscript>\n  a = "x</cfscript> b = "y</cfscript>\n  c();\n</cfscript>\n<cfset d()>\n<cfscript>\n  e = "z;\n</cfscript>\n'],
      ['a <cfscript> with no content', '<cfscript></cfscript>\n<cfscript>\n</cfscript>\n<cfset a()>\n<cfscript>'],
      ['an unclosed block with no close after it', '<cfset a()>\n<cfscript>\n  var s = "open;\n  f();\n'],
      ['nested components', '<cfcomponent>\n<cfcomponent name="Inner">\n<cffunction name="f"><cfscript>\n  x = "open;\n</cfscript><cfset g()></cffunction>\n</cfcomponent>\n<cffunction name="h"><cfset k()></cffunction>\n</cfcomponent>\n'],
      ['a component with no close tag', '<cfcomponent>\n<cffunction name="f">\n<cfscript>\n  x = "open;\n  y();\n</cfscript>\n</cffunction>\n<cfscript>\n  z();\n</cfscript>\n'],
    ];
    for (const [label, text] of LOOP) {
      it(`the re-parse loop: ${label}`, () => {
        const at = text.indexOf('<cfscript');
        for (const t of [text, crlf(text), text.slice(0, at) + '𝒳😀 ' + text.slice(at)]) {
          assertParity('views/loop.cfm', t);
          assertParity('models/Loop.cfc', t);
        }
      });
    }
  });

  describe('deferral classes', () => {
    it('tag-timeout: a tag text that parses past the deadline', () => {
      const text = '<cfset a = f()>\n<p>#g()#</p>\n'.repeat(20_000);
      expect(deferral('views/T.cfm', text, 0)).toMatch(/^defer: tag-timeout: a parse of the tag text ran past the document's parse budget/);
    });

    it('part-timeout: a part that parses past the deadline', () => {
      const text = 'component {\n' + '  function f() { return g(1, 2, 3); }\n'.repeat(20_000) + '}\n';
      expect(deferral('models/T.cfc', text, 0)).toMatch(/^defer: part-timeout: a cfscript part ran past the document's parse budget \(timeout:/);
    });

    it('tag-depth: markup nested past the walk', () => {
      const text = '<cfif a()>'.repeat(1_200) + '<cfset deep()>' + '</cfif>'.repeat(1_200);
      expect(deferral('views/D.cfm', text)).toMatch(/^defer: tag-depth: the tag walk passed 1000 levels/);
      assertFallback('views/D.cfm', text);
    });

    it('the guards: a part nested past the walker', () => {
      const text = `component {\n  function f() { return ${'('.repeat(100_000)}1${')'.repeat(100_000)}; }\n}\n`;
      expect(deferral('models/G.cfc', text)).toMatch(/^defer: nesting too deep for the native walker/);
      assertFallback('models/G.cfc', text);
    });

    // No text is known to reach the others: part-deferred (the cfscript
    // walker's `cfscript shape outside the ported surface`, met on no corpus,
    // damaged, scrambled or random text), part-errors (a part's walker wrote an
    // error the document cannot read: no walker writes one, pinned by the Rust
    // test in parts.rs), part-preparse (cfscript and cfquery have no hook) and
    // tag-range (a line below 1 or a column below 0, which the reference's own
    // arithmetic would give and the walk's positions do not).
  });

  describe('parts read alone', () => {
    it('cfscript and cfquery parts equal new TreeSitterExtractor', () => {
      const parts: Array<[string, Language]> = [
        [lf(fixture('torture.cfc')), 'cfscript'],
        [lf(fixture('torture.cfs')), 'cfscript'],
        [lf(fixture('broken-script.cfs')), 'cfscript'],
        ['function a() { return b( ; }\n', 'cfscript'],
        ['', 'cfscript'],
        ['SELECT * FROM t WHERE a = #f()# AND b = <cfqueryparam value="#g()#">\n', 'cfquery'],
        ['SELECT ( FROM WHERE = #\n', 'cfquery'],
      ];
      for (const [content, language] of parts) {
        for (const text of [content, crlf(content)]) {
          const viaKernel = decodeExtractBuffers(kernel.debugPart!('src/Part.cfc', text, language, BUDGET_MS), 'src/Part.cfc', language);
          expectSame(`part (${language})`, viaKernel, new TreeSitterExtractor('src/Part.cfc', text, language).extract());
        }
      }
    });
  });

  describe('scanners', () => {
    it('isBareScriptCfml equals the reference', () => {
      const texts = [
        '', '\n', ' ', '﻿', '<', ' <', '﻿<', '// x\n<', '// x', '/* x */<', '/* x', '/', '/x', 'x', ' <', '\r\n\t<',
        ...CFML_INLINE.map(([, t]) => t),
      ];
      for (const t of texts) expect(JSON.parse(kernel.debugDocument!('isBareScriptCfml', t, '')), JSON.stringify(t)).toBe(isBareScriptCfml(t));
    });
  });

  describe('routing', () => {
    const tags = '<cfcomponent>\n<cffunction name="a"><cfset b()></cffunction>\n</cfcomponent>\n';
    const script = 'component {\n  function a() { return b(); }\n}\n';

    it('CFML is routed by default, and the contract lists it as a document and not as a language', () => {
      expect(kernelRoutes('cfml')).toBe(true);
      const info = kernel.contractInfo();
      expect(info.documents).toContain('cfml');
      expect(info.languages).not.toContain('cfml');
      for (const [p, t] of [['m/R.cfc', tags], ['v/r.cfm', tags], ['l/r.cfs', script], ['m/S.cfc', script]] as const) {
        expect(tryKernelExtract(p, t, cfmlLanguage(p), 'cfml'), p).not.toBeNull();
      }
    });

    it('the kill switch keeps the TypeScript path, alone and with CODEGRAPH_KERNEL_LANGS=all', () => {
      process.env.CODEGRAPH_KERNEL = '0';
      expect(kernelRoutes('cfml')).toBe(false);
      expect(tryKernelExtract('m/R.cfc', tags, 'cfml', 'cfml')).toBeNull();
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      expect(kernelRoutes('cfml')).toBe(false);
      expect(tryKernelExtract('l/r.cfs', script, 'cfscript', 'cfml')).toBeNull();
    });

    it('CODEGRAPH_KERNEL_LANGS: cfml routes the documents, cfscript the parts alone', () => {
      // `cfml` without `cfscript`: every CFML file is a document; its parts are read inside it.
      process.env.CODEGRAPH_KERNEL_LANGS = 'cfml';
      expect(kernelRoutes('cfml')).toBe(true);
      expect(kernelRoutes('cfscript')).toBe(false);
      for (const [p, t] of [['m/R.cfc', tags], ['v/r.cfm', tags], ['l/r.cfs', script]] as const) {
        expect(tryKernelExtract(p, t, cfmlLanguage(p), 'cfml'), p).not.toBeNull();
      }
      // `cfscript` without `cfml`: no document; the CFML extractor reads each file, its cfscript parts through the kernel.
      process.env.CODEGRAPH_KERNEL_LANGS = 'cfscript';
      expect(kernelRoutes('cfml')).toBe(false);
      for (const [p, t] of [['m/R.cfc', tags], ['v/r.cfm', tags], ['l/r.cfs', script]] as const) {
        expect(tryKernelExtract(p, t, cfmlLanguage(p), 'cfml'), p).toBeNull();
      }
      expect(tryKernelExtract('l/r.cfs', script, 'cfscript')).not.toBeNull();
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      expect(kernelRoutes('cfml')).toBe(true);
    });

    it("a part call is never a document: the same path, text and language reach the cfscript walker", () => {
      // A `.cfs` file's bare-script part is the file itself: path, text and language.
      // Without the explicit kind it is a part, whatever the path says.
      const viaPart = tryKernelExtract('l/r.cfs', script, 'cfscript')!;
      expectSame('part', viaPart, new TreeSitterExtractor('l/r.cfs', script, 'cfscript').extract());
      const viaDocument = tryKernelExtract('l/r.cfs', script, 'cfscript', 'cfml')!;
      expectSame('document', viaDocument, reference('l/r.cfs', script));
      // A document named `<anonymous>` is renamed after the file; the part keeps the walker's name.
      expect(viaPart.nodes.some((n) => n.name === '<anonymous>')).toBe(true);
      expect(viaDocument.nodes.some((n) => n.name === '<anonymous>')).toBe(false);
    });

    it("the memos: a .cfs document that defers does not answer its own part's call", () => {
      const deep = `component {\n  function f() { return ${'('.repeat(100_000)}1${')'.repeat(100_000)}; }\n}\n`;
      const calls: string[] = [];
      const k = kernel as unknown as { extractFile: KernelModule['extractFile'] };
      const extractFile = k.extractFile.bind(kernel);
      k.extractFile = ((filePath: string, content: string, language: string, budget?: number, sig?: string) => {
        calls.push(language);
        return extractFile(filePath, content, language, budget, sig);
      }) as KernelModule['extractFile'];
      try {
        expect(tryKernelExtract('l/deep.cfs', deep, 'cfscript', 'cfml')).toBeNull();
        // The document's deferral is held under its kind: the part call goes to the walker.
        tryKernelExtract('l/deep.cfs', deep, 'cfscript');
        expect(calls).toEqual(['cfscript']);
        // And the document's own retry is answered from the memo.
        expect(tryKernelExtract('l/deep.cfs', deep, 'cfscript', 'cfml')).toBeNull();
        expect(calls).toEqual(['cfscript']);
      } finally {
        k.extractFile = extractFile;
      }
      expectSame('deferred .cfs', extractFromSource('l/deep.cfs', deep, 'cfscript'), reference('l/deep.cfs', deep));
    });

    it('a binary whose contract lists no documents keeps the TypeScript path, parts through the kernel', () => {
      const mod = kernel as unknown as { contractInfo: () => Record<string, unknown> };
      const original = mod.contractInfo;
      try {
        mod.contractInfo = () => {
          const info = original.call(kernel);
          delete info.documents;
          return info;
        };
        resetKernelForTests();
        expect(getKernel()).not.toBeNull();
        expect(kernelRoutes('cfml')).toBe(false);
        expect(kernelRoutes('cfscript')).toBe(true);
        expect(tryKernelExtract('m/R.cfc', tags, 'cfml', 'cfml')).toBeNull();
        expectSame('older contract', extractFromSource('m/R.cfc', tags, 'cfml'), reference('m/R.cfc', tags));
      } finally {
        mod.contractInfo = original;
        resetKernelForTests();
      }
      expect(kernelRoutes('cfml')).toBe(true);
    });

    it('the undecoded fast path: .cfc and .cfm as documents, a .cfs left to extractFromSource', () => {
      for (const [p, t] of [['m/Fast.cfc', lf(fixture('torture-component.cfc'))], ['v/fast.cfm', lf(fixture('torture-markup.cfm'))], ['m/Script.cfc', lf(fixture('torture.cfc'))]] as const) {
        const raw = tryKernelExtractRaw(p, t, 'cfml');
        expect(raw, p).not.toBeNull();
        const decoded = decodeExtractBuffers(raw!.buffers as Parameters<typeof decodeExtractBuffers>[0], p, 'cfml');
        const viaKernel = tryKernelExtract(p, t, 'cfml', 'cfml')!;
        expectSame(`fast path ${p}`, decoded, viaKernel);
        expect(raw!.errors).toEqual(viaKernel.errors);
        expect(commonJsRequireRefs(p, t, 'cfml')).toEqual([]);
      }
      // The worker keeps a `.cfs` file off the fast path: the raw entry reads cfscript as a walker language.
      const worker = fs.readFileSync(path.join(__dirname, '..', 'src', 'extraction', 'parse-worker.ts'), 'utf8');
      expect(worker).toMatch(/language !== 'cfscript'/);
    });
  });
});

/**
 * MyBatis and iBatis mapper XML: every `.xml` file is a document of kind
 * `mybatis` in an `xml` file (mybatis-extractor.ts, codegraph-kernel/src/doc/
 * mybatis.rs). No parts: the kernel scans the text itself, its comments
 * blanked first, and must give what the MyBatisExtractor gives, in emission
 * order. XML that is no mapper gives the file node alone.
 */
const MYBATIS_INLINE: Array<[string, string]> = [
  ['empty file', ''],
  ['one newline', '\n'],
  ['pom.xml', '<?xml version="1.0"?>\n<project>\n  <artifactId>demo</artifactId>\n  <dependencies><dependency><groupId>org.mybatis</groupId></dependency></dependencies>\n</project>\n'],
  ['Spring beans naming a mapper', '<beans>\n  <bean id="m" class="org.mybatis.spring.mapper.MapperFactoryBean"><property name="mapperInterface" value="a.B"/></bean>\n</beans>\n'],
  ['Android layout', '<LinearLayout xmlns:android="x"><TextView android:id="@+id/t" android:text="𝒳"/></LinearLayout>'],
  ['<mappers> config and <sqlMapConfig>', '<configuration><mappers><mapper resource="a/B.xml"/></mappers></configuration>\n<sqlMapConfig><sqlMap resource="c.xml"/></sqlMapConfig>\n'],
  ['minimal mapper', '<mapper namespace="a.B"><select id="x">SELECT 1</select></mapper>'],
  ['single-quoted namespace and id', "<mapper namespace='a.B'>\n<select id='x' resultType='T'>SELECT 1</select>\n</mapper>\n"],
  ['mixed quotes close nothing', '<mapper namespace="a.B\'>\n<select id="x">1</select></mapper>\n<sqlMap namespace=\'S\'><select id="y">2</select></sqlMap>'],
  ['mapper without a namespace, then an sqlMap', '<mapper>\n<select id="a">1</select>\n</mapper>\n<sqlMap>\n<select id="M.b">2</select>\n</sqlMap>\n'],
  ['mapper without a namespace and no sqlMap', '<mapper>\n<select id="a">1</select>\n</mapper>\n'],
  ['an empty namespace is none', '<mapper namespace=""><select id="a">1</select></mapper><sqlMap namespace=""><select id="b">2</select></sqlMap>'],
  ['namespaced sqlMap with every verb', "<sqlMap namespace='Account'>\n<select id='get'>1</select><insert id='i'>2</insert><update id='u'>3</update><delete id='d'>4</delete>\n<sql id='f'>5</sql><statement id='s'>6</statement><procedure id='p'>7</procedure>\n</sqlMap>\n"],
  ['statement and procedure are iBatis only', '<mapper namespace="a"><statement id="s">1</statement><procedure id="p">2</procedure><select id="q">3</select></mapper>'],
  ['the root has no closing tag', '<mapper namespace="a.B">\n<select id="x">1</select>\n<select id="y">2</select>\n'],
  ['the root closes early', '<mapper namespace="a.B"><select id="x">1</select></mapper><select id="after">2</select>'],
  ['the root tag never ends', '<mapper namespace="a.B" <select id="x">1</select'],
  ['a boundary after the tag', '<mapperX namespace="no"><select id="n">0</select></mapperX>\n<mapper-ish namespace="yes"><select id="m">1</select></mapper-ish>'],
  ['the namespace comes after another attribute', '<mapper xmlns="x" data-namespace="dataNs" namespace="real"><select id="a">1</select></mapper>'],
  ['spaces of every kind around =', '<mapper namespace\t=　"a.B"><select id =﻿"x" resultType\n=\n\'T\'>1</select></mapper>'],
  ['a statement without an id', '<mapper namespace="a"><select>no id <include refid="x"/></select><select id="b">1</select></mapper>'],
  ['an id that is empty, then one that is not', '<mapper namespace="a"><select id="" id="b">1</select></mapper>'],
  ['data-id and databaseId', '<mapper namespace="a"><select databaseId="d" data-id="b">1</select><select databaseid="x" uuid="y">2</select></mapper>'],
  ['vendor-split pair on one line', '<mapper namespace="a"><select id="x" databaseId="oracle">1</select><select id="x" databaseId="mysql">2</select></mapper>'],
  ['unclosed statements before a closed one', '<mapper namespace="a"><select id="u1"><insert id="u2"><update id="ok">1</update><delete id="u3"></mapper>'],
  ['a self-closing statement swallows the next', '<mapper namespace="a"><select id="s"/><insert id="i">1</insert></select><sql id="f">2</sql></mapper>'],
  ['close tags with spaces and other spaces', '<mapper namespace="a"><select id="s">1</select\n><sql id="f">2</sql　><update id="u">3</update\u0085></update></mapper>'],
  ['a close that is no verb', '<mapper namespace="a"><select id="s">1</selectx></select2></select></mapper>'],
  ['nested statements', '<mapper namespace="a"><select id="outer"><sql id="inner">1</sql> 2</select></mapper>'],
  ['<selectKey> and <sqlx> are no verbs', '<mapper namespace="a"><insert id="i"><selectKey keyProperty="k">SELECT 1</selectKey>INSERT</insert><sqlx id="n">x</sqlx></mapper>'],
  ['includes of every shape', '<mapper namespace="a.B"><select id="s"><include refid="f"/> <include refid=\'n.f\' /> <include refid="x.y.z.f"/> <include data-refid="d"/> <includes refid="no"/></select></mapper>'],
  ['two refids before the tag ends, and one after', '<mapper namespace="a"><select id="s"><include refid="first" refid="second"/><include x="1"> refid="after"</select></mapper>'],
  ['a refid that runs past the >', '<mapper namespace="a"><select id="s"><include refid="a>b"/></select></mapper>'],
  ['includes on later lines', '<mapper namespace="a">\n<select id="s">\n  SELECT\n  <include\n     refid="cols"/>\n  FROM t <include refid="w"/>\n</select>\n</mapper>\n'],
  ['includes in an sqlMap without a namespace', '<sqlMap><select id="M.s"><include refid="cols"/><include refid="Other.cols"/></select><sql id="cols">a</sql></sqlMap>'],
  ['comments: statements and includes inside, CDATA', '<mapper namespace="a">\n<!-- <select id="c">x</select> -->\n<select id="s"><!-- <include refid="ghost"/> --><![CDATA[ <!-- data --> ]]><include refid="real"/></select>\n</mapper>'],
  ['a comment that never closes', '<mapper namespace="a"><select id="s">1</select>\n<!-- <select id="t">2</select>\n'],
  ['a CDATA that never closes', '<mapper namespace="a"><select id="s"><![CDATA[ <!-- </select>'],
  ['a comment in the root tag', '<mapper <!-- namespace="hidden" --> namespace="shown"><select id="s">1</select></mapper>'],
  ['<!--> and <!---> do not close themselves', '<mapper namespace="a"><!--> <select id="x">1</select> --><!---> <select id="y">2</select> --><select id="z">3</select></mapper>'],
  ['the preview: tags, spaces and < without >', '<mapper namespace="a"><select id="s">\n\t SELECT  *\r\n FROM t <where> a <> b < c </where>\n</select><select id="t">x < y and z</select><select id="u">a <b c</select></mapper>'],
  ['the preview: JavaScript spaces', '<mapper namespace="a"><select id="s">﻿ a b c\u0085d　</select></mapper>'],
  ['the preview: 200 units, cut', `<mapper namespace="a"><select id="s">${'col_name, '.repeat(40)}</select></mapper>`],
  ['the preview: a pair just before the cut', `<mapper namespace="a"><select id="s">${'a'.repeat(198)}😀tail</select></mapper>`],
  ['the preview: a pair right after the cut', `<mapper namespace="a"><select id="s">${'a'.repeat(200)}😀</select></mapper>`],
  ['the preview: a space at the cut', `<mapper namespace="a"><select id="s">${'a'.repeat(199)} 😀</select></mapper>`],
  ['the preview: tags count as one space', `<mapper namespace="a"><select id="s">${'<if test="x">ab</if>'.repeat(60)}</select></mapper>`],
  ['outside the BMP before every offset', '𝒳<mapper namespace="ns.𝒳"><select id="s𝒳" resultType="😀">é 😀 <include refid="f😀"/></select>\n😀<sql id="f">x</sql></mapper>😀'],
  ['lone CR line ends', '<mapper namespace="a">\r<select id="s">\r1\r</select>\r<sql id="f"><include refid="g"/></sql>\r</mapper>'],
  ['U+2028 is no line end', '<mapper namespace="a"> <select id="s"> 1</select>\n<sql id="f">2</sql></mapper>'],
  ['a last line outside the BMP', '<mapper namespace="a"><select id="s">1</select></mapper>\n😀𝒳'],
  ['the root after a long prologue', `${'<!-- x -->\n'.repeat(50)}<mapper namespace="a"><select id="s">1</select></mapper>`],
];

/** Paths: the file node is named by the last `/`-separated piece, or the whole path. */
const MYBATIS_PATHS = ['src/main/resources/mapper/UserMapper.xml', 'src\\main\\Win.xml', 'UPPER.XML', 'noext', 'dir/', 'a/b/c.mapper', ''];

describe.skipIf(!kernelBuilt)('kernel document parity: MyBatis', () => {
  let kernel: KernelModule;

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    delete process.env.CODEGRAPH_KERNEL;
    delete process.env.CODEGRAPH_KERNEL_LANGS;
    resetKernelForTests();
    kernel = getKernel()!;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  /** The kernel reads `source` (no deferral) and its result is the reference's, alone and through extractFromSource. */
  function assertParity(filePath: string, source: string): ExtractionResult {
    expect(() => kernel.extractDocument!(filePath, source, 'mybatis', 'xml', BUDGET_MS), `${filePath}: kernel read`).not.toThrow();
    const viaKernel = tryKernelExtract(filePath, source, 'xml');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();
    const reference = new MyBatisExtractor(filePath, source).extract();
    expectSame(filePath, viaKernel!, reference);

    const routed = extractFromSource(filePath, source, 'xml');
    process.env.CODEGRAPH_KERNEL = '0';
    const unrouted = extractFromSource(filePath, source, 'xml');
    delete process.env.CODEGRAPH_KERNEL;
    expectSame(`${filePath} (extractFromSource)`, routed, unrouted);
    return viaKernel!;
  }

  function deferral(filePath: string, source: string): string {
    try {
      kernel.extractDocument!(filePath, source, 'mybatis', 'xml', BUDGET_MS);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    return '(read)';
  }

  function assertFallback(filePath: string, source: string): void {
    expect(tryKernelExtract(filePath, source, 'xml'), `${filePath} defers`).toBeNull();
    const routed = extractFromSource(filePath, source, 'xml');
    expectSame(`${filePath} (fallback)`, routed, new MyBatisExtractor(filePath, source).extract());
  }

  describe('fixtures', () => {
    for (const name of ['mybatis-torture.xml', 'ibatis-torture.xml']) {
      it(`${name}: every shape, as written, CRLF and BOM`, () => {
        const text = lf(fixture(name));
        const result = assertParity(`src/main/resources/${name}`, text);
        assertParity(`src/main/resources/crlf-${name}`, crlf(text));
        assertParity(`src/main/resources/bom-${name}`, '﻿' + text);
        expect(result.nodes.length).toBeGreaterThan(8);
        expect(result.unresolvedReferences.length).toBeGreaterThan(1);
      });
    }

    it('mybatis-torture.xml: the quirks the reference has, pinned on the kernel', () => {
      const filePath = 'src/main/resources/mybatis-torture.xml';
      const text = lf(fixture('mybatis-torture.xml'));
      const result = assertParity(filePath, text);
      const methods = result.nodes.filter((n) => n.kind === 'method');
      const qualified = methods.map((n) => n.qualifiedName);
      const refs = result.unresolvedReferences.map((r) => r.referenceName);
      const lineOf = (needle: string): number => text.split('\n').findIndex((l) => l.includes(needle)) + 1;
      // The file node's id is a hash, not `file:<path>`.
      expect(result.nodes[0]!.id).not.toBe(`file:${filePath}`);
      expect(result.nodes[0]!.name).toBe('mybatis-torture.xml');
      // Commented out: no node, no reference; the second root is not read.
      expect(qualified).not.toContain('com.example.mapper.UserMapper::commentedOut');
      expect(refs).not.toContain('com.example.mapper.UserMapper::Ghost');
      expect(qualified.some((q) => q.includes('afterTheFirstRoot'))).toBe(false);
      // A vendor-split pair keeps both nodes, with different ids, on one line.
      const dual = methods.filter((n) => n.name === 'dual');
      expect(dual).toHaveLength(2);
      expect(dual[0]!.id).not.toBe(dual[1]!.id);
      expect(dual.map((n) => n.signature)).toEqual(['SELECT databaseId=oracle', 'SELECT databaseId=mysql']);
      // A `</select>` in CDATA closes the statement; `data-id` is an id; a statement without one is skipped.
      expect(methods.find((n) => n.name === 'cdataCloses')?.docstring).toBe("<![CDATA[ SELECT '");
      expect(qualified).toContain('com.example.mapper.UserMapper::dataIdQuirk');
      expect(refs).not.toContain('com.example.mapper.UserMapper::Skipped');
      // A self-closing statement runs to the next `</select>`, swallowing the update.
      expect(qualified).toContain('com.example.mapper.UserMapper::selfClosing');
      expect(qualified).not.toContain('com.example.mapper.UserMapper::swallowed');
      // Two refids in one tag: the last; a qualified refid splits on its last dot.
      expect(refs).toContain('com.example.mapper.UserMapper::second');
      expect(refs).not.toContain('com.example.mapper.UserMapper::first');
      expect(refs).toContain('com.a.b.c.Shared::Order_By');
      // An include's line is its `<include`, a statement's end line its closing tag's.
      expect(result.unresolvedReferences.find((r) => r.referenceName.endsWith('::multiLine'))?.line).toBe(lineOf('refid="multiLine"') - 1);
      const selectById = methods.find((n) => n.name === 'selectById')!;
      expect([selectById.startLine, selectById.endLine]).toEqual([lineOf('id="selectById"'), lineOf('id="selectById"') + 5]);
      expect(selectById.signature).toBe('SELECT param=long result=com.example.model.User');
      // The docstring is cut at 200 units; `a < b ... >` is one tag to the preview.
      expect(methods.find((n) => n.name === 'longSql')!.docstring!.length).toBe(200);
      expect(methods.find((n) => n.name === 'lessThan')?.docstring).toBe('SELECT * FROM t WHERE a d AND e < f');
      // References carry neither a path nor a language; column 0.
      for (const r of result.unresolvedReferences) {
        expect(r.filePath).toBeUndefined();
        expect(r.language).toBeUndefined();
        expect(r.column).toBe(0);
      }
    });
  });

  describe('inline texts', () => {
    for (const [label, text] of MYBATIS_INLINE) {
      it(label, () => {
        assertParity('src/main/resources/Inline.xml', text);
        assertParity('src/main/resources/InlineCrlf.xml', crlf(text));
        assertParity('src/main/resources/InlineBom.xml', '﻿' + text);
      });
    }

    it('paths name the file node as the reference does', () => {
      const text = '<mapper namespace="a.B"><select id="x"><include refid="f"/></select></mapper>\n';
      for (const p of MYBATIS_PATHS) {
        assertParity(p, text);
        assertParity(p, '<project/>\n');
      }
    });
  });

  describe('deferral classes', () => {
    it('preview-surrogate: a docstring whose cut halves a character outside the BMP', () => {
      for (const text of [
        `<mapper namespace="a"><select id="s">${'a'.repeat(199)}😀</select></mapper>`,
        `<mapper namespace="a"><select id="t"> <b> ${'a '.repeat(99)}b𝒳𝒳</b></select></mapper>`,
      ]) {
        expect(deferral('src/P.xml', text)).toMatch(/^defer: preview-surrogate: a statement's 200-unit docstring cuts a character outside the BMP in half/);
        assertFallback('src/P.xml', text);
        // The reference's own docstring holds half of the pair.
        const doc = new MyBatisExtractor('src/P.xml', text).extract().nodes[1]!.docstring!;
        expect(doc.length).toBe(200);
        expect(doc.charCodeAt(199)).toBeGreaterThanOrEqual(0xd800);
        expect(doc.charCodeAt(199)).toBeLessThan(0xdc00);
      }
    });

    it('the guards: rows past the arena budget', () => {
      // A long namespace repeated in every statement's qualified name.
      const text = `<mapper namespace="${'n'.repeat(100_000)}">${'<sql id="a"></sql>'.repeat(1000)}</mapper>`;
      expect(deferral('src/G.xml', text)).toMatch(/^defer: the walk passed its arena budget/);
      assertFallback('src/G.xml', text);
    });
  });

  describe('routing', () => {
    const text = '<mapper namespace="a.B"><select id="x">SELECT 1</select></mapper>\n';

    it('XML is routed by default, and the contract lists mybatis as a document', () => {
      expect(kernelRoutes('xml')).toBe(true);
      const info = kernel.contractInfo();
      expect(info.documents).toContain('mybatis');
      expect(info.languages).not.toContain('xml');
      expect(info.languages).not.toContain('mybatis');
      expect(tryKernelExtract('src/R.xml', text, 'xml')).not.toBeNull();
    });

    it('the kill switch keeps the TypeScript path, alone and with CODEGRAPH_KERNEL_LANGS=all', () => {
      process.env.CODEGRAPH_KERNEL = '0';
      expect(kernelRoutes('xml')).toBe(false);
      expect(tryKernelExtract('src/R.xml', text, 'xml')).toBeNull();
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      expect(kernelRoutes('xml')).toBe(false);
      expect(tryKernelExtract('src/R.xml', text, 'xml')).toBeNull();
    });

    it('CODEGRAPH_KERNEL_LANGS routes it by name', () => {
      process.env.CODEGRAPH_KERNEL_LANGS = 'xml';
      expect(kernelRoutes('xml')).toBe(true);
      process.env.CODEGRAPH_KERNEL_LANGS = 'svelte,java';
      expect(kernelRoutes('xml')).toBe(false);
      expect(tryKernelExtract('src/R.xml', text, 'xml')).toBeNull();
      expectSame('not routed', extractFromSource('src/R.xml', text, 'xml'), new MyBatisExtractor('src/R.xml', text).extract());
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      expect(kernelRoutes('xml')).toBe(true);
    });

    it('a binary whose contract lists no mybatis document keeps the TypeScript path', () => {
      const mod = kernel as unknown as { contractInfo: () => Record<string, unknown> };
      const original = mod.contractInfo;
      try {
        mod.contractInfo = () => {
          const info = original.call(kernel);
          info.documents = (info.documents as string[]).filter((d) => d !== 'mybatis');
          return info;
        };
        resetKernelForTests();
        expect(getKernel()).not.toBeNull();
        expect(kernelRoutes('xml')).toBe(false);
        expect(kernelRoutes('svelte')).toBe(true);
        expect(tryKernelExtract('src/R.xml', text, 'xml')).toBeNull();
        expectSame('older contract', extractFromSource('src/R.xml', text, 'xml'), new MyBatisExtractor('src/R.xml', text).extract());
      } finally {
        mod.contractInfo = original;
        resetKernelForTests();
      }
      expect(kernelRoutes('xml')).toBe(true);
    });

    it('the undecoded fast path decodes to the decoded result', () => {
      for (const t of [lf(fixture('mybatis-torture.xml')), lf(fixture('ibatis-torture.xml')), text, '<project/>\n']) {
        const raw = tryKernelExtractRaw('src/Fast.xml', t, 'xml');
        expect(raw).not.toBeNull();
        const decoded = decodeExtractBuffers(raw!.buffers as Parameters<typeof decodeExtractBuffers>[0], 'src/Fast.xml', 'xml');
        const viaKernel = tryKernelExtract('src/Fast.xml', t, 'xml')!;
        expectSame('fast path', decoded, viaKernel);
        expect(raw!.errors).toEqual(viaKernel.errors);
        expect(commonJsRequireRefs('src/Fast.xml', t, 'xml')).toEqual([]);
      }
    });
  });

  describe('the entry', () => {
    it('reads kind mybatis in an xml file only', () => {
      expect(() => kernel.extractDocument!('a.xml', '<mapper namespace="a"/>', 'mybatis', 'svelte', BUDGET_MS)).toThrow(/reads no document of kind mybatis in a svelte file/);
      expect(() => kernel.extractDocument!('a.xml', '<p/>', 'svelte', 'xml', BUDGET_MS)).toThrow(/reads no document/);
      // `extractFile` reads no document: no walker handles XML.
      expect(() => kernel.extractFile('a.xml', '<p/>', 'xml', BUDGET_MS)).toThrow(/language: xml/);
    });
  });
});

/**
 * Liquid: a template, or a Shopify theme's JSON template or section group (a
 * path ending in `.json`), read whole by the kernel (codegraph-kernel/src/doc/
 * liquid.rs) as liquid-extractor.ts reads it. It has no parts. Each text is
 * read as written, with CRLF line ends and with a byte order mark.
 */
const LIQUID_INLINE: Array<[string, string]> = [
  ['empty file', ''],
  ['one newline', '\n'],
  ['markup alone', '<p>{{ product.title }}</p>\n{{ "x" | t }}\n'],
  ['snippets, both quotes and trims', "{% render 'a' %}{%- include \"b\" -%}\n{%render'c'%}{% render \"d' %}\n"],
  ['a quote that never closes, an empty name', "{% render 'a %}{% render '' %}{% render \"\" %}{% render 'ok' %}\n"],
  ['names that are not the tag', "{% renders 'a' %}{% render_x 'b' %}{% sectionx 'c' %}{% section-s 'd' %}{% sections'e' %}\n"],
  ['sections and section groups', "{% section 'header' %}\n{% sections 'header-group' %}{%- section \"footer\" -%}\n"],
  ['a tag over lines', "{% render\n  'split'\n  , a: 1 %}\n{%\n assign\n x\n =\n 1\n%}\n"],
  ['the same name on one line', "{% render 'a' %}{% render 'a' %}{% include 'a' %}\n{% assign v = 1 %}{% capture v %}{% endcapture %}{% assign v = 2 %}\n"],
  ['comment and raw regions', "{% comment %}{% render 'a' %}{% endcomment %}{% render 'b' %}{% raw %}{% render 'c' %}{% endraw %}{% render 'd' %}\n"],
  ['a comment that never closes', "{% render 'a' %}{% comment %}{% render 'b' %}{% assign x = 1 %}\n{% schema %}{\"name\": \"S\"}{% endschema %}\n"],
  ['a raw region that never closes', "{% raw %}{% render 'a' %}\n{% schema %}{\"name\": \"S\"}{% endschema %}"],
  ['an end without a start, nested comments', "{% endcomment %}{% render 'a' %}{% comment %}{% comment %}{% endcomment %}{% render 'b' %}{% endcomment %}\n"],
  ['an inline comment and a hash tag', "{% # render 'a' %}{%- # x -%}{%#render 'b'%}\n"],
  ['tags with no name or no close', "{% %}{%%}{%- -%}{% 'x' %}{% render 'a' %}{% render 'b'\n"],
  ['a closer after a dash', "{% render 'a' --%}{% render 'b'-%}{% assign c = 1-%}\n"],
  ['JavaScript whitespace in tags', "{% render 'a'%}{%﻿assign　x = 1%}{%\u0085render 'b'%}\n"],
  ['a liquid tag', "{% liquid\n  assign a = 1\n  render 'r', x: a\n\tinclude \"i\"\n  section 's'\n  sections 'g'\n  capture c\n  endcapture\n%}\n"],
  ['comment and raw lines in a liquid tag', "{% liquid\n  comment\n  render 'no'\n  endcomment\n  render 'yes'\n  raw\n  assign no = 1\n  endraw\n  assign yes = 1\n  endraw\n  comment render 'x'\n  render 'still-suppressed'\n%}\n"],
  ['a liquid tag on one line, and lines that are no tag', "{% liquid render 'one' %}\n{% liquid\n  echo 'render \"x\"'\n  # render 'y'\n  renderx 'z'\n  render\t\t'tabs'\n  render  'spaces'\n %}\n"],
  ['a liquid tag in a silent region', "{% comment %}{% liquid\n render 'a'\n%}{% endcomment %}{% liquid\n render 'b'\n%}\n"],
  ['assigns', "{% assign a = 1 %}{% assign b-c = 2 %}{% assign d.e = 3 %}{% assign  f  =  4 %}{% assign g- = 5 %}{% assign h -= 6 %}{% assign 9i = 7 %}{% assign -j = 8 %}\n"],
  ['captures', "{% capture a %}{% capture 'b' %}{% capture \"c\" %}{% capture d-%}{% capture e-f-%}{% capture g.h %}{% capture 'i %}{% capture 'j\" %}{% capture k%}{% capture 'l'-%}\n"],
  ['captures in a liquid tag, at the end of a line', "{% liquid\n  capture a\n  capture 'b'\n  capture c-\n  capture d.e\n%}\n"],
  ['schema, a string name', '{% schema %}\n{"name": "Hero", "settings": []}\n{% endschema %}\n'],
  ['schema, a translated name', '{%- schema -%}{"name": {"fr": "Héros", "en": "Hero"}}{%- endschema -%}\n{% schema %}{"name": {"fr": "Héros"}}{% endschema %}\n'],
  ['schema, names that fall back', '{% schema %}{"name": ""}{% endschema %}{% schema %}{"name": 5}{% endschema %}{% schema %}{"name": true}{% endschema %}{% schema %}{"name": null}{% endschema %}{% schema %}{"title": "t"}{% endschema %}\n'],
  ['schema, an object name read in Object.values order', '{% schema %}{"name": {"fr": "F", "2": "Two", "1": "One"}}{% endschema %}{% schema %}{"name": {"en": "", "fr": "F"}}{% endschema %}{% schema %}{"name": {}}{% endschema %}\n'],
  ['schema, an array name', '{% schema %}{"name": ["First", "Second"]}{% endschema %}{% schema %}{"name": []}{% endschema %}\n'],
  ['schema, a name written twice', '{% schema %}{"name": "a", "name": "b"}{% endschema %}\n'],
  ['schema, not JSON', "{% schema %}{\"name\": \"a\",}{% endschema %}{% schema %}/* c */{\"name\": \"b\"}{% endschema %}{% schema %}{'name': 'c'}{% endschema %}{% schema %}{% endschema %}\n"],
  ['schema, escapes', '{% schema %}{"name": "a\\u0041\\ud83d\\ude00\\n\\t\\"q\\"\\/"}{% endschema %}\n'],
  ['schema, tags that are not its own', "{% schema -%}{\"name\": \"a\"}{% endschema %}{% schema - %}{\"name\": \"b\"}{% endschema %}{% schemas %}{\"name\": \"c\"}{% endschema %}{%schema%}{\"name\": \"d\"}{%endschema%}\n"],
  ['schema without its end, and an end before it', '{% endschema %}{% schema %}{"name": "a"}\n'],
  ['a schema inside a region, and one across its end', "{% comment %}{% schema %}{\"name\": \"in\"}{% endschema %}{% endcomment %}\n{% comment %}{% schema %}{% endcomment %}{\"name\": \"across\"}{% endschema %}{% schema %}{\"name\": \"after\"}{% endschema %}\n"],
  ['non-BMP before tags', "𝒳𝒳 {% render 'a' %} 😀 {% assign b = 1 %}\n𝒳 {% schema %}{\"name\": \"𝒳\"}{% endschema %}\n"],
  ['lone CR line ends', "{% render 'a' %}\r{% assign b = 1 %}\r{% liquid\r render 'c'\r%}"],
  ['U+2028 in the markup', "a {% render 'a' %} b\n{% assign c = 1 %}"],
  ['non-BMP on the last line', "{% render 'a' %}\n<p>𝒳𝒳</p>"],
];

/** Theme JSON texts: a path ending in `.json`. */
const LIQUID_JSON_INLINE: Array<[string, string]> = [
  ['empty', ''],
  ['an empty object', '{}'],
  ['the theme editor comment', '/*\n * IMPORTANT: auto-generated\n */\n{"sections": {"a": {"type": "main"}}, "order": ["a"]}\n'],
  ['trailing commas and line comments', '{\n  // c\n  "sections": {\n    "a": {"type": "x",},\n  },\n}\n'],
  ['each type once, in order, at its value', '{"sections": {"b": {"type": "two"}, "a": {"type": "one"}, "c": {"type": "two"}}}'],
  ['keys written twice', '{"sections": {"a": {"type": "first", "type": "second"}}, "sections": {"b": {"type": "no"}}}'],
  ['escapes and pairs', '{"sect\\u0069ons": {"a": {"type": "a\\/b\\u00e9\\ud83d\\ude00"}, "b": {"type": "tab\\tq\\""}}}'],
  ['non-BMP before a value', '{"sections": {"𝒳": {"type": "𝒳"}}}\n'],
  ['not an object', '["sections"]'],
  ['sections not an object', '{"sections": [{"type": "a"}]}'],
  ['types that are not strings', '{"sections": {"a": {"type": 1}, "b": {"type": null}, "c": "x", "d": {"type": {"x": "y"}}}}'],
  ['an unterminated comment', '{"sections": {"a": {"type": "a"}}} /* open'],
  ['an unterminated string', '{"sections": {"a": {"type": "a'],
  ['a line break in a string', '{"sections": {"a": {"type": "a\nb"}}}'],
  ['a control character in a string', '{"sections": {"a": {"type": "a\u0001"}}}'],
  ['an invalid escape', '{"sections": {"a": {"type": "a\\q"}}}'],
  ['an invalid unicode escape', '{"sections": {"a": {"type": "\\u12g4"}}}'],
  ['an invalid number', '{"n": 1., "sections": {"a": {"type": "a"}}}'],
  ['a missing colon', '{"sections" {"a": {"type": "a"}}}'],
  ['a missing comma', '{"x": 1 "sections": {"a": {"type": "a"}}}'],
  ['a leading comma', '{, "sections": {"a": {"type": "a"}}}'],
  ['an unknown word', '{"sections": {"a": {"type": "a"}}, "x": undefined}'],
  ['a second value', '{"sections": {"a": {"type": "a"}}} {}'],
  ['a byte order mark', '﻿{"sections": {"a": {"type": "a"}}}'],
  ['single quotes', "{'sections': {'a': {'type': 'a'}}}"],
  ['a lone CR between tokens', '{\r"sections":\r{"a":\r{"type":\r"a"}}}'],
];

const MALFORMED_SCHEMA = '{% schema %}{"name":{"en":{"bad":1}}}{% endschema %}';

describe('Liquid schema names', () => {
  it('indexes a malformed translation as schema and keeps the next section', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-liquid-schema-'));
    const graph = CodeGraph.initSync(root);
    try {
      fs.mkdirSync(path.join(root, 'sections'));
      fs.writeFileSync(path.join(root, 'sections/banner.liquid'), MALFORMED_SCHEMA);
      fs.writeFileSync(path.join(root, 'sections/hero.liquid'), '{% schema %}{"name":"Hero"}{% endschema %}');
      expect(await graph.indexAll()).toMatchObject({ success: true, filesIndexed: 2, filesErrored: 0 });
      expect(graph.getNodesInFile('sections/banner.liquid')).toContainEqual(expect.objectContaining({
        kind: 'constant', name: 'schema', qualifiedName: 'sections/banner.liquid::schema:schema',
      }));
      expect(graph.getNodesInFile('sections/hero.liquid')).toContainEqual(expect.objectContaining({
        kind: 'constant', name: 'Hero',
      }));
    } finally {
      graph.destroy();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['Hero', 'Hero'],
    [{ fr: 'Bannière', en: 'Banner' }, 'Banner'],
    [{ fr: 'Bannière', de: 'Banner' }, 'Bannière'],
    [{ fr: 'Bannière', en: { bad: 1 } }, 'schema'],
    [{ fr: ['Bannière'] }, 'schema'],
    [{ en: '' }, 'schema'],
  ] as const)('selects a string for %j without exposing settings', (name, expected) => {
    const body = JSON.stringify({ name, settings: [{ default: 'private-setting' }] });
    const source = `\n  {% schema %}\n${body}\n{% endschema %}`;
    const result = new LiquidExtractor('sections/banner.liquid', source).extract();
    expect(result.nodes.find(n => n.kind === 'constant')).toMatchObject({
      name: expected, startLine: 2, startColumn: 2, endLine: 4, endColumn: 0,
    });
    expect(JSON.stringify(result.nodes)).not.toContain('private-setting');
  });
});

describe.skipIf(!kernelBuilt)('kernel document parity: Liquid', () => {
  let kernel: KernelModule;

  beforeAll(async () => {
    await initGrammars();
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    delete process.env.CODEGRAPH_KERNEL;
    delete process.env.CODEGRAPH_KERNEL_LANGS;
    resetKernelForTests();
    kernel = getKernel()!;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  /** The kernel reads `source` (no deferral) and its result is the reference's, alone and through extractFromSource. */
  function assertParity(filePath: string, source: string): ExtractionResult {
    expect(() => kernel.extractDocument!(filePath, source, 'liquid', 'liquid', BUDGET_MS), `${filePath}: kernel read`).not.toThrow();
    const viaKernel = tryKernelExtract(filePath, source, 'liquid');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();
    const reference = new LiquidExtractor(filePath, source).extract();
    expectSame(filePath, viaKernel!, reference);

    const routed = extractFromSource(filePath, source, 'liquid');
    process.env.CODEGRAPH_KERNEL = '0';
    const unrouted = extractFromSource(filePath, source, 'liquid');
    delete process.env.CODEGRAPH_KERNEL;
    expectSame(`${filePath} (extractFromSource)`, routed, unrouted);
    return viaKernel!;
  }

  function deferral(filePath: string, source: string): string {
    try {
      kernel.extractDocument!(filePath, source, 'liquid', 'liquid', BUDGET_MS);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    return '(read)';
  }

  function assertFallback(filePath: string, source: string): ExtractionResult {
    expect(tryKernelExtract(filePath, source, 'liquid'), `${filePath} defers`).toBeNull();
    const routed = extractFromSource(filePath, source, 'liquid');
    const reference = new LiquidExtractor(filePath, source).extract();
    expectSame(`${filePath} (fallback)`, routed, reference);
    return reference;
  }

  describe('fixtures', () => {
    for (const [name, filePath] of [
      ['torture.liquid', 'sections/torture.liquid'],
      ['torture-theme.json', 'templates/product.torture.json'],
    ] as const) {
      it(`${name}: every branch, as written, CRLF and BOM`, () => {
        const text = lf(fixture(name));
        const result = assertParity(filePath, text);
        assertParity(filePath.replace('torture', 'crlf'), crlf(text));
        assertParity(filePath.replace('torture', 'bom'), '﻿' + text);
        expect(result.nodes.length + result.unresolvedReferences.length).toBeGreaterThan(5);
      });
    }

    it('torture.liquid: the quirks the reference has, pinned on the kernel', () => {
      const filePath = 'sections/torture.liquid';
      const text = lf(fixture('torture.liquid'));
      const result = assertParity(filePath, text);
      const lineOf = (needle: string): number => text.split('\n').findIndex((l) => l.includes(needle)) + 1;
      // The file node: a hashed id, the last `/` segment, no isExported, the last line's length.
      const file = result.nodes[0]!;
      expect(file.kind).toBe('file');
      expect(file.id).not.toBe(`file:${filePath}`);
      expect(file.id).toMatch(/^file:[0-9a-f]{32}$/);
      expect(file.name).toBe('torture.liquid');
      expect(file.isExported).toBeUndefined();
      // References carry neither a file path nor a language.
      for (const r of result.unresolvedReferences) {
        expect(r.filePath).toBeUndefined();
        expect(r.language).toBeUndefined();
      }
      const refs = result.unresolvedReferences.map((r) => r.referenceName);
      expect(refs).toContain('snippets/card.liquid');
      expect(refs).toContain('snippets/mixed.liquid');
      expect(refs).toContain('sections/footer-group.json');
      expect(refs).toContain('snippets/line-card.liquid');
      expect(refs).toContain('snippets/one-line.liquid');
      // A tag written in a schema's JSON string is read: the schema is no silent region.
      expect(refs).toContain('snippets/in-schema.liquid');
      for (const hidden of ['not-a-snippet', 'raw-example', 'suppressed', 'raw-suppressed', 'inline-hash-comment', 'not-at-start', 'no']) {
        expect(refs, hidden).not.toContain(`snippets/${hidden}.liquid`);
      }
      // A tag split over lines keeps its first line, and an end column one full match past its start.
      const split = result.nodes.find((n) => n.kind === 'import' && n.name === 'split-line')!;
      expect(split.startLine).toBe(lineOf("'split-line'") - 1);
      expect(split.endLine).toBe(split.startLine);
      expect(split.signature).toBe("{% render\n     'split-line'");
      expect(split.endColumn - split.startColumn).toBe(split.signature!.length);
      // The second `card` on its line gets the column suffix.
      const cards = result.nodes.filter((n) => n.kind === 'import' && n.name === 'card');
      expect(cards).toHaveLength(2);
      expect(cards[1]!.id).toBe(`${cards[0]!.id}:${cards[1]!.startColumn}`);
      // Schema names: the `en` of a translation object, a second schema, and the default.
      expect(result.nodes.filter((n) => n.kind === 'constant').map((n) => n.name)).toEqual(['Hero', 'Second', 'schema']);
      // Variables: assigns, then captures.
      const variables = result.nodes.filter((n) => n.kind === 'variable').map((n) => n.name);
      expect(variables.slice(0, 2)).toEqual(['title-text', 'spaced']);
      expect(variables).toContain('trimmed');
      expect(variables).toContain('a-b');
      expect(variables).not.toContain('hidden');
      expect(variables).not.toContain('suppressed_var');
      // A column counts UTF-16 units: two units for each 𝒳.
      const astral = result.nodes.find((n) => n.kind === 'import' && n.name === 'after-astral')!;
      expect(astral.startColumn).toBe(text.split('\n')[lineOf('after-astral') - 1]!.indexOf('{%'));
    });

    it('torture-theme.json: each type once, at its value, the first of a key written twice', () => {
      const filePath = 'templates/product.torture.json';
      const text = lf(fixture('torture-theme.json'));
      const result = assertParity(filePath, text);
      expect(result.nodes).toHaveLength(1);
      expect(result.edges).toHaveLength(0);
      expect(result.unresolvedReferences.map((r) => r.referenceName)).toEqual([
        'sections/main-product.liquid',
        'sections/related-products.liquid',
        'sections/escaped/name.liquid',
        'sections/𝒳-section.liquid',
        'sections/first.liquid',
        'sections/last.liquid',
      ]);
      const main = result.unresolvedReferences[0]!;
      const line = text.split('\n')[main.line - 1]!;
      expect(line.slice(main.column)).toMatch(/^"main-product"/);
    });
  });

  describe('inline texts', () => {
    for (const [label, text] of LIQUID_INLINE) {
      it(label, () => {
        assertParity('sections/inline.liquid', text);
        assertParity('sections/inline-crlf.liquid', crlf(text));
        assertParity('sections/inline-bom.liquid', '﻿' + text);
      });
    }

    for (const [label, text] of LIQUID_JSON_INLINE) {
      it(`theme JSON: ${label}`, () => {
        assertParity('templates/inline.json', text);
        assertParity('sections/inline-crlf.json', crlf(text));
        assertParity('templates/inline-bom.json', '﻿' + text);
      });
    }

    it('paths: `.json` decides by case, and the file is named by its last `/` segment', () => {
      const template = "{% render 'a' %}{% assign b = 1 %}\n";
      const json = '{"sections": {"a": {"type": "main"}}}';
      for (const p of ['templates/index.json', 'templates/index.JSON', 'a.json.liquid', 'sections\\win.json', 'sections\\win.liquid', 'noext', 'dir/', '', 'UPPER.LIQUID']) {
        assertParity(p, template);
        assertParity(p, json);
      }
      expect(tryKernelExtract('templates/index.JSON', json, 'liquid')!.unresolvedReferences).toEqual([]);
      expect(tryKernelExtract('templates/index.json', json, 'liquid')!.unresolvedReferences.map((r) => r.referenceName)).toEqual(['sections/main.liquid']);
      expect(tryKernelExtract('dir/', template, 'liquid')!.nodes[0]!.name).toBe('dir/');
      expect(tryKernelExtract('a\\b.liquid', template, 'liquid')!.nodes[0]!.name).toBe('a\\b.liquid');
    });
  });

  describe('deferral classes', () => {
    it('json-depth: a theme file or a schema nested past the kernel readers', () => {
      const deepTheme = `{"sections": {"a": {"type": "t"}}, "x": ${'['.repeat(300)}${']'.repeat(300)}}`;
      expect(deferral('templates/deep.json', deepTheme)).toMatch(/^defer: json-depth: JSON nested more than 256 deep/);
      assertFallback('templates/deep.json', deepTheme);
      // Deep after an error: the reference's parser goes on reading after the property it skips.
      const afterError = `{"x" 1, "b": ${'['.repeat(300)}`;
      expect(deferral('templates/deep2.json', afterError)).toMatch(/^defer: json-depth:/);
      assertFallback('templates/deep2.json', afterError);
      // What an error skips is never nested into: read.
      assertParity('templates/skipped.json', `{x ${'{"a":'.repeat(300)}`);
      const deepSchema = `{% schema %}{"name": "n", "x": ${'['.repeat(300)}1${']'.repeat(300)}}{% endschema %}\n`;
      expect(deferral('sections/deep.liquid', deepSchema)).toMatch(/^defer: json-depth:/);
      assertFallback('sections/deep.liquid', deepSchema);
      // Where the reference's recursion runs out of stack, its result is an error: the reason for the class.
      const overflow = `${'['.repeat(200_000)}`;
      expect(deferral('templates/overflow.json', overflow)).toMatch(/^defer: json-depth:/);
      const reference = assertFallback('templates/overflow.json', overflow);
      expect(reference.errors.map((e) => e.message)).toEqual(['Liquid extraction error: Maximum call stack size exceeded']);
    });

    it('uses the schema fallback after the kernel defers a malformed translation', () => {
      const file = 'sections/banner.liquid';
      expect(deferral(file, MALFORMED_SCHEMA)).toMatch(/^defer: schema-name:/);
      const result = assertFallback(file, MALFORMED_SCHEMA);
      expect(result.nodes.find(n => n.kind === 'constant')?.name).toBe('schema');
    });

    it('schema-name: a name that is not a string, or read through a number', () => {
      for (const [i, body] of ['{"name": {"en": 5}}', '{"name": {"en": {"a": "b"}}}', '{"name": {"fr": ["x"]}}', '{"name": [true]}', '{"name": {"en": 0, "fr": "F"}}'].entries()) {
        const text = `{% schema %}${body}{% endschema %}\n`;
        expect(deferral(`sections/n${i}.liquid`, text), body).toMatch(/^defer: schema-name:/);
        assertFallback(`sections/n${i}.liquid`, text);
      }
    });

    it('lone-surrogate: a section type or a schema name with half of a pair', () => {
      const theme = '{"sections": {"a": {"type": "x\\ud800"}}}';
      expect(deferral('templates/s.json', theme)).toMatch(/^defer: lone-surrogate:/);
      assertFallback('templates/s.json', theme);
      const schema = '{% schema %}{"name": "\\udc00x"}{% endschema %}\n';
      expect(deferral('sections/s.liquid', schema)).toMatch(/^defer: lone-surrogate:/);
      assertFallback('sections/s.liquid', schema);
      // Half of a pair written in the text reaches the kernel as U+FFFD: a name holding either defers.
      for (const [p, t] of [
        ['snippets/raw.liquid', "{% render 'a\ud800' %}"],
        ['snippets/raw2.liquid', "{% section 'b\udc00' %}"],
        ['snippets/fffd.liquid', "{% render 'a�' %}"],
        ['templates/raw.json', '{"sections": {"a": {"type": "x\ud800"}}}'],
        ['sections/raw.liquid', '{% schema %}{"name": "\udc00"}{% endschema %}'],
      ] as const) {
        expect(deferral(p, t), p).toMatch(/^defer: lone-surrogate:/);
        assertFallback(p, t);
      }
      // Elsewhere in the text it is a code unit like any other. The kernel itself
      // reads the text as the reference does (one unit for one); the route never
      // hands it such a text (kernel-ill-formed-text.test.ts).
      const around = "\ud800{% render 'a' %}\udc00{% assign b = 1 %}\n";
      expectSame('snippets/around.liquid (the kernel alone)', decodeExtractBuffers(kernel.extractDocument!('snippets/around.liquid', around, 'liquid', 'liquid', BUDGET_MS), 'snippets/around.liquid', 'liquid'), new LiquidExtractor('snippets/around.liquid', around).extract());
      assertFallback('snippets/around.liquid', around);
      // A pair written as two escapes is a character, read.
      assertParity('templates/pair.json', '{"sections": {"a": {"type": "x\\ud83d\\ude00"}}}');
    });
  });

  describe('routing', () => {
    const text = "{% render 'a' %}\n";

    it('Liquid is routed by default, and the contract lists it as a document with no parts', () => {
      expect(kernelRoutes('liquid')).toBe(true);
      const info = kernel.contractInfo();
      expect(info.documents).toContain('liquid');
      expect(info.languages).not.toContain('liquid');
      expect(tryKernelExtract('snippets/r.liquid', text, 'liquid')).not.toBeNull();
    });

    it('the kill switch keeps the TypeScript path, alone and with CODEGRAPH_KERNEL_LANGS=all', () => {
      process.env.CODEGRAPH_KERNEL = '0';
      expect(kernelRoutes('liquid')).toBe(false);
      expect(tryKernelExtract('snippets/r.liquid', text, 'liquid')).toBeNull();
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      expect(kernelRoutes('liquid')).toBe(false);
      expect(tryKernelExtract('snippets/r.liquid', text, 'liquid')).toBeNull();
    });

    it('CODEGRAPH_KERNEL_LANGS routes it by name', () => {
      process.env.CODEGRAPH_KERNEL_LANGS = 'liquid';
      expect(kernelRoutes('liquid')).toBe(true);
      process.env.CODEGRAPH_KERNEL_LANGS = 'svelte';
      expect(kernelRoutes('liquid')).toBe(false);
      expect(tryKernelExtract('snippets/r.liquid', text, 'liquid')).toBeNull();
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      expect(kernelRoutes('liquid')).toBe(true);
    });

    it('a binary whose contract lists no documents keeps the TypeScript path', () => {
      const mod = kernel as unknown as { contractInfo: () => Record<string, unknown> };
      const original = mod.contractInfo;
      try {
        mod.contractInfo = () => {
          const info = original.call(kernel);
          delete info.documents;
          return info;
        };
        resetKernelForTests();
        expect(getKernel()).not.toBeNull();
        expect(kernelRoutes('liquid')).toBe(false);
        expect(tryKernelExtract('snippets/r.liquid', text, 'liquid')).toBeNull();
        expectSame('older contract', extractFromSource('snippets/r.liquid', text, 'liquid'), new LiquidExtractor('snippets/r.liquid', text).extract());
      } finally {
        mod.contractInfo = original;
        resetKernelForTests();
      }
      expect(kernelRoutes('liquid')).toBe(true);
    });

    it('the undecoded fast path decodes to the decoded result', () => {
      for (const [p, t] of [
        ['sections/fast.liquid', lf(fixture('torture.liquid'))],
        ['templates/fast.json', lf(fixture('torture-theme.json'))],
        ['snippets/fast.liquid', text],
      ] as const) {
        const raw = tryKernelExtractRaw(p, t, 'liquid');
        expect(raw).not.toBeNull();
        const decoded = decodeExtractBuffers(raw!.buffers as Parameters<typeof decodeExtractBuffers>[0], p, 'liquid');
        const viaKernel = tryKernelExtract(p, t, 'liquid')!;
        expectSame('fast path', decoded, viaKernel);
        expect(raw!.errors).toEqual(viaKernel.errors);
        expect(commonJsRequireRefs(p, t, 'liquid')).toEqual([]);
      }
    });

    it('the entry reads kind liquid only in a liquid file', () => {
      expect(() => kernel.extractDocument!('a.liquid', text, 'liquid', 'svelte', BUDGET_MS)).toThrow(/reads no document of kind liquid in a svelte file/);
    });
  });
});

/**
 * Delphi forms: kind `dfm` in a `pascal` file, decided by the path (`.dfm`,
 * `.fmx`, the extension in any case). The kernel's form reader against
 * DfmExtractor, full objects in emission order, on the decoded path, the
 * worker's undecoded fast path and extractFromSource; a form never reaches
 * the Pascal walker, and a Pascal source never reaches the form reader.
 */
const DFM_INLINE: Array<[string, string]> = [
  ['empty file', ''],
  ['one newline', '\n'],
  ['one component', 'object Form1: TForm1\nend\n'],
  ['events at the root and in components', 'OnTop = AtFileLevel\nobject F: TF\n  OnCreate = Go\n  object B: TB\n    OnClick = Click\n  end\nend\n'],
  ['inherited and inline, an index after the type', 'inherited F: TF\n  inline Fr: TFr [2]\n  end\nend\n'],
  ['spaces around the colon, and none', 'object A :TA\n  object B:TB\n  end\n  object C  :  TC\n  end\nend\n'],
  ['tabs and trailing spaces', '\tobject A: TA \t\n\t\tOnClick\t=\tGo \t\n\tend\t\n'],
  ['lines that are no component and no event', 'Object A: TA\nobjectA: TA\nobject A.B: TA\nobject A TA\nobject : TA\nonClick = Go\nOnClick = Go.There\nOnClick = Go There\nOnClick := Go\nOn = Go\nOnClick =\n'],
  ['a multi-line property, each end', "object A: TA\n  S = (\n    'x)'\n    OnClick = Hidden\n    'y')\n  OnClick = Shown\n  I = <\n    item\n      OnClick = HiddenToo\n    end>\nend\n"],
  ['a property that ends early', "object A: TA\n  S = (\n    (1 2)\n    OnClick = AfterEarlyEnd\n    'z')\nend\n"],
  ['nested collections end at the first end>', 'object A: TA\n  C = <\n    item\n      S = <\n        item\n        end>\n      OnClick = AfterInnerEnd\n    end>\n  end\nend\n'],
  ['a multi-line start on a component line', 'object A: TA = (\n  object B: TB\n)\nend\n'],
  ['one-line collections and empty parentheses', 'object A: TA\n  C = <>\n  D = ()\n  E = ( )\n  OnClick = Go\nend\n'],
  ['a binary property', 'object I: TImage\n  Picture.Data = {\n    0A0B0C0D656E640D0A\n    FFD8}\n  OnClick = Go\nend\n'],
  ['more ends than objects', 'end\nobject A: TA\nend\nend\nend\n'],
  ['unclosed components', 'object A: TA\n  object B: TB\n    OnClick = Go\n'],
  ['an unclosed multi-line property', "object A: TA\n  S = (\n    'x'\nend\nobject B: TB\nend\n"],
  ['end lines that are no end', 'object A: TA\n  endx\n  end;\n  end>\n  End\n  e nd\nend\n'],
  ['lone CR line ends', 'object A: TA\r  OnClick = Go\rend\robject B: TB\n  OnClick = Go\r\nend'],
  ['U+2028 and U+FEFF are spaces, U+0085 is not', 'object A: TA\n﻿OnClick = Go \n  OnClick = No\u0085\n\u0085end\n  S = ( \n  x) \nend﻿\n'],
  ['characters outside the BMP', "object A: TA\n  Caption = '\u{1d4b3}\u{1f600}'\n  OnClick = Go\nend \u{1f600}\nend\n  \u{1d4b3}"],
  ['a name outside ASCII ends the word', 'object Aé: TA\nobject B: Té\n  OnClick = Gé\nend\n'],
  ['outside the BMP in the last line', 'object A: TA\nend\n\u{1d4b3}\u{1d4b3}'],
  ['no newline at the end', 'object A: TA\nend'],
];

/** Form paths: the file is named by the last `/` piece, and the extension in any case makes a form. */
const DFM_PATHS = ['src/Main.dfm', 'src\\Win\\Main.dfm', 'Upper.DFM', 'x.Fmx', '/abs/dir/y.fmx', 'dir/ü \u{1f600}.dfm', 'a.b.dfm', 'dir.dfm/x.fmx'];

describe.skipIf(!kernelBuilt)('kernel document parity: Delphi forms', () => {
  let kernel: KernelModule;

  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['pascal']);
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    delete process.env.CODEGRAPH_KERNEL;
    delete process.env.CODEGRAPH_KERNEL_LANGS;
    resetKernelForTests();
    kernel = getKernel()!;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  /** The kernel reads the form (no deferral) and its result is DfmExtractor's: decoded, undecoded and through extractFromSource. */
  function assertFormParity(filePath: string, source: string): ExtractionResult {
    expect(() => kernel.extractDocument!(filePath, source, 'dfm', 'pascal', BUDGET_MS), `${filePath}: kernel read`).not.toThrow();
    const viaKernel = tryKernelExtract(filePath, source, 'pascal');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();
    const reference = new DfmExtractor(filePath, source).extract();
    expectSame(filePath, viaKernel!, reference);

    // The parse worker's undecoded fast path: decoded on the store worker with the file's language.
    const raw = tryKernelExtractRaw(filePath, source, 'pascal');
    expect(raw, `${filePath}: fast path`).not.toBeNull();
    expectSame(`${filePath} (fast path)`, decodeExtractBuffers(raw!.buffers as Parameters<typeof decodeExtractBuffers>[0], filePath, 'pascal'), reference);
    expect(raw!.errors).toEqual(reference.errors);
    // The worker adds nothing read beside the tables for a form.
    expect(commonJsRequireRefs(filePath, source, 'pascal')).toEqual([]);

    const routed = extractFromSource(filePath, source, 'pascal');
    process.env.CODEGRAPH_KERNEL = '0';
    const unrouted = extractFromSource(filePath, source, 'pascal');
    delete process.env.CODEGRAPH_KERNEL;
    expectSame(`${filePath} (extractFromSource)`, routed, unrouted);
    return viaKernel!;
  }

  /** The deferred form's result through extractFromSource is DfmExtractor's. */
  function assertFormFallback(filePath: string, source: string): void {
    expect(tryKernelExtract(filePath, source, 'pascal'), `${filePath} defers`).toBeNull();
    const routed = extractFromSource(filePath, source, 'pascal');
    expectSame(`${filePath} (fallback)`, routed, new DfmExtractor(filePath, source).extract());
  }

  describe('fixtures', () => {
    for (const name of ['torture.dfm', 'torture.fmx']) {
      it(`${name}: every branch, as written, CRLF and BOM`, () => {
        const text = lf(fixture(name));
        const result = assertFormParity(`src/forms/${name}`, text);
        assertFormParity(`src/forms/crlf-${name}`, crlf(text));
        assertFormParity(`src/forms/bom-${name}`, '﻿' + text);
        expect(result.nodes.length).toBeGreaterThan(5);
      });
    }

    it('torture.dfm: the quirks the reference has, pinned on the kernel', () => {
      const filePath = 'src/forms/torture.dfm';
      const text = lf(fixture('torture.dfm'));
      const result = assertFormParity(filePath, text);
      const names = result.unresolvedReferences.map((r) => r.referenceName);
      const component = (name: string) => result.nodes.find((n) => n.kind === 'component' && n.name === name);
      const from = (ref: string) => result.unresolvedReferences.find((r) => r.referenceName === ref)?.fromNodeId;
      // What a multi-line property holds is skipped, to the first line that ends with its closer.
      expect(names).not.toContain('InsideClick');
      expect(component('Inside')).toBeUndefined();
      expect(names).toContain('AfterEarlyEnd');
      // A nested collection's first `end>` ends the outer one, and its item's `end` closes the frame.
      expect(from('InNestedCollection')).toBe(component('fraSearch')!.id);
      expect(from('SearchExit')).toBe(component('pnlTop')!.id);
      // An event line must be exactly `OnX = Name`, at most spaces around.
      expect(names).toContain('FormDestroy');
      expect(names).toContain('TabbedHandler');
      expect(names).toContain('NoSpaces');
      expect(names).not.toContain('Form');
      expect(names).not.toContain('lowerCaseIsNoEvent');
      expect(names).not.toContain('Handler');
      // A component line that also opens a multi-line property is the property's.
      expect(component('Object1')).toBeUndefined();
      expect(component('9lives')?.signature).toBe('T2');
      expect(component('pnlTop')?.signature).toBe('TPanel');
      // A component the file never closes keeps its own line as its end.
      const unclosed = component('Unclosed')!;
      expect([unclosed.startLine, unclosed.endLine]).toEqual([unclosed.startLine, unclosed.startLine]);
      // An event at no component's depth is the file's; references carry no path and no language.
      const file = result.nodes.find((n) => n.kind === 'file')!;
      expect(file.name).toBe('torture.dfm');
      expect(file.id).not.toBe(`file:${filePath}`);
      expect(result.unresolvedReferences.every((r) => r.filePath === undefined && r.language === undefined && r.column === 0)).toBe(true);
      expect(result.nodes.every((n) => n.language === 'pascal' && n.isExported === undefined)).toBe(true);
    });
  });

  describe('inline texts', () => {
    for (const [label, text] of DFM_INLINE) {
      it(label, () => {
        assertFormParity('src/forms/Inline.dfm', text);
        assertFormParity('src/forms/InlineCrlf.fmx', crlf(text));
        assertFormParity('src/forms/InlineBom.dfm', '﻿' + text);
      });
    }

    it('paths name the file as the reference does', () => {
      const text = 'object F: TF\n  OnClick = Go\nend\n';
      for (const p of DFM_PATHS) assertFormParity(p, text);
    });
  });

  describe('deferral classes', () => {
    it('the guards: a form whose strings pass the arena budget', () => {
      // A form adds no class of its own: it never parses, and every step is a
      // pass over a line. It runs under the walkers' guards all the same: the
      // arena budget (64 MiB and 32 bytes a byte of the text) holds a form
      // whose long path is in every component's qualified name.
      const filePath = `${'d'.repeat(30_000)}/Big.dfm`;
      const text = 'object a: b\n'.repeat(2_600);
      expect(() => kernel.extractDocument!(filePath, text, 'dfm', 'pascal', BUDGET_MS)).toThrow(/^defer: the walk passed its arena budget/);
      assertFormFallback(filePath, text);
    });
  });

  describe('routing', () => {
    const form = 'object F: TF\n  OnClick = Go\nend\n';
    const unit = 'unit Main;\ninterface\nprocedure Go;\nimplementation\nprocedure Go;\nbegin\nend;\nend.\n';

    /** Run `f` with the kernel's two entry points counted: which paths reached the Pascal walker, which the form reader. */
    function counted(f: () => void): { walker: string[]; forms: string[] } {
      const seen = { walker: [] as string[], forms: [] as string[] };
      const extractFile = kernel.extractFile;
      const extractDocument = kernel.extractDocument!;
      kernel.extractFile = (...args: Parameters<typeof extractFile>) => {
        seen.walker.push(args[0]);
        return extractFile.apply(kernel, args);
      };
      kernel.extractDocument = (...args: Parameters<typeof extractDocument>) => {
        seen.forms.push(args[0]);
        return extractDocument.apply(kernel, args);
      };
      // A binary that applies Pascal's hook itself walks a Pascal source from its own entry point.
      const extractFileAsWritten = kernel.extractFileAsWritten;
      if (extractFileAsWritten) {
        kernel.extractFileAsWritten = (...args: Parameters<typeof extractFileAsWritten>) => {
          seen.walker.push(args[0]);
          return extractFileAsWritten.apply(kernel, args);
        };
      }
      try {
        f();
      } finally {
        kernel.extractFile = extractFile;
        kernel.extractDocument = extractDocument;
        if (extractFileAsWritten) kernel.extractFileAsWritten = extractFileAsWritten;
      }
      return seen;
    }

    it('forms are routed with Pascal by default, and the contract lists them as a document', () => {
      expect(kernelRoutes('pascal')).toBe(true);
      const info = kernel.contractInfo();
      expect(info.documents).toContain('dfm');
      expect(info.languages).not.toContain('dfm');
      expect(tryKernelExtract('src/R.dfm', form, 'pascal')).not.toBeNull();
    });

    it('a form reaches the form reader and never the Pascal walker; a Pascal source the walker and never the form reader', () => {
      const seen = counted(() => {
        for (const p of ['src/R.dfm', 'src/R.FMX', 'src/R.Dfm']) {
          expect(tryKernelExtract(p, form, 'pascal'), p).not.toBeNull();
          expect(tryKernelExtractRaw(p, form, 'pascal'), p).not.toBeNull();
          extractFromSource(p, form, 'pascal');
        }
        // No form by its path: a `.pas`, a `.dpr`, a name that is only `.dfm`, a form's
        // extension inside the name.
        for (const p of ['src/R.pas', 'src/R.dpr', 'src/.dfm', 'src/R.dfm.pas', 'src/R.dfmx']) {
          expect(tryKernelExtract(p, unit, 'pascal'), p).not.toBeNull();
          expect(tryKernelExtractRaw(p, unit, 'pascal'), p).not.toBeNull();
        }
      });
      expect(seen.forms).toEqual(['src/R.dfm', 'src/R.dfm', 'src/R.dfm', 'src/R.FMX', 'src/R.FMX', 'src/R.FMX', 'src/R.Dfm', 'src/R.Dfm', 'src/R.Dfm']);
      expect(seen.walker).toEqual(['src/R.pas', 'src/R.pas', 'src/R.dpr', 'src/R.dpr', 'src/.dfm', 'src/.dfm', 'src/R.dfm.pas', 'src/R.dfm.pas', 'src/R.dfmx', 'src/R.dfmx']);
      // A file of another language with a form's extension is no form.
      expect(tryKernelExtract('src/R.dfm', 'let a = 1;\n', 'typescript')).not.toBeNull();
    });

    it("a form is read from its text as written: Pascal's preParse is not applied", () => {
      const attributed = 'object F: TF\n  OnClick = Go\nend\nprocedure P(const [ref] A: Integer);\n';
      expect(EXTRACTORS.pascal!.preParse!(attributed, 'src/A.dfm')).not.toBe(attributed);
      const texts: string[] = [];
      const extractDocument = kernel.extractDocument!;
      kernel.extractDocument = (...args: Parameters<typeof extractDocument>) => {
        texts.push(args[1]);
        return extractDocument.apply(kernel, args);
      };
      try {
        expect(tryKernelExtract('src/A.dfm', attributed, 'pascal')).not.toBeNull();
        expect(tryKernelExtractRaw('src/A.fmx', attributed, 'pascal')).not.toBeNull();
      } finally {
        kernel.extractDocument = extractDocument;
      }
      expect(texts).toEqual([attributed, attributed]);
      assertFormParity('src/A.dfm', attributed);
    });

    it('the kill switch keeps DfmExtractor, alone and with CODEGRAPH_KERNEL_LANGS=all', () => {
      process.env.CODEGRAPH_KERNEL = '0';
      expect(kernelRoutes('pascal')).toBe(false);
      expect(tryKernelExtract('src/R.dfm', form, 'pascal')).toBeNull();
      expect(tryKernelExtractRaw('src/R.dfm', form, 'pascal')).toBeNull();
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      expect(kernelRoutes('pascal')).toBe(false);
      expect(tryKernelExtract('src/R.dfm', form, 'pascal')).toBeNull();
      expectSame('kill switch', extractFromSource('src/R.dfm', form, 'pascal'), new DfmExtractor('src/R.dfm', form).extract());
    });

    it('CODEGRAPH_KERNEL_LANGS routes forms with Pascal, by name', () => {
      process.env.CODEGRAPH_KERNEL_LANGS = 'pascal';
      expect(tryKernelExtract('src/R.dfm', form, 'pascal')).not.toBeNull();
      process.env.CODEGRAPH_KERNEL_LANGS = 'typescript,svelte';
      expect(kernelRoutes('pascal')).toBe(false);
      expect(tryKernelExtract('src/R.dfm', form, 'pascal')).toBeNull();
      expect(tryKernelExtractRaw('src/R.dfm', form, 'pascal')).toBeNull();
      expectSame('not routed', extractFromSource('src/R.dfm', form, 'pascal'), new DfmExtractor('src/R.dfm', form).extract());
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      expect(tryKernelExtract('src/R.dfm', form, 'pascal')).not.toBeNull();
    });

    it('a binary whose contract lists no forms keeps DfmExtractor, and the Pascal walker never reads a form', () => {
      const mod = kernel as unknown as { contractInfo: () => Record<string, unknown> };
      const original = mod.contractInfo;
      try {
        mod.contractInfo = () => {
          const info = original.call(kernel);
          info.documents = (info.documents as string[]).filter((kind) => kind !== 'dfm');
          return info;
        };
        resetKernelForTests();
        expect(getKernel()).not.toBeNull();
        expect(kernelRoutes('pascal')).toBe(true);
        const seen = counted(() => {
          expect(tryKernelExtract('src/R.dfm', form, 'pascal')).toBeNull();
          expect(tryKernelExtractRaw('src/R.fmx', form, 'pascal')).toBeNull();
          expectSame('older contract', extractFromSource('src/R.dfm', form, 'pascal'), new DfmExtractor('src/R.dfm', form).extract());
          expect(tryKernelExtract('src/R.pas', unit, 'pascal')).not.toBeNull();
        });
        expect(seen).toEqual({ walker: ['src/R.pas'], forms: [] });
      } finally {
        mod.contractInfo = original;
        resetKernelForTests();
      }
      expect(tryKernelExtract('src/R.dfm', form, 'pascal')).not.toBeNull();
    });
  });
});

/**
 * Razor inline texts: each shape the directives, the tags, the code blocks and
 * the scripts meet. Every one is read by the kernel (none defers) and equals
 * the reference, under a `.razor` path (tags read) and a `.cshtml` one.
 */
const RAZOR_INLINE: Array<[string, string]> = [
  ['empty file', ''],
  ['one newline', '\n'],
  [
    'directives',
    '@page "/x"\n@model App.Models.IndexModel\n@inherits LayoutComponentBase<Shop.Item, int>\n@inject IFoo<Bar> Foo\n' +
      '@inject  ILogger   Log\n@inject IFoo<A>x\n@inject IFoo <A>\n  \t@model Spaced\n@modelFoo\n@model 1Foo\nx @model NotAtStart\n' +
      '@using System.Text\n<p>@typeof(Shared.MainLayout) @typeof(lower) @typeof( A.B ) @typeof(Open</p>\n',
  ],
  ['directives and @typeof on one line', '@model Foo @typeof(Bar) @typeof(Baz)\n@inherits Base<Foo<Bar>, Baz>\n'],
  [
    'component tags',
    '<Grid TItem="Shop.CatalogItem" TValue = "int" Items="@items" xT="No" T="Yes" TKey="1" TX="Open>\n' +
      '<Router AppAssembly="@typeof(App).Assembly"><Found Context="r"><RouteView /></Found></Router>\n' +
      '<my-el></my-el> <Comp/> <Comp2\n attr="x">\n<A><B></B></A> <Unclosed\n<Microsoft.Ns.Thing /> <NavLink TItem="Skipped" />\n',
  ],
  ['a tag with no > ends the line', '<A x="1" <B> <C\n<D>\n'],
  [
    'code block',
    '@code {\n    [Parameter] public Item Value { get; set; }\n    private readonly List<Order> orders = new();\n' +
      '    protected override async Task OnInitializedAsync() { orders = await Service.LoadAsync(Value.Id); }\n}\n',
  ],
  [
    'functions and @{ } blocks',
    '@{\n    var x = Helper.Make("}");\n    // }\n    /* } */\n}\n@functions {\n    string F() => Util.Format(\'}\');\n}\n<p>@x</p>\n',
  ],
  ['empty blocks', '@code {}\n@{ }\n@functions {\n\n}\n'],
  ['unclosed block', '@code {\n  void F() { G(); }\n'],
  ['unclosed comment in a block', '@{ /* never closes }\n@code { void F() { G(); } }\n'],
  ['nested @{', '@{ var a = 1; @{ var b = Make(); } }\n@{ var c = Other(); }\n'],
  ['@codex and @code\\b', '@codex { Not(); }\n@code{ Yes(); }\n@code\t\n{ AlsoYes(); }\n@functions\n{ Fn(); }\n'],
  ['escaped quotes in a block', '@{ var s = "a\\"}"; var c = \'\\\'\'; Make(s); }\n'],
  ['#if in a code block', '@code {\n#if DEBUG\n    void Debug() { Log.Write(); }\n#else\n    void Release() { Ship.It(); }\n#endif\n  # if X\n  int y;\n  #endif\n}\n'],
  ['a C# part with a parse error (ASCII)', '@code {\n  void F( { G(); \n}\n<p>after</p>\n'],
  ['a C# part with no symbol', '@code { ) }\n@{ Foo.Bar(); }\n'],
  ['script, JavaScript', '<script>\n  function save() { api.post(url); }\n  save();\n  helper(1);\n</script>\n'],
  [
    'script with Razor',
    '<script>\n  var id = @Model.Id;\n  var name = "@Model.Name";\n  @if (Model.Show) {\n    show(id);\n  }\n' +
      '  @foreach (var x in Model.Items) {\n    <text>add(@x.Id);</text>\n  }\n  init(@Json.Serialize(Model));\n  @: plain(1);\n</script>\n',
  ],
  ['script, TypeScript', '<script lang="ts">\n  const n: number = compute();\n  export function f(x: string): void { g(x); }\n</script>\n'],
  [
    'scripts that are not read',
    '<script src="~/js/site.js"></script>\n<script type="text/template"><b>x()</b></script>\n<script type="text/html">y()</script>\n' +
      '<script>\n</script>\n<script/>\n<script type="application/ld+json">{"a": 1}</script>\n',
  ],
  ['a script in a Razor comment', '@* <script>hidden();</script> *@\n<script>shown();</script>\n@* unclosed <script>also();</script>\n'],
  ['own declarations across blocks', '<script>\n  function a() {}\n  var b = 1;\n</script>\n<script>\n  a(); a.b(); b.c(); d();\n</script>\n'],
  ['requires in a script', '<script>\n  const a = require("./a");\n  f();\n</script>\n'],
  ['a code block in a script', '<script>\n  var a = 1;\n  @{ var b = Make(); }\n  g(a);\n</script>\n'],
  ['@@ and emails', '<p>me@@example.com a@b.c</p>\n<script>\n  var at = "@@x"; f(at);\n</script>\n'],
  ['non-BMP', '<p>𝒳 @Model.Name</p>\n<Comp𝒳 /> <Comp />\n@code {\n  string s = "𝒳";\n  void F() { G(); }\n}\n<script>\n  const s = "𝒳"; h(s);\n</script>\n𝒳'],
  ['lone CR line ends', '@model Foo\r@code { void F() { G(); } }\r<script>f();</script>\r<Comp />'],
  ['U+2028 in markup', '<p>a </p>@model X <Comp />\n@code {\n  void F() { G(); }\n}\n<script>\n  let a = 1; f();\n</script>\n'],
  ['BOM inside', '<p>﻿</p>\n﻿@model Foo\n@inject IFoo﻿bar\n'],
];

/** Paths: the component is named from the last segment, `.razor` or `.cshtml` taken off in any case; only `.razor` reads tags. */
const RAZOR_PATHS = ['Pages/Index.razor', 'Views\\Home\\Index.cshtml', 'Upper.RAZOR', 'Upper.CSHTML', 'noext', 'dir/', 'a.razor.cshtml', 'x.Razor', '.razor'];

describe.skipIf(!kernelBuilt)('kernel document parity: Razor', () => {
  let kernel: KernelModule;

  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['csharp', 'typescript', 'javascript', 'razor']);
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    delete process.env.CODEGRAPH_KERNEL;
    delete process.env.CODEGRAPH_KERNEL_LANGS;
    resetKernelForTests();
    kernel = getKernel()!;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  /** The kernel reads `source` (no deferral) and its result is the reference's, alone and through extractFromSource. */
  function assertParity(filePath: string, source: string): ExtractionResult {
    expect(() => kernel.extractDocument!(filePath, source, 'razor', 'razor', BUDGET_MS), `${filePath}: kernel read`).not.toThrow();
    const viaKernel = tryKernelExtract(filePath, source, 'razor');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();
    expectSame(filePath, viaKernel!, new RazorExtractor(filePath, source).extract());

    const routed = extractFromSource(filePath, source, 'razor');
    process.env.CODEGRAPH_KERNEL = '0';
    const unrouted = extractFromSource(filePath, source, 'razor');
    delete process.env.CODEGRAPH_KERNEL;
    expectSame(`${filePath} (extractFromSource)`, routed, unrouted);
    return viaKernel!;
  }

  /** The `defer:` message the kernel gives for `source`. */
  function deferral(filePath: string, source: string, budgetMs = BUDGET_MS): string {
    try {
      kernel.extractDocument!(filePath, source, 'razor', 'razor', budgetMs);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    return '(read)';
  }

  /** The deferred document's result through extractFromSource is the reference's. */
  function assertFallback(filePath: string, source: string): void {
    expect(tryKernelExtract(filePath, source, 'razor'), `${filePath} defers`).toBeNull();
    expectSame(`${filePath} (fallback)`, extractFromSource(filePath, source, 'razor'), new RazorExtractor(filePath, source).extract());
  }

  describe('fixtures', () => {
    for (const name of ['torture.razor', 'torture.cshtml']) {
      it(`${name}: every branch, as written, CRLF and BOM, under both extensions`, () => {
        const text = lf(fixture(name));
        const result = assertParity(`Pages/${name}`, text);
        assertParity(`Pages/crlf-${name}`, crlf(text));
        assertParity(`Pages/bom-${name}`, '﻿' + text);
        const other = name.endsWith('.razor') ? 'Other.cshtml' : 'Other.razor';
        assertParity(`Pages/${other}`, text);
        expect(result.unresolvedReferences.length).toBeGreaterThan(15);
      });
    }

    it('torture.razor: the quirks the reference has, pinned on the kernel', () => {
      const filePath = 'Pages/torture.razor';
      const text = lf(fixture('torture.razor'));
      const result = assertParity(filePath, text);
      const lineOf = (needle: string): number => text.split('\n').findIndex((l) => l.includes(needle)) + 1;
      const names = result.unresolvedReferences.map((r) => r.referenceName);
      expect(result.nodes.map((n) => [n.kind, n.name])).toEqual([['component', 'torture']]);
      expect(result.edges).toEqual([]);
      // Directives: generic arguments split out; `@inject T<A>Name` with no space is no match.
      expect(names).toEqual(expect.arrayContaining(['OwningComponentBase', 'OrderService', 'IOrderRepository', 'Order', 'NavigationManager']));
      expect(names).not.toContain('ILogger');
      // A tag in a Razor comment is still a tag; a framework component is not; a tag with no `>` ends its line.
      expect(names).toContain('Hidden');
      expect(names).not.toContain('PageTitle');
      expect(names).not.toContain('Unclosed');
      expect(names).toContain('Next');
      // Type arguments are attributes starting `T` at a boundary, column 0.
      const line = result.unresolvedReferences.find((r) => r.referenceName === 'OrderLine' && r.line === lineOf('<Grid TItem'));
      expect(line?.column).toBe(0);
      expect(names).not.toContain('NotAType');
      expect(names).toContain('IsAType');
      // C# in a code block keeps its line; a script's references are its language's, its own names left out.
      const find = result.unresolvedReferences.find((r) => r.referenceName.includes('FindAsync'));
      expect(find?.line).toBe(lineOf('Orders.FindAsync'));
      expect(find?.language).toBe('razor');
      // A control block's body is blanked but for what `<text>` and `@:` emit.
      const line2 = result.unresolvedReferences.find((r) => r.referenceName === 'addLine');
      expect(line2?.language).toBe('javascript');
      expect(line2?.line).toBe(lineOf('addLine('));
      expect(names).not.toContain('renderChart');
      expect(names).not.toContain('localHelper');
      expect(names).not.toContain('notRead');
      expect(result.unresolvedReferences.every((r) => r.fromNodeId === result.nodes[0]!.id && r.filePath === filePath)).toBe(true);
    });
  });

  describe('inline texts', () => {
    for (const [label, text] of RAZOR_INLINE) {
      it(label, () => {
        for (const p of ['Pages/Inline.razor', 'Views/Inline.cshtml']) {
          assertParity(p, text);
          assertParity(p.replace('Inline', 'InlineCrlf'), crlf(text));
          assertParity(p.replace('Inline', 'InlineBom'), '﻿' + text);
        }
      });
    }

    it('paths name the component as the reference does', () => {
      const text = '@model Foo\n<Comp TItem="X" />\n@code { void F() { G(); } }\n<script>f();</script>\n';
      for (const p of RAZOR_PATHS) assertParity(p, text);
    });
  });

  describe('deferral classes', () => {
    it('part-deferred: a C# or TypeScript part whose walker defers (an error outside ASCII)', () => {
      const cs = '@code {\n  void F( { var é = G(); }\n}\n<Comp />\n';
      expect(deferral('Pages/D.razor', cs)).toMatch(/^defer: part-deferred: a csharp part's walker deferred/);
      assertFallback('Pages/D.razor', cs);
      const ts = '<script lang="ts">\n  let a = ;\n  const é = g();\n</script>\n';
      expect(deferral('Views/D.cshtml', ts)).toMatch(/^defer: part-deferred: a typescript part's walker deferred/);
      assertFallback('Views/D.cshtml', ts);
    });

    it('part-timeout: a part that parses past the deadline', () => {
      const body = '    void F() { G(1, 2, 3); }\n'.repeat(20_000);
      expect(deferral('Pages/T.razor', `@code {\n${body}}\n`, 0)).toMatch(/^defer: part-timeout: a csharp part ran past the document's parse budget \(timeout:/);
    });

    it("a script JavaScript's preParse may change is read as written (was part-preparse)", () => {
      const cases: Array<[string, string]> = [
        ['Views/P2.cshtml', '<script>\n  const a = "</b>";\n</script>\n'],
        ['Views/P3.cshtml', '<script>\n  const el = <this.props.as class="x" />;\n  const m = require("./m");\n</script>\n'],
      ];
      for (const [p, text] of cases) {
        expect(deferral(p, text), p).toBe('(read)');
        assertParity(p, text);
      }
    });

    it("a script TypeScript's preParse changes is read from the text it writes (was part-preparse)", () => {
      const cases: Array<[string, string]> = [
        ['Views/P0.cshtml', '<script lang="ts">\n  export type * from "./x";\n</script>\n'],
        ['Views/P1.cshtml', '<script lang="ts">\n  type F<in T> = (x: T) => void;\n</script>\n'],
        ['src/x.js', '<script lang="ts">\n// @flow\nconst a: ?string = f();\n</script>\n'],
      ];
      for (const [p, text] of cases) {
        expect(deferral(p, text), p).toBe('(read)');
        assertParity(p, text);
      }
    });

    it('scan-budget: a brace or a bracket the reference rescans to the end', () => {
      // Each `@{` that never closes scans the rest of the text, in the reference too.
      const braces = `<p>x</p>\n${'@{ '.repeat(5_000)}\n`;
      expect(deferral('Pages/S.razor', braces)).toMatch(/^defer: scan-budget: the Razor scan passed its work budget/);
      assertFallback('Pages/S.razor', braces);
      // Each `@a(` in a script that never closes scans to the end of the script.
      const brackets = `<script>\n${'@a( '.repeat(5_000)}\n</script>\n`;
      expect(deferral('Views/S.cshtml', brackets)).toMatch(/^defer: scan-budget: the Razor scan passed its work budget/);
      assertFallback('Views/S.cshtml', brackets);
    });

    it('nesting: Razor statements in a script nested past the limit', () => {
      const deep = (k: number) => `<script>\n${'@if (a) { <text>'.repeat(k)}x();${'</text> }'.repeat(k)}\n</script>\n`;
      assertParity('Views/N.cshtml', deep(64));
      expect(deferral('Views/N.cshtml', deep(65))).toMatch(/^defer: nesting too deep for the native walker \(Razor statements/);
      assertFallback('Views/N.cshtml', deep(65));
    });

    it('the guards: a C# part nested past the walker', () => {
      const text = `@code {\n  int a = ${'('.repeat(100_000)}1${')'.repeat(100_000)};\n}\n`;
      expect(deferral('Pages/G.razor', text)).toMatch(/defer: .*nesting too deep for the native walker/);
      assertFallback('Pages/G.razor', text);
    });
  });

  describe('parts read alone', () => {
    const texts = (): string[] => [lf(fixture('torture.razor')), lf(fixture('torture.cshtml')), ...RAZOR_INLINE.map(([, t]) => t)];

    it('each C# block, wrapped as the reference wraps it, equals new TreeSitterExtractor', () => {
      let read = 0;
      let blocks = 0;
      for (const text of texts()) {
        for (const block of (new RazorExtractor('Pages/Part.razor', text) as unknown as { extractCodeBlocks(): Array<{ content: string }> }).extractCodeBlocks()) {
          if (!block.content.trim()) continue;
          blocks++;
          const wrapped = `class __RazorCode__ {\n${block.content}\n}`;
          for (const t of [wrapped, crlf(wrapped)]) {
            let buffers;
            try {
              buffers = kernel.debugPart!('Pages/Part.razor', t, 'csharp', BUDGET_MS);
            } catch (err) {
              expect(String(err)).toMatch(/defer: part-(deferred|preparse|timeout|errors)/);
              continue;
            }
            read++;
            expectSame('part (csharp)', decodeExtractBuffers(buffers, 'Pages/Part.razor', 'csharp'), new TreeSitterExtractor('Pages/Part.razor', t, 'csharp').extract());
          }
        }
      }
      expect(blocks).toBeGreaterThan(15);
      expect(read).toBeGreaterThan(30);
    });

    it('each script block, its Razor blanked, equals new TreeSitterExtractor', () => {
      let read = 0;
      for (const text of texts()) {
        for (const m of blankRazorComments(text).matchAll(new RegExp(SFC_SCRIPT_ELEMENT))) {
          const attrs = m[1] ?? '';
          const content = m.groups?.content;
          if (!content?.trim() || !isJavaScriptBlock(attrs)) continue;
          const language = sfcScriptLanguage(attrs, 'razor');
          for (const t of [blankRazorInScript(content), blankRazorInScript(crlf(content))]) {
            let buffers;
            try {
              buffers = kernel.debugPart!('Views/Part.cshtml', t, language, BUDGET_MS);
            } catch (err) {
              expect(String(err)).toMatch(/defer: part-(deferred|preparse|timeout|errors)/);
              continue;
            }
            read++;
            expectSame(`part (${language})`, decodeExtractBuffers(buffers, 'Views/Part.cshtml', language), new TreeSitterExtractor('Views/Part.cshtml', t, language).extract());
          }
        }
      }
      expect(read).toBeGreaterThan(20);
    });
  });

  describe('scanners', () => {
    const texts = (): string[] => [
      lf(fixture('torture.razor')),
      lf(fixture('torture.cshtml')),
      ...RAZOR_INLINE.map(([, t]) => t),
      '@* a *@ b @* c\n*@ d @** e **@ @*@ f *@ @* open',
      '@{ a @{ b } c } @code{ "}" } @functions \n { \'}\' // }\n } @{ /* } */ } @{',
      '#if A\n  #elif B\n\t# else\n#endif\n#ifdef X\n#region R\nx #if\n\r#else #elif A\n#endregion',
    ];

    it('blankRazorComments and blankRazorInScript equal razor-script.ts', () => {
      for (const text of texts()) {
        for (const t of [text, crlf(text)]) {
          expect(JSON.parse(kernel.debugDocument!('razorBlankComments', t, ''))).toBe(blankRazorComments(t));
          expect(JSON.parse(kernel.debugDocument!('razorBlankScript', t, ''))).toBe(blankRazorInScript(t));
        }
        for (const m of text.matchAll(new RegExp(SFC_SCRIPT_ELEMENT))) {
          const content = m.groups?.content ?? '';
          expect(JSON.parse(kernel.debugDocument!('razorBlankScript', content, ''))).toBe(blankRazorInScript(content));
        }
      }
      const shapes = [
        '@x', '@x.y', '@x.y(', '@x(1)', '@x[1]', '@(a + b)', '@await F()', '@foo<T>(1)', '@Model.Items.Count()', '@@', 'a@b.c',
        '@if (a) { f(); } else { g(); }', '@if (a) { <text>f();</text> } else if (b) { @: g(); }', '@foreach (var x in y) { h(@x); }',
        '@for (var i = 0; i < 3; i++) { k(@i); }', '@while (a) { }', '@switch (a) { case 1: f(); break; }', '@try { f(); } catch { g(); }',
        '@using (Html.BeginForm()) { }', '@{ var a = 1; }', '@* c *@ @x', '"@x"', "'@x'", '`@x`', '// @x\n@y', '/* @x */', '@:', '@',
        '@if', '@if (', '@x.', '@x?.y', '@x!', '@x(@y(@z))', '@{ <text>@x</text> }',
      ];
      for (const shape of shapes) {
        for (const t of [shape, `f(${shape});`, `${shape}\n${shape}`]) {
          expect(JSON.parse(kernel.debugDocument!('razorBlankScript', t, '')), t).toBe(blankRazorInScript(t));
        }
      }
    });

    it("C#'s preParse equals blankCsharpPreprocessorDirectives", () => {
      for (const text of texts()) {
        for (const t of [text, crlf(text)]) {
          expect(JSON.parse(kernel.debugDocument!('csharpPreParse', t, ''))).toBe(EXTRACTORS.csharp!.preParse!(t, 'a.cs'));
        }
      }
    });

    it("the code blocks equal RazorExtractor's", () => {
      for (const text of texts()) {
        for (const t of [text, crlf(text)]) {
          const reference = (new RazorExtractor('a.razor', t) as unknown as { extractCodeBlocks(): Array<{ content: string; lineOffset: number }> }).extractCodeBlocks();
          expect(JSON.parse(kernel.debugDocument!('razorCodeBlocks', t, ''))).toEqual(reference);
        }
      }
    });
  });

  describe('routing', () => {
    const text = '@model Foo\n<Comp />\n@code { void F() { G(); } }\n<script>f();</script>\n';

    it('Razor is routed by default, and the contract lists it as a document', () => {
      expect(kernelRoutes('razor')).toBe(true);
      const info = kernel.contractInfo();
      expect(info.documents).toContain('razor');
      expect(info.languages).not.toContain('razor');
      expect(tryKernelExtract('Pages/R.razor', text, 'razor')).not.toBeNull();
      expect(tryKernelExtract('Views/R.cshtml', text, 'razor')).not.toBeNull();
    });

    it('the kill switch keeps the TypeScript path, alone and with CODEGRAPH_KERNEL_LANGS=all', () => {
      process.env.CODEGRAPH_KERNEL = '0';
      expect(kernelRoutes('razor')).toBe(false);
      expect(tryKernelExtract('Pages/R.razor', text, 'razor')).toBeNull();
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      expect(kernelRoutes('razor')).toBe(false);
      expect(tryKernelExtract('Pages/R.razor', text, 'razor')).toBeNull();
    });

    it('CODEGRAPH_KERNEL_LANGS routes it by name', () => {
      process.env.CODEGRAPH_KERNEL_LANGS = 'razor';
      expect(kernelRoutes('razor')).toBe(true);
      process.env.CODEGRAPH_KERNEL_LANGS = 'csharp,svelte';
      expect(kernelRoutes('razor')).toBe(false);
      expect(tryKernelExtract('Pages/R.razor', text, 'razor')).toBeNull();
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      expect(kernelRoutes('razor')).toBe(true);
    });

    it('a binary whose contract lists no documents keeps the TypeScript path', () => {
      const mod = kernel as unknown as { contractInfo: () => Record<string, unknown> };
      const original = mod.contractInfo;
      try {
        mod.contractInfo = () => {
          const info = original.call(kernel);
          delete info.documents;
          return info;
        };
        resetKernelForTests();
        expect(getKernel()).not.toBeNull();
        expect(kernelRoutes('razor')).toBe(false);
        expect(tryKernelExtract('Pages/R.razor', text, 'razor')).toBeNull();
        expectSame('older contract', extractFromSource('Pages/R.razor', text, 'razor'), new RazorExtractor('Pages/R.razor', text).extract());
      } finally {
        mod.contractInfo = original;
        resetKernelForTests();
      }
      expect(kernelRoutes('razor')).toBe(true);
    });

    it('a binary that reads Svelte alone keeps Razor on the TypeScript path', () => {
      const mod = kernel as unknown as { contractInfo: () => Record<string, unknown> };
      const original = mod.contractInfo;
      try {
        mod.contractInfo = () => ({ ...original.call(kernel), documents: ['svelte'] });
        resetKernelForTests();
        expect(kernelRoutes('svelte')).toBe(true);
        expect(kernelRoutes('razor')).toBe(false);
        expect(tryKernelExtract('Pages/R.razor', text, 'razor')).toBeNull();
      } finally {
        mod.contractInfo = original;
        resetKernelForTests();
      }
    });

    it('the undecoded fast path decodes to the decoded result', () => {
      for (const [p, t] of [
        ['Pages/Fast.razor', lf(fixture('torture.razor'))],
        ['Views/Fast.cshtml', lf(fixture('torture.cshtml'))],
        ['Pages/Fast.razor', text],
      ] as const) {
        const raw = tryKernelExtractRaw(p, t, 'razor');
        expect(raw).not.toBeNull();
        const decoded = decodeExtractBuffers(raw!.buffers as Parameters<typeof decodeExtractBuffers>[0], p, 'razor');
        const viaKernel = tryKernelExtract(p, t, 'razor')!;
        expectSame('fast path', decoded, viaKernel);
        expect(raw!.errors).toEqual(viaKernel.errors);
        expect(commonJsRequireRefs(p, t, 'razor')).toEqual([]);
      }
    });
  });
});

/**
 * The wire, without a kernel: rows written by hand in ABI 3's layout and
 * decoded. A reference carries its language as any id of the shared table
 * (0 none, 1 the file's, then REF_LANGUAGE_IDS), apart from whether it
 * carries the file's path; a node's `extraJson` is applied after decode stamps
 * the file's language, so a document's node can carry another (an
 * Objective-C++ file's C++ symbols, `{"language":"cpp"}`).
 */
describe('kernel document wire (ABI 3)', () => {
  function buffers(rows: { extraJson?: string; refs: Array<{ flags: number; language: number }> }) {
    let arena = Buffer.alloc(0);
    const put = (s: string): [number, number] => {
      const bytes = Buffer.from(s, 'utf8');
      const at = arena.length;
      arena = Buffer.concat([arena, bytes]);
      return [at, bytes.length];
    };
    const str = (row: Buffer, at: number, s: string | undefined) => {
      const [off, len] = s === undefined ? [NONE, 0] : put(s);
      row.writeUInt32LE(off, at);
      row.writeUInt32LE(len, at + 4);
    };
    const node = Buffer.alloc(NODE_ROW_SIZE);
    for (let at = 20; at < 92; at += 8) str(node, at, undefined);
    node.writeUInt8(NODE_KINDS.indexOf('class'), NODE.kind);
    node.writeUInt32LE(1, NODE.startLine);
    node.writeUInt32LE(2, NODE.endLine);
    str(node, NODE.name, 'A');
    str(node, NODE.qualifiedName, 'A');
    str(node, NODE.id, 'class:a');
    str(node, NODE.extraJson, rows.extraJson);
    const refs = rows.refs.map(({ flags, language }) => {
      const row = Buffer.alloc(REF_ROW_SIZE);
      row.writeUInt32LE(0, REF.fromIdx);
      row.writeUInt8(EDGE_KINDS.indexOf('calls'), REF.kind);
      row.writeUInt8(flags, REF.flags);
      row.writeUInt8(language, REF.language);
      row.writeUInt32LE(1, REF.line);
      row.writeUInt32LE(0, REF.column);
      str(row, REF.referenceName, 'f');
      str(row, REF.candidates, undefined);
      str(row, REF.fromIdStr, undefined);
      return row;
    });
    const meta = Buffer.alloc(META_SIZE);
    meta.writeUInt8(KERNEL_ABI_VERSION, META.version);
    meta.writeUInt32LE(1, META.nodeCount);
    meta.writeUInt32LE(0, META.edgeCount);
    meta.writeUInt32LE(refs.length, META.refCount);
    meta.writeUInt32LE(NONE, META.errorsOff);
    return { meta, nodes: node, edges: Buffer.alloc(0), refs: Buffer.concat(refs), arena: (meta.writeUInt32LE(arena.length, META.arenaLen), arena) };
  }

  it('the reference language table is append-only over the language ids', () => {
    for (const id of REF_LANGUAGE_IDS) expect(LANGUAGES).toContain(id);
    expect(new Set(REF_LANGUAGE_IDS).size).toBe(REF_LANGUAGE_IDS.length);
    expect(REF_LANGUAGE_IDS_FROM + REF_LANGUAGE_IDS.length).toBeLessThanOrEqual(256);
  });

  it("a reference's language is any id, apart from its file path", () => {
    const code = (id: Language) => REF_LANGUAGE_IDS_FROM + REF_LANGUAGE_IDS.indexOf(id as (typeof REF_LANGUAGE_IDS)[number]);
    const decoded = decodeExtractBuffers(
      buffers({
        refs: [
          { flags: 0, language: 0 },
          { flags: REF_FLAG_FILE_PATH, language: REF_LANGUAGE_FILE },
          { flags: REF_FLAG_FILE_PATH, language: code('cpp') },
          { flags: REF_FLAG_FILE_PATH, language: code('objc') },
          { flags: 0, language: code('typescript') },
          { flags: REF_FLAG_FILE_PATH, language: 0 },
        ],
      }),
      'src/a.mm',
      'objc'
    );
    expect(decoded.unresolvedReferences.map((r) => [r.filePath, r.language])).toEqual([
      [undefined, undefined],
      ['src/a.mm', 'objc'],
      ['src/a.mm', 'cpp'],
      ['src/a.mm', 'objc'],
      [undefined, 'typescript'],
      ['src/a.mm', undefined],
    ]);
    expect(() =>
      decodeExtractBuffers(buffers({ refs: [{ flags: 0, language: REF_LANGUAGE_IDS_FROM + REF_LANGUAGE_IDS.length }] }), 'a', 'objc')
    ).toThrow(/names no language/);
  });

  it("a node's extraJson wins over the file's language decode stamps", () => {
    const stamped = decodeExtractBuffers(buffers({ refs: [] }), 'src/a.mm', 'objc');
    expect(stamped.nodes[0]!.language).toBe('objc');
    const carried = decodeExtractBuffers(buffers({ extraJson: '{"language":"cpp"}', refs: [] }), 'src/a.mm', 'objc');
    expect(carried.nodes[0]!.language).toBe('cpp');
    expect(carried.nodes[0]!.filePath).toBe('src/a.mm');
  });
});

/**
 * Godot text resources: a `.tscn` scene, a `.tres` resource and
 * `project.godot` are documents of kind `godot_resource` in a
 * `godot_resource` file (godot-resource-extractor.ts,
 * codegraph-kernel/src/doc/godot.rs). No parts: the kernel reads the lines
 * itself and must give what the GodotResourceExtractor gives, in emission
 * order. The edges' metadata (a connection's signal and method) is compared
 * as its own JSON too: the ordered form keeps only the edge's own keys.
 */
const GODOT_INLINE: Array<[string, string]> = [
  ['empty file', ''],
  ['one newline', '\n'],
  ['a lone section', '[gd_scene format=3]'],
  ['a node without a name', '[node type="Node2D"]\n[node parent="."]\n'],
  ['empty attributes', '[node name="" type="" parent=""]\n[sub_resource id="" type=""]\n[ext_resource path="" id="1"]\n[gd_resource script_class=""]\n'],
  ['attributes of every shape', '[node name=\'Single\' type=Bare parent="." x=\"open instance=ExtResource( 1 ) 9bad=1 a.b=2 c= 3]\n'],
  ['section lookalikes', '[center]\n[true, false]\n[1abc]\n[node name="a"] x\n[node  ]\n[ node name="b"]\n[a b=[1] c=2] \n'],
  ['spaces of every kind', '[node name="N"\ttype="T"]　\n[node name="M" parent="."]﻿\n'],
  ['U+2028 inside a header', '[node name="a b"]\n[node name="c" parent="."] \n'],
  ['scene paths', '[node name="Root"]\n[node name="A" parent="."]\n[node name="B" parent="A"]\n[node name="C" parent="./A/B"]\n[node name="D" parent="Root/A"]\n[node name="E" parent="Nope"]\n[node name="Root2"]\n'],
  ['children before any root', '[node name="A" parent="."]\n[node name="B" parent="A"]\n[node name="Root"]\n[node name="C" parent="A"]\n'],
  ['instances and scripts', '[ext_resource path="res://a.gd" id="1"]\n[ext_resource path="res://b.tscn" id="2_b"]\n[node name="R" instance=ExtResource("2_b")]\nscript = ExtResource( 1 )\n  script=ExtResource("missing")\nscripts = ExtResource("1")\n[node name="S" parent="." instance=ExtResource("nope")]\n'],
  ['a later script line wins the return type', '[ext_resource path="res://a.gd" id="1"]\n[ext_resource path="res://b.gd" id="2"]\n[node name="R"]\nscript = ExtResource("1")\nscript = ExtResource("2")\nscript = ExtResource("1")\n'],
  ['an ext_resource without a path keeps the owner', '[ext_resource path="res://a.gd" id="1"]\n[node name="R"]\n[ext_resource type="Script" id="2"]\nscript = ExtResource("1")\n'],
  ['connections', '[ext_resource path="res://a.gd" id="1"]\n[node name="R"]\nscript = ExtResource("1")\n[node name="C" parent="."]\n[connection signal="s" from="C" to="." method="m"]\n[connection signal="s" from="C" to="." method="m"]\n[connection from="X" to="C" method="n"]\n[connection signal="t" from="." to="." ]\n[connection signal="" from="." to="." method="o"]\n'],
  ['a connection with no scene node', '[connection signal="s" from="." method="m"]\n'],
  ['multi-line strings', '[resource]\ntext = "a [node name=\\"X\\"]\n[node name=\\"Y\\"]\nb"\n[node name="Z"]\nescaped = "\\\\"\n[node name="W"]\n; "comment quote\n[node name="V"]\n'],
  ['project.godot comments and autoloads', '; "a quote in a comment\nconfig_version=5\n[autoload]\nA="*res://a.gd"\n[input]\nx={\n"events": []\n}\n'],
  ['inline paths', 'a = "res://x.png"\nb = \'res://y.png\'\nc = "res://mixed.png\'\nd = "res://" e = "res://after.png"\nf = "res://a"res://b"\ng = "res://multi\nline.png"\nh = "res://unclosed\n'],
  ['inline paths repeated and outside the BMP', '😀 a = "res://😀/é.png" b = "res://😀/é.png" 𝒳 c = "res://second.png"\n"res://line2.png"\n'],
  ['lone CR line ends', '[node name="R"]\r[node name="C" parent="."]\rpath = "res://cr.png"\r'],
  ['a last line outside the BMP', '[node name="R"]\n😀𝒳'],
];

const GODOT_FIXTURES = ['torture.tscn', 'torture.tres', 'torture-project.godot'];

describe.skipIf(!kernelBuilt)('kernel document parity: Godot resources', () => {
  let kernel: KernelModule;

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    delete process.env.CODEGRAPH_KERNEL;
    delete process.env.CODEGRAPH_KERNEL_LANGS;
    resetKernelForTests();
    kernel = getKernel()!;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  const metadata = (r: ExtractionResult): string[] => r.edges.map((e) => JSON.stringify(e.metadata ?? null));

  /** The kernel reads `source` (no deferral) and its result is the reference's, alone and through extractFromSource. */
  function assertParity(filePath: string, source: string): ExtractionResult {
    expect(() => kernel.extractDocument!(filePath, source, 'godot_resource', 'godot_resource', BUDGET_MS), `${filePath}: kernel read`).not.toThrow();
    const viaKernel = tryKernelExtract(filePath, source, 'godot_resource');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();
    const reference = new GodotResourceExtractor(filePath, source).extract();
    expectSame(filePath, viaKernel!, reference);
    expect(metadata(viaKernel!), `${filePath}: edge metadata`).toEqual(metadata(reference));

    const routed = extractFromSource(filePath, source, 'godot_resource');
    process.env.CODEGRAPH_KERNEL = '0';
    const unrouted = extractFromSource(filePath, source, 'godot_resource');
    delete process.env.CODEGRAPH_KERNEL;
    expectSame(`${filePath} (extractFromSource)`, routed, unrouted);
    expect(metadata(routed), `${filePath} (extractFromSource): edge metadata`).toEqual(metadata(unrouted));
    return viaKernel!;
  }

  function deferral(filePath: string, source: string): string {
    try {
      kernel.extractDocument!(filePath, source, 'godot_resource', 'godot_resource', BUDGET_MS);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    return '(read)';
  }

  describe('fixtures', () => {
    for (const name of GODOT_FIXTURES) {
      it(`${name}: every shape, as written, CRLF and BOM`, () => {
        const text = lf(fixture(name));
        const result = assertParity(`game/${name}`, text);
        assertParity(`game/crlf-${name}`, crlf(text));
        assertParity(`game/bom-${name}`, '﻿' + text);
        expect(result.unresolvedReferences.length).toBeGreaterThan(1);
      });
    }

    it('torture.tscn: the scene tree, scripts and connections, pinned on the kernel', () => {
      const filePath = 'game/torture.tscn';
      const result = assertParity(filePath, lf(fixture('torture.tscn')));
      const component = (name: string) => result.nodes.find((n) => n.kind === 'component' && n.name === name);
      const idOf = (name: string) => component(name)!.id;
      expect(result.nodes[0]!.id).toBe(`file:${filePath}`);
      // What runs on a node: its script, or the scene it instances.
      expect(component('Player')?.returnType).toBe('res://player/player.gd');
      expect(component('HUD')?.returnType).toBe('res://ui/hud.tscn');
      expect(component('Deep')?.qualifiedName).toBe(`${filePath}::node:HUD/Label/Deep`);
      expect(component('<unnamed_node>')).toBeTruthy();
      // A string's lines are its value: no node `Fake`.
      expect(component('Fake')).toBeUndefined();
      // A connection calls the handler on the `to` node's script, from the `from` node.
      const calls = result.unresolvedReferences.filter((r) => r.referenceKind === 'calls');
      expect(calls.map((r) => r.referenceName)).toContain('res://player/player.gd::_on_hud_pressed');
      expect(calls.find((r) => r.referenceName.endsWith('::_on_hud_pressed'))?.fromNodeId).toBe(idOf('HUD'));
      const edge = result.edges.find((e) => e.kind === 'references' && e.source === idOf('Collision'));
      expect(edge?.provenance).toBe('heuristic');
      expect(edge?.metadata).toEqual({ signal: 'body_entered', method: '_on_body' });
      // References carry the file's path and language.
      for (const r of result.unresolvedReferences) {
        expect(r.filePath).toBe(filePath);
        expect(r.language).toBe('godot_resource');
      }
    });
  });

  describe('inline texts', () => {
    for (const [label, text] of GODOT_INLINE) {
      it(label, () => {
        assertParity('game/inline.tscn', text);
        assertParity('game/inline-crlf.tres', crlf(text));
        assertParity('project.godot', '﻿' + text);
      });
    }
  });

  describe('deferral classes', () => {
    it('negative-column: a connection whose line holds no `to=` while the scene has a root', () => {
      const text = '[node name="R"]\n[connection signal="s" from="." method="m"]\n';
      expect(deferral('game/neg.tscn', text)).toMatch(/^defer: negative-column: /);
      expect(tryKernelExtract('game/neg.tscn', text, 'godot_resource')).toBeNull();
      const reference = new GodotResourceExtractor('game/neg.tscn', text).extract();
      expect(reference.edges.find((e) => e.kind === 'references')?.column).toBe(-1);
      expectSame('fallback', extractFromSource('game/neg.tscn', text, 'godot_resource'), reference);
    });
  });

  describe('routing', () => {
    const text = '[node name="R"]\n[node name="C" parent="."]\n';

    it('Godot resources are routed by default, and the contract lists them as a document', () => {
      expect(kernelRoutes('godot_resource')).toBe(true);
      const info = kernel.contractInfo();
      expect(info.documents).toContain('godot_resource');
      expect(info.languages).not.toContain('godot_resource');
      expect(tryKernelExtract('game/R.tscn', text, 'godot_resource')).not.toBeNull();
    });

    it('the kill switch keeps the TypeScript path', () => {
      process.env.CODEGRAPH_KERNEL = '0';
      expect(kernelRoutes('godot_resource')).toBe(false);
      expect(tryKernelExtract('game/R.tscn', text, 'godot_resource')).toBeNull();
    });

    it('a binary whose contract lists no godot_resource document keeps the TypeScript path', () => {
      const mod = kernel as unknown as { contractInfo: () => Record<string, unknown> };
      const original = mod.contractInfo;
      try {
        mod.contractInfo = () => {
          const info = original.call(kernel);
          info.documents = (info.documents as string[]).filter((d) => d !== 'godot_resource');
          return info;
        };
        resetKernelForTests();
        expect(getKernel()).not.toBeNull();
        expect(kernelRoutes('godot_resource')).toBe(false);
        expect(tryKernelExtract('game/R.tscn', text, 'godot_resource')).toBeNull();
        expectSame('older contract', extractFromSource('game/R.tscn', text, 'godot_resource'), new GodotResourceExtractor('game/R.tscn', text).extract());
      } finally {
        mod.contractInfo = original;
        resetKernelForTests();
      }
      expect(kernelRoutes('godot_resource')).toBe(true);
    });

    it('the undecoded fast path decodes to the decoded result', () => {
      for (const t of [lf(fixture('torture.tscn')), lf(fixture('torture.tres')), text]) {
        const raw = tryKernelExtractRaw('game/Fast.tscn', t, 'godot_resource');
        expect(raw).not.toBeNull();
        const decoded = decodeExtractBuffers(raw!.buffers as Parameters<typeof decodeExtractBuffers>[0], 'game/Fast.tscn', 'godot_resource');
        const viaKernel = tryKernelExtract('game/Fast.tscn', t, 'godot_resource')!;
        expectSame('fast path', decoded, viaKernel);
        expect(metadata(decoded)).toEqual(metadata(viaKernel));
      }
    });
  });

  describe('the entry', () => {
    it('reads kind godot_resource in a godot_resource file only', () => {
      expect(() => kernel.extractDocument!('a.tscn', '[node name="R"]', 'godot_resource', 'svelte', BUDGET_MS)).toThrow(/reads no document of kind godot_resource in a svelte file/);
      expect(() => kernel.extractFile('a.tscn', '[node name="R"]', 'godot_resource', BUDGET_MS)).toThrow(/language: godot_resource/);
    });
  });
});
