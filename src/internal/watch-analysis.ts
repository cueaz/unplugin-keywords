/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { KeywordSet } from './model.js';
import {
  extractSourceKeywords,
  keywordCandidate,
  type transformWithBindings,
} from './transform.js';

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
