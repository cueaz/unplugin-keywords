/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { execFileSync } from 'node:child_process';
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const [output, npmOutput, ...rest] = process.argv.slice(2);
if (!output || rest.length) {
  throw new Error('Usage: node bazel/package.ts BAZEL.tar.gz [NPM.tgz]');
}

const destination = resolve(output);
const npmDestination = npmOutput && resolve(npmOutput);
if (destination === npmDestination) {
  throw new Error(
    'The Bazel module and npm package need different output paths.',
  );
}
await mkdir(dirname(destination), { recursive: true });
const scratch = await mkdtemp(join(dirname(destination), '.keywords-archive-'));
const tarEnv = { ...process.env, COPYFILE_DISABLE: '1' };
try {
  const npmArchive = join(scratch, 'npm.tgz');
  const stage = join(scratch, 'release');
  await mkdir(stage);
  execFileSync('pnpm', ['pack', '--ignore-scripts', '--out', npmArchive], {
    cwd: root,
    stdio: 'inherit',
  });
  execFileSync(
    'tar',
    ['-xf', npmArchive, '-C', stage, '--strip-components', '1'],
    { env: tarEnv },
  );

  const { exports, version } = JSON.parse(
    await readFile(join(stage, 'package.json'), 'utf8'),
  ) as {
    exports: Record<string, string | Record<string, string>>;
    version: string;
  };
  await Promise.all(
    Object.values(exports)
      .flatMap((entry) =>
        typeof entry === 'string' ? [entry] : Object.values(entry),
      )
      .map((entry) => access(join(stage, entry))),
  );
  if (
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)
  ) {
    throw new Error('Expected a package version that can be used in Bzlmod.');
  }

  // The cleaner rewrites package.json. Run it only against the staged package.
  const cleaner = fileURLToPath(
    new URL('../node_modules/clean-pkg-json/dist/index.mjs', import.meta.url),
  );
  execFileSync(process.execPath, [cleaner], { cwd: stage, stdio: 'inherit' });
  const publishArchive = join(scratch, 'publish.tgz');
  if (npmDestination) {
    await mkdir(dirname(npmDestination), { recursive: true });
    execFileSync(
      'pnpm',
      ['pack', '--ignore-scripts', '--out', publishArchive],
      {
        cwd: stage,
        stdio: 'inherit',
      },
    );
  }
  const moduleFile = await readFile(join(root, 'MODULE.bazel'), 'utf8');
  const moduleDeclaration = 'module(name = "unplugin_keywords")';
  if (!moduleFile.startsWith(`${moduleDeclaration}\n`)) {
    throw new Error(
      'Expected the unversioned module declaration at the top of MODULE.bazel.',
    );
  }
  const copy = (source: string, target = source) =>
    cp(join(root, source), join(stage, target), { recursive: true });
  await mkdir(join(stage, 'bazel'));
  await Promise.all([
    copy('REPO.bazel'),
    copy('bazel/BUILD.bazel'),
    copy('bazel/defs.bzl'),
    copy('bazel/npm.bzl'),
    copy('bazel/release.BUILD.bazel', 'BUILD.bazel'),
    copy('bazel/telemetry_disabled'),
    copy('node_modules/json5/LICENSE.md', 'bazel/json5.LICENSE.md'),
    copy('pnpm-lock.yaml'),
    writeFile(join(stage, 'pnpm-workspace.yaml'), 'allowBuilds: {}\n'),
    writeFile(
      join(stage, 'MODULE.bazel'),
      `module(name = "unplugin_keywords", version = ${JSON.stringify(version)})${moduleFile.slice(moduleDeclaration.length)}`,
    ),
    writeFile(
      join(stage, 'bazel/version.bzl'),
      `VERSION = ${JSON.stringify(version)}\n`,
    ),
    build({
      absWorkingDir: root,
      entryPoints: [
        'src/internal/bazel/config.ts',
        'src/internal/bazel/extract.ts',
        'src/internal/bazel/types.ts',
      ],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      external: ['@babel/core', 'svelte'],
      outdir: join(stage, 'bazel-runtime'),
      outExtension: { '.js': '.mjs' },
    }),
  ]);
  const archive = join(scratch, 'module.tar.gz');
  // Use portable entries without extended attributes, sidecars, or account names.
  execFileSync(
    'tar',
    ['-czf', archive, '--format=ustar', '--numeric-owner', '-C', stage, '.'],
    { env: tarEnv, stdio: 'inherit' },
  );
  await rename(archive, destination);
  if (npmDestination) await rename(publishArchive, npmDestination);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
