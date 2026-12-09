/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { describe, expect, it } from 'vitest';
import { forEachInput } from '../../src/internal/io.js';

describe('internal/io', () => {
  it('stops pulling files and closes the iterator after a failed batch', async () => {
    const visited: string[] = [];
    let closed = false;
    async function* files() {
      try {
        yield 'invalid.ts';
        yield 'unread.ts';
      } finally {
        closed = true;
      }
    }
    await expect(
      forEachInput(
        files(),
        async (file) => {
          visited.push(file);
          throw new Error('Invalid file');
        },
        1,
      ),
    ).rejects.toThrow('Invalid file');
    expect(visited).toEqual(['invalid.ts']);
    expect(closed).toBe(true);
  });
});
