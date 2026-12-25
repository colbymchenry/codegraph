/**
 * name-matcher.ts's Ruby ancestry (rubyTestSuite, isRubyDeclarationVisible, rubyRunOf, rubyNamespacesNamed,
 * rubyConstantQn, rubyMixinsOf, rubyAncestry, rubyMethodsOf, rubyClassMethodOf) in the native kernel
 * (codegraph-kernel/src/resolve/ruby_ancestry.rs), answer for answer, through the debug step `rubyAncestry`
 * (docs/design/kernel-resolution.md).
 *
 * - Written paths for the suite of a file and for the visibility of one file from another.
 * - Written models for constantQn and namespacesNamed, and for mixinsOf (one model each): every row of the
 *   mixin and superclass table, the mixin lines of a class in several shapes, `included do` blocks, CRLF text,
 *   a model without getFileLines.
 * - Generated Ruby projects (scripts/resolve-ruby-ancestry-lib.mjs): 300 with LF, 100 with CRLF and 100 with no
 *   getFileLines, sizes 5 to 40, seed 13; every call of each is compared.
 * - The time of mixinsOf for every namespace of a generated project of about 2,000 namespaces.
 * - The growth of the port's time on four shapes: classes, includedDo and nested (500, 2,000, 8,000) and chain
 *   (50, 100, 200). The debug step finds a declaration by id once per context, so a call costs the same at any size.
 *
 * The reference is name-matcher.ts itself, cut out by name and transpiled. Skipped when no kernel is built
 * (CODEGRAPH_KERNEL_EXPECT=1 makes that a failure elsewhere).
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { getKernel } from '../src/extraction/kernel/loader';
import {
  ancestryProjectCalls, compareCalls, kernelCalls, loadReference, mixinCalls, projectCalls, refCalls, rng, rubyProject, kernelTime, NAME_MATCHER,
  // @ts-expect-error: an ES module script without types.
} from '../scripts/resolve-ruby-ancestry-lib.mjs';

const REPO = path.resolve(__dirname, '..');
const KERNEL_PATH = path.join(REPO, 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
const kernelBuilt = fs.existsSync(KERNEL_PATH) || !!process.env.CODEGRAPH_KERNEL_PATH;

// CODEGRAPH_RUBY_ANCESTRY_REFERENCE names another copy of the source, with one piece of the reference
// broken on purpose, to check that this file notices the break.
const REFERENCE_SOURCE = process.env.CODEGRAPH_RUBY_ANCESTRY_REFERENCE ?? NAME_MATCHER;
const R = loadReference(REFERENCE_SOURCE);

type Json = Record<string, unknown>;

/** A Ruby namespace (or other) node as the data model writes it. */
function node(id: string, kind: string, qn: string, file: string, startLine: number, endLine: number, extra: Json = {}, name?: string): Json {
  return {
    id, kind, name: name ?? (qn.split('::').pop() ?? qn), qualifiedName: qn, filePath: file, language: 'ruby',
    startLine, endLine, startColumn: 0, endColumn: 0, updatedAt: 0, ...extra,
  };
}

/** A model with one file holding `lines`, its namespace node (`kind`, `qn`) from line 1 to the last line. */
function oneDecl(kind: 'class' | 'module', qn: string, lines: string[], file = 'lib/m.rb'): Json {
  return { files: { [file]: lines.join('\n') + '\n' }, nodes: [node('d', kind, qn, file, 1, lines.length)] };
}

const kernel = () => getKernel()!;

/** The reference and the port agree on every call of a written model (the calls are the given ones). */
function same(model: Json, calls: unknown[], label: string): number {
  return compareCalls(R, kernel(), model, calls, label);
}

