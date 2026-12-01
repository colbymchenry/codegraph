/**
 * codegraph telemetry ingest — telemetry.getcodegraph.com
 *
 * This file is public on purpose: it is the exact code that receives codegraph's
 * anonymous usage telemetry, so anyone can audit what is (and is not) stored.
 * The schema contract lives in docs/design/telemetry.md; the storage schema — the
 * complete list of what is kept — is migrations/.
 *
 * Guarantees enforced here:
 * - strict allowlist: unknown events are dropped, unknown properties are stripped
 * - the client IP is never read, logged, or stored
 * - accepted events land in our own Cloudflare D1 database and are never forwarded
 *   to a third-party analytics vendor — this worker makes no outbound requests
 * - per-machine rate limiting, bounded body/batch sizes
 * - the write happens off the response path (ctx.waitUntil); bodies are never logged
 * - raw events expire: a nightly cron rolls each day up into anonymous daily counts
 *   and then deletes the rows behind it (rollup.ts)
 */

import {
  handleAdminRollup,
  installedDaySql,
  isAgentRun,
  isUpgradeRun,
  pacing,
  REINSTALL_KINDS,
  retentionDays,
  runScheduled,
  userRecordsFrom,
} from './rollup';

const MAX_BODY_BYTES = 64 * 1024;
const MAX_EVENTS_PER_BATCH = 100;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Bare identifiers: tool/command/target/language names, versions.
const TOKEN_RE = /^[A-Za-z0-9_.:+-]+$/;
// Human-ish labels: MCP clientInfo names like "Claude Code", "cursor-vscode/1.2".
const LABEL_RE = /^[A-Za-z0-9_.:+/ @()-]+$/;

const infoText = (keepDays: number): string => `codegraph anonymous-telemetry ingest.

What gets collected (and what never does) is documented field-by-field:
https://github.com/colbymchenry/codegraph/blob/main/docs/design/telemetry.md
This endpoint's full source:
https://github.com/colbymchenry/codegraph/tree/main/telemetry-worker

Guarantees: no code, file paths, repo/file/symbol names, or query strings are ever
sent; the client IP is never read or stored; the machine ID is a random UUID the
client mints locally and can delete at any time. Accepted events are stored in our
own database on Cloudflare (D1) and are never forwarded to any third-party analytics
vendor. The stored schema is the complete list of what is kept:
https://github.com/colbymchenry/codegraph/tree/main/telemetry-worker/migrations

Individual events are deleted after ${keepDays} days. What outlives them: anonymous
daily totals (counts per day of things like operating system, version and language),
and which days each machine ID was active, so returning-user numbers survive. No event
details, and still nothing that identifies a person or a codebase.

Disable any time: codegraph telemetry off  |  CODEGRAPH_TELEMETRY=0  |  DO_NOT_TRACK=1
`;

type JsonObject = Record<string, unknown>;

/** Returns the sanitized value, or undefined to strip the property. */
type Sanitize = (v: unknown) => unknown;

const oneOf =
  (allowed: readonly string[]): Sanitize =>
  (v) =>
    typeof v === 'string' && allowed.includes(v) ? v : undefined;

const matching =
  (re: RegExp, maxLen: number): Sanitize =>
  (v) =>
    typeof v === 'string' && v.length > 0 && v.length <= maxLen && re.test(v) ? v : undefined;

const token = (maxLen: number): Sanitize => matching(TOKEN_RE, maxLen);
const label = (maxLen: number): Sanitize => matching(LABEL_RE, maxLen);

const tokenArray =
  (maxItems: number, maxLen: number): Sanitize =>
  (v) =>
    Array.isArray(v) &&
    v.length <= maxItems &&
    v.every((s) => typeof s === 'string' && s.length > 0 && s.length <= maxLen && TOKEN_RE.test(s))
      ? v
      : undefined;

const nonNegInt =
  (max: number): Sanitize =>
  (v) =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : undefined;

/**
 * THE allowlist. This mirrors docs/design/telemetry.md exactly — changing one
 * without the other is a bug. Anything not listed here does not exist as far
 * as this endpoint is concerned.
 */
