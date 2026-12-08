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
import { isMissing, readText, writeText } from './io.js';
import {
  assertKeyword,
  emptyKeywords,
  type KeywordSet,
  limits,
  mergeKeywords,
  namespaces,
} from './model.js';
import { extractSourceKeywords } from './transform.js';
import { declarationEntries, writeDeclarations } from './typegen.js';

const EXTENSIONS = /\.(?:[cm]?[jt]s|[jt]sx|svelte)$/;
const DECLARATION = /\.d\.[cm]?ts$/;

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

const extractFiles = async (files: readonly string[]): Promise<KeywordSet> => {
  const limit = pLimit(16);
  const sets = await limit.map(new Set(files), async (file) => {
    if (!EXTENSIONS.test(file))
      throw new Error(`Unsupported keyword source: ${file}`);
    return extractSourceKeywords(
      await readText(file),
      file,
      DECLARATION.test(file),
    );
  });
  return mergeKeywords(sets);
};

export const writeTypesFromFiles = async (
  files: readonly string[],
  directory: string,
): Promise<void> => writeDeclarations(directory, await extractFiles(files));

const readManifest = async (file: string): Promise<KeywordSet> => {
  const data: unknown = JSON.parse(await readText(file, limits.sourceSetBytes));
  if (
    typeof data !== 'object' ||
    data === null ||
    Array.isArray(data) ||
    Object.keys(data).length !== namespaces.length
  )
    throw new Error(`Invalid keyword manifest: ${file}`);
  const result = emptyKeywords();
  for (const ns of namespaces) {
    const keys = (data as Record<string, unknown>)[ns];
    if (!Object.hasOwn(data, ns) || !Array.isArray(keys)) {
      throw new Error(`Invalid keyword manifest: ${file}`);
    }
    for (const key of keys as unknown[]) {
      assertKeyword(key);
      result[ns].add(key);
    }
  }
  return result;
};

interface BazelCompilerConfig {
  baseUrl?: string;
  pathsBasePath?: string;
  paths?: Record<string, string[]>;
  projectReferences?: readonly {
    path: string;
    circular?: boolean;
    prepend?: boolean;
  }[];
}

const relativePath = (from: string, to: string): string => {
  const pathname = path.relative(from, to).split(path.sep).join('/');
  return pathname.startsWith('../') ? pathname : `./${pathname}`;
};

const writeBazelConfig = async (
  output: string,
  base: string,
  metadata: string,
  declaration: boolean,
  readCompilerConfig: (file: string) => BazelCompilerConfig,
): Promise<void> => {
  const outputRoot = path.dirname(path.resolve(output));
  const baseFile = path.resolve(base);
  const options = readCompilerConfig(baseFile);
  // An explicit baseUrl remains inherited. Otherwise adding paths to this
  // config changes the base to the generated file, so relocate old aliases.
  const destination = options.baseUrl ?? outputRoot;
  const source =
    options.baseUrl ?? options.pathsBasePath ?? path.dirname(baseFile);
  const paths = new Map(
    Object.entries(options.paths ?? {}).map(([alias, entries]) => [
      alias,
      entries.map((entry) =>
        relativePath(destination, path.resolve(source, entry)),
      ),
    ]),
  );
  for (const ns of namespaces) {
    const name = ns === 'local' ? '~keywords' : `~keywords/${ns}`;
    if (paths.has(name))
      throw new Error(
        `The Bazel library already defines the managed alias ${name}.`,
      );
    paths.set(name, [
      relativePath(
        destination,
        path.resolve(path.dirname(metadata), declarationEntries[ns]),
      ),
    ]);
  }
  await writeText(
    output,
    `${JSON.stringify({
      extends: relativePath(outputRoot, baseFile),
      compilerOptions: { declaration, paths: Object.fromEntries(paths) },
      references: options.projectReferences?.map(
        ({ path: reference, circular, prepend }) => ({
          path: relativePath(outputRoot, reference),
          circular: circular || undefined,
          prepend: prepend || undefined,
        }),
      ),
    })}\n`,
  );
};

export const runCli = async (
  input: readonly string[],
  readCompilerConfig?: (file: string) => BazelCompilerConfig,
): Promise<void> => {
  let args = [...input];
  if (args.length === 1 && args[0]?.startsWith('@')) {
    args = (await readText(args[0].slice(1), limits.sourceSetBytes)).split(
      /\r?\n/,
    );
    if (args.at(-1) === '') args.pop();
  }

  const [command, output, separator, ...files] = args;
  if (args.length === 0 && input.length === 0) {
    await createRunner().run();
  } else if (command === '--check' && args.length > 1) {
    await pLimit(16).map(args.slice(1), async (file) => {
      if (!DECLARATION.test(file))
        throw new Error(`Expected a declaration file: ${file}`);
      await extractSourceKeywords(await readText(file), file, true);
    });
  } else if (
    command === '--bazel-config' &&
    output &&
    separator === '--' &&
    files.length === 3 &&
    (files[2] === 'true' || files[2] === 'false') &&
    readCompilerConfig
  ) {
    await writeBazelConfig(
      output,
      files[0]!,
      files[1]!,
      files[2] === 'true',
      readCompilerConfig,
    );
  } else if (command === '--bazel-extract' && output && separator === '--') {
    const sets = await extractFiles(files);
    await writeText(
      output,
      `${JSON.stringify(
        Object.fromEntries(namespaces.map((ns) => [ns, [...sets[ns]].sort()])),
      )}\n`,
    );
  } else if (
    command === '--bazel-types' &&
    output &&
    separator === '--' &&
    path.basename(output) === 'package.json'
  ) {
    const sets = await pLimit(16).map(new Set(files), readManifest);
    await writeDeclarations(path.dirname(output), mergeKeywords(sets));
  } else {
    throw new Error('Usage: keywords [--check DECLARATION ...]');
  }
};
