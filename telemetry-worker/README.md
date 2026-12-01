# codegraph telemetry ingest worker

The first-party endpoint behind `telemetry.getcodegraph.com`. This directory is in the
public repo **on purpose**: it is the exact code that receives codegraph's anonymous usage
telemetry, so anyone can audit what is stored. The schema contract (every event, every
field, and everything that is never collected) is in
[`docs/design/telemetry.md`](../docs/design/telemetry.md).

What it does, in one breath: validates incoming batches against a strict allowlist (unknown
events dropped, unknown properties stripped), never reads or stores the client IP,
rate-limits per machine ID, and writes the survivors to our own D1 database off the response
path. An hourly cron rolls each finished day up into anonymous daily counts and deletes the
raw rows behind it. It makes no outbound requests — nothing is forwarded to a third-party
analytics vendor. It ships nowhere with the npm package — the engine's `files` allowlist
excludes it.

## Endpoint contract

- `POST /v1/events` — JSON body: envelope (`machine_id` UUID, `codegraph_version`, `os`,
  `arch`, `node_major`, `ci`, `schema_version`) + `events: [{event, ts?, props?}]`.
  Responds `204` when accepted (including events dropped by the allowlist), honest `4xx`
  for malformed/oversized/rate-limited requests. Clients treat every response as final —
  no retries.
- `GET /` — plain-text pointer to the docs and the off-switches.
- `POST /admin/rollup` — manual rollup trigger, see below. `404` unless `ADMIN_TOKEN` is set.

## Storage (Cloudflare D1)

Telemetry is stored in the `codegraph-telemetry` D1 database on the same account, bound as
`env.DB` — this database is the only place accepted events go. Each request's surviving
events are written in a single `batch()` (one implicit transaction) under `ctx.waitUntil`,
so the write is off the response path. It is deliberately **fail-silent**: a D1 error is
logged to Workers Logs (counts only, never the payload) and the client still gets its `204`,
because clients never retry — losing a datapoint beats losing availability. Lifecycle events
(`install`, `index`, `uninstall`) are one `events` row each. `usage_rollup` counters are
**added** into `usage_daily`, one row per machine × day × tool: clients upload a counter per
process rather than per day, and storing a row per upload is what filled the database in
August 2026. Alongside those, the worker upserts `machine_days` and `machine_first_seen`; when
a batch is emptied by the allowlist, nothing at all is written, so those tables only ever
describe stored events.

The complete schema is [`migrations/`](migrations/) (applied in order) —
checked in for the same reason this worker's source is public: it is the entire list of what
gets kept, with a comment on every column and on which dashboard chart each rollup table
serves. Shape: raw sanitized `events`, `usage_daily` counters, `daily_*` rollups recomputed
nightly, and `machine_days` / `machine_first_seen` for retention cohorts. The dashboard reads rollups; raw
events exist for drill-down and are purged past the retention window.

```bash
npm run db:migrate:local     # apply to the local .wrangler state (offline, no account needed)
npm run db:migrate           # apply to the remote codegraph-telemetry database
npm run db:migrations        # which migrations are applied remotely
npm run db:sql "select count(*) from events"
```

Both applies bootstrap from empty and are a no-op when already current. A schema change is a
new numbered file (`npx wrangler d1 migrations create codegraph-telemetry <name>`) — never an
edit to a migration that has been applied.

