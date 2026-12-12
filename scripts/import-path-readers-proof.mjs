// The config readers of resolveImportPath's Python branch (import-resolver.ts:
// iniTables, tomlPathList, iniPathList, pythonImportRootAt, pyrightExtraPaths,
// declaredPythonImportPaths, declaredPythonRoots), each against its port in
// the native kernel (codegraph-kernel/src/resolve/python_modules.rs, jsonc.rs),
// on texts made of the readers' own vocabulary: table headers of every kind,
// the keys they read, quotes, brackets, comments, `\n`, `\r\n`, a lone `\r`,
// U+2028, white space, folder names that climb, are absolute or hold a
// variable, a non-ASCII letter and a lone surrogate.
//
//   node scripts/import-path-readers-proof.mjs [--count N] [--seed S]
//
// Every answer is compared as JSON text (`null` where the port is not exact,
// counted apart and never compared away). Exits 1 on a difference.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const VOCABULARY = [
  '[tool.pytest.ini_options]', '[tool.pytest]', '[pytest]', '[tool:pytest]', '[[tool.pyright.executionEnvironments]]', '[tool.pyright]',
  '[tool.basedpyright]', '[tool.setuptools.packages.find]', '[tool.setuptools.package-dir]', '[tool.setuptools]', '[tool.poetry]',
  '[tool.hatch.build.targets.wheel]', '[options]', '[options.packages.find]', '[ "tool.pyright" ]', '[a] # c', '[x]]',
  'pythonpath', '"pythonpath"', 'extraPaths', "'extraPaths'", 'where', 'packages', 'package-dir', 'package_dir', 'from', '""', "''",
  ' = ', '=', ':', ' ', '\t', '[', ']', '{', '}', '"', "'", '"""', ',', '#', ';', ' #x', '\n', '\n', '\r\n', '\r', ' ',
  'src', 'lib', '../x', '..', '.', './', '/abs', '~', '$X', 'C:', '\\', 'tests', 'é', '\uD800', 'a b', '"src"', "'lib'", '\\"',
];

/** The TypeScript readers and their kernel steps: [name, reference(text, arg), step, arg]. */
export function readers(internals, declaredPythonImportPaths) {
  const { iniTables, tomlPathList, iniPathList, pythonImportRootAt, pyrightExtraPaths, declaredPythonRoots } = internals;
  const filesOf = (text) => {
    // A text cut in three: pyproject.toml, setup.cfg, and one tool file.
    const a = Math.floor(text.length / 3);
    return { 'pyproject.toml': text.slice(0, a), 'setup.cfg': text.slice(a, 2 * a), 'pytest.ini': text.slice(2 * a) };
  };
  const read = (files) => (name) => (Object.prototype.hasOwnProperty.call(files, name) ? files[name] : null);
  return [
    ['iniTables', (t) => iniTables(t), 'iniTables', ''],
    ['tomlPathList pythonpath', (t) => tomlPathList(t, 'pythonpath', false), 'tomlPathList', 'pythonpath'],
    ['tomlPathList pythonpath split', (t) => tomlPathList(t, 'pythonpath', true), 'tomlPathList', 'pythonpath!'],
    ['tomlPathList extraPaths', (t) => tomlPathList(t, 'extraPaths', false), 'tomlPathList', 'extraPaths'],
    ['iniPathList', (t) => iniPathList(t), 'iniPathList', ''],
    ['pythonImportRootAt', (t) => pythonImportRootAt('svc/tests', t), 'pythonImportRootAt', 'svc/tests'],
    ['pythonImportRootAt top', (t) => pythonImportRootAt('', t), 'pythonImportRootAt', ''],
    ['pyrightExtraPaths', (t) => pyrightExtraPaths(read({ 'pyrightconfig.json': t })), 'pyrightExtraPaths', ''],
    ['declaredPythonImportPaths', (t) => declaredPythonImportPaths(read(filesOf(t))), 'declaredPythonImportPaths', null],
    ['declaredPythonRoots', (t) => declaredPythonRoots(read(filesOf(t)), 'svc'), 'declaredPythonRoots', 'svc\0posix'],
  ].map(([name, ref, step, arg]) => ({ name, ref, step, arg, files: step === 'declaredPythonImportPaths' || step === 'declaredPythonRoots' ? filesOf : null }));
}

/** JSON as the kernel writes it: arrays of strings, `[name, body]` pairs, `{root, reach}`. */
export function asJson(v) {
  return JSON.stringify(v);
}

/** Compare one reader on texts: { calls, notExact, diffs }. */
export function compareReader(kernel, r, texts, limit = 5) {
  const inputs = r.files ? texts.map((t) => JSON.stringify(r.files(t))) : texts;
  const out = JSON.parse(kernel.debugResolveStep(`json:${r.step}`, JSON.stringify(inputs), r.arg ?? ''));
  const diffs = [];
  let notExact = 0;
  for (let i = 0; i < texts.length; i++) {
    if (out[i] === null && r.step !== 'pythonImportRootAt') {
      notExact++;
      continue;
    }
    let want;
    try {
      want = asJson(r.ref(texts[i]));
    } catch (e) {
      want = `threw ${e}`;
    }
    const got = JSON.stringify(out[i]);
    if (want !== got) {
      if (diffs.length < limit) diffs.push(`${r.name} ${JSON.stringify(texts[i])}: reference ${want}, kernel ${got}`);
    }
  }
  return { calls: texts.length, notExact, diffs };
}

function rng(seed) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 4294967296;
  };
}

/** Random texts of the vocabulary, up to `max` tokens each. */
export function randomTexts(n, seed, max = 40) {
  const rand = rng(seed);
  const out = [];
  for (let i = 0; i < n; i++) {
    const k = Math.floor(rand() * max);
    let s = '';
    for (let j = 0; j < k; j++) s += VOCABULARY[Math.floor(rand() * VOCABULARY.length)];
    out.push(s);
  }
  return out;
}

function main() {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : dflt;
  };
  const count = Number(opt('--count', '1000000'));
  const seed = Number(opt('--seed', '1'));
  const { getKernel } = require('../dist/extraction/kernel/loader.js');
  const ir = require('../dist/resolution/import-resolver.js');
  const kernel = getKernel();
  if (!kernel?.debugResolveStep) {
    console.error('no kernel');
    process.exit(2);
  }
  let bad = 0;
  const BATCH = 5000;
  for (const r of readers(ir.IMPORT_PATH_INTERNALS_FOR_TESTS, ir.declaredPythonImportPaths)) {
    const t0 = Date.now();
    let calls = 0;
    let notExact = 0;
    let diffs = 0;
    for (let done = 0; done < count; done += BATCH) {
      const texts = randomTexts(Math.min(BATCH, count - done), seed * 1_000_003 + done);
      const res = compareReader(kernel, r, texts);
      calls += res.calls;
      notExact += res.notExact;
      diffs += res.diffs.length;
      for (const d of res.diffs) console.log('  DIFF ' + d);
    }
    bad += diffs;
    console.log(`${r.name}: ${calls} texts, ${notExact} not exact, ${diffs} differences (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  }
  console.log(bad === 0 ? 'READERS: no difference' : `READERS: ${bad} differences`);
  process.exit(bad === 0 ? 0 : 1);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) main();
