/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { KeywordError } from './diagnostics.js';
import { isMissing } from './io.js';

const identity = async (): Promise<string> => {
  const host = [process.platform, hostname()];
  if (process.platform === 'linux') {
    const scope = await Promise.all([
      readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
      readlink('/proc/self/ns/pid'),
    ]).catch(() => [randomUUID()]);
    host.push(...scope);
  }
  return createHash('sha256').update(host.join('\0')).digest('hex');
};

const markerPath = (id: string): string =>
  join(tmpdir(), `.keywords-publisher-${id}`);

const errno = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

const removeEmptyLock = async (directory: string): Promise<void> => {
  try {
    await rmdir(directory);
  } catch (error) {
    if (
      !isMissing(error) &&
      !['ENOTEMPTY', 'EEXIST'].includes(errno(error) ?? '')
    )
      throw error;
  }
};

const processExited = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (errno(error) === 'ESRCH') return true;
    if (errno(error) === 'EPERM') return false;
    throw error;
  }
};

const lockEntries = (directory: string): Promise<string[]> =>
  readdir(directory).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });

const waitForPublisher = async (
  directory: string,
  host: string,
): Promise<void> => {
  const files = await lockEntries(directory);
  if (!files.length) return removeEmptyLock(directory);
  const owner = files[0]!;
  const match = /^([a-f0-9]{64})\.(\d{1,10})\.([a-f0-9-]{36})$/.exec(owner);
  if (files.length !== 1 || !match || Number(match[2]) < 1)
    throw new Error('Unrecognized declaration publication lock.');
  const [, ownerHost, pid, id] = match;
  const marker = markerPath(id!);
  if (
    ownerHost !== host ||
    !(await lstat(marker).then(
      (info) => info.isFile(),
      (error: unknown) => {
        if (isMissing(error)) return false;
        throw error;
      },
    ))
  ) {
    // The owner may have finished while this process was reading the marker.
    if (!(await lockEntries(directory)).includes(owner)) return;
    throw new Error(
      'A declaration publisher is active in a different process namespace.',
    );
  }
  if (!processExited(Number(pid))) {
    await setTimeout(20);
    return;
  }
  // Remove the exact owner only. A concurrent waiter cannot remove a new lock.
  await rm(join(directory, owner), { force: true });
  await removeEmptyLock(directory);
  await rm(marker, { force: true });
};

let hostIdentity: Promise<string> | undefined;

export const publishDeclarations = async (
  directory: string,
  publish: () => Promise<void>,
  timeoutMs = 60_000,
): Promise<void> => {
  const lock = join(directory, '.keywords-publication');
  const id = randomUUID();
  const marker = markerPath(id);
  let staged: string | undefined;
  let marked = false;
  try {
    hostIdentity ??= identity();
    const host = await hostIdentity;
    const owner = `${host}.${process.pid}.${id}`;
    await mkdir(directory, { recursive: true, mode: 0o755 });
    if (!(await lstat(directory)).isDirectory())
      throw new KeywordError(
        'IO_ERROR',
        'Declaration output must be a directory, not a symlink.',
        { location: { file: directory } },
      );
    const pending = await mkdtemp(join(directory, '.keywords-lock-'));
    staged = pending;
    await writeFile(join(pending, owner), '', { flag: 'wx' });
    await writeFile(marker, '', { flag: 'wx', mode: 0o600 });
    marked = true;
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      if (performance.now() >= deadline)
        throw new KeywordError(
          'IO_ERROR',
          'Timed out waiting for declaration publication. Check the active writer before retrying.',
          { location: { file: lock } },
        );
      try {
        // A rename cannot replace somebody else's nonempty lock directory.
        await rename(pending, lock);
        staged = undefined;
        break;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(errno(error) ?? ''))
          throw error;
        const existing = await lstat(lock).catch((cause: unknown) => {
          if (isMissing(cause)) return undefined;
          throw cause;
        });
        if (existing && !existing.isDirectory()) throw error;
        if (!existing) {
          if (errno(error) === 'EPERM') throw error;
          continue;
        }
        await waitForPublisher(lock, host);
      }
    }
    try {
      await publish();
    } finally {
      await unlink(join(lock, owner));
      await removeEmptyLock(lock);
    }
  } catch (cause) {
    if (cause instanceof KeywordError) throw cause;
    throw new KeywordError(
      'IO_ERROR',
      'Cannot publish generated declarations.',
      {
        cause,
        location: { file: directory },
      },
    );
  } finally {
    if (staged) await rm(staged, { recursive: true, force: true });
    if (marked) await rm(marker, { force: true });
  }
};
