/**
 * A call through a class name reaches a class method the class inherits,
 * read from its own and its ancestors' declaration heads, before any guess by
 * name: Horse's `THorse.Get('/ping', …)` is THorseCore's (three `class(…)`
 * heads up), not a route-group interface's `Get`; DRF's `MyView.as_view()` is
 * APIView's; netbox's `ColorChoices.values()` is ChoiceSet's.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { ReferenceResolver } from '../src/resolution';
import { matchReference } from '../src/resolution/name-matcher';

let root = '';
let cg: CodeGraph;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-inherited-class-method-'));
  const files: Record<string, string> = {
    'src/Horse.Core.pas': `unit Horse.Core;

interface

type
  THorseCore = class
  public
    class function Get(const APath: string): THorseCore;
  end;

implementation

class function THorseCore.Get(const APath: string): THorseCore;
begin
  Result := nil;
end;

end.
`,
    'src/Horse.Core.Group.pas': `unit Horse.Core.Group;

interface

type
  IHorseCoreGroup = interface
    function Get(const APath: string): IHorseCoreGroup;
  end;

implementation

end.
`,
    'src/Horse.pas': `unit Horse;

interface

uses Horse.Core;

type
  THorseProvider = class(THorseCore)
  end;

  THorse = class(THorseProvider)
  end;

implementation

end.
`,
    'samples/Console.dpr': `program Console;

uses Horse;

begin
  THorse.Get('/ping');
end.
`,
    'app/views.py': `class APIView:
    @classmethod
    def as_view(cls):
        return cls


class GenericAPIView(APIView):
    pass


class UserList(GenericAPIView):
    pass


class Router:
    def as_view(self):
        return None
`,
    'app/urls.py': `from app.views import UserList

urlpatterns = [UserList.as_view()]
`,
  };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

/** `Owner::member` of every call edge out of a file. */
function callsFrom(file: string): string[] {
  const ids = cg.getNodesInFile(file).map((n) => n.id);
  return cg
    .getOutgoingEdgesFrom(ids)
    .filter((e) => e.kind === 'calls')
    .map((e) => cg.getNode(e.target)!.qualifiedName)
    .sort();
}

describe('a class method reached through a subclass name', () => {
  it('Pascal: walks the class(…) heads', () => {
    expect(callsFrom('samples/Console.dpr').filter((q) => q.endsWith('Get'))).toEqual(['THorseCore::Get']);
  });

  it('Python: walks the class bases', () => {
    expect(callsFrom('app/urls.py')).toEqual(['APIView::as_view']);
  });
});

