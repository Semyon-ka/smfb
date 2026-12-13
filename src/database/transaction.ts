import type { Database } from 'better-sqlite3';

// One synchronous writer transaction. No network, async work or transaction control in work().
export function transaction<T>(db: Database, work: () => T extends PromiseLike<unknown> ? never : T): T {
  if (work.constructor.name === 'AsyncFunction') throw new Error('ASYNC_TRANSACTION');
  if (db.inTransaction) throw new Error('NESTED_TRANSACTION');
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    if (result !== null && (typeof result === 'object' || typeof result === 'function') && 'then' in result) {
      void Promise.resolve(result).catch(() => {});
      throw new Error('ASYNC_TRANSACTION');
    }
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
