// Step 2 of the explore-answer sweep (see README.md here): ask one build of the engine every
// prepared question, as an agent's tool call would, and record for each answer its length, a
// hash, whether it failed, and for every symbol the question names whether the first line of
// its definition is in the answer.
//   node scripts/benchmarks/explore-answers/ask.mjs <dist> <work folder> <arm name>
// The arm's settings come from the environment (CODEGRAPH_EXPLORE_NAMED_SIZING,
// CODEGRAPH_EXPLORE_MAX_CHARS). A new handler for each question: the engine leaves out what
// it already returned in the same session, and every question here stands alone.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [distArg, workArg, arm] = process.argv.slice(2);
const require = createRequire(import.meta.url);
Object.assign(process.env, { CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', CODEGRAPH_NO_DAEMON: '1' });
const dist = resolve(distArg);
const index = require(join(dist, 'index.js'));
const tools = require(join(dist, 'mcp', 'tools.js'));
const CodeGraph = index.CodeGraph ?? index.default?.CodeGraph ?? index.default;
const ToolHandler = tools.ToolHandler ?? tools.default?.ToolHandler;
const work = resolve(workArg);
const cases = JSON.parse(readFileSync(join(work, 'cases.json'), 'utf8'));
const keepText = process.env.KEEP_TEXT === '1';

const out = {};
let asked = 0;
let failed = 0;
for (const each of cases) {
  if (each.failed) continue;
  let cg;
  try {
    cg = CodeGraph.openSync(each.dir);
  } catch (error) {
    out[each.id] = { open: String(error?.message ?? error).slice(0, 200) };
    failed += 1;
    continue;
  }
  const answers = {};
  for (const [kind, query] of Object.entries(each.queries)) {
    asked += 1;
    try {
      const result = await new ToolHandler(cg).execute('codegraph_explore', { query });
      const text = result?.content?.[0]?.text ?? '';
      const named = [...each.chosen, ...each.plain, ...(each.extra ?? [])].filter((symbol) => new RegExp(`(^|[^\\p{L}\\p{N}_$])${symbol.name.replace(/[$]/g, '\\$')}([^\\p{L}\\p{N}_$]|$)`, 'u').test(query));
      answers[kind] = {
        length: text.length,
        hash: createHash('sha1').update(text).digest('hex').slice(0, 16),
        error: !!result?.isError,
        empty: text.trim().length === 0,
        shown: Object.fromEntries(named.map((symbol) => [symbol.name, symbol.text.length >= 4 && text.includes(symbol.text)])),
        nothing: /No relevant code found/.test(text.slice(0, 400)),
        mentioned: Object.fromEntries(named.map((symbol) => [symbol.name, text.includes(symbol.name)])),
        ...(keepText ? { text } : {}),
      };
      if (result?.isError) failed += 1;
    } catch (error) {
      failed += 1;
      answers[kind] = { threw: String(error?.message ?? error).slice(0, 200) };
    }
  }
  try {
    cg.close?.();
  } catch {}
  out[each.id] = answers;
}
writeFileSync(join(work, `answers-${arm}.json`), JSON.stringify(out));
console.log(`${arm}: ${asked} questions over ${Object.keys(out).length} projects, ${failed} failed or errored`);
process.exit(0);
