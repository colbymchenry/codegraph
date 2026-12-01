/**
 * The dashboard's read API: one JSON endpoint per chart shape, all of them
 * scoped by the same `?from=&to=` range the picker drives.
 *
 * Rules this file keeps:
 * - **Counts only.** Every panel is answered from a table the cron has already
 *   counted into (`daily_*`, `window_machines`, `cohort_*`), a few hundred rows
 *   for the longest range. No panel reads raw `events`, and none counts
 *   `machine_days` or `machine_first_seen` over a range any more: D1 runs one
 *   query at a time per database and refuses every query of a database that has
 *   scanned too much in ten seconds, so once `machine_days` had grown the distinct
 *   count of a 90-day range failed, and every panel queued behind it with it.
 *   (/api/meta reads first and last days, one indexed lookup each, and one day
 *   of `machine_days`.)
 * - **Today is in range; uncounted days are not zeros.** Rolled-up numbers stop
 *   at the nightly rollup's last day and come back null after it, so a chart
 *   ending today draws a gap where the count has not happened yet, not a cliff.
 * - **Parameterized, always.** No value from the query string is ever
 *   concatenated into SQL. Dimensions and metrics are looked up in the tables
 *   below and rejected with a 400 if they are not there, so even the column
 *   *names* a caller can reach are a closed set.
 * - **Chart-shaped.** Responses come back as `labels[] + datasets[]` so the
 *   frontend does no arithmetic; every response also carries `rows` in its
 *   natural shape, which is what the per-panel table view renders.
 * - **No Response objects.** Handlers return plain data and let src/index.ts
 *   apply the security headers, so there is exactly one place where headers on
 *   an authenticated response are decided.
 */

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

/** A year of daily points is already more than the charts can draw legibly. */
const MAX_RANGE_DAYS = 366;
const DEFAULT_RANGE_DAYS = 30;

/**
 * Retention curve length. Two weeks covers the day-1 and day-7 cliffs where nearly
 * all churn happens, and matches the window the previous analytics dashboard drew,
 * so the numbers stay comparable across the cutover.
 */
const RETENTION_DAYS = 14;
/** Days a machine gets to run its first index before it counts as churned. */
const DEFAULT_ACTIVATION_WINDOW = 7;
const MAX_ACTIVATION_WINDOW = 30;

/** Bars past this fold into "Other" — see the note on `Other` in breakdown(). */
const DEFAULT_BREAKDOWN_LIMIT = 12;
const MAX_BREAKDOWN_LIMIT = 50;

/** What D1 says when a query should simply be made again (its "retry the operation" errors). */
const RETRYABLE = /overloaded|was reset|to be reset|reset because|Network connection lost|Replica disconnected|transient issue/i;
const RETRY_AFTER_MS = 1_500;

/** Panels read at most every few minutes; the underlying data moves once a night. */
const CACHE_CONTROL = 'private, max-age=300';

export interface ApiResult {
  body: unknown;
  status?: number;
  /** Omitted ⇒ src/index.ts keeps its `no-store` default. */
  cacheControl?: string;
}

const fail = (error: string, status = 400): ApiResult => ({ body: { error }, status });

/**
 * `noUncheckedIndexedAccess` types every slot of a `batch()` result as possibly
 * undefined. These two keep that out of the query code, which reads better for
 * being about rows rather than about array bounds.
 */
const rowsOf = <T>(result: D1Result | undefined): T[] => (result?.results ?? []) as unknown as T[];
const firstOf = <T>(result: D1Result | undefined): T | undefined => rowsOf<T>(result)[0];

// ---------------------------------------------------------------------------
// Days
// ---------------------------------------------------------------------------

const utcDay = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/** Rejects the wrong shape and impossible dates alike (`2026-02-31` round-trips as March). */
function isValidDay(day: string): boolean {
  if (!DAY_RE.test(day)) return false;
  const t = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(t) && utcDay(t) === day;
}

const dayMs = (day: string): number => Date.parse(`${day}T00:00:00Z`);
const addDays = (day: string, delta: number): string => utcDay(dayMs(day) + delta * DAY_MS);
const daysApart = (from: string, to: string): number => Math.round((dayMs(to) - dayMs(from)) / DAY_MS);

export interface Range {
  from: string;
  to: string;
  /** Inclusive length. */
  days: number;
  /** The request asked for more than MAX_RANGE_DAYS and `from` was moved up. */
  clamped: boolean;
}

/**
 * The range every endpoint shares. Absent params default to the last 30 days
 * ending today, which is also what the dashboard's presets send.
 */
function parseRange(url: URL): Range | ApiResult {
  const rawTo = url.searchParams.get('to');
  const rawFrom = url.searchParams.get('from');

  if (rawTo !== null && !isValidDay(rawTo)) return fail('to must be YYYY-MM-DD');
  if (rawFrom !== null && !isValidDay(rawFrom)) return fail('from must be YYYY-MM-DD');

  const to = rawTo ?? utcDay(Date.now());
  const from = rawFrom ?? addDays(to, -(DEFAULT_RANGE_DAYS - 1));
  if (from > to) return fail('from must not be after to');

  const requested = daysApart(from, to) + 1;
  const clamped = requested > MAX_RANGE_DAYS;
  return {
    from: clamped ? addDays(to, -(MAX_RANGE_DAYS - 1)) : from,
    to,
    days: clamped ? MAX_RANGE_DAYS : requested,
    clamped,
  };
}

const isApiResult = (v: Range | ApiResult): v is ApiResult => 'body' in v;

/** Every day in the range, so a chart's x-axis has no holes where nothing happened. */
function dayList(range: Range): string[] {
  const days: string[] = [];
  for (let i = 0; i < range.days; i++) days.push(addDays(range.from, i));
  return days;
}

/** Turns day-keyed rows into a dense series aligned to `labels`. */
function densify(labels: string[], byDay: Map<string, number>): number[] {
  return labels.map((day) => byDay.get(day) ?? 0);
}

// ---------------------------------------------------------------------------
// Dimensions
// ---------------------------------------------------------------------------

