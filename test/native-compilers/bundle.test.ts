/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createRsbuild } from '@rsbuild/core';
import { type Compiler as RspackCompiler, rspack } from '@rspack/core';
import { expect, type TestContext, test } from 'vitest';
import webpack from 'webpack';
import keywords from '../../dist/index.js';
import rspackKeywords from '../../dist/rspack.js';
import webpackKeywords from '../../dist/webpack.js';

const require = createRequire(import.meta.url);
const secret = 'fixture-bundle-seed';
const wireToken = 'haAGmBXZA';
const externalKeywords = /^\0m\/v[a-f0-9]{40}$/;
const invalidExternal = /unresolved keyword import/;

const project = async (context: TestContext) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'native-compiler-')),
  );
  context.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  const linked = join(root, 'linked');
  await mkdir(source);
  await symlink(source, linked, 'junction');
  await writeFile(
    join(source, 'library.mjs'),
    "import * as K from '~keywords'; export const state = { [K.privateFieldA]: 8, [K.privateFieldB]: 13 };",
  );
  await writeFile(
    join(source, 'entry.mjs'),
    [
      "import * as K from '~keywords';",
      "import { state } from './library.mjs';",
      "export { publicWireField as token } from '~keywords/public';",
      'export const result = [state[K.privateFieldA], state[K.privateFieldB], K.privateFieldA, K.privateFieldB];',
    ].join('\n'),
  );
  return linked;
};

const bundlerOptions = (root: string) => ({
  context: root,
  mode: 'production' as const,
  entry: join(root, 'entry.mjs'),
  output: {
    path: join(root, 'dist'),
    filename: 'bundle.cjs',
    library: { type: 'commonjs2' },
  },
  devtool: false as const,
  optimization: {
    minimize: false,
    concatenateModules: false,
    moduleIds: 'named' as const,
  },
});

const pluginOptions = (
  root: string,
  exportMap = join(root, 'private', 'keywords.json'),
) => ({
  isDev: false,
  secret,
  exportMap,
});

const verifyBundle = async (root: string) => {
  const bundle = join(root, 'dist', 'bundle.cjs');
  const source = await readFile(bundle, 'utf8');
  expect(source).not.toMatch(
    /privateFieldA|privateFieldB|publicWireField|~keywords/,
  );
  expect(!source.includes(secret)).toBeTruthy();
  const {
    result: [first, second, a, b],
    token,
  } = require(bundle) as {
    result: [number, number, string, string];
    token: string;
  };
  expect([first, second]).toStrictEqual([8, 13]);
  expect(a).not.toBe(b);
  expect(token).toBe(wireToken);
  expect(
    JSON.parse(await readFile(pluginOptions(root).exportMap, 'utf8')),
  ).toStrictEqual({
    format: 'unplugin-keywords/key-map',
    local: { privateFieldA: a, privateFieldB: b },
    public: { publicWireField: token },
    raw: {},
  });
};

const verifyNoOutput = async (root: string) => {
  await expect(
    readFile(join(root, 'dist', 'bundle.cjs')),
  ).rejects.toMatchObject({
    code: 'ENOENT',
  });
  await expect(readFile(pluginOptions(root).exportMap)).rejects.toMatchObject({
    code: 'ENOENT',
  });
};

interface Stats {
  hasErrors(): boolean;
  toString(options: { all: boolean; errors: boolean }): string;
}

const compile = async (
  compiler: webpack.Compiler | RspackCompiler,
): Promise<Stats> => {
  try {
    return await new Promise<Stats>((resolve, reject) => {
      compiler.run((error, stats) => {
        if (error || !stats)
          reject(error ?? new Error('Missing compiler stats'));
        else resolve(stats);
      });
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      compiler.close((error) => (error ? reject(error) : resolve()));
    });
  }
};

