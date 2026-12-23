// Growth of pascal-scope.ts' functions in both engines: generated Pascal projects of three sizes per
// shape, each indexed once (route off), then every Pascal reference of its files through each routed
// function's reference and through the routed function with the route on (the kernel's port, one
// crossing a call), and `gatePascalCall`'s every input (recorded while the index resolved) through the
// reference and the kernel's debug step; a fresh resolver (empty memos and caches) for each timing;
// milliseconds, the least of `--runs` interleaved runs.
//
//   node scripts/resolve-pascal-growth.mjs [--shapes a,b] [--runs N] [--scale 1]
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const req = createRequire(join(dist, 'index.js'));
process.env.CODEGRAPH_NO_PARALLEL_RESOLVE = '1';
process.env.CODEGRAPH_NO_DAEMON = '1';
process.env.CODEGRAPH_TELEMETRY = '0';
const { CodeGraph } = req(join(dist, 'index.js'));
const { DatabaseConnection } = req(join(dist, 'db/index.js'));
const { QueryBuilder } = req(join(dist, 'db/queries.js'));
const { createResolver } = req(join(dist, 'resolution/index.js'));
const ps = req(join(dist, 'resolution/pascal-scope.js'));
const route = req(join(dist, 'resolution/kernel-route.js'));

const FUNCTIONS = ['isPascalParenlessRef', 'matchPascalParenlessRef', 'isPascalSystemCall', 'matchPascalSystemCall', 'isPascalInheritedCall',
  'matchPascalInheritedCall', 'matchPascalNestedCall', 'matchPascalHelperCall'];

const unit = (name, iface, impl, uses = '') => `unit ${name};\n\ninterface\n${uses ? `\nuses ${uses};\n` : ''}\n${iface}\n\nimplementation\n\n${impl}\n\nend.\n`;

