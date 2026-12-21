/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { KeywordError } from './diagnostics.js';
import { MAX_LINE_CHARACTERS, readLines } from './io.js';
import {
  type KeywordInventory,
  type KeywordSnapshot,
  namespaces,
} from './model.js';

export const MANIFEST_SUFFIX = '.keywords.jsonl';

export const mergeManifest = async (
  file: string,
  inventory: KeywordInventory,
): Promise<void> => {
  let lineNumber = 0;
  for await (const line of readLines(file)) {
    lineNumber++;
    try {
      const entry: unknown = JSON.parse(line);
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        (entry[0] !== 'local' && entry[0] !== 'public' && entry[0] !== 'raw')
      )
        throw new Error('Expected a namespace and keyword pair.');
      inventory.add(entry[0], entry[1]);
    } catch (cause) {
      throw new KeywordError(
        'INVALID_MANIFEST',
        'Invalid keyword manifest entry.',
        {
          cause,
          location: { file, line: lineNumber },
        },
      );
    }
  }
};

export function* manifestText(keys: KeywordSnapshot): Generator<string> {
  for (const namespace of namespaces)
    for (const keyword of [...keys[namespace]].sort()) {
      const entry = JSON.stringify([namespace, keyword]);
      if (entry.length > MAX_LINE_CHARACTERS)
        throw new KeywordError(
          'INPUT_LIMIT',
          'A keyword manifest entry exceeds the text buffer budget.',
        );
      yield `${entry}\n`;
    }
}