describe('Python subclass with an explicitly imported base', () => {
  const baseWithHit = `class Base:
    @classmethod
    def hit(cls):
        return cls
`;
  const sourceImport = 'from z.real import Base\n';
  const childClass = 'class Child(Base):\n    pass\n';
  const run = 'def run():\n    return Child.hit()\n';
  const alias = 'from z.real import Base as Parent\n';
  const other = 'from a import Base as Other\n';

  async function withPythonProject(files: Record<string, string>, check: (graph: CodeGraph, project: string) => void | Promise<void>): Promise<void> {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-imported-base-'));
    let graph: CodeGraph | undefined;
    try {
      for (const [file, source] of Object.entries(files)) {
        const target = path.join(project, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, source);
      }
      graph = await CodeGraph.init(project, { index: true });
      await check(graph, project);
    } finally {
      graph?.close();
      fs.rmSync(project, { recursive: true, force: true });
    }
  }

  function runTargetNodes(graph: CodeGraph) {
    const caller = graph.getNodesInFile('child.py').find((node) => node.kind === 'function' && node.name === 'run')!;
    return graph.getOutgoingEdgesFrom([caller.id], ['calls']).map((edge) => graph.getNode(edge.target)!);
  }

  function runTargets(graph: CodeGraph): string[] {
    return runTargetNodes(graph).map((node) => `${node.filePath}:${node.qualifiedName}`);
  }

  it('keeps the confidence of an unambiguous inherited class call', async () => {
    await withPythonProject({
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': sourceImport + childClass + run,
    }, (graph) => {
      expect(runTargets(graph)).toEqual(['z/real.py:Base::hit']);
      const caller = graph.getNodesInFile('child.py').find((node) => node.name === 'run')!;
      const calls = graph.getOutgoingEdgesFrom([caller.id], ['calls']);
      expect(calls.map((edge) => edge.metadata?.confidence)).toEqual([0.9]);
    });
  });

  it('resolves distinct indexed callers without looking each caller up by ID', async () => {
    const body = Array.from({ length: 24 }, (_, i) => `def run${i}():\n    return Child.hit()\n`).join('');
    await withPythonProject({
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': sourceImport + childClass + body,
    }, (graph) => {
      const filePath = 'child.py';
      const callers = graph.getNodesInFile(filePath).filter((node) => node.kind === 'function');
      const callerIds = new Set(callers.map((node) => node.id));
      const target = graph.getNodesInFile('z/real.py').find((node) => node.name === 'hit')!;
      const base = (graph as unknown as { resolver: ReferenceResolver }).resolver.getResolutionContext();
      let callerLookups = 0;
      const context = {
        ...base,
        getNodeById(id: string) {
          if (callerIds.has(id)) callerLookups++;
          return base.getNodeById?.(id) ?? null;
        },
      };
      expect(callers).toHaveLength(24);
      for (const caller of callers) {
        expect(matchReference({
          referenceName: 'Child.hit', referenceKind: 'calls', filePath, language: 'python',
          fromNodeId: caller.id, line: caller.startLine + 1, column: 11,
        }, context)).toMatchObject({ targetNodeId: target.id, confidence: 0.85, resolvedBy: 'qualified-name' });
      }
      expect(callerLookups).toBe(0);
    });
  });

  it.each([
    'def run(Child: Local):\n    return Child.hit()\n',
    'def outer(Child: Local):\n    def run():\n        return Child.hit()\n',
  ])('respects a parameter shadowing the subclass in %s', async (caller) => {
    const local = baseWithHit.replace('class Base:', 'class Local:');
    await withPythonProject({
      'a.py': baseWithHit,
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': sourceImport + childClass + local + caller,
    }, (graph) => {
      expect(runTargets(graph)).toEqual(['child.py:Local::hit']);
    });
  });

  it('resolves the inherited method from a function with parameters and several statements', async () => {
    await withPythonProject({
      'a.py': baseWithHit,
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': sourceImport + childClass + 'def run(value, *, extra):\n    print(value)\n    return Child.hit()\n',
    }, (graph) => {
      expect(runTargets(graph)).toEqual(['z/real.py:Base::hit']);
    });
  });

  it('takes the same fallback when a plain parameter shadows the subclass', async () => {
    await withPythonProject({
      'a.py': baseWithHit,
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': sourceImport + childClass + 'def run(Child):\n    return Child.hit()\n',
    }, (graph) => {
      expect(runTargets(graph)).toEqual(['a.py:Base::hit']);
    });
  });

  it('keeps a direct class-body caller on the existing class-resolution path', async () => {
    await withPythonProject({
      'a.py': baseWithHit,
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': sourceImport + childClass + 'class Caller:\n    value = Child.hit()\n',
    }, (graph) => {
      const filePath = 'child.py';
      const caller = graph.getNodesInFile(filePath).find((node) => node.name === 'Caller')!;
      const context = (graph as unknown as { resolver: ReferenceResolver }).resolver.getResolutionContext();
      const target = graph.getNodesInFile('a.py').find((node) => node.name === 'hit')!;
      expect(matchReference({
        referenceName: 'Child.hit', referenceKind: 'calls', filePath, language: 'python',
        fromNodeId: caller.id, line: caller.startLine + 1, column: 12,
      }, context)).toMatchObject({ targetNodeId: target.id, confidence: 0.85 });
    });
  });

  it.each([
    ['a Unicode function name', 'def grüß(Child):\n    return Child.hit()\ngrüß(Other)\n'],
    ['a nested type parameter bound', 'def run[T: list[str]](Child):\n    return Child.hit()\nrun(Other)\n'],
    ['a formatted-string lambda', 'def run():\n    return f"{(lambda Child: Child.hit())(Other)}"\nrun()\n'],
    ['a formatted-string comprehension', 'def run():\n    return f"{[Child.hit() for Child in [Other]]}"\nrun()\n'],
  ])('preserves the existing call resolution for a receiver shadowed by %s', async (_label, body) => {
    await withPythonProject({
      'a.py': baseWithHit,
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': sourceImport + other + childClass + body,
    }, (graph) => {
      const nodes = graph.getNodesInFile('child.py');
      const targets = graph.getOutgoingEdgesFrom(nodes.map(node => node.id), ['calls'])
        .map(edge => graph.getNode(edge.target)!)
        .filter(node => node.name === 'hit');
      expect(targets.map(node => node.filePath)).toEqual(['a.py']);
    });
  });

  it('reads same-name method candidates once per file for repeated inherited calls', async () => {
    const size = 32;
    const spare = Array.from({ length: size }, (_, i) => baseWithHit.replace('class Base:', `class Spare${i}:`)).join('');
    const callers = Array.from({ length: size }, (_, i) => run.replace('def run(', `def run${i}(`)).join('');
    await withPythonProject({
      'z/__init__.py': '',
      'z/real.py': baseWithHit + spare,
      'child.py': sourceImport + childClass + spare + callers,
    }, (graph) => {
      const filePath = 'child.py';
      const files = [filePath, 'z/real.py'];
      const nodes = graph.getNodesInFile(filePath).filter(node => node.kind === 'function');
      expect(nodes).toHaveLength(size);
      const base = (graph as unknown as { resolver: ReferenceResolver }).resolver.getResolutionContext();
      let reads = 0;
      const byFile = new Map(files.map(file => [file, base.getNodesInFile(file).map(node => node.kind === 'method'
        ? new Proxy(node, {
          get(target, key, receiver) {
            if (key === 'kind' || key === 'qualifiedName') reads++;
            return Reflect.get(target, key, receiver);
          },
        })
        : node)]));
      const context = { ...base, getNodesInFile: (file: string) => byFile.get(file) ?? base.getNodesInFile(file) };
      const target = graph.getNodesInFile('z/real.py').find(node => node.qualifiedName === 'Base::hit')!;
      for (const caller of nodes) {
        expect(matchReference({
          referenceName: 'Child.hit', referenceKind: 'calls', filePath, language: 'python',
          fromNodeId: caller.id, line: caller.startLine + 1, column: 11,
        }, context)).toMatchObject({ targetNodeId: target.id, confidence: 0.85 });
      }
      expect(reads).toBeLessThan(size * 12);
    });
  });

  it.each(['separate', 'combined'])('reads %s imports from one module proportionally to their source size', async (shape) => {
    const parents = Array.from({ length: 24 }, (_, i) => `Base${i}`);
    const imports = shape === 'combined'
      ? `from z.real import ${parents.join(', ')}\n`
      : parents.map(parent => `from z.real import ${parent}\n`).join('');
    const bodies = parents.map((parent, i) => `class Child${i}(${parent}): pass\ndef run${i}():\n    return Child${i}.hit()\n`).join('');
    await withPythonProject({
      'z/__init__.py': '',
      'z/real.py': parents.map(parent => baseWithHit.replace('class Base:', `class ${parent}:`)).join(''),
      'child.py': imports + bodies,
    }, (graph) => {
      const filePath = 'child.py';
      const base = (graph as unknown as { resolver: ReferenceResolver }).resolver.getResolutionContext();
      let signatureLength = 0;
      const childNodes = base.getNodesInFile(filePath).map(node => node.kind === 'import'
        ? new Proxy(node, {
          get(target, key, receiver) {
            const value = Reflect.get(target, key, receiver);
            if (key === 'signature') signatureLength += value?.length ?? 0;
            return value;
          },
        })
        : node);
      const context = { ...base, getNodesInFile: (file: string) => file === filePath ? childNodes : base.getNodesInFile(file) };
      const targets = new Map(graph.getNodesInFile('z/real.py').map(node => [node.qualifiedName, node.id]));
      const callers = childNodes.filter(node => node.kind === 'function');
      expect(callers).toHaveLength(parents.length);
      for (const caller of callers) {
        const index = caller.name.slice(3);
        expect(matchReference({
          referenceName: `Child${index}.hit`,
          referenceKind: 'calls', filePath, language: 'python',
          fromNodeId: caller.id, line: caller.startLine + 1, column: 11,
        }, context)).toMatchObject({ targetNodeId: targets.get(`Base${index}::hit`), confidence: 0.85 });
      }
      expect(signatureLength).toBeLessThan(imports.length * 4);
    });
  });

  it.each([
    'def grüß():\n    return Child.hit()\n',
    'def run():\n    return f"{Child.hit()}"\n',
  ])('still follows the bound base when the receiver is visible in %s', async (body) => {
    await withPythonProject({
      'a.py': baseWithHit,
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': alias + childClass.replace('Base', 'Parent') + body,
    }, (graph) => {
      const nodes = graph.getNodesInFile('child.py');
      const targets = graph.getOutgoingEdgesFrom(nodes.map(node => node.id), ['calls'])
        .map(edge => graph.getNode(edge.target)!)
        .filter(node => node.name === 'hit');
      expect(targets.map(node => node.filePath)).toEqual(['z/real.py']);
    });
  });

  it('is no method of a nested class that is named like the subclass', async () => {
    const nested = baseWithHit.replace('class Base:', 'class Child:').trimEnd().split('\n').map(line => '    ' + line).join('\n');
    await withPythonProject({
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': sourceImport + childClass + `class Holder:\n${nested}\n` + run,
    }, (graph) => {
      expect(runTargets(graph)).toEqual(['z/real.py:Base::hit']);
    });
  });

  it.each([
    ['a multiline formatted lambda', '', 'def run():\n    return f"{(lambda Child:\n        Child.hit())(Other)}"\n'],
    ['a multiline formatted comprehension', '', 'def run():\n    return f"{[Child.hit()\n        for Child in [Other]]}"\n'],
    ['a sliced tuple target that rebinds the receiver', childClass + 'box = []\nbox[:], Child = [], Other\n', run],
    ['a nested tuple target after a slice', childClass + 'box = []\nbox[:], (Child, x) = [], (Other, 1)\n', run],
    ['a sliced tuple target that rebinds the base', 'box = []\nbox[:], Base = [], Other\n' + childClass, run],
  ])('keeps existing dispatch with %s', async (_label, declarations, body) => {
    await withPythonProject({
      'a.py': baseWithHit,
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': sourceImport + other + (declarations || childClass) + body,
    }, (graph) => {
      expect(runTargets(graph)).toEqual(['a.py:Base::hit']);
    });
  });

  it.each([
    ['a same-quote lambda operand', 'f"{(lambda Child: "prefix" and\n        Child.hit())(Other)}"'],
    ['a same-quote field before a lambda', 'f"{"label"}{(lambda Child:\n        Child.hit())(Other)}"'],
    ['a same-quote comprehension operand', 'f"{["x" and\n        Child.hit() for Child in [Other]]}"'],
    ['a single-quoted lambda operand', "f'{(lambda Child: 'prefix' and\n        Child.hit())(Other)}'"],
    ['a raw formatted lambda', 'RF"{(lambda Child: "prefix" and\n        Child.hit())(Other)}"'],
  ])('keeps existing dispatch after %s', async (_label, expression) => {
    await withPythonProject({
      'a.py': baseWithHit,
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': sourceImport + other + childClass + `def run():\n    return ${expression}\n`,
    }, (graph) => {
      expect(runTargets(graph)).toEqual(['a.py:Base::hit']);
    });
  });

  it.each([
    ['a formatted field without a binder', 'def run():\n    return f"{("prefix" and\n        Child.hit())}"\n'],
    ['a formatted binder in a separate scope', 'def helper():\n    return f"{(lambda Child: "prefix" and\n        Child.hit())(Other)}"\n' + run],
  ])('still follows the base with %s', async (_label, body) => {
    await withPythonProject({
      'a.py': baseWithHit,
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': sourceImport + other + childClass + body,
    }, (graph) => {
      expect(runTargets(graph)).toEqual(['z/real.py:Base::hit']);
    });
  });

  it.each([
    ['a continued lambda parameter', '', 'def run():\n    return (lambda \\\n        Child: Child.hit())(Other)\n'],
    ['a lambda parameter after a lambda default', '', 'def run():\n    return (lambda x=lambda: 0, Child=Other: Child.hit())()\n'],
    ['a compact comprehension target', '', 'def run():\n    return [Child.hit() for (Child,)in [(Other,)]]\n'],
    ['a receiver after a lambda in a tuple target', childClass + 'box = [0]\nbox[(lambda: 0)()], Child = 0, Other\n', run],
    ['a base after a lambda in a tuple target', 'box = [0]\nbox[(lambda: 0)()], Base = 0, Other\n' + childClass, run],
    ['a parameter with an equivalent Unicode spelling', '', 'def run(Ｃhild=Other):\n    return Child.hit()\n'],
    ['a receiver reassigned with an equivalent Unicode spelling', childClass + 'Ｃhild = Other\n', run],
    ['a base reassigned with an equivalent Unicode spelling', 'Ｂase = Other\n' + childClass, run],
  ])('keeps existing dispatch with %s', async (_label, declarations, body) => {
    await withPythonProject({
      'a.py': baseWithHit,
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': sourceImport + other + (declarations || childClass) + body,
    }, (graph) => {
      expect(runTargets(graph)).toEqual(['a.py:Base::hit']);
    });
  });

  it.each([
    'def run():\n    return (lambda value: Child.hit())(0)\n',
    'def run():\n    return [Child.hit() for (item,)in [(0,)]]\n',
    'def run[\n    T: list[str],\n](arg: T):\n    return Child.hit()\n',
  ])('follows the base when a nearby binder does not name the receiver in %s', async (body) => {
    await withPythonProject({
      'a.py': baseWithHit,
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': alias + childClass.replace('Base', 'Parent') + body,
    }, (graph) => {
      expect(runTargets(graph)).toEqual(['z/real.py:Base::hit']);
    });
  });

  it.each([
    ['class Child[Parent](Parent): pass\n', run],
    [childClass.replace('Base', 'Parent'), 'def run[Child]():\n    return Child.hit()\n'],
  ])('keeps existing dispatch when a type parameter shadows the imported class in %s %s', async (declaration, body) => {
    await withPythonProject({
      'a.py': baseWithHit,
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': alias + other + declaration + body,
    }, (graph) => {
      expect(runTargets(graph)).toEqual([]);
    });
  });

  it('does not rescan an annotated function body for each receiver', async () => {
    const size = 24;
    const receivers = Array.from({ length: size }, (_, i) => 'Child' + i);
    const classes = receivers.map(name => 'class ' + name + '(Base): pass\n').join('');
    const calls = receivers.map(name => '    ' + name + '.hit()\n').join('');
    await withPythonProject({
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': sourceImport + classes + 'def run() -> None:\n' + calls,
    }, (graph) => {
      const filePath = 'child.py';
      const { resolver } = graph as unknown as { resolver: ReferenceResolver };
      const context = { ...resolver.getResolutionContext() };
      const caller = graph.getNodesInFile(filePath).find(node => node.name === 'run')!;
      const target = graph.getNodesInFile('z/real.py').find(node => node.qualifiedName === 'Base::hit')!;
      const originalExec = RegExp.prototype.exec;
      const answers = [];
      let statementReads = 0;
      RegExp.prototype.exec = function (text) {
        if (this.source === '^global\\s+(.+)$' && /^Child\d+\.hit\(\)$/.test(text)) statementReads++;
        return originalExec.call(this, text);
      };
      try {
        for (const [index, receiver] of receivers.entries()) {
          answers.push(matchReference({
            referenceName: receiver + '.hit', referenceKind: 'calls', filePath, language: 'python',
            fromNodeId: caller.id, line: caller.startLine + index + 1, column: 4,
          }, context));
        }
      } finally {
        RegExp.prototype.exec = originalExec;
      }
      expect(answers.map(answer => answer?.targetNodeId)).toEqual(Array(size).fill(target.id));
      expect(statementReads).toBeLessThanOrEqual(size);
    });
  });

  it('checks indexed rebindings of a shared base name once per file', async () => {
    const size = 24;
    const definitions = Array.from({ length: size }, (_, i) =>
      `class Spare${i}:\n    def Base(self): pass\nclass Child${i}(Base): pass\ndef run${i}():\n    return Child${i}.hit()\n`).join('');
    await withPythonProject({ 'z/__init__.py': '', 'z/real.py': baseWithHit, 'child.py': sourceImport + definitions }, (graph) => {
      const filePath = 'child.py';
      const base = (graph as unknown as { resolver: ReferenceResolver }).resolver.getResolutionContext();
      let reads = 0;
      const nodes = base.getNodesInFile(filePath).map(node => node.kind === 'method'
        ? new Proxy(node, {
          get(target, key, receiver) {
            if (key === 'qualifiedName') reads++;
            return Reflect.get(target, key, receiver);
          },
        })
        : node);
      const context = { ...base, getNodesInFile: (file: string) => file === filePath ? nodes : base.getNodesInFile(file) };
      const target = graph.getNodesInFile('z/real.py').find(node => node.qualifiedName === 'Base::hit')!;
      const callers = nodes.filter(node => node.kind === 'function');
      expect(callers).toHaveLength(size);
      for (const caller of callers) {
        const index = caller.name.slice(3);
        expect(matchReference({
          referenceName: `Child${index}.hit`, referenceKind: 'calls', filePath, language: 'python',
          fromNodeId: caller.id, line: caller.startLine + 1, column: 11,
        }, context)).toMatchObject({ targetNodeId: target.id, confidence: 0.85 });
      }
      expect(reads).toBeLessThanOrEqual(size);
    });
  });

  it('checks a generic header once for calls sharing its scope', async () => {
    const size = 24;
    const header = 'def run[' + Array.from({ length: size }, (_, i) => `T${i}`).join(', ') + '](arg):';
    await withPythonProject({
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': sourceImport + childClass + header + '\n' + '    Child.hit()\n'.repeat(size),
    }, (graph) => {
      const filePath = 'child.py';
      const { resolver } = graph as unknown as { resolver: ReferenceResolver };
      const context = { ...resolver.getResolutionContext() };
      const caller = graph.getNodesInFile(filePath).find(node => node.name === 'run')!;
      const target = graph.getNodesInFile('z/real.py').find(node => node.qualifiedName === 'Base::hit')!;
      const originalTest = RegExp.prototype.test;
      const answers = [];
      let reads = 0;
      RegExp.prototype.test = function (text) {
        if (text === header && this.source.includes('async') && this.source.includes('def')) reads++;
        return originalTest.call(this, text);
      };
      try {
        for (let i = 0; i < size; i++) {
          answers.push(matchReference({
            referenceName: 'Child.hit', referenceKind: 'calls', filePath, language: 'python',
            fromNodeId: caller.id, line: caller.startLine + i + 1, column: 4,
          }, context));
        }
      } finally {
        RegExp.prototype.test = originalTest;
      }
      expect(answers.map(answer => answer?.targetNodeId)).toEqual(Array(size).fill(target.id));
      expect(answers.map(answer => answer?.confidence)).toEqual(Array(size).fill(0.85));
      expect(reads).toBeLessThanOrEqual(2);
    });
  });

  it('still follows the base for a separate scope after a multiline formatted binder', async () => {
    const shadow = 'def shadow():\n    return f"{(lambda Child:\n        Child.hit())(Other)}"\n';
    await withPythonProject({
      'a.py': baseWithHit,
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': sourceImport + other + childClass + shadow + run,
    }, (graph) => {
      expect(runTargets(graph)).toEqual(['z/real.py:Base::hit']);
    });
  });

  it('still follows the base when a slice assigns to an unrelated name and an annotation uses the base name', async () => {
    await withPythonProject({
      'a.py': baseWithHit,
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': sourceImport + other + childClass + 'box = []\nbox[:], value = [], Other\nvalue: Base = Other\n' + run,
    }, (graph) => {
      expect(runTargets(graph)).toEqual(['z/real.py:Base::hit']);
    });
  });

  it.each([
    { label: 'has no method on its base', module: 'a', method: false },
    { label: 'inherits the method when the other Base sorts first', module: 'z.a', method: true },
  ])('$label', async ({ module, method }) => {
    const baseFile = `${module.replace('.', '/')}.py`;
    const files = {
      [baseFile]: method ? baseWithHit : 'class Base:\n    pass\n',
      'b.py': baseWithHit,
      'child.py': `from ${module} import Base\n${childClass}${run}`,
      ...(module === 'z.a' ? { 'z/__init__.py': '' } : {}),
    };

    await withPythonProject(files, (graph) => {
      const childNodes = graph.getNodesInFile('child.py');
      const importedClasses = graph.getOutgoingEdgesFrom(childNodes.map((node) => node.id), ['imports'])
        .map((edge) => graph.getNode(edge.target)!)
        .filter((node) => node.kind === 'class')
        .map((node) => `${node.filePath}:${node.qualifiedName}`);
      expect(importedClasses).toEqual([`${baseFile}:Base`]);
      expect(runTargets(graph)).toEqual(method ? [`${baseFile}:Base::hit`] : []);
    });
  });

  it.each([
    { label: 'a star import can rebind the base', source: sourceImport + 'from a import *\n' + childClass + run },
    { label: 'a compact star import can rebind the base', source: sourceImport + 'from a import*\n' + childClass + run },
    { label: 'a continued star import can rebind the base', source: sourceImport + 'from a import \\\n    *\n' + childClass + run },
    { label: 'a conditional import can rebind the base', source: sourceImport + 'if True: from a import Base\n' + childClass + run },
    { label: 'an import after a semicolon can rebind the base', source: sourceImport + 'foo = 7; from a import Base\n' + childClass + run },
    { label: 'a star import can rebind the receiver', source: sourceImport + childClass + 'from a import *\n' + run,
      aSource: `${baseWithHit}class Child:\n    @classmethod\n    def hit(cls): return cls\n`, expected: 'a.py:Child::hit' },
    { label: 'a star import can rebind the exported class', source: sourceImport + childClass + run,
      exported: `${baseWithHit}from a import *\n` },
    { label: 'a chained assignment can rebind the base', source: sourceImport + other + 'spare = Base = Other\n' + childClass + run },
    { label: 'a tuple assignment can rebind the base', source: sourceImport + other + 'Base, spare = Other, 5\n' + childClass + run },
    { label: 'a chained assignment can rebind the receiver', source: sourceImport + other + childClass + 'spare = Child = Other\n' + run },
    { label: 'a tuple assignment can rebind the receiver', source: sourceImport + other + childClass + 'Child, spare = Other, 5\n' + run },
    { label: 'a formatted string can rebind the base', source: sourceImport + other + 'f"{(Base := Other)}"\n' + childClass + run },
    { label: 'a formatted string can rebind the receiver', source: sourceImport + other + childClass + 'f"{(Child := Other)}"\n' + run },
    { label: 'a continued walrus can rebind the base', source: sourceImport + other + 'if (Base \\\n := Other): pass\n' + childClass + run },
    { label: 'a continued walrus can rebind the receiver', source: sourceImport + other + childClass + 'if (Child \\\n := Other): pass\n' + run },
    { label: 'a comment can split an assignment to the base', source: sourceImport + other + 'if (Base # choose Other\n    := Other): pass\n' + childClass + run },
    { label: 'a comment can split an assignment to the receiver', source: sourceImport + other + childClass + 'if (Child  # select\n    # on another line\n    := Other): pass\n' + run },
    { label: 'a one-line suite after a slice can rebind the base', source: sourceImport + other + 'if [1,2][:1]: Base, spare = Other, 0\n' + childClass + run },
    { label: 'a function can rebind the global receiver', source: sourceImport + other + childClass + 'def run():\n    global Child\n    Child = Other\n    return Child.hit()\n' },
  ])('$label', async ({ source, aSource = baseWithHit, exported = baseWithHit, expected = 'a.py:Base::hit' }) => {
    await withPythonProject({ 'a.py': aSource, 'z/__init__.py': '', 'z/real.py': exported, 'child.py': source }, (graph) => {
      expect(runTargets(graph)).toEqual([expected]);
    });
  });

  it.each([
    { label: 'an assigned method', body: '    @staticmethod\n    def other(): return 7\n    hit = other\n', expected: ['child.py:Child::other'] },
    { label: 'a lambda', body: '    hit = lambda: 123\n', expected: [] },
    { label: 'a nested class', body: '    class hit: pass\n', expected: [] },
  ])('$label shadows the inherited method', async ({ body, expected }) => {
    await withPythonProject({
      'a.py': baseWithHit,
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': `${alias}class Child(Parent):\n${body}${run}`,
    }, (graph) => {
      expect(runTargets(graph)).toEqual(expected);
    });
  });

  it.each([
    'class Child(Parent):\n    if True: from a import hit\n',
    'class Child(Parent): foo = 7; from a import hit\n',
  ])('a class-body import shadows the inherited method in %s', async (child) => {
    await withPythonProject({
      'a.py': baseWithHit + 'def hit(): return 7\n',
      'z/__init__.py': '',
      'z/real.py': baseWithHit,
      'child.py': alias + child + run,
    }, (graph) => {
      expect(runTargets(graph)).toEqual(['a.py:hit']);
    });
  });

  it.each([
    { label: 'the last of duplicate definitions', exported: baseWithHit + '    @classmethod\n    def hit(cls): return 2\n', expected: [6] },
    { label: 'nothing in a dead branch', exported: 'class Base:\n    if False:\n        @classmethod\n        def hit(cls): return cls\n', expected: [] },
    { label: 'what a type-checking branch declares', exported: 'from typing import TYPE_CHECKING\nclass Base:\n    if TYPE_CHECKING:\n        @classmethod\n        def hit(cls): return cls\n', expected: [5] },
  ])('an aliased base gives $label', async ({ exported, expected }) => {
    await withPythonProject({
      'a.py': baseWithHit,
      'z/__init__.py': '',
      'z/real.py': exported,
      'child.py': alias + childClass.replace('Base', 'Parent') + run,
    }, (graph) => {
      expect(runTargetNodes(graph).filter((node) => node.filePath === 'z/real.py').map((node) => node.startLine)).toEqual(expected);
      expect(runTargetNodes(graph)).toHaveLength(expected.length);
    });
  });

  it.each([
    ['lambda after a continued string', '', 'def run():\n    return ("a\\\nb", (lambda Child: Child.hit())(Other))\n', []],
    ['comprehension after a continued string', '', 'def run():\n    return ("a\\\nb", [Child.hit() for Child in [Other]])\n', ['a.py']],
    ['local assignment after a continued string', '', 'def run():\n    word = "a\\\nb"; Child = Other\n    return Child.hit()\n', ['a.py']],
    ['receiver tuple assignment after a continued string', 'word = "a\\\nb"; Child, _ = Other, 0\n', run, ['a.py']],
    ['base tuple assignment after a continued string', 'word = "a\\\nb"; Parent, _ = Other, 0\n', run, ['a.py']],
    ['enclosing class type parameter', '', 'class Holder[Child]:\n    def run(self):\n        return Child.hit()\n', []],
    ['receiver class type parameter', '', 'class Child[Child](Parent):\n    def run(self):\n        return Child.hit()\n', []],
    ['type parameter outside a nested function', '', 'class Holder[Child]:\n    def outer(self):\n        def run():\n            return Child.hit()\n        return run()\n', []],
  ])('is to what the name holds, or to nothing, with a %s', async (_label, extra, body, expected) => {
    const declaration = 'class Child(Parent): pass\n';
    const declarations = body.startsWith('class Child[') ? body
      : extra.includes('Parent,') ? extra + declaration + body : declaration + extra + body;
    await withPythonProject({
      'a.py': baseWithHit, 'z/__init__.py': '', 'z/real.py': baseWithHit,
      'child.py': alias + other + declarations,
    }, (graph) => {
      const nodes = graph.getNodesInFile('child.py');
      const hits = graph.getOutgoingEdgesFrom(nodes.map(node => node.id), ['calls'])
        .map(edge => graph.getNode(edge.target)!).filter(node => node.name === 'hit');
      expect(hits.map(node => node.filePath)).toEqual(expected);
    });
  });

  it.each([
    'def run():\n    word = "a\\\nChild = Other"\n    return Child.hit()\n',
    'class Holder[Other]:\n    def run(self):\n        return Child.hit()\n',
  ])('follows the imported base when the receiver remains visible in %s', async (body) => {
    await withPythonProject({
      'a.py': baseWithHit, 'z/__init__.py': '', 'z/real.py': baseWithHit,
      'child.py': alias + 'class Child(Parent): pass\n' + body,
    }, (graph) => {
      const nodes = graph.getNodesInFile('child.py');
      const hits = graph.getOutgoingEdgesFrom(nodes.map(node => node.id), ['calls'])
        .map(edge => graph.getNode(edge.target)!).filter(node => node.name === 'hit');
      expect(hits.map(node => node.filePath)).toEqual(['z/real.py']);
    });
  });

  it.each(['plain', 'overloaded'])('looks up %s methods proportionally to the number of parents', async (shape) => {
    const size = 24;
    const numbers = Array.from({ length: size }, (_, i) => i);
    const methods = [
      '    @overload\n    @classmethod\n    def hit(cls, x: int = 0) -> int: ...\n',
      '    @overload\n    @classmethod\n    def hit(cls, x: str) -> str: ...\n',
    ].join('');
    const method = '    @classmethod\n    def hit(cls, x=0): return x\n';
    type Context = ReturnType<ReferenceResolver['getResolutionContext']>;
    const reads = { index: 0, direct: 0 };
    const countMethods = (context: Context, phase: keyof typeof reads): void => {
      const named = context.getNodesInFileNamed!;
      context.getNodesInFileNamed = (file, name) => {
        const nodes = named(file, name);
        if (file !== 'z/real.py' || name !== 'hit') return nodes;
        return new Proxy(nodes, {
          get(target, key, receiver) {
            if (typeof key === 'string' && /^\d+$/.test(key)) reads[phase]++;
            return Reflect.get(target, key, receiver);
          },
        });
      };
    };
    const prototype = ReferenceResolver.prototype as unknown as { createContext(): Context };
    const createContext = prototype.createContext;
    prototype.createContext = function () {
      const context = createContext.call(this);
      countMethods(context, 'index');
      return context;
    };
    try {
      await withPythonProject({
        'z/__init__.py': '',
        'z/real.py': (shape === 'overloaded' ? 'from typing import overload\n' : '') +
          numbers.map(i => 'class Base' + i + ':\n' + (shape === 'overloaded' ? methods : '') + method).join(''),
        'child.py': 'from z.real import ' + numbers.map(i => 'Base' + i).join(', ') + '\n' +
          numbers.map(i => 'class Child' + i + '(Base' + i + '): pass\n').join('') +
          'def run():\n' + numbers.map(i => '    Child' + i + '.hit()\n').join(''),
      }, (graph) => {
        const { resolver } = graph as unknown as { resolver: ReferenceResolver };
        // Use the uninstrumented method for the direct phase.
        prototype.createContext = createContext;
        const directContext = createContext.call(resolver);
        countMethods(directContext, 'direct');
        const caller = graph.getNodesInFile('child.py').find(node => node.name === 'run')!;
        const targets = new Map(graph.getNodesInFile('z/real.py').filter(node => node.name === 'hit').sort((a, b) => a.startLine - b.startLine)
          .map(node => [node.qualifiedName, node.id]));
        for (const i of numbers) {
          const target = targets.get('Base' + i + '::hit');
          expect(target).toBeDefined();
          expect(matchReference({
            referenceName: 'Child' + i + '.hit', referenceKind: 'calls', filePath: 'child.py', language: 'python',
            fromNodeId: caller.id, line: caller.startLine + i + 1, column: 4,
          }, directContext)).toMatchObject({ targetNodeId: target, confidence: 0.85 });
        }
        expect(reads.direct).toBeLessThanOrEqual(size * 6);
        expect(reads.index).toBeLessThanOrEqual(size * 6);
      });
    } finally {
      prototype.createContext = createContext;
    }
  });

  it.each([
    ['returné, Child = 1, Other\n', false],
    ['yieldπ, Parent = 1, Other\n', true],
    ['lambdaé, Child = 1, Other\n', false],
  ])('is to what a tuple assignment after a Unicode name gives, %s', async (assignment, beforeClass) => {
    const declaration = 'class Child(Parent): pass\n';
    await withPythonProject({
      'a.py': baseWithHit, 'z/__init__.py': '', 'z/real.py': baseWithHit,
      'child.py': alias + other + (beforeClass ? assignment + declaration : declaration + assignment) + run,
    }, (graph) => {
      expect(runTargets(graph)).toEqual(['a.py:Base::hit']);
    });
  });

  it('updates the inherited call across changes to a transitive parent', async () => {
    const forward = (source: string) => 'from ' + source + ' import Base as Grand\nclass Base(Grand): pass\n';
    const files = {
      'a.py': baseWithHit, 'b.py': baseWithHit, 'empty.py': 'class Base: pass\n',
      'mid.py': forward('a'), 'library.py': forward('mid'),
      'child.py': 'from library import Base as Parent\nclass Child(Parent): pass\n' +
        'def run():\n    (lambda Child: Child.hit())(None)\n    return Child.hit()\n',
    };
    await withPythonProject(files, async (graph, project) => {
      expect(runTargets(graph)).toEqual(['a.py:Base::hit']);
      for (const [step, [source, expected]] of ([
        ['b', ['b.py:Base::hit']],
        ['empty', []],
        ['a', ['a.py:Base::hit']],
      ] as const).entries()) {
        const edited = forward(source) + '# changing parent to ' + source + '\n';
        const file = path.join(project, 'mid.py');
        const modified = new Date(1_600_000_000_000 + 1000 * step);
        fs.writeFileSync(file, edited);
        fs.utimesSync(file, modified, modified);
        await graph.sync({ paths: ['mid.py'] });
        await withPythonProject({ ...files, 'mid.py': edited }, (fresh) => {
          expect(runTargets(fresh)).toEqual(expected);
          expect.soft(runTargets(graph), source).toEqual(runTargets(fresh));
        });
      }
    });
  });

  it('updates an inherited overload when its decorator import changes and is restored', async () => {
    const library = [
      'from typing import overload as signature',
      'class Base:',
      '    @signature',
      '    @classmethod',
      '    def hit(cls, x: int = 0) -> int: ...',
      '    @signature',
      '    @classmethod',
      '    def hit(cls, x: str) -> str: ...',
      '    @classmethod',
      '    def hit(cls, x=0): return x',
      '',
    ].join('\n');
    const files = {
      'library.py': library, 'custom.py': 'def overload(fn): return fn\n',
      'child.py': 'from library import Base as Parent\nclass Child(Parent): pass\n' + run,
    };
    const hitLines = (graph: CodeGraph) => runTargetNodes(graph).filter(node => node.name === 'hit').map(node => node.startLine);
    await withPythonProject(files, async (graph, project) => {
      expect(hitLines(graph)).toEqual([10]);
      for (const [step, [module, expected]] of ([['custom', [10]], ['typing', [10]]] as const).entries()) {
        const edited = library.replace('from typing', 'from ' + module) + '# decorator from ' + module + '\n';
        const file = path.join(project, 'library.py');
        const modified = new Date(1_600_000_000_000 + 1000 * step);
        fs.writeFileSync(file, edited);
        fs.utimesSync(file, modified, modified);
        await graph.sync({ paths: ['library.py'] });
        await withPythonProject({ ...files, 'library.py': edited }, (fresh) => {
          expect(hitLines(fresh)).toEqual(expected);
          expect.soft(hitLines(graph), module).toEqual(hitLines(fresh));
        });
      }
    });
  });

  const fallbackOverload = [
    'from typing import overload as signature',
    'class Base:',
    '    @signature',
    '    @classmethod',
    '    def hit(cls, x: int = 0) -> int: ...',
    '    @signature',
    '    @classmethod',
    '    def hit(cls, x: str) -> str: ...',
    '    @classmethod',
    '    def hit(cls, x=0): return x',
    '',
  ].join('\n');

  it.each([
    {
      label: 'an unaliased overload decorator changes and is restored',
      before: fallbackOverload,
      after: fallbackOverload.replace('from typing', 'from custom'),
      beforeTarget: 'library.py:Base::hit:10',
      afterTarget: 'library.py:Base::hit:10',
    },
    {
      label: 'an unaliased base gains and loses an imported parent',
      before: 'from b import Base as Grand\nclass Base(Grand): pass\n',
      after: 'class Base(object): pass\n',
      beforeTarget: 'b.py:Base::hit:3',
      afterTarget: 'a.py:Base::hit:3',
    },
  ])('refreshes the fallback when $label', async ({ before, after, beforeTarget, afterTarget }) => {
    const files = {
      'a.py': baseWithHit, 'b.py': baseWithHit, 'custom.py': 'def overload(fn): return fn\n',
      'library.py': before, 'child.py': 'from library import Base\n' + childClass + run,
    };
    const hits = (graph: CodeGraph) =>
      runTargetNodes(graph).filter(node => node.name === 'hit').map(node => node.filePath + ':' + node.qualifiedName + ':' + node.startLine);
    await withPythonProject(files, async (graph, project) => {
      expect(hits(graph)).toEqual([beforeTarget]);
      for (const [step, [source, expected]] of [[after, afterTarget], [before, beforeTarget]].entries()) {
        const file = path.join(project, 'library.py');
        const modified = new Date(1_600_000_000_000 + 1000 * step);
        const edited = source + '# sync step ' + step + '\n';
        fs.writeFileSync(file, edited);
        fs.utimesSync(file, modified, modified);
        await graph.sync({ paths: ['library.py'] });
        await withPythonProject({ ...files, 'library.py': edited }, (fresh) => {
          expect(hits(fresh)).toEqual([expected]);
          expect.soft(hits(graph), 'sync step ' + step).toEqual(hits(fresh));
        });
      }
    });
  });

  it('an aliased base resolves to the implementation of an overloaded method', async () => {
    await withPythonProject({
      'a.py': baseWithHit,
      'z/__init__.py': '',
      'z/real.py': [
        'from typing import overload',
        'class Base:',
        '    @overload',
        '    @classmethod',
        '    def hit(cls, a: int = 0) -> int: ...',
        '    @overload',
        '    @classmethod',
        '    def hit(cls, a: str) -> str: ...',
        '    @classmethod',
        '    def hit(cls, a=0): return a',
        '',
      ].join('\n'),
      'child.py': alias + childClass.replace('Base', 'Parent') + run,
    }, (graph) => {
      expect(runTargets(graph)).toEqual(['z/real.py:Base::hit']);
      expect(runTargetNodes(graph).map((node) => node.startLine)).toEqual([10]);
    });
  });
});
