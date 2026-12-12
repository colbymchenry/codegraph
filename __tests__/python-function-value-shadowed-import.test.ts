/**
 * A Python name read as a value is what is in scope where it is written, and
 * a parameter or local of the function around it hides the function the file
 * imports under that name (#3430): click's `Option.__init__(self, prompt=False)`
 * reads its parameter at `prompt_text = prompt`, not the `termui.prompt` that
 * `core.py` imports. The import answered first, so the rule that already kept
 * such a name from a module-level namesake (#2219) was never asked.
 *
 * What nothing nearer binds is still the import: a name handed on, a class
 * body's attribute, a `global` name, a keyword argument's value, a
 * function-local import. A def nested where the reference can see it is that
 * binding, and a pytest fixture is still what a test's parameter of its name
 * receives. An imported class keeps its link under a local of its name too:
 * pydantic's `BaseModel = import_cached_base_model()` is the `BaseModel` its
 * file imports for type checking, and `issubclass(b, BaseModel)` reads it.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let root = '';
let cg: CodeGraph;

const FILES: Record<string, string> = {
  'pkg/__init__.py': '',
  'pkg/termui.py': `def prompt(text):
    return input(text)


def confirm(text):
    return input(text)


class Style:
    pass
`,
  // The issue's file, as written there.
  'pkg/core.py': `from .termui import prompt


class Option:
    def __init__(self, prompt=False):
        if prompt is True:
            prompt_text = "Value"
        else:
            prompt_text = prompt
        self.prompt = prompt_text

    def prompt_for_value(self):
        assert self.prompt is not None
        return prompt(self.prompt)
`,
  'pkg/more.py': `from .termui import prompt, confirm, Style


def register(value):
    return value


def handed_on():
    return register(prompt)


def assigned():
    prompt = make()
    return register(prompt)


def looped(items):
    for confirm in items:
        register(confirm)


def comprehension(items):
    return [register(confirm) for confirm in items]


def lambda_param():
    return register(lambda confirm: register(confirm))


def with_target(path):
    with open(path) as confirm:
        return register(confirm)


def enclosing(prompt):
    def inner():
        return register(prompt)

    return inner


def declared_global():
    global prompt
    return register(prompt)


def keyword_value():
    return register(value=prompt)


def nested():
    def prompt(text):
        return text

    return register(prompt)


def local_import():
    from .termui import confirm

    return register(confirm)


def class_param(Style):
    return register(Style)


def class_local():
    Style = load_style()
    return register(Style)


def class_value():
    return register(Style)


class Holder:
    handler = prompt

    def method(self, prompt):
        return register(prompt)
`,
  'tests/__init__.py': '',
  'tests/fixtures.py': `import pytest


@pytest.fixture
def client():
    return object()


def helper():
    return 1
`,
  'tests/test_api.py': `from .fixtures import client, helper


def use(value):
    return value


def test_get(client):
    return use(client)


def test_helper(helper):
    return use(helper)
`,
  // The same shape in JavaScript, which already linked nothing.
  'js/termui.js': `export function prompt(text) {
  return text;
}
`,
  'js/core.js': `import { prompt } from './termui.js';

export class Option {
  constructor(prompt = false) {
    let promptText;
    if (prompt === true) {
      promptText = 'Value';
    } else {
      promptText = prompt;
    }
    this.prompt = promptText;
  }

  promptForValue() {
    return prompt(this.prompt);
  }
}
`,
};

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-py-value-shadow-'));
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

/** What the symbol with this qualified name in `file` calls or references, as `kind name@file`. */
function linksFrom(file: string, qualified: string): string[] {
  const from = cg.getNodesInFile(file).filter((n) => n.qualifiedName === qualified && n.kind !== 'import');
  expect(from.length, `${qualified} should be indexed once in ${file}`).toBe(1);
  return cg
    .getOutgoingEdges(from[0]!.id)
    .filter((e) => e.kind === 'calls' || e.kind === 'references')
    .map((e) => ({ e, n: cg.getNode(e.target) }))
    .filter((x): x is { e: typeof x.e; n: NonNullable<typeof x.n> } => !!x.n)
    .map(({ e, n }) => `${e.kind} ${n.qualifiedName}@${n.filePath}`)
    .sort();
}

