/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { rolldown } from 'rolldown';
import { type RollupBuild, rollup } from 'rollup';
import { createServer, build as viteBuild } from 'vite';
import { describe, expect, it } from 'vitest';

import { createCounter, createHasher } from '../../src/internal/hash.js';
import rolldownKeywords from '../../src/rolldown.js';
import viteKeywords from '../../src/vite.js';
import { project } from './fixtures/project.js';
import { execute, rollupKeywords } from './fixtures/rollup.js';

describe('internal/object-properties', () => {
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
    ['method', 'export default { [K.field]() {}, get FIXED() { return 1; } };'],
    ['nested object', 'export default { inner: { FIXED: 1, [K.field]: 2 } };'],
    ['inline spread', 'export default { ...{ FIXED: 1 }, [K.field]: 2 };'],
    [
      'getter spread',
      'export default { ...{ get FIXED() { return 1; } }, [K.field]: 2 };',
    ],
    [
      'getter adjacent to a fixed key',
      'export default { ...{ get FIXED() { return 1; }, [K.field]: 2 } };',
    ],
    ['keyword in spread', 'export default { FIXED: 1, ...{ [K.field]: 2 } };'],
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
