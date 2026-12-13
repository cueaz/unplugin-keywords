/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { join } from 'node:path';
import { publishDeclarations } from './declaration-publication.js';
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

export const writeDeclarations = (
  directory: string,
  keywords: KeywordSet,
): Promise<void> => writeTextSet(directory, declarationFiles(keywords));

export const writeWorkspaceDeclarations = (
  directory: string,
  keywords: KeywordSet,
): Promise<void> =>
  publishDeclarations(directory, () => {
    const files = declarationFiles(keywords);
    files.set(workspaceManifest, manifestText(keywords));
    return writeTextSet(directory, files);
  });

export const writeGraphDeclarations = (
  directory: string,
  keywords: KeywordSet,
): Promise<void> =>
  publishDeclarations(directory, async () => {
    let inventory = new KeywordInventory();
    try {
      await mergeManifest(join(directory, workspaceManifest), inventory);
    } catch (error) {
      if (
        error instanceof KeywordError &&
        (error.code === 'INVALID_MANIFEST' || error.code === 'INVALID_ENCODING')
      ) {
        // The workspace snapshot is optional. Do not preserve any partial
        // entries from a malformed snapshot.
        inventory = new KeywordInventory();
      } else if (!isMissing(error)) throw error;
    }
    inventory.merge(keywords);
    await writeTextSet(directory, declarationFiles(inventory.keywords));
  });
