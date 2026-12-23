/**
 * The route from a resolution function to its port in the native kernel
 * (codegraph-kernel/src/resolve; docs/design/kernel-resolution.md).
 *
 * A ported function is wrapped where it is defined:
 *
 *   export const matchJsSuperCall = routed('matchJsSuperCall', gate, matchJsSuperCallReference, undefined);
 *
 * The TypeScript function stays the reference (the definition of correct)
 * and the fallback. `routed` answers a call from the kernel when the loaded
 * binary lists the name (`contractInfo().resolve`) and the switches allow it,
 * and from the reference otherwise:
 *
 * - unset, empty or `0` (or `CODEGRAPH_KERNEL=0`): the reference, always. The
 *   route is opt-in: a function called once per reference crosses into the
 *   kernel on every call, so until a whole language resolves in the kernel the
 *   crossings cost more than the port returns (the rule is never slower than
 *   the release; docs/design/kernel-resolution.md).
 * - `1` or `on`: the kernel; a call the kernel cannot answer exactly (a value it
 *   cannot hold, a callback that threw: a *defer*) or that fails (a panic)
 *   is answered by the reference.
 * - `check`: both, for every call; the answers are compared field by field,
 *   and the first difference throws `KernelResolveDifference` with the
 *   function's name and the reference. The reference's answer is returned.
 * - any other value: the reference, with one warning per process.
 *
 * The gate is the cheap test that keeps a reference from crossing at all: it
 * must be exactly the reference function's own first refusals, so that a
 * reference it keeps back is answered `notMine` without either engine. Check
 * mode proves it: it runs the reference on every reference the gate keeps
 * back and requires `notMine`.
 *
 * The kernel reads the graph through the context the reference would read
 * (the view `resolveOne` chose), by calling back into it (`host`). What it was
 * told it keeps for one resolver (a *session*), never past the resolver's
 * epoch (moved wherever the resolver's caches could start answering
 * differently), the supertype members never past its generation, and the
 * answers of one context object (a *view*) never for another. A context no
 * resolver made (a test's own object) has nothing kept.
 */
import { threadId, isMainThread } from 'worker_threads';
import * as fs from 'fs';
import type { Node } from '../types';
import { EDGE_KINDS, NODE_KINDS } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';
import { getKernel, kernelResolveHelperNames, kernelResolveIdAfterSwitches, type KernelModule } from '../extraction/kernel/loader';
import {
  NONE,
  RESOLVED_BY,
  RESOLVE_HELPER_BASE,
  RESOLVE_ITER_END,
  RESOLVE_ITER_NEXT,
  RESOLVE_MEMBERS,
  RNODE,
  RNODE_FLAG,
  RNODE_HEADER,
  RNODE_ROW,
  RNODE_VERSION,
} from '../extraction/kernel/layout';
import { logWarn } from '../errors';

export type RouteMode = 'off' | 'on' | 'check';

let warnedUnknownRouteSwitch = false;

/**
 * The route's mode as the environment says it now. Opt-in: unset or empty is
 * off, as are `0` and `CODEGRAPH_KERNEL=0`; `1` or `on` is the kernel; `check`
 * compares. Any other value is off, with one warning per process.
 */
export function resolveRouteMode(): RouteMode {
  if (process.env.CODEGRAPH_KERNEL === '0') return 'off';
  const v = process.env.CODEGRAPH_KERNEL_RESOLVE;
  if (v === undefined || v === '' || v === '0') return 'off';
  if (v === '1' || v === 'on') return 'on';
  if (v === 'check') return 'check';
  if (!warnedUnknownRouteSwitch) {
    warnedUnknownRouteSwitch = true;
    logWarn(`CODEGRAPH_KERNEL_RESOLVE=${v} is not a route switch (use 1, on, check or 0); the reference answers`);
  }
  return 'off';
}

/** The mode for the duration of a `withRouteMode` call (one resolveOne), or null: read per call. */
let scopedMode: RouteMode | null = null;

/**
 * Run `fn` with the route's switches read once, for every routed call it makes
 * (the resolver wraps each `resolveOne` in it: an environment read costs about
 * 165 ns, and a reference passes several routed functions). A routed function
 * called outside one reads the switches itself, so a test that flips them
 * between direct calls sees each flip.
 */
export function withRouteMode<T>(fn: () => T): T {
  const saved = scopedMode;
  scopedMode = resolveRouteMode();
  try {
    return fn();
  } finally {
    scopedMode = saved;
  }
}

// ---------------------------------------------------------------------------
// Sessions, epochs, generations, views
// ---------------------------------------------------------------------------

/**
 * What the kernel keeps for one resolver: its id, epoch and generation, and
 * the reference handed over last. The id is the kernel's (`resolveNewId`,
 * unique in the process), given at the session's first run: the kernel's
 * state belongs to the thread and outlives any one instance of this module.
 */
export interface KernelSession {
  /** 0 until the session first runs in the kernel. */
  id: number;
  /** Whether the kernel keeps answers for it (a resolver's) or answers by callbacks alone. */
  readonly keeps: boolean;
  epoch: number;
  generation: number;
  begun: Begun | null;
  /** Ended (`endKernelSession`): it runs no more in the kernel. */
  ended: boolean;
}

/** The reference a session handed over, as it was then (a field changed since is a new hand-over). */
interface Begun {
  ref: UnresolvedRef;
  fromNodeId: unknown;
  referenceName: unknown;
  referenceKind: unknown;
  line: unknown;
  column: unknown;
  filePath: unknown;
  language: unknown;
  candidates: unknown;
  rowId: unknown;
  nameTail: unknown;
  /** Whether the kernel holds it exactly; when not, the reference answers. */
  fit: boolean;
  /** The kernel's serial of the hand-over, which every run names. */
  serial: number;
}

/** Contexts no resolver made, in this instance of the module: answered by callbacks alone, nothing kept. */
const ANONYMOUS: KernelSession = { id: 0, keeps: false, epoch: 0, generation: 0, begun: null, ended: false };
const sessionOfContext = new WeakMap<object, KernelSession>();
const sessionEnded = new FinalizationRegistry<KernelSession>((session) => {
  try {
    if (session.id !== 0 && !session.ended) getKernel()?.resolveEndSession?.(session.id);
  } catch {
    // The kernel's state for it goes with the thread.
  }
});

/**
 * A session for one resolver (`owner`). The resolver ends it when it is done
 * (`endKernelSession`); if it never does, its state in the kernel goes when the
 * garbage collector collects the owner.
 */
export function createKernelSession(owner: object): KernelSession {
  const session: KernelSession = { id: 0, keeps: true, epoch: 0, generation: 0, begun: null, ended: false };
  sessionEnded.register(owner, session, session);
  return session;
}

/** The resolver is done: the kernel frees what it kept for it now. */
export function endKernelSession(session: KernelSession | undefined): void {
  if (!session || session.ended) return;
  session.ended = true;
  sessionEnded.unregister(session);
  if (session.id !== 0) {
    try {
      getKernel()?.resolveEndSession?.(session.id);
    } catch {
      // As above.
    }
  }
}

/** Say that `context` (the resolver's own, or a view of it) reads for `session`. */
export function bindKernelContext(context: ResolutionContext, session: KernelSession): void {
  sessionOfContext.set(context, session);
}

/** Tell the kernel the session's epoch and generation now, so it frees what they end at once. */
function pushEpoch(session: KernelSession): void {
  if (session.id === 0 || session.ended) return;
  try {
    getKernel()?.resolveSessionEpoch?.(session.id, session.epoch, session.generation);
  } catch {
    // The next run moves it.
  }
}

/** Every answer the kernel kept for the session goes: the resolver's caches may answer differently now. */
export function advanceKernelEpoch(session: KernelSession | undefined): void {
  if (!session) return;
  session.epoch = (session.epoch + 1) >>> 0;
  pushEpoch(session);
}

/** The supertype answers the kernel kept for the session go: resolved edges may have grown. */
export function advanceKernelGeneration(session: KernelSession | undefined): void {
  if (!session) return;
  session.generation = (session.generation + 1) >>> 0;
  pushEpoch(session);
}

/** An id from the kernel, unique in the process. */
function newId(kernel: KernelModule): number {
  return kernel.resolveNewId!();
}

const viewIds = new WeakMap<object, number>();
function viewOf(kernel: KernelModule, context: object): number {
  let id = viewIds.get(context);
  if (id === undefined) {
    id = newId(kernel);
    viewIds.set(context, id);
  }
  return id;
}

/**
 * The id a context's text members are kept under: one per set of the
 * functions that answer them (`readFile`, `getFileLines`, `fileContains`). A
 * view the resolver makes spreads its base, so it shares its base's functions
 * and its file text is kept once, whatever the view; a context that answers
 * text its own way (`diskContext`) gets an id of its own.
 *
 * Weak by construction: the id hangs off the three function objects through
 * three nested WeakMaps (one stand-in object for a member a context lacks),
 * so an entry goes with the functions, which go with their resolver's
 * context. Every resolver's `createContext` makes new closures, and a server
 * that syncs makes a resolver per synthesis refresh: nothing of them stays.
 */
const textViews = new WeakMap<object, number>();
const textViewByFunctions = new WeakMap<object, WeakMap<object, WeakMap<object, number>>>();
/** Stands for a text member a context does not have. */
const NO_MEMBER = Object.freeze({});
function textViewOf(kernel: KernelModule, context: object): number {
  const hit = textViews.get(context);
  if (hit !== undefined) return hit;
  const c = context as Record<string, unknown>;
  const key = (f: unknown): object => (typeof f === 'function' ? f : NO_MEMBER);
  let byLines = textViewByFunctions.get(key(c.readFile));
  if (!byLines) textViewByFunctions.set(key(c.readFile), (byLines = new WeakMap()));
  let byContains = byLines.get(key(c.getFileLines));
  if (!byContains) byLines.set(key(c.getFileLines), (byContains = new WeakMap()));
  let id = byContains.get(key(c.fileContains));
  if (id === undefined) {
    id = newId(kernel);
    byContains.set(key(c.fileContains), id);
  }
  textViews.set(context, id);
  return id;
}

/** Which members a context has: bit i for `RESOLVE_MEMBERS[i]`. Kept for a resolver's contexts, read afresh for others. */
const presences = new WeakMap<object, number>();
/**
 * Contexts whose `resolveModuleFile` member is `resolveImportPath` on the
 * context itself (a resolver's own context, `markKernelModuleFileSelf`): a
 * ported caller may run the port in its place (bit 48 of the presence,
 * `MODULE_FILE_SELF_BIT` in js_context.rs).
 */
const moduleFileSelf = new WeakSet<object>();
const MODULE_FILE_SELF = 2 ** 48;
function presenceOf(context: object, keep: boolean): number {
  const hit = keep ? presences.get(context) : undefined;
  if (hit !== undefined) return hit;
  let bits = 0;
  const c = context as Record<string, unknown>;
  for (let i = 0; i < RESOLVE_MEMBERS.length; i++) if (typeof c[RESOLVE_MEMBERS[i]!] === 'function') bits += 2 ** i;
  if (moduleFileSelf.has(context)) bits += MODULE_FILE_SELF;
  if (keep) presences.set(context, bits);
  return bits;
}

/** Say that `context.resolveModuleFile(s, f, l)` is `resolveImportPath(s, f, l, context)` (the resolver's own context). */
export function markKernelModuleFileSelf(context: ResolutionContext): void {
  moduleFileSelf.add(context);
  presences.delete(context);
}

// ---------------------------------------------------------------------------
// Node lists (codegraph-kernel/src/resolve/node.rs)
// ---------------------------------------------------------------------------

const NODE_KIND_INDEX = new Map<string, number>(NODE_KINDS.map((k, i) => [k, i]));
const VISIBILITY_CODE = new Map<unknown, number>([[undefined, 0], ['public', 1], ['private', 2], ['protected', 3], ['internal', 4], [null, 5]]);

/** A string the kernel holds exactly: no lone surrogate. */
function wellFormed(s: string): boolean {
  const f = (s as { isWellFormed?: () => boolean }).isWellFormed;
  return typeof f === 'function' ? f.call(s) : !/\p{Surrogate}/u.test(s);
}

/** The encoded list of an array, and its handle, kept while the array lives (cached arrays are read-only). */
const encodedLists = new WeakMap<object, Buffer>();
/** A handle to the array a node of the kernel came from, so the very object can be handed back (`rememberNode`). */
const handles = new Map<number, WeakRef<readonly Node[]>>();
const handleGone = new FinalizationRegistry<number>((h) => handles.delete(h));
/** A lone node's one-element list (getNodeById), by the node. */
const singles = new WeakMap<object, readonly Node[]>();

let scratch = Buffer.allocUnsafe(1 << 16);

