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

describe.each(readers)('Swift tuple initializers (%s)', (reader) => {
  function extract(source: string, recovery?: string) {
    const tree = getParser('swift')!.parse(source)!;
    let comments: [number, string][];
    try {
      comments = tree.rootNode.descendantsOfType('multiline_comment').map((n) => [n!.startIndex, n!.text]);
      expect(tree.rootNode.hasError, tree.rootNode.toString()).toBe(!!recovery);
      if (recovery) expect(tree.rootNode.descendantsOfType('ERROR')[0]?.text).toBe(recovery);
    } finally {
      tree.delete();
    }
    if (reader === 'wasm') vi.stubEnv('CODEGRAPH_KERNEL', '0');
    const result = reader === 'wasm'
      ? extractFromSource('main.swift', source, 'swift')
      : tryKernelExtract('main.swift', source, 'swift');
    expect(result).not.toBeNull();
    expect(result!.errors).toEqual([]);
    const { nodes, unresolvedReferences } = result!;
    const names = new Map(nodes.map((n) => [n.id, n.name]));
    const refs = (kind: 'calls' | 'function_ref') => unresolvedReferences
      .filter((r) => r.referenceKind === kind)
      .map((r) => [names.get(r.fromNodeId), r.referenceName, r.line, r.column]);
    return { nodes, comments, calls: refs('calls'), callbacks: refs('function_ref') };
  }

  it.each([['LF', '\n'], ['CRLF', '\r\n']])('attributes a shared initializer once to the file (%s)', (_, eol) => {
    const line = 'let(items,count) = pair()';
    const { nodes, calls } = extract(['print(1)', line, 'func pair() -> (Int,Int) { (0,1) }', ''].join(eol));
    expect(nodes.map((n) => [n.kind, n.name])).toEqual([
      ['file', 'main.swift'], ['constant', 'items'], ['function', 'pair'],
    ]);
    expect(calls).toEqual([['main.swift', 'print', 1, 0], ['main.swift', 'pair', 2, line.indexOf('pair')]]);
  });

  it('matches each tuple pattern to its own value in mixed declarations', () => {
    const line = 'var first: Int, (x, y) = left(), single = ignore(), (_, _) = right()';
    const { calls } = extract(line + '\n');
    expect(calls).toEqual([
      ['main.swift', 'left', 1, line.indexOf('left')],
      ['main.swift', 'right', 1, line.indexOf('right')],
    ]);
  });

  it('handles typed nested tuples and ignored names, preserving callback references and UTF-16 columns', () => {
    const nested = 'let ((a, b), _) : ((Int, Int), Int) = (wrap("🦊", seed(callback)), extra())';
    const ignored = 'var (_, _) = discard()';
    const { calls, callbacks } = extract([nested, ignored, 'func callback() {}', ''].join('\n'));
    expect(callbacks).toEqual([['main.swift', 'callback', 1, nested.indexOf('callback')]]);
    expect(calls).toEqual([
      ['main.swift', 'wrap', 1, nested.indexOf('wrap')],
      ['main.swift', 'seed', 1, nested.indexOf('seed')],
      ['main.swift', 'extra', 1, nested.indexOf('extra')],
      ['main.swift', 'discard', 2, ignored.indexOf('discard')],
    ]);
  });

  it('preserves single bindings and the owners of local and method calls', () => {
    const local = 'func run() { let (x, y) = localPair() }';
    const method = 'struct Box { func read() { var (_, b) = methodPair() } }';
    const { calls } = extract(['let x = single()', 'let (y) = grouped()', local, method, ''].join('\n'));
    expect(calls).toEqual([
      ['run', 'localPair', 3, local.indexOf('localPair')],
      ['read', 'methodPair', 4, method.indexOf('methodPair')],
    ]);
  });

  it('leaves a trailing closure and its nested declaration out of the file scope', () => {
    const line = 'let (a, b) = choose() { func inside() { hidden() }; return inside() }';
    const { nodes, calls } = extract(line + '\n');
    expect(nodes.map((n) => n.name)).toEqual(['main.swift', 'a']);
    expect(calls).toEqual([['main.swift', 'choose', 1, line.indexOf('choose')]]);
  });

  it.each([
    ['build() /* trace */ { ignored() }', ['build']],
    ['build(ready()) /* trace */ { ignored() }', ['build', 'ready']],
    ['build() // trace\n  { ignored() }', ['build']],
    ['choose { ignored() }', ['choose']],
    ['rows[0]', []],
    ['pairs[index()]', ['index']],
    ['store.rows[index()]', ['index']],
    ['{ make() }()', []],
    ['({ make() })()', []],
    ['outer({ inner() }())', ['outer']],
    ['maker()()', ['maker']],
    ['maker()(seed())', ['maker', 'seed']],
    ['.make(seed())', ['.make', 'seed']],
    ['try await API.fetch(key())', ['API.fetch', 'key']],
    ['store.fetch(key())', ['store.fetch', 'key']],
  ] as const)('keeps only named calls in %s', (value, names) => {
    const line = 'let (a, b) = ' + value;
    const { calls } = extract(line + '\n');
    expect(calls).toEqual(names.map((name) => ['main.swift', name, 1, line.indexOf(name)]));
  });

  it.each([
    ['library /*a*/ .fetch(key())', ['library.fetch'], 'key'],
    ['Factory /*x*/.make(seed())', ['Factory.make'], 'seed'],
    ['Factory.make() /* gap */ .load(k())', ['Factory.make().load', 'Factory.make'], 'k'],
    ['A /* note */ .make().take(seed())', ['A.make().take', 'A.make'], 'seed'],
    ['pair().0(seed())', ['pair'], 'seed'],
    ['actions /* index */ .1(next())', [], 'next'],
  ] as const)('uses the member identifier for %s and keeps nested calls', (value, names, argument) => {
    const line = 'let (alpha, beta) = ' + value;
    const { calls } = extract(line + '\n');
    expect(calls).toEqual([
      ...names.map((name) => ['main.swift', name, 1, line.indexOf(value)]),
      ['main.swift', argument, 1, line.indexOf(argument + '(')],
    ]);
  });

  describe.each([['LF', '\n'], ['CRLF', '\r\n']])('implicit members (%s)', (_, eol) => {
    it.each([
      ['', 'load'],
      [' /* note */ ', 'load'],
      ['/*note*/', 'load'],
      ['/**/', 'load'],
      ['/* note */', 'load'],
      ['/* fake() */', 'load'],
      [' /* outer /* fake() */ 🦊 */ ', 'build'],
      ['/* outer /* fake() */ 🦊 */', 'λ'],
      ['/* fake() */ ', 'load'],
      ['/* fake()' + eol + '  🦊 */', 'load'],
      ['', 'init'],
    ])('uses only the member name in .%s%s', (gap, name) => {
      const member = '.' + gap + name;
      const line = 'let (k, n): (Kind, Int) = (' + member + '(seed()), 3)';
      const source = [
        'enum Kind { case load(Int), build(Int), λ(Int), empty; init(_ x: Int) { self = .empty } }',
        'func seed() -> Int { 1 }',
        line, '',
      ].join(eol);
      const { calls, comments } = extract(source);
      expect(comments).toEqual(gap ? [[source.indexOf('/*'), gap.trim()]] : []);
      const lines = line.split(eol);
      expect(calls).toEqual([
        ['main.swift', '.' + name, 3, line.indexOf(member)],
        ['main.swift', 'seed', 3 + lines.length - 1, lines.at(-1)!.indexOf('seed')],
      ]);
    });
  });

  it.each([
    ['./* note */', undefined],
    ['./* note */$$', '$$'],
  ])('keeps the argument when %s has no valid member', (member, recovery) => {
    const line = 'let (k, n): (Kind, Int) = (' + member + '(seed()), 3)';
    const { calls, comments } = extract(line + '\n', recovery);
    expect(comments).toEqual([[line.indexOf('/*'), '/* note */']]);
    expect(calls).toEqual([['main.swift', 'seed', 1, line.indexOf('seed')]]);
  });

  it.each([3, 16, 17, 96])('bounds receiver names while keeping all %i method calls', (length) => {
    // The first call beyond the limit is uppercase. It must not start another chain.
    const methods = Array.from({ length }, (_, i) => i % 2 ? `step${i}` : `Step${i}`);
    const line = 'let (x, y) = Factory.' + methods.join('().') + '()';
    const { calls } = extract(line + '\n');
    expect(calls).toHaveLength(length);
    expect(calls.reduce((sum, call) => sum + String(call[1]).length, 0)).toBeLessThanOrEqual(16 * line.length);
    expect(calls).toEqual(methods.map((method, i) => [
      'main.swift', i < 16 ? 'Factory.' + methods.slice(0, i + 1).join('().') : method,
      1, line.indexOf('Factory'),
    ]).reverse());
  });

  it('keeps the chain limit through a referenced method and counts argument calls separately', () => {
    const prefix = 'Factory' + '.step()'.repeat(15);
    const line = `let (x, y) = ${prefix}.Take(_:)(seed()).Next().pair(API.make().load())`;
    const { calls } = extract(line + '\n');
    expect(calls).toEqual([
      ...['pair', 'Next', prefix + '.Take', ...Array.from({ length: 15 }, (_, i) =>
        'Factory' + '.step()'.repeat(14 - i) + '.step',
      )].map((name) => ['main.swift', name, 1, line.indexOf('Factory')]),
      ['main.swift', 'seed', 1, line.indexOf('seed')],
      ['main.swift', 'API.make().load', 1, line.indexOf('API')],
      ['main.swift', 'API.make', 1, line.indexOf('API')],
    ]);
  });

  it('distinguishes references by argument labels from calls with argument values', () => {
    const values = 'let (f, g) = (one(_:), two(y:))';
    const invoked = 'let (a, b) = (one(1), two(y: 2))';
    const { calls } = extract([
      'func one(_ x: Int) -> Int { x }',
      'func two(y: Int) -> Int { y }',
      values, invoked, '',
    ].join('\n'));
    expect(calls).toEqual([
      ['main.swift', 'one', 4, invoked.indexOf('one')],
      ['main.swift', 'two', 4, invoked.indexOf('two')],
    ]);
  });

  it.each([
    ['(store.perform(_:), API.build(from:using:))', []],
    ['make /* trace */ (callback(_:), seed())', ['make', 'seed']],
    ['f(_:)(1)', ['f']],
    ['API.build(from:using:)(input(), seed())', ['API.build', 'input', 'seed']],
  ] as const)('only reports a function reference when invoked in %s', (value, names) => {
    const line = 'let (a, b) = ' + value;
    const { calls } = extract(line + '\n');
    expect(calls).toEqual(names.map((name) => ['main.swift', name, 1, line.indexOf(name)]));
  });

  it.each([
    ['(handlers.0)', []],
    ['((handlers.1 /* note */))', []],
    ['((fetch))', ['fetch']],
    ['(fetch /* note */)', ['fetch']],
    ['( /* note */ helpers.λ)', ['helpers.λ']],
    ['(API /* note */ .fetch)', ['API.fetch']],
  ] as const)('resolves the named target of %s and preserves argument calls', (callee, names) => {
    const line = 'let (x, y) = ' + callee + '(seed())';
    const { calls } = extract(line + '\n');
    expect(calls).toEqual([
      ...names.map((name) => ['main.swift', name, 1, line.indexOf(callee)]),
      ['main.swift', 'seed', 1, line.indexOf('seed')],
    ]);
  });

  it('skips closure-local tuples while retaining prior file calls and top-level loop tuples', () => {
    const closure = 'register { let (a,b) = make(); consume(a) }';
    const loop = 'for i in 0...1 { let (p,q) = pair(i); print(q) }';
    const { calls } = extract([closure, loop, ''].join('\n'));
    expect(calls).toEqual([
      ['main.swift', 'register', 1, 0],
      ['main.swift', 'consume', 1, closure.indexOf('consume')],
      ['main.swift', 'pair', 2, loop.indexOf('pair')],
      ['main.swift', 'print', 2, loop.indexOf('print')],
    ]);
  });

  it('keeps the outer closure boundary after a nested closure', () => {
    const line = 'listen { run { let (a,b) = first() }; let (x,y) = second() }';
    const { calls } = extract(line + '\n');
    expect(calls).toEqual([
      ['main.swift', 'listen', 1, 0],
      ['main.swift', 'run', 1, line.indexOf('run')],
    ]);
  });
});
