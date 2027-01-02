/**
 * F# code read once: each expression, pattern and type written in a declaration is met in one place, which knows
 * what names are in scope there and tells both what the body does, as type inference reads it (`fsharp-body`), and
 * what it uses by name (`fsharp-uses`).
 *
 * The reading of a construct takes the parts F# has it made of. What the grammar has there besides — an attribute,
 * what is left of code it did not understand — is read for the names it uses alone, so no node is passed over.
 */
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText } from '../tree-sitter-helpers';
import { bindLet, bindPattern, localDeclaration, Scope, scopeInLet, scopeInType, type Binding, startsShortLambda } from './fsharp-bindings';
import type { AnonymousField, At, Body, Doing, BodyBinding, BodyBound, BodyExpr, BodyMember, BodyPattern, BodyRule, ChainStep, OuterLocal, Passed, PlacedBody, RecordField } from './fsharp-body';
import { filledIn, formatWritten } from './fsharp-format';
import { bindingsOf, groupsOf, isStructKeyword, memberOf, type BindingHead, type Head, type MemberHead } from './fsharp-heads';
import { argumentsGiven, flat, operatorPrefixed, precedenceOf, prefixFunction, shortLambdaStart, typedHow, TYPED_LEVEL, type GivenArguments, type Token } from './fsharp-operators';
import { BUILDER_WORDS, withTypeArguments, type FsharpSite, type WrittenType } from './fsharp-store';
import {
  codeChildren, COMMENTS, cutsRange, dynamicUse, fieldOf, hasKeyword, INDEXER, isOneTupleOrAnother, isSlice, isTypeNode, literalType, nameWritten, pathOf, patternParts, prefixOf,
  SLICER, tupleItems, typeArgumentsWritten, typeNamed, writtenType, type NamedType, type NamePath, type Prefix, type TupleItem,
} from './fsharp-tree';
import { membersOnTheWay, qualifiersOf, referenceOf, typeReference, typeUses, writtenReference, type ReferenceKind, type Use, type Written } from './fsharp-uses';

/** What code says beside what it computes. */
export interface Said {
  uses: Use[];
  objects: ObjectCode[];
}

/** `{ new T(given) with member … interface I with member … }`: a class of its own, which the code around it makes one of. */
export interface ObjectCode {
  node: SyntaxNode;
  type: SyntaxNode;
  named: Written;
  /** Whether `T` is a class it inherits, and no interface it implements: its constructor is given something. */
  inherits: boolean;
  elements: ElementCode[];
  /** What is known where it is written. */
  scope: Scope;
}

/** One binding of a `let`, with the names it declares, what its head says, and what its value does. */
export interface BindingCode {
  head: BindingHead;
  names: readonly SyntaxNode[];
  written: Said;
  value: Said | null;
}

/** A `let` of a module or a class. */
export interface LetCode {
  bindings: BindingCode[];
}

/** A member of a type, or of an object expression. */
export interface MemberCode {
  node: SyntaxNode;
  head: MemberHead;
  /** What its head says. */
  written: Said;
  /** What each part of it that runs says, in order. */
  runs: Said[];
  /** For a `static let`, that. */
  bound?: LetCode;
}

/** One element of a type's body or of an object expression. */
export type ElementCode =
  | { is: 'let'; defn: SyntaxNode; bound: Read<LetCode>; attributes: readonly SyntaxNode[] }
  /** `inherit Base(given)`, `isGiven` where its constructor is given something, `()` too. */
  | { is: 'inherits'; base: SyntaxNode | undefined; isGiven: boolean; said: Read<Said> }
  | { is: 'implements'; type: SyntaxNode | undefined; typeArguments: Said; members: Array<Read<MemberCode>> }
  | { is: 'members'; members: Array<Read<MemberCode>> }
  /** `do expr`, which the grammar gives as the expression alone. */
  | { is: 'runs'; said: Read<Said> };

/** What is read of a piece of code, with the bodies it is read in: none for a member of an object expression, which the code around that reads. */
export interface Read<Code> {
  code: Code;
  bodies: Array<Omit<PlacedBody, 'holder'>>;
}

const nothingSaid = (): Said => ({ uses: [], objects: [] });

const atOf = (node: SyntaxNode): At => [node.startPosition.row + 1, node.startPosition.column];

/** The locals of one body, each numbered as it is first met. */
class Locals {
  private readonly numbers = new Map<Binding, number>();
  private readonly within = new Set<Binding>();
  private readonly read = new Set<Binding>();

  private number(binding: Binding): number {
    let number = this.numbers.get(binding);
    if (number === undefined) this.numbers.set(binding, (number = this.numbers.size));
    return number;
  }

  /** The number of a local the body itself binds. */
  bind(binding: Binding): number {
    this.within.add(binding);
    return this.number(binding);
  }

  use(binding: Binding): number {
    this.read.add(binding);
    return this.number(binding);
  }

  has(binding: Binding): boolean {
    return this.numbers.has(binding);
  }

  /** The locals read in the body that nothing in it binds, with the type each one's own binding writes. */
  outer(): OuterLocal[] {
    return [...this.read].filter((binding) => !this.within.has(binding))
      .map((binding) => ({ local: this.number(binding), name: binding.name, ...(binding.type ? { type: binding.type } : {}) }));
  }
}

const NOTHING: BodyExpr = { e: 'unread', locals: [] };

/** How many expressions inside one another are read as one body. */
const DEEPEST = 400;

/** How many operators grouped from the right (`a :: b :: rest`) are read, each inside the one before it. */
const LONGEST_RIGHT = 1500;

/** Where the pipes stand on the scale of `precedenceOf`. */
const PIPE_LEVEL = 4;

/** Where an operator is read whose place `precedenceOf` does not know: nothing is concluded from it. */
const LEFT_OUT = { level: 0, right: false };

/** One name of a path, with the type arguments written beside it. */
interface PathName { name: string; at: At; typeArguments: WrittenType[] }

/** The names of `path`, which are written with no type arguments. */
const namesOf = ({ segments, nodes }: NamePath): PathName[] => segments.map((name, i) => ({ name, at: atOf(nodes[i]!), typeArguments: [] }));

/** Expressions a block is made of: the statements after one are inside it, to the grammar. */
const BLOCKS: ReadonlySet<string> = new Set(['declaration_expression', 'sequential_expression']);

/** Forms the compiler makes a closure of, whatever is in them. */
const CLOSURES: ReadonlySet<string> = new Set(['fun_expression', 'function_expression', 'list_expression', 'array_expression']);

/** What the construct around an expression says of it. */
interface Stands {
  /** It begins a statement: a custom operation of the builder is meant there before a local of its name. */
  startsStatement?: true;
  /** It is applied, as a function or as a type that builds. */
  applied?: 'call' | 'type';
  /** The name after its dot: `Empty` for `Box<int>` of `Box<int>.Empty`. */
  next?: string;
  /** It is the name the type arguments of that expression are written after. */
  typed?: SyntaxNode;
  /** It is the name before the `=` of an argument: it may label what the call takes, and `?name = value` does nothing else. */
  label?: 'argument' | 'optional';
  /** A value is assigned to it: `doc?title <- value`. */
  isAssigned?: true;
  /** The braces of a constructor, which set the fields of its own type and build no record. */
  setsOwnFields?: true;
}

/** Pipes: `x |> f` applies the function on the right. */
const PIPE_OPERATORS: ReadonlySet<string> = new Set(['|>', '||>', '|||>']);

/** Backward pipes: `f <| x` applies the function on the left. */
const BACKWARD_PIPE_OPERATORS: ReadonlySet<string> = new Set(['<|', '<||', '<|||']);

/** What is around the code being read. */
interface Around {
  scope: Scope;
  /** The locals of the body it is in. */
  locals: Locals;
  /** What is said there is said by this. */
  said: Said;
  /** The short lambda it is in: the name that starts with, and its value. */
  shortLambda: { start: SyntaxNode; value: Binding } | null;
  /**
   * Whether it is an argument of a pattern, which is a pattern itself or an `expression`: `unknown` where only the
   * declaration of the active pattern tells.
   */
  argument: 'none' | 'unknown' | 'expression';
  /** It is read for the names it uses alone. */
  isAside: boolean;
  /** A computation expression is around it, whose words call the methods of its builder. */
  isBuilt: boolean;
  /** See `Holder`. */
  inClosure: boolean;
  /** For what a declaration writes before its body, whose attributes are its own: where its patterns bind declarations, the names of those. */
  head: { declares: SyntaxNode[] | null } | null;
}

class CodeReader {
  /** The nodes read so far, each of which is read once. */
  private readonly taken = new Set<number>();
  /** Each identifier read, with the scope it is in. */
  private readonly met: Array<{ name: SyntaxNode; scope: Scope }> = [];
  private depth = 0;
  private readonly tooDeep: Array<{ node: SyntaxNode; around: Around }> = [];
  private around: Around;

  constructor(private readonly source: string, scope: Scope) {
    this.around = { scope, locals: new Locals(), said: nothingSaid(), shortLambda: null, argument: 'none', isAside: false, isBuilt: false, inClosure: false, head: null };
  }

  private text(node: SyntaxNode): string {
    return getNodeText(node, this.source);
  }

  // --- What is read, and where ---

  /** What `read` gives of code that stands so. */
  private within<T>(change: Partial<Around>, read: () => T): T {
    const { around } = this;
    this.around = { ...around, ...change };
    const value = read();
    this.around = around;
    return value;
  }

  private inScope<T>(scope: Scope, read: () => T): T {
    return this.within({ scope }, read);
  }

  /** What `read` gives, and what the code it reads says, kept from what is said around it. */
  private apart<T>(read: () => T): [value: T, said: Said] {
    const said = nothingSaid();
    return [this.within({ said }, read), said];
  }

  /** Read for the names alone: the locals of the body are not numbered by it. */
  private aside<T>(read: () => T): T {
    return this.within({ locals: new Locals(), isAside: true }, read);
  }

