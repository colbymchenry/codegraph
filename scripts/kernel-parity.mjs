#!/usr/bin/env node
/**
 * Kernel↔wasm extraction parity harness (R2/R3 of the kernel migration).
 *
 * Runs BOTH extraction paths over the given files/directories and diffs the
 * per-file ExtractionResults as sets (nodes/edges/refs, canonicalized), so a
 * behavioral gap in the native kernel shows up as a categorized diff instead
 * of a graph-dump surprise later. This is the fast inner loop; the §5 gate's
 * full-repo dump-diff still runs before any default-on.
 *
 * Usage:
 *   node scripts/kernel-parity.mjs <file-or-dir>... [--lang typescript,tsx]
 *        [--max-samples N] [--list-files] [--max-deferral 0.1]
 *
 * --max-deferral: the broken-kernel backstop (default 0.1). For C/C++ pass
 * 0.5: macro-heavy C/C++ trees genuinely parse with errors at 10–40% file
 * rates even after the preParse blanking family (git 19%, protobuf 26%, fmt
 * 42% — measured 2026-07-17), and every erroring file defers BY POLICY, so
 * the 10% bar calibrated on the 0–0.4% incidence of ts/java/py/go would fail
 * healthy sweeps. A broken walker still trips 0.5 (it defers ~everything).
 *
 * Requires: npm run build (dist/) and a staged kernel (npm run build:kernel).
 * Exit code: 0 = parity, 1 = diffs found, 2 = setup error.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = (p) => path.join(ROOT, 'dist', p);

const args = process.argv.slice(2);
const paths = [];
let langFilter = null;
let maxSamples = 5;
let listFiles = false;
let maxDeferral = 0.1;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--lang') langFilter = new Set(args[++i].split(','));
  else if (args[i] === '--max-samples') maxSamples = Number(args[++i]);
  else if (args[i] === '--list-files') listFiles = true;
  else if (args[i] === '--max-deferral') maxDeferral = Number(args[++i]);
  else paths.push(args[i]);
}
if (paths.length === 0) {
  console.error('usage: kernel-parity.mjs <file-or-dir>... [--lang ts,tsx] [--max-samples N]');
  process.exit(2);
}

const KERNEL_LANGS = new Set(['typescript', 'tsx', 'javascript', 'jsx', 'java', 'python', 'go', 'c', 'cpp', 'rust', 'csharp', 'ruby', 'php', 'swift', 'kotlin', 'r', 'lua', 'luau', 'scala', 'dart',
  'nix',
  'vbnet',
  'terraform',
  'arkts',
  'solidity',
  'erlang',
  'objc',
  'pascal',
  'cobol',
  'cfscript',
  'cfquery',
]);
const EXTS = new Map([
  ['.ts', 'typescript'], ['.mts', 'typescript'], ['.cts', 'typescript'],
  ['.tsx', 'tsx'], ['.js', 'javascript'], ['.mjs', 'javascript'],
  ['.cjs', 'javascript'], ['.jsx', 'jsx'], ['.java', 'java'], ['.py', 'python'], ['.pyw', 'python'], ['.go', 'go'],
  // C/C++ (R7a). `.h` needs CONTENT sniffing (C vs C++) — resolved per file
  // in the run loop via detectLanguage, matching the real indexer's routing.
  ['.c', 'c'], ['.h', 'detect'],
  ['.cpp', 'cpp'], ['.cc', 'cpp'], ['.cxx', 'cpp'], ['.hpp', 'cpp'], ['.hxx', 'cpp'],
  ['.metal', 'cpp'], ['.cu', 'cpp'], ['.cuh', 'cpp'],
  ['.rs', 'rust'], // R7b
  ['.cs', 'csharp'], // R7b
  ['.rb', 'ruby'], ['.rake', 'ruby'], // R7b
  ['.php', 'php'], ['.module', 'php'], ['.install', 'php'], ['.theme', 'php'], ['.inc', 'php'], // R7b
  ['.swift', 'swift'], // R7b
  ['.kt', 'kotlin'], ['.kts', 'kotlin'], // R7b
  ['.r', 'r'], // R7b batch 4 — real-world casing is `.R`; extname lowercased below
  ['.lua', 'lua'], ['.luau', 'luau'], // R7b batch 4
  ['.scala', 'scala'], ['.sc', 'scala'], // R7b batch 4
  ['.dart', 'dart'], // R7b batch 4
  ['.nix', 'nix'], // milestone 1 (all-Rust engine)
  ['.vb', 'vbnet'],
  ['.tf', 'terraform'], ['.tfvars', 'terraform'], ['.tofu', 'terraform'], // milestone 1 — every routed extension (grammars.ts EXTENSION_MAP)
  ['.ets', 'arkts'],
  ['.sol', 'solidity'], // rust-port milestone 1
  ['.erl', 'erlang'], ['.hrl', 'erlang'], ['.escript', 'erlang'], ['.app', 'erlang'], // Rust port M1
  // `<app>.app.src` (OTP resource file) is Erlang by its full suffix, which
  // detectLanguage reads (isErlangAppFile); any other `.src` resolves to
  // `unknown` there and is skipped.
  ['.src', 'detect'],
  // Objective-C: `.h` is content-detected (above); a `.mm` takes the engine's
  // own path (extractFromSource, the Objective-C++ split) on both arms.
  ['.m', 'objc'], ['.mm', 'objc'],
  ['.pas', 'pascal'], ['.dpr', 'pascal'], ['.dpk', 'pascal'], ['.lpr', 'pascal'], // milestone 1 — never .dfm/.fmx (DfmExtractor's); a Pascal .inc rides the .inc detect below
  ['.cbl', 'cobol'], ['.cob', 'cobol'], ['.cobol', 'cobol'], ['.cpy', 'cobol'], // Rust port M1 (`.CBL`/`.CPY` too: extname lowercased below)
  // CFML: every file takes the engine's own path (extractFromSource, the CFML
  // extractor) on both arms; its bare script, `<cfscript>` and `<cfquery>`
  // bodies and tag expressions reach the kernel as cfscript / cfquery parts.
  ['.cfc', 'cfml'], ['.cfm', 'cfml'], ['.cfs', 'cfscript'],
]);
/** The languages of a CFML file, and the parts the kernel reads in one. */
const CFML_FAMILY = new Set(['cfml', 'cfscript', 'cfquery']);

