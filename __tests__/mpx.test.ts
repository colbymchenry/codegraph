import { beforeAll, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { indexed } from './helpers/mpx-indexed';
import { CodeGraph } from '../src';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { extractFromSource } from '../src/extraction/tree-sitter';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['mpx']);
});

it('keeps only unique instance handlers and literal registrations, with original columns', () => {
  const source = `<!-- <script>createPage({ wrong() {} })</script> -->
<template><X bind:tap="save" catchpress="{{save}}" bindother="duplicate" bindfoo="outside" /></template>
<script lang="ts">function outside() {}
createPage({ methods: { save(x: number) { outside() }, duplicate() {}, duplicate() {} } })</script>
<script name="json">module.exports = { usingComponents: { X: dynamic, Y: './a', Y: './b' } }</script>`;
  const r = extractFromSource('page.mpx', source);
  expect(r.errors).toEqual([]);
  expect(r.nodes.find(n => n.name === 'outside')).toMatchObject({ startLine: 3, startColumn: 18 });
  const save = r.nodes.find(n => n.name === 'save')!;
  expect(save).toMatchObject({ startLine: 4, startColumn: 24 });
  expect(r.unresolvedReferences.find(ref => ref.referenceName === 'outside')).toMatchObject({ fromNodeId: save.id });
  expect(r.nodes.filter(n => n.kind === 'property')).toEqual([]);
  expect(r.edges.filter(e => e.metadata?.binding)).toMatchObject([{ target: save.id, line: 2, column: 13 }]);
});

it('joins routes, registrations and actual uses in both directions and converges after edits and deletes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-mpx-'));
  const write = (file: string, text: string) => fs.writeFileSync(path.join(dir, file), text);
  const page = (method: string, button: string) => `<template><Button bindpress="${method}"/></template>
<script>createPage({ methods: { ${method}() {} } })</script>
<script type="application/json">{ "usingComponents": { "Button": "./${button}", "Unused": "./other" } }</script>`;
  write('app.mpx', `<script name="json">const pages = ['./home']; module.exports = { pages }</script>`);
  write('home.mpx', page('save', 'button'));
  write('button.mpx', '<template/>');
  write('tsconfig.json', JSON.stringify({ compilerOptions: { paths: { '*': ['wrong/*'] } } }));
  write('other.mpx', '<script>createComponent({ methods: { save() {} } })</script>');
  let cg = await CodeGraph.init(dir);
  try {
    await cg.indexAll();
    const nodes = () => cg.getNodesInFiles(cg.getFiles().map(f => f.path));
    const snapshot = () => {
      const all = nodes();
      return { nodes: all.map(n => n.id).sort(), edges: cg.getOutgoingEdgesFrom(all.map(n => n.id)).map(e => JSON.stringify(e)).sort() };
    };
    const checkRebuild = async () => {
      const before = snapshot();
      cg.destroy();
      cg = await CodeGraph.recreate(dir);
      await cg.indexAll();
      expect(snapshot()).toEqual(before);
    };
    const route = nodes().find(n => n.kind === 'route')!;
    expect(route.name).toBe('/home');
    const home = cg.getCallees(route.id)[0]!.node;
    expect(home.filePath).toBe('home.mpx');
    const calls = () => cg.getCallees(home.id).filter(c => c.edge.kind === 'calls').map(c => c.node.name).sort();
    expect(calls()).toEqual(['button', 'save']);
    const save = cg.getNodesInFile('home.mpx').find(n => n.name === 'save')!;
    expect(cg.getCallers(save.id, 2).map(c => c.node.id)).toEqual([home.id, route.id]);
    const unused = nodes().find(n => n.name === 'Unused')!;
    expect(cg.getOutgoingEdges(unused.id)).toMatchObject([{ kind: 'references', line: 3 }]);
    write('button.ali.mpx', '<template/>');
    await cg.sync();
    expect(calls()).toEqual(['save']);
    await checkRebuild();
    write('home.mpx', page('send', 'other'));
    await cg.sync();
    expect(calls()).toEqual(['other', 'send']);
    await checkRebuild();
    fs.unlinkSync(path.join(dir, 'other.mpx'));
    await cg.sync();
    expect(calls()).toEqual(['send']);
    await checkRebuild();
    fs.unlinkSync(path.join(dir, 'home.mpx'));
    await cg.sync();
    expect(cg.getCallees(route.id)).toEqual([]);
    await checkRebuild();
  } finally {
    cg.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 60000);

