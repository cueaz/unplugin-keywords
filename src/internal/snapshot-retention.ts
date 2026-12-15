/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { Stats } from 'node:fs';
import { lstat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileDigest } from './io.js';
import { namespaces } from './model.js';

// Readers can resolve package.json and open the referenced file separately.
// Allow a full publisher wait interval after retirement, even for an old file.
export const readerGraceMs = 60_000;

// Owned by one running inventory. Never enumerate or adopt files found on disk.
// Only called under the publication lock after a successful package commit.
export class SnapshotRetention {
  #active = new Set<string>();
  readonly #retired = new Map<string, number>();
  #directory?: string;
  #last: Stats | undefined;

  constructor(private readonly now: () => number = () => performance.now()) {}

  // A different publisher may have reactivated any retired version.
  observe(record?: Stats) {
    if (
      !record ||
      !this.#last ||
      record.dev !== this.#last.dev ||
      record.ino !== this.#last.ino ||
      record.ctimeMs !== this.#last.ctimeMs
    ) {
      this.#active.clear();
      this.#retired.clear();
    }
  }

  async committed(directory: string, current: Set<string>) {
    if (directory !== this.#directory) {
      this.#directory = directory;
      this.#active.clear();
      this.#retired.clear();
    }
    this.#last = await lstat(join(directory, '..', 'package.json')).catch(
      () => undefined,
    );
    const now = this.now();
    for (const file of current) this.#retired.delete(file);
    for (const file of this.#active)
      if (!current.has(file)) this.#retired.set(file, now);
    this.#active = current;

    // A publication creates at most three declarations and one manifest.
    // Drain at that rate even after a long idle period.
    let remaining = namespaces.length + 1;
    for (const [name, since] of this.#retired) {
      if (now - since < readerGraceMs || remaining-- === 0) break;
      this.#retired.delete(name);
      const digest = /^([a-f0-9]{64})\.(?:d\.ts|jsonl)$/.exec(name)?.[1];
      if (!digest) continue;
      const file = join(directory, name);
      try {
        const info = await lstat(file);
        if (
          !info.isFile() ||
          info.nlink !== 1 ||
          (await fileDigest(file)) !== digest
        )
          continue;
        await unlink(file);
      } catch {
        // Cleanup is best effort. An unavailable file must never turn a
        // successful commit into a reported failure.
      }
    }
  }
}
