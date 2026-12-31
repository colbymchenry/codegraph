// Step 3 of the explore-answer sweep (see README.md here): compare a build's answers with
// the release's.
//   ARM=<arm name> node scripts/benchmarks/explore-answers/compare.mjs <work folder> [--rows] [--lost]
// Reads the arms `old` (the release), <arm>, <arm>-off (the change switched off) and
// <arm>-cap (CODEGRAPH_EXPLORE_MAX_CHARS=8000). What must hold for a change to be safe:
//   A. With the change switched off, the build answers exactly as the release did.
//   B. A question the change does not claim (plain words, a question in prose, one name, nine
//      names) is answered exactly as before.
//   C. A question that names symbols still shows every definition the release showed, none
//      comes back as "No relevant code found", and the answers are smaller on average.
//   D. A capped answer still shows the first symbol it was asked for. (The cap is the budget
//      an answer is built to; its text may run to one and a half times that.)
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const work = resolve(process.argv[2]);
const flags = process.argv.slice(3);
const cases = JSON.parse(readFileSync(join(work, 'cases.json'), 'utf8'));
const load = (arm) => JSON.parse(readFileSync(join(work, `answers-${arm}.json`), 'utf8'));
const old = load('old');
const arm = process.env.ARM ?? 'new';
const now = load(arm);
const off = load(`${arm}-off`);
const cap = load(`${arm}-cap`);
const NAMED = ['two', 'three_with_words', 'two_and_plain', 'eight'];
// Lowercase words the engine reads as a question's own (its released one-symbol rule).
const QUESTION_WORDS = new Set(
  [...(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../src/mcp/explore-one-symbol.ts'), 'utf8').match(/const QUESTION_WORDS[^\[]*\[([\s\S]*?)\]\);/)?.[1] ?? '').matchAll(/'([a-z]+)'/g)].map((m) => m[1]),
);
const UNCLAIMED = ['plain_words', 'question', 'nine', 'one', 'one_and_unknown'];
const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0);

const tally = { projects: 0, questions: 0 };
const A = { same: 0, differ: [] };
const B = { same: 0, differ: [] };
const C = { questions: 0, lost: [], lostQuestionWord: [], nothing: 0, nothingOld: 0, larger: [], oldShown: 0, newShown: 0, named: 0, oldChars: [], newChars: [], smaller: 0, same: 0 };
const D = { questions: 0, over: [], lostFirst: [], chars: [] };
const byRow = new Map();
for (const each of cases) {
  if (each.failed || !old[each.id] || !now[each.id]) continue;
  tally.projects += 1;
  const row = (byRow.get(`${each.group}|${each.row}`) ?? byRow.set(`${each.group}|${each.row}`, { group: each.group, row: each.row, projects: 0, named: 0, lost: 0, larger: 0, changedUnclaimed: 0, offDiffers: 0, oldChars: [], newChars: [], shownOld: 0, shownNew: 0, asked: 0 }).get(`${each.group}|${each.row}`));
  row.projects += 1;
  for (const kind of Object.keys(each.queries)) {
    const o = old[each.id][kind];
    const n = now[each.id][kind];
    const f = off[each.id][kind];
    const c = cap[each.id][kind];
    tally.questions += 1;
    if (f.hash === o.hash) A.same += 1;
    else {
      A.differ.push(`${each.id} ${kind}`);
      row.offDiffers += 1;
    }
    if (UNCLAIMED.includes(kind)) {
      if (n.hash === o.hash) B.same += 1;
      else {
        B.differ.push({ id: each.id, kind, query: each.queries[kind], old: o.length, now: n.length, shownOld: o.shown, shownNew: n.shown });
        row.changedUnclaimed += 1;
      }
    }
    if (NAMED.includes(kind)) {
      C.questions += 1;
      row.named += 1;
      const names = Object.keys(o.shown);
      C.named += names.length;
      row.asked += names.length;
      const gone = names.filter((name) => o.shown[name] && !n.shown[name]);
      const lost = gone.filter((name) => !QUESTION_WORDS.has(name));
      if (gone.length > lost.length) C.lostQuestionWord.push({ id: each.id, kind, query: each.queries[kind], lost: gone.filter((name) => QUESTION_WORDS.has(name)) });
      if (n.nothing) C.nothing += 1;
      if (o.nothing) C.nothingOld += 1;
      C.oldShown += names.filter((name) => o.shown[name]).length;
      C.newShown += names.filter((name) => n.shown[name]).length;
      row.shownOld += names.filter((name) => o.shown[name]).length;
      row.shownNew += names.filter((name) => n.shown[name]).length;
      if (lost.length) {
        C.lost.push({ id: each.id, kind, query: each.queries[kind], lost, old: o.length, now: n.length });
        row.lost += 1;
      }
      if (n.length > o.length) {
        C.larger.push({ id: each.id, kind, old: o.length, now: n.length });
        row.larger += 1;
      }
      if (n.length < o.length) C.smaller += 1;
      if (n.hash === o.hash) C.same += 1;
      C.oldChars.push(o.length);
      C.newChars.push(n.length);
      row.oldChars.push(o.length);
      row.newChars.push(n.length);
      // The cap: 8,000 characters asked for.
      D.questions += 1;
      D.chars.push(c.length);
      if (c.length > 8000) D.over.push({ id: each.id, kind, length: c.length });
      const first = names[0];
      if (first && o.shown[first] && !c.shown[first]) D.lostFirst.push({ id: each.id, kind, first, length: c.length });
    }
  }
}
console.log(`${tally.projects} projects, ${tally.questions} questions a build\n`);
console.log(`A. Change switched off, against the release: ${A.same} identical, ${A.differ.length} differ${A.differ.length ? `  e.g. ${A.differ.slice(0, 5).join('; ')}` : ''}`);
console.log(`B. Questions the change does not claim: ${B.same} identical, ${B.differ.length} differ`);
const kinds = {};
for (const d of B.differ) kinds[d.kind] = (kinds[d.kind] ?? 0) + 1;
if (B.differ.length) console.log(`   by kind of question: ${JSON.stringify(kinds)}`);
console.log(`C. Questions that name symbols: ${C.questions} (${C.named} names asked for)`);
console.log(`   definitions shown: release ${C.oldShown}, this build ${C.newShown}`);
console.log(`   questions where a definition the release showed is gone: ${C.lost.length}`);
console.log(`   answered "No relevant code found": release ${C.nothingOld}, this build ${C.nothing}`);
console.log(`   questions where only a question word that is also a symbol ("use") is gone: ${C.lostQuestionWord.length}`);
console.log(`   answers larger than the release's: ${C.larger.length}; smaller: ${C.smaller}; identical: ${C.same}`);
console.log(`   mean answer: release ${Math.round(mean(C.oldChars)).toLocaleString()} characters, this build ${Math.round(mean(C.newChars)).toLocaleString()}`);
console.log(`D. With the cap at 8,000: ${D.questions} answers, mean ${Math.round(mean(D.chars)).toLocaleString()}, longest ${Math.max(0, ...D.chars).toLocaleString()}; over the cap ${D.over.length}; first named definition lost ${D.lostFirst.length}`);
if (flags.includes('--lost')) {
  for (const d of C.lost.slice(0, 40)) console.log(`   LOST ${d.id} [${d.kind}] ${d.lost.join(', ')}  (${d.old} -> ${d.now})  q: ${d.query.slice(0, 90)}`);
  for (const d of C.larger.slice(0, 20)) console.log(`   LARGER ${d.id} [${d.kind}] ${d.old} -> ${d.now}`);
  for (const d of B.differ.slice(0, 30)) console.log(`   UNCLAIMED CHANGED ${d.id} [${d.kind}] ${d.old} -> ${d.now}  q: ${d.query.slice(0, 80)}`);
  for (const d of D.over.slice(0, 10)) console.log(`   OVER CAP ${d.id} [${d.kind}] ${d.length}`);
  for (const d of D.lostFirst.slice(0, 20)) console.log(`   CAP LOST ${d.id} [${d.kind}] ${d.first} (${d.length})`);
}
if (flags.includes('--rows')) {
  console.log('\nBy README row (projects, questions naming symbols, definitions shown release -> merged, mean characters release -> merged):');
  for (const row of [...byRow.values()].sort((a, b) => a.group.localeCompare(b.group) || a.row.localeCompare(b.row)))
    console.log(
      `  ${row.row.padEnd(14)} ${String(row.projects).padStart(3)} projects  ${String(row.named).padStart(3)} named  shown ${String(row.shownOld).padStart(3)} -> ${String(row.shownNew).padStart(3)} of ${String(row.asked).padStart(3)}  ${String(Math.round(mean(row.oldChars))).padStart(6)} -> ${String(Math.round(mean(row.newChars))).padStart(6)} chars${row.lost ? `  LOST in ${row.lost}` : ''}${row.larger ? `  LARGER in ${row.larger}` : ''}${row.changedUnclaimed ? `  unclaimed changed ${row.changedUnclaimed}` : ''}${row.offDiffers ? `  off differs ${row.offDiffers}` : ''}${row.named === 0 ? '  (no names the new path takes)' : ''}`,
    );
}
