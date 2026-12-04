import { it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

it('does not jump past a nested private field to an outer private method', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-private-shadow-'));
  fs.writeFileSync(path.join(root, 'shadow.js'), `
    class Outer {
      #secret() { return 1; }
      make() {
        return class Inner {
          #secret = 2;
          run(inner) { return inner.#secret(); }
        };
      }
    }
  `);
  const graph = await CodeGraph.init(root, { index: true });
  try {
    const methods = graph.getNodesByKind('method');
    const caller = methods.find((n) => n.name === 'run')!;
    const targets = graph.getOutgoingEdges(caller.id).filter((e) => e.kind === 'calls')
      .map((e) => graph.getNode(e.target)?.qualifiedName);
    expect(targets).not.toContain('Outer::#secret');
  } finally {
    graph.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
