/**
 * A C or C++ file reads the same with Windows (CRLF) line endings as with
 * Unix ones. The rewrites before the parse look at the line above a macro or
 * an `#if` with its `//` comment cut off; the cut stopped at the `\r` that
 * ends a line of a CRLF file and took nothing, so the comment read as code:
 *
 * - C++: `int limit = 1; // the default` did not end in `;`, the `#ifdef`
 *   below it was taken for one in the middle of a statement, and everything
 *   in its `#else` branch was blanked;
 * - C: `int count; // so far` read as a declaration still open, the
 *   return-type macro of `API(int) next(void)` below it was taken for an
 *   attribute, and the function was blanked down to a call;
 * - C++: a comment that holds `/*` opened a block comment that never closed,
 *   and no conditional below it was read.
 *
 * Every text is turned into CRLF here, in memory: a checkout can normalize
 * the line endings of a file on disk. Each case runs as shipped (the native
 * kernel, where one is built) and with the kernel off.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { extractFromSource } from '../src/extraction';
import { detectLanguage, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { resetKernelForTests } from '../src/extraction/kernel';

const FIXTURES = path.join(__dirname, 'fixtures');
const C_FAMILY = /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|cu|cuh|metal|m|mm)$/;

const text = (...lines: string[]): string => [...lines, ''].join('\n');
const toLf = (source: string): string => source.replace(/\r\n/g, '\n');
const toCrlf = (source: string): string => toLf(source).replace(/\n/g, '\r\n');

/**
 * What the graph gets from a file, one line per symbol, edge and reference; an id is written as its
 * symbol. An Objective-C import goes by its first line: with LF its node takes in the blank line
 * below the directive, with CRLF it does not.
 */
function read(file: string, source: string): string[] {
  const result = extractFromSource(file, source, detectLanguage(file, source));
  const symbols = new Map(result.nodes.map((n) => [
    n.id,
    `${n.kind} ${n.qualifiedName} ${n.startLine}${n.kind === 'import' && n.language === 'objc' ? '' : `-${n.endLine}`}`,
  ]));
  const at = (id: string): string => symbols.get(id) ?? id;
  return [
    ...symbols.values(),
    ...result.edges.map((e) => `${e.kind}: ${at(e.source)} -> ${at(e.target)} at ${e.line}`),
    ...result.unresolvedReferences.map((r) => `${r.referenceKind}: ${at(r.fromNodeId)} -> ${r.referenceName} at ${r.line}:${r.column}`),
  ].map((l) => l.replace(/\r\n/g, '\n')).sort();
}

/** The lines only one of the two readings of `source` has. */
function differences(file: string, source: string): string[] {
  const lf = read(file, toLf(source));
  const crlf = read(file, toCrlf(source));
  return [
    ...lf.filter((l) => !crlf.includes(l)).map((l) => `${file}: only with LF: ${l}`),
    ...crlf.filter((l) => !lf.includes(l)).map((l) => `${file}: only with CRLF: ${l}`),
    ...(lf.length === crlf.length ? [] : [`${file}: ${lf.length} rows with LF, ${crlf.length} with CRLF`]),
  ];
}

const names = (file: string, source: string): string[] =>
  extractFromSource(file, source, detectLanguage(file, source)).nodes.filter((n) => n.kind !== 'file').map((n) => n.name);

const CPP_ELSE_BRANCH = text(
  'int limit = 1; // the default',
  '#ifdef SMALL',
  'int small_size() { return 1; }',
  '#else',
  'class Wide {',
  ' public:',
  '  int size() const { return 2; }',
  '};',
  'int wide_size() { return Wide().size(); }',
  '#endif',
  'int after() { return limit; }',
);

const CPP_COMMENT_WITH_OPENER = text(
  'int limit = 1; // read from conf/*.ini',
  'class Guard {',
  ' public:',
  '  Guard() noexcept',
  '#ifdef NO_THREADS',
  '      : ok_(false)',
  '#else',
  '      : ok_(true)',
  '#endif',
  '  {',
  '  }',
  '  bool ok() const { return ok_; }',
  ' private:',
  '  bool ok_;',
  '};',
  'int after() { return limit; }',
);

const C_RETURN_TYPE_MACRO = text(
  '#define API(type) type',
  'static int count; // so far',
  'API(int) next(void);',
  'static int step; // of one',
  'API(int) next(void)',
  '{',
  '    return count += step;',
  '}',
  'int after(void) { return next(); }',
);

const KERNEL_BUILT = fs.existsSync(
  path.join(__dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'),
);

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['c', 'cpp', 'objc']);
});

describe.each([
  [KERNEL_BUILT ? 'as shipped' : 'as shipped, but no native kernel is built here', undefined],
  ['with the native kernel off', '0'],
])('C and C++ with CRLF line endings, %s', (_label, kernel) => {
  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    if (kernel !== undefined) process.env.CODEGRAPH_KERNEL = kernel;
    resetKernelForTests();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  it('C++: keeps the #else branch below a line that ends in a comment', () => {
    expect(names('src/size.cpp', toCrlf(CPP_ELSE_BRANCH))).toEqual(
      expect.arrayContaining(['small_size', 'Wide', 'size', 'wide_size', 'after']),
    );
    expect(differences('src/size.cpp', CPP_ELSE_BRANCH)).toEqual([]);
  });

  it('C++: a comment that holds the opening of a block comment opens none', () => {
    expect(names('src/guard.cpp', toCrlf(CPP_COMMENT_WITH_OPENER))).toEqual(
      expect.arrayContaining(['Guard', 'ok', 'after']),
    );
    expect(differences('src/guard.cpp', CPP_COMMENT_WITH_OPENER)).toEqual([]);
  });

  it('C: keeps a function declared through a return-type macro below a line that ends in a comment', () => {
    expect(names('src/next.c', toCrlf(C_RETURN_TYPE_MACRO)).filter((n) => n === 'next').length)
      .toBe(names('src/next.c', C_RETURN_TYPE_MACRO).filter((n) => n === 'next').length);
    expect(names('src/next.c', toCrlf(C_RETURN_TYPE_MACRO))).toEqual(expect.arrayContaining(['next', 'after']));
    expect(differences('src/next.c', C_RETURN_TYPE_MACRO)).toEqual([]);
  });

  const fixtures = (): Array<[string, string]> => fs.readdirSync(FIXTURES, { recursive: true, encoding: 'utf8' })
    .filter((f) => C_FAMILY.test(f)).sort()
    .map((f) => [f, fs.readFileSync(path.join(FIXTURES, f), 'utf8')]);

  it('every C, C++ and Objective-C fixture reads the same with either line ending', () => {
    expect(fixtures().length).toBeGreaterThan(20);
    expect(fixtures().flatMap(([f, source]) => differences(f, source))).toEqual([]);
  });

  it('so does every fixture with a comment at the end of each line', () => {
    // Every rewrite that looks at the line above now finds a comment there. A line that ends in `\` stays as it is.
    const commented = (source: string): string => toLf(source).replace(/^.*[^\\\n]$/gm, '$& // see conf/*.ini, x');
    expect(fixtures().flatMap(([f, source]) => differences(f, commented(source)))).toEqual([]);
  });
});
