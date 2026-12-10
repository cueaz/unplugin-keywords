/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';

const directories: string[] = [];
const bundle = (root: string) => join(root, 'dist/entry.js');
const map = (root: string) => join(root, 'keywords.json');
const declarations = (root: string) =>
  join(root, 'node_modules/~keywords/index.d.ts');

const project = async (source: string) => {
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

const runBuilds = async (
  builds: Awaited<ReturnType<typeof project>>[],
  external?: string[],
  exportMap: boolean | string = true,
): Promise<({ success: boolean } | { error: string })[]> => {
  const entry = new URL('../../dist/bun.js', import.meta.url).href;
  const script = `
    import keywords from ${JSON.stringify(entry)};
    const { builds, external, exportMap } = JSON.parse(await Bun.stdin.text());
    const plugin = keywords({ isDev: false, secret: 'fixture', exportMap });
    const workspaceResolver = {
      name: 'workspace-resolver',
      setup(build) {
        build.onResolve({ filter: /^~keywords-internal\\// }, ({ path }) => ({ path, external: true }));
      },
    };
    const results = await Promise.all(builds.map(async (config) => {
      try {
        const { success } = await Bun.build({ ...config, external, plugins: [workspaceResolver, plugin] });
        return { success };
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    }));
    console.log(JSON.stringify(results));
  `;
  return JSON.parse(
    execFileSync('bun', ['--eval', script], {
      encoding: 'utf8',
      input: JSON.stringify({ builds, external, exportMap }),
      timeout: 30_000,
    }),
  );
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
  const results = await runBuilds(options);
  expect(results).toEqual([{ success: true }, { success: true }]);
  for (const [index, { root }] of options.entries()) {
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
  expect(await runBuilds([options])).toEqual([{ success: false }]);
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
  expect(
    await runBuilds([options], ['~keywords-internal/_/internalField']),
  ).toEqual([
    { error: expect.stringContaining('Keyword imports must be bundled') },
  ]);
  await expect(readFile(bundle(options.root))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  await expect(readFile(map(options.root))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

test('rejects a private map inside the configured output directory', async () => {
  const options = await project(
    "export { privateField as token } from '~keywords';",
  );
  const privateMap = join(options.outdir, 'keywords.json');
  expect(await runBuilds([options], undefined, privateMap)).toEqual([
    {
      error: expect.stringContaining(
        'Place the private keyword map outside the bundle outputs.',
      ),
    },
  ]);
  await expect(readFile(privateMap)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(bundle(options.root))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});
