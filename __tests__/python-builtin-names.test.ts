/**
 * A Python builtin written bare — `raise TimeoutError(…)`, `sorted(xs)`,
 * `class Bad(ValueError)` — in a file that neither defines nor imports the
 * name, nor star-imports a module that might, can only be the builtin (#3232).
 * It must not link a project class or function of that name in a file it
 * doesn't import. Where the file does define or import the name, or calls a
 * method of that name on something, the name is resolved as before.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let tempDir: string | undefined;
let cg: CodeGraph | null = null;

async function index(files: Record<string, string>, Engine: typeof CodeGraph = CodeGraph): Promise<void> {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-3232-'));
  for (const [rel, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(tempDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(tempDir, rel), source);
  }
  cg = await Engine.init(tempDir, { index: true });
}

afterEach(() => {
  cg?.close();
  cg = null;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = undefined;
});

/** Every edge out of the nodes of `file`, but `contains`, as `kind target@file`. */
function edgesFrom(file: string): string[] {
  return [...cg!.getNodesByKind('file'), ...cg!.getNodesByKind('function'), ...cg!.getNodesByKind('method'), ...cg!.getNodesByKind('class')]
    .filter((n) => n.filePath === file)
    .flatMap((n) => cg!.getOutgoingEdges(n.id))
    .filter((e) => e.kind !== 'contains')
    .map((e) => {
      const t = cg!.getNode(e.target);
      return `${e.kind} ${t?.qualifiedName}@${t?.filePath}`;
    })
    .sort();
}

const FAR = 'class TimeoutError(Exception):\n    pass\n\n\nclass ValueError(Exception):\n    pass\n\n\nclass KeyError(Exception):\n    pass\n';

