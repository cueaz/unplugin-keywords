/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { dirname, posix, relative, resolve } from 'node:path';

import type { ChunkMetadata, Manifest, Plugin } from 'vite';

import type {
  GeneratedBundle,
  OutputPruner,
  OutputResources,
} from './chunk-pruning.js';
import { KEYWORD_VIRTUAL_ID } from './virtual-keywords.js';
import type { ViteWorkerOutputs } from './vite-worker-output.js';

interface ViteOutput {
  root: string;
  base: string;
  manifest?: string;
  ssrManifest?: string;
  workers: ViteWorkerOutputs;
}

interface OutputFiles {
  directory: string;
  files: Set<string>;
  removed: ReadonlySet<string> | undefined;
  modules: Set<string>;
  urls: Set<string>;
}

const metadataOf = (item: GeneratedBundle[string]): ChunkMetadata | undefined =>
  ('viteMetadata' in item ? item.viteMetadata : undefined) as
    | ChunkMetadata
    | undefined;

const captureResources = (
  bundle: GeneratedBundle,
  previous?: OutputResources,
): OutputResources => {
  const links = new Map(previous?.links);
  const entryAssets = new Set(previous?.entryAssets);
  for (const item of Object.values<GeneratedBundle[string]>(bundle)) {
    const metadata = metadataOf(item);
    if (!metadata) continue;
    const files = new Set([
      ...metadata.importedAssets,
      ...metadata.importedCss,
    ]);
    links.set(item.fileName, files);
    // Vite replaces CSS-only entry chunks with stylesheet assets.
    if (item.type === 'chunk' && item.isEntry)
      for (const file of files) entryAssets.add(file);
  }
  return { links, entryAssets };
};

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

const readJson = (source: unknown): Record<string, unknown> | undefined => {
  if (typeof source !== 'string') return undefined;
  try {
    const value: unknown = JSON.parse(source);
    if (value && typeof value === 'object' && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    return undefined;
  }
  return undefined;
};

// These inventories are derived from the output graph. Treat unknown fields
// or formats as independent files which can keep their references alive.
const clientInventory = (source: unknown): Manifest | undefined => {
  const json = readJson(source);
  if (!json) return undefined;
  for (const item of Object.values(json)) {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      !('file' in item) ||
      typeof item.file !== 'string'
    )
      return undefined;
    for (const [key, value] of Object.entries(item)) {
      switch (key) {
        case 'file':
        case 'src':
        case 'name':
          if (typeof value !== 'string') return undefined;
          break;
        case 'isEntry':
        case 'isDynamicEntry':
        case 'isWorker':
        case 'isWorkerEntry':
          if (typeof value !== 'boolean') return undefined;
          break;
        case 'imports':
        case 'dynamicImports':
        case 'assets':
        case 'css':
        case 'names':
          if (!strings(value)) return undefined;
          break;
        default:
          return undefined;
      }
    }
  }
  return json as Manifest;
};

const serverInventory = (
  source: unknown,
): Record<string, string[]> | undefined => {
  const json = readJson(source);
  return json && Object.values(json).every(strings)
    ? (json as Record<string, string[]>)
    : undefined;
};

const cleanClientInventory = (
  manifest: Manifest,
  removed: ReadonlySet<string>,
): string | undefined => {
  const obsolete = new Set(
    Object.entries(manifest)
      .filter(([, item]) => removed.has(item.file))
      .map(([key]) => key),
  );
  let changed = obsolete.size > 0;
  for (const [key, item] of Object.entries(manifest)) {
    if (obsolete.has(key)) {
      delete manifest[key];
      continue;
    }
    for (const field of [
      'imports',
      'dynamicImports',
      'assets',
      'css',
    ] as const) {
      const files = item[field];
      if (!files) continue;
      const targets =
        field === 'imports' || field === 'dynamicImports' ? obsolete : removed;
      const live = files.filter((file) => !targets.has(file));
      if (live.length === files.length) continue;
      if (live.length) item[field] = live;
      else delete item[field];
      changed = true;
    }
  }
  return changed ? JSON.stringify(manifest, undefined, 2) : undefined;
};

const captureOutputFiles = (
  bundle: GeneratedBundle,
  output: object,
  options: ViteOutput,
  removed?: ReadonlySet<string>,
): OutputFiles => {
  const prefix = options.base && `${options.base.replace(/\/$/, '')}/`;
  const paths = output as { dir?: string; file?: string };
  const directory = resolve(
    options.root,
    paths.dir ?? (paths.file ? dirname(paths.file) : '.'),
  );
  const files = new Set<string>();
  const modules = new Set<string>();
  const urls = new Set<string>();
  for (const item of Object.values<GeneratedBundle[string]>(bundle)) {
    // Rolldown applies bundle deletions after the hook returns.
    if (removed?.has(item.fileName)) continue;
    files.add(item.fileName);
    urls.add(`${prefix}${item.fileName}`);
    if (!options.ssrManifest || item.type !== 'chunk') continue;
    for (const id of Object.keys(item.modules)) {
      if (KEYWORD_VIRTUAL_ID.test(id)) continue;
      const module = relative(options.root, id);
      modules.add(
        process.platform === 'win32' ? module.replaceAll('\\', '/') : module,
      );
    }
    for (const target of item.dynamicImports)
      modules.add(posix.basename(target));
    const metadata = metadataOf(item);
    if (metadata) {
      for (const file of metadata.importedAssets)
        if (!removed?.has(file)) urls.add(`${prefix}${file}`);
      for (const file of metadata.importedCss)
        if (!removed?.has(file)) urls.add(`${prefix}${file}`);
    }
  }
  return { directory, files, removed, modules, urls };
};

