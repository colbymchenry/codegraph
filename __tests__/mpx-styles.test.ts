import { it, expect } from 'vitest';
import { indexed } from './helpers/mpx-indexed';

it('keeps Less imports, variable reads and external classes in their consuming component', async () => {
  const page = '<template><card custom-class="accent"/><card custom-class="{{ value }}"/><view class="ghost"/></template>' +
    '<json>{usingComponents:{card:"./card"}}</json><style scoped lang="less">@import "./theme";</style>';
  await indexed({
    'page.mpx': page,
    'card.mpx': '<template><view class="custom-class accent"/></template>' +
      '<script>Component({externalClasses:["custom-class"]})</script><style>.accent {color:blue}</style>',
    'theme.less': '@tone:red;\n.accent {color:@tone;content:".ghost {color:@tone}"}/* .ghost {} */',
    'theme.css': '.ghost {}',
    'alt.less': '.accent {}',
  }, async (cg, write, compare) => {
    const symbol = 'page.mpx#$component';
    const external = () => cg.mpx({ symbol: 'card.mpx#@external:custom-class', kinds: ['external_class'] });
    const edge = external().edges![0]!;
    expect(external().edges).toHaveLength(1);
    expect(edge.usage).toBeTruthy();
    expect(edge.usage).toEqual(cg.mpx({ symbol, kinds: ['uses'] }).edges?.[0]?.usage);
    expect(cg.mpx({ symbol: edge.dst, direction: 'in', kinds: ['external_class'] }).edges).toEqual([edge]);
    expect(external().nodes).toContainEqual(expect.objectContaining({
      key: edge.dst, name: 'accent', path: 'theme.less', scoped: true, owner: 'page.mpx',
    }));
    expect(cg.mpx({ symbol, kinds: ['style_class'] }).edges).toEqual([]);
    expect(cg.mpx({ symbol: 'card.mpx#$component', kinds: ['style_class'] }).edges).toHaveLength(2);
    const vars = cg.mpx({ symbol, kinds: ['style_var'] });
    expect(vars.edges).toMatchObject([{ line: 2, path: 'theme.less', candidate: true }]);
    expect(vars.nodes).toContainEqual(expect.objectContaining({ name: '@tone', line: 1 }));
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues)
      .toContainEqual(expect.objectContaining({ reason: 'dynamic_external_class' }));
    write('page.mpx', page.replace('./theme', './alt'));
    await cg.sync();
    expect(external().nodes).toContainEqual(expect.objectContaining({ path: 'alt.less' }));
    expect(cg.mpx({ symbol: edge.dst }).candidates).toEqual([]);
    expect(cg.mpx({ symbol, kinds: ['style_var'] }).edges).toEqual([]);
    await compare();
  });
});