function encodeNodeList(nodes: readonly Node[]): Buffer {
  const hit = encodedLists.get(nodes);
  if (hit) return hit;
  // From the kernel, like session and view ids: unique in the process, so a
  // port may key a memo by a list's handle whatever instance of this module encoded it.
  const handle = getKernel()!.resolveNewId!();
  handles.set(handle, new WeakRef(nodes));
  handleGone.register(nodes, handle);
  const buf = writeNodes(nodes, handle);
  encodedLists.set(nodes, buf);
  return buf;
}

function encodeNode(node: Node): Buffer {
  let list = singles.get(node);
  if (!list) {
    list = [node];
    singles.set(node, list);
  }
  return encodeNodeList(list);
}

const len = (s: unknown): number => (typeof s === 'string' ? s.length : 0);

/** The packed list (node.rs's layout): what the kernel decodes, byte for byte. */
export function writeNodes(nodes: readonly Node[], handle: number): Buffer {
  const rowsEnd = RNODE_HEADER + nodes.length * RNODE_ROW;
  // The JSON of each node's object members, made once: its UTF-8 length is bounded by three bytes a unit.
  const extras = nodes.map((n) => (n.objectMembers === undefined ? undefined : JSON.stringify({ objectMembers: n.objectMembers })));
  let max = rowsEnd;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    const d = n.decorators;
    const t = n.typeParameters;
    max += 3 * (len(n.name) + len(n.qualifiedName) + len(n.id) + len(n.docstring) + len(n.signature) + len(n.returnType) +
      len(n.filePath) + len(n.language) + (Array.isArray(d) ? d.reduce((a: number, s) => a + len(s) + 1, 0) : 0) +
      (Array.isArray(t) ? t.reduce((a: number, s) => a + len(s) + 1, 0) : 0) + len(extras[i]));
  }
  if (scratch.length < max) scratch = Buffer.allocUnsafe(Math.max(max, scratch.length * 2));
  const b = scratch;
  b.fill(0, 0, rowsEnd);
  b.writeUInt32LE(RNODE_VERSION, 0);
  b.writeUInt32LE(nodes.length, 4);
  b.writeUInt32LE(handle, 8);
  b.writeUInt32LE(rowsEnd, 12);
  let arena = rowsEnd;
  let bad = false;
  const put = (at: number, s: unknown, optional: boolean): void => {
    if (s === undefined && optional) {
      b.writeUInt32LE(NONE, at);
      b.writeUInt32LE(0, at + 4);
      return;
    }
    if (typeof s !== 'string' || !wellFormed(s)) {
      bad = true;
      s = '';
    }
    const n = b.write(s as string, arena, 'utf8');
    // The bound above makes room for every string; a short write would shift every later one.
    if (n !== Buffer.byteLength(s as string, 'utf8')) throw new Error('a node list larger than its bound');
    b.writeUInt32LE(arena - rowsEnd, at);
    b.writeUInt32LE(n, at + 4);
    arena += n;
  };
  const putList = (at: number, list: unknown, emptyFlag: number): number => {
    if (list === undefined) {
      put(at, undefined, true);
      return 0;
    }
    if (!Array.isArray(list) || list.some((s) => typeof s !== 'string' || s.includes('\0'))) {
      bad = true;
      put(at, undefined, true);
      return 0;
    }
    if (list.length === 0) {
      put(at, undefined, true);
      return emptyFlag;
    }
    put(at, list.join('\0'), true);
    return 0;
  };
  const u32 = (at: number, v: unknown): void => {
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < NONE) b.writeUInt32LE(v, at);
    else bad = true;
  };
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    const row = RNODE_HEADER + i * RNODE_ROW;
    bad = false;
    const kind = NODE_KIND_INDEX.get(n.kind);
    if (kind === undefined) bad = true;
    b[row] = kind ?? 0;
    const vis = VISIBILITY_CODE.get(n.visibility);
    if (vis === undefined) bad = true;
    b[row + 1] = vis ?? 0;
    let flags = 0;
    const flag = (pair: number, v: unknown): void => {
      if (v === undefined) return;
      if (typeof v !== 'boolean') {
        bad = true;
        return;
      }
      flags |= 1 << (pair * 2);
      if (v) flags |= 1 << (pair * 2 + 1);
    };
    flag(0, n.isExported);
    flag(1, n.isAsync);
    flag(2, n.isStatic);
    flag(3, n.isAbstract);
    b.writeUInt16LE(flags, row + 2);
    u32(row + 4, n.startLine);
    u32(row + 8, n.endLine);
    u32(row + 12, n.startColumn);
    u32(row + 16, n.endColumn);
    put(row + 20, n.name, false);
    put(row + 28, n.qualifiedName, false);
    put(row + 36, n.id, false);
    put(row + 44, n.docstring, true);
    put(row + 52, n.signature, true);
    let rflags = putList(row + 60, n.decorators, RNODE_FLAG.decoratorsEmpty);
    rflags |= putList(row + 68, n.typeParameters, RNODE_FLAG.typeParametersEmpty);
    put(row + 76, n.returnType, true);
    put(row + 84, extras[i], true);
    put(row + RNODE.filePath, n.filePath, false);
    put(row + RNODE.language, n.language, false);
    if (n.updatedAt === undefined) rflags |= RNODE_FLAG.noUpdatedAt;
    else if (typeof n.updatedAt === 'number') b.writeDoubleLE(n.updatedAt, row + RNODE.updatedAt);
    else bad = true;
    if (bad) rflags |= RNODE_FLAG.unreadable;
    b[row + RNODE.flags] = rflags;
  }
  return Buffer.from(b.subarray(0, arena));
}

// ---------------------------------------------------------------------------
// The host: the kernel's callbacks into the context
// ---------------------------------------------------------------------------

/** An unported function a ported one calls, answered here (see `HELPERS` in context.rs). */
export type HostHelper = (arg: string | null, ref: UnresolvedRef, context: ResolutionContext, second: ResolutionContext) => unknown;
const hostHelpers = new Map<string, HostHelper>();

/** Register the TypeScript function the kernel's callback `name` answers with. */
export function registerHostHelper(name: string, helper: HostHelper): void {
  hostHelpers.set(name, helper);
}

// What Node's `path` reads of the process (jspath.rs), asked only by a call that needs it.
registerHostHelper('processCwd', () => process.cwd());
registerHostHelper('driveCwd', (device) => process.env[`=${device}`]);

/** Host helper calls made on this thread, by helper (the interim price of a port that calls unported functions). */
const helperCounts = new Map<string, number>();

/** The host helper calls of this thread since the last reset, by name. */
export function kernelHelperCounts(): Record<string, number> {
  return Object.fromEntries(helperCounts);
}

/**
 * The node a host helper's argument names (`{"$node":[handle,index],"id":…}`,
 * via_import.rs `node_arg`): the very object the route encoded, so a helper
 * reads the node the reference would hand it. A handle whose array is gone,
 * or an id that is not the node's, throws (the run defers).
 */
export function nodeOfHelperArg(v: unknown): Node {
  const o = v as { $node?: [number, number]; id?: string } | null;
  if (!o || !Array.isArray(o.$node)) throw new Error('a helper argument that names no node');
  const node = handles.get(o.$node[0])?.deref()?.[o.$node[1]];
  if (node && node.id === o.id) return node;
  // The array the node was read from is gone (a list the context made for one
  // call, `getExportedNodesInFile`'s filter or `getNodesInFileNamed`'s copy,
  // which the kernel keeps decoded for the epoch). The reference's own call
  // hands on an element of such a fresh list too, so no helper can rest on
  // the object's identity across calls: the context's row for the id is the
  // same node.
  const byId = typeof o.id === 'string' ? frame?.context.getNodeById?.(o.id) : undefined;
  if (!byId) throw new Error('a node the route no longer holds');
  helperCounts.set('(node read again by id)', (helperCounts.get('(node read again by id)') ?? 0) + 1);
  return byId;
}

/** A helper's ResolvedRef for the run's reference, without `original` (null as null). */
export function helperResolved(r: ResolvedRef | null, ref: UnresolvedRef): string | null {
  if (r === null) return null;
  if (r.original !== ref) throw new Error('a helper answered for another reference');
  return resolvedJson(r);
}

interface Frame {
  context: ResolutionContext;
  ref: UnresolvedRef;
  /** The streams `iterateNodesByKind` opened in this run, made on the first. */
  iterators: Map<number, Iterator<Node>> | null;
  /** A second context the function was handed (`importBindingTail`'s `readContext`, in the rest of the import resolver), for the helpers that read through it. */
  second?: ResolutionContext;
}
let frame: Frame | null = null;
let nextIterator = 1;
const ITER_CHUNK = 256;

const counted = (list: readonly string[], sep: string): string => `${list.length}:${list.join(sep)}`;
const mapsAsPairs = (_key: string, value: unknown): unknown =>
  value instanceof Map ? { $map: [...value] } : value instanceof Set ? { $set: [...value] } : value;

/**
 * The module configuration (`getProjectAliases`, `getNearestAliases`,
 * `getWorkspacePackages`) as `<identity>\u0001<json>`: the reference compares
 * two alias maps by identity (`nearest !== rootMap`), so the port is told which
 * object each is. The identity is the kernel's id of the object, and its JSON
 * is written once per object (the loader never changes one it handed out).
 */
const configIds = new WeakMap<object, number>();
const configJson = new WeakMap<object, string>();
function identifiedJson(v: unknown): string | null | undefined {
  if (v === null) return null;
  if (typeof v !== 'object') return JSON.stringify(v, mapsAsPairs);
  let id = configIds.get(v);
  if (id === undefined) {
    id = getKernel()!.resolveNewId!();
    configIds.set(v, id);
  }
  let json = configJson.get(v);
  if (json === undefined) {
    json = JSON.stringify(v, mapsAsPairs);
    configJson.set(v, json);
  }
  return `${id}\u0001${json}`;
}

function stringOrNull(v: unknown): string | null {
  if (v === null || typeof v === 'string') return v;
  throw new Error('a member answered neither a string nor null');
}

function nodeOrNull(v: unknown): Buffer | null {
  if (v === null || v === undefined) return null;
  return encodeNode(v as Node);
}

/** Without `original`: the kernel takes the reference it gave. */
function resolvedJson(r: ResolvedRef | null): string | null {
  if (r === null) return null;
  const { original: _original, ...rest } = r;
  return JSON.stringify(rest);
}

function host(code: number, a: string | null, b: string | null, c: string | null): unknown {
  const f = frame!;
  const ctx = f.context as unknown as Record<string, (...args: unknown[]) => unknown>;
  const m = (name: string, ...args: unknown[]): unknown => ctx[name]!(...args);
  switch (code) {
    case 0: return encodeNodeList(m('getNodesInFile', a) as Node[]);
    case 1: return m('fileHasExportedNode', a);
    case 2: return encodeNodeList(m('getExportedNodesInFile', a) as Node[]);
    case 3: return encodeNodeList(m('getNodesInFileNamed', a, b) as Node[]);
    case 4: return encodeNodeList(m('getNodesByName', a) as Node[]);
    case 5: return m('isAbsentName', a);
    case 6: return encodeNodeList(m('getNodesByQualifiedName', a) as Node[]);
    case 7: return encodeNodeList(m('getNodesByKind', a) as Node[]);
    case 8: {
      const id = nextIterator++;
      f.iterators ??= new Map();
      f.iterators.set(id, (m('iterateNodesByKind', a) as Iterable<Node>)[Symbol.iterator]());
      return id;
    }
    case 9: return m('fileExists', a);
    case 10: return stringOrNull(m('readFile', a));
    case 11: m('noteModuleConfigFile', a); return undefined;
    case 12: return m('fileContains', a, b);
    case 13: return stringOrNull(m('scanFile', a));
    case 14: {
      const lines = m('getFileLines', a) as string[] | null | undefined;
      return lines === null || lines === undefined ? null : counted(lines, '\n');
    }
    case 15: return encodeNodeList(m('getMethodMatches', a, b, c) as Node[]);
    case 16: return m('getProjectRoot');
    case 17: return counted(m('getAllFiles') as string[], '\0');
    case 18: return encodeNodeList(m('getNodesByLowerName', a) as Node[]);
    case 19: return counted(m('getNodeNamesOfKinds', a, b === '' ? [] : b!.split('\0')) as string[], '\0');
    case 20: return counted(m('getNodeNamesOfLanguageKinds', a, b === '' ? [] : b!.split('\0')) as string[], '\0');
    case 21: {
      const node = handles.get(Number(a))?.deref()?.[Number(b)];
      if (!node) throw new Error('a node the route no longer holds');
      m('rememberNode', node);
      return undefined;
    }
    case 22: return JSON.stringify(m('getSupertypes', a, b));
    case 23: return encodeNodeList(m('getSupertypeNodes', a) as Node[]);
    case 24: return encodeNodeList(m('getSuperclassNodes', a) as Node[]);
    case 25: return nodeOrNull(m('getNodeById', a));
    case 26: return JSON.stringify(m('getImportMappings', a, b));
    // The run's own reference: the caller's object itself (identity-keyed memos, `original`).
    case 27: return resolvedJson(m('resolveImport', b === 'current' ? f.ref : JSON.parse(a!)) as ResolvedRef | null);
    case 28: return m('isOutOfRepoImport', a, b, c);
    case 29: return stringOrNull(m('resolveModuleFile', a, b, c));
    case 30: return m('isDeclaredPackage', a, b);
    case 31: return m('isIndexedFile', a);
    case 32: return identifiedJson(m('getProjectAliases'));
    case 33: return identifiedJson(m('getNearestAliases', a));
    case 34: return stringOrNull(m('getPhpWebRoot', a));
    case 35: return stringOrNull(m('getGoPackageDir', a, b ?? undefined));
    case 36: return identifiedJson(m('getWorkspacePackages'));
    case 37: return JSON.stringify(m('getReExports', a, b));
    case 38: return counted(m('listDirectories', a) as string[], '\0');
    case 39: return counted(m('getCppIncludeDirs') as string[], '\0');
    case 40: return JSON.stringify(m('getCargoCrates'), mapsAsPairs);
    case 41: return JSON.stringify(m('getCppIncludeNodes'));
    case RESOLVE_ITER_NEXT: {
      const id = Number(a);
      const it = f.iterators?.get(id);
      const chunk: Node[] = [];
      while (it && chunk.length < ITER_CHUNK) {
        const step = it.next();
        if (step.done) {
          f.iterators!.delete(id);
          break;
        }
        chunk.push(step.value);
      }
      // A handle of its own, so a node of the stream can be handed back too.
      return encodeNodeList(chunk);
    }
    case RESOLVE_ITER_END: {
      const id = Number(a);
      f.iterators?.get(id)?.return?.();
      f.iterators?.delete(id);
      return undefined;
    }
    default: {
      const name = kernelResolveHelperNames()[code - RESOLVE_HELPER_BASE];
      const helper = name === undefined ? undefined : hostHelpers.get(name);
      if (!helper) throw new Error(`no host function ${code}`);
      helperCounts.set(name!, (helperCounts.get(name!) ?? 0) + 1);
      return helper(a, f.ref, f.context, f.second ?? f.context);
    }
  }
}

