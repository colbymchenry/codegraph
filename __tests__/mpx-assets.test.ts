import { execFileSync } from 'node:child_process';
import type { CodeGraph } from '../src';
import { indexed } from './helpers/mpx-indexed';
import { beforeAll, expect, it } from 'vitest';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { Project } from '../src/mpx/project';
import type { MpxProfile } from '../src/mpx/types';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['mpx']);
});

function graph(files: Record<string, string>, profile: MpxProfile = {}) {
  const project = new Project(new Map(Object.entries(files)), { mode: 'wx', env: 'test', ...profile }, process.cwd(), null);
  project.run();
  return project;
}

it('selects the native template by source dialect, excluding missing and conflicting groups', () => {
  const files = {
    'app.mpx': '<json>{pages:["./local?srcMode=wx","./other"]}</json>',
    'vue.config.js': "module.exports={pluginOptions:{mpx:{plugin:{srcMode:'wx',srcModeRules:{ali:{include:()=>true}}}}}}",
    'local.js': 'Page({open(){}})', 'local.json': '{}', 'local.wxml': '<button bindtap="open"/>',
    'local.axml': '<view/>', 'other.js': 'Page({})', 'other.json': '{}', 'other.axml': '<view/>',
  };
  const project = graph(files, { mode: 'ali' });
  expect(project.edges.filter(e => e.kind === 'template').map(e => e.path)).toEqual(['local.wxml', 'other.axml']);
  expect(project.bindings.get('local.js#@constructor:Page')).toMatchObject({ sourceMode: 'wx', helper: 'createPage' });
  expect(project.bindings.get('other.js#@constructor:Page')).not.toHaveProperty('helper', expect.any(String));
  const conflict = graph({ ...files, 'app.mpx': '<json>{pages:["./local?srcMode=wx","./local?srcMode=ali"]}</json>' });
  expect(conflict.diagnostics).toContainEqual(expect.objectContaining({ reason: 'unresolved_conversion', path: 'local.js' }));
  expect(conflict.edges.some(e => e.kind === 'template' && e.src.startsWith('local.js#'))).toBe(false);
});

it('connects a native intermediary to inline child and parent events only with its required template', () => {
  const files: Record<string, string> = {
    'page.mpx': '<template><teacher bind:done="submit"/></template><script>Page({submit(){}})</script><json>{usingComponents:{teacher:"./teacher"}}</json>',
    'teacher.js': "Component({methods:{forward(){this.triggerEvent('done')}}})",
    'teacher.json': '{component:true,usingComponents:{child:"./child"}}',
    'teacher.wxml': '\n<child bind:ok="forward"/>',
    'child.mpx': '<template><button bindtap="fire"/></template><script>Component({methods:{fire(){this.triggerEvent("ok")}}})</script>',
  };
  const project = graph(files);
  expect(project.edges.filter(e => e.kind === 'emits').map(e => e.src).sort()).toEqual(['child.mpx#fire', 'teacher.js#forward']);
  expect(project.edges).toContainEqual(expect.objectContaining({ kind: 'listens', path: 'teacher.wxml', line: 2 }));
  delete files['teacher.wxml'];
  const broken = graph(files);
  expect(broken.diagnostics.some(d => d.reason === 'incomplete_native_group')).toBe(true);
  expect(broken.edges.some(e => e.kind === 'emits')).toBe(false);
});

it('keeps implicit wx entries declaration-scoped and refuses shadowed or dynamic cloud calls', () => {
  const files = {
    'app.mpx': `<json>{tabBar:{custom:true},workers:{path:"workers"},useExtendedLib:{weui:true,off:false}}</json>
<script>App({send(name){wx.cloud.callFunction({name:"save"});wx.cloud.callFunction({name})},
shadow(wx){wx.cloud.callFunction({name:"shadowed"})}})</script>`,
    'custom-tab-bar/index.mpx': '<template/>', 'workers/run.js': 'worker.onMessage(()=>{})', 'workers-other/run.js': '',
    'project.config.json': '{"cloudfunctionRoot":"cloud/"}', 'cloud/save/index.js': 'exports.main=()=>{}',
  };
  const project = graph(files);
  const kinds = ['custom_tab', 'worker', 'extended_lib', 'cloud', 'implements'];
  expect(project.edges.filter(e => kinds.includes(e.kind)).map(e => e.dst).sort()).toEqual([
    'app.mpx#@cloud:save', 'app.mpx#@lib:weui', 'cloud/save/index.js#$file', 'custom-tab-bar/index.mpx#$component', 'workers/run.js#$file',
  ]);
  expect(project.diagnostics.some(d => d.reason === 'dynamic_cloud_name')).toBe(true);
  expect(graph({ ...files, 'app.mpx': '<json>{tabBar:{custom:false}}</json>' }).edges.some(e => kinds.includes(e.kind))).toBe(false);
});

