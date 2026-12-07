/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { DEBUG_SEPARATOR, HASH_LENGTH } from './constants.js';
import { KeywordError } from './diagnostics.js';
import { createCounter, createHasher } from './hash.js';
import { limits, type Namespace, namespaces } from './model.js';

const debugSuffix = (key: string): string =>
  key.replace(
    /[^A-Za-z0-9_.-]/g,
    (unit) => `~${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

export class KeywordAllocation {
  readonly #local;
  readonly #public;
  readonly #baseTokens = new Set<string>();
  readonly #emittedTokens = new Set<string>();
  readonly #values = {
    local: new Map<string, string>(),
    public: new Map<string, string>(),
    raw: new Map<string, string>(),
  };

  constructor(
    secret: string,
    private readonly isDev: boolean,
  ) {
    // Reserve the entire public width so a later public import cannot displace a local.
    this.#local = createCounter(
      secret,
      (token) => token.length === HASH_LENGTH || this.#baseTokens.has(token),
    );
    this.#public = createHasher(secret);
  }

  value(namespace: Namespace, key: string): string {
    const values = this.#values[namespace];
    const cached = values.get(key);
    if (cached !== undefined) return cached;
    if (this.#baseTokens.size >= limits.keywordCount) {
      throw new KeywordError(
        'INPUT_LIMIT',
        'Keyword inventory exceeds the limit.',
      );
    }

    const base =
      namespace === 'raw'
        ? key
        : namespace === 'public'
          ? this.#public(key)
          : this.#local(key);
    const emitted =
      this.isDev && namespace !== 'raw'
        ? `${base}${DEBUG_SEPARATOR}${debugSuffix(key)}`
        : base;
    if (this.#baseTokens.has(base) || this.#emittedTokens.has(emitted)) {
      throw new KeywordError(
        'COLLISION',
        'Two keyword bindings produce the same property. The build cannot preserve both values.',
      );
    }

    this.#baseTokens.add(base);
    this.#emittedTokens.add(emitted);
    values.set(key, emitted);
    return emitted;
  }

  serialize(): string {
    return `${JSON.stringify(
      Object.fromEntries(
        namespaces.map((namespace) => [
          namespace,
          Object.fromEntries(
            [...this.#values[namespace]].sort(([a], [b]) =>
              a < b ? -1 : a > b ? 1 : 0,
            ),
          ),
        ]),
      ),
      null,
      2,
    )}\n`;
  }
}
