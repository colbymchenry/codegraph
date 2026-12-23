/**
 * A read-only open writes nothing into `.codegraph/` (#3287). Both `open` and
 * `openSync` repaired `.gitignore` on the way in, whatever they were asked for.
 * SQLite's own `-wal` and `-shm` files are not the engine's to keep still.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src';

let dir: string | undefined;

afterEach(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  dir = undefined;
});

async function indexed(): Promise<{ root: string; gitignore: string }> {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-3287-'));
  fs.writeFileSync(path.join(dir, 'app.ts'), 'export function hello() { return 1; }\n');
  (await CodeGraph.init(dir, { index: true })).close();
  return { root: dir, gitignore: path.join(dir, '.codegraph', '.gitignore') };
}

/** Every file in `.codegraph/` and its bytes, SQLite's sidecars aside. */
function contents(root: string): Record<string, string> {
  const dataDir = path.join(root, '.codegraph');
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(dataDir).sort()) {
    const file = path.join(dataDir, name);
    if (/-(wal|shm)$/.test(name) || !fs.statSync(file).isFile()) continue;
    out[name] = fs.readFileSync(file).toString('base64');
  }
  return out;
}

const OPENS: Array<[string, (root: string, readOnly: boolean) => Promise<CodeGraph> | CodeGraph]> = [
  ['open', (root, readOnly) => CodeGraph.open(root, { readOnly })],
  ['openSync', (root, readOnly) => CodeGraph.openSync(root, { readOnly })],
];

/** As `.codegraph/.gitignore` can be found, and whether a writer replaces it. */
const STATES: Array<[string, string | null, boolean]> = [
  ['missing', null, true],
  ['the old generated default', '# CodeGraph data files\n*.db\n', true],
  ["the user's own", 'mine\n', false],
];

describe.each(OPENS)('%s and .codegraph/.gitignore (#3287)', (_name, open) => {
  it.each(STATES)('a read-only open leaves it %s; a writer repairs what it did before', async (_state, content, repaired) => {
    const { root, gitignore } = await indexed();
    if (content === null) fs.rmSync(gitignore);
    else fs.writeFileSync(gitignore, content);
    const before = contents(root);

    const reader = await open(root, true);
    try {
      expect(reader.searchNodes('hello').length).toBeGreaterThan(0);
    } finally {
      reader.close();
    }
    expect(contents(root)).toEqual(before);

    (await open(root, false)).close();
    const after = fs.readFileSync(gitignore, 'utf8');
    if (repaired) expect(after.split('\n')).toContain('*');
    else expect(after).toBe(content);
  });
});
