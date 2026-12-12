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
import { keywordCandidate } from './internal/transform.js';
import { keywordVirtualId } from './internal/virtual-keywords.js';
import { DevKeywordSession } from './internal/vite-keywords.js';
import { viteManifestPruner } from './internal/vite-manifest.js';

const adapter = createUnplugin<Options, false>(unpluginFactory).vite;
const keywords = (options: Options): Plugin => {
  const registration = adapter(options);
  const inventories = new WeakMap<ResolvedConfig, DeclarationInventory>();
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
  registration.configureVitest = ({ defineCacheKeyGenerator }) => {
    // Keyword transforms register bindings and collision checks in this session.
    defineCacheKeyGenerator?.(({ id, sourceCode }) => {
      if (keywordVirtualId.test(id) || keywordCandidate.test(sourceCode))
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
    const { build, experimental } = environment.config;
    const preload = build.modulePreload;
    const pruneBeforeManifest =
      config.command === 'build' &&
      !config.isWorker &&
      (build.manifest || build.ssrManifest) &&
      !experimental.renderBuiltUrl &&
      (preload === false || !preload.resolveDependencies);
    let finalizeImports: Plugin | undefined;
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
        ...(pruneBeforeManifest && {
          beforeManifest(prune) {
            const ssrManifest =
              build.ssrManifest === true
                ? '.vite/ssr-manifest.json'
                : build.ssrManifest;
            const watchedManifest =
              build.watch &&
              ssrManifest &&
              !Array.isArray(build.rolldownOptions.output)
                ? {
                    file: ssrManifest,
                    base: environment.config.base,
                    root: config.root,
                  }
                : undefined;
            const { plugin, finalize } = viteManifestPruner(
              `${registration.name}:finalize-imports`,
              prune,
              watchedManifest,
            );
            finalizeImports = plugin;
            return watchedManifest ? finalize : undefined;
          },
        }),
      }),
    ).vite;
    const plugin = create({
      ...options,
      ...(exportMap !== undefined && { exportMap }),
    });
    return finalizeImports ? [plugin, finalizeImports] : plugin;
  };
  return registration;
};
export default keywords;
export type { Options };
