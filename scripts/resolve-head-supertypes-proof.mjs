#!/usr/bin/env node
// The supertypes a class's head names (name-matcher.ts: declaredSupertypes and its head-reading branches for
// Pascal, Ruby, PHP, the TypeScript family, Python, Java, C# and Kotlin) held to its port in the native kernel
// on real projects (docs/design/kernel-resolution.md, "The supertypes a class's head names").
//
//   node scripts/resolve-head-supertypes-proof.mjs projects [--out <file.json>] [--max-files <n>] <project…>
//       Each project is copied and indexed in this process (the route off), as scripts/resolve-ruby-ancestry-proof.mjs
//       does. Its model: every node of the eleven languages whose kind is class, interface, struct, trait, enum,
//       record or module, and the text of every file that holds one. --max-files <n>: at most the first n files of
//       the project (sorted by path) are asked; the others are indexed but not held to the reference.
//       Each class is asked of the port (the frame `headSupertypes`, the file's lines given through getFileLines,
//       as written, with CRLF texts, and without getFileLines) and of the reference's declaredSupertypes, on a NEW
//       plain context a question (the reference's memo is per context). A difference is printed with the head's
//       lines (the first ten of a project). One line a project. Exit 1 on any difference.
// Options: --dist <dist> (default ./dist). Copies of projects are made under the system temporary folder.
import { createRequire } from 'node:module';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clearLinesCache, holdsName, kernelSupers, referenceFromSource, refSupers } from './resolve-head-supertypes-lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
let dist = join(here, '..', 'dist');
let out = null;
let maxFiles = Infinity;
const rest = [];
let mode = 'projects';
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--dist') dist = resolve(args[++i]);
  else if (a === '--out') out = resolve(args[++i]);
  else if (a === '--max-files') maxFiles = Number(args[++i]);
  else if (i === 0 && a === 'projects') mode = a;
  else rest.push(resolve(a));
}
if (mode !== 'projects') {
  console.error('usage: projects [--out <file.json>] [--max-files <n>] <project…>');
  process.exit(2);
}

const require = createRequire(import.meta.url);
const ts = require('typescript');
const { getKernel } = require(join(dist, 'extraction', 'kernel', 'loader.js'));
const kernel = getKernel();
if (!kernel?.debugResolveLookup) {
  console.error(`no kernel with debugResolveLookup at ${dist} (scripts/build-kernel.sh, then npm run build)`);
  process.exit(2);
}
const R = referenceFromSource(require('node:fs').readFileSync(join(here, '..', 'src', 'resolution', 'name-matcher.ts'), 'utf8'), ts, require);

const LANGUAGES = new Set(['pascal', 'ruby', 'php', 'typescript', 'tsx', 'javascript', 'jsx', 'python', 'java', 'csharp', 'kotlin']);
const KINDS = new Set(['class', 'interface', 'struct', 'trait', 'enum', 'record', 'module']);
const SKIP = new Set(['.codegraph', 'node_modules', '.git']);
const ENV = { CODEGRAPH_KERNEL_RESOLVE: '0', CODEGRAPH_NO_PARALLEL_RESOLVE: '1', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1' };
const fmt = (n) => n.toLocaleString('en-US');
const totals = { projects: 0, questions: 0, differences: 0, held: 0 };
const rows = [];
let printed = 0;

function writeOut() {
  if (!out) return;
  writeFileSync(out, JSON.stringify({ mode, node: process.version, v8: process.versions.v8, totals, result: rows }, null, 1));
}

/** The class-like nodes of a project and the text of each file that holds one (indexed in a copy). */
async function modelOf(root) {
  const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
  const { CodeGraph } = require(join(dist, 'index.js'));
  const work = mkdtempSync(join(tmpdir(), 'cg-head-supertypes-'));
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
    const all = [...ctx.getAllFiles()].sort();
    const asked = all.slice(0, maxFiles);
    const byFile = [];
    let files = 0;
    for (const f of asked) {
      const nodes = ctx
        .getNodesInFile(f)
        .filter((n) => LANGUAGES.has(n.language) && KINDS.has(n.kind) && JSON.stringify(n).isWellFormed());
      if (nodes.length === 0) continue;
      const text = ctx.readFile(f);
      if (typeof text !== 'string' || !text.isWellFormed()) continue;
      files++;
      byFile.push({ file: f, text, nodes: nodes.map((n) => ({ name: n.name, language: n.language, kind: n.kind, startLine: n.startLine, endLine: n.endLine })) });
    }
    return { byFile, files, allFiles: all.length };
  } finally {
    cg.close();
    rmSync(work, { recursive: true, force: true });
  }
}

