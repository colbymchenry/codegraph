import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { maskCfmlQueryCommentHashes, type CfmlOpaqueQuery } from '../src/extraction/cfml-interpolation';
import { getKernel } from '../src/extraction/kernel';
import { extractFromSource } from '../src/extraction/tree-sitter';

const FILE = 'Report.cfc';
const ATOM = "#box(queryExecute('select #x(/* 😄 # */ deep())#, #y()#', [bind()]), z())#";
const kernel = process.env.CODEGRAPH_KERNEL === '0' ? null : getKernel();

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cfml', 'cfscript', 'cfquery']);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function component(statement: string) {
  return [
    'component {',
    '  function work() {',
    statement,
    '  }',
    '}',
  ].join('\r\n');
}

function outerReductions(source: string) {
  const parser = getParser('cfscript')!;
  const logger = parser.getLogger();
  const parse = parser.parse.bind(parser);
  let count = 0;
  const spy = vi.spyOn(parser, 'parse').mockImplementation((...args) => {
    const input = args[0];
    const prefix = typeof input === 'string' ? input : input(0, { row: 0, column: 0 });
    // Count every outer parse, including a retry. Synthetic expression
    // batches start with a parenthesis and get their own parses.
    if (!prefix?.startsWith('component {')) return parse(...args);
    parser.setLogger((message, isLex) => {
      if (!isLex && message.startsWith('reduce ')) count++;
    });
    try {
      return parse(...args);
    } finally {
      parser.setLogger(logger);
    }
  });
  try {
    const result = extractFromSource(FILE, source, 'cfml');
    expect(result.errors).toEqual([]);
    expect(count).toBeGreaterThan(0);
    return { count, references: result.unresolvedReferences.length };
  } finally {
    spy.mockRestore();
  }
}

it.each([
  ['by itself', '', 0],
  ['before a malformed sibling', " queryExecute/**/('SELECT #oops(/* # */'); keep();", 1],
] as const)('does bounded outer grammar work for nested SQL %s', (_label, suffix, extraReferences) => {
  vi.stubEnv('CODEGRAPH_KERNEL', '0');
  const rows = 32;
  const padding = ' '.repeat(130);
  const query = (atom: string) =>
    component(`    queryExecute("select ${(atom.padEnd(ATOM.length) + padding).repeat(rows)}");${suffix}`);
  const control = outerReductions(query('#simple()#'));
  const nested = outerReductions(query(ATOM));

  expect(control.references).toBe(rows + extraReferences);
  expect(nested.references).toBe(rows * 6 + extraReferences);
  // A query_text token covers the whole literal. Keep its outer parse near
  // the work of a same-size SQL literal with simple interpolations.
  expect(nested.count).toBeLessThanOrEqual(3 * control.count);
});

function position(source: string, name: string, spelling?: string) {
  const offset = spelling === undefined ? source.search(new RegExp(`\\b${name}\\(`)) : source.indexOf(spelling);
  expect(offset).toBeGreaterThanOrEqual(0);
  const lines = source.slice(0, offset).split('\n');
  return { name, owner: 'Report::work', line: lines.length, column: lines.at(-1)!.length };
}

function sql(interpolations: string) {
  return component(
    `    beforeIt("🚃é"); queryExecute("select SUM(total_price), DATE_TRUNC('week', created_at), ${interpolations}` +
    ` AS item from history where NULLIF(label, '') is not null and id = #paramVal()#"); afterIt();`,
  );
}

function opacityPlan(source: string) {
  const queries: CfmlOpaqueQuery[] = [];
  maskCfmlQueryCommentHashes(source, undefined, queries);
  return queries;
}

it('retains the valid sibling range when the original callee spacing recovers', () => {
  const interpolation = "#f('#x()#')#";
  const source = `queryExecute("${interpolation}"); queryExecute// \r\n\u2060('#oops()');`;
  const start = source.indexOf(interpolation);
  const end = start + interpolation.length;
  expect(opacityPlan(source)).toEqual([{ start, end, interpolations: [{ start, end }] }]);
});

it('discards the valid sibling range when legacy recovery is required', () => {
  const source = `queryExecute("#f('#x()#')#"); queryExecute('#oops()');`;
  expect(opacityPlan(source)).toEqual([]);
});

