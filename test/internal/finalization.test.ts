/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import {
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { rolldown, watch as watchRolldown } from 'rolldown';
import { minifySync, transformSync } from 'rolldown/utils';
import { rollup, watch as watchRollup } from 'rollup';
import { build as buildVite } from 'vite';
import { expect, test } from 'vitest';
import { createCounter, createHasher } from '../../src/internal/hash.js';
import rolldownKeywords from '../../src/rolldown.js';
import rollupKeywords from '../../src/rollup.js';
import viteKeywords from '../../src/vite.js';

const secret = 'finalization-fixture';

for (const engine of ['rollup', 'rolldown', 'vite'] as const) {
  test.for([false, true])(
    `${engine} produces the same watch and cold bundle, map, and collision diagnostic (isDev: %s)`,
    { timeout: 15_000 },
    async (isDev, test) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), 'keyword-watch-')),
      );
      test.onTestFinished(() => rm(root, { recursive: true, force: true }));
      const input = join(root, 'entry.js');
      const outDir = join(root, 'dist');
      const file = join(outDir, 'bundle.mjs');
      const map = join(root, 'private.json');
      const options = { isDev, secret, exportMap: map };
      const output = { format: 'es' as const, file };
      const viteWatch = {
        buildDelay: 10,
        chokidar: { usePolling: true, interval: 25 },
      };
      const vite = (watch: boolean) =>
        buildVite({
          configFile: false,
          logLevel: 'silent',
          root,
          plugins: [viteKeywords(options)],
          build: {
            outDir,
            emptyOutDir: false,
            minify: false,
            target: 'esnext',
            watch: watch ? viteWatch : null,
            rollupOptions: { input, output: { entryFileNames: 'bundle.mjs' } },
          },
        });
      await writeFile(
        join(root, 'other.js'),
        "import * as K from '~keywords'; export const token = K.second;",
      );
      const source = [
        "import * as K from '~keywords';",
        "import { token } from './other.js';",
        'export const result = [token, K.first];',
      ].join('\n');
      const updated = source.replace('K.first]', 'K.first, K.added]');
      const publicToken = createHasher(secret)('wire') + (isDev ? '' : '.wire');
      const invalid = [
        "import * as PK from '~keywords/public';",
        `export const invalid = { ${JSON.stringify(publicToken)}: 'fixed', [PK.wire]: 'token' };`,
      ].join('\n');
      await writeFile(input, source);
      let modified = Date.now();
      const edit = async (contents: string) => {
        const staged = join(root, 'entry.next');
        await writeFile(staged, contents);
        // Keep each fixture edit distinct even for watchers with coarse timestamps.
        modified += 2_000;
        const time = new Date(modified);
        await utimes(staged, time, time);
        await rename(staged, input);
      };
      const snapshot = async () => ({
        code: await readFile(file, 'utf8'),
        map: await readFile(map, 'utf8'),
      });
      const builds: (Error | true)[] = [];
      const listen = (event: {
        code: string;
        error?: unknown;
        result?: { close(): Promise<void> } | null;
      }) => {
        if (event.code === 'ERROR') builds.push(new Error(String(event.error)));
        if (event.code === 'BUNDLE_END') {
          builds.push(true);
          if (engine !== 'vite') void event.result?.close();
        }
      };
      const next = async (
        accept: (result: Error | true) => boolean | Promise<boolean>,
      ) => {
        for (let i = 0; i < 400; i++) {
          const result = builds.shift();
          if (result && (await accept(result))) return result;
          await delay(25);
        }
        throw new Error('Watch did not compile the edited keyword inputs.');
      };
      const nextSuccess = (check: () => Promise<boolean>) =>
        next(async (result) => {
          if (result instanceof Error) throw result;
          return check();
        });
      let close: () => Promise<void>;
      if (engine === 'rollup') {
        const watcher = watchRollup({
          input,
          output,
          plugins: [rollupKeywords(options)],
          watch: { chokidar: { usePolling: true, interval: 25 } },
        });
        watcher.on('event', listen);
        close = () => watcher.close();
      } else if (engine === 'rolldown') {
        const watcher = watchRolldown({
          input,
          output,
          plugins: [rolldownKeywords(options)],
          watch: {
            watcher: {
              usePolling: true,
              pollInterval: 25,
              compareContentsForPolling: true,
            },
          },
        });
        await watcher.on('event', listen);
        close = () => watcher.close();
      } else {
        const watcher = await vite(true);
        expect.assert('on' in watcher);
        await watcher.on('event', listen);
        close = () => watcher.close();
      }
      const diagnostic = (error: unknown) =>
        String(error).match(/\[COLLISION\][^\n]*one object[^\n]*/)?.[0];
      let warm: Awaited<ReturnType<typeof snapshot>>;
      let warmDiagnostic: string | undefined;
      try {
        await nextSuccess(async () => true);
        await delay(125);
        await edit(updated);
        await nextSuccess(async () =>
          (await snapshot()).map.includes('"added"'),
        );
        warm = await snapshot();
        await delay(125);
        await edit(invalid);
        warmDiagnostic = diagnostic(
          await next((result) => result instanceof Error),
        );
        expect(warmDiagnostic).toBeDefined();
        expect(await snapshot()).toEqual(warm);
        await delay(125);
        await edit(updated);
        await next(async (result) => {
          if (result instanceof Error) {
            if (diagnostic(result) !== warmDiagnostic) throw result;
            return false;
          }
          return (await snapshot()).map.includes('"added"');
        });
        expect(await snapshot()).toEqual(warm);
      } finally {
        await close();
      }
      const cold = async () => {
        if (engine === 'vite') return void (await vite(false));
        const bundle =
          engine === 'rollup'
            ? await rollup({ input, plugins: [rollupKeywords(options)] })
            : await rolldown({ input, plugins: [rolldownKeywords(options)] });
        try {
          await bundle.write(output);
        } finally {
          await bundle.close();
        }
      };
      let coldError: unknown;
      await writeFile(input, invalid);
      try {
        await cold();
      } catch (error) {
        coldError = error;
      }
      expect(diagnostic(coldError)).toBe(warmDiagnostic);
      options.isDev = !isDev;
      await expect(cold()).rejects.toThrow(warmDiagnostic!);
      options.isDev = isDev;
      await writeFile(input, updated);
      await cold();
      expect(await snapshot()).toEqual(warm);
      expect(warm.code).not.toContain('unplugin-keywords:pending:');
    },
  );
}

