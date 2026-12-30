/**
 * codegraph_explore for a query that names ONE symbol (#3407).
 *
 * "What is X?", "who calls X?", "what breaks if X changes?" arrive as a
 * one-name query. Explore used to answer them with its ranked, budget-filling
 * answer: ~25,000 characters of files that matched the name's WORDS, often
 * without the one line that uses it, and the agent then grepped and read
 * anyway. A one-symbol query now gets that symbol's definition and every line
 * that depends on it, each with its function and its text.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src/index';
import { ToolHandler, getExploreOutputBudget } from '../src/mcp/tools';
import { oneSymbolQueryName } from '../src/mcp/explore-one-symbol';

interface Project { dir: string; cg: CodeGraph }

async function project(prefix: string, files: Record<string, string>): Promise<Project> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  const cg = CodeGraph.initSync(dir);
  await cg.indexAll();
  return { dir, cg };
}

function destroy(p: Project | undefined): void {
  if (!p) return;
  p.cg.destroy();
  fs.rmSync(p.dir, { recursive: true, force: true });
}

async function explore(p: Project, query: string): Promise<string> {
  const result = await new ToolHandler(p.cg).execute('codegraph_explore', { query });
  expect(result.isError ?? false).toBe(false);
  return result.content?.[0]?.text ?? '';
}

describe('which queries name one symbol', () => {
  it.each([
    ['MODELS_MODULE_NAME', 'MODELS_MODULE_NAME'],
    ['toValidURL callers', 'toValidURL'],
    ['Engine.ServeHTTP callers', 'Engine.ServeHTTP'],
    ['`noWritten`', 'noWritten'],
    ['where is noWritten defined?', 'noWritten'],
    ['who calls toValidURL()', 'toValidURL'],
    ['what would break if BaseStorage changed', 'BaseStorage'],
  ])('%s → %s', (query, name) => {
    expect(oneSymbolQueryName(query)).toBe(name);
  });

  it.each([
    ['a flow: two names', 'mutateElement renderScene'],
    ['a question with other content words', 'how does the router dispatch requests'],
    ['no name at all', 'callers'],
    ['too short to be a name', 'ab'],
    ['a path', 'src/url.ts'],
  ])('%s → none', (_why, query) => {
    expect(oneSymbolQueryName(query)).toBeNull();
  });
});

describe('a symbol name that is also a question word', () => {
  let p: Project | undefined;
  beforeAll(async () => {
    p = await project('codegraph-word-flow-', {
      'flow.ts': [
        'export function changed() { middle(); direct(); }',
        'export function middle() { save(); }',
        'export function save() {}',
        'export function direct() {}',
        'export function elsewhere() {}',
      ].join('\n'),
    });
  }, 120_000);
  afterAll(() => destroy(p));

  it('renders the corroborated named flow rather than the one-symbol answer', async () => {
    const text = await explore(p!, 'changed save');
    expect(text).toMatch(/\*\*Flow[\s\S]*changed[\s\S]*middle[\s\S]*save/);
  });

  it('keeps one-symbol answers for prose, disconnected names, and a two-node path', async () => {
    for (const [query, name] of [
      ['what would break if save changed', 'save'],
      ['changed elsewhere', 'elsewhere'],
      ['changed direct', 'direct'],
    ]) {
      const text = await explore(p!, query);
      expect(text).toContain(`**\`${name}\`**`);
      expect(text).not.toContain('**Flow');
    }
  });
});

describe('the answer for one TypeScript symbol', () => {
  let ts: Project | undefined;
  beforeAll(async () => {
    ts = await project('codegraph-one-symbol-ts-', {
      'src/normalize.ts': [
        'export function normalize(value: string): string {',
        '  return value.trim();',
        '}',
        '',
      ].join('\n'),
      'src/url.ts': [
        "import { normalize } from './normalize';",
        '',
        'export const toValidURL = (link: string): string => {',
        '  const cleaned = normalize(link);',
        "  return cleaned.startsWith('/') ? `https://example.test${cleaned}` : cleaned;",
        '};',
        '',
      ].join('\n'),
      'src/render.ts': [
        "import { toValidURL } from './url';",
        '',
        'export function renderEmbed(link: string): string {',
        '  const src = toValidURL(link);',
        '  return `<iframe src="${src}"></iframe>`;',
        '}',
        '',
      ].join('\n'),
      'src/library.ts': [
        "import { toValidURL } from './url';",
        '',
        'export class Library {',
        '  load(url: string): Promise<Response> {',
        '    return fetch(toValidURL(url));',
        '  }',
        '}',
        '',
      ].join('\n'),
      'src/url.test.ts': [
        "import { toValidURL } from './url';",
        '',
        "describe('toValidURL', () => {",
        "  it('keeps absolute links', () => {",
        "    expect(toValidURL('https://a.test')).toBe('https://a.test');",
        '  });',
        '});',
        '',
      ].join('\n'),
      'src/constants.ts': [
        'export const SNAP_THRESHOLD = 30;',
        'export const OTHER_LIMIT = 5;',
        '',
      ].join('\n'),
      'src/snap.ts': [
        "import { SNAP_THRESHOLD } from './constants';",
        '',
        'export function snapToCenter(distance: number): boolean {',
        '  // Within SNAP_THRESHOLD pixels the text snaps to the center.',
        '  return distance < SNAP_THRESHOLD;',
        '}',
        '',
      ].join('\n'),
      'src/deep.ts': [
        'export function deepHelper(n: number): number {',
        '  return n * 2;',
        '}',
        '',
      ].join('\n'),
      'src/mid.ts': [
        "import { deepHelper } from './deep';",
        '',
        'export function mid(n: number): number {',
        '  return deepHelper(n) + 1;',
        '}',
        '',
      ].join('\n'),
      'src/mid.test.ts': [
        "import { mid } from './mid';",
        '',
        "it('adds one', () => {",
        '  expect(mid(1)).toBe(3);',
        '});',
        '',
      ].join('\n'),
      'src/widgets.ts': ['Alpha', 'Beta', 'Gamma', 'Delta'].map((name) => [
        `export class ${name}Widget {`,
        '  render(): string {',
        `    return '${name}';`,
        '  }',
        '}',
        '',
      ].join('\n')).join('\n'),
    });
  }, 120_000);
  afterAll(() => destroy(ts));

  it('shows the definition, then every caller with its function, line and text', async () => {
    const text = await explore(ts!, 'toValidURL callers');
    expect(text).toContain('**`toValidURL`** (function) — defined at `src/url.ts:3`');
    expect(text).toContain('3\texport const toValidURL = (link: string): string => {');
    expect(text).toContain('**Called by**');
    expect(text).toContain('- `renderEmbed` — `src/render.ts:4`: `const src = toValidURL(link);`');
    expect(text).toContain('- `Library.load` — `src/library.ts:5`: `return fetch(toValidURL(url));`');
    expect(text).toContain('**Calls** `normalize` (`src/normalize.ts:1`)');
  });

  it('is sized to the symbol, not to the budget', async () => {
    const text = await explore(ts!, 'toValidURL');
    const budget = getExploreOutputBudget(ts!.cg.getStats().fileCount);
    expect(text.length).toBeLessThan(budget.maxOutputChars / 4);
    // Nothing from files that only share a word with the name.
    expect(text).not.toContain('src/widgets.ts');
  });

  it('lists the sites in tests apart, by file and line, without their imports', async () => {
    const text = await explore(ts!, 'toValidURL');
    // Line 5 calls it; line 1 imports it and line 3 names it in a `describe` title.
    expect(text).toContain('plus 1 site in tests');
    expect(text).toMatch(/\*\*In tests\*\* \(1 site, 1 file\)\n- `src\/url\.test\.ts`: 5\n/);
    expect(text).not.toMatch(/Called by[^\n]*\n(?:- [^\n]*\n)*- [^\n]*url\.test\.ts/);
  });

  it('finds a constant\'s use inside a function the import alone links to the file', async () => {
    const text = await explore(ts!, 'SNAP_THRESHOLD');
    expect(text).toContain('**`SNAP_THRESHOLD`** (constant) — defined at `src/constants.ts:1`');
    expect(text).toContain('- `snapToCenter` — `src/snap.ts:5`: `return distance < SNAP_THRESHOLD;`');
    // The comment that names it is prose about it, not a use.
    expect(text).not.toContain('src/snap.ts:4');
    expect(text).toContain('**Imported or re-exported in** `src/snap.ts:1`');
  });

  it('says when tests reach a symbol only through its callers', async () => {
    const text = await explore(ts!, 'deepHelper');
    expect(text).toContain('- `mid` — `src/mid.ts:4`: `return deepHelper(n) + 1;`');
    expect(text).toMatch(/\*\*Tests\*\* — none refer to it directly; tested via callers: `src\/mid\.test\.ts`/);
  });

  it('leaves a name with more definitions than it can show to the ranked answer', async () => {
    const text = await explore(ts!, 'render');
    expect(text).not.toContain('— defined at');
    expect(text).toContain('**Exploration');
  });

  it('turns off with CODEGRAPH_EXPLORE_ONE_SYMBOL=0', async () => {
    const before = process.env.CODEGRAPH_EXPLORE_ONE_SYMBOL;
    process.env.CODEGRAPH_EXPLORE_ONE_SYMBOL = '0';
    try {
      const text = await explore(ts!, 'toValidURL');
      expect(text).not.toContain('— defined at');
      expect(text).toContain('**Exploration');
    } finally {
      if (before === undefined) delete process.env.CODEGRAPH_EXPLORE_ONE_SYMBOL;
      else process.env.CODEGRAPH_EXPLORE_ONE_SYMBOL = before;
    }
  });

  it('keeps a query that names two symbols on the ranked answer', async () => {
    const text = await explore(ts!, 'toValidURL normalize');
    expect(text).not.toContain('— defined at');
  });
});

describe('the answer for one Python class', () => {
  let py: Project | undefined;
  beforeAll(async () => {
    py = await project('codegraph-one-symbol-py-', {
      'storage/__init__.py': '',
      'storage/base.py': [
        'class BaseStorage:',
        '    def __init__(self, request):',
        '        self.request = request',
        '',
        '    def _get(self):',
        '        raise NotImplementedError',
        '',
        '    def _store(self, messages):',
        '        raise NotImplementedError',
        '',
        '    def add(self, message):',
        '        self._store([message])',
        '',
      ].join('\n'),
      'storage/cookie.py': [
        'from storage.base import BaseStorage',
        '',
        '',
        'class CookieStorage(BaseStorage):',
        '    def _get(self):',
        '        return []',
        '',
        '    def _store(self, messages):',
        '        return messages',
        '',
      ].join('\n'),
      'storage/api.py': [
        'from storage.base import BaseStorage',
        '',
        'CHOSEN = None',
        '',
        'def make_storage(request):',
        '    """Build a BaseStorage for the request.',
        '',
        '    Any BaseStorage subclass works here.',
        '    """',
        '    # BaseStorage is abstract, so a subclass is picked.',
        '    if not issubclass(CHOSEN, BaseStorage):',
        '        raise TypeError("CHOSEN must be a BaseStorage")',
        '    return CHOSEN(request)',
        '',
      ].join('\n'),
    });
  }, 120_000);
  afterAll(() => destroy(py));

  it('counts a line that names it in code, not in a docstring, comment or string', async () => {
    const text = await explore(py!, 'BaseStorage');
    expect(text).toContain('- `make_storage` — `storage/api.py:11`: `if not issubclass(CHOSEN, BaseStorage):`');
    for (const prose of [6, 8, 10, 12]) expect(text).not.toContain(`storage/api.py:${prose}\``);
  });

  it('lists each subclass with the members it redefines', async () => {
    const text = await explore(py!, 'BaseStorage');
    expect(text).toContain('**`BaseStorage`** (class) — defined at `storage/base.py:1`');
    expect(text).toContain('**Extended by** (1 site, 1 file)');
    expect(text).toMatch(/- `CookieStorage` — `storage\/cookie\.py:4`: `class CookieStorage\(BaseStorage\):` — also defines `_get`, `_store`/);
    // The class's own body is the definition, not something that depends on it.
    expect(text).toContain('12\t        self._store([message])');
  });
});

describe('the answer for a Go value another package names', () => {
  let go: Project | undefined;
  beforeAll(async () => {
    go = await project('codegraph-one-symbol-go-', {
      'go.mod': 'module example.test/app\n\ngo 1.21\n',
      'binding/query.go': 'package binding\n\ntype queryBinding struct{}\n\nfunc (queryBinding) Name() string { return "query" }\n',
      // Two build-tag variants of one variable, as gin has: the resolver can't
      // pick between them, so `binding.Query` stays unresolved.
      'binding/binding.go': '//go:build !nomsgpack\n\npackage binding\n\nvar Query = queryBinding{}\n',
      'binding/binding_nomsgpack.go': '//go:build nomsgpack\n\npackage binding\n\nvar Query = queryBinding{}\n',
      'context.go': [
        'package app',
        '',
        'import "example.test/app/binding"',
        '',
        'func BindQuery(obj any) any {',
        '\treturn use(obj, binding.Query)',
        '}',
        '',
        'func use(obj any, b any) any { return b }',
        '',
      ].join('\n'),
    });
  }, 120_000);
  afterAll(() => destroy(go));

  it('follows a value that holds the type to the code that uses it', async () => {
    const text = await explore(go!, 'queryBinding');
    expect(text).toContain('**Instantiated by** (2 sites, 2 files)');
    expect(text).toMatch(/- `Query` — `binding\/binding\.go:5`: `var Query = queryBinding\{\}`\n  - `Query` is used by `BindQuery` \(`context\.go:6`\)/);
    // A method's receiver names the type it belongs to; that's not a use.
    expect(text).not.toContain('`queryBinding.Name` —');
  });

  it('counts `binding.Query` as a use of `Query` though the resolver left it unlinked', async () => {
    const text = await explore(go!, 'Query');
    expect(text).toContain('2 definitions named `Query`');
    expect(text).toContain('- `BindQuery` — `context.go:6`: `return use(obj, binding.Query)`');
  });
});

describe('the answer for one Rust function with unit tests', () => {
  let rs: Project | undefined;
  beforeAll(async () => {
    rs = await project('codegraph-one-symbol-rs-', {
      'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
      'src/lib.rs': 'pub mod store;\npub mod api;\n',
      'src/store.rs': [
        'pub fn create_note() -> u32 { 1 }',
        '',
        '#[cfg(test)]',
        'mod tests {',
        '    use super::*;',
        '    #[test]',
        '    fn checks_create_note() { let n = create_note(); assert_eq!(n, 1); }',
        '}',
        '',
      ].join('\n'),
      'src/api.rs': [
        'use crate::store::create_note;',
        'pub fn handler() -> u32 { create_note() }',
        '',
      ].join('\n'),
    });
  }, 120_000);
  afterAll(() => destroy(rs));

  it('counts a caller in a #[cfg(test)] module as a test, and production callers apart', async () => {
    const text = await explore(rs!, 'create_note');
    expect(text).toMatch(/\*\*Called by\*\* \(1 site, 1 file\)\n- `handler` — `src\/api\.rs:2`/);
    // Each test by name with its lines: "who calls it?" about tests is a list of tests.
    expect(text).toMatch(/\*\*In tests\*\* \(1 site, 1 file\)\n- `src\/store\.rs`: `checks_create_note` \(7\)/);
  });
});

/**
 * A dotted name that only a test's stand-in defines under that spelling
 * (#3428). `res.send = function send(body) {…}` is the project's `send`; a test
 * that builds `var res = { send: function (val) {…} }` defines a `res.send`
 * of its own, and that is the only node the dotted name finds. Answered as one
 * symbol, the test's mock was the whole answer and the project's function was
 * not mentioned.
 */
