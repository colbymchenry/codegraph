import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { maskCfmlQueryCommentHashes } from '../src/extraction/cfml-interpolation';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { getKernel, tryKernelExtract } from '../src/extraction/kernel';
import { extractFromSource } from '../src/extraction/tree-sitter';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cfml']);
});

const nativeAvailable = process.env.CODEGRAPH_KERNEL !== '0' &&
  (!!getKernel() || process.env.CODEGRAPH_KERNEL_EXPECT === '1');

describe.each(['fallback', 'native'])('CFScript queryExecute name boundary (%s)', route => {
  const native = route === 'native';
  const check = it.skipIf(native && !nativeAvailable);
  beforeEach(() => {
    vi.stubEnv('CODEGRAPH_KERNEL', native ? undefined : '0');
    vi.stubEnv('CODEGRAPH_KERNEL_LANGS', undefined);
  });
  afterEach(() => vi.unstubAllEnvs());

  function checkCalls(statement: string, names: string[]) {
    const line = `    note("é🦉"); ${statement} done();`;
    const source = ['component {', '  function run() {', line, '  }', '}'].join('\r\n');
    const result = native
      ? tryKernelExtract('Query.cfc', source, 'cfml', 'cfml')
      : extractFromSource('Query.cfc', source, 'cfml');
    if (!result) throw new Error('Native CFML extraction deferred');
    expect(result.errors).toEqual([]);
    const owners = new Map(result.nodes.map(node => [node.id, node.qualifiedName]));
    const refs = result.unresolvedReferences.map(ref => ({
      kind: ref.referenceKind, name: ref.referenceName, owner: owners.get(ref.fromNodeId),
      line: ref.line, column: ref.column,
    })).sort((a, b) => a.column - b.column);
    expect(refs).toEqual(['note', ...names, 'done'].map(name => ({
      kind: 'calls', name, owner: 'Query::run', line: 3, column: line.indexOf(name.split('.')[0]),
    })));
  }

  check.each([
    ['ordinary space', ' '],
    ['hair space', '\u200a'],
    ['zero-width space', '\u200b'],
    ['word joiner', '\u2060'],
    ['no-break space', '\u00a0'],
    ['byte order mark', '\ufeff'],
  ])('reads SQL after %s immediately before the bare name', (_label, space) => {
    const statement = `wrap(${space}queryExecute("select sqlOnly(), ##escaped()##, #value(/* # */ leaf())#", [bindIt()]));`;
    checkCalls(statement, ['wrap', 'value', 'leaf', 'bindIt']);
    expect(maskCfmlQueryCommentHashes(statement)).toBe(statement.replace('/* # */', '/*   */'));
  });

  check('reads a mixed-case query nested in a SQL interpolation', () => {
    const statement = `queryExecute("select #wrap(\u200bQuErYeXeCuTe('select #innerIt(/* # */ dataIt())#'))#, #tailIt()#");`;
    checkCalls(statement, ['wrap', 'innerIt', 'dataIt', 'tailIt']);
  });

  check.each(['$', 'é', '\u007f', '\u0085', '\u200c', '\u2061', '🦉'])(
    'keeps the identifier prefix %j', prefix => {
      const name = `${prefix}queryExecute`;
      const statement = `${name}("value #piece(/* # */ leaf())#");`;
      checkCalls(statement, [name, 'piece', 'leaf']);
      expect(maskCfmlQueryCommentHashes(statement)).toBe(statement);
    },
  );

  check('keeps member, static and dynamic calls across whitespace', () => {
    const statement = [
      'db.\u200bqueryExecute("value #memberIt(/* # */ leaf())#");',
      'Service::\u2060queryExecute("value #staticIt()#");',
      'wrap(\u200aQuErYeXeCuTe(makeSql()));',
    ].join(' ');
    checkCalls(statement, ['db.queryExecute', 'memberIt', 'leaf', 'Service.queryExecute', 'staticIt',
      'wrap', 'QuErYeXeCuTe', 'makeSql']);
    expect(maskCfmlQueryCommentHashes(statement)).toBe(statement);
  });
});
