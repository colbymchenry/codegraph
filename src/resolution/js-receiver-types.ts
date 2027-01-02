/**
 * Who a TypeScript or JavaScript method call reaches, by the type of what it
 * is called on.
 *
 * `c.req.header('x')` in `app.get('/', (c) => …)` names nothing in the
 * project: `c` is typed by the handler type `get` takes, `req` by a getter's
 * return type, and `header` is a method of that class. This follows such an
 * expression link by link through what the project's own source declares
 * (js-syntax.ts reads it): annotations, `new X()`, return types written or
 * returned, fields, `this`, the signature of the function a callback is
 * passed to, and type arguments where they are written or plain to see.
 *
 * It answers one of three things (typedJsCall):
 *
 * - the method, when the receiver's type is a class, an interface or an
 *   object type of the project that declares or inherits it;
 * - nothing, when the receiver is known to be none of the project's: a
 *   string, a `Map`, Node's `ServerResponse`, a class the project extends
 *   from a package. A project method of that name is another thing;
 * - no opinion, when the type can't be read. The name matcher decides then.
 *   Where the type is one of the project's and only part of it can't be read,
 *   it may still guess, by the one method of the name (partlyReadJsReceiver).
 *
 * It is no type checker. Conditional and mapped types, overloads that differ
 * in more than their argument count, and inference through more than one
 * generic call are left unread rather than approximated.
 */
import type { Language, Node } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';
import { isTestFile } from '../search/query-utils';
import { findAmbientModuleFile, inBlock, namespaceBlocks, scanAmbientModules, type NamespaceBlock } from './ambient-modules';
import { Answers, Chains, Sources, TYPED, TYPED_UNSETTLED, readBefore, readChain, type ChainLink } from './receiver-answers';
import { JS_BUILT_INS, JS_STANDARD_GLOBALS } from './js-builtins';
import {
  JsSource, JS_STATEMENT_WORDS, TK_ID, TK_JSX, TK_NUMBER, TK_REGEX, TK_STRING, TK_TEMPLATE,
  type Binding, type BindingKind, type ClassInfo, type FunctionInfo, type Member, type PatternStep, type TypeNode, type TypeParameter,
} from './js-syntax';

/** What type parameters (and `this`) stand for where a type is read. */
type Env = Map<string, Type | undefined>;

/** A callable: where its parameters and return type are written, and what their names stand for. */
interface Signature { file: string; fn: FunctionInfo; env: Env; self?: Type }

/**
 * A type, as far as it is read. `undefined` is one that isn't known, which
 * is never the same as `outside`: a value known to be none of the project's,
 * or as `unread`: one that the project has and that isn't found.
 * Classes and object types are named by their file and a token in it, so
 * that no type holds on to a file's source.
 */
type Type =
  /** `atLeast`: what a type parameter extends, of which the value may have more. */
  | { t: 'instance' | 'class'; file: string; at: number; args: (Type | undefined)[]; atLeast?: true }
  | { t: 'object'; file: string; open: number; env: Env; alias?: Alias }
  | { t: 'literal'; file: string; open: number }
  | { t: 'function'; signatures: Signature[]; alias?: Alias }
  | { t: 'builtin'; on: Type; name: string }
  | { t: 'union' | 'intersection'; of: Type[] }
  | { t: 'array'; of: Type | undefined }
  | { t: 'tuple'; of: (Type | undefined)[] }
  | { t: 'promise'; of: Type | undefined }
  | { t: 'outside'; name: string; args: (Type | undefined)[] }
  | { t: 'module'; file: string; local: string }
  | { t: 'exports'; file: string }
  | { t: 'primitive' }
  | { t: 'nothing' }
  | { t: 'unread' };

/** The alias a function's or an object's type was written by: `Macro<[Server]>` is matched with `Macro<A>` by it. */
interface Alias { name: string; args: (Type | undefined)[] }

/** One declaration of a class or an interface. */
interface Declaration { file: string; cls: ClassInfo }

/** Members of one name, with the type that declares them. */
interface Found { members: Member[]; file: string; env: Env; declaredBy: 'class' | 'interface' | 'object'; self: Type }

const PRIMITIVE: Type = { t: 'primitive' };
const NOTHING: Type = { t: 'nothing' };
const UNREAD: Type = { t: 'unread' };
const NO_ENV: Env = new Map();
const outside = (name = '', args: (Type | undefined)[] = []): Type => ({ t: 'outside', name, args });

const OUTSIDE_ARGUMENTS: Env = new Map([['*', outside()]]);
const UNREAD_ARGUMENTS: Env = new Map([['*', UNREAD]]);

