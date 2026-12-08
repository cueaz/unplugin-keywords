/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAction } from './args.js';
import { writeBazelConfig } from './overlay.js';

const require = createRequire(import.meta.url);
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
  return { ...config.options, projectReferences: config.projectReferences };
};

const readNativeConfig = async (dir, { exports, bin }, file) => {
  const importEntry = (entry) =>
    import(pathToFileURL(join(dir, exports[entry])).href);
  const getAccessibleEntries = () => ({ files: [], directories: [] });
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
          directoryExists: serverFS.useOS,
          fileExists: serverFS.useOS,
          getAccessibleEntries,
          readFile: serverFS.useOS,
          realpath: serverFS.useOS,
          stat: serverFS.useOS,
          writeFile: serverFS.error,
          removeFile: serverFS.error,
        }
      : { getAccessibleEntries },
  });
  try {
    const config = api.parseConfigFile(file);
    if (publicApi) {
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
      return { ...config.options, projectReferences: config.projectReferences };
    }
    // 7.0 exposes the inherited paths base through the API and references
    // through --showConfig. Both use this target's TypeScript package.
    const shown = JSON.parse(
      execFileSync(
        process.execPath,
        [
          join(dir, bin.tsc),
          '--showConfig',
          '--pretty',
          'false',
          '--project',
          file,
        ],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      ),
    );
    return {
      ...config.options,
      projectReferences: shown.references?.map((reference) => ({
        ...reference,
        path: resolve(dirname(file), reference.path),
      })),
    };
  } finally {
    if (publicApi) api[Symbol.dispose]();
    else api.close();
  }
};

await runAction(
  async ([output, base, metadata, declaration, compiler, ...rest]) => {
    if (
      !output ||
      !base ||
      !metadata ||
      !compiler ||
      rest.length ||
      (declaration !== 'true' && declaration !== 'false')
    ) {
      throw new Error(
        'Expected an output, base config, keyword package, declaration setting, and TypeScript directory.',
      );
    }
    const dir = resolve(compiler);
    const pkg = require(join(dir, 'package.json'));
    const file = resolve(base);
    const config =
      pkg.main && !pkg.exports
        ? readClassicConfig(require(join(dir, pkg.main)), file)
        : await readNativeConfig(dir, pkg, file);
    await writeBazelConfig(
      output,
      file,
      metadata,
      declaration === 'true',
      config,
    );
  },
);
