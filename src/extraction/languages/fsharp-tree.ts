/**
 * What the nodes of an F# syntax tree say by themselves: a name path as written (`Calc.helper`,
 * `Other.Lib.Fn.helper`), a type (`WrittenType`), and the small rules of the grammar the rest of the reading goes by.
 * What a name is where it stands, `fsharp-bindings` tells.
 */
import type { Node as SyntaxNode } from 'web-tree-sitter';
import type { Node } from '../../types';
import { getNodeText } from '../tree-sitter-helpers';
import { withTypeArguments, type WrittenType, type WrittenUnit } from './fsharp-store';

/** The comments the grammar places anywhere among the parts of a node. */
export const COMMENTS: ReadonlySet<string> = new Set(['block_comment', 'line_comment', 'xml_doc']);

/**
 * The node's children that are code: not its punctuation and keywords, nor the
 * comments among them. `null` is an expression the grammar gives as a bare token.
 */
export function codeChildren(node: SyntaxNode): SyntaxNode[] {
  return node.children.filter((c) => (c.isNamed ? !COMMENTS.has(c.type) : c.type === 'null'));
}

/** A pattern's children that are patterns: the grammar gives `_` and `null` as bare tokens. */
export function patternParts(node: SyntaxNode): SyntaxNode[] {
  return node.children.filter((c) => (c.isNamed ? !COMMENTS.has(c.type) && c.type !== 'attributes' : c.type === '_' || c.type === 'null'));
}

/** Whether the tuple pattern `tuple` is `A, B | C, D`, one tuple or another, which the grammar reads as a tuple whose first item is `A, B | C`. */
export const isOneTupleOrAnother = (tuple: SyntaxNode): boolean => patternParts(tuple)[0]?.type === 'disjunct_pattern';

/** Whether `inner` is written inside `node`, or is all of it. */
export const holds = (node: SyntaxNode, inner: SyntaxNode): boolean => node.startIndex <= inner.startIndex && inner.endIndex <= node.endIndex;

/** Where the code of `node` ends: the grammar gives it the comments after it too, up to the code that follows. */
export function endOfCode(node: SyntaxNode): Pick<Node, 'endLine' | 'endColumn'> {
  let last = node;
  for (;;) {
    const written = last.children.filter((c) => c.endIndex > c.startIndex);
    const next = written.filter((c) => !COMMENTS.has(c.type)).pop();
    // The suffix of a number is in no part of it: `21G`.
    if (!next || (next.id === written[written.length - 1]!.id && next.endIndex < last.endIndex)) break;
    last = next;
  }
  return { endLine: last.endPosition.row + 1, endColumn: last.endPosition.column };
}

/** What `internal new (path: string) as made = Repo(path, 0) then made.Open()` writes: what it takes, the name of the object it builds, what builds it, and what is run once it is built. */
export interface ConstructorParts {
  pattern: SyntaxNode;
  self: SyntaxNode | null;
  builds: SyntaxNode;
  then: SyntaxNode[];
}

/** The parts of a constructor's definition; null for one whose body or parameters are not written. */
export function constructorParts(defn: SyntaxNode): ConstructorParts | null {
  const [pattern, ...rest] = codeChildren(defn).filter((c) => c.type !== 'access_modifier');
  const [builds, ...then] = rest.filter((c) => c.type !== 'class_as_reference');
  if (!pattern || !builds || isTypeNode(pattern)) return null;
  return { pattern, self: rest.find((c) => c.type === 'class_as_reference')?.namedChild(0) ?? null, builds, then };
}

/** The part of `node` the grammar names `name`: a comment written before it takes its name too. */
export function fieldOf(node: SyntaxNode, name: string): SyntaxNode | null {
  return node.childrenForFieldName(name).find((c) => c !== null && !COMMENTS.has(c.type)) ?? null;
}

/** Whether `node` is `()`, which the grammar reads as a constant in parentheses or in a pattern, and bare as an argument. */
export function isUnit(node: SyntaxNode): boolean {
  return node.type === 'unit' || (node.type === 'const' && codeChildren(node)[0]?.type === 'unit');
}

/** One item of a tuple, with the operator it is written after. */
export interface TupleItem {
  item: SyntaxNode;
  prefix: Prefix | null;
}

/** The items of a tuple, and the nodes the grammar has around them. */
interface TupleItems {
  items: TupleItem[];
  around: SyntaxNode[];
}

