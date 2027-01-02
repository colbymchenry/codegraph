/**
 * A call's edge says how many symbols the resolver chose among and whether it
 * chose by name alone, and `callers --json` and `callees --json` show both.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const CLI = path.join(__dirname, '../dist/bin/codegraph.js');

const FILES: Record<string, string> = {
  'web/format.js': `export function money(n) { return '$' + n; }\n`,
  'web/store.js': `export class Store {\n  save(row) { return row; }\n}\n`,
  'web/page.js': `import { money } from './format';
export function total(n) { return money(n); }
export function keep(store) { return store.save(1); }
export function both(n) { return total(n); }
`,
  'api/clients.py': `class HttpClient:
    def fetch(self, url):
        return url


class DiskReader:
    def fetch(self, path):
        return path
`,
  'api/load.py': `def load(client):
    return client.fetch("x")
`,
  'srv/one/open.go': `package one\n\nfunc Open() int { return 1 }\n`,
  'srv/one/use.go': `package one\n\nfunc Use() int { return Open() }\n`,
  'srv/two/open.go': `package two\n\nfunc Open() int { return 2 }\n`,
};

describe('how sure a call link is', () => {
  let dir: string;
  let cg: CodeGraph;

  const write = (root: string, files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
  };
  /** What the calls of `caller` were chosen from: callee name → candidates and byName. */
  const choices = (graph: CodeGraph, caller: string, kind = 'calls') => {
    const from = graph.searchNodes(caller).map((r) => r.node).find((n) => n.name === caller && n.kind === 'function')!;
    return Object.fromEntries(graph.getOutgoingEdges(from.id).filter((e) => e.kind === kind).map((e) => [
      graph.getNode(e.target)!.qualifiedName,
      { candidates: e.metadata?.candidates, byName: e.metadata?.byName },
    ]));
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-certainty-'));
    write(dir, FILES);
    cg = CodeGraph.initSync(dir);
    await cg.indexAll();
  });
  afterEach(() => {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('says nothing of a choice where an import settles the call', () => {
    expect(choices(cg, 'total')).toEqual({ money: { candidates: undefined, byName: undefined } });
  });

  it('says nothing of a choice where the file itself defines the name', async () => {
    expect(choices(cg, 'both')).toEqual({ total: { candidates: undefined, byName: undefined } });
    write(dir, {
      'api/own.py': `class Person:\n    pass\n\n\ndef person():\n    return Person()\n`,
      'api/other.py': `class Person:\n    pass\n`,
    });
    await cg.sync();
    expect(choices(cg, 'person', 'instantiates')).toEqual({ Person: { candidates: undefined, byName: undefined } });
  });

  it('counts what a name left to choose among', () => {
    expect(choices(cg, 'keep')).toEqual({ 'Store::save': { candidates: 1, byName: true } });
    expect(choices(cg, 'load')).toEqual({ 'HttpClient::fetch': { candidates: 2, byName: true } });
    expect(choices(cg, 'Use')).toEqual({ Open: { candidates: 2, byName: true } });
  });

  it('counts only what could have answered the call', async () => {
    write(dir, {
      // A class without the method, and a function of another language.
      'web/shelf.js': `export class Store {\n  load() { return 1; }\n}\n`,
      'web/cart.js': `export class Store {\n  save(row) { return [row]; }\n}\n`,
      'srv/open.py': `def Open():\n    return 3\n`,
    });
    await cg.sync();
    expect(choices(cg, 'keep')).toEqual({ 'Store::save': { candidates: 2, byName: true } });
    expect(choices(cg, 'Use')).toEqual({ Open: { candidates: 2, byName: true } });
  });

  it('counts the classes a construction was chosen from', async () => {
    write(dir, {
      'web/one/row.js': `class Row {}\n`,
      'web/two/row.js': `class Row {}\n`,
      'web/one/make.js': `function make() { return new Row(); }\n`,
    });
    await cg.sync();
    expect(choices(cg, 'make', 'instantiates')).toEqual({ Row: { candidates: 2, byName: true } });
  });

  it('says nothing of a choice where the scope of a Pascal call then settles it', async () => {
    write(dir, {
      // By name the nearer Put is Near's, a unit that Host doesn't use.
      'pas/Near.pas': `unit Near;
interface
procedure Put(N: Integer);
implementation
procedure Put(N: Integer); begin end;
end.
`,
      'pas/lib/Far.pas': `unit Far;
interface
procedure Put(N: Integer);
implementation
procedure Put(N: Integer); begin end;
end.
`,
      'pas/Host.pas': `unit Host;
interface
uses Far;
procedure Run;
implementation
procedure Run;
begin
  Put(1);
end;
end.
`,
    });
    await cg.sync();
    expect(choices(cg, 'Run')).toEqual({ Put: { candidates: undefined, byName: undefined } });
    expect(cg.getCallers(cg.getNodesByName('Put').find((n) => n.filePath === 'pas/lib/Far.pas')!.id).map((c) => c.node.name)).toEqual(['Run']);
  });

  it('counts again in files a sync leaves alone, as a fresh index does', async () => {
    write(dir, {
      'web/cart.js': `export class Store {\n  save(row) { return [row]; }\n}\n`,
      'api/more.py': `class TapeReader:\n    def fetch(self, path):\n        return path\n`,
    });
    fs.rmSync(path.join(dir, 'srv/two/open.go'));
    await cg.sync();
    const synced = ['total', 'both', 'keep', 'load', 'Use'].map((name) => choices(cg, name));
    expect(choices(cg, 'keep')).toEqual({ 'Store::save': { candidates: 2, byName: true } });
    expect(choices(cg, 'load')).toEqual({ 'HttpClient::fetch': { candidates: 3, byName: true } });
    expect(choices(cg, 'Use')).toEqual({ Open: { candidates: 1, byName: true } });

    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-certainty-'));
    try {
      fs.cpSync(dir, copy, { recursive: true, filter: (source) => path.basename(source) !== '.codegraph' });
      const fresh = CodeGraph.initSync(copy);
      await fresh.indexAll();
      expect(['total', 'both', 'keep', 'load', 'Use'].map((name) => choices(fresh, name))).toEqual(synced);
      fresh.close();
    } finally {
      fs.rmSync(copy, { recursive: true, force: true });
    }
  });

  it('shows both in callers --json and callees --json', () => {
    const json = (command: string, symbol: string) => JSON.parse(execFileSync(
      process.execPath, [CLI, command, symbol, '--path', dir, '--json'], { encoding: 'utf8' }));

    const callers = json('callers', 'fetch').definitions.find((d: { callers: unknown[] }) => d.callers.length > 0);
    expect(callers.callers[0]).toMatchObject({ name: 'load', candidates: 2, byName: true });
    expect(callers.edges[0].metadata).toMatchObject({ candidates: 2, byName: true });

    expect(json('callees', 'Use').callees[0]).toMatchObject({ name: 'Open', candidates: 2, byName: true });
    const settled = json('callees', 'total').callees[0];
    expect(settled.name).toBe('money');
    expect(settled).not.toHaveProperty('candidates');
    expect(settled).not.toHaveProperty('byName');
  });
});
