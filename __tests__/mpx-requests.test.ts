import { expect, it } from 'vitest';
import { indexed } from './helpers/mpx-indexed';
import type { CodeGraph } from '../src';

function trace(cg: CodeGraph, symbol: string, direction: 'in' | 'out' = 'out') {
  const result = cg.mpx({ symbol, direction, kinds: ['*'] });
  if (!('edges' in result) || !result.edges) throw new Error('Expected a unique Mpx binding for ' + symbol);
  return result.edges;
}

it('attributes each endpoint to its caller, keeps response sites and invalidates overwritten options', async () => {
  const api = (extra: string) => `import mpx from '@mpxjs/core'
async function send(options) {
  ${extra}
  const res = await mpx.xfetch.fetch(options)
  return res
}
function get(url, overrides) {return send({url,method:'GET',...overrides})}
export default { get }`;
  await indexed({
    'api.ts': api(''),
    'view.mpx': `<script>
import api from './api'
Page({
  onLoad() { api.get('/items') },
  save() { api.get('/items', {method:'POST'}) },
  shadow(api) { api.get('/shadow') },
  uncertain() { api.get('/unknown', overrides()) },
})
</script>`,
  }, async (cg, write, compare) => {
    const load = trace(cg, 'GET /items', 'in');
    expect(load.filter(e => e.kind === 'calls')).toMatchObject([{
      src: 'view.mpx#onLoad', line: 4, requestSite: { path: 'api.ts', line: 4 }, response: { line: 4 },
    }]);
    expect(load.some(e => e.src === 'view.mpx#save')).toBe(false);
    expect(trace(cg, 'POST /items', 'in').some(e => e.src === 'view.mpx#save')).toBe(true);
    for (const url of ['/shadow', '/unknown']) expect(cg.mpx({ symbol: 'GET ' + url })).toMatchObject({ candidates: [] });
    const old = cg.mpx({ symbol: 'GET /items' }).candidates![0]!.traceKey;
    write('api.ts', api('mutate(options)'));
    await cg.sync();
    expect(() => cg.mpx({ symbol: old })).toThrow(/Stale/);
    expect(cg.mpx({ symbol: 'GET /items' })).toMatchObject({ candidates: [] });
    expect(cg.mpx({ diagnostics: true }).diagnostics[0].issues).toContainEqual(expect.objectContaining({ reason: 'dynamic_request_url' }));
    await compare();
  });
});

it('isolates proxy order, interceptor phases and cancellation by request instance', async () => {
  const source = (order: string) => `<script>
import { XFetch, CancelToken } from '@mpxjs/fetch'
const a = new XFetch({})
const b = new XFetch({})
const cancel = new CancelToken()
a.interceptors.response.use(value => value)
a.setProxy({test:{path:'/list'},proxy:{url:'/news'},waterfall:true})
a.${order}Proxy({test:{method:'get'},proxy:{method:'post'}})
Page({
  run(){ a.fetch({url:'/list',method:'get',cancelToken:cancel.token}) },
  alternate(){ b.fetch({url:'/list',method:'get'}) },
  stop(){ cancel.exec() }
})
</script>`;
  await indexed({ 'page.mpx': source('append') }, async (cg, write, compare) => {
    expect(trace(cg, 'page.mpx#run').find(e => e.kind === 'intercepts')).toMatchObject({ phase: 'response', line: 6 });
    expect(trace(cg, 'page.mpx#alternate').some(e => e.kind === 'intercepts')).toBe(false);
    const incoming = trace(cg, 'POST /news', 'in');
    const request = incoming.find(e => e.kind === 'calls')!;
    expect(request.proxySteps?.map(s => s.line)).toEqual([7, 8]);
    expect(incoming.find(e => e.src === 'page.mpx#stop')).toMatchObject({
      tokenSite: { line: 5 }, requestInstance: request.requestInstance, requestSite: { line: 10 },
    });
    expect(trace(cg, 'GET /list', 'in').some(e => e.src === 'page.mpx#stop')).toBe(false);
    write('page.mpx', source('prepend'));
    await cg.sync();
    expect(cg.mpx({ symbol: 'POST /news' })).toMatchObject({ candidates: [] });
    expect(trace(cg, 'POST /list', 'in').find(e => e.src === 'page.mpx#run')).toMatchObject({ originalMethod: 'GET' });
    await compare();
  });
});

