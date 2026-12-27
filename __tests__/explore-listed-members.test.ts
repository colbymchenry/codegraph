/**
 * What `codegraph_explore` and `codegraph_search` answer for a field of an
 * object literal that nobody wrote a comment for (#3408).
 *
 * Such a field has no node: a node for each multiplied the index of a project
 * of settings by seventeen. Its name is in a list its declaration keeps, and
 * the answer is read from there: the lines around the field, not the two
 * thousand of the object, and no note that the name is unknown to the index.
 *
 * Also what an index made before the lists does: nothing new, and no error.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';
import { DatabaseConnection } from '../src/db';
import { CURRENT_SCHEMA_VERSION, getCurrentVersion, runMigrations } from '../src/db/migrations';

// Long enough that an answer is the lines around a field: a file of a few
// hundred lines is shown whole, whatever was asked of it.
const FIELDS = 2000;
const WANTED_LINE = 1358;

/** An object of two thousand settings, one to a line, the wanted one far down, and a group nested near the top. */
function settings(): string {
  const words = ['request', 'retry', 'cache', 'queue', 'buffer', 'window', 'upload', 'render', 'socket', 'worker'];
  const lines = ['export const SETTINGS = {'];
  for (let i = 0; lines.length < FIELDS + 1; i++) {
    if (lines.length === WANTED_LINE - 1) lines.push('  sessionIdleMinutes: 30,');
    else if (lines.length === 200) lines.push('  billing: {', '    invoiceGraceDays: 14,', "    currency: 'USD',", '  },');
    else lines.push(`  ${words[i % words.length]}Limit${i}: ${i * 10},`);
  }
  lines.push('};', '');
  return lines.join('\n');
}

const FILES: Record<string, string> = {
  'src/settings.ts': settings(),
  'src/session.ts': [
    "import { SETTINGS } from './settings';",
    '',
    '/** Restart the timer that ends an idle session. */',
    'export function resetIdleTimer(now: number): number {',
    '  return now + SETTINGS.sessionIdleMinutes * 60_000;',
    '}',
    '',
    'export function invoiceIsLate(daysOverdue: number): boolean {',
    '  return daysOverdue > SETTINGS.billing.invoiceGraceDays;',
    '}',
    '',
  ].join('\n'),
  // A file of messages and a tool's configuration: the two shapes a setting is
  // most often written in, neither of them a declaration.
  'src/locales/en.ts': `export default {\n${Array.from({ length: 1500 }, (_, i) => (i === 900 ? "  cartEmptyNotice: 'Your cart is empty'," : `  message${i}: 'Text ${i}',`)).join('\n')}\n};\n`,
  'vite.config.ts': "import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  server: { strictPort: true },\n  chunkSizeWarningLimit: 900,\n});\n",
  'package.json': '{"name":"listed-members","version":"1.0.0"}\n',
};

