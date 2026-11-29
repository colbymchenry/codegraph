/**
 * codegraph_explore for a query that NAMES TWO OR MORE SYMBOLS.
 *
 * `goStatementEnd goHeaderValueEnd goValueIsCall goDeclaredValueType` names
 * four helpers, 58 lines together. Explore answered it as it answers a
 * description: it looked the names up by their parts as well, so "value", "is"
 * and "call" brought in a `Call` from another language's resolver, and it then
 * filled the tier's whole budget. 483 lines came back, most of them code the
 * query had not named. Measured on agents fixing issues in that project: they
 * asked explore once or twice and made the next thirty lookups with grep, which
 * answers "where are these four functions" in 350 characters.
 *
 * Most of what those agents asked was names with a few words beside them
 * (`getCallSites getIncomingEdges callers order`), or a list with one name the
 * index did not have. So the rule is about the names a query holds, not about
 * it holding nothing else: a query anchored on two or more defined symbols is
 * matched by those names alone and sized to the code they stand for. Any other
 * query is answered exactly as before.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src/index';
import { MIN_EXPLORE_CAP_CHARS, ToolHandler, cappedExploreBudget, getExploreOutputBudget, sizedToNamedSymbols } from '../src/mcp/tools';
import { MAX_NAMED_SYMBOLS, codeShapedQueryTokens, namedSymbolAnchors } from '../src/mcp/explore-one-symbol';
import type { Node } from '../src/types';

interface Project { dir: string; cg: CodeGraph }

async function project(files: Record<string, string>): Promise<Project> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-named-sizing-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  const cg = CodeGraph.initSync(dir);
  await cg.indexAll();
  return { dir, cg };
}

/** The answer to `query`, with the sizing on (the default) or turned off. */
async function explore(p: Project, query: string, sizing = true): Promise<string> {
  const previous = process.env.CODEGRAPH_EXPLORE_NAMED_SIZING;
  if (sizing) delete process.env.CODEGRAPH_EXPLORE_NAMED_SIZING;
  else process.env.CODEGRAPH_EXPLORE_NAMED_SIZING = '0';
  try {
    const result = await new ToolHandler(p.cg).execute('codegraph_explore', { query });
    expect(result.isError ?? false).toBe(false);
    return result.content?.[0]?.text ?? '';
  } finally {
    if (previous === undefined) delete process.env.CODEGRAPH_EXPLORE_NAMED_SIZING;
    else process.env.CODEGRAPH_EXPLORE_NAMED_SIZING = previous;
  }
}

/** A function of `lines` lines whose name shares words with the helpers asked for. */
const filler = (name: string, lines: number): string => [
  `export function ${name}(input: string): string {`,
  ...Array.from({ length: lines }, (_, i) => `  const step${i} = input.slice(${i}) + '${name}:${i}';`),
  '  return input;',
  '}',
  '',
].join('\n');

describe('which words of a query are written like code', () => {
  it.each([
    ['goStatementEnd goValueIsCall', ['goStatementEnd', 'goValueIsCall']],
    ['callers of `readHeader` and `parse_args`', ['readHeader', 'parse_args']],
    ['Router, Engine.ServeHTTP; pkg::run?', ['Router', 'Engine.ServeHTTP', 'pkg::run']],
    ['goValueIsCall goValueIsCall goStatementEnd()', ['goValueIsCall', 'goStatementEnd']],
    ['getCallSites getIncomingEdges callers order CallSiteRow', ['getCallSites', 'getIncomingEdges', 'CallSiteRow']],
    ['how does the router dispatch requests', []],
    ['where does a statement end', []],
  ])('%s', (query, names) => {
    expect(codeShapedQueryTokens(query)).toEqual(names);
  });
});

