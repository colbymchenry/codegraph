import { expect, it } from 'vitest';
import { indexed } from './helpers/mpx-indexed';
import { inferBuild } from '../src/mpx/build';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

it('rebuilds CLI aliases and platform conditions on config-only edits, respecting explicit overrides', async () => {
  const config = `const {defineConfig}=require('@vue/cli-service')
module.exports=defineConfig({
  pluginOptions:{mpx:{plugin:{mode:'ali',env:'prod',defs:{__OFFLINE__:false}}}},
  configureWebpack:{resolve:{alias:{service:'./src'}}}
})`;
  await indexed({
    'vue.config.js': config,
    'src/api.ts': 'export function load(){}',
    'alternative/api.ts': 'export function load(){}',
    'page.mpx': `<script>
import {createPage} from '@mpxjs/core'
import {load} from 'service/api'
createPage({onLoad(){
 if (__OFFLINE__) this.offline()
 else if (__mpx_mode__ === 'ali' && __mpx_env__ === 'prod') load()
},offline(){}})
</script>`,
  }, async (cg, write, compare) => {
    const query = () => cg.mpx({ symbol: 'page.mpx#onLoad' });
    const first = query();
    expect(first.profiles[0]?.profile).toMatchObject({ mode: 'ali', env: 'prod', build: {
      config: 'vue.config.js', sources: { mode: 'inferred', env: 'inferred', defines: { __OFFLINE__: 'inferred' } },
    } });
    expect(first.edges).toMatchObject([{ dst: 'src/api.ts#load', line: 6 }]);
    expect(cg.mpx({ symbol: 'src/api.ts#load', direction: 'in' }).edges).toEqual(first.edges);
    write('vue.config.js', config.replace('./src', './alternative'));
    await cg.sync();
    expect(query().edges).toMatchObject([{ dst: 'alternative/api.ts#load' }]);
    expect(cg.mpx({ symbol: 'src/api.ts#load', direction: 'in' }).edges).toEqual([]);
    await compare();
    write('vue.config.js', config.replace('false', 'true'));
    await cg.sync();
    expect(() => cg.mpx({ symbol: first.candidates![0]!.traceKey })).toThrow(/Stale/);
    expect(query().edges).toMatchObject([{ dst: 'page.mpx#offline' }]);
    write('vue.config.js', config.replace('false', 'process.env.FLAG'));
    await cg.sync();
    expect(query().edges).toEqual([]);
    expect(query().profiles[0]?.profile.build?.missingDefines).toEqual(['__OFFLINE__']);
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues).toContainEqual(expect.objectContaining({
      reason: 'unknown_build_condition', path: 'page.mpx', line: 5,
    }));
    write('vue.config.js', config);
    write('.codegraph-mpx.json', '[{"mode":"wx","env":"test","defines":{"__OFFLINE__":true}}]');
    await cg.sync();
    expect(query().edges).toMatchObject([{ dst: 'page.mpx#offline' }]);
    expect(query().profiles[0]?.profile.build?.sources).toEqual({
      mode: 'explicit', env: 'explicit', defines: { __OFFLINE__: 'explicit' },
    });
    await compare();
  });
});

it('does not infer a platform from Webpack mode, unverified constructors, rewrites or competing configurations', async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['javascript']);
  const config = "const P=require('@mpxjs/webpack-plugin');module.exports={mode:'production',plugins:[new P({defs:{__FLAG__:true}})]}";
  const files = new Map([['webpack.config.js', config.replace('true', 'false')], ['sub/package.json', '{}'], ['sub/webpack.config.js', config]]);
  const profile = () => inferBuild(files, { entry: 'sub/page.mpx' })![0]!;
  expect(profile()).toMatchObject({ mode: 'wx', defines: { __FLAG__: true }, build: {
    config: 'sub/webpack.config.js', sources: { mode: 'fallback', env: 'fallback' },
  } });
  files.set('sub/webpack.config.js', config.replace('@mpxjs/webpack-plugin', 'other'));
  expect(profile().defines).toBeUndefined();
  files.set('sub/webpack.config.js', config + ';edit(module.exports)');
  expect(profile().build?.unresolved).toBe(true);
  expect(profile().defines).toBeUndefined();
  files.set('sub/vue.config.js', 'module.exports={}');
  expect(profile().build?.conflicts).toHaveLength(2);
  expect(profile().defines).toBeUndefined();
});

