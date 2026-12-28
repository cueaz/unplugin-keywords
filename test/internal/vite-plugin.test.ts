/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createHash } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import {
  createBuilder,
  createServer,
  resolveConfig,
  build as viteBuild,
} from 'vite';
import { describe, expect, it } from 'vitest';

import { createHasher } from '../../src/internal/hash.js';
import viteKeywords from '../../src/vite.js';
import { project } from './fixtures/project.js';

describe('internal/vite-plugin', () => {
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
      await readFile(join(root, 'node_modules/~keywords/public.d.ts'), 'utf8'),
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
        await writeFile(entry, `export { ${key} as value } from '~keywords';`);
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
          JSON.parse(await readFile(join(root, 'keywords.json'), 'utf8')).local,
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
      expect(client?.code).toMatch(/import \{ 'some-key' as authoredAlias \}/);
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
    if (!bundle || !('output' in bundle) || bundle.output[0]?.type !== 'chunk')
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
