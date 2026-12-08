/**
 * Kernel↔reference parity for documents: template formats the native kernel
 * reads whole (docs/design/kernel-documents.md). Svelte first.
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
 * The corpus sweep is scripts/kernel-parity.mjs (`--lang svelte`). Skips when
 * no kernel binary is staged; CODEGRAPH_KERNEL_EXPECT=1 turns that into a
 * failure (kernel-scaffold.test.ts).
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';
import { SvelteExtractor } from '../src/extraction/svelte-extractor';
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

    it('part-preparse: each hook that may change a part', () => {
      const cases: Array<[string, RegExp]> = [
        ['<script lang="ts">\n  export type * from "./x";\n</script>\n', /^defer: part-preparse: a typescript part's preParse hook may change it \(EXPORT_TYPE_STAR_HINT\)/],
        ['<script lang="ts">\n  type F<in T> = (x: T) => void;\n</script>\n', /^defer: part-preparse: a typescript part's preParse hook may change it \(VARIANCE_HINT\)/],
        ['<script>\n  const a = "</b>";\n</script>\n', /^defer: part-preparse: a javascript part's preParse hook may change it \(mayHoldJsx\)/],
      ];
      for (const [i, [text, message]] of cases.entries()) {
        expect(deferral(`src/P${i}.svelte`, text)).toMatch(message);
        assertFallback(`src/P${i}.svelte`, text);
      }
    });

    it("part-preparse: blankFlowSyntax, by the document's path", () => {
      // A file is a Svelte document by its language, and a project may map any
      // extension to it: a TypeScript part under a path that blankFlowSyntax's
      // pattern matches is blanked by the reference when it carries `@flow`.
      const flow =
        '<script lang="ts">\n// @flow\nconst a: ?string = f();\ntype T = {| a: number |};\n' +
        'export function g(x: ?number) { return h(x); }\n</script>\n<p>{k()}</p>\n';
      for (const p of ['src/x.js', 'src/x.jsx', 'src/x.mjs', 'src/x.cjs']) {
        expect(deferral(p, flow), p).toMatch(/^defer: part-preparse: a typescript part's preParse hook may change it \(blankFlowSyntax\)/);
        assertFallback(p, flow);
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
            if (hook === null) {
              const pre = EXTRACTORS[language]?.preParse?.(part, p || undefined) ?? part;
              expect(pre, `${language} ${p}: ${part}`).toBe(part);
            }
          }
        }
      }
      expect(JSON.parse(kernel.debugDocument!('preParseHook', 'f(a, in b)', 'typescript'))).toBe('VARIANCE_HINT');
      expect(JSON.parse(kernel.debugDocument!('preParseHook', 'f(a, inb)', 'typescript'))).toBeNull();
      expect(JSON.parse(kernel.debugDocument!('preParseHook', 'let a = 1;', 'typescript\nsrc/x.js'))).toBe('blankFlowSyntax');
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
      expect(info.documents).toEqual(['svelte']);
      expect(info.refLanguages).toEqual([...REF_LANGUAGE_IDS]);
      expect(() => kernel.extractDocument!('a.dfm', 'object A: TA end', 'dfm', 'pascal', BUDGET_MS)).toThrow(/reads no document of kind dfm in a pascal file/);
      expect(() => kernel.extractDocument!('a.svelte', '<p/>', 'svelte', 'vue', BUDGET_MS)).toThrow(/reads no document/);
      let message = '';
      try {
        kernel.extractDocument!('a.dfm', '', 'dfm', 'pascal', BUDGET_MS);
      } catch (err) {
        message = String(err);
      }
      expect(message).not.toMatch(/defer:/);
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
