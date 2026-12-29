import { expect, it } from 'vitest';
import { indexed } from './helpers/mpx-indexed';

it('keeps async module and Store candidates opt-in, scoped to their callback and current exports', async () => {
  const page = (module: string) => `<script>
function save() {}
Page({load(){
  require.async('./${module}?root=sub').then(pkg => {
    pkg.save()
    { const pkg = local; pkg.save() } for (const pkg of others) { pkg.save() }
  })
}, retry(){ require.async('./coupon').then(({save: run}) => run()) },
   missing(){ require.async('./missing').then(pkg => pkg.save()) },
   wrong(){ require.async('./coupon', pkg => pkg.save()) },
   dynamic(name){ require.async(name).then(pkg => pkg.save()) },
   hidden(require){ require.async('./coupon').then(pkg => pkg.save()) },
   overwritten(){ require.async('./coupon').then(pkg => { pkg.save = local; pkg.save() }) },
   loop(){ require.async('./coupon').then(pkg => { for (pkg of others) { pkg.save() } }) },
   replace(){ require.async('./coupon').then(pkg => { (pkg) = other; pkg.save() }) }
})</script>`;
  await indexed({
    'p.mpx': page('coupon'),
    'coupon.js': "export {persist as save} from './impl'",
    'impl.js': 'export function persist(){}',
    'app.mpx': `<template><button bindtap="save"/></template>
<script setup>import {storeAlias as useStore} from './store'
const {save}=useStore()
defineExpose({save})</script>`,
    'store.ts': `let useStore
require.async('./lazy?root=abc')
 .then((s: any) => {useStore = s.useRemote})
 .catch(report)
export {useStore as storeAlias}`,
    'lazy.ts': "export * from './actions'",
    'actions.ts': `import {defineStore} from 'pinia'
export const useRemote=defineStore('a',()=>{
 const save=()=>{}
 return {save}
})`,
  }, async (cg, write, compare) => {
    const candidates = (symbol: string, direction: 'in' | 'out' = 'out') =>
      cg.mpx({ symbol, direction, kinds: ['async_candidate'] }).edges;
    const forward = candidates('p.mpx#load');
    expect(forward).toMatchObject([{ line: 5, dst: 'impl.js#persist', load: { line: 4 }, callback: { line: 4 },
      module: 'coupon.js', exported: 'save', request: './coupon?root=sub', deferred: true }]);
    expect(candidates('impl.js#persist', 'in')?.map(e => e.src).sort()).toEqual(['p.mpx#load', 'p.mpx#retry']);
    expect(cg.mpx({ symbol: 'p.mpx#missing' }).edges).toEqual([]);
    expect(candidates('p.mpx#missing')).toEqual([]);
    expect(cg.mpx({ diagnostics: true }).diagnostics![0]!.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: 'unsupported', reason: 'unsupported_async_callback', path: 'p.mpx', line: 10 }),
      expect.objectContaining({ category: 'runtime_unknown', reason: 'dynamic_async_request', path: 'p.mpx', line: 11 }),
    ]));
    const limited = cg.mpx({ diagnostics: true, file: 'p.mpx', limit: 1 }).diagnostics![0]!;
    expect(limited).toMatchObject({ truncated: true, counts: { unsupported: 1, runtime_unknown: 1 } });
    expect(limited.issues).toHaveLength(1);
    expect(cg.mpx({ symbol: 'p.mpx#load' }).edges).toEqual([]);
    const event = 'app.mpx#@tap:0';
    expect(cg.mpx({ symbol: event }).edges).toEqual([]);
    expect(candidates(event)).toMatchObject([{ dst: 'actions.ts#save', load: { line: 2 }, assignment: { line: 3 } }]);
    expect(candidates('actions.ts#save', 'in')).toEqual(candidates(event));
    write('coupon.js');
    write('new-coupon.js', "export {persist as save} from './impl'");
    write('lazy.ts', "export * from './actions'; const local=()=>({}); export {local as useRemote}");
    await cg.sync();
    expect(candidates(event)).toEqual([]);
    expect(candidates('impl.js#persist', 'in')).toEqual([]);
    await compare();
    write('lazy.ts');
    write('p.mpx', page('new-coupon'));
    await cg.sync();
    expect(candidates('impl.js#persist', 'in')).toMatchObject([{ src: 'p.mpx#load', module: 'new-coupon.js' }]);
    expect(candidates(event)).toEqual([]);
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues).toContainEqual(expect.objectContaining({
      reason: 'unresolved_async_export', src: event, request: './lazy?root=abc',
      load: { path: 'store.ts', line: 2, column: 0 },
    }));
    await compare();
  });
});

