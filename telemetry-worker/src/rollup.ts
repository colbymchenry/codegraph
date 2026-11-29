/**
 * codegraph telemetry — rollups + raw-event retention purge.
 *
 * Public for the same reason the ingest path is: this is every read and every write
 * we make over the stored events, including the one that deletes them.
 *
 * Driven by the cron trigger in wrangler.jsonc, once an hour. Most of the work is
 * due once a day and the first run after midnight UTC does it; the other runs find
 * nothing to do, carry on with what an earlier one could not finish, or, every six
 * hours, count yesterday again as it arrives.
 *
 * 1. PURGE raw `events` and `usage_daily` rows past the retention window, in small
 *    bounded batches — first, so nothing else can push it out of a run. Rollups are
 *    kept forever, so only ad-hoc drill-down has a horizon; `machine_days` and
 *    `machine_first_seen` are never purged, because retention cohorts need the full
 *    history and they are two orders of magnitude smaller than the raw rows.
 *
 * 2. ROLL UP the just-completed UTC day into `daily_machines`, `daily_event_counts`,
 *    `daily_dim_counts` and `machine_first_seen.first_index_day` — and the six days
 *    before it again, and the days 14 and 31 back, because a client ships a day's
 *    usage only once that day is over, with the first process it runs afterwards: a
 *    day keeps growing for a week and more after it ends. Plus any earlier day a
 *    failed run missed.
 *    Every write is an upsert that OVERWRITES the recomputed value rather than adding
 *    to it (or, for first_index_day, only ever lowers it), so re-running a day is a
 *    no-op and never double-counts.
 *
 * 3. COUNT the machines of each trailing window (`window_machines`) and each
 *    cohort's retention and activation (`cohort_retention`, `cohort_activation`),
 *    which the dashboard used to work out from `machine_days` on every page load.
 *
 * `POST /admin/rollup` re-runs a day (or a short range) on demand for backfill and
 * repair, guarded by the ADMIN_TOKEN secret. Like everything else here it makes no
 * outbound requests — the only thing this worker talks to is its own D1 database.
 */

/** Raw-event retention when RETENTION_DAYS is unset or nonsense. Storage-bound — see README. */
export const DEFAULT_RETENTION_DAYS = 90;
/**
 * How many completed days each night's run rolls up again. A day is not whole when
 * it ends: the client uploads usage for completed days only, so a machine's counters
 * for a day arrive with the first process it runs after that UTC day, which is the
 * next morning for most, Monday for a Friday, and later for a few. Three days, as
 * this once was, froze every day short of its machines and Fridays by a quarter.
 */
export const ROLLUP_LOOKBACK_DAYS = 7;
/**
 * Two later passes over a day: at two weeks for most of what a week missed, and at
 * 31 days, when ingest (which takes events up to 30 days old) can add nothing more.
 */
export const ROLLUP_SETTLE_AGES = [14, 31] as const;
/**
 * Yesterday is rolled up again this often, with the windows that end on it. At the
 * first run after midnight it holds little but what long-running processes sent at
 * the turn of the day; the rest arrives as machines are next used.
 */
export const FRESH_EVERY_MS = 6 * 60 * 60_000;
/** Widest range one manual /admin/rollup call will attempt. */
export const MAX_MANUAL_DAYS = 31;
/** How long one manual /admin/rollup call keeps starting days. */
const MANUAL_BUDGET_MS = 4 * 60_000;
/** Most missed days one nightly run catches up on, newest first; the next night takes the rest. */
export const MAX_CATCHUP_DAYS = 31;
/**
 * How long into a run it still starts new work. Cloudflare ends a Cron Trigger after
 * 15 minutes of wall-clock time; past this point the run starts nothing new, and the
 * 5 minutes left cover the step already in flight, its retries and the summary line.
 * What did not fit is left as it was, so the next run carries on from there.
 */
export const RUN_BUDGET_MS = 10 * 60_000;
/**
 * Queries one run makes at most. D1 allows 1,000 per Worker invocation (a batch
 * counts as one) and fails the rest; the margin is for the retries and the last
 * writes of a run that stops here.
 */
export const MAX_RUN_QUERIES = 900;

/** Rows per purge DELETE: D1 asks for large deletes in batches of about a thousand. */
const PURGE_EVENT_ROWS = 1_000;
/** Machines per `usage_daily` purge DELETE; a machine has two or three counters a day. */
const PURGE_USAGE_MACHINES = 400;
/** DELETEs per purge round trip. */
const PURGE_STATEMENTS = 3;
/** Ceiling on one run's purge round trips, for events and again for usage counters. */
const PURGE_MAX_ROUND_TRIPS = 60;
/** …and on the time it takes from the run. Hourly, this is several days of ingest a day. */
const PURGE_BUDGET_MS = 2 * 60_000;

const DAY_MS = 86_400_000;

/** UTC YYYY-MM-DD — the key every event, rollup and chart is bucketed on. */
export function utcDay(atMs: number): string {
  return new Date(atMs).toISOString().slice(0, 10);
}

/** Rejects both the wrong shape and impossible dates (`2026-02-31` round-trips as `2026-03-03`). */
export function isValidDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const t = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(t) && utcDay(t) === day;
}

/** Configured retention, clamped to something sane; falls back to the default. */
export function retentionDays(env: Env): number {
  const raw = Number(env.RETENTION_DAYS);
  return Number.isInteger(raw) && raw >= 1 && raw <= 3650 ? raw : DEFAULT_RETENTION_DAYS;
}

/** Oldest day kept: everything strictly before this is purged. */
export function retentionCutoff(atMs: number, keepDays: number): string {
  return utcDay(atMs - keepDays * DAY_MS);
}

// ---------------------------------------------------------------------------
// The rollup statements
// ---------------------------------------------------------------------------
// One `INSERT … SELECT … ON CONFLICT DO UPDATE` per table or dimension: the whole
// aggregation happens inside D1, so no event row ever crosses the wire. Each takes
// exactly one bound parameter — the day.
//
// Lifecycle events (install / index / uninstall) are one `events` row each, so their
// volume is count(*). Usage is NOT in `events`: the ingest worker adds every
// usage_rollup counter into `usage_daily` (one row per machine × day × tool), so the
// usage figures are sums over that table — its `count` is calls, and counting its
// rows would report "machines that used the tool" instead.
//
// Adding a breakdown is a line in DIM_STATEMENTS, never a migration — that is
// what the generic (dim, value) shape of daily_dim_counts buys.