type Order = 'value_desc' | 'bucket' | 'version_desc';

interface DimSpec {
  /** Axis/legend label for the values of this dimension. */
  label: string;
  /** Which number the chart plots when the caller does not say. */
  metric: 'machines' | 'count';
  /**
   * Restrict to one event type. Set wherever the same dim is emitted by more
   * than one event and the panel means a specific one — `target` rides both
   * install and uninstall, and "AI agent targets" means the installs.
   */
  event?: string;
  order: Order;
  /** Fixed display order for bucket dims, whose meaning IS their order. */
  buckets?: readonly string[];
}

const FILE_COUNT_BUCKETS = ['<100', '100-1k', '1k-10k', '10k+'] as const;
const DURATION_BUCKETS = ['<10s', '10-60s', '1-5m', '5m+'] as const;

/**
 * The closed set of breakdowns. A dim not in here is a 400, which is what keeps
 * `?dim=` from being a way to ask the database questions of the caller's own design.
 * Values mirror the cron's dimension list (telemetry-worker/src/rollup.ts).
 */
const DIMS: Record<string, DimSpec> = {
  os: { label: 'Operating system', metric: 'machines', order: 'value_desc' },
  arch: { label: 'Architecture', metric: 'machines', order: 'value_desc' },
  codegraph_version: { label: 'Version', metric: 'machines', order: 'version_desc' },
  node_major: { label: 'Node major', metric: 'machines', order: 'version_desc' },
  language: { label: 'Language', metric: 'count', order: 'value_desc' },
  file_count_bucket: {
    label: 'Files in project',
    metric: 'count',
    order: 'bucket',
    buckets: FILE_COUNT_BUCKETS,
  },
  duration_bucket: {
    label: 'Indexing run length',
    metric: 'count',
    order: 'bucket',
    buckets: DURATION_BUCKETS,
  },
  target: { label: 'Agent target', metric: 'count', event: 'install', order: 'value_desc' },
  scope: { label: 'Install scope', metric: 'count', event: 'install', order: 'value_desc' },
  kind: { label: 'Install kind', metric: 'count', event: 'install', order: 'value_desc' },
  name: { label: 'Tool or command', metric: 'count', event: 'usage_rollup', order: 'value_desc' },
  client_name: { label: 'Agent', metric: 'count', event: 'usage_rollup', order: 'value_desc' },
  name_error: { label: 'Tool or command', metric: 'count', event: 'usage_rollup', order: 'value_desc' },
};

