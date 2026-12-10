/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createUnplugin } from 'unplugin';
import bun from './bun.js';
import esbuild from './esbuild.js';
import { PLUGIN_NAME } from './internal/constants.js';
import type { Options } from './internal/options.js';
import { unpluginFactory } from './internal/plugin.js';
import type { ApplyPlugin, KeywordPlugins } from './internal/registration.js';
import rolldown from './rolldown.js';
import rollup from './rollup.js';
import rspack from './rspack.js';
import vite from './vite.js';
import webpack from './webpack.js';

const adapters = createUnplugin<Options, false>(unpluginFactory);
const keywords: KeywordPlugins = {
  esbuild,
  rollup,
  vite,
  rolldown,
  webpack,
  rspack,
  rsbuild: (options) => ({
    name: PLUGIN_NAME,
    enforce: 'post',
    setup(context) {
      const api = context as {
        modifyRspackConfig(
          callback: (config: { plugins: ApplyPlugin[] }) => void,
        ): void;
      };
      api.modifyRspackConfig((config) => {
        config.plugins.push(rspack(options));
      });
    },
  }),
  bun,
  raw: adapters.raw,
};

export default keywords;
export type { Options };
