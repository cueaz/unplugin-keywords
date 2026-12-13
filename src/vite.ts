/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { extname, join, resolve } from 'node:path';
import { createUnplugin } from 'unplugin';
import type { Plugin, ResolvedConfig } from 'vite';
import { VIRTUAL_MODULE_ID } from './internal/constants.js';
import { DeclarationInventory } from './internal/declaration-inventory.js';
import type { Options } from './internal/options.js';
import { createKeywordPlugin, unpluginFactory } from './internal/plugin.js';
import { vueTemplateRequest } from './internal/source-id.js';
import { keywordCandidate } from './internal/transform.js';
import {
  keywordVirtualId,
  sourceKeywordModule,
  unresolvedKeywordModule,
  viteDevelopmentId,
} from './internal/virtual-keywords.js';
import { DevKeywordSession } from './internal/vite-keywords.js';
import { viteOutputPruner } from './internal/vite-output.js';
import {
  captureViteWorkerOutput,
  ViteWorkerOutputs,
} from './internal/vite-worker-output.js';

const adapter = createUnplugin<Options, false>(unpluginFactory).vite;
const keywords = (options: Options): Plugin => {
  const registration = adapter(options);
  const inventories = new WeakMap<ResolvedConfig, DeclarationInventory>();
  // Vite shares the application's resolved worker options with its workers.
  const workerOutputs = new WeakMap<
    ResolvedConfig['worker'],
    ViteWorkerOutputs
  >();
  const workersFor = ({ worker }: ResolvedConfig): ViteWorkerOutputs => {
    let current = workerOutputs.get(worker);
    if (!current) {
      current = new ViteWorkerOutputs();
      workerOutputs.set(worker, current);
    }
    return current;
  };
  const devSessions = new WeakMap<ResolvedConfig, DevKeywordSession>();
  const devSession = (config: ResolvedConfig) => {
    let session = devSessions.get(config);
    if (!session) {
      session = DevKeywordSession.create(config, options.secret);
      devSessions.set(config, session);
    }
    return session;
  };
  const createInventory = (root: string) =>
    new DeclarationInventory(() =>
      join(root, 'node_modules', VIRTUAL_MODULE_ID),
    );

  registration.sharedDuringBuild = true;
  const configHook = registration.config;
  registration.config = {
    ...(typeof configHook === 'object' && configHook),
    async handler(config, env) {
      const configure =
        typeof configHook === 'function' ? configHook : configHook?.handler;
      const result = await configure?.call(this, config, env);
      if (env.command !== 'build') return result;
      return {
        ...result,
        worker: {
          ...result?.worker,
          plugins: () => [
            ...(result?.worker?.plugins?.() ?? []),
            captureViteWorkerOutput(workersFor),
          ],
        },
      };
    },
  };
  registration.configureVitest = ({ defineCacheKeyGenerator }) => {
    // Keyword transforms register bindings and collision checks in this session.
    defineCacheKeyGenerator?.(({ id, sourceCode }) => {
      if (
        keywordVirtualId.test(id) ||
        viteDevelopmentId.test(id) ||
        keywordCandidate.test(sourceCode)
      )
        return false;
      return undefined;
    });
  };
  registration.configureServer = (server) =>
    devSession(server.config).connect(server);
  registration.buildApp = {
    order: 'pre',
    async handler({ config, environments }) {
      const inventory = createInventory(config.root);
      for (const environment of Object.values(environments))
        inventories.set(environment.getTopLevelConfig(), inventory);
    },
  };
  registration.applyToEnvironment = (environment) => {
    const config = environment.getTopLevelConfig();
    const sourceModules: Plugin = {
      name: `${registration.name}:source-modules`,
      resolveId: {
        order: 'pre',
        filter: { id: [sourceKeywordModule, vueTemplateRequest] },
        async handler(id, importer, options) {
          // The dependency scanner sees the authored import. Runtime
          // transforms must turn it into a binding before it can load.
          if (sourceKeywordModule.test(id)) return unresolvedKeywordModule;
          if (!importer?.endsWith('.vue') || !/[?&]src=/.test(id)) return;
          const resolved = await this.resolve(id, importer, {
            ...options,
            skipSelf: true,
          });
          if (!resolved || resolved.external) return resolved;
          return {
            ...resolved,
            meta: { ...resolved.meta, keywordVueOwner: importer },
          };
        },
      },
    };
    const inventory = () => {
      let current = inventories.get(config);
      if (!current) {
        current = createInventory(config.root);
        inventories.set(config, current);
      }
      return current;
    };
    let { exportMap } = options;
    if (exportMap && environment.name !== 'client') {
      const file = resolve(
        config.root,
        exportMap === true ? 'keywords.json' : exportMap,
      );
      const extension = extname(file);
      const stem = file.slice(0, file.length - extension.length);
      exportMap = `${stem}.${environment.name}${extension}`;
    }
    const { build } = environment.config;
    let outputPlugin: Plugin | undefined;
    const create = createUnplugin<Options, false>((selected, meta) =>
      createKeywordPlugin(selected, meta, {
        root: config.root,
        serve: config.command === 'serve',
        live:
          config.command === 'serve'
            ? devSession(config).environment(environment.name)
            : undefined,
        inventory,
        inventoryScope: environment.name,
        onError: (error) => config.logger.error(String(error)),
        ...(config.command === 'build' &&
          !config.isWorker && {
            configureOutput(prune) {
              const { plugin, finalize } = viteOutputPruner(
                `${registration.name}:finalize-imports`,
                prune,
                {
                  root: config.root,
                  base: environment.config.base,
                  workers: workersFor(config),
                  ...(build.manifest && {
                    manifest:
                      build.manifest === true
                        ? '.vite/manifest.json'
                        : build.manifest,
                  }),
                  ...(build.ssrManifest && {
                    ssrManifest:
                      build.ssrManifest === true
                        ? '.vite/ssr-manifest.json'
                        : build.ssrManifest,
                  }),
                },
              );
              outputPlugin = plugin;
              return finalize;
            },
          }),
      }),
    ).vite;
    const plugin = create({
      ...options,
      ...(exportMap !== undefined && { exportMap }),
    });
    plugin.perEnvironmentWatchChangeDuringDev = true;
    plugin.perEnvironmentStartEndDuringDev = true;
    return outputPlugin
      ? [sourceModules, plugin, outputPlugin]
      : [sourceModules, plugin];
  };
  return registration;
};
export default keywords;
export type { Options };