/** Newest first, numerically per segment, so 1.10.0 sorts above 1.9.0. */
function compareVersionsDesc(a: string, b: string): number {
  const pa = a.split(/[.-]/);
  const pb = b.split(/[.-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const na = Number(pa[i]);
    const nb = Number(pb[i]);
    if (Number.isFinite(na) && Number.isFinite(nb)) {
      if (na !== nb) return nb - na;
    } else {
      const sa = pa[i] ?? '';
      const sb = pb[i] ?? '';
      if (sa !== sb) return sb.localeCompare(sa);
    }
  }
  return 0;
}

// ---------------------------------------------------------------------------
// /api/meta
// ---------------------------------------------------------------------------

interface MetaRow {
  latest_rollup_day: string | null;
  earliest_rollup_day: string | null;
  latest_active_day: string | null;
  earliest_active_day: string | null;
  earliest_raw_day: string | null;
  latest_raw_day: string | null;
  latest_usage_day: string | null;
  machines_yesterday: number | null;
}

/**
 * How fresh the data is, and whether either writer has stopped.
 *
 * The page's ranges end on today; this is what tells it how much of that range
 * each kind of number actually covers. Machine counts (`machine_days`,
 * `machine_first_seen`) are written by the ingest worker as events arrive, so they
 * run through today. Everything rolled up by the nightly cron runs through
 * `latest_rollup_day` — normally yesterday.
 *
 * Every lookup here is a single min() or max() per subquery, on purpose: SQLite only
 * answers those from an index when the aggregate stands alone, and
 * `SELECT min(day), max(day) FROM events` is a full scan of the biggest table.
 *
 * The two flags exist because both writers have failed silently before: from
 * 2026-08-11 almost no event was stored and no rollup ran, nothing errored where
 * anyone would see it, and the dashboard kept presenting Aug 9 as "the latest day"
 * for seven weeks. Each flag is a fact the page states, not a tuned threshold.
 */
async function meta(env: Env): Promise<ApiResult> {
  const now = Date.now();
  const today = utcDay(now);
  const yesterday = utcDay(now - DAY_MS);
  const row = await env.DB.prepare(
    `SELECT (SELECT max(day) FROM daily_event_counts) AS latest_rollup_day,
            (SELECT min(day) FROM daily_event_counts) AS earliest_rollup_day,
            (SELECT max(day) FROM machine_days)       AS latest_active_day,
            (SELECT min(day) FROM machine_days)       AS earliest_active_day,
            (SELECT min(day) FROM events)             AS earliest_raw_day,
            (SELECT max(day) FROM events)             AS latest_raw_day,
            (SELECT max(day) FROM usage_daily)        AS latest_usage_day,
            (SELECT count(*) FROM machine_days WHERE day = ?) AS machines_yesterday`,
  )
    .bind(yesterday)
    .first<MetaRow>();

  // How the cron's last run ended, which is what to read first when the numbers are
  // behind. A query of its own: a dashboard deployed ahead of the worker's migration
  // has no such table yet, and must still say everything else.
  let rollupError: { at: string; message: string } | null = null;
  let rollupLastOk: string | null = null;
  // What the cron's last run left for the next one: after an outage it fills the
  // weeks behind the newest days over several runs, and until it has, a chart shows
  // a day not counted yet as a day with nothing on it.
  let catchingUp: { days: number; windows: number; cohorts: boolean } | null = null;
  try {
    const { results } = await env.DB.prepare(
      `SELECT key, value FROM rollup_state WHERE key IN ('last_error', 'last_ok', 'last_run')`,
    ).all<{ key: string; value: string }>();
    for (const state of results) {
      if (state.key === 'last_ok') rollupLastOk = state.value;
      else if (state.key === 'last_run') {
        const run = JSON.parse(state.value) as Record<string, unknown>;
        const count = (key: string): number => (typeof run[key] === 'number' ? (run[key] as number) : 0);
        const left = {
          days: count('days_left'),
          windows: count('windows_left'),
          cohorts: run.cohorts_complete === false,
        };
        if (left.days > 0 || left.windows > 0 || left.cohorts) catchingUp = left;
      } else if (state.value !== '') {
        const parsed = JSON.parse(state.value) as { at?: unknown; message?: unknown };
        if (typeof parsed.at === 'string' && typeof parsed.message === 'string') {
          rollupError = { at: parsed.at, message: parsed.message };
        }
      }
    }
  } catch (err) {
    console.error(JSON.stringify({ msg: 'rollup state unreadable', err: String(err) }));
  }

  const latestRollup = row?.latest_rollup_day ?? null;
  const latestRaw = row?.latest_raw_day ?? null;
  const latestUsage = row?.latest_usage_day ?? null;
  const latestActive = row?.latest_active_day ?? null;
  // Ingest stores lifecycle events in `events` and usage counters in `usage_daily`, so
  // either one arriving means it is working — a day of usage and no installs or index
  // runs is quiet, not stalled.
  const latestIngest =
    latestUsage !== null && (latestRaw === null || latestUsage > latestRaw) ? latestUsage : latestRaw;

  // Stalled: nothing stored since before yesterday. (Client clocks may run a few
  // minutes ahead, so the latest day can be tomorrow — that is fresh, not stale.) Usage
  // counters get a day more, because a client uploads a day's counters only once that
  // day is over: just after midnight UTC the newest one can be the day before yesterday.
  const ingestStalled =
    latestIngest !== null &&
    (latestRaw === null || latestRaw < yesterday) &&
    (latestUsage === null || latestUsage < addDays(today, -2));
  // The first run after midnight UTC rolls up yesterday, so the day before that must
  // always be in by now. Only "behind" if there was activity after the last rolled-up day — a day
  // nobody used codegraph would be a silent rollup, not a missed one.
  const rollupBehind =
    latestActive !== null &&
    (latestRollup === null || (latestRollup < addDays(today, -2) && latestActive > latestRollup));

  return {
    body: {
      today,
      /** The last day the nightly rollup covers. Kept under its old name for callers. */
      latest_day: latestRollup ?? latestActive,
      earliest_day: row?.earliest_rollup_day ?? row?.earliest_active_day ?? null,
      latest_rollup_day: latestRollup,
      latest_active_day: latestActive,
      earliest_raw_day: row?.earliest_raw_day ?? null,
      /** The last day of a stored lifecycle event (install, index, uninstall). */
      latest_raw_day: latestRaw,
      /** The last day of a stored usage counter. */
      latest_usage_day: latestUsage,
      /** The later of the two: the last day ingest stored anything, which the stall banner names. */
      latest_ingest_day: latestIngest,
      machines_yesterday: row?.machines_yesterday ?? 0,
      rollup_behind: rollupBehind,
      /**
       * What the cron's last run left for the next: days not rolled up yet, days whose
       * windows are not counted yet, and whether older cohorts are still to fill in.
       * Null when it left nothing.
       */
      rollup_catching_up: catchingUp,
      /** What the cron's last run failed with, and when; null after a clean run. */
      rollup_error: rollupError,
      /** When a run of the cron last ended with nothing failed. */
      rollup_last_ok: rollupLastOk,
      ingest_stalled: ingestStalled,
      max_range_days: MAX_RANGE_DAYS,
      retention_days: RETENTION_DAYS,
      generated_at: new Date(now).toISOString(),
    },
    // Short: this is the staleness check, and it is one indexed lookup per field.
    cacheControl: 'private, max-age=60',
  };
}

/**
 * The last day the nightly rollup has written. Rolled-up series stop here and go
 * null after it — "not counted yet", which a chart draws as a gap, rather than a zero
 * it would draw as a cliff. `daily_event_counts` is keyed (day, event), so this is
 * one step down its primary key.
 */
const COVERAGE_SQL = 'SELECT max(day) AS day FROM daily_event_counts';
/** The newest cohort the cron has counted: its activation and, with it, its size. */
const COHORT_COVERAGE_SQL = 'SELECT max(first_day) AS day FROM cohort_activation';

/** Like densify(), but days past `coveredThrough` are null: not counted yet, not zero. */
function densifyCovered(labels: string[], byDay: Map<string, number>, coveredThrough: string | null): (number | null)[] {
  return labels.map((day) => (coveredThrough === null || day > coveredThrough ? null : (byDay.get(day) ?? 0)));
}

// ---------------------------------------------------------------------------
// /api/summary — the big numbers
// ---------------------------------------------------------------------------

/** The trailing windows the cron counts machines for (telemetry-worker/src/rollup.ts, WINDOW_DAYS). */
const WINDOW_DAYS: readonly number[] = [7, 14, 30, 90];
/**
 * How far behind the range's last day a counted window may end and still stand
 * for it. The presets end today, and the newest window the cron counts ends four
 * days back (telemetry-worker/src/rollup.ts, WINDOW_SETTLE_DAYS: a day's usage is
 * uploaded the next time the tool runs, a Friday's on Monday, and a window counted
 * sooner reads low), or five when today's first run has not happened yet.
 */
const WINDOW_LAG_DAYS = 5;
/** New machines after the last counted cohort are read live, for this many days at most. */
const LIVE_COHORT_DAYS = 3;
/**
 * How long after the records begin a machine that was already a user cannot be
 * told from a new one: each is dated to its first proof of install on record, and
 * someone who uses the tool once a month takes a month to show it. Cohorts of
 * those days are mostly existing users, and their retention and first use read
 * far better than a new user's.
 */
const NEW_USER_WARMUP_DAYS = 30;
/** The first day whose cohort is of new users; '' when the records have no stated beginning. */
function newUsersFrom(env: Env): string {
  const raw = (env as { USER_RECORDS_FROM?: unknown }).USER_RECORDS_FROM;
  return typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? addDays(raw, NEW_USER_WARMUP_DAYS) : '';
}
/**
 * A machine with an installed day counts as a user unless it was only ever seen in
 * CI, or is a container seen on a single day. The same rule, in the same words, as
 * COUNTS_AS_USER_SQL in telemetry-worker/src/rollup.ts, which the cohorts are
 * counted with; a test holds the two equal.
 */
export const COUNTS_AS_USER_SQL = `(SELECT sum(u.prod) > 0 AND NOT (count(*) = 1 AND sum(u.container) = 1)
                                      FROM machine_days u WHERE u.machine_id = f.machine_id)`;

interface WindowRow {
  day: string;
  machines: number;
  prod_machines: number;
  returning_machines: number;
  regular_machines: number;
  user_machines: number;
  returning_users: number;
  regular_users: number;
  container_machines: number;
}

/**
 * One D1 batch, one round trip, a handful of rows.
 *
 * Machines over a range are not a sum of daily counts: a machine active on five
 * days is one machine. They are counted by the cron for the trailing windows the
 * presets ask for (`window_machines`), so a range of 7, 14, 30 or 90 days that
 * ends on a counted day, or within five days after the newest one, reads that
 * window, and says which day it ends on. A single day reads `daily_machines`. Any other range gets no machine
 * numbers, and says so: counting them here is the 10-million-row scan this
 * endpoint used to run.
 *
 * `users` is the number to read as people: machines outside CI on which CodeGraph
 * has been installed for an AI agent (the installer ran, or an agent started the
 * engine; telemetry-worker/migrations/0006). Most machine ids are seen on one day
 * only, a fresh container or a cloud sandbox that indexed once, so
 * `production_users`, every id outside CI, counts several times as many as there
 * are users.
 */
async function summary(env: Env, range: Range): Promise<ApiResult> {
  const { from, to } = range;
  // New users are counted from where the records can tell them from existing ones.
  const usersFrom = newUsersFrom(env);
  const newFrom = usersFrom > from ? usersFrom : from;
  const isWindow = WINDOW_DAYS.includes(range.days);
  const batch = await env.DB.batch([
    env.DB.prepare(
      `SELECT day, machines, prod_machines, returning_machines, regular_machines,
              user_machines, returning_users, regular_users, container_machines
         FROM window_machines
        WHERE window_days = ? AND day <= ? AND day >= ?
        ORDER BY day DESC LIMIT 1`,
    ).bind(isWindow ? range.days : -1, to, addDays(to, -WINDOW_LAG_DAYS)),
    env.DB.prepare(`SELECT day, machines, prod_machines, user_machines FROM daily_machines WHERE day = ?`).bind(
      range.days === 1 ? to : '',
    ),
    env.DB.prepare(
      `SELECT max(first_day) AS through, coalesce(sum(machines), 0) AS n
         FROM cohort_activation WHERE first_day BETWEEN ? AND ?`,
    ).bind(newFrom, to),
    env.DB.prepare(
      `SELECT event, sum(count) AS events, sum(machines) AS machines
         FROM daily_event_counts WHERE day BETWEEN ? AND ? GROUP BY event`,
    ).bind(from, to),
    env.DB.prepare(`SELECT max(first_day) AS day FROM cohort_activation`),
  ]);

  const window = firstOf<WindowRow>(batch[0]);
  const single = firstOf<{ day: string; machines: number; prod_machines: number; user_machines: number | null }>(batch[1]);
  const cohorts = firstOf<{ through: string | null; n: number }>(batch[2]);
  const lastCohort = firstOf<{ day: string | null }>(batch[4])?.day ?? null;

  // Machines that became users after the newest counted cohort (today, as a rule) are not
  // in `cohort_activation` yet. A few days of them are read off the index; more
  // than that means the cron is behind, and the count stops where the cohorts do.
  let newMachines = cohorts?.n ?? 0;
  let newThrough: string | null = cohorts?.through ?? null;
  const liveFrom = lastCohort !== null && lastCohort >= newFrom ? addDays(lastCohort, 1) : newFrom;
  if (liveFrom <= to && daysApart(liveFrom, to) < LIVE_COHORT_DAYS) {
    const live = await env.DB.prepare(
      `SELECT count(*) AS n FROM machine_first_seen f WHERE f.installed_day BETWEEN ? AND ? AND ${COUNTS_AS_USER_SQL}`,
    )
      .bind(liveFrom, to)
      .first<{ n: number }>();
    newMachines += live?.n ?? 0;
    newThrough = to;
  }

  const byEvent = new Map<string, number>();
  for (const row of rowsOf<{ event: string; events: number }>(batch[3])) {
    byEvent.set(row.event, row.events ?? 0);
  }
  const eventCount = (name: string): number => byEvent.get(name) ?? 0;

  const machines = window ?? single ?? null;
  return {
    body: {
      range,
      /**
       * The days the machine numbers cover, or null when the range is none of the
       * counted windows and they are all null.
       */
      machines_window: window
        ? { days: range.days, through: window.day }
        : single
          ? { days: 1, through: single.day }
          : null,
      /** The window lengths that are counted, for the page to name when the range is not one. */
      counted_windows: WINDOW_DAYS,
      /**
       * Machines outside CI with CodeGraph installed for an AI agent, seen in the
       * window. Null for a range that is not counted, and for a day rolled up before
       * users were.
       */
      users: window?.user_machines ?? single?.user_machines ?? null,
      /** Of `users`, those seen on two or more days of the window; null for a single day. */
      returning_users: window?.returning_users ?? null,
      /** …and on five or more. */
      regular_users: window?.regular_users ?? null,
      /** Machines that reported from inside a container or a cloud workspace (engine schema 3 on). */
      container_machines: window?.container_machines ?? null,
      /** Every machine id outside CI seen on any day of the window. Most are seen on one day only. */
      production_users: machines?.prod_machines ?? null,
      active_machines: machines?.machines ?? null,
      /** Of `production_users`, those seen on two or more days of the window; null for a single day. */
      returning_machines: window?.returning_machines ?? null,
      /** …and on five or more. */
      regular_machines: window?.regular_machines ?? null,
      /** Machines that became users in the range; null when the whole range is before `new_users_from`. */
      new_users: newFrom > to ? null : newMachines,
      /**
       * The first day new users are counted from, when that is after the start of the
       * range: before it, machines already using the tool when the records began
       * cannot be told from new ones. Null when the whole range is counted.
       */
      new_users_from: usersFrom > from ? usersFrom : null,
      /** The last day counted in `new_users`; earlier than the range's end when the cron is behind. */
      new_users_through: newThrough,
      installs: eventCount('install'),
      uninstalls: eventCount('uninstall'),
      index_runs: eventCount('index'),
      tool_calls: eventCount('usage_rollup'),
    },
    cacheControl: CACHE_CONTROL,
  };
}

// ---------------------------------------------------------------------------
// /api/timeseries — the line charts
// ---------------------------------------------------------------------------

interface DayValueRow {
  day: string;
  a: number | null;
  b: number | null;
}

interface SeriesSpec {
  title: string;
  /** Series labels, in the order their data lands in `datasets`. */
  labels: [string] | [string, string];
  sql: string;
  binds: (range: Range) => (string | number)[];
  /**
   * Written by the ingest worker as events arrive rather than by the nightly
   * rollup, so it runs through today instead of stopping at the rollup's last day.
   */
  live?: boolean;
  /** The last day this series has numbers for, when that is not the event rollup's. */
  coverage?: string;
  /** The first value can be NULL for a day that was rolled up before it was counted: a gap, not a zero. */
  gaps?: boolean;
  /** A series of new users: days before newUsersFrom() are not known, and are gaps. */
  newUsers?: boolean;
}

/**
 * Every metric here reads a rollup table (or, if `live`, a table the ingest path
 * keeps), so a line stays correct for days whose raw events are long gone. Each
 * query returns (day, a[, b]) and is densified against the full day list, because
 * a covered day with no rows means zero, not a gap. Days the rollup has not
 * reached yet are the gap.
 */
const SERIES: Record<string, SeriesSpec> = {
  installs_uninstalls: {
    title: 'Installs and uninstalls',
    labels: ['Installs', 'Uninstalls'],
    sql: `SELECT day,
                 sum(CASE WHEN event = 'install'   THEN count ELSE 0 END) AS a,
                 sum(CASE WHEN event = 'uninstall' THEN count ELSE 0 END) AS b
            FROM daily_event_counts
           WHERE day BETWEEN ? AND ? AND event IN ('install', 'uninstall')
           GROUP BY day`,
    binds: (r) => [r.from, r.to],
  },
  new_installs: {
    title: 'New users',
    labels: ['New users'],
    // Machines by the day they became users. Counted per cohort by the cron: a range
    // of `machine_first_seen` is half a million rows a month. The newest cohort is
    // yesterday's, so today is a gap.
    sql: `SELECT first_day AS day, sum(machines) AS a, NULL AS b
            FROM cohort_activation
           WHERE first_day BETWEEN ? AND ?
           GROUP BY first_day`,
    binds: (r) => [r.from, r.to],
    coverage: COHORT_COVERAGE_SQL,
    newUsers: true,
  },
  production_users: {
    title: 'Daily users',
    labels: ['Users', 'All machines outside CI'],
    sql: `SELECT day, user_machines AS a, prod_machines AS b
            FROM daily_machines WHERE day BETWEEN ? AND ?`,
    binds: (r) => [r.from, r.to],
    gaps: true,
  },
  indexing_activity: {
    title: 'Daily indexing activity',
    labels: ['Indexing runs', 'Machines indexing'],
    sql: `SELECT day, count AS a, machines AS b
            FROM daily_event_counts
           WHERE day BETWEEN ? AND ? AND event = 'index'`,
    binds: (r) => [r.from, r.to],
  },
  tool_calls: {
    title: 'Daily tool and command calls',
    labels: ['Calls', 'Machines'],
    sql: `SELECT day, count AS a, machines AS b
            FROM daily_event_counts
           WHERE day BETWEEN ? AND ? AND event = 'usage_rollup'`,
    binds: (r) => [r.from, r.to],
  },
};

async function timeseries(env: Env, url: URL, range: Range): Promise<ApiResult> {
  const metric = url.searchParams.get('metric') ?? 'installs_uninstalls';

  // The one metric whose series are data-driven rather than fixed: one line per
  // duration bucket, in bucket order (an ordered scale, so the order is meaning).
  if (metric === 'duration_buckets') return durationBucketSeries(env, range);

  const spec = SERIES[metric];
  if (!spec) {
    return fail(`unknown metric — one of: ${[...Object.keys(SERIES), 'duration_buckets'].join(', ')}`);
  }

  const batch = await env.DB.batch([
    env.DB.prepare(spec.sql).bind(...spec.binds(range)),
    env.DB.prepare(spec.coverage ?? COVERAGE_SQL),
  ]);
  const results = rowsOf<DayValueRow>(batch[0]);
  const coveredThrough = spec.live ? null : (firstOf<{ day: string | null }>(batch[1])?.day ?? null);

  const labels = dayList(range);
  const a = new Map<string, number>();
  const b = new Map<string, number>();
  const notCounted = new Set<string>();
  for (const row of results) {
    if (row.a === null && spec.gaps) notCounted.add(row.day);
    a.set(row.day, row.a ?? 0);
    b.set(row.day, row.b ?? 0);
  }

  const fill = (byDay: Map<string, number>): (number | null)[] =>
    spec.live ? densify(labels, byDay) : densifyCovered(labels, byDay, coveredThrough);
  const usersFrom = spec.newUsers ? newUsersFrom(env) : '';
  const first = fill(a).map((value, i) => (notCounted.has(labels[i]!) || labels[i]! < usersFrom ? null : value));
  const datasets = [{ label: spec.labels[0], data: first }];
  if (spec.labels.length === 2) datasets.push({ label: spec.labels[1], data: fill(b) });

  return {
    body: {
      range,
      metric,
      title: spec.title,
      /** Last day with real numbers; null for a live series, which runs through today. */
      covered_through: spec.live ? null : coveredThrough,
      /** The first day this series is counted from, when that is after the start of the range. */
      counted_from: usersFrom > range.from ? usersFrom : null,
      labels,
      datasets,
      rows: labels.map((day, i) => ({
        day,
        ...Object.fromEntries(datasets.map((d) => [d.label, d.data[i] ?? null])),
      })),
    },
    cacheControl: CACHE_CONTROL,
  };
}

/** "Session run length over time": one series per duration bucket, bucket-ordered. */
async function durationBucketSeries(env: Env, range: Range): Promise<ApiResult> {
  const batch = await env.DB.batch([
    env.DB.prepare(
      `SELECT day, value, sum(count) AS n
         FROM daily_dim_counts
        WHERE dim = 'duration_bucket' AND event = 'index' AND day BETWEEN ? AND ?
        GROUP BY day, value`,
    ).bind(range.from, range.to),
    env.DB.prepare(COVERAGE_SQL),
  ]);
  const results = rowsOf<{ day: string; value: string; n: number }>(batch[0]);
  const coveredThrough = firstOf<{ day: string | null }>(batch[1])?.day ?? null;

  const labels = dayList(range);
  const perBucket = new Map<string, Map<string, number>>();
  for (const row of results) {
    let series = perBucket.get(row.value);
    if (!series) perBucket.set(row.value, (series = new Map()));
    series.set(row.day, row.n ?? 0);
  }

  // Fixed buckets first and always present (a bucket with no runs is a real zero,
  // and dropping it would silently renumber the ordinal colour ramp); anything
  // unexpected from an older client is appended rather than hidden.
  const extra = [...perBucket.keys()].filter((v) => !DURATION_BUCKETS.includes(v as never)).sort();
  const order = [...DURATION_BUCKETS, ...extra];

  const datasets = order.map((bucket) => ({
    label: bucket,
    data: densifyCovered(labels, perBucket.get(bucket) ?? new Map(), coveredThrough),
  }));

  return {
    body: {
      range,
      metric: 'duration_buckets',
      title: 'Indexing run length over time',
      covered_through: coveredThrough,
      labels,
      datasets,
      rows: labels.map((day, i) => ({
        day,
        ...Object.fromEntries(datasets.map((d) => [d.label, d.data[i] ?? null])),
      })),
    },
    cacheControl: CACHE_CONTROL,
  };
}

// ---------------------------------------------------------------------------
// /api/breakdown — the bars and pies
// ---------------------------------------------------------------------------

interface BreakdownRow {
  value: string;
  count: number;
  machines: number;
}

/**
 * Sums one dimension over the range.
 *
 * On the `machines` metric: `daily_dim_counts.machines` is per day, so summing
 * it over a range gives **machine-days**, not distinct machines — a machine
 * seen on ten days counts ten times. A range-wide distinct count per dimension
 * value is not recoverable from the rollups at all (it would need the raw
 * events, which are purged), so rather than quietly presenting one as the
 * other, the number is honestly named machine-days everywhere it appears, and
 * the panels that use it are share-of-total panels where the distinction does
 * not move the shape.
 *
 * The inner `max(machines)` is the other half of that honesty: the same machine
 * emits install *and* index *and* usage_rollup on one day, each carrying `os`,
 * so summing `machines` across event types would triple-count it. Taking the
 * largest single-event count for the day is the closest lower bound the rollups
 * can give. When a dim belongs to exactly one event (or `?event=` pins it) the
 * `max` is over a single row and the question does not arise.
 */
async function breakdown(env: Env, url: URL, range: Range): Promise<ApiResult> {
  const dim = url.searchParams.get('dim') ?? '';
  const spec = DIMS[dim];
  if (!spec) return fail(`unknown dim — one of: ${Object.keys(DIMS).join(', ')}`);

  const requestedMetric = url.searchParams.get('metric');
  if (requestedMetric !== null && requestedMetric !== 'count' && requestedMetric !== 'machines') {
    return fail('metric must be count or machines');
  }
  const metric = requestedMetric ?? spec.metric;

  const rawLimit = url.searchParams.get('limit');
  const limit = rawLimit === null ? DEFAULT_BREAKDOWN_LIMIT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_BREAKDOWN_LIMIT) {
    return fail(`limit must be an integer between 1 and ${MAX_BREAKDOWN_LIMIT}`);
  }

  const event = url.searchParams.get('event') ?? spec.event ?? null;
  if (event !== null && !/^[a-z_]{1,32}$/.test(event)) return fail('event must be a bare event name');

  const binds: (string | number)[] = [dim, range.from, range.to];
  if (event !== null) binds.push(event);

  const { results } = await env.DB.prepare(
    `SELECT value, sum(day_count) AS count, sum(day_machines) AS machines
       FROM (SELECT day, value, sum(count) AS day_count, max(machines) AS day_machines
               FROM daily_dim_counts
              WHERE dim = ? AND day BETWEEN ? AND ?${event !== null ? ' AND event = ?' : ''}
              GROUP BY day, value)
      GROUP BY value`,
  )
    .bind(...binds)
    .all<BreakdownRow>();

  const rows = results.map((r) => ({
    value: r.value,
    count: r.count ?? 0,
    machines: r.machines ?? 0,
  }));

  const pick = (r: BreakdownRow): number => (metric === 'machines' ? r.machines : r.count);

  let ordered: BreakdownRow[];
  let truncated = false;
  if (spec.order === 'bucket' && spec.buckets) {
    // An ordered scale: the buckets keep their own order and all of them show,
    // including empty ones, so the ordinal colour ramp always means the same thing.
    const found = new Map(rows.map((r) => [r.value, r]));
    const extra = rows.filter((r) => !spec.buckets?.includes(r.value)).sort((x, y) => pick(y) - pick(x));
    ordered = [
      ...spec.buckets.map((b) => found.get(b) ?? { value: b, count: 0, machines: 0 }),
      ...extra,
    ];
  } else {
    const sorted = [...rows].sort(
      spec.order === 'version_desc'
        ? (x, y) => compareVersionsDesc(x.value, y.value)
        : (x, y) => pick(y) - pick(x) || x.value.localeCompare(y.value),
    );
    if (sorted.length > limit) {
      // Fold rather than truncate: a chopped bar chart quietly changes what the
      // total means, and "Other" keeps the panel's total honest.
      const head = sorted.slice(0, limit);
      const tail = sorted.slice(limit);
      ordered = [
        ...head,
        {
          value: 'Other',
          count: tail.reduce((n, r) => n + r.count, 0),
          machines: tail.reduce((n, r) => n + r.machines, 0),
        },
      ];
      truncated = true;
    } else {
      ordered = sorted;
    }
  }

  const data = ordered.map(pick);
  return {
    body: {
      range,
      dim,
      event,
      metric,
      title: spec.label,
      labels: ordered.map((r) => r.value),
      datasets: [{ label: metric === 'machines' ? 'Machine-days' : 'Events', data }],
      rows: ordered,
      total: data.reduce((n, v) => n + v, 0),
      /** True when the tail was folded into an "Other" bar. */
      truncated,
    },
    cacheControl: CACHE_CONTROL,
  };
}

