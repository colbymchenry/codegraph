/**
 * A Rust `use` whose path starts with the name it brings in — rustfmt's
 * import-sorting test `tests/source/imports/imports_granularity_crate.rs`
 * writes `use a::{c,d,b};`, `use a::{d, e, b, a, f};`, `use g::a;`,
 * `use h::{a};` — looks that name up through itself: the module `a` is
 * whatever the `use`s binding `a` walk to, and each of them starts with `a`.
 * The lookup followed every such `use` again at every step down to its depth
 * cut, so the work was the number of those `use`s to the eighth power, and
 * indexing rustfmt never ended.
 *
 * Each shape below is one way to start that loop: a name, two names passing
 * each other on, a glob beside it, an inline module, a path through `self::`,
 * `crate::` or `super::`, a `#[cfg]` pair of `#[path]` files or of `use`s,
 * a ring of renames. At three lines each they index as they did before the
 * fix, to the edge; at two hundred they index at all, and build the same graph
 * the small ones do, one line at a time.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph | undefined;

afterEach(() => {
  cg?.close();
  cg = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = '';
});

const MANIFEST = '[package]\nname = "repro"\nversion = "0.1.0"\nedition = "2021"\n';
const OTHER = 'pub fn a() {}\npub fn b() {}\n';
/** Lines enough that the loop could not finish: eight `use a::a;` took 22 s before the fix, and each line more nearly tripled it. */
const LARGE = 200;
/** What a large shape is given; the fixed lookups take well under a second. */
const LARGE_TIMEOUT_MS = 20_000;

async function index(files: Record<string, string>, manifest = true): Promise<void> {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rust-use-self-'));
  for (const [rel, text] of Object.entries(manifest ? { 'Cargo.toml': MANIFEST, ...files } : files)) {
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text);
  }
  cg = await CodeGraph.init(root, { index: true });
}

interface Graph {
  /** `calls` edges, `<file>:<qualified name> -> <file>:<qualified name>`. */
  calls: string[];
  /** `imports` edges, `<file>:<line> -> <file>:<qualified name>`. */
  imports: string[];
  /** Unresolved references, `<file>:<line>:<name>`. */
  refs: string[];
}

/** The graph as the database holds it: every call, import edge and unresolved reference. */
function graphOf(): Graph {
  cg?.close();
  cg = undefined;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(path.join(root, '.codegraph', 'codegraph.db'), { readOnly: true });
  try {
    const label = (file: unknown, name: unknown, kind: unknown): string => `${file}:${kind === 'file' ? '' : name}`;
    const edges = db.prepare(`SELECT e.kind, e.line, s.file_path AS sf, s.qualified_name AS sn, s.kind AS sk,
        t.file_path AS tf, t.qualified_name AS tn, t.kind AS tk
      FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target`).all();
    const calls = edges.filter((e) => e.kind === 'calls').map((e) => `${label(e.sf, e.sn, e.sk)} -> ${label(e.tf, e.tn, e.tk)}`);
    const imports = edges.filter((e) => e.kind === 'imports').map((e) => `${e.sf}:${e.line} -> ${label(e.tf, e.tn, e.tk)}`);
    const refs = db.prepare('SELECT file_path, line, reference_name FROM unresolved_refs').all()
      .map((r) => `${r.file_path}:${r.line}:${r.reference_name}`);
    return { calls: calls.sort(), imports: imports.sort(), refs: refs.sort() };
  } finally {
    db.close();
  }
}

const lines = (from: number, to: number, step = 1): number[] => {
  const out: number[] = [];
  for (let i = from; i <= to; i += step) out.push(i);
  return out;
};
const sorted = (g: Graph): Graph => ({ calls: [...g.calls].sort(), imports: [...g.imports].sort(), refs: [...g.refs].sort() });

interface Shape {
  files(n: number): Record<string, string>;
  /** The graph main built for n = 1, 2, 3 (each compared there with scripts/dump-graph.mjs), for any n. */
  graph(n: number): Graph;
}

const LIB = 'src/lib.rs';
const callsA = [`${LIB}:f -> src/other.rs:a`];

