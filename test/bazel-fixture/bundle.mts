/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { rolldown } from 'rolldown';
import { rollup } from 'rollup';
import rolldownKeywords from 'unplugin-keywords/rolldown';
import rollupKeywords from 'unplugin-keywords/rollup';

const [input, rolldownFile, rolldownMap, rollupFile, rollupMap] = process.argv
  .slice(2)
  .map((file) => resolve(file));
if (!input || !rolldownFile || !rolldownMap || !rollupFile || !rollupMap) {
  throw new Error(
    'Expected the entry point and bundle and map paths for each adapter.',
  );
}
const options = { isDev: false, secret: 'bazel-fixture-seed' };

const writeBundle = async (
  bundle: Awaited<ReturnType<typeof rolldown | typeof rollup>>,
  file: string,
) => {
  try {
    await bundle.write({ format: 'es', file });
  } finally {
    await bundle.close();
  }
};

await writeBundle(
  await rolldown({
    input,
    // Keep execution-root paths out of the unminified release artifact.
    experimental: { attachDebugInfo: 'none' },
    plugins: [rolldownKeywords({ ...options, exportMap: rolldownMap })],
  }),
  rolldownFile,
);
await writeBundle(
  await rollup({
    input,
    plugins: [
      {
        name: 'fixture-resolution',
        resolveId(id, importer) {
          return importer && (id === 'fixture-facade' || id === 'fixture-core')
            ? createRequire(importer).resolve(id)
            : null;
        },
      },
      rollupKeywords({ ...options, exportMap: rollupMap }),
    ],
  }),
  rollupFile,
);

if (existsSync('node_modules/~keywords')) {
  throw new Error('The bundle action wrote an undeclared declaration package.');
}
