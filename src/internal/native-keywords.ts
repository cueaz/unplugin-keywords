/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { NativeBuildContext } from 'unplugin';

import { KeywordAllocation } from './allocation.js';
import { PLUGIN_NAME } from './constants.js';
import { KeywordError } from './diagnostics.js';
import {
  checkForwardedProperties,
  type Forwarded,
} from './forwarded-properties.js';
import { KeywordGraph, type ModuleFacts } from './graph.js';
import { forEachInput } from './io.js';
import { type LateKeywords, verifyFinalKeywords } from './late-keywords.js';
import { type KeywordSnapshot, keywordSnapshot } from './model.js';
import { parseKeywordBinding, renderBinding } from './modules.js';
import { externalKeyword, isKeywordRequest } from './output-guards.js';
import { keywordCandidate, type transformWithBindings } from './transform.js';
import {
  KEYWORD_VIRTUAL_ID,
  type VirtualKeywords,
} from './virtual-keywords.js';
import { WatchAnalysis } from './watch-analysis.js';

export interface NativeCompilation {
  children?: readonly NativeCompilation[];
  errors: Error[];
  hooks: {
    afterProcessAssets: {
      tap(
        name: string,
        callback: (
          assets: Record<string, { source(): string | Uint8Array }>,
        ) => void,
      ): void;
    };
    stillValidModule: {
      tap(name: string, callback: (module: GraphModule) => void): void;
    };
    finishModules: {
      tap(name: string, callback: (modules: Iterable<object>) => void): void;
    };
  };
}

interface NativeModuleMetadata {
  identifier(): string;
  buildInfo?: { keywordFacts?: ModuleFacts | null };
}

interface GraphModule extends NativeModuleMetadata {
  originalSource?(): { source(): string | Uint8Array } | null;
}

interface BuildCompilation extends NativeCompilation {
  entries: ReadonlyMap<
    string,
    {
      dependencies: readonly object[];
      includeDependencies?: readonly object[];
    }
  >;
  moduleGraph: {
    getModule(dependency: object): GraphModule | null;
    getIncomingConnections(module: GraphModule): Iterable<{
      originModule?: GraphModule | null;
      dependency?: { request?: string } | null;
    }>;
    getOutgoingConnections(module: GraphModule): Iterable<{
      dependency?: { request?: string } | null;
      module: GraphModule | null;
    }>;
  };
  rebuildModule(
    module: GraphModule,
    callback: (error?: Error | null) => void,
  ): void;
}

const reachableModules = (
  compilation: BuildCompilation,
  visitRequest: (
    owner: GraphModule,
    module: GraphModule | null,
    request: string,
  ) => void,
) => {
  const graph = compilation.moduleGraph;
  const pending: GraphModule[] = [];
  const seen = new Map<string, GraphModule>();
  for (const entry of compilation.entries.values()) {
    for (const dependency of [
      ...entry.dependencies,
      ...(entry.includeDependencies ?? []),
    ]) {
      const module = graph.getModule(dependency);
      if (module) pending.push(module);
    }
  }
  while (pending.length) {
    const module = pending.pop()!;
    const id = module.identifier();
    if (seen.has(id)) continue;
    seen.set(id, module);
    for (const connection of graph.getOutgoingConnections(module)) {
      const target = connection.module;
      const request = connection.dependency?.request;
      if (typeof request === 'string') visitRequest(module, target, request);
      if (target) pending.push(target);
    }
  }
  return seen;
};

