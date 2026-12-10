/**
 * V8's answers for the proof (scripts/jsre-proof.mjs), in the engine this
 * process was started with: `node --regexp-interpret-all` (the bytecode
 * interpreter, which runs a pattern's first executions) or
 * `node --regexp-tier-up-ticks=0` (the compiled code, which runs the later
 * ones). V8 12.4's two engines can answer the same pattern differently, so
 * the proof asks both.
 *
 * Reads a JSON array of `{ source, flags, texts }` on stdin; writes a JSON
 * array, per job, of `runOne` answers per text (or `{ error }`).
 */
import fs from 'node:fs';
import { runOne } from './jsre-proof.mjs';

const jobs = JSON.parse(fs.readFileSync(0, 'utf8'));
const out = jobs.map(({ source, flags, texts }) => {
  try {
    const re = new RegExp(source, flags);
    return texts.map((t) => runOne(re, t));
  } catch (e) {
    return { error: String(e && e.message) };
  }
});
process.stdout.write(JSON.stringify(out));
