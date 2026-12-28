/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import * as path from 'node:path';

import { forEachInput } from '../io.js';
import { mergeManifest } from '../keyword-manifest.js';
import { KeywordInventory } from '../model.js';
import { writeDeclarations } from '../typegen.js';
import { runAction } from './args.js';

await runAction(async (output, files) => {
  if (path.basename(output) !== 'package.json') {
    throw new Error('Expected the generated declaration package.json.');
  }
  const inventory = new KeywordInventory();
  await forEachInput(files, (file) => mergeManifest(file, inventory));
  await writeDeclarations(path.dirname(output), inventory.keywords);
});