/**
 * The items of a tuple, `node` alone for anything else. The grammar nests a
 * tuple to the right — `a, b, c` is `(a, (b, c))` — and takes a prefix operator
 * to stand before all of it: F# reads `&a, b` as `(&a), b`.
 */
export function tupleItems(node: SyntaxNode, source: string): TupleItems {
  const items: TupleItem[] = [];
  const around: SyntaxNode[] = [];
  const add = (written: SyntaxNode): void => {
    const operand = written.type === 'prefixed_expression' ? codeChildren(written).find((c) => c.type !== 'prefix_op') : undefined;
    if (!operand) {
      items.push({ item: written, prefix: null });
      return;
    }
    const under: TupleItems = operand.type === 'tuple_expression' ? tupleItems(operand, source) : { items: [{ item: operand, prefix: null }], around: [] };
    const prefix = prefixOf(written, source);
    items.push(...under.items.map((one, i) => (i === 0 ? { ...one, prefix } : one)));
    around.push(written, ...under.around);
  };
  let rest: SyntaxNode | undefined = node;
  while (rest?.type === 'tuple_expression') {
    around.push(rest);
    const children: SyntaxNode[] = codeChildren(rest);
    rest = children.pop();
    children.forEach(add);
  }
  if (rest) add(rest);
  return { items, around };
}

/** An operator or a keyword before its operand: `&`, `-`, `new`. */
export interface Prefix {
  word: string;
  at: SyntaxNode;
}

/** What a `prefixed_expression` puts before its operand. */
export function prefixOf(node: SyntaxNode, source: string): Prefix {
  const at = node.namedChildren.find((c) => c.type === 'prefix_op') ?? node.child(0)!;
  return { word: getNodeText(at, source).trim(), at };
}

/** Node types that are a name path. */
export const PATH_NODES: ReadonlySet<string> = new Set(['long_identifier_or_op', 'long_identifier', 'identifier', 'op_identifier']);

/** An active pattern's name, however it is spaced: `( |Positive|_| )` is `(|Positive|_|)`. */
const activePatternName = (node: SyntaxNode, source: string): string =>
  `(|${node.namedChildren.filter((c) => c.type === 'active_pattern_op_name' || c.type === 'wildcard_active_pattern_op').map((c) => getNodeText(c, source)).join('|')}|)`;

/** An operator's name, however it is spaced: `( +. )` is `(+.)`. */
const operatorName = (node: SyntaxNode, source: string): string => `(${getNodeText(node, source).slice(1, -1).trim()})`;

/** The operators .NET has names of its own for (F# language specification, "Operator Names"). */
const OPERATORS_NAMED: Readonly<Record<string, string>> = {
  Nil: '[]', ColonColon: '::', Addition: '+', Subtraction: '-', Multiply: '*', Division: '/', Modulus: '%', Exponentiation: '**', Append: '@', Concatenate: '^',
  BitwiseAnd: '&&&', BitwiseOr: '|||', ExclusiveOr: '^^^', LeftShift: '<<<', RightShift: '>>>', LogicalNot: '~~~', UnaryPlus: '~+', UnaryNegation: '~-',
  AddressOf: '~&', IntegerAddressOf: '~&&', BooleanAnd: '&&', BooleanOr: '||', LessThanOrEqual: '<=', Equality: '=', Inequality: '<>', GreaterThanOrEqual: '>=',
  LessThan: '<', GreaterThan: '>', PipeRight: '|>', PipeRight2: '||>', PipeRight3: '|||>', PipeLeft: '<|', PipeLeft2: '<||', PipeLeft3: '<|||', Dereference: '!',
  ComposeRight: '>>', ComposeLeft: '<<', AdditionAssignment: '+=', SubtractionAssignment: '-=', MultiplyAssignment: '*=', DivisionAssignment: '/=', Range: '..', RangeStep: '.. ..',
  Dynamic: '?', DynamicAssignment: '?<-',
};

/** What each symbol of any other operator is called in its name: `op_BangBang` is `!!`. */
const SYMBOLS_NAMED: ReadonlyArray<readonly [name: string, symbol: string]> = [
  ['Greater', '>'], ['Less', '<'], ['Plus', '+'], ['Minus', '-'], ['Multiply', '*'], ['Equals', '='], ['Twiddle', '~'], ['Percent', '%'], ['Dot', '.'],
  ['Amp', '&'], ['Bar', '|'], ['At', '@'], ['Hash', '#'], ['Hat', '^'], ['Bang', '!'], ['Qmark', '?'], ['Divide', '/'], ['Colon', ':'],
];

