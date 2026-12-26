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
import {
  type KeywordBinding,
  parseKeywordBinding,
  renderBinding,
} from './modules.js';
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
    finishModules: {
      tap(name: string, callback: (modules: Iterable<object>) => void): void;
    };
  };
}

interface NativeModuleMetadata {
  identifier(): string;
  buildInfo?: { keywordFacts?: ModuleFacts | null; keywordVirtual?: boolean };
}

interface GraphModule extends NativeModuleMetadata {
  readonly resource?: string;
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

const reachableModules = function* (
  compilation: BuildCompilation,
  visitRequest: (module: GraphModule | null, request: string) => void,
) {
  const graph = compilation.moduleGraph;
  const pending: GraphModule[] = [];
  const seen = new Set<string>();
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
    seen.add(id);
    yield module;
    for (const connection of graph.getOutgoingConnections(module)) {
      const target = connection.module;
      const request = connection.dependency?.request;
      if (typeof request === 'string') visitRequest(target, request);
      if (target) pending.push(target);
    }
  }
};

// Build the reverse edges only for compilations that actually forward keys.
// Resolve against the compilation's dependency requests, including loader aliases.
const checkNativeExports = async (
  compilation: BuildCompilation,
  plan: KeywordAllocation,
  roots: Map<string, Forwarded>,
) => {
  const graph = new Map<
    string,
    { module: GraphModule; imports: Map<string, string> }
  >();
  const importers = new Map<string, Set<string>>();
  for (const module of reachableModules(compilation, () => {})) {
    const id = module.identifier();
    const imports = new Map<string, string>();
    graph.set(id, { module, imports });
    for (const edge of compilation.moduleGraph.getOutgoingConnections(module)) {
      const request = edge.dependency?.request;
      if (!edge.module || typeof request !== 'string') continue;
      const target = edge.module.identifier();
      imports.set(request, target);
      let parents = importers.get(target);
      if (!parents) {
        parents = new Set();
        importers.set(target, parents);
      }
      parents.add(id);
    }
  }
  await checkForwardedProperties(
    plan,
    roots,
    (id) => {
      const entry = graph.get(id);
      if (!entry) return null;
      return {
        get code() {
          const value = entry.module.originalSource?.()?.source();
          return value === undefined
            ? null
            : typeof value === 'string'
              ? value
              : Buffer.from(value).toString();
        },
        importedIds: [...entry.imports.values()],
        importers: [...(importers.get(id) ?? [])],
      };
    },
    async (request, id) => graph.get(id)?.imports.get(request),
  );
};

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
        callback: (compilation: NativeCompilation) => void,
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
  virtualFiles?: Set<string>;
  finalized: boolean;
}

export class NativeKeywordBuild {
  readonly #compilations = new WeakMap<object, CompilationKeywords>();
  readonly #watch = new WeakMap<object, WatchAnalysis>();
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

  declarations(compilation: NativeCompilation): Map<string, KeywordSnapshot> {
    const root = this.#compilations.get(compilation)?.declarations;
    if (root && !compilation.children?.length) return root;
    const combined = new Map<string, KeywordSnapshot>();
    const pending = [compilation];
    let index = 0;
    while (pending.length) {
      const current = pending.pop()!;
      const modules = this.#compilations.get(current)?.declarations;
      if (modules) {
        for (const [id, keys] of modules) combined.set(`${index}\0${id}`, keys);
      }
      index++;
      pending.push(...(current.children ?? []));
    }
    return combined;
  }

  // Webpack includes virtual resources in the physical watch list. Polling
  // then repeatedly reports them deleted. Only the importing files can change
  // their contents. Leave real sources and other plugins' resources alone.
  removeVirtualFiles(compilation: {
    fileDependencies: { delete(path: string): unknown };
  }): void {
    const virtual = this.#compilations.get(compilation)?.virtualFiles;
    if (virtual)
      for (const path of virtual) compilation.fileDependencies.delete(path);
  }

  block(compilation: object): void {
    this.#blocked.add(compilation);
  }

  render(
    compilation: object,
    id: string,
    route: KeywordBinding,
    loader?: { _module?: NativeModuleMetadata },
  ): string {
    if (loader?._module?.buildInfo)
      loader._module.buildInfo.keywordVirtual = true;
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

  register(compiler: NativeCompiler, verifyMap: () => void): void {
    guardNativeOutputs(compiler, verifyMap, this.#blocked);
    compiler.hooks.finishMake.tapPromise(
      { name: PLUGIN_NAME, stage: 2_147_483_647 },
      async (compilation) => {
        const state = this.#state(compilation);
        const { plan, sources } = state;
        const graph = new KeywordGraph(plan);
        const leaves = new Map<string, GraphModule>();
        try {
          const modules = reachableModules(compilation, (target, request) => {
            // Graph dependencies retain the original specifier after resolution.
            let id = request;
            if (!KEYWORD_VIRTUAL_ID.test(request)) {
              if (!isKeywordRequest(request)) return;
              const route = parseKeywordBinding(request, this.isDev);
              if (!route) throw externalKeyword();
              id = this.virtualKeywords.resolve(request, route);
            }
            const route = this.virtualKeywords.get(id);
            if (
              !route ||
              !target ||
              target instanceof compiler.webpack.ExternalModule
            )
              throw externalKeyword();
            if (target.resource && target.buildInfo?.keywordVirtual) {
              state.virtualFiles ??= new Set();
              state.virtualFiles.add(target.resource);
            }
            if (leaves.has(id)) return;
            leaves.set(id, target);
            graph.binding(route);
          });
          for (const module of modules) {
            const facts = module.buildInfo?.keywordFacts;
            if (facts) graph.module(module.identifier(), facts);
          }
          this.#watch.get(compiler)?.retain(graph.declarations);
          if (graph.forwarded.size)
            await checkNativeExports(compilation, plan, graph.forwarded);
          plan.complete(graph.runtime, 'prefix');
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
