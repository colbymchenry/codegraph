/**
 * The native kernel reads a tree with errors itself (docs/design/kernel-error-trees.md).
 *
 * 1. Tree parity: the kernel's tree of a broken text, parsed as UTF-16 and read
 *    through its UTF-8 node wrapper, is the wasm parser's tree node for node
 *    (kind, field, positions in UTF-16 columns, the named / missing / error /
 *    has-error / extra flags), for every language of the kernel on ASCII
 *    texts, and on texts outside ASCII for the languages whose scanner asks
 *    the platform nothing.
 * 2. Python (policy All): broken files extract through the kernel without
 *    deferring and equal the reference in full objects, in emission order,
 *    errors included; LF, CRLF and a text outside ASCII.
 * 3. A language on policy Defer still defers a broken file.
 * 4. Policy Ascii, set per thread through the test-support export (no
 *    language ships with it).
 * 5. A panic inside the kernel is one file's error: the process lives and
 *    the next file extracts, and stderr stays quiet.
 *
 * Skips when no kernel binary is staged; CODEGRAPH_KERNEL_EXPECT=1 turns that
 * into a failure (kernel-scaffold.test.ts).
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { getKernel, tryKernelExtract, resetKernelForTests } from '../src/extraction/kernel';
import { parseWithinBudget } from '../src/extraction/parse-budget';
import type { ExtractionResult, Language } from '../src/types';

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
const BUDGET_MS = 10_000;

/** A small clean text per language id of the kernel, damaged below. */
const SNIPPETS: Record<string, string> = {
  typescript: 'export function f(a: number): number {\n  return g(a).h();\n}\nclass A {\n  m(): number { return 1; }\n}\n',
  tsx: 'export const C = (p: P) => <div className="x">{f(p.a)}</div>;\nfunction g() { return 1; }\n',
  javascript: 'function f(a) {\n  return g(a).h();\n}\nclass A {\n  m() { return 1; }\n}\n',
  jsx: 'const C = (p) => <div className="x">{f(p.a)}</div>;\nfunction g() { return 1; }\n',
  arkts: '@Component\nstruct A {\n  @State n: number = 1\n  build() {\n    Text(f(this.n))\n  }\n}\n',
  java: 'class A {\n  int f(int a) { return g(a).h(); }\n  void m() { run(); }\n}\n',
  python: 'def f(a):\n    return g(a).h()\n\n\nclass A:\n    def m(self):\n        return run()\n',
  go: 'package p\n\nfunc f(a int) int {\n\treturn g(a)\n}\n\ntype S struct{ X int }\n',
  c: 'int f(int a) {\n  return g(a);\n}\nstruct S { int x; };\n',
  cpp: 'class A {\n public:\n  int f(int a) { return g(a); }\n};\nint h() { return A().f(1); }\n',
  rust: 'fn f(a: i32) -> i32 {\n    g(a)\n}\nstruct S { x: i32 }\nimpl S { fn m(&self) -> i32 { self.x } }\n',
  csharp: 'class A {\n  int F(int a) { return G(a); }\n  void M() { Run(); }\n}\n',
  ruby: 'class A\n  def f(a)\n    g(a)\n  end\nend\n\ndef h\n  A.new.f(1)\nend\n',
  php: '<?php\nfunction f($a) { return g($a); }\nclass A { function m() { return run(1); } }\n',
  swift: 'func f(a: Int) -> Int {\n  return g(a)\n}\nclass A {\n  func m() { run() }\n}\n',
  kotlin: 'fun f(a: Int): Int {\n  return g(a)\n}\nclass A {\n  fun m() { run() }\n}\n',
  r: 'f <- function(a) {\n  g(a)\n}\nh <- function() f(1)\n',
  lua: 'local function f(a)\n  return g(a)\nend\nfunction M.h() return f(1) end\n',
  luau: 'local function f(a: number): number\n  return g(a)\nend\nfunction M.h(): number return f(1) end\n',
  scala: 'object A {\n  def f(a: Int): Int = g(a)\n  def m(): Unit = run()\n}\n',
  dart: 'int f(int a) {\n  return g(a);\n}\nclass A {\n  void m() { run(); }\n}\n',
  nix: '{ pkgs, ... }:\n{\n  f = x: g x;\n  y = [ 1 2 ];\n  z = pkgs.lib.h { a = 1; };\n}\n',
  vbnet: 'Class A\n  Function F(a As Integer) As Integer\n    Return G(a)\n  End Function\nEnd Class\n',
  terraform: 'resource "aws_instance" "x" {\n  ami   = var.ami\n  count = length(var.list)\n}\n',
  solidity: 'contract A {\n  function f(uint a) public returns (uint) {\n    return g(a);\n  }\n}\n',
  erlang: '-module(a).\n-export([f/1]).\nf(A) ->\n    g(A).\n',
  objc: '@interface A : NSObject\n- (int)f:(int)a;\n@end\n@implementation A\n- (int)f:(int)a { return [self g:a]; }\n@end\n',
  pascal: 'unit A;\ninterface\nfunction F(a: Integer): Integer;\nimplementation\nfunction F(a: Integer): Integer;\nbegin\n  Result := G(a);\nend;\nend.\n',
  cobol: '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. A.\n       PROCEDURE DIVISION.\n           DISPLAY "X".\n           CALL "B".\n           STOP RUN.\n',
  cfscript: 'component {\n  function f(a) {\n    return g(a);\n  }\n}\n',
  cfquery: 'SELECT a, b FROM t WHERE c = 1 AND d IN (1, 2)\n',
};