it('exposes only public plugin names through a matching local host declaration', () => {
  const files = {
    'project.config.json': '{"appid":"wx123","pluginRoot":"plugin/","miniprogramRoot":"mini/"}',
    'mini/app.mpx': '<json>{plugins:{shop:{provider:"wx123",version:"dev"}},pages:["./page"]}</json>',
    'mini/page.mpx': `<template><card/></template><json>{usingComponents:{card:"plugin://shop/list",private:"plugin://shop/private"}}</json>
<script>Page({load(){requirePlugin('shop')},shadow(requirePlugin){requirePlugin('shop')},
open(){wx.navigateTo({url:'plugin://shop/hello?x=1'})}})</script>`,
    'plugin/plugin.json': '{"publicComponents":{"list":"./list"},"pages":{"hello":"./hello"},"main":"./main.js"}',
    'plugin/list.mpx': '<template/>', 'plugin/hello.mpx': '<template/>', 'plugin/private.mpx': '<template/>', 'plugin/main.js': 'module.exports={}',
  };
  const project = graph(files);
  expect(project.edges.filter(e => e.kind === 'plugin').map(e => e.dst).sort()).toEqual(
    ['component:list', 'main:main', 'page:hello'].map(s => 'plugin/plugin.json#@plugin:' + s));
  expect(project.edges.some(e => e.dst.startsWith('plugin/private.mpx#'))).toBe(false);
  const isolated = graph({
    ...files,
    'mini/app.mpx': files['mini/app.mpx'].replace('pages:', 'usingComponents:{hidden:"./host"},pages:'),
    'mini/host.mpx': '<template/>',
    'plugin/list.mpx': '<template><hidden/></template><script>Component({methods:{fake(){requirePlugin("shop")}}})</script>',
  }, { entry: 'mini/app.mpx' });
  expect(isolated.edges.some(e => e.kind === 'uses' && e.dst.startsWith('mini/host.mpx#'))).toBe(false);
  expect(isolated.edges.some(e => e.kind === 'plugin' && e.src.startsWith('plugin/'))).toBe(false);
  const external = graph({ ...files, 'mini/app.mpx': files['mini/app.mpx'].replace('dev', '1.0.0') });
  expect(external.edges.some(e => e.kind === 'plugin')).toBe(false);
});

it('preserves export identities by role without invoking dynamic or overwritten path helpers', () => {
  const files = {
    'src/shared.mpx': '<template/>',
    'build/webpack.prod.conf.js': `const path=require('path')
const merge=require('webpack-merge')
function src(file){return path.join(__dirname,'../src',file)}
module.exports=merge({}, {entry:{page:src('shared.mpx?isPage'),card:src('shared.mpx?isComponent'),bad:get('shared.mpx?isPage')}})`,
  };
  const exported = (code: string) => graph({ ...files, 'build/webpack.prod.conf.js': code }).edges.filter(e => e.kind === 'exports');
  const code = files['build/webpack.prod.conf.js'];
  expect(exported(code).map(e => e.src)).toEqual(['build/webpack.prod.conf.js#@export:page:page', 'build/webpack.prod.conf.js#@export:component:card']);
  expect(exported(code.replace('module.exports', 'path.join=fake;module.exports'))).toHaveLength(0);
});

