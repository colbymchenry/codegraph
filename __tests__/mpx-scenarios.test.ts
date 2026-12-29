import { expect, it } from 'vitest';
import { indexed } from './helpers/mpx-indexed';

it('isolates Jest evidence, applies setup in suite order and suppresses mocked mounts after sync', async () => {
  const spec = `import sim from '@mpxjs/miniprogram-simulate'
let id
beforeAll(()=>{id=sim.loadMpx('./card.mpx')})
it('mounted',()=>{
 const c=sim.render(id)
 c.attach(root)
 expect(c.dom).toBe('private-value')
})
it('shadow',sim=>{const c=sim.render(id);c.attach(root)})
beforeEach(()=>{id=sim.loadMpx('./other.mpx')})`;
  await indexed({ 'card.mpx': '<template/>', 'other.mpx': '<template/>', 'card.spec.ts': spec }, async (cg, write, compare) => {
    const symbol = 'other.mpx#$component';
    const kinds = ['test_reference', 'test_render', 'test_mount', 'test_assert', 'test_mock'];
    const query = () => cg.mpx({ symbol, direction: 'in', kinds });
    expect(cg.mpx({ symbol: 'mounted', kinds: ['*'] }).candidates).toEqual([]);
    expect(cg.mpx({ symbol, direction: 'in', kinds: ['*'] }).edges).toEqual([]);
    expect(query().edges?.map(e => e.kind).sort()).toEqual(['test_assert', 'test_mount', 'test_reference', 'test_render']);
    expect(JSON.stringify(query())).not.toContain('private-value');
    expect(cg.mpx({ symbol: 'mounted', kinds: ['test_mount'] }).edges)
      .toMatchObject([{ kind: 'test_mount', dst: symbol, candidate: true }]);
    write('card.spec.ts', spec.replace('./other.mpx', './card.mpx'));
    await cg.sync();
    expect(query().edges).toEqual([]);
    expect(cg.mpx({ symbol: 'card.mpx#$component', direction: 'in', kinds: ['test_mount'] }).edges)
      .toMatchObject([{ src: 'card.spec.ts#mounted' }]);
    await compare();
    write('card.spec.ts', spec + "\njest.mock('./other.mpx')");
    await cg.sync();
    expect(query().edges?.map(e => e.kind).sort()).toEqual(['test_mock', 'test_reference']);
    await compare();
  });
});

it('matches a unique E2E selector in its active page and invalidates stale or ambiguous targets', async () => {
  const spec = `import auto from '@mpxjs/e2e'
describe('home',()=>{
 let mp,page
 beforeAll(async()=>{mp=await auto.launch({});page=await mp.reLaunch('/home?token=private')})
 it('press',async()=>{const button=await page.$('#go');await button.tap()})
 it('stale',async()=>{const el=await page.$('#go');await mp.navigateBack();await el.tap()})
})`;
  const page = (extra = '') => '<template><button id="go" bindtap="submit"/>' + extra + '</template><script>Page({submit(){}})</script>';
  await indexed({ 'app.mpx': "<json>{pages:['./home','./other']}</json>", 'home.mpx': page(),
    'other.mpx': page(), 'home.e2e.ts': spec }, async (cg, write, compare) => {
    const query = (file: string) => cg.mpx({ symbol: file + '.mpx#@tap:0', kinds: ['e2e_event'], direction: 'in' });
    expect(query('home').edges).toMatchObject([{ src: 'home.e2e.ts#press', candidate: true, route: 'home', action: 'tap', selector: '#go' }]);
    expect(JSON.stringify(query('home'))).not.toContain('private');
    write('home.e2e.ts', spec.replace('/home?', '/other?'));
    await cg.sync();
    expect(query('home').edges).toEqual([]);
    expect(query('other').edges).toHaveLength(1);
    await compare();
    write('other.mpx', page('<view id="go"/>'));
    await cg.sync();
    expect(query('other').edges).toEqual([]);
    await compare();
  });
});

it('pairs local documents with distinct web-view containers, retaining dynamic listeners after channel changes', async () => {
  const html = '<script type="module" src="./sender.js"></script>';
  const script = `import bridge from '@mpxjs/webview-bridge'
function shadow(bridge){bridge.postMessage({})}
function notify(){bridge.postMessage({data:{type:'private'}})}`;
  await indexed({ 'a.html': html, 'b.html': html, 'sender.js': script, 'page.mpx': `<template>
<web-view src="./a.html" bindmessage="first"/>
<web-view src="./b.html" bindmessage="second"/>
<web-view src="{{url}}" bindmessage="third"/>
<web-view src="https://outside.invalid/a.html" bindmessage="fourth"/>
</template><script>Page({first(){},second(){},third(){},fourth(){}})</script>` }, async (cg, write, compare) => {
    const query = (symbol: string) => cg.mpx({ symbol, direction: 'in', kinds: ['bridges', 'binds'] });
    const sends = (symbol: string) => query(symbol).edges?.filter(e => e.kind === 'bridges');
    expect(sends('first')).toMatchObject([{ document: 'a.html', deferred: true, path: 'sender.js', line: 3 }]);
    expect(sends('second')).toMatchObject([{ document: 'b.html' }]);
    expect(sends('first')![0]!.container).not.toEqual(sends('second')![0]!.container);
    expect(sends('third')).toEqual([]);
    expect(sends('fourth')).toEqual([]);
    expect(query('fourth').nodes?.some(n => n.bridgeSource === 'external')).toBe(true);
    expect(query('third').nodes?.some(n => n.bridgeSource === 'dynamic')).toBe(true);
    expect(JSON.stringify(query('first'))).not.toContain('private');
    write('a.html');
    await cg.sync();
    expect(sends('first')).toEqual([]);
    expect(query('first').nodes?.some(n => n.bridgeSource === 'unresolved')).toBe(true);
    expect(sends('second')).toHaveLength(1);
    write('a.html', html);
    write('sender.js', script.replaceAll('bridge.postMessage', 'bridge.invoke'));
    await cg.sync();
    expect(sends('first')).toEqual([]);
    expect(sends('second')).toEqual([]);
    await compare();
  });
});

