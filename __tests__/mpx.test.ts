import { beforeAll, expect, it } from 'vitest';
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

it('recognizes native instance methods only on an unambiguous global constructor', () => {
  const extract = (script: string) => extractFromSource('home.mpx',
    `<template><button bindtap="save"/></template>\n<script>${script}</script>`);
  const component = 'Component({ methods: { save() {} } })';
  const result = extract(component);
  const methods = result.nodes.filter(n => n.kind === 'method');
  expect(methods).toMatchObject([{ name: 'save', startLine: 2, startColumn: 31 }]);
  expect(result.edges.filter(e => e.metadata?.binding)).toMatchObject([{ target: methods[0]!.id }]);
  for (const prefix of ['import { other as Component } from "./other";', 'const { Component } = api;', 'Page({});']) {
    const other = extract(prefix + component);
    expect(other.nodes.filter(n => n.kind === 'method')).toEqual([]);
    expect(other.edges.filter(e => e.metadata?.binding)).toEqual([]);
  }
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
    for (const name of ['a', 'b']) {
      const route = cg.getNodesInFile('pkg/app.mpx').find(n => n.name === '/' + name + '/page')!;
      expect(cg.getCallees(route.id).map(c => c.node.filePath)).toContain('pkg/page.mpx');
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

it('uses the existing CLI and MCP tools for Mpx projects', async () => {
  const { execFileSync } = await import('node:child_process');
  const { tools } = await import('../src/mcp/tools');
  const cli = path.resolve(__dirname, '../dist/bin/codegraph.js');
  const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  expect(help).toMatch(/^ +explore /m);
  expect(help).not.toMatch(/^ +mpx /m);
  expect(tools.map(tool => tool.name)).not.toContain('codegraph_mpx');
});

it('traces a component event through the ordinary graph and tools across syncs', async () => {
  const { ToolHandler } = await import('../src/mcp/tools');
  const file = 'src/tray.mpx';
  const page = (handler: string) => `<template><tray bind:choose="${handler}"/></template>
<script>Page({plant(){}, sow(){}})</script><json>{usingComponents:{tray:"./tray",plant:"./tray"}}</json>`;
  await indexed({
    'src/tray.wxml': '<button bindtap="pick"/>',
    [file]: '<template src="./tray.wxml"/>\n<script>Component({methods:{pick(){this.triggerEvent("choose")}}})</script>',
    'src/garden.mpx': page('plant'),
  }, async (cg, write, compare) => {
    const pick = cg.getNodesInFile(file).find(n => n.name === 'pick')!;
    const plant = cg.getNodesInFile('src/garden.mpx').find(n => n.name === 'plant' && n.kind === 'method')!;
    const targets = () => cg.getCallees(pick.id).map(c => c.node.name);
    expect(targets()).toEqual(['plant']);
    expect(cg.getCallers(plant.id).some(c => c.node.id === pick.id)).toBe(true);
    expect(cg.getImpactRadius(plant.id).nodes.has(pick.id)).toBe(true);
    const read = async (tool: string, args: Record<string, unknown>) =>
      (await new ToolHandler(cg).execute('codegraph_' + tool, args)).content[0]!.text;
    expect(await read('explore', { query: 'pick plant' })).toContain('pick → plant');
    expect(await read('node', { file, symbol: 'pick' })).toContain('plant (src/garden.mpx:2)');
    expect(await read('impact', { symbol: 'plant' })).toContain('pick');
    expect(cg.getCallers(pick.id).some(c => c.edge.metadata?.registeredAt === 'src/tray.wxml:1')).toBe(true);
    write('src/unrelated.vue', '<template><div/></template>');
    await cg.sync();
    expect(targets()).toEqual(['plant']);
    write('src/tray.wxml', '<button bindtap="skip"/>');
    await cg.sync();
    expect(cg.getCallers(pick.id)).toEqual([]);
    write('src/garden.mpx', page('sow'));
    await cg.sync();
    expect(targets()).toEqual(['sow']);
    write('src/garden.mpx', page('{{dynamic}}'));
    await cg.sync();
    expect(targets()).toEqual([]);
    write('src/garden.mpx', page('plant'));
    await cg.sync();
    expect(targets()).toEqual(['plant']);
    write('src/garden.mpx');
    await cg.sync();
    expect(targets()).toEqual([]);
    await compare();
  });
});

it('uses the source locations of external scripts and removes disconnected calls', async () => {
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
    const targets = () => cg.getNodesInFile('tray.ts').filter(n => n.name === 'pick')
      .flatMap(n => cg.getCallees(n.id).map(c => c.node.filePath));
    expect(targets()).toEqual(['garden.js']);
    expect(cg.mpx({ file: 'tray.mpx', symbol: 'pick' }).candidates).toEqual([]);
    write('tray.ts', script.replace('choose', 'skip'));
    await cg.sync();
    expect(targets()).toEqual([]);
    write('tray.ts', script);
    write('tray.mpx', '<script/>');
    await cg.sync();
    expect(targets()).toEqual([]);
    write('tray.mpx', component);
    await cg.sync();
    expect(targets()).toEqual(['garden.js']);
    write('garden.mpx', '<template/>');
    await cg.sync();
    expect(targets()).toEqual([]);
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
