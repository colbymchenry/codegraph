import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { ToolHandler } from '../src/mcp/tools';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
let dir: string;
let cg: CodeGraph;
let handler: ToolHandler;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-files-pattern-'));
  for (const file of [
    'root.test.ts', 'src/app.test.ts', 'src/view.tsx', 'src/.hidden.ts',
    'tests/direct.py', 'tests/unit/deep.py', 'pkg/tests/other.py', 'mytests/unrelated.py',
  ]) {
    const full = path.join(dir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, file.endsWith('.py') ? 'x = 1\n' : 'export const x = 1;\n');
  }
  cg = CodeGraph.initSync(dir);
  await cg.indexAll();
  handler = new ToolHandler(cg);
});

afterAll(() => {
  handler?.closeAll();
  cg?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

function cliFiles(pattern: string): string[] {
  const out = execFileSync(process.execPath, [BIN, 'files', '-p', dir, '--pattern', pattern, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_WASM_RELAUNCHED: '1' },
  });
  return JSON.parse(out).map((file: { path: string }) => file.path).sort();
}

async function mcpFiles(pattern: string): Promise<string[]> {
  const result = await handler.execute('codegraph_files', { pattern, format: 'flat', includeMetadata: false });
  expect(result.isError).toBeFalsy();
  return result.content[0]!.text.split('\n').filter(line => line.startsWith('- ')).map(line => line.slice(2)).sort();
}

describe.each([
  ['codegraph files --pattern', cliFiles],
  ['codegraph_files', mcpFiles],
] as const)('%s', (_, list) => {
  it('matches the whole file name at any depth, including dotfiles', async () => {
    expect(await list('*.ts')).toEqual(['root.test.ts', 'src/.hidden.ts', 'src/app.test.ts']);
  });

  it('includes root files when ** matches zero folders', async () => {
    expect(await list('**/*.test.ts')).toEqual(['root.test.ts', 'src/app.test.ts']);
  });

  it('matches a folder at any depth but never inside another folder name', async () => {
    expect(await list('tests/**/*.py')).toEqual(['pkg/tests/other.py', 'tests/direct.py', 'tests/unit/deep.py']);
  });

  it('anchors a leading ./ at the project root', async () => {
    expect(await list('./tests/**/*.py')).toEqual(['tests/direct.py', 'tests/unit/deep.py']);
  });
});
