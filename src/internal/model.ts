/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { KeywordError } from './diagnostics.js';

export const namespaces = ['local', 'public', 'raw'] as const;
export type Namespace = (typeof namespaces)[number];
// Consumers of snapshots only enumerate keys. Rebuilding a Set from
// already unique reference-map keys would hash every name again.
export type KeywordSnapshot = Record<
  Namespace,
  readonly string[] | ReadonlySet<string>
>;
export type KeywordSet = Record<Namespace, Set<string>>;

export interface KeywordImportBinding {
  source: string;
  local: string;
  imported: string | null;
  typeOnly: boolean;
}

export interface ObjectKeyword {
  readonly namespace: Exclude<Namespace, 'raw'>;
  readonly key: string;
}

export interface ObjectPropertyGraph<Key = ObjectKeyword> {
  readonly file: string;
  readonly objects: readonly {
    readonly fixed: readonly string[];
    readonly keywords: readonly Key[];
    readonly spreadInto: readonly number[];
    readonly file?: string;
    readonly line?: number;
    readonly column?: number;
  }[];
}

export const PENDING_KEYWORD = /unplugin-keywords:pending:[a-f0-9]{64}/;
export const declarationPrefixes = {
  local: '\0K.',
  public: '\0PK.',
} as const;

export const declarationValue = (namespace: Namespace, key: string): string =>
  namespace === 'raw' ? key : `${declarationPrefixes[namespace]}${key}`;

export const containsDeclarationMarker = (value: string): boolean => {
  return (
    value.includes(declarationPrefixes.local) ||
    value.includes(declarationPrefixes.public)
  );
};

export function assertKeyword(key: unknown): asserts key is string {
  if (
    typeof key !== 'string' ||
    !key.isWellFormed() ||
    PENDING_KEYWORD.test(key) ||
    containsDeclarationMarker(key)
  ) {
    throw new KeywordError(
      'INVALID_KEYWORD',
      'Expected well-formed keyword text without a reserved internal marker.',
    );
  }
}

// Set instances do not survive all host metadata serialization boundaries.
export const keywordSnapshot = (keys: KeywordSet) => ({
  local: [...keys.local],
  public: [...keys.public],
  raw: [...keys.raw],
});

export const emptyKeywords = (): KeywordSet => ({
  local: new Set(),
  public: new Set(),
  raw: new Set(),
});

export class KeywordInventory {
  readonly keywords = emptyKeywords();

  add(namespace: Namespace, key: unknown): void {
    assertKeyword(key);
    this.keywords[namespace].add(key);
  }

  merge(keys: KeywordSnapshot): void {
    for (const namespace of namespaces) {
      for (const key of keys[namespace]) this.add(namespace, key);
    }
  }
}

export const mergeKeywords = (sets: Iterable<KeywordSnapshot>): KeywordSet => {
  const inventory = new KeywordInventory();
  for (const keys of sets) inventory.merge(keys);
  return inventory.keywords;
};
