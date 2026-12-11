// gatePascalCall's port held to the reference on the seam's own calls: each
// project is indexed in this process (route in check mode, so the matchers'
// memos fill in both engines alike), with the module's `gatePascalCall`
// wrapped: every `(result, ref)` it is handed is answered through the route
// in check mode (both engines, the reference's answer), else by the
// reference, and then by the kernel's debug step on the same context view
// (`runKernelPascalGate`),
// and the two compared: the answer (the result as handed in, null, or a
// spread of it with its target, confidence and resolvedBy), and the nodes each
// hands the resolver (`rememberNode`, in order). The reference's answer is
// the one returned.
//
//   node scripts/resolve-pascal-gate-replay.mjs [--dist <dist>] <project…>
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
let dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const projects = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--dist') dist = resolve(args[++i]);
  else projects.push(resolve(args[i]));
}
process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
process.env.CODEGRAPH_NO_PARALLEL_RESOLVE = '1';
process.env.CODEGRAPH_NO_DAEMON = '1';
process.env.CODEGRAPH_TELEMETRY = '0';
process.env.DO_NOT_TRACK = '1';
import { installGateReplay } from './resolve-pascal-gate-lib.mjs';
const { total, examples, defers, req, CodeGraph } = installGateReplay(dist);
for (const project of projects) {
  const work = mkdtempSync(join(tmpdir(), 'cg-pascal-gate-'));
  const copy = join(work, basename(project));
  const before = { ...total };
  try {
    cpSync(project, copy, { recursive: true, filter: (src) => !['.codegraph', 'node_modules', '.git'].includes(basename(src)) });
    const t0 = Date.now();
    const graph = await CodeGraph.init(copy, { index: true });
    graph.close();
    const d = Object.fromEntries(Object.entries(total).map(([k, v]) => [k, v - before[k]]));
    console.log(`${project} (${((Date.now() - t0) / 1000).toFixed(1)} s): ${JSON.stringify(d)}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
console.log(`\nall: ${JSON.stringify(total)}`);
const branches = req(join(dist, 'extraction/kernel/loader.js')).getKernel()?.debugResolvePascalBranches?.();
if (branches) console.log(`gate branches (and the matchers' since the last flush): ${branches}`);
for (const [why, n] of Object.entries(defers)) console.log(`deferred ${n}: ${why}`);
for (const e of examples) console.log(JSON.stringify(e).slice(0, 800));
console.log(total.differences ? 'GATE REPLAY: DIFFERENCES' : 'GATE REPLAY: no difference');
process.exit(total.differences ? 1 : 0);