for (const engine of ['rollup', 'rolldown'] as const) {
  test(`${engine} keeps a keyword-selected dynamic import semantically correct`, async (test) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keyword-split-')),
    );
    test.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const input = join(root, 'entry.js');
    const first = createCounter(secret)('choice');
    await writeFile(join(root, 'yes.js'), 'export const selected = true;');
    await writeFile(join(root, 'no.js'), 'export const selected = false;');
    const conditional = ` === ${JSON.stringify(first)} ? import("./yes.js") : import("./no.js");`;
    await writeFile(
      input,
      `import * as K from '~keywords'; export const choice = K.choice${conditional}`,
    );
    const dir = join(root, 'late');
    const bundle =
      engine === 'rollup'
        ? await rollup({
            input,
            plugins: [rollupKeywords({ isDev: false, secret })],
          })
        : await rolldown({
            input,
            plugins: [rolldownKeywords({ isDev: false, secret })],
          });
    try {
      const { output } = await bundle.write({
        dir,
        format: 'es',
        entryFileNames: '[name].mjs',
        chunkFileNames: '[name]-[hash].mjs',
      });
      const entry = (await import(
        pathToFileURL(join(dir, 'entry.mjs')).href
      )) as { choice: Promise<{ selected: boolean }> };
      expect((await entry.choice).selected).toBeTruthy();
      expect(
        output.every(
          (chunk) =>
            chunk.type === 'asset' ||
            !chunk.code.includes('unplugin-keywords:pending:'),
        ),
      ).toBeTruthy();
      expect(output).toHaveLength(2);
      const entryChunk = output.find(
        (chunk) => chunk.type === 'chunk' && chunk.isEntry,
      );
      expect(entryChunk?.type === 'chunk' && entryChunk.dynamicImports).toEqual(
        [expect.stringMatching(/^yes-/)],
      );
      const mapped = await bundle.generate({
        format: 'es',
        entryFileNames: '[name].mjs',
        chunkFileNames: '[name]-[hash].mjs',
        sourcemap: true,
      });
      expect(mapped.output.map((item) => item.fileName).sort()).toEqual([
        'entry.mjs',
        'entry.mjs.map',
        expect.stringMatching(/^yes-.*\.mjs$/),
        expect.stringMatching(/^yes-.*\.mjs\.map$/),
      ]);
      const named = await bundle.generate({
        format: 'es',
        chunkFileNames: '[name].js',
      });
      expect(
        named.output.some((item) => item.fileName === 'no.js'),
      ).toBeTruthy();
    } finally {
      await bundle.close();
    }
    if (engine === 'rollup') {
      await writeFile(
        input,
        `export const choice = ${JSON.stringify(first)}${conditional}`,
      );
      const early = await rollup({ input });
      try {
        expect((await early.generate({ format: 'es' })).output).toHaveLength(2);
      } finally {
        await early.close();
      }
    }
  });
}

