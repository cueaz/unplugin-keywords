/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

export interface Options {
  /** Append a URL-safe representation of the original keyword for development. */
  isDev: boolean;
  /** Seed for the local counter and the stable public token. */
  secret: string;
  /** Write a private keyword dictionary to keywords.json or to the specified path. */
  exportMap?: boolean | string;
}
