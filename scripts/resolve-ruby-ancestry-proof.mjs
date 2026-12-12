#!/usr/bin/env node
// Ruby's ancestry (name-matcher.ts: mixinsOf, namespacesNamed, ancestry, methodsOf, classMethodOf) held
// to its port in the native kernel on real Ruby projects, and the growth of the port on four generated
// shapes (docs/design/kernel-resolution.md, "Ruby's ancestry").
//
//   node scripts/resolve-ruby-ancestry-proof.mjs projects [--out <file.json>] [--save <dir>] [--max-namespaces <n>] <project…>
//       Each project is copied and indexed in this process, as scripts/resolve-via-import-harness.mjs
//       does (the route off). Its model: every Ruby node of kind class, module or method, and the text of
//       every .rb file. Asked of the model, in one debug step per call list (the port's memos live for
//       the whole project, as the reference's do):
//         mixinsOf of every namespace;
//         namespacesNamed of every namespace qualified name, and ancestry of each with instance false and
//           true, from absent, the first production file, the first test file and the first spec file (the
//           ones the project has; production = no test/tests or spec/specs folder);
//         methodsOf of every (owner, name) of a method, with the same four froms;
//         classMethodOf of every namespace with every name of the static methods and of the methods of the
//           ClassMethods modules (300 at most: more are sampled with a seeded generator, seed 13), from
//           absent and the first test file. --max-namespaces <n>: a project with more qualified names than n
//           asks this step of a seeded sample of n of them (seed 13); the other steps ask all. The line printed
//           for the project says how many of how many names were asked.
//       Variants, for mixinsOf and ancestry only: the same model with CRLF texts, and the same model
//       without getFileLines. --save <dir> writes the first differing calls of each list, with the model.
//       Exit 1 on any difference.
//   node scripts/resolve-ruby-ancestry-proof.mjs growth [--out <file.json>] [--only <shape,…>] [--smallest <k>]
//       --smallest <k>: only the k smallest sizes of each shape (a smoke run; judged on what runs).
//       Four shapes at three sizes each (classes, chain, includedDo, nested): the reference (a fresh context
//       each reading, refTimed) and the port (time:rubyAncestry), least of three readings each. The reference
//       is not run at a size when the size before took over 30 seconds. Where the reference runs, the answers
//       are compared. Each engine's steps are judged: a step is in proportion when its ratio stays under the
//       size step's ratio to the power of log 6 / log 4 (a step ratio under 6 for a 4x step). Exit 1 on a difference.
// Options: --dist <dist> (default ./dist). Copies of projects are made under the system temporary folder.
import { createRequire } from 'node:module';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { differencesOf, kernelCalls, kernelTime, loadReference, refTimed, rng } from './resolve-ruby-ancestry-lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
let dist = join(here, '..', 'dist');
let out = null;
let save = null;
let only = null;
let smallest = Infinity;
let maxNamespaces = Infinity;
let mode = 'projects';
const rest = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--dist') dist = resolve(args[++i]);
  else if (a === '--out') out = resolve(args[++i]);
  else if (a === '--save') save = resolve(args[++i]);
  else if (a === '--only') only = new Set(args[++i].split(','));
  else if (a === '--smallest') smallest = Number(args[++i]);
  else if (a === '--max-namespaces') maxNamespaces = Number(args[++i]);
  else if (i === 0 && (a === 'projects' || a === 'growth')) mode = a;
  else rest.push(resolve(a));
}

const require = createRequire(import.meta.url);
const { getKernel } = require(join(dist, 'extraction', 'kernel', 'loader.js'));
const kernel = getKernel();
if (!kernel?.debugResolveStep) {
  console.error(`no kernel with debugResolveStep at ${dist} (scripts/build-kernel.sh, then npm run build)`);
  process.exit(2);
}
const R = loadReference();
const fmt = (n) => n.toLocaleString('en-US');
const totals = { projects: 0, calls: 0, differences: 0 };
const rows = [];
const shown = { n: 0 };

function writeOut() {
  if (!out) return;
  writeFileSync(out, JSON.stringify({ mode, node: process.version, v8: process.versions.v8, totals, result: rows }, null, 1));
}