test.for([
  { minify: true, manifest: false, ssrManifest: false },
  { minify: false, manifest: false, ssrManifest: false },
  { minify: true, manifest: true, ssrManifest: true },
])(
  'Vite keeps the HTML entry and live preload dependencies ($minify, $manifest)',
  async (options, test) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keyword-vite-split-')),
    );
    test.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const first = JSON.stringify(createCounter(secret)('choice'));
    await Promise.all([
      writeFile(
        join(root, 'index.html'),
        '<script type="module" src="/entry.js"></script>',
      ),
      writeFile(
        join(root, 'entry.js'),
        `import * as K from '~keywords'; globalThis.choice = K.choice === ${first} ? import('./yes.js') : import('./no.js');`,
      ),
      writeFile(
        join(root, 'yes.js'),
        "import './yes.css'; export const selected = true;",
      ),
      writeFile(join(root, 'yes.css'), ':root { color: green; }'),
      writeFile(join(root, 'no.js'), 'export const selected = false;'),
    ]);
    const built = await buildVite({
      base: './',
      configFile: false,
      logLevel: 'silent',
      root,
      plugins: [viteKeywords({ isDev: false, secret })],
      build: { ...options, write: false, sourcemap: true },
    });
    const generated = Array.isArray(built) ? built[0] : built;
    expect.assert(generated && 'output' in generated);
    const files = generated.output.map((item) => item.fileName);
    const entry = generated.output.find(
      (item) => item.type === 'chunk' && item.isEntry,
    );
    expect.assert(entry?.type === 'chunk');
    expect(entry.dynamicImports).toEqual([
      expect.stringMatching(/^assets\/yes-.*\.js$/),
    ]);
    const [live] = entry.dynamicImports;
    expect(files).toEqual(
      expect.arrayContaining([
        'index.html',
        live,
        `${live}.map`,
        expect.stringMatching(/^assets\/yes-.*\.css$/),
      ]),
    );
    expect(entry.code).toContain('yes-');
    expect(entry.code).not.toContain('no-');
    const dead = files.find((file) => /^assets\/no-.*\.js$/.test(file));
    if (options.manifest) {
      expect.assert(dead);
      for (const manifest of [
        '.vite/manifest.json',
        '.vite/ssr-manifest.json',
      ]) {
        const item = generated.output.find(
          (item) => item.fileName === manifest,
        );
        expect.assert(
          item?.type === 'asset' && typeof item.source === 'string',
        );
        expect(item.source).toContain(dead);
      }
      expect(files).toContain(`${dead}.map`);
    } else {
      expect(files).not.toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^assets\/no-.*\.js(?:\.map)?$/),
        ]),
      );
    }
  },
);

const chunkConsumers = [
  'second entry',
  'second import',
  'computed import',
  'computed import from a second entry',
  'emitted entry',
  'manifest',
  'post manifest',
  'disabled tree shaking',
] as const;

