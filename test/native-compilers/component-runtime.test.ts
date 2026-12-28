/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import mdx from '@mdx-js/rollup';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import react from '@vitejs/plugin-react';
import vue from '@vitejs/plugin-vue';
import { chromium, type Page, type WebSocketRoute } from 'playwright-core';
import {
  build,
  createLogger,
  createServer,
  type PluginOption,
  preview,
} from 'vite';
import { describe, expect, it, vi } from 'vitest';

import { createHasher } from '../../dist/api.js';
import keywords from '../../dist/vite.js';

const secret = 'component-runtime';
const originalKey = 'componentWireBefore';
const changedKey = 'componentWireAfter';
const reconnectedKey = 'componentWireReconnected';
const bridgeKey = 'componentWireBridge';
const url = { host: '127.0.0.1', port: 0 };
const shell =
  '<!doctype html><div id="app"></div><script type="module" src="/client.js"></script>';

const renderIn = (html: string, content: string) =>
  html.replace('<div id="app"></div>', `<div id="app">${content}</div>`);

const wire = (key: string, development: boolean) =>
  `${createHasher(secret)(key)}${development ? `.${key}` : ''}`;

const expectNoKeywordNames = async (directory: string): Promise<void> => {
  // Symlinked test dependencies point back into this repository. A native
  // bundler may retain that checkout path as ordinary module information.
  const fixtureDependencies = fileURLToPath(
    new URL('./node_modules/', import.meta.url),
  ).replaceAll('\\', '/');
  for (const entry of await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !/\.(?:m?js|json|html)$/.test(entry.name)) continue;
    const text = await readFile(join(entry.parentPath, entry.name), 'utf8');
    const artifact = text.replaceAll(
      fixtureDependencies,
      '/fixture-dependencies/',
    );
    const leaked = artifact.match(
      /~keywords|unplugin-keywords|componentWire(?:Before|After|Reconnected|Bridge)/,
    );
    expect(leaked?.[0], entry.name).toBeUndefined();
  }
};

const observeHmr = async (page: Page) => {
  let current: WebSocketRoute | undefined;
  let connected: WebSocketRoute | undefined;
  await page.routeWebSocket(/.*/, (socket) => {
    const server = socket.connectToServer();
    if (!socket.protocols().includes('vite-hmr')) return;
    current = socket;
    server.onMessage((message) => {
      if (message.toString().includes('"type":"connected"')) connected = socket;
      socket.send(message);
    });
  });

  const ready = () => (connected === current ? connected : undefined);

  return async () => {
    await expect.poll(ready, { timeout: 10_000 }).toBeDefined();
    const previous = connected!;
    await previous.close({ code: 1012 });
    await expect
      .poll(() => Boolean(ready() && connected !== previous), {
        timeout: 10_000,
      })
      .toBe(true);
  };
};

const project = async (packages: string[]) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'keyword-components-')),
  );
  try {
    await Promise.all(
      packages.map(async (name) => {
        const path = join(root, 'node_modules', name);
        await mkdir(dirname(path), { recursive: true });
        const installed = fileURLToPath(
          new URL(`./node_modules/${name}`, import.meta.url),
        );
        await symlink(await realpath(installed), path, 'junction');
      }),
    );
    await writeFile(
      join(root, 'package.json'),
      '{"type":"module","private":true}',
    );
    return root;
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
};

interface ComponentFixture {
  name: string;
  component: string;
  editable?: string;
  files: Record<string, string>;
  packages: string[];
  plugins(): PluginOption[];
  hydrate: string;
  render: string;
  counterAfterEdit: number;
}

const vueScript = `<script setup lang="ts">
import * as PK from '~keywords/public';
import { getterState as captured } from '~keywords/raw';
import { ref } from 'vue';
const count = ref(0);
const authored = { setup() { return { get captured() { return captured; } }; } };
const authoredValue = authored.setup().captured;
</script>`;
const vueTemplate = `<button @click="count++" :data-wire="PK.${originalKey}" :data-authored="authoredValue">{{ count }} before edit</button>`;
const vueFixture: ComponentFixture = {
  name: 'Vue',
  component: 'Widget.vue',
  files: { 'Widget.vue': `${vueScript}\n<template>${vueTemplate}</template>` },
  packages: ['vue'],
  plugins: () => [vue()],
  hydrate: `import { createSSRApp } from 'vue'; createSSRApp(Widget).mount('#app');`,
  render: `import { createSSRApp } from 'vue';
    import { renderToString } from 'vue/server-renderer';
    export const render = () => renderToString(createSSRApp(Widget));`,
  counterAfterEdit: 1,
};

