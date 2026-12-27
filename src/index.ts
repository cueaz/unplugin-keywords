/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import bun from './bun.js';
import type { Options } from './internal/options.js';
import { createKeywordPlugin } from './internal/plugin.js';
import type { KeywordPlugins } from './internal/registration.js';
import rolldown from './rolldown.js';
import rollup from './rollup.js';
import rspack from './rspack.js';
import vite from './vite.js';
import webpack from './webpack.js';

const keywords: KeywordPlugins = {
  rollup,
  vite,
  rolldown,
  webpack,
  rspack,
  bun,
  raw: createKeywordPlugin,
};

export default keywords;
export type { Options };