describe('the budget for a list of names', () => {
  const node = (lines: number): Node => ({ startLine: 10, endLine: 10 + lines - 1 } as Node);

  it('is sized to the code named, with room for what is around it', () => {
    const tier = getExploreOutputBudget(2000);
    const sized = sizedToNamedSymbols(tier, [node(10), node(10), node(15), node(23)]);
    // 58 lines: the answer's frame, their source, and 4,000 characters around them.
    expect(sized.maxOutputChars).toBe(2500 + 58 * 60 + 4000);
    expect(sized.maxOutputChars).toBeLessThan(tier.maxOutputChars / 2);
    // Past 4,000 characters of source, the code around it gets as much again.
    expect(sizedToNamedSymbols(tier, [node(100)]).maxOutputChars).toBe(2500 + 100 * 60 * 2);
    expect(sized.maxCharsPerFile).toBeLessThanOrEqual(sized.maxOutputChars);
    // A small answer is framed as the small tiers frame theirs.
    expect(sized).toMatchObject({ includeRelationships: false, includeAdditionalFiles: false, includeBudgetNote: false });
    // What was shown whole and what was cut is still said, at any size.
    expect(sized.includeCompletenessSignal).toBe(tier.includeCompletenessSignal);
    // Nothing else about the tier changes, and an answer near the tier's size keeps its frame.
    expect(sized.gapThreshold).toBe(tier.gapThreshold);
    expect(sized.defaultMaxFiles).toBe(tier.defaultMaxFiles);
    const large = sizedToNamedSymbols(tier, [node(160)]);
    expect(large.maxOutputChars).toBe(2500 + 160 * 60 * 2);
    expect(large.includeRelationships).toBe(tier.includeRelationships);
  });

  it('keeps room for the frame and the callers, however little code is named', () => {
    const tier = getExploreOutputBudget(2000);
    expect(sizedToNamedSymbols(tier, [node(1), node(1)]).maxOutputChars).toBe(2500 + 2 * 60 + 4000);
  });

  it('is the tier’s own budget once the names stand for that much code', () => {
    for (const files of [100, 2000, 12000, 30000]) {
      const tier = getExploreOutputBudget(files);
      expect(sizedToNamedSymbols(tier, [node(400), node(300)])).toBe(tier);
    }
  });

  it('never gives a larger project less than a smaller one for the same names', () => {
    const defs = [node(40), node(60), node(25)];
    const sizes = [100, 2000, 12000, 20000, 30000].map((files) => sizedToNamedSymbols(getExploreOutputBudget(files), defs));
    for (let i = 1; i < sizes.length; i++) {
      expect(sizes[i]!.maxOutputChars).toBeGreaterThanOrEqual(sizes[i - 1]!.maxOutputChars);
      expect(sizes[i]!.maxCharsPerFile).toBeGreaterThanOrEqual(sizes[i - 1]!.maxCharsPerFile);
    }
  });
});

describe('a cap a host sets on the answer', () => {
  it('holds any tier to that many characters, and never raises one', () => {
    for (const files of [100, 2000, 12000, 30000]) {
      const tier = getExploreOutputBudget(files);
      const capped = cappedExploreBudget(tier, '10000');
      expect(capped.maxOutputChars).toBe(10000);
      expect(capped.maxCharsPerFile).toBeLessThanOrEqual(10000);
      expect(capped.includeRelationships).toBe(false);
      expect(capped.includeBudgetNote).toBe(false);
      expect(cappedExploreBudget(tier, String(tier.maxOutputChars + 5000))).toBe(tier);
    }
  });

  it('is never less than an answer needs for its frame and some source', () => {
    const tier = getExploreOutputBudget(2000);
    expect(cappedExploreBudget(tier, '500').maxOutputChars).toBe(MIN_EXPLORE_CAP_CHARS);
    expect(cappedExploreBudget(tier, '0').maxOutputChars).toBe(MIN_EXPLORE_CAP_CHARS);
  });

  it('leaves the budget alone when it is not set or is not a whole number', () => {
    const tier = getExploreOutputBudget(2000);
    for (const value of [undefined, '', 'small', '10k', '-4000', '8000.5']) {
      expect(cappedExploreBudget(tier, value)).toBe(tier);
    }
  });
});

