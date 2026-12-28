/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { createHash } from 'node:crypto';
import {
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { chromium } from 'playwright-core';
import { build, createServer, preview } from 'vite';
import { describe, expect, it, vi } from 'vitest';

import { createCounter, createHasher } from '../../dist/api.js';
import keywords from '../../dist/vite.js';

describe('native-compilers/vite', () => {
  it('Vite production applies only the selected route stylesheet', async ({
    onTestFinished,
  }) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keyword-browser-css-')),
    );
    onTestFinished(() => rm(root, { force: true, recursive: true }));
    const secret = 'browser-css';
    const value = JSON.stringify(createCounter(secret)('screen'));
    await Promise.all(
      Object.entries({
        'index.html':
          '<body><script type="module" src="/entry.js"></script></body>',
        'entry.js': `import * as K from '~keywords'; const route = K.screen === ${value} ? import('./live.js') : import('./dead.js'); route.then(({ selected }) => document.body.dataset.route = selected);`,
        'live.js': "import './live.css'; export const selected = 'live';",
        'dead.js':
          "import './dead.css'; import payload from './dead.txt?url'; export const selected = payload;",
        'live.css': 'body { color: green; }',
        'dead.css': 'body { color: red; }',
        'dead.txt': 'unused runtime asset',
      }).map(([file, source]) => writeFile(join(root, file), source)),
    );
    const browser = await chromium.launch();
    onTestFinished(() => browser.close(), 30_000);
    for (const cssCodeSplit of [true, false]) {
      const outDir = `dist-${cssCodeSplit}`;
      await build({
        root,
        logLevel: 'silent',
        configFile: false,
        plugins: [keywords({ secret, isDev: false })],
        build: {
          outDir,
          cssCodeSplit,
          manifest: true,
          ssrManifest: true,
          assetsInlineLimit: 0,
        },
      });
      expect(await readdir(join(root, outDir, 'assets'))).not.toContainEqual(
        expect.stringMatching(/^dead-/),
      );
      const server = await preview({
        root,
        logLevel: 'silent',
        configFile: false,
        build: { outDir },
        preview: { host: '127.0.0.1', port: 0 },
      });
      const page = await browser.newPage();
      try {
        await page.goto(server.resolvedUrls!.local[0]!);
        const body = page.locator('body');
        await expect.poll(() => body.getAttribute('data-route')).toBe('live');
        expect(
          await body.evaluate((element) => getComputedStyle(element).color),
        ).toBe('rgb(0, 128, 0)');
      } finally {
        await page.close();
        await server.close();
      }
    }
  });

  it('Vite production starts the selected worker without shipping the other worker', async ({
    onTestFinished,
  }) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keyword-browser-worker-')),
    );
    onTestFinished(() => rm(root, { force: true, recursive: true }));
    await Promise.all(
      Object.entries({
        'index.html': '<script type="module" src="/entry.js"></script>',
        'entry.js':
          "import * as K from '~keywords'; (K.route !== '!never-a-token' ? import('./live.js') : import('./dead.js')).then(({boot}) => boot());",
        'live.js':
          "export function boot() { const worker = new Worker(new URL('./live-worker.js', import.meta.url), {type: 'module'}); worker.onmessage = ({data}) => { document.body.dataset.worker = data; worker.terminate(); }; worker.postMessage('start'); }",
        'dead.js':
          "export function boot() { return new Worker(new URL('./dead-worker.js', import.meta.url), {type: 'module'}); }",
        'live-worker.js':
          "self.onmessage = async () => postMessage((await import('./live-message.js')).message);",
        'dead-worker.js':
          "self.onmessage = async () => postMessage((await import('./dead-message.js')).message);",
        'live-message.js': "export const message = 'selected worker';",
        'dead-message.js': "export const message = 'unselected worker';",
      }).map(([file, source]) => writeFile(join(root, file), source)),
    );
    await build({
      root,
      logLevel: 'silent',
      configFile: false,
      plugins: [keywords({ secret: 'worker-browser-fixture', isDev: false })],
      worker: { format: 'es' },
      build: { sourcemap: true, manifest: true, ssrManifest: true },
    });
    const files = await readdir(join(root, 'dist', 'assets'));
    expect(files).toContainEqual(expect.stringMatching(/^live-worker-.+\.js$/));
    expect(files).not.toContainEqual(expect.stringMatching(/^dead-/));
    for (const manifest of ['manifest.json', 'ssr-manifest.json'])
      expect(
        await readFile(join(root, 'dist', '.vite', manifest), 'utf8'),
      ).not.toMatch(/dead[-.]/);
    const server = await preview({
      root,
      logLevel: 'silent',
      configFile: false,
      preview: { host: '127.0.0.1', port: 0 },
    });
    onTestFinished(() => server.close());
    const browser = await chromium.launch();
    onTestFinished(() => browser.close(), 30_000);
    const page = await browser.newPage();
    await page.goto(server.resolvedUrls!.local[0]!);
    await expect
      .poll(() => page.locator('body').getAttribute('data-worker'))
      .toBe('selected worker');
  });

  it('Vite keeps browser state through HMR and reconnects after a late keyword remap', async ({
    onTestFinished,
  }) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keywords-browser-')),
    );
    onTestFinished(() => rm(root, { force: true, recursive: true }));
    const secret = 'browser-fixture';
    const wire = createHasher(secret)('wire');
    const entry = [
      "import * as K from '~keywords';",
      "import { number } from './counter.js';",
      'const state = { [K.field]: 17 };',
      'const { dataset } = document.body;',
      'dataset.boot = String(Number(sessionStorage.boot ?? 0) + 1);',
      'sessionStorage.boot = dataset.boot;',
      'dataset.token = K.field;',
      'dataset.counter = number;',
      'dataset.value = state[K.field];',
      "document.querySelector('button').onclick = async () => {",
      "  try { dataset.result = JSON.stringify((await import('./late.js')).verify(state)); }",
      "  catch { dataset.retry = 'true'; }",
      '};',
      "import.meta.hot.accept('./counter.js', (module) => {",
      '  dataset.counter = module.number;',
      '  dataset.value = state[K.field];',
      '});',
    ].join('\n');
    await Promise.all([
      writeFile(
        join(root, 'index.html'),
        '<button>Load</button><script type="module" src="/entry.js"></script>',
      ),
      writeFile(join(root, 'entry.js'), entry),
      writeFile(join(root, 'counter.js'), 'export const number = 1;'),
      writeFile(join(root, 'late.js'), 'export const verify = () => [];'),
      writeFile(join(root, 'inactive.js'), 'throw new Error("inactive");'),
      writeFile(
        join(root, 'contract.js'),
        `import * as PK from '~keywords/public'; export const value = { "${wire}": 1, [PK.wire]: 2 };`,
      ),
      writeFile(
        join(root, 'ssr.js'),
        [
          "import * as K from '~keywords';",
          'const state = { [K.field]: 19 };',
          'export async function read(gate) {',
          '  await gate;',
          "  return (await import('./reader.js')).read(state);",
          '}',
        ].join('\n'),
      ),
      writeFile(
        join(root, 'reader.js'),
        "import * as K from '~keywords'; export const read = (state) => state[K.field];",
      ),
    ]);

    const largeKey = Array.from({ length: 512 }, (_, index) =>
      createHash('sha256').update(String(index)).digest('hex'),
    ).join('');
    await writeFile(
      join(root, 'large.js'),
      `import * as RK from '~keywords/raw'; export const value = RK[${JSON.stringify(largeKey)}];`,
    );

    const transformed = new Set<string>();
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true },
      server: { host: '127.0.0.1', port: 0 },
      plugins: [
        keywords({ secret, isDev: false }),
        {
          name: 'record-fixture-transforms',
          transform(_code, id) {
            if (id.startsWith(root)) transformed.add(id);
          },
        },
      ],
    });
    onTestFinished(() => server.close());
    await server.listen();
    const origin = server.resolvedUrls!.local[0]!;
    const browser = await chromium.launch();
    onTestFinished(() => browser.close(), 30_000);
    const page = await browser.newPage();
    const initialSocket = page.waitForEvent('websocket');
    await page.goto(origin);
    await initialSocket;
    const stale = await browser.newPage();
    await stale.routeWebSocket(/.*/, (socket) => {
      socket.send(JSON.stringify({ type: 'connected' }));
    });
    await stale.goto(origin);
    const body = page.locator('body');
    const staleBody = stale.locator('body');
    await expect.poll(() => body.getAttribute('data-value')).toBe('17');
    const token = (await body.getAttribute('data-token'))!;
    await expect.poll(() => staleBody.getAttribute('data-token')).toBe(token);
    expect(token).toMatch(/\.field$/);
    const initialEntry = await (
      await fetch(new URL('entry.js', origin))
    ).text();
    expect(initialEntry).toContain('K.field');
    const initialBinding = initialEntry.match(
      /"(\/@id\/__x00__m\/d[^"\s]+)"/,
    )?.[1];
    expect(initialBinding).toBeDefined();
    const largeEntry = await server.transformRequest('/large.js');
    const largeBinding = largeEntry?.code.match(
      /"(\/@id\/__x00__m\/s[^"\s]+)"/,
    )?.[1];
    expect(largeBinding).toBeDefined();
    expect(transformed.has(join(root, 'late.js'))).toBe(false);
    expect(transformed.has(join(root, 'inactive.js'))).toBe(false);
    expect(transformed.has(join(root, 'contract.js'))).toBe(false);

    await writeFile(join(root, 'counter.js'), 'export const number = 2;');
    await expect.poll(() => body.getAttribute('data-counter')).toBe('2');
    expect(await body.getAttribute('data-token')).toBe(token);
    expect(await body.getAttribute('data-boot')).toBe('1');

    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const ssr = await server.ssrLoadModule('/ssr.js');
    const pending = Promise.resolve(ssr.read(gate)).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    try {
      await writeFile(
        join(root, 'late.js'),
        [
          "import * as K from '~keywords';",
          `const fixed = { [${JSON.stringify(token)}]: 1 };`,
          'const late = { ...fixed, [K.field]: 2 };',
          'export const verify = (state) => [state[K.field], ...Object.values(late)];',
        ].join('\n'),
      );
      const socket = page.waitForEvent('websocket');
      await page.getByRole('button', { name: 'Load' }).click();
      await socket;
      await expect.poll(() => body.getAttribute('data-boot')).toBe('2');
      expect(await body.getAttribute('data-token')).not.toBe(token);
      expect(await body.getAttribute('data-counter')).toBe('2');
      const expired = await fetch(new URL(initialBinding!, origin));
      expect(expired.status).toBe(200);
      expect(await expired.text()).toMatch(
        /location\?\.reload\?\.\(\)[\s\S]*as "field"/,
      );
      const expiredLarge = await fetch(new URL(largeBinding!, origin));
      expect(expiredLarge.status).toBe(200);
      const expiredSource = await expiredLarge.text();
      expect(expiredSource).toContain('location?.reload?.()');
      expect(expiredSource).toContain(`as "${largeKey}"`);
      expect(await staleBody.getAttribute('data-boot')).toBe('1');
      await stale.getByRole('button', { name: 'Load' }).click();
      await expect.poll(() => staleBody.getAttribute('data-boot')).toBe('2');
      expect(await staleBody.getAttribute('data-result')).toBeNull();
      expect(await staleBody.getAttribute('data-token')).toBe(
        await body.getAttribute('data-token'),
      );

      release();
      expect(await pending).toHaveProperty('error');
      const fresh = await server.ssrLoadModule('/ssr.js');
      expect(await fresh.read(Promise.resolve())).toBe(19);

      await page.getByRole('button', { name: 'Load' }).click();
      await expect
        .poll(() => body.getAttribute('data-result'))
        .toBe('[17,1,2]');
      expect(transformed.has(join(root, 'inactive.js'))).toBe(false);

      await writeFile(join(root, 'counter.js'), 'export const number = 3;');
      await expect.poll(() => body.getAttribute('data-counter')).toBe('3');
      expect(await body.getAttribute('data-boot')).toBe('2');

      const requestContract = () =>
        page.evaluate(async () => {
          const response = await fetch('/contract.js');
          return { status: response.status, body: await response.text() };
        });

      const failure = await requestContract();
      expect(failure.status).toBe(500);
      expect(failure.body).toMatch(/\[COLLISION\].*fixed key.*one object/);
      expect(await body.getAttribute('data-boot')).toBe('2');
      await writeFile(
        join(root, 'contract.js'),
        "import * as PK from '~keywords/public'; export const value = { fixed: 1, [PK.wire]: 2 };",
      );
      await expect.poll(async () => (await requestContract()).status).toBe(200);
    } finally {
      release();
    }
  }, 40_000);

  it('Vite reports a failed remap once and recovers after a source edit', async ({
    onTestFinished,
  }) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keywords-restart-')),
    );
    onTestFinished(() => rm(root, { force: true, recursive: true }));
    const entry = "import * as K from '~keywords'; export const key = K.field;";
    const secret = 'restart-fixture';
    const token = `${createCounter(secret)('field')}.field`;
    await writeFile(join(root, 'active.js'), entry);
    const late = join(root, 'late.js');
    await writeFile(
      late,
      `${entry}\nexport const conflict = { [${JSON.stringify(token)}]: 1, [K.field]: 2 };`,
    );
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true },
      server: { host: '127.0.0.1', port: 0 },
      plugins: [keywords({ secret, isDev: false })],
    });
    onTestFinished(() => server.close());
    await server.listen();
    const { key } = await server.ssrLoadModule('/active.js');
    expect(key).toBe(token);
    const failure = new Error('fixture restart failed');
    const report = vi.spyOn(server.config.logger, 'error');
    const restart = vi.spyOn(server, 'restart').mockRejectedValue(failure);
    onTestFinished(() => {
      restart.mockRestore();
      report.mockRestore();
    });

    await expect(server.ssrLoadModule('/late.js')).rejects.toThrow(
      'Keyword allocation changed.',
    );
    await expect
      .poll(() => report.mock.calls)
      .toContainEqual([String(failure)]);
    for (const query of ['first', 'second']) {
      await expect(server.ssrLoadModule(`/late.js?${query}`)).rejects.toThrow(
        '[COLLISION] Vite could not restart after a keyword allocation changed.',
      );
    }
    expect(restart).toHaveBeenCalledTimes(1);

    await writeFile(late, entry);
    await expect
      .poll(async () => {
        try {
          return (await server.ssrLoadModule('/late.js')).key;
        } catch {
          return undefined;
        }
      })
      .toBe(key);
    expect(restart).toHaveBeenCalledTimes(1);
  });
});
