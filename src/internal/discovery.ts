/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */
import { realpath } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { KeywordError } from './diagnostics.js';
import { forEachInput, isMissing, readText } from './io.js';

const packageName = /^(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+$/;
const canonicalDirectory = promisify(realpath.native);
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const metadata = async (file: string): Promise<Record<string, unknown>> => {
  try {
    const text = await readText(file);
    const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!record(value)) throw new Error('Expected package metadata.');
    return value;
  } catch (cause) {
    if (isMissing(cause)) throw cause;
    if (cause instanceof KeywordError && cause.code === 'INPUT_LIMIT')
      throw cause;
    throw new KeywordError('DISCOVERY_ERROR', 'Cannot read package metadata.', {
      cause,
      location: { file },
    });
  }
};

const workspaceRoot = async (directory: string): Promise<string> => {
  let current = directory;
  for (;;) {
    const exists = async (name: string) =>
      stat(join(current, name)).then(
        () => true,
        () => false,
      );
    if ((await exists('.git')) || (await exists('pnpm-workspace.yaml')))
      return current;
    const pkg = await metadata(join(current, 'package.json')).catch(
      () => undefined,
    );
    if (Array.isArray(pkg?.workspaces) || record(pkg?.workspaces))
      return current;
    const parent = dirname(current);
    if (parent === current) return directory;
    current = parent;
  }
};

const isInside = (directory: string, path: string): boolean => {
  const difference = relative(directory, path);
  return (
    !isAbsolute(difference) &&
    difference !== '..' &&
    !difference.startsWith(`..${sep}`)
  );
};

const dependencyRoot = async (
  name: string,
  start: string,
  boundary: string,
  manifests: Map<string, Promise<string | undefined>>,
): Promise<string | null> => {
  if (
    !packageName.test(name) ||
    name.split('/').some((part) => part === '.' || part === '..')
  )
    throw new KeywordError(
      'DISCOVERY_ERROR',
      'Invalid dependency package name.',
    );
  let dir = start;
  for (;;) {
    const file = join(dir, 'node_modules', name, 'package.json');
    let pending = manifests.get(file);
    if (!pending) {
      pending = stat(file)
        .then((info) =>
          info.isFile() ? canonicalDirectory(dirname(file)) : undefined,
        )
        .catch((error: unknown) => {
          if (
            isMissing(error) ||
            (error as NodeJS.ErrnoException)?.code === 'ENOTDIR'
          )
            return undefined;
          throw new KeywordError(
            'DISCOVERY_ERROR',
            'Cannot locate dependency package metadata.',
            {
              cause: error,
              location: { file },
            },
          );
        });
      manifests.set(file, pending);
    }
    const located = await pending;
    if (located) return located;
    const parent = dirname(dir);
    if (dir === boundary || parent === dir) return null;
    dir = parent;
  }
};

export interface KeywordifiedDependency {
  readonly root: string;
  readonly names: readonly string[];
}
/** Read installed metadata directly: exports conditions do not control build-time inventory. */
export const getKeywordifiedDependencies = async (
  root: string,
): Promise<KeywordifiedDependency[]> => {
  const project = await canonicalDirectory(resolve(root)).catch(
    (cause: unknown) => {
      throw new KeywordError(
        'DISCOVERY_ERROR',
        'Cannot locate the project root.',
        {
          cause,
          location: { file: resolve(root) },
        },
      );
    },
  );
  const projectBoundary = await workspaceRoot(project);
  const boundaries = new Map<string, Promise<string>>();
  const boundaryFor = (directory: string): string | Promise<string> => {
    if (isInside(projectBoundary, directory)) return projectBoundary;
    const known = boundaries.get(directory);
    if (known) return known;
    const boundary = workspaceRoot(directory);
    boundaries.set(directory, boundary);
    return boundary;
  };
  const namesByRoot = new Map([[project, new Set<string>()]]);
  const found = new Set<string>();
  const manifests = new Map<string, Promise<string | undefined>>();
  let frontier = [project];
  while (frontier.length) {
    const edges = new Map<string, Set<string>>();
    await forEachInput(frontier, async (dir) => {
      const file = join(dir, 'package.json');
      let pkg: Record<string, unknown>;
      try {
        pkg = await metadata(file);
      } catch (error) {
        if (dir === project && isMissing(error)) return;
        throw error;
      }
      if (
        pkg.keywordified !== undefined &&
        typeof pkg.keywordified !== 'boolean'
      )
        throw new KeywordError(
          'DISCOVERY_ERROR',
          'keywordified must be a boolean.',
          { location: { file } },
        );
      if (dir !== project && pkg.keywordified === true) found.add(dir);
      const dependencies = new Set<string>();
      for (const field of [
        'dependencies',
        'peerDependencies',
        'optionalDependencies',
        ...(dir === project ? ['devDependencies'] : []),
      ]) {
        const values = pkg[field];
        if (values === undefined) continue;
        if (!record(values))
          throw new KeywordError(
            'DISCOVERY_ERROR',
            'Invalid dependency metadata.',
            { location: { file } },
          );
        for (const name of Object.keys(values)) dependencies.add(name);
      }
      if (dependencies.size) edges.set(dir, dependencies);
    });
    const next: string[] = [];
    function* outgoing() {
      for (const [dir, dependencies] of edges)
        for (const name of dependencies) yield { dir, name };
    }
    await forEachInput(outgoing(), async ({ dir, name }) => {
      const linked = await dependencyRoot(
        name,
        dir,
        await boundaryFor(dir),
        manifests,
      );
      if (!linked) return;
      const names = namesByRoot.get(linked);
      if (names) names.add(name);
      else {
        namesByRoot.set(linked, new Set([name]));
        next.push(linked);
      }
    });
    frontier = next;
  }
  return [...found]
    .sort()
    .map((root) => ({ root, names: [...namesByRoot.get(root)!].sort() }));
};

export const getKeywordifiedPackages = async (
  root: string,
): Promise<string[]> =>
  (await getKeywordifiedDependencies(root)).map(
    (dependency) => dependency.root,
  );
