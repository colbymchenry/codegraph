/**
 * QueryPool — the off-loop worker pool that keeps the MCP server's main
 * event loop free for the MCP transport under concurrent read load (the
 * "10 subagents time out" report). Unit tests drive the pool's queue / growth /
 * crash-recovery / backstop logic with INJECTED fake workers, so they exercise
 * the real scheduling code without spawning threads or needing a built dist.
 *
 * Integration tests below use the built engine and real worker threads against
 * real indexes to cover direct-mode routing, session accounting, and teardown.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Worker } from 'worker_threads';
import { CodeGraph } from '../src';
import { ExploreSessionState, EXPLORE_EMISSION_KEY } from '../src/mcp/explore-session-state';
import type { MCPEngine } from '../src/mcp/engine';
import { QueryPool, resolvePoolSize, type PoolWorker } from '../src/mcp/query-pool';
import type { ToolHandler, ToolResult } from '../src/mcp/tools';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface CallMsg { type: 'call'; id: number; toolName: string; args: Record<string, unknown> }
type Action = { result: ToolResult } | { crash: true } | { hang: true } | { wait: Promise<ToolResult> };

/**
 * Fake worker speaking the same {type:'ready'|'result'} protocol as the real
 * one. `behavior` decides per call whether to return a result, crash (exit≠0),
 * hang (never reply — exercises the backstop), or wait on a promise (lets a test
 * hold a call in-flight to observe concurrency). Emits 'ready' on a macrotask so
 * the pool has wired its listeners first.
 */
class FakeWorker implements PoolWorker {
  private msgCb?: (m: unknown) => void;
  private errorCb?: (e: Error) => void;
  private exitCb?: (code: number) => void;
  alive = true;
  terminated = false;
  exitCode: number | undefined;
  /** Ignore the pool's 'close', to exercise its terminate fallback. */
  ignoresClose = false;
  /** What a trim reports. Too much to keep unless a test says otherwise, so a used worker is replaced. */
  heldBytes = Number.MAX_SAFE_INTEGER;
  /** Hold the 'trimmed' reply until the test sends it. */
  holdsTrimReport = false;
  trims = 0;
  constructor(private behavior: (m: CallMsg) => Action, readyOk: boolean | null = true) {
    setTimeout(() => { if (this.alive && readyOk !== null) this.emitMessage({ type: 'ready', ok: readyOk }); }, 0);
  }
  on(event: string, cb: (...args: any[]) => void): void {
    if (event === 'message') this.msgCb = cb;
    else if (event === 'exit') this.exitCb = cb;
    else if (event === 'error') this.errorCb = cb;
  }
  emitMessage(m: unknown): void { this.msgCb?.(m); }
  emitError(): void { this.errorCb?.(new Error('worker failed')); }
  emitExit(): void { this.exitCb?.(13); }
  private reply(id: number, result: ToolResult): void {
    if (this.alive) this.msgCb?.({ type: 'result', id, result });
  }
  postMessage(msg: unknown): void {
    const m = msg as CallMsg | { type: 'close' } | { type: 'trim' };
    if (m?.type === 'trim') {
      this.trims++;
      if (!this.holdsTrimReport && this.alive) this.emitMessage({ type: 'trimmed', heldBytes: this.heldBytes });
      return;
    }
    if (m?.type === 'close') {
      // Like the real worker: close up and exit by itself, with code 0.
      if (this.ignoresClose) return;
      this.alive = false;
      setTimeout(() => { this.exitCode = 0; this.exitCb?.(0); }, 0);
      return;
    }
    if (!m || m.type !== 'call') return;
    const action = this.behavior(m);
    if ('crash' in action) {
      this.alive = false;
      setTimeout(() => this.exitCb?.(13), 0); // simulate a crash exit
      return;
    }
    if ('hang' in action) return; // never reply
    if ('wait' in action) { void action.wait.then((r) => this.reply(m.id, r)); return; }
    setTimeout(() => this.reply(m.id, action.result), 0);
  }
  terminate(): Promise<number> { this.alive = false; this.terminated = true; return Promise.resolve(0); }
}

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });

describe('resolvePoolSize', () => {
  it('honors a numeric override and disables on 0', () => {
    expect(resolvePoolSize('0', 8)).toBe(0);
    expect(resolvePoolSize('3', 8)).toBe(3);
  });
  it('caps the override at the hard ceiling', () => {
    expect(resolvePoolSize('999', 8)).toBe(16);
  });
  it('defaults to clamp(cores-1, 1, 16) when unset/blank/non-numeric', () => {
    expect(resolvePoolSize(undefined, 8)).toBe(7);
    expect(resolvePoolSize('', 8)).toBe(7);
    expect(resolvePoolSize('abc', 8)).toBe(7);
    expect(resolvePoolSize(undefined, 1)).toBe(1);   // never zero
    expect(resolvePoolSize(undefined, 64)).toBe(16); // never above the ceiling
  });
});

