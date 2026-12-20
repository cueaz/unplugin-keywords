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

export const declarationAliases = namespaces.map(
  (ns) =>
    [
      ns === 'local' ? '~keywords' : `~keywords/${ns}`,
      declarationEntries[ns],
    ] as const,
);

const editorPaths = Object.fromEntries(
  declarationAliases.map(([name, file]) => [name, [`./${file}`]]),
);
const editorConfig = `${JSON.stringify({ compilerOptions: { paths: editorPaths } }, null, 2)}\n`;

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

export const DECLARATION_SNAPSHOTS = '.snapshots';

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
}
interface Commit {
  changedAtMs: number;
  text: string;
  paths: Record<Namespace, string>;
  workspace: string | null;
}

// A reader may span a publisher in progress and a second one already
// queued behind it. Keep both PREDECESSORS, including across restarts.
const PREDECESSORS = 2;
const PRIOR_RECORD = `${DECLARATION_SNAPSHOTS}/.previous`;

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
const HANDOFF_MS = 100;
const publishSnapshot = async (
  directory: string,
  history: History,
  keys: KeywordSnapshot,
  source: 'workspace' | 'graph',
): Promise<void> => {
  const store = join(directory, DECLARATION_SNAPSHOTS);
  const paths = { local: '', public: '', raw: '' };
  for (const namespace of namespaces) {
    const version = await writeTextVersion(
      store,
      '.d.ts',
      declarationText(keys[namespace], namespace),
    );
    paths[namespace] = `./${DECLARATION_SNAPSHOTS}/${version}`;
  }
  const files = declarationFiles(keys);
  let workspace = history.current?.workspace ?? null;
  if (source === 'workspace') {
    const version = await writeTextVersion(store, '.jsonl', manifestText(keys));
    workspace = `./${DECLARATION_SNAPSHOTS}/${version}`;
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
  const retained = unique.slice(0, PREDECESSORS);
  if (retained.length)
    files.set(
      PRIOR_RECORD,
      retained.map((record) => record.text),
    );
  if (current && unique.length > PREDECESSORS) {
    const remaining =
      HANDOFF_MS / PREDECESSORS - Math.max(0, Date.now() - current.changedAtMs);
    if (remaining > 0) await delay(Math.ceil(remaining));
  }
  files.set('package.json', text);
  await writeTextSet(directory, files, true);
  const live = roots([{ paths, workspace }, ...retained]);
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
    // together with rollback. Staging the declarations populates the digest list.
    files.set(record, digests);
    // Publish the extends target last, once all three declarations exist.
    const config = join(directory, 'paths.json');
    const state = await existing(config);
    if (!state) files.set('paths.json', [editorConfig]);
    else if (
      !state.isFile() ||
      state.size !== Buffer.byteLength(editorConfig) ||
      (await readText(config)) !== editorConfig
    )
      refuseOwnership(config);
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
  const filename = `${digest}.d.ts`;
  const snapshot = join(directory, DECLARATION_SNAPSHOTS, filename);
  if (!(await existing(snapshot))) refuseOwnership(file);
  await checkFile(snapshot, digest);
  return filename;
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
const committedPackage = async (directory: string): Promise<History> => {
  const store = join(directory, DECLARATION_SNAPSHOTS);
  const info = await existing(store);
  if (info && !info.isDirectory()) refuseOwnership(store);
  const [current] = await readCommits(join(directory, 'package.json'), 1);
  const previous = await readCommits(
    join(directory, PRIOR_RECORD),
    PREDECESSORS,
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
  await discardInterruptedStages(directory);
  if (info) await sweepSnapshots(store, live);
  return { current, previous };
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
    const history = await committedPackage(directory);
    await publishSnapshot(directory, history, keywords, 'workspace');
  });

export const writeGraphDeclarations = (
  directory: string,
  keywords: KeywordSnapshot,
): Promise<void> =>
  publishDeclarations(directory, async () => {
    const history = await committedPackage(directory);
    const workspace = history.current?.workspace;
    if (!workspace)
      return publishSnapshot(directory, history, keywords, 'graph');

    const file = join(directory, workspace);
    if (!(await existing(file)))
      throw new KeywordError(
        'INVALID_MANIFEST',
        'Missing committed workspace. Run the keywords CLI to refresh it.',
      );
    await checkFile(file, snapshotDigest(workspace, 'jsonl'));
    const inventory = new KeywordInventory();
    await mergeManifest(file, inventory);
    inventory.merge(keywords);
    await publishSnapshot(directory, history, inventory.keywords, 'graph');
  });
