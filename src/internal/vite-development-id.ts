/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { maxHeaderSize } from 'node:http';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { KeywordError } from './diagnostics.js';
import { readBufferBudget } from './io.js';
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

export const encodeDevelopmentId = (
  realm: string,
  generation: string,
  specifier: string,
): string | undefined => {
  if (Buffer.byteLength(specifier) > readBufferBudget) return undefined;
  const data = deflateRawSync(specifier).toString('base64url');
  const address = `\0m/d${generation}/${data}`;
  const id = `${address}.${signature(realm, address).toString('hex')}`;
  // Leave room for the request line, base URL, and ordinary browser headers.
  if (id.length <= maxHeaderSize / 2) return id;
  return undefined;
};

export const decodeDevelopmentId = (
  realm: string,
  id: string,
): { generation: string; binding: KeywordBinding } => {
  const match = viteDevelopmentId.exec(id);
  if (match) {
    const [, generation, data, tag] = match;
    const end = id.lastIndexOf('.');
    if (
      timingSafeEqual(
        signature(realm, id.slice(0, end)),
        Buffer.from(tag!, 'hex'),
      )
    ) {
      const specifier = inflateRawSync(Buffer.from(data!, 'base64url'), {
        maxOutputLength: readBufferBudget,
      }).toString();
      const binding = parseKeywordBinding(specifier, true);
      if (binding) return { generation: generation!, binding };
    }
  }
  throw new KeywordError(
    'INVALID_MODULE',
    'Unknown development keyword binding.',
  );
};