/** The operator .NET's name `name` is of, as F# writes it: `(+)` for `op_Addition`, one name to F#. Null for any other name, and for a conversion, which has no symbol. */
function operatorNamed(name: string): string | null {
  if (!name.startsWith('op_')) return null;
  const rest = name.slice('op_'.length);
  const known = Object.hasOwn(OPERATORS_NAMED, rest) ? OPERATORS_NAMED[rest] : undefined;
  if (known !== undefined) return `(${known})`;
  let symbols = '';
  for (let at = 0; at < rest.length; ) {
    const next = SYMBOLS_NAMED.find(([called]) => rest.startsWith(called, at));
    if (!next) return null;
    symbols += next[1];
    at += next[0].length;
  }
  return symbols === '' ? null : `(${symbols})`;
}

const identifierName = (node: SyntaxNode, source: string): string => {
  const text = getNodeText(node, source);
  return operatorNamed(text) ?? text;
};

/** A name path as written: `Other.Lib.map`. */
export interface NamePath {
  /** Its names, in order. */
  segments: string[];
  /** The node of each. */
  nodes: SyntaxNode[];
  /** The node of the last. */
  last: SyntaxNode;
}

/**
 * The name path `node` writes; null when it is none. The grammar reads a path both as one long
 * identifier and as a member access on a shorter one (`Other.Lib.Fn.map` as
 * `Other.Lib` then `.Fn.map`): either way it is the same path.
 */
export function pathOf(node: SyntaxNode, source: string): NamePath | null {
  const { type } = node;
  const one = (name: string): NamePath => ({ segments: [name], nodes: [node], last: node });
  const joined = (parts: readonly NamePath[]): NamePath =>
    ({ segments: parts.flatMap((p) => p.segments), nodes: parts.flatMap((p) => p.nodes), last: parts[parts.length - 1]!.last });
  if (type === 'dot_expression') {
    const [base, field] = [fieldOf(node, 'base'), fieldOf(node, 'field')];
    const [head, tail] = [base ? pathOf(base, source) : null, field ? pathOf(field, source) : null];
    return head && tail ? joined([head, tail]) : null;
  }
  if (type === 'active_pattern') return one(activePatternName(node, source));
  if (!PATH_NODES.has(type)) return null;
  if (type === 'identifier') return one(identifierName(node, source));
  if (type === 'op_identifier') return one(operatorName(node, source));
  const parts = node.namedChildren.flatMap((c) => pathOf(c, source) ?? []);
  return parts.length === 0 ? one(getNodeText(node, source).trim()) : joined(parts);
}

/** The one name `node` writes, as `pathOf` spells it; its text where it is no single name. */
export function nameWritten(node: SyntaxNode, source: string): string {
  const path = pathOf(node, source);
  return path?.segments.length === 1 ? path.segments[0]! : getNodeText(node, source);
}

/** A name path's single name: `x` of `x`; null for a dotted path or no path. */
export function singleName(node: SyntaxNode | null, source: string): string | null {
  const path = node ? pathOf(node, source) : null;
  return path && path.segments.length === 1 ? path.segments[0]! : null;
}

/** What a type node names. A name before the last has its own type arguments counted on it, as `withTypeArguments` writes them: `` Shelf`1 `` of `Shelf<int>.Slot`. */
export interface NamedType extends NamePath {
  /** How many of its names a type written before the dot writes, which is a type node of its own: `Shelf` of `Shelf<int>.Slot`. */
  outer: number;
  /** The type arguments written with the last name. */
  typeArguments: SyntaxNode[];
}

