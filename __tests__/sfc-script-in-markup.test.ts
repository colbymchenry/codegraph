/**
 * Which `<script>` in a Svelte or Astro file is a script (#3489).
 *
 * Every `<script …>…</script>` in the raw source was taken for a script block
 * and handed to the JavaScript or TypeScript extractor, wherever it was
 * written. The common way to emit structured data,
 *
 *     {@html `<script type="application/ld+json">${JSON.stringify(schema)}</script>`}
 *
 * is a string inside a template expression: its "body" is `${…}`, which does
 * not parse, so the file was stored with "parse produced no symbols — the
 * file is indexed but contributes nothing to the graph" and `status` listed
 * it under "could not be parsed", though its real script was indexed. With
 * the closing tag escaped (`<\/script>`) and the component's script written
 * after the markup, the string's `<script>` ran on to the real `</script>`
 * and the component lost every symbol.
 *
 * A `<script>` is a script where it is written as an element: not inside a
 * template expression (Svelte's `{…}`, a string or a template literal in
 * Astro's), not inside an HTML comment, not inside a quoted attribute value,
 * and, in Astro, not in the frontmatter. One whose `type` is not JavaScript
 * (`application/ld+json`, `importmap`, `text/template`) is an element with a
 * body of data: not parsed, and not read as markup either.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { syntaxRegionsFor } from '../src/extraction/syntax-tokens';
import type { ExtractionResult } from '../src/types';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

const T = '`';
const lines = (...l: string[]) => l.join('\n') + '\n';

/** The symbols a file yields, as "name@line", sorted. */
const symbols = (r: ExtractionResult) =>
  r.nodes.filter((n) => n.kind !== 'file' && n.kind !== 'component').map((n) => `${n.name}@${n.startLine}`).sort();
/** The calls a file makes, as "name@line", in order. */
const calls = (r: ExtractionResult) =>
  r.unresolvedReferences.filter((u) => u.referenceKind === 'calls').map((u) => `${u.referenceName}@${u.line}`);

// The three files of the report.
const LITERAL = lines(
  '<script lang="ts">',
  '\tconst x = 1;',
  '\tfunction hello() { return x; }',
  '</script>',
  '',
  `{@html ${T}<script type="application/ld+json">\${JSON.stringify({ a: 1 })}</script>${T}}`,
  '',
  '<p>{hello()}</p>',
);
const ESCAPED = LITERAL.replace('</script>`}', '<\\/script>`}');
const ONLY = lines('<script lang="ts">', '\tconst x = 1;', '\tfunction hello() { return x; }', '</script>', '', '<p>{hello()}</p>');