/** Lifecycle events only; usage comes from `usage_daily`. */
const LIFECYCLE = ` AND e.event <> 'usage_rollup'`;

const DIM_CONFLICT = `ON CONFLICT (day, event, dim, value) DO UPDATE
     SET count = excluded.count, machines = excluded.machines`;

const prop = (name: string): string => `json_extract(e.props, '$.${name}')`;
const quoted = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(', ');
const onlyEvents = (...events: readonly string[]): string => ` AND e.event IN (${quoted(events)})`;

/** One dimension whose value is a scalar column or a scalar prop. */
function dimStatement(dim: string, value: string, where = LIFECYCLE): string {
  return `INSERT INTO daily_dim_counts (day, event, dim, value, count, machines)
   SELECT e.day, e.event, '${dim}', CAST(${value} AS TEXT), count(*), count(DISTINCT e.machine_id)
     FROM events e
    WHERE e.day = ? AND ${value} IS NOT NULL AND ${value} <> ''${where}
    GROUP BY e.day, e.event, ${value}
   ${DIM_CONFLICT}`;
}

/**
 * One usage dimension, from a `usage_daily` column. Absent values are stored as ''
 * (they are part of the primary key), so '' is what gets skipped. `where` narrows
 * the rows further — name_error keeps only counters that saw an error.
 */
function usageDimStatement(dim: string, column: string, total = 'count', where = ''): string {
  return `INSERT INTO daily_dim_counts (day, event, dim, value, count, machines)
   SELECT day, 'usage_rollup', '${dim}', ${column}, sum(${total}), count(DISTINCT machine_id)
     FROM usage_daily
    WHERE day = ? AND ${column} <> ''${where}
    GROUP BY day, ${column}
   ${DIM_CONFLICT}`;
}

/**
 * One dimension unnested from a JSON array prop — one row per element, so an index
 * of a TypeScript+Go repo counts once under each language. `json_each` over a path
 * the props do not have yields no rows, which is exactly the wanted behaviour for
 * events that omit the array.
 */
function arrayDimStatement(dim: string, path: string, events: readonly string[]): string {
  return `INSERT INTO daily_dim_counts (day, event, dim, value, count, machines)
   SELECT e.day, e.event, '${dim}', CAST(j.value AS TEXT), count(*), count(DISTINCT e.machine_id)
     FROM events e, json_each(e.props, '${path}') j
    WHERE e.day = ? AND e.event IN (${quoted(events)}) AND j.value <> ''
    GROUP BY e.day, e.event, j.value
   ${DIM_CONFLICT}`;
}

/**
 * Rebuilt from `machine_days`, not from `events`: that table is never purged, so this
 * number stays right for days whose raw rows are long gone. `prod` is already the
 * per-machine-day maximum the ingest path maintains (0 only if every event that
 * machine sent that day carried ci = 1).
 *
 * So this is also the one rollup that can still be rebuilt for a day whose raw events
 * are long gone.
 */
const DAILY_MACHINES = `INSERT INTO daily_machines (day, machines, prod_machines)
   SELECT day, count(*), coalesce(sum(prod), 0) FROM machine_days WHERE day = ? GROUP BY day
   ON CONFLICT (day) DO UPDATE
     SET machines = excluded.machines, prod_machines = excluded.prod_machines`;

/**
 * The activation funnel's input: each machine's first index day, lowered to this day
 * if the machine indexed on it and has no earlier index on record. The dashboard reads
 * it straight off `machine_first_seen`, which keeps the funnel off raw `events` (a
 * cohort join there took most of a minute per week of cohorts) and past the purge.
 *
 * The ingest path lowers it the same way as each index event is stored (src/index.ts),
 * because a run that uploads late lands on a day this cron has stopped re-rolling. This
 * statement is what fills it for events stored before that, and what a backfill re-runs.
 *
 * Only rows that actually move are written, so re-running a day is free. `?1` is the
 * day; `?2` and `?3` bound the machine ids one statement takes (machineIdRanges), so
 * that a catch-up day moving tens of thousands of rows does it in pieces.
 */
const FIRST_INDEX_DAY = `UPDATE machine_first_seen
   SET first_index_day = ?1
 WHERE machine_id >= ?2 AND machine_id < ?3
   AND (first_index_day IS NULL OR first_index_day > ?1)
   AND machine_id IN (SELECT machine_id FROM events WHERE day = ?1 AND event = 'index')`;

/**
 * What says a day is done, written last and in one transaction (rollupDay): its
 * event counts, which the dashboard reads as "counted through this day", and its
 * `daily_machines` row, which the catch-up reads as "rolled up".
 */
const DAY_MARKERS: readonly string[] = [
  `INSERT INTO daily_event_counts (day, event, count, machines)
   SELECT e.day, e.event, count(*), count(DISTINCT e.machine_id)
     FROM events e
    WHERE e.day = ?${LIFECYCLE}
    GROUP BY e.day, e.event
   ON CONFLICT (day, event) DO UPDATE
     SET count = excluded.count, machines = excluded.machines`,
  `INSERT INTO daily_event_counts (day, event, count, machines)
   SELECT day, 'usage_rollup', sum(count), count(DISTINCT machine_id)
     FROM usage_daily
    WHERE day = ?
    GROUP BY day
   ON CONFLICT (day, event) DO UPDATE
     SET count = excluded.count, machines = excluded.machines`,
  DAILY_MACHINES,
];

/** The breakdowns of a day, each one statement over that day's rows. */
const DIM_STATEMENTS: readonly string[] = [
  // Envelope dimensions — every event type carries them.
  dimStatement('os', 'e.os'),
  dimStatement('arch', 'e.arch'),
  dimStatement('codegraph_version', 'e.codegraph_version'),
  dimStatement('node_major', 'e.node_major'),
  usageDimStatement('os', 'os'),
  usageDimStatement('arch', 'arch'),
  usageDimStatement('codegraph_version', 'codegraph_version'),
  usageDimStatement('node_major', 'node_major'),

  // Event-specific scalar props.
  dimStatement('file_count_bucket', prop('file_count_bucket'), onlyEvents('index')),
  dimStatement('duration_bucket', prop('duration_bucket'), onlyEvents('index')),
  dimStatement('scope', prop('scope'), onlyEvents('install')),
  // `kind` is fresh/upgrade/reinstall on install and mcp_tool/cli_command on
  // usage_rollup; `event` is part of the primary key, so both live here without colliding.
  dimStatement('kind', prop('kind'), onlyEvents('install')),
  usageDimStatement('kind', 'kind'),
  usageDimStatement('name', 'name'),
  usageDimStatement('client_name', 'client_name'),

  // Array props.
  arrayDimStatement('language', '$.languages', ['index']),
  arrayDimStatement('target', '$.targets', ['install', 'uninstall']),

  // Errors per tool/command. Not in the migration's documented dim list because dims
  // are a cron concern rather than a schema one, but rolled up because it is the one
  // usage number that is gone for good after the purge. Only counters with at least
  // one error count, so `count` is errors and `machines` is the machines that saw one
  // — NOT the machines that ran the tool (that is the `name` dim).
  usageDimStatement('name_error', 'name', 'error_count', ' AND error_count > 0'),
];

