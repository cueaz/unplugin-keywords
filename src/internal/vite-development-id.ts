/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { maxHeaderSize } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { KeywordError } from './diagnostics.js';
import { writeText } from './generated-files.js';
import { isMissing, READ_BUFFER_BUDGET } from './io.js';
import { type KeywordBinding, parseKeywordBinding } from './modules.js';
import { viteDevelopmentId } from './virtual-keywords.js';

let key: Buffer | undefined;
const signature = (realm: string, id: string): Buffer => {
  key ??= randomBytes(32);
  return createHmac('sha256', key)
    .update(realm)
    .update('\0')
    .update(id)
    .digest()
    .subarray(0, 16);
};

let routeDirectory: Promise<string> | undefined;
const storedRoutes = (): Promise<string> => {
  routeDirectory ??= mkdtemp(join(tmpdir(), 'keywords-vite-')).then(
    (directory) => {
      process.once('exit', () =>
        rmSync(directory, { force: true, recursive: true }),
      );
      return directory;
    },
    (error: unknown) => {
      routeDirectory = undefined;
      throw error;
    },
  );
  return routeDirectory;
};

const signedAddress = (realm: string, address: string): string =>
  `${address}.${signature(realm, address).toString('hex')}`;

export const encodeDevelopmentId = async (
  realm: string,
  generation: string,
  specifier: string,
): Promise<string> => {
  if (Buffer.byteLength(specifier) <= READ_BUFFER_BUDGET) {
    const data = deflateRawSync(specifier).toString('base64url');
    const address = signedAddress(realm, `\0m/d${generation}/${data}`);
    // Leave room for the request line, base URL, and ordinary browser headers.
    if (address.length <= maxHeaderSize / 2) return address;
  }

  // The process outlives individual Vite servers. Store one descriptor for
  // identical bindings across generations so an older URL can still link.
  const digest = createHash('sha256').update(specifier).digest('hex');
  const file = join(await storedRoutes(), digest);
  const existing = await readFile(file, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (existing === undefined) await writeText(file, specifier);
  else if (existing !== specifier)
    throw new KeywordError(
      'COLLISION',
      'Two development keyword bindings share an address.',
    );
  return signedAddress(realm, `\0m/s${generation}/${digest}`);
};

export const decodeDevelopmentId = async (
  realm: string,
  id: string,
): Promise<{ generation: string; binding: KeywordBinding }> => {
  const match = viteDevelopmentId.exec(id);
  if (match) {
    const [, kind, generation, data, tag] = match;
    const end = id.lastIndexOf('.');
    if (
      timingSafeEqual(
        signature(realm, id.slice(0, end)),
        Buffer.from(tag!, 'hex'),
      )
    ) {
      const specifier =
        kind === 'd'
          ? inflateRawSync(Buffer.from(data!, 'base64url'), {
              maxOutputLength: READ_BUFFER_BUDGET,
            }).toString()
          : /^[a-f0-9]{64}$/.test(data!) && routeDirectory
            ? await readFile(join(await routeDirectory, data!), 'utf8')
            : undefined;
      const binding = specifier && parseKeywordBinding(specifier, true);
      if (binding) return { generation: generation!, binding };
    }
  }
  throw new KeywordError(
    'INVALID_MODULE',
    'Unknown development keyword binding.',
  );
};
