import { beforeAll, expect, it, vi } from 'vitest';
import { Node as SyntaxNode } from 'web-tree-sitter';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['ruby']);
});

it('does not search from the tree root at every nested Ruby singleton receiver', () => {
  // Each parent or sibling lookup in web-tree-sitter walks down from the root.
  const parents = vi.spyOn(SyntaxNode.prototype, 'parent', 'get');
  const siblings = vi.spyOn(SyntaxNode.prototype, 'previousNamedSibling', 'get');
  try {
    function lookups(depth: number) {
      parents.mockClear();
      siblings.mockClear();
      const source = 'def entry\nprivate :before\n# The outer method\n' + 'def (choose {\n'.repeat(depth)
        + 'def self.seed; pin; end\n'
        + Array.from({ length: depth }, (_, i) => `self }).m${i}; step(); end\n`).join('')
        + 'after\nend\n';
      const result = new TreeSitterExtractor('nested.rb', source, 'ruby').extract();
      const count = parents.mock.calls.length + siblings.mock.calls.length;

      expect(result.errors).toEqual([]);
      const functions = result.nodes.filter(n => n.kind === 'function');
      expect(functions.at(-1)).toMatchObject({
        name: `m${depth - 1}`, visibility: 'private', docstring: 'The outer method',
      });
      expect(functions.find(n => n.name === 'seed')).toMatchObject({ visibility: 'public', docstring: undefined });
      const names = new Map(functions.map(n => [n.id, n.qualifiedName]));
      const calls = result.unresolvedReferences.filter(r => r.referenceKind === 'calls')
        .map(r => [names.get(r.fromNodeId), r.referenceName]);
      expect(calls).toEqual([
        ['entry', 'private'],
        ...Array.from({ length: depth }, () => ['entry', 'choose']),
        ['entry::seed', 'pin'],
        ...Array.from({ length: depth }, (_, i) => [`entry::m${i}`, 'step']),
        ['entry', 'after'],
      ]);
      return count;
    }

    const shallow = lookups(4);
    expect(lookups(48)).toBeLessThanOrEqual(shallow);
  } finally {
    parents.mockRestore();
    siblings.mockRestore();
  }
});
