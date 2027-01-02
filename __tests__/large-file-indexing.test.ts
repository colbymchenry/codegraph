/**
 * A large source file indexes in about the time its size asks for.
 *
 * It did not. Work was done for each symbol, or for each reference, that went
 * through the whole file, or through everything before it, so the time grew
 * with the square of the file: a Python file of plain functions took 3 seconds
 * at a third of a megabyte and 27 at nine tenths, a Ruby one twice that, a
 * table of rows that each call a helper 37 seconds at a third of a megabyte,
 * and one string of hex 30 KB long a second, which is eighteen minutes for a
 * megabyte of it. Past about a megabyte a file was given the 180 seconds a
 * file is allowed and then given up on, with no symbols.
 *
 * Each case here is a shape real large files take, at a size where the square
 * was minutes. They pin two things: that the file is indexed in seconds, and
 * that what the faster paths decide is what the slow ones decided — a
 * decorator belongs to the declaration under it, a Ruby method is as visible
 * as the last `private` above it says, a call is the local's once the function
 * has declared the name and the module's before, a column counts UTF-16 units.
 *
 * The time allowed is generous, for a loaded machine: every case takes a
 * second or two, and took from one minute to never.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Node as SyntaxNode, TreeCursor } from 'web-tree-sitter';
import CodeGraph from '../src/index';
import { LONGEST_NAME_RUN, MAX_SOURCE_FILE_SIZE_BYTES, withoutLongRuns } from '../src/file-limits';
import { cExtractor, cppExtractor } from '../src/extraction/languages/c-cpp';
import { getParser, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { tryKernelExtract } from '../src/extraction/kernel';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';
import { cobolExtractor } from '../src/extraction/languages/cobol';
import type { Node } from '../src/types';

vi.setConfig({ testTimeout: 240_000, hookTimeout: 60_000 });

/** What a case may take. Each took from a minute to never. */
const ALLOWED_MS = 60_000;

const MB = 1024 * 1024;

/** `unit(i)` repeated until the text is `bytes` long, between a head and a tail. */
function fill(bytes: number, unit: (i: number) => string, head = '', tail = ''): { text: string; count: number } {
  const parts = [head];
  let length = head.length + tail.length;
  let count = 0;
  for (; length < bytes; count++) {
    const part = unit(count);
    parts.push(part);
    length += part.length;
  }
  parts.push(tail);
  return { text: parts.join(''), count };
}