/** Languages whose scanner asks the platform nothing (or answers from the wasm's tables). */
const PLATFORM_FREE = new Set(['c', 'go', 'java', 'pascal', 'python', 'erlang', 'nix', 'objc', 'solidity', 'cobol', 'cfscript', 'cfquery']);

/** Deterministic damages of a text: a closing bracket dropped, stray tokens, a cut. */
function damaged(text: string, wide: boolean): string[] {
  const at = (f: number) => Math.floor(text.length * f);
  const ins = (s: string, i: number, add: string) => s.slice(0, i) + add + s.slice(i);
  const extra = wide ? 'é😀漢' : '';
  const lastClose = Math.max(text.lastIndexOf(')'), text.lastIndexOf('}'), text.lastIndexOf(']'));
  const out = [
    ins(text, at(0.5), `${extra}(`),
    ins(text, at(0.3), `${extra} @# `),
    text.slice(0, at(0.7)) + extra,
    ins(text, at(0.6), `${extra}"`),
  ];
  if (lastClose >= 0) out.push(text.slice(0, lastClose) + extra + text.slice(lastClose + 1));
  return out;
}

/** The wasm parser's tree of `text`, one line per node, as `debug_tree` prints the kernel's. */
function wasmDump(language: Language, text: string): string {
  const parser = getParser(language);
  if (!parser) throw new Error(`no wasm parser for ${language}`);
  const tree = parseWithinBudget(parser, text, BUDGET_MS);
  if (!tree) throw new Error(`the wasm parse of a ${language} text timed out`);
  const out = [tree.rootNode.hasError ? 'E' : 'C'];
  const c = tree.walk();
  let depth = 0;
  for (;;) {
    const n = c.currentNode;
    const s = c.startPosition;
    const e = c.endPosition;
    out.push(
      `${depth} ${c.currentFieldId || 0} ${c.nodeTypeId} ${s.row}:${s.column}-${e.row}:${e.column} ` +
        `${c.nodeIsNamed ? 'n' : '-'}${c.nodeIsMissing ? 'm' : '-'}${n.isError ? 'e' : '-'}${n.hasError ? 'h' : '-'}${n.isExtra ? 'x' : '-'}`
    );
    if (c.gotoFirstChild()) {
      depth++;
      continue;
    }
    let done = false;
    for (;;) {
      if (c.gotoNextSibling()) break;
      if (!c.gotoParent()) {
        done = true;
        break;
      }
      depth--;
    }
    if (done) break;
  }
  c.delete();
  tree.delete();
  return out.join('\n') + '\n';
}

