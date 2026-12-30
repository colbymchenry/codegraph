import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { analyze } from './helpers/mpx-analysis';
import { indexed } from './helpers/mpx-indexed';

it('keeps explicitly excluded build inputs out of component resolution and watching', async () => {
  const config = 'build/webpack.base.conf.js';
  const utils = 'excluded/build/utils.js';
  const output = 'build/output.js';
  const { __emitWatchEventForTests } = await import('../src/sync/watcher');
  await indexed({
    'codegraph.json': JSON.stringify({ exclude: ['excluded/' + config] }),
    'package.json': '{}',
    'excluded/package.json': '{}',
    [config]: "module.exports={resolve:{alias:{service:'./src'}}}",
    ['excluded/' + config]: "module.exports={resolve:{alias:{service:'./private'}}}",
    [utils]: 'module.exports={}',
    [output]: 'export const generated = 0',
    'src/card.mpx': '<template/>',
    'excluded/private/card.mpx': '<template/>',
    'page.mpx': '<template><card/></template><json>{usingComponents:{card:"service/card"}}</json>',
    'excluded/page.mpx': '<template><card/></template><json>{usingComponents:{card:"service/card"}}</json>',
  }, async cg => {
    const calls = (file: string) => cg.getCallees(cg.getNodesInFile(file).find(n => n.kind === 'component')!.id)
      .filter(c => c.edge.kind === 'calls').map(c => c.node.filePath);
    expect(calls('page.mpx')).toEqual(['src/card.mpx']);
    expect(calls('excluded/page.mpx')).toEqual([]);
    expect(cg.watch({ inertForTests: true, debounceMs: 10000 })).toBe(true);
    try {
      await cg.waitUntilWatcherReady();
      for (const file of [config, 'excluded/' + config, output, utils]) __emitWatchEventForTests(cg.getProjectRoot(), file);
      expect(cg.getPendingFiles().map(p => p.path).sort()).toEqual([config, utils]);
    } finally { cg.unwatch(); }
  });
});

it('keeps an included external template visible across Git, filesystem and scoped scans', async () => {
  await indexed({
    '.gitignore': 'templates/\n',
    'codegraph.json': JSON.stringify({ include: ['templates/**'] }),
    'p.mpx': '<template src="./templates/p.wxml"/><script>Page({save(){}})</script>',
    'templates/p.wxml': '<button bindtap="save"/>',
  }, async (cg, _write, compare) => {
    const callers = () => cg.getCallers(cg.getNodesByName('save')[0]!.id).map(c => c.node.filePath);
    expect(callers()).toEqual(['p.mpx']);
    execFileSync('git', ['init', '-q'], { cwd: cg.getProjectRoot() });
    await cg.indexFiles(['p.mpx']);
    expect(callers()).toEqual(['p.mpx']);
    await cg.sync();
    expect(callers()).toEqual(['p.mpx']);
    await compare();
  });
});

it('separates script paths from workspace exports and drops conflicting aliases', () => {
  const paths = (target: string) => JSON.stringify({ compilerOptions: { paths: { 'ui/*': [target + '/*'] } } });
  const entry = 'packages/app/app.mpx';
  const files = {
    'package.json': '{"workspaces":["packages/*"]}',
    'packages/app/package.json': '{"dependencies":{"ui":"workspace:^1.2.0","remote":"^2"}}',
    'packages/app/tsconfig.json': paths('a'),
    'packages/app/a/card.ts': 'export function openCard() {}',
    'packages/app/b/card.ts': 'export function openCard() {}',
    'packages/app/remote/card.mpx': '<template/>',
    [entry]: `<template><Card/><Missing/></template>
      <script>import {openCard} from 'ui/card';Page({tap(){openCard()}})</script>
      <json>{usingComponents:{Card:'ui/card',Missing:'remote/card'}}</json>`,
  };
  const first = analyze(files);
  expect(first.edges.filter(e => e.kind === 'calls')).toMatchObject([{ src: entry + '#tap', dst: 'packages/app/a/card.ts#openCard', line: 2 }]);
  expect(first.edges.some(e => e.kind === 'uses')).toBe(false);
  expect(first.diagnostics).toContainEqual(expect.objectContaining({ reason: 'unknown_workspace_target', request: 'remote/card' }));

  const workspace = {
    ...files,
    'packages/app/tsconfig.json': paths('b'),
    'packages/ui/package.json': '{"name":"ui","version":"1.3.1","exports":{"./*":{"default":"./src/*.mpx"}}}',
    'packages/ui/src/card.mpx': '<template/>',
  };
  const resolved = analyze(workspace);
  expect(resolved.edges.filter(e => e.kind === 'uses')).toMatchObject([
    { src: entry + '#$component', dst: 'packages/ui/src/card.mpx#$component' },
  ]);
  expect(resolved.edges.filter(e => e.kind === 'calls')).toMatchObject([{ src: entry + '#tap', dst: 'packages/app/b/card.ts#openCard', line: 2 }]);
  const conflict = analyze({ ...workspace, 'packages/app/webpack.config.js': "module.exports={resolve:{alias:{ui:'./a'}}}" });
  expect(conflict.edges.some(e => e.kind === 'calls')).toBe(false);
  expect(conflict.diagnostics).toContainEqual(expect.objectContaining({ reason: 'conflicting_alias' }));
});

