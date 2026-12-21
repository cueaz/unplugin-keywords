/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { Plugin, RolldownPlugin } from 'rolldown';
import { createUnplugin } from 'unplugin';
import { replaceBuildPlugin } from './internal/build-plugin.js';
import { PLUGIN_NAME } from './internal/constants.js';
import { type Options, validateOptions } from './internal/options.js';
import { createKeywordPlugin } from './internal/plugin.js';

const keywords = (options: Options): Plugin => {
  validateOptions(options);
  const registration: Plugin = {
    name: PLUGIN_NAME,
    options: {
      order: 'post',
      async handler(input) {
        const root = process.cwd();
        const create = createUnplugin<Options, false>((selected, meta) =>
          createKeywordPlugin(selected, meta, {
            root,
            treeshake: input.treeshake !== false,
          }),
        ).rolldown;
        return {
          ...input,
          plugins: await replaceBuildPlugin<RolldownPlugin | { name: string }>(
            input.plugins,
            registration,
            create(options),
          ),
        };
      },
    },
  };
  return registration;
};
export default keywords;
export type { Options };
