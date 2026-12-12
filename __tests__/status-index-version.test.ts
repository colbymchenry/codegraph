/** The human-readable status identifies the engine that built the index (#3698). */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { CodeGraph } from '../src';
import { EXTRACTION_VERSION } from '../src/extraction/extraction-version';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const VERSION = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')).version as string;

describe('status index build version', () => {
  let dir: string;

  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-index-version-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

  function status(): string {
    return execFileSync(process.execPath, [BIN, 'status'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  it('distinguishes an initialized project that has not been indexed', () => {
    const cg = CodeGraph.initSync(dir);
    cg.close();
    expect(status()).toContain('Last full index: not indexed yet');
  });

  it('reports the engine and extraction versions of a current full index', async () => {
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export const answer = 42;\n');
    const cg = CodeGraph.initSync(dir);
    await cg.indexAll();
    cg.close();

    expect(status()).toContain(`Last full index: CodeGraph v${VERSION} (extraction ${EXTRACTION_VERSION})`);
  });

  it('shows the recorded builder when it differs from the running version', async () => {
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export const answer = 42;\n');
    const cg = CodeGraph.initSync(dir);
    await cg.indexAll();
    cg.close();
    const db = new DatabaseSync(path.join(dir, '.codegraph', 'codegraph.db'));
    try {
      db.prepare('UPDATE project_metadata SET value = ? WHERE key = ?')
        .run('0.9.0', 'indexed_with_version');
    } finally {
      db.close();
    }

    expect(status()).toContain(`Last full index: CodeGraph v0.9.0 (extraction ${EXTRACTION_VERSION})`);
  });

  it('reports an unknown version rather than the running version when metadata is absent', async () => {
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export const answer = 42;\n');
    const cg = CodeGraph.initSync(dir);
    await cg.indexAll();
    cg.close();
    const db = new DatabaseSync(path.join(dir, '.codegraph', 'codegraph.db'));
    try {
      db.prepare('DELETE FROM project_metadata WHERE key IN (?, ?)')
        .run('indexed_with_version', 'indexed_with_extraction_version');
    } finally {
      db.close();
    }

    expect(status()).toContain('Last full index: unknown (version not recorded)');
  });
});
