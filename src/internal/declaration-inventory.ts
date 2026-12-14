/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { emptyKeywords, type KeywordSet, namespaces } from './model.js';
import { hasPublishedDeclarations, writeGraphDeclarations } from './typegen.js';

export class DeclarationInventory {
  readonly #modules = new Map<string, KeywordSet>();
  readonly #references = {
    local: new Map<string, number>(),
    public: new Map<string, number>(),
    raw: new Map<string, number>(),
  };
  #dirty = false;
  #initial = true;
  #pending: Promise<void> = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly output: () => string,
    private readonly publish?: (
      directory: string,
      keys: KeywordSet,
    ) => Promise<void>,
  ) {}

  update(id: string, keywords?: KeywordSet): void {
    const previous = this.#modules.get(id);
    if (!previous && !keywords) return;
    for (const ns of namespaces) {
      const count = this.#references[ns];
      for (const key of previous?.[ns] ?? []) {
        if (keywords?.[ns].has(key)) continue;
        const total = count.get(key)! - 1;
        if (total) count.set(key, total);
        else {
          count.delete(key);
          this.#dirty = true;
        }
      }
      for (const key of keywords?.[ns] ?? []) {
        if (previous?.[ns].has(key)) continue;
        const total = count.get(key) ?? 0;
        count.set(key, total + 1);
        if (!total) this.#dirty = true;
      }
    }
    if (keywords && namespaces.some((ns) => keywords[ns].size))
      this.#modules.set(id, keywords);
    else this.#modules.delete(id);
  }

  retain(ids: Iterable<string>, scope?: string): void {
    if (this.#modules.size === 0) return;
    const prefix = scope === undefined ? '' : `${scope}\0`;
    const active = new Set<string>();
    for (const id of ids) {
      const key = `${prefix}${id}`;
      if (this.#modules.has(key)) active.add(key);
    }
    for (const id of this.#modules.keys()) {
      if (id.startsWith(prefix) && !active.has(id)) this.update(id);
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
    if (!this.#dirty && !this.#initial) return this.#pending;
    const reconcile = !this.#dirty;
    this.#initial = false;
    const keywords = emptyKeywords();
    for (const ns of namespaces)
      keywords[ns] = new Set(this.#references[ns].keys());
    this.#dirty = false;
    const directory = this.output();
    const write = async () => {
      if (this.publish) return this.publish(directory, keywords);
      if (reconcile && !(await hasPublishedDeclarations(directory))) return;
      await writeGraphDeclarations(directory, keywords);
    };
    this.#pending = this.#pending.then(write, write).catch((error: unknown) => {
      this.#dirty = true;
      throw error;
    });
    return this.#pending;
  }
}
