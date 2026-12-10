/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { describe, expect, it } from 'vitest';
import { limits, namespaces } from '../../src/internal/model.js';
import {
  developmentRoute,
  keywordRoute,
  parseKeywordBinding,
  parseKeywordModule,
} from '../../src/internal/modules.js';

const pieces = [
  '',
  'default',
  '__proto__',
  '$0061',
  '~',
  '/?+#',
  '"\'\\',
  '\0\r\n',
  '\u2028\u2029',
  '한글',
  'e\u0301',
  '\u00e9',
  '𐐀',
];
const keys = [
  ...new Set(pieces.flatMap((left) => pieces.map((right) => left + right))),
];

describe('keyword module routes', () => {
  it.each(namespaces)(
    'round-trips generated key combinations in %s',
    (namespace) => {
      const routes = keys.map((key) => keywordRoute(namespace, key));
      expect(new Set(routes).size).toBe(keys.length);
      expect(routes.map(parseKeywordModule)).toEqual(
        keys.map((keyword) => ({ namespace, keyword })),
      );
      const development = developmentRoute(namespace, [
        ...keys.toReversed(),
        ...keys,
      ]);
      expect(parseKeywordBinding(development, true)).toEqual({
        namespace,
        keys: keys.toSorted(),
      });
      expect(() => parseKeywordBinding(development, false)).toThrow(
        '[INVALID_MODULE]',
      );
    },
  );

  it.each([
    '~keywords-internal/_/$0061',
    '~keywords-internal/_/$D801',
    '~keywords-internal/_/foo/bar',
    '~keywords-internal/dev/raw/value',
    '~keywords-internal/dev/raw/~last~first',
    '~keywords-internal/dev/raw/~duplicate~duplicate',
  ])('rejects noncanonical module specifier %s', (id) => {
    expect(() => parseKeywordBinding(id, true)).toThrow('[INVALID_MODULE]');
  });

  it('rejects malformed Unicode and oversized encodings before resolution', () => {
    expect(() => parseKeywordModule('~keywords-internal/_/$d801')).toThrow(
      '[INVALID_KEYWORD]',
    );
    expect(() =>
      parseKeywordModule(
        `~keywords-internal/_/${'a'.repeat(limits.keywordUnits * 5 + 1)}`,
      ),
    ).toThrow('[INPUT_LIMIT]');
  });
});
