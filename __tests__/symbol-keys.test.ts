/**
 * Stable symbol keys: a key and a text hash that an edit elsewhere in the file
 * leaves alone, the same from a sync as from a fresh index
 * (src/db/symbol-keys.ts, docs/design/stable-symbol-keys.md).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ToolHandler } from '../src/mcp/tools';
import type { SymbolKey } from '../src/types';

const CLI = path.join(__dirname, '../dist/bin/codegraph.js');

const RUST = `use std::fmt;

pub struct Code(u32);
pub struct Text(String);

pub struct Failure { code: u32 }

impl From<Code> for Failure {
    fn from(c: Code) -> Self { Failure { code: c.0 } }
}

impl From<Text> for Failure {
    fn from(t: Text) -> Self { Failure { code: t.0.len() as u32 } }
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result { write!(f, "{}", self.code) }
}

impl fmt::Debug for Failure {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result { write!(f, "?") }
}

impl Failure {
    pub fn code(&self) -> u32 { helper(self.code) }
}

fn helper(n: u32) -> u32 { n + 1 }
`;

const TYPESCRIPT = `export class Store {
  get(key: string): string;
  get(key: number): string;
  get(key: unknown): string { return String(key); }
  save(): void { const write = () => this.get('a'); write(); }
}

describe('one', () => {
  function setup() { return 1; }
  setup();
});

describe('two', () => {
  function setup() { return 2; }
  setup();
});
`;

const JAVA = `package app;

class Jobs {
  Runnable first() { return new Runnable() { public void run() { one(); } }; }
  Runnable second() { return new Runnable() { public void run() { two(); } }; }
  void one() {}
  void two() {}
}
`;

describe('stable symbol keys', { timeout: 60_000 }, () => {
  let dir: string;
  let open: CodeGraph[] = [];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-symbol-keys-'));
  });

  afterEach(() => {
    for (const cg of open) cg.close();
    open = [];
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const write = (rel: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  };

  const index = async (files: Record<string, string>): Promise<CodeGraph> => {
    for (const [rel, content] of Object.entries(files)) write(rel, content);
    const cg = CodeGraph.initSync(dir);
    open.push(cg);
    await cg.indexAll();
    return cg;
  };

  const withDb = <T>(at: string, fn: (db: SqliteDatabase) => T): T => {
    const { db } = createDatabase(path.join(at, '.codegraph', 'codegraph.db'));
    try { return fn(db); } finally { db.close(); }
  };

  /** Every key with its hash, as another program reads them from the database. */
  const keys = (at = dir): Map<string, string | null> => withDb(at, (db) => new Map(
    (db.prepare('SELECT stable_key, source_hash FROM symbol_keys').all() as Array<{ stable_key: string; source_hash: string | null }>)
      .map((row) => [row.stable_key, row.source_hash])
  ));

  /** The whole view of this tree from an index built afresh in a copy of it. */
  const allRows = (at: string) => withDb(at, (db) => db.prepare('SELECT * FROM symbol_keys ORDER BY node_id').all());
  const expectSameAsFresh = async () => {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-symbol-keys-fresh-'));
    try {
      fs.cpSync(dir, copy, { recursive: true, filter: (from) => !from.includes('.codegraph') });
      const fresh = CodeGraph.initSync(copy);
      await fresh.indexAll();
      fresh.close();
      expect(allRows(dir)).toEqual(allRows(copy));
    } finally {
      fs.rmSync(copy, { recursive: true, force: true });
    }
  };

  /** Takes the index back to the schema before keys existed. */
  const removeKeys = () => withDb(dir, (db) => db.exec(`
    DROP VIEW symbol_keys;
    DROP INDEX idx_nodes_without_key;
    ALTER TABLE nodes DROP COLUMN key_name;
    ALTER TABLE nodes DROP COLUMN key_ordinal;
    ALTER TABLE nodes DROP COLUMN source_hash;
    DROP TRIGGER nodes_au;
    CREATE TRIGGER nodes_au AFTER UPDATE ON nodes BEGIN SELECT 1; END;
    UPDATE schema_versions SET version = 17 WHERE version = (SELECT MAX(version) FROM schema_versions);
  `));

  it('tells apart the methods of two impl blocks of one type', async () => {
    await index({ 'src/failure.rs': RUST });
    const found = [...keys().keys()];
    expect(found).toEqual(expect.arrayContaining([
      'src/failure.rs#method:<Failure as From<Code>>::from',
      'src/failure.rs#method:<Failure as From<Text>>::from',
      'src/failure.rs#method:<Failure as fmt::Display>::fmt',
      'src/failure.rs#method:<Failure as fmt::Debug>::fmt',
      'src/failure.rs#method:Failure::code',
      'src/failure.rs#function:helper',
    ]));
    expect(found.filter((key) => /~\d+$/.test(key))).toEqual([]);
  });

  it('reads the trait of an impl header however it is written', async () => {
    await index({
      'src/a.rs': `struct Local;
impl<F, B> Handler<F, Option<B>> for Local where F: Fn(B) -> Vec<B> { fn call(&self) {} }
impl<'a, const N: usize> Visit<'a, [u8; N]> for &'a mut other::Foreign<N> { fn visit(&self) {} }
unsafe impl<T: Into<Vec<T>>> Send2
    for Local
{ fn send(&self) {} }
impl Local {
    fn plain(&self) { let text = "
impl Fake for Local {
"; }
    fn after(&self) {}
}
trait Own { fn own(&self); }
`,
    });
    const found = [...keys().keys()].filter((key) => key.includes('#method:'));
    expect(found).toEqual(expect.arrayContaining([
      'src/a.rs#method:<Local as Handler<_,Option<_>>>::call',
      "src/a.rs#method:<Foreign as Visit<'_,[u8;_]>>::visit",
      'src/a.rs#method:<Local as Send2>::send',
      'src/a.rs#method:Local::plain',
      'src/a.rs#method:Own::own',
    ]));
  });

  it('keeps every key and hash when lines are added above, and a sync gives what a fresh index gives', async () => {
    const files = { 'src/failure.rs': RUST, 'src/store.ts': TYPESCRIPT, 'src/Jobs.java': JAVA };
    const cg = await index(files);
    const before = keys();
    const idOf = (key: string) => cg.getNodeByStableKey(key)?.id;
    const first = 'src/Jobs.java#method:app::Jobs::first::<Runnable$anon>::run';
    const second = first.replace('::first::', '::second::');
    const secondId = idOf(second);
    expect(secondId).toBeDefined();
    write('src/failure.rs', `// one\n// two\n${RUST}`);
    write('src/store.ts', `// one\n\n${TYPESCRIPT}`);
    write('src/Jobs.java', `// one\n${JAVA}`);
    await cg.sync();

    const after = keys();
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    for (const [key, hash] of after) if (!key.includes('#file:')) expect([key, hash]).toEqual([key, before.get(key)]);
    // What the keys are for: an id holds the line, so the id of the second
    // `run` is the first one's now.
    expect(idOf(first)).toBe(secondId);
    await expectSameAsFresh();
  });

  it('changes the hash of the edited symbol and of what holds it, and of nothing else', async () => {
    const cg = await index({ 'src/store.ts': TYPESCRIPT, 'src/failure.rs': RUST });
    const before = keys();
    write('src/store.ts', TYPESCRIPT.replace("this.get('a')", "this.get('b')"));
    write('src/failure.rs', RUST.replace('n + 1', 'n + 2'));
    await cg.sync();

    const after = keys();
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    expect([...after].filter(([key, hash]) => before.get(key) !== hash).map(([key]) => key).sort()).toEqual([
      'src/failure.rs#file:failure.rs',
      'src/failure.rs#function:helper',
      'src/store.ts#class:Store',
      'src/store.ts#file:store.ts',
      'src/store.ts#function:Store::save::write',
      'src/store.ts#method:Store::save',
    ]);
    await expectSameAsFresh();
  });

  it('keeps the keys of an impl when another is put between, or its own parameter is renamed', async () => {
    const cg = await index({ 'src/failure.rs': RUST, 'src/b.rs': 'struct S;\nimpl<Body> Service<Request<Body>> for S { fn call(&self) {} }\n' });
    const before = keys();
    write('src/failure.rs', RUST.replace('impl From<Text>', 'impl From<u8> for Failure {\n    fn from(n: u8) -> Self { Failure { code: n as u32 } }\n}\n\nimpl From<Text>'));
    write('src/b.rs', 'struct S;\nimpl<B> Service<\n    Request<B>,\n> for S { fn call(&self) {} }\n');
    await cg.sync();
    const after = keys();
    for (const [key, hash] of before) if (!key.includes('#file:')) expect([key, after.get(key)]).toEqual([key, hash]);
    expect(after.has('src/failure.rs#method:<Failure as From<u8>>::from')).toBe(true);
    await expectSameAsFresh();
  });

  it('numbers symbols that share a name in source order, and the later ones move up when one goes', async () => {
    const cg = await index({ 'src/store.ts': TYPESCRIPT });
    const overloads = ['Store::get', 'Store::get~2', 'Store::get~3'].map((name) => `src/store.ts#method:${name}`);
    const before = keys();
    for (const key of overloads) expect(before.has(key)).toBe(true);
    const numbered = (key: string): SymbolKey => cg.getSymbolKeys([cg.getNodeByStableKey(key)!.id]).values().next().value!;
    expect(numbered(overloads[0]!).keyOrdinal).toBe(1);
    expect(numbered(overloads[2]!).keyOrdinal).toBe(3);
    expect(numbered('src/store.ts#method:Store::save').keyOrdinal).toBeUndefined();

    write('src/store.ts', TYPESCRIPT.replace('  get(key: string): string;\n', ''));
    await cg.sync();
    const after = keys();
    // The key of the first now names what was the second: the hash tells.
    expect(after.get(overloads[0]!)).toBe(before.get(overloads[1]!));
    expect(after.get(overloads[1]!)).toBe(before.get(overloads[2]!));
    expect(after.has(overloads[2]!)).toBe(false);
    await expectSameAsFresh();
  });

  it('never gives a symbol whose own name ends like a number the key of a numbered one', async () => {
    const cg = await index({
      'src/app.js': "const app = require('express')();\napp.get('/a', one);\napp.get('/a', two);\napp.get('/a~2', three);\nfunction one() {}\nfunction two() {}\nfunction three() {}\n",
      'package.json': '{"dependencies":{"express":"4"}}',
    });
    const lineOf = (key: string) => cg.getNodeByStableKey(`src/app.js#route:${key}`)?.startLine;
    expect(['GET:/a', 'GET:/a~2', 'GET:/a~2~1'].map(lineOf)).toEqual([2, 3, 4]);
  });

  it('keeps the line out of the key of an anonymous class', async () => {
    await index({ 'src/Jobs.java': JAVA });
    const anonymous = [...keys().keys()].filter((key) => key.includes('$anon'));
    expect(anonymous.length).toBeGreaterThan(0);
    for (const key of anonymous) expect(key).not.toContain('$anon@');
  });

  it('finds a renamed file\'s symbols by what follows the path, with their hashes', async () => {
    const cg = await index({ 'src/store.ts': TYPESCRIPT, 'src/app.js': "const app = require('express')();\napp.get('/users', list);\nfunction list() {}\n", 'package.json': '{"dependencies":{"express":"4"}}' });
    const rest = (file: string) => [...keys()].filter(([key]) => key.startsWith(`${file}#`) && !key.includes('#file:')).map(([key, hash]) => [key.slice(file.length), hash]);
    const before = [rest('src/store.ts'), rest('src/app.js')];
    expect(before[1]).toContainEqual(['#route:GET:/users', expect.any(String)]);
    fs.renameSync(path.join(dir, 'src/store.ts'), path.join(dir, 'src/shop.ts'));
    fs.renameSync(path.join(dir, 'src/app.js'), path.join(dir, 'src/server.js'));
    await cg.sync();
    expect([rest('src/shop.ts'), rest('src/server.js')]).toEqual(before);
    expect(rest('src/store.ts')).toEqual([]);
  });

  it('covers the routes a table in another file adds after extraction', async () => {
    const app = "import { BrowserRouter, useRoutes } from 'react-router-dom';\nimport table from './table';\nexport function App() { return useRoutes(table); }\n";
    const table = "import Home from './Home';\nconst table = [\n  { path: '/', element: <Home /> },\n  { path: '/team', element: <Home /> },\n];\nexport default table;\n";
    const cg = await index({
      'package.json': '{"dependencies":{"react":"18","react-router-dom":"6"}}',
      'src/App.jsx': app,
      'src/table.jsx': table,
      'src/Home.jsx': 'export default function Home() { return <p>hi</p>; }\n',
    });
    const before = [...keys()].filter(([key]) => key.startsWith('src/table.jsx#route:'));
    expect(before.map(([key]) => key).sort()).toEqual(['src/table.jsx#route:route:/', 'src/table.jsx#route:route:/team']);
    write('src/table.jsx', `// one\n${table}`);
    await cg.sync();
    expect([...keys()].filter(([key]) => key.startsWith('src/table.jsx#route:'))).toEqual(before);
    await expectSameAsFresh();
    write('src/App.jsx', app.replace('useRoutes(table)', 'null'));
    await cg.sync();
    expect([...keys().keys()].filter((key) => key.includes('#route:'))).toEqual([]);
    await expectSameAsFresh();
  });

  it('reads Windows line endings as the others, and gives no hash for a configuration value', async () => {
    const cg = await index({ 'src/store.ts': TYPESCRIPT });
    const before = keys();
    write('src/store.ts', TYPESCRIPT.replace(/\n/g, '\r\n'));
    await cg.sync();
    expect(keys()).toEqual(before);

    write('pom.xml', '<project><dependency>spring-boot</dependency></project>');
    write('src/main/resources/application.properties', 'db.password=hunter2\n');
    await cg.sync();
    expect([...keys()].filter(([key]) => key.includes('#constant:') && key.includes('db.password')).map(([, hash]) => hash)).toEqual([null]);
  });

  it('gives an index built before keys existed the keys of a fresh one at its next sync', async () => {
    const cg = await index({ 'src/store.ts': TYPESCRIPT, 'src/failure.rs': RUST });
    const fresh = allRows(dir);
    cg.close();
    open = [];
    removeKeys();

    const old = CodeGraph.openSync(dir);
    open.push(old);
    const node = old.getNodesByName('helper')[0]!;
    // Until then a symbol has no key, rather than a wrong one.
    expect(old.symbolKeysPending()).toBe(true);
    expect(old.getSymbolKeys([node.id]).size).toBe(0);
    await old.sync();
    expect(old.symbolKeysPending()).toBe(false);
    expect(allRows(dir)).toEqual(fresh);
    expect(old.searchNodes('helper').map((r) => r.node.id)).toContain(node.id);
  });

  it('gives keys to what an older version writes into an index that has them', async () => {
    const cg = await index({ 'src/store.ts': TYPESCRIPT, 'src/failure.rs': RUST });
    const fresh = allRows(dir);
    expect(cg.symbolKeysPending()).toBe(false);
    // As a server that was not restarted after an upgrade leaves the files it syncs.
    withDb(dir, (db) => db.exec("UPDATE nodes SET key_name = NULL, key_ordinal = NULL, source_hash = NULL WHERE file_path = 'src/store.ts'"));
    expect(cg.symbolKeysPending()).toBe(true);
    await cg.sync();
    expect(cg.symbolKeysPending()).toBe(false);
    expect(allRows(dir)).toEqual(fresh);
  });

  it('gives no keys from a text that is not the one indexed', async () => {
    const file = path.join(dir, 'src/store.ts');
    const then = new Date('2026-01-01T00:00:00Z');
    write('src/store.ts', TYPESCRIPT);
    fs.utimesSync(file, then, then);
    const cg = await index({ 'src/failure.rs': RUST });
    const before = keys();
    cg.close();
    open = [];
    removeKeys();
    // An edit that a sync can't see: the same size, and the same time.
    write('src/store.ts', TYPESCRIPT.replace('return 1;', 'return 7;'));
    fs.utimesSync(file, then, then);

    const old = CodeGraph.openSync(dir);
    open.push(old);
    await old.sync();
    const of = (all: Map<string, string | null>, name: string) => [...all].filter(([key]) => key.startsWith(name));
    expect(of(keys(), 'src/store.ts#')).toEqual([]);
    expect(of(keys(), 'src/failure.rs#')).toEqual(of(before, 'src/failure.rs#'));
    expect(old.symbolKeysPending()).toBe(true);

    fs.utimesSync(file, new Date(), new Date());
    await old.sync();
    await expectSameAsFresh();
  });

  it('is taken by the library and the tools in place of a node id or a name', async () => {
    const cg = await index({ 'src/failure.rs': RUST, 'src/other.rs': 'fn helper() {}\n' });
    const key = 'src/failure.rs#function:helper';
    const node = cg.getNodeByStableKey(key)!;
    expect(node).toMatchObject({ name: 'helper', filePath: 'src/failure.rs' });
    expect(cg.getSymbolKeys([node.id]).get(node.id)).toEqual({ stableKey: key, sourceHash: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(cg.getNode(key)).toEqual(node);
    expect(cg.getCallers(node.id).length).toBeGreaterThan(0);
    expect(cg.getCallers(key)).toEqual(cg.getCallers(node.id));
    expect(cg.getImpactRadius(key)).toEqual(cg.getImpactRadius(node.id));
    expect(cg.getCallees('src/failure.rs#method:Failure::code').map((c) => c.node.id)).toContain(node.id);
    expect(cg.getNodeByStableKey('src/failure.rs#function:gone')).toBeNull();

    // A key names one symbol, and the answer does not repeat the key's hash.
    const handler = new ToolHandler(cg);
    const answer = async (tool: string, symbol: string) => (await handler.execute(tool, { symbol, includeCode: true })).content[0]!.text;
    const text = await answer('codegraph_node', key);
    expect(text).toContain('n + 1');
    expect(text).not.toContain('src/other.rs');
    expect(text).not.toContain(cg.getSymbolKeys([node.id]).get(node.id)!.sourceHash!);
    expect(await answer('codegraph_callers', key)).toContain('code');
  });

  it('is added to the JSON of the CLI by --keys, and taken by its commands', async () => {
    (await index({ 'src/failure.rs': RUST })).close();
    open = [];
    const run = (...args: string[]) => execFileSync(process.execPath, [CLI, ...args, '-p', dir], { encoding: 'utf8', env: { ...process.env, CODEGRAPH_TELEMETRY: '0' } });
    const helper = { stableKey: 'src/failure.rs#function:helper', sourceHash: expect.any(String) };
    const code = { stableKey: 'src/failure.rs#method:Failure::code', sourceHash: expect.any(String) };

    expect(JSON.parse(run('query', 'helper', '--json', '--keys'))[0].node).toMatchObject(helper);
    const callers = JSON.parse(run('callers', helper.stableKey, '--json', '--keys'));
    expect(callers.targets[0]).toMatchObject(helper);
    expect(callers.callers[0]).toMatchObject(code);
    expect(JSON.parse(run('callees', code.stableKey, '--json', '--keys')).callees[0]).toMatchObject(helper);
    const impact = JSON.parse(run('impact', helper.stableKey, '--json', '--keys'));
    expect(impact.affected.map((n: SymbolKey) => n.stableKey)).toContain(code.stableKey);
    for (const command of ['query', 'callers', 'callees', 'impact', 'implementations']) {
      expect(run(command, 'Failure', '--json')).not.toMatch(/stableKey|sourceHash|keyOrdinal/);
    }
    expect(run('node', helper.stableKey)).toContain('n + 1');
    expect(run('callers', 'src/failure.rs#function:gone')).toContain('No symbol has the stable key');
    expect(run('callers', 'helper')).not.toContain('#function:');
  });
});
