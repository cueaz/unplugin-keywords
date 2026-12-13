/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { readLines } from '../io.js';

export const runAction = async (
  action: (output: string, args: AsyncIterable<string>) => Promise<void>,
): Promise<void> => {
  try {
    const [file, ...rest] = process.argv.slice(2);
    if (!file?.startsWith('@') || file.length === 1 || rest.length) {
      throw new Error('Expected a Bazel action parameter file.');
    }
    const args = readLines(file.slice(1));
    try {
      const { done, value: output } = await args.next();
      if (done || !output) throw new Error('Expected a Bazel action output.');
      await action(output, args);
    } finally {
      await args.return(undefined);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
};