it('keeps a registered mock separate from production and removes its edges on sync', async () => {
  await indexed({
    'app.mpx': `<json>{pages:['./page']}</json><script>
import mock from '@mpxjs/mock'
if (__mpx_env__ === 'test') mock([{url:'/list',rule:{}}])
App({})</script>`,
    'page.mpx': `<script>import mpx from '@mpxjs/core'
Page({load(){mpx.request({url:'/list',method:'GET'})}})</script>`,
  }, async (cg, write, compare) => {
    expect(trace(cg, 'page.mpx#load').find(e => e.kind === 'mocks')).toMatchObject({
      mockEnv: 'test', mockSite: { path: 'app.mpx', line: 3 }, originalUrl: '/list', originalMethod: 'GET',
    });
    write('.codegraph-mpx.json', '[{"mode":"wx","env":"prod"}]');
    await cg.sync();
    const edges = trace(cg, 'page.mpx#load');
    expect(edges.some(e => e.kind === 'mocks')).toBe(false);
    expect(edges.some(e => e.kind === 'calls' && e.dst.includes('request:'))).toBe(true);
    await compare();
  });
});

it('resolves forwarded page options per caller and rebinds an imported output path', async () => {
  await indexed({
    'app.mpx': '<json>{pages:["./a","./b","./detail"]}</json>',
    'route.ts': 'export function open(url) { wx.navigateTo({ url }) }',
    'a.mpx': `<script>import { open } from './route'
import detail from './detail.mpx?resolve'
Page({go(id){open(detail+'?id='+id)},back(){wx.navigateBack()}})</script>`,
    'b.mpx': `<script>import { open } from './route'
Page({go(){open('/a')},invalid(){wx.switchTab({url:'/a'})}})</script>`,
    'detail.mpx': '<script>Page({onLoad(q){show(q.id)}})</script>',
    'outputMap.json': '{"outputPathMap":{"detail.mpx":"orders"}}',
  }, async (cg, write, compare) => {
    const init = trace(cg, 'detail.mpx#onLoad', 'in').filter(e => e.kind === 'initializes');
    expect(init).toMatchObject([{ src: 'a.mpx#go', route: '/orders', queryKeys: ['id'], dynamicQueryKeys: ['id'],
      queryReads: { id: { path: 'detail.mpx', line: 1 } }, navigationSite: { path: 'route.ts' } }]);
    expect(trace(cg, 'b.mpx#go').find(e => e.kind === 'navigates')?.dst).toBe('a.mpx#$component');
    for (const key of ['a.mpx#back', 'b.mpx#invalid']) expect(trace(cg, key).some(e => e.kind === 'navigates')).toBe(false);
    write('outputMap.json', '{"outputPathMap":{"detail.mpx":"latest"}}');
    await cg.sync();
    expect(cg.mpx({ symbol: '/orders' })).toMatchObject({ candidates: [] });
    expect(trace(cg, 'a.mpx#go').find(e => e.kind === 'initializes')?.route).toBe('/latest');
    await compare();
    write('app.mpx', '<json>{pages:["./a","./b"]}</json>');
    await cg.sync();
    expect(trace(cg, 'a.mpx#go').some(e => e.kind === 'navigates')).toBe(false);
    await compare();
  });
});

it('ends field provenance at an alias write or a wrapper returning an unrelated value', async () => {
  await indexed({
    'page.mpx': `<script>import mpx from '@mpxjs/core'
function load(){return mpx.request({url:'/fixed', method:'GET'})}
function later(url){setTimeout(() => mpx.request({url,method:'GET'}),0);return {}}
Page({data:{rows:[],stale:[]},async onLoad(){
  const r=await load()
  this.rows=r.data.items
  const alias=r
  alias.data=local
  this.stale=r.data
  const other=await later('/later')
  this.stale=other.data
}})</script>`,
  }, async cg => {
    expect(trace(cg, 'GET /fixed', 'in').filter(e => e.kind === 'receives')).toMatchObject([
      { src: 'page.mpx#rows', responsePath: ['data', 'items'], line: 6 },
    ]);
    expect(trace(cg, 'GET /later', 'in').some(e => e.kind === 'receives')).toBe(false);
  });
});

it('does not select a single output file for two mounts of the same source', async () => {
  await indexed({
    'app.mpx': "<json>{pages:['./home'],packages:['./pkg?root=a','./pkg?root=b']}</json>",
    'home.mpx': `<script>import url from './detail.mpx?resolve'
Page({open(){wx.navigateTo({url})}})</script>`,
    'pkg.mpx': "<json>{pages:['./detail']}</json>",
    'detail.mpx': '<template/>',
    'outputMap.json': '{"outputPathMap":{"detail.mpx":"orders"}}',
  }, async cg => {
    const issues = cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues;
    for (const reason of ['ambiguous_resolve', 'ambiguous_output_source'])
      expect(issues).toContainEqual(expect.objectContaining({ reason }));
    expect(trace(cg, 'home.mpx#open').some(e => e.kind === 'navigates')).toBe(false);
    expect(cg.mpx({ symbol: '/orders' }).candidates).toEqual([]);
  });
});

