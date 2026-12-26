/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRsbuild } from '@rsbuild/core';
import { type Compiler as RspackCompiler, rspack } from '@rspack/core';
import { describe, expect, it, type TestContext } from 'vitest';
import webpack from 'webpack';
import keywords from '../../dist/index.js';
import rspackKeywords from '../../dist/rspack.js';
import webpackKeywords from '../../dist/webpack.js';

const require = createRequire(import.meta.url);
const secret = 'fixture-bundle-seed';
const wireToken = 'haAGmBXZA';
const externalKeywords = /^\0m\/v[a-f0-9]{40}$/;
const invalidExternal = /unresolved keyword import/;

const project = async (context: TestContext) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'native-compiler-')),
  );
  context.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  const linked = join(root, 'linked');
  await mkdir(source);
  await symlink(source, linked, 'junction');
  await writeFile(
    join(source, 'library.mjs'),
    "import * as K from '~keywords'; export const state = { [K.privateFieldA]: 8, [K.privateFieldB]: 13 };",
  );
  await writeFile(
    join(source, 'entry.mjs'),
    [
      "import * as K from '~keywords';",
      "import { state } from './library.mjs';",
      "export { publicWireField as token } from '~keywords/public';",
      'export const result = [state[K.privateFieldA], state[K.privateFieldB], K.privateFieldA, K.privateFieldB];',
    ].join('\n'),
  );
  return linked;
};

const replaceEntry = (root: string, source: string) => {
  // Keep staging outside the watched source directory and on the same filesystem.
  const staged = join(root, '..', 'entry.next');
  writeFileSync(staged, source);
  renameSync(staged, join(root, 'entry.mjs'));
};

const bundlerOptions = (root: string, emitOnErrors?: boolean) => ({
  context: root,
  mode: 'production' as const,
  entry: join(root, 'entry.mjs'),
  output: {
    path: join(root, 'dist'),
    filename: 'bundle.cjs',
    library: { type: 'commonjs2' },
  },
  devtool: false as const,
  optimization: {
    ...(emitOnErrors !== undefined && { emitOnErrors }),
    minimize: false,
    concatenateModules: false,
    moduleIds: 'named' as const,
  },
});

const pluginOptions = (
  root: string,
  {
    exportMap = join(root, 'private', 'keywords.json'),
    isDev = false,
  }: FixtureOptions = {},
) => ({
  isDev,
  secret,
  exportMap,
});

interface FixtureOptions {
  external?: boolean;
  exportMap?: string;
  cacheDirectory?: string;
  memory?: boolean;
  isDev?: boolean;
  child?: boolean;
  lateKeywordAsset?: boolean;
  emitOnErrors?: boolean;
}

const unresolvedAsset = `export default ${JSON.stringify(`unplugin-keywords:pending:${'a'.repeat(64)}`)};`;

const verifyBundle = async (root: string) => {
  const bundle = join(root, 'dist', 'bundle.cjs');
  const source = await readFile(bundle, 'utf8');
  expect(source).not.toMatch(
    /privateFieldA|privateFieldB|publicWireField|~keywords/,
  );
  expect(!source.includes(secret)).toBeTruthy();
  const {
    result: [first, second, a, b],
    token,
  } = require(bundle) as {
    result: [number, number, string, string];
    token: string;
  };
  expect([first, second]).toStrictEqual([8, 13]);
  expect(a).not.toBe(b);
  expect(token).toBe(wireToken);
  expect(
    JSON.parse(await readFile(pluginOptions(root).exportMap, 'utf8')),
  ).toStrictEqual({
    format: 'unplugin-keywords/key-map',
    local: { privateFieldA: a, privateFieldB: b },
    public: { publicWireField: token },
    raw: {},
  });
};

const verifyNoOutput = async (root: string) => {
  await expect(
    readFile(join(root, 'dist', 'bundle.cjs')),
  ).rejects.toMatchObject({
    code: 'ENOENT',
  });
  await expect(readFile(pluginOptions(root).exportMap)).rejects.toMatchObject({
    code: 'ENOENT',
  });
};

interface Stats {
  hasErrors(): boolean;
  toString(options: { all: boolean; errors: boolean }): string;
}