  /** Read what of `node` the reading of its construct did not take. */
  private rest(node: SyntaxNode): void {
    const left = node.namedChildren.filter((c) => !this.taken.has(c.id) && !COMMENTS.has(c.type));
    if (left.length > 0) this.aside(() => left.forEach((c) => this.loose(c)));
  }

  /** Read `node`, wherever the grammar has it, for the names it uses. */
  private loose(node: SyntaxNode): void {
    const head = node.type === 'member_defn' ? memberOf(node, this.source) : null;
    if (isTypeNode(node) || node.type === 'types') this.type(node);
    else if (node.type.endsWith('_pattern')) this.pattern(node, new Scope());
    else if (node.type === 'function_or_value_defn') this.let(node, bindingsOf(node, this.source), { names: new Scope(), isLocal: false });
    else if (node.type === 'rule') this.rule(node);
    else if (head) this.looseMember(node, head);
    else if (isTypeDefinition(node)) this.inScope(scopeInType(node, this.source, this.around.scope), () => this.expr(node));
    else if (!(this.around.head && node.type === 'attributes')) this.expr(node);
  }

  private looseMember(node: SyntaxNode, head: MemberHead): void {
    const { written, runs, bound } = this.member(node, head).code;
    const values = bound?.bindings.flatMap((one) => [one.written, ...(one.value ? [one.value] : [])]) ?? [];
    for (const said of [written, ...runs, ...values]) {
      this.around.said.uses.push(...said.uses);
      this.around.said.objects.push(...said.objects);
    }
    this.rest(node);
  }

  /** Read `tooDeep` too, for the names it uses. Whether all that was read is a body: it is none with a part left out. */
  finish(): boolean {
    const isWhole = this.tooDeep.length === 0;
    for (let next = this.tooDeep.pop(); next; next = this.tooDeep.pop()) {
      const { node, around } = next;
      this.within(around, () => this.aside(() => this.loose(node)));
    }
    return isWhole;
  }

  private use(written: Written, position: FsharpSite['position'], more: Partial<FsharpSite> = {}, kind: ReferenceKind = 'references'): void {
    this.add({ at: written.at, kind, site: referenceOf(written, position, more) });
  }

  private add(use: Use): void {
    this.around.said.uses.push(this.around.inClosure ? { ...use, inClosure: true } : use);
  }

  /** What `read` gives of code that is a function value. */
  private closed<T>(read: () => T): T {
    return this.within({ inClosure: true }, read);
  }

  /** The call of the operator `name`. */
  private operatorCall(name: string, at: SyntaxNode): void {
    this.use({ path: [name], at }, 'call', {}, 'calls');
  }

  /** What calls the methods of a builder where a computation expression is around it, and nothing elsewhere: its words, a local that starts a statement. */
  private operation(at: SyntaxNode, name: string): void {
    if (this.around.isBuilt) this.use({ path: [name], at }, 'builder', {}, 'calls');
  }

  /** Take `node` as read, with what it says by being there. Whether it is read now for the first time. */
  private take(node: SyntaxNode): boolean {
    if (this.taken.has(node.id)) return false;
    this.taken.add(node.id);
    if (node.type === 'identifier') this.met.push({ name: node, scope: this.around.scope });
    const word = this.around.isBuilt ? node.child(0) : null;
    if (word && !word.isNamed && BUILDER_WORDS.has(word.type)) this.operation(word, word.type);
    return true;
  }

  // --- Names ---

  /** Take the nodes of a name that is no value of its own: a part of a path, a label, what a pattern is named by. */
  private names(node: SyntaxNode): void {
    if (this.take(node)) for (const c of node.namedChildren) this.names(c);
  }

  /** What the name path or the member `node`, an expression, uses: its last name, and all it is written through. */
  private nameUses(node: SyntaxNode, { typed, next, label, applied }: Stands): void {
    const { source, around: { scope } } = this;
    const whole = writtenReference(typed ?? node, scope, source);
    for (const through of typed ? [] : membersOnTheWay(node, scope, source)) this.use(through, 'value');
    for (const through of qualifiersOf(node, scope, source)) this.use(through, 'qualifier');
    // `Box<int>.Empty`: the member is written through the type.
    if (next !== undefined) {
      if (whole) this.use({ ...whole, path: [...whole.path, next] }, 'qualifier');
    } else if (label === 'optional') return;
    else if (whole) this.use(whole, applied ?? 'value', {}, applied ? 'calls' : 'references');
    else {
      // A local value's name before `=` in a call's arguments can still be the label of what the call takes.
      const path = label ? pathOf(node, source) : null;
      if (path?.segments.length === 1) this.use({ path: path.segments, at: path.last, toldByBody: true }, 'value');
    }
  }

  /** The names of a path in an expression: `Shelf<int>.Slot.make<string>`. Null for what is no path of names. */
  private namesWritten(node: SyntaxNode): PathName[] | null {
    if (node.type === 'typed_expression') {
      const [head] = codeChildren(node);
      const names = head && head.type !== 'const' ? this.namesWritten(head) : null;
      return names && names.map((one, i) => (i === names.length - 1 ? { ...one, typeArguments: this.typeArguments(node) } : one));
    }
    if (node.type === 'dot_expression') {
      const [base, field] = [fieldOf(node, 'base'), fieldOf(node, 'field')];
      const [through, held] = [base ? this.namesWritten(base) : null, field ? this.namesWritten(field) : null];
      return through && held && [...through, ...held];
    }
    const path = pathOf(node, this.source);
    if (!path) return null;
    return namesOf(path);
  }

  /** A name path as a value: a local and the members read from it, or a name of the scope around. */
  private path(node: SyntaxNode, { startsStatement }: Stands = {}): BodyExpr | null {
    const names = this.namesWritten(node);
    const [head, ...members] = names ?? [];
    if (!names || !head) return null;
    const short = startsShortLambda(names.map(({ name }) => name)) ? (this.around.shortLambda?.value ?? null) : null;
    const named = this.around.scope.value(head.name);
    if (named === 'declared' && !short) return nameExpr(names);
    const isOperation = startsStatement === true && members.length === 0 && !short;
    if (isOperation) this.operation(node, head.name);
    const binding = short ? undefined : this.around.scope.binding(head.name);
    if (!short && !binding) return null;
    const written = { name: head.name, at: head.at };
    const local: BodyExpr = {
      e: 'local', local: short ? this.around.locals.bind(short) : this.around.locals.use(binding!),
      ...(named === 'localUnlessCase' ? { capital: written } : {}),
      ...(isOperation ? { statement: written } : {}),
    };
    return members.reduce<BodyExpr>((on, { name, at, typeArguments }) => ({ e: 'dot', on, name, at, ...(typeArguments.length > 0 ? { typeArguments } : {}) }), local);
  }

  /** The type arguments `Name<int, string>` writes beside its name. */
  private typeArguments(typed: SyntaxNode): WrittenType[] {
    return this.typesWritten(typeArgumentsWritten(typed));
  }

  private typesWritten(types: readonly SyntaxNode[]): WrittenType[] {
    return types.map((type) => writtenType(type, this.source) ?? { kind: 'unread' });
  }

  // --- Types ---

  /** The types a type node writes. */
  private type(root: SyntaxNode): void {
    const pending = [root];
    while (pending.length > 0) {
      const node = pending.pop()!;
      // `[<Fact>]` names an attribute, not a type the signature uses.
      if (node.type === 'attributes' || this.taken.has(node.id)) continue;
      this.take(node);
      for (const use of typeUses(node, this.source)) this.add(use);
      if (node.type === 'nested_type') {
        // `Shelf<int>.Slot<string>`: the name after the dot is this type's own, and what is left to read of it is its type arguments.
        const [before, after] = codeChildren(node);
        if (before) pending.push(before);
        for (const c of after?.namedChildren ?? []) if (c.type === 'type_attributes') pending.push(c);
      } else pending.push(...node.namedChildren);
    }
  }

  // --- Patterns ---

  /** The local `name` is in `into`; null where that scope binds no such name. */
  private binder(name: string, into: Scope): number | null {
    const binding = into.bound(name);
    return binding ? this.around.locals.bind(binding) : null;
  }

  /** The pattern `node` writes, whose names are bound in `into`. */
  private pattern(node: SyntaxNode, into: Scope): BodyPattern {
    if (this.depth >= DEEPEST) return this.defer(node, { p: 'any' });
    if (node.isNamed && !this.take(node) && this.around.isAside) return { p: 'any' };
    this.depth++;
    const pattern = this.writtenPattern(node, into);
    this.rest(node);
    this.depth--;
    return pattern;
  }

  private unreadPattern(node: SyntaxNode, into: Scope): BodyPattern {
    const bound = node.descendantsOfType('identifier').map((name) => this.boundName(name, into));
    return { p: 'unread', locals: bound.flatMap((one) => (one?.p === 'var' ? [one.local] : [])) };
  }

  /** The declaration `name` is the name of, one of `declared`: what each side of `A x | B x` binds is one name. */
  private declaredName(name: SyntaxNode, declared: SyntaxNode[]): BodyPattern & { p: 'declared' } {
    const text = nameWritten(name, this.source);
    if (!declared.some((other) => nameWritten(other, this.source) === text)) declared.push(name);
    return { p: 'declared', name: text, at: atOf(name) };
  }

  /** The value `name` stands for: a declaration, or a local. Null where `into` binds no such name. */
  private boundName(name: SyntaxNode, into: Scope): (BodyPattern & { p: 'var' | 'declared' }) | null {
    const text = nameWritten(name, this.source);
    const binding = into.bound(text);
    if (!binding) return null;
    const declared = this.around.head?.declares;
    return declared ? this.declaredName(name, declared) : { p: 'var', local: this.around.locals.bind(binding), name: text };
  }