it('separates origins, guards shadowed parameters and rejects options passed to an unknown mutator', async () => {
  await indexed({
    'page.mpx': `<script>
import mpx from '@mpxjs/core'
function later(url){setTimeout(url=>mpx.request({url,method:'get'}),0)}
Page({load(){
  mpx.request({url:'https://one.example/list',method:'get'})
  mpx.request({url:'https://two.example/list',method:'get'})
  const cfg={url:'/old',method:'get'}
  mutate(cfg)
  mpx.request(cfg)
  later('/outer')
}})
</script>`,
  }, async cg => {
    const hits = trace(cg, 'page.mpx#load').filter(e => e.kind === 'calls' && e.dst.includes('#request:'));
    expect(hits).toHaveLength(2);
    expect(hits[0]!.dst).not.toEqual(hits[1]!.dst);
    for (const key of ['GET /old', 'GET /outer']) expect(cg.mpx({ symbol: key }).candidates).toEqual([]);
  });
});

it('records only installed application hooks and retains original calls when proxy order is unknown', async () => {
  await indexed({
    'app.mpx': '<json>{pages:["./page"]}</json><script src="./app.ts"/>',
    'app.ts': "import {install as start, unused} from './setup'\nstart()\nApp({})",
    'setup.ts': `import mpx from '@mpxjs/core'
export function install(){mpx.xfetch.interceptors.request.use(x=>x)}
export function unused(){mpx.xfetch.interceptors.response.use(x=>x)}`,
    'page.mpx': `<script>import mpx from '@mpxjs/core'
if (runtime) mpx.xfetch.setProxy({test:{},proxy:{url:'/uncertain'}})
Page({load(){mpx.xfetch.fetch({url:'/record',method:'GET'})}})</script>`,
  }, async (cg, write, compare) => {
    const edges = trace(cg, 'page.mpx#load');
    expect(edges.filter(e => e.kind === 'intercepts')).toMatchObject([{ phase: 'request', path: 'setup.ts', line: 2 }]);
    expect(edges.find(e => e.kind === 'calls' && e.dst.includes('#request:'))).toMatchObject({ proxyUnknown: true });
    expect(trace(cg, 'app.mpx#$component').filter(e => e.kind === 'registers_hook')).toMatchObject([{ path: 'app.ts', line: 2 }]);
    expect(cg.mpx({ symbol: 'GET /uncertain' }).candidates).toEqual([]);
    write('app.ts', "import {install} from './setup'\nApp({})");
    await cg.sync();
    expect(trace(cg, 'page.mpx#load').some(e => e.kind === 'intercepts')).toBe(false);
    expect(cg.mpx({ symbol: 'GET /record' }).candidates).toHaveLength(1);
    await compare();
  });
});

it('restores the real service after removing mock setup without changing the environment', async () => {
  const app = (run: string) => `<json>{pages:['./page']}</json><script>
import setup from './mock'
${run}
App({})</script>`;
  await indexed({
    'app.mpx': app('setup()'),
    'mock.js': `import mock from '@mpxjs/mock'
import reply from './reply.json'
export default ()=>mock([{url:'/list',rule:reply}])
function never(){mock([{url:'/other',rule:{}}])}`,
    'reply.json': '{"ok":true}',
    'page.mpx': `<script>import mpx from '@mpxjs/core'
Page({load(){mpx.request({url:'/list?id=1',method:'GET'})},
 other(){mpx.request({url:'/other',method:'GET'})}})</script>`,
  }, async (cg, write, compare) => {
    expect(trace(cg, 'page.mpx#load').map(e => e.kind)).toContain('mock_response');
    expect(trace(cg, 'page.mpx#other').some(e => e.kind === 'mocks')).toBe(false);
    write('app.mpx', app(''));
    await cg.sync();
    expect(trace(cg, 'GET /list?id=1', 'in').filter(e => e.kind === 'calls')).toMatchObject([{ src: 'page.mpx#load' }]);
    const load = cg.getNodesInFile('page.mpx').find(n => n.name === 'load')!;
    expect(cg.getCallees(load.id).map(c => c.node.name)).toContain('GET /list');
    expect(trace(cg, 'page.mpx#load').some(e => e.kind === 'mocks')).toBe(false);
    await compare();
  });
});

