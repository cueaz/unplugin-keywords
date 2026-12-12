/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { posix, relative } from 'node:path';
import type { ChunkMetadata, Plugin } from 'vite';
import type { GeneratedBundle, OutputPruner } from './chunk-pruning.js';

// Vite creates its manifests after the user post plugins. Its preload and
// manifest hooks can both consume the pruned graph through that ordering.
export const viteManifestPruner = (
  name: string,
  prune: OutputPruner,
  watchedManifest?: { file: string; base: string; root: string },
) => {
  const eligible = new WeakSet<object>();
  const plugin: Plugin = {
    name,
    enforce: 'post',
    renderStart(output, input) {
      eligible.delete(output);
      const index = input.plugins.findIndex(
        (plugin) => 'name' in plugin && plugin.name === name,
      );
      // Leave the final pass in charge when a later user hook can add references.
      if (
        index < 0 ||
        input.plugins
          .slice(index + 1)
          .some(
            (plugin) =>
              ('name' in plugin && plugin.name === name) ||
              ('enforce' in plugin &&
                plugin.enforce === 'post' &&
                'generateBundle' in plugin &&
                plugin.generateBundle),
          ) ||
        output.plugins.some(
          (plugin) => 'generateBundle' in plugin && plugin.generateBundle,
        )
      )
        return;
      eligible.add(output);
    },
    generateBundle(output, bundle) {
      if (eligible.has(output)) prune(output, bundle);
    },
  };
  return {
    plugin,
    finalize(output: object, bundle: GeneratedBundle) {
      if (!watchedManifest || !eligible.has(output)) return;
      const asset = bundle[watchedManifest.file];
      if (asset?.type !== 'asset' || typeof asset.source !== 'string') return;
      let entries: [string, unknown][];
      try {
        const source: unknown = JSON.parse(asset.source);
        if (!source || typeof source !== 'object' || Array.isArray(source))
          return;
        entries = Object.entries(source);
      } catch {
        return;
      }
      const prefix =
        watchedManifest.base && `${watchedManifest.base.replace(/\/$/, '')}/`;
      const urls = new Set(
        Object.keys(bundle).map((file) => `${prefix}${file}`),
      );
      const names = new Set<string>();
      for (const chunk of Object.values<GeneratedBundle[string]>(bundle)) {
        if (chunk.type !== 'chunk') continue;
        for (const id of Object.keys(chunk.modules)) {
          const module = relative(watchedManifest.root, id);
          names.add(
            process.platform === 'win32'
              ? module.replaceAll('\\', '/')
              : module,
          );
        }
        for (const imported of chunk.dynamicImports)
          names.add(posix.basename(imported));
        const metadata = (
          'viteMetadata' in chunk ? chunk.viteMetadata : undefined
        ) as ChunkMetadata | undefined;
        if (metadata) {
          for (const file of metadata.importedAssets)
            urls.add(`${prefix}${file}`);
          for (const file of metadata.importedCss) urls.add(`${prefix}${file}`);
        }
      }
      const manifest: [string, string[]][] = [];
      let changed = false;
      // Vite carries SSR manifest entries across watch builds. Use the current
      // output and its asset dependencies to identify stale entries and paths.
      for (const [key, values] of entries) {
        if (
          !Array.isArray(values) ||
          !values.every((item) => typeof item === 'string')
        )
          return;
        if (!names.has(key)) {
          changed = true;
          continue;
        }
        const current = [
          ...new Set(values.filter((file: string) => urls.has(file))),
        ];
        if (values.length !== current.length) changed = true;
        manifest.push([key, current]);
      }
      if (changed)
        asset.source = JSON.stringify(
          Object.fromEntries(manifest),
          undefined,
          2,
        );
    },
  };
};
