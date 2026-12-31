/**
 * A member value through a receiver nothing types, `option.prompt` handed on
 * as an argument, is not the project's one function named `prompt`.
 *
 * Python and Go member values keep their receiver (#1820), and a receiver
 * that can't be typed falls back to the one symbol of the member's name in
 * the project. For a method that guess stands only when the receiver is named
 * after the method's owner (#2218). For a function nothing checked the
 * receiver at all: an attribute any object carries (`option.prompt`,
 * `self.option.prompt`, `page.Render`) linked to an unrelated module-level
 * function of that name, wherever the value was an argument, a keyword
 * argument, an assignment, a returned value or an element of a literal.
 *
 * A module-level function is a member of one thing, its module. So the guess
 * stands only when the receiver's last link is that module: the Python file
 * (or the folder, for a package's `__init__.py`), the Go package by its
 * `package` clause. A function declared inside another is no module's member.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const PYTHON: Record<string, string> = {
  'pkg/__init__.py': `def version():
    return "1"
`,
  'pkg/termui.py': `def prompt(text):
    return input(text)


def confirm(text):
    return prompt(text) == "y"


def outer():
    def inner():
        return 1
    return inner
`,
  'pkg/core.py': `from .termui import prompt
from . import termui


class Option:
    def __init__(self, text):
        self.prompt = text
        self.confirm = False


def ask(option):
    return prompt(option.prompt)


def keep(option):
    other = option.prompt
    return other


def keyword(option, run):
    return run(label=option.prompt, sure=option.confirm)


def returned(option):
    return option.confirm


def listed(options, run):
    return [run(o.prompt) for o in options]


def in_dict(option):
    return {"label": option.prompt}


def through_import(run):
    return run(termui.prompt)
`,
  // No import here: the receivers are parameters and fields.
  'pkg/late.py': `def module_parameter(termui, run):
    return run(termui.prompt)


def package_parameter(pkg, run):
    return run(pkg.version)


def nested_function(termui, run):
    return run(termui.inner)


class Form:
    def __init__(self, option, termui):
        self.option = option
        self.termui = termui

    def field(self, run):
        return run(self.option.prompt)

    def module_field(self, run):
        return run(self.termui.confirm)
`,
  // The method rule beside it, unchanged: a lone method stands when the
  // receiver is named after its owner.
  'pkg/store.py': `class Store:
    def fetch(self, ids):
        return ids


def owner_named(store, run):
    return run(store.fetch)


def otherwise_named(row, run):
    return run(row.fetch)
`,
};

const GO: Record<string, string> = {
  'go.mod': 'module example.com/app\n\ngo 1.22\n',
  'termui/termui.go': `package termui

func Prompt(text string) string { return text }
`,
  // The folder is not the package's name.
  'ui-kit/kit.go': `package kit

func Render(text string) string { return text }
`,
  'core/core.go': `package core

import (
	"example.com/app/termui"
	"example.com/app/ui-kit"
	"example.com/vendor/opts"
)

func run(f any) any { return f }

var global = opts.Load()

var page = opts.Page()

func fromGlobal() any {
	return run(global.Prompt)
}

func fromPage() any {
	return run(page.Render)
}

func throughPackage() any {
	return run(termui.Prompt)
}

func throughPackageClause() any {
	return run(kit.Render)
}
`,
};

describe.each(['default', 'wasm'])('a member value and the one function of its name (%s)', (backend) => {
  const roots: string[] = [];
  let python: CodeGraph | undefined;
  let go: CodeGraph | undefined;
  let kernel: string | undefined;

  async function project(files: Record<string, string>): Promise<CodeGraph> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-member-value-module-function-'));
    roots.push(root);
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    return CodeGraph.init(root, { index: true });
  }

  beforeAll(async () => {
    kernel = process.env.CODEGRAPH_KERNEL;
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else delete process.env.CODEGRAPH_KERNEL;
    python = await project(PYTHON);
    go = await project(GO);
  }, 60_000);

  afterAll(() => {
    python?.close();
    go?.close();
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
    if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernel;
  });

  /**
   * What the function or method `name` refers to as a value: "target as
   * written", sorted. A call is not among them.
   */
  function values(cg: CodeGraph | undefined, name: string): string[] {
    const from = [...cg!.getNodesByKind('function'), ...cg!.getNodesByKind('method')].find((n) => n.name === name);
    expect(from, name).toBeDefined();
    return cg!
      .getOutgoingEdges(from!.id)
      .filter((e) => e.kind === 'references')
      .map((e) => `${cg!.getNode(e.target)!.qualifiedName} as ${String(e.metadata?.refName ?? '')}`)
      .sort();
  }

  /** The functions `name` calls. */
  function calls(cg: CodeGraph | undefined, name: string): string[] {
    const from = cg!.getNodesByKind('function').find((n) => n.name === name);
    return cg!
      .getOutgoingEdges(from!.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => cg!.getNode(e.target)!.qualifiedName)
      .sort();
  }

  describe('Python', () => {
    it('does not take an attribute handed to a call for the function of its name', () => {
      expect(values(python, 'ask')).toEqual([]);
      // The call beside it is the function's.
      expect(calls(python, 'ask')).toEqual(['prompt']);
    });

    it('nor one assigned, passed by keyword, returned, or placed in a list or a dict', () => {
      expect(values(python, 'keep')).toEqual([]);
      expect(values(python, 'keyword')).toEqual([]);
      expect(values(python, 'returned')).toEqual([]);
      expect(values(python, 'listed')).toEqual([]);
      expect(values(python, 'in_dict')).toEqual([]);
    });

    it('nor one read through a field of `self`', () => {
      expect(values(python, 'field')).toEqual([]);
    });

    it('still links a function through the module the file imports', () => {
      expect(values(python, 'through_import')).toEqual(['prompt as termui.prompt']);
    });

    it('still links a lone function through a receiver named as its module', () => {
      expect(values(python, 'module_parameter')).toEqual(['prompt as termui.prompt']);
      expect(values(python, 'module_field')).toEqual(['confirm as self.termui.confirm']);
    });

    it("names a package's `__init__.py` by its folder", () => {
      expect(values(python, 'package_parameter')).toEqual(['version as pkg.version']);
    });

    it('does not reach a function declared inside another through its module', () => {
      expect(values(python, 'nested_function')).toEqual([]);
    });

    it('leaves a lone method to the receiver named after its owner', () => {
      expect(values(python, 'owner_named')).toEqual(['Store::fetch as store.fetch']);
      expect(values(python, 'otherwise_named')).toEqual([]);
    });
  });

  describe('Go', () => {
    it('does not take a field of a value nothing types for the function of its name', () => {
      expect(values(go, 'fromGlobal')).toEqual([]);
      expect(values(go, 'fromPage')).toEqual([]);
    });

    it('still links a function through the package the file imports', () => {
      expect(values(go, 'throughPackage')).toEqual(['Prompt as termui.Prompt']);
    });

    it("still links a lone function through its package's name where the folder has another", () => {
      expect(values(go, 'throughPackageClause')).toEqual(['Render as kit.Render']);
    });
  });
});
