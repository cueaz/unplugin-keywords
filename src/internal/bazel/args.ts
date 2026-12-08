/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { readText } from '../io.js';
import { limits } from '../model.js';

export const runAction = async (
  action: (args: string[]) => Promise<void>,
): Promise<void> => {
  try {
    const [file, ...rest] = process.argv.slice(2);
    if (!file?.startsWith('@') || rest.length) {
      throw new Error('Expected a Bazel action parameter file.');
    }
    const args = (await readText(file.slice(1), limits.sourceSetBytes)).split(
      /\r?\n/,
    );
    if (args.at(-1) === '') args.pop();
    await action(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
};
