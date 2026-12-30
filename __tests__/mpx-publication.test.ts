import { MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';
import { expect, it, vi } from 'vitest';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { CodeGraph } from '../src';
import { indexed } from './helpers/mpx-indexed';
import { createDatabase } from '../src/db/sqlite-adapter';
import { Project } from '../src/mpx/project';

const page = (handler: string) => `<template><view bindtap="${handler}"/></template>
<script>Page({${handler}(){this.done(); this.done()},done(){}})</script>`;

it('keeps both call sites within each matching page across explicit file indexing', async () => {
  await indexed({ 'p.mpx': page('save'), 'q.mpx': page('save') }, async (cg, write, compare) => {
    const check = (file: string, name: string) => {
      const nodes = cg.getNodesInFile(file);
      const source = nodes.find(n => n.name === name)!;
      const done = nodes.find(n => n.name === 'done')!;
      const edges = cg.getOutgoingEdgesFrom([source.id], ['calls']);
      expect(edges.map(e => e.target)).toEqual([done.id, done.id]);
      expect(new Set(edges.map(e => e.column)).size).toBe(2);
      expect(cg.getCallers(source.id)).toMatchObject([{ node: { filePath: file }, edge: { line: 1 } }]);
    };
    expect(cg.getNodesByName('absent')).toEqual([]);
    expect(cg.getNodesByName('save').map(n => n.filePath).sort()).toEqual(['p.mpx', 'q.mpx']);
    check('p.mpx', 'save');
    write('p.mpx', page('send'));
    await cg.indexFiles(['p.mpx']);
    expect(cg.getNodesByName('save').map(n => n.filePath)).toEqual(['q.mpx']);
    check('p.mpx', 'send');
    check('q.mpx', 'save');
    await compare();
  });
});

it('locates an external template call in a single-symbol explore without reading unindexed source', async () => {
  const { ToolHandler } = await import('../src/mcp/tools');
  await indexed({
    'tray.mpx': '<template src="./tray.wxml"/>\n<script>Component({methods:{pick(){}}})</script>',
    'tray.wxml': '\n'.repeat(5) + '<button bindtap="pick">Unindexed text</button>',
  }, async (cg) => {
    const result = await new ToolHandler(cg).execute('codegraph_explore', { query: 'pick' });
    const answer = result.content[0]!.text;
    expect(answer).toContain('`tray.wxml:6`');
    expect(answer).not.toContain('tray.mpx:6');
    expect(answer).not.toContain('Unindexed text');
  });
});

it('blocks a changed input during publication and recovers after sync', async () => {
  await indexed({ 'p.mpx': page('save') }, async (cg, write, compare) => {
    const original = Project.prototype.run;
    const hook = vi.spyOn(Project.prototype, 'run').mockImplementationOnce(function(this: Project) {
      original.call(this);
      write('p.mpx', page('after'));
    });
    try {
      write('p.mpx', page('during'));
      await expect(cg.sync()).rejects.toThrow(/input changed/);
    } finally { hook.mockRestore(); }
    await cg.sync();
    expect(cg.getNodesByName('during')).toEqual([]);
    expect(cg.getNodesByName('after')).toHaveLength(1);
    await compare();
  });
});

it('isolates a copied index while retaining ordinary TypeScript calls', async () => {
  await indexed({ 'p.mpx': page('save'), 'plain.ts': 'export function ordinary(){finish()}\nfunction finish(){}' }, async (cg, _write, compare) => {
    const root = cg.getProjectRoot();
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
        fs.writeFileSync(path.join(other, 'p.mpx'), page('changed'));
        await copy.sync();
        expect(copy.getNodesByName('save')).toEqual([]);
        expect(copy.getNodesByName('changed')).toHaveLength(1);
      } finally { copy.uninitialize(); }
      expect(CodeGraph.isInitialized(other)).toBe(false);
      expect(cg.getNodesByName('save')).toHaveLength(1);
      expect(cg.getNodesByName('changed')).toEqual([]);
      expect(ordinaryCalls()).toEqual(['finish']);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    await compare();
  });
});

