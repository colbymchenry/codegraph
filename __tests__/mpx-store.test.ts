import { expect, it } from 'vitest';
import { indexed } from './helpers/mpx-indexed';
import type { CodeGraph } from '../src';

function trace(cg: CodeGraph, symbol: string, direction: 'out' | 'in' = 'out') {
  const result = cg.mpx({ symbol, direction, depth: 10,
    kinds: ['calls', 'binds', 'reads', 'writes', 'subscribes', 'extends_store'] });
  if (!('edges' in result) || !result.edges) throw new Error('No unique Mpx binding for ' + symbol);
  return result.edges.map(e => [e.src, e.kind, e.dst, e.line]);
}

it('keeps external actions, string dispatch and mapped aliases in their owning store across sync', async () => {
  const page = (alias: string) => `<template><button bindtap="${alias}"/></template>
<script>import a from './one'
import b from './two';import {load as ordinary} from './api'
Page({methods:{
 ...a.mapActions({${alias}: 'load'}),
 run(){ b.dispatch('load') },
 unknown(name){ a.dispatch(name); b.dispatch({type:'load'}) },
 masked(a){ a.dispatch('load') },
 plain(){ ordinary() }
}})</script>`;
  await indexed({
    'page.mpx': page('fetch'),
    'refs.mpx': `<template>{{visible}} {{local}}</template>
<script setup>import a from './one'
const {items:local}=a.mapStateToRefs({items:'rows'})
defineExpose({visible:local})</script>`,
    'one.ts': `import {createStoreWithThis} from '@mpxjs/core'
import actions from './actions'
export default createStoreWithThis({actions, state:{rows:[]}, mutations:{apply(rows){this.state.rows=rows}}})`,
    'actions.ts': `import {createActionsWithThis} from '@mpxjs/core'
import methods from './methods'
export default createActionsWithThis({...methods})`,
    'methods.ts': `import {createActionsWithThis} from '@mpxjs/core'
import {request} from './api'
export default createActionsWithThis({load(){const {commit}=this;commit('apply',request())}})`,
    'api.ts': 'export function request(){};export function load(){}',
    'two.ts': `import {createStore} from '@mpxjs/core'; export default createStore({actions:{load(){}}})`,
  }, async (cg, write, compare) => {
    const chain = [
      ['page.mpx#@tap:0', 'binds', 'page.mpx#fetch', 1],
      ['page.mpx#fetch', 'calls', 'methods.ts#load', 5],
      ['methods.ts#load', 'calls', 'one.ts#apply', 3],
      ['one.ts#apply', 'writes', 'one.ts#@state:rows', 3],
    ];
    expect(trace(cg, 'page.mpx#@tap:0')).toEqual(expect.arrayContaining([...chain,
      ['methods.ts#load', 'calls', 'api.ts#request', 3]]));
    expect(trace(cg, 'one.ts#@state:rows', 'in')).toEqual(expect.arrayContaining(chain));
    expect(trace(cg, 'refs.mpx#$component')).toEqual([
      ['refs.mpx#$component', 'reads', 'refs.mpx#@field:visible', 1],
      ['refs.mpx#@field:visible', 'reads', 'one.ts#@state:rows', 3],
    ]);
    expect(trace(cg, 'page.mpx#run')).toEqual([['page.mpx#run', 'calls', 'two.ts#load', 6]]);
    const run = cg.getNodesInFile('page.mpx').find(n => n.name === 'run')!;
    expect(cg.getCallees(run.id).filter(c => c.node.name === 'load').map(c => c.node.filePath)).toEqual(['two.ts']);
    expect(trace(cg, 'page.mpx#unknown')).toEqual([]);
    expect(trace(cg, 'page.mpx#masked')).toEqual([]);
    expect(trace(cg, 'api.ts#load', 'in')).toEqual([['page.mpx#plain', 'calls', 'api.ts#load', 9]]);
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues).toContainEqual(
      expect.objectContaining({ reason: 'unresolved_store_dispatch', line: 7, candidate: 'load' }));
    write('page.mpx', page('reload'));
    await cg.sync();
    expect(cg.mpx({ symbol: 'page.mpx#fetch' })).toMatchObject({ candidates: [] });
    expect(trace(cg, 'methods.ts#load', 'in')).toContainEqual(['page.mpx#reload', 'calls', 'methods.ts#load', 5]);
    await compare();
  });
});