const fixtures: ComponentFixture[] = [
  vueFixture,
  {
    ...vueFixture,
    name: 'Vue with an external template',
    editable: 'template.html',
    files: {
      'Widget.vue': `${vueScript}\n<template src="./template.html"></template>`,
      'template.html': vueTemplate,
    },
  },
  {
    name: 'Svelte',
    component: 'Widget.svelte',
    packages: ['svelte'],
    plugins: () => [svelte()],
    files: {
      'Widget.svelte': `<script lang="ts">
        import * as PK from '~keywords/public';
        let count = $state(0);
      </script>
      <button onclick={() => count++} data-wire={PK.${originalKey}}>{count} before edit</button>`,
    },
    hydrate: `import { hydrate } from 'svelte'; hydrate(Widget, { target: document.querySelector('#app') });`,
    render: `import { render as ssr } from 'svelte/server'; export const render = () => ssr(Widget).body;`,
    counterAfterEdit: 0,
  },
  {
    name: 'MDX with React Fast Refresh',
    component: 'Widget.mdx',
    packages: ['react', 'react-dom'],
    plugins: () => [
      { ...mdx(), enforce: 'pre' },
      react({ include: /\.(mdx|jsx)$/ }),
    ],
    files: {
      'Widget.mdx': `import * as PK from '~keywords/public'
import { useState } from 'react'

export function Counter() {
  const [count, setCount] = useState(0)
  return <button onClick={() => setCount(count + 1)} data-wire={PK.${originalKey}}>{count} before edit</button>
}

<Counter />`,
    },
    hydrate: `import { createElement } from 'react';
      import { hydrateRoot } from 'react-dom/client';
      hydrateRoot(document.querySelector('#app'), createElement(Widget));`,
    render: `import { createElement } from 'react';
      import { renderToString } from 'react-dom/server';
      export const render = () => renderToString(createElement(Widget));`,
    counterAfterEdit: 1,
  },
];