describe.skipIf(!kernelBuilt)("Ruby's ancestry, in the native kernel", () => {
  it('the suite of written paths, and visibility between them', () => {
    const paths = [
      'test/a_test.rb', 'activerecord/test/cases/a.rb', 'lib/rails/commands/test/x.rb', 'app/models/spec/x.rb', 'specs/x.rb',
      'a/tests/x.rb', 'testing/x.rb', 'a/latest/x.rb', 'test', '/test/x.rb', 'a/test/lib/b/spec/x.rb',
      // The rest: the edges of the patterns.
      '', '/', '//', 'Test/x.rb', 'spec', 'specs/', 'lib/test/x', 'x/app/y/tests/z', 'a\\test\\x.rb', 'café/test/ü.rb',
      'test/', 'tests/a/b.rb', 'a/b/c/spec/d/e.rb', 'lib/x/test/y.rb', 'app/test/z.rb', 'a//test/x.rb', 'test//x.rb',
      '/app/test/x.rb', 'app/test', 'a/spec/lib/x.rb', 'src/a.rb', 'a/testing/tests/b.rb', 'a/tests/lib/tests/c.rb',
    ];
    const model = { nodes: [], files: {} };
    const calls: unknown[] = paths.map((p) => ['testSuite', p]);
    for (const decl of paths) for (const file of paths) calls.push(['visible', decl, file]);
    // The table's 11 paths and at least twenty more.
    expect(paths.length).toBeGreaterThanOrEqual(31);
    const n = same(model, calls, 'written paths');
    expect(n).toBe(paths.length + paths.length * paths.length);
  });

  it('constantQn and namespacesNamed on written models', () => {
    const model: Json = {
      files: { 'app/controllers/application_controller.rb': 'class ::ApplicationController\nend\n', 'lib/a.rb': 'module A\nend\n' },
      nodes: [
        node('appc', 'class', '::ApplicationController', 'app/controllers/application_controller.rb', 1, 2, {}, '::ApplicationController'),
        node('a', 'module', 'A', 'lib/a.rb', 1, 30),
        node('ab', 'class', 'A::B', 'lib/a.rb', 2, 10),
        node('abc', 'class', 'A::B::C', 'lib/a.rb', 3, 5),
        node('top', 'class', 'Top', 'lib/t.rb', 40, 50),
        node('thing', 'class', 'A::Thing', 'lib/py.py', 1, 2, { language: 'python' }),
        node('run', 'method', 'A::B::run', 'lib/a.rb', 6, 7, { isStatic: false }),
        node('zed', 'module', 'Zed::Deep::Inner', 'lib/z.rb', 1, 3),
        node('nsq', 'module', 'Outer::::Foo', 'lib/o.rb', 1, 2),
        // A `::`-holding name written as the top-level spelling: found by its name, not by its qualified name.
        node('qr', 'class', 'Q::R', 'lib/q.rb', 1, 2, {}, '::Q::R'),
      ],
    };
    const names = ['A', 'B', 'C', 'Top', 'Thing', 'Nope', 'run', 'Inner', 'Deep', 'Foo', '::ApplicationController', 'ApplicationController', 'A::B'];
    const scopes = ['', 'A', 'A::B', 'A::B::C', 'A::B::C::D', 'Zed', 'Zed::Deep', 'Zed::Deep::Inner', 'A::Q::R', 'Outer', 'Outer::', '::A', 'Nowhere::At::All'];
    const calls: unknown[] = [];
    for (const name of names) for (const scope of scopes) calls.push(['constantQn', name, scope]);
    for (const qn of ['A', 'A::B', 'A::B::C', '::ApplicationController', 'ApplicationController', '::A', 'A::Thing', 'run', 'Outer::::Foo', 'Foo', 'Zed::Deep::Inner', 'Inner', 'Nope', '', 'A::', '::', 'Q::R', '::Q::R']) {
      calls.push(['namespacesNamed', qn]);
    }
    expect(calls.length).toBeGreaterThanOrEqual(25);
    same(model, calls, 'constants and namespaces');
  });

  it('the superclass head, one row of the table per model', () => {
    const rows: Array<[string, string]> = [
      ['class Foo < Bar', 'Foo'], ['  class A::B<::C::D # x', 'A::B'], ['class Foo < bar', 'Foo'], ['class << self', 'Foo'],
      ['module Foo < Bar', 'Foo'], ['class Foo', 'Foo'], ['class Foo < ::Bar', 'Foo'], ['class A::Foo < B::C::D', 'A::Foo'],
    ];
    for (const [head, qn] of rows) {
      const model = oneDecl('class', qn, [head, '  include Zed', 'end']);
      same(model, mixinCalls(model), `superclass head ${head}`);
    }
  });

  it('the mixin line of every row of the table, inside a class', () => {
    const rows = [
      '  include A, B::C', 'extend ::A', 'include A.new', 'include A, B.c', 'include A, B (x)', 'include A , b', 'include a',
      'includes A', 'include', 'x include A', 'prepend A::B, ::C,D', 'include A (x)', 'extend A.b', 'include ::',
    ];
    const lines = ['class Holder', ...rows.map((r) => `  ${r.trimStart()}`), 'end'];
    const model = oneDecl('class', 'Holder', lines);
    same(model, mixinCalls(model), 'every row of the table');
  });

  it('two mixin lines of one word: the later one comes first; nested classes keep their own', () => {
    const model = oneDecl('class', 'K', [
      'class K',
      '  include A',
      '  include B',
      '  class Inner',
      '    include X',
      '  end',
      '  include Y',
      'end',
    ]);
    model.nodes = [node('k', 'class', 'K', 'lib/m.rb', 1, 8), node('inner', 'class', 'K::Inner', 'lib/m.rb', 4, 6)];
    same(model, mixinCalls(model), 'two of one word, nested');
  });

  it('an included do block with an extend inside, and one after it', () => {
    const model = oneDecl('module', 'Concern', [
      'module Concern',
      '  included do',
      '    extend ClassMethods',
      '  end',
      '  extend Later',
      'end',
    ]);
    same(model, mixinCalls(model), 'included do with extend');
  });

  it('an included do block whose end is indented differently, never closed', () => {
    const model = oneDecl('module', 'Concern', [
      'module Concern',
      '  included do',
      '    extend Inside',
      '   end',
      '  extend After',
      'end',
    ]);
    same(model, mixinCalls(model), 'included do never closed');
  });

  it('an included do that never closes, then one at another indentation that does, with an extend inside', () => {
    const model = oneDecl('module', 'Concern', [
      'module Concern',
      '  included do',
      '    included do',
      '      extend Helper',
      '    end',
      'end',
    ]);
    same(model, mixinCalls(model), 'a failed search, then a closing one');
  });

  it('two included do blocks, one with |x|; an opener with a word after do', () => {
    const model = oneDecl('module', 'Concern', [
      'module Concern',
      '  included do',
      '    extend A1',
      '  end',
      '  included  do |x|',
      '    extend A2',
      '  end',
      '  included do_it',
      '    extend A3',
      '  end',
      'end',
    ]);
    same(model, mixinCalls(model), 'two included do blocks');
  });

  it('included do inside a nested class belongs to the nested class', () => {
    const model = oneDecl('module', 'Outer', [
      'module Outer',
      '  class Inner',
      '    included do',
      '      extend X',
      '    end',
      '  end',
      '  included do',
      '    extend Y',
      '  end',
      'end',
    ]);
    model.nodes = [node('outer', 'module', 'Outer', 'lib/m.rb', 1, 10), node('inner', 'class', 'Outer::Inner', 'lib/m.rb', 2, 6)];
    same(model, mixinCalls(model), 'included do in a nested class');
  });

  it('a class whose end line is before its start line, and one past the file', () => {
    const model: Json = {
      files: { 'lib/m.rb': 'class Foo\n  include X\nend\n' },
      nodes: [node('a', 'class', 'Foo', 'lib/m.rb', 3, 1), node('b', 'class', 'Foo::Bar', 'lib/m.rb', 0, 99), node('c', 'module', 'Baz', 'lib/m.rb', 1, 99)],
    };
    same(model, mixinCalls(model), 'bad lines');
  });

  it('a class in a file the model does not hold', () => {
    const model: Json = { files: {}, nodes: [node('a', 'class', 'Gone', 'lib/gone.rb', 1, 3)] };
    same(model, mixinCalls(model), 'a missing file');
  });

  it('a mixin line on the first and the last line of a nested class (both are inside it)', () => {
    const model: Json = {
      files: { 'lib/nest.rb': 'class A\n  include X\n  include Y\nend\n' },
      nodes: [node('a', 'class', 'A', 'lib/nest.rb', 1, 4), node('z', 'class', 'A::Z', 'lib/nest.rb', 2, 3)],
    };
    same(model, mixinCalls(model), 'nested class edges');
  });

  it('an include line inside a method of the class (a method is not a nested class: its line is the class\'s)', () => {
    const model: Json = {
      files: { 'lib/meth.rb': 'class A\n  include Y\n  def m\n    include X\n  end\nend\n' },
      nodes: [node('a', 'class', 'A', 'lib/meth.rb', 1, 6), node('m', 'method', 'A::m', 'lib/meth.rb', 3, 5)],
    };
    same(model, mixinCalls(model), 'a method inside a class');
  });

  it('a superclass looked up from a namespace (module A::B holds class Foo < Base)', () => {
    const text = ['module A::B', '  class Foo < Base', '    include M', '  end', 'end', 'module A', '  class Base', '  end', 'end'].join('\n') + '\n';
    const model: Json = {
      files: { 'lib/ab.rb': text },
      nodes: [
        node('ab', 'module', 'A::B', 'lib/ab.rb', 1, 5),
        node('foo', 'class', 'A::B::Foo', 'lib/ab.rb', 2, 4),
        node('a', 'module', 'A', 'lib/ab.rb', 6, 9),
        node('base', 'class', 'A::Base', 'lib/ab.rb', 7, 8),
      ],
    };
    same(model, mixinCalls(model), 'superclass from a namespace');
  });

  it('CRLF text, with getFileLines and without it', () => {
    const text = ['class Foo < Bar', '  include A, B', '  extend ::C', '  included do', '    extend D', '  end', 'end'].join('\r\n') + '\r\n';
    const withLines: Json = { files: { 'lib/crlf.rb': text }, nodes: [node('f', 'class', 'Foo', 'lib/crlf.rb', 1, 7)] };
    same(withLines, mixinCalls(withLines), 'CRLF with getFileLines');
    const without: Json = { ...withLines, lacks: ['getFileLines'] };
    same(without, mixinCalls(without), 'CRLF without getFileLines');
  });

  it('a context without getFileLines, text split on \\r?\\n', () => {
    const text = 'module M\r\n  prepend P\r\n\r\n  include Q\rR\r\nend\r\n';
    const model: Json = { files: { 'lib/m.rb': text }, nodes: [node('m', 'module', 'M', 'lib/m.rb', 1, 5)], lacks: ['getFileLines'] };
    same(model, mixinCalls(model), 'split on the line ends');
  });
});