describe('QueryPool', () => {
  it('dispatches a call and returns the worker result', async () => {
    const pool = new QueryPool({ root: '/x', size: 1, createWorker: () => new FakeWorker((m) => ({ result: ok(`r:${m.toolName}`) })) });
    const res = await pool.run('codegraph_explore', { query: 'q' });
    expect(res.content[0].text).toBe('r:codegraph_explore');
    await pool.destroy();
  });

  it('runs N concurrent calls in parallel (not serialized)', async () => {
    let active = 0, maxActive = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    // Each call holds in-flight until the gate opens, so max concurrency across
    // the pool is observable: with size=5 and 5 calls, all 5 should run at once.
    const behavior = (m: CallMsg): Action => ({
      wait: (async () => {
        active++; maxActive = Math.max(maxActive, active);
        await gate;
        active--;
        return ok(`r${m.id}`);
      })(),
    });
    const pool = new QueryPool({ root: '/x', size: 5, createWorker: () => new FakeWorker(behavior) });
    const calls = Promise.all(Array.from({ length: 5 }, (_, i) => pool.run('codegraph_search', { i })));
    // The workers start two at a time, so a few generations of cold starts come
    // first, each a timer turn that an idle process can take 150 ms to reach on
    // Windows: wait for all five calls to be in flight at once, the gate still shut.
    await vi.waitFor(() => expect(maxActive).toBe(5), { timeout: 3000 });
    release();
    const results = await calls;
    expect(results.every((r) => /^r\d+$/.test(r.content[0].text))).toBe(true);
    await pool.destroy();
  });

  it('does not spawn the whole pool for a single call (pending-aware growth)', async () => {
    let created = 0;
    const pool = new QueryPool({ root: '/x', size: 8, createWorker: () => { created++; return new FakeWorker((m) => ({ result: ok(`r${m.id}`) })); } });
    await pool.run('codegraph_node', { symbol: 's' });
    // One eager worker + at most the cold-start cap — never all 8.
    expect(created).toBeLessThanOrEqual(2);
    await pool.destroy();
  });

  it('recycles an idle burst back to one fresh worker', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const workers: FakeWorker[] = [];
    const pool = new QueryPool({
      root: '/x', size: 4, idleShrinkMs: 20,
      createWorker: () => {
        const worker = new FakeWorker((m) => ({
          wait: gate.then(() => ok(`r${m.id}`)),
        }));
        workers.push(worker);
        return worker;
      },
    });

    const calls = Promise.all(Array.from({ length: 4 }, (_, i) => pool.run('codegraph_search', { i })));
    await sleep(40);
    expect(pool.liveWorkers).toBe(4);
    release();
    await calls;
    // After idleShrinkMs: the used workers asked to close have exited, and the clean one has started.
    await vi.waitFor(() => {
      expect(pool.liveWorkers).toBe(1);
      expect(workers.slice(0, 4).every((w) => w.exitCode === 0)).toBe(true);
      expect(pool.ready).toBe(true);
    }, { timeout: 3000 });

    expect(pool.liveWorkers).toBe(1);
    expect(workers).toHaveLength(5); // four used isolates replaced by one clean isolate
    expect(workers.slice(0, 4).every((w) => !w.alive)).toBe(true);
    // Each used worker exited by itself on 'close'; none was terminated.
    expect(workers.slice(0, 4).every((w) => w.exitCode === 0 && !w.terminated)).toBe(true);
    expect(pool.ready).toBe(true);
    const again = await pool.run('codegraph_node', { symbol: 's' });
    expect(again.isError).toBeFalsy();
    await pool.destroy();
  });

  it('terminates a retired idle worker that does not exit by itself', async () => {
    const workers: FakeWorker[] = [];
    const pool = new QueryPool({
      root: '/x', size: 1, idleShrinkMs: 20, retireTimeoutMs: 200,
      createWorker: () => {
        const worker = new FakeWorker(() => ({ result: ok('r') }));
        worker.ignoresClose = workers.length === 0;
        workers.push(worker);
        return worker;
      },
    });

    await pool.run('codegraph_search', {});
    await vi.waitFor(() => expect(workers).toHaveLength(2)); // retired, replaced
    expect(workers[0].terminated).toBe(false); // still has time to exit
    await vi.waitFor(() => expect(workers[0].terminated).toBe(true));
    expect(workers[1].terminated).toBe(false);
    await pool.destroy();
  });

  it('recycles even when a burst worker reports ready after the last result', async () => {
    const workers: FakeWorker[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const pool = new QueryPool({
      root: '/x', size: 2, idleShrinkMs: 20,
      createWorker: () => {
        // The second worker stays pending until the test lets it report ready.
        const worker = new FakeWorker((m) => ({ wait: gate.then(() => ok(`r${m.id}`)) }), workers.length === 0 ? true : null);
        workers.push(worker);
        return worker;
      },
    });

    await vi.waitFor(() => expect(pool.ready).toBe(true));
    const calls = Promise.all([pool.run('codegraph_search', { i: 0 }), pool.run('codegraph_search', { i: 1 })]);
    await vi.waitFor(() => expect(workers).toHaveLength(2));
    release();
    await sleep(40);
    expect(workers).toHaveLength(2); // one worker is still starting, so nothing recycled
    workers[1]!.emitMessage({ type: 'ready', ok: true });
    await calls;
    await vi.waitFor(() => expect(pool.liveWorkers).toBe(1));
    expect(workers).toHaveLength(3);
    await pool.destroy();
  });

  it('never recycles a warm worker that has served nothing', async () => {
    const workers: FakeWorker[] = [];
    const pool = new QueryPool({
      root: '/x', size: 2, idleShrinkMs: 5,
      createWorker: () => {
        const worker = new FakeWorker(() => ({ result: ok('r') }));
        workers.push(worker);
        return worker;
      },
    });

    await vi.waitFor(() => expect(pool.ready).toBe(true));
    await sleep(40);
    expect(workers).toHaveLength(1);

    // A recycle leaves one clean worker, which then stays until it is used.
    await pool.run('codegraph_search', {});
    await vi.waitFor(() => expect(workers).toHaveLength(2));
    await sleep(40);
    expect(workers).toHaveLength(2);
    await pool.destroy();
  });

  it('destroy waits for a retired worker still on its way out', async () => {
    const workers: FakeWorker[] = [];
    const pool = new QueryPool({
      root: '/x', size: 1, idleShrinkMs: 5, retireTimeoutMs: 60,
      createWorker: () => {
        const worker = new FakeWorker(() => ({ result: ok('r') }));
        worker.ignoresClose = workers.length === 0;
        workers.push(worker);
        return worker;
      },
    });

    await pool.run('codegraph_search', {});
    await vi.waitFor(() => expect(workers).toHaveLength(2));
    await pool.destroy();
    expect(workers[0]!.terminated).toBe(true); // the timeout ended it, inside destroy()
  });

  describe('going idle keeps one worker, trimmed in place', () => {
    const light = 1024;

    /** A pool whose workers are light enough to keep, each answering with its own number. */
    function keepingPool(size: number, ready: (index: number) => boolean | null = () => true) {
      const workers: FakeWorker[] = [];
      const pool = new QueryPool({
        root: '/x', size, idleShrinkMs: 5, idleKeepBytes: light,
        createWorker: () => {
          const index = workers.length;
          const worker = new FakeWorker(() => ({ result: ok(`worker ${index}`) }), ready(index));
          worker.heldBytes = light;
          workers.push(worker);
          return worker;
        },
      });
      return { pool, workers };
    }

    it('answers the first call after idle on the worker already running, starting none', async () => {
      const { pool, workers } = keepingPool(2);
      await pool.run('codegraph_search', {});
      await vi.waitFor(() => expect(workers[0]!.trims).toBe(1));
      expect(workers).toHaveLength(1);
      expect(workers[0]!.alive).toBe(true);
      expect((await pool.run('codegraph_search', {})).content[0].text).toBe('worker 0');
      expect(workers).toHaveLength(1);
      await pool.destroy();
    });

    it('stays ready through the shrink, so a call then never falls back to in-process', async () => {
      // Any worker started here would never report ready, as if still loading.
      const { pool, workers } = keepingPool(2, (index) => (index === 0 ? true : null));
      await pool.run('codegraph_search', {});
      await sleep(30); // well past the deadline
      expect(pool.ready).toBe(true);
      expect(workers).toHaveLength(1);
      expect((await pool.run('codegraph_search', {})).content[0].text).toBe('worker 0');
      await pool.destroy();
    });

    it('retires the workers a burst added, each by itself, and keeps the last to serve', async () => {
      const workers: FakeWorker[] = [];
      const releases: Array<() => void> = [];
      const pool = new QueryPool({
        root: '/x', size: 3, idleShrinkMs: 5, idleKeepBytes: light,
        createWorker: () => {
          const index = workers.length;
          const worker = new FakeWorker(() => ({ wait: new Promise((resolve) => { releases[index] = () => resolve(ok('r')); }) }));
          worker.heldBytes = light;
          workers.push(worker);
          return worker;
        },
      });
      const calls = Promise.all(Array.from({ length: 3 }, (_, i) => pool.run('codegraph_search', { i })));
      await vi.waitFor(() => expect(releases.filter(Boolean)).toHaveLength(3));
      for (const index of [2, 0, 1]) {
        releases[index]!();
        await sleep(0); // its result lands before the next one's
      }
      await calls;
      await vi.waitFor(() => expect(pool.liveWorkers).toBe(1));
      await vi.waitFor(() => expect(workers[1]!.trims).toBe(1));
      expect(workers).toHaveLength(3);
      for (const retired of [workers[0]!, workers[2]!]) {
        await vi.waitFor(() => expect(retired.exitCode).toBe(0));
        expect(retired.terminated).toBe(false);
        expect(retired.trims).toBe(0);
      }
      expect(workers[1]!.alive).toBe(true);
      await pool.destroy();
    });

    it('keeps a worker that has served over a spare that only just started', async () => {
      // The second worker reports ready after the last result, so it is the newest idle one.
      const { pool, workers } = keepingPool(2, (index) => (index === 0 ? true : null));
      await vi.waitFor(() => expect(pool.ready).toBe(true));
      await Promise.all([pool.run('codegraph_search', { i: 0 }), pool.run('codegraph_search', { i: 1 })]);
      expect(workers).toHaveLength(2);
      workers[1]!.emitMessage({ type: 'ready', ok: true });
      await vi.waitFor(() => expect(workers[0]!.trims).toBe(1));
      await vi.waitFor(() => expect(workers[1]!.exitCode).toBe(0));
      expect(pool.liveWorkers).toBe(1);
      expect((await pool.run('codegraph_search', {})).content[0].text).toBe('worker 0');
      await pool.destroy();
    });

    it('trims once per quiet spell, and again only after serving', async () => {
      const { pool, workers } = keepingPool(1);
      await pool.run('codegraph_search', {});
      await vi.waitFor(() => expect(workers[0]!.trims).toBe(1));
      await sleep(30);
      expect(workers[0]!.trims).toBe(1);
      await pool.run('codegraph_search', {});
      await vi.waitFor(() => expect(workers[0]!.trims).toBe(2));
      await pool.destroy();
    });

    it('replaces a worker that holds more than the limit after its trim, not one at it', async () => {
      const { pool, workers } = keepingPool(1);
      await pool.run('codegraph_search', {});
      await vi.waitFor(() => expect(workers[0]!.trims).toBe(1));
      await sleep(10);
      expect(workers).toHaveLength(1); // exactly at the limit: kept

      workers[0]!.heldBytes = light + 1;
      await pool.run('codegraph_search', {});
      await vi.waitFor(() => expect(workers).toHaveLength(2));
      await vi.waitFor(() => expect(workers[0]!.exitCode).toBe(0));
      expect(workers[0]!.terminated).toBe(false);
      expect((await pool.run('codegraph_search', {})).content[0].text).toBe('worker 1');
      await pool.destroy();
    });

    it('leaves a heavy worker alone when a call has reached it since the trim', async () => {
      const { pool, workers } = keepingPool(1);
      const worker = workers[0]!;
      worker.holdsTrimReport = true;
      await pool.run('codegraph_search', {});
      await vi.waitFor(() => expect(worker.trims).toBe(1));
      let finish!: (r: ToolResult) => void;
      const held = new Promise<ToolResult>((resolve) => { finish = resolve; });
      (worker as unknown as { behavior: (m: CallMsg) => Action }).behavior = () => ({ wait: held });
      const call = pool.run('codegraph_search', {});
      worker.emitMessage({ type: 'trimmed', heldBytes: Number.MAX_SAFE_INTEGER });
      await sleep(10);
      expect(workers).toHaveLength(1); // no replacement, and the call is still its own
      expect(worker.alive).toBe(true);
      finish(ok('still here'));
      expect((await call).content[0].text).toBe('still here');
      await pool.destroy();
    });

    it('serves a call that arrives in the middle of the trim', async () => {
      const { pool, workers } = keepingPool(1);
      workers[0]!.holdsTrimReport = true;
      await pool.run('codegraph_search', {});
      await vi.waitFor(() => expect(workers[0]!.trims).toBe(1));
      expect((await pool.run('codegraph_search', {})).content[0].text).toBe('worker 0');
      expect(workers).toHaveLength(1);
      await pool.destroy();
    });

    it('recovers when the kept worker dies while idle', async () => {
      const { pool, workers } = keepingPool(1);
      await pool.run('codegraph_search', {});
      await vi.waitFor(() => expect(workers[0]!.trims).toBe(1));
      workers[0]!.alive = false;
      workers[0]!.emitExit();
      expect((await pool.run('codegraph_search', {})).content[0].text).toBe('worker 1');
      expect(pool.healthy).toBe(true);
      await pool.destroy();
    });

    it('ignores a late report from a worker it has let go of', async () => {
      const { pool, workers } = keepingPool(2);
      await pool.run('codegraph_search', {});
      await vi.waitFor(() => expect(workers[0]!.trims).toBe(1));
      await pool.destroy();
      workers[0]!.emitMessage({ type: 'trimmed', heldBytes: Number.MAX_SAFE_INTEGER });
      expect(workers).toHaveLength(1);
    });
  });

  it('recovers from a worker crash: retries the in-flight call and respawns', async () => {
    let calls = 0;
    const pool = new QueryPool({
      root: '/x', size: 2, maxRetries: 1,
      // First dispatch crashes its worker; the retry (on a respawn/other worker) succeeds.
      createWorker: () => new FakeWorker((m) => (++calls === 1 ? { crash: true } : { result: ok(`recovered:${m.id}`) })),
    });
    const res = await pool.run('codegraph_explore', { query: 'q' });
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toBe('recovered:1');
    await sleep(10);
    // The pool grows lazily, so one call keeps one worker — but the crash must
    // have been replaced (not dropped to zero) and the pool stays healthy and
    // keeps serving.
    expect(pool.liveWorkers).toBeGreaterThanOrEqual(1);
    expect(pool.healthy).toBe(true);
    const again = await pool.run('codegraph_node', { symbol: 's' });
    expect(again.isError).toBeFalsy();
    await pool.destroy();
  });

  it('fails a poison call gracefully without wedging the pool', async () => {
    // This specific call always crashes its worker; a normal call still works.
    const poison = (m: CallMsg) => m.toolName === 'codegraph_explore';
    const pool = new QueryPool({
      root: '/x', size: 3, maxRetries: 1,
      createWorker: () => new FakeWorker((m) => (poison(m) ? { crash: true } : { result: ok(`ok:${m.id}`) })),
    });
    const bad = await pool.run('codegraph_explore', { query: 'boom' });
    expect(bad.isError).toBe(true); // graceful, after retries
    const good = await pool.run('codegraph_search', { query: 'fine' });
    expect(good.isError).toBeFalsy();
    expect(good.content[0].text).toMatch(/^ok:/);
    await pool.destroy();
  });

  it('graceful backstop: a call that can\'t be served in time gets success-shaped busy guidance', async () => {
    // 1 worker, every call hangs; soft-timeout small → the caller gets guidance,
    // never a hard error, never a hang.
    const pool = new QueryPool({ root: '/x', size: 1, softTimeoutMs: 60, createWorker: () => new FakeWorker(() => ({ hang: true })) });
    const res = await pool.run('codegraph_explore', { query: 'q' });
    expect(res.isError).toBeFalsy();            // NOT an error (abandonment rule)
    expect(res.content[0].text).toMatch(/busy|retry/i);
    await pool.destroy();
  });

  describe('a call the backstop answers says whether it was waiting or running (#3286)', () => {
    const text = (r: ToolResult): string => r.content[0]!.text;

    it('a call no worker reached is told it waited in the queue, and the log says no worker was free', async () => {
      const lines: string[] = [];
      // One worker, and the first call never comes back from it.
      const pool = new QueryPool({ root: '/x', size: 1, softTimeoutMs: 80, log: (l) => lines.push(l), createWorker: () => new FakeWorker(() => ({ hang: true })) });
      const first = pool.run('codegraph_explore', { query: 'first' });
      await sleep(20);
      const second = await pool.run('codegraph_search', { query: 'second' });
      expect(second.isError).toBeFalsy();
      expect(text(second)).toMatch(/busy serving other concurrent requests right now \(this call waited \d+s in the queue\)/);
      expect(text(second)).not.toMatch(/still working on this call/);
      expect(lines.find((l) => l.startsWith('codegraph_search'))).toMatch(
        /^codegraph_search was answered "busy" after \d+\.\ds in the queue: no worker was free \(1 of 1 running a call, 1 waiting\)\.$/,
      );
      await first;
      await pool.destroy();
    });

    it('a call a worker is still on is told it is running, not that it waited in a queue', async () => {
      const lines: string[] = [];
      const pool = new QueryPool({ root: '/x', size: 4, softTimeoutMs: 80, log: (l) => lines.push(l), createWorker: () => new FakeWorker(() => ({ hang: true })) });
      const res = await pool.run('codegraph_explore', { query: 'ScheduleRuntimeTask' });
      expect(res.isError).toBeFalsy(); // success-shaped still: the abandonment rule
      expect(text(res)).toMatch(/^CodeGraph is still working on this call: it has run for \d+s without finishing\. This is NOT an error/);
      expect(text(res)).toMatch(/retry this exact call/);
      // The words that sent a reader looking for traffic that was not there.
      expect(text(res)).not.toMatch(/in the queue|busy serving other concurrent requests/);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(
        /^codegraph_explore was answered "busy" after \d+\.\ds: it waited 0\.\ds for a worker and has been running for \d+\.\ds\. The worker stays on it until it finishes\.$/,
      );
      await pool.destroy();
    });

    it('a call that ran after a wait for a worker says both', async () => {
      // One worker: the first call holds it for 60 ms, the second then runs past the backstop.
      let release!: (r: ToolResult) => void;
      const held = new Promise<ToolResult>((resolve) => { release = resolve; });
      let calls = 0;
      const pool = new QueryPool({
        root: '/x', size: 1, softTimeoutMs: 1300, log: () => {},
        createWorker: () => new FakeWorker(() => (calls++ === 0 ? { wait: held } : { hang: true })),
      });
      const first = pool.run('codegraph_search', { query: 'first' });
      const second = pool.run('codegraph_explore', { query: 'second' });
      await sleep(1050);
      release(ok('first'));
      expect(text(await first)).toBe('first');
      expect(text(await second)).toMatch(/it has run for 1s without finishing, after 1s waiting for a free worker\./);
      await pool.destroy();
    });

    it('logs when a call its caller stopped waiting for finishes at last', async () => {
      const lines: string[] = [];
      let release!: (r: ToolResult) => void;
      const slow = new Promise<ToolResult>((resolve) => { release = resolve; });
      const pool = new QueryPool({ root: '/x', size: 1, softTimeoutMs: 60, log: (l) => lines.push(l), createWorker: () => new FakeWorker(() => ({ wait: slow })) });
      const res = await pool.run('codegraph_explore', { query: 'q' });
      expect(text(res)).toMatch(/still working on this call/);
      await sleep(40);
      release(ok('late'));
      await vi.waitFor(() => expect(lines).toHaveLength(2));
      expect(lines[1]).toMatch(/^codegraph_explore finished after running \d+\.\ds; its caller had been answered "busy" \d+\.\ds earlier\.$/);
      // The worker is free again and the next call is served.
      await pool.destroy();
    });

    it('logs a slow call that did answer, with its time split, and says nothing of a quick one', async () => {
      const lines: string[] = [];
      let release!: (r: ToolResult) => void;
      const slow = new Promise<ToolResult>((resolve) => { release = resolve; });
      let calls = 0;
      // The pool times a call by the wall clock, which moves here only when the
      // test moves it: a quick call takes no time however late a timer fires (an
      // idle process on Windows can wake 150 ms late), and the slow one 90 ms.
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const pool = new QueryPool({
          root: '/x', size: 1, softTimeoutMs: 5000, slowCallLogMs: 50, log: (l) => lines.push(l),
          createWorker: () => new FakeWorker(() => (calls++ === 0 ? { result: ok('quick') } : { wait: slow })),
        });
        expect(text(await pool.run('codegraph_search', { query: 'q' }))).toBe('quick');
        expect(lines).toEqual([]);
        const pending = pool.run('codegraph_explore', { query: 'q' });
        vi.advanceTimersByTime(90);
        release(ok('slow'));
        expect(text(await pending)).toBe('slow');
        expect(lines).toEqual(['Slow call: codegraph_explore took 0.1s (waited 0.0s for a worker, ran 0.1s).']);
        await pool.destroy();
      } finally {
        vi.useRealTimers();
      }
    });

    it('never puts a call\'s arguments in the log: a query can be the user\'s code', async () => {
      const lines: string[] = [];
      const pool = new QueryPool({ root: '/x', size: 1, softTimeoutMs: 60, log: (l) => lines.push(l), createWorker: () => new FakeWorker(() => ({ hang: true })) });
      await Promise.all([
        pool.run('codegraph_explore', { query: 'SECRET_INTERNAL_NAME', projectPath: '/home/me/private-repo' }),
        pool.run('codegraph_search', { query: 'OTHER_SECRET_NAME' }),
      ]);
      expect(lines).toHaveLength(2);
      expect(lines.join('\n')).not.toMatch(/SECRET|private-repo/);
      await pool.destroy();
    });

    it('a call retried after its worker crashed counts as waiting again until a worker takes it', async () => {
      const lines: string[] = [];
      let made = 0;
      // The first worker crashes on the call; no second worker ever becomes ready.
      const pool = new QueryPool({
        root: '/x', size: 1, softTimeoutMs: 80, log: (l) => lines.push(l),
        createWorker: () => (made++ === 0 ? new FakeWorker(() => ({ crash: true })) : new FakeWorker(() => ({ hang: true }), null)),
      });
      // A warm worker takes the call at once, so its crash is due before the backstop however late timers fire.
      await vi.waitFor(() => expect(pool.ready).toBe(true));
      const res = await pool.run('codegraph_explore', { query: 'q' });
      expect(text(res)).toMatch(/waited \d+s in the queue/);
      expect(lines[0]).toMatch(/in the queue: no worker was free/);
      await pool.destroy();
    });
  });

  it('destroy settles outstanding calls instead of hanging', async () => {
    const pool = new QueryPool({ root: '/x', size: 1, softTimeoutMs: 10_000, createWorker: () => new FakeWorker(() => ({ hang: true })) });
    const pending = pool.run('codegraph_explore', { query: 'q' });
    await sleep(5);
    await pool.destroy();
    const res = await pending; // must resolve, not hang
    expect(res.isError).toBe(true);
    expect(pool.healthy).toBe(false);
  });

  describe('destroy never terminates a worker still starting up', () => {
    // Terminating a worker while it is still loading its modules can crash the
    // whole process on Windows (0xC0000005), and the daemon destroys its pool
    // whenever it stops. FakeWorker(…, null) never posts 'ready' by itself.
    it('answers callers at once, then waits for the worker to start', async () => {
      let worker!: FakeWorker;
      const pool = new QueryPool({
        root: '/x', size: 1, softTimeoutMs: 10_000,
        createWorker: () => (worker = new FakeWorker(() => ({ hang: true }), null)),
      });
      const pending = pool.run('codegraph_explore', { query: 'q' });
      let destroyed = false;
      const down = pool.destroy().then(() => { destroyed = true; });
      expect((await pending).isError).toBe(true); // not held behind the start
      await sleep(50);
      expect(destroyed).toBe(false);
      expect(worker.alive).toBe(true);
      worker.emitMessage({ type: 'ready', ok: true });
      await down;
      expect(worker.alive).toBe(false);
    });

    it('terminates a started worker at once', async () => {
      let worker!: FakeWorker;
      const pool = new QueryPool({ root: '/x', size: 1, startSettleMs: 10_000, createWorker: () => (worker = new FakeWorker(() => ({ result: ok('r') }))) });
      await sleep(5);
      const started = Date.now();
      await pool.destroy();
      expect(worker.alive).toBe(false);
      expect(Date.now() - started).toBeLessThan(1_000);
    });

    it('gives up waiting on a start that never finishes', async () => {
      let worker!: FakeWorker;
      const pool = new QueryPool({ root: '/x', size: 1, startSettleMs: 60, createWorker: () => (worker = new FakeWorker(() => ({ hang: true }), null)) });
      const started = Date.now();
      await pool.destroy();
      expect(worker.alive).toBe(false);
      expect(Date.now() - started).toBeGreaterThanOrEqual(55);
    });

    it('does not wait on a worker that died while starting', async () => {
      const workers: FakeWorker[] = [];
      const pool = new QueryPool({
        root: '/x', size: 1, startSettleMs: 10_000,
        // The first never starts; its replacement does.
        createWorker: () => { const w = new FakeWorker(() => ({ result: ok('r') }), workers.length ? true : null); workers.push(w); return w; },
      });
      workers[0].emitExit();
      await sleep(5);
      const started = Date.now();
      await pool.destroy();
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(workers.every((w) => !w.alive)).toBe(true);
    });
  });

  it('is not `ready` until a worker completes its cold start (#662 first-call stall)', async () => {
    // A worker cold start is seconds (tens under load); a call queued behind it
    // waits for the 45s busy backstop with nothing served. The ToolHandler must
    // be able to see "no warm worker yet" and dispatch in-process instead — so
    // `ready` is false before the first 'ready' handshake and true after.
    // (FakeWorker posts 'ready' on a macrotask — the synchronous check below
    // observes the cold-start window.)
    const pool = new QueryPool({ root: '/x', size: 1, createWorker: () => new FakeWorker((m) => ({ result: ok(`r:${m.toolName}`) })) });
    expect(pool.ready).toBe(false); // eager worker spawned but not yet warm
    await sleep(5);                 // let the ready handshake land
    expect(pool.ready).toBe(true);
    const res = await pool.run('codegraph_status', {});
    expect(res.content[0].text).toBe('r:codegraph_status');
    await pool.destroy();
    expect(pool.ready).toBe(false); // destroyed pool must not be selected
  });

  it('retires a failed cold start and serves queued work on its replacement', async () => {
    const workers: FakeWorker[] = [];
    const pool = new QueryPool({
      root: '/x', size: 1,
      createWorker: () => {
        const worker = new FakeWorker(() => ({ result: ok('recovered') }), null);
        workers.push(worker);
        return worker;
      },
    });
    try {
      const call = pool.run('codegraph_search', {});
      workers[0].emitMessage({ type: 'ready', ok: false });
      expect(workers[0].alive).toBe(false);
      expect(pool.ready).toBe(false);
      expect(workers).toHaveLength(2);
      workers[1].emitMessage({ type: 'ready', ok: true });
      expect(await call).toEqual(ok('recovered'));
      expect(pool.ready).toBe(true);
      expect(pool.healthy).toBe(true);
    } finally { await pool.destroy(); }
  });

  it('never routes mixed-pool calls to failed workers, including after late lifecycle messages', async () => {
    const workers: FakeWorker[] = [];
    const dispatched: number[] = [];
    const pool = new QueryPool({
      root: '/x', size: 2,
      createWorker: () => {
        const index = workers.length;
        const worker = new FakeWorker(() => { dispatched.push(index); return { result: ok('served') }; }, null);
        workers.push(worker);
        return worker;
      },
    });
    try {
      workers[0].emitMessage({ type: 'ready', ok: true });
      const calls = Array.from({ length: 20 }, () => pool.run('codegraph_search', {}));
      const failed = workers[1];
      failed.emitMessage({ type: 'ready', ok: false });
      expect(failed.alive).toBe(false);
      for (let i = 0; i < 20; i++) {
        failed.emitMessage({ type: 'ready', ok: false });
        failed.emitMessage({ type: 'ready', ok: true });
        failed.emitMessage({ type: 'result', id: 1, result: ok('late') });
        failed.emitError();
        failed.emitExit();
      }
      expect(workers).toHaveLength(3);
      expect(pool.liveWorkers).toBe(2);
      expect(pool.healthy).toBe(true);
      workers[2].emitMessage({ type: 'ready', ok: true });
      expect(await Promise.all(calls)).toEqual(Array.from({ length: 20 }, () => ok('served')));
      expect(dispatched).not.toContain(1);
    } finally { await pool.destroy(); }
    workers[2].emitMessage({ type: 'ready', ok: true });
    expect(pool.liveWorkers).toBe(0);
    expect(pool.ready).toBe(false);
  });

  it('counts each failed startup once and stops replacing at the crash budget', async () => {
    const workers: FakeWorker[] = [];
    const pool = new QueryPool({
      root: '/x', size: 8, softTimeoutMs: 30,
      createWorker: () => {
        const worker = new FakeWorker(() => ({ result: ok('must not dispatch') }), null);
        workers.push(worker);
        return worker;
      },
    });
    try {
      const calls = Array.from({ length: 20 }, () => pool.run('codegraph_search', {}));
      expect(workers).toHaveLength(2); // bounded concurrent cold starts
      for (let i = 0; i < workers.length; i++) {
        expect(i).toBeLessThan(13);
        workers[i].emitMessage({ type: 'ready', ok: false });
        workers[i].emitError();
        workers[i].emitExit();
        expect(workers.filter((w) => w.alive).length).toBeLessThanOrEqual(2);
      }
      // One other pending worker can fail after the twelfth failure trips the breaker.
      expect(workers).toHaveLength(13);
      expect(pool.healthy).toBe(false);
      expect(pool.ready).toBe(false);
      expect(pool.liveWorkers).toBe(0);
      for (const result of await Promise.all(calls)) {
        expect(result.isError).toBeFalsy();
        expect(result.content[0].text).toMatch(/busy/i);
      }
    } finally { await pool.destroy(); }
  });

});

