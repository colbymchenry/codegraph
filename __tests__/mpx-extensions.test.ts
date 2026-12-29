import { expect, it } from 'vitest';
import { indexed } from './helpers/mpx-indexed';

it('resolves ordered mixins per instance and tracks only effective application hooks', async () => {
  const files: Record<string, string> = {};
  const app = `<script>import './init';import m from '@mpxjs/core'
    m.mixin({methods:{go(){}},onLoad(){}},{types:'page',stage:20})
    if(runtime)m.mixin({methods:{maybe(){}}})
    if(__mpx_mode__==='web')m.use(plugin)
    App({})</script><json>{pages:['./p','./q']}</json>`;
  const page = `<template><card/><view bindtap="go"/><view bindtap="go()"/><view bindtap.proxy="go"/></template>
    <script>import first from './first'
    const last={data:{title:1},onLoad(){}}
    Page({mixins:[first,last],data:{x:1},go(){},tap(){this.go();this.setData({x:2})},onLoad(){},
      options:{shallowReactivePattern:/^x/},renderTracked(){this.go()}})</script>
    <json>{usingComponents:{card:'./card'}}</json>`;
  const config = `const M=require('@mpxjs/webpack-plugin')
    module.exports={mode:'development',plugins:[new M({forceProxyEventRules:{include:['q.mpx']}})]}`;
  files['app.mpx'] = app;
  files['webpack.config.js'] = config;
  files['init.ts'] = `import m from '@mpxjs/core'
    m.config.proxyEventHandler=e=>{}
    m.config.setDataHandler=d=>{}
    m.config.errorHandler=msg=>{}`;
  files['p.mpx'] = page;
  files['q.mpx'] = `<template><view bindtap="go"/></template><script>import first from './first';Page({mixins:[first]})</script>`;
  files['first.js'] = `import {getMixin} from '@mpxjs/core'
    export default getMixin({data:{title:2},onLoad(){this.go()}})`;
  files['card.mpx'] = `<script setup>import {onRenderTriggered as debug} from '@mpxjs/core'
    debug(()=>{})</script>`;
  await indexed(files, async (cg, write, compare) => {
    const edges = (symbol: string, kinds: string[], direction: 'in' | 'out' = 'out') =>
      cg.mpx({ symbol, kinds, direction }).edges ?? [];
    const first = (symbol: string) => cg.mpx({ symbol }).candidates?.[0];
    expect(first('p.mpx#title')?.path).toBe('p.mpx');
    expect(first('p.mpx#go')?.path).toBe('app.mpx');
    expect(first('card.mpx#go')).toBeUndefined();
    expect(first('maybe')).toBeUndefined();
    expect(edges('app.mpx#$component', ['extension'])).toEqual([]);
    expect(edges('p.mpx#$component', ['mixin_hook'])).toMatchObject([
      { priority: 1, path: 'first.js' }, { priority: 2, path: 'p.mpx' },
      { priority: 3, dst: 'p.mpx#onLoad' }, { priority: 4, path: 'app.mpx' },
    ]);
    expect(edges('q.mpx#go', ['calls'], 'in')).toMatchObject([{ src: 'q.mpx#@mixin:onLoad:0' }]);
    expect(edges('app.mpx#proxyEventHandler', ['via_proxy'], 'in')).toMatchObject([
      { reason: 'inline', src: 'p.mpx#@tap:1' }, { reason: 'modifier', src: 'p.mpx#@tap:2' },
      { reason: 'rule', src: 'q.mpx#@tap:0' },
    ]);
    expect(edges('app.mpx#setDataHandler', ['set_data_hook'], 'in')).toMatchObject([{ src: 'p.mpx#tap' }]);
    expect(edges('app.mpx#errorHandler', ['global_hook'], 'in')).toMatchObject([{ path: 'init.ts', line: 4 }]);
    expect(first('renderTracked')).toMatchObject({ enabled: true, kind: 'render_debug' });
    expect(first('shallowReactivePattern')?.kind).toBe('shallow_pattern');
    expect(edges('renderTracked', ['calls'])).toEqual([]);
    expect(cg.mpx({ symbol: 'p.mpx#$component' }).edges?.some(e => e.kind === 'mixes')).toBe(false);
    expect(edges('first.js#default', ['mixes'], 'in').map(e => e.src).sort()).toEqual(['p.mpx#$component', 'q.mpx#$component']);
    write('webpack.config.js', config.replace('q.mpx', 'elsewhere.mpx'));
    await cg.sync();
    expect(edges('app.mpx#proxyEventHandler', ['via_proxy'], 'in').map(e => e.reason)).toEqual(['inline', 'modifier']);
    write('p.mpx', page.replace('first,last', 'last,first'));
    write('webpack.config.js', config.replace('development', 'production'));
    write('app.mpx', app.replace('stage:20', 'stage:0').replace('App({})', `
      delete m.config.errorHandler
      m.config['setDataHandler']=null
      Object.assign(m.config,{proxyEventHandler:null})
      App({})`));
    await cg.sync();
    expect(first('p.mpx#title')?.path).toBe('first.js');
    expect(first('p.mpx#go')?.path).toBe('p.mpx');
    expect(first('onRenderTriggered')?.enabled).toBe(false);
    expect(edges('app.mpx#$component', ['global_hook'])).toEqual([]);
    await compare();
  });
}, 60000);

