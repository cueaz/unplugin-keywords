/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const npm = 'unplugin-keywords.tgz';
const bazel = 'unplugin-keywords-bazel.tar.gz';

const checksum = (file: string, bytes: Buffer) =>
  `${hash('sha256', bytes)}  ${file}\n`;

const requireMatch = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};

function field(env: NodeJS.ProcessEnv, key: string, pattern: RegExp) {
  const value = env[key];
  if (typeof value !== 'string' || !pattern.test(value))
    throw new Error(`Invalid ${key}`);
  return value;
}

const sha = /^[a-f0-9]{40}$/;
const tag = /^v\d+\.\d+\.\d+$/;

export function candidate(dir: string) {
  const archive = readFileSync(join(dir, npm));
  const module = readFileSync(join(dir, bazel));
  const digest = hash(
    'sha256',
    checksum(npm, archive) + checksum(bazel, module),
  );
  return { archive, module, digest };
}

async function registry(url: string, retry: boolean) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(
        `https://registry.npmjs.org/unplugin-keywords/${url}`,
        { signal: AbortSignal.timeout(30000), redirect: 'error' },
      );
      if (response.status === 200 || (!retry && response.status === 404))
        return response;
      throw new Error(`Registry HTTP ${response.status}`);
    } catch (error) {
      if (!retry || attempt === 9) throw error;
      await setTimeout(Math.min(60000, 1000 * 2 ** attempt));
    }
  }
}

export async function promote(
  stage: string,
  env: NodeJS.ProcessEnv,
  dir: string,
  publish = (file: string) => {
    execFileSync('pnpm', ['publish', file, '--no-git-checks'], {
      stdio: 'inherit',
    });
  },
) {
  const repo = field(env, 'GITHUB_REPOSITORY', /^[\w.-]+\/[\w.-]+$/);
  const id = field(env, 'RELEASE_ID', /^\d+$/);
  const release = `releases/${id}`;

  async function github(path: string, body?: Buffer | string) {
    const host = Buffer.isBuffer(body) ? 'uploads' : 'api';
    const response = await fetch(
      `https://${host}.github.com/repos/${repo}/${path}`,
      {
        headers: {
          Authorization: `Bearer ${field(env, 'GH_TOKEN', /^\S+$/)}`,
          'Content-Type': Buffer.isBuffer(body)
            ? 'application/octet-stream'
            : 'application/json',
        },
        ...(body !== undefined
          ? {
              body: typeof body === 'string' ? body : new Uint8Array(body),
              method: typeof body === 'string' ? 'PATCH' : 'POST',
            }
          : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
      },
    );
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
    return response.json();
  }

  async function verifyTag(name: string, revision: string) {
    const { object } = await github(`git/ref/tags/${name}`);
    requireMatch(
      object.type === 'commit' && object.sha === revision,
      'Tag mismatch',
    );
  }

  if (stage === 'resume') {
    const draft = await github(release);
    requireMatch(
      draft.draft === true && draft.prerelease === false,
      'Expected stable draft',
    );
    const name = field(draft, 'tag_name', tag);
    const revision = field(draft, 'target_commitish', sha);
    await verifyTag(name, revision);
    const comparison = await github(
      `compare/${revision}...${field(env, 'GITHUB_SHA', sha)}`,
    );
    requireMatch(
      comparison.merge_base_commit.sha === revision,
      'Release outside main',
    );
    appendFileSync(
      field(env, 'GITHUB_OUTPUT', /^.+$/),
      `id=${id}\ntag_name=${name}\nsha=${revision}\n`,
    );
    return;
  }
  const name = field(env, 'RELEASE_TAG', tag);
  const revision = field(env, 'RELEASE_SHA', sha);
  const { archive, module, digest } = candidate(dir);
  requireMatch(digest === env.DIGEST, 'Candidate digest mismatch');
  const pkg = JSON.parse(
    execFileSync('tar', ['-xzOf', '-', 'package/package.json'], {
      input: archive,
      encoding: 'utf8',
    }),
  );
  requireMatch(
    pkg.name === 'unplugin-keywords' &&
      `v${pkg.version}` === name &&
      !('scripts' in pkg) &&
      !('publishConfig' in pkg),
    'Invalid npm package',
  );
  await verifyTag(name, revision);
  if (stage === 'publish') {
    const version = name.slice(1);
    const run =
      field(env, 'GITHUB_RUN_ID', /^\d+$/) +
      '-' +
      field(env, 'GITHUB_RUN_ATTEMPT', /^\d+$/);
    let response = await registry(`${version}?check=${run}`, false);
    if (response.status === 404) {
      publish(join(dir, npm));
      response = await registry(`${version}?published=${run}`, true);
    }
    const metadata = await response.json();
    requireMatch(
      metadata.dist.integrity === `sha512-${hash('sha512', archive, 'base64')}`,
      'npm integrity mismatch',
    );
    const downloaded = await registry(
      `-/unplugin-keywords-${version}.tgz`,
      true,
    );
    requireMatch(
      archive.equals(new Uint8Array(await downloaded.arrayBuffer())),
      'npm tarball mismatch',
    );
    return;
  }
  requireMatch(
    stage === 'preflight' || stage === 'assets',
    'Unknown release stage',
  );
  const files = new Map([
    [bazel, module],
    [`${bazel}.sha256`, Buffer.from(checksum(bazel, module))],
  ]);

  async function inspect() {
    const current = await github(release);
    requireMatch(
      current.tag_name === name &&
        current.target_commitish === revision &&
        current.prerelease === false &&
        typeof current.draft === 'boolean',
      'Release mismatch',
    );
    const missing = new Map(files);
    for (const asset of current.assets) {
      const bytes = files.get(asset.name);
      if (!bytes) continue;
      requireMatch(
        missing.delete(asset.name) &&
          asset.digest === `sha256:${hash('sha256', bytes)}`,
        'Asset mismatch',
      );
    }
    requireMatch(current.draft || !missing.size, 'Incomplete public release');
    return { missing, draft: current.draft };
  }

  const { missing } = await inspect();
  if (stage === 'preflight') return;
  for (const [file, bytes] of missing) {
    const uploaded = await github(`${release}/assets?name=${file}`, bytes);
    requireMatch(
      uploaded.digest === `sha256:${hash('sha256', bytes)}`,
      'Upload mismatch',
    );
  }
  const final = await inspect();
  requireMatch(!final.missing.size, 'Missing assets');
  if (final.draft) {
    await verifyTag(name, revision);
    requireMatch(
      (await github(release, JSON.stringify({ draft: false }))).draft === false,
      'Draft promotion failed',
    );
  }
}

if (import.meta.main) {
  const stage = process.argv[2] ?? '';
  const dir = join(field(process.env, 'RUNNER_TEMP', /^.+$/), 'candidate');
  if (stage === 'record') {
    requireMatch(
      execFileSync('git', ['rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim() === field(process.env, 'RELEASE_SHA', sha),
      'Checkout mismatch',
    );
    const { digest } = candidate(join(process.env.RUNNER_TEMP!, 'release'));
    appendFileSync(process.env.GITHUB_OUTPUT!, `digest=${digest}\n`);
  } else await promote(stage, process.env, dir);
}