describe.skipIf(!kernelBuilt)("Ruby's ancestry, on generated projects", () => {
  it('300 LF projects, 100 CRLF, 100 without getFileLines: every call the same', () => {
    const r = rng(13);
    let projects = 0;
    let calls = 0;
    const groups: Array<[string, { crlf?: boolean; noGetFileLines?: boolean }, number]> = [
      ['LF', {}, 300],
      ['CRLF', { crlf: true }, 100],
      ['no getFileLines', { noGetFileLines: true }, 100],
    ];
    for (const [label, opts, count] of groups) {
      for (let k = 0; k < count; k++) {
        const size = 5 + Math.floor(r() * 36);
        const project = rubyProject(r, size, opts);
        calls += same(project.model, projectCalls(project), `${label} project ${k} of size ${size}`);
        projects++;
      }
    }
    console.log(`ruby ancestry: ${projects} generated projects, ${calls} calls compared`);
    expect(projects).toBe(500);
  });

  it('mixinsOf for every namespace of a project of about 2,000 namespaces, in the port, under 5 seconds', () => {
    const project = rubyProject(rng(13), 2000);
    const calls = mixinCalls(project.model);
    const ms = kernelTime(kernel(), project.model, calls);
    console.log(`ruby ancestry: ${calls.length} namespaces asked, ${ms.toFixed(1)} ms in the port`);
    expect(calls.length).toBeGreaterThanOrEqual(2000);
    expect(ms).toBeLessThan(5000);
  });
});

// ---------------------------------------------------------------- ancestry, methods of an owner, class methods

/** The declarations of a written model: each class or module with its lines (its body indented), each method. */
class Src {
  readonly lines: Record<string, string[]> = {};
  readonly nodes: Json[] = [];

  /** A class or module: its head line, its body (two blanks more), and `end`. */
  decl(file: string, kind: 'class' | 'module', head: string, body: string[], qn: string, name?: string): void {
    const lines = (this.lines[file] ??= []);
    const start = lines.length + 1;
    lines.push(head, ...body.map((b) => `  ${b}`), 'end');
    this.nodes.push(node(`n${this.nodes.length}`, kind, qn, file, start, lines.length, {}, name));
  }

  /** A method node of `owner` (its qualified name is `owner::name` unless `qn` says otherwise). */
  method(owner: string, name: string, file: string, opts: { isStatic?: boolean; language?: string; qn?: string } = {}): void {
    this.nodes.push({
      id: `m${this.nodes.length}`, kind: 'method', name, qualifiedName: opts.qn ?? `${owner}::${name}`, filePath: file,
      language: opts.language ?? 'ruby', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0, updatedAt: 0, isStatic: opts.isStatic ?? false,
    });
  }

  model(): Json {
    const files: Record<string, string> = {};
    for (const [p, ls] of Object.entries(this.lines)) files[p] = ls.join('\n') + '\n';
    return { files, nodes: this.nodes };
  }
}

/** The models and calls of the new tests, kept for the test that asks them three ways. */
const KEPT: Array<[string, Json, unknown[]]> = [];

/** `same`, and the model and its calls are kept for the three-ways test. */
function sameAndKeep(model: Json, calls: unknown[], label: string): number {
  KEPT.push([label, model, calls]);
  return same(model, calls, label);
}

/**
 * The port's answers to `calls` three ways, each equal to the reference's: one debug step per call (so a
 * fresh memo each time), one step for all the calls in order, and one step for all the calls in reverse
 * order (its answers put back in order).
 */
function threeWays(model: Json, calls: unknown[], label: string): number {
  const want = JSON.stringify(refCalls(R, model, calls));
  const perCall = calls.map((c) => kernelCalls(kernel(), model, [c])[0]);
  const inOrder = kernelCalls(kernel(), model, calls);
  const reversed = kernelCalls(kernel(), model, [...calls].reverse()).reverse();
  expect(JSON.stringify(perCall), `${label}: one step per call`).toBe(want);
  expect(JSON.stringify(inOrder), `${label}: one step for all, in order`).toBe(want);
  expect(JSON.stringify(reversed), `${label}: one step for all, in reverse`).toBe(want);
  return calls.length;
}

/** The `from` files the calls are asked with: none, a production file, a file of a suite, a file of another suite. */
const FROMS: Array<string | null> = [null, 'lib/x.rb', 'test/t_test.rb', 'spec/s_spec.rb'];

/** `ancestry` of each name, with both `instance` values, from each of FROMS. */
function ancestryCalls(qns: string[]): unknown[] {
  return qns.flatMap((qn) => FROMS.flatMap((from) => [['ancestry', qn, false, from], ['ancestry', qn, true, from]]));
}

/** `methodsOf` of each owner and each name, from each of FROMS. */
function methodsCalls(owners: string[], names: string[]): unknown[] {
  return owners.flatMap((o) => names.flatMap((n) => FROMS.map((from) => ['methodsOf', o, n, from])));
}

/** `classMethodOf` of each class and each name, from each of FROMS. */
function classMethodCalls(qns: string[], names: string[]): unknown[] {
  return qns.flatMap((q) => names.flatMap((n) => FROMS.map((from) => ['classMethodOf', q, n, from])));
}

/** The reference's answers to `calls` on `model`, a class method answer written as its qualified name. */
function answered(model: Json, calls: unknown[]): unknown[] {
  return refCalls(R, model, calls).map((id) => {
    if (id === null) return null;
    const n = (model.nodes as Json[]).find((x) => x.id === id);
    return n ? n.qualifiedName : id;
  });
}

