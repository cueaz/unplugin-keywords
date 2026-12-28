/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { writeBazelConfig } from '../../src/internal/bazel/overlay.js';

describe('internal/bazel-overlay', () => {
  it('relocates inherited paths relative to the declaring config', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'kw-alias-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const output = join(root, 'out.json');
    const options = {
      paths: { 'lib/*': ['./src/*', join(root, 'absolute/*')] },
      pathsBasePath: join(root, 'shared'),
    };
    await writeBazelConfig(
      output,
      join(root, 'app/tsconfig.json'),
      join(root, 'types/package.json'),
      true,
      { options },
    );
    expect(
      JSON.parse(await readFile(output, 'utf8')).compilerOptions.paths,
    ).toEqual({
      'lib/*': ['./shared/src/*', './absolute/*'],
      '~keywords': ['./types/index.d.ts'],
      '~keywords/public': ['./types/public.d.ts'],
      '~keywords/raw': ['./types/raw.d.ts'],
    });
  });

  it.each([undefined, null, '', '../other'])(
    'refuses to guess a relative path origin given %j',
    async (pathsBasePath) => {
      const options = { paths: { lib: ['./lib.ts'] }, pathsBasePath };
      await expect(
        writeBazelConfig('out.json', 'base.json', 'package.json', false, {
          options,
        }),
      ).rejects.toThrow('base directory for paths alias lib');
    },
  );
});
