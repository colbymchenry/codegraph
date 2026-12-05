/** re.match/search/fullmatch return a stdlib match, not a project class (#3642). */
import { afterEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { QueryBuilder } from '../src/db/queries';

let root: string | undefined;
let graph: CodeGraph | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  graph?.close();
  graph = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = undefined;
});

it('does not call a project method on results of the re module, but keeps uncertain and project receivers', async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-re-match-'));
  fs.writeFileSync(path.join(root, 'server.py'), `class Server:
    def start(self): pass

class Factory:
    def match(self) -> Server:
        return Server()
`);
  fs.writeFileSync(path.join(root, 'use.py'), `import re
import re as regex
from server import Factory

def matched(s):
    value = re.match('x', s)
    value.start()

def searched(s):
    value = regex.search('x', s)
    value.start()

def full(s):
    value = regex.fullmatch('x', s)
    value.start()

def shadowed(re):
    value = re.match('x', 'x')
    value.start()

def project():
    factory = Factory()
    value = factory.match()
    value.start()
`);
  graph = await CodeGraph.init(root, { index: true });
  const calls = (name: string) => {
    const caller = graph!.getNodesByKind('function').find((node) => node.name === name);
    expect(caller).toBeDefined();
    return graph!.getOutgoingEdges(caller!.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => graph!.getNode(edge.target)!.qualifiedName).filter((name) => name === 'Server::start');
  };
  expect(Object.fromEntries(['matched', 'searched', 'full', 'shadowed', 'project'].map((name) => [name, calls(name)]))).toEqual({
    matched: [], searched: [], full: [], shadowed: ['Server::start'], project: ['Server::start'],
  });
}, 60_000);

it('keeps the project call when a local module shadows the stdlib re module', async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-re-project-'));
  fs.writeFileSync(path.join(root, 'server.py'), 'class Server:\n    def start(self): pass\n');
  fs.writeFileSync(path.join(root, 're.py'), 'from server import Server\n\ndef match(pattern, text) -> Server:\n    return Server()\n');
  fs.writeFileSync(path.join(root, 'use.py'), "import re\n\ndef use():\n    value = re.match('x', 'x')\n    value.start()\n");
  graph = await CodeGraph.init(root, { index: true });
  const caller = graph.getNodesByKind('function').find((node) => node.name === 'use')!;
  const targets = graph.getOutgoingEdges(caller.id).filter((edge) => edge.kind === 'calls')
    .map((edge) => graph!.getNode(edge.target)!.qualifiedName);
  expect(targets).toContain('Server::start');
  fs.unlinkSync(path.join(root, 're.py'));
  expect((await graph.sync()).filesRemoved).toBe(1);
  const afterRemoval = graph.getOutgoingEdges(caller.id).filter((edge) => edge.kind === 'calls')
    .map((edge) => graph!.getNode(edge.target)!.qualifiedName);
  expect(afterRemoval).not.toContain('Server::start');
}, 60_000);

it('rechecks the result when a same-file re override is added and removed', async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-re-override-'));
  fs.writeFileSync(path.join(root, 'server.py'), 'class Server:\n    def start(self): pass\n');
  const file = path.join(root, 'use.py');
  const write = (override: boolean) => fs.writeFileSync(file,
    `import re\n\ndef use():\n    ${override ? 're.match = custom\n    ' : ''}value = re.match('x', 'x')\n    value.start()\n`);
  write(false);
  graph = await CodeGraph.init(root, { index: true });
  const calls = () => {
    const caller = graph!.getNodesByKind('function').find((node) => node.name === 'use')!;
    return graph!.getOutgoingEdges(caller.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => graph!.getNode(edge.target)!.qualifiedName);
  };
  expect(calls()).not.toContain('Server::start');
  write(true);
  expect((await graph.sync()).filesModified).toBe(1);
  expect(calls()).toContain('Server::start');
  write(false);
  expect((await graph.sync()).filesModified).toBe(1);
  expect(calls()).not.toContain('Server::start');
}, 60_000);

it.each([
  'regex.match = lambda *args: Server()',
  "setattr(regex, 'match', lambda *args: Server())",
  "regex.__dict__['match'] = lambda *args: Server()",
  "vars(regex)['match'] = lambda *args: Server()",
  "patch('re.match', lambda *args: Server())",
])('keeps a possible project call when another module executes %s', async (override) => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-re-cross-patch-'));
  fs.writeFileSync(path.join(root, 'server.py'), 'class Server:\n    def start(self): pass\n');
  fs.writeFileSync(path.join(root, 'patcher.py'), `import re as regex\nfrom unittest.mock import patch\nfrom server import Server\n${override}\n`);
  fs.writeFileSync(path.join(root, 'use.py'), "import re\n\ndef use():\n    value = re.match('x', 'x')\n    value.start()\n");
  graph = await CodeGraph.init(root, { index: true });
  const caller = graph.getNodesByKind('function').find((node) => node.name === 'use')!;
  const targets = graph.getOutgoingEdges(caller.id).filter((edge) => edge.kind === 'calls')
    .map((edge) => graph!.getNode(edge.target)!.qualifiedName);
  expect(targets).toContain('Server::start');
}, 60_000);

