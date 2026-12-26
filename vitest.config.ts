/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { defineConfig } from 'vitest/config';
import { commonPlugins } from './tsdown.config.js';

export default defineConfig({
  plugins: [...commonPlugins()],
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['test/internal/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'release',
          include: ['test/release.test.ts'],
        },
      },
      {
        test: {
          name: 'integration',
          include: ['test/bazel.test.ts', 'test/native-compilers/*.test.ts'],
          testTimeout: 600_000,
        },
      },
    ],
  },
});
