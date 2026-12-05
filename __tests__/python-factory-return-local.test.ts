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

it('follows the class of a local returned by a factory, including after the factory changes', async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-return-local-'));
  fs.writeFileSync(path.join(root, 'clients.py'), `class Client:
    def fetch(self): pass
class AsyncClient:
    async def fetch(self): pass
`);
  const factory = path.join(root, 'factory.py');
  const writeFactory = (cls: string) => fs.writeFileSync(factory, `from clients import Client, AsyncClient
def make_client():
    made = ${cls}()
    return made
`);
  writeFactory('AsyncClient');
  fs.writeFileSync(path.join(root, 'use.py'), `from clients import AsyncClient
from factory import make_client as imported_make

def make_client():
    made = AsyncClient()
    return made

def direct():
    return AsyncClient()

async def same_file():
    client = make_client()
    await client.fetch()

async def other_name():
    c = make_client()
    await c.fetch()

async def imported():
    client = imported_make()
    await client.fetch()

async def control():
    client = direct()
    await client.fetch()
`);
  graph = await CodeGraph.init(root, { index: true });
  const targets = (name: string) => {
    const caller = graph!.getNodesByKind('function').find((node) => node.name === name)!;
    return graph!.getOutgoingEdges(caller.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => graph!.getNode(edge.target)!.qualifiedName).filter((target) => target.endsWith('::fetch'));
  };
  for (const name of ['same_file', 'other_name', 'imported', 'control']) {
    expect(targets(name), name).toEqual(['AsyncClient::fetch']);
  }
  writeFactory('Client');
  expect((await graph.sync()).filesModified).toBe(1);
  expect(targets('imported')).toEqual(['Client::fetch']);
  writeFactory('AsyncClient');
  expect((await graph.sync()).filesModified).toBe(1);
  expect(targets('imported')).toEqual(['AsyncClient::fetch']);
}, 60_000);

it('does not infer a constructed type when the returned local or constructor is rebound', async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-return-ambiguous-'));
  fs.writeFileSync(path.join(root, 'clients.py'), 'class Client:\n    def fetch(self): pass\nclass AsyncClient:\n    def fetch(self): pass\n');
  fs.writeFileSync(path.join(root, 'use.py'), `from clients import Client, AsyncClient

def multiple():
    made = AsyncClient()
    made = Client()
    return made

def shadowed(AsyncClient):
    made = AsyncClient()
    return made

def parameter(made):
    return made

def closure():
    made = AsyncClient()
    def change():
        nonlocal made
        made = Client()
    change()
    return made

def multi_caller():
    client = multiple()
    client.fetch()

def shadow_caller():
    client = shadowed(Client)
    client.fetch()

def parameter_caller():
    client = parameter(Client())
    client.fetch()

def closure_caller():
    client = closure()
    client.fetch()
`);
  graph = await CodeGraph.init(root, { index: true });
  for (const name of ['multi_caller', 'shadow_caller', 'parameter_caller', 'closure_caller']) {
    const caller = graph.getNodesByKind('function').find((node) => node.name === name)!;
    const targets = graph.getOutgoingEdges(caller.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => graph!.getNode(edge.target)!.qualifiedName);
    expect(targets, name).not.toContain('AsyncClient::fetch');
  }
}, 60_000);
