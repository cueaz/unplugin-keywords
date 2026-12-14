/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRunner, runCli } from '../../src/internal/cli.js';
import { readKeywordSource } from '../../src/internal/extract-files.js';

describe('internal/cli', () => {
  it('reads a BOM-prefixed response file with a path containing spaces', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(path.join(tmpdir(), 'keyword-cli-response-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const args = path.join(root, 'arguments.txt');
    const declaration = path.join(root, 'published types.d.ts');
    await Promise.all([
      writeFile(args, `\uFEFF--check\r\n${declaration}\r\n`),
      writeFile(declaration, 'export const checked: 1;\n'),
    ]);
    await expect(runCli([`@${args}`])).resolves.toBeUndefined();
    await expect(runCli(['@'])).rejects.toMatchObject({
      code: 'INVALID_OPTIONS',
    });
  });

  it('reports the source path for unsupported files passed to the extractor', async () => {
    const file = path.resolve('asset.svg');
    await expect(readKeywordSource(file)).rejects.toMatchObject({
      code: 'INVALID_MODULE',
      location: { file },
    });
  });
  it('uses nested ignore scopes with root exclusions and local exceptions', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(path.join(tmpdir(), 'keyword-cli-ignore-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, 'nested', 'discarded'), { recursive: true });
    await Promise.all(
      Object.entries({
        'package.json': '\uFEFF{"name":"fixture"}',
        '.gitignore': 'ignored.ts\nnested/discarded/\n',
        'kept.ts': "import * as K from '~keywords'; K.root;",
        'nested/.gitignore': '/local.ts\n!ignored.ts\n!discarded/inside.ts\n',
        'nested/ignored.ts':
          "import * as K from '~keywords'; K.localException;",
        'nested/local.ts': "import * as K from '~keywords'; K.localIgnored;",
        'nested/discarded/inside.ts':
          "import * as K from '~keywords'; K.parentIgnored;",
        'ignored.ts': "import * as K from '~keywords'; K.rootIgnored;",
      }).map(([file, source]) => writeFile(path.join(root, file), source)),
    );
    expect(
      (await createRunner({ root, silent: true }).collect()).local,
    ).toEqual(new Set(['root', 'localException']));
  });

  it('refreshes a custom output in the source tree without reading its own declarations', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(path.join(tmpdir(), 'keywords-cli-output-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const output = path.join(root, 'types');
    const source = path.join(root, 'index.ts');
    await mkdir(output);
    await writeFile(path.join(root, 'package.json'), '{"name":"fixture"}');
    await writeFile(
      path.join(output, 'authored.d.ts'),
      "import * as K from '~keywords'; export type Value = typeof K.authored;",
    );
    await writeFile(source, "import * as K from '~keywords'; K.previous;");
    const runner = createRunner({
      root: path.relative(process.cwd(), root),
      outDir: 'types',
      silent: true,
    });
    await runner.run();
    await writeFile(source, "import * as K from '~keywords'; K.current;");
    expect((await runner.collect()).local).toEqual(
      new Set(['authored', 'current']),
    );
    await runner.run();
    const declarations = await readFile(
      path.join(output, 'index.d.ts'),
      'utf8',
    );
    expect(declarations).toContain('current');
    expect(declarations).toContain('authored');
    expect(declarations).not.toContain('previous');
  });

  it('collects linked and transitive keywordified distributions', async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'keywords-cli-'));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const root = path.join(directory, 'app');
    const dependency = path.join(directory, 'library');
    const modules = path.join(root, 'node_modules');
    const ordinary = path.join(modules, 'ordinary');
    const transitive = path.join(ordinary, 'node_modules', 'transitive');
    await Promise.all([
      mkdir(transitive, { recursive: true }),
      mkdir(path.join(dependency, 'dist'), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(
        path.join(root, 'package.json'),
        JSON.stringify({
          name: 'app',
          dependencies: { keywordified: '1.0.0', ordinary: '1.0.0' },
        }),
      ),
      writeFile(path.join(root, '.gitignore'), 'ignored.ts\n'),
      writeFile(
        path.join(root, 'ignored.ts'),
        "import * as K from '~keywords'; export const ignored = K.ignoredField;",
      ),
      writeFile(
        path.join(root, 'index.ts'),
        "import * as K from '~keywords'; export const value = K.appField;",
      ),
      writeFile(
        path.join(dependency, 'package.json'),
        JSON.stringify({
          name: 'keywordified',
          keywordified: true,
          exports: { types: './dist/index.d.ts' },
        }),
      ),
      writeFile(path.join(dependency, '.gitignore'), 'dist/\n'),
      writeFile(
        path.join(dependency, 'dist/index.d.ts'),
        "import * as K from '~keywords'; export interface Shape { [K.libraryField]: string; }",
      ),
      writeFile(
        path.join(ordinary, 'package.json'),
        '{"name":"ordinary","dependencies":{"transitive":"1.0.0"}}',
      ),
      writeFile(
        path.join(ordinary, 'index.js'),
        "import * as K from '~keywords'; export const ignored = K.ordinaryField;",
      ),
      writeFile(
        path.join(transitive, 'package.json'),
        '{"name":"transitive","keywordified":true,"types":"index.d.ts"}',
      ),
      writeFile(
        path.join(transitive, 'index.d.ts'),
        "import * as K from '~keywords'; export type Value = typeof K.transitiveField;",
      ),
      symlink(dependency, path.join(modules, 'keywordified'), 'junction'),
    ]);

    const { collect, run } = createRunner({ root, silent: true });
    expect((await collect()).local).toStrictEqual(
      new Set(['appField', 'libraryField', 'transitiveField']),
    );
    await run();
    const types = await readFile(
      path.join(modules, '~keywords/index.d.ts'),
      'utf8',
    );
    expect(types).toContain('libraryField');
    expect(types).toContain('transitiveField');
    expect(types).not.toMatch(/ignoredField|ordinaryField/);
  });
});