const compile = async (
  compiler: webpack.Compiler | RspackCompiler,
): Promise<Stats> => {
  try {
    return await new Promise<Stats>((resolve, reject) => {
      compiler.run((error, stats) => {
        if (error || !stats)
          reject(error ?? new Error('Missing compiler stats'));
        else resolve(stats);
      });
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      compiler.close((error) => (error ? reject(error) : resolve()));
    });
  }
};

const attachWebpackChild = (compiler: webpack.Compiler) => {
  compiler.hooks.make.tapAsync('fixture-child', (compilation, done) => {
    const child = compilation.createChildCompiler('fixture-child', {
      filename: 'child.cjs',
    });
    new webpack.library.EnableLibraryPlugin('commonjs2').apply(child);
    new webpack.EntryPlugin(compiler.context, './entry.mjs', 'child').apply(
      child,
    );
    child.runAsChild((error) => done(error));
  });
};

const attachRspackChild = (compiler: RspackCompiler) => {
  let environmentInitialized = false;
  compiler.hooks.afterEnvironment.tap('fixture-child', () => {
    expect(environmentInitialized).toBe(false);
    environmentInitialized = true;
  });
  compiler.hooks.make.tapAsync('fixture-child', (compilation, done) => {
    const child = compilation.createChildCompiler(
      'fixture-child',
      { filename: 'child.cjs' },
      [],
    );
    new rspack.library.EnableLibraryPlugin('commonjs2').apply(child);
    new rspack.EntryPlugin(compiler.context, './entry.mjs', {
      name: 'child',
    }).apply(child);
    child.runAsChild((error) => done(error ?? undefined));
  });
};

