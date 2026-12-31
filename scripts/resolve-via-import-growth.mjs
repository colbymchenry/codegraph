// resolveViaImport's growth, both engines on the same data: the reference on a
// plain context over the model (scripts/resolve-via-import-harness.mjs), the
// port on the kernel's `DataContext` (`debugResolveViaImportTime`), each a fresh
// context per run (so memos start empty), the fastest of five interleaved runs (the machine is shared:
// the fastest is the least disturbed).
//
//   node scripts/resolve-via-import-growth.mjs [--skip-reference-above MS] [shape…]
//
// Shapes (each at three sizes, so the ratios between sizes are the measurement):
// - `barrel-<depth>`: a module of N exports (1,000, 4,000, 16,000) behind a chain
//   of `depth` barrels (`export *`), N references through it (depth 1 to REEXPORT_MAX_DEPTH);
// - `named-<depth>`: the same chain of `export { a as b }` lines, one per name;
// - `refs`: one file with 25,000, 50,000 and 100,000 references through its imports;
// - `files`: a project of 1,000, 4,000 and 16,000 files, each importing 16 others.
// Printed: ms per size for the reference and the port, and the ratio of the
// largest size to the smallest (4 or 16 times the work: linear is that much).
import { createRequire } from 'node:module';
import { referenceContext } from './resolve-via-import-harness.mjs';

const require = createRequire(import.meta.url);
process.env.CODEGRAPH_KERNEL_RESOLVE = '0';
const { getKernel } = require('../dist/extraction/kernel/loader.js');
const ir = require('../dist/resolution/import-resolver.js');
const kernel = getKernel();

const fileNode = (f, language = 'typescript') => ({ id: `file:${f}`, kind: 'file', name: f.split('/').pop(), qualifiedName: f, filePath: f, language, startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 });
const fn = (id, name, f, line) => ({ id, kind: 'function', name, qualifiedName: name, filePath: f, language: 'typescript', startLine: line, endLine: line, startColumn: 0, endColumn: 0, isExported: true });

function base() {
  return { projectRoot: '/p', files: {}, nodes: [], reExports: {}, importMappings: {}, allFiles: [], indexed: [], exists: [], aliasMaps: [], projectAliases: null, nearestAliases: {}, workspace: null, cppIncludeDirs: [], goPackages: {}, phpWebRoot: null };
}

function barrel(n, depth, named) {
  const m = base();
  m.files['src/mod.ts'] = Array.from({ length: n }, (_, i) => `export function n${i}() {}`).join('\n');
  m.nodes.push(fileNode('src/mod.ts'));
  for (let i = 0; i < n; i++) m.nodes.push(fn(`n${i}`, `n${i}`, 'src/mod.ts', i + 1));
  let prev = './mod';
  for (let d = 0; d < depth; d++) {
    const f = `src/b${d}.ts`;
    if (named) {
      m.files[f] = Array.from({ length: n }, (_, i) => `export { n${i} } from '${prev}';`).join('\n');
      m.reExports[f] = Array.from({ length: n }, (_, i) => ({ kind: 'named', exportedName: `n${i}`, originalName: `n${i}`, source: prev }));
    } else {
      m.files[f] = `export * from '${prev}';\n`;
      m.reExports[f] = [{ kind: 'wildcard', source: prev }];
    }
    m.nodes.push(fileNode(f));
    prev = `./b${d}`;
  }
  m.files['src/use.ts'] = 'use';
  m.nodes.push(fileNode('src/use.ts'));
  m.importMappings['src/use.ts'] = Array.from({ length: n }, (_, i) => ({ localName: `n${i}`, exportedName: `n${i}`, source: prev, isDefault: false, isNamespace: false }));
  m.allFiles = Object.keys(m.files).sort();
  m.indexed = m.allFiles;
  const refs = Array.from({ length: n }, (_, i) => ({ fromNodeId: 'u', referenceName: `n${i}`, referenceKind: 'calls', line: 1, column: 0, filePath: 'src/use.ts', language: 'typescript' }));
  return { model: m, refs };
}