it('keeps loader flags on separate uses without publishing arbitrary query values', () => {
  const project = graph({
    'app.mpx': `<json>{pages:["./p?async=detail"]}</json>
<template><image src="./logo.png?useLocal=true"/></template>
<script>import a from './logo.png?isStyle'
const b=require('./logo.png?useLocal=false')
App({run(require){require('./logo.png?fallback=false')}})</script>`,
    'p.mpx': '<template/>', 'logo.png': '',
  }, { mode: 'web' });
  expect(project.edges.find(e => e.kind === 'routes_to')).toMatchObject({ loader: { async: 'detail' }, loaderMode: 'web' });
  expect(project.edges.filter(e => e.kind === 'asset')).toMatchObject([
    { line: 2, loader: { useLocal: true } }, { line: 3, loader: { isStyle: true } }, { line: 4, loader: { useLocal: false } },
  ]);
});

it('reports measured package sizes for the selected mode only, rejecting duplicate and malformed totals', () => {
  const files = {
    'app.mpx': '<json>{}</json>',
    'dist/wx/report.json': '{"sizeSummary":{"sizeInfo":{"shop":"2.00KiB"},"totalSize":"2.00KiB"}}',
  };
  expect(graph(files).bindings.get('dist/wx/report.json#shop')).toMatchObject({
    reportedSize: '2.00KiB', totalSize: '2.00KiB', reportVersion: expect.stringMatching(/^sha256:/),
  });
  expect(graph(files, { mode: 'ali' }).edges.some(e => e.kind === 'size_report')).toBe(false);
  for (const invalid of ['{"shop":"2KiB","shop":"1KiB"}', '{"shop":"NaN"}']) {
    const project = graph({ ...files, 'dist/wx/report.json': '{"sizeSummary":{"sizeInfo":' + invalid + '}}' });
    expect(project.edges.some(e => e.kind === 'size_report')).toBe(false);
    expect(project.diagnostics.some(d => d.reason === 'invalid_size_report')).toBe(true);
  }
});

function trace(cg: CodeGraph, symbol: string, kinds: string[], direction: 'out' | 'in' = 'out') {
  const result = cg.mpx({ symbol, kinds, direction, depth: 12 });
  if (!result.edges) throw new Error('Missing or ambiguous ' + symbol);
  return result.edges;
}

it('follows the mixed event path both ways and switches native dialects', async () => {
  await indexed({
    'page.mpx': '<template><teacher bind:done="submit"/></template><script>Page({submit(){}})</script><json>{usingComponents:{teacher:"./teacher"}}</json>',
    'teacher.js': "Component({methods:{forward(){this.triggerEvent('done')}}})",
    'teacher.json': '{component:true,usingComponents:{child:"./child"}}',
    'teacher.wxml': '\n<child bind:ok="forward"/>',
    'teacher.ttml': '<button bindtap="forward"/>', 'teacher.ttss': 'button{color:red}',
    'child.mpx': '<template><button bindtap="fire"/></template><script>Component({methods:{fire(){this.triggerEvent("ok")}}})</script>',
  }, async (cg, write, compare) => {
    const flow = ['emits', 'listens', 'binds', 'calls'];
    const forward = trace(cg, 'child.mpx#fire', flow);
    expect(forward.at(-1)?.dst).toBe('page.mpx#submit');
    const incoming = () => trace(cg, 'page.mpx#submit', flow, 'in');
    expect(incoming()).toEqual(expect.arrayContaining(forward));
    expect(incoming()).toContainEqual(expect.objectContaining({ path: 'teacher.wxml', line: 2, kind: 'listens' }));
    write('.codegraph-mpx.json', '[{"mode":"tt","env":"test","entry":"page.mpx"}]');
    await cg.sync();
    expect(incoming().some(e => e.path === 'teacher.ttml')).toBe(true);
    expect(incoming().some(e => e.path === 'child.mpx')).toBe(false);
    expect(trace(cg, 'teacher.js#$component', ['style'])).toMatchObject([{ dst: 'teacher.ttss#$file' }]);
    await compare();
  });
});

