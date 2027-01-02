/**
 * The function a Go call reaches, by the types of the values in the function
 * it is written in (./infer.ts), read from the project's own declarations
 * (./project.ts).
 *
 * The answer is one of three: a function of the project; none, where the call
 * is to another module's function or goes through a value; or not told, which
 * leaves the call to the strategies that go by names.
 */
import type { Node } from '../../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from '../types';
import { Inference, type CallTarget } from './infer';
import { GoProject, dirOf, isTest, type Func, type GoFile, type Value } from './project';
import { parseGoBody, parseGoValues, type FuncN, type ValueN } from './syntax';
import { GoTypes } from './types';

type Body = FuncN | ValueN;

interface Analysis {
  types: GoTypes;
  /** The calls of the bodies read last, which references ask about file by file. */
  bodies: Map<Body, Inference['calls']>;
  /** A file's bodies, in the order they start. */
  starts: WeakMap<GoFile, Body[]>;
  nodes: WeakMap<Func | Value, { node: Node | null }>;
}

const ANALYSES = new WeakMap<ResolutionContext, Analysis>();
const KEPT_BODIES = 256;

/** Forget what was read of a project: its files may have changed. */
export function clearGoCalls(context: ResolutionContext): void {
  ANALYSES.delete(context);
}

function analysisOf(context: ResolutionContext): Analysis {
  let a = ANALYSES.get(context);
  if (!a) ANALYSES.set(context, (a = { types: new GoTypes(new GoProject(context)), bodies: new Map(), starts: new WeakMap(), nodes: new WeakMap() }));
  return a;
}

const rangeOf = (b: Body): readonly [number, number] | null => (b.k === 'func' ? b.body : b.values);

/** The function, or the `var`'s value, that an offset is in. */
function bodyAt(a: Analysis, file: GoFile, offset: number): Body | null {
  let all = a.starts.get(file);
  if (!all) {
    all = [...file.syntax.funcs, ...file.syntax.values].filter((b) => rangeOf(b)).sort((x, y) => rangeOf(x)![0] - rangeOf(y)![0]);
    a.starts.set(file, all);
  }
  let lo = 0;
  let hi = all.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (rangeOf(all[mid]!)![0] <= offset) lo = mid; else hi = mid - 1;
  }
  const b = all[lo];
  const range = b && rangeOf(b)!;
  return range && range[0] <= offset && offset < range[1] ? b : null;
}

function callsIn(a: Analysis, file: GoFile, body: Body): Inference['calls'] {
  const hit = a.bodies.get(body);
  if (hit) return hit;
  let calls: Inference['calls'] = new Map();
  const src = a.types.project.textOf(file);
  if (src !== null) {
    const inference = new Inference(a.types, file);
    try {
      if (body.k === 'func') inference.run({ n: body, file }, parseGoBody(src, body.body!));
      else inference.runValues(parseGoValues(src, body.values!));
      calls = inference.calls;
    } catch (error) {
      // A chain of a thousand calls is deeper than the stack: its function is left to the names.
      if (!(error instanceof RangeError)) throw error;
    }
    a.types.read = null;
  }
  if (a.bodies.size >= KEPT_BODIES) a.bodies.delete(a.bodies.keys().next().value!);
  a.bodies.set(body, calls);
  return calls;
}

/** The line, counted from 1, that an offset is on. */
function lineOf(file: GoFile, at: number): number {
  const { lineStarts } = file.syntax;
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= at) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
}

/** The graph's node for a function, or for a package's `var`. */
function nodeOf(a: Analysis, fn: Func | Value, context: ResolutionContext): Node | null {
  const hit = a.nodes.get(fn);
  if (hit) return hit.node;
  const { path } = fn.file;
  const name = 'i' in fn ? fn.n.names[fn.i]! : fn.n.name;
  const line = lineOf(fn.file, fn.n.at);
  const named = context.getNodesInFileNamed?.(path, name) ?? context.getNodesInFile(path).filter((n) => n.name === name);
  const node = named.find((n) => 'i' in fn
    ? n.kind === 'variable' && n.startLine >= line
    : (n.kind === 'function' || n.kind === 'method') && n.startLine === line) ?? null;
  a.nodes.set(fn, { node });
  return node;
}

