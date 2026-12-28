/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { gzipSync } from 'fflate';
import { rolldown } from 'rolldown';

const recordSize = 512;

const writeOctal = (
  header: Buffer,
  offset: number,
  width: number,
  value: number,
) => {
  const field = value.toString(8);
  if (field.length >= width) throw new Error('USTAR numeric field overflow.');
  header.write(field.padStart(width - 1, '0'), offset, 'ascii');
};

const fileHeader = (entry: string, mode: number, size: number): Buffer => {
  const header = Buffer.alloc(recordSize);
  const path = Buffer.from(`./${entry.split(sep).join('/')}`);
  if (path.length <= 100) path.copy(header);
  else {
    // USTAR splits long paths between the 100-byte name and 155-byte prefix.
    const slash = path.lastIndexOf(0x2f, 155);
    if (slash <= 1 || path.length - slash - 1 > 100)
      throw new Error(`USTAR cannot represent the archive path ${entry}.`);
    path.copy(header, 0, slash + 1);
    path.copy(header, 345, 0, slash);
  }
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0); // uid
  writeOctal(header, 116, 8, 0); // gid
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0); // mtime
  header.fill(0x20, 148, 156);
  header.write('0', 156, 'ascii'); // regular file
  header.write('ustar', 257, 'ascii');
  header.write('00', 263, 'ascii');
  writeOctal(
    header,
    148,
    7,
    header.reduce((sum, byte) => sum + byte, 0),
  );
  header[154] = 0;
  return header;
};

async function* ustarFiles(
  directory: string,
  files: readonly string[],
): AsyncGenerator<Buffer> {
  for (const entry of files) {
    const path = join(directory, entry);
    const { mode, size } = await stat(path);
    yield fileHeader(entry, mode & 0o111 ? 0o755 : 0o644, size);
    for await (const chunk of createReadStream(path)) yield chunk as Buffer;
    const padding = (recordSize - (size % recordSize)) % recordSize;
    if (padding) yield Buffer.alloc(padding);
  }
  yield Buffer.alloc(2 * recordSize);
}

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
  execFileSync(
    'pnpm',
    ['pack', '--config.ignore-scripts=true', '--out', npmArchive],
    {
      cwd: root,
      stdio: 'inherit',
    },
  );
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
  // Bzlmod allows includes only at the root. Inline both fragments for consumers.
  const [rules, moduleDeps] = await Promise.all([
    readFile(join(root, 'bazel/rules.MODULE.bazel'), 'utf8'),
    readFile(join(root, 'bazel/deps.MODULE.bazel'), 'utf8'),
  ]);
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
      `module(name = "unplugin_keywords", version = ${JSON.stringify(version)})\n\n${rules}${moduleDeps}`,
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
  const archive = join(scratch, 'module.tar.gz');
  // The same USTAR bytes go through the pinned compressor on every host.
  const tar = Buffer.concat(await Array.fromAsync(ustarFiles(stage, files)));
  await writeFile(archive, gzipSync(tar, { level: 6, mtime: 0 }));
  await rename(archive, destination);
  if (npmDestination) await rename(npmArchive, npmDestination);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
