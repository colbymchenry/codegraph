/**
 * A named object literal owns its function members (#2300). Members used to
 * become nodes only when the object was an `export const`; a plain `const`, an
 * object inside an IIFE and one hung on a path (`window.WS = {…}`) produced
 * none, so script-tag JavaScript was nearly invisible and the calls inside a
 * member were credited to the enclosing constant (or lost).
 *
 * Now each member is a `function` node qualified under its owner
 * (`store::shorthand`, `window.WS::wsM`), the calls written in it are its own,
 * and the calls that reach it — `App.init()`, `window.App.init()`, a sibling's
 * `this.render()`, `App.utils.pad()`, a classic script's `WS.wsM()` from
 * another file — resolve to it. A bare `init()` never does.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { getKernel, resetKernelForTests } from '../src/extraction/kernel';
import { buildDeadCodeReport } from '../src/graph/dead-code';

const kernelBuilt = fs.existsSync(path.join(__dirname, '../codegraph-kernel/prebuilds',
  `${process.platform}-${process.arch}`, 'codegraph-kernel.node'));

describe.each(['native', 'wasm'].filter((backend) => backend === 'wasm' || kernelBuilt))(
  'object-literal members (%s, #2300)', (backend) => {
  let dir: string;
  let cg: CodeGraph | undefined;

  beforeEach(() => {
    vi.stubEnv('CODEGRAPH_KERNEL', backend === 'wasm' ? '0' : '1');
    vi.stubEnv('CODEGRAPH_KERNEL_LANGS', 'all');
    resetKernelForTests();
    if (backend === 'native') expect(getKernel()).not.toBeNull();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-2300-'));
  });

  afterEach(() => {
    cg?.close();
    cg = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    resetKernelForTests();
  });

  async function index(files: Record<string, string>): Promise<CodeGraph> {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body);
    }
    cg = await CodeGraph.init(dir, { index: true });
    return cg;
  }

  /** The one node with this qualified name (in `file`, when several share it). */
  function node(g: CodeGraph, qualifiedName: string, file?: string) {
    const found = g.getNodesByQualifiedName(qualifiedName).filter((n) => !file || n.filePath === file);
    expect(found, qualifiedName).toHaveLength(1);
    return found[0]!;
  }
  /** The qualified names at the other end of a node's `calls` edges. */
  const calls = (g: CodeGraph, id: string, direction: 'in' | 'out') =>
    (direction === 'in' ? g.getIncomingEdges(id) : g.getOutgoingEdges(id))
      .filter((e) => e.kind === 'calls')
      .map((e) => g.getNode(direction === 'in' ? e.source : e.target)!.qualifiedName)
      .sort();
  const callers = (g: CodeGraph, qn: string, file?: string) => calls(g, node(g, qn, file).id, 'in');
  const callees = (g: CodeGraph, qn: string, file?: string) => calls(g, node(g, qn, file).id, 'out');

  describe('documented data members of a named literal (#3408)', () => {
    /** The data-member nodes of a file, in source order. */
    const members = (g: CodeGraph, file: string) =>
      g.getNodesInFile(file).filter((n) => n.kind === 'field')
        .sort((a, b) => a.startLine - b.startLine || a.startColumn - b.startColumn);
    const names = (g: CodeGraph, file: string) => members(g, file).map((n) => n.qualifiedName);
    const padding = (count: number) => Array.from({ length: count }, (_, i) => `  padding${i}: ${i},`);

    it('finds the issue\'s member by its comment and by its name, past the owner\'s signature', async () => {
      const g = await index({
        'a.ts': [
          'export const LONG_CFG = {',
          '  alphaField: 1,', '  betaField: 2,', '  gammaField: 3,', '  deltaField: 4,', '  epsilonField: 5,', '  zetaField: 6,',
          '  /** zzdeeptoken 深在对象字面量里 */',
          '  omegaField: 7,',
          '} as const;',
        ].join('\n'),
      });
      const omega = node(g, 'LONG_CFG::omegaField');
      expect(omega).toMatchObject({ kind: 'field', name: 'omegaField', startLine: 9, signature: '= 7' });
      expect(omega.docstring).toBe('zzdeeptoken 深在对象字面量里');
      for (const query of ['zzdeeptoken', 'omegaField', '深在对象字面量里']) {
        expect(g.searchNodes(query).map(({ node: n }) => n.qualifiedName), query).toContain('LONG_CFG::omegaField');
      }
      // Explore reaches it by its comment, though members are not what it looks for first.
      expect((await g.findRelevantContext('zzdeeptoken')).nodes.has(omega.id)).toBe(true);
      expect((await g.findRelevantContext('深在对象字面量里')).nodes.has(omega.id)).toBe(true);
      // Only the member someone wrote a comment for, and the owner keeps its short signature.
      expect(names(g, 'a.ts')).toEqual(['LONG_CFG::omegaField']);
      expect(node(g, 'LONG_CFG').signature!.length).toBeLessThanOrEqual(105);
    });

    it('gives a node to a commented member only, however long the literal', async () => {
      const g = await index({
        'plain.ts': [
          'export const SHORT_CFG = {',
          '  /** zzshallowtoken */',
          '  alphaField: 1,',
          '  betaField: 2,',
          '} as const;',
          'export const PLAIN = { one: 1, two: 2 };',
          'export const LONG_PLAIN = {',
          ...padding(300),
          '};',
        ].join('\n'),
      });
      expect(names(g, 'plain.ts')).toEqual(['SHORT_CFG::alphaField']);
      expect(node(g, 'SHORT_CFG::alphaField').docstring).toBe('zzshallowtoken');
    });

    it('keeps a nested member\'s whole path, giving a node to what holds it only when something under it has one', async () => {
      const g = await index({
        'settings.ts': [
          'export const SETTINGS = {',
          '  featureFlags: {',
          '    /** Show the new billing page. */',
          '    billingRedesignEnabled: false,',
          '    limits: {',
          '      burst: {',
          '        /** How many at once. */',
          '        size: 5,',
          '        other: 1,',
          '      },',
          '    },',
          '    /** Second of its level, under the holder the first one made. */',
          '    searchV2Enabled: true,',
          '  },',
          '  plainGroup: { nothing: { documented: 1 } },',
          '  /** A commented member that holds a literal. */',
          '  retry: {',
          '    /** Attempts before giving up. */',
          '    attempts: 3,',
          '    delayMs: 200,',
          '  },',
          '};',
        ].join('\n'),
      });
      expect(names(g, 'settings.ts')).toEqual([
        'SETTINGS::featureFlags',
        'SETTINGS::featureFlags::billingRedesignEnabled',
        'SETTINGS::featureFlags::limits',
        'SETTINGS::featureFlags::limits::burst',
        'SETTINGS::featureFlags::limits::burst::size',
        'SETTINGS::featureFlags::searchV2Enabled',
        'SETTINGS::retry',
        'SETTINGS::retry::attempts',
      ]);
      expect(node(g, 'SETTINGS::featureFlags::billingRedesignEnabled').docstring).toBe('Show the new billing page.');
      // A holder has no comment and no value of its own to show; a member with a value shows it.
      expect(node(g, 'SETTINGS::featureFlags')).toMatchObject({ kind: 'field', startLine: 2 });
      expect(node(g, 'SETTINGS::featureFlags').docstring ?? null).toBeNull();
      expect(node(g, 'SETTINGS::featureFlags').signature ?? null).toBeNull();
      expect(node(g, 'SETTINGS::retry').docstring).toBe('A commented member that holds a literal.');
      expect(node(g, 'SETTINGS::featureFlags::limits::burst::size').signature).toBe('= 5');
      // Each node is contained by the one above it.
      const parentOf = (qn: string) => g.getIncomingEdges(node(g, qn).id).filter((e) => e.kind === 'contains').map((e) => g.getNode(e.source)!.qualifiedName);
      expect(parentOf('SETTINGS::featureFlags::limits::burst::size')).toEqual(['SETTINGS::featureFlags::limits::burst']);
      expect(parentOf('SETTINGS::featureFlags::searchV2Enabled')).toEqual(['SETTINGS::featureFlags']);
      expect(parentOf('SETTINGS::featureFlags')).toEqual(['SETTINGS']);
    });

    it('follows a literal nested deep, and every commented member of a long one', async () => {
      const levels = 20;
      const deep = [
        'export const DEEP = {',
        ...Array.from({ length: levels }, (_, i) => `${'  '.repeat(i + 1)}level${i}: {`),
        `${'  '.repeat(levels + 1)}/** zzbottom */`,
        `${'  '.repeat(levels + 1)}bottom: 1,`,
        ...Array.from({ length: levels }, (_, i) => `${'  '.repeat(levels - i)}},`),
        '};',
      ].join('\n');
      const many = ['export const MANY = {', ...Array.from({ length: 600 }, (_, i) => `  /** Step ${i}. */\n  step${i}: ${i},`), '};'].join('\n');
      const g = await index({ 'deep.ts': deep, 'many.ts': many });
      const path20 = Array.from({ length: levels }, (_, i) => `level${i}`).join('::');
      expect(node(g, `DEEP::${path20}::bottom`).docstring).toBe('zzbottom');
      expect(names(g, 'deep.ts')).toHaveLength(levels + 1);
      // No count is too many: each is a comment somebody wrote.
      const all = names(g, 'many.ts');
      expect(all).toHaveLength(600);
      expect([all[0], all[599]]).toEqual(['MANY::step0', 'MANY::step599']);
      expect(node(g, 'MANY::step599').docstring).toBe('Step 599.');
    });

    it('reads a literal through `as const`, `satisfies` and parentheses', async () => {
      const g = await index({
        'wrapped.ts': [
          'type T = Record<string, number>;',
          'export const A = {', '  /** zzaswrapped */', '  one: 1,', '} as const;',
          'export const B = {', '  /** zzsatisfies */', '  two: 2,', '} satisfies T;',
          'export const C = ({', '  /** zzparens */', '  three: 3,', '});',
          'export const D = ({', '  /** zzboth */', '  four: 4,', '} as const) satisfies T;',
          'let E = {', '  // zzlinecomment', '  five: 5,', '};',
        ].join('\n'),
        'plain.js': ['var F = {', '  /** zzjavascript */', '  six: 6,', '};', 'module.exports = F;'].join('\n'),
      });
      expect(names(g, 'wrapped.ts')).toEqual(['A::one', 'B::two', 'C::three', 'D::four', 'E::five']);
      expect(node(g, 'E::five').docstring).toBe('zzlinecomment');
      expect(names(g, 'plain.js')).toEqual(['F::six']);
    });

    it('takes only keys that read as names, and never a function member, a row of an array or a local', async () => {
      const doc = (line: string) => [`  /** zzdoc for ${line.trim().slice(0, 12).replace(/[^A-Za-z]/g, '')} */`, line];
      const g = await index({
        'keys.ts': [
          'const other = { z: 1 };',
          'export const TABLE = {',
          ...doc("  'snake_case_key': 1,"),
          ...doc("  'en-US': 2,"),
          ...doc("  '/checkout': 3,"),
          ...doc('  42: 4,'),
          ...doc('  [other.z]: 5,'),
          ...doc('  ...other,'),
          ...doc('  other,'),
          ...doc('  handler() { return 1; },'),
          ...doc('  arrow: () => 2,'),
          "  rows: [",
          "    /** zzrowdoc */",
          "    { pathInRow: '/', /** zzinrow */ nameInRow: 'home' },",
          "  ],",
          ...doc('  $dollar: 6,'),
          '};',
          'export function local() {',
          '  const INNER = {',
          '    /** zzlocaltoken */',
          '    innerField: 1,',
          '  };',
          '  return INNER;',
          '}',
        ].join('\n'),
      });
      expect(names(g, 'keys.ts')).toEqual(['TABLE::snake_case_key', 'TABLE::$dollar']);
      // The function members are the function nodes they always were (#2300), and nothing else.
      expect(node(g, 'TABLE::handler').kind).toBe('function');
      expect(node(g, 'TABLE::arrow').kind).toBe('function');
      expect(g.getNodesInFile('keys.ts').filter((n) => /InRow|innerField/.test(n.name))).toEqual([]);
    });

    it('tells a comment from the `//` of a URL, a string or a pattern, and reads one written comma-first', async () => {
      const g = await index({
        'urls.ts': [
          // No comment anywhere in it: never walked.
          'export const PLAIN_LINKS = {',
          "  home: 'https://example.test/home',",
          "  docs: 'http://example.test/docs',",
          '};',
          'export const LINKS = {',
          "  home: 'https://example.test/home',",
          "  cdn: '//cdn.example.test/a.js',",
          '  pattern: /\\/\\/+/,',
          "  glob: 'src/**/*.ts',",
          '  /** Where the documentation lives. */',
          "  docs: 'https://example.test/docs',",
          '  nested: {',
          "    api: 'https://api.example.test',",
          "    mirror: '//mirror.example.test',",
          '    inner: {',
          '      // The upstream every request goes to.',
          "      upstream: 'https://up.example.test',",
          '    },',
          '  },',
          '  handlers: {',
          '    // A comment inside a function is not a member\'s.',
          '    run() { /* nor this */ return 1; },',
          '  },',
          '};',
          'var COMMA_FIRST = {',
          '    alpha: 1',
          '    // The second one.',
          '  , beta: 2',
          '  , gamma: 3',
          '};',
          'export const SAME_LINE = { /** Not above it. */ inline: 1, block: 2 /* trailing */ };',
        ].join('\n'),
      });
      expect(names(g, 'urls.ts')).toEqual([
        'LINKS::docs', 'LINKS::nested', 'LINKS::nested::inner', 'LINKS::nested::inner::upstream', 'COMMA_FIRST::beta',
      ]);
      expect(node(g, 'LINKS::docs')).toMatchObject({ docstring: 'Where the documentation lives.', signature: "= 'https://example.test/docs'" });
      expect(node(g, 'LINKS::nested::inner::upstream').docstring).toBe('The upstream every request goes to.');
      expect(node(g, 'COMMA_FIRST::beta').docstring).toBe('The second one.');
    });

    it('answers a question only a field\'s comment matches with the field and what holds it, not the object\'s other members', async () => {
      const g = await index({
        'settings.ts': [
          'export const SETTINGS = {',
          ...padding(40),
          '  /** Another documented setting. zztopleveltoken */',
          '  retries: 3,',
          '  limits: {',
          '    /** zzidletoken: minutes a session may sit idle. */',
          '    sessionIdleMinutes: 30,',
          '    /** Its sibling. */',
          '    sessionMaxHours: 12,',
          '  },',
          '};',
          'export function readSettings() { return SETTINGS; }',
        ].join('\n'),
        'use.ts': "import { readSettings } from './settings';\nexport function caller() { return readSettings(); }\n",
      });
      const answer = await g.findRelevantContext('zzidletoken');
      expect([...answer.nodes.values()].map((n) => n.qualifiedName).sort()).toEqual([
        'SETTINGS', 'SETTINGS::limits', 'SETTINGS::limits::sessionIdleMinutes',
      ]);
      expect(answer.roots).toEqual([node(g, 'SETTINGS::limits::sessionIdleMinutes').id]);
      // Each is joined to the one that holds it.
      expect(answer.edges.map((e) => `${g.getNode(e.source)!.name} ${e.kind} ${g.getNode(e.target)!.name}`).sort()).toEqual([
        'SETTINGS contains limits', 'limits contains sessionIdleMinutes',
      ]);
      // A member is not walked out of, however far the caller lets a walk go:
      // what uses the object is not what was asked about.
      for (const query of ['zzidletoken', 'zztopleveltoken']) {
        const walked = await g.findRelevantContext(query, { traversalDepth: 3 });
        expect([...walked.nodes.values()].map((n) => n.name), query).not.toContain('readSettings');
        expect([...walked.nodes.values()].map((n) => n.name), query).not.toContain('caller');
      }
    });

    it('does not take the comment trailing one member for the documentation of the next', async () => {
      const g = await index({
        'trailing.ts': [
          'export const TIMING = {',
          '  retries: 3, // zztrailingtoken per request',
          '  timeoutMs: 9,',
          '  /** zzleadingtoken */',
          '  idleMinutes: 30, // zzaftertoken',
          '  last: 1,',
          '};',
        ].join('\n'),
      });
      expect(members(g, 'trailing.ts').map((n) => [n.name, n.docstring])).toEqual([['idleMinutes', 'zzleadingtoken']]);
      expect(g.searchNodes('zztrailingtoken').map(({ node: n }) => n.name)).not.toContain('timeoutMs');
    });

    it('shows sixty characters of a long value', async () => {
      const long = 'x'.repeat(80);
      const g = await index({ 'value.ts': `export const V = {\n  /** doc */\n  text: '${long}',\n  /** doc */\n  short: 'ok',\n};\n` });
      expect(node(g, 'V::text').signature).toBe(`= '${'x'.repeat(59)}...`);
      expect(node(g, 'V::short').signature).toBe("= 'ok'");
    });

    it('leaves the calls written in a member\'s value with the constant, as before', async () => {
      const g = await index({
        'calls.ts': [
          'export function computeTimeout() { return 5; }',
          'export const CONF = {',
          '  /** How long to wait. */',
          '  timeoutMs: computeTimeout(),',
          '};',
        ].join('\n'),
      });
      expect(callers(g, 'computeTimeout')).toEqual(['CONF']);
      expect(g.getOutgoingEdges(node(g, 'CONF::timeoutMs').id).filter((e) => e.kind === 'calls')).toEqual([]);
    });

    it('is never what a reference resolves to: the links are what they were without it', async () => {
      // A member sharing a name with something code does refer to. Offered to the
      // resolver as one more node of that name, `ParseError` made each
      // `new ParseError()` a choice between two, `new URL(…)` was linked to
      // a settings field named `URL`, and a class or a type that a package
      // declares was linked to the field of its name: `new Widget()`, `: Shape`.
      const member = (line: string, on: boolean) => (on ? ['  /** Documented. */', line] : [line]);
      const files = (documented: boolean): Record<string, string> => ({
        'errors.ts': 'export class ParseError extends Error {}\nexport function fmt(x: string) { return x; }\n',
        'codes.ts': [
          'export const ErrorCodes = {',
          ...member('  ParseError: -32700,', documented),
          ...member("  URL: 'https://example.test',", documented),
          ...member('  fmt: 1,', documented),
          ...member('  helper: 2,', documented),
          ...member('  Widget: 3,', documented),
          ...member('  Shape: 4,', documented),
          '};',
        ].join('\n'),
        'use.ts': [
          "import { ParseError, fmt } from './errors';",
          // Declared in no file of the project: the member is the only node of the name.
          "import { Widget } from 'some-package';",
          "import type { Shape } from 'other-package';",
          'export function helper() { return 1; }',
          "export function fail() { fmt('x'); helper(); return new ParseError('bad'); }",
          "export function link() { return new URL('https://example.test'); }",
          'export function later() { return typeof ParseError; }',
          'export function make(shape: Shape) { return new Widget(shape); }',
        ].join('\n'),
      });
      /** Every link in the project that is not a `contains`, by what it joins and how sure it is. */
      const links = (g: CodeGraph): string[] => ['errors.ts', 'codes.ts', 'use.ts']
        .flatMap((file) => g.getNodesInFile(file))
        .flatMap((n) => g.getOutgoingEdges(n.id).filter((e) => e.kind !== 'contains').map((e) => {
          const target = g.getNode(e.target)!;
          return `${n.qualifiedName} -${e.kind}-> ${target.kind} ${target.qualifiedName} ${JSON.stringify(e.metadata ?? null)}`;
        }))
        .sort();
      const without = links(await index(files(false)));
      expect(names(cg!, 'codes.ts')).toEqual([]);
      cg!.close();
      cg = undefined;
      fs.rmSync(dir, { recursive: true, force: true });
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-2300-'));
      const g = await index(files(true));
      expect(names(g, 'codes.ts')).toEqual(['ErrorCodes::ParseError', 'ErrorCodes::URL', 'ErrorCodes::fmt', 'ErrorCodes::helper', 'ErrorCodes::Widget', 'ErrorCodes::Shape']);
      expect(links(g)).toEqual(without);
      expect(without.some((l) => l.includes('-instantiates-> class ParseError'))).toBe(true);
      // Nothing points at a field but the `contains` edge from what holds it.
      for (const field of members(g, 'codes.ts')) {
        expect(g.getIncomingEdges(field.id).map((e) => e.kind)).toEqual(['contains']);
      }
    });

    it('is no changed definition to a sync: a comment written above a field sends no reference back to be resolved', async () => {
      const settings = (documented: boolean) => [
        'export const SETTINGS = {',
        ...(documented ? ['  /** The record this belongs to. */'] : []),
        '  id: 1,',
        '  name: 2,',
        '};',
      ].join('\n');
      const g = await index({
        'settings.ts': settings(false),
        'model.ts': 'export function id() { return 1; }\nexport function use() { return id(); }\n',
      });
      expect(names(g, 'settings.ts')).toEqual([]);
      const edgesTo = () => g.getIncomingEdges(node(g, 'id', 'model.ts').id).map((e) => `${e.kind} from ${g.getNode(e.source)!.name}`).sort();
      const before = edgesTo();
      expect(before).toContain('calls from use');

      fs.writeFileSync(path.join(dir, 'settings.ts'), settings(true));
      const added = await g.sync();
      expect(added.filesModified).toBe(1);
      expect(names(g, 'settings.ts')).toEqual(['SETTINGS::id']);
      // `id` is the name of a function every caller is bound to. Nothing about it changed.
      expect(added.definitionDelta).toBeUndefined();
      expect(edgesTo()).toEqual(before);

      fs.writeFileSync(path.join(dir, 'settings.ts'), settings(false));
      const removed = await g.sync();
      expect(removed.definitionDelta).toBeUndefined();
      expect(names(g, 'settings.ts')).toEqual([]);
      expect(edgesTo()).toEqual(before);
    });

    it('is never reported as dead code, having no link to it by design', async () => {
      const g = await index({
        'cfg.ts': [
          'const CFG = {',
          '  /** Read nowhere in the project. */',
          '  unreadSetting: 1,',
          '};',
          'function unusedHelper() { return CFG; }',
          'export const keep = 1;',
        ].join('\n'),
      });
      expect(node(g, 'CFG::unreadSetting').kind).toBe('field');
      const fields = buildDeadCodeReport(g, { kinds: ['field'] });
      expect(fields.entries).toEqual([]);
      expect(fields.candidates).toBe(1);
      expect(fields.excluded.declarations).toBe(1);
    });

    it('cuts a shown value before a surrogate pair, never through it', async () => {
      const g = await index({ 'pair.ts': `export const P = {\n  /** doc */\n  cut: '${'y'.repeat(58)}😀 and more',\n  /** doc */\n  whole: '${'y'.repeat(57)}😀 and more',\n};\n` });
      expect(node(g, 'P::cut').signature).toBe(`= '${'y'.repeat(58)}...`);
      expect(node(g, 'P::whole').signature).toBe(`= '${'y'.repeat(57)}😀...`);
    });

    it('a lookup made as a last resort reads the text index only, never every name for a part of one', async () => {
      const g = await index({
        'a.ts': 'export const C = {\n  /** How long a session may sit idle. */\n  sessionIdleMinutes: 30,\n};\n',
      });
      // A part of a name is found by reading every name in the index.
      expect(g.searchNodes('IdleMin').map((r) => r.node.name)).toContain('sessionIdleMinutes');
      // A caller that asks only because nothing else matched does not pay for that.
      expect(g.searchNodes('IdleMin', { indexedTextOnly: true })).toEqual([]);
      expect(g.searchNodes('sessionIdleMinutez', { indexedTextOnly: true })).toEqual([]);
      // What the text index holds is found either way: the name, a word of the comment.
      for (const query of ['sessionIdleMinutes', 'idle']) {
        expect(g.searchNodes(query, { indexedTextOnly: true }).map((r) => r.node.name), query).toContain('sessionIdleMinutes');
      }
    });

    it('gives a minified or generated bundle no member nodes', async () => {
      const line = `var CFG={/** zzbundledoc */k0:0,${Array.from({ length: 400 }, (_, i) => `k${i + 1}:${i}`).join(',')}};` + 'function a(){return CFG}'.repeat(40);
      const g = await index({ 'vendor/app.min.js': line });
      expect(members(g, 'vendor/app.min.js')).toEqual([]);
    });

    it('lets explore find an interface member and a class field by a word of its comment too', async () => {
      const g = await index({
        'shape.ts': [
          'export interface Shape {',
          '  /** zzinterfacetoken */',
          '  width: number;',
          '}',
          'export class Account {',
          '  /** zzclasstoken */',
          '  balanceCents = 0;',
          '}',
        ].join('\n'),
      });
      const width = g.getNodesInFile('shape.ts').find((n) => n.name === 'width')!;
      const balance = g.getNodesInFile('shape.ts').find((n) => n.name === 'balanceCents')!;
      const held = async (query: string) => [...(await g.findRelevantContext(query)).nodes.values()].map((n) => `${n.kind} ${n.name}`).sort();
      expect((await g.findRelevantContext('zzinterfacetoken')).nodes.has(width.id)).toBe(true);
      expect((await g.findRelevantContext('zzclasstoken')).nodes.has(balance.id)).toBe(true);
      // The member, and the declaration it is a member of.
      expect(await held('zzinterfacetoken')).toEqual(['interface Shape', 'property width']);
      expect(await held('zzclasstoken')).toEqual(['class Account', 'property balanceCents']);
      // A word that is in nothing finds nothing, and a declaration still comes before a member.
      expect((await g.findRelevantContext('zzabsenttoken')).nodes.size).toBe(0);
      expect((await g.findRelevantContext('Shape')).nodes.has(g.getNodesInFile('shape.ts').find((n) => n.name === 'Shape')!.id)).toBe(true);
    });
  });

  describe('a cut value keeps whole characters (#3408)', () => {
    it('stops a constant\'s signature before a surrogate pair the cut would split, and marks it cut', async () => {
      const g = await index({
        'cut.ts': [
          // The hundredth character of the value is the first half of the pair.
          `export const SPLIT = "${'y'.repeat(98)}😀 and more text after the pair";`,
          // The pair ends at the hundredth: kept whole.
          `export const WHOLE = "${'z'.repeat(97)}😀 and more text after the pair";`,
          `export const EXACT = "${'w'.repeat(98)}";`,
          `export const SHORT = "${'v'.repeat(97)}";`,
          '',
        ].join('\n'),
      });
      expect(node(g, 'SPLIT').signature).toBe(`= "${'y'.repeat(98)}...`);
      expect(node(g, 'WHOLE').signature).toBe(`= "${'z'.repeat(97)}😀...`);
      // What it was: a hundred characters are marked, ninety-nine are not.
      expect(node(g, 'EXACT').signature).toBe(`= "${'w'.repeat(98)}"...`);
      expect(node(g, 'SHORT').signature).toBe(`= "${'v'.repeat(97)}"`);
      // No half of a pair, which the index stores as a replacement mark.
      // A first half with no second after it, a second with no first before it, or the mark.
      const halfOfAPair = new RegExp('[\\ud800-\\udbff](?![\\udc00-\\udfff])|(?<![\\ud800-\\udbff])[\\udc00-\\udfff]|\\ufffd');
      for (const n of g.getNodesInFile('cut.ts')) expect(halfOfAPair.test(n.signature ?? ''), n.name).toBe(false);
    });
  });

  it('gives every container shape from the issue its members, and the calls in a member to that member', async () => {
    const g = await index({
      'src/a_export.ts': 'export const objTsExp = { tsExpM() { return 1; }, tsExpProp: () => 1 };\n',
      'src/b_plain.ts': 'const objTsPlain = { tsPlainM() { return 1; }, tsPlainProp: () => 1 };\n',
      'src/c_export.js': 'export const objJsExp = { jsExpM() { return 1; }, jsExpProp: () => 1 };\n',
      'src/d_plain.js': 'const objJsPlain = { jsPlainM() { return 1; }, jsPlainProp: () => 1 };\n',
      'src/e_iife.js': [
        '(function () {',
        '  const objIife = { iifeM() { return 1; } };',
        '  window.WS = { wsM() { return objIife.iifeM(); } };',
        '})();',
        '',
      ].join('\n'),
      'src/f_calls.js': [
        'function helper() { return 2; }',
        'var store = { shorthand() { return helper(); } };',
        'function useStore() { return store.shorthand(); }',
        'window.api = { load() { return store.shorthand(); } };',
        'function viaWindow() { return window.WS.wsM(); }',
        'function viaGlobal() { return WS.wsM(); }',
        '',
      ].join('\n'),
    });

    for (const qn of [
      'objTsExp::tsExpM', 'objTsExp::tsExpProp', 'objTsPlain::tsPlainM', 'objTsPlain::tsPlainProp',
      'objJsExp::jsExpM', 'objJsExp::jsExpProp', 'objJsPlain::jsPlainM', 'objJsPlain::jsPlainProp',
      'objIife::iifeM', 'window.WS::wsM', 'store::shorthand', 'window.api::load',
    ]) {
      expect(node(g, qn).kind, qn).toBe('function');
    }
    // The member belongs to its owner, and `window.WS` is the global `WS`.
    const plain = node(g, 'objTsPlain');
    expect(g.getOutgoingEdges(plain.id).filter((e) => e.kind === 'contains').map((e) => g.getNode(e.target)!.name).sort())
      .toEqual(['tsPlainM', 'tsPlainProp']);
    expect(g.getNodesByName('WS').map((n) => `${n.kind} ${n.qualifiedName}`)).toEqual(['variable window.WS']);
    // An exported literal's members stay exported, a plain one's do not.
    expect(node(g, 'objTsExp::tsExpM').isExported).toBe(true);
    expect(node(g, 'objTsPlain::tsPlainM').isExported).toBeFalsy();

    // The call inside a member is the member's, not the constant's.
    expect(callers(g, 'helper')).toEqual(['store::shorthand']);
    expect(callers(g, 'objIife::iifeM')).toEqual(['window.WS::wsM']);
    expect(callers(g, 'store::shorthand')).toEqual(['useStore', 'window.api::load']);
    // `window.WS.wsM()`, and `WS.wsM()` from another classic script.
    expect(callers(g, 'window.WS::wsM')).toEqual(['viaGlobal', 'viaWindow']);
  });

  it('resolves through the object the call names — never by the bare name', async () => {
    const g = await index({
      'app.js': [
        'function init() { return "global"; }',
        'var App = {',
        '  init: function () { this.render(); helpers.fmt(); },',
        '  render: function () { return 1; },',
        '};',
        'var helpers = { fmt() { return 2; } };',
        'App.utils = { pad(s) { return s; } };',
        'function boot() { App.init(); App.utils.pad("x"); init(); }',
        'dw_page = { start() { App.render(); } };',
        '',
      ].join('\n'),
      'page.js': [
        'function main() { App.init(); window.App.render(); dw_page.start(); App.utils.pad("y"); }',
        'function shadow(App) { return App.init(); }',
        'function bare() { return render(); }',
        '',
      ].join('\n'),
    });

    expect(callees(g, 'boot')).toEqual(['App.utils::pad', 'App::init', 'init']);
    expect(callees(g, 'App::init')).toEqual(['App::render', 'helpers::fmt']);
    expect(callees(g, 'dw_page::start')).toEqual(['App::render']);
    // Another script reaches the page's globals; a parameter of the same name does not.
    expect(callees(g, 'main')).toEqual(['App.utils::pad', 'App::init', 'App::render', 'dw_page::start']);
    expect(callees(g, 'shadow')).toEqual([]);
    // `render()` alone is not `App.render`, and `init()` stays the global function.
    expect(callees(g, 'bare')).toEqual([]);
    expect(callers(g, 'init')).toEqual(['boot']);
  });

  it('never takes an object hung on a path, or one local to an IIFE, for a name elsewhere', async () => {
    const g = await index({
      // A Svelte project, where `$count` reads the store `count` — in a `.svelte` component.
      'package.json': '{ "dependencies": { "svelte": "^4.0.0" } }\n',
      'lib.js': [
        '$.event.special.swipe = { setup: function () { return 1; } };',
        'todos.model = { add: function () { return 2; } };',
        '(function () { var n = { touch: function () { return 3; } }; n.touch(); })();',
        '',
      ].join('\n'),
      'widget.js': [
        'var Widget = {',
        '  drag: function () { this.swipe(1); },',
        '  make: function () { return new this.model(); },',
        '};',
        '',
      ].join('\n'),
      // Two compiled scripts, each with its own `$n`.
      'gwt1.js': 'function $n(a) { this.a = a; }\nfunction make1() { return new $n(1); }\n',
      'gwt2.js': 'function $n(a) { this.a = a; }\nfunction make2() { return new $n(2); }\n',
    });
    const edges = (qn: string) => g.getOutgoingEdges(node(g, qn).id).filter((e) => e.kind !== 'contains')
      .map((e) => `${e.kind} ${g.getNode(e.target)!.qualifiedName} ${g.getNode(e.target)!.filePath}`);
    // `this.swipe()` and `new this.model()` are not the objects at `$.event.special.swipe` and `todos.model`.
    expect(edges('Widget::drag')).toEqual([]);
    expect(edges('Widget::make')).toEqual([]);
    // A plain script's `$n` is its own function, not a store read of the IIFE's `n`.
    expect(edges('make1')).toEqual(['instantiates $n gwt1.js']);
    expect(edges('make2')).toEqual(['instantiates $n gwt2.js']);
  });

  it('keeps each IIFE and function its own literal, and a module its private ones', async () => {
    const g = await index({
      'iife.js': [
        '(function () { const Api = { run() { left(); } }; Api.run(); })();',
        '(function () { const Api = { run() { right(); } }; Api.run(); })();',
        'function left() {}',
        'function right() {}',
        'function outside() { return Api.run(); }',
        'function a() { const local = { go() { left(); } }; local.go(); }',
        'function b() { const local = { go() { right(); } }; local.go(); }',
        '',
      ].join('\n'),
      'mod.js': 'import { x } from "./x.js";\nconst Local = { run() { return x; } };\nexport function useLocal() { return Local.run(); }\n',
      'other.js': 'import { y } from "./y.js";\nexport function nope() { return Local.run(y); }\n',
    });

    const [first, second] = g.getNodesByQualifiedName('Api::run').sort((p, q) => p.startLine - q.startLine);
    expect(calls(g, first!.id, 'out')).toEqual(['left']);
    expect(calls(g, second!.id, 'out')).toEqual(['right']);
    // Each IIFE's `Api.run()` reaches its own literal (the file runs both).
    expect(calls(g, first!.id, 'in')).toEqual(['iife.js']);
    expect(calls(g, second!.id, 'in')).toEqual(['iife.js']);
    // Outside both IIFEs, `Api` is neither of them — not even as a value read.
    expect(callees(g, 'outside')).toEqual([]);
    expect(g.getOutgoingEdges(node(g, 'outside').id).filter((e) => e.kind !== 'contains')).toEqual([]);
    expect(callees(g, 'a')).toEqual(['a::local::go']);
    expect(callees(g, 'b')).toEqual(['b::local::go']);
    expect(callees(g, 'useLocal')).toEqual(['Local::run']);
    expect(callees(g, 'nope')).toEqual([]);
  });

  it('gives arrow members and values the `this` of the method around the literal', async () => {
    const g = await index({
      'app.ts': [
        'class Emitter { on(cb: () => void) { return cb; } }',
        'export class App {',
        '  private emitter = new Emitter();',
        '  updateScene() { return 1; }',
        '  createApi() {',
        '    const api = {',
        '      updateScene: this.updateScene,',
        '      onChange: (cb: () => void) => this.emitter.on(cb),',
        '      refresh: () => this.updateScene(),',
        '      own() { return this.refresh(); },',
        '    };',
        '    return api;',
        '  }',
        '}',
        '',
      ].join('\n'),
    });
    // A value in a method's literal is that method's own reference, as before.
    const createApi = node(g, 'App::createApi');
    expect(g.getOutgoingEdges(createApi.id).filter((e) => e.kind === 'references')
      .map((e) => g.getNode(e.target)!.qualifiedName)).toContain('App::updateScene');
    // An arrow member's `this` is the class instance…
    expect(callees(g, 'App::createApi::api::onChange')).toEqual(['Emitter::on']);
    expect(callees(g, 'App::createApi::api::refresh')).toEqual(['App::updateScene']);
    // …an object's own method's `this` is the object.
    expect(callees(g, 'App::createApi::api::own')).toEqual(['App::createApi::api::refresh']);
  });

  it('keeps a cross-file member edge through edits of the defining script', async () => {
    const g = await index({
      'ns.js': 'window.WS = { a() { return 1; }, wsM() { return 2; } };\n',
      'use.js': 'function viaGlobal() { return WS.wsM(); }\n',
    });
    expect(callers(g, 'window.WS::wsM')).toEqual(['viaGlobal']);
    fs.writeFileSync(path.join(dir, 'ns.js'), '// moved\nwindow.WS = {\n  wsM() { return 3; },\n};\n');
    await g.sync();
    expect(callers(g, 'window.WS::wsM')).toEqual(['viaGlobal']);
    fs.writeFileSync(path.join(dir, 'ns.js'), 'window.WS = { renamed() { return 4; } };\n');
    await g.sync();
    expect(g.getNodesByQualifiedName('window.WS::wsM')).toEqual([]);
    expect(callees(g, 'viaGlobal')).toEqual([]);
  }, 30_000);

  it('reaches an imported literal and a binding destructured off one', async () => {
    const g = await index({
      'api.js': [
        'export const api = { get() { return 1; }, post() { return 2; } };',
        'const { post } = api;',
        'export function b() { return post(); }',
        'export function c() { return get(); }',
        '',
      ].join('\n'),
      'use.js': [
        'import { api } from "./api.js";',
        'export function a() { return api.get(); }',
        '',
      ].join('\n'),
    });
    expect(callees(g, 'a')).toEqual(['api::get']);
    expect(callees(g, 'b')).toEqual(['api::post']);
    // `get` was never destructured: a bare `get()` is not `api.get`.
    expect(callees(g, 'c')).toEqual([]);
  });

  it('leaves prototype literals, call arguments, data and minified bundles as they were', async () => {
    const g = await index({
      'shapes.js': [
        'module.exports = { cjs() { return 1; } };',
        'Foo.prototype = { proto() { return 1; } };',
        'consume({ ephemeral() { return 1; } });',
        'const data = { a: 1, b: [1, 2] };',
        'this.state = { onThis() { return 1; } };',
        '',
      ].join('\n'),
      'vendor/lib.min.js': 'var a={b:function(){return 1},c:function(){return 2}};window.L={d:function(){return a.b()}};\n',
      // A bundle not named so: its lines are what gives it away.
      'dist/bundle.js': `${'var q={b:function(){return r(1,2)},c:function(s){return s}};window.M={d:function(){return q.b()}};'.repeat(60)}\n`.repeat(2),
      'iife.js': '(function () { var e; if (!e) { e = { getItem: function () { return 1; } }; } })();\n',
    });
    // …and a plain name reassigned inside a function (a bundle's `e = {…}`) is a local.
    for (const name of ['proto', 'ephemeral', 'onThis', 'b', 'c', 'd', 'getItem']) {
      expect(g.getNodesByName(name), name).toEqual([]);
    }
    expect(node(g, 'data').kind).toBe('constant');
    // The module's own export object owns its members (#2966).
    expect(node(g, 'module.exports::cjs').kind).toBe('function');
  });

  it('keeps a <script setup> literal\'s members under their owner', async () => {
    const g = await index({
      'Panel.vue': [
        '<template><button @click="save">Save</button></template>',
        '<script setup>',
        'const handlers = { onSave() { persist(); } };',
        'function persist() {}',
        'function save() { handlers.onSave(); }',
        '</script>',
        '',
      ].join('\n'),
    });
    const owner = node(g, 'handlers');
    const member = node(g, 'handlers::onSave');
    expect(g.getIncomingEdges(member.id).filter((e) => e.kind === 'contains').map((e) => e.source)).toEqual([owner.id]);
    expect(callees(g, 'handlers::onSave')).toEqual(['persist']);
    expect(callees(g, 'save')).toEqual(['handlers::onSave']);
  });

  // The extractor gives a method of these literals no node, so what the method
  // declares is qualified under the holder as a member would be (`rule::visit`),
  // and a bare call of it, between neighbours in that body, was taken for a call
  // of a member by its name alone.
  it.each([
    ['satisfies', 'const rule = {\n  create(context) {\n    function report() {}\n    function visit() { report(); }\n    return { Program: visit };\n  },\n} satisfies Rule;\n'],
    ['as const', 'const rule = {\n  create(context) {\n    function report() {}\n    function visit() { report(); }\n    return { Program: visit };\n  },\n} as const;\n'],
    ['a nested object', 'const rule = {\n  rules: {\n    create(context) {\n      function report() {}\n      function visit() { report(); }\n      return { Program: visit };\n    },\n  },\n};\n'],
    ['a computed key', 'const key = "create";\nconst rule = {\n  plain() {},\n  [key](context) {\n    function report() {}\n    function visit() { report(); }\n    return { Program: visit };\n  },\n};\n'],
    ['a callback a member passes on', 'declare function wrap(f: unknown): unknown;\nconst rule = {\n  create: wrap(function (context) {\n    function report() {}\n    function visit() { report(); }\n    return { Program: visit };\n  }),\n};\n'],
    ['a property read off the literal', 'const key = "create";\nconst rule = {\n  create() {\n    function report() {}\n    function visit() { report(); }\n    return { Program: visit };\n  },\n}[key];\n'],
  ])('reaches a function declared beside the caller in a method of %s', async (_shape, body) => {
    const g = await index({ 'rule.ts': `${body}export default rule;\n` });
    expect(callees(g, 'rule::visit')).toEqual(['rule::report']);
    expect(g.getOutgoingEdges(node(g, 'rule').id).filter((e) => e.kind === 'references')
      .map((e) => g.getNode(e.target)!.qualifiedName)).toContain('rule::visit');
  });

  it('reaches a function declared in a method of a literal in a component', async () => {
    const g = await index({
      'Panel.vue': [
        '<template><p>Don\'t {{ msg }}</p></template>',
        '<script setup lang="ts">',
        'const rule = {',
        '  create() {',
        '    function report() {}',
        '    function visit() { report(); }',
        '    return visit;',
        '  },',
        '} satisfies Rule;',
        '</script>',
        '',
      ].join('\n'),
    });
    expect(callees(g, 'rule::visit')).toEqual(['rule::report']);
  });

  it('keeps such a function to the block that declares it', async () => {
    const g = await index({
      'rule.ts': [
        'const rule = {',
        '  create() {',
        '    function report() {}',
        '    return report();',
        '  },',
        '  check() { return report(); },',
        '} satisfies Rule;',
        'export function outside() { return report(); }',
        'export default rule;',
        '',
      ].join('\n'),
      'other.ts': 'export function elsewhere() { return report(); }\n',
    });
    const target = node(g, 'rule::report');
    const callers = g.getIncomingEdges(target.id).filter((e) => e.kind === 'calls');
    expect(callers.map((e) => e.line)).toEqual([4]);
    expect(callees(g, 'outside')).toEqual([]);
    expect(callees(g, 'elsewhere')).toEqual([]);
  });

  it('still reaches a member only through its object, a literal nested in a function included', async () => {
    const g = await index({
      'app.ts': [
        'const App = {',
        '  init() { return 1; },',
        '  run() {',
        '    function inner() { return 2; }',
        '    return inner();',
        '  },',
        '};',
        'export function bare() { return init(); }',
        'export function through() { return App.init(); }',
        'export default App;',
        '',
      ].join('\n'),
    });
    expect(callees(g, 'bare')).toEqual([]);
    expect(callees(g, 'through')).toEqual(['App::init']);
    expect(callees(g, 'App::run')).toEqual(['App::run::inner']);
  });
});
