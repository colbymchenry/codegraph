/**
 * The default parse and query pool sizes take the memory budget as well as the
 * cores (#2527): the core count alone put 8 parse workers, and a query worker
 * per core, on machines and containers that had no room for them.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { CodeGraph } from '../src';
import { resolveParsePoolSize } from '../src/extraction/parse-pool';
import { resolvePoolSize } from '../src/mcp/query-pool';

// The engine as it ships (it loads the rest of the engine with require()), with
// the budget faked and its pool recorded instead of started.
const DIST = path.resolve(__dirname, '../dist');
const { MCPEngine } = require(path.join(DIST, 'mcp', 'engine.js')) as typeof import('../src/mcp/engine');
const builtMemory = require(path.join(DIST, 'resolution', 'memory-budget.js')) as typeof import('../src/resolution/memory-budget');
const builtPool = require(path.join(DIST, 'mcp', 'query-pool.js')) as { QueryPool: unknown };

const MB = 1024 * 1024;
const GB = 1024 * MB;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the default parse pool size', () => {
  it.each([
    // cores, memory budget, workers
    [12, 64 * GB, 8], // ample memory: the core cap, as before
    [12, 3 * GB, 8],
    [12, 2 * GB, 5],
    [12, 1 * GB, 2],
    [12, 512 * MB, 1],
    [12, 0, 1], // never none
    [4, 64 * GB, 3],
    [4, 512 * MB, 1],
    [3, 1 * GB, 2], // the two-worker floor of a 2-core box, while it fits
  ])('%i cores and %i bytes: %i workers', (cores, budget, size) => {
    expect(resolveParsePoolSize(undefined, cores, budget)).toBe(size);
    expect(resolveParsePoolSize('', cores, budget)).toBe(size);
    expect(resolveParsePoolSize('nonsense', cores, budget)).toBe(size);
  });

  it('CODEGRAPH_PARSE_WORKERS wins over the memory', () => {
    expect(resolveParsePoolSize('6', 12, 512 * MB)).toBe(6);
    expect(resolveParsePoolSize('0', 12, 64 * GB)).toBe(1);
    expect(resolveParsePoolSize('999', 2, 0)).toBe(16);
  });
});

describe('the default query pool size', () => {
  it.each([
    // cores, memory budget, database size, workers
    [12, 64 * GB, 0, 11], // ample memory: the core count, as before
    [12, 64 * GB, 2 * GB, 11],
    [12, 4 * GB, 0, 11],
    [12, 2 * GB, 0, 5],
    [12, 4.5 * GB, 1 * GB, 7], // a larger database costs each worker more
    [12, 4 * GB, 10 * GB, 1],
    [12, 512 * MB, 0, 1],
    [12, 0, 0, 1], // never none unless asked for
    [2, 64 * GB, 0, 1],
  ])('%i cores, %i bytes and a %i byte database: %i workers', (cores, budget, dbSizeBytes, size) => {
    expect(resolvePoolSize(undefined, cores, { budget, dbSizeBytes })).toBe(size);
    expect(resolvePoolSize('', cores, { budget, dbSizeBytes })).toBe(size);
    expect(resolvePoolSize('nonsense', cores, { budget, dbSizeBytes })).toBe(size);
  });

  it('CODEGRAPH_QUERY_POOL_SIZE wins over the memory, 0 included', () => {
    expect(resolvePoolSize('6', 12, { budget: 0, dbSizeBytes: 10 * GB })).toBe(6);
    expect(resolvePoolSize('0', 12, { budget: 64 * GB, dbSizeBytes: 0 })).toBe(0);
    expect(resolvePoolSize('999', 2, { budget: 0, dbSizeBytes: 0 })).toBe(16);
  });
});

describe('the MCP engine sizes its query pool by the memory budget', () => {
  const real = { budget: builtMemory.memoryBudgetBytes, pool: builtPool.QueryPool };
  let budget = 0;
  let sizes: number[] = [];
  beforeAll(() => {
    builtMemory.memoryBudgetBytes = () => budget;
    builtPool.QueryPool = class {
      constructor(opts: { size: number }) { sizes.push(opts.size); }
      destroy() { return Promise.resolve(); }
      releaseRoot() { return Promise.resolve(); }
    };
  });
  afterAll(() => {
    builtMemory.memoryBudgetBytes = real.budget;
    builtPool.QueryPool = real.pool;
  });

  async function poolSize(bytes: number, queryPoolDefaultMax?: number): Promise<number[]> {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg2527-')));
    fs.writeFileSync(path.join(root, 'app.ts'), 'export function hello() { return 1; }\n');
    CodeGraph.initSync(root).close();
    budget = bytes;
    sizes = [];
    const engine = new MCPEngine({ queryPool: true, queryPoolDefaultMax, watch: false });
    try {
      await engine.ensureInitialized(root);
      return sizes;
    } finally {
      await engine.stop();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  }

  it('takes one worker when memory is short, and the cores when it is not', async () => {
    vi.stubEnv('CODEGRAPH_QUERY_POOL_SIZE', '');
    expect(await poolSize(300 * MB)).toEqual([1]);
    expect(await poolSize(1024 * GB)).toEqual([Math.max(1, Math.min(os.cpus().length - 1, 16))]);
  });

  it('keeps the direct-mode cap and the explicit size', async () => {
    vi.stubEnv('CODEGRAPH_QUERY_POOL_SIZE', '');
    expect(await poolSize(1024 * GB, 2)).toEqual([Math.max(1, Math.min(os.cpus().length - 1, 2))]);
    vi.stubEnv('CODEGRAPH_QUERY_POOL_SIZE', '3');
    expect(await poolSize(0, 2)).toEqual([3]);
  });
});

// A container's limit reaches the sizes through the budget. Faked here: the
// cgroup files are only there on Linux.
describe('a container memory limit', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('fs');
    vi.resetModules();
  });

  it('bounds the budget, and so both default sizes', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const cgroup: Record<string, string> = {
      '/sys/fs/cgroup/memory.max': String(1 * GB),
      '/sys/fs/cgroup/memory.current': String(512 * MB),
      '/sys/fs/cgroup/memory.stat': 'inactive_file 0\n',
    };
    vi.resetModules();
    vi.doMock('fs', async (original) => {
      const real = await original<typeof import('fs')>();
      const readFileSync = (file: unknown, ...rest: unknown[]) =>
        cgroup[String(file)] ?? (real.readFileSync as (...a: unknown[]) => unknown)(file, ...rest);
      return { ...real, readFileSync };
    });
    const { memoryBudgetBytes } = await vi.importActual<typeof import('../src/resolution/memory-budget')>(
      '../src/resolution/memory-budget');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      const budget = memoryBudgetBytes();
      expect(budget).toBeLessThanOrEqual(512 * MB);
      expect(resolveParsePoolSize(undefined, 12, budget)).toBe(1);
      expect(resolvePoolSize(undefined, 12, { budget, dbSizeBytes: 0 })).toBe(1);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});