it('keeps possible project calls when re.compile is replaced elsewhere', async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-re-compile-patch-'));
  fs.writeFileSync(path.join(root, 'server.py'), 'class Server:\n    def match(self, value): return self\n    def start(self): pass\n');
  fs.writeFileSync(path.join(root, 'patcher.py'), 'import re\nfrom server import Server\nre.compile = lambda *args: Server()\n');
  fs.writeFileSync(path.join(root, 'use.py'), "import re\npattern = re.compile('x')\n\ndef use(s):\n    value = pattern.match(s)\n    value.start()\n");
  graph = await CodeGraph.init(root, { index: true });
  const caller = graph.getNodesByKind('function').find(node => node.name === 'use')!;
  const targets = graph.getOutgoingEdges(caller.id).filter(edge => edge.kind === 'calls')
    .map(edge => graph!.getNode(edge.target)!.qualifiedName);
  expect(targets).toContain('Server::start');
}, 60_000);

it('rechecks other files when a module starts or stops replacing re.match', async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-re-patch-sync-'));
  fs.writeFileSync(path.join(root, 'server.py'), 'class Server:\n    def start(self): pass\n');
  const patcher = path.join(root, 'patcher.py');
  fs.writeFileSync(patcher, 'import re\nfrom server import Server\n');
  fs.writeFileSync(path.join(root, 'use.py'), "import re\n\ndef use():\n    value = re.match('x', 'x')\n    value.start()\n");
  graph = await CodeGraph.init(root, { index: true });
  const calls = () => {
    const caller = graph!.getNodesByKind('function').find((node) => node.name === 'use')!;
    return graph!.getOutgoingEdges(caller.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => graph!.getNode(edge.target)!.qualifiedName);
  };
  expect(calls()).not.toContain('Server::start');
  fs.writeFileSync(patcher, 'import re\nfrom server import Server\nre.match = lambda *args: Server()\n');
  expect((await graph.sync()).filesModified).toBe(1);
  expect(calls()).toContain('Server::start');
  fs.writeFileSync(patcher, 'import re\nfrom server import Server\n');
  expect((await graph.sync()).filesModified).toBe(1);
  expect(calls()).not.toContain('Server::start');
}, 60_000);

it.each(['re.py', 're/__init__.py'])('retries the match call when project %s appears during sync', async (modulePath) => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-re-sync-'));
  fs.writeFileSync(path.join(root, 'server.py'), 'class Server:\n    def start(self): pass\n    def end(self): pass\n');
  fs.writeFileSync(path.join(root, 'use.py'), "import re as regex\n\ndef use():\n    value = regex.match('x', 'x')\n    value.start()\n    value.end()\n");
  fs.writeFileSync(path.join(root, 'unrelated.py'), 'def other(value):\n    value.unknown()\n');
  graph = await CodeGraph.init(root, { index: true });
  const retry = vi.spyOn(QueryBuilder.prototype, 'getFailedPythonCallsByFiles');
  const calls = () => {
    const caller = graph!.getNodesByKind('function').find((node) => node.name === 'use')!;
    return graph!.getOutgoingEdges(caller.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => graph!.getNode(edge.target)!.qualifiedName);
  };
  expect(calls()).not.toContain('Server::start');
  expect(calls()).not.toContain('Server::end');
  fs.mkdirSync(path.dirname(path.join(root, modulePath)), { recursive: true });
  fs.writeFileSync(path.join(root, modulePath), 'from server import Server\n\ndef match(pattern, text) -> Server:\n    return Server()\n');
  expect((await graph.sync()).filesAdded).toBe(1);
  expect(retry).toHaveBeenCalledWith(['use.py']);
  expect(calls()).toContain('Server::start');
  expect(calls()).toContain('Server::end');
  const freshRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-re-full-'));
  let fresh: CodeGraph | undefined;
  try {
    for (const name of ['server.py', 'use.py', modulePath, 'unrelated.py']) {
      fs.mkdirSync(path.dirname(path.join(freshRoot, name)), { recursive: true });
      fs.copyFileSync(path.join(root, name), path.join(freshRoot, name));
    }
    fresh = await CodeGraph.init(freshRoot, { index: true });
    const caller = fresh.getNodesByKind('function').find((node) => node.name === 'use')!;
    const targets = fresh.getOutgoingEdges(caller.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => fresh!.getNode(edge.target)!.qualifiedName);
    expect(calls().sort()).toEqual(targets.sort());
  } finally {
    fresh?.close();
    fs.rmSync(freshRoot, { recursive: true, force: true });
  }
  fs.unlinkSync(path.join(root, modulePath));
  expect((await graph.sync()).filesRemoved).toBe(1);
  expect(calls()).not.toContain('Server::start');
  expect(calls()).not.toContain('Server::end');
}, 60_000);
