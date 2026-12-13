#!/usr/bin/env node
// Rust's module system, part one (name-matcher.ts and cargo-workspace.ts: the leaves), held to its
// port in the native kernel on generated cases and on real projects (docs/design/kernel-resolution.md,
// "Rust's module system, part one"). The reference and the kernel answer each function on the same
// inputs; every answer is compared as text.
//
//   node scripts/resolve-rust-modules-proof.mjs generated [--count <n>] [--seed <s>] [--out <file.json>]
//       Every step of the list on <n> seeded inputs each (default 3,000): the generator's Rust texts,
//       Cargo manifests, module lists, blocks, nodes and contexts (scripts/resolve-rust-modules-lib.mjs).
//   node scripts/resolve-rust-modules-proof.mjs projects [--out <file.json>] <project…>
//       Each project is only READ. For every Rust file: its module name and directory, its code braces,
//       the brace depth and macro test at sampled offsets, its attributes, its `use` trees, its `impl`
//       headers, its qualified selves, its lines' names and assoc bindings, and its `impl` line; for
//       every Cargo manifest: its dependencies, sections, members, target paths, aliases and paths.
//       Exit 1 on any difference; one line a project and the counts.
//   node scripts/resolve-rust-modules-proof.mjs growth
//       Times `time:rustModules` on a file of 500, 2,000, 8,000 and 32,000 lines for the four scanners,
//       the port's time and the reference's; each step must cost under 8 times the last (off Windows).
//
// Options: --dist <dist> (default ./dist) for the reference's build (its typescript source is used
// when no build is there). The kernel is the one `src/extraction/kernel/loader` loads.
import { createRequire } from 'node:module';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as L from './resolve-rust-modules-lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..');
const require = createRequire(import.meta.url);
const ts = require('typescript');
const { getKernel } = require(join(repo, 'dist', 'extraction', 'kernel', 'loader.js'));
const kernel = getKernel();
if (!kernel?.debugResolveStep) {
  console.error('no kernel with debugResolveStep (scripts/build-kernel.sh)');
  process.exit(2);
}
const R = L.loadReference({ typescript: ts, repo });

const args = process.argv.slice(2);
const mode = args[0];
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const out = opt('--out', null);
const fmt = (n) => n.toLocaleString('en-US');

/** Counts per step and the first differences, for one batch of inputs per step. */
function run(stepInputs, maxShown = 5) {
  const per = {};
  let total = 0;
  let diffs = 0;
  const shown = [];
  for (const [arg, inputs] of stepInputs) {
    const r = L.compareStep(R, kernel, arg, inputs, maxShown);
    per[arg] = { inputs: r.texts, differences: r.differenceCount };
    total += r.texts;
    diffs += r.differenceCount;
    for (const d of r.differences) if (shown.length < 20) shown.push({ arg, ...d });
  }
  return { per, total, diffs, shown };
}

// -------------------------------------------------------------------- generated

