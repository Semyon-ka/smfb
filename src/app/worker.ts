import { bootstrap, localConfiguration } from './bootstrap.js';
import { OutboxWorker, workerStatus } from '../worker/core.js';

// No provider is bundled at this stage. Default --run must not consume/block another module's queued jobs.
// Future approved domain composition supplies a closed, reviewed registry, not runtime plugins from input.
if (process.argv.length !== 3 || !['--check', '--status', '--run'].includes(process.argv[2]!)) {
  console.error('WORKER_CHECK_ONLY');
  process.exitCode = 1;
} else {
  try {
    const { db, context } = bootstrap(localConfiguration());
    try {
      if (process.argv[2] === '--check') console.log(JSON.stringify({ status: 'ready', mode: 'preflight_only', jobsEnabled: false }));
      else if (process.argv[2] === '--status') {
        const status = workerStatus(db, context);
        console.log(JSON.stringify(status));
        if (status.status !== 'running') process.exitCode = 2;
      } else {
        const stop = new AbortController(), cancel = () => stop.abort();
        const message = (value: unknown) => { if (value === 'stop') cancel(); };
        process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
        if (process.send) process.on('message', message);
        try { await new OutboxWorker(db, context).run(stop.signal); }
        catch { console.error('WORKER_RUN_UNAVAILABLE'); process.exitCode = 1; }
        finally {
          process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel);
          process.removeListener('message', message); process.disconnect?.();
        }
      }
    } finally { db.close(); }
  } catch { console.error('WORKER_PREFLIGHT_FAILED'); process.exitCode = 1; }
}
