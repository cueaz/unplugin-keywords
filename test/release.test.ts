/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { candidate, promote } from '../tools/release.js';

const sha = 'a'.repeat(40);
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const npm = 'unplugin-keywords.tgz';
const bazel = 'unplugin-keywords-bazel.tar.gz';
const env = {
  GITHUB_RUN_ID: '123',
  GITHUB_RUN_ATTEMPT: '2',
  RELEASE_SHA: sha,
  RELEASE_TAG: `v${version}`,
  RELEASE_ID: '42',
  GH_TOKEN: 'fixture',
  GITHUB_REPOSITORY: 'owner/repo',
  GITHUB_SHA: 'b'.repeat(40),
};

const draft = {
  tag_name: env.RELEASE_TAG,
  target_commitish: sha,
  draft: true,
  prerelease: false,
};

const ref = (revision: string) =>
  Response.json({ object: { type: 'commit', sha: revision } });

let dir: string;

function fixture() {
  dir = mkdtempSync(join(tmpdir(), 'release-'));
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe('release recovery', () => {
  it.each([
    'valid',
    'published',
    'wrong-tag',
    'unrelated',
    'prerelease',
    'invalid-sha',
    'invalid-tag-shape',
  ])('%s', async (scenario) => {
    const output = join(fixture(), 'output');
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/releases/42'))
        return Response.json({
          ...draft,
          draft: scenario !== 'published',
          prerelease: scenario === 'prerelease',
          tag_name:
            scenario === 'invalid-tag-shape'
              ? [env.RELEASE_TAG]
              : env.RELEASE_TAG,
          target_commitish: scenario === 'invalid-sha' ? 'main' : sha,
        });
      if (url.endsWith(`/git/ref/tags/${env.RELEASE_TAG}`))
        return ref(scenario === 'wrong-tag' ? 'other' : sha);
      expect(url).toMatch(`/compare/${sha}...${env.GITHUB_SHA}`);
      return Response.json({
        merge_base_commit: { sha: scenario === 'unrelated' ? 'other' : sha },
      });
    });
    const result = promote('resume', { ...env, GITHUB_OUTPUT: output }, dir);
    if (scenario === 'valid') {
      await result;
      expect(readFileSync(output, 'utf8')).toBe(
        `id=42\ntag_name=${env.RELEASE_TAG}\nsha=${sha}\n`,
      );
    } else {
      await expect(result).rejects.toThrow();
      expect(existsSync(output)).toBe(false);
    }
  });
});

describe('release promotion', () => {
  it.each([
    'new',
    'retry',
    'partial',
    'pending',
    'forbidden',
    'wrong-download',
    'revision',
    'wrong-upload',
    'tag',
    'bazel',
    'archive',
    'unavailable',
    'npm-conflict',
    'asset-conflict',
    'upload-error',
    'scripts',
    'publishConfig',
    'missing-upload',
    'moved-tag',
  ])('%s', async (scenario) => {
    fixture();
    const source = process.env.KEYWORDS_RELEASE_DIR;
    if (source)
      for (const name of [npm, bazel])
        copyFileSync(join(source, name), join(dir, name));
    const unsafe = scenario === 'scripts' || scenario === 'publishConfig';
    if (!source || unsafe) {
      mkdirSync(join(dir, 'package'));
      writeFileSync(
        join(dir, 'package/package.json'),
        JSON.stringify({
          name: 'unplugin-keywords',
          version,
          ...(unsafe ? { [scenario]: {} } : {}),
        }),
      );
      execFileSync('tar', ['-czf', npm, 'package/package.json'], { cwd: dir });
      writeFileSync(join(dir, bazel), 'test');
    }
    const { archive, module, digest } = candidate(dir);
    if (scenario === 'archive' || scenario === 'bazel')
      appendFileSync(
        join(dir, scenario === 'archive' ? npm : bazel),
        'changed',
      );
    const events: string[] = [];
    const assets = new Map<string, string>();
    const checksum = hash('sha256', module);
    if (scenario === 'partial' || scenario === 'retry')
      assets.set(bazel, `sha256:${checksum}`);
    if (scenario === 'retry')
      assets.set(
        `${bazel}.sha256`,
        `sha256:${hash('sha256', `${checksum}  ${bazel}\n`)}`,
      );
    if (scenario === 'asset-conflict') assets.set(bazel, 'sha256:wrong');
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.includes('/git/ref/'))
        return ref(scenario === 'moved-tag' && events.length ? 'other' : sha);
      if (url.startsWith('https://uploads.github.com/')) {
        if (scenario === 'upload-error')
          return new Response(null, { status: 422 });
        events.push('upload');
        const name = new URL(url).searchParams.get('name')!;
        const digest = `sha256:${hash('sha256', init.body as Uint8Array)}`;
        if (scenario !== 'missing-upload') assets.set(name, digest);
        return Response.json({
          digest: scenario === 'wrong-upload' ? 'wrong' : digest,
        });
      }
      if (url.endsWith('/releases/42')) {
        if (scenario === 'forbidden')
          return new Response(null, { status: 403 });
        if (init.method === 'PATCH') {
          events.push('complete');
          return Response.json({ draft: false });
        }
        return Response.json({
          ...draft,
          assets: Array.from(assets, ([name, digest]) => ({ name, digest })),
        });
      }
      expect(url).toMatch(
        /^https:\/\/registry\.npmjs\.org\/unplugin-keywords\//,
      );
      if (url.endsWith('.tgz'))
        return new Response(
          scenario === 'wrong-download' ? 'wrong' : new Uint8Array(archive),
        );
      if (scenario === 'unavailable')
        return new Response(null, { status: 503 });
      if (url.endsWith('?check=123-2') && ['new', 'pending'].includes(scenario))
        return new Response(null, { status: 404 });
      if (scenario === 'pending') return new Response('invalid');
      return Response.json({
        dist: {
          integrity:
            scenario === 'npm-conflict'
              ? 'wrong'
              : `sha512-${hash('sha512', archive, 'base64')}`,
        },
      });
    });

    const run = async () => {
      for (const stage of ['preflight', 'publish', 'assets']) {
        await promote(
          stage,
          {
            ...env,
            DIGEST: digest,
            RELEASE_TAG: scenario === 'tag' ? 'v999999.0.0' : env.RELEASE_TAG,
            RELEASE_SHA: scenario === 'revision' ? env.GITHUB_SHA : sha,
          },
          dir,
          (file) => {
            expect(file).toBe(join(dir, npm));
            events.push('publish');
          },
        );
      }
    };

    const success = new Map([
      ['new', ['publish', 'upload', 'upload', 'complete']],
      ['retry', ['complete']],
      ['partial', ['upload', 'complete']],
    ]);
    if (success.has(scenario)) await run();
    else await expect(run()).rejects.toThrow();
    expect(events).toEqual(
      success.get(scenario) ??
        (scenario === 'pending'
          ? ['publish']
          : scenario === 'wrong-upload'
            ? ['upload']
            : ['moved-tag', 'missing-upload'].includes(scenario)
              ? ['upload', 'upload']
              : []),
    );
  });
});