describe('a Python builtin written bare (#3232)', () => {
  it("the issue's repro: raising or returning a builtin exception links no project class", async () => {
    await index({
      'other/far.py': FAR,
      't.py': [
        'def run():',
        '    raise TimeoutError("late")',
        '',
        '',
        'def run2():',
        '    raise ValueError("bad")',
        '',
        '',
        'def run3():',
        '    raise KeyError("k")',
        '',
        '',
        'def run4():',
        '    return TimeoutError("late")',
        '',
        '',
        'class Bad(ValueError):',
        '    pass',
        '',
      ].join('\n'),
    });
    expect(edgesFrom('t.py').filter((e) => e.includes('other/far.py'))).toEqual([]);
  });

  it('nor does a builtin function call link a project function of its name', async () => {
    await index({
      'other/tools.py': 'def filter(rows, pred):\n    return rows\n\n\ndef compile(src):\n    return src\n\n\ndef sorted(rows):\n    return rows\n\n\ndef format(x):\n    return x\n',
      't.py': 'def go(rows):\n    a = list(filter(None, rows))\n    b = compile("1", "<s>", "eval")\n    c = sorted(rows)\n    return format(a, "")\n',
    });
    expect(edgesFrom('t.py').filter((e) => e.includes('other/tools.py'))).toEqual([]);
  });

  it('still links the name a file imports', async () => {
    await index({
      'other/__init__.py': '',
      'other/far.py': FAR,
      't.py': 'from other.far import TimeoutError\n\n\ndef run():\n    raise TimeoutError("late")\n',
    });
    expect(edgesFrom('t.py')).toContain('instantiates TimeoutError@other/far.py');
  });

  it('still links the class a file defines itself', async () => {
    await index({
      'other/far.py': FAR,
      't.py': 'class TimeoutError(Exception):\n    pass\n\n\ndef run():\n    raise TimeoutError("late")\n',
    });
    expect(edgesFrom('t.py')).toContain('instantiates TimeoutError@t.py');
    expect(edgesFrom('t.py').filter((e) => e.includes('other/far.py'))).toEqual([]);
  });

  it('leaves a name a star import may bring as it was', async () => {
    await index({
      'other/__init__.py': '',
      'other/far.py': FAR,
      't.py': 'from other.far import *\n\n\ndef run():\n    raise TimeoutError("late")\n',
    });
    expect(edgesFrom('t.py')).toContain('instantiates TimeoutError@other/far.py');
  });

  it('does not link an unrelated builtin namesake after an external or unrelated project star import', async () => {
    await index({
      'other/far.py': FAR,
      'helpers.py': 'def fmt(x):\n    return str(x)\n',
      'third_party.py': 'from json import *\n\ndef run():\n    raise TimeoutError("late")\n',
      'project_star.py': 'from helpers import *\n\ndef run():\n    raise TimeoutError("late")\n',
    });
    for (const file of ['third_party.py', 'project_star.py']) {
      expect(edgesFrom(file).filter((e) => e.includes('TimeoutError@other/far.py'))).toEqual([]);
    }
  });

  it('links the class actually exported by a project star import when another file has a namesake', async () => {
    await index({
      'a/far.py': FAR,
      'local.py': 'class TimeoutError(Exception):\n    pass\n',
      't.py': 'from local import *\n\ndef run():\n    raise TimeoutError("late")\n',
    });
    expect(edgesFrom('t.py')).toContain('instantiates TimeoutError@local.py');
    expect(edgesFrom('t.py')).not.toContain('instantiates TimeoutError@a/far.py');
  });

  it('follows a named re-export brought in through a star import', async () => {
    await index({
      'a/far.py': FAR,
      'origin.py': 'class TimeoutError(Exception):\n    pass\n',
      'bridge.py': 'from origin import TimeoutError\n',
      't.py': 'from bridge import *\n\ndef run():\n    raise TimeoutError("late")\n',
    });
    expect(edgesFrom('t.py')).toContain('instantiates TimeoutError@origin.py');
    expect(edgesFrom('t.py')).not.toContain('instantiates TimeoutError@a/far.py');
  });

  it('respects an empty or restrictive __all__ on a star-imported module', async () => {
    await index({
      'empty.py': '__all__ = []\nclass TimeoutError(Exception):\n    pass\n',
      'limited.py': '__all__ = ["Other"]\nclass TimeoutError(Exception):\n    pass\n',
      'empty_user.py': 'from empty import *\n\ndef run():\n    raise TimeoutError()\n',
      'limited_user.py': 'from limited import *\n\ndef run():\n    raise TimeoutError()\n',
    });
    for (const file of ['empty_user.py', 'limited_user.py']) {
      expect(edgesFrom(file).filter((e) => e.startsWith('instantiates TimeoutError@'))).toEqual([]);
    }
  });

  it('uses the final __all__ after reassignment and includes literal additions', async () => {
    await index({
      'removed.py': '__all__ = ["TimeoutError"]\n__all__ = []\nclass TimeoutError(Exception):\n    pass\n',
      'added.py': '__all__ = []\n__all__ += ["TimeoutError"]\nclass TimeoutError(Exception):\n    pass\n',
      'removed_user.py': 'from removed import *\n\ndef run():\n    raise TimeoutError()\n',
      'added_user.py': 'from added import *\n\ndef run():\n    raise TimeoutError()\n',
    });
    expect(edgesFrom('removed_user.py')).not.toContain('instantiates TimeoutError@removed.py');
    expect(edgesFrom('added_user.py')).toContain('instantiates TimeoutError@added.py');
  });

  it('does not treat a commented-out __all__ item as an export', async () => {
    await index({
      'module.py': '__all__ = ["Other", # "TimeoutError"\n]\nclass TimeoutError(Exception):\n    pass\n',
      't.py': 'from module import *\n\ndef run():\n    raise TimeoutError()\n',
    });
    expect(edgesFrom('t.py')).not.toContain('instantiates TimeoutError@module.py');
  });

  it('recognizes triple-quoted literal names in __all__', async () => {
    await index({
      'module.py': '__all__ = ["""TimeoutError"""]\nclass TimeoutError(Exception):\n    pass\n',
      't.py': 'from module import *\n\ndef run():\n    raise TimeoutError()\n',
    });
    expect(edgesFrom('t.py')).toContain('instantiates TimeoutError@module.py');
  });

  it('does not infer a project binding from a dynamically assembled __all__', async () => {
    await index({
      'dynamic.py': 'names = []\n__all__ = names\nclass TimeoutError(Exception):\n    pass\n',
      't.py': 'from dynamic import *\n\ndef run():\n    raise TimeoutError()\n',
      'bridge.py': 'from dynamic import *\n',
      'indirect.py': 'from bridge import *\n\ndef run():\n    raise TimeoutError()\n',
      'expression.py': '__all__ = ["TimeoutError" if False else "Other"]\nclass TimeoutError(Exception):\n    pass\n',
      'expression_user.py': 'from expression import *\n\ndef run():\n    raise TimeoutError()\n',
    });
    expect(edgesFrom('t.py')).not.toContain('instantiates TimeoutError@dynamic.py');
    expect(edgesFrom('indirect.py')).not.toContain('instantiates TimeoutError@dynamic.py');
    expect(edgesFrom('expression_user.py')).not.toContain('instantiates TimeoutError@expression.py');
  });

  it('prefers the last star import when both project modules export the name', async () => {
    await index({
      'first.py': 'class TimeoutError(Exception):\n    pass\n',
      'second.py': 'class TimeoutError(Exception):\n    pass\n',
      't.py': 'from first import *\nfrom second import *\n\ndef run():\n    raise TimeoutError()\n',
    });
    expect(edgesFrom('t.py')).toContain('instantiates TimeoutError@second.py');
    expect(edgesFrom('t.py')).not.toContain('instantiates TimeoutError@first.py');
  });

  it('does not assume an earlier project binding survives a later unknown star import', async () => {
    await index({
      'first.py': 'class TimeoutError(Exception):\n    pass\n',
      't.py': 'from first import *\nfrom third_party_module import *\n\ndef run():\n    raise TimeoutError()\n',
    });
    expect(edgesFrom('t.py')).not.toContain('instantiates TimeoutError@first.py');
  });

  it('resolves a module definition after an unknown star import but not before it', async () => {
    await index({
      'defined_last.py': 'from third_party_module import *\nclass TimeoutError(Exception):\n    pass\n',
      'imported_last.py': 'class TimeoutError(Exception):\n    pass\nfrom third_party_module import *\n',
      'last_user.py': 'from defined_last import *\n\ndef run():\n    raise TimeoutError()\n',
      'first_user.py': 'from imported_last import *\n\ndef run():\n    raise TimeoutError()\n',
    });
    expect(edgesFrom('last_user.py')).toContain('instantiates TimeoutError@defined_last.py');
    expect(edgesFrom('first_user.py')).not.toContain('instantiates TimeoutError@imported_last.py');
  });

  it('rechecks the call when a star-imported module adds the builtin name', async () => {
    await index({
      'other/far.py': FAR,
      'helpers.py': 'def fmt(x):\n    return x\n',
      't.py': 'from helpers import *\n\ndef run():\n    raise TimeoutError()\n',
    });
    expect(edgesFrom('t.py').filter((e) => e.includes('TimeoutError@'))).toEqual([]);
    fs.writeFileSync(path.join(tempDir!, 'helpers.py'), 'class TimeoutError(Exception):\n    pass\n');
    await cg!.sync();
    expect(edgesFrom('t.py')).toContain('instantiates TimeoutError@helpers.py');
    expect(edgesFrom('t.py')).not.toContain('instantiates TimeoutError@other/far.py');
  });

  it('resolves star-imported builtins through the compiled CommonJS engine', async () => {
    const CompiledCodeGraph = require('../dist').default as typeof CodeGraph;
    await index({
      'origin.py': 'class TimeoutError(Exception):\n    pass\n',
      'bridge.py': 'from origin import *\n',
      't.py': 'from bridge import *\n\ndef run():\n    raise TimeoutError()\n',
    }, CompiledCodeGraph);
    expect(edgesFrom('t.py')).toContain('instantiates TimeoutError@origin.py');
  });

  it('still links a method of that name called on self', async () => {
    await index({
      't.py': 'class Report:\n    def format(self):\n        return ""\n\n    def render(self):\n        return self.format()\n',
    });
    expect(edgesFrom('t.py')).toContain('calls Report::format@t.py');
  });
});