// ---------------------------------------------------------------------------
// /api/activation — install → first index
// ---------------------------------------------------------------------------

interface ActivationRow {
  day: string;
  installs: number;
  activated: number;
}

/**
 * Of the machines whose FIRST day falls in the range, how many ran an index
 * within `window` days of it.
 *
 * The cohort key is `machine_first_seen`, not install events: a machine that
 * reinstalls does not re-enter the funnel, which is what makes this a
 * conversion rate rather than an install-event ratio.
 *
 * "Ran an index" is `machine_first_seen.first_index_day`, the earliest day each
 * machine indexed. The ingest worker lowers it as each index event is stored — so a
 * run that uploads days late still counts — and the rollup re-derives it from raw
 * events. The cron then counts each cohort by the days between the two
 * (`cohort_activation`, recounted nightly for two months, while a late upload can
 * still change it), and this reads those counts: a few dozen rows a cohort. It has
 * been a join against raw `events` (~55 s per week of cohorts) and then a scan of
 * `machine_first_seen` over the range (half a million rows a month); each held D1's
 * single query lane long enough to fail the panels waiting behind it. A first index
 * day is never before the first day (the ingest path keeps first_day at the
 * machine's earliest event), so "within the window" is a delay of at most `window`
 * days.
 *
 * Cohorts after the newest counted one are left out of the totals and drawn as
 * gaps, like every other counted number on the page.
 */