/** Collect candidate files. */
function collect(p, out) {
  let st;
  try {
    st = fs.statSync(p); // dangling symlinks (Linux-tree dtc fixtures) throw
  } catch {
    return;
  }
  if (st.isDirectory()) {
    const base = path.basename(p);
    if (base === 'node_modules' || base === '.git' || base === 'dist' || base === '.codegraph') return;
    for (const e of fs.readdirSync(p)) collect(path.join(p, e), out);
  } else if (EXTS.has(path.extname(p).toLowerCase())) {
    // Lowercased to match the real indexer's routing (detectLanguage
    // lowercases the extension — `.R` is the dominant real-world casing).
    const lang = EXTS.get(path.extname(p).toLowerCase());
    // 'detect' (.h) resolves per file in the run loop; under --lang it rides
    // along whenever either C-family language is requested.
    // A Flow-typed `.js` routes as tsx (detectLanguage reads its pragma), so
    // it rides along when tsx is requested and is re-detected per file below.
    const passes =
      !langFilter ||
      (lang === 'detect' ? langFilter.has('c') || langFilter.has('cpp') || langFilter.has('erlang') || langFilter.has('objc') : langFilter.has(lang)) ||
      ((lang === 'javascript' || lang === 'jsx') && langFilter.has('tsx')) ||
      (path.extname(p).toLowerCase() === '.inc' && langFilter.has('pascal')) ||
      (CFML_FAMILY.has(lang) && [...CFML_FAMILY].some((l) => langFilter.has(l)));
    if (passes) out.push({ file: p, lang });
  }
}

