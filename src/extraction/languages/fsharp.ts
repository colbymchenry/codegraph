/**
 * F# (tree-sitter-fsharp, ionide fork).
 *
 * F# is ML-family: top-level `let` bindings, curried argument patterns,
 * calls without parentheses, and ADTs (unions with cases) as first-class
 * constructs. The generic config-driven walker cannot express that, so this
 * extractor drives extraction with a custom visitNode, the same way nix.ts does.
 */
import { createHash } from 'crypto';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText } from '../tree-sitter-helpers';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';
import { Scope, scopeInType } from './fsharp-bindings';
import { accessOf, activeCases, groupsOf, isName, isStructKeyword, partOf, type Head, type NamePart } from './fsharp-heads';
import { codeChildren, COMMENTS, declaredTypeParameters, endOfCode, fieldOf, hasKeyword, holds, isTypeNode, isUnit, nameWritten, pathOf, patternParts, typePath, writtenType } from './fsharp-tree';
import {
  fileKept,
  type Conditional,
  type DeclarationFacts,
  type FileFacts,
  type FsharpParameter,
  type FsharpSite,
  type SitePlace,
  type TypeKind,
  type TypeVariable,
  type WrittenType,
  withoutTypeArguments,
} from './fsharp-store';
import type { Node, NodeKind, UnresolvedReference } from '../../types';
import { getParser } from '../grammars';
import { indexParseBudgetMs, parseWithinBudget } from '../parse-budget';
import type { At, Holder, PlacedBody } from './fsharp-body';
import { readAttribute, readElement, readHead, readLet, readRun, type BindingCode, type ElementCode, type LetCode, type MemberCode, type ObjectCode, type Read, type Said } from './fsharp-code';
import { countBefore, firstReadingOf, laterReadingsOf } from './fsharp-branches';
import { placeOf, referenceOf, typeReference, type Use } from './fsharp-uses';

/** One reading of a file: where it is read from, what it has found, and what is around the place it is at. */
interface Reading {
  ctx: ExtractorContext;
  /** The text the tree is of, where the lines another reading has are blank. */
  text: string;
  /** What the tree shows about each reference and declaration, kept in `fsharp.db` when the file is done. */
  facts: FileFacts;
  made: Made | null;
  /** Not so in what is left of code the grammar did not understand. */
  isUnderstood: boolean;
  /** The type around, by its id. */
  type: string | null;
  /** The code read now is a function value of that type, whatever is in it. */
  inClosure: boolean;
  /** Where the body starts that is read. */
  bodyAt: At | null;
}

/**
 * What the readings of one file have made so far. A file with an `#if` is
 * read once for each side of it (fsharp-branches), and what stands outside the
 * `#if` is in every reading: a reading adds what it has more of than those
 * before it, and nothing twice.
 */
interface Made {
  /** The nodes made for a kind and a name in one scope, in the order the file writes them. */
  nodes: Map<string, Node[]>;
  /** How far into each of those this reading is. */
  reached: Map<string, number>;
  /** How many times each reference was written, by the reading that wrote it most. */
  references: Map<string, number>;
  /** How many of each this reading has written. */
  written: Map<string, number>;
  /** The nodes this reading made. */
  fresh: Set<string>;
  /** The qualified name of each node, by its id, as the last reading that has it shows: the module a file is may be one side of an `#if`. */
  names: Map<string, string>;
}

/**
 * The node of `kind` named `name` that `at` declares: the one an earlier
 * reading made of the declaration, else a new one. Two readings of one
 * declaration share its lines but not always where it starts or ends — an
 * attribute above it, its head or the end of its body may be one side of an
 * `#if` — so the node spans what any reading showed, with the attributes of each.
 */
function declare({ ctx, made }: Reading, kind: NodeKind, name: string, at: SyntaxNode, extra?: Partial<Node>): Node | null {
  const spanned = { ...endOfCode(at), ...extra };
  if (!made) return ctx.createNode(kind, name, at, spanned);
  const key = `${kind}\0${name}\0${topScopeId(ctx)}`;
  const known = made.nodes.get(key) ?? [];
  const first = at.startPosition.row + 1;
  const last = spanned.endLine;
  let i = made.reached.get(key) ?? 0;
  while (i < known.length && known[i]!.endLine < first) i++;
  const earlier = known[i];
  if (earlier && earlier.startLine <= last && !made.fresh.has(earlier.id)) {
    made.reached.set(key, i + 1);
    const around = made.names.get(topScopeId(ctx));
    earlier.qualifiedName = around === undefined ? name : `${around}::${name}`;
    made.names.set(earlier.id, earlier.qualifiedName);
    if (first < earlier.startLine) {
      earlier.startLine = first;
      earlier.startColumn = at.startPosition.column;
    }
    earlier.endLine = Math.max(earlier.endLine, last);
    const more = (extra?.decorators ?? []).filter((d) => !earlier.decorators?.includes(d));
    if (more.length > 0) earlier.decorators = [...(earlier.decorators ?? []), ...more];
    return earlier;
  }
  const node = ctx.createNode(kind, name, at, spanned);
  if (!node) return null;
  known.splice(i, 0, node);
  made.nodes.set(key, known);
  made.reached.set(key, i + 1);
  made.fresh.add(node.id);
  made.names.set(node.id, node.qualifiedName);
  return node;
}

/** Add the reference `reference` unless an earlier reading wrote it. */
function refer({ ctx, made }: Reading, reference: UnresolvedReference): void {
  if (made) {
    const key = `${reference.fromNodeId}\0${reference.referenceName}\0${reference.referenceKind}\0${reference.line}\0${reference.column ?? ''}`;
    const nth = (made.written.get(key) ?? 0) + 1;
    made.written.set(key, nth);
    if (nth <= (made.references.get(key) ?? 0)) return;
    made.references.set(key, nth);
  }
  ctx.addUnresolvedReference(reference);
}

/** What the tree of one reading shows, in a file's facts: of a declaration an earlier reading made, and of a place it read, what that reading showed stands. */
function addReading(facts: FileFacts, reading: FileFacts, fresh: ReadonlySet<string>, file: string): void {
  const placeOf = ({ key }: FileFacts['sites'][number]): string => `${key.line}\0${key.column}\0${key.kind}\0${key.name}`;
  const known = new Map(facts.sites.map((site) => [placeOf(site), site]));
  const inBoth = new Map<SitePlace, Map<SitePlace, SitePlace>>();
  for (const site of reading.sites) {
    const before = known.get(placeOf(site));
    if (!before) facts.sites.push(site);
    else before.place = placeInBoth(before.place, site.place, inBoth);
  }
  facts.declarations.push(...reading.declarations.filter(([id]) => fresh.has(id)));
  facts.loneCases.push(...reading.loneCases.filter((lone) => fresh.has(lone.case.id)));
  // A body with an `#if` in it is another body in this reading, from the same place: each is kept. Any other is read once.
  const alternatives = outermost(facts.conditionals.filter((c) => c.otherwise < c.end));
  const inAlternative = ({ start, end }: PlacedBody): boolean => {
    const next = alternatives[countBefore(alternatives, (c) => c.end < start[0])];
    return next !== undefined && next.start <= end[0];
  };
  const placeOfBody = ({ start }: PlacedBody): string => `${start[0]}\0${start[1]}`;
  const written = new Map<string, Set<string>>();
  for (const body of facts.bodies) {
    const said = inAlternative(body) ? JSON.stringify(body.body) : '';
    const known = written.get(placeOfBody(body));
    if (known) known.add(said);
    else written.set(placeOfBody(body), new Set([said]));
  }
  // What a module runs that the file has only on this side of an `#if` is that module's, as what it declares is.
  const inModules = new Map(reading.bodies.filter(({ holder }) => holder.declaration !== file).map((body) => [placeOfBody(body), body.holder]));
  facts.bodies = facts.bodies.map((body) => (body.holder.declaration === file ? { ...body, holder: inModules.get(placeOfBody(body)) ?? body.holder } : body));
  facts.bodies.push(...reading.bodies.filter((body) => {
    const known = written.get(placeOfBody(body));
    return !known || (inAlternative(body) && !known.has(JSON.stringify(body.body)));
  }));
}

