/**
 * F# operators: how an expression's operands group, which the grammar does by
 * none of F#'s rules, and what that makes of an argument written with a name.
 */
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText } from '../tree-sitter-helpers';
import { codeChildren, hasKeyword, isUnit, pathOf, prefixOf, tupleItems, writtenType, type Prefix, type TupleItem } from './fsharp-tree';
import type { WrittenType } from './fsharp-store';
import { isName } from './fsharp-heads';

/** Where `=` and the operators beside it stand on the scale of `precedenceOf`. */
const COMPARISON_LEVEL = 4;

/**
 * How tightly an infix operator binds and to which side it groups, as F#
 * decides it from the operator's leading characters, dots aside (F# language
 * specification, "Precedence of Symbolic Operators and Pattern/Expression
 * Constructs"). Null for one the table does not place.
 */
export function precedenceOf(op: string): { level: number; right: boolean } | null {
  if (op === ':=') return { level: 1, right: true };
  if (op === '||' || op === 'or') return { level: 2, right: false };
  if (op === '&' || op === '&&') return { level: 3, right: false };
  if (op === '::') return { level: 6, right: true };
  const lead = op.replace(/^\.+/, '');
  if (lead.startsWith('!=')) return { level: COMPARISON_LEVEL, right: false };
  if (lead.startsWith('**')) return { level: 9, right: true };
  switch (lead.charAt(0)) {
    case '<': case '>': case '=': case '|': case '&': case '$': return { level: COMPARISON_LEVEL, right: false };
    case '^': case '@': return { level: 5, right: true };
    case '-': case '+': return { level: 7, right: false };
    case '*': case '/': case '%': return { level: 8, right: false };
    default: return null;
  }
}

/** An argument an application gives; `inParentheses` when `arg` is what stands between the application's own parentheses. */
export interface AppliedArgument {
  arg: SyntaxNode;
  inParentheses: boolean;
}

type TypedHow = ':' | ':>' | ':?>' | ':?';

/**
 * `as`, the type written after a value, is null where the tree does not show it whole. `braces` is the computation
 * expression whose braces follow: they are given to what is applied before them, as an argument is.
 */
export type Token = { operand: SyntaxNode } | { op: SyntaxNode } | AppliedArgument | { prefix: Prefix } | { braces: SyntaxNode } | { how: TypedHow; as: WrittenType | null };

/**
 * How tightly a type written after a value binds, on the scale of `precedenceOf`: `x :> T` under a comparison
 * and over `&&`, `x :? T` under `+` and over `::`, `x : T` over nothing (F# language specification,
 * "Precedence of Symbolic Operators and Pattern/Expression Constructs").
 */
export const TYPED_LEVEL: Readonly<Record<TypedHow, number>> = { ':': 0, ':>': 3.5, ':?>': 3.5, ':?': 6.5 };

export const typedHow = (node: SyntaxNode): TypedHow | undefined =>
  node.children.find((c) => !c.isNamed && c.type in TYPED_LEVEL)?.type as TypedHow | undefined;

/** The prefix operators a function is named after with a `~` before them: `-x` calls `(~-)` (F# language specification, "Operator Names"). */
const NAMED_AFTER_TILDE: ReadonlySet<string> = new Set(['+', '-', '+.', '-.', '%', '%%']);

/** What is written before an operand as an operator is and calls no function: an address, an argument that may be no value. */
const CALLS_NOTHING: ReadonlySet<string> = new Set(['&', '&&', '?']);

/** The name of the function the prefix operator `op` calls: `(~-)` for `-x`, `(!~)` for `!~x`. Null for `&x`, `&&x` and `?x`. */
export function prefixFunction(op: string): string | null {
  return CALLS_NOTHING.has(op) ? null : `(${NAMED_AFTER_TILDE.has(op) ? `~${op}` : op})`;
}

/**
 * The operator or the `new` an expression starts with, which is its first operand's, and what the grammar puts under
 * it: `-x`, `!cell`. Null for another expression, and for `?x` and `yield x`, which are of the whole of it.
 */
export function operatorPrefixed(node: SyntaxNode, source: string): { op: Prefix; operand: SyntaxNode } | null {
  if (node.type !== 'prefixed_expression') return null;
  const op = prefixOf(node, source);
  const operand = codeChildren(node).find((c) => c.type !== 'prefix_op');
  return operand && op.word !== '?' && (op.at.type === 'prefix_op' || op.word === 'new') ? { op, operand } : null;
}

/** Expressions a short lambda goes on through: what it starts with is their first part. */
const CONTINUES: ReadonlySet<string> = new Set(['dot_expression', 'index_expression', 'typed_expression', 'application_expression']);

/**
 * The name the short lambda `node` is all of starts with: `_.Trim` of `_.Trim().Length`. What is written on to it
 * without a space is part of it, as `f x.Trim().Length` gives `f` one argument (F# RFC FS-1123). Null for any other expression.
 */
export function shortLambdaStart(node: SyntaxNode, source: string): SyntaxNode | null {
  let start = node;
  while (CONTINUES.has(start.type)) {
    const inner = start.child(0);
    if (!inner || (start.type === 'application_expression' && start.child(1)?.startIndex !== inner.endIndex)) break;
    start = inner;
  }
  const written = isName(start) ? getNodeText(start, source) : '';
  return written.startsWith('_.') || (written === '_' && start !== node) ? start : null;
}

/** An expression as it is written: its `tokens`, and the nodes the grammar has `around` them, an outer one before what it holds. */
export interface Flat {
  tokens: Token[];
  around: SyntaxNode[];
}

