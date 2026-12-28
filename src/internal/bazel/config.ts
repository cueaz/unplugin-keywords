/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { constants as bufferConstants } from 'node:buffer';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { isMissing } from '../io.js';
import { runAction } from './args.js';
import { writeBazelConfig } from './overlay.js';

const parentDirectories = (files: Iterable<string>): Set<string> => {
  const directories = new Set<string>();
  for (const file of files) {
    let dir = dirname(file);
    while (!directories.has(dir)) {
      directories.add(dir);
      dir = dirname(dir);
    }
  }
  return directories;
};

const canonicalPath = (path: string): string | undefined => {
  try {
    return realpathSync(path);
  } catch (error) {
    if (
      !isMissing(error) &&
      (error as NodeJS.ErrnoException).code !== 'ENOTDIR'
    ) {
      throw error;
    }
    return undefined;
  }
};

const configFileSystem = (inputs: readonly string[]) => {
  const files = new Set(inputs.map((file) => resolve(file)));
  const directories = parentDirectories(files);
  let canonicalFiles: Set<string> | undefined;
  let canonicalDirectories: Set<string> | undefined;

  const isDeclared = (path: string, directory: boolean): boolean => {
    const absolute = resolve(path);
    if ((directory ? directories : files).has(absolute)) return true;
    // rules_js declares the npm symlink and the files it leads to separately.
    // Accept an alias only if it ends in the declared input set.
    let ancestor = absolute;
    while (!files.has(ancestor)) {
      const parent = dirname(ancestor);
      if (parent === ancestor) return false;
      ancestor = parent;
    }
    const canonical = canonicalPath(absolute);
    if (!canonical) return false;
    canonicalFiles ??= new Set(
      [...files].map(canonicalPath).filter((path) => path !== undefined),
    );
    canonicalDirectories ??= parentDirectories(canonicalFiles);
    return (directory ? canonicalDirectories : canonicalFiles).has(canonical);
  };

  const fileInfo = (file: string) =>
    isDeclared(file, false)
      ? statSync(file, { throwIfNoEntry: false })
      : undefined;

  return {
    directoryExists: (dir: string) => isDeclared(dir, true),
    fileExists: (file: string) => fileInfo(file)?.isFile() === true,
    getAccessibleEntries: () => ({
      files: [],
      directories: [],
      symlinks: undefined,
    }),
    realpath: (file: string) => file,
    readFile(file: string): string | undefined {
      const info = fileInfo(file);
      if (!info?.isFile()) return;
      if (info.size > bufferConstants.MAX_STRING_LENGTH) {
        throw new Error(
          `TypeScript config exceeds the Node.js string limit: ${file}`,
        );
      }
      const data = readFileSync(file);
      const encoding =
        data[0] === 0xff && data[1] === 0xfe
          ? 'utf-16le'
          : data[0] === 0xfe && data[1] === 0xff
            ? 'utf-16be'
            : 'utf-8';
      return new TextDecoder(encoding, { fatal: true }).decode(data);
    },
  };
};

const readConfig = async (
  compiler: string,
  file: string,
  inputs: readonly string[],
) => {
  const manifest = resolve(compiler, 'package.json');
  const require = createRequire(manifest);
  const { name, exports } = require(manifest) as {
    name?: string;
    exports?: unknown;
  };
  if (name !== 'typescript' || !exports) {
    throw new Error(
      `Expected a TypeScript 7.1 or later package directory: ${compiler}`,
    );
  }

  const publicEntry = (entry: string): string => {
    try {
      return pathToFileURL(require.resolve(entry)).href;
    } catch (cause) {
      throw new Error(
        `The Bazel integration requires TypeScript 7.1 or later with ${entry}.`,
        { cause },
      );
    }
  };

  const { API } = (await import(
    publicEntry('typescript/sync')
  )) as typeof import('typescript/sync');
  const { serverFS } = (await import(
    publicEntry('typescript/fs')
  )) as typeof import('typescript/fs');
  using api = new API({
    fs: {
      ...configFileSystem([file, ...inputs]),
      stat: serverFS.fakeStat,
      writeFile: serverFS.error,
      removeFile: serverFS.error,
    },
  });
  const config = api.parseConfigFile(file);
  // The action reads configurations without scanning their source directories.
  const errors = config.errors.filter(
    ({ code }) => code !== 18002 && code !== 18003,
  );
  if (errors.length) {
    throw new Error(
      errors
        .map(
          ({ fileName, code, text }) =>
            `${fileName ?? file}: TS${code}: ${text}`,
        )
        .join('\n'),
    );
  }
  return config;
};

await runAction(async (output, args) => {
  const [base, metadata, declaration, compiler, ...inputs] =
    await Array.fromAsync(args);
  if (
    !output ||
    !base ||
    !metadata ||
    !compiler ||
    !inputs.length ||
    (declaration !== 'true' && declaration !== 'false')
  ) {
    throw new Error(
      'Expected an output, base config, keyword package, declaration setting, and TypeScript directory.',
    );
  }
  const file = resolve(base);
  const config = await readConfig(compiler, file, inputs);
  await writeBazelConfig(
    output,
    file,
    metadata,
    declaration === 'true',
    config,
  );
});
