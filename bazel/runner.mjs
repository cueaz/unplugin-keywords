/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { runCli } from '../dist/api.js';

// The config action has only config files as inputs. The compiler checks the sources.
const configErrors = (errors) =>
  errors.filter(({ code }) => code !== 18002 && code !== 18003);

const readClassicConfig = (ts, file) => {
  const diagnostics = [];
  const config = ts.getParsedCommandLineOfConfigFile(
    file,
    {},
    {
      ...ts.sys,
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
  return config;
};

const readNativeConfig = ({ API, serverFS }, file) => {
  const api = new API({
    fs: {
      directoryExists: serverFS.useOS,
      fileExists: serverFS.useOS,
      getAccessibleEntries: () => ({ files: [], directories: [] }),
      readFile: serverFS.useOS,
      realpath: serverFS.useOS,
      stat: serverFS.useOS,
      writeFile: serverFS.error,
      removeFile: serverFS.error,
    },
  });
  try {
    const config = api.parseConfigFile(file);
    const diagnostics = configErrors(config.errors);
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
    return config;
  } finally {
    api[Symbol.dispose]();
  }
};

/** Read configuration with the workspace's TypeScript 6 or 7.1+ API. */
export const runBazel = (ts, argv) =>
  runCli(argv, (file) => {
    let config;
    if (typeof ts?.getParsedCommandLineOfConfigFile === 'function') {
      config = readClassicConfig(ts, file);
    } else if (typeof ts?.API === 'function' && ts.serverFS) {
      config = readNativeConfig(ts, file);
    } else {
      throw new TypeError(
        'Expected the TypeScript 6 API or the TypeScript 7.1 API and serverFS.',
      );
    }
    return { ...config.options, projectReferences: config.projectReferences };
  });
