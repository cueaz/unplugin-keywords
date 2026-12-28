/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { rollup } from 'rollup';
import { build as buildVite, type Manifest } from 'vite';
import { describe, expect, it } from 'vitest';

import { fileReferences } from '../../src/internal/chunk-pruning.js';
import { createCounter } from '../../src/internal/hash.js';
import { cleanServerInventory } from '../../src/internal/vite-output.js';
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
});
