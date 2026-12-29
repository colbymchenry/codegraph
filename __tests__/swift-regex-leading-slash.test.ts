/** In `#// a/#` the second slash belongs to the pattern. A real line comment
 * can follow the closing `/#`, as can another declaration on the same line. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'fs';
import { join } from 'path';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { getKernel, resetKernelForTests, tryKernelExtract } from '../src/extraction/kernel';
import type { ExtractionResult } from '../src/types';

const kernelBuilt = existsSync(
  process.env.CODEGRAPH_KERNEL_PATH ||
    join(__dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'),
);
type DebugKernel = { debugTree(language: string, source: string, encoding: string): string };

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['swift']);
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetKernelForTests();
});

function declarations(result: ExtractionResult): string[] {
  return result.nodes.filter((n) => n.kind !== 'file').map((n) => `${n.kind} ${n.name} ${n.startLine}-${n.endLine}`);
}

// A pair of backslashes matches a backslash. An unpaired one escapes
// the next slash, so the apparent closing delimiter is still pattern text.
const escaped: string[] = [];
for (const count of [1, 2, 3, 4, 5, 6]) {
  const first = '#//x' + '\\'.repeat(count) + '/#';
  if (count % 2) escaped.push(first + '; let ghost = 18/#', first + '//#');
  else escaped.push(first);
}

// A shorter delimiter inside a multi-hash regex is pattern text, even
// when it looks like the end of a single-hash regex followed by code.
const manyHashes = '#'.repeat(257);
const multiHash = [
  '##//x/#; let ghost = 0/##',
  '###//x/##; let ghost = 6/###',
  '##//x\\/##; let ghost = 2/##',
  '##//x\\\\/##',
  '##/a/#; let ghost = 3/##',
  `${manyHashes}//x/${manyHashes.slice(1)}; let ghost = 1/${manyHashes}`,
];

describe.each(['LF', 'CRLF'])('Swift extended regex with a slash in the pattern (%s)', (ending) => {
  for (const literal of ['#// a/#', '#// a /#', '#/ /a/#', '#/a/b/#', '#///#', '#///a//b//#', ...escaped, ...multiHash]) {
    const checkEscape = escaped.includes(literal);
    const comment = checkEscape ? ' // trailing /#' : literal.startsWith('#///') ? ' // comment /#' : ' // comment';
    const next = checkEscape ? '; let next = 12 / 4' : '; let next = 1';
    const method = checkEscape ? '  func after(_ n: Int) -> Int { n / 2 }' : '  func after() {}';
    for (const suffix of ['', next, comment]) {
      const line = `  let r = ${literal}${suffix}`;
      const source = ['struct Entry {', line, method, '}', ''].join(ending === 'LF' ? '\n' : '\r\n');
      const expected = ['struct Entry 1-4', 'field r 2-2'];
      if (suffix.startsWith(';')) expected.push('field next 2-2');
      expected.push('method after 3-3');

      it(`wasm reads ${line.trim()}`, () => {
        vi.stubEnv('CODEGRAPH_KERNEL', '0');
        expect.soft(declarations(extractFromSource('Entry.swift', source, 'swift'))).toEqual(expected);
        const tree = getParser('swift')!.parse(source)!;
        try {
          const root = tree.rootNode;
          expect.soft(root.hasError).toBe(false);
          expect(root.descendantsOfType('regex_literal').map((node) => node.text)).toEqual([literal]);
          expect(root.descendantsOfType('comment').map((node) => node.text.trimEnd())).toEqual(
            suffix === comment ? [comment.trim()] : [],
          );
        } finally {
          tree.delete();
        }
      });

      it.runIf(kernelBuilt)(`native reads ${line.trim()}`, () => {
        vi.stubEnv('CODEGRAPH_KERNEL', undefined);
        vi.stubEnv('CODEGRAPH_KERNEL_LANGS', 'swift');
        const result = tryKernelExtract('Entry.swift', source, 'swift');
        expect(result).not.toBeNull();
        expect.soft(declarations(result!)).toEqual(expected);
        const kernel = getKernel() as unknown as DebugKernel;
        const lang = getParser('swift')!.language;
        const start = line.indexOf(literal);
        // Native debugTree prints a clean/error marker, then depth, field, kind, range and flags.
        for (const encoding of ['utf8', 'utf16']) {
          const [status, ...nodes] = kernel.debugTree('swift', source, encoding).trim().split('\n');
          expect.soft(status, encoding).toBe('C');
          const ranges = nodes.map((node) => node.split(' '))
            .filter(([, , id]) => lang.nodeTypeForId(Number(id)) === 'regex_literal')
            .map(([, , , range]) => range);
          expect(ranges, encoding).toEqual([`1:${start}-1:${start + literal.length}`]);
        }
      });
    }
  }
});
