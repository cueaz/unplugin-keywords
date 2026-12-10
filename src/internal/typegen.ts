/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { join } from 'node:path';
import { KeywordError } from './diagnostics.js';
import { encodeIdentifier, toSafeVarName } from './encode.js';
import { writeText } from './io.js';
import {
  type KeywordSet,
  limits,
  namespaces,
  producerMarker,
} from './model.js';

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
  const files = namespaces.map((ns) => ({
    path: join(directory, declarationEntries[ns]),
    text: generateTypeDeclaration(keywords[ns], ns),
  }));
  const manifest = `${JSON.stringify(metadata)}\n`;
  const size = files.reduce(
    (bytes, file) => bytes + Buffer.byteLength(file.text),
    Buffer.byteLength(manifest),
  );
  if (size > limits.sourceSetBytes) {
    throw new KeywordError(
      'INPUT_LIMIT',
      'Generated declaration package exceeds the byte limit.',
    );
  }
  const writes = await Promise.allSettled(
    files.map((file) => writeText(file.path, file.text)),
  );
  for (const result of writes) {
    if (result.status === 'rejected') throw result.reason;
  }
  await writeText(join(directory, 'package.json'), manifest);
};
