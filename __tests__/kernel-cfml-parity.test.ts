/**
 * Kernel↔wasm CFML extraction parity (milestone 1 of the all-Rust engine).
 *
 * CFML files go through the CFML extractor (cfml-extractor.ts), which reads
 * the tag-based markup itself and hands four kinds of part to a grammar: a
 * bare-script file whole, each `<cfscript>` body and the tag expressions as
 * `cfscript`, each `<cfquery>` body as `cfquery`. Those parts reach the native
 * walker (codegraph-kernel/src/cfscript.rs) through `extractWithGrammar`, as an
 * Objective-C++ file's parts do.
 *
 * This suite asserts, full objects in emission order:
 * - the walker against the wasm TreeSitterExtractor on the checked-in torture
 *   fixtures (torture.cfc, torture.cfs, torture-interface.cfc: every
 *   reference branch a cfscript part exercises, including the JS-shaped
 *   corners extractVariable reaches) and on every `<cfquery>` body of the
 *   tag-based fixtures, plus CRLF and BOM variants derived in memory;
 * - the engine path (extractFromSource) of every CFML fixture, kernel arm
 *   against kernel off, with the kernel calls counted so a kernel that defers
 *   every part cannot pass;
 * - a part with a parse error read by the kernel (it deferred before), the
 *   one-slot defer memo across the parts of one file (under policy Defer), the
 *   parse worker's fast path stepping aside for `.cfs`, the routing (by
 *   default, to the reference's result; CODEGRAPH_KERNEL=0 sends every part to
 *   the reference), and an indexed project on the default route (the worker
 *   path);
 * - the two faults the grammar fix closed (docs/grammars/tree-sitter-cfml.md),
 *   on the kernel arm: a `queryExecute` with no double quote after it, which
 *   never finished parsing, and a `<cfquery>` body holding a CFML tag, which
 *   made the native runtime's assertion end the process. Those run in a child
 *   process under a deadline: a regression is a native parse that never
 *   returns or an abort, neither of which this worker could survive.
 *
 * cfscript and cfquery are routed by default (2026-12-02: src/extraction/
 * kernel/index.ts). Since 2026-12-08 a whole CFML file is routed by default
 * too, as a document of kind `cfml` the kernel reads itself (its parity lives
 * in kernel-document-parity.test.ts); the CFML extractor then sends parts to
 * the kernel only for a file the document reader defers, or with the parts
 * named alone (`CODEGRAPH_KERNEL_LANGS=cfscript,cfquery`), which is how every
 * case here but the routing pin and the indexed project reaches them. The routing pin and the indexed project take the default
 * route; the other cases still name both languages, so they reach the kernel
 * whatever the default set holds. The full-repo sweeps
 * live in scripts/kernel-parity.mjs (fw1 / coldbox / Preside / cfwheels /
 * farcry for the §5 gate). Skips when no kernel binary is staged;
 * CODEGRAPH_KERNEL_EXPECT=1 turns that into a failure (kernel-scaffold).
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { extractFromSource } from '../src/extraction';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { getKernel, kernelRoutes, tryKernelExtract, tryKernelExtractRaw, resetKernelForTests } from '../src/extraction/kernel';
import type { ExtractionResult } from '../src/types';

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
const CFML_FIXTURES = ['torture.cfc', 'torture.cfs', 'torture-interface.cfc', 'torture-tags.cfc', 'torture-template.cfm'];

/** Full objects, ORDER kept: emission order is DB rowid order downstream. */
function canon(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[]; errors: string[] } {
  const sorted = (o: object) => JSON.stringify(o, Object.keys(o).sort());
  return {
    nodes: result.nodes.map(({ updatedAt: _u, ...n }) => sorted(n)),
    edges: result.edges.map(sorted),
    refs: result.unresolvedReferences.map(sorted),
    errors: result.errors.map(sorted),
  };
}

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

/**
 * Routed by name, for the cases that are about the walker rather than the
 * routing: they reach the kernel whatever the default set holds.
 */
const OPT_IN = 'cfscript,cfquery';

/**
 * A tag-based component, written here rather than under fixtures/: its
 * component-level <cfscript> function is re-kinded function → method by the
 * CFML extractor after its id is made (a reference quirk, kept on both arms;
 * cfml checklist), which node-id-kind.test.ts — it indexes fixtures/ whole —
 * forbids.
 */
const TAGS_CFC = [
  "<cfcomponent extends=\"base.Service\" implements=\"IOne,ITwo\" output=\"false\">",
  "",
  "\t<cfset variables.cache = createObject(\"component\", \"cache.Store\").init()>",
  "\t<cfset init()>",
  "",
  "\t<cfscript>",
  "\t\t// configure doc",
  "\t\tfunction configure() {",
  "\t\t\tsettings = getSettings();",
  "\t\t\tinclude \"config/extra.cfm\";",
  "\t\t}",
  "\t\tvar localVar = helper();",
  "\t\tvariables.x = new models.Thing();",
  "\t\tcomponent { function nestedInScript() { nested(); } }",
  "\t</cfscript>",
  "",
  "\t<cffunction name=\"getUsers\" access=\"public\" returntype=\"query\">",
  "\t\t<cfargument name=\"active\" type=\"boolean\" default=\"true\">",
  "\t\t<cfset var q = \"\">",
  "\t\t<cfif arguments.active AND isValid(\"boolean\", arguments.active)>",
  "\t\t\t<cfquery name=\"q\" datasource=\"#getDsn()#\">",
  "\t\t\t\tSELECT id, name",
  "\t\t\t\tFROM users",
  "\t\t\t\tWHERE active = <cfqueryparam value=\"#arguments.active#\" cfsqltype=\"cf_sql_bit\">",
  "\t\t\t\tAND name LIKE '#lcase(arguments.prefix)#%'",
  "\t\t\t\t<cfif len(arguments.role)>AND role = '#trim(arguments.role)#'</cfif>",
  "\t\t\t</cfquery>",
  "\t\t<cfelseif hasCache()>",
  "\t\t\t<cfreturn getCached().fetch()>",
  "\t\t</cfif>",
  "\t\t<cfloop condition=\"hasNext()\">",
  "\t\t\t<cfset doNext()>",
  "\t\t</cfloop>",
  "\t\t<cfinclude template=\"views/row.cfm\">",
  "\t\t<cfscript>",
  "\t\t\tfor ( var row in q ) {",
  "\t\t\t\tprocess( row );",
  "\t\t\t}",
  "\t\t\tlocal.svc = new models.Svc();",
  "\t\t\tvariables.dao.save( row );",
  "\t\t</cfscript>",
  "\t\t<cfreturn q>",
  "\t</cffunction>",
  "",
  "\t<cffunction name=\"broken\" access=\"private\">",
  "\t\t<cfscript>",
  "\t\t\tvar x = ;",
  "\t\t</cfscript>",
  "\t\t<cfquery name=\"q2\">",
  "\t\t\tSELECT * FROM t WHERE x = #getX(#",
  "\t\t</cfquery>",
  "\t\t<cfset afterBroken()>",
  "\t</cffunction>",
  "",
  "\t<cffunction name=unquoted access=package>",
  "\t\t<cfset unq()>",
  "\t</cffunction>",
  "",
  "</cfcomponent>",
].join('\n') + '\n';

// LF whatever the checkout wrote (a Windows checkout with core.autocrlf gives
// CRLF): the CRLF variants are derived in memory.
const read = (name: string): string =>
  name === 'torture-tags.cfc' ? TAGS_CFC : fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8').replace(/\r\n/g, '\n');

/** The `<cfquery>` bodies of a tag-based file, as the CFML extractor cuts them. */
function queryBodies(source: string): string[] {
  const out: string[] = [];
  const re = /<cfquery\b[^>]*>([\s\S]*?)<\/cfquery>/gi;
  for (let m = re.exec(source); m; m = re.exec(source)) out.push(m[1]!);
  return out;
}

/**
 * Count the kernel's calls per language while `f` runs. A whole document
 * (`extractDocument`) counts as `<kind> document`.
 */