async function activation(env: Env, url: URL, range: Range): Promise<ApiResult> {
  const rawWindow = url.searchParams.get('window');
  const window = rawWindow === null ? DEFAULT_ACTIVATION_WINDOW : Number(rawWindow);
  if (!Number.isInteger(window) || window < 1 || window > MAX_ACTIVATION_WINDOW) {
    return fail(`window must be an integer between 1 and ${MAX_ACTIVATION_WINDOW}`);
  }

  const batch = await env.DB.batch([
    env.DB.prepare(
      `SELECT first_day AS day,
              sum(machines) AS installs,
              sum(CASE WHEN delay BETWEEN 0 AND ? THEN machines ELSE 0 END) AS activated
         FROM cohort_activation
        WHERE first_day BETWEEN ? AND ?
        GROUP BY first_day`,
    ).bind(window, range.from, range.to),
    env.DB.prepare(COHORT_COVERAGE_SQL),
  ]);

  const rows = rowsOf<ActivationRow>(batch[0]);
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const labels = dayList(range);

  // Cohorts younger than the window have not finished converting yet, so their
  // rate is a floor, not a result. Marked rather than dropped: hiding the last
  // week of a conversion chart is its own kind of lie.
  const coveredThrough = firstOf<{ day: string | null }>(batch[1])?.day ?? null;
  const incompleteFrom = addDays(coveredThrough ?? utcDay(Date.now()), -(window - 1));
  // Nor is a cohort from before new users can be told from existing ones: a machine
  // that had been using the tool for months "indexed within a day" of the records
  // starting, and a funnel of such machines reads as near-perfect.
  const usersFrom = newUsersFrom(env);
  const counted = (day: string): boolean => coveredThrough !== null && day <= coveredThrough && day >= usersFrom;

  let installs = 0;
  let activated = 0;
  const detail = labels.map((day) => {
    const row = byDay.get(day);
    const dayInstalls = row?.installs ?? 0;
    if (!counted(day)) {
      return { day, installs: dayInstalls, activated: null, rate: null, complete: false };
    }
    const dayActivated = row?.activated ?? 0;
    installs += dayInstalls;
    activated += dayActivated;
    return {
      day,
      installs: dayInstalls,
      activated: dayActivated,
      rate: dayInstalls > 0 ? dayActivated / dayInstalls : null,
      complete: day < incompleteFrom,
    };
  });

  return {
    body: {
      range,
      window_days: window,
      installs,
      activated,
      dropped: installs - activated,
      rate: installs > 0 ? activated / installs : null,
      /** Cohorts from this day on have not had the full window to convert. */
      incomplete_from: incompleteFrom,
      /** The last cohort day in the totals: later cohorts have no conversions counted yet. */
      covered_through: coveredThrough,
      /** The first cohort day in the totals, when that is after the start of the range. */
      cohorts_from: usersFrom > range.from ? usersFrom : null,
      labels,
      datasets: [
        {
          label: 'Activation rate',
          data: detail.map((d) => (d.rate === null ? null : Math.round(d.rate * 1000) / 10)),
        },
      ],
      rows: detail,
    },
    cacheControl: CACHE_CONTROL,
  };
}

