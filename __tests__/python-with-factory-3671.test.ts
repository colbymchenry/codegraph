import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let root = '';
let cg: CodeGraph;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-with-3671-'));
  fs.writeFileSync(path.join(root, 'pool.py'), `class Pool:
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def request(self): pass
    def close(self): pass

class Other:
    def request(self): pass

class Child(Pool):
    def __enter__(self): return Other()

def make_child() -> Pool:
    return Child()

def make_shadow(Pool) -> Pool:
    return Pool()

def make_indirect() -> Pool:
    return make_child()

class Delegating:
    def __enter__(self): return Other()
    def __exit__(self, *args): pass

class Both:
    def __enter__(self): return self
    def __exit__(self, *args): pass
    async def __aenter__(self): return Other()
    async def __aexit__(self, *args): pass
    def request(self): pass

def make_pool() -> Pool:
    return Pool()
`);
  fs.writeFileSync(path.join(root, 'use.py'), `from pool import Pool, Delegating, Both, make_pool, make_child, make_shadow, make_indirect

def factory():
    with make_pool() as p:
        p.request()

def factory_subclass():
    with make_child() as p:
        p.request()

def factory_shadowed():
    with make_shadow(Pool) as p:
        p.request()

def factory_indirect():
    with make_indirect() as p:
        p.request()

def wrapped():
    with Pool(
    ) as p:
        p.request()

def nested():
    with Pool() as p:
        def nested_inner():
            p.request()
        nested_inner()

def builtin_named():
    with Pool() as p:
        p.close()

def delegated():
    with Delegating() as p:
        p.request()

def shadowed(Pool):
    with Pool() as p:
        p.request()

async def mixed_protocol():
    with Both() as p:
        p.request()
    async with Both() as q:
        q.request()
`);
  fs.writeFileSync(path.join(root, 'rebound.py'), `from pool import Pool, Delegating
Pool = Delegating

def rebound():
    with Pool() as p:
        p.request()
`);
  fs.writeFileSync(path.join(root, 'dynamic.py'), `from pool import Pool, Delegating
globals()['Pool'] = Delegating

def dynamic():
    with Pool() as p:
        p.request()
`);
  fs.writeFileSync(path.join(root, 'alt.py'), `class Pool:
    def __enter__(self): return self
    def request(self): pass
`);
  fs.writeFileSync(path.join(root, 'ambiguous.py'), `from pool import Pool
from alt import Pool

def ambiguous():
    with Pool() as p:
        p.request()
`);
  fs.writeFileSync(path.join(root, 'base.py'), `class Other:
    def request(self): pass
class Base:
    def __enter__(self): return self
    def request(self): pass
`);
  fs.writeFileSync(path.join(root, 'middle.py'), `from base import Base
class Middle(Base): pass
`);
  fs.writeFileSync(path.join(root, 'leaf.py'), `from middle import Middle
class Leaf(Middle): pass
`);
  fs.writeFileSync(path.join(root, 'inherited.py'), `from leaf import Leaf
def make_leaf() -> Leaf:
    return Leaf()
def inherited():
    with make_leaf() as p:
        p.request()
`);
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function calls(name: string, file = 'use.py'): string[] {
  const from = cg.getNodesInFile(file).filter(n => n.name === name && n.kind === 'function');
  expect(from).toHaveLength(1);
  return cg.getOutgoingEdges(from[0]!.id).filter(e => e.kind === 'calls')
    .map(e => cg.getNode(e.target)).filter(n => n?.kind === 'method')
    .map(n => n!.qualifiedName).sort();
}

describe('a with target follows the value returned by the context manager (#3671)', () => {
  it('handles an annotated factory', () => expect(calls('factory')).toContain('Pool::request'));
  it('does not assume a factory annotation proves which enter method is called', () => {
    expect(calls('factory_subclass')).not.toContain('Pool::request');
  });
  it('does not infer a constructor shadowed inside a factory', () => {
    expect(calls('factory_shadowed')).not.toContain('Pool::request');
  });
  it('does not treat an indirect annotated return as an exact manager', () => {
    expect(calls('factory_indirect')).not.toContain('Pool::request');
  });
  it('handles a wrapped header', () => expect(calls('wrapped')).toContain('Pool::request'));
  it('handles use in a nested function', () => expect(calls('nested_inner')).toContain('Pool::request'));
  it('handles a builtin-named method', () => expect(calls('builtin_named')).toContain('Pool::close'));
  it('does not mistake the manager for a different value returned by __enter__', () => {
    expect(calls('delegated')).not.toContain('Delegating::request');
    expect(calls('delegated')).not.toContain('Pool::request');
  });
  it('does not infer from a shadowed constructor', () => expect(calls('shadowed')).not.toContain('Pool::request'));
  it('does not infer from an imported constructor rebound at module scope', () => {
    expect(calls('rebound', 'rebound.py')).not.toContain('Pool::request');
  });
  it('does not infer from a constructor rebound through globals', () => {
    expect(calls('dynamic', 'dynamic.py')).not.toContain('Pool::request');
  });
  it('does not infer the wrong class from competing imports', () => {
    const from = cg.getNodesInFile('ambiguous.py').find(n => n.name === 'ambiguous' && n.kind === 'function')!;
    const targets = cg.getOutgoingEdges(from.id).map(e => cg.getNode(e.target)).filter(n => n?.name === 'request');
    expect(targets.some(n => n?.filePath === 'pool.py')).toBe(false);
  });
  it('does not confuse synchronous and asynchronous enter methods', () => {
    expect(calls('mixed_protocol')).toEqual(['Both::request']);
  });
  it('updates and restores a factory target after __enter__ changes', async () => {
    const file = path.join(root, 'pool.py');
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, original.replace('def __enter__(self): return self', 'def __enter__(self): return Other()'));
    await cg.sync();
    expect(calls('factory')).not.toContain('Pool::request');
    fs.writeFileSync(file, original);
    await cg.sync();
    expect(calls('factory')).toContain('Pool::request');
  });
  it('invalidates a factory target when its constructor return changes', async () => {
    const file = path.join(root, 'pool.py');
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, original.replace('def make_pool() -> Pool:\n    return Pool()', 'def make_pool() -> Pool:\n    return Child()'));
    await cg.sync();
    expect(calls('factory')).not.toContain('Pool::request');
    fs.writeFileSync(file, original);
    await cg.sync();
    expect(calls('factory')).toContain('Pool::request');
  });
  it('rechecks an inherited enter method after a distant base changes', async () => {
    expect(calls('inherited', 'inherited.py')).toContain('Base::request');
    const file = path.join(root, 'base.py');
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, original.replace('def __enter__(self): return self', 'def __enter__(self): return Other()'));
    await cg.sync();
    expect(calls('inherited', 'inherited.py')).not.toContain('Base::request');
  });
});
