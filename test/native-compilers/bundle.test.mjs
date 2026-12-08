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
import { test } from 'node:test';
import { createRsbuild } from '@rsbuild/core';
import { rspack } from '@rspack/core';
import webpack from 'webpack';
import keywords from '../../dist/index.js';
import rspackKeywords from '../../dist/rspack.js';
import webpackKeywords from '../../dist/webpack.js';

const require = createRequire(import.meta.url);
const secret = 'fixture-bundle-seed';
const externalKeywords = /^\0m\/v\d+$/;
const invalidExternal = /unresolved keyword import/;

const project = async (context) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'native-compiler-')),
  );
  context.after(() => rm(root, { recursive: true, force: true }));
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

const bundlerOptions = (root) => ({
  context: root,
  mode: 'production',
  entry: join(root, 'entry.mjs'),
  output: {
    path: join(root, 'dist'),
    filename: 'bundle.cjs',
    library: { type: 'commonjs2' },
  },
  devtool: false,
  optimization: {
    minimize: false,
    concatenateModules: false,
    moduleIds: 'named',
  },
});

const pluginOptions = (root) => ({
  isDev: false,
  secret,
  exportMap: join(root, 'private', 'keywords.json'),
});

const verifyBundle = async (root) => {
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
  } = require(bundle);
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

const verifyNoOutput = async (root) => {
  await assert.rejects(readFile(join(root, 'dist', 'bundle.cjs')), {
    code: 'ENOENT',
  });
  await assert.rejects(readFile(pluginOptions(root).exportMap), {
    code: 'ENOENT',
  });
};

const compile = async (compiler) => {
  try {
    return await new Promise((resolve, reject) => {
      compiler.run((error, stats) => (error ? reject(error) : resolve(stats)));
    });
  } finally {
    await new Promise((resolve, reject) => {
      compiler.close((error) => (error ? reject(error) : resolve()));
    });
  }
};

for (const [name, factory, plugin] of [
  ['webpack', webpack, webpackKeywords],
  ['Rspack', rspack, rspackKeywords],
]) {
  test(`${name} bundles through a linked root without emitting keyword names`, async (context) => {
    const root = await project(context);
    const compiler = factory({
      ...bundlerOptions(root),
      plugins: [plugin(pluginOptions(root))],
    });
    const stats = await compile(compiler);
    assert.ok(!stats.hasErrors(), stats.toString({ all: false, errors: true }));
    await verifyBundle(root);
  });

  test(`${name} rejects external keyword bindings before publishing artifacts`, async (context) => {
    const root = await project(context);
    const compiler = factory({
      ...bundlerOptions(root),
      externalsType: 'commonjs',
      externals: externalKeywords,
      plugins: [keywords[name.toLowerCase()](pluginOptions(root))],
    });
    const stats = await compile(compiler);
    assert.ok(stats.hasErrors());
    assert.match(stats.toString({ all: false, errors: true }), invalidExternal);
    await verifyNoOutput(root);
  });
}

const buildRsbuild = async (root, external = false) => {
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
          Object.assign(config.optimization, optimization);
          config.devtool = false;
          if (external) config.externals = externalKeywords;
        },
      },
    },
  });
  let stats;
  rsbuild.onAfterBuild((result) => {
    stats = result.stats;
  });
  if (external) {
    await assert.rejects(rsbuild.build(), /Rspack build failed/);
    assert.ok(stats?.hasErrors());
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
