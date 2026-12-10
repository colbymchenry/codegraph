/**
 * Counts how often each regular expression runs, by source and flags, for
 * choosing the patterns `scripts/jsre-speed.mjs` measures
 * (docs/design/kernel-js-semantics.md). Loaded with `--require` into a
 * `codegraph index` run (one parse worker, no resolver pool, so every
 * resolution pass runs in this thread):
 *
 *   JSRE_COUNT_OUT=counts.json CODEGRAPH_PARSE_WORKERS=1 CODEGRAPH_RESOLVE_WORKERS=0 \
 *     node --require ./scripts/jsre-count-preload.cjs dist/bin/codegraph.js index <project>
 *
 * Every RegExp operation goes through `RegExp.prototype.exec` once it is
 * replaced (`test`, `match`, `matchAll`, `replace`, `split` and `search`
 * call it through RegExpExec), so one wrapper counts them all; the answers
 * are unchanged.
 */
const fs = require('node:fs');
const { isMainThread, threadId } = require('node:worker_threads');

const out = process.env.JSRE_COUNT_OUT;
if (out) {
  const exec = RegExp.prototype.exec;
  const counts = new Map();
  RegExp.prototype.exec = function (s) {
    const key = this.source + '\u0000' + this.flags;
    counts.set(key, (counts.get(key) || 0) + 1);
    return exec.call(this, s);
  };
  process.on('exit', () => {
    const rows = [...counts.entries()].map(([k, n]) => {
      const [source, flags] = k.split('\u0000');
      return { source, flags, n };
    });
    const file = isMainThread ? out : `${out}.${threadId}`;
    let prev = [];
    try {
      prev = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {}
    // Several runs into one file add up.
    const all = new Map(prev.map((r) => [r.source + '\u0000' + r.flags, r]));
    for (const r of rows) {
      const k = r.source + '\u0000' + r.flags;
      if (all.has(k)) all.get(k).n += r.n;
      else all.set(k, r);
    }
    fs.writeFileSync(file, JSON.stringify([...all.values()].sort((a, b) => b.n - a.n)));
  });
}