// `sqlite_backend` (`native`/`wasm`) below is a LEGACY field: pre-schema-v2 clients
// (≤ June 2026) sent it, but node:sqlite is now the only backend so current clients
// omit it. Kept here so old clients' events still validate; safe to drop once their
// share is negligible. Never `required`.
const EVENTS: Record<string, { required: readonly string[]; props: Record<string, Sanitize> }> = {
  install: {
    required: ['scope', 'kind'],
    props: {
      targets: tokenArray(12, 24),
      scope: oneOf(['local', 'global']),
      kind: oneOf(['fresh', 'upgrade', 'reinstall']),
      sqlite_backend: oneOf(['native', 'wasm']),
    },
  },
  index: {
    required: [],
    props: {
      languages: tokenArray(32, 24),
      file_count_bucket: oneOf(['<100', '100-1k', '1k-10k', '10k+']),
      duration_bucket: oneOf(['<10s', '10-60s', '1-5m', '5m+']),
      sqlite_backend: oneOf(['native', 'wasm']),
    },
  },
  usage_rollup: {
    required: ['kind', 'name', 'count'],
    props: {
      kind: oneOf(['mcp_tool', 'cli_command']),
      name: token(64),
      count: nonNegInt(1_000_000),
      error_count: nonNegInt(1_000_000),
      client_name: label(64),
      client_version: label(32),
    },
  },
  uninstall: {
    required: [],
    props: { targets: tokenArray(12, 24) },
  },
};

/** Envelope fields shared by every event in a batch (sanitized, all optional). */
const ENVELOPE_PROPS: Record<string, Sanitize> = {
  codegraph_version: token(32),
  os: token(16),
  arch: token(16),
  node_major: nonNegInt(99),
  ci: (v) => (typeof v === 'boolean' ? v : undefined),
  // Inside a container or a cloud workspace (engine schema 3 on). One boolean.
  container: (v) => (typeof v === 'boolean' ? v : undefined),
  schema_version: nonNegInt(99),
};

/**
 * One sanitized event, ready to become one `events` row. The envelope is NOT
 * folded in here: it is identical for every event in a batch and lands in its own
 * columns, so it is carried alongside (`common`) and bound at write time.
 */
interface StoredEvent {
  event: string;
  /** Clamped ISO 8601 UTC; absent when the client sent none or sent nonsense. */
  ts?: string;
  /** Event-specific props only — stored as the `props` JSON column. */
  props: JsonObject;
}

function clampTimestamp(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return undefined;
  const now = Date.now();
  // Rollups arrive up to a few days late (offline buffers); reject implausible times.
  if (t > now + 10 * 60_000 || t < now - 30 * 86_400_000) return undefined;
  return new Date(t).toISOString();
}

function sanitizeEvent(raw: unknown): StoredEvent | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const e = raw as JsonObject;
  if (typeof e.event !== 'string') return null;
  const spec = EVENTS[e.event];
  if (!spec) return null;

  const rawProps = (typeof e.props === 'object' && e.props !== null ? e.props : {}) as JsonObject;
  const props: JsonObject = {};
  for (const [key, sanitize] of Object.entries(spec.props)) {
    const val = sanitize(rawProps[key]);
    if (val !== undefined) props[key] = val;
  }
  for (const req of spec.required) {
    if (!(req in props)) return null;
  }

  const out: StoredEvent = { event: e.event, props };
  const ts = clampTimestamp(e.ts);
  if (ts !== undefined) out.ts = ts;
  return out;
}

/**
 * Re-narrow a sanitized envelope value for binding. The ENVELOPE_PROPS sanitizers
 * already guarantee these types; these just turn "absent" into a NULL bind.
 */
const asText = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const asInt = (v: unknown): number | null => (typeof v === 'number' ? v : null);
const asFlag = (v: unknown): number | null => (typeof v === 'boolean' ? (v ? 1 : 0) : null);