it('removes implicit entries and rejects an overwritten cloud receiver', async () => {
  const app = `<json>{tabBar:{custom:true},workers:'workers',useExtendedLib:{weui:true}}</json>
<script>App({send(){wx.cloud.callFunction({name:'save'})}})</script>`;
  await indexed({
    'app.mpx': app, 'workers/job.js': 'worker.onMessage(()=>{})', 'custom-tab-bar/index.mpx': '<template/>',
    'project.config.json': '{"cloudfunctionRoot":"cloud/"}', 'cloud/save/index.js': 'exports.main=()=>{}',
  }, async (cg, write, compare) => {
    const entries = () => trace(cg, 'app.mpx#$component', ['custom_tab', 'worker', 'extended_lib']);
    const problems = () => cg.mpx({ diagnostics: true }).diagnostics![0]!.issues;
    write('workers/job.js');
    await cg.sync();
    expect(problems()).toContainEqual(expect.objectContaining({ reason: 'missing_worker_entry', path: 'app.mpx', line: 1 }));
    write('workers/job.js', 'worker.onMessage(()=>{})');
    await cg.sync();
    expect(problems()).not.toContainEqual(expect.objectContaining({ reason: 'missing_worker_entry' }));
    expect(entries().map(e => e.kind).sort()).toEqual(['custom_tab', 'extended_lib', 'worker']);
    expect(trace(cg, 'cloud/save/index.js#$file', ['cloud', 'implements'], 'in')).toMatchObject([
      { src: 'app.mpx#@cloud:save' }, { src: 'app.mpx#send', line: 2 },
    ]);
    write('app.mpx', '<script>App({send(){wx.cloud=local;wx.cloud.callFunction({name:"save"})}})</script>');
    await cg.sync();
    expect(entries()).toEqual([]);
    expect(trace(cg, 'app.mpx#send', ['cloud'])).toEqual([]);
    await compare();
  });
});

it('traces plugin aliases in both directions and revokes a renamed public key', async () => {
  const manifest = '{"publicComponents":{"list":"./list"},"pages":{"hello":"./hello"},"main":"./main.js"}';
  await indexed({
    'project.config.json': '{"appid":"wx123","pluginRoot":"plugin/","miniprogramRoot":"mini/"}',
    'mini/app.mpx': '<json>{plugins:{shop:{provider:"wx123",version:"dev"}},packages:["./pkg/app?root=shop"]}</json>',
    'mini/pkg/app.mpx': '<json>{pages:["./page"]}</json>',
    'mini/pkg/page.mpx': `<template><card/></template><json>{usingComponents:{card:"plugin://shop/list"}}</json>
<script>Page({load(){requirePlugin('shop')},open(){wx.navigateTo({url:'plugin://shop/hello'})}})</script>`,
    'plugin/plugin.json': manifest, 'plugin/list.mpx': '<template/>', 'plugin/hello.mpx': '<template/>',
    'plugin/main.js': 'module.exports={}', 'plugin/private.mpx': '<template/>',
  }, async (cg, write, compare) => {
    for (const [name, target, role] of [
      ['$component', 'list.mpx#$component', 'component'], ['load', 'main.js#$file', 'main'], ['open', 'hello.mpx#$component', 'page'],
    ] as const) {
      const kinds = ['plugin', 'exports'];
      const forward = trace(cg, 'mini/pkg/page.mpx#' + name, kinds);
      expect(forward).toMatchObject([{ alias: 'shop', role }, { dst: 'plugin/' + target }]);
      expect(trace(cg, 'plugin/' + target, kinds, 'in')).toEqual(forward.reverse());
    }
    const old = cg.mpx({ symbol: 'plugin/plugin.json#@plugin:component:list' }).candidates![0]!.traceKey;
    write('plugin/plugin.json', manifest.replace('"list"', '"changed"'));
    await cg.sync();
    expect(() => cg.mpx({ symbol: old })).toThrow(/Stale/);
    expect(trace(cg, 'mini/pkg/page.mpx#$component', ['plugin', 'uses'])).toEqual([]);
    expect(trace(cg, 'plugin/private.mpx#$component', ['exports'], 'in')).toEqual([]);
    const problems = () => cg.mpx({ diagnostics: true }).diagnostics![0]!.issues;
    expect(problems()).toContainEqual(expect.objectContaining({ reason: 'unresolved_plugin_entry', path: 'mini/pkg/page.mpx', line: 1 }));
    write('plugin/plugin.json');
    await cg.sync();
    expect(problems()).toContainEqual(expect.objectContaining({ reason: 'missing_plugin_manifest', path: 'project.config.json' }));
    await compare();
  });
});