for (const { name, createCompiler } of [
  {
    name: 'webpack',
    createCompiler: (
      root: string,
      external: boolean,
      exportMap?: string,
      cacheDirectory?: string,
    ) =>
      webpack({
        ...bundlerOptions(root),
        cache: cacheDirectory ? { type: 'filesystem', cacheDirectory } : false,
        ...(external && {
          externalsType: 'commonjs',
          externals: externalKeywords,
        }),
        plugins: [
          external
            ? keywords.webpack(pluginOptions(root))
            : webpackKeywords(pluginOptions(root, exportMap)),
        ],
      }),
  },
  {
    name: 'Rspack',
    createCompiler: (
      root: string,
      external: boolean,
      exportMap?: string,
      cacheDirectory?: string,
    ) =>
      rspack({
        ...bundlerOptions(root),
        cache: cacheDirectory
          ? {
              type: 'persistent',
              storage: { type: 'filesystem', directory: cacheDirectory },
            }
          : false,
        ...(external && {
          externalsType: 'commonjs',
          externals: externalKeywords,
        }),
        plugins: [
          external
            ? keywords.rspack(pluginOptions(root))
            : rspackKeywords(pluginOptions(root, exportMap)),
        ],
      }),
  },
]) {
  test(`${name} bundles through a linked root without emitting keyword names`, async (context) => {
    const root = await project(context);
    const compiler = createCompiler(root, false);
    expect.assert(compiler);
    const stats = await compile(compiler);
    expect(
      !stats.hasErrors(),
      stats.toString({ all: false, errors: true }),
    ).toBe(true);
    await verifyBundle(root);
  });

  test(`${name} rejects external keyword bindings before publishing artifacts`, async (context) => {
    const root = await project(context);
    const compiler = createCompiler(root, true);
    expect.assert(compiler);
    const stats = await compile(compiler);
    expect(stats.hasErrors()).toBeTruthy();
    expect(stats.toString({ all: false, errors: true })).toMatch(
      invalidExternal,
    );
    await verifyNoOutput(root);
  });

  test(`${name} reports a fixed property collision before publishing artifacts`, async (context) => {
    const root = await project(context);
    await writeFile(
      join(root, 'entry.mjs'),
      `import * as PK from '~keywords/public';\nexport const table = { ...{ "${wireToken}": 1 }, [PK.publicWireField]: 2 };`,
    );
    const compiler = createCompiler(root, false);
    expect.assert(compiler);
    const stats = await compile(compiler);
    expect(stats.hasErrors()).toBeTruthy();
    expect(stats.toString({ all: false, errors: true })).toMatch(
      /\[COLLISION\].*fixed key.*one object/,
    );
    await verifyNoOutput(root);
  });

  test(`${name} publishes the same keywords and diagnostics in watch and cold builds`, async (context) => {
    const root = await project(context);
    const entry = join(root, 'entry.mjs');
    const replaceEntry = async (source: string) => {
      const staged = join(root, 'entry.next');
      await writeFile(staged, source);
      await rename(staged, entry);
    };
    const compiler = createCompiler(root, false);
    const changed = [
      "import * as K from '~keywords';",
      "import { state } from './library.mjs';",
      'export const result = [K.earlier, state[K.privateFieldA], K.privateFieldB];',
    ].join('\n');
    const invalid = [
      "import * as PK from '~keywords/public';",
      `export const result = { "${wireToken}": 1, [PK.publicWireField]: 2 };`,
    ].join('\n');
    const snapshot = async () => ({
      code: await readFile(join(root, 'dist', 'bundle.cjs'), 'utf8'),
      map: await readFile(pluginOptions(root).exportMap, 'utf8'),
    });
    const message = (stats: Stats) =>
      stats
        .toString({ all: false, errors: true })
        .match(/\[COLLISION\].*fixed key.*one object[^\n]*/)?.[0];
    const reports: Stats[] = [];
    let buildError: Error | undefined;
    const watcher = compiler.watch(
      { poll: 25, aggregateTimeout: 10 },
      (error, stats) => {
        if (error) buildError = error;
        if (stats) reports.push(stats);
      },
    );
    expect.assert(watcher);
    const next = async (
      accept: (stats: Stats) => boolean | Promise<boolean>,
    ) => {
      for (let attempt = 0; attempt < 400; attempt++) {
        if (buildError) throw buildError;
        const report = reports.shift();
        if (report && (await accept(report))) return report;
        await delay(25);
      }
      throw new Error('Watch did not compile the edited keyword inputs.');
    };
    let warm: Awaited<ReturnType<typeof snapshot>>;
    let warmError: string | undefined;
    try {
      await next((stats) => !stats.hasErrors());
      await delay(120);
      await replaceEntry(changed);
      await next(
        async (stats) =>
          !stats.hasErrors() && (await snapshot()).map.includes('"earlier"'),
      );
      warm = await snapshot();
      await delay(120);
      await replaceEntry(invalid);
      warmError = message(await next((stats) => stats.hasErrors()));
      expect(warmError).toBeDefined();
      expect(await snapshot()).toEqual(warm);
    } finally {
      await new Promise<void>((resolve) => watcher.close(() => resolve()));
      await new Promise<void>((resolve) => compiler.close(() => resolve()));
    }
    expect(message(await compile(createCompiler(root, false)))).toBe(warmError);
    await writeFile(entry, changed);
    expect(
      (await compile(createCompiler(root, false))).hasErrors(),
    ).toBeFalsy();
    expect(await snapshot()).toEqual(warm);
  });

  test(`${name} rejects a private map inside the configured output directory`, async (context) => {
    const root = await project(context);
    const map = join(root, 'dist', 'keywords.json');
    const compiler = createCompiler(root, false, map);
    expect.assert(compiler);
    await expect(compile(compiler)).rejects.toThrow(
      'Place the private keyword map outside the bundle outputs.',
    );
    await expect(readFile(map)).rejects.toMatchObject({ code: 'ENOENT' });
    await verifyNoOutput(root);
  });

  test(`${name} preserves finalized output with a persistent cache across compiler instances`, async (context) => {
    const root = await project(context);
    const cache = join(root, 'cache');
    const map = pluginOptions(root).exportMap;
    const code = join(root, 'dist', 'bundle.cjs');
    const snapshot = () => Promise.all([readFile(code), readFile(map)]);
    const bundle = async (cacheDirectory?: string) => {
      const stats = await compile(
        createCompiler(root, false, map, cacheDirectory),
      );
      expect(stats.toString({ all: false, errors: true })).toBe('');
      return snapshot();
    };
    const cold = await bundle(cache);
    expect(await readdir(cache)).not.toHaveLength(0);
    expect(await bundle(cache)).toEqual(cold);

    const entry = join(root, 'entry.mjs');
    const source = await readFile(entry, 'utf8');
    await writeFile(
      entry,
      source.replace('K.privateFieldA,', 'K.added, K.privateFieldA,'),
    );
    const changed = await bundle(cache);
    expect(changed).not.toEqual(cold);
    expect(await bundle()).toEqual(changed);
  });
}

