/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { opendir } from 'node:fs/promises';
import * as path from 'node:path';

import ignore, { type Ignore } from 'ignore';

import { isMissing, readText } from './io.js';
import { COMPONENT_FILE, SOURCE_FILE } from './source-id.js';

export interface IgnoreScope {
  directory: string;
  rules: Ignore;
  parent: IgnoreScope | undefined;
}

const directoryIgnores = async (
  directory: string,
  parent: IgnoreScope | undefined,
): Promise<IgnoreScope | undefined> => {
  try {
    const content = await readText(path.join(directory, '.gitignore'));
    return { directory, rules: ignore().add(content), parent };
  } catch (error) {
    if (!isMissing(error)) throw error;
    return parent;
  }
};

export const ignored = (
  scope: IgnoreScope | undefined,
  file: string,
  directory: boolean,
): boolean => {
  for (let current = scope; current; current = current.parent) {
    const relative = path
      .relative(current.directory, file)
      .split(path.sep)
      .join('/');
    const match = current.rules.test(directory ? `${relative}/` : relative);
    if (match.ignored || match.unignored) return match.ignored;
  }
  return false;
};

export interface Subtree {
  directory: string;
  root: string;
  inherited: IgnoreScope | undefined;
}

interface Observation {
  signal: AbortSignal;
  enter: (
    directory: string,
    root: string,
  ) => { scope: IgnoreScope | undefined };
  subtree: Subtree | undefined;
}

export async function* sourceFiles(
  roots: ReadonlySet<string>,
  project: string,
  generated: ReadonlySet<string>,
  observation?: Observation,
): AsyncGenerator<string> {
  const subtree = observation?.subtree;
  for (const root of subtree ? [subtree.root] : roots) {
    const directories: { dir: string; inherited?: IgnoreScope | undefined }[] =
      [{ dir: subtree?.directory ?? root, inherited: subtree?.inherited }];
    while (directories.length) {
      const { dir, inherited } = directories.pop()!;
      try {
        if (observation?.signal.aborted) return;
        const observed = observation?.enter(dir, root);
        const ignores =
          root === project ? await directoryIgnores(dir, inherited) : undefined;
        if (observed) observed.scope = ignores;
        for await (const entry of await opendir(dir)) {
          if (observation?.signal.aborted) return;
          if (entry.name === '.git' || entry.name === 'node_modules') continue;
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (
              !roots.has(file) &&
              !generated.has(file) &&
              !ignored(ignores, file, true)
            )
              directories.push({ dir: file, inherited: ignores });
          } else if (
            entry.isFile() &&
            (SOURCE_FILE.test(entry.name) || COMPONENT_FILE.test(entry.name)) &&
            !generated.has(file) &&
            !ignored(ignores, file, false)
          ) {
            yield file;
          }
        }
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
  }
}