describe('a <script> written inside a Svelte template expression', () => {
  it('is not a script block: the file has no parse error (the report)', () => {
    const r = extractFromSource('src/routes/+page.svelte', LITERAL);
    expect(r.errors).toEqual([]);
    expect(symbols(r)).toEqual(['hello@3', 'x@2']);
    // What the expression interpolates is the component's own code, and the
    // line is read like any other line of markup.
    expect(calls(r)).toEqual(['JSON.stringify@6', 'hello@8']);
  });

  it('reads the escaped and the plain file as before', () => {
    expect(ESCAPED).toContain('<\\/script>`}');
    for (const source of [ESCAPED, ONLY]) {
      const r = extractFromSource('src/routes/+page.svelte', source);
      expect(r.errors).toEqual([]);
      expect(symbols(r)).toEqual(['hello@3', 'x@2']);
    }
  });

  it("does not run on to the component's own script when its closing tag is escaped", () => {
    const r = extractFromSource('src/routes/+page.svelte', lines(
      `{@html ${T}<script type="application/ld+json">\${JSON.stringify(schema)}<\\/script>${T}}`,
      '<p>{fmt(date)}</p>',
      '<Header />',
      '<script lang="ts">',
      '\tconst ready = true;',
      '\tfunction later() { return ready; }',
      '</script>',
    ));
    expect(r.errors).toEqual([]);
    expect(symbols(r)).toEqual(['later@6', 'ready@5']);
    // The markup between the two is still read.
    expect(calls(r)).toEqual(expect.arrayContaining(['JSON.stringify@1', 'fmt@2']));
    expect(r.unresolvedReferences.some((u) => u.referenceName === 'Header' && u.line === 3)).toBe(true);
  });

  it('holds for a template literal over several lines, with JavaScript in it', () => {
    const r = extractFromSource('src/routes/+layout.svelte', lines(
      '<script>',
      '\tfunction real() {}',
      '</script>',
      `{@html ${T}`,
      '\t<script>',
      '\t\twindow.__DATA__ = ${serialize(data)};',
      '\t\tfunction boot() {}',
      '\t</script>',
      `${T}}`,
    ));
    expect(r.errors).toEqual([]);
    // `boot` is text the page is sent, not a function of this component.
    expect(symbols(r)).toEqual(['real@2']);
    expect(calls(r)).toContain('serialize@6');
  });

  it('holds for a string, a concatenation and a nested template', () => {
    for (const expression of [
      `{@html '<script type="application/ld+json">' + JSON.stringify(schema) + '</script>'}`,
      `{@html "<script>window.x = " + JSON.stringify(schema) + "</script>"}`,
      `{@html ${T}\${head ? ${T}<script>window.x = \${JSON.stringify(schema)}</script>${T} : ''}${T}}`,
      `<svelte:head>{@html ${T}<script>window.x = \${JSON.stringify(schema)}</script>${T}}</svelte:head>`,
      `<Seo jsonLd={${T}<script type="application/ld+json">\${JSON.stringify(schema)}</script>${T}} />`,
    ]) {
      const r = extractFromSource('src/routes/+page.svelte', lines(expression, '<script>', '\tfunction real() {}', '</script>'));
      expect(r.errors, expression).toEqual([]);
      expect(symbols(r), expression).toEqual(['real@3']);
    }
  });

  it('reads past braces, strings and comments inside an expression to its end', () => {
    const r = extractFromSource('src/lib/List.svelte', lines(
      '{#each items as { id, name } (id)}',
      `\t<li title={label({ a: '}', b: "{" })} class={${T}row \${odd ? ${T}}${T} : '{'} end${T}}>{name}</li>`,
      '{/each}',
      `{@html /* </script> */ note(${T}<script>\${'}'}</script>${T})}`,
      '<script>',
      '\tfunction real() {}',
      '</script>',
    ));
    expect(r.errors).toEqual([]);
    expect(symbols(r)).toEqual(['real@6']);
    expect(calls(r)).toContain('label@2');
  });

  it('never hides the script that follows an expression or a comment it cannot close', () => {
    for (const markup of [
      '<p>{oops</p>',
      '<!-- never closed',
      `<p title="never closed>{label}</p>`,
      `<p>{text.replace(/{/g, '')}</p>`,
      `<p>{text.replace(/${T}/g, '')}</p>`,
      `<p>{text.replace(/\\/\\//g, '/')}</p>`,
      `<p>it's {count} o'clock</p>`,
    ]) {
      const r = extractFromSource('src/lib/Odd.svelte', lines(markup, '<script>', '\tfunction real() {}', '</script>', '<p>{after()}</p>'));
      expect(symbols(r), markup).toEqual(['real@3']);
      expect(calls(r), markup).toContain('after@5');
    }
  });

  it('leaves a <style> inside an expression to the markup scan', () => {
    const r = extractFromSource('src/lib/Theme.svelte', lines(
      `{@html ${T}<style>\${themeCss(theme)}</style>${T}}`,
      '<p>{label(theme)}</p>',
    ));
    expect(r.errors).toEqual([]);
    expect(calls(r)).toEqual(['themeCss@1', 'label@2']);
  });
});

describe('a <script> that is not an element of a Svelte file', () => {
  it('is not read inside an HTML comment', () => {
    const r = extractFromSource('src/lib/Old.svelte', lines(
      '<!-- <script>',
      '\tfunction old() {}',
      '</script> -->',
      '<script>',
      '\tfunction current() {}',
      '</script>',
      '<!--',
      '<p>{gone()}</p> <script>function alsoOld() {}</script>',
      '-->',
    ));
    expect(r.errors).toEqual([]);
    expect(symbols(r)).toEqual(['current@5']);
  });

  it('is not read inside a quoted attribute value', () => {
    const r = extractFromSource('src/lib/Frame.svelte', lines(
      '<script>',
      '\tfunction real() {}',
      '</script>',
      '<iframe title="demo" srcdoc="<script>function inFrame() {}</script>"></iframe>',
      `<iframe title='demo' srcdoc='<p>{label}</p><script>function inFrame() {}</script>'></iframe>`,
    ));
    expect(r.errors).toEqual([]);
    expect(symbols(r)).toEqual(['real@2']);
  });
});

