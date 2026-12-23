/**
 * A script under `scripts/` that a test imports, directly or through another
 * script, must not start with a `#!` line.
 *
 * On a CRLF checkout (Git for Windows' default `core.autocrlf=true`), Vite's SSR transform does not
 * see the shebang (its pattern `/^#!.*\n/` stops at the `\r`) and writes its own lines before it.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '..');
const TESTS = path.join(ROOT, '__tests__');
const SCRIPTS = path.join(ROOT, 'scripts');
const SCRIPT_FILE = /\.(?:mjs|js|cjs)$/;

/** Every file under `dir` whose name `keep` accepts. */
function filesUnder(dir: string, keep: (name: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') out.push(...filesUnder(full, keep));
    } else if (keep(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/** The relative module specifiers a source names: `from '…'`, `import '…'`, `import('…')`, `require('…')`. */
function relativeSpecifiers(source: string): string[] {
  const found: string[] = [];
  for (const line of source.split(/\r?\n/)) {
    for (const m of line.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)(['"])(\.{1,2}\/[^'"]+)\1/g)) {
      found.push(m[2]!);
    }
  }
  return found;
}

/** The scripts under `scripts/` a file imports by a relative specifier that exists, resolved. */
function importedScripts(file: string): string[] {
  const out: string[] = [];
  for (const spec of relativeSpecifiers(fs.readFileSync(file, 'utf8'))) {
    const target = path.resolve(path.dirname(file), ...spec.split('/'));
    if (target.startsWith(SCRIPTS + path.sep) && SCRIPT_FILE.test(target) && fs.existsSync(target)) out.push(target);
  }
  return out;
}

describe('scripts a test imports', () => {
  it('finds the imports it is meant to follow', () => {
    const specs = relativeSpecifiers("import { a } from '../scripts/x.mjs';\r\nconst b = await import('./y.js');\r\nimport './z.cjs';\nconst c = require(\"../w.js\");\n");
    expect(specs).toEqual(['../scripts/x.mjs', './y.js', './z.cjs', '../w.js']);
  });

  it('none starts with a #! line, through every chain of imports', () => {
    const tests = filesUnder(TESTS, (name) => name.endsWith('.ts'));
    expect(tests.length).toBeGreaterThan(100);
    const reachedFrom = new Map<string, string>();
    const queue: [string, string][] = [];
    for (const test of tests) for (const script of importedScripts(test)) queue.push([script, test]);
    while (queue.length > 0) {
      const [script, from] = queue.shift()!;
      if (reachedFrom.has(script)) continue;
      reachedFrom.set(script, from);
      for (const next of importedScripts(script)) queue.push([next, script]);
    }
    // At least the shared cases of the resolution suite are reached this way.
    expect([...reachedFrom.keys()].map((f) => path.relative(ROOT, f).split(path.sep).join('/'))).toContain('scripts/kernel-resolve-cases.mjs');
    const withShebang = [...reachedFrom]
      .filter(([script]) => fs.readFileSync(script, 'utf8').startsWith('#!'))
      .map(([script, from]) => `${path.relative(ROOT, script)} (imported by ${path.relative(ROOT, from)})`);
    expect(withShebang).toEqual([]);
  });
});
