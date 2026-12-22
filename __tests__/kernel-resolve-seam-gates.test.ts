/**
 * The seam gates in the native kernel: type-parameters.ts
 * (`gateTypeParameter`, `typeParametersInScope`), override-parameters.ts
 * (`overrideFilter`), python-overloads.ts (`preferPythonImplementation`) and
 * swift-type-visibility.ts (`gateSwiftTypeTarget`, `resolveSwiftTypePathCall`,
 * `swiftExtendedConformances`, `isSwiftExtension`, `declaresExtension`),
 * ported to codegraph-kernel/src/resolve/ and held to the reference here:
 *
 * - the gate form of the route (`routedGate`): what crosses, the closed set
 *   of answers (the very object, null, a spread with another target), check
 *   mode's comparison by identity and field by field, gate violations, deferrals;
 * - each reader of a text against the reference's own function (the compiled
 *   module the TypeScript file stands for, its inner functions handed out:
 *   scripts/resolve-seam-gates-lib.mjs), on written texts, every text of a few
 *   tokens and random ones, as written and with CRLF;
 * - every branch of the routed functions, and the projects the reference's
 *   own tests index (captured: fixtures/kernel-resolve/seam-gates-projects.json),
 *   indexed in check mode (each call by both engines, compared), LF and CRLF;
 * - the override filter, call by call, on data and on those projects;
 * - the memos' lifetime: per context object, dropped by the reference's
 *   clear and with the views the resolver lets go of; a file edited and
 *   synced answers from the edited file;
 * - time: each reader linear on its worst shapes.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { spawnSync } from 'child_process';
import { getKernel } from '../src/extraction/kernel/loader';
import * as srcRoute from '../src/resolution/kernel-route';
import type { ResolvedRef, UnresolvedRef, ResolutionContext } from '../src/resolution/types';
import { CodeGraph } from '../src';
import { compareReaders, referenceModule, referencePath, rng } from '../scripts/resolve-seam-gates-lib.mjs';
import { BRANCHES, BRANCH_PROJECTS } from '../scripts/resolve-seam-gates-cases.mjs';
import { READER_SUITES } from '../scripts/resolve-seam-gates-inputs.mjs';
import { typeParameterCases, typeParameterRandomCases, pythonCases, swiftCases, swiftRandomCases, leafCases, runAll, dataContext, overrideRounds, runOverride } from '../scripts/resolve-seam-gates-data.mjs';

/** The type parameter cases: the written shapes and their neighbours, then random small projects. */
const allTypeParameterCases = () => [...typeParameterCases(), ...typeParameterRandomCases(31, 3000)];

/** The Swift cases: the written shapes, then random small projects over many names and over few (more collisions, more qualified sites). */
const allSwiftCases = () => [...swiftCases(), ...swiftRandomCases(11, 1500), ...swiftRandomCases(12, 2000, ['Id', 'Build', 'App', 'Path', 'State', 'detail'], 0.45)];

const ROOT = path.join(__dirname, '..');
const kernel = getKernel();
const kernelBuilt = !!kernel?.resolveRunGate && !!kernel?.debugResolveSeamBranches;
const FIXTURE = path.join(__dirname, 'fixtures', 'kernel-resolve', 'seam-gates-projects.json');

type Counts = Record<string, Record<string, number>>;
/** The route modules a routed call may count in: this file's, and the one a re-exported reference copy requires. */
function routeModules(): (typeof srcRoute)[] {
  const out: (typeof srcRoute)[] = [srcRoute];
  for (const m of ['type-parameters', 'python-overloads', 'swift-type-visibility']) {
    const r = createRequire(referencePath(m))('./kernel-route') as typeof srcRoute;
    if (!out.includes(r)) out.push(r);
  }
  return out;
}
function resetCounts(): void {
  for (const r of routeModules()) r.resetKernelRouteCounts();
  kernel?.debugResolveSeamBranches?.(true);
}
function counts(): Counts {
  const out: Counts = {};
  for (const r of routeModules()) {
    for (const [fn, c] of Object.entries(r.kernelRouteCounts())) {
      out[fn] ??= {};
      for (const [k, v] of Object.entries(c)) out[fn][k] = (out[fn][k] ?? 0) + (v as number);
    }
  }
  return out;
}
const GATES = ['gateTypeParameter', 'preferPythonImplementation', 'gateSwiftTypeTarget', 'resolveSwiftTypePathCall'];
function expectClean(c: Counts): void {
  for (const fn of GATES) {
    const x = c[fn];
    if (!x) continue;
    // Every call went through the route (none answered by the reference alone with the route off).
    expect({ fn, reference: x.reference }).toEqual({ fn, reference: 0 });
    expect({ fn, differences: x.differences, gateViolations: x.gateViolations, failed: x.failed }).toEqual({ fn, differences: 0, gateViolations: 0, failed: 0 });
  }
}

/** Run `fn` with the route in `mode`, the switch put back after. */
function withMode<T>(mode: string | undefined, fn: () => T): T {
  const saved = process.env.CODEGRAPH_KERNEL_RESOLVE;
  if (mode === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
  else process.env.CODEGRAPH_KERNEL_RESOLVE = mode;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
    else process.env.CODEGRAPH_KERNEL_RESOLVE = saved;
  }
}

