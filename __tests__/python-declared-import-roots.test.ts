/**
 * Python import roots a project declares for its tools (#3470).
 *
 * `import helpers` in `tests/test_attr.py` reached `server/helpers.py` only
 * when the folder was called `src`. A project that keeps its modules anywhere
 * else says so where its tools read it: pytest's `pythonpath` and Pyright's
 * `extraPaths`. Neither was read, so a test's calls into such a module made
 * no edge, and `affected` and the blast radius reported no tests for it.
 *
 * The roots are read where each tool reads them, and by its rules: pytest
 * takes the first of `pytest.toml`, `.pytest.toml`, `pytest.ini`,
 * `.pytest.ini`, `pyproject.toml`, `tox.ini` and `setup.cfg` that configures
 * it; Pyright takes `pyrightconfig.json` before `pyproject.toml`. A root
 * answers the code its config governs: the folder the config is in, and for a
 * config at the top of the repo, the whole project.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import * as importResolver from '../src/resolution/import-resolver';

const MODULE = 'def check(x):\n    return x\n';

/** A test file that reaches `module` both ways an import can name it. */
function tests(service: string, module: string): string {
  return `import ${module}
from ${module} import check


def test_${service}_attr():
    assert ${module}.check(1) == 1


def test_${service}_name():
    assert check(1) == 1
`;
}

/** A folder `name` with `code/mod_<name>.py`, tests that import it, and the config files given. */
function service(name: string, config: Record<string, string>, root = 'code'): Record<string, string> {
  const out: Record<string, string> = {
    [`${name}/${root}/mod_${name}.py`]: MODULE,
    [`${name}/tests/test_${name}.py`]: tests(name, `mod_${name}`),
  };
  for (const [file, content] of Object.entries(config)) out[`${name}/${file}`] = content;
  return out;
}

/** Every way a root is declared, one folder each; then the cases that must make no edge. */
const DECLARED: Record<string, string> = {
  ...service('p_array', {
    'pyproject.toml': `[project]
name = "p-array"

[tool.pytest.ini_options]
addopts = "-q"
pythonpath = [
  "code",  # where the modules are
  'extra',
]
`,
  }),
  ...service('p_string', { 'pyproject.toml': '[tool.pytest.ini_options]\npythonpath = "code extra"\n' }),
  ...service('p_native', { 'pyproject.toml': '[tool.pytest]\npythonpath = ["code"]\n' }),
  // No build config beside these three: the folder is known only by pytest's own file.
  ...service('ini', { 'pytest.ini': '[pytest]\naddopts = -q\npythonpath = code other\n' }),
  ...service('dotini', { '.pytest.ini': '[pytest]\npythonpath=code\n' }),
  ...service('ptoml', { 'pytest.toml': '[pytest]\npythonpath = ["code"]\n' }),
  ...service('tox', { 'tox.ini': '[tox]\nenvlist = py\n\n[pytest]\npythonpath = code\n' }),
  ...service('cfg', {
    'setup.cfg': '[metadata]\nname = cfg\n\n[tool:pytest]\npythonpath =\n    # the modules\n    code\n    other\n',
  }),
  ...service('pyright', { 'pyproject.toml': '[tool.pyright]\nextraPaths = ["code"]\n' }),
  ...service('based', { 'pyproject.toml': "[tool.basedpyright]\nextraPaths = ['code']\n" }),
  ...service('pjson', { 'pyrightconfig.json': '{\n  // where the modules are\n  "extraPaths": ["code",],\n}\n' }),
  ...service('crlf', { 'pyproject.toml': '[project]\r\nname = "crlf"\r\n\r\n[tool.pytest.ini_options]\r\npythonpath = ["code"]\r\n' }),
  // A config in the tests folder, naming a folder beside it.
  'up/code/mod_up.py': MODULE,
  'up/tests/unit/test_up.py': tests('up', 'mod_up'),
  'up/tests/pytest.ini': '[pytest]\npythonpath = ../code\n',
  // Roots that name nothing usable, beside one that does.
  ...service('harmless', {
    'pyproject.toml': '[tool.pytest.ini_options]\npythonpath = [".", "missing", "../../outside", "/abs", "~/code", "code"]\n',
  }),

  // No config: nothing says `code/` is on the path.
  ...service('none', {}),
  // Pyright's extraPaths of one execution environment are that environment's, not the project's.
  ...service('env', {
    'pyproject.toml': '[tool.pyright]\ntypeCheckingMode = "basic"\n\n[[tool.pyright.executionEnvironments]]\nroot = "tests"\nextraPaths = ["code"]\n',
  }),
  // pytest reads pytest.ini and stops, though it sets no pythonpath.
  ...service('first_ini', {
    'pytest.ini': '[pytest]\naddopts = -q\n',
    'pyproject.toml': '[tool.pytest.ini_options]\npythonpath = ["code"]\n',
  }),
  // Pyright reads pyrightconfig.json and ignores the table in pyproject.toml.
  ...service('first_json', {
    'pyrightconfig.json': '{ "extraPaths": ["elsewhere"] }\n',
    'pyproject.toml': '[tool.pyright]\nextraPaths = ["code"]\n',
  }),
  // A key of that name in a table of another tool.
  ...service('other_table', { 'pyproject.toml': '[tool.something]\npythonpath = ["code"]\nextraPaths = ["code"]\n' }),

  // Two declared roots with a module of one name: neither is taken.
  'dup/pyproject.toml': '[tool.pytest.ini_options]\npythonpath = ["one", "two"]\n',
  'dup/one/mod_dup.py': MODULE,
  'dup/two/mod_dup.py': MODULE,
  'dup/two/mod_only.py': MODULE,
  'dup/tests/test_dup.py': tests('dup', 'mod_dup'),
  'dup/tests/test_only.py': tests('only', 'mod_only'),

  // Two services that each declare `lib`, with a module of one name: each keeps its own.
  'ta/pyproject.toml': '[tool.pytest.ini_options]\npythonpath = ["lib"]\n',
  'ta/lib/mod_twin.py': MODULE,
  'ta/tests/test_ta.py': tests('ta', 'mod_twin'),
  'tb/pyproject.toml': '[tool.pytest.ini_options]\npythonpath = ["lib"]\n',
  'tb/lib/mod_twin.py': MODULE,
  'tb/tests/test_tb.py': tests('tb', 'mod_twin'),

  // Code no config governs does not get a service's root.
  'outside/test_outside.py': tests('outside', 'mod_p_array'),
};

