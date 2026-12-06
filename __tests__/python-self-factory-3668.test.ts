import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let dir: string;
let graph: CodeGraph | null = null;

async function targets(service: string, caller: string, extra: Record<string, string> = {}): Promise<string[]> {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-self-factory-'));
  const files: Record<string, string> = {
    'pools.py': 'class ConnectionPool:\n    def acquire(self):\n        return "real"\n',
    'fakes.py': 'class Pool:\n    def acquire(self):\n        return "fake"\n',
    'service.py': service,
    ...extra,
  };
  for (const [name, contents] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), contents);
  graph = await CodeGraph.init(dir, { index: true });
  graph.resolveReferences();
  return currentTargets(caller);
}

function currentTargets(caller: string): string[] {
  const node = graph!.getNodesByKind('method').find((n) => n.qualifiedName === caller);
  expect(node).toBeDefined();
  return graph!.getOutgoingEdges(node!.id).filter((e) => e.kind === 'calls')
    .map((e) => graph!.getNode(e.target))
    .filter((n) => n?.name === 'acquire')
    .map((n) => `${n!.qualifiedName}@${n!.filePath}`);
}

afterEach(() => {
  graph?.close();
  graph = null;
  if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('a Python local from self.helper() (#3668)', () => {
  it.each(['pool', 'p'])('follows the helper return type for %s rather than guessing the local name', async (local) => {
    const service = `from pools import ConnectionPool\n\nclass Service:\n    def make_pool(self) -> ConnectionPool:\n        return ConnectionPool()\n\n    def run(self):\n        ${local} = self.make_pool()\n        return ${local}.acquire()\n`;
    expect(await targets(service, 'Service::run')).toEqual(['ConnectionPool::acquire@pools.py']);
  });

  it.each(['pool', 'p'])('does not choose either return type when a subclass overrides the helper (%s)', async (local) => {
    const service = `from pools import ConnectionPool\nfrom fakes import Pool\n\nclass Service:\n    def make_pool(self) -> ConnectionPool:\n        return ConnectionPool()\n\n    def run(self):\n        ${local} = self.make_pool()\n        return ${local}.acquire()\n\nclass Child(Service):\n    def make_pool(self) -> Pool:\n        return Pool()\n`;
    expect(await targets(service, 'Service::run')).toEqual([]);
  });

  it('does not infer from a static method whose parameter happens to be named self', async () => {
    const service = 'from pools import ConnectionPool\n\nclass Service:\n    def make_pool(self) -> ConnectionPool:\n        return ConnectionPool()\n\n    @staticmethod\n    def run(self):\n        p = self.make_pool()\n        return p.acquire()\n';
    expect(await targets(service, 'Service::run')).toEqual([]);
  });

  it('does not infer from a class method whose parameter happens to be named self', async () => {
    const service = 'from pools import ConnectionPool\n\nclass Service:\n    def make_pool(self) -> ConnectionPool:\n        return ConnectionPool()\n\n    @classmethod\n    def run(self):\n        p = self.make_pool()\n        return p.acquire()\n';
    expect(await targets(service, 'Service::run')).toEqual([]);
  });

  it('does not treat a second parameter named self as the receiver', async () => {
    const service = 'from pools import ConnectionPool\n\nclass Service:\n    def make_pool(self) -> ConnectionPool:\n        return ConnectionPool()\n\n    def run(instance, self):\n        p = self.make_pool()\n        return p.acquire()\n';
    expect(await targets(service, 'Service::run')).toEqual([]);
  });

  it('ignores a helper of an unrelated class', async () => {
    const service = 'from pools import ConnectionPool\nfrom fakes import Pool\n\nclass Service:\n    def make_pool(self) -> ConnectionPool:\n        return ConnectionPool()\n\n    def run(self):\n        p = self.make_pool()\n        return p.acquire()\n\nclass Other:\n    def make_pool(self) -> Pool:\n        return Pool()\n';
    expect(await targets(service, 'Service::run')).toEqual(['ConnectionPool::acquire@pools.py']);
  });

  it('does not treat a property as a method returning the constructed object', async () => {
    const service = 'from pools import ConnectionPool\n\nclass Service:\n    @property\n    def make_pool(self) -> ConnectionPool:\n        return ConnectionPool()\n\n    def run(self):\n        p = self.make_pool()\n        return p.acquire()\n';
    expect(await targets(service, 'Service::run')).toEqual([]);
  });

  it('does not infer through an attribute override in a subclass', async () => {
    const service = 'from pools import ConnectionPool\nfrom fakes import Pool\n\nclass Service:\n    def make_pool(self) -> ConnectionPool:\n        return ConnectionPool()\n\n    def run(self):\n        p = self.make_pool()\n        return p.acquire()\n\nclass Child(Service):\n    make_pool = lambda self: Pool()\n';
    expect(await targets(service, 'Service::run')).toEqual([]);
  });

  it('does not infer through a property override in a subclass', async () => {
    const service = 'from pools import ConnectionPool\nfrom fakes import Pool\n\nclass Service:\n    def make_pool(self) -> ConnectionPool:\n        return ConnectionPool()\n\n    def run(self):\n        p = self.make_pool()\n        return p.acquire()\n\nclass Child(Service):\n    @property\n    def make_pool(self) -> Pool:\n        return Pool()\n';
    expect(await targets(service, 'Service::run')).toEqual([]);
  });

  it('rechecks a previously resolved call when a new subclass overrides the helper', async () => {
    const service = 'from pools import ConnectionPool\n\nclass Service:\n    def make_pool(self) -> ConnectionPool:\n        return ConnectionPool()\n\n    def run(self):\n        p = self.make_pool()\n        return p.acquire()\n';
    expect(await targets(service, 'Service::run')).toEqual(['ConnectionPool::acquire@pools.py']);
    fs.writeFileSync(path.join(dir, 'child.py'), 'from service import Service\nfrom fakes import Pool\n\nclass Child(Service):\n    def make_pool(self) -> Pool:\n        return Pool()\n');
    await graph!.sync();
    expect(currentTargets('Service::run')).toEqual([]);
  });

  it('retries an ambiguous call when the overriding subclass is removed', async () => {
    const service = 'from pools import ConnectionPool\n\nclass Service:\n    def make_pool(self) -> ConnectionPool:\n        return ConnectionPool()\n\n    def run(self):\n        p = self.make_pool()\n        return p.acquire()\n';
    const child = 'from service import Service\nfrom fakes import Pool\n\nclass Child(Service):\n    def make_pool(self) -> Pool:\n        return Pool()\n';
    expect(await targets(service, 'Service::run', { 'child.py': child })).toEqual([]);
    fs.unlinkSync(path.join(dir, 'child.py'));
    await graph!.sync();
    expect(currentTargets('Service::run')).toEqual(['ConnectionPool::acquire@pools.py']);
  });

  it('rechecks when an existing subclass adds and removes an override', async () => {
    const service = 'from pools import ConnectionPool\n\nclass Service:\n    def make_pool(self) -> ConnectionPool:\n        return ConnectionPool()\n\n    def run(self):\n        p = self.make_pool()\n        return p.acquire()\n';
    const initial = 'from service import Service\nclass Child(Service):\n    pass\n';
    const overridden = 'from service import Service\nfrom fakes import Pool\nclass Child(Service):\n    def make_pool(self) -> Pool:\n        return Pool()\n';
    expect(await targets(service, 'Service::run', { 'child.py': initial })).toEqual(['ConnectionPool::acquire@pools.py']);
    fs.writeFileSync(path.join(dir, 'child.py'), overridden);
    await graph!.sync();
    expect(currentTargets('Service::run')).toEqual([]);
    fs.writeFileSync(path.join(dir, 'child.py'), initial);
    await graph!.sync();
    expect(currentTargets('Service::run')).toEqual(['ConnectionPool::acquire@pools.py']);
  });

  it('rechecks when a grandchild is added and removed', async () => {
    const service = 'from pools import ConnectionPool\n\nclass Service:\n    def make_pool(self) -> ConnectionPool:\n        return ConnectionPool()\n\n    def run(self):\n        p = self.make_pool()\n        return p.acquire()\n';
    const child = 'from service import Service\nclass Child(Service):\n    pass\n';
    const grandchild = 'from child import Child\nfrom fakes import Pool\nclass Grandchild(Child):\n    def make_pool(self) -> Pool:\n        return Pool()\n';
    expect(await targets(service, 'Service::run', { 'child.py': child })).toEqual(['ConnectionPool::acquire@pools.py']);
    fs.writeFileSync(path.join(dir, 'grandchild.py'), grandchild);
    await graph!.sync();
    expect(currentTargets('Service::run')).toEqual([]);
    fs.unlinkSync(path.join(dir, 'grandchild.py'));
    await graph!.sync();
    expect(currentTargets('Service::run')).toEqual(['ConnectionPool::acquire@pools.py']);
  });
});