const precedenceCases = [
  {
    kind: 'a mixed-case qualified constructor',
    interpolation: `#fmt('#itemId()#', NeW thing.Child(prepare()))#`,
    references: ['fmt', 'itemId', ['Child', 'NeW thing.Child'], 'prepare'],
  },
  {
    kind: 'a constructor with a comment before its name',
    interpolation: `#fmt('#itemId()#', new /* constructor */ Foo())#`,
    references: ['fmt', 'itemId', ['Foo', 'new /* constructor */ Foo']],
  },
  {
    kind: 'a constructor inside a nested quoted interpolation',
    interpolation: `#fmt('#itemId(new Thing())#')#`,
    references: ['fmt', 'itemId', ['Thing', 'new Thing']],
  },
  {
    kind: 'an inline function with a body',
    interpolation: `#fmt('#itemId()#', function(a){ return callNow(a); })#`,
    references: ['fmt', 'itemId', 'callNow'],
  },
  {
    kind: 'a block-bodied arrow',
    interpolation: `#fmt('#itemId()#', (arg)=>{return changed(arg);})#`,
    references: ['fmt', 'itemId', 'changed'],
  },
  {
    kind: 'a throw inside a function body',
    interpolation: `#fmt('#itemId()#', function(){throw "boom";})#`,
    references: ['fmt', 'itemId'],
  },
  {
    kind: 'a constructor in a sibling interpolation',
    interpolation: `#fmt('#itemId()#')#, #ordinary(new Thing())#`,
    references: ['fmt', 'itemId', 'ordinary', ['Thing', 'new Thing']],
  },
] as const;

it('leaves every interpolation in a precedence-sensitive SQL literal visible to the outer parser', () => {
  for (const { interpolation } of precedenceCases) {
    expect(opacityPlan(sql(interpolation)), interpolation).toEqual([]);
  }
  expect(opacityPlan(sql(`#fmt('#itemId()#', function(){ property name='ready'; })#`))).toEqual([]);
  expect(opacityPlan(sql(`#fmt('#itemId()#', newton())#`))).toHaveLength(1);
});

for (const reader of ['wasm', 'native'] as const) {
  describe.skipIf(reader === 'native' && !kernel?.contractInfo().documents.includes('cfml'))(reader, () => {
    function references(source: string) {
      vi.stubEnv('CODEGRAPH_KERNEL', reader === 'native' ? '1' : '0');
      vi.stubEnv('CODEGRAPH_KERNEL_LANGS', undefined);
      const native = reader === 'native' ? vi.spyOn(kernel!, 'extractDocument') : undefined;
      try {
        const result = extractFromSource(FILE, source, 'cfml');
        if (native) {
          expect(native).toHaveBeenCalledTimes(1);
          expect(native.mock.results[0]?.type).toBe('return');
        }
        expect(result.errors).toEqual([]);
        const owners = new Map(result.nodes.map(node => [node.id, node.qualifiedName]));
        return result.unresolvedReferences.map(ref => ({
          name: ref.referenceName,
          kind: ref.referenceKind,
          owner: owners.get(ref.fromNodeId),
          line: ref.line,
          column: ref.column,
        }));
      } finally {
        native?.mockRestore();
      }
    }

    function calls(source: string) {
      return references(source).filter(ref => ref.kind === 'calls').map(({ kind: _kind, ...call }) => call);
    }

    it.each(precedenceCases)('preserves parent graph order for $kind', ({ interpolation, references: inner }) => {
      const source = sql(interpolation);
      expect(references(source)).toEqual(
        ['beforeIt', 'queryExecute', ...inner, 'paramVal', 'afterIt'].map(ref =>
          typeof ref === 'string'
            ? { ...position(source, ref), kind: 'calls' }
            : { ...position(source, ref[0], ref[1]), kind: 'instantiates' },
        ),
      );
    });

    it('reads nested SQL without reporting the SQL functions or the outer query as calls', () => {
      const source = sql(`#fmt('#itemId()#', newton())#`);
      expect(calls(source)).toEqual(
        ['beforeIt', 'afterIt', 'fmt', 'itemId', 'newton', 'paramVal'].map(name => position(source, name)),
      );
    });

    it('keeps the query calls at their original UTF-16 positions across CRLF', () => {
      const multiline = ATOM.replace('deep()', '\r\n      deep()');
      const source = component(`    queryExecute("select É😀 ${multiline}, sqlOnly(), #tail()#"); afterIt();`);
      expect(calls(source)).toEqual(
        ['afterIt', 'box', 'bind', 'z', 'x', 'deep', 'y', 'tail'].map(name => position(source, name)),
      );
    });

    it('keeps ordinary string calls and recovers a damaged query without reading SQL as code', () => {
      const source = component([
        '    writeOutput("value #ordinary()#");',
        '    db.queryExecute("value #memberArg()#");',
        `    queryExecute("select #bad(# FROM sqlOnly() LIMIT #wrap(queryExecute('select #safe()#'))# OFFSET #)#, #tail()#");`,
        '    afterIt();',
      ].join('\r\n'));
      const references = calls(source);
      expect(references).toContainEqual(position(source, 'ordinary'));
      expect(references).toContainEqual(position(source, 'memberArg'));
      expect(references.slice(-4)).toEqual(
        ['afterIt', 'wrap', 'safe', 'tail'].map(name => position(source, name)),
      );
      expect(references.map(ref => ref.name)).not.toContain('sqlOnly');
    });
  });
}
