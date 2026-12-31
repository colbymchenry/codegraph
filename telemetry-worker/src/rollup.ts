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
 *    before it again, because a client ships a day's usage only once that day is
 *    over, with the first process it runs afterwards: a day keeps growing for a week
 *    and more after it ends. Plus any older day that was missed or has since fallen
 *    short of the machines now known for it.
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
 * After that week, a day is rolled up again when the machines counted for it are
 * more than this share short of the machines now known for it. It is how a day
 * that was never rolled up is found (it is short of all of them), how the few
 * that report weeks late are counted, and how the days frozen early by the old
 * three-night schedule are put right, without anyone starting it.
 */
export const SHORT_SHARE = 0.01;
/**
 * The newest window that is counted ends this many days back, and the dashboard's
 * headline reads that one. A window is only as whole as its last days, and a
 * Friday's usage arrives on Monday: counted two days after it ends, a week's
 * machines seen on five days read a quarter low every Sunday and Monday. At four
 * days every weekday's window is within a few percent of where it ends up.
 */
export const WINDOW_SETTLE_DAYS = 4;
/**
 * Yesterday is rolled up again this often. At the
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
const DAILY_MACHINES = `INSERT INTO daily_machines (day, machines, prod_machines, user_machines)
   SELECT d.day, count(*), coalesce(sum(d.prod), 0),
          count(CASE WHEN d.prod = 1 AND f.installed_day <= d.day
                      AND (d.container = 0
                           OR EXISTS (SELECT 1 FROM machine_days o WHERE o.machine_id = d.machine_id AND o.day <> d.day))
                     THEN 1 END)
     FROM machine_days d
     LEFT JOIN machine_first_seen f ON f.machine_id = d.machine_id
    WHERE d.day = ?
    GROUP BY d.day
   ON CONFLICT (day) DO UPDATE
     SET machines = excluded.machines, prod_machines = excluded.prod_machines,
         user_machines = excluded.user_machines`;

// ---------------------------------------------------------------------------
// Who is a user
// ---------------------------------------------------------------------------
// A machine id is a random UUID in the home directory, so a fresh container or
// cloud sandbox is a new machine each time it is created, and most ids are seen on
// one day only. A machine is a user once CodeGraph has been installed on it for an
// AI agent: the installer ran on it (an `install` event), or an agent started the
// engine on it, which cannot happen before it is set up for that agent. A machine
// that only ever indexed is not one. `machine_first_seen.installed_day` is the
// earliest day on record that either happened (migrations/0006).
//
// An upgrade is proof of an install too, and of an older one than the day it is
// seen on: nobody upgrades what is not installed. A machine that runs `codegraph
// upgrade`, or whose installer found an earlier setup to refresh, has been a user
// for as long as it has been on record, so its `installed_day` is its first day
// and not the day of the upgrade. It is counted, and it is not a new user that day.

/**
 * A machine with an installed day is counted as a user unless it is one of two
 * things the headline has always left out: a machine only ever seen in CI, and a
 * container seen on a single day, whatever was installed in its image. Over
 * `machine_first_seen f`; one primary-key range per machine. Every count of users
 * applies it (the windows, the days, the cohorts, the dashboard's live tail), so
 * that "new users" cannot hold a machine that "users" refuses.
 */
export const COUNTS_AS_USER_SQL = `(SELECT sum(u.prod) > 0 AND NOT (count(*) = 1 AND sum(u.container) = 1)
                                      FROM machine_days u WHERE u.machine_id = f.machine_id)`;

/** Usage only a machine set up for an agent produces: the MCP server, a tool call, the prompt hook. */
export function isAgentRun(kind: string, name: string): boolean {
  return kind === 'mcp_tool' || name === 'serve' || name.startsWith('prompt-hook');
}
/** isAgentRun, over `usage_daily`. */
const AGENT_RUN_SQL = `(kind = 'mcp_tool' OR name = 'serve' OR substr(name, 1, 11) = 'prompt-hook')`;

/** Usage that shows CodeGraph was installed before that day: the upgrade command. */
export function isUpgradeRun(kind: string, name: string): boolean {
  return kind === 'cli_command' && name === 'upgrade';
}
/** isUpgradeRun, over `usage_daily`. */
const UPGRADE_RUN_SQL = `(kind = 'cli_command' AND name = 'upgrade')`;

/** The installer's own word for what it found: `fresh` on a machine with no setup, these on one that had one. */
export const REINSTALL_KINDS: readonly string[] = ['upgrade', 'reinstall'];
/** An `install` event's kind is one of REINSTALL_KINDS, over `events`. */
const REINSTALL_SQL = `coalesce(json_extract(props, '$.kind'), '') IN (${REINSTALL_KINDS.map((kind) => `'${kind}'`).join(', ')})`;

// The day is worked out from the proof, and the proof is what is stored: the
// earliest first-time install, the earliest agent start and the earliest upgrade
// (migrations/0007). Kept as one moving day, it depended on the order the events
// arrived in, and the ingest path and the pass over stored rows disagreed about a
// machine that upgraded and ran its agent on the same day.

/** A machine's proof of install, each kind by its earliest day. */
export interface InstallProof {
  /** The first day the machine was seen at all. */
  first: string;
  /** The installer set it up where there was no setup. */
  fresh: string | null;
  /** An agent started the engine. */
  agent: string | null;
  /** An upgrade: the command, or an installer run that found a setup to refresh. */
  upgrade: string | null;
}