it('isolates module, root and dependency state and refreshes changed mutation targets', async () => {
  const store = (dep: string, target: string) => `import {createStore} from '@mpxjs/core'
import remote from './remote'
export default createStore({
 state:{count:0},
 modules:{cart:{
   state:{count:1,other:0},
   getters:{subtotal(state,getters,rootState){return state.count+rootState.count+rootState.remote.count}},
   actions:{run({commit}){commit('add');commit('remote.add')}},
   mutations:{add(state){state.${target}++}}
 }},deps:{${dep}}
})`;
  await indexed({
    'page.mpx': `<template>{{subtotal}} {{count}}</template><script>import store from './store'
Page({computed:{...store.mapGetters(['subtotal']),...store.mapState('cart',['count'])},
 methods:{tap(){store.dispatch('run')}}})</script>`,
    'remote.js': `import {createStore} from '@mpxjs/core'
export default createStore({state:{count:2},mutations:{add(state){state.count++}}})`,
    'store.js': store('remote', 'count'),
  }, async (cg, write, compare) => {
    expect(trace(cg, 'page.mpx#@field:subtotal').map(e => e[2]).sort()).toEqual([
      'remote.js#@state:count', 'store.js#@state:cart.count', 'store.js#@state:count', 'store.js#subtotal',
    ]);
    expect(trace(cg, 'store.js#@state:cart.count', 'in')).toEqual(expect.arrayContaining([
      ['store.js#add', 'writes', 'store.js#@state:cart.count', 9],
      ['page.mpx#@field:count', 'reads', 'store.js#@state:cart.count', 2],
      ['page.mpx#$component', 'reads', 'page.mpx#@field:count', 1],
    ]));
    expect(trace(cg, 'page.mpx#tap')).toContainEqual(['store.js#run', 'calls', 'remote.js#add', 8]);
    expect(trace(cg, 'remote.js#@state:count', 'in')).toContainEqual(['store.js#run', 'calls', 'remote.js#add', 8]);
    write('store.js', store('', 'count'));
    await cg.sync();
    expect(trace(cg, 'remote.js#@state:count', 'in')).toEqual([['remote.js#add', 'writes', 'remote.js#@state:count', 2]]);
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: 'unresolved_store_state', line: 7 }),
      expect.objectContaining({ reason: 'unresolved_store_commit', line: 8 }),
    ]));
    await compare();
    write('store.js', store('', 'other'));
    await cg.sync();
    expect(trace(cg, 'page.mpx#tap').map(e => e[2]).sort()).toEqual([
      'store.js#@state:cart.other', 'store.js#add', 'store.js#run',
    ]);
    expect(trace(cg, 'remote.js#@state:count', 'in').some(e => e[0] === 'store.js#subtotal')).toBe(false);
    await compare();
  });
});

