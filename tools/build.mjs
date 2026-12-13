import { execFileSync } from 'node:child_process';
import { readFileSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import './prepare-ui-library.mjs';
import { withUiLicenses } from './ui-licenses.mjs';

// One local build for Node tests and the browser. No CDN/runtime network or separate UI server.
execFileSync(process.execPath, ['node_modules/typescript/bin/tsc'], { stdio: 'inherit' });
// The reviewed fixed inventory is the only copied asset set. No network and no directory-serving fallback.
const { VISUAL_ASSETS } = await import('../dist/ui/shell/paths.js');
const inventory = JSON.parse(readFileSync('src/ui/tokens/assets/manifest.json', 'utf8'));
assert.deepEqual(inventory.files.map(item => item.file).sort(), VISUAL_ASSETS.map(([file]) => file).sort());
mkdirSync('dist/ui/public/assets', { recursive: true });
for (const [file] of VISUAL_ASSETS) {
  const source = `src/ui/tokens/assets/${file}`;
  assert.equal(createHash('sha256').update(readFileSync(source)).digest('hex'), inventory.files.find(item => item.file === file).sha256, file);
  copyFileSync(source, `dist/ui/public/assets/${file}`);
}
const bundled = withUiLicenses(await build({ entryPoints: ['src/ui/shell/main.tsx'], outfile: 'dist/ui/public/shell.js', bundle: true,
  platform: 'browser', format: 'esm', target: ['es2022'], jsx: 'automatic', minify: true,
  write: false, metafile: true,
  external: VISUAL_ASSETS.map(([file]) => `/app/assets/${file}`),
  define: { 'process.env.NODE_ENV': '"production"' }, legalComments: 'inline', sourcemap: false }));
for (const output of bundled.outputFiles) writeFileSync(output.path, output.text);
