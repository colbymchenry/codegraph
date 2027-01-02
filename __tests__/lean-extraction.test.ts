/**
 * Lean 4 (.lean) Extraction Tests
 *
 * Grammar: Julian/tree-sitter-lean (MIT, ABI 15). Declarations arrive in a
 * `declaration` wrapper, namespaces are siblings of what they scope, and a
 * call is a curried `app` node — the extractor claims all three shapes.
 */

import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import { detectLanguage, isLanguageSupported, isSourceFile, initGrammars, loadAllGrammars } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

describe('Lean Language Detection', () => {
  it('should detect Lean files', () => {
    expect(detectLanguage('A64/Decode.lean')).toBe('lean');
    expect(isLanguageSupported('lean')).toBe(true);
    expect(isSourceFile('Main.lean')).toBe(true);
  });
});

describe('Lean Extraction', () => {
  const code = `
import A64.Insn

namespace A64

/-- Add one. -/
def addOne (x : Nat) : Nat := x + 1

theorem addOne_pos (x : Nat) : 0 < addOne x := by omega

private def helper : Nat := 3

inductive Color where
  | red
  | green (n : Nat)

structure Point where
  x : Nat
  y : Nat := 0

abbrev Word := BitVec 64

instance : Inhabited Point := ⟨⟨0, 0⟩⟩

def main : IO Unit := do
  IO.println (addOne 41)

end A64
`;

  it('extracts declarations with kinds, namespaces and visibility', () => {
    const result = extractFromSource('Sample.lean', code);
    const byName = (name: string) => result.nodes.find((n) => n.name === name);

    const addOne = byName('addOne');
    expect(addOne?.kind).toBe('function');
    expect(addOne?.qualifiedName).toBe('A64.addOne');
    expect(addOne?.docstring).toContain('Add one');
    expect(addOne?.language).toBe('lean');

    const thm = byName('addOne_pos');
    expect(thm?.kind).toBe('function');
    expect(thm?.decorators).toContain('theorem');

    expect(byName('helper')?.visibility).toBe('private');
    expect(byName('Color')?.kind).toBe('enum');
    expect(byName('red')?.kind).toBe('enum_member');
    expect(byName('red')?.qualifiedName).toBe('A64.Color.red');
    expect(byName('Point')?.kind).toBe('struct');
    expect(byName('x')?.kind).toBe('field');
    expect(byName('x')?.qualifiedName).toBe('A64.Point.x');
    expect(byName('Word')?.kind).toBe('type_alias');
    expect(byName('A64')?.kind).toBe('namespace');
    expect(byName('A64.Insn')?.kind).toBe('import');
  });

  it('mints call references from applications, including tactic bodies', () => {
    const result = extractFromSource('Sample.lean', code);
    const calls = result.unresolvedReferences.filter((r) => r.referenceKind === 'calls');
    const names = calls.map((r) => r.referenceName);
    expect(names).toContain('addOne'); // theorem statement and main
    expect(names).toContain('IO.println');
    // A bare identifier is not a call.
    expect(names).not.toContain('omega');
  });

  it('indexes a real project and answers callers', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lean-cg-'));
    try {
      fs.writeFileSync(path.join(dir, 'Sample.lean'), code);
      const cg = await CodeGraph.init(dir);
      await cg.indexAll();
      const callers = cg.getCallers(cg.searchNodes('addOne')[0]!.node.id);
      expect(callers.map((c) => c.node.name)).toContain('main');
      cg.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
