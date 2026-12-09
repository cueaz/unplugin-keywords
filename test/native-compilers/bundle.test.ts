/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRsbuild } from '@rsbuild/core';
import { type Compiler as RspackCompiler, rspack } from '@rspack/core';
import { type TestContext, test } from 'vitest';
import webpack from 'webpack';
import keywords from '../../dist/index.js';
import rspackKeywords from '../../dist/rspack.js';
import webpackKeywords from '../../dist/webpack.js';

const require = createRequire(import.meta.url);
const secret = 'fixture-bundle-seed';
const externalKeywords = /^\0m\/v\d+$/;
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

const pluginOptions = (root: string) => ({
  isDev: false,
  secret,
  exportMap: join(root, 'private', 'keywords.json'),
});

const verifyBundle = async (root: string) => {
  const bundle = join(root, 'dist', 'bundle.cjs');
  const source = await readFile(bundle, 'utf8');
  assert.doesNotMatch(
    source,
    /privateFieldA|privateFieldB|publicWireField|~keywords/,
  );
  assert.ok(!source.includes(secret));
  const {
    result: [first, second, a, b],
    token,
  } = require(bundle) as {
    result: [number, number, string, string];
    token: string;
  };
  assert.deepEqual([first, second], [8, 13]);
  assert.notEqual(a, b);
  assert.deepEqual(
    JSON.parse(await readFile(pluginOptions(root).exportMap, 'utf8')),
    {
      local: { privateFieldA: a, privateFieldB: b },
      public: { publicWireField: token },
      raw: {},
    },
  );
};

const verifyNoOutput = async (root: string) => {
  await assert.rejects(readFile(join(root, 'dist', 'bundle.cjs')), {
    code: 'ENOENT',
  });
  await assert.rejects(readFile(pluginOptions(root).exportMap), {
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
    createCompiler: (root: string, external: boolean) =>
      webpack({
        ...bundlerOptions(root),
        ...(external && {
          externalsType: 'commonjs',
          externals: externalKeywords,
        }),
        plugins: [
          external
            ? keywords.webpack(pluginOptions(root))
            : webpackKeywords(pluginOptions(root)),
        ],
      }),
  },
  {
    name: 'Rspack',
    createCompiler: (root: string, external: boolean) =>
      rspack({
        ...bundlerOptions(root),
        ...(external && {
          externalsType: 'commonjs',
          externals: externalKeywords,
        }),
        plugins: [
          external
            ? keywords.rspack(pluginOptions(root))
            : rspackKeywords(pluginOptions(root)),
        ],
      }),
  },
]) {
  test(`${name} bundles through a linked root without emitting keyword names`, async (context) => {
    const root = await project(context);
    const compiler = createCompiler(root, false);
    assert.ok(compiler);
    const stats = await compile(compiler);
    assert.ok(!stats.hasErrors(), stats.toString({ all: false, errors: true }));
    await verifyBundle(root);
  });

  test(`${name} rejects external keyword bindings before publishing artifacts`, async (context) => {
    const root = await project(context);
    const compiler = createCompiler(root, true);
    assert.ok(compiler);
    const stats = await compile(compiler);
    assert.ok(stats.hasErrors());
    assert.match(stats.toString({ all: false, errors: true }), invalidExternal);
    await verifyNoOutput(root);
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
    await assert.rejects(rsbuild.build(), /Rspack build failed/);
    const { stats } = failedBuild;
    assert.ok(stats);
    assert.ok(stats.hasErrors());
    assert.match(stats.toString({ all: false, errors: true }), invalidExternal);
    return;
  }
  const result = await rsbuild.build();
  try {
    assert.ok(result.stats && !result.stats.hasErrors());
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
