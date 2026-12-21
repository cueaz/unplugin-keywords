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
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import {
  cp,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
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

export const chunks = function* (lines: Iterable<string>): Iterable<string> {
  let buffered = '';
  for (const line of lines) {
    if (buffered.length + line.length > 64 * 1024) {
      if (buffered) yield buffered;
      buffered = line;
    } else buffered += line;
  }
  if (buffered) yield buffered;
};

export const fileDigest = async (file: string): Promise<string> => {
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

const outputState = async (
  file: string,
  staged: string,
): Promise<'missing' | 'changed' | 'unchanged'> => {
  try {
    const existing = await lstat(file);
    if (!existing.isSymbolicLink() && !existing.isFile())
      throw new KeywordError('IO_ERROR', 'Generated output must be a file.', {
        location: { file },
      });
    const replacement = await stat(staged);
    if (
      existing.isFile() &&
      (process.platform === 'win32' ||
        (existing.mode & 0o777) === (replacement.mode & 0o777)) &&
      existing.size === replacement.size &&
      (await fileDigest(file)) === (await fileDigest(staged))
    )
      return 'unchanged';
    return 'changed';
  } catch (error) {
    if (!isMissing(error)) throw error;
    return 'missing';
  }
};

type Text = string | Iterable<string>;

const stageText = (file: string, text: Text, mode = 0o600) =>
  writeFile(file, typeof text === 'string' ? text : chunks(text), {
    mode,
  });

const linkUnavailable = (error: unknown): boolean =>
  ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(
    (error as NodeJS.ErrnoException).code ?? '',
  );

// Only callers holding the package publication lock may use recoverable
// staging. A process can die before writing even the first payload byte.
const STAGE_PREFIX = '.keywords-stage-';
const STAGE_MARKER = '.unplugin-keywords-stage-v1';

const packageStage = async (directory: string) => {
  const stage = await mkdtemp(join(directory, STAGE_PREFIX));
  await writeFile(join(stage, STAGE_MARKER), '', { flag: 'wx' });
  return stage;
};

export const discardInterruptedStages = async (directory: string) => {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      !/^\.keywords-stage-[a-zA-Z0-9]{6}$/.test(entry.name)
    )
      continue;
    const path = join(directory, entry.name);
    const files = await readdir(path, { withFileTypes: true });
    if (files.length) {
      if (
        !files.some((item) => item.name === STAGE_MARKER && item.isFile()) ||
        !files.every(
          (item) =>
            item.isFile() &&
            (item.name === STAGE_MARKER ||
              /^(?:output|[0-9]+\.(?:next|previous))$/.test(item.name)),
        )
      )
        continue;
      const marker = join(path, STAGE_MARKER);
      if ((await lstat(marker)).size !== 0) continue;
      for (const item of files)
        if (item.name !== STAGE_MARKER) await unlink(join(path, item.name));
      await unlink(marker);
    }
    await rmdir(path);
  }
};

