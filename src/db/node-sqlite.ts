/**
 * Node's built-in `node:sqlite`, loaded in one place, so that a runtime
 * without it, or without all of it that CodeGraph uses, fails with the one
 * explanation that fits: CodeGraph needs Node.js 22.13 or newer, or its own
 * bundled runtime. Any other failure to open a
 * database is SQLite's own, and is reported as such (see ./open-error.ts).
 */

/** The parts of `node:sqlite` CodeGraph uses. */
export interface NodeSqliteModule {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => any;
}

/** `node:sqlite` is missing, could not be loaded, or is too old in this Node.js runtime. */
export class NodeSqliteUnavailableError extends Error {
  constructor(cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `CodeGraph needs Node 22.13 or newer to open an index, and this is Node.js ${process.version} (${reason}).\n` +
        'Install the self-contained CodeGraph release (it bundles a compatible Node), or run on Node 22.13 or newer.',
      { cause }
    );
    this.name = 'NodeSqliteUnavailableError';
  }
}

/** Load `node:sqlite`, or throw {@link NodeSqliteUnavailableError}. */
export function loadNodeSqlite(): NodeSqliteModule {
  let sqlite: NodeSqliteModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    sqlite = require('node:sqlite') as NodeSqliteModule;
  } catch (err) {
    throw new NodeSqliteUnavailableError(err);
  }
  // Node 22.5 to 22.12 have the module, behind a flag, without the SQL
  // functions every connection registers (see WRITER_GUARD).
  if (typeof sqlite.DatabaseSync.prototype.function !== 'function') {
    throw new NodeSqliteUnavailableError(new Error('its node:sqlite cannot register SQL functions'));
  }
  return sqlite;
}