describe('explore and search answer for a field with no comment (#3408)', () => {
  let dir: string;
  let cg: CodeGraph;
  let handler: ToolHandler;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-listed-'));
    for (const [rel, body] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body);
    }
    cg = await CodeGraph.init(dir, { index: true });
    handler = new ToolHandler(cg);
  });

  afterAll(() => {
    cg?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const explore = async (query: string): Promise<string> => {
    const result = await handler.execute('codegraph_explore', { query });
    return result.content.map((part) => ('text' in part ? part.text : '')).join('\n');
  };
  /** The numbers of the source lines an answer shows of the settings file. */
  const shownLines = (answer: string): number[] => {
    const from = answer.indexOf('**`src/settings.ts`**');
    if (from === -1) return [];
    const block = answer.slice(from, answer.indexOf('\n```\n', answer.indexOf('```typescript', from)));
    return [...block.matchAll(/^(\d+)\t/gm)].map((match) => Number(match[1]));
  };

  it('has the field in the fixture where the test says, in an object the signature shows a hundredth of', () => {
    expect(FILES['src/settings.ts']!.split('\n')[WANTED_LINE - 1]).toBe('  sessionIdleMinutes: 30,');
    expect(cg.getNodesInFile('src/settings.ts').filter((n) => n.kind === 'field')).toEqual([]);
    expect(cg.searchNodes('sessionIdleMinutes', { indexedTextOnly: true })).toEqual([]);
  });

  it('shows the lines around a field asked for by name, and not the object from its first line', async () => {
    const answer = await explore('sessionIdleMinutes');
    expect(answer).toContain(`${WANTED_LINE}\t  sessionIdleMinutes: 30,`);
    expect(answer).toContain('sessionIdleMinutes(field)');
    expect(answer).not.toContain('Not in the index');
    expect(answer).not.toContain('No relevant code found');
    const lines = shownLines(answer);
    // A few lines either side of it, of an object of two thousand.
    expect(lines).toContain(WANTED_LINE);
    expect(lines.length).toBeLessThan(40);
    expect(Math.min(...lines)).toBeGreaterThan(WANTED_LINE - 20);
    expect(Math.max(...lines)).toBeLessThan(WANTED_LINE + 20);
  });

  it('shows a nested field with the group that holds it', async () => {
    const answer = await explore('invoiceGraceDays');
    expect(answer).toContain('\t    invoiceGraceDays: 14,');
    expect(answer).toContain('\t  billing: {');
    expect(answer).not.toContain('Not in the index');
    expect(shownLines(answer).length).toBeGreaterThan(0);
    expect(shownLines(answer).length).toBeLessThan(40);
  });

  it('shows the field with the function a question also matches, by its name or by two of its words', async () => {
    for (const query of ['sessionIdleMinutes resetIdleTimer', 'session idle', 'how long may a session sit idle']) {
      const answer = await explore(query);
      expect(answer, query).toContain(`${WANTED_LINE}\t  sessionIdleMinutes: 30,`);
      expect(answer, query).toContain('resetIdleTimer');
      expect(answer, query).toContain('export function resetIdleTimer');
      expect(answer, query).not.toContain('Not in the index');
    }
    const grace = await explore('invoice grace');
    expect(grace).toContain('\t    invoiceGraceDays: 14,');
    expect(grace).toContain('export function invoiceIsLate');
  });

  it('answers for a key of a default export and of an object handed to a call', async () => {
    const messages = await explore('cartEmptyNotice');
    expect(messages).toContain("902\t  cartEmptyNotice: 'Your cart is empty',");
    expect(messages).not.toContain('Not in the index');
    // The lines around it, of a file of fifteen hundred messages.
    expect([...messages.matchAll(/^(\d+)\t/gm)].length).toBeLessThan(40);
    const config = await explore('chunkSizeWarningLimit');
    expect(config).toContain('5\t  chunkSizeWarningLimit: 900,');
    expect(config).not.toContain('Not in the index');
    const nested = await explore('strict port');
    expect(nested).toContain('4\t  server: { strictPort: true },');
  });

  it('still says so of a name that is in no list and no node', async () => {
    const answer = await explore('sessionIdleSeconds resetIdleTimer');
    expect(answer).toContain('Not in the index');
    expect(answer).toContain('`sessionIdleSeconds`');
    expect(answer).not.toContain('`resetIdleTimer`.');
  });

  it('answers `codegraph_node` for the field with where it is and its line of source', async () => {
    const text = async (args: Record<string, unknown>) =>
      (await handler.execute('codegraph_node', args)).content.map((part) => ('text' in part ? part.text : '')).join('\n');
    const answer = await text({ symbol: 'sessionIdleMinutes', includeCode: true });
    expect(answer).toContain('**sessionIdleMinutes** (field)');
    expect(answer).toContain(`src/settings.ts:${WANTED_LINE}`);
    expect(answer).toContain(`${WANTED_LINE}\t  sessionIdleMinutes: 30,`);
    expect(answer).not.toContain('not found');
    // A group is answered with its lines, and a name nothing has is still not found.
    const group = await text({ symbol: 'billing', includeCode: true });
    expect(group).toContain('\t    invoiceGraceDays: 14,');
    expect(await text({ symbol: 'sessionIdleSeconds' })).toContain('not found');
  });

  it('lists the field in a search, with its file and line', async () => {
    const result = await handler.execute('codegraph_search', { query: 'sessionIdleMinutes' });
    const text = result.content.map((part) => ('text' in part ? part.text : '')).join('\n');
    expect(text).toContain('sessionIdleMinutes');
    expect(text).toContain(`src/settings.ts:${WANTED_LINE}`);
    expect(text).not.toContain('No results found');
    const none = await handler.execute('codegraph_search', { query: 'sessionIdleMinutes', kind: 'function' });
    expect(none.content.map((part) => ('text' in part ? part.text : '')).join('\n')).toContain('No results found');
  });
});

