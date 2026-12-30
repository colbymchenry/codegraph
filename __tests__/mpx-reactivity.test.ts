import { expect, it } from 'vitest';
import { describeSynthesizedHop } from '../src/graph/synthesized-hop';
import { analyze } from './helpers/mpx-analysis';
import { indexed } from './helpers/mpx-indexed';

it('keeps repeated lifecycle registrations searchable under the original hook name', async () => {
  await indexed({
    'page.mpx': `<script setup>
import {onLoad} from '@mpxjs/core'
function loadA(){}
function loadB(){}
onLoad(loadA)
onLoad(loadB)
</script>`,
  }, async cg => {
    const hooks = cg.getNodesByName('onLoad').filter(n => n.kind === 'method');
    expect(hooks.sort((a, b) => a.startLine - b.startLine).map(hook => [
      hook.startLine, cg.getCallees(hook.id).filter(c => c.edge.kind === 'calls').map(c => c.node.name),
    ])).toEqual([[5, ['loadA']], [6, ['loadB']]]);
  });
});

it('links watched values to their possible handlers without claiming direct calls', async () => {
  const source = `<script setup>
import {ref, watch} from '@mpxjs/core'
const count = ref(0)
const other = ref(1)
function reload(){}
watch(count, reload)
</script>`;
  await indexed({
    'page.mpx': source,
    'options.mpx': '<script>Page({data:{value:0},watch:{value:"refresh"},refresh(){}})</script>',
  }, async (cg, write, compare) => {
    const handlers = (name: string) => cg.getCallees(cg.getNodesByName(name)[0]!.id)
      .filter(c => ['reload', 'refresh'].includes(c.node.name));
    expect(handlers('count')).toMatchObject([{
      node: { name: 'reload' }, edge: { kind: 'references', line: 6, metadata: { via: 'may_trigger' } },
    }]);
    expect(describeSynthesizedHop(handlers('count')[0]?.edge)?.summary).toContain('may trigger');
    expect(handlers('value')).toMatchObject([{ node: { name: 'refresh' }, edge: { kind: 'references' } }]);
    write('page.mpx', source.replace('watch(count, reload)', 'watch(other, () => reload())'));
    await cg.sync();
    expect(handlers('count')).toEqual([]);
    expect(handlers('other')).toMatchObject([{ node: { name: 'reload' }, edge: { kind: 'references' } }]);
    await compare();
  });
});

it('keeps reactive aliases, accessors, watcher sources and scope disposal distinct', () => {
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
  const { edges, bindings } = analyze({ 'page.mpx': source });
  expect(edges.filter(e => e.kind === 'reads').map(e => [e.src, e.dst]).sort()).toEqual([
    ['page.mpx#$component', 'page.mpx#total'],
    ['page.mpx#total', 'page.mpx#privateCount'],
    ['page.mpx#total', 'page.mpx#unit'],
    ['page.mpx#unit', 'page.mpx#state.price'],
  ]);
  expect(edges.find(e => e.src === 'page.mpx#total' && e.kind === 'writes')).toMatchObject({
    dst: 'page.mpx#privateCount', line: 9, accessor: 'set',
  });
  expect(edges.find(e => e.dst === 'page.mpx#privateCount' && e.kind === 'reads')?.accessor).toBe('get');
  const dispose = edges.filter(e => e.kind === 'disposes');
  expect(dispose).toMatchObject([{ src: 'page.mpx#inner', line: 17 }]);
  expect(edges.find(e => e.src === dispose[0]!.dst && e.kind === 'calls')?.dst).toBe('page.mpx#clean');
  expect(edges.filter(e => e.dst === 'page.mpx#inner' && e.kind === 'scope_action').map(e => e.api).sort()).toEqual(['run', 'stop']);
  const trigger = edges.find(e => e.src === 'page.mpx#privateCount' && e.kind === 'may_trigger')!;
  expect(bindings.get(trigger.dst)?.watcher).toMatchObject({ options: { immediate: true, flush: 'post' } });
  expect(edges.find(e => e.src === trigger.dst && e.kind === 'calls')).toMatchObject({ dst: 'page.mpx#reload', deferred: true });
  expect(bindings.get('page.mpx#onLoad')?.lifecycle).toEqual({ owner: 'page', registration: 'composition', trigger: 'onLoad' });
  const changed = analyze({ 'page.mpx': source.replace('price: unit', 'discount: unit')
    .replace('watch(privateCount', 'watch(unit').replaceAll('onLoad', 'onShow') });
  expect(changed.edges.filter(e => e.src === 'page.mpx#unit' && e.kind === 'reads')).toMatchObject([{ dst: 'page.mpx#state.discount' }]);
  expect(changed.edges.filter(e => e.kind === 'may_trigger')).toMatchObject([{ src: 'page.mpx#unit' }]);
  expect(changed.bindings.has('page.mpx#onLoad')).toBe(false);
  expect(changed.edges.find(e => e.src === 'page.mpx#onShow' && e.kind === 'calls')?.dst).toBe('page.mpx#reload');
});

