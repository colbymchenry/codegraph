// resolveImportPath over every import of an indexed project, route on against
// off (reported, not a gate). Each round asks a resolver with its caches
// cleared (so the reference's memos and the port's start empty) for every
// import mapping of every file, through the routed function; rounds
// alternate on and off, and the median of each is printed.
//
//   node scripts/resolve-import-path-speed.mjs [--rounds 7] <project>
//
// The project is indexed first (route off) if it has no index.
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

async function main() {
  const args = process.argv.slice(2);
  const i = args.indexOf('--rounds');
  const rounds = i >= 0 ? Number(args.splice(i, 2)[1]) : 7;
  const root = path.resolve(args[0]);
  const { CodeGraph } = require('../dist/index.js');
  const { resolveImportPath } = require('../dist/resolution/import-resolver.js');
  const { withRouteMode, kernelRouteCounts, resetKernelRouteCounts } = require('../dist/resolution/kernel-route.js');
  process.env.CODEGRAPH_KERNEL_RESOLVE = '0';
  let cg;
  try {
    cg = await CodeGraph.open(root);
  } catch {
    cg = await CodeGraph.init(root, { index: true });
  }
  const resolver = cg.resolver;
  const ctx = resolver.context;
  const LANG = { '.ts': 'typescript', '.tsx': 'tsx', '.js': 'javascript', '.jsx': 'jsx', '.mjs': 'javascript', '.cjs': 'javascript', '.vue': 'vue', '.svelte': 'svelte', '.astro': 'astro', '.py': 'python' };
  const calls = [];
  for (const f of ctx.getAllFiles()) {
    const lang = LANG[path.extname(f)];
    if (!lang) continue;
    for (const m of ctx.getImportMappings(f, lang)) calls.push([m.source, f, lang]);
  }
  const time = (mode) => {
    if (mode === 'off') process.env.CODEGRAPH_KERNEL_RESOLVE = '0';
    else delete process.env.CODEGRAPH_KERNEL_RESOLVE;
    resolver.clearCaches();
    resetKernelRouteCounts();
    let found = 0;
    const t0 = performance.now();
    withRouteMode(() => {
      for (const [a, b, c] of calls) if (resolveImportPath(a, b, c, ctx) !== null) found++;
    });
    const ms = performance.now() - t0;
    return { ms, found, counts: kernelRouteCounts().resolveImportPath };
  };
  const on = [];
  const off = [];
  let last;
  for (let r = 0; r < rounds; r++) {
    off.push(time('off').ms);
    last = time('on');
    on.push(last.ms);
  }
  const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
  console.log(`${root}: ${calls.length} imports, ${last.found} resolved; off ${med(off).toFixed(1)} ms, on ${med(on).toFixed(1)} ms (medians of ${rounds}); on: ${JSON.stringify(last.counts)}`);
  cg.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
