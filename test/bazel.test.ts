/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'vitest';

test('builds the released Bazel module and checks its application bundles', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keyword-bazel-'));
  const repository = fileURLToPath(new URL('..', import.meta.url));
  const standalone = join(root, 'standalone');
  const bazelStartup = ['--batch', '--nosystem_rc', '--nohome_rc'];
  let started = false;
  let standaloneStarted = false;
  const copy = (source: string, destination = source) =>
    cp(join(repository, source), join(root, destination), { recursive: true });
  const runBazel = (
    cwd: string,
    [command, ...args]: [string, ...string[]],
    stdio: 'inherit' | 'pipe' = 'inherit',
    options: string[] = [],
  ) =>
    execFileSync(
      'bazelisk',
      [
        ...bazelStartup,
        `--output_base=${join(cwd, '.output')}`,
        command,
        ...options,
        ...args,
      ],
      { cwd, stdio, encoding: 'utf8', timeout: 240_000 },
    );

  const hasDiagnostic = (error: unknown, diagnostic: RegExp): boolean =>
    error instanceof Error &&
    'status' in error &&
    typeof error.status === 'number' &&
    error.status !== 0 &&
    'stdout' in error &&
    typeof error.stdout === 'string' &&
    'stderr' in error &&
    typeof error.stderr === 'string' &&
    diagnostic.test(`${error.stdout}\n${error.stderr}`);

  try {
    await copy('test/bazel-fixture', '.');
    await mkdir(join(root, 'third_party'));
    await Promise.all([
      copy('bazel/telemetry_disabled', 'third_party/telemetry_disabled'),
      copy('.bazelrc'),
      copy('.bazelversion'),
    ]);

    const npmTarball = join(root, 'unplugin-keywords.tgz');
    execFileSync('pnpm', ['pack', '--ignore-scripts', '--out', npmTarball], {
      cwd: repository,
      stdio: 'inherit',
    });
    const files = execFileSync('tar', ['-tzf', npmTarball], {
      encoding: 'utf8',
    });
    assert.doesNotMatch(files, /^package\/bazel\/|(?:^|\/)farm\.[^/]+$/m);

    const bazelArchive = join(root, 'unplugin-keywords-bazel.tar.gz');
    execFileSync(process.execPath, ['bazel/package.ts', bazelArchive], {
      cwd: repository,
      stdio: 'inherit',
    });
    const bazelFiles = execFileSync('tar', ['-tzf', bazelArchive], {
      encoding: 'utf8',
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    assert.doesNotMatch(bazelFiles, /(?:^|\/)\._[^/]*$/m);
    const integrity = `sha256-${createHash('sha256')
      .update(await readFile(bazelArchive))
      .digest('base64')}`;
    const archiveSource = pathToFileURL(bazelArchive).href;
    const archiveEntry = (file: string) =>
      execFileSync('tar', ['-xOf', bazelArchive, `./${file}`], {
        encoding: 'utf8',
      });
    const moduleContents = archiveEntry('MODULE.bazel');
    const { version } = JSON.parse(archiveEntry('package.json')) as {
      version: string;
    };
    assert.match(
      moduleContents,
      /^module\(name = "unplugin_keywords", version = /,
    );
    assert.match(bazelFiles, /^\.\/bazel\/json5\.LICENSE\.md$/m);
    assert.doesNotMatch(
      archiveEntry('bazel-runtime/config.mjs'),
      /from "(?:ignore|json5|p-limit|unplugin|@babel\/core|svelte)/,
    );
    assert.doesNotMatch(
      archiveEntry('bazel-runtime/types.mjs'),
      /from "(?:ignore|unplugin|@babel\/core|svelte)/,
    );
    await writeFile(
      join(root, 'plugin.MODULE.bazel'),
      `archive_override(
    module_name = "unplugin_keywords",
    urls = [${JSON.stringify(archiveSource)}],
    integrity = ${JSON.stringify(integrity)},
)\n`,
    );
    execFileSync(
      'pnpm',
      ['install', '--lockfile-only', '--ignore-scripts', '--prefer-offline'],
      { cwd: root, stdio: 'inherit', timeout: 120_000 },
    );

    started = true;
    const bazel = (args: [string, ...string[]], stdio?: 'inherit' | 'pipe') =>
      runBazel(root, args, stdio);
    const expectBuildFailure = (target: string, diagnostic: RegExp) => {
      assert.throws(
        () => bazel(['build', target], 'pipe'),
        (error: unknown) => hasDiagnostic(error, diagnostic),
      );
    };
    bazel([
      'build',
      '//:telemetry_contract',
      '//packages/app:app',
      '//packages/app:app_types',
      '//packages/app:app_typecheck',
      '//packages/runtime:bundles',
    ]);
    const { actions, targets } = JSON.parse(
      bazel(
        [
          'aquery',
          'mnemonic("^(Keyword.*|TsProject.*|TsValidateOptions)$", deps(//packages/app:app))',
          '--output=jsonproto',
        ],
        'pipe',
      ),
    ) as {
      actions: {
        mnemonic: string;
        targetId: number;
        executionInfo?: { key: string }[];
      }[];
      targets: { id: number; label: string }[];
    };
    const labels = new Map(targets.map(({ id, label }) => [id, label]));
    const keywordActions = actions.filter(
      ({ targetId }) =>
        labels.get(targetId) !== '//packages/reference:reference',
    );
    for (const mnemonic of [
      'KeywordPublic',
      'TsProjectEmit',
      'TsProjectCheck',
      'TsValidateOptions',
    ]) {
      assert(
        keywordActions.some((action) => action.mnemonic === mnemonic),
        mnemonic,
      );
    }
    for (const { mnemonic, executionInfo = [] } of keywordActions) {
      const requirements = executionInfo.map(({ key }) => key);
      assert(requirements.includes('no-remote'), mnemonic);
      assert(requirements.includes('block-network'), mnemonic);
    }
    const adapterDeps = bazel(
      ['cquery', 'deps(@unplugin_keywords//:adapters)', '--output=label'],
      'pipe',
    );
    assert.match(adapterDeps, /:node_modules\/unplugin\s/);
    assert.doesNotMatch(
      adapterDeps,
      /:node_modules\/(?:\.aspect_rules_js\/)?(?:@(?:esbuild|rollup|rolldown|typescript)\/|(?:esbuild|rolldown|rollup|tsdown|typescript|typescript6|vite|vitest)(?:@|\s))/,
    );
    assert.deepEqual(
      JSON.parse(
        await readFile(
          join(root, 'bazel-bin/aspect_telemetry_report.json'),
          'utf8',
        ),
      ),
      {},
    );
    const generated = join(root, 'bazel-bin/packages/app/app_keyword_config');
    const typesPath = join(generated, 'index.d.ts');
    const types = await readFile(typesPath, 'utf8');
    assert.match(types, /appField/);
    assert.match(types, /coreWire/);
    assert.doesNotMatch(types, /corePrivate/);
    assert.match(
      await readFile(join(generated, 'public.d.ts'), 'utf8'),
      /uiWire/,
    );
    assert.match(
      await readFile(join(root, 'bazel-bin/packages/app/index.d.ts'), 'utf8'),
      /\[K\.appField\]/,
    );
    assert.deepEqual(
      JSON.parse(
        await readFile(
          join(root, 'bazel-bin/packages/sibling/sibling_keyword_config.json'),
          'utf8',
        ),
      ).references,
      [{ path: '../reference' }],
    );

    const runtime = join(root, 'bazel-bin/packages/runtime');
    const publicTokens = new Set<string>();
    for (const backend of ['rollup', 'rolldown', 'esbuild']) {
      const file = join(runtime, `${backend}.bundle.mjs`);
      const code = await readFile(file, 'utf8');
      assert.doesNotMatch(
        code,
        /privateRuntimeField|secondPrivateRuntimeField|runtimeWireField|~keywords|bazel-fixture-seed|_keyword|keywords-virtual|unplugin-keywords/,
        backend,
      );
      assert.match(code, /explicitRuntimeField/, backend);
      const result = (await import(
        /* @vite-ignore */ pathToFileURL(file).href
      )) as {
        values: number[];
        localToken: string;
        secondLocalToken: string;
        wireToken: string;
      };
      assert.deepEqual(result.values, [17, 31, 23, 29], backend);
      assert.match(result.localToken, /^[A-Za-z][A-Za-z0-9]*$/, backend);
      assert.match(result.secondLocalToken, /^[A-Za-z][A-Za-z0-9]*$/, backend);
      assert.notEqual(result.localToken, result.secondLocalToken, backend);
      assert.match(result.wireToken, /^[A-Za-z][A-Za-z0-9]{6}$/, backend);
      assert.deepEqual(
        JSON.parse(
          await readFile(join(runtime, `${backend}.keywords.json`), 'utf8'),
        ),
        {
          local: {
            privateRuntimeField: result.localToken,
            secondPrivateRuntimeField: result.secondLocalToken,
          },
          public: { runtimeWireField: result.wireToken },
          raw: { explicitRuntimeField: 'explicitRuntimeField' },
        },
        backend,
      );
      publicTokens.add(result.wireToken);
    }
    assert.equal(publicTokens.size, 1);

    bazel(['test', '--build_tests_only', '//packages/app:app_typecheck_test']);

    const before = await stat(typesPath, { bigint: true });
    const privateSource = join(root, 'packages/core/with space.ts');
    await writeFile(
      privateSource,
      (await readFile(privateSource, 'utf8')).replaceAll(
        'corePrivate',
        'corePrivateRenamed',
      ),
    );
    bazel(['build', '//packages/app:app']);
    const core = join(root, 'bazel-bin/packages/core');
    assert.match(
      await readFile(join(core, 'core_keyword_config.source.json'), 'utf8'),
      /corePrivateRenamed/,
    );
    assert.doesNotMatch(
      await readFile(join(core, 'core.keyword-public.json'), 'utf8'),
      /corePrivate/,
    );
    assert.equal(await readFile(typesPath, 'utf8'), types);
    assert.equal(
      (await stat(typesPath, { bigint: true })).mtimeNs,
      before.mtimeNs,
    );

    for (const target of ['bad', 'bad_types']) {
      expectBuildFailure(`//packages/bad:${target}`, /producer placeholder/);
    }

    const runtimeSource = join(root, 'packages/runtime/app.mts');
    await writeFile(
      runtimeSource,
      `${await readFile(runtimeSource, 'utf8')}\nconst invalid: string = 42;\n`,
    );
    expectBuildFailure('//packages/runtime:bundles', /error TS2322:/);

    const localRegistry = join(root, 'registry');
    const registryModule = join(
      localRegistry,
      'modules/unplugin_keywords',
      version,
    );
    await mkdir(registryModule, { recursive: true });
    await mkdir(standalone);
    const writeStandalone = (file: string, content: string) =>
      writeFile(join(standalone, file), content);
    const moduleFile = `module(name = "standalone")
bazel_dep(name = "unplugin_keywords", version = ${JSON.stringify(version)})
local_path_override(
    module_name = "aspect_tools_telemetry",
    path = "third_party/telemetry_disabled",
)
`;
    await Promise.all([
      writeFile(join(localRegistry, 'bazel_registry.json'), '{}\n'),
      writeFile(join(registryModule, 'MODULE.bazel'), moduleContents),
      writeFile(
        join(registryModule, 'source.json'),
        JSON.stringify({ url: archiveSource, integrity }),
      ),
      copy('.bazelrc', 'standalone/.bazelrc'),
      copy('.bazelversion', 'standalone/.bazelversion'),
      copy(
        'bazel/telemetry_disabled',
        'standalone/third_party/telemetry_disabled',
      ),
      writeStandalone('MODULE.bazel', moduleFile),
      writeStandalone(
        'BUILD.bazel',
        `load("@unplugin_keywords//bazel:defs.bzl", "keyword_ts_project")
keyword_ts_project(
    name = "lib",
    srcs = ["Component.svelte", "library.mts"],
)
`,
      ),
      writeStandalone(
        'Component.svelte',
        `<script lang="ts">
  import * as K from '~keywords';
  type SvelteOnly = typeof K.componentField;
</script>
<p>Component</p>
`,
      ),
      writeStandalone(
        'tsconfig.json',
        '{"compilerOptions":{"module":"NodeNext"}}\n',
      ),
      writeStandalone(
        'library.mts',
        `import * as K from "~keywords";
export interface Value { [K.declaredInput]: number }
`,
      ),
      writeStandalone(
        'unlisted.mts',
        `import * as K from "~keywords";
export const invalid = K[process.env.DYNAMIC!];
`,
      ),
    ]);

    const standaloneBazel = (
      args: [string, ...string[]],
      stdio?: 'inherit' | 'pipe',
    ) =>
      runBazel(standalone, args, stdio, [
        `--registry=${pathToFileURL(localRegistry).href}`,
        '--registry=https://bcr.bazel.build',
      ]);
    const checkConfigDiagnostics = async () => {
      const undeclared = join(root, 'undeclared-tsconfig.json');
      await writeFile(undeclared, '{"compilerOptions":{"strict":true}}\n');
      await writeStandalone(
        'tsconfig.json',
        `${JSON.stringify({ extends: undeclared })}\n`,
      );
      assert.throws(
        () => standaloneBazel(['build', '//:lib_keyword_config'], 'pipe'),
        (error: unknown) => hasDiagnostic(error, /TS(?:5083|6053)/),
      );
      await writeStandalone(
        'tsconfig.json',
        '{"compilerOptions":{"notACompilerOption":true}}\n',
      );
      assert.throws(
        () => standaloneBazel(['build', '//:lib_keyword_config'], 'pipe'),
        (error: unknown) => hasDiagnostic(error, /TS5023/),
      );
      await writeStandalone(
        'tsconfig.json',
        '{"compilerOptions":{"module":"NodeNext"}}\n',
      );
    };
    standaloneStarted = true;
    standaloneBazel(['build', '//:lib_types']);
    assert.match(
      await readFile(join(standalone, 'bazel-bin/library.d.mts'), 'utf8'),
      /\[K\.declaredInput\]/,
    );
    assert.match(
      await readFile(
        join(standalone, 'bazel-bin/lib_keyword_config/index.d.ts'),
        'utf8',
      ),
      /componentField/,
    );
    await checkConfigDiagnostics();

    await writeStandalone(
      'MODULE.bazel',
      `${moduleFile}
bazel_dep(name = "aspect_rules_ts", version = "3.10.1")
typescript = use_extension("@aspect_rules_ts//ts:extensions.bzl", "typescript")
typescript.deps(version = "6.0.3")
use_repo(typescript, "npm_typescript")
`,
    );
    standaloneBazel(['build', '//:lib_types']);
    const readVersion = standaloneBazel(
      ['run', '@npm_typescript//:tsc', '--', '--version'],
      'pipe',
    );
    assert.match(readVersion, /Version 6\.0\.3/);
    await checkConfigDiagnostics();
  } finally {
    if (standaloneStarted) runBazel(standalone, ['clean', '--expunge'], 'pipe');
    if (started) {
      // Bazel owns read-only directories in the output tree.
      runBazel(root, ['clean', '--expunge'], 'pipe');
    }
    await rm(root, { recursive: true, force: true });
  }
});
