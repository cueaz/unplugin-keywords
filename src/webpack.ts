/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createWebpackPlugin } from 'unplugin';

import { type Options, validateOptions } from './internal/options.js';
import { unpluginFactory } from './internal/plugin.js';
import type { ApplyPlugin } from './internal/registration.js';

const adapter = createWebpackPlugin<Options, false>(unpluginFactory);

const keywords = (options: Options): ApplyPlugin => {
  validateOptions(options);
  return adapter(options);
};

export default keywords;
export type { Options };