/** A context of nodes and file texts (no resolver: answered by callbacks alone). */
function plainContext(nodes: Record<string, unknown>[], files: Record<string, string>, extra: Record<string, unknown> = {}): ResolutionContext {
  const byId = new Map(nodes.map((n) => [n.id as string, n]));
  return {
    getNodeById: (id: string) => byId.get(id) ?? null,
    getNodesByName: (name: string) => nodes.filter((n) => n.name === name),
    getNodesByQualifiedName: (q: string) => nodes.filter((n) => n.qualifiedName === q),
    getNodesInFile: (f: string) => nodes.filter((n) => n.filePath === f),
    getNodesInFileNamed: (f: string, name: string) => nodes.filter((n) => n.filePath === f && n.name === name),
    readFile: (f: string) => files[f] ?? null,
    getFileLines: (f: string) => (files[f] === undefined ? null : files[f]!.split(/\r?\n/)),
    getImportMappings: () => [],
    getSupertypes: () => [],
    ...extra,
  } as unknown as ResolutionContext;
}

const node = (id: string, kind: string, name: string, qualifiedName: string, filePath: string, language: string, startLine: number, endLine: number, startColumn = 0) =>
  ({ id, kind, name, qualifiedName, filePath, language, startLine, endLine, startColumn, endColumn: 0 });
const reference = (referenceName: string, referenceKind: string, filePath: string, line: number, column: number, language: string, fromNodeId = ''): UnresolvedRef =>
  ({ fromNodeId, referenceName, referenceKind, line, column, filePath, language } as UnresolvedRef);

/** The Python stubs every gate-form test reads: `go` has two stubs above its implementation. */
const PY = 'from typing import overload\n\n@overload\ndef go(x: int) -> int: ...\n@overload\ndef go(x: str) -> str: ...\ndef go(x):\n    return x\n';
const pyNodes = () => [
  node('s1', 'function', 'go', 'go', 'lib.py', 'python', 4, 4),
  node('s2', 'function', 'go', 'go', 'lib.py', 'python', 6, 6),
  node('impl', 'function', 'go', 'go', 'lib.py', 'python', 7, 8),
];

