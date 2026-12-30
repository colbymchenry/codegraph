/**
 * What F# code uses by name — what it calls, the types it writes, the values, cases and labels it names — each as
 * the reference it makes, with the node that makes it.
 */
import type { Node as SyntaxNode } from 'web-tree-sitter';
import type { Scope } from './fsharp-bindings';
import { withTypeArguments, type FsharpPosition, type FsharpSite } from './fsharp-store';
import { codeChildren, fieldOf, pathOf, typeArgumentsWritten, typeNamed, type NamedType } from './fsharp-tree';

export type ReferenceKind = 'calls' | 'references' | 'instantiates' | 'extends' | 'implements' | 'decorates' | 'imports';

/** A reference, which is written at `at`. */
export interface Use {
  at: SyntaxNode;
  kind: ReferenceKind;
  site: FsharpSite;
  /** See `Holder`. */
  inClosure?: true;
}

/** A name as the tree writes it, and where it is written, before it is recorded. */
export interface Written {
  path: string[];
  typeArguments?: number;
  at: SyntaxNode;
  /** See `FsharpSite`. */
  toldByBody?: true;
}

export interface Place {
  line: number;
  column: number;
}

export const placeOf = (node: SyntaxNode): Place => ({ line: node.startPosition.row + 1, column: node.startPosition.column });

/** The reference a written name makes at `position`. */
export const referenceOf = ({ path, typeArguments, toldByBody }: Written, position: FsharpPosition, more: Partial<FsharpSite> = {}): FsharpSite =>
  ({ path, ...(typeArguments ? { typeArguments } : {}), position, ...(toldByBody ? { toldByBody } : {}), ...more });

/**
 * A member on an expression that is no name path (`(f x).Add`, `Box().Add`), as `_.Add`, on what the expression
 * evaluates to. Of several names written after it (`(f x).Held.Size`), the first `count` where that is given: `_.Held`.
 */
function memberOnExpression(fn: SyntaxNode, source: string, count?: number): Written | null {
  const base = fieldOf(fn, 'base');
  const field = fieldOf(fn, 'field');
  const member = field ? pathOf(field, source) : null;
  if (!base || !member) return null;
  const segments = member.segments.slice(0, count);
  const at = member.nodes[segments.length - 1] ?? member.last;
  // `Log<int>.Make`: a name written with type arguments and not applied is a type, and the member one written through it.
  const [typeName] = base.type === 'typed_expression' ? codeChildren(base) : [];
  const type = typeName ? pathOf(typeName, source) : null;
  if (type) {
    const last = type.segments.length - 1;
    const through = type.segments.map((s, i) => (i === last ? withTypeArguments(s, typeArgumentsWritten(base).length) : s));
    return { path: [...through, ...segments], at };
  }
  return { path: ['_', ...segments], at, toldByBody: true };
}

/**
 * What a function, a piped-to or a used-as-value expression names, as written:
 * - a name path (`helper`, `Calc.helper`, `r.Save`, `Other.Lib.Fn.helper`),
 *   at its last name; null for a parameter or a local, which no declaration is;
 * - a member on an expression (`(f x).Add`, `Box().Add`) as `_.Add`.
 * What a path whose head is a local value names (`r.Save`), only the body tells.
 */
export function writtenReference(fn: SyntaxNode, scope: Scope, source: string): Written | null {
  switch (fn.type) {
    case 'long_identifier_or_op':
    case 'long_identifier':
    case 'identifier':
    case 'op_identifier':
    case 'dot_expression': {
      const path = pathOf(fn, source);
      if (!path && fn.type === 'dot_expression') return memberOnExpression(fn, source);
      if (!path) return null;
      const { segments, last } = path;
      if (segments.length === 1) {
        const named = scope.value(segments[0]!);
        if (named === 'local') return null;
        return { path: segments, at: last, ...(named === 'localUnlessCase' ? { toldByBody: true as const } : {}) };
      }
      return { path: segments, at: last, ...(scope.startsAtLocal(segments) ? { toldByBody: true as const } : {}) };
    }
    case 'paren_expression':
    case 'typed_expression': {
      // `(helper) x`; `Baz<int>(3)` and `new Bar<int>(2)`: the type arguments sit beside the name.
      const inner = codeChildren(fn)[0];
      const written = inner ? writtenReference(inner, scope, source) : null;
      const typeArguments = typeArgumentsWritten(fn).length;
      return written && typeArguments > 0 ? { ...written, typeArguments } : written;
    }
    default:
      return null;
  }
}

