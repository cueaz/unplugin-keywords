/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { join } from 'node:path';
import { createUnplugin } from 'unplugin';
import type { Plugin, ResolvedConfig } from 'vite';
import { VIRTUAL_MODULE_ID } from './internal/constants.js';
import { DeclarationInventory } from './internal/declaration-inventory.js';
import type { Options } from './internal/options.js';
import { createKeywordPlugin, unpluginFactory } from './internal/plugin.js';

const adapter = createUnplugin<Options, false>(unpluginFactory).vite;
const keywords = (options: Options): Plugin => {
  const registration = adapter(options);
  const inventories = new WeakMap<ResolvedConfig, DeclarationInventory>();
  registration.applyToEnvironment = (environment) => {
    const config = environment.getTopLevelConfig();
    let inventory = inventories.get(config);
    if (!inventory) {
      inventory = new DeclarationInventory(() =>
        join(config.root, 'node_modules', VIRTUAL_MODULE_ID),
      );
      inventories.set(config, inventory);
    }
    const create = createUnplugin<Options, false>((selected, meta) =>
      createKeywordPlugin(selected, meta, {
        root: config.root,
        serve: config.command === 'serve',
        inventory,
        onError: (error) => config.logger.error(String(error)),
      }),
    ).vite;
    return create(options);
  };
  return registration;
};
export default keywords;
export type { Options };
