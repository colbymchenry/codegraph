import { expect, it } from 'vitest';
import { describeSynthesizedHop } from '../src/graph/synthesized-hop';
import { indexed } from './helpers/mpx-indexed';
import { analyze } from './helpers/mpx-analysis';

it('chooses native templates by source platform and rejects unconfigured conflicts', () => {
  const files = {
    'app.mpx': '<json>{pages:["./local","./other"]}</json>',
    'local.js': 'Page({open(){}})', 'local.json': '{}', 'local.wxml': '<button bindtap="open"/>',
    'local.axml': '<view/>', 'other.js': 'Page({})', 'other.json': '{}', 'other.axml': '<view/>',
  };
  const source = analyze(files, { mode: 'ali', srcMode: 'wx' });
  expect(source.units.get('local.js')?.templatePath).toBe('local.wxml');
  expect(source.units.get('other.js')?.templatePath).toBeUndefined();
  const unknown = analyze(files);
  expect(unknown.units.get('local.js')?.templatePath).toBeUndefined();
  expect(unknown.units.get('other.js')?.templatePath).toBe('other.axml');
});

it('connects a native intermediary to inline child and parent events only with its required template', () => {
  const files: Record<string, string> = {
    'page.mpx': '<template><teacher bind:done="submit"/></template><script>Page({submit(){}})</script><json>{usingComponents:{teacher:"./teacher"}}</json>',
    'teacher.js': "Component({methods:{forward(){this.triggerEvent('done')}}})",
    'teacher.json': '{component:true,usingComponents:{child:"./child"}}',
    'teacher.wxml': '\n<child bind:ok="forward"/>',
    'child.mpx': '<template><button bindtap="fire"/></template><script>Component({methods:{fire(){this.triggerEvent("ok")}}})</script>',
  };
  const project = analyze(files, { mode: 'wx' });
  expect(project.edges.filter(e => e.kind === 'emits').map(e => e.src).sort()).toEqual(['child.mpx#fire', 'teacher.js#forward']);
  expect(project.edges).toContainEqual(expect.objectContaining({ kind: 'listens', path: 'teacher.wxml', line: 2 }));
  delete files['teacher.wxml'];
  const broken = analyze(files, { mode: 'wx' });
  expect(broken.edges.some(e => e.kind === 'emits')).toBe(false);
});

it('follows the mixed event path both ways and switches native dialects', async () => {
  await indexed({
    'mpx.config.js': "module.exports={mode:'wx'}",
    'page.mpx': '<template><teacher bind:done="submit"/></template><script>Page({submit(){}})</script><json>{usingComponents:{teacher:"./teacher"}}</json>',
    'teacher.js': "Component({methods:{forward(){this.triggerEvent('done')}}})",
    'teacher.json': '{component:true,usingComponents:{child:"./child"}}',
    'teacher.wxml': '\n<child bind:ok="forward"/>',
    'teacher.ttml': '<button bindtap="forward"/>',
    'child.mpx': '<template><button bindtap="fire"/></template><script>Component({methods:{fire(){this.triggerEvent("ok")}}})</script>',
  }, async (cg, write, compare) => {
    const forward = () => cg.getNodesByName('forward').find(n => n.filePath === 'teacher.js')!;
    const fire = cg.getNodesByName('fire')[0]!;
    const submit = cg.getNodesByName('submit')[0]!;
    const callers = () => cg.getCallers(submit.id, 2).map(c => c.node.id);
    expect(cg.getCallees(fire.id, 2).map(c => c.node.id)).toContain(submit.id);
    expect(callers()).toContain(fire.id);
    expect(cg.getCallers(forward().id)).toContainEqual(expect.objectContaining({
      node: fire, edge: expect.objectContaining({ metadata: expect.objectContaining({ registeredAt: 'teacher.wxml:2' }) }),
    }));
    write('mpx.config.js', "module.exports={mode:'tt'}");
    await cg.sync();
    expect(callers()).not.toContain(fire.id);
    expect(cg.getCallers(forward().id).some(c => c.edge.metadata?.sourceFile === 'teacher.ttml')).toBe(true);
    await compare();
  });
});

