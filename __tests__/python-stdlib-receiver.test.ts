/** Standard-library values must not call an unrelated project method (#3642). */
import { afterEach, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let root: string | undefined;
let graph: CodeGraph | undefined;

afterEach(() => {
  graph?.close();
  graph = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = undefined;
});

it('keeps runtime receivers off unrelated project methods and keeps project globals', async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-stdlib-'));
  fs.writeFileSync(path.join(root, 'server.py'), `class Server:
    def reset(self, token): pass
    def wait(self): pass
    def start(self): pass
`);
  fs.writeFileSync(path.join(root, 'state.py'), `import contextvars
from typing import Optional
current: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar(
    'current', default=None
)
`);
  fs.writeFileSync(path.join(root, 'use.py'), `import re
import threading
from state import current
from server import Server
ready = threading.Event()
pattern = re.compile('x')
server = Server()

def imported_global(token):
    current.reset(token)

def local_global():
    ready.wait()

def compiled_pattern(s):
    match = pattern.match(s)
    return match.start()

def stdlib_call(s):
    match = re.match('x', s)
    return match.start()

def local_stdlib():
    event = threading.Event()
    event.wait()

def project_global():
    server.wait()
`);
  graph = await CodeGraph.init(root, { index: true });
  const serverMethods = new Set(graph.getNodesByKind('method').filter((node) => node.qualifiedName.startsWith('Server::')).map((node) => node.id));
  const calls = (name: string) => {
    const caller = graph!.getNodesByKind('function').find((node) => node.name === name);
    expect(caller).toBeDefined();
    return graph!.getOutgoingEdges(caller!.id).filter((edge) => edge.kind === 'calls' && serverMethods.has(edge.target))
      .map((edge) => graph!.getNode(edge.target)!.qualifiedName);
  };
  const names = ['imported_global', 'local_global', 'compiled_pattern', 'stdlib_call', 'local_stdlib', 'project_global'];
  expect(Object.fromEntries(names.map((name) => [name, calls(name)]))).toEqual({
    imported_global: [], local_global: [], compiled_pattern: [], stdlib_call: [], local_stdlib: [],
    project_global: ['Server::wait'],
  });
}, 60_000);

it('keeps possible project calls for an annotated global assigned from an opaque value', async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-annotated-global-'));
  fs.writeFileSync(path.join(root, 'server.py'), `import threading
class Server(threading.Event):
    def wait(self): pass
value = Server()
ready: threading.Event = value
def use():
    ready.wait()
`);
  graph = await CodeGraph.init(root, { index: true });
  const caller = graph.getNodesByKind('function').find((node) => node.name === 'use')!;
  const calls = graph.getOutgoingEdges(caller.id).filter((edge) => edge.kind === 'calls')
    .map((edge) => graph!.getNode(edge.target)!.qualifiedName);
  expect(calls).toContain('Server::wait');
}, 60_000);

it.each([
  'threading.Event = Server',
  "setattr(threading, 'Event', Server)",
  "threading.__dict__['Event'] = Server",
  "vars(threading)['Event'] = Server",
  "patch('threading.Event', Server)",
])('keeps a possible project call after %s', async (replacement) => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-stdlib-replaced-'));
  fs.writeFileSync(path.join(root, 'server.py'), `import threading
from unittest.mock import patch
class Server:
    def wait(self): pass
${replacement}
ready = threading.Event()
def use():
    ready.wait()
`);
  graph = await CodeGraph.init(root, { index: true });
  const caller = graph.getNodesByKind('function').find((node) => node.name === 'use')!;
  const calls = graph.getOutgoingEdges(caller.id).filter((edge) => edge.kind === 'calls')
    .map((edge) => graph!.getNode(edge.target)!.qualifiedName);
  expect(calls).toContain('Server::wait');
}, 60_000);

it('rechecks imported runtime globals when another module replaces a constructor', async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-stdlib-replace-sync-'));
  fs.writeFileSync(path.join(root, 'server.py'), 'class Server:\n    def wait(self): pass\n');
  fs.writeFileSync(path.join(root, 'state.py'), 'import threading\nready = threading.Event()\n');
  fs.writeFileSync(path.join(root, 'use.py'), 'from state import ready\ndef use():\n    ready.wait()\n');
  const writer = path.join(root, 'writer.py');
  fs.writeFileSync(writer, 'import threading\nfrom server import Server\n');
  graph = await CodeGraph.init(root, { index: true });
  const calls = () => {
    const caller = graph!.getNodesByKind('function').find((node) => node.name === 'use')!;
    return graph!.getOutgoingEdges(caller.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => graph!.getNode(edge.target)!.qualifiedName);
  };
  expect(calls()).not.toContain('Server::wait');
  fs.writeFileSync(writer, 'import threading\nfrom server import Server\nthreading.Event = Server\n');
  expect((await graph.sync()).filesModified).toBe(1);
  expect(calls()).toContain('Server::wait');
  fs.writeFileSync(writer, 'import threading\nfrom server import Server\n');
  expect((await graph.sync()).filesModified).toBe(1);
  expect(calls()).not.toContain('Server::wait');
}, 60_000);

