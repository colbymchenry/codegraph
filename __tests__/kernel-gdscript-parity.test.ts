/**
 * Kernel↔wasm GDScript extraction parity.
 *
 * Asserts the native walker (codegraph-kernel/src/gdscript.rs) produces the
 * SAME ExtractionResult as the wasm TreeSitterExtractor with
 * languages/gdscript.ts — nodes, edges and unresolved refs, full objects, in
 * emission order — over the checked-in fixtures: torture.gd (a script with
 * `class_name` and a quoted `extends` path, signals with every `emit` /
 * `connect` form and the string forms, autoload calls, `preload` / `load`,
 * Godot 4 accessors, enums, constants, lambdas, `@export` / `@onready` /
 * `@rpc` annotations, docstrings stepping over annotations, typed receivers
 * from parameters, locals, loops and outer classes, inner classes, a
 * function and a class nested in a body, `&"StringName"` literals in
 * `connect` / `emit_signal` / `Callable` / `get_node`, `^"NodePath"` literals
 * in `get_node` / `get_node_or_null` / `has_node` / `emit_signal` / `call`,
 * and `call` /
 * `call_deferred` naming their method in a string), torture_godot3.gd
 * (Godot 3's `export` / `onready` keywords, `setget`, `yield`,
 * `connect(sig, self, "m")` and `.method()` super calls),
 * torture_noclass.gd (a script named by its file, UTF-16 columns after
 * characters outside the BMP) and torture_empty.gd (an empty file), plus
 * CRLF, lone-CR and BOM variants derived in memory (#1329) and a broken file
 * read by the kernel.
 *
 * The full-repo sweep lives in scripts/kernel-parity.mjs; this suite keeps
 * the invariant alive in `npm test`. Skips when no kernel binary is staged;
 * CODEGRAPH_KERNEL_EXPECT=1 turns that into a failure (kernel-scaffold).
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { tryKernelExtract, resetKernelForTests, kernelRoutes } from '../src/extraction/kernel';
import type { ExtractionResult } from '../src/types';

const KERNEL_PATH = path.join(
  __dirname,
  '..',
  'codegraph-kernel',
  'prebuilds',
  `${process.platform}-${process.arch}`,
  'codegraph-kernel.node'
);
const kernelBuilt = fs.existsSync(KERNEL_PATH);

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'kernel-parity');
const FIXTURES = ['torture.gd', 'torture_godot3.gd', 'torture_noclass.gd'];

/** Full objects, ORDER kept: emission order is DB rowid order downstream. */
function canon(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[] } {
  return {
    nodes: result.nodes.map(({ updatedAt: _u, ...n }) => JSON.stringify(n, Object.keys(n).sort())),
    edges: result.edges.map((e) => JSON.stringify(e, Object.keys(e).sort())),
    refs: result.unresolvedReferences.map((r) => JSON.stringify(r, Object.keys(r).sort())),
  };
}

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

