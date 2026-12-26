/**
 * A Python import from a folder the file puts on `sys.path` itself (#3855).
 *
 * `sys.path.insert(0, str(Path(__file__).parent / "scripts"))`, then `import
 * report as rp`: `scripts/` has no `__init__.py` and lies beside the importer,
 * not above it, so no root held it and `rp.load()` had no caller. The folder
 * is read from the file's own `sys.path` lines. It answers that file alone,
 * and only an import that no root answers.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { sysPathFolders } from '../src/resolution/python-path';

let dir: string | null = null;
let cg: CodeGraph | null = null;

function write(files: Record<string, string>): void {
  dir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-3855-'));
  for (const [rel, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), source);
  }
}

/** `caller@file -> callee@file` for every call between two functions or methods. */
function calls(graph: CodeGraph): string[] {
  const named = [...graph.getNodesByKind('function'), ...graph.getNodesByKind('method')];
  return named.flatMap((n) => graph.getOutgoingEdges(n.id).filter((e) => e.kind === 'calls').map((e) => {
    const to = graph.getNode(e.target)!;
    return `${n.name}@${n.filePath} -> ${to.name}@${to.filePath}`;
  })).sort();
}

async function index(files: Record<string, string>): Promise<string[]> {
  write(files);
  cg = await CodeGraph.init(dir!, { index: true });
  return calls(cg);
}

