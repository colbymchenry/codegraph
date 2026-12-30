import { expect, it } from 'vitest';
import { analyze } from './helpers/mpx-analysis';

it('resolves ordered mixins per instance and tracks only effective application hooks', () => {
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
  const { bindings, edges } = analyze(files, { mode: 'wx' });
  expect(bindings.get('p.mpx#title')?.path).toBe('p.mpx');
  expect(bindings.get('p.mpx#go')?.path).toBe('app.mpx');
  expect(bindings.has('card.mpx#go')).toBe(false);
  expect([...bindings.values()].some(b => b.name === 'maybe')).toBe(false);
  expect(edges.some(e => e.kind === 'extension')).toBe(false);
  expect(edges.filter(e => e.src === 'p.mpx#$component' && e.kind === 'mixin_hook')).toMatchObject([
    { priority: 1, path: 'first.js' }, { priority: 2, path: 'p.mpx' },
    { priority: 3, dst: 'p.mpx#onLoad' }, { priority: 4, path: 'app.mpx' },
  ]);
  expect(edges.filter(e => e.dst === 'q.mpx#go' && e.kind === 'calls')).toMatchObject([{ src: 'q.mpx#@mixin:onLoad:0' }]);
  expect(edges.filter(e => e.dst === 'app.mpx#proxyEventHandler' && e.kind === 'via_proxy')).toMatchObject([
    { reason: 'inline', src: 'p.mpx#@tap:1' }, { reason: 'modifier', src: 'p.mpx#@tap:2' },
    { reason: 'rule', src: 'q.mpx#@tap:0' },
  ]);
  expect(edges.filter(e => e.kind === 'set_data_hook')).toMatchObject([{ src: 'p.mpx#tap', dst: 'app.mpx#setDataHandler' }]);
  expect(edges.find(e => e.dst === 'app.mpx#errorHandler' && e.kind === 'global_hook')).toMatchObject({ path: 'init.ts', line: 4 });
  expect(bindings.get('p.mpx#renderTracked')).toMatchObject({ enabled: true, kind: 'render_debug' });
  expect(bindings.get('p.mpx#shallowReactivePattern')?.kind).toBe('shallow_pattern');
  expect(edges.some(e => e.src === 'p.mpx#renderTracked' && e.kind === 'calls')).toBe(false);
  expect(edges.filter(e => e.dst === 'first.js#default' && e.kind === 'mixes').map(e => e.src).sort())
    .toEqual(['p.mpx#$component', 'q.mpx#$component']);

  files['webpack.config.js'] = config.replace('q.mpx', 'elsewhere.mpx');
  expect(analyze(files).edges.filter(e => e.kind === 'via_proxy').map(e => e.reason)).toEqual(['inline', 'modifier']);
  files['p.mpx'] = page.replace('first,last', 'last,first');
  files['webpack.config.js'] = config.replace('development', 'production');
  files['app.mpx'] = app.replace('stage:20', 'stage:0').replace('App({})', `
    delete m.config.errorHandler
    m.config['setDataHandler']=null
    Object.assign(m.config,{proxyEventHandler:null})
    App({})`);
  const changed = analyze(files);
  expect(changed.bindings.get('p.mpx#title')?.path).toBe('first.js');
  expect(changed.bindings.get('p.mpx#go')?.path).toBe('p.mpx');
  expect(changed.bindings.get('card.mpx#onRenderTriggered')?.enabled).toBe(false);
  expect(changed.edges.some(e => e.kind === 'global_hook')).toBe(false);
});

