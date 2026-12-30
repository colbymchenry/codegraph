/**
 * The heads of F#'s bindings and members, each read whichever way the grammar gives it: what follows the name in
 * `let total (o: Order) (r: Rate) : Money = …` is the arguments of a function to it, or the fields of a pattern, and
 * the type a member gives stands beside its arguments, or around the last of them.
 */
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText } from '../tree-sitter-helpers';
import { codeChildren, constructorParts, fieldOf, hasKeyword, holds, isTypeNode, patternParts, tupleItems, type ConstructorParts, type TupleItem } from './fsharp-tree';

/** What a declaration writes before its body, and its body. */
export interface Head {
  attributes: readonly SyntaxNode[];
  access?: 'private' | 'internal';
  /** The lists of its type parameters: `<'T>`. */
  typeParameters: readonly SyntaxNode[];
  /** What it says of its type variables after all it takes and gives: `when 'T: comparison`. */
  constraints: readonly SyntaxNode[];
  /** What it takes, as the tree holds it: each node one argument group, or several of them. */
  takes: readonly SyntaxNode[];
  /** The type written for what it holds or gives. */
  gives?: SyntaxNode;
  body?: SyntaxNode;
}

/** What stands after the name and the arguments of a declaration, or of an accessor of one. */
function restOf(rest: readonly SyntaxNode[]): Pick<Head, 'constraints' | 'gives' | 'body'> {
  const constraints = ofType(rest, 'type_argument_constraints');
  return { constraints, gives: rest.find(isTypeNode), body: rest.find((c) => !isTypeNode(c) && !constraints.includes(c)) };
}

/** `let f x = …`, or one of the bindings `and` joins to it. */
export interface BindingHead extends Head {
  /** Its left-hand side, as the grammar gives it. */
  left: SyntaxNode;
  /** What it declares: a name, or each name of the pattern it takes a value apart by (`let x, y = …`). */
  declares: { name: SyntaxNode } | { pattern: SyntaxNode; struct?: true };
}

/** `with get (i: int) = …` */
export interface Accessor extends Head {
  is: 'get' | 'set';
  node: SyntaxNode;
}

/** A member of a type, by the form it is written in. */
export type MemberHead =
  /** `static let` */
  | { is: 'let'; defn: SyntaxNode }
  /** `new (x) = …` */
  | { is: 'constructor'; attributes: readonly SyntaxNode[]; access?: 'private' | 'internal'; defn: SyntaxNode; parts: ConstructorParts | null }
  /** `val x: int` */
  | (Head & { is: 'field'; name: SyntaxNode })
  /** `member val X = …` */
  | (Head & { is: 'held'; name: SyntaxNode })
  /** `abstract X: int` */
  | (Head & { is: 'abstract'; name: SyntaxNode })
  /** `member this.X = …` */
  | (Head & { is: 'member'; name: SyntaxNode; defn: SyntaxNode; self: SyntaxNode | null; accessors: readonly Accessor[] });

const ofType = (nodes: readonly SyntaxNode[], type: string): SyntaxNode[] => nodes.filter((c) => c.type === type);

/** The names a tree writes as one node. */
const NAMES: ReadonlySet<string> = new Set(['identifier', 'long_identifier', 'op_identifier', 'long_identifier_or_op']);

export function isName(node: SyntaxNode): boolean {
  return NAMES.has(node.type);
}

/** Whether `node` is the keyword of `struct (a, b)`, which the grammar reads as a name. */
export function isStructKeyword(node: SyntaxNode, source: string): boolean {
  return (node.type === 'identifier' || node.type === 'long_identifier_or_op') && getNodeText(node, source) === 'struct';
}

/** `private` / `internal` written on a declaration, if any. */
export function accessOf(node: SyntaxNode, source: string): { access?: 'private' | 'internal' } {
  const [modifier] = ofType(node.namedChildren, 'access_modifier');
  const text = modifier ? getNodeText(modifier, source) : '';
  return text === 'private' || text === 'internal' ? { access: text } : {};
}

/** The argument groups `takes` holds, a pattern each: a function's are together in one node. */
export function groupsOf({ takes }: Pick<Head, 'takes'>): SyntaxNode[] {
  return takes.flatMap((node) => (node.type === 'argument_patterns' ? patternParts(node) : [node]));
}

