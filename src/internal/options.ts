/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { type PublicProtocol, publicTokenLengths } from './constants.js';
import { KeywordError } from './diagnostics.js';

export interface Options {
  /** Append a URL-safe representation of the original keyword for development. */
  isDev: boolean;
  /** Seed for the local counter and the stable public token. */
  secret: string;
  /** Public token format shared by independently built consumers. Defaults to v2. */
  publicProtocol?: PublicProtocol;
  /** Write a private keyword dictionary to keywords.json or to the specified path. */
  exportMap?: boolean | string;
}

export function validateOptions(options: unknown): asserts options is Options {
  if (
    typeof options !== 'object' ||
    options === null ||
    !('isDev' in options) ||
    typeof options.isDev !== 'boolean' ||
    !('secret' in options) ||
    typeof options.secret !== 'string'
  ) {
    throw new KeywordError(
      'INVALID_OPTIONS',
      'Expected a boolean isDev and a string secret.',
    );
  }
  const exportMap = 'exportMap' in options ? options.exportMap : undefined;
  const protocol =
    'publicProtocol' in options ? options.publicProtocol : undefined;
  if (
    protocol !== undefined &&
    (typeof protocol !== 'string' ||
      !Object.hasOwn(publicTokenLengths, protocol))
  )
    throw new KeywordError(
      'INVALID_OPTIONS',
      'publicProtocol must be v1 or v2.',
    );
  if (
    exportMap !== undefined &&
    typeof exportMap !== 'boolean' &&
    (typeof exportMap !== 'string' || !exportMap || exportMap.includes('\0'))
  ) {
    throw new KeywordError(
      'INVALID_OPTIONS',
      'exportMap must be a boolean or a nonempty file path.',
    );
  }
}
