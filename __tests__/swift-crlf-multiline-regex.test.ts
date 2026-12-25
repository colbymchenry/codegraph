/**
 * An extended regex literal over several lines opens with `#/` at the end of a
 * line. With CRLF line endings the slash stands before a `\r`, which the
 * grammar's rule did not take (it took `\n`): the literal broke there, and the
 * type around it and the members below it were lost
 * (docs/grammars/tree-sitter-swift.md, "What the patch fixes").
 *
 * Each text is read with LF and with CRLF, made here in memory (a checkout can
 * normalize the line endings of a file on disk), as shipped and with the native
 * kernel off, and must give the same symbols, edges and references.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { resetKernelForTests } from '../src/extraction/kernel';

const KERNEL_BUILT = fs.existsSync(
  path.join(__dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'),
);
const text = (...lines: string[]): string => [...lines, ''].join('\n');
const toCrlf = (source: string): string => source.replace(/\n/g, '\r\n');

/** Each text, and the names it declares. */
const TEXTS: Record<string, { source: string; names: string[] }> = {
  'a field, then a method and another type': {
    source: text(
      'struct Entry {',
      '  let pattern = #/',
      '    (?<name> \\w+ )  # the name',
      '    \\s* \\d{2}',
      '  /#',
      '  func parse() { run(pattern) }',
      '}',
      'struct After { func go() {} }',
    ),
    names: ['Entry', 'pattern', 'parse', 'After', 'go'],
  },
  'a local, with a slash inside': {
    source: text('func match(_ s: String) {', '  let r = #/', '    a / b', '    c', '    /#', '  use(r)', '}', 'func after() { match("") }'),
    names: ['match', 'after'],
  },
  'an argument': {
    source: text('func find() {', '  text.firstMatch(of: #/', '    x+', '  /#)', '  done()', '}', 'func done() {}'),
    names: ['find', 'done'],
  },
  'regex literals on one line, and a division at the end of a line': {
    source: text('struct One {', '  let a = /\\w+/', '  let b = #/a/b/#', '  func half(_ n: Int) -> Int { return n /', '    2 }', '}'),
    names: ['One', 'a', 'b', 'half'],
  },
};

function read(source: string): string[] {
  const result = extractFromSource('src/Text.swift', source, 'swift');
  const symbols = new Map(result.nodes.map((n) => [n.id, `${n.kind} ${n.qualifiedName} ${n.startLine}-${n.endLine}`]));
  const at = (id: string): string => symbols.get(id) ?? id;
  return [
    ...symbols.values(),
    ...result.edges.map((e) => `${e.kind}: ${at(e.source)} -> ${at(e.target)} at ${e.line}`),
    ...result.unresolvedReferences.map((r) => `${r.referenceKind}: ${at(r.fromNodeId)} -> ${r.referenceName} at ${r.line}:${r.column}`),
  ].map((l) => l.replace(/\r\n/g, '\n')).sort();
}

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['swift']);
});

describe.each([
  [KERNEL_BUILT ? 'as shipped' : 'as shipped, but no native kernel is built here', undefined],
  ['with the native kernel off', '0'],
])('Swift regex literals over several lines, %s', (_label, kernel) => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.CODEGRAPH_KERNEL;
    if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernel;
    resetKernelForTests();
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = saved;
    resetKernelForTests();
  });

  it.each(Object.keys(TEXTS))('%s: CRLF reads as LF does', (name) => {
    const { source, names } = TEXTS[name]!;
    const declared = extractFromSource('src/Text.swift', toCrlf(source), 'swift').nodes.map((n) => n.name);
    expect(declared).toEqual(expect.arrayContaining(names));
    expect(read(toCrlf(source))).toEqual(read(source));
  });
});

it.each(Object.keys(TEXTS))('the parser gives a tree with no error, LF and CRLF: %s', (name) => {
  const parser = getParser('swift')!;
  for (const [ending, written] of [['LF', TEXTS[name]!.source], ['CRLF', toCrlf(TEXTS[name]!.source)]] as const) {
    const tree = parser.parse(written)!;
    expect(tree.rootNode.hasError, ending).toBe(false);
    tree.delete();
  }
});