function countingKernelCalls<T>(f: (calls: { language: string; deferred: boolean }[]) => T): T {
  const kernel = getKernel();
  expect(kernel).not.toBeNull();
  const calls: { language: string; deferred: boolean }[] = [];
  const extractDocument = kernel!.extractDocument!.bind(kernel);
  kernel!.extractDocument = ((filePath: string, content: string, kind: string, language: string, budget?: number) => {
    const call = { language: `${kind} document`, deferred: false };
    calls.push(call);
    try {
      return extractDocument(filePath, content, kind, language, budget);
    } catch (err) {
      if (String(err instanceof Error ? err.message : err).includes('defer:')) call.deferred = true;
      throw err;
    }
  }) as typeof extractDocument;
  const extractFile = kernel!.extractFile.bind(kernel);
  kernel!.extractFile = ((filePath: string, content: string, language: string, budget?: number) => {
    const call = { language, deferred: false };
    calls.push(call);
    try {
      return extractFile(filePath, content, language, budget);
    } catch (err) {
      if (String(err instanceof Error ? err.message : err).includes('defer:')) call.deferred = true;
      throw err;
    }
  }) as typeof kernel.extractFile;
  try {
    return f(calls);
  } finally {
    kernel!.extractFile = extractFile;
    kernel!.extractDocument = extractDocument;
  }
}