/**
 * The day a machine became a user, or null if nothing shows it installed.
 * INSTALLED_DAY_SQL is this rule in SQL; the two are tested against each other.
 *
 * `recordsFrom` is the day the records now held begin ('' when they have no
 * beginning to speak of). A machine first seen before it has been a user since
 * its first day: the rows that could say when it was installed are gone, and
 * dating it to its first proof would make every long-standing user a new one on
 * the day the records start.
 */
export function installedDayOf(proof: InstallProof, recordsFrom: string): string | null {
  const { first, fresh, agent, upgrade } = proof;
  if (fresh === null && agent === null && upgrade === null) return null;
  if (first < recordsFrom) return first;
  // An upgrade proves an install older than itself, unless one is on record by then:
  // a first-time install that day or before, or an agent start before that day. (An
  // agent start on the day of the upgrade is the upgraded build being used.)
  if (upgrade !== null && !(fresh !== null && fresh <= upgrade) && !(agent !== null && agent < upgrade)) return first;
  if (fresh === null) return agent;
  if (agent === null) return fresh;
  return fresh < agent ? fresh : agent;
}

/** installedDayOf over a `machine_first_seen` row; `recordsFrom` is the placeholder for the day the records begin. */
export function installedDaySql(recordsFrom: string): string {
  return `CASE
      WHEN fresh_install_day IS NULL AND agent_day IS NULL AND upgrade_day IS NULL THEN NULL
      WHEN first_day < ${recordsFrom} THEN first_day
      WHEN upgrade_day IS NOT NULL
           AND (fresh_install_day IS NULL OR fresh_install_day > upgrade_day)
           AND (agent_day IS NULL OR agent_day >= upgrade_day) THEN first_day
      WHEN fresh_install_day IS NULL THEN agent_day
      WHEN agent_day IS NULL THEN fresh_install_day
      ELSE min(fresh_install_day, agent_day)
    END`;
}

/** The day the records now held begin, from USER_RECORDS_FROM; '' when unset or not a day. */
export function userRecordsFrom(env: Env): string {
  const raw = (env as { USER_RECORDS_FROM?: unknown }).USER_RECORDS_FROM;
  return typeof raw === 'string' && isValidDay(raw) ? raw : '';
}

/**
 * Lower each kind of proof to this day for the machines of one id range that the
 * day's rows show it for: `?1` the day, `?2` and `?3` the range. The ingest path
 * does the same as each batch is stored (src/index.ts); these are for rows stored
 * before it did, and for a day's rows before the purge takes them. Each only ever
 * lowers a day, so reading a day twice, or days in any order, changes nothing.
 */
const INSTALL_PROOF: readonly string[] = [
  `UPDATE machine_first_seen
      SET fresh_install_day = ?1
    WHERE (fresh_install_day IS NULL OR fresh_install_day > ?1)
      AND machine_id IN (SELECT machine_id FROM events
                          WHERE day = ?1 AND event = 'install' AND machine_id >= ?2 AND machine_id < ?3
                            AND NOT ${REINSTALL_SQL})`,
  `UPDATE machine_first_seen
      SET agent_day = ?1
    WHERE (agent_day IS NULL OR agent_day > ?1)
      AND machine_id IN (SELECT machine_id FROM usage_daily
                          WHERE day = ?1 AND machine_id >= ?2 AND machine_id < ?3 AND ${AGENT_RUN_SQL})`,
  `UPDATE machine_first_seen
      SET upgrade_day = ?1
    WHERE (upgrade_day IS NULL OR upgrade_day > ?1)
      AND machine_id IN (SELECT machine_id FROM events
                          WHERE day = ?1 AND event = 'install' AND machine_id >= ?2 AND machine_id < ?3
                            AND ${REINSTALL_SQL}
                         UNION
                         SELECT machine_id FROM usage_daily
                          WHERE day = ?1 AND machine_id >= ?2 AND machine_id < ?3 AND ${UPGRADE_RUN_SQL})`,
];

/**
 * Work the installed day out again for the machines of one id range that a day's
 * rows hold proof for: `?1` the day, `?2` and `?3` the range, `?4` the day the
 * records begin. Only rows whose day changes are written.
 */
const INSTALLED_DAY_FOR_DAY = `UPDATE machine_first_seen
      SET installed_day = ${installedDaySql('?4')}
    WHERE machine_id IN (SELECT machine_id FROM events
                          WHERE day = ?1 AND event = 'install' AND machine_id >= ?2 AND machine_id < ?3
                         UNION
                         SELECT machine_id FROM usage_daily
                          WHERE day = ?1 AND machine_id >= ?2 AND machine_id < ?3
                            AND (${AGENT_RUN_SQL} OR ${UPGRADE_RUN_SQL}))
      AND installed_day IS NOT ${installedDaySql('?4')}`;