it('rekeys only the changed progressive export', async () => {
  const file = 'build/webpack.prod.conf.js';
  const build = `const path=require('path')
function src(file){return path.join(__dirname, '../src', file)}
module.exports={entry:{page:src('shared.mpx?isPage'),card:src('shared.mpx?isComponent')}}`;
  await indexed({ 'src/shared.mpx': '<template/>', [file]: build }, async (cg, write, compare) => {
    const exports = () => trace(cg, 'src/shared.mpx#$component', ['exports'], 'in').map(e => e.src).sort();
    const before = exports();
    expect(before).toEqual([file + '#@export:component:card', file + '#@export:page:page']);
    expect(trace(cg, before[1]!, ['exports'])).toMatchObject([{ dst: 'src/shared.mpx#$component', line: 3 }]);
    write(file, build.replace('isPage', 'isComponent'));
    await cg.sync();
    expect(exports()).toEqual([before[0], file + '#@export:component:page']);
    await compare();
  });
});

it('applies local factories in order and drops overwritten registrations', async () => {
  const make = "module.exports=()=>({usingComponents:{...{x:'./first'}, x:'./last'}})";
  await indexed({
    'app.mpx': '<script name="json">const make=require("./make");module.exports=make()</script>',
    'direct.mpx': '<script name="json">module.exports=require("./make")()</script>',
    'make.js': make, 'first.mpx': '<template/>', 'last.mpx': '<template/>',
  }, async (cg, write, compare) => {
    const inbound = (file: string) => trace(cg, file + '.mpx#$component', ['component'], 'in').map(e => e.src).sort();
    expect(inbound('last')).toEqual(['app.mpx#usingComponents.x', 'direct.mpx#usingComponents.x']);
    expect(inbound('first')).toEqual([]);
    write('make.js', make.replace("x:'./last'", "x:'./last', ...unknown, y:'./first'"));
    await cg.sync();
    expect(inbound('first')).toEqual(['app.mpx#usingComponents.y', 'direct.mpx#usingComponents.y']);
    expect(inbound('last')).toEqual([]);
    expect(cg.mpx({ diagnostics: true }).diagnostics![0]!.issues).toContainEqual(expect.objectContaining({ reason: 'partial_config' }));
    await compare();
  });
});

it('refuses unknown mutations and keeps explicit keys following partial spreads', () => {
  const config = (source: string) => graph({
    'app.mpx': '<script name="json">' + source + '</script>', 'page.mpx': '<template/>',
  });
  const known = config("const extra={...unknown, after:'./page'};module.exports={usingComponents:{before:'./page', ...extra}}");
  expect([...known.units.get('app.mpx')!.components.keys()]).toEqual(['after']);
  for (const stmt of ['mutate(cfg)', 'flag ? Object.assign(cfg,{pages:[]}) : {}', 'if(flag)cfg.pages=[]']) {
    const unknown = config("const cfg={pages:['./page']};" + stmt + ";module.exports=cfg");
    expect(unknown.edges.some(e => e.kind === 'routes_to')).toBe(false);
    expect(unknown.diagnostics.some(d => d.reason === 'partial_config')).toBe(true);
  }
});