test.for([
  ...chunkConsumers.flatMap(
    (kind) =>
      [
        ['rollup', kind],
        ['rolldown', kind],
      ] as const,
  ),
  ['rollup', 'custom dynamic import hook'] as const,
])(
  '%s keeps a chunk with a surviving consumer or explicit retention (%s)',
  async ([engine, kind], test) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keyword-chunk-retention-')),
    );
    test.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const input = join(root, 'entry.js');
    const alternate = join(root, 'alternate.js');
    const first = createCounter(secret)('choice');
    await writeFile(
      input,
      [
        "import * as K from '~keywords';",
        `export const choice = K.choice === ${JSON.stringify(first)} ? import('./yes.js') : import('./no.js');`,
        ...(kind === 'second import'
          ? ["export const load = () => import('./no.js');"]
          : []),
        ...(kind === 'computed import'
          ? ['export const load = (path) => import(path);']
          : []),
      ].join('\n'),
    );
    await writeFile(
      alternate,
      kind === 'computed import from a second entry'
        ? 'export const load = (path) => import(path);'
        : "export const load = () => import('./no.js');",
    );
    await writeFile(join(root, 'yes.js'), 'export const selected = true;');
    await writeFile(join(root, 'no.js'), 'export const selected = false;');
    const config = {
      input:
        kind === 'second entry' ||
        kind === 'computed import from a second entry'
          ? [input, alternate]
          : input,
      treeshake: kind !== 'disabled tree shaking',
    };
    const consumer = {
      name: 'retain-chunk',
      buildStart(this: {
        emitFile(chunk: {
          type: 'chunk';
          id: string;
          fileName: string;
        }): string;
      }) {
        if (kind === 'emitted entry')
          this.emitFile({
            type: 'chunk',
            id: join(root, 'no.js'),
            fileName: 'public-fallback.js',
          });
      },
      generateBundle: {
        ...(kind === 'post manifest' && { order: 'post' as const }),
        handler(
          this: {
            emitFile(asset: {
              type: 'asset';
              fileName: string;
              source: string;
            }): string;
          },
          _options: unknown,
          output: Readonly<Record<string, { type: string; fileName: string }>>,
        ) {
          if (kind !== 'manifest' && kind !== 'post manifest') return;
          const target = Object.values(output).find(
            (item) => item.type === 'chunk' && item.fileName.startsWith('no-'),
          );
          this.emitFile({
            type: 'asset',
            fileName: 'manifest.json',
            source: JSON.stringify({ alternate: target?.fileName }),
          });
        },
      },
    };
    const options = { isDev: false, secret };
    const bundle =
      engine === 'rollup'
        ? await rollup({
            ...config,
            plugins: [
              rollupKeywords(options),
              consumer,
              ...(kind === 'custom dynamic import hook'
                ? [
                    {
                      name: 'custom-dynamic-import',
                      renderDynamicImport: () => ({
                        left: 'import(',
                        right: ')',
                      }),
                    },
                  ]
                : []),
            ],
          })
        : await rolldown({
            ...config,
            plugins: [rolldownKeywords(options), consumer],
          });
    try {
      const { output } = await bundle.generate({
        format: 'es',
        entryFileNames: '[name].js',
        chunkFileNames: '[name]-[hash].js',
      });
      expect(
        output.some((item) =>
          kind === 'emitted entry'
            ? item.fileName === 'public-fallback.js' &&
              item.type === 'chunk' &&
              item.isEntry
            : item.fileName.startsWith('no-'),
        ),
      ).toBeTruthy();
      const rootChunk = output.find(
        (item) => item.type === 'chunk' && item.fileName === 'entry.js',
      );
      expect(
        rootChunk?.type === 'chunk' &&
          rootChunk.dynamicImports.some((file) => file.startsWith('no-')),
      ).toBe(
        kind === 'second import' ||
          kind === 'computed import' ||
          kind === 'custom dynamic import hook' ||
          kind === 'post manifest' ||
          kind === 'disabled tree shaking',
      );
    } finally {
      await bundle.close();
    }
  },
);