const SHAPES: Record<string, Shape> = {
  'n `use a::a;`': {
    files: (n) => ({ [LIB]: `${'use a::a;\n'.repeat(n)}\npub fn f() { a(); }\n`, 'src/other.rs': OTHER }),
    graph: (n) => ({
      calls: callsA,
      imports: lines(1, n).map((l) => `${LIB}:${l} -> src/other.rs:a`),
      refs: lines(1, n).map((l) => `${LIB}:${l}:a::a`),
    }),
  },
  'two names passing each other on (`use a::b; use b::a;`)': {
    files: (n) => ({ [LIB]: `${'use a::b;\nuse b::a;\n'.repeat(n)}\npub fn f() { a(); }\n`, 'src/other.rs': OTHER }),
    graph: (n) => ({
      calls: callsA,
      imports: [
        ...lines(1, 2 * n, 2).map((l) => `${LIB}:${l} -> src/other.rs:a`),
        ...lines(2, 2 * n, 2).map((l) => `${LIB}:${l} -> src/other.rs:b`),
      ],
      refs: [...lines(1, 2 * n, 2).map((l) => `${LIB}:${l}:a::b`), ...lines(2, 2 * n, 2).map((l) => `${LIB}:${l}:b::a`)],
    }),
  },
  'a glob beside each (`use a::*; use a::a;`)': {
    files: (n) => ({ [LIB]: `${'use a::*;\nuse a::a;\n'.repeat(n)}\npub fn f() { a(); }\n`, 'src/other.rs': OTHER }),
    graph: (n) => ({
      calls: callsA,
      imports: lines(2, 2 * n, 2).map((l) => `${LIB}:${l} -> src/other.rs:a`),
      refs: lines(2, 2 * n, 2).map((l) => `${LIB}:${l}:a::a`),
    }),
  },
  'a pub glob beside each (`pub use a::*; pub use a::a;`)': {
    files: (n) => ({ [LIB]: `${'pub use a::*;\npub use a::a;\n'.repeat(n)}\npub fn f() { a(); }\n`, 'src/other.rs': OTHER }),
    graph: (n) => ({
      calls: callsA,
      imports: lines(2, 2 * n, 2).map((l) => `${LIB}:${l} -> src/other.rs:a`),
      refs: lines(2, 2 * n, 2).map((l) => `${LIB}:${l}:a::a`),
    }),
  },
  'inside an inline `mod m { … }`': {
    files: (n) => ({ [LIB]: `pub mod m {\n${'    use a::a;\n'.repeat(n)}\n    pub fn f() { a(); }\n}\n`, 'src/other.rs': OTHER }),
    graph: (n) => ({
      calls: callsA,
      imports: lines(2, n + 1).map((l) => `${LIB}:${l} -> src/other.rs:a`),
      refs: lines(2, n + 1).map((l) => `${LIB}:${l}:a::a`),
    }),
  },
  'through `self::` (`use self::a::a;`)': {
    files: (n) => ({ [LIB]: `${'use self::a::a;\n'.repeat(n)}\npub fn f() { a(); }\n`, 'src/other.rs': OTHER }),
    graph: (n) => ({
      calls: callsA,
      imports: [],
      refs: [...lines(1, n).map((l) => `${LIB}:${l}:self`), ...lines(1, n).map((l) => `${LIB}:${l}:self::a::a`)],
    }),
  },
  'through `crate::` (`use crate::a::a;`)': {
    files: (n) => ({ [LIB]: `${'use crate::a::a;\n'.repeat(n)}\npub fn f() { a(); }\n`, 'src/other.rs': OTHER }),
    graph: (n) => ({
      calls: callsA,
      imports: [],
      refs: [...lines(1, n).map((l) => `${LIB}:${l}:crate`), ...lines(1, n).map((l) => `${LIB}:${l}:crate::a::a`)],
    }),
  },
  'through `super::` from an inline module (`use super::m::a::b; use super::m::a;`)': {
    files: (n) => ({
      [LIB]: `pub mod m {\n${'    use super::m::a::b;\n    use super::m::a;\n'.repeat(n)}\n    pub fn f() { b(); }\n}\n`,
      'src/other.rs': OTHER,
    }),
    graph: (n) => ({
      calls: [`${LIB}:f -> src/other.rs:b`],
      imports: [],
      refs: [
        ...lines(2, 2 * n + 1).map((l) => `${LIB}:${l}:super`),
        ...lines(3, 2 * n + 1, 2).map((l) => `${LIB}:${l}:super::m::a`),
        ...lines(2, 2 * n, 2).map((l) => `${LIB}:${l}:super::m::a::b`),
      ],
    }),
  },
  'a `#[cfg]` pair of `#[path]` files that pass the name back through the pair': {
    files: (n) => {
      const body = `${'use super::imp::a;\n'.repeat(n)}use super::imp::a::b;\npub fn f() { b(); }\n`;
      return {
        [LIB]: '#[cfg(unix)]\n#[path = "u.rs"]\nmod imp;\n#[cfg(not(unix))]\n#[path = "w.rs"]\nmod imp;\n',
        'src/u.rs': body,
        'src/w.rs': body,
        'src/other.rs': OTHER,
      };
    },
    graph: (n) => ({
      calls: ['src/u.rs:f -> src/other.rs:b', 'src/w.rs:f -> src/other.rs:b'],
      imports: [],
      refs: ['src/u.rs', 'src/w.rs'].flatMap((file) => [
        ...lines(1, n + 1).map((l) => `${file}:${l}:super`),
        ...lines(1, n).map((l) => `${file}:${l}:super::imp::a`),
        `${file}:${n + 1}:super::imp::a::b`,
      ]),
    }),
  },
  'a `#[cfg]` pair of `use a::a;`': {
    files: (n) => ({
      [LIB]: `${'#[cfg(unix)]\nuse a::a;\n#[cfg(not(unix))]\nuse a::a;\n'.repeat(n)}\npub fn f() { a(); }\n`,
      'src/other.rs': OTHER,
    }),
    graph: (n) => ({
      calls: callsA,
      imports: lines(2, 4 * n, 2).map((l) => `${LIB}:${l} -> src/other.rs:a`),
      refs: lines(2, 4 * n, 2).map((l) => `${LIB}:${l}:a::a`),
    }),
  },
  'a ring of renames (`pub use x as y; pub use y as x;`)': {
    files: (n) => ({ [LIB]: `${'pub use x as y;\npub use y as x;\n'.repeat(n)}use x::a;\npub fn f() { a(); }\n`, 'src/other.rs': OTHER }),
    graph: (n) => ({ calls: callsA, imports: [], refs: [`${LIB}:${2 * n + 1}:x`, `${LIB}:${2 * n + 1}:x::a`] }),
  },
};

