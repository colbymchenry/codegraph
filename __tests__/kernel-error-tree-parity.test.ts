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
 * 2b. Java (policy All): the same, and the differences its walker had on
 *    clean trees before it read trees with errors.
 * 2c. C (policy All) and C++ (policy Ascii, the first language that ships
 *    with it): broken files extract through the kernel without deferring and
 *    equal the reference in full objects, in order, errors included; LF,
 *    CRLF, and for C a text outside ASCII. A broken C++ file outside ASCII
 *    still defers; a clean one does not.
 * 2d. Go (policy All): as Java.
 * 2e. Objective-C (policy All): the same, a `.mm` path compared whole and on
 *    the engine's own path (the Objective-C++ split); an `@implementation`
 *    the parser gave up on in a `.mm` is read as the class's.
 * 2f. Pascal (policy All): the same on the pre-parsed text, and a text per
 *    shape the reference reads from a broken file's source text.
 * 2g. Solidity (policy All): as Python.
 * 2h. Nix (policy All): the same, LF, CRLF and a text outside ASCII, and
 *    the parse warning of a file with no symbol.
 * 2i. COBOL (policy All): broken programs, free-format files and copybooks
 *    extract through the kernel without deferring and equal the reference in
 *    full objects, in order, errors included, on the preParsed text both arms
 *    parse; LF, CRLF and a text outside ASCII.
 * 2j. Erlang (policy All): broken modules, headers, escripts and OTP
 *    application files extract through the kernel without deferring and
 *    equal the reference in full objects, in order, errors included; LF,
 *    CRLF and a text outside ASCII. Each reference extraction has a path of
 *    its own (languages/erlang.ts keeps per-path facts in module state).
 * 2k. Rust (policy Ascii): all-ASCII broken files extract through the kernel
 *    without deferring and equal the reference in full objects, in order,
 *    errors included; LF and CRLF; the differences its walker had on clean
 *    trees before. A broken Rust file outside ASCII still defers; a clean one
 *    does not.
 * 2l. CFScript and CFQuery (policy All): the parts a CFML file hands the
 *    kernel, broken, extract through it without deferring and equal the
 *    reference on the same part in full objects, in order, errors included;
 *    broken files on the engine's own path equal it too, part by part; LF,
 *    CRLF and a text outside ASCII.
 * 2m. TypeScript, TSX, JavaScript, JSX and ArkTS (policy Ascii): broken files
 *    extract through the kernel without deferring and equal the reference in
 *    full objects, in order, errors included; LF and CRLF. A broken file
 *    outside ASCII still defers; a clean one does not. The differences the
 *    walker had on clean trees before it read trees with errors.
 * 2n. PHP (policy Ascii): all-ASCII broken files and templates extract
 *    through the kernel without deferring and equal the reference in full
 *    objects, in order, errors included, on the text the preParse wrote; LF
 *    and CRLF. A broken PHP file outside ASCII still defers; a clean one does
 *    not. The differences the walker had on clean trees before.
 * 2o. C# (policy Ascii): broken files extract through the kernel without
 *    deferring and equal the reference in full objects, in order, errors
 *    included, on the pre-parsed text both arms parse; LF and CRLF. A broken
 *    file outside ASCII still defers (unless the preParse blanked its only
 *    character outside ASCII); a clean one does not. The differences the
 *    walker had on clean trees before it read trees with errors.
 * 2p. Ruby (policy Ascii): all-ASCII broken files extract through the kernel
 *    without deferring and equal the reference in full objects, in order,
 *    errors included; LF and CRLF; the differences its walker had on clean
 *    trees before. A broken Ruby file outside ASCII still defers; a clean one
 *    does not.
 * 2q. Swift (policy Ascii): all-ASCII broken files extract through the kernel
 *    without deferring and equal the reference in full objects, in order,
 *    errors included, on the text the composition pre-parse gives both arms;
 *    LF and CRLF; the differences its walker had on clean trees before. A
 *    broken Swift file outside ASCII still defers; a clean one does not.
 * 2r. Kotlin (policy Ascii): all-ASCII broken files extract through the
 *    kernel without deferring and equal the reference in full objects, in
 *    order, errors included, on the pre-parsed text both arms parse; LF and
 *    CRLF; a PHANTOM error (the flag and no ERROR or MISSING node a cursor
 *    shows) is read too. A broken Kotlin file outside ASCII still defers; a
 *    clean one does not. The differences the walker had on clean trees before.
 * 2s. Scala (policy Ascii): broken files, with braces and without, extract
 *    through the kernel without deferring and equal the reference in full
 *    objects (an edge's metadata too), in order, errors included; LF and CRLF,
 *    spaces and tabs; the differences its walker had on clean trees before. A
 *    broken Scala file outside ASCII still defers; a clean one does not.
 * 2t. Dart (policy Ascii): a broken fixture, LF and CRLF, and one text per
 *    shape of the table extract through the kernel without deferring and
 *    equal the reference in full objects, in order, errors included; the
 *    differences the walker had on clean trees before; the parse warning of a
 *    file with no symbol. A broken Dart file outside ASCII still defers; a
 *    clean one does not.
 * 2u. R (policy Ascii): broken files extract through the kernel without
 *    deferring and equal the reference in full objects, in order, errors
 *    included; LF and CRLF; one text per shape of the hook a tree with an
 *    error reaches, PHANTOM trees (the flag and no ERROR or MISSING node a
 *    cursor shows) among them. A broken R file outside ASCII still defers; a
 *    clean one does not.
 * 2v. Lua and Luau (policy Ascii, one walker): broken files extract through
 *    the kernel without deferring and equal the reference in full objects,
 *    in order, errors included; LF and CRLF; Luau written in a `.lua` file;
 *    the differences the walker had on clean trees before. A broken file
 *    outside ASCII still defers; a clean one does not.
 * 2w. VB.NET (policy Ascii): broken files extract through the kernel without
 *    deferring and equal the reference in full objects, in order, errors
 *    included; LF and CRLF; the file ends preParse handles (no final newline,
 *    a lone CR, an empty file, one line). A broken VB.NET file outside ASCII
 *    still defers; a clean one does not.
 * 2x. Terraform (policy Ascii): broken files and variable-definitions files
 *    extract through the kernel without deferring and equal the reference in
 *    full objects, in order, errors included; LF and CRLF; one text per shape
 *    of the hook a tree with an error reaches; the parse warning of a file
 *    with no symbol. A broken Terraform file outside ASCII still defers; a
 *    clean one does not.
 * 3. Policy Defer, set per thread through the test-support export on each
 *    language in turn (none ships on it), defers a broken file, and the
 *    engine's route then gives the reference's result.
 * 4. Policy Ascii, set per thread through the test-support export, on
 *    languages that ship on All.
 * 5. A panic inside the kernel is one file's error: the process lives and
 *    the next file extracts, and stderr stays quiet.
 * 6. Which parse comes first under policy All (UTF-8 first, or UTF-16 only),
 *    pinned per language; a clean text outside ASCII, and a broken one, equal
 *    the reference in both, set per thread through the test-support export.
 *
 * Skips when no kernel binary is staged; CODEGRAPH_KERNEL_EXPECT=1 turns that
 * into a failure (kernel-scaffold.test.ts).
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { extractFromSource } from '../src/extraction';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';
import { EXTRACTORS } from '../src/extraction/languages';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import {
  getKernel,
  tryKernelExtract,
  resetKernelForTests,
  kernelRoutes,
  takeDeferredPreParse,
  kernelDeferred,
  kernelAppliesPreParse,
} from '../src/extraction/kernel';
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
  gdscript: 'extends Node\n\nfunc f(a):\n\treturn g(a).h()\n\n\nclass A:\n\tfunc m():\n\t\treturn run()\n',
};

