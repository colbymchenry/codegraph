/**
 * An object literal's data members, and the resolver (#3408).
 *
 * `const ErrorCodes = { ParseError: -32700, … }` gives `ParseError` a node so
 * that it can be found by its name and by the comment above it. It is a
 * `field` node in a TypeScript or JavaScript file, the only thing of that kind
 * those languages have. Nothing in the code names it bare: it is reached as
 * `ErrorCodes.ParseError`, through its owner. So it is never what a reference
 * means, and the resolver is never shown it. Offered as one more node of its
 * name, it made every `new ParseError()` a choice between two, and linked
 * `new URL(…)` to a settings field named `URL`.
 *
 * Every lookup the resolver's context hands out goes through
 * {@link withoutObjectDataMembers}, so what links to what is as it was before
 * these nodes existed: the graph gains them and their `contains` edges, and
 * nothing else.
 */
import type { Node } from '../types';

const OBJECT_MEMBER_LANGUAGES: ReadonlySet<string> = new Set(['typescript', 'tsx', 'javascript', 'jsx']);

/**
 * {@link isObjectDataMember} as a SQL condition on a row of `nodes`, for a
 * query that reads names for the resolver without building the nodes.
 */
export const OBJECT_DATA_MEMBER_SQL = "(kind = 'field' AND language IN ('typescript', 'tsx', 'javascript', 'jsx'))";

export function isObjectDataMember(node: Node): boolean {
  return node.kind === 'field' && OBJECT_MEMBER_LANGUAGES.has(node.language);
}

/**
 * `nodes` without object data members. The same array when it holds none,
 * which is nearly always: a lookup keeps an index by the array it was given
 * (docs/design/large-file-performance.md), and most lists never change.
 */
export function withoutObjectDataMembers(nodes: Node[]): Node[] {
  for (let i = 0; i < nodes.length; i++) {
    if (isObjectDataMember(nodes[i]!)) return nodes.filter((n) => !isObjectDataMember(n));
  }
  return nodes;
}

/**
 * The same over a stream, one node at a time: a caller that iterates a kind
 * does so to keep the whole kind out of memory (#1212), and `field` is also
 * what a Java or C# class's fields are.
 */
export function* iterateWithoutObjectDataMembers(nodes: Iterable<Node>): IterableIterator<Node> {
  for (const node of nodes) {
    if (!isObjectDataMember(node)) yield node;
  }
}
