/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import JSON5 from 'json5';
import type * as ClassicTypeScript from 'typescript6';
import { isMissing } from '../io.js';
import { limits } from '../model.js';
import { runAction } from './args.js';
import { type BazelCompilerConfig, writeBazelConfig } from './overlay.js';

interface CompilerManifest {
  main?: string;
  exports?: Record<string, string>;
}

interface NativeConfigDiagnostic {
  code: number;
  text: string;
  fileName?: string | undefined;
}

const require = createRequire(import.meta.url);
const configErrors = <T extends { code: number }>(errors: readonly T[]): T[] =>
  errors.filter(({ code }) => code !== 18002 && code !== 18003);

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
      if (info.size > limits.sourceBytes) {
        throw new Error(`TypeScript config exceeds the input limit: ${file}`);
      }
      const data = readFileSync(file);
      const encoding =
        data[0] === 0xff && data[1] === 0xfe
          ? 'utf-16le'
          : data[0] === 0xfe && data[1] === 0xff
            ? 'utf-16be'
            : 'utf-8';
      return new TextDecoder(encoding).decode(data);
    },
  };
};

type ConfigFileSystem = ReturnType<typeof configFileSystem>;

// The consumer's compiler is selected at runtime, independently of this package's dev compiler.
interface NativeLegacyModule {
  API: new (options: {
    fs: Omit<ConfigFileSystem, 'readFile'> & {
      readFile(path: string): string | null;
    };
  }) => {
    updateSnapshot(options: { openProjects: string[] }): {
      getProject(file: string):
        | {
            compilerOptions: BazelCompilerConfig;
            program: {
              getConfigFileParsingDiagnostics(): readonly NativeConfigDiagnostic[];
            };
          }
        | undefined;
    };
    close(): void;
  };
}

interface NativePublicModule {
  API: new (options: {
    fs: ConfigFileSystem & {
      stat(path: string): symbol | undefined;
      writeFile: symbol;
      removeFile: symbol;
    };
  }) => {
    parseConfigFile(file: string): {
      errors: readonly NativeConfigDiagnostic[];
      options: BazelCompilerConfig;
      projectReferences: BazelCompilerConfig['projectReferences'];
    };
    [Symbol.dispose](): void;
  };
}

const reportNativeConfigErrors = (
  errors: readonly NativeConfigDiagnostic[],
  file: string,
): void => {
  const diagnostics = configErrors(errors);
  if (diagnostics.length) {
    throw new Error(
      diagnostics
        .map(
          ({ fileName, code, text }) =>
            `${fileName ?? file}: TS${code}: ${text}`,
        )
        .join('\n'),
    );
  }
};

const readClassicConfig = (
  ts: typeof ClassicTypeScript,
  file: string,
  fs: ConfigFileSystem,
): BazelCompilerConfig => {
  const diagnostics: ClassicTypeScript.Diagnostic[] = [];
  const config = ts.getParsedCommandLineOfConfigFile(
    file,
    {},
    {
      ...ts.sys,
      directoryExists: fs.directoryExists,
      fileExists: fs.fileExists,
      readFile: fs.readFile,
      realpath: fs.realpath,
      readDirectory: () => [],
      onUnRecoverableConfigFileDiagnostic: (error) => diagnostics.push(error),
    },
  );
  diagnostics.push(...configErrors(config?.errors ?? []));
  if (!config || diagnostics.length) {
    throw new Error(
      ts.formatDiagnostics(diagnostics, {
        getCanonicalFileName: (name) => name,
        getCurrentDirectory: ts.sys.getCurrentDirectory,
        getNewLine: () => '\n',
      }),
    );
  }
  return { ...config.options, projectReferences: config.projectReferences };
};

const readNativeConfig = async (
  dir: string,
  exports: CompilerManifest['exports'],
  file: string,
  fs: ConfigFileSystem,
): Promise<BazelCompilerConfig> => {
  const importEntry = async <T>(entry: string): Promise<T> => {
    const path = exports?.[entry];
    if (typeof path !== 'string') {
      throw new Error(`This TypeScript distribution does not expose ${entry}.`);
    }
    return (await import(pathToFileURL(join(dir, path)).href)) as T;
  };
  if (typeof exports?.['./sync'] === 'string') {
    const { API } = await importEntry<NativePublicModule>('./sync');
    const { serverFS } = await importEntry<{
      serverFS: { useOS: symbol; error: symbol };
    }>('./fs');
    const api = new API({
      fs: {
        ...fs,
        stat: (path) =>
          fs.fileExists(path) || fs.directoryExists(path)
            ? serverFS.useOS
            : undefined,
        writeFile: serverFS.error,
        removeFile: serverFS.error,
      },
    });
    try {
      const config = api.parseConfigFile(file);
      reportNativeConfigErrors(config.errors, file);
      return { ...config.options, projectReferences: config.projectReferences };
    } finally {
      api[Symbol.dispose]();
    }
  }
  if (typeof exports?.['./unstable/sync'] !== 'string') {
    throw new Error(
      'This TypeScript distribution does not expose a supported configuration API.',
    );
  }
  const { API } = await importEntry<NativeLegacyModule>('./unstable/sync');
  const api = new API({
    // The 7.0 API falls back to the host filesystem for undefined reads.
    fs: { ...fs, readFile: (path) => fs.readFile(path) ?? null },
  });
  try {
    const project = api
      .updateSnapshot({ openProjects: [file] })
      .getProject(file);
    if (!project) throw new Error(`Cannot open TypeScript config: ${file}`);
    reportNativeConfigErrors(
      project.program.getConfigFileParsingDiagnostics(),
      file,
    );
    // References belong to the root config. TypeScript validates them but its
    // 7.0 API does not return them. The array also accepts a comment-only config.
    const [config] = JSON5.parse<
      [{ references?: BazelCompilerConfig['projectReferences'] }?]
    >(`[${fs.readFile(file)}\n]`);
    return {
      ...project.compilerOptions,
      projectReferences: config?.references?.map(({ path, circular }) => ({
        circular,
        path: resolve(dirname(file), path),
      })),
    };
  } finally {
    api.close();
  }
};

await runAction(
  async ([output, base, metadata, declaration, compiler, ...inputs]) => {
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
    const dir = resolve(compiler);
    const pkg = require(join(dir, 'package.json')) as CompilerManifest;
    const file = resolve(base);
    const fs = configFileSystem([file, ...inputs]);
    const config =
      pkg.main && !pkg.exports
        ? readClassicConfig(
            require(join(dir, pkg.main)) as typeof ClassicTypeScript,
            file,
            fs,
          )
        : await readNativeConfig(dir, pkg.exports, file, fs);
    await writeBazelConfig(
      output,
      file,
      metadata,
      declaration === 'true',
      config,
    );
  },
);
