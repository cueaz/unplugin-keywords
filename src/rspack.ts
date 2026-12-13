/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createRspackPlugin } from 'unplugin';
import { canonicalContext } from './internal/canonical-context.js';
import { type Options, validateOptions } from './internal/options.js';
import { unpluginFactory } from './internal/plugin.js';
import type { ApplyPlugin } from './internal/registration.js';

const adapter = createRspackPlugin<Options, false>(unpluginFactory);
const keywords = (options: Options): ApplyPlugin => {
  validateOptions(options);
  return canonicalContext(adapter(options));
};

export default keywords;
export type { Options };
