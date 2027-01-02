/**
 * A project may have a hook named like one of React's: a library that stands
 * in for React, a wrapper of one. A file that imports it from the project
 * calls that one, and a file that imports React's calls none of the project's.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let graph: CodeGraph | null = null;

afterEach(() => {
  graph?.close();
  graph = null;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a hook named like one of React's", () => {
  it("is the project's where it is imported from the project", async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-own-hooks-'));
    const files = {
      'hooks.ts': 'export function useState<T>(initial: T): [T] {\n  return [initial];\n}\n',
      'own.ts': "import { useState } from './hooks';\nexport function Counter() {\n  return useState(0);\n}\n",
      'reacts.ts': "import { useState } from 'react';\nexport function Counter() {\n  return useState(0);\n}\n",
    };
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);
    graph = await CodeGraph.init(root, { index: true });
    const called = (file: string): string[] => graph!.getNodesInFile(file).flatMap((n) => graph!.getOutgoingEdges(n.id))
      .filter((e) => e.kind === 'calls').map((e) => graph!.getNode(e.target)!.filePath);
    expect(called('own.ts')).toEqual(['hooks.ts']);
    expect(called('reacts.ts')).toEqual([]);
  });
});
