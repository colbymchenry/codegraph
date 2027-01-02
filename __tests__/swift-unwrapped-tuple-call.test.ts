import { existsSync } from 'fs';
import { join } from 'path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { resetKernelForTests, tryKernelExtract } from '../src/extraction/kernel';

const kernelBuilt = existsSync(
  process.env.CODEGRAPH_KERNEL_PATH ||
    join(__dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'),
);
const readers = process.env.CODEGRAPH_KERNEL !== '0' && kernelBuilt ? ['native', 'wasm'] : ['wasm'];

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['swift']);
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetKernelForTests();
});

describe.each(readers)('Swift force-unwrapped calls in tuple initializers (%s)', (reader) => {
  function extract(...lines: string[]) {
    const source = [...lines, ''].join('\r\n');
    const tree = getParser('swift')!.parse(source)!;
    try {
      expect(tree.rootNode.hasError, tree.rootNode.toString()).toBe(false);
    } finally {
      tree.delete();
    }
    if (reader === 'wasm') vi.stubEnv('CODEGRAPH_KERNEL', '0');
    const result = reader === 'wasm'
      ? extractFromSource('main.swift', source, 'swift')
      : tryKernelExtract('main.swift', source, 'swift');
    expect(result).not.toBeNull();
    expect(result!.errors).toEqual([]);
    const names = new Map(result!.nodes.map((n) => [n.id, n.name]));
    const refs = (kind: 'calls' | 'function_ref') => result!.unresolvedReferences
      .filter((ref) => ref.referenceKind === kind)
      .map((ref) => [names.get(ref.fromNodeId), ref.referenceName, ref.line, ref.column]);
    return { calls: refs('calls'), callbacks: refs('function_ref') };
  }

  it('distinguishes an unwrapped function from an unwrapped receiver', () => {
    const line = 'let (first, last) = (left!(1), service!.right(2))';
    expect(extract(line).calls).toEqual([
      ['main.swift', 'left', 1, line.indexOf('left')],
      ['main.swift', 'right', 1, line.indexOf('service')],
    ]);
  });

  it('keeps each invocation at its own position beside an optional call', () => {
    const line = 'let (_, _, _) = (left!(1), left?(2), left!(3))';
    expect(extract(line).calls).toEqual(['left!(1)', 'left?(2)', 'left!(3)'].map((call) =>
      ['main.swift', 'left', 1, line.indexOf(call)]));
  });

  it('keeps raw identifiers, grouped targets and UTF-16 columns', () => {
    const line = '  /* 🦊 */ (`switch`!(seed()), (λ!)(2))';
    expect(extract('let (a, b) =', line).calls).toEqual([
      ['main.swift', '`switch`', 2, line.indexOf('`switch`')],
      ['main.swift', 'seed', 2, line.indexOf('seed')],
      ['main.swift', 'λ', 2, line.indexOf('(λ')],
    ]);
  });

  it('records a member and its nested calls once while preserving a method chain', () => {
    const line = 'let (a, b) = (box.run!(seed()).finish(), make()!(next()))';
    expect(extract(line).calls).toEqual([
      ['main.swift', 'finish', 1, line.indexOf('box')],
      ['main.swift', 'box.run', 1, line.indexOf('box')],
      ['main.swift', 'seed', 1, line.indexOf('seed')],
      ['main.swift', 'make', 1, line.indexOf('make')],
      ['main.swift', 'next', 1, line.indexOf('next')],
    ]);
  });

  it('keeps function arguments as references and uncalled values out of calls', () => {
    const line = 'let (a, b) = (use!(callback), (left!, service!.right(_:)))';
    const { calls, callbacks } = extract(line, 'func callback() {}');
    expect(calls).toEqual([['main.swift', 'use', 1, line.indexOf('use')]]);
    expect(callbacks).toEqual([['main.swift', 'callback', 1, line.indexOf('callback')]]);
  });

  it('keeps argument and index calls through anonymous targets', () => {
    const line = 'let (a, b) = (handlers.0!(seed()), table[index()]!(next()))';
    expect(extract(line).calls).toEqual(['seed', 'index', 'next'].map((name) =>
      ['main.swift', name, 1, line.indexOf(name)]));
  });

  it('keeps a subscript on an unwrapped collection distinct from a call', () => {
    const line = 'let (a, b) = (items![seed()], left!)';
    expect(extract(line).calls).toEqual([['main.swift', 'seed', 1, line.indexOf('seed')]]);
  });

  it('leaves method call names and owners unchanged', () => {
    const line = '  func read() { let (_, _) = (left!(1), second()) }';
    expect(extract('struct Client {', line, '}').calls).toEqual([
      ['read', 'left!', 2, line.indexOf('left')],
      ['read', 'second', 2, line.indexOf('second')],
    ]);
  });
});
