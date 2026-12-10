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
import { build } from 'tsdown';
import { describe, expect, it } from 'vitest';
import { runCli, writeTypesFromFiles } from '../../src/api.js';
import { producerMarker } from '../../src/internal/model.js';
import { extractSourceKeywords } from '../../src/internal/transform.js';

const compiler = fileURLToPath(
  new URL('bin/tsc', import.meta.resolve('typescript/package.json')),
);

const json = (file: string, value: unknown) =>
  writeFile(file, JSON.stringify(value));

describe('declaration emit and bundling', () => {
  it('rejects producer markers embedded in emitted literal and template types', async () => {
    const marker = JSON.stringify(producerMarker).slice(1, -1);
    await expect(
      extractSourceKeywords(
        `export type Text = "prefix-${marker}local/field";`,
        'index.d.ts',
        true,
      ),
    ).rejects.toThrow('producer placeholder');
    await expect(
      extractSourceKeywords(
        `export type Text = \`prefix-${marker}local/field\`;`,
        'index.d.ts',
        true,
      ),
    ).rejects.toThrow('producer placeholder');
  });

  it('preserves symbolic library types through declaration bundling and consumption', async () => {
    const root = await mkdtemp(
      join(tmpdir(), 'unplugin-keywords declarations '),
    );
    try {
      const producer = join(root, 'producer');
      const consumer = join(root, 'consumer');
      const installed = join(consumer, 'node_modules/library');
      await mkdir(producer);
      await mkdir(installed, { recursive: true });
      await json(join(producer, 'package.json'), {
        name: 'library',
        type: 'module',
      });
      const input = join(producer, 'index.ts');
      const annotated = [
        "import * as K from '~keywords';",
        'export interface Box { [K.field]: number }',
        'export const annotated: Box = { [K.field]: 42 };',
      ].join('\n');
      await writeFile(
        input,
        `${annotated}\nexport const inferred = { [K.field]: 42 };`,
      );
      await writeTypesFromFiles([input], join(producer, 'types'));
      const config = {
        compilerOptions: {
          module: 'nodenext',
          strict: true,
          skipLibCheck: false,
          types: [],
          paths: { '~keywords': ['./types/index.d.ts'] },
        },
        files: ['index.ts'],
      };
      await json(join(producer, 'tsconfig.json'), config);
      const emit = () => {
        execFileSync(
          process.execPath,
          [
            compiler,
            '--declaration',
            '--emitDeclarationOnly',
            '--outDir',
            'emit',
          ],
          { cwd: producer },
        );
        return join(producer, 'emit/index.d.ts');
      };
      await expect(runCli(['--check', emit()])).rejects.toThrow(
        'producer placeholder',
      );
      const virtualImports = [/^~keywords(?:\/|$)/];
      const bundle = () =>
        build({
          config: false,
          cwd: producer,
          entry: ['index.ts'],
          deps: {
            neverBundle: virtualImports,
            dts: { neverBundle: virtualImports },
          },
          fixedExtension: false,
          dts: true,
          logLevel: 'silent',
        });
      await bundle();

      const bundled = join(producer, 'dist/index.d.ts');
      expect(await readFile(bundled, 'utf8')).toMatch(/\[K\.field\]: number/);
      await expect(runCli(['--check', bundled])).rejects.toThrow(
        'producer placeholder',
      );

      await writeFile(input, annotated);
      await runCli(['--check', emit()]);
      await bundle();
      await runCli(['--check', bundled]);
      await writeFile(
        join(installed, 'index.d.ts'),
        await readFile(bundled, 'utf8'),
      );
      await json(join(installed, 'package.json'), {
        type: 'module',
        exports: { types: './index.d.ts' },
      });

      await json(join(consumer, 'package.json'), { type: 'module' });
      await mkdir(join(consumer, 'types'));
      await json(join(consumer, 'tsconfig.json'), config);
      await writeFile(
        join(consumer, 'index.ts'),
        [
          "import * as K from '~keywords';",
          "import { annotated } from 'library';",
          'const value: number = annotated[K.field];',
          'void value;',
        ].join('\n'),
      );
      await writeFile(
        join(consumer, 'types/index.d.ts'),
        'export declare const field: "consumer-field";',
      );
      execFileSync(
        process.execPath,
        [compiler, '--noEmit', '--pretty', 'false'],
        {
          cwd: consumer,
        },
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
