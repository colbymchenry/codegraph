/**
 * The three lookups of a Go name's scopes read what they need, and answer what they answered.
 *
 * A Go file whose functions each declare a local of the same name (`err`, `b`, `t`) and call a
 * method on it cost declarations times file. Three functions read too much. The scopes of a name
 * were found by a regex started at each declaration, which has no stop short of the next `case`
 * line anywhere in the file, or the file's end. Asking which declaration a use refers to scanned
 * every scope of the name, and so did asking whether a declaration in the same block redeclares
 * the name. Each is now read once, and kept: the clause lines of a file by block, the scopes
 * sorted with the greatest end kept in a tree, and each block's own declarations.
 *
 * What the faster path must still decide as the slow one did: a use inside a block is the
 * innermost declaration of its name that has started before it (a `:=` holds from the end of its
 * statement, so `x := f(x)` reads the outer `x` on its own line); a `case` clause ends where the
 * next clause of its block begins, and a nested switch's clauses end nothing outside it; a
 * parameter holds through its function's body and a closure's through the closure; a use before a
 * `var` in the body is the parameter, after it the local; a package-level name is no local; a line
 * past the end of the file, or line 0, is no declaration. And the memo must not outlive the text
 * it was read from.
 *
 * Through the index: a method call goes to the type the declaration around it names, and a
 * closure's parameter shadows the outer one for the closure's own calls.
 *
 * The growth cases index one Go file of about 0.3 MB and one of about 2.4 MB, in the three shapes
 * of the same-name index (`local`, `param`, `subtest`). Each call must have found its method, and
 * the larger file, eight times the smaller, must cost no more than ten times the smaller (the
 * smaller counted as at least half a second; a cost that grows with the size costs about eight
 * times). The growth limit follows the object-literal test: three attempts, judged by the least
 * ratio, because a busy machine has bad seconds. The absolute bound is thirty seconds, the floor
 * of twenty times what the larger file takes on a laptop.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import {
  clearNameMatcherMemos,
  goLocalDeclarationAt,
  isGoLocallyBound,
} from '../src/resolution/name-matcher';
import type { ResolutionContext } from '../src/resolution/types';
import type { UnresolvedRef } from '../src/types';

// Each growth test indexes four files, and the old source takes minutes at the larger size.
vi.setConfig({ testTimeout: 300_000, hookTimeout: 60_000 });

const FILE = 'x.go';

/** A context over one Go text, as the resolver's: the text, and its lines. */
function goContext(text: () => string): ResolutionContext {
  return {
    readFile: () => text(),
    getFileLines: () => text().split(/\r?\n/),
  } as unknown as ResolutionContext;
}

/** The declaration of `name` a use at `line` (1-based) and `column` (0-based) of `text` refers to. */
function place(text: string, name: string, line: number, column: number) {
  return goLocalDeclarationAt(name, { filePath: FILE, line, column }, goContext(() => text));
}