  /** A name written alone in a pattern: a new value, or a case. */
  private nameInPattern(name: SyntaxNode, into: Scope): BodyPattern {
    this.names(name);
    const path = pathOf(name, this.source);
    if (!path) return this.unreadPattern(name, into);
    const ats = path.nodes.map(atOf);
    if (path.segments.length > 1) return { p: 'case', path: path.segments, ats, items: [] };
    const text = path.segments[0]!;
    const bound = this.boundName(name, into);
    if (!bound) return { p: 'case', path: path.segments, ats, items: [], ...(this.around.scope.localCase(text) ? { local: true as const } : {}) };
    if (bound.p === 'declared') return bound;
    const isRead = this.around.argument !== 'none' && !this.around.scope.isLocal(text);
    return { ...bound, ...(!startsLowercase(text) ? { capital: atOf(path.last) } : isRead ? { at: atOf(path.last) } : {}) };
  }

  /** The pattern `struct (a, b)`, from what is written after the keyword; unread where that is no tuple. */
  private structPattern(after: readonly SyntaxNode[], into: Scope): BodyPattern {
    const items = after.flatMap((c) => (c.type === 'argument_patterns' || c.type === 'paren_pattern' ? patternParts(c) : [c]));
    const [tuple, ...more] = items.map((item) => this.pattern(item, into));
    if (tuple?.p === 'tuple' && more.length === 0) return { ...tuple, struct: true };
    return { p: 'unread', locals: [tuple, ...more].flatMap((p) => (p?.p === 'unread' ? p.locals : [])) };
  }

  private writtenPattern(node: SyntaxNode, into: Scope): BodyPattern {
    const { source } = this;
    const self = (n: SyntaxNode): BodyPattern => this.pattern(n, into);
    const unread = (): BodyPattern => this.unreadPattern(node, into);
    if (!node.isNamed) return node.type === '_' ? { p: 'any' } : node.type === 'null' ? { p: 'const', type: null } : unread();
    const parts = patternParts(node);
    switch (node.type) {
      case 'wildcard_pattern':
        return { p: 'any' };
      case 'const':
      case 'typed_const_pattern':
      case 'unit':
        return { p: 'const', type: literalType(node.type === 'typed_const_pattern' ? (parts[0] ?? node) : node, source) };
      case 'identifier':
      case 'long_identifier':
      case 'long_identifier_or_op':
        return this.nameInPattern(node, into);
      case 'identifier_pattern':
        return this.identifierPattern(node, parts, into);
      case 'paren_pattern':
      case 'attribute_pattern':
        return parts.length === 1 ? self(parts[0]!) : unread();
      case 'repeat_pattern': {
        const [first, ...rest] = parts.map(self);
        if (first?.p !== 'either' || !isOneTupleOrAnother(node)) return { p: 'tuple', items: first ? [first, ...rest] : [] };
        return { p: 'either', items: [...first.items.slice(0, -1), { p: 'tuple', items: [...first.items.slice(-1), ...rest] }] };
      }
      case 'typed_pattern': {
        const [inner, annotation] = parts;
        const type = annotation ? writtenType(annotation, source) : null;
        if (!inner) return unread();
        return type ? { p: 'typed', of: self(inner), type } : self(inner);
      }
      case 'optional_pattern':
        return parts.length === 1 ? { p: 'optional', of: self(parts[0]!) } : unread();
      case 'cons_pattern':
        return parts.length === 2 ? { p: 'cons', head: self(parts[0]!), tail: self(parts[1]!) } : unread();
      case 'list_pattern':
        return { p: 'list', items: parts.map(self) };
      case 'array_pattern':
        return { p: 'array', items: parts.map(self) };
      case 'record_pattern': {
        const fields = parts.filter((c) => c.type === 'field_pattern').map((field) => {
          const [label, value] = patternParts(field);
          return { label, path: label ? pathOf(label, source) : null, value };
        });
        const written = fields.flatMap(({ label, path }) => (label && path ? [{ label, path }] : []));
        this.labels(written, { labels: labelsOf(written) });
        const read = fields.map(({ label, path, value }) => (label && path && value ? [{ label: path.segments, ats: path.nodes.map(atOf), value: self(value) }] : []));
        return read.every((f) => f.length > 0) ? { p: 'record', fields: read.flat() } : unread();
      }
      case 'as_pattern': {
        const [inner, name] = parts;
        if (!inner || !name) return unread();
        const whole = self(inner);
        const bound = this.boundName(name, into);
        return bound ? { p: 'both', items: [whole, bound] } : whole;
      }
      case 'type_check_pattern': {
        const [tested, name] = parts;
        const type = tested ? writtenType(tested, source) : null;
        const named = name ? this.boundName(name, into) : null;
        return type ? { p: 'is', type, ...(named ? { named } : {}) } : unread();
      }
      case 'disjunct_pattern':
        return { p: 'either', items: parts.map(self) };
      case 'conjunct_pattern':
        return { p: 'both', items: parts.map(self) };
      default:
        return unread();
    }
  }

  /** `n`, or a case with what it holds: `Some v`, `Circle (r, c)`, `Pair (x = first)`. */
  private identifierPattern(node: SyntaxNode, [head, ...fields]: readonly SyntaxNode[], into: Scope): BodyPattern {
    if (!head) return this.unreadPattern(node, into);
    const { source } = this;
    const path = pathOf(head, source);
    if (path) this.patternUses(node, head, path);
    if (fields.length === 0) return this.nameInPattern(head, into);
    this.names(head);
    if (isStructKeyword(head, source)) return this.structPattern(fields, into);
    if (!path) return this.unreadPattern(node, into);
    const [only] = fields;
    if (fields.length === 1 && only!.type === 'named_field_pattern') {
      const byName = only!.namedChildren.filter((c) => c.type === 'named_field').flatMap((field) => {
        const [label, held] = patternParts(field);
        if (label?.type === 'identifier') this.use({ path: [this.text(label)], at: label, toldByBody: true }, 'value');
        return label && held ? [{ name: this.text(label), at: atOf(label), of: this.within({ argument: 'none' }, () => this.pattern(held, into)) }] : [];
      });
      return { p: 'case', path: path.segments, ats: path.nodes.map(atOf), items: [{ p: 'fields', fields: byName }] };
    }
    // `Circle (r, c)` takes the case's fields apart; `Circle r` its one field, or all of them as a tuple.
    const inner = fields.length === 1 && only!.type === 'paren_pattern' ? patternParts(only!)[0] : undefined;
    const items = inner ? (inner.type === 'repeat_pattern' && !isOneTupleOrAnother(inner) ? patternParts(inner) : [inner]) : fields;
    const written = codeChildren(node).slice(1);
    const read = items.map((item) => this.argumentPattern(item, path, Math.max(inner ? 0 : written.findIndex((c) => c.id === item.id), 0), into));
    const declared = path.segments.length === 1 ? this.around.scope.localCase(path.segments[0]!) : undefined;
    return { p: 'case', path: path.segments, ats: path.nodes.map(atOf), items: read, ...(inner && items.length > 1 ? { together: true as const } : {}), ...(declared ? { local: true as const, given: Math.min(declared.takes - 1, read.length) } : {}) };
  }

  /** The pattern `item`, written in argument `index` of the pattern that `head` names: that one may take it as an expression. */
  private argumentPattern(item: SyntaxNode, { segments }: NamePath, index: number, into: Scope): BodyPattern {
    const { scope, argument: around } = this.around;
    const name = segments[segments.length - 1]!;
    const declared = segments.length === 1 ? scope.localCase(name) : undefined;
    // Only an active pattern takes expressions, and F# refuses a case of one that does not start with a capital.
    const isPattern = startsLowercase(name) || (declared !== undefined && index >= declared.takes - 1);
    return this.within({ argument: around === 'expression' || isPattern ? around : declared ? 'expression' : 'unknown' }, () => this.pattern(item, into));
  }

  /** What an `identifier_pattern` uses by the name `head` it is written with. */
  private patternUses(node: SyntaxNode, head: SyntaxNode, path: NamePath): void {
    const { source, around: { scope, argument } } = this;
    const name = path.segments[0]!;
    const isAlone = codeChildren(node).length === 1 && path.segments.length === 1;
    if (isAlone && this.around.head?.declares) return;
    const written: Written = { path: path.segments, at: path.last };
    const through = (): void => { for (const one of qualifiersOf(head, scope, source)) this.use(one, 'qualifier'); };
    if (argument === 'expression') {
      // An expression: the name is what it is around the pattern, applied to what is written after it.
      if (path.segments.length === 1 && scope.isLocal(name)) return;
      through();
      this.use(written, 'value');
      return;
    }
    // F#'s rule (spec §7.1.2): a single name that does not start with a capital
    // is always a new variable; any other is a case or a literal if one is in scope.
    if (isAlone && startsLowercase(name)) {
      // A new variable, unless the pattern it is an argument of takes it as an expression.
      if (argument === 'unknown' && !scope.isLocal(name)) this.use({ ...written, toldByBody: true }, 'pattern');
      return;
    }
    // A case of an active pattern a local `let` declares is no symbol.
    if (path.segments.length === 1 && scope.localCase(name)) return;
    through();
    this.use(written, 'pattern');
  }

  /** The labels of one record, built or matched: each name of one is a use of the type or the field it names. */
  private labels(written: readonly Label[], record: Partial<FsharpSite>): void {
    for (const { label, path: { segments, nodes } } of written) {
      this.names(label);
      nodes.forEach((at, i) => this.use({ path: segments.slice(0, i + 1), at }, 'label', record));
    }
  }

  // --- Expressions ---

  /** Leave `node`, too deep in what is around it to read, for later; `stands` is what the body has there. */
  private defer<T>(node: SyntaxNode, stands: T): T {
    this.tooDeep.push({ node, around: this.around });
    return stands;
  }

