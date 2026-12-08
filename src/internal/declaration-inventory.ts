/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { type KeywordSet, mergeKeywords, namespaces } from './model.js';
import { writeDeclarations } from './typegen.js';

export class DeclarationInventory {
  readonly #modules = new Map<string, KeywordSet>();
  #dirty = false;
  #pending: Promise<void> = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly output: () => string) {}

  update(id: string, keywords?: KeywordSet): void {
    const previous = this.#modules.get(id);
    if (!keywords || namespaces.every((ns) => keywords[ns].size === 0)) {
      if (this.#modules.delete(id)) this.#dirty = true;
      return;
    }
    if (
      previous &&
      namespaces.every(
        (ns) =>
          previous[ns].size === keywords[ns].size &&
          [...previous[ns]].every((keyword) => keywords[ns].has(keyword)),
      )
    )
      return;
    this.#modules.set(id, keywords);
    this.#dirty = true;
  }

  retain(ids: Iterable<string>): void {
    if (this.#modules.size === 0) return;
    const active = new Set(ids);
    for (const id of this.#modules.keys()) {
      if (!active.has(id)) this.update(id);
    }
  }

  removeFile(file: string): void {
    for (const id of this.#modules.keys()) {
      if (id === file || id.startsWith(`${file}?`)) this.update(id);
    }
  }

  schedule(onError: (error: unknown) => void): void {
    if (!this.#dirty || this.#timer) return;
    this.#timer = setTimeout(() => {
      void this.flush().catch(onError);
    }, 25);
    this.#timer.unref();
  }

  async flush(): Promise<void> {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!this.#dirty) return this.#pending;
    const keywords = mergeKeywords(this.#modules.values());
    this.#dirty = false;
    const directory = this.output();
    const write = () => writeDeclarations(directory, keywords);
    this.#pending = this.#pending.then(write, write).catch((error: unknown) => {
      this.#dirty = true;
      throw error;
    });
    return this.#pending;
  }
}
