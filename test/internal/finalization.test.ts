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
import { SourceMap } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import {
  context,
  type Plugin as EsbuildPlugin,
  build as esbuildBuild,
  transform as esbuildTransform,
} from 'esbuild';
import { rolldown, watch as watchRolldown } from 'rolldown';
import { rollup, watch as watchRollup } from 'rollup';
import { build as buildVite } from 'vite';
import { expect, test } from 'vitest';
import esbuildKeywords from '../../src/esbuild.js';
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
      if (engine === 'rollup') {
        expect(output).toHaveLength(2);
        const entryChunk = output.find(
          (chunk) => chunk.type === 'chunk' && chunk.isEntry,
        );
        expect(
          entryChunk?.type === 'chunk' && entryChunk.dynamicImports,
        ).toEqual([expect.stringMatching(/^yes-/)]);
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
      }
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

for (const kind of [
  'second entry',
  'second import',
  'computed import',
  'custom dynamic import hook',
  'manifest',
  'post manifest',
  'disabled tree shaking',
] as const) {
  test(`keeps a Rollup chunk with a surviving consumer or explicit retention (${kind})`, async (test) => {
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
    await writeFile(alternate, "export const load = () => import('./no.js');");
    await writeFile(join(root, 'yes.js'), 'export const selected = true;');
    await writeFile(join(root, 'no.js'), 'export const selected = false;');
    const bundle = await rollup({
      input: kind === 'second entry' ? [input, alternate] : input,
      treeshake: kind !== 'disabled tree shaking',
      plugins: [
        rollupKeywords({ isDev: false, secret }),
        ...(kind === 'custom dynamic import hook'
          ? [
              {
                name: 'custom-dynamic-import',
                renderDynamicImport: () => ({ left: 'import(', right: ')' }),
              },
            ]
          : []),
        {
          name: 'retain-manifest-target',
          generateBundle: {
            ...(kind === 'post manifest' && { order: 'post' }),
            handler(_options, bundle) {
              if (kind !== 'manifest' && kind !== 'post manifest') return;
              const target = Object.values(bundle).find(
                (item) =>
                  item.type === 'chunk' && item.fileName.startsWith('no-'),
              );
              this.emitFile({
                type: 'asset',
                fileName: 'manifest.json',
                source: JSON.stringify({ alternate: target?.fileName }),
              });
            },
          },
        },
      ],
    });
    try {
      const { output } = await bundle.generate({ format: 'es' });
      expect(
        output.some((item) => item.fileName.startsWith('no-')),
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
  });
}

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
          async handler(code) {
            return (
              await esbuildTransform(code, {
                loader: 'js',
                minifySyntax: true,
                define: { 'globalThis.optionalFeature': 'false' },
              })
            ).code;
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

test.for(['rollup', 'rolldown', 'esbuild'] as const)(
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
    if (engine === 'esbuild') {
      const output = await esbuildBuild({
        absWorkingDir: root,
        entryPoints: [input],
        bundle: true,
        write: false,
        outfile,
        format: 'esm',
        plugins: [esbuildKeywords(options)],
      });
      await writeFile(outfile, output.outputFiles[0]!.contents);
    } else {
      const bundle =
        engine === 'rollup'
          ? await rollup({ input, plugins: [rollupKeywords(options)] })
          : await rolldown({ input, plugins: [rolldownKeywords(options)] });
      try {
        await bundle.write({ file: outfile, format: 'es' });
      } finally {
        await bundle.close();
      }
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
  { engine: 'esbuild', syntax: 'JSX', extension: '.jsx' },
  { engine: 'esbuild', syntax: 'decorators', extension: '.js' },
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
    let code: string;
    let sourcesContent: (string | null)[] | undefined;
    if (engine === 'esbuild') {
      const { outputFiles } = await esbuildBuild({
        absWorkingDir: root,
        entryPoints: [input],
        bundle: true,
        write: false,
        outfile,
        format: 'esm',
        jsx: 'preserve',
        target: 'esnext',
        sourcemap: 'external',
        plugins: [esbuildKeywords(options)],
      });
      code = outputFiles.find((file) => file.path === outfile)!.text;
      sourcesContent = JSON.parse(
        outputFiles.find((file) => file.path === `${outfile}.map`)!.text,
      ).sourcesContent;
    } else {
      const bundle = await rollup({
        input,
        jsx: 'preserve',
        plugins: [rollupKeywords(options)],
      });
      try {
        const { output } = await bundle.generate({
          file: outfile,
          format: 'es',
          sourcemap: true,
        });
        ({ code } = output[0]);
        sourcesContent = output[0].map?.sourcesContent;
      } finally {
        await bundle.close();
      }
    }
    expect(code).toMatch(syntax === 'JSX' ? /<div\s+title=/ : /@\(?decorate\(/);
    expect(code).not.toMatch(/privateLabel|unplugin-keywords:pending:/);
    expect(sourcesContent).toContain(source);
  },
);

test('esbuild source maps keep authored sources without exposing provisional expressions', async (test) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'keyword-esbuild-maps-')),
  );
  test.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, 'entry.js');
  const outfile = join(root, 'bundle.js');
  const source =
    "import * as K from '~keywords'; export const result = K.privateField;";
  await writeFile(entry, source);
  const { outputFiles } = await esbuildBuild({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    write: false,
    outfile,
    format: 'esm',
    sourcemap: 'both',
    plugins: [esbuildKeywords({ isDev: false, secret })],
  });
  const javascript = outputFiles.find((file) => file.path === outfile);
  const map = outputFiles.find((file) => file.path === `${outfile}.map`);
  expect.assert(javascript && map);
  expect(javascript.text).not.toMatch(
    /privateField|unplugin-keywords:pending:/,
  );
  const inline = /sourceMappingURL=data:application\/json;base64,(\S+)/.exec(
    javascript.text,
  )?.[1];
  expect.assert(inline);
  expect(Buffer.from(inline, 'base64').toString()).toBe(map.text);
  expect(map.text).not.toContain('unplugin-keywords:pending:');
  expect(JSON.parse(map.text).sourcesContent).toContain(source);
});

