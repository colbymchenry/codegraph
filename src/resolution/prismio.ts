/**
 * Prismio name resolution.
 *
 * The generic matcher ranks same-named symbols by how close their paths are.
 * Prismio says more than that: a function without `public` or `internal` is its
 * file's own, imports name the modules a file sees, and a method belongs to the
 * type its `impl` names. These rules decide a reference here, and what they
 * cannot decide stays unresolved.
 */

import * as path from 'path';
import { Node } from '../types';
import { ResolvedRef, ResolutionContext, UnresolvedRef } from './types';

/**
 * Method names the standard library puts on its own types. With the receiver's
 * type unknown, one of these reaches a project's method only when the project
 * file is in scope: `items.push(x)` is far more often a `Vec` than the one
 * `push` a project happens to declare.
 */
const STD_METHOD_NAMES = new Set([
  'push', 'pop', 'get', 'set', 'len', 'clone', 'concat', 'equals', 'toString', 'contains', 'insert',
  'remove', 'add', 'clear', 'isEmpty', 'slice', 'substring', 'charAt', 'indexOf', 'split', 'join',
  'trim', 'startsWith', 'endsWith', 'replace', 'sort', 'map', 'filter', 'count', 'next', 'reset',
  'create', 'new', 'iter', 'keys', 'values', 'extend', 'append', 'find', 'at', 'first', 'last',
]);

/**
 * A name declared this often says nothing about a receiver of unknown type, and
 * reading every declaration for every call would cost the file's size squared.
 */
const AMBIGUOUS_NAMESAKES = 200;

/**
 * Methods the compiler builds into `Vec` and arrays. On a receiver of unknown
 * type these reach only the file's own declaration: the one `push` a standard
 * library type declares would otherwise take every `Vec.push` in a project.
 */
const VEC_METHOD_NAMES = new Set(['push', 'pop', 'get', 'set', 'len', 'clear', 'insert', 'remove', 'clone']);

const TYPE_KINDS: ReadonlySet<string> = new Set(['struct', 'enum', 'trait', 'type_alias']);

interface Scope {
  /** Files the file imports itself. */
  direct: Set<string>;
  /** Those and everything they import. */
  reach: Set<string>;
  /** Qualifier written in the file (`io`, `std.io`) → the files it names. */
  qualifiers: Map<string, string[]>;
}

interface Imports { files: string[]; qualifiers: [string, string[]][] }

interface Memo {
  scopes: Map<string, Scope>;
  imports: Map<string, Imports>;
  importNodes: Map<string, Node[]> | null;
  directories: Map<string, string[]> | null;
  /** Name → the Prismio symbols called that, read once however often it is referred to. */
  named: Map<string, Node[]>;
}

let memos = new WeakMap<ResolutionContext, Memo>();

/** Forget what was read from the project: a sync changes imports and files. */
export function clearPrismioMemos(): void {
  memos = new WeakMap();
}

function memoFor(context: ResolutionContext): Memo {
  let memo = memos.get(context);
  if (!memo) memos.set(context, (memo = { scopes: new Map(), imports: new Map(), importNodes: null, directories: null, named: new Map() }));
  return memo;
}

/**
 * The files a module path names, from `fromFile`. The compiler reads a path
 * from the directory of the program's entry file (and `ums` / `lsp` from that
 * directory's parent), so the entry's directory is one of the importing file's
 * ancestors: the nearest ancestor holding the module wins. A path may name a
 * file, a directory (every module in it), or a declaration inside a module.
 */
