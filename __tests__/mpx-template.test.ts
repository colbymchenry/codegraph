import { expect, it } from 'vitest';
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
  await indexed({ 'page.mpx': page, 'editor.mpx': editor }, async (cg, write, compare) => {
    const trace = (symbol: string, kinds: string[], direction: 'in' | 'out' = 'out') =>
      cg.mpx({ symbol, kinds, direction, depth: 8 }).edges!;
    const template = trace('page.mpx#$component', ['reads', 'uses', 'writes']);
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
      directive: 'wx:class', classCandidates: ['off', 'on'], classIncomplete: true,
    });
    expect(template.find(e => e.dst === 'page.mpx#tone')?.directive).toBe('wx:style');
    expect(template.find(e => e.dst === 'page.mpx#visible')?.directive).toBe('wx:show');
    const event = cg.mpx({ symbol: 'page.mpx#@tap:4', depth: 1, kinds: ['calls', 'binds', 'reads'] });
    expect(event.candidates).toMatchObject([{ binding: 'capture-catch', proxy: true, inline: true }]);
    expect(event.edges!.map(e => e.dst).sort()).toEqual(['page.mpx#form', 'page.mpx#format', 'page.mpx#submit']);
    const markup = page.split('\n')[9]!;
    expect(event.edges!.find(e => e.kind === 'binds')?.column).toBe(Buffer.byteLength(markup.slice(0, markup.indexOf('submit'))));
    const kinds = ['calls', 'binds', 'emits', 'listens'];
    for (const [caller, listener] of [['openA', 'first'], ['openB', 'second']] as const) {
      const entry = cg.getNodesInFile('page.mpx').find(n => n.name === caller)!;
      const reached = cg.getCallees(entry.id, 2).map(c => c.node.name);
      expect(reached.filter(name => ['first', 'second', 'wrong'].includes(name))).toEqual([listener]);
      const forward = trace('page.mpx#' + caller, kinds);
      expect(forward.map(e => e.kind)).toEqual(['calls', 'emits', 'listens', 'binds']);
      expect(forward.at(-1)?.dst).toBe('page.mpx#' + listener);
      expect(trace('page.mpx#' + listener, kinds, 'in')).toEqual([...forward].reverse());
    }
    expect(trace('page.mpx#form', ['model'])).toMatchObject([{ dst: 'editor.mpx#update', modelSite: { line: 2 } }]);
    const changed = page.replace('wx:model-event="changed"', 'wx:model-event="input"')
      .replace('wx:ref="a"', 'wx:ref="new"').replace('(format)', '(replace)')
      .replace('wx:key="*this"', 'wx:key="*this" wx:for-item="child"').replace('wx:show="{{visible}}"', 'wx:show="{{ready}}"')
      .replace('binddone="first"', 'binddone="wrong"');
    write('page.mpx', changed);
    await cg.sync();
    expect(trace('page.mpx#openA', kinds)).toEqual([]);
    expect(trace('page.mpx#form', ['model'])).toMatchObject([{ dst: 'editor.mpx#save' }]);
    expect(trace('editor.mpx#update', ['model'], 'in')).toEqual([]);
    expect(trace('page.mpx#format', ['calls'], 'in')).toEqual([]);
    expect(trace('page.mpx#@tap:4', ['calls', 'binds']).map(e => e.dst).sort())
      .toEqual(['page.mpx#replace', 'page.mpx#submit']);
    const current = trace('page.mpx#$component', ['reads']);
    expect(current.some(e => /#(visible|item|index)$/.test(e.dst))).toBe(false);
    expect(current.find(e => e.line === 6)?.loops).toMatchObject([
      { source: 'rows', uses: [{ name: 'item' }, { name: 'item' }, { name: 'item' }] },
      { item: 'child', uses: [{ name: 'index' }] },
    ]);
    const listeners = () => trace('editor.mpx#open', ['emits', 'listens', 'binds']).filter(e => e.kind === 'binds');
    expect(listeners().map(e => e.dst).sort()).toEqual(['page.mpx#second', 'page.mpx#wrong']);
    write('page.mpx', changed.replace('binddone="wrong"', 'binddone="first" binddone="wrong"')
      .replace('wx:model-filter="trim"', 'wx:model-filter="{{filter}}"'));
    await cg.sync();
    expect(listeners()).toMatchObject([{ dst: 'page.mpx#second', line: 3 }]);
    expect(trace('page.mpx#$component', ['writes'])).toEqual([]);
    expect(trace('page.mpx#form', ['model'])).toEqual([]);
    await compare();
  });
}, 30000);

