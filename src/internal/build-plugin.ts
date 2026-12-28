/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createUnplugin } from 'unplugin';

import { PLUGIN_NAME } from './constants.js';
import { KeywordError } from './diagnostics.js';
import { type Options, validateOptions } from './options.js';
import { createKeywordPlugin } from './plugin.js';

// biome-ignore lint/suspicious/noConfusingVoidType: Both hosts accept void plugin entries, which are not assignable to undefined.
type PluginValue<T> = T | false | null | void | PluginTree<T>[];
type PluginTree<T> = PluginValue<T> | Promise<PluginValue<T>>;

const flattenPlugins = async <T extends object>(
  option: PluginTree<T>,
): Promise<T[]> => {
  const plugin = await option;
  if (Array.isArray(plugin)) {
    return (await Promise.all(plugin.map(flattenPlugins<T>))).flat();
  }
  if (!plugin) return [];
  return [plugin];
};

/** Replace the registration after the host starts configuring a concrete build. */
const replaceBuildPlugin = async <T extends object>(
  option: PluginTree<T>,
  registration: object,
  instance: T,
): Promise<T[]> => {
  const plugins = await flattenPlugins(option);
  if (plugins.filter((plugin) => plugin === registration).length > 1)
    throw new KeywordError(
      'INVALID_OPTIONS',
      'Register the keyword plugin once per build.',
    );
  return plugins.map((plugin) => (plugin === registration ? instance : plugin));
};

export const buildPlugin = <T extends object>(
  options: Options,
  adapter: (
    plugins: ReturnType<typeof createUnplugin<Options, false>>,
  ) => (options: Options) => T,
) => {
  validateOptions(options);
  const registration = {
    name: PLUGIN_NAME,
    options: {
      order: 'post' as const,
      async handler<I extends { plugins?: PluginTree<T>; treeshake?: unknown }>(
        input: I,
      ) {
        const root = process.cwd();
        const create = adapter(
          createUnplugin<Options, false>((selected, meta) =>
            createKeywordPlugin(selected, meta, {
              root,
              treeshake: input.treeshake !== false,
            }),
          ),
        );
        return {
          ...input,
          plugins: await replaceBuildPlugin<T>(
            input.plugins,
            registration,
            create(options),
          ),
        };
      },
    },
  };
  return registration;
};
