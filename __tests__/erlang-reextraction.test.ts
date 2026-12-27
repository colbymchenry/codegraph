/**
 * Reading one Erlang path again in the same process gives what a first read
 * of that text gives (checklist Q1, docs/design/erlang-kernel-port-checklist.md).
 *
 * The reference's Erlang hooks keep two facts per file: the module's export
 * set (read once per file, not once per function) and the last function made
 * (so a following clause of the same name and arity joins it). They used to
 * live in module state keyed by the file's path alone, and so outlived the
 * extraction: a long-lived server re-syncing an edited file got the previous
 * read's export set, and a one-function module lost its function, its calls
 * left on an id that was in no result. Now they belong to one extraction.
 *
 * Every test reads with the reference forced (CODEGRAPH_KERNEL=0, restored
 * after each test), on paths no other test uses, so that the FIRST read of
 * each path here is a fresh read on any build and can serve as the expected
 * answer. A second block edits and syncs a project twice on one CodeGraph
 * object, the product path. The last block runs the same reads through the
 * native kernel, which keeps no state between calls, and asks for the same
 * results.
 *
 * Every text is built with '\n' joins, never a multi-line literal, so a CRLF
 * checkout reads the same bytes.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { tryKernelExtract, resetKernelForTests } from '../src/extraction/kernel';
import type { ExtractionResult } from '../src/types';

const KERNEL_PATH = path.join(
  __dirname,
  '..',
  'codegraph-kernel',
  'prebuilds',
  `${process.platform}-${process.arch}`,
  'codegraph-kernel.node'
);
const kernelBuilt = fs.existsSync(KERNEL_PATH);

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

const lines = (...ls: string[]): string => ls.join('\n') + '\n';

/** Full objects, key order normalized, row order kept; updatedAt is a clock. */
function canon(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[] } {
  const s = (o: object): string => JSON.stringify(o, Object.keys(o).sort());
  return {
    nodes: result.nodes.map(({ updatedAt: _u, ...n }) => s(n)),
    edges: result.edges.map(s),
    refs: result.unresolvedReferences.map(s),
  };
}

function expectSame(actual: ExtractionResult, expected: ExtractionResult, what: string): void {
  const a = canon(actual);
  const e = canon(expected);
  expect(a.nodes, `${what}: nodes`).toEqual(e.nodes);
  expect(a.edges, `${what}: edges`).toEqual(e.edges);
  expect(a.refs, `${what}: unresolved references`).toEqual(e.refs);
}

/** Every edge and reference starts at a node of the same result. */
function expectNoDanglingSources(result: ExtractionResult, what: string): void {
  const ids = new Set(result.nodes.map((n) => n.id));
  const danglingRefs = result.unresolvedReferences
    .filter((r) => !ids.has(r.fromNodeId))
    .map((r) => `${r.referenceKind} ${r.referenceName} from ${r.fromNodeId}`);
  expect(danglingRefs, `${what}: references from a node not in the result`).toEqual([]);
  const danglingEdges = result.edges
    .filter((e) => !ids.has(e.source) || !ids.has(e.target))
    .map((e) => `${e.kind} ${e.source} -> ${e.target}`);
  expect(danglingEdges, `${what}: edges on a node not in the result`).toEqual([]);
}

const functions = (r: ExtractionResult) => r.nodes.filter((n) => n.kind === 'function');
const exportFlags = (r: ExtractionResult): string[] =>
  functions(r).map((n) => `${n.qualifiedName} ${n.isExported ? 'exported' : 'private'}`);

// --- The texts and the read sequences, shared by the reference and kernel blocks. ---

const ONE_FN = lines('-module(one).', '-export([f/1]).', 'f(A) ->', '    g(A).');

const EXPORTS_V1 = lines('-module(ex).', '-export([f/1]).', 'f(A) -> g(A).', 'h() -> ok.');
const EXPORTS_V2 = lines('-module(ex).', '-export([h/0]).', 'f(A) -> g(A).', 'h() -> ok.');

const ALL_V1 = lines('-module(all).', '-compile(export_all).', 'f(A) -> g(A).', 'h() -> ok.');
const ALL_V2 = lines('-module(all).', 'f(A) -> g(A).', 'h() -> ok.');

