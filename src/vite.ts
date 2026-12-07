/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createUnplugin } from 'unplugin';
import type { Plugin } from 'vite';
import type { Options } from './internal/options.js';
import { unpluginFactory } from './internal/plugin.js';

const keywords: (options: Options) => Plugin = createUnplugin<Options, false>(
  unpluginFactory,
).vite;
export default keywords;
export type { Options };
