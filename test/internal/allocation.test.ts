/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { describe, expect, it } from 'vitest';

import { KeywordAllocation } from '../../src/internal/allocation.js';
import { checkForwardedProperties } from '../../src/internal/forwarded-properties.js';
import { createCounter, createHasher } from '../../src/internal/hash.js';
import { emptyKeywords } from '../../src/internal/model.js';
import {
  extractKeywords,
  transformCode,
} from '../../src/internal/transform.js';

describe('internal/allocation', () => {
  it('links each importer once when a second path through a cycle supplies a late binding', async () => {
    const plan = new KeywordAllocation('cycle', false);
    const fixed = createCounter('cycle')('field');
    const reads = new Map<string, number>();
    const modules = new Map([
      ['origin', { code: '', importers: ['entry', 'bridge'], importedIds: [] }],
      [
        'bridge',
        {
          code: "export {x as late} from 'origin'; export * from 'entry';",
          importers: ['entry'],
          importedIds: ['origin', 'entry'],
        },
      ],
      [
        'entry',
        {
          code: `import 'origin'; import {late} from 'bridge'; export const result = {[late]:1, ${fixed}:2};`,
          importers: ['bridge'],
          importedIds: ['origin', 'bridge'],
        },
      ],
    ]);
    await checkForwardedProperties(
      plan,
      new Map([['origin', [['x', { namespace: 'local', key: 'field' }]]]]),
      (id) => {
        const module = modules.get(id);
        if (!module) return null;
        return {
          ...module,
          get code() {
            reads.set(id, (reads.get(id) ?? 0) + 1);
            return module.code;
          },
        };
      },
      async (source) => source,
    );
    expect(Object.fromEntries(reads)).toEqual({ entry: 1, bridge: 1 });
    expect(plan.addLocal('field')).not.toBe(fixed);
  });

  it('bounds candidate retries for keywords sharing multiple objects and modules', () => {
    const keys = emptyKeywords();
    const counter = createCounter('retry');
    const fixed = Array.from({ length: 128 }, (_, i) => counter(String(i)));
    const keywords = fixed.map((_, i) => ({
      namespace: 'local' as const,
      key: `field${i}`,
    }));
    for (const { key } of keywords) keys.local.add(key);
    let visits = 0;
    const plan = new KeywordAllocation('retry', false);
    plan.setObjectChecks('b', {
      file: 'b',
      objects: [{ fixed: [], keywords, spreadInto: [] }],
    });
    plan.setObjectChecks('a', {
      file: 'a',
      objects: [
        { fixed: [], keywords, spreadInto: [] },
        {
          fixed,
          keywords,
          get spreadInto() {
            visits++;
            return [];
          },
        },
      ],
    });
    plan.complete(keys, 'counter');
    expect(visits).toBeLessThan(8 * fixed.length);
    for (const { key } of keywords)
      expect(fixed).not.toContain(plan.value('local', key));
  });

  it.each([true, false])(
    'matches uncached allocation across overlapping constraints (debug %s)',
    (debug) => {
      for (let trial = 0; trial < 20; trial++) {
        const seed = `constraints-${trial}`;
        const next = createCounter(seed);
        const keys = emptyKeywords();
        const names = Array.from({ length: 48 }, (_, i) => `k${i}`).sort();
        const tokens = names.map((name) => next(name));
        const cached = new KeywordAllocation(seed, debug);
        const reference = new KeywordAllocation(seed, debug);
        for (const name of names) keys.local.add(name);
        for (let index = 0; index < 4; index++) {
          const file = `module${index}`;
          const graph = {
            file,
            objects: [0, 1, 2].map((slot) => ({
              fixed: tokens
                .filter((_, i) => (i + slot + trial) % (index + 2) === 0)
                .concat(`${tokens[slot]}.${names[trial]}`),
              keywords: names
                .filter((_, i) => (i + index) % 4 !== slot)
                .map((key) => ({ namespace: 'local' as const, key })),
              spreadInto: slot === 0 ? [1] : [],
            })),
          };
          cached.setObjectChecks(file, graph);
          reference.setObjectChecks(file, graph);
        }
        cached.complete(keys, 'counter');
        for (const name of names) reference.addLocal(name);
        expect(cached.serialize()).toBe(reference.serialize());
      }
    },
  );

  it('retries debug-only exclusions for other members of the same object', () => {
    const keys = emptyKeywords();
    keys.local.add('a');
    keys.local.add('b');
    const first = createCounter('retry')('a');
    const plan = new KeywordAllocation('retry', false);
    plan.setObjectChecks('a', {
      file: 'a',
      objects: [
        {
          fixed: [`${first}.a`],
          keywords: [...keys.local].map((key) => ({ namespace: 'local', key })),
          spreadInto: [],
        },
      ],
    });
    plan.complete(keys, 'counter');
    expect(plan.value('local', 'b')).toBe(first);
  });

  it('rejects reserved late markers during collection', () => {
    const name = `unplugin-keywords:pending:${'0'.repeat(64)}`;
    expect(() =>
      extractKeywords(
        `import * as R from '~keywords/raw'; console.log(R['${name}']);`,
        'file.js',
      ),
    ).toThrow(/INVALID_KEYWORD/);
  });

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

  it.each(['forward', 'reverse'])(
    'reports the earliest fixed-key collision in %s module order',
    (order) => {
      const plan = new KeywordAllocation('diagnostics', false);
      const fixed = plan.fixedValue('public', 'field');
      const locations = [
        { file: 'a.ts', line: 3, column: 1 },
        { file: 'a.ts', line: 3, column: 9 },
        { file: 'a.ts', line: 7, column: 0 },
        { file: 'b.ts', line: 1, column: 0 },
      ];

      const modules =
        order === 'forward' ? locations : [...locations].reverse();
      for (const [index, location] of modules.entries()) {
        plan.setObjectChecks(String(index), {
          file: location.file,
          objects: [
            {
              ...location,
              fixed: [fixed],
              keywords: [{ namespace: 'public', key: 'field' }],
              spreadInto: [],
            },
          ],
        });
      }

      expect(() => plan.value('public', 'field')).toThrow(
        expect.objectContaining({ code: 'COLLISION', location: locations[0] }),
      );
    },
  );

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
