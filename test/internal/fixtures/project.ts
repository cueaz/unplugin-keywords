/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { onTestFinished } from 'vitest';

export async function project() {
  const directory = await mkdtemp(join(tmpdir(), 'unplugin-keywords project '));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return realpath(directory);
}