it('keeps local messages, explicit locale fallback and dynamic keys separate across resource changes', async () => {
  const webpack = (file: string) => `const Mpx=require('@mpxjs/webpack-plugin')
const path=require('path')
module.exports={plugins:[new Mpx({i18n:{locale:'zh',fallbackLocale:'en',
messagesPath:path.resolve(__dirname,'./${file}')}})]}`;
  await indexed({
    'webpack.config.js': webpack('messages.js'),
    'messages.js': "export default {zh:{home:{title:'private-copy'}},en:{help:'fallback-copy'}}",
    'p.mpx': `<template><view>{{$t('home.title')}} {{$t(key)}}</view></template>
<script>Page({show(key){this.$t('help');this.$t(key)}})</script>`,
    'local.mpx': `<template><view>{{t('home.title')}} {{$t('home.title')}}</view></template>
<script setup>import {useI18n as useLocale} from '@mpxjs/core'
import messages from './labels'
const {t}=useLocale({messages})
function shadow(t){t('home.title')}
defineExpose({t})</script>`,
    'labels.ts': "export default {zh:{home:{title:'local-copy'}}}",
    'foreign.mpx': `<template>{{t('home.title')}}</template>
<script setup>import {useI18n} from 'other'
const {t}=useI18n()
defineExpose({t})</script>`,
    'custom.mpx': `<template>{{$t('home.title')}}</template>
<script>Page({$t(key){},show(){this.$t('home.title')}})</script>`,
  }, async (cg, write, compare) => {
    const query = (symbol: string) => cg.mpx({ symbol, kinds: ['translates'] });
    expect(query('p.mpx#show').edges).toMatchObject([{ line: 2, locale: 'en', fallback: true, scope: 'global' }]);
    const local = query('local.mpx#$component');
    expect(local.edges?.map(e => e.dst).sort()).toEqual(['labels.ts#@translation:zh:home.title', 'messages.js#@translation:zh:home.title']);
    expect(JSON.stringify(local)).not.toContain('private-copy');
    expect(query('local.mpx#shadow').edges).toEqual([]);
    expect(query('foreign.mpx#$component').edges).toEqual([]);
    expect(query('custom.mpx#$component').edges).toEqual([]);
    expect(query('custom.mpx#show').edges).toEqual([]);
    expect(cg.mpx({ symbol: 'labels.ts#@translation:zh:home.title', direction: 'in', kinds: ['translates'] }).edges)
      .toMatchObject([{ src: 'local.mpx#$component', line: 1, scope: 'local' }]);
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: 'i18n_reference', expression: 'key', line: 1 }),
      expect.objectContaining({ reason: 'i18n_reference', expression: 'key', line: 2 }),
    ]));
    write('webpack.config.js', webpack('new.json'));
    write('new.json', '{"zh":{"home":{"title":"new"}}}');
    await cg.sync();
    expect(query('p.mpx#show').edges).toEqual([]);
    expect(query('messages.js#@translation:zh:home.title').candidates).toEqual([]);
    expect(query('p.mpx#$component').edges).toMatchObject([{ dst: 'new.json#@translation:zh:home.title' }]);
    await compare();
    write('labels.ts');
    await cg.sync();
    expect(query('local.mpx#$component').edges).toMatchObject([{ scope: 'global', dst: 'new.json#@translation:zh:home.title' }]);
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues).toContainEqual(
      expect.objectContaining({ path: 'local.mpx', reason: 'unresolved_i18n_messages' }));
    await compare();
  });
});
