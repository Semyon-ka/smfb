import { startServer } from './v71-rehearsal-entry.js';

if (import.meta.main && (process.argv.length !== 2 || Object.keys(process.env).some(key => /^CM_PROFILE$/i.test(key)))) {
  console.error('API_START_FAILED');
  process.exitCode = 1;
} else {
  // Preserve the entry used by the legacy manifest-bound launcher.
  await startServer();
}