/** What a type node names: `Shop.Repo` and one type argument of `Shop.Repo<int>` and of `int Shop.Repo`. Null for a function, tuple or other compound type. */
export function typeNamed(node: SyntaxNode, source: string): NamedType | null {
  const parts = codeChildren(node);
  switch (node.type) {
    case 'long_identifier':
    case 'long_identifier_or_op':
    case 'identifier': {
      const path = pathOf(node, source);
      return path && { ...path, outer: 0, typeArguments: [] };
    }
    case 'simple_type':
    case 'paren_type':
    // A type test writes its type's arguments beside the name: `:? Failed<obj>`.
    case 'atomic_type':
    case 'generic_type': {
      const named = parts[0] ? typeNamed(parts[0], source) : null;
      const list = parts.find((c) => c.type === 'type_attributes');
      return named && list ? { ...named, typeArguments: codeChildren(list) } : named;
    }
    case 'postfix_type': {
      // `int list`: the generic type written after its argument.
      const [argument, generic] = parts;
      const named = generic ? typeNamed(generic, source) : null;
      return named && { ...named, typeArguments: [argument!] };
    }
    case 'nested_type': {
      const [before, after] = parts;
      const [head, tail] = [before ? typeNamed(before, source) : null, after ? typeNamed(after, source) : null];
      if (!head || !tail) return null;
      const through = head.segments.map((segment, i) => (i === head.segments.length - 1 ? withTypeArguments(segment, head.typeArguments.length) : segment));
      return { segments: [...through, ...tail.segments], nodes: [...head.nodes, ...tail.nodes], last: tail.last, outer: head.nodes.length, typeArguments: tail.typeArguments };
    }
    default:
      return null;
  }
}

/** The path a type is named by (see `withTypeArguments`). */
const pathNamed = ({ segments, typeArguments }: NamedType): string => withTypeArguments(segments.join('.'), typeArguments.length);

/** The path of the type a type node writes. Null for a function, tuple or other compound type. */
export function typePath(node: SyntaxNode, source: string): string | null {
  const named = typeNamed(node, source);
  return named && pathNamed(named);
}

/**
 * The type arguments `Log<int>` writes beside its name in an expression. A unit of measure that is more than a
 * name is written alone, and is one argument: `2.0<m / s>`.
 */
export function typeArgumentsWritten(node: SyntaxNode): SyntaxNode[] {
  const list = node.type === 'typed_expression' ? codeChildren(node).find((c) => c.type === 'types' || c.type === 'measure') : undefined;
  return !list ? [] : list.type === 'measure' ? [list] : codeChildren(list);
}

/** The type parameters a list of them declares, or a type definition's `type_name`: `'T` of `Box<'T>` and of the postfix `'T Tree`. */
export function declaredTypeParameters(node: SyntaxNode): SyntaxNode[] {
  const parts = codeChildren(node);
  const list = node.type === 'type_arguments' ? node : parts.find((c) => c.type === 'type_arguments');
  return list ? codeChildren(list).filter((c) => c.type === 'type_argument_defn') : parts.filter((c) => c.type === 'type_argument');
}

/** AST node types that are types (used to tell a return type apart from a body expression). */
const TYPE_NODES = new Set([
  'simple_type',
  'function_type',
  'paren_type',
  'generic_type',
  'nested_type',
  'list_type',
  'atomic_type',
  'flexible_type',
  'constrained_type',
  'compound_type',
  'static_type',
  'byref_type',
  'postfix_type',
  'anon_record_type',
  'struct_type',
  'nullable_type',
  'measure',
  // A type variable written alone: `'T`.
  'type_argument',
]);

/** Whether the node writes a type. */
export function isTypeNode(node: SyntaxNode): boolean {
  return TYPE_NODES.has(node.type);
}

/** Whether `node` is written with keyword `word` of its own. */
export function hasKeyword(node: SyntaxNode, word: string): boolean {
  return node.children.some((c) => !c.isNamed && c.type === word);
}

/** The items of `(a, b)` in a pattern, which the grammar reads as a parenthesised `repeat_pattern`. */
export function tuplePatternItems(paren: SyntaxNode): SyntaxNode[] {
  const inner = paren.namedChildren[0];
  if (!inner) return [];
  return inner.type === 'repeat_pattern' ? inner.namedChildren : [inner];
}

/** F#'s names for the types of its literals, by the node the grammar reads each as. */
const LITERAL_TYPES: Readonly<Record<string, string>> = {
  int: 'int', xint: 'int', int64: 'int64', int16: 'int16', uint16: 'uint16', uint32: 'uint32', uint64: 'uint64',
  sbyte: 'sbyte', byte: 'byte', nativeint: 'nativeint', unativeint: 'unativeint', bignum: 'bigint',
  float: 'float', ieee32: 'float32', ieee64: 'float', decimal: 'decimal',
  string: 'string', verbatim_string: 'string', triple_quoted_string: 'string', bytearray: 'byte[]',
  char: 'char', bool: 'bool', unit: 'unit',
};

