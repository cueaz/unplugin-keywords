/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'tsdown';
import { describe, expect, it } from 'vitest';
import { runCli, writeTypesFromFiles } from '../../src/api.js';
import { assertKeyword } from '../../src/internal/model.js';
import {
  extractSourceKeywords,
  transformCode,
  transformDevelopmentCode,
} from '../../src/internal/transform.js';

const compiler = fileURLToPath(
  new URL('bin/tsc', import.meta.resolve('typescript/package.json')),
);

const json = (file: string, value: unknown) =>
  writeFile(file, JSON.stringify(value));

describe('declaration emit and bundling', () => {
  it('typechecks retained default, named, and namespace imports after both transforms', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'keyword-retained-types-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await json(join(root, 'package.json'), { type: 'module' });
    await writeFile(
      join(root, 'types.d.ts'),
      "declare const value: 'default'; export default value; export declare const named: 'named';\n",
    );
    const inputs = [
      "import value, { named } from '~keywords'; export type { value, named };",
      "import value, * as K from '~keywords'; export type { value, K };",
    ];
    const files: string[] = [];
    for (const [index, source] of inputs.entries()) {
      for (const [mode, transform] of [
        ['build', transformCode],
        ['dev', transformDevelopmentCode],
      ] as const) {
        const transformed = transform(source, 'entry.ts');
        expect.assert(transformed);
        const file = `${mode}-${index}.ts`;
        files.push(file);
        await writeFile(
          join(root, file),
          transformed.code.replaceAll('~keywords', './types.js'),
        );
      }
    }
    execFileSync(
      process.execPath,
      [compiler, '--module', 'NodeNext', '--strict', '--noEmit', ...files],
      { cwd: root, encoding: 'utf8' },
    );
  });

  it('resolves indexed keyword type queries and literal unions', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'keyword-indexed-types-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const file = join(root, 'index.ts');
    await json(join(root, 'package.json'), { type: 'module' });
    await writeFile(
      file,
      [
        "import type * as RK from '~keywords/raw';",
        "export type Inline = (typeof import('~keywords'))['dash-key'];",
        "export type InlineUnion = (typeof import('~keywords/public'))['token-a' | 'token-b'];",
        "export type NamespaceUnion = (typeof RK)['raw-a' | 'raw-b'];",
        "export const checked: NamespaceUnion = 'raw-b';",
      ].join('\n'),
    );
    await writeTypesFromFiles([file], join(root, 'node_modules/~keywords'));
    execFileSync(
      process.execPath,
      [compiler, '--module', 'NodeNext', '--strict', '--noEmit', 'index.ts'],
      { cwd: root, encoding: 'utf8' },
    );
  });

  it.for([
    { module: 'NodeNext', resolution: 'NodeNext' },
    { module: 'ESNext', resolution: 'Bundler' },
  ])(
    'resolves unusual raw export names with $resolution',
    async ({ module, resolution }, { onTestFinished }) => {
      const root = await mkdtemp(
        join(tmpdir(), 'keyword-literal-declarations-'),
      );
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      const file = join(root, 'index.ts');
      const names = [
        '',
        '"quoted"',
        'line\nfeed',
        '\u2028',
        '💡',
        '__proto__',
        '$0061',
      ];
      const values = names.map((_, index) => `key${index}`);
      const literals = names.map((name) => JSON.stringify(name));
      await json(join(root, 'package.json'), { type: 'module' });
      await writeFile(
        file,
        [
          `import { ${literals.map((name, i) => `${name} as ${values[i]}`).join(', ')} } from '~keywords/raw';`,
          `export const checked: [${literals.join(', ')}] = [${values.join(', ')}];`,
        ].join('\n'),
      );
      await writeTypesFromFiles([file], join(root, 'node_modules/~keywords'));
      const result = spawnSync(
        process.execPath,
        [
          compiler,
          '--module',
          module,
          '--moduleResolution',
          resolution,
          '--strict',
          '--noEmit',
          'index.ts',
        ],
        { cwd: root, encoding: 'utf8' },
      );
      expect(result.stderr + result.stdout).toBe('');
      expect(result.status).toBe(0);
    },
  );

  it.each([
    '\0K.',
    '\0PK.',
    '\0unplugin-keywords/local/',
    '\0unplugin-keywords/public/',
  ])(
    'rejects embedded declaration markers %j in keywords and published types',
    async (marker) => {
      const value = `prefix-${marker}field`;
      expect(() => assertKeyword(value)).toThrow('reserved internal marker');
      const escaped = JSON.stringify(value).slice(1, -1);
      for (const quote of ['"', '`']) {
        await expect(
          extractSourceKeywords(
            `export type Text = ${quote}${escaped}${quote};`,
            'index.d.ts',
            true,
          ),
        ).rejects.toThrow('producer placeholder');
      }
    },
  );

  it('allows ordinary keys and unrelated NUL-prefixed literals', async () => {
    for (const key of [
      'K.HTML',
      'PK.HTML',
      '\0K',
      '\0PKX.',
      '\0RK.HTML',
      '\\0K.HTML',
    ]) {
      assertKeyword(key);
      await extractSourceKeywords(
        `export type Text = ${JSON.stringify(key)};`,
        'index.d.ts',
        true,
      );
    }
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
        'export const explicit: { readonly [K.field]: 1 } = { [K.field]: 1 };',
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
      const emitArgs = [
        compiler,
        '--declaration',
        '--emitDeclarationOnly',
        '--outDir',
        'emit',
      ];
      const emit = (...flags: string[]) => {
        execFileSync(process.execPath, [...emitArgs, ...flags], {
          cwd: producer,
        });
        return join(producer, 'emit/index.d.ts');
      };
      await expect(runCli(['--check', emit()])).rejects.toThrow(
        'producer placeholder',
      );
      const isolated = ['--isolatedDeclarations', '--noCheck'];
      const invalid = spawnSync(process.execPath, [...emitArgs, ...isolated], {
        cwd: producer,
        encoding: 'utf8',
      });
      expect(invalid.status).not.toBe(0);
      expect(invalid.stdout).toContain('TS9038');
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
      const isolatedOutput = emit(...isolated);
      expect(await readFile(isolatedOutput, 'utf8')).toContain(
        'readonly [K.field]: 1',
      );
      await runCli(['--check', isolatedOutput]);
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
          "import { annotated, explicit } from 'library';",
          'const value: number = annotated[K.field];',
          'const literal: 1 = explicit[K.field];',
          'void value;',
          'void literal;',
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
