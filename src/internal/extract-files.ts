/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import pLimit from 'p-limit';
import { readText } from './io.js';
import { type KeywordSet, mergeKeywords } from './model.js';
import { extractSourceKeywords } from './transform.js';

export const EXTENSIONS = /\.(?:[cm]?[jt]s|[jt]sx|svelte)$/;
export const DECLARATION = /\.d\.[cm]?ts$/;

export const extractFiles = async (
  files: readonly string[],
): Promise<KeywordSet> => {
  const limit = pLimit(16);
  const sets = await limit.map(new Set(files), async (file) => {
    if (!EXTENSIONS.test(file))
      throw new Error(`Unsupported keyword source: ${file}`);
    return extractSourceKeywords(
      await readText(file),
      file,
      DECLARATION.test(file),
    );
  });
  return mergeKeywords(sets);
};
