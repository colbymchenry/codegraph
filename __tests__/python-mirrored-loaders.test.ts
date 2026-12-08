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
  vi.unstubAllEnvs();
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

function conditions(graph: CodeGraph, file: string, source: string, kind: 'imports' | 'calls', target: string): unknown[] {
  const node = graph.getNodesInFile(file).find((n) => n.name === source);
  expect(node, `${source} in ${file}`).toBeDefined();
  return graph.getOutgoingEdges(node!.id)
    .filter((edge) => edge.kind === kind && graph.getNode(edge.target)?.filePath.replace(/\\/g, '/') === target)
    .map((edge) => edge.metadata?.condition);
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

  it.skipIf(backend === 'native' && !nativeKernel)('keeps literal and conditional semicolon loader chains distinct', async () => {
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
    expect(targets(graph, dynamic, 'spec', 'imports')).toEqual(['rank.py@' + target]);
    expect(targets(graph, dynamic, 'use', 'calls')).toEqual(['commit@' + target]);
    expect(conditions(graph, dynamic, 'spec', 'imports', target)).toEqual(['SERVICE_WATCH_RANK is unset']);
    expect(conditions(graph, dynamic, 'use', 'calls', target)).toEqual(['SERVICE_WATCH_RANK is unset']);
    expect(targets(graph, literal, 'spec', 'imports')).toEqual(['rank.py@' + target]);
    expect(targets(graph, literal, 'use', 'calls')).toEqual(['commit@' + target]);
    expect(conditions(graph, literal, 'spec', 'imports', target)).toEqual([undefined]);
    expect(conditions(graph, literal, 'use', 'calls', target)).toEqual([undefined]);
  });

  it.skipIf(backend === 'native' && !nativeKernel)('follows compact watcher loaders past comprehension-local bindings', async () => {
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
    resetKernelForTests();
    const base = 'hosts/ru01/usr/local/sbin';
    const ranker = base + '/xui-balancer-speed-rank.py';
    const probe = 'hosts/ru01/usr/local/lib/xui-service-probes/dummy.py';
    const header = [
      'import os, importlib.util, sys',
      "sys.path.insert(0,'/usr/local/lib/xui-service-probes')",
      "s=importlib.util.spec_from_file_location('rank',os.environ.get('SERVICE_WATCH_RANK','/usr/local/sbin/xui-balancer-speed-rank.py'));m=importlib.util.module_from_spec(s);s.loader.exec_module(m)",
    ];
    const member = 'm.google_replica_candidates(cfg,ordered,metadata,all_tags)';
    const build = (before: string[] = []) => [...header, ...before, 'def build(cfg,ordered,metadata,all_tags,subjects,tag):', '    any(tag.startswith(s) for s in subjects)', `    ordered=${member}`, '    return ordered', ''].join('\n');
    const files: Record<string, string> = {
      [ranker]: 'def google_replica_candidates(cfg, ordered, metadata, all_tags):\n    return ordered\n',
      [probe]: 'value = 1\n',
      [base + '/watch.py']: build(),
      [base + '/literal.py']: ["import importlib.util", "s=importlib.util.spec_from_file_location('rank','/usr/local/sbin/xui-balancer-speed-rank.py');m=importlib.util.module_from_spec(s);s.loader.exec_module(m)", 'def build(cfg,ordered,metadata,all_tags):', `    return ${member}`, ''].join('\n'),
      [base + '/comprehension.py']: build(['items = [s for s in values]']),
      [base + '/nested.py']: build(['def unrelated():', "    s = 'local'", '    return s']),
      [base + '/reassign_s.py']: build(["s = 'changed'"]),
      [base + '/reassign_m.py']: build(["m = 'changed'"]),
      [base + '/for_s.py']: build(['for s in values:', '    pass']),
      [base + '/global_s.py']: [ ...header, 'def change():', '    global s', "    s = 'changed'", 'def build(cfg,ordered,metadata,all_tags):', `    return ${member}`, ''].join('\n'),
      [base + '/global_m.py']: [ ...header, 'def change():', '    global m', "    m = 'changed'", 'def build(cfg,ordered,metadata,all_tags):', `    return ${member}`, ''].join('\n'),
      [base + '/local.py']: ['def build(cfg,ordered,metadata,all_tags,subjects,tag):', '    import os, importlib.util', "    s=importlib.util.spec_from_file_location('rank',os.environ.get('SERVICE_WATCH_RANK','/usr/local/sbin/xui-balancer-speed-rank.py'));m=importlib.util.module_from_spec(s);s.loader.exec_module(m)", '    any(tag.startswith(s) for s in subjects)', `    return ${member}`, ''].join('\n'),
      [base + '/local_reassign.py']: ['def build(cfg,ordered,metadata,all_tags):', '    import os, importlib.util', "    s=importlib.util.spec_from_file_location('rank',os.environ.get('SERVICE_WATCH_RANK','/usr/local/sbin/xui-balancer-speed-rank.py'));m=importlib.util.module_from_spec(s);s.loader.exec_module(m)", "    s = 'changed'", `    return ${member}`, ''].join('\n'),
      [base + '/nonlocal_s.py']: ['def build(cfg,ordered,metadata,all_tags):', '    import os, importlib.util', "    s=importlib.util.spec_from_file_location('rank',os.environ.get('SERVICE_WATCH_RANK','/usr/local/sbin/xui-balancer-speed-rank.py'));m=importlib.util.module_from_spec(s);s.loader.exec_module(m)", '    def overwrite():', '        nonlocal s', "        s = 'other'", `    return ${member}`, ''].join('\n'),
    };
    const { graph } = await project(files);
    const target = ranker;
    expect(targets(graph, base + '/watch.py', 's', 'imports')).toEqual(['xui-balancer-speed-rank.py@' + target]);
    expect(targets(graph, base + '/watch.py', 'build', 'calls')).toEqual(['google_replica_candidates@' + target]);
    expect(conditions(graph, base + '/watch.py', 's', 'imports', target)).toEqual(['SERVICE_WATCH_RANK is unset']);
    expect(conditions(graph, base + '/watch.py', 'build', 'calls', target)).toEqual(['SERVICE_WATCH_RANK is unset']);
    for (const name of ['literal', 'comprehension', 'nested']) {
      expect(targets(graph, base + '/' + name + '.py', 'build', 'calls')).toEqual(['google_replica_candidates@' + target]);
    }
    expect(conditions(graph, base + '/literal.py', 'build', 'calls', target)).toEqual([undefined]);
    for (const name of ['reassign_s', 'reassign_m', 'for_s', 'global_s', 'global_m', 'local_reassign', 'nonlocal_s']) {
      expect(targets(graph, base + '/' + name + '.py', 'build', 'calls')).toEqual([]);
    }
    expect(targets(graph, base + '/local.py', 'build', 'imports')).toEqual(['xui-balancer-speed-rank.py@' + target]);
    expect(targets(graph, base + '/local.py', 'build', 'calls')).toEqual(['google_replica_candidates@' + target]);
    expect(conditions(graph, base + '/local.py', 'build', 'imports', target)).toEqual(['SERVICE_WATCH_RANK is unset']);
    expect(conditions(graph, base + '/local.py', 'build', 'calls', target)).toEqual(['SERVICE_WATCH_RANK is unset']);
  });

  it.skipIf(backend === 'native' && !nativeKernel)('links environment defaults within the correct host and scope', async () => {
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
    resetKernelForTests();
    vi.stubEnv('SERVICE_WATCH_RANK', '/elsewhere/override.py');
    const files: Record<string, string> = {};
    for (const host of ['ru00', 'ru01']) {
      const base = `hosts/${host}/usr/local/sbin`;
      files[`${base}/rank.py`] = 'def commit():\n    return 1\n';
      files[`${base}/watch.py`] = [
        'import os, importlib.util, runpy',
        "spec = importlib.util.spec_from_file_location('rank', os.environ.get('SERVICE_WATCH_RANK', '/usr/local/sbin/rank.py'))",
        'rank = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(rank)',
        'def use():',
        '    return rank.commit()',
        'def run():',
        "    return runpy.run_path(path_name=os.environ.get('RUN_SCRIPT', '/usr/local/sbin/rank.py'))",
        'def local():',
        '    import os, importlib.util',
        '    s = importlib.util.spec_from_file_location(',
        "        'rank',",
        '        os.environ.get(',
        "            'NAME.with:𝄞',",
        "            '/usr/local/sbin/rank.py',",
        '        ),',
        '    )',
        '    module = importlib.util.module_from_spec(s)',
        '    s.loader.exec_module(module)',
        '    return module.commit()',
        'def local_run():',
        '    import os, runpy',
        "    return runpy.run_path(os.environ.get('LOCAL_SCRIPT', '/usr/local/sbin/rank.py'))",
        '',
      ].join('\n');
    }
    const { graph } = await project(files);
    for (const host of ['ru00', 'ru01']) {
      const base = `hosts/${host}/usr/local/sbin`;
      const source = `${base}/watch.py`;
      const target = `${base}/rank.py`;
      expect(targets(graph, source, 'spec', 'imports')).toEqual([`rank.py@${target}`]);
      expect(targets(graph, source, 'use', 'calls')).toEqual([`commit@${target}`]);
      expect(conditions(graph, source, 'spec', 'imports', target)).toEqual(['SERVICE_WATCH_RANK is unset']);
      expect(conditions(graph, source, 'use', 'calls', target)).toEqual(['SERVICE_WATCH_RANK is unset']);
      expect(conditions(graph, source, 'run', 'imports', target)).toEqual(['RUN_SCRIPT is unset']);
      expect(conditions(graph, source, 'local', 'imports', target)).toEqual(['NAME.with:𝄞 is unset']);
      expect(conditions(graph, source, 'local', 'calls', target)).toEqual(['NAME.with:𝄞 is unset']);
      expect(conditions(graph, source, 'local_run', 'imports', target)).toEqual(['LOCAL_SCRIPT is unset']);
    }
  });

  it.skipIf(backend === 'native' && !nativeKernel)('rejects unproven os bindings', async () => {
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
    resetKernelForTests();
    const base = 'hosts/ru01/usr/local/sbin';
    const target = `${base}/rank.py`;
    const cases: Record<string, string> = {
      missing: '', alias: 'import os as system', other: 'import fake as os',
      rebound: 'import os\nos = fake', tuple: 'import os\nos, x = fake, 1',
      from: 'from fake import os', star: 'import os\nfrom fake import *',
      environ: 'import os\nos.environ = fake', get: 'import os\nos.environ.get = fake',
      conditional: 'if flag:\n    import os',
    };
    const files: Record<string, string> = { [target]: 'def commit():\n    return 1\n' };
    for (const [name, binding] of Object.entries(cases)) files[`${base}/${name}.py`] = [
      'import importlib.util, runpy', binding,
      "spec = importlib.util.spec_from_file_location('rank', os.environ.get('RANK', '/usr/local/sbin/rank.py'))",
      'rank = importlib.util.module_from_spec(spec)', 'spec.loader.exec_module(rank)',
      'def use():', '    return rank.commit()',
      'def run():', "    return runpy.run_path(os.environ.get('RANK', '/usr/local/sbin/rank.py'))", '',
    ].join('\n');
    files[`${base}/parameter.py`] = [
      'import os', 'def local(os):', '    import importlib.util',
      "    spec = importlib.util.spec_from_file_location('rank', os.environ.get('RANK', '/usr/local/sbin/rank.py'))",
      '    rank = importlib.util.module_from_spec(spec)', '    spec.loader.exec_module(rank)',
      '    return rank.commit()', '',
    ].join('\n');
    const { graph } = await project(files);
    for (const name of Object.keys(cases)) {
      const file = `${base}/${name}.py`;
      expect(targets(graph, file, 'spec', 'imports'), name).toEqual([]);
      expect(targets(graph, file, 'use', 'calls'), name).toEqual([]);
      expect(targets(graph, file, 'run', 'imports'), name).toEqual([]);
    }
    expect(targets(graph, `${base}/parameter.py`, 'local', 'imports')).toEqual([]);
    expect(targets(graph, `${base}/parameter.py`, 'local', 'calls')).toEqual([]);
  });

  it.skipIf(backend === 'native' && !nativeKernel)('rejects empty, nonliteral and escaped defaults', async () => {
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
    resetKernelForTests();
    const base = 'hosts/ru01/usr/local/sbin';
    const cases = [
      "os.environ.get('', '/usr/local/sbin/rank.py')",
      "os.environ.get(key, '/usr/local/sbin/rank.py')",
      "os.environ.get('RANK', path)",
      "os.environ.get('RANK', 'rank.py')",
      "os.environ.get('RA\\x4eK', '/usr/local/sbin/rank.py')",
      "os.environ.get('RANK', '/usr/local/sbin/ra\\x6ek.py')",
      "os.environ.get('RANK', default='/usr/local/sbin/rank.py')",
      "os.environ.get('RANK', '/usr/local/sbin/rank.py', other)",
      "os.getenv('RANK', '/usr/local/sbin/rank.py')",
      "system.environ.get('RANK', '/usr/local/sbin/rank.py')",
    ];
    const files: Record<string, string> = { [`${base}/rank.py`]: 'def commit():\n    return 1\n' };
    cases.forEach((expression, i) => {
      files[`${base}/case${i}.py`] = [
        'import os, importlib.util, runpy',
        `spec = importlib.util.spec_from_file_location('rank', ${expression})`,
        'rank = importlib.util.module_from_spec(spec)', 'spec.loader.exec_module(rank)',
        'def use():', '    return rank.commit()',
        'def run():', `    return runpy.run_path(${expression})`, '',
      ].join('\n');
    });
    const { graph } = await project(files);
    cases.forEach((expression, i) => {
      const file = `${base}/case${i}.py`;
      expect(targets(graph, file, 'spec', 'imports'), expression).toEqual([]);
      expect(targets(graph, file, 'use', 'calls'), expression).toEqual([]);
      expect(targets(graph, file, 'run', 'imports'), expression).toEqual([]);
    });
  });

  it.skipIf(backend === 'native' && !nativeKernel)('rejects class-local shadows and ambiguous mirrored targets', async () => {
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
    resetKernelForTests();
    const base = 'hosts/ru01/usr/local/sbin';
    const target = `${base}/rank.py`;
    const ambiguous = 'work/usr/local/nested/usr/local/sbin/watch.py';
    const { graph } = await project({
      [target]: 'def commit():\n    return 1\n',
      [`${base}/class.py`]: [
        'import os, runpy', 'class Owner:', '    os = fake',
        "    value = runpy.run_path(os.environ.get('RANK', '/usr/local/sbin/rank.py'))", '',
      ].join('\n'),
      'work/usr/local/sbin/rank.py': 'def commit():\n    return 1\n',
      'work/usr/local/nested/usr/local/sbin/rank.py': 'def commit():\n    return 2\n',
      [ambiguous]: [
        'import os, importlib.util, runpy',
        "spec = importlib.util.spec_from_file_location('rank', os.environ.get('RANK', '/usr/local/sbin/rank.py'))",
        'rank = importlib.util.module_from_spec(spec)', 'spec.loader.exec_module(rank)',
        'def use():', '    return rank.commit()',
        'def run():', "    return runpy.run_path(os.environ.get('RANK', '/usr/local/sbin/rank.py'))", '',
      ].join('\n'),
    });
    const classNodes = graph.getNodesInFile(`${base}/class.py`).filter((n) => n.qualifiedName.startsWith('Owner'));
    const wrong = classNodes.flatMap((n) => graph.getOutgoingEdges(n.id)).filter((edge) =>
      edge.kind === 'imports' && graph.getNode(edge.target)?.filePath.replace(/\\/g, '/') === target);
    expect(wrong).toEqual([]);
    expect(targets(graph, ambiguous, 'spec', 'imports')).toEqual([]);
    expect(targets(graph, ambiguous, 'use', 'calls')).toEqual([]);
    expect(targets(graph, ambiguous, 'run', 'imports')).toEqual([]);
  });

  it.skipIf(backend === 'native' && !nativeKernel)('keeps conditional edges and os shadows aligned across sync and reindex', async () => {
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
    resetKernelForTests();
    const a = 'hosts/ru00/usr/local/sbin';
    const b = 'hosts/ru01/usr/local/sbin';
    const content = (key: string) => [
      'import os, importlib.util',
      `spec = importlib.util.spec_from_file_location('rank', os.environ.get('${key}', '/usr/local/sbin/rank.py'))`,
      'rank = importlib.util.module_from_spec(spec)', 'spec.loader.exec_module(rank)',
      'def use():', '    return rank.commit()', '',
    ].join('\n');
    const { root, graph } = await project({
      [`${a}/watch.py`]: content('FIRST'), [`${b}/watch.py`]: content('OTHER'),
      [`${b}/rank.py`]: 'def commit():\n    return 2\n',
    });
    const check = (base: string, expected: string[]) => {
      const source = `${base}/watch.py`;
      const target = `${base}/rank.py`;
      expect(conditions(graph, source, 'spec', 'imports', target)).toEqual(expected);
      expect(conditions(graph, source, 'use', 'calls', target)).toEqual(expected);
      const edges = expected.length ? ['rank.py@' + target] : [];
      const calls = expected.length ? ['commit@' + target] : [];
      expect(targets(graph, source, 'spec', 'imports')).toEqual(edges);
      expect(targets(graph, source, 'use', 'calls')).toEqual(calls);
    };
    const compare = async (expected: string[]) => {
      await graph.sync();
      check(a, expected); check(b, ['OTHER is unset']);
      await graph.indexAll();
      check(a, expected); check(b, ['OTHER is unset']);
    };
    check(a, []); check(b, ['OTHER is unset']);
    write(root, { [`${a}/rank.py`]: 'def commit():\n    return 1\n' });
    await compare(['FIRST is unset']);
    write(root, { [`${a}/watch.py`]: content('SECOND') });
    await compare(['SECOND is unset']);
    write(root, { [`${a}/os.py`]: 'environ = object()\n' });
    await compare([]);
    fs.rmSync(path.join(root, a, 'os.py'));
    await compare(['SECOND is unset']);
    fs.rmSync(path.join(root, a, 'rank.py'));
    await compare([]);
  });

  it.skipIf(backend === 'native' && !nativeKernel)('rejects project-local stdlib shadows only for conditional loads', async () => {
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
    resetKernelForTests();
    const cases = [
      { host: 'ru00', shadow: 'os.py', kind: 'os' },
      { host: 'ru01', shadow: 'os/__init__.py', kind: 'os' },
      { host: 'ru02', shadow: 'runpy.py', kind: 'runpy' },
      { host: 'ru03', shadow: 'importlib.py', kind: 'importlib' },
    ] as const;
    const files: Record<string, string> = {};
    for (const { host, shadow } of cases) {
      const base = `hosts/${host}/usr/local/sbin`;
      files[`${base}/rank.py`] = 'def commit():\n    return 1\n';
      files[`${base}/${shadow}`] = 'value = 1\n';
      files[`${base}/watch.py`] = [
        'import os, importlib.util, runpy',
        "spec = importlib.util.spec_from_file_location('rank', os.environ.get('RANK', '/usr/local/sbin/rank.py'))",
        'rank = importlib.util.module_from_spec(spec)', 'spec.loader.exec_module(rank)',
        'def use():', '    return rank.commit()',
        'def conditional_run():', "    return runpy.run_path(os.environ.get('RANK', '/usr/local/sbin/rank.py'))",
        'def ordinary():', "    return runpy.run_path('/usr/local/sbin/rank.py')", '',
      ].join('\n');
    }
    const { graph } = await project(files);
    for (const { host, kind } of cases) {
      const base = `hosts/${host}/usr/local/sbin`;
      const source = `${base}/watch.py`;
      const target = `${base}/rank.py`;
      const blockedSpec = kind === 'os' || kind === 'importlib';
      const blockedRunpy = kind === 'os' || kind === 'runpy';
      expect(targets(graph, source, 'spec', 'imports')).toEqual(blockedSpec ? [] : [`rank.py@${target}`]);
      expect(targets(graph, source, 'use', 'calls')).toEqual(blockedSpec ? [] : [`commit@${target}`]);
      expect(conditions(graph, source, 'spec', 'imports', target)).toEqual(blockedSpec ? [] : ['RANK is unset']);
      expect(conditions(graph, source, 'use', 'calls', target)).toEqual(blockedSpec ? [] : ['RANK is unset']);
      expect(targets(graph, source, 'conditional_run', 'imports')).toEqual(blockedRunpy ? [] : [`rank.py@${target}`]);
      expect(conditions(graph, source, 'conditional_run', 'imports', target)).toEqual(blockedRunpy ? [] : ['RANK is unset']);
      expect(targets(graph, source, 'ordinary', 'imports')).toEqual([`rank.py@${target}`]);
      expect(conditions(graph, source, 'ordinary', 'imports', target)).toEqual([undefined]);
    }
  });

  it.skipIf(process.platform === 'win32' || (backend === 'native' && !nativeKernel))('keeps question-colon literal paths unconditional through sync', async () => {
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else { delete process.env.CODEGRAPH_KERNEL; process.env.CODEGRAPH_KERNEL_LANGS = 'python'; }
    resetKernelForTests();
    const base = 'hosts/ru01/usr/local/sbin';
    const target = `${base}/x?17:/rank.py`;
    const absolute = '/usr/local/sbin/x?17:/rank.py';
    const literal = `${base}/literal.py`;
    const conditional = `${base}/conditional.py`;
    const { root, graph } = await project({
      [literal]: [
        'import importlib.util, runpy',
        `spec = importlib.util.spec_from_file_location('rank', '${absolute}')`,
        'rank = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(rank)',
        'def use():',
        '    return rank.commit()',
        'def run():',
        `    return runpy.run_path('${absolute}')`,
        '',
      ].join('\n'),
      [conditional]: [
        'import os, importlib.util, runpy',
        `spec = importlib.util.spec_from_file_location('rank', os.environ.get('A:?.𝄞', '${absolute}'))`,
        'rank = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(rank)',
        'def use():',
        '    return rank.commit()',
        'def run():',
        `    return runpy.run_path(os.environ.get('A:?.𝄞', '${absolute}'))`,
        '',
      ].join('\n'),
    });
    const check = (present: boolean) => {
      const expectedLiteral = present ? [`rank.py@${target}`] : [];
      const expectedCall = present ? [`commit@${target}`] : [];
      const expectedConditional = present ? ['A:?.𝄞 is unset'] : [];
      for (const file of [literal, conditional]) {
        expect(targets(graph, file, 'spec', 'imports')).toEqual(expectedLiteral);
        expect(targets(graph, file, 'use', 'calls')).toEqual(expectedCall);
        expect(targets(graph, file, 'run', 'imports')).toEqual(expectedLiteral);
      }
      expect(conditions(graph, literal, 'spec', 'imports', target)).toEqual(present ? [undefined] : []);
      expect(conditions(graph, literal, 'use', 'calls', target)).toEqual(present ? [undefined] : []);
      expect(conditions(graph, literal, 'run', 'imports', target)).toEqual(present ? [undefined] : []);
      expect(conditions(graph, conditional, 'spec', 'imports', target)).toEqual(expectedConditional);
      expect(conditions(graph, conditional, 'use', 'calls', target)).toEqual(expectedConditional);
      expect(conditions(graph, conditional, 'run', 'imports', target)).toEqual(expectedConditional);
    };
    check(false);
    write(root, { [target]: 'def commit(): return 1\n' });
    await graph.sync();
    check(true);
    await graph.indexAll();
    check(true);
    fs.rmSync(path.join(root, target));
    await graph.sync();
    check(false);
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
spec_empty = importlib.util.spec_from_file_location('m', os.environ.get('', '/usr/local/sbin/rank.py'))
runpy.run_path(path_name='/usr/local/sbin/rank.py')
runpy.run_path(os.environ.get('', '/usr/local/sbin/rank.py'))
spec2 = importlib.util.spec_from_file_location('m', os.environ.get('NAME.with:𝄞', '/usr/local/sbin/rank.py'))
runpy.run_path(os.environ.get('RUN_SCRIPT', '/usr/local/sbin/rank.py'))
runpy.run_path(os.environ.get(dynamic, '/usr/local/sbin/rank.py'))
runpy.run_path(os.environ.get('RANK', dynamic))
runpy.run_path(variable)
runpy.run_path('/usr/local/sbin/x?17:/rank.py')
runpy.run_path(os.environ.get('A:?.𝄞', '/usr/local/sbin/x?17:/rank.py'))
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
  '@python-path.rank.spec?' + 'NAME.with:𝄞'.length + ':NAME.with:𝄞/usr/local/sbin/rank.py',
  '@python-path.rank.runpy?10:RUN_SCRIPT/usr/local/sbin/rank.py',
  '@python-path.rank.runpy:/usr/local/sbin/x?17:/rank.py',
  '@python-path.rank.runpy?' + 'A:?.𝄞'.length + ':A:?.𝄞/usr/local/sbin/x?17:/rank.py',
]));
expect(refs(wasm).filter((ref) => ref.referenceName.startsWith('@python-path.')).length).toBe(6);
expect(refs(native!)).toEqual(refs(wasm)); });