/** The issue's own project: the config at the top of the repo. */
const AT_THE_TOP: Record<string, string> = {
  'pyproject.toml': '[tool.pytest.ini_options]\npythonpath = ["server", "tests/support"]\n[tool.pyright]\nextraPaths = ["server"]\n',
  'server/helpers.py': MODULE,
  'server/app.py': 'import helpers\n\n\ndef serve():\n    return helpers.check(2)\n',
  'tests/test_attr.py': 'import helpers\n\n\ndef test_attr():\n    assert helpers.check(1) == 1\n',
  'tests/test_name.py': 'from helpers import check\n\n\ndef test_name():\n    assert check(1) == 1\n',
  // The whole project is what a config at the top governs.
  'tools/deep/run.py': 'import helpers\n\n\ndef run():\n    return helpers.check(3)\n',
  // A root inside the tests is the tests' own: their helpers, not the application's modules.
  'tests/support/fake.py': MODULE,
  'tests/unit/test_fake.py': 'import fake\n\n\ndef test_fake():\n    assert fake.check(1) == 1\n',
  'tools/deep/use_fake.py': 'import fake\n\n\ndef use_fake():\n    return fake.check(4)\n',
};

describe.each(['default', 'wasm'])('Python import roots a project declares (%s)', (backend) => {
  const roots: string[] = [];
  const open: CodeGraph[] = [];
  let declared: CodeGraph | undefined;
  let top: CodeGraph | undefined;
  let kernel: string | undefined;

  function write(root: string, files: Record<string, string>): void {
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
  }

  async function project(files: Record<string, string>): Promise<CodeGraph> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-declared-roots-'));
    roots.push(root);
    write(root, files);
    const cg = await CodeGraph.init(root, { index: true });
    open.push(cg);
    return cg;
  }

  beforeAll(async () => {
    kernel = process.env.CODEGRAPH_KERNEL;
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else delete process.env.CODEGRAPH_KERNEL;
    declared = await project(DECLARED);
    top = await project(AT_THE_TOP);
  }, 60_000);

  afterAll(() => {
    for (const cg of open) cg.close();
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
    if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernel;
  });

  /** What the function `name` calls, as `target@file`. */
  function calls(cg: CodeGraph | undefined, name: string): string[] {
    const from = cg!.getNodesByKind('function').find((n) => n.name === name);
    expect(from, name).toBeDefined();
    return cg!
      .getOutgoingEdges(from!.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => cg!.getNode(e.target)!)
      .map((n) => `${n.name}@${n.filePath.replace(/\\/g, '/')}`)
      .sort();
  }

  /** Both tests of a service: through `import mod` and through `from mod import check`. */
  function reached(cg: CodeGraph | undefined, name: string): string[][] {
    return [calls(cg, `test_${name}_attr`), calls(cg, `test_${name}_name`)];
  }

  describe('the config at the top of the repo', () => {
    it('links a test to the module under the declared root, by `import` and by `from … import`', () => {
      expect(calls(top, 'test_attr')).toEqual(['check@server/helpers.py']);
      expect(calls(top, 'test_name')).toEqual(['check@server/helpers.py']);
    });

    it('draws the import itself', () => {
      const file = top!.getNodesInFile('tests/test_attr.py').find((n) => n.kind === 'file')!;
      const imported = top!
        .getOutgoingEdges(file.id)
        .filter((e) => e.kind === 'imports')
        .map((e) => top!.getNode(e.target)!.filePath.replace(/\\/g, '/'));
      expect(imported).toEqual(['server/helpers.py']);
    });

    it('answers code anywhere in the project, and the root keeps answering its own files', () => {
      expect(calls(top, 'run')).toEqual(['check@server/helpers.py']);
      expect(calls(top, 'serve')).toEqual(['check@server/helpers.py']);
    });

    it('keeps a root declared inside `tests/` to the tests', () => {
      expect(calls(top, 'test_fake')).toEqual(['check@tests/support/fake.py']);
      expect(calls(top, 'use_fake')).toEqual([]);
    });
  });

  describe('where pytest reads `pythonpath`', () => {
    it.each([
      ['an array in [tool.pytest.ini_options], over several lines with a comment', 'p_array'],
      ['a space-separated string in [tool.pytest.ini_options]', 'p_string'],
      ['[tool.pytest]', 'p_native'],
      ['pytest.ini', 'ini'],
      ['.pytest.ini', 'dotini'],
      ['pytest.toml', 'ptoml'],
      ['[pytest] in tox.ini', 'tox'],
      ['[tool:pytest] in setup.cfg, one folder a line', 'cfg'],
      ['a pyproject.toml with Windows line endings', 'crlf'],
    ])('%s', (_what, name) => {
      const target = [`check@${name}/code/mod_${name}.py`];
      expect(reached(declared, name)).toEqual([target, target]);
    });

    it('a folder beside the config, named through `..`', () => {
      expect(reached(declared, 'up')).toEqual([['check@up/code/mod_up.py'], ['check@up/code/mod_up.py']]);
    });
  });

  describe('where Pyright reads `extraPaths`', () => {
    it.each([
      ['[tool.pyright]', 'pyright'],
      ['[tool.basedpyright]', 'based'],
      ['pyrightconfig.json, with a comment and a trailing comma', 'pjson'],
    ])('%s', (_what, name) => {
      const target = [`check@${name}/code/mod_${name}.py`];
      expect(reached(declared, name)).toEqual([target, target]);
    });
  });

  describe('what makes no root', () => {
    it('a folder no config names', () => {
      expect(reached(declared, 'none')).toEqual([[], []]);
    });

    it('the paths of one Pyright execution environment', () => {
      expect(reached(declared, 'env')).toEqual([[], []]);
    });

    it('a pyproject.toml table pytest does not read once pytest.ini is there', () => {
      expect(reached(declared, 'first_ini')).toEqual([[], []]);
    });

    it('a pyproject.toml table Pyright does not read once pyrightconfig.json is there', () => {
      expect(reached(declared, 'first_json')).toEqual([[], []]);
    });

    it("a key of the same name in another tool's table", () => {
      expect(reached(declared, 'other_table')).toEqual([[], []]);
    });

    it('`.`, a missing folder, a path out of the project, an absolute one and `~`, beside a root that is kept', () => {
      const target = ['check@harmless/code/mod_harmless.py'];
      expect(reached(declared, 'harmless')).toEqual([target, target]);
    });
  });

  describe('whom a declared root answers', () => {
    it('takes neither of two declared roots that both hold the module', () => {
      expect(reached(declared, 'dup')).toEqual([[], []]);
      // A module only one of them holds is that one's.
      expect(reached(declared, 'only')).toEqual([['check@dup/two/mod_only.py'], ['check@dup/two/mod_only.py']]);
    });

    it("keeps each service's root to the service that declares it", () => {
      expect(reached(declared, 'ta')).toEqual([['check@ta/lib/mod_twin.py'], ['check@ta/lib/mod_twin.py']]);
      expect(reached(declared, 'tb')).toEqual([['check@tb/lib/mod_twin.py'], ['check@tb/lib/mod_twin.py']]);
    });

    it('does not answer code outside the folder its config is in', () => {
      expect(reached(declared, 'outside')).toEqual([[], []]);
    });
  });

  describe('sync', () => {
    /** The calls of `test_attr`, in a project of its own. */
    const files = {
      'server/helpers.py': MODULE,
      'tests/test_attr.py': 'import helpers\n\n\ndef test_attr():\n    assert helpers.check(1) == 1\n',
    };

    it('links the test once a config that declares the root is added, and drops the link when it goes', async () => {
      const cg = await project(files);
      const root = roots[roots.length - 1]!;
      expect(calls(cg, 'test_attr')).toEqual([]);

      write(root, { 'pytest.ini': '[pytest]\npythonpath = server\n' });
      await cg.sync();
      expect(calls(cg, 'test_attr')).toEqual(['check@server/helpers.py']);

      fs.rmSync(path.join(root, 'pytest.ini'));
      await cg.sync();
      expect(calls(cg, 'test_attr')).toEqual([]);
    });

    it('sees a config added to a subfolder, with the next file that changes', async () => {
      const cg = await project({
        'backend/app/helpers.py': MODULE,
        'backend/app/other.py': 'def other():\n    return 1\n',
        'backend/tests/test_attr.py': 'import helpers\n\n\ndef test_attr():\n    assert helpers.check(1) == 1\n',
      });
      const root = roots[roots.length - 1]!;
      expect(calls(cg, 'test_attr')).toEqual([]);

      // Not the importer and not the module: any file of the project.
      write(root, { 'backend/pytest.ini': '[pytest]\npythonpath = app\n', 'backend/app/other.py': 'def other():\n    return 2\n' });
      await cg.sync();
      expect(calls(cg, 'test_attr')).toEqual(['check@backend/app/helpers.py']);
    });

    it('follows an edit that moves the root', async () => {
      const cg = await project({
        ...files,
        'lib/helpers.py': 'def check(x):\n    return -x\n',
        'pyrightconfig.json': '{ "extraPaths": ["server"] }\n',
      });
      const root = roots[roots.length - 1]!;
      expect(calls(cg, 'test_attr')).toEqual(['check@server/helpers.py']);

      write(root, { 'pyrightconfig.json': '{ "extraPaths": ["lib"] }\n' });
      await cg.sync();
      expect(calls(cg, 'test_attr')).toEqual(['check@lib/helpers.py']);
    });
  });
});

