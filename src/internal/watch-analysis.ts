/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { KeywordSet } from './model.js';
import { isKeywordModule } from './modules.js';
import {
  extractSourceKeywords,
  keywordCandidate,
  type transformWithBindings,
} from './transform.js';
import type { VirtualKeywords } from './virtual-keywords.js';

export const ANALYSIS_VERSION = 2;

interface CachedModule {
  resolvedSources: Record<string, { id: string; external: boolean | string }>;
  meta: Record<string, unknown>;
}

// Rollup asks each plugin in turn. Return null on a cache hit so the next
// plugin can still request a transform. A stale or unverifiable route needs
// a fresh transform even when the importing module's source is unchanged.
export function restoreCachedRoutes(
  { resolvedSources, meta }: CachedModule,
  routes: VirtualKeywords,
  development: boolean,
): true | null {
  if (
    meta.keywordInventory &&
    (meta.keywordAnalysisVersion !== ANALYSIS_VERSION ||
      meta.keywordDevelopment !== development ||
      !('keywordObjectGraph' in meta))
  )
    return true;

  for (const [specifier, { id, external }] of Object.entries(resolvedSources)) {
    if (external || !isKeywordModule(specifier)) continue;
    if (!routes.restore(specifier, id, development)) return true;
  }
  return null;
}

type Result = ReturnType<typeof transformWithBindings>;

interface Cached<T> {
  input: string;
  output: T;
}

// Some watch hosts replay every transform, even for unchanged modules.
// Cache only pure, pre-allocation results. Never cache host source maps,
// component bindings, resolutions, or a previous build's assigned values.
export class WatchAnalysis {
  readonly #transforms = new Map<string, Cached<Result>>();
  readonly #sources = new Map<string, Cached<KeywordSet>>();

  transform(id: string, code: string, run: () => Result): Result {
    if (!keywordCandidate.test(code)) return null;
    const previous = this.#transforms.get(id);
    if (previous?.input === code) return previous.output;
    const output = run();
    this.#transforms.set(id, { input: code, output });
    return output;
  }

  async source(id: string, code: string): Promise<KeywordSet> {
    const previous = this.#sources.get(id);
    if (previous?.input === code) return previous.output;
    const output = await extractSourceKeywords(code, id);
    this.#sources.set(id, { input: code, output });
    return output;
  }

  retain(active?: ReadonlyMap<string, unknown>): void {
    for (const cache of [this.#transforms, this.#sources]) {
      for (const id of cache.keys()) if (!active?.has(id)) cache.delete(id);
    }
  }
}
