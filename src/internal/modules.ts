/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { KeywordError } from './diagnostics.js';
import { encodeIdentifier } from './encode.js';
import { assertKeyword, type Namespace } from './model.js';

export const keywordModule = (namespace: Namespace): string =>
  namespace === 'local' ? '~keywords' : `~keywords/${namespace}`;

export const keywordRoute = (namespace: Namespace, key: string): string =>
  `${namespace === 'local' ? '~keywords-internal' : `~keywords-internal/${namespace}`}/_/${encodeIdentifier(key)}`;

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
  const encoded = match[2]!;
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
  return { namespace: (match[1] ?? 'local') as Namespace, keyword };
};