/** `place`, with the body `other`, the same place in a later reading, is read by; one for all of one body, which `made` keeps. */
function placeInBoth(place: SitePlace, other: SitePlace, made: Map<SitePlace, Map<SitePlace, SitePlace>>): SitePlace {
  const { bodyAt, alsoIn = [] } = place;
  const start = other.bodyAt;
  if (!start || !bodyAt || [bodyAt, ...alsoIn].some((at) => at[0] === start[0] && at[1] === start[1])) return place;
  const ofPlace = made.get(place) ?? new Map<SitePlace, SitePlace>();
  const joined = ofPlace.get(other) ?? { ...place, alsoIn: [...alsoIn, start] };
  made.set(place, ofPlace.set(other, joined));
  return joined;
}

/** Those of `conditionals`, in file order, that no other of them holds. */
function outermost(conditionals: readonly Conditional[]): Conditional[] {
  let closed = 0;
  return conditionals.filter(({ end }) => {
    if (end <= closed) return false;
    closed = end;
    return true;
  });
}

const noFacts = (conditionals: Conditional[] = []): FileFacts => ({ sites: [], declarations: [], conditionals, bodies: [], loneCases: [] });

/**
 * All that resolution reads of a file, its nodes and its facts, as one name.
 * Each line is told by its place among those something starts on, and where
 * something ends by what starts last before it: an edit of a comment, or of the
 * blank lines between two declarations, leaves the name as it is.
 */