/**
 * The operands, operators and juxtaposed arguments of an expression, in the
 * order they are written. The grammar groups them by none of F#'s rules —
 * `a + f b` is `(a + f) b` to it, `!a = b` is `!(a = b)`, `-a : int` is
 * `-(a : int)`, and `f <| seq { a }` is `(f <| seq) { a }` — so they are read
 * flat and grouped again.
 */
export function flat(node: SyntaxNode, source: string): Flat {
  const tokens: Token[] = [];
  const around: SyntaxNode[] = [];
  const pending: Array<SyntaxNode | Token> = [node];
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (!('type' in next)) {
      tokens.push(next);
      continue;
    }
    const parts = codeChildren(next);
    const prefixed = operatorPrefixed(next, source);
    if (next !== node && shortLambdaStart(next, source)) {
      tokens.push({ operand: next });
      continue;
    } else if (prefixed) {
      pending.push(prefixed.operand, { prefix: prefixed.op });
    } else if (next.type === 'application_expression' && parts.length === 2) {
      const [fn, arg] = parts as [SyntaxNode, SyntaxNode];
      pending.push({ arg, inParentheses: hasKeyword(next, '(') });
      if (fn.type === 'application_expression' || fn.type === 'infix_expression' || fn.type === 'ce_expression' || operatorPrefixed(fn, source)) pending.push(fn);
      else pending.push({ operand: fn });
    } else if (next.type === 'ce_expression' && parts.length > 0) {
      pending.push({ braces: next }, parts[0]!);
    } else if (next.type === 'infix_expression' && parts.length === 3 && parts[1]!.type === 'infix_op') {
      const [left, op, right] = parts as [SyntaxNode, SyntaxNode, SyntaxNode];
      pending.push(right, { op }, left);
    } else if (next.type === 'typecast_expression' && parts.length === 2 && typedHow(next)) {
      const [value, annotation] = parts as [SyntaxNode, SyntaxNode];
      pending.push({ how: typedHow(next)!, as: writtenType(annotation, source) }, value);
    } else {
      tokens.push({ operand: next });
      continue;
    }
    around.push(next);
  }
  return { tokens, around };
}

/** `size = given`, written as an argument. */
interface NamedArgument {
  name: string;
  /** The name, as it is written. */
  label: SyntaxNode;
  /** What is given, in the order it is written. */
  given: Token[];
  /** The nodes the grammar has around the name and what is given. */
  around: SyntaxNode[];
  /** The same, where the tree has it as one expression. */
  value: SyntaxNode | null;
}

/**
 * `node` as an argument written with a name, the prefix `?` left out; null
 * for any other. It is one where `=` is the operator applied last, and what is
 * before it is one name: `size = f 1 + 2` is, `a = b && c` compares. The
 * grammar reads the first as `((size = f) 1) + 2`.
 */
function namedArgument(node: SyntaxNode, source: string): NamedArgument | null {
  const { tokens, around } = flat(node, source);
  const [label, equals, ...given] = tokens;
  if (!label || !equals || !('operand' in label) || !('op' in equals) || getNodeText(equals.op, source).trim() !== '=') return null;
  const path = pathOf(label.operand, source);
  if (path?.segments.length !== 1) return null;
  const bindsTighter = (token: Token): boolean => {
    if ('how' in token) return TYPED_LEVEL[token.how] > COMPARISON_LEVEL;
    if (!('op' in token)) return true;
    const precedence = precedenceOf(getNodeText(token.op, source).trim());
    return precedence !== null && precedence.level > COMPARISON_LEVEL;
  };
  if (!given.every(bindsTighter)) return null;
  const [, op, value] = node.type === 'infix_expression' ? codeChildren(node) : [];
  return { name: path.segments[0]!, label: label.operand, given, around, value: op?.equals(equals.op) ? (value ?? null) : null };
}

/** One argument a call passes: what is written, the operator it is written after, and the name it is written with. */
interface GivenArgument extends TupleItem {
  named: NamedArgument | null;
}

/** The arguments a call passes in one argument group, and the nodes the grammar has around them. */
export interface GivenArguments {
  items: GivenArgument[];
  around: SyntaxNode[];
}

/**
 * The arguments the argument group `group` passes to a method: `()` none,
 * `(a, b)` two, `x` one. Only the group's own parentheses hold arguments, so
 * `((a, b))` is one, a tuple, `(())` one, a unit, and `((size = 1))` one, a
 * comparison. `inParentheses` when `group` is what stands between the
 * parentheses, or the brackets of an indexer, that the call itself is written with.
 */
export function argumentsGiven({ arg: group, inParentheses }: AppliedArgument, source: string): GivenArguments {
  if (!inParentheses && isUnit(group)) return { items: [], around: [group] };
  const isOwn = !inParentheses && group.type === 'paren_expression';
  const inner = isOwn ? codeChildren(group)[0] : group;
  if (!inner) return { items: [], around: [group] };
  const parentheses = isOwn ? [group] : [];
  // `m.[1, *]`: an index with a range among its dimensions.
  if (inner.type === 'slice_ranges') return { items: codeChildren(inner).map((item) => ({ item, prefix: null, named: null })), around: [...parentheses, inner] };
  const { items, around } = tupleItems(inner, source);
  // `?size = given` names the parameter as `size = given` does.
  return { items: items.map((one) => ({ ...one, named: one.prefix === null || one.prefix.word === '?' ? namedArgument(one.item, source) : null })), around: [...parentheses, ...around] };
}
