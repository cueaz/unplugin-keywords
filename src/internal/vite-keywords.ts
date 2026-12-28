/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';

import type { ResolvedConfig, ViteDevServer } from 'vite';

import { KeywordAllocation } from './allocation.js';
import { KeywordError } from './diagnostics.js';
import {
  emptyKeywords,
  type KeywordSet,
  mergeKeywords,
  namespaces,
  type ObjectPropertyGraph,
} from './model.js';
import { addBinding, type KeywordBinding, renderBinding } from './modules.js';
import {
  decodeDevelopmentId,
  encodeDevelopmentId,
} from './vite-development-id.js';

interface ModuleKeywords {
  readonly runtimeKeywords: KeywordSet;
  readonly objectChecks: ObjectPropertyGraph | undefined;
}

const retryTransform = () =>
  new Error(
    'Keyword allocation changed. Retry in the new development runtime.',
  );

const RELOAD_BROWSER = `globalThis.location?.reload?.();\nthrow new Error('Keyword allocation changed. Reload to continue.');\n`;

export class ViteKeywords {
  readonly generation = randomUUID();
  readonly #modules: Map<string, ModuleKeywords>;
  readonly #byFile = new Map<string, Set<string>>();
  readonly #published = emptyKeywords();
  #allocation: KeywordAllocation;
  #needsValidation: boolean;
  #diagnostic: KeywordError | undefined;
  #restartFailure: KeywordError | undefined;
  #revision = 0;

