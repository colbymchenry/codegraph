import { expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../../src';

function snapshot(cg: CodeGraph) {
  const files = cg.getFiles().map(f => f.path).sort();
  const nodes = cg.getNodesInFiles(files).map(({ updatedAt, ...node }) => node)
    .sort((a, b) => a.id.localeCompare(b.id));
  const ids = nodes.map(node => node.id);
  const edges = cg.getOutgoingEdgesFrom(ids).map(edge => JSON.stringify(edge)).sort();
  expect(cg.getIncomingEdgesTo(ids).map(edge => JSON.stringify(edge)).sort()).toEqual(edges);
  return { files, nodes, edges };
}

/** Compare a synchronized graph to a clean index of the same sources. */
export async function indexed(
  files: Record<string, string>,
  check: (cg: CodeGraph, write: (name: string, text?: string) => void, compare: () => Promise<void>) => Promise<void>,
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-mpx-'));
  const write = (name: string, text?: string) => {
    const target = path.join(root, name);
    if (text === undefined) return fs.unlinkSync(target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  async function compare() {
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-mpx-fresh-'));
    let rebuilt: CodeGraph | undefined;
    try {
      fs.cpSync(root, fresh, { recursive: true, filter: file => path.basename(file) !== '.codegraph' });
      rebuilt = await CodeGraph.init(fresh);
      expect((await rebuilt.indexAll()).success).toBe(true);
      expect(snapshot(cg!)).toEqual(snapshot(rebuilt));
    } finally {
      rebuilt?.close();
      fs.rmSync(fresh, { recursive: true, force: true });
    }
  }
  let cg: CodeGraph | undefined;
  try {
    for (const [name, text] of Object.entries(files)) write(name, text);
    cg = await CodeGraph.init(root);
    expect((await cg.indexAll()).success).toBe(true);
    await check(cg, write, compare);
  } finally {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
