import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  'pkg/routers.py': `class CompiledRouter:
    def add_route(self, uri):
        return uri

LocalAlias = CompiledRouter
Changing = CompiledRouter
Changing = unknown
CycleA = CycleB
CycleB = CycleA
ExternallyChanged = CompiledRouter
PatchedAlias = CompiledRouter
`,
  'pkg/__init__.py': `from .routers import CompiledRouter
DefaultRouter = CompiledRouter
`,
  'pkg/relative.py': `from . import DefaultRouter

def relative_alias():
    r = DefaultRouter()
    r.add_route('/')
`,
  'pkg/dynamic.py': `from .routers import CompiledRouter
DynamicAlias = CompiledRouter
globals()['DynamicAlias'] = make_router()
`,
  'pkg/rebound.py': `from .routers import CompiledRouter
GlobalAlias = CompiledRouter
def change():
    global GlobalAlias
    GlobalAlias = make_router()
`,
  'pkg/star.py': `from .routers import CompiledRouter
StarAlias = CompiledRouter
from .unknown import *
`,
  'pkg/multi.py': `from .routers import CompiledRouter
MixedAlias = CompiledRouter
from other_provider import (
    MixedAlias,
)
`,
  'pkg/nested.py': `class Outer:
    class Inner:
        def add_route(self, uri):
            return uri
NestedAlias = Inner
`,
  'other.py': `class Other:
    def add_route(self, uri):
        return None
`,
  'writer.py': `import pkg.routers as routers
routers.ExternallyChanged = make_router()
`,
  'tests/test_patch.py': `import pkg.routers as routers
from pkg.routers import PatchedAlias

routers.PatchedAlias = make_fake()

def patched():
    r = PatchedAlias()
    r.add_route('/')
`,
  'use.py': `from pkg.routers import CompiledRouter, LocalAlias, Changing, CycleA, ExternallyChanged, PatchedAlias
from pkg import DefaultRouter
from uninstalled_module import CompiledRouter as RemoteRouter
from pkg.dynamic import DynamicAlias
from pkg.rebound import GlobalAlias
from pkg.star import StarAlias
from pkg.multi import MixedAlias
from pkg.nested import NestedAlias

SameFileAlias = CompiledRouter
ExternalAlias = RemoteRouter

def direct():
    r = CompiledRouter()
    r.add_route('/')

def same_module_alias():
    r = LocalAlias()
    r.add_route('/')

def package_alias():
    r = DefaultRouter()
    r.add_route('/')

def same_file_alias():
    r = SameFileAlias()
    r.add_route('/')

def normal_alias():
    r = PatchedAlias()
    r.add_route('/')

def changing():
    r = Changing()
    r.add_route('/')

def cyclic():
    r = CycleA()
    r.add_route('/')

def externally_changed():
    r = ExternallyChanged()
    r.add_route('/')

def shadowed(SameFileAlias):
    r = SameFileAlias()
    r.add_route('/')

def external_alias():
    r = ExternalAlias()
    r.add_route('/')

def dynamic_alias():
    r = DynamicAlias()
    r.add_route('/')

def global_alias():
    r = GlobalAlias()
    r.add_route('/')

def star_alias():
    r = StarAlias()
    r.add_route('/')

def mixed_alias():
    r = MixedAlias()
    r.add_route('/')

def nested_alias():
    r = NestedAlias()
    r.add_route('/')
`,
};

