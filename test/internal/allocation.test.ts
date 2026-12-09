/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { describe, expect, it } from 'vitest';
import { KeywordAllocation } from '../../src/internal/allocation.js';
import { createCounter, createHasher } from '../../src/internal/hash.js';
import {
  extractKeywords,
  extractSourceKeywords,
  transformCode,
} from '../../src/internal/transform.js';

describe('allocation and semantic boundaries', () => {
  it('preserves legacy public tokens across applications and fails both collision orders', () => {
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

describe('Svelte keyword inventory', () => {
  it('inventories Svelte erased types, module-to-instance references, and template uses', async () => {
    const source = `<script module lang="ts">
    import * as K from '~keywords';
    export type ModuleKey = typeof K.moduleOnly;
  </script>
  <script lang="ts">
    type InstanceKey = typeof K.instanceOnly;
    const field = K.field;
  </script>
  <div data-key={K.templateOnly}>{field}</div>`;
    expect(
      (await extractSourceKeywords(source, 'Component.svelte')).local,
    ).toEqual(new Set(['moduleOnly', 'instanceOnly', 'field', 'templateOnly']));
  });

  it('respects Svelte instance shadowing without assigning ordinary properties to the keyword inventory', async () => {
    const source = `<script module>import * as K from '~keywords'; export const value = K.moduleField;</script>
  <script>function render(K) { return K.ordinary; }</script><div>{render({ordinary: 'ok'})}</div>`;
    expect(
      (await extractSourceKeywords(source, 'Component.svelte')).local,
    ).toEqual(new Set(['moduleField']));
  });
});
