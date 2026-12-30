import { expect, it } from 'vitest';
import { analyze } from './helpers/mpx-analysis';
import { indexed } from './helpers/mpx-indexed';

it('preserves scoped template evidence and follows each instance back to its own listener', async () => {
  const page = `<template>
<editor wx:ref="a" binddone="first" wx:model="{{form.title}}" wx:model-filter="trim" wx:model-event="changed" wx:model-value-path=""/>
<editor id="b" binddone="second" wx:show="{{false}}"/>
<editor binddone="wrong" binddone="wrong" value="x" wx:model="{{other}}"/>
<editor wx:if="{{false}}" binddone="wrong"/>
<view wx:for="{{rows}}" wx:key="id">
  <view wx:for="{{item.items}}" wx:key="*this" wx:if="{{item.open}}">{{item.title}} {{index}}</view>
</view>
<view wx:class="{{[ready ? 'on' : 'off',extra]}}" wx:style="{{{color:tone}}}" wx:show="{{visible}}"/>
{{ready ? '低' : '高'}} {{1 < 2 && 3 > 0}}<view title="中文" capture-catch:tap.proxy="submit((format)(form), $event.detail, 'wrong()')"/>
<view wx:for="{{rows}}" wx:for-item="other"><input wx:model="{{other.name}}"/></view>
</template>
<script>Page({
  data: { rows: [], item: {}, index: 0, ready: true, extra: '', visible: false, tone: '', form: {}, other: {} },
  first(){}, second(){}, wrong(){}, submit(){}, format(){}, replace(){},
  openA(){this.$refs.a.open()},
  openB(){const b = this.selectComponent('#b'); b.open()}
})</script>
<json>{ usingComponents: { editor: './editor' } }</json>`;
  const editor = `<script>Component({properties:{value:String},methods:{
  open(){this.triggerEvent('done')},
  update(){this.triggerEvent('changed')},
  save(){this.triggerEvent('input')}
}})</script>`;
  const files = { 'page.mpx': page, 'editor.mpx': editor };
  const { edges, bindings } = analyze(files);
  const template = edges.filter(e => e.src === 'page.mpx#$component' && ['reads', 'uses', 'writes'].includes(e.kind));
  expect(template.filter(e => e.kind === 'uses').map(e => e.line).sort()).toEqual([2, 3, 4]);
  expect(template.filter(e => e.kind === 'writes')).toMatchObject([{
    dst: 'page.mpx#form', expression: 'form.title',
    model: { event: 'changed', prop: 'value', valuePath: '', filter: 'trim' },
  }]);
  expect(template.some(e => /#(item|index|wrong)$/.test(e.dst))).toBe(false);
  expect(template.find(e => e.line === 6)?.loops).toMatchObject([
    { source: 'rows', key: 'id', uses: [{ name: 'item', line: 7 }] },
    { source: 'item.items', key: '*this', uses: [{ name: 'item', directive: 'wx:if' }, { name: 'item' }, { name: 'index' }] },
  ]);
  expect(template.find(e => e.dst === 'page.mpx#ready')).toMatchObject({
    directive: 'wx:class', expression: "[ready ? 'on' : 'off',extra]",
  });
  expect(template.filter(e => e.directive === 'wx:class').map(e => e.dst).sort()).toEqual(['page.mpx#extra', 'page.mpx#ready']);
  expect(template.find(e => e.dst === 'page.mpx#tone')?.directive).toBe('wx:style');
  expect(template.find(e => e.dst === 'page.mpx#visible')?.directive).toBe('wx:show');
  const event = 'page.mpx#@tap:4';
  expect(bindings.get(event)).toMatchObject({ binding: 'capture-catch', proxy: true, inline: true });
  const argumentsAndHandler = edges.filter(e => e.src === event && ['calls', 'binds', 'reads'].includes(e.kind));
  expect(argumentsAndHandler.map(e => e.dst).sort()).toEqual(['page.mpx#form', 'page.mpx#format', 'page.mpx#submit']);
  expect(argumentsAndHandler.find(e => e.kind === 'binds')?.column).toBe(page.split('\n')[9]!.indexOf('submit'));
  for (const [caller, listener] of [['openA', 'first'], ['openB', 'second']] as const) {
    const call = edges.find(e => e.src === 'page.mpx#' + caller && e.kind === 'calls')!;
    expect(call.usage).toBeTruthy();
    const emit = edges.find(e => e.src === call.dst && e.usage === call.usage && e.kind === 'emits')!;
    const listen = edges.find(e => e.src === emit.dst && e.kind === 'listens')!;
    expect(edges.find(e => e.src === listen.dst && e.kind === 'binds')?.dst).toBe('page.mpx#' + listener);
  }
  expect(edges.filter(e => e.kind === 'model')).toMatchObject([{ src: 'page.mpx#form', dst: 'editor.mpx#update', modelSite: { line: 2 } }]);
  const changed = page.replace('wx:model-event="changed"', 'wx:model-event="input"')
    .replace('wx:ref="a"', 'wx:ref="new"').replace('(format)', '(replace)')
    .replace('wx:key="*this"', 'wx:key="*this" wx:for-item="child"').replace('wx:show="{{visible}}"', 'wx:show="{{ready}}"')
    .replace('binddone="first"', 'binddone="wrong"');
  const updated = analyze({ ...files, 'page.mpx': changed });
  expect(updated.edges.some(e => e.src === 'page.mpx#openA' && e.kind === 'calls')).toBe(false);
  expect(updated.edges.filter(e => e.kind === 'model')).toMatchObject([{ src: 'page.mpx#form', dst: 'editor.mpx#save' }]);
  expect(updated.edges.filter(e => e.src === event && ['calls', 'binds'].includes(e.kind)).map(e => e.dst).sort())
    .toEqual(['page.mpx#replace', 'page.mpx#submit']);
  const current = updated.edges.filter(e => e.src === 'page.mpx#$component' && e.kind === 'reads');
  expect(current.some(e => /#(visible|item|index)$/.test(e.dst))).toBe(false);
  expect(current.find(e => e.line === 6)?.loops).toMatchObject([
    { source: 'rows', uses: [{ name: 'item' }, { name: 'item' }, { name: 'item' }] },
    { item: 'child', uses: [{ name: 'index' }] },
  ]);
  const duplicate = analyze({ ...files, 'page.mpx': changed.replace('binddone="wrong"', 'binddone="first" binddone="wrong"')
    .replace('wx:model-filter="trim"', 'wx:model-filter="{{filter}}"') });
  expect(duplicate.edges.filter(e => e.kind === 'binds' && e.src.includes('#@done:'))).toMatchObject([{ dst: 'page.mpx#second', line: 3 }]);
  expect(duplicate.edges.some(e => ['model', 'writes'].includes(e.kind))).toBe(false);
  await indexed(files, async cg => {
    for (const [caller, listener] of [['openA', 'first'], ['openB', 'second']] as const) {
      const entry = cg.getNodesInFile('page.mpx').find(n => n.name === caller)!;
      const reached = cg.getCallees(entry.id, 2).map(c => c.node.name);
      expect(reached.filter(name => ['first', 'second', 'wrong'].includes(name))).toEqual([listener]);
    }
  });
});

it('keeps instance selection through local method calls and cycles', async () => {
  const page = `<template><card wx:ref="a"/><card wx:ref="b" binddone="second"/></template>
<script>Page({first(){},second(){},outer(){this.$refs.a.open()},other(){this.$refs.b.open()},
  captured(){const card=this.$refs.b; setTimeout(function(){card.open()}, 0)}})</script>
<json>{usingComponents:{card:"./card"}}</json>`;
  await indexed({
    'p.mpx': page,
    'card.mpx': `<script>Component({methods:{
      open(){this.send()},
      send(){if(this.retry)this.open();this.triggerEvent('done')}
    }})</script>`,
  }, async (cg, write, compare) => {
    const reached = (name: string) => cg.getCallees(cg.getNodesByName(name)[0]!.id, 3).map(c => c.node.name);
    expect(reached('outer')).toEqual(expect.arrayContaining(['open', 'send']));
    expect(reached('outer')).not.toContain('second');
    expect(reached('other')).toContain('second');
    expect(reached('send')).not.toContain('second');
    expect(reached('captured')).toContain('second');
    write('p.mpx', page.replace('wx:ref="a"', 'wx:ref="a" binddone="first"'));
    await cg.sync();
    expect(reached('outer')).toContain('first');
    expect(reached('outer')).not.toContain('second');
    expect(reached('other')).toContain('second');
    expect(reached('other')).not.toContain('first');
    await compare();
  });
});

it('does not use an unrelated nested method receiver as the page instance', async () => {
  await indexed({
    'p.mpx': `<template><card wx:ref="b" binddone="finish"/></template>
<script>Page({finish(){},outer(){const unrelated={other(){this.$refs.b.send()}}},
  shadowed(others){const card=this.$refs.b; for(const card of others){card.send()}},
  valid(){setTimeout(() => this.$refs.b.send(), 0)}})</script>
<json>{usingComponents:{card:"./card"}}</json>`,
    'card.mpx': `<script>Component({methods:{send(){this.triggerEvent('done')}}})</script>`,
  }, async cg => {
    const reached = (name: string) => cg.getCallees(cg.getNodesByName(name)[0]!.id, 2).map(c => c.node.name);
    expect(reached('outer')).not.toContain('send');
    expect(reached('other')).not.toContain('send');
    expect(reached('shadowed')).not.toContain('send');
    expect(reached('outer')).not.toContain('finish');
    expect(reached('valid')).toEqual(expect.arrayContaining(['send', 'finish']));
  });
});

it('binds only the effective handler after an options spread', async () => {
  const page = (methods: string) => `<template><button bindtap="save"/></template>
<script>
function oldOnly(){}
function newOnly(){}
Component({methods:{${methods}}})
</script>`;
  await indexed({
    'card.mpx': page('save(){oldOnly()}, ...{save(){newOnly()}}'),
  }, async (cg, write, compare) => {
    const reached = () => {
      const owner = cg.getNodesInFile('card.mpx').find(n => n.kind === 'component')!;
      return cg.getCallees(owner.id, 2).map(c => c.node.name);
    };
    expect(reached()).toContain('newOnly');
    expect(reached()).not.toContain('oldOnly');
    write('card.mpx', page('save(){oldOnly()}, ...unknown'));
    await cg.sync();
    expect(reached()).not.toContain('save');
    write('card.mpx', page('...unknown, save(){newOnly()}'));
    await cg.sync();
    expect(reached()).toContain('newOnly');
    await compare();
  });
});

it('keeps ambiguous listeners and nested receivers out of event paths', async () => {
  const page = `<template><card bind:go="wrong" bind:go="{{dynamic}}" binddone="finish"/></template>
<script>import {createPage} from '@mpxjs/core'; createPage({wrong(){},finish(){}})</script>
<json>{usingComponents:{card:'./card'}}</json>`;
  const files = {
    'page.mpx': page,
    'card.mpx': `<script>Component({methods:{
      send(){this.triggerEvent('go')},
      open(){
        const other = { send(){ this.triggerEvent('done') } }
        function local(){ this.triggerEvent('done') }
        setTimeout(() => this.triggerEvent('done'), 0)
      }
    }})</script>`,
  };
  const events = analyze(files).edges;
  expect(events.filter(e => e.kind === 'binds')).toMatchObject([{ src: 'page.mpx#@done:1', dst: 'page.mpx#finish' }]);
  expect(events.filter(e => e.kind === 'emits')).toMatchObject([{ src: 'card.mpx#open', line: 6, deferred: true }]);
  await indexed(files, async cg => {
    const owner = cg.getNodesInFile('page.mpx').find(n => n.kind === 'component')!;
    expect(cg.getCallees(owner.id).filter(c => c.edge.kind === 'calls').map(c => c.node.name).sort()).toEqual(['card', 'finish']);
  });
});

it('distinguishes missing build switches from false and preserves logical operands', () => {
  const files = {
    'page.mpx': `<template>
<button wx:if="{{__FEATURE__}}" bindtap="enabled"/>
<button wx:elif="{{true}}" bindtap="fallback"/>
<button wx:if="{{__FEATURE__}}" bindtap="enabled"/>
<button wx:else bindtap="fallback"/>
<button wx:if="{{(__mpx_mode__ || 'ali') === 'wx' && (true && 'on') === 'on'}}" bindtap="selected"/>
</template><script>Page({enabled(){},fallback(){},selected(){}})</script>`,
  };
  const missing = analyze(files, { mode: 'wx', env: 'test' });
  expect(missing.edges.filter(e => e.kind === 'binds').map(e => e.dst)).toEqual(['page.mpx#selected']);
  const disabled = analyze(files, { mode: 'wx', env: 'test', defines: { __FEATURE__: false } });
  expect(disabled.edges.filter(e => e.kind === 'binds').map(e => e.dst).sort())
    .toEqual(['page.mpx#fallback', 'page.mpx#fallback', 'page.mpx#selected']);
});

it('keeps candidates out of instance calls and selects generic and slot content per usage', () => {
  const page = `<template>
<view mpxTagName@wx="group" generic:item="card"><view>{{title}}</view></view>
<group/>
<component is="{{choice}}" range="card,group" wx:ref="dynamic" wx:model="{{title}}" binddone="finish"/>
<card wx:ref="duplicate"/><card wx:ref="duplicate"/>
</template>
<script>Page({data:{title:'parent',choice:''},finish(){},call(){this.$refs.dynamic.go();this.$refs.duplicate.go()}})</script>
<json>{usingComponents:{group:'./group',card:'./card'}}</json>`;
  const files = {
    'page.mpx': page,
    'group.mpx': `<template><item/><slot>{{title}}</slot></template>
<script>Component({data:{title:'child'}})</script><json>{componentGenerics:{item:{default:'./base'}}}</json>`,
    'base.mpx': '<template/>',
    'card.mpx': `<script>Component({methods:{go(){this.triggerEvent('done')}}})</script>`,
  };
  const { edges } = analyze(files, { mode: 'wx' });
  const uses = edges.filter(e => e.kind === 'uses');
  expect(uses.map(e => e.line).sort()).toEqual([2, 3, 5, 5]);
  expect(uses.find(e => e.line === 2)).toMatchObject({ originalTag: 'view', tag: 'group' });
  const generic = edges.filter(e => e.kind === 'generic');
  for (const [line, kind, dst, impl] of [[2, 'projects', 'page', 'card'], [3, 'fallback', 'group', 'base']] as const) {
    const usage = uses.find(e => e.line === line)!.usage;
    expect(generic.find(e => e.usage === usage)).toMatchObject({
      via: 'group.mpx#$component', dst: impl + '.mpx#$component', default: line === 3,
    });
    const field = dst + '.mpx#title';
    const projection = edges.find(e => e.kind === kind && e.usage === usage)!;
    expect(edges.find(e => e.src === projection.dst && e.kind === 'reads')).toMatchObject({ usage, dst: field });
  }
  expect(edges.filter(e => e.kind === 'component_candidate').map(e => e.dst).sort()).toEqual(['card.mpx#$component', 'group.mpx#$component']);
  expect(edges.some(e => e.src === 'page.mpx#call' && e.kind === 'calls')).toBe(false);
  expect(edges.some(e => e.src === 'card.mpx#go' && e.kind === 'emits')).toBe(false);
  expect(edges.some(e => e.kind === 'writes')).toBe(false);
  const changed = analyze({ ...files, 'page.mpx': page.replace('card,group', 'card').replace('<group/>', '') }, { mode: 'wx' });
  expect(changed.edges.filter(e => e.kind === 'component_candidate')).toMatchObject([{ dst: 'card.mpx#$component' }]);
  expect(changed.edges.filter(e => e.kind === 'generic')).toMatchObject([{ default: false }]);
  expect(changed.edges.some(e => ['fallback', 'writes'].includes(e.kind))).toBe(false);
  const excluded = analyze({ ...files, 'page.mpx': page.replace('{{choice}}', 'group').replace('card,group', 'card') }, { mode: 'wx' });
  expect(excluded.edges.some(e => ['component_candidate', 'writes'].includes(e.kind))).toBe(false);
  expect(excluded.edges.some(e => e.kind === 'uses' && e.line === 4)).toBe(false);
  const dynamic = analyze({ ...files, 'page.mpx': page.replace('<group/>', '').replace('<view>{{title}}</view>', 'plain')
    .replace('generic:item="card"', 'generic:item="{{choice}}"') }, { mode: 'wx' });
  expect(dynamic.edges.some(e => ['generic', 'fallback'].includes(e.kind))).toBe(false);
  expect(dynamic.edges.some(e => e.dst === 'page.mpx#title' && e.usage)).toBe(false);
});

it('isolates nested template arguments across pages and rechecks external script exports', () => {
  const shared = `<import src="./inner.wxml"/>
<template name="outer"><template is="inner" data="{{label:title}}"/></template>
<template name="unused">{{hidden}}</template>
<template is="outer" data="{{...row}}"/>
<include src="./part.wxml"/>
<wxs module="fmt" src="./fmt.wxs"/>
<view>{{fmt.price(1)}}</view><view wx:for="{{items}}" wx:for-item="fmt">{{fmt.price(2)}}</view>`;
  const shell = `<template src="./shared.wxml"/>
<script>Page({data:{row:1,fmt:2,hidden:3,visible:true}})</script>`;
  const files = {
    'p.mpx': shell, 'q.mpx': shell,
    'shared.wxml': shared,
    'part.wxml': '<view>{{visible}}</view><include src="./part.wxml"/>',
    'inner.wxml': '<template name="inner">{{label}}</template>',
    'fmt.wxs': 'function price(){}; module.exports = {price}',
  };
  const { edges } = analyze(files, { mode: 'wx' });
  for (const page of ['p.mpx#', 'q.mpx#']) {
    const outer = edges.find(e => e.src === page + '$component' && e.kind === 'template_call')!;
    const inner = edges.find(e => e.src === outer.dst && e.kind === 'template_call')!;
    expect(edges.filter(e => e.src === inner.dst && e.kind === 'reads')).toMatchObject([{ path: 'inner.wxml', dst: page + 'row' }]);
    expect(edges.filter(e => e.dst === page + 'visible' && e.kind === 'reads')).toMatchObject([{ path: 'part.wxml' }]);
    expect(edges.filter(e => e.src.startsWith(page) && e.kind === 'wxs_call')).toMatchObject([{ path: 'shared.wxml', line: 7 }]);
  }
  files['inner.wxml'] = '<template name="inner"><view bindtap="unknown()">{{label}}</view></template>';
  files['shared.wxml'] = shared.replace('<include', '<template is="outer" data="{{title:visible}}"/><include');
  const repeated = analyze(files, { mode: 'wx' });
  const uses = repeated.edges.filter(e => e.kind === 'reads' && e.path === 'inner.wxml' && e.dst.startsWith('p.mpx#'));
  expect(uses.map(e => e.dst).sort()).toEqual(['p.mpx#row', 'p.mpx#visible']);
  expect(new Set(uses.map(e => e.usage)).size).toBe(2);
  expect(repeated.bindings.has('p.mpx#@tap:0')).toBe(false);
  files['fmt.wxs'] = 'function price(){}; module.exports = {price}; const alias = module.exports; alias.price = other';
  files['shared.wxml'] = shared.replace('...row', '...row,...other');
  const changed = analyze(files, { mode: 'wx' });
  expect(changed.edges.filter(e => e.kind === 'template_call')).toHaveLength(4);
  expect(changed.edges.some(e => e.kind === 'wxs_call' || (e.kind === 'reads' && e.path === 'inner.wxml'))).toBe(false);
});

it('resolves platform, RN extension and local listeners by registration origin', () => {
  const config = (spec: string) => JSON.stringify({ usingComponents: { catalog: spec, row: './row' } });
  const files = {
    'options.json': config('@mpxjs/webpack-plugin/lib/runtime/components/extends/section-list'),
    'page.mpx': `<template><button bindtap="open"/>
<catalog generic:recycle-item="row" bindscrolltolower="load"/></template>
<script>Page({load(){},open(){}})</script><json src="./options.json"/>`,
    'row.mpx': '<template/>',
    'catalog.mpx': `<script>Component({methods:{fire(){this.triggerEvent('scrolltolower')}}})</script>`,
  };
  const { bindings, edges } = analyze(files, { mode: 'ios' });
  const listener = 'page.mpx#@scrolltolower:1';
  expect(bindings.get('page.mpx#@tap:0')).toMatchObject({ componentKind: 'platform' });
  expect(bindings.get(listener)).toMatchObject({ componentKind: 'extension', extensionEvent: true });
  expect(edges.find(e => e.src === listener && e.kind === 'binds')).toMatchObject({ line: 2, dst: 'page.mpx#load' });
  expect(edges.filter(e => e.kind === 'generic')).toMatchObject([{ via: 'page.mpx#@extension:catalog', dst: 'row.mpx#$component' }]);
  const changed = analyze({ ...files, 'options.json': config('./catalog') }, { mode: 'ios' });
  expect(changed.bindings.get(listener)).toMatchObject({ componentKind: 'custom' });
  expect(changed.bindings.has('page.mpx#@extension:catalog')).toBe(false);
  expect(changed.edges.filter(e => e.src === 'catalog.mpx#fire' && e.kind === 'emits')).toMatchObject([{ dst: listener + ':emitted' }]);
});

it('checks async and list access and invalidates only the overwritten instance method', () => {
  const files = {
    'page.wxml': `<card wx:ref="one" id="a"/>
<card wx:ref="two"/>
<card wx:for="{{rows}}" wx:ref="items" class="row"/>`,
    'page.mpx': `<template src="./page.wxml"/><script>Page({
  async deferred() {
    this.$asyncRefs.two.then(c => c.show())
    const item = await this.$asyncRefs.two
    item.show()
    this.$refs.two.show()
  },
  list(key) {
    this.$refs.items[0].show()
    this.$refs.items.forEach(c => c.show())
    this.selectAllComponents('.row')[0].show()
    this.$refs.items[key].show()
    this.$refs.items.show()
  },
  overwrite() {
    const changed = this.$refs.one
    changed.show = other
    this.selectComponent('#a').show()
    this.$refs.one.hide()
    this.$refs.two.show()
  }
})</script><json>{usingComponents:{card:'./card'}}</json>`,
    'card.mpx': '<script>Component({methods:{show(){},hide(){}}})</script>',
  };
  const tt = analyze(files, { mode: 'tt' });
  expect(tt.edges.filter(e => e.src === 'page.mpx#deferred' && e.kind === 'calls').sort((a, b) => a.line - b.line))
    .toMatchObject([{ line: 3, deferred: true }, { line: 5, deferred: true }]);
  const calls = analyze(files, { mode: 'wx' }).edges.filter(e => e.kind === 'calls').sort((a, b) => a.line - b.line);
  expect(calls.filter(e => e.src === 'page.mpx#deferred')).toMatchObject([{ line: 6, dst: 'card.mpx#show' }]);
  expect(calls.filter(e => e.src === 'page.mpx#list')).toMatchObject([9, 10, 11].map(line => ({
    line, listRef: true, refSite: { path: 'page.wxml', line: 3 },
  })));
  expect(calls.filter(e => e.src === 'page.mpx#overwrite')).toMatchObject([
    { dst: 'card.mpx#hide', instanceRef: 'one' }, { dst: 'card.mpx#show', instanceRef: 'two' },
  ]);
});

it('traces a renamed computed chain and setup aliases without capturing writes or private fields', () => {
  const page = `<template>{{label}} {{'hidden'}}</template>
<script lang="ts">Component({properties:{price:Number},data:{qty:0,hidden:0},computed:{
  total(){this.hidden=1;type X=typeof this.hidden;return this.qty*this.price},
  label(){return this.total}
}})</script>`;
  const files = {
    'p.mpx': page,
    'q.mpx': `<template>{{label}} {{price}} {{p}} {{total}}</template>
<script>import {ref,computed,createComponent} from '@mpxjs/core'
createComponent({properties:{rate:Number},setup({rate:r}){
  const p=ref(3)
  const total=computed(()=>p.value*r)
  return {price:p,label:total}
}})</script>`,
  };
  const reads = analyze(files).edges.filter(e => e.kind === 'reads');
  expect(reads.filter(e => e.src.startsWith('p.mpx#')).map(e => e.dst).sort())
    .toEqual(['p.mpx#label', 'p.mpx#price', 'p.mpx#qty', 'p.mpx#total']);
  expect(reads.filter(e => e.src === 'q.mpx#$component' && e.line === 1).map(e => e.dst).sort()).toEqual(['q.mpx#p', 'q.mpx#total']);
  expect(reads.filter(e => e.src === 'q.mpx#total').map(e => e.dst).sort()).toEqual(['q.mpx#p', 'q.mpx#rate']);
  const changed = analyze({ ...files, 'p.mpx': page.replaceAll('total', 'amount') });
  expect(changed.edges.filter(e => e.kind === 'reads' && e.src.startsWith('p.mpx#')).map(e => [e.src, e.dst]).sort()).toEqual([
    ['p.mpx#$component', 'p.mpx#label'], ['p.mpx#amount', 'p.mpx#price'],
    ['p.mpx#amount', 'p.mpx#qty'], ['p.mpx#label', 'p.mpx#amount'],
  ]);
  expect(changed.bindings.has('p.mpx#total')).toBe(false);
});

it('intersects node and attribute guards with the script branch and effective tag in each profile', () => {
  const page = `<template><block @_wx|_ali>
<view @wx:test bindtap@wx="open" bindtap@ali="wrong"/>
<view @ali:test bindtap@ali="open" bindtap@wx="wrong"/>
<view mpxTagName@ali="coupon" wx:ref="coupon"/>
<coupon mpxTagName@wx="input" wx:model="{{value}}"/>
<view mpxTagName@wx="missing-child" wx:model="{{value}}" wx:ref="invalid"/>
</block></template>
<script>Page({data:{value:''},open(){
 if(__mpx_mode__==='wx')this.wechat()
 if(__mpx_mode__==='ali')this.alipay()
},wechat(){},alipay(){},wrong(){}})</script>
<json>{usingComponents:{coupon:'./card'}}</json>`;
  const files = {
    'page.mpx': page,
    'card.mpx': '<template/>',
  };
  for (const mode of ['wx', 'ali']) {
    const { edges, bindings, diagnostics } = analyze(files, { mode, env: 'test' });
    const ali = mode === 'ali';
    expect(edges.filter(e => e.kind === 'binds')).toMatchObject([{ src: 'page.mpx#@tap:0', dst: 'page.mpx#open', line: ali ? 3 : 2 }]);
    expect(edges.filter(e => e.src === 'page.mpx#open' && e.kind === 'calls')).toMatchObject([
      { dst: ali ? 'page.mpx#alipay' : 'page.mpx#wechat', line: ali ? 10 : 9 },
    ]);
    expect(edges.filter(e => e.src === 'page.mpx#@ref:coupon' && e.kind === 'ref'))
      .toMatchObject([{ dst: ali ? 'card.mpx#$component' : 'page.mpx#$component' }]);
    expect(edges.filter(e => e.kind === 'uses')).toHaveLength(ali ? 2 : 0);
    if (!ali) {
      expect(edges.filter(e => e.kind === 'writes')).toMatchObject([{ line: 5 }]);
      expect(bindings.has('page.mpx#@ref:invalid')).toBe(false);
      expect(diagnostics).toContainEqual(expect.objectContaining({ reason: 'unsupported_platform_tag', path: 'page.mpx', line: 6 }));
    }
  }
  expect(analyze(files, { mode: 'wx', env: 'prod' }).bindings.has('page.mpx#@tap:0')).toBe(false);
});

it('keeps named slot arguments and conditional fallbacks scoped to the selected instance', () => {
  const page = `<template><card><view slot="header" slot-scope="row">{{row.text}} {{title}}</view></card>
<card><view slot="header" wx:if="{{visible}}">{{title}}</view></card></template>
<script>Page({data:{title:'parent',row:1,visible:true}})</script><json>{usingComponents:{card:'./card'}}</json>`;
  const files = {
    'p.mpx': page,
    'card.mpx': `<template><slot name="header" text="{{title}}">{{title}}</slot></template>
<script>Component({options:{multipleSlots:true},data:{title:'child'}})</script>`,
  };
  const { edges } = analyze(files);
  const first = edges.find(e => e.kind === 'projects' && e.line === 1)!;
  expect(first).toMatchObject({ slot: 'header', candidate: true });
  expect(edges.filter(e => e.src === first.dst).map(e => e.dst).sort()).toEqual(['card.mpx#title', 'p.mpx#title']);
  expect(edges.filter(e => e.kind === 'fallback')).toMatchObject([{ line: 2, candidate: true }]);
  const changed = analyze({ ...files, 'p.mpx': page.replace('{{visible}}', '{{false}}') });
  expect(changed.edges.filter(e => e.kind === 'projects')).toHaveLength(1);
  expect(changed.edges.find(e => e.kind === 'fallback')?.candidate).toBeFalsy();
});

it('resolves inline and platform scripts only in the active module namespace', () => {
  const page = `<template><import-sjs name="fmt" from="./money"/>
<wxs module="tax">module.exports.price = function(v){return v}</wxs>
<view>金额 {{fmt.price(1)}} {{tax.price(2)}} {{tax[method](3)}}</view></template>
<script>Page({data:{fmt:0,tax:0},price(){}})</script>`;
  const files = {
    'p.mpx': page,
    'money.sjs': 'export default { price(v){ return v } }',
  };
  const targets = (mode: string) => analyze(files, { mode }).edges
    .filter(e => ['reads', 'wxs_call'].includes(e.kind)).map(e => e.dst).sort();
  expect(targets('wx')).toEqual(['p.mpx#@wxs:tax:price', 'p.mpx#fmt']);
  expect(targets('ali')).toEqual(['p.mpx#@wxs:fmt:price', 'p.mpx#@wxs:tax:price']);
  files['money.sjs'] = 'export default { amount(){} }';
  expect(targets('ali')).toEqual(['p.mpx#@wxs:tax:price']);
  files['p.mpx'] = page + '<wxs module="tax">module.exports.price = function(){}</wxs>';
  expect(targets('ali')).toEqual([]);
});

it('binds reusable template events to their caller and resolves inline arguments per invocation', () => {
  const template = `<template name="row">
  <button bindtap="choose(format(label), $event.detail)"/>
  <button bindtap="{{dynamic}}"/>
</template>
<template name="unused"><button bindtap="unused"/></template>`;
  const page = `<template><import src="./row.wxml"/>
<template is="row" data="{{label:first}}"/>
<template is="row" data="{{label:second}}"/>
<include src="./footer.wxml"/></template>
<script>Page({data:{first:1,second:2,label:3,dynamic:'choose'},
  choose(){},format(){},replace(){},unused(){},send(){}
})</script>`;
  const files = {
    'page.mpx': page,
    'other.mpx': page.replace('choose(){}', 'other(){}'),
    'row.wxml': template,
    'footer.wxml': '<button bindconfirm="send(label)"/>',
  };
  const { edges } = analyze(files);
  for (const [line, field] of [[2, 'first'], [3, 'second']] as const) {
    const call = edges.find(e => e.src === 'page.mpx#$component' && e.kind === 'template_call' && e.line === line)!;
    const event = edges.find(e => e.src === call.dst && e.kind === 'template_event')!;
    expect(event).toMatchObject({ usage: call.usage, path: 'row.wxml', line: 2 });
    expect(edges.find(e => e.src === event.dst && e.kind === 'binds')).toMatchObject({ dst: 'page.mpx#choose', usage: call.usage });
    expect(edges.find(e => e.src === event.dst && e.kind === 'calls')?.dst).toBe('page.mpx#format');
    expect(edges.find(e => e.src === event.dst && e.kind === 'reads')).toMatchObject({
      dst: 'page.mpx#' + field, path: 'row.wxml', usage: call.usage,
    });
  }
  expect(edges.filter(e => e.dst === 'page.mpx#choose' && e.kind === 'binds')).toHaveLength(2);
  expect(edges.some(e => e.dst === 'page.mpx#unused' && e.kind === 'binds')).toBe(false);
  expect(edges.some(e => e.src.startsWith('other.mpx#') && e.kind === 'template_event' && e.path === 'row.wxml')).toBe(false);
  expect(edges.filter(e => e.dst === 'other.mpx#label' && e.kind === 'reads')).toMatchObject([{ path: 'footer.wxml' }]);
  files['row.wxml'] = template.replace('choose(', 'replace(');
  files['page.mpx'] = page.replace('<template is="row" data="{{label:first}}"/>', '');
  const changed = analyze(files);
  expect(changed.edges.some(e => ['page.mpx#choose', 'page.mpx#first'].includes(e.dst))).toBe(false);
  expect(changed.edges.filter(e => e.dst === 'page.mpx#replace' && e.kind === 'binds')).toMatchObject([{ path: 'row.wxml' }]);
  expect(changed.edges.filter(e => e.dst === 'other.mpx#replace' && e.kind === 'binds')).toHaveLength(2);
});

it('finds independent parent listeners when no caller selects an instance', async () => {
  const parent = '<template><card binddone="finish"/></template><script>Page({finish(){}})</script><json>{usingComponents:{card:"./card"}}</json>';
  await indexed({
    'one.mpx': parent,
    'two.mpx': parent,
    'card.mpx': "<script>Component({methods:{send(){this.triggerEvent('done')}}})</script>",
  }, async cg => {
    const send = cg.getNodesByName('send')[0]!;
    expect(cg.getCallees(send.id).map(c => c.node.filePath).sort()).toEqual(['one.mpx', 'two.mpx']);
  });
});
