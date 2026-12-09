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
import { limits } from '../model.js';
import { runAction } from './args.js';
import { writeBazelConfig } from './overlay.js';

const require = createRequire(import.meta.url);
const configErrors = (errors) =>
  errors.filter(({ code }) => code !== 18002 && code !== 18003);

const parentDirectories = (files) => {
  const directories = new Set();
  for (const file of files) {
    let dir = dirname(file);
    while (!directories.has(dir)) {
      directories.add(dir);
      dir = dirname(dir);
    }
  }
  return directories;
};

const canonicalPath = (path) => {
  try {
    return realpathSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
};

const configFileSystem = (inputs) => {
  const files = new Set(inputs.map((file) => resolve(file)));
  const directories = parentDirectories(files);
  let canonicalFiles;
  let canonicalDirectories;
  const isDeclared = (path, directory) => {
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
    canonicalFiles ??= new Set([...files].map(canonicalPath).filter(Boolean));
    canonicalDirectories ??= parentDirectories(canonicalFiles);
    return (directory ? canonicalDirectories : canonicalFiles).has(canonical);
  };
  const fileInfo = (file) =>
    isDeclared(file, false)
      ? statSync(file, { throwIfNoEntry: false })
      : undefined;
  return {
    directoryExists: (dir) => isDeclared(dir, true),
    fileExists: (file) => fileInfo(file)?.isFile() === true,
    getAccessibleEntries: () => ({ files: [], directories: [] }),
    realpath: (file) => file,
    readFile(file) {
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

const reportNativeConfigErrors = (errors, file) => {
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

const readClassicConfig = (ts, file, fs) => {
  const diagnostics = [];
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

const readNativeConfig = async (dir, { exports }, file, fs) => {
  const importEntry = (entry) =>
    import(pathToFileURL(join(dir, exports[entry])).href);
  const publicApi = typeof exports['./sync'] === 'string';
  if (!publicApi && typeof exports['./unstable/sync'] !== 'string') {
    throw new Error(
      'This TypeScript distribution does not expose a supported configuration API.',
    );
  }
  const { API } = await importEntry(publicApi ? './sync' : './unstable/sync');
  const { serverFS } = publicApi ? await importEntry('./fs') : {};
  const api = new API({
    fs: serverFS
      ? {
          ...fs,
          stat: (path) =>
            fs.fileExists(path) || fs.directoryExists(path)
              ? serverFS.useOS
              : undefined,
          writeFile: serverFS.error,
          removeFile: serverFS.error,
        }
      : // The 7.0 API falls back to the host filesystem for undefined reads.
        { ...fs, readFile: (path) => fs.readFile(path) ?? null },
  });
  try {
    if (publicApi) {
      const config = api.parseConfigFile(file);
      reportNativeConfigErrors(config.errors, file);
      return { ...config.options, projectReferences: config.projectReferences };
    }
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
    const [config] = JSON5.parse(`[${fs.readFile(file)}\n]`);
    return {
      ...project.compilerOptions,
      projectReferences: config?.references?.map(({ path, circular }) => ({
        circular,
        path: resolve(dirname(file), path),
      })),
    };
  } finally {
    if (publicApi) api[Symbol.dispose]();
    else api.close();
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
    const pkg = require(join(dir, 'package.json'));
    const file = resolve(base);
    const fs = configFileSystem([file, ...inputs]);
    const config =
      pkg.main && !pkg.exports
        ? readClassicConfig(require(join(dir, pkg.main)), file, fs)
        : await readNativeConfig(dir, pkg, file, fs);
    await writeBazelConfig(
      output,
      file,
      metadata,
      declaration === 'true',
      config,
    );
  },
);