const PROMPT = 'prompt@pkg/termui.py';
const CONFIRM = 'confirm@pkg/termui.py';
const STYLE = 'Style@pkg/termui.py';
const REGISTER = 'calls register@pkg/more.py';

describe('a Python name read as a value where the function around it binds it (#3430)', () => {
  it("the issue's repro: a parameter named like an imported function is not that function", () => {
    expect(linksFrom('pkg/core.py', 'Option::__init__')).toEqual([]);
    expect(linksFrom('pkg/core.py', 'Option::prompt_for_value')).toEqual([`calls ${PROMPT}`]);
  });

  it('an assignment, a loop target, a comprehension variable, a lambda parameter and a with target hide the import', () => {
    expect(linksFrom('pkg/more.py', 'assigned')).toEqual([REGISTER]);
    expect(linksFrom('pkg/more.py', 'looped')).toEqual([REGISTER]);
    expect(linksFrom('pkg/more.py', 'comprehension')).toEqual([REGISTER]);
    expect(linksFrom('pkg/more.py', 'lambda_param')).toEqual([REGISTER, REGISTER]);
    expect(linksFrom('pkg/more.py', 'with_target')).toEqual([REGISTER]);
  });

  it('a method parameter, a parameter of an enclosing function and a test parameter that is no fixture hide it too', () => {
    expect(linksFrom('pkg/more.py', 'Holder::method')).toEqual([REGISTER]);
    expect(linksFrom('pkg/more.py', 'enclosing::inner')).toEqual([REGISTER]);
    expect(linksFrom('tests/test_api.py', 'test_helper')).toEqual(['calls use@tests/test_api.py']);
  });

  it('a def nested where the reference can see it is the value, not the import', () => {
    expect(linksFrom('pkg/more.py', 'nested')).toEqual([REGISTER, 'references nested::prompt@pkg/more.py']);
  });
});

describe('what nothing nearer binds is still the import', () => {
  it('a name handed on, a keyword argument value and a class attribute', () => {
    expect(linksFrom('pkg/more.py', 'handed_on')).toEqual([REGISTER, `references ${PROMPT}`]);
    expect(linksFrom('pkg/more.py', 'keyword_value')).toEqual([REGISTER, `references ${PROMPT}`]);
    expect(linksFrom('pkg/more.py', 'Holder')).toEqual([`references ${PROMPT}`]);
  });

  it('a name the function declares global, and one it imports itself', () => {
    expect(linksFrom('pkg/more.py', 'declared_global')).toEqual([REGISTER, `references ${PROMPT}`]);
    expect(linksFrom('pkg/more.py', 'local_import')).toEqual([REGISTER, `references ${CONFIRM}`]);
  });

  it('an imported class used as a value, under a local or a parameter of its name too', () => {
    expect(linksFrom('pkg/more.py', 'class_value')).toEqual([REGISTER, `references ${STYLE}`]);
    expect(linksFrom('pkg/more.py', 'class_local')).toEqual([REGISTER, `references ${STYLE}`]);
    expect(linksFrom('pkg/more.py', 'class_param')).toEqual([REGISTER, `references ${STYLE}`]);
  });

  it('a pytest fixture a test module imports is still what its parameter receives', () => {
    expect(linksFrom('tests/test_api.py', 'test_get')).toEqual(['calls use@tests/test_api.py', 'references client@tests/fixtures.py']);
  });
});

describe('the same shape in JavaScript', () => {
  it('links the call and nothing for the parameter, as before', () => {
    expect(linksFrom('js/core.js', 'Option::constructor')).toEqual([]);
    expect(linksFrom('js/core.js', 'Option::promptForValue')).toEqual(['calls prompt@js/termui.js']);
  });
});
