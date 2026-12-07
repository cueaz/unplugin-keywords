/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createFarmPlugin } from 'unplugin';
import type { Options } from './internal/options.js';
import { unpluginFactory } from './internal/plugin.js';

import type { NamedPlugin } from './internal/registration.js';

const keywords: (options: Options) => NamedPlugin = createFarmPlugin<
  Options,
  false
>(unpluginFactory);
export default keywords;
export type { Options };
