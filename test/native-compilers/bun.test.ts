/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { createHasher } from '../../dist/api.js';

const directories: string[] = [];

const bundle = (root: string) => join(root, 'dist/entry.js');

const map = (root: string) => join(root, 'keywords.json');

const declarations = (root: string) =>
  join(root, 'node_modules/~keywords/index.d.ts');

const project = async (source: string) => {
  const root = await mkdtemp(join(tmpdir(), 'keywords-bun-'));
  directories.push(root);
  const entry = join(root, 'entry.js');
  await writeFile(entry, source);
  return {
    root,
    entrypoints: [entry],
    outdir: join(root, 'dist'),
    throw: false,
  };
};

const runBuilds = async (
  builds: Awaited<ReturnType<typeof project>>[],
  external?: string[],
  exportMap: boolean | string = true,
  slowFiles?: string[],
): Promise<({ success: boolean } | { error: string })[]> => {
  const entry = new URL('../../dist/bun.js', import.meta.url).href;
  const script = `
    import keywords from ${JSON.stringify(entry)};
    const { builds, external, exportMap, slowFiles } = JSON.parse(await Bun.stdin.text());
    const plugin = keywords({ isDev: false, secret: 'fixture', exportMap });
    const workspaceResolver = {
      name: 'workspace-resolver',
      setup(build) {
        build.onResolve({ filter: /^~keywords-internal\\// }, ({ path }) => ({ path, external: true }));
      },
    };
    const results = await Promise.all(builds.map(async ({ outdir, ...config }, index) => {
      try {
        const delay = {
          name: 'change-load-order',
          setup(build) {
            const slow = slowFiles?.[index];
            if (slow) build.onLoad({ filter: /[\\/]((left|right).js)$/ }, async ({ path, defer }) => {
              if (slow.startsWith('defer:') && path.endsWith(slow.slice(6))) await defer();
              else if (path.endsWith(slow)) await Bun.sleep(30);
            });
          },
        };
        const buffered = Boolean(slowFiles?.[index]);
        const { success, outputs } = await Bun.build({
          ...config,
          external,
          ...(buffered ? {} : { outdir }),
          plugins: buffered ? [delay, workspaceResolver, plugin] : [plugin, workspaceResolver],
        });
        if (success && buffered) {
          for (const output of outputs) await Bun.write(outdir + '/' + output.path, output);
        }
        return { success };
      } catch (error) {
        if (error instanceof AggregateError && error.errors.length)
          return { error: error.errors.map((item) => item.message ?? String(item)).join('\\n') };
        return { error: error instanceof Error ? error.message : String(error) };
      }
    }));
    console.log(JSON.stringify(results));
  `;
  return JSON.parse(
    execFileSync('bun', ['--eval', script], {
      encoding: 'utf8',
      input: JSON.stringify({ builds, external, exportMap, slowFiles }),
      timeout: 30_000,
    }),
  );
};