it('looks up static and uncertain injection keys by actual tag usage after changes', () => {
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
  const paths = analyze(files).edges.filter(e => e.kind === 'injects');
  const direct = paths.filter(e => !e.candidate);
  expect(new Set(direct.map(e => e.src)).size).toBe(2);
  expect(direct.map(e => e.dst).sort()).toEqual(['middle.mpx#@provide:client:0', 'p.mpx#@provide:client:0']);
  const uncertain = paths.filter(e => e.candidate);
  expect(uncertain).toHaveLength(3);
  expect(uncertain.every(e => e.src.includes('maybe'))).toBe(true);
  files['middle.mpx'] = middle.replace('client:', 'other:');
  const changed = analyze(files).edges.filter(e => e.kind === 'injects' && !e.candidate);
  expect(new Set(changed.map(e => e.dst))).toEqual(new Set(['p.mpx#@provide:client:0']));
  expect(changed.map(e => e.usages?.length).sort()).toEqual([1, 2]);
});

it('follows verified mixin wrappers and separates generic host providers after a reassignment', () => {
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
  const files = {
    'p.mpx': page('button'), 'q.mpx': page('other'), 'other.mpx': '<template/>',
    'group.mpx': `<template><item/></template><script>Component({provide:{y:2}})</script>
      <json>{componentGenerics:{item:true}}</json>`,
    'button.mpx': `<script>import {make} from './factory';make({inject:['x','y'],methods:{tap(){this.show()}}})</script>`,
    'factory.ts': factory,
    'common.ts': "export * from './opts'; export {default as ui} from './ui'",
    'opts.ts': "import {getMixin} from '@mpxjs/core';export const extra=getMixin({data:{title:'ok'}})",
    'ui.ts': "import {getMixin} from '@mpxjs/core';export default getMixin({methods:{show(){}}})",
  };
  const { edges } = analyze(files);
  expect(edges.filter(e => e.kind === 'mixes')).toMatchObject([
    { dst: 'ui.ts#default', path: 'factory.ts', line: 9 },
    { dst: 'opts.ts#extra', path: 'factory.ts', line: 4 },
  ]);
  expect(edges.filter(e => e.src === 'button.mpx#tap')).toMatchObject([{ dst: 'button.mpx#show' }]);
  expect(edges.filter(e => e.kind === 'injects').map(e => e.dst).sort())
    .toEqual(['group.mpx#@provide:y:0', 'p.mpx#@provide:x:0']);
  files['factory.ts'] = factory.replace('push(...list) }', 'push(...list) }\n o.mixins=[]');
  const changed = analyze(files);
  expect(changed.edges.some(e => e.kind === 'mixes')).toBe(false);
  expect(changed.bindings.has('button.mpx#show')).toBe(false);
});

it('reselects framework extensions without activating uncertain registrations', () => {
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
  const files = {
    'app.mpx': app,
    'p.mpx': `<template><card/></template><script>Page({get renderTracked(){return false}})</script>
      <json>{usingComponents:{card:'./card'}}</json>`,
    'card.mpx': `<script setup>import {onRenderTracked} from '@mpxjs/core';onRenderTracked(null)</script>`,
  };
  const { bindings, edges, diagnostics } = analyze(files, { mode: 'wx' });
  const keys = (name: string) => [...bindings.values()].filter(b => b.name === name).map(b => b.key).sort();
  expect(keys('only')).toEqual(['p.mpx#only']);
  expect(keys('shared')).toEqual(['card.mpx#shared', 'p.mpx#shared']);
  expect(keys('shadow')).toEqual([]);
  expect(keys('renderTracked')).toEqual([]);
  expect(bindings.get('app.mpx#renderTriggered')?.kind).toBe('method');
  expect(edges.filter(e => e.kind === 'extension').map(e => e.api)).toEqual(['use']);
  expect(diagnostics).toContainEqual(expect.objectContaining({ reason: 'unknown_global_hook' }));
  files['app.mpx'] = app.replace("types:['page']", "types:['component']");
  const web = analyze(files, { mode: 'web' });
  expect(web.edges.filter(e => e.kind === 'extension').map(e => e.api)).toEqual(['implement', 'use']);
  expect(web.bindings.has('card.mpx#only')).toBe(true);
  expect(web.bindings.has('p.mpx#only')).toBe(false);
});
