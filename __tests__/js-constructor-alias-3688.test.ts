import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let graph: CodeGraph;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-js-constructor-3688-'));
  const files: Record<string, string> = {
    'router.js': `function Router (opts) {
  if (!(this instanceof Router)) return new Router(opts)
  this.opts = opts
}
Router.prototype.on = function on () { return this }
function Decoy () {}
Decoy.prototype.on = function on () { return this }
function sameFileCall () { const r = Router(); r.on() }
module.exports = Router
`,
    'use.js': `const FindMyWay = require('./router')
function aliasNew () { const r = new FindMyWay(); r.on() }
function aliasCall () { const r = FindMyWay(); r.on() }
function shadowed (FindMyWay) { const r = new FindMyWay(); r.on() }
`,
    'factory.js': `function Factory () { return {} }
Factory.prototype.on = function on () { return this }
module.exports = Factory
`,
    'other.js': `const Ordinary = require('./factory')
function factoryCall () { const x = Ordinary(); x.on() }
function factoryNew () { const x = new Ordinary(); x.on() }
`,
    'reassigned.js': `let FindMyWay = require('./router')
FindMyWay = other
function reassigned () { const r = new FindMyWay(); r.on() }
`,
    'mixed.js': `function Mixed () {
  if (!(this instanceof Mixed)) return new Mixed()
  return {}
}
Mixed.prototype.on = function on () { return this }
module.exports = Mixed
`,
    'mixed-use.js': `const Other = require('./mixed')
function mixedCall () { const x = Other(); x.on() }
`,
    'guarded.js': `function Guarded () {
  if (!(this instanceof Guarded)) return new Guarded() && {}
}
Guarded.prototype.on = function on () { return this }
module.exports = Guarded
`,
    'guarded-use.js': `const Guarded = require('./guarded')
function guardedCall () { const x = Guarded(); x.on() }
`,
    'commented.js': `function Ghost () { if (!(this instanceof Ghost)) return new Ghost() }
Ghost.prototype.on = function on () { return this }
function Real () { if (!(this instanceof Real)) return new Real() }
Real.prototype.on = function on () { return this }
// module.exports = Ghost
module.exports = Real
`,
    'commented-use.js': `const Imported = require('./commented')
function commentedExport () { const x = Imported(); x.on() }
`,
    'property-use.js': `const FactoryProperty = require('./router').factory
function requiredProperty () { const x = new FactoryProperty(); x.on() }
`,
    'generator.js': `function * Generator () {}
Generator.prototype.on = function on () { return this }
module.exports = Generator
`,
    'generator-use.js': `const ImportedGenerator = require('./generator')
function generatorNew () { const x = new ImportedGenerator(); x.on() }
`,
  };
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(root, file), text);
  graph = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  graph?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function targets(name: string): string[] {
  const source = graph.getNodesByQualifiedName(name).find((n) => n.kind === 'function');
  expect(source, name).toBeDefined();
  return graph.getOutgoingEdges(source!.id).filter((e) => e.kind === 'calls')
    .map((e) => graph.getNode(e.target)!)
    .filter((n) => n.name === 'on')
    .map((n) => `${n.filePath}:${n.qualifiedName}`).sort();
}

describe('old-style constructor aliases (#3688)', () => {
  it.each(['aliasNew', 'aliasCall', 'sameFileCall'])('resolves %s to the constructor method', (name) => {
    expect(targets(name)).toEqual(['router.js:Router::on']);
  });
  it.each(['factoryCall', 'factoryNew'])('does not treat %s as an instance when it returns an object', (name) => {
    expect(targets(name)).not.toContain('factory.js:Factory::on');
  });
  it.each(['shadowed', 'reassigned'])('does not use a hidden import for %s', (name) => {
    expect(targets(name)).not.toContain('router.js:Router::on');
  });
  it('does not infer an instance when the guarded constructor can return another value', () => {
    expect(targets('mixedCall')).not.toContain('mixed.js:Mixed::on');
  });
  it('does not infer an instance when a guard returns a different expression', () => {
    expect(targets('guardedCall')).not.toContain('guarded.js:Guarded::on');
  });
  it('does not read a commented-out CommonJS export', () => {
    expect(targets('commentedExport')).toEqual(['commented.js:Real::on']);
  });
  it('does not treat a required module property as the module itself', () => {
    expect(targets('requiredProperty')).not.toContain('router.js:Router::on');
  });
  it('does not treat a generator as a constructible function', () => {
    expect(targets('generatorNew')).not.toContain('generator.js:Generator::on');
  });
  it('updates callers when the required module exports a different constructor', async () => {
    fs.writeFileSync(path.join(root, 'router.js'), `function Replacement () {
  if (!(this instanceof Replacement)) return new Replacement()
}
Replacement.prototype.on = function on () { return this }
module.exports = Replacement
`);
    await graph.sync();
    expect(targets('aliasNew')).toEqual(['router.js:Replacement::on']);
    expect(targets('aliasCall')).toEqual(['router.js:Replacement::on']);
  });
});