test('Rollup prunes dead imports across control flow without erasing effects or hoists', async (test) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'keyword-branch-coverage-')),
  );
  test.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const input = join(root, 'entry.js');
  for (const name of [
    'if',
    'logical',
    'logical-or',
    'nullish',
    'while',
    'for',
    'update',
    'nested',
    'tdz',
    'live',
    'missed-default',
    'missed-tail',
    'switch-match',
    'switch-fallthrough',
    'switch-hoisted',
    'destructured',
  ])
    await writeFile(
      join(root, `${name}.js`),
      `globalThis.keywordBranchEvents?.push("${name}"); export const value = "${name}";`,
    );
  const expected = JSON.stringify(createCounter(secret)('choice'));
  await writeFile(
    input,
    [
      "import * as K from '~keywords';",
      'let effects = 0;',
      'let sawTDZ = false;',
      `try { if (later !== ${expected}) import('./tdz.js'); } catch (error) { sawTDZ = error instanceof ReferenceError; }`,
      'const later = K.choice;',
      'const { length } = later;',
      "export const destructured = length === later.length && import('./destructured.js');",
      `const selected = later === ${expected};`,
      "if ((effects++, !selected)) { var hoisted = import('./if.js'); }",
      "export const logical = !selected && import('./logical.js');",
      "export const logicalOr = selected || import('./logical-or.js');",
      "export const nullish = later ?? import('./nullish.js');",
      "while (!selected) { import('./while.js'); }",
      "for (effects++; !selected; import('./update.js')) import('./for.js');",
      "export async function run() { if (!selected) return import('./nested.js'); return import('./live.js'); }",
      'export const switched = [];',
      `switch (later) {
        default: switched.push(import('./missed-default.js')); break;
        case ${expected}: switched.push(import('./switch-match.js'));
        case 'fallthrough': switched.push(import('./switch-fallthrough.js')); break;
        case 'later': switched.push(import('./missed-tail.js'));
      }`,
      `switch (later) {
        case 'unselected': function load() { return import('./switch-hoisted.js'); } break;
        case ${expected}: switched.push(load()); break;
      }`,
      'export { effects, hoisted, sawTDZ };',
    ].join('\n'),
  );
  const bundle = await rollup({
    input,
    plugins: [rollupKeywords({ isDev: false, secret })],
  });
  try {
    const { output } = await bundle.write({
      dir: join(root, 'dist'),
      format: 'es',
      entryFileNames: 'entry.mjs',
      chunkFileNames: '[name]-[hash].mjs',
    });
    expect(output.map(({ fileName }) => fileName).sort()).toEqual([
      expect.stringMatching(/^destructured-/),
      'entry.mjs',
      expect.stringMatching(/^live-/),
      expect.stringMatching(/^switch-fallthrough-/),
      expect.stringMatching(/^switch-hoisted-/),
      expect.stringMatching(/^switch-match-/),
    ]);
    const actual = await import(
      pathToFileURL(join(root, 'dist', 'entry.mjs')).href
    );
    expect(actual.effects).toBe(2);
    expect(actual.sawTDZ).toBeTruthy();
    expect(actual.hoisted).toBeUndefined();
    expect(actual.logical).toBeFalsy();
    expect(actual.logicalOr).toBeTruthy();
    expect(actual.nullish).toBe(JSON.parse(expected));
    expect((await actual.destructured).value).toBe('destructured');
    expect((await actual.run()).value).toBe('live');
    expect(
      (await Promise.all(actual.switched)).map((module) => module.value),
    ).toEqual(['switch-match', 'switch-fallthrough', 'switch-hoisted']);
  } finally {
    await bundle.close();
  }
});

test('Rollup keeps an output when only an unrelated optimizer removes its native import', async (test) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'keyword-final-imports-')),
  );
  test.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const input = join(root, 'entry.js');
  await writeFile(join(root, 'no.js'), 'export const selected = false;');
  await writeFile(
    input,
    [
      "import * as K from '~keywords';",
      'export const token = K.choice;',
      "export const load = globalThis.optionalFeature ? import('./no.js') : null;",
    ].join('\n'),
  );
  const bundle = await rollup({
    input,
    plugins: [
      rollupKeywords({ isDev: false, secret }),
      {
        name: 'deployment-constant',
        renderChunk: {
          order: 'post',
          handler(code, { fileName }) {
            const defined = transformSync(fileName, code, {
              define: { 'globalThis.optionalFeature': 'false' },
            });
            expect(defined.errors).toEqual([]);
            return minifySync(fileName, defined.code, { mangle: false }).code;
          },
        },
      },
    ],
  });
  try {
    const { output } = await bundle.generate({ format: 'es' });
    expect(output).toHaveLength(2);
    expect(output[0].code).not.toContain('import(');
    expect(output[0].dynamicImports).toEqual([expect.stringMatching(/^no-/)]);
  } finally {
    await bundle.close();
  }
});

