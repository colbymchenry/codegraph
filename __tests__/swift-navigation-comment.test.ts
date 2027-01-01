import { beforeAll, describe, expect, it } from 'vitest';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { kernelRoutes, tryKernelExtract } from '../src/extraction/kernel';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['swift']);
});

const readers = kernelRoutes('swift') ? ['wasm', 'kernel'] : ['wasm'];

describe.each(readers)('Swift navigation with comments (%s)', (reader) => {
  describe.each([['LF', '\n'], ['CRLF', '\r\n']])('%s', (_, eol) => {
    function calls(...lines: string[]) {
      const source = ['func run() {', ...lines, '}', ''].join(eol);
      const result = reader === 'kernel'
        ? tryKernelExtract('Demo.swift', source, 'swift')
        : new TreeSitterExtractor('Demo.swift', source, 'swift').extract();
      expect(result, source).not.toBeNull();
      const run = result!.nodes.find((node) => node.qualifiedName === 'run')!;
      return result!.unresolvedReferences
        .filter((ref) => ref.referenceKind === 'calls' && ref.fromNodeId === run.id)
        .map((ref) => [ref.referenceName, ref.line, ref.column]);
    }

    it('keeps both calls at the start of a chain split before the dot', () => {
      expect(calls('  fetch()', '    /*b*/ .next()')).toEqual([['next', 2, 2], ['fetch', 2, 2]]);
    });

    it('keeps the receiver, identifier and argument through nested comments', () => {
      const head = '  value /* a /* ghost() */ 🎵 */ /*b*/ . /*c*/ 進む(';
      expect(calls(head + 'seed())')).toEqual([['value.進む', 2, 2], ['seed', 2, head.length]]);
    });

    it('reads past line comments on both sides of the dot', () => {
      expect(calls('  value // ghost()', '    . // other()', '      next()')).toEqual([['value.next', 2, 2]]);
    });

    it('keeps the dot of an implicit member', () => {
      expect(calls('  return .make()')).toEqual([['.make', 2, 9]]);
      expect.soft(calls('  return . /* x */ make()')).toEqual([['.make', 2, 9]]);
      expect(calls('  return . // ghost()', '    make()')).toEqual([['.make', 2, 9]]);
    });

    it('keeps a nested type as the owner', () => {
      expect(calls('  Kind /* outer */ .Inner /* inner */ .start()')).toEqual([['Kind.Inner.start', 2, 2]]);
    });

    it('keeps a factory call as the owner', () => {
      expect(calls('  Kind /* note */ . /* head */ make().next()')).toEqual([
        ['Kind.make().next', 2, 2], ['Kind.make', 2, 2],
      ]);
    });

    it('does not call a comment when the method name is missing', () => {
      expect(calls('  value /* missing */ . /* ghost() */ ()', '  tail()')).toEqual([['tail', 3, 2]]);
    });

    it('keeps existing identifiers and ignores comments inside literals', () => {
      expect(calls('  value.next()', '  value . /* post */ next()', '  value.next /* trailing */ ()',
        '  value.`default`()', '  "/*x*/" /* c */ .uppercased()')).toEqual([
        ['value.next', 2, 2], ['value.next', 3, 2], ['value.next', 4, 2], ['value.`default`', 5, 2],
      ]);
    });
  });
});
