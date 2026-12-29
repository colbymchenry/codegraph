import { expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodeGraph } from '../src';
import { renameMpxLocal } from '../src/mpx/rename';
import { indexed } from './helpers/mpx-indexed';

it('renames only verified local declarations and direct calls, leaving unsafe inputs byte-identical', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cg-mpx-rename-'));
  const write = (file: string, body: string) => writeFileSync(join(dir, file), body);
  const source = '/* 中文 */ function independent() { return 1 }\r\nexport function run(){return independent()}\r\n';
  write('one.mpx', `<script>import {load} from './api';Page({refresh(){load()}})</script>`);
  write('api.ts', 'export function load(){};function helper(){}');
  write('other.ts', source);
  write('unsafe.js', `function refresh(){};function shadow(){};function caller(shadow){shadow()}
    function mentioned(){};const s="mentioned"
    function noted(){}; // noted
    function indirect(){}; const cb=indirect
    export function visible(){}`);
  const cg = await CodeGraph.init(dir);
  try {
    await cg.indexAll();
    const key = (symbol: string) => {
      const result = cg.mpx({ symbol });
      if (!('candidates' in result) || result.candidates.length !== 1) throw new Error('Missing ' + symbol);
      return result.candidates[0]!.traceKey;
    };
    const files = () => readdirSync(dir).filter(f => f !== '.codegraph')
      .map(file => [file, readFileSync(join(dir, file))]);
    const deny = async (trace: string, to = 'updated') => {
      const before = files();
      await expect(renameMpxLocal(cg, trace, to)).rejects.toThrow();
      expect(files()).toEqual(before);
    };
    for (const symbol of ['one.mpx#refresh', 'api.ts#helper', 'unsafe.js#refresh', 'unsafe.js#shadow',
      'unsafe.js#mentioned', 'unsafe.js#noted', 'unsafe.js#indirect', 'unsafe.js#visible']) await deny(key(symbol));
    const selected = key('other.ts#independent');
    await deny(selected, 'run');
    await deny(selected, 'await');
    await deny(selected.replace('other.ts#', '../other.ts#'));
    write('extra.mpx', '<script src="./other.ts"></script>');
    await deny(selected);
    unlinkSync(join(dir, 'extra.mpx'));
    write('other.ts', source + ' ');
    await deny(selected);
    if (process.platform !== 'win32') {
      unlinkSync(join(dir, 'other.ts'));
      symlinkSync('api.ts', join(dir, 'other.ts'));
      await deny(selected);
      unlinkSync(join(dir, 'other.ts'));
    }
    write('other.ts', source);
    expect(await renameMpxLocal(cg, selected, 'updated')).toMatchObject({ path: 'other.ts', edits: 2 });
    expect(readFileSync(join(dir, 'other.ts'), 'utf8')).toBe(source.replaceAll('independent', 'updated'));
    await cg.sync();
    await deny(selected, 'second');
    expect(key('other.ts#updated')).not.toEqual(selected);
  } finally {
    cg.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60000);

it('isolates ordinary definitions while same-named framework handlers appear and disappear', async () => {
  const page = `<template><button bindtap="refresh"/></template>
<script>
import {createPage} from '@mpxjs/core'
createPage({methods:{
  refresh(){}
}})
</script>`;
  const ordinary = 'function refresh(){}; export function run(){refresh()}';
  await indexed({ 'one.mpx': page, 'other.ts': ordinary }, async (cg, write, compare) => {
    const check = async (paths: string[], old?: string) => {
      if (old) expect(() => cg.mpx({ symbol: old })).toThrow(/Stale/);
      const definitions = cg.getNodesByName('refresh').filter(n => n.language === 'typescript');
      expect(definitions).toMatchObject([{ filePath: 'other.ts', kind: 'function', startLine: 1 }]);
      const run = cg.getNodesByName('run')[0]!;
      expect(cg.getCallees(run.id).map(c => c.node.id)).toEqual([definitions[0]!.id]);

      const filter = { symbol: 'refresh', language: 'mpx' };
      const exact = cg.mpx(filter);
      const search = cg.mpx({ ...filter, search: true });
      expect(exact.candidates?.map(b => b.path)).toEqual(paths);
      expect(search.candidates?.map(b => b.traceKey)).toEqual(exact.candidates?.map(b => b.traceKey));
      expect(search.truncated).toBe(false);
      const selected = cg.mpx({ ...filter, file: 'one.mpx' });
      expect(selected.candidates).toMatchObject([{ key: 'one.mpx#refresh', path: 'one.mpx', line: 5 }]);
      const key = selected.candidates![0]!.traceKey;
      expect(cg.mpx({ symbol: key, file: 'two.mpx' }).candidates).toEqual([]);
      expect(cg.mpx({ symbol: key, direction: 'in', kinds: ['binds'] }).edges)
        .toMatchObject([{ src: 'one.mpx#@tap:0', path: 'one.mpx', line: 1 }]);

      const local = cg.mpx({ symbol: 'other.ts#refresh' }).candidates![0]!.traceKey;
      await expect(renameMpxLocal(cg, local, 'updated')).rejects.toThrow(/collides/);
      expect(readFileSync(join(cg.getProjectRoot(), 'other.ts'), 'utf8')).toBe(ordinary);
      for (const path of paths) expect(readFileSync(join(cg.getProjectRoot(), path), 'utf8')).toBe(page);
      return key;
    };

    const single = await check(['one.mpx']);
    write('two.mpx', page);
    await cg.sync();
    const multiple = await check(['one.mpx', 'two.mpx'], single);
    await compare();
    write('two.mpx');
    await cg.sync();
    await check(['one.mpx'], multiple);
    expect(cg.mpx({ symbol: 'two.mpx#refresh' }).candidates).toEqual([]);
    await compare();
  });
}, 60000);