  /** The expression `node` writes, which `stands` so: `_.Length` is `fun x -> x.Length`. */
  private expr(node: SyntaxNode, stands: Stands = {}): BodyExpr {
    if (this.depth >= DEEPEST) return this.defer(node, NOTHING);
    if (BLOCKS.has(node.type)) return this.block(node);
    if (!node.isNamed) return node.type === 'null' ? { e: 'null' } : this.unread(node);
    const around = this.around.shortLambda;
    const start = shortLambdaStart(node, this.source);
    if (!start || start.id === around?.start.id) return this.readExpr(node, stands);
    const value: Binding = { name: '_', scope: this.around.scope };
    const body = this.within({ shortLambda: { start, value } }, () => this.readExpr(node, {}));
    return { e: 'fun', parameters: [{ p: 'var', local: this.around.locals.bind(value), name: '_' }], body };
  }

  private readExpr(node: SyntaxNode, stands: Stands): BodyExpr {
    if (!this.take(node) && this.around.isAside) return NOTHING;
    this.depth++;
    const read = (): BodyExpr => this.writtenExpr(node, stands);
    const body = CLOSURES.has(node.type) ? this.closed(read) : read();
    this.rest(node);
    this.depth--;
    return body;
  }

  /** `node` as code that is not understood, with the locals written in it. */
  private unread(node: SyntaxNode): BodyExpr {
    this.rest(node);
    if (this.around.isAside) return NOTHING;
    const inside: typeof this.met = [];
    for (let i = this.met.length - 1; i >= 0 && node.startIndex <= this.met[i]!.name.startIndex && this.met[i]!.name.endIndex <= node.endIndex; i--) inside.push(this.met[i]!);
    inside.sort((a, b) => a.name.startIndex - b.name.startIndex);
    const locals = new Set(inside.flatMap(({ name, scope }) => {
      const binding = scope.binding(this.text(name));
      return binding ? [this.around.locals.use(binding)] : [];
    }));
    return { e: 'unread', locals: [...locals] };
  }

  /** The statements of a block, each `let` in scope in those after it. A block nests as deep as it is long, so it is read in a loop. */
  private block(node: SyntaxNode): BodyExpr {
    const { around } = this;
    const items: BodyExpr[] = [];
    const through: Array<{ node: SyntaxNode; scope: Scope }> = [];
    let next: SyntaxNode | undefined = node;
    while (next) {
      const continuation: SyntaxNode | null = next.type === 'declaration_expression' ? fieldOf(next, 'in') : null;
      if (next.type !== 'sequential_expression' && !continuation) {
        items.push(next.type === 'declaration_expression' ? this.noBlock(next) : this.expr(next, { startsStatement: true }));
        break;
      }
      if (!this.take(next) && this.around.isAside) break;
      through.push({ node: next, scope: this.around.scope });
      if (continuation) {
        const { made, scope } = this.declaration(next, continuation);
        items.push(...made);
        this.around = { ...around, scope };
        next = continuation;
      } else {
        const parts = codeChildren(next);
        for (const part of parts.slice(0, -1)) items.push(this.expr(part, { startsStatement: true }));
        next = parts[parts.length - 1];
      }
    }
    for (const { node: held, scope } of through) this.inScope(scope, () => this.rest(held));
    this.around = around;
    return items.length === 1 ? items[0]! : { e: 'block', items };
  }

  /** A `let` with nothing after it, which declares what no code sees. */
  private noBlock(node: SyntaxNode): BodyExpr {
    if (!this.take(node) && this.around.isAside) return NOTHING;
    return this.unread(node);
  }

  /** What a local `let`, `use`, `let!` or `use!` binds, as the statements it is in scope after, and the scope it is in. */
  private declaration(node: SyntaxNode, continuation: SyntaxNode): { made: BodyExpr[]; scope: Scope } {
    const children = codeChildren(node).filter((c) => c.id !== continuation.id);
    const { heads, scope } = localDeclaration(children, this.source, this.around.scope);
    const made: BodyExpr[] = [];
    const word = node.child(0);
    children.forEach((c, i) => {
      if (c.type === 'function_or_value_defn') {
        made.push(this.let(c, heads.get(c.id)!, { names: scope, isLocal: true }).expr);
      } else if (c.type === 'identifier' || c.type === 'paren_pattern') {
        // `use r = new Repo()`, `use! c = conn ()`: the name, then what it is given.
        const given = children.slice(i + 1).find((n) => !isTypeNode(n));
        const pattern = this.pattern(c, scope);
        if (!given) return;
        if (word?.type === 'use!') made.push({ e: 'bind', use: true, bound: [{ at: atOf(word), pattern, value: this.expr(given) }] });
        else made.push({ e: 'let', recursive: false, ...(word?.type === 'use' ? { use: atOf(word) } : {}), bindings: [{ pattern, parameters: [], value: this.expr(given) }] });
      } else if (c.type === 'and_bang') {
        this.take(c);
        const [pattern, value] = codeChildren(c);
        const first = made[made.length - 1];
        if (pattern && value && first?.e === 'bind') first.bound.push(this.boundTo(c, pattern, value, scope));
        this.rest(c);
      }
    });
    return { made, scope };
  }

  private boundTo(at: SyntaxNode, pattern: SyntaxNode, value: SyntaxNode, into: Scope): BodyBound {
    return { at: atOf(at), pattern: this.pattern(pattern, into), value: this.expr(value) };
  }

  /**
   * A `let`: `local` has the scope of the names it binds, and whether they are locals of an expression; null for a
   * module's or a class's, whose names are declarations, and each of whose bindings says what it does by itself.
   */
  let(defn: SyntaxNode, heads: readonly BindingHead[], local: { names: Scope; isLocal: boolean } | null): { expr: BodyExpr & { e: 'let' | 'bind' }; code: LetCode } {
    const { source } = this;
    const recursive = hasKeyword(defn, 'rec');
    const inside = scopeInLet(heads, local?.isLocal ? { recursive } : null, source, this.around.scope);
    const into = local?.names ?? new Scope(this.around.scope);
    if (local) this.take(defn);
    else bindLet(heads, source, into);
    const code: BindingCode[] = [];
    const bindings = heads.map((head): BodyBinding => {
      const returns = head.gives ? writtenType(head.gives, source) : null;
      const run = (): BodyExpr => (head.body ? this.inScope(inside, () => this.expr(head.body!)) : NOTHING);
      const [value, does] = !local ? this.apart(run) : [head.takes.length > 0 ? this.closed(run) : run(), null];
      const written = nothingSaid();
      const names: SyntaxNode[] = [];
      const inHead = <T>(declares: SyntaxNode[] | null, read: () => T): T => (local ? read() : this.inHead(written, declares, read));
      // The other parts of a local's head are read with all that is left of its `let`.
      const beside = (parts: readonly SyntaxNode[]): void => { if (!local) inHead(null, () => this.written(parts)); };
      beside(head.typeParameters);
      const pattern = inHead(names, () => this.bindingPattern(head, into));
      beside([...(head.gives ? [head.gives] : []), ...head.constraints]);
      const parameters = inHead(null, () => this.parameters(head.takes, inside));
      code.push({ head, names, written, value: head.body ? does : null });
      return { pattern, parameters, ...(returns ? { returns } : {}), value, ...(local && head.takes.length > 0 && hasKeyword(head.left, 'inline') ? { inline: true as const } : {}) };
    });
    if (local) {
      for (const { left } of heads) {
        this.take(left);
        this.rest(left);
      }
      this.inScope(inside, () => this.rest(defn));
    }
    const [only] = bindings;
    if (hasKeyword(defn, 'let!') && bindings.length === 1 && only!.parameters.length === 0) return { expr: { e: 'bind', bound: [{ at: atOf(defn), pattern: only!.pattern, value: only!.value }] }, code: { bindings: code } };
    return { expr: { e: 'let', bindings, recursive }, code: { bindings: code } };
  }

  /** What the binding `head` gives its value to, bound in `into`. */
  private bindingPattern({ declares, takes }: BindingHead, into: Scope): BodyPattern {
    if ('pattern' in declares) return declares.struct ? this.structPattern([declares.pattern], into) : this.pattern(declares.pattern, into);
    const declared = this.around.head?.declares;
    if (declared) return this.declaredName(declares.name, declared);
    return takes.length === 0 ? this.nameInPattern(declares.name, into) : this.boundName(declares.name, into) ?? { p: 'any' };
  }

  /** What the arguments `takes` of a function or a member are, bound in `into`. */
  private parameters(takes: readonly SyntaxNode[], into: Scope): BodyPattern[] {
    return takes.flatMap((node) => {
      const read = groupsOf({ takes: [node] }).map((group) => this.pattern(group, into));
      this.take(node);
      this.rest(node);
      return read;
    });
  }

  /** What `read` gives of a declaration's head, which says it in `said`; `declares` takes the names of its patterns where those are declarations. */
  private inHead<T>(said: Said, declares: SyntaxNode[] | null, read: () => T): T {
    return this.within({ head: { declares }, said }, read);
  }

  /** The rules of a `match`, a `function` or a `try … with`. */
  private rules(holder: SyntaxNode): BodyRule[] {
    const rules = holder.type === 'rules' ? holder : holder.namedChildren.find((c) => c.type === 'rules');
    return (rules?.namedChildren ?? []).filter((c) => c.type === 'rule').flatMap((rule) => this.rule(rule));
  }

  /** `| pattern when guard -> body`: what the pattern binds is in scope past it. */
  private rule(rule: SyntaxNode): BodyRule[] {
    if (!this.take(rule) && this.around.isAside) return [];
    const [pattern, guard, block] = [fieldOf(rule, 'pattern'), fieldOf(rule, 'guard'), fieldOf(rule, 'block')];
    const inside = new Scope(this.around.scope);
    if (pattern) bindPattern(pattern, this.source, inside);
    const read = pattern && block ? [{
      pattern: this.pattern(pattern, inside),
      ...(guard ? { guard: this.inScope(inside, () => this.expr(guard)) } : {}),
      body: this.inScope(inside, () => this.expr(block)),
    }] : [];
    this.inScope(inside, () => this.rest(rule));
    return read;
  }