test('Rollup retains a proven-dead target if a later hook uses it with a URL suffix', async (test) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'keyword-reintroduced-import-')),
  );
  test.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const input = join(root, 'entry.js');
  await writeFile(join(root, 'no.js'), 'export const selected = false;');
  await writeFile(
    input,
    [
      "import * as K from '~keywords';",
      'export const token = K.choice;',
      `export const original = token !== ${JSON.stringify(createCounter(secret)('choice'))} ? import('./no.js') : null;`,
    ].join('\n'),
  );
  const bundle = await rollup({
    input,
    plugins: [
      rollupKeywords({ isDev: false, secret }),
      {
        name: 'additional-import',
        renderChunk: {
          order: 'post',
          handler(code, chunk) {
            const file = chunk.dynamicImports.find((name) =>
              name.startsWith('no-'),
            );
            return file
              ? `${code}\nexport const load = () => import(${JSON.stringify(`./${file}?reload=1`)});`
              : null;
          },
        },
      },
    ],
  });
  try {
    const { output } = await bundle.generate({ format: 'es' });
    expect(output).toHaveLength(2);
    expect(output[0].dynamicImports).toEqual([expect.stringMatching(/^no-/)]);
    expect(output[0].code).toContain('?reload=1');
  } finally {
    await bundle.close();
  }
});

test.for(['rollup', 'rolldown'] as const)(
  '%s keeps local re-exports as bindings when other keywords share a table',
  async (engine, { onTestFinished }) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keyword-exports-')),
    );
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const input = join(root, 'entry.js');
    const outfile = join(root, 'bundle.mjs');
    const options = { isDev: false, secret };
    await writeFile(
      input,
      [
        "import { firstField, secondField, thirdField, fourthField } from '~keywords';",
        'export { firstField as first, secondField as second };',
        'export const values = [firstField, secondField, thirdField, fourthField];',
      ].join('\n'),
    );
    const bundle =
      engine === 'rollup'
        ? await rollup({ input, plugins: [rollupKeywords(options)] })
        : await rolldown({ input, plugins: [rolldownKeywords(options)] });
    try {
      await bundle.write({ file: outfile, format: 'es' });
    } finally {
      await bundle.close();
    }
    const code = await readFile(outfile, 'utf8');
    expect(code).not.toMatch(
      /(?:first|second|third|fourth)Field|unplugin-keywords:pending:/,
    );
    const { first, second, values } = (await import(
      pathToFileURL(outfile).href
    )) as {
      first: string;
      second: string;
      values: string[];
    };
    expect(values.slice(0, 2)).toEqual([first, second]);
    expect(new Set(values).size).toBe(4);
  },
);

test.for([
  { engine: 'rollup', syntax: 'JSX', extension: '.jsx' },
  { engine: 'rolldown', syntax: 'JSX', extension: '.jsx' },
  { engine: 'rolldown', syntax: 'decorators', extension: '.js' },
] as const)(
  '$engine finalizes a keyword in preserved $syntax with source maps',
  async ({ engine, syntax, extension }, { onTestFinished }) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keyword-syntax-')),
    );
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const input = join(root, `entry${extension}`);
    const outfile = join(root, `bundle${extension}`);
    const source = [
      "import * as K from '~keywords';",
      syntax === 'JSX'
        ? 'export const node = <div title={K.privateLabel} />;'
        : 'const decorate = (value) => (target) => { target.value = value; }; @decorate(K.privateLabel) export class Entry {}',
    ].join('\n');
    const options = { isDev: false, secret };
    await writeFile(input, source);
    const bundle =
      engine === 'rollup'
        ? await rollup({
            input,
            jsx: 'preserve',
            plugins: [rollupKeywords(options)],
          })
        : await rolldown({
            input,
            transform: { jsx: 'preserve' },
            plugins: [rolldownKeywords(options)],
          });
    const {
      output: [chunk],
    } = await bundle
      .generate({
        file: outfile,
        format: 'es',
        sourcemap: true,
      })
      .finally(() => bundle.close());
    expect.assert(chunk?.type === 'chunk');
    const { code, map } = chunk;
    expect(code).toMatch(syntax === 'JSX' ? /<div\s+title=/ : /@\(?decorate\(/);
    expect(code).not.toMatch(/privateLabel|unplugin-keywords:pending:/);
    expect(map?.sourcesContent).toContain(source);
  },
);
