import { expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../../src';
import { createDatabase } from '../../src/db/sqlite-adapter';

function publication(root: string) {
  const { db } = createDatabase(path.join(root, '.codegraph/codegraph.db'), { readOnly: true });
  try {
    return ['mpx_bindings', 'mpx_edges', 'mpx_inputs', 'mpx_profiles'].map(table =>
      db.prepare('SELECT * FROM ' + table).all().map(row => JSON.stringify(row)).sort());
  } finally {
    db.close();
  }
}

// Each generated relation kind must be reachable in either direction,
// including candidate/test evidence excluded from the default traversal.
function checkRelations(cg: CodeGraph) {
  const results = new Map<string, Set<string>>();
  const relations = cg.getMpxRelations();
  for (const { scope, edge } of relations) {
    for (const direction of ['out', 'in'] as const) {
      const symbol = direction === 'out' ? edge.src : edge.dst;
      const query = { scope, direction, symbol, kinds: [edge.kind], depth: 1, limit: relations.length };
      const key = JSON.stringify(query);
      let returned = results.get(key);
      if (!returned) {
        returned = new Set(cg.mpx(query).edges?.map(item => JSON.stringify(item)));
        results.set(key, returned);
      }
      expect(returned.has(JSON.stringify(edge)), key).toBe(true);
    }
  }
}

/** Compare persisted rows independently of random publication IDs. */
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
      checkRelations(rebuilt);
      expect(publication(root)).toEqual(publication(fresh));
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
    checkRelations(cg);
    await check(cg, write, compare);
  } finally {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
