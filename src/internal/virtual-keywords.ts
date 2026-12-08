/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { KeywordError } from './diagnostics.js';
import { limits } from './model.js';
import { type KeywordBinding, parseKeywordBinding } from './modules.js';

export const keywordVirtualId = /^(?:\0)?m\/v\d+$/;

export class VirtualKeywords {
  readonly #ids = new Map<string, string>();
  readonly #bindings = new Map<string, KeywordBinding>();
  #next = 0;

  constructor(private readonly prefix: string) {}

  clear(): void {
    this.#ids.clear();
    this.#bindings.clear();
    this.#next = 0;
  }

  resolve(specifier: string, binding: KeywordBinding): string {
    const existing = this.#ids.get(specifier);
    if (existing !== undefined) return existing;
    let id: string;
    do {
      id = `${this.prefix}m/v${this.#next++}`;
    } while (this.#bindings.has(id));
    this.#register(specifier, id, binding);
    return id;
  }

  restore(specifier: string, id: string, development: boolean): boolean {
    if (!id.startsWith(this.prefix) || !keywordVirtualId.test(id)) return false;
    const existing = this.#ids.get(specifier);
    if (existing !== undefined) return existing === id;
    if (this.#bindings.has(id)) return false;
    const binding = parseKeywordBinding(specifier, development);
    if (!binding) return false;
    this.#register(specifier, id, binding);
    return true;
  }

  get(id: string): KeywordBinding | undefined {
    return this.#bindings.get(id);
  }

  #register(specifier: string, id: string, binding: KeywordBinding): void {
    if (this.#bindings.size >= limits.keywordCount) {
      throw new KeywordError(
        'INPUT_LIMIT',
        'Keyword inventory exceeds the limit.',
      );
    }
    this.#ids.set(specifier, id);
    this.#bindings.set(id, binding);
  }
}