test.for([false, true])(
  'fixed-name esbuild output stays identical when module loading order changes between rebuilds (isDev: %s)',
  async (isDev, test) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'keyword-esbuild-')),
    );
    test.onTestFinished(() => rm(root, { recursive: true, force: true }));
    const input = join(root, 'entry.js');
    const outfile = join(root, 'bundle.js');
    await writeFile(
      input,
      "export { left } from './left.js'; export { right } from './right.js';",
    );
    await writeFile(
      join(root, 'left.js'),
      "import * as K from '~keywords'; export const left = K.privateLeft;",
    );
    await writeFile(
      join(root, 'right.js'),
      "import * as K from '~keywords'; export const right = K.privateRight;",
    );
    let slow = 'left';
    const loading: EsbuildPlugin = {
      name: 'swap-loading-order',
      setup(build) {
        build.onLoad({ filter: /\/(left|right)\.js$/ }, async ({ path }) => {
          if (path.endsWith(`/${slow}.js`)) await delay(30);
          return undefined;
        });
      },
    };
    const options = {
      absWorkingDir: root,
      entryPoints: [input],
      bundle: true,
      write: false as const,
      outfile,
      format: 'esm' as const,
      sourcemap: 'external' as const,
      sourcesContent: false,
      mangleProps: /./,
      mangleQuoted: true,
      logLevel: 'silent' as const,
      plugins: [loading, esbuildKeywords({ isDev, secret })],
    };
    const build = await context(options);
    try {
      const first = await build.rebuild();
      slow = 'right';
      const second = await build.rebuild();
      expect(second.outputFiles).toEqual(first.outputFiles);
      const [javascript] = second.outputFiles.filter(
        ({ path }) => path === outfile,
      );
      expect.assert(javascript);
      expect(javascript.text).not.toMatch(/unplugin-keywords:pending:/);
      if (!isDev)
        expect(javascript.text).not.toMatch(/privateLeft|privateRight/);
      const values = await import(
        `data:text/javascript;base64,${Buffer.from(javascript.contents).toString('base64')}`
      );
      const counter = createCounter(secret);
      expect(values.left).toBe(
        counter('privateLeft') + (isDev ? '.privateLeft' : ''),
      );
      expect(values.right).toBe(
        counter('privateRight') + (isDev ? '.privateRight' : ''),
      );
      const map = second.outputFiles.find(({ path }) => path.endsWith('.map'));
      expect.assert(map);
      const sourceMap = new SourceMap(JSON.parse(map.text));
      const lines = javascript.text.split('\n');
      const line = lines.findIndex((text) => /\bvar left\b/.test(text));
      expect(line).toBeGreaterThanOrEqual(0);
      const location = sourceMap.findEntry(line, lines[line]!.indexOf('left'));
      expect(location).toMatchObject({
        originalSource: expect.stringMatching(/(?:^|\/)left\.js$/),
        originalLine: 0,
      });

      const publicToken = createHasher(secret)('wire') + (isDev ? '' : '.wire');
      const original = await readFile(input, 'utf8');
      await writeFile(
        input,
        `import * as PK from '~keywords/public'; export const invalid = { ${JSON.stringify(publicToken)}: 1, [PK.wire]: 2 };`,
      );
      const diagnostic = async (run: () => Promise<unknown>) => {
        try {
          await run();
        } catch (error) {
          return String(error).match(
            /\[COLLISION\][^\n]*one object[^\n]*/,
          )?.[0];
        }
        throw new Error('An esbuild rebuild published a known collision.');
      };
      const warm = await diagnostic(() => build.rebuild());
      expect(warm).toBeDefined();
      expect(await diagnostic(() => esbuildBuild(options))).toBe(warm);
      expect(
        await diagnostic(() =>
          esbuildBuild({
            ...options,
            plugins: [loading, esbuildKeywords({ isDev: !isDev, secret })],
          }),
        ),
      ).toBe(warm);
      await writeFile(input, original);
      expect((await build.rebuild()).outputFiles).toEqual(first.outputFiles);
    } finally {
      await build.dispose();
    }
  },
);
