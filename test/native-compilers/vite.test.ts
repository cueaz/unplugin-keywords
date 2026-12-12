/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import { expect, test } from 'vitest';
import { createHasher } from '../../dist/api.js';
import keywords from '../../dist/vite.js';

test('Vite keeps browser state through HMR and reconnects after a late keyword remap', async ({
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
  onTestFinished(() => browser.close());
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
  expect(await (await fetch(new URL('entry.js', origin))).text()).toContain(
    'K.field',
  );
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
    await expect.poll(() => body.getAttribute('data-result')).toBe('[17,1,2]');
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
