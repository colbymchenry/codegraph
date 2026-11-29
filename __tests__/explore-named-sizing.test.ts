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
import { MIN_EXPLORE_CAP_CHARS, ToolHandler, cappedExploreBudget, getExploreOutputBudget, namedSymbolsShown, showsEveryNamedSymbol, sizedToNamedSymbols } from '../src/mcp/tools';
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

/**
 * What the sizing must never cost: a definition the query named.
 *
 * Measured before a release, over a project for each language, framework,
 * router and bridge the README lists (412 projects, 668 questions naming two
 * to eight of a project's own symbols): the sized answer had lost a definition
 * the unsized one showed in 161 of them, and 89 came back as "No relevant code
 * found". Each shape below is one of the ways it happened.
 */
describe('a named symbol is never lost to the sizing', () => {
  let p: Project | undefined;

  const ROUTES = Array.from({ length: 8 }, (_, i) => `route${i * 19}`);
  const PARTS = Array.from({ length: 8 }, (_, i) => `PartShape${i}`);

  /** A name, and the first line of what it defines. */
  const FIRST_LINE: Record<string, string> = {
    Thing10: 'export class Thing10 {',
    Thing42: 'export class Thing42 {',
    MEMBER_0: '  MEMBER_0,',
    MEMBER_191: '  MEMBER_191,',
    Handle3: 'func Handle3(name string) string {',
    Handle41: 'func Handle41(name string) string {',
    sha256Hex: 'export function sha256Hex(text: string): string {',
    base64Url: 'export function base64Url(text: string): string {',
    Ledger: 'export class Ledger {',
    entry7: '  entry7(amount: number): number {',
    entry310: '  entry310(amount: number): number {',
    Nav: 'export function Nav(router: Router): Router {',
    go103: "  const go103 = () => router.push('/x103');",
    parseToken: 'export function parseToken(raw: string): string {',
    expire_token: 'export function expire_token(raw: string): string {',
    validate: 'export function validate(raw: string): boolean {',
    Big: 'object Big {',
    step8: '  def step8(name: String): String = {',
    step21: '  def step21(name: String): String = {',
    ...Object.fromEntries(ROUTES.map((name) => [name, `export const ${name} = makeRoute('/${name}');`])),
  };

  beforeAll(async () => {
    p = await project({
      // Names that are a capital, lowercase letters and a digit: no pattern that
      // reads names out of a query reads these, and the word search an anchored
      // query leaves off was all that found them. Each answer was "No relevant
      // code found".
      'src/things.ts': Array.from({ length: 80 }, (_, i) => [
        `export class Thing${i} {`,
        '  constructor(private readonly name: string) {}',
        '  label(): string {',
        `    return this.name + '${i}';`,
        '  }',
        '}',
        '',
      ].join('\n')).join('\n'),
      'native/members.c': [
        'enum member {',
        ...Array.from({ length: 200 }, (_, i) => `  MEMBER_${i},`),
        '};',
        '',
        'int member_count(void) {',
        '  return 200;',
        '}',
        '',
      ].join('\n'),
      'svc/handlers.go': [
        'package svc',
        '',
        ...Array.from({ length: 60 }, (_, i) => [
          `func Handle${i}(name string) string {`,
          `\treturn name + "${i}"`,
          '}',
          '',
        ].join('\n')),
      ].join('\n'),
      'src/hash.ts': [
        'export function sha256Hex(text: string): string {',
        "  return text.split('').reverse().join('');",
        '}',
        '',
        'export function base64Url(text: string): string {',
        '  return sha256Hex(text).toLowerCase();',
        '}',
        '',
      ].join('\n'),
      // A class that is most of a file too large to show whole: its range is
      // never rendered, so nothing showed where it begins.
      'src/ledger.ts': [
        'export class Ledger {',
        ...Array.from({ length: 400 }, (_, i) => [
          `  entry${i}(amount: number): number {`,
          `    return amount + ${i};`,
          '  }',
          '',
        ].join('\n')),
        '}',
        '',
      ].join('\n'),
      // A function that is most of its file, named beside one of the functions in it.
      'src/nav.ts': [
        'interface Router { push(path: string): void }',
        '',
        'export function Nav(router: Router): Router {',
        ...Array.from({ length: 220 }, (_, i) => `  const go${i} = () => router.push('/x${i}');`),
        ...Array.from({ length: 220 }, (_, i) => `  go${i}();`),
        '  return router;',
        '}',
        '',
      ].join('\n'),
      // Many one-line definitions in one large file.
      'src/routes.ts': [
        'function makeRoute(path: string): { path: string } {',
        '  return { path };',
        '}',
        '',
        ...Array.from({ length: 160 }, (_, i) => [
          `export const route${i} = makeRoute('/route${i}');`,
          `function page${i}(): string { return 'page ${i}'; }`,
        ].join('\n')),
        '',
      ].join('\n'),
      // Names that are one lowercase word, as C, Go, Python, Ruby and Rust
      // write them, and one that is a word a question is asked with.
      'src/tokens.ts': [
        'export function parseToken(raw: string): string {',
        '  return raw.trim();',
        '}',
        '',
        'export function expire_token(raw: string): string {',
        "  return validate(raw) ? '' : raw;",
        '}',
        '',
        'export function validate(raw: string): boolean {',
        '  return raw.length > 0;',
        '}',
        '',
        'export function use(raw: string): string {',
        '  return raw;',
        '}',
        '',
      ].join('\n'),
      // Eight types in eight files, each used by more code than fits beside it.
      ...Object.fromEntries(PARTS.map((name, i) => [`src/parts/part${i}.ts`, [
        `export interface ${name} {`,
        '  id: string;',
        `  size${i}: number;`,
        '}',
        '',
        ...Array.from({ length: 30 }, (_, k) => [
          `export function part${i}Step${k}(shape: ${name}): number {`,
          `  return shape.size${i} + ${k};`,
          '}',
          '',
        ].join('\n')),
      ].join('\n')])),
      // A container the index holds as a module, not a class.
      'app/Big.scala': [
        'object Big {',
        ...Array.from({ length: 300 }, (_, i) => [
          `  def step${i}(name: String): String = {`,
          `    name + "${i}"`,
          '  }',
          '',
        ].join('\n')),
        '}',
        '',
      ].join('\n'),
    });
  }, 120_000);

  afterAll(() => {
    p?.cg.destroy();
    if (p) fs.rmSync(p.dir, { recursive: true, force: true });
  });

  const names = (query: string) => namedSymbolAnchors(p!.cg, query)?.names ?? null;
  const shown = (answer: string, query: string) => query.split(' ').filter((word) => word in FIRST_LINE && answer.includes(FIRST_LINE[word]!));

  it.each([
    ['classes named with a digit', 'Thing10 Thing42'],
    ['the same, among words', 'how does Thing10 differ from Thing42'],
    ['members of a C enum', 'MEMBER_0 MEMBER_191'],
    ['exported Go functions named with a digit', 'Handle3 Handle41'],
    ['a digit inside a camel-case name', 'sha256Hex base64Url'],
    ['a class that is most of its file', 'Ledger entry7 entry310'],
    ['a function that is most of its file', 'Nav go103'],
    ['eight one-line definitions in a large file', ROUTES.join(' ')],
    ['a lowercase name beside two written like code', 'parseToken expire_token validate'],
    ['a container the index holds as a module', 'Big step8 step21'],
  ])('shows every definition named: %s', async (_shape, query) => {
    const asked = query.split(' ').filter((word) => word in FIRST_LINE);
    expect(asked.length).toBeGreaterThanOrEqual(2);
    expect(names(query)).toEqual(expect.arrayContaining(asked));
    const text = await explore(p!, query);
    expect(text).not.toContain('No relevant code found');
    expect(shown(text, query), query).toEqual(asked);
    // Where the names stand for little code the answer is no larger than the
    // query had without the sizing. A named container that is most of a large
    // file keeps the tier's whole budget, as any large named symbol does, and
    // may use more of it than the word search did.
    const before = await explore(p!, query, false);
    if (!asked.some((name) => name === 'Ledger' || name === 'Big')) expect(text.length).toBeLessThanOrEqual(before.length);
    const tier = getExploreOutputBudget(p!.cg.getStats().fileCount);
    expect(text.length).toBeLessThanOrEqual(tier.maxOutputChars + 2500);
  });

  it('takes a module or a namespace for a name, and a lowercase word once a query is anchored', () => {
    expect(names('Big step8 step21')).toEqual(['Big', 'step8', 'step21']);
    // A lowercase word the index defines is a name beside two written like code,
    expect(names('parseToken expire_token validate')).toEqual(['parseToken', 'expire_token', 'validate']);
    // never the reason a query is anchored,
    expect(names('parseToken validate')).toBeNull();
    expect(names('validate use')).toBeNull();
    // and never a word a question is asked with, though a function has that name.
    expect(names('how does parseToken use expire_token')).toEqual(['parseToken', 'expire_token']);
    // It does not count toward the cap on names: the query is as anchored as it was.
    const eight = Array.from({ length: MAX_NAMED_SYMBOLS }, (_, i) => `Thing${i}`);
    expect(names([...eight, 'validate'].join(' '))).toEqual([...eight, 'validate']);
    expect(names([...eight, 'Thing50', 'validate'].join(' '))).toBeNull();
    // Every token written like code is looked up as an exact name, an anchor or not.
    expect(namedSymbolAnchors(p!.cg, 'Thing10 Thing42 goMissing9 validate')?.written).toEqual(['Thing10', 'Thing42', 'goMissing9']);
  });

  it('checks the finished answer for the first line of each name', () => {
    const def = (name: string, filePath: string, startLine: number): Node => ({ name, filePath, startLine, endLine: startLine + 2 } as Node);
    const emitted = [{ path: 'a.ts', ranges: [{ start: 10, end: 30 }] }];
    expect(showsEveryNamedSymbol([def('one', 'a.ts', 10), def('two', 'a.ts', 30)], emitted)).toBe(true);
    expect(showsEveryNamedSymbol([def('one', 'a.ts', 10), def('two', 'a.ts', 31)], emitted)).toBe(false);
    expect(showsEveryNamedSymbol([def('one', 'a.ts', 10), def('two', 'b.ts', 12)], emitted)).toBe(false);
    // A name with two definitions is shown by either.
    expect(showsEveryNamedSymbol([def('one', 'b.ts', 5), def('one', 'a.ts', 12)], emitted)).toBe(true);
    // What the session holds of a file counts beside what this answer sends.
    expect(showsEveryNamedSymbol([def('one', 'a.ts', 10), def('two', 'a.ts', 50)], [...emitted, { path: 'a.ts', ranges: [{ start: 44, end: 60 }] }])).toBe(true);
    expect(showsEveryNamedSymbol([], emitted)).toBe(true);
    // Which names an answer shows is what two answers are compared by.
    expect([...namedSymbolsShown([def('one', 'a.ts', 10), def('two', 'a.ts', 31), def('three', 'b.ts', 1)], emitted)]).toEqual(['one']);
  });

  it('shows no less of what was named than the answer without the sizing did', async () => {
    for (const query of [
      'Nav go103',
      ROUTES.join(' '),
      'Ledger entry7 entry310',
      'Thing10 Thing42',
      'route0 page80 route159',
      'MEMBER_0 MEMBER_191 member_count',
    ]) {
      const text = await explore(p!, query);
      const before = await explore(p!, query, false);
      expect(shown(text, query), query).toEqual(expect.arrayContaining(shown(before, query)));
    }
  });

  it('gives every file a named symbol is defined in a place in the answer', async () => {
    // Eight names defined in eight files, in a project whose answers hold four
    // files by default: the general answer shows the four it ranks first.
    const query = PARTS.join(' ');
    expect(getExploreOutputBudget(p!.cg.getStats().fileCount).defaultMaxFiles).toBeLessThan(PARTS.length);
    const text = await explore(p!, query);
    for (const name of PARTS) expect(text, name).toContain(`export interface ${name} {`);
    const before = await explore(p!, query, false);
    expect(PARTS.filter((name) => before.includes(`export interface ${name} {`)).length).toBeLessThan(PARTS.length);
    // Showing all eight costs what eight definitions cost, and no more than the tier allows.
    expect(text.length).toBeLessThanOrEqual(getExploreOutputBudget(p!.cg.getStats().fileCount).maxOutputChars + 2500);
    // A file count the caller passes is the caller's to keep.
    const result = await new ToolHandler(p!.cg).execute('codegraph_explore', { query, maxFiles: 2 });
    const two = result.content?.[0]?.text ?? '';
    expect(PARTS.filter((name) => two.includes(`export interface ${name} {`)).length).toBeLessThanOrEqual(2);
  });

  it('still leaves a query with no name written like code to the general answer', async () => {
    for (const query of ['validate use', 'parseToken validate', 'how are tokens validated']) {
      expect(await explore(p!, query)).toBe(await explore(p!, query, false));
    }
  });
});

