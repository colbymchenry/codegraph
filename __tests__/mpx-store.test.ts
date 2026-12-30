import { expect, it } from 'vitest';
import { analyze } from './helpers/mpx-analysis';
import { indexed } from './helpers/mpx-indexed';

it('keeps external actions, string dispatch and mapped aliases in their owning store', async () => {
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
  const files = {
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
  };
  const { edges, diagnostics } = analyze(files);
  const graph = edges.map(e => [e.src, e.kind, e.dst, e.line]);
  expect(graph).toEqual(expect.arrayContaining([
    ['page.mpx#@tap:0', 'binds', 'page.mpx#fetch', 1],
    ['page.mpx#fetch', 'calls', 'methods.ts#load', 5],
    ['methods.ts#load', 'calls', 'one.ts#apply', 3],
    ['one.ts#apply', 'writes', 'one.ts#@state:rows', 3],
    ['methods.ts#load', 'calls', 'api.ts#request', 3],
    ['refs.mpx#$component', 'reads', 'refs.mpx#@field:visible', 1],
    ['refs.mpx#@field:visible', 'reads', 'one.ts#@state:rows', 3],
  ]));
  expect(edges.filter(e => e.src === 'page.mpx#run' && e.kind === 'calls')).toMatchObject([{ dst: 'two.ts#load', line: 6 }]);
  expect(edges.some(e => ['page.mpx#unknown', 'page.mpx#masked'].includes(e.src) && e.kind === 'calls')).toBe(false);
  expect(edges.filter(e => e.dst === 'api.ts#load' && e.kind === 'calls')).toMatchObject([{ src: 'page.mpx#plain', line: 9 }]);
  expect(diagnostics).toContainEqual(expect.objectContaining({ reason: 'unresolved_store_dispatch', line: 7, candidate: 'load' }));
  const updated = analyze({ ...files, 'page.mpx': page('reload') });
  expect(updated.bindings.has('page.mpx#fetch')).toBe(false);
  expect(updated.edges.find(e => e.src === 'page.mpx#reload')).toMatchObject({ kind: 'calls', dst: 'methods.ts#load', line: 5 });
  await indexed(files, async cg => {
    const run = cg.getNodesInFile('page.mpx').find(n => n.name === 'run')!;
    expect(cg.getCallees(run.id).filter(c => c.node.name === 'load').map(c => c.node.filePath)).toEqual(['two.ts']);
  });
});

it('resolves this.login() to the mapped action without calling the login page itself', async () => {
  await indexed({
    'login.mpx': `<script>import store from './store'
Page({methods:{
  ...store.mapActions(['login']),
  submitForm(){ this.login() }
}})</script>`,
    'store.js': `import {createStore} from '@mpxjs/core'
export default createStore({actions:{login(){}}})`,
  }, async cg => {
    const submit = cg.getNodesInFile('login.mpx').find(n => n.name === 'submitForm')!;
    const calls = cg.getCallees(submit.id).filter(c => c.edge.kind === 'calls');
    expect(calls.map(c => [c.node.name, c.node.kind])).toEqual([['login', 'method']]);
    expect(cg.getCallees(calls[0]!.node.id).map(c => c.node.filePath)).toContain('store.js');
  });
});

it('isolates module, root and dependency state and refreshes changed mutation targets', () => {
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
  const files = {
    'page.mpx': `<template>{{subtotal}} {{count}}</template><script>import store from './store'
Page({computed:{...store.mapGetters(['subtotal']),...store.mapState('cart',['count'])},
 methods:{tap(){store.dispatch('run')}}})</script>`,
    'remote.js': `import {createStore} from '@mpxjs/core'
export default createStore({state:{count:2},mutations:{add(state){state.count++}}})`,
    'store.js': store('remote', 'count'),
  };
  const { edges } = analyze(files);
  expect(edges.filter(e => e.src === 'store.js#subtotal' && e.kind === 'reads').map(e => e.dst).sort()).toEqual([
    'remote.js#@state:count', 'store.js#@state:cart.count', 'store.js#@state:count',
  ]);
  expect(edges.map(e => [e.src, e.kind, e.dst, e.line])).toEqual(expect.arrayContaining([
    ['page.mpx#@field:subtotal', 'reads', 'store.js#subtotal', 2],
    ['store.js#add', 'writes', 'store.js#@state:cart.count', 9],
    ['page.mpx#@field:count', 'reads', 'store.js#@state:cart.count', 2],
    ['page.mpx#$component', 'reads', 'page.mpx#@field:count', 1],
    ['store.js#run', 'calls', 'remote.js#add', 8],
  ]));
  const missing = analyze({ ...files, 'store.js': store('', 'count') });
  expect(missing.edges.filter(e => e.dst === 'remote.js#@state:count')).toMatchObject([
    { src: 'remote.js#add', kind: 'writes', line: 2 },
  ]);
  expect(missing.diagnostics).toEqual(expect.arrayContaining([
    expect.objectContaining({ reason: 'unresolved_store_state', line: 7 }),
    expect.objectContaining({ reason: 'unresolved_store_commit', line: 8 }),
  ]));
  const updated = analyze({ ...files, 'store.js': store('', 'other') });
  expect(updated.edges.filter(e => e.src === 'store.js#add' && e.kind === 'writes')).toMatchObject([{ dst: 'store.js#@state:cart.other' }]);
});

