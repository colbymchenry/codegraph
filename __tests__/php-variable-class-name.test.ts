/**
 * A PHP static call through a variable holding a class name, `$c::m()`,
 * reaches `m` of that class when the calling function assigns the variable
 * exactly once above the call, from a plain string literal (always a fully
 * qualified name) or from `X::class` (resolved through the file's namespace
 * and `use` imports). Anything else — two assignments, an interpolated
 * string, a compound assignment, an instance call on the string — stays
 * unresolved.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

describe('PHP static call through a variable class name', () => {
  let root = '';
  let graph: CodeGraph | null = null;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-php-varclass-'));
    const write = (rel: string, lines: string[]) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), lines.join('\n') + '\n');
    };
    write('src/Models/User.php', [
      '<?php',
      'namespace App\\Models;',
      'class User { public static function find() {} public static function make() {} }',
    ]);
    write('src/classes.php', [
      '<?php',
      'class Boot { public static function run() {} public static function stop() {} }',
      'class Other { public static function run() {} public static function stop() {} }',
      '',
      "function from_literal() { $c = 'Boot'; $c::run(); }",
      "function from_dq_literal() { $c = \"Boot\"; $c::stop(); }",
      "function from_fq_literal() { $m = 'App\\\\Models\\\\User'; $m::find(); }",
      '',
      "function two_assignments($x) { $c = 'Boot'; if ($x) { $c = 'Other'; } $c::run(); }",
      "function interpolated($x) { $c = \"Bo{$x}\"; $c::run(); }",
      "function compound() { $c = 'Boot'; $c .= 'X'; $c::run(); }",
      "function loop_target($list) { $c = 'Boot'; foreach ($list as $c) { $c::run(); } }",
      "function instance_form() { $c = 'Boot'; $c->run(); }",
      "function assigns_elsewhere() { $c = 'Boot'; }",
      'function uses_elsewhere() { $c::run(); }',
      "function param_write($c) { if (!$c) { $c = 'Boot'; } $c::run(); }",
      "function destructure($rows) { $c = 'Boot'; foreach ($rows as [$c, $m]) { $c::run(); } }",
      "function list_write($p) { $c = 'Boot'; list($c) = $p; $c::run(); }",
      "function global_write() { global $c; $c = 'Boot'; $c::run(); }",
      "function ref_write() { $c = 'Boot'; $r = &$c; $c::run(); }",
      "function and_call($ok) { $c = 'Boot'; if ($ok && $c) { $c::run(); } }",
    ]);
    // Top-level code: an earlier function's assignment is not the script's.
    write('src/top.php', ['<?php', "function earlier() { $c = 'Boot'; }", '$c::run();']);
    // Same-named statics elsewhere, so no unique-name guess can stand in for the match.
    write('src/Decoy.php', ['<?php', 'class Decoy { public static function find() {} public static function make() {} }']);
    write('src/Service.php', [
      '<?php',
      'namespace App\\Service;',
      'use App\\Models\\User;',
      'function from_class_constant() { $model = User::class; $model::make(); }',
      // A string is never relative to the file's namespace.
      "function from_literal_in_ns() { $m = 'App\\\\Models\\\\User'; $m::find(); }",
    ]);
    graph = await CodeGraph.init(root, { index: true });
  }, 120_000);

  afterAll(() => {
    graph?.close();
    graph = null;
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  /** Qualified names of the methods a function calls. */
  function callsFrom(file: string, fn: string): string[] {
    const g = graph!;
    const caller = g.getNodesInFile(file).find((n) => n.name === fn)!;
    expect(caller, fn).toBeTruthy();
    return g
      .getOutgoingEdges(caller.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => g.getNode(e.target)!.qualifiedName)
      .sort();
  }

  it('a single-quoted literal names the class', () => {
    expect(callsFrom('src/classes.php', 'from_literal')).toEqual(['Boot::run']);
  });

  it('a double-quoted literal with no variable in it names the class', () => {
    expect(callsFrom('src/classes.php', 'from_dq_literal')).toEqual(['Boot::stop']);
  });

  it('a namespaced literal is a fully qualified name', () => {
    expect(callsFrom('src/classes.php', 'from_fq_literal')).toEqual(['App\\Models::User::find']);
  });

  it('X::class goes through the use import', () => {
    expect(callsFrom('src/Service.php', 'from_class_constant')).toEqual(['App\\Models::User::make']);
  });

  it('a literal inside a namespace is still fully qualified', () => {
    expect(callsFrom('src/Service.php', 'from_literal_in_ns')).toEqual(['App\\Models::User::find']);
  });

  it('two assignments, an interpolation, a compound assignment, a loop target or an instance call stay unresolved', () => {
    for (const fn of ['two_assignments', 'interpolated', 'compound', 'loop_target', 'instance_form']) {
      expect(callsFrom('src/classes.php', fn), fn).toEqual([]);
    }
  });

  it("another function's assignment does not count", () => {
    expect(callsFrom('src/classes.php', 'uses_elsewhere')).toEqual([]);
  });

  it('a parameter, a destructuring, list(), global or a reference is another write', () => {
    for (const fn of ['param_write', 'destructure', 'list_write', 'global_write', 'ref_write']) {
      expect(callsFrom('src/classes.php', fn), fn).toEqual([]);
    }
  });

  it('`&&` before the call is no reference', () => {
    expect(callsFrom('src/classes.php', 'and_call')).toEqual(['Boot::run']);
  });

  it('top-level code does not read the functions above it', () => {
    const g = graph!;
    const file = g.getNodesInFile('src/top.php').find((n) => n.kind === 'file')!;
    const targets = g.getOutgoingEdges(file.id).filter((e) => e.kind === 'calls').map((e) => g.getNode(e.target)!.qualifiedName);
    expect(targets).toEqual([]);
  });
});