/** The questions of a model, in one variant: the file text as given, with CRLF line ends, or without getFileLines. */
function questionsOf(model, variant) {
  const qs = [];
  for (const { file, text, nodes } of model.byFile) {
    const t = variant === 'crlf' ? text.replace(/\r?\n/g, '\r\n') : text;
    for (const n of nodes) {
      qs.push({ language: n.language, name: n.name, startLine: n.startLine, endLine: n.endLine, text: t, hasGetFileLines: variant !== 'noGetFileLines', file });
    }
  }
  return qs;
}

/** Compares the port and the reference on a list of questions; returns the differences and the held count. */
function compareAll(qs) {
  clearLinesCache();
  const diffs = [];
  let held = 0;
  const port = kernelSupers(kernel, qs, qs.length === 0 ? true : qs[0].hasGetFileLines);
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i];
    const want = refSupers(R, q);
    if (holdsName(want)) held++;
    const got = port[i];
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      diffs.push({ language: q.language, name: q.name, file: q.file, startLine: q.startLine, endLine: q.endLine, port: got, reference: want, head: headLines(q) });
    }
  }
  return { diffs, held };
}

/** The head's lines, as the reference's three-line head reads them (for a printed difference). */
function headLines(q) {
  const lines = q.text.split(/\r?\n/);
  const s = Math.max(0, q.startLine - 1);
  return lines.slice(s, s + 9).map((l) => (l.length > 160 ? `${l.slice(0, 160)}…` : l));
}

async function runProject(root) {
  const t0 = Date.now();
  const project = basename(root);
  const model = await modelOf(root);
  const perLang = {};
  for (const { nodes } of model.byFile) for (const n of nodes) perLang[n.language] = (perLang[n.language] ?? 0) + 1;
  const classes = Object.values(perLang).reduce((a, b) => a + b, 0);
  const row = { project, files: model.files, indexedFiles: model.allFiles, classes, perLanguage: perLang, variants: {}, differences: 0 };
  for (const variant of ['main', 'crlf', 'noGetFileLines']) {
    const qs = questionsOf(model, variant);
    const { diffs, held } = compareAll(qs);
    row.variants[variant] = { questions: qs.length, held, differences: diffs.length };
    row.differences += diffs.length;
    totals.questions += qs.length;
    totals.held += held;
    totals.differences += diffs.length;
    for (const d of diffs) {
      if (printed < 10) {
        printed++;
        console.log(`DIFF ${project} ${variant} ${d.language} ${JSON.stringify(d.name)} ${d.file}:${d.startLine}-${d.endLine} port ${JSON.stringify(d.port)} reference ${JSON.stringify(d.reference)}`);
        for (const l of d.head) console.log(`    | ${l}`);
      }
    }
  }
  totals.projects++;
  rows.push(row);
  const ms = Date.now() - t0;
  const v = row.variants;
  console.log(
    `${project}: ${fmt(model.allFiles)} files indexed, ${fmt(model.files)} asked (${fmt(classes)} classes: ${Object.entries(perLang).map(([l, c]) => `${l} ${fmt(c)}`).join(', ') || 'none'}); ` +
      `as written ${fmt(v.main.questions)} questions, ${v.main.differences} differences; CRLF ${fmt(v.crlf.questions)} questions, ${v.crlf.differences} differences; ` +
      `no getFileLines ${fmt(v.noGetFileLines.questions)} questions, ${v.noGetFileLines.differences} differences; ${row.differences} differences (${(ms / 1000).toFixed(1)} s)`,
  );
  writeOut();
}

for (const root of rest) {
  await runProject(root);
}
console.log(
  `TOTAL ${totals.projects} projects, ${fmt(totals.questions)} questions (${fmt(totals.held)} answers hold a name), ${totals.differences} differences`,
);
writeOut();
process.exit(totals.differences > 0 ? 1 : 0);