Volume, at ~97k accepted POSTs/day: ≈30M D1 row writes/month against the 50M included on
Workers Paid, plus roughly as much again once the purge reaches steady state — a delete bills
like an insert, and at steady state every row written is eventually deleted, so budget ≈48M.
D1 bills a row write per index touched on top of the table row, which is why `events` now
carries one index (`events_machine_day` is dropped by `0004`, once the legacy usage rows are
folded out — on the full table the drop runs past D1's per-query limit). Storage is the other
constraint, and it is what sets the window: the estimate here was ≈74 MB/day of raw events
(≈6.7 GB at 90 days against D1's 10 GB per-database cap), but it assumed one usage row per
machine × day × tool. Clients actually sent one per process — ≈3.8M rows a day by early
August — and the database hit the cap on 2026-08-11. `usage_daily` bounds that by
construction; re-measure with `npx wrangler d1 info codegraph-telemetry` before widening the
window. Full
arithmetic and the remaining levers are in the migration's footer comment.

**A full database fails quietly.** D1 caps a database at 10 GB on Workers Paid (500 MB on
Free), and upgrading cannot raise it. Once full, nearly every write fails with
`D1_ERROR: Exceeded maximum DB size`: ingest stops storing events (the client never retries,
so they are lost) and the nightly rollup stops too, while deletes and reads still work, so
nothing looks broken from the outside. That ran from 2026-08-11 to October 2026.
`npx wrangler d1 info codegraph-telemetry` shows the current size.

## Rollups & retention (hourly cron)

`src/rollup.ts` runs on a Cron Trigger **every hour at half past**. Most of its work is due
once a day, and the 00:30 UTC run does it; the other runs find nothing due and cost a few
small queries, carry on with what an earlier run could not finish, or (every six hours) roll
yesterday up again. In order: it purges, rolls up the last week, counts the windows and the
cohorts, and then looks for older days that are missing or short. The newest numbers go first,
so after an outage of weeks one run puts the last week, the headline and the cohorts back and
the following runs fill in the weeks behind them, while the dashboard says how many days are
still to come.

**Purges** raw `events` and `usage_daily` rows older than `RETENTION_DAYS` (90, a var in
`wrangler.jsonc`), about a thousand rows per `DELETE`, bounded by round trips and by two
minutes of each run. It goes first: a database that stops purging grows until D1's size cap
refuses every write. `machine_days` and `machine_first_seen` are never purged — retention
cohorts need the full history and they are two orders of magnitude smaller. Rollups are kept
forever, so shortening the window costs ad-hoc drill-back, never a chart. It takes one day
at a time, oldest first, and before a day's rows go it records what they say about each
machine for good: the day it first indexed and the day it became a user. Rows stored while
the cron was not running are therefore not deleted with what only they could tell.

**Rolls up** the day that just ended into `daily_machines`, `daily_event_counts`,
`daily_dim_counts` and `machine_first_seen.first_index_day`, and comes back to it: again
every six hours while it is yesterday, and nightly for a week.
A day is far from whole when it ends. The client uploads usage for completed days only
(`src/telemetry/index.ts`), so a machine's counters for a day arrive with the first process it
runs after that UTC day: the next morning for most, Monday for a Friday, later for a few, and
never past the 30 days ingest accepts. Re-running the last three days, as this did until
November 2026, left every day short of its machines and Fridays by about a quarter.

After that week a day is **rolled up again whenever it is short**: once per UTC day the run
compares, for each older day inside the retention window, the machines its rollup counted
(`daily_machines`) with the `machine_days` rows there now, one small count per day. A day with
no rollup at all (a run failed, or the database refused writes) and a day more than 1% short
of its machines are rolled up, newest first, up to 31 a run. That one rule catches up after an
outage, counts the machines that report weeks late, and put right the days the three-night
schedule had frozen early, without anyone starting it. Every write
overwrites the recomputed value rather than adding to it: **re-running a day is a no-op,
never a double count.** Two things the SQL is careful about — usage figures are sums of
`usage_daily.count` (calls), not row counts; and `index.languages` / `install.targets` are
unnested with `json_each`, one row per element. Before rolling up a day it folds any legacy
`usage_rollup` rows still in `events` (how usage was stored before `0003`) into `usage_daily`,
50k rows per transaction. Adding a breakdown is a line in `DIM_STATEMENTS`, never a migration
— that is what the generic `(dim, value)` shape buys.

**Knows who is a user** (migrations `0006` and `0007`). A machine id is new for every fresh
container, so most ids are seen on one day only. A machine is a user once the installer has
run on it or an agent has started the engine on it; one that only ever indexed is not.

What is stored is the proof, each kind by its earliest day: a first-time install
(`fresh_install_day`), an agent start (`agent_day`) and an upgrade (`upgrade_day`: the
`upgrade` command, or an installer run that found a setup to refresh). The day a machine
became a user, `installed_day`, is worked out from them by one rule (`installedDayOf` and
its SQL twin in `src/rollup.ts`), so the same events give the same day in whatever order
they arrive, from the ingest path and from the cron alike:

- A machine first seen before `USER_RECORDS_FROM` (the day the records now held begin, a var
  in `wrangler.jsonc`) has been a user since its first day: the rows that could say when it
  was installed are gone, and dating it to its first proof would make every long-standing
  user a new one on the day the records start.
- An upgrade is proof of an install older than itself. With no first-time install on or
  before it and no agent start before it, the machine is dated to its first day on record:
  counted, and not as a new user on the day it upgraded.
- Otherwise it is the earlier of the first-time install and the first agent start.

The ingest path stores the proof as each batch arrives. For the rows stored before it did,
the cron reads the days that still have raw rows once, oldest first, then works every
machine's day out, and counts nothing until it has: every count below is a count of users.
Its place is saved after each day, so a failure or the end of a run costs the day in hand.

When that pass ends, and again whenever `USER_RECORDS_FROM` is moved, every count of users
is due: the days and the cohorts are counted again, and so are the windows of the last week.
A window that ended longer ago is dropped, because it is not counted twice and is better
missing than dated by another rule. On a first deploy there is nothing to drop.

One rule says who is counted (`COUNTS_AS_USER_SQL`), and the windows, the days and the
cohorts all apply it: a machine with an installed day, unless it was only ever seen in CI, or
is a container seen on a single day (`machine_days.container` holds the engine's own word
that it ran in one, schema 3 on), whatever was installed in its image.

**Counts** what the dashboard would otherwise scan `machine_days` for on every page load
(migrations `0005` and `0006`): the users and the machines of each trailing window
(`window_machines`: 7, 14, 30 and 90 days, with how many came back on a second day), the
users of each day (`daily_machines.user_machines`), and the retention curve and activation
funnel of the machines that became users on each day (`cohort_retention`,
`cohort_activation`). The windows
are counted a 256th of the machine ids at a time, nightly, for the days four to seven back.
The newest window ends four days back on purpose: a window is only as whole as its last days,
and counted two days after it ends, the machines seen on five days of a week read a quarter
low every Sunday and Monday, when Friday has not arrived. The cohorts are recounted nightly
for two months (ingest takes events up to 30 days old, and one of those can still move a
machine between cohorts or give it its first index run), again after a catch-up that gave
machines their first index day, and filled in once when found missing.

### Why it asks for so little at a time

D1 runs one query at a time per database, and rate-limits a database that has "consumed
excessive CPU and memory resources over a ten-second period": every query then fails with
`D1 DB is overloaded` until it has rested. A day's rollup used to be one `batch()` of two
dozen aggregations — seconds of scans back to back once the tables had grown, with the
ingest path writing beside it — and a refusal was taken as final. **From 2026-11-03 to the
end of that month no run rolled up a day or reached its purge**, and the dashboard's own
90-day view, which counted 10 million rows of `machine_days` per load, failed on every panel.
A run watched on 2026-11-30 ended in seven seconds with every one of its 27 days and the
purge refused as overloaded.

The refusals reached the ingest path as well. An upload that arrived while the database was
turning work away was dropped, and a client never sends twice: 57 of them in the half minute
after that one run. The ingest path now sends a refused write again after 2 and after 9
seconds. Only that refusal, which D1 makes before it runs anything; any other failure may
have happened after the commit, and sending it again would add its usage counters twice.

So every step is one statement or a batch of at most a handful, the run rests after each for
twice the time the database spent on it, and a refusal D1 documents as retryable is waited
out (3 s, 12 s, 25 s) and tried again; every write is an idempotent upsert or a bounded
delete, so that is always safe. A day's markers — its `daily_event_counts` rows, which the
dashboard reads as "counted through this day", and its `daily_machines` row, which the
catch-up reads as "rolled up" — are written last and together, so a day that stops partway
is still a missed day and is never shown as counted. Cloudflare ends a Cron Trigger after 15
minutes and D1 allows 1,000 queries per invocation (a batch counts as one), so a run starts
nothing new once 10 minutes or 900 queries have passed (`RUN_BUDGET_MS`, `MAX_RUN_QUERIES`);
what did not fit is left exactly as it was for the next hour.

The run ends with one line of counts (`"msg":"rollup run"`), and stores that line and any
error in `rollup_state`, beside what it has to remember between runs. A run that cannot read
that table does not start: on a blank state it would read the stored rows for proof of
install all over again, and save the blank over the real one. The dashboard's banner shows the stored error, and how many days the
last run left for the next, so the reason is on the page and not only in the worker's logs.

Backfill or repair without a redeploy, guarded by the `ADMIN_TOKEN` secret:

```bash
curl -X POST -H "x-admin-token: $ADMIN_TOKEN" \
  'https://telemetry.getcodegraph.com/admin/rollup?day=2026-07-27'          # one day
curl -X POST -H "x-admin-token: $ADMIN_TOKEN" \
  'https://telemetry.getcodegraph.com/admin/rollup?day=2026-07-27&days=14'  # the 14 days ending there
```

`&reset=1` drops the day's rollup rows before recomputing, for when the dimension list itself
changed and a value that no longer exists would otherwise linger. It is ignored past the
retention window and for the two days before it, where it would delete rows and then find no
events to rebuild them from — the response says which days it refused. A day the request's
time ran out on comes back `deferred` and untouched; ask again. Keep manual ranges to a few
days at production volume; each day is a full scan of that day's events.

A day the purge has started on is never recomputed from its raw rows. The purge takes a backlog
a thousand rows at a time, so such a day can hold some of its events and not others, and an
upsert would write the smaller counts of what is left over the whole ones the day earned. The
cron stores the cut-off it last purged with (`rollup_state.purged_before`); a rollup of a day
before it rebuilds only what comes from `machine_days` (its machine count and its cohort).

### Backfilling first_index_day

`first_index_day` (migration `0002`) is what the dashboard's activation funnel reads. The
ingest worker lowers it as each index event is stored, so an index run that uploads days late
still counts, and the rollup re-derives it from the raw events of every day it rolls up. Days
rolled up before the migration left it NULL, an index event stored before the ingest worker
began setting it (#2333) counts only once its day is rolled up again, and days stored before
`0003` still hold their usage as one `events` row per upload. Re-running the rollup over every
day that still has raw events fixes all three — it folds that day's legacy usage rows into
`usage_daily`, sets `first_index_day`, and recomputes the day's rollups. It is idempotent, so
overlapping or repeating a range is harmless. A day with millions of legacy rows takes several
minutes, so go a day at a time:

```bash
# One day per call, from the earliest raw event (2026-07-04) through yesterday.
for day in $(node -e 'for (let t = Date.parse("2026-07-04"); t < Date.now() - 864e5; t += 864e5)
                        console.log(new Date(t).toISOString().slice(0, 10))'); do
  curl -sS -X POST -H "x-admin-token: $ADMIN_TOKEN" \
    "https://telemetry.getcodegraph.com/admin/rollup?day=$day"; echo
done
```

Move the start to the first day inside the retention window: a day before it is being purged,
and is not recomputed from what is left of it. A machine whose index events were purged before
the backfill stays NULL and counts as not activated. (The cron now does this by itself for any
day it finds missing or short; the loop is for a repair it cannot see, such as a changed
breakdown.)

### When the dashboard says ingest stalled or the rollup is behind

Both banners mean a writer stopped. The rollup banner quotes what the cron's last run
failed with (`rollup_state.last_error`); when it has no error to quote, the runs are not
starting at all, which is the cron trigger or a deployment. Then, in order:
`npx wrangler deployments list --name codegraph-telemetry` (is the code that is running the
code in this repo? from October to November 2026 it was not: a fix sat merged and
undeployed for eight weeks), `npx wrangler tail codegraph-telemetry` (look for `d1 write
failed` / `rollup day failed` and the error text), and `npx wrangler d1 info
codegraph-telemetry` against the plan's database cap (see Storage above). Once the runs
succeed again the next hours catch the rollup up on their own; events that arrived while
ingest writes were failing are gone.

A read that takes seconds against the production database (a `GROUP BY` over weeks of
`machine_days`, say) can itself trip the rate limit and cost ingest its writes for a
moment. Ask it a day, or a slice of the machine ids, at a time.

## Deploy

Prereqs: the `getcodegraph.com` zone on the deploying Cloudflare account (the custom
domain route auto-provisions DNS + cert), wrangler ≥ 4.36 (the `ratelimits` binding).

```bash
cd telemetry-worker
npm install
npx wrangler login     # once
npm run db:migrate     # bring the D1 schema up to date FIRST — the worker writes on deploy
npm run deploy
npx wrangler secret put ADMIN_TOKEN   # optional, see below
```

The worker holds no API keys — it talks to nothing but its own bound D1 database. The one
secret is `ADMIN_TOKEN`, which enables `POST /admin/rollup`; leave it unset and that route
does not exist. Generate one with `openssl rand -hex 32`, and note that rotating it takes
effect on the next request.

## Cutover from PostHog (one-time)

The replacement of PostHog by this worker's own D1 storage. It is a **hard cutover with no
backfill** — PostHog history is disposable, and the new charts start from an empty database.
**Clients are unaffected at every step:** they keep POSTing to `telemetry.getcodegraph.com`
and every response shape is unchanged, so no client can tell which storage backend is live.

The one-way door is step 6. Everything before it is reversible with `npx wrangler rollback`,
which is why the PostHog key stays put until the new path has proven itself for a day.

**Before you start:** `npm run smoke:cutover`. It runs the whole chain locally — a client
batch through the ingest worker into D1, the nightly rollup over it, then the dashboard
reading the numbers back — and is the only check that covers the seam between the two
workers. They are separate deployments that agree on a list of dimension names by
convention alone, and a mismatch there is silent: no error, no failed request, just a panel
that reads zero forever.

1. **Put the account on Workers Paid (~$5/mo).** Ingest already runs ~97k requests/day
   against the free plan's 100k/day cap, so this is overdue independently of D1 — and the
   included D1 quota (5 GB storage, 50M row writes/mo) comes with it. The volume arithmetic
   is under [Storage](#storage-cloudflare-d1); at ~97k POSTs/day it fits, with the retention
   window sized to the 10 GB per-database cap.

2. **Bring the production database up to schema.** `codegraph-telemetry`
   (`5ed36dfb-d2d7-4e35-9e63-a1b99d0b1ed3`) already exists on the account and is bound in
   `wrangler.jsonc`; this only applies migrations, and is a no-op if it is already current.

   ```bash
   cd telemetry-worker
   npm run db:migrate          # remote; bootstraps from empty
   npm run db:migrations       # confirm 0001_init is listed as applied
   ```

3. **Deploy, and note the version you are leaving.** Print the deployment list first — the
   id at the top is your rollback target for the next 24 hours.

   ```bash
   npx wrangler deployments list      # record the current version id
   npm run deploy
   npx wrangler secret put ADMIN_TOKEN   # if not already set; enables manual rollups
   ```

4. **Watch for 24 hours before trusting it.** The number that matters is the daily ingest
   rate: it should track the ~95–97k/day PostHog was seeing. A materially lower number means
   events are being dropped somewhere between the client and the table — a schema or binding
   mistake, not a real change in usage.

   ```bash
   npm run db:sql "select count(*) as rows, max(received_at) as newest from events"
   npm run db:sql "select day, count(*) from events group by day order by day desc limit 3"
   ```

   `max(received_at)` should be seconds old at any time of day. Watch Workers Logs
   (`npx wrangler tail`) alongside it for a non-zero error rate — the D1 write is deliberately
   fail-silent, so a broken write shows up as a log line and a flat row count, never as a
   failing request.

   **If anything looks wrong, stop here and `npx wrangler rollback [version-id]`.** PostHog is
   still live and still holds the key, so rolling back restores the old behaviour completely.

5. **Verify the nightly rollup and the dashboard.** After the first 00:30 UTC cron has run,
   the completed day must be present in the rollup tables — the dashboard reads those, not raw
   events, so an empty rollup is an empty dashboard even with ingest working perfectly.

   ```bash
   npm run db:sql "select day, machines, prod_machines from daily_machines order by day desc limit 3"
   npm run db:sql "select day, event, count from daily_event_counts order by day desc limit 10"
   ```

   Then open the dashboard (`stats.getcodegraph.com`, see
   [`../telemetry-dashboard/README.md`](../telemetry-dashboard/README.md)) and confirm the
   panels render live numbers rather than empty states. If the cron did not fire, roll the day
   up by hand with `POST /admin/rollup?day=…` above rather than waiting another 24 hours.

6. **Only now, retire PostHog.** Past this point the previous worker version can still be
   rolled back, but it will have no key to forward with — this is the step that makes the
   cutover final.

   ```bash
   npx wrangler secret delete POSTHOG_KEY   # the last vendor credential on the account
   npx wrangler secret list                 # confirm ADMIN_TOKEN is the only secret left
   ```

   Then cancel the subscription and delete the project.

7. **Delete this section.** The forwarding code and the `POSTHOG_HOST` var left the repo with
   the D1 rewrite, and `npm run smoke:cutover` asserts on every run that the worker's source
   and config reference no analytics vendor and make no outbound request at all. This runbook
   is the last place the old vendor is named anywhere in the repository, so once step 6 is
   done:

   ```bash
   grep -ri posthog . --exclude-dir=node_modules --exclude-dir=.git
   ```

   returning nothing is the check that the cutover is complete — and deleting these steps is
   what makes it pass. Keep them until then: every step above is reversible, and a rollback
   is useless if its instructions have already been deleted.

## Local dev & checks

```bash
npm run check                # wrangler types + tsc --noEmit + deploy --dry-run
npm run db:migrate:local     # once, so `wrangler dev` has tables to write to
npm run dev                  # http://localhost:8787 (local D1 in .wrangler/)
npm run smoke                # end-to-end: boots `wrangler dev`, POSTs, asserts stored rows
npm run smoke:rollup         # end-to-end: seeds synthetic days, rolls them up, purges,
                             # asserts every number against hand-computed values
npm run smoke:cutover        # the whole chain: a client batch → D1 → rollup → the dashboard
                             # API reads it back. Boots BOTH workers against one shared local
                             # D1, so it is the only check that covers the seam between them.

curl -i localhost:8787/v1/events -H 'content-type: application/json' -d '{
  "machine_id": "00000000-0000-4000-8000-000000000000",
  "codegraph_version": "0.9.9", "os": "darwin", "arch": "arm64",
  "node_major": 22, "ci": false, "schema_version": 1,
  "events": [{ "event": "usage_rollup",
               "props": { "kind": "mcp_tool", "name": "codegraph_explore",
                          "count": 12, "error_count": 0, "client_name": "Claude Code" } }]
}'

npx wrangler d1 execute codegraph-telemetry --local \
  --command "select day, event, machine_id, props from events order by id desc limit 5"
```

To drive the cron body by hand, run `wrangler dev --test-scheduled` and hit
`localhost:8787/__scheduled?cron=30+0+*+*+*`. For `POST /admin/rollup` locally, copy
`.dev.vars.example` to `.dev.vars` — without an `ADMIN_TOKEN` the route 404s, exactly as a
deploy that never set the secret does.

The repo's own test suite also covers this worker and the dashboard API without wrangler:
it runs their source against these migrations in an in-memory SQLite database, including
late uploads and a nightly run whose catch-up outlasts the cron's time limit. From the repo
root (it is part of `npm test` there):

```bash
npx vitest run __tests__/telemetry-services.test.ts
```

## Changing the schema

The allowlist in `src/index.ts` mirrors `docs/design/telemetry.md` (and the user-facing
`TELEMETRY.md`). A field is added by one PR touching all of them together — that is the
whole point of the design.