export function resolvePrismioModule(module: string, fromFile: string, context: ResolutionContext): string[] {
  const parts = module.split('.');
  const bases: string[] = [];
  for (let dir = path.posix.dirname(fromFile.replace(/\\/g, '/')); dir !== '.' && dir !== '/'; dir = path.posix.dirname(dir)) {
    bases.push(`${dir}/`);
  }
  bases.push('');
  // A project's entry may sit in `src/` while the importer is a test beside it.
  bases.push('src/');

  const memo = memoFor(context);
  if (!memo.directories) {
    memo.directories = new Map();
    for (const file of context.getAllFiles()) {
      if (!file.endsWith('.psm')) continue;
      const dir = path.posix.dirname(file);
      const list = memo.directories.get(dir);
      if (list) list.push(file);
      else memo.directories.set(dir, [file]);
    }
  }

  const asModule = (segments: string[]): string[] => {
    const rel = segments.join('/');
    for (const base of bases) {
      if (context.fileExists(`${base}${rel}.psm`)) return [`${base}${rel}.psm`];
      const members = memo.directories!.get(`${base}${rel}`);
      if (members) return members;
    }
    return [];
  };

  const whole = asModule(parts);
  if (whole.length > 0 || parts.length < 2) return whole;
  return asModule(parts.slice(0, -1));
}

function importsOf(file: string, context: ResolutionContext): Imports {
  const memo = memoFor(context);
  let found = memo.imports.get(file);
  if (!found) memo.imports.set(file, (found = readImports(file, context)));
  return found;
}

function readImports(file: string, context: ResolutionContext): Imports {
  const files: string[] = [];
  const qualifiers: [string, string[]][] = [];
  const memo = memoFor(context);
  if (!memo.importNodes) {
    memo.importNodes = new Map();
    for (const node of context.getNodesByKind('import')) {
      if (node.language !== 'prismio') continue;
      const list = memo.importNodes.get(node.filePath);
      if (list) list.push(node);
      else memo.importNodes.set(node.filePath, [node]);
    }
  }
  for (const node of memo.importNodes.get(file) ?? []) {
    const targets = resolvePrismioModule(node.name, file, context).filter((f) => f !== file);
    if (targets.length === 0) continue;
    files.push(...targets);
    qualifiers.push([node.name, targets]);
    const alias = node.signature?.match(/ as (\w+)$/)?.[1];
    if (alias) qualifiers.push([alias, targets]);
  }
  return { files, qualifiers };
}

function scopeOf(file: string, context: ResolutionContext): Scope {
  const memo = memoFor(context);
  const hit = memo.scopes.get(file);
  if (hit) return hit;
  const own = importsOf(file, context);
  const reach = new Set(own.files);
  // A Set iterates what is added to it while it is walked.
  for (const next of reach) {
    for (const found of importsOf(next, context).files) reach.add(found);
  }
  const scope = { direct: new Set(own.files), reach, qualifiers: new Map(own.qualifiers) };
  memo.scopes.set(file, scope);
  return scope;
}

/** 0: the file's own, 1: imported, 2: reached through imports, 3: elsewhere. */
function distance(node: Node, file: string, scope: Scope): number {
  if (node.filePath === file) return 0;
  if (scope.direct.has(node.filePath)) return 1;
  return scope.reach.has(node.filePath) ? 2 : 3;
}

function ownerOf(node: Node): string {
  const cut = node.qualifiedName.lastIndexOf('::');
  return cut < 0 ? '' : node.qualifiedName.slice(0, cut);
}