it('keeps ambiguous listeners and nested receivers out of event paths', async () => {
  const page = `<template><card bind:go="wrong" bind:go="{{dynamic}}" binddone="finish"/></template>
<script>import {createPage} from '@mpxjs/core'; createPage({wrong(){},finish(){}})</script>
<json>{usingComponents:{card:'./card'}}</json>`;
  await indexed({
    'page.mpx': page,
    'card.mpx': `<script>Component({methods:{
      send(){this.triggerEvent('go')},
      open(){
        const other = { send(){ this.triggerEvent('done') } }
        function local(){ this.triggerEvent('done') }
        setTimeout(() => this.triggerEvent('done'), 0)
      }
    }})</script>`,
  }, async cg => {
    const owner = cg.getNodesInFile('page.mpx').find(n => n.kind === 'component')!;
    expect(cg.getCallees(owner.id).filter(c => c.edge.kind === 'calls').map(c => c.node.name).sort()).toEqual(['card', 'finish']);
    const events = cg.getMpxRelations().map(r => r.edge);
    expect(events.filter(e => e.kind === 'binds')).toMatchObject([{ src: 'page.mpx#@done:1', dst: 'page.mpx#finish' }]);
    expect(events.filter(e => e.kind === 'emits')).toMatchObject([{ src: 'card.mpx#open', line: 6, deferred: true }]);
  });
});

it('distinguishes missing build switches from false and preserves logical operands', async () => {
  await indexed({
    'page.mpx': `<template>
<button wx:if="{{__FEATURE__}}" bindtap="enabled"/>
<button wx:elif="{{true}}" bindtap="fallback"/>
<button wx:if="{{__FEATURE__}}" bindtap="enabled"/>
<button wx:else bindtap="fallback"/>
<button wx:if="{{(__mpx_mode__ || 'ali') === 'wx' && (true && 'on') === 'on'}}" bindtap="selected"/>
</template><script>Page({enabled(){},fallback(){},selected(){}})</script>`,
  }, async (cg, write, compare) => {
    const listeners = () => cg.getMpxRelations().map(r => r.edge).filter(e => e.kind === 'binds')
      .map(e => e.dst).sort();
    expect(listeners()).toEqual(['page.mpx#selected']);
    write('.codegraph-mpx.json', '[{"mode":"wx","env":"test","defines":{"__FEATURE__":false}}]');
    await cg.sync();
    expect(listeners()).toEqual(['page.mpx#fallback', 'page.mpx#fallback', 'page.mpx#selected']);
    await compare();
  });
});

