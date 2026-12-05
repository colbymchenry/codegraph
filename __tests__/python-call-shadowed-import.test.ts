/** A Python local callable must not be linked to an imported namesake (#3649). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let root = '';
let cg: CodeGraph;

const files: Record<string, string> = {
  'pkg/__init__.py': '',
  'pkg/util.py': `def helper():
    return 1

class Style:
    pass
`,
  'pkg/main.py': `from .util import helper, Style

def by_param(helper):
    return helper()

def by_default(helper=None):
    return helper()

def by_local(fn):
    helper = fn
    return helper()

def by_loop(fns):
    for helper in fns:
        helper()

def by_enclosing(helper):
    def inner():
        return helper()
    return inner

def by_with(manager):
    with manager as helper:
        return helper()

def by_comprehension(items):
    return [helper() for helper in items]

def by_lambda():
    return lambda helper: helper()

def by_nested():
    def helper():
        return 2
    return helper()

def by_import():
    return helper()

def by_global():
    global helper
    return helper()

def by_local_import():
    from .util import helper
    return helper()

def by_class_param(Style):
    return Style()
`,
  'tests/__init__.py': '',
  'tests/fixtures.py': `import pytest

@pytest.fixture
def client():
    return lambda: None
`,
  'tests/test_api.py': `from .fixtures import client

def test_client(client):
    return client()
`,
};

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-py-call-shadow-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function callsFrom(file: string, qualified: string): string[] {
  const nodes = cg.getNodesInFile(file).filter((n) => n.qualifiedName === qualified && n.kind !== 'import');
  expect(nodes, `expected one ${qualified} in ${file}`).toHaveLength(1);
  return cg.getOutgoingEdges(nodes[0]!.id)
    .filter((edge) => edge.kind === 'calls')
    .map((edge) => cg.getNode(edge.target))
    .filter((node): node is NonNullable<typeof node> => !!node)
    .map((node) => `${node.qualifiedName}@${node.filePath}`)
    .sort();
}

describe('Python callable bindings shadowing imports', () => {
  it('does not link parameter, assignment, loop and enclosing bindings to an import', () => {
    for (const caller of ['by_param', 'by_default', 'by_local', 'by_loop', 'by_enclosing::inner', 'by_with', 'by_comprehension', 'by_lambda']) {
      expect(callsFrom('pkg/main.py', caller), caller).not.toContain('helper@pkg/util.py');
    }
  });

  it('still resolves a nested definition rather than the imported namesake', () => {
    expect(callsFrom('pkg/main.py', 'by_nested')).toContain('by_nested::helper@pkg/main.py');
    expect(callsFrom('pkg/main.py', 'by_nested')).not.toContain('helper@pkg/util.py');
  });

  it('keeps calls through a visible module, global or local import', () => {
    for (const caller of ['by_import', 'by_global', 'by_local_import']) {
      expect(callsFrom('pkg/main.py', caller), caller).toContain('helper@pkg/util.py');
    }
  });

  it('preserves the pytest fixture link', () => {
    expect(callsFrom('tests/test_api.py', 'test_client')).toContain('client@tests/fixtures.py');
  });

  it('does not invent a class call for a parameter named like an imported class', () => {
    expect(callsFrom('pkg/main.py', 'by_class_param')).toEqual([]);
  });

  it('updates the edge when an edit removes and restores the shadowing parameter', async () => {
    const file = path.join(root, 'pkg/main.py');
    fs.writeFileSync(file, files['pkg/main.py']!.replace('def by_param(helper):', 'def by_param():'));
    expect((await cg.sync()).filesModified).toBe(1);
    expect(callsFrom('pkg/main.py', 'by_param')).toContain('helper@pkg/util.py');

    fs.writeFileSync(file, files['pkg/main.py']!);
    expect((await cg.sync()).filesModified).toBe(1);
    expect(callsFrom('pkg/main.py', 'by_param')).not.toContain('helper@pkg/util.py');
  }, 60_000);
});
