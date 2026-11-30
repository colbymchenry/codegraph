-- codegraph telemetry — what the dashboard used to count on every page load.
--
-- Three of its numbers were worked out from `machine_days` each time the page was
-- opened: the distinct machines of the range (twice, with and without CI), the
-- retention curve (a join of every machine first seen in the range with every day
-- it was active), and the activation funnel (a scan of every such machine). At the
-- size this was written for, each took a moment. Four times that size later the
-- 30-day view read millions of rows per count and the 90-day view three times as
-- many, and D1 answers a database that scans that much in ten seconds by refusing
-- every query for a while ("D1 DB is overloaded"): each panel of the 90-day view
-- failed, including the ones that had asked for a dozen rows.
--
-- So they are counted by the cron (src/rollup.ts), a slice at a time, and the
-- dashboard reads the counts. Nothing here holds a machine id.

-- Machines active in a trailing window: the `window_days` days ending on `day`.
-- Counted nightly for the days four to seven back, for the windows the dashboard's
-- presets ask for (7, 14, 30, 90). The newest window ends four days back because a
-- day's usage is uploaded the next time the tool runs, a Friday's on Monday, and a
-- window counted sooner reads low.
--
-- `returning_machines` is the number to read as people. A machine id is a random
-- UUID kept in the home directory, so every fresh container, cloud sandbox and
-- wiped CI runner is a new one, seen on exactly one day. A machine seen on two
-- days is at least the same home directory twice. "Outside CI" means the machine reported on at least
-- one day of the window without `CI` set.
CREATE TABLE window_machines (
  day                TEXT    NOT NULL,              -- UTC YYYY-MM-DD, the window's last day
  window_days        INTEGER NOT NULL,              -- 7 | 14 | 30 | 90
  machines           INTEGER NOT NULL DEFAULT 0,    -- distinct machines active on any day of the window
  prod_machines      INTEGER NOT NULL DEFAULT 0,    -- …of them, outside CI
  returning_machines INTEGER NOT NULL DEFAULT 0,    -- …of those, active on two or more days of the window
  regular_machines   INTEGER NOT NULL DEFAULT 0,    -- …and on five or more
  PRIMARY KEY (day, window_days)
) WITHOUT ROWID;

-- The retention curve, per cohort: of the machines first seen on `first_day`, how
-- many were active `k` days later (k = 0 is the cohort itself). Recounted nightly
-- for two months, while a late upload can still change it, then left alone.
CREATE TABLE cohort_retention (
  first_day TEXT    NOT NULL,              -- UTC YYYY-MM-DD the machines were first seen
  k         INTEGER NOT NULL,              -- days after first_day, 0 … 14
  machines  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (first_day, k)
) WITHOUT ROWID;

-- The activation funnel, per cohort: the machines first seen on `first_day` by how
-- many days later they first ran an index. The dashboard sums the rows up to the
-- window it is asked for. A cohort with no machines keeps one row of zero, so that
-- a counted day can be told from one not counted yet.
CREATE TABLE cohort_activation (
  first_day TEXT    NOT NULL,              -- UTC YYYY-MM-DD the machines were first seen
  delay     INTEGER NOT NULL,              -- days from first_day to the first index run; -1 = none yet
  machines  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (first_day, delay)
) WITHOUT ROWID;

-- What the cron remembers between runs, and how its last run ended. A handful of
-- rows: `regular`, `windows`, `cohorts` and `checked` (what today's runs have
-- already done), `purged_before` (the cut-off the purge last ran with), `last_run`
-- (the counts line it also logs, with what it left for the next run),
-- `last_error` (empty after a clean run) and `last_ok`. The dashboard shows
-- `last_error` and what is left: from 2026-11-03 the runs counted nothing for
-- four weeks, and nothing on the page said why.
CREATE TABLE rollup_state (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL                 -- ISO 8601 UTC
) WITHOUT ROWID;
