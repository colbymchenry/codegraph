/**
 * Both extractors record `super().run()`, with or without arguments, as the name
 * `super().run`, which no other strategy reads. A call through `super()` runs
 * the first class after the caller's in its method resolution order that defines
 * the name, so that's the answer: read from the class's own bases, and never by
 * name, because a base from outside the project has no node and a project method
 * of that name is not what runs. `class Site(models.Model)`'s `super().save()`
 * stays unlinked, and is no call to whichever `save` the project has.
 *
 * Such a base stays in the order, since it may define the name itself: in
 * `class C(models.Model, Local)`, `super().save()` runs `Model.save`, not
 * `Local.save`, while `class C(Local, models.Model)` reaches `Local.save` first.
 *
 * The order is that of the class the call is written in. On an instance of a
 * subclass with several bases, `super()` can run a sibling instead: in `Left.run`,
 * on a `Both(Left, Right)`, it's `Right.run`. What a `Left` runs is still the
 * edge here, since the call really does that, and the sibling goes unlinked.
 */
import * as path from 'path';
import type { Node } from '../types';
import { importsBoundTo } from './import-lookup';
import { PYTHON_STDLIB_MODULES } from './import-resolver';
import { pythonClassAssigns, pythonClassRebinds, pythonReceiverBinding, pythonStarImportReaches, pythonStarImports } from './name-matcher';
import { nodesAroundLine, nodesNamed } from './nodes-around';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';

const SUPER_CALL = /^super\(\)\.([A-Za-z_]\w*)$/;
/** How many lines the arguments of one `super(…)` are read over. */
const MOST_ARGUMENT_LINES = 40;
/** Bases with no method of their own for a project's `super()` to reach, by the path each is imported by. */
const EMPTY_BASES = new Set([
  'object', 'builtins.object', 'abc.ABC',
  'typing.Generic', 'typing.Protocol', 'typing_extensions.Generic', 'typing_extensions.Protocol',
]);
/** The modules whose `super` is Python's own: `from builtins import super`, as code that also runs on Python 2 writes it. */
const SUPER_SOURCES = new Set(['builtins', 'future.builtins']);
/** What `Generic` and `Protocol` do define: for these names each is a base like any from outside. */
const TYPING_HOOKS = new Set(['__init_subclass__', '__class_getitem__']);

/** A place in a linearization: a project class, or a base with no node, which could define anything. */
interface Entry {
  id: string;
  cls: Node | null;
  /** For a base with no node: whether it may itself extend a class of the project, as a plugin's can and Python's own can't. */
  mayExtend?: boolean;
}

/**
 * A base as the class header writes it: where it starts, its dotted name (null
 * for `*bases`), and whether that name is all of it, but for a subscript:
 * `Row`, `Row[int]`, and not `namedtuple('Row', 'a')`.
 */
interface WrittenBase {
  line: number;
  column: number;
  name: string | null;
  plain: boolean;
}

/** What each class of one walk came to: a hierarchy reaches the same class along many paths. */
interface Seen {
  orders: Map<string, Entry[] | null>;
  /** By class, its bases as listed. */
  bases: Map<string, Entry[]>;
}

/** Whether a class from outside, by the paths it can be imported by, is a builtin or the standard library's. */
function isPythonsOwn(paths: string[]): boolean {
  return paths.length > 0 && paths.every((p) => /^\w+$/.test(p) || PYTHON_STDLIB_MODULES.has(p.split('.')[0]!));
}

/**
 * Whether `found` runs before every class from outside that comes after it in
 * the order. With `A(Root)`, `C(A, External)` is read as C, A, Root, External;
 * but if `External` extends `Root` too, Python puts it first, and what it
 * defines is what runs. That can't be where `found` has to come before it: as
 * a class does before its bases, and a base before the ones listed after it.
 */
