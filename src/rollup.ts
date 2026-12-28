/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { Plugin } from 'rollup';

import { buildPlugin } from './internal/build-plugin.js';
import type { Options } from './internal/options.js';

const keywords = (options: Options): Plugin =>
  buildPlugin<Plugin>(options, (plugins) => plugins.rollup);

export default keywords;
export type { Options };