/** A reader may keep referring to this content after the package is updated. */
export const writeTextVersion = async (
  directory: string,
  extension: '.d.ts' | '.jsonl',
  text: Text,
): Promise<string> => {
  try {
    await mkdir(directory, { recursive: true, mode: 0o755 });
    const staging = await packageStage(dirname(directory));
    try {
      const temporary = join(staging, 'output');
      await stageText(temporary, text, 0o644);
      const name = `${await fileDigest(temporary)}${extension}`;
      const file = join(directory, name);
      const state = await outputState(file, temporary);
      if (state === 'changed')
        throw new KeywordError(
          'IO_ERROR',
          'Immutable declaration snapshot differs from its expected contents or permissions.',
          { location: { file } },
        );
      if (state === 'missing') await rename(temporary, file);
      return name;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } catch (cause) {
    if (cause instanceof KeywordError) throw cause;
    throw new KeywordError(
      'IO_ERROR',
      'Cannot prepare a declaration snapshot.',
      {
        cause,
        location: { file: directory },
      },
    );
  }
};

/** Prepare and validate every member before replacing any of the stable paths. */
export const writeTextSet = async (
  directory: string,
  entries: ReadonlyMap<string, Text>,
  lockedPackage = false,
): Promise<void> => {
  try {
    await mkdir(directory, { recursive: true, mode: 0o755 });
    const staging = lockedPackage
      ? await packageStage(directory)
      : await mkdtemp(join(directory, '.keywords-'));
    let keepBackups = false;
    try {
      const outputs: { file: string; staged: string; backup?: string }[] = [];
      for (const [name, text] of entries) {
        const file = join(directory, name);
        const staged = join(staging, `${outputs.length}.next`);
        await stageText(staged, text, 0o644);
        const state = await outputState(file, staged);
        if (state === 'unchanged') {
          await rm(staged);
          continue;
        }
        const output: (typeof outputs)[number] = { file, staged };
        if (state === 'changed') {
          const backup = join(staging, `${outputs.length}.previous`);
          try {
            await link(file, backup);
          } catch (cause) {
            if (!linkUnavailable(cause)) throw cause;
            await cp(file, backup, {
              preserveTimestamps: true,
              verbatimSymlinks: true,
            });
          }
          output.backup = backup;
        }
        outputs.push(output);
      }

      const published: typeof outputs = [];
      try {
        for (const output of outputs) {
          await rename(output.staged, output.file);
          published.push(output);
        }
      } catch (cause) {
        const rollback = await Promise.allSettled(
          published
            .reverse()
            .map(({ backup, file }) =>
              backup ? rename(backup, file) : rm(file),
            ),
        );
        const failures = rollback.filter(
          (result) => result.status === 'rejected',
        );
        if (failures.length) {
          keepBackups = true;
          throw new AggregateError(
            [cause, ...failures.map(({ reason }) => reason)],
            'Cannot roll back generated output.',
          );
        }
        throw cause;
      }
    } finally {
      if (!keepBackups) await rm(staging, { recursive: true, force: true });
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
  }
};

export const generatedFileState = (
  file: string,
  header: Buffer,
): 'generated' | 'missing' | 'unrelated' => {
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
            return 'generated';
        }
      } finally {
        closeSync(fd);
      }
    }
  } catch (cause) {
    if (isMissing(cause)) return 'missing';
    throw new KeywordError('IO_ERROR', 'Cannot inspect generated output.', {
      cause,
      location: { file },
    });
  }
  return 'unrelated';
};
export const verifyGeneratedFile = (file: string, header: Buffer): void => {
  if (generatedFileState(file, header) !== 'unrelated') return;
  throw new KeywordError(
    'INVALID_OPTIONS',
    'The keyword map path already contains a different file.',
    { location: { file } },
  );
};

const publishNewFile = async (
  staged: string,
  file: string,
): Promise<boolean> => {
  try {
    await link(staged, file);
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'EEXIST') return false;
    if (!linkUnavailable(cause)) throw cause;
  }

  // Reserve the name exclusively, then replace the empty claim with the
  // complete staged file. A competing user file is never opened for writing.
  const claim = await open(file, 'wx', 0o600).catch((cause: unknown) => {
    if ((cause as NodeJS.ErrnoException).code === 'EEXIST') return undefined;
    throw cause;
  });
  if (!claim) return false;
  const owner = await claim.stat({ bigint: true }).finally(() => claim.close());
  const stillOwned = async () => {
    const current = await lstat(file, { bigint: true }).catch(
      (cause: unknown) => {
        if (isMissing(cause)) return undefined;
        throw cause;
      },
    );
    return current?.dev === owner.dev && current.ino === owner.ino;
  };
  if (!(await stillOwned())) return false;
  try {
    await rename(staged, file);
    return true;
  } catch (cause) {
    if (await stillOwned()) await rm(file);
    throw cause;
  }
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
      await stageText(temporary, text);
      if (expectedHeader) {
        // Exclusively create a new destination. If someone created it while
        // this build was running, verify ownership before publishing.
        if (await publishNewFile(temporary, file)) return;
        verifyGeneratedFile(file, expectedHeader);
      }
      if ((await outputState(file, temporary)) === 'unchanged') return;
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
