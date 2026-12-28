/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { developmentRoute } from '../../src/internal/modules.js';
import {
  decodeDevelopmentId,
  encodeDevelopmentId,
} from '../../src/internal/vite-development-id.js';

describe('internal/vite-development-id', () => {
  it('shares oversized bindings across restarts only within the same server session', () => {
    const stored = new Map<string, string>();
    const keys = Array.from({ length: 1024 }, () => randomUUID()).sort();
    const route = developmentRoute('local', keys);
    const generation = randomUUID();
    const first = encodeDevelopmentId(stored, 'client', generation, route);
    const next = encodeDevelopmentId(stored, 'client', randomUUID(), route);

    expect(next).not.toBe(first);
    expect(stored.size).toBe(1);
    expect(decodeDevelopmentId(stored, 'client', first)).toMatchObject({
      generation,
      binding: { namespace: 'local', keys },
    });
    expect(() => decodeDevelopmentId(new Map(), 'client', first)).toThrow(
      'Unknown development keyword binding',
    );
    expect(() => decodeDevelopmentId(stored, 'ssr', first)).toThrow(
      'Unknown development keyword binding',
    );
    const altered = first.replace(generation, randomUUID());
    expect(() => decodeDevelopmentId(stored, 'client', altered)).toThrow(
      'Unknown development keyword binding',
    );
  });
});
