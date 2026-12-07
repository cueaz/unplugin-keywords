/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const root = await mkdtemp(join(tmpdir(), 'keyword-bazel-'));
const bazelStartup = ['--batch', `--output_base=${join(root, '.output')}`];
let started = false;
const copy = async (source, destination = source) => {
  const output = join(root, destination);
  await mkdir(dirname(output), { recursive: true });
  await cp(new URL(`../${source}`, import.meta.url), output, {
    recursive: true,
  });
};

try {
  await copy('test/bazel-fixture', '.');
  await Promise.all([
    copy('MODULE.bazel', 'plugin/MODULE.bazel'),
    copy('bazel', 'plugin/bazel'),
    copy('.bazelversion'),
    copy('package.json'),
    copy('pnpm-lock.yaml'),
    copy('pnpm-workspace.yaml'),
    copy('demo/signals/package.json'),
    copy('bazel/runner.mjs'),
    copy('dist'),
  ]);
  // rules_js requires an explicit lifecycle policy even with hooks disabled.
  await appendFile(join(root, 'pnpm-workspace.yaml'), '\nallowBuilds: {}\n');
  started = true;
  const build = (target, stdio = 'inherit') =>
    execFileSync(
      'bazelisk',
      [
        ...bazelStartup,
        'build',
        '--repo_env=DO_NOT_TRACK=1',
        '--repo_env=ASPECT_TOOLS_TELEMETRY=-all',
        target,
      ],
      { cwd: root, stdio, timeout: 240_000 },
    );
  build('//packages/app:app');
  const generated = join(root, 'bazel-bin/packages/app/app_keyword_config');
  const types = await readFile(join(generated, 'index.d.ts'), 'utf8');
  assert.match(types, /appField/);
  assert.match(types, /coreWire/);
  assert.doesNotMatch(types, /corePrivate/);
  assert.match(
    await readFile(join(generated, 'public.d.ts'), 'utf8'),
    /uiWire/,
  );
  assert.match(
    await readFile(join(root, 'bazel-bin/packages/app/index.d.ts'), 'utf8'),
    /\[K\.appField\]/,
  );
  assert.throws(
    () => build('//packages/bad:bad', 'pipe'),
    (error) =>
      error.status !== 0 &&
      /producer placeholder/.test(error.stderr.toString()),
  );
} finally {
  if (started) {
    // Bazel owns read-only directories in the output tree.
    execFileSync('bazelisk', [...bazelStartup, 'clean', '--expunge'], {
      cwd: root,
      timeout: 60_000,
    });
  }
  await rm(root, { recursive: true, force: true });
}
