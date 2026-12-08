/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { dirname, join } from 'node:path';
import { KeywordError } from './diagnostics.js';
import { limits } from './model.js';

export const isMissing = (error: unknown): boolean =>
  (error instanceof KeywordError
    ? (error.cause as NodeJS.ErrnoException)
    : (error as NodeJS.ErrnoException)
  )?.code === 'ENOENT';

/** Each worker pulls its next input only after processing the current one. */
export async function forEachInput<T>(
  inputs: Iterable<T> | AsyncIterable<T>,
  visit: (input: T) => Promise<void>,
  concurrency = availableParallelism(),
): Promise<void> {
  const iterator = (async function* () {
    yield* inputs;
  })();
  let failure: { reason: unknown } | undefined;
  const work = async () => {
    while (!failure) {
      try {
        const next = await iterator.next();
        if (next.done || failure) return;
        await visit(next.value);
      } catch (reason) {
        failure ??= { reason };
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, work));
  if (failure) {
    await iterator.return(undefined).catch(() => {});
    throw failure.reason;
  }
}

let readingBytes = 0;
const readersWaiting = new Set<() => void>();

const reserveReadBytes = async (bytes: number): Promise<void> => {
  while (readingBytes + bytes > limits.sourceSetBytes) {
    await new Promise<void>((resume) => readersWaiting.add(resume));
  }
  readingBytes += bytes;
};

const releaseReadBytes = (bytes: number): void => {
  readingBytes -= bytes;
  for (const resume of readersWaiting) resume();
  readersWaiting.clear();
};

export const readText = async (
  file: string,
  limit = limits.sourceBytes,
): Promise<string> => {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > limit)
      throw new KeywordError(
        'INPUT_LIMIT',
        'Expected a regular file within the byte limit.',
        { location: { file } },
      );
    const handle = await open(
      file,
      constants.O_RDONLY |
        (process.platform === 'win32' ? 0 : constants.O_NONBLOCK),
    );
    try {
      const current = await handle.stat();
      if (!current.isFile() || current.size > limit)
        throw new KeywordError(
          'INPUT_LIMIT',
          'Input changed or exceeds the byte limit.',
          { location: { file } },
        );
      await reserveReadBytes(current.size);
      try {
        const data = Buffer.allocUnsafe(current.size + 1);
        let size = 0;
        while (size < data.length) {
          const { bytesRead } = await handle.read(
            data,
            size,
            data.length - size,
            null,
          );
          if (!bytesRead) break;
          size += bytesRead;
        }
        if (size > current.size)
          throw new KeywordError('IO_ERROR', 'Input grew while reading.', {
            location: { file },
          });
        return new TextDecoder('utf-8', {
          fatal: true,
          ignoreBOM: true,
        }).decode(data.subarray(0, size));
      } finally {
        releaseReadBytes(current.size);
      }
    } finally {
      await handle.close();
    }
  } catch (cause) {
    if (cause instanceof KeywordError) throw cause;
    throw new KeywordError('IO_ERROR', 'Cannot read input.', {
      cause,
      location: { file },
    });
  }
};

/** A stable file path and atomic replacement let the language service observe complete declarations. */
export const writeText = async (file: string, text: string): Promise<void> => {
  if (Buffer.byteLength(text) > limits.sourceSetBytes)
    throw new KeywordError(
      'INPUT_LIMIT',
      'Generated output exceeds the byte limit.',
    );
  try {
    try {
      const existing = await lstat(file);
      if (!existing.isSymbolicLink() && !existing.isFile()) {
        throw new KeywordError('IO_ERROR', 'Generated output must be a file.');
      }
      if (
        existing.isFile() &&
        (process.platform === 'win32' || (existing.mode & 0o777) === 0o600) &&
        (await readText(file, limits.sourceSetBytes)) === text
      )
        return;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(dirname(file), '.keywords-'));
    try {
      const temporary = join(staging, 'output');
      await writeFile(temporary, text, { mode: 0o600 });
      await rename(temporary, file);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } catch (cause) {
    if (cause instanceof KeywordError) throw cause;
    throw new KeywordError('IO_ERROR', 'Cannot publish generated output.', {
      cause,
      location: { file },
    });
  }
};
