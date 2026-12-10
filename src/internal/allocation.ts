/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import {
  DEBUG_SEPARATOR,
  defaultPublicProtocol,
  type PublicProtocol,
  publicTokenLengths,
} from './constants.js';
import { KeywordError } from './diagnostics.js';
import { createTokenSequence, derivePublicToken } from './hash.js';
import {
  type Namespace,
  namespaces,
  type ObjectKeyword,
  type ObjectPropertyGraph,
} from './model.js';

const debugSuffix = (key: string): string =>
  key.replace(
    /[^A-Za-z0-9_.-]/g,
    (unit) => `~${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

interface PendingPropertyCheck extends ObjectKeyword {
  readonly id: string;
  readonly graph: ObjectPropertyGraph;
  readonly fixed: ReadonlyMap<string, readonly number[]>;
  readonly objects: readonly number[];
}

const verifyProperty = (
  { graph, fixed, objects }: PendingPropertyCheck,
  value: string,
): void => {
  const fromFixed = fixed.get(value);
  if (!fromFixed) return;

  const withKeyword = new Set(objects);
  for (const index of withKeyword)
    for (const destination of graph.objects[index]!.spreadInto)
      withKeyword.add(destination);
  const withFixed = new Set(fromFixed);
  for (const index of withFixed) {
    const { line, column, spreadInto } = graph.objects[index]!;
    if (withKeyword.has(index))
      throw new KeywordError(
        'COLLISION',
        'A generated keyword and a fixed key produce the same property on one object.',
        {
          location: {
            file: graph.file,
            ...(line !== undefined && { line, column: column ?? 0 }),
          },
        },
      );
    for (const destination of spreadInto) withFixed.add(destination);
  }
};

const addIndex = (
  indexByKey: Map<string, number[]>,
  key: string,
  index: number,
): void => {
  const indices = indexByKey.get(key);
  if (indices) indices.push(index);
  else indexByKey.set(key, [index]);
};

export class KeywordAllocation {
  readonly #local;
  readonly #public;
  readonly #baseTokens = new Set<string>();
  readonly #emittedTokens: Set<string>;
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
    protocol: PublicProtocol = defaultPublicProtocol,
  ) {
    // Reserve the entire public width so a later public import cannot displace a local.
    this.#local = createTokenSequence(
      secret,
      (token) => token.length === publicTokenLengths[protocol],
    );
    this.#public = derivePublicToken(secret, protocol);
    this.#emittedTokens = isDev ? new Set() : this.#baseTokens;
  }

  setObjectChecks(id: string, graph?: ObjectPropertyGraph): void {
    const previous = this.#modules.get(id);
    if (previous) for (const check of previous) this.#removeCheck(check);

    if (!graph) return;
    const fixed = new Map<string, number[]>();
    const keywords = {
      local: new Map<string, number[]>(),
      public: new Map<string, number[]>(),
    };
    for (const [index, object] of graph.objects.entries()) {
      for (const name of object.fixed) addIndex(fixed, name, index);
      for (const { namespace, key } of object.keywords)
        addIndex(keywords[namespace], key, index);
    }
    const pending = new Set<PendingPropertyCheck>();
    for (const namespace of ['local', 'public'] as const) {
      for (const [key, objects] of keywords[namespace]) {
        const check = { id, namespace, key, graph, fixed, objects };
        const value = this.#values[namespace].get(key);
        if (value === undefined) pending.add(check);
        else verifyProperty(check, value);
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

    const base =
      namespace === 'raw'
        ? key
        : namespace === 'public'
          ? this.#public(key)
          : this.#local();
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

  *mapText(): Generator<string> {
    yield '{\n';
    for (const [index, namespace] of namespaces.entries()) {
      const values = this.#values[namespace];
      yield `  "${namespace}": {`;
      if (values.size) {
        let separator = '\n';
        for (const key of [...values.keys()].sort()) {
          yield `${separator}    ${JSON.stringify(key)}: ${JSON.stringify(values.get(key))}`;
          separator = ',\n';
        }
        yield '\n  ';
      }
      yield index === namespaces.length - 1 ? '}\n' : '},\n';
    }
    yield '}\n';
  }

  serialize(): string {
    return [...this.mapText()].join('');
  }
}
