import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { resetKernelForTests, tryKernelExtract } from '../src/extraction/kernel';
import type { ExtractionResult, Language } from '../src/types';

const kernelPath = path.join(__dirname, '..', 'codegraph-kernel', 'prebuilds',
  process.platform + '-' + process.arch, 'codegraph-kernel.node');
const kernelAvailable = fs.existsSync(kernelPath) || process.env.CODEGRAPH_KERNEL_EXPECT === '1';
const envKeys = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['typescript', 'tsx', 'javascript', 'jsx']);
});
beforeEach(() => {
  savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  resetKernelForTests();
});
afterEach(() => {
  for (const key of envKeys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  resetKernelForTests();
});

describe('multiline JS/TS method call locations', () => {
  for (const [language, extension] of [
    ['typescript', 'ts'], ['tsx', 'tsx'], ['javascript', 'js'], ['jsx', 'jsx'],
  ] as [Language, string][]) {
    for (const backend of ['wasm', 'kernel'] as const) {
      it.runIf(backend === 'wasm' || kernelAvailable)(language + ' ' + backend, () => {
        const typed = language === 'typescript' || language === 'tsx';
        const source = [
          'export function run(b' + (typed ? ': Builder' : '') + ') {',
          '  b',
          '    .finish();',
          '  b.step()',
          '    .finish();',
          '  b?.',
          '    finish();',
          '  b.finish();',
          '  unknown',
          '    .missing();',
          '  (b',
          '    .finish)();',
          '}',
        ].join('\n');
        let result: ExtractionResult | null;
        if (backend === 'wasm') {
          process.env.CODEGRAPH_KERNEL = '0';
          result = extractFromSource('source.' + extension, source, language);
        } else {
          delete process.env.CODEGRAPH_KERNEL;
          process.env.CODEGRAPH_KERNEL_LANGS = 'all';
          result = tryKernelExtract('source.' + extension, source, language);
        }
        expect(result).not.toBeNull();
        const calls = result!.unresolvedReferences
          .filter(ref => ref.referenceKind === 'calls')
          .map(ref => [ref.referenceName, ref.line, ref.column]);
        expect(calls).toContainEqual(['b.finish', 3, 5]);
        expect(calls).toContainEqual(['b.step', 4, 2]);
        expect(calls).toContainEqual(['b.step().finish', 5, 5]);
        expect(calls).toContainEqual(['b.finish', 7, 4]);
        expect(calls).toContainEqual(['b.finish', 8, 2]);
        expect(calls).toContainEqual(['unknown.missing', 10, 5]);
        expect(calls).toContainEqual(['b.finish', 12, 5]);
      });
    }
  }
});


describe('resolved call edge location', () => {
  for (const backend of ['wasm', 'kernel'] as const) {
    it.runIf(backend === 'wasm' || kernelAvailable)(backend, async () => {
      if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
      else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'all'; }
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-multiline-call-'));
      let graph: CodeGraph | undefined;
      try {
        fs.writeFileSync(path.join(root, 'source.ts'), [
          'export class Builder { finish() { return 1; } }',
          'export function build(b: Builder) {',
          '  return b',
          '    .finish();',
          '}',
        ].join(String.fromCharCode(10)));
        graph = await CodeGraph.init(root, { index: true });
        const build = graph.getNodesByName('build')[0]!;
        const call = graph.getOutgoingEdges(build.id).find(edge =>
          edge.kind === 'calls' && graph!.getNode(edge.target)?.name === 'finish');
        expect(call).toMatchObject({ line: 4, column: 5 });
      } finally {
        graph?.close();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