it('rejects raw and escaped NUL environment keys in both extractors', async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['python']);
  const nul = String.fromCharCode(0);
  const keys = [nul, '\\0', '\\x00', '\\u0000'];
  const source = [
    'import os, importlib.util, runpy',
    ...keys.flatMap((key, i) => [
      `runpy.run_path(os.environ.get('bad${key}key${i}', '/usr/local/sbin/rank.py'))`,
      `importlib.util.spec_from_file_location('m', os.environ.get('bad${key}key${i}', '/usr/local/sbin/rank.py'))`,
    ]),
  ].join('\n');
  const hasPythonPathRefs = (result: { unresolvedReferences: { referenceName: string }[] }) =>
    result.unresolvedReferences.some(({ referenceName }) => referenceName.startsWith('@python-path.'));
  process.env.CODEGRAPH_KERNEL = '0';
  resetKernelForTests();
  const wasm = extractFromSource('watch.py', source, 'python');
  expect(hasPythonPathRefs(wasm)).toBe(false);
  if (nativeKernel) {
    delete process.env.CODEGRAPH_KERNEL;
    process.env.CODEGRAPH_KERNEL_LANGS = 'python';
    resetKernelForTests();
    const native = tryKernelExtract('watch.py', source, 'python');
    expect(native).not.toBeNull();
    expect(hasPythonPathRefs(native!)).toBe(false);
  }
});