it('keeps candidates out of instance calls and selects generic and slot content per usage', async () => {
  const page = `<template>
<view mpxTagName@wx="group" generic:item="card"><view>{{title}}</view></view>
<group/>
<component is="{{choice}}" range="card,group" wx:ref="dynamic" wx:model="{{title}}" binddone="finish"/>
<card wx:ref="duplicate"/><card wx:ref="duplicate"/>
</template>
<script>Page({data:{title:'parent',choice:''},finish(){},call(){this.$refs.dynamic.go();this.$refs.duplicate.go()}})</script>
<json>{usingComponents:{group:'./group',card:'./card'}}</json>`;
  await indexed({
    'page.mpx': page,
    'group.mpx': `<template><item/><slot>{{title}}</slot></template>
<script>Component({data:{title:'child'}})</script><json>{componentGenerics:{item:{default:'./base'}}}</json>`,
    'base.mpx': '<template/>',
    'card.mpx': `<script>Component({methods:{go(){this.triggerEvent('done')}}})</script>`,
  }, async (cg, write, compare) => {
    const trace = (kinds: string[], symbol = 'page.mpx#$component', direction: 'in' | 'out' = 'out') =>
      cg.mpx({ symbol, kinds, direction, depth: 4 }).edges!;
    const uses = trace(['uses']);
    expect(uses.map(e => e.line).sort()).toEqual([2, 3, 5, 5]);
    expect(uses.find(e => e.line === 2)).toMatchObject({ originalTag: 'view', tag: 'group' });
    const generic = trace(['generic']);
    for (const [line, kind, dst, impl] of [[2, 'projects', 'page', 'card'], [3, 'fallback', 'group', 'base']] as const) {
      const usage = uses.find(e => e.line === line)!.usage;
      expect(generic.find(e => e.usage === usage)).toMatchObject({
        via: 'group.mpx#$component', dst: impl + '.mpx#$component', default: line === 3,
      });
      const field = dst + '.mpx#title';
      const reverse = trace([kind, 'reads'], field, 'in').filter(e => e.usage);
      expect(reverse).toMatchObject([{ usage, dst: field }, { usage, kind }]);
    }
    expect(trace(['component_candidate']).map(e => e.dst).sort()).toEqual(['card.mpx#$component', 'group.mpx#$component']);
    expect(trace(['calls'], 'page.mpx#call')).toEqual([]);
    expect(trace(['emits'], 'card.mpx#go')).toEqual([]);
    expect(trace(['writes'])).toEqual([]);
    write('page.mpx', page.replace('card,group', 'card').replace('<group/>', ''));
    await cg.sync();
    expect(trace(['component_candidate'])).toMatchObject([{ dst: 'card.mpx#$component' }]);
    expect(trace(['generic'])).toMatchObject([{ default: false }]);
    expect(trace(['fallback', 'writes'])).toEqual([]);
    write('page.mpx', page.replace('{{choice}}', 'group').replace('card,group', 'card'));
    await cg.sync();
    expect(trace(['component_candidate', 'writes'])).toEqual([]);
    expect(trace(['uses']).some(e => e.line === 4)).toBe(false);
    write('page.mpx', page.replace('<group/>', '').replace('<view>{{title}}</view>', 'plain')
      .replace('generic:item="card"', 'generic:item="{{choice}}"'));
    await cg.sync();
    expect(trace(['generic', 'fallback'])).toEqual([]);
    expect(trace(['projects', 'reads'], 'page.mpx#title', 'in').filter(e => e.usage)).toEqual([]);
    await compare();
  });
}, 30000);

