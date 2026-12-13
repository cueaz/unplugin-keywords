/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DeclarationInventory } from '../../src/internal/declaration-inventory.js';
import * as io from '../../src/internal/io.js';
import { emptyKeywords, KeywordInventory } from '../../src/internal/model.js';
import {
  generateTypeDeclaration,
  writeDeclarations,
  writeGraphDeclarations,
  writeWorkspaceDeclarations,
} from '../../src/internal/typegen.js';

describe('internal/typegen', () => {
  it('keeps declarations collected from a BOM-prefixed workspace inventory', async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), 'keyword-workspace-bom-'));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    await writeFile(
      join(directory, '.workspace.keywords.jsonl'),
      '\uFEFF["local","workspaceField"]\r\n',
    );
    await writeGraphDeclarations(directory, emptyKeywords());
    expect(await readFile(join(directory, 'index.d.ts'), 'utf8')).toContain(
      'workspaceField',
    );
  });
  it.for([
    ['invalid JSON', Buffer.from('["local","stale"]\ninvalid\n')],
    [
      'invalid UTF-8',
      Buffer.concat([
        Buffer.from(`["local","stale"]\n${' '.repeat(64 * 1024)}`),
        Buffer.from([0xc3]),
      ]),
    ],
  ] as const)(
    'recovers graph declarations from a snapshot with %s',
    async ([, corrupt], { onTestFinished }) => {
      const directory = await mkdtemp(
        join(tmpdir(), 'keyword-workspace-snapshot-'),
      );
      onTestFinished(() => rm(directory, { recursive: true, force: true }));
      const manifest = join(directory, '.workspace.keywords.jsonl');
      await writeFile(manifest, corrupt);
      const keys = emptyKeywords();
      keys.local.add('active');
      await writeGraphDeclarations(directory, keys);
      const output = await readFile(join(directory, 'index.d.ts'), 'utf8');
      expect(output).toContain('active');
      expect(output).not.toContain('stale');
      expect(await readFile(manifest)).toEqual(corrupt);
    },
  );
  it('waits for a failed declaration publication before publishing the next snapshot', async ({
    onTestFinished,
  }) => {
    const firstWrite = Promise.withResolvers<void>();
    const releaseWrite = Promise.withResolvers<void>();
    const output = new Map<string, string>();
    const refusal = new Error('Cannot write the first snapshot');
    const directory = await mkdtemp(join(tmpdir(), 'keyword-publish-order-'));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const local = join(directory, 'index.d.ts');
    const publicTypes = join(directory, 'public.d.ts');
    const writer = vi
      .spyOn(io, 'writeTextSet')
      .mockImplementation(async (directory, files) => {
        for (const [name, input] of files) {
          const text = typeof input === 'string' ? input : [...input].join('');
          if (name === 'public.d.ts' && text.includes('previous')) {
            firstWrite.resolve();
            await releaseWrite.promise;
            throw refusal;
          }
          output.set(join(directory, name), text);
        }
      });
    onTestFinished(() => writer.mockRestore());

    const inventory = new DeclarationInventory(() => directory);
    const update = (key: string) => {
      const keywords = emptyKeywords();
      keywords.local.add(key);
      keywords.public.add(key);
      inventory.update('entry.ts', keywords);
    };
    update('previous');
    const failed = inventory.flush().catch((error: unknown) => error);
    await firstWrite.promise;
    update('current');
    const next = inventory.flush();
    await new Promise((resolve) => setImmediate(resolve));
    releaseWrite.resolve();

    expect(await failed).toMatchObject({ cause: refusal });
    await next;
    expect(output.get(local)).toContain('current');
    expect(output.get(publicTypes)).toContain('current');
    expect(output.get(publicTypes)).not.toContain('previous');
  });

  it('leaves the previous declaration and inventory contents intact when staging fails', async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), 'keyword-publish-'));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const keywords = (name: string) => ({
      local: new Set([name]),
      public: new Set([name]),
      raw: new Set([name]),
    });
    await writeWorkspaceDeclarations(directory, keywords('previous'));
    const blocked = join(directory, 'public.d.ts');
    const previous = join(directory, 'previous-public.d.ts');
    await rename(blocked, previous);
    await mkdir(blocked);
    await expect(
      writeWorkspaceDeclarations(directory, keywords('current')),
    ).rejects.toMatchObject({ code: 'IO_ERROR', location: { file: blocked } });
    for (const file of ['index.d.ts', 'raw.d.ts', '.workspace.keywords.jsonl'])
      expect(await readFile(join(directory, file), 'utf8')).toContain(
        'previous',
      );
    expect(
      (await readdir(directory)).filter((name) =>
        name.startsWith('.keywords-'),
      ),
    ).toEqual([]);
    await rm(blocked, { recursive: true });
    await rename(previous, blocked);
    await writeWorkspaceDeclarations(directory, keywords('current'));
    for (const file of [
      'index.d.ts',
      'public.d.ts',
      'raw.d.ts',
      '.workspace.keywords.jsonl',
    ])
      expect(await readFile(join(directory, file), 'utf8')).toContain(
        'current',
      );
  });

  it('streams declarations for more than one hundred thousand distinct keys', async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), 'keyword-typegen-'));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const inventory = new KeywordInventory();
    for (let index = 0; index <= 100_000; index++)
      inventory.add('local', `field_${index}`);
    await writeDeclarations(directory, inventory.keywords);
    const declaration = await readFile(join(directory, 'index.d.ts'), 'utf8');
    expect(inventory.keywords.local.size).toBe(100_001);
    expect(declaration).toContain('_$field_100000 as "field_100000"');
  });

  describe('generateTypeDeclaration', () => {
    it('generates correct typescript definitions for an empty set', () => {
      const keywords = new Set<string>();
      const output = generateTypeDeclaration(keywords);

      expect(output).toContain('export {');
      expect(output).toContain('};');
    });

    it('generates definitions for valid identifiers', () => {
      const keywords = new Set(['abc', 'SET_USER']);
      const output = generateTypeDeclaration(keywords);

      expect(output).toContain(
        'declare const _$SET_USER: "\\u0000unplugin-keywords/local/SET_USER";',
      );
      expect(output).toContain(
        'declare const _$abc: "\\u0000unplugin-keywords/local/abc";',
      );
      expect(output).toContain('_$SET_USER as "SET_USER",');
      expect(output).toContain('_$abc as "abc",');
    });

    it('generates definitions for public identifiers', () => {
      const keywords = new Set(['abc', 'SET_USER']);
      const output = generateTypeDeclaration(keywords, 'public');

      expect(output).toContain(
        'declare const _$SET_USER: "\\u0000unplugin-keywords/public/SET_USER";',
      );
      expect(output).toContain(
        'declare const _$abc: "\\u0000unplugin-keywords/public/abc";',
      );
      expect(output).toContain('_$SET_USER as "SET_USER",');
      expect(output).toContain('_$abc as "abc",');
    });

    it('generates definitions for raw identifiers', () => {
      const keywords = new Set(['function', 'object']);
      const output = generateTypeDeclaration(keywords, 'raw');

      expect(output).toContain('declare const _$function: "function";');
      expect(output).toContain('declare const _$object: "object";');
      expect(output).toContain('_$function as "function",');
      expect(output).toContain('_$object as "object",');
    });

    it('generates definitions for non-standard identifiers', () => {
      const keywords = new Set(['kebab-case', '@special']);
      const output = generateTypeDeclaration(keywords);

      expect(output).toContain(
        'declare const _$kebab$002dcase: "\\u0000unplugin-keywords/local/kebab-case";',
      );
      expect(output).toContain(
        'declare const _$$0040special: "\\u0000unplugin-keywords/local/@special";',
      );
      expect(output).toContain('_$kebab$002dcase as "kebab-case",');
      expect(output).toContain('_$$0040special as "@special",');
    });

    it('sorts the output predictably', () => {
      const keywords1 = new Set(['c', 'a', 'b']);
      const keywords2 = new Set(['a', 'b', 'c']);

      const output1 = generateTypeDeclaration(keywords1);
      const output2 = generateTypeDeclaration(keywords2);

      expect(output1).toBe(output2);

      const indexOfA = output1.indexOf('_$a as "a"');
      const indexOfB = output1.indexOf('_$b as "b"');
      const indexOfC = output1.indexOf('_$c as "c"');

      expect(indexOfA).toBeLessThan(indexOfB);
      expect(indexOfB).toBeLessThan(indexOfC);
    });
  });
});