describe('an index made before the lists (#3408)', () => {
  let dir: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-listed-old-'));
    for (const [rel, body] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body);
    }
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Take the lists out of an index and set it back a schema version, as one an older release made. */
  function makeOlder(): void {
    const db = DatabaseConnection.open(path.join(dir, '.codegraph', 'codegraph.db'));
    db.getDb().exec(`DROP TRIGGER object_members_ai; DROP TRIGGER object_members_ad;
      DROP TABLE object_members_fts; DROP TABLE object_members;
      DELETE FROM schema_versions WHERE version >= 17;
      INSERT OR IGNORE INTO schema_versions(version, applied_at, description) VALUES (16, 0, 'legacy fixture');`);
    db.close();
  }
  const tables = (db: DatabaseConnection): string[] =>
    (db.getDb().prepare("SELECT name FROM sqlite_master WHERE name LIKE 'object_members%' AND type IN ('table', 'trigger') ORDER BY name").all() as Array<{ name: string }>)
      .map((row) => row.name).filter((name) => !/_(data|idx|config|docsize)$/.test(name));

  it('is given the tables when it is opened to write, empty, and finds what it found before', async () => {
    let cg = await CodeGraph.init(dir, { index: true });
    expect(cg.findObjectMembers('sessionIdleMinutes')).toHaveLength(1);
    cg.close();
    makeOlder();

    // Opened to read, as a query worker opens it: nothing is migrated, and nothing fails.
    const readOnly = DatabaseConnection.open(path.join(dir, '.codegraph', 'codegraph.db'), { readOnly: true });
    expect(tables(readOnly)).toEqual([]);
    readOnly.close();

    cg = await CodeGraph.open(dir);
    expect(cg.findObjectMembers('sessionIdleMinutes')).toEqual([]);
    expect((await cg.findRelevantContext('sessionIdleMinutes')).memberRoots ?? []).toEqual([]);
    expect(cg.searchNodes('SETTINGS').map((r) => r.node.name)).toContain('SETTINGS');
    cg.close();

    const db = DatabaseConnection.open(path.join(dir, '.codegraph', 'codegraph.db'));
    expect(getCurrentVersion(db.getDb())).toBe(CURRENT_SCHEMA_VERSION);
    expect(tables(db)).toEqual(['object_members', 'object_members_ad', 'object_members_ai', 'object_members_fts']);
    expect(db.getDb().prepare('SELECT count(*) AS c FROM object_members').get()).toEqual({ c: 0 });
    // The migration again changes nothing.
    db.getDb().exec('DELETE FROM schema_versions WHERE version >= 17');
    runMigrations(db.getDb(), 16);
    expect(tables(db)).toHaveLength(4);
    db.close();

    // A file the next sync reads again gets its list; the full index gives every file its own.
    fs.appendFileSync(path.join(dir, 'src/settings.ts'), '\nexport const TOUCHED = 1;\n');
    cg = await CodeGraph.open(dir);
    await cg.sync();
    expect(cg.findObjectMembers('sessionIdleMinutes').map((r) => r.node.startLine)).toEqual([WANTED_LINE]);
    cg.close();
  });

  it('keeps the two definitions of the tables, the schema\'s and the migration\'s, the same', () => {
    const schema = fs.readFileSync(path.join(__dirname, '..', 'src', 'db', 'schema.sql'), 'utf8');
    const migrations = fs.readFileSync(path.join(__dirname, '..', 'src', 'db', 'migrations.ts'), 'utf8');
    const squash = (sql: string) => sql.replace(/--[^\n]*\n/g, '').replace(/\s+/g, ' ').trim();
    for (const pattern of [
      /CREATE TABLE IF NOT EXISTS object_members \([^;]*;/,
      /CREATE VIRTUAL TABLE IF NOT EXISTS object_members_fts[^;]*;/,
      /CREATE TRIGGER IF NOT EXISTS object_members_ai[\s\S]*?END;/,
      /CREATE TRIGGER IF NOT EXISTS object_members_ad[\s\S]*?END;/,
    ]) {
      const inSchema = pattern.exec(schema)?.[0];
      const inMigration = pattern.exec(migrations)?.[0];
      expect(inSchema, String(pattern)).toBeDefined();
      expect(squash(inMigration ?? ''), String(pattern)).toBe(squash(inSchema!));
    }
  });

  it('clears a list from the text index when its owner goes, by any road', () => {
    // (The index the test before left: its one list is the settings object's.)
    const db = DatabaseConnection.open(path.join(dir, '.codegraph', 'codegraph.db'));
    const raw = db.getDb();
    const lists = () => (raw.prepare('SELECT count(*) AS c FROM object_members').get() as { c: number }).c;
    const matches = (word: string) => (raw.prepare('SELECT count(*) AS c FROM object_members_fts WHERE object_members_fts MATCH ?').get(`"${word}"`) as { c: number }).c;
    expect(lists()).toBe(1);
    expect(matches('idle')).toBe(1);
    // The node replaced, as a re-index of its file writes it: the list goes with the row it belonged to.
    raw.exec("INSERT OR REPLACE INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, updated_at) SELECT id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, updated_at FROM nodes WHERE name = 'SETTINGS'");
    expect(lists()).toBe(0);
    expect(matches('idle')).toBe(0);
    // And the text index agrees with the table it is over.
    expect(() => raw.exec("INSERT INTO object_members_fts(object_members_fts, rank) VALUES ('integrity-check', 1)")).not.toThrow();
    db.close();
  });
});
