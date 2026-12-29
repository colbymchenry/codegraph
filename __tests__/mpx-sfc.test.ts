import { expect, it } from 'vitest';
import type { CodeGraph } from '../src';
import { indexed } from './helpers/mpx-indexed';

// Check the edge identity, including its physical site, from independent endpoints.
function direct(cg: CodeGraph, src: string, kind: string, dst: string, path: string, line: number, column: number) {
  const query = { scope: 0, depth: 1, kinds: [kind] };
  const out = cg.mpx({ ...query, symbol: src });
  const incoming = cg.mpx({ ...query, symbol: dst, direction: 'in' });
  const expected = expect.objectContaining({ src, kind, dst, path, line, column });
  expect(out.edges).toContainEqual(expected);
  expect(incoming.edges).toContainEqual(expected);
  return out;
}

it('switches the selected blocks and preserves UTF-8 byte columns in both directions', async () => {
  const profile = (mode: string) => JSON.stringify([{ entry: 'p.mpx', mode, env: 'test' }]);
  await indexed({
    'p.mpx': `<template mode="wx"><button bindtap="inline"/></template>
<template mode="ali"><button bindtap="external"/></template>
<script mode="wx">/*中🙂 */Page({inline(){}})</script>
<script mode="ali" src="./ali.ts"/>`,
    'ali.ts': ` /*中🙂*/Page({external(){}})`,
    '.codegraph-mpx.json': profile('wx'),
  }, async (cg, write, compare) => {
    function selected(active: string, absent: string, line: number, column: number, path: string, row: number, byte: number) {
      const key = 'p.mpx#' + active;
      const out = direct(cg, 'p.mpx#@tap:0', 'binds', key, 'p.mpx', line, column);
      expect(out.edges).toHaveLength(1);
      const target = expect.objectContaining({ key, path, line: row, column: byte, scope: 0 });
      expect(out.nodes).toContainEqual(target);
      expect(cg.mpx({ symbol: key, direction: 'in' }).candidates).toEqual([target]);
      expect(cg.mpx({ symbol: absent }).candidates).toEqual([]);
    }
    selected('inline', 'external', 1, 37, 'p.mpx', 3, 36);
    write('.codegraph-mpx.json', profile('ali'));
    await cg.sync();
    selected('external', 'inline', 2, 38, 'ali.ts', 1, 18);
    await compare();
  });
});

it('keeps shared script sites separate when external templates and scripts move', async () => {
  const files = {
    'a.mpx': `<template src="./a.wxml"/><script src="./logic.ts"/>`,
    'b.mpx': `<template src="./b.wxml"/><script src="./logic.ts"/>`,
    'a.wxml': `<button bindtap="buy"/>`,
    'b.wxml': `<button bindtap="sell"/>`,
    'logic.ts': `import {createPage} from '@mpxjs/core'
createPage({methods:{buy(){},sell(){}}})`,
  };
  await indexed(files, async (cg, write, compare) => {
    function check(page: string, method: string, template: string, script: string, column: number) {
      const src = page + '.mpx#@tap:0';
      const dst = page + '.mpx#' + method;
      const result = direct(cg, src, 'binds', dst, template, 1, 17);
      expect(result.edges).toHaveLength(1);
      expect(cg.mpx({ symbol: dst, direction: 'in' }).edges).toEqual(result.edges);
      expect(result.nodes).toContainEqual(expect.objectContaining({ key: dst, path: script, line: 2, column }));
    }
    check('a', 'buy', 'a.wxml', 'logic.ts', 21);
    check('b', 'sell', 'b.wxml', 'logic.ts', 29);
    expect(cg.mpx({ symbol: 'b.mpx#buy', direction: 'in' }).edges).toEqual([]);
    write('a.wxml');
    write('renamed.wxml', files['a.wxml']);
    await cg.sync();
    expect(cg.mpx({ symbol: 'a.mpx#buy', direction: 'in' }).edges).toEqual([]);
    check('b', 'sell', 'b.wxml', 'logic.ts', 29);
    const changed = files['a.mpx'].replace('a.wxml', 'renamed.wxml');
    write('a.mpx', changed);
    await cg.sync();
    check('a', 'buy', 'renamed.wxml', 'logic.ts', 21);
    write('logic.ts');
    write('moved.ts', files['logic.ts']);
    await cg.sync();
    for (const symbol of ['a.mpx#buy', 'b.mpx#sell']) expect(cg.mpx({ symbol }).candidates).toEqual([]);
    write('a.mpx', changed.replace('logic.ts', 'moved.ts'));
    write('b.mpx', files['b.mpx'].replace('logic.ts', 'moved.ts'));
    await cg.sync();
    check('a', 'buy', 'renamed.wxml', 'moved.ts', 21);
    check('b', 'sell', 'b.wxml', 'moved.ts', 29);
    await compare();
  });
});

