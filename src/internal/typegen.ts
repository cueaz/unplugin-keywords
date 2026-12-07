/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { join } from 'node:path';
import { encodeIdentifier, toSafeVarName } from './encode.js';
import { writeText } from './io.js';
import { type KeywordSet, namespaces, producerMarker } from './model.js';

export const generateTypeDeclaration = (
  keywords: Set<string>,
  mode: 'local' | 'public' | 'raw' = 'local',
): string => {
  const sortedKeywords = Array.from(keywords).sort();
  const content = [];

  for (const keyword of sortedKeywords) {
    const encoded = encodeIdentifier(keyword);
    const safeName = toSafeVarName(encoded);
    const value =
      mode === 'raw' ? keyword : `${producerMarker}${mode}/${keyword}`;
    content.push(`declare const ${safeName}: ${JSON.stringify(value)};`);
  }
  content.push('');

  content.push('export {');
  for (const keyword of sortedKeywords) {
    const encoded = encodeIdentifier(keyword);
    const safeName = toSafeVarName(encoded);
    content.push(`  ${safeName} as ${JSON.stringify(keyword)},`);
  }
  content.push('};');
  content.push('');

  return content.join('\n');
};

export const declarationEntries = {
  local: 'index.d.ts',
  public: 'public.d.ts',
  raw: 'raw.d.ts',
} as const;

const metadata = {
  private: true,
  type: 'module',
  exports: {
    '.': { types: './index.d.ts' },
    './public': { types: './public.d.ts' },
    './raw': { types: './raw.d.ts' },
  },
};

export const writeDeclarations = async (
  directory: string,
  keywords: KeywordSet,
): Promise<void> => {
  await Promise.all(
    namespaces.map((ns) =>
      writeText(
        join(directory, declarationEntries[ns]),
        generateTypeDeclaration(keywords[ns], ns),
      ),
    ),
  );
  await writeText(
    join(directory, 'package.json'),
    `${JSON.stringify(metadata)}\n`,
  );
};
