import { beforeAll, describe, expect, it } from 'vitest';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { decodeExtractBuffers } from '../src/extraction/kernel/decode';
import { getKernel } from '../src/extraction/kernel/loader';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';

const file = 'append_default.rb';
const kernel = process.env.CODEGRAPH_KERNEL === '0' ? null : getKernel();

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['ruby']);
});

const bare = ['ping', 'pong', 'ring', 'omega'];
const sample = [...bare, 'ping()', 'ping 42', 'self.ping', 'obj.ping', 'ping { 42 }'];
const siblings = [
  'pipe do |ping|; def self.child(v=<<~A); end; val=<<~B; end',
  '#{begin', ...sample, 'end}', 'A',
  '#{begin', ...sample, 'end}', 'B',
];

describe.each(['wasm', 'kernel'] as const)('Ruby quoted append with a heredoc default (%s)', backend => {
  function calls(lines: string[], eol: string) {
    const code = [...lines, ''].join(eol);
    const result = backend === 'kernel'
      ? decodeExtractBuffers(kernel!.extractFile(file, code, 'ruby'), file, 'ruby')
      : new TreeSitterExtractor(file, code, 'ruby').extract();
    expect(result.errors).toEqual([]);
    const owners = new Map(result.nodes.map(n => [n.id, n.qualifiedName]));
    return result.unresolvedReferences.filter(r => r.referenceKind === 'calls')
      .map(r => [owners.get(r.fromNodeId), r.referenceName, r.line, r.column]);
  }

  // Moving the space forces a shift without changing later offsets.
  function explicitShift(lines: string[], eol: string) {
    return calls(lines.map(line => line.replace('bag <<', 'bag<< ')), eol);
  }

  describe.each(['\n', '\r\n'])('with %j endings', eol => {
    it.skipIf(backend === 'kernel' && !kernel)('keeps the default and the block in distinct scopes', () => {
      const lines = ['def main(bag)', ...bare, 'bag <<"TAG"', 'post_repair()', ...siblings,
        'TAG', ...sample, ...bare, 'end'];
      const found = calls(lines, eol);
      expect.soft(found).not.toContainEqual(['main', 'ping', 22, 0]);
      expect.soft(found).toContainEqual(['main::child', 'ping', 10, 0]);
      expect.soft(found).toContainEqual(['main', 'post_repair', 7, 0]);
      expect.soft(found).toContainEqual(['main', 'pipe', 8, 0]);
      expect.soft(found).toContainEqual(['main', 'ping', 26, 0]);
      expect.soft(found).toContainEqual(['main', 'ping', 34, 0]);
      expect(found).toEqual(explicitShift(lines, eol));
    });

    it.skipIf(backend === 'kernel' && !kernel).each([
      { name: 'method', prefix: ['def main(bag)', ...bare, 'bag <<"TAG"', 'post_repair()', 'TAG'], suffix: [] },
      { name: 'block', prefix: ['def main', ...bare, 'pipe do |bag, ring|', "bag <<'TEXT'", 'post_repair()', 'TEXT'],
        suffix: [...sample, 'end'] },
    ])('recovers calls before the default for a $name parameter', ({ prefix, suffix }) => {
      const lines = [...prefix, ...siblings, ...suffix, ...bare, 'end'];
      const found = calls(lines, eol);
      expect.soft(found).toContainEqual(['main', 'post_repair', prefix.length - 1, 0]);
      expect(found).toEqual(explicitShift(lines, eol));
    });

    it.skipIf(backend === 'kernel' && !kernel)('keeps a literal default opaque after repair', () => {
      const lines = [
        'def main(bag)', '  bag <<"TAG"', '  restore()', 'TAG',
        "  def self.child(v = <<~'A'); end", '    #{hidden()}', '  A',
        '  finish()', 'end',
      ];
      expect(calls(lines, eol)).toEqual([['main', 'restore', 3, 2], ['main', 'finish', 8, 2]]);
    });

    it.skipIf(backend === 'kernel' && !kernel)('keeps a genuine command heredoc opaque', () => {
      const lines = ['def main', 'bag <<"TAG"', 'hidden()', 'TAG', ...siblings, '  finish()', 'end'];
      const found = calls(lines, eol);
      expect(found).toContainEqual(['main', 'bag', 2, 0]);
      expect(found).not.toContainEqual(['main', 'hidden', 3, 0]);
      expect(found).toContainEqual(['main', 'finish', 30, 2]);
    });
  });
});
