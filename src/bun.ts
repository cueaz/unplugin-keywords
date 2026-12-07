/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createBunPlugin } from 'unplugin';
import type { Options } from './internal/options.js';
import { unpluginFactory } from './internal/plugin.js';

import type { SetupPlugin } from './internal/registration.js';

const keywords: (options: Options) => SetupPlugin = createBunPlugin<
  Options,
  false
>(unpluginFactory);
export default keywords;
export type { Options };
