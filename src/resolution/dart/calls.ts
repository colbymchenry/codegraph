/**
 * The function a Dart call reaches, by the types of the values in the function
 * it is written in (./infer.ts), read from the project's own declarations
 * (./project.ts) and the SDK's (./sdk-library.ts).
 *
 * The answer is one of three: a function or class of the project; none, where
 * the call leaves the project or goes through a value; or not told, which
 * leaves the call to the strategies that go by names.
 */
import type { Edge, Language, Node } from '../../types';
import { resurrectRefFromDroppedEdge } from '../resurrect-ref';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from '../types';
import { Inference, type CallTarget } from './infer';
import { DartProject, type Body, type Cls, type Fn, type Var } from './project';
import { parseDartArguments, parseDartBody, parseDartValue } from './syntax';
import { DartTypes, UNKNOWN, type Ty } from './types';

type Read = Pick<Inference, 'calls' | 'made'>;

interface Analysis {
  project: DartProject;
  types: DartTypes;
  /** The calls of the bodies read last, which references ask about file by file. */
  bodies: Map<Body, Read>;
  nodes: Map<Fn | Cls | Var, Node | null>;
}

const ANALYSES = new WeakMap<ResolutionContext, Analysis>();
const KEPT_BODIES = 4000;
const NOTHING: Read = { calls: new Map(), made: new Map() };

/** Forget what was read of a project: its files may have changed. */
export function clearDartCalls(context: ResolutionContext): void {
  ANALYSES.delete(context);
}

function analysisOf(context: ResolutionContext): Analysis {
  let a = ANALYSES.get(context);
  if (!a) {
    const project = new DartProject(context);
    const types = new DartTypes(project);
    types.initializer = (v) => initializerType(types, v, context);
    a = { project, types, bodies: new Map(), nodes: new Map() };
    ANALYSES.set(context, a);
  }
  return a;
}

function initializerType(types: DartTypes, v: Var, context: ResolutionContext): Ty {
  const src = context.readFile(v.file.path);
  const e = src === null || !v.n.init ? null : parseDartValue(src, v.n.init);
  if (!e) return UNKNOWN;
  return shallow(() => new Inference(types, { from: 0, to: 0, of: v, cls: v.cls, file: v.file }).value(e)) ?? UNKNOWN;
}

/** `f`, or null where the code is nested past the stack. */
function shallow<R>(f: () => R): R | null {
  try {
    return f();
  } catch (e) {
    if (e instanceof RangeError) return null;
    throw e;
  }
}

function readBody(a: Analysis, body: Body, context: ResolutionContext): Read {
  const hit = a.bodies.get(body);
  if (hit) return hit;
  const src = context.readFile(body.file.path);
  const range = [body.from, body.to] as const;
  const read = src === null ? null : shallow(() => {
    a.types.reads = new Set();
    const inference = new Inference(a.types, body);
    if (body.of?.k === 'fn') {
      const code = parseDartBody(src, range);
      if (!code) return NOTHING;
      inference.function(code);
    } else if (body.of) {
      const e = parseDartValue(src, range);
      if (!e) return NOTHING;
      inference.value(e);
    } else inference.constants(parseDartArguments(src, range) ?? []);
    return { calls: inference.calls, made: inference.made };
  });
  if (a.bodies.size >= KEPT_BODIES) a.bodies.delete(a.bodies.keys().next().value!);
  a.bodies.set(body, read ?? NOTHING);
  return read ?? NOTHING;
}

/** The graph's node for a declaration: the one of its name that holds the line its name is on. */
function nodeOf(a: Analysis, of: Fn | Cls | Var, context: ResolutionContext): Node | null {
  const hit = a.nodes.get(of);
  if (hit !== undefined) return hit;
  const kinds = !('n' in of) ? TYPE_KINDS : of.k === 'fn' ? FUNCTION_KINDS : VALUE_KINDS;
  const d = 'n' in of ? of.n : of.d;
  const line = lineAt(of.file.lineStarts, d.at);
  const named = context.getNodesInFileNamed?.(of.file.path, d.name) ?? context.getNodesInFile(of.file.path).filter((n) => n.name === d.name);
  let node: Node | null = null;
  for (const n of named) {
    if (!kinds.has(n.kind) || n.startLine > line || n.endLine < line) continue;
    if (!node || n.startLine > node.startLine) node = n;
  }
  a.nodes.set(of, node);
  return node;
}
const TYPE_KINDS: ReadonlySet<Node['kind']> = new Set<Node['kind']>(['class', 'enum', 'interface', 'trait', 'struct']);
const FUNCTION_KINDS: ReadonlySet<Node['kind']> = new Set<Node['kind']>(['function', 'method']);
const VALUE_KINDS: ReadonlySet<Node['kind']> = new Set<Node['kind']>(['constant', 'variable']);

