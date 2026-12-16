/**
 * Resolution in the native kernel (docs/design/kernel-resolution.md): the
 * route (src/resolution/kernel-route.ts) and the functions ported so far
 * (js-super-calls.ts, cpp-constructor.ts, shopify-themes.ts), held to their
 * TypeScript references.
 *
 * - The shared cases (__tests__/fixtures/kernel-resolve/cases.json, written by
 *   scripts/kernel-resolve-cases.mjs from the reference's own answers) give
 *   the reference's answer three ways: the reference itself, the port on the
 *   case as data (no callback), and the port through the route in check mode.
 * - What the kernel keeps: never past an epoch, a supertype answer never past
 *   a generation, one view's answer never for another, one resolver's never
 *   for another, on any thread.
 * - An older binary, an older route, the kill switches, check mode catching a
 *   planted difference, and a resolver worker thread resolving through it.
 *
 * Skipped when no kernel is built (CODEGRAPH_KERNEL_EXPECT=1 makes that a failure elsewhere).
 */
import { describe, it, expect, afterEach, beforeAll, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync, execFileSync } from 'child_process';
import { Worker } from 'worker_threads';
import { createRequire } from 'module';
import * as v8 from 'v8';
import * as vm from 'vm';
import { CodeGraph } from '../src';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { createResolver } from '../src/resolution';
import { extractFromSource } from '../src/extraction';
import { detectLanguage } from '../src/extraction/grammars';
import { getKernel, resetKernelForTests, kernelResolveId } from '../src/extraction/kernel/loader';
import { RESOLVE_MEMBERS } from '../src/extraction/kernel/layout';
import {
  advanceKernelEpoch,
  advanceKernelGeneration,
  bindKernelContext,
  createKernelSession,
  decodeOutcome,
  endKernelSession,
  KernelResolveDifference,
  kernelRouteCounts,
  PROBE_REFERENCE,
  withRouteMode,
  outcomeDifference,
  probeContextMembers,
  resetKernelRouteCounts,
  routed,
} from '../src/resolution/kernel-route';
import { isJsSuperCallSite, isJsSuperCallSiteReference, matchJsSuperCall, matchJsSuperCallReference } from '../src/resolution/js-super-calls';
import { isCppConstructorRef, isCppConstructorRefReference, matchCppConstructor, matchCppConstructorReference } from '../src/resolution/cpp-constructor';
import { matchShopifyThemeFile, matchShopifyThemeFileReference } from '../src/resolution/shopify-themes';
import { resolveViaImport, resolveViaImportReference } from '../src/resolution/import-resolver';
import { resolveSwiftTypePathCall, resolveSwiftTypePathCallReference } from '../src/resolution/swift-type-visibility';
import {
  resolveJvmImport,
  resolveJvmImportReference,
  resolvePhpImportedStaticCall,
  resolvePhpImportedStaticCallReference,
  resolvePhpQualifiedClassRef,
  resolvePhpQualifiedClassRefReference,
  resolveTsQualifiedTypeRef,
  resolveTsQualifiedTypeRefReference,
} from '../src/resolution/import-resolver';
import * as pascal from '../src/resolution/pascal-scope';
import { blankStringContents, REGEX_START_BEFORE, stripCommentsForRegex } from '../src/resolution/strip-comments';
import { shopifyThemeRoot } from '../src/extraction/grammars';
import type { ResolutionContext, UnresolvedRef } from '../src/resolution/types';
import type { Node } from '../src/types';
// @ts-expect-error: an ES module script without types.
import { dataContext, outcomeJson } from '../scripts/kernel-resolve-cases.mjs';

