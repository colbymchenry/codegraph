/**
 * Who a Python method call reaches, by the type of what it is called on.
 *
 * `response.json()` after `response = client.get(url)` names nothing in the
 * project: `client` is annotated, `get` says it returns a `Response`, and
 * `json` is a method of that class. This follows such an expression link by
 * link through what the project's own source declares (python-syntax.ts reads
 * it): annotations, `Foo(…)`, return types written or returned, attributes
 * set in methods, properties, `with … as`, loops, `super()`, and what
 * `isinstance` settles.
 *
 * It answers one of three things (typedPythonCall):
 *
 * - the method, when the receiver is an instance of a class of the project
 *   that defines or inherits it;
 * - nothing, when the receiver is known to be none of the project's: a
 *   string, a `dict`, what a library returns. A project method of that name
 *   is another thing;
 * - no opinion, when the type can't be read. The name matcher decides then.
 *
 * It is no type checker. What a library does with a value of the project's
 * handed to it is left unread, as are descriptors, metaclasses and
 * attributes set from outside a class.
 */
import type { Node } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';
import { PYTHON_STDLIB_MODULES } from './import-resolver';
import { Answers, Chains, Sources, TYPED, TYPED_UNSETTLED, readBefore, readChain, type ChainLink } from './receiver-answers';
import {
  PYTHON_BUILTIN_NAMES, PY_FSTRING, PY_ID, PY_KEYWORDS, PY_NUMBER, PY_STRING, PySource,
  type PyAttribute, type PyBinding, type PyFunction, type PyTest, type PyTypeNode,
} from './python-syntax';

type Type = Known | undefined;

/** What type variables, and `Self`, stand for. */
type Env = Map<string, Type>;

/**
 * A type, as far as it is read. An unknown one is `undefined`, which is
 * never the same as `outside`: a value known to be none of the project's.
 * Classes and functions are named by their file and the token of their name.
 */
type Known =
  | { t: 'instance' | 'class'; file: string; at: number; args: Type[] }
  | { t: 'function'; file: string; at: number[]; self?: Known; env: Env }
  | { t: 'super'; file: string; at: number; self: Known }
  | { t: 'module'; file: string | null; name: string; from: string }
  | { t: 'union'; of: Known[] }
  /** Anything that is gone through for one kind of value: a list, a set, an iterator, a generator. */
  | { t: 'many'; name: string; of: Type }
  | { t: 'dict'; key: Type; of: Type }
  | { t: 'tuple'; of: Type[] }
  | { t: 'awaitable'; of: Type }
  /** What a `@contextmanager` function returns. */
  | { t: 'context'; of: Type }
  /** A `Callable[…]`, and what it returns. */
  | { t: 'callable'; of: Type }
  | { t: 'builtin'; on: Known; name: string }
  | { t: 'outside'; name: string }
  /** One of a library's that is written with what it holds: `Queue[Job]`. */
  | { t: 'holder'; name: string; of: Type[] }
  | { t: 'none' };

type Instance = Known & { t: 'instance' | 'class' };

/** An attribute of a class: what its body binds, or what its methods set. */
interface Found { owner: Instance; bindings: PyBinding[]; attributes: PyAttribute[] }

const NONE: Known = { t: 'none' };
const NO_ENV: Env = new Map();
const outside = (name = ''): Known => ({ t: 'outside', name });
/** Modules that write any value down and read it back. */
const PICKLES = new Set(['pickle', 'cPickle', 'cloudpickle', 'dill']);
/** Methods of the language's own that give what the one type they are written with names: `ContextVar[Session].get()`. */
const GIVEN_BACK = new Map([
  ['ContextVar', ['get']], ['Queue', ['get', 'get_nowait']], ['LifoQueue', ['get', 'get_nowait']], ['PriorityQueue', ['get', 'get_nowait']], ['SimpleQueue', ['get', 'get_nowait']],
]);
const many = (name: string, of: Type): Known => ({ t: 'many', name, of });

const MANY = new Set([
  'list', 'List', 'set', 'Set', 'frozenset', 'FrozenSet', 'Sequence', 'MutableSequence', 'Iterable', 'Iterator', 'Collection', 'Container', 'AbstractSet', 'MutableSet',
  'deque', 'Deque', 'AsyncIterable', 'AsyncIterator', 'Generator', 'AsyncGenerator', 'KeysView', 'ValuesView', 'Reversible',
]);
const DICTS = new Set(['dict', 'Dict', 'Mapping', 'MutableMapping', 'defaultdict', 'DefaultDict', 'OrderedDict', 'ChainMap', 'WeakValueDictionary']);
const AWAITABLES = new Set(['Awaitable', 'Coroutine', 'Future', 'Task']);
const CONTEXTS = new Set(['ContextManager', 'AsyncContextManager', 'AbstractContextManager', 'AbstractAsyncContextManager']);
/** Forms whose first argument is the type. */
const SAME_TYPE = new Set(['Optional', 'Annotated', 'ClassVar', 'Final', 'Required', 'NotRequired', 'ReadOnly', 'InitVar']);
const UNKNOWN_TYPES = new Set(['Any', 'object', 'TypeVar', 'ParamSpec', 'Concatenate', 'Generic', 'Protocol', 'TypeGuard', 'TypeIs', 'Unpack', 'Never', 'NoReturn', 'AnyStr']);
const ENUMS = new Set(['Enum', 'IntEnum', 'StrEnum', 'Flag', 'IntFlag']);
/** Decorators that leave a function's calls and its result as they are. */
const PLAIN_DECORATORS = new Set([
  'staticmethod', 'classmethod', 'overload', 'abstractmethod', 'override', 'final', 'cache', 'lru_cache', 'wraps', 'no_type_check', 'deprecated', 'fixture', 'asyncio', 'parametrize', 'skipif', 'skip', 'xfail',
]);
const PROPERTIES = new Set(['property', 'cached_property', 'abstractproperty', 'getter', 'setter', 'deleter', 'hybrid_property']);
const CONTEXT_DECORATORS = new Set(['contextmanager', 'asynccontextmanager']);
const PYTEST_FIXTURES = new Set(['monkeypatch', 'tmp_path', 'tmp_path_factory', 'tmpdir', 'capsys', 'capfd', 'caplog', 'request', 'recwarn', 'pytester', 'mocker', 'benchmark']);
const OPERATORS: Record<string, string> = { '/': '__truediv__', '+': '__add__', '-': '__sub__', '*': '__mul__', '%': '__mod__', '|': '__or__', '&': '__and__', '@': '__matmul__', '//': '__floordiv__', '^': '__xor__', '<<': '__lshift__', '>>': '__rshift__', '**': '__pow__' };
const COMPARISONS = new Set(['==', '!=', '<', '>', '<=', '>=', 'in', 'is', 'not']);

/** A larger file is data: what it declares isn't worth its reading. */
const MAX_PYTHON_SYNTAX_BYTES = 1024 * 1024;

function isFixture(fn: PyFunction): boolean {
  return fn.decorators.some((d) => /(?:^|\.)fixture$/.test(d.name));
}

function isOverload(fn: PyFunction): boolean {
  return fn.decorators.some((d) => /(?:^|\.)overload$/.test(d.name));
}

const READERS = new WeakMap<ResolutionContext, PythonTypeReader>();

/** Forget what was read through `context` (clearNameMatcherMemos). */
export function clearPythonReceiverTypes(context: ResolutionContext): void {
  READERS.delete(context);
}

/**
 * The function or method a Python call reaches by its receiver's type, or by
 * what its bare name is bound to around it: the edge, null when it is known
 * to be none of the project's, undefined when it can't be told.
 * `builtinNamed`: for a call of a name the language has too, which only an
 * import makes the project's (`from .output import print`).
 */