it('reopens a call when another module starts writing a project instance to an imported global', async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-stdlib-writer-'));
  fs.writeFileSync(path.join(root, 'server.py'), 'class Server:\n    def reset(self, token): pass\n');
  fs.writeFileSync(path.join(root, 'state.py'), "import contextvars\ncurrent = contextvars.ContextVar('current')\n");
  fs.writeFileSync(path.join(root, 'use.py'), 'from state import current\n\ndef use(token):\n    current.reset(token)\n');
  const writer = path.join(root, 'writer.py');
  fs.writeFileSync(writer, 'import state\nfrom server import Server\n');
  graph = await CodeGraph.init(root, { index: true });
  const calls = () => {
    const caller = graph!.getNodesByKind('function').find((node) => node.name === 'use')!;
    return graph!.getOutgoingEdges(caller.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => graph!.getNode(edge.target)!.qualifiedName);
  };
  expect(calls()).toEqual([]);
  fs.writeFileSync(writer, 'import state\nfrom server import Server\nstate.current = Server()\n');
  expect((await graph.sync()).filesModified).toBe(1);
  expect(calls()).toEqual(['Server::reset']);
  fs.writeFileSync(writer, 'import state\nfrom server import Server\n');
  expect((await graph.sync()).filesModified).toBe(1);
  expect(calls()).toEqual([]);
}, 60_000);

it('reopens a call when an imported global changes from a runtime value to a project instance', async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-stdlib-sync-'));
  fs.writeFileSync(path.join(root, 'server.py'), 'class Server:\n    def reset(self, token): pass\n');
  const state = path.join(root, 'state.py');
  fs.writeFileSync(state, "import contextvars\ncurrent = contextvars.ContextVar('current')\n");
  fs.writeFileSync(path.join(root, 'use.py'), 'from state import current\n\ndef use(token):\n    current.reset(token)\n');
  graph = await CodeGraph.init(root, { index: true });
  const calls = () => {
    const caller = graph!.getNodesByKind('function').find((node) => node.name === 'use')!;
    return graph!.getOutgoingEdges(caller.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => graph!.getNode(edge.target)!.qualifiedName);
  };
  expect(calls()).toEqual([]);
  fs.writeFileSync(state, 'from server import Server\ncurrent = Server()\n');
  expect((await graph.sync()).filesModified).toBe(1);
  expect(calls()).toEqual(['Server::reset']);
  fs.writeFileSync(state, "import contextvars\ncurrent = contextvars.ContextVar('current')\n");
  expect((await graph.sync()).filesModified).toBe(1);
  expect(calls()).toEqual([]);
}, 60_000);

it('rechecks aliased globals and module-qualified reads on sync', async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-global-alias-'));
  fs.writeFileSync(path.join(root, 'server.py'), 'class Server:\n    def reset(self, token): pass\n');
  const state = path.join(root, 'state.py');
  fs.writeFileSync(state, "import contextvars\ncurrent = contextvars.ContextVar('current')\n");
  fs.writeFileSync(path.join(root, 'use.py'), 'import state as st\nfrom state import current as cur\n\ndef via_module(token):\n    st.current.reset(token)\n\ndef via_alias(token):\n    cur.reset(token)\n');
  graph = await CodeGraph.init(root, { index: true });
  const calls = (name: string) => {
    const caller = graph!.getNodesByKind('function').find(node => node.name === name)!;
    return graph!.getOutgoingEdges(caller.id).filter(edge => edge.kind === 'calls')
      .map(edge => graph!.getNode(edge.target)!.qualifiedName);
  };
  for (const name of ['via_module', 'via_alias']) expect(calls(name)).not.toContain('Server::reset');
  fs.writeFileSync(state, 'from server import Server\ncurrent = Server()\n');
  expect((await graph.sync()).filesModified).toBe(1);
  // A fresh index also leaves the multi-hop module call unresolved today.
  expect(calls('via_module')).not.toContain('Server::reset');
  expect(calls('via_alias')).toContain('Server::reset');
  fs.writeFileSync(state, "import contextvars\ncurrent = contextvars.ContextVar('current')\n");
  expect((await graph.sync()).filesModified).toBe(1);
  for (const name of ['via_module', 'via_alias']) expect(calls(name)).not.toContain('Server::reset');
}, 60_000);

it('rechecks callers of an imported compiled pattern when that global is rebound', async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-pattern-sync-'));
  fs.writeFileSync(path.join(root, 'server.py'), 'class Server:\n    def match(self, value): return self\n    def start(self): pass\n');
  const state = path.join(root, 'state.py');
  fs.writeFileSync(state, "import re\npattern = re.compile('x')\n");
  fs.writeFileSync(path.join(root, 'use.py'), 'from state import pattern as pat\n\ndef use(s):\n    value = pat.match(s)\n    value.start()\n');
  graph = await CodeGraph.init(root, { index: true });
  const calls = () => {
    const caller = graph!.getNodesByKind('function').find(node => node.name === 'use')!;
    return graph!.getOutgoingEdges(caller.id).filter(edge => edge.kind === 'calls')
      .map(edge => graph!.getNode(edge.target)!.qualifiedName);
  };
  expect(calls()).not.toContain('Server::start');
  fs.writeFileSync(state, 'from server import Server\npattern = Server()\n');
  expect((await graph.sync()).filesModified).toBe(1);
  expect(calls()).toContain('Server::start');
  fs.writeFileSync(state, "import re\npattern = re.compile('x')\n");
  expect((await graph.sync()).filesModified).toBe(1);
  expect(calls()).not.toContain('Server::start');
}, 60_000);
