/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { isAbsolute } from 'node:path';
import { PLUGIN_NAME } from './constants.js';

interface VirtualModules {
  apply(compiler: Compiler): void;
  writeModule(path: string, content: string): void;
}

interface EnvironmentTap {
  fn(): void;
}

interface Tap<Args extends unknown[]> {
  tap(
    options: string | { name: string; stage: number },
    callback: (...args: Args) => void,
  ): void;
}

interface Compilation {
  compiler: Compiler;
  hooks: { childCompiler: Tap<[Compiler]> };
}

interface ResolveData {
  request: string;
}

interface CompilationParameters {
  normalModuleFactory: { hooks: { resolve: Tap<[ResolveData]> } };
}

interface Compiler {
  rspack: {
    experiments: { VirtualModulesPlugin?: new () => VirtualModules };
  };
  hooks: {
    afterEnvironment: {
      intercept(interceptor: {
        register(tap: EnvironmentTap): EnvironmentTap;
      }): void;
    };
    compilation: Tap<[Compilation, CompilationParameters]>;
  };
}

export const provideRspackChildVirtualModules = (
  compiler: Compiler,
  isKeywordRequest: (id: string) => boolean,
): void => {
  const VirtualModules = compiler.rspack.experiments.VirtualModulesPlugin;
  if (!VirtualModules) return;
  const children = new WeakMap<Compiler, VirtualModules>();
  compiler.hooks.compilation.tap(
    PLUGIN_NAME,
    (compilation, { normalModuleFactory }) => {
      compilation.hooks.childCompiler.tap(PLUGIN_NAME, (child) => {
        const files = new VirtualModules();
        // Rspack skips afterEnvironment for child compilers. Run this plugin's
        // initialization without replaying other plugins' environment hooks.
        let installing = false;
        const initializers: (() => void)[] = [];
        child.hooks.afterEnvironment.intercept({
          register(tap) {
            if (!installing) return tap;
            let initialized = false;
            const init = () => {
              if (initialized) return;
              initialized = true;
              tap.fn();
            };
            initializers.push(init);
            return { ...tap, fn: init };
          },
        });
        installing = true;
        try {
          files.apply(child);
        } finally {
          installing = false;
        }
        for (const init of initializers) init();
        initializers.length = 0;
        children.set(child, files);
      });
      const files = children.get(compilation.compiler);
      if (!files) return;
      // The inherited resolver decorates the request and writes to its own compiler.
      // The child resolves the decorated path through a different virtual file store.
      const requests = new WeakSet<ResolveData>();
      const written = new Set<string>();
      normalModuleFactory.hooks.resolve.tap(
        { name: PLUGIN_NAME, stage: -1 },
        (data) => {
          if (isKeywordRequest(data.request)) requests.add(data);
        },
      );
      normalModuleFactory.hooks.resolve.tap(
        { name: PLUGIN_NAME, stage: 1 },
        (data) => {
          if (
            !requests.has(data) ||
            !isAbsolute(data.request) ||
            written.has(data.request)
          )
            return;
          files.writeModule(data.request, '');
          written.add(data.request);
        },
      );
    },
  );
};
