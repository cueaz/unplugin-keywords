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
import { maxHeaderSize } from 'node:http';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

import { KeywordError } from './diagnostics.js';
import { READ_BUFFER_BUDGET } from './io.js';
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

const signedAddress = (realm: string, address: string): string =>
  `${address}.${signature(realm, address).toString('hex')}`;

export const encodeDevelopmentId = (
  stored: Map<string, string>,
  realm: string,
  generation: string,
  specifier: string,
): string => {
  if (Buffer.byteLength(specifier) <= READ_BUFFER_BUDGET) {
    const data = deflateRawSync(specifier).toString('base64url');
    const address = signedAddress(realm, `\0m/d${generation}/${data}`);
    // Leave room for the request line, base URL, and ordinary browser headers.
    if (address.length <= maxHeaderSize / 2) return address;
  }

  // Oversized routes must still link in a stale tab after Vite restarts.
  // Their lifetime is the server session, including its successor generations.
  const digest = createHash('sha256').update(specifier).digest('hex');
  const existing = stored.get(digest);
  if (existing === undefined) stored.set(digest, specifier);
  else if (existing !== specifier)
    throw new KeywordError(
      'COLLISION',
      'Two development keyword bindings share an address.',
    );
  return signedAddress(realm, `\0m/s${generation}/${digest}`);
};

export const decodeDevelopmentId = (
  stored: ReadonlyMap<string, string>,
  realm: string,
  id: string,
): { generation: string; binding: KeywordBinding } => {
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
          : stored.get(data!);
      const binding = specifier && parseKeywordBinding(specifier, true);
      if (binding) return { generation: generation!, binding };
    }
  }
  throw new KeywordError(
    'INVALID_MODULE',
    'Unknown development keyword binding.',
  );
};
