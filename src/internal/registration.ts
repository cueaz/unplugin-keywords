/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { Options } from './options.js';

const frameworks = [
  'bun',
  'rolldown',
  'rollup',
  'rspack',
  'vite',
  'webpack',
] as const;

type Framework = (typeof frameworks)[number];

export const supportsFramework = (
  framework: string,
): framework is Framework => {
  return frameworks.some((supported) => supported === framework);
};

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
  bun(options: Options): SetupPlugin;
  rsbuild(options: Options): SetupPlugin;
  raw(options: Options, context: { framework: Framework }): NamedPlugin;
}