it('isolates nested template arguments across pages and rechecks external script exports on sync', async () => {
  const shared = `<import src="./inner.wxml"/>
<template name="outer"><template is="inner" data="{{label:title}}"/></template>
<template name="unused">{{hidden}}</template>
<template is="outer" data="{{...row}}"/>
<include src="./part.wxml"/>
<wxs module="fmt" src="./fmt.wxs"/>
<view>{{fmt.price(1)}}</view><view wx:for="{{items}}" wx:for-item="fmt">{{fmt.price(2)}}</view>`;
  const shell = `<template src="./shared.wxml"/>
<script>Page({data:{row:1,fmt:2,hidden:3,visible:true}})</script>`;
  await indexed({
    'p.mpx': shell, 'q.mpx': shell,
    'shared.wxml': shared,
    'part.wxml': '<view>{{visible}}</view><include src="./part.wxml"/>',
    'inner.wxml': '<template name="inner">{{label}}</template>',
    'fmt.wxs': 'function price(){}; module.exports = {price}',
  }, async (cg, write, compare) => {
    for (const page of ['p.mpx#', 'q.mpx#']) {
      const kinds = ['template_call', 'reads'];
      const forward = cg.mpx({ symbol: page + '$component', kinds, depth: 4 }).edges!;
      expect(forward).toMatchObject([{ kind: 'template_call' }, { kind: 'template_call' },
        { path: 'inner.wxml', dst: page + 'row' }]);
      expect(cg.mpx({ symbol: page + 'row', kinds, direction: 'in', depth: 4 }).edges).toEqual([...forward].reverse());
      const edges = cg.mpx({ symbol: page + '$component', kinds: ['includes', 'reads', 'wxs_call'], depth: 3 }).edges!;
      expect(edges.filter(e => e.kind === 'reads')).toMatchObject([{ path: 'part.wxml', dst: page + 'visible' }]);
      expect(edges.filter(e => e.kind === 'wxs_call')).toMatchObject([{ path: 'shared.wxml', line: 7 }]);
    }
    write('inner.wxml', '<template name="inner"><view bindtap="unknown()">{{label}}</view></template>');
    write('shared.wxml', shared.replace('<include', '<template is="outer" data="{{title:visible}}"/><include'));
    await cg.sync();
    const repeated = cg.mpx({ symbol: 'p.mpx#$component', kinds: ['template_call', 'reads'], depth: 4 }).edges!;
    const uses = repeated.filter(e => e.kind === 'reads');
    expect(uses.map(e => e.dst).sort()).toEqual(['p.mpx#row', 'p.mpx#visible']);
    expect(new Set(uses.map(e => e.usage)).size).toBe(2);
    expect(cg.mpx({symbol:'p.mpx#@tap:0'}).candidates).toEqual([]);
    write('fmt.wxs', 'function price(){}; module.exports = {price}; const alias = module.exports; alias.price = other');
    write('shared.wxml', shared.replace('...row', '...row,...other'));
    await cg.sync();
    const kinds = ['template_call', 'reads', 'wxs_call'];
    expect(cg.mpx({ symbol: 'p.mpx#$component', kinds, depth: 4 }).edges!.map(e => e.kind))
      .toEqual(['template_call', 'template_call']);
    expect(cg.mpx({ symbol: 'q.mpx#row', direction: 'in', kinds, depth: 4 }).edges).toEqual([]);
    await compare();
  });
}, 30000);

it('resolves platform, RN extension and local listeners by registration origin', async () => {
  const config = (spec: string) => JSON.stringify({ usingComponents: { catalog: spec, row: './row' } });
  await indexed({
    'options.json': config('@mpxjs/webpack-plugin/lib/runtime/components/extends/section-list'),
    '.codegraph-mpx.json': '[{"mode":"ios","env":"test","entry":"page.mpx"}]',
    'page.mpx': `<template><button bindtap="open"/>
<catalog generic:recycle-item="row" bindscrolltolower="load"/></template>
<script>Page({load(){},open(){}})</script><json src="./options.json"/>`,
    'row.mpx': '<template/>',
    'catalog.mpx': `<script>Component({methods:{fire(){this.triggerEvent('scrolltolower')}}})</script>`,
  }, async (cg, write, compare) => {
    const listener = () => cg.mpx({ symbol: 'page.mpx#@scrolltolower:1', kinds: ['binds'] });
    expect(cg.mpx({ symbol: 'page.mpx#@tap:0' }).candidates).toMatchObject([{ componentKind: 'platform' }]);
    expect(listener().candidates).toMatchObject([{ componentKind: 'extension', extensionEvent: true }]);
    expect(listener().edges).toMatchObject([{ line: 2, dst: 'page.mpx#load' }]);
    expect(cg.mpx({ symbol: 'page.mpx#$component', kinds: ['generic'] }).edges)
      .toMatchObject([{ via: 'page.mpx#@extension:catalog', dst: 'row.mpx#$component' }]);
    write('options.json', config('./catalog'));
    await cg.sync();
    expect(listener().candidates).toMatchObject([{ componentKind: 'custom' }]);
    expect(cg.mpx({ symbol: 'page.mpx#@extension:catalog' }).candidates).toEqual([]);
    expect(cg.mpx({ symbol: 'catalog.mpx#fire', kinds: ['emits'] }).edges)
      .toMatchObject([{ dst: 'page.mpx#@scrolltolower:1:emitted' }]);
    await compare();
  });
}, 30000);

