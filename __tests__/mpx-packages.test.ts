import { expect, it } from 'vitest';
import { indexed } from './helpers/mpx-indexed';

it('reads each package’s direct locked runtime and plugin, including a lock-only sync', async () => {
  const pkg = JSON.stringify({ dependencies: { '@mpxjs/core': '^2.8.0' }, devDependencies: { '@mpxjs/webpack-plugin': '^2.8.0' } });
  const lock = (version: string) => `lockfileVersion: '9.0'
importers:
  apps/a:
    dependencies:
      '@mpxjs/core': {version: 2.8.4}
      '@mpxjs/webpack-plugin': {version: 2.8.4}
  apps/b:
    dependencies:
      '@mpxjs/core':
        version: ${version}(peer@1.0.0)
    devDependencies:
      '@mpxjs/webpack-plugin': {version: ${version}}
packages:
  '@mpxjs/core@2.11.0': {}
# ${'x'.repeat(512 * 1024)}`;
  await indexed({
    'pnpm-lock.yaml': lock('2.10.3'),
    'apps/a/app.mpx': '<template/>', 'apps/a/package.json': pkg,
    'apps/b/app.mpx': '<template/>', 'apps/b/package.json': pkg,
    'apps/c/app.mpx': '<template/>', 'apps/c/package.json': pkg,
    'apps/d/app.mpx': '<template/>', 'apps/d/package.json': pkg,
    'apps/d/package-lock.json': JSON.stringify({ packages: {
      'node_modules/@mpxjs/core': { version: '2.10.3' },
      'node_modules/tool/node_modules/@mpxjs/webpack-plugin': { version: '2.10.3' },
    } }),
    'apps/e/app.mpx': '<template/>', 'apps/e/package.json': pkg,
    'apps/e/yarn.lock': `"@mpxjs/core@^2.8.0":
  version "2.10.4"
"@mpxjs/webpack-plugin@^2.8.0":
  version "2.8.3"`,
  }, async (cg, write, compare) => {
    const version = (app: string) => cg.mpx({ symbol: 'apps/' + app + '/package.json#@mpx:versions' }).candidates?.[0]?.versions;
    expect(version('a')?.features29).toBe('legacy');
    expect(version('b')).toMatchObject({ features29: 'eligible',
      packages: { '@mpxjs/core': { status: 'locked', version: '2.10.3' } } });
    expect(version('c')?.features29).toBe('unknown');
    expect(version('d')).toMatchObject({ features29: 'unknown', packages: {
      '@mpxjs/core': { status: 'locked', version: '2.10.3' }, '@mpxjs/webpack-plugin': { status: 'unknown' },
    } });
    expect(version('e')).toMatchObject({ features29: 'unknown', packages: {
      '@mpxjs/core': { version: '2.10.4' }, '@mpxjs/webpack-plugin': { version: '2.8.3' },
    } });
    const trace = cg.mpx({ symbol: 'apps/b/package.json#@mpx:versions' }).candidates![0]!.traceKey;
    write('pnpm-lock.yaml', lock('2.8.6'));
    await cg.sync();
    expect(version('b')?.features29).toBe('legacy');
    expect(() => cg.mpx({ symbol: trace })).toThrow(/Stale/);
    await compare();
    write('pnpm-lock.yaml', lock('3.0.0'));
    await cg.sync();
    expect(version('a')?.packages['@mpxjs/core']?.version).toBe('2.8.4');
    expect(version('b')).toMatchObject({ features29: 'unknown', packages: { '@mpxjs/core': { status: 'conflict' } } });
    await compare();
  });
});

