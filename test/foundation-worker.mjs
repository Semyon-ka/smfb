import { openDatabase } from '../src/database/open.mjs';
import { migrate, migrations } from '../dist/database/migrate.js';
const [path, mode] = process.argv.slice(2);
const db = openDatabase(path);
const custom = [migrations[0], { ...migrations[1], sql: migrations[1].sql + '\nSELECT migration_checkpoint();' }];
const park = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
if (mode === 'before_commit' || mode === 'after_commit') {
  db.function('migration_checkpoint', () => { if (mode === 'before_commit') { process.send({ phase: mode }); park(); } return 0; });
  migrate(db, custom);
  if (mode === 'after_commit') { process.send({ phase: mode }); park(); }
  db.close(); process.disconnect();
} else if (mode === 'hold') {
  // Hold the actual writer lock across IPC so the other process demonstrably contends.
  db.exec('BEGIN IMMEDIATE');
  process.send({ phase: 'holding' });
  process.once('message', () => { db.exec('ROLLBACK'); migrate(db); db.close(); process.disconnect(); });
} else if (mode === 'contend') {
  process.on('message', (message) => {
    if (message === 'start') {
      db.pragma('busy_timeout=0');
      try { migrate(db); throw new Error('Expected real lock contention'); }
      catch (error) { if (error.code !== 'SQLITE_BUSY') throw error; }
      process.send({ phase: 'contended' });
    } else {
      db.pragma('busy_timeout=5000');
      const applied = migrate(db);
      if (applied.length) throw new Error('Duplicate migration applied');
      db.close(); process.disconnect();
    }
  });
}