// ---------------------------------------------------------------------------
// Handing over a reference, running, decoding
// ---------------------------------------------------------------------------

function sameAsBegun(begun: Begun, ref: UnresolvedRef): boolean {
  return begun.ref === ref && begun.fromNodeId === ref.fromNodeId && begun.referenceName === ref.referenceName &&
    begun.referenceKind === ref.referenceKind && begun.line === ref.line && begun.column === ref.column &&
    begun.filePath === ref.filePath && begun.language === ref.language && begun.candidates === ref.candidates &&
    begun.rowId === ref.rowId && begun.nameTail === ref.nameTail;
}

const fitString = (s: unknown): s is string => typeof s === 'string' && wellFormed(s);

/** Hand `ref` over to the session unless it is the one it holds; whether the kernel holds it exactly. */
function begin(kernel: KernelModule, session: KernelSession, ref: UnresolvedRef): boolean {
  if (session.begun && sameAsBegun(session.begun, ref)) return session.begun.fit;
  const candidates = ref.candidates;
  const fit = fitString(ref.fromNodeId) && fitString(ref.referenceName) && fitString(ref.referenceKind) &&
    typeof ref.line === 'number' && typeof ref.column === 'number' && fitString(ref.filePath) && fitString(ref.language) &&
    (candidates === undefined || (Array.isArray(candidates) && candidates.every(fitString))) &&
    (ref.rowId === undefined || typeof ref.rowId === 'number') && (ref.nameTail === undefined || fitString(ref.nameTail));
  const serial = fit
    ? kernel.resolveBegin!(session.id, ref.fromNodeId, ref.referenceName, ref.referenceKind, ref.line, ref.column, ref.filePath,
      ref.language, candidates, ref.rowId, ref.nameTail)
    : 0;
  session.begun = {
    ref, fromNodeId: ref.fromNodeId, referenceName: ref.referenceName, referenceKind: ref.referenceKind, line: ref.line,
    column: ref.column, filePath: ref.filePath, language: ref.language, candidates: ref.candidates, rowId: ref.rowId,
    nameTail: ref.nameTail, fit, serial,
  };
  return fit;
}

const NO_WRITES: [string, unknown][] = [];

/** An effect a port returned for the route to perform or compare: a member's index in `RESOLVE_MEMBERS` and its argument. */
type Effect = [number, string];
const NO_EFFECTS: Effect[] = [];
const NOTE_MODULE_CONFIG_FILE = RESOLVE_MEMBERS.indexOf('noteModuleConfigFile');
/** `rememberNode` as an effect (pascal-scope.ts): the node as `{"$node":[handle,index],"id":…}`. */
const REMEMBER_NODE = RESOLVE_MEMBERS.indexOf('rememberNode');

type KernelAnswer =
  | { kind: 'answer'; value: unknown; writes: [string, unknown][]; effects?: Effect[] }
  | { kind: 'defer'; reason: string }
  | { kind: 'failed'; error: unknown };

const EMPTY_CONTEXT = {} as ResolutionContext;

function runKernel(kernel: KernelModule, id: number, ref: UnresolvedRef, context: ResolutionContext | undefined): KernelAnswer {
  const ctx = context ?? EMPTY_CONTEXT;
  let session = sessionOfContext.get(ctx);
  // A context no resolver made, or one of a resolver that ended: answered by callbacks alone.
  if (!session || session.ended) session = ANONYMOUS;
  if (session.id === 0) {
    session.id = newId(kernel);
    // A resolver's caches may have moved before its first run: the kernel starts at its epoch.
  }
  if (!begin(kernel, session, ref)) return { kind: 'defer', reason: 'a reference the kernel cannot hold exactly' };
  const saved = frame;
  const here: Frame = { context: ctx, ref, iterators: null };
  frame = here;
  let buf: Buffer;
  try {
    const keeps = session.keeps;
    buf = kernel.resolveRun!(session.id, session.begun!.serial, keeps, viewOf(kernel, ctx), keeps ? textViewOf(kernel, ctx) : 0,
      session.epoch, session.generation, presenceOf(ctx, keeps), id, host);
  } catch (error) {
    return { kind: 'failed', error };
  } finally {
    frame = saved;
    if (here.iterators) for (const it of here.iterators.values()) it.return?.();
  }
  return decodeOutcome(buf, ref);
}

/** The reference `debugResolveMembers` runs for (lib.rs). */
export const PROBE_REFERENCE: Readonly<UnresolvedRef> = { fromNodeId: '', referenceName: '', referenceKind: 'calls', line: 1, column: 0, filePath: '', language: 'unknown' };

/**
 * Test support: members of `context` called by the kernel through the
 * callbacks, by name (`{ m, a }`), and the answers `JsContext` decoded, as
 * JSON (`{ v }`, or `{ absent: true }` for a member the context lacks).
 */
export function probeContextMembers(context: ResolutionContext, calls: { m: string; a?: string[] }[], ref?: UnresolvedRef): unknown[] {
  const kernel = getKernel();
  if (!kernel?.debugResolveMembers) throw new Error('no kernel with debugResolveMembers');
  const saved = frame;
  // The run's reference: the kernel's is `PROBE_REFERENCE`'s fields; `ref`, when given, is the caller's object of them.
  frame = { context, ref: ref ?? { ...PROBE_REFERENCE }, iterators: null };
  try {
    return JSON.parse(kernel.debugResolveMembers(presenceOf(context, false), JSON.stringify(calls), host)) as unknown[];
  } finally {
    frame = saved;
  }
}

/** The answer of an outcome record (outcome.rs), with `original` the caller's own reference object. */
const PLAIN: readonly unknown[] = [undefined, null, false, true];

export function decodeOutcome(buf: Buffer, ref: UnresolvedRef): KernelAnswer {
  // `undefined`, `null`, `false`, `true` with no write: the common record, five bytes.
  if (buf.length === 5 && buf[0]! < 4 && buf.readUInt32LE(1) === 0) return { kind: 'answer', value: PLAIN[buf[0]!], writes: NO_WRITES, effects: NO_EFFECTS };
  let at = 0;
  const u8 = (): number => buf[at++]!;
  const u32 = (): number => {
    const v = buf.readUInt32LE(at);
    at += 4;
    return v;
  };
  const str = (): string | undefined => {
    const n = u32();
    if (n === NONE) return undefined;
    const s = buf.toString('utf8', at, at + n);
    at += n;
    return s;
  };
  const metadata = (): Record<string, unknown> | undefined => {
    const n = u32();
    if (n === NONE) return undefined;
    const m: Record<string, unknown> = {};
    for (let i = 0; i < n; i++) {
      const key = str()!;
      const value = str();
      m[key] = value === undefined ? undefined : JSON.parse(value);
    }
    return m;
  };
  const tag = u8();
  let value: unknown;
  switch (tag) {
    case 0: value = undefined; break;
    case 1: value = null; break;
    case 2: value = false; break;
    case 3: value = true; break;
    case 5: return { kind: 'defer', reason: str() ?? '' };
    case 4: {
      const confidence = buf.readDoubleLE(at);
      at += 8;
      const resolvedBy = RESOLVED_BY[u8()]!;
      const edgeKind = u8();
      const byName = u8();
      u8();
      const targetNodeId = str()!;
      const r: ResolvedRef = { original: ref, targetNodeId, confidence, resolvedBy };
      if (edgeKind !== 0xff) r.edgeKind = EDGE_KINDS[edgeKind];
      const meta = metadata();
      if (meta !== undefined) r.metadata = meta;
      if (byName !== 0) r.byName = byName === 2;
      const also = u32();
      if (also !== NONE) {
        r.alsoTargets = [];
        for (let i = 0; i < also; i++) {
          const targetNodeId = str()!;
          const m = metadata();
          r.alsoTargets.push(m === undefined ? { targetNodeId } : { targetNodeId, metadata: m });
        }
      }
      value = r;
      break;
    }
    default:
      return { kind: 'failed', error: new Error(`an outcome record of tag ${tag}`) };
  }
  const writes: [string, unknown][] = [];
  const n = u32();
  for (let i = 0; i < n; i++) writes.push([str()!, JSON.parse(str()!)]);
  // The effects, after the writes, when the port returned any (lib.rs resolve_run).
  const effects: Effect[] = [];
  if (at < buf.length) {
    const e = u32();
    for (let i = 0; i < e; i++) {
      const member = u8();
      effects.push([member, str()!]);
    }
  }
  return { kind: 'answer', value, writes, effects };
}

/** Perform a port's effects on the context (the route is on). */
function performEffects(context: ResolutionContext | undefined, effects: readonly Effect[] | undefined): void {
  if (!context || !effects) return;
  for (const [member, arg] of effects) {
    if (member === NOTE_MODULE_CONFIG_FILE) context.noteModuleConfigFile?.(arg);
    else if (member === REMEMBER_NODE) {
      const node = nodeOfEffect(arg, context);
      if (node) context.rememberNode?.(node);
    } else throw new Error(`an effect of member ${member} the route does not perform`);
  }
}

/**
 * The node a `rememberNode` effect names: the very object the route encoded
 * (what the reference would have handed the resolver), else, when its array
 * is gone, the context's row of the id (the resolver's cache then already
 * holds an object of that id, and keeps it).
 */
function nodeOfEffect(arg: string, context: ResolutionContext): Node | null {
  const o = JSON.parse(arg) as { $node?: [number, number]; id?: string };
  const node = o.$node ? handles.get(o.$node[0])?.deref()?.[o.$node[1]] : undefined;
  if (node && node.id === o.id) return node;
  return typeof o.id === 'string' ? (context.getNodeById?.(o.id) ?? null) : null;
}

/** The id a `rememberNode` effect names. */
function idOfEffect(arg: string): string {
  return String((JSON.parse(arg) as { id?: string }).id);
}

/**
 * Check mode's comparison of `rememberNode` (shared by every form of the
 * route): the ids the reference handed the resolver, in order, against those
 * the kernel's run handed it through the host (none, for a port that returns
 * them as effects) followed by its `rememberNode` effects. Null when equal.
 */
function rememberedDifference(remembered: readonly string[], rememberedByHost: readonly string[], effects: readonly Effect[] | undefined): string | null {
  const kernelRemembered = [...rememberedByHost, ...(effects ?? []).filter(([m]) => m === REMEMBER_NODE).map(([, a]) => idOfEffect(a))];
  return remembered.join('\0') === kernelRemembered.join('\0') ? null : `the reference remembered ${show(remembered)}, the kernel ${show(kernelRemembered)}`;
}