it('distinguishes instance updates, deferred calls, synchronous watches and shadowed names', () => {
  const files = {
    'p.mpx': `<script>Page({data:{item:{}, id:0}, computed:{label(){return this.id + this.item.title}}, save(){
    this.$set(this.item, 'title', 'a')
    this.$delete(this.item, 'old')
    this.setData({id:1}, ()=>this.reload())
    this.$nextTick(function(){ this.wrong() })
  }, reload(){}, wrong(){}})</script>`,
    'q.mpx': `<script setup>
    import {watchEffect, ref} from '@mpxjs/core'
    const a=ref(0), b=ref(1), c=ref(2)
    watchEffect(async () => {
      {const b=local();consume(b.value)}
      await send(a.value)
      consume(c.value)
    })
  </script>`,
  };
  const { edges } = analyze(files);
  expect(edges.filter(e => e.src === 'p.mpx#label').map(e => [e.kind, e.dst]).sort())
    .toEqual([['reads', 'p.mpx#id'], ['reads', 'p.mpx#item']]);
  const changed = edges.filter(e => e.src === 'p.mpx#save' && ['writes', 'deletes'].includes(e.kind));
  expect(changed.map(e => [e.kind, e.api, e.fieldPath]).sort()).toEqual([
    ['deletes', '$delete', 'item.old'], ['writes', '$set', 'item.title'], ['writes', 'setData', 'id'],
  ]);
  expect(edges.filter(e => e.kind === 'calls')).toMatchObject([{ dst: 'p.mpx#reload', deferred: true }]);
  expect(edges.filter(e => e.kind === 'may_trigger')).toMatchObject([{ src: 'q.mpx#a' }]);
});

it('distinguishes platform and runtime aliases, lifecycle references and unsupported guards', () => {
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
  const files = {
    'p.mpx': script, 'api.ts': 'export function save(){}',
    'helper.ts': "import {createPage} from '@mpxjs/core';export const make=o=>createPage(o)",
    'page.mpx': ref,
    'card.mpx': `<script>Component({methods:{onLoad(){}}, get onShow(){return fn},
      lifetimes:{attached(){}},pageLifetimes:{show(){}}})</script>`,
  };
  for (const mode of ['wx', 'ali']) {
    const { edges, bindings, diagnostics } = analyze(files, { mode });
    const calls = edges.filter(e => e.src === 'p.mpx#go' && e.dst === 'api.ts#save' && e.kind === 'calls');
    expect(calls.map(e => [e.line, e.column])).toEqual([mode === 'wx' ? [5, 17] : [6, 18], [7, 7]]);
    expect(diagnostics).toContainEqual(expect.objectContaining({ reason: 'unknown_build_condition', line: 8 }));
    expect(edges.filter(e => e.path === 'page.mpx' && ['registers', 'calls'].includes(e.kind)).map(e => [e.src, e.dst]))
      .toEqual(expect.arrayContaining([
        ['page.mpx#$component', 'page.mpx#@instance:onLoad'],
        ['page.mpx#@instance:onLoad', 'page.mpx#onLoad'],
        ['page.mpx#onLoad', 'page.mpx#loadCoupons'],
      ]));
    expect([...bindings.values()].filter(b => b.path === 'card.mpx').map(b => b.lifecycle).filter(Boolean)).toEqual([
      { owner: 'component', registration: 'lifetimes', trigger: 'attached' },
      { owner: 'component', registration: 'pageLifetimes', trigger: 'show' },
    ]);
    const changed = analyze({ ...files, 'p.mpx': script.replace('go()', 'go(mode)'), 'page.mpx': ref.replaceAll('onLoad', 'onShow') }, { mode });
    expect(changed.edges.filter(e => e.dst === 'api.ts#save').map(e => [e.line, e.column])).toEqual([[5, 17], [6, 18], [7, 7]]);
    expect(changed.bindings.has('page.mpx#@instance:onLoad')).toBe(false);
    expect(changed.bindings.get('page.mpx#@instance:onShow')?.lifecycle?.trigger).toBe('onShow');
  }
});