describe('Rust: a use whose path starts with the name it brings in', () => {
  for (const [name, shape] of Object.entries(SHAPES)) {
    it(`${name}: n = 1, 2, 3 build the graph they built before`, async () => {
      for (const n of [1, 2, 3]) {
        await index(shape.files(n));
        expect(graphOf(), `n = ${n}`).toEqual(sorted(shape.graph(n)));
        fs.rmSync(root, { recursive: true, force: true });
        root = '';
      }
    }, 60_000);

    it(`${name}: ${LARGE} lines index, one line at a time`, async () => {
      await index(shape.files(LARGE));
      expect(graphOf()).toEqual(sorted(shape.graph(LARGE)));
    }, LARGE_TIMEOUT_MS);
  }

  it("rustfmt's imports_granularity_crate.rs on its own indexes (it never finished)", async () => {
    // The `use`s of that file that name `a`, `b`, `g`, `h`, `k`, `l` through paths that start with them.
    const file = [
      'use a::{c,d,b};',
      'use a::{d, e, b, a, f};',
      'use a::{f, g, c};',
      '#[doc(hidden)]',
      'use a::b;',
      'use a::c;',
      'use a::d;',
      'use a::{c, d, e};',
      'use foo::{a, b, c};',
      'use a::{b::{c::*}};',
      'use a::{b::{c::d}};',
      'use f::{self, b};',
      'use g::a;',
      'use g::{self, b};',
      'use h::{a};',
      'use i::a::{self};',
      'use {k::{a, b}, l::{a, b}};',
      'use b::{f::g, h::{i, j}};',
      'use b::u::{a, b};',
      'use b::t::{a, b};',
      '',
    ].join('\n');
    await index({ 'imports_granularity_crate.rs': file }, false);
    const graph = graphOf();
    // No item in the project is named by any of them: every one stays unresolved, nothing is linked.
    expect(graph.calls).toEqual([]);
    expect(graph.imports).toEqual([]);
    expect(graph.refs).toContain('imports_granularity_crate.rs:2:a');
    expect(graph.refs).toContain('imports_granularity_crate.rs:13:g::a');
    expect(graph.refs).toContain('imports_granularity_crate.rs:15:h::a');
  }, LARGE_TIMEOUT_MS);
});
