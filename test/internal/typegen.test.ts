/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { writeEditorDeclarations } from '../../src/internal/bazel/editor.js';
import { DeclarationInventory } from '../../src/internal/declaration-inventory.js';
import { publishDeclarations } from '../../src/internal/declaration-publication.js';
import * as generatedFiles from '../../src/internal/generated-files.js';
import { mergeManifest } from '../../src/internal/keyword-manifest.js';
import {
  emptyKeywords,
  KeywordInventory,
  type KeywordSnapshot,
  namespaces,
} from '../../src/internal/model.js';
import {
  generateTypeDeclaration,
  writeDeclarations,
  writeGraphDeclarations,
  writeWorkspaceDeclarations,
} from '../../src/internal/typegen.js';

describe('internal/typegen', () => {
  it('matches all build exports and literal types for direct and aliased editor keys', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'keyword-equivalence-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const keys = emptyKeywords();
    for (const ns of namespaces) {
      for (const name of [
        'www',
        'HTML',
        'class',
        'default',
        'arguments',
        'eval',
        'await',
        'enum',
        'true',
        'constructor',
        '__proto__',
        'then',
        'type',
        'namespace',
        '한글',
        '🪐',
        'x-y',
        '_$class',
        '_$x$002dy',
        '',
        'a"\nb',
      ])
        keys[ns].add(name);
    }
    await writeEditorDeclarations(join(root, 'editor'), keys);
    await writeDeclarations(join(root, 'build'), keys);
    const assertions = [
      'type Equal<A,B> = [A,B] extends [B,A] ? true : false;',
      'type Check<T extends true> = T;',
    ];
    for (const [name, specifier] of [
      ['index', '~keywords'],
      ['public', '~keywords/public'],
      ['raw', '~keywords/raw'],
    ] as const) {
      assertions.push(
        `type Editor_${name} = typeof import("${specifier}");`,
        `type Build_${name} = typeof import("./build/${name}.js");`,
        `type Keys_${name} = Check<Equal<keyof Editor_${name}, keyof Build_${name}>>;`,
        `type Values_${name} = Check<Equal<Editor_${name}, Build_${name}>>;`,
      );
    }
    await writeFile(join(root, 'app.ts'), assertions.join('\n'));
    await writeFile(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        extends: './editor/paths.json',
        compilerOptions: {
          module: 'esnext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          types: [],
        },
        files: ['app.ts'],
      }),
    );
    const compiler = fileURLToPath(
      new URL('bin/tsc', import.meta.resolve('typescript/package.json')),
    );
    const result = spawnSync(process.execPath, [compiler, '--project', root], {
      encoding: 'utf8',
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it('only publishes changes to the union of module keys and isolates namespaces', async () => {
    const publish = vi.fn(async (_dir: string, _keys: KeywordSnapshot) => {});
    const inventory = new DeclarationInventory(() => '.', publish);
    const keys = emptyKeywords();
    keys.local.add('same');
    for (let i = 0; i < 1000; i++) inventory.update(String(i), keys);
    await inventory.flush();
    keys.local.clear();
    keys.raw.add('same');
    inventory.update('0', keys);
    await inventory.flush();
    expect(publish.mock.lastCall?.[1]).toEqual({
      local: ['same'],
      public: [],
      raw: ['same'],
    });
    inventory.replace(
      new Map([
        ['0', keys],
        ['1', { ...emptyKeywords(), local: new Set(['same']) }],
      ]),
    );
    inventory.update('0', keys);
    await inventory.flush();
    expect(publish).toHaveBeenCalledTimes(2);
    inventory.update('1');
    await inventory.flush();
    expect(publish.mock.lastCall?.[1]).toEqual({
      local: [],
      public: [],
      raw: ['same'],
    });
  });

  it('retains the active and two preceding generations across fresh publishers and no-op retries', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'keyword-retention-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));

    async function save(name: string) {
      const keys = emptyKeywords();
      keys.local.add(name);
      await writeWorkspaceDeclarations(root, keys);
      const pkg = JSON.parse(
        await readFile(join(root, 'package.json'), 'utf8'),
      );
      return {
        local: join(root, pkg.exports['.'].types),
        manifest: join(root, pkg.keywordWorkspace),
      };
    }

    const first = await save('first');
    const second = await save('second');
    await save('second');
    expect(await readFile(first.local, 'utf8')).toContain('first');
    await writeFile(first.manifest, 'authored');
    await save('third');
    expect(await readFile(first.local, 'utf8')).toContain('first');
    await save('fourth');
    await expect(readFile(first.local)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await readFile(first.manifest, 'utf8')).toBe('authored');
    expect(await save('second')).toEqual(second);
    await save('fifth');
    expect(await readFile(second.local, 'utf8')).toContain('second');
    for (let i = 0; i < 10; i++) await save(`next${i}`);
    expect(await readdir(join(root, '.snapshots'))).toHaveLength(9);
  });

  it('reclaims orphaned snapshots on a no-op restart without adopting unrelated files', async ({
    onTestFinished,
  }) => {
    const dir = await mkdtemp(join(tmpdir(), 'kw-orphans-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const keys = emptyKeywords();
    keys.local.add('live');
    await writeWorkspaceDeclarations(dir, keys);
    const store = join(dir, '.snapshots');

    async function seed(text: string, ext: string) {
      const name = createHash('sha256').update(text).digest('hex') + ext;
      await writeFile(join(store, name), text);
      return name;
    }

    const orphan = await seed(
      generateTypeDeclaration(new Set(['retired'])),
      '.d.ts',
    );
    const manifest = await seed('["local","retired"]\n', '.jsonl');
    const foreign = await seed('export const unrelated = 1;', '.d.ts');
    const stage = join(dir, '.keywords-stage-abcdef');
    await mkdir(stage);
    await writeFile(join(stage, '0.next'), 'not a transaction');
    await writeWorkspaceDeclarations(dir, keys);
    const remaining = await readdir(store);
    expect(remaining).not.toContain(orphan);
    expect(remaining).not.toContain(manifest);
    expect(remaining).toContain(foreign);
    expect(await readFile(join(stage, '0.next'), 'utf8')).toBe(
      'not a transaction',
    );
  });

  it('never follows a substituted file or removes a hard link during retirement', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'keyword-links-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const keys = emptyKeywords();
    keys.local.add('old');
    await writeWorkspaceDeclarations(root, keys);
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    const file = join(root, pkg.exports['.'].types);
    const manifest = join(root, pkg.keywordWorkspace);
    const original = join(root, 'original');
    await rename(file, original);
    await symlink(original, file, 'file');
    await link(manifest, join(root, 'linked'));
    keys.local.add('newKey');
    await writeWorkspaceDeclarations(root, keys);
    keys.local.add('third');
    await writeWorkspaceDeclarations(root, keys);
    keys.local.add('fourth');
    await writeWorkspaceDeclarations(root, keys);
    expect(await readlink(file)).toBe(original);
    expect(await readFile(manifest, 'utf8')).toContain('old');
  });

  it('keeps the editor config stable across saves and protects local edits', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'keywords-ide-config-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const keys = emptyKeywords();
    const config = join(root, 'paths.json');
    await writeEditorDeclarations(root, keys);
    const before = await stat(config, { bigint: true });
    keys.public.add('wire');
    await writeEditorDeclarations(root, keys);
    const after = await stat(config, { bigint: true });
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeNs).toBe(before.mtimeNs);
    await writeFile(config, '{}');
    keys.local.add('later');
    await expect(writeEditorDeclarations(root, keys)).rejects.toThrow(
      /ownership/,
    );
    expect(await readFile(config, 'utf8')).toBe('{}');
    expect(await readFile(join(root, 'index.d.ts'), 'utf8')).not.toContain(
      'later',
    );
  });

  it('bounds editor output, preserves Unicode and refuses changes to owned files', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'keywords-ide-owner-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const keys = emptyKeywords();
    for (const value of ['HTML', '한글', '🌐', 'www']) {
      keys.local.add(value);
      await writeEditorDeclarations(root, keys);
    }
    expect((await readdir(root)).sort()).toEqual([
      '.declarations.sha256',
      'index.d.ts',
      'paths.json',
      'public.d.ts',
      'raw.d.ts',
    ]);
    const output = await readFile(join(root, 'index.d.ts'), 'utf8');
    expect(output).toContain('export declare const HTML:');
    expect(output).toContain('export declare const 한글:');
    expect(output).toContain('as "🌐"');
    await writeFile(join(root, 'public.d.ts'), 'user data');
    keys.local.add('later');
    await expect(writeEditorDeclarations(root, keys)).rejects.toThrow(
      /ownership/,
    );
    expect(await readFile(join(root, 'public.d.ts'), 'utf8')).toBe('user data');
    expect(await readFile(join(root, 'index.d.ts'), 'utf8')).not.toContain(
      'later',
    );
  });

  it.for(['package.json', 'index.d.ts', 'public.d.ts', 'raw.d.ts'])(
    'protects unrelated %s before staging',
    async (name, { onTestFinished }) => {
      const dir = await mkdtemp(join(tmpdir(), 'keywords-owner-'));
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      await writeFile(join(dir, name), '{"name":"authored"}');
      await expect(
        writeWorkspaceDeclarations(dir, emptyKeywords()),
      ).rejects.toThrow(/ownership|unrelated/i);
      expect(await readFile(join(dir, name), 'utf8')).toBe(
        '{"name":"authored"}',
      );
      expect(await readdir(dir)).toEqual([name]);
    },
  );

  it('never repairs a changed immutable declaration in place', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'keyword-changed-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await writeWorkspaceDeclarations(root, emptyKeywords());
    const file = join(
      root,
      JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).exports[
        '.'
      ].types,
    );
    await writeFile(file, 'unrelated');
    await expect(
      writeWorkspaceDeclarations(root, emptyKeywords()),
    ).rejects.toThrow(/Immutable/);
    expect(await readFile(file, 'utf8')).toBe('unrelated');
  });

  it.for(['output', 'store', 'entry'])(
    'rejects a symlink at the %s boundary',
    async (which, { onTestFinished }) => {
      const root = await mkdtemp(join(tmpdir(), 'keyword-symlink-'));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      const target = join(root, 'target');
      const output = join(root, 'output');
      await mkdir(target);
      if (which === 'output') await symlink(target, output, 'junction');
      else {
        await mkdir(output);
        if (which === 'store')
          await symlink(target, join(output, '.snapshots'), 'junction');
        else
          await symlink(join(target, 'authored'), join(output, 'index.d.ts'));
      }
      await expect(
        writeWorkspaceDeclarations(output, emptyKeywords()),
      ).rejects.toMatchObject({ code: 'IO_ERROR' });
      expect(await readdir(target)).toEqual([]);
    },
  );

  it('reconciles an empty cold graph without removing the CLI contribution', async ({
    onTestFinished,
  }) => {
    const dir = await mkdtemp(join(tmpdir(), 'keywords-empty-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const keys = emptyKeywords();
    keys.local.add('workspace');
    await writeWorkspaceDeclarations(dir, keys);
    const first = new DeclarationInventory(() => dir);
    const graph = emptyKeywords();
    graph.local.add('retired');
    first.update('entry.js', graph);
    await first.flush();
    expect(await readFile(join(dir, 'index.d.ts'), 'utf8')).toContain(
      'retired',
    );
    await new DeclarationInventory(() => dir).flush();
    const text = await readFile(join(dir, 'index.d.ts'), 'utf8');
    expect(text).not.toContain('retired');
    expect(text).toContain('workspace');
  });

  it('keeps the last publication when its workspace is missing until the CLI refreshes it', async ({
    onTestFinished,
  }) => {
    const dir = await mkdtemp(join(tmpdir(), 'keywords-missing-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const keys = emptyKeywords();
    keys.local.add('workspace');
    await writeWorkspaceDeclarations(dir, keys);
    const record = join(dir, 'package.json');
    const before = await readFile(record, 'utf8');
    await rm(join(dir, JSON.parse(before).keywordWorkspace));
    await expect(
      writeGraphDeclarations(dir, emptyKeywords()),
    ).rejects.toMatchObject({
      code: 'INVALID_MANIFEST',
    });
    expect(await readFile(record, 'utf8')).toBe(before);
    expect(await readFile(join(dir, 'index.d.ts'), 'utf8')).toContain(
      'workspace',
    );
    await writeWorkspaceDeclarations(dir, keys);
    await writeGraphDeclarations(dir, emptyKeywords());
    expect(await readFile(join(dir, 'index.d.ts'), 'utf8')).toContain(
      'workspace',
    );
  });

  it('rejects a changed committed manifest even when its JSONL is valid', async ({
    onTestFinished,
  }) => {
    const dir = await mkdtemp(join(tmpdir(), 'keywords-digest-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await writeWorkspaceDeclarations(dir, emptyKeywords());
    const path = JSON.parse(
      await readFile(join(dir, 'package.json'), 'utf8'),
    ).keywordWorkspace;
    await writeFile(join(dir, path), '["local","unexpected"]');
    await expect(writeGraphDeclarations(dir, emptyKeywords())).rejects.toThrow(
      /ownership/,
    );
    expect(await readFile(join(dir, 'index.d.ts'), 'utf8')).not.toContain(
      'unexpected',
    );
  });

  it('times out without removing an active publisher', async ({
    onTestFinished,
  }) => {
    const dir = await mkdtemp(join(tmpdir(), 'keywords-deadline-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await publishDeclarations(dir, async () => {
      await expect(
        publishDeclarations(dir, async () => {}, 25),
      ).rejects.toThrow(/Timed out/);
      expect(await readdir(join(dir, '.keywords-publication'))).toHaveLength(1);
    });
    await publishDeclarations(dir, async () => {});
  });

  it('reads a BOM-prefixed inventory with CRLF lines', async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), 'keyword-workspace-bom-'));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const file = join(directory, 'inventory.keywords.jsonl');
    await writeFile(file, '\uFEFF["local","workspaceField"]\r\n');
    const inventory = new KeywordInventory();
    await mergeManifest(file, inventory);
    expect(inventory.keywords.local.has('workspaceField')).toBe(true);
  });

  it('ignores uncommitted inventories even when their contents and digest are valid', async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), 'keyword-uncommitted-'));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const store = join(directory, '.snapshots');
    await mkdir(store);
    const contents = '["local","uncommitted"]\n';
    const digest = createHash('sha256').update(contents).digest('hex');
    await writeFile(join(store, `${digest}.jsonl`), contents);
    const keys = emptyKeywords();
    keys.local.add('active');
    await writeGraphDeclarations(directory, keys);
    const output = await readFile(join(directory, 'index.d.ts'), 'utf8');
    expect(output).toContain('active');
    expect(output).not.toContain('uncommitted');
    expect(
      JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
        .keywordWorkspace,
    ).toBeNull();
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
    'rejects a manifest with %s',
    async ([kind, corrupt], { onTestFinished }) => {
      const directory = await mkdtemp(
        join(tmpdir(), 'keyword-workspace-snapshot-'),
      );
      onTestFinished(() => rm(directory, { recursive: true, force: true }));
      const manifest = join(directory, 'inventory.keywords.jsonl');
      await writeFile(manifest, corrupt);
      await expect(
        mergeManifest(manifest, new KeywordInventory()),
      ).rejects.toMatchObject({
        code:
          kind === 'invalid UTF-8' ? 'INVALID_ENCODING' : 'INVALID_MANIFEST',
      });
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
      .spyOn(generatedFiles, 'writeTextSet')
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

    const committedInventory = async (): Promise<string> =>
      JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
        .keywordWorkspace;

    for (const file of ['index.d.ts', 'raw.d.ts', await committedInventory()])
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
      await committedInventory(),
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
        'declare const _$SET_USER: "\\u0000K.SET_USER";',
      );
      expect(output).toContain('declare const _$abc: "\\u0000K.abc";');
      expect(output).toContain('_$SET_USER as "SET_USER",');
      expect(output).toContain('_$abc as "abc",');
    });

    it('generates definitions for public identifiers', () => {
      const keywords = new Set(['abc', 'SET_USER']);
      const output = generateTypeDeclaration(keywords, 'public');

      expect(output).toContain(
        'declare const _$SET_USER: "\\u0000PK.SET_USER";',
      );
      expect(output).toContain('declare const _$abc: "\\u0000PK.abc";');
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
        'declare const _$kebab$002dcase: "\\u0000K.kebab-case";',
      );
      expect(output).toContain(
        'declare const _$$0040special: "\\u0000K.@special";',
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
