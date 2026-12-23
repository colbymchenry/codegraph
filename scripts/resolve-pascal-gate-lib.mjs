// gatePascalCall's replay (see scripts/resolve-pascal-gate-replay.mjs): the
// reference's `gatePascalCall` of a build wrapped so that every
// `(result, ref, context)` it is handed during an index in this process is
// answered by the reference and then by the kernel's port on the same context
// (`runKernelPascalGate`), and the two compared. Used by the replay script and
// by __tests__/kernel-resolve-pascal-scope.test.ts.
import { createRequire } from 'node:module';
import { join } from 'node:path';

/** Wrap `dist`'s gatePascalCall; returns the tally, the examples of differences and `restore()`. */
export function installGateReplay(dist) {
  const req = createRequire(join(dist, 'index.js'));
  const { CodeGraph } = req(join(dist, 'index.js'));
  const ps = req(join(dist, 'resolution/pascal-scope.js'));
  const route = req(join(dist, 'resolution/kernel-route.js'));
  // The reference (its own name since the gate is routed) answers; the module's export is wrapped to see every call.
  const exported = ps.gatePascalCall;
  const reference = ps.gatePascalCallReference ?? exported;

  const total = { calls: 0, kept: 0, nulls: 0, changed: 0, deferred: 0, differences: 0, remembered: 0 };
  const examples = [];
  const defers = {};

  /** The reference's answer as the debug step writes it. */
  function asAnswer(want, result) {
    if (want === result) return 'same';
    if (want === null) return null;
    const { original: _o, ...rest } = want;
    return rest;
  }

  function sameAnswer(want, got, result) {
    if (want === 'same' || want === null) return JSON.stringify(want) === JSON.stringify(got);
    if (got === null || typeof got !== 'object' || got === 'same') return false;
    // A spread of the result: its own fields in its own order, target, confidence and resolvedBy replaced.
    const { original: _o, ...base } = result;
    const keysW = Object.keys(want);
    const keysB = Object.keys(base);
    if (keysW.join() !== keysB.join()) return false;
    for (const k of keysW) if (JSON.stringify(want[k]) !== JSON.stringify(got[k])) return false;
    return Object.keys(got).filter((k) => got[k] !== undefined).sort().join() === keysW.filter((k) => want[k] !== undefined).sort().join();
  }

  ps.gatePascalCall = (result, ref, context) => {
    total.calls++;
    const rememberedRef = [];
    const c = context;
    const own = Object.prototype.hasOwnProperty.call(c, 'rememberNode');
    const original = c.rememberNode;
    if (typeof original === 'function') {
      c.rememberNode = (n) => {
        rememberedRef.push(n.id);
        return original.call(c, n);
      };
    }
    let want;
    try {
      // In check mode through the route (the gate form compares both engines and answers the reference's), else the reference.
      want = (process.env.CODEGRAPH_KERNEL_RESOLVE === 'check' ? exported : reference)(result, ref, context);
    } finally {
      if (typeof original === 'function') {
        if (own) c.rememberNode = original;
        else delete c.rememberNode;
      }
    }
    const got = route.runKernelPascalGate(result, ref, context);
    const w = asAnswer(want, result);
    if (got === null) throw new Error('no kernel with debugResolvePascalGate');
    if (got.answer && typeof got.answer === 'object' && 'defer' in got.answer) {
      total.deferred++;
      defers[got.answer.defer] = (defers[got.answer.defer] ?? 0) + 1;
      return want;
    }
    const ids = got.effects.filter(([m]) => m === 'rememberNode').map(([, a]) => JSON.parse(a).id);
    const ok = sameAnswer(w, got.answer, result) && ids.join('\0') === rememberedRef.join('\0');
    if (w === 'same') total.kept++;
    else if (w === null) total.nulls++;
    else total.changed++;
    total.remembered += rememberedRef.length;
    if (!ok) {
      total.differences++;
      if (examples.length < 10) examples.push({ ref: { name: ref.referenceName, file: ref.filePath, line: ref.line, column: ref.column }, result: asAnswer(result, null), want: w, got: got.answer, rememberedRef, ids });
    }
    return want;
  };

  const restore = () => {
    ps.gatePascalCall = exported;
  };
  return { total, examples, defers, restore, req, CodeGraph };
}
