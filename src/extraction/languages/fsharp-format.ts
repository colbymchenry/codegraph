/** What the strings of F# code say beside being strings: the text of one that may be a format, and what an interpolated one writes in its places. */
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText } from '../tree-sitter-helpers';
import { typedHow } from './fsharp-operators';
import { codeChildren } from './fsharp-tree';

/** The part of a string literal that is written `$"…"` or `$"""…"""`; undefined for any other. */
const interpolated = (literal: SyntaxNode): SyntaxNode | undefined =>
  literal.namedChildren.find((c) => c.type === 'format_string' || c.type === 'format_triple_quoted_string');

/** A place of an interpolated string: the value written there, and how that is formatted, which is text. */
interface FilledPlace {
  value: SyntaxNode;
  format: SyntaxNode[];
}

/**
 * The places of an interpolated string. How wide one is and how it is formatted are read as the items of a tuple and as
 * a type annotation, neither of which can stand there without parentheses: `10` of `{n,10}`, `N2` of `{n:N2}`.
 */
export function filledIn(node: SyntaxNode): FilledPlace[] {
  const string = node.namedChildren.map(interpolated).find((c) => c !== undefined);
  return (string?.namedChildren ?? []).filter((c) => c.type === 'format_string_eval').flatMap((place) => {
    let [value] = codeChildren(place);
    const format: SyntaxNode[] = [];
    while (value && (value.type === 'tuple_expression' || (value.type === 'typecast_expression' && typedHow(value) === ':'))) {
      const [inner, ...after] = codeChildren(value);
      format.push(...after);
      value = inner;
    }
    return value ? [{ value, format }] : [];
  });
}

/** The string literal `node` as it is written, where it takes something as a format; null for any other. */
export function formatWritten(node: SyntaxNode, source: string): string | null {
  const literal = node.namedChildren.find((c) => c.type === 'string' || c.type === 'verbatim_string' || c.type === 'triple_quoted_string');
  // `$"{x} of %d{y}"`: every place is filled where it is written.
  if (!literal || interpolated(literal)) return null;
  const text = getNodeText(literal, source);
  return text.includes('%') ? text : null;
}
