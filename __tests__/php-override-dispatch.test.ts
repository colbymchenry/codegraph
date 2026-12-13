/**
 * PHP override dispatch: a call through an interface, an abstract method, a
 * parent method or a trait method reaches the method of the same name that
 * the implementing or extending class declares, through an `interface-impl`
 * edge from the declaration to the override (the same edge the Java family,
 * TS/JS, Swift, Go and Rust get). A private method is never dispatched to a
 * subclass, and a constructor is not called through its parent, so neither
 * links.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

describe('PHP override dispatch', () => {
  let root = '';
  let graph: CodeGraph | null = null;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-php-override-'));
    const write = (rel: string, lines: string[]) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), lines.join('\n') + '\n');
    };
    write('src/classes.php', [
      '<?php',
      'interface Runner { public function run(); }',
      'class RunnerImpl implements Runner { public function run() {} }',
      'function call_runner(Runner $r) { $r->run(); }',
      '',
      'abstract class Base {',
      '  public function tpl() { $this->step(); }',
      '  abstract protected function step();',
      '}',
      'class Concrete extends Base { protected function step() {} }',
      '',
      'class Greeter {',
      '  public function __construct() {}',
      '  public function greet() {}',
      '  private function helper() {}',
      '  public static function make() {}',
      '}',
      'class LoudGreeter extends Greeter {',
      '  public function __construct() { parent::__construct(); }',
      '  public function greet() {}',
      '  private function helper() {}',
      '  public static function make() {}',
      '}',
      // Method names are case-insensitive in PHP.
      'class ShoutGreeter extends Greeter { public function GREET() {} public function __CONSTRUCT() {} }',
      '',
      'trait NeedsThing {',
      '  public function useIt() { $this->thing(); }',
      '  abstract public function thing();',
      '}',
      'class HasThing { use NeedsThing; public function thing() {} }',
      '',
      // Same method name, no supertype: never linked.
      'class Unrelated { public function run() {} public function greet() {} }',
    ]);
    // A namespaced interface implemented in another file through a `use` import.
    write('src/Contracts/Store.php', ['<?php', 'namespace App\\Contracts;', 'interface Store { public function save(); }']);
    write('src/DbStore.php', [
      '<?php',
      'namespace App;',
      'use App\\Contracts\\Store;',
      'class DbStore implements Store { public function save() {} }',
    ]);
    graph = await CodeGraph.init(root, { index: true });
  }, 120_000);

  afterAll(() => {
    graph?.close();
    graph = null;
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  /** Every `interface-impl` edge in the project, as `base -> override` by qualified name. */
  function overrides(): string[] {
    const g = graph!;
    const out: string[] = [];
    for (const file of ['src/classes.php', 'src/Contracts/Store.php', 'src/DbStore.php']) {
      for (const node of g.getNodesInFile(file)) {
        for (const e of g.getOutgoingEdges(node.id)) {
          if (e.kind === 'calls' && e.metadata?.synthesizedBy === 'interface-impl') {
            out.push(`${g.getNode(e.source)!.qualifiedName} -> ${g.getNode(e.target)!.qualifiedName}`);
          }
        }
      }
    }
    return out.sort();
  }

  it('links each declaration to its override, and nothing else', () => {
    expect(overrides()).toEqual([
      'App\\Contracts::Store::save -> App::DbStore::save',
      'Base::step -> Concrete::step',
      'Greeter::greet -> LoudGreeter::greet',
      'Greeter::greet -> ShoutGreeter::GREET',
      'Greeter::make -> LoudGreeter::make',
      'NeedsThing::thing -> HasThing::thing',
      'Runner::run -> RunnerImpl::run',
    ]);
  });

  it('a change to the implementation reaches the function that calls through the interface', () => {
    const g = graph!;
    const impl = g.getNodesInFile('src/classes.php').find((n) => n.qualifiedName === 'RunnerImpl::run')!;
    const reached = [...g.getImpactRadius(impl.id, 3).nodes.values()].map((n) => n.name);
    expect(reached).toContain('call_runner');
  });

  it('the abstract template method reaches the concrete step', () => {
    const g = graph!;
    const step = g.getNodesInFile('src/classes.php').find((n) => n.qualifiedName === 'Concrete::step')!;
    const reached = [...g.getImpactRadius(step.id, 3).nodes.values()].map((n) => n.qualifiedName);
    expect(reached).toContain('Base::tpl');
  });
});
