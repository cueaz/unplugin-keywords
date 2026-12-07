/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createWebpackPlugin } from 'unplugin';
import type { Options } from './internal/options.js';
import { unpluginFactory } from './internal/plugin.js';

import type { ApplyPlugin } from './internal/registration.js';

const keywords: (options: Options) => ApplyPlugin = createWebpackPlugin<
  Options,
  false
>(unpluginFactory);
export default keywords;
export type { Options };
