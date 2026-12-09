/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import keywords from '../../dist/bun.js';

const directories = [];
const bundle = (root) => join(root, 'dist/entry.js');
const map = (root) => join(root, 'keywords.json');
const declarations = (root) => join(root, 'node_modules/~keywords/index.d.ts');
const plugin = () =>
  keywords({ isDev: false, secret: 'fixture', exportMap: true });

const project = async (source) => {
  const root = await mkdtemp(join(tmpdir(), 'keywords-bun-'));
  directories.push(root);
  const entry = join(root, 'entry.js');
  await writeFile(entry, source);
  return {
    root,
    entrypoints: [entry],
    outdir: join(root, 'dist'),
    throw: false,
  };
};

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

test('writes declarations and maps to the root of each successful build', async () => {
  const names = ['firstProjectField', 'secondProjectField'];
  const options = await Promise.all(
    names.map((name) =>
      project(
        `import * as K from '~keywords'; export const value = K.${name};`,
      ),
    ),
  );
  const plugins = [plugin()];
  const results = await Promise.all(
    options.map((config) => Bun.build({ ...config, plugins })),
  );
  for (const [index, { root }] of options.entries()) {
    expect(results[index].success).toBe(true);
    expect(await readFile(bundle(root), 'utf8')).not.toMatch(
      /ProjectField|~keywords/,
    );
    expect(
      Object.keys(JSON.parse(await readFile(map(root), 'utf8')).local),
    ).toEqual([names[index]]);
    const types = await readFile(declarations(root), 'utf8');
    expect(types).toContain(names[index]);
    expect(types).not.toContain(names[1 - index]);
  }
});

test('does not write declarations or a map when the build fails', async () => {
  const options = await project(
    "import * as K from '~keywords'; import './missing.js'; export const value = K.internalField;",
  );
  const result = await Bun.build({ ...options, plugins: [plugin()] });
  expect(result.success).toBe(false);
  await expect(readFile(declarations(options.root))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  await expect(readFile(map(options.root))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

test('rejects an external keyword binding before publishing the bundle', async () => {
  const options = await project(
    "import * as K from '~keywords'; export const value = K.internalField;",
  );
  await expect(
    Promise.resolve().then(() =>
      Bun.build({
        ...options,
        external: ['~keywords-internal/_/internalField'],
        plugins: [plugin()],
      }),
    ),
  ).rejects.toThrow('Keyword imports must be bundled');
  await expect(readFile(bundle(options.root))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  await expect(readFile(map(options.root))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});