describe.skipIf(!kernelBuilt)('kernel GDScript extraction parity', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['gdscript']);
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    resetKernelForTests();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  function assertParity(filePath: string, source: string, minNodes = 3): ExtractionResult {
    delete process.env.CODEGRAPH_KERNEL;
    delete process.env.CODEGRAPH_KERNEL_LANGS;
    const viaKernel = tryKernelExtract(filePath, source, 'gdscript');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();

    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource(filePath, source, 'gdscript');
    delete process.env.CODEGRAPH_KERNEL;

    const k = canon(viaKernel!);
    const w = canon(viaWasm);
    expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
    expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
    expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
    expect(viaKernel!.errors).toEqual(viaWasm.errors);
    expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
    return viaKernel!;
  }

  const read = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');

  it('is routed by default', () => {
    expect(kernelRoutes('gdscript')).toBe(true);
  });

  it('torture.gd: every hook branch, the body walk, docstrings and decorators', () => {
    const result = assertParity('game/player/torture.gd', read('torture.gd'), 50);

    // Pin the GDScript-distinctive shapes on the KERNEL arm so both arms
    // drifting together can't silently lose them.
    const node = (kind: string, qualifiedName: string) =>
      result.nodes.find((n) => n.kind === kind && n.qualifiedName === qualifiedName);
    const refs = result.unresolvedReferences.map((r) => `${r.referenceKind} ${r.referenceName} ${r.line}`);
    // The script is the class, named by class_name and exported.
    expect(node('class', 'Player')?.isExported).toBe(true);
    expect(node('class', 'Player')?.signature).toBe('extends "res://actors/actor.gd"');
    expect(refs).toContain('extends res://actors/actor.gd 3');
    // A signal is a field tagged `signal`; an accessor makes a property.
    expect(node('field', 'Player::hit')?.decorators).toEqual(['signal']);
    expect(node('property', 'Player::hp')?.returnType).toBe('int');
    expect(node('constant', 'Player::Bullet')?.returnType).toBe('res://bullet.gd');
    // An empty preload literal stops the `??`: no return type, no import.
    expect(node('constant', 'Player::EMPTY')?.returnType).toBeUndefined();
    // A method's docstring steps over its annotation, which decorates it.
    expect(node('method', 'Player::_ready')?.docstring).toBe('A plain comment doc');
    expect(node('method', 'Player::make')?.isStatic).toBe(true);
    expect(node('method', 'Player::_ready')?.isStatic).toBe(false);
    // A function and a class nested in a body are their own nodes; the
    // class's annotations decorate it nearest first.
    expect(node('function', 'Player::with_nested::inner_fn')).toBeTruthy();
    expect(node('class', 'Player::with_nested::BodyClass')?.docstring).toBe('# A body class\'s doc');
    const bodyClass = node('class', 'Player::with_nested::BodyClass')!;
    expect(result.unresolvedReferences.filter((r) => r.fromNodeId === bodyClass.id).map((r) => r.referenceName)).toEqual([
      'other_annotation',
      'some_annotation',
    ]);
    // Receivers: a local's `new`, a typed loop item, a parameter's type, an
    // outer class's constant, and the Godot 3 handler in two arguments.
    expect(refs).toContain('calls Bullet.fire 75');
    expect(refs).toContain('calls Bullet.fire 96');
    expect(refs).toContain('calls int.foo 118');
    expect(refs).toContain('calls res://inner.gd.deep_call 170');
    expect(refs).toContain('function_ref _on_died_godot3 59');
    // A preload in a method references the file twice: from the method and the file.
    expect(result.unresolvedReferences.filter((r) => r.referenceName === 'res://scenes/level.tscn' && r.referenceKind === 'imports')).toHaveLength(2);
    // A StringName `&"…"` reads wherever a string does: the signal is named,
    // the handler in `Callable(self, &"m")` is filed and `obj.call(&"m")`
    // stays a call of `call` on the receiver's type. A NodePath `^"…"` reads
    // only as a node path: `get_node(^"A/B")` references the node, while
    // `emit_signal(^"x")` names nothing and `obj.call(^"m")` calls its receiver.
    const late = refs.filter((r) => Number(r.split(' ')[2]) >= 175);
    expect(late).toContain('references died.emit 178');
    expect(late).toContain('references hit.emit 179');
    expect(late).toContain('references state_changed.connect 180');
    expect(late).toContain('function_ref _on_died_callable_sn 184');
    expect(late).toContain('references $::A::B 186');
    expect(late).toContain('calls Node2D.call 190');
    expect(late).toContain('references $::Panel::Label 194');
    expect(late).toContain('references $::Panel::Unique 195');
    expect(late).toContain('references $::Sibling 196');
    expect(late.some((r) => r.endsWith(' 197'))).toBe(false);
    expect(late).toContain('calls target 199');
    expect(late).toContain('references hit.connect 200');
    expect(late).toContain('function_ref _on_died_sn 203');
    // A method keeps its return type but `void`; a `:=` binding takes a cast's
    // type, a local also a call's result; a receiver past a field or a call is
    // a chain of at most three links after its head.
    expect(node('method', 'Player::_make')?.returnType).toBe('Battle');
    expect(node('method', 'Player::make_variant')?.returnType).toBe('Variant');
    expect(node('method', 'Player::returns_void')?.returnType).toBeUndefined();
    expect(node('method', 'Player::untyped_return')?.returnType).toBeUndefined();
    expect(node('field', 'Player::member_cast')?.returnType).toBe('Battle');
    expect(node('field', 'Player::member_call')?.returnType).toBeUndefined();
    const chains = refs.filter((r) => Number(r.split(' ')[2]) >= 237);
    expect(chains).toContain('calls self._make().plan 239');
    expect(chains).toContain('calls self._make().plan 241');
    expect(chains).toContain('calls Factory.make().plan 243');
    expect(chains.some((r) => r.endsWith(' 245') || r.endsWith(' 249'))).toBe(false);
    expect(chains).toContain('calls Battle.plan 247');
    expect(chains).toContain('calls Types.Inner.plan 251');
    expect(chains).toContain('calls Battle.plan().run 257');
    expect(chains).toContain('calls Play.battle.side.unit.plan 263');
    expect(chains.some((r) => r.endsWith(' 264') || r.endsWith(' 265'))).toBe(false);
    expect(chains).toContain('instantiates Outer.Inner 274');
    expect(chains).toContain('calls Outer.Inner.m 275');
    expect(chains.some((r) => r.endsWith(' 293'))).toBe(false);
  });

  it('torture_godot3.gd: Godot 3 keywords, setget and string connects', () => {
    assertParity('game/torture_godot3.gd', read('torture_godot3.gd'), 10);
  });

  it('torture_noclass.gd: the class named by the file, UTF-16 columns', () => {
    const result = assertParity('game/torture_noclass.gd', read('torture_noclass.gd'), 3);
    expect(result.nodes[1]?.kind).toBe('class');
    expect(result.nodes[1]?.name).toBe('torture_noclass');
    expect(result.nodes[1]?.isExported).toBe(false);
    // Two emoji (two units each) before the call on its line.
    expect(result.unresolvedReferences.find((r) => r.referenceName === 'g')?.column).toBe(17);
  });

  // CRLF variant — the shape every Windows autocrlf checkout has. Derived in
  // memory so no platform or editor can silently normalize it away.
  it.each(FIXTURES)('%s CRLF parity', (name) => {
    const crlf = read(name).replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
    assertParity(`game/crlf/${name}`, crlf);
  });

  // Lone CR line ends: tree-sitter starts a row only at LF, and so does the
  // file node's line count. Derived in memory, as git would keep the file
  // but an editor may not.
  it.each(FIXTURES)('%s lone CR parity', (name) => {
    const cr = read(name).replace(/\r\n/g, '\n').replace(/\n/g, '\r');
    assertParity(`game/cr/${name}`, cr, 2);
  });

  it('torture_empty.gd: an empty file is the file node and its script class', () => {
    const text = read('torture_empty.gd');
    expect(text).toBe('');
    const result = assertParity('game/torture_empty.gd', text, 2);
    expect(result.nodes.map((n) => `${n.kind} ${n.name}`)).toEqual(['file torture_empty.gd', 'class torture_empty']);
    assertParity('game/bom/torture_empty.gd', '﻿', 2);
    assertParity('game/crlf/torture_empty.gd', '\r\n', 2);
    assertParity('game/cr/torture_empty.gd', '\r', 2);
  });

  it.each(FIXTURES)('%s BOM parity', (name) => {
    assertParity(`game/bom/${name}`, '﻿' + read(name));
  });

  it('files with parse errors are read by the kernel, as the reference reads them', () => {
    // GDScript is on the error-tree policy All: the kernel parses a broken
    // file again as UTF-16, the reference's own tree, and reads that
    // (kernel-error-tree-parity.test.ts, section 2y).
    const broken = 'extends Node\nfunc f(:\n\tg()\n';
    const result = assertParity('game/broken.gd', broken, 2);
    expect(result.errors).toEqual([]);
  });
});
