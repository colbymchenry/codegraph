/**
 * A Python loop or comprehension variable holds an element of what it runs
 * over, and a name a decorated `def` binds holds what the decorator returned,
 * so a method call on either is typed by that and not by the variable's name
 * (#3445). `for widget in items` over `items: list[Parameter]` called
 * `Widget.describe` because a class is named like the variable, and
 * `cli.invoke()` on `@command def cli` called `CliRunner.invoke` because the
 * class shares a word with it.
 *
 * Read from one declaration, or not at all: the element type of a
 * parameter's annotation (`list[T]`, `Sequence[T]`, `Iterator[T]`, `tuple[T,
 * ...]`), or of the `-> list[T]` of the def a call runs, in place or assigned
 * once to a local; and the `-> T` of the one bare decorator of a def, a
 * project function. A variable nothing types is guessed for as before. A
 * `def`'s name is the function's, though, never a hint of a class: only the
 * one project method of a name is still taken for it.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let root = '';
let cg: CodeGraph;

const FILES: Record<string, string> = {
  // The issue's three files, as written there.
  'src/models.py': `class Widget:
    def describe(self):
        return "widget"


class Parameter:
    def describe(self):
        return "param"


def get_params() -> "list[Parameter]":
    return [Parameter()]
`,
  'src/use.py': `from models import Parameter, get_params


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
`,
  'src/cmd.py': `class Command:
    def invoke(self, ctx):
        return ctx


class CliRunner:
    def invoke(self, cli):
        return cli


def command(f) -> Command:
    return Command()


@command
def cli():
    pass


def run():
    cli.invoke(None)
`,
  'src/more.py': `import functools
import typing as t
from collections.abc import Sequence

from cmd import Command, CliRunner, cli, command
from models import Parameter, Widget, get_params


class Group:
    def get_params(self, ctx) -> list[Parameter]:
        return []

    def to_info(self, ctx):
        return [widget.describe() for widget in self.get_params(ctx)]


def loop_local_call():
    widgets = get_params()
    for widget in widgets:
        widget.describe()


def loop_sequence(widgets: Sequence["Parameter"]):
    for widget in widgets:
        widget.describe()


def loop_iterator(widgets: t.Iterator[Parameter]):
    return [widget.describe() for widget in widgets]


def loop_tuple(widgets: tuple[Parameter, ...]):
    for widget in widgets:
        widget.describe()


def loop_strings(widgets: list[str]):
    for widget in widgets:
        widget.describe()


def loop_dict(widgets: dict[str, Parameter]):
    for widget in widgets:
        widget.describe()


def loop_untyped(widgets):
    for widget in widgets:
        widget.describe()


def loop_union(widgets: list[Parameter | Widget]):
    for widget in widgets:
        widget.describe()


def loop_rebound(widgets: list[Parameter]):
    widgets = load()
    for widget in widgets:
        widget.describe()


def imported_def():
    cli.invoke(None)


def nested_def():
    @command
    def cli():
        pass

    cli.invoke(None)


def factory():
    return lambda f: Command()


@factory()
def made():
    pass


@functools.cache
def cached():
    pass


def widget():
    pass


def defs_nothing_types():
    cached.invoke(None)
    widget.describe()


def nested_factory():
    @factory()
    def cli():
        pass

    cli.invoke(None)


class Registry:
    def only_here(self):
        pass


def one_method_of_the_name():
    made.only_here()


def param_named_cli(cli):
    cli.invoke(None)


def local_named_cli():
    cli = CliRunner()
    cli.invoke(None)
`,
};

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-py-elements-'));
  for (const [rel, content] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

/** The methods the function or method with this qualified name calls, as `Class::method`. */
function methodCalls(file: string, qualified: string): string[] {
  const from = cg.getNodesInFile(file).filter((n) => n.qualifiedName === qualified && (n.kind === 'function' || n.kind === 'method'));
  expect(from.length, `${qualified} should be indexed once in ${file}`).toBe(1);
  return cg
    .getOutgoingEdges(from[0]!.id)
    .filter((e) => e.kind === 'calls')
    .map((e) => cg.getNode(e.target))
    .filter((n): n is NonNullable<typeof n> => !!n && n.kind === 'method')
    .map((n) => n.qualifiedName)
    .sort();
}

describe("the issue's repro (#3445)", () => {
  it('a loop over an annotated list, over an annotated return, and a comprehension over one', () => {
    expect(methodCalls('src/use.py', 'loop_annotated')).toEqual(['Parameter::describe']);
    expect(methodCalls('src/use.py', 'loop_returned')).toEqual(['Parameter::describe']);
    expect(methodCalls('src/use.py', 'comprehension')).toEqual(['Parameter::describe']);
  });

  it('a variable named after no class is typed the same way', () => {
    expect(methodCalls('src/use.py', 'other_name')).toEqual(['Parameter::describe']);
  });

  it("a decorated function is what its decorator's `-> T` names", () => {
    expect(methodCalls('src/cmd.py', 'run')).toEqual(['Command::invoke']);
  });
});

describe('an element type read from one declaration', () => {
  it('a method of the class around the call, and a call assigned to a local', () => {
    expect(methodCalls('src/more.py', 'Group::to_info')).toEqual(['Group::get_params', 'Parameter::describe']);
    expect(methodCalls('src/more.py', 'loop_local_call')).toEqual(['Parameter::describe']);
  });

  it('`Sequence[T]`, `Iterator[T]` and `tuple[T, ...]`', () => {
    expect(methodCalls('src/more.py', 'loop_sequence')).toEqual(['Parameter::describe']);
    expect(methodCalls('src/more.py', 'loop_iterator')).toEqual(['Parameter::describe']);
    expect(methodCalls('src/more.py', 'loop_tuple')).toEqual(['Parameter::describe']);
  });

  it('a union of two classes reaches the method of each', () => {
    expect(methodCalls('src/more.py', 'loop_union')).toEqual(['Parameter::describe', 'Widget::describe']);
  });

  it('a builtin element has no project method, nor has the key a dict hands out', () => {
    expect(methodCalls('src/more.py', 'loop_dict')).toEqual([]);
    expect(methodCalls('src/more.py', 'loop_strings')).toEqual([]);
  });
});

describe('a variable nothing types is guessed for as before', () => {
  it('no annotation, and a parameter the def rebinds', () => {
    expect(methodCalls('src/more.py', 'loop_untyped')).toEqual(['Widget::describe']);
    expect(methodCalls('src/more.py', 'loop_rebound')).toEqual(['Widget::describe']);
  });

  it('a parameter or a local named like the decorated function is not that function', () => {
    expect(methodCalls('src/more.py', 'param_named_cli')).toEqual(['CliRunner::invoke']);
    expect(methodCalls('src/more.py', 'local_named_cli')).toEqual(['CliRunner::invoke']);
  });
});

describe('a receiver that names a def', () => {
  it('is typed by its decorator from another module and inside a function too', () => {
    expect(methodCalls('src/more.py', 'imported_def')).toEqual(['Command::invoke']);
    expect(methodCalls('src/more.py', 'nested_def')).toEqual(['Command::invoke']);
  });

  it('is what the decorator a factory returns makes of it', () => {
    expect(methodCalls('src/more.py', 'nested_factory')).toEqual(['Command::invoke']);
  });

  it('is no class named like it: a library decorator, no decorator', () => {
    expect(methodCalls('src/more.py', 'defs_nothing_types')).toEqual([]);
  });

  it('still takes the one project method of a name', () => {
    expect(methodCalls('src/more.py', 'one_method_of_the_name')).toEqual(['Registry::only_here']);
  });
});
