import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';
import { joinSwiftCommentRuns, swiftExtractor } from '../src/extraction/languages/swift';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['swift']);
});

function checkCalls(file: string, source: string, expected: [string, number, number][]) {
  const result = extractFromSource(file, source, 'swift');
  expect.soft(result.errors, file).toEqual([]);
  expect.soft(result.unresolvedReferences
    .filter((ref) => ref.referenceKind === 'calls')
    .map((ref) => [ref.referenceName, ref.line, ref.column]), file).toEqual(expected);
}

describe.each([['LF', '\n'], ['CRLF', '\r\n']])('Swift standalone block comments (%s)', (_, eol) => {
  it('keeps comment-like lines inside a multiline string verbatim', () => {
    const source = `func example() {${eol}  before()${eol}  let text = """${eol}` +
      `/* ghost() */${eol}`.repeat(4096) +
      `"""${eol}    after()${eol}}${eol}`;
    expect(joinSwiftCommentRuns(source) === source).toBe(true);
    checkCalls('Quoted.swift', source, [['before', 2, 2], ['after', 4101, 4]]);
  });

  it.each([1, 2048, 4096])('preserves calls around %i comment lines and in the next file', (count) => {
    const source = `func example() {${eol}  before()${eol}` +
      `/* note */${eol}`.repeat(count) +
      `    after()${eol}}${eol}`;
    checkCalls('Example.swift', source, [['before', 2, 2], ['after', count + 3, 4]]);
    checkCalls('Later.swift', `func later() {${eol}  nextCall()${eol}}${eol}`, [['nextCall', 2, 2]]);
  });

  it('keeps separate runs on either side of a call, including UTF-16 and indentation', () => {
    const run = (`  /* ghost() */   ${eol}\t/* 🎵 */${eol}`).repeat(2048);
    const source = `${run}  middle()${eol}${run}   endCall()${eol}`;
    const parsed = joinSwiftCommentRuns(source);
    expect(parsed === source).toBe(false);
    expect(parsed.length).toBe(source.length);
    expect(parsed.indexOf('middle()')).toBe(source.indexOf('middle()'));
    expect(parsed.indexOf('endCall()')).toBe(source.indexOf('endCall()'));
    checkCalls('main.swift', source, [['middle', 4097, 2], ['endCall', 8194, 3]]);
  });

  it('leaves short, nested and documentation comments as written', () => {
    for (const source of [
      `/* note */${eol}`.repeat(4),
      `/* a /* b */ c */${eol}`.repeat(4096),
      `/** Description */${eol}`.repeat(4096),
      `/** prose${eol}` + `/* a */${eol}`.repeat(512) + `*/${eol}`,
      `let pattern = #/${eol}` + `/* note */${eol}`.repeat(4096) + `/#${eol}`,
    ]) {
      expect(joinSwiftCommentRuns(source) === source).toBe(true);
    }
  });

  it.each(['.make()', '.make().run()'])('keeps the original references for a continued %s', (suffix) => {
    const comments = `/* a */${eol}`.repeat(512);
    const source = `func example() {${eol}  Foo${eol}${comments}  ${suffix}${eol}}${eol}`;
    const result = extractFromSource('Chain.swift', source, 'swift');
    const calls = result.unresolvedReferences.filter((ref) => ref.referenceKind === 'calls');
    const names = suffix === '.make()' ? ['Foo.make'] : ['Foo.make().run', 'Foo.make'];
    expect(result.errors).toEqual([]);
    expect(calls.map((ref) => [ref.referenceName, ref.line, ref.column]))
      .toEqual(names.map((name) => [name, 2, 2]));
    expect(joinSwiftCommentRuns(source) === source).toBe(true);
  });

  it.each(['trailing', 'parenthesized'])('preserves the %s closure text in a chained call', (kind) => {
    const body = `${eol}  startHere()${eol}` + `/* a */${eol}`.repeat(512) + `  endHere()${eol}  `;
    const builder = kind === 'trailing' ? `Box.build {${body}}` : `Box.build({${body}})`;
    const source = `func test() {${eol}  ${builder}.next().finalize()${eol}}${eol}`;
    const result = extractFromSource('Chain.swift', source, 'swift');
    expect(result.errors).toEqual([]);
    const owner = result.nodes.find((node) => node.kind === 'function' && node.name === 'test');
    expect(owner).toBeDefined();
    const calls = result.unresolvedReferences.filter((ref) => ref.referenceKind === 'calls');
    expect(calls.map((ref) => [ref.fromNodeId, ref.line, ref.column])).toEqual([
      [owner!.id, 2, 2], [owner!.id, 2, 2], [owner!.id, 2, 2], [owner!.id, 3, 2], [owner!.id, 516, 2],
    ]);
    expect(calls.map((ref) => ref.referenceName)).toEqual([
      `${builder.replace(/\s+/g, '')}.next().finalize`, 'Box.build().next', 'Box.build', 'startHere', 'endHere',
    ]);
  });

  it.each(['plain', 'nested', 'nested with call-like text'])('preserves the %s import signature', (kind) => {
    const comments = `/* a */${eol}`.repeat(512);
    const body = kind === 'nested with call-like text'
      ? `before()${eol}${comments}after()${eol}` : comments;
    const gap = kind === 'plain' ? body : `/** prose${eol}${body}*/${eol}`;
    const signature = `import${eol}${gap}Core`;
    const source = `${signature}${eol}func example() { core() }${eol}`;
    const result = extractFromSource('Import.swift', source, 'swift');
    expect(result.errors).toEqual([]);
    const imported = result.nodes.find((node) => node.kind === 'import');
    expect.soft(imported?.signature === signature).toBe(true);
    expect(joinSwiftCommentRuns(source) === source).toBe(true);
  });

  it('joins runs after a deferred file has had its composition continuation moved', () => {
    const body = `  func run() {${eol}    before()${eol}` + `/* note */${eol}`.repeat(4096) +
      `    after()${eol}  }${eol}}${eol}`;
    const source = `struct S {${eol}  typealias Client = First${eol}    & Second${eol}${body}`;
    const prepared = swiftExtractor.preParse!(source, 'Deferred.swift');
    expect(prepared).toBe(`struct S {${eol}  typealias Client = First&${eol}     Second${eol}${body}`);
    const result = new TreeSitterExtractor('Deferred.swift', prepared, 'swift', {
      sourceIsPreParsed: true, sourceAsWritten: source,
    }).extract();
    expect(result.errors).toEqual([]);
    expect(result.unresolvedReferences.filter((ref) => ref.referenceKind === 'calls')
      .map((ref) => [ref.referenceName, ref.line, ref.column])).toEqual([['before', 5, 4], ['after', 4102, 4]]);
    expect(result.unresolvedReferences).toContainEqual(expect.objectContaining({
      referenceName: 'Second', line: 3, column: 5,
    }));
  });

  it('preserves top-level calls around a long run', () => {
    const source = `before()${eol}` + `/* note */${eol}`.repeat(4096) + `  after()${eol}`;
    checkCalls('main.swift', source, [['before', 1, 0], ['after', 4098, 2]]);
  });
});
