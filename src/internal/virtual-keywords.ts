/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { KeywordError } from './diagnostics.js';
import { limits, type Namespace } from './model.js';
import { parseKeywordModule } from './modules.js';

export const keywordVirtualId = /^(?:\0)?keywords-virtual\/keyword\d+$/;

interface Binding {
  specifier: string;
  namespace: Namespace;
  keyword: string;
}

export class VirtualKeywords {
  readonly #ids = new Map<string, string>();
  readonly #bindings = new Map<string, Binding>();
  #next = 0;

  constructor(private readonly prefix: string) {}

  clear(): void {
    this.#ids.clear();
    this.#bindings.clear();
    this.#next = 0;
  }

  resolve(specifier: string, namespace: Namespace, keyword: string): string {
    const existing = this.#ids.get(specifier);
    if (existing !== undefined) return existing;
    let id: string;
    do {
      id = `${this.prefix}keywords-virtual/keyword${this.#next++}`;
    } while (this.#bindings.has(id));
    this.#register(id, { specifier, namespace, keyword });
    return id;
  }

  restore(specifier: string, id: string): boolean {
    if (!id.startsWith(this.prefix) || !keywordVirtualId.test(id)) return false;
    const existing = this.#ids.get(specifier);
    if (existing !== undefined) return existing === id;
    if (this.#bindings.has(id)) return false;
    const binding = parseKeywordModule(specifier);
    if (binding?.keyword === undefined) return false;
    this.#register(id, {
      specifier,
      namespace: binding.namespace,
      keyword: binding.keyword,
    });
    return true;
  }

  get(id: string): Binding | undefined {
    return this.#bindings.get(id);
  }

  #register(id: string, binding: Binding): void {
    if (this.#bindings.size >= limits.keywordCount) {
      throw new KeywordError(
        'INPUT_LIMIT',
        'Keyword inventory exceeds the limit.',
      );
    }
    this.#ids.set(binding.specifier, id);
    this.#bindings.set(id, binding);
  }
}
