// Growth of resolveViaImport's readers of a whole text, on each reader's worst
// shapes: the PORT alone, inside the kernel (`debugResolveStep('time:…')`: no
// crossing, the answer written as JSON included), at 0.3, 1.2 and 3.9 million
// UTF-16 units; and the REFERENCE's own function (scripts/resolve-via-import-
// readers.mjs) at 10,000, 40,000 and 160,000 units, where a size is skipped
// once the last one took over 3 s (a reader that is not linear would take
// hours at the port's sizes). The fastest of three runs each.
//
//   node scripts/resolve-via-import-readers-growth.mjs [shape…]
//
// Printed per shape: the times and the ratio of the largest size to the
// smallest (13 for the port's sizes and 16 for the reference's when linear).
import { createRequire } from 'node:module';
import { referenceReaders } from './resolve-via-import-readers.mjs';

const require = createRequire(import.meta.url);
const { getKernel } = require('../dist/extraction/kernel/loader.js');
const kernel = getKernel();

/** A text of about `n` units: `head`, then `unit` repeated, then `tail`. */
const fill = (n, unit, head = '', tail = '') => head + unit.repeat(Math.max(1, Math.floor((n - head.length - tail.length) / unit.length))) + tail;

// Each shape: the reader, its argument, and the text of about n units.
const SHAPES = {
  'member: blanks after a binding': ['viaExportAliases', '', (n) => fill(n, ' ', 'exports.a = a', 'x\n')],
  'member: blanks ; blanks after a binding': ['viaExportAliases', '', (n) => fill(n, ' ', 'exports.a = a', `;${' '.repeat(1000)}x\n`)],
  'member: bindings each with 1,000 blanks': ['viaExportAliases', '', (n) => fill(n, `exports.a = a${' '.repeat(1000)}x\n`)],
  'commonjs: blanks after the binding': ['viaCommonJsDefault', '', (n) => fill(n, ' ', 'module.exports = a', 'x\n')],
  'commonjs: lines each with 1,000 blanks': ['viaCommonJsDefault', '', (n) => fill(n, `module.exports = a${' '.repeat(1000)}x\n`)],
  'commonjs: require( never closed': ['viaCommonJsDefault', '', (n) => fill(n, "module.exports = require('a\n")],
  'clause: export { never closed': ['viaExportAliases', '', (n) => fill(n, 'export { b, c\n')],
  'clause: many export { before one } from': ['viaExportAliases', '', (n) => fill(n, 'export { a, b\n', '', `}${' '.repeat(1000)}from 'x';\n`)],
  'clause: export { } then white space, many': ['viaExportAliases', '', (n) => fill(n, `export { a }${' \n'.repeat(500)}from 'x'\n`)],
  'object: module.exports = { never closed': ['viaExportAliases', '', (n) => fill(n, 'module.exports = { a, b\n')],
  'heads: export default a, 2,000 blanks': ['viaDefaultHeads', '', (n) => fill(n, `export default a${' '.repeat(2000)}x\n`)],
  'heads: export default ( never closed': ['viaDefaultHeads', '', (n) => fill(n, 'export default (a, (b\n')],
  'heads: export default, short': ['viaDefaultHeads', '', (n) => fill(n, 'export default a\n')],
  'says: export export …': ['viaSaysExportDefault', '', (n) => fill(n, 'export ')],
  'esm: export and line ends': ['viaEsmDefaultExport', '', (n) => fill(n, 'export\n\n')],
  '__all__ = [ never closed': ['viaAllNames', '', (n) => fill(n, "__all__ = ['a', 'b'\n")],
  '__all__ = [ lines sharing one ]': ['viaAllNames', '', (n) => fill(n, "__all__ = ['a', 'b'\n", '', ']\n')],
  '__all__ lines': ['viaAllNames', '', (n) => fill(n, "__all__ += ['x']\n")],
  "declare module 'x' { never closed": ['viaAmbientModules', '', (n) => fill(n, "declare module 'x' {\n  export { a as b, c }\n")],
  'tokenizer: unclosed template': ['viaAmbientModules', '', (n) => fill(n, 'a { b ', "declare module 'x' {\n`")],
  'tokenizer: unclosed strings': ['viaAmbientModules', '', (n) => fill(n, "'a { b\n", "declare module 'x' {\n")],
  'tokenizer: unclosed block comment': ['viaAmbientModules', '', (n) => fill(n, 'a { b ', "declare module 'x' {\n/*")],
  'namespace headers with no brace': ['viaNamespaceBlocks', 'false', (n) => fill(n, 'namespace A.B.C\n')],
  'namespace blocks, many': ['viaNamespaceBlocks', 'true', (n) => fill(n, 'namespace A { }\n')],
  'pubspec: 100,000 keys, no name': ['viaPubspecName', '', (n) => fill(n, 'key: value\n')],
  'pubspec: keys and a dependency': ['viaYamlPathDependencies', 'dep', (n) => fill(n, '  other: 1\n', 'dependencies:\n  dep:\n', '    path: ../x\n')],
  'pubspec: a staircase of the key': ['viaYamlPathDependencies', 'dep', (n) => {
    let s = '';
    for (let i = 1; s.length < n; i++) s += `${' '.repeat(i)}dep:\n`;
    return s;
  }],
  'pubspec: # comments after blanks': ['viaYamlPathDependencies', 'dep', (n) => `  dep: ${fill(n, ' #')} \n`],
};

const PORT_SIZES = [300_000, 1_200_000, 3_900_000];
const REF_SIZES = [10_000, 40_000, 160_000];

function timePort(name, text, arg) {
  const input = JSON.stringify(text);
  return Math.min(...[0, 1, 2].map(() => Number(kernel.debugResolveStep(`time:${name}`, input, arg))));
}

function timeReference(name, text, arg) {
  const f = referenceReaders()[name];
  const t = [];
  for (let k = 0; k < 3; k++) {
    const t0 = process.hrtime.bigint();
    f(text, arg);
    t.push(Number(process.hrtime.bigint() - t0) / 1e6);
    if (t[0] > 3000) break;
  }
  return Math.min(...t);
}

const wanted = process.argv.slice(2);
for (const [label, [name, arg, make]] of Object.entries(SHAPES)) {
  if (wanted.length && !wanted.some((w) => label.includes(w))) continue;
  const port = PORT_SIZES.map((n) => timePort(name, make(n), arg));
  const ref = [];
  for (const n of REF_SIZES) {
    if (ref.length && ref[ref.length - 1] > 3000) {
      ref.push(null);
      continue;
    }
    ref.push(timeReference(name, make(n), arg));
  }
  const ratio = (a) => (a[0] && a[2] ? `x${(a[2] / a[0]).toFixed(1)}` : 'x-');
  const fmt = (a) => a.map((x) => (x === null ? 'skipped' : x.toFixed(2))).join(' / ');
  console.log(`${label.padEnd(44)} port ${fmt(port)} ms (${ratio(port)})   reference ${fmt(ref)} ms (${ratio(ref)})`);
}
