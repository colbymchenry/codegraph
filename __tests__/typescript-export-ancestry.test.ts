import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Node as SyntaxNode } from 'web-tree-sitter';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { typescriptExtractor } from '../src/extraction/languages/typescript';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';
import type { ExtractionResult } from '../src/types';

type Language = 'typescript' | 'tsx';

function extract(source: string, language: Language): ExtractionResult {
  return new TreeSitterExtractor(language === 'tsx' ? 'sample.tsx' : 'sample.ts', source, language).extract();
}

function exportedFunctions(result: ExtractionResult): Array<[string, boolean | undefined]> {
  return result.nodes.filter((node) => node.kind === 'function').map((node) => [node.name, node.isExported]);
}

describe('TypeScript fallback export ancestry', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['typescript', 'tsx']);
  });

  it.each(['typescript', 'tsx'] as const)('shares parent lookups across nested defaults in %s', (language) => {
    const names = Array.from({ length: 160 }, (_, index) => `nested${index}`);
    const defaults = names.map((name) => `function ${name}(x=`).join('') +
      'leaf()' + names.map(() => '){body()}').join('');
    const tail = language === 'tsx' ? 'return <b>{tail()}</b>' : 'tail()';
    const source = `function top(x=${defaults}){${tail}} function after(){outside()}`;

    const readParent = Object.getOwnPropertyDescriptor(SyntaxNode.prototype, 'parent')!.get!;
    const isExported = typescriptExtractor.isExported!;
    let parentReads = 0;
    let checkingExport = false;
    const parent = vi.spyOn(SyntaxNode.prototype, 'parent', 'get').mockImplementation(function (this: SyntaxNode) {
      if (checkingExport) parentReads++;
      return readParent.call(this);
    });
    const exported = vi.spyOn(typescriptExtractor, 'isExported').mockImplementation((...args) => {
      checkingExport = true;
      try {
        return isExported(...args);
      } finally {
        checkingExport = false;
      }
    });

    let result: ExtractionResult;
    try {
      result = extract(source, language);
    } finally {
      exported.mockRestore();
      parent.mockRestore();
    }

    const functions = ['top', ...names, 'after'];
    expect(result.errors).toEqual([]);
    expect(exportedFunctions(result)).toEqual(functions.map((name) => [name, false]));
    const callers = new Map(result.nodes.map((node) => [node.id, node.name]));
    const calls = result.unresolvedReferences.filter((ref) => ref.referenceKind === 'calls');
    expect(calls.filter((ref) => ref.referenceName === 'body')).toHaveLength(names.length);
    for (const [referenceName, caller] of [['leaf', names.at(-1)], ['tail', 'top'], ['outside', 'after']]) {
      expect(calls.filter((ref) => ref.referenceName === referenceName).map((ref) => callers.get(ref.fromNodeId)))
        .toEqual([caller]);
    }

    // The same names in fresh parses must use the new tree's export context.
    expect(exportedFunctions(extract(`export ${source}`, language)))
      .toEqual(functions.map((name) => [name, name !== 'after']));
    expect(exportedFunctions(extract(source + ' const = ;', language)))
      .toEqual(functions.map((name) => [name, false]));

    expect(parentReads).toBeLessThanOrEqual(12 * functions.length);
  });
});
