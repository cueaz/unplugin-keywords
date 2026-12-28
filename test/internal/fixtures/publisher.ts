/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';

const [root, key, fault] = process.argv.slice(2);
if (!root || !key) throw new Error('Missing publisher arguments');

// Stop the isolated child immediately after a real filesystem operation.
// Throwing instead would exercise rollback and finally blocks, not recovery.
if (fault) {
  const { rename, writeFile } = fs;

  const stop = (file: unknown) => {
    if (typeof file === 'string' && basename(file) === fault)
      process.kill(process.pid, 'SIGKILL');
  };

  fs.rename = async (from, to) => {
    await rename(from, to);
    stop(to);
  };
  fs.writeFile = async (file, data, options) => {
    await writeFile(file, data, options);
    stop(file);
  };
  syncBuiltinESMExports();
}

const { createRunner } = await import('../../../dist/api.js');
const keys = new Set([key]);
await createRunner({ root, silent: true }).save({
  local: keys,
  public: keys,
  raw: keys,
});
