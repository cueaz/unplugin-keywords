/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { readdir } from 'node:fs/promises';
import * as path from 'node:path';
import ignore, { type Ignore } from 'ignore';
import pLimit, { type LimitFunction } from 'p-limit';
import { getKeywordifiedPackages } from './discovery.js';
import { DECLARATION, EXTENSIONS, extractFiles } from './extract-files.js';
import { isMissing, readText } from './io.js';
import { emptyKeywords, type KeywordSet, limits, namespaces } from './model.js';
import { extractSourceKeywords } from './transform.js';
import { writeDeclarations } from './typegen.js';

const getIgnorer = async (
  dir: string,
  defaultIgnores: string[] = [],
): Promise<Ignore> => {
  const ig = ignore().add(defaultIgnores);
  try {
    const gitignorePath = path.join(dir, '.gitignore');
    const content = await readText(gitignorePath);
    ig.add(content);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  return ig;
};

const walkDir = async (
  startDir: string,
  baseDir: string,
  ig: Ignore,
  files: string[],
  limit: LimitFunction,
): Promise<void> => {
  let active = 0;
  return new Promise((resolve, reject) => {
    const enqueue = (dir: string) => {
      active++;
      limit(async () => {
        try {
          const entries = await readdir(dir, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.name === '.git' || entry.name === 'node_modules') {
              continue;
            }
            const fullPath = path.join(dir, entry.name);
            const relPath = path
              .relative(baseDir, fullPath)
              .replace(/\\/g, '/');
            if (ig.ignores(relPath)) {
              continue;
            }
            if (entry.isDirectory()) {
              enqueue(fullPath);
            } else if (entry.isFile() && EXTENSIONS.test(entry.name)) {
              files.push(fullPath);
            }
          }
        } catch (error) {
          if (!isMissing(error)) reject(error);
        } finally {
          active--;
          if (active === 0) {
            resolve();
          }
        }
      });
    };
    try {
      enqueue(startDir);
      if (active === 0) {
        resolve();
      }
    } catch (err) {
      reject(err);
    }
  });
};

const collectKeywordsFromRoot = async (
  root: string,
  silent: boolean,
  ignorePatterns: string[] = [],
  concurrency: number = 16,
): Promise<KeywordSet> => {
  const collectedKeywords = emptyKeywords();

  const start = performance.now();
  if (!silent) {
    console.error('Scanning project files for keywords...');
  }

  const limit = pLimit({ concurrency });
  const keywordifiedDirs = await getKeywordifiedPackages(root, limit);
  const targetDirs = [root, ...keywordifiedDirs];

  const allFiles: string[] = [];
  await Promise.all(
    targetDirs.map(async (dir) => {
      const ig = await getIgnorer(dir, dir === root ? ignorePatterns : []);
      await walkDir(dir, dir, ig, allFiles, limit);
    }),
  );

  let processed = 0;
  await limit.map(allFiles, async (file) => {
    let code: string | null;
    try {
      code = await readText(file);
    } catch (error) {
      if (!isMissing(error)) throw error;
      return;
    }
    const keywords = await extractSourceKeywords(
      code,
      file,
      DECLARATION.test(file),
    );
    if (namespaces.every((ns) => !keywords[ns].size)) {
      return;
    }
    for (const keyword of keywords.local) {
      collectedKeywords.local.add(keyword);
    }
    for (const keyword of keywords.public) {
      collectedKeywords.public.add(keyword);
    }
    for (const keyword of keywords.raw) {
      collectedKeywords.raw.add(keyword);
    }
    processed++;
  });

  const elapsed = performance.now() - start;
  if (!silent) {
    console.error(
      `Scan complete: ${processed}/${allFiles.length} files, ` +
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
  return {
    async collect(): Promise<KeywordSet> {
      return collectKeywordsFromRoot(root, silent);
    },

    async save(keywords: KeywordSet): Promise<void> {
      await writeDeclarations(path.resolve(root, outDir), keywords);
    },

    async run(): Promise<void> {
      const keywords = await this.collect();
      await this.save(keywords);
    },
  };
};

export const writeTypesFromFiles = async (
  files: readonly string[],
  directory: string,
): Promise<void> => writeDeclarations(directory, await extractFiles(files));

export const runCli = async (input: readonly string[]): Promise<void> => {
  let args = [...input];
  if (args.length === 1 && args[0]?.startsWith('@')) {
    args = (await readText(args[0].slice(1), limits.sourceSetBytes)).split(
      /\r?\n/,
    );
    if (args.at(-1) === '') args.pop();
  }

  const [command, ...files] = args;
  if (args.length === 0 && input.length === 0) {
    await createRunner().run();
  } else if (command === '--check' && args.length > 1) {
    await pLimit(16).map(files, async (file) => {
      if (!DECLARATION.test(file))
        throw new Error(`Expected a declaration file: ${file}`);
      await extractSourceKeywords(await readText(file), file, true);
    });
  } else {
    throw new Error('Usage: keywords [--check DECLARATION ...]');
  }
};
