import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const SOURCE = `package chain

import "time"

type Builder struct{}
func (b *Builder) Step() *Builder { return b }
func (b *Builder) Finish() int { return 1 }

func Build(b *Builder) int {
    return b.
        Step().
        Step().
        Finish()
}

type First struct{}
type Second struct{}
type Third struct{}
func (First) Next() Second { return Second{} }
func (Second) Next() Third { return Third{} }
func (Third) Finish() int { return 1 }
func (Builder) Format(s string) string { return s }

func DifferentTypes(b First) int {
    return b. // comments after the dot must not end the chain
        Next().Next().
        Finish()
}

func External() string {
    return time.
        Now().
        Format("2006")
}

func SingleLine(b *Builder) int { return b.Step().Finish() }

func MethodExpression(b First) Second {
    return First.
        Next(b)
}

func ShadowedTypeName(First *Builder) *Builder {
    return First.
        Step()
}

func PointerExpression(b *Builder) *Builder {
    return (*Builder).
        Step(b)
}

func ExpressionChain(b First) Third {
    return First.
        Next(b).
        Next()
}
`;

describe.each(['default', 'wasm'])('Go multiline call sites (%s)', (backend) => {
  let root = '';
  let graph: CodeGraph;
  let oldKernel: string | undefined;

  beforeAll(async () => {
    oldKernel = process.env.CODEGRAPH_KERNEL;
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else delete process.env.CODEGRAPH_KERNEL;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-go-sites-'));
    fs.writeFileSync(path.join(root, 'go.mod'), 'module example.com/chain\n\ngo 1.22\n');
    fs.writeFileSync(path.join(root, 'chain.go'), SOURCE);
    fs.writeFileSync(path.join(root, 'long.go'),
      `package chain\nfunc Long(b *Builder) int {\n return b.\n${'  Step().\n'.repeat(45)}  Finish()\n}\n` +
      `func (b *Builder) With(values ...int) *Builder { return b }\n` +
      `func LongArgs(b *Builder) int {\n return b.\n  With(\n${'   1,\n'.repeat(40)}  ).\n${'  Step().\n'.repeat(45)}  Finish()\n}\n`);
    fs.mkdirSync(path.join(root, 'builders'));
    fs.writeFileSync(path.join(root, 'builders', 'builders.go'),
      'package builders\ntype Item struct{}\nfunc New() *Item { return &Item{} }\nfunc (i *Item) Run() {}\n');
    fs.writeFileSync(path.join(root, 'client.go'),
      'package chain\nimport "example.com/chain/builders"\nfunc Client() { builders.\n New().\n Run() }\n');
    graph = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    graph?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
    if (oldKernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = oldKernel;
  });

  it('preserves each call at the method on its continuation line', () => {
    const from = graph.getNodesByName('Build').find((node) => node.kind === 'function');
    expect(from).toBeDefined();
    const calls = graph.getOutgoingEdges(from!.id)
      .filter((edge) => edge.kind === 'calls')
      .map((edge) => ({ name: graph.getNode(edge.target)?.name, line: edge.line, column: edge.column }))
      .sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
    expect(calls).toEqual([
      { name: 'Step', line: 11, column: 8 },
      { name: 'Step', line: 12, column: 8 },
      { name: 'Finish', line: 13, column: 8 },
    ]);
  });

  it('follows each receiver type even when repeated calls share a continuation line', () => {
    const from = graph.getNodesByName('DifferentTypes').find((node) => node.kind === 'function')!;
    const calls = graph.getOutgoingEdges(from.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => ({ target: graph.getNode(edge.target)?.qualifiedName, line: edge.line, column: edge.column }))
      .sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0));
    expect(calls).toEqual([
      { target: 'First::Next', line: 26, column: 8 },
      { target: 'Second::Next', line: 26, column: 15 },
      { target: 'Third::Finish', line: 27, column: 8 },
    ]);
  });

  it('does not link an external chain to a project method with the same name', () => {
    const from = graph.getNodesByName('External').find((node) => node.kind === 'function')!;
    expect(graph.getOutgoingEdges(from.id).filter((edge) => edge.kind === 'calls')).toEqual([]);
  });

  it('keeps existing single-line call sites', () => {
    const from = graph.getNodesByName('SingleLine').find((node) => node.kind === 'function')!;
    const calls = graph.getOutgoingEdges(from.id).filter((edge) => edge.kind === 'calls');
    expect(calls.map((edge) => graph.getNode(edge.target)?.name).sort()).toEqual(['Finish', 'Step']);
    expect(new Set(calls.map((edge) => edge.line))).toEqual(new Set([36]));
  });

  it('resolves a continued method expression on a type', () => {
    const from = graph.getNodesByName('MethodExpression').find((node) => node.kind === 'function')!;
    const calls = graph.getOutgoingEdges(from.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => ({ target: graph.getNode(edge.target)?.qualifiedName, line: edge.line }));
    expect(calls).toEqual([{ target: 'First::Next', line: 40 }]);
  });

  it('uses a local value when it shadows a type name', () => {
    const from = graph.getNodesByName('ShadowedTypeName').find((node) => node.kind === 'function')!;
    const calls = graph.getOutgoingEdges(from.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => ({ target: graph.getNode(edge.target)?.qualifiedName, line: edge.line }));
    expect(calls).toEqual([{ target: 'Builder::Step', line: 45 }]);
  });

  it('resolves a method expression on a pointer type', () => {
    const from = graph.getNodesByName('PointerExpression').find((node) => node.kind === 'function')!;
    const calls = graph.getOutgoingEdges(from.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => ({ target: graph.getNode(edge.target)?.qualifiedName, line: edge.line }));
    expect(calls).toEqual([{ target: 'Builder::Step', line: 50 }]);
  });

  it('follows the result of a continued method expression', () => {
    const from = graph.getNodesByName('ExpressionChain').find((node) => node.kind === 'function')!;
    const calls = graph.getOutgoingEdges(from.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => ({ target: graph.getNode(edge.target)?.qualifiedName, line: edge.line }))
      .sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
    expect(calls).toEqual([{ target: 'First::Next', line: 55 }, { target: 'Second::Next', line: 56 }]);
  });

  it('retains each site in a chain longer than thirty lines', () => {
    const from = graph.getNodesByName('Long').find((node) => node.kind === 'function')!;
    const calls = graph.getOutgoingEdges(from.id).filter((edge) => edge.kind === 'calls');
    expect(calls.filter((edge) => graph.getNode(edge.target)?.name === 'Step')).toHaveLength(45);
    expect(calls.filter((edge) => graph.getNode(edge.target)?.name === 'Finish')).toHaveLength(1);
  });

  it('finds the receiver through long multiline arguments and a long chain', () => {
    const from = graph.getNodesByName('LongArgs').find((node) => node.kind === 'function')!;
    const calls = graph.getOutgoingEdges(from.id).filter((edge) => edge.kind === 'calls');
    expect(calls.filter((edge) => graph.getNode(edge.target)?.name === 'Step')).toHaveLength(45);
    expect(calls.filter((edge) => graph.getNode(edge.target)?.name === 'With')).toHaveLength(1);
    expect(calls.filter((edge) => graph.getNode(edge.target)?.name === 'Finish')).toHaveLength(1);
  });

  it('resolves a package function and the method on its result', () => {
    const from = graph.getNodesByName('Client').find((node) => node.kind === 'function')!;
    const calls = graph.getOutgoingEdges(from.id).filter((edge) => edge.kind === 'calls')
      .map((edge) => `${graph.getNode(edge.target)?.qualifiedName}:${edge.line}`).sort();
    expect(calls).toEqual(['Item::Run:5', 'New:4']);
  });
});