/** The F# type of a literal (`1` → `int`, `"a"` → `string`); null for anything else. */
export function literalType(node: SyntaxNode, source: string): string | null {
  if (isUnit(node)) return 'unit';
  if (node.type !== 'const') return null;
  const [literal] = codeChildren(node);
  if (!literal) return null;
  // `'a'B` is a byte; the grammar has one token for it and for `'a'`.
  if (literal.type === 'char' && getNodeText(literal, source).endsWith('B')) return 'byte';
  return LITERAL_TYPES[literal.type] ?? null;
}

/** The member `xs.[i]` reads: F# names a type's indexer `Item`. */
export const INDEXER = 'Item';

/** The member `xs.[a..b]` calls on a type that is no array and no string. */
export const SLICER = 'GetSlice';

/** Whether one dimension between the brackets cuts a range out (`a..b`, `a..`, `..b`, `*`) and does not read one item. */
export function cutsRange(dimension: SyntaxNode): boolean {
  return dimension.type === 'slice_range' && dimension.children.some((c) => !c.isNamed && (c.type === '..' || c.type === '*'));
}

/** Whether an index cuts a range out in one of its dimensions, and so calls `GetSlice`; one that does not reads `Item`. */
export const isSlice = (index: SyntaxNode | undefined): boolean => index?.type === 'slice_ranges' && codeChildren(index).some(cutsRange);

/** `doc?title`, `doc?(key)`, `doc?title <- value`: an operator applied to what is before the `?`, to the name as a string or the value in the parentheses, and to what is assigned. */
interface DynamicUse {
  operator: '?' | '?<-';
  at: SyntaxNode;
  target: SyntaxNode;
  /** The value in the parentheses; null for a name, which is given as a string. */
  key: SyntaxNode | null;
}

/** What `node`, a `dynamic_expression`, applies; `isAssigned` where a `<-` is written after it. */
export function dynamicUse(node: SyntaxNode, isAssigned: boolean): DynamicUse | null {
  const target = fieldOf(node, 'target');
  const member = fieldOf(node, 'member');
  const at = node.children.find((c) => !c.isNamed && c.type === '?');
  if (!target || !member || !at) return null;
  return { operator: isAssigned ? '?<-' : '?', at, target, key: member.type === 'identifier' ? null : member };
}

const UNREAD: WrittenType = { kind: 'unread' };

/** A type as the tree writes it; null for a node that is no type. */
export function writtenType(node: SyntaxNode, source: string): WrittenType | null {
  const parts = codeChildren(node);
  const read = (type: SyntaxNode | undefined): WrittenType => (type ? (writtenType(type, source) ?? UNREAD) : UNREAD);
  const applied = (): WrittenType => {
    const named = typeNamed(node, source);
    return named ? { kind: 'name', name: pathNamed(named), arguments: named.typeArguments.map(read) } : UNREAD;
  };
  switch (node.type) {
    case 'simple_type':
    case 'paren_type':
    case 'atomic_type':
    case 'type_attribute':
      if (parts.length === 1) return writtenType(parts[0]!, source);
      return node.type === 'atomic_type' && parts.some((c) => c.type === 'type_attributes') ? applied() : null;
    case 'nullable_type':
      // `T | null` is the type `T`: that a value of it may be null makes it no other type.
      return read(parts[0]);
    case 'long_identifier':
    case 'long_identifier_or_op':
    case 'identifier': {
      const name = typePath(node, source);
      return name === null ? null : { kind: 'name', name };
    }
    case 'generic_type':
    case 'postfix_type':
    case 'nested_type':
      return applied();
    case 'list_type':
      // `int[,]` is another type than `int[]`.
      return node.children.some((c) => !c.isNamed && c.type === '[]') ? { kind: 'array', of: read(parts[0]) } : UNREAD;
    case 'function_type':
      return { kind: 'function', from: read(parts[0]), to: read(parts[1]) };
    case 'compound_type': {
      const items = compoundItems(node);
      const last = items[items.length - 1]!;
      // The grammar takes `a * b -> c` for `a * (b -> c)`; F# reads `(a * b) -> c`.
      if (last.type !== 'function_type') return { kind: 'tuple', items: items.map(read) };
      const [lastItem, to] = codeChildren(last);
      return { kind: 'function', from: { kind: 'tuple', items: [...items.slice(0, -1), lastItem].map((c) => read(c)) }, to: read(to) };
    }
    case 'type_argument':
      // `^t` takes the types with the members its body calls.
      if (hasKeyword(node, '_')) return { kind: 'inferred' };
      if (parts.length === 0) return UNREAD;
      return hasKeyword(node, '^') ? { kind: 'limited', variable: getNodeText(parts[0]!, source), atLeast: [], has: [], kinds: [], whole: false } : { kind: 'variable', name: getNodeText(parts[0]!, source) };
    case 'flexible_type': {
      const least = parts[0] ? writtenType(parts[0], source) : null;
      return least && least.kind !== 'unread' ? { kind: 'limited', atLeast: [least], has: [], kinds: [], whole: true } : UNREAD;
    }
    case 'constrained_type': {
      // `'T :> IShape`, written where a type is.
      const [subject, least] = parts;
      const limit = subject?.type === 'type_argument' && least && hasKeyword(node, ':>') ? writtenType(least, source) : null;
      const named = subject ? codeChildren(subject)[0] : undefined;
      return limit && limit.kind !== 'unread' && named ? { kind: 'limited', variable: getNodeText(named, source), atLeast: [limit], has: [], kinds: [], whole: true } : UNREAD;
    }
    case 'struct_type': {
      // `struct (a * b)`: the tuple written in the parentheses, as a value type.
      const items = read(parts[0]);
      return items.kind === 'tuple' && items.struct === undefined ? { ...items, struct: true } : UNREAD;
    }
    case 'anon_record_type': {
      const fields = parts.flatMap((list) => (list.type === 'record_fields' ? codeChildren(list) : [list])).filter((c) => c.type === 'record_field');
      const read = fields.map((field) => {
        const [name, type] = codeChildren(field);
        const written = type ? writtenType(type, source) : null;
        return name && written ? [{ name: getNodeText(name, source), type: written }] : [];
      });
      return fields.length > 0 && read.every((f) => f.length > 0) ? { kind: 'record', fields: read.flat() } : UNREAD;
    }
    case 'measure':
    case 'measure_quotient':
    case 'measure_product':
    case 'measure_power':
    case 'measure_atom': {
      const units = unitsWritten(node, source);
      return units ? { kind: 'measure', units } : UNREAD;
    }
    default:
      return null;
  }
}

