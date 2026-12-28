/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getKeywordifiedPackages } from '../../src/internal/discovery.js';

describe('internal/discovery', () => {
  it('treats a non-directory package entry as absent', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(path.join(tmpdir(), 'keyword-file-package-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const modules = path.join(root, 'node_modules');
    await mkdir(modules);
    await Promise.all([
      writeFile(
        path.join(root, 'package.json'),
        '{"dependencies":{"fixture":"1.0.0"}}',
      ),
      writeFile(path.join(modules, 'fixture'), 'ordinary file'),
    ]);
    await expect(getKeywordifiedPackages(root)).resolves.toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports an inaccessible installed package as a discovery error',
    async ({ onTestFinished }) => {
      const root = await mkdtemp(
        path.join(tmpdir(), 'keyword-package-access-'),
      );
      const dependency = path.join(root, 'node_modules', 'fixture');
      await mkdir(dependency, { recursive: true });
      onTestFinished(async () => {
        await chmod(dependency, 0o700);
        await rm(root, { recursive: true, force: true });
      });
      await Promise.all([
        writeFile(
          path.join(root, 'package.json'),
          '{"dependencies":{"fixture":"1.0.0"}}',
        ),
        writeFile(
          path.join(dependency, 'package.json'),
          '{"keywordified":true}',
        ),
      ]);
      await chmod(dependency, 0);
      await expect(getKeywordifiedPackages(root)).rejects.toMatchObject({
        code: 'DISCOVERY_ERROR',
        cause: { code: 'EACCES' },
      });
    },
  );

  it('checks hoisted packages only inside a declared workspace', async ({
    onTestFinished,
  }) => {
    const parent = await realpath(
      await mkdtemp(path.join(tmpdir(), 'keyword-discovery-')),
    );
    onTestFinished(() => rm(parent, { recursive: true, force: true }));
    const project = path.join(parent, 'app');
    const dependency = path.join(parent, 'node_modules', 'wire-library');
    await Promise.all([mkdir(project), mkdir(dependency, { recursive: true })]);
    await Promise.all([
      writeFile(
        path.join(project, 'package.json'),
        '{"dependencies":{"wire-library":"1.0.0"}}',
      ),
      writeFile(path.join(dependency, 'package.json'), '{"keywordified":true}'),
    ]);
    expect(await getKeywordifiedPackages(project)).toEqual([]);
    await writeFile(
      path.join(parent, 'package.json'),
      '{"workspaces":["app"]}',
    );
    expect(await getKeywordifiedPackages(project)).toEqual([dependency]);
  });

  describe('getKeywordifiedPackages', () => {
    const tmpDir = path.join(process.cwd(), '.tmp-discovery-test');

    beforeAll(async () => {
      await mkdir(tmpDir, { recursive: true });

      // Create root package.json
      await writeFile(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'root-app',
          dependencies: {
            'lib-a': '1.0.0',
            'lib-b': '1.0.0',
          },
        }),
      );

      // Create node_modules
      const nmDir = path.join(tmpDir, 'node_modules');
      await mkdir(nmDir, { recursive: true });

      // lib-a: not keywordified
      const libA = path.join(nmDir, 'lib-a');
      await mkdir(libA, { recursive: true });
      await writeFile(
        path.join(libA, 'package.json'),
        JSON.stringify({
          name: 'lib-a',
          main: 'index.js',
        }),
      );
      await writeFile(path.join(libA, 'index.js'), '');

      // lib-b: keywordified, depends on lib-c and lib-circ
      const libB = path.join(nmDir, 'lib-b');
      await mkdir(libB, { recursive: true });
      await writeFile(
        path.join(libB, 'package.json'),
        JSON.stringify({
          name: 'lib-b',
          keywordified: true,
          main: 'index.js',
          dependencies: {
            'lib-c': '1.0.0',
            'lib-circ': '1.0.0', // Circular dependency entry
            'missing-lib': '1.0.0', // Edge Case: Uninstalled dependency
          },
        }),
      );
      await writeFile(path.join(libB, 'index.js'), '');

      // lib-c: keywordified, has strict exports blocking package.json
      const libC = path.join(nmDir, 'lib-c');
      await mkdir(libC, { recursive: true });
      await writeFile(
        path.join(libC, 'package.json'),
        JSON.stringify({
          name: 'lib-c',
          keywordified: true,
          main: 'index.js',
          exports: {
            '.': './index.js', // Blocks require.resolve('lib-c/package.json')
          },
          peerDependencies: {
            'lib-peer': '1.0.0',
          },
          devDependencies: {
            'lib-dev-ignored': '1.0.0', // Should be ignored because not root
          },
        }),
      );
      await writeFile(path.join(libC, 'index.js'), 'module.exports = {}');

      // lib-peer: keywordified (resolved via peerDependencies)
      const libPeer = path.join(nmDir, 'lib-peer');
      await mkdir(libPeer, { recursive: true });
      await writeFile(
        path.join(libPeer, 'package.json'),
        JSON.stringify({
          name: 'lib-peer',
          keywordified: true,
          main: 'index.js',
        }),
      );
      await writeFile(path.join(libPeer, 'index.js'), '');

      // lib-circ: keywordified, points back to lib-b
      const libCirc = path.join(nmDir, 'lib-circ');
      await mkdir(libCirc, { recursive: true });
      await writeFile(
        path.join(libCirc, 'package.json'),
        JSON.stringify({
          name: 'lib-circ',
          keywordified: true,
          main: 'index.js',
          dependencies: {
            'lib-b': '1.0.0', // Circular
          },
        }),
      );
      await writeFile(path.join(libCirc, 'index.js'), '');

      // lib-dev-ignored: keywordified, but should not be resolved
      const libDevIgnored = path.join(nmDir, 'lib-dev-ignored');
      await mkdir(libDevIgnored, { recursive: true });
      await writeFile(
        path.join(libDevIgnored, 'package.json'),
        JSON.stringify({
          name: 'lib-dev-ignored',
          keywordified: true,
          main: 'index.js',
        }),
      );
      await writeFile(path.join(libDevIgnored, 'index.js'), '');
    });

    afterAll(async () => {
      await rm(tmpDir, { recursive: true, force: true });
    });

    it('should handle complex graphs, circular dependencies, exports restrictions, and missing packages', async () => {
      const packages = await getKeywordifiedPackages(tmpDir);

      expect(packages.length).toBe(4); // lib-b, lib-c, lib-peer, lib-circ
      expect(packages).toContain(path.join(tmpDir, 'node_modules', 'lib-b'));
      expect(packages).toContain(path.join(tmpDir, 'node_modules', 'lib-c'));
      expect(packages).toContain(path.join(tmpDir, 'node_modules', 'lib-peer'));
      expect(packages).toContain(path.join(tmpDir, 'node_modules', 'lib-circ'));

      // Not keywordified
      expect(packages).not.toContain(
        path.join(tmpDir, 'node_modules', 'lib-a'),
      );

      // Nested devDependencies should be completely ignored
      expect(packages).not.toContain(
        path.join(tmpDir, 'node_modules', 'lib-dev-ignored'),
      );
    });
  });
});