  /** `op` applied to what is before it and to `right`; null where a local of this name is in scope and which is not known. */
  private applying(op: string, at: SyntaxNode, right: BodyExpr): ChainStep | null {
    const name = `(${op})`;
    if (this.around.scope.value(name) === 'declared') {
      this.operatorCall(name, at);
      return { op, at: atOf(at), right };
    }
    const binding = this.around.scope.binding(name);
    return binding ? { op, at: atOf(at), local: this.around.locals.use(binding), right } : null;
  }

  /** What `prefix`, an operator or a keyword, makes of the expression it is written before, which `read` gives; null where a local of the operator's name is in scope and which is not known. */
  private prefixed({ word, at }: Prefix, read: () => BodyExpr): BodyExpr | null {
    const of = word === 'lazy' ? this.closed(read) : read();
    switch (word) {
      case 'return': case 'return!': case 'yield': case 'yield!': return { e: 'yield', how: word, at: atOf(at), of };
      case 'lazy': return { e: 'lazy', of };
      case 'new': return { e: 'new', of };
    }
    const name = at.type === 'prefix_op' ? prefixFunction(word) : null;
    if (name === null) return { e: 'prefix', op: word, of };
    if (this.around.scope.value(name) === 'declared') {
      this.operatorCall(name, at);
      return { e: 'operator', name, at: atOf(at), of };
    }
    const binding = this.around.scope.binding(name);
    return binding ? { e: 'operator', name, at: atOf(at), local: this.around.locals.use(binding), of } : null;
  }

  /** The computation expression `node` of the builder `builder`; null for braces with nothing in them. */
  private built(builder: BodyExpr, node: SyntaxNode): BodyExpr | null {
    const [, ...body] = codeChildren(node);
    const brace = node.children.find((c) => c.type === '{');
    if (!brace || body.length === 0) return null;
    this.within({ isBuilt: true }, () => this.operation(brace, brace.type));
    const items = this.within({ isBuilt: true, inClosure: true }, () => body.map((b) => this.expr(b, { startsStatement: true })));
    return { e: 'build', with: builder, at: atOf(brace), body: items.length === 1 ? items[0]! : { e: 'block', items } };
  }

  /** The operators and applications `node` is made of, after `before`. Null where an operator's place is not known. */
  private operators(node: SyntaxNode, stands: Stands, before: readonly Token[] = []): BodyExpr | null {
    const { tokens, around } = flat(node, this.source);
    return around.length === 0 && before.length === 0 ? null : this.reading(around, () => this.grouped([...before, ...tokens], stands));
  }

  /** What `read` gives of what is in the nodes `around` it. */
  private reading<T>(around: readonly SyntaxNode[], read: () => T): T {
    for (const node of around) this.take(node);
    const value = read();
    for (const node of around) this.rest(node);
    return value;
  }

  /**
   * Operands, operators and arguments, grouped as F# groups them; the first may start a statement.
   * All are read; null where an operator's place is not known.
   */
  private grouped(tokens: readonly Token[], { startsStatement }: Stands = {}): BodyExpr | null {
    let at = 0;
    let isKnown = true;
    const unknown = (): BodyExpr => {
      isKnown = false;
      return NOTHING;
    };
    /** Whether the operand before `token` is all there is on its side of a pipe. */
    const endsPiped = (token: Token | undefined): boolean => {
      if (!token) return true;
      if ('how' in token) return TYPED_LEVEL[token.how] <= PIPE_LEVEL;
      return 'op' in token && (precedenceOf(this.text(token.op).trim())?.level ?? 0) <= PIPE_LEVEL;
    };
    /** The operand at `at`, with the prefix operators that take it alone; `applied` as it says. */
    const operand = (applied: Stands['applied']): BodyExpr => {
      const first = tokens[at];
      if (first && 'prefix' in first && takesOperandAlone(first.prefix.word)) {
        at++;
        return this.prefixed(first.prefix, () => operand(undefined)) ?? unknown();
      }
      if (!first || !('operand' in first)) return unknown();
      const own: Stands = { ...(at === 0 && startsStatement ? { startsStatement } : {}), ...(applied ? { applied } : {}) };
      at++;
      const start = tokens[at];
      if (start && 'arg' in start && isStructKeyword(first.operand, this.source)) {
        at++;
        const items = this.argument(argumentsGiven(start, this.source)).arg;
        return items.e === 'tuple' ? { ...items, struct: true } : unknown();
      }
      return this.expr(first.operand, own);
    };
    /** An operand and what it is applied to. `as` a type after `new`; `isPiped` where what is before it is given to it. */
    const primary = (as: 'call' | 'type', isPiped: boolean, least: number): BodyExpr => {
      const first = tokens[at];
      if (first && 'prefix' in first && !takesOperandAlone(first.prefix.word)) {
        at++;
        return this.prefixed(first.prefix, () => primary(first.prefix.word === 'new' ? 'type' : 'call', false, least)) ?? unknown();
      }
      const next = tokens[at + 1];
      const isGiven = next !== undefined && 'arg' in next;
      const isNamed = isGiven && first !== undefined && 'operand' in first && writtenReference(first.operand, this.around.scope, this.source) !== null;
      const takesPiped = (isPiped && endsPiped(next)) || (least <= PIPE_LEVEL && next !== undefined && 'op' in next && BACKWARD_PIPE_OPERATORS.has(this.text(next.op).trim()));
      let value = operand(isGiven || takesPiped ? as : undefined);
      let ofWhole = first && 'operand' in first && first.operand.type === 'paren_expression' && value.e === 'apply' ? { ofWhole: true as const } : {};
      for (let next = tokens[at]; next && ('arg' in next || 'braces' in next); next = tokens[at]) {
        at++;
        value = 'arg' in next
          ? { e: 'apply', fn: value, ...this.argument(argumentsGiven(next, this.source), isNamed ? 'argument' : undefined), ...ofWhole }
          : this.built(value, next.braces) ?? unknown();
        ofWhole = {};
      }
      return value;
    };
    const climb = (least: number, isPiped = false, within = 0): BodyExpr => {
      let first = primary('call', isPiped, least);
      let steps: ChainStep[] = [];
      for (;;) {
        const next = tokens[at];
        if (!next) break;
        if ('how' in next) {
          if (TYPED_LEVEL[next.how] < least) break;
          at++;
          first = next.as ? { e: 'typed', of: steps.length > 0 ? { e: 'chain', first, steps } : first, type: next.as, how: next.how } : unknown();
          steps = [];
          continue;
        }
        if (!('op' in next)) break;
        const op = this.text(next.op).trim();
        const precedence = precedenceOf(op) ?? (unknown(), LEFT_OUT);
        if (precedence.level < least) break;
        at++;
        const isTooLong = within >= LONGEST_RIGHT;
        if (isTooLong) unknown();
        const right = climb(precedence.right && !isTooLong ? precedence.level : precedence.level + 1, PIPE_OPERATORS.has(op), within + 1);
        const step = this.applying(op, next.op, right);
        if (step) steps.push(step);
        else unknown();
      }
      return steps.length > 0 ? { e: 'chain', first, steps } : first;
    };
    const whole = climb(0);
    // An operator with nothing before it, in code the grammar did not understand.
    while (at < tokens.length) {
      unknown();
      const before = at;
      climb(0);
      if (at === before) at++;
    }
    return isKnown ? whole : null;
  }

  /** What one argument group passes: `(a, size = 2)`; `label` where what it is given to has a name, and so may have parameters of the names in it. */
  private argument({ items, around }: GivenArguments, label?: 'argument'): Passed {
    const [first, ...more] = this.reading(around, () => items.map(({ item, prefix, named }): BodyExpr => {
      const isOptional = prefix?.word === '?';
      // The grammar puts a prefix before the whole of what follows it: it is the first operand's.
      if (prefix !== null && !isOptional) return this.operators(item, {}, [{ prefix }]) ?? this.unread(item);
      if (!named) return this.item({ item, prefix });
      return this.reading(named.around, () => {
        // Whether `size` of `x.Scale(size = 2)` is a parameter that call fills or a value compared is the callee's to say.
        const left = this.expr(named.label, { label: isOptional ? 'optional' : label });
        const value = named.value ? this.expr(named.value) : this.grouped(named.given);
        // `?size = given` gives the parameter what may be no value.
        return { e: 'named', name: named.name, at: atOf(named.label), left, value: value ?? this.unread(item), ...(isOptional ? { optional: true as const } : {}) };
      });
    }));
    if (!first) return { arg: { e: 'const', type: 'unit' } };
    return more.length === 0 ? asOne(first) : { arg: { e: 'tuple', items: [first, ...more] } };
  }

  /** An item of a tuple or of a call's arguments, with what is written before it. */
  private item({ item, prefix }: TupleItem): BodyExpr {
    return prefix === null ? this.expr(item) : (this.prefixed(prefix, () => this.expr(item)) ?? this.unread(item));
  }

  /** The fields a record expression or an anonymous one writes, and the record it copies; null where the braces hold something else. */
  private fields(node: SyntaxNode): { fields: Array<{ label: SyntaxNode | null; path: NamePath | null; value: SyntaxNode | null }>; copied: SyntaxNode | undefined } | null {
    const [inner] = codeChildren(node);
    const parts = inner?.type === 'with_field_expression' ? codeChildren(inner) : null;
    const list = parts ? parts.find((c) => c.type === 'field_initializers') : inner;
    if (list?.type !== 'field_initializers') return null;
    const fields = codeChildren(list).filter((c) => c.type === 'field_initializer').map((field) => {
      const label = fieldOf(field, 'field');
      return { label, path: label ? pathOf(label, this.source) : null, value: fieldOf(field, 'value') };
    });
    return { fields, copied: parts?.[0] };
  }