it('follows only returned Pinia members, subscriptions and plugins registered before instantiation', async () => {
  const page = (factory: string, subscription: string) => `<template><button bindtap="go">{{display}}</button></template><script setup>
import {createPinia} from '@mpxjs/pinia'
import {useA,useB} from './stores'
const a=createPinia(), b=createPinia()
function log(){}
a.use(()=>({audit(){log()}}))
const first=${factory}(a), second=useB(b)
b.use(()=>({audit(){log()}}))
${subscription}
const {login:enter,name:display}=first
function go(){enter();first.hidden();first.audit();second.audit()}
defineExpose({go,display})</script>`;
  await indexed({
    'page.mpx': page('useA', 'first.$subscribe(()=>log());second.$onAction(log)'),
    'api.ts': 'export function token(){}',
    'stores.ts': `import {defineStore} from '@mpxjs/pinia';import {token} from './api'
import {ref} from '@mpxjs/core'
export const useA=defineStore('a',()=>{const name=ref('');function hidden(){}
 function save(){name.value=token()};return {login:save,name}})
export const useB=defineStore('b',{state:()=>({other:''}),actions:{login(){this.other='two'}}})`,
  }, async (cg, write, compare) => {
    const graph = trace(cg, 'page.mpx#go');
    expect(graph.filter(e => e[0] === 'page.mpx#go')).toHaveLength(2);
    expect(graph).toContainEqual(['stores.ts#login', 'writes', 'stores.ts#@state:name', 4]);
    expect(graph).toContainEqual(['page.mpx#@plugin:a:audit', 'calls', 'page.mpx#log', 6]);
    const login = [
      ['page.mpx#@tap:0', 'binds', 'page.mpx#go', 1],
      ['page.mpx#go', 'calls', 'stores.ts#login', 11],
      ['stores.ts#login', 'calls', 'api.ts#token', 4],
    ];
    expect(trace(cg, 'page.mpx#@tap:0')).toEqual(expect.arrayContaining(login));
    expect(trace(cg, 'api.ts#token', 'in')).toEqual(expect.arrayContaining(login));
    expect(trace(cg, 'page.mpx#$component')).toContainEqual(['page.mpx#@field:display', 'reads', 'stores.ts#@state:name', 10]);
    expect(cg.mpx({ symbol: 'page.mpx#@store:first' }).candidates).toMatchObject([{ factory: 'useA' }]);
    expect(cg.mpx({ symbol: 'stores.ts#hidden' }).candidates).toEqual([]);
    expect(trace(cg, 'page.mpx#log', 'in').filter(e => e[1] === 'subscribes')).toHaveLength(2);
    write('page.mpx', page('useB', ''));
    await cg.sync();
    const updated = trace(cg, 'page.mpx#go');
    expect(updated.some(e => e[2] === 'stores.ts#@state:other')).toBe(true);
    expect(updated.some(e => e[2] === 'stores.ts#@state:name')).toBe(false);
    expect(trace(cg, 'api.ts#token', 'in')).toEqual([['stores.ts#login', 'calls', 'api.ts#token', 4]]);
    expect(trace(cg, 'page.mpx#$component')).toEqual([]);
    expect(trace(cg, 'page.mpx#log', 'in').some(e => e[1] === 'subscribes')).toBe(false);
    await compare();
  });
});

it('rejects oversized module trees before publishing partial Store bindings', async () => {
  const store = (count: number) => `import {createStore} from '@mpxjs/core'
const shared = {state:{value:0}}
export default createStore({actions:{load(){}},modules:{
  ${Array.from({ length: count }, (_, i) => 'child' + i + ':shared').join(',')}
}})`;
  await indexed({
    'page.mpx': "<script>import s from './store';Page({methods:{run(){s.dispatch('load')}}})</script>",
    'store.ts': store(127),
  }, async (cg, write, compare) => {
    expect(trace(cg, 'page.mpx#run')).toContainEqual(['page.mpx#run', 'calls', 'store.ts#load', 1]);
    write('store.ts', store(128));
    await cg.sync();
    expect(trace(cg, 'page.mpx#run')).toEqual([]);
    expect(cg.mpx({ symbol: 'store.ts#load' })).toMatchObject({ candidates: [] });
    expect(cg.mpx({ diagnostics: true })).toMatchObject({
      diagnostics: [{ issues: [expect.objectContaining({ reason: 'store_module_limit' })] }],
    });
    await compare();
  });
});