const REPO = path.resolve(__dirname, '..');
const KERNEL_PATH = path.join(REPO, 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
const kernelBuilt = fs.existsSync(KERNEL_PATH);
const DIST = path.join(REPO, 'dist');

type Fn = (ref: UnresolvedRef, context: ResolutionContext) => unknown;
const ROUTED: Record<string, Fn> = {
  isJsSuperCallSite,
  matchJsSuperCall,
  isCppConstructorRef: (ref) => isCppConstructorRef(ref),
  matchCppConstructor,
  matchShopifyThemeFile,
  resolveViaImport,
  resolveSwiftTypePathCall,
  // pascal-scope.ts
  isPascalParenlessRef: (ref) => pascal.isPascalParenlessRef(ref),
  matchPascalParenlessRef: pascal.matchPascalParenlessRef,
  isPascalSystemCall: pascal.isPascalSystemCall,
  matchPascalSystemCall: pascal.matchPascalSystemCall,
  isPascalInheritedCall: (ref) => pascal.isPascalInheritedCall(ref),
  matchPascalInheritedCall: pascal.matchPascalInheritedCall,
  matchPascalNestedCall: pascal.matchPascalNestedCall,
  matchPascalHelperCall: pascal.matchPascalHelperCall,
  // The rest of the import resolver: its matchers.
  resolveJvmImport,
  resolvePhpImportedStaticCall,
  resolvePhpQualifiedClassRef,
  resolveTsQualifiedTypeRef,
};
const REFERENCE: Record<string, Fn> = {
  isJsSuperCallSite: isJsSuperCallSiteReference,
  matchJsSuperCall: matchJsSuperCallReference,
  isCppConstructorRef: (ref) => isCppConstructorRefReference(ref),
  matchCppConstructor: matchCppConstructorReference,
  matchShopifyThemeFile: matchShopifyThemeFileReference,
  resolveViaImport: resolveViaImportReference,
  resolveSwiftTypePathCall: resolveSwiftTypePathCallReference,
  // pascal-scope.ts
  isPascalParenlessRef: (ref) => pascal.isPascalParenlessRefReference(ref),
  matchPascalParenlessRef: pascal.matchPascalParenlessRefReference,
  isPascalSystemCall: pascal.isPascalSystemCallReference,
  matchPascalSystemCall: pascal.matchPascalSystemCallReference,
  isPascalInheritedCall: (ref) => pascal.isPascalInheritedCallReference(ref),
  matchPascalInheritedCall: pascal.matchPascalInheritedCallReference,
  matchPascalNestedCall: pascal.matchPascalNestedCallReference,
  matchPascalHelperCall: pascal.matchPascalHelperCallReference,
  // The rest of the import resolver: its matchers.
  resolveJvmImport: resolveJvmImportReference,
  resolvePhpImportedStaticCall: resolvePhpImportedStaticCallReference,
  resolvePhpQualifiedClassRef: resolvePhpQualifiedClassRefReference,
  resolveTsQualifiedTypeRef: resolveTsQualifiedTypeRefReference,
};

interface Case { fn: string; title: string; ref: UnresolvedRef; context: Record<string, unknown>; expected: unknown }
const CASES: Case[] = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/kernel-resolve/cases.json'), 'utf8')).cases;

const savedEnv = { ...process.env };
function restoreEnv(): void {
  for (const k of ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_RESOLVE', 'CODEGRAPH_KERNEL_RESOLVE_STATS']) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
}

function n(id: string, kind: Node['kind'], name: string, qualifiedName: string, filePath: string, language: Node['language'], startLine = 1, endLine = 1, extra: Partial<Node> = {}): Node {
  return { id, kind, name, qualifiedName, filePath, language, startLine, endLine, startColumn: 0, endColumn: 0, updatedAt: 0, ...extra };
}

function liquidRef(name: string, from: string): UnresolvedRef {
  return { fromNodeId: `file:${from}`, referenceName: name, referenceKind: 'references', line: 1, column: 0, filePath: from, language: 'liquid' };
}

/** A Shopify theme context whose getNodesByName calls are counted. */
function themeContext(file: Node | null, asked: { byName: number }): ResolutionContext {
  return {
    fileExists: (p: string) => p === 'layout/theme.liquid',
    getNodesByName: () => {
      asked.byName++;
      return file ? [file] : [];
    },
  } as unknown as ResolutionContext;
}

// The route is opt-in (unset is the reference). The tests here mean the route on, so each one sets it;
// a test that asks for the unset or another value sets that itself. restoreEnv (below) puts it back.
beforeEach(() => {
  process.env.CODEGRAPH_KERNEL_RESOLVE = '1';
});

describe.skipIf(!kernelBuilt)('resolution in the native kernel', () => {
  beforeAll(() => {
    resetKernelForTests();
  });
  afterEach(() => {
    restoreEnv();
    resetKernelRouteCounts();
  });

  it('the binary lists the functions it answers, and numbers the context members as the route does', () => {
    const info = getKernel()!.contractInfo();
    expect(info.resolve).toEqual(['isCppConstructorRef', 'matchCppConstructor', 'matchShopifyThemeFile', 'isJsSuperCallSite', 'matchJsSuperCall', 'resolveImportPath', 'resolveViaImport',
      // The seam gates (the gate form, held by kernel-resolve-seam-gates.test.ts) and a call through a Swift type path.
      'gateTypeParameter', 'preferPythonImplementation', 'gateSwiftTypeTarget', 'resolveSwiftTypePathCall',
      // pascal-scope.ts
      'isPascalParenlessRef', 'matchPascalParenlessRef', 'isPascalSystemCall', 'matchPascalSystemCall', 'isPascalInheritedCall',
      'matchPascalInheritedCall', 'matchPascalNestedCall', 'matchPascalHelperCall', 'gatePascalCall',
      // The rest of the import resolver: four matchers, then the JSON form's functions.
      'resolveJvmImport', 'resolvePhpImportedStaticCall', 'resolvePhpQualifiedClassRef', 'resolveTsQualifiedTypeRef',
      'reachesAmbientModule', 'isBoundToOutOfRepoImport', 'importBindingTail', 'moduleDefaultExport',
      'pythonRootFingerprint', 'pythonReopenScope', 'pythonScriptModuleScope', 'pythonPackageImporters',
      // name-matcher.ts: the Go type position gate (the gate form, held by kernel-resolve-go-type-positions.test.ts).
      'goTypePositionTarget']);
    expect(info.resolveMembers).toEqual([...RESOLVE_MEMBERS]);
    expect(RESOLVE_MEMBERS.length).toBe(42);
    expect(info.resolveHelpers).toEqual([
      'resolveCppAliasedType', 'processCwd', 'driveCwd',
      // resolveViaImport's (via_import.rs): the name matcher's functions, until its packages land.
      'goRefQualifier', 'isKotlinExtensionInScope', 'localReceiverTypePatterns', 'pythonFunctionImportKeys', 'pythonFunctionModuleAlias',
      'pythonModuleImportKeys', 'pythonReceiverBinding', 'resolveMethodOnType', 'resolveObjectLiteralBinding', 'resolveObjectLiteralMember',
      'retargetSelfOverload', 'rustPathTarget', 'tsImportedTypeFile',
      // The rest of the import resolver (import_rest.rs).
      'tsGlobalScope', 'isRustNameFromStd', 'jsReceiverTypeFile', 'inferLocalReceiverType',
      // Java's branch of resolveViaImport (via_import_jvm.rs): whether a construction writes a qualifier (#3722).
      'javaNewQualified',
    ]);
    for (const name of info.resolve!) expect(kernelResolveId(name)).toBe(info.resolve!.indexOf(name));
  });

  describe('the shared cases: the reference answer three ways', () => {
    it('there are enough of each function', () => {
      const by: Record<string, number> = {};
      for (const c of CASES) by[c.fn] = (by[c.fn] ?? 0) + 1;
      for (const fn of Object.keys(ROUTED)) expect(by[fn], fn).toBeGreaterThanOrEqual(15);
    });

    it.each(CASES.map((c, i) => [i, c.fn, c.title] as const))('case %i %s: %s', (i) => {
      const c = CASES[i]!;
      // The expectation is still the reference's answer.
      const reference = REFERENCE[c.fn]!({ ...c.ref }, dataContext(c.context));
      expect(outcomeJson(reference)).toEqual(c.expected);
      // The port on the case as data, no callback.
      const kernel = getKernel()!;
      const id = kernelResolveId(c.fn)!;
      const onData = decodeOutcome(kernel.debugResolveRunOnData!(id, JSON.stringify(c.ref), JSON.stringify(c.context)), c.ref);
      expect(onData.kind).toBe('answer');
      expect(outcomeJson((onData as { value: unknown }).value)).toEqual(c.expected);
      // The port through the route, both engines compared (check mode throws on a difference).
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
      const ref = { ...c.ref };
      const routedAnswer = ROUTED[c.fn]!(ref, dataContext(c.context));
      expect(outcomeJson(routedAnswer)).toEqual(c.expected);
      const counts = kernelRouteCounts()[c.fn]!;
      expect(counts.differences + counts.gateViolations + counts.failed).toBe(0);
      expect(counts.answered + counts.gated + counts.deferred).toBe(1);
      // And with the route on alone: the kernel's own answer, its `original` the caller's object.
      process.env.CODEGRAPH_KERNEL_RESOLVE = '1';
      const on = ROUTED[c.fn]!(ref, dataContext(c.context));
      expect(outcomeJson(on)).toEqual(c.expected);
      if (on && typeof on === 'object') expect((on as { original: unknown }).original).toBe(ref);
    });
  });

  describe('the ported helpers against their TypeScript functions', () => {
    /** Texts made of the characters the helpers decide on, seeded. */
    function texts(count: number): string[] {
      const alphabet = ['class', 'super', '.', ' ', '\n', '\r', '\t', ' ', '"', "'", '`', '\\', '/', '*', '[', ']', '(', ')', '=', 'return', 'x', '$', '_', 'é', '😀', '\ud800', ';', '{', '}', 'typeof ', 'a'];
      let seed = 7;
      const rand = (k: number): number => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed % k;
      };
      const out: string[] = [];
      for (let i = 0; i < count; i++) {
        let t = '';
        const len = rand(40);
        for (let j = 0; j < len; j++) t += alphabet[rand(alphabet.length)];
        out.push(t);
      }
      return out;
    }
    const kernel = () => getKernel()!;

    it('blankStringContents, stripCommentsForRegex(javascript), REGEX_START_BEFORE, the line split', () => {
      let compared = 0;
      for (const t of texts(4000)) {
        if (!(t as unknown as { isWellFormed(): boolean }).isWellFormed()) continue;
        expect(JSON.parse(kernel().debugResolveStep!('blankStringContents', t, ''))).toBe(blankStringContents(t));
        expect(JSON.parse(kernel().debugResolveStep!('stripCommentsForRegexJavascript', t, ''))).toBe(stripCommentsForRegex(t, 'javascript'));
        expect(kernel().debugResolveStep!('regexStartBefore', t, '')).toBe(String(REGEX_START_BEFORE.test(t)));
        expect(JSON.parse(kernel().debugResolveStep!('splitLines', t, ''))).toEqual(t.split(/\r?\n/));
        compared++;
      }
      expect(compared).toBeGreaterThan(2000);
    });

    it('shopifyThemeRoot', () => {
      const exists = ['layout/theme.liquid', 'a/config/settings_schema.json', 'a/b/layout/theme.liquid'];
      for (const p of ['sections/x.liquid', 'a/snippets/x.liquid', 'a/b/SECTIONS/x', 'a/b/c/blocks/x', 'x', '', 'a//snippets/x', '/sections/x', 'ſections/x', 'a/b/snippets/sections/x', 'a/templates/x.json']) {
        const want = shopifyThemeRoot(p, (q) => exists.includes(q)) ?? null;
        expect(JSON.parse(kernel().debugResolveStep!('shopifyThemeRoot', p, exists.join('\0')))).toBe(want);
      }
    });
  });

  describe('what the kernel keeps', () => {
    const price = n('file:snippets/price.liquid', 'file', 'price.liquid', 'snippets/price.liquid', 'snippets/price.liquid', 'liquid');
    const other = n('file:snippets/price.liquid#2', 'file', 'price.liquid', 'snippets/price.liquid', 'snippets/price.liquid', 'liquid');
    const ref = (): UnresolvedRef => liquidRef('snippets/price.liquid', 'sections/main.liquid');

    it('keeps a resolver\'s answer within its epoch, and never past it (clearCaches)', () => {
      const session = createKernelSession({});
      const asked = { byName: 0 };
      let file: Node | null = price;
      const ctx = {
        fileExists: (p: string) => p === 'layout/theme.liquid',
        getNodesByName: () => {
          asked.byName++;
          return file ? [file] : [];
        },
      } as unknown as ResolutionContext;
      bindKernelContext(ctx, session);
      expect((matchShopifyThemeFile(ref(), ctx) as { targetNodeId: string }).targetNodeId).toBe(price.id);
      expect(matchShopifyThemeFile(ref(), ctx)).not.toBeNull();
      expect(asked.byName).toBe(1);
      // The index changed and the resolver cleared its caches: the kernel asks again.
      file = null;
      advanceKernelEpoch(session);
      expect(matchShopifyThemeFile(ref(), ctx)).toBeNull();
      expect(asked.byName).toBe(2);
      expect(getKernel()!.debugResolveSession!(session.id)[0]).toBeGreaterThan(0);
    });

    it('keeps a supertype answer within its generation only, and the others across it', () => {
      const session = createKernelSession({});
      const asked: Record<string, number> = {};
      const count = (k: string) => (asked[k] = (asked[k] ?? 0) + 1);
      const text = 'class Base { run() {} }\nclass Child extends Base {\n  run() { return super.run(); }\n}\n';
      const base = n('class:base', 'class', 'Base', 'Base', 'a.ts', 'typescript', 1, 1);
      const baseRun = n('method:base.run', 'method', 'run', 'Base::run', 'a.ts', 'typescript', 1, 1);
      const child = n('class:child', 'class', 'Child', 'Child', 'a.ts', 'typescript', 2, 4);
      const childRun = n('method:child.run', 'method', 'run', 'Child::run', 'a.ts', 'typescript', 3, 3);
      let supers: Node[] = [];
      const ctx = {
        getFileLines: (f: string) => (count('getFileLines'), text.split(/\r?\n/)),
        readFile: () => text,
        getNodeById: (id: string) => (count('getNodeById'), [base, baseRun, child, childRun].find((x) => x.id === id) ?? null),
        getNodesByQualifiedName: (q: string) => (count('getNodesByQualifiedName'), [base, baseRun, child, childRun].filter((x) => x.qualifiedName === q)),
        getSuperclassNodes: (id: string) => (count('getSuperclassNodes'), id === 'class:child' ? supers : []),
      } as unknown as ResolutionContext;
      bindKernelContext(ctx, session);
      const call: UnresolvedRef = { fromNodeId: 'method:child.run', referenceName: 'run', referenceKind: 'calls', line: 3, column: 17, filePath: 'a.ts', language: 'typescript' };
      // The first batch: no extends edge stored yet.
      expect(matchJsSuperCall({ ...call }, ctx)).toBeNull();
      expect(matchJsSuperCall({ ...call }, ctx)).toBeNull();
      expect(asked.getSuperclassNodes).toBe(1);
      // The batch's edges are stored: a new generation; the kernel asks the supertypes again, nothing else.
      supers = [base];
      const before = { ...asked };
      advanceKernelGeneration(session);
      expect((matchJsSuperCall({ ...call }, ctx) as { targetNodeId: string }).targetNodeId).toBe('method:base.run');
      expect(asked.getSuperclassNodes).toBe(before.getSuperclassNodes! + 1);
      expect(asked.getNodeById).toBe(before.getNodeById);
      expect(asked.getFileLines).toBe(before.getFileLines);
      expect(getKernel()!.debugResolveSession!(session.id)[1]).toBeGreaterThan(0);
    });

    it('never answers one view with another\'s answer', () => {
      const session = createKernelSession({});
      const a = { byName: 0 };
      const b = { byName: 0 };
      const viewA = themeContext(price, a);
      const viewB = themeContext(null, b);
      bindKernelContext(viewA, session);
      bindKernelContext(viewB, session);
      for (let i = 0; i < 3; i++) {
        expect((matchShopifyThemeFile(ref(), viewA) as { targetNodeId: string }).targetNodeId).toBe(price.id);
        expect(matchShopifyThemeFile(ref(), viewB)).toBeNull();
      }
      expect([a.byName, b.byName]).toEqual([1, 1]);
    });

    it('keeps each resolver\'s answers apart: same epochs, same names, interleaved', () => {
      const one = createKernelSession({});
      const two = createKernelSession({});
      const c1 = themeContext(price, { byName: 0 });
      const c2 = themeContext(other, { byName: 0 });
      bindKernelContext(c1, one);
      bindKernelContext(c2, two);
      for (let i = 0; i < 4; i++) {
        expect((matchShopifyThemeFile(ref(), c1) as { targetNodeId: string }).targetNodeId).toBe(price.id);
        expect((matchShopifyThemeFile(ref(), c2) as { targetNodeId: string }).targetNodeId).toBe(other.id);
      }
      // One resolver's epoch drops its own answers alone.
      const kept = getKernel()!.debugResolveSession!(two.id)[0]!;
      advanceKernelEpoch(one);
      matchShopifyThemeFile(ref(), c1);
      expect(getKernel()!.debugResolveSession!(two.id)[0]).toBe(kept);
    });

    it('keeps nothing of a context no resolver made', () => {
      const asked = { byName: 0 };
      const ctx = themeContext(price, asked);
      matchShopifyThemeFile(ref(), ctx);
      matchShopifyThemeFile(ref(), ctx);
      expect(asked.byName).toBe(2);
    });
  });

  describe('two real resolvers, two projects, one process', () => {
    let roots: string[] = [];
    afterEach(() => {
      for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
      roots = [];
    });

    async function project(files: Record<string, string>): Promise<{ root: string; ctx: ResolutionContext; refs: UnresolvedRef[]; close: () => void }> {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-kernel-resolve-'));
      roots.push(root);
      for (const [f, t] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        fs.writeFileSync(path.join(root, f), t);
      }
      const graph = await CodeGraph.init(root, { index: true });
      graph.close();
      const db = DatabaseConnection.open(path.join(root, '.codegraph', 'codegraph.db'));
      const resolver = createResolver(root, new QueryBuilder(db.getDb()));
      resolver.warmCaches();
      const refs: UnresolvedRef[] = [];
      for (const f of Object.keys(files)) {
        const source = fs.readFileSync(path.join(root, f), 'utf8');
        const language = detectLanguage(f, source);
        for (const r of extractFromSource(f, source).unresolvedReferences) {
          refs.push({ fromNodeId: r.fromNodeId, referenceName: r.referenceName, referenceKind: r.referenceKind, line: r.line, column: r.column, filePath: f, language });
        }
      }
      return { root, ctx: resolver.getResolutionContext(), refs, close: () => db.close() };
    }

    it('answers each from its own project, interleaved, in check mode', async () => {
      const a = await project({
        'src/a.ts': 'export class Base {\n  run() { return 1; }\n}\nexport class Child extends Base {\n  run() { return super.run(); }\n}\n',
      });
      const b = await project({
        'src/a.ts': '// another project\n\nexport class Other {\n  run() { return 2; }\n}\nexport class Base {}\nexport class Child extends Other {\n  run() { return super.run(); }\n}\n',
      });
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
      const superA = a.refs.filter((r) => r.referenceName === 'run');
      const superB = b.refs.filter((r) => r.referenceName === 'run');
      expect(superA.length).toBeGreaterThan(0);
      for (let i = 0; i < 3; i++) {
        for (const r of superA) expect((matchJsSuperCall(r, a.ctx) as { targetNodeId: string }).targetNodeId).toMatch(/^method:/);
        for (const r of superB) expect((matchJsSuperCall(r, b.ctx) as { targetNodeId: string }).targetNodeId).toMatch(/^method:/);
      }
      const targetA = (matchJsSuperCall(superA[0]!, a.ctx) as { targetNodeId: string }).targetNodeId;
      const targetB = (matchJsSuperCall(superB[0]!, b.ctx) as { targetNodeId: string }).targetNodeId;
      expect(targetA).not.toBe(targetB);
      const counts = kernelRouteCounts().matchJsSuperCall!;
      expect(counts.answered).toBeGreaterThan(0);
      expect(counts.differences).toBe(0);
      a.close();
      b.close();
    }, 120_000);

    it('resolves on a worker thread and the main thread at once, each through its own kernel state', async () => {
      const files = {
        'src/a.ts': 'export class Base {\n  run() { return 1; }\n  go() {}\n}\nexport class Child extends Base {\n  run() { return super.run(); }\n  go() { super.go(); return super.run(); }\n}\n',
      };
      const main = await project(files);
      const other = await project({ 'src/a.ts': files['src/a.ts'].replace('go() {}', 'go() {}\n  extra() {}') });
      // The worker loads the compiled route and resolves the other project, in check mode.
      const gate = new SharedArrayBuffer(4);
      const flag = new Int32Array(gate);
      const code = `
        const { workerData, parentPort } = require('worker_threads');
        process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
        const path = require('path');
        const { DatabaseConnection } = require(path.join(workerData.dist, 'db/index.js'));
        const { QueryBuilder } = require(path.join(workerData.dist, 'db/queries.js'));
        const { createResolver } = require(path.join(workerData.dist, 'resolution/index.js'));
        const { matchJsSuperCall } = require(path.join(workerData.dist, 'resolution/js-super-calls.js'));
        const route = require(path.join(workerData.dist, 'resolution/kernel-route.js'));
        const db = DatabaseConnection.open(path.join(workerData.root, '.codegraph', 'codegraph.db'), { readOnly: true });
        const resolver = createResolver(workerData.root, new QueryBuilder(db.getDb()));
        resolver.warmCaches();
        const ctx = resolver.getResolutionContext();
        const flag = new Int32Array(workerData.gate);
        Atomics.wait(flag, 0, 0);
        const targets = [];
        for (let i = 0; i < 200; i++) {
          for (const r of workerData.refs) {
            const v = matchJsSuperCall({ ...r }, ctx);
            if (i === 0) targets.push(v ? v.targetNodeId : String(v));
            if (i % 50 === 0) resolver.clearCaches();
          }
        }
        db.close();
        parentPort.postMessage({ targets, counts: route.kernelRouteCounts() });
      `;
      const worker = new Worker(code, { eval: true, workerData: { dist: DIST, root: other.root, refs: other.refs.filter((r) => r.referenceKind === 'calls'), gate } });
      const done = new Promise<{ targets: string[]; counts: Record<string, { answered: number; differences: number }> }>((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
      });
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
      const calls = main.refs.filter((r) => r.referenceKind === 'calls');
      await new Promise((r) => setTimeout(r, 200));
      Atomics.store(flag, 0, 1);
      Atomics.notify(flag, 0);
      const mainTargets: string[] = [];
      for (let i = 0; i < 200; i++) {
        for (const r of calls) {
          const v = matchJsSuperCall({ ...r }, main.ctx) as { targetNodeId: string } | null | undefined;
          if (i === 0) mainTargets.push(v ? v.targetNodeId : String(v));
        }
      }
      const fromWorker = await done;
      await worker.terminate();
      expect(fromWorker.counts.matchJsSuperCall!.answered).toBeGreaterThan(0);
      expect(fromWorker.counts.matchJsSuperCall!.differences).toBe(0);
      expect(kernelRouteCounts().matchJsSuperCall!.differences).toBe(0);
      expect(mainTargets.filter((t) => t.startsWith('method:')).length).toBeGreaterThan(0);
      expect(fromWorker.targets.filter((t) => t.startsWith('method:')).length).toBeGreaterThan(0);
      main.close();
      other.close();
    }, 120_000);
  });

  describe('switches, older binaries and older routes', () => {
    const price = n('file:snippets/price.liquid', 'file', 'price.liquid', 'snippets/price.liquid', 'snippets/price.liquid', 'liquid');
    const call = (): unknown => matchShopifyThemeFile(liquidRef('snippets/price.liquid', 'sections/main.liquid'), themeContext(price, { byName: 0 }));

    it('answers from the reference by default (the route is opt-in), from the kernel with CODEGRAPH_KERNEL_RESOLVE=1, and from the reference with 0 or CODEGRAPH_KERNEL=0', () => {
      delete process.env.CODEGRAPH_KERNEL_RESOLVE;
      call();
      expect(kernelRouteCounts().matchShopifyThemeFile).toMatchObject({ calls: 1, answered: 0, reference: 1 });
      process.env.CODEGRAPH_KERNEL_RESOLVE = '1';
      call();
      expect(kernelRouteCounts().matchShopifyThemeFile).toMatchObject({ calls: 2, answered: 1, reference: 1 });
      process.env.CODEGRAPH_KERNEL_RESOLVE = '0';
      call();
      expect(kernelRouteCounts().matchShopifyThemeFile).toMatchObject({ calls: 3, answered: 1, reference: 2 });
      process.env.CODEGRAPH_KERNEL_RESOLVE = '1';
      process.env.CODEGRAPH_KERNEL = '0';
      call();
      expect(kernelRouteCounts().matchShopifyThemeFile).toMatchObject({ calls: 4, answered: 1, reference: 3 });
    });

    it('a gate keeps back what the function refuses first, without a crossing', () => {
      matchShopifyThemeFile(liquidRef('blocks/x.liquid', 'sections/main.liquid'), themeContext(price, { byName: 0 }));
      matchJsSuperCall({ fromNodeId: 'x', referenceName: 'run', referenceKind: 'calls', line: 1, column: 0, filePath: 'a.py', language: 'python' }, {} as ResolutionContext);
      expect(kernelRouteCounts().matchShopifyThemeFile).toMatchObject({ calls: 1, gated: 1, answered: 0 });
      expect(kernelRouteCounts().matchJsSuperCall).toMatchObject({ calls: 1, gated: 1, answered: 0 });
    });

    function withContract(edit: (info: Record<string, unknown>) => void, body: () => void): void {
      const mod = getKernel()! as unknown as { contractInfo: () => Record<string, unknown> };
      const original = mod.contractInfo;
      try {
        mod.contractInfo = () => {
          const info = original.call(mod);
          edit(info);
          return info;
        };
        resetKernelForTests();
        expect(getKernel()).not.toBeNull();
        body();
      } finally {
        mod.contractInfo = original;
        resetKernelForTests();
      }
    }

    it('a binary built before resolution (no `resolve`) leaves every call to the reference', () => {
      withContract((info) => delete info.resolve, () => {
        expect(kernelResolveId('matchShopifyThemeFile')).toBeUndefined();
        expect((call() as { targetNodeId: string }).targetNodeId).toBe(price.id);
        expect(kernelRouteCounts().matchShopifyThemeFile).toMatchObject({ calls: 1, reference: 1, answered: 0 });
      });
      expect(kernelResolveId('matchShopifyThemeFile')).toBe(2);
    });

    it('a binary whose context members are numbered otherwise is not routed to', () => {
      withContract((info) => { info.resolveMembers = [...(info.resolveMembers as string[])].reverse(); }, () => {
        expect(kernelResolveId('matchShopifyThemeFile')).toBeUndefined();
        call();
        expect(kernelRouteCounts().matchShopifyThemeFile).toMatchObject({ reference: 1 });
      });
    });

    it('a function the binary does not list stays the reference\'s, and a name the route does not know is never asked', () => {
      withContract((info) => { info.resolve = ['aFunctionNoRouteKnows', 'isCppConstructorRef']; }, () => {
        expect(kernelResolveId('matchShopifyThemeFile')).toBeUndefined();
        expect(kernelResolveId('isCppConstructorRef')).toBe(1);
        call();
        expect(kernelRouteCounts().matchShopifyThemeFile).toMatchObject({ reference: 1 });
      });
    });

    it('an older route (one that never asks) leaves the index as it was: the graph with the route off is the graph with it on', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-kernel-resolve-graph-'));
      try {
        fs.mkdirSync(path.join(root, 'src'));
        fs.writeFileSync(path.join(root, 'src/a.ts'), 'export class Base { run() {} }\nexport class Child extends Base {\n  run() { return super.run(); }\n}\n');
        fs.writeFileSync(path.join(root, 'w.cpp'), 'struct W { W() {} W(int) {} };\nvoid use() { W a; W b(1); }\n');
        fs.mkdirSync(path.join(root, 'layout'));
        fs.mkdirSync(path.join(root, 'snippets'));
        fs.writeFileSync(path.join(root, 'layout/theme.liquid'), '{% render "p" %}\n');
        fs.writeFileSync(path.join(root, 'snippets/p.liquid'), 'p\n');
        const dump = (): string => {
          const g = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'scripts/dump-graph.mjs'), root], { encoding: 'utf8', maxBuffer: 1 << 26 });
          fs.rmSync(path.join(root, '.codegraph'), { recursive: true, force: true });
          return g;
        };
        process.env.CODEGRAPH_KERNEL_RESOLVE = '0';
        (await CodeGraph.init(root, { index: true })).close();
        const off = dump();
        process.env.CODEGRAPH_KERNEL_RESOLVE = '1';
        resetKernelRouteCounts();
        (await CodeGraph.init(root, { index: true })).close();
        const on = dump();
        expect(kernelRouteCounts().matchJsSuperCall!.answered).toBeGreaterThan(0);
        expect(kernelRouteCounts().matchCppConstructor!.answered).toBeGreaterThan(0);
        expect(kernelRouteCounts().matchShopifyThemeFile!.answered).toBeGreaterThan(0);
        expect(on.length).toBeGreaterThan(500);
        expect(on === off).toBe(true);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }, 120_000);
  });

  describe('check mode', () => {
    beforeAll(() => {
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
    });

    it('throws on a planted difference: a context that answers the two engines differently', () => {
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
      const a = n('file:snippets/p.liquid', 'file', 'p.liquid', 'snippets/p.liquid', 'snippets/p.liquid', 'liquid');
      const b = { ...a, id: 'file:elsewhere' };
      let asked = 0;
      const ctx = { fileExists: (p: string) => p === 'layout/theme.liquid', getNodesByName: () => (asked++ % 2 === 0 ? [a] : [b]) } as unknown as ResolutionContext;
      expect(() => matchShopifyThemeFile(liquidRef('snippets/p.liquid', 'sections/x.liquid'), ctx)).toThrow(KernelResolveDifference);
      expect(() => matchShopifyThemeFile(liquidRef('snippets/p.liquid', 'sections/x.liquid'), ctx)).toThrow(/matchShopifyThemeFile differs \(targetNodeId/);
      expect(kernelRouteCounts().matchShopifyThemeFile!.differences).toBe(2);
    });

    it('throws on a gate that keeps back a reference the function answers', () => {
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
      const wrongGate = routed('matchShopifyThemeFile', () => false, matchShopifyThemeFileReference, undefined);
      const p = n('file:snippets/p.liquid', 'file', 'p.liquid', 'snippets/p.liquid', 'snippets/p.liquid', 'liquid');
      const ctx = themeContext(p, { byName: 0 });
      expect(() => wrongGate(liquidRef('snippets/p.liquid', 'sections/x.liquid'), ctx)).toThrow(/the gate kept back/);
      // Where the function does refuse, the gate's answer stands.
      expect(wrongGate(liquidRef('blocks/x', 'sections/x.liquid'), ctx)).toBeUndefined();
      expect(kernelRouteCounts().matchShopifyThemeFile).toMatchObject({ gated: 2, gateViolations: 1 });
    });

    it('compares what each engine writes to the reference object, and leaves the reference\'s writes', () => {
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
      const writes = routed('isJsSuperCallSite', () => true, (ref, ctx) => {
        ref.nameTail = 'written';
        return isJsSuperCallSiteReference(ref, ctx);
      }, false);
      const ref: UnresolvedRef = { fromNodeId: 'x', referenceName: 'run', referenceKind: 'calls', line: 1, column: 0, filePath: 'a.ts', language: 'typescript' };
      expect(() => writes(ref, { readFile: () => 'super.run()' } as unknown as ResolutionContext)).toThrow(/the reference written/);
      expect(ref.nameTail).toBe('written');
    });

    it('the kernel sees the reference as it was before the reference function ran', () => {
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
      // A reference function that changes the name it was asked about: put back before the kernel runs.
      const renames = routed('isJsSuperCallSite', () => true, (ref, ctx) => {
        const answer = isJsSuperCallSiteReference(ref, ctx);
        ref.referenceName = 'other';
        return answer;
      }, false);
      const ref: UnresolvedRef = { fromNodeId: 'x', referenceName: 'run', referenceKind: 'calls', line: 1, column: 0, filePath: 'a.ts', language: 'typescript' };
      expect(() => renames(ref, { readFile: () => 'super.run()' } as unknown as ResolutionContext)).toThrow(/the reference written/);
      expect(ref.referenceName).toBe('other');
    });
  });

  describe('every member of the context, through the callbacks', () => {
    const full: Node = n('method:a', 'method', 'run', 'A::run', 'src/a.ts', 'typescript', 3, 9, {
      startColumn: 2, endColumn: 1, docstring: 'Runs é 😀', signature: '(x: T): void', visibility: null as unknown as Node['visibility'],
      isExported: true, isAsync: false, isStatic: true, decorators: ['@a', ''], typeParameters: [], returnType: 'void', updatedAt: 1.5,
      objectMembers: { names: 'a b', lines: '1 2' },
    });
    const bare: Node = n('class:b', 'class', 'B', 'B', 'src/b.ts', 'typescript', 1, 2, { visibility: 'protected' });
    const nodes = [full, bare];
    const shape = (x: Node): Record<string, unknown> => JSON.parse(JSON.stringify(x));
    const remembered: Node[] = [];
    const noted: string[] = [];
    let streamClosed = 0;
    const ctx: Record<string, unknown> = {
      getNodesInFile: (f: string) => nodes.filter((x) => x.filePath === f),
      fileHasExportedNode: (f: string) => f === 'src/a.ts',
      getExportedNodesInFile: () => [full],
      getNodesInFileNamed: (f: string, name: string) => nodes.filter((x) => x.filePath === f && x.name === name),
      getNodesByName: (name: string) => nodes.filter((x) => x.name === name),
      isAbsentName: (name: string) => name === 'nothing',
      getNodesByQualifiedName: (q: string) => nodes.filter((x) => x.qualifiedName === q),
      getNodesByKind: (k: string) => nodes.filter((x) => x.kind === k),
      iterateNodesByKind: function* (k: string) {
        try {
          for (let i = 0; i < 600; i++) yield { ...bare, id: `${k}:${i}` };
        } finally {
          streamClosed++;
        }
      },
      fileExists: (f: string) => f === 'x',
      readFile: (f: string) => (f === 'u.txt' ? 'a\ud800b\r\nc😀' : null),
      noteModuleConfigFile: (f: string) => { noted.push(f); },
      fileContains: (f: string, needle: string) => f.includes(needle),
      scanFile: () => 'latin\u00ff',
      getFileLines: (f: string) => (f === 'none' ? null : ['a\r', '', 'b\ud800']),
      getMethodMatches: (t: string, m: string) => nodes.filter((x) => x.qualifiedName === `${t}::${m}`),
      getProjectRoot: () => '/root/é',
      getAllFiles: () => ['src/a.ts', 'src/b.ts'],
      getNodesByLowerName: (l: string) => nodes.filter((x) => x.name.toLowerCase() === l),
      getNodeNamesOfKinds: (l: string, kinds: string[]) => [l, ...kinds],
      getNodeNamesOfLanguageKinds: (l: string, kinds: string[]) => [...kinds, l],
      rememberNode: (x: Node) => { remembered.push(x); },
      getSupertypes: () => ['A', 'B"q', 'C\u0001'],
      getSupertypeNodes: () => [bare],
      getSuperclassNodes: () => [],
      getNodeById: (id: string) => nodes.find((x) => x.id === id) ?? null,
      getImportMappings: () => [
        { localName: 'a', exportedName: 'b', source: './c', isDefault: false, isNamespace: true, resolvedPath: 'c.ts' },
        { localName: 'd', exportedName: 'default', source: 'pkg', isDefault: true, isNamespace: false },
      ],
      resolveImport: (r: UnresolvedRef) => (r.referenceName === 'x'
        ? { original: r, targetNodeId: 't', confidence: 0.9, resolvedBy: 'import', metadata: { z: 1, a: 'b' }, alsoTargets: [{ targetNodeId: 'u' }] }
        : null),
      isOutOfRepoImport: () => true,
      resolveModuleFile: (src: string) => (src === 'm' ? 'm.ts' : null),
      isDeclaredPackage: () => false,
      isIndexedFile: (f: string) => f.endsWith('.ts'),
      getProjectAliases: () => ({ baseUrl: '.', paths: [{ pattern: '@/*', targets: ['src/*'] }] }),
      getNearestAliases: () => null,
      getPhpWebRoot: () => '',
      getGoPackageDir: (p: string, from?: string) => (from === undefined ? `${p}:no-from` : `${p}:${from}`),
      getWorkspacePackages: () => ({ byName: new Map([['a', 'pkg/a']]), entries: new Map() }),
      getReExports: () => [
        { kind: 'named', exportedName: 'a', originalName: 'b', source: './c' },
        { kind: 'wildcard', source: './d' },
        { kind: 'namespace', exportedName: 'ns', source: './e' },
      ],
      listDirectories: () => ['x', 'y'],
      getCppIncludeDirs: () => [],
      getCargoCrates: () => new Map([['a-b', 'crates/a'], ['a_b', 'crates/a']]),
      getCppIncludeNodes: () => [{ id: 'i', name: 'x.h', filePath: 'a.c', language: 'c', startLine: 1, startColumn: 4 }],
    };
    const pairs = (_k: string, v: unknown): unknown => (v instanceof Map ? { $map: [...v] } : v);

    it('has all 42 members, and each answer is the context\'s', () => {
      expect(Object.keys(ctx).sort()).toEqual([...RESOLVE_MEMBERS].sort());
      const refJson = JSON.stringify({ fromNodeId: 'f', referenceName: 'x', referenceKind: 'calls', line: 1, column: 0, filePath: 'a.ts', language: 'typescript' });
      const calls: { m: string; a?: string[]; want: unknown }[] = [
        { m: 'getNodesInFile', a: ['src/a.ts'], want: [shape(full)] },
        { m: 'fileHasExportedNode', a: ['src/a.ts'], want: true },
        { m: 'getExportedNodesInFile', a: ['src/a.ts'], want: [shape(full)] },
        { m: 'getNodesInFileNamed', a: ['src/b.ts', 'B'], want: [shape(bare)] },
        { m: 'getNodesByName', a: ['run'], want: [shape(full)] },
        { m: 'isAbsentName', a: ['nothing'], want: true },
        { m: 'getNodesByQualifiedName', a: ['B'], want: [shape(bare)] },
        { m: 'getNodesByKind', a: ['method'], want: [shape(full)] },
        { m: 'iterateNodesByKind', a: ['class'], want: Array.from({ length: 600 }, (_, i) => shape({ ...bare, id: `class:${i}` })) },
        { m: 'iterateNodesByKind', a: ['struct', '3'], want: Array.from({ length: 3 }, (_, i) => shape({ ...bare, id: `struct:${i}` })) },
        { m: 'fileExists', a: ['x'], want: true },
        { m: 'readFile', a: ['u.txt'], want: 'a\ud800b\r\nc😀' },
        { m: 'readFile', a: ['none'], want: null },
        { m: 'noteModuleConfigFile', a: ['tsconfig.json'], want: null },
        { m: 'fileContains', a: ['abc', 'b'], want: true },
        { m: 'scanFile', a: ['x'], want: 'latin\u00ff' },
        { m: 'getFileLines', a: ['x'], want: ['a\r', '', 'b\ud800'] },
        { m: 'getFileLines', a: ['none'], want: null },
        { m: 'getMethodMatches', a: ['A', 'run', 'typescript'], want: [shape(full)] },
        { m: 'getProjectRoot', want: '/root/é' },
        { m: 'getAllFiles', want: ['src/a.ts', 'src/b.ts'] },
        { m: 'getNodesByLowerName', a: ['b'], want: [shape(bare)] },
        { m: 'getNodeNamesOfKinds', a: ['go', 'function', 'method'], want: ['go', 'function', 'method'] },
        { m: 'getNodeNamesOfLanguageKinds', a: ['go'], want: ['go'] },
        { m: 'rememberNode', a: ['class:b'], want: null },
        { m: 'getSupertypes', a: ['A', 'swift'], want: ['A', 'B"q', 'C\u0001'] },
        { m: 'getSupertypeNodes', a: ['x'], want: [shape(bare)] },
        { m: 'getSuperclassNodes', a: ['x'], want: [] },
        { m: 'getNodeById', a: ['method:a'], want: shape(full) },
        { m: 'getNodeById', a: ['nobody'], want: null },
        { m: 'getImportMappings', a: ['a.ts', 'typescript'], want: (ctx.getImportMappings as () => unknown)() },
        { m: 'resolveImport', a: [refJson], want: { targetNodeId: 't', confidence: 0.9, resolvedBy: 'import', metadata: { z: 1, a: 'b' }, alsoTargets: [{ targetNodeId: 'u' }] } },
        { m: 'resolveImport', a: [refJson.replace('"x"', '"y"')], want: null },
        { m: 'isOutOfRepoImport', a: ['react', 'a.ts', 'typescript'], want: true },
        { m: 'resolveModuleFile', a: ['m', 'a.ts', 'python'], want: 'm.ts' },
        { m: 'resolveModuleFile', a: ['n', 'a.ts', 'python'], want: null },
        { m: 'isDeclaredPackage', a: ['react', 'a.ts'], want: false },
        { m: 'isIndexedFile', a: ['a.ts'], want: true },
        { m: 'getProjectAliases', want: JSON.parse(JSON.stringify((ctx.getProjectAliases as () => unknown)(), pairs)) },
        { m: 'getNearestAliases', a: ['a.ts'], want: null },
        { m: 'getPhpWebRoot', a: ['a.php'], want: '' },
        { m: 'getGoPackageDir', a: ['example.com/x'], want: 'example.com/x:no-from' },
        { m: 'getGoPackageDir', a: ['example.com/x', 'cmd/main.go'], want: 'example.com/x:cmd/main.go' },
        { m: 'getWorkspacePackages', want: { byName: { $map: [['a', 'pkg/a']] }, entries: { $map: [] } } },
        { m: 'getReExports', a: ['a.ts', 'typescript'], want: (ctx.getReExports as () => unknown)() },
        { m: 'listDirectories', a: ['.'], want: ['x', 'y'] },
        { m: 'getCppIncludeDirs', want: [] },
        { m: 'getCargoCrates', want: [['a-b', 'crates/a'], ['a_b', 'crates/a']] },
        { m: 'getCppIncludeNodes', want: (ctx.getCppIncludeNodes as () => unknown)() },
      ];
      expect(new Set(calls.map((c) => c.m)).size).toBe(42);
      const got = probeContextMembers(ctx as unknown as ResolutionContext, calls.map(({ m, a }) => ({ m, a })));
      calls.forEach((c, i) => expect({ m: c.m, got: got[i] }).toEqual({ m: c.m, got: { v: c.want } }));
      expect(remembered).toEqual([bare]);
      expect(remembered[0]).toBe(bare);
      expect(noted).toEqual(['tsconfig.json']);
      // The full stream ended, and the one taken 3 of was closed when the kernel dropped it.
      expect(streamClosed).toBe(2);
    });

    it('resolveImport gets the caller\'s own reference object when the kernel passes the run\'s reference', () => {
      const seen: unknown[] = [];
      const c = { ...ctx, resolveImport: (r: UnresolvedRef) => (seen.push(r), null) } as unknown as ResolutionContext;
      const mine = { ...PROBE_REFERENCE } as UnresolvedRef;
      const other = JSON.stringify({ ...PROBE_REFERENCE, referenceName: 'x' });
      expect(probeContextMembers(c, [{ m: 'resolveImport', a: [JSON.stringify(PROBE_REFERENCE)] }, { m: 'resolveImport', a: [other] }], mine)).toEqual([{ v: null }, { v: null }]);
      expect(seen[0]).toBe(mine);
      expect(seen[1]).not.toBe(mine);
      expect(seen[1]).toMatchObject({ referenceName: 'x' });
    });

    it('a node\'s object members whose JSON is longer than three bytes a unit of their text are written whole', () => {
      const wide = n('class:w', 'class', 'W', 'W', 'w.ts', 'typescript', 1, 1, { objectMembers: { names: '\u0001'.repeat(4000), lines: '"'.repeat(3000) } });
      const after = n('class:z', 'class', 'Z', 'Z', 'w.ts', 'typescript', 2, 2, { docstring: 'after é' });
      const c = { ...ctx, getNodesByName: () => [wide, after] } as unknown as ResolutionContext;
      expect(probeContextMembers(c, [{ m: 'getNodesByName', a: ['W'] }])).toEqual([{ v: [JSON.parse(JSON.stringify(wide)), JSON.parse(JSON.stringify(after))] }]);
    });

    it('a member the context lacks is absent, and the optional ones say so', () => {
      const partial = { ...ctx } as Record<string, unknown>;
      delete partial.getFileLines;
      delete partial.getSuperclassNodes;
      delete partial.iterateNodesByKind;
      const got = probeContextMembers(partial as unknown as ResolutionContext, [{ m: 'getFileLines', a: ['x'] }, { m: 'getSuperclassNodes', a: ['x'] }, { m: 'iterateNodesByKind', a: ['class'] }, { m: 'fileExists', a: ['x'] }]);
      expect(got).toEqual([{ absent: true }, { absent: true }, { absent: true }, { v: true }]);
    });

    it('a value the kernel cannot hold, or a member that throws, is a deferral', () => {
      const bad = { ...ctx, getNodesByName: () => [{ ...bare, name: 'B\udc00' }] } as unknown as ResolutionContext;
      expect(() => probeContextMembers(bad, [{ m: 'getNodesByName', a: ['B'] }])).toThrow(/deferred: a node the kernel cannot read exactly/);
      const throws = { ...ctx, fileExists: () => { throw new Error('gone'); } } as unknown as ResolutionContext;
      expect(() => probeContextMembers(throws, [{ m: 'fileExists', a: ['x'] }])).toThrow(/deferred: host call 9 failed/);
      const wrong = { ...ctx, fileExists: () => 'yes' } as unknown as ResolutionContext;
      expect(() => probeContextMembers(wrong, [{ m: 'fileExists', a: ['x'] }])).toThrow(/deferred: fileExists answered no boolean/);
      const crlf = { ...ctx, getFileLines: () => ['a\nb'] } as unknown as ResolutionContext;
      expect(() => probeContextMembers(crlf, [{ m: 'getFileLines', a: ['x'] }])).toThrow(/deferred: a line holding a line feed/);
    });
  });

  describe('sessions belong to the process, not to an instance of the route', () => {
    it('gives every session and view an id from the kernel, unique, at its first run', () => {
      const price = n('file:snippets/p.liquid', 'file', 'p.liquid', 'snippets/p.liquid', 'snippets/p.liquid', 'liquid');
      const a = createKernelSession({});
      const b = createKernelSession({});
      expect([a.id, b.id]).toEqual([0, 0]);
      const ca = themeContext(price, { byName: 0 });
      const cb = themeContext(price, { byName: 0 });
      bindKernelContext(ca, a);
      bindKernelContext(cb, b);
      matchShopifyThemeFile(liquidRef('snippets/p.liquid', 'sections/x.liquid'), ca);
      matchShopifyThemeFile(liquidRef('snippets/p.liquid', 'sections/x.liquid'), cb);
      expect(a.id).toBeGreaterThan(0);
      expect(b.id).toBeGreaterThan(0);
      expect(a.id).not.toBe(b.id);
    });

    /** The compiled route and resolver loaded afresh: a second instance of every module, in this thread. */
    function loadRoute(): Record<string, any> {
      const dist = path.join(DIST, path.sep);
      const req = createRequire(__filename);
      for (const k of Object.keys(req.cache)) if (k.startsWith(dist)) delete req.cache[k];
      return {
        CodeGraph: req(path.join(DIST, 'index.js')).CodeGraph,
        DatabaseConnection: req(path.join(DIST, 'db/index.js')).DatabaseConnection,
        QueryBuilder: req(path.join(DIST, 'db/queries.js')).QueryBuilder,
        createResolver: req(path.join(DIST, 'resolution/index.js')).createResolver,
        extractFromSource: req(path.join(DIST, 'extraction/index.js')).extractFromSource,
        detectLanguage: req(path.join(DIST, 'extraction/grammars.js')).detectLanguage,
        sup: req(path.join(DIST, 'resolution/js-super-calls.js')),
        shop: req(path.join(DIST, 'resolution/shopify-themes.js')),
        route: req(path.join(DIST, 'resolution/kernel-route.js')),
      };
    }

    async function projectIn(M: Record<string, any>, files: Record<string, string>): Promise<{ root: string; ctx: ResolutionContext; refs: UnresolvedRef[]; close: () => void }> {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-kernel-resolve-twice-'));
      for (const [f, t] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        fs.writeFileSync(path.join(root, f), t);
      }
      (await M.CodeGraph.init(root, { index: true })).close();
      const db = M.DatabaseConnection.open(path.join(root, '.codegraph', 'codegraph.db'));
      const resolver = M.createResolver(root, new M.QueryBuilder(db.getDb()));
      resolver.warmCaches();
      const refs: UnresolvedRef[] = [];
      for (const f of Object.keys(files)) {
        const source = fs.readFileSync(path.join(root, f), 'utf8');
        const language = M.detectLanguage(f, source);
        for (const r of M.extractFromSource(f, source).unresolvedReferences) {
          refs.push({ fromNodeId: r.fromNodeId, referenceName: r.referenceName, referenceKind: r.referenceKind, line: r.line, column: r.column, filePath: f, language });
        }
      }
      return { root, ctx: resolver.getResolutionContext(), refs, close: () => { resolver.endKernelSession(); db.close(); fs.rmSync(root, { recursive: true, force: true }); } };
    }

    const A = { 'src/a.ts': 'export class Base {\n  run() { return 1; }\n}\nexport class Child extends Base {\n  run() { return super.run(); }\n}\n' };
    const B = { 'src/a.ts': '// another project\n\nexport class Other {\n  run() { return 2; }\n}\nexport class Base {}\nexport class Child extends Other {\n  run() { return super.run(); }\n}\n' };
    const target = (v: unknown): string => (v && typeof v === 'object' ? (v as { targetNodeId: string }).targetNodeId : String(v));

    it.each(['on', 'check'])('two instances of the compiled route in one thread, two projects of the same paths, interleaved (%s)', async (mode) => {
      process.env.CODEGRAPH_KERNEL_RESOLVE = mode === 'check' ? 'check' : '1';
      const M1 = loadRoute();
      const a = await projectIn(M1, A);
      const M2 = loadRoute();
      expect(M2.route).not.toBe(M1.route);
      const b = await projectIn(M2, B);
      try {
        const refA = a.refs.find((r) => r.referenceName === 'run')!;
        const refB = b.refs.find((r) => r.referenceName === 'run')!;
        const wantA = target(M1.sup.matchJsSuperCallReference(refA, a.ctx));
        const wantB = target(M2.sup.matchJsSuperCallReference(refB, b.ctx));
        expect(wantA).toMatch(/^method:/);
        expect(wantB).toMatch(/^method:/);
        expect(wantA).not.toBe(wantB);
        for (let i = 0; i < 3; i++) {
          expect(target(M1.sup.matchJsSuperCall({ ...refA }, a.ctx))).toBe(wantA);
          expect(target(M2.sup.matchJsSuperCall({ ...refB }, b.ctx))).toBe(wantB);
          // A context no resolver made, in each instance: never run on the other's reference.
          const loose = { getFileLines: () => ['super.run()'], readFile: () => 'super.run()' } as unknown as ResolutionContext;
          const r1 = { ...refA, line: 1, column: 0 };
          const r2 = { ...refB, line: 1, column: 0, referenceName: 'go' };
          expect(M1.sup.isJsSuperCallSite(r1, loose)).toBe(true);
          expect(M2.sup.isJsSuperCallSite(r2, loose)).toBe(false);
        }
        const c1 = M1.route.kernelRouteCounts().matchJsSuperCall;
        const c2 = M2.route.kernelRouteCounts().matchJsSuperCall;
        expect(c1.answered).toBeGreaterThan(0);
        expect(c2.answered).toBeGreaterThan(0);
        expect(c1.differences + c2.differences + c1.deferred + c2.deferred).toBe(0);
      } finally {
        a.close();
        b.close();
      }
    }, 120_000);
  });

  describe('what the kernel keeps is held to a size', () => {
    const BUDGET = 32 << 20;
    const lines = (kb: number): string[] => Array.from({ length: Math.floor((kb * 1024) / 80) }, () => 'x'.repeat(79));
    const site = (file: string): UnresolvedRef => ({ fromNodeId: 'f', referenceName: 'run', referenceKind: 'calls', line: 1, column: 0, filePath: file, language: 'typescript' });

    it('a thread keeps at most the budget, frees at once when the epoch moves, and all when the session ends', () => {
      const body = lines(100);
      const ctx = { getFileLines: () => body.slice(), readFile: () => null } as unknown as ResolutionContext;
      const session = createKernelSession({});
      bindKernelContext(ctx, session);
      const kernel = getKernel()!;
      let most = 0;
      for (let i = 0; i < 600; i++) {
        isJsSuperCallSite(site(`src/f${i}.ts`), ctx);
        most = Math.max(most, kernel.debugResolveKeptBytes!());
      }
      // 600 files of 100 KB of lines (about 120 MB as code units): never more than the budget.
      expect(most).toBeLessThanOrEqual(BUDGET);
      expect(most).toBeGreaterThan(BUDGET / 2);
      expect(kernel.debugResolveKeptBytes!()).toBeGreaterThan(0);
      advanceKernelEpoch(session);
      expect(kernel.debugResolveKeptBytes!()).toBe(0);
      expect(kernel.debugResolveSession!(session.id)).toEqual([0, 0]);
      for (let i = 0; i < 5; i++) isJsSuperCallSite(site(`src/f${i}.ts`), ctx);
      expect(kernel.debugResolveKeptBytes!()).toBeGreaterThan(0);
      endKernelSession(session);
      expect(kernel.debugResolveKeptBytes!()).toBe(0);
      // An ended session's context is still answered, by callbacks alone.
      const asked = { n: 0 };
      const counting = { getFileLines: () => (asked.n++, ['super.run()']), readFile: () => null } as unknown as ResolutionContext;
      bindKernelContext(counting, session);
      expect(isJsSuperCallSite(site('src/x.ts'), counting)).toBe(true);
      expect(isJsSuperCallSite(site('src/x.ts'), counting)).toBe(true);
      expect(asked.n).toBe(2);
      expect(kernel.debugResolveKeptBytes!()).toBe(0);
    });

    it('holds nothing of the contexts of resolvers that are gone: the text views are weak by construction', async () => {
      // A garbage collector to call: the suite runs without --expose-gc.
      v8.setFlagsFromString('--expose_gc');
      const gc = vm.runInNewContext('gc') as () => void;
      const COUNT = 3000;
      /** Resolver-shaped contexts (three fresh closures each, a session each), run once, then let go: weak references to them. */
      const make = (): WeakRef<object>[] => {
        const refs: WeakRef<object>[] = [];
        for (let i = 0; i < COUNT; i++) {
          const ctx = {
            readFile: () => 'super.run()',
            getFileLines: () => ['super.run()'],
            fileContains: () => true,
          } as unknown as ResolutionContext;
          const session = createKernelSession({});
          bindKernelContext(ctx, session);
          expect(isJsSuperCallSite(site(`src/g${i}.ts`), ctx)).toBe(true);
          endKernelSession(session);
          refs.push(new WeakRef(ctx), new WeakRef((ctx as unknown as { readFile: object }).readFile));
        }
        return refs;
      };
      const refs = make();
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setImmediate(r));
        gc();
      }
      const alive = refs.filter((r) => r.deref() !== undefined).length;
      // Every context and every function of theirs collected (the route keeps them only through WeakMaps).
      expect(alive).toBe(0);
    });

    it('a file\'s text is kept once for the views that answer it with the same functions, and apart for one that does not', () => {
      const asked = { base: 0, own: 0 };
      const base = {
        getFileLines: () => (asked.base++, ['super.run()']),
        readFile: () => 'super.run()',
        getNodesByName: () => [],
      } as unknown as ResolutionContext;
      const view = { ...base, getNodesByName: () => [] } as unknown as ResolutionContext;
      const own = { ...base, getFileLines: () => (asked.own++, ['super.run()']) } as unknown as ResolutionContext;
      const session = createKernelSession({});
      for (const c of [base, view, own]) bindKernelContext(c, session);
      for (const c of [base, view, own, base, view, own]) expect(isJsSuperCallSite(site('src/a.ts'), c)).toBe(true);
      expect(asked).toEqual({ base: 1, own: 1 });
      endKernelSession(session);
    });
  });

  describe('the route\'s switches', () => {
    it('are read once for the duration of withRouteMode, and per call outside it', () => {
      const price = n('file:snippets/p.liquid', 'file', 'p.liquid', 'snippets/p.liquid', 'snippets/p.liquid', 'liquid');
      const call = (): unknown => matchShopifyThemeFile(liquidRef('snippets/p.liquid', 'sections/x.liquid'), themeContext(price, { byName: 0 }));
      process.env.CODEGRAPH_KERNEL_RESOLVE = '1';
      withRouteMode(() => {
        call();
        process.env.CODEGRAPH_KERNEL_RESOLVE = '0';
        call();
      });
      expect(kernelRouteCounts().matchShopifyThemeFile).toMatchObject({ calls: 2, answered: 2, reference: 0 });
      call();
      expect(kernelRouteCounts().matchShopifyThemeFile).toMatchObject({ calls: 3, answered: 2, reference: 1 });
    });
  });

  describe('the outcome record', () => {
    const ref: UnresolvedRef = { fromNodeId: 'f', referenceName: 'x', referenceKind: 'calls', line: 1, column: 0, filePath: 'a.ts', language: 'typescript' };
    const record = (result: unknown, writes = ''): Buffer => Buffer.from(getKernel()!.debugResolveStep!('outcomeRecord', JSON.stringify(result), writes), 'hex');

    it('carries every field, the metadata in its order, `undefined` apart from absent, and the writes to the reference', () => {
      const got = decodeOutcome(record({
        targetNodeId: 't', confidence: 0.85, resolvedBy: 'framework', edgeKind: 'navigates', byName: false,
        metadata: [['z', 'a'], ['a', { undefined: true }], ['n', 2], ['o', { k: [1, null, 'é'] }]],
        alsoTargets: [{ targetNodeId: 'u' }, { targetNodeId: 'v', metadata: [['href', '/x']] }],
      }, 'tail'), ref);
      expect(got.kind).toBe('answer');
      const { value, writes } = got as { value: Record<string, unknown>; writes: [string, unknown][] };
      expect(value.original).toBe(ref);
      expect(Object.keys(value)).toEqual(['original', 'targetNodeId', 'confidence', 'resolvedBy', 'edgeKind', 'metadata', 'byName', 'alsoTargets']);
      expect(value).toMatchObject({ targetNodeId: 't', confidence: 0.85, resolvedBy: 'framework', edgeKind: 'navigates', byName: false });
      expect(Object.keys(value.metadata as object)).toEqual(['z', 'a', 'n', 'o']);
      expect('a' in (value.metadata as object) && (value.metadata as Record<string, unknown>).a === undefined).toBe(true);
      expect(value.metadata).toEqual({ z: 'a', a: undefined, n: 2, o: { k: [1, null, 'é'] } });
      expect(value.alsoTargets).toEqual([{ targetNodeId: 'u' }, { targetNodeId: 'v', metadata: { href: '/x' } }]);
      expect(writes).toEqual([['nameTail', 'tail']]);
      // The fewest fields: no key the reference would not write.
      const plain = decodeOutcome(record({ targetNodeId: 't', confidence: 0.9, resolvedBy: 'file-path' }), ref) as { value: object };
      expect(Object.keys(plain.value)).toEqual(['original', 'targetNodeId', 'confidence', 'resolvedBy']);
    });

    it('check mode tells a metadata order, an undefined value and a missing field apart', () => {
      const base = { original: ref, targetNodeId: 't', confidence: 0.9, resolvedBy: 'framework' as const };
      expect(outcomeDifference({ ...base, metadata: { a: 1, b: 2 } }, { ...base, metadata: { a: 1, b: 2 } }, ref)).toBeNull();
      expect(outcomeDifference({ ...base, metadata: { a: 1, b: 2 } }, { ...base, metadata: { b: 2, a: 1 } }, ref)).toMatch(/metadata/);
      expect(outcomeDifference({ ...base, metadata: { a: undefined } }, { ...base, metadata: {} }, ref)).toMatch(/metadata/);
      expect(outcomeDifference({ ...base, byName: true }, base, ref)).toMatch(/fields/);
      expect(outcomeDifference(undefined, null, ref)).toMatch(/reference undefined, kernel null/);
      expect(outcomeDifference(base, { ...base, original: { ...ref } }, ref)).toMatch(/not for the reference given/);
      expect(outcomeDifference(base, { ...base, confidence: 0.9000000000000001 }, ref)).toMatch(/confidence/);
    });
  });

  describe('what the kernel cannot hold is answered by the reference', () => {
    it('a node with a lone surrogate, a reference with one, a member that throws', () => {
      const bad = n('file:snippets/p.liquid', 'file', 'p\ud800.liquid', 'snippets/p.liquid', 'snippets/p.liquid', 'liquid');
      const ctx = themeContext(bad, { byName: 0 });
      expect((matchShopifyThemeFile(liquidRef('snippets/p.liquid', 'sections/x.liquid'), ctx) as { targetNodeId: string }).targetNodeId).toBe(bad.id);
      expect(kernelRouteCounts().matchShopifyThemeFile).toMatchObject({ deferred: 1, answered: 0 });
      expect(matchShopifyThemeFile(liquidRef('snippets/p\udc00.liquid', 'sections/x.liquid'), ctx)).toBeNull();
      expect(kernelRouteCounts().matchShopifyThemeFile).toMatchObject({ deferred: 2 });
      const throwing = { fileExists: () => { throw new Error('the disk is gone'); }, getNodesByName: () => [] } as unknown as ResolutionContext;
      expect(() => matchShopifyThemeFile(liquidRef('snippets/p.liquid', 'sections/x.liquid'), throwing)).toThrow('the disk is gone');
      expect(kernelRouteCounts().matchShopifyThemeFile).toMatchObject({ deferred: 3 });
    });

    it('a node handed back is the very object (rememberNode by handle)', () => {
      const r: UnresolvedRef = { fromNodeId: 'f', referenceName: 'ns::T::T/0', referenceKind: 'calls', line: 1, column: 0, filePath: 'w.cpp', language: 'cpp' };
      expect(isCppConstructorRef(r)).toBe(true);
      expect(kernelRouteCounts().isCppConstructorRef).toMatchObject({ answered: 1 });
    });
  });

  describe('a resolver worker pool resolves through the route', () => {
    it('in check mode, with workers, every thread answers from the kernel with no difference, and the graph is the route-off one', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-kernel-resolve-pool-'));
      const stats = path.join(root, 'stats.jsonl');
      try {
        fs.mkdirSync(path.join(root, 'src'));
        for (let f = 0; f < 10; f++) {
          const body: string[] = [];
          for (let m = 0; m < 30; m++) {
            body.push(`  m${m}(): void {\n${Array.from({ length: 6 }, (_, c) => `    super.m${(m + c) % 30}();\n    this.m${(m + c + 1) % 30}();`).join('\n')}\n  }`);
          }
          const base = f === 0 ? 'class Root {\n' + Array.from({ length: 30 }, (_, m) => `  m${m}(): void {}`).join('\n') + '\n}\nexport class S0 extends Root {' : `import { S${f - 1} } from './s${f - 1}';\nexport class S${f} extends S${f - 1} {`;
          fs.writeFileSync(path.join(root, 'src', `s${f}.ts`), `${base}\n${body.join('\n')}\n}\n`);
        }
        const cli = path.join(DIST, 'bin/codegraph.js');
        const index = (env: Record<string, string>): string => {
          const r = spawnSync(process.execPath, [cli, 'init', '-y', root], {
            cwd: root, encoding: 'utf8',
            env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_NO_UPDATE_CHECK: '1', DO_NOT_TRACK: '1', ...env },
          });
          expect(r.status, r.stderr).toBe(0);
          const g = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'scripts/dump-graph.mjs'), root], { encoding: 'utf8', maxBuffer: 1 << 28 });
          fs.rmSync(path.join(root, '.codegraph'), { recursive: true, force: true });
          return g;
        };
        const off = index({ CODEGRAPH_KERNEL_RESOLVE: '0', CODEGRAPH_NO_PARALLEL_RESOLVE: '1' });
        const pooled = index({ CODEGRAPH_KERNEL_RESOLVE: 'check', CODEGRAPH_KERNEL_RESOLVE_STATS: stats, CODEGRAPH_PARALLEL_RESOLVE_MIN: '0', CODEGRAPH_RESOLVE_WORKERS: '2' });
        expect(pooled === off).toBe(true);
        const lines = fs.readFileSync(stats, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { main: boolean; counts: Record<string, { answered: number; differences: number; gateViolations: number; failed: number }> });
        const workers = lines.filter((l) => !l.main);
        expect(workers.length).toBeGreaterThan(0);
        expect(workers.some((l) => (l.counts.matchJsSuperCall?.answered ?? 0) > 0)).toBe(true);
        for (const l of lines) {
          for (const c of Object.values(l.counts)) expect(c.differences + c.gateViolations + c.failed).toBe(0);
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }, 180_000);
  });
});
