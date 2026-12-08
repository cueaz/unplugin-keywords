/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */
import { realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import pLimit, { type LimitFunction } from 'p-limit';
import { KeywordError } from './diagnostics.js';
import { isMissing, readText } from './io.js';
import { limits } from './model.js';

const packageName = /^(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+$/;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
interface DiscoveryBudget {
  bytes: number;
}

const metadata = async (
  file: string,
  budget: DiscoveryBudget,
): Promise<Record<string, unknown>> => {
  try {
    const text = await readText(file);
    budget.bytes += Buffer.byteLength(text);
    if (budget.bytes > limits.sourceSetBytes)
      throw new KeywordError(
        'INPUT_LIMIT',
        'Dependency metadata exceeds the aggregate byte limit.',
      );
    const value: unknown = JSON.parse(text);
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

const dependencyRoot = async (
  name: string,
  start: string,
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
    try {
      if ((await stat(file)).isFile()) return await realpath(dirname(file));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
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
  limit: LimitFunction = pLimit(32),
): Promise<KeywordifiedDependency[]> => {
  const project = await realpath(resolve(root)),
    visited = new Set<string>(),
    found = new Map<string, Set<string>>(),
    queue: { root: string; name?: string }[] = [{ root: project }];
  const budget: DiscoveryBudget = { bytes: 0 };
  for (let index = 0; index < queue.length; index++) {
    const entry = queue[index]!,
      dir = entry.root;
    if (visited.has(dir)) {
      if (entry.name) found.get(dir)?.add(entry.name);
      continue;
    }
    visited.add(dir);
    if (visited.size > 50_000)
      throw new KeywordError(
        'INPUT_LIMIT',
        'Dependency inventory exceeds the limit.',
      );
    let pkg: Record<string, unknown>;
    try {
      pkg = await metadata(join(dir, 'package.json'), budget);
    } catch (error) {
      if (dir === project && isMissing(error)) continue;
      throw error;
    }
    if (pkg.keywordified !== undefined && typeof pkg.keywordified !== 'boolean')
      throw new KeywordError(
        'DISCOVERY_ERROR',
        'keywordified must be a boolean.',
        { location: { file: join(dir, 'package.json') } },
      );
    if (dir !== project && pkg.keywordified === true)
      found.set(dir, new Set(entry.name ? [entry.name] : []));
    const dependencies = new Set<string>();
    for (const field of [
      'dependencies',
      'peerDependencies',
      'optionalDependencies',
      ...(dir === project ? ['devDependencies'] : []),
    ]) {
      const values = pkg[field];
      if (values === undefined) continue;
      if (!record(values)) {
        throw new KeywordError(
          'DISCOVERY_ERROR',
          'Invalid dependency metadata.',
          {
            location: { file: join(dir, 'package.json') },
          },
        );
      }
      for (const name of Object.keys(values)) dependencies.add(name);
    }
    const resolved = await limit.map(dependencies, async (name) => ({
      name,
      root: await dependencyRoot(name, dir),
    }));
    for (const target of resolved) {
      if (target.root) queue.push({ name: target.name, root: target.root });
    }
  }
  return [...found]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([root, names]) => ({ root, names: [...names].sort() }));
};

export const getKeywordifiedPackages = async (
  root: string,
  limit?: LimitFunction,
): Promise<string[]> =>
  (await getKeywordifiedDependencies(root, limit)).map(
    (dependency) => dependency.root,
  );
