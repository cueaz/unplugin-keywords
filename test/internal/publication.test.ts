/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, type TestContext } from 'vitest';

async function workspace({ onTestFinished }: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'kw-publication-'));
  const destination = join(root, 'node_modules', '~keywords');
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  async function publish(key: string, fault?: string) {
    const child = spawn(
      process.execPath,
      [
        resolve('test/internal/fixtures/publisher.ts'),
        root,
        key,
        ...(fault ? [fault] : []),
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], timeout: 15000 },
    );
    let error = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      error += chunk;
    });
    const [code, signal] = await once(child, 'close');
    expect([code, signal], error).toEqual(
      fault ? [null, 'SIGKILL'] : [0, null],
    );
  }
  async function read(wait = 0) {
    const record = JSON.parse(
      await readFile(join(destination, 'package.json'), 'utf8'),
    );
    const paths = [
      record.keywordWorkspace,
      ...['.', './public', './raw'].map((name) => record.exports[name].types),
    ];
    if (wait) await delay(wait);
    const keys = await Promise.all(
      paths.map(async (path) => {
        const text = await readFile(join(destination, path), 'utf8');
        return text.match(/"([A-Z]+)"/)?.[1];
      }),
    );
    expect(keys[0]).toBeDefined();
    expect(new Set(keys).size).toBe(1);
    return keys[0];
  }
  async function checkStore() {
    expect(
      (await readdir(destination)).filter((name) =>
        name.startsWith('.keywords-'),
      ),
    ).toEqual([]);
    expect(await readdir(join(destination, '.snapshots'))).toHaveLength(13);
  }
  return { publish, read, checkStore };
}

describe('package publication across processes', () => {
  it('recovers from termination during staging and on both sides of the commit', async (ctx) => {
    const { publish, read, checkStore } = await workspace(ctx);
    await publish('FIRST');
    await publish('CURRENT');
    for (const fault of [
      'output',
      '0.next',
      'index.d.ts',
      '.workspace.keywords.jsonl',
      '.previous',
      'package.json',
    ]) {
      await publish('INTERRUPTED', fault);
      expect(await read()).toBe(
        fault === 'package.json' ? 'INTERRUPTED' : 'CURRENT',
      );
    }
    await publish('RECOVERED');
    expect(await read()).toBe('RECOVERED');
    await checkStore();
  }, 30000);
  it('serializes competing writers while a reader opens all four published paths', async (ctx) => {
    const { publish, read, checkStore } = await workspace(ctx);
    await publish('FIRST');
    const writers = Promise.allSettled(
      ['SECOND', 'THIRD', 'FOURTH'].map((key) => publish(key)),
    );
    let finished = false;
    void writers.then(() => {
      finished = true;
    });
    try {
      do {
        await read(30);
      } while (!finished);
    } finally {
      await writers;
    }
    for (const result of await writers)
      if (result.status === 'rejected') throw result.reason;
    await checkStore();
  }, 30000);
});