// ---------------------------------------------------------------------------
// /api/retention — day 0–14 cohort curve
// ---------------------------------------------------------------------------

/**
 * For machines first seen in the range, the share still active k days later.
 *
 * Read off `cohort_retention`, which the cron counts from `machine_days` +
 * `machine_first_seen` (neither of which the retention purge touches), so this
 * answers for any range in history. It used to join the two here, every machine of
 * the range with every day it was active, on each page load.
 *
 * The denominator is per-k, not the whole cohort: a machine first seen
 * yesterday cannot have a day-7 data point, and dividing by it anyway would
 * bend every recent cohort's curve toward zero. So day k is measured only over
 * the machines that have actually had k days to come back — `eligible[k]`. The
 * numerator takes the same cohorts and no others: a cohort recounted during the
 * day already has machines on a day k that is today, and counting those over a
 * denominator that leaves the cohort out reads as a rate above the real one.
 */
async function retention(env: Env, range: Range): Promise<ApiResult> {
  // Cohorts from before new users can be told from existing ones are left out: they
  // are mostly machines that had been using the tool for months, and they come back.
  const usersFrom = newUsersFrom(env);
  const from = usersFrom > range.from ? usersFrom : range.from;
  const batch = await env.DB.batch([
    env.DB.prepare(
      `SELECT k, sum(machines) AS machines
         FROM cohort_retention
        WHERE first_day BETWEEN ? AND ? AND k <= ?
          AND date(first_day, '+' || k || ' days') <= (${COHORT_COVERAGE_SQL})
        GROUP BY k`,
    ).bind(from, range.to, RETENTION_DAYS),
    // A cohort's size is its day 0.
    env.DB.prepare(
      `SELECT first_day AS day, machines
         FROM cohort_retention WHERE first_day BETWEEN ? AND ? AND k = 0`,
    ).bind(from, range.to),
    // The newest day the cron counted cohorts for (a day with no new machine has a
    // row in `cohort_activation` all the same). Every cohort young enough to still
    // move was recounted in that run, so the counts are whole through this day and
    // say nothing of the next.
    env.DB.prepare(COHORT_COVERAGE_SQL),
  ]);

  const retained = new Map(
    rowsOf<{ k: number; machines: number }>(batch[0]).map((r) => [r.k, r.machines ?? 0]),
  );
  const cohortDays = rowsOf<{ day: string; machines: number }>(batch[1]);
  const cohortSize = cohortDays.reduce((n, r) => n + (r.machines ?? 0), 0);
  const latestDay = firstOf<{ day: string | null }>(batch[2])?.day ?? utcDay(Date.now());

  const rows = [];
  for (let k = 0; k <= RETENTION_DAYS; k++) {
    // Machines whose first day is early enough that day k has already happened.
    const cutoff = addDays(latestDay, -k);
    const eligible = cohortDays.reduce((n, r) => (r.day <= cutoff ? n + (r.machines ?? 0) : n), 0);
    const back = retained.get(k) ?? 0;
    rows.push({
      day: k,
      eligible,
      retained: back,
      rate: eligible > 0 ? back / eligible : null,
    });
  }

  return {
    body: {
      range,
      cohort: cohortSize,
      /** The first cohort day counted, when that is after the start of the range. */
      cohorts_from: usersFrom > range.from ? usersFrom : null,
      window_days: RETENTION_DAYS,
      labels: rows.map((r) => `Day ${r.day}`),
      datasets: [
        {
          label: 'Retained',
          data: rows.map((r) => (r.rate === null ? null : Math.round(r.rate * 1000) / 10)),
        },
      ],
      rows,
    },
    cacheControl: CACHE_CONTROL,
  };
}

