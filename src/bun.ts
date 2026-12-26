/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createBunPlugin } from 'unplugin';
import { setupTypedBuild, type TypedBuild } from './internal/bun-typed.js';
import { PLUGIN_NAME } from './internal/constants.js';
import { type Options, validateOptions } from './internal/options.js';
import { createKeywordPlugin } from './internal/plugin.js';
import type { SetupPlugin } from './internal/registration.js';
import {
  DECLARATION_SOURCE_ID,
  RUNTIME_SOURCE_ID,
} from './internal/source-id.js';

interface BunFileBuild {
  onLoad(
    constraints: { filter: RegExp; namespace?: string },
    load: (args: { path: string }) => unknown,
  ): this;
}

const keywords = (options: Options): SetupPlugin => {
  validateOptions(options);
  const create = createBunPlugin<Options, false>((selected, meta) =>
    createKeywordPlugin(selected, meta, { root: process.cwd(), registration }),
  );
  const registration: SetupPlugin = {
    name: PLUGIN_NAME,
    setup(context) {
      const typed = context as TypedBuild;
      if (typed.config?.dts)
        return setupTypedBuild(typed, options, registration.setup);
      const plugin = create(options);
      const build = context as BunFileBuild;
      const sourcesOnly: typeof build = {
        ...build,
        onLoad(constraints, load) {
          // unplugin reads file contents before applying transform filters.
          // Screen the file namespace before giving it control of the load.
          if (!constraints.namespace || constraints.namespace === 'file') {
            build.onLoad(constraints, (args) => {
              if (
                RUNTIME_SOURCE_ID.test(args.path) &&
                !DECLARATION_SOURCE_ID.test(args.path)
              )
                return load(args);
              return undefined;
            });
          } else build.onLoad(constraints, load);
          return this;
        },
      };
      return plugin.setup(sourcesOnly);
    },
  };
  return registration;
};
export default keywords;
export type { Options };