describe('the answer for a list of names', () => {
  let p: Project | undefined;
  const QUERY = 'goStatementEnd goHeaderValueEnd goValueIsCall';

  beforeAll(async () => {
    p = await project({
      // The code asked about: three helpers and the one function that uses them.
      'src/go-values.ts': [
        'export function goStatementEnd(code: string, at: number): number {',
        "  const end = code.indexOf('\\n', at);",
        '  return end < 0 ? code.length : end;',
        '}',
        '',
        'export function goHeaderValueEnd(code: string, at: number): number {',
        "  const brace = code.indexOf('{', at);",
        '  return brace < 0 ? goStatementEnd(code, at) : brace;',
        '}',
        '',
        'export function goValueIsCall(code: string, at: number, header: boolean): boolean {',
        '  const value = code.slice(at, header ? goHeaderValueEnd(code, at) : goStatementEnd(code, at));',
        "  return value.trimEnd().endsWith(')');",
        '}',
        '',
        'export function readGoLocal(code: string, at: number): string {',
        "  return goValueIsCall(code, at, false) ? 'call' : 'value';",
        '}',
        '',
      ].join('\n'),
      // Code that only shares WORDS with those names, in other files, and far
      // more of it than the helpers themselves.
      'src/cpp-calls.ts': [
        filler('cppCallEndsStatement', 60),
        filler('cppHeaderValue', 60),
        filler('cppValueIsDeclared', 60),
        'export class Call {',
        ...Array.from({ length: 40 }, (_, i) => `  field${i} = ${i};`),
        '}',
        '',
      ].join('\n'),
      'src/ts-statements.ts': [
        filler('tsStatementEnd', 60),
        filler('tsHeaderEnd', 60),
        filler('tsIsCall', 60),
      ].join('\n'),
    });
  }, 120_000);

  afterAll(() => {
    p?.cg.destroy();
    if (p) fs.rmSync(p.dir, { recursive: true, force: true });
  });

  it('anchors a query on the symbols it names, whatever else it holds', () => {
    const names = (query: string) => namedSymbolAnchors(p!.cg, query)?.names ?? null;
    expect(names(QUERY)).toEqual(['goStatementEnd', 'goHeaderValueEnd', 'goValueIsCall']);
    expect(namedSymbolAnchors(p!.cg, QUERY)?.defs.map((d) => d.name).sort())
      .toEqual(['goHeaderValueEnd', 'goStatementEnd', 'goValueIsCall']);
    // Words beside the names, and a name the index does not have, change nothing.
    expect(names('goStatementEnd goValueIsCall where a statement ends')).toEqual(['goStatementEnd', 'goValueIsCall']);
    expect(names('goStatementEnd goMissingHelper goValueIsCall')).toEqual(['goStatementEnd', 'goValueIsCall']);
    // One defined name is not two: with question words it has its own answer,
    // and with other words the query describes an area.
    expect(names('goStatementEnd goMissingHelper')).toBeNull();
    expect(names('goStatementEnd statement end')).toBeNull();
    // A lowercase word is never taken for a name, though a symbol has that name.
    expect(names('where does a statement end')).toBeNull();
    // More symbols than a query is anchored on is a survey.
    const many = [
      'goStatementEnd', 'goHeaderValueEnd', 'goValueIsCall', 'readGoLocal', 'cppCallEndsStatement',
      'cppHeaderValue', 'cppValueIsDeclared', 'tsStatementEnd', 'tsHeaderEnd', 'tsIsCall',
    ];
    expect(names(many.slice(0, MAX_NAMED_SYMBOLS).join(' '))).toHaveLength(MAX_NAMED_SYMBOLS);
    expect(names(many.slice(0, MAX_NAMED_SYMBOLS + 1).join(' '))).toBeNull();
  });

  it('shows every named function whole, with the function that uses them', async () => {
    const text = await explore(p!, QUERY);
    for (const line of [
      'export function goStatementEnd(code: string, at: number): number {',
      '  return end < 0 ? code.length : end;',
      'export function goHeaderValueEnd(code: string, at: number): number {',
      '  return brace < 0 ? goStatementEnd(code, at) : brace;',
      'export function goValueIsCall(code: string, at: number, header: boolean): boolean {',
      "  return value.trimEnd().endsWith(')');",
      // The caller is what the graph adds to the names.
      "  return goValueIsCall(code, at, false) ? 'call' : 'value';",
    ]) expect(text).toContain(line);
  });

  it('leaves out code that only shares a word with the names', async () => {
    const text = await explore(p!, QUERY);
    expect(text).not.toContain('src/cpp-calls.ts');
    expect(text).not.toContain('src/ts-statements.ts');
    expect(text).not.toContain('cppCallEndsStatement');
    // The answer before: the same names, looked up by their parts too.
    const before = await explore(p!, QUERY, false);
    expect(before).toMatch(/src\/(cpp-calls|ts-statements)\.ts/);
    expect(text.length).toBeLessThan(before.length);
  });

  it('does the same for names with words beside them', async () => {
    const query = 'goStatementEnd goHeaderValueEnd where the statement and the header value end, is it a call';
    const text = await explore(p!, query);
    expect(text).toContain('export function goStatementEnd(code: string, at: number): number {');
    expect(text).toContain('export function goHeaderValueEnd(code: string, at: number): number {');
    expect(text).not.toContain('src/cpp-calls.ts');
    expect(text).not.toContain('src/ts-statements.ts');
    const before = await explore(p!, query, false);
    expect(before).toMatch(/src\/(cpp-calls|ts-statements)\.ts/);
    expect(text.length).toBeLessThan(before.length);
  });

  it('does the same for a list with a name the index does not have, and says which', async () => {
    const query = 'goStatementEnd goValueIsCall goMissingHelper';
    const text = await explore(p!, query);
    expect(text).toContain('export function goStatementEnd(code: string, at: number): number {');
    expect(text).toContain('export function goValueIsCall(code: string, at: number, header: boolean): boolean {');
    expect(text).not.toContain('src/cpp-calls.ts');
    expect(text).toContain('**Not in the index:** `goMissingHelper`');
  });

  it('holds a description to the cap a host sets', async () => {
    const query = 'where does a statement end and how is a call told from a value';
    const free = await explore(p!, query);
    const previous = process.env.CODEGRAPH_EXPLORE_MAX_CHARS;
    process.env.CODEGRAPH_EXPLORE_MAX_CHARS = '6000';
    let capped = '';
    try {
      capped = await explore(p!, query);
    } finally {
      if (previous === undefined) delete process.env.CODEGRAPH_EXPLORE_MAX_CHARS;
      else process.env.CODEGRAPH_EXPLORE_MAX_CHARS = previous;
    }
    expect(free.length).toBeGreaterThan(8000);
    expect(capped.length).toBeLessThan(free.length);
    // The cap is on what the answer shows; its closing notes come after it.
    expect(capped.length).toBeLessThanOrEqual(6000 + 2500);
    // Still an answer: source with line numbers, not only its frame.
    expect(capped).toMatch(/^\d+\t.*function /m);
  });

  it('answers a description, and one name among other words, exactly as before', async () => {
    for (const query of [
      'where does a statement end',
      'how is a header value read',
      'goStatementEnd statement end',
      'goStatementEnd goMissingHelper',
    ]) {
      expect(await explore(p!, query)).toBe(await explore(p!, query, false));
    }
  });
});

describe('a flow between two named functions', () => {
  let p: Project | undefined;

  beforeAll(async () => {
    p = await project({
      'src/orders.ts': [
        'export function receiveOrder(order: string): string {',
        '  return checkOrder(order.trim());',
        '}',
        '',
        'function checkOrder(order: string): string {',
        "  if (!order) throw new Error('empty order');",
        '  return storeOrder(order);',
        '}',
        '',
        'export function storeOrder(order: string): string {',
        '  return `stored:${order}`;',
        '}',
        '',
      ].join('\n'),
    });
  }, 120_000);

  afterAll(() => {
    p?.cg.destroy();
    if (p) fs.rmSync(p.dir, { recursive: true, force: true });
  });

  it('still shows the step between them, which the query did not name', async () => {
    const text = await explore(p!, 'receiveOrder storeOrder');
    expect(text).toContain('function checkOrder(order: string): string {');
    expect(text).toContain("  if (!order) throw new Error('empty order');");
    expect(text).toContain('  return storeOrder(order);');
  });
});