/** Rollup tables derived from raw `events` / `usage_daily` — the ones `reset` wipes before recomputing. */
const EVENT_DERIVED_TABLES = ['daily_event_counts', 'daily_dim_counts'] as const;

// ---------------------------------------------------------------------------
// Running it
// ---------------------------------------------------------------------------
// D1 runs one query at a time per database, and rate-limits a database that
// "consumed excessive CPU and memory resources over a ten-second period": every
// query is then refused as "D1 DB is overloaded" until it has rested. A day's
// rollup used to be one batch of two dozen aggregations, seconds of scans back
// to back once the tables had grown, with the ingest path writing beside it.
// From 2026-11-03 no run finished one, and none reached the purge behind them.
//
// So nothing here asks for much at once. Every step is one statement or a small
// batch of them, the lane rests after each for twice the time the database spent
// on it, and a refusal is waited out and retried: every write is an upsert that
// overwrites, so running a statement twice is free. A run that cannot finish
// stops starting work and the next one, an hour later, carries on.

/** Statements per round trip. A batch counts as one query against D1's per-invocation limit. */
const DAY_BATCH = 3;

/** What D1 says when it wants the caller to come back later; anything else is a real failure. */
const RETRYABLE = /overloaded|was reset|to be reset|reset because|Network connection lost|Replica disconnected|transient issue/i;
/** Waits before the second, third and fourth attempt. The rate limit's window is ten seconds. */
const RETRY_WAITS_MS = [3_000, 12_000, 25_000] as const;
/** How long the lane rests after a round trip: twice what the database spent, within these bounds. */
const REST_FACTOR = 2;
const REST_MIN_MS = 20;
const REST_MAX_MS = 5_000;

/**
 * How the lane waits. An object so that a test can put its own clock in its place
 * and run an hour of pauses in no time.
 */
export const pacing = {
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * One run's use of the database: it counts the queries, rests after each, and
 * retries the refusals D1 says to retry. `open()` is asked before each new piece
 * of work, so a run ends between steps and never in the middle of one.
 */
export class Lane {
  /** Round trips made, retries included: what D1 counts per invocation. */
  queries = 0;
  /** Round trips that were refused and made again. */
  retries = 0;

  constructor(
    private readonly env: Env,
    /** Epoch ms after which no new work starts. */
    readonly deadline: number,
    private readonly maxQueries = MAX_RUN_QUERIES,
  ) {}

  /** Whether there is time and query allowance left to start another step. */
  open(): boolean {
    return Date.now() < this.deadline && this.queries < this.maxQueries;
  }

  /** One round trip: the statements run in order, in one implicit transaction. */
  async batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    for (let attempt = 0; ; attempt++) {
      this.queries++;
      try {
        const results = await this.env.DB.batch(statements);
        const spent = results.reduce((total, r) => total + (r.meta?.duration ?? 0), 0);
        await pacing.sleep(Math.min(REST_MAX_MS, Math.max(REST_MIN_MS, REST_FACTOR * spent)));
        return results;
      } catch (err) {
        const wait = RETRY_WAITS_MS[attempt];
        if (wait === undefined || !RETRYABLE.test(String(err))) throw err;
        this.retries++;
        await pacing.sleep(wait);
      }
    }
  }

  /** The first row of one statement, or null. */
  async first<T>(statement: D1PreparedStatement): Promise<T | null> {
    const [result] = await this.batch([statement]);
    return ((result?.results ?? [])[0] as T | undefined) ?? null;
  }

  /** Every row of one statement. */
  async all<T>(statement: D1PreparedStatement): Promise<T[]> {
    const [result] = await this.batch([statement]);
    return (result?.results ?? []) as unknown as T[];
  }
}

const changesOf = (results: readonly D1Result[]): number =>
  results.reduce((total, r) => total + (r.meta?.changes ?? 0), 0);

function chunked<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * The whole space of machine ids cut into `2 ** (4 * hexDigits)` ranges by their
 * first hex digits, each a `[from, before)` pair for `machine_id >= ? AND
 * machine_id < ?`. Ids are random UUIDs, so the ranges are even; the first starts
 * below every string and the last ends above every one, so an id that is not
 * lowercase hex still falls in exactly one.
 */
export function machineIdRanges(hexDigits: 1 | 2): Array<[string, string]> {
  const count = 16 ** hexDigits;
  const bound = (i: number): string => (i === 0 ? '' : i === count ? '￿' : i.toString(16).padStart(hexDigits, '0'));
  return Array.from({ length: count }, (_, i) => [bound(i), bound(i + 1)] as [string, string]);
}

export interface DayResult {
  day: string;
  /** Rollup rows written for the day. */
  rows: number;
  /** Day is past the retention window — a `reset` on it is ignored (see below). */
  pastRetention: boolean;
  /**
   * The run's time or query allowance ended before the day was finished, so its
   * markers were not written: the next run starts the day again (and carries on
   * from the last chunk of a legacy fold, which is already committed).
   */
  deferred: boolean;
}

/**
 * Recompute every rollup for one UTC day, a few statements per round trip.
 *
 * The day's markers are written last and together: its `daily_event_counts` rows,
 * which the dashboard reads as "counted through this day", and its
 * `daily_machines` row, which the catch-up reads as "this day was rolled up". A
 * day that stops partway therefore still counts as missed, and a chart never
 * presents it as counted while a breakdown is still short.
 *
 * Plain (upsert-only) runs are safe on any day: a day whose raw events are already
 * purged selects nothing, so nothing is written and the rollups it earned while the
 * events were still around survive untouched. That is what keeps rollups permanent.
 *
 * `reset` drops the day's event-derived rollup rows and its markers first instead
 * of upserting over them — repair for when the dimension list itself changes and a
 * value that no longer exists would otherwise linger. It is IGNORED past the
 * retention window, where it would delete rows and then find no events to rebuild
 * them from: silently blanking a real day is the one irreversible thing this file
 * could do.
 */
