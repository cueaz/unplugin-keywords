/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { realpathSync } from 'node:fs';

export const canonicalContext = <
  Compiler extends { options: { context?: string } },
>(adapter: {
  apply(compiler: Compiler): void;
}) => ({
  apply(compiler: Compiler): void {
    const { options } = compiler;
    const context = options.context;
    // unplugin captures the path to its virtual files during registration.
    // Resolution can use the real path even when the project has a linked path.
    if (!context) {
      adapter.apply(compiler);
      return;
    }
    options.context = realpathSync.native(context);
    try {
      adapter.apply(compiler);
    } finally {
      options.context = context;
    }
  },
});