it('follows JS to the TS implementation through declaration-only additions and removals', async () => {
  const declarations = ['api.d.ts', 'api.d.mts', 'api.d.cts', 'global.d.ts'];
  await indexed({
    'p.mpx': `<template><button bindtap="submit"/></template><script lang="ts">
import {invoke} from './helper'
import type {ghost} from './api'
Page({ submit(){invoke();ghost()} })
</script>`,
    'api.ts': `export function send(){};export function ghost(){}`,
    'helper.js': `import {send} from './api'
export function invoke(){send()}`,
  }, async (cg, write, compare) => {
    function verify() {
      const result = direct(cg, 'p.mpx#submit', 'calls', 'helper.js#invoke', 'p.mpx', 4, 16);
      expect(result.edges).toHaveLength(1);
      direct(cg, 'helper.js#invoke', 'calls', 'api.ts#send', 'helper.js', 2, 25);
      expect(cg.mpx({ symbol: 'send' }).candidates).toMatchObject([{ key: 'api.ts#send', line: 1, column: 16 }]);
      expect(cg.mpx({ symbol: 'api.ts#ghost', direction: 'in' }).edges).toEqual([]);
      expect(cg.mpx({ symbol: 'api.ts#send', direction: 'in' }).edges?.map(e => e.src))
        .toEqual(['helper.js#invoke', 'p.mpx#submit', 'p.mpx#@tap:0']);
    }
    verify();
    for (const file of declarations) write(file, file === 'global.d.ts'
      ? 'declare global { function send(): void }' : 'export declare function send(): void');
    await cg.sync();
    verify();
    await compare();
    for (const file of declarations) write(file);
    await cg.sync();
    verify();
    await compare();
  });
});

it('recognizes type-only imports across comments without dropping adjacent values', async () => {
  await indexed({
    'api.ts': 'export function load(){}; export function save(){}; export function submit(){}',
    'p.mpx': `<script lang="ts">
import /* first */ type {save} from './api'
import {type/* second */submit, load} from './api'
Page({run(){save();submit();load()}})
</script>`,
  }, async cg => {
    expect(cg.mpx({ symbol: 'p.mpx#run' }).edges).toMatchObject([{ dst: 'api.ts#load' }]);
    for (const symbol of ['api.ts#save', 'api.ts#submit']) {
      expect(cg.mpx({ symbol, direction: 'in' }).edges).toEqual([]);
    }
  });
});