it('checks async and list access and invalidates only the overwritten instance method', async () => {
  await indexed({
    '.codegraph-mpx.json': '[{"mode":"wx","env":"test"},{"mode":"tt","env":"test"}]',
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
  }, async (cg) => {
    const calls = (name: string, scope = 0) =>
      cg.mpx({ symbol: 'page.mpx#' + name, scope, kinds: ['calls'] }).edges!.sort((a, b) => a.line - b.line);
    expect(calls('deferred', 1)).toMatchObject([{ line: 3, deferred: true }, { line: 5, deferred: true }]);
    expect(calls('deferred')).toMatchObject([{ line: 6, dst: 'card.mpx#show' }]);
    expect(calls('list')).toMatchObject([9, 10, 11].map(line => ({
      line, listRef: true, refSite: { path: 'page.wxml', line: 3 },
    })));
    expect(calls('overwrite')).toMatchObject([
      { dst: 'card.mpx#hide', instanceRef: 'one' }, { dst: 'card.mpx#show', instanceRef: 'two' },
    ]);
  });
}, 30000);

it('traces a renamed computed chain and setup aliases without capturing writes or private fields', async () => {
  const page = `<template>{{label}} {{'hidden'}}</template>
<script lang="ts">Component({properties:{price:Number},data:{qty:0,hidden:0},computed:{
  total(){this.hidden=1;type X=typeof this.hidden;return this.qty*this.price},
  label(){return this.total}
}})</script>`;
  await indexed({
    'p.mpx': page,
    'q.mpx': `<template>{{label}} {{price}} {{p}} {{total}}</template>
<script>import {ref,computed,createComponent} from '@mpxjs/core'
createComponent({properties:{rate:Number},setup({rate:r}){
  const p=ref(3)
  const total=computed(()=>p.value*r)
  return {price:p,label:total}
}})</script>`,
  }, async (cg, write, compare) => {
    const reads = (symbol: string, direction: 'in' | 'out' = 'out') =>
      cg.mpx({ symbol, direction, kinds: ['reads'], depth: 5 }).edges!;
    const forward = () => reads('p.mpx#$component').map(e => e.dst).sort();
    expect(forward()).toEqual(['p.mpx#label', 'p.mpx#price', 'p.mpx#qty', 'p.mpx#total']);
    const setup = reads('q.mpx#$component');
    expect(setup.filter(e => e.line === 1).map(e => e.dst).sort()).toEqual(['q.mpx#p', 'q.mpx#total']);
    expect(setup.filter(e => e.src === 'q.mpx#total').map(e => e.dst).sort()).toEqual(['q.mpx#p', 'q.mpx#rate']);
    write('p.mpx', page.replaceAll('total', 'amount'));
    await cg.sync();
    expect(forward()).toEqual(['p.mpx#amount', 'p.mpx#label', 'p.mpx#price', 'p.mpx#qty']);
    expect(reads('p.mpx#price', 'in').map(e => e.src)).toEqual(['p.mpx#amount', 'p.mpx#label', 'p.mpx#$component']);
    expect(cg.mpx({ symbol: 'p.mpx#total' }).candidates).toEqual([]);
    await compare();
  });
}, 30000);

