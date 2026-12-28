/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { SourceMapPayload } from 'node:module';

import { KeywordAllocation } from './allocation.js';
import type { NativeKeywordBuild } from './native-keywords.js';
import type { Options } from './options.js';

export type Scope = {
  meta?: { watchMode?: boolean };
  environment?: { config?: { consumer?: string } };
  resolve?: (
    source: string,
    importer: string,
  ) => Promise<{ id: string } | null>;
  getModuleInfo?: (id: string) => unknown;
  getCombinedSourcemap?: () => SourceMapPayload;
  getNativeBuildContext?:
    | (() => {
        framework: string;
        compilation?: object | undefined;
        build?: object | undefined;
      })
    | undefined;
};

// Hook contexts can change within one build. Use the host's stable owner
// when available, and the adapter instance for a standalone registration.
export function createBuildAllocations(
  { secret, isDev }: Options,
  nativeBuild: NativeKeywordBuild | undefined,
  sharedRollup: boolean,
) {
  const plans = new WeakMap<object, KeywordAllocation>();

  const create = () => new KeywordAllocation(secret, isDev);

  let standalone = create();

  function buildScope(context: Scope): object | undefined {
    const native = context.getNativeBuildContext?.();
    return (
      native?.compilation ??
      native?.build ??
      context.environment ??
      // Only raw Rollup registrations can share an adapter across builds.
      (sharedRollup ? context.getModuleInfo : undefined)
    );
  }

  function beginBuild(context: Scope): void {
    const owner = buildScope(context);
    if (owner && !nativeBuild) plans.set(owner, create());
    else standalone = create();
  }

  function allocation(context: Scope): KeywordAllocation {
    const owner = buildScope(context);
    if (!owner) return standalone;
    if (nativeBuild) return nativeBuild.allocation(owner);

    const existing = plans.get(owner);
    if (existing) return existing;

    const plan = create();
    plans.set(owner, plan);
    return plan;
  }

  return { beginBuild, allocation, buildScope };
}
