/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { hash } from 'node:crypto';
import { extname, join, relative, resolve } from 'node:path';
import { createUnplugin } from 'unplugin';
import type { Plugin, ResolvedConfig } from 'vite';
import { VIRTUAL_MODULE_ID } from './internal/constants.js';
import { DeclarationInventory } from './internal/declaration-inventory.js';
import { KeywordError } from './internal/diagnostics.js';
import { keywordSnapshot } from './internal/model.js';
import type { Options } from './internal/options.js';
import { createKeywordPlugin, unpluginFactory } from './internal/plugin.js';
import {
  DECLARATION_FILE,
  TYPED_SOURCE_FILE,
  VUE_TEMPLATE_REQUEST,
} from './internal/source-id.js';
import {
  extractSourceKeywords,
  keywordCandidate,
} from './internal/transform.js';
import {
  KEYWORD_VIRTUAL_ID,
  SOURCE_KEYWORD_MODULE,
  UNRESOLVED_KEYWORD_MODULE,
  viteDevelopmentId,
} from './internal/virtual-keywords.js';
import { DevKeywordSession } from './internal/vite-keywords.js';
import { viteOutputPruner } from './internal/vite-output.js';
import {
  captureViteWorkerOutput,
  ViteWorkerOutputs,
} from './internal/vite-worker-output.js';
import { WatchAnalysis } from './internal/watch-analysis.js';

// Vite currently strips worker ownership fields from its public typings.
// Refuse to merge independent graphs if the host changes this contract.
const workerOwner = (config: ResolvedConfig) => {
  if (!config.isWorker) return { application: config };
  if (
    !('mainConfig' in config) ||
    !config.mainConfig ||
    typeof config.mainConfig !== 'object' ||
    !('bundleChain' in config) ||
    !Array.isArray(config.bundleChain) ||
    !config.bundleChain.length ||
    !config.bundleChain.every((id) => typeof id === 'string')
  )
    throw new KeywordError(
      'INVALID_OPTIONS',
      'Vite did not expose the owner and entry of this worker.',
    );
  return {
    application: config.mainConfig as ResolvedConfig,
    chain: config.bundleChain as string[],
  };
};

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
            {
              name: `${registration.name}:worker`,
              enforce: 'post' as const,
              applyToEnvironment: registration.applyToEnvironment!,
            },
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
        KEYWORD_VIRTUAL_ID.test(id) ||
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
    const { build } = environment.config;
    const analysis =
      config.command === 'build' && build.watch
        ? new WatchAnalysis()
        : undefined;
    const sourceModules: Plugin = {
      name: `${registration.name}:source-modules`,
      // Inspect the loaded TypeScript before Vite erases type-only references.
      // Do not re-open a file which may already have changed on disk.
      transform: {
        order: 'pre',
        filter: {
          id: { include: TYPED_SOURCE_FILE, exclude: DECLARATION_FILE },
        },
        async handler(code, id) {
          if (
            process.env.JS_BINARY__TARGET ||
            id.includes('?') ||
            id.startsWith('\0')
          )
            return;
          const keys = keywordCandidate.test(code)
            ? await (analysis
                ? analysis.source(id, code)
                : extractSourceKeywords(code, id))
            : undefined;
          return {
            meta: {
              keywordSource: keys ? keywordSnapshot(keys) : null,
            },
          };
        },
      },
      resolveId: {
        order: 'pre',
        filter: { id: [SOURCE_KEYWORD_MODULE, VUE_TEMPLATE_REQUEST] },
        async handler(id, importer, options) {
          // The dependency scanner sees the authored import. Runtime
          // transforms must turn it into a binding before it can load.
          if (SOURCE_KEYWORD_MODULE.test(id)) return UNRESOLVED_KEYWORD_MODULE;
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
    const { application, chain } = workerOwner(config);
    const inventory = () => {
      let current = inventories.get(application);
      if (!current) {
        current = createInventory(config.root);
        inventories.set(application, current);
      }
      return current;
    };
    const scope = chain
      ? 'worker-' +
        hash(
          'sha256',
          JSON.stringify(
            chain.map((id) => relative(config.root, id).replaceAll('\\', '/')),
          ),
        ).slice(0, 24)
      : environment.name;
    let { exportMap } = options;
    if (exportMap && scope !== 'client') {
      const file = resolve(
        config.root,
        exportMap === true ? 'keywords.json' : exportMap,
      );
      const extension = extname(file);
      const stem = file.slice(0, file.length - extension.length);
      exportMap = `${stem}.${scope}${extension}`;
    }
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
        inventoryScope: scope,
        ...(analysis && { analysis }),
        deferInventory: config.isWorker,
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