it('isolates dual package mounts and retains preload only on registration after a root change', async () => {
  const app = `<json>{pages:['./home'],usingComponents:{card:'./global'},
    packages:['./pkg/app?root=a&independent=true','./pkg/app?root=b'],
    preloadRule:{home:{network:'all',packages:['a']}}}</json>`;
  await indexed({
    '.codegraph-mpx.json': '[{"mode":"wx","env":"test","entry":"app.mpx"}]',
    'app.mpx': app, 'home.mpx': '<template/>', 'global.mpx': '<template/>',
    'pkg/app.mpx': '<json>{pages:["./detail","./next"]}</json>',
    'pkg/detail.mpx': '<template><card/></template><script>Page({go(){wx.navigateTo({url:"./next"})}})</script>',
    'pkg/next.mpx': '<template/>',
  }, async (cg, write, compare) => {
    const check = (root: string) => {
      const ordinary = 'pkg/detail.mpx?mpx-root=' + root;
      expect(trace(cg, 'app.mpx#/home', ['routes_to', 'navigates'])).toMatchObject([
        { kind: 'routes_to', preload: { network: 'all', packages: ['a'] } },
      ]);
      expect(trace(cg, 'pkg/detail.mpx#$component', ['uses'])).toEqual([]);
      expect(trace(cg, 'global.mpx#$component', ['uses'], 'in')).toMatchObject([{ src: ordinary + '#$component' }]);
      for (const [name, mount] of [['pkg/detail.mpx', 'a'], [ordinary, root]] as const) {
        const edges = trace(cg, name + '#go', ['navigates']);
        expect(edges).toMatchObject([{ route: '/' + mount + '/next', path: 'pkg/detail.mpx' }]);
        expect(trace(cg, edges[0]!.dst, ['navigates'], 'in')).toEqual(edges);
      }
    };
    check('b');
    write('app.mpx', app.replace('root=b', 'root=c'));
    await cg.sync();
    check('c');
    expect(cg.mpx({ symbol: 'pkg/detail.mpx?mpx-root=b#go' }).candidates).toEqual([]);
    await compare();
  });
});

it('annotates loading alternatives at uses, preserving local overrides and independent pages', async () => {
  const page = '<template><hello/></template>\n<json>{componentPlaceholder:{hello:"loading"}}</json>';
  await indexed({
    '.codegraph-mpx.json': '[{"mode":"wx","env":"test","entry":"app.mpx"}]',
    'app.mpx': `<json>{pages:['page','override'],subPackages:[{root:'sub',independent:true,pages:['home']}],
      usingComponents:{hello:'./hello?root=pkg',loading:'./loading'}}</json>`,
    'page.mpx': page, 'sub/home.mpx': page, 'hello.mpx': '<template/>', 'loading.mpx': '<template/>', 'local.mpx': '<template/>',
    'override.mpx': '<template><hello/></template><json>{usingComponents:{hello:"./local"}}</json>',
  }, async (cg, write, compare) => {
    const usage = () => trace(cg, 'page.mpx#$component', ['uses']);
    expect(usage()).toMatchObject([{ dst: 'hello.mpx#$component', condition: 'loaded', asyncRoot: 'pkg',
      placeholder: { tag: 'loading', condition: 'loading', dst: 'loading.mpx#$component', path: 'page.mpx', line: 2 } }]);
    expect(trace(cg, 'sub/home.mpx#$component', ['uses'])).toEqual([]);
    const local = trace(cg, 'override.mpx#$component', ['uses']);
    expect(local).toMatchObject([{ dst: 'local.mpx#$component' }]);
    expect(local[0]!.condition).toBeUndefined();
    expect(local[0]!.placeholder).toBeUndefined();
    write('page.mpx', page.replace('loading', 'view'));
    await cg.sync();
    expect(usage()).toMatchObject([{ placeholder: { tag: 'view', condition: 'loading' } }]);
    expect(usage()[0]!.placeholder?.dst).toBeUndefined();
    expect(cg.mpx({ symbol: 'loading.mpx#$component' }).candidates).toEqual([]);
    await compare();
  });
});

it('handles unresolvable and unsupported loading alternatives conservatively', () => {
  const files = {
    'page.mpx': '<template><card/></template><json>{usingComponents:{card:"./card?root=sub"},componentPlaceholder:{card:"absent"}}</json>',
    'card.mpx': '<template/>',
  };
  const wx = graph(files);
  expect(wx.diagnostics.some(d => d.reason === 'unresolved_placeholder')).toBe(true);
  const swan = graph(files, { mode: 'swan' });
  expect(swan.edges.find(e => e.kind === 'uses')?.placeholder).toBeUndefined();
});