it('applies local factories in order and drops overwritten registrations', async () => {
  const make = "module.exports=()=>({usingComponents:{...{x:'./first'}, x:'./last'}})";
  await indexed({
    'app.mpx': '<template><x/><y/></template><script name="json">const make=require("./make");module.exports=make()</script>',
    'direct.mpx': '<template><x/><y/></template><script name="json">module.exports=require("./make")()</script>',
    'make.js': make, 'first.mpx': '<template/>', 'last.mpx': '<template/>',
  }, async (cg, write, compare) => {
    const check = (file: string, registration?: string) => {
      const component = cg.getNodesInFile(file + '.mpx').find(n => n.kind === 'component')!;
      const edges = cg.getIncomingEdges(component.id);
      const references = edges.filter(e => e.kind === 'references').map(e => cg.getNode(e.source)!);
      expect(references).toMatchObject(registration ? [{ filePath: 'make.js', name: registration }] : []);
      const callers = edges.filter(e => e.kind === 'calls').map(e => cg.getNode(e.source)!.filePath).sort();
      expect(callers).toEqual(registration ? ['app.mpx', 'direct.mpx'] : []);
    };
    check('last', 'x');
    check('first');
    write('make.js', make.replace("x:'./last'", "x:'./last', ...unknown, y:'./first'"));
    await cg.sync();
    check('first', 'y');
    check('last');
    await compare();
  });
});

it('refuses unknown mutations and keeps explicit keys following partial spreads', () => {
  const config = (source: string) => analyze({
    'app.mpx': '<script name="json">' + source + '</script>', 'page.mpx': '<template/>',
  });
  const known = config("const extra={...unknown, after:'./page'};module.exports={usingComponents:{before:'./page', ...extra}}");
  expect([...known.units.get('app.mpx')!.components.keys()]).toEqual(['after']);
  for (const stmt of ['mutate(cfg)', 'flag ? Object.assign(cfg,{pages:[]}) : {}', 'if(flag)cfg.pages=[]']) {
    const unknown = config("const cfg={pages:['./page']};" + stmt + ";module.exports=cfg");
    expect(unknown.edges.some(e => e.kind === 'routes_to')).toBe(false);
    expect(unknown.diagnostics.some(d => d.reason === 'partial_config')).toBe(true);
  }
});

it('isolates dual package mounts and their routes after a root change', () => {
  const app = `<json>{pages:['./home'],usingComponents:{card:'./global'},
    packages:['./pkg/app?root=a&independent=true','./pkg/app?root=b'],
    preloadRule:{home:{network:'all',packages:['a']}}}</json>`;
  for (const root of ['b', 'c']) {
    const { edges } = analyze({
      'app.mpx': app.replace('root=b', 'root=' + root), 'home.mpx': '<template/>', 'global.mpx': '<template/>',
      'pkg/app.mpx': '<json>{pages:["./detail","./next"]}</json>',
      'pkg/detail.mpx': '<template><card/></template><script>Page({go(){wx.navigateTo({url:"./next"})}})</script>',
      'pkg/next.mpx': '<template/>',
    }, { entry: 'app.mpx', mode: 'wx' });
    const ordinary = 'pkg/detail.mpx?mpx-root=' + root;
    expect(edges.filter(e => e.src === 'app.mpx#/home' && e.kind === 'routes_to')).toMatchObject([
      { dst: 'home.mpx#$component', path: 'app.mpx' },
    ]);
    expect(edges.filter(e => e.kind === 'uses' && e.dst === 'global.mpx#$component'))
      .toMatchObject([{ src: ordinary + '#$component' }]);
    for (const [name, mount] of [['pkg/detail.mpx', 'a'], [ordinary, root]] as const) {
      expect(edges.filter(e => e.src === name + '#go' && e.kind === 'navigates'))
        .toMatchObject([{ route: '/' + mount + '/next', path: 'pkg/detail.mpx' }]);
    }
  }
});