describe('native-compilers/bun', () => {
  afterEach(async () => {
    await Promise.all(
      directories
        .splice(0)
        .map((root) => rm(root, { recursive: true, force: true })),
    );
  });

  it('compiles typed aliases and nested keywordified packages directly to native AOT', async () => {
    const { root } = await project('');
    const plugin = new URL('../../dist/bun.js', import.meta.url).href;
    const secret = 'SecretCanary824';
    const privateNames = [
      'LocalCanary824',
      'PublicCanary824',
      'TypeCanary824',
      'InlineCanary824',
      'NestedCanary824',
      secret,
      '~keywords',
      'unplugin-keywords',
    ];
    await writeFile(
      join(root, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { paths: { '@app/*': ['./*'] } } }),
    );
    await writeFile(
      join(root, 'unreachable.ts'),
      "import * as K from '~keywords';console.log(K[unknown])",
    );
    const facade = join(root, 'node_modules', 'facade');
    const leaf = join(facade, 'node_modules', 'leaf');
    await mkdir(leaf, { recursive: true });
    for (const [dir, name] of [
      [facade, 'facade'],
      [leaf, 'leaf'],
    ] as const) {
      await writeFile(
        join(dir, 'package.json'),
        JSON.stringify({
          name,
          version: '1.0.0',
          type: 'module',
          keywordified: true,
          exports: { types: './index.d.ts', default: './index.js' },
          ...(name === 'facade' ? { dependencies: { leaf: '1.0.0' } } : {}),
        }),
      );
    }
    await writeFile(
      join(facade, 'index.js'),
      "import * as K from '~keywords';import {pair} from 'leaf';export const data=[K.LocalCanary824,...pair];",
    );
    await writeFile(
      join(facade, 'index.d.ts'),
      "import * as K from '~keywords';import {pair} from 'leaf';export declare const data: [typeof K.LocalCanary824,...typeof pair];",
    );
    await writeFile(
      join(leaf, 'index.js'),
      "import * as K from '~keywords';export const pair=[K.NestedCanary824,K.LocalCanary824];",
    );
    await writeFile(
      join(leaf, 'index.d.ts'),
      "import * as K from '~keywords';export declare const pair: [typeof K.NestedCanary824,typeof K.LocalCanary824];",
    );
    await writeFile(
      join(root, 'nested.ts'),
      `
      import * as K from '~keywords';
      import * as PK from '~keywords/public';
      export interface Shape { [K.LocalCanary824]: 1; [PK.PublicCanary824]: 2 }
      export type Value = Shape[typeof K.LocalCanary824];
      export type Mapped = { [P in typeof K.TypeCanary824]: Value };
      export namespace Outer {export namespace Inner {
        export type Key = typeof K.LocalCanary824;
        export const k = K.LocalCanary824;
      }}

      export function probe(): Shape {return {[K.LocalCanary824]:1,[PK.PublicCanary824]:2}}
    `,
    );
    await writeFile(
      join(root, 'entry.ts'),
      `
      import {probe,Outer} from '@app/nested';
      import {data} from 'facade';
      import type * as K from '~keywords';
      import {RawCanary824 as raw} from '~keywords/raw';
      export type Inline = typeof import('~keywords').InlineCanary824;
      export type Union = typeof K['TypeCanary824'|'LocalCanary824'];
      export type Indexed = typeof import('~keywords/public')['PublicCanary824'];
      export type Conditional<T> = T extends Union ? Record<T,Inline> : never;
      export interface Keyed { [K.InlineCanary824]: 1 }
      export const value=probe();
      function identity(a:typeof K.LocalCanary824):typeof K.LocalCanary824 { return a }
      const cross:typeof K.LocalCanary824=identity(Outer.Inner.k);
      console.log(JSON.stringify([value,cross,raw,data]));
    `,
    );
    for (const functionSource of [true, false]) {
      const executable = join(root, functionSource ? 'app' : 'trimmed');
      const script = `
        import keywords from ${JSON.stringify(plugin)};
        await Bun.build({entrypoints:['./entry.ts'],plugins:[keywords({secret:${JSON.stringify(secret)},isDev:false,exportMap:true})],target:'bun',compile:{aot:true,functionSource:${functionSource},outfile:${JSON.stringify(executable)}}});
      `;
      execFileSync('bun', ['--eval', script], { cwd: root });
      const expected = JSON.parse(await readFile(map(root), 'utf8'));
      const local = expected.local.LocalCanary824;
      const shared = expected.public.PublicCanary824;
      const nested = expected.local.NestedCanary824;
      for (const key of [local, nested, shared])
        expect(key).toEqual(expect.any(String));
      expect(new Set([local, nested, shared]).size).toBe(3);
      expect(Object.keys(expected.local).sort()).toEqual([
        'LocalCanary824',
        'NestedCanary824',
      ]);
      expect(
        JSON.parse(execFileSync(executable, { encoding: 'utf8' })),
      ).toEqual([
        { [local]: 1, [shared]: 2 },
        local,
        'RawCanary824',
        [local, nested, local],
      ]);
      const bytes = await readFile(executable);
      expect(bytes.includes('RawCanary824')).toBe(true);
      for (const name of privateNames)
        for (const encoding of ['utf8', 'utf16le'] as const)
          expect(bytes.includes(name, 0, encoding), name).toBe(false);
    }
  });

  it.each([
    {
      source:
        "import type * as K from '~keywords';const bad:typeof K.field='wrong';console.log(bad)",
      diagnostic: 'TS2322',
    },
    {
      source:
        "import * as K from '~keywords';const bad:typeof K.field=K.other;console.log(bad)",
      diagnostic: 'TS2322',
    },
    {
      source:
        "import * as K from '~keywords';const bad:{[K.field]:number}={[K.other]:1};console.log(bad)",
      diagnostic: 'TS2353',
    },
    {
      source:
        "import type {Field} from './types';const bad:Field='wrong';console.log(bad)",
      diagnostic: 'TS2322',
      typeModule:
        "import type * as K from '~keywords';export type Field=typeof K.field;",
    },
  ])(
    'keeps the AOT checker active for $source',
    async ({ source, diagnostic, typeModule }) => {
      const { root } = await project('');
      await writeFile(join(root, 'entry.ts'), source);
      if (typeModule) {
        await writeFile(join(root, 'types.ts'), typeModule);
        execFileSync(
          process.execPath,
          [fileURLToPath(new URL('../../bin/cli.js', import.meta.url))],
          { cwd: root },
        );
      }
      const plugin = new URL('../../dist/bun.js', import.meta.url).href;
      const script = `
      import keywords from ${JSON.stringify(plugin)};
      const result=await Bun.build({entrypoints:['./entry.ts'],plugins:[keywords({secret:'fixture',isDev:false})],target:'bun',compile:{aot:true,outfile:'app'},throw:false});
      console.log(JSON.stringify({success:result.success,logs:result.logs.map(log=>log.message)}));
    `;
      const result = JSON.parse(
        execFileSync('bun', ['--eval', script], {
          cwd: root,
          encoding: 'utf8',
        }),
      );
      expect(result.success).toBe(false);
      expect(result.logs.join(' ')).toContain(diagnostic);
    },
  );

  it('rejects Bun dts before writing a mismatched declaration', async () => {
    const { root } = await project(
      "import * as K from '~keywords';console.log(K.field)",
    );
    const plugin = new URL('../../dist/bun.js', import.meta.url).href;
    const script = `
      import keywords from ${JSON.stringify(plugin)};
      try{
        await Bun.build({entrypoints:['./entry.js'],outdir:'dist',dts:true,plugins:[keywords({secret:'fixture',isDev:false})]});
      }catch(error){console.log(error.message)}
    `;
    expect(
      execFileSync('bun', ['--eval', script], { cwd: root, encoding: 'utf8' }),
    ).toContain('Bun dts');
    await expect(readFile(bundle(root))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('lets Bun load binary files without reading them as source text', async () => {
    const config = await project(`
    import * as K from '~keywords';
    import sprite from './sprite.bin' with { type: 'file' };
    export const result = [K.field, sprite];
  `);
    const binary = join(config.root, 'sprite.bin');
    await writeFile(binary, new Uint8Array([0xff, 0x00, 0x84, 0x12]));
    const plugin = new URL('../../dist/bun.js', import.meta.url).href;
    const script = `
    import keywords from ${JSON.stringify(plugin)};
    const config = JSON.parse(await Bun.stdin.text());
    const originalFile = Bun.file;
    Bun.file = (file, ...args) => {
      if (typeof file === 'string' && file.endsWith('.bin'))
        throw new Error('Binary input was opened by the keyword source adapter');
      return originalFile(file, ...args);
    };
    const result = await Bun.build({ ...config, plugins: [keywords({ isDev: false, secret: 'fixture' })] });
    if (!result.success) throw new AggregateError(result.logs, 'Binary fixture failed to build');
    console.log(JSON.stringify(result.outputs.map(({ kind }) => kind)));
  `;
    const outputs = JSON.parse(
      execFileSync('bun', ['--eval', script], {
        encoding: 'utf8',
        input: JSON.stringify(config),
        timeout: 30_000,
      }),
    );
    expect(outputs).toContain('asset');
  });

  it('writes declarations and maps to the root of each successful build', async () => {
    const names = ['firstProjectField', 'secondProjectField'];
    const options = await Promise.all(
      names.map((name) =>
        project(
          `import * as K from '~keywords'; export const value = K.${name};`,
        ),
      ),
    );
    const results = await runBuilds(options);
    expect(results).toEqual([{ success: true }, { success: true }]);
    for (const [index, { root }] of options.entries()) {
      expect(await readFile(bundle(root), 'utf8')).not.toMatch(
        /ProjectField|~keywords/,
      );
      expect(
        Object.keys(JSON.parse(await readFile(map(root), 'utf8')).local),
      ).toEqual([names[index]]);
      const types = await readFile(declarations(root), 'utf8');
      expect(types).toContain(names[index]);
      expect(types).not.toContain(names[1 - index]);
    }
  });

  it('does not write declarations or a map when the build fails', async () => {
    const options = await project(
      "import * as K from '~keywords'; import './missing.js'; export const value = K.internalField;",
    );
    expect(await runBuilds([options])).toEqual([{ success: false }]);
    await expect(readFile(declarations(options.root))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(readFile(map(options.root))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('produces byte-identical keyword bundles when deferred loads arrive in a different order', async () => {
    const source =
      "export { left } from './left.js'; export { right } from './right.js';";
    const first = await project(source);
    const second = { ...first, outdir: join(first.root, 'dist-rebuild') };
    await writeFile(
      join(first.root, 'left.js'),
      "import * as K from '~keywords'; export const left = K.leftField;",
    );
    await writeFile(
      join(first.root, 'right.js'),
      "import * as K from '~keywords'; export const right = K.rightField;",
    );
    expect(await runBuilds([first], undefined, true, ['left.js'])).toEqual([
      { success: true },
    ]);
    const firstMap = await readFile(map(first.root), 'utf8');
    expect(await runBuilds([second], undefined, true, ['right.js'])).toEqual([
      { success: true },
    ]);
    expect(await readFile(bundle(first.root), 'utf8')).toBe(
      await readFile(join(second.outdir, 'entry.js'), 'utf8'),
    );
    expect(await readFile(map(first.root), 'utf8')).toBe(firstMap);
    const tooLate = {
      ...first,
      throw: true,
      outdir: join(first.root, 'dist-late'),
    };
    expect(
      await runBuilds([tooLate], undefined, true, ['defer:right.js']),
    ).toEqual([
      {
        error: expect.stringContaining(
          'discovered after the build had finalized',
        ),
      },
    ]);
    await expect(
      readFile(join(tooLate.outdir, 'entry.js')),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('reports the same Bun collision when unrelated sources load in reverse order', async () => {
    const token = createHasher('fixture')('wire');
    const options = await project(
      [
        "import * as PK from '~keywords/public';",
        "export { left } from './left.js'; export { right } from './right.js';",
        `export const invalid = { ${token}: 1, [PK.wire]: 2 };`,
      ].join('\n'),
    );
    await writeFile(join(options.root, 'left.js'), 'export const left = 1;');
    await writeFile(join(options.root, 'right.js'), 'export const right = 1;');
    const build = { ...options, throw: true };
    const first = await runBuilds([build], undefined, true, ['left.js']);
    expect(first).toEqual([{ error: expect.stringContaining('[COLLISION]') }]);
    expect(await runBuilds([build], undefined, true, ['right.js'])).toEqual(
      first,
    );
    await expect(readFile(bundle(options.root))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(readFile(map(options.root))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it.for([false, true])(
    'Bun agrees before and after repeated builds across a fixed collision (isDev: %s)',
    async (isDev) => {
      const token = createHasher('fixture')('wire') + (isDev ? '' : '.wire');
      const source =
        "import * as K from '~keywords'; export const token = K.field;";
      const invalid = `import * as PK from '~keywords/public';\nexport const result = { ...{ ${JSON.stringify(token)}: 1 }, [PK.wire]: 2 };`;
      const build = await project(source);
      const entry = new URL('../../dist/bun.js', import.meta.url).href;
      const script = `
    import keywords from ${JSON.stringify(entry)};
    const { root, entrypoints, source, invalid, isDev } = JSON.parse(await Bun.stdin.text());
    const plugin = keywords({ isDev, secret: 'fixture' });
    async function build(plugin, source) {
      await Bun.write(entrypoints[0], source);
      try {
        const result = await Bun.build({ root, entrypoints, plugins: [plugin] });
        return await result.outputs[0].text();
      } catch (error) {
        return String(error.errors?.[0] ?? error).match(/\\[COLLISION\\][^\\n]*/)?.[0] ?? String(error);
      }
    }
    const first = await build(plugin, source);
    const warm = await build(plugin, invalid);
    const cold = await build(keywords({ isDev, secret: 'fixture' }), invalid);
    const recovered = await build(plugin, source);
    console.log(JSON.stringify({ first, warm, cold, recovered }));
  `;
      const { first, warm, cold, recovered } = JSON.parse(
        execFileSync('bun', ['--eval', script], {
          encoding: 'utf8',
          input: JSON.stringify({ ...build, source, invalid, isDev }),
          timeout: 30_000,
        }),
      );
      expect(first).toMatch(/export/);
      expect(warm).toMatch(/\[COLLISION\].*one object/);
      expect(cold).toBe(warm);
      expect(recovered).toBe(first);
    },
  );

  it('rejects an external keyword binding before publishing the bundle', async () => {
    const options = await project(
      "import * as K from '~keywords'; export const value = K.internalField;",
    );
    expect(
      await runBuilds([options], ['~keywords-internal/_/internalField']),
    ).toEqual([
      { error: expect.stringContaining('Keyword imports must be bundled') },
    ]);
    await expect(readFile(bundle(options.root))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(readFile(map(options.root))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it.each(['memory', 'disk', 'disk configured by a later plugin'])(
    'rejects a keyword import intercepted by an earlier resolver for %s output',
    async (outputMode) => {
      const options = await project(
        "import * as K from '~keywords'; export const value = K.internalField;",
      );
      const entry = new URL('../../dist/bun.js', import.meta.url).href;
      const script = `
      import keywords from ${JSON.stringify(entry)};
      const { outdir, ...config } = ${JSON.stringify(options)};
      const earlierResolver = {
        name: 'external-resolver',
        setup(build) {
          build.onResolve({ filter: /.*/ }, ({ path }) => {
            if (path.charCodeAt(0) === 0) return { path, external: true };
          });
        },
      };
      const configureOutput = {
        name: 'configure-disk-output',
        setup(build) { build.config.outdir = outdir; },
      };
      try {
        const result = await Bun.build({
          ...config,
          ...(${outputMode === 'disk'} ? { outdir } : {}),
          plugins: [
            earlierResolver,
            keywords({ isDev: false, secret: 'fixture', exportMap: true }),
            ...(${outputMode === 'disk configured by a later plugin'} ? [configureOutput] : []),
          ],
        });
        console.log(JSON.stringify({ success: result.success, messages: result.logs.map(log => log.message) }));
      } catch (error) {
        console.log(JSON.stringify({ success: false, messages: [error.message] }));
      }
    `;
      const result = JSON.parse(
        execFileSync('bun', ['--eval', script], {
          encoding: 'utf8',
          timeout: 30_000,
        }),
      );
      expect(result).toEqual({
        success: false,
        messages: [
          expect.stringContaining(
            outputMode === 'memory'
              ? 'An unresolved keyword import'
              : 'Place the keyword plugin first',
          ),
        ],
      });
      for (const file of [
        bundle(options.root),
        declarations(options.root),
        map(options.root),
      ]) {
        await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
      }
    },
  );

  it('rejects a private map inside the configured output directory', async () => {
    const options = await project(
      "export { privateField as token } from '~keywords';",
    );
    const privateMap = join(options.outdir, 'keywords.json');
    expect(await runBuilds([options], undefined, privateMap)).toEqual([
      {
        error: expect.stringContaining(
          'Place the private keyword map outside the bundle outputs.',
        ),
      },
    ]);
    await expect(readFile(privateMap)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(readFile(bundle(options.root))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
