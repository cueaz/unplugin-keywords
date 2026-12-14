/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { KeywordAllocation } from './allocation.js';
import {
  type GeneratedBundle,
  type OutputPruner,
  projectKeywordImports,
  reconcileKeywordImports,
} from './chunk-pruning.js';
import { PLUGIN_NAME } from './constants.js';
import type { ChunkImports } from './keyword-branches.js';
import type { LateKeywords } from './late-keywords.js';
import {
  type OutputBundle,
  type OutputPaths,
  verifyExportMap,
  verifyOutput,
} from './output-guards.js';

export type ConfigureOutput = (
  pruner: OutputPruner,
) => (output: object, bundle: GeneratedBundle, isWrite: boolean) => void;

interface OutputOptions<Context> {
  framework: string;
  treeshake: boolean;
  configure: ConfigureOutput | undefined;
  allocation(context: Context): KeywordAllocation;
  late: LateKeywords;
  mapPath(): string | undefined;
  writeMap(context: Context): Promise<void>;
  publishMap: boolean;
}

export const createOutputHooks = <Context>({
  framework,
  treeshake: treeShaking,
  configure,
  allocation,
  late,
  mapPath,
  writeMap,
  publishMap,
}: OutputOptions<Context>) => {
  const discardedImports = new WeakMap<object, Map<string, Set<string>>>();
  const projectedImports = new WeakMap<
    object,
    ReturnType<typeof projectKeywordImports>
  >();
  const outputPruner: OutputPruner = {
    project(output, bundle) {
      const discarded = discardedImports.get(output);
      if (!discarded?.size) return false;
      const projected = projectKeywordImports(bundle, discarded);
      if (!projected.size) return false;
      projectedImports.set(output, projected);
      return true;
    },
    prune(output, bundle, resources, inventories) {
      const discarded = discardedImports.get(output);
      if (!discarded?.size) return;
      const projected = projectedImports.get(output);
      discardedImports.delete(output);
      projectedImports.delete(output);
      return reconcileKeywordImports(
        bundle,
        discarded,
        projected,
        resources,
        inventories,
      );
    },
  };
  const finalizeOutput = configure?.(outputPruner);
  const hooks = {
    options(input: { treeshake?: unknown }) {
      treeShaking = input.treeshake !== false;
    },
    renderStart(
      output: { format: string; plugins: readonly unknown[] },
      input: { treeshake?: unknown; plugins: readonly unknown[] },
    ) {
      discardedImports.delete(output);
      projectedImports.delete(output);
      const plugins = [...input.plugins, ...output.plugins];
      const isKeywordPlugin = (plugin: unknown): boolean =>
        typeof plugin === 'object' &&
        plugin !== null &&
        'name' in plugin &&
        plugin.name === PLUGIN_NAME;
      // Vite wraps hook objects when adapting its environment to Rolldown.
      const wrappedHook =
        framework === 'vite' && plugins.filter(isKeywordPlugin).length === 1;
      if (
        output.format === 'es' &&
        treeShaking &&
        input.treeshake !== false &&
        !plugins.some((plugin) => {
          if (typeof plugin !== 'object' || !plugin) return false;
          if ('renderDynamicImport' in plugin && plugin.renderDynamicImport)
            return true;
          const hook = 'generateBundle' in plugin && plugin.generateBundle;
          return (
            hook !== hooks.generateBundle &&
            !(wrappedHook && isKeywordPlugin(plugin)) &&
            typeof hook === 'object' &&
            hook !== null &&
            'order' in hook &&
            hook.order === 'post'
          );
        })
      )
        discardedImports.set(output, new Map());
    },
    renderChunk: {
      order: 'pre' as const,
      handler(
        this: Context,
        code: string,
        chunk: ChunkImports,
        options: { sourcemap?: boolean | string },
        output?: { chunks?: Readonly<Record<string, unknown>> },
      ) {
        const discarded = discardedImports.get(options);
        return late.replace(
          code,
          chunk.fileName,
          allocation(this),
          Boolean(options.sourcemap),
          discarded && output?.chunks
            ? {
                chunk,
                chunks: output.chunks,
                discarded,
                specialize: framework === 'rollup',
              }
            : undefined,
        );
      },
    },
    generateBundle: {
      order: 'post' as const,
      async handler(
        this: Context,
        options: OutputPaths,
        bundle: OutputBundle,
        isWrite: boolean,
      ) {
        const generated = bundle as GeneratedBundle;
        if (finalizeOutput) finalizeOutput(options, generated, isWrite);
        else outputPruner.prune(options, generated);
        verifyOutput(bundle);
        verifyExportMap(mapPath(), options, bundle);
        if (!isWrite) await writeMap(this);
      },
    },
    ...(publishMap && {
      writeBundle: {
        order: 'post' as const,
        sequential: true,
        handler(this: Context, options: OutputPaths, bundle: OutputBundle) {
          verifyExportMap(mapPath(), options, bundle);
          return writeMap(this);
        },
      },
    }),
  };
  return hooks;
};
