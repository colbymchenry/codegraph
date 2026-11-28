import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let tmp: string | undefined;
let graph: CodeGraph | undefined;

async function index(files: Record<string, string>): Promise<void> {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-3445-'));
  for (const [file, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true });
    fs.writeFileSync(path.join(tmp, file), source);
  }
  graph = await CodeGraph.init(tmp, { index: true });
}

afterEach(() => {
  graph?.close();
  graph = undefined;
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

function methodEdges(file: string, name: string) {
  const node = graph!.getNodesInFile(file).find(n => n.qualifiedName === name);
  expect(node, name).toBeDefined();
  return graph!.getOutgoingEdges(node!.id).filter(e => e.kind === 'calls' && graph!.getNode(e.target)?.kind === 'method');
}

function methods(file: string, name: string): string[] {
  return methodEdges(file, name).map(e => graph!.getNode(e.target)!.qualifiedName).sort();
}

const MODELS = `class Widget:
    def describe(self):
        return "widget"

class Parameter:
    def describe(self):
        return "param"

class Command:
    def invoke(self, ctx):
        return ctx

class CliRunner:
    def invoke(self, cli):
        return cli
`;
const FACTORIES = `from models import Parameter, Command

def get_params() -> "list[Parameter]":
    return []

def command(f) -> Command:
    return Command()
`;

describe('Python loop and decorated receivers (#3445)', () => {
  it('uses element types for loops and comprehensions, independently of the target name', async () => {
    await index({ 'models.py': MODELS, 'factories.py': FACTORIES, 'use.py': `from models import Parameter
from factories import get_params

def loop_annotated(items: list[Parameter]):
    for widget in items:
        widget.describe()

def loop_returned():
    for widget in get_params():
        widget.describe()

def comprehension():
    return [widget.describe() for widget in get_params()]

def other_name(items: list[Parameter]):
    for p in items:
        p.describe()
` });
    for (const name of ['loop_annotated', 'loop_returned', 'comprehension', 'other_name']) {
      expect(methods('use.py', name), name).toEqual(['Parameter::describe']);
      expect(methodEdges('use.py', name)[0]?.metadata?.confidence).toBe(0.9);
    }
    expect(methodEdges('use.py', 'loop_returned')[0]?.metadata?.typeFrom).toContain('factories.py');
  });

  it.each(['Sequence[Parameter]', 'Iterable[Parameter]', 'set[Parameter]', 'frozenset[Parameter]',
    'tuple[Parameter, ...]', 'typing.List[Parameter]', '"list[Parameter]"'])('reads the element of %s on parameters and locals', async annotation => {
    await index({ 'models.py': MODELS, 'use.py': `import typing
from typing import Sequence, Iterable
from models import Parameter

def parameter(items: ${annotation}):
    return [widget.describe() for widget in items]

def local():
    items: ${annotation} = []
    for widget in items:
        widget.describe()
` });
    expect(methods('use.py', 'parameter')).toEqual(['Parameter::describe']);
    expect(methods('use.py', 'local')).toEqual(['Parameter::describe']);
  });

  it('reads qualified return annotations and self method returns', async () => {
    await index({ 'models.py': MODELS, 'use.py': `import typing as t
from models import Parameter

class Group:
    def get_params(self, ctx) -> t.List[Parameter]:
        return []

    def describe_all(self, ctx):
        return [widget.describe() for widget in self.get_params(ctx)]
` });
    expect(methods('use.py', 'Group::describe_all')).toEqual(['Group::get_params', 'Parameter::describe']);
  });

  it('does not guess a project method for an outside element class', async () => {
    await index({ 'models.py': MODELS, 'use.py': `import io

def outside(items: list[io.BytesIO]):
    for widget in items:
        widget.describe()
` });
    expect(methods('use.py', 'outside')).toEqual([]);
  });

  it('uses the return annotation of a direct decorator, at module and nested scope', async () => {
    await index({ 'models.py': MODELS, 'factories.py': FACTORIES, 'use.py': `from factories import command

@command
def cli():
    pass

def run():
    cli.invoke(None)

def nested():
    @command
    def cli():
        pass
    cli.invoke(None)
` });
    for (const name of ['run', 'nested']) {
      expect(methods('use.py', name)).toEqual(['Command::invoke']);
      expect(methodEdges('use.py', name)[0]?.metadata?.confidence).toBe(0.9);
      expect(methodEdges('use.py', name)[0]?.metadata?.typeFrom).toContain('factories.py');
    }
  });

  it('does not guess for a decorated def with an untyped decorator factory, including nested defs', async () => {
    await index({ 'models.py': MODELS, 'use.py': `import click

def factory():
    return lambda f: f

@factory()
def cli():
    pass

def run():
    cli.invoke(None)

def nested():
    @click.command(
        name="example",
    )
    def cli():
        pass
    cli.invoke(None)
` });
    expect(methods('use.py', 'run')).toEqual([]);
    expect(methods('use.py', 'nested')).toEqual([]);
  });

  it('keeps separate comprehensions and the enclosing binding independent', async () => {
    await index({ 'models.py': MODELS, 'use.py': `from models import Parameter, Widget

def separate(items: list[Parameter], widgets: list[Widget], widget: Widget):
    a = [widget.describe() for widget in items]
    b = [widget.describe() for widget in widgets]
    widget.describe()
` });
    const edges = methodEdges('use.py', 'separate');
    expect(edges.filter(e => graph!.getNode(e.target)!.qualifiedName === 'Parameter::describe')).toHaveLength(1);
    expect(edges.filter(e => graph!.getNode(e.target)!.qualifiedName === 'Widget::describe')).toHaveLength(2);
  });

  it('syncs unchanged callers when a return or decorator annotation changes', async () => {
    const use = `from factories import get_params, command

@command
def cli():
    pass

def loop_returned():
    for widget in get_params():
        widget.describe()

def run():
    cli.invoke(None)
`;
    await index({ 'models.py': MODELS, 'factories.py': FACTORIES, 'use.py': use });
    expect(methods('use.py', 'loop_returned')).toEqual(['Parameter::describe']);
    expect(methods('use.py', 'run')).toEqual(['Command::invoke']);
    fs.writeFileSync(path.join(tmp!, 'factories.py'), FACTORIES
      .replace('Parameter, Command', 'Parameter, Command, Widget, CliRunner')
      .replace('list[Parameter]', 'list[Widget]').replace('-> Command:', '-> CliRunner:'));
    await graph!.sync();
    expect(methods('use.py', 'loop_returned')).toEqual(['Widget::describe']);
    expect(methods('use.py', 'run')).toEqual(['CliRunner::invoke']);
    // Pin repeated retargeting on one live graph, then removal of project edges.
    fs.writeFileSync(path.join(tmp!, 'factories.py'), FACTORIES);
    await graph!.sync();
    expect(methods('use.py', 'loop_returned')).toEqual(['Parameter::describe']);
    expect(methods('use.py', 'run')).toEqual(['Command::invoke']);
    fs.writeFileSync(path.join(tmp!, 'factories.py'), FACTORIES
      .replace('from models import', 'import io\nfrom models import')
      .replace('list[Parameter]', 'list[io.BytesIO]').replace('-> Command:', '-> str:'));
    await graph!.sync();
    expect(methods('use.py', 'loop_returned')).toEqual([]);
    expect(methods('use.py', 'run')).toEqual([]);
  });
});
