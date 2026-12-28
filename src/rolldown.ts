/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { Plugin, RolldownPlugin } from 'rolldown';

import { buildPlugin } from './internal/build-plugin.js';
import type { Options } from './internal/options.js';

const keywords = (options: Options): Plugin =>
  buildPlugin<RolldownPlugin | { name: string }>(
    options,
    (plugins) => plugins.rolldown,
  );

export default keywords;
export type { Options };