export async function rollupDay(
  lane: Lane,
  env: Env,
  day: string,
  opts: { cutoff: string; reset?: boolean },
): Promise<DayResult> {
  const pastRetention = day < opts.cutoff;
  const deferred = (rows: number): DayResult => ({ day, rows, pastRetention, deferred: true });

  const fold = await foldLegacyUsage(lane, env, day);
  if (!fold.complete) return deferred(0);

  let rows = 0;
  if (opts.reset && !pastRetention) {
    await lane.batch(
      [...EVENT_DERIVED_TABLES, 'daily_machines'].map((table) =>
        env.DB.prepare(`DELETE FROM ${table} WHERE day = ?`).bind(day),
      ),
    );
  }

  for (const group of chunked(DIM_STATEMENTS, DAY_BATCH)) {
    if (!lane.open()) return deferred(rows);
    rows += changesOf(await lane.batch(group.map((sql) => env.DB.prepare(sql).bind(day))));
  }

  // A catch-up day can move tens of thousands of first index days, and D1 wants a
  // large UPDATE in pieces: one sixteenth of the machines per statement.
  for (const group of chunked(machineIdRanges(1), DAY_BATCH + 1)) {
    if (!lane.open()) return deferred(rows);
    rows += changesOf(
      await lane.batch(group.map(([from, before]) => env.DB.prepare(FIRST_INDEX_DAY).bind(day, from, before))),
    );
  }

  // The machines first seen that day, as a cohort (see "Cohorts" below): counted with
  // the day, so that a day rolled up by hand or caught up weeks late has its cohort
  // on the dashboard at once and not when the cron next looks for missing ones.
  if (!lane.open()) return deferred(rows);
  await rollupCohort(lane, env, day);

  if (!lane.open()) return deferred(rows);
  rows += changesOf(await lane.batch(DAY_MARKERS.map((sql) => env.DB.prepare(sql).bind(day))));
  return { day, rows, pastRetention, deferred: false };
}

// ---------------------------------------------------------------------------
// Legacy usage rows
// ---------------------------------------------------------------------------
// Before migrations/0003, every usage_rollup event was its own `events` row — about
// 3.8M a day by August 2026, because clients upload a counter per process rather
// than per day, and enough to fill the database. These statements fold one day's
// worth of those rows into `usage_daily`, adding counts the same way the ingest path
// does, and delete them in the same transaction, so a count is never in both places
// and never in neither. rollupDay runs it first, which makes re-running the rollup
// over old days the whole migration; once a day has no legacy rows left it costs
// one indexed probe.

/** Rows folded per transaction — bounded so one GROUP BY + DELETE stays well inside D1's limits. */
const LEGACY_CHUNK_ROWS = 50_000;
/** Ceiling per day (the worst day on record had ~3.9M rows). */
const LEGACY_MAX_CHUNKS = 200;

const LEGACY_FOLD = `INSERT INTO usage_daily (
    day, machine_id, kind, name, client_name, client_version,
    codegraph_version, os, arch, node_major, count, error_count)
  SELECT day, machine_id,
         coalesce(json_extract(props, '$.kind'), ''),
         coalesce(json_extract(props, '$.name'), ''),
         coalesce(json_extract(props, '$.client_name'), ''),
         coalesce(json_extract(props, '$.client_version'), ''),
         coalesce(codegraph_version, ''), coalesce(os, ''), coalesce(arch, ''),
         coalesce(CAST(node_major AS TEXT), ''),
         sum(coalesce(json_extract(props, '$.count'), 0)),
         sum(coalesce(json_extract(props, '$.error_count'), 0))
    FROM events
   WHERE day = ?1 AND event = 'usage_rollup' AND id < ?2
   GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10
  ON CONFLICT (day, machine_id, kind, name, client_name, client_version, codegraph_version, os, arch, node_major)
  DO UPDATE SET count = usage_daily.count + excluded.count,
                error_count = usage_daily.error_count + excluded.error_count`;

const LEGACY_DELETE = `DELETE FROM events WHERE day = ?1 AND event = 'usage_rollup' AND id < ?2`;

export interface FoldResult {
  /** Legacy rows moved into usage_daily by this call. */
  moved: number;
  /** False when the run's allowance ended with rows still to fold; the next call carries on. */
  complete: boolean;
}

/**
 * Folds any legacy usage rows for `day` into usage_daily, a chunk per transaction.
 * It starts no chunk once the lane has closed: each chunk commits on its own and
 * always takes the oldest rows left, so stopping between two loses nothing and the
 * next call simply continues.
 */
export async function foldLegacyUsage(lane: Lane, env: Env, day: string): Promise<FoldResult> {
  const any = await lane.first<{ hit: number }>(
    env.DB.prepare(`SELECT 1 AS hit FROM events WHERE day = ? AND event = 'usage_rollup' LIMIT 1`).bind(day),
  );
  if (!any) return { moved: 0, complete: true };

  let moved = 0;
  for (let chunk = 0; chunk < LEGACY_MAX_CHUNKS; chunk++) {
    if (!lane.open()) return { moved, complete: false };
    // Always the oldest remaining rows: everything below the next chunk's first id.
    // Rows folded by earlier chunks are gone, so there is no cursor to carry.
    const next = await lane.first<{ id: number }>(
      env.DB.prepare(
        `SELECT id FROM events WHERE day = ? AND event = 'usage_rollup' ORDER BY id LIMIT 1 OFFSET ${LEGACY_CHUNK_ROWS}`,
      ).bind(day),
    );
    const below = next?.id ?? Number.MAX_SAFE_INTEGER;
    const [, deleted] = await lane.batch([
      env.DB.prepare(LEGACY_FOLD).bind(day, below),
      env.DB.prepare(LEGACY_DELETE).bind(day, below),
    ]);
    moved += deleted?.meta?.changes ?? 0;
    if (!next) return { moved, complete: true };
  }
  throw new Error(`legacy usage fold for ${day} did not finish within ${LEGACY_MAX_CHUNKS} chunks`);
}

export interface PurgeResult {
  /** Everything strictly before this day was deleted. */
  cutoff: string;
  deleted: number;
  /** usage_daily rows past the window — per-machine counters, so they expire with the events. */
  usageDeleted: number;
  /** Round trips spent deleting. */
  batches: number;
  /** Stopped at this run's ceiling with rows still due — the next run takes them. */
  capped: boolean;
}