describe('native-compilers/component-runtime', () => {
  it.for(fixtures)(
    '$name transforms bindings through SSR, hydration, HMR, reconnection, and production',
    async (fixture, { onTestFinished }) => {
      const root = await project(fixture.packages);
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      const browser = await chromium.launch();
      onTestFinished(() => browser.close(), 30_000);
      const componentImport = `import Widget from './${fixture.component}';\n`;
      const files = {
        ...fixture.files,
        'index.html': shell,
        'client.js': componentImport + fixture.hydrate,
        'server.js': componentImport + fixture.render,
      };
      await Promise.all(
        Object.entries(files).map(([file, source]) =>
          writeFile(join(root, file), source),
        ),
      );

      const config = () => ({
        root,
        configFile: false as const,
        logLevel: 'silent' as const,
        plugins: [...fixture.plugins(), keywords({ secret, isDev: false })],
      });

      const logger = createLogger('silent');
      const warn = vi.spyOn(logger, 'warn');
      const server = await createServer({
        ...config(),
        customLogger: logger,
        server: url,
        plugins: [
          ...config().plugins,
          {
            name: 'serve-hydration-fixture',
            configureServer(server) {
              server.middlewares.use(
                '/render',
                async (_request, response, next) => {
                  try {
                    const { render } = await server.ssrLoadModule('/server.js');
                    const html = await server.transformIndexHtml(
                      '/render',
                      renderIn(shell, await render()),
                    );
                    response.setHeader('Content-Type', 'text/html');
                    response.end(html);
                  } catch (error) {
                    next(error);
                  }
                },
              );
            },
          },
        ],
      });
      const page = await browser.newPage();
      onTestFinished(() => page.close());
      const reconnect = await observeHmr(page);
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
      });
      const button = page.locator('button');

      const expectButton = async (text: string, key: string) => {
        await expect
          .poll(
            () =>
              Promise.all([
                button.textContent(),
                button.getAttribute('data-wire'),
              ]),
            { timeout: 10_000 },
          )
          .toEqual([text, key]);
        if (fixture.component.endsWith('.vue'))
          expect(await button.getAttribute('data-authored')).toBe(
            'getterState',
          );
      };

      const edited = fixture.editable ?? fixture.component;

      const edit = (key: string) =>
        writeFile(
          join(root, edited),
          fixture.files[edited]!.replace(originalKey, key).replace(
            'before edit',
            'after edit',
          ),
        );

      try {
        await server.listen();
        const address = new URL('/render', server.resolvedUrls!.local[0]!);
        expect(await (await fetch(address)).text()).toContain(
          wire(originalKey, true),
        );
        await page.goto(address.href);
        await expectButton('0 before edit', wire(originalKey, true));
        await button.click();
        await expectButton('1 before edit', wire(originalKey, true));
        await page.evaluate(
          () => (document.documentElement.dataset.hmrFixture = 'original page'),
        );
        await edit(changedKey);
        await expectButton(
          `${fixture.counterAfterEdit} after edit`,
          wire(changedKey, true),
        );
        expect(
          await page.locator('html').getAttribute('data-hmr-fixture'),
        ).toBe('original page');
        expect(await (await fetch(address)).text()).toContain(
          wire(changedKey, true),
        );
        await reconnect();
        await expectButton('0 after edit', wire(changedKey, true));
        expect(
          await page.locator('html').getAttribute('data-hmr-fixture'),
        ).toBeNull();
        await button.click();
        await expectButton('1 after edit', wire(changedKey, true));
        await edit(reconnectedKey);
        await expectButton(
          `${fixture.counterAfterEdit} after edit`,
          wire(reconnectedKey, true),
        );
        expect(await (await fetch(address)).text()).toContain(
          wire(reconnectedKey, true),
        );
        expect(
          warn.mock.calls.some(([message]) =>
            message.includes('Failed to run dependency scan'),
          ),
        ).toBe(false);
        // Disconnect the dev client before stopping its HMR server.
        await page.goto('about:blank');
      } finally {
        await server.close();
      }

      await build({
        ...config(),
        build: { minify: false, manifest: true, ssrManifest: true },
      });
      await build({
        ...config(),
        build: {
          minify: false,
          ssr: 'server.js',
          outDir: 'server',
          rolldownOptions: { output: { entryFileNames: 'entry.mjs' } },
        },
      });
      const compiled = pathToFileURL(join(root, 'server', 'entry.mjs'));
      const markup = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `import { render } from ${JSON.stringify(compiled.href)}; console.log(await render());`,
        ],
        { cwd: root, encoding: 'utf8' },
      );
      expect(markup).toContain(wire(reconnectedKey, false));
      const html = join(root, 'dist', 'index.html');
      await writeFile(
        html,
        renderIn(await readFile(html, 'utf8'), markup.trim()),
      );
      await expectNoKeywordNames(join(root, 'dist'));
      await expectNoKeywordNames(join(root, 'server'));
      const production = await preview({
        root,
        configFile: false,
        logLevel: 'silent',
        preview: url,
      });
      onTestFinished(() => production.close());
      await page.goto(production.resolvedUrls!.local[0]!);
      await expectButton('0 after edit', wire(reconnectedKey, false));
      await button.click();
      await expectButton('1 after edit', wire(reconnectedKey, false));
      expect(errors).toEqual([]);
    },
  );

  it.for([false, true])(
    'Vue diagnoses keyword collisions inside a compiled template (isDev: %s)',
    async (isDev, { onTestFinished }) => {
      const root = await project(['vue']);
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      const entry = join(root, 'Widget.vue');
      await writeFile(
        entry,
        `<script setup>import * as PK from '~keywords/public';</script>
    <template><button :data-object="({ [PK.${originalKey}]: 1, '${wire(originalKey, isDev)}': 2 })">value</button></template>`,
      );
      await expect(
        build({
          root,
          configFile: false,
          logLevel: 'silent',
          plugins: [vue(), keywords({ secret, isDev })],
          build: { write: false, lib: { entry, formats: ['es'] } },
        }),
      ).rejects.toThrow(/\[COLLISION\]/);
    },
  );

  it('Astro renders on demand, hydrates each client directive, and reconnects after HMR disconnects', async ({
    onTestFinished,
  }) => {
    const root = await project([
      'astro',
      '@astrojs/node',
      '@astrojs/react',
      'react',
      'react-dom',
      'vite',
    ]);
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'src', 'pages'), { recursive: true });
    const file = join(root, 'src', 'pages', 'index.astro');
    const source = `---
import * as PK from '~keywords/public';
import Island from '../components/Island.jsx';
const label = Astro.url.searchParams.get('label') || 'empty';
const payload = { [PK.${bridgeKey}]: label };
---
<html><body>
<button id="runtime" data-server={PK.${originalKey}}>{label}</button>
<Island id="island-load" payload={payload} client:load />
<Island id="island-idle" payload={payload} client:idle />
<Island id="island-media" payload={payload} client:media="(max-width: 700px)" />
<Island id="island-only" payload={payload} client:only="react" />
<div style="height: 1800px"></div>
<Island id="island-visible" payload={payload} client:visible />
<script>
  import * as PK from '~keywords/public';
  const button = document.querySelector('#runtime');
  button.dataset.client = PK.${originalKey};
  button.addEventListener('click', () => { button.textContent = 'clicked'; });
</script>
</body></html>`;
    const island = `import { useState } from 'react';
import * as PK from '~keywords/public';
export default function Island({ id, payload }) {
  const [count, setCount] = useState(0);
  const counters = { [PK.${originalKey}]: count };
  return <button id={id} data-wire={PK.${originalKey}} data-bridge={payload[PK.${bridgeKey}]} onClick={() => setCount(count + 1)}>{counters[PK.${originalKey}]}</button>;
}`;
    await mkdir(join(root, 'src', 'components'));
    const component = join(root, 'src', 'components', 'Island.jsx');
    await writeFile(component, island);
    await writeFile(file, source);
    // Astro changes its CLI behavior under Vitest. Run the real server in an
    // isolated process so middleware, file watching, and startup match users.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DO_NOT_TRACK: '1',
      ASTRO_TELEMETRY_DISABLED: '1',
    };
    delete env.VITEST;
    delete env.NODE_ENV;
    const command = `
    import { build, dev, preview } from 'astro';
    import node from '@astrojs/node';
    import react from '@astrojs/react';
    import keywords from ${JSON.stringify(new URL('../../dist/vite.js', import.meta.url).href)};
    const command = process.argv[1];
    const config = {
      configFile: false,
      output: 'server',
      adapter: node({ mode: 'standalone' }),
      integrations: [react()],
      devToolbar: { enabled: false },
      server: ${JSON.stringify(url)},
      vite: {
        plugins: [keywords({ secret: ${JSON.stringify(secret)}, isDev: false })],
        server: { fs: { allow: ${JSON.stringify([root, fileURLToPath(new URL('./node_modules/', import.meta.url))])} } },
        build: { minify: false },
      },
    };
    if (command === 'build') {
      await build(config);
    } else {
      const server = await (command === 'dev' ? dev(config) : preview(config));
      if (command === 'dev') console.log('ASTRO_TEST_PORT=' + server.address.port);
      process.once('SIGTERM', async () => { await server.stop(); process.exit(0); });
    }
  `;

    const args = (mode: string) => [
      '--input-type=module',
      '--eval',
      command,
      mode,
    ];

    const start = async (mode: 'dev' | 'preview') => {
      const child = spawn(process.execPath, args(mode), {
        cwd: root,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const exited = once(child, 'exit');

      const stop = async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
      };

      onTestFinished(stop);
      let output = '';
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (chunk: Buffer) => {
          output += chunk.toString();
        });
      const listening =
        mode === 'dev'
          ? /ASTRO_TEST_PORT=([1-9]\d*)/
          : /Server listening on http:\/\/127\.0\.0\.1:([1-9]\d*)/;
      await expect.poll(() => output, { timeout: 15_000 }).toMatch(listening);
      const port = listening.exec(output)![1];
      return { base: `http://127.0.0.1:${port}`, stop };
    };

    const browser = await chromium.launch();
    onTestFinished(() => browser.close(), 30_000);
    const page = await browser.newPage();
    const reconnect = await observeHmr(page);
    onTestFinished(() => page.close());
    const ssrPage = await browser.newPage({ javaScriptEnabled: false });
    onTestFinished(() => ssrPage.close());
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    const button = page.locator('#runtime');

    const islandSelector = (name: string) => `#island-${name}`;

    const rootOf = (name: string) =>
      page.locator(`astro-island:has(${islandSelector(name)})`);

    const verifyIslands = async (address: URL, token: string) => {
      const label = address.searchParams.get('label');
      await ssrPage.goto(address.href);
      for (const name of ['load', 'idle', 'media', 'visible']) {
        const island = ssrPage.locator(islandSelector(name));
        expect(await island.getAttribute('data-wire')).toBe(token);
        expect(await island.getAttribute('data-bridge')).toBe(label);
      }
      expect(await ssrPage.locator(islandSelector('only')).count()).toBe(0);
      await page.setViewportSize({ width: 1100, height: 700 });
      await page.goto(address.href);

      const verify = async (name: string) => {
        await expect
          .poll(
            async () => {
              expect(errors, name).toEqual([]);
              return rootOf(name).getAttribute('ssr');
            },
            { timeout: 10_000 },
          )
          .toBeNull();
        const islandButton = page.locator(islandSelector(name));
        expect(await islandButton.getAttribute('data-wire')).toBe(token);
        expect(await islandButton.getAttribute('data-bridge')).toBe(label);
        await islandButton.click();
        await expect.poll(() => islandButton.textContent()).toBe('1');
      };

      for (const name of ['load', 'idle', 'only']) await verify(name);
      for (const name of ['media', 'visible'])
        expect(await rootOf(name).getAttribute('ssr')).not.toBeNull();
      await page.setViewportSize({ width: 650, height: 700 });
      await verify('media');
      await page.locator(islandSelector('visible')).scrollIntoViewIfNeeded();
      await verify('visible');
    };

    const expectWire = async (key: string, development: boolean) => {
      await expect
        .poll(() => button.getAttribute('data-client'), { timeout: 10_000 })
        .toBe(wire(key, development));
      expect(await button.getAttribute('data-server')).toBe(
        wire(key, development),
      );
    };

    const dev = await start('dev');
    try {
      const address = new URL('/?label=runtime', dev.base);
      expect(await (await fetch(address)).text()).toContain(
        wire(originalKey, true),
      );
      await verifyIslands(address, wire(originalKey, true));
      await expectWire(originalKey, true);
      await button.click();
      expect(await button.textContent()).toBe('clicked');
      await writeFile(file, source.replaceAll(originalKey, changedKey));
      await expectWire(changedKey, true);
      expect(await button.textContent()).toBe('runtime');
      await page.locator('html').evaluate((html) => {
        html.dataset.beforeDisconnect = 'true';
      });
      await reconnect();
      await expectWire(changedKey, true);
      expect(
        await page.locator('html').getAttribute('data-before-disconnect'),
      ).toBeNull();
      const islandButton = page.locator(islandSelector('load'));
      await islandButton.click();
      await expect.poll(() => islandButton.textContent()).toBe('1');
      await writeFile(
        component,
        island.replaceAll(originalKey, reconnectedKey),
      );
      await expect
        .poll(() => islandButton.getAttribute('data-wire'), { timeout: 10_000 })
        .toBe(wire(reconnectedKey, true));
      expect(await (await fetch(address)).text()).toContain(
        wire(reconnectedKey, true),
      );
      await page.goto('about:blank');
    } finally {
      await dev.stop();
    }
    execFileSync(process.execPath, args('build'), {
      cwd: root,
      env,
      stdio: 'pipe',
    });
    await expectNoKeywordNames(join(root, 'dist'));
    const { base } = await start('preview');
    const response = await fetch(new URL('/?label=production', base));
    const html = await response.text();
    expect(html).toContain(wire(changedKey, false));
    expect(html).not.toMatch(/~keywords|unplugin-keywords|componentWire/);
    await verifyIslands(
      new URL('/?label=production', base),
      wire(reconnectedKey, false),
    );
    await expectWire(changedKey, false);
    expect(await button.textContent()).toBe('production');
    await button.click();
    expect(await button.textContent()).toBe('clicked');
    expect(errors).toEqual([]);
  });
});