describe.skipIf(!kernelBuilt)("Ruby's ancestry, the ancestors of a class, in the native kernel", () => {
  it('a superclass chain of three', () => {
    const s = new Src();
    s.decl('lib/chain.rb', 'class', 'class A < B', [], 'A');
    s.decl('lib/chain.rb', 'class', 'class B < C', [], 'B');
    s.decl('lib/chain.rb', 'class', 'class C', [], 'C');
    const model = s.model();
    sameAndKeep(model, ancestryCalls(['A', 'B', 'C', 'Nope']), 'a superclass chain');
    expect(refCalls(R, model, [['ancestry', 'A', false, null]])[0]).toEqual(['A', 'B', 'C']);
  });

  it('a class including two modules on two lines: the later one comes first', () => {
    const s = new Src();
    s.decl('lib/k.rb', 'class', 'class K', ['include M1', 'include M2'], 'K');
    s.decl('lib/k.rb', 'module', 'module M1', [], 'M1');
    s.decl('lib/k.rb', 'module', 'module M2', [], 'M2');
    const model = s.model();
    sameAndKeep(model, ancestryCalls(['K', 'M1', 'M2']), 'two mixin lines');
    expect(refCalls(R, model, [['ancestry', 'K', false, null]])[0]).toEqual(['K', 'M2', 'M1']);
  });

  it('prepend lists before the class itself; extend lists only when the answer is for a class', () => {
    const s = new Src();
    s.decl('lib/p.rb', 'class', 'class P', ['prepend Pre', 'include Inc'], 'P');
    s.decl('lib/p.rb', 'module', 'module Pre', [], 'Pre');
    s.decl('lib/p.rb', 'module', 'module Inc', [], 'Inc');
    s.decl('lib/e.rb', 'class', 'class E', ['extend X', 'include Y'], 'E');
    s.decl('lib/e.rb', 'module', 'module X', [], 'X');
    s.decl('lib/e.rb', 'module', 'module Y', [], 'Y');
    const model = s.model();
    sameAndKeep(model, ancestryCalls(['P', 'E', 'Pre', 'Inc', 'X', 'Y']), 'prepend and extend');
    expect(refCalls(R, model, [['ancestry', 'P', false, null]])[0]).toEqual(['Pre', 'P', 'Inc']);
    expect(refCalls(R, model, [['ancestry', 'E', false, null]])[0]).toEqual(['E', 'Y', 'X']);
    expect(refCalls(R, model, [['ancestry', 'E', true, null]])[0]).toEqual(['E', 'Y']);
  });

  it('a module that includes a module that includes a third', () => {
    const s = new Src();
    s.decl('lib/m.rb', 'module', 'module M', ['include N'], 'M');
    s.decl('lib/m.rb', 'module', 'module N', ['include O'], 'N');
    s.decl('lib/m.rb', 'module', 'module O', [], 'O');
    sameAndKeep(s.model(), ancestryCalls(['M', 'N', 'O']), 'three modules in a row');
  });

  it('a diamond: the module both others include is listed once', () => {
    const s = new Src();
    s.decl('lib/d.rb', 'class', 'class D', ['include R', 'include L'], 'D');
    s.decl('lib/d.rb', 'module', 'module L', ['include Base'], 'L');
    s.decl('lib/d.rb', 'module', 'module R', ['include Base'], 'R');
    s.decl('lib/base.rb', 'module', 'module Base', [], 'Base');
    const model = s.model();
    sameAndKeep(model, ancestryCalls(['D', 'L', 'R', 'Base']), 'a diamond');
    const answer = refCalls(R, model, [['ancestry', 'D', false, null]])[0] as string[];
    expect(answer.filter((x) => x === 'Base')).toHaveLength(1);
  });

  it('a cycle: a module that includes a module that includes it', () => {
    const s = new Src();
    s.decl('lib/cy.rb', 'module', 'module CA', ['include CB'], 'CA');
    s.decl('lib/cy.rb', 'module', 'module CB', ['include CA'], 'CB');
    sameAndKeep(s.model(), ancestryCalls(['CA', 'CB']), 'a cycle');
  });

  it('a class reopened in two files, each adding a mixin', () => {
    const s = new Src();
    s.decl('lib/re1.rb', 'class', 'class Re', ['include M1Re'], 'Re');
    s.decl('lib/re2.rb', 'class', 'class Re', ['include M2Re'], 'Re');
    s.decl('lib/mix1.rb', 'module', 'module M1Re', [], 'M1Re');
    s.decl('lib/mix2.rb', 'module', 'module M2Re', [], 'M2Re');
    sameAndKeep(s.model(), ancestryCalls(['Re']), 'a reopened class');
  });

  it('a class in test/ with the name of one in lib/: visible only from its suite', () => {
    const s = new Src();
    s.decl('lib/shared.rb', 'class', 'class Shared', ['include LibMix'], 'Shared');
    s.decl('test/shared_test.rb', 'class', 'class Shared', ['include TestMix'], 'Shared');
    s.decl('lib/mix.rb', 'module', 'module LibMix', [], 'LibMix');
    s.decl('test/mix_test.rb', 'module', 'module TestMix', [], 'TestMix');
    const model = s.model();
    sameAndKeep(model, ancestryCalls(['Shared', 'LibMix', 'TestMix']), 'a suite-only declaration');
    expect(refCalls(R, model, [['ancestry', 'Shared', false, 'lib/x.rb']])[0]).toEqual(['Shared', 'LibMix']);
  });

  it('a name no node has: the list is the name alone', () => {
    const s = new Src();
    s.decl('lib/other.rb', 'class', 'class Other', ['include Mx'], 'Other');
    s.decl('lib/other.rb', 'module', 'module Mx', [], 'Mx');
    const model = s.model();
    sameAndKeep(model, ancestryCalls(['Nowhere', 'Other::Nowhere', 'Mx::Nope']), 'names with no node');
    expect(refCalls(R, model, [['ancestry', 'Nowhere', false, null]])[0]).toEqual(['Nowhere']);
  });

  it('a class indexed as ::Top, asked by that name and by the name without ::', () => {
    const s = new Src();
    s.decl('lib/top.rb', 'class', 'class ::Top', ['include Mx'], '::Top', '::Top');
    s.decl('lib/top_mx.rb', 'module', 'module Mx', [], 'Mx');
    sameAndKeep(s.model(), ancestryCalls(['::Top', 'Top', 'Mx']), 'a top-level class');
  });

  it('a chain of 300 modules, each including the next: the answer stops at 250 names', () => {
    const s = new Src();
    for (let i = 0; i < 300; i++) s.decl('lib/chain300.rb', 'module', `module M${i}`, i < 299 ? [`include M${i + 1}`] : [], `M${i}`);
    const model = s.model();
    sameAndKeep(model, ancestryCalls(['M0', 'M150']), 'a chain of 300 modules');
    expect((refCalls(R, model, [['ancestry', 'M0', false, null]])[0] as unknown[]).length).toBe(250);
  });
});

