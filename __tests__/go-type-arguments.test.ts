/**
 * `Map[int, string](xs)` is parsed as a conversion to a generic type, which is
 * written the same way. It is a call where the name is a function's.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph | undefined;
const kernel = process.env.CODEGRAPH_KERNEL;

afterEach(() => {
  cg?.close();
  cg = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = '';
  if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
  else process.env.CODEGRAPH_KERNEL = kernel;
});

describe('a Go call with its type arguments written', () => {
  it.each(['default', 'wasm'])('is linked, and a conversion is none (%s)', async (backend) => {
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-go-type-arguments-'));
    const files: Record<string, string> = {
      'go.mod': 'module example.com/app\n\ngo 1.24\n',
      'box/box.go': `package box
type Item struct{}
type List[T any] []T
func Wrap[T any](v T) T { return v }
func Pair[K comparable, V any](k K, v V) V { return v }
func plain() { Wrap(1) }
func typed() { Wrap[int](1); Wrap[*Item](nil); Pair[string, int]("a", 1) }
func converted(xs []int) { _ = List[int](xs) }
`,
      'use/use.go': `package use
import "example.com/app/box"
func outer() { box.Wrap[*box.Item](nil); box.Pair[string, *box.Item]("a", nil) }
`,
    };
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    const graph = (cg = await CodeGraph.init(root, { index: true }));
    const calls = (from: string) => [...new Set(graph.getNodesByName(from).flatMap((n) => graph.getOutgoingEdges(n.id))
      .filter((e) => e.kind === 'calls').map((e) => graph.getNode(e.target)!.name))].sort();
    expect(calls('plain')).toEqual(['Wrap']);
    expect(calls('typed')).toEqual(['Pair', 'Wrap']);
    expect(calls('outer')).toEqual(['Pair', 'Wrap']);
    expect(calls('converted')).toEqual([]);
  });
});