it('distinguishes global inheritance, local overrides and unused registrations across entries', async () => {
  const app = "<json>{pages:['../home'],usingComponents:{card:'./card',unused:'./extra'}}</json>";
  const home = '<template><card/></template>';
  await indexed({
    'home.mpx': home,
    'a/app.mpx': app, 'a/package.json': '{}', 'a/card.mpx': '<template/>', 'a/extra.mpx': '<template/>',
    'b/app.mpx': app, 'b/package.json': '{}', 'b/card.mpx': '<template/>', 'b/extra.mpx': '<template/>',
    'local.mpx': '<template/>',
  }, async (cg, write, compare) => {
    const uses = () => {
      const home = cg.getNodesInFile('home.mpx').find(n => n.kind === 'component')!;
      return cg.getCallees(home.id).filter(c => c.node.kind === 'component').map(c => c.node.filePath);
    };
    expect(uses()).toEqual([]);
    write('home.mpx', home + "<json>{usingComponents:{card:'./local'}}</json>");
    await cg.sync();
    expect(uses()).toEqual(['local.mpx']);
    write('home.mpx', home);
    await cg.sync();
    expect(uses()).toEqual([]);
    write('a/app.mpx');
    await cg.sync();
    expect(uses()).toEqual(['b/card.mpx']);
    await compare();
  });
});

it('resolves the same platform variant for routes, registrations and template calls', async () => {
  await indexed({
    'mpx.config.js': "module.exports={mode:'ios',env:'test'}",
    'app.mpx': "<template><item/></template><json>{pages:['./item'],usingComponents:{item:'./item'}}</json>",
    'item.mpx': '<template/>',
  }, async (cg, write, compare) => {
    const check = (file: string) => {
      const nodes = cg.getNodesInFile('app.mpx');
      const target = cg.getNodesInFile(file).find(n => n.kind === 'component')!;
      for (const kind of ['route', 'component', 'property']) {
        const source = nodes.find(n => n.kind === kind)!;
        const edges = cg.getOutgoingEdgesFrom([source.id], [kind === 'property' ? 'references' : 'calls']);
        expect(edges.map(e => e.target)).toEqual([target.id]);
      }
    };
    check('item.mpx');
    for (const name of ['item.rn.mpx', 'item.ios.mpx']) {
      write(name, '<template/>');
      await cg.sync();
      check(name);
      await compare();
    }
    write('item.ios.mpx');
    write('item.rn.mpx');
    await cg.sync();
    check('item.mpx');
    await compare();
  });
});

it('rolls back the temporary script before restoring the last removed page and its callers', async () => {
  const source = page('submitMpx');
  await indexed({ 'app.mpx': source, 'ordinary.ts': 'export function keep(){}' }, async (cg, write, compare) => {
    const files = () => cg.getFiles().map(f => [f.path, f.contentHash]).sort();
    const initialFiles = files();
    const original = cg.getNodesByName('submitMpx')[0]!;
    const calls = cg.getOutgoingEdgesFrom([original.id], ['calls']);
    expect(calls).toHaveLength(2);
    const checkWithdrawn = () => {
      expect(cg.getFile('app.mpx')).toBeNull();
      expect(cg.getNodesByName('submitMpx')).toEqual([]);
      expect(cg.getNodesByName('keep')).toHaveLength(1);
      expect(cg.getIncomingEdges(original.id)).toEqual([]);
      expect(cg.getOutgoingEdges(original.id)).toEqual([]);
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
    const restored = cg.getNodesByName('submitMpx')[0]!;
    expect(cg.getOutgoingEdgesFrom([restored.id], ['calls'])).toEqual(calls);
    expect(cg.getCallers(restored.id)).toMatchObject([{ node: { filePath: 'app.mpx' }, edge: { line: 1 } }]);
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
    };
    fs.symlinkSync('logic.ts', link);
    await cg.sync();
    linked();
    fs.unlinkSync(link);
    write('linked.ts', 'export function replacementOnly(){}');
    await cg.sync();
    expect(cg.getNodesByName('replacementOnly')).toHaveLength(1);
    fs.unlinkSync(link);
    fs.symlinkSync('logic.ts', link);
    await cg.sync();
    linked();
    expect(cg.getNodesByName('replacementOnly')).toEqual([]);
    await compare();
  });
}, 60000);

