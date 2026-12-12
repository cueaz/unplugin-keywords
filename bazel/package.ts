/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { execFileSync } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  access,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGzip } from 'node:zlib';
import { rolldown } from 'rolldown';

const root = await realpath(fileURLToPath(new URL('..', import.meta.url)));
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

  const manifest = JSON.parse(
    await readFile(join(stage, 'package.json'), 'utf8'),
  ) as {
    exports: Record<string, string | Record<string, string>>;
    version: string;
  };
  if ('scripts' in manifest || 'devDependencies' in manifest) {
    throw new Error('The npm archive contains development metadata.');
  }
  const { exports, version } = manifest;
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

  if (npmDestination) {
    await mkdir(dirname(npmDestination), { recursive: true });
  }
  const moduleDeps = await readFile(
    join(root, 'bazel/deps.MODULE.bazel'),
    'utf8',
  );
  const { version: typescriptVersion } = JSON.parse(
    await readFile(
      fileURLToPath(import.meta.resolve('typescript/package.json')),
      'utf8',
    ),
  ) as { version: string };
  const copy = (source: string, target = source) =>
    cp(join(root, source), join(stage, target), { recursive: true });
  await mkdir(join(stage, 'bazel'));
  await Promise.all([
    copy('REPO.bazel'),
    copy('bazel/BUILD.bazel'),
    copy('bazel/compiler.bzl'),
    copy('bazel/defs.bzl'),
    copy('bazel/npm.bzl'),
    copy('bazel/release.BUILD.bazel', 'BUILD.bazel'),
    copy('pnpm-lock.yaml'),
    writeFile(join(stage, 'pnpm-workspace.yaml'), 'allowBuilds: {}\n'),
    writeFile(
      join(stage, 'MODULE.bazel'),
      `module(name = "unplugin_keywords", version = ${JSON.stringify(version)})\n\n${moduleDeps}`,
    ),
    writeFile(
      join(stage, 'bazel/version.bzl'),
      `VERSION = ${JSON.stringify(version)}\nTYPESCRIPT_VERSION = ${JSON.stringify(typescriptVersion)}\n`,
    ),
  ]);
  for (const name of ['config', 'extract', 'types']) {
    const bundle = await rolldown({
      cwd: root,
      input: `src/internal/bazel/${name}.ts`,
      platform: 'node',
      tsconfig: false,
      transform: { target: 'node22' },
      external: ['@babel/core'],
    });
    try {
      // Each Bazel action declares its runtime entry point as a separate input.
      await bundle.write({
        file: join(stage, 'bazel-runtime', `${name}.mjs`),
        format: 'es',
        codeSplitting: false,
      });
    } finally {
      await bundle.close();
    }
  }
  const entries = await readdir(stage, {
    recursive: true,
    withFileTypes: true,
  });
  const files = entries
    .flatMap((entry) => {
      if (entry.isDirectory()) return [];
      if (!entry.isFile())
        throw new Error('The Bazel module may only contain regular files.');
      return [relative(stage, join(entry.parentPath, entry.name))];
    })
    .sort();
  await Promise.all(
    files.map(async (file) => {
      const path = join(stage, file);
      const { mode } = await stat(path);
      await chmod(path, mode & 0o111 ? 0o755 : 0o644);
      await utimes(path, 0, 0);
    }),
  );

  const tar = join(scratch, 'module.tar');
  const tarVersion = execFileSync('tar', ['--version'], { encoding: 'utf8' });
  const ownership = tarVersion.startsWith('bsdtar ')
    ? ['--uid', '0', '--gid', '0']
    : ['--owner=0', '--group=0'];
  execFileSync(
    'tar',
    [
      '-cf',
      tar,
      '--format=ustar',
      '--numeric-owner',
      ...ownership,
      '-C',
      stage,
      ...files.map((file) => `./${file}`),
    ],
    { env: tarEnv, stdio: 'inherit' },
  );
  const archive = join(scratch, 'module.tar.gz');
  let gzipOffset = 0;
  await pipeline(
    createReadStream(tar),
    createGzip(),
    new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        // RFC 1952 byte 9 records the originating OS. Use the portable value.
        const osByte = 9 - gzipOffset;
        if (osByte >= 0 && osByte < chunk.length) chunk[osByte] = 255;
        gzipOffset += chunk.length;
        callback(null, chunk);
      },
    }),
    createWriteStream(archive),
  );
  await rename(archive, destination);
  if (npmDestination) await rename(npmArchive, npmDestination);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
