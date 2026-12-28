/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { readKeywordSource } from '../extract-files.js';
import { writeText } from '../generated-files.js';
import { forEachInput } from '../io.js';
import {
  MANIFEST_SUFFIX,
  manifestText,
  mergeManifest,
} from '../keyword-manifest.js';
import { KeywordInventory, namespaces } from '../model.js';
import { readPackageMetadata } from '../package-metadata.js';
import { DECLARATION_FILE } from '../source-id.js';
import { runAction } from './args.js';

// Only inspect the declared store tree. Bazel may materialize individual
// files as symlinks in a sandbox. Never descend into linked directories.
const collectPackage = async (root: string, inventory: KeywordInventory) => {
  const pkg = await readPackageMetadata(join(root, 'package.json'));
  if (pkg.keywordified !== true) return;
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop()!;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (DECLARATION_FILE.test(entry.name))
        inventory.merge(await readKeywordSource(path));
    }
  }
};

await runAction(async (output, files) => {
  const inventory = new KeywordInventory();
  let npm = false;

  // Read the mode marker in input order, before scheduling concurrent reads.
  async function* inputs() {
    for await (const file of files) {
      if (file === '--npm') npm = true;
      else yield { file, npm };
    }
  }

  await forEachInput(inputs(), async ({ file, npm }) => {
    if (npm) await collectPackage(file, inventory);
    else if (file.endsWith(MANIFEST_SUFFIX))
      await mergeManifest(file, inventory);
    else inventory.merge(await readKeywordSource(file));
  });

  const { keywords } = inventory;
  if (!npm) return writeText(output, manifestText(keywords));

  // Bazel expands only the files in this output tree into downstream args.
  await mkdir(output, { recursive: true });
  if (namespaces.some((name) => keywords[name].size))
    await writeText(join(output, 'npm.keywords.jsonl'), manifestText(keywords));
});
