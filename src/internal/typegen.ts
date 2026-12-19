/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { publishDeclarations } from './declaration-publication.js';
import { KeywordError } from './diagnostics.js';
import { encodeIdentifier, toSafeVarName } from './encode.js';
import {
  chunks,
  discardInterruptedStages,
  fileDigest,
  isMissing,
  readText,
  writeTextSet,
  writeTextVersion,
} from './io.js';
import { manifestText, mergeManifest } from './keyword-manifest.js';
import {
  declarationPrefixes,
  KeywordInventory,
  type KeywordSet,
  type KeywordSnapshot,
  type Namespace,
  namespaces,
} from './model.js';
import { sweepSnapshots } from './snapshot-retention.js';

function* declarationText(
  keywords: KeywordSnapshot[Namespace],
  mode: Namespace = 'local',
  direct?: (name: string) => boolean,
): Generator<string> {
  const sorted = [...keywords].sort();
  const aliases = direct ? [] : sorted;
  for (const keyword of sorted) {
    const literal = JSON.stringify(
      mode === 'raw' ? keyword : `${declarationPrefixes[mode]}${keyword}`,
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

interface History {
  current: Commit | undefined;
  previous: Commit[];
  stableManifest: string | undefined;
}
interface Commit {
  changedAtMs: number;
  text: string;
  paths: Record<Namespace, string>;
  workspace: string | null;
}

// A reader may span a publisher in progress and a second one already
// queued behind it. Keep both predecessors, including across restarts.
const predecessors = 2;
const priorRecord = `${declarationSnapshots}/.previous`;

const roots = (
  commits: (Pick<Commit, 'paths' | 'workspace'> | undefined)[],
) => {
  const live = new Set<string>();
  for (const commit of commits) {
    if (!commit) continue;
    for (const ns of namespaces) live.add(basename(commit.paths[ns]));
    if (commit.workspace) live.add(basename(commit.workspace));
  }
  return live;
};

// Uncoordinated readers open exports after reading package.json. Give them
// a short handoff window without storing one snapshot per event in a burst.
const handoffMs = 100;
const publishSnapshot = async (
  directory: string,
  history: History,
  keys: KeywordSnapshot,
  workspace: string | null,
  inventory?: KeywordSnapshot,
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
  const text = packageMetadata(paths, workspace);
  const { current, previous } = history;
  // Idempotent on restart and after interruption between the two renames.
  const prior = [current, ...previous].filter(
    (entry): entry is Commit => !!entry && entry.text !== text,
  );
  const unique = [
    ...new Map(prior.map((entry) => [entry.text, entry])).values(),
  ];
  const retained = unique.slice(0, predecessors);
  if (retained.length)
    files.set(
      priorRecord,
      retained.map((record) => record.text),
    );
  if (current && unique.length > predecessors) {
    const remaining =
      handoffMs / predecessors - Math.max(0, Date.now() - current.changedAtMs);
    if (remaining > 0) await delay(Math.ceil(remaining));
  }
  files.set('package.json', text);
  await writeTextSet(directory, files, true);
  const live = roots([{ paths, workspace }, ...retained]);
  if (!inventory && history.stableManifest) live.add(history.stableManifest);
  await sweepSnapshots(store, live);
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
  return digest + extension;
};

const snapshotDigest = (
  path: unknown,
  extension: 'd.ts' | 'jsonl',
): string | undefined => {
  if (typeof path !== 'string') return;
  const match = /^\.\/\.snapshots\/([a-f0-9]{64})\.(d\.ts|jsonl)$/.exec(path);
  return match?.[2] === extension ? match[1] : undefined;
};

const readCommits = async (file: string, limit: number): Promise<Commit[]> => {
  const info = await existing(file);
  if (!info) return [];
  if (!info.isFile() || info.size > 4096 * limit) refuseOwnership(file);
  const lines = (await readText(file)).split('\n');
  if (lines.pop() !== '' || !lines.length || lines.length > limit)
    refuseOwnership(file);
  return lines.map((line) => parseCommit(file, `${line}\n`, info.ctimeMs));
};

const parseCommit = (
  file: string,
  text: string,
  changedAtMs: number,
): Commit => {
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
  for (const ns of namespaces)
    if (!snapshotDigest(paths[ns], 'd.ts')) refuseOwnership(file);
  return { text, paths, workspace, changedAtMs };
};

// Check all stable copies before creating or reclaiming any versions.
const committedPackage = async (
  directory: string,
  replaceWorkspace: boolean,
) => {
  const store = join(directory, declarationSnapshots);
  const info = await existing(store);
  if (info && !info.isDirectory()) refuseOwnership(store);
  const [current] = await readCommits(join(directory, 'package.json'), 1);
  const previous = await readCommits(
    join(directory, priorRecord),
    predecessors,
  );
  const live = roots([current, ...previous]);
  for (const ns of namespaces) {
    const pending = await checkStable(
      directory,
      declarationEntries[ns],
      snapshotDigest(current?.paths[ns], 'd.ts'),
    );
    if (pending) live.add(pending);
  }
  let stableManifest: string | undefined;
  if (replaceWorkspace || current?.workspace) {
    stableManifest = await checkStable(
      directory,
      workspaceManifest,
      snapshotDigest(current?.workspace, 'jsonl'),
    );
    if (stableManifest) live.add(stableManifest);
  }
  // A graph-only package may have been interrupted during its first CLI
  // refresh. Keep the evidence needed to validate that stable copy later.
  if (!replaceWorkspace && !current?.workspace) {
    const file = join(directory, workspaceManifest);
    if ((await existing(file))?.isFile()) {
      stableManifest = `${await fileDigest(file)}.jsonl`;
      live.add(stableManifest);
    }
  }
  await discardInterruptedStages(directory);
  if (info) await sweepSnapshots(store, live);
  return { current, previous, stableManifest };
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
): Promise<void> =>
  publishDeclarations(directory, async () => {
    const history = await committedPackage(directory, true);
    await publishSnapshot(directory, history, keywords, null, keywords);
  });

export const writeGraphDeclarations = (
  directory: string,
  keywords: KeywordSnapshot,
): Promise<void> =>
  publishDeclarations(directory, async () => {
    let inventory = new KeywordInventory();
    const history = await committedPackage(directory, false);
    let workspace = history.current?.workspace;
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
      history,
      inventory.keywords,
      workspace ?? null,
      migrated,
    );
  });