// A header with no function: reading it between two reads of a module used to
// leave the module's facts in place, the memos being replaced only by a file
// that makes a function.
const ALT_A = lines('-module(alt).', '-export([f/1]).', 'f(A) ->', '    g(A).');
const ALT_B = lines('-record(rec, {a, b}).', '-define(X, 1).');

// The last function of the first version (f/1) is the first function of the
// second, with another body and span.
const LAST_V1 = lines('-module(last).', '-export([f/1]).', 'g() -> ok.', 'f(X) ->', '    a(X).');
const LAST_V2 = lines(
  '-module(last).',
  '-export([f/1]).',
  'f(X) ->',
  '    b(X),',
  '    c(X).',
  'g() -> ok.'
);

type Read = [filePath: string, source: string];

const SEQUENCES: Record<string, Read[]> = {
  'one-function module read twice': [
    ['src/reread_one.erl', ONE_FN],
    ['src/reread_one.erl', ONE_FN],
  ],
  'export list edited': [
    ['src/reread_ex.erl', EXPORTS_V1],
    ['src/reread_ex.erl', EXPORTS_V2],
  ],
  'export_all removed': [
    ['src/reread_all.erl', ALL_V1],
    ['src/reread_all.erl', ALL_V2],
  ],
  'two paths alternating': [
    ['src/reread_alt.erl', ALT_A],
    ['include/reread_alt.hrl', ALT_B],
    ['src/reread_alt.erl', ALT_A],
    ['include/reread_alt.hrl', ALT_B],
  ],
  'first function named as the last one before': [
    ['src/reread_last.erl', LAST_V1],
    ['src/reread_last.erl', LAST_V2],
  ],
};

describe('Erlang: a path read again gives what a first read gives (reference)', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['erlang']);
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    process.env.CODEGRAPH_KERNEL = '0';
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  const read = ([filePath, source]: Read): ExtractionResult => extractFromSource(filePath, source, 'erlang');

  it('a one-function module read twice keeps its function and the calls on it', () => {
    const [first, second] = SEQUENCES['one-function module read twice']!.map(read);
    expect(functions(first!).map((n) => n.qualifiedName), 'first read: functions').toEqual(['one::f/1']);
    expectSame(second!, first!, 'second read against the first');
    const f = functions(second!);
    expect(f.map((n) => n.qualifiedName), 'second read: function f/1 is there').toEqual(['one::f/1']);
    expect(
      second!.unresolvedReferences.filter((r) => r.referenceKind === 'calls').map((r) => [r.referenceName, r.fromNodeId]),
      'second read: the call g/1 starts at f/1'
    ).toEqual([['g/1', f[0]!.id]]);
    expectNoDanglingSources(second!, 'second read');
  });

  it('an edited export list sets the exported flags of the second read', () => {
    const [first, second] = SEQUENCES['export list edited']!.map(read);
    expect(exportFlags(first!), 'first read').toEqual(['ex::f/1 exported', 'ex::h/0 private']);
    expect(exportFlags(second!), 'second read: the edited export list').toEqual(['ex::f/1 private', 'ex::h/0 exported']);
    expectNoDanglingSources(second!, 'second read');
  });

  it('removing -compile(export_all) leaves nothing exported', () => {
    const [first, second] = SEQUENCES['export_all removed']!.map(read);
    expect(exportFlags(first!), 'first read').toEqual(['all::f/1 exported', 'all::h/0 exported']);
    expect(exportFlags(second!), 'second read: export_all gone').toEqual(['all::f/1 private', 'all::h/0 private']);
  });

  it('two paths read in turn each give what their first read gave', () => {
    const [a1, b1, a2, b2] = SEQUENCES['two paths alternating']!.map(read);
    expect(functions(a1!).map((n) => n.qualifiedName), 'first read of the module').toEqual(['alt::f/1']);
    expectSame(a2!, a1!, 'module read again after the header');
    expectSame(b2!, b1!, 'header read again after the module');
    expectNoDanglingSources(a2!, 'module read again');
  });

  it("a first function named as the previous read's last one is a function of its own", () => {
    const [first, second] = SEQUENCES['first function named as the last one before']!.map(read);
    expect(
      functions(first!).map((n) => `${n.qualifiedName} ${n.startLine}-${n.endLine}`),
      'first read: functions and spans'
    ).toEqual(['last::g/0 3-3', 'last::f/1 4-5']);
    const f = functions(second!);
    expect(
      f.map((n) => `${n.qualifiedName} ${n.startLine}-${n.endLine}`),
      'second read: f/1 is its own node with its own span'
    ).toEqual(['last::f/1 3-5', 'last::g/0 6-6']);
    expect(
      second!.unresolvedReferences.filter((r) => r.referenceKind === 'calls').map((r) => [r.referenceName, r.fromNodeId]),
      'second read: the calls of f/1 start at f/1'
    ).toEqual([
      ['b/1', f[0]!.id],
      ['c/1', f[0]!.id],
    ]);
    expectNoDanglingSources(second!, 'second read');
  });
});