describe('a <script> whose type is not JavaScript', () => {
  it('is neither parsed nor read as markup, in <svelte:head> or at the top', () => {
    for (const data of [
      '<script type="application/ld+json">{"@context": "https://schema.org", "@type": "Thing"}</script>',
      '<script type="text/template" id="row"><div>{{ format(name) }}</div></script>',
      '<script type="text/x-handlebars-template">{{#each rows}}<Row>{{ format(this) }}</Row>{{/each}}</script>',
      '<script type="importmap">{ "imports": { "app": "/app.js" } }</script>',
      '<script type="application/json" id="state">{"count": 1}</script>',
    ]) {
      for (const markup of [`<svelte:head>\n\t${data}\n</svelte:head>`, data]) {
        const r = extractFromSource('src/routes/+layout.svelte', lines('<script>', '\tconst ready = true;', '</script>', markup, '<p>{fmt(ready)}</p>'));
        expect(r.errors, markup).toEqual([]);
        expect(symbols(r), markup).toEqual(['ready@2']);
        expect(calls(r).map((c) => c.replace(/@\d+$/, '')), markup).toEqual(['fmt']);
        expect(r.unresolvedReferences.some((u) => u.referenceName === 'Row'), markup).toBe(false);
      }
    }
  });

  it('still reads a type that is JavaScript', () => {
    for (const attribute of [
      'type="module"',
      'type="text/javascript"',
      'type="text/javascript; charset=utf-8"',
      'type="application/javascript"',
      'type="text/partytown"',
      'type="text/typescript"',
      // svelte-preprocess's bare name.
      'type="ts"',
      // Not a `type` at all.
      'data-type="lazy"',
    ]) {
      const r = extractFromSource('src/routes/+layout.svelte', lines(
        '<svelte:head>',
        `\t<script ${attribute}>`,
        '\t\tfunction track() {}',
        '\t</script>',
        '</svelte:head>',
      ));
      expect(r.errors, attribute).toEqual([]);
      expect(symbols(r), attribute).toEqual(['track@3']);
    }
  });
});

describe("a Svelte component's own scripts", () => {
  it('are found before and after markup, module and instance, around an inline one', () => {
    for (const module of ['context="module"', 'module']) {
      const r = extractFromSource('src/lib/Card.svelte', lines(
        `<script ${module} lang="ts">`,
        '\texport const prerender = true;',
        '\texport function load() { return fetchCard(); }',
        '</script>',
        '',
        '<svelte:head>',
        `\t{@html ${T}<script type="application/ld+json">\${JSON.stringify(schema)}</script>${T}}`,
        '</svelte:head>',
        '<article>{title(card)}</article>',
        '',
        '<script lang="ts">',
        '\tlet { card } = $props();',
        '\tlet open = $state(false);',
        '\tconst schema = $derived(toSchema(card));',
        '\tfunction toggle() { open = !open; }',
        '</script>',
      ));
      expect(r.errors, module).toEqual([]);
      expect(symbols(r), module).toEqual(expect.arrayContaining(['load@3', 'prerender@2', 'schema@14', 'toggle@15']));
      expect(symbols(r).some((s) => /@(?:[5-9]|10)$/.test(s)), module).toBe(false);
      // Runes are the compiler's, not calls; the rest are the component's.
      const made = calls(r);
      expect(made, module).toEqual(expect.arrayContaining(['fetchCard@3', 'JSON.stringify@7', 'title@9', 'toSchema@14']));
      expect(made.some((c) => c.startsWith('$')), module).toBe(false);
    }
  });

  it('keep a JavaScript <script> nested in <svelte:head>, as before', () => {
    const r = extractFromSource('src/routes/+layout.svelte', lines(
      '<svelte:head>',
      '\t<script>',
      '\t\twindow.dataLayer = window.dataLayer || [];',
      '\t\tfunction gtag() { dataLayer.push(arguments); }',
      '\t</script>',
      '</svelte:head>',
      '<script>',
      '\tconst a = 1;',
      '</script>',
    ));
    expect(r.errors).toEqual([]);
    expect(symbols(r)).toEqual(['a@8', 'gtag@4']);
  });

  it('read an opening tag whose quoted attribute holds a ">"', () => {
    const r = extractFromSource('src/lib/Pick.svelte', lines(
      '<script lang="ts" generics="T extends Record<string, unknown>">function first() {}',
      '\tfunction pick() {}',
      '</script>',
      '<p>{pick()}</p>',
    ));
    expect(r.errors).toEqual([]);
    expect(symbols(r)).toEqual(['first@1', 'pick@2']);
  });
});

