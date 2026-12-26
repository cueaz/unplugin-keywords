/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { dirname, resolve } from 'node:path';
import { KeywordAllocation } from './allocation.js';
import { KeywordError } from './diagnostics.js';
import { readText, writeText } from './io.js';
import { KeywordInventory } from './model.js';
import type { Options } from './options.js';
import {
  mapHeader,
  rejectKeywordExternals,
  verifyBufferedImports,
  verifyExportMap,
} from './output-guards.js';
import { DECLARATION_FILE, SOURCE_FILE } from './source-id.js';
import { emitTypedSource, inspectTypedSource } from './transform.js';

export interface TypedBuild {
  config: {
    dts?: boolean;
    entrypoints: string[];
    files?: Record<string, unknown>;
    root?: string;
    outdir?: string;
    external?: string[];
    minify?: boolean | { identifiers?: boolean };
    plugins: { setup: unknown }[];
  };
  onStart(callback: () => void): void;
  onEnd(
    callback: (result: {
      success: boolean;
      logs: readonly { message: string }[];
      outputs: { kind: string; text(): Promise<string> }[];
    }) => Promise<void>,
  ): void;
  onResolve(options: { filter: RegExp }, callback: () => never): void;
}

// onLoad changes the linker's input but not the type checker's source offsets.
// Bun's files overlay is visible to both before either starts.
export async function setupTypedBuild(
  build: TypedBuild,
  options: Options,
  setup: unknown,
) {
  const { config } = build;
  rejectKeywordExternals(config.external);
  if (
    config.plugins[0]?.setup !== setup ||
    config.minify === true ||
    (typeof config.minify === 'object' && config.minify.identifiers)
  )
    throw new KeywordError(
      'INVALID_OPTIONS',
      'Place keywords first and disable identifier minification for Bun dts.',
    );
  const map = options.exportMap
    ? resolve(
        config.root ?? '.',
        typeof options.exportMap === 'string'
          ? options.exportMap
          : 'keywords.json',
      )
    : undefined;
  verifyExportMap(map, { dir: config.outdir });
  const files: Record<string, unknown> = Object.create(null);
  for (const [file, source] of Object.entries(config.files ?? {}))
    files[resolve(file)] = source;
  const plan = new KeywordAllocation(options.secret, options.isDev);
  const inventory = new KeywordInventory();
  const runtimeLocals = new Set<string>();
  const inputs = new Map<string, string>();
  const pending = new Set(config.entrypoints.map((file) => resolve(file)));
  const { Bun } = globalThis as typeof globalThis & {
    Bun: { resolveSync(id: string, parent: string): string };
  };
  for (const file of pending) {
    if (!SOURCE_FILE.test(file) || DECLARATION_FILE.test(file)) continue;
    const source = files[file] ?? (await readText(file));
    if (typeof source !== 'string')
      throw new KeywordError(
        'INVALID_OPTIONS',
        'Supply Bun typed source files as strings.',
      );
    const info = inspectTypedSource(source, file, (specifier) => {
      if (!/^\.{1,2}\//.test(specifier) || config.external?.includes(specifier))
        return;
      const path = resolve(dirname(file), specifier);
      if (Object.hasOwn(files, path)) {
        pending.add(path);
        return;
      }
      try {
        pending.add(Bun.resolveSync(specifier, dirname(file)));
      } catch {
        // Bun still resolves external and plugin-provided modules at link time.
      }
    });
    if (!info) continue;
    inputs.set(file, source);
    inventory.merge(info.keywords);
    for (const key of info.runtimeKeywords.local) runtimeLocals.add(key);
    plan.setObjectChecks(file, info.objectChecks);
  }
  plan.complete(inventory.keywords, 'counter', runtimeLocals);
  for (const [file, source] of inputs)
    files[file] = emitTypedSource(source, file, (ns, key) =>
      plan.value(ns, key),
    );
  config.files = files;
  build.onStart(() => {
    rejectKeywordExternals(config.external);
    verifyExportMap(map, { dir: config.outdir });
  });
  build.onResolve({ filter: /^~keywords(?:-internal)?(?:\/|$)/ }, () => {
    throw new KeywordError(
      'INVALID_MODULE',
      'Bun dts requires statically resolvable relative imports for keyword sources.',
    );
  });
  build.onEnd(async (result) => {
    if (!result.success) return;
    if (!result.outputs.some((output) => output.kind === 'aot-source'))
      throw new KeywordError(
        'UNSAFE_DECLARATION',
        `Bun omitted the typed AOT source. ${result.logs.map((log) => log.message).join(' ')}`,
      );
    for (const output of result.outputs)
      if (output.kind === 'aot-source' || output.kind === 'declaration')
        verifyBufferedImports(await output.text(), true);
      else if (output.kind === 'entry-point' || output.kind === 'chunk')
        verifyBufferedImports(await output.text());
    if (map) await writeText(map, plan.mapText(), mapHeader);
  });
}
