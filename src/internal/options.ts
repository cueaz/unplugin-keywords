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

export const validSecret = (secret: unknown): secret is string =>
  typeof secret === 'string' && secret.isWellFormed() && !secret.includes('\0');

export function validateOptions(options: unknown): asserts options is Options {
  if (
    typeof options !== 'object' ||
    options === null ||
    Array.isArray(options) ||
    !('isDev' in options) ||
    !Object.hasOwn(options, 'isDev') ||
    typeof options.isDev !== 'boolean' ||
    !('secret' in options) ||
    !Object.hasOwn(options, 'secret') ||
    !validSecret(options.secret)
  ) {
    throw new KeywordError(
      'INVALID_OPTIONS',
      'Expected a boolean isDev and a well-formed string secret without NUL characters.',
    );
  }
  if ('exportMap' in options && !Object.hasOwn(options, 'exportMap'))
    throw new KeywordError(
      'INVALID_OPTIONS',
      'exportMap must be an own option.',
    );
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
