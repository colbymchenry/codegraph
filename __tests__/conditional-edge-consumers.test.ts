import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';
import { buildFile } from '../src/ui-server/api/file';
import { buildFlow } from '../src/ui-server/api/flow';
import { buildNode } from '../src/ui-server/api/node';
import { buildScreens } from '../src/ui-server/api/screens';
import { buildSteps } from '../src/ui-server/api/steps';
import type { Edge, Node } from '../src/types';
import type { WireItem } from '../src/ui-server/api/program';

const CONDITION = 'SERVICE_WATCH_RANK is unset';
const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
let root: string;
let cg: CodeGraph;
let handler: ToolHandler;
let alpha: Node;
let beta: Node;
let gamma: Node;
let mid: Node;
let delta: Node;
let client: Node;
let orphan: Node;
let epsilon: Node;
let home: Node;
let next: Node;
let alternate: Node;

function symbol(file: string, name: string): Node {
  const node = cg.getNodesInFile(file).find((n) => n.name === name);
  expect(node).toBeDefined();
  return node!;
}

function edge(source: Node, target: Node, kind: Edge['kind'], line: number, metadata?: Edge['metadata']): void {
  cg['queries'].insertEdge({ source: source.id, target: target.id, kind, line, metadata });
}

async function tool(name: string, args: Record<string, unknown>): Promise<string> {
  const result = await handler.execute(name, args);
  expect(result.isError).not.toBe(true);
  return result.content?.[0]?.text ?? '';
}

