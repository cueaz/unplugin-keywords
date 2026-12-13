/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { join, resolve } from 'node:path';
import { KeywordError } from './diagnostics.js';
import { encodeIdentifier, toSafeVarName } from './encode.js';
import { isMissing, writeTextSet } from './io.js';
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

const declarationFiles = (keywords: KeywordSet) => {
  const files = new Map<string, string | Iterable<string>>();
  for (const ns of namespaces)
    files.set(declarationEntries[ns], declarationText(keywords[ns], ns));
  files.set('package.json', `${JSON.stringify(metadata)}\n`);
  return files;
};

const workspaceManifest = '.workspace.keywords.jsonl';
const pendingWrites = new Map<string, Promise<void>>();

const serializeWrites = async (
  directory: string,
  write: () => Promise<void>,
): Promise<void> => {
  const key = resolve(directory);
  const previous = pendingWrites.get(key) ?? Promise.resolve();
  const current = previous.then(write, write);
  pendingWrites.set(key, current);
  try {
    await current;
  } finally {
    if (pendingWrites.get(key) === current) pendingWrites.delete(key);
  }
};

export const writeDeclarations = (
  directory: string,
  keywords: KeywordSet,
): Promise<void> =>
  serializeWrites(directory, () =>
    writeTextSet(directory, declarationFiles(keywords)),
  );

export const writeWorkspaceDeclarations = (
  directory: string,
  keywords: KeywordSet,
): Promise<void> =>
  serializeWrites(directory, () => {
    const files = declarationFiles(keywords);
    files.set(workspaceManifest, manifestText(keywords));
    return writeTextSet(directory, files);
  });

export const writeGraphDeclarations = (
  directory: string,
  keywords: KeywordSet,
): Promise<void> =>
  serializeWrites(directory, async () => {
    let inventory = new KeywordInventory();
    try {
      await mergeManifest(join(directory, workspaceManifest), inventory);
    } catch (error) {
      if (error instanceof KeywordError && error.code === 'INVALID_MANIFEST') {
        // The workspace snapshot is optional. Do not preserve any partial
        // entries from a malformed snapshot.
        inventory = new KeywordInventory();
      } else if (!isMissing(error)) throw error;
    }
    inventory.merge(keywords);
    await writeTextSet(directory, declarationFiles(inventory.keywords));
  });