/** The type of a function's first parameter: `f(x: Vec<T>)` may be written `x.f()`. */
function receiverType(node: Node): string | undefined {
  return node.signature?.match(/\bfn\s+\w+\s*(?:<.*?>)?\s*\(\s*(?:(?:inout|sink|unique)\s+)*\w+\s*:\s*(?:(?:inout|sink|borrow|mut|dyn)\s+)*(\w+)/)?.[1];
}

/** The comma-separated items of the bracket opening at `text[open]`, or null when unclosed. */
function listItems(text: string, open: number): string[] | null {
  const items: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"' || c === "'") {
      for (i++; i < text.length && text[i] !== c && text[i] !== '\n'; i++) if (text[i] === '\\') i++;
    } else if (c === '(' || c === '[' || c === '{' || c === '<' && /[\w>]/.test(text[i - 1] ?? '')) {
      depth++;
    } else if (c === ')' || c === ']' || c === '}' || c === '>' && depth > 1 && text[i - 1] !== '-' && text[i - 1] !== '=') {
      if (--depth === 0) {
        if (text.slice(start, i).trim()) items.push(text.slice(start, i).trim());
        return items;
      }
    } else if (c === ',' && depth === 1) {
      items.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  return null;
}

/** The arguments written at the call, read from a few lines at most. */
function argumentsAt(ref: UnresolvedRef, context: ResolutionContext): string[] | null {
  const lines = context.getFileLines?.(ref.filePath);
  if (!lines) return null;
  // Bounded: a generated file may put everything on one line.
  const text = lines.slice(ref.line - 1, ref.line + 7).join('\n').slice(ref.column, ref.column + 2000);
  const open = text.indexOf('(');
  return open < 0 ? null : listItems(text, open);
}

/** `Vec<X>`, `[X; 4]` → `X`: what indexing a value of this type gives. */
function elementOf(type: string): string | undefined {
  return type.match(/^(?:Vec<|\[)\s*(\w+)/)?.[1];
}

const typeAfterColon = (text: string) =>
  text.match(/:\s*(?:(?:inout|sink|borrow|mut|dyn)\s+)*([^=]+?)\s*(?:=.*)?$/s)?.[1];

/**
 * The type of an argument written as a parameter of the caller, or a field or
 * element reached from one (`scope.bundles[0]`), as the declarations state it.
 */
function argumentType(arg: string, ref: UnresolvedRef, context: ResolutionContext): string | undefined {
  const match = arg.match(/^([a-z_]\w*)((?:\.\w+)*)(\[[^\]]*\])?$/);
  const caller = context.getNodeById?.(ref.fromNodeId);
  if (!match || !caller) return undefined;
  const [, base, path_, index] = match;
  let type: string | undefined;
  if (base === 'self') type = ownerOf(caller) || undefined;
  else {
    const open = caller.signature?.indexOf('(') ?? -1;
    const params = open < 0 ? null : listItems(caller.signature!, open);
    const own = params?.find((p) => new RegExp(`(?:^|\\s)${base}\\s*:`).test(p));
    type = own ? typeAfterColon(own) : undefined;
  }
  for (const field of path_!.split('.').slice(1)) {
    const owner: string | undefined = type?.match(/^\w+/)?.[0];
    const step = owner
      ? context.getNodesByQualifiedName(`${owner}::${field}`).find((n) => n.language === 'prismio' && n.kind === 'field')
      : undefined;
    type = step?.signature ? typeAfterColon(step.signature) : undefined;
  }
  if (type && index) return elementOf(type);
  return type?.match(/^\w+/)?.[0];
}

/**
 * Of several overloads, those the call's arguments fit: by their count, then a
 * plain parameter type over a generic one (`println(String)` over
 * `println<T: Display>(T)`), then the type a literal argument has. An argument
 * nothing says the type of is taken for a `String`, the commonest overload.
 */
function fitting(overloads: Node[], ref: UnresolvedRef, context: ResolutionContext): Node[] {
  const args = argumentsAt(ref, context);
  if (!args) return overloads;
  const methodForm = ref.referenceName.includes('.');
  const byCount = overloads.filter((n) => {
    const open = n.signature?.indexOf('(') ?? -1;
    const params = open < 0 ? null : listItems(n.signature!, open);
    if (!params) return false;
    const hasSelf = /^(?:(?:inout|sink|borrow|mut)\s+)*self\b/.test(params[0] ?? '');
    // `x.f(a)` leaves the receiver out; `Type.f(x, a)` and `f(x, a)` write it.
    const written = params.length - (methodForm && (hasSelf || n.kind === 'function') ? 1 : 0);
    const required = written - params.filter((p) => p.includes('=')).length;
    return args.length >= required && args.length <= written;
  });
  let pool = byCount.length > 0 ? byCount : overloads;
  if (!methodForm && args.length > 0) {
    const first = argumentType(args[0]!, ref, context);
    const same = first ? pool.filter((n) => receiverType(n) === first) : [];
    if (same.length > 0) pool = same;
  }
  const plain = pool.filter((n) => !/\bfn\s+\w+\s*</.test(n.signature ?? ''));
  const typed = plain.length > 0 ? plain : pool;
  const last = args[args.length - 1] ?? '';
  const literal = /^-?\d+\.\d/.test(last) ? 'Float' : /^-?\d/.test(last) ? 'Int' : /^'/.test(last) ? 'Char' : 'String';
  const takes = typed.filter((n) => new RegExp(`:\\s*(?:(?:inout|sink|borrow|mut)\\s+)*${literal}\\s*\\)`).test(n.signature ?? ''));
  return takes.length > 0 ? takes : typed;
}

export function matchPrismioRef(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  const file = ref.filePath;
  const scope = scopeOf(file, context);
  const caller = context.getNodeById?.(ref.fromNodeId)?.qualifiedName ?? '';
  // A function written inside another is called from inside that one only.
  const nestedElsewhere = (n: Node) =>
    n.kind === 'function' && ownerOf(n) !== '' &&
    (n.filePath !== file || (caller !== ownerOf(n) && !caller.startsWith(`${ownerOf(n)}::`)));
  const visible = (n: Node) =>
    n.language === 'prismio' && (n.visibility !== 'private' || n.filePath === file) && !nestedElsewhere(n);
  const everyNamed = (name: string): Node[] => {
    const memo = memoFor(context);
    let all = memo.named.get(name);
    if (!all) memo.named.set(name, (all = context.getNodesByName(name).filter((n) => n.language === 'prismio')));
    return all;
  };
  const named = (name: string) => everyNamed(name).filter(visible);

  const done = (target: Node, confidence: number): ResolvedRef => ({
    original: ref,
    targetNodeId: target.id,
    confidence,
    resolvedBy: distance(target, file, scope) === 0 ? 'exact-match' : 'import',
  });

  /**
   * The nearest candidate. Several at one distance are overloads or builds for
   * different targets; a candidate no import reaches must be the only one.
   */
  const nearest = (candidates: Node[]): ResolvedRef | null => {
    if (candidates.length === 0) return null;
    let best = 4;
    let found: Node[] = [];
    for (const candidate of candidates) {
      const d = distance(candidate, file, scope);
      if (d > best) continue;
      if (d < best) found = [];
      best = d;
      found.push(candidate);
    }
    if (best === 3 && found.length > 1) return null;
    if (found.length > 1 && ref.referenceKind === 'calls') found = fitting(found, ref, context);
    found.sort((a, b) => a.filePath.localeCompare(b.filePath) || a.startLine - b.startLine);
    return done(found[0]!, best === 3 ? 0.6 : 0.9);
  };

  const name = ref.referenceName;
  // A function handed on as a value: the file's own, or one an import reaches.
  if (ref.referenceKind === 'function_ref') {
    return nearest(named(name).filter((n) => n.kind === 'function' && distance(n, file, scope) < 3));
  }
  if (ref.referenceKind !== 'calls') {
    return nearest(named(name).filter((n) => TYPE_KINDS.has(n.kind)));
  }

  const dot = name.lastIndexOf('.');
  if (dot < 0) {
    // The file's own function comes first, and is found without reading every namesake.
    const local = context.getNodesInFileNamed?.(file, name)?.filter((n) => visible(n) && n.kind === 'function');
    if (local && local.length > 0) {
      // The one written closest to the call shadows the others.
      const inner = Math.max(...local.map((n) => ownerOf(n).length));
      // `tr(bundle, key)` inside `tr(scope, key)` names an imported overload.
      const args = argumentsAt(ref, context);
      const first = args?.[0] ? argumentType(args[0], ref, context) : undefined;
      if (first && local.every((n) => receiverType(n) !== undefined && receiverType(n) !== first)) {
        const other = named(name).filter(
          (n) => n.kind === 'function' && receiverType(n) === first && distance(n, file, scope) < 3
        );
        if (other.length > 0) return nearest(other);
      }
      return nearest(local.filter((n) => ownerOf(n).length === inner));
    }
    const same = named(name);
    const functions = same.filter((n) => n.kind === 'function');
    // A method is a function whose first parameter is the receiver, so `f(x)` may name one.
    return nearest(functions.length > 0 ? functions : same.filter((n) => n.kind === 'method' && distance(n, file, scope) < 3));
  }

  const member = name.slice(dot + 1);
  let receiver = name.slice(0, dot);

  // `io.println`, `std.io.println`: a function of the module the qualifier names.
  const module = scope.qualifiers.get(receiver);
  if (module) {
    return nearest(named(member).filter((n) => n.kind === 'function' && module.includes(n.filePath)));
  }

  const typeNamed = (type: string) => named(type).filter((n) => TYPE_KINDS.has(n.kind));

  // `Point.origin.shift`: follow what each step holds — a field's declared type,
  // or what a method of that name returns.
  const chain = receiver.split('.');
  // `make().run`: the receiver is what the function returns.
  const made = chain[0]!.endsWith('()') ? chain[0]!.slice(0, -2) : undefined;
  const returned = made ? nearest(named(made).filter((n) => n.kind === 'function')) : null;
  const head = made ? (returned && context.getNodeById?.(returned.targetNodeId)?.returnType) ?? chain[0]! : chain[0]!;
  if (/^[A-Z]/.test(head)) {
    let type: string | undefined = head;
    for (let i = 1; i < chain.length && type; i++) {
      const owner: string = type;
      const step = context.getNodesByQualifiedName(`${owner}::${chain[i]}`).find((n) => n.language === 'prismio');
      type = step?.kind === 'field'
        ? step.signature?.match(/:\s*(?:(?:inout|sink|borrow|mut|dyn)\s+)*([A-Z]\w*)/)?.[1]
        : step?.returnType;
    }
    if (type) receiver = type;
  }

  const callable = (n: Node) => n.kind === 'method' || n.kind === 'function' || n.kind === 'property';
  const typed = /^[A-Z]\w*$/.test(receiver);
  if (typed) {
    const own = context.getNodesByQualifiedName(`${receiver}::${member}`).filter((n) => visible(n) && callable(n));
    if (own.length > 0) return nearest(own);
  }
  if (everyNamed(member).length > AMBIGUOUS_NAMESAKES) return null;
  const same = named(member).filter(callable);
  if (typed) {
    const extensions = same.filter((n) => n.kind === 'function' && receiverType(n) === receiver);
    if (extensions.length > 0) return nearest(extensions);
    // A known type without the method, or a type the project does not declare.
    if (typeNamed(receiver).length === 0 || chain.length === 1) return null;
  }

  // The receiver's type is unknown: one type must be the only one offering this name.
  let candidates = same.filter((n) => n.kind !== 'function' || receiverType(n) !== undefined);
  const methods = candidates.filter((n) => n.kind !== 'function');
  if (methods.length > 0) candidates = methods;
  if (VEC_METHOD_NAMES.has(member)) candidates = candidates.filter((n) => n.filePath === file);
  const inScope = candidates.filter((n) => distance(n, file, scope) < 3);
  if (inScope.length > 0) candidates = inScope;
  else if (STD_METHOD_NAMES.has(member)) return null;
  if (new Set(candidates.map((n) => ownerOf(n) || receiverType(n))).size !== 1) return null;
  return nearest(candidates);
}