it('keeps the declaration and updates the call site when the page moves', async () => {
  const page = `<script>import {fetchData} from './api'
Page({onShow(){
  fetchData()
}})</script>`;
  const api = 'export function fetchData(){}';
  await indexed({ 'page.mpx': page, 'api.ts': api }, async (cg, write, compare) => {
    const site = (line: number) => {
      const fetchData = cg.getNodesByName('fetchData').find(n => n.kind === 'function')!;
      expect(fetchData).toMatchObject({ filePath: 'api.ts', startLine: 1 });
      expect(cg.getCallers(fetchData.id).filter(c => c.edge.kind === 'calls')).toMatchObject([{
        node: { filePath: 'page.mpx', name: 'onShow' }, edge: { line },
      }]);
    };
    site(3);
    write('page.mpx', '\n' + page);
    await cg.sync();
    site(4);
    await compare();
  });
});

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
    const check = (paths: string[]) => {
      const definitions = cg.getNodesByName('refresh').filter(n => n.language === 'typescript');
      expect(definitions).toMatchObject([{ filePath: 'other.ts', kind: 'function', startLine: 1 }]);
      const run = cg.getNodesByName('run')[0]!;
      expect(cg.getCallees(run.id).map(c => c.node.id)).toEqual([definitions[0]!.id]);

      const exact = cg.getNodesByName('refresh').filter(n => n.language === 'mpx');
      const search = cg.searchNodes('refresh', { languages: ['mpx'] });
      expect(exact.map(n => n.filePath).sort()).toEqual(paths);
      expect(search.map(result => result.node.filePath).sort()).toEqual(paths);
      for (const handler of exact) {
        expect(handler.startLine).toBe(5);
        expect(cg.getCallers(handler.id)).toMatchObject([{ node: { filePath: handler.filePath }, edge: { line: 1 } }]);
        expect(fs.readFileSync(path.join(cg.getProjectRoot(), handler.filePath), 'utf8')).toBe(page);
      }
      expect(fs.readFileSync(path.join(cg.getProjectRoot(), 'other.ts'), 'utf8')).toBe(ordinary);
    };
    check(['one.mpx']);
    write('two.mpx', page);
    await cg.sync();
    check(['one.mpx', 'two.mpx']);
    await compare();
    write('two.mpx');
    await cg.sync();
    check(['one.mpx']);
    expect(cg.getNodesInFile('two.mpx')).toEqual([]);
    await compare();
  });
});

it('refreshes external scripts when an inherited baseUrl changes', async () => {
  const config = (baseUrl: string) => JSON.stringify({ compilerOptions: { baseUrl } });
  await indexed({
    'tsconfig.json': '{"extends":"./tsconfig.base.json"}',
    'tsconfig.base.json': config('a'),
    'p.mpx': '<template><view bindtap="save"/></template><script src="logic.ts"/>',
    'a/logic.ts': 'Page({save(){}})',
    'b/logic.ts': 'Page({save(){}})',
  }, async (cg, write, compare) => {
    const target = () => cg.getCallees(cg.getNodesInFile('p.mpx').find(n => n.kind === 'component')!.id)
      .filter(c => c.node.name === 'save').map(c => c.node.filePath);
    expect(target()).toEqual(['a/logic.ts']);
    write('tsconfig.base.json', config('b'));
    await cg.sync();
    expect(target()).toEqual(['b/logic.ts']);
    await compare();
  });
});

it('skips oversized external templates and picks up a smaller replacement', async () => {
  await indexed({
    'p.mpx': '<template src="./p.wxml"/><script>Page({save(){}})</script>',
    'p.wxml': ' '.repeat(MAX_SOURCE_FILE_SIZE_BYTES + 1),
  }, async (cg, write) => {
    const callers = () => cg.getCallers(cg.getNodesByName('save')[0]!.id);
    expect(callers()).toHaveLength(0);
    write('p.wxml', '<button bindtap="save"/>');
    await cg.sync();
    expect(callers()).toHaveLength(1);
  });
});

it('does not cache a transient template with the previous indexed hash', async () => {
  const source = '<template><button bindtap="save"/></template><script>Page({save(){},send(){}})</script>';
  await indexed({ 'p.mpx': source, 'q.mpx': page('start') }, async (cg, write, compare) => {
    const targets = () => cg.getCallees(cg.getNodesByName('p')[0]!.id).map(c => c.node.name);
    write('p.mpx', source.replace('"save"', '"send"'));
    await cg.indexFiles(['q.mpx']);
    write('p.mpx', source);
    await cg.sync();
    expect(targets()).toEqual(['save']);
    write('p.mpx', source.replace('"save"', '"send"'));
    write('q.mpx', page('start') + '\n');
    await cg.sync({ paths: ['q.mpx'] });
    await cg.sync();
    expect(targets()).toEqual(['send']);
    await compare();
  });
});