/** Each shape: (size) => files. */
const SHAPES = {
  // A unit of n routines, each calling two others bare and one paren-less.
  routines: [[1000, 4000, 16000], (n) => {
    const decl = [];
    const impl = [];
    for (let i = 0; i < n; i++) {
      decl.push(`procedure P${i}(A: Integer);`);
      impl.push(`procedure P${i}(A: Integer);\nbegin\n  P${(i + 1) % n}(1);\n  P${(i + 7) % n}(A);\n  Q${i % 50};\nend;`);
    }
    for (let i = 0; i < 50; i++) {
      decl.push(`procedure Q${i};`);
      impl.push(`procedure Q${i};\nbegin\nend;`);
    }
    return { 'U.pas': unit('U', decl.join('\n'), impl.join('\n\n')) };
  }],
  // One routine of n lines, a call on every line.
  longRoutine: [[6250, 25000, 100000], (n) => {
    const body = [];
    for (let i = 0; i < n; i++) body.push(`  Foo(${i});`);
    return { 'U.pas': unit('U', 'procedure Foo(A: Integer);\nprocedure Main;', `procedure Foo(A: Integer);\nbegin\nend;\n\nprocedure Main;\nvar\n  X: Integer;\nbegin\n${body.join('\n')}\nend;`) };
  }],
  // A routine with n routines nested in it, each calling the one before.
  nested: [[625, 2500, 10000], (n) => {
    const inner = [];
    for (let i = 0; i < n; i++) inner.push(`  procedure N${i};\n  begin\n    ${i > 0 ? `N${i - 1};` : 'Main;'}\n  end;`);
    return { 'U.pas': unit('U', 'procedure Main;', `procedure Main;\n${inner.join('\n')}\nbegin\n  N${n - 1};\nend;`) };
  }],
  // `with` statements n deep, a call in each.
  withDeep: [[625, 2500, 10000], (n) => {
    const opens = [];
    for (let i = 0; i < n; i++) opens.push(`  with L do begin Touch; L.Touch;`);
    const closes = '  end;'.repeat(n);
    return {
      'U.pas': unit('U', 'type\n  TItem = class\n    procedure Touch;\n  end;\nprocedure Main;',
        `procedure TItem.Touch;\nbegin\nend;\n\nprocedure Main;\nvar\n  L: TItem;\nbegin\n${opens.join('\n')}\n${closes}\nend;`),
    };
  }],
  // A class hierarchy of k levels (at and past MAX_HIERARCHY_DEPTH), n calls of inherited and bare members.
  hierarchy: [[1000, 4000, 16000], (n) => {
    const k = 12;
    const decl = [];
    const impl = [];
    for (let i = 0; i < k; i++) {
      decl.push(`  T${i} = class${i ? `(T${i - 1})` : ''}\n    procedure Run(N: Integer); virtual;\n    procedure M${i};\n  end;`);
      impl.push(`procedure T${i}.Run(N: Integer);\nbegin\n${i ? '  inherited Run(N);\n  inherited;\n' : ''}end;\n\nprocedure T${i}.M${i};\nbegin\nend;`);
    }
    const body = [];
    for (let i = 0; i < n; i++) body.push(`  M${i % k};\n  Run(${i});\n  inherited Run(${i});`);
    decl.push(`  TLeaf = class(T${k - 1})\n    procedure Run(N: Integer); override;\n  end;`);
    impl.push(`procedure TLeaf.Run(N: Integer);\nbegin\n${body.join('\n')}\nend;`);
    return { 'U.pas': unit('U', `type\n${decl.join('\n')}`, impl.join('\n\n')) };
  }],
  // n overloads of one name, a call of each arity.
  overloads: [[625, 2500, 10000], (n) => {
    const decl = [];
    const impl = [];
    const calls = [];
    for (let i = 0; i < n; i++) {
      decl.push(`procedure Run(A: T${i}); overload;`);
      impl.push(`procedure Run(A: T${i});\nbegin\nend;`);
      calls.push(`  Run(X${i});`);
    }
    return { 'U.pas': unit('U', decl.join('\n') + '\nprocedure Main;', `${impl.join('\n')}\n\nprocedure Main;\nbegin\n${calls.join('\n')}\nend;`) };
  }],
  // A unit using n units, calling a routine of each.
  uses: [[125, 500, 2000], (n) => {
    const files = {};
    const names = [];
    const calls = [];
    for (let i = 0; i < n; i++) {
      files[`U${i}.pas`] = unit(`U${i}`, `procedure R${i};`, `procedure R${i};\nbegin\nend;`);
      names.push(`U${i}`);
      calls.push(`  R${i};\n  R${i}();`);
    }
    files['Main.pas'] = unit('Main', 'procedure Go;', `procedure Go;\nbegin\n${calls.join('\n')}\nend;`, names.join(', '));
    return files;
  }],
  // A megabyte on one line: calls one after the other.
  // n nested routines, each calling the one declared below it (declaredForward reads up to the outer header).
  nestedBelow: [[250, 1000, 4000], (n) => {
    const inner = [];
    for (let i = 0; i < n; i++) inner.push(`  procedure N${i};\n  begin\n    ${i < n - 1 ? `N${i + 1};` : 'Main;'}\n  end;`);
    return { 'U.pas': unit('U', 'procedure Main;', `procedure Main;\n${inner.join('\n')}\nbegin\n  N0;\nend;`) };
  }],
  // n nested routines each declaring L, and n `with L do Put(i)` in the outer body.
  withShadowed: [[250, 1000, 4000], (n) => {
    const inner = [];
    for (let i = 0; i < n; i++) inner.push(`  procedure Q${i};\n  var\n    L: Integer;\n  begin\n  end;`);
    const body = Array.from({ length: n }, (_, i) => `  with L do Put(${i});`).join('\n');
    return { 'U.pas': unit('U', 'type\n  TBox = class\n    procedure Put(N: Integer);\n  end;\nprocedure Main;',
      `procedure TBox.Put(N: Integer);\nbegin\nend;\n\nprocedure Main;\nvar\n  L: TBox;\n${inner.join('\n')}\nbegin\n${body}\nend;`) };
  }],
  // n files, each with a helper of one type that it calls (the helpers of one type, asked once a file).
  helperFiles: [[250, 1000, 4000], (n) => {
    const files = { 'Base.pas': unit('Base', 'type\n  TBase = class\n  end;', '') };
    for (let i = 0; i < n; i++) {
      files[`H${i}.pas`] = unit(`H${i}`, `type\n  THelp${i} = class helper for TBase\n    procedure M${i};\n  end;\nprocedure Go${i};`,
        `procedure THelp${i}.M${i};\nbegin\nend;\n\nprocedure Go${i};\nvar\n  B: TBase;\nbegin\n  B.M${i};\n  B.M0;\nend;`, 'Base');
    }
    return files;
  }],
  oneLine: [[65536, 262144, 1048576], (bytes) => {
    const reps = Math.floor(bytes / 9);
    return { 'U.pas': unit('U', 'procedure A(N: Integer);\nprocedure Main;', `procedure A(N: Integer);\nbegin\nend;\n\nprocedure Main;\nbegin\n${'A(1); A; '.repeat(reps)}\nend;`) };
  }],
};

const args = process.argv.slice(2);
let shapes = Object.keys(SHAPES);
let runs = 3;
let scale = 1;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--shapes') shapes = args[++i].split(',');
  else if (args[i] === '--runs') runs = Number(args[++i]);
  else if (args[i] === '--scale') scale = Number(args[++i]);
}