it('separates script paths from workspace exports and drops conflicting aliases', async () => {
  const paths = (target: string) => JSON.stringify({ compilerOptions: { paths: { 'ui/*': [target + '/*'] } } });
  const entry = 'packages/app/app.mpx';
  await indexed({
    'package.json': '{"workspaces":["packages/*"]}',
    'packages/app/package.json': '{"dependencies":{"ui":"workspace:^1.2.0","remote":"^2"}}',
    'packages/app/tsconfig.json': paths('a'),
    'packages/app/a/card.ts': 'export function openCard() {}',
    'packages/app/b/card.ts': 'export function openCard() {}',
    'packages/app/remote/card.mpx': '<template/>',
    [entry]: `<template><Card/><Missing/></template>
      <script>import {openCard} from 'ui/card';Page({tap(){openCard()}})</script>
      <json>{usingComponents:{Card:'ui/card',Missing:'remote/card'}}</json>`,
  }, async (cg, write, compare) => {
    const calls = () => cg.mpx({ symbol: entry + '#tap' }).edges?.map(e => e.dst);
    const uses = () => cg.mpx({ symbol: entry + '#$component', kinds: ['uses'] }).edges?.map(e => e.dst);
    expect(calls()).toEqual(['packages/app/a/card.ts#openCard']);
    expect(uses()).toEqual([]);
    const incoming = (folder: string) => cg.mpx({ symbol: 'packages/app/' + folder + '/card.ts#openCard',
      direction: 'in', kinds: ['calls'] }).edges;
    expect(incoming('a')).toMatchObject([{ src: entry + '#tap', line: 2 }]);
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues).toContainEqual(
      expect.objectContaining({ reason: 'missing_snapshot', request: 'remote/card', external: true }));
    const previous = cg.mpx({ symbol: entry + '#tap' }).candidates![0]!.traceKey;
    write('packages/app/tsconfig.json', paths('b'));
    await cg.sync();
    expect(calls()).toEqual(['packages/app/b/card.ts#openCard']);
    expect(incoming('a')).toEqual([]);
    expect(incoming('b')).toMatchObject([{ src: entry + '#tap', line: 2 }]);
    await compare();
    expect(() => cg.mpx({ symbol: previous })).toThrow(/Stale/);
    write('packages/ui/package.json', '{"name":"ui","version":"1.3.1","exports":{"./*":{"default":"./src/*.mpx"}}}');
    write('packages/ui/src/card.mpx', '<template/>');
    await cg.sync();
    const card = 'packages/ui/src/card.mpx#$component';
    expect(uses()).toEqual([card]);
    expect(cg.mpx({ symbol: card, direction: 'in', kinds: ['uses'] }).edges).toMatchObject([{ src: entry + '#$component' }]);
    expect(calls()).toEqual(['packages/app/b/card.ts#openCard']);
    await compare();
    write('packages/app/webpack.config.js', "module.exports={resolve:{alias:{ui:'./a'}}}");
    await cg.sync();
    expect(calls()).toEqual([]);
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues).toContainEqual(expect.objectContaining({ reason: 'conflicting_alias' }));
    await compare();
  });
});

it('requires compatible snapshot versions and confirmed export conditions and npm roots', async () => {
  const setup = (conditions: string) => `module.exports={
    configureWebpack:{resolve:{conditionNames:${conditions}}},
    pluginOptions:{mpx:{plugin:{miniNpmPackages:['badge']}}}}`;
  await indexed({
    '.codegraph-mpx.json': JSON.stringify([{ mode: 'wx', env: 'test', dependencySnapshots: { card: 'deps/card', badge: 'deps/badge' } }]),
    'package.json': '{"dependencies":{"card":"~1.2.0","badge":"1.0.0"}}',
    'app.mpx': '<template><Card/><Badge/></template><json>{usingComponents:{Card:"card",Badge:"badge/icon"}}</json>',
    'deps/card/package.json': '{"name":"card","version":"1.2.8","exports":{"custom":"./custom.mpx","default":"./fallback.mpx"}}',
    'deps/card/custom.mpx': '<template/>', 'deps/card/fallback.mpx': '<template/>',
    'deps/badge/package.json': '{"name":"badge","version":"1.0.0"}',
    'deps/badge/miniprogram_dist/icon.mpx': '<template/>',
    'vue.config.js': setup("['custom']"),
  }, async (cg, write, compare) => {
    const uses = () => cg.mpx({ symbol: 'app.mpx#$component', kinds: ['uses'] }).edges?.map(e => e.dst).sort();
    expect(uses()).toEqual(['deps/badge/miniprogram_dist/icon.mpx#$component', 'deps/card/custom.mpx#$component']);
    write('vue.config.js', setup('dynamic()'));
    write('deps/badge/package.json', '{"name":"badge","version":"2.0.0"}');
    await cg.sync();
    expect(uses()).toEqual([]);
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues.map((d: { reason: string }) => d.reason))
      .toEqual(expect.arrayContaining(['version_mismatch', 'unresolved_package_export']));
    await compare();
  });
});

