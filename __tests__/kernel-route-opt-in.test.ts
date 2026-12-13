/**
 * The resolution route is opt-in (docs/design/kernel-resolution.md, "The route").
 *
 * CODEGRAPH_KERNEL_RESOLVE unset, empty or `0` (or CODEGRAPH_KERNEL=0) is the
 * TypeScript reference, always. `1` or `on` is the kernel, `check` compares both,
 * and any other value is the reference with one warning per process.
 *
 * The graph does not depend on the switch: an index with the variable unset is the
 * index with `0`, and with `1` it is the same graph, answered in part by the kernel.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { kernelRouteCounts, resetKernelRouteCounts, resolveRouteMode } from '../src/resolution/kernel-route';
import { getLogger, setLogger, type Logger } from '../src/errors';

const REPO = path.resolve(__dirname, '..');
const KERNEL_PATH = path.join(REPO, 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
const kernelBuilt = fs.existsSync(KERNEL_PATH);

const SWITCHES = ['CODEGRAPH_KERNEL_RESOLVE', 'CODEGRAPH_KERNEL', 'CODEGRAPH_NO_PARALLEL_RESOLVE'] as const;
const savedEnv = Object.fromEntries(SWITCHES.map((k) => [k, process.env[k]])) as Record<(typeof SWITCHES)[number], string | undefined>;

function restoreEnv(): void {
  for (const k of SWITCHES) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
}

/** A small TypeScript project whose imports and calls go through the route. */
function writeProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-route-opt-in-'));
  fs.writeFileSync(path.join(dir, 'a.ts'), 'export function helper(x: number): number {\n  return x + 1;\n}\n\nexport class Box {\n  get(): number {\n    return 1;\n  }\n}\n');
  fs.writeFileSync(path.join(dir, 'b.ts'), "import { helper, Box } from './a';\n\nexport function run(): number {\n  const b = new Box();\n  return helper(b.get());\n}\n");
  fs.writeFileSync(path.join(dir, 'index.ts'), "import { run } from './b';\n\nexport const result = run();\n");
  return dir;
}

/** Indexes a fresh copy of the project with the switch set to `value` (undefined: unset); the counts and the graph. */
async function indexWith(value: string | undefined): Promise<{ nodes: number; edges: number; pending: number; answered: number; differences: number }> {
  if (value === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
  else process.env.CODEGRAPH_KERNEL_RESOLVE = value;
  process.env.CODEGRAPH_NO_PARALLEL_RESOLVE = '1';
  resetKernelRouteCounts();
  const dir = writeProject();
  try {
    const graph = await CodeGraph.init(dir, { index: true });
    try {
      const stats = graph.getStats();
      const counts = Object.values(kernelRouteCounts());
      return {
        nodes: stats.nodeCount,
        edges: stats.edgeCount,
        pending: graph.getPendingReferenceCount(),
        answered: counts.reduce((sum, c) => sum + c.answered, 0),
        differences: counts.reduce((sum, c) => sum + c.differences, 0),
      };
    } finally {
      graph.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('resolveRouteMode: the route is opt-in', () => {
  beforeEach(() => {
    delete process.env.CODEGRAPH_KERNEL;
  });
  afterEach(() => {
    restoreEnv();
  });

  it.each([
    [undefined, 'off'],
    ['', 'off'],
    ['0', 'off'],
    ['1', 'on'],
    ['on', 'on'],
    ['check', 'check'],
  ] as const)('CODEGRAPH_KERNEL_RESOLVE=%s is %s', (value, mode) => {
    if (value === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
    else process.env.CODEGRAPH_KERNEL_RESOLVE = value;
    expect(resolveRouteMode()).toBe(mode);
  });

  it('CODEGRAPH_KERNEL=0 turns the route off whatever the route switch says', () => {
    process.env.CODEGRAPH_KERNEL = '0';
    for (const value of ['1', 'on', 'check']) {
      process.env.CODEGRAPH_KERNEL_RESOLVE = value;
      expect(resolveRouteMode(), value).toBe('off');
    }
  });

  it('an unknown value is off, and warns once per process', () => {
    const warnings: string[] = [];
    const before: Logger = getLogger();
    setLogger({
      debug: () => {},
      error: () => {},
      warn: (message) => {
        warnings.push(message);
      },
    });
    try {
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'yes';
      expect(resolveRouteMode()).toBe('off');
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'maybe';
      expect(resolveRouteMode()).toBe('off');
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'yes';
      expect(resolveRouteMode()).toBe('off');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('CODEGRAPH_KERNEL_RESOLVE=yes');
    } finally {
      setLogger(before);
    }
  });
});

describe.skipIf(!kernelBuilt)('the route switch on an index: unset is the reference, 1 is the kernel, check compares', () => {
  beforeEach(() => {
    delete process.env.CODEGRAPH_KERNEL;
  });
  afterEach(() => {
    restoreEnv();
    resetKernelRouteCounts();
  });

  it('unset gives no kernel answers, and the same graph as 0', async () => {
    const unset = await indexWith(undefined);
    expect(unset.answered).toBe(0);
    const off = await indexWith('0');
    expect(off.answered).toBe(0);
    expect({ nodes: unset.nodes, edges: unset.edges, pending: unset.pending }).toEqual({ nodes: off.nodes, edges: off.edges, pending: off.pending });
  });

  it('1 gives kernel answers, and the same graph as unset', async () => {
    const unset = await indexWith(undefined);
    const on = await indexWith('1');
    expect(on.answered).toBeGreaterThan(0);
    expect(on.differences).toBe(0);
    expect({ nodes: on.nodes, edges: on.edges, pending: on.pending }).toEqual({ nodes: unset.nodes, edges: unset.edges, pending: unset.pending });
  });

  it('check compares every answer with the reference and finds no difference', async () => {
    const checked = await indexWith('check');
    expect(checked.answered).toBeGreaterThan(0);
    expect(checked.differences).toBe(0);
  });
});
