/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { runCli } from '../dist/api.js';

/** Use the workspace's TypeScript JavaScript API to resolve the base config. */
export const runBazel = (ts, argv) =>
  runCli(argv, (file) => {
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
    for (const error of config?.errors ?? []) {
      // This action reads configuration, so intentionally supplies no sources.
      if (error.code !== 18002 && error.code !== 18003) diagnostics.push(error);
    }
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
  });
