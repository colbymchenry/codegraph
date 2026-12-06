import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let root = '';
let cg: CodeGraph;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-script-alias-'));
  fs.mkdirSync(path.join(root, 'tools', 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tools', 'report.py'), 'def load(path): return path\nclass Row: pass\n');
  fs.writeFileSync(path.join(root, 'tools', 'tests', 'use.py'), `import report as rp
def use():
    rp.load('a')
    rp.Row()
def shadow(rp):
    rp.load('b')
`);
  fs.writeFileSync(path.join(root, 'tools', 'tests', 'unknown.py'), `import report as rp
def unknown():
    rp.load('a')
    rp.not_in_report()
`);
  fs.writeFileSync(path.join(root, 'tools', 'tests', 'shadow_only.py'), `import report as rp
def shadow_only(rp):
    rp.load('a')
`);
  fs.writeFileSync(path.join(root, 'tools', 'tests', 'missing_value.py'), `import report as rp
def missing_value():
    rp.load('a')
    return rp.missing
`);
  fs.writeFileSync(path.join(root, 'tools', 'tests', 'rebound.py'), `import report as rp
rp = object()
def rebound():
    rp.load('a')
`);
  fs.writeFileSync(path.join(root, 'tools', 'tests', 'tuple_rebound.py'), `import report as rp
rp, other = object(), 1
def tuple_rebound():
    rp.load('a')
`);
  fs.writeFileSync(path.join(root, 'tools', 'tests', 'class_rebound.py'), `import report as rp
class Container:
    rp = object()
    value = rp.load('a')
`);
  fs.writeFileSync(path.join(root, 'tools', 'tests', 'exec_rebound.py'), `import report as rp
exec('rp = object()')
def exec_rebound():
    rp.load('a')
`);
  fs.writeFileSync(path.join(root, 'tools', 'tests', 'locals_rebound.py'), `import report as rp
locals()['rp'] = object()
def locals_rebound():
    rp.load('a')
`);
  fs.writeFileSync(path.join(root, 'tools', 'tests', 'doc_only.py'), `import report as rp
example = 'rp.load(1)'
def doc_only():
    pass
`);
  fs.writeFileSync(path.join(root, 'tools', 'tests', 'bare.py'), `import report
def bare():
    report.load('a')
`);
  fs.writeFileSync(path.join(root, 'tools', 'tests', 'dynamic.py'), `import report as rp
def dynamic(key):
    rp.load('a')
    return getattr(rp, key)
`);
  fs.writeFileSync(path.join(root, 'tools', 'tests', 'dynamic_multiline.py'), `import report as rp
def dynamic_multiline(key):
    rp.load('a')
    return getattr(
        rp, key)
`);
  fs.writeFileSync(path.join(root, 'tools', 'tests', 'attribute_multiline.py'), `import report as rp
def attribute_multiline():
    rp.load('a')
    return (rp
            .missing)
`);
  fs.writeFileSync(path.join(root, 'tools', 'tests', 'global_rebound.py'), `import report as rp
def change(value):
    global rp
    rp = value
def global_rebound():
    rp.load('a')
`);
  fs.writeFileSync(path.join(root, 'tools', 'tests', 'fstring.py'), `import report as rp
def fstring():
    rp.load('a')
    return f"{rp.missing}"
`);
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function targets(file: string, caller: string): string[] {
  const node = cg.getNodesInFile(file).find(n => n.name === caller && n.kind === 'function');
  expect(node).toBeDefined();
  return cg.getOutgoingEdges(node!.id)
    .filter(e => e.kind === 'calls' || e.kind === 'instantiates')
    .map(e => cg.getNode(e.target))
    .filter(n => n?.filePath === 'tools/report.py')
    .map(n => n!.name).sort();
}

describe('a script importing an ancestor module by alias (#3667)', () => {
  it('links module attributes that prove the module', () => {
    expect(targets('tools/tests/use.py', 'use')).toEqual(['Row', 'load']);
  });
  it('does not lend the module binding to a shadowing parameter', () => {
    expect(targets('tools/tests/use.py', 'shadow')).toEqual([]);
  });
  it('does not bind a module when an accessed attribute is missing', () => {
    expect(targets('tools/tests/unknown.py', 'unknown')).toEqual([]);
  });
  it('does not use a shadowed access as evidence for the import', () => {
    const file = cg.getNodesInFile('tools/tests/shadow_only.py').find(n => n.kind === 'file');
    expect(file).toBeDefined();
    const targets = cg.getOutgoingEdges(file!.id).map(e => cg.getNode(e.target));
    expect(targets.some(n => n?.filePath === 'tools/report.py')).toBe(false);
  });
  it('requires non-call attribute reads to exist as well', () => {
    expect(targets('tools/tests/missing_value.py', 'missing_value')).toEqual([]);
  });
  it('does not treat a rebound alias as the imported module', () => {
    expect(targets('tools/tests/rebound.py', 'rebound')).toEqual([]);
  });
  it('does not bind an alias reassigned through tuple unpacking', () => {
    expect(targets('tools/tests/tuple_rebound.py', 'tuple_rebound')).toEqual([]);
  });
  it('does not bind an alias shadowed in a class body', () => {
    const nodes = cg.getNodesInFile('tools/tests/class_rebound.py');
    expect(nodes.flatMap(n => cg.getOutgoingEdges(n.id))
      .some(e => cg.getNode(e.target)?.filePath === 'tools/report.py')).toBe(false);
  });
  it.each(['exec_rebound', 'locals_rebound'])('does not infer through a dynamic namespace write (%s)', (file) => {
    expect(targets(`tools/tests/${file}.py`, file)).toEqual([]);
  });
  it('does not treat a string as evidence for an import', () => {
    const file = cg.getNodesInFile('tools/tests/doc_only.py').find(n => n.kind === 'file')!;
    expect(cg.getOutgoingEdges(file.id).some(e => cg.getNode(e.target)?.filePath === 'tools/report.py')).toBe(false);
  });
  it('also handles a plain unaliased module import', () => {
    expect(targets('tools/tests/bare.py', 'bare')).toEqual(['load']);
  });
  it('does not infer a module whose accessed attribute cannot be known', () => {
    expect(targets('tools/tests/dynamic.py', 'dynamic')).toEqual([]);
  });
  it('detects a dynamic access split across lines', () => {
    expect(targets('tools/tests/dynamic_multiline.py', 'dynamic_multiline')).toEqual([]);
  });
  it('detects an attribute access split across lines', () => {
    expect(targets('tools/tests/attribute_multiline.py', 'attribute_multiline')).toEqual([]);
  });
  it('does not bind an alias reassigned by a global statement', () => {
    expect(targets('tools/tests/global_rebound.py', 'global_rebound')).toEqual([]);
  });
  it('counts an attribute read inside an f-string', () => {
    expect(targets('tools/tests/fstring.py', 'fstring')).toEqual([]);
  });
  it('refreshes namespace evidence when the importing file changes', async () => {
    const file = path.join(root, 'tools', 'tests', 'bare.py');
    fs.writeFileSync(file, "import report\ndef bare():\n    report.load('a')\n    report.missing()\n");
    await cg.sync();
    expect(targets('tools/tests/bare.py', 'bare')).toEqual([]);
    fs.writeFileSync(file, "import report\ndef bare():\n    report.load('a')\n");
    await cg.sync();
    expect(targets('tools/tests/bare.py', 'bare')).toEqual(['load']);
  });
  it('revisits existing calls when the module loses and regains an accessed name', async () => {
    const file = path.join(root, 'tools', 'report.py');
    fs.writeFileSync(file, 'class Row: pass\n');
    await cg.sync();
    expect(targets('tools/tests/use.py', 'use')).toEqual([]);
    fs.writeFileSync(file, 'def load(path): return path\nclass Row: pass\n');
    await cg.sync();
    expect(targets('tools/tests/use.py', 'use')).toEqual(['Row', 'load']);
  });
});
