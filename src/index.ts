/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import bun from './bun.js';
import { PLUGIN_NAME } from './internal/constants.js';
import { type Options, validateOptions } from './internal/options.js';
import { createKeywordPlugin } from './internal/plugin.js';
import type { ApplyPlugin, KeywordPlugins } from './internal/registration.js';
import rolldown from './rolldown.js';
import rollup from './rollup.js';
import rspack from './rspack.js';
import vite from './vite.js';
import webpack from './webpack.js';

const keywords: KeywordPlugins = {
  rollup,
  vite,
  rolldown,
  webpack,
  rspack,
  rsbuild: (options) => {
    validateOptions(options);
    return {
      name: PLUGIN_NAME,
      enforce: 'post',
      setup(context) {
        const api = context as {
          modifyRspackConfig(
            callback: (config: { plugins?: ApplyPlugin[] }) => void,
          ): void;
        };
        api.modifyRspackConfig((config) => {
          config.plugins ??= [];
          config.plugins.push(rspack(options));
        });
      },
    };
  },
  bun,
  raw: createKeywordPlugin,
};

export default keywords;
export type { Options };
