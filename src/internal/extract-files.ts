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
import { extractSourceKeywords, keywordCandidate } from './transform.js';

export const readKeywordSource = async (
  file: string,
  componentRoot?: string,
): Promise<KeywordSet> => {
  if (componentFile.test(file)) {
    const text = await readText(file, { skipUnmarkedLargeSource: true });
    if (!componentRoot && keywordCandidate.test(text))
      throw new KeywordError(
        'INVALID_OPTIONS',
        'Component analysis requires trusted project compilers. Use --components in a trusted workspace.',
        { location: { file } },
      );
    return extractComponentKeywords(
      file,
      text,
      'source',
      componentRoot ?? process.cwd(),
    );
  }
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
  componentRoot?: string,
): Promise<KeywordSet> => {
  const inventory = new KeywordInventory();
  await forEachInput(new Set(files), async (file) => {
    inventory.merge(await readKeywordSource(file, componentRoot));
  });
  return inventory.keywords;
};
