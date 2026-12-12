/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, context, type PluginBuild } from 'esbuild';
import { describe, expect, it } from 'vitest';
import keywords from '../../src/esbuild.js';

describe('esbuild keyword integration', () => {
  it.for([
    { write: true },
    { write: false, metafile: true },
    { write: false, splitting: true },
    { write: false, entryNames: '[name]-[hash]' },
  ] as const)(
    'rejects an output layout that cannot finalize local keywords ($0)',
    async (layout, { onTestFinished }) => {
      const root = await mkdtemp(join(tmpdir(), 'esbuild-output-layout-'));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      const entry = join(root, 'entry.js');
      const outdir = join(root, 'dist');
      await writeFile(entry, "export { field } from '~keywords';");
      const buildOptions = {
        absWorkingDir: root,
        entryPoints: [entry],
        outdir,
        bundle: true,
        format: 'esm' as const,
        logLevel: 'silent' as const,
        ...layout,
      };
      for (const isDev of [false, true])
        await expect(
          build({
            ...buildOptions,
            plugins: [keywords({ isDev, secret: 'fixture' })],
          }),
        ).rejects.toThrow(/\[INVALID_OPTIONS\].*esbuild local keywords/);
      await expect(readFile(join(outdir, 'entry.js'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  it.for([
    { format: 'esm', metafile: false },
    { format: 'cjs', metafile: false },
    { format: 'esm', metafile: true },
  ] as const)(
    'rejects opaque external imports in $format memory output with metafile $metafile',
    async ({ format, metafile }, { onTestFinished }) => {
      const root = await mkdtemp(join(tmpdir(), 'esbuild-externals-'));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      const entry = join(root, 'entry.js');
      const outfile = join(root, 'out.js');
      const mapFile = join(root, 'private.json');
      await writeFile(
        entry,
        "import * as K from '~keywords'; export const value = K.privateField;",
      );
      await expect(
        build({
          absWorkingDir: root,
          entryPoints: [entry],
          outfile,
          format,
          bundle: true,
          write: false,
          metafile,
          logLevel: 'silent',
          plugins: [
            {
              name: 'external-resolver',
              setup(api: PluginBuild) {
                api.onResolve({ filter: /.*/ }, ({ path }) =>
                  path.startsWith('\0m/v') ? { path, external: true } : null,
                );
              },
            },
            keywords({ isDev: false, secret: 'fixture', exportMap: mapFile }),
          ],
        }),
      ).rejects.toThrow(
        'An unresolved keyword import reached an application bundle',
      );
      for (const path of [outfile, mapFile])
        await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it('protects files written by esbuild when external resolvers are present', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'esbuild-write-order-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const entry = join(root, 'entry.js');
    const outfile = join(root, 'out.js');
    await writeFile(
      entry,
      "import * as PK from '~keywords/public'; export const value = PK.privateField;",
    );
    const keywordPlugin = keywords({ isDev: false, secret: 'fixture' });
    const external = {
      name: 'external-resolver',
      setup(api: PluginBuild) {
        api.onResolve({ filter: /.*/ }, ({ path }) =>
          path.startsWith('\0m/v') ? { path, external: true } : null,
        );
      },
    };
    const options = {
      absWorkingDir: root,
      entryPoints: [entry],
      outfile,
      format: 'esm' as const,
      bundle: true,
      logLevel: 'silent' as const,
    };
    await expect(
      build({ ...options, plugins: [external, keywordPlugin] }),
    ).rejects.toThrow('Place the keyword plugin first');
    await expect(readFile(outfile)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      build({
        ...options,
        write: false,
        plugins: [
          external,
          keywordPlugin,
          {
            name: 'configure-disk-output',
            setup(api: PluginBuild) {
              api.initialOptions.write = true;
            },
          },
        ],
      }),
    ).rejects.toThrow('Place the keyword plugin first');
    await expect(readFile(outfile)).rejects.toMatchObject({ code: 'ENOENT' });
    await build({ ...options, plugins: [keywordPlugin, external] });
    const code = await readFile(outfile, 'utf8');
    expect(code).not.toMatch(/from |privateField|unplugin-keywords:pending:/);
  });

  it('rejects a private map inside the configured output directory', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'keywords-esbuild-private-map-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const entry = join(root, 'entry.js');
    await writeFile(
      entry,
      "export { privateField as token } from '~keywords/public';",
    );
    await expect(
      build({
        absWorkingDir: root,
        entryPoints: [entry],
        outdir: 'dist',
        bundle: true,
        logLevel: 'silent',
        plugins: [
          keywords({
            isDev: false,
            secret: 'fixture',
            exportMap: 'dist/private.json',
          }),
        ],
      }),
    ).rejects.toThrow(
      'Place the private keyword map outside the bundle outputs.',
    );
    await expect(
      readFile(join(root, 'dist/private.json')),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('keeps native esbuild IDs private through rebuilds and allocates a shared dictionary', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keywords-esbuild-'));
    try {
      const entry = join(root, 'entry.js');
      const library = join(root, 'lib.js');
      const write = async (key: string) => {
        await writeFile(
          entry,
          `
        import * as K from '~keywords';
        import { state } from './lib.js';
        export const value = state[K.${key}];
      `,
        );
        await writeFile(
          library,
          `
        import * as K from '~keywords';
        export const state = { [K.${key}]: 42 };
      `,
        );
      };
      await write('firstPrivateKey');
      const plugin = keywords({ secret: 'esbuild-fixture', isDev: false });
      expect(plugin.name).toBe('unplugin-keywords');
      const compiler = await context({
        absWorkingDir: root,
        entryPoints: [entry],
        bundle: true,
        format: 'cjs',
        write: false,
        logLevel: 'silent',
        plugins: [plugin],
      });
      try {
        const execute = async (privateName: string) => {
          const result = await compiler.rebuild();
          const source = result.outputFiles[0]!.text;
          expect(source).not.toContain(privateName);
          expect(source).not.toMatch(
            /esbuild-fixture|~keywords-internal|_keyword|keywords-virtual|unplugin-keywords/,
          );
          const module: { exports: Record<string, unknown> } = { exports: {} };
          new Function('module', 'exports', source)(module, module.exports);
          expect(module.exports.value).toBe(42);
        };
        await execute('firstPrivateKey');
        await execute('firstPrivateKey');
        await write('secondPrivateKey');
        await execute('secondPrivateKey');
        const types = await readFile(
          join(root, 'node_modules/~keywords/index.d.ts'),
          'utf8',
        );
        expect(types).not.toContain('firstPrivateKey');
        expect(types).toContain('secondPrivateKey');
      } finally {
        await compiler.dispose();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects exact keyword externals before writing the bundle', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keywords-esbuild-external-'));
    try {
      const entry = join(root, 'entry.js');
      const outfile = join(root, 'bundle.js');
      await writeFile(
        entry,
        "import * as K from '~keywords'; export const value = K.privateField;",
      );
      await expect(
        build({
          absWorkingDir: root,
          entryPoints: [entry],
          outfile,
          bundle: true,
          external: ['~keywords-internal/_/privateField'],
          logLevel: 'silent',
          plugins: [keywords({ secret: 'fixture', isDev: false })],
        }),
      ).rejects.toThrow('Keyword imports must be bundled');
      await expect(readFile(outfile)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('isolates simultaneous builds that reuse a plugin instance', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keywords-esbuild-projects-'));
    try {
      const plugin = keywords({
        secret: 'fixture',
        isDev: false,
        exportMap: true,
      });
      const names = ['firstProjectField', 'secondProjectField'];
      await Promise.all(
        names.map(async (name) => {
          const project = join(root, name);
          await mkdir(project);
          await writeFile(
            join(project, 'entry.js'),
            `import * as K from '~keywords'; export const value = K.${name};`,
          );
          await build({
            absWorkingDir: project,
            entryPoints: ['entry.js'],
            bundle: true,
            write: false,
            logLevel: 'silent',
            plugins: [plugin],
          });
        }),
      );
      for (const name of names) {
        const project = join(root, name);
        const map = JSON.parse(
          await readFile(join(project, 'keywords.json'), 'utf8'),
        );
        const types = await readFile(
          join(project, 'node_modules/~keywords/index.d.ts'),
          'utf8',
        );
        expect(Object.keys(map.local)).toEqual([name]);
        expect(types).toContain(name);
        expect(types).not.toContain(names.find((other) => other !== name)!);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects transform-only builds before writing keyword specifiers', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keywords-esbuild-transform-'));
    try {
      const entry = join(root, 'entry.js');
      const outfile = join(root, 'bundle.js');
      await writeFile(
        entry,
        "import * as K from '~keywords'; export const value = K.privateField;",
      );
      await expect(
        build({
          absWorkingDir: root,
          entryPoints: [entry],
          outfile,
          bundle: false,
          logLevel: 'silent',
          plugins: [keywords({ secret: 'fixture', isDev: false })],
        }),
      ).rejects.toThrow('Keyword imports require esbuild to use bundle: true');
      await expect(readFile(outfile)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
