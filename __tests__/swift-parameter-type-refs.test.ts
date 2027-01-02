import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

describe('Swift parameter and enum payload type references (#4099)', () => {
  let root = '';
  let cg: CodeGraph;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-swift-param-refs-'));
    const files: Record<string, string> = {
      'src/Crate.swift': `struct Crate {
    var weight = 1
}
`,
      'src/Dock.swift': `struct Dock {
    init(first: Crate) {}
    func load(crate: Crate) {}
    func loadAll(_ crates: [Crate], count: Int) {}
    func next() -> Crate? { nil }
}

enum Delivery {
    case single(Crate)
}
`,
    };
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    cg = await CodeGraph.init(root);
    await cg.indexAll();
  });

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('records references edges from function parameters, init parameters, and enum case payloads', () => {
    const crateNodes = cg.searchNodes('Crate').filter((r) => r.node.kind === 'struct');
    expect(crateNodes.length).toBe(1);
    const callers = cg.getCallers(crateNodes[0]!.node.id);
    const names = new Set(callers.map((c) => c.node.name));
    expect(names.has('next')).toBe(true);
    expect(names.has('load')).toBe(true);
    expect(names.has('loadAll')).toBe(true);
    expect(names.has('Dock')).toBe(true);
    expect(names.has('single')).toBe(true);
  });
});
