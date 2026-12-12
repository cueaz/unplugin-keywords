/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { KeywordAllocation } from './allocation.js';
import { PLUGIN_NAME } from './constants.js';
import { KeywordError } from './diagnostics.js';
import { type LateKeywords, verifyFinalKeywords } from './late-keywords.js';
import { emptyKeywords, type ObjectPropertyGraph } from './model.js';
import {
  addBinding,
  isKeywordModule,
  type KeywordBinding,
  parseKeywordBinding,
  renderBinding,
} from './modules.js';
import { keywordVirtualId, type VirtualKeywords } from './virtual-keywords.js';

const unresolvedKeyword = () =>
  new KeywordError(
    'INVALID_MODULE',
    'An unresolved keyword import reached an application bundle. Check external settings and plugin order.',
  );

interface NativeCompilation {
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

export interface NativeModuleMetadata {
  buildInfo?: { keywordObjectGraph?: ObjectPropertyGraph | undefined };
}

interface GraphModule extends NativeModuleMetadata {
  identifier(): string;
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

export interface NativeCompiler {
  context: string;
  outputPath: string;
  webpack: {
    ExternalModule: abstract new (...args: never[]) => { userRequest?: string };
    NoEmitOnErrorsPlugin: new () => { apply(compiler: NativeCompiler): void };
  };
  hooks: {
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
): void => {
  const { ExternalModule, NoEmitOnErrorsPlugin } = compiler.webpack;
  new NoEmitOnErrorsPlugin().apply(compiler);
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
          compilation.errors.push(error);
          return;
        }
      }
    });
    compilation.hooks.finishModules.tap(PLUGIN_NAME, (modules) => {
      for (const module of modules) {
        if (
          module instanceof ExternalModule &&
          typeof module.userRequest === 'string' &&
          (isKeywordModule(module.userRequest) ||
            keywordVirtualId.test(module.userRequest))
        ) {
          compilation.errors.push(unresolvedKeyword());
          return;
        }
      }
    });
  });
};

interface CompilationKeywords {
  plan: KeywordAllocation;
  sources: Map<string, string>;
  finalized: boolean;
}

export class NativeKeywordBuild {
  readonly #compilations = new WeakMap<object, CompilationKeywords>();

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

  render(compilation: object, id: string, route: KeywordBinding): string {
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
    guardNativeOutputs(compiler, verifyMap);
    compiler.hooks.finishMake.tapPromise(
      { name: PLUGIN_NAME, stage: 2_147_483_647 },
      async (compilation) => {
        const state = this.#state(compilation);
        const { plan, sources } = state;
        const keys = emptyKeywords();
        const leaves = new Map<string, GraphModule>();
        try {
          const modules = reachableModules(compilation, (target, request) => {
            // Graph dependencies retain the original specifier after resolution.
            let id = request;
            if (!keywordVirtualId.test(request)) {
              if (!isKeywordModule(request)) return;
              const route = parseKeywordBinding(request, this.isDev);
              if (!route) throw unresolvedKeyword();
              id = this.virtualKeywords.resolve(request, route);
            }
            const route = this.virtualKeywords.get(id);
            if (
              !route ||
              !target ||
              target instanceof compiler.webpack.ExternalModule
            )
              throw unresolvedKeyword();
            if (leaves.has(id)) return;
            leaves.set(id, target);
            addBinding(keys, route);
          });
          for (const module of modules) {
            const graph = module.buildInfo?.keywordObjectGraph;
            if (graph) plan.setObjectChecks(module.identifier(), graph);
          }
          plan.complete(keys, 'prefix');
          state.finalized = true;
          const settled = await Promise.allSettled(
            [...leaves].map(([id, module]) => {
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
                  else if (sources.get(id) !== source)
                    reject(unresolvedKeyword());
                  else resolve();
                });
              });
            }),
          );
          const failure = settled.find(
            (result) => result.status === 'rejected',
          );
          if (failure) throw failure.reason;
        } catch (error) {
          if (!(error instanceof KeywordError)) throw error;
          compilation.errors.push(error);
        }
      },
    );
  }
}