/**
 * Run `fn` with `context.rememberNode` recording the id of each node it is
 * handed, in order: calling it still (`pass`, the reference's run) or not
 * (the kernel's run in check mode, whose effects are compared, never made a
 * second time). A context without the member runs `fn` as it is.
 */
function recordingRemembered<T>(context: ResolutionContext | undefined, into: string[], pass: boolean, fn: () => T): T {
  const c = context as unknown as Record<string, unknown> | undefined;
  const original = c?.rememberNode;
  if (!c || typeof original !== 'function') return fn();
  const own = Object.prototype.hasOwnProperty.call(c, 'rememberNode');
  c.rememberNode = (node: Node): unknown => {
    into.push(node.id);
    return pass ? (original as (n: Node) => unknown).call(c, node) : undefined;
  };
  try {
    return fn();
  } finally {
    if (own) c.rememberNode = original;
    else delete c.rememberNode;
  }
}

/**
 * Run `fn` with `context.noteModuleConfigFile` recording what it is called
 * with (and still calling it): the reference's effects, which check mode
 * compares with the port's. Null when the member cannot be replaced.
 */
function recordingEffects<T>(context: ResolutionContext | undefined, into: string[], fn: () => T): T {
  const c = context as unknown as Record<string, unknown> | undefined;
  const original = c?.noteModuleConfigFile;
  if (!c || typeof original !== 'function') return fn();
  const own = Object.prototype.hasOwnProperty.call(c, 'noteModuleConfigFile');
  c.noteModuleConfigFile = (path: string): unknown => {
    into.push(path);
    return (original as (p: string) => unknown).call(c, path);
  };
  if (c.noteModuleConfigFile === original) throw new Error('a context whose noteModuleConfigFile cannot be recorded');
  try {
    return fn();
  } finally {
    if (own) c.noteModuleConfigFile = original;
    else delete c.noteModuleConfigFile;
  }
}

// ---------------------------------------------------------------------------
// Counts
// ---------------------------------------------------------------------------

export interface RouteCounts {
  /** Every call of the wrapped function. */
  calls: number;
  /** Answered by the reference because the route is off, no binary answers it, or the binary lists it not. */
  reference: number;
  /** Kept back by the gate (answered `notMine`; in check mode the reference agreed). */
  gated: number;
  /** Answered by the kernel (in check mode: and the answers agreed). */
  answered: number;
  /** The kernel could not answer exactly; the reference did. */
  deferred: number;
  /** The kernel failed (a panic, a broken record); the reference answered (check mode throws). */
  failed: number;
  /** Check mode: answers that differed (each throws). */
  differences: number;
  /** Check mode: references the gate kept back that the reference answered (each throws). */
  gateViolations: number;
  /** Of the calls answered past the gate (by the kernel, or by the reference where it deferred): a result, `null`, `true`. */
  results: number;
  nulls: number;
  trues: number;
  /** A gate's results (`routedGate`): the very object it was handed, or another target (each a result too). */
  kept: number;
  retargeted: number;
}

const counts = new Map<string, RouteCounts>();
const zero = (): RouteCounts => ({ calls: 0, reference: 0, gated: 0, answered: 0, deferred: 0, failed: 0, differences: 0, gateViolations: 0, results: 0, nulls: 0, trues: 0, kept: 0, retargeted: 0 });
/** One counts object per name, kept for the thread's life (a reset zeroes it). */
function countsOf(name: string): RouteCounts {
  let c = counts.get(name);
  if (!c) {
    c = zero();
    counts.set(name, c);
  }
  return c;
}

/** The counts of every routed function on this thread since the last reset (a function not called since: absent). */
export function kernelRouteCounts(): Record<string, RouteCounts> {
  return Object.fromEntries([...counts].filter(([, v]) => v.calls > 0).map(([k, v]) => [k, { ...v }]));
}

export function resetKernelRouteCounts(): void {
  for (const c of counts.values()) Object.assign(c, zero());
  helperCounts.clear();
  deferrals.clear();
}

/**
 * With `CODEGRAPH_KERNEL_RESOLVE_STATS` set to a file, append this thread's
 * counts to it as one JSON line, and start counting again (scripts/resolve-parity.mjs
 * adds up every thread's lines). The main thread does it as the process exits;
 * a resolver worker as it closes.
 */
export function flushKernelRouteCounts(): void {
  const file = process.env.CODEGRAPH_KERNEL_RESOLVE_STATS;
  const now = kernelRouteCounts();
  if (!file || Object.keys(now).length === 0) return;
  try {
    // How often each branch of the seam gates answered (the kernel's count; absent on an older binary).
    let branches: unknown;
    try {
      const b = getKernel()?.debugResolveSeamBranches?.(true);
      branches = b === undefined ? undefined : JSON.parse(b);
    } catch {
      branches = undefined;
    }
    // The Pascal port's answers by branch too, counted in the kernel.
    try {
      const text = getKernel()?.debugResolvePascalBranches?.();
      if (text) branches = { ...((branches as Record<string, number> | undefined) ?? {}), ...JSON.parse(text) };
    } catch {
      // Nothing counted.
    }
    // The rest of the import resolver's answers by branch too (CODEGRAPH_KERNEL_RESOLVE_BRANCHES=1).
    const rest = restBranchCounts();
    if (Object.keys(rest).length > 0) branches = { ...((branches as Record<string, number> | undefined) ?? {}), ...rest };
    fs.appendFileSync(file, JSON.stringify({ pid: process.pid, thread: threadId, main: isMainThread, counts: now, helpers: kernelHelperCounts(), defers: kernelDeferralReasons(), branches }) + '\n');
  } catch {
    // A count that cannot be written is not a reason to fail an index.
  }
  resetKernelRouteCounts();
}
process.once('exit', flushKernelRouteCounts);
// With a counts file asked for, this thread counts the seam gates' branches too (off otherwise).
if (process.env.CODEGRAPH_KERNEL_RESOLVE_STATS) {
  try {
    getKernel()?.resolveSeamBranchCounting?.(true);
  } catch {
    // No kernel: nothing to count.
  }
}

// ---------------------------------------------------------------------------
// Check mode
// ---------------------------------------------------------------------------

/** A difference between the kernel and the reference, in check mode. */
export class KernelResolveDifference extends Error {
  constructor(readonly fn: string, readonly ref: UnresolvedRef, readonly why: string) {
    super(`kernel resolve check: ${fn} differs (${why}) for ${describeRef(ref)}`);
    this.name = 'KernelResolveDifference';
  }
}

function describeRef(ref: UnresolvedRef): string {
  return JSON.stringify({ referenceName: ref.referenceName, referenceKind: ref.referenceKind, filePath: ref.filePath, line: ref.line, column: ref.column, fromNodeId: ref.fromNodeId, language: ref.language });
}

function show(v: unknown): string {
  if (v === undefined) return 'undefined';
  try {
    return JSON.stringify(v, (k, x) => (k === 'original' ? '<ref>' : x));
  } catch {
    return String(v);
  }
}

/** Same value as JSON writes it and reads it back, keys in order; `undefined` only equal to itself. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b;
  return JSON.stringify(a) === JSON.stringify(b);
}

function sameMetadata(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && sameJson(a[k], b[k]));
}

const RESOLVED_KEYS = new Set(['original', 'targetNodeId', 'confidence', 'resolvedBy', 'edgeKind', 'metadata', 'byName', 'alsoTargets']);
const definedKeys = (o: object): string[] => Object.keys(o).filter((k) => (o as Record<string, unknown>)[k] !== undefined).sort();

/** Why the kernel's answer is not the reference's, or null when they agree field for field. */
export function outcomeDifference(want: unknown, got: unknown, ref: UnresolvedRef): string | null {
  if (want === undefined || want === null || typeof want === 'boolean' || typeof want !== 'object') {
    return Object.is(want, got) ? null : `reference ${show(want)}, kernel ${show(got)}`;
  }
  if (got === null || typeof got !== 'object') return `reference ${show(want)}, kernel ${show(got)}`;
  const w = want as ResolvedRef;
  const g = got as ResolvedRef;
  const wk = definedKeys(w);
  const unknown = wk.find((k) => !RESOLVED_KEYS.has(k));
  if (unknown) return `the reference's result has a field the record cannot carry: ${unknown}`;
  const gk = definedKeys(g);
  if (wk.join() !== gk.join()) return `fields ${wk.join()} against ${gk.join()}`;
  if (w.original !== ref) return 'the reference\'s result is not for the reference given';
  if (g.original !== ref) return 'the kernel\'s result is not for the reference given';
  if (w.targetNodeId !== g.targetNodeId) return `targetNodeId ${w.targetNodeId} against ${g.targetNodeId}`;
  if (!Object.is(w.confidence, g.confidence)) return `confidence ${w.confidence} against ${g.confidence}`;
  if (w.resolvedBy !== g.resolvedBy) return `resolvedBy ${w.resolvedBy} against ${g.resolvedBy}`;
  if (w.edgeKind !== g.edgeKind) return `edgeKind ${w.edgeKind} against ${g.edgeKind}`;
  if (w.byName !== g.byName) return `byName ${w.byName} against ${g.byName}`;
  if (!sameMetadata(w.metadata, g.metadata)) return `metadata ${show(w.metadata)} against ${show(g.metadata)}`;
  const wa = w.alsoTargets;
  const ga = g.alsoTargets;
  if ((wa === undefined) !== (ga === undefined)) return 'alsoTargets present on one side';
  if (wa && ga) {
    if (wa.length !== ga.length) return `alsoTargets ${wa.length} against ${ga.length}`;
    for (let i = 0; i < wa.length; i++) {
      if (wa[i]!.targetNodeId !== ga[i]!.targetNodeId || !sameMetadata(wa[i]!.metadata, ga[i]!.metadata)) return `alsoTargets[${i}]`;
    }
  }
  return null;
}

type RefState = Record<string, unknown>;
const snapshot = (ref: UnresolvedRef): RefState => ({ ...ref });
function restore(ref: UnresolvedRef, state: RefState): void {
  const r = ref as unknown as RefState;
  for (const k of Object.keys(r)) if (!(k in state)) delete r[k];
  Object.assign(r, state);
}
function sameState(a: RefState, b: RefState): boolean {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.join('\0') === kb.join('\0') && ka.every((k) => Object.is(a[k], b[k]) || sameJson(a[k], b[k]));
}

// ---------------------------------------------------------------------------
// routed
// ---------------------------------------------------------------------------

const warned = new Set<string>();

function tally<R>(c: RouteCounts, value: R): R {
  if (value === null) c.nulls++;
  else if (value === true) c.trues++;
  else if (typeof value === 'object') c.results++;
  return value;
}

/**
 * `reference`, answered by the kernel's port of it where the binary has one
 * (see the file comment). `gate(ref)` false: the reference function's own
 * first refusal applies, and the answer is `notMine` without a crossing.
 */
export function routed<R>(
  name: string,
  gate: (ref: UnresolvedRef) => boolean,
  reference: (ref: UnresolvedRef, context: ResolutionContext) => R,
  notMine: R,
): (ref: UnresolvedRef, context: ResolutionContext) => R {
  return route(name, gate, reference, notMine);
}

/** `routed` for a function of the reference alone (`isCppConstructorRef(ref)`): the kernel runs it on an empty context. */
export function routedOnReference<R>(
  name: string,
  gate: (ref: UnresolvedRef) => boolean,
  reference: (ref: UnresolvedRef) => R,
  notMine: R,
): (ref: UnresolvedRef) => R {
  const run = route<R>(name, gate, (ref) => reference(ref), notMine);
  return (ref) => run(ref, undefined);
}

function route<R>(
  name: string,
  gate: (ref: UnresolvedRef) => boolean,
  reference: (ref: UnresolvedRef, context: ResolutionContext) => R,
  notMine: R,
): (ref: UnresolvedRef, context: ResolutionContext | undefined) => R {
  const call = reference as (ref: UnresolvedRef, context: ResolutionContext | undefined) => R;
  const c = countsOf(name);
  return (ref: UnresolvedRef, context: ResolutionContext | undefined): R => {
    c.calls++;
    const mode = scopedMode ?? resolveRouteMode();
    const id = mode === 'off' ? undefined : kernelResolveIdAfterSwitches(name);
    const kernel = id === undefined ? null : getKernel();
    if (id === undefined || kernel === null) {
      c.reference++;
      return call(ref, context);
    }
    if (!gate(ref)) {
      c.gated++;
      if (mode !== 'check') return notMine;
      const want = call(ref, context);
      if (!Object.is(want, notMine)) {
        c.gateViolations++;
        throw new KernelResolveDifference(name, ref, `the gate kept back a reference the function answers ${show(want)}`);
      }
      return want;
    }
    if (mode === 'check') return tally(c, checked(name, c, kernel, id, ref, context, call));
    const got = runKernel(kernel, id, ref, context);
    if (got.kind === 'answer') {
      c.answered++;
      for (const [field, value] of got.writes) (ref as unknown as RefState)[field] = value;
      performEffects(context, got.effects);
      return tally(c, got.value as R);
    }
    if (got.kind === 'failed') {
      c.failed++;
      if (!warned.has(name)) {
        warned.add(name);
        logWarn(`native kernel failed in ${name}; the TypeScript reference answers instead`, { error: String(got.error) });
      }
    } else {
      c.deferred++;
      noteDeferral(name, got.reason);
    }
    // pascal-scope.ts: the reference answers this call, so it gets the view's history first.
    handOverPascal(name, context, true);
    return tally(c, call(ref, context));
  };
}