describe('reading the declared import paths of one folder', () => {
  /** The paths the configs `files` declare, in the order they are read. */
  function paths(files: Record<string, string>): string[] | undefined {
    const read = (
      importResolver as unknown as { declaredPythonImportPaths?: (read: (name: string) => string | null) => string[] }
    ).declaredPythonImportPaths;
    expect(read, 'declaredPythonImportPaths').toBeTypeOf('function');
    return read?.((name) => files[name] ?? null);
  }

  it('reads nothing where no file configures either tool', () => {
    expect(paths({})).toEqual([]);
    expect(paths({ 'pyproject.toml': '[project]\nname = "x"\n', 'setup.cfg': '[metadata]\nname = x\n', 'tox.ini': '[tox]\nenvlist = py\n' })).toEqual([]);
  });

  it('reads a TOML array with single quotes, comments, a trailing comma and a `]` inside a string', () => {
    expect(
      paths({
        'pyproject.toml': `[tool.pytest.ini_options]
pythonpath = [ # all of them
  'one',
  "two]", # with a bracket
  "three\\\\four",
]
testpaths = ["tests"]
`,
      })
    ).toEqual(['one', 'two]', 'three\\four']);
  });

  it('splits a string value on spaces, as pytest reads an INI value', () => {
    expect(paths({ 'pyproject.toml': '[tool.pytest.ini_options]\npythonpath = "one  two"\n' })).toEqual(['one', 'two']);
    expect(paths({ 'pyproject.toml': "[tool.pytest.ini_options]\npythonpath = 'one'\n" })).toEqual(['one']);
  });

  it('reads an INI value on one line or several, with `=` or `:`, quotes around a path with a space, and comments between', () => {
    expect(paths({ 'pytest.ini': '[pytest]\npythonpath = one two\n' })).toEqual(['one', 'two']);
    expect(paths({ 'pytest.ini': '[pytest]\npythonpath: one\n' })).toEqual(['one']);
    expect(paths({ 'pytest.ini': '[pytest]\npythonpath =\n    one\n    ; not this\n    "two three"\ntestpaths = tests\n' })).toEqual(['one', 'two three']);
  });

  it('reads a key only in the table of the tool, up to the next table of any kind', () => {
    expect(paths({ 'pyproject.toml': '[tool.pytest.ini_options]\naddopts = "-q"\n\n[tool.ruff]\npythonpath = ["no"]\n' })).toEqual([]);
    expect(paths({ 'pyproject.toml': '[tool.pyright]\nstrict = ["a"]\n\n[[tool.pyright.executionEnvironments]]\nroot = "a"\nextraPaths = ["no"]\n' })).toEqual([]);
    expect(paths({ 'pytest.ini': '[other]\npythonpath = no\n\n[pytest]\naddopts = -q\n' })).toEqual([]);
  });

  it("takes pytest's first config file and no other", () => {
    const all = {
      'pytest.toml': '[pytest]\npythonpath = ["a"]\n',
      '.pytest.toml': '[pytest]\npythonpath = ["b"]\n',
      'pytest.ini': '[pytest]\npythonpath = c\n',
      '.pytest.ini': '[pytest]\npythonpath = d\n',
      'pyproject.toml': '[tool.pytest.ini_options]\npythonpath = ["e"]\n',
      'tox.ini': '[pytest]\npythonpath = f\n',
      'setup.cfg': '[tool:pytest]\npythonpath = g\n',
    };
    const order = ['pytest.toml', '.pytest.toml', 'pytest.ini', '.pytest.ini', 'pyproject.toml', 'tox.ini', 'setup.cfg'] as const;
    const left: Record<string, string> = { ...all };
    for (const [i, file] of order.entries()) {
      expect(paths(left), file).toEqual(['abcdefg'[i]]);
      delete left[file];
    }
    // The first four are pytest's whatever they hold; the others only with its table.
    expect(paths({ ...all, 'pytest.toml': '' })).toEqual([]);
    expect(paths({ 'pytest.ini': '', 'tox.ini': all['tox.ini'] })).toEqual([]);
    expect(paths({ 'pyproject.toml': '[project]\nname = "x"\n', 'tox.ini': '[tox]\nenvlist = py\n', 'setup.cfg': all['setup.cfg'] })).toEqual(['g']);
  });

  it("takes pyrightconfig.json before pyproject.toml, and both tools' tables when there is none", () => {
    const toml = '[tool.pyright]\nextraPaths = ["a"]\n\n[tool.basedpyright]\nextraPaths = ["b"]\n';
    expect(paths({ 'pyproject.toml': toml })).toEqual(['a', 'b']);
    expect(paths({ 'pyproject.toml': toml, 'pyrightconfig.json': '{ "extraPaths": ["c"] }' })).toEqual(['c']);
    expect(paths({ 'pyproject.toml': toml, 'pyrightconfig.json': '{}' })).toEqual([]);
  });

  it('reads only strings from extraPaths at the top of pyrightconfig.json, and nothing from a file it cannot read', () => {
    expect(
      paths({
        'pyrightconfig.json': '{ "executionEnvironments": [{ "root": "a", "extraPaths": ["no"] }], "extraPaths": ["yes", 3, null] }',
      })
    ).toEqual(['yes']);
    expect(paths({ 'pyrightconfig.json': '{ "extraPaths": "one" }' })).toEqual([]);
    expect(paths({ 'pyrightconfig.json': '{ not json' })).toEqual([]);
  });

  it('gives the paths of both tools once each', () => {
    expect(
      paths({ 'pyproject.toml': '[tool.pytest.ini_options]\npythonpath = ["server", "lib"]\n[tool.pyright]\nextraPaths = ["lib", "server", "more"]\n' })
    ).toEqual(['server', 'lib', 'more']);
  });
});

describe('a build config with Windows line endings', () => {
  let root: string;
  let cg: CodeGraph | undefined;

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('has its tables read: a setuptools `where` declares the package root as it does with Unix ones', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-declared-roots-crlf-'));
    const files: Record<string, string> = {
      'pyproject.toml': '[project]\r\nname = "x"\r\n\r\n[tool.setuptools.packages.find]\r\nwhere = ["lib"]\r\n',
      'lib/nsp/tools.py': 'def go():\n    return 1\n',
      'tests/test_tools.py': 'import nsp.tools\n\n\ndef test_go():\n    nsp.tools.go()\n',
    };
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    cg = await CodeGraph.init(root, { index: true });
    const from = cg.getNodesByKind('function').find((n) => n.name === 'test_go')!;
    const called = cg
      .getOutgoingEdges(from.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => cg!.getNode(e.target)!)
      .map((n) => `${n.name}@${n.filePath.replace(/\\/g, '/')}`);
    expect(called).toEqual(['go@lib/nsp/tools.py']);
  });
});
