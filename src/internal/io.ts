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
import { dirname, join } from 'node:path';
import { KeywordError } from './diagnostics.js';
import { limits } from './model.js';

export const isMissing = (error: unknown): boolean =>
  (error instanceof KeywordError
    ? (error.cause as NodeJS.ErrnoException)
    : (error as NodeJS.ErrnoException)
  )?.code === 'ENOENT';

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
      const chunks: Buffer[] = [];
      let size = 0;
      while (size <= limit) {
        const chunk = Buffer.alloc(Math.min(65536, limit + 1 - size));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (!bytesRead) break;
        size += bytesRead;
        chunks.push(chunk.subarray(0, bytesRead));
      }
      if (size > limit)
        throw new KeywordError(
          'INPUT_LIMIT',
          'Input grew beyond the byte limit.',
          { location: { file } },
        );
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        Buffer.concat(chunks, size),
      );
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