describe('a dotted name that only a test mock spells', () => {
  let p: Project | undefined;

  beforeAll(async () => {
    p = await project('codegraph-one-symbol-mock-', {
      'lib/response.js': [
        'var res = Object.create(null);',
        '',
        'res.send = function send(body) {',
        '  return body;',
        '};',
        '',
        'res.json = function json(obj) {',
        '  return this.send(JSON.stringify(obj));',
        '};',
        '',
        'module.exports = res;',
        '',
      ].join('\n'),
      'test/router.js': [
        'var res = {',
        '  send: function (val) {',
        '    return val;',
        '  }',
        '};',
        '',
        "res.send('x');",
        '',
        'var fake = {',
        '  onlyInTests: function (val) {',
        '    return val;',
        '  }',
        '};',
        '',
        "fake.onlyInTests('y');",
        '',
      ].join('\n'),
    });
  }, 120_000);

  afterAll(() => destroy(p));

  it('answers with the project\'s own definition, not only the mock', async () => {
    const text = await explore(p!, 'res.send');
    expect(text).toContain('lib/response.js');
    expect(text).toContain('res.send = function send(body) {');
    expect(text).not.toMatch(/defined at `test\/router\.js:\d+`; no references outside tests/);
  });

  it('still answers a dotted name that really is defined only in tests as that one symbol', async () => {
    const text = await explore(p!, 'fake.onlyInTests');
    expect(text).toMatch(/\*\*`fake\.onlyInTests`\*\* \(function\) — defined at `test\/router\.js:\d+`/);
  });
});