it('shares physical resources across owners and stops cycles without creating selectors from escaped names', async () => {
  const page = '<template><view class="box a icon hot foo" style="content:\'var(--c)\'"/></template>' +
    '<style mode="ali">.box{}</style><style src="./theme.css"/>';
  await indexed({
    'a.mpx': page.replace('style src', 'style scoped src'), 'b.mpx': page,
    'theme.css': '@import url("./base.scss"); .box {--c:red;color:var(--c);background:url("./a.png?fallback")}' +
      '.icon\\.hot,.foo\\:bar{} @supports selector(.a) { .other{} } /* @import "./fake.css"; */',
    'fake.css': '.a {background:url("./b.png")}',
    'base.scss': '@require "./theme.css"; $tone:red; .other{color:$tone;content:"url(./b.png)"} @font-face{src:url("./font.woff2")}',
    'a.png': '', 'b.png': '', 'font.woff2': '',
  }, async (cg, write, compare) => {
    for (const file of ['a.mpx', 'b.mpx']) {
      const symbol = file + '#$component';
      const classes = cg.mpx({ symbol, kinds: ['style_class'] });
      expect(classes.edges).toHaveLength(1);
      expect(classes.nodes).toContainEqual(expect.objectContaining({ name: 'box', scoped: file === 'a.mpx', owner: file }));
      const vars = cg.mpx({ symbol, kinds: ['style_var'] });
      expect(vars.edges).toHaveLength(2);
      expect(vars.nodes?.filter(n => n.kind === 'style_var').map(n => n.name).sort()).toEqual(['$tone', '--c']);
    }
    const resources = () => cg.mpx({ symbol: 'a.mpx#$component', kinds: ['style', 'asset'] }).edges!;
    expect(resources()).toHaveLength(5);
    expect(resources()).toContainEqual(expect.objectContaining({ dst: 'a.png#$file', loader: { fallback: true } }));
    expect(resources()).toContainEqual(expect.objectContaining({ dst: 'font.woff2#$file' }));
    expect(cg.mpx({ symbol: 'a.png#$file', direction: 'in', kinds: ['asset'] }).edges).toMatchObject([{ src: 'theme.css#$file' }]);
    write('theme.css', '.box {background:url("./b.png")}');
    await cg.sync();
    expect(resources().map(e => e.dst)).toEqual(['theme.css#$file', 'b.png#$file']);
    expect(cg.mpx({ symbol: 'a.png#$file' }).candidates).toEqual([]);
    await compare();
  });
});

it('limits complete candidate groups per owner', async () => {
  await indexed({
    'a.mpx': '<template>' + '<view class="a"/>'.repeat(40) + '</template><style>' + '.a{}'.repeat(40) + '</style>',
    'b.mpx': '<template><view class="a"/></template><style>.a{}</style>',
  }, async cg => {
    const count = (file: string) => cg.mpx({ symbol: file + '#$component', kinds: ['style_class'], limit: 1500 }).edges?.length;
    expect(count('a.mpx')).toBe(1000);
    expect(cg.mpx({ symbol: 'a.mpx#$component', kinds: ['style_class'] })).toMatchObject({
      truncated: true, reasons: expect.arrayContaining(['limit']),
    });
    expect(count('b.mpx')).toBe(1);
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues.filter((i: {reason: string}) => i.reason === 'style_candidate_limit'))
      .toMatchObject([{ path: 'a.mpx' }]);
  });
});

const vue = (options: string) => 'module.exports={pluginOptions:{mpx:{unocss:{' + options + '}}}}';

it('restricts UnoCSS to active whole tokens and invalidates the previous scan root on sync', async () => {
  const config = vue('scan:{include:["src/**/*"],exclude:["src/omitted/**"]}');
  await indexed({
    'vue.config.js': config,
    'uno.config.ts': "import {defineConfig} from 'unocss'\nexport default defineConfig({shortcuts:{btn:'p',hot:'x',off:'z','bg-':'bad'}})",
    'src/page.mpx': '<template><view class="btn unknown"/>\n<view wx:class="{{{hot:active}}}"/>\n' +
      '<view class="{{active ? \'btn\' : \'off\'}} bg-{{color}}"/><view wx:if="{{false}}" class="btn"/></template>',
    'src/omitted/a.mpx': '<template><view class="btn"/></template>',
    'other/p.mpx': '<template><view class="btn"/></template>',
  }, async (cg, write, compare) => {
    const query = (file: string) => cg.mpx({ symbol: file + '#$component', kinds: ['uno_shortcut'] }).edges!;
    const edges = query('src/page.mpx');
    expect(edges.map(e => e.dst.split(':').pop()).sort()).toEqual(['btn', 'btn', 'hot', 'off']);
    expect(edges).toContainEqual(expect.objectContaining({ candidate: true, line: 2, expression: '{hot:active}' }));
    expect(edges.every(e => e.candidate && e.dst.startsWith('uno.config.ts#@uno:'))).toBe(true);
    expect(cg.mpx({ symbol: 'src/page.mpx#$component', kinds: ['*'] }).edges?.some(e => e.kind === 'uno_shortcut')).toBe(false);
    expect(cg.mpx({ symbol: 'btn' }).candidates).toMatchObject([{ kind: 'uno_shortcut', owner: 'uno.config.ts' }]);
    expect(cg.mpx({ symbol: 'uno.config.ts#@uno:bg-' }).candidates).toEqual([]);
    expect(cg.mpx({ symbol: 'src/omitted/a.mpx#$component' }).candidates).toHaveLength(1);
    expect(query('src/omitted/a.mpx')).toEqual([]);
    expect(query('other/p.mpx')).toEqual([]);
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues)
      .toContainEqual(expect.objectContaining({ reason: 'dynamic_uno_class', line: 3, expression: 'color',
        column: '<view class="{{active ? \'btn\' : \'off\'}} bg-{{'.length }));
    write('vue.config.js', config.replace('src/**/*', 'other/**/*'));
    await cg.sync();
    expect(query('src/page.mpx')).toEqual([]);
    expect(query('other/p.mpx')).toHaveLength(1);
    expect(cg.mpx({ symbol: 'uno.config.ts#@uno:btn', direction: 'in', kinds: ['uno_shortcut'] }).edges)
      .toMatchObject([{ src: 'other/p.mpx#$component' }]);
    await compare();
  });
});

