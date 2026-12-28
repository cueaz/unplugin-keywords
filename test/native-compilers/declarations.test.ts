/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { writeTypesFromFiles } from '../../dist/api.js';

const api = new URL('../../dist/api.js', import.meta.url).href;
const resolve = createRequire(import.meta.url).resolve;
const compiler = join(
  dirname(resolve('typescript/package.json')),
  'bin',
  'tsc',
);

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

describe('native-compilers/declarations', () => {
  it.for(['normal completion', 'terminated publisher'])(
    'publishes a consistent declaration set after $0',
    { timeout: 15_000 },
    async (scenario, { onTestFinished }) => {
      const root = await mkdtemp(join(tmpdir(), 'keywords-publish-process-'));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      const directory = join(root, 'node_modules', '~keywords');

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

      await writeTypesFromFiles([await source('committed')], directory);
      const manifest = join(directory, 'package.json');

      const readPackage = async () =>
        JSON.parse(await readFile(manifest, 'utf8')) as {
          exports: Record<string, { types: string }>;
          keywordWorkspace: string;
        };

      const original = await readPackage();
      const originalExports = original.exports;
      const entry = join(root, 'consumer.mts');
      await writeFile(
        entry,
        `
      import { committed as local } from '~keywords';
      import { committed as publicKey } from '~keywords/public';
      import { committed as raw } from '~keywords/raw';
      export const values = [local, publicKey, raw];
    `,
      );
      const first = startPublisher(await source('first'), directory, true);
      onTestFinished(() => {
        if (first.child.exitCode === null) first.child.kill();
      });
      expect(await first.message).toBe('index published');
      expect(await readFile(join(directory, 'index.d.ts'), 'utf8')).toContain(
        'first',
      );
      expect(await readPackage()).toEqual(original);
      execFileSync(
        process.execPath,
        [compiler, '--module', 'nodenext', '--noEmit', entry],
        {
          cwd: root,
          stdio: 'pipe',
        },
      );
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
      const { exports: newExports, keywordWorkspace } = await readPackage();
      expect(newExports).not.toEqual(originalExports);
      for (const [specifier, { types }] of Object.entries(originalExports)) {
        expect(await readFile(join(directory, types), 'utf8')).toContain(
          'committed',
        );
        expect(
          await readFile(join(directory, newExports[specifier]!.types), 'utf8'),
        ).toContain('second');
      }
      for (const file of [
        'index.d.ts',
        'public.d.ts',
        'raw.d.ts',
        keywordWorkspace,
      ]) {
        const path = join(directory, file);
        const contents = await readFile(path, 'utf8');
        expect(contents, basename(path)).toContain('second');
        expect(contents, basename(path)).not.toContain('first');
      }
    },
  );

  it('TypeScript watch resolves the published snapshot after the package changes', {
    timeout: 20_000,
  }, async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'keywords-publish-watch-'));
    const directory = join(root, 'node_modules', '~keywords');
    const source = join(root, 'source.js');
    const consumer = join(root, 'consumer.mts');
    let watcher: ReturnType<typeof spawn> | undefined;
    let exited: ReturnType<typeof once> | undefined;
    onTestFinished(async () => {
      watcher?.kill();
      await exited;
      await rm(root, { recursive: true, force: true });
    });
    await writeFile(
      source,
      "import * as K from '~keywords'; export default K.before;",
    );
    await writeTypesFromFiles([source], directory);
    await writeFile(
      consumer,
      "import { after } from '~keywords'; export const key = after;",
    );
    watcher = spawn(
      process.execPath,
      [
        compiler,
        '--module',
        'nodenext',
        '--noEmit',
        '--watch',
        '--preserveWatchOutput',
        consumer,
      ],
      {
        cwd: root,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    exited = once(watcher, 'exit');
    let output = '';
    watcher.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    watcher.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    await expect
      .poll(() => output, { timeout: 8_000 })
      .toMatch(/TS2305.*after/);
    await writeFile(
      source,
      "import * as K from '~keywords'; export default K.after;",
    );
    await writeTypesFromFiles([source], directory);
    await expect
      .poll(() => output, { timeout: 8_000 })
      .toContain('Found 0 errors');
  });
});
