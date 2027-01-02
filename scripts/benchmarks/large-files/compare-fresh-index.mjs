#!/usr/bin/env node
// Compare two fresh indexes. Build both Linux x64 bundles in separate checkouts:
//   npm ci && npm run build:kernel && bash scripts/build-bundle.sh linux-x64 v24.22.1
// Extract each release/codegraph-linux-x64.tar.gz into a different directory.
// Set before and after to their respective extracted codegraph-linux-x64 roots.
// From the candidate checkout:
//   "$after/node" scripts/benchmarks/large-files/compare-fresh-index.mjs "$before" "$after"
// Add --wasm to exercise WebAssembly extraction.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [beforePath, afterPath, mode, extra] = process.argv.slice(2);
if (!beforePath || !afterPath || (mode !== undefined && mode !== '--wasm') || extra !== undefined) {
  console.error('usage: compare-fresh-index.mjs <baseline bundle dir> <candidate bundle dir> [--wasm]');
  process.exit(2);
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function resolveBundle(path) {
  const root = realpathSync(path);
  assert(statSync(root).isDirectory(), `expected an extracted Linux x64 bundle directory: ${path}`);
  const node = realpathSync(join(root, 'node'));
  const entry = realpathSync(join(root, 'lib', 'dist', 'bin', 'codegraph.js'));
  const identity = statSync(entry, { bigint: true });
  assert(statSync(node).isFile() && identity.isFile(), `bundle runtime and CLI entry must be files: ${root}`);
  return { node, entry, identity };
}

const before = resolveBundle(beforePath);
const after = resolveBundle(afterPath);
assert(
  before.entry !== after.entry && !sameFile(before.identity, after.identity),
  'baseline and candidate share the same bundle entry point'
);
const wasm = mode === '--wasm';

const scratch = mkdtempSync(join(tmpdir(), 'codegraph-fresh-index-'));
const checkout = join(scratch, 'checkout');
const home = join(scratch, 'home');
mkdirSync(join(checkout, 'src'), { recursive: true });
mkdirSync(home);
const env = {
  PATH: process.env.PATH,
  HOME: home,
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_CACHE_HOME: join(home, '.cache'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
  CODEGRAPH_KERNEL: wasm ? '0' : '1',
  CODEGRAPH_NO_DAEMON: '1',
  CODEGRAPH_TELEMETRY: '0',
  DO_NOT_TRACK: '1',
  NO_COLOR: '1',
};

function run(command, args, label, childEnv = env) {
  const result = spawnSync(command, args, { cwd: checkout, env: childEnv });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${label}: ${result.stderr}\n${result.stdout}`);
  return result;
}

const caller = [
  'import { fixtureAnchor } from "./core";',
  'export function fixtureCaller() { return fixtureAnchor(); }',
  'export function fixtureAmbiguous() { return fixtureCaller(); }',
  '',
].join('\n');
const callerPath = join(checkout, 'src', 'caller.ts');
writeFileSync(callerPath, caller);
writeFileSync(join(checkout, 'src', 'core.ts'), [
  'export function fixtureLeaf(value: number) { return value + 1; }',
  'export function fixtureAnchor() { return fixtureLeaf(2); }',
  'export function fixtureUnresolved() { return unknownFixtureTarget(); }',
  'export function fixtureAmbiguous() { return fixtureAnchor(); }',
  '',
].join('\n'));
writeFileSync(join(checkout, 'src', 'caller.test.ts'), [
  'import { fixtureCaller } from "./caller";',
  'export function fixtureTest() { return fixtureCaller() === 3; }',
  '',
].join('\n'));
run('git', ['init', '-q'], 'git init');
run('git', ['add', 'src'], 'git add');

const reads = [
  ['files', '--format', 'flat'],
  ['query', 'fixtureAnchor'],
  ['explore', 'fixtureCaller fixtureAnchor'],
  ['node', 'fixtureAnchor', '--file', 'src/core.ts'],
  ['callers', 'fixtureAnchor', '--file', 'src/core.ts'],
  ['callees', 'fixtureCaller', '--file', 'src/caller.ts'],
  ['impact', 'fixtureAmbiguous', '--json'],
  ['affected', 'src/caller.ts', '--json'],
];
const callers = reads.findIndex(([action]) => action === 'callers');
const affected = reads.findIndex(([action]) => action === 'affected');
const dumpGraph = fileURLToPath(new URL('../../dump-graph.mjs', import.meta.url));
const indexDir = join(checkout, '.codegraph');

function fixtureFunction(rows, name, path) {
  const matches = rows.filter(row => row.kind === 'function' && row.name === name && row.file_path === path);
  assert.equal(matches.length, 1, `graph dump did not contain exactly one ${name} function in ${path}`);
  assert(rows.some(row => row.path === path && row.node_count > 0), `graph dump did not contain a populated file record for ${path}`);
  return matches[0].id;
}

function fixtureCallEdge(graphText) {
  const rows = graphText.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  const source = fixtureFunction(rows, 'fixtureCaller', 'src/caller.ts');
  const target = fixtureFunction(rows, 'fixtureAnchor', 'src/core.ts');
  fixtureFunction(rows, 'fixtureTest', 'src/caller.test.ts');
  const calls = rows.filter(row => row.kind === 'calls' && row.source === source && row.target === target);
  assert(calls.length <= 1, 'graph dump contained duplicate fixture call edges');
  return calls[0];
}

function capture(bundle, name, expectCall) {
  function invoke(args, childEnv = env) {
    const label = `${name} ${args.join(' ')}`;
    return run(
      bundle.node,
      ['--liftoff-only', '--disable-warning=ExperimentalWarning', '--max-semi-space-size=16', bundle.entry, ...args],
      label,
      childEnv
    );
  }
  const init = invoke(['init', '--yes', '--local-only'], { ...env, CODEGRAPH_SYNTH_TIMINGS: '1' });
  writeFileSync(join(scratch, `${name}.init.stderr`), init.stderr);
  const evidence = init.stderr.toString().match(/^\[store-timing\] bundles=(\d+) \(kernel=(\d+)\)(?: |$)/m);
  assert(evidence, `${name} init returned no parser evidence`);
  const bundles = Number(evidence[1]);
  const nativeBundles = Number(evidence[2]);
  assert.equal(bundles, 3, `${name} init did not store all three fixture files`);
  const expectedNative = wasm ? 0 : bundles;
  assert.equal(nativeBundles, expectedNative, `${name} init expected ${expectedNative} native bundles, observed ${nativeBundles}`);
  console.log(`${name} init: ${bundles} bundles, ${nativeBundles} native`);
  const graph = run(process.execPath, [dumpGraph, join(indexDir, 'codegraph.db'), '--stable-files'], name).stdout;
  const graphText = graph.toString();
  for (const table of ['files', 'nodes', 'edges', 'refs']) {
    assert.match(graphText, new RegExp(`^== ${table} \\([1-9][0-9]*\\)$`, 'm'), `${name} returned no ${table}`);
  }
  const callEdge = fixtureCallEdge(graphText);
  assert.equal(callEdge !== undefined, expectCall, expectCall
    ? `${name} graph is missing fixture call edge fixtureCaller -> fixtureAnchor`
    : `${name} graph retained fixture call edge fixtureCaller -> fixtureAnchor`);
  const answers = reads.map(args => invoke(args));
  assert.equal(
    answers[callers].stdout.includes('fixtureCaller'),
    expectCall,
    `${name} callers output ${expectCall ? 'did not find' : 'retained'} the fixture caller`
  );
  assert(
    JSON.parse(answers[affected].stdout.toString()).affectedTests?.includes('src/caller.test.ts'),
    `${name} affected output did not include src/caller.test.ts`
  );
  for (const [i, { stdout, stderr }] of answers.entries()) {
    assert(stdout.length > 0, `${name} returned no output from ${reads[i].join(' ')}`);
    writeFileSync(join(scratch, `${name}-${i}.stdout`), stdout);
    writeFileSync(join(scratch, `${name}-${i}.stderr`), stderr);
  }
  writeFileSync(join(scratch, `${name}.graph`), graph);
  renameSync(indexDir, join(scratch, `${name}.index`));
  return { graph, graphText, callEdge, answers };
}

function sameGraph(a, b) {
  return a.equals(b);
}

function checkEdgeOnlyControl(baseline, candidate) {
  const lines = candidate.graphText.split('\n');
  const rowIndex = lines.indexOf(JSON.stringify(candidate.callEdge));
  assert(rowIndex !== -1, 'could not find the fixture call in the edge table');
  assert(Number.isInteger(candidate.callEdge.line), 'fixture call edge has no source line');
  lines[rowIndex] = JSON.stringify({ ...candidate.callEdge, line: candidate.callEdge.line + 1 });

  const control = Buffer.from(lines.join('\n'));
  writeFileSync(join(scratch, 'edge-only-control.graph'), control);
  assert(!sameGraph(baseline.graph, control), 'whole-graph comparison accepted the edge-only control');
  console.log('Negative control: graph comparison detected a changed call edge with the same table counts');
}

function sameAnswer(a, b) {
  return a.stdout.equals(b.stdout) && a.stderr.equals(b.stderr);
}

console.log(`Fixture and output: ${scratch}`);
const baseline = capture(before, 'before', true);
const candidate = capture(after, 'after', true);
writeFileSync(callerPath, caller.replace('return fixtureAnchor();', 'return 3;'));
capture(before, 'missing-call', false);
capture(after, 'after-missing-call', false);
writeFileSync(callerPath, caller);
console.log('Negative control: both the graph and callers detected the removed call');
assert(sameGraph(baseline.graph, candidate.graph), 'fresh graphs differ');
checkEdgeOnlyControl(baseline, candidate);
for (const [i, args] of reads.entries()) {
  assert(sameAnswer(baseline.answers[i], candidate.answers[i]), `read output differs: ${args.join(' ')}`);
}
console.log(baseline.graphText.split('\n').filter(line => line.startsWith('== ')).join('\n'));
console.log(`${reads.length} read commands match in stdout, stderr and exit status`);