it('intersects node and attribute guards with the script branch and effective tag in each profile', async () => {
  const config = (env: string) => JSON.stringify(['wx', 'ali'].map(mode => ({ mode, env })));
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
  await indexed({
    '.codegraph-mpx.json': config('test'),
    'page.mpx': page,
    'card.mpx': '<template/>',
  }, async (cg, write, compare) => {
    for (const scope of [0, 1]) {
      const target = 'page.mpx#' + (scope ? 'alipay' : 'wechat');
      const kinds = ['binds', 'calls'];
      const forward = cg.mpx({ scope, symbol: 'page.mpx#@tap:0', kinds }).edges!;
      expect(forward).toMatchObject([{ dst: 'page.mpx#open', line: scope + 2 }, { dst: target, line: scope + 9 }]);
      expect(cg.mpx({ scope, symbol: target, kinds, direction: 'in' }).edges).toEqual([...forward].reverse());
      const refs = cg.mpx({ scope, symbol: 'page.mpx#@ref:coupon', kinds: ['ref'] }).edges!;
      expect(refs).toMatchObject([{ dst: scope ? 'card.mpx#$component' : 'page.mpx#$component' }]);
      expect(cg.mpx({ scope, symbol: 'page.mpx#$component', kinds: ['uses'] }).edges).toHaveLength(scope ? 2 : 0);
    }
    expect(cg.mpx({ scope: 0, symbol: 'page.mpx#$component', kinds: ['writes'] }).edges).toMatchObject([{ line: 5 }]);
    expect(cg.mpx({ scope: 0, symbol: 'page.mpx#@ref:invalid' }).candidates).toEqual([]);
    expect(cg.mpx({ scope: 0, diagnostics: true }).diagnostics![0]!.issues).toContainEqual(
      expect.objectContaining({ reason: 'unsupported_platform_tag', path: 'page.mpx', line: 6 }));
    write('.codegraph-mpx.json', config('prod'));
    await cg.sync();
    expect(cg.mpx({ symbol: 'page.mpx#@tap:0' }).candidates).toEqual([]);
    await compare();
  });
}, 30000);

it('keeps named slot arguments and conditional fallbacks scoped to the selected instance', async () => {
  const page = `<template><card><view slot="header" slot-scope="row">{{row.text}} {{title}}</view></card>
<card><view slot="header" wx:if="{{visible}}">{{title}}</view></card></template>
<script>Page({data:{title:'parent',row:1,visible:true}})</script><json>{usingComponents:{card:'./card'}}</json>`;
  await indexed({
    'p.mpx': page,
    'card.mpx': `<template><slot name="header" text="{{title}}">{{title}}</slot></template>
<script>Component({options:{multipleSlots:true},data:{title:'child'}})</script>`,
  }, async (cg, write, compare) => {
    const query = () => cg.mpx({ symbol: 'p.mpx#$component', kinds: ['projects', 'fallback', 'reads'] }).edges!;
    const edges = query();
    const first = edges.find(e => e.kind === 'projects' && e.line === 1)!;
    expect(first).toMatchObject({ slot: 'header', candidate: true });
    expect(edges.filter(e => e.src === first.dst).map(e => e.dst).sort()).toEqual(['card.mpx#title', 'p.mpx#title']);
    expect(edges.filter(e => e.kind === 'fallback')).toMatchObject([{ line: 2, candidate: true }]);
    write('p.mpx', page.replace('{{visible}}', '{{false}}'));
    await cg.sync();
    const changed = query();
    expect(changed.filter(e => e.kind === 'projects')).toHaveLength(1);
    expect(changed.find(e => e.kind === 'fallback')?.candidate).toBeFalsy();
    await compare();
  });
}, 30000);

