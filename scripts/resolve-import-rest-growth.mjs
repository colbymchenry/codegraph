// Growth of the rest of the import resolver's functions, reference and port, on models made to size:
// the reference on a plain context over the model (resolve-via-import-harness.mjs's
// `referenceContext`), the port on the kernel's `DataContext`
// (`debugResolveRestTime`), the fastest of `--runs` interleaved runs, at three
// sizes (linear: x16 between the first and the last).
//
//   node scripts/resolve-import-rest-growth.mjs [--runs N] [--sizes 1000,4000,16000] [--only shape] [--skip-ref-over MS]
//
// Shapes: one file whose every reference is asked (out-of-repo bindings,
// binding tails, qualified TypeScript types); a namespace of N members asked
// for each; a PHP file of N `use` statements asked through each alias (static
// calls and namespaced class names); a Python project of N modules asked each
// sync scope with all of its files changed, and the fingerprint.
import { createRequire } from 'node:module';
import { referenceContext } from './resolve-via-import-harness.mjs';

const require = createRequire(import.meta.url);

const base = (files, nodes, maps, extra = {}) => ({
  projectRoot: '/p', allFiles: Object.keys(files), indexed: Object.keys(files), exists: Object.keys(files), files, nodes, aliasMaps: [], projectAliases: null,
  nearestAliases: {}, workspace: null, cppIncludeDirs: [], goPackages: {}, importMappings: maps, reExports: {}, phpWebRoot: null, moduleFileSelf: true, cwd: '/p', ...extra,
});
const node = (id, kind, name, qualifiedName, filePath, language, startLine = 1, extra = {}) => ({ id, kind, name, qualifiedName, filePath, language, startLine, endLine: startLine, startColumn: 0, endColumn: 0, ...extra });
const r = (name, kind, filePath, language, line = 1, column = 0) => ({ fromNodeId: `file:${filePath}`, referenceName: name, referenceKind: kind, line, column, filePath, language });

