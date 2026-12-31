import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Node as SyntaxNode } from 'web-tree-sitter';
import { extractFromSource } from '../src/extraction';
import { CfmlExtractor } from '../src/extraction/cfml-extractor';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { resetKernelForTests, tryKernelExtract } from '../src/extraction/kernel';
import type { ExtractionResult } from '../src/types';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cfml', 'cfscript', 'cfquery']);
});

function component(markup: string, eol: string) {
  return [
    '<cfcomponent>',
    '<cffunction name="render">',
    '<cfset before()>',
    markup,
    '<cfset after()>',
    '</cffunction>',
    '<cffunction name="later"><cfset finish()></cffunction>',
    '</cfcomponent>',
  ].join(eol);
}

const cases = ['<br>', '<img src="x" alt="">', '<wbr>', '<hr>', '<input>', '<br />', '<span>text</span>'].flatMap((body) => [
  {
    label: `identical expressions around ${body}`,
    source: component(`<cfoutput>é😀 #lead()#<#a()# title="#attr()#">${body}</#a()#>#trail()#</cfoutput>`, '\n'),
    calls: ['lead', 'a', 'attr', 'trail'],
  },
  {
    label: `distinct expressions around ${body}`,
    source: component(`<cfoutput>é😀 #lead()#<#a()# title="#attr()#">${body}</#c()#>#trail()#</cfoutput>`, '\r\n'),
    calls: ['lead', 'a', 'attr', 'c', 'trail'],
  },
  {
    label: `adjacent expressions around ${body}`,
    source: component(`<cfoutput>é😀 #lead()#<#a()##b()# title="#attr()#">${body}</#a()##c()#>#trail()#</cfoutput>`, '\r\n'),
    calls: ['lead', 'a', 'b', 'attr', 'c', 'trail'],
  },
]);

cases.push(
  {
    label: 'literal tag names outside the output context',
    source: component('<x-#literal()#><br></x-#ignored()#><cfoutput>##escaped()## #live()#</cfoutput>', '\n'),
    calls: ['live'],
  },
  {
    label: 'several void elements with calls in an attribute and in text',
    source: component('<cfoutput><#a()##b()#><img alt="#altText()#"><BR>#inside()#</#a()##c()#></cfoutput>', '\n'),
    calls: ['a', 'b', 'altText', 'inside', 'c'],
  },
  {
    label: 'nested dynamic names with distinct outer expressions',
    source: component('<cfoutput>é😀 #lead()#<#a()##b()# title="#attr()#"><#nested()#><br></#nested()#></#a()##c()#>#trail()#</cfoutput>', '\r\n'),
    calls: ['lead', 'a', 'b', 'attr', 'nested', 'c', 'trail'],
  },
);

// U+212A lowercases to ASCII k in JavaScript, but HTML only folds ASCII.
const nonVoidCases: { label: string; source: string }[] = [];
for (const [ascii, other] of [['LINK', 'linK'], ['TRACK', 'tracK']] as const) {
  for (const name of ['#a()#', '#a()##u()#']) {
    const source = (tag: string) => component(`<cfoutput>🌄文 #head()#<${name}><${tag}></${name}>#tail()#</cfoutput>`, '\r\n');
    cases.push({
      label: `${name} around <${ascii}>`,
      source: source(ascii),
      calls: name === '#a()#' ? ['head', 'a', 'tail'] : ['head', 'a', 'u', 'tail'],
    });
    nonVoidCases.push({ label: `${name} around <${other}>`, source: source(other) });
  }
}

const kernelBuilt = existsSync(join(__dirname, '..', 'codegraph-kernel', 'prebuilds',
  `${process.platform}-${process.arch}`, 'codegraph-kernel.node'));

function withoutTimes({ durationMs: _duration, nodes, ...rest }: ExtractionResult) {
  return { ...rest, nodes: nodes.map(({ updatedAt: _updated, ...node }) => node) };
}

describe('HTML void elements in CFML dynamic tags', () => {
  it.each(cases)('keeps method boundaries and call locations for $label', ({ source, calls }) => {
    const lines = source.split('\n');
    const result = extractFromSource('View.cfc', source);
    const owners = new Map(result.nodes.map((n) => [n.id, n.qualifiedName]));
    const call = (name: string, line: number, owner = 'View::render') => ({
      name, line, column: lines[line - 1]!.indexOf(name + '()'), owner,
    });

    expect.soft(result.nodes.filter((n) => n.kind === 'method').map((n) => [n.qualifiedName, n.startLine, n.endLine]))
      .toEqual([['View::render', 2, 6], ['View::later', 7, 7]]);
    expect.soft(result.unresolvedReferences.filter((r) => r.referenceKind === 'calls').map((r) => ({
      name: r.referenceName, line: r.line, column: r.column, owner: owners.get(r.fromNodeId),
    }))).toEqual([
      call('before', 3),
      ...calls.map((name) => call(name, 4)),
      call('after', 5),
      call('finish', 7, 'View::later'),
    ]);
    expect(result.errors).toEqual([]);
  });

  it.each(nonVoidCases)('keeps the non-void boundary for $label', ({ source }) => {
    // A same-width ordinary name keeps every source location comparable,
    // including recovery when the nested element has no matching close.
    const ordinary = new CfmlExtractor('View.cfc', source.replace('K', 'x')).extract();
    const actual = new CfmlExtractor('View.cfc', source).extract();
    expect(withoutTimes(actual)).toEqual(withoutTimes(ordinary));
  });

  it('bounds extra opening-tag lookups by the dynamic region, even on a mostly static page', () => {
    // The ordinary walk already visits each child. Looking up the opening
    // tag again for every static element adds two more calls into wasm.
    const original = SyntaxNode.prototype.namedChild;
    let lookups = 0;
    const spy = vi.spyOn(SyntaxNode.prototype, 'namedChild').mockImplementation(function (this: SyntaxNode, index) {
      if (index === 0 && this.type === 'element') lookups++;
      return original.call(this, index);
    });
    try {
      for (const size of [8, 256]) {
        const html = '<div title="static"><span>é😀</span><em>more</em></div>'.repeat(size);
        const markup = `<cfoutput>${html}<#item()#><br></#item()#>${html}</cfoutput>`;
        lookups = 0;
        const result = new CfmlExtractor('View.cfc', component(markup, '\r\n')).extract();
        expect(result.errors).toEqual([]);
        expect(result.unresolvedReferences.filter((r) => r.referenceKind === 'calls').map((r) => r.referenceName))
          .toEqual(['before', 'item', 'after', 'finish']);
        expect(lookups).toBeLessThanOrEqual(4);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it.skipIf(!kernelBuilt)('matches every native document result to the wasm extractor without deferral', () => {
    vi.stubEnv('CODEGRAPH_KERNEL', undefined);
    vi.stubEnv('CODEGRAPH_KERNEL_LANGS', undefined);
    resetKernelForTests();
    try {
      for (const { source, label } of [...cases, ...nonVoidCases]) {
        const native = tryKernelExtract('View.cfc', source, 'cfml', 'cfml');
        expect(native, label).not.toBeNull();
        const wasm = new CfmlExtractor('View.cfc', source).extract();
        expect(withoutTimes(native!), label).toEqual(withoutTimes(wasm));
      }
    } finally {
      vi.unstubAllEnvs();
      resetKernelForTests();
    }
  });
});