it('resolves inline and platform scripts only in the active module namespace', async () => {
  const page = `<template><import-sjs name="fmt" from="./money"/>
<wxs module="tax">module.exports.price = function(v){return v}</wxs>
<view>金额 {{fmt.price(1)}} {{tax.price(2)}} {{tax[method](3)}}</view></template>
<script>Page({data:{fmt:0,tax:0},price(){}})</script>`;
  await indexed({
    '.codegraph-mpx.json': '[{"mode":"wx","env":"test"},{"mode":"ali","env":"test"}]',
    'p.mpx': page,
    'money.sjs': 'export default { price(v){ return v } }',
  }, async (cg, write, compare) => {
    const trace = (scope: number) => cg.mpx({ scope, symbol: 'p.mpx#$component', kinds: ['reads', 'wxs_call'] }).edges!;
    expect(trace(0).map(e => e.dst).sort()).toEqual(['p.mpx#@wxs:tax:price', 'p.mpx#fmt']);
    expect(trace(1).map(e => e.dst).sort()).toEqual(['p.mpx#@wxs:fmt:price', 'p.mpx#@wxs:tax:price']);
    write('money.sjs', 'export default { amount(){} }');
    await cg.sync();
    expect(trace(1)).toMatchObject([{ dst: 'p.mpx#@wxs:tax:price' }]);
    write('p.mpx', page + '<wxs module="tax">module.exports.price = function(){}</wxs>');
    await cg.sync();
    expect(trace(1)).toEqual([]);
    await compare();
  });
}, 30000);

it('binds reusable template events to their caller and resolves inline arguments per invocation', async () => {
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
  await indexed({
    'page.mpx': page,
    'other.mpx': page.replace('choose(){}', 'other(){}'),
    'row.wxml': template,
    'footer.wxml': '<button bindconfirm="send(label)"/>',
  }, async (cg, write, compare) => {
    const trace = (symbol: string, kinds: string[], direction: 'in' | 'out' = 'out') =>
      cg.mpx({ symbol, kinds, direction, depth: 5 }).edges!;
    const calls = trace('page.mpx#$component', ['template_call', 'template_event', 'binds']);
    for (const [line, field] of [[2, 'first'], [3, 'second']] as const) {
      const call = calls.find(e => e.kind === 'template_call' && e.line === line)!;
      const event = calls.find(e => e.src === call.dst)!;
      expect(event).toMatchObject({ kind: 'template_event', usage: call.usage, path: 'row.wxml', line: 2 });
      expect(trace(event.dst, ['binds'])).toMatchObject([{ dst: 'page.mpx#choose', usage: call.usage }]);
      expect(trace(event.dst, ['calls'])).toMatchObject([{ dst: 'page.mpx#format' }]);
      const read = trace(event.dst, ['reads']);
      expect(read).toMatchObject([{ dst: 'page.mpx#' + field, path: 'row.wxml', usage: call.usage }]);
      expect(trace('page.mpx#' + field, ['template_call', 'template_event', 'reads'], 'in'))
        .toEqual([read[0], event, call]);
    }
    expect(trace('page.mpx#choose', ['binds'], 'in')).toHaveLength(2);
    expect(trace('page.mpx#unused', ['binds'], 'in')).toEqual([]);
    expect(trace('other.mpx#$component', ['template_call', 'template_event']).filter(e => e.kind === 'template_event')).toEqual([]);
    expect(trace('other.mpx#label', ['reads'], 'in')).toMatchObject([{ path: 'footer.wxml' }]);
    write('row.wxml', template.replace('choose(', 'replace('));
    write('page.mpx', page.replace('<template is="row" data="{{label:first}}"/>', ''));
    await cg.sync();
    expect(trace('page.mpx#choose', ['binds'], 'in')).toEqual([]);
    expect(trace('page.mpx#first', ['reads'], 'in')).toEqual([]);
    expect(trace('page.mpx#replace', ['binds'], 'in')).toMatchObject([{ path: 'row.wxml' }]);
    expect(trace('other.mpx#replace', ['binds'], 'in')).toHaveLength(2);
    await compare();
  });
}, 30000);
