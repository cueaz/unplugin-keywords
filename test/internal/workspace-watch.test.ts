/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, type TestContext } from 'vitest';

import { createRunner } from '../../src/internal/cli.js';

const source = (key: string) =>
  `import * as K from '~keywords'; export const x = K.${key};`;

async function workspace({ onTestFinished }: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'keyword-watch-'));
  const root = join(base, 'project');
  await mkdir(root);
  const controller = new AbortController();
  const errors: unknown[] = [];
  let running: Promise<void> | undefined;
  onTestFinished(async () => {
    controller.abort();
    try {
      await running;
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  const types = (name = 'index') =>
    readFile(join(root, 'node_modules/~keywords', `${name}.d.ts`), 'utf8');

  const waitFor = (key: string, name?: string) =>
    expect
      .poll(() => types(name), { timeout: 4000 })
      .toContain(JSON.stringify(key));

  const write = (file: string, text: string) =>
    writeFile(join(root, file), text);

  const start = async () => {
    running = createRunner({ root, silent: true }).watch(
      controller.signal,
      (error) => errors.push(error),
    );
    await Promise.race([
      running,
      expect.poll(() => types(), { timeout: 4000 }).toContain('export {'),
    ]);
  };

  return { root, base, types, write, waitFor, start, errors };
}

describe('internal/workspace-watch', () => {
  it('keeps an existing publication intact when startup fails', async (ctx) => {
    const { root, write, types } = await workspace(ctx);
    await write('valid.ts', source('previous'));
    const runner = createRunner({ root, silent: true });
    await runner.run();
    const before = await types();
    await write('valid.ts', source('next'));
    await write('invalid.ts', `${source('broken')} const =`);
    await expect(
      runner.watch(new AbortController().signal),
    ).rejects.toMatchObject({ code: 'PARSE_ERROR' });
    expect(await types()).toBe(before);
  });

  it('updates a keywordified dependency and keeps workspace keys', async (ctx) => {
    const { root, write, types, waitFor, start, errors } = await workspace(ctx);
    const pkg = 'node_modules/lib';
    await mkdir(join(root, pkg), { recursive: true });
    await write(
      'package.json',
      JSON.stringify({ dependencies: { lib: '1.0.0' } }),
    );
    await write(
      'node_modules/lib/package.json',
      JSON.stringify({ name: 'lib', keywordified: true }),
    );
    await write('app.ts', source('app'));
    await write('node_modules/lib/index.ts', source('old'));
    await start();
    await waitFor('old');
    await write('node_modules/lib/index.ts', source('next'));
    await waitFor('next');
    expect(await types()).toContain('"app"');
    expect(await types()).not.toContain('"old"');
    expect(errors).toEqual([]);
  });

  it('tracks atomic saves, shared references, namespaces and last-use deletion', async (ctx) => {
    const { root, types, write, waitFor, start, errors } = await workspace(ctx);
    await write('a.ts', source('shared'));
    await write('b.ts', source('shared'));
    await start();
    await write(
      'tmp',
      source('www') +
        "import * as PK from '~keywords/public';import * as RK from '~keywords/raw'; console.log(PK.wire,RK.rawKey);",
    );
    await rename(join(root, 'tmp'), join(root, 'a.ts'));
    await waitFor('www');
    await waitFor('wire', 'public');
    await waitFor('rawKey', 'raw');
    expect(await types()).toContain('"shared"');
    await rm(join(root, 'b.ts'));
    await expect.poll(() => types()).not.toContain('"shared"');
    await write('a.ts', 'export {};');
    await expect.poll(() => types()).not.toContain('"www"');
    await expect.poll(() => types('public')).not.toContain('"wire"');
    expect(errors).toEqual([]);
  });

  it('retains last good keys across a broken save without blocking other files', async (ctx) => {
    const { write, types, waitFor, start, errors } = await workspace(ctx);
    await write('a.ts', source('valid'));
    await start();
    await write('a.ts', `${source('valid')}const = ;`);
    await expect.poll(() => errors.length).toBeGreaterThan(0);
    await write('b.ts', source('other'));
    await waitFor('other');
    expect(await types()).toContain('"valid"');
    await write('a.ts', source('fixed'));
    await waitFor('fixed');
    expect(await types()).not.toContain('"valid"');
  });

  it('follows new directories and ignore changes, excluding symlinks and removed trees', async (ctx) => {
    const { root, base, types, write, waitFor, start, errors } =
      await workspace(ctx);
    await writeFile(join(base, 'outside.ts'), source('outside'));
    await start();
    await mkdir(join(root, 'lib/sub'), { recursive: true });
    await write('lib/sub/a.ts', source('nested'));
    await waitFor('nested');
    await symlink(join(base, 'outside.ts'), join(root, 'link.ts'));
    await write('lib/.gitignore', 'sub/\n');
    await expect.poll(() => types()).not.toContain('"nested"');
    await rm(join(root, 'lib/.gitignore'));
    await waitFor('nested');
    await rm(join(root, 'lib'), { recursive: true });
    await expect.poll(() => types()).not.toContain('"nested"');
    expect(await types()).not.toContain('"outside"');
    expect(errors).toEqual([]);
  });
});