it('looks up static and uncertain injection keys by actual tag usage after changes', async () => {
  const files: Record<string, string> = {};
  files['p.mpx'] = `<template><middle/><leaf/></template>
    <script setup>import {provide} from '@mpxjs/core';provide('client',outer)</script>
    <json>{usingComponents:{middle:'./middle',leaf:'./leaf'}}</json>`;
  const middle = `<template><leaf/></template><script>Component({provide(){return {client:this.local}}})</script>
    <json>{usingComponents:{leaf:'./leaf'}}</json>`;
  files['middle.mpx'] = middle;
  files['keys.ts'] = "export const KEY='client'";
  files['leaf.mpx'] = `<script setup lang="ts">import {inject as use} from '@mpxjs/core'
    import {KEY} from './keys'
    const client = use<Service>(KEY)
    const maybe = use(runtime)
    function shadow(use){use('client')}</script>`;
  await indexed(files, async (cg, write, compare) => {
    const paths = () => cg.mpx({ symbol: 'leaf.mpx#$component', kinds: ['inject', 'injects'] })
      .edges?.filter(e => e.kind === 'injects') ?? [];
    const direct = () => paths().filter(e => !e.candidate);
    expect(new Set(direct().map(e => e.src)).size).toBe(2);
    expect(direct().map(e => e.dst).sort()).toEqual(['middle.mpx#@provide:client:0', 'p.mpx#@provide:client:0']);
    expect(paths().filter(e => e.candidate)).toHaveLength(3);
    expect(paths().filter(e => e.candidate).every(e => e.src.includes('maybe'))).toBe(true);
    write('middle.mpx', middle.replace('client:', 'other:'));
    await cg.sync();
    expect(new Set(direct().map(e => e.dst))).toEqual(new Set(['p.mpx#@provide:client:0']));
    expect(direct().map(e => e.usages?.length).sort()).toEqual([1, 2]);
    expect(cg.mpx({ symbol: 'p.mpx#@provide:client:0', kinds: ['injects'], direction: 'in' })
      .edges?.filter(e => !e.candidate)).toHaveLength(2);
    await compare();
  });
}, 60000);

