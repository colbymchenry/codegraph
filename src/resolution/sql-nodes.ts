import type { QueryBuilder } from '../db/queries';
import type { Edge, Node } from '../types';
import type { MaybeYield } from './cooperative-yield';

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

/**
 * A `contains` edge from a table to each part a statement outside its CREATE
 * TABLE gives it: a column a later migration adds, an index, a trigger, a
 * policy, a foreign key. Extraction names a part after its table
 * (`users::email`) and references the table from it; which CREATE TABLE that
 * is, often in another file, is known once the reference is resolved. So this
 * reads the resolved edge and guesses nothing, like the edge from a Go type to
 * its methods in other files.
 */
export async function sqlTablePartEdges(queries: QueryBuilder, onYield: MaybeYield): Promise<Edge[]> {
  const edges: Edge[] = [];
  let read = 0;
  for (const kind of ['field', 'property'] as const) {
    for (const part of queries.iterateNodesByKindIn(kind, ['sql'])) {
      if ((++read & 63) === 0) await onYield();
      const named = part.qualifiedName.slice(0, -part.name.length - 2).toLowerCase();
      const table = named.slice(named.lastIndexOf('.') + 1);
      for (const { target } of queries.getOutgoingEdges(part.id, ['references'])) {
        const node = queries.getNodeById(target);
        if (node?.kind !== 'struct' || node.name.toLowerCase() !== table) continue;
        edges.push({ source: node.id, target: part.id, kind: 'contains', line: part.startLine, metadata: { synthesizedBy: 'sql-table-part' } });
        break;
      }
    }
  }
  return edges;
}