describe.skipIf(!kernelBuilt)("Ruby's ancestry, the methods of an owner, in the native kernel", () => {
  it("an owner's methods: instance and self., other owners, no ::, a non-Ruby method, a test suite's method, an owner with none", () => {
    const s = new Src();
    s.decl('lib/o.rb', 'class', 'class O', [], 'O');
    s.decl('lib/ab.rb', 'class', 'class A::B', [], 'A::B');
    s.method('O', 'run', 'lib/o.rb');
    s.method('O', 'run', 'lib/o.rb', { isStatic: true });
    s.method('P', 'run', 'lib/p.rb');
    s.method('', 'run', 'lib/o.rb', { qn: 'run' });
    s.method('O', 'run', 'lib/o.rb', { language: 'python' });
    s.method('O', 'check', 'test/o_test.rb');
    s.method('A::B', 'run', 'lib/ab.rb');
    s.method('A', 'run', 'lib/a.rb');
    const model = s.model();
    sameAndKeep(model, methodsCalls(['O', 'P', 'Q', '', 'A', 'A::B', 'O::run', 'Nope'], ['run', 'check', 'absent']), 'methods of an owner');
    expect(refCalls(R, model, [['methodsOf', 'O', 'run', null]])[0]).toHaveLength(2);
    expect(refCalls(R, model, [['methodsOf', 'A', 'run', null]])[0]).toHaveLength(1);
    expect(refCalls(R, model, [['methodsOf', 'O', 'check', 'lib/x.rb']])[0]).toHaveLength(0);
    expect(refCalls(R, model, [['methodsOf', 'O', 'check', 'test/t_test.rb']])[0]).toHaveLength(1);
  });
});

describe.skipIf(!kernelBuilt)("Ruby's ancestry, the class method, in the native kernel", () => {
  it("a superclass's def self. answers; its instance method does not", () => {
    const s = new Src();
    s.decl('lib/c1.rb', 'class', 'class S1', [], 'S1');
    s.decl('lib/c1.rb', 'class', 'class C1 < S1', [], 'C1');
    s.method('S1', 'make', 'lib/c1.rb', { isStatic: true });
    s.method('S1', 'make', 'lib/c1.rb');
    const model = s.model();
    sameAndKeep(model, classMethodCalls(['C1', 'S1', 'Nope'], ['make', 'absent']), 'a superclass def self.');
    expect(answered(model, [['classMethodOf', 'C1', 'make', null]])).toEqual(['S1::make']);
  });

  it("the class's own def self. is not its class method", () => {
    const s = new Src();
    s.decl('lib/c2.rb', 'class', 'class K2', [], 'K2');
    s.method('K2', 'make', 'lib/c2.rb', { isStatic: true });
    const model = s.model();
    sameAndKeep(model, classMethodCalls(['K2'], ['make', 'absent']), 'the own def self.');
    expect(answered(model, [['classMethodOf', 'K2', 'make', null]])).toEqual([null]);
  });

  it('an instance method of a module the class extends', () => {
    const s = new Src();
    s.decl('lib/c3.rb', 'class', 'class E3', ['extend X3'], 'E3');
    s.decl('lib/x3.rb', 'module', 'module X3', [], 'X3');
    s.method('X3', 'helper', 'lib/x3.rb');
    const model = s.model();
    sameAndKeep(model, classMethodCalls(['E3', 'X3'], ['helper']), 'an extended module');
    expect(answered(model, [['classMethodOf', 'E3', 'helper', null]])).toEqual(['X3::helper']);
  });

  it('an instance method of a module an extended module includes', () => {
    const s = new Src();
    s.decl('lib/c4.rb', 'class', 'class E4', ['extend X4'], 'E4');
    s.decl('lib/x4.rb', 'module', 'module X4', ['include Y4'], 'X4');
    s.decl('lib/y4.rb', 'module', 'module Y4', [], 'Y4');
    s.method('Y4', 'deep', 'lib/y4.rb');
    const model = s.model();
    sameAndKeep(model, classMethodCalls(['E4', 'X4', 'Y4'], ['deep']), 'a module of an extended module');
    expect(answered(model, [['classMethodOf', 'E4', 'deep', null]])).toEqual(['Y4::deep']);
  });

  it('ClassMethods of a module the class includes (a concern)', () => {
    const s = new Src();
    s.decl('lib/h5.rb', 'class', 'class Host5', ['include Con5'], 'Host5');
    s.decl('lib/con5.rb', 'module', 'module Con5', [], 'Con5');
    s.decl('lib/con5_cm.rb', 'module', 'module Con5::ClassMethods', [], 'Con5::ClassMethods');
    s.method('Con5::ClassMethods', 'cm', 'lib/con5_cm.rb');
    const model = s.model();
    sameAndKeep(model, classMethodCalls(['Host5', 'Con5'], ['cm']), 'ClassMethods of a concern');
    expect(answered(model, [['classMethodOf', 'Host5', 'cm', null]])).toEqual(['Con5::ClassMethods::cm']);
  });

  it("a module a concern's included do block extends is asked before its ClassMethods", () => {
    const s = new Src();
    s.decl('lib/con6.rb', 'module', 'module Con6', ['included do', '  extend Ext6', 'end'], 'Con6');
    s.decl('lib/con6_cm.rb', 'module', 'module Con6::ClassMethods', [], 'Con6::ClassMethods');
    s.method('Con6::ClassMethods', 'pick', 'lib/con6_cm.rb');
    s.decl('lib/ext6.rb', 'module', 'module Ext6', [], 'Ext6');
    s.method('Ext6', 'pick', 'lib/ext6.rb');
    s.decl('lib/h6.rb', 'class', 'class Host6', ['include Con6'], 'Host6');
    const model = s.model();
    sameAndKeep(model, classMethodCalls(['Host6', 'Con6'], ['pick']), 'included do before ClassMethods');
    expect(answered(model, [['classMethodOf', 'Host6', 'pick', null]])).toEqual(['Ext6::pick']);
  });

  it("a module a superclass includes: its ClassMethods answers, its instance method does not", () => {
    const s = new Src();
    s.decl('lib/c7.rb', 'class', 'class SupA7', ['include Mix7'], 'SupA7');
    s.decl('lib/c7.rb', 'class', 'class Sub7 < SupA7', [], 'Sub7');
    s.decl('lib/mix7.rb', 'module', 'module Mix7', [], 'Mix7');
    s.method('Mix7', 'viaSuper', 'lib/mix7.rb');
    s.decl('lib/mix7_cm.rb', 'module', 'module Mix7::ClassMethods', [], 'Mix7::ClassMethods');
    s.method('Mix7::ClassMethods', 'cm7', 'lib/mix7_cm.rb');
    const model = s.model();
    sameAndKeep(model, classMethodCalls(['Sub7', 'SupA7'], ['viaSuper', 'cm7']), 'a superclass includes a concern');
    expect(answered(model, [['classMethodOf', 'Sub7', 'viaSuper', null]])).toEqual([null]);
    expect(answered(model, [['classMethodOf', 'Sub7', 'cm7', null]])).toEqual(['Mix7::ClassMethods::cm7']);
  });

  it("a module's instance method and def self. where included; where extended only the instance one answers", () => {
    const s = new Src();
    s.decl('lib/c8.rb', 'class', 'class I8', ['include Mod8'], 'I8');
    s.decl('lib/c8.rb', 'class', 'class X8', ['extend Mod8'], 'X8');
    s.decl('lib/mod8.rb', 'module', 'module Mod8', [], 'Mod8');
    s.method('Mod8', 'inst', 'lib/mod8.rb');
    s.method('Mod8', 'stat', 'lib/mod8.rb', { isStatic: true });
    const model = s.model();
    sameAndKeep(model, classMethodCalls(['I8', 'X8'], ['inst', 'stat']), 'included and extended module');
    expect(answered(model, [['classMethodOf', 'I8', 'inst', null]])).toEqual([null]);
    expect(answered(model, [['classMethodOf', 'I8', 'stat', null]])).toEqual([null]);
    expect(answered(model, [['classMethodOf', 'X8', 'inst', null]])).toEqual(['Mod8::inst']);
    expect(answered(model, [['classMethodOf', 'X8', 'stat', null]])).toEqual([null]);
  });

  it('a superclass cycle ends', () => {
    const s = new Src();
    s.decl('lib/cyc.rb', 'class', 'class Ca < Cb', [], 'Ca');
    s.decl('lib/cyc.rb', 'class', 'class Cb < Ca', [], 'Cb');
    s.method('Cb', 'only', 'lib/cyc.rb', { isStatic: true });
    const model = s.model();
    sameAndKeep(model, classMethodCalls(['Ca', 'Cb'], ['only', 'absent']), 'a superclass cycle');
    expect(answered(model, [['classMethodOf', 'Ca', 'only', null]])).toEqual(['Cb::only']);
  });

  it('two declarations with superclasses: the first declaration that has one', () => {
    const s = new Src();
    s.decl('lib/t1.rb', 'class', 'class T < S1x', [], 'T');
    s.decl('lib/t2.rb', 'class', 'class T < S2x', [], 'T');
    s.decl('lib/s1x.rb', 'class', 'class S1x', [], 'S1x');
    s.decl('lib/s2x.rb', 'class', 'class S2x', [], 'S2x');
    s.method('S1x', 'make', 'lib/s1x.rb', { isStatic: true });
    s.method('S2x', 'make', 'lib/s2x.rb', { isStatic: true });
    const model = s.model();
    sameAndKeep(model, classMethodCalls(['T'], ['make']), 'two superclasses');
    expect(answered(model, [['classMethodOf', 'T', 'make', null]])).toEqual(['S1x::make']);
  });

  it('two declarations where only the second has a superclass', () => {
    const s = new Src();
    s.decl('lib/d10a.rb', 'class', 'class D10', [], 'D10');
    s.decl('lib/d10b.rb', 'class', 'class D10 < S10', [], 'D10');
    s.decl('lib/s10.rb', 'class', 'class S10', [], 'S10');
    s.method('S10', 'make', 'lib/s10.rb', { isStatic: true });
    const model = s.model();
    sameAndKeep(model, classMethodCalls(['D10'], ['make']), 'a superclass of the second declaration');
    expect(answered(model, [['classMethodOf', 'D10', 'make', null]])).toEqual(['S10::make']);
  });

  it('visibility from a suite: a superclass in test/ answers only from that suite', () => {
    const s = new Src();
    s.decl('lib/v.rb', 'class', 'class V < SV', [], 'V');
    s.decl('test/sv_test.rb', 'class', 'class SV', [], 'SV');
    s.method('SV', 'make', 'test/sv_test.rb', { isStatic: true });
    const model = s.model();
    sameAndKeep(model, classMethodCalls(['V', 'SV'], ['make']), 'a superclass of a suite');
    expect(answered(model, [['classMethodOf', 'V', 'make', 'lib/x.rb']])).toEqual([null]);
    expect(answered(model, [['classMethodOf', 'V', 'make', 'test/t_test.rb']])).toEqual(['SV::make']);
  });
});