/** Why calls deferred on this thread, by function and reason (the stats line's `defers`). */
const deferrals = new Map<string, Map<string, number>>();
function noteDeferral(name: string, reason: string): void {
  let m = deferrals.get(name);
  if (!m) deferrals.set(name, (m = new Map()));
  if (m.size < 64 || m.has(reason)) m.set(reason, (m.get(reason) ?? 0) + 1);
}

/** The reasons calls deferred on this thread since the last reset, by function. */
export function kernelDeferralReasons(): Record<string, Record<string, number>> {
  return Object.fromEntries([...deferrals].map(([k, v]) => [k, Object.fromEntries(v)]));
}

/**
 * Both engines for one call. Each sees the reference as it was before the
 * call (what the reference function writes to it is put back before the
 * kernel runs, and compared with what the kernel says it writes); the
 * reference's answer and writes are the ones that stand. An effect outside
 * the reference object and the result happens once, the reference's: a port
 * returns such an effect as data in its record and the wrapper performs it,
 * so in check mode it is compared, not performed (docs/design/kernel-resolution.md).
 */
function checked<R>(
  name: string,
  c: RouteCounts,
  kernel: KernelModule,
  id: number,
  ref: UnresolvedRef,
  context: ResolutionContext | undefined,
  reference: (ref: UnresolvedRef, context: ResolutionContext | undefined) => R,
): R {
  const before = snapshot(ref);
  const noted: string[] = [];
  // The import memos the reference's run fills through the routed string form
  // (`resolveImportPath` in check mode runs the kernel too) are the kernel's:
  // a journal frame takes the reference's entries out before the kernel runs,
  // so the kernel's run meets the memo as the reference's run met it and
  // notes what it reads (a hit notes nothing), and puts them back if the
  // kernel defers. While the kernel runs, routed calls made through its
  // callbacks answer as when the route is on: each was checked in the
  // reference's run, and checking it again would compare a memo already filled.
  const session = context ? sessionOfContext.get(context) : undefined;
  const journal = !!session && session.keeps && !session.ended && typeof kernel.resolveCheckBegin === 'function';
  if (journal && session!.id === 0) session!.id = newId(kernel);
  if (journal) kernel.resolveCheckBegin!(session!.id);
  let want: R;
  // `rememberNode`: the nodes the reference hands the resolver, in order.
  const remembered: string[] = [];
  try {
    want = recordingRemembered(context, remembered, true, () => recordingEffects(context, noted, () => reference(ref, context)));
  } catch (error) {
    // The reference's entries stay (the frame closes as if the kernel deferred).
    if (journal) {
      kernel.resolveCheckSwap!(session!.id);
      kernel.resolveCheckEnd!(session!.id, true);
    }
    // pascal-scope.ts: the kernel never ran this call, whose reference filled memos before it threw.
    handOverPascal(name, context, false);
    throw error;
  }
  if (journal) kernel.resolveCheckSwap!(session!.id);
  const after = snapshot(ref);
  restore(ref, before);
  let got: KernelAnswer = { kind: 'failed', error: new Error('the kernel did not run') };
  // What the kernel's run noted through the host (a member answered by the
  // reference's code), beside the effects its record returns.
  const notedByHost: string[] = [];
  // A node the kernel's run handed the resolver through the host (none: a port returns it as an effect).
  const rememberedByHost: string[] = [];
  const savedMode = scopedMode;
  scopedMode = 'on';
  try {
    got = recordingRemembered(context, rememberedByHost, false, () => recordingEffects(context, notedByHost, () => runKernel(kernel, id, ref, context)));
  } finally {
    scopedMode = savedMode;
    restore(ref, after);
    if (journal) kernel.resolveCheckEnd!(session!.id, got.kind !== 'answer');
  }
  if (got.kind === 'defer') {
    c.deferred++;
    noteDeferral(name, got.reason);
    // pascal-scope.ts: the kernel's history lost this run; its later calls of the view defer.
    handOverPascal(name, context, false);
    return want;
  }
  if (got.kind === 'failed') {
    c.failed++;
    throw new KernelResolveDifference(name, ref, `the kernel failed: ${String(got.error)}`);
  }
  let why = outcomeDifference(want, got.value, ref);
  if (why === null) {
    const written = { ...before };
    for (const [field, value] of got.writes) written[field] = value;
    if (!sameState(written, after)) why = `the reference written ${show(after)}, the kernel's ${show(written)}`;
  }
  if (why === null) {
    // `noteModuleConfigFile` adds to a set: the files noted, whichever engine's code noted them.
    const kernelNoted = [...notedByHost, ...(got.effects ?? []).filter(([m]) => m === NOTE_MODULE_CONFIG_FILE).map(([, a]) => a)];
    const a = [...new Set(noted)].sort();
    const b = [...new Set(kernelNoted)].sort();
    if (a.join('\0') !== b.join('\0')) why = `the reference noted ${show(a)}, the kernel ${show(b)}`;
  }
  if (why === null) why = rememberedDifference(remembered, rememberedByHost, got.effects);
  if (why !== null) {
    c.differences++;
    throw new KernelResolveDifference(name, ref, why);
  }
  c.answered++;
  return want;
}

// ---------------------------------------------------------------------------
// The string form: a function of up to three strings and a context
// ---------------------------------------------------------------------------

/** A string-form function's answer from the kernel (`encode_strings`, resolve/mod.rs). */
type StringAnswer =
  | { kind: 'answer'; value: string | null; effects: Effect[] }
  | { kind: 'defer'; reason: string }
  | { kind: 'failed'; error: unknown };

function decodeStrings(buf: Buffer): StringAnswer {
  let at = 0;
  const u32 = (): number => {
    const v = buf.readUInt32LE(at);
    at += 4;
    return v;
  };
  const str = (): string => {
    const n = u32();
    const s = buf.toString('utf8', at, at + n);
    at += n;
    return s;
  };
  const tag = buf[at++]!;
  const text = str();
  if (tag === 5) return { kind: 'defer', reason: text };
  if (tag !== 0 && tag !== 1) return { kind: 'failed', error: new Error(`a string record of tag ${tag}`) };
  const effects: Effect[] = [];
  const n = u32();
  for (let i = 0; i < n; i++) {
    const member = buf[at++]!;
    effects.push([member, str()]);
  }
  return { kind: 'answer', value: tag === 1 ? text : null, effects };
}

/** The reference a string-form run's host helpers see (they read none of it). */
const STRING_RUN_REFERENCE: UnresolvedRef = { ...PROBE_REFERENCE };

/** `tally` for a string answer: a string is a result. */
function tallyString(c: RouteCounts, value: string | null): string | null {
  if (value === null) c.nulls++;
  else c.results++;
  return value;
}

function runKernelStrings(kernel: KernelModule, id: number, session: KernelSession, a: string, b: string, c: string, context: ResolutionContext): StringAnswer {
  if (session.id === 0) session.id = newId(kernel);
  const saved = frame;
  const here: Frame = { context, ref: STRING_RUN_REFERENCE, iterators: null };
  frame = here;
  let buf: Buffer;
  try {
    buf = kernel.resolveRunStrings!(session.id, true, viewOf(kernel, context), textViewOf(kernel, context), session.epoch, session.generation,
      presenceOf(context, true), id, a, b, c, host);
  } catch (error) {
    return { kind: 'failed', error };
  } finally {
    frame = saved;
    if (here.iterators) for (const it of here.iterators.values()) it.return?.();
  }
  return decodeStrings(buf);
}

/**
 * `reference`, a function of up to three strings and a context that answers a
 * string or null, answered by the kernel's port where the binary has one
 * (`resolveRunStrings`). Unlike `routed`, the gate says which calls the port
 * answers at all: a call it keeps back is answered by the reference (counted
 * `gated`), not refused. A call also stays with the reference when its context
 * has no session that keeps (the port's memos are the session's: a context no
 * resolver made would see its memo answered by callbacks alone), and defers
 * when a string cannot cross exactly (a lone surrogate).
 *
 * Check mode runs both engines on every call and compares the answer and the
 * effects (each engine's `noteModuleConfigFile` calls, in order), then runs
 * both again with the same arguments: the memo's effect (the same answer and
 * no effect) is compared too. The reference's answer is returned.
 */
export function routedStrings(
  name: string,
  gate: (a: string, b: string, c: string) => boolean,
  reference: (a: string, b: string, c: string, context: ResolutionContext) => string | null,
): (a: string, b: string, c: string, context: ResolutionContext) => string | null {
  const counts = countsOf(name);
  return (a: string, b: string, c: string, context: ResolutionContext): string | null => {
    counts.calls++;
    const mode = scopedMode ?? resolveRouteMode();
    const id = mode === 'off' ? undefined : kernelResolveIdAfterSwitches(name);
    const kernel = id === undefined ? null : getKernel();
    if (id === undefined || kernel === null || typeof kernel.resolveRunStrings !== 'function') {
      counts.reference++;
      return reference(a, b, c, context);
    }
    const session = sessionOfContext.get(context);
    if (!gate(a, b, c) || !session || !session.keeps || session.ended) {
      counts.gated++;
      return reference(a, b, c, context);
    }
    if (!fitString(a) || !fitString(b) || !fitString(c)) {
      counts.deferred++;
      return tallyString(counts, reference(a, b, c, context));
    }
    if (mode === 'check') return tallyString(counts, checkedStrings(name, counts, kernel, id, session, a, b, c, context, reference));
    const got = runKernelStrings(kernel, id, session, a, b, c, context);
    if (got.kind === 'answer') {
      counts.answered++;
      performEffects(context, got.effects);
      return tallyString(counts, got.value);
    }
    if (got.kind === 'failed') {
      counts.failed++;
      if (!warned.has(name)) {
        warned.add(name);
        logWarn(`native kernel failed in ${name}; the TypeScript reference answers instead`, { error: String(got.error) });
      }
    } else {
      counts.deferred++;
    }
    return tallyString(counts, reference(a, b, c, context));
  };
}

function checkedStrings(
  name: string,
  counts: RouteCounts,
  kernel: KernelModule,
  id: number,
  session: KernelSession,
  a: string,
  b: string,
  c: string,
  context: ResolutionContext,
  reference: (a: string, b: string, c: string, context: ResolutionContext) => string | null,
): string | null {
  const call = describeCall(a, b, c);
  const noted: string[] = [];
  const want = recordingEffects(context, noted, () => reference(a, b, c, context));
  const got = runKernelStrings(kernel, id, session, a, b, c, context);
  if (got.kind === 'defer') {
    counts.deferred++;
    return want;
  }
  if (got.kind === 'failed') {
    counts.failed++;
    throw new KernelResolveDifference(name, call, `the kernel failed: ${String(got.error)}`);
  }
  const effects = (e: Effect[]): string[] => e.map(([m, arg]) => (m === NOTE_MODULE_CONFIG_FILE ? arg : `<member ${m}> ${arg}`));
  let why: string | null = null;
  if (want !== got.value) why = `reference ${show(want)}, kernel ${show(got.value)}`;
  else if (noted.join('\0') !== effects(got.effects).join('\0')) why = `the reference noted ${show(noted)}, the kernel ${show(effects(got.effects))}`;
  if (why === null) {
    // The memo's effect: asked again, both answer the same and note nothing.
    const notedAgain: string[] = [];
    const wantAgain = recordingEffects(context, notedAgain, () => reference(a, b, c, context));
    const again = runKernelStrings(kernel, id, session, a, b, c, context);
    if (again.kind !== 'answer') why = `the kernel's second call: ${again.kind === 'defer' ? `deferred (${again.reason})` : String(again.error)}`;
    else if (again.value !== wantAgain) why = `second call: reference ${show(wantAgain)}, kernel ${show(again.value)}`;
    else if (notedAgain.join('\0') !== effects(again.effects).join('\0')) {
      why = `second call: the reference noted ${show(notedAgain)}, the kernel ${show(effects(again.effects))}`;
    }
  }
  if (why !== null) {
    counts.differences++;
    throw new KernelResolveDifference(name, call, why);
  }
  counts.answered++;
  return want;
}

