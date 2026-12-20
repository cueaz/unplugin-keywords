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
import { minifySync, transformSync } from 'rolldown/utils';
import { rollup, watch as watchRollup } from 'rollup';
import {
  build as buildVite,
  type Manifest,
  type Plugin as VitePlugin,
} from 'vite';
import { describe, expect, it } from 'vitest';
import { fileReferences } from '../../src/internal/chunk-pruning.js';
import { createCounter, createHasher } from '../../src/internal/hash.js';
import { cleanServerInventory } from '../../src/internal/vite-output.js';
import rolldownKeywords from '../../src/rolldown.js';
import rollupKeywords from '../../src/rollup.js';
import viteKeywords from '../../src/vite.js';

const secret = 'finalization-fixture';

describe('internal/finalization', () => {
  it('output reference matching preserves suffix matches and encoded names', () => {
    const files = [
      'first/abcd.js',
      'second/bcd.js',
      'third/bcd.js',
      'fourth/cd.js',
      'five/x-y.js',
    ];
    const references = fileReferences(files);
    expect(
      [...references('assets/abcd.js and abcd.js, x%2Dy.js')].sort(),
    ).toEqual([...files].sort());
    expect([...references('x%2Fy.js and a'.repeat(1024))]).toEqual([]);
  });

  it('matches byte assets across UTF-8, URL escape, and filename boundaries', () => {
    const files = ['x-y.js', 'π.js', 'long-name.js'];
    const references = fileReferences(files);
    const block = 64 * 1024;
    const prefix = Buffer.from('x-y.js outside the view');
    for (const [text, leftBytes, file] of [
      ['x%2Dy.js', 2, files[0]],
      ['x%2Dy.js', 3, files[0]],
      ['π.js', 1, files[1]],
      ['long-name.js', 6, files[2]],
    ] as const) {
      const bytes = Buffer.concat([
        prefix,
        Buffer.alloc(block - leftBytes, 0xff),
        Buffer.from(text),
      ]);
      expect([...references(bytes.subarray(prefix.length))]).toEqual([file]);
    }
  });

  it('finds an output reference after a two-megabyte repeating filename prefix', () => {
    const prefix = 'a'.repeat(1024);
    const files = Array.from({ length: 100 }, (_, i) => `${prefix}-${i}.js`);
    const references = fileReferences(files);
    const contents = Buffer.alloc(2 * 1024 * 1024, 'a');
    const suffix = files.at(-1)!;
    expect([...references(contents)]).toEqual([]);
    expect([
      ...references(Buffer.concat([contents, Buffer.from(suffix)])),
    ]).toEqual([suffix]);
  });

  it('Rollup removes the byte sourcemap of a pruned chunk', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'keyword-binary-sourcemaps-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const input = join(root, 'entry.js');
    const choice = JSON.stringify(createCounter(secret)('choice'));
    await Promise.all([
      writeFile(
        input,
        `import * as K from '~keywords'; export const selected = K.choice === ${choice} ? import('./yes.js') : import('./no.js');`,
      ),
      writeFile(join(root, 'yes.js'), 'export default true;'),
      writeFile(join(root, 'no.js'), 'export default false;'),
    ]);
    const packedMaps: string[] = [];
    const bundle = await rollup({
      input,
      plugins: [
        rollupKeywords({ isDev: false, secret }),
        {
          name: 'binary-sourcemaps',
          generateBundle(_, files) {
            for (const item of Object.values(files)) {
              if (item.type !== 'asset' || !item.fileName.endsWith('.map'))
                continue;
              expect.assert(typeof item.source === 'string');
              item.source = new TextEncoder().encode(item.source);
              packedMaps.push(item.fileName);
            }
          },
        },
      ],
    });
    onTestFinished(() => bundle.close());
    const { output } = await bundle.generate({ format: 'es', sourcemap: true });
    expect(packedMaps).toContainEqual(
      expect.stringMatching(/^no-.*\.js\.map$/),
    );
    expect(output.map(({ fileName }) => fileName)).not.toContainEqual(
      expect.stringMatching(/^no-/),
    );
    expect(output).toContainEqual(
      expect.objectContaining({
        fileName: expect.stringMatching(/^yes-.*\.js\.map$/),
        source: expect.any(Uint8Array),
      }),
    );
  });

  it('SSR pruning preserves unrelated modules and custom preload URLs', () => {
    const manifest = {
      thirdParty: ['/custom'],
      live: ['/current', '/external', '/old'],
      retired: ['/old'],
    };
    const known = {
      modules: new Set(['live', 'retired']),
      urls: new Set(['/current', '/old']),
    };
    const current = { modules: new Set(['live']), urls: new Set(['/current']) };
    expect(
      JSON.parse(cleanServerInventory(manifest, [current], known)!),
    ).toEqual({ thirdParty: ['/custom'], live: ['/current', '/external'] });
  });

  it('omits empty virtual preload entries when Vite builds in a different root', async ({
    onTestFinished,
  }) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keyword-external-root-')),
    );
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await Promise.all([
      writeFile(
        join(root, 'index.html'),
        '<script type="module" src="/client.js"></script>',
      ),
      writeFile(
        join(root, 'client.js'),
        "import * as K from '~keywords'; globalThis.kept = K.clientField;",
      ),
    ]);
    const result = await buildVite({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [viteKeywords({ secret, isDev: false })],
      build: { write: false, minify: false, ssrManifest: true },
    });
    const output = Array.isArray(result) ? result[0] : result;
    expect.assert(output && 'output' in output);
    const manifest = output.output.find(
      ({ fileName }) => fileName === '.vite/ssr-manifest.json',
    );
    expect.assert(manifest?.type === 'asset');
    const entries: Record<string, unknown> = JSON.parse(
      manifest.source.toString(),
    );
    expect(Object.keys(entries)).toContain('client.js');
    expect(Object.keys(entries).every((key) => !key.includes('\0'))).toBe(true);
    expect(manifest.source.toString()).not.toContain(process.cwd());
  });

  it('keeps Vite’s merged manifest consistent across split and inline outputs', async ({
    onTestFinished,
  }) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keyword-mixed-outputs-')),
    );
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const value = JSON.stringify(createCounter(secret)('choice'));
    const input = join(root, 'entry.js');
    await Promise.all([
      writeFile(
        input,
        `import * as K from '~keywords'; export const route = K.choice === ${value} ? import('./live.js') : import('./dead.js');`,
      ),
      writeFile(join(root, 'live.js'), 'export const selected = true;'),
      writeFile(join(root, 'dead.js'), 'export const selected = false;'),
    ]);
    const result = await buildVite({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [viteKeywords({ secret, isDev: false })],
      build: {
        manifest: true,
        ssrManifest: true,
        minify: false,
        rolldownOptions: {
          input,
          output: [
            {
              format: 'es',
              entryFileNames: 'split/[name].mjs',
              chunkFileNames: 'split/[name]-[hash].mjs',
            },
            {
              format: 'es',
              entryFileNames: 'inline/[name].mjs',
              codeSplitting: false,
            },
          ],
        },
      },
    });
    expect(Array.isArray(result)).toBe(true);
    const dir = join(root, 'dist');
    const manifest = JSON.parse(
      await readFile(join(dir, '.vite/manifest.json'), 'utf8'),
    ) as Manifest;
    expect(
      Object.values(manifest).some(({ file }) =>
        file.startsWith('split/dead-'),
      ),
    ).toBe(false);
    for (const { file } of Object.values(manifest))
      await readFile(join(dir, file));
  });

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

  it('Rollup folds keyword comparisons while preserving references, effects and initializers', async ({
    onTestFinished,
  }) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keyword-specialize-')),
    );
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const input = join(root, 'entry.js');
    const token = JSON.stringify(createCounter(secret)('condition'));
    await writeFile(
      input,
      `
    import * as K from '~keywords';
    let effects = 0;
    let tdz = false;
    const flag = globalThis.keywordTestFlag;
    try { tdz = later === ${token} ? false : flag; } catch (error) { tdz = error instanceof ReferenceError; }
    const later = K.condition;
    const receiver = { read() { return this === undefined; } };
    const accessor = { get value() { effects++; return 1; } };
    export const call = (later !== ${token} ? flag : receiver.read)();
    export const anonymous = later === ${token} ? function () {} : flag;
    export const sideEffect = (void accessor.value, later === ${token}) ? 2 : 3;
    export { tdz, effects };
  `,
    );
    const bundle = await rollup({
      input,
      plugins: [rollupKeywords({ isDev: false, secret })],
    });
    try {
      const file = join(root, 'entry.mjs');
      await bundle.write({ file, format: 'es', sourcemap: true });
      const result = await import(pathToFileURL(file).href);
      expect(result.call).toBe(true);
      expect(result.anonymous.name).toBe('');
      expect(result.sideEffect).toBe(2);
      expect(result.effects).toBe(1);
      expect(result.tdz).toBe(true);
    } finally {
      await bundle.close();
    }
  });

  it.for<{
    minify: boolean;
    manifest: boolean | string;
    ssrManifest: boolean | string;
    consumer?:
      | 'asset'
      | 'later hook'
      | 'output hook'
      | 'preload hook'
      | 'encoded preload';
  }>([
    { minify: true, manifest: false, ssrManifest: false },
    { minify: false, manifest: false, ssrManifest: false },
    { minify: true, manifest: true, ssrManifest: false },
    { minify: false, manifest: false, ssrManifest: true },
    {
      minify: true,
      manifest: 'meta/client.json',
      ssrManifest: 'meta/server.json',
    },
    { minify: false, manifest: true, ssrManifest: true, consumer: 'asset' },
    { minify: true, manifest: true, ssrManifest: true, consumer: 'later hook' },
    {
      minify: true,
      manifest: true,
      ssrManifest: true,
      consumer: 'output hook',
    },
    {
      minify: true,
      manifest: true,
      ssrManifest: true,
      consumer: 'preload hook',
    },
    {
      minify: true,
      manifest: true,
      ssrManifest: true,
      consumer: 'encoded preload',
    },
  ])(
    'Vite projects the surviving chunks into HTML and manifests ($minify, $manifest, $ssrManifest, $consumer)',
    async ({ consumer, ...options }, test) => {
      const preload =
        consumer === 'preload hook' || consumer === 'encoded preload';
      const root = await realpath(
        await mkdtemp(join(tmpdir(), 'keyword-vite-split-')),
      );
      test.onTestFinished(() => rm(root, { recursive: true, force: true }));
      const first = JSON.stringify(createCounter(secret)('choice'));
      await Promise.all([
        writeFile(
          join(root, 'index.html'),
          '<script type="module" src="/entry.js"></script>',
        ),
        writeFile(
          join(root, 'entry.js'),
          `import * as K from '~keywords'; globalThis.choice = K.choice === ${first} ? import('./yes.js') : import('./no.js');`,
        ),
        writeFile(
          join(root, 'yes.js'),
          "import './yes.css'; export const selected = true;",
        ),
        writeFile(join(root, 'yes.css'), ':root { color: green; }'),
        writeFile(join(root, 'no.js'), 'export const selected = false;'),
      ]);
      let referenced: string | undefined;
      const record: VitePlugin = {
        name: 'record-optional-chunk',
        generateBundle: {
          order: 'pre',
          handler(_output, bundle) {
            referenced = Object.keys(bundle).find((file) =>
              /^assets\/no-.*\.js$/.test(file),
            );
          },
        },
      };
      const reference: VitePlugin = {
        name: 'publish-optional-chunk',
        ...(consumer === 'later hook' && { enforce: 'post' }),
        generateBundle() {
          expect.assert(referenced);
          this.emitFile({
            type: 'asset',
            fileName: 'independent.json',
            source: JSON.stringify({ alternate: referenced }),
          });
        },
      };
      const built = await buildVite({
        base: './',
        configFile: false,
        logLevel: 'silent',
        root,
        plugins: [
          viteKeywords({ isDev: false, secret }),
          consumer && record,
          (consumer === 'asset' || consumer === 'later hook') && reference,
        ],
        build: {
          ...options,
          write: false,
          sourcemap: true,
          ...(consumer === 'output hook' && {
            rolldownOptions: { output: { plugins: [reference] } },
          }),
          ...(preload && {
            modulePreload: {
              resolveDependencies(_file, dependencies) {
                expect.assert(referenced);
                const alternate =
                  consumer === 'encoded preload'
                    ? referenced.replace('/no-', '/%6Eo-')
                    : referenced;
                return [...dependencies, alternate];
              },
            },
          }),
        },
      });
      const generated = Array.isArray(built) ? built[0] : built;
      expect.assert(generated && 'output' in generated);
      const files = generated.output.map((item) => item.fileName);
      const entry = generated.output.find(
        (item) => item.type === 'chunk' && item.isEntry,
      );
      expect.assert(entry?.type === 'chunk');
      expect(entry.dynamicImports).toEqual([
        expect.stringMatching(/^assets\/yes-.*\.js$/),
      ]);
      const [live] = entry.dynamicImports;
      expect(files).toEqual(
        expect.arrayContaining([
          'index.html',
          live,
          `${live}.map`,
          expect.stringMatching(/^assets\/yes-.*\.css$/),
        ]),
      );
      expect(entry.code).toContain('yes-');
      if (preload) {
        expect.assert(referenced);
        const basename = referenced.split('/').at(-1)!;
        expect(entry.code).toContain(
          consumer === 'encoded preload'
            ? basename.replace(/^n/, '%6E')
            : basename,
        );
      } else expect(entry.code).not.toContain('no-');
      const alternateFiles = files.filter((file) =>
        /^assets\/no-.*\.js(?:\.map)?$/.test(file),
      );
      expect(alternateFiles.sort()).toEqual(
        consumer ? [referenced, `${referenced}.map`] : [],
      );
      const readManifest = (path: string): unknown => {
        const item = generated.output.find((item) => item.fileName === path);
        expect.assert(item?.type === 'asset');
        return JSON.parse(item.source.toString());
      };
      if (options.manifest) {
        const manifest = readManifest(
          options.manifest === true ? '.vite/manifest.json' : options.manifest,
        ) as Manifest;
        expect(manifest['yes.js']).toMatchObject({
          file: live,
          css: [expect.stringMatching(/^assets\/yes-.*\.css$/)],
        });
        expect(manifest['index.html']?.file).toBe(entry.fileName);
        expect(Object.hasOwn(manifest, 'no.js')).toBe(Boolean(consumer));
        if (!consumer)
          expect(manifest['index.html']?.dynamicImports).toEqual(['yes.js']);
        for (const chunk of Object.values(manifest)) {
          expect(files).toContain(chunk.file);
          for (const dependency of [
            ...(chunk.imports ?? []),
            ...(chunk.dynamicImports ?? []),
          ])
            expect(Object.hasOwn(manifest, dependency)).toBe(true);
        }
      }
      if (options.ssrManifest) {
        const manifest = readManifest(
          options.ssrManifest === true
            ? '.vite/ssr-manifest.json'
            : options.ssrManifest,
        ) as Record<string, string[]>;
        expect(
          manifest['yes.js']?.map((file) => file.replace(/^\.\//, '')),
        ).toContain(live);
        expect(Object.hasOwn(manifest, 'no.js')).toBe(Boolean(consumer));
        for (const file of Object.values(manifest).flat())
          expect(files).toContain(file.replace(/^\.\//, ''));
      }
    },
  );

  it.for<{
    cssCodeSplit: boolean;
    manifest: boolean;
    identity?: boolean;
    pureCss?: boolean;
    cssEntry?: boolean;
    assetConsumer?: boolean;
  }>([
    { cssCodeSplit: false, manifest: false },
    { cssCodeSplit: false, manifest: true },
    { cssCodeSplit: true, manifest: false },
    { cssCodeSplit: true, manifest: true },
    { cssCodeSplit: true, manifest: true, identity: true },
    { cssCodeSplit: true, manifest: true, pureCss: true },
    { cssCodeSplit: true, manifest: true, cssEntry: true },
    { cssCodeSplit: true, manifest: true, assetConsumer: true },
  ])(
    'Vite emits assets for live routes and independent consumers ($cssCodeSplit, $manifest, $identity, $pureCss, $cssEntry, $assetConsumer)',
    async (options, test) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), 'keyword-vite-assets-')),
      );
      test.onTestFinished(() => rm(root, { recursive: true, force: true }));
      const {
        cssCodeSplit,
        manifest,
        identity,
        pureCss,
        cssEntry,
        assetConsumer,
      } = options;
      const value = JSON.stringify(createCounter(secret)('choice'));
      await Promise.all(
        Object.entries({
          'index.html':
            '<body><script type="module" src="/entry.js"></script></body>',
          'entry.js': `import * as K from '~keywords'; globalThis.choice = K.choice === ${value} ? import('./live.js') : import('./dead.${pureCss ? 'css' : 'js'}');`,
          'live.js': "import './live.css'; export const route = 'live';",
          'dead.js':
            "import './dead.css'; import url from './dead.txt?url'; export const route = url;",
          'live.css':
            'body { --live-style: 1; background-image: url(./shared.svg); }',
          'dead.css':
            'body { --dead-style: 1; background-image: url(./dead.svg), url(./shared.svg); }',
          'dead.txt': 'keyword dead route payload',
          'dead.svg':
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>',
          'shared.svg':
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"/>',
        }).map(([file, source]) => writeFile(join(root, file), source)),
      );
      const result = await buildVite({
        configFile: false,
        root,
        base: './',
        logLevel: 'silent',
        plugins: [
          viteKeywords({ isDev: false, secret }),
          assetConsumer && {
            name: 'publish-download-link',
            generateBundle(_output, bundle) {
              const download = Object.keys(bundle).find((file) =>
                /^assets\/dead-.*\.txt$/.test(file),
              );
              expect.assert(download);
              this.emitFile({
                type: 'asset',
                fileName: 'download.json',
                source: JSON.stringify({ download }),
              });
            },
          },
        ],
        build: {
          write: false,
          assetsInlineLimit: 0,
          cssCodeSplit,
          manifest,
          ssrManifest: manifest,
          ...(cssEntry && {
            rolldownOptions: {
              input: {
                app: join(root, 'index.html'),
                styles: join(root, 'dead.css'),
              },
            },
          }),
          ...(identity && {
            modulePreload: {
              resolveDependencies: (_file, dependencies) => dependencies,
            },
          }),
        },
      });
      expect.assert('output' in result);
      const files = result.output.map((file) => file.fileName);
      expect(files).toContainEqual(
        expect.stringMatching(/^assets\/shared-.*\.svg$/),
      );
      expect(files.filter((file) => /^assets\/dead-/.test(file))).toEqual(
        cssEntry
          ? [expect.stringMatching(/^assets\/dead-.*\.svg$/)]
          : assetConsumer
            ? [expect.stringMatching(/^assets\/dead-.*\.txt$/)]
            : [],
      );
      const stylesheets = result.output.filter(
        (item) => item.type === 'asset' && item.fileName.endsWith('.css'),
      );
      expect(stylesheets).toHaveLength(cssEntry ? 2 : 1);
      const css = stylesheets
        .map((sheet) => (sheet.type === 'asset' ? sheet.source.toString() : ''))
        .join('\n');
      expect(css).toContain('--live-style');
      expect(css.includes('--dead-style')).toBe(Boolean(cssEntry));
      for (const item of result.output)
        if (item.type === 'asset' && item.fileName.endsWith('manifest.json'))
          expect(item.source.toString()).not.toMatch(
            cssEntry
              ? /dead\.(js|txt)/
              : assetConsumer
                ? /dead\.(js|css)/
                : /dead[.-]/,
          );
    },
  );

  it.for<{
    format: 'es' | 'iife';
    shared?: boolean;
    inline?: boolean;
    opaque?: boolean;
  }>([
    { format: 'es' },
    { format: 'es', shared: true },
    { format: 'es', inline: true },
    { format: 'es', opaque: true },
    { format: 'iife' },
    { format: 'iife', opaque: true },
  ])(
    'Vite preserves reachable worker artifacts ($format, $shared, $inline, $opaque)',
    async ({ format, shared, inline, opaque }, test) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), 'keyword-worker-assets-')),
      );
      test.onTestFinished(() => rm(root, { recursive: true, force: true }));
      const workerEntry = (path: string) =>
        `export const boot = () => new Worker(new URL('${path}', import.meta.url), { type: '${format === 'es' ? 'module' : 'classic'}' });`;
      const worker = inline
        ? "import Worker from './background.js?worker&inline'; export const boot = () => new Worker();"
        : workerEntry('./background.js');
      await Promise.all(
        Object.entries({
          'index.html': '<script type="module" src="/entry.js"></script>',
          'entry.js':
            "import * as K from '~keywords'; globalThis.route = (K.route !== '!never-a-key' ? import('./live.js') : import('./dead.js')).then(({boot})=>boot());",
          'live.js': opaque
            ? workerEntry('./loader.js')
            : shared
              ? worker
              : "export const boot = () => 'live';",
          'dead.js': `${worker}\nconsole.log('unselected branch');`,
          'background.js':
            format === 'es'
              ? "self.onmessage = async () => postMessage((await import('./remote.js')).data);"
              : "self.onmessage = () => postMessage('UNSELECTED_WORKER_PAYLOAD');",
          'remote.js': "export const data = 'UNSELECTED_WORKER_PAYLOAD';",
          'loader.js':
            format === 'es'
              ? 'self.onmessage = async ({ data }) => postMessage((await import(/* @vite-ignore */ data)).data);'
              : 'self.onmessage = ({ data }) => importScripts(data);',
        }).map(([file, source]) => writeFile(join(root, file), source)),
      );
      let userWorkerBuilds = 0;
      const built = await buildVite({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: [viteKeywords({ isDev: false, secret })],
        worker: {
          format,
          plugins: () => [
            {
              name: 'worker-observer',
              generateBundle() {
                userWorkerBuilds++;
              },
            },
          ],
        },
        build: {
          assetsInlineLimit: 0,
          write: false,
          manifest: true,
          ssrManifest: true,
          sourcemap: true,
        },
      });
      expect.assert('output' in built);
      expect(userWorkerBuilds).toBeGreaterThan(0);
      const visible = built.output.map((file) => file.fileName);
      expect(visible.some((file) => /^assets\/dead-/.test(file))).toBe(
        Boolean(opaque),
      );
      for (const name of ['background', 'remote']) {
        const files = visible.filter((file) =>
          file.startsWith(`assets/${name}-`),
        );
        if ((shared || opaque) && (name === 'background' || format === 'es'))
          expect(files.sort()).toEqual([
            expect.stringMatching(/\.js$/),
            expect.stringMatching(/\.js\.map$/),
          ]);
        else expect(files).toEqual([]);
      }
      const payload = built.output.some((file) =>
        (file.type === 'asset' ? file.source.toString() : file.code).includes(
          'UNSELECTED_WORKER_PAYLOAD',
        ),
      );
      expect(payload).toBe(Boolean(shared || opaque));
    },
  );

  it.for(['single', 'shared directory', 'separate directories'] as const)(
    'Vite watch publishes current manifests for $0',
    {
      timeout: 15_000,
    },
    async (layout, test) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), 'keyword-watch-manifest-')),
      );
      test.onTestFinished(() => rm(root, { recursive: true, force: true }));
      const input = join(root, 'entry.js');
      const value = JSON.stringify(createCounter(secret)('choice'));
      const source = (operator: string) =>
        `import * as K from '~keywords'; globalThis.choice = K.choice ${operator} ${value} ? import('./yes.js') : import('./no.js');`;
      await Promise.all([
        writeFile(
          join(root, 'index.html'),
          '<script type="module" src="/entry.js"></script>',
        ),
        writeFile(join(root, 'yes.js'), 'export const selected = true;'),
        writeFile(
          join(root, 'no.js'),
          layout === 'single'
            ? "export const selected = new Worker(new URL('./background.js', import.meta.url));"
            : 'export const selected = false;',
        ),
        writeFile(
          join(root, 'background.js'),
          "postMessage('watched worker');",
        ),
        writeFile(input, source('===')),
      ]);
      const snapshots: {
        files: string[];
        manifest: string | undefined;
        ssrManifest: string;
      }[] = [];
      const capture: VitePlugin = {
        name: 'capture-manifest-output',
        writeBundle(_output, bundle) {
          const manifest = bundle['.vite/manifest.json'];
          const ssrManifest = bundle['.vite/ssr-manifest.json'];
          expect.assert(ssrManifest?.type === 'asset');
          snapshots.push({
            files: Object.keys(bundle).sort(),
            manifest:
              manifest?.type === 'asset'
                ? manifest.source.toString()
                : undefined,
            ssrManifest: ssrManifest.source.toString(),
          });
        },
      };
      // Vite 8 translates its Chokidar-compatible options to Rolldown polling.
      const polling = {
        buildDelay: 10,
        chokidar: { usePolling: true, interval: 25 },
      };
      const variants = layout === 'single' ? ['one'] : ['one', 'two'];
      const outputs = variants.map((variant) => ({
        dir:
          layout === 'separate directories'
            ? join(root, 'dist', variant)
            : join(root, 'dist'),
        format: 'es' as const,
        entryFileNames: `${variant}/[name].mjs`,
        chunkFileNames: `${variant}/assets/[name]-[hash].mjs`,
      }));
      const build = (watch: boolean) =>
        buildVite({
          configFile: false,
          root,
          base: '/preview/',
          logLevel: 'silent',
          plugins: [viteKeywords({ isDev: false, secret }), capture],
          build: {
            write: true,
            manifest: true,
            ssrManifest: true,
            minify: false,
            sourcemap: true,
            emptyOutDir: false,
            outDir: join(root, 'dist'),
            rolldownOptions: {
              input,
              output: layout === 'single' ? outputs[0]! : outputs,
            },
            watch: watch ? polling : null,
          },
        });
      const watcher = await build(true);
      expect.assert('on' in watcher);
      test.onTestFinished(() => watcher.close());
      const errors: unknown[] = [];
      let completed = 0;
      await watcher.on('event', (event) => {
        if (event.code === 'ERROR') errors.push(event.error);
        if (event.code === 'END') completed = snapshots.length;
      });
      const expectSelection = async (
        live: 'yes' | 'no',
        dead: 'yes' | 'no',
      ) => {
        const matches = () =>
          variants.map((variant) =>
            snapshots
              .slice(0, completed)
              .findLast(({ files }) =>
                files.some((file) =>
                  file.startsWith(`${variant}/assets/${live}-`),
                ),
              ),
          );
        await expect
          .poll(() => errors.length > 0 || matches().every(Boolean), {
            timeout: 5_000,
          })
          .toBeTruthy();
        expect(errors).toEqual([]);
        const selected = matches().filter((snapshot) => snapshot !== undefined);
        const final = snapshots
          .slice(0, completed)
          .findLast((snapshot) => selected.includes(snapshot));
        expect.assert(final);
        expect(
          selected.some((snapshot) => snapshot.manifest !== undefined),
        ).toBe(true);
        for (const snapshot of selected) {
          if (layout === 'single')
            expect(
              snapshot.files.some((file) =>
                /^assets\/background-.*\.js$/.test(file),
              ),
            ).toBe(live === 'no');
          expect(
            snapshot.files.some((file) => file.includes(`/assets/${dead}-`)),
          ).toBe(false);
          for (const manifest of [
            snapshot.manifest,
            layout === 'shared directory' && snapshot !== final
              ? undefined
              : snapshot.ssrManifest,
          ]) {
            if (manifest === undefined) continue;
            expect(manifest).toContain(`${live}.js`);
            expect(manifest).not.toContain(`${dead}.js`);
          }
        }
        const ssr = JSON.parse(final.ssrManifest) as Record<string, string[]>;
        const liveUrls = (
          layout === 'separate directories' ? [final] : selected
        )
          .flatMap(({ files }) =>
            files.filter(
              (file) =>
                file.includes(`/assets/${live}-`) && file.endsWith('.mjs'),
            ),
          )
          .map((file) => `/preview/${file}`);
        expect(ssr[`${live}.js`]).toEqual(liveUrls);
        return final;
      };
      await expectSelection('yes', 'no');
      await delay(125);
      const next = join(root, 'entry.next');
      await writeFile(next, source('!=='));
      const time = new Date(Date.now() + 2_000);
      await utimes(next, time, time);
      if (layout === 'single')
        await writeFile(
          join(root, 'yes.js'),
          'export const selected = "updated dead";',
        );
      await rename(next, input);
      const watched = await expectSelection('no', 'yes');
      await watcher.close();
      await build(false);
      if (layout === 'single') expect(snapshots.at(-1)).toEqual(watched);
      else {
        const cold = snapshots.slice(-outputs.length);
        for (const snapshot of cold) {
          expect(
            snapshot.files.some((file) => file.includes('/assets/yes-')),
          ).toBe(false);
          expect(snapshot.ssrManifest).not.toContain('yes.js');
          expect(snapshot.ssrManifest).toContain('no.js');
        }
      }
    },
  );

  const chunkConsumers = [
    'second entry',
    'second import',
    'computed import',
    'computed import from a second entry',
    'emitted entry',
    'manifest',
    'post manifest',
    'disabled tree shaking',
  ] as const;

  it.for([
    ...chunkConsumers.flatMap(
      (kind) =>
        [
          ['rollup', kind],
          ['rolldown', kind],
        ] as const,
    ),
    ['rollup', 'custom dynamic import hook'] as const,
  ])(
    '%s keeps a chunk with a surviving consumer or explicit retention (%s)',
    async ([engine, kind], test) => {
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
          ...(kind === 'computed import'
            ? ['export const load = (path) => import(path);']
            : []),
        ].join('\n'),
      );
      await writeFile(
        alternate,
        kind === 'computed import from a second entry'
          ? 'export const load = (path) => import(path);'
          : "export const load = () => import('./no.js');",
      );
      await writeFile(join(root, 'yes.js'), 'export const selected = true;');
      await writeFile(join(root, 'no.js'), 'export const selected = false;');
      const config = {
        input:
          kind === 'second entry' ||
          kind === 'computed import from a second entry'
            ? [input, alternate]
            : input,
        treeshake: kind !== 'disabled tree shaking',
      };
      const consumer = {
        name: 'retain-chunk',
        buildStart(this: {
          emitFile(chunk: {
            type: 'chunk';
            id: string;
            fileName: string;
          }): string;
        }) {
          if (kind === 'emitted entry')
            this.emitFile({
              type: 'chunk',
              id: join(root, 'no.js'),
              fileName: 'public-fallback.js',
            });
        },
        generateBundle: {
          ...(kind === 'post manifest' && { order: 'post' as const }),
          handler(
            this: {
              emitFile(asset: {
                type: 'asset';
                fileName: string;
                source: string;
              }): string;
            },
            _options: unknown,
            output: Readonly<
              Record<string, { type: string; fileName: string }>
            >,
          ) {
            if (kind !== 'manifest' && kind !== 'post manifest') return;
            const target = Object.values(output).find(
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
      };
      const options = { isDev: false, secret };
      const bundle =
        engine === 'rollup'
          ? await rollup({
              ...config,
              plugins: [
                rollupKeywords(options),
                consumer,
                ...(kind === 'custom dynamic import hook'
                  ? [
                      {
                        name: 'custom-dynamic-import',
                        renderDynamicImport: () => ({
                          left: 'import(',
                          right: ')',
                        }),
                      },
                    ]
                  : []),
              ],
            })
          : await rolldown({
              ...config,
              plugins: [rolldownKeywords(options), consumer],
            });
      try {
        const { output } = await bundle.generate({
          format: 'es',
          entryFileNames: '[name].js',
          chunkFileNames: '[name]-[hash].js',
        });
        expect(
          output.some((item) =>
            kind === 'emitted entry'
              ? item.fileName === 'public-fallback.js' &&
                item.type === 'chunk' &&
                item.isEntry
              : item.fileName.startsWith('no-'),
          ),
        ).toBeTruthy();
        const rootChunk = output.find(
          (item) => item.type === 'chunk' && item.fileName === 'entry.js',
        );
        expect(
          rootChunk?.type === 'chunk' &&
            rootChunk.dynamicImports.some((file) => file.startsWith('no-')),
        ).toBe(
          kind === 'second import' ||
            kind === 'computed import' ||
            kind === 'custom dynamic import hook' ||
            kind === 'post manifest' ||
            kind === 'disabled tree shaking',
        );
      } finally {
        await bundle.close();
      }
    },
  );

  it('Rollup prunes dead imports across control flow without erasing effects or hoists', async (test) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keyword-branch-coverage-')),
    );
    test.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const input = join(root, 'entry.js');
    for (const name of [
      'if',
      'logical',
      'logical-or',
      'nullish',
      'while',
      'for',
      'update',
      'nested',
      'tdz',
      'live',
      'missed-default',
      'missed-tail',
      'switch-match',
      'switch-fallthrough',
      'switch-hoisted',
      'destructured',
    ])
      await writeFile(
        join(root, `${name}.js`),
        `globalThis.keywordBranchEvents?.push("${name}"); export const value = "${name}";`,
      );
    const expected = JSON.stringify(createCounter(secret)('choice'));
    await writeFile(
      input,
      [
        "import * as K from '~keywords';",
        'let effects = 0;',
        'let sawTDZ = false;',
        `try { if (later !== ${expected}) import('./tdz.js'); } catch (error) { sawTDZ = error instanceof ReferenceError; }`,
        'const later = K.choice;',
        'const { length } = later;',
        "export const destructured = length === later.length && import('./destructured.js');",
        `const selected = later === ${expected};`,
        "if ((effects++, !selected)) { var hoisted = import('./if.js'); }",
        "export const logical = !selected && import('./logical.js');",
        "export const logicalOr = selected || import('./logical-or.js');",
        "export const nullish = later ?? import('./nullish.js');",
        "while (!selected) { import('./while.js'); }",
        "for (effects++; !selected; import('./update.js')) import('./for.js');",
        "export async function run() { if (!selected) return import('./nested.js'); return import('./live.js'); }",
        'export const switched = [];',
        `switch (later) {
        default: switched.push(import('./missed-default.js')); break;
        case ${expected}: switched.push(import('./switch-match.js'));
        case 'fallthrough': switched.push(import('./switch-fallthrough.js')); break;
        case 'later': switched.push(import('./missed-tail.js'));
      }`,
        `switch (later) {
        case 'unselected': function load() { return import('./switch-hoisted.js'); } break;
        case ${expected}: switched.push(load()); break;
      }`,
        'export { effects, hoisted, sawTDZ };',
      ].join('\n'),
    );
    const bundle = await rollup({
      input,
      plugins: [rollupKeywords({ isDev: false, secret })],
    });
    try {
      const { output } = await bundle.write({
        dir: join(root, 'dist'),
        format: 'es',
        entryFileNames: 'entry.mjs',
        chunkFileNames: '[name]-[hash].mjs',
      });
      expect(output.map(({ fileName }) => fileName).sort()).toEqual([
        expect.stringMatching(/^destructured-/),
        'entry.mjs',
        expect.stringMatching(/^live-/),
        expect.stringMatching(/^switch-fallthrough-/),
        expect.stringMatching(/^switch-hoisted-/),
        expect.stringMatching(/^switch-match-/),
      ]);
      const actual = await import(
        pathToFileURL(join(root, 'dist', 'entry.mjs')).href
      );
      expect(actual.effects).toBe(2);
      expect(actual.sawTDZ).toBeTruthy();
      expect(actual.hoisted).toBeUndefined();
      expect(actual.logical).toBeFalsy();
      expect(actual.logicalOr).toBeTruthy();
      expect(actual.nullish).toBe(JSON.parse(expected));
      expect((await actual.destructured).value).toBe('destructured');
      expect((await actual.run()).value).toBe('live');
      expect(
        (await Promise.all(actual.switched)).map((module) => module.value),
      ).toEqual(['switch-match', 'switch-fallthrough', 'switch-hoisted']);
    } finally {
      await bundle.close();
    }
  });

  it('Rollup keeps an output when only an unrelated optimizer removes its native import', async (test) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keyword-final-imports-')),
    );
    test.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const input = join(root, 'entry.js');
    await writeFile(join(root, 'no.js'), 'export const selected = false;');
    await writeFile(
      input,
      [
        "import * as K from '~keywords';",
        'export const token = K.choice;',
        "export const load = globalThis.optionalFeature ? import('./no.js') : null;",
      ].join('\n'),
    );
    const bundle = await rollup({
      input,
      plugins: [
        rollupKeywords({ isDev: false, secret }),
        {
          name: 'deployment-constant',
          renderChunk: {
            order: 'post',
            handler(code, { fileName }) {
              const defined = transformSync(fileName, code, {
                define: { 'globalThis.optionalFeature': 'false' },
              });
              expect(defined.errors).toEqual([]);
              return minifySync(fileName, defined.code, { mangle: false }).code;
            },
          },
        },
      ],
    });
    try {
      const { output } = await bundle.generate({ format: 'es' });
      expect(output).toHaveLength(2);
      expect(output[0].code).not.toContain('import(');
      expect(output[0].dynamicImports).toEqual([expect.stringMatching(/^no-/)]);
    } finally {
      await bundle.close();
    }
  });

  it('Rollup retains a proven-dead target if a later hook uses it with a URL suffix', async (test) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keyword-reintroduced-import-')),
    );
    test.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const input = join(root, 'entry.js');
    await writeFile(join(root, 'no.js'), 'export const selected = false;');
    await writeFile(
      input,
      [
        "import * as K from '~keywords';",
        'export const token = K.choice;',
        `export const original = token !== ${JSON.stringify(createCounter(secret)('choice'))} ? import('./no.js') : null;`,
      ].join('\n'),
    );
    const bundle = await rollup({
      input,
      plugins: [
        rollupKeywords({ isDev: false, secret }),
        {
          name: 'additional-import',
          renderChunk: {
            order: 'post',
            handler(code, chunk) {
              const file = chunk.dynamicImports.find((name) =>
                name.startsWith('no-'),
              );
              return file
                ? `${code}\nexport const load = () => import(${JSON.stringify(`./${file}?reload=1`)});`
                : null;
            },
          },
        },
      ],
    });
    try {
      const { output } = await bundle.generate({ format: 'es' });
      expect(output).toHaveLength(2);
      expect(output[0].dynamicImports).toEqual([expect.stringMatching(/^no-/)]);
      expect(output[0].code).toContain('?reload=1');
    } finally {
      await bundle.close();
    }
  });

  it.for(['rollup', 'rolldown'] as const)(
    '%s keeps local re-exports as bindings when other keywords share a table',
    async (engine, { onTestFinished }) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), 'keyword-exports-')),
      );
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      const input = join(root, 'entry.js');
      const outfile = join(root, 'bundle.mjs');
      const options = { isDev: false, secret };
      await writeFile(
        input,
        [
          "import { firstField, secondField, thirdField, fourthField } from '~keywords';",
          'export { firstField as first, secondField as second };',
          'export const values = [firstField, secondField, thirdField, fourthField];',
        ].join('\n'),
      );
      const bundle =
        engine === 'rollup'
          ? await rollup({ input, plugins: [rollupKeywords(options)] })
          : await rolldown({ input, plugins: [rolldownKeywords(options)] });
      try {
        await bundle.write({ file: outfile, format: 'es' });
      } finally {
        await bundle.close();
      }
      const code = await readFile(outfile, 'utf8');
      expect(code).not.toMatch(
        /(?:first|second|third|fourth)Field|unplugin-keywords:pending:/,
      );
      const { first, second, values } = (await import(
        pathToFileURL(outfile).href
      )) as {
        first: string;
        second: string;
        values: string[];
      };
      expect(values.slice(0, 2)).toEqual([first, second]);
      expect(new Set(values).size).toBe(4);
    },
  );

  it.for([
    { engine: 'rollup', syntax: 'JSX', extension: '.jsx' },
    { engine: 'rolldown', syntax: 'JSX', extension: '.jsx' },
    { engine: 'rolldown', syntax: 'decorators', extension: '.js' },
  ] as const)(
    '$engine finalizes a keyword in preserved $syntax with source maps',
    async ({ engine, syntax, extension }, { onTestFinished }) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), 'keyword-syntax-')),
      );
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      const input = join(root, `entry${extension}`);
      const outfile = join(root, `bundle${extension}`);
      const source = [
        "import * as K from '~keywords';",
        syntax === 'JSX'
          ? 'export const node = <div title={K.privateLabel} />;'
          : 'const decorate = (value) => (target) => { target.value = value; }; @decorate(K.privateLabel) export class Entry {}',
      ].join('\n');
      const options = { isDev: false, secret };
      await writeFile(input, source);
      const bundle =
        engine === 'rollup'
          ? await rollup({
              input,
              jsx: 'preserve',
              plugins: [rollupKeywords(options)],
            })
          : await rolldown({
              input,
              transform: { jsx: 'preserve' },
              plugins: [rolldownKeywords(options)],
            });
      const {
        output: [chunk],
      } = await bundle
        .generate({
          file: outfile,
          format: 'es',
          sourcemap: true,
        })
        .finally(() => bundle.close());
      expect.assert(chunk?.type === 'chunk');
      const { code, map } = chunk;
      expect(code).toMatch(
        syntax === 'JSX' ? /<div\s+title=/ : /@\(?decorate\(/,
      );
      expect(code).not.toMatch(/privateLabel|unplugin-keywords:pending:/);
      expect(map?.sourcesContent).toContain(source);
    },
  );
});
