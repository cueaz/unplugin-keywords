/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { DEBUG_SEPARATOR, PUBLIC_TOKEN_LENGTH } from './constants.js';
import { KeywordError } from './diagnostics.js';
import {
  canUseLocalToken,
  createHasher,
  createTokenSequence,
  keywordDigest,
  localTokenPrefixes,
} from './hash.js';
import {
  type KeywordSet,
  type Namespace,
  namespaces,
  type ObjectKeyword,
  type ObjectPropertyGraph,
} from './model.js';

export const KEYWORD_MAP_HEADER =
  '{\n  "format": "unplugin-keywords/key-map",\n';

const debugSuffix = (key: string): string =>
  key.replace(
    /[^A-Za-z0-9_.-]/g,
    (unit) => `~${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

interface PendingPropertyCheck extends ObjectKeyword {
  readonly constraint: number;
  readonly id: string;
  readonly graph: ObjectPropertyGraph;
  readonly fixed: ReadonlyMap<string, readonly number[]>;
  readonly objects: readonly number[];
}

const propertyCollision = (
  { graph, fixed, objects }: PendingPropertyCheck,
  value: string,
) => {
  const fromFixed = fixed.get(value);
  if (!fromFixed) return;

  const withKeyword = new Set(objects);
  for (const index of withKeyword)
    for (const destination of graph.objects[index]!.spreadInto)
      withKeyword.add(destination);
  const withFixed = new Set(fromFixed);
  for (const index of withFixed) {
    const { file, line, column, spreadInto } = graph.objects[index]!;
    if (withKeyword.has(index))
      return {
        file: file ?? graph.file,
        ...(line !== undefined && { line, column: column ?? 0 }),
      };
    for (const destination of spreadInto) withFixed.add(destination);
  }
  return undefined;
};

const verifyProperty = (check: PendingPropertyCheck, value: string): void => {
  const location = propertyCollision(check, value);
  if (location)
    throw new KeywordError(
      'COLLISION',
      'A generated keyword and a fixed key produce the same property on one object.',
      { location },
    );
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
  readonly #debugTokens = new Set<string>();
  readonly #skipped = new Set<string>();
  #nextConstraint = 0;
  #skippedRevision = 0;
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
  #complete = false;

  constructor(
    private readonly secret: string,
    private readonly isDev: boolean,
  ) {
    // Reserve the entire public width so a later public import cannot displace a local.
    this.#local = createTokenSequence(
      secret,
      (token) => token.length === PUBLIC_TOKEN_LENGTH,
    );
    this.#public = createHasher(secret);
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
    const constraints = new Map<string, number>();
    for (const namespace of ['local', 'public'] as const) {
      for (const [key, objects] of keywords[namespace]) {
        const signature = objects.join(',');
        let constraint = constraints.get(signature);
        if (constraint === undefined) {
          constraint = this.#nextConstraint++;
          constraints.set(signature, constraint);
        }
        const check = { constraint, id, namespace, key, graph, fixed, objects };
        const value = this.#values[namespace].get(key);
        if (value !== undefined) {
          verifyProperty(check, value);
          verifyProperty(check, this.#debug(namespace, key, value));
        }
        if (this.#complete) continue;
        let siblings = this.#properties[namespace].get(key);
        if (!siblings) {
          siblings = new Set();
          this.#properties[namespace].set(key, siblings);
        }
        siblings.add(check);
        let module = this.#modules.get(id);
        if (!module) {
          module = new Set();
          this.#modules.set(id, module);
        }
        module.add(check);
      }
    }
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
    let first: ReturnType<typeof propertyCollision>;
    for (const check of checks) {
      for (const token of [value, this.#debug(namespace, key, value)]) {
        const location = propertyCollision(check, token);
        if (
          location &&
          (!first ||
            location.file < first.file ||
            (location.file === first.file &&
              (location.line ?? 0) < (first.line ?? 0)) ||
            (location.file === first.file &&
              location.line === first.line &&
              (location.column ?? 0) < (first.column ?? 0)))
        )
          first = location;
      }
    }
    if (first)
      throw new KeywordError(
        'COLLISION',
        'A generated keyword and a fixed key produce the same property on one object.',
        { location: first },
      );
  }

  #debug(namespace: Namespace, key: string, base: string): string {
    return namespace === 'raw'
      ? base
      : `${base}${DEBUG_SEPARATOR}${debugSuffix(key)}`;
  }

  #emitted(namespace: Namespace, key: string, base: string): string {
    return this.isDev ? this.#debug(namespace, key, base) : base;
  }

  fixedValue(namespace: Exclude<Namespace, 'local'>, key: string): string {
    return this.#emitted(
      namespace,
      key,
      namespace === 'raw' ? key : this.#public(key),
    );
  }

  #canAssign(key: string, base: string): boolean {
    const debug = this.#debug('local', key, base);
    if (this.#baseTokens.has(base) || this.#debugTokens.has(debug))
      return false;
    const checks = this.#properties.local.get(key);
    if (checks)
      for (const check of checks)
        if (propertyCollision(check, base) || propertyCollision(check, debug))
          return false;
    return true;
  }

  complete(
    keys: KeywordSet,
    strategy: 'counter' | 'prefix',
    runtimeLocals?: ReadonlySet<string>,
  ): void {
    for (const key of [...keys.raw].sort()) this.value('raw', key);
    for (const key of [...keys.public].sort()) this.value('public', key);
    if (strategy === 'prefix') this.#assignPrefixes(keys.local);
    else {
      // Proofs belong to this finalized graph only. Removing a skipped token
      // preserves a proof, adding one invalidates it for every other group.
      const exclusions = new Map<string, number>();
      // A purely type-level local must not renumber application properties.
      const sorted = [...keys.local].sort();
      if (runtimeLocals)
        for (const key of sorted)
          if (runtimeLocals.has(key)) this.#allocate(key, exclusions);
      for (const key of sorted)
        if (!runtimeLocals?.has(key)) this.#allocate(key, exclusions);
    }
    this.#complete = true;
    this.#modules.clear();
    this.#properties.local.clear();
    this.#properties.public.clear();
    this.#skipped.clear();
  }

  addLocal(key: string): string {
    return this.#allocate(key);
  }

  #allocate(key: string, exclusions?: Map<string, number>): string {
    const current = this.#values.local.get(key);
    if (current !== undefined) return this.#emitted('local', key, current);
    if (this.#complete)
      throw new KeywordError(
        'INVALID_MODULE',
        'Cannot extend a finalized allocation.',
      );
    const checks = this.#properties.local.get(key);
    const group =
      exclusions && checks
        ? Array.from(checks, (check) => check.constraint).join(',')
        : undefined;
    let reusable = group !== undefined;
    const rejectedByShape = (candidate: string) => {
      if (checks)
        for (const check of checks)
          if (propertyCollision(check, candidate)) return true;
      return false;
    };
    if (
      group === undefined ||
      exclusions?.get(group) !== this.#skippedRevision
    ) {
      for (const candidate of this.#skipped) {
        if (this.#baseTokens.has(candidate)) this.#skipped.delete(candidate);
        else if (this.#canAssign(key, candidate)) {
          this.#skipped.delete(candidate);
          return this.#save('local', key, candidate);
        } else if (reusable && !rejectedByShape(candidate)) {
          // A debug suffix depends on the individual keyword.
          reusable = false;
        }
      }
    }
    for (;;) {
      const candidate = this.#local();
      if (this.#canAssign(key, candidate)) {
        if (reusable && group !== undefined)
          exclusions?.set(group, this.#skippedRevision);
        return this.#save('local', key, candidate);
      }
      if (!this.#baseTokens.has(candidate)) {
        this.#skipped.add(candidate);
        this.#skippedRevision++;
        if (reusable && !rejectedByShape(candidate)) reusable = false;
      }
    }
  }

  retainLocals(previous: KeywordAllocation, keys: ReadonlySet<string>): void {
    for (const [key, candidate] of previous.#values.local) {
      if (
        keys.has(key) &&
        !this.#values.local.has(key) &&
        this.#canAssign(key, candidate)
      )
        this.#save('local', key, candidate);
    }
  }

  retainBindings(previous: KeywordAllocation, keys: KeywordSet): void {
    for (const namespace of namespaces) {
      for (const key of keys[namespace]) {
        if (this.#values[namespace].has(key)) continue;
        const value = previous.#values[namespace].get(key);
        if (value === undefined)
          throw new KeywordError(
            'INVALID_MODULE',
            'A previously published keyword is missing from its allocation.',
          );
        this.#save(namespace, key, value);
      }
    }
  }

  #assignPrefixes(keys: Set<string>): void {
    type Candidate = { key: string; priority: string; next: () => string };
    const owners = new Map<string, Candidate>();
    for (const key of keys) {
      if (this.#values.local.has(key)) continue;
      const priority = keywordDigest(this.secret, 'local/v3', key);
      let candidate = { key, priority, next: localTokenPrefixes(priority) };
      for (;;) {
        const token = candidate.next();
        if (!canUseLocalToken(token) || !this.#canAssign(candidate.key, token))
          continue;
        const owner = owners.get(token);
        if (!owner) {
          owners.set(token, candidate);
          break;
        }
        if (
          candidate.priority < owner.priority ||
          (candidate.priority === owner.priority && candidate.key < owner.key)
        ) {
          owners.set(token, candidate);
          candidate = owner;
        }
      }
    }
    for (const [token, { key }] of owners) this.#save('local', key, token);
  }

  value(namespace: Namespace, key: string): string {
    const values = this.#values[namespace];
    const cached = values.get(key);
    if (cached !== undefined) return this.#emitted(namespace, key, cached);

    if (this.#complete)
      throw new KeywordError(
        'INVALID_MODULE',
        'A keyword was discovered after the build had finalized its keys.',
      );
    const base =
      namespace === 'raw'
        ? key
        : namespace === 'public'
          ? this.#public(key)
          : this.#local();
    return this.#save(namespace, key, base);
  }

  #save(namespace: Namespace, key: string, base: string): string {
    const debug = this.#debug(namespace, key, base);
    if (this.#baseTokens.has(base) || this.#debugTokens.has(debug)) {
      throw new KeywordError(
        'COLLISION',
        'Two keyword bindings produce the same property. The build cannot preserve both values.',
      );
    }

    this.#verifyObjects(namespace, key, base);
    this.#baseTokens.add(base);
    this.#debugTokens.add(debug);
    this.#values[namespace].set(key, base);
    return this.#emitted(namespace, key, base);
  }

  *mapText(): Generator<string> {
    yield KEYWORD_MAP_HEADER;
    for (const [index, namespace] of namespaces.entries()) {
      const values = this.#values[namespace];
      yield `  "${namespace}": {`;
      if (values.size) {
        let separator = '\n';
        for (const key of [...values.keys()].sort()) {
          yield `${separator}    ${JSON.stringify(key)}: ${JSON.stringify(this.#emitted(namespace, key, values.get(key)!))}`;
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