  /** `{| Name = n |}`, `{| r with Age = 1 |}`; null where the fields are not read whole. */
  private anonymous(node: SyntaxNode): (BodyExpr & { e: 'anonymous' }) | null {
    const written = this.fields(node);
    if (!written) return null;
    const fields = written.fields.map(({ label, path, value }): AnonymousField[] => {
      if (label) this.names(label);
      return path?.segments.length === 1 && value ? [{ name: path.segments[0]!, value: this.expr(value) }] : [];
    });
    if (fields.some((f) => f.length === 0)) return null;
    return { e: 'anonymous', fields: fields.flat(), ...(written.copied ? { copy: this.expr(written.copied) } : {}) };
  }

  /** `{ Name = n }`, `{ r with Age = 1 }`; null for braces that write no record. */
  private record(node: SyntaxNode, { setsOwnFields }: Stands): BodyExpr | null {
    const [inner] = codeChildren(node);
    if (inner?.type === 'object_expression') return this.expr(inner);
    const written = this.fields(node);
    if (!written) return null;
    const labelled = written.fields.flatMap(({ label, path }) => (label && path ? [{ label, path }] : []));
    if (labelled.length > 0) {
      const copy = written.copied ? { copy: true as const } : {};
      if (!setsOwnFields) {
        const labels = labelsOf(labelled);
        this.use({ path: labels[0]!, at: node }, 'record', { labels, ...copy }, 'instantiates');
      }
      this.labels(labelled, { labels: labelsOf(labelled), ...copy });
    }
    const fields = written.fields.map(({ label, path, value }): RecordField[] => (label && path && value ? [{ label: path.segments, ats: path.nodes.map(atOf), value: this.expr(value) }] : []));
    if (fields.some((f) => f.length === 0)) return null;
    return { e: 'record', at: atOf(node), fields: fields.flat(), ...(written.copied ? { copy: this.expr(written.copied) } : {}) };
  }

  /** A call of a member the types of a trait call are required to have; null where the tree does not show one whole. */
  private traitCall(node: SyntaxNode): BodyExpr | null {
    const { source } = this;
    const types = node.namedChildren.find((c) => c.type === 'type_argument');
    const member = node.namedChildren.find((c) => c.type === 'trait_member_constraint');
    const arg = node.namedChildren.filter((c) => c !== types && c !== member && !COMMENTS.has(c.type)).pop();
    if (!types || !member || !arg) return null;
    // `^a or ^b or Zero`: each type variable after its `^`, any other type as it is written.
    const of: WrittenType[] = [];
    let variable = false;
    for (const child of types.children) {
      if (!child.isNamed) {
        variable = child.type === '^';
        continue;
      }
      const written: WrittenType | null = variable && child.type === 'identifier'
        ? { kind: 'limited', variable: this.text(child), atLeast: [], has: [], kinds: [], whole: false }
        : writtenType(child, source);
      if (!written || written.kind === 'unread') return null;
      of.push(written);
      variable = false;
    }
    const named = traitMember(node);
    const stated = member.namedChildren.find((c) => isTypeNode(c));
    const signature = stated ? writtenType(stated, source) : null;
    if (of.length === 0 || !named || !signature || signature.kind === 'unread') return null;
    this.use({ path: [nameWritten(named, source)], at: named }, 'builder', {}, 'calls');
    const accessor = hasKeyword(member, 'set') ? 'set' : hasKeyword(member, 'get') || signature.kind !== 'function' ? 'get' : null;
    return {
      e: 'trait', of, name: nameWritten(named, source), at: atOf(named), isStatic: hasKeyword(member, 'static'), signature,
      ...(accessor ? { accessor } : {}), ...this.argument(argumentsGiven({ arg, inParentheses: false }, source)),
    };
  }

  private writtenExpr(node: SyntaxNode, stands: Stands): BodyExpr {
    const { source } = this;
    const self = (n: SyntaxNode): BodyExpr => this.expr(n);
    const unread = (): BodyExpr => this.unread(node);
    const literal = literalType(node, source);
    if (literal === 'string') {
      const written = formatWritten(node, source);
      const filled = filledIn(node).map(({ value, format }) => {
        for (const text of format) this.names(text);
        return self(value);
      });
      return { e: 'const', type: literal, ...(written === null ? {} : { format: written }), ...(filled.length > 0 ? { filled } : {}) };
    }
    if (literal !== null) return { e: 'const', type: literal };
    const parts = codeChildren(node);
    switch (node.type) {
      case 'paren_expression':
      case 'begin_end_expression':
        return parts.length === 1 ? this.expr(parts[0]!, stands.applied ? { applied: stands.applied } : {}) : unread();
      case 'do':
      case 'do_expression':
        return parts.length === 1 ? { e: 'do', of: self(parts[0]!), ...(node.child(0)?.type === 'do!' ? { run: atOf(node) } : {}) } : unread();
      case 'long_identifier_or_op':
        this.nameUses(node, stands);
        for (const c of node.namedChildren) this.names(c);
        return this.path(node, stands) ?? unread();
      case 'identifier':
      case 'op_identifier':
      case 'long_identifier':
        for (const c of node.namedChildren) this.names(c);
        return this.path(node, stands) ?? unread();
      case 'dot_expression': {
        this.nameUses(node, stands);
        const base = fieldOf(node, 'base');
        const field = fieldOf(node, 'field');
        const member = field ? pathOf(field, source) : null;
        if (!base || !field || !member) return unread();
        this.names(field);
        // The names of a path are read where the whole of it is.
        if (pathOf(node, source)) this.names(base);
        else {
          const on = this.expr(base, base.type === 'typed_expression' ? { next: member.segments[0]! } : {});
          return this.path(node) ?? namesOf(member).reduce<BodyExpr>((of, { name, at }) => ({ e: 'dot', on: of, name, at }), on);
        }
        return this.path(node) ?? unread();
      }
      case 'srtp_call_expression':
        return this.traitCall(node) ?? unread();
      case 'literal_expression': {
        const [quoted, ...more] = parts;
        if (!quoted || more.length > 0) return unread();
        return node.child(0)?.type === '<@@' ? { e: 'quote', of: self(quoted), raw: true } : { e: 'quote', of: self(quoted) };
      }
      case 'typed_expression': {
        const [head] = parts;
        if (!head) return unread();
        const typeArguments = this.typeArguments(node);
        if (head.type === 'const') {
          const [unit, ...more] = typeArguments;
          return unit && more.length === 0 ? { e: 'measured', of: self(head), unit } : unread();
        }
        const inner = this.expr(head, { typed: node, ...(stands.next !== undefined ? { next: stands.next } : {}), ...(stands.applied ? { applied: stands.applied } : {}) });
        return this.path(node) ?? (inner.e === 'dot' ? { ...inner, typeArguments } : unread());
      }
      case 'anon_record_expression':
        return this.anonymous(node) ?? unread();
      case 'application_expression': {
        // `struct {| … |}`: the keyword is read as a name the record is given to.
        const [word, given] = parts;
        const made = parts.length === 2 && word!.type !== 'application_expression' && this.text(word!) === 'struct' && given!.type === 'anon_record_expression' ? this.anonymous(given!) : null;
        return made ? { ...made, struct: true } : (this.operators(node, stands) ?? unread());
      }
      case 'infix_expression':
      case 'ce_expression':
        return this.operators(node, stands) ?? unread();
      case 'prefixed_expression': {
        if (operatorPrefixed(node, source)) return this.operators(node, stands) ?? unread();
        const operand = parts.find((c) => c.type !== 'prefix_op');
        return operand ? this.item({ item: operand, prefix: prefixOf(node, source) }) : unread();
      }
      case 'typecast_expression': {
        const [value, annotation] = parts;
        const how = typedHow(node);
        const type = annotation ? writtenType(annotation, source) : null;
        return value && type && how ? { e: 'typed', of: self(value), type, how } : unread();
      }
      case 'tuple_expression': {
        const { items, around } = tupleItems(node, source);
        return { e: 'tuple', items: this.reading(around, () => items.map((one) => this.item(one))) };
      }
      case 'list_expression':
        return { e: 'list', items: parts.map(self) };
      case 'array_expression':
        return { e: 'array', items: parts.map(self) };
      case 'brace_expression':
        return this.record(node, stands) ?? unread();
      case 'object_expression':
        return this.object(node);
      case 'fun_expression': {
        const body = parts[parts.length - 1];
        const patterns = parts.filter((c) => c.type === 'argument_patterns');
        const inside = new Scope(this.around.scope);
        for (const pattern of patterns) bindPattern(pattern, source, inside);
        const read: BodyExpr | null = body && patterns.length > 0 ? { e: 'fun', parameters: this.parameters(patterns, inside), body: this.inScope(inside, () => self(body)) } : null;
        this.inScope(inside, () => this.rest(node));
        return read ?? unread();
      }
      case 'function_expression':
        return { e: 'function', rules: this.rules(node) };
      case 'match_expression': {
        const [matched] = parts;
        return matched ? { e: 'match', of: self(matched), rules: this.rules(node), ...(hasKeyword(node, 'match!') ? { run: atOf(node) } : {}) } : unread();
      }
      case 'try_expression': {
        const [body, handler] = parts;
        if (!body) return unread();
        if (hasKeyword(node, 'finally')) return { e: 'try', at: atOf(node), body: self(body), ...(handler ? { finally: self(handler) } : {}) };
        return { e: 'try', at: atOf(node), body: self(body), rules: this.rules(node) };
      }
      case 'if_expression': {
        const guard = fieldOf(node, 'guard');
        const then = fieldOf(node, 'then');
        const otherwise = fieldOf(node, 'else');
        if (!guard || !then) return unread();
        // `elif` is an `if` in the `else` of the one before it.
        const tail = parts.filter((c) => c.type === 'elif_expression').reduceRight<BodyExpr | undefined>((rest, elif) => {
          const test = fieldOf(elif, 'guard');
          const taken = fieldOf(elif, 'then');
          return test && taken ? { e: 'if', test: self(test), then: self(taken), ...(rest ? { else: rest } : {}) } : rest;
        }, otherwise ? self(otherwise) : undefined);
        return { e: 'if', test: self(guard), then: self(then), ...(tail ? { else: tail } : {}) };
      }
      case 'while_expression': {
        const [test, repeated] = parts;
        if (!test || !repeated || parts.length > 2) return unread();
        const [at, body] = [atOf(node), self(repeated)];
        if (!hasKeyword(node, 'while!')) return { e: 'while', at, test: self(test), body };
        // `while! e do c` runs `e` before the loop and after each `c`, and tests what it gave (F# RFC FS-1133).
        const run: BodyExpr = { e: 'bind', bound: [{ at, pattern: { p: 'any' }, value: self(test) }] };
        return { e: 'block', items: [run, { e: 'while', at, test: { e: 'const', type: 'bool' }, body: { e: 'block', items: [body, run, { e: 'const', type: 'unit' }] } }] };
      }
      case 'for_expression':
      case 'short_comp_expression':
        return this.loop(node, parts) ?? unread();
      case 'dynamic_expression': {
        const dynamic = dynamicUse(node, stands.isAssigned === true);
        const step = dynamic ? this.applying(dynamic.operator, dynamic.at, dynamic.key ? self(dynamic.key) : { e: 'const', type: 'string' }) : null;
        return dynamic && step ? { e: 'chain', first: self(dynamic.target), steps: [step] } : unread();
      }
      case 'mutate_expression': {
        const target = fieldOf(node, 'assignee');
        const value = fieldOf(node, 'value');
        if (target && value && target.type === 'dynamic_expression') return { e: 'apply', fn: this.expr(target, { isAssigned: true }), ...asOne(self(value)) };
        return target && value ? { e: 'set', target: self(target), value: self(value) } : unread();
      }
      case 'index_expression': {
        const [on, dimensions] = parts;
        // `xs.[i]` reads the indexer of what `xs` is, which of several takes what stands between the brackets;
        // `xs.[a..b]` calls its `GetSlice`.
        const given = dimensions ? argumentsGiven({ arg: dimensions, inParentheses: true }, source) : null;
        if (on) this.use({ path: ['_', isSlice(dimensions) ? SLICER : INDEXER], at: node, toldByBody: true }, 'value');
        return on && given ? { e: 'index', on: self(on), ...this.argument(given), at: atOf(node), ...(hasKeyword(node, '.[') ? {} : { undotted: true as const }) } : unread();
      }
      case 'range_expression':
        return { e: 'range', items: parts.map(self) };
      case 'slice_ranges': {
        // `xs.[1.., 0]`: what each dimension is cut to, or read at.
        const items = parts.map(self);
        return items.length === 1 ? items[0]! : { e: 'tuple', items };
      }
      case 'slice_range': {
        // `a..b`, `a..`, `..b` and `*` cut a range out; one expression alone reads one item.
        const [index, ...more] = parts;
        return cutsRange(node) ? { e: 'range', items: parts.map(self) } : index && more.length === 0 ? self(index) : unread();
      }
      case 'from_end': {
        // `^1` counts an index from the end: it is of the type of what it counts.
        const [counted] = parts;
        return counted ? self(counted) : unread();
      }
      default:
        return unread();
    }
  }