// The route is opt-in (unset is the reference). These tests mean the route on, so each one sets it
// (and puts the file's own value back after), unless it sets the switch itself.
const routeSwitchBeforeFile = process.env.CODEGRAPH_KERNEL_RESOLVE;
beforeEach(() => {
  process.env.CODEGRAPH_KERNEL_RESOLVE = '1';
});
afterEach(() => {
  if (routeSwitchBeforeFile === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
  else process.env.CODEGRAPH_KERNEL_RESOLVE = routeSwitchBeforeFile;
});

describe.skipIf(!kernelBuilt)('the seam gates in the native kernel', () => {
  // The branches are counted only when asked (the proof and these tests ask).
  beforeAll(() => kernel?.resolveSeamBranchCounting?.(true));
  describe('the gate form (routedGate)', () => {
    const pyRef = () => referenceModule('python-overloads');
    const gate = (lie = false) =>
      srcRoute.routedGate('preferPythonImplementation', (r, ref) => !lie && !!r && ref.language === 'python', pyRef().preferPythonImplementationReference);

    it('answers the very object, null, or the reference’s spread with another target, in every mode', () => {
      const g = gate();
      for (const mode of ['1', 'check', '0']) {
        withMode(mode, () => {
          const ctx = plainContext(pyNodes(), { 'lib.py': PY });
          const meta = { via: 'x' };
          const stub: ResolvedRef = { original: reference('go', 'calls', 'main.py', 1, 0, 'python'), targetNodeId: 's1', confidence: 0.8, resolvedBy: 'import', metadata: meta };
          stub.original = stub.original as UnresolvedRef;
          const moved = g(stub, stub.original, ctx)!;
          expect(moved).not.toBe(stub);
          expect(Object.keys(moved)).toEqual(Object.keys(stub));
          expect(moved.targetNodeId).toBe('impl');
          expect(moved.metadata).toBe(meta);
          expect(moved.original).toBe(stub.original);
          const impl: ResolvedRef = { ...stub, targetNodeId: 'impl' };
          expect(g(impl, stub.original, ctx)).toBe(impl);
          expect(g(null, stub.original, ctx)).toBeNull();
        });
      }
    });

    it('a retarget keeps every other field of the object in place and order (edgeKind, byName, metadata, alsoTargets), in every mode', () => {
      const g = gate();
      for (const mode of ['1', 'check']) {
        withMode(mode, () => {
          const ctx = plainContext(pyNodes(), { 'lib.py': PY });
          const ref = reference('go', 'calls', 'main.py', 1, 0, 'python');
          const metadata = { a: 1, b: undefined };
          const alsoTargets = [{ targetNodeId: 's2', metadata: { c: 2 } }];
          const stub = { original: ref, edgeKind: 'calls', targetNodeId: 's1', byName: true, confidence: 0.7, metadata, resolvedBy: 'fuzzy', alsoTargets } as ResolvedRef;
          const moved = g(stub, ref, ctx)!;
          expect(Object.keys(moved)).toEqual(['original', 'edgeKind', 'targetNodeId', 'byName', 'confidence', 'metadata', 'resolvedBy', 'alsoTargets']);
          expect(moved).toEqual({ ...stub, targetNodeId: 'impl' });
          expect(moved.original).toBe(ref);
          expect(moved.metadata).toBe(metadata);
          expect(moved.alsoTargets).toBe(alsoTargets);
          // The object handed in is not written to.
          expect(stub.targetNodeId).toBe('s1');
        });
      }
    });

    it('keeps back what the gate keeps back without a crossing, and counts a gate that lies as a violation in check mode', () => {
      const ctx = plainContext(pyNodes(), { 'lib.py': PY });
      const ref = reference('go', 'calls', 'main.py', 1, 0, 'python');
      const stub: ResolvedRef = { original: ref, targetNodeId: 's1', confidence: 0.8, resolvedBy: 'import' };
      srcRoute.resetKernelRouteCounts();
      const notPython = { ...stub, original: { ...ref, language: 'go' } as UnresolvedRef };
      expect(withMode('1',() => gate()(notPython, notPython.original, ctx))).toBe(notPython);
      expect(srcRoute.kernelRouteCounts().preferPythonImplementation).toMatchObject({ calls: 1, gated: 1, answered: 0 });
      const liar = gate(true);
      expect(() => withMode('check', () => liar(stub, ref, ctx))).toThrow(srcRoute.KernelResolveDifference);
      expect(srcRoute.kernelRouteCounts().preferPythonImplementation).toMatchObject({ gateViolations: 1 });
      // The same lie with the route on answers `resolved` itself, as the gate says.
      expect(withMode('1',() => liar(stub, ref, ctx))).toBe(stub);
    });

    it('defers a result it cannot hold exactly, and answers by the reference then', () => {
      const ctx = plainContext(pyNodes(), { 'lib.py': PY });
      const ref = reference('go', 'calls', 'main.py', 1, 0, 'python');
      srcRoute.resetKernelRouteCounts();
      const odd: ResolvedRef = { original: ref, targetNodeId: 's1\ud800', confidence: 0.8, resolvedBy: 'import' };
      expect(withMode('1',() => gate()(odd, ref, ctx))).toBe(odd);
      expect(srcRoute.kernelRouteCounts().preferPythonImplementation).toMatchObject({ deferred: 1 });
    });

    it('check mode compares an object by identity and field by field', () => {
      const r: ResolvedRef = { original: reference('a', 'calls', 'f', 1, 0, 'python'), targetNodeId: 'x', confidence: 1, resolvedBy: 'import', metadata: { m: 1 } };
      expect(srcRoute.gateDifference(r, { kind: 'keep', effects: [] }, r)).toBeNull();
      expect(srcRoute.gateDifference({ ...r }, { kind: 'keep', effects: [] }, r)).toMatch(/kernel: keep/);
      expect(srcRoute.gateDifference(r, { kind: 'retarget', targetNodeId: 'x', effects: [] }, r)).toMatch(/the result itself/);
      expect(srcRoute.gateDifference(null, { kind: 'null', effects: [] }, r)).toBeNull();
      expect(srcRoute.gateDifference({ ...r, targetNodeId: 'y' }, { kind: 'retarget', targetNodeId: 'y', effects: [] }, r)).toBeNull();
      expect(srcRoute.gateDifference({ ...r, targetNodeId: 'y', metadata: { m: 1 } }, { kind: 'retarget', targetNodeId: 'y', effects: [] }, r)).toMatch(/metadata/);
      expect(srcRoute.gateDifference({ ...r, targetNodeId: 'y', confidence: 0.9 }, { kind: 'retarget', targetNodeId: 'y', effects: [] }, r)).toMatch(/confidence/);
      expect(srcRoute.gateDifference({ ...r, targetNodeId: 'y', confidence: 0.9 }, { kind: 'retarget', targetNodeId: 'y', confidence: 0.9, effects: [] }, r)).toBeNull();
      const { metadata: _m, ...lost } = r;
      expect(srcRoute.gateDifference({ ...lost, targetNodeId: 'y' }, { kind: 'retarget', targetNodeId: 'y', effects: [] }, r)).toMatch(/fields/);
    });

    it('decodes each tag of the record', () => {
      const rec = (bytes: number[]) => Buffer.from(bytes);
      const u32 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24];
      const str = (s: string) => [...u32(Buffer.byteLength(s)), ...Buffer.from(s)];
      expect(srcRoute.decodeGate(rec([0, ...u32(0)]))).toEqual({ kind: 'keep', effects: [] });
      expect(srcRoute.decodeGate(rec([1, ...u32(0)]))).toEqual({ kind: 'null', effects: [] });
      expect(srcRoute.decodeGate(rec([5, ...str('why')]))).toEqual({ kind: 'defer', reason: 'why' });
      const f = Buffer.alloc(8);
      f.writeDoubleLE(0.9);
      expect(srcRoute.decodeGate(rec([6, ...str('t'), 3, ...f, 5, ...u32(0)]))).toEqual({ kind: 'retarget', targetNodeId: 't', confidence: 0.9, resolvedBy: 'instance-method', effects: [] });
      expect(srcRoute.decodeGate(rec([6, ...str('t'), 0, ...f, 5, ...u32(0)]))).toEqual({ kind: 'retarget', targetNodeId: 't', effects: [] });
      expect(srcRoute.decodeGate(rec([9]))).toMatchObject({ kind: 'failed' });
    });
  });

  // -------------------------------------------------------------------------
  // The readers of a text, against the reference's own functions
  // -------------------------------------------------------------------------
  describe('each reader against the reference function', () => {
    function expectSame(inputs: Record<string, unknown[]>): void {
      const res = compareReaders(inputs, { limit: 3 });
      for (const [name, r] of Object.entries(res) as [string, { compared: number; threw: number; differences: unknown[] }][]) {
        expect({ name, differences: r.differences }).toEqual({ name, differences: [] });
        expect(r.compared).toBeGreaterThan(0);
        // The reference throws on none of these inputs: a throw would be an answer the port does not give.
        expect({ name, threw: r.threw }).toEqual({ name, threw: 0 });
      }
    }
    // The suites' inputs live in scripts/resolve-seam-gates-inputs.mjs (the reference's own heads, every
    // quirk, the bounds at their edges, the vocabularies enumerated, random texts with odd units).
    for (const suite of READER_SUITES) it(suite.title, () => expectSame(suite.inputs()), suite.timeout);
  });

  // -------------------------------------------------------------------------
  // Each gate on data: contexts generated over every value its conditions turn on
  // -------------------------------------------------------------------------
  describe('each gate on generated data', () => {
    it('gateTypeParameter: thirteen languages and two that are not, every kind of reference and name; Scala value parameters under each modifier; members out of scope with each owner kind, target kind, import and supertype', () => {
      const r = runAll(allTypeParameterCases());
      expect(r.differences).toEqual([]);
      expect(r.calls).toBeGreaterThan(35000);
    }, 60_000);
    it('preferPythonImplementation: each decorator spelling, import, kind and run of defs, one context for every call of a case', () => {
      const r = runAll(pythonCases());
      expect(r.differences).toEqual([]);
      expect(r.calls).toBeGreaterThan(20000);
    }, 60_000);
    it('gateSwiftTypeTarget and resolveSwiftTypePathCall: nested types named bare and qualified from each scope, extensions, files and directories; type paths with reducers and modules; random small projects', () => {
      const r = runAll(allSwiftCases());
      expect(r.differences).toEqual([]);
      expect(r.calls).toBeGreaterThan(25000);
    }, 60_000);
    // The routed gates on the same data in check mode: a call the route gate keeps back must be one the
    // reference answers with `resolved` itself (a violation otherwise), and every answer is compared.
    it('the routed gates in check mode on the generated data: no difference, no gate violation', () => {
      const MODULES: [string, string, () => { data: unknown; calls?: [UnresolvedRef, string][]; refs?: unknown[] }[]][] = [
        ['type-parameters', 'gateTypeParameter', allTypeParameterCases], ['python-overloads', 'preferPythonImplementation', pythonCases], ['swift-type-visibility', 'gateSwiftTypeTarget', allSwiftCases],
      ];
      resetCounts();
      for (const [m, fn, cases] of MODULES) {
        const routed = referenceModule(m)[fn] as (r: ResolvedRef | null, ref: UnresolvedRef, ctx: ResolutionContext) => ResolvedRef | null;
        cases().forEach((c) => {
          if (!c.calls) return;
          const ctx = dataContext(c.data) as ResolutionContext;
          for (const [r, t] of c.calls) withMode('check', () => routed({ original: r, targetNodeId: t, confidence: 0.7, resolvedBy: 'exact-match' }, r, ctx));
          // A null result: kept back, and null in both engines.
          const [first] = c.calls;
          if (first) expect(withMode('check', () => routed(null, first[0], ctx))).toBeNull();
        });
      }
      // And the Swift type-path calls, through their route (the reference form).
      const pathCall = referenceModule('swift-type-visibility').resolveSwiftTypePathCall as (ref: UnresolvedRef, ctx: ResolutionContext) => ResolvedRef | null;
      for (const c of allSwiftCases()) {
        if (!c.refs) continue;
        const ctx = dataContext(c.data) as ResolutionContext;
        for (const r of c.refs as UnresolvedRef[]) withMode('check', () => pathCall({ ...r }, ctx));
      }
      const c = counts();
      expectClean(c);
      for (const fn of ['gateTypeParameter', 'preferPythonImplementation', 'gateSwiftTypeTarget', 'resolveSwiftTypePathCall']) expect(c[fn]!.answered).toBeGreaterThan(100);
    }, 120_000);
    // Each module's route gate is exactly the reference's first refusals that read the reference alone:
    // these calls are kept back (no crossing), those cross.
    it('each route gate keeps back exactly the calls the reference refuses from the reference alone', () => {
      const ctx = plainContext([node('t', 'class', 'T', 'T', 'g.src', 'java', 1, 1)], {});
      const r = (name: string, kind: string, language: string) => reference(name, kind, 'f.src', 1, 0, language);
      const TABLE: [string, string, UnresolvedRef, boolean][] = [
        ['python-overloads', 'preferPythonImplementation', r('go', 'calls', 'python'), true],
        ['python-overloads', 'preferPythonImplementation', r('go', 'calls', 'cython'), false],
        ['python-overloads', 'preferPythonImplementation', r('go', 'calls', 'javascript'), false],
        ['swift-type-visibility', 'gateSwiftTypeTarget', r('Id', 'references', 'swift'), true],
        ['swift-type-visibility', 'gateSwiftTypeTarget', r('Id', 'calls', 'swift'), true],
        ['swift-type-visibility', 'gateSwiftTypeTarget', r('Id', 'imports', 'swift'), false],
        ['swift-type-visibility', 'gateSwiftTypeTarget', r('Id', 'references', 'kotlin'), false],
        ...['references', 'type_of', 'returns', 'instantiates', 'calls', 'imports'].map((k): [string, string, UnresolvedRef, boolean] => ['type-parameters', 'gateTypeParameter', r('x', k, 'scala'), true]),
        ...['scala', 'java', 'kotlin', 'csharp', 'typescript', 'tsx', 'swift', 'rust', 'dart', 'go', 'cpp', 'vbnet', 'arkts', 'python', 'c', 'ruby'].flatMap((l) =>
          [['T', 'type_of'], ['T', 'references'], ['T', 'returns'], ['T', 'instantiates'], ['T', 'calls'], ['T', 'imports'], ['T1', 'type_of'], ['T_', 'type_of'], ['t', 'type_of'], ['_T', 'type_of'], ['T.U', 'type_of'], ['T::f', 'calls'], ['::T::f', 'calls'], ['T:f', 'calls'], ['9T::f', 'calls'], ['_T::f', 'calls']].map(([n, k]): [string, string, UnresolvedRef, boolean] =>
            ['type-parameters', 'gateTypeParameter', r(n!, k!, l), l === 'scala' || (l === 'cpp' && /^[A-Za-z_]\w*::/.test(n!)) ||
              (['scala', 'java', 'kotlin', 'csharp', 'typescript', 'tsx', 'swift', 'rust', 'dart', 'go', 'cpp', 'vbnet', 'arkts'].includes(l) && ['references', 'type_of', 'returns', 'instantiates'].includes(k!) && /^[A-Z][A-Za-z0-9_]*$/.test(n!))])),
      ];
      const wrong: string[] = [];
      for (const [m, fn, ref, crosses] of TABLE) {
        resetCounts();
        const routed = referenceModule(m)[fn] as (r: ResolvedRef | null, ref: UnresolvedRef, ctx: ResolutionContext) => ResolvedRef | null;
        withMode('1',() => routed({ original: ref, targetNodeId: 't', confidence: 0.7, resolvedBy: 'exact-match' }, ref, ctx));
        const c = counts()[fn] ?? {};
        if ((c.gated ?? 0) !== (crosses ? 0 : 1)) wrong.push(`${fn} ${ref.language} ${ref.referenceKind} ${ref.referenceName}: ${JSON.stringify(c)}`);
      }
      // A null result is kept back by every gate.
      for (const [m, fn] of [['python-overloads', 'preferPythonImplementation'], ['swift-type-visibility', 'gateSwiftTypeTarget'], ['type-parameters', 'gateTypeParameter']]) {
        for (const ref of [r('T', 'type_of', 'scala'), r('go', 'calls', 'python'), r('Id', 'references', 'swift'), r('T::f', 'calls', 'cpp')]) {
          resetCounts();
          expect(withMode('1',() => (referenceModule(m!)[fn!] as (r: null, ref: UnresolvedRef, ctx: ResolutionContext) => unknown)(null, ref, ctx))).toBeNull();
          if ((counts()[fn!]?.gated ?? 0) !== 1) wrong.push(`${fn} null for ${ref.language} ${ref.referenceName}: ${JSON.stringify(counts()[fn!])}`);
        }
      }
      expect(wrong).toEqual([]);
    });
    // The leaves other modules call (the supertype walk, the override filter): no gate reaches every
    // answer of theirs, so each is asked of every node of its data.
    it.skipIf(!kernel?.debugResolveLeafOnData)('the leaves: swiftExtendedConformances and isSwiftExtension over supertypes only extended, declared, mixed, missing, aliased and of another language; typeParametersInScope over the type parameter cases', () => {
      const r = runAll(leafCases());
      expect(r.differences).toEqual([]);
      expect(r.calls).toBeGreaterThan(1000);
    }, 60_000);
  });

  // -------------------------------------------------------------------------
  // The override filter, on data: the reference's closure against the port's
  // -------------------------------------------------------------------------
  describe('the override filter', () => {
    it('keeps what the reference keeps, call after call on one filter (random methods of four languages, two it does not read, and bases in generic classes)', () => {
      const r = runOverride(overrideRounds(3, 600));
      expect(r.differences).toEqual([]);
      expect(r.calls).toBeGreaterThan(4000);
    }, 60_000);
  });

  // -------------------------------------------------------------------------
  // Every branch, and the reference's own projects, indexed in check mode
  // -------------------------------------------------------------------------
  describe('projects in check mode', () => {
    const roots: string[] = [];
    afterAll(() => {
      for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
    });
    async function indexAll(projects: { name: string; files: Record<string, string> }[], lineEnds: 'lf' | 'crlf'): Promise<Counts> {
      // Check mode for the whole of each index (the switch is read at each reference), and on this
      // thread: resolver workers would count where this file cannot read.
      const saved = [process.env.CODEGRAPH_KERNEL_RESOLVE, process.env.CODEGRAPH_NO_PARALLEL_RESOLVE];
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
      process.env.CODEGRAPH_NO_PARALLEL_RESOLVE = '1';
      try {
        return await indexAllIn(projects, lineEnds);
      } finally {
        if (saved[0] === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
        else process.env.CODEGRAPH_KERNEL_RESOLVE = saved[0];
        if (saved[1] === undefined) delete process.env.CODEGRAPH_NO_PARALLEL_RESOLVE;
        else process.env.CODEGRAPH_NO_PARALLEL_RESOLVE = saved[1];
      }
    }
    async function indexAllIn(projects: { name: string; files: Record<string, string> }[], lineEnds: 'lf' | 'crlf'): Promise<Counts> {
      resetCounts();
      for (const p of projects) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-seam-gates-'));
        roots.push(root);
        for (const [rel, text] of Object.entries(p.files)) {
          fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
          fs.writeFileSync(path.join(root, rel), lineEnds === 'crlf' ? text.replace(/\r?\n/g, '\r\n') : text);
        }
        const cg = await CodeGraph.init(root, { index: true });
        cg.close();
      }
      return counts();
    }
    const seen: Record<string, number> = {};
    const captured = (): { name: string; files: Record<string, string> }[] => JSON.parse(fs.readFileSync(FIXTURE, 'utf8')).projects;
    // The C++ template projects are 113 of the reference's own; every fourth keeps the file's time down.
    const sample = () => captured().filter((p, i) => !p.name.startsWith('cpp-template-instantiations') || i % 32 === 0);

    it('every branch of the routed functions, as written: both engines agree on every call', async () => {
      const c = await indexAll(BRANCH_PROJECTS, 'lf');
      for (const [b, n] of Object.entries(JSON.parse(kernel!.debugResolveSeamBranches!(true)) as Record<string, number>)) seen[b] = (seen[b] ?? 0) + n;
      expectClean(c);
      for (const fn of GATES) expect(c[fn]?.answered ?? 0, fn).toBeGreaterThan(0);
    }, 60_000);
    it('the same projects with CRLF line ends', async () => {
      const c = await indexAll(BRANCH_PROJECTS, 'crlf');
      expectClean(c);
      for (const fn of GATES) expect(c[fn]?.answered ?? 0, fn).toBeGreaterThan(0);
    }, 60_000);
    it('the projects the reference’s own tests index (type-parameter-refs, scala-*, swift-type-*, python-overload-stubs, cpp-template-*, …), LF and CRLF', async () => {
      const lf = await indexAll(sample(), 'lf');
      for (const [b, n] of Object.entries(JSON.parse(kernel!.debugResolveSeamBranches!(true)) as Record<string, number>)) seen[b] = (seen[b] ?? 0) + n;
      expectClean(lf);
      expect(lf.gateTypeParameter.answered).toBeGreaterThan(150);
      expect(lf.gateSwiftTypeTarget.answered).toBeGreaterThan(40);
      expect(lf.preferPythonImplementation.answered).toBeGreaterThan(30);
      expect(lf.resolveSwiftTypePathCall.answered).toBeGreaterThan(5);
      const crlf = await indexAll(sample().filter((p) => /^(scala|swift-type|python-overload|type-parameter)/.test(p.name)), 'crlf');
      expectClean(crlf);
    }, 400_000);
    it('every branch was answered by the projects above (the Scala value parameter only where a strategy resolves the call first)', () => {
      const missing = BRANCHES.filter((b: string) => !(seen[b] > 0));
      expect(missing).toEqual([]);
    });
    it('the override pass: every call of its filter, both engines, through the built dist/ (a child process)', () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-seam-ov-'));
      roots.push(tmp);
      const projects = [...BRANCH_PROJECTS, ...captured().filter((p) => /override|generic-supertypes|java-overload|csharp-extension|scala-/.test(p.name))];
      const file = path.join(tmp, 'projects.json');
      fs.writeFileSync(file, JSON.stringify({ projects }));
      const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'resolve-seam-gates-harness.mjs'), 'projects', file], { encoding: 'utf8', maxBuffer: 1 << 26 });
      const out = JSON.parse(run.stdout.trim().split('\n').pop()!);
      expect(out.projects.filter((p: { bad: boolean }) => p.bad).map((p: { name: string; error: string; override: unknown }) => [p.name, p.error, p.override])).toEqual([]);
      expect(out.override.differences).toBe(0);
      expect(out.override.calls).toBeGreaterThan(10);
      expect(out.override.drops).toBeGreaterThan(5);
      expect(run.status).toBe(0);
    }, 150_000);
  });

  // -------------------------------------------------------------------------
  // The memos' lifetime, through a real resolver (the built dist/ end to end)
  // -------------------------------------------------------------------------
  describe('the memos', () => {
    it('live per context object (a view apart from its base), go with each module’s clear and with the views the resolver lets go of, and a synced edit answers from the edit', async () => {
      const req = createRequire(__filename);
      const dist = req(path.join(ROOT, 'dist', 'index.js'));
      const droute = req(path.join(ROOT, 'dist', 'resolution', 'kernel-route.js')) as typeof srcRoute;
      const sw = req(path.join(ROOT, 'dist', 'resolution', 'swift-type-visibility.js'));
      const py = req(path.join(ROOT, 'dist', 'resolution', 'python-overloads.js'));
      const tp = req(path.join(ROOT, 'dist', 'resolution', 'type-parameters.js'));
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-seam-memos-'));
      const SCALA = (param: string) => `object O {\n  def go[A](${param}: A => Int): Int = {\n    f(1)\n  }\n}\nobject Cfg {\n  val f = 1\n}\n`;
      const LIB = (deco: string) => `from typing import overload\n\n${deco}\ndef go(x: int) -> int: ...\n@overload\ndef go(x: str) -> str: ...\ndef go(x):\n    return x\n\ndef use():\n    return go(1)\n`;
      const files: Record<string, string> = {
        'lib.py': LIB('@overload'),
        'Sources/App/Ext.swift': 'extension Foo {\n  func a() {}\n}\n',
        'Sources/App/Foo.swift': 'struct Foo {}\n',
        'Sources/App/__mocks__/Foo.swift': 'struct Foo {}\n',
        'Sources/App/Use.swift': 'let x: Foo = Foo()\n',
        'src/Box.java': 'class Box<T> {\n  T get() { return null; }\n}\nclass T {}\n',
        'src/O.scala': SCALA('f'),
      };
      for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), text);
      }
      const saved = process.env.CODEGRAPH_KERNEL_RESOLVE;
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
      let cg: { close(): void; sync(): Promise<unknown>; getNodesByName(n: string): Record<string, unknown>[]; resolver: Record<string, unknown> } | null = null;
      try {
        droute.resetKernelRouteCounts();
        cg = await dist.CodeGraph.init(root, { index: true });
        const resolver = cg!.resolver as unknown as { getResolutionContext(): ResolutionContext; mocklessContextFor(r: UnresolvedRef, b: ResolutionContext): ResolutionContext | null; clearCaches(): void };
        const base = resolver.getResolutionContext();
        const swiftRef = reference('Foo', 'references', 'Sources/App/Use.swift', 1, 7, 'swift');
        const view = resolver.mocklessContextFor(swiftRef, base)!;
        expect(view).toBeTruthy();
        expect(view).not.toBe(base);
        const foo = cg!.getNodesByName('Foo');
        const ext = foo.find((n) => n.kind === 'class')!;
        const real = foo.find((n) => n.kind === 'struct' && !String(n.filePath).includes('__mocks__'))!;
        const extResult: ResolvedRef = { original: swiftRef, targetNodeId: ext.id as string, confidence: 0.7, resolvedBy: 'exact-match' };
        // Through the base, the mock ties with the declaration (two files as near): nothing; through the mock-free view, the declaration.
        expect(sw.gateSwiftTypeTarget(extResult, swiftRef, base)).toBeNull();
        expect(sw.gateSwiftTypeTarget(extResult, swiftRef, view)?.targetNodeId).toBe(real.id);
        expect(sw.gateSwiftTypeTarget(extResult, swiftRef, base)).toBeNull();
        const goStub = cg!.getNodesByName('go').find((n) => n.startLine === 4 && n.filePath === 'lib.py')!;
        const pyRef = reference('go', 'calls', 'lib.py', 11, 11, 'python');
        const stubResult: ResolvedRef = { original: pyRef, targetNodeId: goStub.id as string, confidence: 0.7, resolvedBy: 'exact-match' };
        expect(py.preferPythonImplementation(stubResult, pyRef, base)?.targetNodeId).not.toBe(goStub.id);
        const tRef = reference('T', 'type_of', 'src/Box.java', 2, 2, 'java');
        const tNode = cg!.getNodesByName('T').find((n) => n.kind === 'class')!;
        expect(tp.gateTypeParameter({ original: tRef, targetNodeId: tNode.id, confidence: 0.7, resolvedBy: 'exact-match' }, tRef, base)).toBeNull();
        const vb = droute.kernelViewIdOf(base)!;
        const vv = droute.kernelViewIdOf(view)!;
        const sizes = () => new Map(droute.kernelSeamMemoSizes(base));
        expect(sizes().get(vb)!.every((n) => n > 0)).toBe(true);
        expect(sizes().get(vv)![2]).toBeGreaterThan(0);
        // Each module's clear drops its own memos of that context object, and no other's.
        py.clearPythonOverloadMemos(base);
        expect(sizes().get(vb)).toEqual([sizes().get(vb)![0], 0, sizes().get(vb)![2]]);
        expect(sizes().get(vb)![0]).toBeGreaterThan(0);
        sw.clearSwiftTypeVisibility(base);
        expect(sizes().get(vb)![2]).toBe(0);
        expect(sizes().get(vb)![0]).toBeGreaterThan(0);
        expect(sizes().get(vv)![2]).toBeGreaterThan(0);
        tp.clearTypeParameterMemos(base);
        expect(sizes().get(vb)).toEqual([0, 0, 0]);
        // The resolver's clearCaches lets go of its views: theirs go.
        expect(py.preferPythonImplementation(stubResult, pyRef, base)?.targetNodeId).not.toBe(goStub.id);
        resolver.clearCaches();
        expect(sizes().has(vv)).toBe(false);
        expect(sizes().get(vb) ?? [0, 0, 0]).toEqual([0, 0, 0]);
        // Filled again, then the first stub is no stub any more (same lines, same ids): a sync answers from the edit.
        expect(py.preferPythonImplementation(stubResult, pyRef, base)?.targetNodeId).not.toBe(goStub.id);
        // So are the type parameters of a declaration and the value parameters of a Scala def: Box<T> becomes
        // Box<U> and go(f) becomes go(g), each node keeping its id, on the same context object.
        const tResult: ResolvedRef = { original: tRef, targetNodeId: tNode.id as string, confidence: 0.7, resolvedBy: 'exact-match' };
        const fRef = reference('f', 'calls', 'src/O.scala', 3, 4, 'scala');
        const fNode = cg!.getNodesByName('f').find((n) => n.filePath === 'src/O.scala' && n.kind !== 'parameter')!;
        const fResult: ResolvedRef = { original: fRef, targetNodeId: fNode.id as string, confidence: 0.7, resolvedBy: 'exact-match' };
        const ids = () => [cg!.getNodesByName('Box').find((n) => n.kind === 'class')!.id, cg!.getNodesByName('go').find((n) => n.filePath === 'src/O.scala')!.id];
        const before = ids();
        expect(tp.gateTypeParameter(tResult, tRef, base)).toBeNull();
        expect(tp.gateTypeParameter(fResult, fRef, base)).toBeNull();
        // And Swift's: the declaration of Foo becomes an extension, leaving the mock's as the only one.
        expect(sw.gateSwiftTypeTarget(extResult, swiftRef, base)).toBeNull();
        fs.writeFileSync(path.join(root, 'lib.py'), LIB('@other'));
        fs.writeFileSync(path.join(root, 'src/Box.java'), 'class Box<U> {\n  T get() { return null; }\n}\nclass T {}\n');
        fs.writeFileSync(path.join(root, 'src/O.scala'), SCALA('g'));
        fs.writeFileSync(path.join(root, 'Sources/App/Foo.swift'), 'extension Foo {}\n');
        await cg!.sync();
        expect(ids()).toEqual(before);
        expect(resolver.getResolutionContext()).toBe(base);
        const after = cg!.getNodesByName('go').find((n) => n.startLine === 4 && n.filePath === 'lib.py')!;
        const afterResult: ResolvedRef = { original: pyRef, targetNodeId: after.id as string, confidence: 0.7, resolvedBy: 'exact-match' };
        expect(py.preferPythonImplementation(afterResult, pyRef, resolver.getResolutionContext())).toBe(afterResult);
        const fAfter = cg!.getNodesByName('f').find((n) => n.filePath === 'src/O.scala' && n.kind !== 'parameter')!;
        const fAfterResult: ResolvedRef = { ...fResult, targetNodeId: fAfter.id as string };
        expect(tp.gateTypeParameter(tResult, tRef, resolver.getResolutionContext())).toBe(tResult);
        expect(tp.gateTypeParameter(fAfterResult, fRef, resolver.getResolutionContext())).toBe(fAfterResult);
        const mock = cg!.getNodesByName('Foo').find((n) => n.kind === 'struct' && String(n.filePath).includes('__mocks__'))!;
        expect(sw.gateSwiftTypeTarget(extResult, swiftRef, resolver.getResolutionContext())?.targetNodeId).toBe(mock.id);
        const c = droute.kernelRouteCounts() as Record<string, Record<string, number>>;
        expectClean(c);
        expect(c.preferPythonImplementation.answered).toBeGreaterThan(3);
      } finally {
        cg?.close();
        if (saved === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
        else process.env.CODEGRAPH_KERNEL_RESOLVE = saved;
        fs.rmSync(root, { recursive: true, force: true });
      }
    }, 60_000);
  });

  // -------------------------------------------------------------------------
  // Time: each reader in time linear in its text, on its worst shapes
  // -------------------------------------------------------------------------
  describe('time', () => {
    const rep = (s: string, n: number): string => s.repeat(Math.max(1, Math.round(n / s.length)));
    const SHAPES: [string, string, (n: number) => unknown][] = [
      ['tpDeclared', 'nested < before the name', (n) => [[`${rep('( < ', n)}Foo(x)`], 1, 40, 'Foo', 'java', 'method']],
      ['tpDeclared', 'a list of many parameters', (n) => [[`class Foo<${rep('T, ', n)}T>`], 1, 40, 'Foo', 'java', 'class']],
      ['tpDeclared', 'nested angles after the name', (n) => [[`class Foo<${rep('<', n / 2)}${rep('>', n / 2)}>`], 1, 40, 'Foo', 'kotlin', 'class']],
      ['tpDeclared', 'C++ templates nested above', (n) => [[rep('template <class A = template <', n), 'x', 'class Foo {'], 3, 9, 'Foo', 'cpp', 'class']],
      ['tpValues', 'many value parameters', (n) => [[`def Foo(${rep('a: Int, ', n)}b: Int)`], 1, 40, 'Foo', 'scala', 'method']],
      ['tpNameIndex', 'the name everywhere inside words', (n) => [rep('Foox', n), 'Foo']],
      ['tpScalaImports', 'imports inside one open brace', (n) => [`import a.O.{${rep('import a.O.{x, ', n)}`, 'O', 'T']],
      ['tpScalaImports', 'a run of dots after an import', (n) => [`import ${rep('a.', n)}O.x`, 'O', 'T']],
      ['ovSplit', 'many parameters', (n) => rep('String a, ', n)],
      ['ovStripAnnotations', 'many annotations', (n) => rep('@A ', n)],
      ['ovNormalize', 'a run of $ and words with no dot', (n) => [rep('a$', n), 'java']],
      ['ovLoose', 'nested angles', (n) => [`${rep('<', n / 2)}${rep('>', n / 2)}`, 'java']],
      ['ovCsharpTypes', 'a head of attributes', (n) => [[`${rep('[A] ', n)} void Put(int a)`], 1, 40, 0, 'Put']],
      ['pyStub', 'a decorator line of dots', (n) => [[`@${rep('a.', n)}overload`, 'def f(): ...'], 2, ['overload'], ['typing']]],
      ['swBlank', 'quotes never closed', (n) => rep('"\\"', n)],
      ['swDeclaresExtension', 'a head of quotes never closed', (n) => [[`extension ${rep('"\\"', n)}`], 1, 0, 9]],
      ['swSupertypes', 'many > before no brace', (n) => [[`struct S<${rep('>', n)}`], 1, 0, 9]],
      ['swGenericArgs', 'pairs never closed', (n) => `<${rep('a<b>', n)}<<`],
    ];
    const SIZES = [250_000, 1_000_000, 4_000_000];
    const time = (step: string, input: unknown): number => Number(kernel!.debugResolveStep!(`time:${step}`, JSON.stringify(input), ''));
    // The steps are judged on macOS and Linux. On Windows a reading follows the memory a call touches
    // more than its text: a buffer past a size goes back to the system when it is freed and is paged
    // in again by the next call, so the time a unit steps up at that size and stays there (ovLoose on
    // nested angles in a full run of the suite: 0.5, 1.7 and 25.0 ms, where a Mac reads 0.4, 1.7 and
    // 7.3). The port is one source on every platform, so its growth is held where the clock measures
    // it, and on Windows the test keeps the bound on the largest size.
    const JUDGE_STEPS = process.platform !== 'win32';
    it('each shape at 250,000, one million and four million units: the last under five seconds and, off Windows, each step under ten times the one before', () => {
      const failures: string[] = [];
      for (const [step, label, make] of SHAPES) {
        const texts = SIZES.map((n) => make(n));
        const t = texts.map((x) => time(step, x));
        // A step or a bound over its limit is measured again, with the size before it, until it is
        // not, six times more at most, and judged by the least of each: a pause of the machine passes,
        // a reader gone quadratic does not.
        const stepOver = (i: number): boolean => JUDGE_STEPS && t[i]! >= 10 * Math.max(t[i - 1]!, 0.5);
        const over = (i: number): boolean => stepOver(i) || (i === SIZES.length - 1 && t[i]! >= 5000);
        for (let i = 1; i < SIZES.length; i++) {
          for (let again = 0; again < 6 && over(i); again++) {
            t[i - 1] = Math.min(t[i - 1]!, time(step, texts[i - 1]!));
            t[i] = Math.min(t[i]!, time(step, texts[i]!));
          }
          if (stepOver(i)) failures.push(`${step} (${label}): ${t.map((x) => x.toFixed(1)).join(', ')} ms`);
        }
        if (t[2]! >= 5000) failures.push(`${step} (${label}): ${t[2]!.toFixed(1)} ms at four million units`);
      }
      expect(failures).toEqual([]);
    }, 400_000);
  });
});
