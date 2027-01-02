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
import { Inference, type CallTarget } from './infer';
import { RustProject, RustSyntax, type Body, type Fn, type RustFile } from './project';
import { parseRustBody, parseRustFile, parseRustValue, type Item } from './syntax';
import { RustTypes } from './types';

/** What was read of a body: its calls, and the places in it that may hold a macro's own syntax. */
type Read = Pick<Inference, 'calls' | 'opaque'>;

interface Analysis {
  project: RustProject;
  types: RustTypes;
  /** The calls of the bodies read last, which references ask about file by file. */
  bodies: Map<Body, Read>;
  nodes: Map<Fn['n'], Node | null>;
}

const ANALYSES = new WeakMap<ResolutionContext, Analysis>();
const KEPT_BODIES = 500;

/** The files as they were read last, for the next time a part of them has changed. */
const SYNTAX = new WeakMap<ResolutionContext, RustSyntax>();

/** Forget what was read of a project: its files may have changed. */
export function clearRustCalls(context: ResolutionContext): void {
  ANALYSES.delete(context);
}

function analysisOf(context: ResolutionContext): Analysis {
  let a = ANALYSES.get(context);
  if (!a) {
    let syntax = SYNTAX.get(context);
    if (!syntax) SYNTAX.set(context, syntax = new RustSyntax());
    const project = new RustProject(context, syntax);
    a = { project, types: new RustTypes(project), bodies: new Map(), nodes: new Map() };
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
  const named = (name: string): readonly Node[] => context.getNodesInFileNamed?.(fn.file, name) ?? context.getNodesInFile(fn.file).filter((n) => n.name === name);
  const node = [fn.n.name, `r#${fn.n.name}`].flatMap(named).find((n) => (n.kind === 'function' || n.kind === 'method') && n.startLine === line) ?? null;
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
  if (!body) return null;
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
    ...readFrom(target, ref),
  };
}

/** What a sync goes by: it reads the call again when a declaration in one of these files changes. */
function readFrom(target: CallTarget, ref: UnresolvedRef): Pick<ResolvedRef, 'metadata'> {
  const typeFrom = [...target.from ?? []].filter((file) => file !== ref.filePath).sort();
  return typeFrom.length > 0 ? { metadata: { typeFrom } } : {};
}

/** A comment; or a string or a character, which may hold what looks like one. */
const COMMENT = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\.|[^'\\])'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;

/**
 * What a file declares, as written but for comments and what its functions do:
 * the types other files read from it. In parts, one or two for each item and
 * with the impl, trait or module it is in, so that one put between others
 * leaves those as they were. Null for a file that isn't there.
 */
export function rustDeclarations(filePath: string, context: ResolutionContext): string[] | null {
  const src = context.readFile(filePath);
  if (src === null) return null;
  const out: string[] = [];
  let at = 0;
  const part = (to: number, around: string): void => {
    const text = src.slice(at, to).replace(COMMENT, (c) => (c.startsWith('/') ? '' : c)).replace(/^[\s}]+/, '').trim();
    if (text !== '') out.push(`${around}{${text}`);
    at = Math.max(at, to);
  };
  const go = (items: readonly Item[], around: string): void => {
    for (const it of items) {
      if (it.at < at) continue;
      part(it.at, around);
      if (it.k === 'fn' && it.body) { part(it.body[0], around); at = it.body[1]; }
      else if ((it.k === 'mod' || it.k === 'impl' || it.k === 'trait') && it.items) {
        const inner = `${around}{${src.slice(it.at, src.indexOf('{', it.at))}`;
        go(it.items, inner);
      }
    }
  };
  go(parseRustFile(src).items, '');
  part(src.length, '');
  return out;
}

/** What a method found by its name is worth where the receiver's type was looked for and not found. */
const GUESSED = 0.5;

/** The answer of the rules that go by names, with no more trust than a receiver of unknown type allows. */
export function doubtRustGuess(guess: ResolvedRef | null, context: ResolutionContext): ResolvedRef | null {
  if (!guess || guess.confidence <= GUESSED || guess.original.language !== 'rust' || guess.original.referenceKind !== 'calls') return guess;
  const target = targetAt(analysisOf(context), guess.original, context);
  return target?.how === 'method' ? { ...guess, confidence: GUESSED, ...readFrom(target, guess.original) } : guess;
}