/**
 * Delete raw events older than the window, then the usage counters older than it,
 * oldest first and a thousand or so rows per statement, which is the size D1 asks
 * for: one statement used to take a whole day of `usage_daily`, a quarter of a
 * million rows by November 2026. `id` is a rowid alias and the purge only ever
 * removes the oldest rows, so the keyset subquery stays a cheap index range scan
 * on (day, event); `usage_daily` is keyed by day and machine first, so a slice of
 * one day's machines is a primary-key range.
 *
 * Bounded by round trips and by time, so a backlog is worked off over the next
 * runs instead of taking this one's allowance from the rollups.
 */
export async function purgeOldEvents(lane: Lane, env: Env, cutoff: string): Promise<PurgeResult> {
  const until = Math.min(lane.deadline, Date.now() + PURGE_BUDGET_MS);
  const more = (): boolean => lane.open() && Date.now() < until;
  const times = <T>(make: () => T): T[] => Array.from({ length: PURGE_STATEMENTS }, make);

  const delEvents = env.DB.prepare(
    `DELETE FROM events WHERE id IN (SELECT id FROM events WHERE day < ? LIMIT ${PURGE_EVENT_ROWS})`,
  );
  let deleted = 0;
  let batches = 0;
  let capped = false;
  for (let trips = 0; ; trips++) {
    if (trips >= PURGE_MAX_ROUND_TRIPS || !more()) {
      capped = true;
      break;
    }
    batches++;
    const removed = changesOf(await lane.batch(times(() => delEvents.bind(cutoff))));
    deleted += removed;
    if (removed < PURGE_STATEMENTS * PURGE_EVENT_ROWS) break;
  }

  const oldestUsageDay = env.DB.prepare(`SELECT min(day) AS day FROM usage_daily WHERE day < ?`);
  const delUsage = env.DB.prepare(
    `DELETE FROM usage_daily
      WHERE day = ?1
        AND machine_id IN (SELECT DISTINCT machine_id FROM usage_daily WHERE day = ?1 LIMIT ${PURGE_USAGE_MACHINES})`,
  );
  let usageDeleted = 0;
  let day: string | null = null;
  for (let trips = 0; ; trips++) {
    if (trips >= PURGE_MAX_ROUND_TRIPS || !more()) {
      capped = true;
      break;
    }
    batches++;
    if (day === null) {
      day = (await lane.first<{ day: string | null }>(oldestUsageDay.bind(cutoff)))?.day ?? null;
      if (day === null) break;
      continue;
    }
    const oldest: string = day;
    const removed = changesOf(await lane.batch(times(() => delUsage.bind(oldest))));
    usageDeleted += removed;
    // Nothing left of that day: look for the next one.
    if (removed === 0) day = null;
  }
  return { cutoff, deleted, usageDeleted, batches, capped };
}

/**
 * Days that saw activity but never got a rollup: the runs that failed, or the
 * database refused writes. Every active day has `machine_days` rows and every
 * rolled-up day has a `daily_machines` row, so the difference is exactly the missed
 * days — a day nobody was active on is in neither, and needs nothing.
 *
 * Without this, the cron only ever looks a week back, so one bad fortnight leaves a
 * permanent hole that someone has to notice and backfill by hand. Bounded below by
 * the retention cutoff, past which the raw events are gone and there is nothing left
 * to roll up.
 */
async function missedDays(lane: Lane, env: Env, cutoff: string, before: string): Promise<string[]> {
  const rows = await lane.all<{ day: string }>(
    env.DB.prepare(
      `SELECT DISTINCT day FROM machine_days
        WHERE day >= ? AND day < ?
          AND day NOT IN (SELECT day FROM daily_machines)
        ORDER BY day DESC
        LIMIT ${MAX_CATCHUP_DAYS}`,
    ).bind(cutoff, before),
  );
  return rows.map((r) => r.day);
}

// ---------------------------------------------------------------------------
// Machines over a window
// ---------------------------------------------------------------------------
// "How many machines were active in the last 30 days" cannot be had from daily
// counts: a machine active on five days is one machine. The dashboard used to
// count the distinct ids of `machine_days` for its range on every load, twice.
// That is every row of the range, millions of them for 30 days and three times
// that for 90: the 90-day view tripped D1's rate limit, and then every panel
// queued behind it failed with it.
//
// It is counted here once a day instead, for the windows the dashboard offers,
// with one more number the raw count never gave: how many of those machines came
// back. Seven in ten ids seen in a month are seen on exactly one day (a fresh
// container, a cloud sandbox, a CI job that does not set `CI`, an install that
// was tried once), so "machines seen" is no measure of people. A machine seen on
// two days is, at least, the same home directory twice.
//
// `machine_days` is keyed (machine_id, day), so the machines are taken a slice of
// the id space at a time: each slice is a primary-key range, groups by the key
// it is read in, and every machine is in exactly one. The counts of the slices
// simply add up.

/** The trailing windows the dashboard's presets ask for, in days. */
export const WINDOW_DAYS = [7, 14, 30, 90] as const;
const LONGEST_WINDOW = Math.max(...WINDOW_DAYS);
/** Slices per round trip: each reads a 256th of `machine_days`. */
const WINDOW_BATCH = 8;

/**
 * One slice of the machines, counted for every window in one pass over their days.
 * `?1` is the windows' last day, `?2` and `?3` the id range, and the parameters
 * after them the first day of each window, in WINDOW_DAYS order. Per window `w`:
 * `m` machines, `p` of them outside CI on some day of it, and of those `r` seen
 * on two or more days and `g` on five or more.
 */
const WINDOW_SLICE = `SELECT ${WINDOW_DAYS.map(
  (w) =>
    `count(CASE WHEN d${w} > 0 THEN 1 END) AS m${w}, count(CASE WHEN p${w} > 0 THEN 1 END) AS p${w}, ` +
    `count(CASE WHEN p${w} > 0 AND d${w} >= 2 THEN 1 END) AS r${w}, count(CASE WHEN p${w} > 0 AND d${w} >= 5 THEN 1 END) AS g${w}`,
).join(', ')}
   FROM (SELECT ${WINDOW_DAYS.map(
     (w, i) => `sum(day >= ?${i + 4}) AS d${w}, sum(CASE WHEN day >= ?${i + 4} THEN prod ELSE 0 END) AS p${w}`,
   ).join(', ')}
           FROM machine_days
          WHERE machine_id >= ?2 AND machine_id < ?3 AND day >= ?${WINDOW_DAYS.indexOf(LONGEST_WINDOW as (typeof WINDOW_DAYS)[number]) + 4} AND day <= ?1
          GROUP BY machine_id)`;