it('tracks platform aliases in both directions while retaining both branches for a shadowing parameter', async () => {
  const page = `<script setup>
import {save} from './api'
const mode=__mpx_mode__
function go(){
 if(mode==='wx') save()
 if(mode==='ali') save()
 save()
}
function shadow(mode){if(mode==='wx') save(); else save()}
defineExpose({go,shadow})
</script>`;
  await indexed({
    '.codegraph-mpx.json': '[{"mode":"wx","env":"test"},{"mode":"ali","env":"test"}]',
    'api.ts': 'export function save(){}',
    'page.mpx': page,
  }, async (cg, write, compare) => {
    for (const scope of [0, 1]) {
      const forward = cg.mpx({ scope, symbol: 'page.mpx#go' }).edges;
      const reverse = cg.mpx({ scope, symbol: 'api.ts#save', direction: 'in' }).edges;
      expect(forward?.map(e => e.line).sort()).toEqual([5 + scope, 7]);
      expect(reverse?.filter(e => e.src === 'page.mpx#go')).toEqual(forward);
      expect(reverse?.filter(e => e.src === 'page.mpx#shadow')).toHaveLength(2);
    }
    write('page.mpx', page.replace('const mode=__mpx_mode__', 'const mode=__UNKNOWN__'));
    await cg.sync();
    for (const scope of [0, 1]) {
      expect(cg.mpx({ scope, symbol: 'page.mpx#go' }).edges?.map(e => e.line)).toEqual([7]);
      expect(cg.mpx({ scope, symbol: 'page.mpx#shadow' }).edges).toHaveLength(2);
    }
    await compare();
  });
});

it('isolates SSR prefetch from client mounts, and rejects uncertain webpack-merge context', async () => {
  const client = `import Client from 'vue-server-renderer/client-plugin'
export default {entry:'./app.mpx',plugins:[new Client()]}`;
  const server = `const SSR=require('vue-server-renderer/server-plugin')
const merge=require('webpack-merge')
const base={}
module.exports=merge(base,{entry:'./app.mpx',plugins:[new SSR()]})`;
  await indexed({
    'webpack.config.js': "const Mpx=require('@mpxjs/webpack-plugin');module.exports={plugins:[new Mpx({mode:'web'})]}",
    'build/webpack.client.config.js': client,
    'webpack.server.config.js': server,
    'app.mpx': `<json>{pages:['./home']}</json><script>import {createApp} from '@mpxjs/core'
createApp({onAppInit(){},onSSRAppCreated(){}})</script>`,
    'other.mpx': `<script>import {createApp} from '@mpxjs/core'
createApp({onAppInit(){}})</script>`,
    'home.mpx': `<script>import {createPage,onServerPrefetch as prefetch,onMounted} from '@mpxjs/core'
function load(){}
createPage({serverPrefetch(){load()},setup(){prefetch(()=>load());onMounted(()=>load())}})</script>`,
  }, async (cg, write, compare) => {
    const hooks = (file: string, role: string) => cg.mpx({ symbol: file + '.mpx#@web:' + role + ':main',
      kinds: ['render_hook'] }).edges?.map(e => e.dst).sort();
    const expected = ['app.mpx#onAppInit', 'app.mpx#onSSRAppCreated', 'home.mpx#onServerPrefetch', 'home.mpx#serverPrefetch'];
    expect(hooks('app', 'server')).toEqual(expected);
    expect(hooks('app', 'client')).toEqual(['app.mpx#onAppInit', 'home.mpx#onMounted']);
    write('build/webpack.client.config.js', client.replace('./app.mpx', './other.mpx'));
    await cg.sync();
    expect(hooks('other', 'client')).toEqual(['other.mpx#onAppInit']);
    expect(hooks('app', 'server')).toEqual(expected);
    await compare();
    write('webpack.server.config.js', server.replace('base={}', "base={context:'/elsewhere'}"));
    await cg.sync();
    expect(hooks('app', 'server')).toBeUndefined();
    expect(cg.mpx({ diagnostics: true }).diagnostics?.[0]?.issues).toContainEqual(expect.objectContaining({ reason: 'unresolved_web_entry' }));
    await compare();
  });
});
