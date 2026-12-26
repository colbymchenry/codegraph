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
