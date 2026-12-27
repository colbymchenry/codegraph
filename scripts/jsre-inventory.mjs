/**
 * The inventory of the regular expressions of the resolution layer
 * (docs/design/kernel-js-semantics.md).
 *
 * Reads every TypeScript file under `src/resolution/` with the TypeScript
 * compiler's parser and lists:
 *
 *   - every regular-expression literal, and every `new RegExp(…)` /
 *     `RegExp(…)` whose source is a literal string (a quoted string or a
 *     template with no substitution) and whose flags are absent or literal:
 *     file, line, source, flags, and the operations it is used with where
 *     the code shows it (`.test(`, `.exec(`, `.match(`, `.matchAll(`,
 *     `.replace(`, `.replaceAll(`, `.split(`, `.search(`, `lastIndex`), read
 *     at the literal itself or, for a literal bound to a name (a `const`, a
 *     class property, an object key), at every use of that name in its file;
 *   - apart: every `new RegExp(…)` whose source is built at run time (a
 *     template with substitutions, a concatenation, a variable);
 *   - apart, as left out: the files of `NOT_PORTED` (code that is not to be
 *     ported, with the reason) and their patterns.
 *
 * With the native kernel built (`scripts/build-kernel.sh`) it says for each
 * pattern which tier the kernel puts it in (`translated` to the regex crate,
 * `fallback` to the ECMAScript engine, `hand` written) and, for a refusal,
 * why; with `--no-kernel` (or no binary) the tiers are left out.
 *
 * Usage:
 *   node scripts/jsre-inventory.mjs                 # totals on stdout
 *   node scripts/jsre-inventory.mjs --json out.json # the full list as JSON
 *   node scripts/jsre-inventory.mjs --list          # one line per pattern
 *   node scripts/jsre-inventory.mjs --root <dir>    # another folder than src/resolution
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const OPS = new Set(['test', 'exec', 'match', 'matchAll', 'replace', 'replaceAll', 'split', 'search']);
/** String methods that take the pattern as their first argument. */
const STRING_OPS = new Set(['match', 'matchAll', 'replace', 'replaceAll', 'split', 'search']);
/** RegExp methods called on the pattern. */
const REGEXP_OPS = new Set(['test', 'exec']);

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(p));
    else if (/\.(ts|mts|cts)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(p);
  }
  return out.sort();
}

/** The literal text of a string-like node, or undefined when it is built at run time. */
function literalText(node) {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return literalText(node.expression);
  return undefined;
}

/** The raw source of a template literal with no substitution: `String.raw`-free, so `text` (cooked) is the RegExp source. */

/** The operations the code applies to the expression `node` (a literal, or a use of a name bound to one). */
function opsAt(node) {
  const ops = new Set();
  let n = node;
  while (n.parent && (ts.isParenthesizedExpression(n.parent) || ts.isAsExpression(n.parent) || ts.isNonNullExpression(n.parent))) n = n.parent;
  const p = n.parent;
  if (!p) return ops;
  // re.test(...) / re.exec(...) / re.lastIndex
  if (ts.isPropertyAccessExpression(p) && p.expression === n) {
    const name = p.name.text;
    if (REGEXP_OPS.has(name) && p.parent && ts.isCallExpression(p.parent)) ops.add(name);
    else if (name === 'lastIndex') ops.add('lastIndex');
    else if (name === 'source' || name === 'flags') ops.add(name);
    else if (name === Symbol.toString()) ops.add(name);
  }
  // s.replace(re, …), s.split(re), …
  if (ts.isCallExpression(p) && p.arguments[0] === n && ts.isPropertyAccessExpression(p.expression)) {
    const name = p.expression.name.text;
    if (STRING_OPS.has(name)) ops.add(name);
  }
  return ops;
}

/** The name a literal is bound to in its file, if any: `const X = /…/`, `X: /…/`, `static X = /…/`. */
function boundName(node) {
  let n = node;
  while (n.parent && (ts.isParenthesizedExpression(n.parent) || ts.isAsExpression(n.parent) || ts.isSatisfiesExpression?.(n.parent))) n = n.parent;
  const p = n.parent;
  if (!p) return undefined;
  if (ts.isVariableDeclaration(p) && p.initializer === n && ts.isIdentifier(p.name)) return p.name.text;
  if (ts.isPropertyDeclaration(p) && p.initializer === n && (ts.isIdentifier(p.name) || ts.isPrivateIdentifier(p.name))) return p.name.text;
  if (ts.isPropertyAssignment(p) && p.initializer === n && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) return p.name.text;
  return undefined;
}

