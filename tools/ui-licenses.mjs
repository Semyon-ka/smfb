// Reviewed pinned browser dependencies only. No network, routes or runtime changes.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const inventory = {
  '@gravity-ui/uikit': ['7.50.1', 'LICENSE'], '@bem-react/classname': ['1.8.0', null],
  lodash: ['4.18.1', 'LICENSE'], react: ['19.3.0', 'LICENSE'], 'react-dom': ['19.3.0', 'LICENSE'],
  scheduler: ['0.28.0', 'LICENSE'], 'use-sync-external-store': ['1.7.0', 'LICENSE'],
  '@floating-ui/core': ['1.8.0', 'LICENSE'], '@floating-ui/dom': ['1.8.0', 'LICENSE'],
  '@floating-ui/react': ['0.27.20', 'LICENSE'], '@floating-ui/react-dom': ['2.1.9', 'LICENSE'],
  '@floating-ui/utils': ['0.2.12', 'LICENSE'], '@gravity-ui/i18n': ['1.8.0', 'LICENSE'],
  '@gravity-ui/icons': ['2.22.0', 'LICENSE'], '@hello-pangea/dnd': ['18.0.1', 'LICENSE'],
  '@babel/runtime': ['7.29.7', 'LICENSE'], 'css-box-model': ['1.2.1', 'LICENSE'],
  'memoize-one': ['5.2.1', 'LICENSE'], 'raf-schd': ['4.0.3', 'LICENSE'],
  'react-redux': ['9.3.0', 'LICENSE.md'], redux: ['5.0.1', 'LICENSE.md'],
  'react-virtualized-auto-sizer': ['1.0.26', 'LICENSE.md'], 'react-window': ['1.8.11', 'LICENSE.md'],
  tabbable: ['6.5.0', 'LICENSE'], 'tiny-invariant': ['1.3.3', 'LICENSE'],
};

export function withUiLicenses(result) {
  assert.ok(result.metafile, 'UI license inventory requires an actual bundler metafile');
  return { ...result, outputFiles: result.outputFiles.map(output => {
    const metadata = Object.entries(result.metafile.outputs).find(([path]) => resolve(path) === output.path)?.[1];
    assert.ok(metadata, 'Missing output metadata');
    const roots = new Set(Object.entries(metadata.inputs).filter(([, value]) => value.bytesInOutput > 0)
      .map(([path]) => path.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1]).filter(Boolean));
    const notices = new Map();
    for (const root of [...roots].sort()) {
      const pkg = JSON.parse(readFileSync(`${root}/package.json`, 'utf8'));
      const entry = inventory[pkg.name];
      assert.ok(entry, `Unreviewed UI dependency license: ${pkg.name}`);
      assert.equal(pkg.version, entry[0], `Review UI license inventory before upgrading ${pkg.name}`);
      let text = entry[1] ? readFileSync(`${root}/${entry[1]}`, 'utf8') :
        readFileSync('tools/licenses/MPL-2.0-classname.txt', 'utf8') +
        '\nUnmodified @bem-react/classname source is available under MPL-2.0 at:\n' +
        'https://github.com/bem/bem-react/blob/a6f87639c7540bde7864f4c25a0e125ce9296f28/packages/classname/classname.ts\n';
      if (pkg.name === '@hello-pangea/dnd') text += '\n' + readFileSync('tools/licenses/Apache-2.0.txt', 'utf8');
      const names = notices.get(text) ?? new Set(); names.add(`${pkg.name}@${pkg.version}`); notices.set(text, names);
    }
    const banner = notices.size ? '/*! Third-party notices (not the application license):\n' +
      [...notices].map(([text, names]) => [...names].join(', ') + '\n' + text).join('\n').replaceAll('*/', '* /') + '\n*/\n' : '';
    return { ...output, text: banner + output.text };
  }) };
}