/** Languages whose scanner asks the platform nothing (or answers from the wasm's tables). */
const PLATFORM_FREE = new Set(['c', 'go', 'java', 'pascal', 'python', 'erlang', 'nix', 'objc', 'solidity', 'cobol', 'cfscript', 'cfquery', 'gdscript']);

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
  debugSetFirstParse(language: string, first?: string): string;
  debugFirstParse(language: string): string;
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

  describe('2b. Java reads its trees with errors natively', () => {
    /** Kernel against reference, full objects in emission order, errors included. */
    function assertJavaParity(filePath: string, source: string, tree: 'E' | 'C' = 'E', minNodes = 1): ExtractionResult {
      process.env.CODEGRAPH_KERNEL_LANGS = 'java';
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('java', source, 'utf8', BUDGET_MS)[0], `${filePath}: the tree's state`).toBe(tree);
      const viaKernel = tryKernelExtract(filePath, source, 'java');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'java');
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

    for (const [name, minNodes] of [['broken-shapes.java', 30], ['broken-template.java', 6], ['broken-wide.java', 12]] as const) {
      it(`${name}, LF and CRLF`, () => {
        assertJavaParity(`pkg/${name}`, read(name), 'E', minNodes);
        assertJavaParity(`pkg/crlf-${name}`, crlf(read(name)), 'E', minNodes);
      });
    }

    // One shape per text (kernel-error-trees.md, Java's table).
    const SHAPES: Record<string, string> = {
      'an ERROR child of a class body': 'class A {\n  int x = 1;\n  # ;\n  void f() { g(x); }\n}\n',
      'a parameter list that never closes': 'class A {\n  void f(int a {\n    g(a);\n  }\n  void h() { f(1); }\n}\n',
      'a method without a body': 'class A {\n  int f(int x)\n  void g() { f(1); }\n}\n',
      'a field without a value': 'class A {\n  int x = ;\n  static final int MAX = ;\n  int y = 1, z = ;\n}\n',
      'a field whose name is a zero-width MISSING node': 'class A {\n  private x = 1;\n  static final y;\n  void f() {}\n}\n',
      'a class without a name': 'class {\n  void f() { g(); }\n}\nclass B { void h() {} }\n',
      'supertype clauses with nothing in them': 'class B extends { }\nclass C implements , D { }\ninterface I extends J, { }\n',
      'imports and a package with nothing to import': 'package ;\nimport ;\nimport static a.;\nimport a.b.C\nclass A {}\n',
      'a call whose arguments never close': 'class A {\n  void f() {\n    g(1;\n    a.b().c(;\n  }\n}\n',
      'method references with a missing side': 'class A {\n  void f() {\n    run(A::, ::g, this::h, B::new);\n  }\n  void h() {}\n}\n',
      'an anonymous class that never closes': 'class A {\n  Runnable r = new Runnable() {\n    public void run() { g(; }\n  ;\n  void k() {}\n}\n',
      'enum constants with broken arguments and bodies': 'enum E {\n  A, B(1, C { int f() { return MAX; } ;\n  static final int MAX = 1;\n}\n',
      'a record whose components never close': 'record R(int x, String y {\n  R { check(x); }\n}\n',
      'Lombok members of a broken class': '@lombok.Data @Builder @Slf4j\nclass A {\n  int count;\n  boolean isOn;\n  final String name = f(;\n}\n',
      'a class body error recovery leaves at file level': 'class A\n  static final int MAX = 1;\n  int y = MAX;\n  void f() { g(MAX); }\n}\n',
      'archetype placeholders': 'package ${package};\n\npublic class ${className} {\n  void run() { ${call}(); }\n}\n',
      'nothing but an error (no symbol: the parse warning)': '$$$ ( ( (\n',
      'a stray character outside ASCII': 'class A {\n  void f() { return g(1) 漢; }\n  static final int NAME_😀 = f();\n}\n',
      // JavaScript's `\s` (U+FEFF yes, U+0085 no) between a method reference's type and `::`.
      'a BOM or a NEXT LINE before `::`': 'class A {\n  void f() {\n    run(A﻿::g);\n    run(B\u0085::h);\n  }\n}\n',
      // JavaScript's `trim()` on a type cut at `<`: U+0085 is not trimmed there.
      'a NEXT LINE before a type\'s `<`': 'class X {\n  Object o = new A\u0085<B>();\n  Object p = new C\u0085<D>() { };\n}\n',
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertJavaParity('Shape.java', text);
        assertJavaParity('ShapeCrlf.java', crlf(text));
      });
    }

    // Differences the walker had on CLEAN trees before it read trees with errors.
    const CLEAN: Record<string, string> = {
      // extractVariable passes `isExported ?? false`: a file-level variable carries `isExported: false`.
      'a file-level variable': 'int x = 1;\nfinal String S = "a";\nvoid f() { int y = 2; }\nclass A { int z = 3; }\n',
      // flushValueRefs takes in a `block` that follows the scope's node: an instance initializer.
      'an instance initializer after a method': 'class A {\n  void f() {}\n  { int k = MAXV; }\n  static final int MAXV = 3;\n}\n',
      // `/\bstatic\b/`: JavaScript's `\b` is ASCII, so `é` is no word character.
      'a modifier word after a letter outside ASCII': 'class A {\n  @B("éstatic éfinal") int XV = 1;\n  void f() { int y = XV; }\n}\n',
      // normalizeJavaType's `/^[A-Za-z_]\w*$/`: an ASCII `\w`.
      'a return type outside ASCII': 'class A {\n  Café get() { return null; }\n  a.b.Ünit u() { return null; }\n}\n',
      // capitalizeJava upper-cases one UTF-16 unit: a name that starts outside the BMP stays
      // as written. (No letter whose case differs between Unicode versions: that is the
      // runtime's table, not the reference's code.)
      'Lombok names that start outside the BMP': '@lombok.Getter @lombok.Setter\nclass A {\n  int 𐐨x;\n  boolean 𐐨b;\n  int ßz;\n}\n',
      // `[...classAnns].find(…)`: of several log annotations, the first as written.
      'several Lombok log annotations': '@Log4j2 @XSlf4j @CommonsLog @Slf4j @Flogger\nclass A {\n  int x;\n}\n',
    };
    for (const [shape, text] of Object.entries(CLEAN)) {
      it(`clean tree: ${shape}, and the same text broken`, () => {
        assertJavaParity('Clean.java', text, 'C');
        assertJavaParity('CleanCrlf.java', crlf(text), 'C');
        assertJavaParity('Broken.java', `${text}class Z { void f( }\n`);
      });
    }

    it('the first Lombok log annotation as written names the log field, on every run', () => {
      // A hash order would pick one of the five at random: twenty runs, each with fresh
      // sets in the kernel, all name the first as written (not the first alphabetically).
      const texts = [
        '@Log4j2 @XSlf4j @CommonsLog @Slf4j @Flogger\nclass A {\n  int x;\n}\n',
        '@lombok.extern.slf4j.XSlf4j @Flogger @CommonsLog @Log4j2 @Slf4j\nclass B {\n  int y;\n  void f( {}\n}\n',
      ];
      for (let run = 0; run < 20; run++) {
        for (const [i, text] of texts.entries()) {
          const result = assertJavaParity(`Log${run}-${i}.java`, text, i === 0 ? 'C' : 'E');
          const log = result.nodes.find((n) => n.name === 'log');
          expect(log?.docstring, `run ${run}`).toBe(i === 0 ? 'Lombok-generated (@Log4j2)' : 'Lombok-generated (@XSlf4j)');
        }
      }
    });

    it('a file-level variable carries isExported: false, a file-level method none', () => {
      const result = assertJavaParity('Top.java', 'int x = 1;\nvoid f() { g(x; }\n');
      const byName = Object.fromEntries(result.nodes.map((n) => [n.name, n]));
      expect(byName.x!.isExported).toBe(false);
      expect(byName.f!.kind).toBe('function');
      expect(byName.f!.isExported).toBeUndefined();
    });

    it('the parse warning of a file with no symbol is the reference\'s; a package is a symbol', () => {
      const result = assertJavaParity('pkg/OnlyErrors.java', '$$$ ( ( (\n');
      expect(result.errors).toEqual([
        {
          message: 'pkg/OnlyErrors.java: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
      expect(assertJavaParity('pkg/PackageOnly.java', 'package a.b;\n$$$ ( ( (\n').errors).toEqual([]);
    });
  });

  describe('2c. C and C++ read their trees with errors natively', () => {
    function assertParity(filePath: string, source: string, language: 'c' | 'cpp', minNodes = 1): ExtractionResult {
      process.env.CODEGRAPH_KERNEL_LANGS = language;
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree(language, source, 'utf8', BUDGET_MS).startsWith('E'), `${filePath}: a tree with an error`).toBe(true);
      const viaKernel = tryKernelExtract(filePath, source, language);
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, language);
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

    for (const [name, language, minNodes] of [
      ['broken-shapes.c', 'c', 20],
      ['broken-wide.c', 'c', 6],
      ['broken-shapes.cpp', 'cpp', 15],
    ] as const) {
      it(`${name}, LF and CRLF`, () => {
        assertParity(`src/${name}`, read(name), language, minNodes);
        assertParity(`src/crlf-${name}`, crlf(read(name)), language, minNodes);
      });
    }

    // One shape per text (kernel-error-trees.md, the C and C++ table).
    const C_SHAPES: Record<string, string> = {
      'an initializer with nothing after `=` (a zero-width MISSING node)': 'int x = ;\nint y = 1;\nstatic const char *s = ;\n',
      'a struct member that never ends': 'struct s {\n  int x\n  void (*fn)(int);\n};\nint f(void) { return 1; }\n',
      'a call whose arguments never close': 'int f(int a) {\n  return g(a;\n}\nint h(void) { return f(1); }\n',
      'a K&R definition after an error': 'int x = ;\nint f(a, b) int a; char *b; { return a; }\n',
      'an initializer table with an empty slot': 'void cb(void) {}\nstatic void (*tbl[])(void) = { cb, &cb, , };\n',
      'a macro defined in a union body': 'union U {\n#define FOOBAR(x) x\n int a;\n};\nint f(void) { return FOOBAR(1) + (; }\n',
      'a definition named by an empty identifier': 'int (void) { return 1; }\nint f(void) { return g(; }\n',
      'a function-like macro whose value ends in a NEXT LINE': 'int f(void) { return TRACE(1) + (; }\n#define TRACE(x) x\u0085\n',
      'a parenthesized callee with a BOM': 'int f(void) { return (﻿*fp)(1) + (; }\n',
      'a member type with a digit outside ASCII': 'struct s { uint_least٣_t a; uint_least8_t b; };\nint f( { }\n',
      'nothing but an error (no symbol: the parse warning)': '$$$ ( ( (\n',
    };
    const CPP_SHAPES: Record<string, string> = {
      'a pure-virtual method error recovery leaves outside its class': 'class M {\n#if X\n  void Clear() { y(); }\n#else\n  virtual void Clear() = 0;\n#endif\n  BAD virtual int Size() const = 0;\n};\n',
      'explicit operator calls in an ERROR child': 'void f(A a, A b, A *p) {\n  a.operator + (b);\n  p->operator<<(b);\n  this->operator()(1);\n  (*p).operator+(b);\n}\n',
      'namespaces and classes from the braces': 'namespace a {\nclass C {\n  NODISCARD absl::string_view name() const;\n  void g() { h(); }\n};\nvoid C::f() { g(); }\n}\nint broken( { }\n',
      'braces that do not balance (no brace scopes)': 'namespace n {\nstruct Config { int retries; void apply() {} } config;\n}\nint broken() { return 1;\n',
      'an out-of-line method after an error': 'namespace a::b {\nstruct S { void m(); };\nvoid S::m() { n( }\n}\n',
      'stack constructions and a local function pointer': 'void f() {\n  Widget w(1, 2);\n  Widget v{1;\n  auto k = &fn<int>;\n  k(1);\n}\n',
      'a class whose base list never closes': 'class A : public B, private C< {\n  A();\n  virtual void f() override;\n};\n',
      'nothing but an error (no symbol: the parse warning)': '$$$ ( ( (\n',
    };
    for (const [language, shapes] of [['c', C_SHAPES], ['cpp', CPP_SHAPES]] as const) {
      for (const [shape, text] of Object.entries(shapes)) {
        it(`${language} shape: ${shape}`, () => {
          assertParity(`src/shape.${language}`, text, language);
          assertParity(`src/shape-crlf.${language}`, crlf(text), language);
        });
      }
    }

    // Texts with a CLEAN tree the walker read differently before this change
    // (the reference's `\s`, `\d`, `\b` and `trim` are JavaScript's; a macro in
    // a union body is no value-read target), each also with an error after it.
    const CLEAN_BEFORE: Array<[string, 'c' | 'cpp', string]> = [
      ['a macro defined in a union body', 'c', 'union U {\n#define FOOBAR(x) x\n int a;\n};\nint f(void) { return FOOBAR(1); }\n'],
      ['a member type with a digit outside ASCII (C)', 'c', 'struct s { uint_least٣_t a; uint_least8_t b; };\n'],
      ['a member type with a digit outside ASCII (C++)', 'cpp', 'struct s { uint_least٣_t a; };\n'],
      ['a macro whose value ends in a NEXT LINE', 'c', '#define TRACE(x) x\u0085\nint f(void) { return TRACE(1); }\n'],
      ['a macro whose value ends in a BOM', 'c', '#define TRACE(x) x﻿\nint f(void) { return TRACE(1); }\n'],
      ['a return type a letter outside ASCII runs into (`\\b`)', 'cpp', 'std::éunique_ptr<Foo> make() { return 0; }\nstd::unique_ptr<Foo> make2() { return 0; }\n'],
      ['a single-argument macro written with a form feed', 'c', '#define NATIVE_FN(name) int\fname(void)\nNATIVE_FN(ok) { return 2; }\n'],
      ['a single-argument macro written with a no-break space', 'c', '#define NATIVE_FN(name) int name(void)\nNATIVE_FN(ok) { return 2; }\n'],
    ];
    for (const [shape, language, text] of CLEAN_BEFORE) {
      it(`${language} clean tree read differently before: ${shape}`, () => {
        process.env.CODEGRAPH_KERNEL_LANGS = language;
        for (const source of [text, crlf(text)]) {
          expect(kernel.debugTree(language, source, 'utf8', BUDGET_MS).startsWith('C'), 'a clean tree').toBe(true);
          const viaKernel = tryKernelExtract(`src/clean.${language}`, source, language);
          expect(viaKernel).not.toBeNull();
          process.env.CODEGRAPH_KERNEL = '0';
          const viaWasm = extractFromSource(`src/clean.${language}`, source, language);
          delete process.env.CODEGRAPH_KERNEL;
          expect(canon(viaKernel!)).toEqual(canon(viaWasm));
        }
        // The same with an error after it (a C++ text outside ASCII then defers by policy).
        // eslint-disable-next-line no-control-regex
        if (language === 'c' || /^[\x00-\x7f]*$/.test(text)) {
          assertParity(`src/broken.${language}`, `${text}int broken( { }\n`, language);
          assertParity(`src/broken-crlf.${language}`, crlf(`${text}int broken( { }\n`), language);
        }
      });
    }

    it('the parse warning of a C file with no symbol is the reference\'s', () => {
      const result = assertParity('src/only-errors.c', '$$$ ( ( (\n', 'c');
      expect(result.errors).toEqual([
        {
          message: 'src/only-errors.c: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
    });

    it('C++ is on policy Ascii: a broken file outside ASCII defers, a clean one does not', () => {
      expect(kernel.debugErrorTreePolicy('cpp')).toBe('ascii');
      const wide = read('broken-wide.cpp');
      for (const source of [wide, crlf(wide)]) {
        expect(kernel.debugTree('cpp', source, 'utf8', BUDGET_MS).startsWith('E')).toBe(true);
        expect(() => kernel.extractFile('src/broken-wide.cpp', source, 'cpp', BUDGET_MS)).toThrow(
          /^defer: parse tree contains errors/
        );
      }
      // The same text repaired: clean, outside ASCII, read by the kernel.
      const clean = wide.replace('g(é;', 'g("é");');
      expect(kernel.debugTree('cpp', clean, 'utf8', BUDGET_MS).startsWith('C')).toBe(true);
      expect(() => kernel.extractFile('src/clean-wide.cpp', clean, 'cpp', BUDGET_MS)).not.toThrow();
    });
  });

  describe('2d. Go reads its trees with errors natively', () => {
    /** Kernel against reference, full objects in emission order, errors included. */
    function assertGoParity(filePath: string, source: string, tree: 'E' | 'C' = 'E', minNodes = 1): ExtractionResult {
      process.env.CODEGRAPH_KERNEL_LANGS = 'go';
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('go', source, 'utf8', BUDGET_MS)[0], `${filePath}: the tree's state`).toBe(tree);
      const viaKernel = tryKernelExtract(filePath, source, 'go');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'go');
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

    for (const [name, minNodes] of [['broken-shapes.go', 30], ['broken-template.go', 5], ['broken-wide.go', 10]] as const) {
      it(`${name}, LF and CRLF`, () => {
        assertGoParity(`pkg/${name}`, read(name), 'E', minNodes);
        assertGoParity(`pkg/crlf-${name}`, crlf(read(name)), 'E', minNodes);
      });
    }

    // One shape per text (kernel-error-trees.md, Go's table).
    const SHAPES: Record<string, string> = {
      'an ERROR child of the file and of a block': 'package p\n\nvar x = 1\n# ;\nfunc f() {\n\t$\n\tg(x)\n}\n',
      'a parameter list that never closes': 'package p\n\nfunc f(a int {\n\tg(a)\n}\n\nfunc h() { f(1) }\n',
      'a method whose receiver never closes': 'package p\n\ntype T struct{}\n\nfunc (t *T M() {}\nfunc (t *T) N() { t.M() }\n',
      'a function without a body, beside an error': 'package p\n\nfunc f(x int) int\nfunc g() { f(1) $ }\n',
      'a function, a type and a spec named by a zero-width MISSING identifier': 'package p\n\nfunc () {}\ntype struct{}\nvar = 1\nconst = 2\nfunc g() {}\n',
      'a function written in a body, without a name and with one (error recovery reads both as function literals)': 'package p\n\nfunc f() {\n\tfunc () { g() }\n\tfunc h() { k() }\n}\n',
      'var and const groups with a spec that has no value': 'package p\n\nvar (\n\tA = 1\n\tB =\n\tC, D = f(), g\n)\n\nconst (\n\tX = iota\n\tY\n\tZ =\n)\n',
      'imports with nothing to import': 'package p\n\nimport (\n\t"a"\n\t"b\n)\n\nimport x\nimport ( "c" "d" )\n',
      'struct and interface bodies with broken members': 'package p\n\ntype S struct { *Base; pkg.T; A, B int; c\ntype I interface { M(; N() T; Base; ~int | float64 }\n',
      'a call whose arguments never close': 'package p\n\nfunc f() {\n\tg(1\n\ta.b().c(\n}\n',
      'a selector call whose field is missing': 'package p\n\nfunc f() {\n\ta.()\n\tb.\n}\n',
      'new() and make() with no type: an empty type is no type': 'package p\n\nfunc f() {\n\tnew( ).Host()\n\tmake().Add()\n\tnew(Route).Host()\n\tnew(pkg.).H()\n\t$\n}\n',
      'keyed elements with a missing key or value': 'package p\n\nfunc f() {}\n\nvar x = T{A: f, B: }\nvar y = T{: f}\nvar z = T{A: /*c*/ f}\n',
      'assignments with a missing side': 'package p\n\nfunc f() {}\n\nfunc g() {\n\tx =\n\t= f\n\th = f\n\tf = f\n}\n',
      'a generic alias (no rule in the grammar)': 'package p\n\ntype List[T any] struct{ items []T }\ntype Set[T comparable] = map[T]struct{}\ntype Items[T any] = List[T]\n',
      'a text/template kept as a .go file': 'package {{.Pkg}}\n\nfunc {{.Name}}() {\n\t{{.Call}}()\n}\n\nfunc helper() { run() }\n',
      'nothing but an error (no symbol: the parse warning)': '$$$ ( ( (\n',
      'a stray character outside ASCII': 'package p\n\nfunc f() {\n\tg(1) 漢\n}\n\nconst NAME_😀 = 1\n',
      // JavaScript's `\s` and `trim()`: U+FEFF is a space there, U+0085 is not.
      'a BOM in a receiver, a return type, a chain and a builtin\'s type': 'package p\n\nfunc (\ufeffs *Foo) M() {}\nfunc K() \ufeffFoo {}\nfunc f() {\n\ta\ufeff.b.Exec()\n\tnew(pkg.\ufeffRoute).H()\n}\n',
      'a NEXT LINE in a receiver, a chain and a builtin\'s type': 'package p\n\nfunc (s\u0085*Foo) P() {}\n\nfunc f() {\n\ta\u0085.b.Exec()\n\tnew(pkg.\u0085Route).Host()\n}\n',
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertGoParity('shape.go', text);
        assertGoParity('shape-crlf.go', crlf(text));
      });
    }

    // Differences the walker had on CLEAN trees before it read trees with errors.
    const CLEAN: Record<string, string> = {
      // getReceiverType's `/\(\s*(?:[A-Za-z_]\w*\s+)?\*?\s*([A-Za-z_]\w*)/`: an ASCII `\w`.
      'a receiver named or typed outside ASCII': 'package p\n\ntype Foo struct{}\n\nfunc (sé *Foo) M() {}\nfunc (s *Fooé) N() {}\n',
      // extractGoReturnType's `/^[A-Za-z_]\w*$/`: an ASCII `\w`, no returnType.
      'a return type outside ASCII': 'package p\n\nfunc F() Fooé { return nil }\nfunc G() *pkg.Bär { return nil }\n',
      // The 2-hop chain `/^[A-Za-z_]\w*\.[A-Za-z_]\w*$/`: an ASCII `\w`.
      'a 2-hop call chain outside ASCII': 'package p\n\nfunc f() {\n\ta.bé.Exec()\n}\n',
      // flushValueRefs takes in a `block` that follows the scope's node: tree-sitter-go accepts
      // statements at file level.
      'a block after a function at file level': 'package p\n\nconst MAXV = 3\n\nfunc f() {}\n\n{\n\tg(MAXV)\n}\n\nx := 1\n{\n\th(MAXV)\n}\n',
    };
    for (const [shape, text] of Object.entries(CLEAN)) {
      it(`clean tree: ${shape}, and the same text broken`, () => {
        assertGoParity('clean.go', text, 'C');
        assertGoParity('clean-crlf.go', crlf(text), 'C');
        assertGoParity('broken.go', `${text}func z( {\n}\n`);
      });
    }

    it('the parse warning of a file with no symbol is the reference\'s; an import is a symbol', () => {
      const result = assertGoParity('pkg/only_errors.go', 'package p\n$$$ ( ( (\n');
      expect(result.errors).toEqual([
        {
          message: 'pkg/only_errors.go: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
      expect(assertGoParity('pkg/import_only.go', 'package p\nimport "x"\n$$$ ( ( (\n').errors).toEqual([]);
    });
  });

  describe('2e. Objective-C reads its trees with errors natively', () => {
    /**
     * The kernel's reading of `source` as Objective-C equals the wasm walker's
     * of the same text, in full objects and in order, errors included. A `.mm`
     * path is compared whole (the kernel was called with the whole text; the
     * engine's own path splits it, and that path is compared on its own).
     */
    function assertParity(filePath: string, source: string, minNodes = 1): ExtractionResult {
      process.env.CODEGRAPH_KERNEL_LANGS = 'objc';
      delete process.env.CODEGRAPH_KERNEL;
      const pre = EXTRACTORS.objc!.preParse!(source, filePath);
      expect(kernel.debugTree('objc', pre, 'utf8', BUDGET_MS).startsWith('E'), `${filePath}: a tree with an error`).toBe(true);
      const viaKernel = tryKernelExtract(filePath, source, 'objc');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = filePath.endsWith('.mm')
        ? new TreeSitterExtractor(filePath, source, 'objc').extract()
        : extractFromSource(filePath, source, 'objc');
      delete process.env.CODEGRAPH_KERNEL;

      const k = canon(viaKernel!);
      const w = canon(viaWasm);
      expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
      expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
      expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
      expect(k.errors, `${filePath}: errors`).toEqual(w.errors);
      expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
      if (filePath.endsWith('.mm')) {
        // The engine's path: the Objective-C++ split, each part through the kernel.
        const viaEngine = canon(extractFromSource(filePath, source, 'objc'));
        process.env.CODEGRAPH_KERNEL = '0';
        const viaEngineWasm = canon(extractFromSource(filePath, source, 'objc'));
        delete process.env.CODEGRAPH_KERNEL;
        expect(viaEngine, `${filePath}: the engine path`).toEqual(viaEngineWasm);
      }
      return viaKernel!;
    }
    const read = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
    const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');

    for (const [name, minNodes] of [
      ['broken-shapes.m', 20],
      ['broken-wide.m', 8],
      ['broken-impl.mm', 5],
    ] as const) {
      it(`${name}, LF and CRLF`, () => {
        assertParity(`src/${name}`, read(name), minNodes);
        assertParity(`src/crlf-${name}`, crlf(read(name)), minNodes);
      });
    }

    it('an @implementation the parser gave up on in a .mm: its methods are the class\'s', () => {
      // The walker read these as functions with no owner before it took the
      // reference's holdsBrokenImplementation path.
      const result = assertParity('src/broken-impl.mm', read('broken-impl.mm'), 5);
      const methods = result.nodes.filter((n) => n.kind === 'method').map((n) => n.qualifiedName);
      expect(methods).toEqual(['Engine::engineWithParts:', 'Engine::initWithParts:']);
      // The same text as a `.m` is not read that way, in either extractor.
      const asM = assertParity('src/broken-impl.m', read('broken-impl.mm'), 3);
      expect(asM.nodes.filter((n) => n.kind === 'method')).toEqual([]);
    });

    // One shape per text (kernel-error-trees.md, the Objective-C table).
    const OBJC_SHAPES: Record<string, [string, string]> = {
      'a chained send whose inner selector is one MISSING keyword (`innerSelector ? … : methodName`)': ['src/shape.m', 'void f(void) { x = [[Foo] go]; }\n'],
      'an initializer with nothing after `=`': ['src/shape.m', 'static NSString *const kKey = ;\nint x = ;\nint y = 1;\n'],
      'a message whose arguments never close': ['src/shape.m', '@implementation A\n- (void)m { [self n:1 o:; }\n- (void)k { [self m]; }\n@end\n'],
      'a property and an import with nothing named': ['src/shape.m', '#import \n#import ""\n@interface A\n@property (nonatomic, strong) NSString *;\n@property int x;\n@end\n'],
      'a class with an empty superclass and protocol list': ['src/shape.m', '@interface A : { }\n@end\n@interface B : NSObject <P, >\n- (void)m;\n@end\n'],
      'an implementation without a name': ['src/shape.m', '@implementation\n- (void)m { g(); }\n@end\n@implementation C\n- (void)n {}\n@end\n'],
      'a conditional in an enum body': ['src/shape.m', 'enum E {\n  A,\n#if X\n  B,\n#endif\n};\n@interface Foo : NSObject\n- (void)bar;\n@end\n'],
      'function values in a call that never closes': ['src/shape.m', 'void f(void) {}\nvoid g(void) { reg(f, &f, @selector(f), @selector(a:b:), ; }\nstatic void (*tbl[])(void) = { f, , g };\n'],
      'a block that never closes': ['src/shape.m', 'void f(void) { dispatch_async(q, ^{ [self g]; ); }\nvoid h(void) { f(); }\n'],
      'an @implementation the parser gave up on, two classes': ['src/shape.mm', '@implementation A\n- (void)m { R r = Make({{0,0}, s}); }\n- (void)n { [self m]; }\n@end\n@implementation B\n- (void)z {}\n@end\n'],
      'nothing but an error (no symbol: the parse warning)': ['src/shape.m', '$$$ ( ( (\n'],
    };
    for (const [shape, [file, text]] of Object.entries(OBJC_SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertParity(file, text);
        assertParity(file.replace('shape', 'shape-crlf'), crlf(text));
      });
    }

    it('the parse warning of an Objective-C file with no symbol is the reference\'s', () => {
      const result = assertParity('src/only-errors.m', '$$$ ( ( (\n');
      expect(result.errors).toEqual([
        {
          message: 'src/only-errors.m: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
    });
  });

  describe('2f. Pascal reads its trees with errors natively', () => {
    function assertParity(filePath: string, source: string, minNodes = 1): ExtractionResult {
      process.env.CODEGRAPH_KERNEL_LANGS = 'pascal';
      delete process.env.CODEGRAPH_KERNEL;
      // The tree both arms parse is the pre-parsed text's.
      const parsed = EXTRACTORS.pascal!.preParse!(source, filePath);
      expect(kernel.debugTree('pascal', parsed, 'utf8', BUDGET_MS).startsWith('E'), `${filePath}: a tree with an error`).toBe(true);
      const viaKernel = tryKernelExtract(filePath, source, 'pascal');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'pascal');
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

    for (const [name, minNodes] of [
      ['broken-shapes.pas', 15],
      ['broken-wide.pas', 6],
    ] as const) {
      it(`${name}, LF and CRLF`, () => {
        assertParity(`src/${name}`, read(name), minNodes);
        assertParity(`src/crlf-${name}`, crlf(read(name)), minNodes);
      });
    }

    // One shape per text (kernel-error-trees.md, the Pascal table).
    const SHAPES: Record<string, string> = {
      "a routine's header a broken routine swallowed, parsed as a statement (no call; its class from the text)":
        "unit U;\ninterface\nimplementation\nprocedure TOne.P;\nbegin\n  x := 1;\nprocedure TFoo.Bar;\nbegin\n  Baz;\n  Qux.Run;\nend;\nend.\n",
      "a routine the tree did not parse: its class, name, parameters and locals from the source text":
        "unit U;\ninterface\nimplementation\nprocedure TOne.Run(A: TBar);\nvar\n  L: TList;\nbegin\n  x := 1;\nprocedure TTwo.Other(C: TQ);\nvar M: TM;\nbegin\n  C.Go.On;\n  M.Go.On;\n  L.Go.On;\n  A.Go.On;\n  Helper;\n  Value := 1;\n  Y := Value;\n  inherited;\n  inherited Other;\nend;\nend.\n",
      "declarations read from the text: lists, a type ending in `.`, `:=`, a routine type, comments, U+3000":
        "unit U;\ninterface\nimplementation\nprocedure TOne.P;\nbegin\n  x := 1;\nprocedure TTwo.Q(A: TArg; var B, C: TBC): TRes;\nvar\n  a, b: TFoo;\n  c\u3000: TBar.TBaz.;\n  d := 1;\n  f: procedure of object;\n  { i: TNo; } j: (* k: TNo; *) Sys.TYes; // l: TNo\nbegin\n  a.X.Y; b.Y.Z; c.Z.W; d.V.U; f.V.U; j.T.S; i.S.R; k.R.Q; l.W.V; A.B.C; C.D.E; Result.F.G;\n  E := Handler; F := Handler; f := Handler; c := Handler;\nend;\nend.\n",
      "a nested routine read from the text, and its outer routine resumed after it":
        "unit U;\ninterface\nimplementation\nprocedure TOne.P;\nbegin\n  x := 1;\nprocedure TFoo.Outer(A: TA);\nvar\n  L: TL;\n  procedure Inner(X: TX);\n  var Y: TY;\n  begin\n    X.Go.On; L.Go.On; A.Go.On; Y.Go.On;\n  end;\nvar M: TM;\nbegin\n  M.Go.On; L.Go.On; A.Go.On; X.Go.On; Y.Go.On;\nend;\nend.\n",
      "types the grammar cannot read that run into a class and an interface":
        "unit U;\ninterface\ntype\n  TPercent = 0 .. 100;\n  TArea = class(TBase)\n    procedure Run;\n  end;\n  TBits = set of 0..255;\n  TIntf = interface\n    procedure Go;\n  end;\nimplementation\nprocedure TArea.Run;\nbegin\n  Go;\nend;\nend.\n",
      "an implementation whose header a parse error ran into":
        "unit U;\ninterface\nprocedure A;\nprocedure B;\nimplementation\nprocedure A;\nvar x: Integer = ;\nbegin\n  B;\nend;\nprocedure B;\nbegin\n  A;\nend;\nend.\n",
      "routines a broken routine swallowed, which start their lines where it does":
        "unit U;\ninterface\nimplementation\nprocedure A;\n  procedure N;\n  begin\n  end;\nbegin\n  x := ;\nprocedure B;\nbegin\n  C;\nend;\nprocedure D;\nbegin\n  B;\nend;\nend.\n",
      "a declClass error recovery left outside its declType":
        "unit U;\ninterface\ntype\n  TOrderService = class(TBase)\n  protected\n    FCount: Integer;\n    procedure Run;\n    function Get\n  end;\nimplementation\nend.\n",
      "a declIntf error recovery left outside its declType":
        "unit U;\ninterface\ntype\n  IService = interface\n    procedure Run;\n    function Get\n  end;\nimplementation\nend.\n",
      "empty names (zero-width MISSING identifiers): unit, uses, const, routine":
        "unit ;\ninterface\nuses A, , B;\nconst\n  = 1;\nimplementation\nprocedure .Run;\nbegin\n  Go;\nend;\nend.\n",
      "a broken routine whose parse holds a routine at its own column before its body: the unit's, and its range":
        "unit U;\ninterface\nimplementation\nprocedure A;\nvar x: Integer = ;\nprocedure B;\nbegin\n  C;\nend;\nbegin\n  D;\nend;\nend.\n",
      "a `class procedure` header the text reads":
        "unit U;\ninterface\nimplementation\nprocedure TOne.P;\nbegin\n  x := 1;\nclass procedure TTwo.Q;\nbegin\n  Baz;\nend;\nend.\n",
      "a keyword written with a letter outside ASCII (`claſs`) is no header (`/i` without `u`)":
        "unit U;\ninterface\nimplementation\nprocedure TOne.P;\nbegin\n  x := 1;\nclaſs procedure TTwo.Q;\nbegin\n  Baz;\nend;\nend.\n",
      "spaces only JavaScript's `\\s` holds (U+FEFF) and one only Rust's holds (U+0085) after `procedure`":
        "unit U;\ninterface\nimplementation\nprocedure TOne.P;\nbegin\n  x := 1;\n  procedure\u0085TTwo.Q;\n  procedure\uFEFFTTwo.R;\n  TTwo.S;\nend;\nend.\n",
      "a bare `inherited` in a routine named by an empty name (`procedure TFoo.;`): no call":
        "unit U;\nimplementation\nprocedure TFoo.;\nbegin\n  inherited;\n  begin inherited; end;\nend;\nend.\n",
      "nothing but an error (no symbol: the parse warning)":
        "$$$ ( ( (\n",
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertParity('src/shape.pas', text);
        assertParity('src/shape-crlf.pas', crlf(text));
      });
    }

    it('reads a broken routine\'s scope from the source text (pinned on the kernel arm)', () => {
      const result = assertParity('src/text.pas', SHAPES["declarations read from the text: lists, a type ending in `.`, `:=`, a routine type, comments, U+3000"]!);
      const names = result.unresolvedReferences.map((r) => r.referenceName);
      // The class and the locals of `TTwo.Q`, whose header the tree did not parse.
      expect(names).toContain('{call@TTwo}.:TFoo.X.Y');
      // A type that ends in `.` gives an empty name (`split('.').pop()`).
      expect(names).toContain('{call@TTwo}.:.Z.W');
      expect(names).toContain('{ref@TTwo}.Handler');
    });

    it('the parse warning of a file with no symbol is the reference\'s', () => {
      const result = assertParity('src/only-errors.pas', '$$$ ( ( (\n');
      expect(result.errors).toEqual([
        {
          message: 'src/only-errors.pas: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
    });
  });

  describe('2g. Solidity reads its trees with errors natively', () => {
    /** Kernel against reference, full objects in emission order, errors included. */
    function assertSolidityParity(filePath: string, source: string, minNodes = 1): ExtractionResult {
      process.env.CODEGRAPH_KERNEL_LANGS = 'solidity';
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('solidity', source, 'utf8', BUDGET_MS).startsWith('E'), `${filePath}: a tree with an error`).toBe(true);
      const viaKernel = tryKernelExtract(filePath, source, 'solidity');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'solidity');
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

    for (const [name, minNodes] of [['broken-shapes.sol', 30], ['broken-wide.sol', 6]] as const) {
      it(`${name}, LF and CRLF`, () => {
        assertSolidityParity(`src/${name}`, read(name), minNodes);
        assertSolidityParity(`src/crlf-${name}`, crlf(read(name)), minNodes);
      });
    }

    // One shape per text (kernel-error-trees.md, Solidity's table).
    const SHAPES: Record<string, string> = {
      'an ERROR child of the source unit (a file-level event)': 'event FileEvent(address indexed who);\ncontract C { function f() public { emit FileEvent(msg.sender); } }\n',
      'an ERROR child of a contract body': 'contract C {\n  uint transient lock;\n  function f() public { g(); }\n}\n',
      'an ERROR child of a function body': 'contract C {\n  function f() public {\n    g(1;\n    h();\n  }\n}\n',
      'a broken heritage list (ancestors still emitted)': 'contract C is A, B.D, {\n  function f() public {}\n}\ncontract E is { }\n',
      'a contract with storage at a layout': 'contract C layout at 0x10 {\n  uint x;\n}\n',
      'a broken struct and enum': 'struct S { uint a uint b; }\nenum E { A, , C }\ncontract C { struct T { uint ; } }\n',
      'a broken event and error': 'contract C {\n  event E(uint a, );\n  error Err(address who;\n  function f() public { revert Err(msg.sender); }\n}\n',
      'modifier invocations that never close': 'contract C {\n  constructor(uint s) Base(s onlyOwner {}\n  function f() public whenNotPaused( onlyOwner {}\n}\n',
      'calls, emits and reverts that never close': 'contract C {\n  function f() public {\n    emit E(1;\n    revert Err(2;\n    t.call{value: 1}(;\n    new A(;\n    this.g(;\n  }\n}\n',
      'imports without a source': 'import ;\nimport {A} from ;\nimport "";\nimport "a.sol";\n',
      'a constant without a value, a type without a name': 'uint constant K = ;\nuint constant L = M;\ntype = uint;\ntype T is uint;\n',
      'broken inline assembly': 'contract C {\n  function f() public {\n    assembly {\n      let x := add(1,\n    }\n    g();\n  }\n}\n',
      'a stray character no Solidity file holds': 'contract C {\n  function f() public { g(#1); h(`x`); k(\\); }\n}\n',
      'a stray character outside ASCII': 'contract É { function 漢() public {} }\ncontract C { function f() public { g(1) 😀; } }\n',
      'a string that never closes': 'contract C {\n  function f() public { g(); }\n  string s = "never closed;\n}\n',
      // JavaScript's `\s` in the parenthesized-callee pattern: U+FEFF is a space, U+0085 is not.
      'a BOM and a NEXT LINE in a parenthesized callee': 'contract C {\n  function f() public {\n    (\ufeffa)();\n    (\u0085b)();\n    g(1;\n  }\n}\n',
      'nothing but an error (no symbol: the parse warning)': '$$$ ( ( (\n',
      'a pragma and an error (a pragma is no symbol)': 'pragma solidity ^0.8.0;\n$$$ ( ( (\n',
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertSolidityParity('src/Shape.sol', text);
        assertSolidityParity('src/ShapeCrlf.sol', crlf(text));
      });
    }

    it('the parse warning of a file with no symbol is the reference\'s; an import is a symbol', () => {
      const result = assertSolidityParity('src/OnlyErrors.sol', 'pragma solidity ^0.8.0;\n$$$ ( ( (\n');
      expect(result.errors).toEqual([
        {
          message: 'src/OnlyErrors.sol: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
      expect(assertSolidityParity('src/ImportOnly.sol', 'import "a.sol";\n$$$ ( ( (\n').errors).toEqual([]);
    });
  });

  describe('2h. Nix reads its trees with errors natively', () => {
    /** Kernel against reference, full objects in emission order, errors included. */
    function assertNixParity(filePath: string, source: string, minNodes = 1): ExtractionResult {
      process.env.CODEGRAPH_KERNEL_LANGS = 'nix';
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('nix', source, 'utf8', BUDGET_MS)[0], `${filePath}: a tree with an error`).toBe('E');
      const viaKernel = tryKernelExtract(filePath, source, 'nix');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'nix');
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

    for (const [name, minNodes] of [['broken-shapes.nix', 20], ['broken-template.nix', 5], ['broken-wide.nix', 8]] as const) {
      it(`${name}, LF and CRLF`, () => {
        assertNixParity(`pkgs/${name}`, read(name), minNodes);
        assertNixParity(`pkgs/crlf-${name}`, crlf(read(name)), minNodes);
      });
    }

    // One shape per text (kernel-error-trees.md, Nix's table).
    const SHAPES: Record<string, string> = {
      'a binding without a value (a zero-width MISSING node)': '{ a = ; b = f 1; }\n',
      'a binding without a name': '{ = 1; b = f 1; }\n',
      'an attribute path whose last part is missing': '{ a. = 1; b.c. = f 1; d = g 2; }\n',
      'keys that are strings and interpolations, beside an error': '{ "a b" = f 1; ${x} = g 2; a.${b}.c = h 3; "" = k 4; c = ; }\n',
      'function bindings whose body is missing': '{ f = x: ; g = x: y: ; h = { a, b ? }: a; k = x: x; }\n',
      'formals that never close': '{ f = { a, b ? g 1, ... : a; h = x: x; }\n',
      'a comment after a curried colon, beside an error': '{ f = x: # c\n  ; g = (x: # c\n  ); h = y: z: # d\n  k y; }\n',
      'inherit with nothing to inherit': '{ inherit ; inherit (x) ; inherit (y a; b = f 1; }\n',
      'an inherit list with a comment and a broken item': '{ inherit a # c\n  b $ c; inherit (p) "q" ${r} s; }\n',
      'import with no path or a broken one': 'let a = import ; b = import ./a.nix { ; c = import (./c.nix; d = builtins.import "./d.nix" x; in { inherit a b c d; }\n',
      'callPackage with a broken argument set': '{ p = callPackage ./pkg.nix { a = ; }; q = pkgs.callPackage ../tools/q { inherit b; ; r = callPackages ./r.nix; }\n',
      'an apply chain that never closes': '{ x = f a b (g c; y = h 1; }\n',
      'applies whose parent is an error': '{ a = (f x) y $ ; b = (g) (h) ; c = $ (k 1) 2; }\n',
      'a string that never closes': '{ a = f 1; b = "unclosed ${g 2}; c = h 3; }\n',
      'an interpolation that never closes': '{ a = "x ${f y; b = g 1; }\n',
      'an indented string that never closes': "{ a = f 1; b = ''\n  text ${g x} more\n; c = h 2; }\n",
      'a let without its body': 'let a = f 1; b = g a; in\n',
      'a legacy let attribute set, broken': 'let { a = f 1; body = a; \n',
      'rec, with and assert, broken': 'rec { a = 1; b = with pkgs; [ a b ; c = assert x; d; e = f a; }\n',
      'module lists with broken entries': '{ imports = [ ./a.nix ../b ./c${x}.nix (import ./d.nix) $ ]; x.modules = [ ./m.nix ; }\n',
      'paths and URIs, broken': '{ a = <nixpkgs; b = ./; c = ~/x; d = https://example.com/x; e = f ./g.nix $; }\n',
      'a comment that never closes': '{ a = f 1; /* never closed\n  b = 2; }\n',
      'a formal default that holds a binding, broken': '{ a ? { b = f 1; }, c : d\n',
      'select with or, and has-attr, broken': '{ a = x.y or ; b = x ? ; c = x.${y} or z; d = f x.y; }\n',
      'nothing but an error (no symbol: the parse warning)': '$$$ ( ( (\n',
      'a stray character outside ASCII': '{ a = f 1 漢; NAME_😀 = g 2; }\n',
      // JavaScript's `trim()` and `\s`: U+FEFF is a space there, U+0085 is not; both are errors to tree-sitter-nix.
      'a BOM and a NEXT LINE in keys and paths': '{ a﻿ = f 1; b = import ./a\u0085.nix; c\u0085 = g; d = import ./e﻿.nix; e = ; }\n',
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertNixParity('shape.nix', text);
        assertNixParity('shape-crlf.nix', crlf(text));
      });
    }

    it('the parse warning of a file with no symbol is the reference\'s; an import is a symbol', () => {
      const result = assertNixParity('pkgs/only-errors.nix', '$$$ ( ( (\n');
      expect(result.errors).toEqual([
        {
          message: 'pkgs/only-errors.nix: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
      expect(assertNixParity('pkgs/import-only.nix', 'import ./a.nix $$$ ( (\n').errors).toEqual([]);
    });
  });

  describe('2i. COBOL reads its trees with errors natively', () => {
    // Both arms parse the preParsed text (a free-format file shifted 7 columns, SQL include
    // periods written in): the tree's state is asked of that text.
    const pre = (source: string, filePath: string): string => EXTRACTORS.cobol!.preParse!(source, filePath);
    /** Kernel against reference, full objects in emission order, errors included. */
    function assertCobolParity(filePath: string, source: string, tree: 'E' | 'C' = 'E', minNodes = 1): ExtractionResult {
      process.env.CODEGRAPH_KERNEL_LANGS = 'cobol';
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('cobol', pre(source, filePath), 'utf8', BUDGET_MS)[0], `${filePath}: the tree's state`).toBe(tree);
      const viaKernel = tryKernelExtract(filePath, source, 'cobol');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'cobol');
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

    for (const [name, minNodes] of [
      ['broken-shapes.cbl', 15],
      ['broken-free.cob', 9],
      ['broken-wide.cbl', 7],
      ['BROKEN-COPY.CPY', 8],
      ['broken-proc.cpy', 4],
    ] as const) {
      it(`${name}, LF and CRLF`, () => {
        assertCobolParity(`app/${name}`, read(name), 'E', minNodes);
        assertCobolParity(`app/crlf-${name}`, crlf(read(name)), 'E', minNodes);
      });
    }

    /** A fixed-format program around `body` (procedure division) and `data` (working storage). */
    const program = (body: string[], data: string[] = []): string =>
      [
        '       IDENTIFICATION DIVISION.',
        '       PROGRAM-ID. SHAPE.',
        '       DATA DIVISION.',
        '       WORKING-STORAGE SECTION.',
        ...data,
        '       PROCEDURE DIVISION.',
        ...body,
        '',
      ].join('\n');
    // One shape per text (kernel-error-trees.md, COBOL's table).
    const SHAPES: Record<string, string> = {
      'an ERROR child of a paragraph: walked, its calls the paragraph\'s': program([
        '       MAIN.',
        '           MOVE MOVE MOVE.',
        "           CALL 'AFTER'.",
        '           STOP RUN.',
      ]),
      'an ERROR entry of working storage: skipped, a COPY inside it never seen': program(
        ['       MAIN.', '           STOP RUN.'],
        ['       01  WS-A                PIC X.', '           ))) COPY NOTSEEN.', '       01  WS-B                PIC X.']
      ),
      'data items without a name, a VALUE without a literal, an 88 without a name': program(
        ['       MAIN.', "           EXEC CICS LINK PROGRAM(WS-P) END-EXEC", '           STOP RUN.'],
        [
          '       01  WS-G.',
          '           05                  PIC X.',
          '           05 WS-P             PIC X(8) VALUE.',
          '              88               VALUE "Y".',
          "       01  WS-P                PIC X(8) VALUE 'LATER'.",
        ]
      ),
      'a group item whose level runs into an error': program(
        ['       MAIN.', '           MOVE 1 TO WS-B1.', '           STOP RUN.', '           MOVE MOVE MOVE.'],
        ['       01  WS-B.', '           05 WS-B1            PIC ((9.', '           05 WS-B2            PIC 9.', '       77  WS-C                PIC 9.']
      ),
      'PROGRAM-ID without a name': '       IDENTIFICATION DIVISION.\n       PROGRAM-ID.\n       PROCEDURE DIVISION.\n       MAIN.\n           CALL \'X\'.\n',
      'COPY without a book, COPY of a quote': program(['       MAIN.', '           COPY .', "           COPY ''.", '           COPY "B".', '           STOP RUN.', '           MOVE MOVE MOVE.']),
      'PERFORM without a label, THRU without its end': program([
        '       MAIN.',
        '           PERFORM THRU EXIT-P.',
        '           PERFORM MAIN THRU.',
        '           PERFORM.',
        '           STOP RUN.',
        '       EXIT-P.',
        '           EXIT.',
      ]),
      'CALL of an empty string, CALL whose USING never ends': program([
        '       MAIN.',
        "           CALL ''.",
        "           CALL ' '.",
        "           CALL 'X' USING",
        '           STOP RUN.',
        '           MOVE MOVE MOVE.',
      ]),
      'GO TO without a target, writes without a target': program([
        '       MAIN.',
        '           GO TO.',
        '           MOVE 1 TO.',
        '           ADD 1 TO WS-A GIVING.',
        '           SUBTRACT 1 FROM.',
        '           COMPUTE = 1.',
        '           STOP RUN.',
      ]),
      'EXEC blocks that never reach END-EXEC': program([
        '       MAIN.',
        "           EXEC CICS RETURN TRANSID('ab1')",
        '           STOP RUN.',
        '       LAST.',
        '           EXEC SQL INCLUDE SQLCA',
      ]),
      'a paragraph header and a section header without their period': program([
        '       MAIN',
        "           CALL 'IN-MAIN'.",
        '       SEC SECTION',
        '       P1.',
        "           CALL 'IN-P1'.",
      ]),
      'a free-format file with an error before its first marker': '01 ((\nIDENTIFICATION DIVISION.\nPROGRAM-ID. FREE.\nPROCEDURE DIVISION.\nMAIN.\n    CALL "F".\n',
      'a file with no marker at all (neither free nor fixed)': 'MAIN.\n    CALL "F".\n    MOVE MOVE.\n',
      'nothing but an error (no symbol: the parse warning)': '$$$ ( ( (\n',
      'a stray character outside ASCII and JavaScript\'s spaces in an EXEC block': program(
        [
          '       MAIN.',
          '           MOVE 1 TO WS-É 漢 ((.',
          '           EXEC CICS LINK﻿PROGRAM(WS-P) END-EXEC',
          '           EXEC CICS LINK\u0085PROGRAM(WS-P) END-EXEC',
          '           EXEC SQL INCLUDE﻿MEMBER END-EXEC',
          '           STOP RUN.',
        ],
        ["       01  WS-É                PIC X VALUE 'É'.", "       01  WS-P                PIC X(8)﻿VALUE﻿'P1'."]
      ),
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertCobolParity('shape.cbl', text);
        assertCobolParity('shape-crlf.cbl', crlf(text));
      });
    }

    it('the parse warning of a file with no symbol is the reference\'s; an import is a symbol', () => {
      const result = assertCobolParity('app/ONLY-ERRORS.cbl', '$$$ ( ( (\n');
      expect(result.errors).toEqual([
        {
          message: 'app/ONLY-ERRORS.cbl: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
      expect(assertCobolParity('app/COPY-ONLY.cpy', '           COPY BOOK1.\n           $$$ ( ( (\n').errors).toEqual([]);
    });
  });

  describe('2j. Erlang reads its trees with errors natively', () => {
    // languages/erlang.ts keeps a file's export set and last function in
    // module state keyed by its path, and reuses them when the next
    // extraction has the same path: every reference extraction here gets a
    // folder of its own, and the file's own name (gen_server's `?MODULE`,
    // `.app.src`) is kept.
    let unique = 0;
    const own = (filePath: string): string => `e${++unique}/${filePath}`;

    /** Kernel against reference, full objects in emission order, errors included. */
    function assertErlangParity(name: string, source: string, tree: 'E' | 'C' = 'E', minNodes = 1): ExtractionResult {
      const filePath = own(name);
      process.env.CODEGRAPH_KERNEL_LANGS = 'erlang';
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('erlang', source, 'utf8', BUDGET_MS)[0], `${filePath}: the tree's state`).toBe(tree);
      const viaKernel = tryKernelExtract(filePath, source, 'erlang');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'erlang');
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

    for (const [name, minNodes] of [
      ['broken-shapes.erl', 25],
      ['broken-wide.erl', 5],
      ['broken-header.hrl', 6],
      ['broken-script.escript', 3],
      ['broken-app.app.src', 1],
    ] as const) {
      it(`${name}, LF and CRLF`, () => {
        assertErlangParity(name, read(name), 'E', minNodes);
        assertErlangParity(name, crlf(read(name)), 'E', minNodes);
      });
    }

    // One shape per text (kernel-error-trees.md, Erlang's table).
    const SHAPES: Record<string, [string, string]> = {
      'an ERROR child of the file and of a clause': ['shape.erl', '-module(m).\n)) ;\nf() ->\n    ) g(1).\n'],
      'a broken clause between two good clauses of one function': ['shape.erl', '-module(m).\nf(1) -> a();\nf(2) -> b(;\nf(3) -> c().\n'],
      'a clause whose arguments never close, then a good function': ['shape.erl', '-module(m).\nf(A, -> ok.\ng() -> f(1).\n'],
      'a clause without a name': ['shape.erl', '-module(m).\n(A) -> g(A).\nh() -> ok.\n'],
      'export and import lists with an empty or malformed arity': ['shape.erl', '-module(m).\n-export([f/, g/x, /1, h]).\n-import(l, [a/, ]).\nf() -> ok.\ng() -> ok.\nh() -> ok.\n'],
      'fun references with a missing name, module or arity': ['shape.erl', '-module(m).\nf() -> fun g/, fun m:g/, fun :g/1, fun m:/1, fun /0.\n'],
      'remote calls with a missing module or function': ['shape.erl', '-module(m).\nf() -> :g(1), m:(2), m:g(, ?MODULE:(3).\n'],
      'an -ifdef around half a function': ['shape.erl', '-module(m).\n-ifdef(TEST).\nf() ->\n    g(1;\n-else.\nf() -> h().\n-endif.\nk() -> f().\n'],
      'records with broken fields and accesses': ['shape.erl', '-module(m).\n-record(r, {a = , b = g(), }).\nf(X) -> #r{a = }, X#r., #.b, X#r{b = h()}.\n'],
      'maps, binaries and comprehensions between a call and its arguments': ['shape.erl', '-module(m).\nf() -> g(#{a => }, <<X:>>, [Y || Y <- ]), h().\n'],
      'macros with an empty name, a broken replacement, an empty atom': ['shape.erl', '-module(m).\n-define(, 1).\n-define(B(X), lists:map(X, ).\n-define(S, \'\').\nf() -> ?, ?B(1), gen_server:call(?S, x).\n'],
      'a spec and a callback that never close': ['shape.erl', '-module(m).\n-spec f( -> ok.\nf() -> g().\n-callback h(term() -> ok.\n'],
      'a type and an opaque that never close': ['shape.erl', '-module(m).\n-type t() :: integer(.\n-opaque o() :: #{.\nf() -> ok.\n'],
      'a header of fragments with a broken record': ['shape.hrl', '-define(T, 1).\n-record(r, {a, b = f()\n-type t() :: #r{}.\n'],
      'an escript whose main never closes': ['shape.escript', '#!/usr/bin/env escript\nmain(Args) -> io:format(Args.\nusage() -> ok.\n'],
      'an application term with a hole in its applications': ['shape.app.src', '{application, a, [{mod, {a_app, []}}, {applications, [kernel, , stdlib]}, {vsn, "1"\n'],
      'a compiled .app file with a broken property': ['shape.app', '{application, a,\n [{mod, {a_app, [}},\n  {applications, [kernel, x]}]}.\n'],
      'nothing but an error (no symbol: the parse warning)': ['shape.erl', '))) ]]] }}} .\n'],
      'a stray character outside ASCII': ['shape.erl', '-module(m).\nf() -> g(1) 漢.\n\'h😀\'() -> ok.\n'],
      // JavaScript's `\s` and `trim()`: U+FEFF is a space there, U+0085 is not.
      'a BOM and a NEXT LINE in a signature, an include and a docstring': ['shape.erl', '-module(m).\n-include("a.hrl"\ufeff).\n%\ufeff doc\u0085\nf(\ufeffA,\u0085B) -> g(.\n'],
    };
    for (const [shape, [name, text]] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertErlangParity(name, text);
        assertErlangParity(name, crlf(text));
      });
    }

    it('the parse warning of a file with no symbol is the reference\'s; a module is a symbol', () => {
      const result = assertErlangParity('only_errors.erl', '))) ]]] }}} .\n');
      expect(result.errors).toEqual([
        {
          message: `e${unique}/only_errors.erl: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph`,
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
      expect(assertErlangParity('module_only.erl', '-module(m).\n))) ]]] }}} .\n').errors).toEqual([]);
    });
  });

  describe('2k. Rust reads its all-ASCII trees with errors natively', () => {
    /** Kernel against reference, full objects in emission order, errors included. */
    function assertRustParity(filePath: string, source: string, tree: 'E' | 'C' = 'E', minNodes = 1): ExtractionResult {
      process.env.CODEGRAPH_KERNEL_LANGS = 'rust';
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('rust', source, 'utf8', BUDGET_MS)[0], `${filePath}: the tree's state`).toBe(tree);
      const viaKernel = tryKernelExtract(filePath, source, 'rust');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'rust');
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

    for (const [name, minNodes] of [['broken-shapes.rs', 25], ['broken-macros.rs', 6]] as const) {
      it(`${name}, LF and CRLF`, () => {
        assertRustParity(`src/${name}`, read(name), 'E', minNodes);
        assertRustParity(`src/crlf-${name}`, crlf(read(name)), 'E', minNodes);
      });
    }

    // One shape per text (kernel-error-trees.md, Rust's table).
    const SHAPES: Record<string, string> = {
      'an ERROR child of the file, of a block and of an impl body': 'fn f() {\n    $\n    g(1);\n}\n$ ;\nstruct S;\nimpl S {\n    $ fn m(&self) { self.n(); }\n    fn n(&self) {}\n}\n',
      'a parameter list that never closes, then a good function': 'fn f(a: u32 {\n    g(a)\n}\n\nfn h() { f(1); }\n',
      'a function named by a zero-width MISSING identifier': 'fn (x: u32) { g(x); }\nfn k() {}\n',
      'a function written in a body without a name: walked as any node': 'fn outer() {\n    fn () { inner_call(); }\n    fn named() { k(); }\n    after();\n}\n',
      'an impl of a zero-width MISSING type: no receiver': 'impl { fn m(&self) { self.x(); } }\nfn g() {}\n',
      'a trait impl for a missing type, and a trait with a broken method': 'impl Tr for { fn m() { n(); } }\ntrait T { fn a(&self); fn b(&self) { self.a(; } }\nstruct S;\n',
      'struct, enum and union bodies with broken members': 'struct S { a: u32, b: , c: Vec<u32 }\nenum E { A, B(u32, , C { x: u32 } }\nunion U { a: u32, b: }\nfn f() -> S { S { a: f, b: } }\n',
      'use declarations with nothing to import': 'use a::;\nuse a::{b, ;\nuse ::;\nuse a:::b;\nuse self::{x as , y};\nfn f() {}\n',
      'a call whose arguments never close; a method call without a name': 'fn f() {\n    g(1\n    a.b().c(\n}\nfn h() {\n    a.();\n    self.;\n}\n',
      'a turbofish that never closes; chains on a path and on self': 'fn f() {\n    s.get::<u8(1);\n    Vec::<u8>::with_capacity(1).len();\n    self.store().put(\n}\n',
      'assignments with a missing side; function values beside an error': 'fn on_a() {}\nfn f() {\n    x = ;\n    = g;\n    a.cb = cb;\n    run(on_a, m::cb, Self::k, r#Foo, m::r#Bar;\n}\n',
      'expression macros whose token trees never close': 'fn f() {\n    format!("{}", g(;\n    vec![h; ];\n    assert_eq!(a(), \n}\nfn h() {}\n',
      'route macros with an empty path': 'fn main() {\n    rocket::build().mount("/", routes![a::b, c::, d]).register(catchers![not_found;\n}\n',
      'a declared macro whose rule never closes': 'macro_rules! wrap { ($e:expr) => { $e } \nfn f() { wrap!(items.iter().all(pred)); }\nfn pred() {}\n',
      'constants and statics without a value': 'const X: u32 = ;\nstatic Y = 1;\nconst MAXV: u32 = 3;\nfn f() -> u32 { MAXV + }\n',
      'a return type with an extra colon (`split(\'::\')` from the left)': 'fn f() -> a:::B { g() }\nfn k() -> Self {}\n',
      'a Tauri command beside an error': '/// doc\n#[tauri::command]\nfn cmd() { g(; }\n#[tauri :: command]\nfn cmd2() {}\n',
      // `if (typeName && posNode)`: a supertrait bound whose type is a zero-width MISSING node
      // (found by the review) is no reference.
      'a supertrait bound that is a zero-width MISSING type': 'trait T: +< asfor<\'a> + {}\nstruct S;\n',
      'a higher-ranked supertrait bound without a type': 'trait T: for<\'a> {}\nstruct S;\n',
      'a higher-ranked supertrait bound without a type after a generic one': 'trait X: for<\'a> m::Y<\'a> + for<\'b>  {}\nstruct S;\n',
      'nothing but an error (no symbol: the parse warning)': '$$$ ( ( (\n',
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertRustParity('src/shape.rs', text);
        assertRustParity('src/shape-crlf.rs', crlf(text));
      });
    }

    // Differences the walker had on CLEAN trees before it read trees with errors.
    const CLEAN: Record<string, string> = {
      // normalizeSpecial's `/^(?:r#)?[a-z_]/` holds for `r#Foo`: `r` is a lowercase letter.
      'a path value whose last segment is a raw identifier with a capital': 'fn f() {\n    run(m::r#Foo, m::r#bar);\n    format!("{}", g(m::r#Baz));\n}\n',
      // flushValueRefs takes in a `block` that follows the scope's node: a variable's scope node
      // is its identifier, and the grammar takes a `let` at file level.
      'the value block of a file-level `let`': 'const MAXV: u32 = 1;\nlet X = { MAXV };\nfn f() {}\n',
      // The inner callee of `Foo::new().bar()` loses JavaScript's `\s` (U+FEFF yes, U+0085 no),
      // here inside a comment.
      'a NEXT LINE in a comment inside a chained call\'s inner callee': 'fn f() { Foo/*\u0085*/::new().bar(); }\n',
      'a BOM in a comment inside a chained call\'s inner callee': 'fn f() { Foo/*﻿*/::new().bar(); }\n',
    };
    for (const [shape, text] of Object.entries(CLEAN)) {
      it(`clean tree: ${shape}, and the same text broken`, () => {
        assertRustParity('src/clean.rs', text, 'C');
        assertRustParity('src/clean-crlf.rs', crlf(text), 'C');
        const broken = `${text}fn z( {\n}\n`;
        // eslint-disable-next-line no-control-regex
        if (/^[\x00-\x7f]*$/.test(text)) assertRustParity('src/broken.rs', broken);
        else expect(() => kernel.extractFile('src/broken.rs', broken, 'rust', BUDGET_MS)).toThrow(/^defer: parse tree contains errors/);
      });
    }

    it('the parse warning of a file with no symbol is the reference\'s; an import is a symbol', () => {
      const result = assertRustParity('src/only_errors.rs', '$$$ ( ( (\n');
      expect(result.errors).toEqual([
        {
          message: 'src/only_errors.rs: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
      expect(assertRustParity('src/import_only.rs', 'use a::b;\n$$$ ( ( (\n').errors).toEqual([]);
    });

    it('Rust is on policy Ascii: a broken file outside ASCII defers, a clean one does not', () => {
      expect(kernel.debugErrorTreePolicy('rust')).toBe('ascii');
      const wide = read('broken-wide.rs');
      for (const source of [wide, crlf(wide)]) {
        expect(kernel.debugTree('rust', source, 'utf8', BUDGET_MS).startsWith('E')).toBe(true);
        expect(() => kernel.extractFile('src/broken-wide.rs', source, 'rust', BUDGET_MS)).toThrow(
          /^defer: parse tree contains errors/
        );
      }
      // The same text repaired: clean, outside ASCII, read by the kernel, at parity. The pattern
      // holds no line end, so a CRLF checkout (Windows) is repaired too, and a pattern that
      // matches nothing fails here by name.
      const clean = wide.replace('grüße("ü😀"', 'grüße("ü😀")');
      expect(clean).not.toBe(wide);
      expect(kernel.debugTree('rust', clean, 'utf8', BUDGET_MS).startsWith('C')).toBe(true);
      expect(() => kernel.extractFile('src/clean-wide.rs', clean, 'rust', BUDGET_MS)).not.toThrow();
      assertRustParity('src/clean-wide.rs', clean, 'C', 5);
    });
  });

  describe('2l. CFScript and CFQuery read their trees with errors natively', () => {
    // A CFML file reaches the kernel in parts (cfml-extractor.ts): a bare
    // script whole, each <cfscript> body and the tag expressions as cfscript,
    // each <cfquery> body as cfquery. A part is compared with the reference on
    // the same part (TreeSitterExtractor, as extractWithGrammar runs it); a
    // file on the engine's own path (extractFromSource), kernel on and off,
    // with every part the kernel was handed compared on its own as well.
    type CfmlLanguage = 'cfscript' | 'cfquery';
    // The tag grammar the CFML extractor walks a tag file with (not a kernel language).
    beforeAll(async () => {
      await loadGrammarsForLanguages(['cfml']);
    });

    /** One part, kernel against reference, full objects in emission order, errors included. */
    function assertPartParity(filePath: string, source: string, language: CfmlLanguage, tree: 'E' | 'C' = 'E', minNodes = 1): ExtractionResult {
      process.env.CODEGRAPH_KERNEL_LANGS = 'cfscript,cfquery';
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree(language, source, 'utf8', BUDGET_MS)[0], `${filePath} (${language}): the tree's state`).toBe(tree);
      const viaKernel = tryKernelExtract(filePath, source, language);
      expect(viaKernel, `${filePath} (${language}): the kernel extracts it, no deferral`).not.toBeNull();
      const viaWasm = new TreeSitterExtractor(filePath, source, language).extract();
      const k = canon(viaKernel!);
      const w = canon(viaWasm);
      expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
      expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
      expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
      expect(k.errors, `${filePath}: errors`).toEqual(w.errors);
      expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
      return viaKernel!;
    }

    /**
     * A file on the engine's path, kernel on and off; the parts the kernel was
     * handed are returned (none of them deferred) and each compared on its own.
     */
    function assertEngineParity(filePath: string, source: string): Array<{ text: string; language: CfmlLanguage }> {
      const k = getKernel()!;
      const extractFile = k.extractFile.bind(k);
      const parts: Array<{ text: string; language: CfmlLanguage; deferred: boolean }> = [];
      k.extractFile = ((filePathOfPart: string, content: string, language: string, ...rest: unknown[]) => {
        const part = { text: content, language: language as CfmlLanguage, deferred: false };
        parts.push(part);
        try {
          return (extractFile as (...a: unknown[]) => unknown)(filePathOfPart, content, language, ...rest);
        } catch (err) {
          if (String(err instanceof Error ? err.message : err).includes('defer:')) part.deferred = true;
          throw err;
        }
      }) as typeof k.extractFile;
      let viaKernel: ExtractionResult;
      try {
        process.env.CODEGRAPH_KERNEL_LANGS = 'cfscript,cfquery';
        delete process.env.CODEGRAPH_KERNEL;
        viaKernel = extractFromSource(filePath, source);
      } finally {
        k.extractFile = extractFile;
      }
      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source);
      delete process.env.CODEGRAPH_KERNEL;
      expect(canon(viaKernel), `${filePath}: the engine path`).toEqual(canon(viaWasm));
      expect(parts.length, `${filePath}: parts reach the kernel`).toBeGreaterThan(0);
      expect(parts.filter((p) => p.deferred).map((p) => p.text), `${filePath}: no part deferred`).toEqual([]);
      for (const part of parts) {
        const tree = kernel.debugTree(part.language, part.text, 'utf8', BUDGET_MS)[0] as 'E' | 'C';
        assertPartParity(filePath, part.text, part.language, tree, 1);
      }
      return parts;
    }
    const read = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8').replace(/\r\n/g, '\n');
    const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');

    for (const [name, minNodes] of [
      ['broken-shapes.cfc', 12],
      ['broken-script.cfs', 12],
      ['broken-wide.cfs', 4],
    ] as const) {
      it(`${name}: the part and the engine path, LF and CRLF`, () => {
        for (const source of [read(name), crlf(read(name))]) {
          assertPartParity(`fixtures/${name}`, source, 'cfscript', 'E', minNodes);
          const parts = assertEngineParity(`fixtures/${name}`, source);
          expect(parts.map((p) => p.language), name).toEqual(['cfscript']);
        }
      });
    }

    it('broken-template.cfm: broken <cfscript> and <cfquery> bodies and tag expressions on the engine path, LF and CRLF', () => {
      for (const source of [read('broken-template.cfm'), crlf(read('broken-template.cfm'))]) {
        const parts = assertEngineParity('fixtures/broken-template.cfm', source);
        const broken = parts.filter((p) => kernel.debugTree(p.language, p.text, 'utf8', BUDGET_MS).startsWith('E'));
        // A <cfscript> body, two <cfquery> bodies and the tag expressions have errors.
        expect([...new Set(broken.map((p) => p.language))].sort()).toEqual(['cfquery', 'cfscript']);
        expect(broken.length).toBeGreaterThanOrEqual(3);
      }
    });

    // One shape per text (kernel-error-trees.md, the CFScript and CFQuery table).
    const SHAPES: Record<string, [CfmlLanguage, string]> = {
      'an ERROR child of the script, a component body and a function body': ['cfscript', 'x = 1 ) ;\ncomponent {\n  ) ]\n  function f() { a(); ) b(); }\n}\n'],
      'a broken function between two good ones': ['cfscript', 'function a() { one(); }\nfunction b( { two(; }\nfunction c() { three(); }\n'],
      'functions without a name, a property named by its type': ['cfscript', 'function { a(); }\nfunction g() {}\ncomponent {\n  public function ( a ) { b(); }\n  property string ;\n}\n'],
      // A `decorator` the previous named sibling of a declaration, both in an ERROR (the reference
      // walks back over it: `decorates g` from the function, from the component).
      'a decorator error recovery leaves before a function': ['cfscript', 'x = { @g(1) { interface { function f() {} ( static'],
      'a decorator error recovery leaves before a component': ['cfscript', '} x = { @g(1) ( interface { component { } property string p; f() {}'],
      'stray `@` before declarations': ['cfscript', '@a @b.c function f() { g(); }\n@d( 1 )\nfunction h() {}\n@e\n// a comment between\nfunction k() {}\ncomponent {\n  @x( 1 ) @y.z function m() { n(); }\n  @p property string q;\n}\n'],
      'properties with no name, no type or a broken default': ['cfscript', 'component {\n  property ;\n  property numeric ;\n  property models.Cache cache default=;\n  property string ok;\n}\n'],
      'imports and includes with nothing to import': ['cfscript', 'import ;\nimport com.foo.;\nimport "";\ninclude ;\ninclude template=;\ninclude "";\ncfinclude( template = );\ncfinclude( );\ninclude "ok.cfm";\n'],
      'createObject with missing arguments': ['cfscript', 'a = createObject( "component", );\nb = createObject( type = , component = "m.N" );\nc = createObject( "component", "m.O" ).init( ;\nd = createObject( );\n'],
      'receivers with a missing property, a broken scope chain, a broken construction': ['cfscript', 'a.();\nvariables.svc.( 1 );\narguments.svc.save( ;\nnew ;\nnew models.( 1 );\n( new m.T( ) ).go( ;\nthis.( );\n'],
      'declarations without a name, a value or a closing paren': ['cfscript', 'var = 1;\nvar x = ;\nvar f = function( { inner(); };\nvar g = function() { ok(); };\nvar Comp = memo( function( p ) { draw( p ; } );\n'],
      'object literals with broken members': ['cfscript', 'x = { a: function() { b( ; }, c() { d(); }, : 1, e: };\ny = { save: function( v ) { persist( v ); } ;\n'],
      'component attributes left without a value': ['cfscript', 'component extends="A" implements= {\n function f() {} \n}\n'],
      'an interface whose functions never close': ['cfscript', 'interface extends="IBase" {\n  function a( x ;\n  function b();\n}\n'],
      'an unterminated string and an unterminated comment': ['cfscript', 'function f() { var s = "never;\n  g(); }\n/* open\nfunction h() {}\n'],
      'CFML tags in a script part': ['cfscript', 'x = a();\n<cfset y = b()>\n<cfif c()>d()</cfif>\nfunction e() { f(); }\n'],
      'a stray character outside ASCII': ['cfscript', 'function f() { g( 1 ) 漢 ; }\nfunction é😀() { h(); }\n'],
      // JavaScript's `\\s` and `trim()`: U+FEFF is a space there, U+0085 is not.
      'a BOM and a NEXT LINE in a receiver, an include and a docstring': ['cfscript', '/**﻿ doc\u0085 */\nfunction f() {\n  include "﻿a.cfm\u0085";\n  variables.﻿svc.save( ;\n  ( ﻿x\u0085 )( );\n}\n'],
      'nothing but errors (no symbol: the parse warning)': ['cfscript', ')))) ]]] }}} ;\n'],
      'a query body whose hash expression never closes': ['cfquery', 'SELECT a FROM t WHERE x = #getX( # AND y = #f()#\n'],
      'a query body with a broken cfqueryparam and a broken cfif': ['cfquery', 'SELECT a FROM t WHERE id = <cfqueryparam value="#getId( )#" cfsqltype=>\n<cfif len( role >AND r = #role#</cfif>\n'],
      'a query body holding a CFML tag the query grammar has no token for': ['cfquery', 'SELECT a FROM t WHERE id = #getId()#\n<cfscript>x = f();</cfscript>\n'],
      'a query body with calls on broken receivers': ['cfquery', 'SELECT #a.( )#, #b.c( ;#, #( new m.T() ).go()#, #"x".len()# FROM t\n'],
      'a query body outside ASCII': ['cfquery', 'SELECT ñame, 漢 FROM t WHERE x = #fünc( "é😀" #\n'],
    };
    for (const [shape, [language, text]] of Object.entries(SHAPES)) {
      it(`shape (${language}): ${shape}`, () => {
        assertPartParity(language === 'cfquery' ? 'shape.cfm' : 'shape.cfs', text, language);
        assertPartParity(language === 'cfquery' ? 'shape.cfm' : 'shape.cfs', crlf(text), language);
      });
    }

    it('the parse warning of a part with no symbol is the reference\'s; an import is a symbol; every broken query part carries it', () => {
      const result = assertPartParity('only_errors.cfs', ')))) ]]] }}} ;\n', 'cfscript');
      expect(result.errors).toEqual([
        {
          message: 'only_errors.cfs: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
      expect(assertPartParity('import_only.cfs', 'import com.foo.Bar;\n)))) ]]] }}} ;\n', 'cfscript').errors).toEqual([]);
      // Every broken query part carries it, calls or none; a clean one does not.
      expect(assertPartParity('q.cfm', 'SELECT a FROM t WHERE x = #getX( #\n', 'cfquery').errors.map((e) => e.code)).toEqual(['parse_error']);
      expect(assertPartParity('q.cfm', 'SELECT a FROM t WHERE x = #getX()#\n', 'cfquery', 'C').errors).toEqual([]);
    });
  });

  describe('2m. TypeScript, TSX, JavaScript, JSX and ArkTS read their trees with errors natively', () => {
    const preParsed = (language: Language, filePath: string, s: string): string =>
      EXTRACTORS[language]?.preParse?.(s, filePath) ?? s;

    /** Kernel against reference, full objects in emission order, errors included. */
    function assertTsJsParity(filePath: string, source: string, language: Language, tree: 'E' | 'C' = 'E', minNodes = 1): ExtractionResult {
      process.env.CODEGRAPH_KERNEL_LANGS = language;
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree(language, preParsed(language, filePath, source), 'utf8', BUDGET_MS)[0], `${filePath}: the tree's state`).toBe(tree);
      const viaKernel = tryKernelExtract(filePath, source, language);
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, language);
      delete process.env.CODEGRAPH_KERNEL;

      const k = canon(viaKernel!);
      const w = canon(viaWasm);
      expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
      expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
      expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
      expect(k.errors, `${filePath}: errors`).toEqual(w.errors);
      // canon's key list leaves a nested object's own keys out: the member lists, in full.
      expect(viaKernel!.nodes.map((n) => n.objectMembers), `${filePath}: objectMembers`).toEqual(viaWasm.nodes.map((n) => n.objectMembers));
      expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
      return viaKernel!;
    }
    const read = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
    const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');

    it('all five ids are on policy Ascii', () => {
      for (const language of ['typescript', 'tsx', 'javascript', 'jsx', 'arkts']) {
        expect(kernel.debugErrorTreePolicy(language), language).toBe('ascii');
      }
    });

    for (const [name, language, minNodes] of [
      ['broken-shapes.ts', 'typescript', 12],
      ['broken-shapes.tsx', 'tsx', 6],
      ['broken-shapes.js', 'javascript', 15],
      ['broken-shapes.jsx', 'jsx', 5],
      ['broken-shapes.ets', 'arkts', 8],
      ['broken-template.js', 'javascript', 4],
    ] as const) {
      it(`${name}, LF and CRLF`, () => {
        assertTsJsParity(`src/${name}`, read(name), language, 'E', minNodes);
        assertTsJsParity(`src/crlf-${name}`, crlf(read(name)), language, 'E', minNodes);
      });
    }

    // One shape per text (kernel-error-trees.md, the TypeScript and JavaScript table).
    const SHAPES: Record<string, [Language, string, string]> = {
      'a class member whose computed name is an error': ['typescript', 'src/shape.ts', 'class A {\n  [ = 1;\n  m() { g(); }\n}\n'],
      'an arrow function bound by a declarator whose name is missing': ['typescript', 'src/shape.ts', 'const = () => {\n  g();\n};\nfunction ok() { h(); }\n'],
      'export followed by an error': ['typescript', 'src/shape.ts', 'export ) ;\nexport function f() { g(); }\n'],
      'a re-export whose alias is cut short': ['typescript', 'src/shape.ts', "export { a as } from './x';\nfunction f() { g(); }\n"],
      'an import clause without a source': ['typescript', 'src/shape.ts', "import { a, b } from;\nimport c from './c';\nf(a, c);\n"],
      'a decorator without its target': ['typescript', 'src/shape.ts', 'class A {\n  @dec()\n}\n@Other\nfunction f() { g(); }\n'],
      'an object literal method missing its body': ['typescript', 'src/shape.ts', 'const api = {\n  load() ,\n  save: () => { g(); },\n};\n'],
      'an optional chain cut short': ['typescript', 'src/shape.ts', 'function f() {\n  a?.;\n  b?.c();\n}\n'],
      'a type annotation cut short': ['typescript', 'src/shape.ts', 'let x: ;\nclass A {\n  y: ;\n  m(): { return 1; }\n}\n'],
      'generics that never close': ['typescript', 'src/shape.ts', 'function f() {\n  g<T(1);\n  const m = new Map<string, number();\n}\n'],
      'an enum member without a name': ['typescript', 'src/shape.ts', 'enum E { A, = 2, B }\nfunction f() { return E.A; }\n'],
      'a type literal member whose type is cut short': ['typescript', 'src/shape.ts', 'type H = { run(): void; stop: () => ; name: string };\n'],
      'a nested function whose name is an error': ['typescript', 'src/shape.ts', 'function outer() {\n  function 1() { inner(); }\n  after();\n}\n'],
      'a curried wrapper bound to a missing name': ['typescript', 'src/shape.ts', "function C() {\n  const = wrap('x')(function () { g(); });\n}\n"],
      'a return type cut short': ['typescript', 'src/shape.ts', "function f(a: string): { return g(a); }\nfunction h(): string { return ''; }\n"],
      'class heritage clauses cut short': ['typescript', 'src/shape.ts', 'class A extends { m() { g(); } }\nclass B implements , C { n() {} }\n'],
      'an interface whose supertype never closes': ['typescript', 'src/shape.ts', 'interface I extends Base<T { m(): void; }\nfunction f() {}\n'],
      'an ambient module and a namespace with errors': ['typescript', 'src/shape.d.ts', "declare module 'x' {\n  export function f(: void;\n  function g(): void;\n}\nnamespace N { export const a = ; }\n"],
      'syntax newer than the grammar (`using`, `accessor`)': ['typescript', 'src/shape.ts', 'class A { accessor x: = 1; }\nusing r = ;\nfunction f() { g(); }\n'],
      'a template literal that never closes': ['typescript', 'src/shape.ts', 'function f() { g(); }\nconst s = `abc ${h()}\n'],
      'a React hook bound to a missing name': ['tsx', 'src/shape.tsx', 'function C() {\n  const = useCallback(() => { g(); }, []);\n  return null;\n}\n'],
      'JSX with an unclosed tag': ['tsx', 'src/shape.tsx', 'const C = () => <div className="x"><span>{f()}</div>;\nfunction g() { h(); }\n'],
      'a JSX attribute without a value': ['tsx', 'src/shape.tsx', 'const C = () => <Foo bar= onPress={go} />;\nfunction go() {}\n'],
      'a JSX element named by an error': ['tsx', 'src/shape.tsx', 'const C = () => <Foo.>{x}</Foo.>;\nfunction g() { h(); }\n'],
      '`require(` without its closing parenthesis': ['javascript', 'src/shape.js', "const x = require('./x';\nmodule.exports = { a: x };\n"],
      'a class field whose name is missing': ['javascript', 'src/shape.js', 'class A {\n  = () => { g(); }\n  m() { h(); }\n}\n'],
      'a CommonJS export whose property is missing': ['javascript', 'src/shape.js', 'exports. = function () {\n  orphan();\n};\nexports.ok = () => ok();\n'],
      'a prototype method whose name is missing': ['javascript', 'src/shape.js', 'function W() {}\nW.prototype. = function () { g(); };\nW.prototype.r = function () { h(); };\n'],
      'TypeScript in a .js file': ['javascript', 'src/shape.js', 'function f(a: string): number {\n  return g(a);\n}\ninterface I { x: number }\n'],
      'Flow annotations in a .js file': ['javascript', 'src/shape.js', '// @flow\ntype T = {| a: number |};\nfunction f(x: ?string): T { return g(x); }\n'],
      'a file that is not code behind a .js name': ['javascript', 'src/shape.js', 'Hello, this is plain text: not code at all.\n- item one\n- item two\n'],
      'a JSX element in a .jsx file with an attribute cut short': ['jsx', 'src/shape.jsx', 'export const C = (p) => <Row onSelect= item={p.item} />;\nfunction g() { h(); }\n'],
      'an ArkTS decorator without a name': ['arkts', 'src/Shape.ets', "@\n@Component\nstruct A {\n  build() { Text('x') }\n}\n"],
      'an ArkTS attribute chain cut short': ['arkts', 'src/Shape.ets', "@Component\nstruct A {\n  build() {\n    Text('x').fontSize(.onClick(this.go)\n  }\n  go() {}\n}\n"],
      'an ArkTS component call that never closes': ['arkts', 'src/Shape.ets', '@Component\nstruct A {\n  build() {\n    Column() {\n      Text(f(\n    }\n  }\n}\n'],
      'an ArkTS handler whose name is missing': ['arkts', 'src/Shape.ets', "@Component\nstruct A {\n  build() {\n    Button('x').onClick(this.)\n  }\n}\n"],
      // A listed literal's member is a plain leaf by its TEXT (plainLeafMemberName): an
      // unterminated string's pair takes the next member's value as its `value` field.
      'a listed member whose string never closes, then an object': ['javascript', 'src/options.js', 'const CATEGORY = "Common";\nconst options = {\n  singleQuote: {\n    category: CATEGORY,\n    type: "boolean",\n    description: "Use single quotes },\n  proseWrap: {\n    category: CATEGORY,\n    choices: [1, 2],\n  },\n  semi: { type: "boolean", default: true, description: "Print semicolons." },\n};\n'],
      'a listed member whose string never closes, then a function': ['javascript', 'src/options.js', 'const CATEGORY = "Common";\nconst options = {\n  singleQuote: {\n    category: CATEGORY,\n    type: "boolean",\n    description: "Use single quotes },\n  format: function () { return g(); },\n  semi: { type: "boolean", default: true, description: "Print semicolons." },\n};\n'],
      'a listed member whose string never closes, then a literal in parentheses `as const`': ['typescript', 'src/options.ts', 'const CATEGORY = "Common";\nexport const options = {\n  singleQuote: {\n    category: CATEGORY,\n    type: "boolean",\n    description: "Use single quotes },\n  proseWrap: ({\n    category: CATEGORY,\n    choices: [1, 2],\n  }) as const,\n  semi: { type: "boolean", default: true, description: "Print semicolons." },\n};\n'],
      'a listed member whose string never closes, then a literal `satisfies` a type': ['typescript', 'src/options.ts', "const CATEGORY = 'Common';\nexport const options = {\n  singleQuote: {\n    category: CATEGORY,\n    type: 'boolean',\n    description: 'Use single quotes },\n  proseWrap: {\n    category: CATEGORY,\n    choices: [1, 2],\n  } satisfies Shape,\n  semi: { type: 'boolean', default: true, description: 'Print semicolons.' },\n};\n"],
    };
    for (const [shape, [language, filePath, text]] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertTsJsParity(filePath, text, language);
        assertTsJsParity(filePath, crlf(text), language);
      });
    }

    for (const [language, ext] of [['typescript', 'ts'], ['javascript', 'js']] as const) {
      it(`the parse warning of a ${language} file with no symbol is the reference's; a re-export's import is none, an import is one`, () => {
        const result = assertTsJsParity(`src/only-errors.${ext}`, '))) ]]] }}} (\n', language);
        expect(result.errors).toEqual([
          {
            message: `src/only-errors.${ext}: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph`,
            severity: 'warning',
            code: 'parse_error',
          },
        ]);
        expect(assertTsJsParity(`src/barrel.${ext}`, "export * from './a';\nexport { b } from './b';\n))) ]]] }}}\n", language).errors).toHaveLength(1);
        expect(assertTsJsParity(`src/import.${ext}`, "import a from './a';\n))) ]]] }}}\n", language).errors).toEqual([]);
      });
    }

    it('a broken file outside ASCII defers (policy Ascii); the same file repaired is read', () => {
      const wide = read('broken-wide.ts');
      for (const source of [wide, crlf(wide)]) {
        expect(kernel.debugTree('typescript', source, 'utf8', BUDGET_MS).startsWith('E')).toBe(true);
        expect(() => kernel.extractFile('src/broken-wide.ts', source, 'typescript', BUDGET_MS)).toThrow(
          /^defer: parse tree contains errors/
        );
      }
      const clean = wide.replace("name;", 'name);');
      assertTsJsParity('src/clean-wide.ts', clean, 'typescript', 'C', 4);
      assertTsJsParity('src/clean-wide-crlf.ts', crlf(clean), 'typescript', 'C', 4);
    });

    // Texts with a CLEAN tree the walker read differently before this change:
    // the reference's `\s`, `trim()` and `\b` are JavaScript's (U+FEFF is a
    // space, U+0085 is not; `\b` is ASCII), its `^` and `$` under `m` end a line
    // at U+2028 too, and an empty bound name binds nothing. Each ASCII one is
    // also read with an error after it.
    const CLEAN_BEFORE: Array<[string, Language, string, string]> = [
      ['a styled tag whose name runs into a letter outside ASCII (`\\b`)', 'tsx', 'src/clean.tsx', 'export const Box = styledé.div`color: red;`;\n'],
      ['a Vuex signal after a letter outside ASCII (`\\b`)', 'javascript', 'src/store.js', '// éVuex\nexport default {\n  actions: {\n    add() { commit(); },\n  },\n};\n'],
      ['a call through a chain spelled with a BOM', 'typescript', 'src/clean.ts', 'function f() {\n  (a.\ufeffb)();\n}\n'],
      ['a constructor receiver and a class spelled with a BOM', 'typescript', 'src/clean.ts', 'function f() {\n  new a.\ufeffRunner().run();\n}\n'],
      ['an unresolved member chain spelled with a BOM', 'typescript', 'src/clean.ts', 'function f() {\n  a.b.\ufeffc();\n}\n'],
      ['a decorator spelled with a BOM', 'typescript', 'src/clean.ts', '@a.\ufeffDec()\nclass A {}\n'],
      ['a return type after a BOM', 'typescript', 'src/clean.ts', "function f():\ufeff string { return ''; }\n"],
      ['a return type after a NEXT LINE', 'typescript', 'src/clean.ts', "function f():\u0085string { return ''; }\n"],
      ['a property type after a BOM', 'typescript', 'src/clean.ts', 'class A {\n  x:\ufeff number;\n}\n'],
      ['a later default export after a BOM', 'typescript', 'src/store.ts', 'const useStore = create(() => ({\n  inc: () => { bump(); },\n}));\nexport\ufeffdefault useStore;\n'],
      ['a later default export after a LINE SEPARATOR', 'typescript', 'src/store.ts', 'const useStore = create(() => ({\n  inc: () => { bump(); },\n}));\u2028export default useStore;\n'],
      ["a curried wrapper under an empty key ('')", 'typescript', 'src/clean.ts', "const svc = {\n  '': wrap('x')(function () { work(); }),\n};\n"],
    ];
    for (const [shape, language, filePath, text] of CLEAN_BEFORE) {
      it(`${language} clean tree read differently before: ${shape}`, () => {
        for (const source of [text, crlf(text)]) assertTsJsParity(filePath, source, language, 'C');
        // eslint-disable-next-line no-control-regex
        if (/^[\x00-\x7f]*$/.test(text)) {
          assertTsJsParity(filePath, `${text}function broken( { }\n`, language);
          assertTsJsParity(filePath, crlf(`${text}function broken( { }\n`), language);
        }
      });
    }
  });

  describe('2n. PHP reads its all-ASCII trees with errors natively', () => {
    // The route point hands the kernel the text PHP's preParse wrote (old string offsets
    // `$s{0}` as brackets), and the reference reads that same text: the tree's state is the
    // pre-parsed text's.
    const preParsed = (filePath: string, s: string): string => EXTRACTORS.php!.preParse!(s, filePath);

    /** Kernel against reference, full objects in emission order, errors included. */
    function assertPhpParity(filePath: string, source: string, tree: 'E' | 'C' = 'E', minNodes = 1): ExtractionResult {
      process.env.CODEGRAPH_KERNEL_LANGS = 'php';
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('php', preParsed(filePath, source), 'utf8', BUDGET_MS)[0], `${filePath}: the tree's state`).toBe(tree);
      const viaKernel = tryKernelExtract(filePath, source, 'php');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'php');
      delete process.env.CODEGRAPH_KERNEL;

      const k = canon(viaKernel!);
      const w = canon(viaWasm);
      expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
      expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
      expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
      expect(k.errors, `${filePath}: errors`).toEqual(w.errors);
      // canon's key list leaves a nested object's own keys out: an edge's metadata, in full.
      expect(viaKernel!.edges.map((e) => e.metadata), `${filePath}: edge metadata`).toEqual(viaWasm.edges.map((e) => e.metadata));
      expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
      return viaKernel!;
    }
    const read = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
    const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');

    it('php is on policy Ascii', () => {
      expect(kernel.debugErrorTreePolicy('php')).toBe('ascii');
    });

    for (const [name, minNodes] of [['broken-shapes.php', 30], ['broken-template.php', 6]] as const) {
      it(`${name}, LF and CRLF`, () => {
        assertPhpParity(`src/${name}`, read(name), 'E', minNodes);
        assertPhpParity(`src/crlf-${name}`, crlf(read(name)), 'E', minNodes);
      });
    }

    // One shape per text (kernel-error-trees.md, PHP's table).
    const P = '<?php\n';
    const SHAPES: Record<string, string> = {
      'an ERROR child of the program, of a body and of a class body': P + 'function f() {\n  $$\n  g(1);\n}\n$$ ;\nclass A {\n  public function m() { }\n  $$$\n  public function n() { o(); }\n}\n',
      'a parameter list that never closes, then a good function': P + 'function f($a {\n  g($a);\n}\nfunction h() { f(1); }\n',
      'a closure where a nested function was expected: walked as the body\'s code': P + 'function outer() {\n  function ($x) { inner(); }\n  function named() { k(); }\n  after();\n}\n',
      'a method written outside any class: a function': P + 'public function m() { x(); }\nfunction f() {}\n',
      'properties whose type is broken, and one named by a zero-width MISSING name': P + 'class A {\n  public ? $a;\n  public | $b;\n  private static  $c;\n  public int $;\n  public readonly $d\n  var : $e;\n  public $f = ;\n}\n',
      'a property whose first child is an attribute or a comment': P + 'class A {\n  #[Attr] public int $x;\n  /* c */ public $y;\n  public /* t */ $z;\n}\nclass B { public function f( { } }\n',
      'property hooks with an error': P + 'class A {\n  public string $x { get => $this->y(; set { $this->x = f($value); }\n  public int $n;\n}\n',
      'use declarations with nothing to import': P + 'use ;\nuse A\\{B, ;\nuse A\\{B as , C};\nuse function ;\nuse A\\B as ;\nuse \\;\nuse A\\{};\nfunction f() {}\n',
      'grouped uses with a nested name, an alias and empty clauses': P + 'use A\\{B\\C, D\\E as F, G};\nuse A\\{B\\C, , };\n',
      'trait uses with nothing to use': P + 'class A {\n  use B, ;\n  use ;\n  use C { foo as bar; }\n  use \\D\\E, F\\G;\n}\n',
      'includes whose path is cut short': P + 'include ;\nrequire __DIR__ . ;\ninclude __DIR__ . \'/a.php\' .;\nrequire(dirname(__FILE__) . \'/x.php\'\ninclude \'b.php\'\nfunction f() { require_once __DIR__ . \'/c.php\'; g(; }\n',
      'includes from the file\'s directory and the web root beside errors': P + 'require dirname( . \'/a.php\';\nrequire dirname(__FILE__, ) . \'/b.php\';\nrequire __DIR__ . DIRECTORY_SEPARATOR . ;\nrequire $_SERVER[\'DOCUMENT_ROOT\'] . ;\nrequire $_SERVER[] . \'/d.php\';\nrequire __DIR__ .. \'/c.php\';\nrequire __DIR__ + \'/d.php\';\n',
      'a `dirname` the file declares, in an ERROR': P + 'namespace App;\nfunction dirname( { }\nrequire dirname(__FILE__) . \'/a.php\';\n',
      'a `use function` of `dirname` in an ERROR': P + 'namespace App;\n$$ use function Foo\\dirname;\nrequire dirname(__FILE__) . \'/a.php\';\n',
      'a `use function` group of `dirname` that never closes': P + 'namespace App {\nuse function Foo\\{dirname, ;\nrequire dirname(__FILE__) . \'/a.php\';\n',
      'namespaces with no name, cut short, after an error, twice': P + 'namespace ;\nclass A {}\nnamespace B\\;\nclass C { function m() { $$ } }\n$$ ;\nnamespace D;\nclass E {}\n',
      'a braced namespace that never closes': P + 'namespace A {\nclass B { function m() { n(); } }\n',
      'class heritage clauses cut short': P + 'class A extends {}\nclass B implements , C {}\nclass C extends D, E implements {}\ninterface I extends A, { }\nclass F extends /* c */ G implements /* d */ H {}\n',
      'constants with no name or no value': P + 'const A = , B = 2;\nconst = 1;\nclass K {\n  const = 1;\n  const X;\n  const Y = 2, = 3;\n}\n',
      'an enum with broken cases': P + 'enum E: string implements I, {\n  case A = ;\n  case ;\n  case B\n  case C = \'c\';\n  const X = self::A;\n  public function m() { return self::C; }\n}\n',
      'anonymous classes with errors': P + 'function f() {\n  $o = new class(1) extends B implements C { public function m() { x(); } };\n  $p = new class { function n( { } };\n}\n$q = new class extends { };\n',
      'member, scoped and function calls cut short': P + 'function f() {\n  $a->(1);\n  $a->b(\n  A::(1);\n  A::b()->(2);\n  A::b(1)->c(\n  $this->x->m(\n  f(...\n  \\Ns\\g(1;\n  ($h)(2;\n}\n',
      'instantiations and parent calls cut short': P + 'function f() {\n  new A(\n  new (\n  new $cls(;\n  new \\App\\M\\User(;\n  new static(;\n  parent::__construct(;\n  self::m(;\n  static::n(\n}\n',
      'static member reads beside errors': P + 'function f() {\n  $x = A::;\n  $y = A::$;\n  $z = B::C;\n  $w = Foo::class;\n  $u = A::B::C(;\n}\n',
      'function values in arguments that never close': P + 'function cmp($a, $b) {}\nfunction f($a) {\n  usort($a, \'cmp\'\n  array_map([$this, \'m\'\n  call_user_func([A::class, \'n\'], ;\n  array_filter($a, "cmp", ;\n  usort($a, \' cmp \');\n}\n',
      'return and parameter types cut short': P + 'function f(): ? {}\nfunction g(): A| {}\nfunction h(): \\ {}\nfunction k(A $a, ? $b, B| $c, $d = , int ...$e) { g(; }\nclass K { function j(): ?self { } function k(): \\A\\B { $$ } }\n',
      'a string that never closes': P + 'function f() { g(); }\n$a = "abc; function h() { k(); }\n',
      'a heredoc and a nowdoc without their end': P + 'function f() { g(); }\n$a = <<<EOT\nabc {$x->y()}\nfunction h() { k(); }\n$b = <<<\'EOD\'\nx\n',
      'a heredoc whose indented end is followed by an error': P + 'function f() {\n  $a = <<<EOT\n    x {$y}\n    EOT . g(;\n  h();\n}\n',
      'the alternative syntax across islands, cut short': '<html><?php if ($a): ?><p><?= f($b) ?></p><?php foreach ($c as $d): ?><?= g($d) ?>\n<?php endif; ?></html>\n',
      'short open tags and short echo tags with errors': '<p><? echo g(); ?></p>\n<?= h( ?>\n<?php function k() { m(); } ?>\n',
      'a template of islands, one cut short': '<div><?php function a() { b(); } ?><span><?= c( ?></span><?php class D { function e() { f(); } } ?></div>\n',
      '`__halt_compiler` without its semicolon': P + 'function f() { g(); }\n__halt_compiler()\nfunction h() {}\n',
      'match arms, arrow functions and closures cut short': P + 'function f($x) {\n  $m = match($x) { 1 => g(), 2 => , default => h( };\n  $g = fn($y) => h($y;\n  $k = function () use ($a, ) { h(); };\n}\n',
      'attributes that never close': P + '#[Attr(\nfunction f() { g(); }\n#[A] class {\n}\n#[B(1)] function h() {}\n',
      'value reads beside errors': P + 'const MAX_ITEMS = 10;\nclass A {\n  const LIMIT_X = 3;\n  function m() { return MAX_ITEMS + self::LIMIT_X + ; }\n}\nfunction f() { return MAX_ITEMS * ; }\nenum E { const LIMIT_Y = 2; case A; function m() { return self::LIMIT_Y (; } }\n',
      'interface and abstract methods cut short': P + 'interface I { public function a(); public function b(; public function c(): Foo; }\nabstract class A { abstract public function a(); abstract protected function b( ; public static function c() { d(); } }\n',
      'doc comments above broken declarations': P + '/** doc */\nfunction f() {}\n# hash doc\nfunction g( {}\n// line\nclass A { /** m */ function m() {} /* x */ $$ }\n',
      'a class or a function that never closes at the end of the file': P + 'function a() { b(); }\nclass C {\n  function d() { e(); }\n',
      'nothing but an error (no symbol: the parse warning)': P + '$$$ ( ( (\n',
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertPhpParity('src/shape.php', text);
        assertPhpParity('src/shape-crlf.php', crlf(text));
      });
    }

    it('an old string offset the preParse rewrote, in a file whose tree still has an error', () => {
      const text = P + 'function f($code) {\n  $c = $code{0};\n  $d = $this->name{1};\n  g(;\n}\nfunction h() { return $s{2}; }\n';
      // The preParse changed the text, and the text it wrote still has an error.
      expect(preParsed('src/offsets.php', text)).not.toBe(text);
      for (const source of [text, crlf(text)]) assertPhpParity('src/offsets.php', source, 'E', 3);
    });

    it('the parse warning of a file with no symbol is the reference\'s; a namespace, a use and an include are symbols', () => {
      for (const text of [P + '$$$ ( ( (\n', '<p><?= ( ( (\n']) {
        const result = assertPhpParity('src/only-errors.php', text);
        expect(result.errors).toEqual([
          {
            message: 'src/only-errors.php: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
            severity: 'warning',
            code: 'parse_error',
          },
        ]);
      }
      for (const head of ['namespace A;\n', 'use A\\B;\n', "include 'a.php';\n"]) {
        expect(assertPhpParity('src/symbol.php', `${P}${head}$$$ ( ( (\n`).errors, head).toEqual([]);
      }
    });

    it('a broken file outside ASCII defers (policy Ascii); the same file repaired is read', () => {
      const wide = read('broken-wide.php');
      for (const source of [wide, crlf(wide)]) {
        expect(kernel.debugTree('php', source, 'utf8', BUDGET_MS).startsWith('E')).toBe(true);
        expect(() => kernel.extractFile('src/broken-wide.php', source, 'php', BUDGET_MS)).toThrow(
          /^defer: parse tree contains errors/
        );
      }
      // The pattern holds no line end, so a CRLF checkout (Windows) is repaired too, and a
      // pattern that matches nothing fails here by name.
      const clean = wide.replace('"ü😀" . $name;', '"ü😀" . $name);');
      expect(clean).not.toBe(wide);
      assertPhpParity('src/clean-wide.php', clean, 'C', 5);
      assertPhpParity('src/clean-wide-crlf.php', crlf(clean), 'C', 5);
    });

    // Texts with a CLEAN tree the walker read differently before this change: a callable
    // string's content is trimmed with JavaScript's trim() (U+FEFF goes, U+0085 stays).
    const CLEAN_BEFORE: Record<string, string> = {
      'a callable string ending in a NEXT LINE': P + 'function cmp($a, $b) {}\nfunction f($a) { usort($a, "cmp\u0085"); }\n',
      'a callable string starting with a BOM': P + 'function cmp2($a, $b) {}\nfunction f($a) { usort($a, "\ufeffcmp2"); }\n',
      'an array callable whose method ends in a NEXT LINE': P + 'class A { function m() {} function f($a) { return array_map([$this, "m\u0085"], $a); } }\n',
      'an array callable whose method starts with a BOM': P + 'class A { function m() {} function f($a) { return array_map([$this, "\ufeffm"], $a); } }\n',
      'a qualified callable string wrapped in BOMs': P + 'function f($a) { usort($a, "\ufeffA::cmp\ufeff"); }\n',
    };
    for (const [shape, text] of Object.entries(CLEAN_BEFORE)) {
      it(`clean tree read differently before: ${shape}; broken, it defers`, () => {
        for (const source of [text, crlf(text)]) assertPhpParity('src/clean.php', source, 'C', 2);
        // Outside ASCII with an error after it: deferred by policy.
        expect(() => kernel.extractFile('src/broken.php', `${text}function broken( { }\n`, 'php', BUDGET_MS)).toThrow(
          /^defer: parse tree contains errors/
        );
      });
    }
  });

  describe('2o. C# reads its all-ASCII trees with errors natively', () => {
    // The route point hands the kernel the pre-parsed text (`#if` / `#elif` / `#else` /
    // `#endif` lines blanked, offsets kept), and the reference reads that text too.
    const preParsed = (filePath: string, s: string): string => EXTRACTORS.csharp?.preParse?.(s, filePath) ?? s;

    /** Kernel against reference, full objects in emission order, errors included. */
    function assertCsParity(filePath: string, source: string, tree: 'E' | 'C' = 'E', minNodes = 1): ExtractionResult {
      process.env.CODEGRAPH_KERNEL_LANGS = 'csharp';
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('csharp', preParsed(filePath, source), 'utf8', BUDGET_MS)[0], `${filePath}: the tree's state`).toBe(tree);
      const viaKernel = tryKernelExtract(filePath, source, 'csharp');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'csharp');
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

    it('csharp is on policy Ascii', () => {
      expect(kernel.debugErrorTreePolicy('csharp')).toBe('ascii');
    });

    it('broken-shapes.cs, LF and CRLF', () => {
      assertCsParity('src/broken-shapes.cs', read('broken-shapes.cs'), 'E', 25);
      assertCsParity('src/crlf-broken-shapes.cs', crlf(read('broken-shapes.cs')), 'E', 25);
    });

    // One shape per text (kernel-error-trees.md, C#'s table).
    const SHAPES: Record<string, string> = {
      'nothing but an error (no symbol: the parse warning)': '$$$ ( ( (\n',
      // `typeText ? \`${typeText} ${name}\` : name`: the type child is an `ERROR` holding a lone `:`,
      // whose text `replace(/^:\s*/, '')` leaves empty.
      'a property whose type is a lone colon': 'class A { Foo : P { get; } }\n',
      'a property after a modifier and a colon; an accessor that never closes': 'class A { public : X { get; } int P { get => G(; } }\n',
      'fields whose type or name is cut short': 'class A { public = 5; int a, ; static readonly X = ; const int MAX = ; }\n',
      'a namespace without a name, then a good one': 'namespace { class A { void M() { G(); } } }\nnamespace B { class C {} }\n',
      'a file-scoped namespace over a class that never closes': 'namespace N;\nclass A { void M() { G(); }\nusing X;\nclass B {}\n',
      'base lists cut short': 'class A : { }\nclass B : Base<T, { }\nclass C : I1, , I2 { }\n',
      'a primary constructor parameter without a name': 'class A(IRepo r, ICache ) : Base(r) { void M() => r.Get(; }\n',
      'records whose parameter lists never close': 'record R(int A, Foo B;\nrecord struct S(Bar X) { }\nreadonly record struct Q(;\n',
      'an enum member without a name; an enum value cut short': 'enum E : byte { A, = 2, B, [Obsolete] C = }\nclass U { int F() => (int)E.A; }\n',
      'a method without a name': 'class A { void (int x) { G(x); } int K() => 1; }\n',
      'a parameter list that never closes': 'class A { public static async Task<Foo> M(int a, Foo b { await G(); } }\n',
      'a constructor initializer that never closes': 'class A { A() : base(G() { } ~A() { H(); } }\n',
      'a method without a body beside a block that reads a constant': 'class A { void M() ; { var y = MAXV; } const int MAXV = 3; }\n',
      'property and field initializers cut short (`new(` and `=`)': 'class A { List<Foo> P { get; } = new(; Foo Q => new(); int R = ; }\n',
      'top-level statements with an error': 'var x = F(;\nConsole.WriteLine(x);\nvoid Local() { G(); }\nclass P { }\n',
      'using directives with nothing to import': 'using ;\nusing static ;\nusing A = ;\nusing global::;\nglobal using X;\nclass C {}\n',
      'calls cut short (`?.`, `!.`, a parenthesized callee, a generic callee)': 'class A { void M() { a?.B(; x!.Y(; Foo.Create(.Bar(); (myDel)(; nameof(; Foo<int(; } }\n',
      'chained calls beside errors': 'class A { void M() { Foo.Create(1).Bar(; svc.Get().Run(); x?.Y?.Z(); a!.b!.C(; } }\n',
      'object creations cut short': 'class A { void M() { var a = new (); var b = new Foo<(; var c = new Ns.(; var d = new global::X.Y(); } }\n',
      'static member reads and function values beside errors': 'class A { int M() => Foo.Bar + Baz.Q.R +; void N() { btn.Click += Handler; Run(Handler, this.Run0, worker.Run; Action a = Handler, b = ; } void Handler() {} void Run0() {} }\n',
      'attribute lists that never close': '[Foo(] class A {}\n[assembly: X(]\nclass B { [Get("/x"] void M() {} }\n',
      'interfaces and a struct with broken members': 'interface I { void M(; int P { get; } }\ninterface J<T> where T : { }\nstruct S { int x; void M( { } }\n',
      // The preParse blanks the directives and keeps both branches: two openings of one block.
      'both branches of an `#if` kept, one closing': 'class A {\n#if X\n  void M() {\n#else\n  void M(int a) {\n#endif\n    G();\n  }\n}\n',
      'an `#if` that opens a class it never closes': 'class A { const int MAXV = 3; void M() { G(MAXV); } }\n#if X\nclass B {\n#endif\n',
      'syntax newer than the grammar (`allows ref struct`, an extension block)': 'ref struct S<T> where T : allows ref struct { }\nclass A { extension(int x) { void M() {} } }\n',
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertCsParity('src/Shape.cs', text);
        assertCsParity('src/ShapeCrlf.cs', crlf(text));
      });
    }

    it('the parse warning of a file with no symbol is the reference\'s; a namespace and an import are symbols', () => {
      const result = assertCsParity('src/OnlyErrors.cs', '$$$ ( ( (\n');
      expect(result.errors).toEqual([
        {
          message: 'src/OnlyErrors.cs: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
      expect(assertCsParity('src/ImportOnly.cs', 'using A.B;\n$$$ ( ( (\n').errors).toEqual([]);
      expect(assertCsParity('src/NamespaceOnly.cs', 'namespace N;\n$$$ ( ( (\n').errors).toEqual([]);
    });

    it('a broken file outside ASCII defers (policy Ascii); the same file repaired is read', () => {
      const wide = read('broken-wide.cs');
      for (const source of [wide, crlf(wide)]) {
        expect(kernel.debugTree('csharp', source, 'utf8', BUDGET_MS).startsWith('E')).toBe(true);
        expect(() => kernel.extractFile('src/BrokenWide.cs', source, 'csharp', BUDGET_MS)).toThrow(
          /^defer: parse tree contains errors/
        );
      }
      // The pattern holds no line end, so a CRLF checkout (Windows) is repaired too, and a
      // pattern that matches nothing fails here by name.
      const clean = wide.replace('Grüße("ü😀";', 'Grüße("ü😀");');
      expect(clean).not.toBe(wide);
      assertCsParity('src/CleanWide.cs', clean, 'C', 5);
      assertCsParity('src/CleanWideCrlf.cs', crlf(clean), 'C', 5);
    });

    it('a broken file whose only characters outside ASCII are on directive lines the preParse blanks is read', () => {
      // The ASCII test is made on the text the kernel is given, the pre-parsed one; the
      // reference reads nothing from the source as written.
      for (const text of ['#if FOO // é😀\nclass A { void M( { G(); } }\n#endif\n', 'class A {\n#if NET // ü\n  void M() {\n#else\n  void M(int a) {\n#endif\n    G();\n  }\n}\n']) {
        for (const source of [text, crlf(text)]) {
          // eslint-disable-next-line no-control-regex
          expect(/^[\x00-\x7f]*$/.test(source)).toBe(false);
          // eslint-disable-next-line no-control-regex
          expect(/^[\x00-\x7f]*$/.test(preParsed('src/Directive.cs', source))).toBe(true);
          assertCsParity('src/Directive.cs', source, 'E', 2);
        }
      }
    });

    // Texts with a CLEAN tree the walker read differently before this change: the reference's
    // `trim()` is JavaScript's, for which U+FEFF is a space. Each defers with an error after it
    // (policy Ascii).
    const CLEAN_BEFORE: Record<string, string> = {
      'a return type whose last segment begins with a BOM': 'class A { Ns.﻿Foo M() => null; }\n',
      'an instantiated type whose last segment begins with a BOM': 'class A { void M() { var a = new Ns.﻿Foo(); } }\n',
      'an instantiated generic type with a BOM before its type arguments': 'class A { void M() { var a = new Foo﻿<int>(); } }\n',
    };
    for (const [shape, text] of Object.entries(CLEAN_BEFORE)) {
      it(`clean tree read differently before: ${shape}`, () => {
        for (const source of [text, crlf(text)]) assertCsParity('src/Clean.cs', source, 'C', 3);
        expect(() => kernel.extractFile('src/Broken.cs', `${text}class Z { void N( { } }\n`, 'csharp', BUDGET_MS)).toThrow(
          /^defer: parse tree contains errors/
        );
      });
    }
  });

  describe('2p. Ruby reads its all-ASCII trees with errors natively', () => {
    /** Kernel against reference, full objects in emission order, errors included. */
    function assertRubyParity(filePath: string, source: string, tree: 'E' | 'C' = 'E', minNodes = 1): ExtractionResult {
      process.env.CODEGRAPH_KERNEL_LANGS = 'ruby';
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('ruby', source, 'utf8', BUDGET_MS)[0], `${filePath}: the tree's state`).toBe(tree);
      const viaKernel = tryKernelExtract(filePath, source, 'ruby');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'ruby');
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

    it('broken-shapes.rb, LF and CRLF', () => {
      assertRubyParity('lib/broken-shapes.rb', read('broken-shapes.rb'), 'E', 15);
      assertRubyParity('lib/crlf-broken-shapes.rb', crlf(read('broken-shapes.rb')), 'E', 15);
    });

    // One shape per text (kernel-error-trees.md, Ruby's table).
    const SHAPES: Record<string, string> = {
      'an ERROR child of the file, of a method body and of a class body': 'def f\n  x )\n  g(1)\nend\nclass A\n  ] b\n  def m; n; end\nend\n',
      // `nestedName && nestedName !== '<anonymous>'`: an empty name is falsy, so the def is
      // walked as any node and its calls are the enclosing method's.
      'a def in a body named by a zero-width MISSING identifier: walked as any node': 'def outer\n  def;(inner(1)\n  end\n  after\nend\n',
      // `if (calleeName && …)`: an identifier that is a zero-width MISSING node is no call.
      'a bare call that is a zero-width MISSING identifier: no call': 'def o\n,do B\nend\ndef p; q; end\n',
      'a def named by a zero-width MISSING identifier under an ERROR at file level': 'if def;$b|\nreturn then{then 1 :\n',
      'a def named by a zero-width MISSING identifier in a class that never closes': 'class K\n  def o\n  if def;end<\n\n',
      'visibility calls beside an ERROR': 'class A\n  private\n  def a; end\n  )\n  def b; end\n  protected :x\n  def c; end\nend\n',
      'a visibility call before a def whose parameters never close': 'class A\n  private :x\n  def a; end\n  def b(; end\n  def c; end\nend\n',
      'defs under an ERROR at file level, after a visibility call': 'private :x\ndef a; end\n$$ (\ndef b; end\n',
      'a call whose arguments never close; calls without a method name': 'def f\n  a.\n  b.c(\n  Foo.new(\n  ::Bar.new.x\nend\n',
      'include, extend and prepend with broken arguments': 'class A\n  include M, \n  extend(\n  prepend N::\nend\n',
      'requires with a broken argument': "require 'a/b\nrequire_relative\nrequire(\ndef f; end\n",
      'a class and a module without a name or a body': 'class < Base\n  def a; end\nend\nclass ; end\nmodule\n  def a; end\nend\nmodule ::\n  def b; end\nend\n',
      'a singleton class with a broken member, and a class method': 'class A\n  class << self\n    def a; end\n    def b(\n  end\n  def self.c; end\nend\n',
      'constant assignments beside an error': 'class A\n  MAXV = )\n  LIMIT = 1\n  def f; LIMIT; end\nend\nTOP_VAL = (\n',
      'function values and hook symbols beside an error': 'def cb; end\ndef f\n  run(method(:cb), &method(:cb)\n  before_action :auth, \nend\n',
      'heredocs and %-literals that never close': 'def f\n  g(<<~A, <<-B)\n    x #{h(<<~C)}\n  A\n  z\nend\nx = %w[a b\ny = %i(c d)\n',
      'templating left in the source': '<% if x %>\ndef f\n  <%= g %>\nend\n<% end %>\n',
      'nothing but an error (no symbol: the parse warning)': ') ] }\n',
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertRubyParity('lib/shape.rb', text);
        assertRubyParity('lib/shape-crlf.rb', crlf(text));
      });
    }

    // Differences the walker had on CLEAN trees before it read trees with errors.
    const CLEAN: Record<string, string> = {
      // path.posix.normalize('lib/../') is './', which holds a `/`: a `./.rb` file reference.
      'require_relative of the folder above, with a trailing slash': 'require_relative "../"\nrequire_relative "../x"\ndef f; end\n',
      // `.trim()` is JavaScript's: a BOM at the ends of the path goes, a NEXT LINE stays.
      'a required path with a BOM at its ends': 'require "﻿foo/bar﻿"\ndef f; end\n',
      'a required path that starts with a NEXT LINE': 'require "\u0085baz/qux"\ndef f; end\n',
    };
    for (const [shape, text] of Object.entries(CLEAN)) {
      it(`clean tree: ${shape}, and the same text broken`, () => {
        assertRubyParity('lib/clean.rb', text, 'C');
        assertRubyParity('lib/clean-crlf.rb', crlf(text), 'C');
        const broken = `${text}def z(\n`;
        // eslint-disable-next-line no-control-regex
        if (/^[\x00-\x7f]*$/.test(text)) assertRubyParity('lib/broken.rb', broken);
        else expect(() => kernel.extractFile('lib/broken.rb', broken, 'ruby', BUDGET_MS)).toThrow(/^defer: parse tree contains errors/);
      });
    }

    it('the parse warning of a file with no symbol is the reference\'s; an import is a symbol', () => {
      const result = assertRubyParity('lib/only_errors.rb', ') ] }\n');
      expect(result.errors).toEqual([
        {
          message: 'lib/only_errors.rb: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
      expect(assertRubyParity('lib/import_only.rb', "require 'a'\n) ] }\n").errors).toEqual([]);
    });

    it('Ruby is on policy Ascii: a broken file outside ASCII defers, a clean one does not', () => {
      expect(kernel.debugErrorTreePolicy('ruby')).toBe('ascii');
      const wide = read('broken-wide.rb');
      for (const source of [wide, crlf(wide)]) {
        expect(kernel.debugTree('ruby', source, 'utf8', BUDGET_MS).startsWith('E')).toBe(true);
        expect(() => kernel.extractFile('lib/broken-wide.rb', source, 'ruby', BUDGET_MS)).toThrow(
          /^defer: parse tree contains errors/
        );
      }
      // The same text repaired: clean, outside ASCII, read by the kernel, at parity. The pattern
      // holds no line end, so a CRLF checkout (Windows) is repaired too, and a pattern that
      // matches nothing fails here by name.
      const clean = wide.replace('greet("ü😀", name', 'greet("ü😀", name)');
      expect(clean).not.toBe(wide);
      expect(kernel.debugTree('ruby', clean, 'utf8', BUDGET_MS).startsWith('C')).toBe(true);
      expect(() => kernel.extractFile('lib/clean-wide.rb', clean, 'ruby', BUDGET_MS)).not.toThrow();
      assertRubyParity('lib/clean-wide.rb', clean, 'C', 4);
    });
  });

  describe('2q. Swift reads its all-ASCII trees with errors natively', () => {
    // The route point runs Swift's preParse (a composition's line-leading `&` moved up a line) and
    // the kernel parses its output, as the reference does: the tree compared is that text's.
    const preParsed = (filePath: string, s: string): string => EXTRACTORS.swift?.preParse?.(s, filePath) ?? s;

    /** Kernel against reference, full objects in emission order, errors included. */
    function assertSwiftParity(filePath: string, source: string, tree: 'E' | 'C' = 'E', minNodes = 1): ExtractionResult {
      process.env.CODEGRAPH_KERNEL_LANGS = 'swift';
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('swift', preParsed(filePath, source), 'utf8', BUDGET_MS)[0], `${filePath}: the tree's state`).toBe(tree);
      const viaKernel = tryKernelExtract(filePath, source, 'swift');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'swift');
      delete process.env.CODEGRAPH_KERNEL;

      const k = canon(viaKernel!);
      const w = canon(viaWasm);
      expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
      expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
      expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
      expect(k.errors, `${filePath}: errors`).toEqual(w.errors);
      // canon's key list leaves a nested object's own keys out: an edge's metadata, in full.
      expect(viaKernel!.edges.map((e) => e.metadata), `${filePath}: edge metadata`).toEqual(viaWasm.edges.map((e) => e.metadata));
      expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
      return viaKernel!;
    }
    const read = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
    const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');

    it('is on policy Ascii', () => {
      expect(kernel.debugErrorTreePolicy('swift')).toBe('ascii');
    });

    for (const [name, minNodes] of [['broken-shapes.swift', 20], ['broken-ifdef.swift', 8], ['broken-newer.swift', 8]] as const) {
      it(`${name}, LF and CRLF`, () => {
        assertSwiftParity(`Sources/${name}`, read(name), 'E', minNodes);
        assertSwiftParity(`Sources/crlf-${name}`, crlf(read(name)), 'E', minNodes);
      });
    }

    // One shape per text (kernel-error-trees.md, Swift's table).
    const SHAPES: Record<string, string> = {
      'an import with nothing to import': 'import\nimport Foo.\n@testable import\nfunc f() { g() }\n',
      'a function named by a zero-width MISSING identifier': 'func (x: Int) { g(x) }\nfunc k() {}\n',
      'a function written in a body without a name: walked as any node': 'func outer() {\n    func (x: Int) { inner() }\n    func named() { k() }\n    after()\n}\n',
      'a function written in a body named by a number': 'func outer() {\n    func 1() { inner() }\n    after()\n}\n',
      // With a return type the name is a `bang` around a zero-width MISSING `!`: its text is empty,
      // so the reference walks it as any node and its calls are the enclosing function's (the
      // walker before extracted it: no node, body unwalked).
      'a function written in a body whose name is empty, with a return type: walked as any node':
        'func outer() {\n    func (x: Int) -> Int { inner() }\n    func () async throws -> Int { func (y: Int) -> Int { deep() } }\n    after()\n}\nfunc cb() {}\nclass C {\n    var p: Int {\n        func (x: Int) -> Int { run(cb) }\n        return 1\n    }\n}\n',
      'a call through a #selector written as a member, and one cut short': 'func f() {\n    a.#selector(b)(x)\n    #selector(A.b)(x\n}\n',
      'an extension of a member type whose last segment is missing': 'extension KF. { func m() { n() } }\nstruct S {}\n',
      'a class, a struct and a protocol named by nothing': 'class : Base { func m() { n() } }\nstruct { func o() {} }\nprotocol : P {}\nfunc k() {}\n',
      'an optional return type that holds no user type, then a type': 'func f() -> [Int]? Foo { g() }\nfunc k() -> Foo? { nil }\n',
      'enum entries cut short': 'enum E { case a, , b; case = 1; case c(Int, ; indirect case d }\nfunc f() -> E { .a }\n',
      'properties cut short in a type': 'class A {\n  @State var a = \n  static let = 1\n  var : Int\n  var body: some View {\n    Text(f(\n  }\n  let x = g()\n}\n',
      'accessors and observers with errors': 'class A {\n  var x: Int { get { g() } set { h( } }\n  var y = 1 { didSet { z() } willSet { }\n}\n',
      'a property wrapper whose arguments never close': 'class A {\n  @Siblings(through: Pivot.self, from: \\.$a, to: \n  var tags: [Tag]\n}\n',
      'calls whose arguments never close; member calls without a name': 'func f() {\n    g(1\n    a.b().c(\n    a.()\n    self.\n    x.0.y()\n}\nfunc h() {}\n',
      'call wrappers and type paths beside an error': 'func f() {\n    try! A().b(\n    !store.contains(x\n    API.Route.Get.query(on: \n    -(a + b)\n    .success(\n}\n',
      'literal receivers and parenthesized callees beside an error': 'func f() {\n    "x".count()\n    5.advanced(\n    (g)(1)\n    ( h )(2)\n    (a.b)(\n}\n',
      'function values beside an error': 'func cb() {}\nfunc f() {\n    run(cb, \n    x.handler = cb\n    go(value: value, other: cb\n    t.addTarget(self, action: #selector(cb), for: \n}\n',
      'static constants read beside an error': 'struct S {\n  static let MAXV = 1\n  static var LIMIT_X = MAXV + \n  func f() -> Int { MAXV }\n}\n',
      'file constants, one shadowed, beside an error': 'let MAXV = 1\nlet X = { MAXV }\nfunc f() { let MAXV = 2; g(MAXV) }\nvar = 3\n',
      'inheritance clauses cut short': 'class A: Base, { func m() { n() } }\nstruct S: { }\nenum E: String, { case a }\nextension KF.Builder: P where T: { func m() {} }\n',
      'a composition the pre-parse joins, beside an error': 'struct S {\n    typealias Client = A.Client\n      & B.Client\n    let c: any P\n      & Q\n    func f() { g( }\n}\n',
      'nothing but an error (no symbol: the parse warning)': '))) ]]] }}} (\n',
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertSwiftParity('Sources/Shape.swift', text);
        assertSwiftParity('Sources/ShapeCRLF.swift', crlf(text));
      });
    }

    // Differences the walker had on CLEAN trees before it read trees with errors.
    const CLEAN: Record<string, string> = {
      // The reference's member branch takes a `selector_expression` callee, whose second named
      // child is none: no call. The walker read the callee's text as the call's name.
      'a call through a #selector': 'func f() {\n    #selector(fire)(x)\n}\nfunc fire() {}\n',
      'a call through a dotted #selector, beside a static member read': 'func f() {\n    #selector(A.b)(x)\n}\n',
    };
    for (const [shape, text] of Object.entries(CLEAN)) {
      it(`clean tree: ${shape}, and the same text broken`, () => {
        assertSwiftParity('Sources/Clean.swift', text, 'C');
        assertSwiftParity('Sources/CleanCRLF.swift', crlf(text), 'C');
        const broken = `${text}func z( {\n}\n`;
        // eslint-disable-next-line no-control-regex
        if (/^[\x00-\x7f]*$/.test(text)) assertSwiftParity('Sources/Broken.swift', broken);
        else expect(() => kernel.extractFile('Sources/Broken.swift', broken, 'swift', BUDGET_MS)).toThrow(/^defer: parse tree contains errors/);
      });
    }

    it('the parse warning of a file with no symbol is the reference\'s; an import is a symbol', () => {
      const result = assertSwiftParity('Sources/OnlyErrors.swift', '))) ]]] }}} (\n');
      expect(result.errors).toEqual([
        {
          message: 'Sources/OnlyErrors.swift: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
      expect(assertSwiftParity('Sources/ImportOnly.swift', 'import Foundation\n))) ]]] }}}\n').errors).toEqual([]);
    });

    it('a broken file outside ASCII defers (policy Ascii); the same file repaired is read', () => {
      const wide = read('broken-wide.swift');
      for (const source of [wide, crlf(wide)]) {
        expect(kernel.debugTree('swift', source, 'utf8', BUDGET_MS).startsWith('E')).toBe(true);
        expect(() => kernel.extractFile('Sources/BrokenWide.swift', source, 'swift', BUDGET_MS)).toThrow(
          /^defer: parse tree contains errors/
        );
      }
      // The same text repaired: clean, outside ASCII, read by the kernel, at parity. The pattern
      // holds no line end, so a CRLF checkout (Windows) is repaired too, and a pattern that
      // matches nothing fails here by name.
      const clean = wide.replace('grüße("ü😀"', 'grüße("ü😀")');
      expect(clean).not.toBe(wide);
      assertSwiftParity('Sources/CleanWide.swift', clean, 'C', 5);
      assertSwiftParity('Sources/CleanWideCRLF.swift', crlf(clean), 'C', 5);
    });
  });

  describe('2r. Kotlin reads its all-ASCII trees with errors natively', () => {
    // Both arms parse the pre-parsed text (the `fun interface` blank, the receiver qualifier,
    // the split constructor, the `when` guard rewrites): the tree's state is asked of it.
    const preParsed = (filePath: string, s: string): string => EXTRACTORS.kotlin?.preParse?.(s, filePath) ?? s;

    /** Kernel against reference, full objects in emission order, errors included. */
    function assertKotlinParity(filePath: string, source: string, tree: 'E' | 'C' = 'E', minNodes = 1): ExtractionResult {
      process.env.CODEGRAPH_KERNEL_LANGS = 'kotlin';
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('kotlin', preParsed(filePath, source), 'utf8', BUDGET_MS)[0], `${filePath}: the tree's state`).toBe(tree);
      const viaKernel = tryKernelExtract(filePath, source, 'kotlin');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'kotlin');
      delete process.env.CODEGRAPH_KERNEL;

      const k = canon(viaKernel!);
      const w = canon(viaWasm);
      expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
      expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
      expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
      expect(k.errors, `${filePath}: errors`).toEqual(w.errors);
      // canon's key list leaves a nested object's own keys out: an edge's metadata and a
      // node's decorators, in full.
      expect(viaKernel!.edges.map((e) => e.metadata), `${filePath}: edge metadata`).toEqual(viaWasm.edges.map((e) => e.metadata));
      expect(viaKernel!.nodes.map((n) => n.decorators), `${filePath}: decorators`).toEqual(viaWasm.nodes.map((n) => n.decorators));
      expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
      return viaKernel!;
    }
    const read = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
    const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');

    it('Kotlin is on policy Ascii', () => {
      expect(kernel.debugErrorTreePolicy('kotlin')).toBe('ascii');
    });

    for (const [name, minNodes] of [['broken-shapes.kt', 20], ['broken-funinterface.kt', 6]] as const) {
      it(`${name}, LF and CRLF`, () => {
        assertKotlinParity(`src/${name}`, read(name), 'E', minNodes);
        assertKotlinParity(`src/crlf-${name}`, crlf(read(name)), 'E', minNodes);
      });
    }

    // One shape per text (kernel-error-trees.md, Kotlin's table).
    const SHAPES: Record<string, string> = {
      // The hook's `fun interface` recovery (the pre-parse blanks `fun` only at a line's start).
      'a `fun interface` with arguments: an ERROR the hook names': 'fun interface I(x) { fun r() }\nfun after() {}\n',
      'a `fun interface` mid-line in a class body': 'class A { fun interface I { fun r() } fun b() { c() } }\n',
      'an annotated `fun interface` whose method never closes': '@A fun interface I { fun r( }\nclass B { fun c() {} }\n',
      'an extension on a receiver named `interface`: the function is an interface': 'fun interface.foo() { g() }\nfun h() {}\n',
      'two stray annotations before a `fun interface`': '@ @ fun interface I { fun r() }\n{ stray() }\nfun after() {}\n',
      // `isFunInterfaceNode` on a function_declaration of a tree with an error: a `fun` and a
      // return type the grammar reads as a type named `interface` make an interface of it.
      'a function typed `interface` whose call never closes': 'fun f(): interface { g( }\nfun h() {}\n',
      'a function typed `interface` in a class, its call never closing': 'class A {\n  fun f(): interface { g( }\n  fun k() { m() }\n}\n',
      'a function typed `interface, interface`': 'fun f(): interface, interface { g() }\nfun h() {}\n',
      'a stray token before a function typed `interface`': '$ fun f(): interface { g() }\nfun h() {}\n',
      'a class body cut short by a function typed `interface`': 'class A {\n  fun a() { f() }\n  fun b(): interface { g(\n}\nclass C { fun d() {} }\n',
      // Errors in class bodies and headers.
      'a class header with a stray parenthesis': 'class A ) { fun f() { g() } }\nclass B { fun h() {} }\n',
      'a class whose supertype call never closes': 'class A : B( { fun f() { g() } }\nclass C { fun h() {} }\n',
      'a stray `) ;` in a class body': 'class A {\n  fun a() { f() }\n  ) ;\n  fun b() { g() }\n}\n',
      // Receivers and names that are missing.
      'an extension whose receiver is only a dot': 'fun .foo() { g() }\nfun Int.bar() {}\n',
      'receivers without a type, at file level and in a class': 'fun <T> .foo() { g() }\nclass A { fun .m() { h() } }\n',
      'a qualified receiver with an empty segment': 'fun a..b.c() { g() }\nclass W\nfun W.ext() { h() }\n',
      // A receiver type that is only type arguments: its first `type_identifier` is a zero-width
      // MISSING node, an empty text the reference reads as no receiver (a function, not a method).
      'a receiver that is only type arguments: no receiver': 'fun <T><T>.foo() { g() }\nclass C { fun <T><T>.m() { h() } }\nfun k() {}\n',
      // A nested extension without a name: an empty name, so the reference walks it as code of
      // the enclosing function (its calls are that function's).
      'a nested extension without a name is walked as code': 'fun o() {\n  fun A?.() { g() }\n  q()\n}\nfun k() {}\n',
      // Value references around an error.
      'a function whose return type is followed by an error': 'const val LIMIT = 2\nclass A {\n  fun f(): Int ) { return LIMIT }\n}\n',
      'a return type whose type arguments never close': 'const val MAXV = 1\nfun f(): List< { return MAXV }\nfun g() {}\n',
      // Enums, properties, object literals, calls.
      'an enum with an empty entry': 'enum class E { A, , B; fun f() {} }\n',
      'an enum entry whose arguments never close': 'enum class E { A(1, B { override fun f() {} }, C }\n',
      'an enum class without a name': 'enum class { A, B }\nfun g() {}\n',
      'a property without a name': 'val = 1\nfun g() {}\n',
      'a class property without a name': 'class A { val : Int = f() }\n',
      'destructuring declarations cut short': 'val (a, ) = t()\nval () = u()\nfun g() {}\n',
      'an own-line accessor after a broken getter': 'class A {\n  val x: Int\n    get() = g(\n  fun h() {}\n}\n',
      'properties without a value or a type': 'val x =\nval y: = 2\nfun g() {}\n',
      'an object literal whose supertype call never closes': 'fun f() { val x = object : A.B( { override fun r() {} } }\n',
      'an object literal without a supertype': 'fun f() { val x = object : { fun r() { g() } } }\n',
      'calls and navigations cut short': 'fun f() { a.b.(c); Foo.bar(.baz(); x?.y?.z( }\n',
      'infix calls without a right operand': 'fun f() { a to ; Users.id eq ; 1 shl }\n',
      'callable references cut short': 'fun f() { run(::g, Other::h, this::k, x::; ::) }\nfun g() {}\nfun k() {}\n',
      'annotations whose arguments never close': '@Marker( fun f() {}\n@A.B<T fun g() {}\nfun h() {}\n',
      'assignments of function values with a side missing': 'fun f() { cb = ::g; this.cb = cb; = g; }\nfun g() {}\n',
      // A text each pre-parse rewrite changed, with an error left in it.
      'a split primary constructor (blanked) and an error': 'expect open class ByteString\ninternal constructor(data: ByteArray) : Comparable<ByteString> {\n  fun a(): Int\n  fun b() { c( }\n}\n',
      'a qualified function-type receiver (blanked) and an error': 'class A { val c: (X.Y.() -> Unit)? = null; fun f() { g( } }\n',
      'a `when` guard (rewritten) and an error': 'fun f(d: Any) {\n  when (d) {\n    is String if d.isEmpty() -> b(\n    else -> k()\n  }\n}\n',
      'a `fun interface` (blanked) and an error': 'fun interface I { fun r( }\nfun after() {}\n',
      'an open range and a nullable function-type receiver (rewritten) and an error': 'fun f(n: Int) { for (i in 0..<n) g(i; val k: Op?.() -> Op = { this } }\n',
      // Nothing but errors.
      'nothing but an error (no symbol: the parse warning)': '$$$ ( ( (\n',
      'nothing but closers': '))) ]]] }}}\n',
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertKotlinParity('src/Shape.kt', text);
        assertKotlinParity('src/ShapeCrlf.kt', crlf(text));
      });
    }

    it('the parse warning of a file with no symbol is the reference\'s; an import and a package are symbols', () => {
      const result = assertKotlinParity('src/OnlyErrors.kt', '$$$ ( ( (\n');
      expect(result.errors).toEqual([
        {
          message: 'src/OnlyErrors.kt: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
      expect(assertKotlinParity('src/ImportOnly.kt', 'import a.b\n$$$ ( ( (\n').errors).toEqual([]);
      expect(assertKotlinParity('src/PackageOnly.kt', 'package p\n$$$ ( ( (\n').errors).toEqual([]);
    });

    it('a PHANTOM error (the flag, and no ERROR or MISSING node a cursor shows) is read as it stands', () => {
      const text = 'class A {\n  fun f() { x = }\n  fun g() { h() }\n}\n';
      for (const source of [text, crlf(text)]) {
        // The UTF-8 tree has the flag, the UTF-16 tree (the reference's) too, and no node a cursor
        // shows is an ERROR or a MISSING one.
        expect(kernel.debugTree('kotlin', source, 'utf8', BUDGET_MS)[0]).toBe('E');
        const dump = kernel.debugTree('kotlin', source, 'utf16', BUDGET_MS);
        expect(dump[0]).toBe('E');
        // Each line ends in the flags: named, missing, error, has-error, extra.
        const flags = dump.trim().split('\n').slice(1).map((l) => l.slice(l.lastIndexOf(' ') + 1));
        expect(flags.length).toBeGreaterThan(10);
        expect(flags.filter((f) => f[1] === 'm' || f[2] === 'e')).toEqual([]);
        expect(wasmDump('kotlin', source)).toBe(dump);
        const result = assertKotlinParity('src/Phantom.kt', source, 'E', 4);
        expect(result.errors).toEqual([]);
      }
    });

    it('a broken file outside ASCII defers (policy Ascii); the same file repaired is read', () => {
      const wide = read('broken-wide.kt');
      for (const source of [wide, crlf(wide)]) {
        expect(kernel.debugTree('kotlin', source, 'utf8', BUDGET_MS).startsWith('E')).toBe(true);
        expect(() => kernel.extractFile('src/broken-wide.kt', source, 'kotlin', BUDGET_MS)).toThrow(
          /^defer: parse tree contains errors/
        );
      }
      // The pattern holds no line end, so a CRLF checkout (Windows) is repaired too, and a
      // pattern that matches nothing fails here by name.
      const clean = wide.replace('greet("ü😀"', 'greet("ü😀")');
      expect(clean).not.toBe(wide);
      assertKotlinParity('src/clean-wide.kt', clean, 'C', 4);
      assertKotlinParity('src/clean-wide-crlf.kt', crlf(clean), 'C', 4);
    });

    // Texts with a CLEAN tree the walker read differently before this change: the hook's
    // `fun interface` test holds for a function whose return type is named `interface` (the
    // grammar takes the word as a type there), and the reference's `trim()` is JavaScript's
    // (U+FEFF is a space, U+0085 is not). Each ASCII one is also read with an error after it.
    const CLEAN_BEFORE: Array<[string, string]> = [
      ['a function whose return type is named `interface` is an interface', 'fun f(): interface { g() }\nfun h() {}\n'],
      ['the same with an expression body', 'fun f() : interface = { g() }\nfun h() {}\n'],
      ['the same after a second `fun`', 'fun fun f(): interface { g() }\nfun h() {}\n'],
      ['an import whose glued comment ends in a NEXT LINE', 'package p\nimport a.B // x\u0085\nfun f() { B() }\n'],
      ['an import whose glued comment ends in a BOM', 'import a.B // x﻿\nfun f() {}\n'],
    ];
    for (const [shape, text] of CLEAN_BEFORE) {
      it(`clean tree read differently before: ${shape}`, () => {
        for (const source of [text, crlf(text)]) assertKotlinParity('src/Clean.kt', source, 'C');
        // eslint-disable-next-line no-control-regex
        if (/^[\x00-\x7f]*$/.test(text)) {
          assertKotlinParity('src/Clean.kt', `${text}fun broken( {\n}\n`);
          assertKotlinParity('src/Clean.kt', crlf(`${text}fun broken( {\n}\n`));
        }
      });
    }
  });

  describe('2s. Scala reads its all-ASCII trees with errors natively', () => {
    /** Every field and every nested value (an edge's metadata too), keys sorted, row order kept. */
    const full = (result: ExtractionResult) => {
      const norm = (v: unknown): unknown =>
        Array.isArray(v) ? v.map(norm)
          : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm((v as Record<string, unknown>)[k])]))
          : v;
      const rows = (list: object[]) => list.map((o) => {
        const { updatedAt: _u, ...rest } = o as Record<string, unknown>;
        return JSON.stringify(norm(rest));
      });
      return { nodes: rows(result.nodes), edges: rows(result.edges), refs: rows(result.unresolvedReferences), errors: rows(result.errors) };
    };

    /** Kernel against reference, full objects in emission order, errors included. */
    function assertScalaParity(filePath: string, source: string, tree: 'E' | 'C' = 'E', minNodes = 1): ExtractionResult {
      delete process.env.CODEGRAPH_KERNEL_LANGS;
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('scala', source, 'utf8', BUDGET_MS)[0], `${filePath}: the tree's state`).toBe(tree);
      const viaKernel = tryKernelExtract(filePath, source, 'scala');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'scala');
      delete process.env.CODEGRAPH_KERNEL;

      const k = full(viaKernel!);
      const w = full(viaWasm);
      expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
      expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
      expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
      expect(k.errors, `${filePath}: errors`).toEqual(w.errors);
      expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
      return viaKernel!;
    }
    const read = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
    const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');
    const tabs = (s: string): string => s.replace(/^((?: {2})+)/gm, (m) => '\t'.repeat(m.length / 2));

    it('Scala is on policy Ascii', () => {
      expect(kernel.debugErrorTreePolicy('scala')).toBe('ascii');
    });

    for (const [name, minNodes] of [['broken-shapes.scala', 25], ['broken-indent.scala', 15]] as const) {
      it(`${name}, LF and CRLF, spaces and tabs`, () => {
        assertScalaParity(`src/${name}`, read(name), 'E', minNodes);
        assertScalaParity(`src/crlf-${name}`, crlf(read(name)), 'E', minNodes);
        const tabbed = tabs(read(name));
        expect(tabbed, `${name}: indented with tabs`).not.toBe(read(name));
        assertScalaParity(`src/tabs-${name}`, tabbed, 'E', minNodes);
        assertScalaParity(`src/tabs-crlf-${name}`, crlf(tabbed), 'E', minNodes);
      });
    }

    // One shape per text (kernel-error-trees.md, Scala's table).
    const SHAPES: Record<string, string> = {
      // `val = …` recovers as a MISSING `_` wildcard: the hook finds no identifier and declines.
      'a val without a name: no hook, walked as any node': 'object O {\n  val = compute(x)\n  def f = g()\n}\n',
      'a var without a name, in a class and at the top': 'class A {\n  var = new B(helper(1))\n}\nvar = run(cb)\ndef cb(): Unit = ()\n',
      // `val , ]` recovers as an `identifier` holding a zero-width MISSING keyword: the name is
      // '', `if (!name) return false`, and the initializer's call is the enclosing scope's.
      'a val whose name is empty: no hook, its initializer walked as any node': 'object O {\n  val , ] = f(x)\n}\n',
      'a var whose name is empty, in a class': 'class C {\n  var , ^] = g(1)\n  def g(a: Int) = a\n}\n',
      'a val with a missing initializer (the MISSING-only tree)': 'object O { val x = }\n',
      'a supertype that is a zero-width MISSING type': 'object O { def f = 1 }\nclass A extends\n',
      'a class header that ends at `extends`': 'class Empty extends\nobject O { def f = new Empty }\n',
      'a `new` without a type': 'object O {\n  def f = new\n  def g = new A(\n}\n',
      'an import with an error in it': 'import a.{b, => }\nimport c.d(e(f))\nimport\nobject O { def h = e(1) }\n',
      'a def without a name, in an object and at the top': 'object O {\n  def (x: Int) = g(x)\n  def k = 1\n}\ndef (y: Int): Int = h(y)\n',
      'a def whose parameters never close, then a good one': 'class A {\n  def f(a: Int, b: = a\n  def g(): Int = f(1, 2)\n}\n',
      'enum cases with an empty name and parameters that never close': 'enum E {\n  case A, , B\n  case C(x: Int extends E\n  case D\n}\n',
      'an extension whose method is broken, braced and braceless': 'extension (s: String) {\n  def twice = s +\n  def thrice = s * 3\n}\nextension (i: Int)\n  def half = i /\n  def double = i * 2\n',
      'a given with a broken body': 'given Ordering[Int] with\n  def compare(a: Int, b: Int) = a.compare(\ngiven x: Show[Int] = Show.from(_.toString\n',
      'an annotation on a broken def': '@deprecated("x") @inline def f(a: Int = g(a\nobject O { @tailrec def h(n: Int): Int = h(n - 1) }\n',
      'a chain on a companion factory and an instance, broken': 'object O {\n  Foo.create().bar(\n  list.map(_ + 1).filter(\n  Foo(1).baz()\n}\n',
      'function values beside an error': 'object O {\n  def cb(): Unit = ()\n  def f = run(cb, handler _, \n  x.cb = cb\n  y = cb\n}\n',
      'constants read by a broken method': 'object Limits {\n  val MaxSize = 3\n  val MinSize = MaxSize - 1\n  def ok(n: Int) = n < MaxSize && (\n}\n',
      'an XML literal that never closes': 'object V {\n  def page = <div>{render()</div>\n  def render() = 1\n}\n',
      'a match whose case never closes': 'def f(x: Any) = x match {\n  case s: String => g(s\n  case _ => h()\n}\n',
      'a bare end marker, then a body that never closes': 'object A:\n  def f = 1\nend\nobject C:\n  def g = f(\n',
      'a type alias without a type': 'type T =\ntype U[A] = List[A]\nobject O { type V = }\n',
      'a package clause and a package object, broken': 'package a.b\npackage object c {\n  def f = g(\n}\npackage d {\n  class E\n',
      'string interpolations that never close': 'object O {\n  val a = s"x ${f(1)"\n  val b = f"${g}%d\n  def h = 1\n}\n',
      'nothing but an error (no symbol: the parse warning)': '$$$ ( ( (\n',
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertScalaParity('src/shape.scala', text);
        assertScalaParity('src/shape-crlf.scala', crlf(text));
      });
    }

    // Differences the walker had on CLEAN trees before it read trees with errors.
    const CLEAN: Record<string, string> = {
      // extractScalaReturnType's `/^[A-Za-z_]\w*$/`: JavaScript's `\w` is ASCII.
      'a return type with a letter outside ASCII': 'object O {\n  def f(): Café = ???\n  def g(): Größe.Typ = ???\n}\n',
      // The #750 re-encode's inner callee drops JavaScript's `\s` (U+FEFF yes, U+0085 no), here in a comment.
      'a BOM in a comment inside a companion chain\'s inner callee': 'object O {\n  def f = Foo/*\ufeff*/.create().bar()\n}\n',
      'a NEXT LINE in a comment inside a companion chain\'s inner callee': 'object O {\n  def f = Foo/*\u0085*/.create().bar()\n}\n',
    };
    for (const [shape, text] of Object.entries(CLEAN)) {
      it(`clean tree: ${shape}, and the same text broken`, () => {
        assertScalaParity('src/clean.scala', text, 'C');
        assertScalaParity('src/clean-crlf.scala', crlf(text), 'C');
        const broken = `${text}def z( = {\n`;
        // eslint-disable-next-line no-control-regex
        if (/^[\x00-\x7f]*$/.test(text)) assertScalaParity('src/broken.scala', broken);
        else expect(() => kernel.extractFile('src/broken.scala', broken, 'scala', BUDGET_MS)).toThrow(/^defer: parse tree contains errors/);
      });
    }

    // A PHANTOM tree: the root says hasError and the walk meets no ERROR and no MISSING node,
    // because the one MISSING node is a hidden token of the external scanner (an outdent, the
    // end of a string). The reference reads such a tree as it stands; so does the kernel.
    const PHANTOMS: Record<string, string> = {
      'a match type in parentheses (a MISSING outdent)': 'type T = (A match\n  case B => C,\n  D)\nobject O { def f = g(1) }\n',
      'an interpolated string ended by an escape (a MISSING string end)': 'object O {\n  def f = f"a\\"\n  def g = h()\n}\n',
    };
    for (const [shape, text] of Object.entries(PHANTOMS)) {
      it(`phantom: ${shape}`, () => {
        for (const source of [text, crlf(text)]) {
          const dump = kernel.debugTree('scala', source, 'utf16', BUDGET_MS);
          expect(dump[0], 'the root says hasError').toBe('E');
          const flags = dump.split('\n').slice(1).filter(Boolean).map((l) => l.split(' ').pop()!);
          expect(flags.filter((f) => f[1] === 'm' || f[2] === 'e'), 'no ERROR and no MISSING node is walked').toEqual([]);
          assertScalaParity('src/phantom.scala', source);
        }
      });
    }

    it('the parse warning of a file with no symbol is the reference\'s; an import is a symbol', () => {
      const result = assertScalaParity('src/only_errors.scala', '$$$ ( ( (\n');
      expect(result.errors).toEqual([
        {
          message: 'src/only_errors.scala: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
      expect(assertScalaParity('src/import_only.scala', 'import a.b\n$$$ ( ( (\n').errors).toEqual([]);
    });

    it('a broken file outside ASCII defers, a clean one does not', () => {
      const wide = read('broken-wide.scala');
      for (const source of [wide, crlf(wide)]) {
        expect(kernel.debugTree('scala', source, 'utf8', BUDGET_MS).startsWith('E')).toBe(true);
        expect(() => kernel.extractFile('src/broken-wide.scala', source, 'scala', BUDGET_MS)).toThrow(
          /^defer: parse tree contains errors/
        );
      }
      // The same text repaired: clean, outside ASCII, read by the kernel, at parity. The pattern
      // holds no line end, so a CRLF checkout (Windows) is repaired too, and a pattern that
      // matches nothing fails here by name.
      const clean = wide.replace('hallo("ü😀"', 'hallo("ü😀")');
      expect(clean).not.toBe(wide);
      expect(kernel.debugTree('scala', clean, 'utf8', BUDGET_MS).startsWith('C')).toBe(true);
      assertScalaParity('src/clean-wide.scala', clean, 'C', 5);
      assertScalaParity('src/clean-wide-crlf.scala', crlf(clean), 'C', 5);
    });
  });

  describe('2t. Dart reads its all-ASCII trees with errors natively', () => {
    /** Every field and every nested value (an edge's metadata too), keys sorted, row order kept. */
    const full = (result: ExtractionResult) => {
      const norm = (v: unknown): unknown =>
        Array.isArray(v) ? v.map(norm)
          : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm((v as Record<string, unknown>)[k])]))
          : v;
      const rows = (list: object[]) => list.map((o) => {
        const { updatedAt: _u, ...rest } = o as Record<string, unknown>;
        return JSON.stringify(norm(rest));
      });
      return { nodes: rows(result.nodes), edges: rows(result.edges), refs: rows(result.unresolvedReferences), errors: rows(result.errors) };
    };

    /** Kernel against reference, full objects in emission order, errors included. */
    function assertDartParity(filePath: string, source: string, tree: 'E' | 'C' = 'E', minNodes = 1): ExtractionResult {
      delete process.env.CODEGRAPH_KERNEL_LANGS;
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('dart', source, 'utf8', BUDGET_MS)[0], `${filePath}: the tree's state`).toBe(tree);
      const viaKernel = tryKernelExtract(filePath, source, 'dart');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'dart');
      delete process.env.CODEGRAPH_KERNEL;

      const k = full(viaKernel!);
      const w = full(viaWasm);
      expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
      expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
      expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
      expect(k.errors, `${filePath}: errors`).toEqual(w.errors);
      expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
      return viaKernel!;
    }
    const read = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
    const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');

    it('Dart is on policy Ascii', () => {
      expect(kernel.debugErrorTreePolicy('dart')).toBe('ascii');
    });

    it('broken-shapes.dart, LF and CRLF', () => {
      assertDartParity('lib/broken-shapes.dart', read('broken-shapes.dart'), 'E', 30);
      assertDartParity('lib/crlf-broken-shapes.dart', crlf(read('broken-shapes.dart')), 'E', 30);
    });

    // One shape per text (kernel-error-trees.md, Dart's table).
    const SHAPES: Record<string, string> = {
      // `if (calleeName && …)`: a call whose callee is a zero-width MISSING identifier names nothing.
      'a call on an empty member': 'void f() {\n  z = BlocProvider<C>.value(v).();\n  g(1);\n}\n',
      'a constructor call with type arguments and an empty name': 'void f() {\n  x = Box<int>.();\n  y = p.Box<int>.named();\n}\n',
      'a call on an empty member of `super`': 'void f() {\n  x = super.<int>.m();\n  super.(1);\n}\n',
      // `if (hookName)`: a typedef whose name is a zero-width MISSING node names nothing.
      'a typedef without a name, then a good one': 'typedef = int;\ntypedef Mapper<T> = T Function(T a);\n',
      'a legacy typedef without a name': 'typedef R (int n);\ntypedef <T> = T Function(T a);\nclass A {}\n',
      'a class whose header and members are broken': 'class A extends with M implements {\n  A.();\n  factory A.() => B();\n  void m() { g(1,, 2); }\n}\n',
      'a class without a name, a mixin application without one': 'class {\n  Foo.a();\n}\nclass = B with C;\nclass D = with E;\n',
      'an enum and an extension with errors': 'enum E { , a, b(,) }\nenum { c }\nextension on {}\nextension X on Y { void m() { h(1,, 2); } }\n',
      'imports, exports and parts with errors': "import ;\nimport 'a.dart' as ;\nexport 'b.dart' show ;\npart ;\nvoid f() { g(); }\n",
      'constants and fields without a name or a value': 'const = 1;\nconst X = ;\nclass A {\n  static const = f;\n  final Foo x = ;\n  void m() { use(X); }\n}\n',
      'generic calls and constructor calls the grammar misparses, broken': 'void f() {\n  ref.read<Repo>(p;\n  final x = Future<void>.delayed(d;\n  (x) => ref.watch<int>(p\n}\n',
      'a function inside a body whose signature is broken': 'void f() {\n  void (int x) { g(); }\n  int k(, ) => 1;\n  k();\n}\n',
      'a class and an enum after a call that never closes': 'void f() {\n  g(\nclass A { void m() { h(); } }\nenum E { a, b }\n',
      'an annotation that never closes': '@Foo(\nvoid f() {}\n',
      'function values beside an error': 'void cb() {}\nvoid f() {\n  run(cb, handler,, );\n  x.cb = cb;\n  y = cb;\n  list = [cb, ];\n}\n',
      'constants read by a broken function': 'const MaxSize = 3;\nconst MinSize = MaxSize - 1;\nbool ok(int n) { return n < MaxSize && ; }\n',
      'a string interpolation that never closes': "void f() {\n  final s = 'a ${g(1)';\n  h();\n}\n",
      'nothing but an error (no symbol: the parse warning)': '$$$ ( ( (\n',
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertDartParity('lib/shape.dart', text);
        assertDartParity('lib/shape-crlf.dart', crlf(text));
      });
    }

    // Differences the walker had on CLEAN trees before it read trees with errors.
    const CLEAN: Record<string, string> = {
      // extractInstantiation's `className.trim()`: a `new` whose first named child is a line
      // comment keeps a NEXT LINE at its end (JavaScript's trim) and drops a BOM.
      'a NEXT LINE at the end of a comment after `new`': 'void f() {\n  var x = new // c\u0085\n    Foo();\n}\n',
      'a BOM at the end of a comment after `new`': 'void f() {\n  var x = new // c﻿\n    Foo();\n}\n',
    };
    for (const [shape, text] of Object.entries(CLEAN)) {
      it(`clean tree: ${shape}, and the same text broken`, () => {
        assertDartParity('lib/clean.dart', text, 'C');
        assertDartParity('lib/clean-crlf.dart', crlf(text), 'C');
        const broken = `${text}void z( {\n`;
        // eslint-disable-next-line no-control-regex
        if (/^[\x00-\x7f]*$/.test(text)) assertDartParity('lib/broken.dart', broken);
        else expect(() => kernel.extractFile('lib/broken.dart', broken, 'dart', BUDGET_MS)).toThrow(/^defer: parse tree contains errors/);
      });
    }

    it('the parse warning of a file with no symbol is the reference\'s; an import is a symbol', () => {
      const result = assertDartParity('lib/only_errors.dart', '$$$ ( ( (\n');
      expect(result.errors).toEqual([
        {
          message: 'lib/only_errors.dart: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
      expect(assertDartParity('lib/import_only.dart', "import 'a.dart';\n$$$ ( ( (\n").errors).toEqual([]);
    });

    it('a broken file outside ASCII defers, a clean one does not', () => {
      const wide = read('broken-wide.dart');
      for (const source of [wide, crlf(wide)]) {
        expect(kernel.debugTree('dart', source, 'utf8', BUDGET_MS).startsWith('E')).toBe(true);
        expect(() => kernel.extractFile('lib/broken-wide.dart', source, 'dart', BUDGET_MS)).toThrow(
          /^defer: parse tree contains errors/
        );
      }
      // The same text repaired: clean, outside ASCII, read by the kernel, at parity. The pattern
      // holds no line end, so a CRLF checkout (Windows) is repaired too, and a pattern that
      // matches nothing fails here by name.
      const clean = wide.replace('hallo2("ü😀" }', 'hallo2("ü😀"); }');
      expect(clean).not.toBe(wide);
      expect(kernel.debugTree('dart', clean, 'utf8', BUDGET_MS).startsWith('C')).toBe(true);
      assertDartParity('lib/clean-wide.dart', clean, 'C', 5);
      assertDartParity('lib/clean-wide-crlf.dart', crlf(clean), 'C', 5);
    });
  });

  describe('2u. R reads its all-ASCII trees with errors natively', () => {
    /** Every field and every nested value (an edge's metadata too), keys sorted, row order kept. */
    const full = (result: ExtractionResult) => {
      const norm = (v: unknown): unknown =>
        Array.isArray(v) ? v.map(norm)
          : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm((v as Record<string, unknown>)[k])]))
          : v;
      const rows = (list: object[]) => list.map((o) => {
        const { updatedAt: _u, ...rest } = o as Record<string, unknown>;
        return JSON.stringify(norm(rest));
      });
      return { nodes: rows(result.nodes), edges: rows(result.edges), refs: rows(result.unresolvedReferences), errors: rows(result.errors) };
    };

    /** Kernel against reference, full objects in emission order, errors included. */
    function assertRParity(filePath: string, source: string, tree: 'E' | 'C' = 'E', minNodes = 1): ExtractionResult {
      delete process.env.CODEGRAPH_KERNEL_LANGS;
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('r', source, 'utf8', BUDGET_MS)[0], `${filePath}: the tree's state`).toBe(tree);
      const viaKernel = tryKernelExtract(filePath, source, 'r');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'r');
      delete process.env.CODEGRAPH_KERNEL;

      const k = full(viaKernel!);
      const w = full(viaWasm);
      expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
      expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
      expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
      expect(k.errors, `${filePath}: errors`).toEqual(w.errors);
      expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
      return viaKernel!;
    }
    const read = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
    const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');

    it('R is on policy Ascii', () => {
      expect(kernel.debugErrorTreePolicy('r')).toBe('ascii');
    });

    it('broken-shapes.R, LF and CRLF', () => {
      const text = read('broken-shapes.R');
      for (const [file, source] of [['R/broken-shapes.R', text], ['R/crlf-broken-shapes.R', crlf(text)]] as const) {
        const result = assertRParity(file, source, 'E', 20);
        // Every region of the hook survives its stray token.
        const names = result.nodes.map((n) => `${n.kind}:${n.name}`);
        for (const want of ['import:stats', 'constant:MAX_ITEMS', 'constant:RESULT_X', 'class:Account', 'method:deposit', 'class:Stack',
          'method:push', 'class:GeomThing', 'method:setup', 'function:area', 'function:inner', 'function:orphan', 'variable:final_value']) {
          expect(names, `${file}: ${want}`).toContain(want);
        }
      }
    });

    // One text per shape a tree with an error reaches (kernel-error-trees.md, R's table).
    const SHAPES: Record<string, string> = {
      'nothing but an error (no symbol: the parse warning)': 'f <- function\n',
      'an import whose arguments never close: its text is the signature': 'library(dplyr\nx <- 1\n',
      // The trailing spaces of the comment end the call's text: the signature is trimmed.
      'an import ended by a comment that never closes the call': 'library(dplyr # note  ',
      // `if (!mod) return true`: the call is consumed and its argument's call is never walked.
      'an import whose first argument names nothing: consumed, nothing made': 'library(\nf(1)\n',
      'an import whose only argument has a zero-width MISSING name': 'library(=)\ng(1)\n',
      // `if (!name) return false`: the generic call, its arguments walked.
      'a class whose first argument names nothing: the generic call': 'setClass(\nf(1)\n',
      'a generic whose first argument names nothing: the generic call': 'setGeneric(\nf(1)\n',
      'a class whose list of methods never closes': 'A <- R6Class("A", public = list(f = function() g(1), h = function() k(\n',
      'a class method whose body is a zero-width MISSING node': 'R6Class("A", public = list(f = function() ,, g = function() k()))\n',
      'a direct method whose body is a zero-width MISSING node': 'ggproto("A", B, f = function() ,)\n',
      'a list function without a name': 'R6Class("A", public = list( = function() g(), h = function() k()))\n',
      // ggproto's second positional identifier is the parent, even when it is the empty string.
      'a second positional class argument that names nothing': 'ggproto("A", <-(, f = function() 1)\n',
      'inherit without a value, then an argument whose name is MISSING': 'R6Class("A", inherit = ,=)\n',
      'a generic whose function never closes': 'setGeneric("area", function(shape) {\n  standardGeneric("area")\n',
      'a generic whose function body is a zero-width MISSING node': 'setMethod("f", "A", function(x) ,\n',
      'a function whose body is a zero-width MISSING node': 'f <- function(x)\n',
      // createNode returns null for an empty name, and `if (fn && body)` walks nothing.
      'a function whose name is a zero-width MISSING node': '=( <- function() g()\n',
      'a top-level variable whose name is a zero-width MISSING node: its value walked': '=( y <- f(1)\n',
      'a top-level variable whose value is a zero-width MISSING node': 'ok_fn <- function() 1\nx <-\n',
      'a right assignment whose name is a zero-width MISSING node': 'f(1) -> \n',
      // `node.parent?.type === 'program'`: an assignment whose parent is an ERROR is no variable.
      'an assignment inside an ERROR is not at the top level': '((x <- f(1)\n',
      // A stray `)` takes the `}` with it: the rest of the file is the function's (a MISSING `}`).
      'a stray bracket inside a function: the rest of the file is its body': 'f <- function(x) {\n  g(x) )\n}\ny <- h(1)\n',
      'a mismatched bracket inside a function: an ERROR under the program holds the rest': 'a <- function() { b( ] }\nc <- d(1)\n',
      'an import, a class and a generic inside a broken function': 'f <- function() {\n  library(dplyr)\n  setRefClass("Inner", methods = list(m = function() q()))\n  setGeneric("g", function(x) h(x))\n  @\n}\n',
      'namespaced imports, classes and callees in a broken file': 'base::library(x)\nmethods::setClass("A")\npkg::(1)\n]\n',
      'calls whose callee is a call, a string, a subset, a parenthesis': '(handler)(1)\n"strfn"(2)\nx[[1]](3)\nf(1)(2)\nreturn(g(4))\n]\n',
      'a template with moustaches that never closes': 'library({{package}}\n{{name}} <- function() {\n  {{body}}\n}\n',
      'CR line ends': 'f <- function() {\r  g(1\r}\r',
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertRParity('R/shape.R', text);
        assertRParity('R/shape-crlf.R', crlf(text));
      });
    }

    // A PHANTOM tree: the root says hasError and the walk meets no ERROR and no MISSING node, because
    // the one missing token is a hidden one of the external scanner (a zero-width `string` left as
    // the left side of a `::` with nothing before it). The reference reads such a tree as it stands,
    // and only its parse warning reads the flag; so does the kernel.
    const PHANTOMS: Record<string, string> = {
      'an import whose argument is a bare `::`': 'library(::)\nh(2)\n',
      'a call whose argument is a bare `::`': 'x <- f(::)\n',
      'a lambda whose body is a bare `::`': 'a <- 1\nx\\(x)::\n',
      'nothing but a phantom (no symbol: the parse warning)': 'x\\(x)::\n',
    };
    for (const [shape, text] of Object.entries(PHANTOMS)) {
      it(`phantom: ${shape}`, () => {
        for (const source of [text, crlf(text)]) {
          const dump = kernel.debugTree('r', source, 'utf16', BUDGET_MS);
          expect(dump[0], 'the root says hasError').toBe('E');
          const flags = dump.split('\n').slice(1).filter(Boolean).map((l) => l.split(' ').pop()!);
          expect(flags.filter((f) => f[1] === 'm' || f[2] === 'e'), 'no ERROR and no MISSING node is walked').toEqual([]);
          assertRParity('R/phantom.R', source);
        }
      });
    }

    it('an import ended by a comment: the call text trimmed is the signature', () => {
      const result = assertRParity('R/trim.R', SHAPES['an import ended by a comment that never closes the call']!);
      expect(result.nodes.find((n) => n.kind === 'import')?.signature).toBe('library(dplyr # note');
    });

    // Clean trees outside ASCII, and the same text broken (it defers: a character outside ASCII).
    const CLEAN: Record<string, string> = {
      // sliceUnits: the first 100 UTF-16 units, the pair the cut would split left out.
      'an import cut at 100 units inside a surrogate pair': `library("${'a'.repeat(90)}😀b")\n`,
      'an import with a NEXT LINE in a comment inside its call': 'library(dplyr # \u0085\n)\n',
      'a byte order mark first': '﻿library(dplyr)\nx <- 1\n',
      'names, strings and comments outside ASCII': 'grüße <- function(名前) helper(名前, "é😀")\n# 漢字\nlibrary("ü")\n',
    };
    for (const [shape, text] of Object.entries(CLEAN)) {
      it(`clean tree: ${shape}, and the same text broken`, () => {
        assertRParity('R/clean.R', text, 'C');
        assertRParity('R/clean-crlf.R', crlf(text), 'C');
        const broken = `${text}f(\n`;
        expect(() => kernel.extractFile('R/broken.R', broken, 'r', BUDGET_MS)).toThrow(/^defer: parse tree contains errors/);
      });
    }

    it('the import cut keeps the reference\'s 99 units', () => {
      const result = assertRParity('R/cut.R', CLEAN['an import cut at 100 units inside a surrogate pair']!, 'C');
      expect(result.nodes.find((n) => n.kind === 'import')?.signature).toBe(`library("${'a'.repeat(90)}`);
    });

    it('the parse warning of a file with no symbol is the reference\'s; an import is a symbol', () => {
      const result = assertRParity('R/only_errors.R', 'f <- function\n');
      expect(result.errors).toEqual([
        {
          message: 'R/only_errors.R: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
      expect(assertRParity('R/import_only.R', 'library(dplyr)\nf <- function\n').errors).toEqual([]);
    });

    it('a broken file outside ASCII defers, a clean one does not', () => {
      const wide = read('broken-wide.R');
      for (const source of [wide, crlf(wide)]) {
        expect(kernel.debugTree('r', source, 'utf8', BUDGET_MS).startsWith('E')).toBe(true);
        expect(() => kernel.extractFile('R/broken-wide.R', source, 'r', BUDGET_MS)).toThrow(
          /^defer: parse tree contains errors/
        );
      }
      // The same text repaired: clean, outside ASCII, read by the kernel, at parity. The pattern
      // holds no line end, so a CRLF checkout (Windows) is repaired too, and a pattern that
      // matches nothing fails here by name.
      const clean = wide.replace('hallo("ü😀" ]', 'hallo("ü😀")');
      expect(clean).not.toBe(wide);
      expect(kernel.debugTree('r', clean, 'utf8', BUDGET_MS).startsWith('C')).toBe(true);
      assertRParity('R/clean-wide.R', clean, 'C', 4);
      assertRParity('R/clean-wide-crlf.R', crlf(clean), 'C', 4);
    });
  });

  describe('2v. Lua and Luau read their all-ASCII trees with errors natively', () => {
    /** Every field and every nested value (an edge's metadata too), keys sorted, row order kept. */
    const full = (result: ExtractionResult) => {
      const norm = (v: unknown): unknown =>
        Array.isArray(v) ? v.map(norm)
          : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm((v as Record<string, unknown>)[k])]))
          : v;
      const rows = (list: object[]) => list.map((o) => {
        const { updatedAt: _u, ...rest } = o as Record<string, unknown>;
        return JSON.stringify(norm(rest));
      });
      return { nodes: rows(result.nodes), edges: rows(result.edges), refs: rows(result.unresolvedReferences), errors: rows(result.errors) };
    };

    /** Kernel against reference, full objects in emission order, errors included. */
    function assertLuaParity(language: 'lua' | 'luau', filePath: string, source: string, tree: 'E' | 'C' = 'E', minNodes = 1): ExtractionResult {
      delete process.env.CODEGRAPH_KERNEL_LANGS;
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree(language, source, 'utf8', BUDGET_MS)[0], `${filePath}: the tree's state`).toBe(tree);
      const viaKernel = tryKernelExtract(filePath, source, language);
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, language);
      delete process.env.CODEGRAPH_KERNEL;

      const k = full(viaKernel!);
      const w = full(viaWasm);
      expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
      expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
      expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
      expect(k.errors, `${filePath}: errors`).toEqual(w.errors);
      expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
      return viaKernel!;
    }
    const read = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
    const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');
    const LANGUAGES = ['lua', 'luau'] as const;

    for (const language of LANGUAGES) {
      it(`${language} is on policy Ascii`, () => {
        expect(kernel.debugErrorTreePolicy(language)).toBe('ascii');
      });

      it(`broken-shapes.${language}, LF and CRLF`, () => {
        const text = read(`broken-shapes.${language}`);
        assertLuaParity(language, `src/broken-shapes.${language}`, text, 'E', 15);
        assertLuaParity(language, `src/crlf-broken-shapes.${language}`, crlf(text), 'E', 15);
      });
    }

    // One shape per text (kernel-error-trees.md, Lua and Luau's table), read by both ids.
    const SHAPES: Record<string, string> = {
      'nothing but an error (no symbol: the parse warning)': '$$$ ( ( (\n',
      'a call that never closes, and nothing else (a call is no symbol)': 'f(\n',
      'a require that never closes, and nothing else (an import is a symbol)': 'require("a"\n',
      // A zero-width MISSING table: getReceiverType's text is '', falsy, so a function, not a method.
      'a dotted name whose table is a zero-width MISSING identifier': 'function .--[[c]]f() g() end\nfunction h() end\n',
      'the same in a function body': 'function outer()\n  function .local () g() end\n  k()\nend\n',
      // visitFunctionBody extracts a nested declaration only for a truthy name; else it is body code.
      'a nested function without a name: walked as body code': 'function outer()\n  function () g() end\n  h()\nend\n',
      'a nested function named by a comment only': 'function outer()\n  function --[[c]]() g() end\n  k()\nend\n',
      'a nameless function at the top': 'function (a) return h(a) end\n',
      'a nameless local function, and a local without a name': 'local function (a) return g(a) end\nlocal = f()\n',
      'a broken dotted target and a broken bracket target': 't. = function() end\nt[ = 1\n',
      'a table of functions with a broken field': 'M = {\n  a = function() g() end,\n  [ = function() end,\n  b =\n}\n',
      'function values beside an error': 'local function cb() end\nlocal t = { on = cb, cb }\nregister(cb, \nM.cb = cb\nM.x = cb\n',
      'a parameter stored beside an error': 'function M.new(cb)\n  self.cb = cb\n  self.d = cb +\nend\n',
      'statements in an ERROR at the top': 'local x = 1 +\nfunction g() return h() end\nlocal y = require("y")\n',
      'requires in a broken expression list': 'local a, b = require("c"), require(\nfunction f() end\n',
      'a require of an instance path ending in a dot': 'local S = require(script.Parent.)\nlocal T = require(script.Parent.Signal)\n',
      'a function value that never closes': 'local f = function(a)\n  return g(a\nend\nlocal h = 1\n',
      'an if without then, then a function': 'if x\n  g()\nend\nfunction f() end\n',
      'a numeric for without its limit': 'for i = 1, do\n  g(i)\nend\n',
      'a broken function returned at the top': 'return function(\n  local x = require("a")\nend\n',
      'a method with an extra end': 'function M.n(a) return a end end\nfunction M.o() end\n',
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        for (const language of LANGUAGES) {
          assertLuaParity(language, `src/shape.${language}`, text);
          assertLuaParity(language, `src/shape-crlf.${language}`, crlf(text));
        }
      });
    }

    // Luau written in a `.lua` file: the Lua grammar reads every annotation, `continue`,
    // compound assignment and `type` statement as an error (Roblox code), and the kernel reads it.
    const LUAU_IN_LUA: Record<string, string> = {
      'typed locals and a typed function': 'local x: number = 5\nfunction f(a: string): number\n  return g(a)\nend\n',
      'a type statement and an exported type': 'type Foo = { a: number }\nexport type Bar = Foo\nlocal x = 1\n',
      'continue and compound assignment': 'for i = 1, 3 do\n  if i then continue end\n  g(i)\nend\nx += 1\n',
      'a generic function and an interpolated string': 'local function id<T>(x: T): T return x end\nlocal s = `a{f(1)}b`\n',
      'a module in the Roblox style': 'local Signal = require(script.Parent.Signal)\nlocal M = {}\nM.__index = M\nfunction M.new(): Thing\n  return setmetatable({}, M)\nend\nfunction M:Fire(...: any)\n  self._signal:Fire(...)\nend\nreturn M\n',
    };
    for (const [shape, text] of Object.entries(LUAU_IN_LUA)) {
      it(`Luau in a .lua file: ${shape}`, () => {
        assertLuaParity('lua', 'src/roblox.lua', text);
        assertLuaParity('lua', 'src/roblox-crlf.lua', crlf(text));
      });
    }

    // Luau's own: its type statements, `isExported`'s seven units, the return type after `parameters`.
    const LUAU_SHAPES: Record<string, string> = {
      'a type without a name': 'type = number\nexport type = string\ntype Z = 1\n',
      'a typeof require that never closes': 'type T = typeof(require(\nlocal u = 1\n',
      'return types, broken': 'function f(a): end\nfunction g(a) : ( end\n',
      'a nameless function with a return type': 'function (a): number return a end\n',
      'an exported type, then garbage': 'export type X = { a: number,\n$$$\n',
      'export written before a short node': 'export x\nexport t\n',
      'a docstring before a broken exported type': '--!strict\n-- doc\nexport type X = {\n',
      'a default type parameter (newer than the grammar)': 'type S<T = U> = {}\nlocal x = f()\n',
    };
    for (const [shape, text] of Object.entries(LUAU_SHAPES)) {
      it(`luau shape: ${shape}`, () => {
        assertLuaParity('luau', 'src/shape.luau', text);
        assertLuaParity('luau', 'src/shape-crlf.luau', crlf(text));
      });
    }

    // Differences the walker had on CLEAN trees before it read trees with errors: every `trim()` of
    // the reference is JavaScript's (U+FEFF goes, U+0085 stays), and an identifier may hold U+FEFF.
    const CLEAN: Record<string, string> = {
      'an identifier ending in a BOM (luaAssignmentTarget)': 'local x﻿ = 1\nlocal y﻿, z = f(), 2\n',
      'an identifier that is a BOM': 'local ﻿ = 1\n',
      'a dotted target whose table ends in a BOM': 'M﻿.f = function() end\nM﻿.g = 1\n',
      'a dotted target and a table key whose name ends in a BOM': 'M.f﻿ = function() end\nlocal T = { a﻿ = function() end }\n',
      'a require of a string starting with a NEXT LINE (requireModule)': 'local x = require("\u0085m")\nrequire("\u0085")\n',
      'a require of a string ending in a BOM': 'local x = require("m﻿")\nrequire("﻿")\n',
      'a require of an instance path whose field ends in a BOM': 'local x = require(script.Parent.Sig﻿)\n',
      'a table key string with a NEXT LINE and a BOM (luaStaticFieldName)': 'local M = { ["a\u0085"] = function() end, ["﻿b"] = function() end }\n',
      // sliceUnits cuts at 100 UTF-16 units and never splits a surrogate pair.
      'a require statement over a hundred units outside ASCII': `local x = require("${'é'.repeat(98)}😀z")\nlocal y = require("${'a'.repeat(97)}😀")\n`,
    };
    for (const [shape, text] of Object.entries(CLEAN)) {
      it(`clean tree: ${shape}, and the same text broken`, () => {
        for (const language of LANGUAGES) {
          assertLuaParity(language, `src/clean.${language}`, text, 'C');
          assertLuaParity(language, `src/clean-crlf.${language}`, crlf(text), 'C');
          const broken = `${text}function z( = {\n`;
          expect(kernel.debugTree(language, broken, 'utf8', BUDGET_MS)[0], `${shape}: broken`).toBe('E');
          expect(() => kernel.extractFile(`src/broken.${language}`, broken, language, BUDGET_MS)).toThrow(/^defer: parse tree contains errors/);
        }
      });
    }

    it('the parse warning of a file with no symbol is the reference\'s; an import is a symbol', () => {
      for (const language of LANGUAGES) {
        const result = assertLuaParity(language, `src/only_errors.${language}`, '$$$ ( ( (\n');
        expect(result.errors).toEqual([
          {
            message: `src/only_errors.${language}: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph`,
            severity: 'warning',
            code: 'parse_error',
          },
        ]);
        expect(assertLuaParity(language, `src/import_only.${language}`, 'require("a")\n$$$ ( ( (\n').errors).toEqual([]);
      }
    });

    for (const language of LANGUAGES) {
      it(`a broken ${language} file outside ASCII defers, a clean one does not`, () => {
        const wide = read(`broken-wide.${language}`);
        for (const source of [wide, crlf(wide)]) {
          expect(kernel.debugTree(language, source, 'utf8', BUDGET_MS).startsWith('E')).toBe(true);
          expect(() => kernel.extractFile(`src/broken-wide.${language}`, source, language, BUDGET_MS)).toThrow(
            /^defer: parse tree contains errors/
          );
        }
        // The same text repaired: clean, outside ASCII, read by the kernel, at parity. The pattern
        // holds no line end, so a CRLF checkout (Windows) is repaired too, and a pattern that
        // matches nothing fails here by name.
        const clean = wide.replace('hallo("ü😀"', 'hallo("ü😀"))');
        expect(clean).not.toBe(wide);
        expect(kernel.debugTree(language, clean, 'utf8', BUDGET_MS).startsWith('C')).toBe(true);
        assertLuaParity(language, `src/clean-wide.${language}`, clean, 'C', 5);
        assertLuaParity(language, `src/clean-wide-crlf.${language}`, crlf(clean), 'C', 5);
      });
    }
  });

  describe('2w. VB.NET reads its all-ASCII trees with errors natively', () => {
    /** Every field and every nested value (an edge's metadata too), keys sorted, row order kept. */
    const full = (result: ExtractionResult) => {
      const norm = (v: unknown): unknown =>
        Array.isArray(v) ? v.map(norm)
          : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm((v as Record<string, unknown>)[k])]))
          : v;
      const rows = (list: object[]) => list.map((o) => {
        const { updatedAt: _u, ...rest } = o as Record<string, unknown>;
        return JSON.stringify(norm(rest));
      });
      return { nodes: rows(result.nodes), edges: rows(result.edges), refs: rows(result.unresolvedReferences), errors: rows(result.errors) };
    };
    // The text both arms parse: preParse appends a final newline when the file has none.
    const preParsed = (source: string): string => EXTRACTORS.vbnet!.preParse!(source, 'x.vb');

    /** Kernel against reference, full objects in emission order, errors included. */
    function assertVbParity(filePath: string, source: string, tree: 'E' | 'C' = 'E', minNodes = 1): ExtractionResult {
      delete process.env.CODEGRAPH_KERNEL_LANGS;
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('vbnet', preParsed(source), 'utf8', BUDGET_MS)[0], `${filePath}: the tree's state`).toBe(tree);
      const viaKernel = tryKernelExtract(filePath, source, 'vbnet');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'vbnet');
      delete process.env.CODEGRAPH_KERNEL;

      const k = full(viaKernel!);
      const w = full(viaWasm);
      expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
      expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
      expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
      expect(k.errors, `${filePath}: errors`).toEqual(w.errors);
      expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
      return viaKernel!;
    }
    const read = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
    const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');

    it('VB.NET is on policy Ascii', () => {
      expect(kernel.debugErrorTreePolicy('vbnet')).toBe('ascii');
    });

    it('broken-shapes.vb, LF and CRLF', () => {
      const text = read('broken-shapes.vb');
      for (const [file, source] of [['src/BrokenShapes.vb', text], ['src/CrlfBrokenShapes.vb', crlf(text)]] as const) {
        const result = assertVbParity(file, source, 'E', 19);
        // Every region survives its error.
        const names = result.nodes.map((n) => `${n.kind}:${n.name}`);
        for (const want of ['import:System.Collections.Generic', 'namespace:Acme.Billing', 'class:Invoice', 'field:_total', 'field:Changed', 'property:Item',
          'method:New', 'method:Total', 'method:Watch', 'method:Make', 'method:Odd', 'class:Helpers', 'method:Twice', 'method:Tail', 'enum:Kind']) {
          expect(names, `${file}: ${want}`).toContain(want);
        }
      }
    });

    // One text per shape a tree with an error reaches (kernel-error-trees.md, VB.NET's table).
    const SHAPES: Record<string, string> = {
      'nothing but an error (no symbol: the parse warning)': '$$$ ( ( (\n',
      'a call that never closes, and nothing else (a call is no symbol)': 'F(\n',
      // `!receiver` / `head ? … : null`: `()` holds a zero-width MISSING identifier, whose path is
      // the empty string, so nothing is read or called through it.
      'a member read through empty parentheses': 'Class A\n    Sub M()\n        y = ().Baz\n    End Sub\nEnd Class\n',
      'a member read two links past empty parentheses': 'Class A\n    Sub M()\n        y = ().Baz.Qux\n        F(1)\n    End Sub\nEnd Class\n',
      'a member written through empty parentheses': 'Class A\n    Sub M()\n        ().Baz = 1\n    End Sub\nEnd Class\n',
      'a With block over empty parentheses': 'Class A\n    Sub M()\n        With ()\n            .Run()\n            x = .Value\n        End With\n        G()\n    End Sub\nEnd Class\n',
      'a With block nested in one over empty parentheses': 'Class A\n    Sub M()\n        With ()\n            With .Inner\n                .Run()\n                x = .Value\n            End With\n        End With\n    End Sub\nEnd Class\n',
      'a With block over a member of empty parentheses': 'Class A\n    Sub M()\n        With ().B\n            .Run()\n            x = .Value\n        End With\n    End Sub\nEnd Class\n',
      'an initializer member set from empty parentheses': 'Class A\n    Sub M()\n        Dim p = New Point With {.X = ().Y}\n        x = DirectCast((), Foo).Bar\n    End Sub\nEnd Class\n',
      'calls through empty parentheses': 'Class A\n    Sub M()\n        ().Baz()\n        x = ().Qux(1)\n        G()\n    End Sub\nEnd Class\n',
      'a With block whose expression never closes': 'Class A\n    Sub M()\n        With (\n            .Run()\n            .A.B = .C\n        End With\n    End Sub\nEnd Class\n',
      'nested With blocks, the inner one broken': 'Class A\n    Sub M()\n        With Me._h\n            With .Inner\n                .Run(\n                y = .Value\n            End With\n        End With\n    End Sub\nEnd Class\n',
      'an initializer that never closes': 'Class A\n    Sub M()\n        Dim p = New Point With {.X = 1, .Y = F(2)\n        Dim q = New With {.Z = 3}\n    End Sub\nEnd Class\n',
      // createNode makes nothing for an empty name, and the body is not walked.
      'a class, a module and a structure without a name': 'Class\n    Sub M()\n        F()\n    End Sub\nEnd Class\nModule\n    Function G() As Integer\n        Return H()\n    End Function\nEnd Module\nStructure\n    Public X As Integer\nEnd Structure\n',
      'an interface, an enum and a namespace without a name': 'Interface\n    Sub M()\nEnd Interface\nEnum\n    A\n    B\nEnd Enum\nNamespace\n    Class A\n    End Class\nEnd Namespace\n',
      'methods, properties and fields without a name': 'Class A\n    Sub ()\n        F()\n    End Sub\n    Property As Integer\n    Private As Integer = G()\nEnd Class\n',
      'events and delegates without a name': 'Class A\n    Event\n    Public Event (x As Integer)\nEnd Class\nDelegate Sub ()\nPublic Delegate Sub OK()\n',
      // The node is its own body: a method without its end runs to where recovery closes it.
      'a Sub without its End Sub': 'Class A\n    Sub M()\n        F()\n    Sub N()\n        G()\n    End Sub\nEnd Class\n',
      'a Sub without its End Sub at the end of the file': 'Class A\n    Sub M()\n        F()\n',
      'Sub New with a broken parameter list': 'Class A\n    Sub New(a As\n        Init(a)\n    End Sub\n    Sub New(ByVal b As Integer,\n        Init(b)\n    End Sub\nEnd Class\n',
      // extractMethod outside a class-like scope is extractFunction.
      'a Sub and a Function at the top of the file': 'Sub Main()\n    F()\nEnd Sub\nFunction G() As Integer\n    Return H()\nEnd Function\n',
      'properties, fields and declarations at the top of the file': 'Property P As Integer\nPrivate x As Integer = F()\nDim y = G()\nConst Z As Integer = 2\n',
      'Imports with nothing after it': 'Imports\nImports System\nImports X =\nClass A\nEnd Class\n',
      'a return type without its type': 'Class A\n    Function F() As\n        Return 1\n    End Function\n    Function G() As List(Of\n    End Function\nEnd Class\n',
      'Inherits and Implements with no name': 'Class A\n    Inherits\n    Implements\n    Implements IFoo,\n    Sub M(\nEnd Class\n',
      // An `attribute` left outside its list is a child of an ERROR, never of the declaration.
      'an attribute that never closes': '<Serializable\nClass A\n    Sub M()\n        F()\n    End Sub\nEnd Class\n',
      'a string that never ends': 'Class A\n    Sub M()\n        F("abc\n    End Sub\n    Sub N()\n        G()\n    End Sub\nEnd Class\n',
      'a doc comment above a broken member': "''' <summary>An A.</summary>\nClass A\n    ''' <summary>M.</summary>\n    Sub M(\n    End Sub\n    ''' doc of N\n    Function N() As Integer\n        Return 1\n    End Function\nEnd Class\n",
      'an #If that splits a declaration': 'Class A\n#If DEBUG Then\n    Sub M()\n#Else\n    Sub M(x As Integer)\n#End If\n        F()\n    End Sub\nEnd Class\n',
      'a #Region without its name': 'Class A\n    #Region\n    Sub M(\n    End Sub\nEnd Class\n',
      'a line continuation at the end of the file': 'Class A\n    Sub M()\n        F(1, _\n',
      // The errors real VB.NET code has for this grammar.
      'an omitted first argument': 'Class A\n    Sub M()\n        Save(, True)\n        Run()\n    End Sub\nEnd Class\n',
      'a one-line If that adds a handler': 'Class A\n    Sub M()\n        If Enabled Then AddHandler R.Received, AddressOf OnReceived\n        Run()\n    End Sub\nEnd Class\n',
      'a handler added as a one-line lambda': 'Class A\n    Sub M()\n        AddHandler tb.TextChanged, Sub() RaiseEvent Changed(tb.Text)\n        Run()\n    End Sub\nEnd Class\n',
      'a Default property': 'Class A\n    Default Public ReadOnly Property Item(i As Integer) As Line\n        Get\n            Return Lines(i)\n        End Get\n    End Property\n    Sub M()\n        F()\n    End Sub\nEnd Class\n',
      'a Select without Case': 'Class A\n    Sub M()\n        Select Params.Frame\n            Case 1\n                F()\n        End Select\n    End Sub\nEnd Class\n',
      'a one-line If that yields': 'Class A\n    Iterator Function M() As IEnumerable(Of Integer)\n        If x Then Yield 1\n        F()\n    End Function\nEnd Class\n',
      'a label inside a Try': 'Class A\n    Sub M()\nRetry:\n        Try\n            F()\n        Catch\n            GoTo Retry\n        End Try\n    End Sub\nEnd Class\n',
      'a nullable ByRef parameter and an array bound written with To': 'Class A\n    Sub M(ByRef isLifted? As Boolean, b As Integer)\n        Dim a(0 To n - 1) As Integer\n        F()\n    End Sub\nEnd Class\n',
      'dictionary access with `!`': 'Class A\n    Sub M()\n        x!Key = 1\n        y = d!Name.Trim()\n        F(rs!Id)\n    End Sub\nEnd Class\n',
      'a namespace without End Namespace': 'Namespace Acme.Billing\n    Class A\n        Sub M()\n            F()\n        End Sub\n    End Class\nImports X\nClass B\nEnd Class\n',
      'calls, creations and member reads in a broken body': 'Class A\n    Sub M()\n        Me.Run(\n        MyBase.Init()\n        x = AppSession.SessionId\n        DirectCast(o, Foo).Bar = 1\n        Dim l As New List(Of Bar)(\n        Dim w = New Widget(5)\n        Dim c = New System.Drawing.Size(1, 2)\n    End Sub\nEnd Class\n',
      'a Custom Event whose block never ends': 'Class A\n    Custom Event E As EventHandler\n        AddHandler(value As EventHandler)\n            F()\n        End AddHandler\n    Sub M()\n    End Sub\nEnd Class\n',
      'a designer file with a broken statement': '<Global.Microsoft.VisualBasic.CompilerServices.DesignerGenerated()> _\nPartial Class Form1\n    Inherits System.Windows.Forms.Form\n    Private Sub InitializeComponent()\n        Me.Button1 = New System.Windows.Forms.Button()\n        Me.Button1.Location = New System.Drawing.Point(12, 12\n        Me.Controls.Add(Me.Button1)\n    End Sub\n    Friend WithEvents Button1 As System.Windows.Forms.Button\nEnd Class\n',
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertVbParity('src/Shape.vb', text);
        assertVbParity('src/ShapeCrlf.vb', crlf(text));
      });
    }

    // preParse appends a final newline when the file has none: both arms parse that text, with
    // and without a final newline, LF and CRLF, a lone CR at the end, an empty file, one line.
    const ENDS: Record<string, [string, 'E' | 'C']> = {
      'a broken file with no final newline': ['Class A\n    Sub M(\nEnd Class', 'E'],
      'a broken CRLF file with no final newline': ['Class A\r\n    Sub M(\r\n        F()\r\nEnd Class', 'E'],
      'a broken file whose lines end in a lone CR': ['Class A\r    Sub M(\r    End Sub\rEnd Class\r', 'E'],
      'a broken file ending in a lone CR after CRLF lines': ['Class A\r\n    Sub M(\r\nEnd Class\r', 'E'],
      'one broken line with no newline': ['Sub(', 'E'],
      'Imports alone, no newline': ['Imports', 'E'],
      'an empty file': ['', 'C'],
      'a clean file with no final newline': ['Class A\n    Sub M()\n        F()\n    End Sub\nEnd Class', 'C'],
    };
    for (const [shape, [text, tree]] of Object.entries(ENDS)) {
      it(`file end: ${shape}`, () => {
        assertVbParity('src/End.vb', text, tree);
      });
    }

    it('the parse warning of a file with no symbol is the reference\'s; an import is a symbol', () => {
      const result = assertVbParity('src/OnlyErrors.vb', '$$$ ( ( (\n');
      expect(result.errors).toEqual([
        {
          message: 'src/OnlyErrors.vb: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
      expect(assertVbParity('src/ImportOnly.vb', 'Imports System\n$$$ ( ( (\n').errors).toEqual([]);
    });

    // Section 3 pinned that this text deferred while VB.NET was on Defer: now it is read at parity,
    // and the same text with a character outside ASCII still defers.
    it('the damaged snippet section 3 pinned as deferring: read at parity; outside ASCII it defers', () => {
      const broken = damaged(SNIPPETS.vbnet!, false).find((t) => kernel.debugTree('vbnet', preParsed(t), 'utf8', BUDGET_MS).startsWith('E'));
      expect(broken, 'a damaged text with an error').toBeDefined();
      assertVbParity('src/Damaged.vb', broken!);
      expect(() => kernel.extractFile('src/DamagedWide.vb', preParsed(`${broken!}é\n`), 'vbnet', BUDGET_MS)).toThrow(/^defer: parse tree contains errors/);
    });

    it('nothing is read or called through an empty receiver path', () => {
      for (const shape of ['a member read through empty parentheses', 'a member read two links past empty parentheses',
        'a member written through empty parentheses', 'a With block over empty parentheses',
        'a With block nested in one over empty parentheses', 'a With block over a member of empty parentheses',
        'an initializer member set from empty parentheses']) {
        const result = assertVbParity('src/EmptyReceiver.vb', SHAPES[shape]!);
        const names = result.unresolvedReferences.map((r) => r.referenceName);
        expect(names.filter((n) => n.startsWith('.')), `${shape}: no path starts with an empty receiver`).toEqual([]);
      }
    });

    it('a broken file outside ASCII defers, a clean one does not', () => {
      const wide = read('broken-wide.vb');
      for (const source of [wide, crlf(wide)]) {
        expect(kernel.debugTree('vbnet', preParsed(source), 'utf8', BUDGET_MS).startsWith('E')).toBe(true);
        expect(() => kernel.extractFile('src/BrokenWide.vb', preParsed(source), 'vbnet', BUDGET_MS)).toThrow(
          /^defer: parse tree contains errors/
        );
      }
      // The same text repaired: clean, outside ASCII, read by the kernel, at parity. The pattern
      // holds no line end, so a CRLF checkout (Windows) is repaired too, and a pattern that
      // matches nothing fails here by name.
      const clean = wide.replace('Messen("ü😀"', 'Messen("ü😀")');
      expect(clean).not.toBe(wide);
      expect(kernel.debugTree('vbnet', preParsed(clean), 'utf8', BUDGET_MS).startsWith('C')).toBe(true);
      assertVbParity('src/CleanWide.vb', clean, 'C', 4);
      assertVbParity('src/CleanWideCrlf.vb', crlf(clean), 'C', 4);
    });
  });

  describe('2x. Terraform reads its all-ASCII trees with errors natively', () => {
    /** Every field and every nested value (an edge's metadata too), keys sorted, row order kept. */
    const full = (result: ExtractionResult) => {
      const norm = (v: unknown): unknown =>
        Array.isArray(v) ? v.map(norm)
          : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm((v as Record<string, unknown>)[k])]))
          : v;
      const rows = (list: object[]) => list.map((o) => {
        const { updatedAt: _u, ...rest } = o as Record<string, unknown>;
        return JSON.stringify(norm(rest));
      });
      return { nodes: rows(result.nodes), edges: rows(result.edges), refs: rows(result.unresolvedReferences), errors: rows(result.errors) };
    };

    /** Kernel against reference, full objects in emission order, errors included. */
    function assertTfParity(filePath: string, source: string, tree: 'E' | 'C' = 'E', minNodes = 1): ExtractionResult {
      delete process.env.CODEGRAPH_KERNEL_LANGS;
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('terraform', source, 'utf8', BUDGET_MS)[0], `${filePath}: the tree's state`).toBe(tree);
      const viaKernel = tryKernelExtract(filePath, source, 'terraform');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'terraform');
      delete process.env.CODEGRAPH_KERNEL;

      const k = full(viaKernel!);
      const w = full(viaWasm);
      expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
      expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
      expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
      expect(k.errors, `${filePath}: errors`).toEqual(w.errors);
      expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
      return viaKernel!;
    }
    const read = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
    const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');

    it('Terraform is on policy Ascii', () => {
      expect(kernel.debugErrorTreePolicy('terraform')).toBe('ascii');
    });

    it('broken-shapes.tf, LF and CRLF', () => {
      const text = read('broken-shapes.tf');
      for (const [file, source] of [['infra/broken-shapes.tf', text], ['infra/crlf-broken-shapes.tf', crlf(text)]] as const) {
        const result = assertTfParity(file, source, 'E', 10);
        // Every region of the hook survives its error.
        const names = result.nodes.map((n) => `${n.kind}:${n.name}`);
        for (const want of ['variable:region', 'namespace:aws.east', 'class:aws_s3_bucket.logs', 'class:aws_ami.ubuntu', 'module:vpc',
          'constant:name', 'variable:vpc_id', 'class:aws_instance.web']) {
          expect(names, `${file}: ${want}`).toContain(want);
        }
        const refs = result.unresolvedReferences.map((r) => r.referenceName);
        for (const want of ['provider.aws.east', 'module.vpc:file', 'module.vpc:var.cidr', 'var.region']) {
          expect(refs, `${file}: ${want}`).toContain(want);
        }
      }
    });

    // One text per shape a tree with an error reaches (kernel-error-trees.md, Terraform's table).
    const SHAPES: Record<string, string> = {
      'nothing but an error (no symbol: the parse warning)': '= = =\n',
      'a broken block of an unknown type only': 'thing {\n  a = \n',
      'a block whose type is a string': '"resource" "a" "b" {\n  x = var.y\n}\nvariable "v" {}\n',
      'a resource whose second label never closes': 'resource "aws_x" "y {\n  a = var.b\n}\nvariable "v" {}\n',
      'labels that are an interpolation and a directive only': 'resource "${var.t}" "x" {\n  a = 1\n  b = \n}\nresource "%{ if x }y%{ endif }" "n" {\n  a = var.b\n  c =\n}\n',
      'an error between the labels ends the label run': 'resource "a" $ "b" {\n  x = var.y\n}\nvariable "v" {}\n',
      'a block without its closing brace': 'variable "ok" {}\nresource "a" "b" {\n  x = var.y\n',
      'a block without its opening brace': 'resource "a" "b"\n  x = var.y\n}\nvariable "v" {}\n',
      'an attribute without a value, a value without a name, two equals': 'resource "a" "b" {\n  x =\n  = var.z\n  y = = var.w\n  z = var.q\n}\n',
      'reference chains cut at a dot and after the head': 'locals {\n  a = aws_x.y.\n  b = var.\n  c = module.m.outputs.\n  d = data.t.\n  e = var.c\n}\n',
      'a reference chain whose head is missing': 'locals {\n  a = .foo.bar\n  b = var.c\n}\n',
      'an index that never closes, a splat cut': 'locals {\n  a = var.x[0\n  b = aws_x.y[*].\n  c = var.c\n}\n',
      'a template that never closes': 'locals {\n  a = "${var.x"\n  b = var.y\n}\n',
      'a directive without its end': 'locals {\n  a = "%{ if var.x }yes"\n  b = var.y\n}\n',
      'a heredoc that never ends': 'locals {\n  a = <<EOT\n  ${var.x}\n  b = var.y\n}\n',
      'a for expression cut in half among locals': 'locals {\n  a = 1\n  b = [for s in var.list : s.id\n  c = var.z\n}\n',
      'a function call and a conditional cut among locals': 'locals {\n  a = merge(var.x,\n  b = var.y ? \n  c = var.z\n}\n',
      // `if (sel)`: a selection whose head is a zero-width MISSING identifier is the empty string, no reference.
      'a provider selection that is the empty string': 'resource "a" "b" {\n  provider = .:\n  y = var.z\n}\n',
      'a provider selection that is the empty string, in parentheses': 'data "a" "b" {\n  provider = ()\n  y = var.z\n}\n',
      'a providers map value that is the empty string': 'module "m" {\n  source = "./m"\n  providers = {\n    aws = ()\n    aws.b = aws.c\n  }\n}\n',
      'provider = aws. and a provider with no value':'resource "a" "b" {\n  provider = aws.\n  x = var.y\n}\nresource "a" "c" {\n  provider =\n  x = 1\n}\n',
      'a providers map with an empty value': 'module "m" {\n  source = "./m"\n  providers = {\n    aws = \n    aws.dns = aws.east\n  }\n}\n',
      'a module source that is no string literal, inputs around an error': 'module "m" {\n  source = var.x\n  a = var.b\n  $$\n  c = local.d\n}\n',
      'a provider alias with no value': 'provider "aws" {\n  alias = \n  region = var.r\n}\n',
      'an ERROR in an object and in a tuple': 'locals {\n  a = { x = var.y, $, z = var.w }\n  b = [var.x, $, var.y]\n}\n',
      'a moved block and an assert, broken': 'moved {\n  from = module.a.aws_x.b\n  to = \n}\ncheck "c" {\n  assert {\n    condition = var.x ==\n  }\n}\n',
      'CR line ends': 'variable "a" {\r  x = \r}\rvariable "b" {}\r',
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertTfParity('infra/shape.tf', text);
        assertTfParity('infra/shape-crlf.tf', crlf(text));
      });
    }

    // A variable-definitions file: each top attribute is a `var.` reference from the file, an
    // attribute inside an ERROR is not one.
    const TFVARS: Record<string, string> = {
      'top attributes around an error': 'region = "us"\nbad = \nzone = var.x\n$$\nlast = 1\n',
      'a top attribute inside an ERROR': '((region = 1\nzone = 2\n',
    };
    for (const [shape, text] of Object.entries(TFVARS)) {
      it(`tfvars shape: ${shape}`, () => {
        assertTfParity('envs/shape.tfvars', text);
        assertTfParity('envs/shape-crlf.tfvars', crlf(text));
      });
    }

    it('a provider selection that is the empty string is no reference (pinned on the kernel arm)', () => {
      for (const shape of ['a provider selection that is the empty string', 'a provider selection that is the empty string, in parentheses', 'a providers map value that is the empty string']) {
        const result = assertTfParity('infra/selection.tf', SHAPES[shape]!);
        const names = result.unresolvedReferences.map((r) => r.referenceName);
        expect(names, shape).not.toContain('provider.');
        if (shape.includes('map')) expect(names, shape).toContain('provider.aws.c');
      }
    });

    it('the parse warning of a file with no symbol is the reference\'s', () => {
      const result = assertTfParity('infra/only_errors.tf', '= = =\n');
      expect(result.errors).toEqual([
        {
          message: 'infra/only_errors.tf: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
      expect(assertTfParity('infra/one_symbol.tf', 'variable "v" {}\n= = =\n').errors).toEqual([]);
    });

    it('a broken file outside ASCII defers, a clean one does not', () => {
      const wide = read('broken-wide.tf');
      for (const source of [wide, crlf(wide)]) {
        expect(kernel.debugTree('terraform', source, 'utf8', BUDGET_MS).startsWith('E')).toBe(true);
        expect(() => kernel.extractFile('infra/broken-wide.tf', source, 'terraform', BUDGET_MS)).toThrow(
          /^defer: parse tree contains errors/
        );
      }
      // The same text repaired: clean, outside ASCII, read by the kernel, at parity. The pattern
      // holds no line end, so a CRLF checkout (Windows) is repaired too, and a pattern that
      // matches nothing fails here by name.
      const clean = wide.replace('"hallo-ü😀" ]', '"hallo-ü😀"');
      expect(clean).not.toBe(wide);
      expect(kernel.debugTree('terraform', clean, 'utf8', BUDGET_MS).startsWith('C')).toBe(true);
      assertTfParity('infra/clean-wide.tf', clean, 'C', 4);
      assertTfParity('infra/clean-wide-crlf.tf', crlf(clean), 'C', 4);
    });
  });

  describe('2y. GDScript reads its trees with errors natively', () => {
    /** Kernel against reference, full objects in emission order, errors included. */
    function assertGdParity(filePath: string, source: string, minNodes = 1): ExtractionResult {
      process.env.CODEGRAPH_KERNEL_LANGS = 'gdscript';
      delete process.env.CODEGRAPH_KERNEL;
      expect(kernel.debugTree('gdscript', source, 'utf8', BUDGET_MS)[0], `${filePath}: a tree with an error`).toBe('E');
      const viaKernel = tryKernelExtract(filePath, source, 'gdscript');
      expect(viaKernel, `${filePath}: the kernel extracts it, no deferral`).not.toBeNull();

      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source, 'gdscript');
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
    const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');

    // One shape per text (kernel-error-trees.md, GDScript's table).
    const SHAPES: Record<string, string> = {
      'extends with nothing after it, a function whose parameters never close': 'extends\nfunc (:\n\tg()\n',
      'a class without a name': 'class :\n\tfunc f():\n\t\th()\n',
      'a function and a class without names in a body': 'func f():\n\tfunc ():\n\t\tg()\n\tclass :\n\t\tvar x = \n',
      'an enum, a preload and a load that never close': 'enum {A, B\nvar x = preload(\nconst Y = load("res://a.gd"\n',
      'a signal, accessors and a return type that are missing': 'signal s(\nvar hp: int = 3: set = , get = \nfunc g() -> :\n\ts.emit(\n',
      'annotations without a declaration, a node path without a name': '@export\nvar\n@onready var l = $\nfunc f(\n\t$A/B.connect(_on, \n',
      'class_name with nothing, a quoted extends cut short, a super call that never closes': 'class_name\nextends "res://x.gd".\nfunc f():\n\tsuper(\n\tself.call_deferred(\n',
      'a for loop without a collection, a constructor that never closes': 'func f():\n\tfor x in :\n\t\tx.fire()\n\tvar b = Bullet.new(\n\tb.fire()\n',
      'a function and a class nested in a match arm, then a call that never closes': 'func f():\n\tmatch x:\n\t\t1:\n\t\t\tfunc g(): pass\n\t\t\tclass C: extends Node\n\th(\n',
      'an annotation without a name, a doc before a broken annotation': '@rpc\n@\nfunc f():\n\tpass\n## doc\n@tool(\nclass X:\n\tpass\n',
      'characters outside ASCII beside an error': 'var é = "😀" (\nfunc 😀():\n\tg()\n',
      'nothing but an error': ')))((( func\n',
    };
    for (const [shape, text] of Object.entries(SHAPES)) {
      it(`shape: ${shape}`, () => {
        assertGdParity('game/shape.gd', text);
        assertGdParity('game/shape-crlf.gd', crlf(text));
      });
    }

    it("the parse warning of a file with no symbol is the reference's; the script's class is a symbol", () => {
      // The script's class is named by the file: only a path that names it
      // with nothing (`/`) leaves a broken file without a symbol.
      const result = assertGdParity('/', ')))((( func\n');
      expect(result.errors).toEqual([
        {
          message: '/: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph',
          severity: 'warning',
          code: 'parse_error',
        },
      ]);
      expect(assertGdParity('game/only-errors.gd', ')))((( func\n').errors).toEqual([]);
    });
  });

  describe('3. policy Defer, set on this thread for each language in turn, defers a broken file', () => {
    /** The policy each language id ships with (tree::policy_for). */
    const shipped: Record<string, string> = { python: 'all', java: 'all', go: 'all', c: 'all', cpp: 'ascii', objc: 'all', pascal: 'all', solidity: 'all', nix: 'all', cobol: 'all', erlang: 'all', rust: 'ascii', cfscript: 'all', cfquery: 'all', typescript: 'ascii', tsx: 'ascii', javascript: 'ascii', jsx: 'ascii', arkts: 'ascii', php: 'ascii', csharp: 'ascii', ruby: 'ascii', swift: 'ascii', kotlin: 'ascii', scala: 'ascii', dart: 'ascii', r: 'ascii', lua: 'ascii', luau: 'ascii', vbnet: 'ascii', terraform: 'ascii', gdscript: 'all' };

    // No language ships on Defer, but the path is live: it is where a language added later
    // starts (the table's last arm), and the same `defer:` return is what policy Ascii gives a
    // text outside ASCII. So each language is put on Defer here through the test-support
    // override. The override is a thread-local of the kernel (tree.rs, OVERRIDES), and
    // extractFile is a synchronous call that walks on the calling thread: the set, every
    // extraction below and the clear all run on this test's own thread, so the override
    // reaches exactly this test's extractions and no other test file's worker. The routing
    // variables each test sets are put back too, so no later test sees them.
    let routingEnv: Record<string, string | undefined> = {};
    beforeEach(() => {
      routingEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    });
    afterEach(() => {
      for (const language of Object.keys(SNIPPETS)) kernel.debugSetErrorTreePolicy(language);
      for (const k of ENV_KEYS) {
        if (routingEnv[k] === undefined) delete process.env[k];
        else process.env[k] = routingEnv[k];
      }
    });

    for (const language of Object.keys(SNIPPETS)) {
      it(language, () => {
        expect(kernel.debugSetErrorTreePolicy(language, 'defer'), language).toBe('defer');
        const broken = damaged(SNIPPETS[language]!, false).find((t) =>
          kernel.debugTree(language, t, 'utf8', BUDGET_MS).startsWith('E')
        );
        expect(broken, `${language}: a damaged text with an error`).toBeDefined();
        expect(() => kernel.extractFile(`x.${language}`, broken!, language, BUDGET_MS)).toThrow(/defer:/);
        // The clean text extracts.
        expect(() => kernel.extractFile(`x.${language}`, SNIPPETS[language]!, language, BUDGET_MS)).not.toThrow();

        // The route the engine takes: tryKernelExtract turns the `defer:` into null (and
        // remembers the deferred file), and a caller then gets the reference's result.
        const filePath = `defer/broken.${language}`;
        process.env.CODEGRAPH_KERNEL_LANGS = language;
        delete process.env.CODEGRAPH_KERNEL;
        expect(kernelRoutes(language as Language), `${language}: routed to the kernel`).toBe(true);
        expect(takeDeferredPreParse(filePath, broken!, language as Language), `${language}: not deferred before`).toBeNull();
        expect(tryKernelExtract(filePath, broken!, language as Language), `${language}: the kernel defers it`).toBeNull();
        expect(kernelDeferred(filePath, broken!, language as Language), `${language}: the null is a deferral`).toBe(true);
        // The memo holds the hoisted text for the fallback, or none where the
        // kernel applied the language's preParse itself (the fallback applies it).
        if (kernelAppliesPreParse(language)) {
          expect(takeDeferredPreParse(filePath, broken!, language as Language), `${language}: no hoisted text`).toBeNull();
        } else {
          expect(takeDeferredPreParse(filePath, broken!, language as Language), `${language}: the null is a deferral`).not.toBeNull();
        }
        const viaRoute = canon(extractFromSource(filePath, broken!, language as Language));
        process.env.CODEGRAPH_KERNEL = '0';
        const viaWasm = canon(extractFromSource(filePath, broken!, language as Language));
        delete process.env.CODEGRAPH_KERNEL;
        expect(viaWasm.nodes.length, `${language}: the reference extracts it`).toBeGreaterThan(0);
        expect(viaRoute.nodes, `${language}: nodes`).toEqual(viaWasm.nodes);
        expect(viaRoute.edges, `${language}: edges`).toEqual(viaWasm.edges);
        expect(viaRoute.refs, `${language}: refs`).toEqual(viaWasm.refs);
        expect(viaRoute.errors, `${language}: errors`).toEqual(viaWasm.errors);

        // Cleared: the shipped policy again.
        expect(kernel.debugSetErrorTreePolicy(language), language).toBe(shipped[language]);
      });
    }

    it('no language ships on Defer, and an id the table does not know is on Defer', () => {
      const policies = Object.fromEntries(Object.keys(SNIPPETS).map((l) => [l, kernel.debugErrorTreePolicy(l)]));
      for (const [language, policy] of Object.entries(policies)) {
        expect(policy, language).toBe(shipped[language] ?? 'defer');
        expect(policy, `${language}: ships on Defer`).not.toBe('defer');
      }
      // The table's last arm: the safe start of a language added later.
      expect(kernel.debugErrorTreePolicy('no-such-language')).toBe('defer');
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

      // Java, which ships on All, walks its ASCII error trees under Ascii and defers one outside ASCII.
      expect(kernel.debugSetErrorTreePolicy('java', 'ascii')).toBe('ascii');
      expect(() => kernel.extractFile('A.java', 'class A {\n  void f( {\n  }\n}\n', 'java', BUDGET_MS)).not.toThrow();
      expect(() => kernel.extractFile('A.java', 'class A {\n  void f( { "é" }\n}\n', 'java', BUDGET_MS)).toThrow(/defer:/);

      // Cleared: the shipped policies again.
      expect(kernel.debugSetErrorTreePolicy('java')).toBe('all');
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

  describe('6. which parse comes first under policy All', () => {
    /** The first parse each language on policy All ships with (tree::first_parse_for). */
    const SHIPPED_FIRST: Record<string, string> = { python: 'utf16', java: 'utf16', go: 'utf16', c: 'utf16', objc: 'utf16', pascal: 'utf16', solidity: 'utf8', nix: 'utf8', cobol: 'utf8', erlang: 'utf8', cfscript: 'utf8', cfquery: 'utf8', gdscript: 'utf8' };
    /**
     * A clean text per language outside ASCII: letters, an astral character,
     * a line of CJK before a call. Under UTF-16 only such a clean file is
     * walked through the offset-translating wrapper, which until then only a
     * broken file was.
     */
    const CLEAN_WIDE: Array<[string, string, string]> = [
      ['python', 'pkg/wide.py',
        "# 漢字のコメント、中文注释\ndef grüße(名前='é😀'):\n    \"\"\"Dökümantasyon 😀.\"\"\"\n    # 这是一行中文\n    return helper(名前).run()\n\n\nclass Café:\n    def méthode(self):\n        x = 'ü😀'\n        # 日本語の行\n        return grüße(x)\n"],
      ['java', 'src/Café.java',
        'package app;\n// 漢字のコメント\nclass Café {\n  String grüße(String 名前) {\n    String s = "é😀";\n    // 这是一行中文\n    return helper(s).run();\n  }\n  void méthode() { grüße("ü😀"); }\n}\n'],
      ['go', 'app/wide.go',
        'package app\n\n// 漢字のコメント\nfunc Grüße(名前 string) string {\n\ts := "é😀"\n\t// 这是一行中文\n\treturn helper(s).Run()\n}\n\ntype Café struct{ Ñ int }\n\nfunc (c *Café) Méthode() { Grüße("ü😀") }\n'],
      ['c', 'src/wide.c',
        '/* 漢字のコメント */\nstatic const char *s = "é😀";\nint grusse(int a) {\n  /* 这是一行中文 */\n  return helper(a, "ü😀");\n}\nstruct Cafe { int x; };\nint run(void) { return grusse(1); }\n'],
      ['objc', 'src/Wide.m',
        '// 漢字のコメント\n@interface Cafe : NSObject\n- (NSString *)gruesse:(int)a;\n@end\n\n@implementation Cafe\n- (NSString *)gruesse:(int)a {\n  NSString *s = @"é😀";\n  // 这是一行中文\n  [self helper:s];\n  return [s uppercaseString];\n}\n@end\n'],
      ['pascal', 'src/Wide.pas',
        "unit Wide;\ninterface\nfunction Gruesse(A: string): string;\nimplementation\n{ 漢字のコメント }\nfunction Gruesse(A: string): string;\nbegin\n  // 这是一行中文\n  Result := Helper(A + 'é😀');\nend;\nend.\n"],
    ];
    const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');
    const preParsed = (language: string, filePath: string, s: string): string =>
      EXTRACTORS[language as Language]?.preParse?.(s, filePath) ?? s;

    afterEach(() => {
      for (const language of Object.keys(SHIPPED_FIRST)) kernel.debugSetFirstParse(language);
    });

    it('each language on All ships with its first parse; every other language parses UTF-8 first', () => {
      for (const language of Object.keys(SNIPPETS)) {
        const all = kernel.debugErrorTreePolicy(language) === 'all';
        expect(all, language).toBe(language in SHIPPED_FIRST);
        expect(kernel.debugFirstParse(language), language).toBe(SHIPPED_FIRST[language] ?? 'utf8');
      }
    });

    it('is set on this thread only, and cleared back to the shipped one', () => {
      expect(kernel.debugSetFirstParse('python', 'utf16')).toBe('utf16');
      expect(kernel.debugFirstParse('python')).toBe('utf16');
      expect(kernel.debugSetFirstParse('python', 'utf8')).toBe('utf8');
      expect(kernel.debugSetFirstParse('python')).toBe(SHIPPED_FIRST.python);
      expect(() => kernel.debugSetFirstParse('python', 'utf32')).toThrow(/unknown first parse/);
    });

    for (const [language, filePath, text] of CLEAN_WIDE) {
      it(`${language}: a clean text outside ASCII, and a broken one, equal the reference in both modes, LF and CRLF`, () => {
        const broken = text.replace('\n', '\n$ ( é😀\n');
        for (const [source, tree] of [[text, 'C'], [crlf(text), 'C'], [broken, 'E']] as const) {
          expect(kernel.debugTree(language, preParsed(language, filePath, source), 'utf8', BUDGET_MS)[0], `${language}: the tree's state`).toBe(tree);
          process.env.CODEGRAPH_KERNEL = '0';
          const viaWasm = canon(extractFromSource(filePath, source, language as Language));
          delete process.env.CODEGRAPH_KERNEL;
          process.env.CODEGRAPH_KERNEL_LANGS = language;
          expect(viaWasm.nodes.length, language).toBeGreaterThan(1);
          for (const first of ['utf8', 'utf16']) {
            expect(kernel.debugSetFirstParse(language, first)).toBe(first);
            const viaKernel = tryKernelExtract(filePath, source, language as Language);
            expect(viaKernel, `${language} ${first}: the kernel extracts it, no deferral`).not.toBeNull();
            const k = canon(viaKernel!);
            expect(k.nodes, `${language} ${first}: nodes`).toEqual(viaWasm.nodes);
            expect(k.edges, `${language} ${first}: edges`).toEqual(viaWasm.edges);
            expect(k.refs, `${language} ${first}: refs`).toEqual(viaWasm.refs);
            expect(k.errors, `${language} ${first}: errors`).toEqual(viaWasm.errors);
          }
          kernel.debugSetFirstParse(language);
        }
      });
    }

    // CFScript and CFQuery are compared part by part (the engine reads a CFML file in parts):
    // the reference on the same part, TreeSitterExtractor as extractWithGrammar runs it.
    const CF_WIDE: Array<[string, string, string]> = [
      ['cfscript', 'src/Wide.cfc',
        '// 漢字のコメント\ncomponent extends="bäse.Sérvice" {\n  /** Dökümantasyon 😀 */\n  function grüße( 名前 ) {\n    var s = "é😀";\n    // 这是一行中文\n    return helper( 名前 ).run();\n  }\n  function méthode() { variables.sérvice.save( "ü😀" ); }\n}\n'],
      ['cfquery', 'src/wide.cfm', 'SELECT ñame, 漢 FROM t\n-- 这是一行中文\nWHERE x = #fünc( "é😀" )# AND y = #a.b()#\n'],
    ];
    for (const [language, filePath, text] of CF_WIDE) {
      it(`${language}: a clean part outside ASCII, and a broken one, equal the reference in both modes, LF and CRLF`, () => {
        const broken = text.replace('\n', '\n$ ( é😀 #\n');
        for (const [source, tree] of [[text, 'C'], [crlf(text), 'C'], [broken, 'E']] as const) {
          expect(kernel.debugTree(language, source, 'utf8', BUDGET_MS)[0], `${language}: the tree's state`).toBe(tree);
          const viaWasm = canon(new TreeSitterExtractor(filePath, source, language as Language).extract());
          process.env.CODEGRAPH_KERNEL_LANGS = 'cfscript,cfquery';
          delete process.env.CODEGRAPH_KERNEL;
          for (const first of ['utf8', 'utf16']) {
            expect(kernel.debugSetFirstParse(language, first)).toBe(first);
            const viaKernel = tryKernelExtract(filePath, source, language as Language);
            expect(viaKernel, `${language} ${first}: the kernel extracts it, no deferral`).not.toBeNull();
            expect(canon(viaKernel!), `${language} ${first}`).toEqual(viaWasm);
          }
          kernel.debugSetFirstParse(language);
        }
      });
    }
  });
});
