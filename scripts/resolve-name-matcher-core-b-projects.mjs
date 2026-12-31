#!/usr/bin/env node
// The name matcher's shared predicates, second half, on real projects (scripts/resolve-name-matcher-core-b-lib.mjs): each project is copied
// into a fresh folder, indexed by this build (the route off), and its real nodes and real text are the inputs:
// every call written in a file (`name(`) is a reference from the node that encloses it, and each unit is asked
// of the port and of the reference on the inputs the project gives (the file's text, its nodes, the nodes of the
// names the case uses). Zero differences; the counts per unit are printed.
//
//   node scripts/resolve-name-matcher-core-b-projects.mjs [--per-unit <n>] [--out <file.json>] <project…>
// Copies are made under a scratch folder (set NAME_MATCHER_CORE_B_PROOF_DIR; the project itself is read only).
import { createRequire } from 'node:module';
import { cpSync, mkdirSync, mkdtempSync, rmSync, readFileSync, readdirSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UNITS, answerCase, loadReference } from './resolve-name-matcher-core-b-lib.mjs';
import { rng } from './resolve-name-matcher-core-b-cases.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const ts = require('typescript');
const argv = process.argv.slice(2);
let perUnit = 150;
let out = null;
const projects = [];
let dist = join(here, '..', 'dist');
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--per-unit') perUnit = Number(argv[++i]);
  else if (argv[i] === '--out') out = resolve(argv[++i]);
  else if (argv[i] === '--dist') dist = resolve(argv[++i]);
  else projects.push(resolve(argv[i]));
}
if (!projects.length) {
  console.error('usage: resolve-name-matcher-core-b-projects.mjs [--per-unit <n>] [--out <file.json>] <project…>');
  process.exit(2);
}

const { dataContext } = await import('./kernel-resolve-cases.mjs');
const REF = loadReference({ typescript: ts, repo: join(here, '..') });
const { getKernel } = require(join(dist, 'extraction', 'kernel', 'loader.js'));
const kernel = getKernel();
if (!kernel?.debugResolveStep) {
  console.error(`no kernel with debugResolveStep at ${dist}`);
  process.exit(2);
}
const { CodeGraph } = require(join(dist, 'index.js'));
const { DatabaseSync } = require('node:sqlite');

// Copies go under the scratch folder (a fresh folder each, removed after the project).
const PROOF_DIR = process.env.NAME_MATCHER_CORE_B_PROOF_DIR ?? join(tmpdir(), 'name-matcher-core-b-proof');
mkdirSync(PROOF_DIR, { recursive: true });

const SKIP = new Set(['.codegraph', 'node_modules', '.git', 'dist', 'build', 'target', 'vendor', '.venv']);
const CODE = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.dart', '.kt', '.kts', '.vb', '.php', '.go', '.rs', '.cs', '.cc', '.cpp', '.h', '.hpp', '.c', '.py', '.java', '.scala', '.rb', '.pas', '.sol', '.swift', '.m', '.mm', '.vue', '.svelte', '.cfc']);
const LANG_OF = { '.ts': 'typescript', '.tsx': 'tsx', '.js': 'javascript', '.jsx': 'jsx', '.dart': 'dart', '.kt': 'kotlin', '.kts': 'kotlin', '.vb': 'vbnet', '.php': 'php', '.go': 'go', '.rs': 'rust', '.cs': 'csharp', '.cc': 'cpp', '.cpp': 'cpp', '.h': 'cpp', '.hpp': 'cpp', '.c': 'c', '.py': 'python', '.java': 'java', '.scala': 'scala', '.rb': 'ruby', '.pas': 'pascal', '.sol': 'solidity', '.swift': 'swift', '.vue': 'vue', '.svelte': 'svelte', '.cfc': 'cfml', '.mjs': 'javascript', '.cjs': 'javascript' };

