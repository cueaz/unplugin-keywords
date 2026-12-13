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
import { chromium } from 'playwright-core';
import {
  build,
  createLogger,
  createServer,
  type PluginOption,
  preview,
} from 'vite';
import { expect, test, vi } from 'vitest';
import { createHasher } from '../../dist/api.js';
import keywords from '../../dist/vite.js';

const secret = 'component-runtime';
const originalKey = 'componentWireBefore';
const changedKey = 'componentWireAfter';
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
      /~keywords|unplugin-keywords|componentWire(?:Before|After)/,
    );
    expect(leaked?.[0], entry.name).toBeUndefined();
  }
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

test.for(fixtures)(
  '$name transforms template bindings through SSR, hydration, HMR, and production',
  async (fixture, { onTestFinished }) => {
    const root = await project(fixture.packages);
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const browser = await chromium.launch();
    onTestFinished(() => browser.close());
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
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    const button = page.locator('button');
    const expectButton = async (text: string, key: string) => {
      await expect
        .poll(() => button.textContent(), { timeout: 10_000 })
        .toBe(text);
      expect(await button.getAttribute('data-wire')).toBe(key);
      if (fixture.component.endsWith('.vue'))
        expect(await button.getAttribute('data-authored')).toBe('getterState');
    };
    const edited = fixture.editable ?? fixture.component;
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
      await writeFile(
        join(root, edited),
        fixture.files[edited]!.replace(originalKey, changedKey).replace(
          'before edit',
          'after edit',
        ),
      );
      await expectButton(
        `${fixture.counterAfterEdit} after edit`,
        wire(changedKey, true),
      );
      expect(await page.locator('html').getAttribute('data-hmr-fixture')).toBe(
        'original page',
      );
      expect(await (await fetch(address)).text()).toContain(
        wire(changedKey, true),
      );
      expect(
        warn.mock.calls.some(([message]) =>
          message.includes('Failed to run dependency scan'),
        ),
      ).toBe(false);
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
    expect(markup).toContain(wire(changedKey, false));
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
    await expectButton('0 after edit', wire(changedKey, false));
    await button.click();
    await expectButton('1 after edit', wire(changedKey, false));
    expect(errors).toEqual([]);
  },
);

test.for([false, true])(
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

test('Astro renders on demand and updates bundled client scripts in development and production', async ({
  onTestFinished,
}) => {
  const root = await project(['astro', '@astrojs/node', 'vite']);
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src', 'pages'), { recursive: true });
  const file = join(root, 'src', 'pages', 'index.astro');
  const source = `---
import * as PK from '~keywords/public';
const label = Astro.url.searchParams.get('label') || 'empty';
---
<html><body>
<button data-server={PK.${originalKey}}>{label}</button>
<script>
  import * as PK from '~keywords/public';
  const button = document.querySelector('button');
  button.dataset.client = PK.${originalKey};
  button.addEventListener('click', () => { button.textContent = 'clicked'; });
</script>
</body></html>`;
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
    import keywords from ${JSON.stringify(new URL('../../dist/vite.js', import.meta.url).href)};
    const command = process.argv[1];
    const config = {
      configFile: false,
      output: 'server',
      adapter: node({ mode: 'standalone' }),
      devToolbar: { enabled: false },
      server: ${JSON.stringify(url)},
      vite: {
        plugins: [keywords({ secret: ${JSON.stringify(secret)}, isDev: false })],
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
  onTestFinished(() => browser.close());
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const button = page.locator('button');
  let hmrConnected = false;
  page.on('websocket', (socket) => {
    socket.on('framereceived', ({ payload }) => {
      if (payload.toString().includes('"type":"connected"'))
        hmrConnected = true;
    });
  });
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
    await page.goto(address.href);
    await expectWire(originalKey, true);
    await expect.poll(() => hmrConnected, { timeout: 10_000 }).toBe(true);
    await button.click();
    expect(await button.textContent()).toBe('clicked');
    await writeFile(file, source.replaceAll(originalKey, changedKey));
    await expectWire(changedKey, true);
    expect(await button.textContent()).toBe('runtime');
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
  expect(await response.text()).toContain(wire(changedKey, false));
  await page.goto(new URL('/?label=production', base).href);
  await expectWire(changedKey, false);
  expect(await button.textContent()).toBe('production');
  await button.click();
  expect(await button.textContent()).toBe('clicked');
  expect(errors).toEqual([]);
});
