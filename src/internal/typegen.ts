/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { join } from 'node:path';
import { encodeIdentifier, toSafeVarName } from './encode.js';
import { isMissing, writeText } from './io.js';
import { manifestText, mergeManifest } from './keyword-manifest.js';
import {
  KeywordInventory,
  type KeywordSet,
  namespaces,
  producerMarker,
} from './model.js';

function* declarationText(
  keywords: Set<string>,
  mode: 'local' | 'public' | 'raw' = 'local',
): Generator<string> {
  const sortedKeywords = [...keywords].sort();
  for (const keyword of sortedKeywords) {
    const safeName = toSafeVarName(encodeIdentifier(keyword));
    const name = JSON.stringify(keyword);
    const literal =
      mode === 'raw'
        ? name
        : JSON.stringify(`${producerMarker}${mode}/${keyword}`);
    yield `declare const ${safeName}: ${literal};\n`;
  }
  yield '\nexport {\n';
  for (const keyword of sortedKeywords)
    yield `  ${toSafeVarName(encodeIdentifier(keyword))} as ${JSON.stringify(keyword)},\n`;
  yield '};\n';
}

export const generateTypeDeclaration = (
  keywords: Set<string>,
  mode?: keyof KeywordSet,
): string => [...declarationText(keywords, mode)].join('');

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
  const manifest = `${JSON.stringify(metadata)}\n`;
  const writes = await Promise.allSettled(
    namespaces.map((ns) =>
      writeText(
        join(directory, declarationEntries[ns]),
        declarationText(keywords[ns], ns),
      ),
    ),
  );
  for (const result of writes) {
    if (result.status === 'rejected') throw result.reason;
  }
  await writeText(join(directory, 'package.json'), manifest);
};

const workspaceManifest = '.workspace.keywords.jsonl';

export const writeWorkspaceDeclarations = async (
  directory: string,
  keywords: KeywordSet,
): Promise<void> => {
  await writeText(join(directory, workspaceManifest), manifestText(keywords));
  await writeDeclarations(directory, keywords);
};

export const writeGraphDeclarations = async (
  directory: string,
  keywords: KeywordSet,
): Promise<void> => {
  const inventory = new KeywordInventory();
  try {
    await mergeManifest(join(directory, workspaceManifest), inventory);
  } catch (error) {
    if (!isMissing(error)) throw error;
    return writeDeclarations(directory, keywords);
  }
  inventory.merge(keywords);
  return writeDeclarations(directory, inventory.keywords);
};
