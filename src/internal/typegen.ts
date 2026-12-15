/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { publishDeclarations } from './declaration-publication.js';
import { KeywordError } from './diagnostics.js';
import { encodeIdentifier, toSafeVarName } from './encode.js';
import {
  chunks,
  fileDigest,
  isMissing,
  readText,
  writeTextSet,
  writeTextVersion,
} from './io.js';
import { manifestText, mergeManifest } from './keyword-manifest.js';
import {
  KeywordInventory,
  type KeywordSet,
  type KeywordSnapshot,
  type Namespace,
  namespaces,
  producerMarker,
} from './model.js';
import type { SnapshotRetention } from './snapshot-retention.js';

function* declarationText(
  keywords: KeywordSnapshot[Namespace],
  mode: Namespace = 'local',
  direct?: (name: string) => boolean,
): Generator<string> {
  const sorted = [...keywords].sort();
  const aliases = direct ? [] : sorted;
  for (const keyword of sorted) {
    const literal = JSON.stringify(
      mode === 'raw' ? keyword : `${producerMarker}${mode}/${keyword}`,
    );
    if (direct?.(keyword)) {
      yield `export declare const ${keyword}: ${literal};\n`;
    } else {
      if (direct) aliases.push(keyword);
      yield `declare const ${toSafeVarName(encodeIdentifier(keyword))}: ${literal};\n`;
    }
  }
  if (sorted.length && !aliases.length) return;
  yield '\nexport {\n';
  for (const keyword of aliases)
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

const declarationFiles = (keywords: KeywordSnapshot) => {
  const files = new Map<string, string | Iterable<string>>();
  for (const ns of namespaces)
    files.set(declarationEntries[ns], declarationText(keywords[ns], ns));
  return files;
};

const workspaceManifest = '.workspace.keywords.jsonl';
export const declarationSnapshots = '.snapshots';

export const writeDeclarations = (
  directory: string,
  keywords: KeywordSnapshot,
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
  keys: KeywordSnapshot,
  workspace: string | null,
  inventory?: KeywordSnapshot,
  retention?: SnapshotRetention,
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
  if (retention) {
    const current = new Set(namespaces.map((ns) => basename(paths[ns])));
    if (workspace) current.add(basename(workspace));
    await retention.committed(store, current);
  }
};

const existing = async (file: string) =>
  lstat(file).catch((error: unknown) => {
    if (isMissing(error)) return undefined;
    throw error;
  });

const refuseOwnership = (file: string): never => {
  throw new KeywordError(
    'IO_ERROR',
    'Cannot verify ownership of declaration output. Use a dedicated generated directory.',
    { location: { file } },
  );
};

const checkFile = async (file: string, expected?: string) => {
  const info = await existing(file);
  if (!info) return;
  if (!info.isFile() || !expected || (await fileDigest(file)) !== expected)
    refuseOwnership(file);
};

// Editor aliases resolve stable paths directly. No package export can point
// to a previous version, so only retain the hashes needed to protect user files.
export const publishEditorDeclarations = (
  directory: string,
  keys: KeywordSnapshot,
  direct: (name: string) => boolean,
) =>
  publishDeclarations(directory, async () => {
    const record = '.declarations.sha256';
    const file = join(directory, record);
    const info = await existing(file);
    // Each SHA-256 is 64 hex characters and a newline.
    if (info && (!info.isFile() || info.size !== namespaces.length * 65))
      refuseOwnership(file);
    const previous = info ? (await readText(file)).split('\n') : [];
    if (
      info &&
      (previous.length !== namespaces.length + 1 || previous.at(-1) !== '')
    )
      refuseOwnership(file);
    const files = new Map<string, Iterable<string>>();
    const digests: string[] = [];
    for (const [index, ns] of namespaces.entries()) {
      const name = declarationEntries[ns];
      const expected = previous[index];
      if (info && !/^[a-f0-9]{64}$/.test(expected ?? '')) refuseOwnership(file);
      await checkFile(join(directory, name), expected);
      files.set(
        name,
        (function* () {
          const hash = createHash('sha256');
          for (const chunk of chunks(declarationText(keys[ns], ns, direct))) {
            hash.update(chunk);
            yield chunk;
          }
          digests.push(`${hash.digest('hex')}\n`);
        })(),
      );
    }
    // writeTextSet stages entries in insertion order, then replaces them
    // together with rollback. The last iterable is populated during staging.
    files.set(record, digests);
    await writeTextSet(directory, files);
  });

// A killed writer may have switched stable files before committing package.json.
// Accept those copies only with a matching immutable snapshot in this store.
const checkStable = async (
  directory: string,
  name: string,
  expected?: string,
) => {
  const file = join(directory, name);
  const info = await existing(file);
  if (!info) return;
  if (!info.isFile()) refuseOwnership(file);
  const digest = await fileDigest(file);
  if (digest === expected) return;
  const extension = name === workspaceManifest ? '.jsonl' : '.d.ts';
  const snapshot = join(directory, declarationSnapshots, digest + extension);
  if (!(await existing(snapshot))) refuseOwnership(file);
  await checkFile(snapshot, digest);
};

const snapshotDigest = (
  path: unknown,
  extension: 'd.ts' | 'jsonl',
): string | undefined => {
  if (typeof path !== 'string') return;
  const match = /^\.\/\.snapshots\/([a-f0-9]{64})\.(d\.ts|jsonl)$/.exec(path);
  return match?.[2] === extension ? match[1] : undefined;
};

// Run under the publisher lock, before creating any content-addressed files.
// The canonical package metadata is the commit record for the stable copies.
const committedWorkspace = async (
  directory: string,
  replaceWorkspace: boolean,
  retention?: SnapshotRetention,
): Promise<string | null | undefined> => {
  const store = join(directory, declarationSnapshots);
  const storeInfo = await existing(store);
  if (storeInfo && !storeInfo.isDirectory()) refuseOwnership(store);
  const file = join(directory, 'package.json');
  const info = await existing(file);
  retention?.observe(info);
  if (!info) {
    for (const entry of Object.values(declarationEntries))
      await checkStable(directory, entry);
    if (replaceWorkspace) await checkStable(directory, workspaceManifest);
    return undefined;
  }
  if (!info.isFile() || info.size > 4096) refuseOwnership(file);
  const text = await readText(file);
  let record: {
    exports?: Record<string, { types?: string }>;
    keywordWorkspace?: string | null;
  };
  try {
    record = JSON.parse(text);
  } catch {
    return refuseOwnership(file);
  }
  const paths = {
    local: record?.exports?.['.']?.types ?? '',
    public: record?.exports?.['./public']?.types ?? '',
    raw: record?.exports?.['./raw']?.types ?? '',
  };
  const workspace = record?.keywordWorkspace;
  if (
    workspace === undefined ||
    (workspace !== null && !snapshotDigest(workspace, 'jsonl')) ||
    text !== packageMetadata(paths, workspace)
  )
    return refuseOwnership(file);
  for (const ns of namespaces) {
    const digest = snapshotDigest(paths[ns], 'd.ts');
    if (!digest) refuseOwnership(file);
    await checkStable(directory, declarationEntries[ns], digest);
  }
  if (replaceWorkspace)
    await checkStable(
      directory,
      workspaceManifest,
      snapshotDigest(workspace, 'jsonl'),
    );
  return workspace;
};

export const hasPublishedDeclarations = async (
  directory: string,
): Promise<boolean> => {
  const info = await existing(join(directory, 'package.json'));
  return !!info;
};

export const writeWorkspaceDeclarations = (
  directory: string,
  keywords: KeywordSnapshot,
  retention?: SnapshotRetention,
): Promise<void> =>
  publishDeclarations(directory, async () => {
    await committedWorkspace(directory, true, retention);
    await publishSnapshot(directory, keywords, null, keywords, retention);
  });

export const writeGraphDeclarations = (
  directory: string,
  keywords: KeywordSnapshot,
  retention?: SnapshotRetention,
): Promise<void> =>
  publishDeclarations(directory, async () => {
    let inventory = new KeywordInventory();
    let workspace = await committedWorkspace(directory, false, retention);
    if (workspace) {
      const file = join(directory, workspace);
      if (!(await existing(file)))
        throw new KeywordError(
          'INVALID_MANIFEST',
          'Missing committed workspace. Run the keywords CLI to refresh it.',
          { location: { file } },
        );
      await checkFile(file, snapshotDigest(workspace, 'jsonl'));
    }
    let migrated: KeywordSet | undefined;
    try {
      if (workspace !== null) {
        if (workspace === undefined) {
          const legacy = join(directory, workspaceManifest);
          const info = await existing(legacy);
          if (info && !info.isFile()) refuseOwnership(legacy);
        }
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
      if (workspace) throw error;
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
      retention,
    );
  });
