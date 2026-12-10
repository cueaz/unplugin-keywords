/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

export const hooks = {
  /** @param {Record<string, unknown>} manifest */
  beforePacking(manifest) {
    if (manifest.name === 'unplugin-keywords') {
      delete manifest.devDependencies;
      delete manifest.scripts;
    }
    return manifest;
  },
};
