import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { resetKernelForTests, tryKernelExtract } from '../src/extraction/kernel';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { QueryBuilder } from '../src/db/queries';
import { pythonRootFingerprint, resolveImportPath } from '../src/resolution/import-resolver';
import type { ResolutionContext } from '../src/resolution/types';

const nativeKernel = fs.existsSync(path.join(__dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'));
const oldKernel = process.env.CODEGRAPH_KERNEL;
const oldLanguages = process.env.CODEGRAPH_KERNEL_LANGS;
const directories: string[] = [];
const graphs: CodeGraph[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const graph of graphs.splice(0)) graph.close();
  for (const root of directories.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  if (oldKernel === undefined) delete process.env.CODEGRAPH_KERNEL;
  else process.env.CODEGRAPH_KERNEL = oldKernel;
  if (oldLanguages === undefined) delete process.env.CODEGRAPH_KERNEL_LANGS;
  else process.env.CODEGRAPH_KERNEL_LANGS = oldLanguages;
  resetKernelForTests();
});

function write(root: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

async function project(files: Record<string, string>): Promise<{ root: string; graph: CodeGraph }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-mirrors-'));
  directories.push(root);
  write(root, files);
  const graph = await CodeGraph.init(root, { index: true });
  graphs.push(graph);
  return { root, graph };
}

function targets(graph: CodeGraph, file: string, source: string, kind: 'imports' | 'calls'): string[] {
  const node = graph.getNodesInFile(file).find((n) => n.name === source);
  expect(node, `${source} in ${file}`).toBeDefined();
  return graph.getOutgoingEdges(node!.id)
    .filter((edge) => edge.kind === kind)
    .map((edge) => graph.getNode(edge.target)!)
    .map((target) => `${target.name}@${target.filePath.replace(/\\/g, '/')}`)
    .sort();
}

function mirror(host: string): Record<string, string> {
  return {
    [`hosts/${host}/usr/local/lib/xui-service-probes/service_policy.py`]: `def check():\n    return '${host}'\n`,
    [`hosts/${host}/usr/local/sbin/rank.py`]: `def commit():\n    return '${host}'\n`,
    [`hosts/${host}/usr/local/sbin/watch.py`]: `import sys, importlib.util, runpy
sys.path.insert(0, '/usr/local/lib/xui-service-probes')
import service_policy as policy
spec = importlib.util.spec_from_file_location('rank', '/usr/local/sbin/rank.py')
rank = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rank)

def check_policy():
    return policy.check()

def commit_rank():
    return rank.commit()

def run_rank():
    return runpy.run_path('/usr/local/sbin/rank.py')
`,
  };
}

describe.each(['wasm', 'native'])('mirrored Python paths (%s)', (backend) => {
  it.skipIf(backend === 'native' && !nativeKernel)('does not follow a loader receiver rebound by an import', async () => {
      if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
      else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
      resetKernelForTests();
      const base = 'hosts/ru01/usr/local/sbin';
      const load = [
        "spec = importlib.util.spec_from_file_location('rank', '/usr/local/sbin/rank.py')",
        'rank = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(rank)',
      ];
      const global = (binding: string) => ['import importlib.util', ...load, binding, 'def use():', '    return rank.commit()', ''].join('\n');
      const local = (binding: string) => ['def use():', '    import importlib.util', ...load.map((s) => '    ' + s), ...binding.split('\n').map((s) => '    ' + s), '    return rank.commit()', ''].join('\n');
      const sources: Record<string, string> = {
        global_from: global('from external import rank'),
        global_alias: global('import external as rank'),
        global_dotted: global('import rank.other'),
        global_star: global('from external import *'),
        global_multiline: global('from external import (\n    item as rank,\n)'),
        local_from: local('from external import rank'),
              local_multiline: local('from external import (\n    item as rank,\n)'),
              local_conditional: local('if condition: from external import rank'),
        local_alias: local('import external as rank'),
        global_declaration: ['import importlib.util', ...load, 'def use():', '    global rank', '    from external import rank', '    return rank.commit()', ''].join('\n'),
        valid: ['import importlib.util', 'from external import rank', ...load, 'from external import spec', 'def unrelated():', '    from external import rank', 'def use():', '    return rank.commit()', ''].join('\n'),
              valid_local: ['def use():', '    import importlib.util', '    from external import rank', ...load.map((s) => '    ' + s), '    def unrelated():', '        from external import rank', '    return rank.commit()', ''].join('\n'),
              global_parent: ['import importlib.util', ...load, 'def outer():', '    global rank', '    def use():', '        return rank.commit()', '    from external import rank', '    return use()', ''].join('\n'),
      };
      const files: Record<string, string> = { [base + '/rank.py']: 'def commit():\n    return 1\n' };
      for (const [name, content] of Object.entries(sources)) files[base + '/' + name + '.py'] = content;
      const { graph } = await project(files);
      for (const name of Object.keys(sources).filter((name) => !name.startsWith('valid'))) {
        expect(targets(graph, base + '/' + name + '.py', 'use', 'calls'), name).toEqual([]);
      }
      expect(targets(graph, base + '/valid.py', 'use', 'calls')).toEqual(['commit@' + base + '/rank.py']);
            expect(targets(graph, base + '/valid_local.py', 'use', 'calls')).toEqual(['commit@' + base + '/rank.py']);
    });
  
    it.skipIf(backend === 'native' && !nativeKernel)('keeps relative imports distinct from absolute imports around a path prepend', async () => {
        if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
        else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
        resetKernelForTests();
        const pkg = 'hosts/ru01/usr/local/sbin/pkg';
        const file = pkg + '/check.py';
        const relative = pkg + '/feature.py';
        const injected = 'hosts/ru01/usr/local/lib/ext/feature.py';
        const source = (preloadAbsolute: boolean) => [
          'import sys',
          'from .feature import helper',
          ...(preloadAbsolute ? ['import feature as early'] : []),
          "sys.path.insert(0, '/usr/local/lib/ext')",
          'import feature as chosen',
          'def use_relative():',
          '    return helper()',
          'def use_absolute():',
          '    return chosen.run()',
          '',
        ].join('\n');
        const { root, graph } = await project({
          [pkg + '/__init__.py']: '',
          [pkg + '/pyproject.toml']: '[project]\nname = "pkg"\n',
          [relative]: 'def helper():\n    return 1\n\ndef run():\n    return 2\n',
          [injected]: 'def run():\n    return 3\n',
          [file]: source(false),
        });
        expect(targets(graph, file, 'use_relative', 'calls')).toEqual(['helper@' + relative]);
        expect(targets(graph, file, 'use_absolute', 'calls')).toEqual(['run@' + injected]);
    
        write(root, { [file]: source(true) });
        await graph.sync();
        expect(targets(graph, file, 'use_relative', 'calls')).toEqual(['helper@' + relative]);
        expect(targets(graph, file, 'use_absolute', 'calls')).toEqual(['run@' + relative]);
        await graph.indexAll();
        expect(targets(graph, file, 'use_absolute', 'calls')).toEqual(['run@' + relative]);
    
        write(root, { [file]: source(false) });
        await graph.sync();
        expect(targets(graph, file, 'use_relative', 'calls')).toEqual(['helper@' + relative]);
        expect(targets(graph, file, 'use_absolute', 'calls')).toEqual(['run@' + injected]);
        await graph.indexAll();
        expect(targets(graph, file, 'use_absolute', 'calls')).toEqual(['run@' + injected]);
      });
    
      it.skipIf(backend === 'native' && !nativeKernel)('rechecks an unchanged importer when an empty path root appears', async () => { if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
      else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
      resetKernelForTests();
      const file = 'hosts/ru01/usr/local/sbin/check.py';
      const added = 'hosts/ru01/usr/local/lib/new/unrelated.py';
      const { root, graph } = await project({
        'other/pyproject.toml': '[project]\nname = "other"\n',
        'other/feature.py': 'def run():\n    return 1\n',
        [file]: ['import sys', "sys.path.insert(0, '/usr/local/lib/new')", 'import feature', 'def use():', '    return feature.run()', ''].join('\n'),
      });
      expect(targets(graph, file, 'use', 'calls')).toEqual([]);
      write(root, { [added]: 'value = 1\n' });
      await graph.sync();
      expect(targets(graph, file, 'use', 'calls')).toEqual(['run@other/feature.py']);
      await graph.indexAll();
      expect(targets(graph, file, 'use', 'calls')).toEqual(['run@other/feature.py']);
      fs.rmSync(path.join(root, added));
      await graph.sync();
      expect(targets(graph, file, 'use', 'calls')).toEqual([]); });
  
    it.skipIf(backend === 'native' && !nativeKernel)('rechecks same-named package descendants when a path root shadows them', async () => {
        if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
        else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
        resetKernelForTests();
        const base = 'hosts/ru01/usr/local/lib/ext';
        const source = 'hosts/ru01/usr/local/sbin/check.py';
        const { root, graph } = await project({
          [base + '/__init__.py']: '',
          [base + '/unrelated.py']: 'value = 1\n',
          'other/pyproject.toml': '[project]\nname = "other"\n',
          'other/feature/__init__.py': '',
          'other/feature/child.py': 'def run():\n    return 1\n',
          [source]: ['import sys', "sys.path.insert(0, '/usr/local/lib/ext')", 'import feature.child as feature', 'def use():', '    return feature.run()', ''].join('\n'),
        });
        expect(targets(graph, source, 'use', 'calls')).toEqual(['run@other/feature/child.py']);
        const reopened = vi.spyOn(QueryBuilder.prototype, 'getResolutionEdgesTouchingFiles');
        write(root, { [base + '/feature/__init__.py']: '' });
        await graph.sync();
        expect(reopened.mock.calls.filter(([language]) => language === 'python').flatMap(([, files]) => files)).toContain('other/feature/child.py');
        expect(targets(graph, source, 'use', 'calls')).toEqual([]);
        await graph.indexAll();
        expect(targets(graph, source, 'use', 'calls')).toEqual([]);
      });
    
      it.skipIf(backend === 'native' && !nativeKernel)('reopens only packages related to a new initializer', async () => { if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
      else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
      resetKernelForTests();
      const file = 'main.py';
      const { root, graph } = await project({
        'pkg/__init__.py': '',
        'pkg/feature.py': 'def call():\n    return 1\n',
        'pkg/feature/child.py': 'value = 1\n',
        'other/__init__.py': 'def keep():\n    return 2\n',
        [file]: ['import pkg.feature as feature', 'import other', 'def affected():', '    return feature.call()', 'def unchanged():', '    return other.keep()', ''].join('\n'),
      });
      expect(targets(graph, file, 'affected', 'calls')).toEqual(['call@pkg/feature.py']);
      expect(targets(graph, file, 'unchanged', 'calls')).toEqual(['keep@other/__init__.py']);
      const reopened = vi.spyOn(QueryBuilder.prototype, 'getResolutionEdgesTouchingFiles');
      write(root, { 'pkg/feature/__init__.py': 'def call():\n    return 3\n' });
      await graph.sync();
      const scopes = reopened.mock.calls.filter(([language]) => language === 'python');
      expect(scopes.length).toBeGreaterThan(0);
      const targetsOpened = scopes.flatMap(([, files]) => files);
      expect(targetsOpened).toContain('pkg/feature.py');
      expect(targetsOpened).not.toContain('other/__init__.py');
      expect(targets(graph, file, 'affected', 'calls')).toEqual(['call@pkg/feature/__init__.py']);
      expect(targets(graph, file, 'unchanged', 'calls')).toEqual(['keep@other/__init__.py']);
      await graph.indexAll();
      expect(targets(graph, file, 'affected', 'calls')).toEqual(['call@pkg/feature/__init__.py']);
      expect(targets(graph, file, 'unchanged', 'calls')).toEqual(['keep@other/__init__.py']); });
  
    it.skipIf(backend === 'native' && !nativeKernel)('links each host only to its own indexed modules', async () => { if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
    resetKernelForTests();
    const { graph } = await project({ ...mirror('ru00'), ...mirror('ru01') });
    for (const host of ['ru00', 'ru01']) {
      const base = `hosts/${host}/usr/local`;
      const source = `${base}/sbin/watch.py`;
      expect(targets(graph, source, 'check_policy', 'calls')).toEqual([`check@${base}/lib/xui-service-probes/service_policy.py`]);
      expect(targets(graph, source, 'watch.py', 'imports')).toContain(`service_policy.py@${base}/lib/xui-service-probes/service_policy.py`);
      expect(targets(graph, source, 'spec', 'imports')).toEqual([`rank.py@${base}/sbin/rank.py`]);
      expect(targets(graph, source, 'commit_rank', 'calls')).toEqual([`commit@${base}/sbin/rank.py`]);
      expect(targets(graph, source, 'run_rank', 'imports')).toEqual([`rank.py@${base}/sbin/rank.py`]);
    } });

  it.skipIf(backend === 'native' && !nativeKernel)('does not guess external, relative, dynamic, shadowed or ambiguous paths', async () => {
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
    resetKernelForTests();
    const prefix = 'hosts/ru01/usr/local/sbin';
    const { graph } = await project({
      ...mirror('ru00'), ...mirror('ru01'),
      [`${prefix}/negative.py`]: `import importlib.util, runpy
from pathlib import Path

def relative():
    return runpy.run_path('rank.py')

def external():
    return runpy.run_path('/outside/rank.py')

def dynamic(p):
    return runpy.run_path(p)

def computed():
    return runpy.run_path(str(Path(__file__).with_name('x.py')))

def computed_variable(script):
    return runpy.run_path(str(script), run_name='__main__')

def shadowed(importlib):
    return importlib.util.spec_from_file_location('x', '/usr/local/sbin/rank.py')
`,
      [`${prefix}/x.py`]: 'value = 1\n',
      'work/usr/local/lib/feature.py': 'def run():\n    return 1\n',
      'work/usr/local/nested/usr/local/lib/feature.py': 'def run():\n    return 2\n',
      'work/usr/local/nested/usr/local/sbin/ambiguous.py': `import sys
sys.path.insert(0, '/usr/local/lib')
import feature

def use():
    return feature.run()
`,
      [`${prefix}/late.py`]: `import sys
import service_policy as policy
sys.path.insert(0, '/usr/local/lib/xui-service-probes')

def use():
    return policy.check()
`,
    });
    for (const name of ['relative', 'external', 'dynamic', 'computed', 'computed_variable', 'shadowed']) {
      expect(targets(graph, `${prefix}/negative.py`, name, 'imports')).toEqual([]);
    }
    expect(targets(graph, 'work/usr/local/nested/usr/local/sbin/ambiguous.py', 'use', 'calls')).toEqual([]);
    expect(targets(graph, `${prefix}/late.py`, 'use', 'calls')).toEqual([]);
  });

  it.skipIf(backend === 'native' && !nativeKernel)('resolves semicolon loader chains only for literal paths', async () => {
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
    resetKernelForTests();
    const base = 'hosts/ru01/usr/local/sbin';
    const target = base + '/rank.py';
    const source = (location: string) => [
      'import os, importlib.util',
      `spec = importlib.util.spec_from_file_location('rank', ${location})`,
      'rank = importlib.util.module_from_spec(spec); spec.loader.exec_module(rank)',
      'def use():',
      '    return rank.commit()',
      '',
    ].join('\n');
    const dynamic = base + '/dynamic.py';
    const literal = base + '/literal.py';
    const { graph } = await project({
      [target]: 'def commit():\n    return 1\n',
      [dynamic]: source("os.environ.get('SERVICE_WATCH_RANK','/usr/local/sbin/rank.py')"),
      [literal]: source("'/usr/local/sbin/rank.py'"),
    });
    expect(targets(graph, dynamic, 'spec', 'imports')).toEqual([]);
    expect(targets(graph, dynamic, 'use', 'calls')).toEqual([]);
    expect(targets(graph, literal, 'spec', 'imports')).toEqual(['rank.py@' + target]);
    expect(targets(graph, literal, 'use', 'calls')).toEqual(['commit@' + target]);
  });

  it.skipIf(backend === 'native' && !nativeKernel)('loads keyword paths only when the module really executes', async () => {
      if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
      else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
      resetKernelForTests();
      const base = 'hosts/ru01/usr/local/sbin';
      const file = base + '/keyword.py';
      const { graph } = await project({
        [base + '/rank.py']: 'def commit():\n    return 1\n',
        [file]: [
          'import importlib.util, runpy',
          "spec = importlib.util.spec_from_file_location('rank', location='/usr/local/sbin/rank.py')",
          'rank = importlib.util.module_from_spec(spec)',
          'spec.loader.exec_module(rank)',
          "other_spec = importlib.util.spec_from_file_location('other', '/usr/local/sbin/rank.py')",
          'other = importlib.util.module_from_spec(other_spec)',
          'def loaded():',
          '    return rank.commit()',
          'def not_executed():',
          '    return other.commit()',
          'def shadowed(rank):',
          '    return rank.commit()',
          'def run():',
          "    return runpy.run_path(path_name='/usr/local/sbin/rank.py')",
          '',
        ].join('\n'),
      });
      expect(targets(graph, file, 'spec', 'imports')).toEqual(['rank.py@' + base + '/rank.py']);
      expect(targets(graph, file, 'loaded', 'calls')).toEqual(['commit@' + base + '/rank.py']);
      expect(targets(graph, file, 'not_executed', 'calls')).toEqual([]);
      expect(targets(graph, file, 'shadowed', 'calls')).toEqual([]);
      expect(targets(graph, file, 'run', 'imports')).toEqual(['rank.py@' + base + '/rank.py']);
    });
  
    it.skipIf(backend === 'native' && !nativeKernel)('does not expose a class-local loader binding as a module global', async () => {
        if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
        else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
        resetKernelForTests();
        const base = 'hosts/ru01/usr/local/sbin';
        const file = base + '/class_scope.py';
        const { graph } = await project({
          [base + '/rank.py']: 'def commit():\n    return 1\n',
          [file]: ['import importlib.util', 'class Owner:', "    spec = importlib.util.spec_from_file_location('rank', '/usr/local/sbin/rank.py')", '    rank = importlib.util.module_from_spec(spec)', '    spec.loader.exec_module(rank)', '    def use(self):', '        return rank.commit()', ''].join('\n'),
        });
        expect(targets(graph, file, 'use', 'calls')).toEqual([]);
      });
    
      it.skipIf(backend === 'native' && !nativeKernel)('maps different absolute filesystem branches only from an anchor in the source', async () => {
          if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
          else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
          resetKernelForTests();
          const files: Record<string, string> = { ...mirror('ru00'), ...mirror('ru01') };
          for (const host of ['ru00', 'ru01']) {
            files['hosts/' + host + '/var/lib/policy/controller.py'] = [
              'import sys, pathlib, importlib.util, runpy',
              "ROOT = pathlib.Path('/var/lib/policy')",
              "sys.path.insert(0, '/usr/local/lib/xui-service-probes')",
              'import service_policy as policy',
              "spec = importlib.util.spec_from_file_location('rank', '/usr/local/sbin/rank.py')",
              'rank = importlib.util.module_from_spec(spec)',
              'spec.loader.exec_module(rank)',
              'def policy_check():',
              '    return policy.check()',
              'def rank_commit():',
              '    return rank.commit()',
              'def run_script():',
              "    return runpy.run_path('/usr/local/sbin/rank.py')",
              '',
            ].join('\n');
          }
          files['hosts/ru01/var/lib/unknown/main.py'] = ['import runpy', 'def run():', "    return runpy.run_path('/usr/local/sbin/rank.py')", ''].join('\n');
              files['hosts/ru01/var/lib/unknown/trick.py'] = ['import pathlib, runpy', 'def decoy():', "    ROOT = pathlib.Path('/var/lib/unknown')", 'def run():', "    return runpy.run_path('/usr/local/sbin/rank.py')", ''].join('\n');
          const { graph } = await project(files);
          for (const host of ['ru00', 'ru01']) {
            const file = 'hosts/' + host + '/var/lib/policy/controller.py';
            const base = 'hosts/' + host + '/usr/local';
            expect(targets(graph, file, 'policy_check', 'calls')).toEqual(['check@' + base + '/lib/xui-service-probes/service_policy.py']);
            expect(targets(graph, file, 'spec', 'imports')).toEqual(['rank.py@' + base + '/sbin/rank.py']);
            expect(targets(graph, file, 'rank_commit', 'calls')).toEqual(['commit@' + base + '/sbin/rank.py']);
            expect(targets(graph, file, 'run_script', 'imports')).toEqual(['rank.py@' + base + '/sbin/rank.py']);
          }
          expect(targets(graph, 'hosts/ru01/var/lib/unknown/main.py', 'run', 'imports')).toEqual([]);
              expect(targets(graph, 'hosts/ru01/var/lib/unknown/trick.py', 'run', 'imports')).toEqual([]);
        });
    
      it.skipIf(backend === 'native' && !nativeKernel)('follows a literal loader and module member within the same function', async () => {
          if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
          else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
          resetKernelForTests();
          const file = 'hosts/ru01/usr/local/sbin/update.py';
          const target = 'hosts/ru01/usr/local/sbin/rank.py';
          const { graph } = await project({
            [target]: 'def commit():\n    return 1\n',
            [file]: ['def update():', '    import importlib.util', "    spec = importlib.util.spec_from_file_location('rank', '/usr/local/sbin/rank.py')", '    rank = importlib.util.module_from_spec(spec)', '    spec.loader.exec_module(rank)', '    return rank.commit()', '', 'def runlocal():', '    import runpy', "    return runpy.run_path('/usr/local/sbin/rank.py')", '', 'def unsafe(rank):', '    import importlib.util', '    if condition:', "        s = importlib.util.spec_from_file_location('rank', '/usr/local/sbin/rank.py')", '        rank = importlib.util.module_from_spec(s)', '        s.loader.exec_module(rank)', '    return rank.commit()', ''].join('\n'),
          });
          expect(targets(graph, file, 'update', 'imports')).toEqual(['rank.py@' + target]);
              expect(targets(graph, file, 'runlocal', 'imports')).toEqual(['rank.py@' + target]);
          expect(targets(graph, file, 'update', 'calls')).toContain('commit@' + target);
          expect(targets(graph, file, 'unsafe', 'calls')).toEqual([]);
        });
    
      it.skipIf(backend === 'native' && !nativeKernel)('resolves namespace packages only when their root is unambiguous', async () => {
          if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
          else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
          resetKernelForTests();
          const file = 'hosts/ru01/usr/local/sbin/ns.py';
          const target = 'hosts/ru01/usr/local/lib/extensions/feature/tools.py';
          const files = {
            [file]: ['import sys', "sys.path.insert(0, '/usr/local/lib/extensions')", 'import feature.tools as f', 'def use():', '    return f.run()', ''].join('\n'),
            [target]: 'def run():\n    return 1\n',
          };
          const first = await project(files);
          expect(targets(first.graph, file, 'use', 'calls')).toEqual(['run@' + target]);
          const competing = await project({ ...files, 'other/pyproject.toml': '[project]\nname = "other"\n', 'other/feature/tools.py': 'def run():\n    return 2\n' });
          expect(targets(competing.graph, file, 'use', 'calls')).toEqual([]);
        });
    
      it.skipIf(backend === 'native' && !nativeKernel)('does not infer paths or calls through an overwritten stdlib loader', async () => {
        if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
        else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
        resetKernelForTests();
        const base = 'hosts/ru01/usr/local/sbin';
        const file = base + '/patched.py';
        const { graph } = await project({
          [base + '/rank.py']: 'def commit():\n    return 1\n',
          [file]: ['import importlib.util, runpy', 'importlib.util.spec_from_file_location = fake', "spec = importlib.util.spec_from_file_location('rank', '/usr/local/sbin/rank.py')", 'rank = importlib.util.module_from_spec(spec)', 'spec.loader.exec_module(rank)', 'def use():', '    return rank.commit()', ''].join('\n'),
        });
        expect(targets(graph, file, 'spec', 'imports')).toEqual([]);
        expect(targets(graph, file, 'use', 'calls')).toEqual([]);
      });
    
      it.skipIf(backend === 'native' && !nativeKernel)('keeps sync and a full reindex aligned after an import root is edited', async () => {
        if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
        else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
        resetKernelForTests();
        const file = 'hosts/ru01/usr/local/sbin/check.py';
        const target = 'hosts/ru01/usr/local/lib/ext/feature.py';
        const source = (insert: boolean) => ['import sys', ...(insert ? ["sys.path.insert(0, '/usr/local/lib/ext')"] : []), 'import feature', 'def use():', '    return feature.run()', ''].join('\n');
        const { root, graph } = await project({ [file]: source(false), [target]: 'def run():\n    return 1\n' });
        expect(targets(graph, file, 'use', 'calls')).toEqual([]);
        write(root, { [file]: source(true) });
        await graph.sync();
        expect(targets(graph, file, 'use', 'calls')).toEqual(['run@' + target]);
        await graph.indexAll();
        expect(targets(graph, file, 'use', 'calls')).toEqual(['run@' + target]);
        write(root, { [file]: source(false) });
        await graph.sync();
        expect(targets(graph, file, 'use', 'calls')).toEqual([]);
      });
    
      it.skipIf(backend === 'native' && !nativeKernel)('reopens an unchanged importer when its scoped root appears or disappears', async () => {
          if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
          else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
          resetKernelForTests();
          const file = 'hosts/ru01/usr/local/sbin/check.py';
          const target = 'hosts/ru01/usr/local/lib/ext/feature.py';
          const { root, graph } = await project({
            [file]: ['import sys', "sys.path.insert(0, '/usr/local/lib/ext')", 'import feature', 'def use():', '    return feature.run()', ''].join('\n'),
          });
          expect(targets(graph, file, 'use', 'calls')).toEqual([]);
          write(root, { [target]: 'def run():\n    return 1\n' });
          await graph.sync();
          expect(targets(graph, file, 'use', 'calls')).toEqual(['run@' + target]);
          await graph.indexAll();
          expect(targets(graph, file, 'use', 'calls')).toEqual(['run@' + target]);
          fs.rmSync(path.join(root, target));
          await graph.sync();
          expect(targets(graph, file, 'use', 'calls')).toEqual([]);
        });
      
        it.skipIf(backend === 'native' && !nativeKernel)('does not guess through aliased dynamic sys.path changes', async () => {
            if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
            else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
            resetKernelForTests();
            const file = 'hosts/ru01/usr/local/sbin/check.py';
            const { graph } = await project({
              'other/pyproject.toml': '[project]\nname = "other"\n',
              'other/feature.py': 'def run():\n    return 1\n',
              [file]: ['import sys as system', 'system . path.insert(0, choose())', 'import feature', 'def use():', '    return feature.run()', ''].join('\n'),
            });
            expect(targets(graph, file, 'use', 'calls')).toEqual([]);
            expect(targets(graph, file, 'check.py', 'imports')).toEqual([]);
          });
      
        it.skipIf(backend === 'native' && !nativeKernel)('never borrows another project root for an unknown absolute search path', async () => {
          if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
          else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
          resetKernelForTests();
          const file = 'hosts/ru01/usr/local/sbin/check.py';
          const { graph } = await project({
            'other/pyproject.toml': '[project]\nname = "other"\n',
            'other/feature.py': 'def run():\n    return 1\n',
            [file]: [
              'import sys',
              "sys.path.insert(0, '/outside/unindexed')",
              'import feature',
              'def use():',
              '    return feature.run()',
              '',
            ].join('\n'),
          });
          expect(targets(graph, file, 'use', 'calls')).toEqual([]);
          expect(targets(graph, file, 'check.py', 'imports')).toEqual([]);
        });
  
    it.skipIf(backend === 'native' && !nativeKernel)('retries an unchanged loader when its target appears and removes it when it disappears', async () => {
      if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
      else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
      resetKernelForTests();
      const source = 'hosts/ru01/usr/local/sbin/run.py';
      const target = 'hosts/ru01/usr/local/sbin/new.py';
      const { graph, root } = await project({
        [source]: `import runpy
  
  def invoke():
      return runpy.run_path('/usr/local/sbin/new.py')
  `,
      });
      expect(targets(graph, source, 'invoke', 'imports')).toEqual([]);
      write(root, { [target]: 'def run():\n    return 1\n' });
      await graph.sync();
      expect(targets(graph, source, 'invoke', 'imports')).toEqual([`new.py@${target}`]);
      await graph.indexAll();
      expect(targets(graph, source, 'invoke', 'imports')).toEqual([`new.py@${target}`]);
      fs.rmSync(path.join(root, target));
      await graph.sync();
      expect(targets(graph, source, 'invoke', 'imports')).toEqual([]);
    });
});

it('does not scan unrelated Python files to resolve or fingerprint source roots', () => {
  const source = 'hosts/ru01/usr/local/sbin/check.py';
  const target = 'hosts/ru01/usr/local/lib/ext/feature.py';
  const content: Record<string, string> = {
    [source]: ['import sys', "sys.path.insert(0, '/usr/local/lib/ext')", 'import feature', ''].join('\n'),
    [target]: 'def run():\n    return 1\n',
  };
  for (let i = 0; i < 30; i++) content['other/file' + i + '.py'] = '# sys appears only in a comment\n';
  let files = Object.keys(content);
  const readFile = vi.fn((file: string) => content[file] ?? null);
  const fileContains = vi.fn((file: string, needle: string) => content[file]?.includes(needle) ?? false);
  const context = {
    getAllFiles: () => files,
    getProjectRoot: () => '/project',
    fileExists: () => false,
    readFile,
    fileContains,
    getNodesByName: (name: string) => name === 'sys' ? [{ kind: 'import', language: 'python', filePath: source }] : [],
  } as unknown as ResolutionContext;
  expect(resolveImportPath('feature', source, 'python', context)).toBe(target);
  expect(fileContains.mock.calls.map(([file]) => file)).toEqual([source]);
  expect(readFile.mock.calls.map(([file]) => file).filter((file) => file.endsWith('.py')).every((file) => file === source)).toBe(true);
  readFile.mockClear();
  fileContains.mockClear();
  const before = pythonRootFingerprint(context);
  expect(fileContains.mock.calls.map(([file]) => file)).toEqual([source]);
  expect(readFile.mock.calls.map(([file]) => file).filter((file) => file.endsWith('.py')).every((file) => file === source)).toBe(true);
  files = files.filter((file) => file !== target);
  expect(pythonRootFingerprint(context)).not.toBe(before);
});

it.skipIf(!nativeKernel)('extracts the same loader references through both Python backends', async () => { await initGrammars();
await loadGrammarsForLanguages(['python']);
const source = `import importlib.util, runpy
spec = importlib.util.spec_from_file_location('m', '/usr/local/sbin/rank.py')
runpy.run_path(path_name='/usr/local/sbin/rank.py')
runpy.run_path(variable)
`;
delete process.env.CODEGRAPH_KERNEL;
process.env.CODEGRAPH_KERNEL_LANGS = 'python';
resetKernelForTests();
const native = tryKernelExtract('watch.py', source, 'python');
expect(native).not.toBeNull();
process.env.CODEGRAPH_KERNEL = '0';
resetKernelForTests();
const wasm = extractFromSource('watch.py', source, 'python');
const refs = (result: typeof wasm) => result.unresolvedReferences.map(({ fromNodeId, referenceName, referenceKind, line, column }) => ({ fromNodeId, referenceName, referenceKind, line, column }));
expect(refs(wasm).map((ref) => ref.referenceName)).toEqual(expect.arrayContaining([
  '@python-path.rank.spec:/usr/local/sbin/rank.py',
  '@python-path.rank.runpy:/usr/local/sbin/rank.py',
]));
expect(refs(native!)).toEqual(refs(wasm)); });
