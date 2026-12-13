/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { expect, test } from 'vitest';

const api = new URL('../../dist/api.js', import.meta.url).href;

const startPublisher = (source: string, directory: string, first: boolean) => {
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
        import fs from 'node:fs/promises';
        import { syncBuiltinESMExports } from 'node:module';
        import { basename, join } from 'node:path';
        const [source, directory, first, api] = process.argv.slice(1);
        const rename = fs.rename;
        let reported = false;
        fs.rename = async (from, to) => {
          try {
            await rename(from, to);
          } catch (error) {
            if (first === 'false' && basename(to) === '.keywords-publication' && !reported) {
              reported = true;
              process.send('waiting for publication');
            }
            throw error;
          }
          if (first === 'true' && to === join(directory, 'index.d.ts')) {
            const resume = new Promise(resolve => process.once('message', resolve));
            process.send('index published');
            await resume;
          }
        };
        syncBuiltinESMExports();
        const { writeTypesFromFiles } = await import(api);
        await writeTypesFromFiles([source], directory);
        process.disconnect();
      `,
      source,
      directory,
      String(first),
      api,
    ],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  const exited = once(child, 'exit');
  const message = Promise.race([
    once(child, 'message').then(([value]) => value),
    exited.then(([code, signal]) => ({ code, signal })),
  ]);
  return { child, exited, message };
};

test.for(['normal completion', 'terminated publisher'])(
  'publishes a consistent declaration set after $0',
  { timeout: 15_000 },
  async (scenario, { onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'keywords-publish-process-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const directory = join(root, 'types');
    const source = async (key: string) => {
      const file = join(root, `${key}.js`);
      await writeFile(
        file,
        `
        import * as K from '~keywords';
        import * as PK from '~keywords/public';
        import * as RK from '~keywords/raw';
        export default [K.${key}, PK.${key}, RK.${key}];
      `,
      );
      return file;
    };
    const first = startPublisher(await source('first'), directory, true);
    onTestFinished(() => {
      if (first.child.exitCode === null) first.child.kill();
    });
    expect(await first.message).toBe('index published');
    const second = startPublisher(await source('second'), directory, false);
    onTestFinished(() => {
      if (second.child.exitCode === null) second.child.kill();
    });
    expect(await second.message).toBe('waiting for publication');

    if (scenario === 'terminated publisher') {
      first.child.kill('SIGKILL');
      expect((await first.exited)[0]).not.toBe(0);
    } else {
      first.child.send('resume');
      expect((await first.exited)[0]).toBe(0);
    }
    expect((await second.exited)[0]).toBe(0);
    for (const file of [
      'index.d.ts',
      'public.d.ts',
      'raw.d.ts',
      '.workspace.keywords.jsonl',
    ]) {
      const path = join(directory, file);
      const contents = await readFile(path, 'utf8');
      expect(contents, basename(path)).toContain('second');
      expect(contents, basename(path)).not.toContain('first');
    }
  },
);
