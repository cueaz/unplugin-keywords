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
import {
  opaqueKeywordRequest,
  type VirtualKeywords,
} from './virtual-keywords.js';

const unresolvedKeyword = () =>
  new KeywordError(
    'INVALID_MODULE',
    'An unresolved keyword import reached an application bundle. Check external settings and plugin order.',
  );

interface NativeCompilation {
  errors: Error[];
  hooks: {
    processAssets: {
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

interface GraphModule {
  identifier(): string;
  resource?: string;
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
  visitRequest: (module: GraphModule, request: string) => void,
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
      if (!target) continue;
      const request = connection.dependency?.request;
      if (typeof request === 'string') visitRequest(target, request);
      pending.push(target);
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
    thisCompilation: {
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
  initialize: (compilation: NativeCompilation) => void,
): void => {
  const { ExternalModule, NoEmitOnErrorsPlugin } = compiler.webpack;
  new NoEmitOnErrorsPlugin().apply(compiler);
  compiler.hooks.thisCompilation.tap(PLUGIN_NAME, (compilation) => {
    initialize(compilation);
    verifyMap();
    compilation.hooks.processAssets.tap(PLUGIN_NAME, (assets) => {
      for (const [name, asset] of Object.entries(assets)) {
        if (!/\.[cm]?js$/.test(name)) continue;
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
            opaqueKeywordRequest.test(module.userRequest))
        ) {
          compilation.errors.push(unresolvedKeyword());
          return;
        }
      }
    });
  });
};

export class NativeKeywordBuild {
  readonly #graphs = new Map<string, ObjectPropertyGraph>();
  readonly #sources = new Map<string, string>();
  readonly #plans = new WeakMap<object, KeywordAllocation>();
  readonly #finalized = new WeakSet<KeywordAllocation>();

  constructor(
    private readonly secret: string,
    private readonly isDev: boolean,
    private readonly virtualKeywords: VirtualKeywords,
    private readonly late: LateKeywords,
  ) {}

  #createAllocation(): KeywordAllocation {
    return new KeywordAllocation(this.secret, this.isDev);
  }

  allocation(compilation: object): KeywordAllocation {
    let plan = this.#plans.get(compilation);
    if (!plan) {
      plan = this.#createAllocation();
      this.#plans.set(compilation, plan);
    }
    return plan;
  }

  record(id: string, graph?: ObjectPropertyGraph): void {
    if (graph) this.#graphs.set(id, graph);
    else this.#graphs.delete(id);
  }

  render(id: string, route: KeywordBinding, plan: KeywordAllocation): string {
    const source = this.#finalized.has(plan)
      ? renderBinding(route, (namespace, key) =>
          JSON.stringify(plan.value(namespace, key)),
        )
      : (this.#sources.get(id) ??
        renderBinding(route, (namespace, key) =>
          namespace === 'local'
            ? this.late.expression(key)
            : JSON.stringify(plan.fixedValue(namespace, key)),
        ));
    this.#sources.set(id, source);
    return source;
  }

  register(compiler: NativeCompiler, verifyMap: () => void): void {
    guardNativeOutputs(compiler, verifyMap, (compilation) =>
      this.#plans.set(compilation, this.#createAllocation()),
    );
    compiler.hooks.finishMake.tapPromise(
      { name: PLUGIN_NAME, stage: 2_147_483_647 },
      async (compilation) => {
        const plan = this.allocation(compilation);
        const keys = emptyKeywords();
        const leaves = new Map<string, GraphModule>();
        try {
          const modules = reachableModules(compilation, (target, request) => {
            // Graph dependencies retain the original specifier after resolution.
            let id = request;
            if (!opaqueKeywordRequest.test(request)) {
              if (!isKeywordModule(request)) return;
              const route = parseKeywordBinding(request, this.isDev);
              if (!route) throw unresolvedKeyword();
              id = this.virtualKeywords.resolve(request, route);
            }
            if (leaves.has(id)) return;
            const route = this.virtualKeywords.get(id);
            if (!route || target instanceof compiler.webpack.ExternalModule)
              throw unresolvedKeyword();
            leaves.set(id, target);
            addBinding(keys, route);
          });
          for (const module of modules) {
            const resource = module.resource;
            if (!resource) continue;
            const graph = this.#graphs.get(resource);
            if (graph) plan.setObjectChecks(resource, graph);
          }
          plan.complete(keys, 'prefix');
          this.#finalized.add(plan);
          await Promise.all(
            [...leaves].map(([id, module]) => {
              const source = renderBinding(
                this.virtualKeywords.get(id)!,
                (namespace, key) => JSON.stringify(plan.value(namespace, key)),
              );
              if (source === this.#sources.get(id)) return undefined;
              return new Promise<void>((resolve, reject) => {
                compilation.rebuildModule(module, (error) => {
                  if (error) reject(error);
                  else if (this.#sources.get(id) !== source)
                    reject(unresolvedKeyword());
                  else resolve();
                });
              });
            }),
          );
        } catch (error) {
          if (!(error instanceof KeywordError)) throw error;
          compilation.errors.push(error);
        }
      },
    );
  }
}
