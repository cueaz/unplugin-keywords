/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { KeywordError } from './diagnostics.js';
import { keywordDigest } from './hash.js';
import { type KeywordBinding, parseKeywordBinding } from './modules.js';

export const keywordVirtualId = /^(?:\0)?m\/v[a-f0-9]{40}$/;
export const opaqueKeywordRequest = /^\0m\/v[a-f0-9]{40}$/;

export class VirtualKeywords {
  readonly #ids = new Map<string, string>();
  readonly #bindings = new Map<string, KeywordBinding>();
  constructor(
    private readonly prefix: string,
    private readonly secret: string,
  ) {}

  clear(): void {
    this.#ids.clear();
    this.#bindings.clear();
  }

  resolve(specifier: string, binding: KeywordBinding): string {
    const existing = this.#ids.get(specifier);
    if (existing !== undefined) return existing;
    const id = this.#id(specifier);
    if (this.#bindings.has(id))
      throw new KeywordError(
        'COLLISION',
        'Two virtual keyword modules have the same identifier.',
      );
    this.#register(specifier, id, binding);
    return id;
  }

  restore(specifier: string, id: string, development: boolean): boolean {
    if (id !== this.#id(specifier)) return false;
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

  #id(specifier: string): string {
    return `${this.prefix}m/v${keywordDigest(this.secret, 'virtual/v3', specifier).slice(0, 40)}`;
  }

  #register(specifier: string, id: string, binding: KeywordBinding): void {
    this.#ids.set(specifier, id);
    this.#bindings.set(id, binding);
  }
}
