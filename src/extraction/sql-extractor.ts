import { Edge, ExtractionResult, Node, NodeKind, UnresolvedReference } from '../types';
import { readSqlFile, SqlObject } from './sql-statements';
import { NodeIdAllocator } from './tree-sitter-helpers';

/**
 * The node each thing an SQL file defines becomes. A table and a view are a
 * `struct`, never a `class`: SQL shares names with code (`users`, `orders`).
 * A column has a node only when a later ALTER TABLE adds or renames it; the
 * others are in the source of the table's own node.
 */
const NODE_KIND: Record<SqlObject['kind'], NodeKind> = {
  table: 'struct', view: 'struct', function: 'function', column: 'field',
  index: 'property', trigger: 'property', policy: 'property', constraint: 'property',
};

/** The mark on a table or view whose CREATE makes nothing where there is one. */
const IF_NOT_EXISTS = 'IF NOT EXISTS';

/**
 * Extracts an SQL file from what sql-statements.ts reads in it. A part of a
 * table that stands outside it (`ALTER TABLE users ADD COLUMN email`, an
 * index, a trigger) is named after it, `users::email`, and references it;
 * sqlTablePartEdges (resolution/sql-nodes.ts) then puts it in the table, whichever
 * file holds that.
 */
export class SqlExtractor {
  constructor(private readonly filePath: string, private readonly source: string) {}

  extract(): ExtractionResult {
    const began = Date.now();
    const { filePath, source } = this;
    const lineStarts = [0];
    for (let i = source.indexOf('\n'); i >= 0; i = source.indexOf('\n', i + 1)) lineStarts.push(i + 1);
    const position = (offset: number): { line: number; column: number } => {
      let low = 0, high = lineStarts.length - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (lineStarts[middle]! <= offset) low = middle;
        else high = middle - 1;
      }
      return { line: low + 1, column: offset - lineStarts[low]! };
    };

    const ids = new NodeIdAllocator();
    const edges: Edge[] = [];
    const node = (kind: NodeKind, name: string, qualifiedName: string, from: number, to: number, signature?: string): Node => {
      const start = position(from), end = position(to);
      return {
        id: ids.generate(filePath, kind, name, start.line, start.column),
        kind, name, qualifiedName, filePath, language: 'sql', signature,
        startLine: start.line, endLine: end.line, startColumn: start.column, endColumn: end.column,
        updatedAt: Date.now(),
      };
    };
    const file = node('file', filePath.split('/').pop() || filePath, filePath, 0, source.length);
    const { objects, references } = readSqlFile(source, filePath);
    const nodes = objects.map((object) => {
      const { name, schema, table, start, end, signature, ifMissing } = object;
      const owner = table === undefined ? name : table;
      const qualified = schema ? `${schema}.${owner}` : owner;
      const made = node(NODE_KIND[object.kind], name, table === undefined ? qualified : `${qualified}::${name}`, start, end, signature);
      // For the resolver: of two such, the first is the table (frameworks/sql.ts).
      return ifMissing ? { ...made, decorators: [IF_NOT_EXISTS] } : made;
    });
    for (const { id } of nodes) edges.push({ source: file.id, target: id, kind: 'contains' });

    const unresolvedReferences = references.map(({ from, name, call, at }): UnresolvedReference => {
      const { line, column } = position(at);
      return { fromNodeId: (nodes[from] ?? file).id, referenceName: name, referenceKind: call ? 'calls' : 'references', line, column };
    });
    return { nodes: [file, ...nodes], edges, unresolvedReferences, errors: [], durationMs: Date.now() - began };
  }
}
