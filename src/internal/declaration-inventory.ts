/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import {
  type KeywordSet,
  type KeywordSnapshot,
  type Namespace,
  namespaces,
} from './model.js';
import { SnapshotRetention } from './snapshot-retention.js';
import { hasPublishedDeclarations, writeGraphDeclarations } from './typegen.js';

// Each distinct (namespace, key) owns one string and counter. A module
// retains only references, not three sets and a fresh string per occurrence.
interface Reference {
  namespace: Namespace;
  key: string;
  count: number;
}

export class DeclarationInventory {
  readonly #modules = new Map<string, Reference[]>();
  readonly #references = {
    local: new Map<string, Reference>(),
    public: new Map<string, Reference>(),
    raw: new Map<string, Reference>(),
  };
  readonly #retention = new SnapshotRetention();
  #dirty = false;
  #initial = true;
  #pending: Promise<void> = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly output: () => string,
    private readonly publish?: (
      directory: string,
      keys: KeywordSnapshot,
      retention: SnapshotRetention,
    ) => Promise<void>,
  ) {}

  update(id: string, keywords?: KeywordSet): void {
    const previous = this.#modules.get(id);
    // Acquire before releasing so a key retained by this module never
    // transiently reaches zero and triggers an unnecessary publication.
    const next: Reference[] = [];
    if (keywords) {
      for (const namespace of namespaces) {
        const references = this.#references[namespace];
        for (const key of keywords[namespace]) {
          let entry = references.get(key);
          if (!entry) {
            entry = { namespace, key, count: 0 };
            references.set(key, entry);
            this.#dirty = true;
          }
          entry.count++;
          next.push(entry);
        }
      }
    }
    if (previous) {
      for (const entry of previous) {
        if (--entry.count === 0) {
          this.#references[entry.namespace].delete(entry.key);
          this.#dirty = true;
        }
      }
    }
    if (next.length) this.#modules.set(id, next);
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
    const keywords = {
      local: [...this.#references.local.keys()],
      public: [...this.#references.public.keys()],
      raw: [...this.#references.raw.keys()],
    };
    this.#dirty = false;
    const directory = this.output();
    const write = async () => {
      if (this.publish)
        return this.publish(directory, keywords, this.#retention);
      if (reconcile && !(await hasPublishedDeclarations(directory))) return;
      await writeGraphDeclarations(directory, keywords, this.#retention);
    };
    this.#pending = this.#pending.then(write, write).catch((error: unknown) => {
      this.#dirty = true;
      throw error;
    });
    return this.#pending;
  }
}
