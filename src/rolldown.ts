/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { Plugin } from 'rolldown';
import { createUnplugin } from 'unplugin';
import type { Options } from './internal/options.js';
import { unpluginFactory } from './internal/plugin.js';

const keywords: (options: Options) => Plugin = createUnplugin<Options, false>(
  unpluginFactory,
).rolldown;
export default keywords;
export type { Options };
