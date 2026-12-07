/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { Options } from './options.js';

export interface NamedPlugin {
  name: string;
}

export interface SetupPlugin extends NamedPlugin {
  setup(context: unknown): void | Promise<void>;
}

export interface ApplyPlugin {
  apply(context: unknown): void;
}

/** Root registration avoids loading type dependencies for unrelated hosts. */
export interface KeywordPlugins {
  rollup(options: Options): NamedPlugin;
  rolldown(options: Options): NamedPlugin;
  vite(options: Options): NamedPlugin;
  webpack(options: Options): ApplyPlugin;
  rspack(options: Options): ApplyPlugin;
  esbuild(options: Options): SetupPlugin;
  bun(options: Options): SetupPlugin;
  farm(options: Options): NamedPlugin;
  unloader(options: Options): NamedPlugin;
  rsbuild(options: Options): NamedPlugin;
  raw(options: Options, context: { framework: string }): NamedPlugin;
}
