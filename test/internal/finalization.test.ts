/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { SourceMap } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import {
  context,
  type Plugin as EsbuildPlugin,
  build as esbuildBuild,
} from 'esbuild';
import { rolldown, watch as watchRolldown } from 'rolldown';
import { rollup, watch as watchRollup } from 'rollup';
import { expect, test } from 'vitest';
import esbuildKeywords from '../../src/esbuild.js';
import { createCounter, createHasher } from '../../src/internal/hash.js';
import rolldownKeywords from '../../src/rolldown.js';
import rollupKeywords from '../../src/rollup.js';

const secret = 'finalization-fixture';

for (const engine of ['rollup', 'rolldown'] as const) {
  test(`${engine} produces the same watch and cold bundle, map, and collision diagnostic`, async (test) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keyword-watch-')),
    );
    test.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const input = join(root, 'entry.js');
    const file = join(root, 'bundle.mjs');
    const map = join(root, 'private.json');
    const options = { isDev: false, secret, exportMap: map };
    const output = { format: 'es' as const, file };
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
    const publicToken = createHasher(secret)('wire');
    const invalid = [
      "import * as PK from '~keywords/public';",
      `export const invalid = { ${publicToken}: 'fixed', [PK.wire]: 'token' };`,
    ].join('\n');
    await writeFile(input, source);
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
      if (event.code === 'ERROR') builds.push(new Error(String(event.error)));
      if (event.code === 'BUNDLE_END') {
        builds.push(true);
        void event.result?.close();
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
    } else {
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
    }
    const diagnostic = (error: unknown) =>
      String(error).match(/\[COLLISION\][^\n]*one object[^\n]*/)?.[0];
    let warm: Awaited<ReturnType<typeof snapshot>>;
    let warmDiagnostic: string | undefined;
    try {
      await nextSuccess(async () => true);
      await delay(125);
      await writeFile(input, updated);
      await nextSuccess(async () => (await snapshot()).map.includes('"added"'));
      warm = await snapshot();
      await delay(125);
      await writeFile(input, invalid);
      warmDiagnostic = diagnostic(
        await next((result) => result instanceof Error),
      );
      expect(warmDiagnostic).toBeDefined();
      expect(await snapshot()).toEqual(warm);
    } finally {
      await close();
    }
    const cold = async () => {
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
    try {
      await cold();
    } catch (error) {
      coldError = error;
    }
    expect(diagnostic(coldError)).toBe(warmDiagnostic);
    await writeFile(input, updated);
    await cold();
    expect(await snapshot()).toEqual(warm);
    expect(warm.code).not.toContain('unplugin-keywords:pending:');
  }, 15_000);

  test(`${engine} keeps a keyword-selected dynamic import semantically correct`, async (test) => {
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
    try {
      const { output } = await bundle.write({
        dir,
        format: 'es',
        entryFileNames: '[name].mjs',
        chunkFileNames: '[name]-[hash].mjs',
      });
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
      if (engine === 'rollup') {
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
      }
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
        expect((await early.generate({ format: 'es' })).output).toHaveLength(2);
      } finally {
        await early.close();
      }
    }
  });
}

for (const kind of [
  'second entry',
  'second import',
  'manifest',
  'disabled tree shaking',
] as const) {
  test(`keeps a Rollup chunk with a surviving consumer or explicit retention (${kind})`, async (test) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keyword-chunk-retention-')),
    );
    test.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const input = join(root, 'entry.js');
    const alternate = join(root, 'alternate.js');
    const first = createCounter(secret)('choice');
    await writeFile(
      input,
      [
        "import * as K from '~keywords';",
        `export const choice = K.choice === ${JSON.stringify(first)} ? import('./yes.js') : import('./no.js');`,
        ...(kind === 'second import'
          ? ["export const load = () => import('./no.js');"]
          : []),
      ].join('\n'),
    );
    await writeFile(alternate, "export const load = () => import('./no.js');");
    await writeFile(join(root, 'yes.js'), 'export const selected = true;');
    await writeFile(join(root, 'no.js'), 'export const selected = false;');
    const bundle = await rollup({
      input: kind === 'second entry' ? [input, alternate] : input,
      treeshake: kind !== 'disabled tree shaking',
      plugins: [
        rollupKeywords({ isDev: false, secret }),
        {
          name: 'retain-manifest-target',
          generateBundle(_options, bundle) {
            if (kind !== 'manifest') return;
            const target = Object.values(bundle).find(
              (item) =>
                item.type === 'chunk' && item.fileName.startsWith('no-'),
            );
            this.emitFile({
              type: 'asset',
              fileName: 'manifest.json',
              source: JSON.stringify({ alternate: target?.fileName }),
            });
          },
        },
      ],
    });
    try {
      const { output } = await bundle.generate({ format: 'es' });
      expect(
        output.some((item) => item.fileName.startsWith('no-')),
      ).toBeTruthy();
      const rootChunk = output.find(
        (item) => item.type === 'chunk' && item.fileName === 'entry.js',
      );
      expect(
        rootChunk?.type === 'chunk' &&
          rootChunk.dynamicImports.some((file) => file.startsWith('no-')),
      ).toBe(kind === 'second import' || kind === 'disabled tree shaking');
    } finally {
      await bundle.close();
    }
  });
}