it('checks pnpm overrides and dynamic native npm directories across snapshot boundaries', async () => {
  const host = (override: string) => JSON.stringify({ packageManager: 'pnpm@10.25.0',
    dependencies: { a: '1.0.0', b: '2.0.0' }, pnpm: { overrides: { b: override } } });
  const config = (list: string) => `const list=${list}
module.exports={pluginOptions:{mpx:{plugin:{miniNpmPackages:list}}}}`;
  await indexed({
    '.codegraph-mpx.json': JSON.stringify([{ mode: 'wx', env: 'test', dependencySnapshots: { a: 'deps/a', b: 'deps/b' } }]),
    'package.json': host('$b'),
    'app.mpx': "<template><outer/></template><json>{usingComponents:{outer:'a/view'}}</json>",
    'deps/a/package.json': '{"name":"a","version":"1.0.0","devDependencies":{"b":"1.0.0"}}',
    'deps/a/vue.config.js': config("['b']"),
    'deps/a/view.mpx': "<template><inner/></template><json>{usingComponents:{inner:'b/view'}}</json>",
    'deps/b/package.json': '{"name":"b","version":"2.0.0"}',
    'deps/b/view.mpx': '<template/>',
    'deps/b/miniprogram_dist/view.mpx': '<template/>',
  }, async (cg, write, compare) => {
    const uses = () => cg.mpx({ symbol: 'deps/a/view.mpx#$component', kinds: ['uses'] }).edges;
    expect(uses()).toMatchObject([{ dst: 'deps/b/miniprogram_dist/view.mpx#$component', line: 1 }]);
    write('deps/a/vue.config.js', config("[];list.push('b')"));
    await cg.sync();
    expect(uses()).toEqual([]);
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues).toContainEqual(
      expect.objectContaining({ reason: 'dynamic_npm_directory' }));
    write('deps/a/vue.config.js', config("['b']"));
    write('package.json', host('1.0.0'));
    await cg.sync();
    expect(uses()).toEqual([]);
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues).toContainEqual(
      expect.objectContaining({ reason: 'version_mismatch' }));
    await compare();
  });
});

it('requires the native npm script, template and JSON in the same package', async () => {
  await indexed({
    '.codegraph-mpx.json': JSON.stringify([{ mode: 'wx', env: 'test', dependencySnapshots: { ui: 'deps/ui' } }]),
    'package.json': '{"dependencies":{"ui":"1.0.0"}}',
    'app.mpx': "<template><card/></template><json>{usingComponents:{card:'ui/card'}}</json>",
    'deps/ui/package.json': '{"name":"ui","version":"1.0.0","miniprogram":"./mini"}',
    'deps/ui/card.mpx': '<template/>',
    'deps/ui/mini/card/index.js': 'Component({})',
    'deps/ui/mini/card/index.json': '{"component":true}',
    'deps/ui/mini/card/index.wxml': '<view/>',
  }, async (cg, write, compare) => {
    const uses = () => cg.mpx({ symbol: 'app.mpx#$component', kinds: ['uses'] }).edges;
    const dst = 'deps/ui/mini/card/index.js#$component';
    expect(uses()).toMatchObject([{ dst, line: 1 }]);
    expect(cg.mpx({ symbol: dst, direction: 'in', kinds: ['uses'] }).edges).toMatchObject([{ src: 'app.mpx#$component' }]);
    write('deps/ui/mini/card/index.wxml');
    await cg.sync();
    expect(uses()).toEqual([]);
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues).toContainEqual(
      expect.objectContaining({ path: 'deps/ui/mini/card/index.js', reason: 'incomplete_native_group' }));
    await compare();
  });
});
