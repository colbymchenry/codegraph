#!/usr/bin/env node
// The name matcher's shared predicates, second half, held to its port in the native kernel
// (scripts/resolve-name-matcher-core-b-lib.mjs, codegraph-kernel/src/resolve/nm_core_b.rs).
//
//   node scripts/resolve-name-matcher-core-b-proof.mjs written                  the hand-written cases of every unit
//   node scripts/resolve-name-matcher-core-b-proof.mjs generated [<count>] [<seed>]   the seeded cases (default 3000 a unit)
//   node scripts/resolve-name-matcher-core-b-proof.mjs counts                   the reference's answers per unit, by name (no kernel)
// Options: --dist <dist> (default ./dist). Exit 1 on any difference. One line a unit; a difference is printed
// with the case (the first three of a unit).
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UNITS, answerCase, loadReference } from './resolve-name-matcher-core-b-lib.mjs';
import { generatedCases } from './resolve-name-matcher-core-b-cases.mjs';
import { WRITTEN } from './resolve-name-matcher-core-b-written.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const ts = require('typescript');
const argv = process.argv.slice(2);
let dist = join(here, '..', 'dist');
const rest = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--dist') dist = resolve(argv[++i]);
  else rest.push(argv[i]);
}
const mode = rest[0] ?? 'written';
const count = Number(rest[1] ?? 3000);
const seed = Number(rest[2] ?? 20261211);

const { dataContext } = await import('./kernel-resolve-cases.mjs');
const REF = loadReference({ typescript: ts, repo: join(here, '..') });

if (mode === 'counts') {
  for (const u of UNITS) console.log(`${u}: ${typeof REF[u]}`);
  process.exit(0);
}

const { getKernel } = require(join(dist, 'extraction', 'kernel', 'loader.js'));
const kernel = getKernel();
if (!kernel?.debugResolveStep) {
  console.error(`no kernel with debugResolveStep at ${dist} (scripts/build-kernel.sh, then npm run build)`);
  process.exit(2);
}