const files = [];
for (const p of paths) collect(path.resolve(p), files);
if (files.length === 0) {
  console.error('no matching files');
  process.exit(2);
}

// --- load the built engine ---------------------------------------------------
// As file:// URLs: import() rejects a bare `C:\...` path on Windows
// (ERR_UNSUPPORTED_ESM_URL_SCHEME).
const { extractFromSource } = await import(pathToFileURL(dist('extraction/tree-sitter.js')).href);
const { initGrammars, loadGrammarsForLanguages, detectLanguage } = await import(pathToFileURL(dist('extraction/grammars.js')).href);
const kernel = await import(pathToFileURL(dist('extraction/kernel/index.js')).href);

await initGrammars();
// `cfml`: the tag-based CFML grammar the CFML extractor walks itself (not a
// kernel language), so a tag-based file's parts reach the kernel at all.
await loadGrammarsForLanguages([...KERNEL_LANGS, 'cfml']);

if (!kernel.getKernel()) {
  console.error('kernel .node not found — run: npm run build:kernel');
  process.exit(2);
}

// --- canonicalization ---------------------------------------------------------
/**
 * Node identity for cross-referencing edges/refs: the node id itself (both
 * paths compute the same deterministic ids, and id embeds kind+name+line).
 */
function canonNode(n) {
  const out = {
    id: n.id, kind: n.kind, name: n.name, qualifiedName: n.qualifiedName,
    filePath: n.filePath, language: n.language,
    startLine: n.startLine, endLine: n.endLine,
    startColumn: n.startColumn, endColumn: n.endColumn,
  };
  for (const k of ['docstring', 'signature', 'visibility', 'isExported', 'isAsync', 'isStatic', 'isAbstract', 'returnType']) {
    if (n[k] !== undefined) out[k] = n[k];
  }
  if (n.decorators !== undefined) out.decorators = n.decorators;
  if (n.typeParameters !== undefined) out.typeParameters = n.typeParameters;
  return JSON.stringify(out);
}

function canonEdge(e) {
  const out = { source: e.source, target: e.target, kind: e.kind };
  if (e.line !== undefined) out.line = e.line;
  if (e.column !== undefined) out.column = e.column;
  if (e.provenance !== undefined) out.provenance = e.provenance;
  if (e.metadata !== undefined) out.metadata = e.metadata;
  return JSON.stringify(out);
}

function canonRef(r) {
  // FULL object — a field only one path sets is a parity bug (the vitest
  // parity suite caught decode.ts pre-filling filePath/language this way).
  const out = {
    from: r.fromNodeId, name: r.referenceName, kind: r.referenceKind,
    line: r.line, column: r.column,
  };
  for (const k of ['filePath', 'language', 'candidates', 'rowId']) {
    if (r[k] !== undefined) out[k] = r[k];
  }
  return JSON.stringify(out);
}

function diffSets(aList, bList) {
  const a = new Map(); // canon -> count (multiset — duplicates matter)
  const b = new Map();
  for (const x of aList) a.set(x, (a.get(x) ?? 0) + 1);
  for (const x of bList) b.set(x, (b.get(x) ?? 0) + 1);
  const onlyA = [];
  const onlyB = [];
  for (const [k, c] of a) {
    const d = c - (b.get(k) ?? 0);
    for (let i = 0; i < d; i++) onlyA.push(k);
  }
  for (const [k, c] of b) {
    const d = c - (a.get(k) ?? 0);
    for (let i = 0; i < d; i++) onlyB.push(k);
  }
  return { onlyA, onlyB };
}

// --- run ----------------------------------------------------------------------
const buckets = new Map(); // category -> {count, samples[]}
function report(category, sample) {
  let b = buckets.get(category);
  if (!b) buckets.set(category, (b = { count: 0, samples: [] }));
  b.count++;
  if (b.samples.length < maxSamples) b.samples.push(sample);
}

let filesWithDiffs = 0;
let filesOk = 0;
let deferred = 0;
let processed = 0; // collected files minus content-detect skips
let totals = { nodes: 0, edges: 0, refs: 0 };