  /** `for x in xs do g x`, `for i = 0 to n do g i`, `[ for x in xs -> g x ]`: what the loop binds is in scope in its body alone. */
  private loop(node: SyntaxNode, parts: readonly SyntaxNode[]): BodyExpr | null {
    const body = parts[parts.length - 1];
    const [bound] = patternParts(node);
    const inside = new Scope(this.around.scope);
    if (parts.length >= 3) bindPattern(parts[0]!, this.source, inside);
    if (!bound || !body) return null;
    const run = (): BodyExpr => this.inScope(inside, () => this.expr(body, { startsStatement: true }));
    if (hasKeyword(node, 'in') && parts.length === 3) {
      const gives = node.type === 'short_comp_expression' ? { gives: true as const } : {};
      return { e: 'for', at: atOf(node), pattern: this.pattern(bound, inside), in: this.expr(parts[1]!), body: run(), ...gives };
    }
    const [from, to] = parts.slice(-3, -1);
    if (!from || !to || (parts.length !== 4 && !(parts.length === 3 && !bound.isNamed))) {
      run();
      return null;
    }
    const local = bound.type === 'identifier' ? this.binder(this.text(bound), inside) : null;
    return { e: 'count', at: atOf(node), ...(local !== null ? { local } : {}), from: this.expr(from), to: this.expr(to), body: run() };
  }

  // --- Members, and what else a type or an object expression is made of ---

  /** `{ new T(args) with member … interface I with member … }`. */
  private object(node: SyntaxNode): BodyExpr {
    const [head, ...rest] = codeChildren(node);
    const [type, arg] = !head ? [] : head.type === 'application_expression' ? codeChildren(head) : [head];
    const named = type ? typeReference(type, this.source) : null;
    const names = type ? this.namesWritten(type) : null;
    if (!head || !type || !named || !names) return this.unread(node);
    const given = arg ? argumentsGiven({ arg, inParentheses: hasKeyword(head, '(') }, this.source) : null;
    this.use(named, 'call', {}, 'instantiates');
    // The code around it runs what its base class's constructor is given, and writes the type's own arguments.
    const passed = given ? this.argument(given) : null;
    for (const list of type.namedChildren) if (list.type === 'types') this.loose(list);
    const read = this.within({ isBuilt: false, inClosure: false }, () => rest.map((c) => this.element(c)));
    this.around.said.objects.push({ node, type, named, inherits: passed !== null, elements: read.map(({ code }) => code), scope: this.around.scope });
    // What is written in it is the object's, and not of the code around it.
    for (const c of node.namedChildren) this.taken.add(c.id);
    const fn = nameExpr(names);
    return { e: 'object', of: passed ? { e: 'apply', fn, ...passed } : fn, members: read.flatMap(({ members }) => members) };
  }

  /** An element of an object expression, with the members it runs. */
  private element(node: SyntaxNode): { code: ElementCode; members: BodyMember[] } {
    switch (node.type) {
      case 'member_defn': {
        const read = this.memberOfObject(node);
        return { code: { is: 'members', members: read.map(({ code }) => ({ code, bodies: [] })) }, members: read.flatMap(({ members }) => members) };
      }
      case 'interface_implementation': {
        const type = node.namedChildren.find(isTypeNode);
        const of = implemented(node, this.source);
        const read = codeChildren(node).filter((c) => c.type === 'member_defn').flatMap((c) => this.memberOfObject(c, of));
        return { code: { is: 'implements', type, typeArguments: this.typeArgumentsOf(type), members: read.map(({ code }) => ({ code, bodies: [] })) }, members: read.flatMap(({ members }) => members) };
      }
      default:
        return { code: { is: 'runs', said: { code: this.aside(() => this.apart(() => this.expr(node)))[1], bodies: [] } }, members: [] };
    }
  }

  private memberOfObject(node: SyntaxNode, of?: WrittenType): Array<{ code: MemberCode; members: BodyMember[] }> {
    const head = memberOf(node, this.source);
    if (!head) return [];
    if (head.is !== 'member') return [{ code: this.aside(() => this.member(node, head)).code, members: [] }];
    const { code, does } = this.member(node, head, of);
    return [{ code, members: does.flatMap((one) => (one.root === 'member' ? [one.member] : [])) }];
  }

  /** What the type arguments of a base type or an interface name: `Stack` of `IEquatable<Stack<'T>>`. */
  typeArgumentsOf(type: SyntaxNode | undefined): Said {
    return this.apart(() => this.typeArgumentLists(type))[1];
  }

  private typeArgumentLists(type: SyntaxNode | undefined): void {
    for (const list of type?.namedChildren ?? []) if (list.type === 'type_attributes') this.loose(list);
  }

  /** `inherit Base(given)`: the base type applied to what its constructor is given. */
  inherits(node: SyntaxNode): { code: Said; does: Doing[] } {
    const [type, arg] = codeChildren(node);
    const named = type ? typeNamed(type, this.source) : null;
    const [passed, code] = this.apart(() => {
      this.typeArgumentLists(type);
      return arg ? this.argument(argumentsGiven({ arg, inParentheses: false }, this.source)) : null;
    });
    if (!named || named.outer > 0 || !passed) return { code, does: [] };
    return { code, does: [{ root: 'do', value: { e: 'apply', fn: this.typeApplied(named), ...passed } }] };
  }

  /** What `node`, an expression a module or a class runs, says and does. */
  runs(node: SyntaxNode): { code: Said; does: Doing[] } {
    const [value, code] = this.apart(() => this.expr(node));
    return { code, does: [{ root: 'do', value }] };
  }

  /** What `given`, all that the attribute of type `type` is given, says: the attribute is built of it. */
  attributed(given: SyntaxNode, type: SyntaxNode | undefined): { code: Said; does: Doing[] } {
    const named = type ? typeNamed(type, this.source) : null;
    const [passed, code] = this.apart(() => this.argument(argumentsGiven({ arg: given, inParentheses: false }, this.source), named ? 'argument' : undefined));
    if (!named) return { code, does: [] };
    return { code, does: [{ root: 'do', value: { e: 'new', of: { e: 'apply', fn: this.typeApplied(named), ...passed }, attribute: true } }] };
  }

  /** The type `named` as what is applied to build a value of it. */
  private typeApplied(named: NamedType): BodyExpr {
    const typeArguments = this.typesWritten(named.typeArguments);
    return nameExpr(namesOf(named).map((one, i, names) => (i === names.length - 1 ? { ...one, typeArguments } : one)));
  }

