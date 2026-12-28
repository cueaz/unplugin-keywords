/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import {
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { SourceMap } from 'node:module';
import { join } from 'node:path';

import { rolldown } from 'rolldown';
import { type RollupBuild, rollup } from 'rollup';
import { describe, expect, it } from 'vitest';

import { createRunner } from '../../src/api.js';
import { createHasher } from '../../src/internal/hash.js';
import rolldownKeywords from '../../src/rolldown.js';
import { project } from './fixtures/project.js';
import { execute, rollupKeywords } from './fixtures/rollup.js';

describe('internal/rollup-plugin', () => {
  describe('Rolldown keyword integration', () => {
    it.each(['rollup', 'rolldown'] as const)(
      'processes codegen and non-JavaScript virtual inputs in %s',
      async (engine) => {
        const root = await project();
        const input = join(root, 'entry.js');
        await writeFile(
          input,
          "import styles from 'fixture-styles'; export const result = styles;",
        );
        const codegen = {
          name: 'fixture-codegen',
          resolveId(id: string) {
            if (id === 'fixture-styles') return '\0fixture:styles.css';
            return null;
          },
          load(id: string) {
            if (id === '\0fixture:styles.css')
              return {
                code: 'div~kbd { color: red }',
                moduleType: 'js' as const,
              };
            return null;
          },
          transform: {
            order: 'post' as const,
            handler(code: string, id: string) {
              if (id === '\0fixture:styles.css')
                return `export default ${JSON.stringify(code)};`;
              return null;
            },
          },
        };
        const keywords = { isDev: false, secret: 'fixture' };
        const before = {
          name: 'fixture-source',
          transform(code: string, id: string) {
            if (id === input)
              return `import * as K from '~keywords'; ${code.replace('= styles', '= [K.field, styles]')}`;
            return null;
          },
        };
        const bundle =
          engine === 'rollup'
            ? await rollup({
                input,
                plugins: [rollupKeywords(root, keywords), codegen, before],
              })
            : await rolldown({
                input,
                plugins: [rolldownKeywords(keywords), codegen, before],
              });
        try {
          const output = await bundle.generate({ format: 'cjs' });
          const exports: { result?: [string, string] } = {};
          new Function('exports', output.output[0].code)(exports);
          expect(exports.result).toEqual([
            expect.stringMatching(/^[A-Za-z]$/),
            'div~kbd { color: red }',
          ]);
        } finally {
          await bundle.close();
        }
      },
    );

    it('rejects private maps through symlink and filesystem case aliases', async () => {
      const root = await project();
      const dir = join(root, 'dist');
      const input = join(root, 'entry.js');
      await mkdir(dir);
      await symlink(dir, join(root, 'linked-dist'), 'junction');
      await writeFile(
        input,
        "export { privateField as token } from '~keywords';",
      );
      const paths = [join(root, 'linked-dist', 'nested', 'map.json')];
      if (
        (await stat(join(root, 'DIST')).catch(() => undefined))?.ino ===
        (await stat(dir)).ino
      )
        paths.push(join(root, 'DIST', 'nested', 'map.json'));
      for (const exportMap of paths) {
        const bundle = await rolldown({
          input,
          plugins: [
            rolldownKeywords({ secret: 'fixture', isDev: false, exportMap }),
          ],
        });
        try {
          await expect(bundle.write({ dir })).rejects.toThrow(
            'Place the private keyword map outside the bundle outputs.',
          );
          await expect(stat(exportMap)).rejects.toMatchObject({
            code: 'ENOENT',
          });
        } finally {
          await bundle.close();
        }
      }
    });

    it.each(['entry.js', 'package.json', 'linked.json'])(
      'preserves existing files when the map path is %s',
      async (exportMap) => {
        const root = await project();
        const source = "export { privateField as token } from '~keywords';";
        const manifest = '{"type":"module"}\n';
        const entry = join(root, 'entry.js');
        const packageFile = join(root, 'package.json');
        const output = join(root, 'dist', 'app.js');
        await writeFile(entry, source);
        await writeFile(packageFile, manifest);
        await symlink(packageFile, join(root, 'linked.json'));
        const bundle = await rolldown({
          input: entry,
          plugins: [
            rolldownKeywords({
              isDev: false,
              secret: 'fixture',
              exportMap: join(root, exportMap),
            }),
          ],
        });
        try {
          await expect(bundle.write({ file: output })).rejects.toThrow(
            'The keyword map path already contains a different file.',
          );
          expect(await readFile(entry, 'utf8')).toBe(source);
          expect(await readFile(packageFile, 'utf8')).toBe(manifest);
          await expect(readFile(output)).rejects.toMatchObject({
            code: 'ENOENT',
          });
        } finally {
          await bundle.close();
        }
      },
    );

    it('rejects a private map inside the configured output directory', async () => {
      const root = await project();
      const input = join(root, 'entry.js');
      const dir = join(root, 'dist');
      const map = join(dir, 'private.json');
      await writeFile(
        input,
        "export { privateField as token } from '~keywords';",
      );
      const bundle = await rolldown({
        input,
        plugins: [
          rolldownKeywords({ isDev: false, secret: 'fixture', exportMap: map }),
        ],
      });
      try {
        await expect(bundle.write({ dir })).rejects.toThrow(
          'Place the private keyword map outside the bundle outputs.',
        );
        await expect(readFile(map)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await bundle.close();
      }
    });

    it('keeps maps owned by each graph when one Rolldown registration is reused', async () => {
      const root = await project();
      const map = join(root, 'keywords.json');
      const plugin = rolldownKeywords({
        isDev: false,
        secret: 'shared',
        exportMap: map,
      });

      const build = async (name: string) => {
        const input = join(root, `${name}.js`);
        await writeFile(input, `export { ${name} as value } from '~keywords';`);
        return rolldown({ input, plugins: [Promise.resolve([false, plugin])] });
      };

      const first = await build('firstField');
      const second = await build('secondField');
      try {
        await second.generate({ format: 'es' });
        expect(JSON.parse(await readFile(map, 'utf8')).local).toHaveProperty(
          'secondField',
        );
        await first.generate({ format: 'es' });
        expect(
          Object.keys(JSON.parse(await readFile(map, 'utf8')).local),
        ).toEqual(['firstField']);
      } finally {
        await Promise.all([first.close(), second.close()]);
      }
    });
  });

  it('allocates large imports and re-exports through one virtual module per group', async () => {
    const root = await project();
    const input = join(root, 'entry.js');
    const keys = Array.from({ length: 512 }, (_, n) => `field_${n}`);
    await writeFile(
      input,
      [
        "import * as K from '~keywords';",
        `export const values = [${[...keys, ...keys].map((key) => `K.${key}`).join(',')}];`,
        "export { firstWire, secondWire } from '~keywords/public';",
      ].join('\n'),
    );
    const bundle = await rollup({
      input,
      plugins: [rollupKeywords(root, { isDev: false, secret: 'batch' })],
    });
    try {
      expect(
        bundle.cache?.modules.filter(({ id }) =>
          /^\0m\/v[a-f0-9]{40}$/.test(id),
        ),
      ).toHaveLength(2);
      const output = await execute(bundle);
      const values = output.exports.values as string[];
      expect(values).toHaveLength(keys.length * 2);
      expect(new Set(values).size).toBe(keys.length);
      expect(output.code.match(/^(?:const|let|var) /gm)?.length).toBeLessThan(
        8,
      );
      expect(output.exports.firstWire).toBe(createHasher('batch')('firstWire'));
      expect(output.exports.secondWire).toBe(
        createHasher('batch')('secondWire'),
      );
      expect(output.code).not.toContain('field_511');
    } finally {
      await bundle.close();
    }
  });

  it('preserves computed keys and getter effects across Rollup and Rolldown builds', async () => {
    const root = await project();
    const entry = join(root, 'entry.js');
    const options = { isDev: false, secret: 'differential-fixture' };
    await Promise.all([
      writeFile(
        join(root, 'library.js'),
        String.raw`
        import * as K from '~keywords';
        import * as PK from '~keywords/public';
        import * as RK from '~keywords/raw';
        let reads = 0;
        export const state = {
          [K["private:/\u2028"]]: 5,
          get [PK["shared wire"]]() { return ++reads; },
          [RK["__proto__"]]: 7,
        };
      `,
      ),
      writeFile(
        entry,
        String.raw`
        import * as K from '~keywords';
        import * as PK from '~keywords/public';
        import * as RK from '~keywords/raw';
        import { state } from './library.js';
        const { [K["private:/" + "\u2028"]]: value, [PK["shared wire"]]: first } = state;
        const shadowed = (K) => K.HTML;
        export const wire = PK["shared wire"];
        export const result = [
          value,
          first,
          state[PK["shared wire"]],
          Object.hasOwn(state, RK["__proto__"]),
          Object.getPrototypeOf(state) === Object.prototype,
          state[RK["__proto__"]],
          delete state[K["private:/\u2028"]],
          Object.hasOwn(state, K["private:/\u2028"]),
          shadowed({ HTML: 'unchanged' }),
        ];
      `,
      ),
    ]);
    const bundle = await rollup({
      input: entry,
      plugins: [rollupKeywords(root, options)],
    });
    const rollupOutput = await execute(bundle).finally(() => bundle.close());
    const native = await rolldown({
      input: entry,
      plugins: [rolldownKeywords(options)],
    });
    const {
      output: [chunk],
    } = await native.generate({ format: 'cjs' }).finally(() => native.close());
    expect.assert(chunk?.type === 'chunk');
    const rolldownExports: Record<string, unknown> = {};
    new Function('exports', chunk.code)(rolldownExports);
    expect(rollupOutput.exports.result).toEqual([
      5,
      1,
      2,
      true,
      true,
      7,
      true,
      false,
      'unchanged',
    ]);
    expect(rolldownExports.result).toEqual(rollupOutput.exports.result);
    expect(rolldownExports.wire).toBe(rollupOutput.exports.wire);
    for (const artifact of [rollupOutput.code, chunk.code]) {
      expect(artifact).not.toMatch(
        /private:\/|shared wire|~keywords|differential-fixture/,
      );
    }
  });

  describe('Rollup keyword integration', () => {
    it('preserves standalone declarations outside the active graph across builds', async () => {
      const root = await project();
      const input = join(root, 'entry.js');
      const outside = join(root, 'outside.js');
      const declarations = join(
        root,
        'node_modules',
        '~keywords',
        'index.d.ts',
      );
      const runner = createRunner({ root, silent: true });

      const build = async () => {
        const bundle = await rollup({
          input,
          plugins: [rollupKeywords(root, { isDev: true, secret: 'fixture' })],
        });
        await bundle.close();
        return readFile(declarations, 'utf8');
      };

      await writeFile(input, 'export const initial = true;');
      await writeFile(
        outside,
        "export { outsideGraphKey as key } from '~keywords';",
      );
      await runner.run();
      await writeFile(
        input,
        "export { liveGraphKey as key } from '~keywords';",
      );

      const merged = await build();
      expect(merged).toContain('as "outsideGraphKey"');
      expect(merged).toContain('as "liveGraphKey"');

      await rm(outside);
      await runner.run();
      expect(await build()).not.toContain('as "outsideGraphKey"');
    });

    it('keeps public tokens stable when a cached application graph changes', async () => {
      const root = await project();
      const input = join(root, 'entry.js');
      await writeFile(
        input,
        "export { field as result } from '~keywords/public';",
      );

      const build = (cache?: RollupBuild['cache']) =>
        rollup({
          input,
          ...(cache && { cache }),
          plugins: [
            rollupKeywords(root, {
              isDev: false,
              secret: 'fixture-key',
            }),
          ],
        });

      const previous = await build();
      try {
        expect((await execute(previous)).exports.result).toBe('b4XjqtKvT');
        await writeFile(
          input,
          "export { other as extra, field as result } from '~keywords/public';",
        );
        const next = await build(previous.cache);
        try {
          expect((await execute(next)).exports.result).toBe('b4XjqtKvT');
        } finally {
          await next.close();
        }
      } finally {
        await previous.close();
      }
    });

    it('maps each lowered use to its authored source position, including repeated bindings', async () => {
      const root = await project();
      const entry = join(root, 'entry.js');
      await writeFile(
        entry,
        [
          "import * as RK from '~keywords/raw';",
          "import { object as authoredAlias } from '~keywords/raw';",
          'console.log(',
          '  RK.function,',
          '  RK.object,',
          '  RK.function,',
          '  authoredAlias,',
          ');',
        ].join('\n'),
      );
      const build = await rollup({
        input: entry,
        plugins: [rollupKeywords(root, { isDev: false, secret: 'test' })],
      });
      try {
        const { output } = await build.generate({
          format: 'es',
          sourcemap: true,
        });
        const chunk = output[0];
        if (chunk.type !== 'chunk' || !chunk.map)
          throw new Error('Expected a mapped chunk.');
        const map = new SourceMap(JSON.parse(chunk.map.toString()));
        const lines = chunk.code.split('\n');
        const line = lines.findIndex((source) =>
          source.includes('console.log('),
        );
        const uses = [
          ...lines[line]!.matchAll(/(?:\(|,)\s*([\w$]+(?:\[\d+\])?)(?=,|\))/g),
        ];
        const positions = uses.map((use) => {
          const position = map.findEntry(
            line,
            use.index + use[0].lastIndexOf(use[1]!),
          );
          expect.assert('originalLine' in position);
          return position;
        });
        expect(
          positions.map(({ originalLine, originalColumn }) => [
            originalLine,
            originalColumn,
          ]),
        ).toEqual([
          [3, 2],
          [4, 2],
          [5, 2],
          [6, 2],
        ]);
        expect(positions.at(-1)).toMatchObject({ name: 'authoredAlias' });
      } finally {
        await build.close();
      }
    });

    it('preserves separately emitted modules without publishing private keyword paths', async () => {
      const root = await project();
      const entry = join(root, 'entry.js');
      await writeFile(
        entry,
        "import * as K from '~keywords'; export const field = K.privateField;",
      );
      const build = await rollup({
        input: entry,
        plugins: [rollupKeywords(root, { isDev: false, secret: 'test' })],
      });
      try {
        const { output } = await build.generate({
          format: 'es',
          dir: root,
          preserveModules: true,
          entryFileNames: (chunk) => `custom/${chunk.name}.mjs`,
        });
        expect(output.map((chunk) => chunk.fileName)).toEqual([
          'custom/entry.mjs',
          expect.stringMatching(/^custom\/_virtual\/v[a-f0-9]{40}\.mjs$/),
        ]);
        expect(output[0].type === 'chunk' && output[0].code).not.toContain(
          'privateField',
        );
      } finally {
        await build.close();
      }
    });

    it.each([/^~keywords-internal\//, /^\0m\/v[a-f0-9]{40}$/])(
      'rejects unresolved keyword routes matched by %s',
      async (external) => {
        const root = await project();
        const entry = join(root, 'entry.js');
        const map = join(root, 'keywords.json');
        await writeFile(
          entry,
          "import * as K from '~keywords'; export const field = K.privateField;",
        );
        const build = await rollup({
          input: entry,
          external: [external],
          plugins: [
            rollupKeywords(root, { isDev: false, secret: '', exportMap: map }),
          ],
        });
        try {
          await expect(build.generate({ format: 'es' })).rejects.toThrow(
            'unresolved keyword import reached an application bundle',
          );
          await expect(readFile(map)).rejects.toMatchObject({ code: 'ENOENT' });
        } finally {
          await build.close();
        }
      },
    );

    it.each(['generate', 'write'] as const)(
      'does not publish a mapping when output fails during %s',
      async (mode) => {
        const root = await project();
        const entry = join(root, 'entry.js');
        const map = join(root, 'keywords.json');
        const file = join(root, 'output.js');
        await writeFile(entry, "export { privateField } from '~keywords';");
        if (mode === 'write') await mkdir(file);
        const build = await rollup({
          input: entry,
          plugins: [
            rollupKeywords(root, { isDev: false, secret: '', exportMap: map }),
            mode === 'generate' && {
              name: 'reject-output',
              generateBundle() {
                throw new Error('Output rejected by a plugin.');
              },
            },
          ],
        });
        try {
          const output = build[mode]({ file });
          if (mode === 'generate') {
            await expect(output).rejects.toThrow(
              'Output rejected by a plugin.',
            );
          } else {
            await expect(output).rejects.toMatchObject({ path: file });
          }
          await expect(readFile(map)).rejects.toMatchObject({ code: 'ENOENT' });
        } finally {
          await build.close();
        }
      },
    );

    it.each(['file', 'directory', 'linked directory'] as const)(
      'rejects a private map in an output %s before writing the bundle',
      async (placement) => {
        const root = await project();
        const entry = join(root, 'entry.js');
        const directory = join(root, 'dist');
        const output = join(directory, 'bundle.js');
        const link = join(root, 'linked-dist');
        await writeFile(
          entry,
          "export { privateField as token } from '~keywords';",
        );
        if (placement === 'linked directory') {
          await mkdir(directory);
          await symlink(directory, link, 'junction');
        }
        const map =
          placement === 'file'
            ? output
            : join(
                placement === 'directory' ? directory : link,
                'keywords.json',
              );
        const build = await rollup({
          input: entry,
          plugins: [
            rollupKeywords(root, { isDev: false, secret: '', exportMap: map }),
          ],
        });
        try {
          await expect(
            build.write({
              ...(placement === 'file' ? { file: output } : { dir: directory }),
              format: 'es',
            }),
          ).rejects.toThrow(
            'Place the private keyword map outside the bundle outputs.',
          );
          await expect(readFile(map)).rejects.toMatchObject({ code: 'ENOENT' });
          await expect(readFile(output)).rejects.toMatchObject({
            code: 'ENOENT',
          });
        } finally {
          await build.close();
        }
      },
    );

    it('discovers only actual modules, including generated modules, and shares one dictionary', async () => {
      const root = await project();
      const entry = join(root, 'entry.js');
      await writeFile(
        entry,
        [
          "import { object } from 'example:generated';",
          "import * as K from '~keywords';",
          'export const value = object[K.privateSourceKeyword];',
        ].join('\n'),
      );
      await writeFile(
        join(root, 'unreachable.js'),
        "import * as K from '~keywords'; export const x = K.notInGraph;",
      );
      const build = await rollup({
        input: entry,
        plugins: [
          {
            name: 'generate-keyword-module',
            resolveId(id) {
              return id === 'example:generated' ? '\0example:generated' : null;
            },
            load(id) {
              return id === '\0example:generated'
                ? "import * as K from '~keywords'; export const object = {[K.privateSourceKeyword]: 42};"
                : null;
            },
          },
          rollupKeywords(root, { isDev: false, secret: 'test-seed' }),
        ],
      });
      try {
        const result = await execute(build);
        expect(result.exports.value).toBe(42);
        expect(result.code).not.toMatch(
          /privateSourceKeyword|~keywords|test-seed/,
        );
        const declarations = await readFile(
          join(root, 'node_modules/~keywords/index.d.ts'),
          'utf8',
        );
        expect(declarations).toContain('privateSourceKeyword');
        expect(declarations).not.toContain('notInGraph');
      } finally {
        await build.close();
      }
    });

    it('loads from cached transform routes and drops declarations for disconnected modules', async () => {
      const root = await project();
      const entry = join(root, 'entry.js');
      const child = join(root, 'child.js');
      const declarations = join(root, 'node_modules/~keywords/index.d.ts');
      await writeFile(entry, "export { first } from './child.js';");
      await writeFile(
        child,
        "import * as K from '~keywords'; export const first = K.cached;",
      );

      const run = (cache?: RollupBuild['cache']) =>
        rollup({
          input: entry,
          cache: cache ?? false,
          plugins: [rollupKeywords(root, { isDev: false, secret: 'seed' })],
        });

      const initial = await run();
      try {
        expect((await execute(initial)).exports.first).toMatch(/^[a-zA-Z]$/);
        expect(await readFile(declarations, 'utf8')).toContain('cached');
        const mtime = (await stat(declarations)).mtimeMs;
        const cached = await run(initial.cache);
        try {
          expect(await execute(cached)).toEqual(await execute(initial));
          expect((await stat(declarations)).mtimeMs).toBe(mtime);
          await writeFile(
            entry,
            "import * as K from '~keywords'; export const left = K.remaining;",
          );
          const changed = await run(cached.cache);
          try {
            expect((await execute(changed)).exports.left).toMatch(/^[a-zA-Z]$/);
            const contents = await readFile(declarations, 'utf8');
            expect(contents).toContain('remaining');
            expect(contents).not.toContain('cached');
          } finally {
            await changed.close();
          }
        } finally {
          await cached.close();
        }
      } finally {
        await initial.close();
      }
    });

    it('reloads public tokens when reusing a transform cache with a new seed and mode', async () => {
      const root = await project();
      const entry = join(root, 'entry.js');
      await writeFile(
        entry,
        "import * as PK from '~keywords/public'; export const value = PK.cacheWire;",
      );
      const original = await rollup({
        input: entry,
        plugins: [rollupKeywords(root, { isDev: false, secret: 'one' })],
      });
      try {
        const next = await rollup({
          input: entry,
          cache: original.cache ?? false,
          plugins: [rollupKeywords(root, { isDev: true, secret: 'two' })],
        });
        try {
          const oldToken = (await execute(original)).exports.value;
          const nextToken = (await execute(next)).exports.value;
          expect(oldToken).toMatch(/^[A-Za-z][A-Za-z0-9]{8}$/);
          expect(nextToken).toMatch(/^[A-Za-z][A-Za-z0-9]{8}\.cacheWire$/);
          expect(nextToken).not.toBe(`${oldToken}.cacheWire`);
        } finally {
          await next.close();
        }
      } finally {
        await original.close();
      }
    });

    it('reports a public/raw collision instead of silently changing a public contract', async () => {
      const root = await project();
      const entry = join(root, 'entry.js');

      const plugin = () =>
        rollupKeywords(root, { isDev: false, secret: 'collision-fixture' });

      await writeFile(
        entry,
        "import * as PK from '~keywords/public'; export const value = PK.contract;",
      );
      const build = await rollup({ input: entry, plugins: [plugin()] });
      let publicToken: unknown;
      try {
        publicToken = (await execute(build)).exports.value;
      } finally {
        await build.close();
      }
      expect(publicToken).toMatch(/^[a-zA-Z][a-zA-Z0-9]{8}$/);
      await writeFile(
        entry,
        [
          "import * as PK from '~keywords/public';",
          "import * as R from '~keywords/raw';",
          'export const publicToken = PK.contract;',
          `export const raw = R[${JSON.stringify(publicToken)}];`,
        ].join('\n'),
      );
      await expect(
        rollup({ input: entry, plugins: [plugin()] }),
      ).rejects.toThrow('Two keyword bindings produce the same property');
    });
  });
});