export function outlineOf(nodes: readonly Node[], { loneCases, ...facts }: FileFacts): string {
  const order = new Map(nodes.map((n, i) => [n.id, `#${i}`]));
  const shown = nodes.map(({ id: _id, docstring: _docstring, updatedAt: _updatedAt, ...held }) => held);
  // The lines are left out of the text and told after it, in the order it comes to them.
  const starts: At[] = [];
  const ends: At[] = [];
  const start = (at: At): At => {
    starts.push(at);
    return [0, at[1]];
  };
  // The fields a record writes are held by the site of each of them: what is held many times is written once.
  const before = new Map<object, number>();
  const text = JSON.stringify([shown, facts, loneCases.map((lone) => lone.type)], (key, value: unknown) => {
    if (typeof value === 'string') return order.get(value) ?? value;
    // An `#if` is told by the lines of its directives.
    if (typeof value === 'number') return key === 'start' || key === 'otherwise' || key === 'end' ? start([value, 0])[0] : value;
    if (typeof value !== 'object' || value === null) return value;
    const again = before.get(value);
    if (again !== undefined) return { again };
    before.set(value, before.size);
    if (Array.isArray(value)) {
      if (key === 'at' || key === 'start' || key === 'bodyAt') return start(value as unknown as At);
      if (key === 'ats' || key === 'alsoIn') return (value as At[]).map(start);
      if (key !== 'end') return value;
      ends.push(value as unknown as At);
      return [];
    }
    if ('startLine' in value) {
      const node = value as Node;
      start([node.startLine, node.startColumn]);
      // The file ends after all that is in it.
      if (node.kind !== 'file') ends.push([node.endLine, node.endColumn]);
      return { ...node, startLine: 0, endLine: 0, endColumn: 0 };
    }
    if ('line' in value) {
      const place = value as { line: number; column: number };
      start([place.line, place.column]);
      return { ...place, line: 0 };
    }
    return value;
  });
  const inOrder = [...starts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const rank = new Map([...new Set(inOrder.map(([line]) => line))].map((line, i) => [line, i]));
  const places = inOrder.filter(([line, column], i) => i === 0 || line !== inOrder[i - 1]![0] || column !== inOrder[i - 1]![1]);
  const startedBefore = ([line, column]: At): number => countBefore(places, ([atLine, atColumn]) => atLine < line || (atLine === line && atColumn < column));
  return createHash('sha256').update(text).update(JSON.stringify([starts.map(([line]) => rank.get(line)), ends.map(startedBefore)])).digest('hex');
}

/**
 * What the constraints in `head` — a declaration's type parameters, arguments
 * and result — say of its type variables: `limited` names each one they
 * limit, and `read` gives a type written there with each of those
 * (`'T when 'T :> IShape`) read as limited so: not any type can stand for one.
 */
function constraintsIn(head: readonly SyntaxNode[], source: string): { limited: string[]; read: (type: WrittenType) => WrittenType } {
  const constraints = head.flatMap((n) => n.descendantsOfType(['constraint', 'constrained_type'])).flatMap((c) => (c ? [c] : []));
  if (constraints.length === 0) return { limited: [], read: (type) => type };
  const nameOf = (variable: SyntaxNode | null): string => {
    const name = variable ? codeChildren(variable)[0] : undefined;
    return name ? getNodeText(name, source) : '';
  };
  const mentioned = (node: SyntaxNode): string[] => node.descendantsOfType('type_argument').map(nameOf);
  interface Limit { atLeast: WrittenType[]; has: string[]; kinds: TypeKind[]; whole: boolean }
  const limits = new Map<string, Limit>();
  const limitOf = (name: string): Limit => {
    let limit = limits.get(name);
    if (!limit) limits.set(name, (limit = { atLeast: [], has: [], kinds: [], whole: true }));
    return limit;
  };
  /** What `'T: struct`, `'T: not struct` and `'T: null` say the type is to be; null for a constraint that says another thing. */
  const kindOf = (constraint: SyntaxNode): TypeKind | null => {
    const words = constraint.children.flatMap((c) => (c && !c.isNamed ? [c.type] : []));
    if (words.includes('struct')) return words.includes('not') ? 'reference' : 'struct';
    return words.includes('null') ? 'nullable' : null;
  };
  for (const constraint of constraints) {
    const [subject, said] = codeChildren(constraint);
    const name = subject?.type === 'type_argument' ? nameOf(subject) : null;
    // A variable in what is said of another (`'R` of `^A: (member Get: unit -> 'R)`), or in its own limit, is limited by more than is read.
    const inSaid = said ? mentioned(said) : [];
    for (const other of mentioned(constraint)) if (other !== name || inSaid.includes(other)) limitOf(other).whole = false;
    if (name === null) continue;
    const limit = limitOf(name);
    const least = said && hasKeyword(constraint, ':>') ? writtenType(said, source) : null;
    const member = said?.type === 'trait_member_constraint' ? said.namedChildren.find((c) => c?.type === 'identifier') : undefined;
    const kind = kindOf(constraint);
    if (least && least.kind !== 'unread') limit.atLeast.push(least);
    else if (member) limit.has.push(getNodeText(member, source));
    else if (kind) limit.kinds.push(kind);
    else limit.whole = false;
  }
  const reading = new Set<string>();
  const limitedBy = (name: string, written: WrittenType): WrittenType => {
    const limit = limits.get(name);
    if (!limit) return written;
    // One limited by itself (`'T :> IComparable<'T>`) is read once.
    if (reading.has(name)) return { kind: 'limited', variable: name, atLeast: [], has: [], kinds: [], whole: false };
    reading.add(name);
    const atLeast = limit.atLeast.map(read);
    reading.delete(name);
    return { kind: 'limited', variable: name, atLeast, has: limit.has, kinds: limit.kinds, whole: limit.whole };
  };
  const read = (type: WrittenType): WrittenType => {
    switch (type.kind) {
      case 'variable': return limitedBy(type.name, type);
      case 'limited': return type.variable === undefined ? { ...type, atLeast: type.atLeast.map(read) } : limitedBy(type.variable, type);
      case 'name': return type.arguments ? { ...type, arguments: type.arguments.map(read) } : type;
      case 'array': return { ...type, of: read(type.of) };
      case 'tuple': return { ...type, items: type.items.map(read) };
      case 'function': return { ...type, from: read(type.from), to: read(type.to) };
      case 'record': return { ...type, fields: type.fields.map((field) => ({ ...field, type: read(field.type) })) };
      case 'measure': return { ...type, units: type.units.map((unit) => ({ ...unit, unit: read(unit.unit) })) };
      case 'inferred':
      case 'unread': return type;
    }
  };
  return { limited: [...limits.keys()], read };
}

/** Declare what a head writes (`declareHead`), and refer to the types and the cases it is written with. */
function declareAsWritten(reading: Reading, declaration: Declaration, written: Said): Node | null {
  const node = declareHead(reading, declaration);
  if (node) addUses(reading, node.id, written.uses);
  return node;
}

/** `declareAsWritten` of a declaration that has no body. */
function declareAlone(reading: Reading, declaration: Declaration): Node | null {
  const { typeParameters = [], constraints = [], taken = [], gives, scope } = declaration;
  return declareAsWritten(reading, declaration, readHead([...typeParameters, ...taken, ...(gives ? [gives] : []), ...constraints], reading.text, scope));
}

/** Record `uses` as the code of the symbol `ownerId`. */
function addUses(reading: Reading, ownerId: string, uses: readonly Use[]): void {
  const { bodyAt } = reading;
  const placed = (inClosure: boolean): SitePlace => ({ holder: holderOf({ ...reading, inClosure }, ownerId), ...(bodyAt ? { bodyAt } : {}) });
  const [place, inClosure] = [placed(reading.inClosure), placed(true)];
  for (const use of uses) addReference(reading, ownerId, use, use.inClosure ? inClosure : place);
}

const holderOf = ({ type, inClosure }: Reading, declaration: string): Holder => ({ declaration, ...(type !== null ? { type } : {}), ...(type !== null && inClosure ? { inClosure } : {}) });

/** The type variables a declaration lists as `listed` or limits in its head, each as `read` gives it. */
function typeVariablesOf(listed: readonly string[], { limited, read }: ReturnType<typeof constraintsIn>): TypeVariable[] {
  const names = [...new Set([...listed, ...limited])].filter((name) => name !== '');
  return names.map((name) => read({ kind: 'variable', name })).filter((v): v is TypeVariable => v.kind === 'limited' || v.kind === 'variable');
}

/** The names type parameters are listed with, without the mark before each: `T` of `'T`. */
function typeParameterNames(listed: readonly SyntaxNode[], source: string): string[] {
  return listed.map((c) => {
    const variable = c.type === 'type_argument' ? c : c.descendantsOfType('type_argument')[0];
    const name = variable ? codeChildren(variable)[0] : undefined;
    return name ? getNodeText(name, source) : '';
  });
}

/** A declaration as its head writes it. */
interface Declaration extends Partial<Omit<Head, 'takes' | 'body'>> {
  kind: NodeKind;
  name: string;
  /** What it spans. */
  at: SyntaxNode;
  /** What it ends with, where that is not where `at` ends. */
  last?: SyntaxNode;
  /** What marks it beside its attributes: `static`, `let`, `extension`. */
  marks?: readonly string[];
  signature?: string;
  /** What it takes in its first argument group, for one a call chooses by it. */
  parameters?: FsharpParameter[];
  argumentGroups?: number;
  /** Where its arguments are written. */
  taken?: readonly SyntaxNode[];
  /** What is known where it is written. */
  scope: Scope;
  implementsInterface?: boolean;
  /** What else its node holds. */
  more?: Partial<Node>;
}

/** Declare what a head writes, whatever form it is written in: its node, what `fsharp.db` keeps of it, and its attributes. */
function declareHead(reading: Reading, declaration: Declaration): Node | null {
  const { source } = reading.ctx;
  const { kind, name, at, last = at, marks = [], attributes = [], access, signature, typeParameters = [], constraints = [], parameters, argumentGroups = 0, taken = [], gives, implementsInterface, scope, more } = declaration;
  const decorators = [...marks, ...attributesOf(attributes, source).map(decoratorOf)];
  // What an abbreviation stands for is not held or given by it.
  const held = gives && kind !== 'type_alias' ? typePath(gives, source) : null;
  const node = declare(reading, kind, name, at, {
    ...(signature ? { signature } : {}),
    ...(held !== null ? { returnType: withoutTypeArguments(held) } : {}),
    isExported: access !== 'private',
    ...(access ? { visibility: access } : {}),
    ...(marks.includes('static') ? { isStatic: true } : {}),
    ...(decorators.length > 0 ? { decorators } : {}),
    ...endOfCode(last),
    ...more,
  });
  if (!node) return null;
  const limits = constraintsIn([...typeParameters, ...taken, ...(gives ? [gives] : []), ...constraints], source);
  const listed = typeParameters.some((list) => list.hasError) ? null : typeParameters.flatMap(declaredTypeParameters);
  const names = typeParameterNames(listed ?? [], source);
  const variables = listed ? typeVariablesOf(names, limits) : [];
  const result = gives ? writtenType(gives, source) : null;
  // A type lists every type parameter it has; another declaration that lists none can have some F# infers.
  const counted = listed && typeParameters.length > 0
    ? { names, compiled: listed.filter((c) => !hasAttribute(attributesOf(attributesIn(c), source), 'Measure')).length }
    : null;
  const says: DeclarationFacts = {
    ...(parameters ? { parameters: parameters.map((p) => (p.type ? { ...p, type: limits.read(p.type) } : p)) } : {}),
    ...(argumentGroups > 0 ? { argumentGroups } : {}),
    ...(counted ? { typeParameters: counted } : {}),
    ...(variables.length > 0 ? { typeVariables: variables } : {}),
    ...(result ? { result } : {}),
    ...(implementsInterface ? { implementsInterface: true as const } : {}),
  };
  if (Object.keys(says).length > 0) reading.facts.declarations.push([node.id, says]);
  // An attribute of a parameter is of the declaration that takes it.
  for (const list of [...attributes, ...taken.flatMap((c) => c.descendantsOfType('attributes'))]) visitAttributes(reading, list, node.id, scope);
  return node;
}

/** The name the rest of codegraph reads a reference by: its path as written, a record's first label. */
function referenceName(site: FsharpSite): string {
  if (site.position === 'record') {
    const first = site.labels?.[0] ?? [];
    return first[first.length - 1] ?? '';
  }
  return site.path.join('.');
}

/** The node's text on one line: a signature or a name never carries the source's line breaks. */
function txt(node: SyntaxNode, source: string): string {
  return getNodeText(node, source).trim().replace(/\s+/g, ' ');
}

const attributesIn = (node: SyntaxNode): SyntaxNode[] => node.namedChildren.filter((c) => c.type === 'attributes');

/** The first part of `node` of the type `type`. */
const childOf = (node: SyntaxNode, type: string): SyntaxNode | null => node.namedChildren.find((c) => c.type === type) ?? null;

/** The modifier keywords `keywordsOf` reports, in the order it reports them. */
const MODIFIER_KEYWORDS = ['rec', 'inline', 'mutable', 'static', 'abstract', 'override', 'default'] as const;

/** The modifier keywords (`static`, `rec`, `override`, ...) written as tokens of `nodes`. */
function keywordsOf(...nodes: SyntaxNode[]): string[] {
  return MODIFIER_KEYWORDS.filter((kw) => nodes.some((n) => hasKeyword(n, kw)));
}

/** The parameters one argument group declares, as the tree writes them: `()` none, `(x: int, ?b: string)` two, `x` one. */
function parametersOf(group: SyntaxNode, source: string): FsharpParameter[] {
  if (isUnit(group)) return [];
  const inner = group.type === 'paren_pattern' ? codeChildren(group)[0] : group;
  if (!inner) return [];
  return (inner.type === 'repeat_pattern' ? codeChildren(inner) : [inner]).map((item) => parameterOf(item, source));
}

const INFERRED: WrittenType = { kind: 'inferred' };

/**
 * The type the pattern of a parameter writes, each part it writes no type for left to F#: `x: int` an `int`,
 * `(a: int, b)` a tuple of an `int` and such a part.
 */
function patternType(pattern: SyntaxNode, source: string): WrittenType {
  const parts = patternParts(pattern);
  switch (pattern.type) {
    case 'typed_pattern':
      return (parts[1] ? writtenType(parts[1], source) : null) ?? INFERRED;
    case 'attribute_pattern':
    case 'paren_pattern': {
      const [inner] = parts;
      if (!inner) return INFERRED;
      return inner.type === 'repeat_pattern' ? { kind: 'tuple', items: codeChildren(inner).map((item) => patternType(item, source)) } : patternType(inner, source);
    }
    case 'identifier_pattern': {
      const [head, group, ...more] = parts;
      const tuple = head && group && more.length === 0 && isStructKeyword(head, source) ? patternType(group, source) : null;
      return tuple?.kind === 'tuple' && tuple.struct === undefined ? { ...tuple, struct: true } : INFERRED;
    }
    default:
      return INFERRED;
  }
}

/** Whether `type` writes anything: a pattern of names alone writes no type. */
function writesType(type: WrittenType): boolean {
  return type.kind === 'tuple' ? type.items.some(writesType) : type.kind !== 'inferred';
}

/** How a call may give a parameter with the attributes `attributes`, `asOption` where it is written `?name`: it may leave it out, or pass any number of values. */
function passing(attributes: readonly Attribute[], asOption: boolean): Omit<FsharpParameter, 'name' | 'type'> {
  return {
    optional: asOption || hasAttribute(attributes, 'Optional'),
    ...(asOption ? { asOption: true as const } : {}),
    paramArray: hasAttribute(attributes, 'ParamArray'),
    ...(hasAttribute(attributes, 'Out') ? { out: true as const } : {}),
    ...(hasAttribute(attributes, 'ProjectionParameter') ? { projected: true as const } : {}),
    ...(hasAttribute(attributes, 'ReflectedDefinition') ? { quoted: true as const } : {}),
  };
}

/** One declared parameter. */
function parameterOf(node: SyntaxNode, source: string): FsharpParameter {
  const [written = node] = node.type === 'attribute_pattern' ? patternParts(node) : [node];
  const [pattern = written] = written.type === 'typed_pattern' ? patternParts(written) : [written];
  const type = patternType(written, source);
  const asOption = pattern.type === 'optional_pattern';
  const [named] = asOption ? patternParts(pattern) : [pattern];
  // A name written with more after it is no parameter's name: `struct (a, b)`, `Some x`.
  const [name, ...more] = named?.type === 'identifier_pattern' ? patternParts(named) : [named];
  const path = name && more.length === 0 ? pathOf(name, source) : null;
  return {
    ...(path && path.segments.length === 1 ? { name: path.segments[0]! } : {}),
    ...(writesType(type) ? { type } : {}),
    ...passing(attributesOf(attributesIn(node), source), asOption),
  };
}

/** The parameters one argument group of a member's signature declares: `unit` none, `int * ?key: string` two. */
function signatureParameters(group: SyntaxNode, source: string): FsharpParameter[] {
  const parameters = codeChildren(group).filter((c) => c.type === 'argument_spec').map((spec): FsharpParameter => {
    const named = childOf(spec, 'argument_name_spec');
    const name = named?.childForFieldName('name');
    return { ...(name ? { name: txt(name, source) } : {}), ...typeIn(spec, source), ...passing(attributesOf(attributesIn(spec), source), named !== null && hasKeyword(named, '?')) };
  });
  const [only] = parameters;
  return parameters.length === 1 && only!.name === undefined && only!.type?.kind === 'name' && only!.type.name === 'unit' ? [] : parameters;
}

/** The type written in `node`, if any. */
function typeIn(node: SyntaxNode, source: string): { type?: WrittenType } {
  const written = node.namedChildren.find(isTypeNode);
  const type = written ? writtenType(written, source) : null;
  return type ? { type } : {};
}

/** A union case's fields, as parameters of the case: `Tag of string`, `Pair of x: int * y: string`. */
const caseFields = (fields: SyntaxNode, source: string): FsharpParameter[] =>
  fields.namedChildren.filter((c) => c.type === 'union_type_field').map((field) => {
    const name = childOf(field, 'identifier');
    return { ...(name ? { name: getNodeText(name, source) } : {}), ...typeIn(field, source), ...passing([], false) };
  });

/** What a union case or an exception takes, by its `fields`. */
const carried = (fields: SyntaxNode, source: string): Partial<Declaration> =>
  ({ taken: [fields], parameters: caseFields(fields, source), argumentGroups: 1, signature: txt(fields, source).slice(0, 100) });

/** Declare the fields a union case or an exception names (`Pair of x: int * y: string`): a pattern and a construction write them by name. */
function declareCaseFields(reading: Reading, holderId: string, fields: SyntaxNode, scope: Scope): void {
  const { source } = reading.ctx;
  inSymbol(reading, holderId, () => {
    for (const field of fields.namedChildren) {
      const name = field.type === 'union_type_field' ? childOf(field, 'identifier') : null;
      if (!name) continue;
      const gives = field.namedChildren.find(isTypeNode);
      // The types it is written with are the case's to refer to.
      declareHead(reading, { kind: 'field', name: getNodeText(name, source), at: field, scope, gives, signature: gives && txt(gives, source) });
    }
  });
}

/** One attribute: its name as written, and the string literals and name paths it is given, in order. */
interface Attribute {
  name: string;
  given: string[];
}

/** The attributes `lists` write: `[<Struct; CompiledName("Apply")>]` two. */
function attributesOf(lists: readonly SyntaxNode[], source: string): Attribute[] {
  return lists.flatMap((list) => list.namedChildren).filter((c) => c.type === 'attribute').flatMap((attribute) => {
    const [type, ...given] = attribute.namedChildren;
    const written = type ? typePath(type, source) : null;
    return written === null ? [] : [{ name: withoutTypeArguments(written), given: given.flatMap((one) => attributeArguments(one, source)) }];
  });
}

/** The attribute as the decorator of a node: `Struct`, `CompiledName(["Apply"])`. */
const decoratorOf = ({ name, given }: Attribute): string => (given.length > 0 ? `${name}(${JSON.stringify(given)})` : name);

/** Whether `attributes` have the one named `name`, written with or without its `Attribute` suffix. */
function hasAttribute(attributes: readonly Attribute[], name: string): boolean {
  return attributes.some((attribute) => {
    const simple = attribute.name.slice(attribute.name.lastIndexOf('.') + 1);
    return simple === name || simple === `${name}Attribute`;
  });
}

/** What the string literal `node` writes between its quotes. */
function inQuotes(node: SyntaxNode, source: string): string {
  const quotes = node.children.filter((c) => !c.isNamed);
  return quotes.length < 2 ? '' : source.slice(quotes[0]!.endIndex, quotes[quotes.length - 1]!.startIndex);
}

/** The string literals and name paths an attribute is given, in order. */
function attributeArguments(node: SyntaxNode, source: string): string[] {
  if (node.type === 'string') return [inQuotes(node, source)];
  const path = pathOf(node, source);
  if (path) return [path.segments.join('.')];
  return node.namedChildren.flatMap((c) => attributeArguments(c, source));
}

/** Refer to the base type or the interface `type`. */
function addBase(reading: Reading, ownerId: string, type: SyntaxNode, kind: 'extends' | 'implements'): void {
  const { source } = reading.ctx;
  const named = typeReference(type, source);
  const written = writtenType(type, source);
  if (named) addUses(reading, ownerId, [{ at: named.at, kind, site: referenceOf(named, 'type', written ? { baseType: written } : {}) }]);
}

/** Record the reference `site` makes, written at `at` in `place`, and keep what the tree shows there. */
function addReference(reading: Reading, ownerId: string, { at, kind, site }: Use, place: SitePlace): void {
  const name = referenceName(site);
  const { line, column } = placeOf(at);
  reading.facts.sites.push({ key: { line, column, kind, name }, site, place });
  refer(reading, { fromNodeId: ownerId, referenceName: name, referenceKind: kind, line, column });
}

/** Record what the code of the symbol `ownerId` says. */
function addSaid(reading: Reading, ownerId: string, { uses, objects }: Said): void {
  addUses(reading, ownerId, uses);
  for (const object of objects) declareObject(reading, object);
}

/** Record what each of `runs` says, as the code of the symbol `id`. */
function addRuns(reading: Reading, id: string, runs: readonly Said[]): void {
  inSymbol(reading, id, () => {
    for (const said of runs) addSaid(reading, id, said);
  });
}

/** Keep `bodies` as the code of the symbol `id`; what reads them on is inside the first. */
function keepBodies(reading: Reading, id: string, bodies: Read<unknown>['bodies']): Reading {
  if (reading.isUnderstood) reading.facts.bodies.push(...bodies.map((body) => ({ ...body, holder: holderOf(reading, id) })));
  const [first] = bodies;
  return first && reading.isUnderstood ? { ...reading, bodyAt: first.start } : reading;
}

/**
 * `{ new IGreeter with member _.Greet n = … }` and `{ new Base(1) with override
 * … }`: an anonymous class, `<IGreeter$anon@line>` as Java's and Kotlin's are,
 * implementing the interface (or, with constructor arguments, extending the
 * class), with its members and any further `interface … with` of its own. The
 * code around it builds one, as `new T() { … }` does.
 */
function declareObject(reading: Reading, { node, type, named, inherits, elements, scope }: ObjectCode): void {
  const name = named.path[named.path.length - 1]!;
  const anon = declare(reading, 'class', `<${name}$anon@${node.startPosition.row + 1}>`, node, {});
  if (!anon) return;
  const inside = { ...reading, type: anon.id, inClosure: false };
  addBase(inside, anon.id, type, inherits ? 'extends' : 'implements');
  inSymbol(reading, anon.id, () => declareElements(inside, elements, scope, anon.id));
}

/** Reference what `named` of the `open` or the module abbreviation `at` names. */
function referToOpened(reading: Reading, named: SyntaxNode, at: SyntaxNode, position: 'scope' | 'type'): void {
  const path = pathOf(named, reading.ctx.source);
  if (path) addUses(reading, topScopeId(reading.ctx), [{ at, kind: 'imports', site: { path: path.segments, position } }]);
}

/** `declare` what the symbol `id` holds. */
function inSymbol({ ctx }: Reading, id: string, declare: () => void): void {
  ctx.pushScope(id);
  declare();
  ctx.popScope();
}

function topScopeId(ctx: ExtractorContext): string {
  return ctx.nodeStack.length > 0 ? (ctx.nodeStack[ctx.nodeStack.length - 1] ?? '') : '';
}

/** The constants the attributes `list` are given, `[<Obsolete(Message)>]`, as references of the symbol `id` they are written on. */
function visitAttributes(reading: Reading, list: SyntaxNode, id: string, scope: Scope): void {
  for (const attribute of list.namedChildren) {
    const type = attribute.namedChildren.find(isTypeNode);
    const named = type ? typeReference(type, reading.ctx.source) : null;
    if (named) addUses(reading, id, [{ at: named.at, kind: 'decorates', site: referenceOf(named, 'attribute') }]);
    for (const given of attribute.namedChildren) {
      if (isTypeNode(given)) continue;
      const { code, bodies } = readAttribute(given, type, reading.text, scope);
      addRuns(keepBodies(reading, id, bodies), id, [code]);
    }
  }
}

/** Declare the elements of the type or the object expression `typeId`, whose scope the caller is in. */
function declareElements(reading: Reading, elements: readonly ElementCode[], scope: Scope, typeId: string): void {
  const members = elements.flatMap((element) => (element.is === 'members' || element.is === 'implements' ? element.members.map(({ code }) => code) : []));
  const place: InType = { scope, virtual: virtualMembersOf(members, reading.ctx.source) };
  for (const element of elements) {
    switch (element.is) {
      case 'members':
        for (const member of element.members) declareMember(reading, member, place);
        break;
      case 'implements':
        // `interface I with member ...`: the type implements I, and the members are declared in the type.
        if (element.type) addBase(reading, typeId, element.type, 'implements');
        addUses(reading, typeId, element.typeArguments.uses);
        for (const member of element.members) declareMember(reading, member, place, true);
        break;
      case 'inherits':
        if (element.base) addBase(reading, typeId, element.base, 'extends');
        addSaid(keepBodies(reading, typeId, element.said.bodies), typeId, element.said.code);
        break;
      case 'let':
        // A `let` in a class is private to it: a method or a field.
        declareLet(reading, element.defn, element.bound, element.attributes, scope, CLASS_LET);
        break;
      case 'runs':
        addSaid(keepBodies(reading, typeId, element.said.bodies), typeId, element.said.code);
    }
  }
}

/** Where a member is declared: what is known there, and what the virtual members beside it say of each other. */
interface InType {
  scope: Scope;
  virtual: VirtualMembers;
}

/** Declare the member `member`, in the type whose scope the caller is in. */
function declareMember(reading: Reading, { code: { node, head, written, runs, bound }, bodies }: Read<MemberCode>, { scope, virtual }: InType, implementsInterface = false): void {
  const { source } = reading.ctx;
  const marks = keywordsOf(node);
  switch (head.is) {
    case 'let':
      // `static let`: a `let` of the type itself, private to it like the instance's.
      if (bound) declareLet(reading, head.defn, { code: bound, bodies }, attributesIn(node), scope, CLASS_LET);
      return;
    case 'constructor': {
      const { parts } = head;
      const taken = parts ? [parts.pattern] : [];
      const constructor = declareAsWritten(reading, {
        ...head, scope, kind: 'method', name: 'new', at: node, taken, parameters: taken.flatMap((group) => parametersOf(group, source)),
        signature: parts ? txt(parts.pattern, source).slice(0, 100) : '()',
      }, written);
      if (constructor) addRuns(keepBodies(reading, constructor.id, bodies), constructor.id, runs);
      return;
    }
    case 'field':
    case 'held': {
      const { gives } = head;
      const held = declareAsWritten(reading, { ...head, scope, kind: head.is === 'field' ? 'field' : 'property', name: txt(head.name, source), at: node, marks, signature: gives && txt(gives, source) }, written);
      if (held) addRuns(keepBodies(reading, held.id, bodies), held.id, runs);
      return;
    }
    case 'abstract': {
      const name = nameWritten(head.name, source);
      // `abstract M` with a `default M` beside it is one virtual member, which the `default` declares.
      if (virtual.declaredByDefault.has(node.id)) return;
      const [first] = head.takes;
      declareAsWritten(reading, {
        ...head, scope, kind: first ? 'method' : 'property', name, at: node, taken: head.takes, argumentGroups: head.takes.length,
        ...(first ? { parameters: signatureParameters(first, source) } : {}),
        signature: signatureOf(head.takes.map((spec) => `(${txt(spec, source)})`), head.gives, source),
        more: { isAbstract: true },
      }, written);
      return;
    }
    case 'member': {
      const { takes, accessors } = head;
      // `member x.Item with get (i: int) : T = …`: the property is what its getter gives, for the index the getter
      // takes. Indexers of one name are told apart as methods are: by what each takes.
      const getter = accessors.find((accessor) => accessor.is === 'get');
      const isMethod = accessors.length === 0 && takes.length > 0;
      const [group] = groupsOf(getter ?? head);
      const parameters = group ? parametersOf(group, source) : [];
      const isChosen = isMethod || parameters.length > 0;
      const named = marks.includes('default') ? (virtual.implemented.get(node.id) ?? parameters) : parameters;
      const member = declareAsWritten(reading, {
        ...head, scope, kind: isMethod ? 'method' : 'property', name: nameWritten(head.name, source), at: node, marks, implementsInterface,
        gives: getter ? getter.gives : head.gives,
        ...(isChosen ? { parameters: named, argumentGroups: isMethod ? takes.length : 1 } : {}),
        taken: [...takes, ...accessors.flatMap((accessor) => accessor.takes)],
        signature: signatureOf(takes.map((taken) => txt(taken, source)), head.gives, source),
      }, written);
      if (member) addRuns(keepBodies(reading, member.id, bodies), member.id, runs);
    }
  }
}

/** How a function or a member shows what it takes and gives: `(a: int) (b: int) : string`. */
function signatureOf(takes: readonly string[], gives: SyntaxNode | undefined, source: string): string | undefined {
  const given = gives && txt(gives, source);
  if (takes.length === 0) return given;
  return given === undefined ? takes.join(' ') : `${takes.join(' ')} : ${given}`;
}

/** What the `default` members of a type say of its `abstract` ones, by the nodes of both. */
interface VirtualMembers {
  /** The `abstract` members a `default` implements: each of several of one name where the types tell which. */
  declaredByDefault: Set<number>;
  /** What a `default` member takes, each parameter with the name the `abstract` it implements gives it, where that is told. */
  implemented: Map<number, FsharpParameter[]>;
}

function virtualMembersOf(members: readonly MemberCode[], source: string): VirtualMembers {
  interface Taking { id: number; parameters: FsharpParameter[] }
  const byName = new Map<string, { abstracts: Taking[]; defaults: Taking[] }>();
  for (const { node: member, head } of members) {
    if (!(head.is === 'abstract' || (head.is === 'member' && hasKeyword(member, 'default')))) continue;
    const name = nameWritten(head.name, source);
    const named = byName.get(name) ?? { abstracts: [], defaults: [] };
    byName.set(name, named);
    const [group] = groupsOf(head);
    if (head.is === 'abstract') named.abstracts.push({ id: member.id, parameters: group ? signatureParameters(group, source) : [] });
    else named.defaults.push({ id: member.id, parameters: group ? parametersOf(group, source) : [] });
  }
  const virtual: VirtualMembers = { declaredByDefault: new Set(), implemented: new Map() };
  for (const { abstracts, defaults } of byName.values()) {
    for (const { id, parameters } of defaults) {
      const [implemented, ...others] = abstracts.filter((a) => mayImplement(parameters, a.parameters));
      if (!implemented || others.length > 0) continue;
      virtual.declaredByDefault.add(implemented.id);
      virtual.implemented.set(id, parameters.map((p, i) => ({ ...p, namedBy: implemented.parameters[i]!.name ?? null })));
    }
    // One `default` for each `abstract`: they are the same members, whichever is which.
    if (defaults.length >= abstracts.length) for (const { id } of abstracts) virtual.declaredByDefault.add(id);
  }
  return virtual;
}

/** Whether a member that takes `taken` can be what implements an `abstract` one of the signature `signature`. */
function mayImplement(taken: FsharpParameter[], signature: FsharpParameter[]): boolean {
  return taken.length === signature.length && taken.every((p, i) => !p.type || JSON.stringify(p.type) === JSON.stringify(signature[i]!.type));
}

/** What a type is by the form of its definition; a class or a value type in any other. */
const TYPE_KINDS: Readonly<Record<string, NodeKind>> = { union_type_defn: 'union', enum_type_defn: 'enum', type_abbrev_defn: 'type_alias', interface_type_defn: 'interface' };

/** What marks a type by the form of its definition. A delegate is a sealed class to .NET, and `type System.String with …` extends a type declared elsewhere. */
const TYPE_MARKS: Readonly<Record<string, string>> = { type_extension: 'extension', delegate_type_defn: 'delegate', record_type_defn: 'record' };

/**
 * Whether F# takes a definition that says no kind for an interface: all it holds is abstract members and
 * interfaces it inherits, whose constructor is given nothing (F# language specification, "Type Kind Inference").
 */
const holdsAnInterface = (elements: readonly ElementCode[]): boolean =>
  elements.length > 0 && elements.every((element) => (element.is === 'members' && element.members.every(({ code }) => code.head.is === 'abstract')) || (element.is === 'inherits' && !element.isGiven));

/**
 * One type definition. `positionNode` is the node the symbol is anchored to:
 * the whole `type_definition` for the first definition, the definition itself
 * for the `and` ones that follow it. `attributes` are those written before it.
 */
function handleTypeDefn(reading: Reading, positionNode: SyntaxNode, defnNode: SyntaxNode, attributes: readonly SyntaxNode[], joined: boolean): void {
  const { source } = reading.ctx;
  const scope = new Scope();
  const head = childOf(defnNode, 'type_name');
  const nameNode = head && (fieldOf(head, 'type_name') ?? head.namedChild(0));
  const name = nameNode ? txt(nameNode, source) : '';
  if (!head || !name) return;

  const body = readBody(defnNode, reading.text, scope);
  const constrArgs = childOf(defnNode, 'primary_constr_args');
  const marked = attributesOf(attributes, source);
  const says = (kind: string): boolean => hasAttribute(marked, kind) || (defnNode.type === 'anon_type_defn' && hasKeyword(defnNode, kind.toLowerCase()));
  const isInterface = says('Interface') ||
    (defnNode.type === 'anon_type_defn' && !constrArgs && !says('Class') && !says('Struct') && !says('AbstractClass') && holdsAnInterface(body.elements));
  const one = loneCaseName(defnNode, name, source);
  const abbreviated = defnNode.type === 'type_abbrev_defn' ? defnNode.namedChildren.find(isTypeNode) : undefined;
  const mark = TYPE_MARKS[defnNode.type];
  // What the type's own constructor takes: `type Repo(path: string, ?depth)`.
  const constructed = constrArgs ? codeChildren(constrArgs).find((c) => c.type !== 'class_as_reference' && c.type !== 'attributes' && c.type !== 'access_modifier') : undefined;
  const type = declareAlone(reading, {
    kind: one ? 'type_alias' : isInterface ? 'interface' : (TYPE_KINDS[defnNode.type] ?? (says('Struct') ? 'struct' : 'class')),
    name, at: positionNode, scope, attributes, ...accessOf(head, source), typeParameters: [head],
    marks: [...(mark ? [mark] : []), ...(joined ? ['and'] : [])],
    ...(constrArgs ? { taken: [constrArgs], signature: txt(constrArgs, source), parameters: constructed ? parametersOf(constructed, source) : [] } : {}),
    gives: abbreviated ?? one ?? undefined,
    // The first type of an `and` chain is positioned by the whole chain but ends with its own definition.
    last: defnNode,
  });
  if (!type) return;
  // `type A = B` names the type `B` where one is in scope: the reference finds it, or nothing.
  const named = one && typeReference(one, source);
  if (named) addUses(reading, type.id, [{ at: named.at, kind: 'references', site: referenceOf(named, 'type') }]);
  inSymbol(reading, type.id, () => {
    for (const part of defnNode.namedChildren.flatMap((list) => list.namedChildren)) declarePart(reading, part, scope, one ? type.id : null);
  });
  declareBody(reading, type.id, body);
}

/** Declare `part`, a case or a field of the type whose scope the caller is in; `lone` is that type where the case can be another type's name. */
function declarePart(reading: Reading, part: SyntaxNode, scope: Scope, lone: string | null): void {
  const { source } = reading.ctx;
  const isCase = part.type === 'union_type_case' || part.type === 'enum_type_case';
  const name = isCase || part.type === 'record_field' ? part.namedChildren.find(isName) : undefined;
  if (!name) return;
  const declaration = { name: txt(name, source), at: part, scope, attributes: attributesIn(part) };
  if (!isCase) {
    const gives = part.namedChildren.find(isTypeNode);
    declareAlone(reading, { ...declaration, kind: 'field', gives, signature: gives && txt(gives, source) });
    return;
  }
  // `Circle of float` carries fields (its signature is them); `Empty` carries none.
  const fields = childOf(part, 'union_type_fields');
  const member = declareAlone(reading, { ...declaration, kind: 'enum_member', ...(fields ? carried(fields, source) : {}) });
  if (member && lone !== null) reading.facts.loneCases.push({ type: lone, case: member });
  if (member && fields) declareCaseFields(reading, member.id, fields, scope);
}

/** The members and all else that the definition of a type or an exception is made of, and what is known in it. */
interface TypeBody {
  elements: ElementCode[];
  inType: Scope;
}

function readBody(defn: SyntaxNode, source: string, scope: Scope): TypeBody {
  const inType = scopeInType(defn, source, scope);
  // A single element sits directly under the definition.
  const elements = codeChildren(defn).flatMap((part) => (part.type === 'type_extension_elements' ? elementsIn(part, codeChildren(part)) : elementsIn(defn, [part])))
    .map(({ element, attributes }) => readElement(element, attributes, source, inType));
  return { elements, inType };
}

const declareBody = (reading: Reading, typeId: string, { elements, inType }: TypeBody): void =>
  inSymbol(reading, typeId, () => declareElements({ ...reading, type: typeId }, elements, inType, typeId));

/** What the definition of a type or an exception writes beside its elements. */
const NO_ELEMENTS: ReadonlySet<string> = new Set([
  'type_name', 'long_identifier', 'primary_constr_args', 'attributes', 'access_modifier', 'union_type_cases', 'enum_type_cases', 'record_fields', 'union_type_fields',
]);

/** What of `parts` are elements of the body of a type, with the attributes `holder` writes before them. */
const elementsIn = (holder: SyntaxNode, parts: readonly SyntaxNode[]): Array<{ element: SyntaxNode; attributes: SyntaxNode[] }> =>
  parts.filter((part) => !isTypeNode(part) && !NO_ELEMENTS.has(part.type)).map((element) => ({ element, attributes: attributesIn(holder) }));

/**
 * The name of `type A = B`, which the grammar reads as a union of one case.
 * F# reads another name of the type `B` where there is one, else that union:
 * the declarations in scope say which. `type A = A` is a union, whatever they are.
 */
function loneCaseName(defnNode: SyntaxNode, typeName: string, source: string): SyntaxNode | null {
  const cases = defnNode.type === 'union_type_defn' ? childOf(defnNode, 'union_type_cases') : null;
  if (!cases || cases.children.length !== 1 || childOf(defnNode, 'type_extension_elements')) return null;
  const parts = codeChildren(cases.child(0)!);
  return parts.length === 1 && isName(parts[0]!) && txt(parts[0]!, source) !== typeName ? parts[0]! : null;
}

/** What a `let` declares where it is written: a function or a value of a module, or what is private to a class. */
interface LetKinds {
  function: NodeKind;
  value: NodeKind;
  ofClass: boolean;
}

const MODULE_LET: LetKinds = { function: 'function', value: 'variable', ofClass: false };
const CLASS_LET: LetKinds = { function: 'method', value: 'field', ofClass: true };

/** Declare the bindings of the `let` `defn`, whose attributes before the `let` are those of its first. */
function declareLet(reading: Reading, defn: SyntaxNode, { code: { bindings }, bodies }: Read<LetCode>, attributes: readonly SyntaxNode[], scope: Scope, kinds: LetKinds): void {
  bindings.forEach((binding, i) => {
    const { head } = binding;
    const own = i === 0 ? { ...binding, head: { ...head, attributes: [...attributes, ...head.attributes] } } : binding;
    declareBinding(reading, i === 0 ? defn : null, own, bodies, scope, kinds);
  });
}

/** What of `said`, in the head of a binding that declares `names`, is of `name`: what is written beside it alone, or beside it and others. */
function saidBeside(name: SyntaxNode, names: readonly SyntaxNode[], { uses, objects }: Said): Said {
  const isOf = (at: SyntaxNode): boolean => {
    let around: SyntaxNode | null = at;
    while (around && !names.some((one) => holds(around!, one))) around = around.parent;
    return !around || holds(around, name);
  };
  return { uses: uses.filter(({ at }) => isOf(at)), objects: objects.filter(({ node }) => isOf(node)) };
}

/** What of `said`, in the value of a binding, is in the part of it that one name is given. */
function saidIn({ body, prefix }: NamePart, { uses, objects }: Said): Said {
  const isOf = (at: SyntaxNode): boolean => [body, prefix].some((written) => written && holds(written, at));
  return { uses: uses.filter(({ at }) => isOf(at)), objects: objects.filter(({ node }) => isOf(node)) };
}

/** Declare the names of the binding `head`, the first of the `let` `defn`, or one joined to it by `and` where that is null; `bodies` are of all of them. */
function declareBinding(reading: Reading, defn: SyntaxNode | null, { head, names, written, value }: BindingCode, bodies: Read<LetCode>['bodies'], scope: Scope, kinds: LetKinds): void {
  const { ctx } = reading;
  const { source } = ctx;
  const { left, declares, takes } = head;
  const [first] = bodies;
  const inBody = first && reading.isUnderstood ? { ...reading, bodyAt: first.start } : reading;
  // `let _ = run ()` declares nothing: what is around it runs the code.
  if (names.length === 0) {
    const around = topScopeId(ctx);
    addUses(reading, around, written.uses);
    if (defn) keepBodies(reading, around, bodies);
    if (value) addRuns(inBody, around, [value]);
  }
  names.forEach((name, i) => {
    const part = partOf(name, head, source);
    const { gives, prefix, body } = part;
    // `let f = fun x -> …` and `let f = function | …` are functions too.
    const lambda = body?.type === 'fun_expression' || body?.type === 'function_expression' ? body : null;
    const isFunction = takes.length > 0 || lambda !== null;
    const lambdaTakes = lambda?.namedChildren.filter((c) => c.type === 'argument_patterns') ?? [];
    const lambdaGroups = lambda?.type === 'function_expression' ? 1 : groupsOf({ takes: lambdaTakes }).length;
    const shown = (groups: readonly SyntaxNode[]): string[] => (groups.length > 0 ? groups.map((c) => txt(c, source)) : ['()']);
    const isConstant = !isFunction && !kinds.ofClass && hasAttribute(attributesOf(head.attributes, source), 'Literal');
    const declared = declareAsWritten(reading, {
      ...head, scope, name: nameWritten(name, source),
      kind: isFunction ? kinds.function : isConstant ? 'constant' : kinds.value,
      // The first binding sits where its `let` does; the ones joined by `and` where their own name does.
      at: defn ?? left,
      // A class's `let` is always private to it, whatever is written, and marked: it, and not the type's members, is in
      // scope bare inside the type. `let rec` is the definition's, and a binding joined by `and` is in scope where its group starts then.
      ...(kinds.ofClass ? { access: 'private' as const } : {}),
      marks: [...(kinds.ofClass ? ['let'] : []), ...(defn ? keywordsOf(defn, left) : [...keywordsOf(left), 'and'])],
      signature: lambda && takes.length === 0 ? shown(lambdaTakes).join(' ') : isFunction ? signatureOf(shown(takes), gives, source) : body && `= ${[prefix, body].map((written) => (written ? txt(written, source) : '')).join('').slice(0, 100)}`,
      taken: takes, gives,
      argumentGroups: groupsOf(head).length + lambdaGroups,
      // The definition holds every binding `and` joins to the first, and each ends with its own body.
      last: head.body ?? head.gives ?? left,
    }, names.length === 1 ? written : saidBeside(name, names, written));
    if (!declared) return;
    // `let (|Even|Odd|) n = …` defines the cases `Even` and `Odd`, which a `match` uses by name.
    if ('name' in declares) inSymbol(reading, declared.id, () => {
      for (const made of activeCases(name, source)) declare(reading, 'enum_member', made, left, { isExported: !kinds.ofClass && head.access !== 'private' });
    });
    // A class's `let` function is a function value of the class, and no member of it.
    const inValue = { ...inBody, inClosure: reading.inClosure || (kinds.ofClass && isFunction) };
    if (defn && i === 0) keepBodies(inValue, declared.id, bodies);
    if (value) addRuns(inValue, declared.id, [names.length === 1 ? value : saidIn(part, value)]);
  });
}

/** What a scope is written with beside its parts. */
const BESIDE_PARTS: ReadonlySet<string> = new Set(['identifier', 'long_identifier', 'access_modifier', 'attributes', 'compiler_directive_decl', 'preproc_line', ...COMMENTS]);

/** Read `parts`, which the scope around them declares and runs. */
function readScope(reading: Reading, parts: readonly SyntaxNode[]): void {
  for (const part of parts) readPart(reading, part, []);
}

/** Read `node`, one part of a scope, with the attributes written before it: declare what it declares, or record what it says as the code that scope runs. */
function readPart(reading: Reading, node: SyntaxNode, attributes: readonly SyntaxNode[]): void {
  const { ctx } = reading;
  const { source } = ctx;
  switch (node.type) {
    case 'named_module':
    case 'module_defn':
    case 'module_abbrev':
    case 'namespace':
      declareModule(reading, node);
      return;
    case 'import_decl': {
      const opened = node.namedChildren.find(isName);
      const name = opened ? txt(opened, source) : '';
      if (!opened || !name) return;
      // `open` names a namespace or module wherever it is written; the
      // enclosing scope is not part of that name. `open type T` opens a type: its static members.
      const openType = hasKeyword(node, 'type');
      declare(reading, 'import', name, node, { qualifiedName: name, ...(openType ? { decorators: ['type'] } : {}) });
      referToOpened(reading, opened, node, openType ? 'type' : 'scope');
      return;
    }
    case 'fsi_directive_decl':
      if (hasKeyword(node, '#load')) declareLoaded(reading, node);
      return;
    case 'function_or_value_defn': {
      const scope = new Scope();
      declareLet(reading, node, readLet(node, reading.text, scope), attributes, scope, MODULE_LET);
      return;
    }
    case 'type_definition': {
      // `and` adds further definitions; each one's attributes stand before it: `[<Struct>] type [<NoEquality>] V = …`, `and [<Struct>] W = …`.
      let before: SyntaxNode[] = [];
      let seen = 0;
      for (const child of codeChildren(node)) {
        if (child.type === 'attributes') {
          before.push(child);
          continue;
        }
        handleTypeDefn(reading, seen === 0 ? node : child, child, before, seen > 0);
        before = [];
        seen++;
      }
      return;
    }
    case 'exception_definition':
      declareException(reading, node);
      return;
    case 'extern_binding': {
      const nameNode = fieldOf(node, 'name');
      const name = nameNode ? txt(nameNode, source) : '';
      if (name) declare(reading, 'function', name, node, { signature: txt(node, source).slice(0, 100), isExported: true });
      return;
    }
    case 'declaration_expression':
      if (fieldOf(node, 'in')) break;
      for (const part of codeChildren(node)) if (part.type !== 'attributes') readPart(reading, part, attributesIn(node));
      return;
    case 'ERROR':
      readScope({ ...reading, isUnderstood: false }, node.namedChildren);
      return;
  }
  if (!reading.isUnderstood || BESIDE_PARTS.has(node.type)) return;
  const scope = new Scope();
  for (const list of attributes) visitAttributes(reading, list, topScopeId(ctx), scope);
  const { code, bodies } = readRun(node, reading.text, scope);
  addSaid(keepBodies(reading, topScopeId(ctx), bodies), topScopeId(ctx), code);
}

/** Declare the module or the namespace `node`, or the other name `module A = X.Y` gives a module, whichever node the grammar reads that as. */
function declareModule(reading: Reading, node: SyntaxNode): void {
  const { source } = reading.ctx;
  const nameNode = node.namedChildren.find(isName);
  // `namespace global` names nothing: its declarations are visible everywhere.
  const name = nameNode ? txt(nameNode, source) : hasKeyword(node, 'global') ? 'global' : '';
  if (!name) return;
  const block = fieldOf(node, 'block');
  if (block && pathOf(block, source)) {
    // An import named `A` whose signature is the path it stands for (what the resolver's alias expansion reads).
    if (declare(reading, 'import', name, node, { signature: txt(block, source).slice(0, 100) })) referToOpened(reading, block, node, 'scope');
    return;
  }
  // `[<AutoOpen>] module M`, `module private M` and `module rec M`, whose contents all see each other: each changes who can reach what is in it.
  const declared = declareHead(reading, {
    kind: node.type === 'namespace' ? 'namespace' : 'module', name, at: node, scope: new Scope(), marks: hasKeyword(node, 'rec') ? ['rec'] : [], attributes: attributesIn(node), ...accessOf(node, source),
  });
  if (declared) inSymbol(reading, declared.id, () => readScope(reading, node.namedChildren));
}

/** `#load "a.fsx"` pulls in another file. */
function declareLoaded(reading: Reading, directive: SyntaxNode): void {
  for (const written of directive.namedChildren) {
    if (written.type !== 'string') continue;
    const path = inQuotes(written, reading.ctx.source);
    if (!path) continue;
    declare(reading, 'import', path, written, { qualifiedName: path });
    refer(reading, { fromNodeId: topScopeId(reading.ctx), referenceName: path, referenceKind: 'imports', ...placeOf(written) });
  }
}

/** `exception Broken of code: Code` is a named type: it carries fields as a union case does, and has no type parameters. */
function declareException(reading: Reading, node: SyntaxNode): void {
  const { source } = reading.ctx;
  const nameNode = fieldOf(node, 'exception_name');
  const name = nameNode ? txt(nameNode, source) : '';
  if (!nameNode || !name) return;
  const scope = new Scope();
  const fields = childOf(node, 'union_type_fields');
  const { signature: _shown, ...taken } = fields ? carried(fields, source) : { signature: undefined };
  const exception = declareAlone(reading, { kind: 'class', name, at: node, scope, marks: ['exception'], attributes: attributesIn(node), typeParameters: [nameNode], ...taken });
  if (!exception) return;
  if (fields) declareCaseFields(reading, exception.id, fields, scope);
  declareBody(reading, exception.id, readBody(node, reading.text, scope));
}

/** Read all of one tree of a file: the file it is, or what is left of one the grammar did not understand. */
const readFrom = (reading: Reading, root: SyntaxNode): void => readScope(reading, root.type === 'file' ? root.namedChildren : [root]);

/** Read the file `root` is the tree of, once for each side of an `#if` in it, and keep what the trees show. */
function readFile(ctx: ExtractorContext, root: SyntaxNode): void {
  const { source } = ctx;
  const { texts, conditionals } = laterReadingsOf(source);
  const facts = noFacts(conditionals);
  const made: Made | null = texts.length === 0 ? null : { nodes: new Map(), reached: new Map(), references: new Map(), written: new Map(), fresh: new Set(), names: new Map() };
  const around = { isUnderstood: true, type: null, inClosure: false, bodyAt: null };
  readFrom({ ctx, text: source, facts, made, ...around }, root);
  const parser = made ? getParser('fsharp') : null;
  for (const text of parser ? texts : []) {
    const tree = parseWithinBudget(parser!, text, indexParseBudgetMs(text.length));
    if (!tree || !made) continue;
    made.reached.clear();
    made.written.clear();
    made.fresh.clear();
    const shown = noFacts();
    try {
      readFrom({ ctx, text, facts: shown, made, ...around }, tree.rootNode);
    } finally {
      tree.delete();
    }
    addReading(facts, shown, made.fresh, ctx.nodeStack[0]!);
  }
  ctx.keepFsharpFacts(fileKept(facts, outlineOf(ctx.nodes, facts)));
}

export const fsharpExtractor: LanguageExtractor = {
  // A file with an `#if` is read once for each side of it: the grammar is given the first reading, and the rest are read with the file's facts.
  preParse: firstReadingOf,
  readAsWritten: true,
  functionTypes: [],
  classTypes: [],
  methodTypes: [],
  interfaceTypes: [],
  structTypes: [],
  enumTypes: [],
  typeAliasTypes: [],
  importTypes: [],
  callTypes: [],
  variableTypes: [],
  nameField: '',
  bodyField: '',
  paramsField: '',

  visitNode: (node, ctx) => {
    readFile(ctx, node);
    return true;
  },
};