it('requires compatible workspace versions and confirmed export conditions and npm roots', () => {
  const setup = (conditions: string) => `module.exports={
    configureWebpack:{resolve:{conditionNames:${conditions}}},
    pluginOptions:{mpx:{plugin:{miniNpmPackages:['badge']}}}}`;
  const files = {
    'package.json': '{"workspaces":["deps/*"],"dependencies":{"card":"~1.2.0","badge":"1.0.0"}}',
    'app.mpx': '<template><Card/><Badge/></template><json>{usingComponents:{Card:"card",Badge:"badge/icon"}}</json>',
    'deps/card/package.json': '{"name":"card","version":"1.2.8","exports":{"custom":"./custom.mpx","default":"./fallback.mpx"}}',
    'deps/card/custom.mpx': '<template/>', 'deps/card/fallback.mpx': '<template/>',
    'deps/badge/package.json': '{"name":"badge","version":"1.0.0"}',
    'deps/badge/miniprogram_dist/icon.mpx': '<template/>',
    'vue.config.js': setup("['custom']"),
  };
  expect(analyze(files).edges.filter(e => e.kind === 'uses').map(e => e.dst).sort()).toEqual([
    'deps/badge/miniprogram_dist/icon.mpx#$component', 'deps/card/custom.mpx#$component',
  ]);
  files['vue.config.js'] = setup('dynamic()');
  files['deps/badge/package.json'] = '{"name":"badge","version":"2.0.0"}';
  const changed = analyze(files);
  expect(changed.edges.some(e => e.kind === 'uses')).toBe(false);
  expect(changed.diagnostics.map(d => d.reason)).toEqual(expect.arrayContaining(['version_mismatch', 'unresolved_package_export']));
});

it('rejects dynamic native npm directories in a workspace dependency', () => {
  const config = (list: string) => `const list=${list}
module.exports={pluginOptions:{mpx:{plugin:{miniNpmPackages:list}}}}`;
  const files = {
    'package.json': '{"workspaces":["deps/*"],"dependencies":{"a":"1.0.0"}}',
    'app.mpx': "<template><outer/></template><json>{usingComponents:{outer:'a/view'}}</json>",
    'deps/a/package.json': '{"name":"a","version":"1.0.0","dependencies":{"b":"2.0.0"}}',
    'deps/a/vue.config.js': config("['b']"),
    'deps/a/view.mpx': "<template><inner/></template><json>{usingComponents:{inner:'b/view'}}</json>",
    'deps/b/package.json': '{"name":"b","version":"2.0.0"}',
    'deps/b/view.mpx': '<template/>',
    'deps/b/miniprogram_dist/view.mpx': '<template/>',
  };
  const origin = 'deps/a/view.mpx#$component';
  expect(analyze(files).edges.filter(e => e.kind === 'uses' && e.src === origin))
    .toMatchObject([{ dst: 'deps/b/miniprogram_dist/view.mpx#$component', line: 1 }]);
  files['deps/a/vue.config.js'] = config("[];list.push('b')");
  const changed = analyze(files);
  expect(changed.edges.some(e => e.kind === 'uses' && e.src === origin)).toBe(false);
  expect(changed.diagnostics).toContainEqual(expect.objectContaining({ reason: 'dynamic_npm_directory' }));
});