const WINDOW_UPSERT = `INSERT INTO window_machines
     (day, window_days, machines, prod_machines, returning_machines, regular_machines)
   VALUES (?, ?, ?, ?, ?, ?)
   ON CONFLICT (day, window_days) DO UPDATE
     SET machines = excluded.machines, prod_machines = excluded.prod_machines,
         returning_machines = excluded.returning_machines, regular_machines = excluded.regular_machines`;

/**
 * Count the machines of every window ending on `day`. With `again` false, a day
 * already counted is left as it is. False when the run's allowance ended first:
 * nothing is stored, and the next run starts the count again (a pass is half a
 * minute, so there is nothing to resume).
 */
export async function rollupWindows(lane: Lane, env: Env, day: string, again = false): Promise<boolean> {
  const done = again
    ? null
    : await lane.first<{ hit: number }>(
        env.DB.prepare(`SELECT 1 AS hit FROM window_machines WHERE day = ? AND window_days = ?`).bind(day, LONGEST_WINDOW),
      );
  if (done) return true;

  const starts = WINDOW_DAYS.map((w) => utcDay(Date.parse(`${day}T00:00:00Z`) - (w - 1) * DAY_MS));
  const totals = new Map<string, number>();
  for (const group of chunked(machineIdRanges(2), WINDOW_BATCH)) {
    if (!lane.open()) return false;
    const results = await lane.batch(
      group.map(([from, before]) => env.DB.prepare(WINDOW_SLICE).bind(day, from, before, ...starts)),
    );
    for (const result of results) {
      const row = ((result.results ?? [])[0] ?? {}) as Record<string, number | null>;
      for (const [key, value] of Object.entries(row)) totals.set(key, (totals.get(key) ?? 0) + (value ?? 0));
    }
  }
  await lane.batch(
    WINDOW_DAYS.map((w) =>
      env.DB.prepare(WINDOW_UPSERT).bind(
        day, w, totals.get(`m${w}`) ?? 0, totals.get(`p${w}`) ?? 0, totals.get(`r${w}`) ?? 0, totals.get(`g${w}`) ?? 0,
      ),
    ),
  );
  return true;
}

// ---------------------------------------------------------------------------
// Cohorts
// ---------------------------------------------------------------------------
// The retention curve and the activation funnel are both "of the machines first
// seen on day C, how many …". The dashboard used to work them out on every load:
// a join of `machine_first_seen` with `machine_days` over the whole range for
// retention, and a scan of every cohort row for activation. Each cohort is small
// and only changes for a while after its day, so each is counted here: with its
// day's rollup, once a day while it can still move, and once for good when it is
// found missing.

/** The retention curve runs from day 0 to this day after a machine's first. Matches the dashboard. */
export const RETENTION_CURVE_DAYS = 14;
/**
 * How long after its day a cohort is recounted nightly. Ingest takes events up to
 * 30 days old, and one of those can move a machine into an older cohort, add a day
 * to its curve (14 days) or give it a first index run inside the dashboard's
 * longest activation window (30 days): two months covers every case.
 */
export const COHORT_RECOUNT_DAYS = 60;
/** Older cohorts with no counts yet that one run fills in, newest first. */
const MAX_COHORT_BACKFILL = 40;

/** Machines of one cohort active k days after their first, for k = 0 … RETENTION_CURVE_DAYS. */
const COHORT_RETENTION = `INSERT INTO cohort_retention (first_day, k, machines)
   SELECT f.first_day, CAST(julianday(d.day) - julianday(f.first_day) AS INTEGER), count(*)
     FROM machine_first_seen f
     JOIN machine_days d ON d.machine_id = f.machine_id
    WHERE f.first_day = ?1 AND d.day >= ?1 AND d.day <= date(?1, '+${RETENTION_CURVE_DAYS} days')
    GROUP BY 1, 2
   ON CONFLICT (first_day, k) DO UPDATE SET machines = excluded.machines`;

/**
 * Machines of one cohort by the days from their first day to their first index
 * run; -1 for none yet. Cleared first, in the same transaction: a machine moves
 * from -1 to its delay when it indexes, and a bucket that empties would otherwise
 * keep its old count. The last statement leaves a row for a day with no new
 * machine at all, so that it reads as counted and not as missing.
 */
const COHORT_ACTIVATION: readonly string[] = [
  `DELETE FROM cohort_activation WHERE first_day = ?1`,
  `INSERT INTO cohort_activation (first_day, delay, machines)
   SELECT first_day,
          CASE WHEN first_index_day IS NULL THEN -1
               ELSE max(0, CAST(julianday(first_index_day) - julianday(first_day) AS INTEGER)) END,
          count(*)
     FROM machine_first_seen
    WHERE first_day = ?1
    GROUP BY 1, 2`,
  `INSERT OR IGNORE INTO cohort_activation (first_day, delay, machines) VALUES (?1, -1, 0)`,
];

/** Count one cohort, its activation and its retention curve, in one transaction. */
async function rollupCohort(lane: Lane, env: Env, day: string): Promise<void> {
  await lane.batch([...COHORT_ACTIVATION, COHORT_RETENTION].map((sql) => env.DB.prepare(sql).bind(day)));
}

export interface CohortResult {
  /** Cohorts recounted because they can still change. */
  recent: number;
  /** Older cohorts that had no counts and now do. */
  backfilled: number;
  /** False when the run's allowance ended first; the next run carries on. */
  complete: boolean;
}

/**
 * Keep the cohort tables current: the cohorts of the last weeks once per UTC day
 * (`recount`), and any older day that was active but has no cohort counts.
 */
export async function rollupCohorts(lane: Lane, env: Env, today: string, recount: boolean): Promise<CohortResult> {
  const todayMs = Date.parse(`${today}T00:00:00Z`);
  let recent = 0;
  if (recount) {
    for (let back = 1; back <= COHORT_RECOUNT_DAYS; back++) {
      if (!lane.open()) return { recent, backfilled: 0, complete: false };
      await rollupCohort(lane, env, utcDay(todayMs - back * DAY_MS));
      recent++;
    }
  }
  const missing = await lane.all<{ day: string }>(
    env.DB.prepare(
      `SELECT day FROM daily_machines
        WHERE day < ? AND day NOT IN (SELECT first_day FROM cohort_activation)
        ORDER BY day DESC
        LIMIT ${MAX_COHORT_BACKFILL}`,
    ).bind(today),
  );
  let backfilled = 0;
  for (const { day } of missing) {
    if (!lane.open()) return { recent, backfilled, complete: false };
    await rollupCohort(lane, env, day);
    backfilled++;
  }
  return { recent, backfilled, complete: missing.length < MAX_COHORT_BACKFILL };
}

