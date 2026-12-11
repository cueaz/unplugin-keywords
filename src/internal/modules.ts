/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { KeywordError } from './diagnostics.js';
import { encodeIdentifier } from './encode.js';
import { assertKeyword, type KeywordSet, type Namespace } from './model.js';

export const keywordRoute = (namespace: Namespace, key: string): string =>
  `${namespace === 'local' ? '~keywords-internal' : `~keywords-internal/${namespace}`}/_/${encodeIdentifier(key)}`;

const groupedRoute = (
  kind: 'dev' | 'group' | 'table',
  namespace: Namespace,
  keys: Iterable<string>,
): string =>
  `~keywords-internal/${kind}/${namespace}/${[...new Set(keys)]
    .sort()
    .map((key) => `~${encodeIdentifier(key)}`)
    .join('')}`;

export const developmentRoute = (
  namespace: Namespace,
  keys: Iterable<string>,
): string => groupedRoute('dev', namespace, keys);
export const keywordGroupRoute = (
  namespace: Namespace,
  keys: Iterable<string>,
  table = false,
): string => groupedRoute(table ? 'table' : 'group', namespace, keys);
export const groupExportName = (index: number): string => `v${index}`;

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
  | {
      namespace: Namespace;
      keys: readonly string[];
      numbered?: true;
      table?: true;
    };

export const addBinding = (keys: KeywordSet, binding: KeywordBinding): void => {
  const set = keys[binding.namespace];
  if ('keyword' in binding) set.add(binding.keyword);
  else for (const key of binding.keys) set.add(key);
};

export const renderBinding = (
  route: KeywordBinding,
  value: (namespace: Namespace, key: string) => string,
): string => {
  if ('keyword' in route)
    return `const v = ${value(route.namespace, route.keyword)};\nexport { v as default };\n`;
  if (route.table)
    return `const v = [${route.keys.map((key) => value(route.namespace, key)).join(',')}];\nexport { v as default };\n`;
  if (route.numbered)
    return route.keys
      .map(
        (key, index) =>
          `export const ${groupExportName(index)} = ${value(route.namespace, key)};\n`,
      )
      .join('');
  return (
    route.keys
      .map(
        (key, index) =>
          `const v${index} = ${value(route.namespace, key)};\nexport { v${index} as ${JSON.stringify(key)} };\n`,
      )
      .join('') || 'export {};\n'
  );
};

export const parseKeywordBinding = (
  id: string,
  development: boolean,
): KeywordBinding | null => {
  const match =
    /^~keywords-internal\/(dev|group|table)\/(local|public|raw)\/([^/\r\n]*)$/.exec(
      id,
    );
  if (match && (match[1] !== 'dev' || development)) {
    const encoded = match[3]!;
    if (encoded && !encoded.startsWith('~')) {
      throw new KeywordError('INVALID_MODULE', 'Noncanonical keyword route.');
    }
    const keys: string[] = [];
    for (let start = 1; start <= encoded.length; ) {
      const separator = encoded.indexOf('~', start);
      const end = separator < 0 ? encoded.length : separator;
      const key = readKey(encoded.slice(start, end));
      const previous = keys.at(-1);
      if (previous !== undefined && previous >= key) {
        throw new KeywordError('INVALID_MODULE', 'Noncanonical keyword route.');
      }
      keys.push(key);
      start = end + 1;
    }
    if (match[1] !== 'dev' && keys.length < 2)
      throw new KeywordError('INVALID_MODULE', 'Noncanonical keyword route.');
    return {
      namespace: match[2] as Namespace,
      keys,
      ...(match[1] === 'group' && { numbered: true }),
      ...(match[1] === 'table' && { table: true }),
    };
  }
  const binding = parseKeywordModule(id);
  return binding?.keyword === undefined
    ? null
    : { namespace: binding.namespace, keyword: binding.keyword };
};