export const SHAPES = {
  'out-of-repo bindings, one file': (n) => {
    const f = 'src/big.ts';
    const maps = [];
    for (let i = 0; i < 100; i++) maps.push({ localName: `N${i}`, exportedName: `N${i}`, source: `pkg${i}`, isDefault: false, isNamespace: false });
    const calls = [];
    for (let i = 0; i < n; i++) calls.push({ fn: 'isBoundToOutOfRepoImport', ref: r(`N${i % 100}`, 'extends', f, 'typescript', i + 1), args: [null] });
    return { model: base({ [f]: '' }, [node(`file:${f}`, 'file', 'big.ts', f, f, 'typescript')], { [f]: maps }), calls };
  },
  'N imports, N references (out-of-repo, ambient)': (n) => {
    const f = 'src/big.ts';
    const maps = [];
    for (let i = 0; i < n; i++) maps.push({ localName: `N${i}`, exportedName: `N${i}`, source: `pkg${i}`, isDefault: false, isNamespace: false });
    const calls = [];
    for (let i = 0; i < n; i++) {
      calls.push({ fn: 'isBoundToOutOfRepoImport', ref: r(`N${i}`, 'extends', f, 'typescript', i + 1), args: [null] });
      calls.push({ fn: 'reachesAmbientModule', ref: r(`N${i}.X`, 'references', f, 'typescript', i + 1), args: ['vscode', 'src/v.d.ts'] });
    }
    return { model: base({ [f]: '', 'src/v.d.ts': 'declare module "vscode" { export interface X {} }\n' }, [node(`file:${f}`, 'file', 'big.ts', f, f, 'typescript')], { [f]: maps }), calls };
  },
  'binding tails, one file': (n) => {
    const f = 'src/big.ts';
    const maps = [];
    for (let i = 0; i < 100; i++) maps.push({ localName: `M${i}`, exportedName: 'default', source: `./m${i}`, isDefault: true, isNamespace: false });
    const calls = [];
    for (let i = 0; i < n; i++) calls.push({ fn: 'importBindingTail', ref: r(i % 2 ? `M${i % 100}` : `M${i % 100}.get`, 'calls', f, 'typescript', i + 1), args: [] });
    return { model: base({ [f]: '' }, [node(`file:${f}`, 'file', 'big.ts', f, f, 'typescript')], { [f]: maps }), calls };
  },
  'qualified types, one file': (n) => {
    const f = 'src/big.ts';
    const lines = [];
    const calls = [];
    lines.push("import { E } from './e';");
    for (let i = 0; i < n; i++) {
      lines.push(`export type T${i} = E.A${i % 50};`);
      calls.push({ fn: 'resolveTsQualifiedTypeRef', ref: r(`A${i % 50}`, 'references', f, 'typescript', i + 2, `export type T${i} = E.`.length), args: [] });
    }
    const e = 'src/e.ts';
    const nodes = [node(`file:${f}`, 'file', 'big.ts', f, f, 'typescript'), node(`file:${e}`, 'file', 'e.ts', e, e, 'typescript'), node('enum:E', 'enum', 'E', 'E', e, 'typescript', 1, { isExported: true })];
    for (let i = 0; i < 50; i++) nodes.push(node(`m:${i}`, 'enum_member', `A${i}`, `E::A${i}`, e, 'typescript', 2 + i));
    return { model: base({ [f]: lines.join('\n'), [e]: 'export enum E {}\n' }, nodes, { [f]: [{ localName: 'E', exportedName: 'E', source: './e', isDefault: false, isNamespace: false }] }), calls };
  },
  'a namespace of N members': (n) => {
    const f = 'src/ns.ts';
    const lines = ['export namespace NS {'];
    const nodes = [node(`file:${f}`, 'file', 'ns.ts', f, f, 'typescript')];
    for (let i = 0; i < n; i++) {
      lines.push(`  export interface I${i} { a: number }`);
      nodes.push(node(`i:${i}`, 'interface', `I${i}`, `I${i}`, f, 'typescript', i + 2, { isExported: true }));
    }
    lines.push('}');
    const calls = [];
    for (let i = 0; i < n; i++) {
      lines.push(`export type U${i} = NS.I${i};`);
      calls.push({ fn: 'resolveTsQualifiedTypeRef', ref: r(`I${i}`, 'references', f, 'typescript', n + 3 + i, `export type U${i} = NS.`.length), args: [] });
    }
    return { model: base({ [f]: lines.join('\n') }, nodes, {}), calls, helpers: (calls) => Object.fromEntries(calls.map((_, i) => [`tsGlobalScope\u0001"${f}"\u0001${i}`, []])) };
  },
  'PHP: N use statements': (n) => {
    const f = 'app/C.php';
    const lines = ['<?php', 'namespace App;'];
    const maps = [];
    const nodes = [node(`file:${f}`, 'file', 'C.php', f, f, 'php')];
    for (let i = 0; i < n; i++) {
      lines.push(`use Lib\\S${i} as A${i};`);
      maps.push({ localName: `A${i}`, exportedName: `S${i}`, source: `Lib\\S${i}`, isDefault: false, isNamespace: false });
    }
    for (let i = 0; i < 20; i++) {
      nodes.push(node(`c:${i}`, 'class', `S${i}`, `Lib::S${i}`, `lib/S${i}.php`, 'php'));
      nodes.push(node(`m:${i}`, 'method', 'run', `Lib::S${i}::run`, `lib/S${i}.php`, 'php'));
    }
    const calls = [];
    for (let i = 0; i < n; i++) {
      calls.push({ fn: 'resolvePhpImportedStaticCall', ref: r(`A${i}.run`, 'calls', f, 'php', 3 + n, 0), args: [] });
      calls.push({ fn: 'resolvePhpQualifiedClassRef', ref: r(`a${i}\\X`, 'instantiates', f, 'php', 3 + n, 0), args: [] });
    }
    return { model: base({ [f]: lines.join('\n') }, nodes, { [f]: maps }), calls };
  },
  'Python: 16,000 modules, N changed': (n) => {
    const all = SHAPES['Python: N modules, every one changed'](16000);
    const changed = all.calls[1].args[0].slice(0, n);
    const inits = all.calls[3].args[0].slice(0, Math.max(1, Math.round((40 * n) / 16000)));
    return {
      model: all.model,
      calls: [
        { fn: 'pythonReopenScope', ref: null, args: [changed] },
        { fn: 'pythonScriptModuleScope', ref: null, args: [changed] },
        { fn: 'pythonPackageImporters', ref: null, args: [inits] },
      ],
    };
  },
  'Python: N modules, every one changed': (n) => {
    const files = {};
    const nodes = [];
    const changed = [];
    for (let i = 0; i < n; i++) {
      const pkg = `pkg${i % 40}`;
      for (const p of [`${pkg}/__init__.py`, `${pkg}/m${i}.py`]) {
        if (files[p] !== undefined) continue;
        files[p] = '';
        nodes.push(node(`file:${p}`, 'file', p.split('/').pop(), p, p, 'python'));
      }
      nodes.push(node(`imp:${i}`, 'import', `pkg${(i + 1) % 40}.m${i}`, `pkg${(i + 1) % 40}.m${i}`, `pkg${i % 40}/m${i}.py`, 'python'));
      changed.push(`pkg${i % 40}/m${i}.py`);
    }
    const inits = Object.keys(files).filter((p) => p.endsWith('__init__.py'));
    const calls = [
      { fn: 'pythonRootFingerprint', ref: null, args: [] },
      { fn: 'pythonReopenScope', ref: null, args: [changed] },
      { fn: 'pythonScriptModuleScope', ref: null, args: [changed] },
      { fn: 'pythonPackageImporters', ref: null, args: [inits] },
    ];
    return { model: base(files, nodes, {}), calls };
  },
};

