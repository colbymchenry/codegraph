/**
 * A first index that is looked at as it starts.
 *
 * The first index of a fresh project leaves WAL for an in-memory journal, for
 * speed. SQLite refuses that, at once and without the busy wait, while any other
 * connection has the file open: a server or `codegraph status` checking whether
 * the project is indexed is enough. The main connection stayed in WAL then, but
 * the store worker was still told to make the same switch. It was refused because
 * of the main connection itself, and the build failed with "store worker:
 * database is locked" and left an empty index.
 *
 * Runs the compiled engine, in a child process: only that has the store worker.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import { DatabaseSync } from 'node:sqlite';
import * as os from 'os';
import * as path from 'path';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';

const DIST = path.resolve(__dirname, '../dist');
const HOLD_INDEX = path.resolve(__dirname, 'fixtures/hold-index.cjs');
const FILES = 12;

/** What another connection does as the build leaves WAL. */
type Other =
  | 'nothing'
  /** Opens the file read-only, as the check for an index does, and closes it once the switch was tried. */
  | 'looks'
  /** The same look, still open when the build ends. */
  | 'keeps looking'
  /** Comes just after the switch, opens the file to write and puts it back in WAL. */
  | 'returns it to WAL';

interface Report {
  /** The build's error, or null. */
  failed: string | null;
  success?: boolean;
  /** Whether the main connection's switch was refused. */
  refused: boolean;
  /** What the other connection did, once it had done it: null if it never came. */
  other: Other | null;
  /** The main connection's journal mode, once for each phase of the build. */
  modes: string[];
  /** `PRAGMA synchronous` once the build is over (1 is NORMAL). */
  synchronous: number;
}

const script = `
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const [dist, dir, other] = process.argv.slice(1);
const { default: CodeGraph } = require(path.join(dist, 'index.js'));
const cg = CodeGraph.initSync(dir);
const db = cg.db.getDb();
const file = cg.db.getPath();
const report = { failed: null, refused: false, other: null, modes: [] };
let look = null;
const pragma = db.pragma.bind(db);
db.pragma = (text, options) => {
  if (text !== 'journal_mode = MEMORY') return pragma(text, options);
  if (other === 'looks' || other === 'keeps looking') {
    look = new DatabaseSync(file, { readOnly: true });
    look.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'nodes'").get();
    report.other = other;
  }
  try {
    return pragma(text, options);
  } catch (err) {
    report.refused = true;
    throw err;
  } finally {
    if (other === 'looks') { look.close(); look = null; }
    if (other === 'returns it to WAL') {
      const writer = new DatabaseSync(file);
      writer.exec('PRAGMA journal_mode = WAL');
      writer.close();
      report.other = other;
    }
  }
};
let phase = null;
cg.indexAll({ onProgress: (p) => {
  if (p.phase === phase) return;
  phase = p.phase;
  report.modes.push(cg.db.getJournalMode());
} }).then(
  (result) => { report.success = result.success; },
  (err) => { report.failed = err.message; },
).finally(() => {
  report.synchronous = pragma('synchronous', { simple: true });
  look?.close();
  cg.close();
  process.stdout.write(JSON.stringify(report));
});
`;

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-first-index-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

function writeProject(name: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  for (let i = 0; i < FILES; i++) {
    fs.writeFileSync(path.join(dir, `f${i}.ts`),
      `import { g${(i + 1) % FILES} } from './f${(i + 1) % FILES}';\n` +
      `export function f${i}() { return g${(i + 1) % FILES}(); }\nexport function g${i}() { return ${i}; }\n`);
  }
  return dir;
}

