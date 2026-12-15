/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { KeywordError } from './diagnostics.js';
import { isMissing, readText } from './io.js';

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const readPackageMetadata = async (
  file: string,
): Promise<Record<string, unknown>> => {
  try {
    const text = await readText(file);
    const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!isRecord(value)) throw new Error('Expected package metadata.');
    if (
      value.keywordified !== undefined &&
      typeof value.keywordified !== 'boolean'
    )
      throw new KeywordError(
        'DISCOVERY_ERROR',
        'keywordified must be a boolean.',
        { location: { file } },
      );
    return value;
  } catch (cause) {
    if (isMissing(cause)) throw cause;
    if (
      cause instanceof KeywordError &&
      (cause.code === 'INPUT_LIMIT' || cause.code === 'DISCOVERY_ERROR')
    )
      throw cause;
    throw new KeywordError('DISCOVERY_ERROR', 'Cannot read package metadata.', {
      cause,
      location: { file },
    });
  }
};