/**
 * A linked function's other lines that name the definition are sites too (a
 * type annotation beside the call, a second read of a constant). A line that
 * names an attribute, a field or a member of something else that is only
 * spelled the same is not (#3431): `self.prompt` is not the function `prompt`.
 */
describe('a line that names an attribute spelled like the definition', () => {
  const projects: Project[] = [];
  const build = async (prefix: string, files: Record<string, string>): Promise<Project> => {
    const p = await project(prefix, files);
    projects.push(p);
    return p;
  };
  const text = (...lines: string[]): string => lines.join('\n') + '\n';
  /** The lines under one heading of the answer, e.g. "Used by". */
  const listed = (answer: string, heading: string): string[] => {
    const lines = answer.split('\n');
    const at = lines.findIndex((l) => l.startsWith(`**${heading}**`));
    if (at < 0) return [];
    const out: string[] = [];
    for (let i = at + 1; i < lines.length && lines[i]!.startsWith('- '); i++) out.push(lines[i]!);
    return out;
  };

  afterAll(() => { for (const p of projects) destroy(p); });

  it('does not count `self.prompt` as a use of the function `prompt` (the report)', async () => {
    const p = await build('codegraph-one-symbol-attr-py-', {
      'pkg/__init__.py': '',
      'pkg/termui.py': text('def prompt(text):', '    return input(text)'),
      'pkg/core.py': text(
        'from .termui import prompt',
        '',
        '',
        'class Option:',
        '    def __init__(self, text):',
        '        self.prompt = text',
        '',
        '    def prompt_for_value(self):',
        '        assert self.prompt is not None',
        '        label = self.prompt.strip()',
        '        return prompt(label)',
      ),
    });
    const answer = await explore(p, 'prompt');
    expect(answer).toContain('1 site in 1 file depends on it');
    expect(listed(answer, 'Called by')).toEqual([expect.stringContaining('`pkg/core.py:11`: `return prompt(label)`')]);
    expect(listed(answer, 'Used by')).toEqual([]);
    expect(answer).not.toContain('self.prompt');
  }, 120_000);

  it('keeps a type annotation, a second read and a spread; drops a member of another value (TypeScript)', async () => {
    const p = await build('codegraph-one-symbol-attr-ts-', {
      'src/widget.ts': text('export class Widget {', '  size = 1;', '}', '', 'export const MAX_ITEMS = 10;'),
      'src/use.ts': text(
        "import { MAX_ITEMS, Widget } from './widget';",
        '',
        'export function build(holder: any): number {',
        '  const first = new Widget();',
        '  const second: Widget = first;',
        '  return holder.Widget + holder?.Widget + second.size;',
        '}',
        '',
        'export function clamp(n: number, box: any): number {',
        '  if (n > MAX_ITEMS) return 0;',
        '  const again = MAX_ITEMS + 1;',
        '  const rest = [...[MAX_ITEMS]];',
        '  return box.MAX_ITEMS + again + rest.length;',
        '}',
      ),
    });
    const widget = await explore(p, 'Widget');
    expect(listed(widget, 'Instantiated by')).toEqual([expect.stringContaining('`src/use.ts:4`')]);
    expect(listed(widget, 'Used by')).toEqual([expect.stringContaining('`src/use.ts:5`: `const second: Widget = first;`')]);
    const max = await explore(p, 'MAX_ITEMS');
    expect(listed(max, 'Used by').map((l) => /`src\/use\.ts:(\d+)`/.exec(l)?.[1])).toEqual(['10', '11', '12']);
  }, 120_000);

  it('keeps a use written with the definition\'s package or module in front (Go, Rust)', async () => {
    const go = await build('codegraph-one-symbol-attr-go-', {
      'go.mod': text('module example.com/app', '', 'go 1.21'),
      'binding/binding.go': text('package binding', '', 'func Query(s string) string { return s }'),
      'app/app.go': text(
        'package app',
        '',
        'import "example.com/app/binding"',
        '',
        'type Ctx struct{ Query string }',
        '',
        'func Run(c Ctx) string {',
        '\ta := binding.Query("x")',
        '\tf := binding.Query',
        '\treturn a + f("y") + c.Query',
        '}',
      ),
    });
    const query = await explore(go, 'Query');
    expect(query).toContain('2 sites in 1 file depend on it');
    expect(listed(query, 'Used by')).toEqual([expect.stringContaining('`app/app.go:9`: `f := binding.Query`')]);

    const rust = await build('codegraph-one-symbol-attr-rs-', {
      'Cargo.toml': text('[package]', 'name = "app"', 'version = "0.1.0"', 'edition = "2021"'),
      'src/limits.rs': text('pub const LIMIT: usize = 5;'),
      'src/main.rs': text(
        'mod limits;',
        'use limits::LIMIT;',
        '',
        'struct Cfg { size: usize }',
        '',
        'fn total(c: &Cfg, other: &Other) -> usize {',
        '    let mut n = 0;',
        '    for i in 0..LIMIT { n += i; }',
        '    let again = limits::LIMIT;',
        '    n + again + c.size + other.LIMIT',
        '}',
        '',
        'struct Other { LIMIT: usize }',
        '',
        'fn main() {}',
      ),
    });
    const limit = await explore(rust, 'LIMIT');
    const used = listed(limit, 'Used by').map((l) => /`src\/main\.rs:(\d+)`/.exec(l)?.[1]);
    expect(used).toContain('8'); // a range's end: `0..LIMIT`
    expect(used).toContain('9'); // through its module: `limits::LIMIT`
    expect(used).not.toContain('10'); // a field of another value: `other.LIMIT`
  }, 120_000);

  it('drops an instance variable and a `->` member (Ruby, C++)', async () => {
    const ruby = await build('codegraph-one-symbol-attr-rb-', {
      'lib/termui.rb': text('def prompt(text)', '  text', 'end'),
      'lib/option.rb': text(
        "require_relative 'termui'",
        '',
        'class Option',
        '  def ask(label)',
        '    @prompt = label',
        '    value = prompt(label)',
        '    value + @prompt',
        '  end',
        'end',
      ),
    });
    const rb = await explore(ruby, 'prompt');
    expect(rb).toContain('1 site in 1 file depends on it');
    expect(listed(rb, 'Used by')).toEqual([]);

    const cpp = await build('codegraph-one-symbol-attr-cpp-', {
      'src/termui.h': text('#pragma once', 'int prompt(int x);'),
      'src/termui.cpp': text('#include "termui.h"', 'int prompt(int x) { return x; }'),
      'src/use.cpp': text(
        '#include "termui.h"',
        '',
        'struct Opt { int prompt; };',
        '',
        'int ask(Opt* o, Opt& r) {',
        '    int a = prompt(1);',
        '    int b = o->prompt;',
        '    int c = r.prompt;',
        '    int d = ::prompt(2);',
        '    return a + b + c + d;',
        '}',
      ),
    });
    const cc = await explore(cpp, 'prompt');
    expect(listed(cc, 'Called by').map((l) => /`src\/use\.cpp:(\d+)`/.exec(l)?.[1])).toEqual(['6', '9']);
    expect(listed(cc, 'Used by')).toEqual([]);
  }, 120_000);
});
