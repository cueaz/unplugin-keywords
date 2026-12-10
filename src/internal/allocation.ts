/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { DEBUG_SEPARATOR, HASH_LENGTH } from './constants.js';
import { KeywordError, type SourceLocation } from './diagnostics.js';
import { createCounter, createHasher } from './hash.js';
import {
  limits,
  type Namespace,
  namespaces,
  type ObjectKeyword,
  type ObjectPropertyCheck,
} from './model.js';

const debugSuffix = (key: string): string =>
  key.replace(
    /[^A-Za-z0-9_.-]/g,
    (unit) => `~${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

interface PendingPropertyCheck extends ObjectKeyword {
  readonly id: string;
  readonly fixed: ReadonlySet<string>;
  readonly location: SourceLocation;
}

const verifyProperty = (
  check: Pick<PendingPropertyCheck, 'fixed' | 'location'>,
  value: string,
): void => {
  if (check.fixed.has(value))
    throw new KeywordError(
      'COLLISION',
      'A generated keyword and a fixed key produce the same property on one object.',
      { location: check.location },
    );
};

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
  readonly #properties = {
    local: new Map<string, Set<PendingPropertyCheck>>(),
    public: new Map<string, Set<PendingPropertyCheck>>(),
  };
  readonly #modules = new Map<string, Set<PendingPropertyCheck>>();

  constructor(
    secret: string,
    private readonly isDev: boolean,
  ) {
    // Reserve the entire public width so a later public import cannot displace a local.
    this.#local = createCounter(
      secret,
      (token) => token.length === HASH_LENGTH,
    );
    this.#public = createHasher(secret);
  }

  setObjectChecks(
    id: string,
    checks: readonly ObjectPropertyCheck[] = [],
  ): void {
    const previous = this.#modules.get(id);
    if (previous) for (const check of previous) this.#removeCheck(check);

    const pending = new Set<PendingPropertyCheck>();
    for (const check of checks) {
      const fixed = new Set(check.fixed);
      for (const { namespace, key } of check.keywords) {
        const value = this.#values[namespace].get(key);
        if (value === undefined)
          pending.add({ id, namespace, key, fixed, location: check.location });
        else verifyProperty({ fixed, location: check.location }, value);
      }
    }
    if (!pending.size) return;

    for (const check of pending) {
      const { namespace, key } = check;
      const properties = this.#properties[namespace];
      let siblings = properties.get(key);
      if (!siblings) {
        siblings = new Set();
        properties.set(key, siblings);
      }
      siblings.add(check);
    }
    this.#modules.set(id, pending);
  }

  removeObjectChecks(file: string): void {
    for (const id of this.#modules.keys())
      if (id === file || id.startsWith(`${file}?`)) this.setObjectChecks(id);
  }

  #removeCheck(check: PendingPropertyCheck): void {
    const properties = this.#properties[check.namespace];
    const siblings = properties.get(check.key);
    siblings?.delete(check);
    if (!siblings?.size) properties.delete(check.key);
    const module = this.#modules.get(check.id);
    module?.delete(check);
    if (!module?.size) this.#modules.delete(check.id);
  }

  #verifyObjects(namespace: Namespace, key: string, value: string): void {
    if (namespace === 'raw') return;
    const properties = this.#properties[namespace];
    const checks = properties.get(key);
    if (!checks) return;
    for (const check of checks) verifyProperty(check, value);
    for (const check of checks) this.#removeCheck(check);
  }

  value(namespace: Namespace, key: string): string {
    const values = this.#values[namespace];
    const cached = values.get(key);
    if (cached !== undefined) {
      this.#verifyObjects(namespace, key, cached);
      return cached;
    }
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
    this.#verifyObjects(namespace, key, emitted);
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
