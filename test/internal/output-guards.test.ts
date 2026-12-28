/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  verifyBufferedImports,
  verifyExportMap,
} from '../../src/internal/output-guards.js';

describe('internal/output-guards', () => {
  it('refuses a case alias before either output path exists', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'keyword-missing-output-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    expect(() =>
      verifyExportMap(join(root, 'DIST', 'private.json'), {
        dir: join(root, 'dist'),
      }),
    ).toThrow('[INVALID_OPTIONS]');
    expect(() =>
      verifyExportMap(join(root, 'ASSET.JSON'), {
        file: join(root, 'asset.json'),
      }),
    ).toThrow('[INVALID_OPTIONS]');
    expect(() =>
      verifyExportMap(join(root, 'dist-private', 'map.json'), {
        dir: join(root, 'dist'),
      }),
    ).not.toThrow();
  });

  describe('buffered bundle inspection', () => {
    const id = `m/v${'a'.repeat(40)}`;

    it.each([
      String.raw`import '\x7ekeywords';`,
      String.raw`export { value } from '\u{7e}keywords/public';`,
      String.raw`import('\u007ekeywords/raw');`,
      String.raw`__require('\x7ekeywords');`,
      String.raw`import '\u{0}${id}';`,
      String.raw`require('\x00${id}');`,
      String.raw`__require('\0${id}');`,
    ])('rejects a decoded keyword module request in %s', (source) => {
      expect(() => verifyBufferedImports(source)).toThrow('[INVALID_MODULE]');
    });

    it.each([
      String.raw`export const text = '\x7ekeywords';`,
      String.raw`export const text = '\u{0}${id}';`,
      "import 'ordinary-library';",
    ])('allows non-keyword-module output %s', (source) => {
      expect(() => verifyBufferedImports(source)).not.toThrow();
    });
  });
});
