/**
 * `codegraph callers` and `codegraph_callers` note when unresolved references
 * named like the symbol remain in the index (#3867), so a partial caller list
 * does not read as a complete one.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { CodeGraph } from '../src';
import { formatUnresolvedCallersNote } from '../src/graph/call-sites';
import { ToolHandler } from '../src/mcp/tools';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

let root = '';
let cg: CodeGraph;
let handler: ToolHandler;

const longDir = 'src/very_long_segment_for_truncation_coverage/nested_directory_name';
const longNamePrefix = 'caller_with_an_intentionally_long_identifier_name_to_exceed_mcp_output_budget_';

const files: Record<string, string> = {
  'src/planner.ts': [
    'export class Planner {',
    '  plan(steps: number): number {',
    '    return steps + 1;',
    '  }',
    '}',
    '',
    'export function onlyDynamic(x: number): number {',
    '  return x * 2;',
    '}',
    '',
    'export function cleanHelper(x: number): number {',
    '  return x - 1;',
    '}',
    '',
    'export function heavyTarget(): number {',
    '  return 1;',
    '}',
    '',
  ].join('\n'),
  'src/typed-caller.ts': [
    "import { Planner, cleanHelper } from './planner';",
    '',
    'export function runTyped(planner: Planner): number {',
    '  return planner.plan(1) + cleanHelper(2);',
    '}',
    '',
  ].join('\n'),
  'src/untyped-a.js': [
    'export function callDynamicA(agent) {',
    '  agent.plan(1);',
    '  agent.plan(2);',
    '  agent.onlyDynamic(3);',
    '  agent.heavyTarget();',
    '}',
    '',
  ].join('\n'),
  'src/untyped-b.js': [
    'export function callDynamicB(worker) {',
    '  worker.plan(4);',
    '}',
    '',
  ].join('\n'),
  // Module-parked member call: `missingStore` comes from an unresolved module import.
  'src/module-parked.js': [
    "import * as missingStore from './missing-store';",
    'export function callThroughModule() {',
    '  missingStore.plan(9);',
    '}',
    '',
  ].join('\n'),
  // Multiple distinct definitions of `execute` in separate files.
  'src/exec-a.ts': [
    'export class ExecA {',
    '  execute(): void {}',
    '}',
    'export function callExecA(a: ExecA): void {',
    '  a.execute();',
    '}',
    '',
  ].join('\n'),
  'src/exec-b.ts': [
    'export class ExecB {',
    '  execute(): void {}',
    '}',
    '',
  ].join('\n'),
  'src/exec-dynamic.js': [
    'export function runAnyExec(runner) {',
    '  runner.execute();',
    '}',
    '',
  ].join('\n'),
  // Unresolved `imports` and `extends` whose names match real symbols must not
  // be counted as unresolved callers.
  'src/base-only.ts': [
    'export class BaseOnly {}',
    '',
  ].join('\n'),
  'src/non-caller-refs.ts': [
    "import { anything } from './cleanHelper';",
    'export class Derived extends MissingBaseOnly {',
    '  ok(): unknown { return anything; }',
    '}',
    '',
  ].join('\n'),
  // Enough long-named callers of `heavyTarget` to exceed MCP MAX_OUTPUT_LENGTH (15000).
  [`${longDir}/many-callers.ts`]: [
    "import { heavyTarget } from '../../planner';",
    ...Array.from({ length: 90 }, (_, i) => `export function ${longNamePrefix}${String(i).padStart(3, '0')}(): number { return heavyTarget(); }`),
    '',
  ].join('\n'),
};

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-callers-unresolved-'));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
  handler = new ToolHandler(cg);
});

afterAll(() => {
  cg?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function cli(...args: string[]): string {
  const result = spawnSync(process.execPath, [BIN, ...args, '-p', root], {
    encoding: 'utf-8',
    env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', NO_COLOR: '1', DO_NOT_TRACK: '1', CODEGRAPH_TELEMETRY: '0' },
    timeout: 60_000,
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

async function tool(name: string, args: Record<string, unknown>): Promise<string> {
  const res = await handler.execute(name, args);
  return res.content?.[0]?.text ?? '';
}

function dbPath(): string {
  return path.join(root, '.codegraph', 'codegraph.db');
}

describe('formatUnresolvedCallersNote', () => {
  it('formats singular, plural, resolved/zero, narrowed, and missing-file cases', () => {
    expect(formatUnresolvedCallersNote({ name: 'plan', count: 0, files: 0 }, { hasResolvedCallers: true })).toBeUndefined();
    expect(formatUnresolvedCallersNote({ name: 'plan', count: 1, files: 1 }, { hasResolvedCallers: true })).toBe(
      '1 more reference named `plan` in 1 file was not resolved to a definition.'
    );
    expect(formatUnresolvedCallersNote({ name: 'plan', count: 3, files: 2 }, { hasResolvedCallers: true })).toBe(
      '3 more references named `plan` in 2 files were not resolved to a definition.'
    );
    expect(formatUnresolvedCallersNote({ name: 'plan', count: 1, files: 1 }, { hasResolvedCallers: false })).toBe(
      '1 reference named `plan` in 1 file was not resolved to a definition.'
    );
    expect(formatUnresolvedCallersNote({ name: 'plan', count: 4, files: 2 }, { hasResolvedCallers: false })).toBe(
      '4 references named `plan` in 2 files were not resolved to a definition.'
    );
    expect(formatUnresolvedCallersNote({ name: 'plan', count: 2, files: 0 }, { hasResolvedCallers: true })).toBe(
      '2 more references named `plan` were not resolved to a definition.'
    );
    expect(formatUnresolvedCallersNote({ name: 'execute', count: 1, files: 1 }, { hasResolvedCallers: true, narrowed: true })).toBe(
      '1 reference named `execute` in 1 file could not be resolved to any definition.'
    );
  });
});

describe('codegraph callers / codegraph_callers unresolved reference hint (#3867)', () => {
  it('reports unresolved references (including module-parked calls) in CLI text, JSON, and MCP', async () => {
    // 2 calls in untyped-a.js + 1 in untyped-b.js + 1 module-parked in module-parked.js = 4 in 3 files.
    const counts = cg.countUnresolvedCallerRefs(['plan']);
    expect(counts).toEqual({ count: 4, files: 3 });

    const text = cli('callers', 'plan');
    expect(text).toContain('runTyped');
    expect(text).toContain('4 more references named `plan` in 3 files were not resolved to a definition.');

    const qualifiedText = cli('callers', 'Planner.plan');
    expect(qualifiedText).toContain('4 more references named `plan` in 3 files were not resolved to a definition.');

    const json = JSON.parse(cli('callers', 'plan', '--json'));
    expect(json.unresolvedReferences).toEqual({ name: 'plan', count: 4, files: 3 });

    const mcpText = await tool('codegraph_callers', { symbol: 'plan' });
    expect(mcpText).toContain('runTyped');
    expect(mcpText).toContain('> 4 more references named `plan` in 3 files were not resolved to a definition.');

    const mcpQualified = await tool('codegraph_callers', { symbol: 'Planner.plan' });
    expect(mcpQualified).toContain('> 4 more references named `plan` in 3 files were not resolved to a definition.');
  });

  it('reports unresolved references even when zero callers were resolved', async () => {
    const text = cli('callers', 'onlyDynamic');
    expect(text).toContain('No callers found for "onlyDynamic"');
    expect(text).toContain('1 reference named `onlyDynamic` in 1 file was not resolved to a definition.');

    const json = JSON.parse(cli('callers', 'onlyDynamic', '--json'));
    expect(json.total).toBe(0);
    expect(json.unresolvedReferences).toEqual({ name: 'onlyDynamic', count: 1, files: 1 });

    const mcpText = await tool('codegraph_callers', { symbol: 'onlyDynamic' });
    expect(mcpText).toContain('No callers found for "onlyDynamic"');
    expect(mcpText).toContain('> 1 reference named `onlyDynamic` in 1 file was not resolved to a definition.');
  });

  it('excludes unresolved imports and extends rows even when matching rows exist in unresolved_refs', async () => {
    // Verify unresolved `imports` (for `cleanHelper`) and `extends` (for `MissingBaseOnly`)
    // actually exist in `unresolved_refs` before checking that they are excluded.
    const rawDb = new DatabaseSync(dbPath());
    try {
      const importRow = rawDb
        .prepare("SELECT COUNT(*) AS n FROM unresolved_refs WHERE reference_kind = 'imports' AND (reference_name = 'cleanHelper' OR name_tail = 'cleanHelper')")
        .get() as { n: number };
      const extendsRow = rawDb
        .prepare("SELECT COUNT(*) AS n FROM unresolved_refs WHERE reference_kind = 'extends' AND (reference_name = 'MissingBaseOnly' OR name_tail = 'MissingBaseOnly')")
        .get() as { n: number };
      expect(importRow.n).toBeGreaterThan(0);
      expect(extendsRow.n).toBeGreaterThan(0);
    } finally {
      rawDb.close();
    }

    expect(cg.countUnresolvedCallerRefs(['cleanHelper'])).toEqual({ count: 0, files: 0 });
    expect(cg.countUnresolvedCallerRefs(['MissingBaseOnly'])).toEqual({ count: 0, files: 0 });

    const text = cli('callers', 'cleanHelper');
    expect(text).toContain('runTyped');
    expect(text).not.toContain('not resolved to a definition');

    // JSON always emits `unresolvedReferences` for callers so consumers can tell
    // "checked, zero found" apart from `callees` (which omits it).
    const json = JSON.parse(cli('callers', 'cleanHelper', '--json'));
    expect(json.unresolvedReferences).toEqual({ name: 'cleanHelper', count: 0, files: 0 });

    const mcpText = await tool('codegraph_callers', { symbol: 'cleanHelper' });
    expect(mcpText).not.toContain('not resolved to a definition');
  });

  it('prints the unresolved note once for ambiguous callers, adapts wording when narrowed by file, and never prints for callees', async () => {
    const text = cli('callers', 'execute');
    const matches = text.match(/not resolved to a definition\./g) ?? [];
    expect(matches).toHaveLength(1);
    expect(text).toContain('1 more reference named `execute` in 1 file was not resolved to a definition.');

    const narrowedCli = cli('callers', 'execute', '--file', 'src/exec-a.ts');
    expect(narrowedCli).toContain('1 reference named `execute` in 1 file could not be resolved to any definition.');

    const mcpText = await tool('codegraph_callers', { symbol: 'execute' });
    const mcpMatches = mcpText.match(/not resolved to a definition\./g) ?? [];
    expect(mcpMatches).toHaveLength(1);
    expect(mcpText).toContain('> 1 more reference named `execute` in 1 file was not resolved to a definition.');

    const narrowedMcp = await tool('codegraph_callers', { symbol: 'execute', file: 'src/exec-a.ts' });
    expect(narrowedMcp).toContain('> 1 reference named `execute` in 1 file could not be resolved to any definition.');

    const calleesText = cli('callees', 'runTyped');
    expect(calleesText).not.toContain('not resolved to a definition');
    const calleesJson = JSON.parse(cli('callees', 'runTyped', '--json'));
    expect(calleesJson.unresolvedReferences).toBeUndefined();
  });

  it('preserves the unresolved warning after MCP output truncation', async () => {
    const out = await tool('codegraph_callers', { symbol: 'heavyTarget', limit: 100 });
    expect(out).toContain('... (output truncated)');
    expect(out).toContain('> 1 more reference named `heavyTarget` in 1 file was not resolved to a definition.');
  });

  it('does not double-count a failed unresolved_refs row when a synthesized edge already covers that line', () => {
    const planNode = cg.getNodesInFile('src/planner.ts').find((n) => n.name === 'plan')!;
    const dynCaller = cg.getNodesInFile('src/untyped-a.js').find((n) => n.name === 'callDynamicA')!;
    expect(planNode).toBeDefined();
    expect(dynCaller).toBeDefined();

    // Baseline before adding a synthesized edge on line 2 of src/untyped-a.js.
    expect(cg.countUnresolvedCallerRefs(['plan'], [planNode.id])).toEqual({ count: 4, files: 3 });

    // Simulate a post-resolution pass (like C++ templates) that inserts a `calls` edge
    // for line 2 without deleting the failed row from `unresolved_refs`.
    const rawDb = new DatabaseSync(dbPath());
    try {
      rawDb
        .prepare(
          `INSERT INTO edges (source, target, kind, line, col, provenance)
           VALUES (?, ?, 'calls', 2, 2, 'heuristic')`
        )
        .run(dynCaller.id, planNode.id);

      // Line 2 is now backed by an edge to `planNode`, so it is excluded; line 3 in the
      // same file plus the calls in untyped-b.js and module-parked.js remain (3 refs in 3 files).
      expect(cg.countUnresolvedCallerRefs(['plan'], [planNode.id])).toEqual({ count: 3, files: 3 });
    } finally {
      rawDb
        .prepare("DELETE FROM edges WHERE source = ? AND target = ? AND line = 2 AND provenance = 'heuristic'")
        .run(dynCaller.id, planNode.id);
      rawDb.close();
    }
  });
});