/**
 * The bindings of a `let`: `let rec f x = … and g y = …` is one definition to the grammar, which lists every
 * binding's left-hand side and body as siblings. The attributes before the `let` are beside the definition, not in it.
 */
export function bindingsOf(defn: SyntaxNode, source: string): BindingHead[] {
  const bindings: Array<{ left: SyntaxNode; rest: SyntaxNode[] }> = [];
  for (const c of codeChildren(defn)) {
    if (c.type === 'function_declaration_left' || c.type === 'value_declaration_left') bindings.push({ left: c, rest: [] });
    else if (c.type !== 'attributes' && c.type !== 'access_modifier') bindings[bindings.length - 1]?.rest.push(c);
  }
  return bindings.map(({ left, rest }) => {
    const holder = ofType(left.namedChildren, 'attribute_pattern')[0] ?? left;
    return {
      left,
      attributes: ofType(holder.namedChildren, 'attributes'),
      ...accessOf(left, source),
      ...accessOf(holder, source),
      typeParameters: ofType(left.namedChildren, 'type_arguments'),
      ...declaredBy(left, holder, source),
      ...restOf(rest),
    };
  });
}

/** What a binding declares and takes. */
function declaredBy(left: SyntaxNode, holder: SyntaxNode, source: string): Pick<BindingHead, 'declares' | 'takes'> {
  const parts = patternParts(holder).filter((c) => !BESIDE_NAME.has(c.type) && !isTypeNode(c));
  if (left.type === 'function_declaration_left') {
    const [name, ...takes] = parts;
    return name && isStructKeyword(name, source) ? { declares: { pattern: takes[0] ?? name, struct: true }, takes: [] } : { declares: { name: name ?? left }, takes };
  }
  const pattern = parts[0] ?? left;
  const [head, ...takes] = pattern.type === 'identifier_pattern' ? patternParts(pattern) : [];
  if (!head || (takes.length > 0 && isStructKeyword(head, source))) return { declares: { pattern }, takes: [] };
  return { declares: { name: head }, takes };
}

/** What a `let` says of one name it declares. */
export interface NamePart {
  /** The type written for the name. */
  gives?: SyntaxNode;
  /** The code whose value it is, or is taken out of. */
  body?: SyntaxNode;
  /** The prefix operator before that, where it is an item of a tuple. */
  prefix?: SyntaxNode;
}

/** The patterns that are what is inside them, of the whole value. */
const AROUND_WHOLE: ReadonlySet<string> = new Set(['paren_pattern', 'argument_patterns', 'attribute_pattern', 'typed_pattern', 'as_pattern']);

/** What the binding `head` says of `name`, one it declares: of `let (a: Shop), b = open (), 1`, the type `Shop` and the value `open ()` for `a`. */
export function partOf(name: SyntaxNode, { declares, gives, body }: BindingHead, source: string): NamePart {
  if ('name' in declares) return { gives, body };
  let part: NamePart = { body };
  let isWhole = true;
  for (let at = declares.pattern; !at.equals(name);) {
    const parts = patternParts(at);
    const index = parts.findIndex((c) => holds(c, name));
    const inner = parts[index];
    if (!inner) break;
    if (at.type === 'typed_pattern') part = { ...part, gives: codeChildren(inner)[0]?.equals(name) ? parts[1] : undefined };
    if (at.type === 'repeat_pattern') {
      const given = isWhole && part.body ? itemsOfTuple(part.body, source) : [];
      const own = given.length === parts.length ? given[index] : undefined;
      if (own) part = { ...part, body: own.item, ...(own.prefix ? { prefix: own.prefix.at } : {}) };
      else isWhole = false;
    } else if (!AROUND_WHOLE.has(at.type) && !(parts[0] && isStructKeyword(parts[0], source))) isWhole = false;
    at = inner;
  }
  return part;
}

/** The items of the tuple `value` is written as, in parentheses and after `struct` too; none for any other. */
function itemsOfTuple(value: SyntaxNode, source: string): TupleItem[] {
  const [first, second, ...more] = codeChildren(value);
  if (value.type === 'paren_expression' && first && !second) return itemsOfTuple(first, source);
  if (value.type === 'application_expression' && first && second && more.length === 0 && isStructKeyword(first, source)) return itemsOfTuple(second, source);
  const { items } = tupleItems(value, source);
  return items.length > 1 ? items : [];
}

