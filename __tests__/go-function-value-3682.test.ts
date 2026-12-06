import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let graph: CodeGraph;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-go-function-value-3682-'));
  const files: Record<string, string> = {
    'go.mod': 'module example.com/p\n\ngo 1.22\n',
    'a-command.go': `package p
type Command struct{}
func (c *Command) Value() int { return 1 }
func NewCommand() *Command { return &Command{} }
func (c *Command) Close() error { return nil }
`,
    'b-box.go': `package p
import "os"
type Box[T any] struct { v T }
func NewBox[T any]() *Box[T] { return &Box[T]{} }
func NewIntBoxFunc() *Box[int] { return &Box[int]{} }
func (b *Box[T]) Value() int { return 2 }
var NewIntBox = NewBox[int]
var NewIntBoxAlias = NewIntBoxFunc
var (
  NewNested = NewBox[[]int]
)
func externalFile() *os.File { return nil }
var SelectFile = externalFile
`,
    'use.go': `package p
func genericVar() int { return NewIntBox().Value() }
func funcVar() int { return NewIntBoxAlias().Value() }
func nestedVar() int { return NewNested().Value() }
func genericCall() int { return NewBox[int]().Value() }
func funcCall() int { return NewIntBoxFunc().Value() }
func genericVarLocal() int {
  b := NewIntBox()
  return b.Value()
}
func localFuncVar() int {
  mk := NewIntBoxFunc
  return mk().Value()
}
func localGenericVar() int {
  mk := NewBox[int]
  return mk().Value()
}
func localNestedGenericVar() int {
  mk := NewBox[[]int]
  return mk().Value()
}
func shadowedParameter(NewIntBox func() *Command) int {
  return NewIntBox().Value()
}
func shadowedFunction(NewIntBoxFunc func() *Command) int {
  return NewIntBoxFunc().Value()
}
func externalResult() { SelectFile().Close() }
func laterMethod() { NewIntBox().Later() }
`,
  };
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(root, name), content);
  graph = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  graph?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function valueTargets(caller: string, method = 'Value'): string[] {
  const node = graph.getNodesInFile('use.go').find((n) => n.name === caller && n.kind === 'function');
  expect(node, caller).toBeDefined();
  return graph.getOutgoingEdges(node!.id)
    .filter((edge) => edge.kind === 'calls')
    .map((edge) => graph.getNode(edge.target))
    .filter((target) => target?.kind === 'method' && target.name === method)
    .map((target) => `${target!.filePath.replace(/\\/g, '/')}::${target!.qualifiedName}`)
    .sort();
}

describe('Go calls through function-valued variables (#3682)', () => {
  it.each(['genericVar', 'funcVar', 'genericVarLocal', 'localFuncVar', 'localGenericVar', 'localNestedGenericVar', 'nestedVar'])
  ('links %s through the named function result, not an unrelated Value method', (caller) => {
    expect(valueTargets(caller)).toEqual(['b-box.go::Box::Value']);
  });

  it.each(['genericCall', 'funcCall'])('preserves a direct constructor call from %s', (caller) => {
    expect(valueTargets(caller)).toEqual(['b-box.go::Box::Value']);
  });

  it.each(['shadowedParameter', 'shadowedFunction'])('respects the parameter shadowing in %s', (caller) => {
    expect(valueTargets(caller)).toEqual(['a-command.go::Command::Value']);
  });

  it('retries a missing project method when another file adds it', async () => {
    expect(valueTargets('laterMethod', 'Later')).toEqual([]);
    fs.writeFileSync(path.join(root, 'b-extra.go'), 'package p\nfunc (b *Box[T]) Later() {}\n');
    await graph.sync();
    expect(valueTargets('laterMethod', 'Later')).toEqual(['b-extra.go::Box::Later']);
  });

  it('rebinds callers when a package function variable changes on sync', async () => {
    const file = path.join(root, 'b-box.go');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('var NewIntBox = NewBox[int]', 'var NewIntBox = NewCommand'));
    await graph.sync();
    expect(valueTargets('genericVar')).toEqual(['a-command.go::Command::Value']);
    expect(valueTargets('genericVarLocal')).toEqual(['a-command.go::Command::Value']);
  });

  it('retries a previously external result when the function variable becomes a project factory', async () => {
    expect(valueTargets('externalResult', 'Close')).toEqual([]);
    const file = path.join(root, 'b-box.go');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('var SelectFile = externalFile', 'var SelectFile = NewCommand'));
    await graph.sync();
    expect(valueTargets('externalResult', 'Close')).toEqual(['a-command.go::Command::Close']);
  });

});