it('requires real aliased constructors and first-argument wrapper provenance', async () => {
  await indexed({
    'app.mpx': `<script>import {createApp as app} from '@mpxjs/core'; app({onLaunch(){}})</script>`,
    'p.mpx': `<template><button bindtap="buy"/></template><script>import {make} from './make'; make({onLoad(){},methods:{buy(){}}})</script>`,
    'make.ts': `import {createPage as page} from '@mpxjs/core'
export const make = (options: Options) => page(options)`,
    'card.mpx': `<template><button bindtap="save"/></template><script>import {createComponent as component} from '@mpxjs/core'; component({lifetimes:{attached(){}},methods:{save(){}}})</script>`,
    'fake.mpx': `<template><button bindtap="save"/></template><script>function createPage(){}; createPage({methods:{save(){}}})</script>`,
    'dynamic.mpx': `<template><button bindtap="save"/></template><script>import {createPage} from '@mpxjs/core';const make=pick(createPage);make({methods:{save(){}}})</script>`,
  }, async (cg, write, compare) => {
    function lifecycle(file: string, owner: string, hook: string, column: number) {
      const dst = file + '#' + hook;
      const out = direct(cg, file + '#$component', 'registers', dst, file, 1, column);
      expect(out.nodes).toContainEqual(expect.objectContaining({ key: dst, lifecycle: expect.objectContaining({ owner }) }));
    }
    lifecycle('app.mpx', 'app', 'onLaunch', 59);
    lifecycle('p.mpx', 'page', 'onLoad', 87);
    lifecycle('card.mpx', 'component', 'attached', 133);
    direct(cg, 'p.mpx#@tap:0', 'binds', 'p.mpx#buy', 'p.mpx', 1, 27);
    direct(cg, 'card.mpx#@tap:0', 'binds', 'card.mpx#save', 'card.mpx', 1, 27);
    for (const symbol of ['fake.mpx#@tap:0', 'dynamic.mpx#@tap:0']) expect(cg.mpx({ symbol }).edges).toEqual([]);
    write('make.ts', 'function createPage(){}; export const make = (options: Options) => createPage(options)');
    await cg.sync();
    expect(cg.mpx({ symbol: 'p.mpx#@tap:0' }).edges).toEqual([]);
    expect(cg.mpx({ symbol: 'p.mpx#buy' }).candidates).toEqual([]);
    expect(cg.mpx({ symbol: 'p.mpx#onLoad' }).candidates).toEqual([]);
    lifecycle('card.mpx', 'component', 'attached', 133);
    await compare();
  });
});

it('keeps lexical calls, instance methods, observers and property reads distinct', async () => {
  const files = {
    'card.mpx': `<template><button bindtap="save">{{label}}{{busy}}</button></template>
<script>import {createComponent} from '@mpxjs/core'
function save(){}
createComponent({data:{busy:false},properties:{title:String},
computed:{label(){return this.title}},observers:{title(){this.save()}},
methods:{save(){save()}}})</script>`,
  };
  await indexed(files, async (cg, write, compare) => {
    const instance = 'card.mpx#@instance:save';
    direct(cg, 'card.mpx#@tap:0', 'binds', instance, 'card.mpx', 1, 27);
    direct(cg, instance, 'calls', 'card.mpx#save', 'card.mpx', 6, 16);
    direct(cg, 'card.mpx#@observers:title', 'calls', instance, 'card.mpx', 5, 57);
    direct(cg, 'card.mpx#label', 'reads', 'card.mpx#title', 'card.mpx', 5, 25);
    const fields = cg.mpx({ symbol: 'card.mpx#$component', kinds: ['reads'] });
    expect(fields.nodes).toEqual(expect.arrayContaining(['data', 'computed', 'properties'].map(kind => expect.objectContaining({ kind }))));
    expect(cg.mpx({ symbol: 'card.mpx#save', direction: 'in', depth: 1 }).edges).toMatchObject([{ src: instance }]);
    write('card.mpx', files['card.mpx'].replaceAll('title', 'caption'));
    await cg.sync();
    expect(cg.mpx({ symbol: 'card.mpx#title' }).candidates).toEqual([]);
    expect(cg.mpx({ symbol: 'card.mpx#@observers:title' }).candidates).toEqual([]);
    direct(cg, 'card.mpx#label', 'reads', 'card.mpx#caption', 'card.mpx', 5, 25);
    direct(cg, 'card.mpx#@observers:caption', 'calls', instance, 'card.mpx', 5, 61);
    await compare();
  });
});

it('reads local props inside withDefaults and defineOptions without exposing setup locals', async () => {
  await indexed({
    'p.mpx': `<template><view>{{title}} {{label}} {{privateLocal}}</view></template>
<script setup lang="ts">import {computed} from '@mpxjs/core'
interface Props{title:string}
const p=withDefaults(defineProps<Props>(),{title:'Hello'})
const privateLocal=1
const label=computed(()=>p.title)
defineExpose({label})</script>`,
    'options.mpx': `<template><view>{{title}}</view></template>
<script setup lang="ts">defineOptions({properties:{title:String}})</script>`,
  }, async cg => {
    const fields = cg.mpx({ symbol: 'p.mpx#$component', kinds: ['reads'] });
    expect(fields.nodes).toContainEqual(expect.objectContaining({ key: 'p.mpx#title', line: 3, column: 16 }));
    expect(fields.edges).toHaveLength(3);
    expect(cg.mpx({ symbol: 'p.mpx#title', direction: 'in', kinds: ['reads'], depth: 1 })
      .edges?.map(e => e.src).sort()).toEqual(['p.mpx#$component', 'p.mpx#label']);
    direct(cg, 'options.mpx#$component', 'reads', 'options.mpx#title', 'options.mpx', 1, 18);
  });
});