/** Copy a project into a fresh folder (the source is read only), without its dependency and build folders. */
function copyProject(src) {
  const dst = mkdtempSync(join(PROOF_DIR, 'project-'));
  cpSync(src, dst, {
    recursive: true,
    filter: (p) => {
      const name = basename(p);
      if (SKIP.has(name)) return false;
      try {
        return statSync(p).size < 2_000_000 || !CODE.has(extname(p));
      } catch {
        return true;
      }
    },
  });
  return dst;
}

/** The project's code files (relative paths, sorted), up to a cap. */
function codeFiles(root, cap = 400) {
  const files = [];
  const walk = (dir) => {
    if (files.length >= cap) return;
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.length >= cap) return;
      if (e.isDirectory()) {
        if (!SKIP.has(e.name)) walk(join(dir, e.name));
      } else if (CODE.has(extname(e.name))) {
        files.push(join(dir, e.name).slice(root.length + 1).split('\\').join('/'));
      }
    }
  };
  walk(root);
  return files;
}

const CALL = /([A-Za-z_$][\w$]*)\s*\(/g;

async function runProject(src, rnd) {
  const root = copyProject(src);
  try {
    const cg = await CodeGraph.init(root, {});
    await cg.indexAll({});
    cg.close?.();
    const db = new DatabaseSync(join(root, '.codegraph', 'codegraph.db'), { readOnly: true });
    const nodes = db.prepare('SELECT id, kind, name, qualified_name AS qualifiedName, file_path AS filePath, language, start_line AS startLine, end_line AS endLine, start_column AS startColumn, end_column AS endColumn, signature FROM nodes').all();
    db.close();
    for (const n of nodes) for (const k of Object.keys(n)) if (n[k] === null) delete n[k];
    const byFile = new Map();
    for (const n of nodes) {
      if (!byFile.has(n.filePath)) byFile.set(n.filePath, []);
      byFile.get(n.filePath).push(n);
    }
    const byName = new Map();
    for (const n of nodes) {
      if (!byName.has(n.name)) byName.set(n.name, []);
      byName.get(n.name).push(n);
    }
    const files = codeFiles(root).filter((f) => existsSync(join(root, f)) && byFile.has(f));
    const text = new Map(files.map((f) => [f, readFileSafe(join(root, f))]));
    // The references the text makes: each call written in a file, from the node that encloses its line.
    const refs = [];
    for (const f of files) {
      const lines = text.get(f).split(/\r?\n/);
      const lang = LANG_OF[extname(f)] ?? 'unknown';
      const fileNodes = byFile.get(f);
      lines.forEach((line, li) => {
        CALL.lastIndex = 0;
        let m;
        while ((m = CALL.exec(line))) {
          const enclosing = fileNodes.find((n) => (n.kind === 'function' || n.kind === 'method') && n.startLine <= li + 1 && n.endLine >= li + 1);
          refs.push({ fromNodeId: enclosing?.id ?? '', referenceName: m[1], referenceKind: 'calls', line: li + 1, column: m.index, filePath: f, language: lang });
        }
      });
    }
    const counts = {};
    const result = {};
    for (const unit of UNITS) {
      const cases = buildCases(unit, { files, text, byFile, byName, nodes, refs }, rnd, perUnit);
      if (!cases.length) {
        counts[unit] = 0;
        continue;
      }
      const tsAnswers = cases.map((c) => answerCase(REF, unit, c, dataContext));
      const rust = JSON.parse(kernel.debugResolveStep('json:nmCoreB', JSON.stringify(cases.map((c) => JSON.stringify(c))), unit));
      let diffs = 0;
      let trues = 0;
      for (let i = 0; i < cases.length; i++) {
        if (tsAnswers[i] === 'true') trues++;
        if (JSON.stringify(JSON.parse(tsAnswers[i])) !== JSON.stringify(rust[i])) {
          diffs++;
          if (diffs <= 3) console.log(`  ${unit} case ${i}: ts=${tsAnswers[i]} rust=${JSON.stringify(rust[i])} ${JSON.stringify(cases[i]).slice(0, 300)}`);
        }
      }
      counts[unit] = cases.length;
      result[unit] = { cases: cases.length, differences: diffs, trues };
    }
    return { files: files.length, nodes: nodes.length, refs: refs.length, units: result };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function readFileSafe(p) {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}

/** The cases of one unit, from the project's own nodes and references (up to `cap`). */
function buildCases(unit, P, rnd, cap) {
  // Units whose inputs are not a file's text, a node or a reference (a pattern list, a path, a list of directories):
  // the generated and written cases hold them.
  if (['rustNameSets', 'memoPatterns', 'anyReceiverPatterns', 'pathProximityFromDirs', 'endsAtScopeBoundary', 'lastQualifiedSegment', 'sharedDirDepth', 'computePathProximity', 'stdMethodNames', 'isStdMethodName', 'receiverLink', 'splitCamelCase', 'flatWord', 'namesExternalType'].includes(unit)) return [];
  const pick = (list) => (list.length ? list[rnd.int(list.length)] : null);
  const dataFor = (names, file) => {
    const set = new Map();
    for (const n of P.byFile.get(file) ?? []) set.set(n.id, n);
    for (const name of names) for (const n of P.byName.get(name) ?? []) set.set(n.id, n);
    const nodes = [...set.values()];
    const fileSet = new Set([file, ...nodes.map((n) => n.filePath)]);
    const files = {};
    for (const f of fileSet) if (P.text.has(f)) files[f] = P.text.get(f);
    return { nodes, files };
  };
  const relevantLang = {
    isDartChainLink: ['dart'], isDartMemberRead: ['dart'], isDartAnnotation: ['dart'], isUnnamedTestDouble: ['dart', 'typescript', 'java', 'csharp', 'php', 'python'],
    dartExtensionDecl: ['dart'], isDartUnnamedExtensionMember: ['dart'], isKotlinNumberBitwise: ['kotlin'], isVbScopedCall: ['vbnet'], isVbUnqualifiedName: ['vbnet'],
    phpSelfReceiver: ['php'], isPythonImportStatementModule: ['python'], isReceiverLessSolidityCall: ['solidity'],
    isUnresolvedJsMemberCall: ['typescript', 'javascript', 'tsx', 'jsx'], isForeignReceiverSelfLoop: ['csharp', 'go', 'python', 'typescript'],
    preferGoBuildTwin: ['go'], literalPlaceOf: ['javascript', 'typescript', 'jsx', 'tsx'], objectLiteralOwnerOf: ['javascript', 'typescript'],
    cppSpecializationPool: ['cpp', 'c'], cppQualifierSpecializationPool: ['cpp', 'c'], rustChainedCallByName: ['rust'],
    rubyMethodsOfKindFirst: ['ruby'], isDecisiveSameFileMatch: null, closestCopy: null, isUndeclaredTypeName: null,
  };
  const wanted = relevantLang[unit];
  const refsOf = (lang) => {
    const pool = wanted === undefined || wanted === null ? P.refs : P.refs.filter((r) => wanted.includes(r.language));
    return pool.length ? pool : P.refs;
  };
  const nodesOf = (lang) => {
    const pool = wanted === undefined || wanted === null ? P.nodes : P.nodes.filter((n) => wanted.includes(n.language));
    return pool.length ? pool : P.nodes;
  };
  const cases = [];
  const refPool = refsOf();
  const nodePool = nodesOf();
  if (!refPool.length && !nodePool.length) return cases;
  for (let i = 0; i < cap; i++) {
    const r = pick(refPool);
    const n = pick(nodePool);
    if (!r && !n) break;
    switch (unit) {
      case 'isDartChainLink': case 'isDartMemberRead': case 'isDartAnnotation': case 'isPythonImportStatementModule': case 'isReceiverLessSolidityCall':
      case 'phpSelfReceiver': case 'isUnresolvedJsMemberCall': case 'rustChainedCallByName': case 'hasNoReceiverOnLine': case 'enclosingScopeStartLine': {
        if (!r) break;
        const d = dataFor([r.referenceName], r.filePath);
        cases.push({ data: d, ref: r, node: n ?? undefined, text: null });
        break;
      }
      case 'isVbScopedCall': case 'isVbUnqualifiedName': {
        if (!r) break;
        cases.push({ data: dataFor([r.referenceName], r.filePath), ref: r, text: rnd.chance(0.5) ? null : 'Me' });
        break;
      }
      case 'isKotlinNumberBitwise': case 'isUnnamedTestDouble': case 'isForeignReceiverSelfLoop': {
        if (!r || !n) break;
        cases.push({ data: dataFor([r.referenceName, n.name], r.filePath), ref: r, node: n, text: 'Fake', nodes: [] });
        break;
      }
      case 'dartExtensionDecl': case 'isDartUnnamedExtensionMember': case 'isMethodOwnerKind': case 'isPathHolder': case 'literalPlaceOf': case 'objectLiteralOwnerOf': {
        if (!n) break;
        const qnNames = n.qualifiedName.split(/::|\./);
        cases.push({ data: dataFor([n.name, ...qnNames], n.filePath), node: n });
        break;
      }
      case 'withoutImportNodes': case 'callableNodes': case 'latestAround': case 'rubyMethodsOfKindFirst': case 'closestCopy': {
        if (!r) break;
        const list = (P.byName.get(r.referenceName) ?? []).slice(0, 12);
        cases.push({ data: dataFor([r.referenceName], r.filePath), nodes: unit === 'latestAround' ? P.byFile.get(r.filePath) ?? [] : list, ref: r, text: rnd.chance(0.5) ? null : 'class' });
        break;
      }
      case 'cppSpecializationPool': case 'cppQualifierSpecializationPool': case 'isDecisiveSameFileMatch': {
        if (!r) break;
        const list = (P.byName.get(r.referenceName) ?? []).slice(0, 12);
        cases.push({ data: dataFor([r.referenceName], r.filePath), ref: r, nodes: list, node: list[0] ?? n });
        break;
      }
      case 'isUndeclaredTypeName': case 'getInferScanStates': {
        if (!r) break;
        cases.push({ data: dataFor([r.referenceName], r.filePath), ref: r, text: r.referenceName });
        break;
      }
      case 'preferGoBuildTwin': {
        if (!r) break;
        const twins = P.byName.get(r.referenceName) ?? [];
        cases.push({ data: dataFor([r.referenceName], r.filePath), ref: r, text: twins.length ? twins[rnd.int(twins.length)].id : null });
        break;
      }
      case 'enclosingScopeStartLine': {
        if (!r) break;
        cases.push({ data: dataFor([r.referenceName], r.filePath), ref: r });
        break;
      }
      case 'isStdMethodName': case 'stdMethodNames': case 'receiverLink': case 'splitCamelCase': case 'flatWord': case 'namesExternalType':
      case 'isMethodOwnerKind2': {
        if (!r) break;
        cases.push({ text: r.referenceName, text2: r.language });
        break;
      }
      default: {
        // The rest take a reference and a context, or a node and a context: the project's reference and its file.
        if (!r) break;
        cases.push({ data: dataFor([r.referenceName], r.filePath), ref: r, node: n ?? undefined, text: null });
      }
    }
  }
  return cases.filter((c) => c);
}

const total = { projects: 0, units: 0, cases: 0, differences: 0 };
const report = [];
for (const src of projects) {
  const rnd = rng(20261211);
  const name = basename(src);
  const info = await runProject(src, rnd);
  total.projects++;
  let diffs = 0;
  let cases = 0;
  for (const [u, v] of Object.entries(info.units)) {
    diffs += v.differences;
    cases += v.cases;
    total.units += 1;
    console.log(`  ${name} ${u}: ${v.cases} cases, ${v.differences} differences, ${v.trues} true`);
  }
  total.cases += cases;
  total.differences += diffs;
  console.log(`${name}: ${info.files} files, ${info.nodes} nodes, ${info.refs} calls, ${cases} cases, ${diffs} differences`);
  report.push({ project: name, ...info });
}
if (out) writeFileSync(out, JSON.stringify({ total, report }, null, 1));
console.log(`projects ${total.projects}, cases ${total.cases}, differences ${total.differences}`);
process.exit(total.differences ? 1 : 0);