it('accepts a native page only while its verified template group exists', async () => {
  await indexed({
    'app.mpx': "<json>{pages:['./home','./native']}</json>",
    'home.mpx': "<script>Page({go(){wx.navigateTo({url:'/native?id=42'})}})</script>",
    'native.js': 'Page({onLoad(query){use(query.id)}})',
    'native.wxml': '<view/>',
    'native.json': '{}',
  }, async (cg, write, compare) => {
    expect(trace(cg, 'home.mpx#go').find(e => e.kind === 'initializes')).toMatchObject({
      dst: 'native.js#onLoad', queryReads: { id: { path: 'native.js' } },
    });
    const go = cg.getNodesInFile('home.mpx').find(n => n.name === 'go')!;
    expect(cg.getCallees(go.id).map(c => c.node.name)).toContain('onLoad');
    write('native.wxml');
    await cg.sync();
    expect(trace(cg, 'home.mpx#go').some(e => ['initializes', 'navigates'].includes(e.kind))).toBe(false);
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues).toContainEqual(expect.objectContaining({ reason: 'unresolved_navigation' }));
    await compare();
  });
});

it('assigns shared external interceptors and cancellation to logical pages only', async () => {
  const script = '<script src="./shared.js"/>';
  await indexed({
    'left.mpx': script, 'right.mpx': script,
    'shared.js': `import {XFetch, CancelToken as Token} from '@mpxjs/fetch'
const api=new XFetch({})
const token=new Token()
api.interceptors.response.use(res=>res)
Page({go(){api.fetch({url:'/test',method:'get',cancelToken:token.token})},stop(){token.exec()}})`,
  }, async cg => {
    expect(cg.mpx({ symbol: 'GET /test' }).candidates).toHaveLength(2);
    for (const owner of ['left', 'right']) {
      const run = trace(cg, owner + '.mpx#go');
      expect(run.find(e => e.kind === 'intercepts')?.dst).toMatch(new RegExp('^' + owner + '\\.mpx#'));
      expect(trace(cg, owner + '.mpx#stop').find(e => e.kind === 'cancels')?.dst).toMatch(new RegExp('^' + owner + '\\.mpx#'));
    }
  });
});

it('resolves one package output for the active platform and falls back on competing maps', async () => {
  await indexed({
    '.codegraph-mpx.json': '[{"mode":"wx","env":"test"},{"mode":"ali","env":"test"}]',
    'app.mpx': "<json>{pages:['./home'],packages:['./pkg/app?root=a']}</json>",
    'home.mpx': `<script>import target from './pkg/index.mpx?resolve'
Page({go(){wx.navigateTo({url:target})}})</script>`,
    'pkg/app.mpx': "<json>{pages:['./index']}</json>",
    'pkg/index.mpx': '<template/>',
    'dist/ali/outputMap.json': '{"outputPathMap":{"pkg/index.mpx":"custom"}}',
  }, async (cg, write, compare) => {
    const target = (scope: number) => cg.mpx({ scope, symbol: 'home.mpx#go', kinds: ['navigates'] }).edges?.[0]?.route;
    expect(target(0)).toBe('/a/index');
    expect(target(1)).toBe('/custom');
    const reverse = cg.mpx({ scope: 1, symbol: 'pkg/index.mpx#$component', direction: 'in', kinds: ['routes_to', 'resolves'] });
    expect(reverse.edges?.find(e => e.kind === 'resolves')).toMatchObject({ src: 'home.mpx#$component', route: '/custom' });
    write('build/ali/outputMap.json', '{"outputPathMap":{"pkg/index.mpx":"other"}}');
    await cg.sync();
    expect(target(1)).toBe('/a/index');
    expect(cg.mpx({ scope: 1, diagnostics: true }).diagnostics?.[0]?.issues).toContainEqual(expect.objectContaining({ reason: 'ambiguous_output_map' }));
    await compare();
  });
});

it('accepts a four-layer navigation wrapper and stops before a fifth layer', async () => {
  await indexed({
    'app.mpx': '<json>{pages:["./a","./b"]}</json>',
    'a.mpx': `<script>import {four,five} from './routes'
Page({go(){four('/b')},tooFar(){five('/a')}})</script>`,
    'b.mpx': '<script>Page({onLoad(){}})</script>',
    'routes.ts': `function one(url){wx.navigateTo({url})}
function two(url){one(url)}
function three(url){two(url)}
export function four(url){three(url)}
export function five(url){four(url)}`,
  }, async cg => {
    expect(trace(cg, 'b.mpx#onLoad', 'in').filter(e => e.kind === 'initializes')).toMatchObject([{ src: 'a.mpx#go' }]);
    expect(trace(cg, 'a.mpx#tooFar').some(e => e.kind === 'navigates')).toBe(false);
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues).toContainEqual(expect.objectContaining({ reason: 'navigation_forwarding_limit' }));
  });
});
