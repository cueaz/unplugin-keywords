/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createEsbuildPlugin } from 'unplugin';
import type { Options } from './internal/options.js';
import { setupKeywordPlugin } from './internal/plugin.js';

const keywords = setupKeywordPlugin(createEsbuildPlugin<Options, false>);
export default keywords;
export type { Options };