// Use the built engine so its pool loads the real compiled worker sibling.
const BuiltEngine: typeof MCPEngine = require('../dist/mcp/engine').MCPEngine;
const BuiltHandler: typeof ToolHandler = require('../dist/mcp/tools').ToolHandler;
const BuiltGraph: typeof CodeGraph = require('../dist/index').default;

describe('MCP query pool with real projects (#1465)', () => {
  let tempDir: string;
  let engine: MCPEngine | undefined;
  let pool: QueryPool | null;

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-query-pool-')));
    pool = null;
    vi.stubEnv('CODEGRAPH_QUERY_POOL_SIZE', '2');
  });

  afterEach(async () => {
    await pool?.destroy();
    await engine?.stop();
    engine = undefined;
    vi.unstubAllEnvs();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function indexProject(name: string, symbol: string): Promise<string> {
    const root = path.join(tempDir, name);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'app.ts'), `export function ${symbol}() { return 42; }\n`);
    const cg = await CodeGraph.init(root);
    try { await cg.indexAll(); } finally { cg.close(); }
    return root;
  }

  async function start(root: string): Promise<MCPEngine> {
    engine = new BuiltEngine({ watch: false, queryPool: true });
    await engine.ensureInitialized(root);
    pool = (engine as unknown as { queryPool: QueryPool | null }).queryPool;
    return engine;
  }

  it.each([true, false])('routes concurrent reads across projects with default=%s, preserving output and session state', async (hasDefault) => {
    const alpha = await indexProject('alpha', 'alphaSymbol');
    const beta = await indexProject('beta', 'betaSymbol');
    const workspace = path.join(tempDir, 'workspace');
    fs.mkdirSync(workspace);
    const activeEngine = await start(hasDefault ? alpha : workspace);
    expect(pool).not.toBeNull();
    await vi.waitFor(() => expect(pool!.ready).toBe(true), { timeout: 15000 });
    const handler = activeEngine.getToolHandler();
    // Drain catch-up before comparing the worker and in-process paths.
    await handler.execute('codegraph_status', { projectPath: alpha });
    const session = new ExploreSessionState();
    const calls = Array.from({ length: 6 }, (_, i) => {
      const projectPath = i % 2 ? beta : alpha;
      const query = i % 2 ? 'betaSymbol' : 'alphaSymbol';
      return handler.execute('codegraph_explore', { projectPath, query }, session);
    });
    const results = await Promise.all(calls);
    // Explicit projects pass an asynchronous catch-up gate before dispatch.
    // Check pool growth once the calls have actually reached the workers.
    expect(pool!.liveWorkers).toBe(2);
    for (const [i, result] of results.entries()) {
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain(i % 2 ? 'betaSymbol' : 'alphaSymbol');
      expect(result.content[0].text).not.toContain(i % 2 ? 'alphaSymbol' : 'betaSymbol');
      expect(result).not.toHaveProperty(EXPLORE_EMISSION_KEY);
    }
    expect(session.callCount(alpha)).toBe(3);
    expect(session.callCount(beta)).toBe(3);
    const args = { projectPath: beta, query: 'betaSymbol' };
    const pooled = await handler.execute('codegraph_explore', args);
    handler.setQueryPool(null);
    expect(await handler.execute('codegraph_explore', args)).toEqual(pooled);
    handler.setQueryPool(pool);
    if (!hasDefault) {
      const missing = await handler.execute('codegraph_explore', { query: 'alphaSymbol' });
      expect(missing.isError).toBeFalsy();
      expect(missing.content[0].text).toContain(workspace);
      expect(missing.content[0].text).toContain('No CodeGraph project');
      // A default index can appear after rootless workers are already warm.
      await indexProject('workspace', 'lateSymbol');
      activeEngine.retryInitializeSync(workspace);
      const late = await handler.execute('codegraph_explore', { query: 'lateSymbol' });
      expect(late.isError).toBeFalsy();
      expect(late.content[0].text).toContain('lateSymbol');
    }
  }, 30000);

  it('retires real failed-open workers and recovers on a valid SQLite index (#1357)', async () => {
    const alpha = await indexProject('alpha', 'alphaSymbol');
    const workers: Worker[] = [];
    const exits: Promise<unknown>[] = [];
    pool = new QueryPool({
      root: alpha, size: 1,
      createWorker: () => {
        const worker = new Worker(path.resolve(__dirname, '../dist/mcp/query-worker.js'), {
          workerData: { root: workers.length === 0 ? tempDir : alpha },
        });
        workers.push(worker);
        exits.push(new Promise((resolve) => worker.once('exit', resolve)));
        return worker;
      },
    });
    try {
      const result = await pool.run('codegraph_search', { query: 'alphaSymbol' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('alphaSymbol');
      expect(workers).toHaveLength(2);
      await exits[0];
      expect(workers[0].threadId).toBe(-1);
      expect(pool.healthy).toBe(true);
    } finally {
      await pool.destroy();
      await Promise.all(exits);
    }
  }, 30000);

  it('a real worker reads without repairing: the search triggers a bulk load dropped stay dropped (#3286)', async () => {
    const alpha = await indexProject('alpha', 'alphaSymbol');
    const beta = await indexProject('beta', 'betaSymbol');
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const triggers = (root: string): number => {
      const db = new DatabaseSync(path.join(root, '.codegraph', 'codegraph.db'), { readOnly: true });
      try {
        return Number((db.prepare(`SELECT count(*) AS c FROM sqlite_master WHERE type = 'trigger' AND name IN ('nodes_ai','nodes_ad','nodes_au')`).get() as { c: number }).c);
      } finally { db.close(); }
    };
    // As the index stands while its writer is inside a bulk load: the per-row
    // search triggers are dropped until the load ends. A writable open takes
    // that for a crash and rebuilds the search table to put them back.
    for (const root of [alpha, beta]) {
      expect(triggers(root)).toBe(3);
      const db = new DatabaseSync(path.join(root, '.codegraph', 'codegraph.db'));
      try { db.exec('DROP TRIGGER nodes_ai; DROP TRIGGER nodes_ad; DROP TRIGGER nodes_au;'); } finally { db.close(); }
      expect(triggers(root)).toBe(0);
    }
    const exits: Promise<unknown>[] = [];
    pool = new QueryPool({
      root: alpha, size: 1,
      createWorker: () => {
        const worker = new Worker(path.resolve(__dirname, '../dist/mcp/query-worker.js'), { workerData: { root: alpha } });
        exits.push(new Promise((resolve) => worker.once('exit', resolve)));
        return worker;
      },
    });
    try {
      // The project the worker opens as it starts, and one it reaches through projectPath.
      for (const [projectPath, symbol] of [[alpha, 'alphaSymbol'], [beta, 'betaSymbol']] as const) {
        const result = await pool.run('codegraph_search', { projectPath, query: symbol });
        expect(result.isError).toBeFalsy();
        expect(result.content[0].text).toContain(symbol);
        const explored = await pool.run('codegraph_explore', { projectPath, query: symbol });
        expect(explored.isError).toBeFalsy();
        expect(explored.content[0].text).toContain(symbol);
      }
      expect([triggers(alpha), triggers(beta)]).toEqual([0, 0]);
    } finally {
      await pool.destroy();
      await Promise.all(exits);
    }
    // The writer still repairs it, as it always did: the next writable open.
    BuiltGraph.openSync(alpha).close();
    expect(triggers(alpha)).toBe(3);
  }, 30000);

  it('retires an idle real worker that exits by itself with code 0', async () => {
    const alpha = await indexProject('alpha', 'alphaSymbol');
    const terminated: boolean[] = [];
    const exits: Promise<number>[] = [];
    pool = new QueryPool({
      root: alpha, size: 1, idleShrinkMs: 50, idleKeepBytes: 0,
      createWorker: () => {
        const worker = new Worker(path.resolve(__dirname, '../dist/mcp/query-worker.js'), { workerData: { root: alpha } });
        const i = terminated.push(false) - 1;
        const terminate = worker.terminate.bind(worker);
        worker.terminate = () => {
          terminated[i] = true;
          return terminate();
        };
        exits.push(new Promise((resolve) => worker.once('exit', resolve)));
        return worker;
      },
    });
    const result = await pool.run('codegraph_search', { query: 'alphaSymbol' });
    expect(result.isError).toBeFalsy();
    expect(await exits[0]).toBe(0);
    expect(terminated[0]).toBe(false);
    expect(exits).toHaveLength(2); // a fresh worker replaced it
  }, 30000);

  it('keeps a real worker through idle: it trims, stays up, and answers the next call', async () => {
    const alpha = await indexProject('alpha', 'alphaSymbol');
    const started: Worker[] = [];
    const held: number[] = [];
    let released = 0;
    // The real worker script, with its handler's release reported on the way through.
    const script = `
      const { parentPort } = require('worker_threads');
      const { ToolHandler } = require(${JSON.stringify(path.resolve(__dirname, '../dist/mcp/tools.js'))});
      const release = ToolHandler.prototype.releaseIdleMemory;
      ToolHandler.prototype.releaseIdleMemory = function () {
        parentPort.postMessage({ type: 'released' });
        return release.call(this);
      };
      require(${JSON.stringify(path.resolve(__dirname, '../dist/mcp/query-worker.js'))});
    `;
    pool = new QueryPool({
      root: alpha, size: 2, idleShrinkMs: 50,
      createWorker: () => {
        const worker = new Worker(script, { eval: true, workerData: { root: alpha } });
        worker.on('message', (m: { type?: string; heldBytes?: number }) => {
          if (m?.type === 'trimmed') held.push(m.heldBytes!);
          if (m?.type === 'released') released++;
        });
        started.push(worker);
        return worker;
      },
    });
    const first = await pool.run('codegraph_explore', { query: 'alphaSymbol' });
    expect(first.content[0].text).toContain('alphaSymbol');
    await vi.waitFor(() => expect(held).toHaveLength(1), { timeout: 15000 });
    expect(released).toBe(1);
    expect(held[0]).toBeGreaterThan(0);
    expect(held[0]).toBeLessThan(256 * 1024 * 1024);

    const after = await pool.run('codegraph_explore', { query: 'alphaSymbol' });
    expect(after).toEqual(first);
    expect(started).toHaveLength(1);
    expect(started[0]!.threadId).toBeGreaterThan(0); // -1 once a worker has exited
  }, 30000);

  it('a kept worker closes all but the last project it used, and goes on answering', async () => {
    const alpha = await indexProject('alpha', 'alphaSymbol');
    const beta = await indexProject('beta', 'betaSymbol');
    const gamma = await indexProject('gamma', 'gammaSymbol');
    const cg = BuiltGraph.openSync(alpha);
    const handler = new BuiltHandler(cg);
    try {
      await handler.executeReadTool('codegraph_search', { projectPath: beta, query: 'betaSymbol' });
      await handler.executeReadTool('codegraph_search', { projectPath: gamma, query: 'gammaSymbol' });
      const open = (handler as unknown as { projectCache: Map<string, CodeGraph> }).projectCache;
      const betaGraph = [...open.values()][0]!;
      expect(open.size).toBe(2);

      handler.releaseIdleMemory();

      expect([...open.keys()]).toEqual([gamma]);
      expect(() => betaGraph.searchNodes('betaSymbol')).toThrow();
      for (const [projectPath, symbol] of [[gamma, 'gammaSymbol'], [alpha, 'alphaSymbol'], [beta, 'betaSymbol']]) {
        const result = await handler.executeReadTool('codegraph_search', { projectPath, query: symbol });
        expect(result.content[0].text).toContain(symbol);
      }
    } finally {
      await handler.closeAll();
      cg.close();
    }
  }, 30000);

  it('never terminates a real worker before it has started', async () => {
    const alpha = await indexProject('alpha', 'alphaSymbol');
    const startedWhenEnded: boolean[] = [];
    pool = new QueryPool({
      root: alpha, size: 1,
      createWorker: () => {
        const worker = new Worker(path.resolve(__dirname, '../dist/mcp/query-worker.js'), { workerData: { root: alpha } });
        let started = false;
        worker.on('message', (m: { type?: string }) => { if (m?.type === 'ready') started = true; });
        const terminate = worker.terminate.bind(worker);
        worker.terminate = () => {
          startedWhenEnded.push(started);
          return terminate();
        };
        return worker;
      },
    });
    await pool.destroy(); // its eager worker is still loading
    expect(startedWhenEnded).toEqual([true]);
  }, 30000);

  it('engine stop waits for the query pool to shut down', async () => {
    const alpha = await indexProject('alpha', 'alphaSymbol');
    const activeEngine = await start(alpha);
    expect(pool).not.toBeNull();
    const realPool = pool!;
    let release!: () => void;
    const destroy = vi.spyOn(realPool, 'destroy').mockReturnValue(new Promise<void>((r) => { release = r; }));
    try {
      let stopped = false;
      const stopping = activeEngine.stop().then(() => { stopped = true; });
      // Everything else stop() closes is done well inside this; only the pool is held.
      await Promise.race([stopping, sleep(1_500)]);
      expect(stopped).toBe(false);
      release();
      await stopping;
      expect(stopped).toBe(true);
    } finally {
      release();
      destroy.mockRestore();
      await realPool.destroy();
    }
  }, 30000);

  it('honors size=0 for projectPath-only sessions', async () => {
    const alpha = await indexProject('alpha', 'alphaSymbol');
    const workspace = path.join(tempDir, 'workspace');
    fs.mkdirSync(workspace);
    vi.stubEnv('CODEGRAPH_QUERY_POOL_SIZE', '0');
    const activeEngine = await start(workspace);
    expect(pool).toBeNull();
    const result = await activeEngine.getToolHandler().execute('codegraph_explore', {
      projectPath: alpha, query: 'alphaSymbol',
    });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('alphaSymbol');
  }, 30000);

  it('stops real workers and settles queued calls on engine teardown', async () => {
    const alpha = await indexProject('alpha', 'alphaSymbol');
    const activeEngine = await start(alpha);
    expect(pool).not.toBeNull();
    const calls = Array.from({ length: 6 }, () => pool!.run('codegraph_explore', { query: 'alphaSymbol' }));
    const workers = (pool as unknown as { workers: Set<import('worker_threads').Worker> }).workers;
    const exits = [...workers].map((worker) => new Promise<void>((resolve) => worker.once('exit', () => resolve())));
    activeEngine.stop();
    const results = await Promise.all(calls);
    await Promise.all(exits);
    expect(results.every((r) => r.content[0].text.includes('shutting down'))).toBe(true);
    expect(pool!.liveWorkers).toBe(0);
    expect(pool!.healthy).toBe(false);
    await activeEngine.ensureInitialized(alpha);
    expect((activeEngine as unknown as { queryPool: QueryPool | null }).queryPool).toBeNull();
  }, 30000);
});