/** A string-form call, shaped as a reference for `KernelResolveDifference`. */
function describeCall(a: string, b: string, c: string): UnresolvedRef {
  return { fromNodeId: '', referenceName: a, referenceKind: 'imports', line: 0, column: 0, filePath: b, language: c as UnresolvedRef['language'] };
}

/**
 * The reference dropped the import resolver's memos of `context`
 * (`clearImportResolverMemos`): the kernel's go too, so that the port's memos
 * live exactly as long as the reference's (not for the session's epoch).
 */
export function dropKernelImportMemos(context: ResolutionContext): void {
  const session = sessionOfContext.get(context);
  const view = viewIds.get(context);
  if (!session || session.id === 0 || view === undefined) return;
  try {
    getKernel()?.resolveDropImportMemos?.(session.id, view);
  } catch {
    // Nothing kept to drop.
  }
}

/**
 * The resolver drops every view it made of `base` (its own context):
 * `clearCaches` replaces the mockless view and the class-expression-free
 * views, and the reference's memos of each go with the view object. The
 * kernel's import memos of every view of the session but `base` go now, so
 * that they live exactly as long as the reference's. (`base`'s own memos go
 * with `clearImportResolverMemos(base)`, as before.)
 */
export function releaseKernelViews(base: ResolutionContext): void {
  const session = sessionOfContext.get(base);
  if (!session || session.id === 0) return;
  try {
    getKernel()?.resolveDropImportMemosExcept?.(session.id, viewIds.get(base) ?? 0);
  } catch {
    // Nothing kept to drop.
  }
  // The seam gates' memos of those views too.
  try {
    getKernel()?.resolveDropSeamMemosExcept?.(session.id, viewIds.get(base) ?? 0);
  } catch {
    // Nothing kept to drop.
  }
  // The Pascal scope's memos of the views go with them too.
  try {
    getKernel()?.resolveDropPascalMemosExcept?.(session.id, viewIds.get(base) ?? 0);
  } catch {
    // Nothing kept to drop.
  }
}

// ---------------------------------------------------------------------------
// pascal-scope.ts
// ---------------------------------------------------------------------------

/**
 * The reference dropped the Pascal scope's memos of `context`
 * (`clearPascalScopeMemos`): the kernel's of that view go too, so they live
 * exactly as long as the reference's (not for the session's epoch).
 */
/**
 * The Pascal functions whose port keeps the Pascal scope's memos. Two of those
 * memos answer from history (`nestedInScope`, `subjectTypes`: the first
 * reference to ask a key decides its value), so once a call of a view is
 * answered by the reference alone, the two engines' histories part. The first
 * such call of a view hands the history over (`handOverPascal`).
 */
const PASCAL_MEMO_FUNCTIONS: ReadonlySet<string> = new Set([
  'matchPascalParenlessRef', 'isPascalSystemCall', 'matchPascalSystemCall', 'matchPascalInheritedCall', 'matchPascalNestedCall',
  'matchPascalHelperCall', 'gatePascalCall',
]);
/**
 * pascal-scope.ts' adoption of a view's history into its memos, added by that
 * module as it loads (it imports this one). Every instance of it is kept and
 * each adopts: a second instance of the module over this one (a test that
 * compiles it again to reach its internals) keeps memos of its own, and only
 * the instance whose reference answers the context reads its entries.
 */
const pascalHistoryAdopters = new Set<(context: ResolutionContext, entries: [string, string, unknown][]) => void>();
export function addPascalHistoryAdopter(adopt: (context: ResolutionContext, entries: [string, string, unknown][]) => void): void {
  pascalHistoryAdopters.add(adopt);
}

/**
 * A Pascal call of `context`'s view the kernel did not answer. The kernel
 * marks the view handed over (every later call of it defers, counted under its
 * own reason), and with `adopt` (the route on: the reference answers this call
 * and every later one) answers the view's entries of the two history memos,
 * which the reference's memos of the same context object adopt before it runs:
 * the reference then holds the whole history the kernel's answers built. In
 * check mode (no adoption: the reference ran every call itself) the mark alone
 * keeps a later call from being compared against a kernel history that lost
 * this run. The mark goes with the view's memos. The kernel answers the
 * history the first time only: a view handed over is asked again by each of
 * its later calls.
 */
function handOverPascal(name: string, context: ResolutionContext | undefined, adopt: boolean): void {
  if (!context || !PASCAL_MEMO_FUNCTIONS.has(name)) return;
  const session = sessionOfContext.get(context);
  const kernel = getKernel();
  if (!session || session.ended || !session.keeps || !kernel?.resolvePascalHandOver) return;
  // The session and the view get their ids here when the kernel has not run on them yet (a reference
  // that threw in check mode, a result the kernel cannot hold): the mark must meet the kernel's first run.
  if (session.id === 0) session.id = newId(kernel);
  const view = viewOf(kernel, context);
  let text: string | undefined;
  try {
    text = kernel.resolvePascalHandOver(session.id, view, adopt);
  } catch {
    // The kernel could not mark the view (it holds no such session any more): nothing was handed over.
    noteDeferral(name, 'the hand-over of the Pascal history failed');
    return;
  }
  // The history comes once a view; every later call of it gets none.
  if (!adopt || !text || text === '[]') return;
  const entries = JSON.parse(text) as [string, string, unknown][];
  for (const adopter of pascalHistoryAdopters) adopter(context, entries);
}

export function dropKernelPascalMemos(context: ResolutionContext): void {
  const session = sessionOfContext.get(context);
  const view = viewIds.get(context);
  if (!session || session.id === 0 || view === undefined) return;
  try {
    getKernel()?.resolveDropPascalMemos?.(session.id, view);
  } catch {
    // Nothing kept to drop.
  }
}

/** Test support: per view of `context`'s session, the entries its Pascal memos hold (`[[view, entries], …]`). */
export function kernelPascalMemoSizes(context: ResolutionContext): [number, number][] {
  const session = sessionOfContext.get(context);
  if (!session || session.id === 0) return [];
  return JSON.parse(getKernel()?.debugResolvePascalMemos?.(session.id) ?? '[]') as [number, number][];
}

/** What `debugResolvePascalGate` answers: the gate's answer (`'same'`, null, a result without `original`, or `{ defer }`) and its effects. */
export interface PascalGateAnswer {
  answer: 'same' | null | { defer: string } | Omit<ResolvedRef, 'original'>;
  effects: [string, string][];
}

/**
 * `gatePascalCall(result, ref, context)` run in the kernel on the context the
 * reference reads, as a routed call runs (the hand-over, the session, the
 * view): a debug step beside the gate form (`routedGate`), which routes it.
 * Proof and test support; the reference is never answered from it.
 */
export function runKernelPascalGate(result: ResolvedRef, ref: UnresolvedRef, context: ResolutionContext): PascalGateAnswer | null {
  const kernel = getKernel();
  if (!kernel?.debugResolvePascalGate) return null;
  let session = sessionOfContext.get(context);
  if (!session || session.ended) session = ANONYMOUS;
  if (session.id === 0) session.id = newId(kernel);
  if (!begin(kernel, session, ref)) return { answer: { defer: 'a reference the kernel cannot hold exactly' }, effects: [] };
  const saved = frame;
  const here: Frame = { context, ref, iterators: null };
  frame = here;
  try {
    const keeps = session.keeps;
    const text = kernel.debugResolvePascalGate(session.id, session.begun!.serial, keeps, viewOf(kernel, context), keeps ? textViewOf(kernel, context) : 0,
      session.epoch, session.generation, presenceOf(context, keeps), resolvedJson(result)!, host);
    return JSON.parse(text) as PascalGateAnswer;
  } finally {
    frame = saved;
    if (here.iterators) for (const it of here.iterators.values()) it.return?.();
  }
}

/** Perform a debug gate run's effects on the context, through the route's own `performEffects` (proof and test support). */
export function performKernelEffects(context: ResolutionContext, effects: [string, string][]): void {
  performEffects(context, effects.map(([m, a]) => [RESOLVE_MEMBERS.indexOf(m as never), a] as Effect));
}

/**
 * Test support: what a ported Rust caller reaches for
 * `context.resolveModuleFile(s, f, l)` (`import_path::resolve_module_file`):
 * the port itself for a context that keeps and whose member is
 * `resolveImportPath` on itself, the member otherwise.
 */
export function probeModuleFileFromKernel(context: ResolutionContext, s: string, f: string, l: string): { answer: string | null | 'absent'; hostCalls: number; calledMember: number; effects: [string, string][] } {
  const kernel = getKernel();
  if (!kernel?.debugResolveModuleFileViaPort) throw new Error('no kernel with debugResolveModuleFileViaPort');
  const session = sessionOfContext.get(context);
  const keeps = !!session && session.keeps && !session.ended;
  const s0 = keeps ? session! : ANONYMOUS;
  if (s0.id === 0) s0.id = newId(kernel);
  const saved = frame;
  frame = { context, ref: STRING_RUN_REFERENCE, iterators: null };
  try {
    return JSON.parse(kernel.debugResolveModuleFileViaPort(s0.id, keeps, viewOf(kernel, context), keeps ? textViewOf(kernel, context) : 0, s0.epoch,
      s0.generation, presenceOf(context, keeps), s, f, l, host)) as never;
  } finally {
    frame = saved;
  }
}

/** Test support: the session a context reads for (its id, 0 before its first run). */
export function kernelSessionIdOf(context: ResolutionContext): number {
  return sessionOfContext.get(context)?.id ?? 0;
}

// ---------------------------------------------------------------------------
// The gate form: a function of the result another step resolved
// ---------------------------------------------------------------------------

/**
 * A gate's answer from the kernel (`encode_gate`, resolve/seam_gates.rs): the
 * closed set every gate answers in. `keep` is the very object the gate was
 * handed; `null` no edge; `retarget` the reference's spread of that object
 * with the fields given replaced (`{ ...resolved, targetNodeId }`, and
 * `confidence` and `resolvedBy` where the gate sets them).
 */
export type GateAnswer =
  | { kind: 'keep'; effects: Effect[] }
  | { kind: 'null'; effects: Effect[] }
  | { kind: 'retarget'; targetNodeId: string; confidence?: number; resolvedBy?: ResolvedRef['resolvedBy']; effects: Effect[] }
  | { kind: 'defer'; reason: string }
  | { kind: 'failed'; error: unknown };

/** Read a gate's record (resolve/seam_gates.rs `encode_gate`, then the writes and effects of `resolve_run_gate`). */
export function decodeGate(buf: Buffer): GateAnswer {
  let at = 0;
  const u32 = (): number => {
    const v = buf.readUInt32LE(at);
    at += 4;
    return v;
  };
  const str = (): string => {
    const n = u32();
    const s = buf.toString('utf8', at, at + n);
    at += n;
    return s;
  };
  const tag = buf[at++]!;
  if (tag === 5) return { kind: 'defer', reason: str() };
  let answer: GateAnswer;
  if (tag === 0) answer = { kind: 'keep', effects: [] };
  else if (tag === 1) answer = { kind: 'null', effects: [] };
  else if (tag === 6) {
    const targetNodeId = str();
    const flags = buf[at++]!;
    const confidence = buf.readDoubleLE(at);
    at += 8;
    const by = RESOLVED_BY[buf[at++]!];
    answer = { kind: 'retarget', targetNodeId, effects: [] };
    if (flags & 1) answer.confidence = confidence;
    if (flags & 2) answer.resolvedBy = by;
  } else return { kind: 'failed', error: new Error(`a gate record of tag ${tag}`) };
  // No gate writes to the reference object: the count is 0 (a port that does extends this).
  if (u32() !== 0) return { kind: 'failed', error: new Error('a gate record with writes') };
  if (at < buf.length) {
    const e = u32();
    for (let i = 0; i < e; i++) {
      const member = buf[at++]!;
      answer.effects.push([member, str()]);
    }
  }
  return answer;
}

/** The object a gate's answer stands for, built as the reference builds it. */
function applyGate(resolved: ResolvedRef, a: GateAnswer): ResolvedRef | null {
  if (a.kind === 'keep') return resolved;
  if (a.kind === 'null') return null;
  if (a.kind !== 'retarget') throw new Error(`no object for a gate answer of kind ${a.kind}`);
  const out: ResolvedRef = { ...resolved, targetNodeId: a.targetNodeId };
  if (a.confidence !== undefined) out.confidence = a.confidence;
  if (a.resolvedBy !== undefined) out.resolvedBy = a.resolvedBy;
  return out;
}

