import { expect, it } from 'vitest';
import { indexed } from './helpers/mpx-indexed';
import { inferBuild } from '../src/mpx/build';
import { analyze } from './helpers/mpx-analysis';

it('updates component aliases on configuration-only edits', async () => {
  const config = `const {defineConfig}=require('@vue/cli-service')
module.exports=defineConfig({
  pluginOptions:{mpx:{plugin:{mode:'ali',env:'prod',defs:{__OFFLINE__:false}}}},
  configureWebpack:{resolve:{alias:{service:'./src'}}}
})`;
  await indexed({
    'vue.config.js': config,
    'src/card.mpx': '<template/>',
    'alternative/card.mpx': '<template/>',
    'page.mpx': "<template><card/></template><json>{usingComponents:{card:'service/card'}}</json>",
  }, async (cg, write, compare) => {
    const component = (file: string) => cg.getNodesInFile(file).find(n => n.kind === 'component')!;
    const targets = () => cg.getCallees(component('page.mpx').id)
      .filter(c => c.edge.kind === 'calls').map(c => c.node.filePath);
    expect(targets()).toEqual(['src/card.mpx']);
    expect(cg.getCallers(component('src/card.mpx').id).filter(c => c.edge.kind === 'calls')).toMatchObject([{ node: { filePath: 'page.mpx' } }]);
    write('vue.config.js', config.replace('./src', './alternative'));
    await cg.sync();
    expect(targets()).toEqual(['alternative/card.mpx']);
    expect(cg.getCallers(component('src/card.mpx').id).filter(c => c.edge.kind === 'calls')).toEqual([]);
    await compare();
  });
});

it('uses static build variables and suppresses calls behind unknown conditions', () => {
  const config = "module.exports={mode:'ali',env:'prod',defs:{__OFFLINE__:false}}";
  const calls = (source: string) => {
    const files = {
      'mpx.config.js': source,
      'api.ts': 'export function load(){}',
      'page.mpx': `<script>
import {createPage} from '@mpxjs/core'
import {load} from './api'
createPage({onLoad(){
 if (__OFFLINE__) this.offline()
 else if (__mpx_mode__ === 'ali' && __mpx_env__ === 'prod') load()
},offline(){}})
</script>`,
    };
    const profile = inferBuild(new Map(Object.entries(files)))![0]!;
    expect(profile).toMatchObject({ mode: 'ali', env: 'prod' });
    return analyze(files, profile).edges.filter(e => e.src === 'page.mpx#onLoad' && e.kind === 'calls');
  };
  expect(calls(config)).toMatchObject([{ dst: 'api.ts#load', line: 6 }]);
  expect(calls(config.replace('false', 'true'))).toMatchObject([{ dst: 'page.mpx#offline' }]);
  expect(calls(config.replace('false', 'process.env.FLAG'))).toEqual([]);
});

it('does not infer a platform from Webpack mode, unverified constructors, rewrites or competing configurations', () => {
  const config = "const P=require('@mpxjs/webpack-plugin');module.exports={mode:'production',plugins:[new P({defs:{__FLAG__:true}})]}";
  const files = new Map([['webpack.config.js', config.replace('true', 'false')], ['sub/package.json', '{}'], ['sub/webpack.config.js', config]]);
  const profile = () => inferBuild(files, { entry: 'sub/page.mpx' })![0]!;
  expect(profile().mode).toBeUndefined();
  expect(profile().defines).toEqual({ __FLAG__: true });
  files.set('sub/webpack.config.js', config.replace('@mpxjs/webpack-plugin', 'other'));
  expect(profile().defines).toBeUndefined();
  files.set('sub/webpack.config.js', config + ';edit(module.exports)');
  expect(profile().defines).toBeUndefined();
  files.set('sub/webpack.config.js', config);
  files.set('sub/vue.config.js', 'module.exports={}');
  expect(profile().defines).toBeUndefined();
});

it('tracks platform aliases while retaining both branches for a shadowing parameter', async () => {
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
  for (const [mode, line] of [['wx', 5], ['ali', 6]] as const) {
    const check = (source: string, expected: number[]) => {
      const { edges } = analyze({ 'page.mpx': source, 'api.ts': 'export function save(){}' }, { mode });
      const calls = edges.filter(e => e.kind === 'calls' && e.dst === 'api.ts#save');
      expect(calls.filter(e => e.src === 'page.mpx#go').map(e => e.line).sort()).toEqual(expected);
      expect(calls.filter(e => e.src === 'page.mpx#shadow')).toHaveLength(2);
    };
    check(page, [line, 7]);
    check(page.replace('const mode=__mpx_mode__', 'const mode=__UNKNOWN__'), [7]);
  }
  await indexed({
    'page.mpx': page,
    'api.ts': 'export function save(){}',
    'mpx.config.js': "module.exports={mode:'wx'}",
    'card.mpx': `<script>
Page({start(){if (__mpx_mode__ === 'ali') this.aliOnly(); else this.wxOnly()},
  aliOnly(){}, wxOnly(){}})
</script>`,
  }, async (cg, write, compare) => {
    const check = (lines: number[], methods: string[]) => {
      const save = cg.getNodesInFile('api.ts').find(n => n.name === 'save')!;
      const calls = (name: string) => cg.getOutgoingEdges(cg.getNodesByName(name)[0]!.id)
        .filter(e => e.kind === 'calls' && e.target === save.id);
      expect(calls('go').map(e => e.line).sort()).toEqual(lines);
      expect(calls('shadow')).toHaveLength(2);
      const start = cg.getNodesByName('start')[0]!;
      expect(cg.getCallees(start.id).filter(c => c.edge.kind === 'calls').map(c => c.node.name)).toEqual(methods);
    };
    check([5, 7], ['wxOnly']);
    write('mpx.config.js', "module.exports={mode:'ali'}");
    await cg.sync();
    check([6, 7], ['aliOnly']);
    write('mpx.config.js');
    await cg.sync();
    check([7], []);
    write('mpx.config.js', "module.exports={mode:'wx'}");
    await cg.sync();
    check([5, 7], ['wxOnly']);
    await compare();
  });
});

it('distinguishes a function receiver from a component instance', async () => {
  const page = `<script>
function helper(){this.save()}
Page({
  save(){},
  other(){helper.call({save(){}})},
  valid(){setTimeout(() => this.save(), 0)}
})
</script>`;
  await indexed({ 'page.mpx': page }, async cg => {
    const target = cg.getNodesInFile('page.mpx').find(n => n.name === 'save' && n.startLine === 4)!;
    expect(cg.getCallers(target.id).filter(c => c.edge.kind === 'calls').map(c => c.node.name)).toEqual(['valid']);
  });
});

it('retains ordinary script calls outside Mpx resolution', async () => {
  const script = `<script>
class Client { send() {} }
const service = new Client()
function local() {}
function run(){
  if (mode === 'ali') local()
  if (__mpx_mode__ === 'wx') service.send()
}
</script>`;
  await indexed({ 'plain.mpx': script, 'mpx.config.js': "module.exports={mode:'wx'}" }, async cg => {
    const run = cg.getNodesByName('run')[0]!;
    const targets = cg.getCallees(run.id).filter(c => c.edge.kind === 'calls').map(c => c.node.name);
    expect(targets.sort()).toEqual(['local', 'send']);
  });
});
