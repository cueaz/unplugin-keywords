/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { forEachInput, readText } from './io.js';
import { KeywordInventory, type KeywordSet } from './model.js';
import { extractSourceKeywords } from './transform.js';

export const EXTENSIONS = /\.(?:[cm]?[jt]s|[jt]sx)$/;
export const DECLARATION = /\.d\.[cm]?ts$/;

export const readKeywordSource = async (file: string): Promise<KeywordSet> => {
  if (!EXTENSIONS.test(file)) {
    throw new Error(`Unsupported keyword source: ${file}`);
  }
  const published = DECLARATION.test(file);
  return extractSourceKeywords(
    await readText(file, { skipUnmarkedLargeSource: !published }),
    file,
    published,
  );
};

export const extractFiles = async (
  files: readonly string[],
): Promise<KeywordSet> => {
  const inventory = new KeywordInventory();
  await forEachInput(new Set(files), async (file) => {
    inventory.merge(await readKeywordSource(file));
  });
  return inventory.keywords;
};
