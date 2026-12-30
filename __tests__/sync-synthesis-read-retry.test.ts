import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeGraph, type IndexOptions } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const canDenyAccess = process.platform !== 'win32' && process.getuid?.() !== 0;
const producer = 'hidden/producer.ts';
const register = 'registration.ts';
const other = 'other.js';
const intervalEnv = 'CODEGRAPH_SYNTH_MIN_INTERVAL_MS';
const queue = "const q = new Queue('invoices');\n";
const publish = queue + "export function issue() { q.add('due', {}); }\n";
const registerHandlers = (handler: string | null) =>
  'export function sendNotice() {}\nexport function cancel() {}\n' +
  (handler ? queue + `q.process('due', ${handler});\n` : '');
const emitter = (handler: string) =>
  "const { EventEmitter } = require('events');\nconst bus = new EventEmitter();\n" +
  `function ${handler}() {}\nbus.on('tick', ${handler});\n` +
  "export function tick() { bus.emit('tick'); }\n";

type Files = Record<string, string>;

describe('synthesis after a source file becomes readable again', () => {
  let root: string;
  let graph: CodeGraph;
  let extraRoots: string[];
  let graphs: Set<CodeGraph>;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-synth-read-retry-')));
    extraRoots = [];
    graphs = new Set();
    vi.stubEnv(intervalEnv, '');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const instance of graphs) instance.close();
    for (const dir of [root, ...extraRoots]) fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(dir: string, files: Files): void {
    for (const [file, source] of Object.entries(files)) {
      const fullPath = path.join(dir, file);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, source);
    }
  }

  async function index(dir: string, files: Files): Promise<CodeGraph> {
    write(dir, files);
    const indexed = CodeGraph.initSync(dir);
    graphs.add(indexed);
    expect((await indexed.indexAll()).success).toBe(true);
    return indexed;
  }

  function reopen(): void {
    graphs.delete(graph);
    graph.close();
    graph = CodeGraph.openSync(root);
    graphs.add(graph);
  }

  function deny(file: string, real: boolean, code: 'EPERM' | 'EIO' = 'EPERM'): () => void {
    const fullPath = path.join(root, file);
    if (real) {
      const mode = fs.statSync(fullPath).mode & 0o777;
      fs.chmodSync(fullPath, 0);
      return () => fs.chmodSync(fullPath, mode);
    }
    const open = fs.openSync;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation((p, flags, mode) => {
      if (p === fullPath) throw Object.assign(new Error('Synthesis input open failed'), { code });
      return open(p, flags, mode);
    });
    return () => spy.mockRestore();
  }

  function park(file: string): () => void {
    const fullPath = path.join(root, file);
    const parked = fullPath + '.parked';
    fs.renameSync(fullPath, parked);
    return () => fs.renameSync(parked, fullPath);
  }

  function synthesized(indexed: CodeGraph): string[] {
    return indexed.getNodesByKind('function')
      .flatMap((source) => indexed.getOutgoingEdges(source.id)
        .filter((edge) => edge.kind === 'calls' && edge.metadata?.synthesizedBy)
        .map((edge) => `${source.name}->${indexed.getNode(edge.target)?.name}`))
      .sort();
  }

  function snapshot(indexed: CodeGraph, dir: string): { calls: string[]; inputs: string[] } {
    const { db } = createDatabase(path.join(dir, '.codegraph', 'codegraph.db'), { readOnly: true });
    try {
      const rows = db.prepare('SELECT file_path FROM synthesis_inputs ORDER BY file_path').all() as Array<{ file_path: string }>;
      return { calls: synthesized(indexed), inputs: rows.map((row) => row.file_path) };
    } finally {
      db.close();
    }
  }

  async function expectNoWork(paths?: string[]): Promise<void> {
    const phases: string[] = [];
    const onProgress: NonNullable<IndexOptions['onProgress']> = (event) => phases.push(event.phase);
    const result = await graph.sync({ paths, onProgress });
    expect(result).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
    expect(phases).not.toContain('linking');
    expect(phases).not.toContain('parsing');
  }

  async function expectRecovery(files: Files, input: string, scoped: boolean, calls: string[]): Promise<void> {
    const freshRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-synth-read-fresh-'));
    extraRoots.push(freshRoot);
    const fresh = await index(freshRoot, files);
    const expected = snapshot(fresh, freshRoot);
    expect(expected.calls).toEqual(calls);
    const result = await graph.sync({ paths: scoped ? [input] : undefined });
    expect(result).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
    expect.soft(snapshot(graph, root)).toEqual(expected);
    const open = vi.spyOn(fs, 'openSync');
    try {
      for (const paths of [[input], undefined]) {
        await expectNoWork(paths);
        expect.soft(snapshot(graph, root)).toEqual(expected);
      }
      expect(open.mock.calls.some(([file]) => file === path.join(root, input))).toBe(false);
    } finally {
      open.mockRestore();
    }
  }

  const queueCases = [
    { caseName: 'POSIX with unchanged bytes', real: true, scoped: false, handler: 'sendNotice' },
    { caseName: 'EPERM with unchanged bytes', real: false, scoped: true, handler: 'sendNotice' },
    { caseName: 'EPERM during deferred synthesis', real: false, scoped: true, handler: 'sendNotice', deferred: true },
    { caseName: 'EPERM after rewiring the registration', real: false, scoped: true, handler: 'cancel' },
    { caseName: 'EPERM after deleting the registration', real: false, scoped: true, handler: null },
  ];
  for (const { caseName, real, scoped, handler, deferred } of queueCases) {
    it.runIf(!real || canDenyAccess)(caseName, async () => {
      const files = {
        [producer]: publish,
        [register]: registerHandlers('sendNotice'),
        [other]: emitter('onBefore'),
      };
      graph = await index(root, files);
      const priorFile = graph.getFile(producer);
      expect(synthesized(graph)).toEqual(['issue->sendNotice', 'tick->onBefore']);
      const restore = deny(producer, real);
      try {
        expect(() => fs.openSync(path.join(root, producer), 'r')).toThrow(
          expect.objectContaining({ code: real ? 'EACCES' : 'EPERM' })
        );
        files[other] = emitter('onAfter');
        write(root, { [other]: files[other] });
        if (deferred) vi.stubEnv(intervalEnv, '86400000');
        await graph.sync({ paths: scoped ? [other] : undefined });
        if (deferred) {
          expect(synthesized(graph)).not.toContain('tick->onAfter');
          const timer = graph as unknown as {
            deferredSynthesisTimer: NodeJS.Timeout | null;
            runDeferredSynthesis(): Promise<void>;
          };
          expect(timer.deferredSynthesisTimer).not.toBeNull();
          // Run the armed timer's callback directly so the test has no clock dependency.
          await timer.runDeferredSynthesis();
          vi.stubEnv(intervalEnv, '');
        }
        expect(synthesized(graph)).toContain('tick->onAfter');
        await expectNoWork();

        if (handler !== 'sendNotice') {
          files[register] = registerHandlers(handler);
          write(root, { [register]: files[register] });
          await graph.sync({ paths: [register] });
          expect(synthesized(graph)).not.toContain('issue->sendNotice');
        }
        reopen();
        await expectNoWork([producer]);
        expect(graph.getFile(producer)).toEqual(priorFile);
      } finally {
        restore();
      }
      if (scoped) {
        const beforeRetry = snapshot(graph, root);
        await expectNoWork([other]);
        expect(snapshot(graph, root)).toEqual(beforeRetry);
      }
      await expectRecovery(files, producer, scoped,
        [...(handler ? [`issue->${handler}`] : []), 'tick->onAfter']);
      expect(graph.getFile(producer)).toEqual(priorFile);
    });
  }

  it.each(['ENOENT', 'EIO'] as const)('keeps a denied input pending through a later %s', async (code) => {
    const control = 'hidden/control.ts';
    const files = {
      [producer]: publish,
      [register]: registerHandlers('sendNotice'),
      [other]: emitter('onBefore'),
      [control]: 'export const unchanged = 1;\n',
    };
    graph = await index(root, files);
    const priorFile = graph.getFile(producer);
    expect(synthesized(graph)).toEqual(['issue->sendNotice', 'tick->onBefore']);
    const restore = deny(producer, false);
    try {
      files[other] = emitter('onAfter');
      write(root, { [other]: files[other] });
      await graph.sync({ paths: [other] });
      expect(synthesized(graph)).toEqual(['tick->onAfter']);
    } finally {
      restore();
    }

    const restoreProducer = code === 'ENOENT' ? park(producer) : deny(producer, false, code);
    const restoreControl = park(control);
    try {
      files[other] = emitter('onAgain');
      write(root, { [other]: files[other] });
      await graph.sync({ paths: [other] });
      expect(synthesized(graph)).toEqual(['tick->onAgain']);
      expect(graph.getFile(producer)).toEqual(priorFile);
      expect(graph.getFile(control)).toBeDefined();
    } finally {
      restoreProducer();
      restoreControl();
    }

    reopen();
    expect(fs.statSync(path.join(root, producer)).mtimeMs).toBe(priorFile?.modifiedAt);
    // The unrelated missing input had no prior read retry.
    await expectNoWork([control]);
    await expectRecovery(files, producer, true, ['issue->sendNotice', 'tick->onAgain']);
  });

  it('checks a still-denied unchanged input with one stat and one open', async () => {
    graph = await index(root, {
      [producer]: publish,
      [register]: registerHandlers('sendNotice'),
      [other]: emitter('onBefore'),
    });
    const restore = deny(producer, false);
    try {
      write(root, { [other]: emitter('onAfter') });
      await graph.sync({ paths: [other] });
      expect(synthesized(graph)).toEqual(['tick->onAfter']);

      const stat = vi.spyOn(fs, 'statSync');
      const open = vi.mocked(fs.openSync);
      open.mockClear();
      await expectNoWork([producer]);

      const fullPath = path.join(root, producer);
      expect(open.mock.calls.filter(([file]) => file === fullPath)).toHaveLength(1);
      expect(stat.mock.calls.filter(([file]) => file === fullPath)).toHaveLength(1);

      // The changed emitter schedules synthesis before the scan reaches the
      // producer, so only synthesis itself should try to open the producer.
      open.mockClear();
      write(root, { [other]: emitter('onAgain') });
      let openedBeforeParsing: boolean | undefined;
      await graph.sync({
        paths: [other, producer],
        onProgress: (event) => {
          if (event.phase === 'parsing') {
            openedBeforeParsing = open.mock.calls.some(([file]) => file === fullPath);
          }
        },
      });
      expect(openedBeforeParsing).toBe(false);
      expect(synthesized(graph)).toEqual(['tick->onAgain']);
    } finally {
      restore();
    }
  });

  it('does not resynthesize for a still-unreadable oversized input', async () => {
    graph = await index(root, {
      [producer]: ' '.repeat(MAX_SOURCE_FILE_SIZE_BYTES + 1),
      [other]: emitter('onBefore'),
    });
    expect(graph.getFile(producer)).toMatchObject({
      nodeCount: 0,
      errors: [expect.objectContaining({ code: 'size_exceeded' })],
    });
    const restore = deny(producer, false);
    try {
      write(root, { [other]: emitter('onAfter') });
      await graph.sync({ paths: [other] });
      expect(synthesized(graph)).toEqual(['tick->onAfter']);
      await expectNoWork([producer]);
      await expectNoWork();
    } finally {
      restore();
    }
  });

  it('restores a JSX call through an unchanged re-export after EPERM', async () => {
    const barrel = 'hidden/probe.ts';
    const files = {
      'home.tsx': "import { Panel } from './hidden/probe';\nexport function Home() { return <Panel />; }\n",
      [barrel]: "export { Checkout as Panel } from '../checkout';\n",
      'checkout.tsx': 'export function Checkout() { return <h1 />; }\n',
      [other]: emitter('onBefore'),
    };
    graph = await index(root, files);
    expect(synthesized(graph)).toEqual(['Home->Checkout', 'tick->onBefore']);
    const restore = deny(barrel, false);
    try {
      files[other] = emitter('onAfter');
      write(root, { [other]: files[other] });
      await graph.sync();
      expect(synthesized(graph)).toContain('tick->onAfter');
      await expectNoWork([barrel]);
      reopen();
    } finally {
      restore();
    }
    await expectRecovery(files, barrel, false, ['Home->Checkout', 'tick->onAfter']);
  });
});