it('counts changes to external templates in status and sync', async () => {
  await indexed({
    'p.mpx': '<template src="./p.wxml"/><script>Page({save(){},send(){}})</script>',
    'p.wxml': '<button bindtap="save"/>',
  }, async (cg, write, compare) => {
    write('p.wxml', '<button bindtap="send"/>');
    expect(cg.getChangedFiles().modified).toContain('p.wxml');
    expect((await cg.sync({ paths: ['p.wxml'] })).filesModified).toBe(1);
    expect(cg.getChangedFiles().modified).toEqual([]);
    expect(cg.getCallers(cg.getNodesByName('send')[0]!.id)).toHaveLength(1);
    write('p.wxml');
    expect(cg.getChangedFiles().removed).toContain('p.wxml');
    const removed = await cg.sync();
    expect(removed.filesRemoved).toBe(1);
    expect(removed.removedFilePaths).toContain('p.wxml');
    expect(removed.changedFilePaths ?? []).not.toContain('p.wxml');
    write('p.wxml', '<button bindtap="save"/>');
    expect(cg.getChangedFiles().added).toContain('p.wxml');
    expect((await cg.sync()).filesAdded).toBe(1);
    await compare();
  });
});

it('recomputes only dependent entries for edits to private and shared inputs', async () => {
  const files: Record<string, string> = { 'shared.ts': 'export function shared(){}' };
  for (const dir of ['a', 'b', 'c']) {
    files[dir + '/package.json'] = '{}';
    files[dir + '/app.mpx'] = "<json>{pages:['page']}</json>";
    files[dir + '/page.mpx'] = dir === 'c' ? page('save') :
      '<script>import {shared} from "../shared"; import {local} from "./local"; Page({go(){shared();local()}})</script>';
    files[dir + '/local.ts'] = 'export function local(){}';
  }
  files['a/page.mpx'] = '<script src="./main.ts"/>';
  files['a/main.ts'] = files['b/page.mpx']!.slice(8, -9);
  await indexed(files, async (cg, write, compare) => {
    const entries = async () => {
      const run = vi.spyOn(Project.prototype, 'run');
      try {
        await cg.sync();
        return run.mock.contexts.map(p => p.profile.entry).sort();
      } finally { run.mockRestore(); }
    };
    write('a/main.ts', '\n' + files['a/main.ts']);
    expect(await entries()).toEqual(['a/app.mpx']);
    await compare();
    write('a/local.ts', '\nexport function local(){}');
    expect(await entries()).toEqual(['a/app.mpx']);
    await compare();
    write('shared.ts', '\nexport function shared(){}');
    expect(await entries()).toEqual(['a/app.mpx', 'b/app.mpx']);
    await compare();
    write('c/page.mpx', page('send'));
    expect(await entries()).toEqual(['c/app.mpx']);
    await compare();
  });
});

it('reports stale companion inputs until a failed publication recovers', async () => {
  await indexed({
    'p.mpx': '<template src="./p.wxml"/><script>Page({save(){},send(){}})</script>',
    'p.wxml': '<button bindtap="save"/>',
  }, async (cg, write, compare) => {
    const original = Project.prototype.run;
    const hook = vi.spyOn(Project.prototype, 'run').mockImplementationOnce(function(this: Project) {
      original.call(this);
      write('p.wxml', '<button bindtap="send"/>');
    });
    try {
      write('p.wxml', '<button/>');
      await expect(cg.sync()).rejects.toThrow(/input changed/);
    } finally { hook.mockRestore(); }
    expect(cg.getChangedFiles().modified).toContain('p.wxml');
    write('p.wxml', '<button bindtap="save"/>');
    expect(cg.getChangedFiles().modified).toContain('p.mpx');
    await cg.sync();
    expect(cg.getChangedFiles().modified).toEqual([]);
    await compare();
  });
});

it('discovers a native page when only its script becomes a page', async () => {
  await indexed({
    'p.mpx': '<template/>',
    'local.js': 'export const x = 1',
    'local.json': '{}',
    'local.wxml': '<button bindtap="open"/>',
  }, async (cg, write, compare) => {
    write('local.js', 'Page({open(){}})');
    await cg.sync();
    expect(cg.getCallers(cg.getNodesByName('open')[0]!.id)).toHaveLength(1);
    await compare();
  });
});