it('refreshes the reverse loader evidence after a flag edit and asset removal', async () => {
  const image = '<template><image src="./pic.png?useLocal=true"/></template>';
  await indexed({ 'app.mpx': image, 'pic.png': 'image' }, async (cg, write, compare) => {
    const cwd = cg.getProjectRoot();
    execFileSync('git', ['init', '-q'], { cwd });
    execFileSync('git', ['add', 'app.mpx', 'pic.png'], { cwd });
    const reverse = () => cg.mpx({ symbol: 'pic.png#$file', direction: 'in', kinds: ['asset'] });
    expect(reverse()).toMatchObject({ edges: [{ src: 'app.mpx#$component', loader: { useLocal: true } }] });
    write('app.mpx', image.replace('true', 'false'));
    await cg.sync();
    expect(reverse()).toMatchObject({ edges: [{ src: 'app.mpx#$component', loader: { useLocal: false } }] });
    await compare();
    write('pic.png');
    await cg.sync();
    expect(reverse()).toMatchObject({ candidates: [] });
    write('app.mpx', image);
    await cg.sync();
    expect(reverse()).toMatchObject({ candidates: [] });
    await compare();
  });
});

it('swaps source dialect and constructor evidence for just the matched native pages', async () => {
  const config = "module.exports={pluginOptions:{mpx:{plugin:{srcMode:'wx',srcModeRules:{ali:{include:'local.js'}}}}}}";
  await indexed({
    '.codegraph-mpx.json': '[{"mode":"ali","env":"test"}]',
    'app.mpx': '<json>{pages:["./local","./cross"]}</json>', 'vue.config.js': config,
    'local.js': 'Page({})', 'local.json': '{}', 'local.wxml': '<view/>', 'local.axml': '<view/>',
    'cross.js': 'Page({})', 'cross.json': '{}', 'cross.wxml': '<view/>', 'cross.axml': '<view/>',
  }, async (cg, write, compare) => {
    const check = (file: string, dialect: string) => {
      const ctor = cg.mpx({ symbol: file + '.js#@constructor:Page' }).candidates![0]!;
      expect(ctor).toMatchObject({ role: 'page', sourceMode: dialect, targetConstructor: 'Page' });
      expect(ctor.helper).toBe(dialect === 'wx' ? 'createPage' : undefined);
      const suffix = dialect === 'wx' ? '.wxml' : '.axml';
      expect(trace(cg, file + '.js#$component', ['template'])).toMatchObject([{ path: file + suffix }]);
    };
    check('local', 'ali');
    check('cross', 'wx');
    write('vue.config.js', config.replace('local.js', 'cross.js'));
    await cg.sync();
    check('local', 'wx');
    check('cross', 'ali');
    await compare();
  });
});

it('updates package report version, paths and optimization evidence without estimating missing sizes', async () => {
  const file = 'dist/wx/report.json';
  const report = `{"sizeSummary":{"sizeInfo":{"main":"10KiB","pages/shop":"2KiB"},"totalSize":"12KiB"},
    "assetsSizeInfo":{"assets":[{"name":"pages/shop/index.js","packageName":"pages/shop","size":"2KiB"}]}}`;
  await indexed({
    // The optional build/wx/* probes must tolerate a regular file named build.
    'app.mpx': '<json>{}</json>', build: 'ordinary file', [file]: report,
    'package.json': '{"devDependencies":{"@mpxjs/size-report":"2.11.3"}}',
    'vue.config.js': 'module.exports={pluginOptions:{mpx:{plugin:{optimizeSize:true}}},configureWebpack:{optimization:{minimize:false,usedExports:true}}}',
  }, async (cg, write, compare) => {
    const size = (name: string) => cg.mpx({ symbol: file + '#' + name }).candidates![0];
    const before = size('pages/shop');
    expect(before).toMatchObject({ reportedSize: '2KiB', totalSize: '12KiB', optimizeSize: true,
      optimization: { minimize: false, usedExports: true }, pluginVersion: '2.11.3', assetPaths: ['pages/shop/index.js'] });
    write(file, '{"sizeSummary":{"sizeInfo":{"main":"3KiB"}}}');
    await cg.sync();
    expect(size('pages/shop')).toBeUndefined();
    expect(size('main')?.reportedSize).toBe('3KiB');
    expect(size('main')?.reportVersion).not.toBe(before!.reportVersion);
    await compare();
    write(file);
    await cg.sync();
    expect(size('main')).toBeUndefined();
    expect(trace(cg, 'app.mpx#$component', ['size_report'])).toEqual([]);
  });
});