/** The calls a reference was made of: by where they start, and their name. */
function targetsAt(a: Analysis, ref: UnresolvedRef): CallTarget[] {
  const name = /([\p{L}_][\p{L}\p{Nd}_]*)$/u.exec(ref.referenceName)?.[1];
  const file = name === undefined ? null : a.types.project.file(ref.filePath);
  if (!file) return [];
  const offset = (file.syntax.lineStarts[ref.line - 1] ?? 0) + Math.max(0, ref.column);
  const body = bodyAt(a, file, offset);
  return body ? callsIn(a, file, body).get(offset)?.filter((c) => c.name === name) ?? [] : [];
}

/** The other files that the types of what the calls are made on were read from. */
function readFrom(targets: readonly CallTarget[], ref: UnresolvedRef): string[] | undefined {
  const from = new Set<string>();
  for (const t of targets) for (const f of t.from) if (f !== ref.filePath) from.add(f);
  return from.size > 0 ? [...from].sort() : undefined;
}

/**
 * Where a Go call goes: the function's node; null for a call that leaves the
 * project or goes through a value; undefined where the types don't say.
 */
export function resolveGoCall(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null | undefined {
  if (ref.language !== 'go' || ref.referenceKind !== 'calls') return undefined;
  const a = analysisOf(context);
  const targets = targetsAt(a, ref);
  // A sync reads the call again when one of these changes, whatever comes of it now.
  const from = readFrom(targets, ref);
  ref.typeFrom = from;
  if (targets.length === 0 || targets.some((t) => untold(a, t, context))) return undefined;
  // `b.Step().Step()`: one place and one name, and each link may have a type of its own.
  const found: Array<{ node: Node; how: CallTarget['how'] }> = [];
  for (const t of targets) {
    const node = t.fn && nodeOf(a, t.fn, context);
    if (!node) continue;
    if (!found.some((f) => f.node.id === node.id)) found.push({ node, how: t.how });
  }
  const first = found[0];
  // One that isn't in the graph is known all the same.
  if (!first) return null;
  const read = from && { metadata: { typeFrom: from } };
  return {
    original: ref,
    targetNodeId: first.node.id,
    confidence: 0.9,
    resolvedBy: first.how === 'method' ? 'instance-method' : first.how === 'package' ? 'import' : 'exact-match',
    ...read,
    ...(found.length > 1 ? { alsoTargets: found.slice(1).map((f) => ({ targetNodeId: f.node.id, ...read })) } : {}),
  };
}

/**
 * Whether what a call goes to can't be told, or can't be linked: a method of
 * an interface written in place (`v.(interface{ Close() error })`) has no node,
 * and what the rules by name find may implement it.
 */
function untold(a: Analysis, t: CallTarget, context: ResolutionContext): boolean {
  return t.fn === undefined || (t.fn !== null && 'of' in t.fn && nodeOf(a, t.fn, context) === null);
}

/** Whether the type that `node` is a method of has the methods an interface asks for, by their names and how much each takes and returns. */
function implementsAll(a: Analysis, of: NonNullable<Func['of']>, node: Node): boolean {
  const file = a.types.project.file(node.filePath);
  const fn = file?.syntax.funcs.find((f) => f.recv !== null && f.name === node.name && lineOf(file, f.at) === node.startLine);
  const d = fn && file!.pkg.types.get(fn.recv!)?.[0];
  return d !== undefined && of.methods.every((m) => {
    const has = a.types.member({ k: 'named', d, args: [] }, m.name, file!);
    return has?.k === 'method' && has.t?.k === 'func' && has.t.params.length === m.sig.params.length && has.t.results.length === m.sig.results.length;
  });
}

/** What a function found by its name is worth where the types were asked and didn't say. */
const GUESSED = 0.5;

/** The answer of the rules that go by names, with no more trust than a guess deserves. */
export function doubtGoGuess(guess: ResolvedRef | null, context: ResolutionContext): ResolvedRef | null {
  if (!guess || guess.original.language !== 'go' || guess.original.referenceKind !== 'calls') return guess;
  const a = analysisOf(context);
  const targets = targetsAt(a, guess.original);
  const asked = targets.filter((t) => untold(a, t, context));
  if (asked.length === 0) return guess;
  const node = context.getNodeById?.(guess.targetNodeId);
  // The tests of two packages are never built together.
  if (node && isTest(node.filePath) && isTest(guess.original.filePath) && dirOf(node.filePath) !== dirOf(guess.original.filePath)) return null;
  if (node && asked.every((t) => t.fn && 'of' in t.fn && t.fn.of && !implementsAll(a, t.fn.of, node))) return null;
  const from = readFrom(targets, guess.original);
  return { ...guess, confidence: Math.min(guess.confidence, GUESSED), ...(from && { metadata: { ...guess.metadata, typeFrom: from } }) };
}