process.env.CODEGRAPH_KERNEL_LANGS = 'all';

// An Objective-C++ `.mm` file is read by extractFromSource, in parts when the
// Objective-C++ splitter finds C++ in it (objcpp-extractor.ts), each part
// through the kernel where its language routes. Its kernel arm is that path,
// not a whole-file kernel call; how many of its Objective-C kernel calls
// deferred is counted by wrapping the kernel's entry point.
const objcCalls = { calls: 0, deferred: 0 };
// A CFML file is read the same way (cfml-extractor.ts): its parts reach the
// kernel as cfscript and cfquery calls, counted here per language.
const cfmlCalls = { cfscript: { calls: 0, deferred: 0 }, cfquery: { calls: 0, deferred: 0 } };
{
  const k = kernel.getKernel();
  const extractFile = k.extractFile.bind(k);
  // Every argument is passed on: Pascal's signatures read a fifth (the source as written).
  k.extractFile = (...args) => {
    const counter = args[2] === 'objc' ? objcCalls : cfmlCalls[args[2]];
    if (!counter) return extractFile(...args);
    counter.calls++;
    try {
      return extractFile(...args);
    } catch (err) {
      if (String(err?.message ?? err).includes('defer:')) counter.deferred++;
      throw err;
    }
  };
}
let engineMm = 0;
let engineCfml = 0;
const cfmlParts = () => cfmlCalls.cfscript.calls + cfmlCalls.cfquery.calls;
const cfmlDeferredParts = () => cfmlCalls.cfscript.deferred + cfmlCalls.cfquery.deferred;

for (const { file, lang: extLang } of files) {
  const source = fs.readFileSync(file, 'utf8');
  const rel = path.relative(ROOT, file);
  // `.h` resolves C vs C++ by content — the same call the indexer makes; so
  // does `.inc` (PHP vs Pascal, #2279 — a Pascal include is not a kernel file).
  const lang =
    extLang === 'detect' || extLang === 'javascript' || extLang === 'jsx' || path.extname(file).toLowerCase() === '.inc'
      ? detectLanguage(rel, source)
      : extLang;
  const cfml = CFML_FAMILY.has(lang);
  if (!KERNEL_LANGS.has(lang) && !cfml) continue;
  if (langFilter && !langFilter.has(lang) && !(cfml && [...CFML_FAMILY].some((l) => langFilter.has(l)))) continue;
  processed++;

  delete process.env.CODEGRAPH_KERNEL; // kernel path on
  let kres;
  if (cfml) {
    // The engine's path (see cfmlCalls), compared whole: a part the kernel
    // deferred is the wasm extractor's on both arms. A file whose every
    // part deferred is counted as a deferred file (and still compared).
    engineCfml++;
    const calls = cfmlParts();
    const deferredBefore = cfmlDeferredParts();
    kres = extractFromSource(rel, source, lang);
    const made = cfmlParts() - calls;
    if (made > 0 && cfmlDeferredParts() - deferredBefore === made) {
      deferred++;
      report('cfml-parts-all-deferred', rel);
    }
  } else if (lang === 'objc' && path.extname(file).toLowerCase() === '.mm') {
    // The engine's path (see objcCalls), compared whole: a part the kernel
    // deferred is the wasm extractor's on both arms. (Counted apart from the
    // per-file deferrals below; the summary line reports them.)
    engineMm++;
    const before = { ...objcCalls };
    kres = extractFromSource(rel, source, lang);
    const calls = objcCalls.calls - before.calls;
    if (calls > 0 && objcCalls.deferred - before.deferred === calls) {
      report('mm-objc-parts-all-deferred', rel);
    }
  } else {
    kres = kernel.tryKernelExtract(rel, source, lang);
  }
  if (!kres) {
    // Expected: files with parse errors defer to wasm (parity by
    // construction — both arms run the same extractor). Counted, and
    // guarded below so a broken kernel can't silently defer everything.
    deferred++;
    report('kernel-deferred', rel);
    continue;
  }
  process.env.CODEGRAPH_KERNEL = '0'; // wasm path
  const wres = extractFromSource(rel, source, lang);
  delete process.env.CODEGRAPH_KERNEL;

  totals.nodes += wres.nodes.length;
  totals.edges += wres.edges.length;
  totals.refs += wres.unresolvedReferences.length;

  let fileHasDiff = false;
  const tables = [
    ['node', wres.nodes.map(canonNode), kres.nodes.map(canonNode)],
    ['edge', wres.edges.map(canonEdge), kres.edges.map(canonEdge)],
    ['ref', wres.unresolvedReferences.map(canonRef), kres.unresolvedReferences.map(canonRef)],
  ];
  for (const [table, wasm, kern] of tables) {
    const { onlyA, onlyB } = diffSets(wasm, kern);
    for (const x of onlyA) {
      fileHasDiff = true;
      const o = JSON.parse(x);
      report(`${table}:missing-in-kernel:${o.kind ?? ''}`, `${rel}: ${x}`);
    }
    for (const x of onlyB) {
      fileHasDiff = true;
      const o = JSON.parse(x);
      report(`${table}:extra-in-kernel:${o.kind ?? ''}`, `${rel}: ${x}`);
    }
    // ORDER matters too: identical multisets in a different emission order
    // change DB rowids, and resolution iterates refs in rowid order — the
    // full-index dump-diff would surface it as a downstream mystery. Catch it
    // here instead.
    if (onlyA.length === 0 && onlyB.length === 0) {
      for (let i = 0; i < wasm.length; i++) {
        if (wasm[i] !== kern[i]) {
          fileHasDiff = true;
          report(`${table}:order-mismatch`, `${rel}: index ${i}: wasm=${wasm[i]} kernel=${kern[i]}`);
          break;
        }
      }
    }
  }
  if (fileHasDiff) {
    filesWithDiffs++;
    if (listFiles) console.log(`DIFF ${rel}`);
  } else {
    filesOk++;
  }
}

