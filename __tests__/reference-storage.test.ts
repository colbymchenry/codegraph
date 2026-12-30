/**
 * Unresolved references keep the node's number and hold each name and file path
 * once; `unresolved_refs` stays readable with the columns it always had. A sync
 * that retries failed references finds the ones it did before, and a name or
 * path nothing refers to any more is removed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { runMigrations } from '../src/db/migrations';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import type { UnresolvedReference } from '../src/types';
import { toPreviousReleaseLayout } from './previous-release-index';

const DUMP = path.resolve(__dirname, '../scripts/dump-graph.mjs');

const PROJECT: Record<string, string> = {
  'src/app.ts': `
import { helper } from './missing-helper';
import store from './store';
import { render } from '@scope/ui';
import everything from '..';
export function run(client: any) {
  helper();
  store.get('a');
  store.fetch();
  store();
  render();
  client.later();
  notYet();
  notYet();
}
`,
  'src/pkg/other.ts': `
import store from '../store';
export function again(client: any) { store.get('b'); client.later(); notYet(); }
`,
  'src/view.ts': `
import { router } from './router';
export function go() { router.push('/a'); history.push('/b'); }
`,
};

const dirs: string[] = [];
const open: CodeGraph[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const cg of open.splice(0)) cg.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string> = PROJECT): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-refs-'));
  dirs.push(root);
  for (const [name, text] of Object.entries(files)) write(root, name, text);
  return root;
}

function write(root: string, name: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), text);
}

async function indexed(root: string): Promise<CodeGraph> {
  const cg = CodeGraph.initSync(root);
  open.push(cg);
  await cg.indexAll();
  return cg;
}

function close(cg: CodeGraph): void {
  open.splice(open.indexOf(cg), 1);
  cg.close();
}

function withDatabase<T>(root: string, fn: (db: SqliteDatabase) => T): T {
  const { db } = createDatabase(getDatabasePath(root));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function dump(root: string): string {
  return execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', DUMP, root], { encoding: 'utf8' });
}

/** Every reference the view shows, ids included. */
function viewRows(root: string): unknown[] {
  return withDatabase(root, (db) => db.prepare('SELECT * FROM unresolved_refs ORDER BY id').all());
}

/** What the lookup tables hold. */
function strings(root: string): { names: string[]; paths: string[] } {
  return withDatabase(root, (db) => ({
    names: (db.prepare('SELECT reference_name AS name FROM ref_names').all() as Array<{ name: string }>).map((r) => r.name),
    paths: (db.prepare('SELECT path FROM ref_paths').all() as Array<{ path: string }>).map((r) => r.path),
  }));
}

