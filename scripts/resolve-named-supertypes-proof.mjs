#!/usr/bin/env node
// The supertypes a type's declarations name, asked by the type's name (name-matcher.ts: dartHeadOf,
// dartSupertypesOf, swiftHeadOf, swiftDeclOf, objcSupertypesOf, scalaSupertypesOf) held to their port in the
// native kernel on real projects, and the growth of the port on three generated shapes
// (docs/design/kernel-resolution.md, "The supertypes a type's declarations name").
//
//   node scripts/resolve-named-supertypes-proof.mjs projects [--out <file.json>] [--max-files <n>] <project…>
//       Each project is copied and indexed in this process (the route off), as the Ruby proof does. Its model:
//         every Dart, Swift, Objective-C and Scala node, and the text of every file of those languages
//         (.dart; .swift; .h, .m, .mm; .scala, .sc). Nodes whose text is not well-formed UTF-16 are left out (the
//         data model carries UTF-8). --max-files <n>: a project with more files of those languages keeps the
//         first n (sorted), and the nodes in them.
//       Asked of the model, in one debug step per call list:
//         dartHead of every Dart node of a type kind (class, interface, enum, struct, trait), swiftHead of every
//           Swift node of a type kind (class, struct, enum, interface);
//         dartSupers of every name a Dart node carries, swiftDecl of every Swift name, objcSupers of every
//           Objective-C name, scalaSupers of every Scala name.
//       Variants: the same calls on the model with CRLF texts, and on the model without getFileLines.
//       Exit 1 on any difference. The first ten differences are printed with their input.
//   node scripts/resolve-named-supertypes-proof.mjs growth [--out <file.json>] [--sizes <n,…>]
//       Four languages, three shapes (lib growthCase): 'one' (one-line declarations of different names, each
//       asked), 'same' (one name in n files, asked), 'head' (one declaration whose head is n lines, its name
//       asked 2,000 times). Each size: the port (time:namedSupertypes, least of three) and the reference
//       (timedRefCalls, least of three; not run at a size when the size before took over 30 seconds).
//       Where the reference runs, the answers are compared. A port step is in proportion when its ratio is
//       under 8 for a 4x size step (the bound of the growth tests). Exit 1 on a difference.
// Options: --dist <dist> (default ./dist). Copies of projects are made under the system temporary folder.
import { createRequire } from 'node:module';
import { cpSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { growthCase, kernelCalls, kernelTime, loadReference, refCalls, rng, timedRefCalls } from './resolve-named-supertypes-lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
let dist = join(here, '..', 'dist');
let out = null;
let maxFiles = Infinity;
let sizes = [500, 2000, 8000];
let mode = 'projects';
const rest = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--dist') dist = resolve(args[++i]);
  else if (a === '--out') out = resolve(args[++i]);
  else if (a === '--max-files') maxFiles = Number(args[++i]);
  else if (a === '--sizes') sizes = args[++i].split(',').map(Number);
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
const LANGS = ['dart', 'swift', 'objc', 'scala'];
const EXTS = { dart: ['.dart'], swift: ['.swift'], objc: ['.h', '.m', '.mm'], scala: ['.scala', '.sc'] };
const DART_TYPE = new Set(['class', 'interface', 'enum', 'struct', 'trait']);
const SWIFT_TYPE = new Set(['class', 'struct', 'enum', 'interface']);
const totals = { projects: 0, calls: 0, differences: 0, perLanguage: Object.fromEntries(LANGS.map((l) => [l, { projects: 0, calls: 0, differences: 0 }])) };
const rows = [];
let shown = 0;
const SKIP = new Set(['.codegraph', 'node_modules', '.git']);
const ENV = { CODEGRAPH_KERNEL_RESOLVE: '0', CODEGRAPH_NO_PARALLEL_RESOLVE: '1', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1' };

function writeOut() {
  if (!out) return;
  writeFileSync(out, JSON.stringify({ mode, node: process.version, v8: process.versions.v8, totals, result: rows }, null, 1));
}

/** The debug step's answers to `calls` on `model`, and the first differing calls (the caller counts them). */
function differencesOf(model, calls) {
  const want = refCalls(R, model, calls);
  const got = kernelCalls(kernel, model, calls);
  const out = [];
  if (want.length !== got.length) out.push({ i: -1, why: `${want.length} answers for the reference, ${got.length} for the port` });
  for (let i = 0; i < Math.min(want.length, got.length); i++) {
    if (JSON.stringify(want[i]) !== JSON.stringify(got[i])) out.push({ i, call: calls[i], want: want[i], got: got[i] });
  }
  return out;
}

function report(project, variant, d) {
  if (shown++ < 10) console.log(`DIFF ${project} ${variant} ${JSON.stringify(d).slice(0, 1500)}`);
}

// ---------------------------------------------------------------- real projects

/** A project as data: its Dart, Swift, Objective-C and Scala nodes and the texts of their files (the engine indexes a copy). */
async function modelOf(root) {
  const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
  const { CodeGraph } = require(join(dist, 'index.js'));
  const work = mkdtempSync(join(tmpdir(), 'cg-named-supertypes-'));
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
    const exts = new Set(Object.values(EXTS).flat());
    let files = [...ctx.getAllFiles()].filter((f) => exts.has(extname(f))).sort();
    const allFiles = files.length;
    if (files.length > maxFiles) files = files.slice(0, maxFiles);
    const nodes = [];
    const texts = {};
    for (const f of files) {
      for (const n of ctx.getNodesInFile(f)) {
        if (LANGS.includes(n.language) && JSON.stringify(n).isWellFormed()) nodes.push({ ...n });
      }
      const t = ctx.readFile(f);
      if (typeof t === 'string' && t.isWellFormed()) texts[f] = t;
    }
    return { model: { nodes, files: texts }, files: Object.keys(texts).length, allFiles };
  } finally {
    cg.close();
    rmSync(work, { recursive: true, force: true });
  }
}

/** The calls a project is held to: each type node's head, and each name a node of each language carries. */
function planOf(model) {
  const heads = [];
  const byLang = Object.fromEntries(LANGS.map((l) => [l, 0]));
  for (const n of model.nodes) byLang[n.language]++;
  for (const n of model.nodes) {
    if (n.language === 'dart' && DART_TYPE.has(n.kind)) heads.push(['dartHead', n.id]);
    if (n.language === 'swift' && SWIFT_TYPE.has(n.kind)) heads.push(['swiftHead', n.id]);
  }
  const ask = { dart: 'dartSupers', swift: 'swiftDecl', objc: 'objcSupers', scala: 'scalaSupers' };
  const seen = new Set();
  const named = [];
  for (const n of model.nodes) {
    const key = `${n.language}\0${n.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    named.push([ask[n.language], n.name]);
  }
  const calls = [...heads, ...named];
  const counts = {};
  for (const c of calls) counts[c[0]] = (counts[c[0]] ?? 0) + 1;
  return { calls, counts, names: seen.size, byLang };
}

/** The language a call is about. */
function langOfCall(call) {
  if (call[0] === 'dartHead' || call[0] === 'dartSupers') return 'dart';
  if (call[0] === 'swiftHead' || call[0] === 'swiftDecl') return 'swift';
  if (call[0] === 'objcSupers') return 'objc';
  return 'scala';
}

/** The model with CRLF texts. */
function crlfOf(model) {
  return { nodes: model.nodes, files: Object.fromEntries(Object.entries(model.files).map(([f, t]) => [f, t.replace(/\r?\n/g, '\r\n')])) };
}

async function runProject(root) {
  const t0 = Date.now();
  const project = basename(root);
  const { model, files, allFiles } = await modelOf(root);
  const plan = planOf(model);
  const row = {
    project, files, allFiles, nodes: model.nodes.length, byLanguage: plan.byLang, names: plan.names, calls: { total: plan.calls.length, ...plan.counts },
    variants: {}, differences: 0,
  };
  const lists = [
    ['main', model, plan.calls],
    ['crlf', crlfOf(model), plan.calls],
    ['noGetFileLines', { ...model, lacks: ['getFileLines'] }, plan.calls],
  ];
  for (const [variant, m, calls] of lists) {
    const d = differencesOf(m, calls);
    row.variants[variant] = { calls: calls.length, differences: d.length };
    row.differences += d.length;
    totals.differences += d.length;
    totals.calls += calls.length;
    for (const x of d) if (x.call) totals.perLanguage[langOfCall(x.call)].differences++;
    for (const c of calls) totals.perLanguage[langOfCall(c)].calls++;
    if (d.length > 0) report(project, variant, d[0]);
  }
  for (const l of LANGS) if (plan.byLang[l] > 0) totals.perLanguage[l].projects++;
  totals.projects++;
  rows.push(row);
  const ms = Date.now() - t0;
  console.log(
    `${project}: ${fmt(files)} files${allFiles > files ? ` of ${fmt(allFiles)}` : ''}, nodes dart ${plan.byLang.dart} swift ${plan.byLang.swift} objc ${plan.byLang.objc} scala ${plan.byLang.scala}; ` +
    `names ${fmt(plan.names)}; calls ${fmt(row.calls.total)} (dartHead ${plan.counts.dartHead ?? 0}, swiftHead ${plan.counts.swiftHead ?? 0}, dartSupers ${plan.counts.dartSupers ?? 0}, ` +
    `swiftDecl ${plan.counts.swiftDecl ?? 0}, objcSupers ${plan.counts.objcSupers ?? 0}, scalaSupers ${plan.counts.scalaSupers ?? 0}); ` +
    `CRLF ${fmt(row.variants.crlf.calls)} calls, ${row.variants.crlf.differences} differences; no getFileLines ${fmt(row.variants.noGetFileLines.calls)} calls, ` +
    `${row.variants.noGetFileLines.differences} differences; ${row.differences} differences (${(ms / 1000).toFixed(1)} s)`,
  );
  writeOut();
}

// ---------------------------------------------------------------- growth

/** The bound of the growth tests: a port step under eight for a 4x size step. */
const BOUND = 8;

function judge(cells, key) {
  const steps = [];
  for (let k = 1; k < cells.length; k++) {
    const a = cells[k - 1][key];
    const b = cells[k][key];
    if (a === null || b === null) {
      steps.push({ from: cells[k - 1].n, to: cells[k].n, skipped: true });
      continue;
    }
    const ratio = b / a;
    steps.push({ from: cells[k - 1].n, to: cells[k].n, ms: [a, b], ratio, inProportion: ratio < BOUND });
  }
  return steps;
}

function growth() {
  const shapes = [];
  const shapeNames = ['one', 'same', 'head'];
  let diffs = 0;
  for (const lang of LANGS) {
    for (const shape of shapeNames) {
      const cells = [];
      let refSkip = false;
      for (const n of sizes) {
        const { model, calls } = growthCase(lang, shape, n);
        const portReadings = [];
        for (let k = 0; k < 3; k++) portReadings.push(kernelTime(kernel, model, calls));
        let ref = null;
        let refReadings = null;
        let equal = null;
        if (!refSkip) {
          refReadings = [];
          let answers = null;
          for (let k = 0; k < 3; k++) {
            const t = timedRefCalls(R, model, calls);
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
            report(`growth ${lang} ${shape}`, n, 'answers');
          }
        }
        cells.push({ n, calls: calls.length, ref, port: Math.min(...portReadings), portReadings, refReadings, answersEqual: equal });
        console.log(`${lang} ${shape} n=${n} calls=${calls.length}: reference ${ref === null ? 'not run' : `${ref.toFixed(1)} ms`}, port ${Math.min(...portReadings).toFixed(2)} ms, answers equal ${equal === null ? 'not checked' : equal}`);
      }
      const port = judge(cells, 'port');
      const reference = judge(cells, 'ref');
      shapes.push({ lang, shape, cells, port, reference });
      console.log(`${lang} ${shape}: port steps ${port.map((s) => (s.skipped ? 'skipped' : `${s.from}->${s.to} ratio ${s.ratio.toFixed(2)}`)).join(', ')}`);
      console.log(`${lang} ${shape}: reference steps ${reference.map((s) => (s.skipped ? 'skipped' : `${s.from}->${s.to} ratio ${s.ratio.toFixed(2)}`)).join(', ')}`);
    }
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
console.log(JSON.stringify({ mode, totals: { projects: totals.projects, calls: totals.calls, differences: totals.differences }, seconds: Math.round((Date.now() - t0) / 1000) }));
writeOut();
console.log(totals.differences === 0 ? 'NAMED SUPERTYPES: no difference' : 'NAMED SUPERTYPES: DIFFERENCES');
process.exit(totals.differences > 0 ? 1 : 0);
