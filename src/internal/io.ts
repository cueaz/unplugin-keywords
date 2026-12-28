/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { constants as bufferConstants } from 'node:buffer';
import { constants } from 'node:fs';
import { type FileHandle, open, stat } from 'node:fs/promises';
import { availableParallelism } from 'node:os';

import { KeywordError } from './diagnostics.js';

export const isMissing = (error: unknown): boolean =>
  (error instanceof KeywordError
    ? (error.cause as NodeJS.ErrnoException)
    : (error as NodeJS.ErrnoException)
  )?.code === 'ENOENT';

/** Each worker pulls its next input only after processing the current one. */
export const forEachInput = async <T>(
  inputs: Iterable<T> | AsyncIterable<T>,
  visit: (input: T) => Promise<void>,
  concurrency = availableParallelism(),
): Promise<void> => {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new RangeError('Input concurrency must be a positive integer.');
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
};

let readingBytes = 0;
export const READ_BUFFER_BUDGET = 64 * 1024 * 1024;
// A single line has to fit in memory even when the file is streamed.
export const MAX_LINE_CHARACTERS = READ_BUFFER_BUDGET / 2;
const readersWaiting: { bytes: number; resume: () => void }[] = [];

const canRead = (bytes: number): boolean =>
  readingBytes === 0 || readingBytes + bytes <= READ_BUFFER_BUDGET;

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
        current.size > READ_BUFFER_BUDGET &&
        !(await mightImportKeywords(handle, current.size))
      ) {
        const after = await handle.stat();
        if (after.size !== current.size || after.mtimeMs !== current.mtimeMs)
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
        if (
          size !== current.size ||
          (await handle.stat()).mtimeMs !== current.mtimeMs
        )
          throw new KeywordError('IO_ERROR', 'Input changed while reading.', {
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
  const checkLength = (length: number): void => {
    if (length > MAX_LINE_CHARACTERS)
      throw new KeywordError(
        'INPUT_LIMIT',
        'An input line exceeds the text buffer budget.',
        {
          location: { file },
        },
      );
  };

  try {
    if (!(await stat(file)).isFile())
      throw new KeywordError('IO_ERROR', 'Expected a regular input file.', {
        location: { file },
      });
    const handle = await open(
      file,
      constants.O_RDONLY |
        (process.platform === 'win32' ? 0 : constants.O_NONBLOCK),
    );
    try {
      if (!(await handle.stat()).isFile())
        throw new KeywordError(
          'IO_ERROR',
          'Input is no longer a regular file.',
          {
            location: { file },
          },
        );
      const decoder = new TextDecoder('utf-8', { fatal: true });

      const decode = (bytes?: Buffer): string => {
        try {
          return decoder.decode(bytes, { stream: bytes !== undefined });
        } catch (cause) {
          throw new KeywordError('INVALID_ENCODING', 'Expected UTF-8 input.', {
            cause,
            location: { file },
          });
        }
      };

      let partial = '';
      for await (const bytes of handle.createReadStream({ autoClose: false })) {
        const text = decode(bytes as Buffer);
        let start = 0;
        for (
          let end = text.indexOf('\n');
          end !== -1;
          end = text.indexOf('\n', start)
        ) {
          checkLength(partial.length + end - start);
          yield (partial + text.slice(start, end)).replace(/\r$/, '');
          partial = '';
          start = end + 1;
        }
        checkLength(partial.length + text.length - start);
        partial += text.slice(start);
      }
      const tail = decode();
      checkLength(partial.length + tail.length);
      partial += tail;
      if (partial) yield partial.replace(/\r$/, '');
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
}