// ---------------------------------------------------------------------------
// What a run remembers
// ---------------------------------------------------------------------------
// The cron fires every hour, and most of what it does is due once a day. A few
// rows in `rollup_state` say what today's runs have already done, and what the
// last run ended with, which the dashboard shows when the numbers are behind:
// the runs that stopped in November 2026 failed for four weeks with their error
// in a log nobody was reading.

interface RunState {
  /** Day → when it was last rolled up (ISO time), for the days a run rolls up again. */
  regular: Record<string, string>;
  /** The UTC day the recent cohorts were last recounted on. */
  cohorts: string | null;
}

async function loadState(lane: Lane, env: Env): Promise<RunState> {
  const rows = await lane.all<{ key: string; value: string }>(
    env.DB.prepare(`SELECT key, value FROM rollup_state WHERE key IN ('regular', 'cohorts')`),
  );
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  let regular: Record<string, string> = {};
  try {
    const parsed: unknown = JSON.parse(byKey.get('regular') ?? '{}');
    if (parsed && typeof parsed === 'object') regular = parsed as Record<string, string>;
  } catch {
    // Unreadable: roll the days again, which costs a rollup and nothing else.
  }
  return { regular, cohorts: byKey.get('cohorts') ?? null };
}

const STATE_UPSERT = `INSERT INTO rollup_state (key, value, updated_at) VALUES (?, ?, ?)
   ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`;

/** Store what this run did and how it ended. `error` is null for a clean run. */
async function saveState(
  lane: Lane,
  env: Env,
  state: RunState,
  summary: Record<string, unknown>,
  error: string | null,
): Promise<void> {
  const at = new Date().toISOString();
  const put = (key: string, value: string): D1PreparedStatement => env.DB.prepare(STATE_UPSERT).bind(key, value, at);
  const statements = [
    put('regular', JSON.stringify(state.regular)),
    put('last_run', JSON.stringify(summary)),
    // Kept until a run ends clean, with when it happened: the dashboard's banner reads it.
    put('last_error', error === null ? '' : JSON.stringify({ at, message: error.slice(0, 500) })),
  ];
  if (state.cohorts !== null) statements.push(put('cohorts', state.cohorts));
  if (error === null) statements.push(put('last_ok', at));
  // Through the lane, closed or not: a refusal here is waited out like any other,
  // or a clean run would end as a failed one for want of its last write.
  await lane.batch(statements);
}

/**
 * True when a day last rolled up at `last` is due again: yesterday every
 * FRESH_EVERY_MS, any other day once per UTC day.
 */
function dueAgain(last: string | undefined, atMs: number, yesterday: boolean): boolean {
  const lastMs = last === undefined ? Number.NaN : Date.parse(last);
  if (!Number.isFinite(lastMs)) return true;
  return yesterday ? atMs - lastMs >= FRESH_EVERY_MS : utcDay(lastMs) !== utcDay(atMs);
}

/**
 * The cron body, once an hour: purge, roll up the days that are still arriving (the
 * last week once per UTC day, yesterday every six hours, and a day again at two
 * weeks and at 31 days), catch up any earlier day a past run missed, then count the
 * machines of each window and the cohorts.
 *
 * The purge goes first. It is bounded, it deletes only days past the window (which
 * nothing below reads), and it is the job that must not slip: a database that stops
 * purging grows until D1's size cap refuses every write.
 *
 * Everything after it runs until the lane closes, on time (RUN_BUDGET_MS of the 15
 * minutes Cloudflare gives a Cron Trigger) or on queries (D1 allows a thousand an
 * invocation). What did not fit is left exactly as it was and the next hour's run
 * takes it, so a backlog of weeks clears in a morning without anyone starting it.
 * An hour in which nothing is due costs half a dozen small queries.
 *
 * Logs one line of counts — never a day's contents, never a machine id — and
 * stores the same line and any error in `rollup_state`. Throws if anything failed
 * so the invocation is marked failed; every write here is idempotent, so the next
 * run repeating it is safe. Work left for the next run is not a failure.
 */
