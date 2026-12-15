/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { join } from 'node:path';
import { readKeywordSource } from '../extract-files.js';
import { forEachInput, writeText } from '../io.js';
import {
  manifestSuffix,
  manifestText,
  mergeManifest,
} from '../keyword-manifest.js';
import { KeywordInventory } from '../model.js';
import { readPackageMetadata } from '../package-metadata.js';
import { runAction } from './args.js';

// Bazel expands declared tree artifacts. Sandbox symlinks and remote
// materialization must yield exactly the same set of declaration inputs.
async function* inputs(files: AsyncIterable<string>) {
  const iter = files[Symbol.asyncIterator]();
  const first = await iter.next();
  if (first.done) return;
  if (first.value === '--npm') {
    const root = await iter.next();
    if (root.done) throw new Error('Expected an npm package tree.');
    const pkg = await readPackageMetadata(join(root.value, 'package.json'));
    if (!pkg.keywordified) return;
  } else {
    yield first.value;
  }
  yield* files;
}

await runAction(async (output, files) => {
  const inventory = new KeywordInventory();
  await forEachInput(inputs(files), async (file) => {
    if (file.endsWith(manifestSuffix)) await mergeManifest(file, inventory);
    else inventory.merge(await readKeywordSource(file));
  });
  await writeText(output, manifestText(inventory.keywords));
});
