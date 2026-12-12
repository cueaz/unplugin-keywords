/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { hash } from 'node:crypto';
import type { ChunkMetadata, Plugin, ResolvedConfig } from 'vite';
import {
  fileReferences,
  type GeneratedBundle,
  type OutputResources,
} from './chunk-pruning.js';

interface WorkerFile {
  digest: string;
  links: ReadonlySet<string>;
  scripted: boolean;
  hashed: boolean;
}

export class ViteWorkerOutputs {
  readonly #builds = new Map<string, ReadonlyMap<string, WorkerFile>>();

  capture(bundle: GeneratedBundle): void {
    const items = Object.values<GeneratedBundle[string]>(bundle);
    const entry = items.find((item) => item.type === 'chunk' && item.isEntry);
    if (entry?.type !== 'chunk' || !entry.facadeModuleId) return;
    const files = new Map<string, WorkerFile>();
    const importedAssets = new Set<string>();
    for (const item of items) {
      if (item.type !== 'chunk') continue;
      const metadata = (item as { viteMetadata?: ChunkMetadata }).viteMetadata;
      const assets = [
        ...(metadata?.importedAssets ?? []),
        ...(metadata?.importedCss ?? []),
      ];
      for (const file of assets) importedAssets.add(file);
      const links = new Set([
        ...item.imports,
        ...item.dynamicImports,
        ...assets,
      ]);
      if (item.map) {
        const map = item.sourcemapFileName ?? `${item.fileName}.map`;
        links.add(map);
        files.set(map, {
          digest: hash('sha256', item.map.toString()),
          links: new Set(),
          scripted: false,
          hashed: item.preliminaryFileName !== item.fileName,
        });
      }
      files.set(item.fileName, {
        digest: hash('sha256', item.code),
        links,
        scripted: true,
        hashed: item.preliminaryFileName !== item.fileName,
      });
    }
    for (const item of items) {
      if (
        item.type === 'asset' &&
        importedAssets.has(item.fileName) &&
        item.names.length === 1 &&
        item.originalFileNames.length === 1
      )
        files.set(item.fileName, {
          digest: hash('sha256', item.source),
          links: new Set(),
          scripted: false,
          hashed: true,
        });
    }
    this.#builds.set(entry.facadeModuleId, files);
  }

  link(
    bundle: GeneratedBundle,
    initialFiles: ReadonlySet<string>,
    resources: OutputResources,
  ): OutputResources {
    const generated = new Map<string, WorkerFile>();
    for (const worker of this.#builds.values()) {
      for (const [file, output] of worker) {
        const asset = bundle[file];
        // Vite publishes the worker files as unnamed assets in the parent output.
        if (
          !initialFiles.has(file) &&
          asset?.type === 'asset' &&
          !asset.names.length &&
          !asset.originalFileNames.length &&
          hash('sha256', asset.source) === output.digest
        )
          generated.set(file, output);
      }
    }
    if (!generated.size) return resources;
    const links = new Map(resources.links);
    const workerAssets = new Set<string>();
    const workerScripts = new Set<string>();
    const references = fileReferences(generated.keys());
    for (const item of Object.values<GeneratedBundle[string]>(bundle)) {
      const worker = generated.get(item.fileName);
      if (worker?.hashed) workerAssets.add(item.fileName);
      if (worker?.scripted) workerScripts.add(item.fileName);
      const code =
        item.type === 'chunk'
          ? item.code
          : worker?.scripted && typeof item.source === 'string'
            ? item.source
            : undefined;
      if (code === undefined && !worker) continue;
      links.set(
        item.fileName,
        new Set([
          ...(links.get(item.fileName) ?? []),
          ...(worker?.links ?? []),
          ...(code === undefined ? [] : references(code)),
        ]),
      );
    }
    return { ...resources, links, workerAssets, workerScripts };
  }
}

export const captureViteWorkerOutput = (
  outputsFor: (config: ResolvedConfig) => ViteWorkerOutputs,
): Plugin => {
  let outputs: ViteWorkerOutputs;
  return {
    name: 'unplugin-keywords:worker-outputs',
    enforce: 'post',
    configResolved(config) {
      outputs = outputsFor(config);
    },
    generateBundle(_options, bundle) {
      outputs.capture(bundle);
    },
  };
};
