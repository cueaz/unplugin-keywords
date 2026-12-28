/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import {
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { rolldown, watch as watchRolldown } from 'rolldown';
import { rollup, watch as watchRollup } from 'rollup';
import { build as buildVite } from 'vite';
import { describe, expect, it } from 'vitest';

import { createCounter, createHasher } from '../../src/internal/hash.js';
import rolldownKeywords from '../../src/rolldown.js';
import rollupKeywords from '../../src/rollup.js';
import viteKeywords from '../../src/vite.js';

const secret = 'finalization-fixture';

describe('internal/chunk-loading', () => {
  for (const engine of ['rollup', 'rolldown', 'vite'] as const) {
    it.for([false, true])(
      `${engine} produces the same watch and cold bundle, map, and collision diagnostic (isDev: %s)`,
      { timeout: 15_000 },
      async (isDev, test) => {
        const root = await realpath(
          await mkdtemp(join(tmpdir(), 'keyword-watch-')),
        );

        test.onTestFinished(() => rm(root, { recursive: true, force: true }));
        const input = join(root, 'entry.js');
        const outDir = join(root, 'dist');
        const file = join(outDir, 'bundle.mjs');
        const map = join(root, 'private.json');
        const options = { isDev, secret, exportMap: map };
        const output = { format: 'es' as const, file };
        const viteWatch = {
          buildDelay: 10,
          chokidar: { usePolling: true, interval: 25 },
        };

        const vite = (watch: boolean) =>
          buildVite({
            configFile: false,
            logLevel: 'silent',
            root,
            plugins: [viteKeywords(options)],
            build: {
              outDir,
              emptyOutDir: false,
              minify: false,
              target: 'esnext',
              watch: watch ? viteWatch : null,
              rollupOptions: {
                input,
                output: { entryFileNames: 'bundle.mjs' },
              },
            },
          });

        await writeFile(
          join(root, 'other.js'),
          "import * as K from '~keywords'; export const token = K.second;",
        );
        const source = [
          "import * as K from '~keywords';",
          "import { token } from './other.js';",
          'export const result = [token, K.first];',
        ].join('\n');
        const updated = source.replace('K.first]', 'K.first, K.added]');
        const removed = updated
          .replace("import { token } from './other.js';", '')
          .replace('[token, K.first', '[K.first');
        const publicToken =
          createHasher(secret)('wire') + (isDev ? '' : '.wire');
        const invalid = [
          "import * as PK from '~keywords/public';",
          `export const invalid = { ${JSON.stringify(publicToken)}: 'fixed', [PK.wire]: 'token' };`,
        ].join('\n');
        await writeFile(input, source);
        let modified = Date.now();

        const edit = async (contents: string) => {
          const staged = join(root, 'entry.next');
          await writeFile(staged, contents);
          // Keep each fixture edit distinct even for watchers with coarse timestamps.
          modified += 2_000;
          const time = new Date(modified);
          await utimes(staged, time, time);
          await rename(staged, input);
        };

        const snapshot = async () => ({
          code: await readFile(file, 'utf8'),
          map: await readFile(map, 'utf8'),
        });

        const builds: (Error | true)[] = [];

        const listen = (event: {
          code: string;
          error?: unknown;
          result?: { close(): Promise<void> } | null;
        }) => {
          if (event.code === 'ERROR')
            builds.push(new Error(String(event.error)));
          if (event.code === 'BUNDLE_END') {
            builds.push(true);
            if (engine !== 'vite') void event.result?.close();
          }
        };

        const next = async (
          accept: (result: Error | true) => boolean | Promise<boolean>,
        ) => {
          for (let i = 0; i < 400; i++) {
            const result = builds.shift();
            if (result && (await accept(result))) return result;
            await delay(25);
          }
          throw new Error('Watch did not compile the edited keyword inputs.');
        };

        const nextSuccess = (check: () => Promise<boolean>) =>
          next(async (result) => {
            if (result instanceof Error) throw result;
            return check();
          });

        let close: () => Promise<void>;
        if (engine === 'rollup') {
          const watcher = watchRollup({
            input,
            output,
            plugins: [rollupKeywords(options)],
            watch: { chokidar: { usePolling: true, interval: 25 } },
          });
          watcher.on('event', listen);
          close = () => watcher.close();
        } else if (engine === 'rolldown') {
          const watcher = watchRolldown({
            input,
            output,
            plugins: [rolldownKeywords(options)],
            watch: {
              watcher: {
                usePolling: true,
                pollInterval: 25,
                compareContentsForPolling: true,
              },
            },
          });
          await watcher.on('event', listen);
          close = () => watcher.close();
        } else {
          const watcher = await vite(true);
          expect.assert('on' in watcher);
          await watcher.on('event', listen);
          close = () => watcher.close();
        }

        const diagnostic = (error: unknown) =>
          String(error).match(/\[COLLISION\][^\n]*one object[^\n]*/)?.[0];

        let warm: Awaited<ReturnType<typeof snapshot>>;
        let warmDiagnostic: string | undefined;
        try {
          await nextSuccess(async () => true);
          await delay(125);
          await edit(updated);
          await nextSuccess(async () =>
            (await snapshot()).map.includes('"added"'),
          );
          warm = await snapshot();
          await delay(125);
          await edit(invalid);
          warmDiagnostic = diagnostic(
            await next((result) => result instanceof Error),
          );
          expect(warmDiagnostic).toBeDefined();
          expect(await snapshot()).toEqual(warm);
          await delay(125);
          await edit(updated);
          await next(async (result) => {
            if (result instanceof Error) {
              if (diagnostic(result) !== warmDiagnostic) throw result;
              return false;
            }
            return (await snapshot()).map.includes('"added"');
          });
          expect(await snapshot()).toEqual(warm);
          await delay(125);
          await edit(removed);
          await nextSuccess(
            async () => !(await snapshot()).map.includes('"second"'),
          );
          if (engine === 'vite') {
            const declarations = await readFile(
              join(root, 'node_modules', '~keywords', 'index.d.ts'),
              'utf8',
            );
            expect(declarations).toContain('as "added"');
            expect(declarations).not.toContain('as "second"');
          }
          await delay(125);
          await edit(updated);
          await nextSuccess(async () =>
            (await snapshot()).map.includes('"second"'),
          );
          expect(await snapshot()).toEqual(warm);
        } finally {
          await close();
        }

        const cold = async () => {
          if (engine === 'vite') return void (await vite(false));
          const bundle =
            engine === 'rollup'
              ? await rollup({ input, plugins: [rollupKeywords(options)] })
              : await rolldown({ input, plugins: [rolldownKeywords(options)] });
          try {
            await bundle.write(output);
          } finally {
            await bundle.close();
          }
        };

        let coldError: unknown;
        await writeFile(input, invalid);
        try {
          await cold();
        } catch (error) {
          coldError = error;
        }
        expect(diagnostic(coldError)).toBe(warmDiagnostic);
        options.isDev = !isDev;
        await expect(cold()).rejects.toThrow(warmDiagnostic!);
        options.isDev = isDev;
        await writeFile(input, updated);
        await cold();
        expect(await snapshot()).toEqual(warm);
        expect(warm.code).not.toContain('unplugin-keywords:pending:');
      },
    );
  }

  for (const engine of ['rollup', 'rolldown'] as const) {
    it(`${engine} keeps a keyword-selected dynamic import semantically correct`, async (test) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), 'keyword-split-')),
      );

      test.onTestFinished(() => rm(root, { recursive: true, force: true }));
      const input = join(root, 'entry.js');
      const first = createCounter(secret)('choice');
      await writeFile(join(root, 'yes.js'), 'export const selected = true;');
      await writeFile(join(root, 'no.js'), 'export const selected = false;');
      const conditional = ` === ${JSON.stringify(first)} ? import("./yes.js") : import("./no.js");`;
      await writeFile(
        input,
        `import * as K from '~keywords'; export const choice = K.choice${conditional}`,
      );
      const dir = join(root, 'late');
      const bundle =
        engine === 'rollup'
          ? await rollup({
              input,
              plugins: [rollupKeywords({ isDev: false, secret })],
            })
          : await rolldown({
              input,
              plugins: [rolldownKeywords({ isDev: false, secret })],
            });

      const bytes = (files: readonly { type: string; code?: string }[]) =>
        files.reduce(
          (size, file) => size + Buffer.byteLength(file.code ?? ''),
          0,
        );

      let keywordSize = 0;
      try {
        const { output } = await bundle.write({
          dir,
          format: 'es',
          entryFileNames: '[name].mjs',
          chunkFileNames: '[name]-[hash].mjs',
        });
        keywordSize = bytes(output);
        const entry = (await import(
          pathToFileURL(join(dir, 'entry.mjs')).href
        )) as { choice: Promise<{ selected: boolean }> };
        expect((await entry.choice).selected).toBeTruthy();
        expect(
          output.every(
            (chunk) =>
              chunk.type === 'asset' ||
              !chunk.code.includes('unplugin-keywords:pending:'),
          ),
        ).toBeTruthy();
        expect(output).toHaveLength(2);
        const entryChunk = output.find(
          (chunk) => chunk.type === 'chunk' && chunk.isEntry,
        );
        expect(
          entryChunk?.type === 'chunk' && entryChunk.dynamicImports,
        ).toEqual([expect.stringMatching(/^yes-/)]);
        const mapped = await bundle.generate({
          format: 'es',
          entryFileNames: '[name].mjs',
          chunkFileNames: '[name]-[hash].mjs',
          sourcemap: true,
        });
        expect(mapped.output.map((item) => item.fileName).sort()).toEqual([
          'entry.mjs',
          'entry.mjs.map',
          expect.stringMatching(/^yes-.*\.mjs$/),
          expect.stringMatching(/^yes-.*\.mjs\.map$/),
        ]);
        const named = await bundle.generate({
          format: 'es',
          chunkFileNames: '[name].js',
        });
        expect(
          named.output.some((item) => item.fileName === 'no.js'),
        ).toBeTruthy();
      } finally {
        await bundle.close();
      }
      if (engine === 'rollup') {
        await writeFile(
          input,
          `export const choice = ${JSON.stringify(first)}${conditional}`,
        );
        const early = await rollup({ input });
        try {
          const literal = await early.generate({
            format: 'es',
            entryFileNames: '[name].mjs',
            chunkFileNames: '[name]-[hash].mjs',
          });
          expect(literal.output).toHaveLength(2);
          expect(keywordSize).toBeLessThanOrEqual(bytes(literal.output));
        } finally {
          await early.close();
        }
      }
    });
  }
});
