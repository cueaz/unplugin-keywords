/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

// biome-ignore lint/suspicious/noConfusingVoidType: Rollup and Rolldown both accept void plugin entries.
type PluginValue<T> = T | false | null | void | PluginTree<T>[];
type PluginTree<T> = PluginValue<T> | Promise<PluginValue<T>>;

/** Replace the registration after the host starts configuring a concrete build. */
export async function replaceBuildPlugin<T extends object>(
  option: PluginTree<T>,
  registration: T,
  instance: T,
): Promise<T[]> {
  const plugin = await option;
  if (Array.isArray(plugin)) {
    return (
      await Promise.all(
        plugin.map((nested) =>
          replaceBuildPlugin(nested, registration, instance),
        ),
      )
    ).flat();
  }
  if (!plugin) return [];
  return [plugin === registration ? instance : plugin];
}
