/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { KeywordError } from './diagnostics.js';

export interface Options {
  /** Append a URL-safe representation of the original keyword for development. */
  isDev: boolean;
  /** Seed for the local counter and the stable public token. */
  secret: string;
  /** Write a private keyword dictionary to keywords.json or to the specified path. */
  exportMap?: boolean | string;
}

export function validateOptions(options: unknown): asserts options is Options {
  if (
    typeof options !== 'object' ||
    options === null ||
    Array.isArray(options) ||
    !('isDev' in options) ||
    typeof options.isDev !== 'boolean' ||
    !('secret' in options) ||
    typeof options.secret !== 'string' ||
    !options.secret.isWellFormed()
  ) {
    throw new KeywordError(
      'INVALID_OPTIONS',
      'Expected a boolean isDev and a well-formed string secret.',
    );
  }
  const exportMap = 'exportMap' in options ? options.exportMap : undefined;
  if (
    exportMap !== undefined &&
    typeof exportMap !== 'boolean' &&
    (typeof exportMap !== 'string' ||
      !exportMap ||
      !exportMap.isWellFormed() ||
      exportMap.includes('\0'))
  ) {
    throw new KeywordError(
      'INVALID_OPTIONS',
      'exportMap must be a boolean or a nonempty file path.',
    );
  }
}