describe.skipIf(!kernelBuilt)("Ruby's ancestry, the ancestors, methods and class methods on generated projects", () => {
  it('ancestry, methodsOf and classMethodOf of the 500 generated projects: the same answers', () => {
    const r = rng(13);
    let projects = 0;
    let calls = 0;
    let withClassMethod = 0;
    const groups: Array<[string, { crlf?: boolean; noGetFileLines?: boolean }, number]> = [
      ['LF', {}, 300],
      ['CRLF', { crlf: true }, 100],
      ['no getFileLines', { noGetFileLines: true }, 100],
    ];
    for (const [label, opts, count] of groups) {
      for (let k = 0; k < count; k++) {
        const size = 5 + Math.floor(r() * 36);
        const project = rubyProject(r, size, opts);
        const projectCallList = ancestryProjectCalls(project);
        calls += same(project.model, projectCallList, `${label} project ${k} of size ${size}, ancestors and class methods`);
        const classMethods = projectCallList.filter((c) => (c as unknown[])[0] === 'classMethodOf');
        if (kernelCalls(kernel(), project.model, classMethods).some((a: unknown) => a !== null)) withClassMethod++;
        projects++;
      }
    }
    console.log(`ruby ancestry: ${projects} generated projects, ${calls} ancestry, methodsOf and classMethodOf calls compared, ${withClassMethod} projects answer a class method`);
    expect(projects).toBe(500);
  });
});

describe.skipIf(!kernelBuilt)("Ruby's ancestry, time of the ancestors and class methods, in the port", () => {
  it('ancestry and classMethodOf of every namespace of a project of about 2,000 namespaces, under 20 seconds', () => {
    const project = rubyProject(rng(13), 2000);
    const calls: unknown[] = [];
    for (const n of project.namespaces) {
      calls.push(['ancestry', n.qualifiedName, false, null]);
      calls.push(['classMethodOf', n.qualifiedName, 'run', null]);
    }
    const ms = kernelTime(kernel(), project.model, calls);
    console.log(`ruby ancestry: ${project.namespaces.length} namespaces asked (ancestry and classMethodOf), ${ms.toFixed(1)} ms in the port`);
    expect(project.namespaces.length).toBeGreaterThanOrEqual(2000);
    expect(ms).toBeLessThan(20000);
  });
});

