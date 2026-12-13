/**
 * The self-hosted telemetry services — `telemetry-worker/` (ingest + nightly rollup)
 * and `telemetry-dashboard/` (the read API) — run against the checked-in D1
 * migrations in an in-memory node:sqlite database (#2333).
 *
 * D1 is SQLite, so every statement here is the SQL production runs. The one stand-in
 * is a thin adapter giving node:sqlite D1's prepare/bind/first/all/run/batch shape,
 * with `batch()` as one transaction the way D1 runs it. No wrangler, no workerd, no
 * network: the end-to-end versions of these checks are the packages' own smoke
 * suites (`npm run smoke`, `smoke:rollup`, `smoke:cutover`, `smoke:api`), which boot
 * `wrangler dev`.
 *
 *   npx vitest run __tests__/telemetry-services.test.ts
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import worker from '../telemetry-worker/src/index';
import {
  COUNTS_AS_USER_SQL,
  installedDayOf,
  installedDaySql,
  Lane,
  machineIdRanges,
  pacing,
  rollupDay,
  runScheduled,
  utcDay,
  ROLLUP_LOOKBACK_DAYS,
  type InstallProof,
} from '../telemetry-worker/src/rollup';
import { COUNTS_AS_USER_SQL as DASHBOARD_COUNTS_AS_USER_SQL, handleApi } from '../telemetry-dashboard/src/api';

let nodeSqlite: typeof import('node:sqlite') | null = null;
try {
  nodeSqlite = require('node:sqlite') as typeof import('node:sqlite');
} catch {
  /* Node < 22.5 — skipped below */
}

const MIGRATIONS = path.join(__dirname, '..', 'telemetry-worker', 'migrations');
const MINUTE = 60_000;
/** Cloudflare ends a Cron Trigger invocation after 15 minutes of wall-clock time. */
const CRON_LIMIT_MS = 15 * MINUTE;

type Row = Record<string, unknown>;

// ---------------------------------------------------------------------------
// D1 over node:sqlite
// ---------------------------------------------------------------------------

/** Binds integral numbers as INTEGER, as D1 does (node:sqlite would bind them as REAL). */
const bindable = (v: unknown): unknown => (typeof v === 'number' && Number.isInteger(v) ? BigInt(v) : v);

/** Expand D1's numbered placeholders for Node versions that treat `?1` as a named binding. */
function sqliteBindings(sql: string, params: unknown[]): { sql: string; params: unknown[] } {
  const values: unknown[] = [];
  let highest = 0;
  // Ignore quoted strings/identifiers and comments: their question marks are text.
  const tokens = /'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|--[^\r\n]*|\/\*[\s\S]*?\*\/|\?(\d*)/g;
  const expanded = sql.replace(tokens, (token, digits: string | undefined) => {
    if (!token.startsWith('?')) return token;
    const index = digits ? Number(digits) : highest + 1;
    if (!Number.isSafeInteger(index) || index < 1) throw new Error(`invalid SQLite parameter ${token}`);
    highest = Math.max(highest, index);
    values.push(index <= params.length ? params[index - 1] : null);
    return '?';
  });
  if (params.length > highest) throw new Error('too many SQLite parameters');
  return { sql: expanded, params: values };
}

class SqliteD1Statement {
  constructor(
    private readonly d1: SqliteD1,
    readonly sql: string,
    private readonly params: unknown[] = [],
  ) {}

  bind(...params: unknown[]): SqliteD1Statement {
    return new SqliteD1Statement(this.d1, this.sql, params);
  }

  execute(): { success: true; results: Row[]; meta: { changes: number; duration: number } } {
    this.d1.onStatement?.(this.sql);
    const bound = sqliteBindings(this.sql, this.params.map(bindable));
    const stmt = this.d1.db.prepare(bound.sql);
    const params = bound.params as never[];
    if (/^\s*(SELECT|WITH)\b/i.test(this.sql)) {
      return { success: true, results: stmt.all(...params) as Row[], meta: { changes: 0, duration: this.d1.statementMs } };
    }
    const info = stmt.run(...params);
    return { success: true, results: [], meta: { changes: Number(info.changes), duration: this.d1.statementMs } };
  }

  async first<T>(): Promise<T | null> {
    return (this.execute().results[0] as T | undefined) ?? null;
  }

  async all(): Promise<ReturnType<SqliteD1Statement['execute']>> {
    return this.execute();
  }

  async run(): Promise<ReturnType<SqliteD1Statement['execute']>> {
    return this.execute();
  }
}

class SqliteD1 {
  /** Runs before every statement — the cron tests use it to model elapsed wall-clock time. */
  onStatement: ((sql: string) => void) | null = null;
  /** Runs before every round trip, and may throw what D1 would: a refusal, an outage. */
  onBatch: ((statements: readonly SqliteD1Statement[]) => void) | null = null;
  /** The database time each statement reports (`meta.duration`), which the cron paces itself by. */
  statementMs = 0;
  /** Round trips made. */
  batches = 0;

  constructor(readonly db: import('node:sqlite').DatabaseSync) {}

  prepare(sql: string): SqliteD1Statement {
    return new SqliteD1Statement(this, sql);
  }