/** What a fresh index of the folder as it is now links. */
async function fresh(): Promise<string[]> {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-3855-fresh-'));
  fs.cpSync(dir!, copy, { recursive: true, filter: (from) => !from.includes('.codegraph') });
  const other = await CodeGraph.init(copy, { index: true });
  try {
    return calls(other);
  } finally {
    other.close();
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

afterEach(() => {
  cg?.close();
  cg = null;
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = null;
});

const LOAD = 'def load(path):\n    return path\n';
const PATH = 'import sys\nfrom pathlib import Path\n\n';
const SCRIPTS = `${PATH}sys.path.insert(0, str(Path(__file__).parent / "scripts"))\n\n`;

describe('the folders a file puts on sys.path', () => {
  const folders = (code: string, file = 'a/b/run.py') => sysPathFolders(code, file);

  it.each<[string, string[]]>([
    ['sys.path.insert(0, str(Path(__file__).parent / "lib"))', ['a/b/lib']],
    ['sys.path.append(str(pathlib.Path(__file__).resolve().parent.parent / "lib" / "x"))', ['a/lib/x']],
    ['sys.path.insert(1, str(Path(__file__).resolve().parents[1] / "lib"))', ['a/lib']],
    ['sys.path.insert(0, Path(__file__).parent.joinpath("lib", "x").as_posix())', ['a/b/lib/x']],
    ['sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))', ['a']],
    ['sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "lib")))', ['a/lib']],
    ['sys.path.insert(0, os.path.join(os.path.dirname(__file__), os.pardir))', ['a']],
    ['sys.path.insert(0, str(Path(__file__).parents[2]))', ['']],
    ['from os.path import dirname, join\nsys.path.insert(0, join(dirname(__file__), "lib"))', ['a/b/lib']],
    ['import os.path as osp\nsys.path.insert(0, osp.join(osp.dirname(__file__), "lib"))', ['a/b/lib']],
    ['HERE = Path(__file__).parent\nLIB: Path = HERE / "lib"  # ours\nif str(LIB) not in sys.path:\n    sys.path.insert(0, str(LIB))', ['a/b/lib']],
    ['sys.path.insert(\n    0,\n    str(\n        Path(__file__).parent  # here\n        / "lib"\n    ),\n)', ['a/b/lib']],
    // Paths stay as written until something collapses them.
    ['sys.path.insert(0, os.path.dirname(os.path.join(os.path.dirname(__file__), "..")))', ['a/b']],
    ['sys.path.insert(0, str((Path(__file__).parent / "..").parent))', ['a/b']],
    ['sys.path.insert(0, str((Path(__file__).parent / "..").resolve().parent))', ['']],
    ['HERE = Path(__file__).parent\nif str(HERE) not in sys.path:\n    sys.path.insert(0, str(HERE / "lib"))\nfrom helpers import *', ['a/b/lib']],
    ['x = f"{a:{w:\'>8}}" + f"{a if\'{\'else 2}"; sys.path.insert(0, str(Path(__file__).parent / "lib"))', ['a/b/lib']],
    // A string ends where Python ends it, and a target is one wherever it stands.
    ['import os.path as osp, sys as _sys\nROOT = osp.dirname(__file__)\n_sys.path.insert(0, osp.join(ROOT, "lib"))', ['a/b/lib']],
    ['from pathlib import Path as P\nsys.path.insert(0, str(P(__file__).parent / "lib"))', ['a/b/lib']],
    ['x = f"{a[\'k\']:\'>8}"; sys.path.insert(0, str(Path(__file__).parent / "lib"))', ['a/b/lib']],
    ['HERE = Path(__file__).parent\ndef load(root=HERE, *, x: str = f(HERE=1)) -> tuple[str, HERE]:\n    d[HERE] = HERE.x = 1\nsys.path[0] = "x"\nsys.path.insert(0, str(HERE))', ['a/b']],
    ['from conf import *\nLIB = Path(__file__).parent / "lib"\nsys.path.insert(0, str(LIB))\nfrom conf import *', ['a/b/lib']],
    ['x = f"\\{a["k"]}"; sys.path.insert(0, str(Path(__file__).parent / "lib"))', ['a/b/lib']],
  ])('%s', (code, expected) => expect(folders(code)).toEqual(expected));

  it.each<[string, string]>([
    ['the working directory', 'sys.path.insert(0, os.path.abspath(".."))'],
    ['a bare relative path', 'sys.path.append("lib")'],
    ['an absolute literal', 'sys.path.insert(0, os.path.join(os.path.dirname(__file__), "/opt/lib"))'],
    ['a folder out of the repo', 'sys.path.insert(0, str(Path(__file__).parent / "../../../lib"))'],
    ['more parents than there are', 'sys.path.insert(0, str(Path(__file__).parents[3]))'],
    ['an f-string', 'sys.path.insert(0, str(Path(__file__).parent / f"{name}"))'],
    ['the parent of a string', 'sys.path.insert(0, str(Path(__file__)).parent)'],
    ['an unknown call', 'sys.path.insert(0, find(__file__))'],
    ['an index that is no number', 'sys.path.insert(i, str(Path(__file__).parent))'],
    ['code in a string', 'run("import sys; sys.path.insert(0, str(Path(__file__).parent))")'],
    ['code in a docstring', '"""\nsys.path.insert(0, str(Path(__file__).parent))\n"""'],
    ['a comment', '# sys.path.insert(0, str(Path(__file__).parent))'],
    ['another object', 'mysys.path.insert(0, str(Path(__file__).parent))\nx.sys.path.insert(0, str(Path(__file__).parent))'],
    ['a dirname that is not of os.path', 'def dirname(p):\n    return "x"\n\nsys.path.insert(0, dirname(__file__))'],
    ['a name bound to itself', 'A = B\nB = A\nsys.path.insert(0, A)'],
    ['a string continued by a backslash', 'child = "import sys; \\\nsys.path.insert(0, str(Path(__file__).parent)); \\\nimport worker"'],
    ['a string in an f-string that has its quotes', 'x = f"{"sys.path.insert(0, str(Path(__file__).parent))"}"'],
    ['a Path that is not of pathlib', 'from conf import Path\nsys.path.insert(0, str(Path(__file__).parent))'],
    ['a join of the file', 'from os.path import join, dirname\ndef join(a, b):\n    return "/x"\nsys.path.insert(0, join(dirname(__file__), "lib"))'],
    ['a str of the file', 'def str(x):\n    return "/x"\nsys.path.insert(0, str(Path(__file__).parent))'],
    ['a __file__ of the file', '__file__ = "/x/y.py"\nsys.path.insert(0, str(Path(__file__).parent))'],
    ['a Path that is no string, which Python skips', 'sys.path.insert(0, Path(__file__).parent / "lib")'],
    ['a brace in a comment of an f-string', 'LIB = str(Path(__file__).parent)\nx = f"""{a # }\n}"""; LIB = "/x"\nsys.path.insert(0, LIB)'],
    ['a value that goes on', 'LIB = str(Path(__file__).parent) + "/lib"\nsys.path.insert(0, LIB)'],
  ])('reads none from %s', (_label, code) => expect(folders(code)).toEqual([]));

  it.each<[string, string]>([
    ['a parameter', 'def add(LIB):\n    sys.path.insert(0, str(LIB))'],
    ['a parameter on its own line', 'def add(\n    x,\n    LIB,\n):\n    sys.path.insert(0, str(LIB))'],
    ['a lambda', 'add = lambda LIB: sys.path.insert(0, str(LIB))'],
    ['a loop', 'for LIB in folders:\n    sys.path.insert(0, str(LIB))'],
    ['a with target', 'with tmp() as LIB:\n    sys.path.insert(0, str(LIB))'],
    ['an import', 'from conf import LIB\nsys.path.insert(0, str(LIB))'],
    ['an import over lines', 'from conf import (\n    LIB,\n)\nsys.path.insert(0, str(LIB))'],
    ['a second value', 'if x:\n    LIB = other()\nsys.path.insert(0, str(LIB))'],
    ['an augmented one', 'LIB /= "x"\nsys.path.insert(0, str(LIB))'],
    ['a walrus', 'if (LIB := other()):\n    sys.path.insert(0, str(LIB))'],
    ['a tuple', 'LIB, x = two()\nsys.path.insert(0, str(LIB))'],
    ['a tuple after a header', 'if x: LIB, y = two()\nsys.path.insert(0, str(LIB))'],
    ['a tuple after a semicolon', 'q = 1; LIB, y = two()\nsys.path.insert(0, str(LIB))'],
    ['a tuple over lines', '(\n    LIB,\n    y,\n) = two()\nsys.path.insert(0, str(LIB))'],
    ['a chained tuple', 't = LIB, y = two()\nsys.path.insert(0, str(LIB))'],
    ['a value in brackets', '(LIB) = two()\nsys.path.insert(0, str(LIB))'],
    ['a continued assignment', 'LIB \\\n    = two()\nsys.path.insert(0, str(LIB))'],
    ['a continued import', 'from conf import a, \\\n    LIB\nsys.path.insert(0, str(LIB))'],
    ['an import after a header', 'try: from conf import LIB\nexcept ImportError: pass\nsys.path.insert(0, str(LIB))'],
    ['a star import', 'from conf import *\nsys.path.insert(0, str(LIB))'],
    ['a star import before a call below a blank line runs', 'def add():\n    x = 1\n\n# note\n\n    sys.path.insert(0, str(LIB))\nfrom conf import *'],
    ['a star import before the call runs', 'def add():\n    sys.path.insert(0, str(LIB))\nfrom conf import *'],
    ['an import alias', 'import conf as LIB\nsys.path.insert(0, str(LIB))'],
    ['a loop over lines', 'for (\n    LIB, y\n) in z:\n    sys.path.insert(0, str(LIB))'],
    ['a comprehension', '[sys.path.insert(0, str(LIB))\n for LIB in z]'],
    ['a lambda over lines', 'add = (lambda x,\n    LIB: sys.path.insert(0, str(LIB)))'],
    ['a pattern', 'match z:\n    case [\n        LIB,\n    ]:\n        sys.path.insert(0, str(LIB))'],
    ['a parameter of a generic function', 'def g[T](\n    x: T,\n    LIB,\n):\n    sys.path.insert(0, str(LIB))'],
    ['a with target after a slice', 'with open(p) as a, f(xs[0:1]) as b, g() as LIB:\n    sys.path.insert(0, str(LIB))'],
    ['a deletion', 'del LIB\nsys.path.insert(0, str(LIB))'],
    ['a type', 'type LIB[T] = list[T]\nsys.path.insert(0, str(LIB))'],
    ['a function', 'def LIB(): pass\nsys.path.insert(0, str(LIB))'],
    ['a global', 'def f():\n    global LIB\nsys.path.insert(0, str(LIB))'],
  ])('does not read a name that %s binds too', (_label, code) => {
    expect(folders(`LIB = Path(__file__).parent / "lib"\nsys.path.insert(0, str(LIB))`)).toEqual(['a/b/lib']);
    expect(folders(`LIB = Path(__file__).parent / "lib"\n${code}`)).toEqual([]);
  });

  it('reads a large file once', () => {
    const lines = Array.from({ length: 40_000 }, (_, i) => `D${i} = Path(__file__).parent / "d${i}"\nsys.path.insert(0, str(D${i}))`);
    const start = Date.now();
    expect(folders(lines.join('\n'))).toHaveLength(40_000);
    expect(Date.now() - start).toBeLessThan(10_000);
  });

  it.each<[string, string]>([
    ['numbers', `DATA = [\n${'1, '.repeat(400_000)}\n]`],
    ['a dict', `DATA = {${Array.from({ length: 80_000 }, (_, i) => `K${i}: ${i}`).join(', ')}}`],
    ['a call', `f(${Array.from({ length: 150_000 }, (_, i) => `a${i}`).join(', ')})`],
    ['text', `DATA = """\n${'x'.repeat(600_000)}${' '.repeat(600_000)}\n"""`],
    ['a nest', `DATA = ${'['.repeat(100_000)}${']'.repeat(100_000)}`],
    ['open f-strings', 'f"{\'{'.repeat(150_000)],
    ['open targets', 'f(a as ('.repeat(60_000)],
  ])('reads a long line of %s once', (_label, line) => {
    const start = Date.now();
    expect(folders(`LIB = Path(__file__).parent / "lib"\nsys.path.insert(0, str(LIB))\n${line}\n`)).toEqual(['a/b/lib']);
    expect(Date.now() - start).toBeLessThan(5_000);
  });
});

describe('an import from a folder the file puts on sys.path (#3855)', () => {
  it('links the module, however it is imported', async () => {
    const got = await index({
      'scripts/report.py': LOAD,
      'app.py': `${SCRIPTS}import report as rp\n\n\ndef run():\n    return rp.load("a")\n`,
      'plain.py': `${SCRIPTS}import report\nfrom report import load\n\n\ndef whole():\n    return report.load("b")\n\n\ndef named():\n    return load("c")\n`,
      'other/tool.py': `${PATH}sys.path.insert(0, str(Path(__file__).parent.parent / "scripts"))\n\n\ndef go():\n    import report as rp\n    return rp.load("d")\n\n\ndef bare():\n    import report\n    return report.load("e")\n`,
    });
    expect(got).toEqual([
      'bare@other/tool.py -> load@scripts/report.py',
      'go@other/tool.py -> load@scripts/report.py',
      'named@plain.py -> load@scripts/report.py',
      'run@app.py -> load@scripts/report.py',
      'whole@plain.py -> load@scripts/report.py',
    ]);
  });

  it('reads the classes and packages in it', async () => {
    const got = await index({
      'lib/kit/__init__.py': '',
      'lib/kit/store.py': 'class Store:\n    def open(self):\n        return 1\n',
      'tools/run.py': `${PATH}sys.path.append(str(Path(__file__).parent.parent / "lib"))\nfrom kit.store import Store\n\n\ndef run():\n    return Store().open()\n`,
    });
    expect(got).toContain('run@tools/run.py -> open@lib/kit/store.py');
  });

  it('answers that file alone', async () => {
    const got = await index({
      'scripts/report.py': LOAD,
      'app.py': `${SCRIPTS}import report\n\n\ndef run():\n    return report.load("a")\n`,
      'other.py': 'import report\n\n\ndef no():\n    return report.load("a")\n',
    });
    expect(got).toEqual(['run@app.py -> load@scripts/report.py']);
  });

  it('leaves an import a root answers where it is', async () => {
    const got = await index({
      // Imported before the line that would shadow it.
      'config.py': LOAD,
      'lib/config.py': LOAD,
      'early.py': `import config\n${PATH}sys.path.insert(0, str(Path(__file__).parent / "lib"))\n\n\ndef early():\n    return config.load(1)\n`,
      // A folder that is no package never shadows one that is.
      'app/__init__.py': '',
      'app/models.py': LOAD,
      'tests/app/models.py': LOAD,
      'late.py': `${PATH}sys.path.insert(0, str(Path(__file__).parent / "tests"))\nimport app.models as m\n\n\ndef late():\n    return m.load(1)\n`,
    });
    expect(got).toEqual(['early@early.py -> load@config.py', 'late@late.py -> load@app/models.py']);
  });

  it('leaves a package that a root holds whole, and takes no folder for it', async () => {
    const got = await index({
      'pyproject.toml': '[project]\nname = "kit"\n',
      'src/kit/__init__.py': '',
      'tests/plugins/kit/extra.py': LOAD,
      'tools/run.py': `${PATH}sys.path.append(str(Path(__file__).parent.parent / "tests" / "plugins"))\nfrom kit.extra import load\n\n\ndef run():\n    return load(1)\n`,
    });
    expect(got).toEqual([]);
  });

  it('links the method, not its class, through an import in a function', async () => {
    const got = await index({
      'scripts/report.py': 'class Store:\n    @staticmethod\n    def open():\n        return 1\n',
      'app.py': `${SCRIPTS}\ndef run():\n    import report as rp\n    rp.Store.gone()\n    return rp.Store.open()\n`,
    });
    expect(got).toEqual(['run@app.py -> open@scripts/report.py']);
    const run = cg!.getNodesByKind('function').find((n) => n.name === 'run')!;
    expect(cg!.getOutgoingEdges(run.id).filter((e) => e.kind === 'calls')).toHaveLength(1);
  });

  it('keeps a call of a variable, and what a root answers, through an import in a function', async () => {
    await index({
      'scripts/report.py': 'from functools import partial\nload = partial(max, 1)\n',
      'pkg/__init__.py': '',
      'pkg/mod.py': 'from functools import partial\nhandler = partial(max, 1)\n',
      'app.py': `${SCRIPTS}sys.path.insert(0, str(Path(__file__).parent))\n\ndef run():\n    import report as rp\n    import pkg.mod as m\n    return rp.load(m.handler(2))\n`,
    });
    const run = cg!.getNodesByKind('function').find((n) => n.name === 'run')!;
    const called = cg!.getOutgoingEdges(run.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!);
    expect(called.map((n) => `${n.name}@${n.filePath}`).sort()).toEqual(['handler@pkg/mod.py', 'load@scripts/report.py']);
  });

  it('keeps an outside package outside when a module on the path has the name of its last part', async () => {
    const got = await index({
      'app/client.py': 'X = 1\n',
      'svc/settings.py': 'class Config:\n    @staticmethod\n    def load():\n        return 1\n',
      'tools/run.py': `${PATH}sys.path.insert(0, str(Path(__file__).parent.parent / "app"))\nfrom botocore.client import Config\nimport google.auth.client as gc\n\n\ndef run():\n    return Config.load(gc.load())\n`,
    });
    expect(got).toEqual([]);
  });

  it('links nothing for two folders with the module, or for a stdlib name', async () => {
    const got = await index({
      'one/report.py': LOAD,
      'two/report.py': LOAD,
      'two/json.py': LOAD,
      'app.py': `${PATH}HERE = Path(__file__).parent\nif len(sys.argv) > 1:\n    sys.path.insert(0, str(HERE / "one"))\nelse:\n    sys.path.insert(0, str(HERE / "two"))\nimport json\nimport report\n\n\ndef run():\n    return report.load(json.load(1))\n`,
    });
    expect(got).toEqual([]);
  });

  it('does not take the name of an outside package from a folder that is not on the path', async () => {
    const got = await index({
      'lib/util.py': LOAD,
      'backends/jinja2.py': LOAD,
      'app.py': `${PATH}sys.path.insert(0, str(Path(__file__).parent / "lib"))\n\n\ndef run():\n    import jinja2 as j\n    return j.load(1)\n`,
    });
    expect(got).toEqual([]);
  });
});

describe('a sync', () => {
  const APP = `${SCRIPTS}import report as rp\n\n\ndef run():\n    return rp.load("a")\n`;

  it('links the module when it appears, and lets go of it when it goes', async () => {
    expect(await index({ 'app.py': APP, 'scripts/other.py': 'X = 1\n' })).toEqual([]);
    write({ 'scripts/report.py': LOAD });
    await cg!.sync();
    expect(calls(cg!)).toEqual(['run@app.py -> load@scripts/report.py']);
    fs.rmSync(path.join(dir!, 'scripts/report.py'));
    await cg!.sync();
    expect(calls(cg!)).toEqual([]);
    write({ 'scripts/report.py': LOAD });
    await cg!.sync();
    expect(calls(cg!)).toEqual(['run@app.py -> load@scripts/report.py']);
  });

  it('follows a module that a root answers now', async () => {
    await index({ 'app.py': APP, 'scripts/report.py': LOAD });
    write({ 'report.py': LOAD });
    await cg!.sync();
    expect(calls(cg!)).toEqual(['run@app.py -> load@report.py']);
    expect(calls(cg!)).toEqual(await fresh());
    fs.rmSync(path.join(dir!, 'report.py'));
    await cg!.sync();
    expect(calls(cg!)).toEqual(['run@app.py -> load@scripts/report.py']);
  });

  it('follows a package that a second folder holds too', async () => {
    const app = `${PATH}HERE = Path(__file__).parent\nsys.path.insert(0, str(HERE / "one"))\nsys.path.insert(0, str(HERE / "two"))\nfrom kit import store\n\n\ndef run():\n    return store.load(1)\n`;
    expect(await index({ 'app.py': app, 'one/kit/__init__.py': '', 'one/kit/store.py': LOAD, 'two/x.py': 'X = 1\n' }))
      .toEqual(['run@app.py -> load@one/kit/store.py']);
    write({ 'two/kit/__init__.py': '' });
    await cg!.sync();
    expect(calls(cg!)).toEqual(await fresh());
    expect(calls(cg!)).toEqual([]);
  });

  const KIT = `${PATH}HERE = Path(__file__).parent\nsys.path.insert(0, str(HERE / "one"))\nsys.path.insert(0, str(HERE / "two"))\n`;
  const STORE = `${KIT}from kit.store import load\n\n\ndef run():\n    return load(1)\n`;

  it.each([['two/kit.py', 'X = 1\n'], ['two/kit/other.py', 'X = 1\n'], ['kit/__init__.py', '']])(
    'follows the head of a dotted import when %s comes and goes', async (added, text) => {
      expect(await index({ 'app.py': STORE, 'one/kit/store.py': LOAD, 'two/x.py': 'X = 1\n' })).toEqual(['run@app.py -> load@one/kit/store.py']);
      write({ [added]: text });
      await cg!.sync();
      expect(calls(cg!)).toEqual([]);
      expect(await fresh()).toEqual([]);
      fs.rmSync(path.join(dir!, added));
      await cg!.sync();
      expect(calls(cg!)).toEqual(['run@app.py -> load@one/kit/store.py']);
    });

  it('links a call through an alias when the second module goes', async () => {
    const app = `${KIT}import report as rp\n\n\ndef run():\n    return rp.load(1)\n`;
    expect(await index({ 'app.py': app, 'one/report.py': LOAD, 'two/report.py': 'X = 1\n', 'two/x.py': 'X = 1\n' })).toEqual([]);
    fs.rmSync(path.join(dir!, 'two/report.py'));
    await cg!.sync();
    expect(calls(cg!)).toEqual(['run@app.py -> load@one/report.py']);
  });

  it.each([
    ['import report as rp', 'rp.load(1)'], ['import report', 'report.load(1)'], ['from report import load', 'load(1)'],
  ])('follows `%s` written in a function', async (line, call) => {
    const app = `${KIT}\ndef run():\n    ${line}\n    return ${call}\n`;
    const linked = ['run@app.py -> load@one/report.py'];
    expect(await index({ 'app.py': app, 'one/report.py': LOAD, 'two/x.py': 'X = 1\n' })).toEqual(linked);
    write({ 'two/report.py': 'X = 1\n' });
    await cg!.sync();
    expect(calls(cg!)).toEqual(await fresh());
    expect(calls(cg!)).toEqual([]);
    fs.rmSync(path.join(dir!, 'two/report.py'));
    await cg!.sync();
    expect(calls(cg!)).toEqual(linked);
  });

  it('re-opens only what the changed file can move', async () => {
    await index({
      'app/__init__.py': '', 'app/models.py': LOAD, 'app/other.py': LOAD, 'lib/kit/a.py': LOAD, 'lib/kit/b.py': LOAD,
      'scripts/seed.py': `${PATH}ROOT = Path(__file__).parent.parent\nsys.path.insert(0, str(ROOT))\nsys.path.insert(0, str(ROOT / "lib"))\nimport app\nfrom app.models import load\nfrom kit.a import load as other\n`,
    });
    const { resolver } = cg as unknown as { resolver: { getPythonReopenScope(files: string[]): { sourceFiles?: string[]; retryFiles?: string[] } } };
    write({ 'app/view.py': LOAD, 'lib/kit/c.py': LOAD });
    await cg!.sync();
    const scope = (file: string) => resolver.getPythonReopenScope([file]);
    // `app.view.f()` may be parked for the one; nothing asks for the other.
    expect(scope('app/view.py').sourceFiles).toBeUndefined();
    expect(scope('app/view.py').retryFiles).toEqual(['scripts/seed.py']);
    expect(scope('lib/kit/c.py').sourceFiles).toBeUndefined();
    expect(scope('lib/kit/c.py').retryFiles).toBeUndefined();
    for (const file of ['app/__init__.py', 'lib/kit/a.py', 'scripts/kit.py']) expect(scope(file).sourceFiles).toEqual(['scripts/seed.py']);
    expect(scope('other/view.py')).not.toHaveProperty('retryFiles');
  });

  it.each<[string, Record<string, string>, string]>([
    ['another module', { 'one/kit/__init__.py': '', 'one/kit/store.py': 'from .impl import load\n', 'one/kit/impl.py': LOAD }, 'one/kit/impl.py'],
    ['a module outside the package', { 'one/kit/store.py': 'from far import load\n', 'far.py': LOAD }, 'far.py'],
  ])('lets go of a name the module takes from %s', async (_label, files, at) => {
    expect(await index({ 'app.py': STORE, 'two/x.py': 'X = 1\n', ...files })).toEqual([`run@app.py -> load@${at}`]);
    write({ 'two/kit.py': 'X = 1\n' });
    await cg!.sync();
    expect(calls(cg!)).toEqual([]);
    fs.rmSync(path.join(dir!, 'two/kit.py'));
    await cg!.sync();
    expect(calls(cg!)).toEqual([`run@app.py -> load@${at}`]);
  });

  it('reads an edited line again', async () => {
    await index({ 'app.py': APP, 'scripts/report.py': LOAD, 'tools/report.py': LOAD });
    write({ 'app.py': APP.replace('"scripts"', '"tools"') });
    await cg!.sync();
    expect(calls(cg!)).toEqual(['run@app.py -> load@tools/report.py']);
    write({ 'app.py': APP.replace(/^sys\.path.*$/m, '') });
    await cg!.sync();
    expect(calls(cg!)).toEqual([]);
  });
});