test('fixed-name esbuild output stays identical when module loading order changes between rebuilds', async (test) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'keyword-esbuild-')),
  );
  test.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const input = join(root, 'entry.js');
  const outfile = join(root, 'bundle.js');
  await writeFile(
    input,
    "export { left } from './left.js'; export { right } from './right.js';",
  );
  await writeFile(
    join(root, 'left.js'),
    "import * as K from '~keywords'; export const left = K.privateLeft;",
  );
  await writeFile(
    join(root, 'right.js'),
    "import * as K from '~keywords'; export const right = K.privateRight;",
  );
  let slow = 'left';
  const loading: EsbuildPlugin = {
    name: 'swap-loading-order',
    setup(build) {
      build.onLoad({ filter: /\/(left|right)\.js$/ }, async ({ path }) => {
        if (path.endsWith(`/${slow}.js`)) await delay(30);
        return undefined;
      });
    },
  };
  const options = {
    absWorkingDir: root,
    entryPoints: [input],
    bundle: true,
    write: false as const,
    outfile,
    format: 'esm' as const,
    sourcemap: 'external' as const,
    sourcesContent: false,
    mangleProps: /./,
    mangleQuoted: true,
    logLevel: 'silent' as const,
    plugins: [loading, esbuildKeywords({ isDev: false, secret })],
  };
  const build = await context(options);
  try {
    const first = await build.rebuild();
    slow = 'right';
    const second = await build.rebuild();
    expect(second.outputFiles).toEqual(first.outputFiles);
    const [javascript] = second.outputFiles.filter(
      ({ path }) => path === outfile,
    );
    expect(javascript?.text).not.toMatch(
      /privateLeft|privateRight|unplugin-keywords:pending:/,
    );
    expect.assert(javascript);
    const values = await import(
      `data:text/javascript;base64,${Buffer.from(javascript.contents).toString('base64')}`
    );
    const counter = createCounter(secret);
    expect(values.left).toBe(counter('privateLeft'));
    expect(values.right).toBe(counter('privateRight'));
    const map = second.outputFiles.find(({ path }) => path.endsWith('.map'));
    expect.assert(map);
    const sourceMap = new SourceMap(JSON.parse(map.text));
    const lines = javascript.text.split('\n');
    const line = lines.findIndex((text) => /\bvar left\b/.test(text));
    expect(line).toBeGreaterThanOrEqual(0);
    const location = sourceMap.findEntry(line, lines[line]!.indexOf('left'));
    expect(location).toMatchObject({
      originalSource: expect.stringMatching(/(?:^|\/)left\.js$/),
      originalLine: 0,
    });

    const publicToken = createHasher(secret)('wire');
    await writeFile(
      input,
      `import * as PK from '~keywords/public'; export const invalid = { ${publicToken}: 1, [PK.wire]: 2 };`,
    );
    const diagnostic = async (run: () => Promise<unknown>) => {
      try {
        await run();
      } catch (error) {
        return String(error).match(/\[COLLISION\][^\n]*one object[^\n]*/)?.[0];
      }
      throw new Error('An esbuild rebuild published a known collision.');
    };
    const warm = await diagnostic(() => build.rebuild());
    expect(warm).toBeDefined();
    expect(await diagnostic(() => esbuildBuild(options))).toBe(warm);
  } finally {
    await build.dispose();
  }
});