/** The same for every machine of an id range: `?1` and `?2` the range, `?3` the day the records begin. */
const INSTALLED_DAY_FOR_RANGE = `UPDATE machine_first_seen
      SET installed_day = ${installedDaySql('?3')}
    WHERE machine_id >= ?1 AND machine_id < ?2
      AND installed_day IS NOT ${installedDaySql('?3')}`;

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
   AND machine_id IN (SELECT machine_id FROM events
                       WHERE day = ?1 AND event = 'index' AND machine_id >= ?2 AND machine_id < ?3)`;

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
  /** A `reset` was asked for and not done: the day's raw rows are gone, going, or about to. */
  resetIgnored: boolean;
  /** Machines whose first index day this rollup moved; their cohorts' activation needs counting again. */
  firstIndexMoved: number;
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
 * could do. It is ignored for the two days before that as well, which the purge
 * reaches before an interrupted rebuild could be asked for again.
 *
 * `purgedBefore` is the cut-off the purge last ran with. The purge takes a backlog
 * a thousand rows at a time, so a day before it can hold some of its raw rows and
 * not others: nothing is recomputed from them, or the upserts would write the
 * smaller counts of what is left over the whole ones the day earned. Its machine
 * count and its cohort come from `machine_days`, which is never purged.
 */
export async function rollupDay(
  lane: Lane,
  env: Env,
  day: string,
  opts: { cutoff: string; reset?: boolean; purgedBefore?: string },
): Promise<DayResult> {
  const pastRetention = day < opts.cutoff;
  const purged = opts.purgedBefore !== undefined && day < opts.purgedBefore;
  const reset = opts.reset === true && !purged && day > utcDay(Date.parse(`${opts.cutoff}T00:00:00Z`) + DAY_MS);
  const resetIgnored = opts.reset === true && !reset;
  let firstIndexMoved = 0;
  const deferred = (rows: number): DayResult => ({ day, rows, pastRetention, resetIgnored, firstIndexMoved, deferred: true });
  // Before the first write: a day the lane is closed for is left exactly as it was.
  if (!lane.open()) return deferred(0);

  if (purged) {
    await rollupCohort(lane, env, day);
    const machines = changesOf(await lane.batch([env.DB.prepare(DAILY_MACHINES).bind(day)]));
    return { day, rows: machines, pastRetention, resetIgnored, firstIndexMoved, deferred: false };
  }

  const fold = await foldLegacyUsage(lane, env, day);
  if (!fold.complete) return deferred(0);

  let rows = 0;
  if (reset) {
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
    const moved = changesOf(
      await lane.batch(group.map(([from, before]) => env.DB.prepare(FIRST_INDEX_DAY).bind(day, from, before))),
    );
    firstIndexMoved += moved;
    rows += moved;
  }

  // The machines first seen that day, as a cohort (see "Cohorts" below): counted with
  // the day, so that a day rolled up by hand or caught up weeks late has its cohort
  // on the dashboard at once and not when the cron next looks for missing ones.
  if (!lane.open()) return deferred(rows);
  await rollupCohort(lane, env, day);

  if (!lane.open()) return deferred(rows);
  rows += changesOf(await lane.batch(DAY_MARKERS.map((sql) => env.DB.prepare(sql).bind(day))));
  return { day, rows, pastRetention, resetIgnored, firstIndexMoved, deferred: false };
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
  /** What stopped it part way, if something did: the counts above are what was done before it. */
  error?: string;
}

/**
 * Statements per round trip when a day's rows are read for what a machine keeps.
 * Each is small (one sixteenth of the machines of one day, by index), and the
 * one-time pass over every retained day makes thousands of them.
 */
const KEEP_BATCH = 16;

/** One day's statements, each over a sixteenth of the machines, a few to a round trip. */
async function perMachineRange(
  lane: Lane,
  env: Env,
  day: string,
  statements: ReadonlyArray<{ sql: string; extra?: readonly string[] }>,
): Promise<void> {
  const bound = machineIdRanges(1).flatMap(([from, before]) =>
    statements.map(({ sql, extra = [] }) => env.DB.prepare(sql).bind(day, from, before, ...extra)),
  );
  for (const group of chunked(bound, KEEP_BATCH)) await lane.batch(group);
}

/**
 * Record, from one day's raw rows, the two things about a machine that are kept
 * after those rows are gone: the day it first indexed, and its proof of install
 * (with the installed day worked out again from it). The purge calls it for a day
 * before deleting that day, so that rows stored while the cron was not running
 * (or before a column existed) are not deleted with what they alone could tell.
 */
async function keepWhatOutlives(lane: Lane, env: Env, day: string): Promise<void> {
  await perMachineRange(lane, env, day, [
    { sql: FIRST_INDEX_DAY },
    ...INSTALL_PROOF.map((sql) => ({ sql })),
    { sql: INSTALLED_DAY_FOR_DAY, extra: [userRecordsFrom(env)] },
  ]);
}

/**
 * Delete raw events and usage counters older than the window, a day at a time and
 * oldest first, a thousand or so rows per statement, which is the size D1 asks
 * for: one statement used to take a whole day of `usage_daily`, a quarter of a
 * million rows by November 2026. `id` is a rowid alias and the purge only ever
 * removes the oldest rows, so the keyset subquery stays a cheap index range scan
 * on (day, event); `usage_daily` is keyed by day and machine first, so a slice of
 * one day's machines is a primary-key range.
 *
 * Before a day's rows go, what they say about each machine for good is recorded
 * (keepWhatOutlives). A day whose rows are part deleted is recorded again by the
 * next run, which is harmless: the days only ever move earlier.
 *
 * Bounded by round trips and by time, so a backlog is worked off over the next
 * runs instead of taking this one's allowance from the rollups. A failure part
 * way through is returned with what was deleted before it, not thrown: the
 * counts of a run that purged three days and failed on the fourth are still true.
 */
export async function purgeOldEvents(lane: Lane, env: Env, cutoff: string): Promise<PurgeResult> {
  const until = Math.min(lane.deadline, Date.now() + PURGE_BUDGET_MS);
  const more = (): boolean => lane.open() && Date.now() < until;
  const times = <T>(make: () => T): T[] => Array.from({ length: PURGE_STATEMENTS }, make);

  const oldestDay = [
    env.DB.prepare(`SELECT min(day) AS day FROM events WHERE day < ?`),
    env.DB.prepare(`SELECT min(day) AS day FROM usage_daily WHERE day < ?`),
  ];
  const delEvents = env.DB.prepare(
    `DELETE FROM events WHERE id IN (SELECT id FROM events WHERE day = ? LIMIT ${PURGE_EVENT_ROWS})`,
  );
  const delUsage = env.DB.prepare(
    `DELETE FROM usage_daily
      WHERE day = ?1
        AND machine_id IN (SELECT DISTINCT machine_id FROM usage_daily WHERE day = ?1 LIMIT ${PURGE_USAGE_MACHINES})`,
  );

  const queriesBefore = lane.queries;
  let deleted = 0;
  let usageDeleted = 0;
  // Each table has its own allowance of deleting round trips, as it always had.
  let eventTrips = 0;
  let usageTrips = 0;
  const result = (capped: boolean, error?: string): PurgeResult => ({
    cutoff,
    deleted,
    usageDeleted,
    batches: lane.queries - queriesBefore,
    capped,
    ...(error === undefined ? {} : { error }),
  });
  try {
    for (;;) {
      if (!more()) return result(true);
      const found = await lane.batch(oldestDay.map((statement) => statement.bind(cutoff)));
      const days = found.map((r) => ((r.results ?? [])[0] as { day?: string | null } | undefined)?.day ?? null);
      const day = days.filter((d): d is string => d !== null).sort()[0];
      if (day === undefined) return result(false);

      if (!more()) return result(true);
      await keepWhatOutlives(lane, env, day);

      let eventsLeft = false;
      for (let removed = PURGE_STATEMENTS * PURGE_EVENT_ROWS; removed === PURGE_STATEMENTS * PURGE_EVENT_ROWS; eventTrips++) {
        if (!more()) return result(true);
        if (eventTrips >= PURGE_MAX_ROUND_TRIPS) {
          eventsLeft = true;
          break;
        }
        removed = changesOf(await lane.batch(times(() => delEvents.bind(day))));
        deleted += removed;
      }
      for (let removed = -1; removed !== 0; usageTrips++) {
        if (usageTrips >= PURGE_MAX_ROUND_TRIPS || !more()) return result(true);
        removed = changesOf(await lane.batch(times(() => delUsage.bind(day))));
        usageDeleted += removed;
      }
      // The day still has events: the next run takes it up again.
      if (eventsLeft) return result(true);
    }
  } catch (err) {
    return result(true, String(err));
  }
}

/** Id ranges whose installed day is worked out per round trip, when the pass below ends. */
const INSTALLED_SWEEP_BATCH = 16;

/**
 * Who is a user, for what was stored before the ingest path recorded it: one pass
 * over the days that still have raw rows, oldest first, lowering each machine's
 * proof of install, and then one sweep that works every machine's installed day
 * out from its proof. Every count of users waits for it (runScheduled).
 *
 * `scan` is where it has got to, and is moved on as each day is done, so that a
 * failure or the end of a run costs the day in hand and no more: '' before the
 * first day, the last day read while it reads, 'sweep' once the days are read,
 * 'done' at the end. The sweep is a few hundred small statements and is simply
 * made again if a run ends in the middle of it.
 */
async function recordInstallProof(lane: Lane, env: Env, scan: { at: string }): Promise<void> {
  const nextDay = [
    env.DB.prepare(`SELECT min(day) AS day FROM events WHERE day > ?`),
    env.DB.prepare(`SELECT min(day) AS day FROM usage_daily WHERE day > ?`),
  ];
  while (scan.at !== 'sweep') {
    if (!lane.open()) return;
    const found = await lane.batch(nextDay.map((statement) => statement.bind(scan.at)));
    const day = found
      .map((r) => ((r.results ?? [])[0] as { day?: string | null } | undefined)?.day ?? null)
      .filter((d): d is string => d !== null)
      .sort()[0];
    if (day === undefined) {
      scan.at = 'sweep';
      break;
    }
    await perMachineRange(lane, env, day, INSTALL_PROOF.map((sql) => ({ sql })));
    scan.at = day;
  }
  const recordsFrom = userRecordsFrom(env);
  for (const group of chunked(machineIdRanges(2), INSTALLED_SWEEP_BATCH)) {
    if (!lane.open()) return;
    await lane.batch(group.map(([from, before]) => env.DB.prepare(INSTALLED_DAY_FOR_RANGE).bind(from, before, recordsFrom)));
  }
  scan.at = 'done';
}

/** Days checked per round trip: each is one count over that day's entries in the `machine_days` day index. */
const CHECK_BATCH = 8;

/**
 * Days inside the retention window, older than the week every night rolls up
 * again, whose rollup is missing or short: newest first.
 *
 * Every active day has `machine_days` rows, written as its events arrive, and a
 * rolled-up day has a `daily_machines` row holding how many of them it counted. A
 * day with no such row was missed (a run failed, or the database refused writes);
 * a day whose row is more than SHORT_SHARE below the rows there now was rolled up
 * before its machines had reported. Either is rolled up again, so an outage heals
 * in the hours after it ends, and a day goes on being corrected for as long as
 * ingest accepts events for it.
 *
 * One small count per day, a few per round trip: asking for all of them in one
 * statement scans every row of the window, ten million of them.
 */
async function shortDays(
  lane: Lane,
  env: Env,
  cutoff: string,
  before: string,
): Promise<{ days: string[]; complete: boolean }> {
  // A day rolled up before users were counted has no user count (NULL): it is due
  // too, or the daily chart keeps a gap there that nothing would ever fill.
  const counted = new Map(
    (
      await lane.all<{ day: string; machines: number; user_machines: number | null }>(
        env.DB.prepare(`SELECT day, machines, user_machines FROM daily_machines WHERE day >= ? AND day < ?`).bind(
          cutoff,
          before,
        ),
      )
    ).map((r) => [r.day, r.user_machines === null ? -1 : r.machines]),
  );
  const candidates: string[] = [];
  for (let ms = Date.parse(`${before}T00:00:00Z`) - DAY_MS; utcDay(ms) >= cutoff; ms -= DAY_MS) candidates.push(utcDay(ms));

  const days: string[] = [];
  for (const group of chunked(candidates, CHECK_BATCH)) {
    if (!lane.open()) return { days, complete: false };
    const results = await lane.batch(
      group.map((day) => env.DB.prepare(`SELECT count(*) AS n FROM machine_days WHERE day = ?`).bind(day)),
    );
    results.forEach((result, i) => {
      const day = group[i]!;
      const now = Number(((result.results ?? [])[0] as { n?: number } | undefined)?.n ?? 0);
      const had = counted.get(day);
      if (now > 0 && (had === undefined || had < 0 || now - had > now * SHORT_SHARE)) days.push(day);
    });
  }
  return { days, complete: true };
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
 * on two or more days and `g` on five or more; `c` machines that reported from a
 * container.
 *
 * And the users: `u` machines outside CI that had become users by the window's
 * last day (`installed_day`, one primary-key lookup per machine), `ur` of them on
 * two or more days and `ug` on five or more. A container seen on a single day in
 * all its history up to the window's end (`once`) is a run, not a user, whatever
 * was installed in its image: the same rule as COUNTS_AS_USER_SQL, taken from
 * the rows this statement is already reading.
 */
const WINDOW_SLICE = `SELECT ${WINDOW_DAYS.map(
  (w) =>
    `count(CASE WHEN d${w} > 0 THEN 1 END) AS m${w}, count(CASE WHEN p${w} > 0 THEN 1 END) AS p${w}, ` +
    `count(CASE WHEN p${w} > 0 AND d${w} >= 2 THEN 1 END) AS r${w}, count(CASE WHEN p${w} > 0 AND d${w} >= 5 THEN 1 END) AS g${w}, ` +
    `count(CASE WHEN p${w} > 0 AND inst AND NOT once THEN 1 END) AS u${w}, ` +
    `count(CASE WHEN p${w} > 0 AND inst AND d${w} >= 2 THEN 1 END) AS ur${w}, ` +
    `count(CASE WHEN p${w} > 0 AND inst AND d${w} >= 5 THEN 1 END) AS ug${w}, ` +
    `count(CASE WHEN c${w} > 0 THEN 1 END) AS c${w}`,
).join(', ')}
   FROM (SELECT ${WINDOW_DAYS.map(
     (w, i) =>
       `sum(day >= ?${i + 4}) AS d${w}, sum(CASE WHEN day >= ?${i + 4} THEN prod ELSE 0 END) AS p${w}, ` +
       `sum(CASE WHEN day >= ?${i + 4} THEN container ELSE 0 END) AS c${w}`,
   ).join(', ')},
                count(*) = 1 AND sum(container) = 1 AS once,
                coalesce((SELECT f.installed_day <= ?1 FROM machine_first_seen f
                           WHERE f.machine_id = machine_days.machine_id), 0) AS inst
           FROM machine_days
          WHERE machine_id >= ?2 AND machine_id < ?3 AND day <= ?1
          GROUP BY machine_id
         HAVING sum(day >= ?${WINDOW_DAYS.indexOf(LONGEST_WINDOW as (typeof WINDOW_DAYS)[number]) + 4}) > 0)`;

const WINDOW_UPSERT = `INSERT INTO window_machines
     (day, window_days, machines, prod_machines, returning_machines, regular_machines,
      user_machines, returning_users, regular_users, container_machines)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT (day, window_days) DO UPDATE
     SET machines = excluded.machines, prod_machines = excluded.prod_machines,
         returning_machines = excluded.returning_machines, regular_machines = excluded.regular_machines,
         user_machines = excluded.user_machines, returning_users = excluded.returning_users,
         regular_users = excluded.regular_users, container_machines = excluded.container_machines`;

/**
 * Count the machines of every window ending on `day`, replacing an earlier count.
 * False when the run's allowance ended first: nothing is stored, and the next run
 * starts the count again (a pass is half a minute, so there is nothing to resume).
 */
export async function rollupWindows(lane: Lane, env: Env, day: string): Promise<boolean> {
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
        totals.get(`u${w}`) ?? 0, totals.get(`ur${w}`) ?? 0, totals.get(`ug${w}`) ?? 0, totals.get(`c${w}`) ?? 0,
      ),
    ),
  );
  return true;
}

// ---------------------------------------------------------------------------
// Cohorts
// ---------------------------------------------------------------------------
// The retention curve and the activation funnel are both "of the machines that
// became users on day C, how many …" (`installed_day`: a machine that only ever
// indexed in a sandbox is in no cohort, where such machines used to be most of
// each one). The dashboard used to work them out on every load:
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
 * longest activation window (30 days): two months and a day covers every case.
 */
export const COHORT_RECOUNT_DAYS = 61;
/** Older cohorts with no counts yet that one run fills in, newest first. */
const MAX_COHORT_BACKFILL = 40;

/**
 * Machines of one cohort active k days after their first, for k = 0 … RETENTION_CURVE_DAYS.
 * Cleared first, like the activation counts below: a late upload can move every
 * machine of a small bucket to an earlier cohort.
 */
const COHORT_RETENTION_CLEAR = `DELETE FROM cohort_retention WHERE first_day = ?1`;
const COHORT_RETENTION = `INSERT INTO cohort_retention (first_day, k, machines)
   SELECT f.installed_day, CAST(julianday(d.day) - julianday(f.installed_day) AS INTEGER), count(*)
     FROM machine_first_seen f
     JOIN machine_days d ON d.machine_id = f.machine_id
    WHERE f.installed_day = ?1 AND d.day >= ?1 AND d.day <= date(?1, '+${RETENTION_CURVE_DAYS} days')
      AND ${COUNTS_AS_USER_SQL}
    GROUP BY 1, 2
   ON CONFLICT (first_day, k) DO UPDATE SET machines = excluded.machines`;

/**
 * Machines of one cohort by the days from the day they became users to their
 * first index run; -1 for none yet, 0 for one that had indexed before. Cleared first, in the same transaction: a machine moves
 * from -1 to its delay when it indexes, and a bucket that empties would otherwise
 * keep its old count. The last statement leaves a row for a day with no new
 * machine at all, so that it reads as counted and not as missing.
 */
const COHORT_ACTIVATION: readonly string[] = [
  `DELETE FROM cohort_activation WHERE first_day = ?1`,
  `INSERT INTO cohort_activation (first_day, delay, machines)
   SELECT f.installed_day,
          CASE WHEN f.first_index_day IS NULL THEN -1
               ELSE max(0, CAST(julianday(f.first_index_day) - julianday(f.installed_day) AS INTEGER)) END,
          count(*)
     FROM machine_first_seen f
    WHERE f.installed_day = ?1 AND ${COUNTS_AS_USER_SQL}
    GROUP BY 1, 2`,
  `INSERT OR IGNORE INTO cohort_activation (first_day, delay, machines) VALUES (?1, -1, 0)`,
];

/** Count one cohort, its activation and its retention curve, in one transaction. */
async function rollupCohort(lane: Lane, env: Env, day: string): Promise<void> {
  await lane.batch(
    [...COHORT_ACTIVATION, COHORT_RETENTION_CLEAR, COHORT_RETENTION].map((sql) => env.DB.prepare(sql).bind(day)),
  );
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
// last run ended with and left undone, which the dashboard shows: in November
// 2026 the runs counted nothing for four weeks, and nothing on the page said why.

interface RunState {
  /** Day → when it was last rolled up (ISO time), for the week a run comes back to. */
  regular: Record<string, string>;
  /** Day → when the windows ending on it were last counted (ISO time). */
  windows: Record<string, string>;
  /** The UTC day the recent cohorts were last recounted on; '' when they are due again. */
  cohorts: string;
  /** The UTC day the older days were last checked for a short rollup and none was left; '' when due. */
  checked: string;
  /**
   * Where the one pass that records proof of install from stored rows has got to:
   * '' before it starts, the last day read while it reads, 'sweep' while it works
   * the installed days out, 'done' after. Kept under a key of its own
   * (`proof_scan`): the pass of #3542 used `installed_scan`, and a 'done' left
   * there by it would have this one skipped with every proof column still empty.
   */
  installedScan: string;
}

/** A stored day → time map; anything unreadable is empty, which costs doing the work again and nothing else. */
function stamps(value: string | undefined): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(value ?? '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, string>;
  } catch {
    // fall through
  }
  return {};
}

async function loadState(lane: Lane, env: Env): Promise<RunState> {
  const rows = await lane.all<{ key: string; value: string }>(
    env.DB.prepare(
      `SELECT key, value FROM rollup_state
        WHERE key IN ('regular', 'windows', 'cohorts', 'checked', 'proof_scan', 'proof_records_from')`,
    ),
  );
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  let installedScan = byKey.get('proof_scan') ?? '';
  // The installed days were worked out with another beginning of the records
  // (USER_RECORDS_FROM was moved): the proof stands, and the days are worked out again.
  if (installedScan === 'done' && byKey.get('proof_records_from') !== userRecordsFrom(env)) installedScan = 'sweep';
  return {
    regular: stamps(byKey.get('regular')),
    windows: stamps(byKey.get('windows')),
    cohorts: byKey.get('cohorts') ?? '',
    checked: byKey.get('checked') ?? '',
    installedScan,
  };
}

const STATE_UPSERT = `INSERT INTO rollup_state (key, value, updated_at) VALUES (?, ?, ?)
   ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`;
/** The cut-off only ever moves forward: a longer retention later does not bring purged rows back. */
const PURGED_BEFORE_UPSERT = `INSERT INTO rollup_state (key, value, updated_at) VALUES ('purged_before', ?, ?)
   ON CONFLICT (key) DO UPDATE SET value = max(value, excluded.value), updated_at = excluded.updated_at`;

/**
 * Store what this run did and how it ended. `error` is null for a clean run;
 * `purgedBefore` is the cut-off the purge ran with, or null if it did not run.
 */
async function saveState(
  lane: Lane,
  env: Env,
  state: RunState,
  summary: Record<string, unknown>,
  error: string | null,
  purgedBefore: string | null,
): Promise<void> {
  const at = new Date().toISOString();
  const put = (key: string, value: string): D1PreparedStatement => env.DB.prepare(STATE_UPSERT).bind(key, value, at);
  const statements = [
    put('regular', JSON.stringify(state.regular)),
    put('windows', JSON.stringify(state.windows)),
    put('cohorts', state.cohorts),
    put('checked', state.checked),
    put('proof_scan', state.installedScan),
    put('last_run', JSON.stringify(summary)),
    // Kept until a run ends clean, with when it happened: the dashboard's banner reads it.
    put('last_error', error === null ? '' : JSON.stringify({ at, message: error.slice(0, 500) })),
  ];
  if (state.installedScan === 'done') statements.push(put('proof_records_from', userRecordsFrom(env)));
  if (error === null) statements.push(put('last_ok', at));
  if (purgedBefore !== null) statements.push(env.DB.prepare(PURGED_BEFORE_UPSERT).bind(purgedBefore, at));
  // Through the lane, closed or not: a refusal here is waited out like any other,
  // or a clean run would end as a failed one for want of its last write.
  await lane.batch(statements);
}

/**
 * True when work last done at `last` is due again: every FRESH_EVERY_MS with
 * `often`, otherwise once per UTC day.
 */
function dueAgain(last: string | undefined, atMs: number, often: boolean): boolean {
  const lastMs = last === undefined ? Number.NaN : Date.parse(last);
  if (!Number.isFinite(lastMs)) return true;
  return often ? atMs - lastMs >= FRESH_EVERY_MS : utcDay(lastMs) !== utcDay(atMs);
}

/**
 * The cron body, once an hour.
 *
 * 1. Purge. It is bounded, it deletes only days past the window (which nothing
 *    below recomputes), and it is the job that must not slip: a database that
 *    stops purging grows until D1's size cap refuses every write.
 *    Once only, after it: record the day each machine became a user from the
 *    rows stored before the ingest path did. Every step below counts users, so
 *    none of them runs until that pass is through the window.
 * 2. Roll up the week that is still arriving: each of its days once per UTC day,
 *    yesterday every six hours.
 * 3. Count the machines of the windows ending four to seven days back.
 * 4. Count the cohorts.
 * 5. Find the older days whose rollup is missing or short, and roll them up.
 *
 * In that order so that the newest numbers are right first: after an outage of
 * weeks the first run puts the last week, the headline and the cohorts on the
 * dashboard, and the following runs fill in the weeks behind them, which the run's
 * summary counts and the dashboard says while it lasts.
 *
 * Everything after the purge runs until the lane closes, on time (RUN_BUDGET_MS of
 * the 15 minutes Cloudflare gives a Cron Trigger) or on queries (D1 allows a
 * thousand an invocation). What did not fit is left exactly as it was and the next
 * hour's run takes it. An hour in which nothing is due costs half a dozen small
 * queries.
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
  const stamp = new Date(atMs).toISOString();

  const errors: string[] = [];
  const failure = (step: string, err: unknown): void => {
    errors.push(`${step}: ${String(err)}`);
    console.error(JSON.stringify({ msg: `${step} failed`, err: String(err) }));
  };

  // Without the state nothing says what is done. A run on a blank one would read
  // the stored rows for proof of install all over again, count every day again, and
  // save that blank over the real one: the next hour reads it instead.
  let state: RunState;
  try {
    state = await loadState(lane, env);
  } catch (err) {
    console.error(JSON.stringify({ msg: 'state read failed', err: String(err) }));
    throw new Error(`rollup run not started: state read: ${String(err)}`);
  }

  let purge: PurgeResult | null = null;
  try {
    purge = await purgeOldEvents(lane, env, cutoff);
    if (purge.error !== undefined) failure('purge', purge.error);
  } catch (err) {
    failure('purge', err);
  }

  // Who is a user, for what was stored before the ingest path recorded it. What it
  // got through is kept whether it finishes, runs out of time or fails.
  if (state.installedScan !== 'done') {
    const scan = { at: state.installedScan };
    try {
      await recordInstallProof(lane, env, scan);
    } catch (err) {
      failure('install-proof pass', err);
    }
    state.installedScan = scan.at;
    if (scan.at === 'done') {
      // Every installed day has just been worked out, so every count of users made
      // before now (by an earlier dating, if there was one) is due again. The older
      // days lose their user count, which the check below reads as due; the cohorts
      // and the windows are emptied, small tables all three, and counted afresh (a
      // window that ended more than a week ago is not counted again, and is better
      // missing than dated by another rule). On a first deploy none of it exists yet.
      try {
        await lane.batch([
          env.DB.prepare(`UPDATE daily_machines SET user_machines = NULL WHERE user_machines IS NOT NULL`),
          env.DB.prepare(`DELETE FROM cohort_retention`),
          env.DB.prepare(`DELETE FROM cohort_activation`),
          env.DB.prepare(`DELETE FROM window_machines`),
        ]);
        state.regular = {};
        state.windows = {};
        state.cohorts = '';
        state.checked = '';
      } catch (err) {
        failure('user-count reset', err);
        state.installedScan = 'sweep';
      }
    }
  }
  const usersKnown = state.installedScan === 'done';

  const rolled: string[] = [];
  const failed: string[] = [];
  const deferred: string[] = [];
  let rows = 0;
  let firstIndexMoved = 0;
  /** Roll one day up; false when it was left for a later run or failed. */
  const roll = async (day: string): Promise<boolean> => {
    if (!lane.open()) {
      deferred.push(day);
      return false;
    }
    try {
      const result = await rollupDay(lane, env, day, { cutoff, purgedBefore: cutoff });
      rows += result.rows;
      firstIndexMoved += result.firstIndexMoved;
      if (result.deferred) {
        deferred.push(day);
        return false;
      }
      rolled.push(day);
      return true;
    } catch (err) {
      failed.push(day);
      errors.push(`rollup of ${day}: ${String(err)}`);
      console.error(JSON.stringify({ msg: 'rollup day failed', day, err: String(err) }));
      return false;
    }
  };

  // The week that is still arriving, yesterday first.
  const lookback: string[] = [];
  for (let back = 1; back <= ROLLUP_LOOKBACK_DAYS; back++) lookback.push(utcDay(atMs - back * DAY_MS));
  let weekLeft = 0;
  for (const day of lookback) {
    if (!dueAgain(state.regular[day], atMs, day === yesterday)) continue;
    if (usersKnown && (await roll(day))) state.regular[day] = stamp;
    else weekLeft++;
  }
  const lookbackMoved = firstIndexMoved;
  // Only the days a run comes back to are remembered; older keys have done their job.
  state.regular = Object.fromEntries(Object.entries(state.regular).filter(([day]) => lookback.includes(day)));

  // The windows ending on each of those days that has had time to arrive, newest first.
  let windows = 0;
  let windowsLeft = 0;
  for (const day of lookback.slice(WINDOW_SETTLE_DAYS - 1)) {
    if (!dueAgain(state.windows[day], atMs, false)) continue;
    try {
      if (usersKnown && lane.open() && (await rollupWindows(lane, env, day))) {
        state.windows[day] = stamp;
        windows++;
      } else {
        windowsLeft++;
      }
    } catch (err) {
      windowsLeft++;
      failure(`window count of ${day}`, err);
    }
  }
  state.windows = Object.fromEntries(Object.entries(state.windows).filter(([day]) => lookback.includes(day)));

  let cohorts: CohortResult | null = null;
  try {
    if (usersKnown && lane.open()) {
      const recount = state.cohorts !== today;
      cohorts = await rollupCohorts(lane, env, today, recount);
      if (recount && cohorts.recent === COHORT_RECOUNT_DAYS) state.cohorts = today;
    }
  } catch (err) {
    failure('cohort count', err);
  }

  // Older days whose rollup is missing or short. Looked for once per UTC day, and
  // again every run for as long as one is left.
  let caughtUp = 0;
  let shortLeft = 0;
  if (usersKnown && state.checked !== today) {
    try {
      const found = lane.open() ? await shortDays(lane, env, cutoff, lookback[lookback.length - 1]!) : null;
      if (found !== null) {
        shortLeft = found.days.length;
        for (const day of found.days.slice(0, MAX_CATCHUP_DAYS)) {
          if (!(await roll(day))) continue;
          caughtUp++;
          shortLeft--;
        }
        if (found.complete && shortLeft === 0) state.checked = today;
      }
    } catch (err) {
      failure('short-day check', err);
    }
  }
  // A day rolled up after the cohorts were counted that gave machines their first
  // index day changed the activation of older cohorts: count them again next run.
  if (firstIndexMoved > lookbackMoved) state.cohorts = '';

  const summary = {
    msg: 'rollup run',
    days: rolled,
    /** Older days rolled up by this run because they were missing or short. */
    caught_up: caughtUp,
    /** Days this run started on or reached and left for the next. */
    deferred: deferred.length,
    /** Older days found missing or short and not rolled up yet. */
    short_left: shortLeft,
    /** Every day still due a rollup after this run, of the week and older: what the dashboard says is to come. */
    days_left: weekLeft + shortLeft,
    rows,
    failed: failed.length,
    /** Days whose windows this run counted, and days whose windows are still due. */
    windows,
    windows_left: windowsLeft,
    cohorts_recounted: cohorts?.recent ?? 0,
    cohorts_backfilled: cohorts?.backfilled ?? 0,
    /** False while older cohorts are still to be filled in, or the count did not run. */
    cohorts_complete: cohorts?.complete ?? false,
    /** False while the one pass that records who is a user is still reading stored rows: nothing is counted until it has. */
    users_known: usersKnown,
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
    await saveState(lane, env, state, summary, error, purge === null ? null : cutoff);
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
    // Where the purge has been: a day before it is not recomputed from what is left of it.
    const purged = await lane.first<{ value: string }>(
      env.DB.prepare(`SELECT value FROM rollup_state WHERE key = 'purged_before'`),
    );
    const purgedBefore = purged?.value;
    for (let back = span - 1; back >= 0; back--) {
      days.push(await rollupDay(lane, env, utcDay(endMs - back * DAY_MS), { cutoff, reset, purgedBefore }));
    }
  } catch (err) {
    console.error(JSON.stringify({ msg: 'manual rollup failed', through: day, err: String(err) }));
    return json({ error: 'rollup failed', through: day, completed: days }, 500);
  }

  const rows = days.reduce((total, d) => total + d.rows, 0);
  // A day past the window kept its rollups but ignored the reset — say so rather than
  // reporting a repair that did not happen.
  const resetIgnored = days.filter((d) => d.resetIgnored).map((d) => d.day);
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
