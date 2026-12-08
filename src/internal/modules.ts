/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { KeywordError } from './diagnostics.js';
import { encodeIdentifier } from './encode.js';
import { assertKeyword, limits, type Namespace } from './model.js';

export const keywordModule = (namespace: Namespace): string =>
  namespace === 'local' ? '~keywords' : `~keywords/${namespace}`;

export const keywordRoute = (namespace: Namespace, key: string): string =>
  `${namespace === 'local' ? '~keywords-internal' : `~keywords-internal/${namespace}`}/_/${encodeIdentifier(key)}`;

export const developmentRoute = (
  namespace: Namespace,
  keys: Iterable<string>,
): string =>
  `~keywords-internal/dev/${namespace}/${[...new Set(keys)]
    .sort()
    .map((key) => `~${encodeIdentifier(key)}`)
    .join('')}`;

export const isKeywordModule = (id: string): boolean =>
  id === '~keywords' ||
  id.startsWith('~keywords/') ||
  id === '~keywords-internal' ||
  id.startsWith('~keywords-internal/');

export const parseKeywordModule = (
  id: string,
): { namespace: Namespace; keyword?: string } | null => {
  if (id === '~keywords') return { namespace: 'local' };
  if (id === '~keywords/public') return { namespace: 'public' };
  if (id === '~keywords/raw') return { namespace: 'raw' };
  if (!isKeywordModule(id)) return null;
  const match = /^~keywords-internal(?:\/(public|raw))?\/_\/(.*)$/.exec(id);
  if (!match)
    throw new KeywordError('INVALID_MODULE', 'Unknown keyword module.');
  return {
    namespace: (match[1] ?? 'local') as Namespace,
    keyword: readKey(match[2]!),
  };
};

const readKey = (encoded: string): string => {
  if (encoded.length > limits.keywordUnits * 5) {
    throw new KeywordError('INPUT_LIMIT', 'Keyword exceeds the limit.');
  }
  let keyword = '';
  for (let i = 0; i < encoded.length; ) {
    const c = encoded[i++]!;
    if (/[A-Za-z0-9_]/.test(c)) keyword += c;
    else if (c === '$' && encoded[i] === '$') {
      keyword += '$';
      i++;
    } else if (c === '$' && /^[a-f0-9]{4}$/.test(encoded.slice(i, i + 4))) {
      keyword += String.fromCharCode(
        Number.parseInt(encoded.slice(i, i + 4), 16),
      );
      i += 4;
    } else
      throw new KeywordError('INVALID_MODULE', 'Noncanonical keyword route.');
  }
  assertKeyword(keyword);
  if (encodeIdentifier(keyword) !== encoded)
    throw new KeywordError('INVALID_MODULE', 'Noncanonical keyword route.');
  return keyword;
};

export type KeywordBinding =
  | { namespace: Namespace; keyword: string }
  | { namespace: Namespace; keys: readonly string[] };

export const parseKeywordBinding = (
  id: string,
  development: boolean,
): KeywordBinding | null => {
  if (development) {
    const match =
      /^~keywords-internal\/dev\/(local|public|raw)\/([^/\r\n]*)$/.exec(id);
    if (match) {
      const encoded = match[2]!;
      if (encoded.length > limits.keywordTextUnits * 5 + limits.keywordCount) {
        throw new KeywordError(
          'INPUT_LIMIT',
          'Keyword module exceeds the limit.',
        );
      }
      if (encoded && !encoded.startsWith('~')) {
        throw new KeywordError('INVALID_MODULE', 'Noncanonical keyword route.');
      }
      const keys: string[] = [];
      let units = 0;
      for (let start = 1; start <= encoded.length; ) {
        const separator = encoded.indexOf('~', start);
        const end = separator < 0 ? encoded.length : separator;
        const key = readKey(encoded.slice(start, end));
        units += key.length;
        if (
          keys.length >= limits.keywordCount ||
          units > limits.keywordTextUnits
        ) {
          throw new KeywordError(
            'INPUT_LIMIT',
            'Keyword module exceeds the limit.',
          );
        }
        const previous = keys.at(-1);
        if (previous !== undefined && previous >= key) {
          throw new KeywordError(
            'INVALID_MODULE',
            'Noncanonical keyword route.',
          );
        }
        keys.push(key);
        start = end + 1;
      }
      return { namespace: match[1] as Namespace, keys };
    }
  }
  const binding = parseKeywordModule(id);
  return binding?.keyword === undefined
    ? null
    : { namespace: binding.namespace, keyword: binding.keyword };
};
