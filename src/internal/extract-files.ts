/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { forEachInput, readText } from './io.js';
import { KeywordInventory, type KeywordSet } from './model.js';
import { extractSourceKeywords } from './transform.js';

export const EXTENSIONS = /\.(?:[cm]?[jt]s|[jt]sx|svelte)$/;
export const DECLARATION = /\.d\.[cm]?ts$/;

export const extractFiles = async (
  files: readonly string[],
): Promise<KeywordSet> => {
  const inventory = new KeywordInventory();
  await forEachInput(new Set(files), async (file) => {
    if (!EXTENSIONS.test(file))
      throw new Error(`Unsupported keyword source: ${file}`);
    inventory.merge(
      await extractSourceKeywords(
        await readText(file),
        file,
        DECLARATION.test(file),
      ),
    );
  });
  return inventory.keywords;
};
