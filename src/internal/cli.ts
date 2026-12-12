/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { opendir } from 'node:fs/promises';
import * as path from 'node:path';
import ignore, { type Ignore } from 'ignore';
import { getKeywordifiedPackages } from './discovery.js';
import {
  DECLARATION,
  EXTENSIONS,
  extractFiles,
  readKeywordSource,
} from './extract-files.js';
import { forEachInput, isMissing, readLines, readText } from './io.js';
import {
  KeywordInventory,
  type KeywordSet,
  mergeKeywords,
  namespaces,
} from './model.js';
import { declarationEntries, writeWorkspaceDeclarations } from './typegen.js';

interface IgnoreScope {
  directory: string;
  rules: Ignore;
  parent: IgnoreScope | undefined;
}

const directoryIgnores = async (
  directory: string,
  parent: IgnoreScope | undefined,
): Promise<IgnoreScope | undefined> => {
  try {
    const content = await readText(path.join(directory, '.gitignore'));
    return { directory, rules: ignore().add(content), parent };
  } catch (error) {
    if (!isMissing(error)) throw error;
    return parent;
  }
};

const ignored = (
  scope: IgnoreScope | undefined,
  file: string,
  directory: boolean,
): boolean => {
  for (let current = scope; current; current = current.parent) {
    const relative = path
      .relative(current.directory, file)
      .split(path.sep)
      .join('/');
    const match = current.rules.test(directory ? `${relative}/` : relative);
    if (match.ignored || match.unignored) return match.ignored;
  }
  return false;
};

async function* sourceFiles(
  roots: ReadonlySet<string>,
  project: string,
  generated: ReadonlySet<string>,
): AsyncGenerator<string> {
  for (const root of roots) {
    const directories: { dir: string; inherited?: IgnoreScope | undefined }[] =
      [{ dir: root }];
    while (directories.length) {
      const { dir, inherited } = directories.pop()!;
      try {
        const ignores =
          root === project ? await directoryIgnores(dir, inherited) : undefined;
        for await (const entry of await opendir(dir)) {
          if (entry.name === '.git' || entry.name === 'node_modules') continue;
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (!roots.has(file) && !ignored(ignores, file, true))
              directories.push({ dir: file, inherited: ignores });
          } else if (
            entry.isFile() &&
            EXTENSIONS.test(entry.name) &&
            !generated.has(file) &&
            !ignored(ignores, file, false)
          ) {
            yield file;
          }
        }
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
  }
}

const collectKeywordsFromRoot = async (
  root: string,
  silent: boolean,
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
      let keywords: KeywordSet;
      try {
        keywords = await readKeywordSource(file);
      } catch (error) {
        if (!isMissing(error)) throw error;
        return;
      }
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
}

export const createRunner = (options?: Partial<RunnerOptions>) => {
  const {
    root = process.cwd(),
    silent = false,
    outDir = path.join('node_modules', '~keywords'),
  } = options ?? {};
  const project = path.resolve(root);
  const output = path.resolve(project, outDir);
  const generated = new Set(
    Object.values(declarationEntries).map((file) => path.join(output, file)),
  );
  const collect = () => collectKeywordsFromRoot(project, silent, generated);
  const save = (keywords: KeywordSet) =>
    writeWorkspaceDeclarations(output, keywords);
  return {
    collect,
    save: async (keywords: KeywordSet) => save(mergeKeywords([keywords])),
    async run(): Promise<void> {
      await save(await collect());
    },
  };
};

export const writeTypesFromFiles = async (
  files: readonly string[],
  directory: string,
): Promise<void> =>
  writeWorkspaceDeclarations(directory, await extractFiles(files));

export const runCli = async (input: readonly string[]): Promise<void> => {
  let args = [...input];
  if (args.length === 1 && args[0]?.startsWith('@')) {
    args = await Array.fromAsync(readLines(args[0].slice(1)));
  }

  const [command, ...files] = args;
  if (args.length === 0 && input.length === 0) {
    await createRunner().run();
  } else if (command === '--check' && args.length > 1) {
    await forEachInput(files, async (file) => {
      if (!DECLARATION.test(file))
        throw new Error(`Expected a declaration file: ${file}`);
      await readKeywordSource(file);
    });
  } else {
    throw new Error('Usage: keywords [--check DECLARATION ...]');
  }
};
