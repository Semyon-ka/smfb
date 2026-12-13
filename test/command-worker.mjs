import { existsSync } from 'node:fs';
import { openDatabase } from '../src/database/open.mjs';
import { definition, run } from './command-fixture.mjs';

const [path, mode, raw, actorRaw] = process.argv.slice(2);
const db = openDatabase(path), input = JSON.parse(raw), actor = JSON.parse(actorRaw);
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
const park = (phase, releasePath) => {
  process.send({ phase });
  const until = Date.now() + 15000;
  while (!releasePath || !existsSync(releasePath)) {
    if (Date.now() > until) throw new Error('TEST_BARRIER_TIMEOUT');
    pause();
  }
};
if (mode === 'audit_before_commit') {
  db.function('audit_checkpoint', () => { park(mode); return 0; });
  // Connection-local trigger disappears with the killed process; retry needs no test function.
  db.exec('CREATE TEMP TRIGGER audit_barrier AFTER INSERT ON main.command_audit BEGIN SELECT audit_checkpoint(); END');
}
function execute() {
  try {
    const result = run(db, input, actor, definition(() => {
      if (mode === 'before_commit') park(mode);
      if (mode === 'hold') park('holding', path + '.release');
    }));
    if (mode === 'after_commit') park(mode);
    process.send({ phase: 'result', result });
  } catch (error) { process.send({ phase: 'result', error: error.code ?? error.message }); }
}
if (mode === 'contend') {
  process.on('message', m => {
    if (m === 'start') {
      db.pragma('busy_timeout=0'); execute();
      process.send({ phase: 'contended' });
    } else {
      db.pragma('busy_timeout=5000'); execute(); db.close(); process.disconnect();
    }
  });
} else { execute(); db.close(); process.disconnect(); }