function comesFirst(found: Entry, rest: Entry[], seen: Seen): boolean {
  const unknown = new Set(rest.filter((e) => e.mayExtend).map((e) => e.id));
  if (unknown.size === 0) return true;
  const after = new Map<string, string[]>();
  for (const [id, bases] of seen.bases) {
    let before = id;
    for (const base of bases) {
      const next = after.get(before);
      if (next) next.push(base.id);
      else after.set(before, [base.id]);
      before = base.id;
    }
  }
  const reached = new Set([found.id]);
  for (const id of reached) for (const next of after.get(id) ?? []) reached.add(next);
  return [...unknown].every((id) => reached.has(id));
}

/**
 * Whether a base with no node can be stepped over when looking for `method`:
 * every class it can be is one that defines nothing. Another package's `ABC`
 * may define anything.
 */
function definesNothing(paths: string[], method: string): boolean {
  return paths.length > 0 && paths.every((p) => EMPTY_BASES.has(p) && !(p.startsWith('typing') && TYPING_HOOKS.has(method)));
}

export function isPythonSuperCall(ref: UnresolvedRef): boolean {
  return ref.language === 'python' && ref.referenceKind === 'calls' && SUPER_CALL.test(ref.referenceName);
}

/** The bases a class header lists, in order, past any `metaclass=…`. Null when the header can't be read. */
function writtenBases(cls: Node, context: ResolutionContext): WrittenBase[] | null {
  const lines = context.getFileLines?.(cls.filePath) ?? context.readFile(cls.filePath)?.split(/\r?\n/) ?? [];
  const opening = new RegExp(`^\\s*class\\s+${cls.name}(?!\\w)`);
  let row = cls.startLine - 1;
  while (row < cls.endLine && row < lines.length && !opening.test(lines[row]!)) row++;
  const head = opening.exec(lines[row] ?? '');
  if (!head) return null;

  const bases: WrittenBase[] = [];
  let depth = 0;
  // Past any type parameters, `[T: dict[str, int]]`, which can hold brackets of their own.
  let listing = false;
  let expecting = true;
  for (let from = head[0].length; row < cls.endLine && row < lines.length; row++, from = 0) {
    const text = lines[row]!;
    for (let c = from; c < text.length; c++) {
      const ch = text[c]!;
      if (ch === '#') break;
      if (ch === '"' || ch === "'") {
        c = text.indexOf(ch, c + 1);
        if (c < 0) break;
      } else if (ch === '(' || ch === '[' || ch === '{') {
        depth++;
        if (depth === 1) {
          listing = ch === '(';
          continue;
        }
      } else if (ch === ')' || ch === ']' || ch === '}') {
        if (--depth === 0 && listing) return bases;
      } else if (ch === ':' && depth === 0) {
        return bases;
      } else if (ch === ',' && depth === 1) {
        expecting = true;
        continue;
      }
      if (expecting && listing && depth === 1 && !/\s/.test(ch)) {
        expecting = false;
        const rest = text.slice(c);
        const name = /^[\w.]+/.exec(rest)?.[0] ?? null;
        const plain = name !== null && /^\s*(?:[,)[#]|$)/.test(rest.slice(name.length));
        if (!/^\w+\s*=(?!=)/.test(rest)) bases.push({ line: row + 1, column: c, name, plain });
      }
    }
  }
  return null;
}

/**
 * Which class from outside a base is: the path it is imported by, or its name
 * where the file binds that nowhere and it can only be a builtin. More than one
 * for `from a import X` in a `try` and `from b import X` in its `except`, and
 * none when it can't be told.
 */
function outsidePaths(base: WrittenBase, cls: Node, context: ResolutionContext): string[] {
  if (base.name === null || !base.plain) return [];
  const dot = base.name.indexOf('.');
  const first = dot < 0 ? base.name : base.name.slice(0, dot);
  if (nodesNamed(context, cls.filePath, first).some((n) => n.name === first && n.kind !== 'import')) return [];
  const imports = importsBoundTo(context.getImportMappings(cls.filePath, 'python'), first);
  const paths = new Set(imports.map((imp) => {
    const from = imp.source.startsWith('.') ? `${path.posix.dirname(cls.filePath)}/${imp.source}` : imp.source;
    return (imp.isNamespace ? from : `${from}.${imp.exportedName}`) + base.name!.slice(first.length);
  }));
  if (paths.size > 0) return [...paths];
  return base.name !== 'object' && pythonStarImports(cls.filePath, context) ? [] : [base.name];
}

/**
 * Whether the class an `extends` edge names is one the file can mean: its own,
 * or one it imports. Some edges go by the name alone, so `Base` after
 * `Base = declarative_base()` can be recorded as another file's `class Base`.
 */
function isWithinReach(base: WrittenBase, target: Node, cls: Node, context: ResolutionContext): boolean {
  if (target.filePath === cls.filePath) return true;
  const first = base.name?.split('.')[0];
  if (!first) return false;
  const imports = context.getImportMappings(cls.filePath, 'python');
  if (importsBoundTo(imports, first).length > 0) return true;
  // `import a.b` binds `a`, and is kept under `b`.
  if (base.name !== first && imports.some((imp) => imp.isNamespace && imp.source.startsWith(`${first}.`))) return true;
  if (nodesNamed(context, cls.filePath, first).some((n) => n.kind !== 'import' && n.qualifiedName === first)) return false;
  return pythonStarImportReaches(first, target.filePath, cls.filePath, context);
}

/**
 * A class's bases in the order its header lists them. Each is matched to its
 * `extends` edge by where it's written, the one thing that tells apart two
 * bases imported as `First` and `Second` that are both named `Base`.
 */
function basesOf(cls: Node, method: string, context: ResolutionContext): Entry[] | null {
  const written = writtenBases(cls, context);
  if (!written) return null;
  const edges = context.getSuperclassEdges?.(cls.id) ?? [];
  const bases: Entry[] = [];
  written.forEach((base, i) => {
    const recorded = edges.find((e) => e.line === base.line && e.column === base.column)?.target;
    const target = recorded && isWithinReach(base, recorded, cls, context) ? recorded : undefined;
    if (target?.kind === 'class') bases.push({ id: target.id, cls: target });
    else {
      const paths = target ? [] : outsidePaths(base, cls, context);
      if (definesNothing(paths, method)) return;
      // Two classes naming the same outside class share it, and Python puts it
      // after both. One that can't be told is like no other.
      bases.push({ id: `?${paths.length === 1 ? paths[0] : `${cls.id}?${i}`}`, cls: null, mayExtend: !isPythonsOwn(paths) });
    }
  });
  return bases;
}

/** C3, Python's linearization. Null for a hierarchy Python would refuse, or one that loops. */
function linearization(entry: Entry, method: string, context: ResolutionContext, seen: Seen): Entry[] | null {
  if (!entry.cls) return [entry];
  const known = seen.orders.get(entry.id);
  if (known !== undefined) return known;
  // What a class that comes back to itself finds.
  seen.orders.set(entry.id, null);
  const order = linearized(entry, entry.cls, method, context, seen);
  seen.orders.set(entry.id, order);
  return order;
}

function linearized(entry: Entry, cls: Node, method: string, context: ResolutionContext, seen: Seen): Entry[] | null {
  const bases = basesOf(cls, method, context);
  if (!bases) return null;
  seen.bases.set(entry.id, bases);
  const parents = bases.map((base) => linearization(base, method, context, seen));
  if (parents.some((p) => p === null)) return null;

  const order = [entry];
  const pending = [...(parents as Entry[][]).map((p) => [...p]), [...bases]].filter((p) => p.length > 0);
  while (pending.length > 0) {
    const next = pending.map((p) => p[0]!).find((head) => !pending.some((p) => p.slice(1).some((n) => n.id === head.id)));
    if (!next) return null;
    order.push(next);
    for (const p of pending) if (p[0]!.id === next.id) p.shift();
    for (let i = pending.length - 1; i >= 0; i--) if (pending[i]!.length === 0) pending.splice(i, 1);
  }
  return order;
}

/** The innermost class around a line of a file. */
function classAround(ref: UnresolvedRef, context: ResolutionContext): Node | null {
  let found: Node | null = null;
  for (const n of nodesAroundLine(context, ref.filePath, ref.line)) {
    if (n.kind === 'class' && n.startLine <= ref.line && n.endLine >= ref.line && (!found || n.startLine > found.startLine)) found = n;
  }
  return found;
}

/**
 * What a `super(…)` starting at the ref is given, up to its closing bracket on
 * whichever line that is, without comments. Null when it can't be read.
 */
function superArguments(ref: UnresolvedRef, context: ResolutionContext): string | null {
  const lines = context.getFileLines?.(ref.filePath) ?? context.readFile(ref.filePath)?.split(/\r?\n/) ?? [];
  let text = '';
  let depth = 0;
  for (let row = ref.line - 1; row < Math.min(lines.length, ref.line - 1 + MOST_ARGUMENT_LINES); row++) {
    const line = lines[row]!;
    let from = 0;
    if (row === ref.line - 1) {
      // From the ref's own column: a line can hold another `super` in the other form.
      const open = /\bsuper\s*\(/g;
      open.lastIndex = Math.max(0, ref.column);
      if (!open.exec(line)) return null;
      from = open.lastIndex;
      depth = 1;
    }
    for (let c = from; c < line.length; c++) {
      const ch = line[c]!;
      if (ch === '#') break;
      if (ch === '"' || ch === "'") return null;
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if ((ch === ')' || ch === ']' || ch === '}') && --depth === 0) return text.trim();
      text += ch;
    }
    text += ' ';
  }
  return null;
}

/**
 * Whether `super` is something else where the call is: a parameter or a local
 * of a function around it, or what the module itself defines or imports.
 */
function superIsRebound(ref: UnresolvedRef, context: ResolutionContext): boolean {
  if (pythonReceiverBinding('super', ref, context) !== 'module') return true;
  if (nodesNamed(context, ref.filePath, 'super').some((n) => n.kind !== 'import' && n.qualifiedName === 'super')) return true;
  return importsBoundTo(context.getImportMappings(ref.filePath, 'python'), 'super').some((imp) => !SUPER_SOURCES.has(imp.source));
}

/** Whether a call's `super(…)` starts from the class it is written in: `super()`, or that class named first. */
function startsFrom(cls: Node, ref: UnresolvedRef, context: ResolutionContext): boolean {
  const given = superArguments(ref, context);
  if (given === null) return false;
  if (given === '') return true;
  // `super(Other, self)` starts past a class that isn't the caller's, and
  // `super(type(self), self)` past whichever one the instance is of.
  const named = /^(?:\w+\s*\.\s*)*(\w+)\s*,/.exec(given)?.[1];
  return named === cls.name || named === '__class__';
}

export function matchPythonSuperCall(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  const name = SUPER_CALL.exec(ref.referenceName)?.[1];
  const cls = name ? classAround(ref, context) : null;
  if (!name || !cls) return null;
  if (superIsRebound(ref, context) || !startsFrom(cls, ref, context)) return null;

  const seen: Seen = { orders: new Map(), bases: new Map() };
  const order = linearization({ id: cls.id, cls }, name, context, seen) ?? [];
  for (let at = 1; at < order.length; at++) {
    const entry = order[at]!;
    if (!entry.cls) return null;
    const base = entry.cls;
    // The last `def` of a name in a class body is the one the name holds, below any `@overload` stubs.
    const defined = nodesNamed(context, base.filePath, name)
      .filter((n) => n.kind === 'method' && n.name === name && n.qualifiedName === `${base.qualifiedName}::${name}`)
      .sort((a, b) => b.startLine - a.startLine)[0];
    // Below it, `run = helper` takes the name from the def.
    if (defined && (pythonClassRebinds(base, defined, context) || !comesFirst(entry, order.slice(at + 1), seen))) return null;
    if (defined) return { original: ref, targetNodeId: defined.id, confidence: 0.95, resolvedBy: 'instance-method' };
    // `run = helper` in its body is what runs, and what that is can't be told.
    if (pythonClassAssigns(base, name, context)) return null;
  }
  return null;
}
