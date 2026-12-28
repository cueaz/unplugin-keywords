/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { KeywordError } from './diagnostics.js';
import { keywordDigest } from './hash.js';
import type { Namespace } from './model.js';
import {
  type KeywordBinding,
  keywordGroupRoute,
  keywordRoute,
  parseKeywordBinding,
} from './modules.js';

export const KEYWORD_VIRTUAL_ID = /^\0m\/v[a-f0-9]{40}$/;
export const SOURCE_KEYWORD_MODULE = /^~keywords(?:\/(?:public|raw))?$/;
export const UNRESOLVED_KEYWORD_MODULE = '\0m/unresolved';
export const viteDevelopmentId =
  /^\0m\/([ds])([a-f0-9-]{36})\/([A-Za-z0-9_-]+)\.([a-f0-9]{32})$/;

export class VirtualKeywords {
  readonly #ids = new Map<string, string>();
  readonly #bindings = new Map<
    string,
    { specifier: string; binding: KeywordBinding }
  >();

  constructor(private readonly secret: string) {}

  readonly single = (namespace: Namespace, keyword: string) =>
    this.resolve(keywordRoute(namespace, keyword), { namespace, keyword });

  readonly group = (
    namespace: Namespace,
    keys: Iterable<string>,
    table = false,
  ) => {
    const ordered = [...keys];
    return this.resolve(keywordGroupRoute(namespace, ordered, table), {
      namespace,
      keys: ordered,
      ...(table ? { table: true } : { numbered: true }),
    });
  };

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
    return this.#bindings.get(id)?.binding;
  }

  specifier(id: string) {
    return this.#bindings.get(id)?.specifier;
  }

  retain(active: ReadonlySet<string>): void {
    for (const [specifier, id] of this.#ids) {
      if (active.has(id)) continue;
      this.#ids.delete(specifier);
      this.#bindings.delete(id);
    }
  }

  #id(specifier: string): string {
    return `\0m/v${keywordDigest(this.secret, 'virtual/v3', specifier).slice(0, 40)}`;
  }

  #register(specifier: string, id: string, binding: KeywordBinding): void {
    this.#ids.set(specifier, id);
    this.#bindings.set(id, { specifier, binding });
  }
}
