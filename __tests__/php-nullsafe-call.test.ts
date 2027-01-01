/**
 * A PHP call through the nullsafe operator, `$n?->run()`, is a call like
 * `$n->run()` and should link to the method it names (#4090).
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph;

const FILES: Record<string, string> = {
  'main.php': `<?php
class Node
{
    public ?Node $next = null;

    public function run(): int { return 1; }

    public function viaField(): int { return $this->next?->run() ?? 0; }
}

function safe(?Node $n): int { return $n?->run() ?? 0; }

function plain(?Node $n): int { return $n->run(); }
`,
};

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-php-nullsafe-'));
  for (const [rel, content] of Object.entries(FILES)) {
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function callees(caller: string): string[] {
  const db = (cg as unknown as { db: { getDb(): { prepare(sql: string): { all(...a: unknown[]): Array<{ q: string }> } } } }).db;
  return db.getDb().prepare(`
    SELECT t.qualified_name q FROM edges e
    JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE e.kind = 'calls' AND s.qualified_name = ?`).all(caller).map((r) => r.q).sort();
}

describe('PHP nullsafe calls (#4090)', () => {
  it('links a plain -> call to the method', () => {
    expect(callees('plain')).toEqual(['Node::run']);
  });

  it('links a ?-> call on a parameter to the method', () => {
    expect(callees('safe')).toEqual(['Node::run']);
  });

  it('links a ?-> call on a field to the method', () => {
    expect(callees('Node::viaField')).toEqual(['Node::run']);
  });
});
