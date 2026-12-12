/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { describe, expect, it } from 'vitest';
import { KeywordAllocation } from '../../src/internal/allocation.js';
import { createCounter, createHasher } from '../../src/internal/hash.js';
import { emptyKeywords } from '../../src/internal/model.js';
import {
  extractKeywords,
  transformCode,
} from '../../src/internal/transform.js';

describe('allocation and semantic boundaries', () => {
  it.each(['counter', 'prefix'] as const)(
    'finalizes %s keys independently of load order and skips same-object fixed keys',
    (strategy) => {
      const seed = 'finalized-properties';
      const keys = emptyKeywords();
      keys.local.add('field');
      const original = new KeywordAllocation(seed, false);
      original.complete(keys, strategy);
      const fixed = original.value('local', 'field');
      const graph = {
        file: 'fixture.js',
        objects: [
          { fixed: [fixed], keywords: [], spreadInto: [2] },
          {
            fixed: [],
            keywords: [{ namespace: 'local' as const, key: 'field' }],
            spreadInto: [2],
          },
          { fixed: [], keywords: [], spreadInto: [] },
        ],
      };
      const forward = new KeywordAllocation(seed, false);
      const reverse = new KeywordAllocation(seed, false);
      forward.setObjectChecks(graph.file, graph);
      reverse.setObjectChecks(graph.file, graph);
      keys.local.add('another');
      forward.complete(keys, strategy);
      reverse.complete(
        {
          ...keys,
          local: new Set([...keys.local].reverse()),
        },
        strategy,
      );
      expect(forward.serialize()).toBe(reverse.serialize());
      expect(forward.value('local', 'field')).not.toBe(fixed);
      expect(forward.value('local', 'field')).not.toBe(
        forward.value('local', 'another'),
      );
      expect(() => forward.value('local', 'undiscovered')).toThrow(
        '[INVALID_MODULE]',
      );
    },
  );

  it('rejects fixed property collisions on either side of allocation', () => {
    const secret = 'object-property-order';
    const counter = createCounter(secret);
    const fixed = counter('field');
    const next = counter('next');
    const checks = {
      file: '/project/entry.js',
      objects: [
        {
          fixed: [fixed],
          keywords: [],
          spreadInto: [2],
        },
        {
          fixed: [],
          keywords: [{ namespace: 'local' as const, key: 'field' }],
          spreadInto: [2],
        },
        { fixed: [], keywords: [], spreadInto: [], line: 7, column: 3 },
      ],
    };
    const before = new KeywordAllocation(secret, false);
    before.setObjectChecks('/project/entry.js', checks);
    expect(() => before.value('local', 'field')).toThrow(
      /\[COLLISION\].*entry\.js:7:4/,
    );
    before.removeObjectChecks('/project/entry.js');
    expect(before.value('local', 'field')).toBe(next);

    const after = new KeywordAllocation(secret, false);
    expect(after.value('local', 'field')).toBe(fixed);
    expect(() => after.setObjectChecks('/project/entry.js', checks)).toThrow(
      /\[COLLISION\].*entry\.js:7:4/,
    );
  });

  it('drops pending checks when a module is replaced or removed', () => {
    const secret = 'object-property-reload';
    const fixed = createCounter(secret)('field');
    const check = {
      fixed: [fixed],
      keywords: [{ namespace: 'local' as const, key: 'field' }],
      spreadInto: [],
    };
    const build = new KeywordAllocation(secret, false);
    const graph = { file: '/project/entry.js', objects: [check] };
    build.setObjectChecks('/project/entry.js?view=one', graph);
    build.setObjectChecks('/project/entry.js?view=two', graph);
    build.setObjectChecks('/project/entry.js?view=one', {
      ...graph,
      objects: [{ ...check, fixed: ['unrelated'] }],
    });
    build.removeObjectChecks('/project/entry.js');
    expect(build.value('local', 'field')).toBe(fixed);
  });

  it('keeps public tokens stable across applications and fails both collision orders', () => {
    const seed = 'shared';
    const expected = createHasher(seed)('wire');
    const application = new KeywordAllocation(seed, false);
    const other = new KeywordAllocation(seed, false);
    application.value('local', 'one');
    expect(application.value('public', 'wire')).toBe(expected);
    expect(other.value('public', 'wire')).toBe(expected);
    expect(() => application.value('raw', expected)).toThrow('[COLLISION]');

    const reverse = new KeywordAllocation(seed, false);
    reverse.value('raw', expected);
    expect(() => reverse.value('public', 'wire')).toThrow('[COLLISION]');
  });

  it('rejects collisions between local and raw keys in either load order', () => {
    const seed = 'shared';
    const token = createCounter(seed)('localField');
    const localFirst = new KeywordAllocation(seed, false);
    const rawFirst = new KeywordAllocation(seed, false);

    expect(localFirst.value('local', 'localField')).toBe(token);
    expect(() => localFirst.value('raw', token)).toThrow('[COLLISION]');
    expect(rawFirst.value('raw', token)).toBe(token);
    expect(() => rawFirst.value('local', 'localField')).toThrow('[COLLISION]');
  });

  it('keeps debug suffixes URL safe and checks both base and debug collisions', () => {
    const seed = 'shared';
    const build = new KeywordAllocation(seed, true);
    expect(build.value('local', 'SET-USER.done')).toMatch(
      /^[A-Za-z0-9]+\.SET-USER\.done$/,
    );
    const token = build.value('public', '𐐀 /?+#');
    const base = createHasher(seed)('𐐀 /?+#');
    expect(token).toMatch(/^[A-Za-z0-9._~-]+$/);
    expect(() => build.value('raw', token)).toThrow('[COLLISION]');
    expect(() => build.value('raw', base)).toThrow('[COLLISION]');
  });

  it.each(['counter', 'prefix'] as const)(
    'rejects either spelling of a public key against an active raw key in %s builds',
    (strategy) => {
      const secret = 'wire-contract';
      const token = createHasher(secret)('field');
      for (const raw of [token, `${token}.field`]) {
        const keys = emptyKeywords();
        keys.raw.add(raw);
        keys.public.add('field');
        for (const isDev of [false, true])
          expect(() =>
            new KeywordAllocation(secret, isDev).complete(keys, strategy),
          ).toThrow(
            '[COLLISION] Two keyword bindings produce the same property.',
          );
      }
    },
  );

  it('ignores prototype setters when publishing maps and preserves exact raw spellings', () => {
    const build = new KeywordAllocation('test-only', false);
    expect(build.value('raw', '__proto__')).toBe('__proto__');
    expect(build.value('raw', '')).toBe('');
    expect(Object.hasOwn(JSON.parse(build.serialize()).raw, '__proto__')).toBe(
      true,
    );
  });

  it.each([
    "K[(console.log('effect'), 'key')]",
    "K[(function () { throw new Error('effect') })()]",
    'K.abc++',
    '({target: K.abc} = {})',
    'consume(K)',
    "import('~' + 'keywords')",
  ])(
    'rejects unsupported source without dropping effects (%s)',
    (expression) => {
      const code = `import * as K from '~keywords'; ${expression}`;
      expect(() => extractKeywords(code, 'entry.js')).toThrow(
        /\[(UNSUPPORTED_SYNTAX|KEYWORD_WRITE)\]/,
      );
      expect(() => transformCode(code, 'entry.js')).toThrow();
    },
  );

  it('keeps computed reads and defaults in assignment patterns', () => {
    const code = `
      import * as K from '~keywords';
      let value, fallback;
      ({[K.field]: value, missing: fallback = K.defaultValue} = {});
    `;
    expect([...extractKeywords(code, 'entry.js')!.local]).toEqual([
      'field',
      'defaultValue',
    ]);
    expect(transformCode(code, 'entry.js')?.code).toContain('[_v]: value');
    expect(transformCode(code, 'entry.js')?.code).toContain('fallback = _v2');
  });

  it('sees escaped module specifiers and uses neutral generated bindings', () => {
    const result = transformCode(
      String.raw`import * as K from '\x7ekeywords'; export default K.privateContract;`,
      'entry.js',
    );
    expect(result?.code).toMatch(
      /import _v from "~keywords-internal\/_\/privateContract"/,
    );
    expect(result?.code).toContain('export default _v;');
  });
});
