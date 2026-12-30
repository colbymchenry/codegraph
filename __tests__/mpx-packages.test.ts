import { expect, it } from 'vitest';
import { analyze } from './helpers/mpx-analysis';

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