function manyRefs(count) {
  const m = base();
  const k = 200;
  m.files['src/mod.ts'] = Array.from({ length: k }, (_, i) => `export function n${i}() {}`).join('\n');
  m.nodes.push(fileNode('src/mod.ts'));
  for (let i = 0; i < k; i++) m.nodes.push(fn(`n${i}`, `n${i}`, 'src/mod.ts', i + 1));
  m.files['src/use.ts'] = 'use';
  m.nodes.push(fileNode('src/use.ts'));
  m.importMappings['src/use.ts'] = Array.from({ length: k }, (_, i) => ({ localName: `n${i}`, exportedName: `n${i}`, source: './mod', isDefault: false, isNamespace: false }));
  m.allFiles = Object.keys(m.files).sort();
  m.indexed = m.allFiles;
  const refs = Array.from({ length: count }, (_, i) => ({ fromNodeId: 'u', referenceName: i % 3 === 0 ? `n${i % k}.member` : `n${i % k}`, referenceKind: 'calls', line: 1 + (i % 1000), column: 0, filePath: 'src/use.ts', language: 'typescript' }));
  return { model: m, refs };
}

function manyFiles(n) {
  const m = base();
  for (let i = 0; i < n; i++) {
    const f = `src/f${i}.ts`;
    m.files[f] = `export function g${i}() {}`;
    m.nodes.push(fileNode(f));
    m.nodes.push(fn(`g${i}`, `g${i}`, f, 1));
    m.importMappings[f] = Array.from({ length: 16 }, (_, j) => {
      const t = (i * 31 + j * 7 + 1) % n;
      return { localName: `g${t}`, exportedName: `g${t}`, source: `./f${t}`, isDefault: false, isNamespace: false };
    });
  }
  m.allFiles = Object.keys(m.files).sort();
  m.indexed = m.allFiles;
  const refs = [];
  for (let i = 0; i < n; i++) for (const imp of m.importMappings[`src/f${i}.ts`]) refs.push({ fromNodeId: `g${i}`, referenceName: imp.localName, referenceKind: 'calls', line: 1, column: 0, filePath: `src/f${i}.ts`, language: 'typescript' });
  return { model: m, refs };
}

function timeReference(model, refs) {
  const state = { noted: [], trace: null, depth: 0, helpers: {}, recording: false };
  const ctx = referenceContext(model, state);
  const t0 = process.hrtime.bigint();
  let found = 0;
  for (const r of refs) if (ir.resolveViaImportReference(r, ctx)) found++;
  return [Number(process.hrtime.bigint() - t0) / 1e6, found];
}

function timePort(model, refs) {
  return kernel.debugResolveViaImportTime(JSON.stringify(model), JSON.stringify(refs));
}

const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

const args = process.argv.slice(2);
let skipAbove = 20000;
const si = args.indexOf('--skip-reference-above');
if (si >= 0) {
  skipAbove = Number(args[si + 1]);
  args.splice(si, 2);
}
const SHAPES = {
  ...Object.fromEntries([1, 4, 8].map((d) => [`barrel-${d}`, { sizes: [1000, 4000, 16000], make: (n) => barrel(n, d, false) }])),
  ...Object.fromEntries([1, 4, 8].map((d) => [`named-${d}`, { sizes: [1000, 4000, 16000], make: (n) => barrel(n, d, true) }])),
  refs: { sizes: [25000, 50000, 100000], make: manyRefs },
  files: { sizes: [1000, 4000, 16000], make: manyFiles },
};
const wanted = args.length ? args : Object.keys(SHAPES);
for (const name of wanted) {
  const shape = SHAPES[name];
  const row = { ref: [], port: [], found: [] };
  let lastRef = 0;
  for (const size of shape.sizes) {
    const { model, refs } = shape.make(size);
    const r = [];
    const p = [];
    let found = null;
    // Skip the reference where its last time grown with the square of the size would pass the limit.
    const prev = shape.sizes[shape.sizes.indexOf(size) - 1];
    const skip = prev !== undefined && lastRef * (size / prev) ** 2 > skipAbove;
    for (let k = 0; k < 5; k++) {
      if (!skip) {
        const [ms, f] = timeReference(model, refs);
        r.push(ms);
        found = f;
      }
      const [ms2, f2] = timePort(model, refs);
      p.push(ms2);
      if (found !== null && f2 !== found) throw new Error(`${name} ${size}: the reference found ${found}, the port ${f2}`);
    }
    lastRef = skip ? Infinity : Math.min(...r);
    row.ref.push(skip ? null : Math.min(...r));
    row.port.push(Math.min(...p));
    row.found.push(found);
  }
  const ratio = (a) => (a[0] && a[2] ? (a[2] / a[0]).toFixed(1) : '-');
  const fmt = (a) => a.map((x) => (x === null ? 'skipped' : x.toFixed(1))).join(' / ');
  console.log(`${name.padEnd(10)} sizes ${shape.sizes.join(' / ')}  reference ${fmt(row.ref)} ms (x${ratio(row.ref)})  port ${fmt(row.port)} ms (x${ratio(row.port)})  found ${row.found.join(' / ')}`);
}
