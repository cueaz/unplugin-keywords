/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { type FSWatcher, watch } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { DeclarationInventory } from './declaration-inventory.js';
import { KeywordError } from './diagnostics.js';
import { getKeywordifiedPackages } from './discovery.js';
import { readKeywordSource } from './extract-files.js';
import { forEachInput, isMissing } from './io.js';
import { namespaces } from './model.js';
import { COMPONENT_FILE, SOURCE_FILE } from './source-id.js';
import {
  type IgnoreScope,
  ignored,
  type Subtree,
  sourceFiles,
} from './workspace-files.js';

interface Directory {
  root: string;
  watcher: FSWatcher | undefined;
  scope: IgnoreScope | undefined;
  children: Set<string>;
}

interface WatchOptions {
  selected: ReadonlySet<string> | undefined;
  project: string;
  inventory: DeclarationInventory;
  generated: ReadonlySet<string>;
  components: boolean;
  silent: boolean;
  signal: AbortSignal;
  onError: (error: unknown) => void;
}

export const watchWorkspace = async ({
  selected,
  project,
  inventory,
  generated,
  components,
  silent,
  signal,
  onError,
}: WatchOptions): Promise<void> => {
  if (signal.aborted) return;
  const roots = new Set([
    project,
    ...(selected ? [] : await getKeywordifiedPackages(project)),
  ]);
  const directories = new Map<string, Directory>();
  const pending = new Set<string>();
  let wake: (() => void) | undefined;
  let failure: Error | undefined;

  const notify = () => wake?.();

  // macOS and Windows can subscribe once per tree. On Linux subscribe only
  // to visited directories so ignored dependency trees cost no watches.
  const recursive =
    process.platform === 'darwin' || process.platform === 'win32';

  const subscribe = (directory: string) => {
    const watcher = watch(directory, { recursive }, (event, name) => {
      const file = name ? join(directory, name) : directory;
      if (selected) {
        if (name && !selected.has(file)) return;
        pending.add(file);
        notify();
        return;
      }
      if (name && !directories.has(dirname(file))) return;
      const leaf = basename(file);
      if (leaf === 'node_modules' || leaf === '.git' || generated.has(file))
        return;
      if (
        name &&
        event === 'change' &&
        leaf !== '.gitignore' &&
        !SOURCE_FILE.test(leaf) &&
        !COMPONENT_FILE.test(leaf)
      )
        return;
      pending.add(leaf === '.gitignore' ? dirname(file) : file);
      notify();
    });
    watcher.on('error', (error) => {
      failure = error;
      notify();
    });
    return watcher;
  };

  const enter = (directory: string, root: string) => {
    // Subscribe before enumeration so a save during initial extraction isn't lost.
    const watcher =
      !recursive || root === directory ? subscribe(directory) : undefined;
    const entry: Directory = {
      watcher,
      root,
      scope: undefined,
      children: new Set(),
    };
    directories.set(directory, entry);
    if (directory !== root)
      directories.get(dirname(directory))?.children.add(directory);
    return entry;
  };

  const forget = (file: string) => {
    const entry = directories.get(file);
    if (entry) {
      entry.watcher?.close();
      directories.delete(file);
      for (const child of entry.children) forget(child);
    } else inventory.update(file);
    directories.get(dirname(file))?.children.delete(file);
  };

  let initialized = false;

  const read = async (file: string) => {
    if (signal.aborted) return;
    try {
      const keys = await readKeywordSource(
        file,
        components ? project : undefined,
      );
      inventory.update(file, keys);
      const children = directories.get(dirname(file))?.children;
      if (namespaces.some((ns) => keys[ns].size)) children?.add(file);
      else children?.delete(file);
    } catch (error) {
      if (isMissing(error)) return forget(file);
      // Never replace a committed workspace with a partial initial scan.
      // Once running, a broken edit keeps that file’s previous contribution.
      if (
        !initialized ||
        !(error instanceof KeywordError) ||
        error.category !== 'source'
      )
        throw error;
      onError(error);
    }
  };

  const scan = async (subtree?: Subtree) =>
    forEachInput(
      sourceFiles(roots, project, generated, { signal, enter, subtree }),
      read,
    );

  const refresh = async (file: string) => {
    if (selected && !selected.has(file)) return forEachInput(selected, read);
    const parent = directories.get(dirname(file));
    const root = roots.has(file) ? file : parent?.root;

    const info = await lstat(file).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
      return undefined;
    });
    if (selected) return info?.isFile() ? read(file) : forget(file);
    if (!root) return;
    const inherited = file === root ? undefined : parent?.scope;
    if (directories.has(file) || !info?.isFile()) forget(file);
    if (file === root && !info?.isDirectory()) {
      throw new Error(
        'Watched source root disappeared. Restart the keywords watcher.',
      );
    }
    if (info?.isDirectory() && !ignored(inherited, file, true)) {
      await scan({ directory: file, root, inherited });
    } else if (
      info?.isFile() &&
      (SOURCE_FILE.test(file) || COMPONENT_FILE.test(file)) &&
      !ignored(inherited, file, false)
    ) {
      await read(file);
    }
  };

  signal.addEventListener('abort', notify);
  try {
    if (selected) {
      if (recursive) enter(project, project);
      else
        for (const dir of new Set([...selected].map((file) => dirname(file))))
          enter(dir, dir);
      await forEachInput(selected, read);
    } else await scan();
    if (failure) throw failure;
    if (!signal.aborted) await inventory.flush();
    initialized = true;
    if (!silent && !signal.aborted)
      console.error('Watching for keyword changes...');
    while (!signal.aborted) {
      if (failure) throw failure;
      if (!pending.size) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
        continue;
      }
      // Coalesce atomic editor saves. Events arriving during a flush belong
      // to the next batch, never to a concurrently publishing generation.
      await delay(15);
      // A subtree refresh already enumerates every descendant in the batch.
      const batch = [...pending].filter((file) => {
        for (
          let dir = dirname(file);
          directories.has(dir);
          dir = dirname(dir)
        ) {
          if (pending.has(dir)) return false;
          if (dir === dirname(dir)) break;
        }
        return true;
      });
      pending.clear();
      for (const file of batch) {
        if (signal.aborted) return;
        await refresh(file);
      }
      if (failure) throw failure;
      if (!signal.aborted) await inventory.flush();
    }
  } finally {
    signal.removeEventListener('abort', notify);
    for (const entry of directories.values()) entry.watcher?.close();
  }
};