// ---------------------------------------------------------------------------
// /api/health — liveness, and the only endpoint that is not range-scoped
// ---------------------------------------------------------------------------

async function health(env: Env): Promise<ApiResult> {
  try {
    const batch = await env.DB.batch<{ day: string | null }>([
      env.DB.prepare('SELECT max(day) AS day FROM events'),
      env.DB.prepare('SELECT max(day) AS day FROM daily_machines'),
    ]);
    return {
      body: {
        ok: true,
        database: {
          latest_event_day: batch[0]?.results[0]?.day ?? null,
          latest_rollup_day: batch[1]?.results[0]?.day ?? null,
        },
      },
    };
  } catch (err) {
    console.error(JSON.stringify({ msg: 'health query failed', err: String(err) }));
    return { body: { ok: false, error: 'database unavailable' }, status: 503 };
  }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

/**
 * Called only for an authenticated GET — src/index.ts owns the session gate and
 * turns what comes back into a Response.
 */
export async function handleApi(env: Env, url: URL): Promise<ApiResult> {
  if (url.pathname === '/api/session') return { body: { authenticated: true } };
  if (url.pathname === '/api/health') return health(env);
  if (url.pathname === '/api/meta') return meta(env);

  const ranged = new Set(['/api/summary', '/api/timeseries', '/api/breakdown', '/api/activation', '/api/retention']);
  if (!ranged.has(url.pathname)) return fail('not found', 404);

  const range = parseRange(url);
  if (isApiResult(range)) return range;

  for (let attempt = 0; ; attempt++) {
    try {
      switch (url.pathname) {
        case '/api/summary':
          return await summary(env, range);
        case '/api/timeseries':
          return await timeseries(env, url, range);
        case '/api/breakdown':
          return await breakdown(env, url, range);
        case '/api/activation':
          return await activation(env, url, range);
        case '/api/retention':
          return await retention(env, range);
        default:
          return fail('not found', 404);
      }
    } catch (err) {
      // D1 asking to be tried again (the cron or another panel had its one query
      // lane): once more after a moment, which a read can always afford.
      if (attempt === 0 && RETRYABLE.test(String(err))) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS));
        continue;
      }
      // The query failed, not the caller. Log the cause, tell the page something
      // it can put in the panel, and let the other panels carry on.
      console.error(JSON.stringify({ msg: 'api query failed', path: url.pathname, err: String(err) }));
      return { body: { error: 'query failed' }, status: 503 };
    }
  }
}