it('uses the physical template and fragment paths, including definitions, without executing scan functions', async () => {
  const config = vue('root:"mini",config:"theme.ts",scan:{include:["**/*.wxml"]}');
  await indexed({
    'vue.config.js': config, 'mini/theme.ts': 'export default {shortcuts:{chip:"mx-1"}}',
    'src/page.mpx': '<template src="../mini/view.wxml"/>',
    'mini/view.wxml': '<view class="chip"/><import src="./row.wxml"/>',
    'mini/row.wxml': '<include src="./row.wxml"/>\n<template name="unused"><view class="chip"/></template>',
  }, async (cg, write, compare) => {
    const query = () => cg.mpx({ symbol: 'mini/theme.ts#@uno:chip', kinds: ['uno_shortcut'], direction: 'in' });
    expect(query().edges).toHaveLength(2);
    expect(query().edges).toContainEqual(expect.objectContaining({
      path: 'mini/view.wxml', root: 'mini', pattern: '**/*.wxml', scanConfig: 'vue.config.js',
    }));
    expect(query().edges).toContainEqual(expect.objectContaining({ src: 'mini/row.wxml#$file', line: 2 }));
    write('vue.config.js', config.replace('include:["**/*.wxml"]', 'exclude:["view.wxml"]'));
    await cg.sync();
    expect(query().edges).toMatchObject([{ src: 'mini/row.wxml#$file', pattern: '', root: 'mini' }]);
    write('vue.config.js', config.replace('["**/*.wxml"]', 'discover()'));
    await cg.sync();
    expect(query().candidates).toEqual([]);
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues)
      .toContainEqual(expect.objectContaining({ reason: 'unresolved_uno_config' }));
    await compare();
  });
});

it('requires the Mpx plugin and keeps duplicate shortcut names local to their packages', async () => {
  const files: Record<string, string> = {};
  for (const dir of ['a', 'b', 'c']) {
    const plugin = dir === 'c' ? 'fake' : '@mpxjs/unocss-plugin';
    files[dir + '/package.json'] = '{}';
    files[dir + '/webpack.config.js'] = 'const U=require("' + plugin + '");module.exports={plugins:[new U()]}';
    files[dir + '/uno.config.js'] = 'module.exports={shortcuts:[{btn:"text-blue"}]}';
    files[dir + '/src/page.mpx'] = '<template><view class="btn"/></template>';
  }
  await indexed(files, async cg => {
    const query = (dir: string) => cg.mpx({ symbol: dir + '/src/page.mpx#$component', kinds: ['uno_shortcut'] }).edges;
    for (const dir of ['a', 'b']) expect(query(dir)).toMatchObject([{ dst: dir + '/uno.config.js#@uno:btn' }]);
    expect(query('c')).toEqual([]);
  });
});