// ---------------------------------------------------------------------------
// Growth: each unit that reads a file's text or a list that grows with the project, one case on a file of
// N lines (and N/4 nodes of it), timed as the kernel's `time:` form (median of five), each step under 8
// times the last and under 3 seconds at every size.
const GROWTH_SIZES = [500, 2000, 8000, 32000, 128000];
const LINE_SHAPES = ['const x = foo.bar(1)', 'this.open()', 'window.then(map)', 'self.render(a)', '  return a.and(b)', 'x = { load() {}, get: () => 1 }', 'Dim a As New Point(4, 285)', '$this->open();', 'import os, sys', '//go:build linux', 'public static int Len(this string s) {', 'self.services.store.put(x)'];
function bigProject(n, file, language) {
  const lines = [];
  for (let i = 0; i < n; i++) lines.push(`${LINE_SHAPES[i % LINE_SHAPES.length]} // ${i}`);
  const nodes = [];
  for (let i = 0; i < Math.floor(n / 4); i++) {
    const start = 4 * i + 1;
    nodes.push({ id: `g${i}`, kind: i % 3 === 0 ? 'class' : 'method', name: `m${i % 97}`, qualifiedName: `C${Math.floor(i / 8)}::m${i % 97}`, filePath: file, language, startLine: start, endLine: start + 2, startColumn: 0, endColumn: 0 });
  }
  return { files: { [file]: lines.join('\n') }, nodes, lang: language };
}
const GROWTH_UNITS = {
  isDartChainLink: ['lib/a.dart', 'dart', (p, n) => ({ ref: { fromNodeId: 'g0', referenceName: 'family', referenceKind: 'calls', line: n - 3, column: 2, filePath: 'lib/a.dart', language: 'dart' } })],
  isDartUnnamedExtensionMember: ['lib/a.dart', 'dart', (p, n) => ({ node: { ...p.nodes[1], language: 'dart', kind: 'method', qualifiedName: 'C0::m1', startLine: n / 2, endLine: n / 2 + 1, filePath: 'lib/a.dart' } })],
  hasNoReceiverOnLine: ['x.vb', 'vbnet', (p, n) => ({ ref: { fromNodeId: '', referenceName: 'open', referenceKind: 'calls', line: n - 1, column: 0, filePath: 'x.vb', language: 'vbnet' } })],
  isVbScopedCall: ['x.vb', 'vbnet', (p, n) => ({ ref: { fromNodeId: '', referenceName: 'Point', referenceKind: 'calls', line: n - 2, column: 4, filePath: 'x.vb', language: 'vbnet' }, text: null })],
  isPythonImportStatementModule: ['q.py', 'python', (p, n) => ({ ref: { fromNodeId: '', referenceName: 'os', referenceKind: 'imports', line: n - 1, column: 7, filePath: 'q.py', language: 'python' } })],
  isReceiverLessSolidityCall: ['c.sol', 'solidity', (p, n) => ({ ref: { fromNodeId: '', referenceName: 'open', referenceKind: 'calls', line: n - 1, column: 0, filePath: 'c.sol', language: 'solidity' } })],
  phpSelfReceiver: ['e.php', 'php', (p, n) => ({ ref: { fromNodeId: '', referenceName: 'open', referenceKind: 'calls', line: n - 1, column: 0, filePath: 'e.php', language: 'php' } })],
  isUnnamedTestDouble: ['f.dart', 'dart', (p, n) => ({ node: { ...p.nodes[0], language: 'dart', kind: 'method', qualifiedName: 'FakeX::open', filePath: 'f.dart' }, text: 'x', ref: { fromNodeId: '', referenceName: 'open', referenceKind: 'calls', line: 1, column: 0, filePath: 'f.dart', language: 'dart' } })],
  enclosingScopeStartLine: ['h.ts', 'typescript', (p, n) => ({ ref: { fromNodeId: '', referenceName: 'b', referenceKind: 'calls', line: n - 1, column: 0, filePath: 'h.ts', language: 'typescript' } })],
  latestAround: ['h.ts', 'typescript', (p) => ({ nodes: p.nodes })],
  withoutImportNodes: ['h.ts', 'typescript', (p) => ({ nodes: p.nodes })],
  callableNodes: ['h.ts', 'typescript', (p) => ({ nodes: p.nodes })],
  rubyMethodsOfKindFirst: ['h.rb', 'ruby', (p) => ({ nodes: p.nodes.map((x) => ({ ...x, language: 'ruby', isStatic: x.id.length % 2 === 0 })), text: 'class' })],
  closestCopy: ['h.ts', 'typescript', (p) => ({ ref: { fromNodeId: '', referenceName: 'm1', referenceKind: 'calls', line: 1, column: 0, filePath: 'h.ts', language: 'typescript' }, nodes: p.nodes.filter((x) => x.name === 'm1').map((x) => ({ ...x, qualifiedName: 'C::m1', kind: 'method', filePath: 'deep/h.ts' })) })],
  isDecisiveSameFileMatch: ['h.ts', 'typescript', (p, n) => ({ node: { ...p.nodes[0], filePath: 'h.ts', qualifiedName: 'C0::m0', kind: 'method' }, ref: { fromNodeId: 'zz', referenceName: 'm0', referenceKind: 'calls', line: n - 1, column: 0, filePath: 'h.ts', language: 'typescript' }, nodes: [{ ...p.nodes[0], filePath: 'h.ts', qualifiedName: 'C0::m0', kind: 'method' }] })],
  literalPlaceOf: ['x.js', 'javascript', (p, n) => ({ node: { ...p.nodes[1], language: 'javascript', kind: 'function', qualifiedName: 'C0::m1', filePath: 'x.js', startLine: 2, endLine: 3 } })],
  cppSpecializationPool: ['r.cc', 'cpp', (p, n) => ({ ref: { fromNodeId: '', referenceName: 'num', referenceKind: 'calls', line: n - 1, column: 0, filePath: 'r.cc', language: 'cpp' }, nodes: [] })],
  preferGoBuildTwin: ['u_linux.go', 'go', (p, n) => ({ ref: { fromNodeId: '', referenceName: 'x', referenceKind: 'calls', line: n - 1, column: 0, filePath: 'use.go', language: 'go' }, text: 'nx' })],
  isForeignReceiverSelfLoop: ['a.cs', 'csharp', (p, n) => ({ node: { ...p.nodes[0], filePath: 'a.cs', language: 'csharp', kind: 'method', name: 'Len', qualifiedName: 'Len', startLine: 1, endLine: 2 }, text: 'e', ref: { fromNodeId: p.nodes[0].id, referenceName: 'Len', referenceKind: 'calls', line: n - 1, column: 30, filePath: 'a.cs', language: 'csharp' } })],
};
async function growth() {
  let failed = 0;
  for (const [unit, [file, language, build]] of Object.entries(GROWTH_UNITS)) {
    const times = [];
    for (const n of GROWTH_SIZES) {
      const p = bigProject(n, file, language);
      const c = { data: { files: p.files, nodes: p.nodes }, ...build(p, n) };
      if (c.nodes && !c.nodes.length) c.nodes = p.nodes;
      const input = JSON.stringify(JSON.stringify(c));
      const samples = [];
      for (let k = 0; k < 5; k++) samples.push(Number(kernel.debugResolveStep('time:nmCoreB', input, unit)));
      samples.sort((a, b) => a - b);
      times.push(samples[2]);
    }
    const steps = times.slice(1).map((t, i) => t / Math.max(times[i], 1e-9));
    const bad = times.some((t) => t > 3000) || steps.some((r) => r > 8);
    if (bad) failed++;
    console.log(`${unit}: ms ${times.map((t) => t.toFixed(2)).join(' / ')}  steps ${steps.map((r) => r.toFixed(2)).join(' / ')}${bad ? '  FAIL' : ''}`);
  }
  process.exit(failed ? 1 : 0);
}