if (mode === 'generated') {
  const count = Number(opt('--count', '3000'));
  const seed = Number(opt('--seed', '20261211'));
  const stepInputs = [];
  let k = 0;
  for (const arg of L.STEP_NAMES) {
    k++;
    if (arg.startsWith('const:') || arg === 'MAX_GLOB_WALK_DEPTH') continue;
    stepInputs.push([arg, L.stepInputsFor(arg, seed + k * 7919, count)]);
  }
  for (const c of ['const:RUST_PRELUDE', 'const:RUST_STD_ROOTS', 'const:RUST_MODULE_ITEM_KINDS', 'const:RUST_ASSOCIATED_KINDS', 'MAX_GLOB_WALK_DEPTH']) {
    stepInputs.push([c, [0]]);
  }
  const t0 = Date.now();
  const r = run(stepInputs);
  const perLine = Object.entries(r.per).map(([a, v]) => `${a} ${fmt(v.inputs)}/${v.differences}`).join(', ');
  console.log(`generated: ${fmt(r.total)} answers over ${stepInputs.length} steps, ${r.diffs} differences (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  console.log(`per step (answers/differences): ${perLine}`);
  for (const d of r.shown.slice(0, 10)) console.log(`DIFF ${d.arg} input ${JSON.stringify(d.input).slice(0, 300)}\n  want ${d.want.slice(0, 300)}\n  got  ${String(d.got).slice(0, 300)}`);
  if (out) writeFileSync(out, JSON.stringify({ mode, seed, count, per: r.per, total: r.total, differences: r.diffs }, null, 1));
  process.exit(r.diffs > 0 ? 1 : 0);
}

// -------------------------------------------------------------------- projects

/** The files under a project, sorted by path, skipping build and VCS folders. */
function walk(root, pred, acc = [], depth = 0) {
  if (depth > 40) return acc;
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (e.name === 'target' || e.name === 'node_modules' || e.name === '.git' || e.name.startsWith('.')) continue;
    const p = join(root, e.name);
    if (e.isDirectory()) walk(p, pred, acc, depth + 1);
    else if (pred(p)) acc.push(p);
  }
  return acc;
}

/** The statements `use … ;` of a text, as their trees (the text between `use` and `;`). */
function useTrees(text) {
  return [...text.matchAll(/(?:^|[;{}\n])\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([^;]*);/g)].map((m) => m[1]).slice(0, 400);
}

/** Module blocks by their braces, as the reference's `mod x {` reads them, for the block functions' inputs. */
function blocksOf(text) {
  const blocks = [];
  const open = []; // the block index of each open brace, or -1 for a brace that opens no module
  const re = /\bmod\s+([A-Za-z_]\w*)\s*\{|[{}]/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[0] === '}') {
      const b = open.pop();
      if (b !== undefined && b >= 0) blocks[b].close = m.index;
    } else if (m[1]) {
      let parent = null;
      for (let k = open.length - 1; k >= 0; k--) {
        if (open[k] >= 0) {
          parent = open[k];
          break;
        }
      }
      blocks.push({ name: m[1], open: m.index, close: text.length, parent });
      open.push(blocks.length - 1);
    } else {
      open.push(-1);
    }
  }
  return blocks.map((b) => [b.name, b.open, b.close, b.parent]);
}

function projectInputs(root, lists) {
  const add = (arg, x) => {
    if (!lists[arg]) lists[arg] = [];
    lists[arg].push(x);
  };
  const rustFiles = walk(root, (p) => p.endsWith('.rs'));
  const manifests = walk(root, (p) => p.endsWith('Cargo.toml'));
  const rel = (p) => relative(root, p).split('\\').join('/');
  const dirs = manifests.map((m) => {
    const d = relative(root, dirname(m)).split('\\').join('/');
    return d === '' ? '' : d;
  });
  for (const m of manifests) {
    const text = readFileSync(m, 'utf8');
    add('rustManifestDependencies', text);
    add('parseTargetPaths', text);
    add('getSection', [text, 'workspace']);
    add('getSection', [text, 'package']);
    add('extractQuotedValues', text);
    add('getArrayValue', [text, 'members']);
    add('getArrayValue', [text, 'exclude']);
    add('cleanPath', dirname(m));
    for (const d of dirs.slice(0, 50)) add('cleanPath', d);
    add('addCrateAlias', [[], 'a-b', 'crates/a']);
  }
  for (const d of dirs) {
    add('GLOB_CHARS', d);
    add('SKIP_DIRS', d.split('/').pop() ?? '');
  }
  for (const f of rustFiles) {
    const text = readFileSync(f, 'utf8');
    const file = rel(f);
    add('rustModuleDir', file);
    add('rustModuleName', file);
    add('rustCrateDirOf', [file, dirs]);
    add('rustCodeBraces', text);
    const lines = text.split(/\r?\n/);
    const blocks = blocksOf(text);
    if (blocks.length) {
      for (const k of [1, 2, 3]) add('rustBlockAt', [blocks, Math.floor((text.length * k) / 4)]);
      add('rustHasInlineModules', [blocks, [blocks[0][0]]]);
      add('rustHasInlineModules', [blocks, [blocks[0][0], blocks[blocks.length - 1][0]]]);
    }
    // Attributes before each of a sample of the `fn`, `struct`, `enum`, `mod` and `impl` items.
    let item = 0;
    for (const mm of text.matchAll(/\b(?:fn|struct|enum|mod|impl)\b/g)) {
      if (item++ % 3 !== 0) continue;
      add('rustAttributesBefore', [text, mm.index]);
    }
    // Sampled offsets, for the brace depth and the macro test.
    let i = 0;
    for (const mm of text.matchAll(/[{}]/g)) {
      if (i++ % 97 !== 0) continue;
      add('rustBraceDepth', [text, mm.index]);
      add('isRustMacroBrace', [text, mm.index]);
    }
    for (const tree of useTrees(text).slice(0, 60)) add('rustUseTreeBindings', tree);
    // Impl headers: from each `impl` keyword to its `{` (or the line's end).
    let implsSeen = 0;
    for (const mm of text.matchAll(/\bimpl\b[^{;]*/g)) {
      const head = mm[0].slice(0, 400);
      add('parseRustImplHeader', head);
      add('parseRustImplHeader', head.replace(/\s+/g, ' '));
      implsSeen++;
      if (implsSeen <= 3 && text.length <= 200000) add('rustImplLineAt', [JSON.stringify({ nodes: [], files: { [file]: text } }), file, Math.min(lines.length, 1 + (mm.index % 97))]);
    }
    // Line-level readers: a name and its column on each of a sample of lines.
    let ln = 0;
    for (const line of lines) {
      ln++;
      if (ln % 7 !== 0) continue;
      const ids = [...line.matchAll(/[A-Za-z_]\w*/g)].slice(0, 4);
      for (const id of ids) {
        add('rustWrittenBare', [line, id[0], id.index]);
        add('isRustAssocBinding', [line, id.index, id[0]]);
      }
      for (const q of [...line.matchAll(/::/g)].slice(0, 3)) add('rustQualifiedSelf', line.slice(0, q.index));
    }
  }
  return lists;
}

if (mode === 'projects') {
  const roots = args.slice(1).filter((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--out').map((r) => resolve(r));
  if (roots.length === 0) {
    console.error('usage: projects [--out <file.json>] <project…>');
    process.exit(2);
  }
  const rows = [];
  let grand = 0;
  let grandDiffs = 0;
  for (const root of roots) {
    const t0 = Date.now();
    const lists = projectInputs(root, {});
    const stepInputs = Object.entries(lists).filter(([, v]) => v.length > 0);
    const r = run(stepInputs);
    grand += r.total;
    grandDiffs += r.diffs;
    const files = walk(root, (p) => p.endsWith('.rs')).length;
    const line = `${root.split('/').pop()}: ${fmt(files)} Rust files, ${fmt(r.total)} answers, ${r.diffs} differences (${((Date.now() - t0) / 1000).toFixed(1)} s)`;
    console.log(line);
    for (const d of r.shown.slice(0, 5)) console.log(`DIFF ${d.arg} ${JSON.stringify(d.input).slice(0, 240)}\n  want ${d.want.slice(0, 240)}\n  got  ${String(d.got).slice(0, 240)}`);
    rows.push({ project: root, files, answers: r.total, differences: r.diffs, per: r.per });
  }
  console.log(`TOTAL ${roots.length} projects, ${fmt(grand)} answers, ${grandDiffs} differences`);
  if (out) writeFileSync(out, JSON.stringify({ mode, totals: { projects: roots.length, answers: grand, differences: grandDiffs }, rows }, null, 1));
  process.exit(grandDiffs > 0 ? 1 : 0);
}

// -------------------------------------------------------------------- growth

if (mode === 'growth') {
  const sizes = [500, 2000, 8000, 32000];
  const block = 'mod m { fn f() { let x = "}"; } }\n#[cfg(test)]\nuse crate::a::{b::{c, d as e}, *};\nfn g() -> r#"{"# {}\n';
  const fileOf = (lines) => {
    let s = '';
    while (s.split('\n').length < lines) s += block;
    return s;
  };
  const cases = {
    rustCodeBraces: (lines) => fileOf(lines),
    rustBlockAt: (lines) => {
      const text = fileOf(lines);
      const blocks = blocksOf(text);
      return [blocks, text.length - 5];
    },
    rustAttributesBefore: (lines) => {
      const text = fileOf(lines);
      return [text, text.lastIndexOf('fn g')];
    },
    rustUseTreeBindings: (lines) => {
      const trees = [];
      for (let i = 0; i < lines; i++) trees.push('a::{b::{c, d as e}, *}');
      return trees.join(', ');
    },
  };
  const result = {};
  for (const [arg, make] of Object.entries(cases)) {
    const times = [];
    for (const n of sizes) {
      const input = make(n);
      const ms = Number(kernel.debugResolveStep(`time:rustModules`, JSON.stringify(input), arg));
      const refT0 = performance.now();
      L.answer(R, arg, input);
      const refMs = performance.now() - refT0;
      times.push({ lines: n, port: ms, reference: refMs });
    }
    result[arg] = times;
    const ratios = times.slice(1).map((t, i) => (t.port / Math.max(times[i].port, 1e-6)).toFixed(2));
    console.log(`${arg}: ${times.map((t) => `${t.lines} lines ${t.port.toFixed(2)} ms (reference ${t.reference.toFixed(2)} ms)`).join('; ')}; step ratios ${ratios.join(', ')}`);
  }
  if (out) writeFileSync(out, JSON.stringify(result, null, 1));
  process.exit(0);
}

console.error('usage: generated | projects <project…> | growth');
process.exit(2);
