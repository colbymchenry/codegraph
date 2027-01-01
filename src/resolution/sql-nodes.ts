import type { Node } from '../types';

/**
 * Whether only SQL can name this node: a table, a column, a function that a
 * `.sql` file defines. No other language reaches one by writing its name, and
 * they share names all the time (a table `users` and a class, a column
 * `created_at` and a method). Offered as one more symbol of its name, a table
 * made every `new users()` a choice between two and halved its confidence. So
 * the resolver's lookups by name leave them out, and the resolver of SQL has
 * one of its own (`ResolutionContext.getSqlDefinitions`).
 */
export function isSqlDefinition(node: Node): boolean {
  return node.language === 'sql' && node.kind !== 'file';
}

/** `nodes` without what SQL defines: the same array when it holds none, for the lookups that keep an index by it. */
export function withoutSqlDefinitions(nodes: Node[]): Node[] {
  return nodes.some(isSqlDefinition) ? nodes.filter((node) => !isSqlDefinition(node)) : nodes;
}