function referenceTime(model, calls, helpers) {
  const ir = require('../dist/resolution/import-resolver.js');
  const state = { noted: [], trace: null, depth: 0, helpers: {}, recording: false };
  const ctx = referenceContext(model, state, ir);
  // A file's nodes of a name by an index, as the database answers them.
  const named = new Map();
  for (const n of model.nodes) {
    const k = `${n.filePath}\0${n.name}`;
    if (!named.has(k)) named.set(k, []);
    named.get(k).push(n);
  }
  ctx.getNodesInFileNamed = (f, name) => named.get(`${f}\0${name}`) ?? [];
  // A file's text and lines once per file, as the resolver keeps them (and as the kernel's data context does).
  for (const m of ['getFileLines', 'readFile']) {
    const f = ctx[m];
    const memo = new Map();
    ctx[m] = (file) => (memo.has(file) ? memo.get(file) : (memo.set(file, f(file)), memo.get(file)));
  }
  void helpers;
  const t0 = process.hrtime.bigint();
  for (const c of calls) {
    const ref = c.ref ? { ...c.ref } : undefined;
    switch (c.fn) {
      case 'isBoundToOutOfRepoImport': ir.isBoundToOutOfRepoImportReference(ref, ctx, c.args[0]); break;
      case 'importBindingTail': ir.importBindingTailReference(ref, ctx, ctx); break;
      case 'reachesAmbientModule': ir.reachesAmbientModuleReference(ref, c.args[0], c.args[1], ctx); break;
      case 'pythonRootFingerprint': ir.pythonRootFingerprintReference(ctx); break;
      case 'pythonReopenScope': ir.pythonReopenScopeReference(ctx, c.args[0]); break;
      case 'pythonScriptModuleScope': ir.pythonScriptModuleScopeReference(ctx, c.args[0]); break;
      case 'pythonPackageImporters': ir.pythonPackageImportersReference(ctx, c.args[0]); break;
      default: ir[`${c.fn}Reference`](ref, ctx);
    }
  }
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => {
    const i = args.indexOf(name);
    return i < 0 ? dflt : args[i + 1];
  };
  const runs = Number(opt('--runs', '3'));
  const sizes = opt('--sizes', '1000,4000,16000').split(',').map(Number);
  const only = opt('--only', null);
  const skipOver = Number(opt('--skip-ref-over', '20000'));
  process.env.CODEGRAPH_KERNEL_RESOLVE = '0';
  const { getKernel } = require('../dist/extraction/kernel/loader.js');
  const kernel = getKernel();
  for (const [name, make] of Object.entries(SHAPES)) {
    if (only && !name.includes(only)) continue;
    const ref = [];
    const port = [];
    let skip = false;
    for (const n of sizes) {
      const { model, calls, helpers } = make(n);
      const data = JSON.stringify({ ...model, helpers: helpers ? helpers(calls) : {} });
      const text = JSON.stringify(calls);
      let bestRef = Infinity;
      let bestPort = Infinity;
      for (let k = 0; k < runs; k++) {
        if (!skip) bestRef = Math.min(bestRef, referenceTime(JSON.parse(JSON.stringify(model)), calls));
        bestPort = Math.min(bestPort, kernel.debugResolveRestTime(data, text)[0]);
      }
      ref.push(skip ? null : bestRef);
      port.push(bestPort);
      if (!skip && bestRef * 16 > skipOver) skip = true;
    }
    const f = (a) => a.map((x) => (x === null ? 'skipped' : x.toFixed(1))).join(' / ');
    const ratio = (a) => (a[0] && a[a.length - 1] ? (a[a.length - 1] / a[0]).toFixed(1) : '-');
    console.log(`${name.padEnd(40)} ref ${f(ref).padEnd(30)} x${ratio(ref).padEnd(7)} port ${f(port).padEnd(28)} x${ratio(port)}`);
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) await main();