export function typedPythonCall(ref: UnresolvedRef, context: ResolutionContext, builtinNamed = false): ResolvedRef | null | undefined {
  if (ref.referenceKind !== 'calls' || ref.language !== 'python' || !/\.pyi?$/.test(ref.filePath) || !context.resolveModuleFile) return undefined;
  const method = /(?:^|\.)([A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)$/.exec(ref.referenceName)?.[1];
  if (!method || context.isAbsentName?.(method)) return undefined;
  let reader = READERS.get(context);
  if (!reader) READERS.set(context, (reader = new PythonTypeReader(context)));
  return reader.call(ref, method, builtinNamed);
}

/** Whether `ref`, the call last asked about, is most likely to a method of a library's, which its receiver's class extends. */
export function pythonLibraryAbove(ref: UnresolvedRef, context: ResolutionContext): boolean {
  return READERS.get(context)?.libraryAbove === ref;
}

class PythonTypeReader {
  private readonly files = new Sources<PySource>((file) => this.chains.delete(file));
  private readonly answers = new Answers<Known>();
  private readonly chains = new Map<string, Chains<Known>>();
  /** The functions of a name in a file, by their lines. */
  private readonly nodes = new Map<string, Node[]>();
  private heads: Set<string> | null = null;
  /** The call last asked about, if its receiver's class has no such method in the project and a library's class is above it. */
  libraryAbove: UnresolvedRef | null = null;
  private asked: UnresolvedRef | null = null;

  constructor(private readonly context: ResolutionContext) {}

  // ---- The call -----------------------------------------------------------

  call(ref: UnresolvedRef, method: string, builtinNamed: boolean): ResolvedRef | null | undefined {
    this.libraryAbove = null;
    this.asked = ref;
    return this.answers.ask(() => this.reached(ref, method, builtinNamed));
  }

  private reached(ref: UnresolvedRef, method: string, builtinNamed: boolean): ResolvedRef | null | undefined {
    const src = this.source(ref.filePath);
    if (!src) return undefined;
    const start = src.lineStarts[ref.line - 1];
    if (start === undefined) return undefined;
    const at = src.tokenAt(start + ref.column);
    if (at >= src.count || src.starts[at] !== start + ref.column) return undefined;
    // (`self.run()` is written `run` too.)
    if (ref.referenceName === method && src.is(at, method)) return this.bare(ref, src, at, method, builtinNamed);
    const name = this.calledName(src, at, ref.referenceName, method);
    if (name < 0) return undefined;
    const head = this.chainStart(src, name - 2, this.chainsOf(ref.filePath).heads);
    if (head < 0) return undefined;
    const known = readBefore(this.answers, this.chainsOf(ref.filePath), name);
    const read = known ? null : this.chain(ref.filePath, src, head, name);
    const receiver = this.withoutNone(known ? known.value : read?.met ? read.type : undefined);
    if (!receiver || this.answers.spent) return undefined;
    if (receiver.t === 'module') return this.inModule(ref, src, head, receiver, method);
    const answer = this.targets(receiver, method);
    const self = head === name - 2 && this.isSelf(src, head);
    // What an attribute of `self` holds is told by its name too, and by what a subclass has in its place.
    if (self && (receiver.t === 'instance' || receiver.t === 'class')) {
      const found = this.find(receiver, method);
      if (found && !('t' in found) && !found.bindings.some((b) => b.kind === 'def')) return undefined;
    }
    if (!answer || answer.length === 0) return answer === null ? null : undefined;
    const made = this.edge(ref, answer);
    return answer.length > 1 && this.unsettled(src, head, name) ? { ...made, confidence: TYPED_UNSETTLED } : made;
  }

  /**
   * Whether a test on the way to the call says which of several types its
   * receiver is, and isn't one that is read: `if shape.kind == 'round':
   * shape.roll()`. (That it is none of `None` says nothing of its type.)
   */
  private unsettled(src: PySource, head: number, name: number): boolean {
    const path: string[] = [];
    for (let i = head; i <= name - 2; i++) {
      if (src.isId(i)) path.push(src.word(i));
      else if (!src.is(i, '.')) return false;
    }
    if (path.length === 0 || (path.length === 1 && this.isSelf(src, head))) return false;
    const tests = (from: number, to: number): boolean => {
      for (let i = from; i < to; i++) {
        if (!src.is(i, path[0]!) || src.is(i - 1, '.')) continue;
        let end = i + 1;
        let met = 1;
        while (met < path.length && src.is(end, '.') && src.is(end + 1, path[met]!)) {
          end += 2;
          met++;
        }
        if (met < path.length && met === 1 && this.isSelf(src, head)) continue;
        if (met === path.length && src.is(i - 1, '(') && src.is(i - 2, 'isinstance')) continue;
        const alone = (end >= to && !src.is(from - 1, 'match')) || src.is(end, 'and') || src.is(end, 'or') || src.is(end, 'else') || (src.is(end, ')') && !src.isId(src.mate[end]! - 1));
        if (!alone && !(src.is(end, 'is') && (src.is(end + 1, 'None') || (src.is(end + 1, 'not') && src.is(end + 2, 'None'))))) return true;
      }
      return false;
    };
    // In the call's own statement, `shape.round and shape.roll()` and `shape.roll() if shape.round else …`.
    const start = src.statementStart(head);
    for (let k = head - 1; k > start; k--) if ((src.is(k, 'and') || src.is(k, 'or')) && tests(start, k)) return true;
    for (let k = name + 1; k < src.count && src.statementStart(k) === start; k = src.next(k)) {
      if (!src.is(k, 'if')) continue;
      let end = k + 1;
      while (end < src.count && src.statementStart(end) === start && !src.is(end, 'else')) end = src.next(end);
      if (tests(k + 1, end)) return true;
    }
    const from = src.scopes[src.bodyAt(head)]!.from;
    for (let b = src.blockAt(head); b >= 0; b = src.blocks[b]!.parent) {
      const { tests: held, settled } = src.blocks[b]!;
      if (held.some((t) => t.from >= from && t.to <= head && tests(t.from, t.to))) return true;
      if (settled.some((t) => t.from >= from && t.since <= head && tests(t.from, t.to))) return true;
    }
    return false;
  }

  private edge(ref: UnresolvedRef, ids: string[]): ResolvedRef {
    const from = [...this.answers.reads].filter((f) => f !== ref.filePath).sort();
    const metadata = from.length > 0 ? { metadata: { typeFrom: from } } : {};
    const [first, ...others] = ids;
    return {
      original: ref, targetNodeId: first!, confidence: TYPED, resolvedBy: 'instance-method', typed: true, ...metadata,
      ...(others.length > 0 ? { alsoTargets: others.map((targetNodeId) => ({ targetNodeId, ...metadata })) } : {}),
    };
  }

  /** `package.run()` after `import package.tools`: the import names the module in it, and binds the package. */
  private inModule(ref: UnresolvedRef, src: PySource, head: number, module: Known & { t: 'module' }, name: string): ResolvedRef | undefined {
    const dotted = src.lookup(src.word(head), head)?.bindings.some((b) => b.kind === 'import' && b.imported === null && src.is(b.at + 1, '.'));
    const held = dotted && module.file ? this.exported(module.file, name) : undefined;
    const node = held?.t === 'function' ? this.functionNode(held) : null;
    return node ? this.edge(ref, [node.id]) : undefined;
  }

  /** `receive()`: the `def` of the name around the call, or nothing for a parameter that holds no function of the project's. */
  private bare(ref: UnresolvedRef, src: PySource, at: number, name: string, builtinNamed: boolean): ResolvedRef | null | undefined {
    if (!src.is(at + 1, '(') || src.is(at - 1, '.')) return undefined;
    const found = this.boundAt(src, name, at);
    if (!found) return undefined;
    if (builtinNamed && found.bindings.every((b) => b.kind === 'import')) {
      const held = this.identifier(ref.filePath, src, at, name);
      const node = held?.t === 'function' ? this.functionNode(held) : null;
      return node ? { ...this.edge(ref, [node.id]), resolvedBy: 'import' } : undefined;
    }
    if (src.scopes[found.scope]!.kind === 'module') return undefined;
    if (found.bindings.every((b) => b.kind === 'def')) {
      const ids = this.reaching(src, found, at).flatMap((b) => (b.kind === 'def' ? this.nodeAt(ref.filePath, name, src.line(b.at))?.id ?? [] : []));
      // (One `def` in each arm of an `if` is either.)
      return ids.length > 0 ? this.edge(ref, ids.length <= 4 ? ids : ids.slice(0, 1)) : undefined;
    }
    // `from pprint import pformat`, in a function of that name.
    if (found.bindings.every((b) => b.kind === 'import')) return this.identifier(ref.filePath, src, at, name)?.t === 'outside' ? null : undefined;
    if (found.bindings.some((b) => b.kind !== 'parameter')) return undefined;
    const type = this.identifier(ref.filePath, src, at, name);
    const targets = type?.t === 'function' ? type.at.flatMap((a) => this.nodeAt(type.file, this.source(type.file)!.word(a), this.source(type.file)!.line(a))?.id ?? []) : [];
    // A fixture a test takes by its name is a use of the function of that name, which makes what is called.
    for (const b of found.bindings) {
      const made = b.kind === 'parameter' ? this.fixtureNamed(ref.filePath, src, b.fn, name) : null;
      const node = made && this.nodeAt(made.file, name, this.source(made.file)!.line(made.fn.at));
      if (node) return this.edge(ref, [node.id, ...targets.slice(-1).filter((id) => id !== node.id)]);
    }
    if (targets.length > 0) return this.edge(ref, targets.slice(-1));
    // (A fixture that isn't found is one still, and most likely the function of its name.)
    return found.bindings.some((b) => b.kind === 'parameter' && this.takesFixtures(b.fn)) ? undefined : null;
  }

  private isSelf(src: PySource, i: number): boolean {
    const found = src.lookup(src.word(i), i);
    const binding = found?.bindings[0];
    return binding?.kind === 'parameter' && binding.index === 0 && binding.fn.owner !== null;
  }

  /** The token of the method a reference calls: `a.b().c` starts at `a`, or stands at `c` itself. */
  private calledName(src: PySource, at: number, written: string, method: string): number {
    if (src.is(at, method) && src.is(at - 1, '.')) return at;
    const calls = written.startsWith('super().') ? 1 : written.split('(').length - 1;
    let i = this.primaryEnd(src, at);
    let seen = src.is(i - 1, ')') ? calls : 0;
    let only = -1;
    while (i < src.count) {
      if (src.is(i, '.')) {
        if (src.is(i + 1, method) && src.is(i + 2, '(')) {
          if (seen >= calls) return i + 1;
          only = i + 1;
        }
        i += 2;
      } else if (src.is(i, '(') || src.is(i, '[')) {
        if (src.is(i, '(')) seen++;
        i = src.next(i);
      } else {
        break;
      }
    }
    return only;
  }

  /** The nodes of the functions `name` is on `receiver`; null for none of the project's, undefined when that can't be told. */
  private targets(receiver: Known, name: string): string[] | null | undefined {
    switch (receiver.t) {
      case 'union': {
        const out: string[] = [];
        let unknown = false;
        for (const part of receiver.of) {
          const found = this.targets(part, name);
          if (found === undefined) unknown = true;
          else if (found) for (const id of found) if (!out.includes(id)) out.push(id);
        }
        if (out.length > 0) return out.length <= 4 ? out : undefined;
        return unknown ? undefined : null;
      }
      case 'outside':
      case 'holder':
      case 'many':
      case 'dict':
      case 'tuple':
      case 'awaitable':
      case 'context':
        return null;
      case 'instance':
      case 'class':
      case 'super':
        break;
      default:
        return undefined;
    }
    const found = this.find(receiver, name);
    // (What no class of the receiver's has is a subclass's, or put there from elsewhere.)
    if (!found) return undefined;
    // (A class of a library's above it may be given methods, and attributes, by what isn't read: a mixin, a decorator.)
    if ('t' in found) {
      if (!this.isForeign(found)) return null;
      this.libraryAbove = this.asked;
      return undefined;
    }
    const src = this.source(found.owner.file)!;
    const methods = found.bindings.flatMap((b) => (b.kind === 'def' ? [b] : []));
    if (methods.length > 0) {
      // `graph.nodes(data=True)`, of a property: it is what runs, and gives what is called.
      if (methods.some((b) => this.isProperty(b.fn))) {
        const getter = receiver.t === 'class' ? undefined : methods.find((b) => this.isGetter(b.fn));
        const node = getter && this.nodeAt(found.owner.file, name, src.line(getter.at));
        return node ? [node.id] : null;
      }
      // (Of overloads, the one that is run; of a protocol's, which have none, the first.)
      const made = methods.every((b) => isOverload(b.fn)) ? methods[0]! : methods[methods.length - 1]!;
      const node = this.nodeAt(found.owner.file, name, src.line(made.at));
      return node ? [node.id] : undefined;
    }
    // An attribute that holds a function: `convert = staticmethod(to_int)`.
    if (found.bindings.some((b) => b.kind === 'class')) return undefined;
    const held = this.member(receiver, name);
    if (held?.t === 'function') {
      const node = this.functionNode(held);
      return node ? [node.id] : undefined;
    }
    // (`refresh: Callable[…]`, which a subclass defines, and what isn't known, may be the project's.)
    // (Of a name the class itself imports, and which isn't found, it is at least none that it would inherit.)
    if (!held && found.bindings.some((b) => b.kind === 'import')) return null;
    return !held || held.t === 'callable' || held.t === 'instance' || held.t === 'builtin' || held.t === 'union' ? undefined : null;
  }

  /** Whether a type is a library's class, whose members aren't known, and none of the language's own. */
  private isForeign(type: Known): boolean {
    return type.t === 'holder' || (type.t === 'outside' && !PYTHON_BUILTIN_NAMES.has(type.name));
  }

  private functionNode(made: Known & { t: 'function' }): Node | null {
    const src = this.source(made.file)!;
    const at = made.at[made.at.length - 1]!;
    return this.nodeAt(made.file, src.word(at), src.line(at));
  }

  private nodeAt(file: string, name: string, line: number): Node | null {
    const key = `${file}\0${name}`;
    let made = this.nodes.get(key);
    if (!made) {
      const named = this.context.getNodesInFileNamed?.(file, name) ?? this.context.getNodesInFile(file).filter((n) => n.name === name);
      made = [...named].filter((n) => n.kind === 'method' || n.kind === 'function').sort((a, b) => a.startLine - b.startLine);
      this.nodes.set(key, made);
    }
    let lo = 0;
    let hi = made.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (made[mid]!.startLine <= line) lo = mid + 1;
      else hi = mid;
    }
    // (One within another of the name may end before it.)
    for (let i = lo - 1; i >= 0 && i > lo - 20; i--) if ((made[i]!.endLine ?? made[i]!.startLine) >= line) return made[i]!;
    return null;
  }

  // ---- Files, memos -------------------------------------------------------

  private source(file: string): PySource | null {
    this.answers.reads.add(file);
    return this.files.get(file, () => {
      const text = this.context.readFile(file);
      return text !== null && text.length <= MAX_PYTHON_SYNTAX_BYTES ? { source: PySource.read(text), length: text.length } : { source: null, length: 0 };
    });
  }

  // ---- Combining types ----------------------------------------------------

  private same(a: Known, b: Known): boolean {
    if (a === b) return true;
    if (a.t !== b.t) return false;
    if ((a.t === 'instance' || a.t === 'class') && (b.t === 'instance' || b.t === 'class')) return a.file === b.file && a.at === b.at;
    if (a.t === 'outside' && b.t === 'outside') return a.name === b.name;
    if (a.t === 'module' && b.t === 'module') return a.file === b.file && a.name === b.name;
    if (a.t === 'function' && b.t === 'function') return a.file === b.file && a.at[a.at.length - 1] === b.at[b.at.length - 1] && a.self === b.self;
    if (a.t === 'callable' && b.t === 'callable') return a.of === b.of || (!!a.of && !!b.of && this.same(a.of, b.of));
    return a.t === 'none';
  }

  /** Either of several types; those not known are left out, if one that is known may have a method of the project's. */
  private union(types: Type[]): Type {
    if (types.includes(undefined) && types.every((t) => !t || t.t === 'outside' || t.t === 'none')) return undefined;
    const of: Known[] = [];
    for (const type of types) {
      for (const part of type?.t === 'union' ? type.of : type ? [type] : []) if (!of.some((have) => this.same(have, part))) of.push(part);
    }
    return of.length === 0 ? undefined : of.length === 1 ? of[0] : { t: 'union', of };
  }

  private withoutNone(type: Type): Type {
    if (type?.t === 'none') return undefined;
    return type?.t === 'union' ? this.union(type.of.filter((p) => p.t !== 'none')) : type;
  }

  private each(type: Type, read: (part: Known) => Type): Type {
    if (!type) return undefined;
    return type.t === 'union' ? this.union(type.of.filter((p) => p.t !== 'none').map(read)) : read(type);
  }

  private awaited(type: Type): Type {
    return this.each(type, (part) => {
      if (part.t === 'awaitable') return part.of;
      if (part.t === 'outside') return part;
      if (part.t !== 'instance') return undefined;
      // `def __await__(self): … return self`
      const above = this.find(part, '__await__');
      // (`await jobs.get()`, of asyncio's queue, whose `get` is typed as the other queues' is.)
      if (above === null) return part;
      if (above && 't' in above && above.t === 'awaitable') return above.of;
      const made = this.member(part, '__await__');
      return made?.t === 'function' ? this.awaitResult(made) : undefined;
    });
  }

  private awaitResult(made: Known & { t: 'function' }): Type {
    const fn = this.functionOf(made);
    if (fn && fn.returns >= 0) {
      const src = this.source(made.file)!;
      const node = src.typeAt(fn.returns);
      // `-> Generator[Any, None, Response]`
      if (node.k === 'name' && /(?:^|\.)Generator$/.test(node.name) && node.args[2]) return this.typeOf(made.file, src, fn.returns, node.args[2], this.withScope(made.env, made.file, src, fn.at));
    }
    return fn && fn.returned.length > 0 ? this.union(fn.returned.map((at) => (at < 0 ? NONE : this.expression(made.file, this.source(made.file)!, at).type))) : undefined;
  }

  private elementOf(type: Type): Type {
    return this.each(type, (part) => {
      switch (part.t) {
        case 'many': return part.of;
        case 'dict': return part.key;
        case 'tuple': return this.union(part.of);
        case 'outside': return part.name === 'str' || part.name === 'bytes' ? part : outside();
        case 'instance': {
          for (const name of ['__iter__', '__aiter__']) {
            const found = this.find(part, name);
            if (found && 't' in found) {
              if (found.t === 'outside') continue;
              return this.elementOf(found);
            }
            if (!found) continue;
            const iterator = this.calledMember(part, name);
            if (iterator && !(iterator.t === 'instance' && this.same(iterator, part))) return this.elementOf(iterator);
            return name === '__iter__' ? this.calledMember(part, '__next__') : this.awaited(this.calledMember(part, '__anext__'));
          }
          const item = this.find(part, '__getitem__');
          return item && !('t' in item) ? this.calledMember(part, '__getitem__') : undefined;
        }
        default: return undefined;
      }
    });
  }

  /** What `value.name()` gives, with no arguments read. */
  private calledMember(type: Known, name: string): Type {
    return this.result(this.member(type, name), null);
  }

  // ---- Modules ------------------------------------------------------------

  /** Whether a module is none of the project's: the standard library, or a package no folder or file here is named like. */
  private isOutside(module: string): boolean {
    if (module.startsWith('.')) return false;
    const head = module.split('.')[0]!;
    if (PYTHON_STDLIB_MODULES.has(head)) return true;
    if (!this.heads) {
      this.heads = new Set();
      for (const file of this.context.getAllFiles()) {
        if (!/\.pyi?$/.test(file)) continue;
        for (const part of file.replace(/\.pyi?$/, '').split('/')) this.heads.add(part);
      }
    }
    if (this.heads.has(head)) return false;
    // The project's own package, by the name its folder has elsewhere.
    return !(this.context.isIndexedFile?.('__init__.py') && module.includes('.') && this.context.isIndexedFile(`${module.split('.').slice(1).join('/')}.py`));
  }

  private moduleFile(module: string, from: string): string | null {
    return this.context.resolveModuleFile?.(module, from, 'python') ?? null;
  }

  private moduleType(module: string, from: string): Type {
    const file = this.moduleFile(module, from);
    if (!file && this.isOutside(module)) return outside(module);
    return { t: 'module', file, name: module, from };
  }

  private importedType(file: string, binding: PyBinding & { kind: 'import' }, seen: Set<string> = new Set()): Type {
    if (binding.imported === null) return this.moduleType(binding.module, file);
    const from = this.moduleFile(binding.module, file);
    if (from) return this.exported(from, binding.imported, seen);
    if (this.isOutside(binding.module)) return outside(binding.imported);
    // `from . import utils`, of a folder with no `__init__.py`.
    const inside = this.moduleFile(`${binding.module}${binding.module.endsWith('.') ? '' : '.'}${binding.imported}`, file);
    return inside ? { t: 'module', file: inside, name: binding.imported, from: file } : undefined;
  }

  /** What `name` is in a module, through the modules it takes names from. */
  private exported(file: string, name: string, seen: Set<string> = new Set()): Type {
    const key = `${file}\0${name}`;
    if (seen.has(key) || seen.size > 20) return undefined;
    seen.add(key);
    const src = this.source(file);
    if (!src) return undefined;
    const bindings = src.scopes[0]!.names.get(name);
    if (bindings && !this.starredAfter(file, src, name, bindings)) return this.union(this.standing(src, bindings).map((b) => (b.kind === 'import' ? this.importedType(file, b, seen) : this.bindingType(file, src, b))));
    for (const { module } of src.stars) {
      const from = this.moduleFile(module, file);
      const type = from ? this.exported(from, name, seen) : undefined;
      if (type) return type;
    }
    if (!/(?:^|\/)__init__\.pyi?$/.test(file)) return undefined;
    const inside = this.moduleFile(`.${name}`, file);
    return inside ? { t: 'module', file: inside, name, from: file } : undefined;
  }

  /** Of a name's bindings, those that may be in place once all of them have run. Of a function's overloads, the one that is run. */
  private standing(src: PySource, bindings: PyBinding[]): PyBinding[] {
    if (bindings.length === 1) return bindings;
    const made = bindings.filter((b) => b.kind !== 'def' || !isOverload(b.fn));
    if (made.length === 0) return bindings.slice(0, 1);
    for (let i = made.length - 1; i > 0; i--) {
      if (!made[i]!.elsewhere && made.every((b, k) => k >= i || b.elsewhere || src.within(b.block, made[i]!.block))) return made.filter((b, k) => k >= i || b.elsewhere);
    }
    return made;
  }

  /** Whether a `from … import *` below its last binding gives a module's name another value. */
  private starredAfter(file: string, src: PySource, name: string, bindings: PyBinding[]): boolean {
    const last = bindings[bindings.length - 1]!.at;
    return src.stars.some(({ module, at }) => {
      const from = at > last ? this.moduleFile(module, file) : null;
      return !!from && !name.startsWith('_') && this.moduleNames(from, name) !== null;
    });
  }

  // ---- Annotations --------------------------------------------------------

  private typeAt(file: string, at: number, env: Env): Type {
    const src = at >= 0 ? this.source(file) : null;
    return src ? this.typeOf(file, src, at, src.typeAt(at), env) : undefined;
  }

  /** What an annotation says, its names read where it stands. */
  private typeOf(file: string, src: PySource, at: number, node: PyTypeNode, env: Env): Type {
    return this.answers.deeper(() => {
      if (node.k === 'none') return NONE;
      if (node.k === 'union') return this.union(node.of.map((part) => this.typeOf(file, src, at, part, env)));
      if (node.k !== 'name') return undefined;
      const argument = (i: number): Type => node.args[i] && this.typeOf(file, src, at, node.args[i]!, env);
      if (env.has(node.name)) return env.get(node.name);
      if (/\.Self$/.test(node.name) && env.has('Self')) return env.get('Self');
      const [head, ...rest] = node.name.split('.');
      let found = src.lookup(head!, at);
      const own = { file, src, bindings: found?.bindings ?? [] };
      let where = own;
      const read = (part: PyTypeNode): Type => this.typeOf(file, src, at, part, env);
      if (!found) {
        const made = src.stars.length > 0 ? this.moduleNames(file, head!) : null;
        if (!made) return this.namedForm(node.name, argument, node, read);
        found = { scope: 0, bindings: made.bindings };
        where = made;
      } else if (found.scope === 0) {
        where = src.stars.length > 0 || found.bindings.length > 1 ? this.moduleNames(file, head!) ?? where : where;
        if (where !== own) found = { scope: 0, bindings: where.bindings };
      }
      return this.union(this.named(where.file, where.src, found.bindings, rest, env).map(({ type, alias }) => {
        if (alias || !type) return type;
        if (type.t === 'class') return { ...type, t: 'instance', args: node.args.map((_, i) => argument(i)) };
        return type.t === 'outside' ? this.namedForm(type.name, argument, node, read) : undefined;
      }));
    });
  }

  /** What a name, and the rest of a dotted one, means as a type: classes and outside names, and what aliases stand for. */
  private named(file: string, src: PySource, bindings: PyBinding[], rest: string[], env: Env, depth = 0): { type: Type; alias: boolean }[] {
    if (depth > 12) return [];
    return bindings.flatMap((b): { type: Type; alias: boolean }[] => {
      if (b.kind === 'class') {
        if (rest.length === 0) return [{ type: { t: 'class', file, at: b.at, args: [] }, alias: false }];
        return this.named(file, src, src.scopes[b.cls.scope]!.names.get(rest[0]!) ?? [], rest.slice(1), env, depth + 1);
      }
      if (b.kind === 'assign') return rest.length === 0 ? [{ type: this.alias(file, src, b, env), alias: true }] : [];
      if (b.kind !== 'import') return [];
      const path = b.imported === null ? rest : [b.imported, ...rest];
      return this.namedIn(b.module, file, path, env, depth + 1);
    });
  }

  private namedIn(module: string, from: string, path: string[], env: Env, depth: number): { type: Type; alias: boolean }[] {
    const file = this.moduleFile(module, from);
    if (!file && this.isOutside(module)) return [{ type: outside(path[path.length - 1] ?? module), alias: false }];
    if (path.length === 0) return [];
    const made = file ? this.moduleNames(file, path[0]!) : null;
    if (made) return this.named(made.file, made.src, made.bindings, path.slice(1), env, depth);
    return path.length > 1 && depth < 12 ? this.namedIn(`${module}${module.endsWith('.') ? '' : '.'}${path[0]}`, from, path.slice(1), env, depth + 1) : [];
  }

  /** What a module binds `name` to, itself or through a `from … import *`. */
  private moduleNames(file: string, name: string, seen: Set<string> = new Set()): { file: string; src: PySource; bindings: PyBinding[] } | null {
    const src = seen.has(file) || seen.size > 20 ? null : this.source(file);
    if (!src) return null;
    seen.add(file);
    const bindings = src.scopes[0]!.names.get(name);
    if (bindings && !this.starredAfter(file, src, name, bindings)) return { file, src, bindings: this.standing(src, bindings) };
    for (const { module } of src.stars) {
      const from = this.moduleFile(module, file);
      const made = from ? this.moduleNames(from, name, seen) : null;
      if (made) return made;
    }
    return null;
  }

  /** What `Name = Union[A, B]` stands for, or a `TypeVar`'s bound. */
  private alias(file: string, src: PySource, binding: PyBinding & { kind: 'assign' | 'with' | 'for' }, env: Env): Type {
    const at = binding.value;
    if (at < 0) return undefined;
    if (binding.path.length > 0) return this.instanceOf(this.bindingType(file, src, binding));
    let callee = at;
    while (src.is(callee + 1, '.')) callee += 2;
    if (src.is(callee + 1, '(')) {
      if (src.is(callee, 'NewType')) {
        const second = this.argumentsAt(src, callee + 1)[1];
        return second && this.typeAt(file, second.at, env);
      }
      if (!src.is(callee, 'TypeVar')) return src.is(callee, 'namedtuple') || src.is(callee, 'NamedTuple') || src.is(callee, 'TypedDict') ? outside() : undefined;
      const bound = this.argumentsAt(src, callee + 1).find((a) => a.name === 'bound');
      return bound && this.typeAt(file, bound.at, env);
    }
    return this.answers.once(`alias ${file}:${at}`, () => this.typeAt(file, at, NO_ENV));
  }

  /** A type of the language's or of a library's, by its name. */
  private namedForm(written: string, argument: (i: number) => Type, node: PyTypeNode & { k: 'name' }, read: (n: PyTypeNode) => Type): Type {
    const name = written.slice(written.lastIndexOf('.') + 1);
    const count = node.args.length;
    if (UNKNOWN_TYPES.has(name) || name === 'Self') return undefined;
    if (SAME_TYPE.has(name)) return count > 0 ? argument(0) : undefined;
    if (name === 'Union') return this.union(node.args.map(read));
    if (name === 'Callable') return { t: 'callable', of: argument(1) };
    if (MANY.has(name)) return many(name, argument(0));
    if (DICTS.has(name)) return { t: 'dict', key: argument(0), of: argument(1) };
    if (name === 'tuple' || name === 'Tuple') return count === 2 && node.args[1]!.k === 'unread' ? many('tuple', argument(0)) : { t: 'tuple', of: node.args.map(read) };
    if (AWAITABLES.has(name)) return { t: 'awaitable', of: argument(name === 'Coroutine' ? 2 : 0) };
    if (CONTEXTS.has(name)) return { t: 'context', of: argument(0) };
    if (name === 'type' || name === 'Type') return this.each(argument(0), (part) => (part.t === 'instance' ? { ...part, t: 'class' } : part.t === 'outside' ? part : undefined));
    const held = node.args.map(read);
    return held.every((t) => t && (t.t === 'outside' || t.t === 'none')) ? outside(name) : { t: 'holder', name, of: held };
  }

  // ---- Names --------------------------------------------------------------

  /** What binds `name` at a token. */
  private boundAt(src: PySource, name: string, at: number): { scope: number; bindings: PyBinding[] } | null | undefined {
    const found = src.lookup(name, at);
    // `run = staticmethod(run)` and `@run() def run(self)` in a class's body, before the body has a `run`.
    const early = found && src.scopes[found.scope]!.kind === 'class' && !found.bindings.some((b) => b.at < src.statementStart(at));
    return early ? src.lookup(name, at, found.scope) : found;
  }

  /** The type of the value `name` names at a token. */
  private identifier(file: string, src: PySource, at: number, name: string): Type {
    const found = this.boundAt(src, name, at);
    if (found?.scope === 0 && src.stars.length > 0 && this.starredAfter(file, src, name, found.bindings)) return this.exported(file, name);
    if (!found) {
      // What nothing binds is the language's, unless a module all names are taken from may have it.
      for (const { module } of src.stars) {
        const from = this.moduleFile(module, file);
        const type = from ? this.exported(from, name) : undefined;
        if (type) return type;
        if (!from && !this.isOutside(module)) return undefined;
      }
      return PYTHON_BUILTIN_NAMES.has(name) ? outside(name) : undefined;
    }
    const bindings = this.reaching(src, found, at);
    const type = this.union(bindings.map((b) => this.bindingType(file, src, b, at)));
    return this.narrowed(file, src, at, name, type, Math.max(...bindings.map((b) => b.at)));
  }

  /** The bindings of a name that may be the one in place at a token. */
  private reaching(src: PySource, found: { scope: number; bindings: PyBinding[] }, at: number): PyBinding[] {
    const { bindings } = found;
    if (bindings.length === 1) return bindings;
    let body = src.bodyAt(at);
    if (src.scopes[found.scope]!.kind === 'inner') body = found.scope;
    const block = src.blockAt(at);
    // From another function: what is in place once all have run, unless it says `global x` and sets it itself.
    if (body !== found.scope) {
      const own = bindings.filter((b) => b.elsewhere && b.at < at && src.bodyAt(b.at) === body && src.within(block, b.block));
      return own.length > 0 ? own.slice(-1) : this.standing(src, bindings);
    }
    const out: PyBinding[] = [];
    const statement = src.statementStart(at);
    const overloaded = bindings.some((b) => b.kind === 'def' && !isOverload(b.fn));
    for (let i = bindings.length - 1; i >= 0; i--) {
      const b = bindings[i]!;
      if (b.at >= at || (b.at >= statement && b.kind === 'assign')) continue;
      if (b.elsewhere) {
        out.push(b);
        continue;
      }
      if (overloaded && b.kind === 'def' && isOverload(b.fn)) continue;
      if (b.kind !== 'parameter' && src.exclusive(b.block, block)) continue;
      out.push(b);
      // One made on the way here stands; one in a block passed by may not have run.
      if (b.kind === 'parameter' || src.within(block, b.block)) return out;
    }
    // (None before it: a loop's later lines come round again.)
    return out.length > 0 ? out : bindings;
  }

  private bindingType(file: string, src: PySource, binding: PyBinding, at = -1): Type {
    switch (binding.kind) {
      case 'import': return this.importedType(file, binding);
      case 'class': return this.wrappedClass(file, src, binding);
      case 'def': return this.functionType(file, src, binding);
      case 'parameter': return this.answers.once(`name ${file}:${binding.fn.at}:${binding.index}`, () => this.parameterType(file, src, binding.fn, binding.index));
      case 'except': return this.answers.once(`name ${file}:${binding.at}`, () => this.instanceOf(this.expression(file, src, binding.value).type));
      case 'assign':
      case 'with':
      case 'for': {
        const written = binding.annotation >= 0 ? binding : this.annotated(src, binding, at);
        const value = this.answers.once(`name ${file}:${binding.at}`, () => this.valueType(file, src, binding));
        if (!written) return value;
        const declared = this.typeAt(file, written.annotation, this.scopeEnv(file, src, binding.at));
        // `store: Store = MemoryStore()` holds the latter, as far as what follows it goes.
        return at >= 0 && value?.t === 'instance' && src.bodyAt(at) === src.bodyAt(binding.at) ? value : declared ?? value;
      }
      default: return undefined;
    }
  }

  /** The declaration, `x: Foo`, of a name another statement gives a value. */
  private annotated(src: PySource, binding: PyBinding, at: number): { annotation: number } | undefined {
    const all = at >= 0 ? src.lookup(binding.name, at)?.bindings : undefined;
    const declared = all?.find((b) => b.kind === 'assign' && b.annotation >= 0);
    return declared?.kind === 'assign' ? declared : undefined;
  }

  private valueType(file: string, src: PySource, made: { kind: string; value: number; path: number[]; async: boolean }): Type {
    if (made.value < 0) return undefined;
    let type = this.expression(file, src, made.value).type;
    if (made.kind === 'for') type = this.elementOf(type);
    else if (made.kind === 'with') type = this.entered(type);
    for (const index of made.path) type = type && this.each(type, (part) => (part.t === 'tuple' ? part.of[index] : this.elementOf(part)));
    return type;
  }

  /** What `with value as x` gives `x`. */
  private entered(type: Type): Type {
    return this.each(type, (part) => {
      if (part.t === 'context') return part.of;
      if (part.t === 'outside') return part;
      if (part.t !== 'instance') return undefined;
      let library: Known | undefined;
      for (const name of ['__enter__', '__aenter__']) {
        const found = this.find(part, name);
        if (!found) continue;
        if ('t' in found) {
          library ??= found;
          continue;
        }
        const made = this.calledMember(part, name);
        return name === '__enter__' ? made : this.awaited(made);
      }
      // (Of a class a library defines: itself, as they do.)
      return library?.t === 'context' ? library.of : library && part;
    });
  }

  /** The instance a class makes. */
  private instanceOf(type: Type): Type {
    return this.each(type, (part) => {
      if (part.t === 'class') return { ...part, t: 'instance' };
      if (part.t === 'tuple') return this.union(part.of.map((p) => this.instanceOf(p)));
      return part.t === 'outside' ? part : undefined;
    });
  }

  private functionType(file: string, src: PySource, binding: PyBinding & { kind: 'def' }): Type {
    const scope = binding.fn.owner ? src.scopes[binding.fn.owner.scope]! : null;
    const all = (scope?.names.get(binding.name) ?? src.lookup(binding.name, binding.at)?.bindings ?? [binding]).flatMap((b) => (b.kind === 'def' && b.fn.scope !== undefined && !this.exclusiveDefs(src, b, binding) ? [b.fn.at] : []));
    return this.decorated(file, src, binding.fn, { t: 'function', file, at: this.overloads(src, all, binding.fn.at), env: NO_ENV });
  }

  private exclusiveDefs(src: PySource, a: PyBinding, b: PyBinding): boolean {
    return a !== b && src.exclusive(a.block, b.block);
  }

  /** A function's overloads and the one that is run, or that one alone. */
  private overloads(src: PySource, all: number[], at: number): number[] {
    const overloaded = all.filter((a) => a !== at && isOverload(src.functions.get(a)!));
    return [...overloaded, at];
  }

  /** What a function is once its decorators are through with it. */
  private decorated(file: string, src: PySource, fn: PyFunction, type: Known): Type {
    for (let i = fn.decorators.length - 1; i >= 0; i--) {
      const { name, at } = fn.decorators[i]!;
      const last = name.slice(name.lastIndexOf('.') + 1);
      if (PLAIN_DECORATORS.has(last) || PROPERTIES.has(last) || CONTEXT_DECORATORS.has(last)) continue;
      const key = `decorator ${file}:${at}`;
      const made = this.answers.once(key, () => {
        const by = this.expression(file, src, at).type;
        if (by?.t === 'outside') return by;
        const given = this.result(by, null);
        return given?.t === 'instance' ? given : undefined;
      });
      if (made?.t === 'instance') return made;
      if (made?.t === 'outside') return undefined;
    }
    return type;
  }

  /** A class, or the other one a function of the project's decorating it puts in its place. */
  private wrappedClass(file: string, src: PySource, binding: PyBinding & { kind: 'class' }): Type {
    for (const { name, at } of binding.cls.decorators) {
      if (/(?:^|\.)(?:dataclass|final|total_ordering|runtime_checkable|unique)$/.test(name)) continue;
      const made = this.answers.once(`decorator ${file}:${at}`, () => {
        const by = this.expression(file, src, at).type;
        return by?.t === 'function' ? this.result(by, null) : undefined;
      });
      if (made?.t === 'class') return made;
    }
    return { t: 'class', file, at: binding.at, args: [] };
  }

  private isProperty(fn: PyFunction): boolean {
    return fn.decorators.some((d) => PROPERTIES.has(d.name.slice(d.name.lastIndexOf('.') + 1)));
  }

  private isGetter(fn: PyFunction): boolean {
    return this.isProperty(fn) && !fn.decorators.some((d) => /\.(?:setter|deleter)$/.test(d.name));
  }

  private isStatic(fn: PyFunction): boolean {
    return fn.decorators.some((d) => d.name === 'staticmethod');
  }

  private isClassMethod(fn: PyFunction): boolean {
    return fn.decorators.some((d) => d.name === 'classmethod') || fn.name === '__new__' || fn.name === '__init_subclass__' || fn.name === '__class_getitem__';
  }

  private parameterType(file: string, src: PySource, fn: PyFunction, index: number): Type {
    const p = fn.parameters[index]!;
    if (index === 0 && fn.owner && !this.isStatic(fn) && p.star === 0) {
      return { t: this.isClassMethod(fn) ? 'class' : 'instance', file, at: fn.owner.at, args: [] };
    }
    if (p.annotation >= 0) {
      const type = this.typeAt(file, p.annotation, this.scopeEnv(file, src, fn.at));
      return p.star === 1 ? many('tuple', type) : p.star === 2 ? { t: 'dict', key: outside('str'), of: type } : type;
    }
    if (p.star > 0) return p.star === 1 ? many('tuple', undefined) : { t: 'dict', key: outside('str'), of: undefined };
    if (p.fallback >= 0) {
      const type = this.expression(file, src, p.fallback).type;
      if (type && type.t !== 'none') return type;
    }
    if (fn.owner) {
      // An override takes what the method it overrides does.
      for (const base of this.bases({ t: 'instance', file, at: fn.owner.at, args: [] })) {
        const found = base && (base.t === 'instance' || base.t === 'class') ? this.find(base, fn.name) : undefined;
        if (!found || 't' in found) continue;
        const above = found.bindings.find((b) => b.kind === 'def');
        const same = above?.kind === 'def' ? above.fn.parameters.findIndex((q) => q.name === p.name) : -1;
        if (above?.kind === 'def' && same > 0) return this.parameterType(found.owner.file, this.source(found.owner.file)!, above.fn, same);
      }
    }
    return this.fixture(file, src, fn, p.name);
  }

  private takesFixtures(fn: PyFunction): boolean {
    return !fn.lambda && (fn.name.startsWith('test') || isFixture(fn));
  }

  /** The value pytest gives a test's parameter: that of the fixture of its name. */
  private fixture(file: string, src: PySource, fn: PyFunction, name: string): Type {
    const made = this.fixtureNamed(file, src, fn, name);
    if (!made) return this.takesFixtures(fn) && PYTEST_FIXTURES.has(name) ? outside(name) : undefined;
    const type = this.result({ t: 'function', file: made.file, at: [made.fn.at], env: NO_ENV }, null);
    return made.fn.yielded.length > 0 ? this.elementOf(type) : made.fn.async ? this.awaited(type) : type;
  }

  /** The fixture a parameter names: of the test's class, its file, or the nearest conftest.py. */
  private fixtureNamed(file: string, src: PySource, fn: PyFunction, name: string): { file: string; fn: PyFunction } | null {
    if (!this.takesFixtures(fn)) return null;
    const among = (in_: string, bindings: PyBinding[] | undefined): { file: string; fn: PyFunction } | null => {
      const made = bindings?.find((b) => b.kind === 'def' && isFixture(b.fn) && b.fn !== fn);
      return made?.kind === 'def' ? { file: in_, fn: made.fn } : null;
    };
    const own = (fn.owner && among(file, src.scopes[fn.owner.scope]!.names.get(name))) ?? among(file, src.scopes[0]!.names.get(name));
    if (own) return own;
    for (let dir = file.split('/').slice(0, -1); ; dir = dir.slice(0, -1)) {
      const conftest = [...dir, 'conftest.py'].join('/');
      const from = conftest !== file && (this.context.isIndexedFile?.(conftest) ?? false) ? this.moduleNames(conftest, name) : null;
      const made = (from && among(from.file, from.bindings)) ?? this.pluginFixture(conftest, name, among);
      if (made || dir.length === 0) return made;
    }
  }

  /** One of the modules a conftest.py lists in `pytest_plugins`. */
  private pluginFixture<T>(conftest: string, name: string, among: (file: string, bindings: PyBinding[] | undefined) => T | null): T | null {
    const src = (this.context.isIndexedFile?.(conftest) ?? false) ? this.source(conftest) : null;
    const listed = src?.scopes[0]!.names.get('pytest_plugins')?.at(-1);
    if (!src || listed?.kind !== 'assign' || listed.value < 0) return null;
    const open = listed.value;
    for (let i = open; i < (src.is(open, '[') || src.is(open, '(') ? src.mate[open]! : open + 1); i++) {
      const module = src.stringAt(i);
      const file = module ? this.moduleFile(module, conftest) : null;
      const from = file && this.moduleNames(file, name);
      const made = from && among(from.file, from.bindings);
      if (made) return made;
    }
    return null;
  }

  /** What the type parameters written around a token stand for, with nothing said: their bounds. */
  private scopeEnv(file: string, src: PySource, at: number): Env {
    let env: Env = NO_ENV;
    for (let s = src.scopeAt(at); s >= 0; s = src.scopes[s]!.parent) {
      const { fn, cls } = src.scopes[s]!;
      for (const [name, bound] of (fn ?? cls)?.typeParameters ?? []) {
        if (env.has(name)) continue;
        if (env === NO_ENV) env = new Map();
        env.set(name, this.typeAt(file, bound, NO_ENV));
      }
      if (cls && !env.has('Self')) env = new Map([...env, ['Self', { t: 'instance', file, at: cls.at, args: [] } as Known]]);
    }
    const own = src.functions.get(at);
    if (own && own.typeParameters.size > 0) env = new Map([...env, ...[...own.typeParameters].map(([n, bound]) => [n, this.typeAt(file, bound, env)] as const)]);
    return env;
  }

  // ---- What `isinstance` settles ------------------------------------------

  /** The type of `path`, a name or `self.name`, where a test around it or before it holds. `since`: the token its value was given at. */
  private narrowed(file: string, src: PySource, at: number, path: string, type: Type, since: number): Type {
    if (type && type.t !== 'union' && type.t !== 'instance' && type.t !== 'outside') return type;
    const parts = path.split('.');
    /** The classes `isinstance(path, …)` at `i` names, past it at `end`. */
    const tested = (i: number): { as: Type; end: number } | undefined => {
      if (!src.is(i, 'isinstance') || !src.is(i + 1, '(')) return undefined;
      let k = i + 2;
      for (let p = 0; p < parts.length; p++) {
        if (p > 0 && !src.is(k++, '.')) return undefined;
        if (!src.is(k++, parts[p]!)) return undefined;
      }
      return src.is(k, ',') ? { as: this.instanceOf(this.expression(file, src, k + 1).type), end: src.next(i + 1) } : undefined;
    };
    const apply = (test: PyTest): void => {
      const negated = src.is(test.from, 'not');
      for (let i = test.from; i < test.to; i = src.next(i)) {
        if (src.is(i, 'or') && (test.holds || i > test.from)) {
          // `if not isinstance(x, A) or …: return` settles each part; `if isinstance(x, A) or …` none.
          if (test.holds) return;
        }
        if (src.is(i, 'and') && !test.holds) return;
      }
      for (let i = test.from; i < test.to; i = src.next(i)) {
        const found = tested(i);
        if (!found) continue;
        const not = src.is(i - 1, 'not') && i - 1 >= test.from;
        if (not !== test.holds) {
          type = this.fit(type, found.as) ?? type;
        } else if (!negated || i - 1 === test.from) {
          const as = found.as;
          if (type?.t === 'union' && as) type = this.union(type.of.filter((p) => !(as.t === 'union' ? as.of : [as]).some((a) => this.same(a, p)))) ?? type;
        }
      }
    };
    // In the same expression: `isinstance(x, A) and x.run()`, `x.run() if isinstance(x, A) else …`.
    const start = src.statementStart(at);
    for (let k = at - 1, hops = 0; k > start && hops < 60; hops++) {
      if (src.is(k, 'and') && src.is(k - 1, ')')) {
        const found = tested(src.mate[k - 1]! - 1);
        if (found && !src.is(src.mate[k - 1]! - 2, 'not')) return this.fit(type, found.as) ?? type;
      }
      if (src.is(k, 'or') || src.is(k, 'if') || src.is(k, 'else')) break;
      const mate = src.mate[k]!;
      k = mate >= 0 && mate < k ? mate - 1 : k - 1;
    }
    for (let k = at + 1, hops = 0; k < src.count && hops < 60; k = src.next(k), hops++) {
      if (src.is(k, ')') || src.is(k, ']') || src.is(k, '}') || src.is(k, ',') || src.is(k, 'else') || src.is(k, ':') || src.is(k, '=') || src.line(k) > src.line(k - 1) + 1) break;
      if (!src.is(k, 'if')) continue;
      const found = tested(k + 1);
      if (found) return this.fit(type, found.as) ?? type;
      break;
    }
    const tests: PyTest[] = [];
    const from = src.scopes[src.bodyAt(at)]!.from;
    for (let b = src.blockAt(at); b >= 0; b = src.blocks[b]!.parent) {
      for (const test of src.blocks[b]!.settled) if (test.since <= at && test.since > since && test.from >= from) tests.push(test);
      for (const test of src.blocks[b]!.tests) if (test.to > since && test.to < at) tests.push(test);
    }
    for (const test of tests.sort((a, b) => a.from - b.from)) if (test.to - test.from < 200) apply(test);
    return type;
  }

  /** A type seen to be `as`: the parts of it that are, or `as` itself. */
  private fit(type: Type, as: Type): Type {
    if (!as || as.t === 'outside') return as ?? type;
    const wanted = as.t === 'union' ? as.of : [as];
    const parts = type?.t === 'union' ? type.of : type ? [type] : [];
    const fitting = parts.filter((p) => p.t === 'instance' && wanted.some((w) => w.t === 'instance' && this.derives(p, w)));
    return fitting.length > 0 ? this.union(fitting) : as;
  }

  private derives(type: Known & { t: 'instance' | 'class' }, from: Instance, depth = 0): boolean {
    if (this.same({ ...type, t: 'class' }, { ...from, t: 'class' })) return true;
    return depth < 12 && this.bases(type).some((b) => b && (b.t === 'instance' || b.t === 'class') && this.derives(b, from, depth + 1));
  }

  // ---- Members ------------------------------------------------------------

  /** What a class's type parameters stand for in `type`. */
  private envOf(type: Instance, self: Known): Env {
    const src = this.source(type.file)!;
    const cls = src.classes.get(type.at)!;
    const env: Env = new Map();
    const names = [...cls.typeParameters.keys()];
    if (names.length === 0) {
      for (const base of cls.bases) {
        const node = src.typeAt(base);
        if (node.k !== 'name') continue;
        const generic = /(?:^|\.)(?:Generic|Protocol)$/.test(node.name);
        for (const arg of node.args) {
          if (arg.k !== 'name' || arg.args.length > 0 || names.includes(arg.name)) continue;
          if (generic || this.isTypeVariable(type.file, src, arg.name, cls.at)) names.push(arg.name);
        }
        if (generic) break;
      }
    }
    names.forEach((name, i) => {
      // (`class Box[T]` is its own `T`, whatever else the file calls so.)
      if (type.args[i] || cls.typeParameters.has(name)) env.set(name, type.args[i]);
    });
    env.set('Self', self.t === 'class' ? { ...self, t: 'instance' } : self);
    return env;
  }

  private isTypeVariable(file: string, src: PySource, name: string, at: number): boolean {
    const binding = src.lookup(name, at)?.bindings[0];
    if (binding?.kind === 'assign') return src.is(binding.value, 'TypeVar') || src.is(binding.value + 2, 'TypeVar');
    if (binding?.kind !== 'import' || binding.imported === null) return false;
    const from = this.moduleFile(binding.module, file);
    const other = from ? this.source(from) : null;
    const made = other?.scopes[0]!.names.get(binding.imported)?.[0];
    return made?.kind === 'assign' && (other!.is(made.value, 'TypeVar') || other!.is(made.value + 2, 'TypeVar'));
  }

  /** What a class derives from, as instances or classes as `type` is; undefined for what can't be read. */
  private bases(type: Instance, self: Known = type): Type[] {
    const src = this.source(type.file);
    const cls = src?.classes.get(type.at);
    if (!src || !cls) return [undefined];
    const env = this.envOf(type, self);
    const out: Type[] = [];
    for (const at of cls.bases) {
      const node = src.typeAt(at);
      let base = node.k === 'name' ? this.typeOf(type.file, src, at, node, env) : undefined;
      // (Of several it may be, as where an `if` gives another: each, the last first.)
      const all = base?.t === 'union' ? [...base.of].reverse() : base ? [base] : [];
      if (all.some((b) => b.t === 'instance')) {
        out.push(...all.map((b) => (b.t === 'instance' && type.t === 'class' ? { ...b, t: 'class' as const } : b)));
        continue;
      }
      if (node.k === 'name' && env.has(node.name)) {
        out.push(undefined);
        continue;
      }
      if (node.k === 'name' && /(?:^|\.)(?:Generic|Protocol|object|ABC)$/.test(node.name)) continue;
      // `class Foo(make_base()):`
      base ??= this.answers.once(`base ${type.file}:${at}`, () => this.instanceOf(this.expression(type.file, src, at).type));
      out.push(base?.t === 'instance' && type.t === 'class' ? { ...base, t: 'class' } : base);
    }
    return out;
  }

  /**
   * Where `name` is on a value: what the nearest class binds or sets, a type
   * none of the project's that may have it, null for nowhere, undefined when
   * that can't be told.
   */
  private find(type: Known, name: string, self: Known = type, seen = new Set<string>()): Found | Known | null | undefined {
    if (type.t === 'super') {
      const all = this.bases({ t: type.self.t === 'class' ? 'class' : 'instance', file: type.file, at: type.at, args: [] }, type.self);
      return this.findIn(all, name, type.self, seen);
    }
    if (type.t !== 'instance' && type.t !== 'class') return type;
    const key = `${type.file}:${type.at}`;
    if (seen.has(key) || seen.size > 40) return null;
    seen.add(key);
    const src = this.source(type.file);
    const cls = src?.classes.get(type.at);
    if (!src || !cls) return undefined;
    const bindings = src.scopes[cls.scope]!.names.get(name) ?? [];
    const attributes = cls.attributes.get(name) ?? [];
    if (bindings.length > 0 || attributes.length > 0) return { owner: type, bindings, attributes };
    const above = this.findIn(this.bases(type, self), name, self, seen);
    // A class that answers for any name.
    if (!above && name !== '__getattr__' && type.t === 'instance' && !name.startsWith('__')) {
      const any = src.scopes[cls.scope]!.names.has('__getattr__');
      if (any) return undefined;
    }
    return above;
  }

  private findIn(bases: Type[], name: string, self: Known, seen: Set<string>): Found | Known | null | undefined {
    let answer: Known | null | undefined = null;
    for (const [i, base] of bases.entries()) {
      const found = base ? this.find(base, name, self, seen) : undefined;
      if (found && !('t' in found)) {
        // `class Process(Base, Async)`, where `Async` too is a `Base`: what it overrides comes first.
        for (const later of bases.slice(i + 1)) {
          if ((later?.t !== 'instance' && later?.t !== 'class') || !this.derives(later, { ...found.owner, t: 'instance' })) continue;
          const nearer = this.find(later, name, self);
          if (nearer && !('t' in nearer) && !this.same(nearer.owner, found.owner)) return nearer;
        }
        return found;
      }
      if (found === undefined) answer = undefined;
      else if (found && answer === null) answer = found;
    }
    return answer;
  }

  /** The type of `value.name`. */
  private member(type: Known, name: string): Type {
    return this.answers.deeper(() => {
      switch (type.t) {
        case 'union': return this.each(type, (part) => this.member(part, name));
        case 'instance':
        case 'class':
        case 'super': {
          if (name === '__class__') return type.t === 'instance' ? { ...type, t: 'class' } : undefined;
          if (name === '__dict__') return { t: 'dict', key: outside('str'), of: undefined };
          const found = this.find(type, name);
          if (!found) return undefined;
          if (!('t' in found)) return this.foundType(found, name, type.t === 'super' ? type.self : type);
          // (What a library's class may have, its subclass may be given too: Django's `Site.objects` makes `Site`s.)
          return found.t !== 'outside' ? this.member(found, name) : this.isForeign(found) ? undefined : outside();
        }
        case 'module': {
          if (type.file) {
            const own = this.exported(type.file, name);
            if (own) return own;
          }
          const module = `${type.name}.${name}`;
          const file = this.moduleFile(module, type.from);
          if (file) return { t: 'module', file, name: module, from: type.from };
          return type.file ? undefined : { t: 'module', file: null, name: module, from: type.from };
        }
        case 'many':
        case 'dict':
        case 'tuple':
        case 'awaitable':
        case 'holder':
        case 'context': return { t: 'builtin', on: type, name };
        case 'outside': return outside(type.name === 'dict' || type.name === 'str' ? `${type.name}.${name}` : name);
        case 'function': return outside();
        default: return undefined;
      }
    });
  }

  private foundType(found: Found, name: string, self: Known): Type {
    const { owner, bindings, attributes } = found;
    const src = this.source(owner.file)!;
    const env = this.envOf(owner, self);
    const last = bindings[bindings.length - 1];
    if (last?.kind === 'def') {
      const type = this.functionType(owner.file, src, last);
      if (type?.t !== 'function') return type;
      const method = { ...type, self, env };
      const getter = bindings.find((b) => b.kind === 'def' && this.isGetter(b.fn));
      if (getter?.kind !== 'def') return method;
      return self.t === 'class' ? outside('property') : this.result({ ...method, at: [getter.fn.at] }, null);
    }
    if (last?.kind === 'class' || last?.kind === 'import') return this.bindingType(owner.file, src, last);
    const written = [...bindings, ...attributes].find((b) => 'annotation' in b && b.annotation >= 0);
    let type = written && 'annotation' in written ? this.typeAt(owner.file, written.annotation, this.withScope(env, owner.file, src, written.at)) : undefined;
    if (!type) {
      if (last && self.t === 'class' && this.isEnum(owner)) return { ...owner, t: 'instance' };
      type = this.answers.once(`attribute ${owner.file}:${owner.at}.${name}`, () => this.union([
        ...bindings.map((b) => this.bindingType(owner.file, src, b)),
        ...attributes.map((a) => this.valueType(owner.file, src, a)),
      ]));
    }
    // A descriptor gives what its `__get__` does.
    if (type?.t === 'instance' && last && self.t === 'instance') {
      const get = this.find(type, '__get__');
      if (get && !('t' in get)) return this.calledMember(type, '__get__');
    }
    return type;
  }

  private withScope(env: Env, file: string, src: PySource, at: number): Env {
    const around = this.scopeEnv(file, src, at);
    return around === NO_ENV ? env : new Map([...around, ...env]);
  }

  private isEnum(type: Instance, depth = 0): boolean {
    return depth < 8 && this.bases(type).some((b) => (b?.t === 'outside' && ENUMS.has(b.name)) || ((b?.t === 'class' || b?.t === 'instance') && this.isEnum(b, depth + 1)));
  }

  // ---- Expressions --------------------------------------------------------

  /** The type of the expression at `i`, and the token past what was read of it. */
  private expression(file: string, src: PySource, i: number): { type: Type; end: number } {
    if (!this.answers.enter()) return { type: undefined, end: src.count };
    try {
      const yes = this.either(file, src, i);
      if (src.is(yes.end, 'if')) {
        const test = this.either(file, src, yes.end + 1);
        if (!src.is(test.end, 'else')) return yes;
        const no = this.expression(file, src, test.end + 1);
        return { type: this.union([yes.type, no.type]), end: no.end };
      }
      // `a, b` with no brackets.
      if (src.is(yes.end, ',') && this.isTuple(src, i)) {
        const of = [yes.type];
        let end = yes.end;
        while (src.is(end, ',') && of.length < 12) {
          const next = this.either(file, src, end + 1);
          of.push(next.type);
          if (next.end <= end + 1) break;
          end = next.end;
        }
        return { type: { t: 'tuple', of }, end };
      }
      return yes;
    } finally {
      this.answers.leave();
    }
  }

  /** Whether a `,` after the expression at `i` makes a tuple of it: it is a statement's whole value. */
  private isTuple(src: PySource, i: number): boolean {
    return src.is(i - 1, '=') ? src.statementStart(i) === src.statementStart(i - 1) && this.unbracketed(src, i) : src.is(i - 1, 'return') || src.is(i - 1, 'yield') || (src.is(i - 1, 'in') && this.unbracketed(src, i));
  }

  private unbracketed(src: PySource, i: number): boolean {
    for (let k = src.statementStart(i); k < i; k = src.next(k)) if (src.mate[k]! > i) return false;
    return true;
  }

  /** `a and b or c`, `not a`, comparisons and arithmetic. */
  private either(file: string, src: PySource, i: number): { type: Type; end: number } {
    let { type, end } = this.operand(file, src, i);
    while (end < src.count) {
      if (src.is(end, 'or')) {
        const right = this.operand(file, src, end + 1);
        type = this.union([this.withoutNone(type), right.type]);
        end = right.end;
      } else if (src.is(end, 'and')) {
        ({ type, end } = this.operand(file, src, end + 1));
      } else {
        break;
      }
    }
    return { type, end };
  }

  private operand(file: string, src: PySource, i: number): { type: Type; end: number } {
    if (src.is(i, 'not')) return { type: outside('bool'), end: this.operand(file, src, i + 1).end };
    let { type, end } = this.unary(file, src, i);
    while (end < src.count) {
      const word = src.word(end);
      if (src.kinds[end]! > 2) break;
      if (COMPARISONS.has(word)) {
        let at = end + 1;
        if (src.is(at, 'not') || src.is(at, 'in')) at++;
        end = this.unary(file, src, at).end;
        type = outside('bool');
      } else if (OPERATORS[word]) {
        const right = this.unary(file, src, end + 1);
        const method = OPERATORS[word]!;
        type = this.each(type, (part) => {
          if (part.t !== 'instance' && part.t !== 'class') return part;
          const found = this.find(part, method);
          return found && !('t' in found) ? this.calledMember(part, method) : undefined;
        });
        end = right.end;
      } else {
        break;
      }
    }
    return { type, end };
  }

  private unary(file: string, src: PySource, i: number): { type: Type; end: number } {
    if (src.is(i, '-') || src.is(i, '+') || src.is(i, '~')) return this.unary(file, src, i + 1);
    if (src.is(i, '*')) {
      const inner = this.unary(file, src, i + 1);
      return { type: this.elementOf(inner.type), end: inner.end };
    }
    if (src.is(i, 'await')) {
      const inner = this.unary(file, src, i + 1);
      return { type: this.awaited(inner.type), end: inner.end };
    }
    return this.chain(file, src, i);
  }

  private chainsOf(file: string): Chains<Known> {
    let chains = this.chains.get(file);
    if (!chains) this.chains.set(file, (chains = new Chains()));
    return chains;
  }

  /** Read the chain `a.b(…)[0].c` that starts at `i`, up to the link asked by `until`. */
  private chain(file: string, src: PySource, i: number, until = Infinity): { type: Type; end: number; met: boolean } {
    const first = { at: i, end: this.operandEnd(src, i), type: () => this.primary(file, src, i) };
    return readChain(this.answers, this.chainsOf(file), file, i, until, first, (at) => this.link(file, src, i, at));
  }

  /** What the token at `at` does to the value before it, in the chain that starts at `i`: `.name`, `[key]` and a call are links. */
  private link(file: string, src: PySource, i: number, at: number): ChainLink<Known> | null {
    if (src.is(at, '.') && src.isId(at + 1)) {
      const type = (value: Type): Type => {
        const on = this.withoutNone(value);
        const made = on && this.member(on, src.word(at + 1));
        // `self.stream` where `isinstance(self.stream, Stream)` holds.
        return at === i + 1 && src.isName(i) ? this.narrowed(file, src, i, `${src.word(i)}.${src.word(at + 1)}`, this.setBefore(file, src, i) ?? made, 0) : made;
      };
      return { at: at + 1, end: at + 2, type };
    }
    if (src.is(at, '(')) return { at, end: src.next(at), type: (on) => on && this.called(file, src, this.withoutNone(on), at) };
    if (src.is(at, '[')) return { at, end: src.next(at), type: (on) => on && this.indexed(file, src, at, on) };
    return null;
  }

  /** What the statements before it, in the same function, set `self.name` to. */
  private setBefore(file: string, src: PySource, i: number): Type {
    const body = src.bodyAt(i);
    const fn = src.scopes[body]!.fn;
    if (!fn?.owner || !src.is(i, fn.parameters[0]?.name ?? '')) return undefined;
    const block = src.blockAt(i);
    const statement = src.statementStart(i);
    const set = fn.owner.attributes.get(src.word(i + 2))?.filter((a) => a.at < statement && a.at > fn.at && src.bodyAt(a.at) === body);
    const last = set?.[set.length - 1];
    if (!last || !src.within(block, src.blockAt(last.at))) return undefined;
    const type = this.answers.once(`set ${file}:${last.at}`, () => this.valueType(file, src, last));
    return type?.t === 'instance' ? type : undefined;
  }

  private indexed(file: string, src: PySource, open: number, type: Known): Type {
    const key = open + 1;
    const sliced = src.next(open) - 1 > key && this.hasColon(src, open);
    return this.each(type, (part) => {
      switch (part.t) {
        case 'many': return sliced ? part : part.of;
        case 'dict': return part.of;
        case 'tuple': return sliced ? many('tuple', this.union(part.of)) : src.kinds[key] === PY_NUMBER && src.mate[open] === key + 1 ? part.of[Number(src.word(key))] : this.union(part.of);
        case 'outside': return this.handsOver(file, src, [{ at: key }]) ? undefined : outside();
        case 'class': {
          if (this.isEnum(part)) return { ...part, t: 'instance' };
          const at = src.typeAt(key);
          return { ...part, args: [this.typeOf(file, src, key, at, NO_ENV)] };
        }
        case 'instance': {
          const found = this.find(part, '__getitem__');
          if (found && 't' in found) return this.isForeign(found) ? undefined : found.t === 'outside' ? outside() : this.indexed(file, src, open, found);
          const made = this.member(part, '__getitem__');
          return made?.t === 'function' ? this.result(made, { file, src, open }) : undefined;
        }
        default: return undefined;
      }
    });
  }

  private hasColon(src: PySource, open: number): boolean {
    for (let i = open + 1; i < src.mate[open]!; i = src.next(i)) if (src.is(i, ':')) return true;
    return false;
  }

  /** The token past a chain's first operand. */
  private primaryEnd(src: PySource, i: number): number {
    const end = src.next(i);
    // (`'a' 'b'` is one string.)
    if (src.kinds[i] === PY_STRING || src.kinds[i] === PY_FSTRING) {
      let at = end;
      while (src.kinds[at] === PY_STRING || (src.kinds[at] === PY_FSTRING && src.mate[at]! > at)) at = src.next(at);
      return at;
    }
    return end;
  }

  /** As primaryEnd, a `lambda` with its body. */
  private operandEnd(src: PySource, i: number): number {
    const fn = src.is(i, 'lambda') ? src.functions.get(i) : undefined;
    return fn ? src.scopes[fn.scope]!.to : this.primaryEnd(src, i);
  }

  private primary(file: string, src: PySource, i: number): Type {
    const kind = src.kinds[i];
    if (kind === PY_STRING || kind === PY_FSTRING) return outside(/^[rR]?[bB]/.test(src.word(i)) ? 'bytes' : 'str');
    if (kind === PY_NUMBER) return outside('int');
    if (src.is(i, '(')) return this.bracketed(file, src, i);
    if (src.is(i, '[')) return many('list', this.bracketElement(file, src, i));
    if (src.is(i, '{')) {
      if (src.mate[i] === i + 1) return { t: 'dict', key: undefined, of: undefined };
      const key = this.expression(file, src, i + 1);
      if (!src.is(key.end, ':')) return src.is(i + 1, '**') ? { t: 'dict', key: undefined, of: undefined } : many('set', this.bracketElement(file, src, i));
      return { t: 'dict', key: key.type, of: this.expression(file, src, key.end + 1).type };
    }
    if (kind !== PY_ID) return undefined;
    const word = src.word(i);
    if (word === 'None') return NONE;
    if (word === 'True' || word === 'False') return outside('bool');
    if (word === 'lambda') {
      const fn = src.functions.get(i);
      return fn && { t: 'function', file, at: [i], env: NO_ENV };
    }
    if (PY_KEYWORDS.has(word)) return undefined;
    return this.identifier(file, src, i, word);
  }

  /** What stands in parentheses: a value, a tuple, a generator. */
  private bracketed(file: string, src: PySource, i: number): Type {
    const close = src.mate[i]!;
    if (close === i + 1) return { t: 'tuple', of: [] };
    const from = src.isName(i + 1) && src.is(i + 2, ':=') ? i + 3 : i + 1;
    const first = this.expression(file, src, from);
    if (src.is(first.end, 'for') || src.is(first.end, 'async')) return many('Generator', first.type);
    if (!src.is(first.end, ',')) return first.type;
    const of: Type[] = [first.type];
    for (let at = first.end + 1; at < close && of.length < 12;) {
      const next = this.expression(file, src, at);
      of.push(next.type);
      if (!src.is(next.end, ',')) break;
      at = next.end + 1;
    }
    return { t: 'tuple', of };
  }

  private bracketElement(file: string, src: PySource, i: number): Type {
    const of: Type[] = [];
    for (let at = i + 1; at < src.mate[i]! && of.length < 4;) {
      const { type, end } = this.expression(file, src, at);
      of.push(type);
      if (!src.is(end, ',')) break;
      at = end + 1;
    }
    return this.union(of);
  }

  // ---- Calls --------------------------------------------------------------

  /** Where each argument of the call at `open` starts, and its name when it is given by one. */
  private argumentsAt(src: PySource, open: number): { at: number; name: string | null; star: boolean }[] {
    const out: { at: number; name: string | null; star: boolean }[] = [];
    const close = src.mate[open]!;
    for (let i = open + 1; i < close;) {
      const named = src.isId(i) && src.is(i + 1, '=');
      const star = src.is(i, '*') || src.is(i, '**');
      out.push({ at: named ? i + 2 : star ? i + 1 : i, name: named ? src.word(i) : null, star });
      let lambda = false;
      while (i < close && (lambda || !src.is(i, ','))) {
        if (src.is(i, 'lambda')) lambda = true;
        else if (src.is(i, ':')) lambda = false;
        i = src.next(i);
      }
      i++;
    }
    return out;
  }

  private called(file: string, src: PySource, callee: Type, open: number): Type {
    return this.answers.deeper(() => this.each(callee, (part) => {
      switch (part.t) {
        case 'class': return { ...part, t: 'instance' };
        case 'function': return this.result(part, { file, src, open });
        case 'instance': {
          const call = this.find(part, '__call__');
          if (call && 't' in call) return this.isForeign(call) ? undefined : outside();
          return this.result(this.member(part, '__call__'), { file, src, open });
        }
        case 'callable': return part.of;
        case 'builtin': return this.builtinResult(part.on, part.name, file, src, open);
        case 'outside': return this.outsideResult(part.name, file, src, open);
        default: return undefined;
      }
    }));
  }

  private functionOf(type: Known & { t: 'function' }): PyFunction | undefined {
    return this.source(type.file)?.functions.get(type.at[type.at.length - 1]!);
  }

  /** What a function returns to a call, or with no call read. */
  private result(type: Type, call: { file: string; src: PySource; open: number } | null): Type {
    if (type?.t === 'callable') return type.of;
    if (type?.t !== 'function') return type?.t === 'outside' ? outside() : undefined;
    const src = this.source(type.file);
    if (!src) return undefined;
    const fns = type.at.map((at) => src.functions.get(at)!);
    const fn = (call && fns.length > 1 ? this.chosen(type, fns, call) : undefined) ?? fns[fns.length - 1];
    if (!fn) return undefined;
    if (fn.lambda) return this.answers.once(`result ${type.file}:${fn.at}`, () => this.expression(type.file, src, fn.returned[0]!).type);
    const self = type.self;
    let env = this.withScope(type.env, type.file, src, fn.at);
    if (fn.returns >= 0) {
      env = this.inferred(type, fn, env, call);
      const made = this.typeAt(type.file, fn.returns, env);
      return this.wrapped(fn, made);
    }
    if (fn.returned.length === 0 && fn.yielded.length === 0) return this.wrapped(fn, NONE);
    // `return self` is whoever it was called on, a subclass's instance too.
    const own = fn.parameters[0]?.name;
    const itself = (at: number): boolean => at >= 0 && src.is(at, own ?? '') && !src.is(at + 1, '.') && !src.is(at + 1, '(');
    // (Or `return copy.copy(self)`.)
    const copied = (at: number): number => (at >= 0 && src.is(at, 'copy') ? at + (src.is(at + 1, '.') ? 4 : 2) : at);
    const fluent = self && fn.returned.length > 0 && fn.returned.every((at) => itself(at) || (copied(at) !== at && src.is(copied(at) - 1, '(') && src.is(copied(at) + 1, ')') && itself(copied(at))));
    const makes = self && fn.returned.length > 0 && fn.returned.every((at) => at >= 0 && src.is(at, own ?? '') && src.is(at + 1, '(') && !src.is(src.next(at + 1), '.') && !src.is(src.next(at + 1), '('));
    const made = fluent ? self : makes ? this.called(type.file, src, self, fn.returned[0]! + 1) : this.answers.once(`result ${type.file}:${fn.at}`, () => (fn.yielded.length > 0
      ? many('Generator', this.union(fn.yielded.map((at) => (at < 0 ? NONE : fn.yieldsFrom ? this.elementOf(this.expression(type.file, src, at).type) : this.expression(type.file, src, at).type))))
      : fn.returned.length > 12 ? undefined : this.union(fn.returned.map((at) => (at < 0 ? NONE : this.expression(type.file, src, at).type)))));
    return this.wrapped(fn, made);
  }

  /** A result as the call gives it: awaited still, or entered with `with`. */
  private wrapped(fn: PyFunction, made: Type): Type {
    if (fn.decorators.some((d) => CONTEXT_DECORATORS.has(d.name.slice(d.name.lastIndexOf('.') + 1)))) return { t: 'context', of: this.elementOf(made) };
    return fn.async && fn.yielded.length === 0 ? { t: 'awaitable', of: made } : made;
  }

  /** Of a function's overloads, the first that takes what the call gives. */
  private chosen(type: Known & { t: 'function' }, fns: PyFunction[], call: { file: string; src: PySource; open: number }): PyFunction | undefined {
    if (!call.src.is(call.open, '(')) return undefined;
    const declared = this.source(type.file)!;
    const given = this.argumentsAt(call.src, call.open);
    if (given.some((a) => a.star)) return undefined;
    const overloaded = fns.slice(0, -1);
    return overloaded.find((fn) => {
      const bound = fn.owner && !this.isStatic(fn) ? 1 : 0;
      const parameters = fn.parameters.slice(bound);
      const positional = parameters.filter((p) => p.star === 0 && !p.keywordOnly);
      const taken = new Set<string>();
      let index = 0;
      for (const argument of given) {
        const p = argument.name !== null ? parameters.find((q) => q.name === argument.name) ?? parameters.find((q) => q.star === 2) : positional[index++] ?? parameters.find((q) => q.star === 1);
        if (!p) return false;
        taken.add(p.name);
        if (p.annotation < 0 || p.star > 0) continue;
        const wanted = this.typeAt(type.file, p.annotation, type.env);
        const value = this.expression(call.file, call.src, argument.at).type;
        const literal = declared.typeAt(p.annotation);
        if (literal.k === 'name' && /(?:^|\.)Literal$/.test(literal.name) && !this.allowed(declared, p.annotation, call.src, argument.at)) return false;
        if (wanted && value && !this.accepts(wanted, value)) return false;
      }
      return parameters.every((p) => p.star > 0 || p.fallback >= 0 || taken.has(p.name));
    });
  }

  /** Whether the value at `at` is among those a `Literal[…]` lists. */
  private allowed(declared: PySource, annotation: number, src: PySource, at: number): boolean {
    let open = annotation;
    while (!declared.is(open, '[') && open < annotation + 6) open++;
    const text = src.stringAt(at) ?? src.word(at);
    for (let i = open + 1; i < (declared.mate[open] ?? 0); i++) if ((declared.stringAt(i) ?? declared.word(i)) === text) return true;
    return false;
  }

  private accepts(wanted: Known, value: Known): boolean {
    const parts = wanted.t === 'union' ? wanted.of : [wanted];
    const values = value.t === 'union' ? value.of : [value];
    return values.every((v) => parts.some((w) => {
      if (w.t === 'none' || v.t === 'none') return w.t === v.t;
      if (w.t === 'instance' && v.t === 'instance') return this.derives(v, w) || this.bases(v).includes(undefined);
      if (w.t === 'outside' && v.t === 'outside') return !v.name || !BASIC.has(v.name) || !BASIC.has(w.name) || v.name === w.name || (v.name === 'int' && (w.name === 'float' || w.name === 'bool')) || (v.name === 'bool' && w.name === 'int');
      return w.t === v.t || !(w.t === 'instance' || v.t === 'instance' || BASIC.has((w as { name?: string }).name ?? '') || BASIC.has((v as { name?: string }).name ?? ''));
    }));
  }

  /** What a call's arguments say the type variables of a function stand for. */
  private inferred(type: Known & { t: 'function' }, fn: PyFunction, env: Env, call: { file: string; src: PySource; open: number } | null): Env {
    const src = this.source(type.file)!;
    const own = fn.owner && !this.isStatic(fn) ? fn.parameters[0] : undefined;
    const variables = new Map<string, Type>();
    // `def __enter__(self: T) -> T`
    if (own && own.annotation >= 0 && type.self) this.match(src.typeAt(own.annotation), type.self, variables);
    if (call?.src.is(call.open, '(')) {
      let index = own ? 1 : 0;
      for (const argument of this.argumentsAt(call.src, call.open)) {
        const p = argument.star ? undefined : argument.name !== null ? fn.parameters.find((q) => q.name === argument.name) : fn.parameters[index++];
        if (!p || p.annotation < 0 || p.star > 0) continue;
        const node = src.typeAt(p.annotation);
        if (!this.variableIn(type.file, src, fn, node)) continue;
        this.match(node, this.expression(call.file, call.src, argument.at).type, variables);
      }
    }
    if (variables.size === 0) return env;
    const out: Env = new Map(env);
    for (const [name, value] of variables) if (value && (fn.typeParameters.has(name) || this.isTypeVariable(type.file, src, name, fn.at))) out.set(name, value);
    return out;
  }

  private variableIn(file: string, src: PySource, fn: PyFunction, node: PyTypeNode): boolean {
    if (node.k === 'union' || node.k === 'list') return node.of.some((n) => this.variableIn(file, src, fn, n));
    if (node.k !== 'name') return false;
    return node.args.length === 0 ? fn.typeParameters.has(node.name) || this.isTypeVariable(file, src, node.name, fn.at) : node.args.some((n) => this.variableIn(file, src, fn, n));
  }

  /** Lay a written type over a value's. */
  private match(node: PyTypeNode, type: Type, out: Map<string, Type>): void {
    if (!type) return;
    if (node.k === 'union') {
      for (const part of node.of) this.match(part, this.withoutNone(type), out);
      return;
    }
    if (node.k !== 'name') return;
    if (node.args.length === 0) {
      if (!out.has(node.name)) out.set(node.name, type);
      return;
    }
    const name = node.name.slice(node.name.lastIndexOf('.') + 1);
    if (name === 'type' || name === 'Type') this.match(node.args[0]!, this.instanceOf(type), out);
    else if (name === 'Callable') this.match(node.args[1]!, type.t === 'class' ? this.instanceOf(type) : this.result(type, null), out);
    else if (MANY.has(name)) this.match(node.args[0]!, this.elementOf(type), out);
    else if (DICTS.has(name) && type.t === 'dict') {
      this.match(node.args[0]!, type.key, out);
      if (node.args[1]) this.match(node.args[1], type.of, out);
    } else if (AWAITABLES.has(name)) this.match(node.args[node.args.length - 1]!, this.awaited(type), out);
    else if (SAME_TYPE.has(name)) this.match(node.args[0]!, this.withoutNone(type), out);
    else if (type.t === 'instance') node.args.forEach((arg, i) => this.match(arg, type.args[i], out));
  }

  /** What a method of a list, a dict and their like returns. */
  private builtinResult(on: Known, name: string, file: string, src: PySource, open: number): Type {
    if (on.t === 'many') {
      if (['pop', 'popleft', 'popright', '__next__', '__getitem__'].includes(name)) return on.of;
      if (['copy', 'union', 'intersection', 'difference', 'symmetric_difference', '__iter__', '__aiter__'].includes(name)) return on;
      if (name === '__anext__') return { t: 'awaitable', of: on.of };
      if (name === 'send' || name === 'asend') return name === 'send' ? on.of : { t: 'awaitable', of: on.of };
      return ['append', 'extend', 'insert', 'remove', 'clear', 'sort', 'reverse', 'add', 'discard', 'update'].includes(name) ? NONE : outside();
    }
    if (on.t === 'dict') {
      const fallback = (): Type => {
        const second = this.argumentsAt(src, open)[1];
        return second && this.expression(file, src, second.at).type;
      };
      if (name === 'get' || name === 'pop' || name === 'setdefault') return this.union([on.of, fallback()]);
      if (name === 'items') return many('ItemsView', { t: 'tuple', of: [on.key, on.of] });
      if (name === 'values') return many('ValuesView', on.of);
      if (name === 'keys') return many('KeysView', on.key);
      if (name === 'popitem') return { t: 'tuple', of: [on.key, on.of] };
      return name === 'copy' ? on : name === 'update' || name === 'clear' ? NONE : undefined;
    }
    if (on.t === 'holder') return on.of.length === 1 && GIVEN_BACK.get(on.name)?.includes(name) ? on.of[0] : undefined;
    if (on.t === 'awaitable') return name === 'result' ? on.of : undefined;
    if (on.t === 'context') return name === '__enter__' ? on.of : name === '__aenter__' ? { t: 'awaitable', of: on.of } : undefined;
    return on.t === 'tuple' ? outside() : undefined;
  }

  /** What a function of the language's or of a library's returns. */
  private outsideResult(name: string, file: string, src: PySource, open: number): Type {
    const given = this.argumentsAt(src, open);
    const argument = (i: number): Type => given[i] && this.expression(file, src, given[i]!.at).type;
    switch (name) {
      case 'super': {
        const body = src.scopes[src.bodyAt(open)]!;
        let fn = body.fn;
        for (let s = src.bodyAt(open); fn && !fn.owner && s >= 0; s = src.scopes[s]!.parent) fn = src.scopes[s]!.fn ?? fn;
        const written = given.length > 0 ? argument(0) : undefined;
        const cls = written?.t === 'class' ? written : fn?.owner ? { file, at: fn.owner.at } : undefined;
        if (!cls) return undefined;
        const self: Known = { t: fn && this.isClassMethod(fn) ? 'class' : 'instance', file: fn?.owner ? file : cls.file, at: fn?.owner?.at ?? cls.at, args: [] };
        return { t: 'super', file: cls.file, at: cls.at, self };
      }
      case 'cast': return given[0] && this.typeAt(file, given[0].at, this.scopeEnv(file, src, open));
      case 'copy':
      case 'deepcopy':
      case 'staticmethod':
      case 'classmethod': return argument(0);
      case 'type': {
        if (given.length !== 1) return undefined;
        const of = argument(0);
        return of?.t === 'instance' ? { ...of, t: 'class' } : undefined;
      }
      case 'load':
      case 'loads': {
        // A pickle holds what was put in it, which may be the project's.
        if (!src.is(open - 2, '.') || !PICKLES.has(src.word(open - 3))) break;
        const put = given[0]?.at ?? -1;
        return src.word(put) === src.word(open - 3) && src.word(put + 2) === 'dumps' && src.is(put + 3, '(')
          ? this.expression(file, src, this.argumentsAt(src, put + 3)[0]?.at ?? put).type
          : undefined;
      }
      case 'next':
      case 'min':
      case 'max': return given.length > 1 && name !== 'next' && given[1]!.name === null ? this.union(given.filter((a) => a.name === null).map((a) => this.expression(file, src, a.at).type)) : this.elementOf(argument(0));
      case 'anext': return { t: 'awaitable', of: this.elementOf(argument(0)) };
      case 'iter':
      case 'aiter':
      case 'list':
      case 'set':
      case 'frozenset':
      case 'sorted':
      case 'reversed':
      case 'deque': return many(name, given.length > 0 ? this.elementOf(argument(0)) : undefined);
      case 'tuple': {
        const of = argument(0);
        return of?.t === 'tuple' ? of : many('tuple', this.elementOf(of));
      }
      case 'filter': return many('filter', this.elementOf(argument(1)));
      case 'map': {
        const by = argument(0);
        return many('map', by?.t === 'class' ? this.instanceOf(by) : this.result(by, null));
      }
      case 'enumerate': return many('enumerate', { t: 'tuple', of: [outside('int'), this.elementOf(argument(0))] });
      case 'zip': return many('zip', { t: 'tuple', of: given.map((a) => this.elementOf(this.expression(file, src, a.at).type)) });
      case 'chain': return many('chain', this.union(given.map((a) => this.elementOf(this.expression(file, src, a.at).type))));
      case 'dict':
      case 'OrderedDict':
      case 'Counter': {
        const of = argument(0);
        return of?.t === 'dict' ? of : { t: 'dict', key: undefined, of: undefined };
      }
      case 'defaultdict': {
        const by = argument(0);
        return { t: 'dict', key: undefined, of: by?.t === 'class' ? this.instanceOf(by) : by?.t === 'outside' ? this.outsideResult(by.name, file, src, src.mate[open]!) : this.result(by, null) };
      }
      case 'wait_for':
      case 'shield': return argument(0);
      case 'create_task':
      case 'ensure_future': return { t: 'awaitable', of: this.awaited(argument(0)) };
      case 'run': {
        const of = argument(0);
        if (of?.t === 'awaitable') return of.of;
        break;
      }
      case 'gather': return { t: 'awaitable', of: { t: 'tuple', of: given.map((a) => this.awaited(this.expression(file, src, a.at).type)) } };
      case 'closing': return { t: 'context', of: argument(0) };
      case 'nullcontext': return { t: 'context', of: argument(0) };
      case 'getattr':
      case 'vars':
      case 'eval':
      case 'globals':
      case 'locals':
      case '__import__':
      case 'import_module':
      case 'import_string':
      case 'get_model':
      case 'get_user_model':
      case 'partial': return undefined;
    }
    return this.handsOver(file, src, given) ? undefined : outside();
  }

  /** Whether a library is given something its result may be made of: a value, a class or a function of the project's. */
  private handsOver(file: string, src: PySource, given: { at: number }[]): boolean {
    return given.some((a) => {
      const type = this.expression(file, src, a.at).type;
      return type ? !this.isPlain(type) : this.madeOfOurs(file, src, a.at, true);
    });
  }

  /** Whether a class of the project's is written in a value nothing types, or in what a local in it was set to: `session.scalar(select(User))`. */
  private madeOfOurs(file: string, src: PySource, at: number, through: boolean): boolean {
    const { end } = this.expression(file, src, at);
    for (let i = at; i < end; i++) {
      if (!src.isName(i) || src.is(i - 1, '.') || src.is(i + 1, '=')) continue;
      const name = src.word(i);
      if (this.identifier(file, src, i, name)?.t === 'class') return true;
      if (through && this.boundAt(src, name, i)?.bindings.some((b) => b.kind === 'assign' && b.value >= 0 && b.at < at && this.madeOfOurs(file, src, b.value, false))) return true;
    }
    return false;
  }

  private isPlain(type: Known): boolean {
    switch (type.t) {
      case 'outside':
      case 'none': return true;
      case 'union': return type.of.every((p) => this.isPlain(p));
      case 'many': return !type.of || this.isPlain(type.of);
      case 'dict': return !type.of || this.isPlain(type.of);
      case 'tuple': return type.of.every((p) => !p || this.isPlain(p));
      default: return false;
    }
  }

  // ---- Reading a chain from its end ---------------------------------------

  /** Where the chain whose last token is `i` starts, or -1. */
  private chainStart(src: PySource, i: number, heads: Map<number, number>): number {
    const from = src.statementStart(i);
    const passed: number[] = [];
    let at = i;
    while (at >= from) {
      const known = heads.get(at);
      if (known !== undefined) {
        for (const token of passed) heads.set(token, known);
        return known;
      }
      passed.push(at);
      const start = src.mate[at]! >= 0 ? src.mate[at]! : at;
      if (start > at) return -1;
      if ((src.is(start, '(') || src.is(start, '[')) && start > from && this.endsValue(src, start - 1)) {
        at = start - 1;
        continue;
      }
      if (src.is(start - 1, '.') && start > from) {
        at = start - 2;
        continue;
      }
      let head = start;
      while (head > from && (src.kinds[head] === PY_STRING || src.kinds[head] === PY_FSTRING) && (src.kinds[head - 1] === PY_STRING || src.kinds[head - 1] === PY_FSTRING)) head = src.mate[head - 1]! >= 0 ? src.mate[head - 1]! : head - 1;
      for (const token of passed) heads.set(token, head);
      return head;
    }
    return -1;
  }

  /** Whether the token at `i` ends a value, so that a bracket after it calls or indexes it. */
  private endsValue(src: PySource, i: number): boolean {
    if (src.kinds[i] === PY_ID) return !PY_KEYWORDS.has(src.word(i)) || src.is(i - 1, '.');
    return src.is(i, ')') || src.is(i, ']') || src.is(i, '}') || src.kinds[i] === PY_STRING || (src.kinds[i] === PY_FSTRING && src.mate[i]! < i);
  }
}

/** Types of the language that are never one another. */
const BASIC = new Set(['str', 'bytes', 'int', 'float', 'bool', 'bytearray', 'complex']);
