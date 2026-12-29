import { expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { CodeGraph } from '../src';
import { indexed } from './helpers/mpx-indexed';
import { createDatabase } from '../src/db/sqlite-adapter';
import { queryMpx } from '../src/mpx/query';
import { Project } from '../src/mpx/project';

const page = (handler: string) => `<template><view bindtap="${handler}"/></template>
<script>Page({${handler}(){this.done(); this.done()},done(){}})</script>`;

it('keeps both sites, candidates and excerpts on a single publication', async () => {
  await indexed({ 'p.mpx': page('save'), 'q.mpx': page('save') }, async (cg, write, compare) => {
    const root = cg.getProjectRoot();
    const { db } = createDatabase(path.join(root, '.codegraph/codegraph.db'), { readOnly: true });
    const read = (symbol: string) => queryMpx(db, root, { symbol, to: 'p.mpx#done' });
    try {
      const key = db.transaction(() => {
        expect(read('absent').candidates).toEqual([]);
        expect(read('save').candidates?.map(b => b.path)).toEqual(['p.mpx','q.mpx']);
        expect(read('save').candidates?.some(b => b.excerpt)).toBe(false);
        const old = read('p.mpx#save');
        const key = old.candidates![0]!.traceKey;
        expect(old.path).toEqual(['p.mpx#save','p.mpx#done']);
        expect(new Set(old.edges!.map(e => e.column)).size).toBe(2);
        expect(cg.mpx({ symbol: key, limit: 1 }).reasons).toContain('limit');
        expect(cg.mpx({ symbol: key, direction: 'in', to: 'p.mpx#@tap:0' }).path).toEqual(['p.mpx#save','p.mpx#@tap:0']);
        write('p.mpx', page('send'));
        execFileSync(process.execPath, [path.resolve('dist/bin/codegraph.js'), 'sync', '--quiet'], { cwd: root });
        expect(() => read(key)).toThrow(/publication changed.*Retry/);
        expect(() => read('save')).toThrow(/publication changed.*Retry/);
        expect(() => queryMpx(db, root, { page: 'p.mpx' })).toThrow(/publication changed.*Retry/);
        return key;
      })();
      expect(() => read(key)).toThrow(/Stale/);
      expect(read('p.mpx#send').nodes?.[0]?.excerpt).toContain('send()');
    } finally { db.close(); }
    await compare();
  });
});

it('blocks a changed input during publication and recovers after sync', async () => {
  await indexed({ 'p.mpx': page('save') }, async (cg, write, compare) => {
    const key = cg.mpx({ symbol: 'save' }).candidates![0]!.traceKey;
    const original = Project.prototype.run;
    const hook = vi.spyOn(Project.prototype, 'run').mockImplementationOnce(function(this: Project) {
      original.call(this);
      write('p.mpx', page('after'));
    });
    try {
      write('p.mpx', page('during'));
      await expect(cg.sync()).rejects.toThrow(/input changed/);
      expect(() => cg.mpx({ symbol: key })).toThrow(/unavailable/);
    } finally { hook.mockRestore(); }
    await cg.sync();
    expect(() => cg.mpx({ symbol: key })).toThrow(/Stale/);
    expect(cg.mpx({ symbol: 'after' }).candidates).toHaveLength(1);
    await compare();
  });
});

it('isolates copied databases, repairs missing tables and leaves ordinary symbols readable', async () => {
  await indexed({ 'p.mpx': page('save'), 'plain.ts': 'export function ordinary(){finish()}\nfunction finish(){}' }, async (cg, _write, compare) => {
    const root = cg.getProjectRoot();
    const key = cg.mpx({ symbol: 'save' }).candidates![0]!.traceKey;
    const initial = cg.mpx({ symbol: key });
    const ordinaryCalls = () => cg.getCallees(cg.getNodesByName('ordinary')[0]!.id).map(c => c.node.name);
    expect(ordinaryCalls()).toEqual(['finish']);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-mpx-copy-'));
    const other = path.join(dir, path.basename(root));
    const { db } = createDatabase(path.join(root, '.codegraph/codegraph.db'));
    try {
      fs.cpSync(root, other, { recursive: true, filter: f => path.basename(f) !== '.codegraph' });
      fs.mkdirSync(path.join(other, '.codegraph'));
      db.prepare('VACUUM INTO ?').run(path.join(other, '.codegraph/codegraph.db'));
      const copy = await CodeGraph.open(other);
      try {
        expect(() => copy.mpx({ symbol: key })).toThrow(/repository/);
        await copy.sync();
        expect(() => copy.mpx({ symbol: key })).toThrow(/Stale/);
        const copied = copy.mpx({ symbol: 'save' });
        expect(copied.candidates).toHaveLength(1);
        const copyKey = copied.candidates![0]!.traceKey;
        expect(() => cg.mpx({ symbol: copyKey })).toThrow(/Stale/);
        await copy.sync();
        expect(copy.mpx({ symbol: copyKey })).toEqual(copied);
      } finally { copy.uninitialize(); }
      expect(CodeGraph.isInitialized(other)).toBe(false);
      expect(cg.mpx({ symbol: key })).toEqual(initial);
      expect(ordinaryCalls()).toEqual(['finish']);
      db.exec('DROP TABLE mpx_edges');
      expect(() => cg.mpx()).toThrow(/sync/);
      expect(cg.getNodesByName('ordinary')).toHaveLength(1);
      expect(ordinaryCalls()).toEqual(['finish']);
      await cg.sync();
      expect(() => cg.mpx({ symbol: key })).toThrow(/Stale/);
      const repaired = cg.mpx({ symbol: 'save' });
      expect(repaired.edges).toEqual(initial.edges);
      await cg.sync();
      expect(cg.mpx({ symbol: repaired.candidates![0]!.traceKey })).toEqual(repaired);
      expect(ordinaryCalls()).toEqual(['finish']);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    await compare();
  });
});

it('distinguishes global inheritance, local overrides and unused registrations across entries', async () => {
  const config = (names: string[]) => JSON.stringify(names.map(n => ({ entry: n + '/app.mpx', mode: 'wx', env: 'test' })));
  const app = "<json>{pages:['../home'],usingComponents:{card:'./card',unused:'./extra'}}</json>";
  const home = '<template><card/></template>';
  await indexed({
    '.codegraph-mpx.json': config(['a','b']),
    'home.mpx': home,
    'a/app.mpx': app, 'a/package.json': '{}', 'a/card.mpx': '<template/>', 'a/extra.mpx': '<template/>',
    'b/app.mpx': app, 'b/package.json': '{}', 'b/card.mpx': '<template/>', 'b/extra.mpx': '<template/>',
    'local.mpx': '<template/>',
  }, async (cg, write, compare) => {
    const uses = (scope: number) => cg.mpx({ scope, symbol: 'home.mpx#$component', kinds: ['uses'] });
    const key = uses(0).candidates![0]!.traceKey;
    expect(uses(0).edges?.map(e => e.dst)).toEqual(['a/card.mpx#$component']);
    expect(uses(1).edges?.map(e => e.dst)).toEqual(['b/card.mpx#$component']);
    expect(uses(0).nodes?.[1]?.packageRoot).toBe('a');
    write('a/package.json');
    write('home.mpx', home + "<json>{usingComponents:{card:'./local'}}</json>");
    await cg.sync();
    expect(uses(0).edges?.map(e => e.dst)).toEqual(['local.mpx#$component']);
    expect(uses(1).edges?.map(e => e.dst)).toEqual(['local.mpx#$component']);
    write('home.mpx', home);
    await cg.sync();
    expect(uses(0).nodes?.[1]?.packageRoot).toBe('.');
    expect(uses(1).nodes?.[1]?.packageRoot).toBe('b');
    write('.codegraph-mpx.json', config(['b']));
    write('a/app.mpx');
    await cg.sync();
    expect(() => cg.mpx({ symbol: key })).toThrow(/Stale/);
    expect(uses(0).edges?.map(e => e.dst)).toEqual(['b/card.mpx#$component']);
    await compare();
  });
});

it('re-resolves variants in priority order after additions and removal', async () => {
  await indexed({
    '.codegraph-mpx.json': '[{"mode":"ios","env":"test"}]',
    'p.mpx': "<template><item/></template><json>{usingComponents:{item:'./item'}}</json>",
    'item.mpx': '<template/>',
  }, async (cg, write, compare) => {
    const targets = () => cg.mpx({ symbol: 'p.mpx#$component', kinds: ['uses'] }).edges?.map(e => e.dst);
    expect(targets()).toEqual(['item.mpx#$component']);
    for (const name of ['item.rn.mpx','item.ios.mpx']) {
      write(name, '<template/>');
      await cg.sync();
      expect(targets()).toEqual([name + '#$component']);
      await compare();
    }
    write('item.ios.mpx');
    write('item.rn.mpx');
    await cg.sync();
    expect(targets()).toEqual(['item.mpx#$component']);
    await compare();
  });
});

it('rolls back the temporary script before restoring the last removed page and its callers', async () => {
  const source = page('submitMpx');
  await indexed({ 'app.mpx': source, 'ordinary.ts': 'export function keep(){}' }, async (cg, write, compare) => {
    const files = () => cg.getFiles().map(f => [f.path, f.contentHash]).sort();
    const initialFiles = files();
    const original = cg.mpx({ symbol: 'submitMpx' });
    const key = original.candidates![0]!.traceKey;
    const checkWithdrawn = () => {
      expect(cg.getFile('app.mpx')).toBeNull();
      expect(cg.getNodesByName('submitMpx')).toEqual([]);
      expect(cg.getNodesByName('keep')).toHaveLength(1);
      expect(cg.mpx().profiles).toEqual([]);
      expect(cg.mpx({ symbol: 'submitMpx' }).candidates).toEqual([]);
      expect(cg.getMpxRelations()).toEqual([]);
      expect(() => cg.mpx({ symbol: key })).toThrow(/Stale/);
    };

    write('app.mpx');
    write('temp.ts', 'export function temporaryOnly(){}');
    await cg.sync();
    checkWithdrawn();
    expect(cg.getFile('temp.ts')?.language).toBe('typescript');
    expect(cg.getNodesByName('temporaryOnly')).toHaveLength(1);
    write('temp.ts');
    await cg.sync();
    checkWithdrawn();
    expect(cg.getNodesByName('temporaryOnly')).toEqual([]);
    expect(files()).toEqual(initialFiles.filter(([path]) => path !== 'app.mpx'));

    write('app.mpx', source);
    await cg.sync();
    expect(files()).toEqual(initialFiles);
    expect(() => cg.mpx({ symbol: key })).toThrow(/Stale/);
    const current = cg.mpx({ symbol: 'submitMpx' });
    const restored = current.candidates![0]!.traceKey;
    expect(restored).not.toBe(key);
    expect(current.edges).toEqual(original.edges);
    expect(current.edges).toHaveLength(2);
    expect(cg.mpx({ symbol: restored, direction: 'in' }).edges)
      .toMatchObject([{ src: 'app.mpx#@tap:0', kind: 'binds', line: 1 }]);
    await compare();
  });
}, 60000);

it.skipIf(process.platform === 'win32')('restores a linked input without retaining the interim regular script', async () => {
  await indexed({ 'app.mpx': page('send'), 'logic.ts': 'export function originalHelper(){}' }, async (cg, write, compare) => {
    const link = path.join(cg.getProjectRoot(), 'linked.ts');
    const linked = () => {
      expect(fs.readlinkSync(link)).toBe('logic.ts');
      expect(cg.getFile('linked.ts')?.contentHash).toBe(cg.getFile('logic.ts')!.contentHash);
      expect(cg.getNodesByName('originalHelper').map(n => n.filePath).sort()).toEqual(['linked.ts', 'logic.ts']);
      expect(cg.mpx({ symbol: 'originalHelper' }).candidates?.map(c => c.path)).toEqual(['logic.ts']);
      expect(cg.getMpxInputs().map(input => input.path)).not.toContain('linked.ts');
    };
    fs.symlinkSync('logic.ts', link);
    await cg.sync();
    linked();
    fs.unlinkSync(link);
    write('linked.ts', 'export function replacementOnly(){}');
    await cg.sync();
    expect(cg.getNodesByName('replacementOnly')).toHaveLength(1);
    const replacement = cg.mpx({ symbol: 'replacementOnly' }).candidates![0]!.traceKey;
    fs.unlinkSync(link);
    fs.symlinkSync('logic.ts', link);
    await cg.sync();
    linked();
    expect(() => cg.mpx({ symbol: replacement })).toThrow(/Stale/);
    expect(cg.getNodesByName('replacementOnly')).toEqual([]);
    expect(cg.mpx({ symbol: 'replacementOnly' }).candidates).toEqual([]);
    await compare();
  });
}, 60000);

it('preserves definitions before call-site excerpts and keeps filtered paths traceable', async () => {
  const page = `<script>import {fetchData} from './api'
Page({onShow(){
  fetchData()
}})</script>`;
  const api = 'export function fetchData(){}';
  await indexed({ 'page.mpx': page, 'api.ts': api }, async (cg, write, compare) => {
    const symbol = 'page.mpx#onShow';
    const answer = cg.mpx({ symbol, maxChars: 'Page({onShow(){'.length + api.length });
    expect(answer.reasons).toContain('maxChars');
    expect(answer.nodes?.[1]).toMatchObject({ path: 'api.ts', excerpt: api });
    expect(answer.edges?.[0]).toMatchObject({ line: 3, excerpt: '' });
    expect(cg.mpx({ symbol, file: 'api.ts' }).candidates).toEqual([]);
    const filtered = cg.mpx({ symbol, file: 'page.mpx' });
    expect(filtered.nodes?.[1]?.traceKey).toBe(answer.nodes?.[1]?.traceKey);
    expect(filtered.nodes?.[1]?.excerpt).toBeUndefined();
    write('page.mpx', '\n' + page);
    await cg.sync();
    expect(cg.mpx({ symbol: 'api.ts#fetchData', direction: 'in' }).edges).toMatchObject([{ line: 4 }]);
    await compare();
  });
});