function scanFile(file) {
  const text = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const rel = path.relative(REPO, file).split(path.sep).join('/');
  const patterns = [];
  const dynamic = [];
  const uses = new Map(); // name -> nodes using it (identifiers and property names)

  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) {
      const raw = node.text;
      const last = raw.lastIndexOf('/');
      patterns.push({ node, file: rel, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, source: raw.slice(1, last), flags: raw.slice(last + 1), kind: 'literal' });
    } else if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && ts.isIdentifier(node.expression) && node.expression.text === 'RegExp') {
      const a = node.arguments ?? [];
      const src = literalText(a[0]);
      const flags = a.length > 1 ? literalText(a[1]) : '';
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      if (src !== undefined && flags !== undefined) patterns.push({ node, file: rel, line, source: src, flags, kind: 'new-literal' });
      else dynamic.push({ file: rel, line, expression: node.getText(sf).replace(/\s+/g, ' ').slice(0, 200) });
    }
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      const p = node.parent;
      // A use: an identifier in an expression, or `this.X` / `Class.X`.
      let use = node;
      if (p && ts.isPropertyAccessExpression(p) && p.name === node) use = p;
      if (!uses.has(node.text)) uses.set(node.text, []);
      uses.get(node.text).push(use);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  for (const pat of patterns) {
    const ops = opsAt(pat.node);
    const name = boundName(pat.node);
    if (name) {
      pat.boundTo = name;
      for (const use of uses.get(name) ?? []) for (const op of opsAt(use)) ops.add(op);
    }
    pat.ops = [...ops].filter((o) => OPS.has(o) || o === 'lastIndex').sort();
    delete pat.node;
  }
  return { patterns, dynamic };
}

