/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { constants } from 'node:fs';
import { lstat, open, opendir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileDigest, isMissing } from './io.js';

// This directory predates the retention index. A hash-shaped name alone
// does not establish ownership of an existing file.
async function generated(file: string, manifest: boolean): Promise<boolean> {
  const handle = await open(
    file,
    constants.O_RDONLY |
      (process.platform === 'win32'
        ? 0
        : constants.O_NOFOLLOW | constants.O_NONBLOCK),
  );
  try {
    const buffer = Buffer.alloc(32);
    const { bytesRead } = await handle.read(buffer);
    const prefix = buffer.toString('utf8', 0, bytesRead);
    return manifest
      ? bytesRead === 0 || /^\["(?:local|public|raw)","/.test(prefix)
      : prefix === '\nexport {\n};\n' || prefix.startsWith('declare const _$');
  } finally {
    await handle.close();
  }
}

// Run under the writer lock. Both roots are read from committed package
// records, never from watcher-local state or filesystem timestamps.
export async function sweepSnapshots(store: string, live: ReadonlySet<string>) {
  for await (const entry of await opendir(store)) {
    if (!entry.isFile() || live.has(entry.name)) continue;
    const match = /^([a-f0-9]{64})\.(d\.ts|jsonl)$/.exec(entry.name);
    if (!match) continue;
    const file = join(store, entry.name);
    try {
      const info = await lstat(file);
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        !(await generated(file, match[2] === 'jsonl')) ||
        (await fileDigest(file)) !== match[1]
      )
        continue;
      await unlink(file);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
}
