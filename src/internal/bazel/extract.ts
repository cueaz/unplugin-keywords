/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { readdir } from 'node:fs/promises';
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
import { declarationFile } from '../source-id.js';
import { runAction } from './args.js';

// Only inspect the declared store tree. Bazel may materialize individual
// files as symlinks in a sandbox. Never descend into linked directories.
async function collectPackage(root: string, inventory: KeywordInventory) {
  const pkg = await readPackageMetadata(join(root, 'package.json'));
  if (pkg.keywordified !== true) return;
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop()!;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (declarationFile.test(entry.name))
        inventory.merge(await readKeywordSource(path));
    }
  }
}

// A single queue bounds concurrency across all packages, including packages
// with many declarations. Tag inputs before handing them to concurrent readers.
async function* inputs(files: AsyncIterable<string>) {
  let npm = false;
  for await (const file of files) {
    if (file === '--npm') npm = true;
    else yield { file, npm };
  }
}

await runAction(async (output, files) => {
  const inventory = new KeywordInventory();
  await forEachInput(inputs(files), async ({ file, npm }) => {
    if (npm) await collectPackage(file, inventory);
    else if (file.endsWith(manifestSuffix))
      await mergeManifest(file, inventory);
    else inventory.merge(await readKeywordSource(file));
  });
  await writeText(output, manifestText(inventory.keywords));
});