describe('a large file indexes in the time its size asks for', () => {
  let dir: string;
  let cg: CodeGraph | null = null;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-large-file-'));
  });

  afterEach(() => {
    cg?.close();
    cg = null;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Writes the files, indexes them, and returns how long indexing took. */
  async function index(files: Record<string, string>): Promise<number> {
    for (const [file, content] of Object.entries(files)) {
      const full = path.join(dir, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    cg = await CodeGraph.init(dir);
    const started = Date.now();
    await cg.indexAll();
    return Date.now() - started;
  }

  const inFile = (file: string, kind?: Node['kind']): Node[] =>
    cg!.getNodesInFile(file).filter((n) => n.kind !== 'file' && (!kind || n.kind === kind));
  const named = (file: string, name: string): Node => {
    const found = cg!.getNodesInFile(file).filter((n) => n.name === name);
    expect(found.map((n) => n.kind), `${name} in ${file}`).toHaveLength(1);
    return found[0]!;
  };
  const callersOf = (node: Node): string[] => cg!.getCallers(node.id).map((c) => c.node.name).sort();

  it('is no longer held to one megabyte', () => {
    expect(MAX_SOURCE_FILE_SIZE_BYTES).toBeGreaterThanOrEqual(4 * MB);
  });

  it('a Python file of decorated functions: each decorator on the function under it', async () => {
    const { text, count } = fill(1.2 * MB, (i) => `@cached\ndef thing${i}(name):\n    return name + "${i}"\n\n`, 'def cached(f):\n    return f\n\n');
    expect(await index({ 'src/big.py': text })).toBeLessThan(ALLOWED_MS);
    expect(inFile('src/big.py', 'function')).toHaveLength(count + 1);
    const decorated = cg!.getIncomingEdges(named('src/big.py', 'cached').id).filter((e) => e.kind === 'decorates');
    expect(decorated).toHaveLength(count);
    // The one under the last decorator, and no other.
    const last = named('src/big.py', `thing${count - 1}`);
    expect(cg!.getOutgoingEdges(last.id).filter((e) => e.kind === 'decorates')).toHaveLength(1);
  });

  it('a Python file of classes, each on a base of its own name: what the file binds is read once', async () => {
    // Every third base is bound to something else, the rest nowhere in the file.
    const { text, count } = fill(0.6 * MB, (i) => `${i % 3 ? '' : `Base${i} = make(${i})\n`}class Kid${i}(Base${i}):\n    def run(self):\n        return ${i}\n\n`);
    const bases = Array.from({ length: count }, (_, i) => `class Base${i}:\n    pass\n`).join('\n');
    expect(await index({ 'big.py': text, 'bases.py': bases })).toBeLessThan(ALLOWED_MS);
    const parents = (i: number) => cg!.getOutgoingEdges(named('big.py', `Kid${i}`).id).filter((e) => e.kind === 'extends').map((e) => cg!.getNode(e.target)!.name);
    const last = count - 1 - ((count - 1) % 3);
    expect(parents(last)).toEqual([]);
    expect(parents(last - 1)).toEqual([`Base${last - 1}`]);
  });

  it('a Python table of rows, one statement: a lambda or a comprehension binds its own name on the row it is on', async () => {
    const rows = fill(0.6 * MB, (i) => `    ("name${i}", ${i}, helper(${i})),\n`).text;
    const text = [
      'from pkg import tool as other',
      '',
      'def helper(x):',
      '    return x',
      '',
      'ROWS = [',
      rows.trimEnd(),
      // The lambda's own parameter, to the comma that ends its body; the module after it.
      '    (lambda other: other.in_lambda(), other.after_lambda()),',
      // The comprehension's own target, inside its brackets; the module outside them.
      '    [other.in_loop() for other in range(3)],',
      '    other.plain(),',
      ']',
      '',
    ].join('\n');
    const tool = ['in_lambda', 'after_lambda', 'in_loop', 'plain'].map((n) => `def ${n}():\n    return 1\n`).join('\n');
    expect(await index({ 'src/big.py': text, 'pkg/__init__.py': '', 'pkg/tool.py': tool })).toBeLessThan(ALLOWED_MS);
    expect(cg!.getCallers(named('src/big.py', 'helper').id).length).toBeGreaterThan(0);
    expect(cg!.getCallers(named('pkg/tool.py', 'plain').id)).toHaveLength(1);
    expect(cg!.getCallers(named('pkg/tool.py', 'after_lambda').id)).toHaveLength(1);
    expect(cg!.getCallers(named('pkg/tool.py', 'in_lambda').id)).toHaveLength(0);
    expect(cg!.getCallers(named('pkg/tool.py', 'in_loop').id)).toHaveLength(0);
  });

  it('a Ruby class of methods: each as visible as the last visibility call above it says', async () => {
    const methods = (from: number, bytes: number) => fill(bytes, (i) => `  def thing${from + i}(name)\n    name.to_s + "${i}"\n  end\n\n`);
    const open = methods(0, 0.4 * MB);
    const hidden = methods(open.count, 0.4 * MB);
    const guarded = methods(open.count + hidden.count, 0.4 * MB);
    // Read from a call with arguments; the bare word alone is not one, and never was.
    const text = `class Big\n${open.text}  private :thing0\n\n${hidden.text}  protected :thing0\n\n${guarded.text}  public :thing0\n\n  def last(name)\n    name\n  end\nend\n`;
    expect(await index({ 'src/big.rb': text })).toBeLessThan(ALLOWED_MS);
    const total = open.count + hidden.count + guarded.count;
    expect(inFile('src/big.rb', 'method')).toHaveLength(total + 1);
    const visibility = (i: number) => named('src/big.rb', `thing${i}`).visibility;
    expect([visibility(0), visibility(open.count - 1)]).toEqual(['public', 'public']);
    expect([visibility(open.count), visibility(open.count + hidden.count - 1)]).toEqual(['private', 'private']);
    expect([visibility(open.count + hidden.count), visibility(total - 1)]).toEqual(['protected', 'protected']);
    expect(named('src/big.rb', 'last').visibility).toBe('public');
  });

  it('a C++ file of free functions and a class with sections', async () => {
    const { text, count } = fill(1.2 * MB, (i) => `int thing${i}(int name) {\n  return name + ${i};\n}\n\n`,
      'class Box {\n  int unmarked() { return 1; }\nprivate:\n  int hidden() { return 2; }\npublic:\n  int open() { return 3; }\n};\n\n');
    expect(await index({ 'src/big.cpp': text })).toBeLessThan(ALLOWED_MS);
    expect(inFile('src/big.cpp', 'function')).toHaveLength(count);
    // The class's first specifier decides for all of its members, as it did.
    expect(['unmarked', 'hidden', 'open'].map((n) => named('src/big.cpp', n).visibility)).toEqual(['private', 'private', 'private']);
  });

  it('a C++ file of macro invocations, one a line: the method each defines, and the attribute macros among and after them', async () => {
    // Each line's `)` starts a run of the macro lines after it, which C++'s pre-parse rewrite
    // read to the end of the file from every line: two and a half minutes at this size, four
    // and a half without the kernel. A macro inside one's arguments still starts a run of its own.
    const head = '#define ACCESSOR(CLASS, FIELD, TYPE) \\\n  inline TYPE CLASS::FIELD() const { return FIELD##_; }\nint helper() { return 1; }\nnamespace a {\n';
    const tail = '}\nvoid a::Klass0::tail() const LOCKS_EXCLUDED(mu_) { helper(); }\n';
    const { text, count } = fill(3.9 * MB, (i) => (i % 5000 === 7 ? `ENTRY(void g${i}() GUARD_${i};)\n` : `ACCESSOR(Klass${i % 100}, field${i}, int)\n`), head, tail);
    const guards = text.match(/GUARD_\d+/g)!.length;
    expect(guards).toBeGreaterThan(20);
    expect(await index({ 'src/big.cpp': text })).toBeLessThan(ALLOWED_MS);
    expect(inFile('src/big.cpp', 'method').filter((n) => /^field\d+$/.test(n.name))).toHaveLength(count - guards);
    expect(callersOf(named('src/big.cpp', 'helper'))).toEqual(['tail']);

    const started = Date.now();
    const rewritten = cppExtractor.preParse!(text, 'src/big.cpp');
    expect(Date.now() - started).toBeLessThan(ALLOWED_MS);
    expect(rewritten).toHaveLength(text.length);
    expect(rewritten.match(/GUARD_\d+|LOCKS_EXCLUDED/g)).toBeNull();
  });

  it('C and C++ files of macros alone on their lines: each blanked, and the declaration among them kept', async () => {
    // From each line, C++'s rewrite read every line after it, the run of macros that might
    // open a declaration, and the lone-macro rewrite of both looked back over every macro it
    // had blanked: ten seconds at a tenth of a megabyte in the kernel, minutes at a megabyte.
    const unit = (i: number) => (i % 15000 === 7 ? `FOO_X${i} v${i};\n` : i % 3 === 0 ? `PLAIN_${i}\r\n` : `PLAIN_${i}\n`);
    // Nothing declared after the last of them: a run that ends there opens no declaration.
    const cpp = fill(3.9 * MB, unit, 'int helper() { return 1; }\nint run() { return helper(); }\n');
    const c = fill(1.2 * MB, unit, 'int helper(void) { return 1; }\nint run(void) { return helper(); }\n');
    const declared = (text: string) => text.match(/FOO_X\d+/g)!.length;
    expect(declared(cpp.text)).toBeGreaterThan(20);
    expect(await index({ 'src/big.cpp': cpp.text, 'src/big.c': c.text })).toBeLessThan(ALLOWED_MS);
    // C++ reads each `FOO_X… v…;` as the variable it declares.
    expect(inFile('src/big.cpp', 'variable').filter((n) => /^v\d+$/.test(n.name))).toHaveLength(declared(cpp.text));
    for (const file of ['src/big.cpp', 'src/big.c']) expect(callersOf(named(file, 'helper')), file).toEqual(['run']);
    for (const [extractor, file, text] of [[cppExtractor, 'src/big.cpp', cpp.text], [cExtractor, 'src/big.c', c.text]] as const) {
      const started = Date.now();
      const rewritten = extractor.preParse!(text, file);
      expect(Date.now() - started, file).toBeLessThan(ALLOWED_MS);
      expect(rewritten, file).toHaveLength(text.length);
      expect(rewritten.match(/PLAIN_/g), file).toBeNull();
      expect(rewritten.match(/FOO_X\d+/g)!.length, file).toBe(declared(text));
    }
  });

  it('C functions with no written return type do bounded work looking for macro definitions', async () => {
    await loadGrammarsForLanguages(['c']);
    const count = 500;
    const source = Array.from({ length: count }, (_, i) => `f${i}(void) { return 0; }\n`).join('');
    const sibling = Object.getOwnPropertyDescriptor(SyntaxNode.prototype, 'previousNamedSibling')!;
    let visits = 0;
    Object.defineProperty(SyntaxNode.prototype, 'previousNamedSibling', {
      ...sibling,
      get(this: SyntaxNode) {
        const previous = sibling.get!.call(this);
        if (previous) visits++;
        return previous;
      },
    });
    try {
      const result = new TreeSitterExtractor('src/implicit.c', source, 'c').extract();
      expect(result.nodes.filter((node) => node.kind === 'function').map((node) => node.startLine))
        .toEqual(Array.from({ length: count }, (_, i) => i + 1));
      expect(visits).toBeLessThan(8 * count);
    } finally {
      Object.defineProperty(SyntaxNode.prototype, 'previousNamedSibling', sibling);
    }
  });

  it('C and C++ recover single-argument macros through the nearest visible definition', async () => {
    await loadGrammarsForLanguages(['c', 'cpp']);
    const fixture = [
      'Make(tooEarly) { return 0; }',
      '#define Make(name) int name(void)',
      'Make(first) { return 0; }',
      '#undef Other',
      'Make(afterOtherUndef) { return 0; }',
      '#undef Make',
      'Make(afterUndef) { return 0; }',
      '#define Make(name) int name(void)',
      '#define Make(name) int name ## suffix(void)',
      'Make(pasted) { return 0; }',
      '#define Make(name) int name(void)',
      'Make(redefined) { return 0; }',
      '#define Make replacement',
      'Make(objectLike) { return 0; }',
      '#define Make(name, unused) int name(void)',
      'Make(twoParameters) { return 0; }',
      '#define Make(name) int other(void)',
      'Make(wrongParameter) { return 0; }',
      '#define Make(name) typedef int name(void)',
      'Make(typedefName) { return 0; }',
      '#define Make(name) static \\',
      '  int name(void)',
      'Make(multiline) { return 0; }',
      'Make(int typedArgument) { return 0; }',
      '#if FIRST',
      'Make(inFirstBranch) { return 0; }',
      '#define Make(name) int name(void)',
      'Make(afterFirstBranchDefine) { return 0; }',
      '#elif OTHER',
      'Make(inElif) { return 0; }',
      '#define Make(name) int name(void)',
      'Make(afterElifDefine) { return 0; }',
      '#else',
      'Make(inElse) { return 0; }',
      '#define Make(name) int name(void)',
      'Make(afterElseDefine) { return 0; }',
      '#endif',
      'Make(afterBranch) { return 0; }',
      '#define Make(name) int name(void)',
      'Make(afterBranchDefine) { return 0; }',
      '',
    ];
    const recovered = new Set([
      'first', 'afterOtherUndef', 'redefined', 'multiline', 'inFirstBranch',
      'afterFirstBranchDefine', 'afterElifDefine', 'afterElseDefine', 'afterBranchDefine',
    ]);
    for (const language of ['c', 'cpp'] as const) {
      const file = `src/macros.${language}`;
      const expected = fixture.flatMap((line, i) => {
        const name = /^Make\(([^)]+)\)/.exec(line)?.[1];
        if (!name || (language === 'c' && name === 'int typedArgument')) return [];
        return [[i + 1, recovered.has(name) ? name : language === 'c' ? `(${name})` : 'Make']];
      });
      for (const ending of ['\n', '\r\n']) {
        const source = fixture.join(ending);
        const wasm = new TreeSitterExtractor(file, source, language).extract();
        const native = tryKernelExtract(file, source, language);
        for (const result of native ? [wasm, native] : [wasm]) {
          const names = result.nodes.filter((node) => node.kind === 'function')
            .map((node) => [node.startLine, node.name]);
          expect(names, file).toEqual(expected);
        }
      }
    }
  });

  it('one ambiguous C function skips the bodies of preceding ordinary functions', async () => {
    await loadGrammarsForLanguages(['c']);
    const source = '#include "fixture.h"\n#define Make(name) int name(void)\n' +
      Array.from({ length: 500 }, (_, i) => `int f${i}(void) { return 0; }\n`).join('') +
      'Make(recovered) { return 0; }\n';
    const tree = getParser('c')!.parse(source)!;
    const descend = vi.spyOn(TreeCursor.prototype, 'gotoFirstChild');
    try {
      expect(cExtractor.resolveName!(tree.rootNode.lastNamedChild!, source)).toBe('recovered');
      expect(descend.mock.calls.length).toBeLessThan(16);
    } finally {
      descend.mockRestore();
      tree.delete();
    }
  });

  it('a C file with 8,000 implicit definitions and a local naming macro stays within its indexing budget', async () => {
    const count = 8_000;
    const functions = Array.from({ length: count }, (_, i) => `f${i}`);
    const implicit = functions.map((name) => `${name}(void) { return 0; }\n`).join('');
    const typed = functions.map((name) => `int ${name}(void) { return 0; }\n`).join('');
    // A replacement the file never calls should not be tested for naming a function.
    const header = `#define Unused(name) int${' '.repeat(50_000)}?\n#define Make(name) int name(void)\n`;
    const tail = 'Make(recovered) { return 0; }\n';
    await loadGrammarsForLanguages(['c']);
    const lookup = SyntaxNode.prototype.childForFieldName;
    let unusedReplacementReads = 0;
    const fields = vi.spyOn(SyntaxNode.prototype, 'childForFieldName').mockImplementation(function (this: SyntaxNode, field) {
      if (field === 'value' && this.startPosition.row === 0 && this.type === 'preproc_function_def') {
        unusedReplacementReads++;
        return null;
      }
      return lookup.call(this, field);
    });
    try {
      const probe = new TreeSitterExtractor('src/implicit.c', header + 'f0(void) { return 0; }\n' + tail, 'c').extract();
      expect(probe.nodes.find((node) => node.name === 'recovered')?.kind).toBe('function');
      expect(unusedReplacementReads).toBe(0);
    } finally {
      fields.mockRestore();
    }
    expect(await index({ 'src/implicit.c': header + implicit + tail, 'src/typed.c': typed })).toBeLessThan(10_000);
    const typedNodes = inFile('src/typed.c', 'function').sort((a, b) => a.startLine - b.startLine);
    expect(typedNodes.map((node) => [node.startLine, node.name])).toEqual(functions.map((name, i) => [i + 1, name]));
    const indexed = inFile('src/implicit.c', 'function');
    expect(indexed.map((node) => node.startLine).sort((a, b) => a - b))
      .toEqual(Array.from({ length: count + 1 }, (_, i) => i + 3));
    expect(named('src/implicit.c', 'recovered').startLine).toBe(count + 3);
  });

  it('C and C++ files with CRLF line endings, a comment at the end of the line above each macro and each #ifdef', async () => {
    // The comment read as code, so C's return-type macro was blanked and left a function with no
    // type, each looking for a macro of its name in everything above it: six seconds for 140 KB,
    // and the square of that here. C++ lost what each #else holds.
    const c = fill(1.2 * MB, (i) => `static int v${i}; // note ${i}\r\nAPI(int) thing${i}(void) { return v${i}; }\r\n`, '#define API(type) type\r\n');
    const cpp = fill(1.2 * MB, (i) => `int v${i} = ${i}; // note ${i}\r\n#ifdef WIDE\r\nint wide${i}() { return 1; }\r\n#else\r\nint thing${i}() { return v${i}; }\r\n#endif\r\n`);
    expect(await index({ 'src/big.c': c.text, 'src/big.cpp': cpp.text })).toBeLessThan(ALLOWED_MS);
    expect(inFile('src/big.c', 'function')).toHaveLength(c.count);
    expect(inFile('src/big.cpp', 'function').filter((n) => /^thing\d+$/.test(n.name))).toHaveLength(cpp.count);
  });

  it('a COBOL line of blanks before an END-EXEC that ends no include: read once, at 25, 100 and 400 KB', () => {
    // The pattern for `EXEC SQL INCLUDE … END-EXEC` could split the blanks at the line's start in
    // as many ways as there are blanks, and tried each to the end: five to ten seconds at 100 KB.
    // Only the TypeScript reader is asked: the native kernel has a reader of its own.
    const program = (line: string) => `       IDENTIFICATION DIVISION.\n       PROGRAM-ID. A.\n${line}\n`;
    for (const size of [25_000, 100_000, 400_000]) {
      const blanks = ' '.repeat(size);
      for (const [name, line, written] of [
        ['a statement', `${blanks}EXEC SQL COMMIT END-EXEC`, null],
        ['a statement after a sequence number', `000100${blanks}EXEC SQL COMMIT END-EXEC`, null],
        ['an include', `${blanks}EXEC SQL INCLUDE A END-EXEC`, `${blanks}EXEC SQL INCLUDE A END-EXEC.`],
      ] as const) {
        const started = Date.now();
        const rewritten = cobolExtractor.preParse!(program(line), 'src/a.cbl');
        expect(Date.now() - started, `${name}, ${size} blanks`).toBeLessThan(2_000);
        expect(rewritten === program(written ?? line), `${name}, ${size} blanks: the text`).toBe(true);
      }
    }
  });

  it('a TypeScript function of many calls: a name is the local\'s once the function has declared it, the module\'s before', async () => {
    const calls = (bytes: number) => fill(bytes, (i) => `  helper(${i}, "name${i}");\n`).text;
    const text = [
      'function helper(x: number, y: string) { return x; }',
      'function shadowed(x: number) { return x; }',
      // Calls it before declaring the name: the module's function.
      `export function before() {\n  shadowed(1);\n${calls(0.3 * MB)}  const shadowed = (x: number) => x;\n  return shadowed;\n}`,
      // Declares the name, then calls it a few thousand lines down: its own.
      `export function after() {\n  const shadowed = (x: number) => x;\n${calls(0.3 * MB)}  shadowed(2);\n}`,
      // Takes the name as a parameter.
      `export function given(shadowed: (x: number) => number) {\n${calls(0.3 * MB)}  shadowed(3);\n}`,
      '',
    ].join('\n');
    expect(await index({ 'src/big.ts': text })).toBeLessThan(ALLOWED_MS);
    expect(callersOf(named('src/big.ts', 'helper'))).toEqual(['after', 'before', 'given']);
    const module = cg!.getNodesInFile('src/big.ts').find((n) => n.name === 'shadowed' && n.startLine === 2)!;
    expect(callersOf(module)).toEqual(['before']);
  });

  it('a script minified to one line: every function, each at its UTF-16 column', async () => {
    // What stands before the functions is wider in bytes than in UTF-16 units.
    const head = 'var s="é😀日本";function h(x){return x}';
    const { text, count } = fill(1.2 * MB, (i) => `function t${i}(n){var v=h(n);return t${i ? i - 1 : 0}(v)}`, head, '\n');
    expect(await index({ 'src/big.js': text })).toBeLessThan(ALLOWED_MS);
    expect(inFile('src/big.js', 'function')).toHaveLength(count + 1);
    for (const i of [0, 1, Math.floor(count / 2), count - 1]) {
      const fn = named('src/big.js', `t${i}`);
      expect(fn.startLine).toBe(1);
      expect(fn.startColumn, `t${i}`).toBe(text.indexOf(`function t${i}(`));
    }
    expect(callersOf(named('src/big.js', 'h')).length).toBe(count);
  });

  it('a file that holds one long string of hex', async () => {
    const blob = '0f3a'.repeat((1.5 * MB) / 4);
    const text = `function helper(x: string) { return x.length; }\nexport const BLOB = "${blob}";\nexport function use() { return helper(BLOB); }\n`;
    expect(await index({ 'src/big.ts': text })).toBeLessThan(ALLOWED_MS);
    expect(callersOf(named('src/big.ts', 'helper'))).toEqual(['use']);
    expect(named('src/big.ts', 'BLOB').kind).toBe('constant');
  });

  it('a Rust file of `use crate::…` lines, each an import named `crate`', async () => {
    const { text, count } = fill(0.9 * MB, (i) => `use crate::mod${i}::Name${i};\n`, '', '\nfn helper() -> i32 { 1 }\n\nfn run() -> i32 { helper() }\n');
    expect(await index({ 'src/big.rs': text })).toBeLessThan(ALLOWED_MS);
    expect(inFile('src/big.rs', 'import')).toHaveLength(count);
    expect(callersOf(named('src/big.rs', 'helper'))).toEqual(['run']);
  });

  it('a C# class whose methods call each other through the object', async () => {
    const { text, count } = fill(1.2 * MB, (i) => `  string Thing${i}(string name) {\n    var value = this.Helper(name);\n    return this.Thing${i ? i - 1 : 0}(value);\n  }\n\n`,
      'public class Big {\n  string Helper(string x) { return x; }\n\n', '}\n');
    expect(await index({ 'src/Big.cs': text })).toBeLessThan(ALLOWED_MS);
    expect(inFile('src/Big.cs', 'method')).toHaveLength(count + 1);
    expect(callersOf(named('src/Big.cs', 'Thing5'))).toEqual(['Thing6']);
    expect(cg!.getCallers(named('src/Big.cs', 'Helper').id)).toHaveLength(count);
  });

  it('a Kotlin test class of many small tests', async () => {
    const { text, count } = fill(1.2 * MB, (i) => `    @Test\n    fun thing${i}() {\n        val value = helper(${i})\n        assertEquals(${i}, value)\n    }\n\n`,
      'import kotlin.test.Test\nimport kotlin.test.assertEquals\n\nfun helper(x: Int): Int { return x }\n\nclass BigTest {\n', '}\n');
    expect(await index({ 'src/BigTest.kt': text })).toBeLessThan(ALLOWED_MS);
    expect(inFile('src/BigTest.kt', 'method')).toHaveLength(count);
    expect(cg!.getCallers(named('src/BigTest.kt', 'helper').id)).toHaveLength(count);
  });

  it('a Java file of some hundred thousand imports, which overflowed the stack', async () => {
    const { text, count } = fill(3.9 * MB, (i) => `import pkg.mod${i}.Name${i};\n`, '', '\npublic class Big {\n  static int helper() { return 1; }\n  int run() { return helper(); }\n}\n');
    expect(count).toBeGreaterThan(125_000);
    expect(await index({ 'src/Big.java': text })).toBeLessThan(ALLOWED_MS);
    expect(inFile('src/Big.java', 'import')).toHaveLength(count);
    expect(callersOf(named('src/Big.java', 'helper'))).toEqual(['run']);
  });

  it('a Ruby class near the size limit, its methods calling each other', async () => {
    const { text, count } = fill(3.5 * MB, (i) => `  def thing${i}(name)\n    value = self.helper(name)\n    self.thing${i ? i - 1 : 0}(value)\n  end\n\n`,
      'class Big\n  def helper(x)\n    x\n  end\n\n', 'end\n');
    expect(await index({ 'src/big.rb': text })).toBeLessThan(ALLOWED_MS);
    expect(inFile('src/big.rb', 'method')).toHaveLength(count + 1);
    expect(callersOf(named('src/big.rb', 'thing5'))).toEqual(['thing6']);
  });

  it('a Java class near the size limit, its methods calling each other', async () => {
    const { text, count } = fill(3.5 * MB, (i) => `  String thing${i}(String name) {\n    String value = helper(name);\n    return thing${i ? i - 1 : 0}(value);\n  }\n\n`,
      'public class Big {\n  static String helper(String x) { return x; }\n\n', '}\n');
    expect(await index({ 'src/Big.java': text })).toBeLessThan(ALLOWED_MS);
    expect(inFile('src/Big.java', 'method')).toHaveLength(count + 1);
    expect(callersOf(named('src/Big.java', 'thing5'))).toEqual(['thing6']);
    expect(cg!.getCallers(named('src/Big.java', 'helper').id)).toHaveLength(count);
  });

  it('a Go constant block of some hundred thousand names', async () => {
    const { text, count } = fill(3 * MB, (i) => `\tMember${i} = ${i}\n`, 'package big\n\nconst (\n', ')\n');
    expect(await index({ 'src/big.go': text })).toBeLessThan(ALLOWED_MS);
    expect(inFile('src/big.go', 'constant')).toHaveLength(count);
  });

  it('a file that is mostly comment lines', async () => {
    const comments = fill(3.5 * MB, (i) => `# a line of commentary, number ${i}\n`).text;
    const text = `class Big\n  def run(name)\n    helper(name)\n  end\n\n  def helper(name)\n    name\n  end\nend\n${comments}`;
    expect(await index({ 'src/big.rb': text })).toBeLessThan(ALLOWED_MS / 2);
    expect(callersOf(named('src/big.rb', 'helper'))).toEqual(['run']);
  });

  it('a JavaScript file of stores, two of them exported by a later statement', async () => {
    const { text, count } = fill(0.9 * MB, (i) => `const store${i} = create((set) => ({ act${i}: () => set({ n: ${i} }) }));\n`,
      "import { create } from 'zustand';\n\n", '\nexport default store7;\nexport { store9, store11 as renamed };\n');
    expect(await index({ 'src/big.js': text })).toBeLessThan(ALLOWED_MS);
    expect(inFile('src/big.js').filter((n) => /^store\d+$/.test(n.name))).toHaveLength(count);
    // Only a store the file exports has its actions as functions of their own.
    const actions = inFile('src/big.js').filter((n) => /^act\d+$/.test(n.name)).map((n) => n.name).sort();
    expect(actions).toEqual(['act11', 'act7', 'act9']);
  });

  it('TypeScript objects of settings: a field for each comment, and for a member without one its name in a list', async () => {
    const documented = fill(1.2 * MB, (i) => `  /** How long step ${i} may take, in milliseconds. */\n  stepTimeout${i}: ${1000 + i},\n`,
      'export const SETTINGS = {\n', '} as const;\n');
    const plain = fill(1.2 * MB, (i) => `  stepTimeout${i}: ${1000 + i},\n`, 'export const PLAIN = {\n', '};\n');
    // One comment at the bottom of each of some thousand groups, three members down.
    const areas = fill(0.6 * MB, (i) => `  area${i}: {\n    limits: {\n      burst: {\n        /** How many of area ${i} run at once. */\n        size${i}: ${i},\n        other${i}: ${i},\n      },\n    },\n  },\n`,
      'export const AREAS = {\n', '};\n');
    expect(await index({ 'src/settings.ts': documented.text, 'src/plain.ts': plain.text, 'src/areas.ts': areas.text })).toBeLessThan(ALLOWED_MS);

    expect(inFile('src/settings.ts', 'field')).toHaveLength(documented.count);
    const last = documented.count - 1;
    expect(named('src/settings.ts', `stepTimeout${last}`)).toMatchObject({
      qualifiedName: `SETTINGS::stepTimeout${last}`,
      docstring: `How long step ${last} may take, in milliseconds.`,
      signature: `= ${1000 + last}`,
    });
    // What nobody wrote a comment for costs the index no node: the constant, and no more.
    expect(inFile('src/plain.ts').map((n) => n.name)).toEqual(['PLAIN']);
    // Each is found by its name all the same, from the list the constant keeps
    // of them: the last of some forty thousand, with the line it is on.
    const lastPlain = plain.count - 1;
    expect(cg!.findObjectMembers(`stepTimeout${lastPlain}`, { limit: 3 }).map((r) => `${r.node.qualifiedName}:${r.node.startLine}`))
      .toEqual([`PLAIN::stepTimeout${lastPlain}:${lastPlain + 2}`]);
    expect((await cg!.findRelevantContext(`stepTimeout${lastPlain}`)).memberRoots).toHaveLength(1);
    // A comment gives the member a node, and the three that hold it one each.
    expect(inFile('src/areas.ts', 'field')).toHaveLength(areas.count * 4);
    expect(named('src/areas.ts', `size${areas.count - 1}`).qualifiedName)
      .toBe(`AREAS::area${areas.count - 1}::limits::burst::size${areas.count - 1}`);
    // Found by a word of its comment, among some ten thousand that share the others.
    const hits = cg!.searchNodes(`area ${areas.count - 1}`).map((r) => r.node.name);
    expect(hits).toContain(`size${areas.count - 1}`);
  });
});

describe('the runs of name characters a pattern is not given', () => {
  const run = (length: number) => 'a1.b2'.repeat(Math.ceil(length / 5)).slice(0, length);

  it('leaves a text with no run longer than a name as it is, the same string', () => {
    const text = `const key = "${run(LONGEST_NAME_RUN)}";\nfunction use() { return key; }\n`;
    expect(withoutLongRuns(text)).toBe(text);
  });

  it('blanks a longer run at its length, and nothing around it', () => {
    const long = run(LONGEST_NAME_RUN + 1);
    const text = `const a = "${long}"; const b = "${run(40)}";\nconst c = "${long}";`;
    const read = withoutLongRuns(text);
    expect(read).toHaveLength(text.length);
    expect(read).toBe(text.split(long).join('\u0001'.repeat(long.length)));
    expect(read).toContain(`const b = "${run(40)}";\nconst c = "`);
  });

  it('takes a run to end at a blank, a quote, a bracket, or a character past ASCII', () => {
    const half = run(LONGEST_NAME_RUN / 2 + 1);
    for (const between of [' ', '"', '(', ',', '\n', 'é']) {
      const text = `${half}${between}${half}`;
      expect(withoutLongRuns(text), JSON.stringify(between)).toBe(text);
    }
    // What joins names into one run does not end it.
    for (const between of ['.', ':', '/', '+', '=', '-', '_', '$']) {
      expect(withoutLongRuns(`${half}${between}${half}`), between).toBe('\u0001'.repeat(half.length * 2 + 1));
    }
  });

  it('blanks a run that reaches the end of the text', () => {
    const long = run(LONGEST_NAME_RUN * 3);
    expect(withoutLongRuns(`x = ${long}`)).toBe(`x = ${'\u0001'.repeat(long.length)}`);
  });
});
