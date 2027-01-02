/**
 * SQL names
 *
 * A table or function named in a `.sql` file is the one its database holds at
 * that point, and a repository of migrations writes the same name many times:
 * a function is replaced, a table dropped and created again, two databases
 * (or ten example projects) each have their `users`. The name matcher ranks
 * same-named symbols by how near they are; here the order the files are
 * applied in says which one a name means.
 *
 *   1. The files that make one database: a folder of migrations, taken in the
 *      order of their numbers, or for a loose file the folder it is in.
 *   2. The schema, where one is written: `auth.users` is never `public.users`.
 *   3. In those files, a table as the last CREATE before the statement left
 *      it; a function as its last CREATE OR REPLACE left it, and the same for
 *      a table a function's body names, since both are looked up when it runs.
 *
 * Nothing else answers for SQL (`ownsReference`): a name the project does not
 * define, or that two of its databases do with nothing to choose by, has no
 * edge.
 */

import { POSTGRES_FUNCTIONS } from '../../extraction/sql-statements';
import type { Node } from '../../types';
import type { FrameworkResolver, ResolutionContext } from '../types';

export const sqlResolver: FrameworkResolver = {
  name: 'sql',
  languages: ['sql'],

  detect: (context) => context.getAllFiles().some((file) => /\.sql$/i.test(file)),

  // SQL reads `Users` and `users` as one name, which the filter by exact name does not.
  claimsReference: () => true,
  ownsReference: () => true,

  resolve(ref, context) {
    const cut = ref.referenceName.lastIndexOf('.');
    const schema = cut < 0 ? null : ref.referenceName.slice(0, cut).toLowerCase();
    const called = ref.referenceKind === 'calls';
    const named = definitionsNamed(ref.referenceName.slice(cut + 1), context);
    const definitions = called ? named.function : named.struct;
    if (definitions.length === 0) return null;
    const here = databaseOf(ref.filePath);
    const key = `${called} ${here.numbered} ${schema} ${here.folder}`;
    let found = named.found.get(key);
    if (found === undefined) named.found.set(key, (found = inDatabase(definitions, here, schema)));
    if (!found) return null;
    // `now()` is PostgreSQL's own, which comes before every schema of the search
    // path: a project's `test_overrides.now` is called by its whole name alone.
    if (called && found.confidence === OTHER_SCHEMA && POSTGRES_FUNCTIONS.has(ref.referenceName.toLowerCase())) return null;

    const late = called || context.getNodeById?.(ref.fromNodeId)?.kind === 'function' || found.database.folder !== here.folder;
    const target = late ? found.last : found.at(orderOf(ref.filePath), ref.line, ref.column);
    if (target.id === ref.fromNodeId && !late) return null;
    return { original: ref, targetNodeId: target.id, confidence: found.confidence, resolvedBy: 'framework' };
  },
};

/** How sure a name without a schema is of the one definition there is, which has one. */
const OTHER_SCHEMA = 0.7;

/** One thing that SQL defines, and where in its database's history. */
interface Definition {
  node: Node;
  /** The schema it is written in; '' for none, and for `public`, which is the same. */
  schema: string;
  database: Database;
  order: string;
}

/** The files applied to one database, in order. */
interface Database {
  folder: string;
  /** The folder is one of numbered migrations, which make a whole database by themselves. */
  numbered: boolean;
}

/** What a name defines, in the order it is applied: functions, and tables and views (`struct`). */
interface Named {
  function: Definition[];
  struct: Definition[];
  /** What `inDatabase` answered, by where the name is looked up from. */
  found: Map<string, Found | null>;
}

/** By the nodes the context hands out for a name, which it drops with its caches. */
const definitionsOf = new WeakMap<Node[], Named>();