/** Why the kernel's gate answer is not the reference's, or null: identity for `keep`, every own field in order for a retarget. */
export function gateDifference(want: unknown, got: GateAnswer, resolved: ResolvedRef): string | null {
  if (want === resolved) return got.kind === 'keep' ? null : `reference: the result itself, kernel: ${got.kind}`;
  if (want === null) return got.kind === 'null' ? null : `reference: null, kernel: ${got.kind}`;
  if (want === undefined || typeof want !== 'object') return `the reference answered ${show(want)}, which no gate answer stands for`;
  if (got.kind !== 'retarget') return `reference: another object ${show(want)}, kernel: ${got.kind}`;
  const built = applyGate(resolved, got)!;
  const wk = Object.keys(want);
  const gk = Object.keys(built);
  if (wk.join('\0') !== gk.join('\0')) return `fields ${wk.join()} against ${gk.join()}`;
  for (const k of wk) {
    const a = (want as Record<string, unknown>)[k];
    const b = (built as unknown as Record<string, unknown>)[k];
    if (!Object.is(a, b)) return `${k}: ${show(a)} against ${show(b)}`;
  }
  return null;
}

function tallyGate(c: RouteCounts, resolved: ResolvedRef | null, value: ResolvedRef | null): ResolvedRef | null {
  if (value === null) c.nulls++;
  else if (typeof value === 'object') {
    c.results++;
    if (value === resolved) c.kept++;
    else c.retargeted++;
  }
  return value;
}

function runKernelGate(kernel: KernelModule, id: number, resolved: ResolvedRef, ref: UnresolvedRef, context: ResolutionContext): GateAnswer {
  let session = sessionOfContext.get(context);
  if (!session || session.ended) session = ANONYMOUS;
  if (session.id === 0) session.id = newId(kernel);
  if (!begin(kernel, session, ref)) return { kind: 'defer', reason: 'a reference the kernel cannot hold exactly' };
  const saved = frame;
  const here: Frame = { context, ref, iterators: null };
  frame = here;
  let buf: Buffer;
  try {
    const keeps = session.keeps;
    buf = kernel.resolveRunGate!(session.id, session.begun!.serial, keeps, viewOf(kernel, context), keeps ? textViewOf(kernel, context) : 0,
      session.epoch, session.generation, presenceOf(context, keeps), id, resolved.targetNodeId, resolved.confidence, resolved.resolvedBy, host);
  } catch (error) {
    return { kind: 'failed', error };
  } finally {
    frame = saved;
    if (here.iterators) for (const it of here.iterators.values()) it.return?.();
  }
  return decodeGate(buf);
}

/**
 * `reference`, a GATE of a resolved result (`(resolved, ref, context) =>
 * ResolvedRef | null`), answered by the kernel's port where the binary lists
 * it (`contractInfo().resolve`, run by `resolveRunGate`), the TypeScript
 * function otherwise. The base's `routed` has no place for the result: this
 * is its form for every gate at resolveOne's seam (docs/design/kernel-resolution.md,
 * "The gate form").
 *
 * - `gate(resolved, ref)` false: the function's own first refusal applies and
 *   the answer is `resolved` itself, with no crossing (check mode runs the
 *   reference and requires exactly that object back, else a gate violation).
 * - What crosses: the result's `targetNodeId`, `confidence` and `resolvedBy`
 *   (a string the kernel cannot hold, or a confidence that is no number,
 *   defers), and the reference, handed over as `routed` hands it.
 * - What comes back: `keep` (the route returns the very object it was
 *   handed), `null`, or `retarget` (the route returns `{ ...resolved,
 *   targetNodeId }`, with `confidence` and `resolvedBy` too when the kernel
 *   sets them): every field the gate does not set is the object's own,
 *   `metadata` and `alsoTargets` included, by reference as the reference's
 *   spread keeps them. A gate whose answer is none of these (a new object
 *   with fields of its own) cannot use the form as it is.
 * - Check mode: both engines; the answer is compared by identity for `keep`,
 *   and field by field (the keys in order, each value by `Object.is`) for an
 *   object that is not the one handed in; the reference object and the
 *   result object must be as they were (no gate writes to either), and the
 *   files noted (`noteModuleConfigFile`) the same set. The reference's answer
 *   is returned.
 * - Counts: as `routed`'s, and of the results, `kept` and `retargeted`.
 */
export function routedGate(
  name: string,
  gate: (resolved: ResolvedRef | null, ref: UnresolvedRef) => boolean,
  reference: (resolved: ResolvedRef | null, ref: UnresolvedRef, context: ResolutionContext) => ResolvedRef | null,
): (resolved: ResolvedRef | null, ref: UnresolvedRef, context: ResolutionContext) => ResolvedRef | null {
  const c = countsOf(name);
  return (resolved: ResolvedRef | null, ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null => {
    c.calls++;
    const mode = scopedMode ?? resolveRouteMode();
    const id = mode === 'off' ? undefined : kernelResolveIdAfterSwitches(name);
    const kernel = id === undefined ? null : getKernel();
    if (id === undefined || kernel === null || typeof kernel.resolveRunGate !== 'function') {
      c.reference++;
      return reference(resolved, ref, context);
    }
    if (!gate(resolved, ref)) {
      c.gated++;
      if (mode !== 'check') return resolved;
      const want = reference(resolved, ref, context);
      if (!Object.is(want, resolved)) {
        c.gateViolations++;
        throw new KernelResolveDifference(name, ref, `the gate kept back a result the function answers ${show(want)}`);
      }
      return want;
    }
    if (resolved === null || typeof resolved !== 'object' || !fitString(resolved.targetNodeId) || !fitString(resolved.resolvedBy) ||
        typeof resolved.confidence !== 'number') {
      c.deferred++;
      noteDeferral(name, 'a result the kernel cannot hold exactly');
      handOverPascal(name, context, true);
      return tallyGate(c, resolved, reference(resolved, ref, context));
    }
    if (mode === 'check') return tallyGate(c, resolved, checkedGate(name, c, kernel, id!, resolved, ref, context, reference));
    const got = runKernelGate(kernel, id!, resolved, ref, context);
    if (got.kind === 'keep' || got.kind === 'null' || got.kind === 'retarget') {
      c.answered++;
      performEffects(context, got.effects);
      return tallyGate(c, resolved, applyGate(resolved, got));
    }
    if (got.kind === 'failed') {
      c.failed++;
      if (!warned.has(name)) {
        warned.add(name);
        logWarn(`native kernel failed in ${name}; the TypeScript reference answers instead`, { error: String(got.error) });
      }
    } else {
      c.deferred++;
      noteDeferral(name, got.reason);
    }
    handOverPascal(name, context, true);
    return tallyGate(c, resolved, reference(resolved, ref, context));
  };
}

/** Both engines for one gate call (see `routedGate`); the reference's answer. */
function checkedGate(
  name: string,
  c: RouteCounts,
  kernel: KernelModule,
  id: number,
  resolved: ResolvedRef,
  ref: UnresolvedRef,
  context: ResolutionContext,
  reference: (resolved: ResolvedRef | null, ref: UnresolvedRef, context: ResolutionContext) => ResolvedRef | null,
): ResolvedRef | null {
  const before = snapshot(ref);
  const resultBefore: RefState = { ...resolved };
  const noted: string[] = [];
  // The import memos' journal, as `checked` keeps it (a gate whose port reaches resolveImportPath meets the memo as the reference did).
  const session = sessionOfContext.get(context);
  const journal = !!session && session.keeps && !session.ended && typeof kernel.resolveCheckBegin === 'function';
  if (journal && session!.id === 0) session!.id = newId(kernel);
  if (journal) kernel.resolveCheckBegin!(session!.id);
  let want: ResolvedRef | null;
  // pascal-scope.ts: the nodes each side hands `rememberNode`, compared in order (the helpers `checked` uses).
  const remembered: string[] = [];
  const rememberedByHost: string[] = [];
  try {
    want = recordingRemembered(context, remembered, true, () => recordingEffects(context, noted, () => reference(resolved, ref, context)));
  } catch (error) {
    if (journal) {
      kernel.resolveCheckSwap!(session!.id);
      kernel.resolveCheckEnd!(session!.id, true);
    }
    handOverPascal(name, context, false);
    throw error;
  }
  if (journal) kernel.resolveCheckSwap!(session!.id);
  const after = snapshot(ref);
  restore(ref, before);
  let got: GateAnswer = { kind: 'failed', error: new Error('the kernel did not run') };
  const notedByHost: string[] = [];
  const savedMode = scopedMode;
  scopedMode = 'on';
  try {
    got = recordingRemembered(context, rememberedByHost, false, () => recordingEffects(context, notedByHost, () => runKernelGate(kernel, id, resolved, ref, context)));
  } finally {
    scopedMode = savedMode;
    restore(ref, after);
    if (journal) kernel.resolveCheckEnd!(session!.id, got.kind === 'defer' || got.kind === 'failed');
  }
  if (got.kind === 'defer') {
    c.deferred++;
    noteDeferral(name, got.reason);
    // pascal-scope.ts: the kernel's history lost this run; its later calls of the view defer.
    handOverPascal(name, context, false);
    return want;
  }
  if (got.kind === 'failed') {
    c.failed++;
    throw new KernelResolveDifference(name, ref, `the kernel failed: ${String(got.error)}`);
  }
  let why = gateDifference(want, got, resolved);
  if (why === null) why = rememberedDifference(remembered, rememberedByHost, got.effects);
  if (why === null && !sameState(before, after)) why = `the reference wrote to the reference object: ${show(after)}`;
  if (why === null && !sameState(resultBefore, { ...resolved })) why = 'the result object was written to';
  if (why === null) {
    const kernelNoted = [...notedByHost, ...got.effects.filter(([m]) => m === NOTE_MODULE_CONFIG_FILE).map(([, a]) => a)];
    const a = [...new Set(noted)].sort();
    const b = [...new Set(kernelNoted)].sort();
    if (a.join('\0') !== b.join('\0')) why = `the reference noted ${show(a)}, the kernel ${show(b)}`;
  }
  if (why !== null) {
    c.differences++;
    throw new KernelResolveDifference(name, ref, why);
  }
  c.answered++;
  return want;
}

/**
 * The reference dropped one gate module's memos of `context` (`mask`: 1
 * `clearTypeParameterMemos`, 2 `clearPythonOverloadMemos`, 4
 * `clearSwiftTypeVisibility`): the kernel's of that view go too.
 */
export function dropKernelSeamMemos(context: ResolutionContext, mask: number): void {
  const session = sessionOfContext.get(context);
  const view = viewIds.get(context);
  if (!session || session.id === 0 || view === undefined) return;
  try {
    getKernel()?.resolveDropSeamMemos?.(session.id, view, mask);
  } catch {
    // Nothing kept to drop.
  }
}

/** Test support: the kernel's seam memo entries for the session a context reads for, per view. */
export function kernelSeamMemoSizes(context: ResolutionContext): [number, [number, number, number]][] {
  const session = sessionOfContext.get(context);
  if (!session || session.id === 0) return [];
  return JSON.parse(getKernel()?.debugResolveSeamMemoSizes?.(session.id) ?? '[]') as [number, [number, number, number]][];
}

/** Test support: the view id the kernel knows a context object by (undefined before its first run). */
export function kernelViewIdOf(context: ResolutionContext): number | undefined {
  return viewIds.get(context);
}

/** Test support: an override filter of the kernel run through `context` (callbacks alone): `(base, methods) => places kept`, and its drop. */
export function kernelOverrideFilter(context: ResolutionContext): { call: (base: Node, methods: readonly Node[]) => number[]; drop: () => number[] } {
  const kernel = getKernel();
  if (!kernel?.debugResolveOverrideFilterNew) throw new Error('no kernel with debugResolveOverrideFilterNew');
  const id = kernel.debugResolveOverrideFilterNew();
  return {
    call: (base, methods) => {
      const saved = frame;
      frame = { context, ref: { ...PROBE_REFERENCE }, iterators: null };
      try {
        const list = [base, ...methods];
        return JSON.parse(kernel.debugResolveOverrideFilterCall!(id, presenceOf(context, false), writeNodes(list, 0), host)) as number[];
      } finally {
        frame = saved;
      }
    },
    drop: () => kernel.debugResolveOverrideFilterDrop!(id),
  };
}

// ---------------------------------------------------------------------------
// The JSON form of the rest of the import resolver: a function of a reference or of none, with arguments
// past the reference and the context and an optional second context, whose
// answer crosses as JSON
// ---------------------------------------------------------------------------

/**
 * What `routedJson` needs of a function beside its reference:
 * - `withRef`: whether it takes a reference (handed over as `routed` hands one);
 * - `gate`: its first refusals that read the reference and the arguments alone
 *   (false: `notMine` without a crossing, as `routed`'s gate);
 * - `notMine`: its answer to a call the gate keeps back;
 * - `args`: the arguments as the JSON list the port reads (a node as what the port reads of it);
 * - `answer`: the answer as JSON text, the way check mode compares it (`undefined` as itself);
 * - `decode`: the kernel's answer (parsed JSON; `undefined` as itself) as the reference's value.
 */
export interface JsonRoute<A extends unknown[], R> {
  withRef: boolean;
  gate: (ref: UnresolvedRef | undefined, ...args: A) => boolean;
  notMine: R;
  args: (...args: A) => unknown[];
  answer: (value: R) => string | undefined;
  decode: (value: unknown, context: ResolutionContext) => R;
}

/** `JSON.stringify` with `Map`s and `Set`s as the kernel writes them (`{"$map": [...]}`). */
export function jsonAnswer(value: unknown): string | undefined {
  return value === undefined ? undefined : JSON.stringify(value, mapsAsPairs);
}

/** Parse the kernel's answer, `{"$map": [...]}` back into `Map`s. */
export function jsonWithMaps(text: string): unknown {
  return JSON.parse(text, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) && Array.isArray((v as { $map?: unknown }).$map) && Object.keys(v).length === 1 ? new Map((v as { $map: [unknown, unknown][] }).$map) : v));
}

