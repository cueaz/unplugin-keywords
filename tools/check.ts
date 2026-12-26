/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const read = (file: string) => readFileSync(file, 'utf8').trim();

switch (process.argv[2]) {
  case 'versions': {
    const { packageManager } = JSON.parse(read('package.json'));
    const pnpm = execFileSync('pnpm', ['--version'], {
      encoding: 'utf8',
    }).trim();
    const bun = execFileSync('bun', ['--version'], { encoding: 'utf8' }).trim();
    if (
      packageManager.split('+')[0] !== `pnpm@${pnpm}` ||
      process.versions.node !== read('.node-version') ||
      bun !== read('.bun-version')
    )
      throw new Error(
        `Unexpected CI tool versions (Node ${process.versions.node}, pnpm ${pnpm}, Bun ${bun})`,
      );
    break;
  }
  case 'demo':
    for (const name of ['original', 'keywordified']) {
      const file = `${name}.min.js`;
      if (
        !readFileSync(`demo/signals/dist/${file}`).equals(
          readFileSync(`demo/signals/dist_sample/${file}`),
        )
      )
        throw new Error(`Regenerate the signals sample for ${file}`);
    }
    break;
  case 'buildifier': {
    const files = execFileSync(
      'git',
      ['ls-files', '-z', '--', '*.bazel', '*.bzl'],
      { encoding: 'utf8' },
    )
      .split('\0')
      .filter(Boolean);
    execFileSync(
      'go',
      ['run', process.argv[3]!, '-mode=check', '-lint=warn', ...files],
      { stdio: 'inherit' },
    );
    break;
  }
  default:
    throw new Error('Unknown check');
}