describe('unresolved references stored by number', () => {
  it('converts an index of the last release to the same references, ids included', async () => {
    const root = project();
    close(await indexed(root));
    const fresh = viewRows(root);
    const freshDump = dump(root);
    expect(fresh.length).toBeGreaterThan(20);

    toPreviousReleaseLayout(getDatabasePath(root));
    expect(viewRows(root)).toEqual(fresh);
    close(await CodeGraph.open(root).then((cg) => (open.push(cg), cg)));

    expect(viewRows(root)).toEqual(fresh);
    expect(dump(root)).toBe(freshDump);
    withDatabase(root, (db) => expect(db.pragma('foreign_key_check')).toBeFalsy());

    // Replaying the step on an index that already stores numbers changes nothing.
    withDatabase(root, (db) => {
      db.exec('DELETE FROM schema_versions WHERE version >= 18');
      runMigrations(db, 17);
    });
    expect(viewRows(root)).toEqual(fresh);

    // An id that went before the conversion is not given out again.
    withDatabase(root, (db) => db.prepare('DELETE FROM unresolved_refs WHERE id = (SELECT MAX(id) FROM unresolved_refs)').run());
    toPreviousReleaseLayout(getDatabasePath(root));
    const reopened = await CodeGraph.open(root);
    open.push(reopened);
    close(reopened);
    const highest = (fresh.at(-1) as { id: number }).id;
    const connection = DatabaseConnection.open(getDatabasePath(root));
    try {
      const queries = new QueryBuilder(connection.getDb());
      const from = (fresh[0] as { from_node_id: string }).from_node_id;
      queries.insertUnresolvedRef({ fromNodeId: from, referenceName: 'later', referenceKind: 'calls', line: 1, column: 0 });
      expect(queries.getUnresolvedByName('later').map((r) => r.rowId)).toEqual([highest + 1]);
    } finally {
      connection.close();
    }
  });

  it('gives a sync that edits, adds, deletes and renames files what a full rebuild gives', async () => {
    const root = project();
    const cg = await indexed(root);
    const edited = PROJECT['src/app.ts']!.replace('  notYet();\n}', '  notYet();\n  brandNew();\n}');
    const added = `import { helper } from './missing-helper';\nexport function third() { helper(); }\n`;
    write(root, 'src/app.ts', edited);
    write(root, 'src/added.ts', added);
    fs.rmSync(path.join(root, 'src/view.ts'));
    fs.renameSync(path.join(root, 'src/pkg/other.ts'), path.join(root, 'src/pkg/moved.ts'));
    await cg.sync();

    const fresh = project({ 'src/app.ts': edited, 'src/added.ts': added, 'src/pkg/moved.ts': PROJECT['src/pkg/other.ts']! });
    await indexed(fresh);
    expect(dump(root)).toBe(dump(fresh));
    const withoutIds = (dir: string) =>
      viewRows(dir).map((row) => JSON.stringify({ ...(row as object), id: undefined })).sort();
    expect(withoutIds(root)).toEqual(withoutIds(fresh));
    withDatabase(root, (db) => expect(db.pragma('foreign_key_check')).toBeFalsy());
  });

  it('removes a name and a path that a sync leaves no reference to', async () => {
    const root = project();
    const cg = await indexed(root);
    expect(strings(root).names).toContain('history.push');
    expect(strings(root).paths).toContain('src/view.ts');

    fs.rmSync(path.join(root, 'src/view.ts'));
    await cg.sync();

    expect(strings(root).names).not.toContain('history.push');
    expect(strings(root).paths).not.toContain('src/view.ts');
    expect(strings(root).names).toContain('notYet');
    close(cg);
    const rows = viewRows(root) as Array<{ reference_name: string; file_path: string }>;
    expect([...strings(root).names].sort()).toEqual([...new Set(rows.map((r) => r.reference_name))].sort());
    expect([...strings(root).paths].sort()).toEqual([...new Set(rows.map((r) => r.file_path))].sort());
  });

  it('checks for unused names and paths only after a sync that changed something', async () => {
    const root = project();
    const cg = await indexed(root);
    const prune = vi.spyOn(QueryBuilder.prototype, 'pruneReferenceStrings');
    await cg.sync();
    expect(prune).not.toHaveBeenCalled();
    fs.rmSync(path.join(root, 'src/view.ts'));
    await cg.sync();
    expect(prune).toHaveBeenCalledTimes(1);
  });

  it('removes the names and paths a killed sync left, at the next sync that changes something', async () => {
    const root = project();
    close(await indexed(root));
    withDatabase(root, (db) => {
      db.exec(`INSERT INTO ref_names (reference_name) VALUES ('leftByAKilledRun');
        INSERT INTO ref_paths (path) VALUES ('left/by-a-killed-run.ts')`);
    });

    const cg = CodeGraph.openSync(root);
    open.push(cg);
    write(root, 'src/added.ts', 'export function added() {}\n');
    await cg.sync();

    expect(strings(root).names).not.toContain('leftByAKilledRun');
    expect(strings(root).paths).not.toContain('left/by-a-killed-run.ts');
    expect(strings(root).names).toContain('notYet');
  });

  it('reads one node\'s references in the order they were written', async () => {
    const root = project({ 'src/reply.ts': 'export function reply(res: any) { res.status(201).json({}); }\n' });
    const cg = await indexed(root);
    const [fn] = cg.getNodesByName('reply');
    // Both begin at `res`: only the order written puts the outer call first.
    expect(cg.getUnresolvedReferencesFrom(fn!.id).map((r) => r.referenceName))
      .toEqual(['res.status().json', 'res.status']);
  });

  it('breaks a tie of position among failed references by the order written', async () => {
    const root = project({ 'src/reply.ts': 'export function reply(res: any) { res.status(201).json({}); }\n' });
    close(await indexed(root));
    const connection = DatabaseConnection.open(getDatabasePath(root));
    try {
      const refs = new QueryBuilder(connection.getDb()).getFailedReferencesByNames(['res.status', 'res.status().json'], 10);
      expect(refs.map((r) => r.referenceName)).toEqual(['res.status().json', 'res.status']);
    } finally {
      connection.close();
    }
  });

  it('stores a reference whose name and file path SQLite reads back changed', async () => {
    // An unpaired surrogate is stored as U+FFFD.
    const text = 'broken\ud800name';
    const root = project();
    const cg = await indexed(root);
    close(cg);
    const connection = DatabaseConnection.open(getDatabasePath(root));
    try {
      const queries = new QueryBuilder(connection.getDb());
      const from = 'file:src/view.ts';
      const ref = (referenceName: string): UnresolvedReference =>
        ({ fromNodeId: from, referenceName, referenceKind: 'calls', line: 1, column: 0, filePath: `${referenceName}.ts`, language: 'typescript' });

      queries.insertUnresolvedRefsBatch([ref(text), ref('plain')]);
      queries.insertParkedReferences([ref(text)], '[]');

      // What SQLite holds for the text, as the base layout stored it.
      const stored = text.toWellFormed();
      expect(queries.getUnresolvedByName(text).map((r) => [r.referenceName, r.filePath]))
        .toEqual([[stored, `${stored}.ts`], [stored, `${stored}.ts`]]);
      expect(queries.getUnresolvedByName('plain')).toHaveLength(1);
    } finally {
      connection.close();
    }
  });

  it('reports the failure that ended a transaction, not the rollback after it', async () => {
    const root = project();
    close(await indexed(root));
    withDatabase(root, (db) => {
      db.exec(`CREATE TEMP TABLE t(x);
        CREATE TEMP TRIGGER t_full BEFORE INSERT ON t BEGIN SELECT RAISE(ROLLBACK, 'the disk is full'); END`);
      expect(() => db.transaction(() => db.exec('INSERT INTO t VALUES (1)'))()).toThrow('the disk is full');
      expect(db.transaction(() => db.prepare('SELECT 1 AS n').get())()).toEqual({ n: 1 });
    });
  });

  it('refuses a write through the view from a connection without the guard function', async () => {
    const root = project();
    close(await indexed(root));
    const before = viewRows(root);
    const older = new DatabaseSync(getDatabasePath(root));
    try {
      for (const sql of [
        `INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col) VALUES ('file:src/app.ts', 'x', 'calls', 1, 0)`,
        `UPDATE unresolved_refs SET status = 'pending'`,
        'DELETE FROM unresolved_refs',
      ]) {
        expect(() => older.exec(sql), sql)
          .toThrow('no such function: this_index_needs_a_newer_codegraph_update_or_run_codegraph_index');
      }
    } finally {
      older.close();
    }
    expect(viewRows(root)).toEqual(before);
    // This version does not write through it either: an insert or update says so.
    withDatabase(root, (db) => {
      expect(() => db.exec(`UPDATE unresolved_refs SET status = 'pending'`)).toThrow(/newer version of CodeGraph/);
    });
    expect(viewRows(root)).toEqual(before);
  });

  it('finds the failed references to retry that it found before', async () => {
    const root = project();
    close(await indexed(root));
    const connection = DatabaseConnection.open(getDatabasePath(root));
    try {
      const q = new QueryBuilder(connection.getDb());
      const shown = (refs: UnresolvedReference[]) =>
        // In no order: which index the planner picks, and so the order, goes with its statistics.
        refs.map((r) => `${r.referenceName} ${r.filePath}:${r.line} ${r.referenceKind}`).sort();
      const names = ['helper', 'store', 'get', 'later', 'notYet', 'push', 'module:store', 'module:router', 'router'];
      const paths = ['missing-helper', 'store', 'ui', '@scope/ui', '..', 'router', './router'];
      expect({
        byName: shown(q.getRetryableFailedReferences(names)),
        crowded: shown(q.getRetryableFailedReferences(names, 2)),
        imports: shown(q.getRetryableFailedImports(paths, ['helper', 'everything', 'render', 'store'], 500, ['@scope/ui', './router'])),
        crowdedImports: shown(q.getRetryableFailedImports(['store'], [], 1, [], 500, (r) => r.filePath === 'src/app.ts')),
        scoped: q.getFailedScopedImports(),
        folders: shown(q.getFailedFolderImports()),
        navigations: q.getFailedCallsByTail(['get', 'later', 'push', 'fetch', 'store']).map((r) => `${r.referenceName} ${r.filePath}`).sort(),
        moduleKeys: q.getFailedModuleKeys(),
        among: [...q.getUnresolvedNamesAmong(['store', 'get', 'push', 'later', 'store.get', 'fetch', 'nothing'])].sort(),
        byTail: shown(q.getFailedReferencesByTail('notYet', ['imports'], 10).refs),
        byWholeName: shown(q.getFailedReferencesByNames(['store.get', 'notYet'], 10)),
        through: q.getFailedReferencesThrough('src/app.ts', ['./store'], ['client']),
      }).toEqual({
        among: ['fetch', 'get', 'later', 'push', 'store', 'store.get'],
        byName: [
          'helper src/app.ts:2 imports', './store src/app.ts:3 imports', 'store src/app.ts:3 imports',
          'helper src/app.ts:7 calls', 'store.get src/app.ts:8 calls', 'store.fetch src/app.ts:9 calls',
          'store src/app.ts:10 calls', 'client.later src/app.ts:12 calls', 'notYet src/app.ts:13 calls',
          'notYet src/app.ts:14 calls', '../store src/pkg/other.ts:2 imports', 'store src/pkg/other.ts:2 imports',
          'store.get src/pkg/other.ts:3 calls', 'client.later src/pkg/other.ts:3 calls', 'notYet src/pkg/other.ts:3 calls',
          './router src/view.ts:2 imports', 'router src/view.ts:2 imports', 'router.push src/view.ts:3 calls',
          'history.push src/view.ts:3 calls',
        ].sort(),
        byTail: ['notYet src/app.ts:13 calls', 'notYet src/app.ts:14 calls', 'notYet src/pkg/other.ts:3 calls'].sort(),
        byWholeName: [
          'store.get src/app.ts:8 calls', 'notYet src/app.ts:13 calls', 'notYet src/app.ts:14 calls',
          'store.get src/pkg/other.ts:3 calls', 'notYet src/pkg/other.ts:3 calls',
        ].sort(),
        crowded: [
          'helper src/app.ts:2 imports', './store src/app.ts:3 imports', 'store src/app.ts:3 imports',
          'helper src/app.ts:7 calls', 'store.get src/app.ts:8 calls', 'store.fetch src/app.ts:9 calls',
          'store src/app.ts:10 calls', 'client.later src/app.ts:12 calls', '../store src/pkg/other.ts:2 imports',
          'store src/pkg/other.ts:2 imports', 'store.get src/pkg/other.ts:3 calls', 'client.later src/pkg/other.ts:3 calls',
          './router src/view.ts:2 imports', 'router src/view.ts:2 imports', 'router.push src/view.ts:3 calls',
          'history.push src/view.ts:3 calls',
        ].sort(),
        crowdedImports: ['./store src/app.ts:3 imports', 'store src/app.ts:3 imports'].sort(),
        folders: ['.. src/app.ts:5 imports'].sort(),
        imports: [
          './missing-helper src/app.ts:2 imports', './router src/view.ts:2 imports', 'router src/view.ts:2 imports',
          './store src/app.ts:3 imports', '../store src/pkg/other.ts:2 imports', '@scope/ui src/app.ts:4 imports',
          '.. src/app.ts:5 imports', 'store src/app.ts:3 imports', 'store src/pkg/other.ts:2 imports',
        ].sort(),
        moduleKeys: ['module:router', 'module:store'],
        navigations: [
          'client.later src/app.ts', 'client.later src/pkg/other.ts', 'history.push src/view.ts',
          'router.push src/view.ts', 'store.get src/app.ts', 'store.fetch src/app.ts', 'store src/app.ts',
          'store.get src/pkg/other.ts',
        ].sort(),
        scoped: [{ filePath: 'src/app.ts', language: 'typescript', name: '@scope/ui' }],
        through: [3, 14],
      });
    } finally {
      connection.close();
    }
  });
});
