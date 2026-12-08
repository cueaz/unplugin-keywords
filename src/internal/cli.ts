/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { opendir } from 'node:fs/promises';
import * as path from 'node:path';
import ignore, { type Ignore } from 'ignore';
import { getKeywordifiedPackages } from './discovery.js';
import { DECLARATION, EXTENSIONS, extractFiles } from './extract-files.js';
import { forEachInput, isMissing, readText } from './io.js';
import {
  KeywordInventory,
  type KeywordSet,
  limits,
  namespaces,
} from './model.js';
import { extractSourceKeywords } from './transform.js';
import { writeDeclarations } from './typegen.js';

const getIgnorer = async (dir: string): Promise<Ignore> => {
  const ig = ignore();
  try {
    const gitignorePath = path.join(dir, '.gitignore');
    const content = await readText(gitignorePath);
    ig.add(content);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  return ig;
};

async function* sourceFiles(roots: Iterable<string>): AsyncGenerator<string> {
  for (const root of roots) {
    const ignore = await getIgnorer(root);
    const directories = [root];
    while (directories.length) {
      const dir = directories.pop()!;
      try {
        for await (const entry of await opendir(dir)) {
          if (entry.name === '.git' || entry.name === 'node_modules') continue;
          const file = path.join(dir, entry.name);
          const relative = path.relative(root, file).split(path.sep).join('/');
          if (entry.isDirectory()) {
            if (!ignore.ignores(`${relative}/`)) directories.push(file);
          } else if (
            entry.isFile() &&
            EXTENSIONS.test(entry.name) &&
            !ignore.ignores(relative)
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
): Promise<KeywordSet> => {
  const inventory = new KeywordInventory();

  const start = performance.now();
  if (!silent) {
    console.error('Scanning project files for keywords...');
  }

  const keywordifiedDirs = await getKeywordifiedPackages(root);
  let scanned = 0;
  let processed = 0;
  await forEachInput(sourceFiles([root, ...keywordifiedDirs]), async (file) => {
    scanned++;
    let code: string;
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
    inventory.merge(keywords);
    processed++;
  });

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
    await forEachInput(files, async (file) => {
      if (!DECLARATION.test(file))
        throw new Error(`Expected a declaration file: ${file}`);
      await extractSourceKeywords(await readText(file), file, true);
    });
  } else {
    throw new Error('Usage: keywords [--check DECLARATION ...]');
  }
};
