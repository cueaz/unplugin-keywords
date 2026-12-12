/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createBunPlugin } from 'unplugin';
import { PLUGIN_NAME } from './internal/constants.js';
import { type Options, validateOptions } from './internal/options.js';
import { createKeywordPlugin } from './internal/plugin.js';
import type { SetupPlugin } from './internal/registration.js';

const keywords = (options: Options): SetupPlugin => {
  validateOptions(options);
  const create = createBunPlugin<Options, false>((selected, meta) =>
    createKeywordPlugin(selected, meta, { root: process.cwd(), registration }),
  );
  const registration: SetupPlugin = {
    name: PLUGIN_NAME,
    setup(context) {
      return create(options).setup(
        context as Parameters<ReturnType<typeof create>['setup']>[0],
      );
    },
  };
  return registration;
};
export default keywords;
export type { Options };