/** The factors of the unit of measure `node` writes: `kg m / s^2` is `kg`, `m` and `s` to minus two. Null where one is not read. */
function unitsWritten(node: SyntaxNode, source: string): WrittenUnit[] | null {
  const parts = codeChildren(node);
  const each = (nodes: readonly SyntaxNode[], divided: (at: number) => boolean = () => false): WrittenUnit[] | null => {
    const read = nodes.map((n) => unitsWritten(n, source));
    return read.every((units) => units !== null) ? read.flatMap((units, i) => (divided(i) ? units!.map((u) => ({ ...u, over: -u.over })) : units!)) : null;
  };
  switch (node.type) {
    case 'measure':
    case 'measure_product':
      return each(parts);
    case 'measure_quotient': {
      // What stands after the first `/` divides.
      const slash = node.children.find((c) => !c.isNamed && c.type === '/');
      return each(parts, (i) => slash !== undefined && parts[i]!.startIndex > slash.startIndex);
    }
    case 'measure_power': {
      const [atom] = parts;
      const [over, under = 1] = parts.filter((c) => c.type === 'int').map((c) => Number(getNodeText(c, source)));
      const units = atom ? unitsWritten(atom, source) : null;
      if (!units || over === undefined || !Number.isInteger(over) || !Number.isInteger(under) || under === 0) return null;
      const sign = node.children.some((c) => !c.isNamed && (c.type === '^-' || c.type === '-')) ? -1 : 1;
      return units.map((u) => ({ ...u, over: u.over * over * sign, under: u.under * under }));
    }
    case 'measure_atom': {
      const [inner] = parts;
      // `1`, and the nothing `</s>` divides: no unit.
      if (!inner) return hasKeyword(node, '_') ? [{ unit: { kind: 'inferred' }, over: 1, under: 1 }] : [];
      return getNodeText(inner, source).trim() === '' ? [] : unitsWritten(inner, source);
    }
    default: {
      const unit = writtenType(node, source);
      return unit ? [{ unit, over: 1, under: 1 }] : null;
    }
  }
}

/** The items of `a * b * c`, which the grammar nests to the right. */
function compoundItems(node: SyntaxNode): SyntaxNode[] {
  return codeChildren(node).flatMap((c) => (c.type === 'compound_type' ? compoundItems(c) : [c]));
}
