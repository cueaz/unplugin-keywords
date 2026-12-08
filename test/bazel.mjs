/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const root = await mkdtemp(join(tmpdir(), 'keyword-bazel-'));
const bazelStartup = [
  '--batch',
  '--nosystem_rc',
  '--nohome_rc',
  `--output_base=${join(root, '.output')}`,
];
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
    copy('.bazelrc'),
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
  const bazel = (args, stdio = 'inherit') =>
    execFileSync('bazelisk', [...bazelStartup, ...args], {
      cwd: root,
      stdio,
      timeout: 240_000,
    });
  bazel([
    'build',
    '//:telemetry_contract',
    '//packages/app:app',
    '//packages/app:app_types',
    '//packages/app:app_typecheck',
  ]);
  assert.deepEqual(
    JSON.parse(
      await readFile(
        join(root, 'bazel-bin/aspect_telemetry_report.json'),
        'utf8',
      ),
    ),
    {},
  );
  const generated = join(root, 'bazel-bin/packages/app/app_keyword_config');
  const typesPath = join(generated, 'index.d.ts');
  const types = await readFile(typesPath, 'utf8');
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
  assert.deepEqual(
    JSON.parse(
      await readFile(
        join(root, 'bazel-bin/packages/sibling/sibling_keyword_config.json'),
        'utf8',
      ),
    ).references,
    [{ path: '../reference' }],
  );
  bazel(['test', '--build_tests_only', '//packages/app:app_typecheck_test']);

  const before = await stat(typesPath, { bigint: true });
  const privateSource = join(root, 'packages/core/with space.ts');
  await writeFile(
    privateSource,
    (await readFile(privateSource, 'utf8')).replaceAll(
      'corePrivate',
      'corePrivateRenamed',
    ),
  );
  bazel(['build', '//packages/app:app']);
  const core = join(root, 'bazel-bin/packages/core');
  assert.match(
    await readFile(join(core, 'core_keyword_config.source.json'), 'utf8'),
    /corePrivateRenamed/,
  );
  assert.doesNotMatch(
    await readFile(join(core, 'core.keyword-public.json'), 'utf8'),
    /corePrivate/,
  );
  assert.equal(await readFile(typesPath, 'utf8'), types);
  assert.equal(
    (await stat(typesPath, { bigint: true })).mtimeNs,
    before.mtimeNs,
  );

  for (const target of ['bad', 'bad_types']) {
    assert.throws(
      () => bazel(['build', `//packages/bad:${target}`], 'pipe'),
      (error) =>
        error.status !== 0 &&
        /producer placeholder/.test(error.stderr.toString()),
    );
  }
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
