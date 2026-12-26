/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { describe, expect, it, vi } from 'vitest';
import { keywordRoute } from '../../src/internal/modules.js';
import { transformWithBindings } from '../../src/internal/transform.js';
import { VirtualKeywords } from '../../src/internal/virtual-keywords.js';
import { WatchAnalysis } from '../../src/internal/watch-analysis.js';

describe('internal/watch-analysis', () => {
  const id = 'entry.ts';
  const source = "import * as K from '~keywords'; console.log(K.first)";
  it('reuses only matching input and evicts disconnected modules', () => {
    const cache = new WatchAnalysis();
    const compile = vi.fn((code: string) => transformWithBindings(code, id));
    const transform = (code: string) =>
      cache.transform(id, code, () => compile(code));
    const first = transform(source);
    expect(first?.keywords.local).toEqual(new Set(['first']));
    cache.retain(new Map([[id, true]]));
    expect(transform(source)).toBe(first);
    expect(compile).toHaveBeenCalledTimes(1);
    const edited = source.replace('first', 'other');
    expect(transform(edited)?.keywords.local).toEqual(new Set(['other']));
    expect(transform('export {}')).toBeNull();
    cache.retain(new Map());
    transform(edited);
    expect(compile).toHaveBeenCalledTimes(3);
  });

  it('evicts virtual routes while allowing verified host cache restoration', () => {
    const routes = new VirtualKeywords('watch-test');
    const binding = { namespace: 'local', keyword: 'disconnected' } as const;
    const request = keywordRoute(binding.namespace, binding.keyword);
    const detached = routes.resolve(request, binding);
    const live = routes.resolve(keywordRoute('local', 'current'), {
      namespace: 'local',
      keyword: 'current',
    });
    routes.retain(new Set([live]));
    expect(routes.get(live)).toEqual({
      namespace: 'local',
      keyword: 'current',
    });
    expect(routes.get(detached)).toBeUndefined();
    expect(routes.restore(request, live, false)).toBe(false);
    expect(routes.restore(request, detached, false)).toBe(true);
    expect(routes.get(detached)).toEqual(binding);
  });

  it('isolates erased source changes from identical runtime code and retries errors', async () => {
    const cache = new WatchAnalysis();
    const code = "import * as K from '~keywords'; type T=typeof K.alpha;";
    const keys = await cache.source(id, code);
    expect(keys.local).toEqual(new Set(['alpha']));
    await expect(cache.source(id, code)).resolves.toBe(keys);
    await expect(
      cache.source(id, code.replace('alpha', 'bravo')),
    ).resolves.toMatchObject({ local: new Set(['bravo']) });
    await expect(
      cache.source(id, "import * as K from '~keywords'; type T="),
    ).rejects.toThrow();
    cache.retain();
    await expect(cache.source(id, code)).resolves.not.toBe(keys);
  });
});
