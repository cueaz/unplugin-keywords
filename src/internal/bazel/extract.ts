/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { readKeywordSource } from '../extract-files.js';
import { forEachInput, writeText } from '../io.js';
import {
  manifestSuffix,
  manifestText,
  mergeManifest,
} from '../keyword-manifest.js';
import { KeywordInventory } from '../model.js';
import { runAction } from './args.js';

await runAction(async (output, files) => {
  const inventory = new KeywordInventory();
  await forEachInput(files, async (file) => {
    if (file.endsWith(manifestSuffix)) await mergeManifest(file, inventory);
    else inventory.merge(await readKeywordSource(file));
  });
  await writeText(output, manifestText(inventory.keywords));
});