  constructor(
    private readonly session: DevKeywordSession,
    private readonly name: string,
    previous?: ViteKeywords,
    allocation?: KeywordAllocation,
  ) {
    this.#modules = new Map(previous ? previous.#modules : undefined);
    for (const id of this.#modules.keys()) this.#track(id);
    this.#allocation =
      allocation ??
      (previous ? previous.#allocation : session.createAllocation());
    this.#needsValidation =
      !allocation && !!previous && previous.#needsValidation;
    this.#diagnostic =
      !allocation && previous ? previous.#diagnostic : undefined;
  }

  ensureActive(): void {
    this.session.ensureActive();
  }

  get revision(): number {
    return this.#revision;
  }

  rejectRestart(error: unknown, revision: number): void {
    if (revision === this.#revision)
      this.#restartFailure = new KeywordError(
        'COLLISION',
        'Vite could not restart after a keyword allocation changed.',
        { cause: error },
      );
  }

  #addFixedKeys(allocation: KeywordAllocation, keys: KeywordSet): void {
    for (const namespace of ['raw', 'public'] as const)
      for (const key of [...keys[namespace]].sort())
        allocation.value(namespace, key);
  }

  #fixedPlan(keys: KeywordSet): KeywordAllocation {
    const allocation = this.session.createAllocation();
    for (const [id, { objectChecks }] of this.#modules)
      allocation.setObjectChecks(id, objectChecks);
    try {
      this.#addFixedKeys(allocation, keys);
    } catch (error) {
      if (error instanceof KeywordError) this.#diagnostic = error;
      throw error;
    }
    return allocation;
  }

  #recover(): void {
    if (this.#restartFailure) throw this.#restartFailure;
    this.#needsValidation = true;
    const keys = mergeKeywords(
      Array.from(
        this.#modules.values(),
        ({ runtimeKeywords }) => runtimeKeywords,
      ),
    );
    let allocation = this.#fixedPlan(keys);
    let rotate = false;
    try {
      allocation.retainBindings(this.#allocation, this.#published);
    } catch (error) {
      if (!(error instanceof KeywordError) || error.code !== 'COLLISION')
        throw error;
      allocation = this.#fixedPlan(keys);
      rotate = true;
    }
    allocation.retainLocals(this.#allocation, keys.local);
    for (const key of [...keys.local].sort()) allocation.addLocal(key);
    if (rotate) {
      this.session.restart(this.name, allocation);
      throw retryTransform();
    }
    this.#allocation = allocation;
    this.#needsValidation = false;
    this.#diagnostic = undefined;
  }

  #track(id: string): void {
    const file = id.split('?')[0]!;
    let ids = this.#byFile.get(file);
    if (!ids) {
      ids = new Set();
      this.#byFile.set(file, ids);
    }
    ids.add(id);
  }

  record(id: string, facts?: ModuleKeywords): void {
    this.ensureActive();
    if (
      facts &&
      namespaces.some((namespace) => facts.runtimeKeywords[namespace].size)
    ) {
      this.#modules.set(id, facts);
      this.#track(id);
    } else {
      if (!this.#modules.delete(id)) return;
      const file = id.split('?')[0]!;
      const ids = this.#byFile.get(file);
      ids?.delete(id);
      if (!ids?.size) this.#byFile.delete(file);
    }
    if (this.#needsValidation) {
      this.#recover();
      return;
    }
    try {
      this.#allocation.setObjectChecks(id, facts?.objectChecks);
      if (facts) {
        this.#addFixedKeys(this.#allocation, facts.runtimeKeywords);
        for (const key of facts.runtimeKeywords.local)
          this.#allocation.addLocal(key);
      }
    } catch (error) {
      if (!(error instanceof KeywordError) || error.code !== 'COLLISION')
        throw error;
      this.#recover();
    }
  }

  removeFile(file: string): void {
    this.session.invalidateSuccessor(this.name, file);
    const ids = this.#byFile.get(file);
    if (!ids) return;
    this.#revision++;
    this.#restartFailure = undefined;
    for (const id of ids) {
      this.#modules.delete(id);
      this.#allocation.setObjectChecks(id);
    }
    this.#byFile.delete(file);
    this.#diagnostic = undefined;
  }

  render(route: KeywordBinding, browser: boolean): string {
    this.ensureActive();
    if (this.#diagnostic) throw this.#diagnostic;
    if (this.#needsValidation) this.#recover();
    const source = renderBinding(route, (namespace, key) =>
      JSON.stringify(
        namespace === 'local'
          ? this.#allocation.addLocal(key)
          : this.#allocation.value(namespace, key),
      ),
    );
    addBinding(this.#published, route);
    return browser ? this.#browserGuard() + source : source;
  }

  developmentId(specifier: string): string {
    return encodeDevelopmentId(
      this.session.routes,
      this.#realm(),
      this.generation,
      specifier,
    );
  }

  renderDevelopmentId(id: string, browser: boolean): string {
    this.ensureActive();
    const { generation, binding } = decodeDevelopmentId(
      this.session.routes,
      this.#realm(),
      id,
    );
    if (generation === this.generation) return this.render(binding, browser);
    if (!browser) throw retryTransform();
    // Preserve the import's export names so ESM can link and run the reload.
    return RELOAD_BROWSER + renderBinding(binding, () => 'void 0');
  }

  #realm(): string {
    return `${this.session.id}/${this.name}`;
  }

  #browserGuard(): string {
    const realm = JSON.stringify(this.#realm());
    const generation = JSON.stringify(this.generation);
    return `const g = Symbol.for(${realm});
globalThis[g] ??= ${generation};
if (globalThis[g] !== ${generation}) {
${RELOAD_BROWSER}}
`;
  }
}

interface Restart {
  readonly previousConfig: ResolvedConfig;
  readonly successor: DevKeywordSession;
}

const restartContext = new AsyncLocalStorage<Restart>();

// Vite reuses inlineConfig when restarting the same server.
const serverRoutes = new WeakMap<
  ResolvedConfig['inlineConfig'],
  Map<string, string>
>();

export class DevKeywordSession {
  readonly #environments = new Map<string, ViteKeywords>();
  #server: ViteDevServer | undefined;
  #successor: DevKeywordSession | undefined;
  transitioning = false;

  constructor(
    private readonly secret: string,
    readonly id: string,
    readonly routes: Map<string, string>,
  ) {}

  static create(config: ResolvedConfig, secret: string): DevKeywordSession {
    let routes = serverRoutes.get(config.inlineConfig);
    if (!routes) {
      routes = new Map();
      serverRoutes.set(config.inlineConfig, routes);
    }
    const transfer = restartContext.getStore();
    return transfer &&
      transfer.previousConfig !== config &&
      transfer.previousConfig.root === config.root &&
      transfer.successor.secret === secret
      ? transfer.successor
      : new DevKeywordSession(
          secret,
          createHash('sha256')
            .update(JSON.stringify([config.root, config.base]))
            .digest('hex'),
          routes,
        );
  }

  createAllocation(): KeywordAllocation {
    return new KeywordAllocation(this.secret, true);
  }

  environment(name: string): ViteKeywords {
    let environment = this.#environments.get(name);
    if (!environment) {
      environment = new ViteKeywords(this, name);
      this.#environments.set(name, environment);
    }
    return environment;
  }

  connect(server: ViteDevServer): void {
    this.#server = server;
  }

  ensureActive(): void {
    if (this.transitioning) throw retryTransform();
  }

  invalidateSuccessor(environment: string, file: string): void {
    const successor = this.#successor;
    if (successor) successor.#environments.get(environment)?.removeFile(file);
  }

  restart(name: string, allocation: KeywordAllocation): void {
    const server = this.#server;
    if (!server || this.transitioning) throw retryTransform();
    const affected = this.environment(name);
    const revision = affected.revision;
    this.transitioning = true;
    const successor = new DevKeywordSession(this.secret, this.id, this.routes);
    this.#successor = successor;
    for (const [key, environment] of this.#environments)
      successor.#environments.set(
        key,
        new ViteKeywords(
          successor,
          key,
          environment,
          key === name ? allocation : undefined,
        ),
      );
    const previousConfig = server.config;
    // The active transform must return before Vite can close its plugin container.
    setImmediate(async () => {
      try {
        if (server.config !== previousConfig) return;
        await restartContext.run({ previousConfig, successor }, () =>
          server.restart(),
        );
        if (!successor.#server || server.config === previousConfig)
          throw new Error('Vite did not accept the new keyword allocation.');
      } catch (error) {
        this.transitioning = server.config !== previousConfig;
        affected.rejectRestart(error, revision);
        server.config.logger.error(String(error));
      } finally {
        this.#successor = undefined;
      }
    });
  }
}
