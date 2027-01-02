/**
 * Three places where a Dart call is written and was not read: a cascade
 * (`box..open()..fill(2)`), a constructor's initializer list, and the body of
 * a top-level getter. Both engines read them.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';

const SOURCE = `
int measure(int x) => x;
int zero() => 0;
class Base { Base(int x); }
class Box extends Base {
  Box(int x) : size = measure(x), super(zero()) { done(); }
  Box.small() : this(zero());
  Box.big(int x) : size = measure(x), super(1);
  final int size;
  void done() {}
  void open() {}
  Box fill(int x) => this;
}
int get total => measure(1);
void cascade(Box box) { box..open()..fill(zero()); }
Box made() => Box(1)..open()..fill(measure(2));
`;

let root = '';
afterEach(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); root = ''; });

describe.each(['native', 'wasm'])('Dart calls that are read (%s)', (engine) => {
  it('include those in a cascade, a constructor\'s initializers and a top-level getter', async () => {
    const before = process.env.CODEGRAPH_KERNEL;
    if (engine === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-dart-unread-'));
    fs.mkdirSync(path.join(root, 'lib'));
    fs.writeFileSync(path.join(root, 'pubspec.yaml'), 'name: app\n');
    fs.writeFileSync(path.join(root, 'lib/app.dart'), SOURCE);
    const graph = await CodeGraph.init(root, { index: true });
    try {
      const calls = (from: string): string[] => graph.getNodesByName(from).flatMap((n) => graph.getOutgoingEdges(n.id))
        .filter((e) => e.kind === 'calls').map((e) => graph.getNode(e.target)!.name).sort();
      expect(calls('Box')).toEqual(['done', 'measure', 'zero']);
      expect(calls('small')).toEqual(['zero']);
      expect(calls('big')).toEqual(['measure']);
      expect(calls('app.dart')).toEqual(['measure']);
      expect(calls('cascade')).toEqual(['fill', 'open', 'zero']);
      expect(calls('made')).toEqual(['fill', 'measure', 'open']);
    } finally {
      graph.close();
      if (before === undefined) delete process.env.CODEGRAPH_KERNEL; else process.env.CODEGRAPH_KERNEL = before;
    }
  });
});