// Query only importers of forwarded keys. Native graphs can retain detached
// modules, so intersect incoming edges with this compilation's reachable set.
const checkNativeExports = async (
  { moduleGraph }: BuildCompilation,
  modules: ReadonlyMap<string, GraphModule>,
  plan: KeywordAllocation,
  roots: Map<string, Forwarded>,
) => {
  await checkForwardedProperties(plan, roots, (id) => {
    const module = modules.get(id);
    if (!module) return null;
    return {
      get code() {
        const value = module.originalSource?.()?.source();
        return value === undefined
          ? null
          : typeof value === 'string'
            ? value
            : Buffer.from(value).toString();
      },
      get importedIds() {
        const imports = new Map<string, string>();
        for (const edge of moduleGraph.getOutgoingConnections(module)) {
          const request = edge.dependency?.request;
          if (edge.module && typeof request === 'string')
            imports.set(request, edge.module.identifier());
        }
        return imports;
      },
      get importers() {
        const parents = new Set<string>();
        for (const edge of moduleGraph.getIncomingConnections(module)) {
          const parent = edge.originModule?.identifier();
          if (
            parent &&
            modules.has(parent) &&
            typeof edge.dependency?.request === 'string'
          )
            parents.add(parent);
        }
        return [...parents];
      },
    };
  });
};

// A JS data module has no filesystem identity or watcher. The transform
// replaces its empty body before parsing, including in child compilations.
export const nativeResource = /^data:,\/\/v([0-9a-f]{40})$/;

interface Factory {
  hooks: {
    resolve: {
      tap(name: string, callback: (data: { request: string }) => void): void;
    };
    resolveForScheme: {
      for(scheme: string): {
        tap(
          name: string,
          callback: (data: { resource: string; path?: string }) => void,
        ): void;
      };
    };
  };
}

export interface NativeCompiler {
  context: string;
  outputPath: string;
  webpack: {
    ExternalModule: abstract new (...args: never[]) => { userRequest?: string };
  };
  hooks: {
    shouldEmit: {
      tap(
        options: { name: string; stage: number },
        listener: (compilation: NativeCompilation) => false | undefined,
      ): void;
    };
    compilation: {
      tap(
        name: string,
        callback: (
          compilation: NativeCompilation,
          params: { normalModuleFactory: Factory },
        ) => void,
      ): void;
    };
    finishMake: {
      tapPromise(
        options: { name: string; stage: number },
        callback: (compilation: BuildCompilation) => Promise<void>,
      ): void;
    };
  };
}

const guardNativeOutputs = (
  compiler: NativeCompiler,
  verifyMap: () => void,
  blocked: WeakSet<object>,
): void => {
  const { ExternalModule } = compiler.webpack;
  compiler.hooks.shouldEmit.tap(
    { name: PLUGIN_NAME, stage: -2_147_483_648 },
    (compilation) => {
      const pending = [compilation];
      while (pending.length) {
        const current = pending.pop()!;
        if (blocked.has(current)) return false;
        pending.push(...(current.children ?? []));
      }
      return undefined;
    },
  );

  const report = (compilation: NativeCompilation, error: KeywordError) => {
    blocked.add(compilation);
    compilation.errors.push(error);
  };

  compiler.hooks.compilation.tap(PLUGIN_NAME, (compilation) => {
    verifyMap();
    compilation.hooks.afterProcessAssets.tap(PLUGIN_NAME, (assets) => {
      for (const [name, asset] of Object.entries(assets)) {
        if (!/\.(?:[cm]?js|html)(?:$|\?)/.test(name)) continue;
        try {
          const source = asset.source();
          verifyFinalKeywords(
            typeof source === 'string'
              ? source
              : Buffer.from(source).toString(),
          );
        } catch (error) {
          if (!(error instanceof KeywordError)) throw error;
          report(compilation, error);
          return;
        }
      }
    });
    compilation.hooks.finishModules.tap(PLUGIN_NAME, (modules) => {
      for (const module of modules) {
        if (
          module instanceof ExternalModule &&
          typeof module.userRequest === 'string' &&
          isKeywordRequest(module.userRequest)
        ) {
          report(compilation, externalKeyword());
          return;
        }
      }
    });
  });
};

interface CompilationKeywords {
  plan: KeywordAllocation;
  sources: Map<string, string>;
  declarations?: Map<string, KeywordSnapshot>;
  active?: Set<string>;
  finalized: boolean;
}

export class NativeKeywordBuild {
  readonly #compilations = new WeakMap<object, CompilationKeywords>();
  readonly #watch = new WeakMap<object, WatchAnalysis>();
  // A module can return from the host's memory cache after leaving the
  // active graph. Keep restoration data only as long as its buildInfo lives.
  readonly #cached = new WeakMap<object, Map<string, string>>();
  readonly #blocked = new WeakSet<object>();