it('reads standalone JSON5 and suppresses platform-specific and computed bindings', () => {
  const r = extractFromSource('app.mpx', `<json>{pages:['./home'], usingComponents:{card:'./card'}}</json>
<template><card bindtap="buy"/></template><template mode="ali"><card bindtap="refund"/></template>
<script>createPage({ buy() {}, refund() {} })</script>`);
  expect(r.nodes.filter(n => n.kind === 'route' || n.kind === 'property').map(n => n.name)).toEqual(['/home', 'card']);
  expect(r.edges.filter(e => e.kind !== 'contains')).toEqual([]);
});

it('isolates entries and their global components, scopes traces and refreshes explicit file edits', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpx-scope-'));
  const write = (file: string, text: string) => fs.writeFileSync(path.join(dir, file), text);
  const profiles = ['a', 'b'].map(app => ({ entry: app + '.mpx', mode: 'wx', env: 'test', defines: { SECRET: 'private-value' } }));
  write('.codegraph-mpx.json', JSON.stringify(profiles));
  for (const app of ['a', 'b']) {
    write(app + '.mpx', `<json>{pages:['./page'],usingComponents:{card:'./card-${app}'}}</json>`);
    write('card-' + app + '.mpx', '<template/>');
  }
  const page = (url: string) => `<template><card bindtap="load"/></template>
<script>import mpx from '@mpxjs/core'
Page({data:{count:0}, onShow(){this.load()},load(){mpx.request({url:'${url}',method:'GET',headers:{secret:'private-value'}})}})</script>`;
  write('page.mpx', page('/initial'));
  const cg = await CodeGraph.init(dir);
  try {
    await cg.indexAll();
    expect((await cg.sync()).mpx).toMatchObject({ profilesBuilt: 0, scriptReads: 0 });
    const candidates = cg.mpx({ symbol: 'load' }).candidates!;
    expect(candidates).toHaveLength(2);
    const key = candidates[0]!.traceKey;
    expect(() => cg.mpx({ symbol: key, scope: 1 })).toThrow(/mismatched/);
    for (const scope of [0, 1]) {
      const graph = cg.mpx({ scope, symbol: 'page.mpx#$component', kinds: ['uses'] });
      expect(graph.edges?.map(e => e.dst)).toEqual(['card-' + ['a','b'][scope] + '.mpx#$component']);
    }
    const context = cg.mpx({ scope: 0, page: 'page.mpx', maxChars: 5 });
    expect(context.page?.possibleRequests).toHaveLength(1);
    expect(context.reasons).toContain('maxChars');
    expect(JSON.stringify(context)).not.toContain('private-value');
    expect([...context.candidates!, ...context.nodes!, ...context.edges!].map(n => n.excerpt ?? '').join('')).toHaveLength(5);
    expect(cg.mpx({ symbol: key, language: 'typescript' }).candidates).toEqual([]);
    write('page.mpx', page('/new'));
    await cg.indexFiles(['page.mpx']);
    expect(() => cg.mpx({ symbol: key })).toThrow(/Stale/);
    expect(cg.mpx({ scope: 0, symbol: 'GET /new' }).candidates).toHaveLength(1);
    expect(cg.mpx({ scope: 0, symbol: 'GET /initial' }).candidates).toEqual([]);
  } finally {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps both routes when a single physical package has two logical mounts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpx-mount-'));
  fs.mkdirSync(path.join(dir, 'pkg'));
  fs.writeFileSync(path.join(dir, 'app.mpx'), "<json>{packages:['./pkg/app?root=a','./pkg/app?root=b']}</json>");
  fs.writeFileSync(path.join(dir, 'pkg/app.mpx'), "<json>{pages:['./page']}</json>");
  fs.writeFileSync(path.join(dir, 'pkg/page.mpx'), '<template><button bindtap="go"/></template><script src="./page.js"/>');
  fs.writeFileSync(path.join(dir, 'pkg/page.js'), 'Page({ go() {} })');
  const cg = await CodeGraph.init(dir);
  try {
    await cg.indexAll();
    const { ToolHandler } = await import('../src/mcp/tools');
    const answer = await new ToolHandler(cg).execute('codegraph_explore', { query: 'pkg/page.mpx go' });
    for (const name of ['a', 'b']) {
      expect(answer.content[0]!.text).toContain('mount ' + name);
      const trace = cg.mpx({ symbol: '/' + name + '/page', kinds: ['routes_to'] });
      expect(trace.edges).toHaveLength(1);
      expect(trace.nodes?.map(n => n.mount)).toEqual([name, name]);
    }
  } finally {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('requires a direct framework factory when there is no SFC', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpx-script-'));
  const file = path.join(dir, 'index.ts');
  const source = "import {createPage as page} from '@mpxjs/core'\n";
  fs.writeFileSync(file, source + 'export {page}');
  const cg = await CodeGraph.init(dir);
  try {
    await cg.indexAll();
    expect(cg.mpx().profiles).toHaveLength(0);
    fs.writeFileSync(file, source + 'page({onLoad(){}})');
    await cg.sync();
    expect(cg.mpx({ symbol: 'onLoad' }).candidates).toMatchObject([{ path: 'index.ts', line: 2 }]);
  } finally {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('reuses unaffected package entries and rebuilds readers of shared code', async () => {
  const page = (method: string) => `<script>import {shared} from '../common'
import {local} from './private'
Page({${method}(){shared();local()}})</script>`;
  const files: Record<string, string> = {
    'common.ts': 'export function shared() {}',
    'unused.ts': 'export function alternate() {}',
  };
  for (const root of ['a', 'b']) {
    files[root + '/package.json'] = '{}';
    files[root + '/app.mpx'] = `<script name="json">module.exports=require('./pages')</script>`;
    files[root + '/pages.js'] = "module.exports={pages:['./page']}";
    files[root + '/page.mpx'] = page('load');
    files[root + '/private.ts'] = 'export function local() {}';
  }
  await indexed(files, async (cg, write, compare) => {
    expect(cg.mpx({ symbol: 'load' }).candidates).toHaveLength(2);
    write('a/page.mpx', page('save'));
    expect((await cg.sync()).mpx?.profilesBuilt).toBe(1);
    expect(cg.mpx({ symbol: 'load' }).candidates?.map(b => b.path)).toEqual(['b/page.mpx']);
    await compare();
    write('a/private.ts', '\nexport function local() {}');
    const local = (await cg.sync()).mpx!;
    expect(local.profilesBuilt).toBe(1);
    // The second entry's private module and unused.ts need verification
    // only, not an additional read during graph construction.
    expect(local.scriptReads).toBeLessThan(Object.keys(files).filter(f => !f.endsWith('.json')).length * 2);

    expect(cg.mpx({ symbol: 'local' }).candidates?.map(b => b.line)).toEqual([2, 1]);
    await compare();
    write('common.ts', '\nexport function shared() {}');
    expect((await cg.sync()).mpx?.profilesBuilt).toBe(2);
    expect(cg.mpx({ symbol: 'shared' }).candidates?.map(b => b.line)).toEqual([2, 2]);
    await compare();
    write('a/private.ts', "import {alternate} from '../unused'; export function local(){alternate()}");
    expect((await cg.sync()).mpx?.profilesBuilt).toBe(1);
    expect(cg.mpx({ symbol: 'alternate', direction: 'in' }).edges?.[0]?.src).toBe('a/private.ts#local');
    await compare();
    write('b/pages.js', 'module.exports={pages:[]}');
    expect((await cg.sync()).mpx?.profilesBuilt).toBe(1);
    expect(cg.mpx({ symbol: 'load' }).candidates).toEqual([]);
    await compare();
  });
});

it('surfaces scoped evidence only for exact Mpx inputs and excludes changed dependencies', async () => {
  const { ToolHandler } = await import('../src/mcp/tools');
  const file = 'src/tray.mpx';
  await indexed({
    'src/tray.wxml': '<button bindtap="pick"/>',
    [file]: '<template src="./tray.wxml"/>\n<script>Component({methods:{pick(){this.triggerEvent("choose")}}})</script>',
    'src/garden.mpx': '<template><tray bind:choose="plant"/></template>\n<script>Page({plant(){}})</script>\n<json>{usingComponents:{tray:"./tray"}}</json>',
  }, async (cg, write) => {
    const handler = new ToolHandler(cg);
    const read = async (tool: string, args: Record<string, unknown>) =>
      (await handler.execute('codegraph_' + tool, args)).content[0]!.text;
    const symbol = 'pick';
    const query = file + ' ' + symbol;
    const explore = await read('explore', { query });
    expect(explore).toContain('Mpx — indexed relations');
    expect(explore).toContain('src/garden.mpx#plant');
    expect(explore).toContain('binds, src/tray.wxml:1');
    expect(await read('node', { file, symbol })).toContain('src/garden.mpx#plant');
    expect(await read('node', { file: 'missing.mpx', symbol })).not.toContain('Mpx — indexed relations');
    const impact = await read('impact', { file, symbol });
    expect(impact).toContain('src/tray.mpx#@tap:0');
    expect(impact.split('Mpx — indexed relations')[1]).not.toContain('#plant');
    write('src/tray.wxml', '<button bindtap="skip"/>');
    expect(await read('node', { file, symbol })).not.toContain('Mpx — indexed relations');
    write('src/tray.wxml', '<button bindtap="pick"/>');
    write('src/garden.mpx', '<template/>');
    expect(await read('node', { file, symbol })).not.toContain('Mpx — indexed relations');
  });
});

it('traces a pinned component through its external script only while both files match', async () => {
  const { ToolHandler } = await import('../src/mcp/tools');
  const component = '<script lang="ts" src="./tray.ts"></script>';
  const script = 'Component({ methods: { pick() { this.triggerEvent("choose") } } })';
  await indexed({
    'tray.mpx': component,
    'tray.ts': script,
    'garden.mpx': '<template src="./garden.wxml"/><script src="./garden.js"/>' +
      '<json>{usingComponents:{tray:"./tray"}}</json>',
    'garden.wxml': '<tray bindchoose="plant"/>',
    'garden.js': 'Page({ plant() {} })',
  }, async (cg, write) => {
    const explore = async () => (await new ToolHandler(cg).execute('codegraph_explore', {
      query: 'tray.mpx pick',
    })).content[0]!.text;
    expect(await explore()).toContain('garden.mpx#plant');
    expect(cg.mpx({ file: 'tray.mpx', symbol: 'pick' }).candidates).toEqual([]);
    write('tray.ts', script.replace('choose', 'skip'));
    expect(await explore()).not.toContain('Mpx — indexed relations');
    write('tray.ts', script);
    write('tray.mpx', '<script/>');
    expect(await explore()).not.toContain('Mpx — indexed relations');
    write('tray.mpx', component);
    write('garden.mpx', '<template/>');
    expect(await explore()).not.toContain('Mpx — indexed relations');
  });
});

it('watches external templates and build profiles that are absent from the source index', async () => {
  const { __emitWatchEventForTests } = await import('../src/sync/watcher');
  await indexed({ 'panel.mpx': '<template src="./panel.wxml"/><script>Page({save(){}})</script>' }, async (cg, write) => {
    expect(cg.watch({ inertForTests: true, debounceMs: 10000 })).toBe(true);
    try {
      await cg.waitUntilWatcherReady();
      write('panel.wxml', '<button bindtap="save"/>');
      write('.codegraph-mpx.json', '[{"mode":"wx","env":"test"}]');
      for (const file of ['panel.wxml', '.codegraph-mpx.json']) __emitWatchEventForTests(cg.getProjectRoot(), file);
      expect(cg.getPendingFiles().map(p => p.path).sort()).toEqual(['.codegraph-mpx.json', 'panel.wxml']);
    } finally { cg.unwatch(); }
  });
});

it('exposes the Mpx tool only when requested and treats an unknown revision as recoverable', async () => {
  const { ToolHandler } = await import('../src/mcp/tools');
  await indexed({ 'page.mpx': '<script>Page({save(){}})</script>' }, async cg => {
    try {
      vi.stubEnv('CODEGRAPH_MCP_TOOLS', undefined);
      expect(new ToolHandler(cg).getTools().map(t => t.name)).not.toContain('codegraph_mpx');
      vi.stubEnv('CODEGRAPH_MCP_TOOLS', 'explore,mpx');
      const handler = new ToolHandler(cg);
      expect(handler.getTools().map(t => t.name)).toContain('codegraph_mpx');
      const ok = await handler.execute('codegraph_mpx', { symbol: 'page.mpx#save' });
      expect(JSON.parse(ok.content[0]!.text!).candidates[0].name).toBe('save');
      const empty = await handler.execute('codegraph_mpx', { revision: '' });
      expect(empty.isError).not.toBe(true);
      expect(empty.content[0]!.text).toContain('Invalid Mpx revision');
      const missing = await handler.execute('codegraph_mpx', { revision: 'absent-branch' });
      expect(missing.isError).not.toBe(true);
      expect(missing.content[0]!.text).toContain('Unknown Mpx revision');
    } finally { vi.unstubAllEnvs(); }
  });
});