describe.skipIf(!kernelBuilt)('kernel CFML (cfscript / cfquery) extraction parity', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['cfml', 'cfscript', 'cfquery']);
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    resetKernelForTests();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  /** The walker against the wasm extractor on one part. */
  function assertPartParity(filePath: string, source: string, language: 'cfscript' | 'cfquery', minNodes = 1): ExtractionResult {
    process.env.CODEGRAPH_KERNEL_LANGS = OPT_IN;
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract(filePath, source, language);
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();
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

  /** The engine path (extractFromSource) with the kernel on and off. */
  function assertEngineParity(filePath: string, source: string): { result: ExtractionResult; calls: { language: string; deferred: boolean }[] } {
    return countingKernelCalls((calls) => {
      process.env.CODEGRAPH_KERNEL_LANGS = OPT_IN;
      delete process.env.CODEGRAPH_KERNEL;
      const viaKernel = extractFromSource(filePath, source);
      const made = [...calls];
      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source);
      delete process.env.CODEGRAPH_KERNEL;
      expect(calls.length, `${filePath}: no kernel call with the kernel off`).toBe(made.length);
      expect(canon(viaKernel), filePath).toEqual(canon(viaWasm));
      return { result: viaKernel, calls: made };
    });
  }

  it('torture.cfc: a bare-script component — properties, imports, includes, calls, receivers, constructions', () => {
    const result = assertPartParity('fixtures/torture.cfc', read('torture.cfc'), 'cfscript', 25);
    const node = (kind: string, name: string) => result.nodes.find((n) => n.kind === kind && n.name === name);
    const refs = result.unresolvedReferences.map((r) => `${r.referenceKind} ${r.referenceName} ${r.line}:${r.column}`);
    // The component has no name in source: `<anonymous>`, renamed by the CFML extractor.
    expect(node('class', '<anonymous>')?.docstring).toBe('A torture component for the cfscript kernel walker.\n@author nobody');
    // `implements` is split on commas, JS-trimmed, empties dropped; every ref sits at the value.
    expect(refs.filter((r) => r.startsWith('implements'))).toEqual(['implements IFoo 5:59', 'implements IBar 5:59', 'implements IBaz 5:59']);
    // The attribute form of `property` mints nothing; a type that is a path
    // (or a comment) leads the signature.
    expect(node('property', 'userDAO')).toBeUndefined();
    expect(node('property', 'cache')?.signature).toBe('models.Cache cache');
    expect(node('property', 'count')?.signature).toBe('/* typed */ count');
    expect(node('property', 'title')?.isStatic).toBe(false);
    // `import a.b.*` drops the star; includes and cfinclude are imports, a
    // runtime-built template none.
    expect(node('import', 'com.foo')).toBeTruthy();
    expect(refs).toContain('imports views/attr.cfm 36:2');
    expect(refs).toContain('imports views/first.cfm 39:2');
    expect(refs.some((r) => r.includes('#'))).toBe(false);
    // Visibility from access_type; `static`/`final` are passed over.
    expect(node('method', 'pkg')?.visibility).toBe('internal');
    expect(node('method', 'rem')?.visibility).toBe('public');
    expect(node('method', 'makeOne')?.visibility).toBeUndefined();
    expect(node('method', 'fin')?.visibility).toBe('private');
    // createObject: an instantiation of a component written out, else a call.
    expect(refs).toContain('instantiates models.Named 32:10');
    expect(refs).toContain('calls models.Other().init 30:10');
    expect(refs).toContain('calls createObject 31:10');
    // Receivers: a CFML scope keeps one more segment, deeper chains the bare name.
    expect(refs).toContain('calls ARGUMENTS.svc.load 48:2');
    expect(refs).toContain('calls c 51:2');
    expect(refs).toContain('calls models.Paren().go 52:2');
    // `new component { … }` names its body; a nested named function is the method's.
    expect(refs).toContain('instantiates { function anon() { anonCall(); } } 82:9');
    expect(node('function', 'anon')?.qualifiedName).toBe('<anonymous>::doPrivate::anon');
    // Methods of an object literal at component scope are the component's, decorators included.
    expect(node('method', 'load2')).toBeTruthy();
    expect(refs).toContain('decorates cached 22:25');
    expect(refs).toContain('decorates c 22:71');
    // Non-ASCII names and UTF-16 columns.
    expect(refs).toContain('calls smile😀 91:22');
    expect(refs).toContain('calls café 92:25');
  });

  it('torture.cfs: a top-level script — the JavaScript-shaped corners of extractVariable', () => {
    const result = assertPartParity('fixtures/torture.cfs', read('torture.cfs'), 'cfscript', 30);
    const node = (kind: string, name: string) => result.nodes.find((n) => n.kind === kind && n.name === name);
    // React wrapper components, Vuex collections, a Pinia setup body, RTK endpoints.
    expect(node('component', 'Button')).toBeTruthy();
    expect(node('component', 'Styled')).toBeTruthy();
    expect(node('variable', 'Plain')).toBeTruthy();
    expect(node('function', 'go2')?.docstring).toBe('go2 doc');
    expect(node('function', 'rm')?.docstring).toBe('rm doc');
    expect(node('function', 'getY')?.signature).toBe('( arg )');
    // A config-only endpoint spans its builder call, its signature cut at 80
    // units without splitting a surrogate pair.
    expect(node('function', 'getZ')?.signature).toBe(`build.query( makeQuery( "${'😀'.repeat(27)}`);
    // The 100-unit initializer cut never splits a pair either.
    expect(node('variable', 'long1')?.signature).toBe(`= "${'a'.repeat(98)}...`);
    expect(node('variable', 'long2')?.signature).toBe(`= "${'a'.repeat(99)}...`);
    // A function value is named by its declarator, and carries the declaration's docstring.
    expect(node('function', 'fn')?.docstring).toBe('doc for fn');
    expect(node('function', 'single')?.signature).toBeUndefined();
    // An anonymous function assigned to a name is no node (commonJsExportName is JS-only).
    expect(result.nodes.some((n) => n.name === 'x' || n.name === 'y')).toBe(false);
  });

  it('torture-interface.cfc: an interface, bodiless functions', () => {
    const result = assertPartParity('fixtures/torture-interface.cfc', read('torture-interface.cfc'), 'cfscript', 4);
    expect(result.nodes.find((n) => n.kind === 'interface')?.docstring).toBe('An interface.');
    expect(result.nodes.find((n) => n.name === 'getOne')?.docstring).toBe('get one');
  });

  it.each(['\n', '\r\n'])('inline <cfquery> calls keep their file columns with %j', (eol) => {
    const first = '<cfquery name="q">SELECT #getId()#</cfquery>';
    const second = `🦊<cfquery name="a">SELECT '🍏', #one()#, #two()#</cfquery><cfquery name="b">SELECT #three()#`;
    const last = '  WHERE id = #four()#</cfquery>';
    const source = [first, '<cffunction name="lookup">', second, last, '</cffunction>'].join(eol);
    delete process.env.CODEGRAPH_KERNEL;
    delete process.env.CODEGRAPH_KERNEL_LANGS;
    const result = countingKernelCalls((calls) => {
      const extracted = extractFromSource('lookup.cfm', source);
      expect(calls).toEqual([{ language: 'cfml document', deferred: false }]);
      return extracted;
    });
    process.env.CODEGRAPH_KERNEL = '0';
    expect(canon(result)).toEqual(canon(extractFromSource('lookup.cfm', source)));
    const owner = result.nodes.find((n) => n.kind === 'function' && n.name === 'lookup');
    expect(owner).toBeDefined();
    expect(result.unresolvedReferences.filter((r) => r.referenceKind === 'calls')).toMatchObject([
      { referenceName: 'getId', line: 1, column: 26 },
      { referenceName: 'one', line: 3, column: second.indexOf('one'), fromNodeId: owner!.id },
      { referenceName: 'two', line: 3, column: second.indexOf('two'), fromNodeId: owner!.id },
      { referenceName: 'three', line: 3, column: second.indexOf('three'), fromNodeId: owner!.id },
      { referenceName: 'four', line: 4, column: last.indexOf('four'), fromNodeId: owner!.id },
    ]);
  });

  it('every <cfquery> body of the tag-based fixtures (cfquery)', () => {
    let calls = 0;
    for (const name of ['torture-tags.cfc', 'torture-template.cfm']) {
      for (const [i, body] of queryBodies(read(name)).entries()) {
        process.env.CODEGRAPH_KERNEL_LANGS = OPT_IN;
        delete process.env.CODEGRAPH_KERNEL;
        if (tryKernelExtract(`fixtures/${name}`, body, 'cfquery') === null) continue; // the broken one
        const result = assertPartParity(`fixtures/${name}#${i}`, body, 'cfquery');
        calls += result.unresolvedReferences.length;
      }
    }
    expect(calls).toBeGreaterThanOrEqual(5);
  });

  // CRLF and BOM variants — the shapes Windows checkouts and editors give.
  // Derived in memory so nothing can normalize them away.
  it.each(['torture.cfc', 'torture.cfs', 'torture-interface.cfc'])('%s CRLF and BOM parity', (name) => {
    const crlf = read(name).replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
    assertPartParity(`fixtures/${name} (crlf)`, crlf, 'cfscript', 4);
    assertPartParity(`fixtures/${name} (bom)`, '﻿' + read(name), 'cfscript', 4);
  });

  it('docstrings keep JavaScript whitespace semantics', () => {
    // U+0085 is whitespace to Rust, not to JavaScript; U+FEFF is the reverse.
    const source = [
      '// nel at the end\u0085',
      'function withNel() { return 1; }',
      '//﻿bom after the slashes',
      'function withBom() { return 2; }',
      '/*   line separator   */',
      'function withLs() { return 3; }',
      '',
    ].join('\n');
    assertPartParity('fixtures/whitespace.cfs', source, 'cfscript', 4);
  });

  it.each(CFML_FIXTURES)('%s: the engine path is the same with the kernel on and off', (name) => {
    const { calls } = assertEngineParity(`fixtures/${name}`, read(name));
    expect(calls.length, `${name}: parts reach the kernel`).toBeGreaterThan(0);
    expect(calls.some((c) => !c.deferred), `${name}: not every part deferred`).toBe(true);
  });

  it.each(['\n', '\r\n'])('inline <cfscript> calls use file columns with %j line endings', (eol) => {
    const lines = [
      '<p>Header</p>',
      '😀<cfscript> firstCall("🌻");</cfscript><cfscript>  secondCall();',
      '    laterCall();</cfscript>',
      '  <cfscript> recoveredCall(); x = "oops;</cfscript>',
    ];
    const source = lines.join(eol);
    const { result } = assertEngineParity('page.cfm', source);
    delete process.env.CODEGRAPH_KERNEL_LANGS;
    countingKernelCalls((calls) => {
      const doc = extractFromSource('page.cfm', source);
      expect(calls).toEqual([{ language: 'cfml document', deferred: false }]);
      expect(doc.unresolvedReferences.map((r) => [r.referenceName, r.line, r.column])).toEqual([
        ['firstCall', 2, lines[1]!.indexOf('firstCall')],
        ['secondCall', 2, lines[1]!.indexOf('secondCall')],
        ['laterCall', 3, lines[2]!.indexOf('laterCall')],
        ['recoveredCall', 4, lines[3]!.indexOf('recoveredCall')],
      ]);
      expect(canon(doc)).toEqual(canon(result));
    });
  });

  it.each(['\n', '\r\n'])('inline <cfscript> declarations use file columns with %j line breaks', (newline) => {
    const lines = [
      '<cfscript>function outer() { getId(); }</cfscript>',
      '<p>😀</p><cfscript>  function spanning() {',
      '  }',
      '    function later() {}',
      '</cfscript><cfscript>function kept() {} x = "oops;',
      '</cfscript>',
    ];
    const source = lines.join(newline);
    const file = 'inline.cfm';
    process.env.CODEGRAPH_KERNEL_LANGS = 'cfml';
    delete process.env.CODEGRAPH_KERNEL;
    const result = tryKernelExtract(file, source, 'cfml', 'cfml');
    expect(result).not.toBeNull();
    process.env.CODEGRAPH_KERNEL = '0';
    expect(canon(result!)).toEqual(canon(extractFromSource(file, source)));
    expect(result!.nodes.filter((n) => n.kind === 'function').map((n) =>
      [n.name, n.startLine, n.startColumn, n.endLine, n.endColumn]
    )).toEqual([
      ['outer', 1, 10, 1, lines[0].indexOf('</cfscript>')],
      ['spanning', 2, lines[1].indexOf('function'), 3, 3],
      ['later', 4, 4, 4, lines[3].length],
      ['kept', 5, lines[4].indexOf('function'), 5, lines[4].indexOf('}') + 1],
    ]);
  });

  it.each(['\n', '\r\n'])('inline <cfscript> calls keep their columns after an overrun with %j', (eol) => {
    // The quote in the paragraph makes the tag parser read through the first close.
    const line = '😀<cfscript>callSafe(); x="oops;</cfscript><p>he"re</p><cfscript>callEnd();</cfscript></cffunction>';
    const source = ['<cffunction name="run">', line].join(eol);
    const parts = assertEngineParity('Probe.cfm', source);
    expect(parts.calls).toContainEqual({ language: 'cfscript', deferred: false });
    delete process.env.CODEGRAPH_KERNEL_LANGS;
    countingKernelCalls((calls) => {
      const doc = extractFromSource('Probe.cfm', source);
      expect(calls).toEqual([{ language: 'cfml document', deferred: false }]);
      expect(canon(doc)).toEqual(canon(parts.result));
      expect(doc.errors.map((e) => [e.code, e.line])).toEqual([['partial_parse', 2]]);
      const owner = doc.nodes.find((n) => n.kind === 'function' && n.name === 'run');
      expect(owner).toBeDefined();
      expect(doc.unresolvedReferences.map((r) => [r.referenceName, r.line, r.column, r.fromNodeId])).toEqual([
        ['callSafe', 2, line.indexOf('callSafe'), owner!.id],
        ['callEnd', 2, line.indexOf('callEnd'), owner!.id],
      ]);
    });
  });

  it('a tag-based file sends its <cfscript> bodies, tag expressions and <cfquery> bodies to the kernel', () => {
    const { result, calls } = assertEngineParity('fixtures/torture-tags.cfc', read('torture-tags.cfc'));
    // Three <cfscript> bodies (one broken), two <cfquery> bodies (one broken),
    // the tag expressions once. The broken ones are read by the kernel too
    // (policy All: it reads a tree with an error itself); they deferred before.
    expect(calls.map((c) => `${c.language}${c.deferred ? ' deferred' : ''}`)).toEqual([
      'cfscript',
      'cfquery',
      'cfscript',
      'cfscript',
      'cfquery',
      'cfscript',
    ]);
    // The stitched result: a component-level <cfscript> function is a method
    // under the component, a body's calls are the function's.
    const configure = result.nodes.find((n) => n.name === 'configure');
    expect(configure?.kind).toBe('method');
    expect(configure?.qualifiedName).toBe('torture-tags::configure');
    expect(configure?.language).toBe('cfml');
    const getUsers = result.nodes.find((n) => n.name === 'getUsers');
    const fromGetUsers = result.unresolvedReferences.filter((r) => r.fromNodeId === getUsers?.id).map((r) => r.referenceName);
    expect(fromGetUsers).toEqual(expect.arrayContaining(['lcase', 'trim', 'process', 'variables.dao.save', 'getDsn', 'hasNext']));
    // The broken <cfquery> is recorded as a block that failed to parse.
    expect(result.errors.map((e) => e.code)).toContain('partial_parse');
  });

  it('agrees on live interpolations with the whole document, its parts and WASM', () => {
    const sql = [
      'component {',
      '  function list() {',
      "    queryExecute(\"select 'é😀', #first()##second()#, sqlFunction(), ##escapedSql()##, #",
      '      third()#");',
      '  }',
      '}',
    ];
    const tags = [
      '<cfcomponent>',
      '  <cffunction name="render" output="true">',
      '    <cfoutput>',
      '      é😀 <div-#first()##second()#>',
      '      </div-#first()##second()#>',
      '      ##escapedTag()##',
      '    </cfoutput>',
      '  </cffunction>',
      '</cfcomponent>',
    ];
    const fixtures = [
      { file: 'Query.cfc', lines: sql, owner: 'Query::list', expected: [['first', 3], ['second', 3], ['third', 4]] as const },
      { file: 'View.cfc', lines: tags, owner: 'View::render', expected: [['first', 4], ['second', 4]] as const },
      {
        file: 'Damaged.cfm',
        lines: [
          '<cfset before()><cfoutput><x-#a/# /></cfoutput><cfset after()><cfset tail()>',
          '<cfset before()><cfoutput><x-#a().# /></cfoutput><cfset after()><cfset tail()>',
          '<cfoutput>😀 <x-#one()##a().##two()# /><x-#a/# /><x-#three()# /></cfoutput><cfset tail()>',
        ],
        owner: 'Damaged.cfm',
        expected: [
          ['before', 1], ['after', 1], ['tail', 1], ['before', 2], ['after', 2], ['tail', 2],
          ['one', 3], ['two', 3], ['three', 3], ['tail', 3],
        ] as const,
      },
      {
        file: 'Different.cfm',
        lines: ['<cfoutput><#first()#>ok</#second()#></cfoutput>'],
        owner: 'Different.cfm',
        expected: [['first', 1], ['second', 1]] as const,
      },
      {
        file: 'WrapperProc.cfc',
        lines: [
          '<cfprocessingdirective suppresswhitespace="yes"><cfcomponent output="true">',
          '<cffunction name="paint"><#openIt()#>ok</#closeIt()#></cffunction></cfcomponent></cfprocessingdirective>',
        ],
        owner: 'WrapperProc.cfc::paint',
        expected: [['openIt', 2], ['closeIt', 2]] as const,
      },
      {
        file: 'Adjacent.cfm',
        lines: [
          "<cfoutput>é😀 <#same()##choose('a')#>ok",
          "é😀 </#same()##choose('A')#>",
          '<#first()##last()#>ok</#first()##last()#>',
          '<x-#left()##right()#>ok</X-#left()##right()#></cfoutput>',
        ],
        owner: 'Adjacent.cfm',
        expected: [['same', 1], ['choose', 1], ['choose', 2], ['first', 3], ['last', 3], ['left', 4], ['right', 4]] as const,
      },
      {
        file: 'AdjacentArgs.cfm',
        lines: [
          "<cfoutput><#a()##b()#></#a()##c('>')#></cfoutput>",
          "<cfoutput><#a()##b('<')#>#inside()#</#a()##b('<')#></cfoutput>",
          '<cfoutput><#a()##b()#>#inside()#</#a()##c(#inner()#)#></cfoutput>',
        ],
        owner: 'AdjacentArgs.cfm',
        expected: [
          ['a', 1], ['b', 1], ['c', 1],
          ['a', 2], ['b', 2], ['inside', 2],
          ['a', 3], ['b', 3], ['inside', 3], ['c', 3], ['inner', 3],
        ] as const,
      },
      {
        file: 'QuotedTag.cfc',
        lines: [
          '<cfcomponent>',
          '<cffunction name="render">',
          '<cfset before()>',
          "<cfoutput><x-#a()##b()#></x-#a()##c('</#d##e#>')#></cfoutput>",
          '<cfset after()>',
          '</cffunction>',
          '</cfcomponent>',
        ],
        owner: 'QuotedTag::render',
        expected: [['before', 3], ['a', 4], ['b', 4], ['after', 5]] as const,
      },
      {
        file: 'PairedCase.cfm',
        lines: [
          "<cfoutput><div-#pick('a')#>ok",
          "</div-#pick('A')#>",
          "<div-#pick('a')#>ok</DIV-#pick('a')#>",
          "<div-#same()##pick('a')#>ok",
          "</DIV-#same()##pick('A')#></cfoutput>",
          "<div-#literal('a')#>ok</div-#literal('A')#>",
        ],
        owner: 'PairedCase.cfm',
        expected: [['pick', 1], ['pick', 2], ['pick', 3], ['same', 4], ['pick', 4], ['pick', 5]] as const,
      },
      {
        file: 'Pair.cfc',
        lines: [
          '<cfcomponent>',
          '  <cffunction name="render">',
          '    <cfoutput><#make(first())#>',
          '      <#same()#>ok</#same()#>',
          '      é😀 </#make(second())#></cfoutput>',
          '    <x-#literalStart()#>ok</x-#literalEnd()#>',
          '  </cffunction>',
          '</cfcomponent>',
        ],
        owner: 'Pair::render',
        expected: [['make', 3], ['first', 3], ['same', 4], ['make', 5], ['second', 5]] as const,
      },
      { file: 'Nested.cfm', lines: ["<cfoutput><#wrap('#nested()#')# /></cfoutput>"], owner: 'Nested.cfm', expected: [['wrap', 1], ['nested', 1]] as const },
      { file: 'Context.cfm', lines: ['<cfset startHere()><x-#literal()# /><cfoutput><x-#live()# /></cfoutput>'], owner: 'Context.cfm', expected: [['startHere', 1], ['live', 1]] as const },
      {
        file: 'QuotedComment.cfs',
        lines: ['queryExecute("select #wrap(#mid(<!--- # "x" # ---> leaf())#)#, sqlOnly()");'],
        owner: 'QuotedComment.cfs',
        expected: [['wrap', 1], ['mid', 1], ['leaf', 1]] as const,
      },
      {
        file: 'Grouped.cfs',
        lines: [
          'queryExecute("SELECT 😀 #bad(# FROM foo WHERE x IN (#inside()#, sqlOnly(), #after()#), sqlOnly(), #lastCol()#");',
          'queryExecute("SELECT #wrap(#combine(#arg()#, middle(), #alt()#)#)#, sqlOnly()");',
          'queryExecute("SELECT 😀 #bad(# FROM t WHERE field IN (##escaped()##, #first()#, sqlOnly(), #second()#) AND field = #last()#, sqlEnd(), #live()#");',
          `queryExecute("SELECT #bad(# FROM t WHERE id IN ('#inside()#',sqlFunc(),'#after()#'), sqlEnd(), #live()#");`,
          `queryExecute("SELECT #wrap(#join('##escaped()##', '#inside()#', middle(), '#after()#')#)#");`,
        ],
        owner: 'Grouped.cfs',
        expected: [
          ['inside', 1], ['after', 1], ['lastCol', 1],
          ['wrap', 2], ['combine', 2], ['arg', 2], ['middle', 2], ['alt', 2],
          ['first', 3], ['second', 3], ['last', 3], ['live', 3],
          ['inside', 4], ['after', 4], ['live', 4],
          ['wrap', 5], ['join', 5], ['inside', 5], ['middle', 5], ['after', 5],
        ] as const,
      },
      {
        file: 'Recovered.cfs',
        lines: ['queryExecute("select #bad(# FROM sqlOnly() LIMIT #safe()# OFFSET #)#");'],
        owner: 'Recovered.cfs',
        expected: [['safe', 1]] as const,
      },
      { file: 'Quotes.cfs', lines: [`queryExecute("select #wrap('it''s #nested()#')#, ##literal()##");`], owner: 'Quotes.cfs', expected: [['wrap', 1], ['nested', 1]] as const },
      {
        file: 'Comments.cfs',
        lines: [
          `queryExecute("select #wrap(/* don't */ here())#, abs(3), #other(/* it's ok */ ok())#");`,
          `queryExecute("select #second(// don't #ignored()#\r`,
          `  inner())#, abs(3), #live()#");`,
          `queryExecute("select #last(// don't\u2028 finalCall())#, abs(3), #after()#");`,
          `queryExecute("select #wrap(<!--- don't <!--- #ignored()# ---> 😀 ---> here())#, #live()#");`,
          `queryExecute("select #a /#, #after()#, #tail()#");`,
        ],
        owner: 'Comments.cfs',
        expected: [
          ['wrap', 1], ['here', 1], ['other', 1], ['ok', 1], ['second', 2], ['inner', 3], ['live', 3],
          ['last', 4], ['finalCall', 4], ['after', 4], ['wrap', 5], ['here', 5], ['live', 5], ['after', 6], ['tail', 6],
        ] as const,
      },
    ];
    for (const { file, lines, owner, expected } of fixtures) {
      const source = lines.join('\n');
      const parts = assertEngineParity(file, source);
      expect(parts.calls).toContainEqual({ language: 'cfscript', deferred: false });
      delete process.env.CODEGRAPH_KERNEL_LANGS;
      countingKernelCalls((calls) => {
        const result = extractFromSource(file, source);
        expect(calls).toEqual([{ language: 'cfml document', deferred: false }]);
        expect(canon(result)).toEqual(canon(parts.result));
        const method = result.nodes.find((node) => node.qualifiedName === owner);
        expect(method).toBeDefined();
        expect(result.unresolvedReferences.map((ref) => [ref.referenceName, ref.line, ref.column, ref.fromNodeId])).toEqual(
          expected.map(([name, line]) => [name, line, lines[line - 1].indexOf(name + '('), method?.id]),
        );
      });
    }
  });

  it('keeps nested queryExecute calls in emission order through both query batches', () => {
    const lines = [
      'component {',
      '  function run() {',
      `    queryExecute("select é😀 #wrap(queryExecute('select é😀 #same()#'),`,
      `      queryExecute('select`,
      `        é😀 #same()#'), queryExecute('select ##hidden()##, #last()#'))#, #tail()#", [bindIt()]);`,
      `    queryExecute("select #bad(# FROM sqlOnly() LIMIT #retry(queryExecute('select #safe()#'))# OFFSET #)#");`,
      '  }',
      '  function again() {',
      `    queryExecute("select #outer(queryExecute('select #bad(# FROM sqlOnly() LIMIT #live()# OFFSET #)#'))#");`,
      '  }',
      '}',
    ];
    const source = lines.join('\r\n');
    const file = 'Nested.cfc';
    const part = assertPartParity(file, source, 'cfscript', 4);
    expect(part.errors).toEqual([]);
    const owners = new Map(part.nodes.map((node) => [node.id, node.qualifiedName]));
    // The CFML document reader supplies the class name after part extraction.
    const call = (name: string, line: number, method = 'run') =>
      ['calls', name, line, lines[line - 1].indexOf(name + '('), `<anonymous>::${method}`];
    expect(part.unresolvedReferences.map((ref) =>
      [ref.referenceKind, ref.referenceName, ref.line, ref.column, owners.get(ref.fromNodeId)],
    )).toEqual([
      call('bindIt', 5), call('wrap', 3), call('same', 3), call('same', 5), call('last', 5), call('tail', 5),
      call('retry', 6), call('safe', 6), call('outer', 9, 'again'), call('live', 9, 'again'),
    ]);
  });

  it.each([
    `it's there <div title="#kept()#"></div> isn't`,
    `it's there <#kept()#></#kept()#> isn't`,
    'go to https://example.test/<div title="#kept()#"></div>\r\n',
  ])('preserves live HTML in %j with the whole document, its parts and WASM', (markup) => {
    const file = 'Damaged.cfm';
    const source = `<cfoutput><#a()##b()#>#inside()#</#a()##c()>${markup}#>#tail()#</cfoutput>`;
    const parts = assertEngineParity(file, source);
    expect(parts.calls).toContainEqual({ language: 'cfscript', deferred: false });
    delete process.env.CODEGRAPH_KERNEL_LANGS;
    countingKernelCalls((calls) => {
      const result = extractFromSource(file, source);
      expect(calls).toEqual([{ language: 'cfml document', deferred: false }]);
      expect(canon(result)).toEqual(canon(parts.result));
      const page = result.nodes.find((node) => node.kind === 'file');
      expect(page).toBeDefined();
      const lines = source.split('\r\n');
      const tailRow = lines.length - 1;
      expect(result.unresolvedReferences
        .filter((r) => r.referenceKind === 'calls')
        .map((r) => [r.referenceName, r.line, r.column, r.fromNodeId]))
        .toEqual([
          ['a', 1, lines[0]!.indexOf('a('), page?.id],
          ['b', 1, lines[0]!.indexOf('b('), page?.id],
          ['inside', 1, lines[0]!.indexOf('inside('), page?.id],
          ['a', 1, lines[0]!.lastIndexOf('a('), page?.id],
          ['kept', 1, lines[0]!.indexOf('kept('), page?.id],
          ['tail', tailRow + 1, lines[tailRow]!.indexOf('tail('), page?.id],
        ]);
    });
  });

  it('keeps nested SQL interpolation calls in their methods across a malformed expression', () => {
    const lines = [
      'component {',
      '  function first() {',
      '    queryExecute("select é😀 #foo(x, #bar()#, #baz()#)#, #broken((#");',
      '    queryExecute("select #outer(#inner(<!--- #hidden()# <!--- # ---> 😀 ---> ok())#)#, #later()#");',
      '    queryExecute("select #wrap(#child(/* # hidden() */ firstArg(), // # hidden()',
      '        lastArg())#)#, #after()#");',
      '    queryExecute("select #bad(# AS x, sqlOnly(), #safe()# AS y, #)#, #endHere()#");',
      '    queryExecute("select 😀 #wrap(#mid(<!--- # "x" # ---> leaf())#)#, sqlOnly(), #lastCol()#");',
      '    queryExecute("select #bad(# AND sqlOnly() IS NOT NULL AND #safe()# AND #)#, #tailCol(#nested()#)#");',
      '  }',
      '  function second() {',
      '    queryExecute("select #live()#, literal(), #tail()#");',
      '  }',
      '}',
    ];
    const file = 'Bounds.cfc';
    const source = lines.join('\r\n');
    const parts = assertEngineParity(file, source);
    expect(parts.calls).toEqual([{ language: 'cfscript', deferred: false }]);
    delete process.env.CODEGRAPH_KERNEL_LANGS;
    countingKernelCalls((calls) => {
      const result = extractFromSource(file, source);
      expect(calls).toEqual([{ language: 'cfml document', deferred: false }]);
      expect(canon(result)).toEqual(canon(parts.result));
      const owners = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
      expect(result.unresolvedReferences.map((ref) => [ref.referenceKind, ref.referenceName, ref.line, ref.column, owners.get(ref.fromNodeId)])).toEqual([
        ...['foo', 'bar', 'baz'].map((name) => ['calls', name, 3, lines[2].indexOf(name), 'Bounds::first']),
        ...['outer', 'inner', 'ok', 'later'].map((name) => ['calls', name, 4, lines[3].indexOf(name), 'Bounds::first']),
        ...['wrap', 'child', 'firstArg'].map((name) => ['calls', name, 5, lines[4].indexOf(name), 'Bounds::first']),
        ...['lastArg', 'after'].map((name) => ['calls', name, 6, lines[5].indexOf(name), 'Bounds::first']),
        ...['safe', 'endHere'].map((name) => ['calls', name, 7, lines[6].indexOf(name), 'Bounds::first']),
        ...['wrap', 'mid', 'leaf', 'lastCol'].map((name) => ['calls', name, 8, lines[7].indexOf(name), 'Bounds::first']),
        ...['safe', 'tailCol', 'nested'].map((name) => ['calls', name, 9, lines[8].indexOf(name), 'Bounds::first']),
        ...['live', 'tail'].map((name) => ['calls', name, 12, lines[11].indexOf(name), 'Bounds::second']),
      ]);
    });
  });

  it('files with parse errors are read by the kernel (they deferred before): the reference result, part and engine path', () => {
    const broken = 'component {\n  function a() { var x = ; }\n  function b() { ok(); }\n}\n';
    process.env.CODEGRAPH_KERNEL_LANGS = OPT_IN;
    delete process.env.CODEGRAPH_KERNEL;
    // The part, kernel against the reference (it was null: a deferral).
    expect(assertPartParity('src/Direct.cfc', broken, 'cfscript', 3)).not.toBeNull();
    const { result, calls } = assertEngineParity('src/Broken.cfc', broken);
    expect(calls).toEqual([{ language: 'cfscript', deferred: false }]);
    expect(result.nodes.some((n) => n.kind === 'class' && n.name === 'Broken')).toBe(true);
  });

  /** The kernel with its test-support exports (kernel-error-trees.md). */
  const debugKernel = () => getKernel() as unknown as { debugSetErrorTreePolicy(language: string, policy?: string): string };

  it("one file's parts: a deferred part does not keep the next one from the kernel", () => {
    // Two <cfscript> bodies, the first broken. The one-slot defer memo is keyed
    // by path, text and language: the second body (another text) still goes
    // to the kernel; a third identical to the broken one is not sent again.
    // A broken body defers only under policy Defer now, set on this thread
    // for this case (the memo is what it pins); under the shipped policy, All,
    // the kernel reads all three, below.
    const source = [
      '<cfcomponent>',
      '<cfscript>var x = ;</cfscript>',
      '<cfscript>function good() { fine(); }</cfscript>',
      '<cfscript>var x = ;</cfscript>',
      '</cfcomponent>',
      '',
    ].join('\n');
    expect(debugKernel().debugSetErrorTreePolicy('cfscript', 'defer')).toBe('defer');
    try {
      const { result, calls } = assertEngineParity('src/Parts.cfc', source);
      expect(calls).toEqual([
        { language: 'cfscript', deferred: true },
        { language: 'cfscript', deferred: false },
      ]);
      expect(result.nodes.find((n) => n.name === 'good')?.kind).toBe('method');
    } finally {
      expect(debugKernel().debugSetErrorTreePolicy('cfscript')).toBe('all');
    }
    // (Another path: the memo still holds the broken body under the first.)
    const { result, calls } = assertEngineParity('src/PartsAll.cfc', source);
    expect(calls).toEqual([
      { language: 'cfscript', deferred: false },
      { language: 'cfscript', deferred: false },
      { language: 'cfscript', deferred: false },
    ]);
    expect(result.nodes.find((n) => n.name === 'good')?.kind).toBe('method');
  });

  it("the parse worker's undecoded fast path steps aside for a .cfs file", () => {
    // Read whole, a `.cfs` file would skip the CFML extractor (its component
    // named after the file). The worker hands it to extractFromSource
    // instead (parse-worker.ts); the raw entry point reads what it is given.
    const worker = fs.readFileSync(path.join(__dirname, '..', 'src', 'extraction', 'parse-worker.ts'), 'utf8');
    expect(worker).toMatch(/language !== 'cfscript'/);
    process.env.CODEGRAPH_KERNEL_LANGS = OPT_IN;
    delete process.env.CODEGRAPH_KERNEL;
    expect(tryKernelExtractRaw('fixtures/torture.cfs', read('torture.cfs'), 'cfscript')).not.toBeNull();
    // A `.cfc`/`.cfm` file is language `cfml`, a document the kernel takes
    // only when `cfml` is routed (by default: kernel-document-parity.test.ts),
    // not with the parts named alone.
    expect(kernelRoutes('cfml' as never)).toBe(false);
  });

  // The routing decision (2026-12-02): cfscript and cfquery are routed by
  // default, the native engine being the default and not the TypeScript one
  // (kernel/index.ts). With no variable set the parts go to the kernel and the
  // result is the reference's; CODEGRAPH_KERNEL=0 still sends every part to
  // the reference, even with CODEGRAPH_KERNEL_LANGS=all; routing them by name
  // is the same as the default. Since 2026-12-08 the default reads each file
  // whole, a document (`cfml document`), and the parts reach the kernel one by
  // one when they are named alone: both give the reference's result.
  it('is routed by default: the default route gives the reference result, and CODEGRAPH_KERNEL=0 is the reference', () => {
    const languagesCalled: Record<string, string[]> = {};
    // A tag file with a <cfscript> body and a <cfquery> body, a bare-script
    // `.cfs`, a bare-script `.cfc`, and a tag-based component (three
    // <cfscript> bodies and two <cfquery> bodies, one of each broken).
    for (const name of ['torture-template.cfm', 'torture.cfs', 'torture.cfc', 'torture-tags.cfc']) {
      const source = read(name);
      countingKernelCalls((calls) => {
        // The kill switch: the reference path, and the kernel is never called.
        process.env.CODEGRAPH_KERNEL = '0';
        delete process.env.CODEGRAPH_KERNEL_LANGS;
        expect(kernelRoutes('cfscript')).toBe(false);
        expect(kernelRoutes('cfquery')).toBe(false);
        calls.length = 0;
        const reference = canon(extractFromSource(`fixtures/${name}`, source));
        expect(reference.nodes.length).toBeGreaterThan(1);
        // ... with every language named as well.
        process.env.CODEGRAPH_KERNEL_LANGS = 'all';
        expect(kernelRoutes('cfscript')).toBe(false);
        expect(canon(extractFromSource(`fixtures/${name}`, source)), name).toEqual(reference);
        expect(tryKernelExtract(`fixtures/${name}`, source, 'cfscript')).toBeNull();
        expect(tryKernelExtractRaw(`fixtures/${name}`, source, 'cfscript')).toBeNull();
        expect(calls, `${name}: no kernel call with CODEGRAPH_KERNEL=0`).toEqual([]);

        // A clean environment: the file goes to the kernel whole, and the result is the reference's.
        delete process.env.CODEGRAPH_KERNEL;
        delete process.env.CODEGRAPH_KERNEL_LANGS;
        expect(kernelRoutes('cfscript')).toBe(true);
        expect(kernelRoutes('cfquery')).toBe(true);
        expect(kernelRoutes('java')).toBe(true);
        // The tag walk is the kernel's too: a CFML file is a document.
        expect(kernelRoutes('cfml' as never)).toBe(true);
        calls.length = 0;
        expect(canon(extractFromSource(`fixtures/${name}`, source)), name).toEqual(reference);
        expect(calls, name).toEqual([{ language: 'cfml document', deferred: false }]);

        // The parts routed by name: each part read by the kernel, the same result.
        process.env.CODEGRAPH_KERNEL_LANGS = OPT_IN;
        expect(kernelRoutes('cfml' as never)).toBe(false);
        calls.length = 0;
        expect(canon(extractFromSource(`fixtures/${name}`, source)), name).toEqual(reference);
        expect(calls.length, name).toBeGreaterThan(0);
        expect(calls.some((c) => !c.deferred), name).toBe(true);
        languagesCalled[name] = [...new Set(calls.map((c) => c.language))].sort();
      });
    }
    // Each kind of part reaches the kernel with the parts named alone.
    expect(languagesCalled['torture-template.cfm']).toEqual(['cfquery', 'cfscript']);
    expect(languagesCalled['torture-tags.cfc']).toEqual(['cfquery', 'cfscript']);
    expect(languagesCalled['torture.cfs']).toEqual(['cfscript']);
    expect(languagesCalled['torture.cfc']).toEqual(['cfscript']);
    // The raw entry point takes a bare script by default too (the parse
    // worker still hands a `.cfs` file to extractFromSource, above).
    delete process.env.CODEGRAPH_KERNEL;
    delete process.env.CODEGRAPH_KERNEL_LANGS;
    expect(tryKernelExtractRaw('fixtures/torture.cfs', read('torture.cfs'), 'cfscript')).not.toBeNull();
  });

  describe('the grammar faults fixed in the scanners, on the kernel arm (child process)', () => {
    /** Under the parse worker's 30 s hard per-file timeout a hang would run into. */
    const DEADLINE_MS = 20_000;
    const DIST = path.resolve(__dirname, '../dist');

    interface Arms {
      same: boolean;
      kernel: string;
      reference: string;
      calls: number;
      deferred: number;
    }

    /** The reference arm's reference names, in order. */
    const refNames = (arms: Arms): string[] =>
      (JSON.parse(arms.reference) as { refs: string[] }).refs.map((r) => (JSON.parse(r) as { referenceName: string }).referenceName);

    /**
     * Each source through the engine path in a child process, routed (kernel
     * calls and deferrals counted) and with the kernel off, compared in
     * emission order there. The child's error mode is the addon's own: a
     * failed native assertion prints to stderr and ends it (crt_error_mode.c).
     */
    function bothArmsInChild(sources: Record<string, string>): Record<string, Arms> {
      const script = `
const path = require('path');
const { initGrammars, loadGrammarsForLanguages } = require(path.join(process.argv[1], 'extraction/grammars.js'));
const { extractFromSource } = require(path.join(process.argv[1], 'extraction/index.js'));
const kernel = require(path.join(process.argv[1], 'extraction/kernel/index.js'));
const sorted = (o) => JSON.stringify(o, Object.keys(o).filter((k) => k !== 'updatedAt').sort());
const canon = (r) => JSON.stringify({ nodes: r.nodes.map(sorted), edges: r.edges.map(sorted), refs: r.unresolvedReferences.map(sorted), errors: r.errors.map(sorted) });
(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cfml', 'cfscript', 'cfquery']);
  const k = kernel.getKernel();
  if (!k) throw new Error('no kernel');
  const calls = { n: 0, deferred: 0 };
  const extractFile = k.extractFile.bind(k);
  k.extractFile = (...a) => {
    calls.n++;
    try { return extractFile(...a); } catch (err) {
      if (String((err && err.message) || err).includes('defer:')) calls.deferred++;
      throw err;
    }
  };
  const out = {};
  for (const [file, source] of Object.entries(JSON.parse(process.argv[2]))) {
    process.env.CODEGRAPH_KERNEL_LANGS = ${JSON.stringify(OPT_IN)};
    delete process.env.CODEGRAPH_KERNEL;
    const before = { ...calls };
    const viaKernel = canon(extractFromSource(file, source));
    const made = { n: calls.n - before.n, deferred: calls.deferred - before.deferred };
    process.env.CODEGRAPH_KERNEL = '0';
    const reference = canon(extractFromSource(file, source));
    out[file] = { same: viaKernel === reference, kernel: viaKernel, reference, calls: made.n, deferred: made.deferred };
  }
  process.stdout.write(JSON.stringify(out));
})();
`;
      const child = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, '-e', script, DIST, JSON.stringify(sources)], {
        encoding: 'utf8',
        timeout: DEADLINE_MS,
        env: { ...process.env, CODEGRAPH_TELEMETRY: '0' },
      });
      expect(child.signal, `the kernel arm did not finish within ${DEADLINE_MS}ms: ${child.stderr}`).toBeNull();
      expect(child.status, child.stderr).toBe(0);
      const out = JSON.parse(child.stdout) as Record<string, Arms>;
      expect(Object.keys(out).sort()).toEqual(Object.keys(sources).sort());
      for (const [file, arms] of Object.entries(out)) {
        expect(arms.kernel, file).toEqual(arms.reference);
        expect(arms.same, file).toBe(true);
        expect(arms.calls, `${file}: reaches the kernel`).toBeGreaterThan(0);
      }
      return out;
    }

    const component = (body: string) => `component {\n\tfunction list() {\n${body}\n\t}\n}\n`;

    it('a single-quoted queryExecute with no double quote after it: read by the kernel, the reference result', () => {
      const out = bothArmsInChild({
        'alone.cfs': "x = queryExecute( 'SELECT 1' );",
        'alone-crlf.cfs': "x = queryExecute( 'SELECT 1' );\r\n",
        'svc.cfc': component("\t\treturn queryExecute( 'SELECT * FROM t WHERE id = :id', { id: 1 } );"),
        'page.cfm': "<cfscript>\n\tx = queryExecute( 'SELECT 1' );\n</cfscript>\n",
      });
      for (const [file, arms] of Object.entries(out)) {
        expect(arms.deferred, `${file}: the clean part is the kernel's`).toBe(0);
        // A `query_expression` since tree-sitter-cfml 0.26.38, as the double-quoted form always
        // was: no reference on either arm (it was a plain call to queryExecute before).
        expect(refNames(arms), file).toEqual([]);
      }
    }, DEADLINE_MS + 10_000);

    it('the unterminated forms: the kernel reads each (it deferred each before), and the result is the reference one', () => {
      const out = bothArmsInChild({
        'dq.cfs': 'x = queryExecute( "SELECT 1 );',
        'sq.cfs': "x = queryExecute( 'SELECT 1 );",
        'concat.cfs': 'x = queryExecute( "a" & "b );',
        'bare.cfs': 'queryExecute("x',
        'then-code.cfs': 'x = queryExecute( "SELECT 1 ); y = 2; function f() {}',
        'svc.cfc': component('\t\treturn queryExecute( "SELECT 1 );'),
        'page.cfm': '<cfoutput>#before()#</cfoutput>\n<cfscript>\n\tqueryExecute( "x\n</cfscript>\n<cfset z = after()>\n',
      });
      // Each is a tree with an error, which the kernel reads itself (policy All).
      for (const [file, arms] of Object.entries(out)) expect(arms.deferred, file).toBe(0);
      // The tag grammar cannot close that <cfscript> block (an unterminated string, read by the
      // tag grammar since 0.26.38): it is blanked and parsed again, so its body still reaches the
      // script grammar (a tree with an error, read by the kernel) and the tag expressions after
      // it are read.
      expect(refNames(out['page.cfm']!)).toEqual(['before', 'after']);
    }, DEADLINE_MS + 10_000);

    it('<cfscript> blocks the tag grammar cannot close: the reference result on both arms', () => {
      const out = bothArmsInChild({
        'dq.cfm': '<cfset a = before()>\n<cfscript>\nx = "oops;\ny = inside();\n</cfscript>\n<cfset z = after()>\n',
        'crlf.cfm': "<cfset a = before()>\r\n<cfscript>\r\nx = 'oops;\r\n</cfscript>\r\n<cfset z = after()>\r\n",
        'query-after.cfm': '<cfset a = before()>\n<cfscript>\nx = "oops;\n</cfscript>\n<cfquery name="q">SELECT a FROM t WHERE id = #getId()#</cfquery>\n',
        'two.cfm': '<cfset a = before()>\n<cfscript>\nx = "one;\n</cfscript>\n<cfset m = middle()>\n<cfscript>\ny = \'two;\n</cfscript>\n<cfset z = after()>\n',
        'Svc.cfc':
          '<cfcomponent>\n<cffunction name="f">\n<cfscript>\nx = "oops;\n</cfscript>\n</cffunction>\n<cffunction name="g"><cfreturn other()></cffunction>\n</cfcomponent>\n',
        'last.cfm': '<cfset a = before()>\n<cfscript>\nx = "oops;\ny = inside();\n',
      });
      for (const [file, arms] of Object.entries(out)) {
        const errors = (JSON.parse(arms.reference) as { errors: string[] }).errors.map((e) => JSON.parse(e) as { code: string });
        expect(errors.map((e) => e.code), file).toContain('partial_parse');
      }
      // Their bodies are trees with errors, read by the kernel (they deferred before).
      for (const file of ['dq.cfm', 'crlf.cfm', 'query-after.cfm', 'two.cfm', 'Svc.cfc']) expect(out[file]!.deferred, file).toBe(0);
      expect(refNames(out['dq.cfm']!)).toEqual(['before', 'after']);
      expect(refNames(out['query-after.cfm']!)).toEqual(['getId', 'before']);
      expect(refNames(out['two.cfm']!)).toEqual(['before', 'middle', 'after']);
      expect(refNames(out['Svc.cfc']!)).toEqual(['other']);
      expect(refNames(out['last.cfm']!)).toEqual(['before']);
    }, DEADLINE_MS + 10_000);

    it('<cfscript> blocks a later block closed (no error in the tag tree): the reference result on both arms', () => {
      const bad = (text: string) => `<cfscript>\n${text}\n</cfscript>\n`;
      const out = bothArmsInChild({
        'prose.cfm': `${bad('x = "oops;\ny = lost();')}<cfset m = middle()>\n<p>it"s here</p>\n<cfscript>\nfunction later() { return deep(); }\n</cfscript>\n<cfset z = after()>\n`,
        'Fn.cfc': `<cfcomponent>\n<cffunction name="f">\n${bad('x = "oops;\ny = lost();')}</cffunction>\n<cffunction name="g"><cfreturn other()></cffunction>\n<!--- it"s --->\n<cffunction name="h">\n<cfscript>\nreturn third();\n</cfscript>\n</cffunction>\n</cfcomponent>\n`,
        'two-same.cfm': `${bad("x = 'one;")}<cfset m = middle()>\n${bad("y = 'two;")}<cfset z = after()>\n`,
        'three-other.cfm': `${bad('x = "a0;')}<cfset m0 = mid0()>\n${bad("x = 'a1;")}<cfset m1 = mid1()>\n${bad('x = "a2;')}<cfset m2 = mid2()>\n<cfset z = after()>\n`,
        'close-in-string-and-error.cfm': '<cfset a = before()>\n<cfscript>\nx = "</cfscript>"; y = (;\nz = inside();\n</cfscript>\n<cfset w = after()>\n',
      });
      for (const [file, arms] of Object.entries(out)) {
        const errors = (JSON.parse(arms.reference) as { errors: string[] }).errors.map((e) => JSON.parse(e) as { code: string });
        expect(errors.map((e) => e.code), file).toContain('partial_parse');
        // The broken bodies are read by the kernel (they deferred before).
        expect(arms.deferred, file).toBe(0);
      }
      expect(refNames(out['prose.cfm']!)).toEqual(['deep', 'middle', 'after']);
      expect(refNames(out['Fn.cfc']!)).toEqual(['third', 'other']);
      expect(refNames(out['two-same.cfm']!)).toEqual(['middle', 'after']);
      expect(refNames(out['three-other.cfm']!)).toEqual(['mid0', 'mid1', 'mid2', 'after']);
      expect(refNames(out['close-in-string-and-error.cfm']!)).toEqual(['before', 'after']);
    }, DEADLINE_MS + 10_000);

    it('a <cfquery> body holding each CFML tag the query grammar has no token for: the reference result', () => {
      // TAGS of __tests__/cfml-query-scanner.test.ts.
      const TAGS: Record<string, string> = {
        cfscript: '<cfscript>x = 1;</cfscript>',
        'cfscript-open': '<cfscript>',
        cffunction: '<cffunction name="f">',
        cfquery: '<cfquery name="q2">SELECT 2',
        cfsavecontent: '<cfsavecontent variable="v">x</cfsavecontent>',
        cfxml: '<cfxml variable="v"><a/></cfxml>',
        cfcomponent: '<cfcomponent name="Zip">',
        'cfcomponent-close': '</cfcomponent>',
        'dynamic-close': '</#x#>',
      };
      const page = (tag: string) => `<cfquery name="q">\n\tSELECT a FROM t WHERE id = #getId()#\n\t${tag}\n</cfquery>\n<cfset y = other()>\n`;
      const out = bothArmsInChild({
        ...Object.fromEntries(Object.entries(TAGS).map(([name, tag]) => [`${name}.cfm`, page(tag)])),
        // The verifier's shapes: a commented-out or nested <cfquery> inside a
        // query body, and the tag inside a comment or a string.
        'e1.cfm': '<cfquery name="a">\n  SELECT * FROM t\n  <!--- <cfquery name="old">SELECT 1 --->\n</cfquery>\n',
        'e2.cfm': '<cfquery name="a">\n  SELECT 1\n  <cfquery name="b">SELECT 2</cfquery>\n</cfquery>\n',
        'e3.cfm': '<cfquery name="a">\n  SELECT 1 -- <cfquery\n</cfquery>\n',
        'e4.cfm': '<cfquery name="a">\n  SELECT "<cfquery>"\n</cfquery>\n',
      });
      for (const name of Object.keys(TAGS)) {
        // The query part (a tree with an error) and the tag expression after it are both the
        // kernel's; the query part deferred to the wasm extractor before.
        expect(out[`${name}.cfm`]!.deferred, name).toBe(0);
        expect(out[`${name}.cfm`]!.calls, name).toBeGreaterThan(out[`${name}.cfm`]!.deferred);
        expect(refNames(out[`${name}.cfm`]!), name).toContain('other');
      }
    }, DEADLINE_MS + 10_000);

    it('non-ASCII characters where a native C library classifies differently from the wasm runtime', () => {
      // The scanners' iswspace / iswalpha / iswalnum / iswdigit / towupper /
      // towlower answer from tables taken from the wasm runtime
      // (codegraph-kernel/grammars/cfml/cg_wctype.h). With MSVC's own functions
      // a native parse of these came out different: U+00A0, U+1680, U+2007 and
      // U+202F are spaces there, U+00B2 a digit, U+02B9 and U+0E2F letters,
      // U+212A and U+017F do not fold to 'k' and 'S', and its 16-bit wint_t
      // reads U+10020 / U+10030 / U+10043 as ' ' / '0' / 'C'. (A <cfquery> body
      // holding `<cfſcript>` reaches the second fault's guard, hence the child.)
      const CHARS = ['\u00A0', '\u1680', '\u2007', '\u202F', '\u00B2', '\u0E2F', '\u02B9', '\u212A', '\u017F', '\u00E9', '\u{10020}', '\u{10030}', '\u{10043}'];
      const SCRIPT = [
        (c: string) => `x = 1${c}\ny = 2`,
        (c: string) => `x = 1 ${c}\n++y;`,
        (c: string) => `x = a${c}\n.5`,
        (c: string) => `x = a\n.${c}5;`,
        (c: string) => `x = 1${c}`,
        (c: string) => `while (true) { brea${c}; }\nfunction f${c}() { ${c}return g(); }`,
      ];
      const QUERY = [
        (c: string) => `SELECT a <cf${c}queryparam value="1">`,
        (c: string) => `SELECT a <cfqueryparam${c}value="#x#">`,
        (c: string) => `SELECT a <cf${c}cript>x = 1;</cfscript>`,
        (c: string) => `SELECT a <cfquer${c} name="q">`,
        (c: string) => `SELECT a </cf${c}uery>`,
        (c: string) => `SELECT a <cfoutput${c}>#x#</cfoutput>`,
        (c: string) => `SELECT a <cfif x>b<cfelse${c}>c</cfif> #f()#`,
        (c: string) => `SELECT a &#x4${c}; b #g()#`,
      ];
      const sources: Record<string, string> = {};
      CHARS.forEach((c, ci) => {
        SCRIPT.forEach((f, i) => (sources[`s${i}-${ci}.cfs`] = f(c)));
        QUERY.forEach((f, i) => (sources[`q${i}-${ci}.cfm`] = `<cfquery name="q">${f(c)}</cfquery>\n<cfset z = h()>\n`));
      });
      const out = bothArmsInChild(sources);
      const read = Object.values(out).reduce((n, arms) => n + arms.calls - arms.deferred, 0);
      // Most of them parse clean, so the kernel reads them and the result is still the reference one.
      expect(read).toBeGreaterThan(Object.keys(sources).length / 2);
    }, DEADLINE_MS + 10_000);
  });

  it('an indexed project holds the same CFML graph on both arms (the worker path, the default route)', async () => {
    const files: Record<string, string> = Object.fromEntries(CFML_FIXTURES.map((n) => [n, read(n)]));
    const graphOf = async (kernelOff: boolean): Promise<string[]> => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-cfml-index-'));
      for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
      // The kernel arm is the environment a user has: no variable set.
      delete process.env.CODEGRAPH_KERNEL_LANGS;
      if (kernelOff) process.env.CODEGRAPH_KERNEL = '0';
      else delete process.env.CODEGRAPH_KERNEL;
      const cg = await CodeGraph.init(dir);
      try {
        await cg.indexAll();
        const lines: string[] = [];
        for (const name of Object.keys(files).sort()) {
          const nodes = cg.getNodesInFile(name);
          for (const n of nodes) {
            lines.push(`${n.id} ${n.kind} ${n.qualifiedName} ${n.startLine}:${n.startColumn}-${n.endLine}:${n.endColumn} ${n.language} ${n.signature ?? ''} ${n.docstring ?? ''}`);
          }
          for (const e of cg.getOutgoingEdgesFrom(nodes.map((n) => n.id))) {
            lines.push(`edge ${e.source} ${e.kind} ${e.target}`);
          }
        }
        return lines.sort();
      } finally {
        cg.destroy();
        delete process.env.CODEGRAPH_KERNEL;
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
    const viaKernel = await graphOf(false);
    const viaWasm = await graphOf(true);
    expect(viaKernel).toEqual(viaWasm);
    // The `.cfs` file's component is named after the file on both arms.
    expect(viaKernel.some((l) => / class torture\.cfs::torture /.test(l) || / class torture /.test(l))).toBe(true);
  }, 120_000);
});
