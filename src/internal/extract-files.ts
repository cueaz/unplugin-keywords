/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { extractComponentKeywords } from './component-keywords.js';
import { KeywordError } from './diagnostics.js';
import { forEachInput, readText } from './io.js';
import { KeywordInventory, type KeywordSet } from './model.js';
import { componentFile, declarationFile, sourceFile } from './source-id.js';
import { extractSourceKeywords } from './transform.js';

export const readKeywordSource = async (file: string): Promise<KeywordSet> => {
  if (componentFile.test(file))
    return extractComponentKeywords(
      file,
      await readText(file, { skipUnmarkedLargeSource: true }),
    );
  if (!sourceFile.test(file)) {
    throw new KeywordError('INVALID_MODULE', 'Unsupported keyword source.', {
      location: { file },
    });
  }
  const published = declarationFile.test(file);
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
