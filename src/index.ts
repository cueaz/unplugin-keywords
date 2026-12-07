/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createUnplugin } from 'unplugin';
import type { Options } from './internal/options.js';
import { unpluginFactory } from './internal/plugin.js';
import type { KeywordPlugins } from './internal/registration.js';

const keywords: KeywordPlugins = createUnplugin<Options, false>(
  unpluginFactory,
);
export default keywords;
export type { Options };