it('annotates loading alternatives at uses, preserving local overrides and independent pages', () => {
  const page = '<template><hello/></template>\n<json>{componentPlaceholder:{hello:"loading"}}</json>';
  const usage = (source: string, owner: string) => analyze({
    'app.mpx': `<json>{pages:['page','override'],subPackages:[{root:'sub',independent:true,pages:['home']}],
      usingComponents:{hello:'./hello?root=pkg',loading:'./loading'}}</json>`,
    'page.mpx': source, 'sub/home.mpx': page, 'hello.mpx': '<template/>', 'loading.mpx': '<template/>', 'local.mpx': '<template/>',
    'override.mpx': '<template><hello/></template><json>{usingComponents:{hello:"./local"}}</json>',
  }, { entry: 'app.mpx', mode: 'wx' }).edges.filter(e => e.src === owner + '.mpx#$component' && e.kind === 'uses');
  expect(usage(page, 'page')).toMatchObject([{ dst: 'hello.mpx#$component', condition: 'loaded', asyncRoot: 'pkg',
    placeholder: { tag: 'loading', condition: 'loading', dst: 'loading.mpx#$component', path: 'page.mpx', line: 2 } }]);
  expect(usage(page, 'sub/home')).toEqual([]);
  const local = usage(page, 'override');
  expect(local).toMatchObject([{ dst: 'local.mpx#$component' }]);
  expect(local[0]!.condition).toBeUndefined();
  expect(local[0]!.placeholder).toBeUndefined();
  const fallback = usage(page.replace('loading', 'view'), 'page');
  expect(fallback).toMatchObject([{ placeholder: { tag: 'view', condition: 'loading' } }]);
  expect(fallback[0]!.placeholder?.dst).toBeUndefined();
});

it('handles unresolvable and unsupported loading alternatives conservatively', () => {
  const files = {
    'page.mpx': '<template><card/></template><json>{usingComponents:{card:"./card?root=sub"},componentPlaceholder:{card:"absent"}}</json>',
    'card.mpx': '<template/>',
  };
  const wx = analyze(files, { mode: 'wx' });
  expect(wx.diagnostics.some(d => d.reason === 'unresolved_placeholder')).toBe(true);
  const swan = analyze(files, { mode: 'swan' });
  expect(swan.edges.find(e => e.kind === 'uses')?.placeholder).toBeUndefined();
});

it('references the registration that supplied the tag across local overrides', async () => {
  const page = '<template><card/></template>';
  await indexed({
    'app.mpx': '<json>{pages:["page"],usingComponents:{card:"./card"}}</json>',
    'page.mpx': page, 'card.mpx': '<template/>',
  }, async (cg, write, compare) => {
    const users = (file: string) => {
      const registration = cg.getNodesInFile(file).find(n => n.kind === 'property' && n.name === 'card')!;
      return cg.getCallers(registration.id).filter(c => c.edge.kind === 'references').map(c => c.node.filePath);
    };
    expect(users('app.mpx')).toEqual(['page.mpx']);
    write('page.mpx', page + '<json>{usingComponents:{card:"./card"}}</json>');
    await cg.sync();
    expect(users('app.mpx')).toEqual([]);
    expect(users('page.mpx')).toEqual(['page.mpx']);
    write('page.mpx', page);
    await cg.sync();
    expect(users('app.mpx')).toEqual(['page.mpx']);
    await compare();
  });
});

it('references only the selected loading alternative and calls the loaded component', async () => {
  const page = '<template><hello/></template>\n<json>{componentPlaceholder:{hello:"loading"}}</json>';
  await indexed({
    'mpx.config.js': 'module.exports={mode:"wx"}',
    'app.mpx': '<json>{pages:["page"],usingComponents:{hello:"./hello?root=pkg",loading:"./loading"}}</json>',
    'page.mpx': page, 'hello.mpx': '<template/>', 'loading.mpx': '<template/>',
  }, async (cg, write, compare) => {
    const uses = () => cg.getCallees(cg.getNodesInFile('page.mpx').find(n => n.kind === 'component')!.id)
      .filter(c => c.node.kind === 'component');
    const components = uses();
    expect(components).toHaveLength(2);
    const loaded = components.find(c => c.node.name === 'hello')?.edge;
    const loading = components.find(c => c.node.name === 'loading')?.edge;
    expect(loaded).toMatchObject({
      kind: 'calls', metadata: { via: 'uses', asyncRoot: 'pkg', condition: 'loaded' },
    });
    expect(describeSynthesizedHop(loaded)?.summary).toContain('once loaded');
    expect(loading).toMatchObject({
      kind: 'references', metadata: { via: 'placeholder', condition: 'loading', registeredAt: 'page.mpx:2' },
    });
    expect(describeSynthesizedHop(loading)?.summary).toContain('while loading');
    write('page.mpx', page.replace('loading', 'view'));
    await cg.sync();
    expect(uses().map(c => c.node.name)).toEqual(['hello']);
    await compare();
  });
});
