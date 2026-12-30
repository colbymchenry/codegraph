import type { Node as SyntaxNode } from 'web-tree-sitter';

export function keyOf(n: SyntaxNode): string | undefined {
  const key = n.childForFieldName('key') ?? n.childForFieldName('name') ?? n;
  if (key.type === 'string') return key.text.slice(1, -1);
  if (['property_identifier', 'identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern'].includes(key.type)) {
    return key.text;
  }
  return undefined;
}

// Extraction and template resolution must agree on which definition survives.
// A later spread with unknown keys could replace any earlier declaration.
export function optionMembers(object: SyntaxNode): ReadonlyMap<string, SyntaxNode> {
  const members = new Map<string, SyntaxNode>();
  const pending = [...object.namedChildren].reverse();
  while (pending.length) {
    const item = pending.pop()!;
    if (item.type === 'comment') continue;
    if (item.type === 'spread_element') {
      let source = item.firstNamedChild;
      while (source && ['parenthesized_expression', 'as_expression', 'satisfies_expression'].includes(source.type)) {
        source = source.firstNamedChild;
      }
      if (source?.type === 'object') {
        const children = source.namedChildren;
        for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]!);
      } else members.clear();
      continue;
    }
    const name = keyOf(item);
    if (name === undefined) members.clear();
    else members.set(name, item);
  }
  return members;
}
