import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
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

const cases = ['\n', '\r\n'].flatMap((eol) => [
  {
    label: 'single literal expression',
    source: component('<#literal()#><cfoutput>#live()#</cfoutput></#literal()#>', eol),
    calls: ['live'],
  },
  {
    label: 'adjacent literal expressions',
    source: component('<cfoutput>#live()#</cfoutput><#literal()##text()#><br></#literal()##text()#>', eol),
    calls: ['live'],
  },
  {
    label: 'self-closing literal name',
    source: component('<#literal()#/><cfoutput>#live()#</cfoutput>', eol),
    calls: ['live'],
  },
  {
    label: 'prefixed literal name',
    source: component('<x-#literal()#><br></x-#literal()#><cfoutput>#live()#</cfoutput>', eol),
    calls: ['live'],
  },
  {
    label: 'literal names around live calls and a comment',
    source: component('<#literal()# title="#inactive()#"><!--- </#skip()#> ---><cfoutput>é😀 <img alt="#attr()#">#live()#</cfoutput></#literal()#>', eol),
    calls: ['attr', 'live'],
  },
  {
    label: 'active paired and self-closing names',
    source: component('<cfoutput><#first()##second()# title="#attr()#"><#live()#/></#first()##last()#></cfoutput>', eol),
    calls: ['first', 'second', 'attr', 'live', 'last'],
  },
].map((test) => ({ ...test, label: (eol === '\n' ? 'LF ' : 'CRLF ') + test.label })));

const kernelBuilt = existsSync(join(__dirname, '..', 'codegraph-kernel', 'prebuilds',
  `${process.platform}-${process.arch}`, 'codegraph-kernel.node'));

function withoutTimes({ durationMs: _duration, nodes, ...rest }: ExtractionResult) {
  return { ...rest, nodes: nodes.map(({ updatedAt: _updated, ...node }) => node) };
}

describe('Inactive literal tag names in CFML components', () => {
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

  it.skipIf(!kernelBuilt)('matches every native document result to the wasm extractor without deferral', () => {
    vi.stubEnv('CODEGRAPH_KERNEL', undefined);
    vi.stubEnv('CODEGRAPH_KERNEL_LANGS', undefined);
    resetKernelForTests();
    try {
      for (const { source, label } of cases) {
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