it('pairs explicit host implementations only on the matching platform and ignores overwritten channels', async () => {
  await indexed({
    '.codegraph-mpx.json': '[{"mode":"web","env":"test"},{"mode":"wx","env":"test"}]',
    'app.mpx': `<json>{pages:['./page']}</json><script>
import mpx from '@mpxjs/core'
mpx.config.webConfig.webviewConfig = { apiImplementations: { ready(){}, stale(){} } }
mpx.config.webConfig.webviewConfig.apiImplementations.stale = null
</script>`,
    'page.mpx': '<template><web-view src="./local.html"/></template>',
    'local.html': `<script type="module">import bridge from '@mpxjs/webview-bridge'
bridge.invoke('ready')
bridge.invoke('stale')</script>`,
  }, async cg => {
    const query = (scope: number, name: string) => cg.mpx({ symbol: 'app.mpx#@bridge_handler:' + name, scope, direction: 'in', kinds: ['bridges'] });
    expect(query(0, 'ready').edges).toMatchObject([{ page: 'page.mpx', channel: 'ready', path: 'local.html' }]);
    expect(query(0, 'stale').candidates).toEqual([]);
    expect(query(1, 'ready').candidates).toEqual([]);
  });
});

it('scopes component selectors to a unique compiled component and excludes SDK mocks and non-WeChat profiles', async () => {
  const spec = `import auto from '@mpxjs/e2e'
it('save item',async()=>{
 const mp=await auto.connect({})
 const page=await mp.reLaunch('/pages/home')
 const button=await page.$('save','components/form-123')
 await button.tap()
})`;
  const outputs = JSON.stringify({ outputPathMap: { 'page.mpx': 'pages/home', 'form.mpx': 'components/form-123' } });
  await indexed({
    '.codegraph-mpx.json': '[{"mode":"wx","env":"test"},{"mode":"ali","env":"test"}]',
    'app.mpx': '<json>{pages:["./page"]}</json>',
    'page.mpx': '<template><form-card/></template><json>{usingComponents:{"form-card":"./form"}}</json>',
    'form.mpx': '<template><button class="save" bindtap="save"/></template><script>Component({methods:{save(){}}})</script>',
    'outputMap.json': outputs, 'flow.spec.ts': spec,
  }, async (cg, write, compare) => {
    const query = (scope: number) => cg.mpx({ symbol: 'form.mpx#@tap:0', direction: 'in', kinds: ['e2e_event'], scope });
    expect(query(0).edges).toMatchObject([{ src: 'flow.spec.ts#save item', selector: '.save', candidate: true }]);
    expect(query(1).edges).toEqual([]);
    write('outputMap.json', outputs.replace('form-123', 'form-234'));
    await cg.sync();
    expect(query(0).edges).toEqual([]);
    write('outputMap.json', outputs);
    write('flow.spec.ts', spec + "\njest.mock('@mpxjs/e2e')");
    await cg.sync();
    expect(query(0).edges).toEqual([]);
    await compare();
  });
});

it('pairs only native messages with the matching platform protocol and invalidates changed HTML', async () => {
  const html = `<script>
wx.miniProgram.postMessage({data:{type:'other'}})
window.parent.postMessage({type:'postMessage'}, '*')
window.ReactNativeWebView.postMessage(JSON.stringify({type:'postMessage'}))
window.ReactNativeWebView.postMessage(JSON.stringify({data:{type:'postMessage'}}))
window.parent.postMessage({clientUid:2,type:'postMessage'}, '*')
function hidden(wx){wx.miniProgram.postMessage({})}
</script>`;
  await indexed({
    '.codegraph-mpx.json': JSON.stringify(['wx', 'web', 'android'].map(mode => ({ mode, env: 'test' }))),
    'package.json': '{}',
    'local.html': html,
    'page.mpx': '<template><web-view src="/local.html" bindmessage="receive"/></template><script>Page({receive(){}})</script>',
  }, async (cg, write, compare) => {
    const query = (scope: number) => cg.mpx({ scope, symbol: 'page.mpx#@message:0', direction: 'in', kinds: ['bridges'] });
    for (const scope of [0, 1, 2]) {
      expect(query(scope).edges).toMatchObject([{ channel: 'postMessage', path: 'local.html', line: 2 + scope }]);
    }
    write('local.html', html.replace("type:'postMessage'", "type:'changed'"));
    await cg.sync();
    expect(query(1).edges).toEqual([]);
    expect(query(0).edges).toHaveLength(1);
    expect(query(2).edges).toHaveLength(1);
    await compare();
  });
});
