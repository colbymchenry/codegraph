/**
 * A call through an abstract class reaches the method declared there, and runs
 * the one of a class that implements it. So a Dart method without a body links
 * to its implementations, as in Java or TypeScript. One with a body does not:
 * `State.dispose` of a framework would otherwise lead to every class there is.
 */
import { afterEach, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';

let root = '';
afterEach(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); root = ''; });

it('links an abstract Dart method to what implements it', async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-dart-abstract-'));
  fs.mkdirSync(path.join(root, 'lib'));
  fs.writeFileSync(path.join(root, 'lib/store.dart'), `abstract class Store {
  Store.of(int i);
  void save();
  void close() {}
}
mixin Named { String label(); }
`);
  fs.writeFileSync(path.join(root, 'lib/disk.dart'), `import 'store.dart';
class Disk extends Store {
  Disk.of(int i) : super.of(i);
  void save() {}
  void close() {}
  static void label() {}
}
enum Kind implements Store { a; void save() {} void close() {} }
class Tagged with Named { String label() => ''; }
`);
  const graph = await CodeGraph.init(root, { index: true });
  try {
    const links: string[] = [];
    for (const file of ['lib/store.dart', 'lib/disk.dart']) {
      for (const node of graph.getNodesInFile(file)) {
        for (const e of graph.getOutgoingEdges(node.id)) {
          if (e.metadata?.synthesizedBy === 'interface-impl') links.push(`${node.qualifiedName} -> ${graph.getNode(e.target)!.qualifiedName}`);
        }
      }
    }
    expect(links.sort()).toEqual(['Named::label -> Tagged::label', 'Store::save -> Disk::save', 'Store::save -> Kind::save']);
  } finally {
    graph.close();
  }
});
