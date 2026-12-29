import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const base = 'class Base:\n    @classmethod\n    def hit(cls): return cls\n';
const imported = 'def hit(): return 1\n';
const child = 'class Child(Base):\n    from a import hit\n';

function callerSource(declaration: string): string {
  return 'from z import Base\n' + declaration + 'def run():\n    return Child.hit()\n';
}

async function withProject(files: Record<string, string>, check: (graph: CodeGraph, root: string) => void | Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-class-member-import-'));
  let graph: CodeGraph | undefined;
  try {
    for (const [file, source] of Object.entries(files)) {
      fs.writeFileSync(path.join(root, file), source);
    }
    graph = await CodeGraph.init(root, { index: true });
    await check(graph, root);
  } finally {
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function callTargets(graph: CodeGraph): string[] {
  const caller = graph.getNodesInFile('user.py').find(node => node.name === 'run')!;
  return graph.getOutgoingEdgesFrom([caller.id], ['calls']).map(edge => {
    const node = graph.getNode(edge.target)!;
    return `${node.filePath}:${node.qualifiedName}`;
  });
}

describe('Python class member from-imports', () => {
  it.each([
    'from other import(hit)',
    'from other import(work as hit)',
    'from other import(\n        work as hit,\n    )',
    'if enabled:\n        from other import(hit)',
    'from other import (work as hit)',
    'from other import(work as hit); marker = 1',
  ])('leaves competing class bindings to existing dispatch in %j', async (competing) => {
    await withProject({
      'lib.py': 'def work(): return 1\n', 'other.py': 'def work(): return 2\ndef hit(): return 3\n', 'z.py': base,
      'user.py': callerSource(`class Child(Base):\n    from lib import work as hit\n    ${competing}\n`),
    }, graph => {
      expect(callTargets(graph)).toEqual(['z.py:Base::hit']);
    });
  });

  it.each([' ', '\n    '])('uses a lone compact class import (%j)', async (gap) => {
    await withProject({
      'lib.py': 'def work(): return 1\n', 'z.py': base,
      'user.py': callerSource(`class Child(Base):${gap}from lib import(work as hit)\n`),
    }, graph => {
      expect(callTargets(graph)).toEqual(['lib.py:work']);
    });
  });

  it('leaves a decorated subclass to existing dispatch', async () => {
    const declaration = 'def wrap(cls): return Base\n@wrap\nclass Child(Base): from a import hit\n';
    await withProject({ 'a.py': imported, 'z.py': base, 'user.py': callerSource(declaration) }, graph => {
      expect(callTargets(graph)).toEqual(['z.py:Base::hit']);
    });
  });

  it.each([
    ['another class', child + 'class Other(Base):\n    from b import hit\n'],
    ['a method-local import', child + '    def other(self):\n        from b import hit\n'],
    ['another inline class sharing the base', 'class Child(Base): from a import hit\nclass Other(Base): from b import other\n'],
    ['a method-local assignment', child + '    def other(self):\n        hit = 3\n'],
  ])('keeps the direct class binding with %s', async (_label, declaration) => {
    await withProject({ 'a.py': imported, 'b.py': 'def hit(): pass\ndef other(): pass\n', 'z.py': base, 'user.py': callerSource(declaration) }, graph => {
      expect(callTargets(graph)).toEqual(['a.py:hit']);
    });
  });

  it('uses an alias that shares its module spelling', async () => {
    await withProject({ 'hit.py': 'def work(): return 1\n', 'z.py': base,
      'user.py': callerSource('class Child(Base):\n    from hit import work as hit\n') }, graph => {
      expect(callTargets(graph)).toEqual(['hit.py:work']);
    });
  });

  it('leaves a decorated import to existing dispatch', async () => {
    await withProject({ 'a.py': 'def wrap(fn): return None\n@wrap\ndef hit(): return 1\n', 'z.py': base,
      'user.py': callerSource(child) }, graph => {
      expect(callTargets(graph)).toEqual(['z.py:Base::hit']);
    });
  });

  it.each([' ', '\n    '])('refreshes an aliased class import when its file appears, vanishes and returns (%j)', async (gap) => {
    const files = { 'z.py': base, 'user.py': callerSource(`class Child(Base):${gap}from lib import work as hit\n`) };
    await withProject(files, async (graph, root) => {
      expect(callTargets(graph)).toEqual(['z.py:Base::hit']);
      const foreign = path.join(root, 'foreign');
      fs.mkdirSync(foreign);
      fs.writeFileSync(path.join(foreign, '__init__.py'), '');
      fs.writeFileSync(path.join(foreign, 'lib.py'), 'def work(): return -1\n');
      await graph.sync({ paths: ['foreign/__init__.py', 'foreign/lib.py'] });
      expect(callTargets(graph)).toEqual(['z.py:Base::hit']);
      const donor = path.join(root, 'lib.py');
      for (const [step, exists] of [true, false, true].entries()) {
        const source = `def work(): return ${step}\n`;
        if (exists) {
          fs.writeFileSync(donor, source);
          const modified = new Date(1_600_001_000_000 + step * 1000);
          fs.utimesSync(donor, modified, modified);
        } else fs.unlinkSync(donor);
        await graph.sync({ paths: ['lib.py'] });
        await withProject(exists ? { ...files, 'lib.py': source } : files, fresh => {
          const expected = exists ? ['lib.py:work'] : ['z.py:Base::hit'];
          expect(callTargets(fresh)).toEqual(expected);
          expect.soft(callTargets(graph), `sync step ${step}`).toEqual(expected);
        });
      }
    });
  });

  it('refreshes the direct import after the base is rebound and restored', async () => {
    const files = { 'a.py': imported, 'z.py': base, 'user.py': callerSource(child) };
    await withProject(files, async (graph, root) => {
      expect(callTargets(graph)).toEqual(['a.py:hit']);
      const target = path.join(root, 'z.py');
      for (const [step, source] of [base + 'Base = None\n', base].entries()) {
        fs.writeFileSync(target, source);
        const modified = new Date(1_600_002_000_000 + step * 1000);
        fs.utimesSync(target, modified, modified);
        await graph.sync({ paths: ['z.py'] });
        await withProject({ ...files, 'z.py': source }, fresh => {
          const expected = step ? ['a.py:hit'] : ['z.py:Base::hit'];
          expect(callTargets(fresh)).toEqual(expected);
          expect(callTargets(graph)).toEqual(expected);
        });
      }
    });
  });

  it.each([
    ['indented import', child],
    ['inline import', 'class Child(Base): from a import hit\n'],
  ])('uses an %s before an inherited method', async (_label, declaration) => {
    await withProject({ 'a.py': imported, 'z.py': base, 'user.py': callerSource(declaration) }, graph => {
      expect(callTargets(graph)).toEqual(['a.py:hit']);
    });
  });

  it.each([
    'class Child(Base):\n    from target import actual as hit\n    def unrelated(self): pass\n',
    'class Child(Base): from target import actual as hit\n',
  ])('resolves the imported name behind an alias in %s', async (declaration) => {
    await withProject({
      'other.py': 'def actual(): return 2\ndef hit(): return 3\n',
      'target.py': 'def actual(): return 1\n',
      'z.py': base,
      'user.py': callerSource(declaration),
    }, graph => {
      expect(callTargets(graph)).toEqual(['target.py:actual']);
    });
  });

  it('inherits the method when an import is local to a method', async () => {
    const declaration = 'class Child(Base):\n    def unrelated(self):\n        from a import hit\n';
    await withProject({ 'a.py': imported, 'z.py': base, 'user.py': callerSource(declaration) }, graph => {
      expect(callTargets(graph)).toEqual(['z.py:Base::hit']);
    });
  });

  it('keeps an own method when it shares the import binding name', async () => {
    const declaration = child + '    @staticmethod\n    def hit(): return 2\n';
    await withProject({ 'a.py': imported, 'z.py': base, 'user.py': callerSource(declaration) }, graph => {
      expect(callTargets(graph)).toEqual(['user.py:Child::hit']);
    });
  });

  it('refreshes call targets when the class import or the imported file changes and is restored', async () => {
    const files = { 'a.py': imported, 'b.py': 'def hit(): return 2\n', 'z.py': base, 'user.py': callerSource(child) };
    await withProject(files, async (graph, root) => {
      expect(callTargets(graph)).toEqual(['a.py:hit']);
      const changes = [
        { file: 'user.py', source: callerSource(child.replace('from a', 'from b')), expected: ['b.py:hit'] },
        { file: 'user.py', source: files['user.py'], expected: ['a.py:hit'] },
        { file: 'a.py', source: 'def other(): return 1\n', expected: ['z.py:Base::hit'] },
        { file: 'a.py', source: files['a.py'], expected: ['a.py:hit'] },
      ];
      for (const [step, { file, source, expected }] of changes.entries()) {
        const target = path.join(root, file);
        const modified = new Date(1_600_000_000_000 + step * 1000);
        fs.writeFileSync(target, source);
        fs.utimesSync(target, modified, modified);
        await graph.sync({ paths: [file] });
        await withProject({ ...files, [file]: source }, fresh => {
          expect(callTargets(fresh)).toEqual(expected);
          expect(callTargets(graph)).toEqual(callTargets(fresh));
        });
      }
    });
  });
});
