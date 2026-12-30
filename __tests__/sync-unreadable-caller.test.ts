import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeGraph, type IndexOptions } from '../src';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const canDenyAccess = process.platform !== 'win32' && process.getuid?.() !== 0;
const caller = 'hidden/probe.ts';
const callerSource = "import { createOrder } from '../zz';\nexport function invoke() { return createOrder(); }";

describe('sync across an unreadable caller', () => {
  let root: string;
  let graph: CodeGraph;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-unreadable-caller-')));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    graph?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(file: string, source: string): void {
    const fullPath = path.join(root, file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, source);
  }

  async function index(): Promise<void> {
    graph = CodeGraph.initSync(root);
    expect((await graph.indexAll()).success).toBe(true);
  }

  function reopen(): void {
    graph.close();
    graph = CodeGraph.openSync(root);
  }

  function callTargets(): Array<string | undefined> {
    return graph.getNodesInFile(caller)
      .filter((node) => node.name === 'invoke')
      .flatMap((node) => graph.getOutgoingEdges(node.id))
      .filter((edge) => edge.kind === 'calls')
      .map((edge) => graph.getNode(edge.target)?.filePath)
      .sort();
  }

  function denyCallerOpen(): () => void {
    const original = fs.openSync;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (file === path.join(root, caller)) {
        throw Object.assign(new Error('Caller open denied'), { code: 'EPERM' });
      }
      return original(file, flags, mode);
    });
    return () => spy.mockRestore();
  }

  async function expectRecovery(paths: string[] | undefined, target: string): Promise<void> {
    const parsed: string[] = [];
    const onProgress: NonNullable<IndexOptions['onProgress']> = (event) => {
      if (event.phase === 'parsing' && event.currentFile) parsed.push(event.currentFile);
    };
    await graph.sync({ paths, onProgress });
    expect.soft(parsed).toEqual([caller]);
    expect.soft(callTargets()).toEqual([target]);

    for (const paths of [[caller], undefined]) {
      parsed.length = 0;
      const stable = await graph.sync({ paths, onProgress });
      expect.soft(parsed).toEqual([]);
      expect.soft(stable).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
      expect.soft(callTargets()).toEqual([target]);
    }
  }

  const denialCases = [
    { name: 'directory 0444, competitor only', mode: 0o444, entry: 'hidden', paths: ['aa.ts'], real: true },
    { name: 'file 000, full', mode: 0o000, entry: caller, paths: undefined, real: true },
    { name: 'file 000, competitor only', mode: 0o000, entry: caller, paths: ['aa.ts'], real: true },
    { name: 'EPERM from open, full', paths: undefined, real: false },
    { name: 'EPERM from open, competitor only', paths: ['aa.ts'], real: false },
  ];
  for (const { name, mode, entry, paths, real } of denialCases) {
    it.runIf(!real || canDenyAccess)(`preserves a stamped import binding with ${name}`, async () => {
      write(caller, callerSource);
      write('zz.ts', 'export function createOrder() { return 2; }');
      write('deleted.ts', 'export const deleted = 3;');
      write('control.ts', 'export const control = 4;');
      await index();
      expect(callTargets()).toEqual(['zz.ts']);
      const previousCaller = graph.getFile(caller);
      const control = graph.getFile('control.ts');

      const denied = entry ? path.join(root, entry) : undefined;
      const previousMode = denied ? fs.statSync(denied).mode & 0o777 : undefined;
      if (denied && mode !== undefined) fs.chmodSync(denied, mode);
      const restoreOpen = real ? undefined : denyCallerOpen();
      try {
        if (entry === caller || !real) expect(fs.statSync(path.join(root, caller)).isFile()).toBe(true);
        expect(() => fs.openSync(path.join(root, caller), 'r')).toThrow(
          expect.objectContaining({ code: real ? 'EACCES' : 'EPERM' })
        );
        write('aa.ts', 'export function createOrder() { return 1; }');
        // In the first pass the only supplied scoped path is the new competitor.
        await graph.sync({ paths });
        expect.soft(callTargets()).toEqual(['zz.ts']);
        expect.soft(graph.getFile('aa.ts')?.path).toBe('aa.ts');

        reopen();
        fs.unlinkSync(path.join(root, 'deleted.ts'));
        const second = await graph.sync({ paths: paths ? ['deleted.ts'] : undefined });
        expect.soft(second.removedFilePaths).toEqual(['deleted.ts']);
        expect.soft(graph.getFile('control.ts')).toEqual(control);
        expect.soft(graph.getFile(caller)).toEqual(previousCaller);
        expect.soft(callTargets()).toEqual(['zz.ts']);
        reopen();
      } finally {
        restoreOpen?.();
        if (denied && previousMode !== undefined) fs.chmodSync(denied, previousMode);
      }

      await expectRecovery(paths ? [caller] : undefined, 'zz.ts');
    });
  }

  it.each(['deleted target', 'previously failed call'])('defers rebinding a %s until the unchanged caller can be read', async (scenario) => {
    write(caller, callerSource);
    const hadTarget = scenario === 'deleted target';
    if (hadTarget) write('zz.ts', 'export function createOrder() { return 2; }');
    await index();
    expect(callTargets()).toEqual(hadTarget ? ['zz.ts'] : []);
    const previousCaller = graph.getFile(caller);
    expect(previousCaller).toBeDefined();

    const restoreOpen = denyCallerOpen();
    try {
      write('aa.ts', 'export function createOrder() { return 1; }');
      if (hadTarget) fs.unlinkSync(path.join(root, 'zz.ts'));
      const result = await graph.sync({ paths: hadTarget ? ['aa.ts', 'zz.ts'] : ['aa.ts'] });
      expect.soft(callTargets()).toEqual([]);
      expect.soft(graph.getFile('aa.ts')?.path).toBe('aa.ts');
      expect.soft(graph.getFile('zz.ts')).toBeFalsy();
      if (hadTarget) expect.soft(result.removedFilePaths).toEqual(['zz.ts']);
      expect.soft(graph.getFile(caller)).toEqual(previousCaller);
      reopen();
    } finally {
      restoreOpen();
    }

    // A scoped sync that still omits the caller must leave reconciliation pending.
    await graph.sync({ paths: ['aa.ts'] });
    expect.soft(callTargets()).toEqual([]);
    expect(fs.statSync(path.join(root, caller)).mtimeMs).toBe(previousCaller?.modifiedAt);
    await expectRecovery([caller], 'aa.ts');
    expect(graph.getFile(caller)?.contentHash).toBe(previousCaller?.contentHash);
  });

  it('records an oversized caller once after access returns', async () => {
    write(caller, callerSource);
    write('zz.ts', 'export function createOrder() { return 2; }');
    await index();
    expect(callTargets()).toEqual(['zz.ts']);

    const restoreOpen = denyCallerOpen();
    try {
      write('aa.ts', 'export function createOrder() { return 1; }');
      await graph.sync({ paths: ['aa.ts'] });
      expect(callTargets()).toEqual(['zz.ts']);
      write(caller, ' '.repeat(MAX_SOURCE_FILE_SIZE_BYTES + 1));
      await graph.sync();
      expect(callTargets()).toEqual(['zz.ts']);
      reopen();
    } finally {
      restoreOpen();
    }

    await graph.sync();
    expect(graph.getFile(caller)).toMatchObject({
      nodeCount: 0,
      errors: [expect.objectContaining({ code: 'size_exceeded' })],
    });
    expect(callTargets()).toEqual([]);
    reopen();
    const stable = await graph.sync();
    expect(stable.filesModified).toBe(0);
  });

  it('rebinds a readable caller after a target deletion', async () => {
    write(caller, callerSource);
    write('zz.ts', 'export function createOrder() { return 2; }');
    await index();
    expect(callTargets()).toEqual(['zz.ts']);
    write('aa.ts', 'export function createOrder() { return 1; }');
    fs.unlinkSync(path.join(root, 'zz.ts'));
    await graph.sync({ paths: ['aa.ts', 'zz.ts'] });
    expect(callTargets()).toEqual(['aa.ts']);
  });

  it('opens a readable caller once during same-name resolution', async () => {
    write(caller, callerSource);
    write('zz.ts', 'export function createOrder() { return 2; }');
    await index();
    expect(callTargets()).toEqual(['zz.ts']);
    write('aa.ts', 'export function createOrder() { return 1; }');

    const original = fs.openSync;
    let resolving = false;
    let opens = 0;
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (resolving && file === path.join(root, caller)) opens++;
      return original(file, flags, mode);
    });
    const result = await graph.sync({
      paths: ['aa.ts'],
      onProgress: (event) => { if (event.phase === 'resolving') resolving = true; },
    });
    expect(result.filesAdded).toBe(1);
    expect(callTargets()).toEqual(['zz.ts']);
    expect(opens).toBe(1);
  });

  it('opens each readable caller once when same-name resolution exceeds the content cache', async () => {
    vi.stubEnv('CODEGRAPH_RESOLVER_CACHE_SIZE', '64');
    const callers = [caller, ...Array.from({ length: 79 }, (_, i) => `hidden/probe-${i}.ts`)];
    for (const file of callers) write(file, callerSource);
    write('zz.ts', 'export function createOrder() { return 2; }');
    await index();
    expect(graph.getFileDependents('zz.ts')).toHaveLength(callers.length);
    write('aa.ts', 'export function createOrder() { return 1; }');

    const original = fs.openSync;
    const opens = new Map(callers.map((file) => [path.join(root, file), 0]));
    let resolving = false;
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (resolving && typeof file === 'string' && opens.has(file)) opens.set(file, opens.get(file)! + 1);
      return original(file, flags, mode);
    });
    const result = await graph.sync({
      paths: ['aa.ts'],
      onProgress: (event) => { if (event.phase === 'resolving') resolving = true; },
    });
    expect(result.filesAdded).toBe(1);
    expect(graph.getFileDependents('zz.ts')).toHaveLength(callers.length);
    expect(graph.getFileDependents('aa.ts')).toHaveLength(0);
    expect(callTargets()).toEqual(['zz.ts']);
    expect([...new Set(opens.values())].sort()).toEqual([1]);
  });

  it('reads a same-size caller edit made before the resolution sweep', async () => {
    write(caller, callerSource);
    write('zz.ts', 'export function createOrder() { return 2; }');
    await index();
    expect(callTargets()).toEqual(['zz.ts']);
    write('aa.ts', 'export function createOrder() { return 1; }');

    let edited = false;
    await graph.sync({
      paths: ['aa.ts'],
      onProgress: (event) => {
        if (edited || event.phase !== 'resolving' || event.total === 0) return;
        write(caller, callerSource.replace('../zz', '../aa'));
        const previousMtime = (graph.getFile(caller)?.modifiedAt ?? Date.now()) / 1000;
        fs.utimesSync(path.join(root, caller), previousMtime + 1, previousMtime + 1);
        edited = true;
      },
    });
    expect(edited).toBe(true);
    expect(callTargets()).toEqual(['aa.ts']);
  });
});