  /** The member `node`, of the head `head`, and what it does, each accessor of a property by itself; `of` is the interface it implements a member of. */
  member(node: SyntaxNode, head: MemberHead, of?: WrittenType): { code: MemberCode; does: Doing[] } {
    const { source } = this;
    this.take(node);
    const written = nothingSaid();
    const runs: Said[] = [];
    const run = (body: SyntaxNode, scope: Scope, stands: Stands = {}): BodyExpr => {
      const [value, said] = this.apart(() => this.inScope(scope, () => this.expr(body, stands)));
      runs.push(said);
      return value;
    };
    const code: MemberCode = { node, head, written, runs };
    const isStatic = hasKeyword(node, 'static');
    const write = ({ typeParameters, gives, constraints }: Head, takes: readonly SyntaxNode[] = []): void =>
      this.inHead(written, null, () => this.written([...typeParameters, ...takes, ...(gives ? [gives] : []), ...constraints]));
    const givenType = ({ gives }: Head): { returns?: WrittenType } => {
      const returns = gives ? writtenType(gives, source) : null;
      return returns ? { returns } : {};
    };
    switch (head.is) {
      case 'let': {
        const { code: bound, does } = this.declared(head.defn);
        return { code: { ...code, bound }, does };
      }
      case 'field': case 'abstract':
        write(head, head.takes);
        return { code, does: [] };
      case 'constructor': {
        const { defn, parts } = head;
        if (!parts) return { code, does: [] };
        const inside = new Scope(this.around.scope);
        if (parts.self) inside.bind(this.text(parts.self));
        bindPattern(parts.pattern, source, inside);
        // The name after `as` is the object it builds.
        const self = parts.self ? this.binder(this.text(parts.self), inside) : null;
        const parameters = this.inHead(written, null, () => this.parameters([parts.pattern], inside));
        return { code, does: [{ root: 'constructor', at: atOf(defn), ...(self !== null ? { self } : {}), parameters, builds: run(parts.builds, inside, { setsOwnFields: true }), then: parts.then.map((step) => run(step, inside)) }] };
      }
      case 'held': {
        // `member val Name = value`: a property the constructor gives its value.
        write(head);
        if (!head.body) return { code, does: [] };
        const property: BodyMember = { name: nameWritten(head.name, source), at: atOf(head.name), parameters: [], ...givenType(head), value: run(head.body, this.around.scope) };
        return { code, does: [{ root: 'member', member: property, isStatic, overrides: false, inline: false }] };
      }
      case 'member': break;
    }
    const inside = new Scope(this.around.scope);
    if (head.self) inside.bind(this.text(head.self));
    for (const group of head.takes) bindPattern(group, source, inside);
    const self = head.self ? this.binder(this.text(head.self), inside) : null;
    const named = { name: nameWritten(head.name, source), at: atOf(head.name), ...(self !== null ? { self } : {}), ...(of ? { of } : {}) };
    const said = { isStatic, overrides: hasKeyword(node, 'override') || hasKeyword(node, 'default'), inline: hasKeyword(node, 'inline') };
    const running = (part: Head, scope: Scope, accessor?: 'get' | 'set'): Doing[] => {
      write(part);
      const parameters = this.inHead(written, null, () => this.parameters(part.takes, scope));
      return !part.body ? [] : [{ root: 'member', member: { ...named, ...(accessor ? { accessor } : {}), parameters, ...givenType(part), value: run(part.body, scope) }, ...said }];
    };
    if (head.accessors.length > 0) write(head, head.takes);
    const does = this.inScope(inside, () => (head.accessors.length === 0 ? running(head, inside) : head.accessors.flatMap((accessor) => {
      const own = new Scope(inside);
      for (const group of accessor.takes) bindPattern(group, source, own);
      return running(accessor, own, accessor.is);
    })));
    return { code, does };
  }

  /** The `let` of a module or a class `defn`. */
  declared(defn: SyntaxNode): { code: LetCode; does: Doing[] } {
    const { expr, code } = this.let(defn, bindingsOf(defn, this.source), null);
    if (expr.e !== 'let') return { code, does: [] };
    return { code, does: [{ root: 'let', bindings: expr.bindings, recursive: expr.recursive, inline: code.bindings.some(({ head }) => hasKeyword(head.left, 'inline')) }] };
  }

  /** Read `parts`, of what a declaration writes before its body, for the names they use. */
  written(parts: readonly SyntaxNode[]): void {
    for (const part of parts) this.loose(part);
  }

  /** What `parts`, of what a declaration writes before its body, say. */
  headOf(parts: readonly SyntaxNode[]): Said {
    const said = nothingSaid();
    this.inHead(said, null, () => this.written(parts));
    return said;
  }

  /** The locals the body reads that are bound outside it. */
  outer(): OuterLocal[] {
    return this.around.locals.outer();
  }
}

const UNREAD: Body = { root: 'unread', outer: [] };

/** What `read` finds in the code of `node`, whose names are looked for in `around`, and the bodies it has. */
function reading<Code>(node: SyntaxNode, source: string, around: Scope, read: (reader: CodeReader) => { code: Code; does: Doing[] }): Read<Code> {
  const reader = new CodeReader(source, around);
  const { code, does } = read(reader);
  const isWhole = reader.finish();
  const outer = reader.outer();
  const bodies: Body[] = isWhole ? does.map((one) => ({ ...one, outer })) : [UNREAD];
  return { code, bodies: bodies.map((body) => ({ start: atOf(node), end: [node.endPosition.row + 1, node.endPosition.column], body })) };
}

/** The `let` of a module or a class, whose names are declarations. */
export const readLet = (defn: SyntaxNode, source: string, around: Scope): Read<LetCode> => reading(defn, source, around, (reader) => reader.declared(defn));

/** An expression a module or a class runs. */
export const readRun = (node: SyntaxNode, source: string, around: Scope): Read<Said> => reading(node, source, around, (reader) => reader.runs(node));

/** What the attribute of type `type` is given, `given`: a name before an `=` there is of a property, or of a parameter of its constructor. */
export const readAttribute = (given: SyntaxNode, type: SyntaxNode | undefined, source: string, around: Scope): Read<Said> =>
  reading(given, source, around, (reader) => reader.attributed(given, type));

/** What `parts`, all that a declaration with no body writes, say. */
export function readHead(parts: readonly SyntaxNode[], source: string, around: Scope): Said {
  const reader = new CodeReader(source, around);
  const said = reader.headOf(parts);
  reader.finish();
  return said;
}

/** The interface `node`, an `interface … with`, implements. */
function implemented(node: SyntaxNode, source: string): WrittenType | undefined {
  const [named] = codeChildren(node);
  return named ? (writtenType(named, source) ?? undefined) : undefined;
}

/** One element of the body of a type whose members see `inType`, written with `attributes` beside it. */
export function readElement(node: SyntaxNode, attributes: readonly SyntaxNode[], source: string, inType: Scope): ElementCode {
  const membersOf = (holder: SyntaxNode, of?: WrittenType): Array<Read<MemberCode>> =>
    (holder.type === 'member_defn' ? [holder] : holder.namedChildren).filter((c) => c.type === 'member_defn').flatMap((member) => {
      const head = memberOf(member, source);
      return head ? [reading(head.is === 'let' ? head.defn : member, source, inType, (reader) => reader.member(member, head, of))] : [];
    });
  switch (node.type) {
    case 'member_defn':
    case 'type_extension_elements':
      return { is: 'members', members: membersOf(node) };
    case 'interface_implementation': {
      const type = node.namedChildren.find(isTypeNode);
      return { is: 'implements', type, typeArguments: new CodeReader(source, inType).typeArgumentsOf(type), members: membersOf(node, implemented(node, source)) };
    }
    case 'class_inherits_decl': {
      const [base, given] = codeChildren(node);
      return { is: 'inherits', base, isGiven: given !== undefined, said: reading(node, source, inType, (reader) => reader.inherits(node)) };
    }
    case 'function_or_value_defn':
      return { is: 'let', defn: node, bound: readLet(node, source, inType), attributes };
    default:
      return { is: 'runs', said: readRun(node, source, inType) };
  }
}

const isTypeDefinition = (node: SyntaxNode): boolean => node.type.endsWith('_type_defn') || node.type === 'type_extension';

/** The label of a field a record is built or matched by. */
interface Label {
  label: SyntaxNode;
  path: NamePath;
}

/** The labels a record is written with, in a list of its own: a file's facts hold each list once for all that share it. */
const labelsOf = (written: readonly Label[]): string[][] => written.map(({ path }) => [...path.segments]);

const startsLowercase = (name: string): boolean => name.charAt(0) === name.charAt(0).toLowerCase();

/** A path as it names what is declared: a type written with arguments on the way counts them (see `withTypeArguments`). */
function nameExpr(names: readonly PathName[]): BodyExpr & { e: 'name' } {
  return {
    e: 'name', path: names.map(({ name, typeArguments }, i) => (i === names.length - 1 ? name : withTypeArguments(name, typeArguments.length))), ats: names.map(({ at }) => at),
    ...(names.some(({ typeArguments }) => typeArguments.length > 0) ? { typeArguments: names.map(({ typeArguments }) => typeArguments) } : {}),
  };
}

/**
 * Whether a prefix operator takes the one operand after it, before that is
 * applied to anything: `!cell x` is `(!cell) x`, where `-f x` is `-(f x)`
 * (F# language specification, "Precedence of Symbolic Operators and
 * Pattern/Expression Constructs").
 */
const takesOperandAlone = (op: string): boolean => op.startsWith('!') || op.startsWith('~');

/** `arg` as the one argument of a call. */
const asOne = (arg: BodyExpr): Passed => (arg.e === 'tuple' || (arg.e === 'const' && arg.type === 'unit') ? { arg, single: true } : { arg });

/** The name of the member that the trait call `node` calls: `Join` of `((^a or ^b): (static member Join: _ * _ -> _) (x, y))`. */
function traitMember(node: SyntaxNode): SyntaxNode | null {
  const member = node.namedChildren.find((c) => c.type === 'trait_member_constraint');
  return member?.namedChildren.find((c) => c.type === 'identifier' || c.type === 'op_identifier') ?? null;
}
