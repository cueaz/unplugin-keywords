/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createEsbuildPlugin } from 'unplugin';
import { PLUGIN_NAME } from './internal/constants.js';
import type { Options } from './internal/options.js';
import { unpluginFactory } from './internal/plugin.js';
import type { SetupPlugin } from './internal/registration.js';

const adapter = createEsbuildPlugin<Options, false>(unpluginFactory);
const keywords = (options: Options): SetupPlugin => ({
  ...adapter(options),
  name: PLUGIN_NAME,
});

export default keywords;
export type { Options };
