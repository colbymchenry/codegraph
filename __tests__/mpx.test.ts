import { beforeAll, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as path from 'path';
import { indexed } from './helpers/mpx-indexed';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { extractFromSource } from '../src/extraction/tree-sitter';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['mpx']);
});

it('extracts script definitions and rejects dynamic and duplicate registrations, with original columns', async () => {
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
  await indexed({ 'page.mpx': source, 'a.mpx': '<template/>', 'b.mpx': '<template/>' }, async cg => {
    expect(cg.getNodesInFile('page.mpx').filter(n => n.kind === 'property')).toEqual([]);
  });
});

it('recognizes native instance methods only on an unambiguous global constructor', () => {
  const extract = (script: string) => extractFromSource('home.mpx',
    `<template><button bindtap="save"/></template>\n<script>${script}</script>`);
  const component = 'Component({ methods: { save() {} } })';
  const unrelated = extract('import {createPage} from "./unrelated"; createPage({ methods: { save() {} } })');
  expect(unrelated.nodes.filter(n => n.kind === 'method')).toEqual([]);
  const result = extract(component);
  const methods = result.nodes.filter(n => n.kind === 'method');
  expect(methods).toMatchObject([{ name: 'save', startLine: 2, startColumn: 31 }]);
  for (const prefix of ['import { other as Component } from "./other";', 'const { Component } = api;', 'Page({});']) {
    const other = extract(prefix + component);
    expect(other.nodes.filter(n => n.kind === 'method')).toEqual([]);
  }
});