export const cleanServerInventory = (
  manifest: Record<string, string[]>,
  outputs: readonly Pick<OutputFiles, 'modules' | 'urls'>[],
  known: Pick<OutputFiles, 'modules' | 'urls'>,
): string | undefined => {
  const files: [string, string[]][] = [];
  let changed = false;
  for (const [key, values] of Object.entries(manifest)) {
    // Vite keys virtual modules using the working directory, even though an
    // empty entry cannot contribute any SSR preload links.
    if (!values.length && key.includes('\0')) {
      changed = true;
      continue;
    }
    const owners = outputs.filter((output) => output.modules.has(key));
    // Preserve third-party inventories and preload URLs outside the graph.
    if (!known.modules.has(key)) {
      files.push([key, values]);
      continue;
    }
    if (!owners.length) {
      changed = true;
      continue;
    }
    const live = [
      ...new Set(
        values.filter(
          (value) =>
            !known.urls.has(value) ||
            owners.some((output) => output.urls.has(value)),
        ),
      ),
    ];
    if (live.length !== values.length) changed = true;
    files.push([key, live]);
  }
  return changed
    ? JSON.stringify(Object.fromEntries(files), undefined, 2)
    : undefined;
};

export const viteOutputPruner = (
  name: string,
  pruner: OutputPruner,
  options: ViteOutput,
) => {
  const resources = new WeakMap<object, OutputResources>();
  const pendingOutputs = new WeakMap<object, OutputFiles>();
  const publishedOutputs = new Map<object, OutputFiles>();
  // Vite accumulates SSR entries across output variants and watch generations.
  const known = { modules: new Set<string>(), urls: new Set<string>() };

  const clear = () => {
    publishedOutputs.clear();
    known.modules.clear();
    known.urls.clear();
  };

  const plugin: Plugin = {
    name,
    watchChange(file) {
      options.workers.invalidate(file);
    },
    renderStart(output) {
      resources.delete(output);
      pendingOutputs.delete(output);
    },
    generateBundle: {
      order: 'pre',
      handler(output, bundle) {
        // Vite builds its combined stylesheet from dynamicImports in generateBundle.
        if (pruner.project(output, bundle))
          resources.set(output, captureResources(bundle));
      },
    },
    writeBundle(output) {
      const files = pendingOutputs.get(output);
      if (files) {
        publishedOutputs.set(output, files);
        pendingOutputs.delete(output);
      }
    },
    closeWatcher() {
      clear();
    },
    closeBundle() {
      if (!this.meta.watchMode) clear();
    },
  };
  return {
    plugin,
    finalize(output: object, bundle: GeneratedBundle, isWrite: boolean) {
      const previous = resources.get(output);
      resources.delete(output);
      const client = options.manifest ? bundle[options.manifest] : undefined;
      const server = options.ssrManifest
        ? bundle[options.ssrManifest]
        : undefined;
      const manifest =
        client?.type === 'asset' ? clientInventory(client.source) : undefined;
      const ssr =
        server?.type === 'asset' ? serverInventory(server.source) : undefined;
      const derived = new Set<string>();
      if (manifest && client) derived.add(client.fileName);
      if (ssr && server) derived.add(server.fileName);
      const before = options.ssrManifest
        ? captureOutputFiles(bundle, output, options)
        : undefined;
      if (before) {
        for (const key of before.modules) known.modules.add(key);
        for (const url of before.urls) known.urls.add(url);
      }
      const removed = pruner.prune(
        output,
        bundle,
        previous &&
          options.workers.link(bundle, captureResources(bundle, previous)),
        derived,
      );
      if (!options.manifest && !options.ssrManifest) return;
      const current =
        before && !removed?.size
          ? before
          : captureOutputFiles(bundle, output, options, removed);
      const outputs = [...publishedOutputs]
        .filter(([variant]) => variant !== output)
        .map(([, files]) => files);
      outputs.push(current);
      if (client?.type === 'asset' && manifest) {
        // Vite emits the merged client inventory on its final output variant.
        const obsolete = new Set<string>();
        for (const files of outputs)
          for (const file of files.removed ?? []) obsolete.add(file);
        for (const files of outputs)
          for (const file of files.files) obsolete.delete(file);
        const projected =
          obsolete.size && cleanClientInventory(manifest, obsolete);
        if (projected) client.source = projected;
      }
      if (server?.type === 'asset' && ssr) {
        // Vite's SSR registry accumulates entries. Keep paths belonging to
        // current outputs in this directory, including successful sibling variants.
        const projected = cleanServerInventory(
          ssr,
          outputs.filter(({ directory }) => directory === current.directory),
          known,
        );
        if (projected !== undefined) server.source = projected;
      }
      if (isWrite) pendingOutputs.set(output, current);
      else publishedOutputs.set(output, current);
    },
  };
};