describe('native-compilers/bundle', () => {
  for (const { name, createCompiler } of [
    {
      name: 'webpack',
      createCompiler: (root: string, options: FixtureOptions = {}) =>
        webpack({
          ...bundlerOptions(root, options.emitOnErrors),
          cache: options.memory
            ? true
            : options.cacheDirectory
              ? { type: 'filesystem', cacheDirectory: options.cacheDirectory }
              : false,
          ...(options.external && {
            externalsType: 'commonjs',
            externals: externalKeywords,
          }),
          plugins: [
            options.external
              ? keywords.webpack(pluginOptions(root))
              : webpackKeywords(pluginOptions(root, options)),
            ...(options.child ? [{ apply: attachWebpackChild }] : []),
            ...(options.lateKeywordAsset
              ? [
                  {
                    apply(compiler: webpack.Compiler) {
                      compiler.hooks.compilation.tap(
                        'late-fixture',
                        (compilation) => {
                          compilation.hooks.processAssets.tap(
                            {
                              name: 'late-fixture',
                              stage:
                                webpack.Compilation
                                  .PROCESS_ASSETS_STAGE_OPTIMIZE_INLINE,
                            },
                            () => {
                              compilation.emitAsset(
                                'chunk.js?fixture',
                                new webpack.sources.RawSource(unresolvedAsset),
                              );
                            },
                          );
                        },
                      );
                    },
                  },
                ]
              : []),
          ],
        }),
    },
    {
      name: 'Rspack',
      createCompiler: (root: string, options: FixtureOptions = {}) =>
        rspack({
          ...bundlerOptions(root, options.emitOnErrors),
          cache: options.memory
            ? true
            : options.cacheDirectory
              ? {
                  type: 'persistent',
                  storage: {
                    type: 'filesystem',
                    directory: options.cacheDirectory,
                  },
                }
              : false,
          ...(options.external && {
            externalsType: 'commonjs',
            externals: externalKeywords,
          }),
          plugins: [
            options.external
              ? keywords.rspack(pluginOptions(root))
              : rspackKeywords(pluginOptions(root, options)),
            ...(options.child ? [{ apply: attachRspackChild }] : []),
            ...(options.lateKeywordAsset
              ? [
                  {
                    apply(compiler: RspackCompiler) {
                      compiler.hooks.compilation.tap(
                        'late-fixture',
                        (compilation) => {
                          compilation.hooks.processAssets.tap(
                            {
                              name: 'late-fixture',
                              stage:
                                rspack.Compilation
                                  .PROCESS_ASSETS_STAGE_OPTIMIZE_INLINE,
                            },
                            () => {
                              compilation.emitAsset(
                                'chunk.js?fixture',
                                new rspack.sources.RawSource(unresolvedAsset),
                              );
                            },
                          );
                        },
                      );
                    },
                  },
                ]
              : []),
          ],
        }),
    },
  ]) {
    it(`${name} refuses a late query-suffixed asset containing a pending keyword`, async (context) => {
      const root = await project(context);
      const compiler = createCompiler(root, {
        lateKeywordAsset: true,
        emitOnErrors: true,
      });
      expect.assert(compiler);
      const stats = await compile(compiler);
      expect(stats.toString({ all: false, errors: true })).toMatch(
        /unresolved keyword reference/,
      );
      await verifyNoOutput(root);
    });

    it(`${name} honors emitOnErrors for an unrelated build error without publishing a private map`, async (context) => {
      const root = await project(context);
      await writeFile(
        join(root, 'entry.mjs'),
        "import './missing.mjs'; export const status = 'known';",
      );
      const compiler = createCompiler(root, { emitOnErrors: true });
      expect.assert(compiler);
      expect((await compile(compiler)).hasErrors()).toBe(true);
      expect(
        await readFile(join(root, 'dist', 'bundle.cjs'), 'utf8'),
      ).toContain('missing.mjs');
      await expect(
        readFile(pluginOptions(root).exportMap),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });
    it(`${name} finalizes a keyword used by both parent and child compilations`, async (context) => {
      const root = await project(context);
      await writeFile(
        join(root, 'entry.mjs'),
        "export { sharedField as value } from '~keywords';",
      );
      const compiler = createCompiler(root, { child: true });
      expect.assert(compiler);
      const stats = await compile(compiler);
      expect(stats.toString({ all: false, errors: true })).toBe('');
      const outputs = ['bundle.cjs', 'child.cjs'].map((file) =>
        join(root, 'dist', file),
      );
      for (const file of outputs)
        expect(await readFile(file, 'utf8')).not.toMatch(
          /sharedField|~keywords|unplugin-keywords:pending/,
        );
      const parent = require(outputs[0]!) as { value: string };
      expect(parent.value).toMatch(/^[A-Za-z]$/);
      expect(require(outputs[1]!) as unknown).toEqual(parent);
    });

    it(`${name} bundles through a linked root without emitting keyword names`, async (context) => {
      const root = await project(context);
      const compiler = createCompiler(root);
      expect.assert(compiler);
      const stats = await compile(compiler);
      expect(
        !stats.hasErrors(),
        stats.toString({ all: false, errors: true }),
      ).toBe(true);
      await verifyBundle(root);
    });

    it(`${name} rejects external keyword bindings before publishing artifacts`, async (context) => {
      const root = await project(context);
      const compiler = createCompiler(root, { external: true });
      expect.assert(compiler);
      const stats = await compile(compiler);
      expect(stats.hasErrors()).toBeTruthy();
      expect(stats.toString({ all: false, errors: true })).toMatch(
        invalidExternal,
      );
      await verifyNoOutput(root);
    });

    it(`${name} checks forwarded properties in the resolved module graph`, async (context) => {
      const root = await project(context);
      await writeFile(
        join(root, 'keys.mjs'),
        "export { publicWireField as token } from '~keywords/public';",
      );
      await writeFile(
        join(root, 'entry.mjs'),
        `import {token} from './keys.mjs';export const value={"${wireToken}":1,[token]:2};`,
      );
      const compiler = createCompiler(root);
      expect.assert(compiler);
      const stats = await compile(compiler);
      expect(stats.toString({ all: false, errors: true })).toMatch(
        /\[COLLISION\]/,
      );
      await verifyNoOutput(root);
    });

    it(`${name} reports a fixed property collision before publishing artifacts`, async (context) => {
      const root = await project(context);
      await writeFile(
        join(root, 'entry.mjs'),
        `import * as PK from '~keywords/public';\nexport const table = { ...{ "${wireToken}": 1 }, [PK.publicWireField]: 2 };`,
      );
      const compiler = createCompiler(root);
      expect.assert(compiler);
      const stats = await compile(compiler);
      expect(stats.hasErrors()).toBeTruthy();
      expect(stats.toString({ all: false, errors: true })).toMatch(
        /\[COLLISION\].*fixed key.*one object/,
      );
      await verifyNoOutput(root);
    });

    it.for(
      [false, true].flatMap((isDev) =>
        [false, true].flatMap((child) =>
          [false, true].map((memory) => ({ isDev, child, memory })),
        ),
      ),
    )(
      `${name} publishes the same keywords and diagnostics in watch and cold builds (isDev: $isDev, child: $child, memory: $memory)`,
      async ({ isDev, child, memory }, context) => {
        const root = await project(context);
        const entry = join(root, 'entry.mjs');
        const compiler = createCompiler(root, { isDev, child, memory });
        const fixed = wireToken + (isDev ? '' : '.publicWireField');
        const changed = [
          "import * as K from '~keywords';",
          "import { state } from './library.mjs';",
          'export const result = [K.earlier, state[K.privateFieldA], K.privateFieldB];',
        ].join('\n');
        const invalid = [
          "import * as PK from '~keywords/public';",
          `export const result = { "${fixed}": 1, [PK.publicWireField]: 2 };`,
        ].join('\n');
        const snapshot = () => ({
          code: readFileSync(join(root, 'dist', 'bundle.cjs'), 'utf8'),
          map: readFileSync(pluginOptions(root).exportMap, 'utf8'),
          child: child
            ? readFileSync(join(root, 'dist', 'child.cjs'), 'utf8')
            : undefined,
        });
        const errors = (stats: Stats) =>
          stats.toString({ all: false, errors: true });
        const collision = (errors: string) =>
          errors.match(/\[COLLISION\].*fixed key.*one object[^\n]*/)?.[0];
        type WatchReport = {
          errors: string;
          hasErrors: boolean;
          outputs: ReturnType<typeof snapshot>;
        };
        const reports: WatchReport[] = [];
        const edits = [changed, invalid, changed];
        let buildError: unknown;
        const watcher = compiler.watch(
          { poll: 25, aggregateTimeout: 10 },
          (error, stats) => {
            if (error) buildError = error;
            if (!stats || reports.length > edits.length) return;
            try {
              const outputs = snapshot();
              const hasErrors = stats.hasErrors();
              // An initial scan can also queue a build without the pending edit.
              if (
                !hasErrors &&
                ((reports.length === 1 && !outputs.map.includes('"earlier"')) ||
                  reports.length === 2)
              ) {
                expect(outputs).toEqual(reports.at(-1)?.outputs);
                return;
              }
              const next = edits[reports.length];
              // Rspack keeps detailed statistics only for the current compilation.
              reports.push({ errors: errors(stats), hasErrors, outputs });
              // Finish each edit before the next parent and child compilation starts.
              if (next !== undefined) replaceEntry(root, next);
            } catch (error) {
              buildError = error;
            }
          },
        );
        expect.assert(watcher);
        let warm: ReturnType<typeof snapshot>;
        let warmError: string | undefined;
        try {
          await expect
            .poll(
              () => {
                if (buildError) throw buildError;
                return reports.length;
              },
              { timeout: 10_000 },
            )
            .toBe(edits.length + 1);
          const [initial, updated, invalidReport, recovered] = reports;
          expect.assert(initial && updated && invalidReport && recovered);
          for (const report of [initial, updated, recovered]) {
            expect(report.hasErrors, report.errors).toBe(false);
          }
          warm = updated.outputs;
          expect(warm.map).toContain('"earlier"');
          expect(warm.map).not.toContain('"publicWireField"');
          warmError = collision(invalidReport.errors);
          expect(warmError, invalidReport.errors).toBeDefined();
          expect(invalidReport.outputs).toEqual(warm);
          expect(recovered.outputs).toEqual(warm);
        } finally {
          await new Promise<void>((resolve) => watcher.close(() => resolve()));
          await new Promise<void>((resolve) => compiler.close(() => resolve()));
        }
        await writeFile(entry, invalid);
        expect(
          collision(
            errors(await compile(createCompiler(root, { isDev, child }))),
          ),
        ).toBe(warmError);
        expect(
          collision(
            errors(
              await compile(createCompiler(root, { isDev: !isDev, child })),
            ),
          ),
        ).toBe(warmError);
        await writeFile(entry, changed);
        expect(
          (await compile(createCompiler(root, { isDev, child }))).hasErrors(),
        ).toBeFalsy();
        expect(snapshot()).toEqual(warm);
      },
    );

    it(`${name} rejects a private map inside the configured output directory`, async (context) => {
      const root = await project(context);
      const map = join(root, 'dist', 'keywords.json');
      const compiler = createCompiler(root, { exportMap: map });
      expect.assert(compiler);
      await expect(compile(compiler)).rejects.toThrow(
        'Place the private keyword map outside the bundle outputs.',
      );
      await expect(readFile(map)).rejects.toMatchObject({ code: 'ENOENT' });
      await verifyNoOutput(root);
    });

    it(`${name} reconciles cached declarations when an import disappears and returns`, async (context) => {
      const root = await project(context);
      const compiler = createCompiler(root, { memory: true });
      const entry = join(root, 'entry.mjs');
      const original = await readFile(entry, 'utf8');
      const library = join(root, 'library.mjs');
      await writeFile(
        library,
        `${await readFile(library, 'utf8')}\nconsole.log(K.libraryOnly);`,
      );
      const run = async () => {
        const stats = await new Promise<Stats>((resolve, reject) => {
          compiler.run((error, stats) => {
            if (error || !stats)
              reject(error ?? new Error('Missing compiler stats'));
            else resolve(stats);
          });
        });
        expect(stats.toString({ all: false, errors: true })).toBe('');
        return readFile(
          join(root, 'node_modules', '~keywords', 'index.d.ts'),
          'utf8',
        );
      };
      try {
        const initial = await run();
        expect(initial).toContain('libraryOnly');
        replaceEntry(
          root,
          "import * as K from '~keywords'; export const result = K.replacement;",
        );
        const reduced = await run();
        expect(reduced).toContain('replacement');
        expect(reduced).not.toMatch(/libraryOnly|privateFieldA/);
        replaceEntry(root, original);
        expect(await run()).toBe(initial);
        replaceEntry(root, 'export const result = 0;');
        expect(await run()).not.toMatch(
          /libraryOnly|privateFieldA|replacement/,
        );
      } finally {
        await new Promise<void>((resolve, reject) =>
          compiler.close((error) => (error ? reject(error) : resolve())),
        );
      }
    });

    it(`${name} preserves finalized output with a persistent cache across compiler instances`, async (context) => {
      const root = await project(context);
      const cache = join(root, 'cache');
      const map = pluginOptions(root).exportMap;
      const code = join(root, 'dist', 'bundle.cjs');
      const snapshot = () => Promise.all([readFile(code), readFile(map)]);
      const bundle = async (cacheDirectory?: string) => {
        const stats = await compile(
          createCompiler(root, {
            exportMap: map,
            ...(cacheDirectory && { cacheDirectory }),
          }),
        );
        expect(stats.toString({ all: false, errors: true })).toBe('');
        return snapshot();
      };
      const cold = await bundle(cache);
      expect(await readdir(cache)).not.toHaveLength(0);
      expect(await bundle(cache)).toEqual(cold);

      const entry = join(root, 'entry.mjs');
      const source = await readFile(entry, 'utf8');
      await writeFile(
        entry,
        source.replace('K.privateFieldA,', 'K.added, K.privateFieldA,'),
      );
      const changed = await bundle(cache);
      expect(changed).not.toEqual(cold);
      expect(await bundle()).toEqual(changed);
    });
  }

  it('keeps physical files on the webpack watch list and drops only keyword virtual resources', async (context) => {
    const root = await project(context);
    const real = await realpath(root);
    const file = '_virtual_user.mjs';
    await writeFile(join(root, file), 'console.log("real");');
    replaceEntry(
      root,
      `import './${file}'; import * as K from '~keywords'; console.log(K.active);`,
    );
    const compiler = webpack({
      ...bundlerOptions(root),
      plugins: [webpackKeywords(pluginOptions(root))],
    });
    const dependencies = new Set<string>();
    compiler.hooks.afterCompile.tap('watch-fixture', (compilation) => {
      for (const path of compilation.fileDependencies) dependencies.add(path);
    });
    expect((await compile(compiler)).hasErrors()).toBe(false);
    expect(dependencies).toContain(join(real, file));
    expect(dependencies).toContain(join(real, 'entry.mjs'));
    expect(
      [...dependencies].filter((path) =>
        path.startsWith(join(real, '_virtual_')),
      ),
    ).toEqual([join(real, file)]);
  });

  const rsbuildFixture = async (root: string, options: FixtureOptions = {}) => {
    const { entry, output, optimization } = bundlerOptions(root);
    return createRsbuild({
      cwd: root,
      config: {
        logLevel: 'silent',
        plugins: [keywords.rsbuild(pluginOptions(root, options))],
        source: { entry: { bundle: entry } },
        output: { target: 'node', distPath: { root: output.path } },
        tools: {
          rspack(config) {
            Object.assign(config.output, output);
            config.optimization = { ...config.optimization, ...optimization };
            config.devtool = false;
            config.watchOptions = { poll: 25, aggregateTimeout: 10 };
            if (options.external) config.externals = externalKeywords;
          },
        },
      },
    });
  };

  const buildRsbuild = async (root: string, external = false) => {
    const rsbuild = await rsbuildFixture(root, { external });
    const failedBuild: { stats: Stats | undefined } = { stats: undefined };
    rsbuild.onAfterBuild((result) => {
      failedBuild.stats = result.stats;
    });
    if (external) {
      await expect(rsbuild.build()).rejects.toThrow(/Rspack build failed/);
      const { stats } = failedBuild;
      expect.assert(stats);
      expect(stats.hasErrors()).toBeTruthy();
      expect(stats.toString({ all: false, errors: true })).toMatch(
        invalidExternal,
      );
      return;
    }
    const result = await rsbuild.build();
    try {
      expect(result.stats && !result.stats.hasErrors()).toBeTruthy();
    } finally {
      await result.close();
    }
  };

  it('Rsbuild uses the same linked-root adapter as Rspack', async (context) => {
    const root = await project(context);
    await buildRsbuild(root);
    await verifyBundle(root);
  });

  it('Rsbuild rejects external keyword bindings without writing artifacts', async (context) => {
    const root = await project(context);
    await buildRsbuild(root, true);
    await verifyNoOutput(root);
  });

  it.for([false, true])(
    'Rsbuild watch and cold builds agree after a collision and recovery (isDev: %s)',
    async (isDev, context) => {
      const root = await project(context);
      const entry = join(root, 'entry.mjs');
      const source = await readFile(entry, 'utf8');
      const fixed = wireToken + (isDev ? '' : '.publicWireField');
      const invalid = `import * as PK from '~keywords/public';\nexport const result = { "${fixed}": 1, [PK.publicWireField]: 2 };`;
      const diagnostic = (stats: Stats) =>
        stats
          .toString({ all: false, errors: true })
          .match(/\[COLLISION\].*one object[^\n]*/)?.[0];
      const bundle = join(root, 'dist', 'bundle.cjs');
      // Capture stats and bytes together. A later watch compilation may
      // invalidate Rspack's stats and replace the output before the test polls.
      const reports: {
        errors: string;
        collision?: string | undefined;
        bytes: Buffer;
      }[] = [];
      const watch = await rsbuildFixture(root, { isDev });
      watch.onAfterBuild(({ stats }) => {
        if (!stats) return;
        const errors = stats.toString({ all: false, errors: true });
        const bytes = readFileSync(bundle);
        const previous = reports.at(-1);
        if (previous?.errors === errors && previous.bytes.equals(bytes)) return;
        reports.push({ errors, collision: diagnostic(stats), bytes });
      });
      const report = async (index: number) => {
        await expect
          .poll(() => reports[index], { timeout: 10_000 })
          .toBeDefined();
        return reports[index]!;
      };
      const watcher = await watch.build({ watch: true });
      let warmError: string | undefined;
      try {
        const first = await report(0);
        expect(first.errors).toBe('');
        replaceEntry(root, invalid);
        const failed = await report(1);
        warmError = failed.collision;
        expect(warmError, failed.errors).toBeDefined();
        expect(failed.bytes).toEqual(first.bytes);
        replaceEntry(root, source);
        expect(await report(2)).toEqual(first);
      } finally {
        await watcher.close();
      }
      await writeFile(entry, invalid);
      const cold = await rsbuildFixture(root, { isDev });
      let coldError: string | undefined;
      cold.onAfterBuild(({ stats }) => {
        if (stats) coldError = diagnostic(stats);
      });
      await expect(cold.build()).rejects.toThrow(/Rspack build failed/);
      expect(coldError).toBe(warmError);
    },
  );
});