export async function runScheduled(env: Env, atMs: number): Promise<void> {
  const started = Date.now();
  const lane = new Lane(env, started + RUN_BUDGET_MS);
  const keepDays = retentionDays(env);
  const cutoff = retentionCutoff(atMs, keepDays);
  const today = utcDay(atMs);
  const yesterday = utcDay(atMs - DAY_MS);

  const errors: string[] = [];
  const failure = (step: string, err: unknown): void => {
    errors.push(`${step}: ${String(err)}`);
    console.error(JSON.stringify({ msg: `${step} failed`, err: String(err) }));
  };

  let state: RunState = { regular: {}, cohorts: null };
  try {
    state = await loadState(lane, env);
  } catch (err) {
    failure('state read', err);
  }

  let purge: PurgeResult | null = null;
  try {
    purge = await purgeOldEvents(lane, env, cutoff);
  } catch (err) {
    failure('purge', err);
  }

  // Yesterday first, back through the week, then the two later passes.
  const lookback: string[] = [];
  for (let back = 1; back <= ROLLUP_LOOKBACK_DAYS; back++) lookback.push(utcDay(atMs - back * DAY_MS));
  const settling = ROLLUP_SETTLE_AGES.map((age) => utcDay(atMs - age * DAY_MS)).filter((day) => day >= cutoff);
  const again = [...lookback, ...settling];
  const regular = again.filter((day) => dueAgain(state.regular[day], atMs, day === yesterday));
  const stamp = new Date(atMs).toISOString();

  // A failure to find the missed days must not cost the regular rollup.
  let missed: string[] = [];
  try {
    const found = await missedDays(lane, env, cutoff, lookback[lookback.length - 1] ?? today);
    missed = found.filter((day) => !again.includes(day));
  } catch (err) {
    failure('missed-day scan', err);
  }

  const rolled: string[] = [];
  const failed: string[] = [];
  const deferred: string[] = [];
  let caughtUp = 0;
  let rows = 0;
  for (const day of [...regular, ...missed]) {
    if (!lane.open()) {
      deferred.push(day);
      continue;
    }
    try {
      const result = await rollupDay(lane, env, day, { cutoff });
      rows += result.rows;
      if (result.deferred) {
        deferred.push(day);
        continue;
      }
      rolled.push(day);
      if (again.includes(day)) state.regular[day] = stamp;
      else caughtUp++;
    } catch (err) {
      failed.push(day);
      errors.push(`rollup of ${day}: ${String(err)}`);
      console.error(JSON.stringify({ msg: 'rollup day failed', day, err: String(err) }));
    }
  }
  // Only the days a run comes back to are remembered; older keys have done their job.
  state.regular = Object.fromEntries(Object.entries(state.regular).filter(([day]) => again.includes(day)));

  // The windows ending yesterday are counted with it, each time it is rolled up.
  let windows: boolean | null = null;
  try {
    windows = lane.open() ? await rollupWindows(lane, env, yesterday, rolled.includes(yesterday)) : false;
  } catch (err) {
    failure('window count', err);
  }

  let cohorts: CohortResult | null = null;
  try {
    if (lane.open()) {
      const recount = state.cohorts !== today;
      cohorts = await rollupCohorts(lane, env, today, recount);
      if (recount && cohorts.recent === COHORT_RECOUNT_DAYS) state.cohorts = today;
    }
  } catch (err) {
    failure('cohort count', err);
  }

  const summary = {
    msg: 'rollup run',
    days: rolled,
    /** Missed days rolled up by this run. */
    caught_up: caughtUp,
    /** Days left for the next run. */
    deferred: deferred.length,
    rows,
    failed: failed.length,
    /** The windows ending yesterday are counted (true), left for the next run (false) or failed (null). */
    windows,
    cohorts_recounted: cohorts?.recent ?? 0,
    cohorts_backfilled: cohorts?.backfilled ?? 0,
    retention_days: keepDays,
    purged_before: cutoff,
    purged: purge?.deleted ?? null,
    usage_purged: purge?.usageDeleted ?? null,
    purge_batches: purge?.batches ?? null,
    purge_capped: purge?.capped ?? null,
    queries: lane.queries,
    retries: lane.retries,
    ms: Date.now() - started,
  };
  console.log(JSON.stringify(summary));

  const error = errors.length > 0 ? errors.join(' | ') : null;
  try {
    await saveState(lane, env, state, summary, error);
  } catch (err) {
    console.error(JSON.stringify({ msg: 'state write failed', err: String(err) }));
    if (error === null) throw err;
  }
  if (error !== null) throw new Error(`rollup run incomplete: ${error}`);
}

// ---------------------------------------------------------------------------
// POST /admin/rollup — manual backfill / repair
// ---------------------------------------------------------------------------

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

/** Constant-time over digests, so neither the length nor a prefix of the token leaks. */
async function tokenMatches(provided: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(provided)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

/**
 * `POST /admin/rollup?day=YYYY-MM-DD[&days=N][&reset=1]`, header `x-admin-token`.
 *
 * Re-runs the rollup for `day` (default: yesterday), or for the `N` days ending on it.
 * Exists so a backfill or a repair never needs a redeploy. It only ever recomputes
 * aggregates from stored rows — there is no path here that deletes raw events; the
 * purge runs on the cron and nowhere else.
 */
export async function handleAdminRollup(request: Request, env: Env, url: URL): Promise<Response> {
  // No secret configured ⇒ no admin surface at all, and nothing that hints there is one.
  const expected = env.ADMIN_TOKEN;
  if (typeof expected !== 'string' || expected.length === 0) {
    return new Response('not found\n', { status: 404 });
  }
  if (request.method !== 'POST') {
    return new Response('method not allowed\n', { status: 405, headers: { allow: 'POST' } });
  }

  if (!(await tokenMatches(request.headers.get('x-admin-token') ?? '', expected))) {
    // Cap how fast the token can be guessed at. Only failures spend the budget, so a
    // chunked backfill loop is never throttled. Best-effort and fails open like the
    // ingest limiter — the token itself is the guard, this only slows a guesser down.
    try {
      const { success } = await env.ADMIN_RATE_LIMITER.limit({ key: 'admin' });
      if (!success) return new Response('rate limited\n', { status: 429 });
    } catch (err) {
      console.error(JSON.stringify({ msg: 'rate limiter unavailable', err: String(err) }));
    }
    return new Response('unauthorized\n', { status: 401 });
  }

  const now = Date.now();
  const day = url.searchParams.get('day') ?? utcDay(now - DAY_MS);
  if (!isValidDay(day)) return json({ error: 'day must be YYYY-MM-DD' }, 400);

  const requested = url.searchParams.get('days');
  const span = requested === null ? 1 : Number(requested);
  if (!Number.isInteger(span) || span < 1 || span > MAX_MANUAL_DAYS) {
    return json({ error: `days must be an integer between 1 and ${MAX_MANUAL_DAYS}` }, 400);
  }

  const reset = url.searchParams.get('reset') === '1';
  const cutoff = retentionCutoff(now, retentionDays(env));
  const endMs = Date.parse(`${day}T00:00:00Z`);

  // Paced like the cron's, with a day or two of headroom for one request: a day
  // the lane closes on comes back `deferred`, and asking again carries on.
  const lane = new Lane(env, now + MANUAL_BUDGET_MS);
  const days: DayResult[] = [];
  try {
    for (let back = span - 1; back >= 0; back--) {
      days.push(await rollupDay(lane, env, utcDay(endMs - back * DAY_MS), { cutoff, reset }));
    }
  } catch (err) {
    console.error(JSON.stringify({ msg: 'manual rollup failed', through: day, err: String(err) }));
    return json({ error: 'rollup failed', through: day, completed: days }, 500);
  }

  const rows = days.reduce((total, d) => total + d.rows, 0);
  // A day past the window kept its rollups but ignored the reset — say so rather than
  // reporting a repair that did not happen.
  const resetIgnored = reset ? days.filter((d) => d.pastRetention).map((d) => d.day) : [];
  console.log(
    JSON.stringify({
      msg: 'manual rollup',
      through: day,
      days: span,
      reset,
      reset_ignored: resetIgnored.length,
      rows,
      deferred: days.filter((d) => d.deferred).length,
      queries: lane.queries,
      retries: lane.retries,
      ms: Date.now() - now,
    }),
  );
  return json({ ok: true, through: day, retention_cutoff: cutoff, rows, reset_ignored: resetIgnored, days });
}
