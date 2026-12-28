// Times the graph's edge reads, to compare two builds or index layouts.
// Arguments: pairs of BUILT_ENGINE DATABASE; the pairs take turns for 7 rounds.
// Each database gains a made-up declaration with 10,000 members, so pass copies
// (sqlite3 INDEX ".backup COPY"), never an index in use. Each database must be
// in the layout its engine reads.
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const args = process.argv.slice(2);
if (args.length === 0 || args.length % 2 !== 0) {
  throw new Error('Usage: node measure-reads.cjs BUILT_ENGINE DATABASE_COPY [BUILT_ENGINE DATABASE_COPY ...]');
}

const ROUNDS = 7;
const MEMBERS = 10_000;
const WIDE = `constant:${'0'.repeat(32)}`;
const KEPT = ['function', 'method', 'class', 'route', 'component'];

function addWideDeclaration(db) {
  if (db.prepare('SELECT 1 FROM nodes WHERE id = ?').get(WIDE)) return;
  const node = db.prepare(`INSERT INTO nodes (id, kind, name, qualified_name, file_path, language,
    start_line, end_line, start_column, end_column, updated_at) VALUES (?, ?, ?, ?, 'made-up.ts', 'typescript', 1, 1, 0, 0, 0)`);
  // By node number where the edges have their own table, else by text id.
  const numbered = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'edge_rows'").get();
  const edge = db.prepare(numbered
    ? `INSERT INTO edge_rows (source, target, kind, line, col)
       VALUES ((SELECT num FROM nodes WHERE id = ?), (SELECT num FROM nodes WHERE id = ?), ?, ?, 0)`
    : 'INSERT INTO edges (source, target, kind, line, col) VALUES (?, ?, ?, ?, 0)');
  db.transaction(() => {
    node.run(WIDE, 'constant', 'madeUpSettings', 'madeUpSettings');
    for (let i = 0; i < MEMBERS; i++) {
      const id = `field:${String(i).padStart(32, '0')}`;
      node.run(id, 'field', `member${i}`, `madeUpSettings.member${i}`);
      edge.run(WIDE, id, 'contains', null);
    }
    const called = db.prepare("SELECT id FROM nodes WHERE kind = 'function' ORDER BY id LIMIT 40").all();
    called.forEach((row, i) => edge.run(WIDE, row.id, 'calls', i + 1));
  })();
}

const sides = [];
for (let i = 0; i < args.length; i += 2) {
  const engine = path.resolve(args[i]);
  const { createDatabase } = require(path.join(engine, 'dist/db/sqlite-adapter'));
  const { QueryBuilder } = require(path.join(engine, 'dist/db/queries'));
  const { db } = createDatabase(path.resolve(args[i + 1]));
  addWideDeclaration(db);
  sides.push({ label: `${args[i]} ${args[i + 1]}`, db, queries: new QueryBuilder(db) });
}

// The same nodes on every side, chosen by text id.
const first = sides[0].db;
const ids = (sql) => first.prepare(sql).all().map((row) => row.id);
const wide = ids(`SELECT source AS id FROM edges WHERE source != '${WIDE}' GROUP BY source
  HAVING count(*) > 256 ORDER BY count(*) DESC, source LIMIT 40`);
const all = ids('SELECT id FROM nodes ORDER BY id');
const sample = all.filter((_, i) => i % Math.max(1, Math.floor(all.length / 2000)) === 0).slice(0, 2000);
const hub = ids("SELECT target AS id FROM edges WHERE kind != 'contains' GROUP BY target ORDER BY count(*) DESC, target LIMIT 1")[0];

const reads = {
  [`walks from ${wide.length} wide nodes`]: (q) => wide.flatMap((id) => q.getOutgoingEdgesToKinds(id, undefined, KEPT)),
  [`edges of ${sample.length} nodes`]: (q) => sample.flatMap((id) => q.getOutgoingEdges(id)),
  'callers of the most used node': (q) => q.getIncomingEdges(hub),
  [`walk past ${MEMBERS} unwanted members`]: (q) => q.getOutgoingEdgesToKinds(WIDE, undefined, KEPT),
  [`reading those ${MEMBERS} members instead`]: (q) => q.getOutgoingEdges(WIDE),
};

/** The plan of the walk past the members: the statements it prepares on a fresh query builder. */
function walkPlan({ db, queries }) {
  const statements = [];
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    statements.push(sql);
    return prepare(sql);
  };
  try {
    new queries.constructor(db).getOutgoingEdgesToKinds(WIDE, undefined, KEPT);
  } finally {
    db.prepare = prepare;
  }
  return statements.map((sql) => ({
    sql: sql.replace(/\s+/g, ' '),
    plan: prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.split('?').length - 1).fill('a')).map((row) => row.detail),
  }));
}

const times = sides.map(() => Object.fromEntries(Object.keys(reads).map((name) => [name, []])));
const rows = sides.map(() => ({}));
for (let round = -1; round < ROUNDS; round++) {
  for (const [side, { queries }] of sides.entries()) {
    for (const [name, read] of Object.entries(reads)) {
      const start = performance.now();
      const answer = read(queries);
      // The first round only warms the page cache.
      if (round >= 0) times[side][name].push(performance.now() - start);
      rows[side][name] = answer.length;
    }
  }
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
for (const [side, { label }] of sides.entries()) {
  console.log(label);
  for (const name of Object.keys(reads)) {
    console.log(`  ${name}: ${median(times[side][name]).toFixed(3)} ms (${rows[side][name]} edges)`);
  }
  console.log(`  plan of the walk: ${JSON.stringify(walkPlan(sides[side]), null, 2)}`);
  sides[side].db.close();
}