function lineAt(starts: Int32Array, offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
}

/** The code that a place is in, of a function, an initializer or an enum constant's arguments, and the name that has; null where that isn't told. */
export function dartBody(context: ResolutionContext, path: string, line: number, column: number): { from: number; name: string; text(): string } | null {
  const { project } = analysisOf(context);
  const file = project.file(path);
  const body = file && project.bodyAt(file, (file.lineStarts[line - 1] ?? 0) + Math.max(0, column));
  return body && { from: body.from, name: body.of?.n.name || body.cls?.d.name || '', text: () => context.readFile(path)?.slice(body.from, body.to) ?? '' };
}

/** The call a reference was made of: by where its arguments start, or for a constructor's where it starts. */
function targetAt(a: Analysis, ref: UnresolvedRef, context: ResolutionContext): CallTarget | null {
  const file = a.project.file(ref.filePath);
  if (!file) return null;
  const offset = (file.lineStarts[ref.line - 1] ?? 0) + Math.max(0, ref.column);
  const body = a.project.bodyAt(file, offset);
  if (!body) return null;
  const read = readBody(a, body, context);
  return read.calls.get(offset) ?? read.made.get(offset) ?? null;
}

export function isDartCall(ref: Pick<UnresolvedRef, 'referenceKind'> & { language?: Language }): boolean {
  return ref.language === 'dart' && (ref.referenceKind === 'calls' || ref.referenceKind === 'instantiates');
}

/**
 * Where a Dart call goes: the function's node, or the class's for its unnamed
 * constructor; null for a call that leaves the project or goes through a
 * value; undefined where the types don't say.
 */
export function resolveDartCall(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null | undefined {
  if (!isDartCall(ref)) return undefined;
  const a = analysisOf(context);
  const target = targetAt(a, ref, context);
  if (!target || target.to === undefined) return undefined;
  if (target.to === 'none') return null;
  const node = nodeOf(a, target.to, context);
  if (!node) return undefined;
  return {
    original: ref,
    targetNodeId: node.id,
    confidence: target.sure ? 0.95 : 0.7,
    resolvedBy: target.how === 'method' ? 'instance-method'
      : target.how === 'path' ? 'qualified-name'
        : node.filePath === ref.filePath ? 'exact-match' : 'import',
    ...readFrom(target),
  };
}

/** What a sync goes by: it reads the call again when one of these files changes. */
function readFrom(target: CallTarget | null): Pick<ResolvedRef, 'metadata'> {
  return target?.from ? { metadata: { typeFrom: [...target.from].sort() } } : {};
}

/** What a function found by its name is worth where the receiver's type was looked for and not found. */
const GUESSED = 0.5;
/** What every value has: no reason to take the one class of the project that words it itself. */
const OF_OBJECT: ReadonlySet<string> = new Set(['toString', 'noSuchMethod', 'hashCode', 'runtimeType']);

/** The answer of the rules that go by names, with no more trust than a receiver of unknown type allows. */
export function doubtDartGuess(guess: ResolvedRef | null, context: ResolutionContext): ResolvedRef | null {
  if (!guess || guess.confidence <= GUESSED || !isDartCall(guess.original)) return guess;
  const target = targetAt(analysisOf(context), guess.original, context);
  if (target && target.how !== 'method' && target.to !== undefined) return guess;
  if (target?.cascade || (target?.how === 'method' && OF_OBJECT.has(target.name))) return null;
  return !target || target.how === 'method' ? { ...guess, confidence: GUESSED, ...readFrom(target) } : guess;
}

/** Whether linking the call that `e` was made of would make `e` again. */
export function dartLinkStands(e: Edge & { sourceFilePath: string; sourceLanguage: Language }, context: ResolutionContext): boolean {
  const ref = resurrectRefFromDroppedEdge(e) as UnresolvedRef | null;
  if (!ref || !isDartCall(ref)) return false;
  const now = resolveDartCall(ref, context);
  if (now === null) return false;
  const { confidence, resolvedBy, typeFrom } = e.metadata ?? {};
  // A link by name stays while nothing more is told; its names are looked after as any other's.
  const same = now ? now.targetNodeId === e.target && now.confidence === confidence && now.resolvedBy === resolvedBy : confidence === GUESSED;
  const from = now ? now.metadata : readFrom(targetAt(analysisOf(context), ref, context)).metadata;
  return same && String(from?.typeFrom) === String(typeFrom);
}
