/**
 * goTypePositionTarget (name-matcher.ts) in the native kernel
 * (codegraph-kernel/src/resolve/go_type_positions.rs), the gate form of the route (routedGate):
 *
 * - the written cases: each shape the reference's branches turn on (a type in the reference's own
 *   package, a method or a function moved to the package's type, a result dropped when the package has
 *   none, `pkg.T` through an import to a project package and from outside the project, a bare name in a
 *   file that dot-imports a project package, a bare name only an outside dot-import can give, a bare name
 *   that found another package's type, the same-file preference, a non-Go target, CRLF files), each answer
 *   of the port equal to the reference's (the compiled name-matcher module of the build);
 * - 2,000 generated calls over small Go projects of 2 to 4 packages (seeded), every answer equal, and
 *   every answer kind (kept, dropped, moved) reached;
 * - the live route: the routed function (`goTypePositionTarget`, from the build) in check mode on the
 *   written cases' contexts, both engines run for every call and compared by the route itself;
 * - growth: one file grows to 500, 2,000, 8,000 and 32,000 references; each step under 8 times the last
 *   (off Windows; a time test, run under a strict heavy ticket).
 *
 * The reference and the data are scripts/resolve-go-type-positions-lib.mjs's.
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { runGoCase, generatedCases, goKernel, resolvedOf, goDataContext, goReference } from '../scripts/resolve-go-type-positions-lib.mjs';

const ROOT = join(__dirname, '..');
const require = createRequire(__filename);

let kernelReady = true;
try {
  goKernel(ROOT);
} catch {
  kernelReady = false;
}

const node = (id: string, kind: string, name: string, filePath: string, language = 'go') => ({
  id,
  kind,
  name,
  qualifiedName: `${filePath}:${name}`,
  filePath,
  language,
  startLine: 1,
  endLine: 2,
  startColumn: 0,
  endColumn: 0,
});

const ALPHA = 'pkg/alpha/a.go';
const ALPHA_C = 'pkg/alpha/c.go';
const BETA = 'pkg/beta/b.go';
const APP = 'app/main.go';
const CRLF = 'pkg/alpha/crlf.go';

/** One data set for the written cases: the packages, their declarations and the imports. */
function sample(extra: Record<string, unknown> = {}) {
  return {
    nodes: [
      node('sA', 'struct', 'Store', ALPHA),
      node('fA', 'function', 'Store', ALPHA),
      node('kA', 'struct', 'Key', ALPHA),
      node('iA', 'interface', 'Index', ALPHA),
      node('mA', 'method', 'Value', ALPHA),
      node('cfgB', 'method', 'Config', BETA),
      node('kB', 'struct', 'Key', BETA),
      node('mB', 'method', 'Store', BETA),
      node('iC', 'struct', 'Index', ALPHA_C),
      node('ctxFn', 'function', 'Context', APP),
      node('ctxT', 'struct', 'Context', APP),
      node('gomegaFn', 'function', 'Gomega', APP),
      node('pyT', 'struct', 'Store', ALPHA, 'python'),
      node('crlfFn', 'method', 'Store', CRLF),
      node('sCrlf', 'struct', 'Store', CRLF),
    ],
    files: {
      [ALPHA]: 'package alpha\n\nfunc Load(s Store) Key {\n\treturn Key{}\n}\n',
      [ALPHA_C]: 'package alpha\n\ntype Index struct{}\n',
      [BETA]: 'package beta\n\ntype Key struct{}\n\nfunc (b *Store) Config(k Key) Value {\n\treturn nil\n}\n',
      [APP]: 'package app\n\nimport b "example.com/app/pkg/beta"\n\nfunc run(s Store, k b.Key) {}\n',
      [CRLF]: 'package alpha\r\n\r\ntype Store struct{}\r\n\r\nfunc (s *Store) Put(v Value) {}\r\n',
    },
    goPackages: {
      'example.com/app/pkg/alpha': 'pkg/alpha',
      'example.com/app/pkg/beta': 'pkg/beta',
      'example.com/app/pkg/gamma': 'pkg/gamma',
    },
    importMappings: {
      [APP]: [{ localName: 'b', exportedName: '*', source: 'example.com/app/pkg/beta', isNamespace: true }],
    },
    ...extra,
  };
}

/** A reference, written at `line`:`column` of `filePath`. */
const ref = (referenceName: string, referenceKind: string, filePath: string, line = 3, column = 5, language = 'go') => ({
  fromNodeId: '',
  referenceName,
  referenceKind,
  line,
  column,
  filePath,
  language,
});