/**
 * A node the kernel answered (`{"$node":[handle,index],"id":…}`): the very
 * object the route encoded while its array lives, else the context's row for
 * the id (as `nodeOfHelperArg`). Throws when neither holds it.
 */
export function nodeOfAnswer(v: unknown, context: ResolutionContext): Node {
  const o = v as { $node?: [number, number]; id?: string } | null;
  if (!o || !Array.isArray(o.$node)) throw new Error('an answer that names no node');
  const node = handles.get(o.$node[0])?.deref()?.[o.$node[1]];
  if (node && node.id === o.id) return node;
  const byId = typeof o.id === 'string' ? context.getNodeById?.(o.id) : undefined;
  if (!byId) throw new Error('a node the route no longer holds');
  return byId;
}

type JsonAnswer =
  | { kind: 'answer'; text: string | undefined; effects: Effect[] }
  | { kind: 'defer'; reason: string }
  | { kind: 'failed'; error: unknown };

function decodeJson(buf: Buffer): JsonAnswer {
  let at = 0;
  const u32 = (): number => {
    const v = buf.readUInt32LE(at);
    at += 4;
    return v;
  };
  const str = (): string => {
    const n = u32();
    const s = buf.toString('utf8', at, at + n);
    at += n;
    return s;
  };
  const tag = buf[at++]!;
  const text = str();
  if (tag === 5) return { kind: 'defer', reason: text };
  if (tag !== 0 && tag !== 1) return { kind: 'failed', error: new Error(`a JSON record of tag ${tag}`) };
  const effects: Effect[] = [];
  const n = u32();
  for (let i = 0; i < n; i++) {
    const member = buf[at++]!;
    effects.push([member, str()]);
  }
  return { kind: 'answer', text: tag === 0 ? text : undefined, effects };
}

/**
 * Whether a value crosses as JSON exactly, so that the kernel reads what the
 * reference is handed: `null`, booleans, finite numbers but `-0`, well-formed
 * strings, arrays with no hole and no other property, and plain objects
 * (prototype `Object.prototype` or `null`, no symbol key, no cycle) of those.
 * Anything else (`undefined`, NaN, an infinity, `-0`, a `Map`, a `Set`, a
 * `BigInt`, a function, a class instance, a cycle) is refused, never thrown on:
 * `JSON.stringify` would turn it into something else or throw.
 */
function fitArgs(v: unknown, open: Set<object> = new Set()): boolean {
  if (v === null || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v) && !Object.is(v, -0);
  if (typeof v === 'string') return wellFormed(v);
  if (typeof v !== 'object') return false;
  if (open.has(v)) return false;
  open.add(v);
  try {
    if (Array.isArray(v)) {
      if (Object.keys(v).length !== v.length || Object.getOwnPropertySymbols(v).length > 0) return false;
      for (let i = 0; i < v.length; i++) if (!(i in v) || !fitArgs(v[i], open)) return false;
      return true;
    }
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return false;
    if (Object.getOwnPropertySymbols(v).length > 0) return false;
    for (const k of Object.keys(v)) {
      const d = Object.getOwnPropertyDescriptor(v, k)!;
      if (!('value' in d) || !wellFormed(k) || !fitArgs(d.value, open)) return false;
    }
    return true;
  } finally {
    open.delete(v);
  }
}

function runKernelJson(kernel: KernelModule, id: number, ref: UnresolvedRef | undefined, context: ResolutionContext, args: string, second: ResolutionContext | undefined): JsonAnswer {
  let session = sessionOfContext.get(context);
  if (!session || session.ended) session = ANONYMOUS;
  if (session.id === 0) session.id = newId(kernel);
  let serial = 0;
  if (ref) {
    if (!begin(kernel, session, ref)) return { kind: 'defer', reason: 'a reference the kernel cannot hold exactly' };
    serial = session.begun!.serial;
  }
  const saved = frame;
  const here: Frame = { context, ref: ref ?? STRING_RUN_REFERENCE, iterators: null, second };
  frame = here;
  let buf: Buffer;
  try {
    const keeps = session.keeps;
    buf = kernel.resolveRunJson!(session.id, serial, keeps, viewOf(kernel, context), keeps ? textViewOf(kernel, context) : 0, session.epoch,
      session.generation, presenceOf(context, keeps), id, args, host);
  } catch (error) {
    return { kind: 'failed', error };
  } finally {
    frame = saved;
    if (here.iterators) for (const it of here.iterators.values()) it.return?.();
  }
  return decodeJson(buf);
}

/**
 * A function of the JSON form, answered by the kernel's port where the binary
 * lists it (`resolveRunJson`). The wrapper takes the reference (or `undefined`
 * for a function of none), the context, the arguments past them and an
 * optional second context the port's host helpers read through. Off, the gate,
 * on and check as `routed`:
 * - the gate false: `notMine`, no crossing (check mode runs the reference and
 *   requires `notMine`: a gate violation otherwise);
 * - an argument or the reference the kernel cannot hold exactly: deferred;
 * - check: both engines, the reference's effects recorded and the import
 *   memos' journal kept as `routed`'s check keeps it; the answers compared as
 *   JSON text (`answer`: a `Map`'s order and a list's order are part of it), the
 *   reference object unchanged by either, and the files noted compared as sets.
 */
export function routedJson<A extends unknown[], R>(
  name: string,
  spec: JsonRoute<A, R>,
  reference: (ref: UnresolvedRef | undefined, context: ResolutionContext, ...args: A) => R,
): (ref: UnresolvedRef | undefined, context: ResolutionContext, second: ResolutionContext | undefined, ...args: A) => R {
  const c = countsOf(name);
  return (ref, context, second, ...args) => {
    c.calls++;
    const mode = scopedMode ?? resolveRouteMode();
    const id = mode === 'off' ? undefined : kernelResolveIdAfterSwitches(name);
    const kernel = id === undefined ? null : getKernel();
    if (id === undefined || kernel === null || typeof kernel.resolveRunJson !== 'function') {
      c.reference++;
      return reference(ref, context, ...args);
    }
    if (!spec.gate(ref, ...args)) {
      c.gated++;
      if (mode !== 'check') return spec.notMine;
      const want = reference(ref, context, ...args);
      if (spec.answer(want) !== spec.answer(spec.notMine)) {
        c.gateViolations++;
        throw new KernelResolveDifference(name, ref ?? describeCall(name, '', ''), `the gate kept back a call the function answers ${show(want)}`);
      }
      return want;
    }
    if (spec.withRef !== (ref !== undefined)) {
      c.deferred++;
      noteDeferral(name, spec.withRef ? 'a call of a form with a reference, made without one' : 'a call of a form without a reference, made with one');
      return tally(c, reference(ref, context, ...args));
    }
    const argList = spec.args(...args);
    if (!fitArgs(argList)) {
      c.deferred++;
      noteDeferral(name, 'an argument the kernel cannot hold exactly');
      return tally(c, reference(ref, context, ...args));
    }
    const argText = JSON.stringify(argList);
    if (mode === 'check') return tally(c, checkedJson(name, c, kernel, id!, spec as unknown as JsonRoute<unknown[], R>, ref, context, second, argText, () => reference(ref, context, ...args)));
    const got = runKernelJson(kernel, id!, ref, context, argText, second);
    if (got.kind === 'answer') {
      let value: R;
      try {
        value = spec.decode(got.text === undefined ? undefined : jsonWithMaps(got.text), context);
      } catch (error) {
        c.failed++;
        noteDeferral(name, `an answer the route cannot read: ${String(error)}`);
        return tally(c, reference(ref, context, ...args));
      }
      c.answered++;
      performEffects(context, got.effects);
      return tally(c, value);
    }
    if (got.kind === 'failed') {
      c.failed++;
      if (!warned.has(name)) {
        warned.add(name);
        logWarn(`native kernel failed in ${name}; the TypeScript reference answers instead`, { error: String(got.error) });
      }
    } else {
      c.deferred++;
      noteDeferral(name, got.reason);
    }
    return tally(c, reference(ref, context, ...args));
  };
}

function checkedJson<R>(
  name: string,
  c: RouteCounts,
  kernel: KernelModule,
  id: number,
  spec: JsonRoute<unknown[], R>,
  ref: UnresolvedRef | undefined,
  context: ResolutionContext,
  second: ResolutionContext | undefined,
  argText: string,
  reference: () => R,
): R {
  const before = ref ? snapshot(ref) : null;
  const noted: string[] = [];
  const session = sessionOfContext.get(context);
  const journal = !!session && session.keeps && !session.ended && typeof kernel.resolveCheckBegin === 'function';
  if (journal && session!.id === 0) session!.id = newId(kernel);
  if (journal) kernel.resolveCheckBegin!(session!.id);
  let want: R;
  try {
    want = recordingEffects(context, noted, reference);
  } catch (error) {
    if (journal) {
      kernel.resolveCheckSwap!(session!.id);
      kernel.resolveCheckEnd!(session!.id, true);
    }
    throw error;
  }
  if (journal) kernel.resolveCheckSwap!(session!.id);
  const after = ref ? snapshot(ref) : null;
  if (ref) restore(ref, before!);
  let got: JsonAnswer = { kind: 'failed', error: new Error('the kernel did not run') };
  const notedByHost: string[] = [];
  const savedMode = scopedMode;
  scopedMode = 'on';
  try {
    got = recordingEffects(context, notedByHost, () => runKernelJson(kernel, id, ref, context, argText, second));
  } finally {
    scopedMode = savedMode;
    if (ref) restore(ref, after!);
    if (journal) kernel.resolveCheckEnd!(session!.id, got.kind !== 'answer');
  }
  const call = ref ?? describeCall(name, argText, '');
  if (got.kind === 'defer') {
    c.deferred++;
    noteDeferral(name, got.reason);
    return want;
  }
  if (got.kind === 'failed') {
    c.failed++;
    throw new KernelResolveDifference(name, call, `the kernel failed: ${String(got.error)}`);
  }
  let why: string | null = null;
  let gotText: string | undefined;
  try {
    gotText = spec.answer(spec.decode(got.text === undefined ? undefined : jsonWithMaps(got.text), context));
  } catch (error) {
    why = `the kernel's answer cannot be read: ${String(error)}`;
  }
  const wantText = spec.answer(want);
  if (why === null && wantText !== gotText) why = `reference ${wantText ?? 'undefined'}, kernel ${gotText ?? 'undefined'}`;
  if (why === null && ref && !sameState(before!, after!)) why = `the reference wrote to the reference object: ${show(after)}`;
  if (why === null) {
    const kernelNoted = [...notedByHost, ...got.effects.filter(([m]) => m === NOTE_MODULE_CONFIG_FILE).map(([, a]) => a)];
    const a = [...new Set(noted)].sort();
    const b = [...new Set(kernelNoted)].sort();
    if (a.join('\0') !== b.join('\0')) why = `the reference noted ${show(a)}, the kernel ${show(b)}`;
  }
  if (why !== null) {
    c.differences++;
    throw new KernelResolveDifference(name, call, why);
  }
  c.answered++;
  return want;
}

/**
 * Extra fields of the stats line (`CODEGRAPH_KERNEL_RESOLVE_STATS`): the rest of the import resolver's
 * branch counts, when `CODEGRAPH_KERNEL_RESOLVE_BRANCHES=1`. The variable is
 * read at each flush; the kernel reads its own once, so set it before the
 * process starts (a flush with it set and a kernel without it answers `{}`).
 */
export function restBranchCounts(): Record<string, number> {
  if (process.env.CODEGRAPH_KERNEL_RESOLVE_BRANCHES !== '1') return {};
  try {
    return JSON.parse(getKernel()?.debugResolveRestBranches?.() ?? '{}') as Record<string, number>;
  } catch {
    return {};
  }
}
