/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { join } from 'node:path';
import { publishDeclarations } from './declaration-publication.js';
import { KeywordError } from './diagnostics.js';
import { encodeIdentifier, toSafeVarName } from './encode.js';
import { isMissing, readText, writeTextSet, writeTextVersion } from './io.js';
import { manifestText, mergeManifest } from './keyword-manifest.js';
import {
  KeywordInventory,
  type KeywordSet,
  type Namespace,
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

const packageMetadata = (
  paths: Record<Namespace, string>,
  workspace?: string | null,
) =>
  `${JSON.stringify({
    private: true,
    type: 'module',
    exports: {
      '.': { types: paths.local },
      './public': { types: paths.public },
      './raw': { types: paths.raw },
    },
    ...(workspace !== undefined && { keywordWorkspace: workspace }),
  })}\n`;

const declarationFiles = (keywords: KeywordSet) => {
  const files = new Map<string, string | Iterable<string>>();
  for (const ns of namespaces)
    files.set(declarationEntries[ns], declarationText(keywords[ns], ns));
  return files;
};

const workspaceManifest = '.workspace.keywords.jsonl';
export const declarationSnapshots = '.snapshots';

export const writeDeclarations = (
  directory: string,
  keywords: KeywordSet,
): Promise<void> => {
  const files = declarationFiles(keywords);
  files.set(
    'package.json',
    packageMetadata({
      local: './index.d.ts',
      public: './public.d.ts',
      raw: './raw.d.ts',
    }),
  );
  return writeTextSet(directory, files);
};

const publishSnapshot = async (
  directory: string,
  keys: KeywordSet,
  workspace: string | null,
  inventory?: KeywordSet,
): Promise<void> => {
  const store = join(directory, declarationSnapshots);
  const paths = { local: '', public: '', raw: '' };
  for (const namespace of namespaces) {
    const version = await writeTextVersion(
      store,
      '.d.ts',
      declarationText(keys[namespace], namespace),
    );
    paths[namespace] = `./${declarationSnapshots}/${version}`;
  }
  const files = declarationFiles(keys);
  if (inventory) {
    const version = await writeTextVersion(
      store,
      '.jsonl',
      manifestText(inventory),
    );
    workspace = `./${declarationSnapshots}/${version}`;
    files.set(workspaceManifest, manifestText(inventory));
  }
  // A resolver that has read package.json keeps a coherent set of immutable
  // declarations while a later publication updates the package's exports.
  files.set('package.json', packageMetadata(paths, workspace));
  await writeTextSet(directory, files);
};

const committedWorkspace = async (
  directory: string,
): Promise<string | null | undefined> => {
  let metadata: unknown;
  try {
    metadata = JSON.parse(await readText(join(directory, 'package.json')));
  } catch (error) {
    if (isMissing(error) || error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (
    metadata &&
    typeof metadata === 'object' &&
    'keywordWorkspace' in metadata
  )
    return typeof metadata.keywordWorkspace === 'string' &&
      /^\.\/\.snapshots\/[a-f0-9]{64}\.jsonl$/.test(metadata.keywordWorkspace)
      ? metadata.keywordWorkspace
      : null;
  return undefined;
};

export const writeWorkspaceDeclarations = (
  directory: string,
  keywords: KeywordSet,
): Promise<void> =>
  publishDeclarations(directory, () =>
    publishSnapshot(directory, keywords, null, keywords),
  );

export const writeGraphDeclarations = (
  directory: string,
  keywords: KeywordSet,
): Promise<void> =>
  publishDeclarations(directory, async () => {
    let inventory = new KeywordInventory();
    let workspace = await committedWorkspace(directory);
    let migrated: KeywordSet | undefined;
    try {
      if (workspace !== null) {
        await mergeManifest(
          join(directory, workspace ?? workspaceManifest),
          inventory,
        );
        if (workspace === undefined) {
          migrated = inventory.keywords;
          inventory = new KeywordInventory();
          inventory.merge(migrated);
        }
      }
    } catch (error) {
      if (
        error instanceof KeywordError &&
        (error.code === 'INVALID_MANIFEST' || error.code === 'INVALID_ENCODING')
      ) {
        // The workspace snapshot is optional. Do not preserve any partial
        // entries from a malformed snapshot.
        inventory = new KeywordInventory();
        workspace = null;
      } else if (isMissing(error)) workspace = null;
      else throw error;
    }
    inventory.merge(keywords);
    await publishSnapshot(
      directory,
      inventory.keywords,
      workspace ?? null,
      migrated,
    );
  });