/** Full objects, key order normalized, ROW ORDER KEPT; errors included. */
function canon(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[]; errors: string[] } {
  const s = (o: object): string => JSON.stringify(o, Object.keys(o).sort());
  return {
    nodes: result.nodes.map(({ updatedAt: _u, ...n }) => s(n)),
    edges: result.edges.map(s),
    refs: result.unresolvedReferences.map(s),
    errors: result.errors.map(s),
  };
}

type DebugKernel = {
  extractFile(filePath: string, content: string, language: string, parseBudgetMs?: number): unknown;
  debugTree(language: string, content: string, encoding: string, parseBudgetMs?: number): string;
  debugSetErrorTreePolicy(language: string, policy?: string): string;
  debugErrorTreePolicy(language: string): string;
};

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

describe.skipIf(!kernelBuilt)('kernel reads trees with errors', () => {
  let kernel: DebugKernel;

  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(Object.keys(SNIPPETS) as Language[]);
    kernel = getKernel() as unknown as DebugKernel;
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    resetKernelForTests();
    kernel = getKernel() as unknown as DebugKernel;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  it('has a snippet for every language of the kernel', () => {
    const contract = (getKernel() as unknown as { contractInfo(): { languages: string[] } }).contractInfo();
    expect(Object.keys(SNIPPETS).sort()).toEqual([...contract.languages].sort());
  });

  describe('1. the native UTF-16 tree is the wasm tree', () => {
    for (const language of Object.keys(SNIPPETS)) {
      it(`${language}: ASCII texts with errors${PLATFORM_FREE.has(language) ? ', and texts outside ASCII' : ''}`, () => {
        const texts = damaged(SNIPPETS[language]!, false);
        if (PLATFORM_FREE.has(language)) texts.push(...damaged(SNIPPETS[language]!, true));
        let errorTrees = 0;
        for (const text of texts) {
          const wasm = wasmDump(language as Language, text);
          const native = kernel.debugTree(language, text, 'utf16', BUDGET_MS);
          expect(native, `${language} ${JSON.stringify(text)}`).toBe(wasm);
          if (wasm.startsWith('E')) errorTrees++;
        }
        // The point is trees with errors: a good part of the damaged texts have one.
        expect(errorTrees, language).toBeGreaterThanOrEqual(Math.ceil(texts.length / 3));
        // And a clean text reads the same through both encodings.
        expect(kernel.debugTree(language, SNIPPETS[language]!, 'utf16', BUDGET_MS)).toBe(
          kernel.debugTree(language, SNIPPETS[language]!, 'utf8', BUDGET_MS)
        );
      });
    }
  });

  describe('2. Python reads its trees with errors natively', () => {
    function assertParity(filePath: string, source: string, minNodes = 1): ExtractionResult {
      process.env.CODEGRAPH_KERNEL_LANGS = 'python';
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('python', source, 'utf8', BUDGET_MS).startsWith('E'), `${filePath}: a tree with an error`).toBe(true);
      const viaKernel = tryKernelExtract(filePath, source, 'python');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'python');
      delete process.env.CODEGRAPH_KERNEL;

      const k = canon(viaKernel!);
      const w = canon(viaWasm);
      expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
      expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
      expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
      expect(k.errors, `${filePath}: errors`).toEqual(w.errors);
      expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
      return viaKernel!;
    }
    const read = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
    const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');

    for (const [name, minNodes] of [['broken-shapes.py', 15], ['broken-template.py', 5], ['broken-wide.py', 8]] as const) {
      it(`${name}, LF and CRLF`, () => {
        assertParity(`pkg/${name}`, read(name), minNodes);
        assertParity(`pkg/crlf-${name}`, crlf(read(name)), minNodes);
      });
    }

    // One shape per text (kernel-error-trees.md, Python's table).
    const SHAPES: Record<string, string> = {
      'an ERROR child of the module': 'x = 1\n$ = 2\ndef f():\n    return g()\n',
      'an ERROR child of a block': 'def f():\n    a = 1 $\n    return g(a)\n',
      'a parameter list that never closes': 'def f(a, b=(1, 2:\n    """Doc."""\n    return g(a)\n',
      'a missing colon (a zero-width MISSING node)': 'def f(x)\n    return x\n\nclass A\n    pass\n',
      'a definition named by a number': 'def 1f():\n    pass\n\nclass 2A:\n    pass\n',
      'a decorator above a nameless def': '@decorator\ndef (args):\n    run(args)\n',
      'a block that holds only an error': 'def f():\n    $\n\ndef g():\n    return 1\n',
      'a call whose arguments never close': 'def f():\n    a = make(\n    return a\n',
      'an assignment without a value': 'X = ;\nY = 1\nZ = compute(Y)\n\ndef f():\n    x =\n    return x\n',
      'an assignment without a target': '= 1\nVALUE = g()\n',
      'imports with nothing to import': 'from . import\nimport a.\nfrom .m import Thing as\nimport os\n',
      'a class whose bases never close': 'class A(Base, Mixin:\n    def m(self):\n        return self.n\n',
      'a string that never closes': 'def f():\n    s = "never closed\n    return s\n',
      'a template placeholder': 'APP = "{{ name }}"\nclass {{ name }}Config(AppConfig):\n    name = "{{ slug }}"\n',
      'an attribute call on a broken receiver': 'def f():\n    return (a +).run()\n',
      'nothing but an error (no symbol: the parse warning)': '$$$ ( ( (\n',
      'a stray character outside ASCII': 'def f():\n    return g(1) 漢\n\nNAME_😀 = f()\n',
      // An annotation with no type: the initializer is a zero-width MISSING node,
      // and an empty initializer gives no signature (`initSignature('')`).
      'an initializer that is a zero-width MISSING node': 'x: ;\nY: int = 1\n',
      // `$` passes the reference's pattern for a call receiver's inner callee.
      'a `$` in a call receiver': 'def f():\n    a.$b().c()\n',
      // U+0085 is no space to JavaScript's `\s` (Rust's `char::is_whitespace` says it is).
      'a NEXT LINE in a call receiver': 'def f():\n    return a\u0085.b().c()\n',
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertParity('shape.py', text);
        assertParity('shape-crlf.py', crlf(text));
      });
    }

    it('a BOM inside a call receiver (a clean tree): JavaScript\'s whitespace, LF and CRLF', () => {
      // tree-sitter-python reads U+FEFF as a space, so the tree is clean; the
      // reference strips it from the receiver with `\s`, where Rust's
      // `char::is_whitespace` does not count it (a difference on clean trees
      // before the kernel read trees with errors).
      const text = 'def f():\n    return a\ufeff.b().c()\n';
      for (const source of [text, crlf(text)]) {
        process.env.CODEGRAPH_KERNEL_LANGS = 'python';
        expect(kernel.debugTree('python', source, 'utf8', BUDGET_MS).startsWith('C')).toBe(true);
        const viaKernel = tryKernelExtract('bom.py', source, 'python');
        expect(viaKernel).not.toBeNull();
        process.env.CODEGRAPH_KERNEL = '0';
        const viaWasm = extractFromSource('bom.py', source, 'python');
        delete process.env.CODEGRAPH_KERNEL;
        expect(canon(viaKernel!)).toEqual(canon(viaWasm));
        expect(viaWasm.unresolvedReferences.map((r) => r.referenceName)).toContain('a.b().c');
      }
    });

    it('the parse warning of a file with no symbol is the reference\'s', () => {
      const result = assertParity('pkg/only-errors.py', '$$$ ( ( (\n');
      expect(result.errors).toEqual([
        {
          message: 'pkg/only-errors.py: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
    });
  });

  describe('3. a language on policy Defer still defers a broken file', () => {
    for (const language of Object.keys(SNIPPETS)) {
      it(language, () => {
        if (kernel.debugErrorTreePolicy(language) !== 'defer') return;
        const broken = damaged(SNIPPETS[language]!, false).find((t) =>
          kernel.debugTree(language, t, 'utf8', BUDGET_MS).startsWith('E')
        );
        expect(broken, `${language}: a damaged text with an error`).toBeDefined();
        expect(() => kernel.extractFile(`x.${language}`, broken!, language, BUDGET_MS)).toThrow(/defer:/);
        // The clean text extracts.
        expect(() => kernel.extractFile(`x.${language}`, SNIPPETS[language]!, language, BUDGET_MS)).not.toThrow();
      });
    }

    it('every language but python is on Defer', () => {
      const policies = Object.fromEntries(Object.keys(SNIPPETS).map((l) => [l, kernel.debugErrorTreePolicy(l)]));
      for (const [language, policy] of Object.entries(policies)) {
        expect(policy, language).toBe(language === 'python' ? 'all' : 'defer');
      }
    });
  });

  describe('4. policy Ascii, set on this thread only', () => {
    afterEach(() => {
      kernel.debugSetErrorTreePolicy('python');
      kernel.debugSetErrorTreePolicy('java');
    });

    it('walks an ASCII text with errors and defers one outside ASCII', () => {
      expect(kernel.debugSetErrorTreePolicy('python', 'ascii')).toBe('ascii');
      process.env.CODEGRAPH_KERNEL_LANGS = 'python';
      const ascii = 'def f(:\n    return g(1)\n\nclass A:\n    pass\n';
      const wide = 'def f(:\n    return g("é")\n\nclass A:\n    pass\n';
      const viaKernel = tryKernelExtract('ascii.py', ascii, 'python');
      expect(viaKernel).not.toBeNull();
      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource('ascii.py', ascii, 'python');
      delete process.env.CODEGRAPH_KERNEL;
      expect(canon(viaKernel!)).toEqual(canon(viaWasm));
      expect(() => kernel.extractFile('wide.py', wide, 'python', BUDGET_MS)).toThrow(/^defer: parse tree contains errors/);

      // A language that ships on Defer walks its ASCII error trees under Ascii.
      expect(kernel.debugSetErrorTreePolicy('java', 'ascii')).toBe('ascii');
      expect(() => kernel.extractFile('A.java', 'class A {\n  void f( {\n  }\n}\n', 'java', BUDGET_MS)).not.toThrow();
      expect(() => kernel.extractFile('A.java', 'class A {\n  void f( { "é" }\n}\n', 'java', BUDGET_MS)).toThrow(/defer:/);

      // Cleared: the shipped policies again.
      expect(kernel.debugSetErrorTreePolicy('java')).toBe('defer');
      expect(kernel.debugSetErrorTreePolicy('python')).toBe('all');
    });
  });

  describe('5. a panic is one file\'s error', () => {
    it('comes back as an error, keeps the process alive and quiet, and the next file extracts', () => {
      // In a child process, so a guard that failed would show as its exit and
      // not end this test worker. The kernel is loaded straight from its path.
      const script = `
        const k = require(${JSON.stringify(KERNEL_PATH)});
        const messages = [];
        for (let kind = 0; kind < 4; kind++) {
          try { k.debugPanic(kind, 10000); messages.push('no panic'); }
          catch (e) { messages.push(String(e && e.message)); }
        }
        const b = k.extractFile('ok.py', 'def f(a):\\n    return g(a)\\n', 'python', 10000);
        process.stdout.write(JSON.stringify({ messages, nodes: b.meta.readUInt32LE(4) }));
      `;
      const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 60_000 });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).toBe('');
      const out = JSON.parse(r.stdout) as { messages: string[]; nodes: number };
      expect(out.messages).toHaveLength(4);
      for (const m of out.messages) {
        expect(m).toMatch(/^kernel panic: /);
        expect(m).not.toContain('defer:');
        expect(m.startsWith('timeout:')).toBe(false);
      }
      expect(out.nodes).toBeGreaterThan(1);
    });

    it('in this process too: the extraction after a panic is unchanged', () => {
      const k = getKernel() as unknown as DebugKernel & { debugPanic(kind: number, budget?: number): void };
      process.env.CODEGRAPH_KERNEL_LANGS = 'python';
      const source = 'def f(a):\n    return g(a).h()\n';
      const before = tryKernelExtract('before.py', source, 'python');
      expect(() => k.debugPanic(3, BUDGET_MS)).toThrow(/^kernel panic: /);
      const after = tryKernelExtract('before.py', source, 'python');
      expect(after).not.toBeNull();
      expect(canon(after!)).toEqual(canon(before!));
    });
  });
});
