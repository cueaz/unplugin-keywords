/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import * as path from 'node:path';

import { editorInputs, writeEditorDeclarations } from './bazel/editor.js';
import { DeclarationInventory } from './declaration-inventory.js';
import { KeywordError } from './diagnostics.js';
import { getKeywordifiedPackages } from './discovery.js';
import { extractFiles, readKeywordSource } from './extract-files.js';
import { forEachInput, readLines } from './io.js';
import {
  KeywordInventory,
  type KeywordSet,
  mergeKeywords,
  namespaces,
} from './model.js';
import { DECLARATION_FILE } from './source-id.js';
import {
  DECLARATION_SNAPSHOTS,
  declarationEntries,
  writeWorkspaceDeclarations,
} from './typegen.js';
import { sourceFiles } from './workspace-files.js';
import { watchWorkspace } from './workspace-watch.js';

const collectKeywordsFromRoot = async (
  root: string,
  silent: boolean,
  components: boolean,
  generated: ReadonlySet<string>,
): Promise<KeywordSet> => {
  const inventory = new KeywordInventory();

  const start = performance.now();
  if (!silent) {
    console.error('Scanning project files for keywords...');
  }

  const keywordifiedDirs = await getKeywordifiedPackages(root);
  let scanned = 0;
  let processed = 0;
  await forEachInput(
    sourceFiles(new Set([root, ...keywordifiedDirs]), root, generated),
    async (file) => {
      scanned++;
      const keywords = await readKeywordSource(
        file,
        components ? root : undefined,
      );
      if (namespaces.every((ns) => !keywords[ns].size)) {
        return;
      }
      inventory.merge(keywords);
      processed++;
    },
  );

  const collectedKeywords = inventory.keywords;
  const elapsed = performance.now() - start;
  if (!silent) {
    console.error(
      `Scan complete: ${processed}/${scanned} files, ` +
        `${collectedKeywords.local.size} local, ` +
        `${collectedKeywords.public.size} public, ` +
        `${collectedKeywords.raw.size} raw keywords ` +
        `(${elapsed.toFixed(2)}ms).`,
    );
  }

  return collectedKeywords;
};

interface RunnerOptions {
  root: string;
  silent: boolean;
  outDir: string;
  components: boolean;
}

export const createRunner = (options?: Partial<RunnerOptions>) =>
  runnerFor(options);

const runnerFor = (
  options?: Partial<RunnerOptions> & {
    files?: ReadonlySet<string>;
    packages?: KeywordSet;
  },
) => {
  const {
    files,
    packages,
    root = process.cwd(),
    silent = false,
    components: trusted = false,
    outDir = path.join('node_modules', '~keywords'),
  } = options ?? {};
  const components = trusted === true;
  const project = path.resolve(root);
  const output = path.resolve(project, outDir);
  const generated = new Set(
    [...Object.values(declarationEntries), DECLARATION_SNAPSHOTS].map((file) =>
      path.join(output, file),
    ),
  );

  const collect = () =>
    files
      ? extractFiles([...files], components ? project : undefined)
      : collectKeywordsFromRoot(project, silent, components, generated);

  const publish = files ? writeEditorDeclarations : writeWorkspaceDeclarations;

  const save = (keywords: KeywordSet) =>
    publish(output, packages ? mergeKeywords([packages, keywords]) : keywords);

  return {
    collect,
    watch: (
      signal: AbortSignal,
      onError: (error: unknown) => void = console.error,
    ) => {
      const inventory = new DeclarationInventory(() => output, publish);
      if (packages) inventory.update('\0npm', packages);
      return watchWorkspace({
        selected: files,
        project,
        inventory,
        generated,
        components,
        silent,
        signal,
        onError,
      });
    },
    save: async (keywords: KeywordSet) => save(mergeKeywords([keywords])),
    async run(): Promise<void> {
      await save(await collect());
    },
  };
};

export const writeTypesFromFiles = async (
  files: readonly string[],
  directory: string,
  options?: { componentRoot?: string },
): Promise<void> =>
  writeWorkspaceDeclarations(
    directory,
    await extractFiles(files, options?.componentRoot),
  );

export const runCli = async (input: readonly string[]): Promise<void> => {
  const editor =
    input[0] === '--bazel-sources'
      ? await editorInputs(input[1], input[2])
      : undefined;
  if (editor) input = input.slice(3);
  if (
    new Set(input).size === input.length &&
    input.every((arg) => arg === '--components' || arg === '--watch')
  ) {
    const runner = runnerFor({
      ...editor,
      components: input.includes('--components'),
    });
    if (!input.includes('--watch')) return runner.run();
    const controller = new AbortController();

    const stop = () => controller.abort();

    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      await runner.watch(controller.signal, (error) =>
        console.error(error instanceof Error ? error.message : String(error)),
      );
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
    return;
  }

  const usage = () =>
    new KeywordError(
      'INVALID_OPTIONS',
      'Usage: keywords [--watch] [--components] | keywords --check DECLARATION ...',
    );

  const [first] = input;
  if (editor || (input.length === 1 && first === '@')) throw usage();
  const args =
    input.length === 1 && first?.startsWith('@')
      ? readLines(first.slice(1))
      : (async function* () {
          yield* input;
        })();
  try {
    const { value: command } = await args.next();
    if (command !== '--check') throw usage();
    let hasInput = false;
    await forEachInput(args, async (file) => {
      hasInput = true;
      if (!DECLARATION_FILE.test(file))
        throw new KeywordError(
          'INVALID_OPTIONS',
          'Expected a declaration file.',
          { location: { file } },
        );
      await readKeywordSource(file);
    });
    if (!hasInput) throw usage();
  } finally {
    await args.return(undefined);
  }
};