it('joins routes, registrations and actual uses in both directions and converges after edits and deletes', async () => {
  const page = (method: string, button: string) => `<template><Button bindpress="${method}"/></template>
<script>createPage({ methods: { ${method}() {} } })</script>
<script type="application/json">{ "usingComponents": { "Button": "./${button}", "Unused": "./other" } }</script>`;
  await indexed({
    'app.mpx': "<script name='json'>const pages = ['./home']; module.exports = { pages }</script>",
    'home.mpx': page('save', 'button'),
    'button.mpx': '<template/>',
    'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '*': ['wrong/*'] } } }),
    'other.mpx': '<script>createComponent({ methods: { save() {} } })</script>',
  }, async (cg, write, checkRebuild) => {
    const nodes = () => cg.getNodesInFiles(cg.getFiles().map(f => f.path));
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
    write('other.mpx');
    await cg.sync();
    expect(calls()).toEqual(['send']);
    await checkRebuild();
    write('home.mpx');
    await cg.sync();
    expect(cg.getCallees(route.id)).toEqual([]);
    expect(cg.getNodesByKind('route')).toEqual([]);
    await checkRebuild();
  });
}, 60000);

it('keeps external JSON sites on routes and registrations through config-only edits', async () => {
  await indexed({
    'app.mpx': '<json src="./app.json"/>',
    'app.json': '{"pages":[\n"home"]}',
    'home.mpx': '<template><card/></template>\n<json src="./home.json"/>',
    'home.json': '{"usingComponents":{\n\n"card":"./first"}}',
    'first.mpx': '<template/>',
    'second.mpx': '<template/>',
  }, async (cg, write, compare) => {
    const routes = () => cg.getNodesInFile('app.mpx').filter(n => n.kind === 'route');
    const home = cg.getNodesInFile('home.mpx').find(n => n.kind === 'component')!;
    expect(routes()).toMatchObject([{ name: '/home', startLine: 1 }]);
    expect(cg.getOutgoingEdges(routes()[0]!.id)).toMatchObject([{
      target: home.id, kind: 'calls', line: 2, metadata: { sourceFile: 'app.json', registeredAt: 'app.json:2' },
    }]);
    const check = (file: string, line: number) => {
      const registration = cg.getNodesInFile('home.mpx').filter(n => n.kind === 'property');
      expect(registration).toMatchObject([{ name: 'card', startLine: 2 }]);
      const target = cg.getNodesInFile(file).find(n => n.kind === 'component')!;
      expect(cg.getOutgoingEdges(registration[0]!.id)).toMatchObject([{
        target: target.id, kind: 'references', line, metadata: { sourceFile: 'home.json', registeredAt: 'home.json:' + line },
      }]);
      expect(cg.getOutgoingEdgesFrom([home.id], ['calls'])).toMatchObject([{ target: target.id, line: 1 }]);
    };
    check('first.mpx', 3);
    write('home.json', '{"usingComponents":{"card":"./second"}}');
    write('app.json', '{"pages":[]}');
    await cg.sync();
    expect(routes()).toEqual([]);
    check('second.mpx', 1);
    await compare();
  });
});

it('reads standalone JSON5 and resolves page URLs without loader options', async () => {
  const source = `<json>{pages:['./home.mpx?async=chunk'], usingComponents:{card:'./card'}}</json>
<template><card bindtap="buy"/></template><template mode="ali"><card bindtap="refund"/></template>
<script>createPage({ buy() {}, refund() {} })</script>`;
  const r = extractFromSource('app.mpx', source);
  expect(r.nodes.filter(n => n.kind === 'route')).toEqual([]);
  expect(r.edges.filter(e => e.kind !== 'contains')).toEqual([]);
  await indexed({ 'app.mpx': source, 'home.mpx': '<template/>' }, async (cg) => {
    const registrations = cg.getNodesInFile('app.mpx').filter(n => n.kind === 'property');
    expect(registrations).toMatchObject([{ name: 'card', signature: './card', startLine: 1 }]);
    expect(cg.getCallees(registrations[0]!.id)).toEqual([]);
    const routes = cg.getNodesByKind('route');
    expect(routes).toMatchObject([{ name: '/home', filePath: 'app.mpx', startLine: 1 }]);
    expect(cg.getCallees(routes[0]!.id)).toMatchObject([{ node: { filePath: 'home.mpx', kind: 'component' } }]);
  });
});

it('links outbound requests only to real local routes as the server changes', async () => {
  const server = "const app = require('express')()\nfunction getItems(req, res){res.json([])}\napp.get('/items', getItems)";
  await indexed({
    'package.json': '{"dependencies":{"express":"^4.0.0"}}',
    'page.mpx': "<script>import mpx from '@mpxjs/core'\nPage({load(){mpx.request({url:'/items',method:'GET'})}})</script>",
    'client.ts': "export function list(){return fetch('/items')}",
  }, async (cg, write, compare) => {
    const check = () => {
      expect(cg.getNodesInFile('page.mpx').filter(n => n.kind === 'route')).toEqual([]);
      expect(cg.getCallees(cg.getNodesByName('list')[0]!.id).map(c => c.node.filePath)).not.toContain('page.mpx');
    };
    check();
    const routes = () => cg.getCallees(cg.getNodesByName('load')[0]!.id)
      .filter(c => c.node.kind === 'route').map(c => c.node.name);
    expect(routes()).toEqual([]);
    write('server.ts', server);
    await cg.sync();
    expect(routes()).toEqual(['GET /items']);
    const route = cg.getNodesInFile('server.ts').find(n => n.kind === 'route')!;
    expect(cg.getCallers(route.id).map(c => c.node.name)).toContain('load');
    write('server.ts', server.replace('/items', '/other'));
    await cg.sync();
    check();
    expect(routes()).toEqual([]);
    write('server.ts', server);
    await cg.sync();
    expect(routes()).toEqual(['GET /items']);
    await compare();
  });
});

it('links mapped fields to the namespaced store state in both directions', async () => {
  const store = (key: string) => "import {createStore} from '@mpxjs/core'\n" +
    "export default createStore({modules:{cart:{state:{" + key + ":1}}}})";
  await indexed({
    'page.mpx': "<template>{{count}}</template><script>import store from './store'\n" +
      "Page({computed:{...store.mapState('cart',['count'])}})</script>",
    'store.js': store('count'),
  }, async (cg, write, compare) => {
    const field = cg.getNodesInFile('page.mpx').find(n => n.name === 'count' && n.kind === 'field')!;
    const state = cg.getNodesInFile('store.js').find(n => n.kind === 'property' && n.name === 'cart.count')!;
    const reference = { source: field.id, target: state.id, kind: 'references', line: 2 };
    expect(cg.getOutgoingEdges(field.id)).toContainEqual(expect.objectContaining(reference));
    expect(cg.getIncomingEdges(state.id)).toContainEqual(expect.objectContaining(reference));
    write('store.js', store('other'));
    await cg.sync();
    expect(cg.getIncomingEdges(state.id)).toEqual([]);
    await compare();
  });
});

it('keeps both routes when a single physical package has two logical mounts', async () => {
  await indexed({
    'app.mpx': "<json>{packages:['./pkg/app?root=a','./pkg/app?root=b']}</json>",
    'pkg/app.mpx': "<json>{pages:['./page']}</json>",
    'pkg/page.mpx': '<template><button bindtap="go"/></template><script src="./page.js"/>',
    'pkg/page.js': 'Page({ go() {} })',
  }, async (cg, write, compare) => {
    const check = (names: string[]) => {
      const routes = cg.getNodesByKind('route');
      expect(routes.map(n => n.name).sort()).toEqual(names);
      for (const route of routes) {
        expect(route.filePath).toBe('pkg/app.mpx');
        expect(cg.getCallees(route.id)).toMatchObject([{ node: { filePath: 'pkg/page.mpx', kind: 'component' } }]);
      }
    };
    check(['/a/page', '/b/page']);
    write('app.mpx', "<json>{packages:['./pkg/app?root=b']}</json>");
    await cg.sync();
    check(['/b/page']);
    await compare();
  });
});

it('requires a direct framework factory when there is no SFC', async () => {
  const source = "import {createPage as page} from '@mpxjs/core'\n";
  await indexed({ 'index.ts': source + 'export {page}' }, async (cg, write, compare) => {
    expect(cg.getNodesByName('onLoad')).toEqual([]);
    write('index.ts', source + 'page({onLoad(){}})');
    await cg.sync();
    expect(cg.getNodesByName('onLoad')).toMatchObject([{ filePath: 'index.ts', startLine: 2 }]);
    await compare();
  });
});

it('keeps private imports local and updates both readers of shared code', async () => {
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
    const callers = (file: string, name: string) => {
      const node = cg.getNodesInFile(file).find(n => n.name === name)!;
      return cg.getCallers(node.id).filter(c => c.edge.kind === 'calls').map(c => c.node.filePath).sort();
    };
    expect(cg.getNodesByName('load')).toHaveLength(2);
    write('a/page.mpx', page('save'));
    await cg.sync();
    expect(cg.getNodesByName('load').map(n => n.filePath)).toEqual(['b/page.mpx']);
    await compare();
    write('a/private.ts', '\nexport function local() {}');
    await cg.sync();
    expect(callers('a/private.ts', 'local')).toEqual(['a/page.mpx']);
    expect(callers('b/private.ts', 'local')).toEqual(['b/page.mpx']);
    expect(cg.getNodesByName('local').filter(n => n.kind === 'function').map(n => n.startLine).sort()).toEqual([1, 2]);
    await compare();
    write('common.ts', '\nexport function shared() {}');
    await cg.sync();
    expect(callers('common.ts', 'shared')).toEqual(['a/page.mpx', 'b/page.mpx']);
    await compare();
    write('a/private.ts', "import {alternate} from '../unused'; export function local(){alternate()}");
    await cg.sync();
    expect(callers('unused.ts', 'alternate')).toEqual(['a/private.ts']);
    await compare();
    const routes = (file: string) => cg.getNodesInFile(file).filter(n => n.kind === 'route');
    expect(routes('b/pages.js')).toHaveLength(1);
    write('b/pages.js', 'module.exports={pages:[]}');
    await cg.sync();
    expect(routes('b/pages.js')).toEqual([]);
    expect(routes('a/pages.js')).toHaveLength(1);
    await compare();
  });
});

it('uses the existing CLI and MCP tools for Mpx projects', async () => {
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
    'src/tray.wxml': '\n'.repeat(5) + '<button bindtap="pick"/>',
    [file]: '<template src="./tray.wxml"/>\n<script>Component({methods:{pick(){\n' +
      'this.triggerEvent("choose")\nthis.triggerEvent("choose")\n}}})</script>',
    'src/garden.mpx': page('plant'),
  }, async (cg, write, compare) => {
    const pick = cg.getNodesInFile(file).find(n => n.name === 'pick')!;
    const plant = cg.getNodesInFile('src/garden.mpx').find(n => n.name === 'plant' && n.kind === 'method')!;
    const targets = () => [...new Set(cg.getCallees(pick.id).map(c => c.node.name))];
    const sites = () => cg.getOutgoingEdges(pick.id).filter(e => e.target === plant.id).map(e => e.line).sort();
    expect(sites()).toEqual([3, 4]);
    expect(targets()).toEqual(['plant']);
    expect(cg.getCallers(plant.id).some(c => c.node.id === pick.id)).toBe(true);
    expect(cg.getImpactRadius(plant.id).nodes.has(pick.id)).toBe(true);
    const read = async (tool: string, args: Record<string, unknown>) =>
      (await new ToolHandler(cg).execute('codegraph_' + tool, args)).content[0]!.text;
    expect(await read('explore', { query: 'pick plant' })).toContain('pick → plant');
    expect(await read('node', { file, symbol: 'pick' })).toContain('plant (src/garden.mpx:2)');
    expect(await read('impact', { symbol: 'plant' })).toContain('pick');
    const cli = (...args: string[]) => execFileSync(process.execPath,
      [path.resolve(__dirname, '../dist/bin/codegraph.js'), ...args], { cwd: cg.getProjectRoot(), encoding: 'utf8' });
    expect(cg.getCallers(pick.id)).toMatchObject([{
      edge: { line: 6, metadata: { registeredAt: 'src/tray.wxml:6', sourceFile: 'src/tray.wxml' } },
    }]);
    expect(cli('callers', 'pick')).toContain('src/tray.wxml:6');
    expect(JSON.parse(cli('callers', 'pick', '--json')).callers).toMatchObject([{
      filePath: file, callSites: [{ filePath: 'src/tray.wxml', lines: [6] }],
    }]);
    expect(JSON.parse(cli('callees', 'pick', '--json')).callees).toMatchObject([{ name: 'plant', lines: [3, 4] }]);
    write('src/garden.mpx', page('plant').replace('<template>', '<template><tray/>'));
    await cg.sync();
    expect(sites()).toEqual([3, 4]);
    await compare();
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
    expect(cg.getNodesInFile('tray.mpx').filter(n => n.name === 'pick')).toEqual([]);
    expect(cg.getNodesByName('pick')).toMatchObject([{ filePath: 'tray.ts', startLine: 1 }]);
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

it('watches external templates and project build configuration', async () => {
  const { __emitWatchEventForTests } = await import('../src/sync/watcher');
  await indexed({ 'panel.mpx': '<template src="./panel.wxml"/><script>Page({save(){}})</script>' }, async (cg, write) => {
    expect(cg.watch({ inertForTests: true, debounceMs: 10000 })).toBe(true);
    try {
      await cg.waitUntilWatcherReady();
      write('panel.wxml', '<button bindtap="save"/>');
      write('mpx.config.js', 'module.exports={mode:"wx"}');
      for (const file of ['panel.wxml', 'mpx.config.js']) __emitWatchEventForTests(cg.getProjectRoot(), file);
      expect(cg.getPendingFiles().map(p => p.path).sort()).toEqual(['mpx.config.js', 'panel.wxml']);
    } finally { cg.unwatch(); }
  });
});
