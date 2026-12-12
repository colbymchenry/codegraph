// Step 1 of the explore-answer sweep (see README.md here): index every project with the
// RELEASED engine, as a user who upgrades would have it, and choose what to ask of each:
// symbol names taken from its own graph.
//   node scripts/benchmarks/explore-answers/prepare.mjs <baseline dist> <projects folder> <work folder>
// <projects>/kernel/<language>/<shape> and <projects>/other/<case> are what
// large-files/kernel-languages.mjs and other-languages.mjs write with BENCH_WRITE: a project
// for every row of the README. Each is copied into <work> and indexed there. A real
// repository in <projects>/real/<name> is indexed where it is and asked 24 sets of questions.
// Writes <work>/cases.json.
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [distArg, projectsArg, workArg] = process.argv.slice(2);
const require = createRequire(import.meta.url);
Object.assign(process.env, { CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', CODEGRAPH_NO_DAEMON: '1' });
const { CodeGraph } = require(join(resolve(distArg), 'index.js'));
const projects = resolve(projectsArg);
const work = resolve(workArg);
mkdirSync(work, { recursive: true });

// The engine's own test of a word written like code (src/mcp/explore-one-symbol.ts).
const WRITTEN_AS_CODE = /[\p{Lu}\p{N}_$]|\.|::/u;
const folders = (dir) => readdirSync(dir).filter((name) => statSync(join(dir, name)).isDirectory());
// The words the engine reads as a question's own, never as a name (its released one-symbol
// rule), taken from its source so the two cannot drift.
const QUESTION_WORDS = new Set(
  [...(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../src/mcp/explore-one-symbol.ts'), 'utf8').match(/const QUESTION_WORDS[^\[]*\[([\s\S]*?)\]\);/)?.[1] ?? '').matchAll(/'([a-z]+)'/g)].map((m) => m[1]),
);
if (QUESTION_WORDS.size < 50) throw new Error('could not read the question words from the engine source');
// Questions asked of a real repository: this many different sets of names.
const REAL_SETS = 24;

const sources = [];
for (const language of folders(join(projects, 'kernel')))
  for (const shape of folders(join(projects, 'kernel', language)))
    sources.push({ id: `${language}/${shape}`, group: 'kernel language', row: language, from: join(projects, 'kernel', language, shape) });
for (const name of folders(join(projects, 'other')))
  sources.push({ id: name, group: 'other language, framework, router or bridge', row: name.split('-')[0], from: join(projects, 'other', name) });
// Real repositories, when a folder of them was given: <projects>/real/<name>.
if (existsSync(join(projects, 'real')))
  for (const name of folders(join(projects, 'real')))
    sources.push({ id: `real/${name}`, group: 'real repository', row: name, from: join(projects, 'real', name), real: true });

const cases = [];
for (const source of sources) {
  const dir = source.real ? source.from : join(work, source.id.replace('/', '__'));
  if (!source.real) {
    rmSync(dir, { recursive: true, force: true });
    cpSync(source.from, dir, { recursive: true });
  }
  let failed = '';
  try {
    if (!existsSync(join(dir, '.codegraph', 'codegraph.db'))) (await CodeGraph.init(dir, { index: true })).close();
  } catch (error) {
    failed = String(error?.message ?? error).slice(0, 160);
  }
  let symbols = 0;
  const sets = [];
  if (!failed) {
    const db = new DatabaseSync(join(dir, '.codegraph', 'codegraph.db'));
    const rows = db
      .prepare("SELECT name, kind, file_path AS file, start_line AS line, end_line AS last FROM nodes WHERE kind NOT IN ('file','import','export','parameter') ORDER BY file_path, start_line")
      .all();
    db.close();
    symbols = rows.length;
    const defined = new Map();
    for (const row of rows) defined.set(row.name, (defined.get(row.name) ?? 0) + 1);
    const text = (row) => {
      try {
        return (readFileSync(join(dir, row.file), 'utf8').split('\n')[row.line - 1] ?? '').trim();
      } catch {
        return '';
      }
    };
    const shape = (row) => ({ name: row.name, kind: row.kind, file: row.file, line: row.line, text: text(row) });
    const once = (list) => {
      const seen = new Set();
      return list.filter((row) => !seen.has(row.name) && seen.add(row.name));
    };
    // A real repository's tests, fixtures and generated files are not what is asked about.
    const asked = source.real ? rows.filter((row) => !/(^|\/)(__tests__|tests?|fixtures?|node_modules|dist|target|vendor|docs?)\//.test(row.file) && !/\.(test|spec)\./.test(row.file)) : rows;
    // A name the new path takes: written like code, one word, defined one to three times.
    const eligible = asked.filter(
      (row) => WRITTEN_AS_CODE.test(row.name) && /^[\p{L}\p{N}_$]+$/u.test(row.name) && row.name.length >= 3 && defined.get(row.name) <= 3,
    );
    // Prefer what has a body (a function, a class); spread the picks over the project.
    const bodied = eligible.filter((row) => row.last > row.line);
    const unique = once(bodied.length >= 9 ? bodied : eligible);
    // Names the new path must leave alone: plain lowercase words that are symbols here.
    const lower = once(asked.filter((row) => /^[a-z]{3,}$/.test(row.name)));
    // A lowercase name that is one function, and no word a question is asked with.
    const lowerCallable = lower.filter((row) => ['function', 'method'].includes(row.kind) && defined.get(row.name) <= 3 && !QUESTION_WORDS.has(row.name));
    const count = source.real ? REAL_SETS : 1;
    for (let set = 0; set < count; set++) {
      const chosen = [];
      const take = Math.min(9, unique.length);
      for (let at = 0; at < take; at++) {
        const spread = Math.floor((at * (unique.length - 1)) / Math.max(1, take - 1));
        const row = unique[(spread + set * 37) % unique.length];
        if (!chosen.some((each) => each.name === row.name)) chosen.push(shape(row));
      }
      const plain = lower.slice(set * 2, set * 2 + 2).map(shape);
      const extra = lowerCallable.length ? [shape(lowerCallable[(set * 5) % lowerCallable.length])] : [];
      const names = chosen.map((each) => each.name);
      const queries = {};
      if (names.length >= 2) queries.two = `${names[0]} ${names[1]}`;
      if (names.length >= 3) queries.three_with_words = `how does ${names[0]} use ${names[1]} and ${names[2]}`;
      if (names.length >= 2 && extra.length) queries.two_and_plain = `${names[0]} ${names[1]} ${extra[0].name}`;
      if (names.length >= 8) queries.eight = names.slice(0, 8).join(' ');
      if (names.length >= 9) queries.nine = names.slice(0, 9).join(' ');
      if (names.length >= 1) queries.one = names[0];
      if (names.length >= 1) queries.one_and_unknown = `${names[0]} NoSuchSymbolQzx9`;
      if (plain.length >= 2) queries.plain_words = `${plain[0].name} ${plain[1].name}`;
      if (set === 0) queries.question = 'how does this project handle a request from start to finish';
      sets.push({ chosen, plain, extra, queries });
    }
  }
  if (failed || sets.length === 0) cases.push({ ...source, dir, failed: failed || 'nothing to ask', symbols, chosen: [], plain: [], extra: [], queries: {} });
  sets.forEach((set, at) => cases.push({ ...source, id: sets.length > 1 ? `${source.id}#${at}` : source.id, dir, failed, symbols, ...set }));
  const chosen = sets[0]?.chosen ?? [];
  console.log(`${source.id.padEnd(30)} ${failed ? `FAILED ${failed}` : `${String(symbols).padStart(6)} symbols, ${sets.length} set${sets.length === 1 ? '' : 's'} of ${chosen.length} names${chosen.length ? ` (${chosen[0].kind} ${chosen[0].name}…)` : ''}`}`);
}
writeFileSync(join(work, 'cases.json'), JSON.stringify(cases, null, 1));
console.log(`\n${cases.length} sets of questions, ${cases.filter((each) => each.chosen.length >= 2).length} with at least two names the new path takes, ${cases.filter((each) => each.failed).length} failed to index`);
