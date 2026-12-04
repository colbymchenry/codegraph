import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const roots: string[] = [];
const graphs: CodeGraph[] = [];
afterEach(() => {
  for (const graph of graphs) graph.close();
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots.length = graphs.length = 0;
});

describe('private method calls through another instance (#3615)', () => {
  for (const ext of ['ts', 'tsx', 'js', 'jsx']) {
    it(`resolves the lexically owned private method in ${ext}`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-private-'));
      roots.push(root);
      const annotation = ext === 'ts' || ext === 'tsx' ? ': Box' : '';
      fs.writeFileSync(path.join(root, `box.${ext}`), `
        export class Box {
          #secret() { return 1; }
          static open(box${annotation}) { return box.#secret(); }
          own() { return this.#secret(); }
        }
        export class Decoy {
          #secret() { return 2; }
          static open(box) { return box.#secret(); }
        }
        export class Stranger {
          static open(box) { return box.#secret(); }
        }
      `);
      const graph = await CodeGraph.init(root, { index: true });
      graphs.push(graph);
      const methods = graph.getNodesByKind('method');
      const caller = methods.find((n) => n.qualifiedName === 'Box::open');
      expect(caller).toBeDefined();
      const called = graph.getOutgoingEdges(caller!.id)
        .filter((edge) => edge.kind === 'calls')
        .map((edge) => graph.getNode(edge.target)?.qualifiedName);
      expect(called).toContain('Box::#secret');
      expect(called).not.toContain('Decoy::#secret');
      const callsOf = (name: string) => {
        const from = methods.find((n) => n.qualifiedName === name)!;
        return graph.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls')
          .map((e) => graph.getNode(e.target)?.qualifiedName);
      };
      expect(callsOf('Decoy::open')).toContain('Decoy::#secret');
      expect(callsOf('Decoy::open')).not.toContain('Box::#secret');
      expect(callsOf('Stranger::open')).not.toContain('Box::#secret');
      expect(callsOf('Stranger::open')).not.toContain('Decoy::#secret');

      // Removing and restoring a private method must update the call edge.
      const file = path.join(root, `box.${ext}`);
      const original = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, original.replace('#secret() { return 1; }', '#renamed() { return 1; }'));
      await graph.sync();
      const updatedCaller = graph.getNodesByKind('method').find((n) => n.qualifiedName === 'Box::open')!;
      const updated = graph.getOutgoingEdges(updatedCaller.id).filter((e) => e.kind === 'calls')
        .map((e) => graph.getNode(e.target)?.qualifiedName);
      expect(updated).not.toContain('Box::#secret');
      expect(updated).not.toContain('Decoy::#secret');
      fs.writeFileSync(file, original);
      await graph.sync();
      const restoredCaller = graph.getNodesByKind('method').find((n) => n.qualifiedName === 'Box::open')!;
      const restored = graph.getOutgoingEdges(restoredCaller.id).filter((e) => e.kind === 'calls')
        .map((e) => graph.getNode(e.target)?.qualifiedName);
      expect(restored).toContain('Box::#secret');
    });
  }
});
