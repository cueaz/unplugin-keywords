/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { SourceMap } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rolldown } from 'rolldown';
import { type RollupBuild, rollup } from 'rollup';
import {
  createBuilder,
  createServer,
  resolveConfig,
  build as viteBuild,
} from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRunner } from '../../src/api.js';
import adapters from '../../src/index.js';
import { DeclarationInventory } from '../../src/internal/declaration-inventory.js';
import { createCounter, createHasher } from '../../src/internal/hash.js';
import { emptyKeywords } from '../../src/internal/model.js';
import rolldownKeywords from '../../src/rolldown.js';
import keywords, { type Options } from '../../src/rollup.js';
import viteKeywords from '../../src/vite.js';

const directories: string[] = [];
const project = async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'unplugin-keywords project ')),
  );
  directories.push(root);
  return root;
};

describe('internal/plugin', () => {
  afterEach(async () => {
    await Promise.all(
      directories
        .splice(0)
        .map((root) => rm(root, { recursive: true, force: true })),
    );
  });

  describe('plugin API', () => {
    it.each(['vue', 'astro', 'mdx'])(
      'transforms JavaScript emitted by a Vite component compiler (%s)',
      async (extension) => {
        const root = await project();
        const id = join(root, `view.${extension}`);
        await writeFile(id, '<template><div>Authored markup</div></template>');
        const result = await viteBuild({
          root,
          configFile: false,
          logLevel: 'silent',
          plugins: [
            viteKeywords({ isDev: false, secret: 'component-fixture' }),
            {
              name: 'fixture-component-compiler',
              transform(_, file) {
                if (file === id)
                  return {
                    code: "import * as K from '~keywords'; export const result = K.compiledComponentField;",
                    moduleType: 'js',
                  };
                return undefined;
              },
            },
          ],
          build: {
            write: false,
            minify: false,
            lib: { entry: id, formats: ['cjs'] },
          },
        });
        const bundle = Array.isArray(result) ? result[0] : result;
        expect.assert(bundle && 'output' in bundle);
        const chunk = bundle.output[0];
        expect.assert(chunk?.type === 'chunk');
        expect(chunk.code).not.toMatch(/compiledComponentField|~keywords/);
        const exports: Record<string, unknown> = {};
        new Function('exports', chunk.code)(exports);
        expect(exports.result).toMatch(/^[A-Za-z]$/);
      },
    );

    it('exports only the supported host adapters and the raw factory', () => {
      expect(Object.keys(adapters).sort()).toEqual([
        'bun',
        'raw',
        'rolldown',
        'rollup',
        'rspack',
        'vite',
        'webpack',
      ]);
    });

    it('rejects invalid runtime options at the common plugin boundary', () => {
      expect(() => adapters.rollup({ isDev: false, secret: 'seed\0' })).toThrow(
        '[INVALID_OPTIONS]',
      );
      expect(() => Reflect.apply(adapters.rollup, undefined, [])).toThrow(
        '[INVALID_OPTIONS]',
      );
      expect(() =>
        adapters.rollup({ isDev: false, secret: 'seed', exportMap: '' }),
      ).toThrow('[INVALID_OPTIONS]');
      expect(() => adapters.rollup({ isDev: false, secret: '\uD800' })).toThrow(
        '[INVALID_OPTIONS]',
      );
      expect(() =>
        adapters.raw(
          { isDev: false, secret: 'seed', exportMap: '\0' },
          { framework: 'rollup' },
        ),
      ).toThrow('[INVALID_OPTIONS]');
    });

    it.each(['esbuild', 'farm', 'unloader'])(
      'rejects %s through the raw factory before registering hooks',
      (framework) => {
        expect(() =>
          Reflect.apply(adapters.raw, undefined, [
            { isDev: false, secret: 'fixture' },
            { framework },
          ]),
        ).toThrow(
          `[INVALID_OPTIONS] The ${framework} bundler is not supported.`,
        );
      },
    );
  });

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

  describe('declaration refresh', () => {
    it('reports a failed declaration write through the dev logger', async () => {
      const root = await project();
      const inventory = new DeclarationInventory(() => join(root, 'types'));
      const keys = emptyKeywords();
      keys.local.add('one').add('two');
      inventory.update('entry.js', keys);
      const onError = vi.fn();
      await mkdir(join(root, 'types/index.d.ts'), { recursive: true });
      inventory.schedule(onError);
      await expect
        .poll(() => onError.mock.calls[0]?.[0])
        .toMatchObject({ code: 'IO_ERROR' });
      await expect(
        stat(join(root, 'types/package.json')),
      ).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });
  });

  describe('Vite keyword integration', () => {
    it('refuses stale worker maps while serving and ignores unrelated files', async () => {
      const root = await project();
      const config = () =>
        resolveConfig(
          {
            root,
            configFile: false,
            logLevel: 'silent',
            plugins: [viteKeywords({ isDev: false, secret: 'test' })],
          },
          'serve',
        );
      await writeFile(join(root, 'keywords.json'), '{}');
      await config();
      await writeFile(
        join(root, 'keywords.worker-123.json'),
        '{\n  "format": "unplugin-keywords/key-map",\n  "local": {}\n}',
      );
      await expect(config()).rejects.toThrow(/private keyword map/);
    });
    it('builds keyword workers with independent maps and a shared declaration package', async () => {
      const root = await project();
      const input = join(root, 'entry.js');
      await writeFile(
        input,
        "import * as P from '~keywords/public';new Worker(new URL('./w.js',import.meta.url),{type:'module'}).postMessage(P.shared)",
      );
      await writeFile(
        join(root, 'w.js'),
        "import * as P from '~keywords/public';postMessage([P.shared,P.workerOnly])",
      );
      const secret = 'worker-test';
      const built = await viteBuild({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: [viteKeywords({ isDev: false, secret, exportMap: true })],
        worker: { format: 'es' },
        build: { write: false, rolldownOptions: { input } },
      });
      const result = Array.isArray(built) ? built[0] : built;
      expect.assert(result && 'output' in result);
      const shared = createHasher(secret)('shared');
      expect(
        result.output.filter((item) =>
          String(item.type === 'chunk' ? item.code : item.source).includes(
            shared,
          ),
        ),
      ).toHaveLength(2);
      expect(
        await readFile(
          join(root, 'node_modules/~keywords/public.d.ts'),
          'utf8',
        ),
      ).toContain('workerOnly');
      expect(await readFile(join(root, 'keywords.json'), 'utf8')).not.toContain(
        'workerOnly',
      );
      const maps = (await readdir(root)).filter((file) =>
        file.startsWith('keywords.worker-'),
      );
      expect(maps).toHaveLength(1);
      expect(await readFile(join(root, maps[0]!), 'utf8')).toContain(
        'workerOnly',
      );
    });

    it('skips dependency discovery for a client build but validates server dependencies', async () => {
      const root = await project();
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ dependencies: { '../outside': '1' } }),
      );
      const config = (ssr: boolean) =>
        resolveConfig(
          {
            root,
            configFile: false,
            logLevel: 'silent',
            build: { ssr },
            plugins: [viteKeywords({ isDev: false, secret: 'fixture' })],
          },
          'build',
        );
      await expect(config(false)).resolves.toMatchObject({ command: 'build' });
      await expect(config(true)).rejects.toThrow(
        'Invalid dependency package name',
      );
    });

    it('applies keyword dependency resolution to a server environment added by config hooks', async () => {
      const root = await project();
      const dependency = join(root, 'node_modules', 'fixture-keywordified');
      await mkdir(dependency, { recursive: true });
      await writeFile(
        join(root, 'package.json'),
        '{"dependencies":{"fixture-keywordified":"1.0.0"}}',
      );
      await writeFile(
        join(dependency, 'package.json'),
        '{"name":"fixture-keywordified","keywordified":true}',
      );
      const resolve = (external: string[]) =>
        resolveConfig(
          {
            root,
            configFile: false,
            logLevel: 'silent',
            plugins: [
              viteKeywords({ isDev: false, secret: 'fixture' }),
              {
                name: 'fixture-server-environment',
                config: {
                  order: 'post',
                  handler: () => ({
                    environments: { edge: { resolve: { external } } },
                  }),
                },
              },
            ],
          },
          'serve',
        );
      const config = await resolve([]);
      expect(config.environments.edge?.consumer).toBe('server');
      expect(config.environments.edge?.resolve.noExternal).toContain(
        'fixture-keywordified',
      );
      expect(config.environments.edge?.optimizeDeps.exclude).toEqual(
        expect.arrayContaining([
          '~keywords',
          '~keywords/public',
          '~keywords/raw',
          'fixture-keywordified',
        ]),
      );
      await expect(resolve(['fixture-keywordified/server'])).rejects.toThrow(
        'Remove them from server externals.',
      );
      await expect(resolve(['~keywords/raw'])).rejects.toThrow(
        'Remove keyword modules from the external list.',
      );
    });

    it('keeps each environment map and shares declarations for a multi-environment app', async () => {
      const root = await project();
      const input = join(root, 'entry.js');
      await writeFile(input, 'export const key = null;');
      const app = await createBuilder({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: [
          {
            name: 'environment-specific-input',
            transform(_code, id) {
              if (id !== input) return;
              const field =
                this.environment.name === 'client'
                  ? 'clientField'
                  : 'serverField';
              return `export { ${field} as key } from '~keywords';`;
            },
          },
          viteKeywords({ isDev: false, secret: 'fixture', exportMap: true }),
        ],
        environments: {
          client: { build: { write: false, rollupOptions: { input } } },
          ssr: { build: { write: false, rollupOptions: { input } } },
        },
      });
      await app.buildApp();
      for (const [file, field] of [
        ['keywords.json', 'clientField'],
        ['keywords.ssr.json', 'serverField'],
      ] as const) {
        const map = JSON.parse(await readFile(join(root, file), 'utf8'));
        expect(Object.keys(map.local)).toEqual([field]);
      }
      const types = await readFile(
        join(root, 'node_modules', '~keywords', 'index.d.ts'),
        'utf8',
      );
      expect(types).toContain('as "clientField"');
      expect(types).toContain('as "serverField"');
    });

    it.each(['dist', 'public'])(
      'rejects a private map inside %s',
      async (dir) => {
        const root = await project();
        const entry = join(root, 'entry.js');
        const map = join(dir, 'private.json');
        await writeFile(
          entry,
          "export { privateField as token } from '~keywords';",
        );
        await expect(
          viteBuild({
            root,
            configFile: false,
            logLevel: 'silent',
            plugins: [
              viteKeywords({ isDev: false, secret: 'fixture', exportMap: map }),
            ],
            build: { lib: { entry, formats: ['es'] } },
          }),
        ).rejects.toThrow(
          'Place the private keyword map outside the bundle outputs.',
        );
        await expect(readFile(join(root, map))).rejects.toMatchObject({
          code: 'ENOENT',
        });
      },
    );

    it('isolates declarations and maps across Vite projects sharing one registration', async () => {
      const plugin = viteKeywords({
        isDev: false,
        secret: 'shared',
        exportMap: true,
      });
      const projects = await Promise.all(
        ['northField', 'southField'].map(async (key) => {
          const root = await project();
          const entry = join(root, 'index.js');
          await writeFile(
            entry,
            `export { ${key} as value } from '~keywords';`,
          );
          return { root, entry, key };
        }),
      );
      await Promise.all(
        projects.map(({ root, entry }) =>
          viteBuild({
            root,
            configFile: false,
            logLevel: 'silent',
            build: { lib: { entry, formats: ['es'] }, write: false },
            plugins: [plugin],
          }),
        ),
      );
      for (const { root, key } of projects) {
        expect(
          Object.keys(
            JSON.parse(await readFile(join(root, 'keywords.json'), 'utf8'))
              .local,
          ),
        ).toEqual([key]);
        const declarations = await readFile(
          join(root, 'node_modules/~keywords/index.d.ts'),
          'utf8',
        );
        expect(declarations).toContain(key);
        expect(declarations).not.toContain(
          key === 'northField' ? 'southField' : 'northField',
        );
      }
    });

    it('uses the TypeScript supplied by a Vite loader for erased references', async () => {
      const root = await project();
      const input = join(root, 'entry.ts');
      await writeFile(
        input,
        "import * as K from '~keywords'; export type Key = typeof K.onDisk;",
      );
      await viteBuild({
        root,
        logLevel: 'silent',
        configFile: false,
        plugins: [
          {
            name: 'in-memory-typescript',
            enforce: 'pre',
            load(id) {
              if (id === input)
                return "import * as K from '~keywords'; export type Key = typeof K.fromLoader; console.log(K.runtime);";
              return null;
            },
          },
          viteKeywords({ isDev: false, secret: 'test-only' }),
        ],
        build: { write: false, rolldownOptions: { input } },
      });
      const types = await readFile(
        join(root, 'node_modules/~keywords/index.d.ts'),
        'utf8',
      );
      expect(types).toContain('fromLoader');
      expect(types).toContain('runtime');
      expect(types).not.toContain('onDisk');
    });

    it('refreshes real declaration modules during Vite dev, including erased TypeScript uses', async () => {
      const root = await project();
      const source = join(root, 'entry.ts');
      const declarations = join(root, 'node_modules/~keywords/index.d.ts');
      await writeFile(
        source,
        "import * as K from '~keywords'; export type Visible = typeof K.erasedType;",
      );
      const server = await createServer({
        root,
        configFile: false,
        server: {
          middlewareMode: true,
          watch: null,
          ws: false,
          fs: { allow: [root] },
        },
        optimizeDeps: { noDiscovery: true },
        plugins: [viteKeywords({ isDev: true, secret: 'test-only' })],
      });
      try {
        await server.transformRequest('/entry.ts');
        await expect
          .poll(() => readFile(declarations, 'utf8').catch(() => ''))
          .toContain('erasedType');
        await rm(source);
        await server.environments.client.pluginContainer.watchChange(source, {
          event: 'delete',
        });
        await expect
          .poll(() => readFile(declarations, 'utf8'))
          .not.toContain('erasedType');
      } finally {
        await server.close();
      }
    });

    it('includes a linked keywordified dependency by its installed name in Vite SSR', async () => {
      const root = await project();
      const library = join(root, 'published');
      await mkdir(library);
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({
          type: 'module',
          dependencies: { 'linked-fixture': '1.0.0' },
        }),
      );
      await writeFile(
        join(library, 'package.json'),
        JSON.stringify({
          name: 'upstream-name',
          keywordified: true,
          type: 'module',
          exports: './index.js',
        }),
      );
      await writeFile(
        join(library, 'index.js'),
        "import * as K from '~keywords'; export const state = {[K.linkedField]: 42};",
      );
      await mkdir(join(root, 'node_modules'));
      await symlink(
        library,
        join(root, 'node_modules/linked-fixture'),
        'junction',
      );
      await writeFile(
        join(root, 'entry.js'),
        "import * as K from '~keywords'; import { state } from 'linked-fixture'; export const value = state[K.linkedField];",
      );
      const server = await createServer({
        root,
        configFile: false,
        logLevel: 'silent',
        server: { middlewareMode: true, watch: null, ws: false },
        optimizeDeps: { noDiscovery: true },
        plugins: [viteKeywords({ isDev: false, secret: 'test-only' })],
      });
      try {
        expect(server.config.optimizeDeps.exclude).toContain('linked-fixture');
        expect(server.config.ssr.noExternal).toContain('linked-fixture');
        expect((await server.ssrLoadModule('/entry.js')).value).toBe(42);
      } finally {
        await server.close();
      }
    });

    it('preserves authored bindings in Vite client modules and evaluates the same imports in SSR', async () => {
      const root = await project();
      const longKey = 'x'.repeat(12_000);
      const incompressibleKey = Array.from({ length: 512 }, (_, index) =>
        createHash('sha256').update(String(index)).digest('hex'),
      ).join('');
      await writeFile(
        join(root, 'entry.js'),
        [
          "import * as RK from '~keywords/raw';",
          "import { 'some-key' as authoredAlias } from '~keywords/raw';",
          "import * as K from '~keywords';",
          'export function read() {',
          '  return [RK.function, RK.object, RK.__proto__, authoredAlias, K.field];',
          '}',
          `export const longValue = RK[${JSON.stringify(longKey)}];`,
        ].join('\n'),
      );
      await writeFile(
        join(root, 'large.js'),
        `import * as RK from '~keywords/raw'; export const value = RK[${JSON.stringify(incompressibleKey)}];`,
      );
      const server = await createServer({
        root,
        configFile: false,
        logLevel: 'silent',
        server: { middlewareMode: true, watch: null, ws: false },
        optimizeDeps: { noDiscovery: true },
        plugins: [viteKeywords({ isDev: true, secret: 'test-only' })],
      });
      try {
        const client = await server.transformRequest('/entry.js');
        expect(client?.code).toContain('import * as RK from');
        expect(client?.code).toContain('import * as K from');
        expect(client?.code).toMatch(
          /import \{ 'some-key' as authoredAlias \}/,
        );
        expect(client?.code).toContain(
          '[RK.function, RK.object, RK.__proto__, authoredAlias, K.field]',
        );
        const url = client?.code.match(/import \* as RK from "([^"]+)"/)?.[1];
        expect(url).toMatch(
          /^\/@id\/__x00__m\/d[a-f0-9-]{36}\/[\w-]+\.[a-f0-9]{32}(?:\?import)?$/,
        );
        const virtual = await server.transformRequest(
          `\0${url!.slice('/@id/__x00__'.length).replace(/\?import$/, '')}`,
        );
        expect(virtual?.code).toContain(longKey);
        const serverModule = await server.ssrLoadModule('/entry.js');
        const values = serverModule.read();
        expect(values.slice(0, 4)).toEqual([
          'function',
          'object',
          '__proto__',
          'some-key',
        ]);
        expect(values[4]).toMatch(/field$/);
        expect(serverModule.longValue).toBe(longKey);
        const large = await server.transformRequest('/large.js');
        expect(large?.code).toMatch(
          /\/@id\/__x00__m\/s[a-f0-9-]{36}\/[a-f0-9]{64}/,
        );
        expect((await server.ssrLoadModule('/large.js')).value).toBe(
          incompressibleKey,
        );
      } finally {
        await server.close();
      }
    });

    it('hides keyword names in unminified Vite production output', async () => {
      const root = await project();
      const entry = join(root, 'entry.js');
      const map = join(root, 'private', 'keywords.json');
      await writeFile(
        entry,
        "export { privateViteField as token } from '~keywords';",
      );
      const result = await viteBuild({
        root,
        configFile: false,
        logLevel: 'silent',
        build: {
          lib: { entry, formats: ['cjs'] },
          write: false,
          minify: false,
        },
        plugins: [
          viteKeywords({
            isDev: false,
            secret: 'vite-test-seed',
            exportMap: map,
          }),
        ],
      });
      const bundle = Array.isArray(result) ? result[0] : result;
      if (
        !bundle ||
        !('output' in bundle) ||
        bundle.output[0]?.type !== 'chunk'
      )
        throw new Error('Expected a JavaScript chunk.');
      const { code } = bundle.output[0];
      expect(code).not.toMatch(
        /privateViteField|~keywords|vite-test-seed|_keyword|keywords-virtual|unplugin-keywords/,
      );
      const exports: Record<string, unknown> = {};
      new Function('exports', code)(exports);
      expect(exports.token).toMatch(/^[A-Za-z][A-Za-z0-9]*$/);
      expect(JSON.parse(await readFile(map, 'utf8'))).toEqual({
        format: 'unplugin-keywords/key-map',
        local: { privateViteField: exports.token },
        public: {},
        raw: {},
      });
    });
  });

  const rollupKeywords = (root: string, options: Options) => {
    const plugin = keywords(options);
    const hook = plugin.options;
    if (!hook || typeof hook === 'function')
      throw new Error('Expected the Rollup options hook.');
    plugin.options = {
      ...hook,
      handler(input) {
        const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
        try {
          return hook.handler.call(this, input);
        } finally {
          cwd.mockRestore();
        }
      },
    };
    return plugin;
  };

  const execute = async (build: RollupBuild) => {
    const { output } = await build.generate({ format: 'cjs' });
    const first = output[0];
    if (first.type !== 'chunk') throw new Error('Expected a JavaScript chunk.');
    const exports: Record<string, unknown> = {};
    new Function('exports', first.code)(exports);
    return { exports, code: first.code };
  };

  describe('fixed keys in keyword objects', () => {
    const secret = 'object-properties-fixture';
    const local = createCounter(secret)('field');
    const publicToken = createHasher(secret)('field');
    const collision = /\[COLLISION\].*fixed key.*one object/;

    it.each([
      [
        'read before spread',
        'const a={FIXED:1}; const h=a.FIXED; export default {...a,[K.field]:h+1};',
      ],
      [
        'template substitution',
        `export default {[\`FIXED\${''}\`]:1,[K.field]:2};`,
      ],
      [
        'constant conditional',
        "export default {[true?'FIXED':'other']:1,[K.field]:2};",
      ],
      [
        'inherited field',
        'class Base { FIXED=1 } class Derived extends Base { [K.field]=2 } export default new Derived();',
      ],
      [
        'inherited alias',
        'const Base = class { [K.field]=2 }; const Alias=Base; class Child extends Alias { FIXED=1 } export default new Child();',
      ],
      ['direct', 'export default { FIXED: 1, [K.field]: 2 };'],
      [
        'constant concatenation',
        "const prefix = 'FIXED'; export default { [prefix + '']: 1, [K.field]: 2 };",
      ],
      [
        'computed alias',
        "const key = '' + 'FIXED'; const field = K.field; export default { [field]: 2, [key]: 1 };",
      ],
      [
        'method',
        'export default { [K.field]() {}, get FIXED() { return 1; } };',
      ],
      [
        'nested object',
        'export default { inner: { FIXED: 1, [K.field]: 2 } };',
      ],
      ['inline spread', 'export default { ...{ FIXED: 1 }, [K.field]: 2 };'],
      [
        'getter spread',
        'export default { ...{ get FIXED() { return 1; } }, [K.field]: 2 };',
      ],
      [
        'getter adjacent to a fixed key',
        'export default { ...{ get FIXED() { return 1; }, [K.field]: 2 } };',
      ],
      [
        'keyword in spread',
        'export default { FIXED: 1, ...{ [K.field]: 2 } };',
      ],
      [
        'Object.assign target and source',
        'export default Object.assign({ FIXED: 1 }, { [K.field]: 2 });',
      ],
      [
        'Object.assign with a single-use const target',
        'const target = { FIXED: 1 }; export default Object.assign(target, { [K.field]: 2 });',
      ],
      [
        'Object.assign before the target is exported',
        'const target = { [K.field]: 2 }; Object.assign(target, { FIXED: 1 }); export default target;',
      ],
      [
        'consecutive Object.assign calls',
        'const target = {}; Object.assign(target, { [K.field]: 2 }); Object.assign(target, { FIXED: 1 }); export default target;',
      ],
      [
        'Object.assign with nested spreads',
        'export default Object.assign({...{ FIXED: 1 }}, {...{ [K.field]: 2 }});',
      ],
      [
        'Object.assign sibling sources',
        'export default Object["assign"]({}, { FIXED: 1 }, { [K.field]: 2 });',
      ],
      [
        'a spread from Object.assign',
        'export default { ...Object.assign({}, { FIXED: 1 }), [K.field]: 2 };',
      ],
      [
        'an exported frozen spread',
        'export const frozen = Object.freeze({ FIXED: 1 }); export default { ...frozen, [K.field]: 2 };',
      ],
      [
        'a leading spread of an adjacent exported literal',
        'export const source = { FIXED: 1 }; export default { ...source, [K.field]: 2 };',
      ],
      [
        'sibling spreads',
        'export default { ...{ FIXED: 1 }, ...{ ...{ [K.field]: 2 } } };',
      ],
      [
        'const spreads',
        'const fixed = { FIXED: 1 }; const alias = fixed; const fields = { [K.field]: 2 }; export default { ...alias, ...fields };',
      ],
    ])('avoids a local collision through %s', async (kind, code) => {
      const root = await project();
      const input = join(root, 'index.js');
      await writeFile(
        input,
        `import * as K from '~keywords';\n${code.replaceAll('FIXED', local).replace('export default', 'export const result =')}`,
      );
      const bundle = await rollup({
        input,
        plugins: [rollupKeywords(root, { isDev: false, secret })],
      });
      try {
        const { exports } = await execute(bundle);
        const result = exports.result as Record<string, unknown>;
        const object =
          kind === 'nested object'
            ? (result.inner as Record<string, unknown>)
            : result;
        expect(Object.keys(object)).toHaveLength(2);
        expect(object[local]).toBe(1);
      } finally {
        await bundle.close();
      }
    });

    it.each(['0', '1n', '[0]', '[true]', '[null]', '[Symbol.iterator]'])(
      'preserves unrelated %s keys during Object.assign',
      async (key) => {
        const root = await project();
        const input = join(root, 'entry.js');
        const extra = `{${key}:true}`;
        const generated = '{[K.field]:1}';
        const fixed = '{FIXED:2}';
        for (const args of [
          [extra, generated, fixed],
          [generated, extra, fixed],
          [fixed, generated, extra],
          ['{}', generated, `{FIXED:2,${key}:true}`],
          ['{}', `{${key}:true,FIXED:2}`, generated],
        ]) {
          const build = async (module: string, name: string) => {
            await writeFile(
              input,
              `import * as K from '${module}'; export const token=K.field; export const result=Object.assign(${args.join(',').replace('FIXED', name)});`,
            );
            return rollup({
              input,
              plugins: [rollupKeywords(root, { secret, isDev: false })],
            });
          };
          await expect(build('~keywords/public', publicToken)).rejects.toThrow(
            collision,
          );
          const bundle = await build('~keywords', local);
          try {
            const { exports } = await execute(bundle);
            const result = exports.result as object;
            const token = exports.token as string;
            expect(token).not.toBe(local);
            expect(Reflect.ownKeys(result)).toHaveLength(3);
            expect(Object.getOwnPropertyDescriptor(result, token)).toEqual({
              value: 1,
              enumerable: true,
              configurable: true,
              writable: true,
            });
            expect(Reflect.get(result, local)).toBe(2);
            const unrelated = Reflect.ownKeys(result).find(
              (name) => name !== token && name !== local,
            );
            expect.assert(unrelated !== undefined);
            expect(Reflect.get(result, unrelated)).toBe(true);
          } finally {
            await bundle.close();
          }
        }
      },
    );

    it.each([
      "import * as P from '~keywords/public';const alias=P.field; const v=alias;export {v};",
      "export {field as v} from '~keywords/public';",
      "import * as P from '~keywords/public';export const v=P.field;",
    ])('checks forwarded public keywords in Rolldown (%s)', async (source) => {
      const root = await project();
      const input = join(root, 'entry.js');
      await writeFile(join(root, 'helper.js'), source);
      await writeFile(
        input,
        `import {v} from './helper.js'; export const result={ [v]: 1, ${publicToken}: 2 };`,
      );
      const bundle = await rolldown({
        input,
        plugins: [rolldownKeywords({ secret, isDev: false })],
      });
      try {
        await expect(bundle.generate({})).rejects.toThrow(collision);
      } finally {
        await bundle.close();
      }
    });
    it('keeps explicit exports ahead of cyclic star re-exports', async () => {
      const root = await project();
      const input = join(root, 'entry.js');
      await writeFile(
        join(root, 'a.js'),
        "export { field } from '~keywords/public';export * from './b.js';",
      );
      await writeFile(
        join(root, 'b.js'),
        "export * from './a.js';export const field='explicit';",
      );
      await writeFile(
        input,
        `import {field} from './b.js';export const result={ [field]: 1, ${publicToken}: 2 };`,
      );
      const bundle = await rollup({
        input,
        onwarn(warning, warn) {
          if (warning.code !== 'CIRCULAR_DEPENDENCY') warn(warning);
        },
        plugins: [rollupKeywords(root, { secret, isDev: false })],
      });
      try {
        expect((await execute(bundle)).exports.result).toEqual({
          explicit: 1,
          [publicToken]: 2,
        });
      } finally {
        await bundle.close();
      }
    });
    it.each([
      [
        "export {field as v} from '~keywords';",
        "export {v as token} from './helper.js';",
      ],
      [
        "import * as K from '~keywords'; const field=K.field; export default field;",
        "import v from './helper.js'; const x=v; export {x as token};",
      ],
    ])(
      'tracks keyword identities through warm caches for %s',
      async (helper, bridge) => {
        const root = await project();
        const input = join(root, 'entry.js');
        await writeFile(join(root, 'helper.js'), helper);
        await writeFile(join(root, 'bridge.js'), bridge);
        await writeFile(
          input,
          `import {token as name} from './bridge.js'; export const result={ [name]: 1, ${local}: 2 };`,
        );
        let cache: RollupBuild['cache'];
        for (let i = 0; i < 2; i++) {
          const bundle = await rollup({
            input,
            cache,
            plugins: [rollupKeywords(root, { secret, isDev: false })],
          });
          try {
            cache = bundle.cache;
            const { exports } = await execute(bundle);
            expect(Object.values(exports.result as object)).toEqual([1, 2]);
          } finally {
            await bundle.close();
          }
        }
      },
    );

    it('tracks the object at each copy without adding properties to earlier snapshots', async () => {
      const root = await project();
      const input = join(root, 'index.js');
      const counter = createCounter(secret);
      const afterKey = counter('after');
      const beforeKey = counter('before');
      await writeFile(
        input,
        `
      import * as K from '~keywords';
      const target = {};
      const before = { ...target, [K.before]: 2 };
      Object.assign(target, { ${beforeKey}: 1 });
      export const after = { ...target, [K.after]: 3 };
      export { before };
    `,
      );
      const bundle = await rollup({
        input,
        plugins: [rollupKeywords(root, { isDev: false, secret })],
      });
      try {
        const { exports } = await execute(bundle);
        expect(exports.before).toEqual({ [beforeKey]: 2 });
        expect(exports.after).toEqual({ [beforeKey]: 1, [afterKey]: 3 });
      } finally {
        await bundle.close();
      }
    });

    it('does not infer copies through a locally defined Object.assign', async () => {
      const root = await project();
      const input = join(root, 'index.js');
      await writeFile(
        input,
        `
      import * as K from '~keywords';
      const Object = { assign(target) { return target; } };
      export const result = Object.assign({ [K.field]: 2 }, { ${local}: 1 });
    `,
      );
      const bundle = await rollup({
        input,
        plugins: [rollupKeywords(root, { isDev: false, secret })],
      });
      try {
        expect((await execute(bundle)).exports.result).toEqual({ [local]: 2 });
      } finally {
        await bundle.close();
      }
    });

    it('reports a public collision through a static spread before writing a Rolldown bundle', async () => {
      const root = await project();
      const entry = join(root, 'index.js');
      const output = join(root, 'bundle.js');
      await writeFile(
        entry,
        `import * as PK from '~keywords/public';\nexport default { ...{ ${JSON.stringify(publicToken)}: 1 }, [PK.field]: 2 };`,
      );
      const bundle = await rolldown({
        input: entry,
        plugins: [rolldownKeywords({ isDev: false, secret })],
      });
      try {
        await expect(bundle.write({ file: output })).rejects.toThrow(collision);
        await expect(stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await bundle.close();
      }
    });

    it.each([false, true])(
      'checks class properties while separating static and instance members (same namespace: %s)',
      async (same) => {
        const root = await project();
        const input = join(root, 'class.js');
        await writeFile(
          input,
          `import * as PK from '~keywords/public';
      export class Fixture {
        ${same ? 'static ' : ''}${publicToken} = 'fixed';
        static [PK.field]() { return 'keyword'; }
      }`,
        );
        const building = rollup({
          input,
          plugins: [rollupKeywords(root, { secret, isDev: false })],
        });
        if (same) {
          await expect(building).rejects.toThrow(collision);
          return;
        }
        const bundle = await building;
        try {
          const { exports } = await execute(bundle);
          const fixture = exports.Fixture as {
            new (): Record<string, string>;
            [key: string]: unknown;
          };
          expect(new fixture()[publicToken]).toBe('fixed');
          expect(typeof fixture[publicToken]).toBe('function');
        } finally {
          await bundle.close();
        }
      },
    );

    it('avoids fixed keys in static spreads in Rolldown', async () => {
      const root = await project();
      const input = join(root, 'entry.js');
      await writeFile(
        input,
        `import * as K from '~keywords'; export const result = { ...{ ${local}: 1 }, [K.field]: 2 };`,
      );
      const bundle = await rolldown({
        input,
        plugins: [rolldownKeywords({ isDev: false, secret })],
      });
      try {
        const { output } = await bundle.generate({ format: 'cjs' });
        const exports: { result?: Record<string, number> } = {};
        new Function('exports', output[0].code)(exports);
        expect(exports.result?.[local]).toBe(1);
        expect(Object.values(exports.result ?? {})).toEqual([1, 2]);
      } finally {
        await bundle.close();
      }
    });

    it('keeps sibling, nested and escaped spread properties separate', async () => {
      const root = await project();
      const input = join(root, 'entry.js');
      const unreachable = join(root, 'unreachable.js');
      await writeFile(
        unreachable,
        `import * as K from '~keywords'; export default { ${local}: 1, [K.field]: 2 };`,
      );
      await writeFile(
        input,
        `import * as K from '~keywords';
      const source = { ${local}: 1 };
      delete source.${local};
      const separate = { ${local}: 3 };
      const accessor = {
        get first() { delete this.${local}; return 1; },
        ${local}: 11,
      };
      export const result = [
        { ${local}: 4, child: { [K.field]: 5 } },
        { ...{ child: { ${local}: 6 } }, [K.field]: 7 },
        { ...source, [K.field]: 8 },
        separate,
        { ${local}: 9, child: { [K.field]: 10 } },
        { ...accessor, [K.field]: 12 },
      ];`,
      );
      const bundle = await rollup({
        input,
        plugins: [rollupKeywords(root, { isDev: false, secret })],
      });
      try {
        expect((await execute(bundle)).exports.result).toEqual([
          { [local]: 4, child: { [local]: 5 } },
          { child: { [local]: 6 }, [local]: 7 },
          { [local]: 8 },
          { [local]: 3 },
          { [local]: 9, child: { [local]: 10 } },
          { first: 1, [local]: 12 },
        ]);
      } finally {
        await bundle.close();
      }
    });

    it('skips a local candidate occupied by either spelling', async () => {
      const root = await project();
      const input = join(root, 'entry.js');
      const plugin = () => rollupKeywords(root, { isDev: true, secret });
      const source = "import * as K from '~keywords';";
      await writeFile(
        input,
        `${source} export const result = { ${local}: 1, [K.field]: 2 };`,
      );
      const bundle = await rollup({ input, plugins: [plugin()] });
      try {
        const result = (await execute(bundle)).exports.result as Record<
          string,
          number
        >;
        expect(result[local]).toBe(1);
        expect(result[`${local}.field`]).toBeUndefined();
        expect(Object.values(result)).toEqual([1, 2]);
      } finally {
        await bundle.close();
      }
      await writeFile(
        input,
        `${source} export const result = { "${local}.field": 1, [K.field]: 2 };`,
      );
      const occupied = await rollup({ input, plugins: [plugin()] });
      try {
        const { exports } = await execute(occupied);
        const result = exports.result as Record<string, number>;
        expect(result[`${local}.field`]).toBe(1);
        expect(Object.values(result)).toEqual([1, 2]);
        expect(
          Object.keys(result).every((key) => key.endsWith('.field')),
        ).toBeTruthy();
      } finally {
        await occupied.close();
      }
    });

    it.each([false, true])(
      'recovers from a fixed public collision in Vite SSR (isDev: %s)',
      async (isDev) => {
        const root = await project();
        const input = join(root, 'entry.ts');
        const source = "import * as PK from '~keywords/public';";
        const token = `${publicToken}.field`;
        await writeFile(
          input,
          [
            source,
            '',
            'interface Shape {',
            '  value: string;',
            '}',
            '',
            `export const result = { "${token}": 1, [PK.field]: 2 };`,
          ].join('\n'),
        );
        const plugin = () => viteKeywords({ isDev, secret });
        const server = await createServer({
          root,
          configFile: false,
          logLevel: 'silent',
          server: { middlewareMode: true, watch: null, ws: false },
          optimizeDeps: { noDiscovery: true },
          plugins: [plugin()],
        });
        try {
          await expect(server.ssrLoadModule('/entry.ts')).rejects.toThrow(
            collision,
          );
          await expect(server.transformRequest('/entry.ts')).rejects.toThrow(
            'entry.ts:7:23',
          );
          await expect(
            viteBuild({
              root,
              configFile: false,
              logLevel: 'silent',
              plugins: [plugin()],
              build: { write: false, rollupOptions: { input } },
            }),
          ).rejects.toThrow('entry.ts:7:23');
          await writeFile(
            input,
            `${source} export const result = { untouched: 1, [PK.field]: 2 };`,
          );
          const { pluginContainer, moduleGraph } = server.environments.ssr;
          await pluginContainer.watchChange(input, { event: 'update' });
          moduleGraph.invalidateAll();
          const updated = await server.ssrLoadModule('/entry.ts');
          expect(updated.result).toEqual({ untouched: 1, [token]: 2 });
        } finally {
          await server.close();
        }
      },
    );

    it('checks unchanged source after a cached Rollup build changes the seed', async () => {
      const root = await project();
      const input = join(root, 'entry.js');
      const otherSecret = ['other', 'different'].find(
        (seed) => createCounter(seed)('field') !== local,
      )!;
      const plugin = (seed: string) =>
        rollupKeywords(root, { isDev: false, secret: seed });
      await writeFile(
        input,
        `import * as K from '~keywords'; export const result = { ${local}: 1, [K.field]: 2 };`,
      );
      const initial = await rollup({ input, plugins: [plugin(otherSecret)] });
      try {
        const warm = await rollup({
          input,
          cache: initial.cache,
          plugins: [plugin(secret)],
        });
        const cold = await rollup({ input, plugins: [plugin(secret)] });
        try {
          expect(await execute(warm)).toEqual(await execute(cold));
          const { exports } = await execute(warm);
          const result = exports.result as Record<string, number>;
          expect(result[local]).toBe(1);
          expect(Object.values(result)).toEqual([1, 2]);
        } finally {
          await Promise.all([warm.close(), cold.close()]);
        }
      } finally {
        await initial.close();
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