function loadKernel(noKernel) {
  if (noKernel) return undefined;
  const p = path.join(REPO, 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
  if (!fs.existsSync(p)) return undefined;
  const k = require(p);
  if (typeof k.debugJsRegexInfo !== 'function') return undefined;
  // \p{…} reads the running Node's Unicode version's tables.
  if (typeof k.setUnicodeVersion === 'function') k.setUnicodeVersion(process.versions.unicode);
  // Tiers are judged under the running V8 (every pattern is refused under a V8 the proof has not run under).
  if (typeof k.setV8Version === 'function') k.setV8Version(process.versions.v8);
  return k;
}

/**
 * The files under `src/resolution/` that hold no code to be ported, so their
 * patterns are not the layer's: the inventory reads them, counts their
 * patterns, and lists them apart as left out (never dropped silently).
 * Each needs its reason. A file that only hosts resolution (the worker pool)
 * stays in: it holds no pattern today, and one added there is proven.
 */
export const NOT_PORTED = new Map([
  [
    'src/resolution/kernel-route.ts',
    'the route between a resolution function and its port: it calls the kernel and stays TypeScript while both engines run',
  ],
]);

/**
 * Every pattern under `root` (default `src/resolution`): `{ files, patterns, dynamic, leftOut }`,
 * each pattern `{ file, line, source, flags, kind, ops, boundTo?, v8Error? }`; `leftOut`:
 * `{ file, reason, patterns }` for each file of `NOT_PORTED` found under `root`.
 */
export function inventory(root = path.join(REPO, 'src', 'resolution')) {
  const files = walkFiles(root);
  const all = [];
  const dynamic = [];
  const leftOut = [];
  for (const f of files) {
    const r = scanFile(f);
    const rel = path.relative(REPO, f).split(path.sep).join('/');
    if (NOT_PORTED.has(rel)) {
      leftOut.push({ file: rel, reason: NOT_PORTED.get(rel), patterns: r.patterns.map((p) => `${p.line}: /${p.source}/${p.flags}`) });
      continue;
    }
    all.push(...r.patterns);
    dynamic.push(...r.dynamic);
  }
  // V8's own verdict on the syntax: a literal TypeScript parsed may still be refused by the engine.
  for (const p of all) {
    try {
      new RegExp(p.source, p.flags);
    } catch (e) {
      p.v8Error = String(e.message);
    }
  }
  return { files, patterns: all, dynamic, leftOut };
}

/** The left-out files as lines of output. */
export function leftOutLines(leftOut) {
  const lines = [`left out (no code to be ported): ${leftOut.length} file(s)`];
  for (const l of leftOut) {
    lines.push(`  ${l.file}: ${l.reason}; ${l.patterns.length} pattern(s)${l.patterns.length ? ': ' + l.patterns.join(', ') : ''}`);
  }
  return lines;
}

function main() {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const ROOT = path.resolve(REPO, opt('--root') ?? 'src/resolution');
  const JSON_OUT = opt('--json');
  const LIST = args.includes('--list');
  const { files, patterns: all, dynamic, leftOut } = inventory(ROOT);
  const kernel = loadKernel(args.includes('--no-kernel'));
  if (kernel) {
    for (const p of all) {
      const info = JSON.parse(kernel.debugJsRegexInfo(p.source, p.flags));
      p.tier = info.tier;
      if (info.reason) p.reason = info.reason;
    }
  }

  // Totals.
  const byKey = (xs, key) => {
    const m = new Map();
    for (const x of xs) {
      const k = key(x);
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return [...m.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
  };
  const distinct = new Set(all.map((p) => `/${p.source}/${p.flags}`));
  const lines = [];
  lines.push(`root: ${path.relative(REPO, ROOT) || '.'}  files: ${files.length}`);
  lines.push(`patterns: ${all.length} (literals ${all.filter((p) => p.kind === 'literal').length}, new RegExp with a literal source ${all.filter((p) => p.kind === 'new-literal').length}); distinct source+flags: ${distinct.size}`);
  lines.push(`new RegExp built at run time: ${dynamic.length}`);
  lines.push(...leftOutLines(leftOut));
  lines.push(`with a lookbehind: ${all.filter((p) => /\(\?<[=!]/.test(p.source)).length}; refused by V8 itself: ${all.filter((p) => p.v8Error).length}`);
  lines.push('flags: ' + byKey(all, (p) => p.flags || '(none)').map(([k, n]) => `${k} ${n}`).join(', '));
  lines.push('operations seen: ' + byKey(all.flatMap((p) => (p.ops.length ? p.ops : ['(none visible)'])), (o) => o).map(([k, n]) => `${k} ${n}`).join(', '));
  if (kernel) {
    lines.push('tier: ' + byKey(all, (p) => p.tier).map(([k, n]) => `${k} ${n}`).join(', '));
    const distinctTier = new Map();
    for (const p of all) distinctTier.set(`/${p.source}/${p.flags}`, p.tier);
    lines.push('tier (distinct source+flags): ' + byKey([...distinctTier.values()], (t) => t).map(([k, n]) => `${k} ${n}`).join(', '));
    lines.push('refusal reasons:');
    for (const [k, n] of byKey(all.filter((p) => p.reason), (p) => p.reason.replace(/ at \d+.*$/, ''))) lines.push(`  ${String(n).padStart(5)}  ${k}`);
    lines.push('by file (patterns, translated, fallback, hand):');
    const files2 = byKey(all, (p) => p.file);
    for (const [f, n] of files2) {
      const ps = all.filter((p) => p.file === f);
      lines.push(`  ${String(n).padStart(5)} ${String(ps.filter((p) => p.tier === 'translated').length).padStart(5)} ${String(ps.filter((p) => p.tier === 'fallback').length).padStart(5)} ${String(ps.filter((p) => p.tier === 'hand').length).padStart(3)}  ${f}`);
    }
  } else {
    lines.push('tier: not computed (no kernel binary with debugJsRegexInfo; run scripts/build-kernel.sh)');
    lines.push('by file:');
    for (const [f, n] of byKey(all, (p) => p.file)) lines.push(`  ${String(n).padStart(5)}  ${f}`);
  }
  lines.push('built at run time:');
  for (const d of dynamic) lines.push(`  ${d.file}:${d.line}  ${d.expression}`);
  console.log(lines.join('\n'));

  if (LIST) {
    for (const p of all) console.log(`${p.file}:${p.line}\t/${p.source}/${p.flags}\t${p.ops.join(',') || '-'}\t${p.tier ?? ''}\t${p.reason ?? ''}`);
  }
  if (JSON_OUT) {
    fs.writeFileSync(JSON_OUT, JSON.stringify({ root: path.relative(REPO, ROOT), files: files.length, patterns: all, dynamic, leftOut }, null, 1));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