const buildRsbuild = async (root: string, external = false) => {
  const { entry, output, optimization } = bundlerOptions(root);
  const rsbuild = await createRsbuild({
    cwd: root,
    config: {
      logLevel: 'silent',
      plugins: [keywords.rsbuild(pluginOptions(root))],
      source: { entry: { bundle: entry } },
      output: { target: 'node', distPath: { root: output.path } },
      tools: {
        rspack(config) {
          Object.assign(config.output, output);
          config.optimization = { ...config.optimization, ...optimization };
          config.devtool = false;
          if (external) config.externals = externalKeywords;
        },
      },
    },
  });
  const failedBuild: { stats: Stats | undefined } = { stats: undefined };
  rsbuild.onAfterBuild((result) => {
    failedBuild.stats = result.stats;
  });
  if (external) {
    await expect(rsbuild.build()).rejects.toThrow(/Rspack build failed/);
    const { stats } = failedBuild;
    expect.assert(stats);
    expect(stats.hasErrors()).toBeTruthy();
    expect(stats.toString({ all: false, errors: true })).toMatch(
      invalidExternal,
    );
    return;
  }
  const result = await rsbuild.build();
  try {
    expect(result.stats && !result.stats.hasErrors()).toBeTruthy();
  } finally {
    await result.close();
  }
};

test('Rsbuild uses the same linked-root adapter as Rspack', async (context) => {
  const root = await project(context);
  await buildRsbuild(root);
  await verifyBundle(root);
});

test('Rsbuild rejects external keyword bindings without writing artifacts', async (context) => {
  const root = await project(context);
  await buildRsbuild(root, true);
  await verifyNoOutput(root);
});