describe('Erlang: an edited module synced twice on one CodeGraph (reference)', () => {
  let dir: string;
  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    process.env.CODEGRAPH_KERNEL = '0';
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'erlang-reextraction-'));
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // What a long-lived server does with a file being edited. Before the fix the
  // first sync came out right and the second lost the function and its calls.
  it('a one-function module keeps its function and calls through two syncs', async () => {
    fs.mkdirSync(path.join(dir, 'src'));
    const file = path.join(dir, 'src', 'one.erl');
    fs.writeFileSync(file, lines('-module(one).', '-export([f/1]).', 'f(A) ->', '    g(A).'));
    const cg = await CodeGraph.init(dir, { silent: true });
    try {
      await cg.indexAll();
      const db = (cg as any).db.db;
      const read = (): string[] => [
        ...db
          .prepare("SELECT qualified_name q, is_exported x, start_line s, end_line e FROM nodes WHERE kind = 'function' ORDER BY start_line")
          .all()
          .map((r: any) => `${r.q} ${r.x ? 'exported' : 'private'} ${r.s}-${r.e}`),
        ...db
          .prepare('SELECT n.qualified_name q, u.reference_name r FROM unresolved_refs u LEFT JOIN nodes n ON n.id = u.from_node_id ORDER BY u.reference_name')
          .all()
          .map((r: any) => `${r.r} from ${r.q ?? 'a node not in the graph'}`),
      ];
      expect(read(), 'after the index').toEqual(['one::f/1 exported 3-4', 'g/1 from one::f/1']);

      fs.writeFileSync(file, lines('-module(one).', '-export([]).', 'f(A) ->', '    g(A),', '    h(A).'));
      await cg.sync();
      expect(read(), 'after the first sync').toEqual(['one::f/1 private 3-5', 'g/1 from one::f/1', 'h/1 from one::f/1']);

      fs.writeFileSync(file, lines('-module(one).', '-export([f/1]).', 'f(A) ->', '    k(A).'));
      await cg.sync();
      expect(read(), 'after the second sync').toEqual(['one::f/1 exported 3-4', 'k/1 from one::f/1']);
    } finally {
      cg.close();
    }
  });
});

describe.skipIf(!kernelBuilt)('Erlang: a path read again, the kernel against the reference', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['erlang']);
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    resetKernelForTests();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  for (const [name, reads] of Object.entries(SEQUENCES)) {
    it(`${name}: every read gives the kernel's result`, () => {
      // Paths of their own: the reference block above has read the others.
      const own = reads.map(([p, s]): Read => [p.replace(/reread_/, 'reread_k_'), s]);
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      delete process.env.CODEGRAPH_KERNEL;
      const viaKernel = own.map(([p, s]) => tryKernelExtract(p, s, 'erlang'));
      process.env.CODEGRAPH_KERNEL = '0';
      const viaReference = own.map(([p, s]) => extractFromSource(p, s, 'erlang'));
      own.forEach(([p], i) => {
        expect(viaKernel[i], `read ${i + 1} (${p}): kernel extraction failed`).not.toBeNull();
        expectSame(viaReference[i]!, viaKernel[i]!, `read ${i + 1} (${p}): reference against kernel`);
      });
    });
  }
});