  async batch(statements: SqliteD1Statement[]): Promise<ReturnType<SqliteD1Statement['execute']>[]> {
    this.batches++;
    this.onBatch?.(statements);
    this.db.exec('BEGIN');
    try {
      const results = statements.map((s) => s.execute());
      this.db.exec('COMMIT');
      return results;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

describe.skipIf(!nodeSqlite)('telemetry services against the D1 schema (#2333)', () => {
  let db: import('node:sqlite').DatabaseSync;
  let d1: SqliteD1;
  let env: never;
  let logged: Row[];
  let pauses: number[];
  let realSleep: typeof pacing.sleep;

  const at = (iso: string): void => {
    vi.setSystemTime(new Date(iso));
  };

  const one = (sql: string, ...params: unknown[]): Row | undefined => {
    const bound = sqliteBindings(sql, params.map(bindable));
    return db.prepare(bound.sql).get(...(bound.params as never[])) as Row | undefined;
  };

  /** Run a numbered fixture statement using the same bindings as the D1 adapter. */
  const numbered = (sql: string): { run: (...params: unknown[]) => unknown } => ({
    run: (...params) => {
      const bound = sqliteBindings(sql, params.map(bindable));
      return db.prepare(bound.sql).run(...(bound.params as never[]));
    },
  });

  /** POST /v1/events the way a client does, then wait for the off-response-path write. */
  async function post(machineId: string, events: Row[], envelope: Row = {}): Promise<number> {
    const body = JSON.stringify({
      machine_id: machineId,
      codegraph_version: '1.6.2',
      os: 'linux',
      arch: 'x64',
      node_major: 22,
      ci: false,
      schema_version: 2,
      ...envelope,
      events,
    });
    const pending: Promise<unknown>[] = [];
    const request = new Request('https://telemetry.test/v1/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
      body,
    });
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => {} };
    const response = await worker.fetch(request as never, env, ctx as never);
    await Promise.all(pending);
    return response.status;
  }

  /** GET one dashboard endpoint, as the signed-in page does. */
  async function api(pathAndQuery: string): Promise<Row> {
    const result = await handleApi(env, new URL(`https://stats.test${pathAndQuery}`));
    expect(result.status ?? 200).toBe(200);
    return result.body as Row;
  }

  /**
   * One cron invocation at `iso`. `chunkMs` is the wall-clock time each legacy-usage
   * fold chunk is charged; a statement that starts after Cloudflare's 15-minute limit
   * throws, the way the runtime ends the invocation there.
   */
  async function nightly(iso: string, chunkMs = 0): Promise<{ latestStartMs: number; summary: Row | undefined }> {
    at(iso);
    const started = Date.now();
    let latestStartMs = 0;
    d1.onStatement = (sql) => {
      const elapsed = Date.now() - started;
      if (elapsed > CRON_LIMIT_MS) {
        throw new Error(`statement started ${elapsed / MINUTE} min into the cron run — past the 15-minute limit`);
      }
      latestStartMs = Math.max(latestStartMs, elapsed);
      if (/INSERT INTO usage_daily/.test(sql) && /FROM events/.test(sql)) vi.setSystemTime(Date.now() + chunkMs);
    };
    const before = logged.length;
    try {
      await runScheduled(env, Date.parse(iso));
    } finally {
      d1.onStatement = null;
    }
    const summary = logged.slice(before).find((line) => line.msg === 'rollup run');
    return { latestStartMs, summary };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    db = new nodeSqlite!.DatabaseSync(':memory:');
    for (const file of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
      db.exec(fs.readFileSync(path.join(MIGRATIONS, file), 'utf8'));
    }
    d1 = new SqliteD1(db);
    env = {
      DB: d1,
      RETENTION_DAYS: 90,
      MACHINE_RATE_LIMITER: { limit: async () => ({ success: true }) },
      ADMIN_RATE_LIMITER: { limit: async () => ({ success: true }) },
    } as never;
    logged = [];
    const capture = (line: unknown): void => {
      try {
        logged.push(JSON.parse(String(line)) as Row);
      } catch {
        /* not one of the worker's JSON lines */
      }
    };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    // The cron rests after every round trip and waits out a refusal. Here a pause
    // moves the clock and takes no time, and the pauses are kept to be counted.
    pauses = [];
    realSleep = pacing.sleep;
    pacing.sleep = async (ms: number): Promise<void> => {
      pauses.push(ms);
      vi.setSystemTime(Date.now() + ms);
    };
  });

  afterEach(() => {
    pacing.sleep = realSleep;
    vi.restoreAllMocks();
    vi.useRealTimers();
    db.close();
  });

  describe('D1 adapter parameter binding', () => {
    it('binds numbered parameters by index even when reused or reordered', async () => {
      const result = await d1.prepare('SELECT ?2 AS second, ?1 AS first, ?2 AS again').bind(11, 22).all();
      expect(result.results).toEqual([{ second: 22, first: 11, again: 22 }]);
    });

    it('leaves placeholder-like text in strings and comments alone', async () => {
      const sql = "SELECT 'it''s ?9' AS literal, ?1 AS \"v?2\" /* ?7 */ -- ?8\n";
      const result = await d1.prepare(sql).bind(7).all();
      expect(result.results).toEqual([{ literal: "it's ?9", 'v?2': 7 }]);
    });

    it('binds anonymous parameters and mixed parameters by SQLite index', async () => {
      const result = await d1.prepare('SELECT ?2 AS second, ? AS third, ?1 AS first').bind(11, 22, 33).all();
      expect(result.results).toEqual([{ second: 22, third: 33, first: 11 }]);
      const anonymous = await d1.prepare('SELECT ? AS first, ? AS second').bind(11, 22).all();
      expect(anonymous.results).toEqual([{ first: 11, second: 22 }]);
    });

    it('uses the same numbered bindings for writes', async () => {
      await d1.prepare('CREATE TEMP TABLE binding_test (first INTEGER, second INTEGER)').run();
      await d1.prepare('INSERT INTO binding_test VALUES (?2, ?1)').bind(11, 22).run();
      const rows = await d1.prepare('SELECT first, second FROM binding_test').all();
      expect(rows.results).toEqual([{ first: 22, second: 11 }]);
    });
  });

  const M1 = '00000000-0000-4000-8000-000000000001';
  const M2 = '00000000-0000-4000-8000-000000000002';
  const M3 = '00000000-0000-4000-8000-000000000003';
  const install = (ts: string): Row => ({ event: 'install', ts, props: { scope: 'local', kind: 'fresh' } });
  const index = (ts: string): Row => ({ event: 'index', ts, props: { languages: ['typescript'] } });
  const usage = (day: string, count: number): Row => ({
    event: 'usage_rollup',
    ts: `${day}T12:00:00.000Z`,
    props: { kind: 'mcp_tool', name: 'codegraph_explore', count, client_name: 'Claude Code' },
  });

  // -------------------------------------------------------------------------
  // 1. Activation counts an index run that uploads late
  // -------------------------------------------------------------------------

  describe('a late index upload', () => {
    it('counts toward activation even when it arrives after the nightly run stopped revisiting its day', async () => {
      // Sep 25: the machine installs. Its index run fails to upload and stays in the
      // client's queue, keeping its original timestamp.
      at('2026-09-25T15:00:00Z');
      expect(await post(M1, [install('2026-09-25T14:00:00Z')])).toBe(204);
      await nightly('2026-09-26T00:30:00Z');

      // Oct 3: the queued index run finally goes out — eight days late, inside the
      // 30 days ingest accepts, but long past the three days each nightly run re-rolls.
      at('2026-10-03T10:00:00Z');
      expect(await post(M1, [index('2026-09-25T14:05:00Z')])).toBe(204);
      // Someone else's activity, so the rollup's coverage moves past the cohort's window.
      expect(await post(M2, [install('2026-10-03T09:00:00Z')])).toBe(204);
      await nightly('2026-10-04T00:30:00Z');

      at('2026-10-04T08:00:00Z');
      const funnel = await api('/api/activation?from=2026-09-25&to=2026-09-25&window=7');
      expect(funnel).toMatchObject({ installs: 1, activated: 1, dropped: 0, covered_through: '2026-10-03' });
      expect(one('SELECT first_day, first_index_day FROM machine_first_seen WHERE machine_id = ?', M1)).toEqual({
        first_day: '2026-09-25',
        first_index_day: '2026-09-25',
      });
    });

    it('is applied as it is stored, and only ever moves the first index day earlier', async () => {
      const firstSeen = (machineId: string): Row | undefined =>
        one('SELECT first_day, first_index_day FROM machine_first_seen WHERE machine_id = ?', machineId);

      at('2026-10-03T10:00:00Z');
      // A batch without an index run says nothing about indexing.
      expect(await post(M1, [install('2026-10-02T10:00:00Z')])).toBe(204);
      expect(await post(M1, [usage('2026-10-01', 4)])).toBe(204);
      expect(firstSeen(M1)).toEqual({ first_day: '2026-10-01', first_index_day: null });

      // The earliest index run in a batch wins, with no rollup involved.
      expect(await post(M1, [index('2026-10-03T09:00:00Z'), index('2026-10-02T11:00:00Z')])).toBe(204);
      expect(firstSeen(M1)).toEqual({ first_day: '2026-10-01', first_index_day: '2026-10-02' });

      // A later index run leaves it alone; a backdated one lowers it, and first_day with it.
      expect(await post(M1, [index('2026-10-03T09:30:00Z')])).toBe(204);
      expect(firstSeen(M1)).toEqual({ first_day: '2026-10-01', first_index_day: '2026-10-02' });
      expect(await post(M1, [index('2026-09-20T08:00:00Z')])).toBe(204);
      expect(firstSeen(M1)).toEqual({ first_day: '2026-09-20', first_index_day: '2026-09-20' });

      // A machine whose very first batch carries an index run.
      expect(await post(M2, [install('2026-10-03T08:00:00Z'), index('2026-10-03T08:01:00Z')])).toBe(204);
      expect(firstSeen(M2)).toEqual({ first_day: '2026-10-03', first_index_day: '2026-10-03' });

      // The nightly rollup agrees with what ingest already wrote.
      await nightly('2026-10-04T00:30:00Z');
      expect(firstSeen(M1)).toEqual({ first_day: '2026-09-20', first_index_day: '2026-09-20' });
      expect(firstSeen(M2)).toEqual({ first_day: '2026-10-03', first_index_day: '2026-10-03' });
    });
  });

  // -------------------------------------------------------------------------
  // 2. Usage-only days are not a stalled ingest
  // -------------------------------------------------------------------------

  describe('the stalled-ingest flag', () => {
    it('counts usage counters as ingest that is still storing', async () => {
      // The last lifecycle event is Sep 25; after that only usage counters arrive.
      at('2026-09-25T15:00:00Z');
      expect(await post(M1, [install('2026-09-25T14:00:00Z')])).toBe(204);
      // Clients upload a day's counters only once it is over: Oct 3's arrive on Oct 4.
      at('2026-10-04T06:00:00Z');
      expect(await post(M2, [usage('2026-10-03', 12)])).toBe(204);

      at('2026-10-04T08:00:00Z');
      const meta = await api('/api/meta');
      expect(meta).toMatchObject({ latest_raw_day: '2026-09-25', latest_ingest_day: '2026-10-03', ingest_stalled: false });

      // Just past midnight nobody has sent Oct 4's counters yet; that is not a stall.
      at('2026-10-05T00:10:00Z');
      expect(await api('/api/meta')).toMatchObject({ ingest_stalled: false });

      // A whole day later with nothing stored at all, it is — and the banner date is
      // the last day anything was stored, not the last lifecycle event.
      at('2026-10-06T08:00:00Z');
      expect(await api('/api/meta')).toMatchObject({ latest_ingest_day: '2026-10-03', ingest_stalled: true });
    });

    it('still reports a stall when nothing at all has arrived, and not on an empty database', async () => {
      at('2026-10-04T08:00:00Z');
      expect(await api('/api/meta')).toMatchObject({ latest_ingest_day: null, ingest_stalled: false });

      at('2026-09-25T15:00:00Z');
      expect(await post(M1, [install('2026-09-25T14:00:00Z')])).toBe(204);
      at('2026-10-04T08:00:00Z');
      expect(await api('/api/meta')).toMatchObject({ latest_ingest_day: '2026-09-25', ingest_stalled: true });

      // A lifecycle event from yesterday is fresh, as before.
      expect(await post(M1, [index('2026-10-03T22:00:00Z')])).toBe(204);
      expect(await api('/api/meta')).toMatchObject({ latest_ingest_day: '2026-10-03', ingest_stalled: false });
    });
  });

  // -------------------------------------------------------------------------
  // 3. A long catch-up stays inside the cron's wall-clock limit, and the purge runs
  // -------------------------------------------------------------------------

  describe('the nightly run under a catch-up backlog', () => {
    /** The rollup folds legacy usage rows 50,000 per transaction (rollup.ts, LEGACY_CHUNK_ROWS). */
    const CHUNK_ROWS = 50_000;
    /**
     * Each fold chunk is charged 4 minutes, so a backlog of legacy-heavy days costs
     * several minutes apiece, as it did in production. The six missed days below hold
     * seven chunks: 28 minutes of folding, against a 15-minute limit.
     */
    const CHUNK_MS = 4 * MINUTE;
    const NIGHT_1 = '2026-10-05T00:30:00Z';
    /**
     * Missed days, newest first — the order catch-up takes them in. Sep 18 needs two
     * chunks. All are older than the week each night rolls up again, and none is the
     * day a night comes back to at two weeks or at 31 days.
     */
    const MISSED = ['2026-09-20', '2026-09-19', '2026-09-18', '2026-09-17', '2026-09-16', '2026-09-15'];
    const LEGACY_ROWS: Record<string, number> = Object.fromEntries(
      MISSED.map((day) => [day, day === '2026-09-18' ? CHUNK_ROWS + 3 : 3]),
    );
    const PAST_WINDOW = '2026-06-01';

    /** Legacy rows as they were stored before migrations/0003: one `events` row per upload, count 1. */
    function seedLegacyDay(day: string, rows: number): void {
      numbered(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
         INSERT INTO events (received_at, ts, day, event, machine_id, codegraph_version, os, arch,
                             node_major, ci, schema_version, props)
         SELECT ?2 || 'T13:00:00.000Z', ?2 || 'T12:00:00.000Z', ?2, 'usage_rollup',
                '00000000-0000-4000-8000-00000000010' || ((i - 1) % 5), '1.5.0', 'linux', 'x64', 22, 0, 1,
                '{"kind":"mcp_tool","name":"codegraph_explore","count":1,"error_count":0,"client_name":"Claude Code"}'
           FROM n`,
      ).run(BigInt(rows), day);
      for (let m = 0; m < Math.min(rows, 5); m++) {
        const machine = `00000000-0000-4000-8000-00000000010${m}`;
        db.prepare('INSERT INTO machine_days (machine_id, day, prod) VALUES (?, ?, 1)').run(machine, day);
        db.prepare(
          `INSERT INTO machine_first_seen (machine_id, first_day) VALUES (?, ?)
             ON CONFLICT (machine_id) DO UPDATE SET first_day = min(first_day, excluded.first_day)`,
        ).run(machine, day);
      }
    }

    /** Where each seeded usage count sits right now, and whether the day has been rolled up. */
    function ledger(day: string) {
      const folded = Number(one('SELECT coalesce(sum(count), 0) AS n FROM usage_daily WHERE day = ?', day)?.n);
      const unfolded = Number(
        one(
          `SELECT coalesce(sum(json_extract(props, '$.count')), 0) AS n FROM events
            WHERE day = ? AND event = 'usage_rollup'`,
          day,
        )?.n,
      );
      const rolledUsage = one(`SELECT count FROM daily_event_counts WHERE day = ? AND event = 'usage_rollup'`, day);
      const rolledUp = one('SELECT machines FROM daily_machines WHERE day = ?', day) !== undefined;
      return { folded, unfolded, rolledUsage: rolledUsage ? Number(rolledUsage.count) : null, rolledUp };
    }

    function expectConsistent(): void {
      for (const day of MISSED) {
        const l = ledger(day);
        // Nothing lost and nothing counted twice, however far the fold got.
        expect(l.folded + l.unfolded, day).toBe(LEGACY_ROWS[day]);
        if (l.rolledUp) {
          expect(l, day).toMatchObject({ unfolded: 0, rolledUsage: LEGACY_ROWS[day] });
        } else {
          // A day whose fold did not finish gets no rollup at all, so it stays "missed".
          expect(l.rolledUsage, day).toBeNull();
        }
      }
    }

    beforeEach(() => {
      for (const day of MISSED) seedLegacyDay(day, LEGACY_ROWS[day]!);
      // Past the 90-day window: the purge must take these.
      numbered(
        `INSERT INTO events (received_at, ts, day, event, machine_id, props)
         VALUES ('2026-06-01T10:00:00.000Z', NULL, ?1, 'install', ?2, '{}')`,
      ).run(PAST_WINDOW, M3);
      db.prepare(
        `INSERT INTO usage_daily (day, machine_id, kind, name, count) VALUES (?, ?, 'cli_command', 'index', 2)`,
      ).run(PAST_WINDOW, M3);
    });

    it('purges on schedule, stops before the limit, and resumes the backlog the next nights', async () => {
      // Three of the days the run re-rolls every night have ordinary, current traffic.
      at('2026-10-04T12:00:00Z');
      expect(await post(M1, [install('2026-10-04T11:00:00Z'), usage('2026-10-03', 5)])).toBe(204);
      expect(await post(M2, [index('2026-10-02T11:00:00Z')])).toBe(204);

      const first = await nightly(NIGHT_1, CHUNK_MS);
      expect(first.latestStartMs).toBeLessThanOrEqual(CRON_LIMIT_MS);
      // The purge ran, and the summary line was written.
      expect(one('SELECT count(*) AS n FROM events WHERE day < ?', '2026-07-07')?.n).toBe(0);
      expect(one('SELECT count(*) AS n FROM usage_daily WHERE day < ?', '2026-07-07')?.n).toBe(0);
      expect(first.summary).toMatchObject({ purged: 1, usage_purged: 1, failed: 0 });
      // Tonight's regular days were rolled up first.
      for (const day of ['2026-10-04', '2026-10-03', '2026-10-02']) {
        expect(one('SELECT machines FROM daily_machines WHERE day = ?', day), day).toEqual({ machines: 1 });
      }
      // The backlog did not fit: Sep 18 was left part-folded and un-rolled, the rest untouched.
      expect(ledger('2026-09-18')).toMatchObject({ folded: CHUNK_ROWS, unfolded: 3, rolledUp: false });
      expect(MISSED.filter((day) => !ledger(day).rolledUp)).toEqual(MISSED.slice(2));
      expect(first.summary).toMatchObject({ caught_up: 2, deferred: 4 });
      expectConsistent();

      // The next nights pick up exactly where this one stopped.
      let nights = 1;
      for (let day = 6; MISSED.some((d) => !ledger(d).rolledUp) && nights < 5; day++, nights++) {
        const night = await nightly(`2026-10-0${day}T00:30:00Z`, CHUNK_MS);
        expect(night.latestStartMs).toBeLessThanOrEqual(CRON_LIMIT_MS);
        expect(night.summary).toMatchObject({ failed: 0 });
        expectConsistent();
      }
      expect(nights).toBe(3);
      for (const day of MISSED) expect(ledger(day), day).toMatchObject({ unfolded: 0, rolledUp: true });
    });
  });

  // -------------------------------------------------------------------------
  // 4. The run asks little of D1 at a time, and waits out a refusal
  // -------------------------------------------------------------------------
  // From 2026-11-03 no nightly run rolled up a day or reached its purge. D1 runs
  // one query at a time per database and refuses every query of one that has
  // scanned too much in ten seconds; a day's rollup was a single batch of two
  // dozen aggregations, and the run took a refusal as final.

  describe('the hourly run under D1 limits', () => {
    const OVERLOADED = 'D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window';
    /** The days with traffic. */
    const LOOKBACK = ['2026-10-04', '2026-10-03', '2026-10-02'];
    /** The days a run at `iso` rolls up again: yesterday back through the week. */
    const again = (iso: string): string[] =>
      Array.from({ length: ROLLUP_LOOKBACK_DAYS }, (_, i) => utcDay(Date.parse(iso) - (i + 1) * 24 * 60 * MINUTE));
    const AGAIN = again('2026-10-05T00:30:00Z');

    /** A run that may fail: what it logged, and what it threw. */
    async function run(iso: string): Promise<{ summary: Row | undefined; error: Error | null }> {
      at(iso);
      const before = logged.length;
      let error: Error | null = null;
      try {
        await runScheduled(env, Date.parse(iso));
      } catch (err) {
        error = err as Error;
      }
      return { summary: logged.slice(before).find((line) => line.msg === 'rollup run'), error };
    }

    beforeEach(async () => {
      at('2026-10-04T12:00:00Z');
      expect(await post(M1, [install('2026-10-04T11:00:00Z'), index('2026-10-04T11:05:00Z'), usage('2026-10-03', 5)])).toBe(204);
      expect(await post(M2, [index('2026-10-02T11:00:00Z')])).toBe(204);
    });

    it('sends a few statements per round trip and rests after each for twice the time D1 spent', async () => {
      const sizes: number[] = [];
      d1.onBatch = (statements) => void sizes.push(statements.length);
      d1.statementMs = 100;
      const { summary, error } = await run('2026-10-05T00:30:00Z');
      d1.onBatch = null;

      expect(error).toBeNull();
      expect(summary).toMatchObject({ days: AGAIN, failed: 0, retries: 0 });
      // The two dozen statements of a day used to be one batch. (The largest now are
      // the sixteen small index statements that record, for a sixteenth of the machines
      // each, who was installed on a day.)
      expect(Math.max(...sizes)).toBeLessThanOrEqual(16);
      // Every round trip of the run is followed by a pause in proportion to it. (The
      // summary line is written before the run's last write, of its own state.)
      expect(sizes).toHaveLength(Number(summary!.queries) + 1);
      expect(pauses).toHaveLength(sizes.length);
      const spent = sizes.reduce((total, n) => total + n * 100, 0);
      expect(pauses.reduce((total, ms) => total + ms, 0)).toBe(2 * spent);
    });

    it('waits out an overloaded database and finishes the run', async () => {
      let trips = 0;
      let refusals = 0;
      d1.onBatch = () => {
        // Every fifth round trip is refused once.
        if (++trips % 5 === 0) {
          refusals++;
          trips++;
          throw new Error(OVERLOADED);
        }
      };
      const { summary, error } = await run('2026-10-05T00:30:00Z');
      d1.onBatch = null;

      expect(error).toBeNull();
      expect(refusals).toBeGreaterThan(5);
      expect(summary).toMatchObject({ days: AGAIN, failed: 0 });
      // The line is written before the run's last write, which may be refused once too.
      expect(refusals - Number(summary!.retries)).toBeLessThanOrEqual(1);
      // Each refusal was waited out, not hammered.
      expect(pauses.filter((ms) => ms >= 3_000)).toHaveLength(refusals);
      for (const day of LOOKBACK) {
        expect(one('SELECT machines FROM daily_machines WHERE day = ?', day), day).toEqual({ machines: 1 });
      }
      expect(await api('/api/meta')).toMatchObject({ rollup_behind: false, rollup_error: null });
    });

    it('leaves a day it cannot finish as missed, says why on the dashboard, and finishes it the next hour', async () => {
      // One of the day's breakdowns is refused every time it is asked for.
      d1.onBatch = (statements) => {
        if (statements.some((s) => /'client_name'/.test(s.sql))) throw new Error(OVERLOADED);
      };
      const failed = await run('2026-10-05T00:30:00Z');
      d1.onBatch = null;

      expect(failed.error?.message).toMatch(/rollup run incomplete/);
      // Every day of the week is still to come, and the summary says so once each.
      expect(failed.summary).toMatchObject({ days: [], failed: AGAIN.length, days_left: AGAIN.length });
      // Three waits, then the statement is given up on: the run does not sit on it.
      expect(pauses.filter((ms) => ms >= 3_000).length).toBe(3 * AGAIN.length);
      // No day is presented as counted: its markers are written last.
      for (const day of AGAIN) {
        expect(one('SELECT machines FROM daily_machines WHERE day = ?', day), day).toBeUndefined();
        expect(one('SELECT count(*) AS n FROM daily_event_counts WHERE day = ?', day)?.n, day).toBe(0);
      }
      // The purge, the windows and the cohorts still ran: one bad statement costs its day and nothing else.
      expect(failed.summary).toMatchObject({ windows: 4, windows_left: 0, cohorts_complete: true });

      at('2026-10-05T01:00:00Z');
      const during = await api('/api/meta');
      expect(during).toMatchObject({ latest_rollup_day: null });
      expect((during.rollup_error as Row).message).toMatch(/rollup of 2026-10-04: .*overloaded/);

      // The next hour D1 answers again. Nobody ran anything by hand.
      const next = await run('2026-10-05T01:30:00Z');
      expect(next.error).toBeNull();
      expect(next.summary).toMatchObject({ days: AGAIN, failed: 0 });
      expect(await api('/api/meta')).toMatchObject({ latest_rollup_day: '2026-10-04', rollup_behind: false, rollup_error: null });
    });

    it('does the night\'s work once: the next runs find nothing due until yesterday is, six hours on', async () => {
      const first = await run('2026-10-05T00:30:00Z');
      expect(first.summary).toMatchObject({ days: AGAIN, windows: 4, failed: 0 });
      expect(Number(first.summary!.cohorts_recounted)).toBe(61);

      for (const iso of ['2026-10-05T01:30:00Z', '2026-10-05T05:30:00Z']) {
        const idle = await run(iso);
        expect(idle.error).toBeNull();
        expect(idle.summary).toMatchObject({ days: [], rows: 0, caught_up: 0, cohorts_recounted: 0, cohorts_backfilled: 0 });
        expect(Number(idle.summary!.queries)).toBeLessThanOrEqual(8);
      }

      // Six hours on, yesterday alone is rolled up again, and the older days are left.
      const sixHoursOn = await run('2026-10-05T06:30:00Z');
      expect(sixHoursOn.summary).toMatchObject({ days: ['2026-10-04'], cohorts_recounted: 0, failed: 0 });
      expect((await run('2026-10-05T07:30:00Z')).summary).toMatchObject({ days: [] });

      // A new UTC day: its own yesterday, the week before it, and the two later passes.
      at('2026-10-05T12:00:00Z');
      expect(await post(M3, [install('2026-10-05T11:00:00Z')])).toBe(204);
      const nextDay = await run('2026-10-06T00:30:00Z');
      expect(nextDay.summary).toMatchObject({ days: again('2026-10-06T00:30:00Z'), failed: 0 });
    });

    // The client uploads usage for completed days only, so a machine's counters for
    // a day arrive with the first process it runs after that day: the next morning,
    // or Monday for a Friday. A run that came back to a day for three nights and no
    // longer left every day short of its machines, and Fridays by a quarter.
    it('counts the machines of a day that report during the week after it', async () => {
      const FRIDAY = '2026-10-02';
      const usageMachines = (): unknown =>
        one(`SELECT machines FROM daily_dim_counts WHERE day = ? AND dim = 'name' AND event = 'usage_rollup'`, FRIDAY);
      await run('2026-10-05T00:30:00Z');
      expect(one('SELECT machines FROM daily_machines WHERE day = ?', FRIDAY)).toEqual({ machines: 1 });
      expect(usageMachines()).toBeUndefined();

      // A machine used on Friday is next used on Wednesday, and uploads Friday then.
      at('2026-10-07T15:00:00Z');
      expect(await post(M3, [usage(FRIDAY, 4)])).toBe(204);
      const thursday = await run('2026-10-08T00:30:00Z');
      expect(thursday.summary!.days).toContain(FRIDAY);
      expect(one('SELECT machines FROM daily_machines WHERE day = ?', FRIDAY)).toEqual({ machines: 2 });
      // Its breakdowns are counted again with it, not only the day's total.
      expect(usageMachines()).toEqual({ machines: 1 });
    });

    it('rolls up again an older day that has fallen more than a hundredth short of its machines', async () => {
      // A day outside the week, rolled up when 200 machines had reported.
      const DAY = '2026-09-20';
      const seed = (from: number, to: number): void => {
        numbered(
          `WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
           INSERT INTO machine_days (machine_id, day, prod) SELECT printf('00000000-0000-4000-9000-%012d', i), ?3, 1 FROM n`,
        ).run(BigInt(from), BigInt(to), DAY);
      };
      const counted = (): unknown => one('SELECT machines FROM daily_machines WHERE day = ?', DAY);
      seed(1, 200);
      const first = await run('2026-10-05T00:30:00Z');
      expect(first.summary).toMatchObject({ caught_up: 1, short_left: 0 });
      expect(counted()).toEqual({ machines: 200 });

      // Two more report late: a hundredth, which is not worth a rollup.
      seed(201, 202);
      expect((await run('2026-10-06T00:30:00Z')).summary).toMatchObject({ caught_up: 0 });
      expect(counted()).toEqual({ machines: 200 });

      // A third does it.
      seed(203, 203);
      const sizes: number[] = [];
      d1.onBatch = (statements) => void sizes.push(statements.filter((s) => /count\(\*\) AS n FROM machine_days WHERE day = /.test(s.sql)).length);
      const third = await run('2026-10-07T00:30:00Z');
      d1.onBatch = null;
      expect(third.summary).toMatchObject({ caught_up: 1, short_left: 0, failed: 0 });
      expect(counted()).toEqual({ machines: 203 });
      // Found with one small count per day, a few to a round trip, and never one
      // statement over the whole window.
      expect(Math.max(...sizes)).toBeLessThanOrEqual(8);
      expect(sizes.reduce((total, n) => total + n, 0)).toBeGreaterThan(70);

      // Looked for once per UTC day: the next hour does not ask again.
      const reads: string[] = [];
      d1.onStatement = (sql) => void reads.push(sql);
      await run('2026-10-07T01:30:00Z');
      d1.onStatement = null;
      expect(reads.filter((sql) => /FROM machine_days WHERE day = /.test(sql))).toEqual([]);
    });

    it('does not count the windows of a day until its last days have had time to arrive', async () => {
      const windowsOf = (day: string): unknown =>
        one(`SELECT machines, returning_machines FROM window_machines WHERE day = ? AND window_days = 7`, day);
      await run('2026-10-05T00:30:00Z');
      expect(windowsOf('2026-10-04')).toBeUndefined();
      expect(windowsOf('2026-10-01')).toEqual({ machines: 0, returning_machines: 0 });

      // On Monday two machines upload last week's usage: a new one its Friday, and
      // the one that indexed on Friday its Thursday, which makes it a returning machine.
      at('2026-10-05T15:00:00Z');
      expect(await post(M3, [usage('2026-10-02', 2)])).toBe(204);
      expect(await post(M2, [usage('2026-10-01', 1)])).toBe(204);
      // The windows ending Friday are counted on Tuesday, with them in.
      await run('2026-10-06T00:30:00Z');
      expect(windowsOf('2026-10-02')).toEqual({ machines: 2, returning_machines: 1 });
      // And counted again the nights after, while the day is in the week.
      at('2026-10-06T15:00:00Z');
      expect(await post('00000000-0000-4000-8000-000000000007', [usage('2026-10-02', 1)])).toBe(204);
      await run('2026-10-07T00:30:00Z');
      expect(windowsOf('2026-10-02')).toEqual({ machines: 3, returning_machines: 1 });
    });

    // After weeks without a run the days behind the last week take several runs. The
    // newest numbers go first, and the dashboard says that the rest is not in yet: a
    // day not counted draws as a day with nothing on it.
    it('after an outage counts the last week, the windows and the cohorts first, and says what is left', async () => {
      const dayBack = (n: number): string => utcDay(Date.parse('2026-10-05T00:00:00Z') - n * 24 * 60 * MINUTE);
      const machine = (n: number): string => `00000000-0000-4000-a000-${String(n).padStart(12, '0')}`;
      // Sixty active days behind the week, none of them rolled up.
      for (let back = 8; back <= 67; back++) {
        db.prepare('INSERT INTO machine_days (machine_id, day, prod) VALUES (?, ?, 1)').run(machine(back), dayBack(back));
        db.prepare('INSERT INTO machine_first_seen (machine_id, first_day) VALUES (?, ?)').run(machine(back), dayBack(back));
      }
      // A machine installed twenty days back ran its first index ten days later. Both
      // were stored while nothing ran, so only the rows themselves can tell.
      db.prepare('INSERT INTO machine_days (machine_id, day, prod) VALUES (?, ?, 1)').run(machine(20), dayBack(10));
      const stored = numbered(
        `INSERT INTO events (received_at, ts, day, event, machine_id, props)
         VALUES (?1 || 'T10:00:00.000Z', ?1 || 'T09:00:00.000Z', ?1, ?3, ?2, '{}')`,
      );
      stored.run(dayBack(20), machine(20), 'install');
      stored.run(dayBack(10), machine(20), 'index');

      const first = await run('2026-10-05T00:30:00Z');
      expect(first.error).toBeNull();
      // The week, its windows and the cohorts are in after one run.
      expect((first.summary!.days as string[]).slice(0, AGAIN.length)).toEqual(AGAIN);
      expect(first.summary).toMatchObject({ windows: 4, windows_left: 0, cohorts_recounted: 61, failed: 0 });
      // Not every older day is, and the page is told how many are left.
      const left = Number(first.summary!.days_left);
      expect(left).toBeGreaterThan(0);
      expect(left).toBe(Number(first.summary!.short_left));
      expect(Number(first.summary!.caught_up)).toBeGreaterThan(20);
      at('2026-10-05T01:00:00Z');
      const during = await api('/api/meta');
      expect(during).toMatchObject({ rollup_behind: false, rollup_error: null });
      expect((during.rollup_catching_up as Row).days).toBe(left);

      // The next runs take the rest, and nothing is asked of anyone.
      let runs = 1;
      for (let hour = 1; hour <= 6 && (await api('/api/meta')).rollup_catching_up !== null; hour++, runs++) {
        expect((await run(`2026-10-05T0${hour}:30:00Z`)).error).toBeNull();
      }
      expect(runs).toBeLessThanOrEqual(4);
      expect(one('SELECT count(*) AS n FROM daily_machines WHERE day <= ?', dayBack(8))?.n).toBe(60);
      // The cohorts were counted again after the late rollup that moved a first index day.
      await run('2026-10-05T07:30:00Z');
      expect(one(`SELECT machines FROM cohort_activation WHERE first_day = ? AND delay = 10`, dayBack(20))).toEqual({ machines: 1 });
      expect(await api('/api/meta')).toMatchObject({ rollup_catching_up: null });
    });

    it('does not delete a day for a reset it cannot rebuild', async () => {
      const cutoff = '2026-07-07';
      await rollupDay(new Lane(env, Date.now() + 60 * MINUTE), env, '2026-10-04', { cutoff });
      const rowsOf = (day: string): number =>
        Number(one(`SELECT (SELECT count(*) FROM daily_dim_counts WHERE day = ?1) + (SELECT count(*) FROM daily_event_counts WHERE day = ?1) + (SELECT count(*) FROM daily_machines WHERE day = ?1) AS n`, day)?.n);
      const whole = rowsOf('2026-10-04');
      expect(whole).toBeGreaterThan(5);

      // A lane that has run out: the day is handed back untouched, not emptied.
      const closed = await rollupDay(new Lane(env, Date.now() - 1), env, '2026-10-04', { cutoff, reset: true });
      expect(closed).toMatchObject({ deferred: true });
      expect(rowsOf('2026-10-04')).toBe(whole);

      // A day the purge reaches tomorrow: an interrupted rebuild could never be asked for again.
      const edge = await rollupDay(new Lane(env, Date.now() + 60 * MINUTE), env, '2026-10-04', { cutoff: '2026-10-03', reset: true });
      expect(edge).toMatchObject({ deferred: false, resetIgnored: true });
      expect(rowsOf('2026-10-04')).toBe(whole);

      // Well inside the window it is done, and rebuilt.
      const done = await rollupDay(new Lane(env, Date.now() + 60 * MINUTE), env, '2026-10-04', { cutoff, reset: true });
      expect(done).toMatchObject({ deferred: false, resetIgnored: false });
      expect(rowsOf('2026-10-04')).toBe(whole);
    });

    it('does not recount a day from the raw rows a part-done purge has left of it', async () => {
      // A day past the window, rolled up while all of its rows were there.
      const OLD = '2026-06-01';
      numbered(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40)
         INSERT INTO events (received_at, ts, day, event, machine_id, os, props)
         SELECT ?1 || 'T10:00:00.000Z', NULL, ?1, 'index', printf('00000000-0000-4000-b000-%012d', i), 'linux', '{"languages":["go"]}' FROM n`,
      ).run(OLD);
      db.prepare(
        `INSERT INTO machine_days (machine_id, day, prod) SELECT DISTINCT machine_id, day, 1 FROM events WHERE day = ?`,
      ).run(OLD);
      const cutoff = '2026-07-07';
      await rollupDay(new Lane(env, Date.now() + 60 * MINUTE), env, OLD, { cutoff });
      const indexRuns = (): unknown => one(`SELECT count FROM daily_event_counts WHERE day = ? AND event = 'index'`, OLD);
      expect(indexRuns()).toEqual({ count: 40 });

      // The purge has taken some of the day and will take the rest next hour.
      db.prepare(`DELETE FROM events WHERE day = ? AND id IN (SELECT id FROM events WHERE day = ? LIMIT 25)`).run(OLD, OLD);
      const again = await rollupDay(new Lane(env, Date.now() + 60 * MINUTE), env, OLD, { cutoff, purgedBefore: cutoff });
      expect(again).toMatchObject({ deferred: false });
      expect(indexRuns()).toEqual({ count: 40 });
      expect(one(`SELECT machines FROM daily_dim_counts WHERE day = ? AND dim = 'os' AND event = 'index'`, OLD)).toEqual({ machines: 40 });
      // Its machine count comes from machine_days, which the purge never touches.
      expect(one('SELECT machines FROM daily_machines WHERE day = ?', OLD)).toEqual({ machines: 40 });

      // The cron records where the purge has been, for a rollup started by hand.
      await run('2026-10-05T00:30:00Z');
      expect(one(`SELECT value FROM rollup_state WHERE key = 'purged_before'`)).toEqual({ value: cutoff });
    });

    it('stops at the query allowance between steps, and a later lane finishes the day', async () => {
      const cutoff = '2026-07-07';
      // D1 allows a thousand queries an invocation; this lane has three.
      const short = new Lane(env, Date.now() + 60 * MINUTE, 3);
      const partial = await rollupDay(short, env, '2026-10-04', { cutoff });
      expect(partial).toMatchObject({ deferred: true });
      expect(short.queries).toBe(3);
      expect(one('SELECT machines FROM daily_machines WHERE day = ?', '2026-10-04')).toBeUndefined();

      const whole = await rollupDay(new Lane(env, Date.now() + 60 * MINUTE), env, '2026-10-04', { cutoff });
      expect(whole).toMatchObject({ deferred: false });
      expect(one('SELECT machines FROM daily_machines WHERE day = ?', '2026-10-04')).toEqual({ machines: 1 });
      expect(one(`SELECT count FROM daily_event_counts WHERE day = ? AND event = 'index'`, '2026-10-04')).toEqual({ count: 1 });
    });
  });

