/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { constants as bufferConstants } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  createReadStream,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import {
  link,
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
export const readBufferBudget = 64 * 1024 * 1024;
const readersWaiting: { bytes: number; resume: () => void }[] = [];
const canRead = (bytes: number): boolean =>
  readingBytes === 0 || readingBytes + bytes <= readBufferBudget;

const reserveReadBytes = (bytes: number): Promise<void> => {
  if (readersWaiting.length || !canRead(bytes))
    return new Promise((resume) => readersWaiting.push({ bytes, resume }));
  readingBytes += bytes;
  return Promise.resolve();
};

const releaseReadBytes = (bytes: number): void => {
  readingBytes -= bytes;
  while (readersWaiting.length && canRead(readersWaiting[0]!.bytes)) {
    const next = readersWaiting.shift()!;
    readingBytes += next.bytes;
    next.resume();
  }
};

const mightImportKeywords = async (
  handle: FileHandle,
  size: number,
): Promise<boolean> => {
  const block = Buffer.allocUnsafe(64 * 1024);
  for (let position = 0; position < size; ) {
    const { bytesRead } = await handle.read(
      block,
      0,
      Math.min(block.length, size - position),
      position,
    );
    if (bytesRead === 0) break;
    const bytes = block.subarray(0, bytesRead);
    // A module name uses either a literal tilde or a JavaScript escape.
    if (bytes.includes(0x7e) || bytes.includes(0x5c)) return true;
    position += bytesRead;
  }
  return false;
};

export const readText = async (
  file: string,
  { skipUnmarkedLargeSource = false } = {},
): Promise<string> => {
  try {
    const info = await stat(file);
    if (!info.isFile())
      throw new KeywordError('INPUT_LIMIT', 'Expected a regular input file.', {
        location: { file },
      });
    const handle = await open(
      file,
      constants.O_RDONLY |
        (process.platform === 'win32' ? 0 : constants.O_NONBLOCK),
    );
    try {
      const current = await handle.stat();
      if (!current.isFile())
        throw new KeywordError(
          'IO_ERROR',
          'Input is no longer a regular file.',
          {
            location: { file },
          },
        );
      if (
        skipUnmarkedLargeSource &&
        current.size > readBufferBudget &&
        !(await mightImportKeywords(handle, current.size))
      ) {
        if ((await handle.stat()).size !== current.size)
          throw new KeywordError('IO_ERROR', 'Input changed while reading.', {
            location: { file },
          });
        return '';
      }
      if (current.size > bufferConstants.MAX_STRING_LENGTH)
        throw new KeywordError(
          'INPUT_LIMIT',
          'Input needs a text buffer larger than the Node.js string limit.',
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

export async function* readLines(file: string): AsyncGenerator<string> {
  if (!(await stat(file)).isFile())
    throw new KeywordError('IO_ERROR', 'Expected a regular input file.', {
      location: { file },
    });
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let partial = '';
  for await (const bytes of createReadStream(file)) {
    const text = decoder.decode(bytes as Buffer, { stream: true });
    let start = 0;
    for (
      let end = text.indexOf('\n');
      end !== -1;
      end = text.indexOf('\n', start)
    ) {
      yield (partial + text.slice(start, end)).replace(/\r$/, '');
      partial = '';
      start = end + 1;
    }
    partial += text.slice(start);
  }
  partial += decoder.decode();
  if (partial) yield partial.replace(/\r$/, '');
}

const chunks = function* (lines: Iterable<string>): Iterable<string> {
  let buffered = '';
  for (const line of lines) {
    if (buffered.length + line.length > 64 * 1024) {
      if (buffered) yield buffered;
      buffered = line;
    } else buffered += line;
  }
  if (buffered) yield buffered;
};

const fileDigest = async (file: string): Promise<string> => {
  const hash = createHash('sha256');
  const fileHandle = await open(
    file,
    constants.O_RDONLY |
      (process.platform === 'win32'
        ? 0
        : constants.O_NOFOLLOW | constants.O_NONBLOCK),
  );
  try {
    if (!(await fileHandle.stat()).isFile())
      throw new KeywordError('IO_ERROR', 'Generated output must be a file.');
    for await (const bytes of fileHandle.createReadStream({ autoClose: false }))
      hash.update(bytes as Buffer);
  } finally {
    await fileHandle.close();
  }
  return hash.digest('hex');
};

export const verifyGeneratedFile = (file: string, header: Buffer): void => {
  try {
    if (lstatSync(file).isFile()) {
      const fd = openSync(
        file,
        constants.O_RDONLY |
          (process.platform === 'win32'
            ? 0
            : constants.O_NOFOLLOW | constants.O_NONBLOCK),
      );
      try {
        if (fstatSync(fd).isFile()) {
          const prefix = Buffer.allocUnsafe(header.length);
          if (
            readSync(fd, prefix, 0, prefix.length, 0) === prefix.length &&
            prefix.equals(header)
          )
            return;
        }
      } finally {
        closeSync(fd);
      }
    }
  } catch (cause) {
    if (isMissing(cause)) return;
    throw new KeywordError('IO_ERROR', 'Cannot inspect generated output.', {
      cause,
      location: { file },
    });
  }
  throw new KeywordError(
    'INVALID_OPTIONS',
    'The keyword map path already contains a different file.',
    { location: { file } },
  );
};

/** A stable file path and atomic replacement let the language service observe complete declarations. */
export const writeText = async (
  file: string,
  text: string | Iterable<string>,
  expectedHeader?: Buffer,
): Promise<void> => {
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(dirname(file), '.keywords-'));
    try {
      const temporary = join(staging, 'output');
      await writeFile(
        temporary,
        typeof text === 'string' ? text : chunks(text),
        { mode: 0o600 },
      );
      if (expectedHeader) {
        // Exclusively create a new destination. If someone created it while
        // this build was running, verify ownership before publishing.
        try {
          await link(temporary, file);
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        verifyGeneratedFile(file, expectedHeader);
      }
      try {
        const existing = await lstat(file);
        if (!existing.isSymbolicLink() && !existing.isFile())
          throw new KeywordError(
            'IO_ERROR',
            'Generated output must be a file.',
          );
        if (
          existing.isFile() &&
          (process.platform === 'win32' || (existing.mode & 0o777) === 0o600) &&
          existing.size === (await stat(temporary)).size &&
          (await fileDigest(file)) === (await fileDigest(temporary))
        )
          return;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      if (expectedHeader) verifyGeneratedFile(file, expectedHeader);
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
