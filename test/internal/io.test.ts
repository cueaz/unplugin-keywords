/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { writeFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  forEachInput,
  readLines,
  readText,
  writeText,
} from '../../src/internal/io.js';

describe('internal/io', () => {
  it('distinguishes non-regular and invalid UTF-8 inputs', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'keyword-inputs-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const input = join(root, 'input.ts');
    await writeFile(input, Buffer.from([0xc3, 0x28]));
    await expect(readText(root)).rejects.toMatchObject({
      code: 'INPUT_LIMIT',
      location: { file: root },
    });
    await expect(readText(input)).rejects.toMatchObject({
      code: 'IO_ERROR',
      location: { file: input },
    });
  });

  it('streams large output through line boundaries without changing its text', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'keyword-streams-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const file = join(root, 'table.jsonl');
    const first = `${'x'.repeat(64 * 1024 - 1)}🧩`;
    await writeText(file, ['\uFEFF', first, '\r\n', '\uFEFFmiddle\n', 'end']);
    const lines = await Array.fromAsync(readLines(file));
    expect(lines).toEqual([first, '\uFEFFmiddle', 'end']);
  });

  it('publishes complete content and removes staging files when writes compete', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'keyword-outputs-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const output = join(root, 'index.d.ts');
    const contents = ['first\n'.repeat(4096), 'second\n'.repeat(4096)];
    await writeText(output, 'previous');
    await Promise.all(contents.map((content) => writeText(output, content)));
    expect(contents).toContain(await readFile(output, 'utf8'));
    expect(await readdir(root)).toEqual(['index.d.ts']);
  });

  it('leaves a destination created during staging intact', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'keyword-outputs-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const output = join(root, 'keywords.json');
    const header = 'generated-map\n';
    function* content() {
      writeFileSync(output, 'external file');
      yield header;
    }
    await expect(
      writeText(output, content(), Buffer.from(header)),
    ).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    expect(await readFile(output, 'utf8')).toBe('external file');
    expect(await readdir(root)).toEqual(['keywords.json']);
  });

  it('stops pulling files and closes the iterator after a failed batch', async () => {
    const visited: string[] = [];
    let closed = false;
    async function* files() {
      try {
        yield 'invalid.ts';
        yield 'unread.ts';
      } finally {
        closed = true;
      }
    }
    await expect(
      forEachInput(
        files(),
        async (file) => {
          visited.push(file);
          throw new Error('Invalid file');
        },
        1,
      ),
    ).rejects.toThrow('Invalid file');
    expect(visited).toEqual(['invalid.ts']);
    expect(closed).toBe(true);
  });
});