const INSERT_EVENT = `INSERT INTO events (
  received_at, ts, day, event, machine_id,
  codegraph_version, os, arch, node_major, ci, schema_version, props
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

// prod = 0 only if EVERY event this machine sent that day carried ci = 1, so a later
// non-CI batch flips the day to production and never back (max, not overwrite).
// container = 1 once any batch for the day came from inside one (migrations/0006).
const UPSERT_MACHINE_DAY = `INSERT INTO machine_days (machine_id, day, prod, container) VALUES (?, ?, ?, ?)
  ON CONFLICT (machine_id, day) DO UPDATE SET prod = max(machine_days.prod, excluded.prod),
                                              container = max(machine_days.container, excluded.container)`;

// A late-arriving offline buffer can move a machine's first day earlier, never later —
// and its first index day (the activation funnel's input) the same way. That one is set
// here as well as by the nightly rollup because the rollup only re-rolls the last three
// days, while this path accepts events up to 30 days old: an index run that uploads a
// week late would otherwise never count. SQLite's multi-argument min() is NULL when
// either side is, hence the coalesce: a batch with no index run leaves the stored day
// alone, and the first index run on record sets it.
//
// The proof that a machine has CodeGraph installed is kept the same way, each kind
// by its earliest day (migrations/0007): a first-time install, an agent start, an
// upgrade. The day it became a user is worked out from them by the statement after
// this one, in the same transaction, so the same events give the same day in
// whatever order they arrive.
const UPSERT_FIRST_SEEN = `INSERT INTO machine_first_seen
    (machine_id, first_day, first_index_day, fresh_install_day, agent_day, upgrade_day)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6)
  ON CONFLICT (machine_id) DO UPDATE SET
    first_day = min(machine_first_seen.first_day, excluded.first_day),
    first_index_day = coalesce(min(machine_first_seen.first_index_day, excluded.first_index_day),
                               machine_first_seen.first_index_day, excluded.first_index_day),
    fresh_install_day = coalesce(min(machine_first_seen.fresh_install_day, excluded.fresh_install_day),
                                 machine_first_seen.fresh_install_day, excluded.fresh_install_day),
    agent_day = coalesce(min(machine_first_seen.agent_day, excluded.agent_day),
                         machine_first_seen.agent_day, excluded.agent_day),
    upgrade_day = coalesce(min(machine_first_seen.upgrade_day, excluded.upgrade_day),
                           machine_first_seen.upgrade_day, excluded.upgrade_day)`;
// `?2` is the day the records now held begin (USER_RECORDS_FROM). Only a day that changes is written.
const SET_INSTALLED_DAY = `UPDATE machine_first_seen
     SET installed_day = ${installedDaySql('?2')}
   WHERE machine_id = ?1 AND installed_day IS NOT ${installedDaySql('?2')}`;

// usage_rollup counters ADD into one row per machine × day × tool (migrations/0003):
// clients upload the same counter many times over — once per process — so storing
// a row per upload grew without bound.
const UPSERT_USAGE = `INSERT INTO usage_daily (
  day, machine_id, kind, name, client_name, client_version,
  codegraph_version, os, arch, node_major, count, error_count
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (day, machine_id, kind, name, client_name, client_version, codegraph_version, os, arch, node_major)
  DO UPDATE SET count = usage_daily.count + excluded.count,
                error_count = usage_daily.error_count + excluded.error_count`;

interface UsageCounter {
  day: string;
  kind: string;
  name: string;
  clientName: string;
  clientVersion: string;
  count: number;
  errors: number;
}

/**
 * Folds a batch's usage_rollup events into one counter per day × tool × client.
 * Old clients send up to 100 copies of the same `count: 1` line per request; this
 * turns them into one upsert instead of a hundred.
 */
function foldUsage(events: StoredEvent[], receivedAt: string): UsageCounter[] {
  const byKey = new Map<string, UsageCounter>();
  for (const e of events) {
    const day = (e.ts ?? receivedAt).slice(0, 10);
    const kind = String(e.props.kind);
    const name = String(e.props.name);
    const clientName = typeof e.props.client_name === 'string' ? e.props.client_name : '';
    const clientVersion = typeof e.props.client_version === 'string' ? e.props.client_version : '';
    const key = [day, kind, name, clientName, clientVersion].join('\u0000');
    const counter = byKey.get(key) ?? { day, kind, name, clientName, clientVersion, count: 0, errors: 0 };
    counter.count += typeof e.props.count === 'number' ? e.props.count : 0;
    counter.errors += typeof e.props.error_count === 'number' ? e.props.error_count : 0;
    byKey.set(key, counter);
  }
  return [...byKey.values()];
}

/**
 * What D1 says when it turns a database away for having done too much in the last
 * ten seconds. It refuses before it runs anything, so the batch was not applied in
 * part or in whole and can be sent again, the usage counters that add included.
 * No other failure is retried: one that happened after the commit would add them twice.
 */
const OVERLOADED = /D1 DB is overloaded/i;
/**
 * How long a refused write waits before it is sent again. The write is off the
 * response path (ctx.waitUntil), so the client is not kept, and the refusals last
 * about as long as the ten-second window they are measured over. Without this,
 * every upload that arrived while the database was turning work away was lost:
 * 57 of them in the half minute after one night's rollup in November 2026.
 */
const WRITE_RETRY_WAITS_MS = [2_000, 9_000] as const;

/**
 * Persist a sanitized batch: one `events` row per lifecycle event, usage counters
 * added into `usage_daily`, plus the machine×day and first-seen bookkeeping the
 * dashboard's retention/activation panels need. One D1 `batch()` = one implicit
 * transaction = one round trip.
 *
 * Fail-silent by design: the client treats every response as final and never retries,
 * so a failed write loses a datapoint rather than costing availability. The error is
 * logged (Workers Logs) with counts only — never the payload.
 */
async function writeToD1(
  env: Env,
  machineId: string,
  common: JsonObject,
  batch: StoredEvent[],
): Promise<void> {
  try {
    const receivedAt = new Date().toISOString();
    const insertEvent = env.DB.prepare(INSERT_EVENT);
    const stmts: D1PreparedStatement[] = [];
    // Envelope columns are identical for every row in the batch.
    const envelopeCols = [
      asText(common.codegraph_version),
      asText(common.os),
      asText(common.arch),
      asInt(common.node_major),
      asFlag(common.ci),
      asInt(common.schema_version),
    ] as const;
    // A batch can span days (offline buffers hold completed-day rollups), so
    // machine_days gets one row per distinct day rather than one per batch.
    const days = new Set<string>();

    // The proof of install this batch carries, each kind by its earliest day.
    const proof: { fresh: string | null; agent: string | null; upgrade: string | null } = {
      fresh: null,
      agent: null,
      upgrade: null,
    };
    const shows = (kind: keyof typeof proof, day: string): void => {
      const known = proof[kind];
      if (known === null || day < known) proof[kind] = day;
    };

    const usage = batch.filter((e) => e.event === 'usage_rollup');
    if (usage.length > 0) {
      const upsertUsage = env.DB.prepare(UPSERT_USAGE);
      const [version, os, arch, nodeMajor] = envelopeCols;
      for (const u of foldUsage(usage, receivedAt)) {
        days.add(u.day);
        if (isAgentRun(u.kind, u.name)) shows('agent', u.day);
        if (isUpgradeRun(u.kind, u.name)) shows('upgrade', u.day);
        stmts.push(
          upsertUsage.bind(
            u.day,
            machineId,
            u.kind,
            u.name,
            u.clientName,
            u.clientVersion,
            version ?? '',
            os ?? '',
            arch ?? '',
            nodeMajor === null ? '' : String(nodeMajor),
            u.count,
            u.errors,
          ),
        );
      }
    }

    // The earliest day this batch indexed on, if it did — see UPSERT_FIRST_SEEN.
    let firstIndexDay: string | null = null;
    for (const e of batch) {
      if (e.event === 'usage_rollup') continue;
      const day = (e.ts ?? receivedAt).slice(0, 10);
      days.add(day);
      if (e.event === 'index' && (firstIndexDay === null || day < firstIndexDay)) firstIndexDay = day;
      if (e.event === 'install') {
        const found = typeof e.props.kind === 'string' && REINSTALL_KINDS.includes(e.props.kind);
        shows(found ? 'upgrade' : 'fresh', day);
      }
      stmts.push(
        insertEvent.bind(
          receivedAt,
          e.ts ?? null,
          day,
          e.event,
          machineId,
          ...envelopeCols,
          JSON.stringify(e.props),
        ),
      );
    }

    const prod = common.ci === true ? 0 : 1;
    const container = common.container === true ? 1 : 0;
    const upsertDay = env.DB.prepare(UPSERT_MACHINE_DAY);
    for (const day of days) stmts.push(upsertDay.bind(machineId, day, prod, container));

    const firstDay = [...days].sort()[0];
    if (firstDay !== undefined) {
      stmts.push(
        env.DB.prepare(UPSERT_FIRST_SEEN).bind(machineId, firstDay, firstIndexDay, proof.fresh, proof.agent, proof.upgrade),
        env.DB.prepare(SET_INSTALLED_DAY).bind(machineId, userRecordsFrom(env)),
      );
    }

    for (let attempt = 0; ; attempt++) {
      try {
        await env.DB.batch(stmts);
        break;
      } catch (err) {
        const wait = WRITE_RETRY_WAITS_MS[attempt];
        if (wait === undefined || !OVERLOADED.test(String(err))) throw err;
        await pacing.sleep(wait);
      }
    }
  } catch (err) {
    console.error(JSON.stringify({ msg: 'd1 write failed', err: String(err), events: batch.length }));
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    try {
      const url = new URL(request.url);

      if (request.method === 'GET' && url.pathname === '/') {
        return new Response(infoText(retentionDays(env)), {
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      }
      // Backfill/repair for the nightly rollup. 404s unless ADMIN_TOKEN is configured.
      if (url.pathname === '/admin/rollup') {
        return await handleAdminRollup(request, env, url);
      }
      if (url.pathname !== '/v1/events') {
        return new Response('not found\n', { status: 404 });
      }
      if (request.method !== 'POST') {
        return new Response('method not allowed\n', { status: 405, headers: { allow: 'POST' } });
      }

      const contentLength = Number(request.headers.get('content-length'));
      if (!Number.isFinite(contentLength) || contentLength <= 0) {
        return new Response('length required\n', { status: 411 });
      }
      if (contentLength > MAX_BODY_BYTES) {
        return new Response('payload too large\n', { status: 413 });
      }

      let body: JsonObject;
      try {
        const text = await request.text();
        if (text.length > MAX_BODY_BYTES) return new Response('payload too large\n', { status: 413 });
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          return new Response('bad request\n', { status: 400 });
        }
        body = parsed as JsonObject;
      } catch {
        return new Response('bad request\n', { status: 400 });
      }

      const machineId = body.machine_id;
      if (typeof machineId !== 'string' || !UUID_RE.test(machineId)) {
        return new Response('bad request\n', { status: 400 });
      }

      // Best-effort rate limit; fails open — losing a data point beats losing availability.
      try {
        const { success } = await env.MACHINE_RATE_LIMITER.limit({ key: machineId });
        if (!success) return new Response('rate limited\n', { status: 429 });
      } catch (err) {
        console.error(JSON.stringify({ msg: 'rate limiter unavailable', err: String(err) }));
      }

      const common: JsonObject = {};
      for (const [key, sanitize] of Object.entries(ENVELOPE_PROPS)) {
        const val = sanitize(body[key]);
        if (val !== undefined) common[key] = val;
      }

      const rawEvents = Array.isArray(body.events) ? body.events.slice(0, MAX_EVENTS_PER_BATCH) : [];
      const batch: StoredEvent[] = [];
      for (const raw of rawEvents) {
        const sanitized = sanitizeEvent(raw);
        if (sanitized) batch.push(sanitized);
      }

      // Nothing survived the allowlist ⇒ nothing is written at all, not even the
      // machine×day bookkeeping: those tables must only ever describe stored events.
      if (batch.length > 0) {
        ctx.waitUntil(writeToD1(env, machineId, common, batch));
      }
      // Accepted (including "everything was dropped by the allowlist") — the
      // client treats every response as final and never retries.
      return new Response(null, { status: 204 });
    } catch (err) {
      console.error(JSON.stringify({ msg: 'unhandled error', err: String(err) }));
      return new Response('internal error\n', { status: 500 });
    }
  },

  /**
   * Hourly (see wrangler.jsonc): purge raw events past the retention window, roll
   * the completed day up into the daily_* tables (the first run after midnight UTC),
   * and count the machines of each window and cohort. Awaited rather than
   * backgrounded so a failure marks the cron run failed — everything it does is an
   * idempotent upsert or a bounded delete, so the next hour repeating it is safe.
   */
  async scheduled(event, env): Promise<void> {
    await runScheduled(env, event.scheduledTime);
  },
} satisfies ExportedHandler<Env>;
