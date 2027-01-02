/**
 * The function a Rust call reaches, by the types of the values in the function
 * it is written in (./infer.ts), read from the project's own declarations
 * (./project.ts) and std's (./std-library.ts).
 *
 * The answer is one of three: a function of the project; none, where the call
 * is to another crate's function or to a local; or not told, which leaves the
 * call to the strategies that go by names.
 */
import type { Node } from '../../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from '../types';
import { RUST_EXPRESSION_MACROS } from '../../extraction/languages/rust-macro-calls';
import { Inference, type CallTarget } from './infer';
import { RustProject, type Body, type Fn, type RustFile } from './project';
import { parseRustBody, parseRustValue, type Item } from './syntax';
import { RustTypes } from './types';

/** What was read of a body: its calls, and the places in it that may hold a macro's own syntax. */
type Read = Pick<Inference, 'calls' | 'opaque'>;

interface Analysis {
  project: RustProject;
  types: RustTypes;
  /** The calls of the bodies read last, which references ask about file by file. */
  bodies: Map<Body, Read>;
  /** Likewise outside any body, by file. */
  opaque: Map<RustFile, Array<[number, number]>>;
  nodes: Map<Fn['n'], Node | null>;
}

const ANALYSES = new WeakMap<ResolutionContext, Analysis>();
const KEPT_BODIES = 4000;

/** Forget what was read of a project: its files may have changed. */
export function clearRustCalls(context: ResolutionContext): void {
  ANALYSES.delete(context);
}

function analysisOf(context: ResolutionContext): Analysis {
  let a = ANALYSES.get(context);
  if (!a) {
    const project = new RustProject(context);
    a = { project, types: new RustTypes(project), bodies: new Map(), opaque: new Map(), nodes: new Map() };
    ANALYSES.set(context, a);
  }
  return a;
}

function readBody(a: Analysis, file: RustFile, body: Body, context: ResolutionContext): Read {
  const hit = a.bodies.get(body);
  if (hit) return hit;
  let read: Read = { calls: new Map(), opaque: [] };
  const src = context.readFile(file.path);
  const tree = src === null ? null : body.fn ? parseRustBody(src, [body.from, body.to]) : parseRustValue(src, [body.from, body.to]);
  if (tree) {
    const inference = new Inference(a.types, body, file.blocks, src!);
    try {
      inference.run(tree);
      read = { calls: inference.calls, opaque: inference.opaque };
    } catch (e) {
      if (!(e instanceof RangeError)) throw e; // nested past the stack: nothing is told of it
    }
  }
  if (a.bodies.size >= KEPT_BODIES) a.bodies.delete(a.bodies.keys().next().value!);
  a.bodies.set(body, read);
  return read;
}

/** The arguments of the macros a file calls where items go. */
function opaqueOf(a: Analysis, file: RustFile): Array<[number, number]> {
  let out = a.opaque.get(file);
  if (!out) {
    const found: Array<[number, number]> = [];
    const go = (items: readonly Item[]): void => {
      for (const it of items) {
        if (it.k === 'invoke' && !RUST_EXPRESSION_MACROS.has(it.name)) found.push(it.args);
        else if (it.k === 'mod' || it.k === 'impl' || it.k === 'trait') go(it.items ?? []);
      }
    };
    go(file.syntax.items);
    a.opaque.set(file, (out = found));
  }
  return out;
}

const within = (ranges: ReadonlyArray<readonly [number, number]>, at: number): boolean => ranges.some(([from, to]) => from <= at && at < to);

/** A place where a macro has a syntax of its own: what looks like a call there is none. */
const NO_CALL: CallTarget = { name: '', fn: null, sure: true, how: 'name' };

/** The graph's node for a function. */
function nodeOf(a: Analysis, fn: Fn, context: ResolutionContext): Node | null {
  const hit = a.nodes.get(fn.n);
  if (hit !== undefined) return hit;
  if (fn.n.at < 0) return null;
  const file = a.project.files.get(fn.file)!;
  const line = lineAt(file.syntax.lineStarts, fn.n.at);
  const named = context.getNodesInFileNamed?.(fn.file, fn.n.name) ?? context.getNodesInFile(fn.file).filter((n) => n.name === fn.n.name);
  const node = named.find((n) => (n.kind === 'function' || n.kind === 'method') && n.startLine === line) ?? null;
  a.nodes.set(fn.n, node);
  return node;
}

function lineAt(starts: Int32Array, offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
}

/** The call a reference was made of: by where it starts, its name, and how far along its chain it is. */
function targetAt(a: Analysis, ref: UnresolvedRef, context: ResolutionContext): CallTarget | null {
  const file = a.project.files.get(ref.filePath);
  if (!file) return null;
  const offset = (file.syntax.lineStarts[ref.line - 1] ?? 0) + Math.max(0, ref.column);
  const body = a.project.bodyAt(file, offset);
  if (!body) return within(opaqueOf(a, file), offset) ? NO_CALL : null;
  const name = /([A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)$/.exec(ref.referenceName)?.[1];
  const read = readBody(a, file, body, context);
  const here = read.calls.get(offset)?.filter((c) => c.name === name);
  if (!here || here.length === 0) return within(read.opaque, offset) ? NO_CALL : null;
  if (here.length === 1) return here[0]!;
  // `b.field(x).field(y)`: one place, one name, and as many links before it as the reference kept.
  const dot = ref.referenceName.lastIndexOf('.');
  if (dot < 0) return here.find((c) => c.fn) ?? here[here.length - 1]!;
  const before = ref.referenceName.slice(0, dot).split('.').filter((l) => l === `${name}()` || l.endsWith(`::${name}()`)).length;
  return here[before] ?? null;
}

/**
 * Where a Rust call goes: the function's node; null for a call that leaves the
 * project or goes through a local; undefined where the types don't say.
 * Likewise a function named by its path and passed on (`map(Graph::counts)`).
 */
export function resolveRustCall(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null | undefined {
  const value = ref.referenceKind === 'function_ref';
  if (ref.language !== 'rust' || !(ref.referenceKind === 'calls' || (value && ref.referenceName.includes('::')))) return undefined;
  const a = analysisOf(context);
  const target = targetAt(a, ref, context);
  if (!target || target.fn === undefined) return undefined;
  if (target.fn === null) return null;
  const node = nodeOf(a, target.fn, context);
  // One that a macro words, or another language's: known, and not in the graph.
  if (!node) return null;
  return {
    original: ref,
    targetNodeId: node.id,
    confidence: target.sure ? 0.95 : 0.7,
    resolvedBy: value ? 'function-ref'
      : target.how === 'method' ? 'instance-method'
        : target.how === 'path' ? 'qualified-name'
          // A bare name reaches another file by a `use` alone.
          : node.filePath === ref.filePath ? 'exact-match' : 'import',
  };
}

/** What a method found by its name is worth where the receiver's type was looked for and not found. */
const GUESSED = 0.5;

/** The answer of the rules that go by names, with no more trust than a receiver of unknown type allows. */
export function doubtRustGuess(guess: ResolvedRef | null, context: ResolutionContext): ResolvedRef | null {
  if (!guess || guess.confidence <= GUESSED || guess.original.language !== 'rust' || guess.original.referenceKind !== 'calls') return guess;
  return targetAt(analysisOf(context), guess.original, context)?.how === 'method' ? { ...guess, confidence: GUESSED } : guess;
}
