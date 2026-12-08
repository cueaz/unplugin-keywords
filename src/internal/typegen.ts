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
  const declarations: string[] = [];
  const exports: string[] = [];

  for (const keyword of sortedKeywords) {
    const safeName = toSafeVarName(encodeIdentifier(keyword));
    const name = JSON.stringify(keyword);
    const literal =
      mode === 'raw'
        ? name
        : JSON.stringify(`${producerMarker}${mode}/${keyword}`);
    declarations.push(`declare const ${safeName}: ${literal};`);
    exports.push(`  ${safeName} as ${name},`);
  }

  return [...declarations, '', 'export {', ...exports, '};', ''].join('\n');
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
