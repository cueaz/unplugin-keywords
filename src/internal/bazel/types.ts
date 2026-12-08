/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import * as path from 'node:path';
import { forEachInput, readText } from '../io.js';
import { KeywordInventory, limits, namespaces } from '../model.js';
import { writeDeclarations } from '../typegen.js';
import { runAction } from './args.js';

const mergeManifest = async (
  file: string,
  inventory: KeywordInventory,
): Promise<void> => {
  const data: unknown = JSON.parse(await readText(file, limits.sourceSetBytes));
  if (
    typeof data !== 'object' ||
    data === null ||
    Array.isArray(data) ||
    Object.keys(data).length !== namespaces.length
  )
    throw new Error(`Invalid keyword manifest: ${file}`);
  for (const ns of namespaces) {
    const keys = (data as Record<string, unknown>)[ns];
    if (!Object.hasOwn(data, ns) || !Array.isArray(keys)) {
      throw new Error(`Invalid keyword manifest: ${file}`);
    }
    for (const key of keys as unknown[]) inventory.add(ns, key);
  }
};

await runAction(async ([output, ...files]) => {
  if (!output || path.basename(output) !== 'package.json') {
    throw new Error('Expected the generated declaration package.json.');
  }
  const inventory = new KeywordInventory();
  await forEachInput(new Set(files), (file) => mergeManifest(file, inventory));
  await writeDeclarations(path.dirname(output), inventory.keywords);
});