  // -------------------------------------------------------------------------
  // 5. The purge takes a backlog in small deletes
  // -------------------------------------------------------------------------

  describe('the purge', () => {
    it('gives the usage counters their own allowance when the events have used theirs', async () => {
      const OLD = '2026-06-01';
      // More events on one old day than a run deletes: sixty round trips of three thousand.
      numbered(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 181000)
         INSERT INTO events (received_at, ts, day, event, machine_id, props)
         SELECT ?1 || 'T10:00:00.000Z', NULL, ?1, 'index', printf('00000000-0000-4000-8000-%012d', i % 500), '{}' FROM n`,
      ).run(OLD);
      db.prepare(`INSERT INTO usage_daily (day, machine_id, kind, name, count) VALUES (?, ?, 'cli_command', 'index', 1)`).run(OLD, M1);

      const first = await nightly('2026-10-05T00:30:00Z');
      expect(first.summary).toMatchObject({ purged: 180000, usage_purged: 1, purge_capped: true });
      expect(one('SELECT count(*) AS n FROM events WHERE day = ?', OLD)?.n).toBe(1000);
      expect(one('SELECT count(*) AS n FROM usage_daily WHERE day = ?', OLD)?.n).toBe(0);

      // The day's last events go with the next run.
      const second = await nightly('2026-10-05T01:30:00Z');
      expect(second.summary).toMatchObject({ purged: 1000, usage_purged: 0, purge_capped: false, failed: 0 });
      expect(one('SELECT count(*) AS n FROM events')?.n).toBe(0);
    });

    it('deletes what is past the window a thousand rows at a time, and all of it', async () => {
      const OLD = '2026-06-01';
      numbered(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 7500)
         INSERT INTO events (received_at, ts, day, event, machine_id, props)
         SELECT ?1 || 'T10:00:00.000Z', NULL, ?1, 'index', printf('00000000-0000-4000-8000-%012d', i), '{}' FROM n`,
      ).run(OLD);
      // 1,300 machines with two counters each: a day of usage used to go in one DELETE.
      numbered(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1300)
         INSERT INTO usage_daily (day, machine_id, kind, name, count)
         SELECT ?1, printf('00000000-0000-4000-8000-%012d', i), 'cli_command', c.name, 1
           FROM n, (SELECT 'serve' AS name UNION ALL SELECT 'index') c`,
      ).run(OLD);
      // A row inside the window, which stays.
      at('2026-10-04T12:00:00Z');
      expect(await post(M1, [install('2026-10-04T11:00:00Z'), usage('2026-10-03', 5)])).toBe(204);

      let largest = 0;
      const countRows = (): number =>
        Number(one('SELECT (SELECT count(*) FROM events) + (SELECT count(*) FROM usage_daily) AS n')?.n);
      let before = countRows();
      let statementsBefore = 1;
      d1.onBatch = (statements) => {
        // What the round trip before this one removed, spread over its statements.
        const now = countRows();
        largest = Math.max(largest, (before - now) / statementsBefore);
        before = now;
        statementsBefore = statements.length;
      };
      const { summary } = await nightly('2026-10-05T00:30:00Z');
      d1.onBatch = null;

      expect(summary).toMatchObject({ purged: 7500, usage_purged: 2600, purge_capped: false, failed: 0 });
      expect(one('SELECT count(*) AS n FROM events WHERE day < ?', '2026-07-07')?.n).toBe(0);
      expect(one('SELECT count(*) AS n FROM usage_daily WHERE day < ?', '2026-07-07')?.n).toBe(0);
      expect(one('SELECT count(*) AS n FROM events')?.n).toBe(1);
      expect(one('SELECT count(*) AS n FROM usage_daily')?.n).toBe(1);
      expect(largest).toBeLessThanOrEqual(1_000);
    });
  });

  // -------------------------------------------------------------------------
  // 6. Machines over a window are counted by the cron, and say how many came back
  // -------------------------------------------------------------------------
  // The dashboard counted the distinct ids of `machine_days` for its range on every
  // load, millions of rows for the longer ranges. And the number it showed as
  // "production users" was every id seen, most of them on one day only.

  describe('machines over a window', () => {
    // The newest window a run counts ends four days back, when its last days have arrived.
    const RUN = '2026-10-08T00:30:00Z';
    const END = '2026-10-04';
    const dayBack = (n: number): string => new Date(Date.parse(`${END}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

    /** machine → [days before the window's last day it was active on, outside CI?] */
    const MACHINES: Record<string, [number[], boolean]> = {
      // Lowercase, as the engine mints them.
      'aaaaaaaa-0000-4000-8000-000000000001': [[0, 1, 2, 3, 4], true],
      'bbbbbbbb-0000-4000-8000-000000000002': [[3, 20], true],
      '0c0c0c0c-0000-4000-8000-000000000003': [[0], true],
      // Only ever seen in CI.
      'dddddddd-0000-4000-8000-000000000004': [[1, 2, 5], false],
      '11111111-0000-4000-8000-000000000005': [[40], true],
      // Outside every window.
      '22222222-0000-4000-8000-000000000006': [[100], true],
      // An uppercase id, one that is no UUID at all, and the ends of the id space: each counted once.
      'FFFFFFFF-0000-4000-8000-000000000007': [[0, 6], true],
      'zz-not-a-uuid': [[2], true],
      '00000000-0000-4000-8000-000000000000': [[1], true],
      'ffffffff-ffff-4fff-bfff-ffffffffffff': [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], true],
    };

    beforeEach(() => {
      for (const [machine, [backs, prod]] of Object.entries(MACHINES)) {
        for (const back of backs) {
          db.prepare('INSERT INTO machine_days (machine_id, day, prod) VALUES (?, ?, ?)').run(machine, dayBack(back), prod ? 1n : 0n);
        }
        db.prepare('INSERT INTO machine_first_seen (machine_id, first_day) VALUES (?, ?)').run(machine, dayBack(Math.max(...backs)));
      }
    });

    /** The count the dashboard used to make, for one window ending on END. */
    function scanned(window: number): Row {
      return one(
        `SELECT count(*) AS machines,
                count(CASE WHEN p > 0 THEN 1 END) AS prod_machines,
                count(CASE WHEN p > 0 AND d >= 2 THEN 1 END) AS returning_machines,
                count(CASE WHEN p > 0 AND d >= 5 THEN 1 END) AS regular_machines
           FROM (SELECT count(*) AS d, sum(prod) AS p FROM machine_days
                  WHERE day BETWEEN ? AND ? GROUP BY machine_id)`,
        dayBack(window - 1),
        END,
      )!;
    }

    it('cuts the id space into ranges that every id is in exactly once', () => {
      for (const digits of [1, 2] as const) {
        const ranges = machineIdRanges(digits);
        expect(ranges).toHaveLength(16 ** digits);
        for (const machine of [...Object.keys(MACHINES), '', '~', 'G', 'é']) {
          expect(ranges.filter(([from, before]) => machine >= from && machine < before), machine).toHaveLength(1);
        }
      }
    });

    it('counts each window as a scan of the whole range would, in slices', async () => {
      const sizes: number[] = [];
      d1.onBatch = (statements) => void sizes.push(statements.filter((s) => /FROM machine_days\s+WHERE machine_id >= /.test(s.sql)).length);
      const { summary } = await nightly(RUN);
      d1.onBatch = null;
      // The windows ending four, five, six and seven days back.
      expect(summary).toMatchObject({ windows: 4, windows_left: 0, failed: 0 });
      // 256 slices of the machines for each, a few to a round trip.
      expect(sizes.reduce((total, n) => total + n, 0)).toBe(4 * 256);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(8);

      for (const window of [7, 14, 30, 90]) {
        const row = one(
          `SELECT machines, prod_machines, returning_machines, regular_machines
             FROM window_machines WHERE day = ? AND window_days = ?`,
          END,
          window,
        );
        expect(row, `${window} days`).toEqual(scanned(window));
      }
      // By hand, for the week: seven machines, six outside CI, three of them on two
      // or more days and two on five or more.
      expect(scanned(7)).toEqual({ machines: 8, prod_machines: 7, returning_machines: 3, regular_machines: 2 });

      // The window ending yesterday is not counted: most of yesterday has not arrived.
      expect(one(`SELECT count(*) AS n FROM window_machines WHERE day > ?`, END)?.n).toBe(0);

      // A later run of the same day does not count again.
      const again = await nightly('2026-10-08T01:30:00Z');
      expect(again.summary).toMatchObject({ windows: 0, windows_left: 0 });
      expect(Number(again.summary!.queries)).toBeLessThanOrEqual(8);
    });

    it('answers the summary from that count, for the presets, and says who came back', async () => {
      await nightly(RUN);
      at('2026-10-08T09:00:00Z');
      const queries = d1.batches;
      const reads: string[] = [];
      d1.onStatement = (sql) => void reads.push(sql);
      // "Last 7 days" ends today; the newest counted window ends four days back, and says so.
      const week = await api('/api/summary?from=2026-10-02&to=2026-10-08');
      d1.onStatement = null;
      expect(week).toMatchObject({
        machines_window: { days: 7, through: END },
        active_machines: 8,
        production_users: 7,
        returning_machines: 3,
        regular_machines: 2,
      });
      // One round trip of small reads, and no scan of machine_days.
      expect(d1.batches - queries).toBe(1);
      // (The one mention of it is a lookup per machine that became a user in the last
      // few days, to leave out CI and one-day containers.)
      expect(reads.filter((sql) => /machine_days/.test(sql) && !/u\.machine_id = f\.machine_id/.test(sql))).toEqual([]);

      const quarter = await api('/api/summary?from=2026-07-11&to=2026-10-08');
      expect(quarter).toMatchObject({ machines_window: { days: 90, through: END } });
      expect(quarter.production_users).toBe(scanned(90).prod_machines);
      expect(quarter.returning_machines).toBe(scanned(90).returning_machines);

      // A range that is none of the counted windows has no machine count, and says which are.
      const custom = await api('/api/summary?from=2026-09-20&to=2026-10-01');
      expect(custom).toMatchObject({
        machines_window: null,
        production_users: null,
        returning_machines: null,
        counted_windows: [7, 14, 30, 90],
      });

      // A single day reads that day's count.
      const day = await api(`/api/summary?from=${END}&to=${END}`);
      expect(day).toMatchObject({ machines_window: { days: 1, through: END }, production_users: 4, active_machines: 4, returning_machines: null });
    });

    it('still stands for the preset on the morning before the day\'s first run', async () => {
      await nightly(RUN);
      // Oct 9, 00:10 UTC: the run of the day has not happened, and the newest window still ends on Oct 4.
      at('2026-10-09T00:10:00Z');
      expect(await api('/api/summary?from=2026-10-03&to=2026-10-09')).toMatchObject({
        machines_window: { days: 7, through: END },
        returning_machines: 3,
      });
      // Three days on with no run, it does not: a stale count is not shown as today's.
      at('2026-10-11T09:00:00Z');
      expect(await api('/api/summary?from=2026-10-05&to=2026-10-11')).toMatchObject({ machines_window: null, production_users: null });
    });
  });