async function project(files) {
  const root = mkdtempSync(join(tmpdir(), 'cg-pascal-growth-'));
  for (const [f, t] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), t);
  }
  // The gate's inputs and the references the resolver hands this module, recorded while the index resolves (route off).
  const gateInputs = [];
  const seen = new Map();
  const saved = {};
  for (const fn of FUNCTIONS) {
    saved[fn] = ps[fn];
    ps[fn] = (ref, context) => {
      const key = `${ref.fromNodeId}|${ref.referenceName}|${ref.referenceKind}|${ref.line}|${ref.column}|${ref.filePath}`;
      if (!seen.has(key)) seen.set(key, { fromNodeId: ref.fromNodeId, referenceName: ref.referenceName, referenceKind: ref.referenceKind, line: ref.line, column: ref.column, filePath: ref.filePath, language: ref.language });
      return saved[fn](ref, context);
    };
  }
  const gate = ps.gatePascalCall;
  ps.gatePascalCall = (result, ref, context) => {
    gateInputs.push([{ ...result }, { ...ref }]);
    return gate(result, ref, context);
  };
  process.env.CODEGRAPH_KERNEL_RESOLVE = '0';
  try {
    const cg = await CodeGraph.init(root, { index: true });
    cg.close();
  } finally {
    ps.gatePascalCall = gate;
    for (const fn of FUNCTIONS) ps[fn] = saved[fn];
  }
  const refs = [...seen.values()];
  return { root, refs, gateInputs };
}

function resolver(root) {
  const db = DatabaseConnection.open(join(root, '.codegraph', 'codegraph.db'));
  const r = createResolver(root, new QueryBuilder(db.getDb()));
  r.warmCaches();
  return { r, db };
}

/** One timing: every reference through the reference functions, or through the routed ones (on), on a fresh resolver. */
function timeOnce(root, refs, gateInputs, engine) {
  const { r, db } = resolver(root);
  const ctx = r.getResolutionContext();
  process.env.CODEGRAPH_KERNEL_RESOLVE = engine === 'port' ? 'on' : '0';
  const t0 = performance.now();
  const per = {};
  for (const fn of FUNCTIONS) {
    const f = engine === 'port' ? ps[fn] : ps[`${fn}Reference`];
    const a = performance.now();
    for (const ref of refs) f({ ...ref }, ctx);
    per[fn] = performance.now() - a;
  }
  const g = performance.now();
  for (const [result, ref] of gateInputs) {
    const res = { ...result, original: ref };
    if (engine === 'port') route.runKernelPascalGate(res, ref, ctx);
    else (ps.gatePascalCallReference ?? ps.gatePascalCall)(res, ref, ctx);
  }
  per.gatePascalCall = performance.now() - g;
  const total = performance.now() - t0;
  db.close();
  return { total, per };
}

const rows = [];
for (const shape of shapes) {
  const [sizes, make] = SHAPES[shape];
  for (const size0 of sizes) {
    const size = Math.max(2, Math.floor(size0 / scale));
    const { root, refs, gateInputs } = await project(make(size));
    try {
      const best = { reference: null, port: null };
      for (let k = 0; k < runs; k++) {
        for (const engine of k % 2 ? ['port', 'reference'] : ['reference', 'port']) {
          const t = timeOnce(root, refs, gateInputs, engine);
          if (!best[engine] || t.total < best[engine].total) best[engine] = t;
        }
      }
      const row = { shape, size, refs: refs.length, gateInputs: gateInputs.length, reference: best.reference.total, port: best.port.total, perRef: best.reference.per, perPort: best.port.per };
      rows.push(row);
      console.log(`${shape.padEnd(12)} ${String(size).padStart(8)}  refs ${String(refs.length).padStart(7)} gate ${String(gateInputs.length).padStart(7)}  reference ${row.reference.toFixed(1).padStart(10)} ms  port ${row.port.toFixed(1).padStart(10)} ms`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}
console.log('\nper function, milliseconds at each size (reference | port)');
for (const shape of shapes) {
  const r = rows.filter((x) => x.shape === shape);
  for (const fn of [...FUNCTIONS, 'gatePascalCall']) {
    if (Math.max(...r.map((x) => Math.max(x.perRef[fn], x.perPort[fn]))) < 5) continue;
    console.log(`${shape.padEnd(12)} ${fn.padEnd(26)} ${r.map((x) => x.perRef[fn].toFixed(1)).join(' / ')} | ${r.map((x) => x.perPort[fn].toFixed(1)).join(' / ')}`);
  }
}
console.log('\nratios, last size / first (linear in the references: the refs ratio)');
for (const shape of shapes) {
  const r = rows.filter((x) => x.shape === shape);
  if (r.length < 2) continue;
  const a = r[0];
  const z = r[r.length - 1];
  console.log(`${shape.padEnd(12)} refs x${(z.refs / a.refs).toFixed(1)}  reference x${(z.reference / a.reference).toFixed(1)}  port x${(z.port / a.port).toFixed(1)}`);
  for (const fn of [...FUNCTIONS, 'gatePascalCall']) {
    const ra = a.perRef[fn], rz = z.perRef[fn], pa = a.perPort[fn], pz = z.perPort[fn];
    if (Math.max(rz, pz) > 20) console.log(`   ${fn.padEnd(26)} reference ${ra.toFixed(1)} -> ${rz.toFixed(1)} (x${(rz / Math.max(ra, 0.5)).toFixed(1)})  port ${pa.toFixed(1)} -> ${pz.toFixed(1)} (x${(pz / Math.max(pa, 0.5)).toFixed(1)})`);
  }
}
writeFileSync(join(tmpdir(), 'pascal-growth.json'), JSON.stringify(rows, null, 1));
