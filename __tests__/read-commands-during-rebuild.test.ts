/**
 * The CLI's read commands and the prompt hook while another process writes
 * the index (#2913). #2930 fixed `codegraph status`; these are the rest.
 *
 * Opened read-write, a command ran the writer's open-time repairs: during a
 * bulk load they recreated the secondary edge indexes the writer had dropped,
 * and the writer's next edge write failed with SQLITE_BUSY_SNAPSHOT
 * ("database is locked"). Every command that only reads now opens the index
 * read-only. The same commands must also answer from an index an older release
 * built, which they convert first.
 *
 * The CLI runs against the built binary, as the issue's reproduction did.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { toPreviousReleaseLayout } from './previous-release-index';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

function runCli(cwd: string, args: string[], stdin?: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    input: stdin,
    encoding: 'utf-8',
    timeout: 60_000,
    env: {
      ...process.env,
      CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1',
      CODEGRAPH_NO_RELAUNCH: '1', CODEGRAPH_WASM_RELAUNCHED: '1',
      CODEGRAPH_NO_PROMPT_HOOK: '0', CODEGRAPH_PROMPT_HOOK: '1',
      NO_COLOR: '1',
    },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

interface ReadCommand {
  name: string;
  args: string[];
  /** The prompt the hook is handed, for `prompt-hook`. */
  prompt?: string;
  answer: RegExp;
}

const READ_COMMANDS: ReadCommand[] = [
  { name: 'query', args: ['query', 'loadOrderState'], answer: /function\s+loadOrderState/ },
  { name: 'files', args: ['files', '--json'], answer: /"path": "src\/order\.ts"/ },
  { name: 'node', args: ['node', 'loadOrderState'], answer: /\*\*loadOrderState\*\* \(function\)/ },
  { name: 'callers', args: ['callers', 'loadOrderState'], answer: /getUserProfile/ },
  { name: 'callees', args: ['callees', 'getUserProfile'], answer: /loadOrderState/ },
  { name: 'impact', args: ['impact', 'loadOrderState'], answer: /getUserProfile/ },
  { name: 'implementations', args: ['implementations', 'OrderStateMachine'], answer: /Implementations of class OrderStateMachine/ },
  { name: 'context', args: ['context', 'getUserProfile', 'loadOrderState'], answer: /loadOrderState/ },
  { name: 'explore', args: ['explore', 'getUserProfile', 'loadOrderState'], answer: /src\/order\.ts/ },
  { name: 'affected', args: ['affected', 'src/order.ts'], answer: /src\/user\.test\.ts/ },
  { name: 'cycles', args: ['cycles'], answer: /No circular imports found/ },
  { name: 'prompt-hook', args: ['prompt-hook'], prompt: 'how does getUserProfile reach loadOrderState?', answer: /<codegraph_context[\s\S]*loadOrderState/ },
  { name: 'prompt-hook, segment tier', args: ['prompt-hook'], prompt: 'the order state machine keeps resetting', answer: /<codegraph_context[\s\S]*OrderStateMachine/ },
];

function run(dir: string, command: ReadCommand): { status: number | null; stdout: string; stderr: string } {
  const stdin = command.prompt === undefined ? undefined : JSON.stringify({ prompt: command.prompt, cwd: dir });
  return runCli(dir, command.args, stdin);
}

function writeProject(dir: string): void {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'order.ts'), [
    'export class OrderStateMachine {',
    '  advance(next: string): string { return next; }',
    '}',
    'export function loadOrderState(id: string): OrderStateMachine {',
    '  const machine = new OrderStateMachine();',
    '  machine.advance(id);',
    '  return machine;',
    '}',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'src', 'user.ts'), [
    "import { loadOrderState } from './order';",
    'export function getUserProfile(id: string) { return { id, order: loadOrderState(id) }; }',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'src', 'user.test.ts'), [
    "import { getUserProfile } from './user';",
    "export function profileTest() { return getUserProfile('1'); }",
    '',
  ].join('\n'));
}

const dbOf = (dir: string): string => path.join(dir, '.codegraph', 'codegraph.db');

