/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { createRunner } from '../../src/internal/cli.js';
import { forEachInput } from '../../src/internal/io.js';

it('stops pulling files and closes the iterator after a failed batch', async () => {
  const visited: string[] = [];
  let closed = false;
  async function* files() {
    try {
      yield 'invalid.ts';
      yield 'unread.ts';
    } finally {
      closed = true;
    }
  }
  await expect(
    forEachInput(
      files(),
      async (file) => {
        visited.push(file);
        throw new Error('Invalid file');
      },
      1,
    ),
  ).rejects.toThrow('Invalid file');
  expect(visited).toEqual(['invalid.ts']);
  expect(closed).toBe(true);
});

it('collects the consumer and its linked keywordified distribution', async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'keywords-cli-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'app');
  const dependency = path.join(directory, 'library');
  const modules = path.join(root, 'node_modules');
  const ordinary = path.join(modules, 'ordinary');
  await Promise.all([
    mkdir(ordinary, { recursive: true }),
    mkdir(path.join(dependency, 'dist'), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'app',
        dependencies: { keywordified: '1.0.0', ordinary: '1.0.0' },
      }),
    ),
    writeFile(path.join(root, '.gitignore'), 'ignored.ts\n'),
    writeFile(
      path.join(root, 'ignored.ts'),
      "import * as K from '~keywords'; export const ignored = K.ignoredField;",
    ),
    writeFile(
      path.join(root, 'index.ts'),
      "import * as K from '~keywords'; export const value = K.appField;",
    ),
    writeFile(
      path.join(dependency, 'package.json'),
      JSON.stringify({
        name: 'keywordified',
        keywordified: true,
        exports: { types: './dist/index.d.ts' },
      }),
    ),
    writeFile(path.join(dependency, '.gitignore'), 'dist/\n'),
    writeFile(
      path.join(dependency, 'dist/index.d.ts'),
      "import * as K from '~keywords'; export interface Shape { [K.libraryField]: string; }",
    ),
    writeFile(path.join(ordinary, 'package.json'), '{"name":"ordinary"}'),
    writeFile(
      path.join(ordinary, 'index.js'),
      "import * as K from '~keywords'; export const ignored = K.ordinaryField;",
    ),
    symlink(dependency, path.join(modules, 'keywordified'), 'junction'),
  ]);

  const { collect, run } = createRunner({ root, silent: true });
  expect((await collect()).local).toStrictEqual(
    new Set(['appField', 'libraryField']),
  );
  await run();
  const types = await readFile(
    path.join(modules, '~keywords/index.d.ts'),
    'utf8',
  );
  expect(types).toContain('libraryField');
  expect(types).not.toMatch(/ignoredField|ordinaryField/);
});
