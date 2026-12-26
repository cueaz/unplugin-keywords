/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { KeywordAllocation } from './allocation.js';
import type { Forwarded } from './forwarded-properties.js';
import {
  emptyKeywords,
  type KeywordSnapshot,
  type ObjectPropertyGraph,
} from './model.js';
import { addBinding, type KeywordBinding } from './modules.js';

// Only serializable analysis belongs in the host's module cache. Assignments
// depend on the other reachable modules and must be made anew for every build.
export interface ModuleFacts {
  keywordInventory?: KeywordSnapshot;
  keywordForwarded?: Forwarded;
  keywordObjectGraph?: ObjectPropertyGraph | null;
}

export class KeywordGraph {
  readonly declarations = new Map<string, KeywordSnapshot>();
  readonly forwarded = new Map<string, Forwarded>();
  readonly runtime = emptyKeywords();

  constructor(private readonly plan: KeywordAllocation) {}

  binding(binding: KeywordBinding): void {
    addBinding(this.runtime, binding);
  }

  module(id: string, facts: ModuleFacts | undefined): void {
    if (facts?.keywordInventory)
      this.declarations.set(id, facts.keywordInventory);
    if (facts?.keywordForwarded?.length)
      this.forwarded.set(id, facts.keywordForwarded);
    if (facts?.keywordObjectGraph)
      this.plan.setObjectChecks(id, facts.keywordObjectGraph);
  }
}
