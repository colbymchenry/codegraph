import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let root = '';
let cg: CodeGraph;
beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-3613-'));
  const files: Record<string, string> = {
    'pkg/__init__.py': 'from .urls import URL, URL as Alias\nfrom .sessions import Session, session\n',
    'pkg/urls.py': 'class URL:\n    def join(self, other):\n        return other\n',
    'pkg/sessions.py': 'class Session:\n    def fetch(self, url):\n        return url\n\ndef session() -> Session:\n    return Session()\n',
    'pkg/urls2.py': 'class URL:\n    def join(self, other):\n        return other\n',
    'blocked/__init__.py': 'from .model import Unsafe\nUnsafe = object\n',
    'blocked/model.py': 'class Unsafe:\n    def join(self, other):\n        return other\n',
    'loop/__init__.py': 'from .sub import Loop\n',
    'loop/sub/__init__.py': 'from .. import Loop\n',
    'x/ambig/__init__.py': 'from .model import Thing\n',
    'x/ambig/model.py': 'class Thing:\n    def join(self, other):\n        return other\n',
    'y/ambig/__init__.py': 'from .model import Thing\n',
    'y/ambig/model.py': 'class Thing:\n    def join(self, other):\n        return other\n',
    'unrelated.py': 'class Loop:\n    def join(self, other):\n        return other\n',
    'pkg/other.py': 'class Other:\n    def fetch(self, url):\n        return None\n',
    'use.py': 'import pkg\nfrom pkg import URL, session, Alias\nfrom blocked import Unsafe\nfrom loop import Loop\nfrom ambig import Thing\nfrom pkg.urls import URL as DirectURL\nfrom pkg.sessions import session as direct_session\n\ndef cyclic():\n    x = Loop()\n    return x.join("a")\n\ndef ambiguous():\n    x = Thing()\n    return x.join("a")\n\ndef via_alias():\n    url = Alias()\n    return url.join("a")\n\ndef shadowed():\n    x = Unsafe()\n    return x.join("a")\n\ndef via_attr():\n    url = pkg.URL()\n    return url.join("a")\n\ndef via_package():\n    url = URL()\n    return url.join("a")\n\ndef via_module():\n    url = DirectURL()\n    return url.join("a")\n\ndef factory_via_package():\n    s = session()\n    return s.fetch("a")\n\ndef factory_via_module():\n    s = direct_session()\n    return s.fetch("a")\n',
  };
  for (const [rel, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), source);
  }
  cg = await CodeGraph.init(root, { index: true });
});
afterAll(() => { cg?.close(); if (root) fs.rmSync(root, { recursive: true, force: true }); });
function calls(name: string): string[] {
  const n = cg.getNodesInFile('use.py').find((item) => item.name === name && item.kind === 'function');
  if (!n) throw new Error(`Missing ${name}`);
  return cg.getOutgoingEdges(n.id).filter((e) => e.kind === 'calls').map((e) => {
    const t = cg.getNode(e.target);
    return `${t?.qualifiedName}@${t?.filePath}`;
  });
}
describe('Python local types through package reexports #3613', () => {
  for (const name of ['via_attr', 'via_package', 'via_module', 'via_alias']) {
    it(name, () => expect(calls(name)).toContain('URL::join@pkg/urls.py'));
  }
  for (const name of ['factory_via_package', 'factory_via_module']) {
    it(name, () => expect(calls(name)).toContain('Session::fetch@pkg/sessions.py'));
  }
  it('does not guess through cyclic reexports or ambiguous package roots', () => {
    expect(calls('cyclic')).not.toContain('Loop::join@unrelated.py');
    expect(calls('ambiguous').filter((edge) => edge.includes('Thing::join@'))).toEqual([]);
  });
  it('does not follow a package import overwritten by another value', () => {
    expect(calls('shadowed')).not.toContain('Unsafe::join@blocked/model.py');
  });
  it('re-reads a changed package binding during sync', async () => {
    fs.writeFileSync(path.join(root, 'pkg/__init__.py'), 'from .urls2 import URL, URL as Alias\nfrom .sessions import Session, session\n');
    await cg.sync();
    expect(calls('via_package')).toContain('URL::join@pkg/urls2.py');
    expect(calls('via_package')).not.toContain('URL::join@pkg/urls.py');
    expect(calls('via_attr')).toContain('URL::join@pkg/urls2.py');
    expect(calls('via_alias')).toContain('URL::join@pkg/urls2.py');
  });
});
