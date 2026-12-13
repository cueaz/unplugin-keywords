/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { KeywordError } from './diagnostics.js';

// biome-ignore lint/suspicious/noConfusingVoidType: Rollup and Rolldown both accept void plugin entries.
type PluginValue<T> = T | false | null | void | PluginTree<T>[];
type PluginTree<T> = PluginValue<T> | Promise<PluginValue<T>>;

async function flattenPlugins<T extends object>(
  option: PluginTree<T>,
): Promise<T[]> {
  const plugin = await option;
  if (Array.isArray(plugin)) {
    return (await Promise.all(plugin.map(flattenPlugins<T>))).flat();
  }
  if (!plugin) return [];
  return [plugin];
}

/** Replace the registration after the host starts configuring a concrete build. */
export async function replaceBuildPlugin<T extends object>(
  option: PluginTree<T>,
  registration: T,
  instance: T,
): Promise<T[]> {
  const plugins = await flattenPlugins(option);
  if (plugins.indexOf(registration) !== plugins.lastIndexOf(registration))
    throw new KeywordError(
      'INVALID_OPTIONS',
      'Register the keyword plugin once per build.',
    );
  return plugins.map((plugin) => (plugin === registration ? instance : plugin));
}