it('moves shallow sources, cleanup registrations and scheduled actions without leaking shadowed bindings', () => {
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
  const files = { 'refs.mpx': refs, 'scope.mpx': effects, 'page.mpx': opts };
  const { edges, bindings, diagnostics } = analyze(files);
  expect(edges.filter(e => e.src === 'refs.mpx#total' && e.kind === 'reads').map(e => e.dst).sort())
    .toEqual(['refs.mpx#count', 'refs.mpx#fee', 'refs.mpx#price', 'refs.mpx#state.nested']);
  expect(edges.filter(e => e.dst === 'refs.mpx#price' && ['reads', 'may_trigger'].includes(e.kind))).toMatchObject([{ src: 'refs.mpx#total' }]);
  expect(edges.find(e => e.src === 'refs.mpx#price' && e.kind === 'reads')?.dst).toBe('refs.mpx#state.unit');
  expect(edges.filter(e => e.src === 'page.mpx#sum').map(e => [e.kind, e.dst])).toEqual([
    ['reads', 'page.mpx#x'], ['reads', 'page.mpx#y'], ['writes', 'page.mpx#x'],
  ]);
  expect(bindings.has('page.mpx#bad')).toBe(false);
  expect(diagnostics).toContainEqual(expect.objectContaining({ reason: 'unresolved_watch_source', path: 'refs.mpx' }));
  const watch = edges.find(e => e.src === 'scope.mpx#id' && e.kind === 'may_trigger')!;
  expect(edges.find(e => e.src === watch.dst && e.kind === 'calls')).toMatchObject({ dst: 'scope.mpx#clean', deferred: true });
  expect(edges.some(e => e.src === 'scope.mpx#outer' && ['disposes', 'contains_effect'].includes(e.kind))).toBe(false);
  expect(edges.filter(e => e.dst === 'scope.mpx#outer' && e.kind === 'scope_action')).toMatchObject([{ api: 'run' }]);
  expect(edges.filter(e => e.kind === 'disposes')).toMatchObject([{ src: 'scope.mpx#isolated', line: 9 }]);
  const update = edges.filter(e => e.src === 'page.mpx#update');
  const scheduled = update.filter(e => e.kind === 'schedules').map(e => e.dst);
  expect(edges.filter(e => scheduled.includes(e.src) && e.kind === 'calls')).toMatchObject([
    { dst: 'page.mpx#reload', deferred: true }, { dst: 'page.mpx#render', deferred: true },
  ]);
  expect(update.filter(e => e.kind === 'writes')).toMatchObject([{ api: '$forceUpdate', fieldPath: 'x.name' }]);
  const y = edges.find(e => e.src === 'page.mpx#y' && e.kind === 'may_trigger')!;
  expect(edges.find(e => e.src === y.dst && e.kind === 'calls')?.dst).toBe('page.mpx#reload');

  const changed = analyze({
    'refs.mpx': refs.replace("'unit'", "'next'").replace('+fee.value', ''),
    'scope.mpx': effects.replace('isolated.run(()=>onScopeDispose(clean))', 'onScopeDispose(clean)'),
    'page.mpx': opts.replace('this.render()', 'this.reload()'),
  });
  expect(changed.edges.find(e => e.src === 'refs.mpx#price' && e.kind === 'reads')?.dst).toBe('refs.mpx#state.next');
  expect(changed.edges.some(e => e.dst === 'refs.mpx#fee' && e.kind === 'reads')).toBe(false);
  expect(changed.edges.filter(e => e.kind === 'disposes')).toMatchObject([{ src: 'scope.mpx#outer' }]);
  expect(changed.edges.some(e => e.dst === 'page.mpx#render' && e.kind === 'calls')).toBe(false);
});

it('changes explicit watcher sources and honors overrides before scheduling callbacks', () => {
  const script = `<script setup>
import mpx, {watch as observe,ref,reactive} from '@mpxjs/core'
const state=reactive({price:0})
const count=ref(0), other=ref(1)
function reload(){mpx.request({method:'get',url:'/orders'})}
observe([count,()=>state.price], ()=>{other.value++;reload()}, {deep:true,flush:'post'})
</script>`;
  const page = `<script>Page({mixins:[{methods:{$nextTick(){},$set(){}}}],data:{id:0},
    go(){this.$nextTick(()=>this.run());this.$set(this,'id',1)},run(){}})</script>`;
  const files = { 'p.mpx': script, 'q.mpx': page };
  const { edges, bindings } = analyze(files);
  const triggers = edges.filter(e => e.kind === 'may_trigger');
  expect(triggers.map(e => e.src).sort()).toEqual(['p.mpx#count', 'p.mpx#state.price']);
  const watcher = triggers[0]!.dst;
  expect(triggers[1]!.dst).toBe(watcher);
  expect(bindings.get(watcher)?.watcher).toMatchObject({ source: 'explicit', options: { deep: true, flush: 'post' } });
  expect(edges.find(e => e.src === watcher && e.kind === 'calls')).toMatchObject({ dst: 'p.mpx#reload', deferred: true });
  expect(edges.some(e => e.src === 'p.mpx#reload' && e.dst.endsWith(encodeURIComponent('GET /orders')))).toBe(true);
  expect(edges.filter(e => e.src === 'q.mpx#go').map(e => e.dst)).toEqual(['q.mpx#$nextTick', 'q.mpx#$set']);
  const changed = analyze({
    'p.mpx': script.replace('[count,()=>state.price]', 'other'),
    'q.mpx': page.replace('mixins:[{methods:{$nextTick(){},$set(){}}}],', ''),
  });
  expect(changed.edges.filter(e => e.kind === 'may_trigger')).toMatchObject([{ src: 'p.mpx#other' }]);
  expect(changed.edges.filter(e => e.src === 'q.mpx#go')).toMatchObject([
    { kind: 'schedules', api: '$nextTick' }, { kind: 'writes', api: '$set' },
  ]);
  expect(changed.edges.find(e => e.dst === 'q.mpx#run')).toMatchObject({ kind: 'calls', deferred: true });
});
