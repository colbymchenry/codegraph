import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { getKernel, tryKernelExtract } from '../src/extraction/kernel';
import { extractFromSource } from '../src/extraction/tree-sitter';

const file = 'Survey.cfc';
const nativeAvailable = process.env.CODEGRAPH_KERNEL !== '0' &&
  (!!getKernel() || process.env.CODEGRAPH_KERNEL_EXPECT === '1');

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cfml']);
});

afterEach(() => vi.unstubAllEnvs());

describe.each(['wasm', 'native'])('CFML methods after an unfinished query interpolation (%s)', reader => {
  const native = reader === 'native';
  const check = it.skipIf(native && !nativeAvailable);

  check.each([' & appendIt()', ' & appendIt() & cleanIt()'])('keeps sibling methods after %s', tail => {
    vi.stubEnv('CODEGRAPH_KERNEL', native ? '1' : '0');
    vi.stubEnv('CODEGRAPH_KERNEL_LANGS', undefined);
    const lines = [
      'component {',
      ' function preview(){ initIt("🌅"); queryExecute // go',
      ` ("#badIt(/* # */ indexIt()) + "${tail}, [debitIt()]); inspectIt(); } function other(){ ` +
        'queryExecute("select #scrubIt(/* # */ unitIt())#, ##decoyIt()##", [payIt()]); confirmIt(); }',
      ' function carry(){ finishIt(); }',
      '}',
    ];
    const source = lines.join('\r\n');
    const result = native
      ? tryKernelExtract(file, source, 'cfml', 'cfml')
      : extractFromSource(file, source, 'cfml');
    if (!result) throw new Error('CFML native document extraction deferred');
    const owners = new Map(result.nodes.map(node => [node.id, node.qualifiedName]));
    expect.soft([...owners.values()]).toEqual([
      file, `${file}::Survey`, 'Survey::preview', 'Survey::other', 'Survey::carry',
    ]);
    expect.soft(result.errors).toEqual([]);
    const references = result.unresolvedReferences.map(ref => ({
      name: ref.referenceName, kind: ref.referenceKind, owner: owners.get(ref.fromNodeId),
      line: ref.line, column: ref.column,
    })).sort((a, b) => a.line - b.line || a.column - b.column);
    const at = (line: number, method: string, ...names: string[]) => names.map(name => ({
      name, kind: 'calls', owner: `Survey::${method}`, line, column: lines[line - 1]!.indexOf(name),
    }));
    expect(references).toEqual([
      ...at(2, 'preview', 'initIt', 'queryExecute'),
      ...at(3, 'preview', 'badIt', 'indexIt', 'appendIt', ...(tail.includes('cleanIt') ? ['cleanIt'] : []),
        'debitIt', 'inspectIt'),
      ...at(3, 'other', 'scrubIt', 'unitIt', 'payIt', 'confirmIt'),
      ...at(4, 'carry', 'finishIt'),
    ]);
  });
});