/** The secondary indexes on `edges`, the ones a bulk load drops. */
function edgeIndexes(conn: DatabaseConnection): string[] {
  return (conn.getDb().prepare(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'edge_rows' AND sql NOT LIKE '%WHERE 0'"
  ).all() as Array<{ name: string }>).map((r) => r.name).sort();
}

function schemaVersion(dir: string): number | undefined {
  const conn = DatabaseConnection.open(dbOf(dir), { readOnly: true });
  try {
    return conn.getSchemaVersion()?.version;
  } finally {
    conn.close();
  }
}

describe('read commands while another process writes the index (#2913)', () => {
  let dir: string;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-read-rebuild-'));
    writeProject(dir);
    const cg = CodeGraph.initSync(dir);
    await cg.indexAll();
    cg.close();
  }, 60_000);

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** The locks the writer holds: a rebuild's (`codegraph index`), or a sync's index lock. */
  function holdLocks(kind: 'rebuild' | 'sync'): () => void {
    const dataDir = path.join(dir, '.codegraph');
    const files = kind === 'rebuild' ? ['rebuild.pid', 'writer.pid'] : ['codegraph.lock'];
    const content = kind === 'rebuild'
      ? JSON.stringify({ pid: process.pid, mode: 'rebuild', startedAt: Date.now(), ready: false })
      : String(process.pid);
    for (const file of files) fs.writeFileSync(path.join(dataDir, file), content);
    return () => { for (const file of files) fs.rmSync(path.join(dataDir, file), { force: true }); };
  }

  /**
   * The issue's interleaving: the writer drops the edge indexes for a bulk
   * load, reads its endpoints inside the edge transaction, the command runs in
   * another process, then the writer inserts.
   */
  async function insideWritersEdgeTransaction(
    locks: 'rebuild' | 'sync',
    edgeLine: number,
    observe: () => void,
  ): Promise<{ dropped: string[]; afterInsert: string[] }> {
    const writer = DatabaseConnection.open(dbOf(dir));
    const release = holdLocks(locks);
    try {
      const complete = edgeIndexes(writer);
      writer.beginBulkEdgeLoad();
      const dropped = edgeIndexes(writer);
      expect(dropped.length).toBeLessThan(complete.length);

      const db = writer.getDb();
      const ids = (db.prepare("SELECT id FROM nodes WHERE kind = 'function' ORDER BY name").all() as Array<{ id: string }>).map((r) => r.id);
      const edgeCount = (): number => (db.prepare('SELECT COUNT(*) AS n FROM edges').get() as { n: number }).n;
      const before = edgeCount();
      const queries = new QueryBuilder(db);
      // The endpoint read is private; hook it as the issue's reproduction did.
      const hooked = queries as unknown as { getExistingNodeIds: (ids: readonly string[]) => Set<string> };
      const readEndpoints = hooked.getExistingNodeIds.bind(queries);
      hooked.getExistingNodeIds = (endpointIds) => {
        const existing = readEndpoints(endpointIds);
        observe();
        return existing;
      };
      // Read-write, the command recreated the dropped indexes in between, and
      // this insert failed with SQLITE_BUSY_SNAPSHOT (517).
      expect(() => queries.insertEdges([{ source: ids[0]!, target: ids[1]!, kind: 'references', line: edgeLine }])).not.toThrow();
      expect(edgeCount()).toBe(before + 1);
      const afterInsert = edgeIndexes(writer);
      await writer.endBulkEdgeLoad();
      expect(edgeIndexes(writer)).toEqual(complete);
      return { dropped, afterInsert };
    } finally {
      release();
      writer.close();
    }
  }

  it.each(READ_COMMANDS.map((command, i) => [command.name, command, i] as const))(
    '%s answers inside the writer\'s bulk load without failing its next write',
    async (_name, command, i) => {
      // The hook keeps out of a rebuild altogether (below), so it meets a
      // sync's bulk load here; the commands meet the issue's rebuild.
      const locks = command.args[0] === 'prompt-hook' ? 'sync' : 'rebuild';
      let result: ReturnType<typeof run> | undefined;
      const { dropped, afterInsert } = await insideWritersEdgeTransaction(locks, 1000 + i, () => {
        result = run(dir, command);
      });
      expect(result?.status, result?.stderr).toBe(0);
      expect(result?.stdout).toMatch(command.answer);
      // Mid-rebuild, the answer comes from a graph still being built.
      if (locks === 'rebuild') expect(result?.stderr).toContain('An index rebuild ("codegraph index") is running in another process');
      // The command repaired nothing: the bulk load's indexes are still down.
      expect(afterInsert).toEqual(dropped);
    },
    60_000,
  );

  it('the prompt hook leaves an index alone while `codegraph index` rebuilds it', async () => {
    let result: ReturnType<typeof run> | undefined;
    const hook = READ_COMMANDS.find((c) => c.name === 'prompt-hook')!;
    await insideWritersEdgeTransaction('rebuild', 2000, () => {
      result = run(dir, hook);
    });
    // Silent, as on every path it cannot serve: the index is half-built until
    // the rebuild ends. Once it has, the hook answers again.
    expect(result?.status, result?.stderr).toBe(0);
    expect(result?.stdout).toBe('');
    expect(run(dir, hook).stdout).toMatch(hook.answer);
  }, 60_000);
});

