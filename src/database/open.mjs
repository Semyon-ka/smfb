import Database from 'better-sqlite3';

/** @param {string} path */
export function openDatabase(path, { initialize = false } = {}) {
  const db = new Database(path, { timeout: 5000, fileMustExist: !initialize });
  try {
    const version = db.prepare('select sqlite_version() as version').get().version;
    // Fail closed if an unexpected binary is installed; patch updates need revalidation.
    if (version !== '3.53.4') throw new Error(`Unexpected SQLite ${version}; expected tested 3.53.4`);
    if (initialize) db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = FULL');
    db.pragma('busy_timeout = 5000');
    if (db.pragma('journal_mode', { simple: true }) !== 'wal' || db.pragma('foreign_keys', { simple: true }) !== 1 || db.pragma('synchronous', { simple: true }) !== 2 || db.pragma('busy_timeout', { simple: true }) !== 5000) throw new Error('Unsafe database settings');
    return db;
  } catch (error) { db.close(); throw error; }
}
