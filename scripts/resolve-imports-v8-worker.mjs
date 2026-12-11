/**
 * The reference's answers for scripts/resolve-imports-proof.mjs, in the V8 regexp engine this
 * process was started with: `node --regexp-interpret-all` (the bytecode interpreter) or
 * `node --regexp-tier-up-ticks=0` (the compiled code). V8 12.4's two engines can answer a
 * pattern with a positive lookahead inside a quantifier differently, and ES_IMPORT_RE has one
 * inside an optional group, so the proof asks both.
 *
 *   node <engine flag> scripts/resolve-imports-v8-worker.mjs <dist>
 *
 * Reads lines of `{ fn, lang, texts }` on stdin; writes, per line, a JSON array of the
 * reference's answers (`JSON.stringify` of its list) per text.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { refAnswer } from './resolve-imports-lib.mjs';

const require = createRequire(import.meta.url);
const mod = require(join(process.argv[2], 'resolution', 'import-resolver.js'));
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const { fn, lang, texts } = JSON.parse(line);
  const out = texts.map((t) => refAnswer(mod, fn, lang, t));
  process.stdout.write(JSON.stringify(out) + '\n');
});