console.log(`\n=== kernel parity: ${filesOk}/${processed} files byte-parity` +
  ` (${filesWithDiffs} with diffs, ${deferred} deferred-to-wasm` +
  (engineMm > 0 ? `; ${engineMm} .mm on the engine path, ${objcCalls.deferred}/${objcCalls.calls} Objective-C kernel calls deferred` : '') +
  (engineCfml > 0
    ? `; ${engineCfml} CFML on the engine path, kernel calls deferred: cfscript ${cfmlCalls.cfscript.deferred}/${cfmlCalls.cfscript.calls}, cfquery ${cfmlCalls.cfquery.deferred}/${cfmlCalls.cfquery.calls}`
    : '') +
  `)` +
  ` | wasm totals: ${totals.nodes} nodes / ${totals.edges} edges / ${totals.refs} refs ===\n`);

const sorted = [...buckets.entries()].sort((a, b) => b[1].count - a[1].count);
for (const [cat, { count, samples }] of sorted) {
  console.log(`--- ${cat}: ${count}`);
  for (const s of samples) console.log(`    ${s.length > 400 ? s.slice(0, 400) + '…' : s}`);
}

// Deferrals are per-file parse-error routing (expected; rare for most
// languages, routine for macro-heavy C/C++ — see --max-deferral above). A
// rate past the threshold means the kernel is broken and hiding behind the
// fallback — fail loudly.
const deferralRate = Math.max(
  deferred / Math.max(processed, 1),
  // A CFML file's parts: a kernel that defers them all hides behind the engine path.
  cfmlDeferredParts() / Math.max(cfmlParts(), 1)
);
if (deferralRate > maxDeferral) {
  console.error(
    `deferral rate ${(deferralRate * 100).toFixed(1)}% exceeds ${(maxDeferral * 100).toFixed(0)}% — kernel likely broken`
  );
  process.exit(1);
}
process.exit(filesWithDiffs > 0 ? 1 : 0);
