// Pinned 7.50.1: strict declaration compatibility and the narrow Select fit-resize fix.
// Unknown versions/content fail closed; no skipLibCheck or unverified runtime changes.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const root = 'node_modules/@gravity-ui/uikit';
const pkg = JSON.parse(readFileSync(`${root}/package.json`, 'utf8'));
assert.equal(pkg.version, '7.50.1', 'Review the compatibility patches before upgrading Gravity');
const patches = [
  ['components/types.d.ts', '7e1f8ad584ad423365cf5df1f8d61760e50eea296ecbd5a8b319e082d157899d',
    'className?: string;', 'className?: string | undefined;', 1, '54fea5b0996aabbb7e4ad8976aaba410dd3ed98f16a1056cb76a022c5973c46c'],
  ['components/Slider/types.d.ts', 'a0f9bc62dc1bfd91aacdf3a37257c0966cf4e48b7dc303d1cb8fa4909ad5a008',
    "'rc-slider/lib/Handles/Handle'", "'rc-slider/lib/Handles/Handle.js'", 1, 'e8dd5398f681768e8558df448aaa6431fdcb4e5262f4a499839ec321c4ee7abb'],
  ['components/lab/Menu/Menu.d.ts', '4218af1fdf08c6e64432f29d0630619d66f09f72ff0905c1fdfa75b76f10584f',
    'import("./types")', 'import("./types.js")', 3, '9714522e87da41abbe721aa28feebf21e4a4fb952b927dbcd38f5bb71917a59d'],
  // fit must use each live wrapper-anchor rect. Preserve default/undefined width caching.
  ['components/Select/components/SelectPopup/middlewares.js', '3b6a507355b33adc8d61715d4d388ba9ed9a8d048eae168ace108746278cadd5',
    "typeof width !== 'number' && Boolean", "width !== 'fit' && typeof width !== 'number' && Boolean", 1,
    '08c132dfa0a433557e2f2d83d4710c450547662a9a190cfb0de84fa5ec2a94b8'],
];
const hash = value => createHash('sha256').update(value).digest('hex');
const pending = patches.map(([file, before, from, to, count, after]) => {
  const path = `${root}/build/esm/${file}`, current = readFileSync(path, 'utf8');
  if (hash(current) === after) return null;
  assert.equal(hash(current), before, `Unexpected source: ${file}`);
  assert.equal(current.split(from).length - 1, count);
  const next = current.replaceAll(from, to);
  assert.equal(hash(next), after, `Unexpected patch result: ${file}`);
  return { path, next };
});
// Validate all files before changing any, so partial/unknown packages are never silently accepted.
for (const patch of pending) if (patch) writeFileSync(patch.path, patch.next);
