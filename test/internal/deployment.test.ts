/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rolldown } from 'rolldown';
import { rollup } from 'rollup';
import { describe, expect, it } from 'vitest';
import rolldownKeywords from '../../src/rolldown.js';
import rollupKeywords from '../../src/rollup.js';

interface Release {
  encode(value: string): string;
  decode(payload: string): string | undefined;
}

async function build(
  root: string,
  version: 'old' | 'next',
  secret: string,
): Promise<Release> {
  const input = join(root, `${version}.js`);
  const file = join(root, `${version}.mjs`);
  const options = { isDev: false, secret };
  await writeFile(
    input,
    `
 import * as K from '~keywords';
 import * as PK from '~keywords/public';
 export function encode(value) {
   const state = { [K.privateState]: value };
   return JSON.stringify({[PK.field]: state[K.privateState], ${version === 'next' ? '[PK.addedField]: true' : ''}});
 }
 export function decode(payload) { return JSON.parse(payload)[PK.field]; }
 `,
  );
  const bundle =
    version === 'old'
      ? await rollup({ input, plugins: [rollupKeywords(options)] })
      : await rolldown({ input, plugins: [rolldownKeywords(options)] });
  try {
    await bundle.write({ file, format: 'es' });
  } finally {
    await bundle.close();
  }
  const source = await readFile(file, 'utf8');
  expect(source).not.toContain(secret);
  expect(source).not.toMatch(
    /privateState|addedField|~keywords|unplugin-keywords/,
  );
  return import(/* @vite-ignore */ pathToFileURL(file).href);
}

describe('independently deployed bundles', () => {
  it('reads persisted payloads in both rollout directions and after rollback', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'kw-release-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const old = await build(root, 'old', 'fixture-key');
    const next = await build(root, 'next', 'fixture-key');
    const before = old.encode('before');
    expect(before).toBe('{"b4XjqtKvT":"before"}');
    expect(next.decode(before)).toBe('before');
    const during = next.encode('during');
    expect(Object.keys(JSON.parse(during))).toHaveLength(2);
    expect(old.decode(during)).toBe('during');
    expect(old.decode(before)).toBe('before');
    expect(next.decode(old.encode('rollback'))).toBe('rollback');
  });
});