/** Prints a difference (the caller counts it). */
function report(what, detail) {
  if (shown.n++ < 20) console.log(`DIFF ${what} ${JSON.stringify(detail).slice(0, 1500)}`);
}

// ---------------------------------------------------------------- real projects

const SKIP = new Set(['.codegraph', 'node_modules', '.git']);
const ENV = { CODEGRAPH_KERNEL_RESOLVE: '0', CODEGRAPH_NO_PARALLEL_RESOLVE: '1', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1' };

/** A project as data: its Ruby namespaces and methods, and the text of its .rb files (the engine indexes a copy). */
async function modelOf(root) {
  const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
  const { CodeGraph } = require(join(dist, 'index.js'));
  const work = mkdtempSync(join(tmpdir(), 'cg-ruby-ancestry-'));
  const copy = join(work, basename(root));
  let cg = null;
  try {
    cpSync(root, copy, { recursive: true, filter: (src) => !SKIP.has(basename(src)) });
    cg = await CodeGraph.init(copy, { index: true });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  try {
    const ctx = cg.resolver.context;
    const files = [...ctx.getAllFiles()].filter((f) => f.endsWith('.rb')).sort();
    const nodes = [];
    const texts = {};
    for (const f of files) {
      for (const n of ctx.getNodesInFile(f)) {
        if (n.language === 'ruby' && (n.kind === 'class' || n.kind === 'module' || n.kind === 'method') && JSON.stringify(n).isWellFormed()) nodes.push({ ...n });
      }
      const t = ctx.readFile(f);
      if (typeof t === 'string' && t.isWellFormed()) texts[f] = t;
    }
    return { model: { nodes, files: texts }, rbFiles: files.length };
  } finally {
    cg.close();
    rmSync(work, { recursive: true, force: true });
  }
}

/** A seeded partial shuffle: `k` of `list`, sorted. */
function sampleNames(list, k, rand) {
  const xs = [...list];
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(rand() * (xs.length - i));
    [xs[i], xs[j]] = [xs[j], xs[i]];
  }
  return xs.slice(0, k).sort();
}

/** The calls the project is held to, by list. */
function planOf(model) {
  const nodes = model.nodes;
  const namespaces = nodes.filter((n) => n.kind === 'class' || n.kind === 'module');
  const methods = nodes.filter((n) => n.kind === 'method');
  const files = Object.keys(model.files).sort();
  const folders = (f) => f.split('/').slice(0, -1);
  const isTest = (f) => folders(f).some((s) => s === 'test' || s === 'tests');
  const isSpec = (f) => folders(f).some((s) => s === 'spec' || s === 'specs');
  const first = (pred) => files.find(pred) ?? null;
  const production = first((f) => !isTest(f) && !isSpec(f));
  const testFile = first(isTest);
  const specFile = first(isSpec);
  const froms = [null, production, testFile, specFile].filter((f, i) => i === 0 || f !== null);
  const qns = [...new Set(namespaces.map((n) => n.qualifiedName))].sort();
  const ownerOf = (qn) => (qn.includes('::') ? qn.slice(0, qn.lastIndexOf('::')) : '');
  const pairs = new Map();
  for (const m of methods) pairs.set(`${ownerOf(m.qualifiedName)}\0${m.name}`, [ownerOf(m.qualifiedName), m.name]);
  const classMethodModules = new Set(
    namespaces.filter((n) => n.kind === 'module' && (n.qualifiedName === 'ClassMethods' || n.qualifiedName.endsWith('::ClassMethods'))).map((n) => n.qualifiedName),
  );
  const names = new Set();
  for (const m of methods) {
    if (m.isStatic === true) names.add(m.name);
    if (classMethodModules.has(ownerOf(m.qualifiedName))) names.add(m.name);
  }
  const allNames = [...names].sort();
  const nameList = allNames.length > 300 ? sampleNames(allNames, 300, rng(13)) : allNames;
  const mixins = namespaces.map((n) => ['mixinsOf', n.id]);
  const named = qns.map((qn) => ['namespacesNamed', qn]);
  const ancestry = [];
  for (const qn of qns) for (const from of froms) for (const instance of [false, true]) ancestry.push(['ancestry', qn, instance, from]);
  const methodsCalls = [];
  for (const [owner, name] of pairs.values()) for (const from of froms) methodsCalls.push(['methodsOf', owner, name, from]);
  const classFroms = testFile === null ? [null] : [null, testFile];
  const classCalls = [];
  // A project with more qualified names than --max-namespaces asks the class-method step of a seeded sample of them (seed 13).
  const classQns = qns.length > maxNamespaces ? sampleNames(qns, maxNamespaces, rng(13)) : qns;
  for (const qn of classQns) for (const from of classFroms) for (const name of nameList) classCalls.push(['classMethodOf', qn, name, from]);
  return {
    mixins, named, ancestry, methodsCalls, classCalls, classAsked: classQns.length,
    namespaces: namespaces.length, qualifiedNames: qns.length, methods: methods.length, owners: pairs.size,
    names: nameList.length, froms: froms.length, production, testFile, specFile,
  };
}

function countKinds(calls) {
  const c = { mixinsOf: 0, namespacesNamed: 0, ancestry: 0, methodsOf: 0, classMethodOf: 0 };
  for (const call of calls) c[call[0]]++;
  return c;
}

/** Writes the first differences of a list, with the model they were found on, to the save folder. */
function saveDiffs(project, variant, diffs, model) {
  if (!save || diffs.length === 0) return;
  mkdirSync(save, { recursive: true });
  diffs.slice(0, 3).forEach((d, k) => {
    writeFileSync(join(save, `${project}-${variant}-${k}.json`), JSON.stringify({ project, variant, difference: d, model }, null, 1));
  });
}

async function runProject(root) {
  const t0 = Date.now();
  const project = basename(root);
  const { model, rbFiles } = await modelOf(root);
  const p = planOf(model);
  const mainCalls = [...p.mixins, ...p.named, ...p.ancestry, ...p.methodsCalls, ...p.classCalls];
  const variantCalls = [...p.mixins, ...p.ancestry];
  const crlf = { nodes: model.nodes, files: Object.fromEntries(Object.entries(model.files).map(([f, t]) => [f, t.replace(/\r?\n/g, '\r\n')])) };
  const lacking = { ...model, lacks: ['getFileLines'] };
  const row = {
    project, rbFiles, namespaces: p.namespaces, qualifiedNames: p.qualifiedNames, methods: p.methods, owners: p.owners, names: p.names, froms: p.froms,
    classAsked: p.classAsked, testFile: p.testFile, specFile: p.specFile, calls: { total: mainCalls.length, ...countKinds(mainCalls) }, variants: {}, differences: 0,
  };
  const lists = [
    ['main', model, mainCalls],
    ['crlf', crlf, variantCalls],
    ['noGetFileLines', lacking, variantCalls],
  ];
  for (const [variant, m, calls] of lists) {
    const d = differencesOf(R, kernel, m, calls);
    row.variants[variant] = { calls: calls.length, ...countKinds(calls), differences: d.length };
    row.differences += d.length;
    totals.differences += d.length;
    totals.calls += calls.length;
    if (d.length > 0) {
      report(`${project} ${variant}`, d[0]);
      saveDiffs(project, variant, d, m);
    }
  }
  totals.projects++;
  rows.push(row);
  const ms = Date.now() - t0;
  const k = row.calls;
  console.log(
    `${project}: ${fmt(rbFiles)} .rb files, ${fmt(row.namespaces)} namespaces (${fmt(row.qualifiedNames)} names), ${fmt(row.methods)} methods (${fmt(row.owners)} owner-name pairs), ` +
    `${fmt(row.names)} class-method names; calls ${fmt(k.total)} (mixinsOf ${fmt(k.mixinsOf)}, namespacesNamed ${fmt(k.namespacesNamed)}, ancestry ${fmt(k.ancestry)}, ` +
    `methodsOf ${fmt(k.methodsOf)}, classMethodOf ${fmt(k.classMethodOf)}, asked for ${fmt(p.classAsked)} of ${fmt(p.qualifiedNames)} names); CRLF ${fmt(row.variants.crlf.calls)} calls, ${row.variants.crlf.differences} differences; ` +
    `no getFileLines ${fmt(row.variants.noGetFileLines.calls)} calls, ${row.variants.noGetFileLines.differences} differences; ${row.differences} differences (${(ms / 1000).toFixed(1)} s)`,
  );
  writeOut();
}

// ---------------------------------------------------------------- growth

/** A node as the data model writes it. */
function NODE(id, kind, qn, file, startLine, endLine) {
  return { id, kind, name: qn.split('::').pop(), qualifiedName: qn, filePath: file, language: 'ruby', startLine, endLine, startColumn: 0, endColumn: 0, updatedAt: 0 };
}

/** (i) one file of n classes, each `class C<i> < Base` with one `include M` line: mixinsOf of every class. */
function buildClasses(n) {
  const lines = [];
  const nodes = [];
  for (let i = 0; i < n; i++) {
    const s = lines.length + 1;
    lines.push(`class C${i} < Base`, '  include M', 'end');
    nodes.push(NODE(`c${i}`, 'class', `C${i}`, 'lib/many.rb', s, s + 2));
  }
  return { model: { nodes, files: { 'lib/many.rb': `${lines.join('\n')}\n` } }, calls: nodes.map((x) => ['mixinsOf', x.id]) };
}

/** (ii) a chain of n modules, each including the next: ancestry of the first, asked 2,000 times, from 2,000 files of spec/. */
function buildChain(n) {
  const lines = [];
  const nodes = [];
  for (let i = 0; i < n; i++) {
    const s = lines.length + 1;
    lines.push(`module M${i}`);
    if (i + 1 < n) lines.push(`  include M${i + 1}`);
    lines.push('end');
    nodes.push(NODE(`m${i}`, 'module', `M${i}`, 'lib/chain.rb', s, lines.length));
  }
  const files = { 'lib/chain.rb': `${lines.join('\n')}\n` };
  const calls = [];
  for (let k = 0; k < 2000; k++) {
    const f = `spec/f${k}_spec.rb`;
    files[f] = '# spec\n';
    calls.push(['ancestry', 'M0', true, f]);
  }
  return { model: { nodes, files }, calls };
}

/** (iii) one class of n lines that are all `included do`, with no end: mixinsOf. */
function buildIncludedDo(n) {
  const lines = ['class K'];
  for (let i = 0; i < n; i++) lines.push('  included do');
  lines.push('end');
  return { model: { nodes: [NODE('k', 'class', 'K', 'lib/k.rb', 1, lines.length)], files: { 'lib/k.rb': `${lines.join('\n')}\n` } }, calls: [['mixinsOf', 'k']] };
}

/** (iv) one module of n nested classes of five lines each, the module's own include on its last line: mixinsOf of the module and of each class. */
function buildNested(n) {
  const lines = ['module Outer'];
  const nodes = [];
  for (let i = 0; i < n; i++) {
    const s = lines.length + 1;
    lines.push(`  class N${i}`, '    include M', '    def m', '    end', '  end');
    nodes.push(NODE(`n${i}`, 'class', `Outer::N${i}`, 'lib/outer.rb', s, s + 4));
  }
  lines.push('  include Top', 'end');
  nodes.unshift(NODE('outer', 'module', 'Outer', 'lib/outer.rb', 1, lines.length));
  return { model: { nodes, files: { 'lib/outer.rb': `${lines.join('\n')}\n` } }, calls: nodes.map((x) => ['mixinsOf', x.id]) };
}

const SHAPES = [
  { shape: 'classes', sizes: [500, 2000, 8000], build: buildClasses },
  { shape: 'chain', sizes: [50, 100, 200], build: buildChain },
  { shape: 'includedDo', sizes: [500, 2000, 8000], build: buildIncludedDo },
  { shape: 'nested', sizes: [500, 2000, 8000], build: buildNested },
];

const LIMIT_EXPONENT = Math.log(6) / Math.log(4);

/** The steps of one engine's column: each is in proportion when its ratio is under the size step's ratio to LIMIT_EXPONENT. */
function judge(cells, key) {
  const steps = [];
  for (let k = 1; k < cells.length; k++) {
    const a = cells[k - 1][key];
    const b = cells[k][key];
    if (a === null || b === null) {
      steps.push({ from: cells[k - 1].n, to: cells[k].n, skipped: true });
      continue;
    }
    const sizeRatio = cells[k].n / cells[k - 1].n;
    const ratio = b / a;
    const inProportion = ratio < sizeRatio ** LIMIT_EXPONENT;
    steps.push({ from: cells[k - 1].n, to: cells[k].n, ms: [a, b], sizeRatio, ratio, inProportion });
  }
  const faster = steps.filter((s) => s.inProportion === false);
  return { steps, verdict: faster.length === 0 ? 'in proportion' : `faster than the input at ${faster.map((s) => `${s.from}->${s.to} (step ratio ${s.ratio.toFixed(1)} for ${s.sizeRatio}x)`).join(', ')}` };
}

function growth() {
  const shapes = [];
  let diffs = 0;
  for (const { shape, sizes, build } of SHAPES) {
    if (only && !only.has(shape)) continue;
    const cells = [];
    let refSkip = false;
    for (const n of sizes.slice(0, smallest)) {
      const { model, calls } = build(n);
      const portReadings = [];
      for (let k = 0; k < 3; k++) portReadings.push(kernelTime(kernel, model, calls));
      let ref = null;
      let refReadings = null;
      let equal = null;
      if (!refSkip) {
        refReadings = [];
        let answers = null;
        for (let k = 0; k < 3; k++) {
          const t = refTimed(R, model, calls);
          refReadings.push(t.ms);
          answers ??= t.answers;
        }
        ref = Math.min(...refReadings);
        if (ref > 30000) refSkip = true;
        const got = kernelCalls(kernel, model, calls);
        equal = JSON.stringify(answers) === JSON.stringify(got);
        if (!equal) {
          diffs++;
          totals.differences++;
          report(`growth ${shape} ${n}`, { calls: calls.length });
        }
      }
      cells.push({
        n, calls: calls.length, ref, port: Math.min(...portReadings),
        refReadings: refReadings && refReadings.map((x) => Number(x.toFixed(2))),
        portReadings: portReadings.map((x) => Number(x.toFixed(3))),
        answersEqual: equal,
      });
      const c = cells[cells.length - 1];
      console.log(`${shape} n=${n} calls=${calls.length}: reference ${c.ref === null ? 'not run' : `${c.ref.toFixed(1)} ms`}, port ${c.port.toFixed(2)} ms, answers equal ${equal === null ? 'not checked' : equal}`);
    }
    const judgedRef = judge(cells, 'ref');
    const judgedPort = judge(cells, 'port');
    shapes.push({ shape, cells, reference: judgedRef, port: judgedPort });
    console.log(`${shape}: reference ${judgedRef.verdict}; port ${judgedPort.verdict}`);
    for (const s of judgedPort.steps) if (!s.skipped) console.log(`  port ${s.from}->${s.to}: ${s.ms[0].toFixed(2)} -> ${s.ms[1].toFixed(2)} ms, step ratio ${s.ratio.toFixed(2)} for ${s.sizeRatio}x`);
    for (const s of judgedRef.steps) if (!s.skipped) console.log(`  reference ${s.from}->${s.to}: ${s.ms[0].toFixed(1)} -> ${s.ms[1].toFixed(1)} ms, step ratio ${s.ratio.toFixed(2)} for ${s.sizeRatio}x`);
  }
  return shapes;
}

// ---------------------------------------------------------------- main

const t0 = Date.now();
if (mode === 'projects') {
  for (const root of rest) {
    if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`no project at ${root}`);
    await runProject(root);
  }
} else {
  rows.push(...growth());
}
const summary = { mode, node: process.version, v8: process.versions.v8, seconds: Math.round((Date.now() - t0) / 1000), totals, result: rows };
console.log(JSON.stringify({ mode, totals, seconds: summary.seconds }));
writeOut();
console.log(totals.differences === 0 ? 'RUBY ANCESTRY: no difference' : 'RUBY ANCESTRY: DIFFERENCES');
process.exit(totals.differences > 0 ? 1 : 0);
