/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { build as viteBuild } from 'vite';
import { describe, expect, it, vi } from 'vitest';

import adapters from '../../src/index.js';
import { DeclarationInventory } from '../../src/internal/declaration-inventory.js';
import { emptyKeywords } from '../../src/internal/model.js';
import viteKeywords from '../../src/vite.js';
import { project } from './fixtures/project.js';

describe('internal/plugin', () => {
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
});