describe.each(['default', 'wasm'])('Python class aliases type their instances (%s)', (backend) => {
  let root = '';
  let graph: CodeGraph;
  let kernel: string | undefined;

  beforeAll(async () => {
    kernel = process.env.CODEGRAPH_KERNEL;
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else delete process.env.CODEGRAPH_KERNEL;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-py-class-alias-'));
    for (const [file, source] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), source);
    }
    graph = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    graph?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
    if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernel;
  });

  it.each(['direct', 'same_module_alias', 'package_alias', 'same_file_alias', 'normal_alias', 'relative_alias'])(
    '%s reaches the actual instance method', (name) => {
      const from = graph.getNodesByName(name).find((node) => node.kind === 'function');
      expect(from).toBeDefined();
      const calls = graph.getOutgoingEdges(from!.id).filter((edge) => edge.kind === 'calls')
        .map((edge) => graph.getNode(edge.target))
        .filter((target) => target?.name === 'add_route')
        .map((target) => `${target!.filePath}::${target!.qualifiedName}`);
      expect(calls).toEqual(['pkg/routers.py::CompiledRouter::add_route']);
    },
  );

  it.each(['changing', 'cyclic', 'externally_changed', 'shadowed', 'patched', 'external_alias', 'dynamic_alias', 'global_alias', 'star_alias', 'mixed_alias', 'nested_alias'])('%s does not invent an alias target', (name) => {
    const from = graph.getNodesByName(name).find((node) => node.kind === 'function');
    const calls = graph.getOutgoingEdges(from!.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => graph.getNode(edge.target))
      .filter((target) => target?.name === 'add_route');
    expect(calls).toEqual([]);
  });

  it('re-resolves a caller after its imported alias changes', async () => {
    const file = path.join(root, 'pkg', '__init__.py');
    fs.writeFileSync(file, 'from other import Other\nDefaultRouter = Other\n');
    await graph.sync();
    const calls = (name: string) => graph.getOutgoingEdges(graph.getNodesByName(name).find((node) => node.kind === 'function')!.id)
      .filter((edge) => edge.kind === 'calls')
      .map((edge) => graph.getNode(edge.target))
      .filter((target) => target?.name === 'add_route')
      .map((target) => `${target!.filePath}::${target!.qualifiedName}`);
    for (const name of ['package_alias', 'relative_alias']) expect(calls(name)).toEqual(['other.py::Other::add_route']);
    fs.writeFileSync(file, 'DefaultRouter = unknown\n');
    await graph.sync();
    for (const name of ['package_alias', 'relative_alias']) expect(calls(name)).toEqual([]);
    fs.writeFileSync(file, FILES['pkg/__init__.py']!);
    await graph.sync();
    for (const name of ['package_alias', 'relative_alias']) expect(calls(name)).toEqual(['pkg/routers.py::CompiledRouter::add_route']);
  });

  it('does not retain an alias edge when a new module writes to the alias', async () => {
    fs.writeFileSync(path.join(root, 'new_writer.py'), 'import pkg.routers as routers\nrouters.LocalAlias = make_router()\n');
    await graph.sync();
    const from = graph.getNodesByName('same_module_alias').find((node) => node.kind === 'function');
    const calls = graph.getOutgoingEdges(from!.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => graph.getNode(edge.target)).filter((target) => target?.name === 'add_route');
    expect(calls).toEqual([]);
    fs.writeFileSync(path.join(root, 'new_writer.py'), '# no more writes\n');
    await graph.sync();
    const noWrite = graph.getOutgoingEdges(from!.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => graph.getNode(edge.target)).filter((target) => target?.name === 'add_route');
    expect(noWrite.map(target => target!.qualifiedName)).toEqual(['CompiledRouter::add_route']);
    fs.writeFileSync(path.join(root, 'new_writer.py'), 'import pkg.routers as routers\nrouters.LocalAlias = make_router()\n');
    await graph.sync();
    expect(graph.getOutgoingEdges(from!.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => graph.getNode(edge.target)).filter((target) => target?.name === 'add_route')).toEqual([]);
    fs.unlinkSync(path.join(root, 'new_writer.py'));
    await graph.sync();
    const restored = graph.getOutgoingEdges(from!.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => graph.getNode(edge.target)).filter((target) => target?.name === 'add_route');
    expect(restored.map(target => target!.qualifiedName)).toEqual(['CompiledRouter::add_route']);
  });

  it('retries a same-file alias when an external writer is removed', async () => {
    const writer = path.join(root, 'another_writer.py');
    fs.writeFileSync(writer, 'import use\nuse.SameFileAlias = make_router()\n');
    await graph.sync();
    const from = graph.getNodesByName('same_file_alias').find((node) => node.kind === 'function');
    const calls = () => graph.getOutgoingEdges(from!.id).filter(edge => edge.kind === 'calls')
      .map(edge => graph.getNode(edge.target)).filter(target => target?.name === 'add_route');
    expect(calls()).toEqual([]);
    fs.unlinkSync(writer);
    await graph.sync();
    expect(calls().map(target => target!.qualifiedName)).toEqual(['CompiledRouter::add_route']);
  });
});
