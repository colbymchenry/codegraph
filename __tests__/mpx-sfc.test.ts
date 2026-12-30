import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { analyze } from './helpers/mpx-analysis';
import { indexed } from './helpers/mpx-indexed';

it('keeps calls at identical coordinates in separate template files', async () => {
  const { ToolHandler } = await import('../src/mcp/tools');
  await indexed({
    'page.mpx': '<template><include src="./a.wxml"/><include src="./b.wxml"/></template><script>Page({save(){}})</script>',
    'a.wxml': '<button bindtap="save"/>',
    'b.wxml': '<button bindtap="save"/>',
  }, async (cg, write, compare) => {
    const save = cg.getNodesByName('save')[0]!;
    const sites = () => cg.getCallSites(save.id, 'callers')[0]!.edges.map(e => e.metadata?.sourceFile).sort();
    expect(sites()).toEqual(['a.wxml', 'b.wxml']);
    const output = execFileSync(process.execPath, [
      resolve(__dirname, '../dist/bin/codegraph.js'), 'callers', 'save', '--json', '-p', cg.getProjectRoot(),
    ], { encoding: 'utf8', env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0' } });
    expect(JSON.parse(output).callers[0].callSites).toEqual([
      { filePath: 'a.wxml', lines: [1] }, { filePath: 'b.wxml', lines: [1] },
    ]);
    const handler = new ToolHandler(cg);
    const callers = await handler.execute('codegraph_callers', { symbol: 'save' });
    const explore = await handler.execute('codegraph_explore', { query: 'save' });
    for (const file of ['a.wxml', 'b.wxml']) {
      expect(callers.content[0]!.text).toContain(file + ':1');
      expect(explore.content[0]!.text).toContain('`' + file + ':1`');
    }
    write('a.wxml', '<button/>');
    await cg.sync();
    expect(sites()).toEqual(['b.wxml']);
    await compare();
  });
});

it('does not count inline template text and the method definition as uses of the handler', async () => {
  const { ToolHandler } = await import('../src/mcp/tools');
  await indexed({
    'page.mpx': '<template><button bindtap="save"/>\n<view>save</view></template>\n<script>Page({save(){}})</script>',
  }, async cg => {
    const result = await new ToolHandler(cg).execute('codegraph_explore', { query: 'save' });
    expect(result.content[0]!.text).toContain('`page.mpx:1`');
    expect(result.content[0]!.text).not.toContain('**Used by**');
  });
});

it('switches the selected blocks and preserves source offsets after non-ASCII text', () => {
  const files = {
    'p.mpx': `<template mode="wx"><button bindtap="inline"/></template>
<template mode="ali"><button bindtap="external"/></template>
<script mode="wx">/*中🙂 */Page({inline(){}})</script>
<script mode="ali" src="./ali.ts"/>`,
    'ali.ts': ` /*中🙂*/Page({external(){}})`,
  };
  function selected(mode: string, active: string, absent: string, line: number, column: number, path: string, row: number, offset: number) {
    const { edges, bindings } = analyze(files, { mode, entry: 'p.mpx', env: 'test' });
    const key = 'p.mpx#' + active;
    expect(edges.filter(e => e.kind === 'binds')).toMatchObject([{ src: 'p.mpx#@tap:0', dst: key, path: 'p.mpx', line, column }]);
    expect(bindings.get(key)).toMatchObject({ path, line: row, column: offset });
    expect(bindings.has('p.mpx#' + absent)).toBe(false);
  }
  selected('wx', 'inline', 'external', 1, 37, 'p.mpx', 3, 32);
  selected('ali', 'external', 'inline', 2, 38, 'ali.ts', 1, 14);
});

it('keeps shared script sites separate when external templates and scripts move', () => {
  const files = {
    'a.mpx': `<template src="./a.wxml"/><script src="./logic.ts"/>`,
    'b.mpx': `<template src="./b.wxml"/><script src="./logic.ts"/>`,
    'a.wxml': `<button bindtap="buy"/>`,
    'b.wxml': `<button bindtap="sell"/>`,
    'logic.ts': `import {createPage} from '@mpxjs/core'
createPage({methods:{buy(){},sell(){}}})`,
  };
  function check(project: ReturnType<typeof analyze>, page: string, method: string, template: string, script: string, column: number) {
    const src = page + '.mpx#@tap:0';
    const dst = page + '.mpx#' + method;
    expect(project.edges.filter(e => e.src === src && e.kind === 'binds')).toMatchObject([{ dst, path: template, line: 1, column: 17 }]);
    expect(project.bindings.get(dst)).toMatchObject({ path: script, line: 2, column });
  }
  const first = analyze(files);
  check(first, 'a', 'buy', 'a.wxml', 'logic.ts', 21);
  check(first, 'b', 'sell', 'b.wxml', 'logic.ts', 29);
  expect(first.edges.some(e => e.dst === 'b.mpx#buy')).toBe(false);

  const moved: Record<string, string> = { ...files, 'renamed.wxml': files['a.wxml'], 'moved.ts': files['logic.ts'] };
  delete moved['a.wxml'];
  const missing = analyze(moved);
  expect(missing.edges.some(e => e.dst === 'a.mpx#buy')).toBe(false);
  check(missing, 'b', 'sell', 'b.wxml', 'logic.ts', 29);
  delete moved['logic.ts'];
  const detached = analyze(moved);
  for (const symbol of ['a.mpx#buy', 'b.mpx#sell']) expect(detached.bindings.has(symbol)).toBe(false);
  moved['a.mpx'] = files['a.mpx'].replace('a.wxml', 'renamed.wxml').replace('logic.ts', 'moved.ts');
  moved['b.mpx'] = files['b.mpx'].replace('logic.ts', 'moved.ts');
  const restored = analyze(moved);
  check(restored, 'a', 'buy', 'renamed.wxml', 'moved.ts', 21);
  check(restored, 'b', 'sell', 'b.wxml', 'moved.ts', 29);
});

it('follows JS to the TS implementation in the presence of declaration files', () => {
  const declarations = ['api.d.ts', 'api.d.mts', 'api.d.cts', 'global.d.ts'];
  const files = {
    'p.mpx': `<template><button bindtap="submit"/></template><script lang="ts">
import {invoke} from './helper'
import type {ghost} from './api'
Page({ submit(){invoke();ghost()} })
</script>`,
    'api.ts': `export function send(){};export function ghost(){}`,
    'helper.js': `import {send} from './api'
export function invoke(){send()}`,
  };
  function verify(sources: Record<string, string>) {
    const { edges, bindings } = analyze(sources);
    expect(edges.filter(e => e.src === 'p.mpx#submit' && e.kind === 'calls')).toMatchObject([
      { dst: 'helper.js#invoke', path: 'p.mpx', line: 4, column: 16 },
    ]);
    expect(edges.filter(e => e.dst === 'api.ts#send' && e.kind === 'calls')).toMatchObject([
      { src: 'helper.js#invoke', path: 'helper.js', line: 2, column: 25 },
    ]);
    expect([...bindings.values()].filter(b => b.name === 'send')).toMatchObject([{ key: 'api.ts#send', line: 1, column: 16 }]);
    expect(edges.some(e => e.dst === 'api.ts#ghost')).toBe(false);
  }
  verify(files);
  verify({ ...files, ...Object.fromEntries(declarations.map(file =>
    [file, file === 'global.d.ts' ? 'declare global { function send(): void }' : 'export declare function send(): void'])) });
});

it('recognizes type-only imports across comments without dropping adjacent values', () => {
  const files = {
    'api.ts': 'export function load(){}; export function save(){}; export function submit(){}',
    'p.mpx': `<script lang="ts">
import /* first */ type {save} from './api'
import {type/* second */submit, load} from './api'
Page({run(){save();submit();load()}})
</script>`,
  };
  const { edges } = analyze(files);
  expect(edges.filter(e => e.src === 'p.mpx#run')).toMatchObject([{ dst: 'api.ts#load' }]);
  expect(edges.some(e => ['api.ts#save', 'api.ts#submit'].includes(e.dst))).toBe(false);
});

it('requires real aliased constructors and first-argument wrapper provenance', () => {
  const files = {
    'app.mpx': `<script>import {createApp as app} from '@mpxjs/core'; app({onLaunch(){}})</script>`,
    'p.mpx': `<template><button bindtap="buy"/></template><script>import {make} from './make'; make({onLoad(){},methods:{buy(){}}})</script>`,
    'make.ts': `import {createPage as page} from '@mpxjs/core'
export const make = (options: Options) => page(options)`,
    'card.mpx': `<template><button bindtap="save"/></template><script>import {createComponent as component} from '@mpxjs/core'; component({lifetimes:{attached(){}},methods:{save(){}}})</script>`,
    'fake.mpx': `<template><button bindtap="save"/></template><script>function createPage(){}; createPage({methods:{save(){}}})</script>`,
    'dynamic.mpx': `<template><button bindtap="save"/></template><script>import {createPage} from '@mpxjs/core';const make=pick(createPage);make({methods:{save(){}}})</script>`,
  };
  const first = analyze(files);
  function lifecycle(project: ReturnType<typeof analyze>, file: string, owner: string, hook: string, column: number) {
    const dst = file + '#' + hook;
    expect(project.edges).toContainEqual(expect.objectContaining({ src: file + '#$component', kind: 'registers', dst, path: file, line: 1, column }));
    expect(project.bindings.get(dst)?.lifecycle?.owner).toBe(owner);
  }
  lifecycle(first, 'app.mpx', 'app', 'onLaunch', 59);
  lifecycle(first, 'p.mpx', 'page', 'onLoad', 87);
  lifecycle(first, 'card.mpx', 'component', 'attached', 133);
  expect(first.edges.filter(e => e.kind === 'binds').map(e => [e.src, e.dst, e.line, e.column]).sort()).toEqual([
    ['card.mpx#@tap:0', 'card.mpx#save', 1, 27],
    ['p.mpx#@tap:0', 'p.mpx#buy', 1, 27],
  ]);
  files['make.ts'] = 'function createPage(){}; export const make = (options: Options) => createPage(options)';
  const changed = analyze(files);
  expect(changed.edges.some(e => e.src === 'p.mpx#@tap:0')).toBe(false);
  expect(changed.bindings.has('p.mpx#buy')).toBe(false);
  expect(changed.bindings.has('p.mpx#onLoad')).toBe(false);
  lifecycle(changed, 'card.mpx', 'component', 'attached', 133);
});

it('keeps lexical calls, instance methods, observers and property reads distinct', () => {
  const files = {
    'card.mpx': `<template><button bindtap="save">{{label}}{{busy}}</button></template>
<script>import {createComponent} from '@mpxjs/core'
function save(){}
createComponent({data:{busy:false},properties:{title:String},
computed:{label(){return this.title}},observers:{title(){this.save()}},
methods:{save(){save()}}})</script>`,
  };
  const instance = 'card.mpx#@instance:save';
  const { bindings, edges } = analyze(files);
  expect(edges.map(e => [e.src, e.kind, e.dst, e.line, e.column])).toEqual(expect.arrayContaining([
    ['card.mpx#@tap:0', 'binds', instance, 1, 27],
    [instance, 'calls', 'card.mpx#save', 6, 16],
    ['card.mpx#@observers:title', 'calls', instance, 5, 57],
    ['card.mpx#label', 'reads', 'card.mpx#title', 5, 25],
  ]));
  const fields = edges.filter(e => e.kind === 'reads').map(e => bindings.get(e.dst)?.kind);
  expect(fields).toEqual(expect.arrayContaining(['data', 'computed', 'properties']));
  expect(edges.filter(e => e.dst === 'card.mpx#save')).toMatchObject([{ src: instance }]);
  const changed = analyze({ 'card.mpx': files['card.mpx'].replaceAll('title', 'caption') });
  expect(changed.bindings.has('card.mpx#title')).toBe(false);
  expect(changed.bindings.has('card.mpx#@observers:title')).toBe(false);
  expect(changed.edges.map(e => [e.src, e.kind, e.dst, e.line, e.column])).toEqual(expect.arrayContaining([
    ['card.mpx#label', 'reads', 'card.mpx#caption', 5, 25],
    ['card.mpx#@observers:caption', 'calls', instance, 5, 61],
  ]));
});

it('reads local props inside withDefaults and defineOptions without exposing setup locals', () => {
  const files = {
    'p.mpx': `<template><view>{{title}} {{label}} {{privateLocal}}</view></template>
<script setup lang="ts">import {computed} from '@mpxjs/core'
interface Props{title:string}
const p=withDefaults(defineProps<Props>(),{title:'Hello'})
const privateLocal=1
const label=computed(()=>p.title)
defineExpose({label})</script>`,
    'options.mpx': `<template><view>{{title}}</view></template>
<script setup lang="ts">defineOptions({properties:{title:String}})</script>`,
  };
  const { bindings, edges } = analyze(files);
  expect(bindings.get('p.mpx#title')).toMatchObject({ line: 3, column: 16 });
  expect(edges.filter(e => e.kind === 'reads' && e.path === 'p.mpx')).toHaveLength(3);
  expect(edges.filter(e => e.kind === 'reads' && e.dst === 'p.mpx#title').map(e => e.src).sort()).toEqual([
    'p.mpx#$component', 'p.mpx#label',
  ]);
  expect(edges.find(e => e.src === 'options.mpx#$component' && e.kind === 'reads')).toMatchObject({
    dst: 'options.mpx#title', path: 'options.mpx', line: 1, column: 18,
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
  function check() {
    const { edges } = analyze(files);
    expect(edges.filter(e => e.src === 's.mpx#@tap:0')).toMatchObject([{ kind: 'binds', dst: 's.mpx#run', line: 1, column: 25 }]);
    expect(edges.filter(e => e.dst === 'actions.ts#useActions.send')).toMatchObject([{ kind: 'calls', src: 's.mpx#run', line: 6, column: 14 }]);
    expect(edges.some(e => e.src === 's.mpx#@longpress:1')).toBe(false);
  }
  check();
  const { edges, bindings } = analyze(files);
  for (const [file, columns] of [['s.mpx', [54, 64]], ['opt.mpx', [57, 67]]] as const) {
    const reads = edges.filter(e => e.kind === 'reads' && e.dst === file + '#title');
    expect(reads.map(e => e.column)).toEqual(columns);
    expect(reads.every(e => e.src === file + '#$component')).toBe(true);
  }
  expect(edges.find(e => e.src === 'opt.mpx#@tap:0')).toMatchObject({ dst: 'opt.mpx#local', line: 1, column: 25 });
  expect(edges.some(e => e.src === 'opt.mpx#@longpress:1')).toBe(false);
  expect(bindings.has('opaque.mpx#price')).toBe(false);
  const tap = edges.find(e => e.src === 'card.mpx#@tap:0' && e.kind === 'binds');
  const emit = edges.find(e => e.src === tap?.dst && e.kind === 'emits');
  const listener = edges.find(e => e.src === emit?.dst && e.kind === 'listens');
  expect(edges.find(e => e.src === listener?.dst && e.kind === 'binds')?.dst).toBe('parent.mpx#ok');
  await indexed({ 's.mpx': files['s.mpx'], 'actions.ts': files['actions.ts'] }, async (cg, write, compare) => {
    const implementation = cg.getNodesInFile('actions.ts').find(n => n.qualifiedName === 'useActions::send')!;
    const callers = () => cg.getCallers(implementation.id).map(c => c.node.name);
    const run = cg.getNodesInFile('s.mpx').find(n => n.name === 'run')!;
    expect(cg.getCallees(run.id).map(c => c.node.id)).toEqual([implementation.id]);
    expect(callers()).toContain('run');
    write('actions.ts', files['actions.ts'].replace('save:send', 'post:send'));
    await cg.sync();
    expect(callers()).not.toContain('run');
    write('s.mpx', files['s.mpx'].replace('save: local', 'post: local'));
    await cg.sync();
    expect(callers()).toContain('run');
    await compare();
  });
  files['actions.ts'] = files['actions.ts'].replace('save:send', 'post:send');
  const changed = analyze(files);
  expect(changed.edges.some(e => e.src === 's.mpx#@tap:0' || e.dst === 'actions.ts#useActions.send')).toBe(false);
  files['s.mpx'] = files['s.mpx'].replace('save: local', 'post: local');
  check();
});