describe('a <script> written inside an Astro expression or frontmatter', () => {
  it('is not a script block in a frontmatter string', () => {
    const r = extractFromSource('src/pages/index.astro', lines(
      '---',
      'const schema = { a: 1 };',
      `const tag = ${T}<script type="application/ld+json">\${JSON.stringify(schema)}</script>${T};`,
      'function front() { return tag; }',
      '---',
      '<Fragment set:html={tag} />',
      '<script>',
      '\tfunction client() {}',
      '</script>',
    ));
    expect(r.errors).toEqual([]);
    expect(symbols(r)).toEqual(['client@8', 'front@4', 'schema@2', 'tag@3']);
    // Read once, as frontmatter.
    expect(calls(r).filter((c) => c === 'JSON.stringify@3')).toHaveLength(1);
  });

  it('is not a script block in a set:html template literal', () => {
    const r = extractFromSource('src/pages/index.astro', lines(
      '---',
      'const schema = { a: 1 };',
      '---',
      `<Fragment set:html={${T}<script type="application/ld+json">\${JSON.stringify(schema)}</script>${T}} />`,
      '<p>{fmt(schema)}</p>',
      `<div title=${T}<script>\${fmt(schema)}</script>${T}></div>`,
      '<!-- <script>function old() {}</script> -->',
    ));
    expect(r.errors).toEqual([]);
    expect(symbols(r)).toEqual(['schema@2']);
    expect(calls(r)).toEqual(expect.arrayContaining(['JSON.stringify@4', 'fmt@5']));
  });

  it('is still one as an element inside an expression', () => {
    const r = extractFromSource('src/pages/index.astro', lines(
      '---',
      'const on = true;',
      '---',
      '{on && <script is:inline>function track() {}</script>}',
      '{on ? <script>function a() {}</script> : <script>function b() {}</script>}',
    ));
    expect(r.errors).toEqual([]);
    expect(symbols(r)).toEqual(['a@5', 'b@5', 'on@2', 'track@4']);
  });

  it('is data, not TypeScript, when its type is not JavaScript', () => {
    const r = extractFromSource('src/pages/index.astro', lines(
      '---',
      'const a = 1;',
      '---',
      '<script type="text/template" id="row"><div>{{ format(name) }}</div></script>',
      '<script type="application/ld+json">{"@context": "https://schema.org"}</script>',
      '<p>{fmt(a)}</p>',
    ));
    expect(r.errors).toEqual([]);
    expect(symbols(r)).toEqual(['a@2']);
    expect(calls(r)).toEqual(['fmt@6']);
  });
});

describe('the viewer highlights the scripts the extractor read', () => {
  it('not the one inside an expression, nor one that is data', () => {
    const body = (source: string, host: 'svelte' | 'astro') => syntaxRegionsFor(source, host)?.map((r) => source.slice(r.start, r.end));
    expect(body(LITERAL, 'svelte')).toEqual(['\n\tconst x = 1;\n\tfunction hello() { return x; }\n']);
    expect(body('<script type="application/ld+json">{"a": 1}</script>\n<script>\nlet x = 1;\n</script>\n', 'svelte')).toEqual(['\nlet x = 1;\n']);
    expect(body(`---\nconst a = 1;\n---\n<Fragment set:html={${T}<script>\${a}</script>${T}} />\n<script>\nlet x = 1;\n</script>\n`, 'astro'))
      .toEqual(['const a = 1;', '\nlet x = 1;\n']);
  });
});

describe.each(['default', 'wasm'])('an indexed project with a <script> inside {@html} (%s)', (backend) => {
  let root: string;
  let cg: CodeGraph | undefined;
  let kernel: string | undefined;

  beforeAll(async () => {
    kernel = process.env.CODEGRAPH_KERNEL;
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else delete process.env.CODEGRAPH_KERNEL;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-sfc-script-in-markup-'));
    const files: Record<string, string> = {
      'a-literal.svelte': LITERAL,
      'b-escaped.svelte': ESCAPED,
      'c-only.svelte': ONLY,
      'src/routes/+page.svelte': lines(
        `{@html ${T}<script type="application/ld+json">\${JSON.stringify(schema)}<\\/script>${T}}`,
        '<p>{hello()}</p>',
        '<script lang="ts">',
        '\tconst schema = { a: 1 };',
        '\tfunction hello() { return schema; }',
        '</script>',
      ),
    };
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
    if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernel;
  });

  it('lists no file as unparsed', () => {
    expect(cg!.getIndexHealth().parseErrors).toEqual([]);
  });

  it('has the function of every file, the one written after the markup too', () => {
    const where = cg!.getNodesByKind('function').filter((n) => n.name === 'hello').map((n) => `${n.filePath}:${n.startLine}`).sort();
    expect(where).toEqual(['a-literal.svelte:3', 'b-escaped.svelte:3', 'c-only.svelte:3', 'src/routes/+page.svelte:5']);
  });
});
