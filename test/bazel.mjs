/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = await mkdtemp(join(tmpdir(), 'keyword-bazel-'));
const repository = fileURLToPath(new URL('..', import.meta.url));
const bazelStartup = [
  '--batch',
  '--nosystem_rc',
  '--nohome_rc',
  `--output_base=${join(root, '.output')}`,
];
let started = false;
const copy = (source, destination = source) =>
  cp(join(repository, source), join(root, destination), { recursive: true });

try {
  await copy('test/bazel-fixture', '.');
  await mkdir(join(root, 'third_party'));
  await Promise.all([
    copy('bazel/telemetry_disabled', 'third_party/telemetry_disabled'),
    copy('.bazelrc'),
    copy('.bazelversion'),
  ]);

  const npmTarball = join(root, 'unplugin-keywords.tgz');
  execFileSync('pnpm', ['pack', '--ignore-scripts', '--out', npmTarball], {
    cwd: repository,
    stdio: 'inherit',
  });
  const files = execFileSync('tar', ['-tzf', npmTarball], { encoding: 'utf8' });
  assert.match(files, /^package\/bazel\/runner\.mjs$/m);
  assert.doesNotMatch(files, /(?:^|\/)(?:BUILD|MODULE)\.bazel$|\.bzl$/m);

  const bazelArchive = join(root, 'unplugin-keywords-bazel.tar.gz');
  execFileSync(
    'tar',
    [
      '-czf',
      bazelArchive,
      'MODULE.bazel',
      'bazel/BUILD.bazel',
      'bazel/defs.bzl',
      'bazel/telemetry_disabled',
    ],
    { cwd: repository },
  );
  const integrity = createHash('sha256')
    .update(await readFile(bazelArchive))
    .digest('base64');
  await writeFile(
    join(root, 'plugin.MODULE.bazel'),
    `archive_override(
    module_name = "unplugin_keywords",
    urls = [${JSON.stringify(pathToFileURL(bazelArchive).href)}],
    integrity = "sha256-${integrity}",
)\n`,
  );
  execFileSync(
    'pnpm',
    ['install', '--lockfile-only', '--ignore-scripts', '--prefer-offline'],
    { cwd: root, stdio: 'inherit', timeout: 120_000 },
  );

  started = true;
  const bazel = (args, stdio = 'inherit') =>
    execFileSync('bazelisk', [...bazelStartup, ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio,
      timeout: 240_000,
    });
  const expectBuildFailure = (target, diagnostic) => {
    assert.throws(
      () => bazel(['build', target], 'pipe'),
      (error) =>
        error.status !== 0 &&
        diagnostic.test(`${error.stdout}\n${error.stderr}`),
    );
  };
  bazel([
    'build',
    '//:telemetry_contract',
    '//packages/app:app',
    '//packages/app:app_types',
    '//packages/app:app_typecheck',
    '//packages/runtime:bundles',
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

  const runtime = join(root, 'bazel-bin/packages/runtime');
  const publicTokens = new Set();
  for (const backend of ['rollup', 'rolldown', 'esbuild']) {
    const file = join(runtime, `${backend}.bundle.mjs`);
    const code = await readFile(file, 'utf8');
    assert.doesNotMatch(
      code,
      /privateRuntimeField|runtimeWireField|~keywords|bazel-fixture-seed/,
      backend,
    );
    assert.match(code, /explicitRuntimeField/, backend);
    const result = await import(pathToFileURL(file).href);
    assert.deepEqual(result.values, [17, 23, 29], backend);
    assert.match(result.localToken, /^[A-Za-z][A-Za-z0-9]*$/, backend);
    assert.match(result.wireToken, /^[A-Za-z][A-Za-z0-9]{6}$/, backend);
    publicTokens.add(result.wireToken);
  }
  assert.equal(publicTokens.size, 1);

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
    expectBuildFailure(`//packages/bad:${target}`, /producer placeholder/);
  }

  const runtimeSource = join(root, 'packages/runtime/app.mts');
  await writeFile(
    runtimeSource,
    `${await readFile(runtimeSource, 'utf8')}\nconst invalid: string = 42;\n`,
  );
  expectBuildFailure('//packages/runtime:bundles', /error TS2322:/);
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