const BESIDE_NAME: ReadonlySet<string> = new Set(['attributes', 'access_modifier', 'type_arguments']);

/** The name of a member: `Dispose` of `_.Dispose`, `Add` of `this.Add`, `(+)`. */
const memberName = (written: SyntaxNode): SyntaxNode =>
  written.childForFieldName('method') ?? written.namedChildren.filter(isName).pop() ?? written.namedChild(0) ?? written;

/** What a member of a type, or of an object expression, writes; null for one the tree does not show. */
export function memberOf(node: SyntaxNode, source: string): MemberHead | null {
  const inner = node.type === 'member_defn' ? node.namedChildren.find((c) => c.type !== 'access_modifier' && c.type !== 'attributes') : node;
  if (!inner) return null;
  const parts = codeChildren(node).filter((c) => !c.equals(inner) && !BESIDE_NAME.has(c.type));
  const head: Head = {
    attributes: ofType(node.namedChildren, 'attributes'),
    ...accessOf(node, source),
    typeParameters: ofType(inner.namedChildren, 'type_arguments'),
    takes: [],
    ...restOf(parts),
  };
  switch (inner.type) {
    case 'value_declaration': {
      const [defn] = ofType(inner.namedChildren, 'function_or_value_defn');
      return defn ? { is: 'let', defn } : null;
    }
    case 'additional_constr_defn':
      return { is: 'constructor', attributes: head.attributes, ...accessOf(inner, source), defn: inner, parts: constructorParts(inner) };
    case 'identifier':
      return { ...head, is: 'field', name: inner };
    case 'property_or_ident':
      return { ...head, is: 'held', name: memberName(inner) };
    case 'member_signature': {
      const name = inner.namedChildren.find(isName);
      const [curried] = ofType(inner.namedChildren, 'curried_spec');
      const said = curried ? codeChildren(curried) : [];
      return name ? { ...head, is: 'abstract', name, takes: ofType(said, 'arguments_spec'), gives: said.find(isTypeNode) } : null;
    }
    case 'method_or_prop_defn': {
      const named = fieldOf(inner, 'name');
      return named && { ...head, is: 'member', name: memberName(named), defn: inner, self: fieldOf(named, 'instance'), ...memberParts(inner, named) };
    }
    default:
      return null;
  }
}

function memberParts(defn: SyntaxNode, named: SyntaxNode): Omit<Head, 'attributes' | 'typeParameters'> & { accessors: Accessor[] } {
  const takes = defn.childrenForFieldName('args').filter((a): a is SyntaxNode => a !== null);
  const rest = codeChildren(defn).filter((c) => !c.equals(named) && !BESIDE_NAME.has(c.type) && !takes.some((a) => a.equals(c)));
  const accessors = ofType(rest, 'property_accessor').map((node): Accessor => {
    const parts = codeChildren(node);
    const takes = ofType(parts, 'argument_patterns');
    return { is: hasKeyword(node, 'set') ? 'set' : 'get', node, attributes: [], typeParameters: [], takes, ...restOf(parts.filter((c) => c.type !== 'argument_patterns')) };
  });
  // `(a: int) : Result` reads as one typed pattern where the last argument is. An argument's own type is written
  // inside its parentheses, so this one is of what the member gives.
  const last = takes[takes.length - 1];
  const [taken, given, ...limits] = last?.type === 'typed_pattern' ? patternParts(last) : [];
  const beside = restOf(rest.filter((c) => c.type !== 'property_accessor'));
  return {
    ...beside,
    ...(taken && given ? { takes: [...takes.slice(0, -1), taken], gives: given, constraints: ofType(limits, 'type_argument_constraints') } : { takes }),
    accessors,
  };
}

/** The cases an active pattern's name declares: `Cons` and `Nil` of `(|Cons|Nil|)`; none for any other name. */
export function activeCases(name: SyntaxNode, source: string): string[] {
  const pattern = name.type === 'active_pattern' ? name : ofType(name.namedChildren, 'active_pattern')[0];
  return ofType(pattern?.namedChildren ?? [], 'active_pattern_op_name').map((c) => getNodeText(c, source));
}