/**
 * What the path `head` is written through, when it starts at no local value:
 * each of its names but the last, with the name after it — a type, a module
 * or a value, which only what that next name means can tell.
 */
export function qualifiersOf(head: SyntaxNode, scope: Scope, source: string): Written[] {
  const path = pathOf(head, source);
  if (!path || path.segments.length < 2 || scope.startsAtLocal(path.segments)) return [];
  return path.nodes.slice(0, -1).map((at, i) => ({ path: path.segments.slice(0, i + 2), at }));
}

/**
 * Each member read on the way from the value `node` starts at to its last name: `Top` and `Weight` of
 * `p.Top.Weight.Unit`, and `Held` of `(f x).Held.Size`.
 */
export function membersOnTheWay(node: SyntaxNode, scope: Scope, source: string): Written[] {
  const path = pathOf(node, source);
  if (path) {
    if (path.segments.length < 3 || !scope.startsAtLocal(path.segments)) return [];
    return path.nodes.slice(1, -1).map((at, i) => ({ path: path.segments.slice(0, i + 2), at, toldByBody: true as const }));
  }
  const field = node.type === 'dot_expression' ? fieldOf(node, 'field') : null;
  const names = field ? (pathOf(field, source)?.segments.length ?? 0) : 0;
  return Array.from({ length: Math.max(names - 1, 0) }, (_, i) => memberOnExpression(node, source, i + 1)).filter((through) => through !== null);
}

/** What a type expression names. */
function typeWritten(node: SyntaxNode, source: string): NamedType | null {
  // `Log<int>` in `{ new Log<int>(1) with … }` is written as an expression.
  const inExpression = node.type === 'typed_expression' ? codeChildren(node)[0] : undefined;
  if (!inExpression) return typeNamed(node, source);
  const path = pathOf(inExpression, source);
  return path && { ...path, outer: 0, typeArguments: typeArgumentsWritten(node) };
}

/**
 * The type a type expression names, as written: `IComparable` and one type
 * argument of `IComparable<Derived>`, `System.IDisposable` of
 * `System.IDisposable`, at its last name. Null for a type that names no single
 * declaration (function, tuple, array).
 */
export function typeReference(node: SyntaxNode, source: string): Written | null {
  const written = typeWritten(node, source);
  return written && { path: written.segments, at: written.last, typeArguments: written.typeArguments.length };
}

/**
 * What the path of the type a type expression names is written through: each of its names but the last, with
 * the name after it, and the type arguments of that name where it is the path's last.
 */
function typeQualifiers(node: SyntaxNode, source: string): Written[] {
  const written = typeWritten(node, source);
  if (!written) return [];
  // A type written before the dot (`Shelf<int>` of `Shelf<int>.Slot`) is a type of its own, with its own names.
  return written.nodes.slice(written.outer, -1).map((at, k) => {
    const i = written.outer + k;
    return { path: written.segments.slice(0, i + 2), at, typeArguments: i === written.nodes.length - 2 ? written.typeArguments.length : 0 };
  });
}

/** The type node `node` as a reference: the type it names and what that is written through; none for a type that names no other, and for the parts of one. */
export function typeUses(node: SyntaxNode, source: string): Use[] {
  // A type test's type (`:? Circle`) is an `atomic_type` around the name.
  const names = node.type === 'simple_type' || node.type === 'generic_type' || node.type === 'nested_type' || node.type === 'postfix_type' ||
    (node.type === 'atomic_type' && codeChildren(node)[0]?.type === 'long_identifier');
  if (!names) return [];
  const use = (written: Written, position: 'type' | 'typeQualifier'): Use => ({ at: written.at, kind: 'references', site: referenceOf(written, position) });
  const named = typeReference(node, source);
  return [...(named ? [use(named, 'type')] : []), ...typeQualifiers(node, source).map((through) => use(through, 'typeQualifier'))];
}
