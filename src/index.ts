/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createUnplugin } from 'unplugin';
import bun from './bun.js';
import esbuild from './esbuild.js';
import type { Options } from './internal/options.js';
import { unpluginFactory } from './internal/plugin.js';
import type { KeywordPlugins } from './internal/registration.js';

const adapters = createUnplugin<Options, false>(unpluginFactory);
const keywords: KeywordPlugins = {
  esbuild,
  rollup: adapters.rollup,
  vite: adapters.vite,
  rolldown: adapters.rolldown,
  webpack: adapters.webpack,
  rspack: adapters.rspack,
  rsbuild: adapters.rsbuild,
  unloader: adapters.unloader,
  bun,
  raw: adapters.raw,
};

export default keywords;
export type { Options };