it('follows only returned Pinia members, subscriptions and plugins registered before instantiation', () => {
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
  const files = {
    'page.mpx': page('useA', 'first.$subscribe(()=>log());second.$onAction(log)'),
    'api.ts': 'export function token(){}',
    'stores.ts': `import {defineStore} from '@mpxjs/pinia';import {token} from './api'
import {ref} from '@mpxjs/core'
export const useA=defineStore('a',()=>{const name=ref('');function hidden(){}
 function save(){name.value=token()};return {login:save,name}})
export const useB=defineStore('b',{state:()=>({other:''}),actions:{login(){this.other='two'}}})`,
  };
  const { edges, bindings } = analyze(files);
  expect(edges.filter(e => e.src === 'page.mpx#go' && e.kind === 'calls')).toHaveLength(2);
  expect(edges.map(e => [e.src, e.kind, e.dst, e.line])).toEqual(expect.arrayContaining([
    ['page.mpx#@tap:0', 'binds', 'page.mpx#go', 1],
    ['page.mpx#go', 'calls', 'stores.ts#login', 11],
    ['stores.ts#login', 'calls', 'api.ts#token', 4],
    ['stores.ts#login', 'writes', 'stores.ts#@state:name', 4],
    ['page.mpx#@plugin:a:audit', 'calls', 'page.mpx#log', 6],
    ['page.mpx#@field:display', 'reads', 'stores.ts#@state:name', 10],
  ]));
  expect(bindings.get('page.mpx#@store:first')).toMatchObject({ factory: 'useA' });
  expect(bindings.has('stores.ts#hidden')).toBe(false);
  expect(edges.filter(e => e.kind === 'subscribes')).toHaveLength(2);

  const updated = analyze({ ...files, 'page.mpx': page('useB', '') });
  const login = updated.edges.find(e => e.src === 'page.mpx#go' && e.dst.startsWith('stores.ts#login'));
  expect(updated.edges.filter(e => e.src === login?.dst && e.kind === 'writes')).toMatchObject([{ dst: 'stores.ts#@state:other' }]);
  expect(updated.edges.some(e => e.src === 'page.mpx#$component' && e.kind === 'reads')).toBe(false);
  expect(updated.edges.some(e => e.kind === 'subscribes')).toBe(false);
});

it('rejects oversized module trees before publishing partial Store bindings', () => {
  const store = (count: number) => `import {createStore} from '@mpxjs/core'
const shared = {state:{value:0}}
export default createStore({actions:{load(){}},modules:{
  ${Array.from({ length: count }, (_, i) => 'child' + i + ':shared').join(',')}
}})`;
  const files = {
    'page.mpx': "<script>import s from './store';Page({methods:{run(){s.dispatch('load')}}})</script>",
    'store.ts': store(127),
  };
  expect(analyze(files).edges.find(e => e.src === 'page.mpx#run')).toMatchObject({ kind: 'calls', dst: 'store.ts#load', line: 1 });
  const updated = analyze({ ...files, 'store.ts': store(128) });
  expect(updated.edges.some(e => e.src === 'page.mpx#run' && e.kind === 'calls')).toBe(false);
  expect(updated.bindings.has('store.ts#load')).toBe(false);
  expect(updated.diagnostics).toContainEqual(expect.objectContaining({ reason: 'store_module_limit' }));
});

it('traces mapped mutations and element writes back to both templates without assigning a replaced item', () => {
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
  const files = {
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
  };
  const { edges } = analyze(files);
  expect(edges.filter(e => e.src === 'one.ts#replace' && e.kind === 'writes')).toMatchObject([{ dst: 'one.ts#@state:rows', line: 7 }]);
  expect(edges.map(e => [e.src, e.kind, e.dst, e.line])).toEqual(expect.arrayContaining([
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
  const updated = analyze({ ...files, 'one.ts': store('other') });
  expect(updated.edges.filter(e => e.src === 'one.ts#replace' && e.kind === 'writes')).toMatchObject([{ dst: 'one.ts#@state:other', line: 7 }]);
  expect(updated.edges.some(e => e.kind === 'writes' && e.dst === 'one.ts#@state:rows')).toBe(false);
});

it('separates block-local Pinia instances with same-line actions and returned computed state', () => {
  const page = (factory: string) => `<script>import {useA,useB} from './stores'
Page({run(){const one=${factory}();one.save()},other(){const one=useB();one.save()},invalid(){useB.save()}})</script>`;
  const files = {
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
  };
  const { edges } = analyze(files);
  const run = edges.find(e => e.src === 'page.mpx#run' && e.kind === 'calls');
  const other = edges.find(e => e.src === 'page.mpx#other' && e.kind === 'calls');
  expect(run?.storeInstance).toBeTruthy();
  expect(other?.storeInstance).not.toBe(run?.storeInstance);
  expect(other?.dst).not.toBe(run?.dst);
  expect(edges.some(e => e.src === 'page.mpx#invalid' && e.kind === 'calls')).toBe(false);
  expect(edges.find(e => e.src === run?.dst && e.kind === 'writes')?.dst).toBe('stores.ts#@state:a');
  expect(edges.find(e => e.src === other?.dst && e.kind === 'writes')?.dst).toBe('stores.ts#@state:b');
  expect(edges.map(e => [e.src, e.kind, e.dst, e.line])).toEqual(expect.arrayContaining([
    ['account.mpx#$component', 'reads', 'account.mpx#@field:ok', 1],
    ['account.mpx#@field:ok', 'reads', 'stores.ts#@state:loggedIn', 5],
    ['stores.ts#@state:loggedIn', 'reads', 'stores.ts#@state:b', 3],
  ]));
  const updated = analyze({ ...files, 'page.mpx': page('useB') });
  expect(updated.edges.find(e => e.src === 'page.mpx#run' && e.kind === 'calls')?.dst).toBe(other?.dst);
  expect(updated.edges.some(e => e.dst === run?.dst && e.kind === 'calls')).toBe(false);
});