/** The written cases: one data set and calls for each shape the reference's branches turn on. */
function writtenCases(): { name: string; data: unknown; calls: [unknown, unknown][] }[] {
  const d = sample();
  const r = (name: string, kind: string, file: string, line?: number, column?: number, lang?: string) => ref(name, kind, file, line, column, lang);
  return [
    { name: 'a type found in the own package is kept', data: d, calls: [[r('Store', 'references', ALPHA), resolvedOf(r('Store', 'references', ALPHA), 'sA')]] },
    { name: 'a function found where a type is meant moves to the package type', data: d, calls: [[r('Store', 'references', ALPHA), resolvedOf(r('Store', 'references', ALPHA), 'fA')]] },
    { name: 'a method found where a type is meant moves to the package type', data: d, calls: [[r('Store', 'references', BETA), resolvedOf(r('Store', 'references', BETA), 'mB')]] },
    { name: 'a method with no type in its package is dropped', data: d, calls: [[r('Config', 'references', ALPHA), resolvedOf(r('Config', 'references', ALPHA), 'cfgB')]] },
    { name: 'a type found through a project import is kept when dotted', data: d, calls: [[r('b.Key', 'instantiates', APP), resolvedOf(r('b.Key', 'instantiates', APP), 'kA')]] },
    { name: 'a method found through a project import moves to the imported type', data: d, calls: [[r('b.Key', 'instantiates', APP), resolvedOf(r('b.Key', 'instantiates', APP), 'mA')]] },
    { name: 'a function found through an outside import is dropped', data: d, calls: [[r('lib.Context', 'instantiates', APP), resolvedOf(r('lib.Context', 'instantiates', APP), 'ctxFn')]] },
    { name: 'a type found through an outside import is kept', data: d, calls: [[r('lib.Context', 'instantiates', APP), resolvedOf(r('lib.Context', 'instantiates', APP), 'ctxT')]] },
    { name: 'a bare name in a file that dot-imports a project package moves to that package', data: sample({ files: { ...sample().files, [APP]: 'package app\n\nimport . "example.com/app/pkg/beta"\n\nfunc run(k Key) {}\n' }, importMappings: {} }), calls: [[r('Key', 'references', APP), resolvedOf(r('Key', 'references', APP), 'mA')]] },
    { name: 'a bare name only an outside dot-import can give is dropped', data: sample({ files: { ...sample().files, [APP]: 'package app\n\nimport . "github.com/onsi/gomega"\n\nfunc run(g Gomega) {}\n' }, importMappings: {} }), calls: [[r('Gomega', 'references', APP), resolvedOf(r('Gomega', 'references', APP), 'gomegaFn')]] },
    { name: 'a bare name only an outside dot-import can give is dropped even when a struct of that name is in another package', data: sample({ nodes: [...sample().nodes, node('gomegaT', 'struct', 'Gomega', ALPHA)], files: { ...sample().files, [APP]: 'package app\n\nimport . "github.com/onsi/gomega"\n\nfunc run(g Gomega) {}\n' }, importMappings: {} }), calls: [[r('Gomega', 'references', APP, 5), resolvedOf(r('Gomega', 'references', APP, 5), 'gomegaT')]] },
    { name: 'a bare name a file declares itself is kept against an outside dot-import', data: sample({ files: { ...sample().files, [APP]: 'package app\n\nimport . "github.com/onsi/gomega"\n\ntype Gomega struct{}\n\nfunc run(g Gomega) {}\n' }, importMappings: {} }), calls: [[r('Gomega', 'references', APP, 5), resolvedOf(r('Gomega', 'references', APP, 5), 'gomegaFn')]] },
    { name: 'a bare name that found another package type moves to its own package type', data: d, calls: [[r('Key', 'references', ALPHA), resolvedOf(r('Key', 'references', ALPHA), 'kB')]] },
    { name: 'a bare type in the own package, found in another package, takes the own one', data: d, calls: [[r('Index', 'references', ALPHA), resolvedOf(r('Index', 'references', ALPHA), 'iC')]] },
    { name: 'the same-file candidate is preferred among the package types', data: sample({ nodes: [node('iC2', 'struct', 'Index', ALPHA_C), node('iA2', 'interface', 'Index', ALPHA), node('fB', 'function', 'Index', BETA)] }), calls: [[r('Index', 'references', ALPHA), resolvedOf(r('Index', 'references', ALPHA), 'fB')]] },
    { name: 'without a same-file candidate the first is taken', data: sample({ nodes: [node('iC3', 'struct', 'Index', ALPHA_C), node('iA3', 'interface', 'Index', ALPHA_C), node('fB3', 'function', 'Index', BETA)] }), calls: [[r('Index', 'references', BETA), resolvedOf(r('Index', 'references', BETA), 'fB3')]] },
    { name: 'a non-Go target is unchanged', data: d, calls: [[r('Store', 'references', ALPHA), resolvedOf(r('Store', 'references', ALPHA), 'pyT')]] },
    { name: 'a type already in the reference package is kept for a bare name', data: d, calls: [[r('Store', 'references', ALPHA), resolvedOf(r('Store', 'references', ALPHA), 'sA')]] },
    { name: 'a CRLF file: a method moves to the package type', data: d, calls: [[r('Store', 'references', CRLF, 3, 4), resolvedOf(r('Store', 'references', CRLF, 3, 4), 'crlfFn')]] },
    { name: 'a CRLF file: a bare type is kept', data: d, calls: [[r('Store', 'references', CRLF, 5, 9), resolvedOf(r('Store', 'references', CRLF, 5, 9), 'sCrlf')]] },
    { name: 'a result whose node is not known is kept', data: d, calls: [[r('Store', 'references', ALPHA), resolvedOf(r('Store', 'references', ALPHA), 'missingId')]] },
    { name: 'a dot import of an internal package is neither outside nor a project package', data: sample({ files: { ...sample().files, [APP]: 'package app\n\nimport . "example.com/app/internal/x"\n\nfunc run(k Key) {}\n' }, importMappings: {} }), calls: [[r('Key', 'references', APP), resolvedOf(r('Key', 'references', APP), 'kB')]] },
    { name: 'a relative dot import is the project’s own and dropped with a function', data: sample({ files: { ...sample().files, [APP]: 'package app\n\nimport . "./sub"\n\nfunc run(k Key) {}\n' }, importMappings: {} }), calls: [[r('Key', 'references', APP), resolvedOf(r('Key', 'references', APP), 'mA')]] },
    { name: 'a name written in a comment is not a declaration', data: sample({ files: { ...sample().files, [APP]: 'package app\n\n// type Key struct{} in a comment\n\nimport . "example.com/app/pkg/beta"\n\nfunc run(k Key) {}\n' }, importMappings: {} }), calls: [[r('Key', 'references', APP, 6), resolvedOf(r('Key', 'references', APP, 6), 'mA')]] },
    { name: 'a dot import of a package with a name in its path too: a bare name is read from the imports', data: sample({ files: { ...sample().files, [APP]: 'package app\n\nimport . "example.com/app/pkg/gamma"\n\nfunc run(k Key) {}\n' }, importMappings: {} }), calls: [[r('Key', 'references', APP, 5), resolvedOf(r('Key', 'references', APP, 5), 'mA')]] },
  ];
}