const cases = (unit) => (mode === 'written' ? WRITTEN[unit] ?? [] : generatedCases(unit, seed + UNITS.indexOf(unit) * 7919, count));

if (mode === 'growth') await growth();
let failed = 0;
const totals = { units: 0, cases: 0, differences: 0 };
for (const unit of UNITS) {
  const list = cases(unit);
  const tsAnswers = list.map((c) => answerCase(REF, unit, c, dataContext));
  const input = JSON.stringify(list.map((c) => JSON.stringify(c)));
  let rust;
  try {
    rust = JSON.parse(kernel.debugResolveStep('json:nmCoreB', input, unit));
  } catch (e) {
    console.log(`${unit}: ERROR ${String(e).slice(0, 300)}`);
    failed++;
    continue;
  }
  const diffs = [];
  for (let i = 0; i < list.length; i++) {
    const a = JSON.stringify(JSON.parse(tsAnswers[i]));
    const b = JSON.stringify(rust[i]);
    if (a !== b) diffs.push({ i, ts: tsAnswers[i], rust: JSON.stringify(rust[i]) });
  }
  totals.units++;
  totals.cases += list.length;
  totals.differences += diffs.length;
  const trues = tsAnswers.filter((a) => a === 'true').length;
  console.log(`${unit}: ${list.length} cases, ${diffs.length} differences, ${trues} true`);
  for (const d of diffs.slice(0, 3)) console.log(`  case ${d.i}: ts=${d.ts} rust=${d.rust} input=${JSON.stringify(list[d.i]).slice(0, 400)}`);
  if (diffs.length) failed++;
}
console.log(`units ${totals.units}, cases ${totals.cases}, differences ${totals.differences}`);
process.exit(failed ? 1 : 0);