  // -------------------------------------------------------------------------
  // 6½. A user is a machine CodeGraph was installed on for an agent
  // -------------------------------------------------------------------------
  // Every machine id counted as a user. An id is a random UUID in the home folder,
  // so a fresh container is a new one each time, and most of the ids of a month
  // were machines that indexed once and were never seen again. A user is a
  // machine the installer ran on, or on which an agent started the engine.

  describe('who is a user', () => {
    const RUN = '2026-10-05T00:30:00Z';
    const installedDay = (machine: string): unknown =>
      one('SELECT installed_day FROM machine_first_seen WHERE machine_id = ?', machine)?.installed_day;
    const usageOf = (day: string, kind: string, name: string): Row => ({
      event: 'usage_rollup',
      ts: `${day}T12:00:00.000Z`,
      props: { kind, name, count: 1 },
    });
    const SANDBOX = '00000000-0000-4000-8000-0000000000b1';
    const BY_HAND = '00000000-0000-4000-8000-0000000000b2';
    const HOOKED = '00000000-0000-4000-8000-0000000000b3';

    it('is recorded as events are stored: the installer ran, or an agent started the engine', async () => {
      at('2026-10-03T12:00:00Z');
      // The installer.
      expect(await post(M1, [install('2026-10-03T11:00:00Z')])).toBe(204);
      expect(installedDay(M1)).toBe('2026-10-03');
      // Indexing alone, which is all a sandbox does, is not an install.
      expect(await post(SANDBOX, [index('2026-10-03T11:00:00Z'), usageOf('2026-10-02', 'cli_command', 'init')])).toBe(204);
      expect(installedDay(SANDBOX)).toBeNull();
      // Set up by hand: no installer, but an agent starts the server and calls a tool.
      expect(await post(BY_HAND, [usageOf('2026-10-02', 'cli_command', 'serve')])).toBe(204);
      expect(installedDay(BY_HAND)).toBe('2026-10-02');
      expect(await post(M2, [usage('2026-10-01', 3)])).toBe(204);
      expect(installedDay(M2)).toBe('2026-10-01');
      // The prompt hook is installed into an agent too.
      expect(await post(HOOKED, [usageOf('2026-10-02', 'cli_command', 'prompt-hook-gate-noop-shape')])).toBe(204);
      expect(installedDay(HOOKED)).toBe('2026-10-02');

      // An earlier day arriving late moves it back; a later one does not move it on.
      at('2026-10-04T12:00:00Z');
      expect(await post(M1, [usage('2026-09-30', 1), install('2026-10-04T11:00:00Z')])).toBe(204);
      expect(installedDay(M1)).toBe('2026-09-30');
    });

    // Nobody upgrades what is not installed. An existing user who moves to a new
    // version without running the installer again is still a user, and is not a new
    // one on the day of the upgrade.
    it('takes an upgrade as proof of an install older than itself: counted, and not as a new user', async () => {
      const install = (ts: string, kind: string): Row => ({ event: 'install', ts, props: { scope: 'global', kind } });
      const OLD_HAND = '00000000-0000-4000-8000-0000000000c1';
      const REFRESHED = '00000000-0000-4000-8000-0000000000c2';
      const KNOWN = '00000000-0000-4000-8000-0000000000c3';
      const NEW_ID = '00000000-0000-4000-8000-0000000000c4';

      // Used from the command line since September, never through the installer or an agent.
      at('2026-09-21T12:00:00Z');
      expect(await post(OLD_HAND, [index('2026-09-20T11:00:00Z')])).toBe(204);
      expect(await post(REFRESHED, [index('2026-09-20T11:00:00Z')])).toBe(204);
      expect(installedDay(OLD_HAND)).toBeNull();

      // It runs `codegraph upgrade` on Oct 3: a user since its first day on record.
      at('2026-10-04T12:00:00Z');
      expect(await post(OLD_HAND, [usageOf('2026-10-03', 'cli_command', 'upgrade')])).toBe(204);
      expect(installedDay(OLD_HAND)).toBe('2026-09-20');
      // The installer finding an earlier setup to refresh says the same.
      expect(await post(REFRESHED, [install('2026-10-04T11:00:00Z', 'upgrade')])).toBe(204);
      expect(installedDay(REFRESHED)).toBe('2026-09-20');

      // A machine known to have installed on Oct 1 keeps that day when it upgrades later,
      // though it was first seen (indexing, before it installed) in September.
      at('2026-09-26T12:00:00Z');
      expect(await post(KNOWN, [index('2026-09-25T11:00:00Z')])).toBe(204);
      at('2026-10-01T12:00:00Z');
      expect(await post(KNOWN, [install('2026-10-01T11:00:00Z', 'fresh')])).toBe(204);
      at('2026-10-04T12:00:00Z');
      expect(await post(KNOWN, [usageOf('2026-10-03', 'cli_command', 'upgrade'), install('2026-10-04T11:00:00Z', 'reinstall')])).toBe(204);
      expect(installedDay(KNOWN)).toBe('2026-10-01');

      // An id never seen before whose first word is an upgrade: a user from that day, which is all that is known.
      expect(await post(NEW_ID, [install('2026-10-04T11:30:00Z', 'reinstall')])).toBe(204);
      expect(installedDay(NEW_ID)).toBe('2026-10-04');

      // None of the first three is a new user on the day it upgraded.
      await nightly(RUN);
      expect(one(`SELECT coalesce(sum(machines), 0) AS n FROM cohort_activation WHERE first_day = '2026-10-03'`)?.n).toBe(0);
      expect(one(`SELECT coalesce(sum(machines), 0) AS n FROM cohort_activation WHERE first_day = '2026-10-04'`)?.n).toBe(1);
      expect(one(`SELECT coalesce(sum(machines), 0) AS n FROM cohort_activation WHERE first_day = '2026-09-20'`)?.n).toBe(2);
    });

    it('reads an upgrade the same way from rows stored before it was recorded', async () => {
      const event = numbered(
        `INSERT INTO events (received_at, ts, day, event, machine_id, props) VALUES (?1 || 'T10:00:00.000Z', NULL, ?1, ?2, ?3, ?4)`,
      );
      const counter = db.prepare(`INSERT INTO usage_daily (day, machine_id, kind, name, count) VALUES (?, ?, 'cli_command', ?, 1)`);
      const seen = db.prepare('INSERT INTO machine_first_seen (machine_id, first_day) VALUES (?, ?)');
      for (const machine of [M1, M2, M3, SANDBOX]) seen.run(machine, '2026-09-10');
      // M1 upgrades with the command, M2's installer refreshes an earlier setup, and
      // M3 installed for the first time on Sep 15 and upgraded on the 28th.
      counter.run('2026-09-28', M1, 'upgrade');
      event.run('2026-09-28', 'install', M2, '{"kind":"reinstall"}');
      event.run('2026-09-15', 'install', M3, '{"kind":"fresh"}');
      counter.run('2026-09-28', M3, 'upgrade');
      event.run('2026-09-28', 'index', SANDBOX, '{}');

      await nightly(RUN);
      expect([installedDay(M1), installedDay(M2), installedDay(M3), installedDay(SANDBOX)]).toEqual([
        '2026-09-10',
        '2026-09-10',
        '2026-09-15',
        null,
      ]);
    });

    // While the database turns work away, every upload used to be dropped: the client
    // never sends twice, so a refused write was a machine's day, or its install, gone.
    it('sends a refused upload again, once the database has rested, and counts it once', async () => {
      const OVERLOADED = 'D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.';
      at('2026-10-03T12:00:00Z');
      let refusals = 2;
      d1.onBatch = () => {
        if (refusals-- > 0) throw new Error(OVERLOADED);
      };
      expect(await post(M1, [install('2026-10-03T11:00:00Z'), usage('2026-10-02', 5)])).toBe(204);
      d1.onBatch = null;
      expect(pauses).toEqual([2_000, 9_000]);
      expect(one('SELECT count(*) AS n FROM events WHERE machine_id = ?', M1)?.n).toBe(1);
      // The counter adds, so a batch applied twice would read 10.
      expect(one('SELECT count FROM usage_daily WHERE machine_id = ?', M1)).toEqual({ count: 5 });
      expect(installedDay(M1)).toBe('2026-10-02');

      // Refused a third time, it is given up on and logged with counts only.
      refusals = 3;
      d1.onBatch = () => {
        if (refusals-- > 0) throw new Error(OVERLOADED);
      };
      expect(await post(M2, [install('2026-10-03T11:00:00Z')])).toBe(204);
      expect(one('SELECT count(*) AS n FROM events WHERE machine_id = ?', M2)?.n).toBe(0);
      expect(logged.some((line) => line.msg === 'd1 write failed' && line.events === 1)).toBe(true);

      // Any other failure may have happened after the commit, and is not sent again.
      let attempts = 0;
      d1.onBatch = () => {
        attempts++;
        throw new Error('D1_ERROR: Network connection lost.');
      };
      expect(await post(M3, [install('2026-10-03T11:00:00Z')])).toBe(204);
      d1.onBatch = null;
      expect(attempts).toBe(1);
    });

    // The day used to be one column moved by each event as it arrived, and the same
    // events gave different days by the order they came in: an upgrade stored before
    // that day's agent start dated a machine to its first day, the other way round to
    // the day of the upgrade, as a new user. It is now worked out from the proof.
    describe('the installed day, worked out from the proof', () => {
      const CASES: Array<[string, InstallProof, string | null]> = [
        ['nothing shows it installed', { first: '2026-10-01', fresh: null, agent: null, upgrade: null }, null],
        ['a first-time install', { first: '2026-10-01', fresh: '2026-10-05', agent: null, upgrade: null }, '2026-10-05'],
        ['an agent start', { first: '2026-10-01', fresh: null, agent: '2026-10-03', upgrade: null }, '2026-10-03'],
        ['the earlier of the two', { first: '2026-10-01', fresh: '2026-10-05', agent: '2026-10-03', upgrade: null }, '2026-10-03'],
        ['an upgrade alone: installed all along', { first: '2026-10-01', fresh: null, agent: null, upgrade: '2026-10-05' }, '2026-10-01'],
        ['an upgrade, and the agent used that day', { first: '2026-10-01', fresh: null, agent: '2026-10-05', upgrade: '2026-10-05' }, '2026-10-01'],
        ['an upgrade, and an agent start after it', { first: '2026-10-01', fresh: null, agent: '2026-10-08', upgrade: '2026-10-05' }, '2026-10-01'],
        ['an agent start before the upgrade', { first: '2026-10-01', fresh: null, agent: '2026-10-03', upgrade: '2026-10-05' }, '2026-10-03'],
        ['installed and run again the same day', { first: '2026-10-01', fresh: '2026-10-05', agent: null, upgrade: '2026-10-05' }, '2026-10-05'],
        ['installed, then upgraded later', { first: '2026-10-01', fresh: '2026-10-05', agent: '2026-10-06', upgrade: '2026-10-10' }, '2026-10-05'],
        ['upgraded, then set up afresh', { first: '2026-10-01', fresh: '2026-10-10', agent: null, upgrade: '2026-10-05' }, '2026-10-01'],
      ];

      it.each(CASES)('%s', (_name, proof, expected) => {
        expect(installedDayOf(proof, '')).toBe(expected);
        // The statement the database runs says the same.
        db.prepare(
          `INSERT INTO machine_first_seen (machine_id, first_day, fresh_install_day, agent_day, upgrade_day) VALUES ('m', ?, ?, ?, ?)`,
        ).run(proof.first, proof.fresh, proof.agent, proof.upgrade);
        expect(one(`SELECT ${installedDaySql('?1')} AS day FROM machine_first_seen WHERE machine_id = 'm'`, '')?.day).toBe(expected);
      });

      it('dates a machine seen before the records begin to its first day, and one seen after to its proof', () => {
        const before: InstallProof = { first: '2026-07-20', fresh: null, agent: '2026-10-02', upgrade: null };
        const after: InstallProof = { first: '2026-10-02', fresh: null, agent: '2026-10-02', upgrade: null };
        expect(installedDayOf(before, '2026-10-01')).toBe('2026-07-20');
        expect(installedDayOf(after, '2026-10-01')).toBe('2026-10-02');
        // With no proof it is not a user, whenever it was first seen.
        expect(installedDayOf({ ...before, agent: null }, '2026-10-01')).toBeNull();
      });

      it('is the same whatever order the events arrive in, and the same again read back from stored rows', async () => {
        // A fixed sequence of random numbers, so that a failure can be run again.
        let seed = 20261130;
        const random = (): number => {
          seed = (seed + 0x6d2b79f5) | 0;
          let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
          x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
          return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
        };
        const day = (n: number): string => `2026-10-${String(n).padStart(2, '0')}`;
        const pick = (): string => day(1 + Math.floor(random() * 14));
        const installEvent = (on: string, kind: string): Row => ({ event: 'install', ts: `${on}T10:00:00Z`, props: { scope: 'global', kind } });
        const expected = new Map<string, string | null>();
        const uploads: Array<[string, Row]> = [];
        for (let i = 0; i < 160; i++) {
          const machine = `00000000-0000-4000-8000-${String(900000 + i).padStart(12, '0')}`;
          const proof: InstallProof = { first: pick(), fresh: null, agent: null, upgrade: null };
          const seen = (on: string): void => void (on < proof.first && (proof.first = on));
          const lower = (key: 'fresh' | 'agent' | 'upgrade', on: string): void => {
            if (proof[key] === null || on < proof[key]!) proof[key] = on;
            seen(on);
          };
          uploads.push([machine, index(`${proof.first}T09:00:00Z`)]);
          for (let n = Math.floor(random() * 5); n > 0; n--) {
            const on = pick();
            const what = Math.floor(random() * 5);
            if (what === 0) (lower('fresh', on), uploads.push([machine, installEvent(on, 'fresh')]));
            else if (what === 1) (lower('agent', on), uploads.push([machine, usageOf(on, 'cli_command', 'serve')]));
            else if (what === 2) (lower('upgrade', on), uploads.push([machine, usageOf(on, 'cli_command', 'upgrade')]));
            else if (what === 3) (lower('upgrade', on), uploads.push([machine, installEvent(on, 'reinstall')]));
            else (seen(on), uploads.push([machine, usageOf(on, 'cli_command', 'init')]));
          }
          expected.set(machine, installedDayOf(proof, ''));
        }
        // Shuffled: every upload on its own, in an order that has nothing to do with its day.
        for (let i = uploads.length - 1; i > 0; i--) {
          const j = Math.floor(random() * (i + 1));
          [uploads[i], uploads[j]] = [uploads[j]!, uploads[i]!];
        }
        at('2026-10-16T12:00:00Z');
        for (const [machine, event] of uploads) expect(await post(machine, [event])).toBe(204);
        const stored = (): Map<string, string | null> =>
          new Map(
            (db.prepare(`SELECT machine_id, installed_day FROM machine_first_seen WHERE machine_id LIKE '00000000-0000-4000-8000-0000009%'`).all() as Array<{
              machine_id: string;
              installed_day: string | null;
            }>).map((r) => [r.machine_id, r.installed_day]),
          );
        expect(stored()).toEqual(expected);
        expect([...expected.values()].filter((d) => d === null).length).toBeGreaterThan(10);

        // As it stood before the proof was kept: the rows on record, and nothing worked out from them.
        db.exec(`UPDATE machine_first_seen SET installed_day = NULL, fresh_install_day = NULL, agent_day = NULL, upgrade_day = NULL`);
        await nightly('2026-10-17T00:30:00Z');
        expect(one(`SELECT value FROM rollup_state WHERE key = 'proof_scan'`)).toEqual({ value: 'done' });
        expect(stored()).toEqual(expected);
      });

      it('does not make a new user of a machine that upgrades and uses its agent on the same day', async () => {
        const installEvent = (ts: string, kind: string): Row => ({ event: 'install', ts, props: { scope: 'global', kind } });
        // First seen on Oct 1, indexing from the command line.
        at('2026-10-01T12:00:00Z');
        expect(await post(M1, [index('2026-10-01T11:00:00Z')])).toBe(204);
        // Oct 5: the installer finds its setup and refreshes it, which is sent at once.
        // That day's agent usage is sent the day after, as usage always is.
        at('2026-10-05T12:00:00Z');
        expect(await post(M1, [installEvent('2026-10-05T11:00:00Z', 'upgrade')])).toBe(204);
        at('2026-10-06T08:00:00Z');
        expect(await post(M1, [usageOf('2026-10-05', 'cli_command', 'serve')])).toBe(204);
        expect(installedDay(M1)).toBe('2026-10-01');

        // A first-time install on Oct 5 stays the day, when a later upload carries an
        // older counter that is no proof of anything and an upgrade from Oct 10.
        at('2026-10-05T12:00:00Z');
        expect(await post(M2, [installEvent('2026-10-05T11:00:00Z', 'fresh')])).toBe(204);
        at('2026-10-11T12:00:00Z');
        expect(await post(M2, [usageOf('2026-10-02', 'cli_command', 'init'), usageOf('2026-10-10', 'cli_command', 'upgrade')])).toBe(204);
        expect(installedDay(M2)).toBe('2026-10-05');
      });
    });

    // New users, the cohorts and the daily chart counted machines that the headline
    // refuses: a CI job and a container seen once, each with the installer in its image.
    it('counts the same machines as users everywhere: not a CI run, and not a container seen once', async () => {
      expect(DASHBOARD_COUNTS_AS_USER_SQL).toBe(COUNTS_AS_USER_SQL);
      const LAPTOP = '00000000-0000-4000-8000-0000000000d1';
      const CI_JOB = '00000000-0000-4000-8000-0000000000d2';
      const IMAGE = '00000000-0000-4000-8000-0000000000d3';
      const DEV_BOX = '00000000-0000-4000-8000-0000000000d4';
      at('2026-10-01T12:00:00Z');
      expect(await post(LAPTOP, [install('2026-10-01T11:00:00Z')])).toBe(204);
      expect(await post(CI_JOB, [install('2026-10-01T11:00:00Z')], { ci: true })).toBe(204);
      expect(await post(IMAGE, [install('2026-10-01T11:00:00Z')], { container: true })).toBe(204);
      // A container somebody works in: back the next day.
      expect(await post(DEV_BOX, [install('2026-10-01T11:00:00Z')], { container: true })).toBe(204);
      at('2026-10-02T12:00:00Z');
      expect(await post(DEV_BOX, [index('2026-10-02T11:00:00Z')], { container: true })).toBe(204);

      await nightly('2026-10-06T00:30:00Z');
      at('2026-10-06T09:00:00Z');
      const summary = await api('/api/summary?from=2026-09-30&to=2026-10-06');
      expect(summary).toMatchObject({ machines_window: { days: 7, through: '2026-10-02' }, users: 2, new_users: 2, active_machines: 4 });
      const daily = await api('/api/timeseries?metric=production_users&from=2026-10-01&to=2026-10-02');
      expect((daily.datasets as Array<{ data: unknown[] }>)[0]!.data).toEqual([2, 1]);
      const fresh = await api('/api/timeseries?metric=new_installs&from=2026-10-01&to=2026-10-02');
      expect((fresh.datasets as Array<{ data: unknown[] }>)[0]!.data).toEqual([2, 0]);
      expect(await api('/api/retention?from=2026-09-30&to=2026-10-06')).toMatchObject({ cohort: 2 });
    });

    it('counts users again for a day that was rolled up before users were counted', async () => {
      // An older day, with its machine count right and no user count: as every day stood at first.
      const DAY = '2026-09-15';
      db.prepare('INSERT INTO machine_days (machine_id, day, prod) VALUES (?, ?, 1)').run(M1, DAY);
      db.prepare('INSERT INTO machine_first_seen (machine_id, first_day, agent_day, installed_day) VALUES (?, ?, ?, ?)').run(M1, DAY, DAY, DAY);
      db.prepare('INSERT INTO daily_machines (day, machines, prod_machines) VALUES (?, 1, 1)').run(DAY);
      db.prepare(`INSERT INTO rollup_state (key, value, updated_at) VALUES ('proof_scan', 'done', ''), ('proof_records_from', '', '')`).run();
      expect(one('SELECT user_machines FROM daily_machines WHERE day = ?', DAY)).toEqual({ user_machines: null });

      const { summary } = await nightly(RUN);
      expect(summary).toMatchObject({ caught_up: 1, short_left: 0, failed: 0 });
      expect(one('SELECT machines, user_machines FROM daily_machines WHERE day = ?', DAY)).toEqual({ machines: 1, user_machines: 1 });
    });

    it('keeps what it got through when a step fails, in the pass and in the purge', async () => {
      const event = numbered(
        `INSERT INTO events (received_at, ts, day, event, machine_id, props) VALUES (?1 || 'T10:00:00.000Z', NULL, ?1, 'install', ?2, '{}')`,
      );
      const seen = db.prepare('INSERT INTO machine_first_seen (machine_id, first_day) VALUES (?, ?)');
      // Two days past the window, for the purge, and three inside it, for the pass.
      for (const [machine, on] of [[M1, '2026-06-10'], [M2, '2026-06-11'], [M3, '2026-09-20'], [SANDBOX, '2026-09-21'], [BY_HAND, '2026-09-22']] as const) {
        seen.run(machine, on);
        event.run(on, machine);
      }
      // The database fails, in a way that is not to be retried: for the purge on its
      // second old day (the round trip that also records first index days), and for
      // the pass on its second day inside the window.
      d1.onBatch = (statements) => {
        const dayOf = (s: SqliteD1Statement): string => String((s as unknown as { params: unknown[] }).params[0]);
        const keeping = statements.some((s) => /SET first_index_day/.test(s.sql));
        if (statements.some((s) => /SET fresh_install_day/.test(s.sql) && (keeping ? dayOf(s) === '2026-06-11' : dayOf(s) === '2026-09-21'))) {
          throw new Error('D1_ERROR: internal error');
        }
      };
      const first = await (async () => {
        try {
          return await nightly(RUN);
        } catch {
          return { summary: logged.filter((line) => line.msg === 'rollup run').at(-1) };
        }
      })();
      d1.onBatch = null;
      // The first old day was recorded and deleted, and the count says so though the purge then failed.
      expect(first.summary).toMatchObject({ purged: 1, users_known: false });
      expect(installedDay(M1)).toBe('2026-06-10');
      expect(one(`SELECT count(*) AS n FROM events WHERE day = '2026-06-11'`)?.n).toBe(1);
      // The pass got through its first day, and says where it is.
      expect(one(`SELECT value FROM rollup_state WHERE key = 'proof_scan'`)).toEqual({ value: '2026-09-20' });
      at('2026-10-05T01:00:00Z');
      expect(((await api('/api/meta')).rollup_error as Row).message).toMatch(/purge: .*internal error.*install-proof pass: .*internal error/);

      // The next run carries on from there.
      const second = await nightly('2026-10-05T01:30:00Z');
      expect(second.summary).toMatchObject({ purged: 1, users_known: true, failed: 0 });
      expect([installedDay(M2), installedDay(M3), installedDay(SANDBOX), installedDay(BY_HAND)]).toEqual([
        '2026-06-11',
        '2026-09-20',
        '2026-09-21',
        '2026-09-22',
      ]);
    });

    it('tells new users from existing ones only once the records have run a month', async () => {
      // The records now held begin on Oct 1: nothing was stored for seven weeks before it.
      (env as { USER_RECORDS_FROM?: string }).USER_RECORDS_FROM = '2026-10-01';
      const OLD_HAND = '00000000-0000-4000-8000-0000000000e1';
      const NEWCOMER = '00000000-0000-4000-8000-0000000000e2';
      // Seen in July, when the rows that would show its agent were still kept.
      db.prepare('INSERT INTO machine_days (machine_id, day, prod) VALUES (?, ?, 1)').run(OLD_HAND, '2026-07-20');
      db.prepare('INSERT INTO machine_first_seen (machine_id, first_day) VALUES (?, ?)').run(OLD_HAND, '2026-07-20');
      at('2026-10-03T12:00:00Z');
      expect(await post(OLD_HAND, [usageOf('2026-10-02', 'cli_command', 'serve')])).toBe(204);
      // It has been a user since July, and is not a new one on the day the records start.
      expect(installedDay(OLD_HAND)).toBe('2026-07-20');
      expect(await post(M1, [install('2026-10-03T11:00:00Z')])).toBe(204);
      at('2026-11-02T12:00:00Z');
      expect(await post(NEWCOMER, [install('2026-11-02T11:00:00Z'), index('2026-11-02T11:05:00Z')])).toBe(204);

      await nightly('2026-11-04T00:30:00Z');
      at('2026-11-04T09:00:00Z');
      // The first thirty days of the records are a gap, not a count of everyone who was already there.
      const series = await api('/api/timeseries?metric=new_installs&from=2026-10-01&to=2026-11-03');
      const data = (series.datasets as Array<{ data: Array<number | null> }>)[0]!.data;
      expect(series).toMatchObject({ counted_from: '2026-10-31' });
      expect(data.slice(0, 30)).toEqual(Array.from({ length: 30 }, () => null));
      expect(data.slice(30)).toEqual([0, 0, 1, 0]);
      expect(await api('/api/summary?from=2026-10-05&to=2026-11-03')).toMatchObject({ new_users: 1, new_users_from: '2026-10-31' });
      expect(await api('/api/summary?from=2026-10-05&to=2026-10-20')).toMatchObject({ new_users: null, new_users_from: '2026-10-31' });
      expect(await api('/api/summary?from=2026-11-01&to=2026-11-03')).toMatchObject({ new_users: 1, new_users_from: null });
      // Retention and first use are of the newcomer alone.
      expect(await api('/api/retention?from=2026-10-01&to=2026-11-03')).toMatchObject({ cohort: 1, cohorts_from: '2026-10-31' });
      expect(await api('/api/activation?from=2026-10-01&to=2026-11-03&window=7')).toMatchObject({ installs: 1, activated: 1, cohorts_from: '2026-10-31' });
    });

    it('stores that a machine reported from a container, for the day', async () => {
      at('2026-10-03T12:00:00Z');
      const container = (machine: string): unknown =>
        one(`SELECT container FROM machine_days WHERE machine_id = ? AND day = '2026-10-03'`, machine)?.container;
      expect(await post(M1, [index('2026-10-03T11:00:00Z')], { container: true, schema_version: 3 })).toBe(204);
      expect(await post(M2, [index('2026-10-03T11:00:00Z')], { container: false, schema_version: 3 })).toBe(204);
      // An engine from before the field says nothing, which is not a container.
      expect(await post(M3, [index('2026-10-03T11:00:00Z')])).toBe(204);
      expect([container(M1), container(M2), container(M3)]).toEqual([1, 0, 0]);
      // Anything but true or false is dropped, and a later report from outside does not unsay it.
      expect(await post(M1, [index('2026-10-03T11:30:00Z')], { container: 'yes' })).toBe(204);
      expect(container(M1)).toBe(1);
    });

    it('is read once from the rows stored before it was recorded, oldest first, and nothing is counted until it has been', async () => {
      // As production stood: events and usage on record, and no machine marked.
      const event = numbered(
        `INSERT INTO events (received_at, ts, day, event, machine_id, props) VALUES (?1 || 'T10:00:00.000Z', NULL, ?1, ?2, ?3, '{}')`,
      );
      const counter = db.prepare(`INSERT INTO usage_daily (day, machine_id, kind, name, count) VALUES (?, ?, ?, ?, 1)`);
      const seen = db.prepare('INSERT INTO machine_first_seen (machine_id, first_day) VALUES (?, ?)');
      const active = db.prepare('INSERT INTO machine_days (machine_id, day, prod) VALUES (?, ?, 1)');
      for (const [machine, first] of [[M1, '2026-09-20'], [M2, '2026-09-25'], [SANDBOX, '2026-10-01']] as const) seen.run(machine, first);
      event.run('2026-09-28', 'install', M1);
      counter.run('2026-09-20', M1, 'mcp_tool', 'codegraph_explore');
      counter.run('2026-09-25', M2, 'cli_command', 'serve');
      event.run('2026-10-01', 'index', SANDBOX);
      for (const [machine, day] of [[M1, '2026-09-20'], [M1, '2026-09-28'], [M2, '2026-09-25'], [SANDBOX, '2026-10-01'], [M1, '2026-10-04'], [M2, '2026-10-04']] as const) active.run(machine, day);

      // A first run whose time runs out while the pass is reading its first day.
      const marked: string[] = [];
      let lookups = 0;
      d1.onBatch = (statements) => {
        if (!statements.some((s) => /SELECT min\(day\) AS day FROM events WHERE day > /.test(s.sql))) return;
        if (++lookups === 1) vi.setSystemTime(Date.now() + 11 * MINUTE);
      };
      d1.onStatement = (sql) => {
        if (/SET (installed_day|agent_day|fresh_install_day|upgrade_day)/.test(sql) && !/machine_id = \?1/.test(sql)) marked.push(sql);
      };
      const first = await nightly(RUN);
      d1.onBatch = null;
      expect(first.summary).toMatchObject({ users_known: false, days: [], windows: 0, cohorts_recounted: 0, failed: 0 });
      expect(Number(first.summary!.days_left)).toBeGreaterThan(0);
      // The first day's proof is in, and no installed day is worked out until all of it is.
      expect(one('SELECT agent_day FROM machine_first_seen WHERE machine_id = ?', M1)).toEqual({ agent_day: '2026-09-20' });
      expect(one('SELECT agent_day FROM machine_first_seen WHERE machine_id = ?', M2)).toEqual({ agent_day: null });
      expect([installedDay(M1), installedDay(M2)]).toEqual([null, null]);
      expect(one(`SELECT value FROM rollup_state WHERE key = 'proof_scan'`)).toEqual({ value: '2026-09-20' });
      at('2026-10-05T01:00:00Z');
      expect((await api('/api/meta')).rollup_catching_up).not.toBeNull();

      // The next run carries on from where that one stopped, and then counts.
      const second = await nightly('2026-10-05T01:30:00Z');
      d1.onStatement = null;
      expect(second.summary).toMatchObject({ users_known: true, failed: 0 });
      expect((second.summary!.days as string[]).length).toBeGreaterThan(0);
      expect([installedDay(M1), installedDay(M2), installedDay(SANDBOX)]).toEqual(['2026-09-20', '2026-09-25', null]);
      expect(one(`SELECT value FROM rollup_state WHERE key = 'proof_scan'`)).toEqual({ value: 'done' });
      // Two users were active on Oct 4, of two machines.
      expect(one(`SELECT machines, user_machines FROM daily_machines WHERE day = '2026-10-04'`)).toEqual({ machines: 2, user_machines: 2 });
      expect(one(`SELECT machines, user_machines FROM daily_machines WHERE day = '2026-10-01'`)).toEqual({ machines: 1, user_machines: 0 });

      // It is not read again.
      const before = marked.length;
      d1.onStatement = (sql) => {
        if (/SET (installed_day|agent_day|fresh_install_day|upgrade_day)/.test(sql) && !/machine_id = \?1/.test(sql)) marked.push(sql);
      };
      await nightly('2026-10-05T02:30:00Z');
      await nightly('2026-10-06T00:30:00Z');
      d1.onStatement = null;
      expect(marked.length).toBe(before);
    });

    it('is kept from a day\'s rows before the purge deletes them', async () => {
      // Past the window, never rolled up, and stored before the day was recorded:
      // only these rows say that M1 installed and indexed.
      const OLD = '2026-06-10';
      const event = numbered(
        `INSERT INTO events (received_at, ts, day, event, machine_id, props) VALUES (?1 || 'T10:00:00.000Z', NULL, ?1, ?2, ?3, '{}')`,
      );
      event.run(OLD, 'install', M1);
      event.run(OLD, 'index', M1);
      db.prepare(`INSERT INTO usage_daily (day, machine_id, kind, name, count) VALUES (?, ?, 'mcp_tool', 'codegraph_explore', 4)`).run('2026-06-12', M2);
      db.prepare('INSERT INTO machine_first_seen (machine_id, first_day) VALUES (?, ?), (?, ?)').run(M1, OLD, M2, '2026-06-12');

      const { summary } = await nightly(RUN);
      expect(summary).toMatchObject({ purged: 2, usage_purged: 1, failed: 0 });
      expect(one('SELECT count(*) AS n FROM events')?.n).toBe(0);
      expect(one('SELECT first_index_day, installed_day FROM machine_first_seen WHERE machine_id = ?', M1)).toEqual({
        first_index_day: OLD,
        installed_day: OLD,
      });
      expect(installedDay(M2)).toBe('2026-06-12');
    });

    it('reads the stored rows itself, whatever an earlier dating left behind', async () => {
      // As #3542 would have left a database it had run on: its pass marked done under
      // its own key, a machine dated to the day of its upgrade as a new user, and
      // counts of users made from that.
      const UPGRADER = '00000000-0000-4000-8000-0000000000c1';
      db.prepare('INSERT INTO machine_first_seen (machine_id, first_day, installed_day) VALUES (?, ?, ?)').run(UPGRADER, '2026-09-20', '2026-09-28');
      for (const day of ['2026-09-20', '2026-09-28', '2026-10-04']) {
        db.prepare('INSERT INTO machine_days (machine_id, day, prod) VALUES (?, ?, 1)').run(UPGRADER, day);
      }
      const counter = db.prepare(`INSERT INTO usage_daily (day, machine_id, kind, name, count) VALUES ('2026-09-28', ?, ?, ?, 1)`);
      counter.run(UPGRADER, 'cli_command', 'upgrade');
      counter.run(UPGRADER, 'mcp_tool', 'codegraph_explore');
      db.prepare(`INSERT INTO rollup_state (key, value, updated_at) VALUES ('installed_scan', 'done', '')`).run();
      db.prepare(`INSERT INTO daily_machines (day, machines, prod_machines, user_machines) VALUES ('2026-09-20', 1, 1, 0)`).run();
      db.prepare(`INSERT INTO window_machines (day, window_days, machines, prod_machines, user_machines) VALUES ('2026-09-21', 7, 1, 1, 0)`).run();
      db.prepare(`INSERT INTO cohort_activation (first_day, delay, machines) VALUES ('2026-09-28', -1, 1)`).run();

      const { summary } = await nightly(RUN);
      expect(summary).toMatchObject({ users_known: true, failed: 0 });
      // An upgrade with an agent start the same day: a user since its first day, not a new one that day.
      expect(one('SELECT agent_day, upgrade_day, installed_day FROM machine_first_seen WHERE machine_id = ?', UPGRADER)).toEqual({
        agent_day: '2026-09-28',
        upgrade_day: '2026-09-28',
        installed_day: '2026-09-20',
      });
      expect(one(`SELECT value FROM rollup_state WHERE key = 'proof_scan'`)).toEqual({ value: 'done' });
      // What was counted under the other dating is counted again, or gone.
      expect(one(`SELECT user_machines FROM daily_machines WHERE day = '2026-09-20'`)).toEqual({ user_machines: 1 });
      expect(one(`SELECT count(*) AS n FROM window_machines WHERE day = '2026-09-21'`)).toEqual({ n: 0 });
      const cohort = (day: string): number =>
        Number(one(`SELECT sum(machines) AS n FROM cohort_activation WHERE first_day = ?`, day)?.n ?? 0);
      expect([cohort('2026-09-20'), cohort('2026-09-28')]).toEqual([1, 0]);
    });

    it('works every installed day out again when the day the records begin is moved', async () => {
      const OLD_HAND = '00000000-0000-4000-8000-0000000000c2';
      db.prepare('INSERT INTO machine_days (machine_id, day, prod) VALUES (?, ?, 1)').run(OLD_HAND, '2026-09-20');
      db.prepare('INSERT INTO machine_first_seen (machine_id, first_day) VALUES (?, ?)').run(OLD_HAND, '2026-09-20');
      at('2026-10-04T12:00:00Z');
      expect(await post(OLD_HAND, [usageOf('2026-10-03', 'cli_command', 'serve')])).toBe(204);
      // Nothing says where the records begin: a user from its first agent start.
      expect(installedDay(OLD_HAND)).toBe('2026-10-03');
      await nightly(RUN);
      expect(one(`SELECT user_machines FROM daily_machines WHERE day = '2026-09-20'`)).toEqual({ user_machines: 0 });
      expect(one(`SELECT value FROM rollup_state WHERE key = 'proof_records_from'`)).toEqual({ value: '' });

      // The records are now said to begin on Oct 1: a machine seen before then has been a user since its first day.
      (env as { USER_RECORDS_FROM?: string }).USER_RECORDS_FROM = '2026-10-01';
      let sweeps = 0;
      d1.onBatch = (statements) => {
        if (statements.some((s) => /SET installed_day/.test(s.sql) && /machine_id >= \?1 AND machine_id < \?2/.test(s.sql))) sweeps++;
      };
      const moved = await nightly('2026-10-06T00:30:00Z');
      expect(moved.summary).toMatchObject({ users_known: true, failed: 0 });
      expect(sweeps).toBeGreaterThan(0);
      expect(installedDay(OLD_HAND)).toBe('2026-09-20');
      expect(one(`SELECT value FROM rollup_state WHERE key = 'proof_records_from'`)).toEqual({ value: '2026-10-01' });
      expect(one(`SELECT user_machines FROM daily_machines WHERE day = '2026-09-20'`)).toEqual({ user_machines: 1 });

      // Once: the next run has nothing to work out.
      sweeps = 0;
      const after = await nightly('2026-10-06T01:30:00Z');
      d1.onBatch = null;
      expect(after.summary).toMatchObject({ users_known: true, failed: 0 });
      expect(sweeps).toBe(0);
      expect(one(`SELECT user_machines FROM daily_machines WHERE day = '2026-09-20'`)).toEqual({ user_machines: 1 });
    });

    it('reads a hook by its name as written, in stored rows as on arrival', async () => {
      const SHOUTED = '00000000-0000-4000-8000-0000000000c3';
      at('2026-10-03T12:00:00Z');
      // Not the prompt hook: a command that some wrapper named in capitals.
      expect(await post(SHOUTED, [usageOf('2026-10-02', 'cli_command', 'PROMPT-HOOK-LIKE')])).toBe(204);
      expect(await post(HOOKED, [usageOf('2026-10-02', 'cli_command', 'prompt-hook-gate-noop-shape')])).toBe(204);
      expect(one(`SELECT count(*) AS n FROM usage_daily WHERE name = 'PROMPT-HOOK-LIKE'`)).toEqual({ n: 1 });
      expect([installedDay(SHOUTED), installedDay(HOOKED)]).toEqual([null, '2026-10-02']);

      // The same rows, read by the pass over what is stored.
      db.exec(`UPDATE machine_first_seen SET installed_day = NULL, fresh_install_day = NULL, agent_day = NULL, upgrade_day = NULL`);
      const { summary } = await nightly(RUN);
      expect(summary).toMatchObject({ users_known: true, failed: 0 });
      expect([installedDay(SHOUTED), installedDay(HOOKED)]).toEqual([null, '2026-10-02']);
    });

    it('does not run on a state it could not read, or save a blank one over it', async () => {
      db.prepare(
        `INSERT INTO rollup_state (key, value, updated_at) VALUES ('proof_scan', 'done', 'then'), ('proof_records_from', '', 'then'), ('checked', '2026-10-04', 'then')`,
      ).run();
      const saved = (): unknown => db.prepare('SELECT key, value, updated_at FROM rollup_state ORDER BY key').all();
      const before = saved();
      at(RUN);
      let writes = 0;
      d1.onStatement = (sql) => {
        if (/FROM rollup_state/.test(sql)) throw new Error('D1_ERROR: storage operation failed');
        if (/^\s*(INSERT|UPDATE|DELETE)/.test(sql)) writes++;
      };
      await expect(runScheduled(env, Date.parse(RUN))).rejects.toThrow(/not started: state read/);
      d1.onStatement = null;
      expect(writes).toBe(0);
      expect(saved()).toEqual(before);
    });

    it('counts users over a window as a scan would, and a container seen once as a run', async () => {
      // Eight days of machines, the window ending Oct 4 (counted on Oct 8).
      const END = '2026-10-04';
      const back = (n: number): string => utcDay(Date.parse(`${END}T00:00:00Z`) - n * 24 * 60 * MINUTE);
      const add = (machine: string, days: number[], opts: { installed?: number; container?: boolean; ci?: boolean } = {}): void => {
        for (const n of days) {
          db.prepare('INSERT INTO machine_days (machine_id, day, prod, container) VALUES (?, ?, ?, ?)').run(machine, back(n), opts.ci ? 0n : 1n, opts.container ? 1n : 0n);
        }
        db.prepare('INSERT INTO machine_first_seen (machine_id, first_day, installed_day) VALUES (?, ?, ?)').run(
          machine,
          back(Math.max(...days)),
          opts.installed === undefined ? null : back(opts.installed),
        );
      };
      add('a0000000-0000-4000-8000-000000000001', [0, 1, 2, 3, 4], { installed: 4 }); // a user every working day
      add('a0000000-0000-4000-8000-000000000002', [0, 3], { installed: 10 }); // a user, twice
      add('a0000000-0000-4000-8000-000000000003', [2], { installed: 2 }); // installed, seen once
      add('a0000000-0000-4000-8000-000000000004', [1]); // a sandbox that indexed once
      add('a0000000-0000-4000-8000-000000000005', [0, 1, 2]); // comes back, never installed
      add('a0000000-0000-4000-8000-000000000006', [1], { installed: 1, container: true }); // installed in an image, run once
      add('a0000000-0000-4000-8000-000000000007', [0, 5], { installed: 5, container: true }); // a dev container somebody works in
      add('a0000000-0000-4000-8000-000000000008', [0, 1], { installed: 1, ci: true }); // CI
      add('a0000000-0000-4000-8000-000000000009', [3], { installed: -2 }); // became a user after the window ended
      db.prepare(`INSERT INTO rollup_state (key, value, updated_at) VALUES ('proof_scan', 'done', ''), ('proof_records_from', '', '')`).run();
      // An event on the last day, so that the event counts (which say how far the charts are counted) reach it.
      numbered(
        `INSERT INTO events (received_at, ts, day, event, machine_id, props) VALUES (?1 || 'T10:00:00.000Z', NULL, ?1, 'index', ?2, '{}')`,
      ).run(END, 'a0000000-0000-4000-8000-000000000001');

      await nightly('2026-10-08T00:30:00Z');
      expect(
        one(`SELECT machines, prod_machines, returning_machines, user_machines, returning_users, regular_users, container_machines
               FROM window_machines WHERE day = ? AND window_days = 7`, END),
      ).toEqual({
        machines: 9,
        prod_machines: 8,
        returning_machines: 4,
        // 1, 2, 3 and the dev container; not the sandbox, the image run once, CI, or the late install.
        user_machines: 4,
        returning_users: 3,
        regular_users: 1,
        container_machines: 2,
      });

      at('2026-10-08T09:00:00Z');
      expect(await api('/api/summary?from=2026-10-02&to=2026-10-08')).toMatchObject({
        machines_window: { days: 7, through: END },
        users: 4,
        returning_users: 3,
        regular_users: 1,
        production_users: 8,
        container_machines: 2,
      });
      // The daily chart draws users beside every machine, and a day counted before users were as a gap.
      db.prepare(`UPDATE daily_machines SET user_machines = NULL WHERE day = ?`).run(back(3));
      const daily = await api(`/api/timeseries?metric=production_users&from=${back(3)}&to=${back(1)}`);
      expect(daily).toMatchObject({ title: 'Daily users' });
      expect((daily.datasets as Array<{ label: string; data: unknown[] }>).map((d) => [d.label, d.data])).toEqual([
        // The container run on the last of the three days is a machine that day, and not a user.
        ['Users', [null, 2, 1]],
        ['All machines outside CI', [3, 3, 4]],
      ]);
    });
  });