/** An import that names a file of the project, whether or not it is found: `./x`, `#utils`, `@/utils`. */
const OWN_IMPORT = /^(?:[.#~]|@\/)/;

const PRIMITIVE_NAMES = new Set(['string', 'number', 'boolean', 'bigint', 'symbol', 'String', 'Number', 'Boolean']);
const NOTHING_NAMES = new Set(['null', 'undefined', 'void', 'never']);
const UNKNOWN_NAMES = new Set(['any', 'unknown', 'object', 'Object', 'Function', 'this']);
/** Utility types whose members are their first argument's. */
const SAME_MEMBERS = new Set(['Partial', 'Required', 'Readonly', 'Pick', 'Omit', 'NonNullable', 'NoInfer', 'Exclude']);
const ITERABLES = new Set(['Set', 'ReadonlySet', 'Iterable', 'Iterator', 'IterableIterator', 'ArrayIterator', 'SetIterator', 'MapIterator', 'AsyncIterable', 'AsyncIterableIterator', 'Generator', 'AsyncGenerator', 'WeakSet']);
const MAPS = new Set(['Map', 'ReadonlyMap', 'WeakMap']);
const ELEMENT_METHODS = new Set(['find', 'at', 'pop', 'shift', 'findLast']);
const SAME_ARRAY_METHODS = new Set(['filter', 'slice', 'concat', 'sort', 'reverse', 'splice', 'toSorted', 'toReversed', 'toSpliced', 'with', 'fill']);
const ELEMENT_CALLBACKS = new Set(['find', 'filter', 'map', 'forEach', 'some', 'every', 'flatMap', 'findIndex', 'findLast', 'findLastIndex']);
/** Methods of Node's emitters, streams and sockets that return what they are called on. */
const EMITTER_METHODS = new Set([
  'on', 'once', 'off', 'addListener', 'removeListener', 'removeAllListeners', 'prependListener', 'prependOnceListener', 'setMaxListeners',
  'pause', 'resume', 'unpipe', 'setEncoding', 'setDefaultEncoding', 'destroy', 'end', 'ref', 'unref', 'setTimeout', 'setNoDelay', 'setKeepAlive', 'listen', 'close',
]);
const PRIMITIVE_METHODS = new Set(['join', 'push', 'unshift', 'includes', 'indexOf', 'lastIndexOf', 'some', 'every', 'findIndex', 'findLastIndex', 'has', 'delete', 'toString']);

/** What a dependency-injection container is asked for an instance of a class by. */
const CONTAINER_METHODS = new Set(['get', 'resolve', 'createInstance', 'getInstance', 'instantiate']);

const CALLED_KINDS: ReadonlySet<string> = new Set(['method', 'function']);
const FIELD_KINDS: ReadonlySet<string> = new Set(['property', 'field', 'constant', 'variable']);

const WINDOWS = new Set(['window', 'globalThis', 'self', 'global']);
const VALUE_KINDS: ReadonlySet<BindingKind> = new Set<BindingKind>(['variable', 'parameter', 'function', 'class', 'enum', 'namespace', 'import', 'catch']);
const TYPE_KINDS: ReadonlySet<BindingKind> = new Set<BindingKind>(['class', 'interface', 'alias', 'enum', 'namespace', 'import']);

/** Of a name more types have, it isn't asked which declarations are one type. */
const MAX_MERGED = 200;
/** Of an object with more keys, it isn't asked what `Kinds[keyof Kinds]` may be. */
const MAX_KEYS = 40;
/** A larger file is generated or a bundle: what it declares isn't worth its reading. */
const MAX_JS_SYNTAX_BYTES = 1024 * 1024;

const DOC_PARAM = /@(?:param|arg|argument)\s*\{/g;
const DOC_RETURNS = /@returns?\s*\{/g;
const DOC_TYPE = /@type\s*\{/g;

const LANGUAGES: ReadonlySet<string> = new Set(['typescript', 'tsx', 'javascript', 'jsx']);
const SOURCE_FILE = /\.[cm]?[jt]sx?$/i;

function languageOf(file: string): Language {
  if (/\.tsx$/i.test(file)) return 'tsx';
  if (/\.jsx$/i.test(file)) return 'jsx';
  return /\.[cm]?js$/i.test(file) ? 'javascript' : 'typescript';
}

const READERS = new WeakMap<ResolutionContext, JsTypeReader>();

/** Forget what was read through `context` (clearNameMatcherMemos). */
export function clearJsReceiverTypes(context: ResolutionContext): void {
  READERS.delete(context);
}

/**
 * The method a TS/JS call reaches by its receiver's type: the edge, null when
 * the receiver is known to have no method of the project's, undefined when
 * its type can't be told. `inScope` says whether a declaration another file
 * makes is a global one the calling file sees with no import.
 */
export function typedJsCall(
  ref: UnresolvedRef, context: ResolutionContext, inScope: (n: Node, ref: UnresolvedRef, context: ResolutionContext) => boolean,
): ResolvedRef | null | undefined {
  if (ref.referenceKind !== 'calls' || !LANGUAGES.has(ref.language) || !SOURCE_FILE.test(ref.filePath)) return undefined;
  if (typeof context.getImportMappings !== 'function' || !context.resolveImport) return undefined;
  const method = /(?:^|[.#])(#?[A-Za-z_$][\w$]*)$/.exec(ref.referenceName)?.[1];
  if (!method || context.isAbsentName?.(method)) return undefined;
  let reader = READERS.get(context);
  if (!reader) READERS.set(context, (reader = new JsTypeReader(context, inScope)));
  return reader.call(ref, method);
}

/**
 * The files a TS call's receiver was typed from, when it is of a type of the
 * project's that isn't all read, and hasn't the method in what is: one
 * extends what can't be found, or an object spreads it. The one method of
 * the name in the project is then likely it. Null for any other receiver.
 */
export function partlyReadJsReceiver(
  ref: UnresolvedRef, context: ResolutionContext, inScope: (n: Node, ref: UnresolvedRef, context: ResolutionContext) => boolean,
): string[] | null {
  return typedJsCall(ref, context, inScope) === undefined ? READERS.get(context)?.partlyReadFrom(ref) ?? null : null;
}

/** Whether `ref`, the call last asked about, is most likely to a method of a library's, which its receiver's class extends. */
export function jsLibraryAbove(ref: UnresolvedRef, context: ResolutionContext): boolean {
  return READERS.get(context)?.libraryAbove === ref;
}

class JsTypeReader {
  /** Whether the last call asked about was of a type that isn't all read: see partlyReadJsReceiver. */
  private partly = false;
  /** The call last asked about, if its receiver's class has no such method in the project and a library's class is above it. */
  libraryAbove: UnresolvedRef | null = null;
  private asked: UnresolvedRef | null = null;
  private readonly files = new Sources<JsSource>((file) => {
    this.chains.delete(file);
    this.exits.delete(file);
  });
  private readonly answers = new Answers<Type>();
  private readonly chains = new Map<string, Chains<Type>>();
  private readonly imports = new Map<string, { node: Node | null; out: boolean }>();
  private readonly merged = new Map<string, { file: string; at: number }[]>();
  private libdefFiles: Map<string, string[]> | null = null;
  private readonly exits = new Map<string, Map<string, Exit[]>>();
  private readonly commonJs = new Map<string, Map<string, number>>();
  private readonly assigned = new Map<string, Map<string, number[]>>();

  constructor(
    private readonly context: ResolutionContext,
    private readonly inScope: (n: Node, ref: UnresolvedRef, context: ResolutionContext) => boolean,
  ) {}

  // ---- The call -----------------------------------------------------------

  call(ref: UnresolvedRef, method: string): ResolvedRef | null | undefined {
    return this.answers.ask(() => {
      this.partly = false;
      this.libraryAbove = null;
      this.asked = ref;
      return this.reached(ref, method);
    });
  }

  partlyReadFrom(ref: UnresolvedRef): string[] | null {
    return this.partly ? this.readFor(ref) : null;
  }

  /** The files read for the call, but its own. */
  private readFor(ref: UnresolvedRef): string[] {
    return [...this.answers.reads].filter((f) => f !== ref.filePath).sort();
  }

  private reached(ref: UnresolvedRef, method: string): ResolvedRef | null | undefined {
    const src = this.source(ref.filePath);
    if (!src) return undefined;
    const name = this.calledName(src, ref, method);
    if (name < 0) return undefined;
    let receiver = this.receiverOf(ref.filePath, src, name);
    if (this.answers.spent) return undefined;
    receiver = receiver && this.withoutNothing(receiver);
    if (!receiver) return undefined;
    const answer = this.targets(receiver, method);
    if (answer === undefined) return undefined;
    const own = this.ownMethod(ref.filePath, src, name, method);
    if (!answer && !own) return null;
    const [first, ...others] = own && !answer?.includes(own) ? [own, ...(answer ?? [])] : answer!;
    const from = this.readFor(ref);
    return {
      original: ref, targetNodeId: first!, confidence: answer && answer.length > 1 && this.unsettled(ref.filePath, src, name) ? TYPED_UNSETTLED : TYPED, resolvedBy: 'instance-method',
      ...(from.length > 0 ? { metadata: { typeFrom: from } } : {}),
      ...(others.length > 0 ? { alsoTargets: others.map((targetNodeId) => ({ targetNodeId, ...(from.length > 0 ? { metadata: { typeFrom: from } } : {}) })) } : {}),
    };
  }

  /**
   * Whether a test on the way to the call says which of several types its
   * receiver is, and isn't one that is read: `if (shape.kind === 'round')
   * shape.roll()`. (That it is there at all says nothing of its type.)
   */
  private unsettled(file: string, src: JsSource, name: number): boolean {
    const last = name - 2;
    const head = this.chainStart(file, src, last);
    const path: string[] = [];
    for (let i = head; i >= 0 && i <= last; i++) {
      if (src.isId(i)) path.push(src.word(i));
      else if (!src.is(i, '.') && !src.is(i, '?.') && !src.is(i, '!')) return false;
    }
    if (path.length === 0 || (path.length === 1 && path[0] === 'this')) return false;
    const tests = (from: number, to: number): boolean => {
      for (let i = from; i < to; i++) {
        if (!src.is(i, path[0]!) || src.is(i - 1, '.') || src.is(i - 1, '?.')) continue;
        let end = i + 1;
        let met = 1;
        while (met < path.length && (src.is(end, '.') || src.is(end, '?.')) && src.is(end + 1, path[met]!)) {
          end += 2;
          met++;
        }
        if (met < path.length && met === 1 && path[0] === 'this') continue;
        if (src.is(end, '!')) end++;
        const compared = src.is(end, '===') || src.is(end, '!==') || src.is(end, '==') || src.is(end, '!=');
        const alone = src.is(i - 1, 'in') ? false : end >= to || src.is(end, '&&') || src.is(end, '||') || src.is(end, '?') || (src.is(end, ')') && (src.is(i - 1, '(') && !this.endsValue(src, i - 2)));
        if (!alone && !(compared && (src.is(end + 1, 'null') || src.is(end + 1, 'undefined')))) return true;
      }
      return false;
    };
    const leaves = (i: number): boolean => src.is(i, 'return') || src.is(i, 'throw') || src.is(i, 'continue') || src.is(i, 'break');
    for (let at = head; at >= 0;) {
      // What stands before it in its own statement, up to an operator it is past.
      let from = at - 1;
      let past = -1;
      while (from >= 0 && !src.is(from, '{') && !src.is(from, ';') && !(src.mate[from]! > from)) {
        if (past < 0 && (src.is(from, '&&') || src.is(from, '||') || src.is(from, '?'))) past = from;
        const close = src.mate[from]!;
        if (src.is(from, '}') && !src.is(from + 1, 'else') && (src.newLineBefore(from + 1) || src.isId(from + 1))) break;
        from = close >= 0 && close < from ? close - 1 : from - 1;
      }
      if (past >= 0 && tests(from + 1, past)) return true;
      // `if (…) x.run()`, `if (…) { x.run() }`, and the same after an `else`.
      for (let k = at - 1; k > from; k = src.mate[k]! >= 0 && src.mate[k]! < k ? src.mate[k]! - 1 : k - 1) {
        if (src.is(k, ')') && ['if', 'while', 'switch'].includes(src.word(src.mate[k]! - 1)) && tests(src.mate[k]! + 1, k)) return true;
      }
      const open = src.around[at]!;
      if (src.is(open, '{')) {
        for (let i = open + 1; i < at; i = src.next(i)) {
          if (!src.is(i, 'if') || !src.is(i + 1, '(')) continue;
          const close = src.mate[i + 1]!;
          let out = leaves(close + 1);
          if (src.is(close + 1, '{')) for (let k = close + 2; k < src.mate[close + 1]! && !out; k = src.next(k)) out = leaves(k);
          if (out && close < at && tests(i + 2, close)) return true;
        }
        for (let k = open - 1; src.is(k, 'else') && src.is(k - 1, '}');) {
          k = src.mate[k - 1]! - 1;
          if (src.is(k, ')') && tests(src.mate[k]! + 1, k)) return true;
          k = src.is(k, ')') ? src.mate[k]! - 2 : k;
        }
      }
      const around = src.scopes[src.scopeAt(at)]!;
      if (open < 0 || (around.fn && src.is(open, '{') && around.fn.body === open)) return false;
      at = open;
    }
    return false;
  }

  /**
   * The method of the object a constant is, `const router: Router = { match() { … } }`:
   * a call of `router.match()` runs that one, and is to the type's as well.
   */
  private ownMethod(file: string, src: JsSource, name: number, method: string): string | undefined {
    const at = name - 2;
    if (!src.isId(at) || src.is(at - 1, '.') || src.is(at - 1, '?.')) return undefined;
    const bound = src.lookup(src.word(at), at, (b) => VALUE_KINDS.has(b.kind))[0];
    const declared = bound?.kind === 'import' ? this.importedDeclaration(file, bound.name, VALUE_KINDS).declared : bound && { file, binding: bound };
    const info = declared?.binding.variable;
    if (!declared || info?.keyword !== 'const' || info.type < 0 || declared.binding.path?.length) return undefined;
    const from = this.source(declared.file)!;
    if (!from.is(info.init, '{')) return undefined;
    const entry = this.literalEntry({ t: 'literal', file: declared.file, open: info.init }, method);
    if (typeof entry !== 'object' || !('at' in entry)) return undefined;
    const made = from.functionAt.has(entry.at) || from.functionAt.has(entry.at + 2);
    return made ? this.nodeAt(declared.file, method, from.line(entry.at))?.id : undefined;
  }

  /**
   * The token of the method a reference calls. A reference stands where its
   * expression starts (`c` in `c.req.header()`), or at the method's name
   * when that is on a later line.
   */
  private calledName(src: JsSource, ref: UnresolvedRef, method: string): number {
    const start = src.lineStarts[ref.line - 1];
    if (start === undefined) return -1;
    const at = src.tokenAt(start + ref.column);
    if (at >= src.count || src.starts[at] !== start + ref.column) return -1;
    if (src.is(at, method) && (src.is(at - 1, '.') || src.is(at - 1, '?.'))) return at;
    // `a.b().c` is called on a call, `a.b.c` on a member.
    const onCall = ref.referenceName.endsWith(`().${method}`);
    let i = this.primaryEnd(src, at);
    let wrapped = src.is(at, '(');
    while (i > 0 && i < src.count) {
      if (src.is(i, '.') || src.is(i, '?.')) {
        if (src.is(i, '?.') && (src.is(i + 1, '(') || src.is(i + 1, '['))) {
          i++;
          continue;
        }
        if (src.is(i + 1, method) && this.callOpens(src, i + 2) >= 0) {
          const before = src.is(i - 1, '!') ? i - 2 : i - 1;
          if ((src.is(before, ')') && !wrapped) === onCall || src.is(before, ')') === onCall) return i + 1;
        }
        i += 2;
        wrapped = false;
      } else if (src.is(i, '(') || src.is(i, '[')) {
        i = src.next(i);
      } else if (src.is(i, '!') && !src.newLineBefore(i)) {
        i++;
      } else if (src.is(i, '<')) {
        const args = src.typeArguments(i);
        if (!args) return -1;
        i = args.end;
      } else {
        return -1;
      }
    }
    return -1;
  }

  /** The `(` of a call whose callee ends before `i`, past type arguments and `?.`, or -1. */
  private callOpens(src: JsSource, i: number): number {
    if (src.is(i, '!')) i++;
    if (src.is(i, '?.')) i++;
    if (src.is(i, '<')) {
      const args = src.typeArguments(i);
      if (!args) return -1;
      i = args.end;
    }
    return src.is(i, '(') || (src.kinds[i] === TK_TEMPLATE && src.mate[i]! > i) ? i : -1;
  }

  /** The nodes of the methods `name` is on `receiver`; null for none of the project's, undefined when that can't be told. */
  private targets(receiver: Type, name: string): string[] | null | undefined {
    switch (receiver.t) {
      case 'union': {
        const out: string[] = [];
        let unknown = false;
        for (const part of receiver.of) {
          if (part.t === 'nothing') continue;
          const found = this.targets(part, name);
          if (found === undefined) unknown = true;
          else if (found) for (const id of found) if (!out.includes(id)) out.push(id);
        }
        if (out.length > 0) return out.length <= 4 ? out : undefined;
        return unknown ? undefined : null;
      }
      case 'outside':
      case 'primitive':
      case 'array':
      case 'tuple':
      case 'promise':
        return null;
      case 'literal': {
        const entry = this.literalEntry(receiver, name);
        if (entry === 'unread') this.partly = true;
        if (typeof entry === 'string') return undefined;
        if ('spread' in entry) return this.targets(entry.spread, name);
        // (A file's own constant is the name matcher's: the object it is has members in the index.)
        const src = this.source(receiver.file)!;
        if (src.around[receiver.open]! < 0 && src.valueOf.has(receiver.open)) return undefined;
        // `{ run() { … } }`, and the function a `{ run }` names.
        const made = this.literalMember(receiver, name);
        const fn = made?.t === 'function' ? made.signatures[0] : undefined;
        const node = fn && this.nodeAt(fn.file, fn.fn.name ?? name, this.source(fn.file)!.line(fn.fn.at));
        return node ? [node.id] : undefined;
      }
      case 'unread':
        this.partly = true;
        return undefined;
      case 'function':
        return name === 'call' || name === 'apply' || name === 'bind' ? null : undefined;
      case 'instance':
      case 'class':
      case 'object':
      case 'intersection':
        break;
      default:
        return undefined;
    }
    // `Object.assign(run, { skip() { … } })`
    for (const part of receiver.t === 'intersection' ? receiver.of : []) {
      const own = part.t === 'literal' ? this.targets(part, name) : undefined;
      if (own) return own;
    }
    const found = this.find(receiver, name);
    if (found === undefined) {
      this.partly = true;
      return undefined;
    }
    // (A library's class above it may have it, or something gives it to the class that isn't read.)
    if (found === 'outside') {
      this.libraryAbove = this.asked;
      return undefined;
    }
    // A class whose whole ancestry is read and has no such member: of TS, which
    // would not compile such a call through the class itself, nothing; a JS
    // class may be given members anywhere.
    // (A declaration file's may be merged with another's.)
    if (found === 'absent') return receiver.t === 'instance' && !receiver.atLeast && languageOf(receiver.file).startsWith('t') && !/\.d\.[cm]?ts$/i.test(receiver.file) ? null : undefined;
    const src = this.source(found.file)!;
    const member = found.members.find((m) => m.kind !== 'setter') ?? found.members[0]!;
    const node = this.nodeAt(found.file, name, src.line(member.at));
    if (node) return [node.id];
    // A property holding a function is called through an object built
    // elsewhere, by a class that implements the type or a store: the name
    // matcher looks there. A class's own field is none of those: what it is
    // given there is what is called.
    if (found.declaredBy !== 'class' || member.init < 0) return undefined;
    const field = this.nodeAt(found.file, name, src.line(member.at), FIELD_KINDS);
    return field ? [field.id] : null;
  }

  private nodeAt(file: string, name: string, line: number, kinds: ReadonlySet<string> = CALLED_KINDS): Node | null {
    const named = this.context.getNodesInFileNamed?.(file, name) ?? this.context.getNodesInFile(file).filter((n) => n.name === name);
    let best: Node | null = null;
    for (const n of named) {
      if (!kinds.has(n.kind) || n.startLine > line || (n.endLine ?? n.startLine) < line) continue;
      if (!best || n.startLine > best.startLine) best = n;
    }
    return best;
  }

  // ---- Files, memos -------------------------------------------------------

  private source(file: string): JsSource | null {
    this.answers.reads.add(file);
    return this.files.get(file, () => {
      const text = SOURCE_FILE.test(file) ? this.context.readFile(file) : null;
      return text !== null && text.length <= MAX_JS_SYNTAX_BYTES ? { source: JsSource.read(text, !/\.[cm]?ts$/i.test(file)), length: text.length } : { source: null, length: 0 };
    });
  }

  // ---- Combining types ----------------------------------------------------

  private same(a: Type, b: Type): boolean {
    if (a.t !== b.t) return false;
    if ((a.t === 'instance' || a.t === 'class') && (b.t === 'instance' || b.t === 'class')) return a.file === b.file && a.at === b.at;
    if (a.t === 'object' && b.t === 'object') return a.file === b.file && a.open === b.open;
    if (a.t === 'outside' && b.t === 'outside') return a.name === b.name;
    return a.t === 'primitive' || a.t === 'nothing' || a === b;
  }

  /** Either of several types; the ones not known are left out, as a value that is used has one of the rest. */
  private union(types: (Type | undefined)[]): Type | undefined {
    if (types.includes(undefined) && types.every((t) => !t || t.t === 'outside' || t.t === 'primitive' || t.t === 'nothing')) return undefined;
    const of: Type[] = [];
    for (const type of types) {
      for (const part of type?.t === 'union' ? type.of : type ? [type] : []) {
        if (!of.some((have) => this.same(have, part))) of.push(part);
      }
    }
    // `list || []`: the empty one says nothing of what a list holds.
    const lists = of.filter((p) => p.t === 'array' && p.of === undefined);
    if (lists.length > 0 && lists.length < of.filter((p) => p.t === 'array' || p.t === 'tuple').length) return this.union(of.filter((p) => !lists.includes(p)));
    return of.length === 0 ? undefined : of.length === 1 ? of[0] : { t: 'union', of };
  }

  private withoutNothing(type: Type): Type | undefined {
    if (type.t === 'nothing') return undefined;
    return type.t === 'union' ? this.union(type.of.filter((p) => p.t !== 'nothing')) : type;
  }

  private awaited(type: Type | undefined): Type | undefined {
    if (!type) return undefined;
    if (type.t === 'promise') return this.awaited(type.of);
    if (type.t === 'union') return this.union(type.of.map((p) => this.awaited(p)));
    if (type.t === 'intersection') {
      const promise = type.of.find((p) => p.t === 'promise');
      return promise ? this.awaited(promise) : type;
    }
    if (type.t === 'instance' || type.t === 'object') {
      // A class of its own that is a promise (`extends Promise<Response>`).
      const promise = type.t === 'instance' ? this.promiseBase(type, 0) : undefined;
      if (promise) return this.awaited(promise);
      // (What isn't found in the project, or is a library's, is seldom a promise.)
      return typeof this.find(type, 'then') === 'object' ? undefined : type;
    }
    return type;
  }

  private promiseBase(type: Type & { t: 'instance' | 'class' }, depth: number): Type | undefined {
    if (depth > 8) return undefined;
    for (const base of this.bases(type)) {
      if (base?.t === 'promise') return base;
      if (base?.t === 'outside' && base.name === 'Promise') return { t: 'promise', of: base.args[0] };
      const further = base?.t === 'instance' ? this.promiseBase(base, depth + 1) : undefined;
      if (further) return further;
    }
    return undefined;
  }

  private elementOf(type: Type | undefined): Type | undefined {
    if (!type) return undefined;
    switch (type.t) {
      case 'array': return type.of;
      case 'tuple': return this.union(type.of);
      case 'union': return this.union(type.of.map((p) => this.elementOf(p)));
      case 'outside':
        if (MAPS.has(type.name)) return { t: 'tuple', of: [type.args[0], type.args[1]] };
        return ITERABLES.has(type.name) ? type.args[0] : undefined;
      case 'primitive': return PRIMITIVE;
      case 'unread': return UNREAD;
      default: return undefined;
    }
  }

  // ---- Types as written ---------------------------------------------------

  private typeAt(file: string, at: number, env: Env): Type | undefined {
    const src = at >= 0 ? this.source(file) : null;
    return src ? this.typeOf(file, src, src.typeAt(at), env) : undefined;
  }

  private typeOf(file: string, src: JsSource, node: TypeNode, env: Env): Type | undefined {
    return this.answers.deeper(() => {
      switch (node.k) {
        case 'name': return this.namedType(file, src, node, env);
        case 'union': return this.union(node.of.map((part) => this.typeOf(file, src, part, env)));
        case 'intersection': {
          const of = node.of.map((part) => this.typeOf(file, src, part, env));
          const known = of.filter((t) => t !== undefined);
          return known.length === 0 ? undefined : { t: 'intersection', of: known.length < of.length ? [...known, UNREAD] : known };
        }
        case 'function': return node.construct ? undefined : { t: 'function', signatures: [{ file, fn: node.fn, env }] };
        case 'object': return { t: 'object', file, open: node.open, env };
        case 'array': return { t: 'array', of: this.typeOf(file, src, node.of, env) };
        case 'tuple': {
          const of = node.of.map((part, i) => {
            const type = this.typeOf(file, src, part, env);
            return i === node.rest ? this.elementOf(type) : type;
          });
          return node.rest >= 0 ? { t: 'array', of: this.union(of) } : { t: 'tuple', of };
        }
        case 'index': {
          const object = this.typeOf(file, src, node.object, env);
          if (node.key.k === 'literal' && node.key.text !== null) return object && this.member(object, node.key.text);
          // `Kinds[keyof Kinds]`: any of what it has.
          if (node.key.k === 'literal' && src.is(node.key.at, 'keyof')) return object && this.anyMember(object);
          return node.key.k === 'name' && node.key.name === 'number' ? this.elementOf(object) : undefined;
        }
        case 'typeof': {
          const [head, ...rest] = node.name.split('.');
          let type = this.identifier(file, src, node.at, head!);
          for (const name of rest) type = type && this.member(type, name);
          return type;
        }
        case 'conditional': {
          const yes = this.typeOf(file, src, node.yes, env);
          const no = this.typeOf(file, src, node.no, env);
          return yes && no && this.same(yes, no) ? yes : undefined;
        }
        case 'import':
          if (node.source !== null && node.value) {
            let type = this.moduleNamed(file, node.source);
            for (const name of node.name ? node.name.split('.') : []) type = type && this.member(type, name);
            return type;
          }
          return node.source === null ? undefined : this.typeFrom(file, node.source, node.name, () => node.args.map((a) => this.typeOf(file, src, a, env)));
        case 'predicate':
        case 'literal': return PRIMITIVE;
        default: return undefined;
      }
    });
  }

  private namedType(file: string, src: JsSource, node: TypeNode & { k: 'name' }, env: Env): Type | undefined {
    const { name } = node;
    if (env.has(name)) return env.get(name);
    if (PRIMITIVE_NAMES.has(name)) return PRIMITIVE;
    if (NOTHING_NAMES.has(name)) return NOTHING;
    if (UNKNOWN_NAMES.has(name)) return undefined;
    const argument = (i: number): Type | undefined => node.args[i] && this.typeOf(file, src, node.args[i]!, env);
    const dot = name.indexOf('.');
    const head = dot < 0 ? name : name.slice(0, dot);
    const parameter = dot < 0 ? this.typeParameter(src, node.at, name) : undefined;
    if (parameter) return this.atLeast(this.typeAt(file, parameter.bound >= 0 ? parameter.bound : parameter.fallback, env));
    const bindings = src.lookup(head, node.at, (b) => TYPE_KINDS.has(b.kind));
    if (bindings.length > 0) {
      const binding = bindings.find((b) => b.kind !== 'namespace') ?? bindings[0]!;
      if (binding.kind === 'import') return this.importedType(file, name, () => node.args.map((_, i) => argument(i)));
      if (dot < 0) return this.declaredType(file, binding, node.args.map((_, i) => argument(i)));
      const inner = this.inNamespace(src, bindings, name.slice(dot + 1), TYPE_KINDS);
      if (inner) return this.declaredType(file, inner, node.args.map((_, i) => argument(i)));
    }
    if (dot >= 0) {
      const member = this.globalMember(file, name);
      if (member) return this.declaredType(member.file, member.binding, node.args.map((_, i) => argument(i)));
      if (bindings.length > 0) return undefined;
    }
    switch (name) {
      case 'Promise':
      case 'PromiseLike': return { t: 'promise', of: argument(0) };
      case 'Array':
      case 'ReadonlyArray': return { t: 'array', of: argument(0) };
      case 'Awaited': return this.awaited(argument(0));
      case 'Extract': return undefined;
      case 'ReturnType': {
        const fn = argument(0);
        const signature = fn && this.signaturesOf(fn)[0];
        return signature && this.result(signature, null);
      }
      case 'InstanceType': {
        const cls = argument(0);
        return cls?.t === 'class' ? { ...cls, t: 'instance' } : undefined;
      }
    }
    if (SAME_MEMBERS.has(name) && node.args.length > 0) return argument(0);
    const global = this.globalType(file, node.at, head, src);
    if (global) return dot < 0 ? this.declaredType(global.file, global.binding, node.args.map((_, i) => argument(i))) : undefined;
    if (global === undefined) return undefined;
    // (A file that forgot its import still means the project's.)
    if (!JS_STANDARD_GLOBALS.has(head) && this.context.getNodesByName(head).some((n) => LANGUAGES.has(n.language) && (n.kind === 'class' || n.kind === 'interface') && n.isExported)) return undefined;
    return outside(name, node.args.map((_, i) => argument(i)));
  }

  /** A type that what it stands for extends, and so may have more than. */
  private atLeast(type: Type | undefined): Type | undefined {
    return type?.t === 'instance' || type?.t === 'class' ? { ...type, atLeast: true } : type;
  }

  /** The type parameter `name` names at a token: a function's, a class's or an alias's around it. */
  private typeParameter(src: JsSource, at: number, name: string): TypeParameter | undefined {
    for (let s = src.scopeAt(at); s >= 0; s = src.scopes[s]!.parent) {
      const scope = src.scopes[s]!;
      const own = (scope.fn?.typeParameters ?? scope.cls?.typeParameters)?.find((p) => p.name === name);
      if (own) return own;
      // A declaration in this scope hides one of a scope around it.
      if (scope.names.get(name)?.some((b) => TYPE_KINDS.has(b.kind))) return undefined;
    }
    return undefined;
  }

  /** What a declared type is: an instance of a class or an interface, or what an alias stands for. */
  private declaredType(file: string, binding: Binding, args: (Type | undefined)[]): Type | undefined {
    if (binding.kind === 'class' || binding.kind === 'interface') return { t: 'instance', file, at: binding.at, args };
    if (binding.kind === 'enum') return PRIMITIVE;
    if (binding.kind !== 'alias') return undefined;
    const env: Env = new Map();
    binding.typeParameters!.forEach((p, i) => {
      const type = args[i] ?? (p.fallback >= 0 ? this.typeAt(file, p.fallback, env) : p.bound >= 0 ? this.typeAt(file, p.bound, env) : undefined);
      if (type) env.set(p.name, type);
    });
    const key = `alias ${file}:${binding.at}`;
    const read = (): Type | undefined => {
      const type = this.typeAt(file, binding.type!, env);
      return type && args.length > 0 && (type.t === 'function' || type.t === 'object') ? { ...type, alias: { name: binding.name, args } } : type;
    };
    return binding.typeParameters!.length === 0 ? this.answers.once(key, read) : this.answers.within(key, read);
  }

  /**
   * The declaration of a global type `name` the project makes, in a `.d.ts`
   * script or a `declare global`. Null when the project has none, so the name
   * is the language's, the runtime's or a library's; undefined when one may be
   * meant and can't be read.
   */
  private globalType(file: string, at: number, name: string, src: JsSource): { file: string; binding: Binding } | null | undefined {
    if (this.context.isAbsentName?.(name)) return null;
    const ref = this.refAt(file, src, at, name);
    const nodes = this.context.getNodesByName(name).filter((n) =>
      LANGUAGES.has(n.language) && (n.kind === 'class' || n.kind === 'interface' || n.kind === 'type_alias' || n.kind === 'enum') &&
      n.filePath !== file && this.inScope(n, ref, this.context));
    if (nodes.length === 0) return null;
    return this.declarationOf(nodes[0]!, TYPE_KINDS) ?? undefined;
  }

  /** The declaration of `Inner.Name`, of a namespace that is global. */
  private globalMember(file: string, path: string): { file: string; binding: Binding } | null {
    const dot = path.lastIndexOf('.');
    const name = path.slice(dot + 1);
    const nodes = this.context.getNodesByName(name);
    if (nodes.length > MAX_MERGED) return null;
    for (const n of nodes) {
      if (!LANGUAGES.has(n.language) || !(n.kind === 'class' || n.kind === 'interface' || n.kind === 'type_alias' || n.kind === 'enum')) continue;
      const declared = this.inGlobalNamespace(n, path.slice(0, dot), file) ? this.declarationOf(n, TYPE_KINDS) : null;
      if (declared) return declared;
    }
    return null;
  }

  private refAt(file: string, src: JsSource, at: number, name: string): UnresolvedRef {
    const line = src.line(at);
    return {
      fromNodeId: '', referenceName: name, referenceKind: 'references', filePath: file, language: languageOf(file),
      line, column: src.starts[at]! - src.lineStarts[line - 1]!,
    };
  }

  // ---- Imports ------------------------------------------------------------

  /** What `name`, whose head a file imports, is: a node of the project, or something from outside it. */
  private imported(file: string, name: string): { node: Node | null; out: boolean } {
    const key = `${file}\0${name}`;
    let answer = this.imports.get(key);
    if (!answer) {
      answer = { node: null, out: false };
      const language = languageOf(file);
      const head = name.split('.')[0]!;
      const mapping = this.context.getImportMappings(file, language).find((m) => m.localName === head);
      if (mapping) {
        const out = this.context.isOutOfRepoImport?.(mapping.source, file, language) === true;
        answer.out = out && !this.declaredHere(mapping.source, file);
        if (!answer.out) {
          const resolved = this.context.resolveImport!({
            fromNodeId: '', referenceName: name, referenceKind: 'references', filePath: file, language, line: 1, column: 0,
          });
          answer.node = resolved ? this.context.getNodeById?.(resolved.targetNodeId) ?? null : null;
          if (out && !answer.node) answer.node = this.libdefNode(mapping.source, (mapping.isNamespace ? name.split('.')[1] : mapping.exportedName) ?? '');
        }
      }
      this.imports.set(key, answer);
    }
    return answer;
  }

  /** The file a module specifier names. A TypeScript file reads `./x.js` by the `x.d.ts` beside it. */
  private moduleFile(source: string, file: string): string | null {
    const language = languageOf(file);
    const found = this.context.resolveModuleFile?.(source, file, language) ?? null;
    return found && language.startsWith('t') ? this.declarationsBeside(found) ?? found : found;
  }

  private declarationsBeside(file: string): string | null {
    const beside = /\.[cm]?jsx?$/.test(file) ? file.replace(/\.([cm]?)jsx?$/, '.d.$1ts') : null;
    return beside && this.context.isIndexedFile?.(beside) ? beside : null;
  }

  /** What `path`, `Inner.Name`, names in the namespaces among `bindings`. */
  private inNamespace(src: JsSource, bindings: readonly Binding[], path: string, kinds: ReadonlySet<BindingKind>): Binding | undefined {
    const [name, ...rest] = path.split('.');
    for (const ns of bindings) {
      if (ns.kind !== 'namespace' || ns.body === undefined || ns.body < 0) continue;
      const names = src.scopes[src.scopeAt(ns.body + 1)]!.names;
      const own = names.get(name!) ?? names.get(src.exportedAs.get(name!) ?? '') ?? [];
      const found = rest.length > 0 ? this.inNamespace(src, own, rest.join('.'), kinds) : own.find((b) => kinds.has(b.kind) && b.kind !== 'import' && b.kind !== 'namespace');
      if (found) return found;
    }
    return undefined;
  }

  /** Whether the project declares the package `source` itself: `declare module 'x' { … }`, a Flow libdef. */
  private declaredHere(source: string, file: string): boolean {
    return findAmbientModuleFile(source.replace(/^node:/, ''), file, this.context) !== undefined || this.libdefs().has(source.replace(/^node:/, ''));
  }

  /** The `.js` files of Flow's libdefs, by the package each declares. */
  private libdefs(): Map<string, string[]> {
    if (!this.libdefFiles) {
      this.libdefFiles = new Map();
      for (const file of this.context.getAllFiles()) {
        if (!/(?:^|\/)flow-typed\/.*\.js$/.test(file)) continue;
        for (const found of (this.context.readFile(file) ?? '').matchAll(/\bdeclare\s+module\s+(['"])(?:node:)?([^'"]+)\1/g)) {
          const files = this.libdefFiles.get(found[2]!);
          if (files) files.push(file); else this.libdefFiles.set(found[2]!, [file]);
        }
      }
    }
    return this.libdefFiles;
  }

  private libdefNode(source: string, name: string): Node | null {
    for (const file of this.libdefs().get(source.replace(/^node:/, '')) ?? []) {
      const node = this.context.getNodesInFile(file).find((n) => n.name === name && n.kind !== 'import');
      if (node) return node;
    }
    return null;
  }

  /** The binding a node declares in its file, of one of `kinds`. */
  private declarationOf(node: Node, kinds: ReadonlySet<BindingKind>): { file: string; binding: Binding } | null {
    const src = this.source(node.filePath);
    if (!src) return null;
    for (const scope of src.scopes) {
      for (const binding of scope.names.get(node.name) ?? []) {
        if (!kinds.has(binding.kind) || binding.kind === 'import') continue;
        const line = src.line(binding.at);
        if (line >= node.startLine && line <= (node.endLine ?? node.startLine)) return { file: node.filePath, binding };
      }
    }
    // A type and a value of one name are two nodes; either names both.
    const other = src.scopes[0]!.names.get(node.name)?.find((b) => kinds.has(b.kind) && b.kind !== 'import');
    return other ? { file: node.filePath, binding: other } : null;
  }

  /**
   * What a file exports by `name`, read from its source: an import the index
   * has no node for, as of a declaration the parser gave up on.
   */
  private exported(file: string, wanted: string, kinds: ReadonlySet<BindingKind>, depth = 0): { file: string; binding: Binding } | null {
    const src = depth < 8 ? this.source(file) : null;
    if (!src) return null;
    const name = src.exportedAs.get(wanted) ?? (wanted === 'default' && src.expressionEnd(src.defaultValue) === src.defaultValue + 1 ? src.word(src.defaultValue) : wanted);
    const own = src.scopes[0]!.names.get(name)?.filter((b) => kinds.has(b.kind)) ?? [];
    const binding = own.find((b) => b.kind !== 'import' && b.kind !== 'namespace');
    if (binding) return { file, binding };
    // `export = make`, and what a namespace merged with it declares.
    const whole = src.exportEquals ? src.scopes[0]!.names.get(src.exportEquals) ?? [] : [];
    const assigned = wanted === 'default' ? whole.find((b) => kinds.has(b.kind) && b.kind !== 'import' && b.kind !== 'namespace') : this.inNamespace(src, whole, wanted, kinds);
    if (assigned) return { file, binding: assigned };
    if (own.length > 0) return this.importedDeclaration(file, name, kinds, depth + 1).declared;
    const language = languageOf(file);
    for (const from of this.context.getReExports?.(file, language) ?? []) {
      if (from.kind === 'namespace' || (from.kind === 'named' && from.exportedName !== wanted)) continue;
      const next = this.moduleFile(from.source, file);
      const found = next ? this.exported(next, from.kind === 'named' ? from.originalName : wanted, kinds, depth + 1) : null;
      if (found) return found;
    }
    return null;
  }

  /** The declaration of what `name`, whose head a file imports, names; null when it is unread, or `out` of the project. */
  private importedDeclaration(file: string, name: string, kinds: ReadonlySet<BindingKind>, depth = 0): { declared: { file: string; binding: Binding } | null; out: boolean } {
    const { node, out } = this.imported(file, name);
    let declared = node && !(languageOf(file).startsWith('t') && this.declarationsBeside(node.filePath)) ? this.declarationOf(node, kinds) : null;
    if (!declared && !out) {
      const [head, member, ...more] = name.split('.');
      const language = languageOf(file);
      const mapping = this.context.getImportMappings(file, language).find((m) => m.localName === head);
      const wanted = mapping?.isNamespace ? member : member === undefined ? mapping?.exportedName : undefined;
      const from = mapping && wanted && more.length === 0 ? this.moduleFile(mapping.source, file) : null;
      declared = from ? this.exported(from, wanted!, kinds, depth) : null;
    }
    return { declared, out };
  }

  /** `import('./x').Name`, and what a JSDoc `@typedef` gives of one. */
  private typeFrom(file: string, source: string, name: string, args: () => (Type | undefined)[]): Type | undefined {
    const language = languageOf(file);
    if (this.context.isOutOfRepoImport?.(source, file, language)) return this.declaredHere(source, file) ? undefined : outside(name, args());
    const from = this.moduleFile(source, file);
    const declared = from && name ? this.exported(from, name, TYPE_KINDS) : null;
    if (!declared) return this.unreadExport(file, source, name) ? UNREAD : undefined;
    return this.declaredType(declared.file, declared.binding, args());
  }

  // ---- JSDoc --------------------------------------------------------------

  /** The type a JS file's JSDoc gives by `tag`, for the parameter `name` when it is given. */
  private documented(file: string, src: JsSource, at: number, tag: RegExp, name?: string): Type | undefined {
    if (languageOf(file).startsWith('t')) return undefined;
    const doc = src.docBefore(at);
    if (!doc) return undefined;
    for (const found of doc.matchAll(tag)) {
      const open = found.index + found[0].length - 1;
      let close = open;
      for (let depth = 0; close < doc.length; close++) {
        if (doc[close] === '{') depth++;
        else if (doc[close] === '}' && --depth === 0) break;
      }
      if (name !== undefined && /^\s*\[?\s*([\w$]+)/.exec(doc.slice(close + 1))?.[1] !== name) continue;
      const text = doc.slice(open + 1, close).replace(/^\s*\*/gm, ' ').trim().replace(/^[?!]|=$/g, '');
      const written = text.length < 500 ? JsSource.read(`type T = ${text.replace(/^\.\.\./, '')};`, false) : null;
      const type = written ? this.documentedType(file, src, at, written, written.typeAt(3)) : undefined;
      return type && text.startsWith('...') ? { t: 'array', of: type } : type;
    }
    return undefined;
  }

  private documentedType(file: string, src: JsSource, at: number, written: JsSource, node: TypeNode): Type | undefined {
    const read = (part: TypeNode): Type | undefined => this.documentedType(file, src, at, written, part);
    return this.answers.deeper(() => {
      if (node.k === 'union') return this.union(node.of.map(read));
      if (node.k === 'array') return { t: 'array', of: read(node.of) };
      if (node.k === 'import') return node.source === null ? undefined : this.typeFrom(file, node.source, node.name, () => node.args.map(read));
      if (node.k !== 'name') return undefined;
      if (node.args.length > 0) {
        if (node.name === 'Array') return { t: 'array', of: read(node.args[0]!) };
        return node.name === 'Promise' ? { t: 'promise', of: read(node.args[0]!) } : undefined;
      }
      const head = node.name.split('.')[0]!;
      if (PRIMITIVE_NAMES.has(head) || NOTHING_NAMES.has(head) || src.lookup(head, at, (b) => TYPE_KINDS.has(b.kind)).length > 0) {
        return this.namedType(file, src, { k: 'name', name: node.name, at, end: at, args: [] }, NO_ENV);
      }
      // `@typedef {import('./command.js').Command} Command`
      const typedef = new RegExp(`@typedef\\s*\\{([^{}]*)\\}\\s*${head.replace(/\$/g, '\\$&')}(?![\\w$])`).exec(src.text);
      if (typedef) {
        const from = /^\s*import\(\s*(['"])([^'"]+)\1\s*\)\.([\w$]+)\s*$/.exec(typedef[1]!);
        return from ? this.typeFrom(file, from[2]!, from[3]!, () => []) : undefined;
      }
      if (JS_STANDARD_GLOBALS.has(head) || this.context.isAbsentName?.(head)) return outside(node.name);
      // A name the file doesn't bind is still the class's, where there is one of it.
      const classes = this.context.getNodesByName(node.name).filter((n) => LANGUAGES.has(n.language) && n.kind === 'class');
      const declared = classes.length === 1 ? this.declarationOf(classes[0]!, TYPE_KINDS) : null;
      return declared ? this.declaredType(declared.file, declared.binding, []) : undefined;
    });
  }

  private importedType(file: string, name: string, args: () => (Type | undefined)[]): Type | undefined {
    const { declared, out } = this.importedDeclaration(file, name, TYPE_KINDS);
    if (out) return outside(name.slice(name.lastIndexOf('.') + 1), args());
    return declared ? this.declaredType(declared.file, declared.binding, args()) : this.unfound(file, name);
  }

  private importedValue(file: string, name: string): Type | undefined {
    const language = languageOf(file);
    if (!name.includes('.') && this.context.getImportMappings(file, language).some((m) => m.localName === name && m.isNamespace)) {
      return this.imported(file, name).out ? outside(name) : { t: 'module', file, local: name };
    }
    const made = name.includes('.') ? undefined : this.defaultExport(file, name);
    if (made) return made.type;
    const { declared, out } = this.importedDeclaration(file, name, VALUE_KINDS);
    if (out) return outside(name.slice(name.lastIndexOf('.') + 1));
    return declared ? this.bindingType(declared.file, declared.binding) : this.unfound(file, name);
  }

  /** What `name` is, which a file imports and which isn't found: unread, where the import names a file of the project. */
  private unfound(file: string, name: string): Type | undefined {
    const head = name.split('.')[0];
    const mapping = this.context.getImportMappings(file, languageOf(file)).find((m) => m.localName === head);
    return mapping && this.unreadExport(file, mapping.source, mapping.isNamespace ? name.split('.')[1] : mapping.exportedName) ? UNREAD : undefined;
  }

  /** Whether `name` of the module a file names as `source` may be from a file of the project that isn't found. */
  private unreadExport(file: string, source: string, name: string | undefined, depth = 0): boolean {
    const from = this.moduleFile(source, file);
    if (!from) return OWN_IMPORT.test(source);
    return depth < 8 && (this.context.getReExports?.(from, languageOf(from)) ?? []).some((e) =>
      e.kind === 'wildcard' ? this.unreadExport(from, e.source, name, depth + 1)
        : e.kind === 'named' && e.exportedName === name && this.unreadExport(from, e.source, e.originalName, depth + 1));
  }

  /** What a file's `exports.name = …` give, by name, and its `module.exports = …` by ''. */
  private commonJsExports(file: string): Map<string, number> | null {
    const src = this.source(file);
    if (!src) return null;
    let found = this.commonJs.get(file);
    if (!found) {
      this.commonJs.set(file, (found = new Map()));
      for (let i = 0; i < src.count; i = src.next(i)) {
        let at = src.is(i, 'module') && src.is(i + 1, '.') ? i + 2 : i;
        if (!src.is(at, 'exports') || src.is(at - 1, '.') !== (at > i)) continue;
        const name = src.is(at + 1, '.') && src.isId(at + 2) ? src.word(at + 2) : '';
        if (name) at += 2;
        if (src.is(at + 1, '=') && !found.has(name)) found.set(name, at + 2);
      }
    }
    return found;
  }

  /** What the module a file names as `source` exports. */
  private moduleNamed(file: string, source: string): Type | undefined {
    if (this.context.isOutOfRepoImport?.(source, file, languageOf(file)) === true && !this.declaredHere(source, file)) return outside();
    const from = this.moduleFile(source, file);
    return from ? this.moduleExports(from) : OWN_IMPORT.test(source) ? UNREAD : undefined;
  }

  private moduleExports(file: string): Type | undefined {
    const whole = this.commonJsExports(file)?.get('');
    if (whole === undefined) return { t: 'exports', file };
    return this.answers.once(`value ${file}:${whole}`, () => this.expression(file, this.source(file)!, whole).type);
  }

  /** The value of a default import whose module exports an expression, `export default makeThing({ … })`. */
  private defaultExport(file: string, name: string): { type: Type | undefined } | null {
    const language = languageOf(file);
    const mapping = this.context.getImportMappings(file, language).find((m) => m.localName === name);
    if (!mapping || !(mapping.isDefault || mapping.exportedName === 'default') || this.imported(file, name).out) return null;
    const from = this.moduleFile(mapping.source, file);
    const at = from ? this.source(from)?.defaultValue ?? -1 : -1;
    if (at < 0) return null;
    const src = this.source(from!)!;
    const declares = src.functionAt.has(at) || src.is(at, 'class') || src.is(at, 'abstract') || src.is(at, 'interface');
    if (declares || src.expressionEnd(at) === at + 1) return null;
    return { type: this.answers.once(`value ${from}:${at}`, () => this.expression(from!, this.source(from!)!, at).type) };
  }

  // ---- Members ------------------------------------------------------------

  /** What a class's or an interface's type parameters stand for in an instance of it. */
  private envOf(type: Type & { t: 'instance' | 'class' }, { file, cls }: Declaration, self: Type): Env {
    const env: Env = new Map([['this', self]]);
    cls.typeParameters.forEach((p, i) => {
      const arg = type.args[i] ?? (type.args.length > 0 && p.fallback >= 0 ? this.typeAt(file, p.fallback, env) : undefined);
      if (arg) env.set(p.name, arg);
    });
    return env;
  }

  /** The declarations of a class or an interface: several when they merge. */
  private declarations(file: string, at: number): Declaration[] {
    const src = this.source(file);
    const cls = src?.classes.get(at);
    if (!src || !cls) return [];
    if (!cls.name) return [{ file, cls }];
    const beside = src.lookup(cls.name, cls.at, (b) => b.cls !== undefined).map((b) => b.cls!);
    const out = [cls, ...(beside.includes(cls) ? beside.filter((c) => c !== cls) : [])].map((c): Declaration => ({ file, cls: c }));
    for (const other of this.mergedElsewhere(file, src, cls)) {
      const more = this.source(other.file)?.classes.get(other.at);
      if (more && !out.some((d) => d.cls === more)) out.push({ file: other.file, cls: more });
    }
    return out;
  }

  /**
   * Where else a class or an interface is declared, and its members with it:
   * a global one in any `declare global` or script `.d.ts`, a module's own in
   * the `declare module './its-file' { … }` of another.
   */
  private mergedElsewhere(file: string, src: JsSource, cls: ClassInfo): { file: string; at: number }[] {
    const key = `${file}:${cls.at}`;
    let found = this.merged.get(key);
    if (found) return found;
    this.merged.set(key, (found = []));
    const name = cls.name!;
    const line = src.line(cls.at);
    const nodes = this.context.getNodesByName(name).filter((n) => LANGUAGES.has(n.language) && (n.kind === 'class' || n.kind === 'interface'));
    const own = nodes.find((n) => n.filePath === file && n.startLine <= line && (n.endLine ?? n.startLine) >= line);
    if (!own || nodes.length < 2 || nodes.length > MAX_MERGED) return found;
    const around = this.namespaceOf(own);
    const anywhere = { ...this.refAt(file, src, cls.at, name), filePath: '' };
    const merges = around
      ? (n: Node): boolean => around.global && this.inGlobalNamespace(n, around.path, file)
      : this.inScope(own, anywhere, this.context)
        ? (n: Node): boolean => !this.namespaceOf(n) && this.inScope(n, anywhere, this.context)
        : (n: Node): boolean => n.kind === 'interface' && n.filePath !== file && this.augments(n, file);
    for (const n of nodes) {
      const at = n !== own && merges(n) ? this.declarationOf(n, TYPE_KINDS)?.binding.cls?.at : undefined;
      if (at !== undefined) found.push({ file: n.filePath, at });
    }
    return found;
  }

  /** The innermost namespace a node is declared in. */
  private namespaceOf(node: Node): NamespaceBlock | undefined {
    return namespaceBlocks(node.filePath, this.context).filter((block) => inBlock(node, block)).sort((a, b) => b.path.length - a.path.length)[0];
  }

  /** Whether a node is the global namespace `path`'s for `file`: a test's globals are its tests' only. */
  private inGlobalNamespace(node: Node, path: string, file: string): boolean {
    const around = this.namespaceOf(node);
    return around !== undefined && around.global && around.path === path && (!isTestFile(node.filePath) || isTestFile(file));
  }

  /** Whether a node is in a `declare module 'x' { … }` that adds to what `file` exports. */
  private augments(node: Node, file: string): boolean {
    const text = this.context.readFile(node.filePath);
    if (!text || !/\bdeclare\s+module\s*['"]/.test(text)) return false;
    const block = scanAmbientModules(text).blocks.find((b) => !b.pattern && inBlock(node, b));
    const from = block && this.moduleFile(block.specifier, node.filePath);
    return from === file || (!!from && this.exported(from, node.name, TYPE_KINDS)?.file === file);
  }

  /** What a class extends, or an interface extends; undefined entries for what can't be read. */
  private bases(type: Type & { t: 'instance' | 'class' }, self: Type = type): (Type | undefined)[] {
    const out: (Type | undefined)[] = [];
    for (const declaration of this.declarations(type.file, type.at)) {
      const { file, cls } = declaration;
      const src = this.source(file)!;
      const env = this.envOf(type, declaration, self);
      if (cls.superclass >= 0) {
        const { type: base, end } = this.chain(file, src, cls.superclass);
        const args = src.is(end, '<') ? src.typeArguments(end)?.args.map((a) => this.typeOf(file, src, a, env)) ?? [] : [];
        if (base?.t === 'class') out.push({ ...base, t: type.t, args });
        else if (base?.t === 'outside') out.push(outside(base.name, args));
        else out.push(undefined);
      }
      if (cls.kind === 'interface') for (const at of cls.supertypes) out.push(this.typeAt(file, at, env));
    }
    return out;
  }

  /** The members `name` of a type, its own or inherited; `outside` when an ancestor the project doesn't declare may have it. */
  private find(type: Type, name: string, self: Type = type, seen = new Set<string>()): Found | 'outside' | 'absent' | undefined {
    switch (type.t) {
      case 'instance':
      case 'class': {
        const key = `${type.file}:${type.at}`;
        if (seen.has(key)) return 'absent';
        if (seen.size > 40) return undefined;
        seen.add(key);
        const declarations = this.declarations(type.file, type.at);
        if (declarations.length === 0) return undefined;
        for (const declaration of declarations) {
          const { file, cls } = declaration;
          const members = cls.members.get(name)?.filter((m) => cls.kind === 'interface' ? type.t === 'instance' : m.isStatic === (type.t === 'class'));
          if (members && members.length > 0) return { members, file, env: this.envOf(type, declaration, self), declaredBy: cls.kind, self };
        }
        // (An index signature says any name is a member.)
        let answer: 'outside' | 'absent' | undefined = declarations.some((d) => d.cls.index >= 0) ? undefined : 'absent';
        for (const base of this.bases(type, self)) {
          const found = base ? this.find(base, name, self, seen) : undefined;
          if (typeof found === 'object') return found;
          if (found === 'outside' && answer === 'absent') answer = 'outside';
          if (found === undefined) answer = undefined;
        }
        // An abstract class need not declare what an interface it implements does.
        if (answer === 'absent' && type.t === 'instance') {
          for (const declaration of declarations) {
            const { file, cls } = declaration;
            if (cls.kind !== 'class' || !cls.abstract) continue;
            for (const at of cls.supertypes) {
              const base = this.typeAt(file, at, this.envOf(type, declaration, self));
              const found = base ? this.find(base, name, self, seen) : undefined;
              if (typeof found === 'object') return found;
            }
          }
        }
        return answer;
      }
      case 'object': {
        const body = this.source(type.file)?.typeBody(type.open);
        if (!body) return undefined;
        const members = body.members.get(name);
        if (members) return { members, file: type.file, env: type.env, declaredBy: 'object', self };
        return body.index >= 0 ? undefined : 'absent';
      }
      case 'intersection': {
        let answer: 'outside' | 'absent' | undefined = 'absent';
        for (const part of type.of) {
          const found = this.find(part, name, self, seen);
          if (typeof found === 'object') return found;
          if (found === undefined) answer = undefined;
          else if (found === 'outside' && answer === 'absent') answer = 'outside';
        }
        return answer;
      }
      case 'outside':
      case 'promise':
      case 'array':
      case 'tuple':
      case 'primitive': return 'outside';
      case 'function': return 'absent';
      case 'literal': return this.literalEntry(type, name) === 'absent' ? 'absent' : undefined;
      default: return undefined;
    }
  }

  /** The type of `value.name`. */
  private member(type: Type, name: string): Type | undefined {
    return this.answers.deeper(() => {
      switch (type.t) {
        case 'union': return this.union(type.of.filter((p) => p.t !== 'nothing').map((p) => this.member(p, name)));
        case 'instance':
        case 'class':
        case 'object':
        case 'intersection': {
          // `Object.assign(run, { skip: runSkipping })`
          for (const part of type.t === 'intersection' ? type.of : []) {
            const own = part.t === 'literal' ? this.literalMember(part, name) : undefined;
            if (own) return own;
          }
          const found = this.find(type, name);
          if (typeof found === 'object') return this.memberType(found);
          if (type.t === 'intersection' && found === 'outside') {
            // `Create & Record<Alias, Create>`: any other key is the record's.
            const record = type.of.find((p) => p.t === 'outside' && p.name === 'Record');
            if (record) return this.member(record, name);
          }
          // What a class of the project inherits from outside it: `on` of a stream gives the stream back.
          if (found === 'outside') return type.t === 'instance' ? { t: 'builtin', on: type, name } : outside();
          if (found === 'absent' && (type.t === 'instance' || type.t === 'class')) return this.assignedMember(type, name);
          if (type.t === 'object' && found === undefined) {
            const body = this.source(type.file)!.typeBody(type.open);
            return body.index >= 0 ? this.typeAt(type.file, body.index, type.env) : undefined;
          }
          return found === undefined ? UNREAD : undefined;
        }
        case 'literal': return this.literalMember(type, name);
        case 'module': return this.importedValue(type.file, `${type.local}.${name}`);
        case 'exports': {
          const declared = this.exported(type.file, name, VALUE_KINDS);
          if (declared) return this.bindingType(declared.file, declared.binding);
          // `exports.name = …`
          const at = this.commonJsExports(type.file)?.get(name);
          return at === undefined ? undefined : this.answers.once(`value ${type.file}:${at}`, () => this.expression(type.file, this.source(type.file)!, at).type);
        }
        case 'array':
        case 'tuple':
        case 'promise':
          return name === 'length' ? PRIMITIVE : { t: 'builtin', on: type, name };
        case 'outside':
          // (A project puts what it likes on `window`.)
          if (WINDOWS.has(type.name) && !JS_STANDARD_GLOBALS.has(name)) return undefined;
          if (type.name === 'Record' && type.args.length === 2) return type.args[1];
          return type.args.length > 0 || JS_BUILT_INS.has(type.name) ? { t: 'builtin', on: type, name } : outside();
        case 'primitive': return outside();
        case 'unread': return UNREAD;
        default: return undefined;
      }
    });
  }

  /** What any member of a type is. */
  private anyMember(type: Type): Type | undefined {
    if (type.t !== 'instance' && type.t !== 'object') return undefined;
    const names = type.t === 'object' ? [...(this.source(type.file)?.typeBody(type.open).members.keys() ?? [])] : this.declarations(type.file, type.at).flatMap((d) => [...d.cls.members.keys()]);
    return names.length > MAX_KEYS ? undefined : this.union(names.map((name) => this.member(type, name)));
  }

  private memberType(found: Found): Type | undefined {
    const { members, file, env, self } = found;
    const first = members.find((m) => m.kind !== 'setter') ?? members[0]!;
    if (first.kind === 'method') return { t: 'function', signatures: this.overloads(members.flatMap((m) => m.fn ?? [])).map((fn) => ({ file, fn, env, self })) };
    if (first.kind === 'getter') return first.fn ? this.result({ file, fn: first.fn, env, self }, null) : undefined;
    if (first.kind === 'setter') return undefined;
    if (first.type >= 0) return this.typeAt(file, first.type, env);
    return first.init >= 0 ? this.answers.once(`value ${file}:${first.init}`, () => this.expression(file, this.source(file)!, first.init).type) : undefined;
  }

  /** The signatures a call may use: an overloaded function's own, its implementation aside. */
  private overloads(fns: FunctionInfo[]): FunctionInfo[] {
    const declared = fns.filter((fn) => fn.body < 0);
    return declared.length > 0 && declared.length < fns.length ? declared : fns;
  }

  /** A JS class's field, by what its own methods set it to: `this.store = new Store()`. */
  private assignedMember(type: Type & { t: 'instance' | 'class' }, name: string): Type | undefined {
    if (type.t === 'class') return undefined;
    const src = this.source(type.file);
    const cls = src?.classes.get(type.at);
    if (!src || !cls) return undefined;
    const key = `${type.file}:${type.at}`;
    let fields = this.assigned.get(key);
    if (!fields) {
      this.assigned.set(key, (fields = new Map()));
      for (let i = cls.open + 1; i < cls.close; i++) {
        if (!src.is(i, 'this') || !src.is(i + 1, '.') || !src.isId(i + 2) || !src.is(i + 3, '=')) continue;
        const values = fields.get(src.word(i + 2));
        if (values) values.push(i + 4); else fields.set(src.word(i + 2), [i + 4]);
      }
    }
    const values = fields.get(name);
    if (!values || values.length > 6) return undefined;
    return this.answers.once(`field ${key}.${name}`, () => {
      for (const at of values) {
        const written = this.documented(type.file, src, at - 4, DOC_TYPE);
        if (written) return written;
      }
      return this.union(values.map((at) => this.expression(type.file, src, at).type));
    });
  }

  private literalMember(type: Type & { t: 'literal' }, name: string): Type | undefined {
    const entry = this.literalEntry(type, name);
    if (typeof entry === 'string') return undefined;
    if ('spread' in entry) return this.member(entry.spread, name);
    const src = this.source(type.file)!;
    if (src.is(entry.at + 1, ':')) return this.expression(type.file, src, entry.at + 2).type;
    const fn = src.functionAt.get(entry.at);
    return fn?.inObject ? { t: 'function', signatures: [{ file: type.file, fn, env: NO_ENV, self: type }] } : this.identifier(type.file, src, entry.at, name);
  }

  /** What gives an object literal its member `name`, the last that does: an entry of its own, or a value it spreads. */
  private literalEntry(type: Type & { t: 'literal' }, name: string): { at: number } | { spread: Type } | 'unread' | 'absent' {
    const src = this.source(type.file);
    if (!src) return 'unread';
    const close = src.mate[type.open]!;
    let found: { at: number } | { spread: Type } | 'unread' | 'absent' = 'absent';
    for (let i = type.open + 1; i < close;) {
      if (src.is(i, '...')) {
        const spread = this.expression(type.file, src, i + 1).type;
        const has = spread && this.has(spread, name);
        if (has) found = { spread };
        else if (has === undefined && found === 'absent') found = 'unread';
      } else if ((src.stringAt(i) ?? src.word(i)) === name && (src.is(i + 1, ':') || src.is(i + 1, ',') || i + 1 === close || src.functionAt.get(i)?.inObject)) {
        found = { at: i };
      }
      while (i < close && !src.is(i, ',')) i = src.next(i);
      i++;
    }
    return found;
  }

  /** Whether a value has a member `name`; undefined when that can't be told. */
  private has(type: Type, name: string): boolean | undefined {
    switch (type.t) {
      case 'nothing':
      case 'primitive': return false;
      case 'union':
      case 'intersection': {
        const parts = type.of.map((p) => this.has(p, name));
        return parts.includes(true) ? true : parts.includes(undefined) ? undefined : false;
      }
      case 'literal': {
        const entry = this.literalEntry(type, name);
        return entry === 'unread' ? undefined : entry !== 'absent';
      }
      case 'instance':
      case 'class':
      case 'object': {
        const found = this.find(type, name);
        return typeof found === 'object' ? true : found === 'absent' ? false : undefined;
      }
      default: return undefined;
    }
  }

  // ---- Names --------------------------------------------------------------

  /** The type of the value `name` names at a token. */
  private identifier(file: string, src: JsSource, at: number, name: string): Type | undefined {
    const bindings = src.lookup(name, at, (b) => VALUE_KINDS.has(b.kind));
    if (bindings.length === 0) {
      if (name === 'undefined' || name === 'null') return NOTHING;
      if (name === 'arguments') return undefined;
      // A name nothing binds is the runtime's, unless another script may declare it.
      if (JS_BUILT_INS.has(name) || this.context.isAbsentName?.(name)) return outside(name);
      if (!JS_STANDARD_GLOBALS.has(name)) return undefined;
      const ref = this.refAt(file, src, at, name);
      return this.context.getNodesByName(name).some((n) => LANGUAGES.has(n.language) && n.filePath !== file && this.inScope(n, ref, this.context)) ? undefined : outside(name);
    }
    // Of a name declared again, the nearest before it.
    const binding = bindings.filter((b) => b.at <= at).pop() ?? bindings[0]!;
    return this.narrowed(file, src, at, name, this.bindingType(file, binding, bindings));
  }

  private bindingType(file: string, binding: Binding, all: Binding[] = [binding]): Type | undefined {
    switch (binding.kind) {
      case 'import': return this.importedValue(file, binding.name);
      case 'class': return { t: 'class', file, at: binding.at, args: [] };
      case 'enum': return outside('enum');
      case 'function': {
        const src = this.source(file)!;
        const declared = all.length > 1 ? all : src.lookup(binding.name, binding.at, (b) => b.kind === 'function');
        return { t: 'function', signatures: this.overloads(declared.flatMap((b) => (b.kind === 'function' ? b.fn! : []))).map((fn) => ({ file, fn, env: NO_ENV })) };
      }
      case 'variable':
      case 'parameter':
        return this.answers.once(`name ${file}:${binding.at}`, () => {
          const src = this.source(file);
          if (!src) return undefined;
          let type = binding.kind === 'parameter' ? this.parameterType(file, src, binding.fn!, binding.index!) : this.variableType(file, src, binding);
          for (const step of binding.path ?? []) type = this.taken(type, step);
          return type ?? (binding.fallback !== undefined && binding.fallback >= 0 ? this.expression(file, src, binding.fallback).type : undefined);
        });
      default: return undefined;
    }
  }

  private taken(type: Type | undefined, step: PatternStep): Type | undefined {
    if (!type) return undefined;
    if ('key' in step) return this.member(type, step.key);
    if ('index' in step) return type.t === 'tuple' ? type.of[step.index] : this.elementOf(type);
    return type.t === 'array' ? type : undefined;
  }

  private variableType(file: string, src: JsSource, binding: Binding): Type | undefined {
    const info = binding.variable!;
    if (info.type >= 0) return this.typeAt(file, info.type, NO_ENV);
    const documented = this.documented(file, src, binding.at, DOC_TYPE);
    if (documented) return documented;
    if (info.each >= 0) return info.eachOf ? this.awaited(this.elementOf(this.expression(file, src, info.each).type)) : PRIMITIVE;
    const value = info.init >= 0 ? this.expression(file, src, info.init).type : undefined;
    if ((info.init >= 0 && value?.t !== 'nothing') || info.keyword === 'const') return value;
    // `let app;`, set below: by what it is set to, where that agrees.
    const scope = src.scopes.find((s) => s.names.get(binding.name)?.includes(binding));
    if (!scope) return undefined;
    const values: (Type | undefined)[] = [];
    for (let i = binding.at + 1; i < scope.end && values.length <= 4; i++) {
      if (src.is(i, binding.name) && src.is(i + 1, '=') && !src.is(i - 1, '.') && src.lookup(binding.name, i, (b) => VALUE_KINDS.has(b.kind)).includes(binding)) {
        values.push(this.expression(file, src, i + 2).type);
      }
    }
    return values.length > 4 ? undefined : this.union(values);
  }

  private parameterType(file: string, src: JsSource, fn: FunctionInfo, index: number): Type | undefined {
    const p = fn.parameters[index];
    if (!p) return undefined;
    if (p.type >= 0) return this.typeAt(file, p.type, NO_ENV);
    const documented = p.name ? this.documented(file, src, fn.at, DOC_PARAM, p.name) : undefined;
    if (documented) return documented;
    const given = this.signaturesOf(this.contextOf(file, src, fn.at));
    const types = given.map((signature) => this.argumentType(signature, index, signature.env));
    if (p.rest) return { t: 'array', of: this.union(types) };
    return this.union(types) ?? (p.init >= 0 ? this.expression(file, src, p.init).type : undefined);
  }

  /** The type a signature's parameter list gives the argument at `index`. */
  private argumentType(signature: Signature, index: number, env: Env): Type | undefined {
    if (signature.fn === PASSED_BY_POSITION) return env.get(`${index}`) ?? env.get('*');
    const parameters = signature.fn.parameters.filter((p) => p.name !== 'this');
    const last = parameters[parameters.length - 1];
    const p = parameters[index] ?? (last?.rest ? last : undefined);
    if (!p) return undefined;
    const type = p.type >= 0 ? this.typeAt(signature.file, p.type, env) : undefined;
    if (!p.rest) return type;
    return type?.t === 'tuple' ? type.of[index - parameters.indexOf(p)] : this.elementOf(type);
  }

  /**
   * The type of a name where a test before it holds: in the block of `if (x
   * instanceof Foo)` or of `if (isFoo(x))`, after `x.isFoo() &&`, and past an
   * `if (!x.isFoo()) return;`.
   */
  private narrowed(file: string, src: JsSource, at: number, name: string, type: Type | undefined): Type | undefined {
    if (type && type.t !== 'unread' && type.t !== 'union' && type.t !== 'instance' && type.t !== 'outside' && type.t !== 'object') return type;
    const tested = (end: number, past = false): Type | undefined => this.tested(file, src, end, name, type, past);
    // Every part of an `&&` holds past it; of an `||` none need.
    const head = (from: number, to: number): Type | undefined => {
      let found: Type | undefined;
      for (let i = from; i < to; i = src.next(i)) {
        if (src.is(i, '||')) return undefined;
        if (src.is(i, '&&')) found ??= tested(i);
      }
      return found ?? tested(to);
    };
    for (let k = at - 1, hops = 0; k >= 0 && hops < 40; hops++) {
      if (src.is(k, '&&') || src.is(k, '?')) {
        const made = tested(k);
        if (made) return made;
      }
      if (src.is(k, ';') || src.is(k, '{') || src.is(k, '}') || src.is(k, ':') || src.is(k, '||')) break;
      const open = src.mate[k]!;
      if (src.is(k, ')') && open >= 0 && src.is(open - 1, 'if')) {
        const made = head(open + 1, k);
        if (made) return made;
        break;
      }
      k = open >= 0 && open < k ? open - 1 : k - 1;
    }
    for (let open = src.around[at]!, hops = 0; open >= 0 && hops < 12; open = src.around[open]!, hops++) {
      if (!src.is(open, '{') || !src.is(open - 1, ')') || !src.is(src.mate[open - 1]! - 1, 'if')) continue;
      const made = head(src.mate[open - 1]! + 1, open - 1);
      if (made) return made;
    }
    const exits = this.exitsOf(file, src).get(name);
    for (let k = (exits?.length ?? 0) - 1, looked = 0; k >= 0 && looked < 20; k--) {
      const exit = exits![k]!;
      if (exit.end > at) continue;
      looked++;
      if (exit.block >= 0 && src.mate[exit.block]! < at) continue;
      if (at - exit.end > 2000 || this.functionAround(src, exit.end) !== this.functionAround(src, at)) continue;
      let set = false;
      for (let i = exit.end; i < at && !set; i++) set = src.is(i, name) && src.is(i + 1, '=') && !src.is(i - 1, '.');
      const made = set ? undefined : tested(exit.test, true);
      if (made) return made;
    }
    return type;
  }

  /** What the test that ends before `end` says `name` is where it holds, or `past` its negation. */
  private tested(file: string, src: JsSource, end: number, name: string, type: Type | undefined, past: boolean): Type | undefined {
    const plain = (i: number): boolean => src.is(i, name) && !src.is(i - 1, '.') && (past || !src.is(i - 1, '!'));
    if (src.isId(end - 1) && src.is(end - 2, 'instanceof') && plain(end - 3)) {
      if (!past && src.is(end - 4, '(') && src.is(end - 5, '!')) return undefined;
      const made = this.chain(file, src, end - 1).type;
      return made?.t === 'class' ? { ...made, t: 'instance' } : made?.t === 'outside' ? outside(made.name) : undefined;
    }
    if (!src.is(end - 1, ')')) return undefined;
    const open = src.mate[end - 1]!;
    if (!src.isId(open - 1)) return undefined;
    let guard: Signature | undefined;
    let subject = 'this';
    if (src.is(open - 2, '.') && plain(open - 3)) {
      const member = type && this.member(type, src.word(open - 1));
      guard = this.signaturesOf(member)[0];
    } else if (open === end - 3 && src.is(end - 2, name) && !src.is(open - 2, '.') && (past || !src.is(open - 2, '!'))) {
      const callee = this.identifier(file, src, open - 1, src.word(open - 1));
      guard = callee?.t === 'function' ? callee.signatures[0] : undefined;
      subject = guard?.fn.parameters[0]?.name ?? '';
    }
    const written = guard && guard.fn.returns >= 0 ? this.source(guard.file)?.typeAt(guard.fn.returns) : undefined;
    if (!guard || written?.k !== 'predicate' || written.subject !== subject || !written.type) return undefined;
    return this.result({ ...guard, fn: { ...guard.fn, returns: written.type.at } }, { file, src, open });
  }

  /** The `if (!test(x)) return;` of a file, by the name each tests. */
  private exitsOf(file: string, src: JsSource): Map<string, Exit[]> {
    let exits = this.exits.get(file);
    if (exits) return exits;
    this.exits.set(file, (exits = new Map()));
    const leaves = (i: number): boolean => src.is(i, 'return') || src.is(i, 'throw') || src.is(i, 'continue') || src.is(i, 'break');
    for (let i = 0; i < src.count; i++) {
      if (!src.is(i, 'if') || !src.is(i + 1, '(') || !src.is(i + 2, '!')) continue;
      const close = src.mate[i + 1]!;
      // `!x.isFoo()`, `!isFoo(x)`, `!(x instanceof Foo)`, and nothing else.
      const wrapped = src.is(i + 3, '(');
      const last = wrapped ? src.mate[i + 3]! : close;
      const name = wrapped || src.is(i + 4, '.') ? src.word(i + 3 + (wrapped ? 1 : 0)) : src.word(i + 5);
      if (wrapped ? last !== close - 1 : src.mate[close - 1]! !== i + (src.is(i + 4, '.') ? 6 : 4)) continue;
      let end = close + 1;
      if (src.is(end, '{')) {
        let out = false;
        for (let k = end + 1; k < src.mate[end]! && !out; k = src.next(k)) out = leaves(k);
        if (!out) continue;
        end = src.mate[end]! + 1;
      } else if (!leaves(end)) {
        continue;
      }
      const list = exits.get(name);
      const exit = { test: last, end, block: src.around[i]! };
      if (list) list.push(exit); else exits.set(name, [exit]);
    }
    return exits;
  }

  private functionAround(src: JsSource, at: number): number {
    let s = src.scopeAt(at);
    while (s > 0 && !src.scopes[s]!.fn) s = src.scopes[s]!.parent;
    return s;
  }

  // ---- Expressions --------------------------------------------------------

  /** The type of the expression at `i`, and the token past what was read of it. */
  private expression(file: string, src: JsSource, i: number): { type: Type | undefined; end: number } {
    if (!this.answers.enter()) return { type: undefined, end: src.count };
    try {
      let { type, end } = this.operand(file, src, i);
      while (true) {
        if (src.is(end, '&&')) {
          ({ type, end } = this.operand(file, src, end + 1));
        } else if (src.is(end, '||') || src.is(end, '??')) {
          const right = this.operand(file, src, end + 1);
          type = this.union([type && this.withoutNothing(type), right.type]);
          end = right.end;
        } else {
          break;
        }
      }
      if (src.is(end, '?')) {
        const yes = this.expression(file, src, end + 1);
        if (!src.is(yes.end, ':')) return { type: undefined, end: yes.end };
        const no = this.expression(file, src, yes.end + 1);
        return { type: this.union([yes.type, no.type]), end: no.end };
      }
      if (src.is(end, '=')) return this.expression(file, src, end + 1);
      return { type, end };
    } finally {
      this.answers.leave();
    }
  }

  /** An operand of `&&`, `||` and `??`: a unary expression, its casts, and arithmetic or a comparison on it. */
  private operand(file: string, src: JsSource, i: number): { type: Type | undefined; end: number } {
    let { type, end } = this.unary(file, src, i);
    while (end < src.count) {
      if ((src.is(end, 'as') || src.is(end, 'satisfies')) && !src.newLineBefore(end)) {
        const cast = src.typeAt(end + 1);
        if (cast.k === 'unread') return { type: undefined, end: end + 1 };
        // (`as const` keeps the value's own type; `as any` and `as unknown` leave none.)
        if (src.is(end, 'as') && !src.is(end + 1, 'const')) type = this.typeOf(file, src, cast, NO_ENV);
        end = src.is(end + 1, 'const') ? end + 2 : cast.end;
      } else if (['+', '-', '*', '/', '%', '**', '==', '===', '!=', '!==', '<', '>', '<=', '>=', '&', '|', '^', 'instanceof', 'in'].includes(src.word(end)) && src.kinds[end]! <= 2) {
        end = this.unary(file, src, src.is(end, '>') && src.is(end + 1, '>') ? end + 2 : end + 1).end;
        type = PRIMITIVE;
      } else {
        break;
      }
    }
    return { type, end };
  }

  private unary(file: string, src: JsSource, i: number): { type: Type | undefined; end: number } {
    if (src.kinds[i] === 2) {
      if (['!', '-', '+', '~', '++', '--'].includes(src.word(i))) return { type: PRIMITIVE, end: this.unary(file, src, i + 1).end };
      if (src.is(i, '<') && !src.functionAt.has(i)) {
        const cast = src.typeAt(i + 1);
        if (cast.k === 'unread' || !src.is(cast.end, '>')) return { type: undefined, end: i + 1 };
        return { type: this.typeOf(file, src, cast, NO_ENV), end: this.unary(file, src, cast.end + 1).end };
      }
    } else if (src.kinds[i] === TK_ID && !src.is(i + 1, '=>')) {
      if (src.is(i, 'await')) {
        const inner = this.unary(file, src, i + 1);
        return { type: this.awaited(inner.type), end: inner.end };
      }
      if (src.is(i, 'typeof') || src.is(i, 'void') || src.is(i, 'delete')) return { type: PRIMITIVE, end: this.unary(file, src, i + 1).end };
      if (src.is(i, 'yield')) return { type: undefined, end: src.expressionEnd(i) };
    }
    return this.chain(file, src, i);
  }

  private chainsOf(file: string): Chains<Type> {
    let chains = this.chains.get(file);
    if (!chains) this.chains.set(file, (chains = new Chains()));
    return chains;
  }

  /** Read the chain `a.b(…)[0].c` that starts at `i`, up to the link asked by `until`. */
  private chain(file: string, src: JsSource, i: number, until = Infinity): { type: Type | undefined; end: number; met: boolean } {
    const first = { at: i, end: this.operandEnd(src, i), type: () => this.primary(file, src, i) };
    return readChain(this.answers, this.chainsOf(file), file, i, until, first, (at) => this.link(file, src, at));
  }

  /** What the token at `at` does to the value before it: `.name`, `!`, `[key]` and a call are links of a chain. */
  private link(file: string, src: JsSource, at: number): ChainLink<Type> | null {
    if (src.is(at, '.') || (src.is(at, '?.') && src.isId(at + 1))) {
      if (!src.isId(at + 1)) return null;
      const type = (on: Type | undefined): Type | undefined => {
        const held = on && this.withoutNothing(on);
        return held && this.member(held, src.word(at + 1));
      };
      return { at: at + 1, end: at + 2, type };
    }
    if (src.is(at, '!') && !src.newLineBefore(at)) return { at, end: at + 1, type: (on) => on && this.withoutNothing(on) };
    if (src.is(at, '[') || (src.is(at, '?.') && src.is(at + 1, '['))) {
      const open = src.is(at, '[') ? at : at + 1;
      const key = src.mate[open] === open + 2 ? src.stringAt(open + 1) : null;
      return { at: open, end: src.next(open), type: (on) => on && (key !== null ? this.member(on, key) : this.indexed(src, open, on)) };
    }
    const open = this.callOpens(src, at);
    if (open < 0) return null;
    const typeArguments = open > at ? src.typeArguments(src.is(at, '?.') ? at + 1 : at)?.args ?? [] : [];
    return { at: open, end: src.next(open), type: (on) => on && this.called(file, src, this.withoutNothing(on), open, typeArguments) };
  }

  private indexed(src: JsSource, open: number, type: Type): Type | undefined {
    if (type.t === 'tuple' && src.kinds[open + 1] === TK_NUMBER && src.mate[open] === open + 2) return type.of[Number(src.word(open + 1))];
    if (type.t === 'outside' && type.name === 'Record') return type.args[1];
    if (type.t === 'object') {
      const body = this.source(type.file)!.typeBody(type.open);
      return body.index >= 0 ? this.typeAt(type.file, body.index, type.env) : undefined;
    }
    return type.t === 'outside' ? undefined : this.elementOf(type);
  }

  /** The token past a chain's first operand. */
  private primaryEnd(src: JsSource, i: number): number {
    if (src.is(i, 'new')) {
      let at = i + 1;
      if (src.is(at, '(')) at = src.next(at);
      else for (at++; src.is(at, '.'); at += 2);
      if (src.is(at, '<')) at = src.typeArguments(at)?.end ?? at;
      return src.is(at, '(') ? src.next(at) : at;
    }
    const fn = src.functionAt.get(i);
    return fn && !fn.inObject ? fn.end : src.next(i);
  }

  /** As primaryEnd, past what is read of the operand with it: a class's body, the module `require` names. */
  private operandEnd(src: JsSource, i: number): number {
    if (src.is(i, 'class')) {
      const cls = src.classes.get(src.isId(i + 1) && src.classes.has(i + 1) ? i + 1 : i);
      if (cls) return cls.close + 1;
    }
    if ((src.is(i, 'import') || src.is(i, 'require')) && src.is(i + 1, '(') && src.stringAt(i + 2) !== null) return src.next(i + 1);
    return Math.max(this.primaryEnd(src, i), i + 1);
  }

  private primary(file: string, src: JsSource, i: number): Type | undefined {
    const kind = src.kinds[i];
    if (kind === TK_STRING || kind === TK_NUMBER || kind === TK_TEMPLATE) return PRIMITIVE;
    if (kind === TK_REGEX) return outside('RegExp');
    if (kind === TK_JSX) return outside('Element');
    const fn = src.functionAt.get(i);
    if (fn && !fn.inObject) return { t: 'function', signatures: [{ file, fn, env: NO_ENV }] };
    if (src.is(i, '(')) return this.expression(file, src, i + 1).type;
    if (src.is(i, '{')) return { t: 'literal', file, open: i };
    if (src.is(i, '[')) {
      const of: (Type | undefined)[] = [];
      for (let at = i + 1; at < src.mate[i]! && of.length < 4;) {
        if (src.is(at, '...')) of.push(this.elementOf(this.expression(file, src, at + 1).type));
        else of.push(this.expression(file, src, at).type);
        while (at < src.mate[i]! && !src.is(at, ',')) at = src.next(at);
        at++;
      }
      return { t: 'array', of: this.union(of) };
    }
    if (kind !== TK_ID) return undefined;
    const word = src.word(i);
    switch (word) {
      case 'this': return this.thisType(file, src, i);
      case 'super': {
        const self = this.thisType(file, src, i);
        return self?.t === 'instance' || self?.t === 'class' ? this.bases(self)[0] : undefined;
      }
      case 'new': return this.constructed(file, src, i);
      case 'true':
      case 'false': return PRIMITIVE;
      case 'class': {
        const cls = src.classes.get(src.isId(i + 1) && src.classes.has(i + 1) ? i + 1 : i);
        return cls && { t: 'class', file, at: cls.at, args: [] };
      }
      // `await import('./x')`, `require('./x')`: what the module exports.
      case 'import':
      case 'require': {
        const source = src.is(i + 1, '(') ? src.stringAt(i + 2) : null;
        if (source === null) return undefined;
        const type = this.moduleNamed(file, source);
        return word === 'import' ? { t: 'promise', of: type } : type;
      }
    }
    return JS_STATEMENT_WORDS.has(word) ? undefined : this.identifier(file, src, i, word);
  }

  private thisType(file: string, src: JsSource, at: number): Type | undefined {
    for (let s = src.scopeAt(at); s >= 0; s = src.scopes[s]!.parent) {
      const { fn, cls } = src.scopes[s]!;
      if (fn && !fn.arrow) {
        if (fn.parameters[0]?.name === 'this' && fn.parameters[0].type >= 0) return this.typeAt(file, fn.parameters[0].type, NO_ENV);
        if (fn.owner) return { t: fn.isStatic ? 'class' : 'instance', file, at: fn.owner.at, args: [] };
        if (!fn.inObject) return undefined;
        const open = src.around[fn.at]!;
        return open >= 0 && src.is(open, '{') ? { t: 'literal', file, open } : undefined;
      }
      if (cls) {
        // A field's initializer: a static one's `this` is the class.
        const field = [...cls.members.values()].flat().find((m) => m.init >= 0 && m.init <= at && src.expressionEnd(m.init) > at);
        return { t: field?.isStatic ? 'class' : 'instance', file, at: cls.at, args: [] };
      }
    }
    return undefined;
  }

  /** What `new Foo<Bar>(…)` at `i` constructs, its type arguments, and its `(`. */
  private constructorAt(file: string, src: JsSource, i: number): { callee: Type | undefined; args: (Type | undefined)[]; open: number } {
    let at = i + 1;
    let callee: Type | undefined;
    if (src.is(at, '(')) {
      callee = this.expression(file, src, at + 1).type;
      at = src.next(at);
    } else if (src.is(at, 'this')) {
      const self = this.thisType(file, src, at);
      if (src.is(at + 1, '.') && src.is(at + 2, 'constructor')) {
        callee = self?.t === 'instance' ? { ...self, t: 'class' } : undefined;
        at += 3;
      } else {
        callee = self;
        at++;
      }
    } else {
      callee = this.identifier(file, src, at, src.word(at));
      for (at++; src.is(at, '.') && src.isId(at + 1); at += 2) callee = callee && this.member(callee, src.word(at + 1));
    }
    const written = src.is(at, '<') ? src.typeArguments(at) : null;
    if (written) at = written.end;
    return { callee, args: written?.args.map((a) => this.typeOf(file, src, a, NO_ENV)) ?? [], open: src.is(at, '(') ? at : -1 };
  }

  /** The signatures `new` calls a class by. */
  private constructs(type: { file: string; at: number }): Signature[] {
    const cls = this.source(type.file)?.classes.get(type.at);
    return cls ? this.overloads(cls.constructs).map((fn) => ({ file: type.file, fn, env: NO_ENV })) : [];
  }

  private constructed(file: string, src: JsSource, i: number): Type | undefined {
    const { callee, args, open } = this.constructorAt(file, src, i);
    if (callee?.t === 'builtin' || callee?.t === 'outside') return outside(callee.name, args);
    if (callee?.t === 'unread') return UNREAD;
    if (callee?.t !== 'class') {
      // A value whose type has a construct signature, `Ctor: new () => Foo`.
      if (callee?.t !== 'object' && callee?.t !== 'instance') return undefined;
      const made = (callee.t === 'object' ? this.source(callee.file)!.typeBody(callee.open) : this.source(callee.file)?.classes.get(callee.at))?.constructs[0];
      return made && made.returns >= 0 ? this.typeAt(callee.file, made.returns, callee.t === 'object' ? callee.env : NO_ENV) : undefined;
    }
    const cls = this.source(callee.file)?.classes.get(callee.at);
    if (!cls) return undefined;
    if (open >= 0 && args.length === 0 && cls.typeParameters.length > 0) {
      const signatures = this.constructs(callee);
      if (signatures.length > 0) {
        const env = this.inferred(this.chosen(signatures, src, open), cls.typeParameters, file, src, open);
        return { t: 'instance', file: callee.file, at: callee.at, args: cls.typeParameters.map((p) => env.get(p.name)) };
      }
    }
    return { t: 'instance', file: callee.file, at: callee.at, args };
  }

  // ---- Calls --------------------------------------------------------------

  /** The signatures a value is called by. */
  private signaturesOf(type: Type | undefined): Signature[] {
    if (!type) return [];
    switch (type.t) {
      case 'function': return type.signatures;
      case 'union':
      case 'intersection': return type.of.flatMap((p) => this.signaturesOf(p));
      case 'object': return this.source(type.file)?.typeBody(type.open).calls.map((fn) => ({ file: type.file, fn, env: type.env })) ?? [];
      case 'instance': {
        const own = this.declarations(type.file, type.at).flatMap((d) => d.cls.calls.map((fn) => ({ file: d.file, fn, env: this.envOf(type, d, type) })));
        return own.length > 0 ? own : this.declarations(type.file, type.at)[0]?.cls.kind === 'interface' ? this.bases(type).flatMap((b) => (b?.t === 'instance' || b?.t === 'object' || b?.t === 'function' ? this.signaturesOf(b) : [])) : [];
      }
      // `const handler: Handler = (request, response) => …`, of a library's type.
      case 'outside': return type.args.length === 0 ? [{ file: '', fn: PASSED_BY_POSITION, env: OUTSIDE_ARGUMENTS }] : [];
      case 'unread': return [{ file: '', fn: PASSED_BY_POSITION, env: UNREAD_ARGUMENTS }];
      default: return [];
    }
  }

  /** Where each argument of the call at `open` starts. */
  private argumentsAt(src: JsSource, open: number): number[] {
    const out: number[] = [];
    const close = src.mate[open]!;
    if (!src.is(open, '(')) return out;
    for (let i = open + 1; i < close;) {
      out.push(i);
      while (i < close && !src.is(i, ',')) i = src.next(i);
      i++;
    }
    return out;
  }

  /** The signature a call uses: the first its arguments' count and its literal arguments fit. */
  private chosen(signatures: Signature[], src: JsSource, open: number): Signature {
    return this.fitting(signatures, src, open)[0] ?? signatures[0]!;
  }

  private fitting(signatures: Signature[], src: JsSource, open: number): Signature[] {
    if (signatures.length < 2) return signatures;
    const given = this.argumentsAt(src, open);
    if (given.some((at) => src.is(at, '...'))) return signatures;
    return signatures.filter(({ file, fn }) => {
      const parameters = fn.parameters.filter((p) => p.name !== 'this');
      if (given.length < parameters.filter((p) => !p.optional && !p.rest).length) return false;
      if (given.length > parameters.length && !parameters[parameters.length - 1]?.rest) return false;
      return given.every((at, i) => {
        const text = src.stringAt(at);
        const type = parameters[i] && parameters[i]!.type >= 0 ? this.source(file)?.typeAt(parameters[i]!.type) : undefined;
        if (!type) return true;
        // A string for a parameter that names another one, `on(event: 'data', …)`.
        if (text !== null && !src.is(at + 1, '+')) return !(type.k === 'literal' && type.text !== null && type.text !== text) && type.k !== 'function';
        // `method: typeof LOCAL`, of a constant, for a value that isn't that one.
        if (type.k === 'typeof' && !src.is(at, type.name) && this.typeOf(file, this.source(file)!, type, NO_ENV)?.t === 'primitive') return false;
        const passesFunction = src.functionAt.has(at) && !src.functionAt.get(at)!.inObject;
        return !passesFunction || !(type.k === 'literal' || type.k === 'array' || (type.k === 'name' && PRIMITIVE_NAMES.has(type.name)));
      });
    });
  }

  /** What calling `callee` with the arguments at `open` gives. */
  private called(file: string, src: JsSource, callee: Type | undefined, open: number, typeArguments: TypeNode[]): Type | undefined {
    if (!callee) return undefined;
    return this.answers.deeper(() => {
      if (callee.t === 'unread') return UNREAD;
      if (callee.t === 'builtin') return this.builtinResult(callee, file, src, open);
      if (callee.t === 'outside') {
        const handed = this.lookedUp(file, src, open);
        if (handed) return handed;
      }
      if (callee.t === 'outside') return typeArguments.length === 0 && !this.handsOver(file, src, open) ? outside() : undefined;
      const signatures = this.signaturesOf(callee);
      if (signatures.length === 0) return undefined;
      return this.result(this.chosen(signatures, src, open), { file, src, open }, typeArguments);
    });
  }

  /** `container.resolve(Service)`, of a library's container: the instance of the class it is asked for. */
  private lookedUp(file: string, src: JsSource, open: number): Type | undefined {
    const at = open + 1;
    if (!CONTAINER_METHODS.has(src.word(open - 1)) || !src.is(open - 2, '.') || !src.isId(at)) return undefined;
    if (!src.is(at + 1, ')') && !src.is(at + 1, ',')) return undefined;
    const given = this.identifier(file, src, at, src.word(at));
    return given?.t === 'class' ? { ...given, t: 'instance' } : undefined;
  }

  /** Whether an outside function is given something its result may be made of: a function, or a value of the project's. */
  private handsOver(file: string, src: JsSource, open: number): boolean {
    for (const at of this.argumentsAt(src, open)) {
      if (src.functionAt.has(at)) return true;
      const end = src.expressionEnd(at);
      if (src.is(at, '{') || src.is(at, '[')) {
        for (let i = at; i < end; i++) if (src.is(i, '=>') || src.is(i, 'function') || src.functionAt.has(i) || src.is(i, '...')) return true;
        continue;
      }
      const type = this.expression(file, src, at).type;
      if (!type || !(type.t === 'primitive' || type.t === 'outside' || type.t === 'nothing')) return true;
    }
    return false;
  }

  /** What a signature returns, its type parameters standing for what the call gives them. */
  private result(
    signature: Signature, call: { file: string; src: JsSource; open: number } | null, typeArguments: TypeNode[] = [],
  ): Type | undefined {
    const { fn, file, self } = signature;
    let env = signature.env;
    if (fn.typeParameters.length > 0 && call) {
      env = new Map(env);
      for (const p of fn.typeParameters) env.delete(p.name);
      if (typeArguments.length > 0) {
        fn.typeParameters.forEach((p, i) => {
          const type = typeArguments[i] ? this.typeOf(call.file, call.src, typeArguments[i]!, NO_ENV) : p.fallback >= 0 ? this.typeAt(file, p.fallback, env) : undefined;
          if (type) env.set(p.name, type);
        });
      } else {
        for (const [name, type] of this.inferred({ ...signature, env }, fn.typeParameters, call.file, call.src, call.open)) env.set(name, type);
      }
    }
    if (fn.typeParameters.length > 0) env = this.withBounds(file, fn.typeParameters, env);
    if (self && !env.has('this')) env = new Map([...env, ['this', self]]);
    if (fn.returns >= 0) return this.typeAt(file, fn.returns, env);
    return this.returned(file, fn, self);
  }

  /** Type parameters nothing says a type for stand for what they extend, or for nothing known. */
  private withBounds(file: string, parameters: TypeParameter[], env: Env): Env {
    const missing = parameters.filter((p) => !env.has(p.name));
    if (missing.length === 0) return env;
    const out = new Map(env);
    for (const p of missing) out.set(p.name, undefined);
    for (const p of missing) if (p.bound >= 0) out.set(p.name, this.atLeast(this.typeAt(file, p.bound, out)));
    return out;
  }

  /** What a function with no return type written returns, by its `return`s. */
  private returned(file: string, fn: FunctionInfo, self?: Type): Type | undefined {
    if (fn.body < 0) return undefined;
    if (fn.generator) return outside('Generator');
    const src = this.source(file);
    if (!src) return undefined;
    const documented = this.documented(file, src, fn.at, DOC_RETURNS);
    if (documented) return fn.async && documented.t !== 'promise' ? { t: 'promise', of: documented } : documented;
    const values: number[] = [];
    if (fn.arrow && !src.is(fn.body, '{')) values.push(fn.body);
    else {
      for (let i = fn.body + 1; i < fn.end - 1;) {
        const inner = src.functionAt.get(i) ?? src.classes.get(i);
        if (inner) {
          i = Math.max(i + 1, 'end' in inner ? inner.end : inner.close + 1);
          continue;
        }
        if (src.is(i, 'return') && !src.is(i - 1, '.') && !src.is(i + 1, ':')) {
          if (!src.newLineBefore(i + 1) && !src.is(i + 1, ';') && !src.is(i + 1, '}')) values.push(i + 1);
        }
        i++;
      }
    }
    if (values.length === 0) return fn.async ? { t: 'promise', of: NOTHING } : NOTHING;
    if (values.length > 12) return undefined;
    // `return this` is whoever it was called on, a subclass's instance too.
    const fluent = values.every((at) => src.is(at, 'this') && src.expressionEnd(at) === at + 1);
    const type = fluent && self ? self : this.answers.once(`result ${file}:${fn.at}`, () => this.union(values.map((at) => this.expression(file, src, at).type)));
    return fn.async ? { t: 'promise', of: this.awaited(type) } : type;
  }

  /** What a call's arguments say the type parameters stand for. */
  private inferred(signature: Signature, parameters: TypeParameter[], file: string, src: JsSource, open: number): Env {
    const env: Env = new Map();
    const names = new Set(parameters.map((p) => p.name));
    const declared = this.source(signature.file);
    if (!declared) return env;
    const given = this.argumentsAt(src, open);
    const params = signature.fn.parameters.filter((p) => p.name !== 'this');
    // Values first: a callback's parameter may be typed by them.
    for (const functions of [false, true]) {
      params.forEach((p, i) => {
        if (p.type < 0 || given[i] === undefined || src.is(given[i]!, '...')) return;
        const passed = src.functionAt.get(given[i]!);
        if ((passed !== undefined && !passed.inObject) !== functions) return;
        const node = declared.typeAt(p.type);
        if (!this.mentions(declared, node, names)) return;
        const type = passed ? { t: 'function' as const, signatures: [{ file, fn: passed, env: NO_ENV }] } : this.expression(file, src, given[i]!).type;
        if (type) this.match(signature.file, declared, p.rest && node.k === 'array' ? node.of : node, type, names, env, 0);
      });
    }
    return env;
  }

  private mentions(src: JsSource, node: TypeNode, names: ReadonlySet<string>): boolean {
    for (let i = node.at; i < node.end; i++) if (src.isId(i) && names.has(src.word(i))) return true;
    return false;
  }

  /** Bind the type parameters in `names` by laying a written type over a value's. */
  private match(file: string, src: JsSource, node: TypeNode, type: Type, names: ReadonlySet<string>, env: Env, depth: number): void {
    if (depth > 6) return;
    const on = (inner: TypeNode | undefined, value: Type | undefined): void => {
      if (inner && value) this.match(file, src, inner, value, names, env, depth + 1);
    };
    switch (node.k) {
      case 'name': {
        if (names.has(node.name)) {
          const value = this.withoutNothing(type);
          if (!env.has(node.name) && value) env.set(node.name, value);
          return;
        }
        if (node.args.length === 0) return;
        if ((node.name === 'Promise' || node.name === 'PromiseLike') && type.t === 'promise') on(node.args[0], type.of);
        else if (node.name === 'Array' || node.name === 'ReadonlyArray' || node.name === 'Iterable') on(node.args[0], this.elementOf(type));
        else if (type.t === 'outside' && type.name === node.name) node.args.forEach((a, i) => on(a, type.args[i]));
        else if (type.t === 'instance' && type.args.length > 0 && this.source(type.file)?.classes.get(type.at)?.name === node.name.split('.').pop()) node.args.forEach((a, i) => on(a, type.args[i]));
        else if ((type.t === 'function' || type.t === 'object') && type.alias?.name === node.name) node.args.forEach((a, i) => on(a, (type as { alias?: Alias }).alias!.args[i]));
        else if (type.t === 'class' && node.name === 'Type') on(node.args[0], { ...type, t: 'instance' });
        return;
      }
      case 'array': return on(node.of, this.elementOf(type));
      case 'union': {
        // `T | Promise<T>`: a promise fits the part written as one.
        const wrapped = node.of.filter((p) => !(p.k === 'name' && names.has(p.name)));
        for (const part of wrapped) on(part, type);
        for (const part of node.of) if (!wrapped.includes(part)) on(part, type.t === 'promise' && wrapped.length > 0 ? type.of : type);
        return;
      }
      case 'function': {
        if (node.construct) return on(src.typeAt(node.fn.returns), type.t === 'class' ? { ...type, t: 'instance' } : undefined);
        const signature = this.signaturesOf(type)[0];
        return on(src.typeAt(node.fn.returns), signature && this.result(signature, null));
      }
      case 'object':
        for (const [name, [member]] of src.typeBody(node.open).members) {
          if (member!.type >= 0 && this.mentions(src, src.typeAt(member!.type), names)) on(src.typeAt(member!.type), this.member(type, name));
        }
        return;
      default:
    }
  }

  // ---- What the language's own types do -----------------------------------

  /** What the function at the call's argument `index` returns. */
  private callbackResult(file: string, src: JsSource, open: number, index: number): Type | undefined {
    const at = this.argumentsAt(src, open)[index];
    const signature = at === undefined ? undefined : this.signaturesOf(this.expression(file, src, at).type)[0];
    return signature && this.result(signature, null);
  }

  private builtinResult(callee: Type & { t: 'builtin' }, file: string, src: JsSource, open: number): Type | undefined {
    const { on, name } = callee;
    const argument = (i: number): Type | undefined => {
      const at = this.argumentsAt(src, open)[i];
      return at === undefined ? undefined : this.expression(file, src, at).type;
    };
    if (on.t === 'array' || on.t === 'tuple') {
      const element = this.elementOf(on);
      if (ELEMENT_METHODS.has(name)) return element;
      if (SAME_ARRAY_METHODS.has(name)) return { t: 'array', of: element };
      if (name === 'map') return { t: 'array', of: this.callbackResult(file, src, open, 0) };
      if (name === 'flatMap') {
        const made = this.callbackResult(file, src, open, 0);
        return { t: 'array', of: made?.t === 'array' ? made.of : made };
      }
      if (name === 'values') return outside('Iterable', [element]);
      if (name === 'entries') return outside('Iterable', [{ t: 'tuple', of: [PRIMITIVE, element] }]);
      if (name === 'flat') return { t: 'array', of: element?.t === 'array' ? element.of : element };
      if (name === 'reduce') return argument(1);
      if (name === 'forEach') return NOTHING;
      return PRIMITIVE_METHODS.has(name) ? PRIMITIVE : undefined;
    }
    if (on.t === 'promise') {
      if (name === 'then') {
        const made = this.argumentsAt(src, open).length === 0 ? on.of : this.callbackResult(file, src, open, 0);
        return { t: 'promise', of: this.awaited(made) };
      }
      return name === 'catch' || name === 'finally' ? on : undefined;
    }
    if (on.t === 'instance') return EMITTER_METHODS.has(name) ? on : undefined;
    if (on.t !== 'outside') return undefined;
    if (MAPS.has(on.name)) {
      if (name === 'get') return on.args[1];
      if (name === 'values') return outside('Iterable', [on.args[1]]);
      if (name === 'keys') return outside('Iterable', [on.args[0]]);
      if (name === 'entries') return outside('Iterable', [{ t: 'tuple', of: [on.args[0], on.args[1]] }]);
      if (name === 'set') return on;
      return PRIMITIVE_METHODS.has(name) ? PRIMITIVE : undefined;
    }
    if (ITERABLES.has(on.name)) {
      if (name === 'values' || name === 'keys') return outside('Iterable', [on.args[0]]);
      if (name === 'add') return on;
      return PRIMITIVE_METHODS.has(name) ? PRIMITIVE : undefined;
    }
    switch (`${on.name}.${name}`) {
      case 'Promise.resolve': return { t: 'promise', of: this.awaited(argument(0)) };
      case 'Promise.all': {
        const all = argument(0);
        return all && { t: 'promise', of: all.t === 'tuple' ? { t: 'tuple', of: all.of.map((p) => this.awaited(p)) } : { t: 'array', of: this.awaited(this.elementOf(all)) } };
      }
      case 'Promise.race':
      case 'Promise.any': return { t: 'promise', of: this.awaited(this.elementOf(argument(0))) };
      case 'Object.freeze':
      case 'Object.seal': return argument(0);
      case 'Object.assign': {
        const of = this.argumentsAt(src, open).map((_, i) => argument(i)).filter((t) => t !== undefined);
        return of.length > 1 ? { t: 'intersection', of } : of[0];
      }
      case 'Object.values': {
        const object = argument(0);
        if (object?.t === 'outside' && object.name === 'Record') return { t: 'array', of: object.args[1] };
        const body = object?.t === 'object' ? this.source(object.file)!.typeBody(object.open) : undefined;
        return object?.t === 'object' && body && body.index >= 0 ? { t: 'array', of: this.typeAt(object.file, body.index, object.env) } : undefined;
      }
      case 'Object.keys': return { t: 'array', of: PRIMITIVE };
      case 'AsyncLocalStorage.getStore': return on.args[0];
      case 'Array.from': {
        const made = this.argumentsAt(src, open).length > 1 ? this.callbackResult(file, src, open, 1) : this.elementOf(argument(0));
        return { t: 'array', of: made };
      }
    }
    // `repository.findOne()` of a `Repository<User>` may give a `User`.
    const holds = on.args.some((a) => !a || !(a.t === 'primitive' || a.t === 'nothing' || (a.t === 'outside' && a.args.length === 0)));
    return holds || this.handsOver(file, src, open) ? undefined : outside();
  }

  /** What a built-in method passes its callback: the element, the map's value, the promise's. */
  private builtinArgument(callee: Type & { t: 'builtin' }, index: number, file: string, src: JsSource, open: number): Type | undefined {
    const { on, name } = callee;
    if (on.t === 'array' || on.t === 'tuple') {
      if (ELEMENT_CALLBACKS.has(name)) return index === 0 ? this.elementOf(on) : index === 1 ? PRIMITIVE : on;
      if (name === 'sort' || name === 'toSorted') return this.elementOf(on);
      if (name !== 'reduce') return undefined;
      const start = this.argumentsAt(src, open)[1];
      return index === 1 ? this.elementOf(on) : index === 0 && start !== undefined ? this.expression(file, src, start).type : undefined;
    }
    if (on.t === 'promise') return name === 'then' && index === 0 ? this.awaited(on.of) : undefined;
    if (on.t !== 'outside' || name !== 'forEach') return undefined;
    if (MAPS.has(on.name)) return index === 0 ? on.args[1] : index === 1 ? on.args[0] : on;
    return ITERABLES.has(on.name) ? on.args[0] : undefined;
  }

  // ---- What an expression is given to ------------------------------------

  /** The type the place an expression stands in asks of it: a parameter's, a declaration's, a function's return type. */
  private contextOf(file: string, src: JsSource, i: number): Type | undefined {
    return this.answers.deeper(() => {
      const before = i - 1;
      const open = src.around[i]!;
      if (before < 0) return undefined;
      const fn = src.functionAt.get(i);
      if (fn?.inObject) {
        const on = open >= 0 && src.is(open, '{') ? this.contextOf(file, src, open) : undefined;
        const name = src.is(i, 'async') && src.is(i + 1, '(') === false ? i + 1 : i;
        return on && this.member(on, src.stringAt(name) ?? src.word(name));
      }
      if (src.is(before, '(') || (src.is(before, ',') && open >= 0)) {
        if (src.is(open, '(')) return this.askedByCall(file, src, i, open);
        if (!src.is(open, '[') || this.endsValue(src, open - 1)) return undefined;
        return this.elementOf(this.contextOf(file, src, open));
      }
      if (src.is(before, '[') && !this.endsValue(src, before - 1)) return this.elementOf(this.contextOf(file, src, before));
      if (src.is(before, ':') && open >= 0 && src.is(open, '{') && (src.is(before - 2, '{') || src.is(before - 2, ','))) {
        const on = this.contextOf(file, src, open);
        return on && this.member(on, src.stringAt(before - 1) ?? src.word(before - 1));
      }
      if (src.is(before, '=')) {
        const declared = src.valueOf.get(i);
        if (declared) return this.typeAt(file, declared.type, NO_ENV);
        const head = this.chainStart(file, src, before - 1);
        return head >= 0 ? this.chain(file, src, head, before - 1).type : undefined;
      }
      if (src.is(before, '=>')) return this.askedOfResult(file, src, src.arrowBody.get(i));
      if (src.is(before, 'return')) {
        let s = src.scopeAt(before);
        while (s > 0 && !src.scopes[s]!.fn) s = src.scopes[s]!.parent;
        return this.askedOfResult(file, src, src.scopes[s]!.fn ?? undefined);
      }
      return undefined;
    });
  }

  private askedOfResult(file: string, src: JsSource, fn: FunctionInfo | undefined): Type | undefined {
    if (!fn) return undefined;
    let type: Type | undefined;
    if (fn.returns >= 0) type = this.typeAt(file, fn.returns, NO_ENV);
    else {
      const signature = this.signaturesOf(this.contextOf(file, src, fn.at))[0];
      type = signature && signature.fn.returns >= 0 ? this.typeAt(signature.file, signature.fn.returns, signature.env) : undefined;
    }
    return fn.async ? this.awaited(type) : type;
  }

  /** Whether the token at `i` ends a value, so that a `(` or `[` after it calls or indexes it. */
  private endsValue(src: JsSource, i: number): boolean {
    if (i < 0) return false;
    if (src.kinds[i] === TK_ID) return !JS_STATEMENT_WORDS.has(src.word(i)) || src.is(i - 1, '.');
    return src.is(i, ')') || src.is(i, ']') || src.is(i, '!') || src.kinds[i] === TK_STRING || (src.is(i, '>') && src.typeArgumentsOpen(i) >= 0);
  }

  /** The type of the parameter that the argument at `i`, of the call at `open`, is passed to. */
  private askedByCall(file: string, src: JsSource, i: number, open: number): Type | undefined {
    if (!this.endsValue(src, open - 1)) {
      // Parentheses around an expression ask what is asked of them.
      return src.is(i - 1, '(') && !JS_STATEMENT_WORDS.has(src.word(open - 1)) ? this.contextOf(file, src, open) : undefined;
    }
    let callee = this.before(file, src, open, open - 1);
    if (!callee) return undefined;
    let index = 0;
    for (let at = open + 1; at < i; at = src.next(at)) {
      if (src.is(at, ',')) index++;
      if (index > 200) return undefined;
    }
    callee = this.withoutNothing(callee);
    // What a library calls its callback with is the library's. (What it calls a
    // JS file's with is as often the project's own: it says nothing there.)
    // (One given a type of the project's hands that back: `create<State>((set, get) => …)`.)
    if (callee?.t === 'outside' && src.is(open - 1, '>')) return undefined;
    if (callee?.t === 'outside') return languageOf(file).startsWith('t') ? { t: 'function', signatures: [{ file, fn: PASSED_BY_POSITION, env: OUTSIDE_ARGUMENTS }] } : undefined;
    if (callee?.t === 'builtin') {
      const on = callee;
      const fn = src.functionAt.get(i);
      if (!fn) return undefined;
      // A signature of its own: each parameter's type is asked for by position.
      const env: Env = new Map();
      fn.parameters.forEach((_, k) => {
        const type = this.builtinArgument(on, k, file, src, open);
        if (type) env.set(`${k}`, type);
      });
      return { t: 'function', signatures: [{ file, fn: PASSED_BY_POSITION, env }] };
    }
    const fits = this.fitting(this.signaturesOf(callee), src, open);
    const wantsFunction = src.functionAt.has(i);
    for (const signature of fits) {
      let env = signature.env;
      if (signature.fn.typeParameters.length > 0) {
        env = new Map(env);
        const typed = src.is(open - 1, '>') ? src.typeArgumentsOpen(open - 1) : -1;
        const written = typed >= 0 ? src.typeArguments(typed)!.args : [];
        signature.fn.typeParameters.forEach((p, k) => {
          env.delete(p.name);
          const type = written[k] && this.typeOf(file, src, written[k]!, NO_ENV);
          if (type) env.set(p.name, type);
        });
        if (written.length === 0) this.inferredFromValues({ ...signature, env }, file, src, open, env);
        env = this.withBounds(signature.file, signature.fn.typeParameters, env);
      }
      const type = this.argumentType(signature, index, env);
      if (type && (!wantsFunction || this.signaturesOf(type).length > 0)) return type;
    }
    return undefined;
  }

  /** As `inferred`, from the arguments that are no functions: one of those is what asks. */
  private inferredFromValues(signature: Signature, file: string, src: JsSource, open: number, env: Env): void {
    const names = new Set(signature.fn.typeParameters.map((p) => p.name));
    const declared = this.source(signature.file);
    const given = this.argumentsAt(src, open);
    signature.fn.parameters.filter((p) => p.name !== 'this').forEach((p, i) => {
      const at = given[i];
      if (!declared || p.type < 0 || at === undefined || src.functionAt.has(at) || src.is(at, '{') || src.is(at, '...')) return;
      const node = declared.typeAt(p.type);
      if (!this.mentions(declared, node, names)) return;
      const type = this.expression(file, src, at).type;
      if (type) this.match(signature.file, declared, p.rest && node.k === 'array' ? node.of : node, type, names, env, 0);
    });
  }

  // ---- Reading a chain from its end ---------------------------------------

  /** What the member named at `name` is a member of. */
  private receiverOf(file: string, src: JsSource, name: number): Type | undefined {
    return this.before(file, src, name, name - 2 + (src.is(name - 1, '.') || src.is(name - 1, '?.') ? 0 : 1));
  }

  /** What the link asked by `at` is on, `last` being the token before it. */
  private before(file: string, src: JsSource, at: number, last: number): Type | undefined {
    const known = readBefore(this.answers, this.chainsOf(file), at);
    if (known) return known.value;
    const head = this.chainStart(file, src, last);
    if (head < 0) return undefined;
    if (src.is(head, 'new') && at < this.primaryEnd(src, head)) {
      // (A chain that starts at a `new` reads its own `(` with its first operand.)
      const { callee } = this.constructorAt(file, src, head);
      return callee?.t === 'class' ? { t: 'function', signatures: this.constructs(callee) } : undefined;
    }
    const read = this.chain(file, src, head, at);
    return read.met ? read.type : undefined;
  }

  /** Where the chain whose last token is `i` starts, or -1. */
  private chainStart(file: string, src: JsSource, i: number): number {
    const { heads } = this.chainsOf(file);
    const passed: number[] = [];
    let at = i;
    let head = -1;
    while (at >= 0) {
      const known = heads.get(at);
      if (known !== undefined) {
        head = known;
        break;
      }
      passed.push(at);
      if (src.is(at, '!')) {
        at--;
        continue;
      }
      if (src.is(at, '>')) {
        const open = src.typeArgumentsOpen(at);
        if (open < 0) break;
        at = src.is(open - 1, '?.') ? open - 2 : open - 1;
        continue;
      }
      const start = src.mate[at]! >= 0 ? src.mate[at]! : at;
      if (start > at) break;
      if (start < at) {
        // A call's or an index's brackets follow what is called; others are an operand.
        const before = src.is(start - 1, '?.') ? start - 2 : start - 1;
        const template = src.kinds[start] === TK_TEMPLATE;
        if ((src.is(start, '(') || src.is(start, '[') || template) && this.endsValue(src, before) && !(src.newLineBefore(start) && src.is(before, '}'))) {
          at = before;
          continue;
        }
      }
      if (src.is(start - 1, '.') || (src.is(start - 1, '?.') && start === at)) {
        at = start - 2;
        continue;
      }
      head = start;
      // `new Foo.Bar(…)`: the chain is the instance's.
      if (src.is(start - 1, 'new')) head = start - 1;
      break;
    }
    for (const token of passed) heads.set(token, head);
    return head;
  }

}

/** An `if (!test) return;`: where its test ends, where it does, and the block it stands in. */
interface Exit { test: number; end: number; block: number }

/** The signature of a callback whose arguments are known by position, or `*` for any: see JsTypeReader.askedByCall. */
const PASSED_BY_POSITION: FunctionInfo = {
  at: -1, name: null, typeParameters: [], parameters: [], returns: -1, body: -1, end: -1,
  arrow: false, async: false, generator: false, owner: null, isStatic: false, inObject: false,
};
