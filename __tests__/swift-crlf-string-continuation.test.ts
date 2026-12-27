/**
 * A line of a multi-line Swift string that ends in `\` goes on in the next
 * line. With CRLF line endings the backslash stands before a `\r`, which the
 * grammar's rule for an escaped character did not take (it took `\n`): the
 * string broke there, and the declarations around and below it were misread
 * or lost (docs/grammars/tree-sitter-swift.md, "What the patch fixes").
 *
 * Each text is read with LF and with CRLF, made here in memory (a checkout can
 * normalize the line endings of a file on disk), as shipped and with the native
 * kernel off, and must give the same symbols, edges and references.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { resetKernelForTests } from '../src/extraction/kernel';

const KERNEL_BUILT = fs.existsSync(
  path.join(__dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'),
);
const FIXTURES = path.join(__dirname, 'fixtures', 'kernel-parity');
const text = (...lines: string[]): string => [...lines, ''].join('\n');
const toLf = (source: string): string => source.replace(/\r\n/g, '\n');
const toCrlf = (source: string): string => toLf(source).replace(/\n/g, '\r\n');

/** Each text, and the names it declares. */
const TEXTS: Record<string, { source: string; names: string[] }> = {
  'a computed property that returns one, interpolated after the continuation': {
    source: text(
      'struct Report {',
      '  var name: String',
      '  var title: String {',
      '    """',
      '    \\(name) goes on \\',
      '    \\(name) here',
      '    """',
      '  }',
      '  func after() -> Int { return 1 }',
      '}',
    ),
    names: ['Report', 'name', 'title', 'after'],
  },
  'an extension whose switch returns them': {
    source: text(
      'enum Failure: Error {',
      '  case exit(Tool, Int)',
      '  case other(Tool)',
      '}',
      '',
      'extension Failure: CustomStringConvertible {',
      '  var description: String {',
      '    switch self {',
      '    case .exit(let tool, let code):',
      '      return """',
      "        '\\(tool.name)' failed with a nonzero exit \\",
      "        code: '\\(code)'.",
      '        """',
      '    case .other(let tool):',
      '      return """',
      "        '\\(tool.name)' failed: \\",
      '        no code.',
      '        """',
      '    }',
      '  }',
      '}',
      '',
      'extension Failure {',
      '  func log() { print(description) }',
      '}',
    ),
    names: ['Failure', 'description', 'log'],
  },
  'an argument, then a function below': {
    source: text(
      'func first() {',
      '  check("""',
      '    one \\',
      '    \\(two) \\',
      '    three',
      '    """, 2)',
      '}',
      'func second() { first() }',
    ),
    names: ['first', 'second'],
  },
  'a raw string, whose backslash at the end of a line is text': {
    source: text('struct Raw {', '  let s = #"""', '    one \\', '    \\#(two) \\#', '    three', '    """#', '  func after() {}', '}'),
    names: ['Raw', 's', 'after'],
  },
  'the other escapes, and no continuation': {
    source: text('struct Plain {', '  let s = """', '    \\t \\n \\r \\0 \\" \\\\', '    \\u{41}', '    """', '  let t = "\\\\"', '  func after() {}', '}'),
    names: ['Plain', 's', 't', 'after'],
  },
};

function read(source: string): string[] {
  const result = extractFromSource('src/Text.swift', source, 'swift');
  const symbols = new Map(result.nodes.map((n) => [n.id, `${n.kind} ${n.qualifiedName} ${n.startLine}-${n.endLine}`]));
  const at = (id: string): string => symbols.get(id) ?? id;
  return [
    ...symbols.values(),
    ...result.edges.map((e) => `${e.kind}: ${at(e.source)} -> ${at(e.target)} at ${e.line}`),
    ...result.unresolvedReferences.map((r) => `${r.referenceKind}: ${at(r.fromNodeId)} -> ${r.referenceName} at ${r.line}:${r.column}`),
  ].map((l) => l.replace(/\r\n/g, '\n')).sort();
}

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['swift']);
});

describe.each([
  [KERNEL_BUILT ? 'as shipped' : 'as shipped, but no native kernel is built here', undefined],
  ['with the native kernel off', '0'],
])('Swift strings continued with a backslash, %s', (_label, kernel) => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.CODEGRAPH_KERNEL;
    if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernel;
    resetKernelForTests();
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = saved;
    resetKernelForTests();
  });

  it.each(Object.keys(TEXTS))('%s: CRLF reads as LF does', (name) => {
    const { source, names } = TEXTS[name]!;
    const declared = extractFromSource('src/Text.swift', toCrlf(source), 'swift').nodes.map((n) => n.name);
    expect(declared).toEqual(expect.arrayContaining(names));
    expect(read(toCrlf(source))).toEqual(read(toLf(source)));
  });

  it('every whole Swift fixture reads the same with either line ending', () => {
    const files = fs.readdirSync(FIXTURES).filter((f) => f.endsWith('.swift') && !f.startsWith('broken-'));
    expect(files.length).toBeGreaterThan(3);
    for (const f of files) {
      const source = fs.readFileSync(path.join(FIXTURES, f), 'utf8');
      expect(read(toCrlf(source)), f).toEqual(read(toLf(source)));
    }
  });
});

it('the parser gives each of these texts a tree with no error, LF and CRLF', () => {
  const parser = getParser('swift')!;
  for (const [name, { source }] of Object.entries(TEXTS)) {
    for (const [ending, written] of [['LF', toLf(source)], ['CRLF', toCrlf(source)]] as const) {
      const tree = parser.parse(written)!;
      expect(tree.rootNode.hasError, `${name}, ${ending}`).toBe(false);
      tree.delete();
    }
  }
});