function cli(command: string, symbolName: string, ...args: string[]): string {
  const result = spawnSync(process.execPath, [BIN, command, symbolName, '-p', root, ...args], {
    encoding: 'utf8',
    env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', NO_COLOR: '1' },
    timeout: 30_000,
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-conditional-consumers-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/a.ts'), 'export function alpha() {}\nexport function mid() {}\n');
  fs.writeFileSync(path.join(root, 'src/b.ts'), 'export function beta() {}\n');
  fs.writeFileSync(path.join(root, 'src/c.ts'), 'export function gamma() {}\n');
  fs.writeFileSync(path.join(root, 'src/d.ts'), 'export function delta() {}\nexport function orphan() {}\nexport function lonely() {}\nexport const client = {};\n');
  fs.writeFileSync(path.join(root, 'src/e.ts'), 'export function epsilon() {}\n');
  cg = await CodeGraph.init(root, { index: true });
  handler = new ToolHandler(cg);
  alpha = symbol('src/a.ts', 'alpha');
  mid = symbol('src/a.ts', 'mid');
  beta = symbol('src/b.ts', 'beta');
  gamma = symbol('src/c.ts', 'gamma');
  delta = symbol('src/d.ts', 'delta');
  client = symbol('src/d.ts', 'client');
  orphan = symbol('src/d.ts', 'orphan');
  epsilon = symbol('src/e.ts', 'epsilon');

  edge(alpha, beta, 'calls', 1, { condition: CONDITION, trigger: { kind: 'prop', name: 'onPress' } });
  edge(alpha, beta, 'calls', 2, { trigger: { kind: 'prop', name: 'onPress' } });
  edge(alpha, beta, 'calls', 3, { condition: { unexpected: true } });
  edge(alpha, gamma, 'calls', 4, { condition: 'GAMMA is unset' });
  edge(alpha, gamma, 'contains', 5);
  edge(alpha, gamma, 'calls', 8, { condition: 'GAMMA\nInjected' });
  edge(alpha, mid, 'calls', 6, { condition: 'FIRST is unset' });
  edge(mid, delta, 'calls', 7, { condition: 'SECOND is unset', trigger: { kind: 'prop', name: 'onPress' } });
  edge(mid, client, 'calls', 11, { refName: 'client.post', condition: 'EFFECT is unset' });
  edge(alpha, epsilon, 'calls', 12, { condition: 'MIXED is unset' });
  edge(mid, epsilon, 'calls', 13, { condition: 'MIXED is unset' });
  edge(mid, epsilon, 'references', 14);
  edge(delta, beta, 'calls', 9, { condition: 'CONTINUATION is unset' });
  edge(beta, orphan, 'calls', 10);
  home = { ...alpha, id: 'route:/home', kind: 'route', name: '/home', qualifiedName: '/home' };
  next = { ...delta, id: 'route:/next', kind: 'route', name: '/next', qualifiedName: '/next' };
  alternate = { ...gamma, id: 'route:/alternate', kind: 'route', name: '/alternate', qualifiedName: '/alternate' };
  cg['queries'].insertNode(home);
  cg['queries'].insertNode(next);
  cg['queries'].insertNode(alternate);
  edge(home, alpha, 'references', 1);
  edge(alternate, gamma, 'references', 1);
  edge(gamma, mid, 'calls', 9, { condition: 'ALTERNATE is unset' });
  edge(mid, next, 'navigates', 7, { condition: 'SECOND is unset' });
}, 60_000);

afterAll(() => {
  cg?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

type EdgeView = { kind: string; line?: number; condition?: string };
type NodeView = { outgoing: { items: Array<{ node: { id: string }; edges: EdgeView[] }> } };
type FileView = { conditionalDependencies: Array<{ file: string; conditions: string[]; hasUnconditional: boolean }>; conditionalDependents: Array<{ file: string; conditions: string[]; hasUnconditional: boolean }> };

describe('conditional edge consumers', () => {
  it('MCP reports every conditional site without concealing an unconditional site', async () => {
    for (const [name, args] of [
      ['codegraph_callers', { symbol: 'beta' }],
      ['codegraph_callees', { symbol: 'alpha' }],
      ['codegraph_node', { symbol: 'alpha' }],
      ['codegraph_impact', { symbol: 'beta' }],
    ] as const) {
      const text = await tool(name, args);
      expect(text, name).toContain(CONDITION);
      if (name === 'codegraph_callers' || name === 'codegraph_callees') {
        expect(text, name).toContain('other sites unconditional');
      }
      expect(text, name).not.toContain('[object Object]');
    }
  });

  it('MCP file summary reports conditional dependencies alongside unconditional sites', async () => {
    const text = await tool('codegraph_node', { file: 'src/b.ts', symbolsOnly: true });
    expect(text).toContain('src/a.ts');
    expect(text).toContain(CONDITION);
    expect(text).toContain('other sites unconditional');
  });

  it('MCP escapes newlines in edge conditions', async () => {
    const text = await tool('codegraph_callees', { symbol: 'alpha' });
    expect(text).toContain('GAMMA\\nInjected');
    expect(text).not.toContain('GAMMA\nInjected');
  });

  it('MCP preserves both conditions in a named flow', async () => {
    const text = await tool('codegraph_explore', { query: 'alpha mid delta' });
    expect(text).toContain('FIRST is unset');
    expect(text).toContain('SECOND is unset');
  });

  it('MCP and UI leave unconditional relationships unlabelled', async () => {
    const text = await tool('codegraph_callers', { symbol: 'orphan' });
    expect(text).not.toContain('when ');
    const fileSummary = await tool('codegraph_node', { file: 'src/d.ts', symbolsOnly: true });
    expect(fileSummary).toContain('src/b.ts');
    const node = await buildNode(cg, root, beta.id) as NodeView;
    const relation = node.outgoing.items.find((r) => r.node.id === orphan.id)!;
    expect(relation.edges[0]).not.toHaveProperty('condition');
  });

  it('UI exposes raw edge conditions and correctly distinguishes mixed file relationships', async () => {
    const node = await buildNode(cg, root, alpha.id) as NodeView;
    const gammaRelation = node.outgoing.items.find((r) => r.node.id === gamma.id)!;
    expect(gammaRelation.edges.find((e) => e.kind === 'calls')?.condition).toBe('GAMMA is unset');
    const betaRelation = node.outgoing.items.find((r) => r.node.id === beta.id)!;
    expect(betaRelation.edges.find((e) => e.line === 1)?.condition).toBe(CONDITION);
    expect(betaRelation.edges.find((e) => e.line === 2)).not.toHaveProperty('condition');
    expect(betaRelation.edges.find((e) => e.line === 3)).not.toHaveProperty('condition');

    const file = buildFile(cg, root, 'src/a.ts') as FileView;
    expect(file.conditionalDependencies).toContainEqual({ file: 'src/b.ts', conditions: [CONDITION], hasUnconditional: true });
    const gammaDependency = file.conditionalDependencies.find((dependency) => dependency.file === 'src/c.ts')!;
    expect(gammaDependency.conditions).toEqual(expect.arrayContaining(['GAMMA is unset', 'GAMMA\nInjected']));
    expect(gammaDependency.conditions).toHaveLength(2);
    expect(gammaDependency.hasUnconditional).toBe(false);
    expect(file.conditionalDependencies).toContainEqual({ file: 'src/e.ts', conditions: ['MIXED is unset'], hasUnconditional: true });
    const mixedReverse = buildFile(cg, root, 'src/e.ts') as FileView;
    expect(mixedReverse.conditionalDependents).toContainEqual({ file: 'src/a.ts', conditions: ['MIXED is unset'], hasUnconditional: true });
    const reverse = buildFile(cg, root, 'src/c.ts') as FileView;
    const gammaDependent = reverse.conditionalDependents.find((dependent) => dependent.file === 'src/a.ts')!;
    expect(gammaDependent.conditions).toEqual(expect.arrayContaining(['GAMMA is unset', 'GAMMA\nInjected']));
    expect(gammaDependent.conditions).toHaveLength(2);
    expect(gammaDependent.hasUnconditional).toBe(false);
  });

  it('UI Flow and folded Steps and Screens retain conditions along the path', async () => {
    const flow = await buildFlow(cg, root, new URLSearchParams({ from: 'alpha', to: 'delta' }));
    expect(flow.flows[0]?.hops.map((hop) => hop.edge?.condition).filter(Boolean)).toEqual(['FIRST is unset', 'SECOND is unset']);
    const steps = await buildSteps(cg, root, new URLSearchParams({ anchor: alpha.id }));
    expect(steps.links.some((link) => link.when.includes('FIRST is unset') && link.when.includes('SECOND is unset'))).toBe(true);
    expect(steps.links.some((link) => link.when.includes('FIRST is unset') && link.when.includes('EFFECT is unset'))).toBe(true);
    const screens = await buildScreens(cg, root);
    const screenLink = screens.links.find((link) => link.from === home.id && link.to === next.id);
    expect(screenLink?.when).toContain('FIRST is unset');
    expect(screenLink?.when).toContain('SECOND is unset');
  });

  it('Screens keep conditions scoped to each route path', async () => {
    const screens = await buildScreens(cg, root);
    const homeLink = screens.links.find((link) => link.from === home.id && link.to === next.id)!;
    const alternateLink = screens.links.find((link) => link.from === alternate.id && link.to === next.id)!;
    expect(homeLink.when).toContain('FIRST is unset');
    expect(homeLink.when).not.toContain('ALTERNATE is unset');
    expect(homeLink.sites[0]?.when).toContain('FIRST is unset');
    expect(homeLink.sites[0]?.when).not.toContain('ALTERNATE is unset');
    expect(alternateLink.when).toContain('ALTERNATE is unset');
    expect(alternateLink.when).not.toContain('FIRST is unset');
    expect(alternateLink.sites[0]?.when).toContain('ALTERNATE is unset');
    expect(alternateLink.sites[0]?.when).not.toContain('FIRST is unset');
  });

  it('Steps retain conditions on individual trigger items and aggregate mixed links as unconditional', async () => {
    const steps = await buildSteps(cg, root, new URLSearchParams({ anchor: alpha.id }));
    const collect = (items: readonly WireItem[], id: string): Array<Extract<WireItem, { kind: 'step' }>> => {
      const found: Array<Extract<WireItem, { kind: 'step' }>> = [];
      for (const item of items) {
        if (item.kind === 'step') {
          if (item.step === id) found.push(item);
          if (item.body) found.push(...collect(item.body, id));
        } else if (item.kind === 'block') {
          found.push(...collect(item.body, id));
        } else if (item.kind === 'fork') {
          for (const arm of item.arms) found.push(...collect(arm.body, id));
        }
      }
      return found;
    };
    expect(steps.program).not.toBeNull();
    const betaItems = collect(steps.program!.root, beta.id);
    expect(betaItems.some((item) => item.condition === CONDITION)).toBe(true);
    expect(betaItems.some((item) => !('condition' in item))).toBe(true);
    const betaLink = steps.links.find((link) => link.from === alpha.id && link.to === beta.id);
    expect(betaLink?.when).toBe('');
    const deltaItems = collect(steps.program!.root, delta.id);
    expect(deltaItems.some((item) => item.condition === 'FIRST is unset && SECOND is unset')).toBe(true);
  });

  it('Flow includes conditions on continuation edges beyond the boundary', async () => {
    const flow = await buildFlow(cg, root, new URLSearchParams({ symbols: 'alpha mid delta lonely' }));
    const boundaryFlow = flow.flows.find((item) => item.boundary?.further.items.some((item) => item.node.id === beta.id));
    expect(boundaryFlow?.boundary?.further.items.find((item) => item.node.id === beta.id)?.condition).toBe('CONTINUATION is unset');
  });

  it('CLI displays conditions in callers, callees, and impact text and JSON', () => {
    for (const [command, name] of [['callers', 'beta'], ['callees', 'alpha'], ['impact', 'beta']]) {
      expect(cli(command!, name!)).toContain(CONDITION);
      const parsed: unknown = JSON.parse(cli(command!, name!, '--json'));
      expect(JSON.stringify(parsed)).toContain(CONDITION);
    }
    expect(cli('callers', 'beta')).toContain('other sites unconditional');
    const callers = cli('callers', 'orphan');
    expect(callers).not.toContain('when ');
    const parsedCallers: { items?: Array<{ name?: string; conditions?: unknown }>; callers?: Array<{ name?: string; conditions?: unknown }> } = JSON.parse(cli('callers', 'orphan', '--json'));
    const betaCaller = [...(parsedCallers.callers ?? []), ...(parsedCallers.items ?? [])].find((caller) => caller.name === 'beta');
    expect(betaCaller).toBeDefined();
    expect(betaCaller).not.toHaveProperty('conditions');
  });
});