describe('a Go name resolves to the declaration around it, without reading every scope of the name', () => {
  describe('on a context made from data', () => {
    it('a use in a block that redeclares a name is the inner declaration until the block closes', () => {
      const text = [
        'func f() {',        // 1
        '\tvar b A',          // 2
        '\tif ok() {',        // 3
        '\t\tvar b B',        // 4
        '\t\tb.Use()',        // 5
        '\t}',                // 6
        '\tb.Use()',          // 7
        '\tif ok() {',        // 8
        '\t\tb.Use()',        // 9
        '\t}',                // 10
        '}',                  // 11
      ].join('\n');
      expect(place(text, 'b', 5, 2)).toEqual({ line: 4, column: 6, type: 'B' });
      expect(place(text, 'b', 7, 1)).toEqual({ line: 2, column: 5, type: 'A' });
      expect(place(text, 'b', 9, 2)).toEqual({ line: 2, column: 5, type: 'A' });
    });

    it('a closure parameter shadows the outer one inside the closure, and the outer one answers the call and the uses after it', () => {
      const text = [
        'func TestAll(t *T) {',       // 1
        '\tt.Run("a", func(t *U) {',  // 2
        '\t\tt.Add()',                // 3
        '\t})',                       // 4
        '\tt.Run()',                  // 5
        '}',                          // 6
      ].join('\n');
      expect(place(text, 't', 3, 2)).toEqual({ line: 2, column: 17, type: '*U' });
      expect(place(text, 't', 2, 1)).toEqual({ line: 1, column: 13, type: '*T' });
      expect(place(text, 't', 5, 1)).toEqual({ line: 1, column: 13, type: '*T' });
    });

    it('a case clause ends where the next clause of its switch begins, and a use in a later clause is the earlier declaration', () => {
      const text = [
        'func f(x int) int {', // 1
        '\tvar v A',           // 2
        '\tswitch x {',        // 3
        '\tcase 1:',           // 4
        '\t\tvar v B',         // 5
        '\t\tuse(v)',          // 6
        '\tcase 2:',           // 7
        '\t\tuse(v)',          // 8
        '\tdefault:',          // 9
        '\t\tuse(v)',          // 10
        '\t}',                // 11
        '\treturn 0',         // 12
        '}',                  // 13
      ].join('\n');
      expect(place(text, 'v', 6, 6)).toEqual({ line: 5, column: 6, type: 'B' });
      expect(place(text, 'v', 8, 6)).toEqual({ line: 2, column: 5, type: 'A' });
      expect(place(text, 'v', 10, 6)).toEqual({ line: 2, column: 5, type: 'A' });
    });

    it('a nested switch inside a clause ends nothing of the outer clause: a use after it is still the clause\'s declaration', () => {
      const text = [
        'func f(x int) int {', // 1
        '\tvar v A',           // 2
        '\tswitch x {',        // 3
        '\tcase 1:',           // 4
        '\t\tvar v B',         // 5
        '\t\tswitch x {',      // 6
        '\t\tcase 1:',         // 7
        '\t\t\tuse(v)',        // 8
        '\t\t}',              // 9
        '\t\tuse(v)',          // 10
        '\tcase 2:',           // 11
        '\t\tuse(v)',          // 12
        '\t}',                // 13
        '\treturn 0',         // 14
        '}',                  // 15
      ].join('\n');
      expect(place(text, 'v', 8, 7)).toEqual({ line: 5, column: 6, type: 'B' });
      expect(place(text, 'v', 10, 6)).toEqual({ line: 5, column: 6, type: 'B' });
      expect(place(text, 'v', 12, 6)).toEqual({ line: 2, column: 5, type: 'A' });
    });

    it('a short declaration holds from the end of its statement: x in f(x) is the outer one, the next line the inner', () => {
      const text = [
        'func g() {',     // 1
        '\tx := 1',       // 2
        '\tif ok() {',    // 3
        '\t\tx := f(x)',  // 4
        '\t\tuse(x)',     // 5
        '\t}',            // 6
        '}',              // 7
      ].join('\n');
      expect(place(text, 'x', 4, 9)).toEqual({ line: 2, column: 1 });
      expect(place(text, 'x', 5, 6)).toEqual({ line: 4, column: 2 });
    });

    it('a use before a var in the body is the parameter, after it the local', () => {
      const text = [
        'func h(x A) {', // 1
        '\tuse(x)',      // 2
        '\tvar x B',     // 3
        '\tuse(x)',      // 4
        '}',             // 5
      ].join('\n');
      expect(place(text, 'x', 2, 5)).toEqual({ line: 1, column: 7, type: 'A' });
      expect(place(text, 'x', 4, 5)).toEqual({ line: 3, column: 5, type: 'B' });
    });

    it('a use after an inner block closes is the middle block\'s declaration, not the outer one, where the inner block\'s scope has ended', () => {
      // Three scopes hold each other: the body's, the if-block's (B) and the nested block's (C). After
      // C closes, a use in B is B's, though the scope that starts last has ended.
      const text = [
        'func f() {',       // 1
        '\tvar b A',        // 2
        '\tif ok() {',      // 3
        '\t\tvar b B',      // 4
        '\t\tif ok() {',    // 5
        '\t\t\tvar b C',    // 6
        '\t\t\tuse(b)',    // 7
        '\t\t}',            // 8
        '\t\tuse(b)',      // 9
        '\t}',              // 10
        '}',                // 11
      ].join('\n');
      expect(place(text, 'b', 7, 7)).toEqual({ line: 6, column: 7, type: 'C' });
      expect(place(text, 'b', 9, 6)).toEqual({ line: 4, column: 6, type: 'B' });
    });

    it('in an else-if chain whose two headers declare the name, a use in the else-if body answers the first header\'s declaration (the order the scopes are listed)', () => {
      const text = [
        'func f() {',                 // 1
        '\tif x := a(); ok() {',      // 2
        '\t} else if x := b(); ok() {', // 3
        '\t\tuse(x)',                 // 4
        '\t}',                        // 5
        '}',                          // 6
      ].join('\n');
      // Go itself gives the second header's x here. The engine has always answered the first: the two
      // scopes start at the same brace, and the one listed first wins. This change is about speed and
      // keeps every answer, so the test pins that order; which declaration SHOULD answer is a separate
      // question.
      expect(place(text, 'x', 4, 6)).toEqual({ line: 2, column: 4 });
    });

    it('a package-level name is no local, and a parameter of the same name is one', () => {
      const text = [
        'var b A',        // 1
        '',               // 2
        'func f() {',     // 3
        '\tb.Use()',      // 4
        '}',              // 5
        '',               // 6
        'func g(b A) {',  // 7
        '\tb.Use()',      // 8
        '}',              // 9
      ].join('\n');
      expect(place(text, 'b', 4, 1)).toBeUndefined();
      expect(place(text, 'b', 8, 1)).toEqual({ line: 7, column: 7, type: 'A' });
      const ref = (line: number): UnresolvedRef =>
        ({ referenceName: 'b', referenceKind: 'calls', fromNodeId: 'n', filePath: FILE, language: 'go', line, column: 1 }) as UnresolvedRef;
      expect(isGoLocallyBound(ref(4), goContext(() => text))).toBe(false);
      expect(isGoLocallyBound(ref(8), goContext(() => text))).toBe(true);
    });

    it('a line past the end of the file, and line 0, are no declaration', () => {
      const text = ['func f() {', '\tvar b A', '\tb.Use()', '}'].join('\n');
      expect(place(text, 'b', 99, 0)).toBeUndefined();
      expect(place(text, 'b', 0, 0)).toBeUndefined();
      expect(place(text, 'b', 0, 5)).toBeUndefined();
    });

    it('answers every one of 300 functions that each declare the name, and a blank line between them is no declaration', () => {
      // Each function is five lines: the declaration, the call, the closing brace and a blank line.
      const lines: string[] = [];
      for (let i = 0; i < 300; i++) lines.push(`func F${i}() {`, `\tvar b T${i}`, '\tb.Add()', '}', '');
      const text = lines.join('\n');
      for (let i = 0; i < 300; i++) {
        const use = 5 * i + 3;
        expect(place(text, 'b', use, 1), `function ${i}`).toEqual({ line: 5 * i + 2, column: 5, type: `T${i}` });
        expect(place(text, 'b', 5 * i + 5, 0), `blank line after function ${i}`).toBeUndefined();
      }
    });

    it('answers 200 closures in one function: each call the closure\'s own parameter, each run the outer one', () => {
      const lines = ['func TestAll(t *T) {'];
      const closures: Array<{ line: number; column: number; type: string }> = [];
      for (let i = 0; i < 200; i++) {
        const prefix = `\tt.Run("c${i}", func(`;
        // The closure's parameter `t` is the character after `func(`.
        closures.push({ line: 2 + 3 * i, column: prefix.length, type: `*U${i}` });
        lines.push(`${prefix}t *U${i}) {`, '\t\tt.Add()', '\t})');
      }
      lines.push('}');
      const text = lines.join('\n');
      for (let i = 0; i < 200; i++) {
        expect(place(text, 't', 3 + 3 * i, 2), `closure ${i}`).toEqual(closures[i]);
        expect(place(text, 't', 2 + 3 * i, 1), `run ${i}`).toEqual({ line: 1, column: 13, type: '*T' });
      }
    });

    it('does not keep an answer past the text it was read from, once the memo is cleared', () => {
      let current = ['func f() {', '\tvar b A', '\tb.Use()', '}'].join('\n');
      const context = goContext(() => current);
      expect(goLocalDeclarationAt('b', { filePath: FILE, line: 3, column: 1 }, context)).toEqual({ line: 2, column: 5, type: 'A' });
      // The declaration moves one line down; the context now hands out the new text.
      current = ['func f() {', '', '\tvar b A', '\tb.Use()', '}'].join('\n');
      clearNameMatcherMemos(context);
      expect(goLocalDeclarationAt('b', { filePath: FILE, line: 4, column: 1 }, context)).toEqual({ line: 3, column: 5, type: 'A' });
    });
  });

  describe('through the index', () => {
    let tempDir: string;
    let cg: CodeGraph | null = null;

    /** The method calls a function makes, as `L<line> <name> at <line of its declaration>`, sorted. */
    async function methodCalls(files: Record<string, string>, fromName: string): Promise<string[]> {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-go-scopes-'));
      for (const [rel, source] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(tempDir, rel)), { recursive: true });
        fs.writeFileSync(path.join(tempDir, rel), source);
      }
      cg = await CodeGraph.init(tempDir, { index: true });
      cg.resolveReferences();
      const from = cg.getNodesByKind('function').find((n) => n.name === fromName)!;
      expect(from).toBeDefined();
      return cg
        .getOutgoingEdges(from.id)
        .filter((e) => e.kind === 'calls')
        .map((e) => [e, cg!.getNode(e.target)] as const)
        .filter(([, n]) => n?.kind === 'method')
        .map(([e, n]) => `L${e.line} ${n!.name} at ${n!.startLine}`)
        .sort();
    }

    afterEach(() => {
      cg?.close();
      cg = null;
      if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('a redeclared name in an inner block calls the inner type\'s method, and the outer one after the block', async () => {
      const out = await methodCalls(
        {
          'go.mod': 'module example.com/app\n\ngo 1.22\n',
          'main.go': [
            'package main',                          // 1
            '',                                      // 2
            'type A struct{}',                       // 3
            '',                                      // 4
            'type B struct{}',                       // 5
            '',                                      // 6
            'func (a *A) Run() {}',                  // 7
            '',                                      // 8
            'func (b *B) Run() {}',                  // 9
            '',                                      // 10
            'func newA() *A { return &A{} }',        // 11
            '',                                      // 12
            'func newB() *B { return &B{} }',        // 13
            '',                                      // 14
            'func ok() bool { return true }',        // 15
            '',                                      // 16
            'func f() {',                            // 17
            '\tb := newA()',                         // 18
            '\tif ok() {',                           // 19
            '\t\tb := newB()',                       // 20
            '\t\tb.Run()',                           // 21
            '\t}',                                   // 22
            '\tb.Run()',                              // 23
            '}',                                     // 24
            '',
          ].join('\n'),
        },
        'f'
      );
      expect(out).toEqual(['L21 Run at 9', 'L23 Run at 7']);
    });

    it('a redeclaration with := assigns the parameter, so its method is the parameter\'s type\'s', async () => {
      const out = await methodCalls(
        {
          'go.mod': 'module example.com/app\n\ngo 1.22\n',
          'main.go': [
            'package main',                              // 1
            '',                                          // 2
            'type A struct{}',                           // 3
            '',                                          // 4
            'func (a *A) Run() {}',                      // 5
            '',                                          // 6
            'func other() {',                            // 7
            '\tagain := func(r *A) (*A, error) { return r, nil }', // 8
            '\t_ = again',                               // 9
            '}',                                         // 10
            '',                                          // 11
            'func g(r *A) {',                            // 12
            '\tr, err := again(r)',                      // 13
            '\t_ = err',                                 // 14
            '\tr.Run()',                                  // 15
            '}',                                         // 16
            '',
          ].join('\n'),
        },
        'g'
      );
      expect(out).toEqual(['L15 Run at 5']);
    });

    it('a call in a closure goes to the closure parameter\'s type, and the call after the closure to the outer one', async () => {
      const out = await methodCalls(
        {
          'go.mod': 'module example.com/app\n\ngo 1.22\n',
          'main.go': [
            'package main',                                  // 1
            '',                                              // 2
            'type A struct{}',                               // 3
            '',                                              // 4
            'func (a *A) Run() {}',                          // 5
            'func (a *A) Each(f func(t *B)) {}',             // 6
            '',                                              // 7
            'type B struct{}',                               // 8
            '',                                              // 9
            'func (b *B) Run() {}',                          // 10
            '',                                              // 11
            'func TestAll(t *A) {',                          // 12
            '\tt.Each(func(t *B) {',                         // 13
            '\t\tt.Run()',                                  // 14
            '\t})',                                          // 15
            '\tt.Run()',                                    // 16
            '}',                                             // 17
            '',
          ].join('\n'),
        },
        'TestAll'
      );
      expect(out).toEqual(['L13 Each at 6', 'L14 Run at 10', 'L16 Run at 5']);
    });
  });

  describe('growth through the index', () => {
    const GO_MOD = 'module example.com/big\n\ngo 1.22\n';
    const HEAD = 'package big\n\ntype T struct{}\n\nfunc (t *T) Add(x any) {}\nfunc (t *T) Done() {}\nfunc (t *T) Run(name string, f func(t *T)) {}\nfunc newB(p *T) *T { return p }\n\n';
    /** The three shapes of the same-name index: one unit a function, or one closure, each with its calls. */
    const SHAPES = {
      local: { head: HEAD, unit: (i: number) => `func F${i}(p *T) {\n\tb := newB(p)\n\tb.Add(p)\n\tb.Done()\n}\n\n`, tail: '', doneCalls: true },
      param: { head: HEAD, unit: (i: number) => `func Test${i}(t *T) {\n\tt.Add(${i})\n\tt.Done()\n}\n\n`, tail: '', doneCalls: true },
      subtest: { head: HEAD + 'func TestAll(t *T) {\n', unit: (i: number) => `\tt.Run("c${i}", func(t *T) {\n\t\tt.Add(${i})\n\t})\n`, tail: '}\n', doneCalls: false },
    } as const;
    type Shape = keyof typeof SHAPES;

    const SMALL = Math.round(0.3 * 1024 * 1024);
    const LARGE = Math.round(2.4 * 1024 * 1024);
    /** The absolute bound on the larger file: the floor of twenty times what it takes on a laptop. */
    const BOUND_MS = 30_000;

    /** A Go file of at least `bytes`, its units written as the same-name index writes them. */
    function goFile(shape: Shape, bytes: number): { text: string; units: number } {
      const S = SHAPES[shape];
      const parts = [S.head];
      let length = S.head.length + S.tail.length;
      let units = 0;
      for (let i = 0; length < bytes; i++) {
        const part = S.unit(i);
        parts.push(part);
        length += part.length;
        units++;
      }
      parts.push(S.tail);
      return { text: parts.join(''), units };
    }

    /** Indexes one file of the shape, and says how long that took and how many calls reached Add and Done. */
    async function indexed(shape: Shape, bytes: number) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-go-scopes-size-'));
      const { text, units } = goFile(shape, bytes);
      fs.writeFileSync(path.join(dir, 'go.mod'), GO_MOD);
      fs.writeFileSync(path.join(dir, 'big.go'), text);
      try {
        const started = performance.now();
        const graph = await CodeGraph.init(dir, { index: true });
        const ms = performance.now() - started;
        try {
          const callsTo = (name: string): number =>
            graph
              .getNodesByKind('method')
              .filter((n) => n.name === name)
              .reduce((sum, m) => sum + graph.getIncomingEdges(m.id).filter((e) => e.kind === 'calls').length, 0);
          return { ms, units, adds: callsTo('Add'), dones: callsTo('Done') };
        } finally {
          graph.close();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    /**
     * The time at the two sizes, up to three times: each attempt's ratio is kept, and the least
     * is judged. An attempt that passes ends the measuring.
     */
    async function growth(shape: Shape): Promise<void> {
      // A small index first, so the first size measured does not pay for loading the engine.
      await indexed(shape, 20 * 1024);
      const readings: string[] = [];
      let least = Infinity;
      let quickest = Infinity;
      for (let attempt = 0; attempt < 3; attempt++) {
        const small = await indexed(shape, SMALL);
        const large = await indexed(shape, LARGE);
        // Every unit calls Add once; a shape that writes a Done call calls it once a unit too.
        const doneCalls = SHAPES[shape].doneCalls;
        expect(large.adds, `${shape}: calls to Add in ${large.units} units`).toBe(large.units);
        expect(large.dones, `${shape}: calls to Done in ${large.units} units`).toBe(doneCalls ? large.units : 0);
        expect(small.adds, `${shape}: calls to Add in ${small.units} units`).toBe(small.units);
        expect(small.dones, `${shape}: calls to Done in ${small.units} units`).toBe(doneCalls ? small.units : 0);
        const ratio = large.ms / Math.max(small.ms, 500);
        readings.push(`${small.units} units ${(small.ms / 1000).toFixed(2)} s, ${large.units} units ${(large.ms / 1000).toFixed(2)} s, ${ratio.toFixed(2)}x`);
        least = Math.min(least, ratio);
        quickest = Math.min(quickest, large.ms);
        if (ratio < 10 && large.ms < BOUND_MS) break;
      }
      console.info(`growth ${shape}: ${readings.join(' | ')}`);
      expect(least, `${shape} ratio, attempts: ${readings.join(' | ')}`).toBeLessThan(10);
      expect(quickest, `${shape} larger file, attempts: ${readings.join(' | ')}`).toBeLessThan(BOUND_MS);
    }

    it('costs about eight times for eight times the size, in functions that each declare the same local', async () => {
      await growth('local');
    });

    it('costs about eight times for eight times the size, in functions that each declare the same parameter', async () => {
      await growth('param');
    });

    it('costs about eight times for eight times the size, in closures that each declare the same parameter', async () => {
      await growth('subtest');
    });
  });
});