/**
 * SECURITY (#383). A key in a properties or YAML file is a symbol, so a query
 * can name it; its line on disk is `key = <value>`, and the value is routinely
 * a secret. The first version of "every file a named symbol is defined in has a
 * place in the answer" gave the key's file a place and printed the value.
 */
describe('a config key an anchored query names', () => {
  let p: Project | undefined;
  const SECRET = 'sk-live-NEVER-SHOWN-7c1e';

  beforeAll(async () => {
    p = await project({
      // Spring is detected from this, and its config files are then read for keys.
      'pom.xml': '<project><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter</artifactId></dependency></dependencies></project>',
      'src/main/java/com/example/TokenConfig.java': [
        'package com.example;',
        'import org.springframework.beans.factory.annotation.Value;',
        'public class TokenConfig {',
        '  @Value("${app.api.token}") private String apiToken;',
        '}',
        '',
      ].join('\n'),
      'src/main/resources/application.properties': `server.port=8080\napp.api.token=${SECRET}\n`,
    });
  }, 120_000);

  afterAll(() => {
    p?.cg.destroy();
    if (p) fs.rmSync(p.dir, { recursive: true, force: true });
  });

  it('is an anchor to search by, and its file is never rendered', async () => {
    const query = 'TokenConfig apiToken app.api.token';
    const anchors = namedSymbolAnchors(p!.cg, query);
    // Non-vacuous: the key is one of the names the query is anchored on.
    expect(anchors?.defs.map((def) => def.filePath)).toContain('src/main/resources/application.properties');
    for (const sizing of [true, false]) {
      const text = await explore(p!, query, sizing);
      expect(text).toContain('public class TokenConfig {');
      expect(text).not.toContain(SECRET);
    }
  });
});