  constructor(
    private readonly secret: string,
    private readonly isDev: boolean,
    private readonly virtualKeywords: VirtualKeywords,
    private readonly late: LateKeywords,
  ) {}

  #state(compilation: object): CompilationKeywords {
    let state = this.#compilations.get(compilation);
    if (!state) {
      state = {
        plan: new KeywordAllocation(this.secret, this.isDev),
        sources: new Map(),
        finalized: false,
      };
      this.#compilations.set(compilation, state);
    }
    return state;
  }

  allocation(compilation: object): KeywordAllocation {
    return this.#state(compilation).plan;
  }

  // Persistent caches must not persist opaque requests, but the same watch
  // compiler can still reuse the pure transform across its compilations.
  #analysis(compiler: object): WatchAnalysis {
    let cache = this.#watch.get(compiler);
    if (!cache) {
      cache = new WatchAnalysis();
      this.#watch.set(compiler, cache);
    }
    return cache;
  }

  transform(
    native: Extract<NativeBuildContext, { framework: 'webpack' | 'rspack' }>,
    code: string,
    run: () => ReturnType<typeof transformWithBindings>,
  ) {
    const { compiler, loaderContext } = native;
    const module = loaderContext?._module as NativeModuleMetadata | undefined;
    const cache = compiler.options.cache;
    const memory = typeof cache === 'object' && cache?.type === 'memory';
    const result =
      compiler.watchMode && !memory && module && keywordCandidate.test(code)
        ? this.#analysis(compiler).transform(module.identifier(), code, run)
        : run();
    const metadata = module?.buildInfo;
    if (metadata) this.#cached.delete(metadata);
    // Rspack retains custom buildInfo fields across rebuilds. Invalidate
    // the previous facts when the final keyword disappears.
    if (!result) {
      if (metadata?.keywordFacts) metadata.keywordFacts = null;
      return null;
    }
    if (metadata)
      metadata.keywordFacts = {
        keywordInventory: keywordSnapshot(result.keywords),
        keywordForwarded: result.forwarded,
        keywordObjectGraph: result.objectChecks ?? null,
      };
    // Opaque virtual bindings are valid only inside this compiler instance.
    if (!metadata || !memory) loaderContext?.cacheable(false);
    return { code: result.code, map: result.map };
  }

  // Emit runs on the owning compiler after child compilations have finished.
  // A child must never evict another compilation's bindings.
  finish(compilation: NativeCompilation): Map<string, KeywordSnapshot> {
    const root = this.#compilations.get(compilation);
    if (root?.active && root.declarations && !compilation.children?.length) {
      this.virtualKeywords.retain(root.active);
      return root.declarations;
    }
    const active = new Set<string>();
    const combined = new Map<string, KeywordSnapshot>();
    const pending = [compilation];
    let index = 0;
    while (pending.length) {
      const current = pending.pop()!;
      const state = this.#compilations.get(current);
      if (state?.active) for (const id of state.active) active.add(id);
      const modules = state?.declarations;
      if (modules) {
        for (const [id, keys] of modules) combined.set(`${index}\0${id}`, keys);
      }
      index++;
      pending.push(...(current.children ?? []));
    }
    this.virtualKeywords.retain(active);
    return combined;
  }

  block(compilation: object): void {
    this.#blocked.add(compilation);
  }

  render(compilation: object, digest: string): string | null {
    const id = `\0m/v${digest}`;
    const route = this.virtualKeywords.get(id);
    if (!route) return null;
    const { plan, sources, finalized } = this.#state(compilation);
    const source = finalized
      ? renderBinding(route, (namespace, key) =>
          JSON.stringify(plan.value(namespace, key)),
        )
      : (sources.get(id) ??
        renderBinding(route, (namespace, key) =>
          namespace === 'local'
            ? this.late.expression(key)
            : JSON.stringify(plan.fixedValue(namespace, key)),
        ));
    sources.set(id, source);
    return source;
  }

  #resolve(request: string): string {
    if (KEYWORD_VIRTUAL_ID.test(request)) {
      if (!this.virtualKeywords.get(request)) throw externalKeyword();
      return request;
    }
    const binding = parseKeywordBinding(request, this.isDev);
    if (!binding) throw externalKeyword();
    return this.virtualKeywords.resolve(request, binding);
  }

  register(compiler: NativeCompiler, verifyMap: () => void): void {
    guardNativeOutputs(compiler, verifyMap, this.#blocked);
    compiler.hooks.compilation.tap(
      PLUGIN_NAME,
      (compilation, { normalModuleFactory }) => {
        compilation.hooks.stillValidModule.tap(PLUGIN_NAME, (module) => {
          const cached = module.buildInfo && this.#cached.get(module.buildInfo);
          if (!cached) return;
          for (const [id, specifier] of cached) {
            if (
              !this.virtualKeywords.get(id) &&
              !this.virtualKeywords.restore(specifier, id, this.isDev)
            )
              throw externalKeyword();
          }
        });
        const { resolve, resolveForScheme } = normalModuleFactory.hooks;
        resolve.tap(PLUGIN_NAME, (data) => {
          if (!isKeywordRequest(data.request)) return;
          const id = this.#resolve(data.request);
          data.request = `data:,//v${id.slice(4)}`;
        });
        // webpack matches loader rules against path, which data URLs normally lack.
        resolveForScheme.for('data').tap(PLUGIN_NAME, (data) => {
          const match = nativeResource.exec(data.resource);
          if (match && this.virtualKeywords.get(`\0m/v${match[1]}`))
            data.path = data.resource;
        });
      },
    );
    compiler.hooks.finishMake.tapPromise(
      { name: PLUGIN_NAME, stage: 2_147_483_647 },
      async (compilation) => {
        const state = this.#state(compilation);
        const { plan, sources } = state;
        const graph = new KeywordGraph(plan);
        const leaves = new Map<string, GraphModule>();
        try {
          const modules = reachableModules(
            compilation,
            (owner, target, request) => {
              // Graph dependencies retain the original specifier after resolution.
              if (!isKeywordRequest(request)) return;
              if (!target || target instanceof compiler.webpack.ExternalModule)
                throw externalKeyword();
              const id = this.#resolve(request);
              if (owner.buildInfo && KEYWORD_VIRTUAL_ID.test(request)) {
                let routes = this.#cached.get(owner.buildInfo);
                if (!routes) {
                  routes = new Map();
                  this.#cached.set(owner.buildInfo, routes);
                }
                routes.set(id, this.virtualKeywords.specifier(id)!);
              }
              if (leaves.has(id)) return;
              leaves.set(id, target);
              graph.binding(this.virtualKeywords.get(id)!);
            },
          );
          for (const module of modules.values()) {
            const facts = module.buildInfo?.keywordFacts;
            if (facts) graph.module(module.identifier(), facts);
          }
          this.#watch.get(compiler)?.retain(graph.declarations);
          if (graph.forwarded.size)
            await checkNativeExports(
              compilation,
              modules,
              plan,
              graph.forwarded,
            );
          plan.complete(graph.runtime, 'prefix');
          state.active = new Set(leaves.keys());
          state.declarations = graph.declarations;
          state.finalized = true;
          await forEachInput(leaves, async ([id, module]) => {
            const source = renderBinding(
              this.virtualKeywords.get(id)!,
              (namespace, key) => JSON.stringify(plan.value(namespace, key)),
            );
            const existing =
              sources.get(id) ?? module.originalSource?.()?.source();
            if (existing?.toString() === source) return undefined;
            return new Promise<void>((resolve, reject) => {
              compilation.rebuildModule(module, (error) => {
                if (error) reject(error);
                else if (sources.get(id) !== source) reject(externalKeyword());
                else resolve();
              });
            });
          });
        } catch (error) {
          this.#watch.get(compiler)?.retain();
          if (!(error instanceof KeywordError)) throw error;
          this.block(compilation);
          compilation.errors.push(error);
        }
      },
    );
  }
}
