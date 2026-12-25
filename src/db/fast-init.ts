import type { SqliteDatabase } from './sqlite-adapter';

/**
 * Take `db` out of WAL for the bulk build of a fresh index: the journal in
 * memory and no fsync. Returns whether it did.
 *
 * SQLite refuses to leave WAL, at once and without the busy wait, while any
 * other connection has the file open, and another process may look at the
 * project at any moment. The connection then stays in WAL, which is as correct
 * and only slower, so a refusal is an answer here and never an error. Each
 * connection asks for itself: what another one was told says nothing about it.
 */
export function leaveWalForFastInit(db: SqliteDatabase): boolean {
  try {
    db.pragma('journal_mode = MEMORY');
  } catch { /* refused: the mode read below says what is in effect */ }
  const left = String(db.pragma('journal_mode', { simple: true })).toLowerCase() === 'memory';
  db.pragma(`synchronous = ${left ? 'OFF' : 'NORMAL'}`);
  return left;
}
