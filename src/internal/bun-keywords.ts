/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { resolve } from 'node:path';

import type { KeywordAllocation } from './allocation.js';
import { PLUGIN_NAME } from './constants.js';
import { KeywordError } from './diagnostics.js';
import { emptyKeywords } from './model.js';
import { addBinding, renderBinding } from './modules.js';
import {
  externalKeyword,
  rejectKeywordExternals,
  verifyBufferedImports,
  verifyExportMap,
} from './output-guards.js';
import type { SetupPlugin } from './registration.js';
import {
  KEYWORD_VIRTUAL_ID,
  type VirtualKeywords,
} from './virtual-keywords.js';

interface BunBuild {
  config: {
    compile?: boolean | { outfile?: string; aot?: boolean };
    dts?: boolean;
    external?: readonly string[];
    outdir?: string;
    plugins: readonly SetupPlugin[];
    root?: string;
  };
  onLoad(
    constraints: { filter: RegExp; namespace: string },
    load: (args: {
      path: string;
      defer(): Promise<void>;
    }) => Promise<{ loader: 'js'; contents: string }>,
  ): void;
  onEnd(
    finish: (result: {
      success: boolean;
      outputs: readonly {
        kind: string;
        loader: string;
        text(): Promise<string>;
      }[];
    }) => Promise<void>,
  ): void;
}

interface BunKeywords {
  isDev: boolean;
  registration?: SetupPlugin | undefined;
  root(): string;
  mapPath(root: string): string | undefined;
  allocation(): KeywordAllocation;
  virtualKeywords: VirtualKeywords;
  finish(): Promise<void>;
}

export const setupBunKeywords = (build: BunBuild, keywords: BunKeywords) => {
  const { config } = build;
  const namespace = keywords.isDev ? PLUGIN_NAME : 'virtual-modules';

  const checkConfiguration = (): boolean => {
    if (config.dts)
      throw new KeywordError(
        'INVALID_OPTIONS',
        'Bun dts cannot preserve transformed keyword types reliably. Use compile: { aot: true } for an executable.',
      );
    const { compile, external, outdir, plugins } = config;
    rejectKeywordExternals(external);
    const toDisk = Boolean(outdir || compile);
    const first = plugins[0];
    const hasPriority = keywords.registration
      ? first?.setup === keywords.registration.setup
      : first?.name === namespace;
    if (toDisk && !hasPriority)
      throw new KeywordError(
        'INVALID_OPTIONS',
        'Place the keyword plugin first when Bun writes bundled output directly.',
      );
    const outfile = typeof compile === 'object' ? compile.outfile : undefined;
    verifyExportMap(keywords.mapPath(resolve(config.root ?? keywords.root())), {
      dir: outdir,
      file: outfile && resolve(outdir ?? '.', outfile),
    });
    return toDisk;
  };

  let toDisk = checkConfiguration();
  let configurationChecked = false;
  const keys = emptyKeywords();

  const isAot = () =>
    typeof config.compile === 'object' && config.compile?.aot === true;

  let completion: { ok: true } | { ok: false; error: unknown } | undefined;

  build.onLoad(
    { filter: KEYWORD_VIRTUAL_ID, namespace },
    async ({ path, defer }) => {
      const route = keywords.virtualKeywords.get(path);
      if (!route) throw externalKeyword();
      const plan = keywords.allocation();
      if (!completion) {
        addBinding(keys, route);
        await defer();
        if (!completion) {
          try {
            plan.complete(keys, 'counter');
            completion = { ok: true };
          } catch (error) {
            completion = { ok: false, error };
          }
        }
      }
      if (!completion.ok) throw completion.error;
      return {
        loader: 'js',
        contents: renderBinding(route, (namespace, key) =>
          JSON.stringify(plan.value(namespace, key)),
        ),
      };
    },
  );
  build.onEnd(async (result) => {
    if (!result.success) return;
    if (!toDisk)
      for (const output of result.outputs)
        if (
          (output.kind === 'entry-point' || output.kind === 'chunk') &&
          /^[jt]sx?$/.test(output.loader)
        )
          verifyBufferedImports(await output.text());
    await keywords.finish();
  });

  // Bun lets later plugin setups mutate the config before loading any input.
  return () => {
    if (!configurationChecked) {
      toDisk = checkConfiguration();
      configurationChecked = true;
    }
    return isAot();
  };
};
