/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

import { parseSync } from '@babel/core';
import { describe, expect, it } from 'vitest';

const expectDiagnostic = (
  command: () => string,
  ...diagnostics: RegExp[]
): void => {
  expect(command).toThrow(
    expect.toSatisfy(
      (error: unknown) =>
        error instanceof Error &&
        'status' in error &&
        typeof error.status === 'number' &&
        error.status !== 0 &&
        'stdout' in error &&
        typeof error.stdout === 'string' &&
        'stderr' in error &&
        typeof error.stderr === 'string' &&
        diagnostics.every((diagnostic) =>
          diagnostic.test(`${error.stdout}\n${error.stderr}`),
        ),
      diagnostics.map(String).join(', '),
    ),
  );
};

describe('bazel', () => {
  it('builds the released Bazel module and checks its application bundles', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'keyword-bazel-'));
    const repository = fileURLToPath(new URL('..', import.meta.url));
    const compilerManifest = import.meta.resolve('typescript/package.json');
    const compiler = fileURLToPath(new URL('bin/tsc', compilerManifest));
    const { version: compilerVersion } = JSON.parse(
      await readFile(fileURLToPath(compilerManifest), 'utf8'),
    ) as { version: string };
    const standalone = join(root, 'standalone');
    const bazelStartup = ['--batch', '--nosystem_rc', '--nohome_rc'];
    const bazelTimeout = 240_000;
    let started = false;
    let standaloneStarted = false;

    const copy = (source: string, destination = source) =>
      cp(join(repository, source), join(root, destination), {
        recursive: true,
      });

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
        { cwd, stdio, encoding: 'utf8', timeout: bazelTimeout },
      );

    onTestFinished(async () => {
      try {
        if (standaloneStarted)
          runBazel(standalone, ['clean', '--expunge'], 'pipe');
        if (started) runBazel(root, ['clean', '--expunge'], 'pipe');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }, 2 * bazelTimeout);

    await copy('test/bazel-fixture', '.');
    await mkdir(join(root, 'third_party'));
    await Promise.all([
      copy('bazel/telemetry_disabled', 'third_party/telemetry_disabled'),
      copy('.bazelrc'),
      copy('.bazelversion'),
      copy('bazel/rules.MODULE.bazel', 'rules.MODULE.bazel'),
    ]);

    const npmTarball = join(root, 'unplugin-keywords.tgz');
    const directTarball = join(root, 'pnpm-pack.tgz');
    const bazelArchive = join(root, 'unplugin-keywords-bazel.tar.gz');
    const rebuiltBazelArchive = join(root, 'rebuilt-bazel-module.tar.gz');
    const manifestPath = join(repository, 'package.json');
    const sourceManifest = await readFile(manifestPath, 'utf8');
    execFileSync('pnpm', ['pack', '--out', directTarball], {
      cwd: repository,
      stdio: 'inherit',
    });
    execFileSync(
      process.execPath,
      ['bazel/package.ts', bazelArchive, npmTarball],
      {
        cwd: repository,
        stdio: 'inherit',
      },
    );
    expect(await readFile(manifestPath, 'utf8')).toBe(sourceManifest);
    expect(await readFile(npmTarball)).toEqual(await readFile(directTarball));
    const checkout = join(root, 'linked-checkout');
    await symlink(repository, checkout, 'junction');
    try {
      execFileSync(
        process.execPath,
        [
          '--preserve-symlinks-main',
          join(checkout, 'bazel/package.ts'),
          rebuiltBazelArchive,
        ],
        { cwd: root, stdio: 'inherit' },
      );
    } finally {
      await rm(checkout, { force: true });
    }
    const archiveBytes = await readFile(bazelArchive);
    expect(archiveBytes.readUInt32LE(4)).toBe(0);
    expect(archiveBytes[9]).toBe(3);
    const tar = gunzipSync(archiveBytes);
    expect(tar.subarray(-1024)).toEqual(Buffer.alloc(1024));
    const header = tar.subarray(0, 512);
    expect(header.toString('ascii', 257, 265)).toBe('ustar\0' + '00');
    // ustar stores the numeric owner and group as two eight-byte octal fields.
    expect(Number.parseInt(header.toString('ascii', 108, 116), 8)).toBe(0);
    expect(Number.parseInt(header.toString('ascii', 116, 124), 8)).toBe(0);
    expect(await readFile(rebuiltBazelArchive)).toEqual(archiveBytes);
    const files = execFileSync('tar', ['-tzf', npmTarball], {
      encoding: 'utf8',
    });
    expect(files).not.toMatch(
      /^package\/bazel\/|(?:^|\/)(?:esbuild|farm)\.[^/]+$/m,
    );
    const npmManifest: unknown = JSON.parse(
      execFileSync('tar', ['-xOf', npmTarball, 'package/package.json'], {
        encoding: 'utf8',
      }),
    );
    expect(npmManifest).not.toHaveProperty('scripts');
    expect(npmManifest).not.toHaveProperty('devDependencies');
    expect(npmManifest).not.toHaveProperty(['exports', './esbuild']);

    const consumer = join(root, 'npm-consumer');
    const installed = join(consumer, 'node_modules/unplugin-keywords');
    await mkdir(installed, { recursive: true });
    execFileSync('tar', [
      '-xf',
      npmTarball,
      '-C',
      installed,
      '--strip-components',
      '1',
    ]);
    await Promise.all([
      writeFile(join(consumer, 'package.json'), '{"type":"module"}\n'),
      writeFile(
        join(consumer, 'index.ts'),
        [
          "import keywords, { type Options } from 'unplugin-keywords';",
          "import { createRunner } from 'unplugin-keywords/api';",
          "const options: Options = { isDev: false, secret: 'fixture' };",
          'keywords.vite(options);',
          'keywords.rspack(options);',
          '// @ts-expect-error The standalone esbuild adapter was removed.',
          'keywords.esbuild(options);',
          'const { run } = createRunner();',
          'void run;',
        ].join('\n'),
      ),
    ]);
    execFileSync(
      process.execPath,
      [compiler, '--module', 'nodenext', '--strict', '--noEmit', 'index.ts'],
      { cwd: consumer, stdio: 'inherit' },
    );

    const bazelFiles = execFileSync('tar', ['-tzf', bazelArchive], {
      encoding: 'utf8',
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    expect(bazelFiles).not.toMatch(/(?:^|\/)\._[^/]*$/m);
    const runtimeEntries = ['config', 'extract', 'types'];
    const npmFiles = files
      .trimEnd()
      .split('\n')
      .map((file) => file.replace(/^package\//, './'));
    expect(bazelFiles.trimEnd().split('\n').sort()).toEqual(
      [
        ...npmFiles,
        './BUILD.bazel',
        './MODULE.bazel',
        './REPO.bazel',
        './bazel/BUILD.bazel',
        './bazel/compiler.bzl',
        './bazel/defs.bzl',
        './bazel/npm.bzl',
        './bazel/version.bzl',
        ...runtimeEntries.map((name) => `./bazel-runtime/${name}.mjs`),
        './pnpm-lock.yaml',
        './pnpm-workspace.yaml',
      ].sort(),
    );
    const hash = createHash('sha256').update(archiveBytes).digest();
    const sha256 = hash.toString('hex');
    const integrity = `sha256-${hash.toString('base64')}`;
    const archiveSource = pathToFileURL(bazelArchive).href;

    const archiveEntry = (file: string) =>
      execFileSync('tar', ['-xOf', bazelArchive, `./${file}`], {
        encoding: 'utf8',
      });

    const moduleContents = archiveEntry('MODULE.bazel');
    const { version } = JSON.parse(archiveEntry('package.json')) as {
      version: string;
    };
    expect(npmManifest).toHaveProperty('version', version);
    expect(moduleContents).toMatch(
      /^module\(name = "unplugin_keywords", version = /,
    );
    expect(moduleContents).not.toMatch(/\b(?:include|local_path_override)\(/);
    for (const name of runtimeEntries) {
      const ast = parseSync(archiveEntry(`bazel-runtime/${name}.mjs`), {
        configFile: false,
        babelrc: false,
        sourceType: 'module',
      });
      if (!ast) throw new Error(`Cannot parse Bazel runtime ${name}`);
      const dependencies = new Set<string>();
      for (const statement of ast.program.body) {
        if (
          statement.type !== 'ImportDeclaration' &&
          statement.type !== 'ExportNamedDeclaration' &&
          statement.type !== 'ExportAllDeclaration'
        )
          continue;
        const specifier = statement.source?.value;
        if (specifier && !isBuiltin(specifier)) dependencies.add(specifier);
      }
      expect([...dependencies], name).toEqual(
        name === 'extract' ? ['@babel/core'] : [],
      );
    }
    await writeFile(
      join(root, 'plugin.MODULE.bazel'),
      `archive_override(
    module_name = "unplugin_keywords",
    urls = [${JSON.stringify(archiveSource)}],
    sha256 = ${JSON.stringify(sha256)},
)
typescript = use_extension("@aspect_rules_ts//ts:extensions.bzl", "typescript")
typescript.deps(version_from = "@npm//:typescript/resolved.json")
use_repo(typescript, "npm_typescript")
`,
    );
    const vendor = await readdir(join(root, 'vendor'), { withFileTypes: true });
    for (const { name } of vendor.filter((entry) => entry.isDirectory())) {
      execFileSync(
        'tar',
        ['-czf', `${name}.tgz`, '-C', `vendor/${name}`, 'package'],
        {
          cwd: root,
          env: { ...process.env, COPYFILE_DISABLE: '1' },
        },
      );
    }
    // The fixture is installed outside this workspace. Use the exact tools
    // under test without a second set of version pins.
    const catalog = ['catalog:'];
    for (const name of ['rolldown', 'rollup', 'typescript']) {
      const manifest = new URL(import.meta.resolve(`${name}/package.json`));
      const { version } = JSON.parse(await readFile(manifest, 'utf8')) as {
        version: string;
      };
      catalog.push(`  ${name}: ${version}`);
    }
    await appendFile(
      join(root, 'pnpm-workspace.yaml'),
      `\n${catalog.join('\n')}\n`,
    );
    execFileSync(
      'pnpm',
      ['install', '--lockfile-only', '--ignore-scripts', '--prefer-offline'],
      { cwd: root, stdio: 'inherit', timeout: 120_000 },
    );

    started = true;

    const bazel = (args: [string, ...string[]], stdio?: 'inherit' | 'pipe') =>
      runBazel(root, args, stdio);

    bazel(['run', '--norun_validations', '//:npm_editor']);
    const groups = join(root, 'bazel-bin/_keywords');

    const readSummaries = async (directory: string) => {
      const entries = await readdir(directory, { recursive: true });
      return Promise.all(
        entries
          .filter((entry) => entry.endsWith('.keywords.jsonl'))
          .map((entry) => readFile(join(directory, entry), 'utf8')),
      );
    };

    const manifests = async (group: string) => {
      const directory = join(groups, group);
      // Each link group owns one summary tree, even when no package opts in.
      const outputs = await readdir(directory, { withFileTypes: true });
      expect(outputs.filter((entry) => entry.isDirectory())).toHaveLength(1);
      return readSummaries(directory);
    };

    expect(await manifests('plain_packages')).toEqual([]);
    const shared = (await manifests('shared_packages')).join('');
    expect(shared).toContain('npmOnly');
    expect(shared).toContain('throughUnmarked');
    expect(shared).not.toMatch(/npmHidden|unmarked/);
    const groupTypes = await readFile(
      join(root, '.keywords/ide/npm_editor/index.d.ts'),
      'utf8',
    );
    expect(groupTypes).toContain('const npmOnly:');
    expect(groupTypes).toContain('const throughUnmarked:');
    expect(groupTypes).not.toContain('coreWire');
    bazel(['run', '--norun_validations', '//:editor']);
    const editorTypes = await readFile(
      join(root, '.keywords/ide/editor/index.d.ts'),
      'utf8',
    );
    expect(editorTypes).toContain('const coreWire:');
    expect(editorTypes).toContain('const corePrivate:');
    expect(
      await readFile(join(root, '.keywords/ide/editor/public.d.ts'), 'utf8'),
    ).toContain('const uiWire:');
    await expect(
      stat(join(root, 'bazel-bin/packages/core/core.public.keywords.jsonl')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(editorTypes).toContain('const npmOnly:');
    expect(editorTypes).toContain('const throughUnmarked:');
    expect(editorTypes).not.toMatch(/npmHidden|unmarked/);
    expect(
      await readFile(join(root, '.keywords/ide/editor/public.d.ts'), 'utf8'),
    ).toContain('const npmWire:');
    expect(
      await readFile(join(root, '.keywords/ide/editor/raw.d.ts'), 'utf8'),
    ).toContain('const npmRaw:');
    expect(editorTypes).not.toContain('appField');

    const expectBuildFailure = (target: string, diagnostic: RegExp) => {
      expectDiagnostic(() => bazel(['build', target], 'pipe'), diagnostic);
    };

    bazel([
      'build',
      // Assertions below read intermediate declarations as well as final outputs.
      '--remote_download_outputs=all',
      '//:telemetry_contract',
      '//:cycle_left_sources',
      '//:cycle_right_sources',
      '//packages/app:app',
      '//packages/app:app_types',
      '//packages/app:app_typecheck',
      '//packages/app:app_transitive_typecheck',
      '//packages/runtime:bundles',
      '//packages/bad:mismatched_isolated_types',
      '//packages/bad:plain_bridge_types',
      '//packages/modes:check_only_typecheck',
      '//packages/modes:declarations_only_types',
      '//packages/modes:javascript_only',
    ]);

    const cycleKeys = async (side: string) =>
      readFile(
        join(root, 'bazel-bin', `cycle_${side}_sources.keywords.jsonl`),
        'utf8',
      );

    const left = await cycleKeys('left');
    const right = await cycleKeys('right');
    expect(left).toContain('cycleLeft');
    expect(left).not.toContain('cycleRight');
    expect(right).toContain('cycleRight');
    expect(right).not.toContain('cycleLeft');
    for (const keys of [left, right]) {
      expect(keys).toContain('cycleHub');
      expect(keys).toContain('cycleBack');
    }
    const outputs = await readSummaries(groups);
    expect(outputs.filter((text) => text.includes('cycleHub'))).toHaveLength(1);
    expect(
      bazel(
        ['run', '@unplugin_keywords//:keyword_tsc', '--', '--version'],
        'pipe',
      ).trim(),
    ).toBe(`Version ${compilerVersion}`);
    const { actions, targets } = JSON.parse(
      bazel(
        [
          'aquery',
          'mnemonic("^(Keyword.*|TsProject.*|TsValidateOptions)$", deps(//packages/app:app + //packages/runtime:app))',
          '--output=jsonproto',
          '--noinclude_artifacts',
          '--noinclude_commandline',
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
    // The library, app and UI import the same package through different workspace links.
    // The unmarked package owns the other closure, including its marked leaf.
    const npmActions = keywordActions.filter(
      ({ mnemonic }) => mnemonic === 'KeywordNpm',
    );
    expect(npmActions).toHaveLength(2);
    expect(new Set(npmActions.map(({ targetId }) => targetId)).size).toBe(2);
    for (const mnemonic of [
      'KeywordPublic',
      'TsProjectEmit',
      'TsProjectCheck',
      'TsValidateOptions',
    ]) {
      expect(
        keywordActions.some((action) => action.mnemonic === mnemonic),
        mnemonic,
      ).toBe(true);
    }
    const remotelyEligible = keywordActions.filter(({ targetId }) =>
      labels.get(targetId)?.startsWith('//packages/app:'),
    );
    expect(remotelyEligible.map(({ mnemonic }) => mnemonic)).toContain(
      'KeywordTypes',
    );
    for (const { mnemonic, targetId, executionInfo = [] } of keywordActions) {
      const requirements = executionInfo.map(({ key }) => key);
      expect(requirements.includes('no-remote'), mnemonic).toBe(
        labels.get(targetId)?.startsWith('//packages/sibling:'),
      );
      expect(requirements.includes('block-network'), mnemonic).toBe(
        mnemonic.startsWith('Keyword'),
      );
    }
    const appInputs = bazel(
      [
        'aquery',
        'mnemonic("KeywordTypes", //packages/app:app_keyword_config)',
        '--output=text',
        '--include_commandline=false',
      ],
      'pipe',
    );
    expect(appInputs).toContain('ui.public.keywords.jsonl');
    expect(appInputs).toContain('sibling.public.keywords.jsonl');
    expect(appInputs).not.toContain('/_keywords/');
    expect(appInputs).not.toContain('core.public.keywords.jsonl');
    const adapterDeps = bazel(
      ['cquery', 'deps(@unplugin_keywords//:adapters)', '--output=label'],
      'pipe',
    );
    expect(adapterDeps).toMatch(/:node_modules\/unplugin\s/);
    expect(adapterDeps).not.toMatch(
      /:node_modules\/(?:\.aspect_rules_js\/)?(?:@(?:esbuild|rollup|rolldown|typescript)\/|(?:esbuild|rolldown|rollup|tsdown|typescript|vite|vitest)(?:@|\s))/,
    );
    expect(
      JSON.parse(
        await readFile(
          join(root, 'bazel-bin/aspect_telemetry_report.json'),
          'utf8',
        ),
      ),
    ).toStrictEqual({});
    const unrelated = join(root, 'bazel-bin/packages/core/core_keyword_config');
    for (const entry of ['index.d.ts', 'public.d.ts', 'raw.d.ts']) {
      expect(await readFile(join(unrelated, entry), 'utf8')).not.toMatch(
        /npmOnly|npmWire|npmRaw|npmHidden|unmarked/,
      );
    }
    const generated = join(root, 'bazel-bin/packages/app/app_keyword_config');
    const typesPath = join(generated, 'index.d.ts');
    const types = await readFile(typesPath, 'utf8');
    expect(types).toMatch(/appField/);
    expect(types).toContain('as "npmOnly"');
    expect(types).toContain('as "throughUnmarked"');
    const runtimeTypes = await readFile(
      join(root, 'bazel-bin/packages/runtime/app_keyword_config/index.d.ts'),
      'utf8',
    );
    expect(runtimeTypes).toContain('npmOnly');
    expect(runtimeTypes).not.toContain('throughUnmarked');
    expect(types).not.toMatch(/npmHidden|unmarked/);
    expect(types).toMatch(/coreWire/);
    expect(types).toContain('HTML');
    expect(types).toContain('treeField');
    expect(types).not.toContain('ignoredTreeAsset');
    expect(types).not.toMatch(/corePrivate/);
    const publicTypes = await readFile(join(generated, 'public.d.ts'), 'utf8');
    expect(publicTypes).toContain('npmWire');
    expect(publicTypes).toContain('uiWire');
    expect(publicTypes).toContain('tableWire');
    const rawTypes = await readFile(join(generated, 'raw.d.ts'), 'utf8');
    expect(rawTypes).toContain('status');
    expect(rawTypes).toContain('npmRaw');
    expect(
      await readFile(join(root, 'bazel-bin/packages/app/index.d.ts'), 'utf8'),
    ).toMatch(/\[K\.appField\][\s\S]*forwarded: typeof table/);
    expect(
      await readFile(join(root, 'bazel-bin/packages/core/index.d.ts'), 'utf8'),
    ).toMatch(/readonly \[K\.HTML\]: 1/);
    const modes = join(root, 'bazel-bin/packages/modes');
    expect(
      await readFile(join(modes, 'declarations-only.d.ts'), 'utf8'),
    ).toContain('[K.emitted]');
    expect(await readFile(join(modes, 'javascript-only.js'), 'utf8')).toContain(
      'K.runtimeToken',
    );
    for (const missing of [
      'check-only.js',
      'check-only.d.ts',
      'declarations-only.js',
      'javascript-only.d.ts',
    ]) {
      await expect(stat(join(modes, missing))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }
    expect(
      JSON.parse(
        await readFile(
          join(root, 'bazel-bin/packages/sibling/sibling_keyword_config.json'),
          'utf8',
        ),
      ).references,
    ).toStrictEqual([{ path: '../reference' }]);

    const runtime = join(root, 'bazel-bin/packages/runtime');
    const publicTokens = new Set<string>();
    for (const backend of ['rollup', 'rolldown']) {
      const file = join(runtime, `${backend}.bundle.mjs`);
      const code = await readFile(file, 'utf8');
      expect(code, backend).not.toMatch(
        /bazel-out|execroot|node_modules|fixture-facade|fixture-core|npmHidden|privateRuntimeField|secondPrivateRuntimeField|runtimeWireField|~keywords|bazel-fixture-seed|_keyword|keywords-virtual|unplugin-keywords/,
      );
      expect(code, backend).toMatch(/explicitRuntimeField/);
      const result = (await import(
        /* @vite-ignore */ pathToFileURL(file).href
      )) as {
        values: number[];
        localToken: string;
        secondLocalToken: string;
        wireToken: string;
      };
      expect(result.values, backend).toStrictEqual([41, 17, 31, 23, 29]);
      expect(result.localToken, backend).toMatch(/^[A-Za-z][A-Za-z0-9]*$/);
      expect(result.secondLocalToken, backend).toMatch(
        /^[A-Za-z][A-Za-z0-9]*$/,
      );
      expect(result.localToken, backend).not.toBe(result.secondLocalToken);
      expect(result.wireToken, backend).toMatch(/^[A-Za-z][A-Za-z0-9]{8}$/);
      expect(
        JSON.parse(
          await readFile(join(runtime, `${backend}.keywords.json`), 'utf8'),
        ),
        backend,
      ).toStrictEqual({
        format: 'unplugin-keywords/key-map',
        local: {
          npmHidden: expect.any(String),
          privateRuntimeField: result.localToken,
          secondPrivateRuntimeField: result.secondLocalToken,
        },
        public: { runtimeWireField: result.wireToken },
        raw: { explicitRuntimeField: 'explicitRuntimeField' },
      });
      publicTokens.add(result.wireToken);
    }
    expect(publicTokens.size).toBe(1);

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
    expect(
      await readFile(
        join(core, 'core_keyword_config.source.keywords.jsonl'),
        'utf8',
      ),
    ).toMatch(/corePrivateRenamed/);
    expect(
      await readFile(join(core, 'core.public.keywords.jsonl'), 'utf8'),
    ).not.toMatch(/corePrivate/);
    expect(await readFile(typesPath, 'utf8')).toBe(types);
    expect((await stat(typesPath, { bigint: true })).mtimeNs).toBe(
      before.mtimeNs,
    );

    for (const target of ['bad', 'bad_types']) {
      expectBuildFailure(`//packages/bad:${target}`, /producer placeholder/);
    }
    expectDiagnostic(
      () =>
        bazel(
          [
            'build',
            '--keep_going',
            '//packages/bad:inferred_isolated_types',
            '//packages/bad:mismatched_isolated_typecheck',
            '//packages/bad:plain_bridge_typecheck',
          ],
          'pipe',
        ),
      /inferred-isolated\.ts.*TS9038/,
      /mismatched-isolated\.ts.*TS2322/,
      /core\/index\.d\.ts.*TS2307.*~keywords/,
    );

    const runtimeSource = join(root, 'packages/runtime/app.mts');
    expectBuildFailure(
      '//packages/bad:legacy_paths',
      /already defines the managed alias ~keywords\/\*/,
    );
    const runtimeCode = await readFile(runtimeSource, 'utf8');
    const [wireToken] = publicTokens;
    await writeFile(
      runtimeSource,
      `${runtimeCode}\nexport const collision: Record<string, number> = { ...{ ${JSON.stringify(wireToken)}: 1 }, [PK.runtimeWireField]: 2 };\n`,
    );
    expectBuildFailure(
      '//packages/runtime:bundles',
      /\[COLLISION\].*fixed key.*one object/,
    );
    await writeFile(
      runtimeSource,
      `${runtimeCode}\nconst invalid: string = 42;\n`,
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
        'library.bzl',
        `load("@unplugin_keywords//bazel:defs.bzl", "keyword_ts_project")
def ts_library(name, srcs, deps = []):
    keyword_ts_project(name = name, srcs = srcs, deps = deps)
`,
      ),
      writeStandalone(
        'BUILD.bazel',
        `load("@unplugin_keywords//bazel:defs.bzl", "keyword_ide")
load(":library.bzl", "ts_library")
keyword_ide(name = "editor", deps = [":lib"])
ts_library(
    name = "lib",
    srcs = ["library.mts"],
)
`,
      ),
      writeStandalone(
        'tsconfig.json',
        '{"compilerOptions":{"module":"nodenext"}}\n',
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
      expectDiagnostic(
        () => standaloneBazel(['build', '//:lib_keyword_config'], 'pipe'),
        /TS(?:5083|6053)/,
      );
      await writeStandalone(
        'tsconfig.json',
        '{"compilerOptions":{"notACompilerOption":true}}\n',
      );
      expectDiagnostic(
        () => standaloneBazel(['build', '//:lib_keyword_config'], 'pipe'),
        /TS5023/,
      );
      await writeStandalone(
        'tsconfig.json',
        '{"compilerOptions":{"module":"nodenext"}}\n',
      );
    };

    standaloneStarted = true;
    standaloneBazel(['run', '--norun_validations', '//:editor']);
    expect(
      await readFile(
        join(standalone, '.keywords/ide/editor/index.d.ts'),
        'utf8',
      ),
    ).toContain('const declaredInput:');
    await writeStandalone(
      'tsconfig.editor.json',
      JSON.stringify({
        extends: ['./tsconfig.json', './.keywords/ide/editor/paths.json'],
        files: ['library.mts'],
      }),
    );
    execFileSync(
      process.execPath,
      [compiler, '--noEmit', '-p', 'tsconfig.editor.json'],
      {
        cwd: standalone,
        stdio: 'inherit',
      },
    );
    standaloneBazel(['build', '//:lib_types']);
    expect(
      await readFile(join(standalone, 'bazel-bin/library.d.mts'), 'utf8'),
    ).toMatch(/\[K\.declaredInput\]/);
    expect(
      await readFile(
        join(standalone, 'bazel-bin/lib_keyword_config/index.d.ts'),
        'utf8',
      ),
    ).toMatch(/declaredInput/);
    await checkConfigDiagnostics();

    // Promote only the files consumed by the standalone package tests.
    const destination = process.env.KEYWORDS_RELEASE_DIR;
    if (destination) {
      await mkdir(destination, { mode: 0o700 });
      await cp(npmTarball, join(destination, 'unplugin-keywords.tgz'));
      await cp(
        bazelArchive,
        join(destination, 'unplugin-keywords-bazel.tar.gz'),
      );
    }
  });
});
