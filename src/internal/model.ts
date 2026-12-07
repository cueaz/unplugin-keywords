/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { KeywordError } from './diagnostics.js';

export const namespaces = ['local', 'public', 'raw'] as const;
export type Namespace = (typeof namespaces)[number];
export type KeywordSet = Record<Namespace, Set<string>>;

export const limits = {
  sourceBytes: 32 * 1024 * 1024,
  sourceSetBytes: 64 * 1024 * 1024,
  keywordCount: 100_000,
  keywordUnits: 16_384,
  keywordTextUnits: 8 * 1024 * 1024,
  staticDepth: 64,
  pathUnits: 32_767,
};

export const producerMarker = '\0unplugin-keywords/';

export function assertKeyword(key: unknown): asserts key is string {
  if (
    typeof key !== 'string' ||
    !key.isWellFormed() ||
    key.includes(producerMarker)
  ) {
    throw new KeywordError(
      'INVALID_KEYWORD',
      'Expected well-formed keyword text without a reserved declaration marker.',
    );
  }
  if (key.length > limits.keywordUnits) {
    throw new KeywordError('INPUT_LIMIT', 'Keyword text exceeds the limit.');
  }
}

export const emptyKeywords = (): KeywordSet => ({
  local: new Set(),
  public: new Set(),
  raw: new Set(),
});

export const mergeKeywords = (sets: Iterable<KeywordSet>): KeywordSet => {
  const result = emptyKeywords();
  let count = 0;
  let units = 0;
  for (const keys of sets) {
    for (const namespace of namespaces) {
      const target = result[namespace];
      for (const key of keys[namespace]) {
        assertKeyword(key);
        if (target.has(key)) continue;
        count++;
        units += key.length;
        if (count > limits.keywordCount || units > limits.keywordTextUnits) {
          throw new KeywordError(
            'INPUT_LIMIT',
            'Keyword inventory exceeds the limit.',
          );
        }
        target.add(key);
      }
    }
  }
  return result;
};