function definitionsNamed(name: string, context: ResolutionContext): Named {
  const nodes = context.getSqlDefinitions?.(name.toLowerCase()) ?? [];
  let known = definitionsOf.get(nodes);
  if (!known) {
    known = { function: [], struct: [], found: new Map() };
    for (const node of nodes) {
      if (node.kind !== 'function' && node.kind !== 'struct') continue;
      const cut = node.qualifiedName.length - node.name.length - 1;
      const schema = cut > 0 ? node.qualifiedName.slice(0, cut).toLowerCase() : '';
      known[node.kind].push({ node, schema: schema === 'public' ? '' : schema, database: databaseOf(node.filePath), order: orderOf(node.filePath) });
    }
    const before = (a: Definition, b: Definition): number =>
      compare(a.order, b.order) || a.node.startLine - b.node.startLine || a.node.startColumn - b.node.startColumn;
    known.function.sort(before);
    known.struct.sort(before);
    definitionsOf.set(nodes, known);
  }
  return known;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The folder whose files a file is applied with. A migration is a numbered
 * file (`0002_orders.sql`, `V2__orders.sql`) or a numbered folder of its own
 * (`2024-01-05-213000_orders/up.sql`).
 */
function databaseOf(filePath: string): Database {
  const parts = filePath.split('/');
  let numbered = /^(?:V|U)?\d/i.test(parts.pop()!);
  while (parts.length > 0 && /^\d/.test(parts[parts.length - 1]!)) {
    parts.pop();
    numbered = true;
  }
  return { folder: parts.join('/'), numbered };
}

/** A path as text that sorts in the order it is applied in: 9 before 10, and what undoes a migration after it. */
function orderOf(filePath: string): string {
  return filePath.replace(/\d+/g, (digits) => digits.padStart(20, '0')).replace(/down(?=\.sql$)/i, 'up~');
}

/** How many folders two paths share from the top. */
function shared(a: string, b: string): number {
  if (a === b) return Infinity;
  const left = a.split('/'), right = b.split('/');
  let n = 0;
  while (n < left.length && n < right.length && left[n] === right[n]) n++;
  return n;
}

interface Found {
  database: Database;
  confidence: number;
  /** What the name means once every file is applied. */
  last: Node;
  /** What it means to a statement at this place. */
  at(order: string, line: number, column: number): Node;
}

/** The definitions of the database a name in `here` is looked up in, or null when nothing says which. */
function inDatabase(definitions: Definition[], here: Database, schema: string | null): Found | null {
  let candidates = definitions.filter((d) => schema === null || d.schema === (schema === 'public' ? '' : schema));
  if (candidates.length === 0) return null;
  let confidence = 0.95;

  if (candidates.some((d) => d.database.folder !== here.folder)) {
    const own = candidates.filter((d) => d.database.folder === here.folder);
    if (own.length > 0) candidates = own;
    else {
      // Migrations make a database by themselves, with what lies beside them at
      // most: the same table in another project's folder is another table.
      const beside = here.folder.slice(0, Math.max(0, here.folder.lastIndexOf('/')));
      const near = candidates.map((d) => (here.numbered && beside && !`${d.database.folder}/`.startsWith(`${beside}/`) ? -1 : shared(d.database.folder, here.folder)));
      const nearest = Math.max(...near);
      if (nearest < 0) return null;
      candidates = candidates.filter((_, i) => near[i] === nearest);
      // A folder of migrations over a dump or a fixture as near.
      const migrated = new Set(candidates.filter((d) => d.database.numbered).map((d) => d.database.folder));
      if (migrated.size > 0) candidates = candidates.filter((d) => migrated.has(d.database.folder));
      if (candidates.some((d) => d.database.folder !== candidates[0]!.database.folder)) return null;
      confidence = 0.8;
    }
  }
  if (schema === null && candidates.some((d) => d.schema !== candidates[0]!.schema)) {
    // No schema is written: `public`, unless the search path says otherwise.
    candidates = candidates.filter((d) => d.schema === '');
    if (candidates.length === 0) return null;
  } else if (schema === null && candidates[0]!.schema !== '') confidence = OTHER_SCHEMA;

  // `IF NOT EXISTS` where one exists makes nothing.
  const made = candidates.filter((d, i) => i === 0 || !d.node.decorators?.includes('IF NOT EXISTS'));
  return {
    database: made[0]!.database,
    confidence,
    last: made[made.length - 1]!.node,
    at(order, line, column) {
      let low = 0, high = made.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        const d = made[middle]!;
        const difference = compare(d.order, order) || d.node.startLine - line || d.node.startColumn - column;
        if (difference <= 0) low = middle + 1;
        else high = middle;
      }
      return made[Math.max(0, low - 1)]!.node;
    },
  };
}
