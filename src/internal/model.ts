/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { KeywordError, type SourceLocation } from './diagnostics.js';

export const namespaces = ['local', 'public', 'raw'] as const;
export type Namespace = (typeof namespaces)[number];
export type KeywordSet = Record<Namespace, Set<string>>;

export interface ObjectKeyword {
  readonly namespace: Exclude<Namespace, 'raw'>;
  readonly key: string;
}

export interface ObjectPropertyCheck {
  readonly fixed: readonly string[];
  readonly keywords: readonly ObjectKeyword[];
  readonly location: SourceLocation;
}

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

export class KeywordInventory {
  readonly keywords = emptyKeywords();
  #count = 0;
  #units = 0;

  add(namespace: Namespace, key: unknown): void {
    assertKeyword(key);
    const target = this.keywords[namespace];
    if (target.has(key)) return;
    const units = this.#units + key.length;
    if (this.#count >= limits.keywordCount || units > limits.keywordTextUnits) {
      throw new KeywordError(
        'INPUT_LIMIT',
        'Keyword inventory exceeds the limit.',
      );
    }
    this.#count++;
    this.#units = units;
    target.add(key);
  }

  merge(keys: KeywordSet): void {
    for (const namespace of namespaces) {
      for (const key of keys[namespace]) this.add(namespace, key);
    }
  }
}

export const mergeKeywords = (sets: Iterable<KeywordSet>): KeywordSet => {
  const inventory = new KeywordInventory();
  for (const keys of sets) inventory.merge(keys);
  return inventory.keywords;
};