/** What a build left on disk: the graph's size, its state, and the file's journal mode. */
function left(dir: string) {
  const db = new DatabaseSync(path.join(dir, '.codegraph', 'codegraph.db'), { readOnly: true });
  const one = (sql: string) => Object.values(db.prepare(sql).get() ?? {})[0];
  try {
    return {
      nodes: one('SELECT count(*) FROM nodes'),
      edges: one('SELECT count(*) FROM edges'),
      calls: one("SELECT count(*) FROM edges WHERE kind = 'calls'"),
      state: one("SELECT value FROM project_metadata WHERE key = 'index_state'"),
      journal: one('PRAGMA journal_mode'),
      integrity: one('PRAGMA integrity_check'),
    };
  } finally {
    db.close();
  }
}

function firstIndex(name: string, other: Other) {
  const dir = writeProject(name);
  const child = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, '-e', script, DIST, dir, other], {
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, CODEGRAPH_TELEMETRY: '0' },
  });
  expect(child.stdout, `no report: ${child.stderr}`).toMatch(/^\{/);
  return { report: JSON.parse(child.stdout) as Report, left: left(dir) };
}

describe('a first index another connection looks at as it starts', () => {
  it('leaves WAL for the build when nobody else has the file open, and returns to it', () => {
    const { report, left } = firstIndex('alone', 'nothing');
    expect(report).toMatchObject({ failed: null, success: true, refused: false, synchronous: 1 });
    expect(report.modes.length).toBeGreaterThan(1);
    expect(new Set(report.modes)).toEqual(new Set(['memory']));
    expect(left).toMatchObject({ calls: FILES, state: 'complete', journal: 'wal', integrity: 'ok' });
  }, 90_000);

  it.each(['looks', 'keeps looking'] as const)('builds the whole graph in WAL when another connection %s', (other) => {
    const undisturbed = firstIndex('alone', 'nothing');
    const { report, left } = firstIndex('looked-at', other);
    // Soft: a build that fails is one fault, the graph it leaves another.
    expect.soft(report).toMatchObject({ failed: null, success: true, other, refused: true, synchronous: 1 });
    expect.soft(new Set(report.modes)).toEqual(new Set(['wal']));
    expect.soft(left).toEqual(undisturbed.left);
  }, 150_000);

  it('builds the whole graph when the file is back in WAL before the store worker opens it', () => {
    const undisturbed = firstIndex('alone', 'nothing');
    const { report, left } = firstIndex('returned', 'returns it to WAL');
    expect.soft(report).toMatchObject({ failed: null, success: true, other: 'returns it to WAL', refused: false, synchronous: 1 });
    expect.soft(left).toEqual(undisturbed.left);
  }, 150_000);

  it('`codegraph init` finishes while another process has the database open', async () => {
    const undisturbed = firstIndex('alone', 'nothing');
    const dir = writeProject('cli');
    const hold = path.join(root, 'hold');
    const init = spawn(process.execPath,
      [...WASM_RUNTIME_FLAGS, '--require', HOLD_INDEX, path.join(DIST, 'bin/codegraph.js'), 'init', '--yes'],
      { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, CODEGRAPH_TELEMETRY: '0', CG_TEST_HOLD: hold, CG_TEST_HOLD_AT: 'start' } });
    let output = '';
    init.stdout.on('data', (b) => { output += b; });
    init.stderr.on('data', (b) => { output += b; });
    const exited = new Promise<number | null>((resolve) => init.once('close', resolve));
    let look: DatabaseSync | null = null;
    try {
      for (const end = Date.now() + 40_000; !fs.existsSync(`${hold}.held`);) {
        if (Date.now() > end || init.exitCode !== null) throw new Error(`init never began to index: ${output}`);
        await new Promise((r) => setTimeout(r, 25));
      }
      look = new DatabaseSync(path.join(dir, '.codegraph', 'codegraph.db'), { readOnly: true });
      look.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'nodes'").get();
      fs.writeFileSync(`${hold}.go`, '');
      const exitCode = await exited;
      expect.soft(exitCode, output).toBe(0);
    } finally {
      fs.writeFileSync(`${hold}.go`, '');
      look?.close();
      await exited;
    }
    expect.soft(left(dir)).toEqual(undisturbed.left);
  }, 150_000);
});
