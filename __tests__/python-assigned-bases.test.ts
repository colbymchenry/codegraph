import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-py-assigned-bases-'));
  const files: Record<string, string> = {
    'storage.py': 'class Base:\n    pass\n',
    'models.py': 'from sqlalchemy.orm import declarative_base\nBase = declarative_base()\nclass User(Base):\n    pass\n',
    'alias.py': 'class Row:\n    pass\nBase = Row\nclass Item(Base):\n    pass\n',
    'factory.py': 'def build(Base):\n    class Built(Base):\n        pass\n    return Built\n',
    'qualified.py': 'import storage\nBase = storage.Base\nclass Qualified(Base):\n    pass\n',
    'fallback.py': 'try:\n    from storage import Base\nexcept ImportError:\n    Base = object\nclass Fallback(Base):\n    pass\n',
    'local.py': 'class Row:\n    pass\ndef build():\n    Base = Row\n    class Local(Base):\n        pass\n    return Local\n',
    'shadow.py': 'class Base:\n    pass\ndef build(Base):\n    class Shadowed(Base):\n        pass\n    return Shadowed\n',
    'redeclared.py': 'class Row:\n    pass\nBase = Row\nclass Base:\n    pass\nclass Child(Base):\n    pass\n',
    'unrelated.py': 'class Row:\n    pass\nBase = Row\nclass Other:\n    pass\nclass Child(Base):\n    pass\n',
    'nested.py': 'class Row:\n    pass\nBase = Row\nclass Outer:\n    class Base:\n        pass\nclass Child(Base):\n    pass\n',
    'local-redeclared.py': 'class Row:\n    pass\ndef build():\n    Base = Row\n    class Base:\n        pass\n    class Child(Base):\n        pass\n    return Child\n',
    'wrapped-shadow.py': 'class Row:\n    pass\nBase = Row\nclass Base(\n    Base\n):\n    pass\n',
  };
  for (const [file, source] of Object.entries(files)) fs.writeFileSync(path.join(root, file), source);
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function bases(file: string, name: string): string[] {
  const cls = cg.getNodesInFile(file).find(n => n.kind === 'class' && n.name === name);
  expect(cls).toBeDefined();
  return cg.getOutgoingEdges(cls!.id).filter(e => e.kind === 'extends').map(e => {
    const target = cg.getNode(e.target)!;
    return `${target.filePath}:${target.name}`;
  });
}

describe('Python assigned base names (#3917)', () => {
  it('does not give a factory result an unrelated namesake parent', () => {
    expect(bases('models.py', 'User')).toEqual([]);
  });
  it('follows a class alias to its actual parent', () => {
    expect(bases('alias.py', 'Item')).toEqual(['alias.py:Row']);
  });
  it('does not give a parameter an unrelated namesake parent', () => {
    expect(bases('factory.py', 'Built')).toEqual([]);
  });
  it('keeps an alias of a qualified project class', () => {
    expect(bases('qualified.py', 'Qualified')).toEqual(['storage.py:Base']);
  });
  it('keeps a project import with a fallback assignment', () => {
    expect(bases('fallback.py', 'Fallback')).toEqual(['storage.py:Base']);
  });
  it('follows an alias assigned in the enclosing function', () => {
    expect(bases('local.py', 'Local')).toEqual(['local.py:Row']);
  });
  it('honors a parameter shadowing a class in the same file', () => {
    expect(bases('shadow.py', 'Shadowed')).toEqual([]);
  });
  it('keeps a class declaration that replaces an earlier alias', () => {
    expect(bases('redeclared.py', 'Child')).toEqual(['redeclared.py:Base']);
  });
  it('does not replace an alias with a later unrelated class', () => {
    expect(bases('unrelated.py', 'Child')).toEqual(['unrelated.py:Row']);
  });
  it('does not replace an alias with a class in another class scope', () => {
    expect(bases('nested.py', 'Child')).toEqual(['nested.py:Row']);
  });
  it('keeps a class declaration that replaces an alias in the same function', () => {
    expect(bases('local-redeclared.py', 'Child')).toEqual(['local-redeclared.py:Base']);
  });
  it('reads the base before a wrapped class statement binds its own name', () => {
    expect(bases('wrapped-shadow.py', 'Base')).toEqual(['wrapped-shadow.py:Row']);
  });
});