/** The writable kinds of a call's answer: kept, dropped, moved, each reached by the written cases. */
type Kinds = Record<string, number>;

describe.runIf(kernelReady)('goTypePositionTarget in the native kernel', () => {
  it('the written cases: every answer of the port equals the reference', () => {
    const kinds: Kinds = { keep: 0, null: 0, moved: 0, defer: 0 };
    const differences: string[] = [];
    let calls = 0;
    for (const c of writtenCases()) {
      const run = runGoCase({ data: c.data, calls: c.calls } as never, { root: ROOT });
      calls += run.calls;
      for (const [k, v] of Object.entries(run.kinds)) kinds[k] = (kinds[k] ?? 0) + v;
      for (const d of run.differences) differences.push(`${c.name}: ${d}`);
    }
    expect(differences).toEqual([]);
    // Every call was answered by the kernel's port, none deferred to the reference.
    expect(kinds.defer).toBe(0);
    expect(writtenCases().length).toBeGreaterThanOrEqual(20);
    expect(calls).toBeGreaterThanOrEqual(20);
    expect(kinds.keep).toBeGreaterThan(0);
    expect(kinds.null).toBeGreaterThan(0);
    expect(kinds.moved).toBeGreaterThan(0);
  });

  it('generated cases: 2,000 calls over small Go projects, every answer equal, every answer kind reached', () => {
    const cases = generatedCases(101, 360, 6);
    const kinds: Kinds = { keep: 0, null: 0, moved: 0, defer: 0 };
    const differences: string[] = [];
    let calls = 0;
    for (const c of cases) {
      const run = runGoCase(c as never, { root: ROOT });
      calls += run.calls;
      for (const [k, v] of Object.entries(run.kinds)) kinds[k] = (kinds[k] ?? 0) + v;
      differences.push(...run.differences);
    }
    expect(calls).toBeGreaterThanOrEqual(2000);
    expect(differences).toEqual([]);
    expect(kinds.defer).toBe(0);
    expect(kinds.keep).toBeGreaterThan(0);
    expect(kinds.null).toBeGreaterThan(0);
    expect(kinds.moved).toBeGreaterThan(0);
  });

  it('the live route in check mode: the routed function runs both engines for every written call and agrees', () => {
    const { goTypePositionTarget } = require(join(ROOT, 'dist', 'resolution', 'name-matcher.js')) as {
      goTypePositionTarget: (result: unknown, ref: unknown, ctx: unknown) => unknown;
    };
    const reference = goReference(ROOT);
    const route = require(join(ROOT, 'dist', 'resolution', 'kernel-route.js')) as { kernelRouteCounts: () => Record<string, Record<string, number>>; resetKernelRouteCounts: () => void };
    route.resetKernelRouteCounts();
    const saved = process.env.CODEGRAPH_KERNEL_RESOLVE;
    process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
    try {
      for (const c of writtenCases()) {
        const ctx = goDataContext(c.data as never);
        for (const [r, resolved] of c.calls as [never, never][]) {
          const want = reference(resolved, r, ctx);
          const got = goTypePositionTarget(resolved, r, ctx);
          expect(got, c.name).toEqual(want);
        }
      }
    } finally {
      if (saved === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
      else process.env.CODEGRAPH_KERNEL_RESOLVE = saved;
    }
    // The routed calls were answered by the kernel (check mode runs both): none went to the reference alone or deferred.
    const counts = route.kernelRouteCounts().goTypePositionTarget ?? {};
    expect(counts.calls ?? 0).toBeGreaterThan(20);
    expect(counts.deferred ?? 0).toBe(0);
    expect(counts.failed ?? 0).toBe(0);
  });

  // Growth: one file grows; the gate over its references, each step (four times the references) under 8 times the last.
  it.runIf(process.platform !== 'win32')('growth: the port takes under 8 times the time of the last step as one file grows to 32,000 references', () => {
    const sizes = [500, 2000, 8000, 32000];
    const times: number[] = [];
    const { k, id } = goKernel(ROOT);
    for (const n of sizes) {
      const lines = ['package alpha', '', 'type Store struct{}', 'type Key struct{}', ''];
      for (let i = 0; i < n; i++) lines.push(`func F${i}(s Store, k Key) (Store, error) { return nil, nil }`);
      const file = 'pkg/alpha/big.go';
      const data = {
        nodes: [node('sBig', 'struct', 'Store', file), node('fBig', 'function', 'Store', 'pkg/beta/x.go')],
        files: { [file]: lines.join('\n') + '\n' },
        goPackages: {},
        importMappings: {},
      };
      // Reference i is the Store of line 6 + i, written at column 10 (`func F<i>(s ` is ten units).
      const calls = Array.from({ length: n }, (_, i) => [ref('Store', 'references', file, 6 + i, 10, 'go'), resolvedOf(ref('Store', 'references', file, 6 + i, 10, 'go'), 'fBig')]);
      const start = performance.now();
      const answers = JSON.parse(k.debugResolveGateOnData(id, JSON.stringify(calls), JSON.stringify(data)));
      times.push(performance.now() - start);
      expect(answers.length).toBe(n);
    }
    // The step times, printed for the record: references, milliseconds, and each step's ratio to the last.
    const ratios = times.map((t, i) => (i === 0 ? null : Number((t / times[i - 1]!).toFixed(2))));
    console.log(`growth ${JSON.stringify({ sizes, ms: times.map((t) => Number(t.toFixed(1))), ratios })}`);
    // The same line into a file when GROWTH_TIMES_FILE names one (a runner keeps it; the console of a passing test is not kept).
    if (process.env.GROWTH_TIMES_FILE) fs.writeFileSync(process.env.GROWTH_TIMES_FILE, JSON.stringify({ sizes, ms: times.map((t) => Number(t.toFixed(1))), ratios }, null, 2) + '\n');
    for (let i = 1; i < sizes.length; i++) {
      expect(times[i]! / times[i - 1]!, `from ${sizes[i - 1]} to ${sizes[i]} references`).toBeLessThan(8);
    }
  }, 600_000);
});