  // -------------------------------------------------------------------------
  // 7. Retention and activation are counted per cohort, and read back the same
  // -------------------------------------------------------------------------

  describe('cohorts', () => {
    const RUN = '2026-10-05T00:30:00Z';
    const RANGE = 'from=2026-09-05&to=2026-10-05';

    /** The retention curve as the dashboard used to work it out: a join over the whole range. */
    function joined(from: string, to: string): Map<number, number> {
      const rows = db
        .prepare(
          `SELECT CAST(julianday(d.day) - julianday(f.first_day) AS INTEGER) AS k, count(DISTINCT d.machine_id) AS machines
             FROM machine_first_seen f JOIN machine_days d ON d.machine_id = f.machine_id
            WHERE f.first_day BETWEEN ? AND ? AND d.day >= f.first_day AND d.day <= date(f.first_day, '+14 days')
            GROUP BY k`,
        )
        .all(from, to) as Array<{ k: number; machines: number }>;
      return new Map(rows.map((r) => [Number(r.k), Number(r.machines)]));
    }

    beforeEach(async () => {
      // Three cohorts. M1 comes back on days 1 and 3 and indexes on day 2; M2 never
      // returns and never indexes; M3 indexes the day it arrives.
      at('2026-09-28T12:00:00Z');
      expect(await post(M1, [install('2026-09-28T11:00:00Z')])).toBe(204);
      expect(await post(M2, [install('2026-09-28T11:30:00Z')])).toBe(204);
      at('2026-09-29T12:00:00Z');
      expect(await post(M1, [usage('2026-09-29', 2)])).toBe(204);
      at('2026-09-30T12:00:00Z');
      expect(await post(M1, [index('2026-09-30T11:00:00Z')])).toBe(204);
      at('2026-10-01T12:00:00Z');
      expect(await post(M1, [usage('2026-10-01', 1)])).toBe(204);
      at('2026-10-03T12:00:00Z');
      expect(await post(M3, [install('2026-10-03T11:00:00Z'), index('2026-10-03T11:05:00Z')])).toBe(204);
    });

    it('reads the retention curve off the cohort counts, equal to the join it replaces', async () => {
      await nightly(RUN);
      at('2026-10-05T09:00:00Z');
      const reads: string[] = [];
      d1.onStatement = (sql) => void reads.push(sql);
      const curve = await api(`/api/retention?${RANGE}`);
      d1.onStatement = null;
      expect(reads.filter((sql) => /machine_days|machine_first_seen/.test(sql))).toEqual([]);

      const expected = joined('2026-09-05', '2026-10-05');
      const rows = curve.rows as Array<{ day: number; retained: number; eligible: number }>;
      expect(curve.cohort).toBe(3);
      for (const row of rows) expect(row.retained, `day ${row.day}`).toBe(expected.get(row.day) ?? 0);
      // Day 0 is everyone; M1 is back on days 1, 2 and 3 of its cohort.
      expect(rows.slice(0, 4).map((r) => r.retained)).toEqual([3, 1, 1, 1]);
      // Day 1 can only be asked of a cohort that has had a day: all three have.
      expect(rows[1]!.eligible).toBe(3);
      // Day 6 has happened for Sep 28's cohort alone, and day 7 for none: the counts
      // run through Oct 4.
      expect(rows[6]!.eligible).toBe(2);
      expect(rows[7]!.eligible).toBe(0);
    });

    it('leaves a cohort out of a day it has not finished, in the count as in the base', async () => {
      // Yesterday's cohort: four machines, all of them back in the first minutes of today.
      const NEW = [11, 12, 13, 14].map((n) => `00000000-0000-4000-8000-0000000000${n}`);
      at('2026-10-04T12:00:00Z');
      for (const machine of NEW) expect(await post(machine, [install('2026-10-04T11:00:00Z')])).toBe(204);
      at('2026-10-05T00:10:00Z');
      for (const machine of NEW) expect(await post(machine, [index('2026-10-05T00:05:00Z')])).toBe(204);
      await nightly(RUN);
      // The counts hold their day 1, which is today...
      expect(one(`SELECT machines FROM cohort_retention WHERE first_day = '2026-10-04' AND k = 1`)).toEqual({ machines: 4 });

      at('2026-10-05T09:00:00Z');
      const rows = (await api(`/api/retention?${RANGE}`)).rows as Array<{ day: number; retained: number; eligible: number; rate: number }>;
      // ...and the curve does not: day 1 is asked of the three machines that have had
      // one, and one of them came back. Counting the four over that base read 167%.
      expect(rows[1]).toMatchObject({ eligible: 3, retained: 1 });
      expect(rows[1]!.rate).toBeCloseTo(1 / 3);
      expect(rows[0]).toMatchObject({ eligible: 7, retained: 7 });
    });

    it('drops the counts of a cohort that a late upload emptied', async () => {
      await nightly(RUN);
      expect(one(`SELECT machines FROM cohort_retention WHERE first_day = '2026-10-03' AND k = 0`)).toEqual({ machines: 1 });

      // M3 turns out to have been used the day before it installed: its first day moves.
      at('2026-10-05T12:00:00Z');
      expect(await post(M3, [usage('2026-10-02', 1)])).toBe(204);
      await nightly('2026-10-06T00:30:00Z');
      expect(one(`SELECT count(*) AS n FROM cohort_retention WHERE first_day = '2026-10-03'`)?.n).toBe(0);
      expect(one(`SELECT machines FROM cohort_activation WHERE first_day = '2026-10-03' AND delay = -1`)).toEqual({ machines: 0 });
      expect(one(`SELECT machines FROM cohort_retention WHERE first_day = '2026-10-02' AND k = 1`)).toEqual({ machines: 1 });
    });

    it('reads the funnel off the cohort counts, and moves a machine when it indexes later', async () => {
      await nightly(RUN);
      at('2026-10-05T09:00:00Z');
      const reads: string[] = [];
      d1.onStatement = (sql) => void reads.push(sql);
      const funnel = await api(`/api/activation?${RANGE}&window=7`);
      d1.onStatement = null;
      expect(reads.filter((sql) => /machine_first_seen/.test(sql))).toEqual([]);
      // M1 (two days later) and M3 (the same day) indexed within a week; M2 did not.
      expect(funnel).toMatchObject({ installs: 3, activated: 2, dropped: 1, covered_through: '2026-10-04' });
      // Within one day, only M3 had.
      expect(await api(`/api/activation?${RANGE}&window=1`)).toMatchObject({ installs: 3, activated: 1 });

      // M2 indexes a week after its first day. The next day's recount moves it out of "never".
      at('2026-10-05T15:00:00Z');
      expect(await post(M2, [index('2026-10-05T14:00:00Z')])).toBe(204);
      await nightly('2026-10-06T00:30:00Z');
      at('2026-10-06T09:00:00Z');
      expect(await api(`/api/activation?${RANGE}&window=7`)).toMatchObject({ installs: 3, activated: 3, dropped: 0 });
      expect(one(`SELECT sum(machines) AS n FROM cohort_activation WHERE first_day = '2026-09-28' AND delay = -1`)?.n).toBe(0);
      expect(one(`SELECT machines FROM cohort_activation WHERE first_day = '2026-09-28' AND delay = 7`)).toEqual({ machines: 1 });
    });

    it('charts new users from the cohort counts, with today a gap and not a zero', async () => {
      // A sandbox that indexed on Oct 3 and was never set up for an agent: a new machine, not a new user.
      at('2026-10-03T13:00:00Z');
      expect(await post('00000000-0000-4000-8000-00000000000a', [index('2026-10-03T12:30:00Z')])).toBe(204);
      await nightly(RUN);
      at('2026-10-05T09:00:00Z');
      // A machine installed today, after the run.
      expect(await post('00000000-0000-4000-8000-000000000009', [install('2026-10-05T08:00:00Z')])).toBe(204);
      const series = await api('/api/timeseries?metric=new_installs&from=2026-10-02&to=2026-10-05');
      expect(series).toMatchObject({ title: 'New users', covered_through: '2026-10-04' });
      expect((series.datasets as Array<{ data: unknown[] }>)[0]!.data).toEqual([0, 1, 0, null]);
      // The summary adds the days after the newest cohort from the index: one small read.
      expect(await api('/api/summary?from=2026-09-29&to=2026-10-05')).toMatchObject({ new_users: 2, new_users_through: '2026-10-05' });
      // The sandbox is in no cohort, so it is in no retention curve or funnel either.
      expect(one(`SELECT coalesce(sum(machines), 0) AS n FROM cohort_activation WHERE first_day = '2026-10-03'`)?.n).toBe(1);
      expect(one(`SELECT machines FROM cohort_retention WHERE first_day = '2026-10-03' AND k = 0`)).toEqual({ machines: 1 });
    });

    it('fills in an old cohort that was never counted, once', async () => {
      // A day from before the cohort tables existed, older than the nightly recount
      // reaches: active, rolled up, never counted.
      const OLD = '2026-07-20';
      db.prepare('INSERT INTO machine_days (machine_id, day, prod) VALUES (?, ?, 1)').run('00000000-0000-4000-8000-000000000008', OLD);
      db.prepare('INSERT INTO machine_first_seen (machine_id, first_day, fresh_install_day, installed_day) VALUES (?, ?, ?, ?)').run(
        '00000000-0000-4000-8000-000000000008',
        OLD,
        OLD,
        OLD,
      );
      db.prepare('INSERT INTO daily_machines (day, machines, prod_machines) VALUES (?, 1, 1)').run(OLD);

      const first = await nightly(RUN);
      expect(Number(first.summary!.cohorts_backfilled)).toBeGreaterThanOrEqual(1);
      expect(one(`SELECT machines FROM cohort_retention WHERE first_day = ? AND k = 0`, OLD)).toEqual({ machines: 1 });
      expect(one(`SELECT machines FROM cohort_activation WHERE first_day = ? AND delay = -1`, OLD)).toEqual({ machines: 1 });

      // Counted days are not asked for again, a day with no new machine among them.
      const second = await nightly('2026-10-05T01:30:00Z');
      expect(second.summary).toMatchObject({ cohorts_backfilled: 0 });
    });
  });
});