it('requires the native npm script, template and JSON in the same package', () => {
  const files = {
    'package.json': '{"workspaces":["deps/*"],"dependencies":{"ui":"1.0.0"}}',
    'app.mpx': "<template><card/></template><json>{usingComponents:{card:'ui/card'}}</json>",
    'deps/ui/package.json': '{"name":"ui","version":"1.0.0","miniprogram":"./mini"}',
    'deps/ui/card.mpx': '<template/>',
    'deps/ui/mini/card/index.js': 'Component({})',
    'deps/ui/mini/card/index.json': '{"component":true}',
    'deps/ui/mini/card/index.wxml': '<view/>',
  };
  expect(analyze(files, { mode: 'wx' }).edges.filter(e => e.kind === 'uses')).toMatchObject([
    { src: 'app.mpx#$component', dst: 'deps/ui/mini/card/index.js#$component', line: 1 },
  ]);
  const incomplete: Record<string, string> = { ...files };
  delete incomplete['deps/ui/mini/card/index.wxml'];
  const changed = analyze(incomplete, { mode: 'wx' });
  expect(changed.edges.some(e => e.kind === 'uses')).toBe(false);
  expect(changed.diagnostics).toContainEqual(expect.objectContaining({
    path: 'app.mpx', reason: 'unresolved_component',
  }));
});

it('links a scoped file dependency from its declaring package and rechecks the target manifest on sync', async () => {
  const page = 'example/pages/picker.mpx';
  const component = 'packages/ui/src/picker/index.mpx';
  const manifest = 'packages/ui/package.json';
  const ui = '{"name":"@demo/ui"}';
  await indexed({
    'example/package.json': '{"dependencies":{"@demo/ui":"file:../packages/ui"}}',
    [page]: '<template><city-picker/></template><json>{usingComponents:{"city-picker":"@demo/ui/src/picker/index"}}</json>',
    [manifest]: ui,
    [component]: '<template/>',
    'other/ui/package.json': ui,
    'other/ui/src/picker/index.mpx': '<template/>',
  }, async (cg, write, compare) => {
    const owner = cg.getNodesInFile(page).find(n => n.kind === 'component')!;
    const target = cg.getNodesInFile(component).find(n => n.kind === 'component')!;
    const calls = () => cg.getOutgoingEdgesFrom([owner.id], ['calls']);
    expect(calls()).toMatchObject([{ target: target.id }]);
    expect(cg.getCallers(target.id).map(c => c.node.filePath)).toContain(page);

    write(manifest, '{"name":"@demo/other"}');
    await cg.sync();
    expect(calls()).toEqual([]);
    await compare();

    write(manifest, ui);
    await cg.sync();
    expect(calls()).toMatchObject([{ target: target.id }]);
    await compare();
  });
});

it('rejects unsafe or conflicting file dependencies without falling back to a relative component', () => {
  const files = {
    'app/package.json': JSON.stringify({
      dependencies: { ui: 'file:../ui', outside: 'file:../../outside', absolute: 'file:/absolute' },
      devDependencies: { ui: 'file:../other' },
    }),
    'app/home.mpx': `<template><card/><notice/><panel/></template>
      <json>{usingComponents:{card:"ui/card",notice:"outside/card",panel:"absolute/card"}}</json>`,
    'ui/package.json': '{"name":"ui"}',
    'ui/card.mpx': '<template/>',
    'other/package.json': '{"name":"ui"}',
    'other/card.mpx': '<template/>',
    'app/ui/card.mpx': '<template/>',
    'app/outside/card.mpx': '<template/>',
    'app/absolute/package.json': '{"name":"absolute"}',
    'app/absolute/card.mpx': '<template/>',
  };
  const { edges, diagnostics } = analyze(files);
  expect(edges.some(e => e.kind === 'uses')).toBe(false);
  expect(diagnostics).toEqual(expect.arrayContaining([
    expect.objectContaining({ reason: 'conflicting_dependency', request: 'ui/card' }),
    expect.objectContaining({ reason: 'invalid_package_path', request: 'outside/card' }),
    expect.objectContaining({ reason: 'invalid_package_path', request: 'absolute/card' }),
  ]));
});
