/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import {
  mkdtemp,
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

import { rollup } from 'rollup';
import {
  build as buildVite,
  type Manifest,
  type Plugin as VitePlugin,
} from 'vite';
import { describe, expect, it } from 'vitest';

import { createCounter } from '../../src/internal/hash.js';
import rollupKeywords from '../../src/rollup.js';
import viteKeywords from '../../src/vite.js';

const secret = 'finalization-fixture';

describe('internal/keyword-branches', () => {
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
});