describe('read commands on an index an older release built (#2913)', () => {
  let base: string;
  const copies: string[] = [];

  beforeAll(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-read-legacy-'));
    writeProject(base);
    const cg = CodeGraph.initSync(base);
    await cg.indexAll();
    cg.close();
  }, 60_000);

  afterAll(() => {
    for (const copy of [base, ...copies]) fs.rmSync(copy, { recursive: true, force: true });
  });

  function legacyCopy(version: 15 | 7 | 4): string {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), `codegraph-read-v${version}-`));
    copies.push(copy);
    fs.cpSync(base, copy, { recursive: true });
    toPreviousReleaseLayout(dbOf(copy), version);
    return copy;
  }

  // Schema 4, the oldest a release wrote, has no name segments (v6) or return
  // types (v5) either; 7 has no reference status (v8), generated-file flag (v9)
  // or synthesis inputs (v10); 15 has no object members (v17). No query
  // reads either index as it is, so a command converts it first; the prompt
  // hook leaves it alone.
  it.each(READ_COMMANDS.flatMap((command) => ([15, 7, 4] as const).map((version) => [command.name, version, command] as const)))(
    '%s meets a schema-%i index',
    (_name, version, command) => {
      const copy = legacyCopy(version);
      const result = run(copy, command);
      expect(result.status, result.stderr).toBe(0);
      if (command.prompt === undefined) {
        expect(result.stdout).toMatch(command.answer);
        expect(schemaVersion(copy)).toBe(schemaVersion(base));
      } else {
        expect(result.stdout).toBe('');
        expect(schemaVersion(copy)).toBe(version);
      }
    },
    60_000,
  );
});

describe('the prompt hook fills an empty segment vocabulary under the index lock (#1142, #2913)', () => {
  let dir: string;
  const segmentTier = READ_COMMANDS.find((c) => c.name === 'prompt-hook, segment tier')!;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-read-vocab-'));
    writeProject(dir);
    const cg = CodeGraph.initSync(dir);
    await cg.indexAll();
    cg.close();
    const conn = DatabaseConnection.open(dbOf(dir));
    try {
      conn.getDb().exec('DELETE FROM name_segment_vocab');
    } finally {
      conn.close();
    }
  }, 60_000);

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function vocabRows(): number {
    const conn = DatabaseConnection.open(dbOf(dir), { readOnly: true });
    try {
      return (conn.getDb().prepare('SELECT COUNT(*) AS n FROM name_segment_vocab').get() as { n: number }).n;
    } finally {
      conn.close();
    }
  }

  it('writes nothing while an index or sync holds the lock', () => {
    const lock = path.join(dir, '.codegraph', 'codegraph.lock');
    fs.writeFileSync(lock, String(process.pid));
    try {
      const result = run(dir, segmentTier);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe('');
      expect(vocabRows()).toBe(0);
    } finally {
      fs.rmSync(lock, { force: true });
    }
  }, 60_000);

  it('fills it once the lock is free, and answers from it', () => {
    const result = run(dir, segmentTier);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(segmentTier.answer);
    expect(vocabRows()).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(dir, '.codegraph', 'codegraph.lock'))).toBe(false);
  }, 60_000);
});
