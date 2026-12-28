/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { RollupBuild } from 'rollup';
import { vi } from 'vitest';

import keywords, { type Options } from '../../../src/rollup.js';

// The options hook captures the project root synchronously. Keep the cwd
// override local to that call so concurrently running builds see their own root.
export const rollupKeywords = (root: string, options: Options) => {
  const plugin = keywords(options);
  const hook = plugin.options;
  if (!hook || typeof hook === 'function')
    throw new Error('Expected the Rollup options hook.');
  plugin.options = {
    ...hook,
    handler(input) {
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
      try {
        return hook.handler.call(this, input);
      } finally {
        cwd.mockRestore();
      }
    },
  };
  return plugin;
};

export const execute = async (build: RollupBuild) => {
  const { output } = await build.generate({ format: 'cjs' });
  const first = output[0];
  if (first.type !== 'chunk') throw new Error('Expected a JavaScript chunk.');
  const exports: Record<string, unknown> = {};
  new Function('exports', first.code)(exports);
  return { exports, code: first.code };
};