it('traces mapped mutations and element writes back to both templates without assigning a replaced item', async () => {
  const store = (key: string) => `import {createStore} from '@mpxjs/core'
export default createStore({
 state:{rows:[],other:[],unused:[]},
 getters:{size(state){return state.rows.length}},
 actions:{load(ctx){ctx.dispatch('apply')},apply({commit}){commit('replace')}},
 mutations:{replace(state){
  state.${key}.forEach(row=>{row.done=true;{const row=other;row.done=true}})
  state.unused.forEach(row=>{row=other;row.done=true})
 }}
})`;
  await indexed({
    'one.ts': store('rows'),
    'page.mpx': `<template><view bindtap="fetch" bindchange="reset">{{items}} {{count}}</view></template>
<script>import a from './one'
Page({computed:{...a.mapState({items:'rows'}),...a.mapGetters({count:'size'})},
 methods:{...a.mapActions({fetch:'load'}),...a.mapMutations({reset:'replace'})}})</script>`,
    'setup.mpx': `<template>{{visible}} {{count}} {{local}}</template>
<script setup>import store from './one'
const {items:local}=store.mapStateToRefs({items:'rows'})
const {size}=store.mapGettersToRefs(['size'])
defineExpose({visible:local,count:size})</script>`,
  }, async (cg, write, compare) => {
    const writes = () => cg.mpx({ symbol: 'one.ts#replace', kinds: ['writes'] }).edges;
    expect(writes()).toMatchObject([{ dst: 'one.ts#@state:rows', line: 7 }]);
    const consumers = () => trace(cg, 'one.ts#@state:rows', 'in');
    expect(consumers()).toEqual(expect.arrayContaining([
      ['page.mpx#@tap:0', 'binds', 'page.mpx#fetch', 1],
      ['page.mpx#@change:1', 'binds', 'page.mpx#reset', 1],
      ['one.ts#load', 'calls', 'one.ts#apply', 5],
      ['one.ts#apply', 'calls', 'one.ts#replace', 5],
      ['page.mpx#$component', 'reads', 'page.mpx#@field:items', 1],
      ['setup.mpx#$component', 'reads', 'setup.mpx#@field:visible', 1],
      ['page.mpx#@field:count', 'reads', 'one.ts#size', 3],
      ['setup.mpx#@field:count', 'reads', 'one.ts#size', 4],
      ['one.ts#size', 'reads', 'one.ts#@state:rows', 4],
    ]));
    write('one.ts', store('other'));
    await cg.sync();
    expect(writes()).toMatchObject([{ dst: 'one.ts#@state:other', line: 7 }]);
    expect(consumers().every(e => e[1] === 'reads')).toBe(true);
    expect(trace(cg, 'page.mpx#@tap:0')).toContainEqual(['one.ts#replace', 'writes', 'one.ts#@state:other', 7]);
    await compare();
  });
});

it('separates block-local Pinia instances with same-line actions and returned computed state', async () => {
  const page = (factory: string) => `<script>import {useA,useB} from './stores'
Page({run(){const one=${factory}();one.save()},other(){const one=useB();one.save()},invalid(){useB.save()}})</script>`;
  await indexed({
    'page.mpx': page('useA'),
    'stores.ts': `import {defineStore} from '@mpxjs/pinia'
import {ref,computed} from '@mpxjs/core'
export const useA=defineStore('a',{state:()=>({a:1}),actions:{save(){this.a++}}}),useB=defineStore('b',()=>{const b=ref(''),hidden=ref(false);function save(){b.value='b'};const status=computed(()=>b.value && hidden.value);return {b,save,loggedIn:status}})`,
    'account.mpx': `<template>{{ok}}</template>
<script setup>import {storeToRefs} from '@mpxjs/pinia'
import {useB} from './stores'
const account=useB()
const {loggedIn:ok}=storeToRefs(account)
defineExpose({ok})</script>`,
  }, async (cg, write, compare) => {
    const submit = (name: string) => cg.mpx({ symbol: 'page.mpx#' + name, kinds: ['calls'] }).edges?.[0];
    const run = submit('run'), other = submit('other');
    expect(run?.storeInstance).toBeTruthy();
    expect(other?.storeInstance).not.toBe(run?.storeInstance);
    expect(other?.dst).not.toBe(run?.dst);
    expect(submit('invalid')).toBeUndefined();
    expect(trace(cg, 'page.mpx#run').at(-1)?.[2]).toBe('stores.ts#@state:a');
    expect(trace(cg, 'page.mpx#other').at(-1)?.[2]).toBe('stores.ts#@state:b');
    expect(trace(cg, 'account.mpx#$component')).toEqual([
      ['account.mpx#$component', 'reads', 'account.mpx#@field:ok', 1],
      ['account.mpx#@field:ok', 'reads', 'stores.ts#@state:loggedIn', 5],
      ['stores.ts#@state:loggedIn', 'reads', 'stores.ts#@state:b', 3],
    ]);
    write('page.mpx', page('useB'));
    await cg.sync();
    expect(submit('run')?.dst).toBe(other?.dst);
    expect(trace(cg, 'stores.ts#@state:a', 'in')).toEqual([['stores.ts#save', 'writes', 'stores.ts#@state:a', 3]]);
    await compare();
  });
});