describe.skipIf(!kernelBuilt)("Ruby's ancestry, the same answers three ways", () => {
  it('the written models: one step per call, one step in order, one step in reverse, each the reference answer', () => {
    let calls = 0;
    for (const [label, model, list] of KEPT) calls += threeWays(model, list, label);
    console.log(`ruby ancestry: ${KEPT.length} written models, ${calls} calls answered three ways`);
    expect(KEPT.length).toBeGreaterThanOrEqual(20);
  });

  it('fifty generated projects (the first fifty of the seeds above), the same three ways', () => {
    const r = rng(13);
    let calls = 0;
    for (let k = 0; k < 50; k++) {
      const size = 5 + Math.floor(r() * 36);
      const project = rubyProject(r, size, {});
      calls += threeWays(project.model, ancestryProjectCalls(project), `generated project ${k} of size ${size}`);
    }
    console.log(`ruby ancestry: 50 generated projects, ${calls} calls answered three ways`);
    expect(calls).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------- written cases that tell the broken copies apart

// Each case below is one shape a one-place break of the reference answers differently on (the break's number is in the
// name). The expected answers are the reference's: `same` asks both. A case of a shape the file had no case for.
describe.skipIf(!kernelBuilt)("Ruby's ancestry, written cases that tell the broken copies apart", () => {
  const gap = (n: string, model: Json, calls: unknown[]): number => same(model, calls, `written case gap ${n}`);

  it('written case gap 1: a class head with no name before its superclass', () => {
    gap('1', oneDecl('class', 'B', ['class <Bar', 'end']), [['mixinsOf', 'd']]);
  });

  it('written case gap 2: a constant in a scope of one name with no ::, found one segment cut short', () => {
    const model: Json = { files: { 'lib/a.rb': 'class Fo::Base\nend\n' }, nodes: [node('fb', 'class', 'Fo::Base', 'lib/a.rb', 1, 2)] };
    gap('2', model, [['constantQn', 'Base', 'Foo']]);
  });

  it('written case gap 34: a superclass head with a word before the keyword', () => {
    gap('34', oneDecl('class', 'Foo', ['x class Foo < Bar', 'end']), [['mixinsOf', 'd']]);
  });

  it('written case gap 50: a superclass head whose keyword runs into the name', () => {
    gap('50', oneDecl('class', 'Foo', ['classFoo < Bar', 'end']), [['mixinsOf', 'd']]);
  });

  it('written case gap 57: an included do block whose end is the last line of its declaration', () => {
    gap('57', oneDecl('module', 'M', ['module M', '  included do', '    extend X', '  end']), [['mixinsOf', 'd']]);
  });

  it('written case gap 202: the same block (the end bound of the search)', () => {
    gap('202', oneDecl('module', 'M', ['module M', '  included do', '    extend X', '  end']), [['mixinsOf', 'd']]);
  });

  it('written case gap 70: a class inside another that starts before it: its own include is not nested', () => {
    const model: Json = {
      files: { 'lib/n.rb': 'class P\nclass T\n  include X\nend\n  include Z\nend\n' },
      nodes: [node('p', 'class', 'P', 'lib/n.rb', 1, 4), node('t', 'class', 'T', 'lib/n.rb', 2, 6)],
    };
    gap('70', model, [['mixinsOf', 't'], ['mixinsOf', 'p']]);
  });

  it('written case gap 71: a declaration of another kind named as a concern gives no class method', () => {
    const model: Json = {
      files: {
        'lib/h.rb': 'class Host\n  include Con\nend\n', 'lib/con2.rb': 'module Con\nend\n',
        'lib/con.rb': 'module Con\n  included do\n    extend Ext\n  end\nend\n', 'lib/ext.rb': 'module Ext\n  def pick\n  end\nend\n',
      },
      nodes: [
        node('h', 'class', 'Host', 'lib/h.rb', 1, 3), node('c', 'module', 'Con', 'lib/con2.rb', 1, 2),
        node('x', 'constant', 'Con', 'lib/con.rb', 1, 5, { language: 'python' }), node('e', 'module', 'Ext', 'lib/ext.rb', 1, 4),
        node('p', 'method', 'Ext::pick', 'lib/ext.rb', 2, 3, { isStatic: false }),
      ],
    };
    gap('71', model, [['classMethodOf', 'Host', 'pick', null]]);
  });

  it('written case gap 73: an include with no space after the word', () => {
    gap('73', oneDecl('module', 'M', ['module M', '  includeA', 'end']), [['mixinsOf', 'd']]);
  });

  it('written case gap 248: an include at the left margin', () => {
    gap('248', oneDecl('class', 'K', ['class K', 'include X', 'end']), [['mixinsOf', 'd']]);
  });

  it('written case gap 83: a method whose name is written from the top level', () => {
    const model: Json = { files: { 'test/t_test.rb': 'def run\nend\n' }, nodes: [node('r', 'method', '::run', 'test/t_test.rb', 1, 2, { isStatic: false }, 'run')] };
    gap('83', model, [['methodsOf', '', 'run', null]]);
  });

  it('written case gap 228: the same method, asked from the top level (the same bound)', () => {
    const model: Json = { files: { 'test/t_test.rb': 'def run\nend\n' }, nodes: [node('r', 'method', '::run', 'test/t_test.rb', 1, 2, { isStatic: false }, 'run')] };
    gap('228', model, [['methodsOf', '', 'run', null]]);
  });

  it('written case gap 84: a path whose folder name ends in lib is still a test folder', () => {
    gap('84', { files: {}, nodes: [] }, [['testSuite', 'mylib/test/a.rb']]);
  });

  it('written case gap 99: an included do block at the left margin', () => {
    gap('99', oneDecl('module', 'M', ['module M', 'included do', '  extend X', 'end', 'end']), [['mixinsOf', 'd']]);
  });

  it('written case gap 110: a class whose name is a method name of its own owner', () => {
    const model: Json = { files: { 'lib/a.rb': 'class Fo::Base::X\nend\n' }, nodes: [node('x', 'class', 'Fo::Base::X', 'lib/a.rb', 1, 2)] };
    gap('110', model, [['methodsOf', 'Fo::Base', 'X', null]]);
  });

  it('written case gap 117: the word included run into do', () => {
    gap('117', oneDecl('module', 'M', ['module M', '  includeddo', '    extend X', '  end', 'end']), [['mixinsOf', 'd']]);
  });

  it('written case gap 118: a comment that names an included do block', () => {
    gap('118', oneDecl('module', 'M', ['module M', '  # included do', '    extend X', ' end', 'end']), [['mixinsOf', 'd']]);
  });

  it('written case gap 147: an included do block inside another one', () => {
    gap('147', oneDecl('module', 'M', ['module M', '  included do', '    included do', '    end', '    extend X', '  end', 'end']), [['mixinsOf', 'd']]);
  });

  it('written case gap 155: a class that starts on the same line as the one around it', () => {
    const model: Json = { files: { 'lib/k.rb': 'class K\n  include X\nend\n' }, nodes: [node('k', 'class', 'K', 'lib/k.rb', 1, 3), node('kn', 'class', 'K::N', 'lib/k.rb', 1, 2)] };
    gap('155', model, [['mixinsOf', 'k']]);
  });

  it('written case gap 204: a superclass read from a scope of one name with no ::', () => {
    const model: Json = {
      files: { 'lib/m.rb': 'class AB < B\nend\n', 'lib/o.rb': 'class A::B\nend\n' },
      nodes: [node('ab', 'class', 'AB', 'lib/m.rb', 1, 2), node('ab2', 'class', 'A::B', 'lib/o.rb', 1, 2)],
    };
    gap('204', model, [['mixinsOf', 'ab']]);
  });

  it('written case gap 210: an included do block in a nested class does not close the outer block', () => {
    const model: Json = {
      files: { 'lib/m.rb': 'module M\n  class N\n    included do\n  end\n  extend X\n    end\nend\n' },
      nodes: [node('m', 'module', 'M', 'lib/m.rb', 1, 7), node('n', 'class', 'M::N', 'lib/m.rb', 2, 4)],
    };
    gap('210', model, [['mixinsOf', 'm']]);
  });

  it('written case gap 271: a method with the name of a class is not a namespace', () => {
    const model: Json = { files: { 'app/x.rb': 'M\nend\n' }, nodes: [node('m', 'method', 'M', 'app/x.rb', 1, 3)] };
    gap('271', model, [['namespacesNamed', 'M']]);
  });

  it('written case gap 308: a method whose qualified name has no ::', () => {
    const model: Json = { files: { 'test/t_test.rb': 'def run\nend\n' }, nodes: [node('r', 'method', 'run', 'test/t_test.rb', 1, 2)] };
    gap('308', model, [['methodsOf', 'ru', 'run', null]]);
  });

  it('written case gap 251: an ancestry asked without its instance flag is the instance answer of the reference', () => {
    const model: Json = { files: { 'lib/b.rb': 'class A::B\n  extend Y\nend\n' }, nodes: [node('ab', 'class', 'A::B', 'lib/b.rb', 1, 3)] };
    gap('251', model, [['ancestry', 'A::B'], ['ancestry', 'A::B', false, null], ['ancestry', 'A::B', true, null]]);
  });

  it('written case gap 293 (fail fast): a constant found one scope out is that one, not the bare name', () => {
    const model: Json = { files: { 'lib/a.rb': 'class A::X\nend\n' }, nodes: [node('ax', 'class', 'A::X', 'lib/a.rb', 1, 2)] };
    gap('293', model, [['constantQn', 'X', 'A::B']]);
  });
});

// ---------------------------------------------------------------- growth of the port (its time only)

/** (i) one file of n classes, each `class C<i> < Base` with one `include M` line: mixinsOf of every class. */
function growthClasses(n: number): { model: Json; calls: unknown[] } {
  const lines: string[] = [];
  const nodes: Json[] = [];
  const calls: unknown[] = [];
  for (let i = 0; i < n; i++) {
    const s = lines.length + 1;
    lines.push(`class C${i} < Base`, '  include M', 'end');
    nodes.push(node(`c${i}`, 'class', `C${i}`, 'lib/many.rb', s, s + 2));
    calls.push(['mixinsOf', `c${i}`]);
  }
  return { model: { nodes, files: { 'lib/many.rb': `${lines.join('\n')}\n` } }, calls };
}

/** (ii) a chain of n modules, each including the next: ancestry of the first, asked 2,000 times, from 2,000 files of spec/. */
function growthChain(n: number): { model: Json; calls: unknown[] } {
  const lines: string[] = [];
  const nodes: Json[] = [];
  for (let i = 0; i < n; i++) {
    const s = lines.length + 1;
    lines.push(`module M${i}`);
    if (i + 1 < n) lines.push(`  include M${i + 1}`);
    lines.push('end');
    nodes.push(node(`m${i}`, 'module', `M${i}`, 'lib/chain.rb', s, lines.length));
  }
  const files: Record<string, string> = { 'lib/chain.rb': `${lines.join('\n')}\n` };
  const calls: unknown[] = [];
  for (let k = 0; k < 2000; k++) {
    const f = `spec/f${k}_spec.rb`;
    files[f] = '# spec\n';
    calls.push(['ancestry', 'M0', true, f]);
  }
  return { model: { nodes, files }, calls };
}

/** (iii) one class of n lines that are all `included do`, with no end: mixinsOf. */
function growthIncludedDo(n: number): { model: Json; calls: unknown[] } {
  const lines = ['class K'];
  for (let i = 0; i < n; i++) lines.push('  included do');
  lines.push('end');
  return { model: { nodes: [node('k', 'class', 'K', 'lib/k.rb', 1, lines.length)], files: { 'lib/k.rb': `${lines.join('\n')}\n` } }, calls: [['mixinsOf', 'k']] };
}

/** (iv) one module of n nested classes of five lines each, the module's own include on its last line: mixinsOf of the module and of each class. */
function growthNested(n: number): { model: Json; calls: unknown[] } {
  const lines: string[] = ['module Outer'];
  const nodes: Json[] = [];
  const calls: unknown[] = [];
  for (let i = 0; i < n; i++) {
    const s = lines.length + 1;
    lines.push(`  class N${i}`, '    include M', '    def m', '    end', '  end');
    nodes.push(node(`n${i}`, 'class', `Outer::N${i}`, 'lib/outer.rb', s, s + 4));
  }
  lines.push('  include Top', 'end');
  nodes.unshift(node('outer', 'module', 'Outer', 'lib/outer.rb', 1, lines.length));
  for (const x of nodes) calls.push(['mixinsOf', x.id]);
  return { model: { nodes, files: { 'lib/outer.rb': `${lines.join('\n')}\n` } }, calls };
}

describe.skipIf(!kernelBuilt)("Ruby's ancestry, the growth of the port's time", () => {
  // Each step of the port is judged on the least of three readings (a time under 5 ms counts as 5, where a
  // timer's noise would decide the ratio). A ratio at or over its bound is measured again, up to six times, the
  // two sizes of the step each time, and judged by the least. A port gone quadratic is not helped by that: its
  // least is still about sixteen times the step before at 4x, against a bound of ten.
  const measure = (make: (n: number) => { model: Json; calls: unknown[] }, sizes: number[], bound: number, shape: string): void => {
    const built = sizes.map((n) => make(n));
    const readings: number[][] = sizes.map(() => []);
    const time = (i: number): void => {
      readings[i]!.push(kernelTime(kernel(), built[i]!.model, built[i]!.calls));
    };
    const least = (xs: number[]): number => Math.min(...xs);
    const shown = (i: number): string => readings[i]!.map((x) => x.toFixed(2)).join(', ');
    for (let i = 0; i < sizes.length; i++) for (let k = 0; k < 3; k++) time(i);
    for (let i = 1; i < sizes.length; i++) {
      const ratio = (): number => least(readings[i]!) / Math.max(least(readings[i - 1]!), 5);
      for (let again = 0; again < 6 && ratio() >= bound; again++) {
        time(i - 1);
        time(i);
      }
      expect(ratio(), `${shape}: ${sizes[i - 1]} then ${sizes[i]}: ${shown(i - 1)} ms, then ${shown(i)} ms`).toBeLessThan(bound);
    }
  };

  it('classes: mixinsOf of every class of a file, at 500, 2,000 and 8,000: each step under ten times', () => {
    measure(growthClasses, [500, 2000, 8000], 10, 'classes');
  });

  it('includedDo: one class of 500, 2,000 and 8,000 included do lines with no end: each step under ten times', () => {
    measure(growthIncludedDo, [500, 2000, 8000], 10, 'includedDo');
  });

  it('nested: a module of 500, 2,000 and 8,000 nested classes: each step under ten times', () => {
    measure(growthNested, [500, 2000, 8000], 10, 'nested');
  });

  it('chain: a chain of 50, 100 and 200 modules, ancestry asked 2,000 times: each step under five times', () => {
    measure(growthChain, [50, 100, 200], 5, 'chain');
  });
});