it('exposes only public setup aliases and restores a renamed composable return at its consumer', async () => {
  const files = {
    's.mpx': `<template><view bindtap="run" bindlongpress="local">{{title}} {{heading}} {{label}}</view></template>
<script setup lang="ts">
import { useActions } from './actions'
const { title: label } = defineProps<{title:string}>()
const { save: local } = useActions()
defineExpose({run:local,heading:label})
</script>`,
    'actions.ts': `export function useActions(){function send(){}; return {save:send}}`,
    'parent.mpx': `<template><card binddone="ok"/></template><json>{usingComponents:{card:"./card"}}</json><script>Page({ok(){}})</script>`,
    'card.mpx': `<template><view bindtap="submit"/></template><script setup>
const ctx = useContext()
function send(){ctx.triggerEvent('done')}
defineExpose({submit:send})
</script>`,
    'opt.mpx': `<template><view bindtap="submit" bindlongpress="local">{{title}} {{heading}} {{label}}</view></template>
<script>Component({properties:{title:String},setup({title:label}){const local=()=>{};return {heading:label,submit:local}}})</script>`,
    'opaque.mpx': `<template>{{price}}</template><script setup lang="ts">import type {Props} from './types'; defineProps<Props>()</script>`,
    'types.ts': `export type Props={price:number}`,
  };
  await indexed(files, async (cg, write, compare) => {
    function check() {
      const target = 'actions.ts#useActions.send';
      direct(cg, 's.mpx#@tap:0', 'binds', 's.mpx#run', 's.mpx', 1, 25);
      direct(cg, 's.mpx#run', 'calls', target, 's.mpx', 6, 14);
      expect(cg.mpx({ symbol: target, direction: 'in' }).edges?.map(e => e.src)).toEqual(['s.mpx#run', 's.mpx#@tap:0']);
      expect(cg.mpx({ symbol: 's.mpx#@longpress:1' }).edges).toEqual([]);
    }
    check();
    for (const [file, columns] of [['s.mpx', [54, 64]], ['opt.mpx', [57, 67]]] as const) {
      const symbol = file + '#title';
      const reads = cg.mpx({ symbol, kinds: ['reads'], direction: 'in' });
      expect(reads.edges?.map(e => e.column)).toEqual(columns);
      expect(reads.edges?.every(e => e.src === file + '#$component')).toBe(true);
    }
    direct(cg, 'opt.mpx#@tap:0', 'binds', 'opt.mpx#local', 'opt.mpx', 1, 25);
    expect(cg.mpx({ symbol: 'opt.mpx#@longpress:1' }).edges).toEqual([]);
    expect(cg.mpx({ symbol: 'opaque.mpx#price' }).candidates).toEqual([]);
    const context = cg.mpx({ symbol: 'card.mpx#@tap:0' }).edges!;
    expect(context.map(e => e.kind)).toEqual(['binds', 'emits', 'listens', 'binds']);
    expect(cg.mpx({ symbol: 'parent.mpx#ok', direction: 'in' }).edges).toEqual([...context].reverse());
    write('actions.ts', files['actions.ts'].replace('save:send', 'post:send'));
    await cg.sync();
    expect(cg.mpx({ symbol: 's.mpx#@tap:0' }).edges).toEqual([]);
    expect(cg.mpx({ symbol: 'actions.ts#useActions.send', direction: 'in' }).edges).toEqual([]);
    write('s.mpx', files['s.mpx'].replace('save: local', 'post: local'));
    await cg.sync();
    check();
    await compare();
  });
});