it('follows verified mixin wrappers and separates generic host providers after a reassignment', async () => {
  const factory = `import {createComponent as create} from '@mpxjs/core'
import {extra,ui} from './common'
function extend(o, list) {
  list.push(...[extra])
  if (!o.mixins) { o.mixins = list }
  else if (Array.isArray(o.mixins)) { o.mixins.push(...list) }
}
export function make(o) {
  extend(o,[ui])
  return create(o)
}`;
  const page = (name: string) => `<template><group generic:item="${name}"/></template>
    <json>{usingComponents:{group:'./group',${name}:'./${name}'}}</json><script>Page({provide:{x:1}})</script>`;
  await indexed({
    'p.mpx': page('button'), 'q.mpx': page('other'), 'other.mpx': '<template/>',
    'group.mpx': `<template><item/></template><script>Component({provide:{y:2}})</script>
      <json>{componentGenerics:{item:true}}</json>`,
    'button.mpx': `<script>import {make} from './factory';make({inject:['x','y'],methods:{tap(){this.show()}}})</script>`,
    'factory.ts': factory,
    'common.ts': "export * from './opts'; export {default as ui} from './ui'",
    'opts.ts': "import {getMixin} from '@mpxjs/core';export const extra=getMixin({data:{title:'ok'}})",
    'ui.ts': "import {getMixin} from '@mpxjs/core';export default getMixin({methods:{show(){}}})",
  }, async (cg, write, compare) => {
    const query = (kinds: string[]) => cg.mpx({ symbol: 'button.mpx#$component', kinds }).edges ?? [];
    expect(query(['mixes'])).toMatchObject([
      { dst: 'ui.ts#default', path: 'factory.ts', line: 9 }, { dst: 'opts.ts#extra', path: 'factory.ts', line: 4 },
    ]);
    expect(cg.mpx({ symbol: 'button.mpx#tap' }).edges).toMatchObject([{ dst: 'button.mpx#show' }]);
    expect(query(['inject', 'injects']).filter(e => e.kind === 'injects').map(e => e.dst).sort())
      .toEqual(['group.mpx#@provide:y:0', 'p.mpx#@provide:x:0']);
    write('factory.ts', factory.replace('push(...list) }', 'push(...list) }\n  o.mixins=[]'));
    await cg.sync();
    expect(query(['mixes'])).toEqual([]);
    expect(cg.mpx({ symbol: 'button.mpx#show' }).candidates).toEqual([]);
    await compare();
  });
}, 60000);

it('reselects framework extensions without activating uncertain registrations', async () => {
  const app = `<script>import m, {implement} from '@mpxjs/core'
    m.injectMixins({methods:{only(){}}},{types:['page'],stage:-10})
    m.mixin({methods:{shared(){}}})
    if (__mpx_mode__ === 'web') implement('onShareAppMessage',{modes:['web'],remove:true})
    if (runtime) m.config.setDataHandler=()=>{}
    function local(m){m.config.proxyEventHandler=()=>{}}
    {const m=other;m.mixin({methods:{shadow(){}}})}
    m.use(plugin)
    App({renderTriggered(){}})
    </script><json>{pages:['./p']}</json>`;
  await indexed({
    'app.mpx': app,
    'p.mpx': `<template><card/></template><script>Page({get renderTracked(){return false}})</script>
      <json>{usingComponents:{card:'./card'}}</json>`,
    'card.mpx': `<script setup>import {onRenderTracked} from '@mpxjs/core';onRenderTracked(null)</script>`,
  }, async (cg, write, compare) => {
    const extensions = () => cg.mpx({ symbol: 'app.mpx#$component', kinds: ['extension', 'global_hook'] }).edges?.map(e => e.api);
    const keys = (symbol: string) => cg.mpx({ symbol }).candidates?.map(c => c.key).sort();
    expect(keys('only')).toEqual(['p.mpx#only']);
    expect(keys('shared')).toEqual(['card.mpx#shared', 'p.mpx#shared']);
    expect(keys('shadow')).toEqual([]);
    expect(keys('renderTracked')).toEqual([]);
    expect(cg.mpx({ symbol: 'renderTriggered' }).candidates?.[0]?.kind).toBe('method');
    expect(extensions()).toEqual(['use']);
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues).toContainEqual(expect.objectContaining({ reason: 'unknown_global_hook' }));
    write('app.mpx', app.replace("types:['page']", "types:['component']"));
    write('.codegraph-mpx.json', '[{"mode":"web","env":"test"}]');
    await cg.sync();
    expect(extensions()).toEqual(['implement', 'use']);
    expect(keys('only')).toEqual(['card.mpx#only']);
    await compare();
  });
}, 60000);
