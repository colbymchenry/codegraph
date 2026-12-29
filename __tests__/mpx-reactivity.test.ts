import { expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { indexed } from './helpers/mpx-indexed';
import { CodeGraph } from '../src';

it('keeps reactive aliases, accessors, watcher sources and scope disposal distinct across sync', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cg-mpx-effects-'));
  const source = `<template>{{total}} {{privateCount}}</template>
<script setup>
import {reactive, toRefs, computed, ref, watch, effectScope, onScopeDispose, onLoad, unref} from '@mpxjs/core'
const state = reactive({price: 2, discount: 1})
const {price: unit} = toRefs(state)
const privateCount = ref(3)
const total = computed({
  get(){ return unref(unit) * privateCount.value },
  set(v){ privateCount.value = v }
})
function reload(){}
function clean(){}
const outer = effectScope()
outer.run(() => {
  const inner = effectScope()
  inner.run(() => {
    onScopeDispose(clean)
    watch(privateCount, reload, {immediate:true, flush:'post'})
  })
  inner.stop()
})
function shadow(inner) { inner.pause() }
onLoad(() => reload())
defineExpose({total})
</script>`;
  const write = (text: string) => writeFileSync(join(dir, 'page.mpx'), text);
  write(source);
  const cg = await CodeGraph.init(dir);
  try {
    await cg.indexAll();
    const edges = (name: string, kinds: string[], direction: 'in' | 'out' = 'out') =>
      cg.mpx({ symbol: 'page.mpx#' + name, kinds, direction }).edges ?? [];
    const inverse = (name: string) => edges(name, ['reads'], 'in').map(e => e.src);
    expect(inverse('state.price')).toEqual(['page.mpx#unit', 'page.mpx#total', 'page.mpx#$component']);
    expect(inverse('privateCount')).toEqual(['page.mpx#total', 'page.mpx#$component']);
    expect(edges('total', ['writes'])).toMatchObject([{ dst: 'page.mpx#privateCount', line: 9, accessor: 'set' }]);
    expect(edges('privateCount', ['reads'], 'in').find(e => e.src === 'page.mpx#total')?.accessor).toBe('get');
    expect(edges('inner', ['disposes', 'calls'])).toMatchObject([{ line: 17 }, { dst: 'page.mpx#clean' }]);
    expect(edges('outer', ['disposes'])).toEqual([]);
    expect(edges('inner', ['scope_action'], 'in').map(e => e.api).sort()).toEqual(['run', 'stop']);
    const triggered = cg.mpx({ symbol: 'privateCount', kinds: ['may_trigger', 'calls'] });
    expect(triggered.nodes?.find(n => n.watcher)?.watcher).toMatchObject({ options: { immediate: true, flush: 'post' } });
    expect(triggered.edges).toMatchObject([{ kind: 'may_trigger' }, { dst: 'page.mpx#reload', deferred: true }]);
    expect(cg.mpx({ symbol: 'onLoad' }).nodes?.[0]?.lifecycle).toEqual({ owner: 'page', registration: 'composition', trigger: 'onLoad' });
    write(source.replace('price: unit', 'discount: unit').replace('watch(privateCount', 'watch(unit').replace('onLoad(()', 'onShow(()').replace('onLoad,', 'onShow,'));
    await cg.sync();
    expect(inverse('state.price')).toEqual([]);
    expect(inverse('state.discount')).toContain('page.mpx#unit');
    expect(edges('privateCount', ['may_trigger'])).toEqual([]);
    expect(edges('unit', ['may_trigger'])).toHaveLength(1);
    expect(cg.mpx({ symbol: 'onLoad' }).candidates).toEqual([]);
    expect(edges('onShow', ['calls'])).toMatchObject([{ dst: 'page.mpx#reload' }]);
  } finally {
    cg.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60000);

it('distinguishes instance updates, deferred calls, synchronous watches and shadowed names', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cg-mpx-updates-'));
  writeFileSync(join(dir, 'p.mpx'), `<script>Page({data:{item:{}, id:0}, computed:{label(){return this.id + this.item.title}}, save(){
    this.$set(this.item, 'title', 'a')
    this.$delete(this.item, 'old')
    this.setData({id:1}, ()=>this.reload())
    this.$nextTick(function(){ this.wrong() })
  }, reload(){}, wrong(){}})</script>`);
  writeFileSync(join(dir, 'q.mpx'), `<script setup>
    import {watchEffect, ref} from '@mpxjs/core'
    const a=ref(0), b=ref(1), c=ref(2)
    watchEffect(async () => {
      {const b=local();consume(b.value)}
      await send(a.value)
      consume(c.value)
    })
  </script>`);
  const cg = await CodeGraph.init(dir);
  try {
    await cg.indexAll();
    const label = cg.mpx({ symbol: 'label', kinds: ['writes', 'reads'] });
    expect(label.edges?.map(e => [e.kind, e.dst]).sort()).toEqual([['reads', 'p.mpx#id'], ['reads', 'p.mpx#item']]);
    const changed = cg.mpx({ symbol: 'save', kinds: ['writes', 'deletes'] });
    expect(changed.edges?.map(e => [e.kind, e.api, e.fieldPath]).sort()).toEqual([
      ['deletes', '$delete', 'item.old'], ['writes', '$set', 'item.title'], ['writes', 'setData', 'id'],
    ]);
    const schedule = cg.mpx({ symbol: 'save', kinds: ['calls', 'schedules'] });
    expect(schedule.edges?.filter(e => e.kind === 'calls')).toMatchObject([{ dst: 'p.mpx#reload', deferred: true }]);
    for (const symbol of ['a', 'b', 'c']) {
      expect(cg.mpx({ symbol, kinds: ['may_trigger'] }).edges).toHaveLength(symbol === 'a' ? 1 : 0);
    }
  } finally {
    cg.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60000);

it('distinguishes platform and runtime aliases, lifecycle references and unsupported guards', async () => {
  const script = `<script setup>
import {save} from './api'
const mode = __mpx_mode__
function go(){
 if(mode==='wx') save()
 if(mode==='ali') save()
 /*汉*/ save()
 switch(__mpx_mode__){case 'ali': save(); break}
}
defineExpose({go})</script>`;
  const ref = `<script>import {make} from './helper'
function loadCoupons(){}
function onLoad(){loadCoupons()}
make({onLoad})</script>`;
  await indexed({
    '.codegraph-mpx.json': JSON.stringify(['wx', 'ali'].map(mode => ({ mode, env: 'test' }))),
    'p.mpx': script, 'api.ts': 'export function save(){}',
    'helper.ts': "import {createPage} from '@mpxjs/core';export const make=o=>createPage(o)",
    'page.mpx': ref,
    'card.mpx': `<script>Component({methods:{onLoad(){}}, get onShow(){return fn},
      lifetimes:{attached(){}},pageLifetimes:{show(){}}})</script>`,
  }, async (cg, write, compare) => {
    const sites = (scope: number, reverse: boolean) => cg.mpx({
      scope, symbol: reverse ? 'api.ts#save' : 'p.mpx#go', direction: reverse ? 'in' : 'out', kinds: ['calls'],
    }).edges?.map(e => [e.line, e.column]);
    for (const scope of [0, 1]) {
      expect(sites(scope, false)).toEqual([scope === 0 ? [5, 17] : [6, 18], [7, 9]]);
      expect(sites(scope, true)).toEqual(sites(scope, false));
    }
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues).toContainEqual(expect.objectContaining({
      reason: 'unknown_build_condition', line: 8,
    }));
    const life = (symbol: string) => cg.mpx({ symbol, scope: 0, kinds: ['registers', 'calls'] });
    expect(life('page.mpx#$component').edges).toMatchObject([
      { dst: 'page.mpx#@instance:onLoad', line: 4 }, { dst: 'page.mpx#onLoad' }, { dst: 'page.mpx#loadCoupons' },
    ]);
    expect(life('card.mpx#$component').nodes?.map(b => b.lifecycle).filter(Boolean)).toEqual([
      { owner: 'component', registration: 'lifetimes', trigger: 'attached' },
      { owner: 'component', registration: 'pageLifetimes', trigger: 'show' },
    ]);
    write('p.mpx', script.replace('go()', 'go(mode)'));
    write('page.mpx', ref.replaceAll('onLoad', 'onShow'));
    await cg.sync();
    expect(sites(0, false)).toEqual([[5, 17], [6, 18], [7, 9]]);
    expect(sites(1, true)).toEqual(sites(0, false));
    expect(life('page.mpx#@instance:onLoad').candidates).toEqual([]);
    expect(life('page.mpx#@instance:onShow').nodes?.[0]?.lifecycle?.trigger).toBe('onShow');
    await compare();
  });
}, 60000);

it('moves shallow sources, cleanup registrations and scheduled actions without leaking shadowed bindings', async () => {
  const refs = `<template>{{total}} {{price}}</template><script setup>
import {ref,shallowReactive,shallowRef,toRef,customRef,computed,watchEffect} from '@mpxjs/core'
const state=shallowReactive({unit:1,next:2,nested:{tax:3}})
const price=toRef(state,'unit'), count=customRef(factory), fee=shallowRef(1)
const total=computed(()=>price.value*count.value+fee.value+state.nested.tax)
const shadow=computed(price=>price.value)
for(const price of list) watchEffect(()=>consume(price.value))
defineExpose({total,shadow})</script>`;
  const effects = `<script>import {ref,watch,effectScope,onScopeDispose,getCurrentScope} from '@mpxjs/core'
Page({setup(){
  const id=ref(1)
  function clean(){}
  watch(id,clean)
  const outer=effectScope()
  outer.run(async ()=>{
    const isolated=effectScope(true)
    isolated.run(()=>onScopeDispose(clean))
    await next()
    onScopeDispose(clean)
  })
  const f=function outer(){outer.stop()}
  getCurrentScope()
}})</script>`;
  const opts = `<script>Page({data:{x:0,y:1,other:2},computed:{
    sum:{get(){return this.x+this.y},set(v){this.data.x=v;this.other}},
    get bad(){return this.other}
  },update(){
    this.$forceUpdate({'x.name':1},this.reload)
    this.$nextTick(()=>this.render())
    this.$watch('y',{handler(){this.reload()},immediate:true})
    this.$set(this,key,1)
    other.$nextTick(()=>this.wrong())
  },reload(){},render(){},wrong(){}})</script>`;
  await indexed({ 'refs.mpx': refs, 'scope.mpx': effects, 'page.mpx': opts }, async (cg, write, compare) => {
    const edges = (symbol: string, kinds: string[], direction: 'in' | 'out' = 'out', depth = 1) =>
      cg.mpx({ symbol, kinds, direction, depth }).edges ?? [];
    expect(edges('total', ['reads']).map(e => e.dst).sort()).toEqual(['refs.mpx#count', 'refs.mpx#fee', 'refs.mpx#price', 'refs.mpx#state.nested']);
    expect(edges('price', ['reads', 'may_trigger'], 'in')).toMatchObject([{ src: 'refs.mpx#total' }]);
    expect(edges('price', ['reads'])).toMatchObject([{ dst: 'refs.mpx#state.unit' }]);
    expect(edges('sum', ['reads', 'writes']).map(e => [e.kind, e.dst])).toEqual([
      ['reads', 'page.mpx#x'], ['reads', 'page.mpx#y'], ['writes', 'page.mpx#x'],
    ]);
    expect(cg.mpx({ symbol: 'bad' }).candidates).toEqual([]);
    expect(cg.mpx({ diagnostics: true }).diagnostics![0]!.issues).toContainEqual(
      expect.objectContaining({ reason: 'unresolved_watch_source', path: 'refs.mpx' }));
    expect(edges('id', ['may_trigger', 'calls'], 'out', 2)).toMatchObject([
      { kind: 'may_trigger' }, { dst: 'scope.mpx#clean', deferred: true },
    ]);
    expect(edges('outer', ['disposes', 'contains_effect'])).toEqual([]);
    expect(edges('outer', ['scope_action'], 'in')).toMatchObject([{ api: 'run' }]);
    expect(edges('isolated', ['disposes'])).toMatchObject([{ line: 9 }]);
    expect(edges('update', ['schedules', 'calls'], 'out', 2).filter(e => e.kind === 'calls')).toMatchObject([
      { dst: 'page.mpx#reload', deferred: true }, { dst: 'page.mpx#render', deferred: true },
    ]);
    expect(edges('update', ['writes'])).toMatchObject([{ api: '$forceUpdate', fieldPath: 'x.name' }]);
    expect(edges('y', ['may_trigger', 'calls'], 'out', 2)).toMatchObject([{ kind: 'may_trigger' }, { dst: 'page.mpx#reload' }]);
    write('refs.mpx', refs.replace("'unit'", "'next'").replace('+fee.value', ''));
    write('scope.mpx', effects.replace('isolated.run(()=>onScopeDispose(clean))', 'onScopeDispose(clean)'));
    write('page.mpx', opts.replace('this.render()', 'this.reload()'));
    await cg.sync();
    expect(edges('price', ['reads'])).toMatchObject([{ dst: 'refs.mpx#state.next' }]);
    expect(edges('fee', ['reads'], 'in')).toEqual([]);
    expect(edges('outer', ['disposes'])).toHaveLength(1);
    expect(edges('isolated', ['disposes'])).toEqual([]);
    expect(edges('render', ['calls'], 'in')).toEqual([]);
    await compare();
  });
}, 60000);

it('changes explicit watcher sources and honors overrides before scheduling callbacks', async () => {
  const script = `<script setup>
import mpx, {watch as observe,ref,reactive} from '@mpxjs/core'
const state=reactive({price:0})
const count=ref(0), other=ref(1)
function reload(){mpx.request({method:'get',url:'/orders'})}
observe([count,()=>state.price], ()=>{other.value++;reload()}, {deep:true,flush:'post'})
</script>`;
  const page = `<script>Page({mixins:[{methods:{$nextTick(){},$set(){}}}],data:{id:0},
    go(){this.$nextTick(()=>this.run());this.$set(this,'id',1)},run(){}})</script>`;
  await indexed({ 'p.mpx': script, 'q.mpx': page }, async (cg, write, compare) => {
    const sources = () => cg.mpx({ symbol: 'GET /orders', direction: 'in', kinds: ['calls', 'may_trigger'] })
      .edges?.filter(e => e.kind === 'may_trigger').map(e => e.src).sort();
    const updates = () => cg.mpx({ symbol: 'q.mpx#go', kinds: ['calls', 'schedules', 'writes'] }).edges;
    expect(sources()).toEqual(['p.mpx#count', 'p.mpx#state.price']);
    const chain = cg.mpx({ symbol: 'count', kinds: ['may_trigger', 'calls'] });
    expect(chain.nodes?.find(n => n.watcher)?.watcher).toMatchObject({ source: 'explicit', options: { deep: true, flush: 'post' } });
    expect(chain.edges?.at(1)).toMatchObject({ dst: 'p.mpx#reload', deferred: true });
    expect(updates()?.map(e => e.dst)).toEqual(['q.mpx#$nextTick', 'q.mpx#$set']);
    write('p.mpx', script.replace('[count,()=>state.price]', 'other'));
    write('q.mpx', page.replace('mixins:[{methods:{$nextTick(){},$set(){}}}],', ''));
    await cg.sync();
    expect(sources()).toEqual(['p.mpx#other']);
    expect(updates()).toMatchObject([
      { kind: 'schedules', api: '$nextTick' }, { kind: 'writes', api: '$set' }, { dst: 'q.mpx#run', deferred: true },
    ]);
    await compare();
  });
}, 60000);
